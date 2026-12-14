import {runAcpGateway,type AcpGatewayRunOptions,type AcpMiddleware,type AcpMiddlewareContext} from './acp-gateway'
import {configOptions,modeName,selectChoices,type AcpSessionConfig} from './agent-catalog'
import {visualMiddleware} from './visual-bridge'
import {steeringBridgeMiddleware} from './steering-bridge'
import {visualGuidance} from './visual-guidance'

const modes=[
 {id:'copilot:ask',name:'Ask for approval',permission:'off'},
 {id:'copilot:auto',name:'Auto',permission:'auto'},
 {id:'copilot:full-access',name:'Full access',permission:'on'},
] as const
type Json=Record<string,any>
export type CopilotModeState=AcpSessionConfig

function sessionModes(state:CopilotModeState){
 const mode=configOptions(state,'mode')[0]
 const permissions=configOptions(state,'permissions').find(option=>option.id==='allow_all')
 if(!permissions||!modes.every(({permission})=>selectChoices(permissions).some(choice=>choice.value===permission)))return
 const isAgent=(id:string)=>modeName(id)==='agent'
 const configAgent=mode&&selectChoices(mode).find(choice=>isAgent(choice.value))?.value
 const agent=configAgent??state.modes?.availableModes?.find(choice=>isAgent(choice.id))?.id
 if(!agent)return
 const current=modes.find(item=>item.permission===(permissions.currentValue??permissions.value))??modes[0]
 return {modeId:configAgent?mode?.id:undefined,permissionsId:permissions.id,agent,current:current.id}
}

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

export function copilotModeMiddleware():AcpMiddleware{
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
 const guidance=opts.visuals===false||env.TERN_ORCH_VISUALS==='0'?'':(opts.visualGuidance??visualGuidance())
 const middleware:AcpMiddleware[]=[
  ...(guidance?[visualMiddleware('copilot',guidance)]:[]),
  copilotModeMiddleware(),
  steeringBridgeMiddleware('copilot'),
  ...(opts.middleware??[]),
 ]
 return runAcpGateway(command,{...opts,provider:'copilot',env,middleware})
}
