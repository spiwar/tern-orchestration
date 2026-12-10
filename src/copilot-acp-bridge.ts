import {createInterface} from 'node:readline'
import {Readable} from 'node:stream'
import {configOptions,modeName,selectChoices,type AcpSessionConfig} from './agent-catalog'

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

export async function runCopilotAcpBridge(command:string[]){
 const child=Bun.spawn({cmd:command,stdin:'pipe',stdout:'pipe',stderr:'inherit',env:{...process.env,TERN_ORCH_COPILOT_BRIDGED:'1'}})
 const stdin=createInterface({input:process.stdin,crlfDelay:Infinity})
 const stdout=createInterface({input:Readable.from(child.stdout),crlfDelay:Infinity})
 const sessions=new Map<string,CopilotModeState>()
 const pending=new Map<unknown,Json>()
 const internal=new Map<unknown,(response:Json)=>void>()
 const changing=new Map<string,Promise<void>>()
 const write=(message:Json)=>{process.stdout.write(JSON.stringify(message)+'\n')}
 const sendLine=(line:string)=>{child.stdin.write(line+'\n')}
 const send=(message:Json)=>sendLine(JSON.stringify(message))
 const call=(request:Json)=>new Promise<Json>(resolve=>{
  const id=`tern-orch-${crypto.randomUUID()}`
  internal.set(id,resolve)
  send({jsonrpc:'2.0',id,...request})
 })
 const sessionIdOf=(message:Json)=>typeof message.params?.sessionId==='string'?message.params.sessionId:undefined
 const updateMode=async(message:Json,sessionId:string)=>{
  const requests=translateCopilotModeRequest(message,sessions.get(sessionId))
  if(!requests){pending.set(message.id,message);send(message);return}
  let final:Json={}
  for(const request of requests){
   final=await call(request)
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
  const state=sessions.get(sessionId)??{}
  const active=sessionModes(state)
  const result=active?transformCopilotResponse({...final.result,configOptions:state.configOptions},state).result:final.result
  if(active){
   write({jsonrpc:'2.0',method:'session/update',params:{sessionId,update:{sessionUpdate:'config_option_update',configOptions:result.configOptions}}})
   write({jsonrpc:'2.0',method:'session/update',params:{sessionId,update:{sessionUpdate:'current_mode_update',currentModeId:active.current}}})
  }
  write(final.error?{jsonrpc:'2.0',id:message.id,error:final.error}:{jsonrpc:'2.0',id:message.id,result:result??{}})
 }
 stdin.on('line',line=>{
  let message:Json
  try{message=JSON.parse(line)}catch{sendLine(line);return}
  if(!message||typeof message!=='object'||Array.isArray(message)){sendLine(line);return}
  const sessionId=sessionIdOf(message)
  if(message.id!==undefined&&message.method){
   if(sessionId&&translateCopilotModeRequest(message,sessions.get(sessionId))){
    const operation=(changing.get(sessionId)??Promise.resolve()).then(()=>updateMode(message,sessionId))
     .catch(error=>write({jsonrpc:'2.0',id:message.id,error:{code:-32603,message:String(error)}}))
    changing.set(sessionId,operation)
    void operation.then(()=>{if(changing.get(sessionId)===operation)changing.delete(sessionId)})
    return
   }
   pending.set(message.id,message)
  }
  sendLine(line)
 })
 stdout.on('line',line=>{
  let message:Json
  try{message=JSON.parse(line)}catch{process.stdout.write(line+'\n');return}
  if(!message||typeof message!=='object'||Array.isArray(message)){process.stdout.write(line+'\n');return}
  if(message.id!==undefined&&!message.method){
   const resolve=internal.get(message.id)
   if(resolve){internal.delete(message.id);resolve(message);return}
   const request=pending.get(message.id)
   pending.delete(message.id)
   const sessionId=message.result?.sessionId??(request&&sessionIdOf(request))
   if(sessionId&&message.result){
    if(request?.method==='session/close'||request?.method==='session/delete')sessions.delete(sessionId)
    else if(message.result.modes||message.result.configOptions){
     const previous=request?.method==='session/new'||request?.method==='session/load'?undefined:sessions.get(sessionId)
     const transformed=transformCopilotResponse(message.result,previous)
     sessions.set(sessionId,transformed.state)
     if(transformed.result!==message.result){write({...message,result:transformed.result});return}
    }
   }
  }else if(message.id===undefined&&message.method==='session/update'){
   const sessionId=sessionIdOf(message)
   if(sessionId){
    const previous=sessions.get(sessionId)
    const transformed=transformCopilotNotification(message,previous)
    if(transformed.state.configOptions||transformed.state.modes)sessions.set(sessionId,transformed.state)
    if(transformed.message!==message){
     if(!changing.has(sessionId))write(transformed.message)
     return
    }
   }
  }
  process.stdout.write(line+'\n')
 })
 const stop=()=>child.kill()
 process.once('SIGINT',stop)
 process.once('SIGTERM',stop)
 stdin.on('close',()=>{void Promise.allSettled(changing.values()).then(()=>child.stdin.end())})
 const drained=new Promise<void>(resolve=>stdout.once('close',resolve))
 const [code]=await Promise.all([child.exited,drained])
 for(const resolve of internal.values())resolve({error:{code:-32603,message:'Copilot ACP exited'}})
 await Promise.allSettled(changing.values())
 stdin.close()
 process.stdin.pause()
 process.off('SIGINT',stop)
 process.off('SIGTERM',stop)
 return code
}
