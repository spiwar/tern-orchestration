import {runAcpGateway,type AcpGatewayRunOptions,type AcpMiddleware,type AcpMiddlewareContext} from './acp-gateway'
import {configOptions,type AcpSessionConfig} from './agent-catalog'
import {modes,sessionModes} from './copilot-modes'
import {mediaAttachmentMiddleware} from './media-attachments'
import {liveModeMiddleware,modePersistenceMiddleware} from './mode-persistence'
import {orchMcpAutoApproveMiddleware} from './orch-mcp-approve'
import {mcpMiddleware,visualMiddleware} from './visual-bridge'
import {steeringBridgeMiddleware} from './steering-bridge'
import {visualGuidance} from './visual-guidance'

type Json=Record<string,any>
export type CopilotModeState=AcpSessionConfig

function updateState(previous:CopilotModeState,update:CopilotModeState){
 const options=new Map((previous.configOptions??[]).map(option=>[option.id,option]))
 for(const option of update.configOptions??[])options.set(option.id,{...options.get(option.id),...option})
 return {
  modes:update.modes?{...previous.modes,...update.modes}:previous.modes,
  configOptions:options.size?[...options.values()]:undefined,
 }
}

function unifiedOptions(state:CopilotModeState,active:NonNullable<ReturnType<typeof sessionModes>>){
 const original=configOptions(state,'mode')[0]
 const options=(state.configOptions??[]).filter(option=>option.id!==original?.id&&option.id!==active.permissionsId)
 return [{
  ...original,type:'select',id:'mode',category:'mode',name:'Permissions',description:'How Copilot approves requests',
  currentValue:active.current,options:modes.map(({id,name})=>({value:id,name})),
 },...options]
}

export function transformCopilotResponse(result:Json,state:CopilotModeState={}){
 const next=updateState(state,result)
 const active=sessionModes(next)
 if(!active||(!result.modes&&!result.configOptions))return {result,state:next}
 return {
  result:{...result,modes:{...result.modes,currentModeId:active.current,availableModes:modes.map(({id,name})=>({id,name,description:name}))},
   configOptions:unifiedOptions(next,active)},
  state:next,
 }
}

export function transformCopilotNotification(message:Json,state:CopilotModeState={}){
 const params=message.params
 const update=params?.update??params
 const kind=update?.sessionUpdate
 if(message.method!=='session/update'||(kind!=='config_option_update'&&kind!=='current_mode_update'))return {message,state}
 const next=updateState(state,kind==='current_mode_update'?{modes:{currentModeId:update.currentModeId}}:update)
 const active=sessionModes(next)
 if(!active)return {message,state:next}
 const unified=kind==='current_mode_update'?{...update,currentModeId:active.current}:{...update,configOptions:unifiedOptions(next,active)}
 return {message:{...message,params:params.update?{...params,update:unified}:unified},state:next}
}

export function translateCopilotModeRequest(message:Json,state:CopilotModeState={}){
 const active=sessionModes(state),params=message.params
 if(!active||typeof params?.sessionId!=='string')return
 const selection=message.method==='session/set_mode'?params.modeId
  :message.method==='session/set_config_option'&&params.configId==='mode'?params.value:undefined
 const target=modes.find(mode=>mode.id===selection)
 if(!target)return
 const sessionId=params.sessionId
 return [
  active.modeId?{method:'session/set_config_option',params:{sessionId,configId:active.modeId,value:active.agent}}
   :{method:'session/set_mode',params:{sessionId,modeId:active.agent}},
  {method:'session/set_config_option',params:{sessionId,configId:active.permissionsId,value:target.permission}},
 ]
}

const sessionIdOf=(message:Json)=>typeof message.params?.sessionId==='string'?message.params.sessionId:undefined
const sessionOpenMethods=new Set(['session/new','session/load','session/resume','session/fork'])

