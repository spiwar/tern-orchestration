import {randomUUID} from 'node:crypto'
import {mkdirSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import type {AcpMessage,AcpMiddleware,AcpMiddlewareContext} from './acp-gateway'
import {configOptions,modeName,selectChoices} from './agent-catalog'
import {modes as copilotModes,sessionModes} from './copilot-modes'
import {defaultBrokerPath} from './mcp-server'
import {modeCandidates,providerProfile} from './provider-profiles'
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
 if(availableIds.includes(defaultMode))return defaultMode
 const normalized=normalizePermissionMode(defaultMode)
 if(!normalized)return
 if(providerProfile(agent).id==='copilot'&&availableIds.includes('copilot:'+normalized))return 'copilot:'+normalized
 for(const candidate of modeCandidates(agent,normalized)){
  const id=find(candidate)
  if(id)return id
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
  const available=copilot?copilotModes.map(item=>item.id):[
   ...(result.modes?.availableModes??[]).map((item:any)=>item?.id).filter((id:unknown)=>typeof id==='string'),
   ...(mode?selectChoices(mode).map(choice=>choice.value):[]),
  ]
  const current=copilot?.current??result.modes?.currentModeId??mode?.currentValue??mode?.value
  const desired=resolveDesiredMode(provider,available,{savedMode:readModes(path)[provider],defaultMode:opts.defaultMode??env.TERN_ORCH_DEFAULT_MODE})
  if(!desired||desired===current)return
  const allowAll=provider==='copilot'&&configOptions(result,'permissions').find(option=>option.id==='allow_all')
  const permission=allowAll&&copilotModes.find(item=>item.id===desired)?.permission
  const response=permission
   ?await context.requestAgent('session/set_config_option',{sessionId,configId:'allow_all',value:permission},5000)
   :await context.requestAgent('session/set_mode',{sessionId,modeId:desired},5000)
  if(response.error)return
  const next={...result}
  if(!copilot&&result.modes)next.modes={...result.modes,currentModeId:desired}
  if(result.configOptions)next.configOptions=result.configOptions.map((option:AcpMessage)=>{
   if(permission&&option===allowAll)return {...option,currentValue:permission}
   if(!copilot&&option===mode)return {...option,currentValue:desired}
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
   if(request.method==='session/set_mode')saveMode(params?.modeId)
   if(request.method==='session/set_config_option'){
    if(params?.configId==='mode')saveMode(params.value)
    if(provider==='copilot'&&params?.configId==='allow_all'){
     const target=copilotModes.find(item=>item.permission===params.value)
     if(target)saveMode(target.id)
    }
   }
   if(request.method==='session/new'&&message.result&&typeof message.result==='object'&&!opts.explicitMode&&env.TERN_ORCH_EXPLICIT_MODE!=='1')
    return restore(message,context).catch(()=>undefined)
  },
 }
}
