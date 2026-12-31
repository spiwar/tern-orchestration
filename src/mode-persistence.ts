import {randomUUID} from 'node:crypto'
import {mkdirSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import type {AcpMessage,AcpMiddleware,AcpMiddlewareContext} from './acp-gateway'
import {configOptions,modeName,selectChoices} from './agent-catalog'
import {modes as copilotModes,sessionModes} from './copilot-modes'
import {defaultBrokerPath} from './mcp-server'
import {matchingModeIds,providerProfile} from './provider-profiles'
import {normalizePermissionMode} from './types'

function readModes(path:string):Record<string,string>{
 try{
  const data=JSON.parse(readFileSync(path,'utf8'))
  if(data&&typeof data==='object'&&!Array.isArray(data))return data
 }catch{}
 return {}
}

function save(path:string,agent:string,mode:string){
 const temp=path+'.'+randomUUID()+'.tmp'
 try{
  mkdirSync(dirname(path),{recursive:true})
  writeFileSync(temp,JSON.stringify({...readModes(path),[agent]:mode}))
  renameSync(temp,path)
 }catch{
  try{rmSync(temp,{force:true})}catch{}
 }
}

export function isTransientMode(modeId:string){return modeName(modeId).toLowerCase()==='plan'}

export function resolveDesiredMode(agent:string,availableIds:string[],{savedMode,defaultMode}:{savedMode?:string;defaultMode?:string}){
 const find=(target:string)=>availableIds.includes(target)?target:availableIds.find(id=>modeName(id).toLowerCase()===modeName(target).toLowerCase())
 if(typeof savedMode==='string'&&savedMode&&!isTransientMode(savedMode)){
  const saved=find(savedMode)
  if(saved)return saved
 }
 if(!defaultMode)return
 const normalized=normalizePermissionMode(defaultMode)
 if(!normalized)return find(defaultMode)
 const provider=providerProfile(agent).id
 if(provider==='vibe'&&normalized==='read-only')return
 if(provider==='copilot'&&availableIds.includes('copilot:'+normalized))return 'copilot:'+normalized
 return matchingModeIds(agent,normalized,availableIds)[0]
}

function matchesSelection(result:AcpMessage|undefined,expected:string,configId='mode',permission=false){
 const current=result?.modes?.currentModeId??result?.currentModeId
 if(!permission&&current!==undefined&&current!==expected)return false
 const option=result?.configOptions?.find((item:AcpMessage)=>item.id===configId)
 const value=option?.currentValue??option?.value
 return value===undefined||value===expected
}

export function liveModeMiddleware(endpoint?:string):AcpMiddleware&{publish?:(sessionId:string,mode:string)=>Promise<void>}{
 if(!endpoint||!/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]+$/.test(endpoint))return {}
 const modeKeys=new Map<string,string>()
 const publish=async(sessionId:unknown,mode:unknown,opening=false)=>{
  if(typeof sessionId!=='string'||!sessionId||(!opening&&typeof mode!=='string'))return
  await fetch(endpoint+'/mode',{method:'POST',body:JSON.stringify({sessionId,mode,opening}),signal:AbortSignal.timeout(2000)}).catch(()=>{})
 }
 const current=(id:string,data:AcpMessage)=>{
  const key=modeKeys.get(id)
  const option=configOptions(data,'mode')[0]??(key?data.configOptions?.find((item:{id:string})=>item.id===key):undefined)
  if(option?.id)modeKeys.set(id,option.id)
  return option?.currentValue??option?.value??data.modes?.currentModeId??data.currentModeId
 }
 return {
  publish,
  onAgentResponse(message,{request}){
   if(!request||request.cancelled||message.error)return
   const {method,sessionId,message:{params}}=request
   const result=message.result??{}
   if(/^session\/(new|load|resume|fork)$/.test(method)){
    const id=result.sessionId??(method==='session/load'||method==='session/resume'?sessionId:undefined)
    if(typeof id!=='string')return
    modeKeys.delete(id)
    return publish(id,current(id,result),true)
   }
   if(!sessionId)return
   if(method==='session/close'||method==='session/delete'){modeKeys.delete(sessionId);return}
   if(method==='session/set_mode')return publish(sessionId,current(sessionId,result)??params?.modeId)
   if(method==='session/set_config_option'){
    const reported=current(sessionId,result)
    if(reported||params?.configId===(modeKeys.get(sessionId)??'mode'))return publish(sessionId,reported??params?.value)
   }
  },
  onAgentNotification(message){
   const {sessionId}=message.params??{}
   const update=message.params?.update??message.params
   if(message.method!=='session/update'||!sessionId||!update)return
   if(update.sessionUpdate==='current_mode_update')return publish(sessionId,update.currentModeId??update.modeId)
   if(update.sessionUpdate==='config_option_update')return publish(sessionId,current(sessionId,update))
  },
 }
}