export function copilotModeMiddleware(onModeSaved?:(modeId:string,sessionId:string)=>void|Promise<void>):AcpMiddleware{
 const sessions=new Map<string,CopilotModeState>()
 const changing=new Map<string,Promise<void>>()
 const updateMode=async(message:Json,sessionId:string,context:AcpMiddlewareContext)=>{
  const requests=translateCopilotModeRequest(message,sessions.get(sessionId))
  if(!requests){
   const response=await context.requestAgent(message.method,message.params)
   context.sendToClient({jsonrpc:'2.0',id:message.id,...(response.error?{error:response.error}:{result:response.result??{}})})
   return
  }
  let final:Json={}
  for(const request of requests){
   final=await context.requestAgent(request.method,request.params)
   if(final.error)break
   const state=sessions.get(sessionId)??{}
   const result=final.result??{}
   const next=updateState(state,result)
   const {configId,value}=request.params
   if(configId&&value&&!result.configOptions?.some((option:Json)=>option.id===configId)){
    next.configOptions=next.configOptions?.map(option=>option.id===configId?{...option,currentValue:value}:option)
   }
   sessions.set(sessionId,next)
  }
  if(final.error){
   context.sendToClient({jsonrpc:'2.0',id:message.id,error:final.error})
   return
  }
  const state=sessions.get(sessionId)??{}
  const active=sessionModes(state)
  const result=active?transformCopilotResponse({...final.result,configOptions:state.configOptions},state).result:final.result
  if(active){
   await onModeSaved?.(active.current,sessionId)
   context.sendToClient({jsonrpc:'2.0',method:'session/update',params:{sessionId,update:{sessionUpdate:'config_option_update',configOptions:result.configOptions}}})
   context.sendToClient({jsonrpc:'2.0',method:'session/update',params:{sessionId,update:{sessionUpdate:'current_mode_update',currentModeId:active.current}}})
  }
  context.sendToClient({jsonrpc:'2.0',id:message.id,result:result??{}})
 }
 return {
  onClientRequest(message,context){
   const sessionId=sessionIdOf(message)
   if(!sessionId||!translateCopilotModeRequest(message,sessions.get(sessionId)))return
   const operation=(changing.get(sessionId)??Promise.resolve())
    .then(()=>updateMode(message,sessionId,context))
    .catch(error=>context.sendToClient({jsonrpc:'2.0',id:message.id,error:{code:-32603,message:error instanceof Error?error.message:String(error)}}))
   changing.set(sessionId,operation)
   void operation.finally(()=>{if(changing.get(sessionId)===operation)changing.delete(sessionId)})
   return null
  },
  onAgentResponse(message,{request}){
   const sessionId=(typeof message.result?.sessionId==='string'&&message.result.sessionId)||request?.sessionId
   if(!sessionId||!message.result)return
   if(request?.method==='session/close'||request?.method==='session/delete'){
    sessions.delete(sessionId)
    return
   }
   if(!message.result.modes&&!message.result.configOptions)return
   const previous=request&&sessionOpenMethods.has(request.method)?undefined:sessions.get(sessionId)
   const transformed=transformCopilotResponse(message.result,previous)
   sessions.set(sessionId,transformed.state)
   if(transformed.result!==message.result)return {...message,result:transformed.result}
  },
  onAgentNotification(message){
   if(message.method!=='session/update')return
   const sessionId=sessionIdOf(message)
   if(!sessionId)return
   const transformed=transformCopilotNotification(message,sessions.get(sessionId))
   if(transformed.state.configOptions||transformed.state.modes)sessions.set(sessionId,transformed.state)
   if(transformed.message!==message)return changing.has(sessionId)?null:transformed.message
  },
 }
}

export interface CopilotBridgeOptions extends AcpGatewayRunOptions{
 visuals?:boolean
 visualGuidance?:string
}

export async function runCopilotAcpBridge(command:string[],opts:CopilotBridgeOptions={}){
 const env:NodeJS.ProcessEnv={...process.env,...opts.env,TERN_ORCH_COPILOT_BRIDGED:'1'}
 const guidance=()=>{
  if(opts.visuals!==false&&env.TERN_ORCH_VISUALS!=='0')return opts.visualGuidance??visualGuidance(env)
  if(env.TERN_ORCH_CONNECTION&&env.TERN_EMOJI_GUIDANCE)return env.TERN_EMOJI_GUIDANCE
  return ''
 }
 const persistence=modePersistenceMiddleware('copilot',{env})
 const live=liveModeMiddleware(env.TERN_ORCH_JOB_SINK)
 const middleware:AcpMiddleware[]=[
  mcpMiddleware('copilot',env),
  visualMiddleware('copilot',guidance,{env}),
  mediaAttachmentMiddleware(env.TERN_ORCH_JOB_SINK),
  orchMcpAutoApproveMiddleware('copilot',{enabled:env.TERN_ORCH_AUTO_APPROVE_MCP!=='0'}),
  persistence,
  copilotModeMiddleware((mode,id)=>{
   persistence.saveMode?.(mode)
   return live.publish?.(id,mode)
  }),
  live,
  steeringBridgeMiddleware('copilot'),
  ...(opts.middleware??[]),
 ]
 return runAcpGateway(command,{...opts,provider:'copilot',env,middleware})
}