interface ModeOptions{
 storePath?:string
 enabled?:boolean
 explicitMode?:boolean
 defaultMode?:string
 env?:NodeJS.ProcessEnv
}

export function modePersistenceMiddleware(agent:string,opts:ModeOptions={}):AcpMiddleware&{saveMode?:(modeId:string)=>void}{
 const env=opts.env??process.env
 if(opts.enabled===false||env.TERN_ORCH_REMEMBER_MODE==='0')return {}
 const provider=providerProfile(agent).id
 const path=opts.storePath??join(dirname(env.TERN_ORCH_BROKER??defaultBrokerPath()),'last-modes.json')
 const saveMode=(mode:string)=>{
  if(typeof mode==='string'&&mode&&!isTransientMode(mode))save(path,provider,mode)
 }
 async function restore(message:AcpMessage,context:AcpMiddlewareContext){
  const {result}=message
  const {sessionId}=result
  if(typeof sessionId!=='string'||!sessionId)return
  const mode=configOptions(result,'mode')[0]
  const copilot=provider==='copilot'?sessionModes(result):undefined
  const legacy:string[]=(result.modes?.availableModes??[]).map((item:any)=>item?.id).filter((id:unknown)=>typeof id==='string')
  const choices=mode?selectChoices(mode).map(choice=>choice.value):[]
  const available=copilot?copilotModes.map(item=>item.id):[...legacy,...choices]
  const desired=resolveDesiredMode(provider,available,{savedMode:readModes(path)[provider],defaultMode:opts.defaultMode??env.TERN_ORCH_DEFAULT_MODE})
  if(!desired)return
  const useLegacy=legacy.includes(desired)
  const current=copilot?.current??(useLegacy?result.modes?.currentModeId:undefined)??mode?.currentValue??mode?.value
  if(desired===current)return
  const allowAll=provider==='copilot'?configOptions(result,'permissions').find(option=>option.id==='allow_all'):undefined
  const permission=allowAll&&copilotModes.find(item=>item.id===desired)?.permission
  const configId=permission?'allow_all':mode?.id
  const value=permission??desired
  const response=permission||!useLegacy
   ?await context.requestAgent('session/set_config_option',{sessionId,configId,value},5000)
   :await context.requestAgent('session/set_mode',{sessionId,modeId:desired},5000)
  if(response.error||!matchesSelection(response.result,value,configId,!!permission))return
  const next={...result}
  if(!copilot&&useLegacy)next.modes={...result.modes,currentModeId:desired}
  if(result.configOptions)next.configOptions=result.configOptions.map((option:AcpMessage)=>{
   if(permission&&option===allowAll)return {...option,currentValue:permission}
   if(!copilot&&option===mode&&choices.includes(desired))return {...option,currentValue:desired}
   return option
  })
  return {...message,result:next}
 }
 return {
  saveMode,
  onAgentResponse(message,context){
   const request=context.request
   if(!request||message.error||request.cancelled)return
   const params=request.message.params
   if(request.method==='session/set_mode'&&matchesSelection(message.result,params?.modeId))saveMode(params?.modeId)
   if(request.method==='session/set_config_option'&&params?.configId){
    const permission=provider==='copilot'&&params.configId==='allow_all'
    if(!matchesSelection(message.result,params.value,params.configId,permission))return
    if(params.configId==='mode'||message.result?.configOptions?.some((option:AcpMessage)=>option.id===params.configId&&option.category==='mode'))saveMode(params.value)
    if(permission){
     const target=copilotModes.find(item=>item.permission===params.value)
     if(target)saveMode(target.id)
    }
   }
   if(request.method==='session/new'&&message.result&&typeof message.result==='object'&&!opts.explicitMode&&env.TERN_ORCH_EXPLICIT_MODE!=='1')
    return restore(message,context).catch(()=>undefined)
  },
 }
}
