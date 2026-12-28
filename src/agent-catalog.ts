import {AcpClient} from './acp-client'
import type {AgentSpec} from './agent-registry'
import type {AgentCatalogEntry,CatalogModel} from './types'

export const acpInitialize={protocolVersion:1,clientCapabilities:{elicitation:{form:{}}},clientInfo:{name:'tern-orchestration',version:'0.1.0'}}

interface SelectChoice{value:string;name?:string}
interface ConfigOption{id:string;category?:string;currentValue?:string;value?:string;options?:(SelectChoice|{options:SelectChoice[]})[]}
export interface AcpSessionConfig{
 models?:{availableModels?:{modelId?:string;id?:string;name?:string}[];currentModelId?:string}
 modes?:{availableModes?:{id:string}[];currentModeId?:string}
 configOptions?:ConfigOption[]
 currentModelId?:string
}

export function configOptions(res:AcpSessionConfig,category:'model'|'effort'|'mode'|'permissions'){
 return (res.configOptions??[]).filter(option=>{
  if(category==='model')return option.category==='model'||option.id==='model'
  if(category==='mode')return option.category==='mode'||option.id==='mode'
  if(category==='permissions')return option.category==='permissions'||option.id==='allow_all'
  return option.category==='thought_level'||option.category==='thinking'||/^(reasoning_effort|thought_level|thinking_level|effort)$/i.test(option.id)
 })
}
export function selectChoices(option:ConfigOption){
 return (option.options??[]).flatMap(choice=>'options'in choice?choice.options:[choice]).filter(choice=>typeof choice.value==='string'&&choice.value)
}
export function modeName(id:string){return id.replace(/^https:\/\/agentclientprotocol\.com\/protocol\/(?:v1\/)?session-modes#/i,'')}

export function mergeSessionConfig(previous:AcpSessionConfig,next:AcpSessionConfig|undefined):AcpSessionConfig{
 if(!next)return previous
 return {
  models:next.models?{...previous.models,...next.models}:previous.models,
  modes:next.modes?{...previous.modes,...next.modes}:previous.modes,
  currentModelId:next.currentModelId??previous.currentModelId,
  configOptions:next.configOptions??previous.configOptions,
 }
}

const agyLadder=['off','minimal','low','medium','high','xhigh','max']
function agyRank(id:string){return agyLadder.indexOf(id)}
function agyLevelName(name:string,id:string){
 if(!name.endsWith(')'))return id
 const trimmed=name.slice(0,-1),at=trimmed.lastIndexOf(' (')
 return at<0?id:trimmed.slice(at+2)
}

export function parseAgentCatalog(agentId:string,init:any,res:AcpSessionConfig):AgentCatalogEntry{
 const models=new Map<string,CatalogModel>()
 const addModel=(id:string|undefined,name?:string)=>{
  if(!id)return
  const key=id.toLowerCase(),old=models.get(key)
  models.set(key,{id:old?.id??id,...(old?.name||name?{name:old?.name||name}:{}),...(old?.efforts!==undefined?{efforts:old.efforts}:{})})
 }
 const modelOption=configOptions(res,'model')[0]
 const legacy=res.models?.availableModels??[]
 const agy=/^(?:agy|antigravity)$/i.test(agentId.trim())
 const agyBase=agy&&modelOption?selectChoices(modelOption):[]
 const legacyId=(model:{modelId?:string;id?:string})=>model.modelId??model.id
 const legacyName=(model:{modelId?:string;id?:string;name?:string})=>model.name??legacyId(model)??''
 const directMatch=(model:{modelId?:string;id?:string;name?:string})=>{
  const id=legacyId(model)
  if(!id)return
  const name=legacyName(model).toLowerCase()
  return agyBase.find(choice=>choice.value===id||(choice.name??'').toLowerCase()===name)
 }
 const legacyBase=(model:{modelId?:string;id?:string;name?:string})=>{
  const id=legacyId(model)
  if(!id||!agyBase.length)return false
  if(directMatch(model))return true
  const at=id.lastIndexOf('-')
  return at>0&&agyBase.some(choice=>choice.value===id.slice(0,at))
 }
 for(const option of configOptions(res,'model'))for(const choice of selectChoices(option))addModel(choice.value,choice.name)
 for(const model of legacy)if(!agy||!legacyBase(model))addModel(legacyId(model),model.name)
 const efforts=configOptions(res,'effort').flatMap(option=>selectChoices(option).map(choice=>choice.value))
 const modes=[...(res.modes?.availableModes??[]).map(mode=>mode.id),...configOptions(res,'mode').flatMap(option=>selectChoices(option).map(choice=>choice.value))]
 const entry:AgentCatalogEntry={agentId,models:[...models.values()],efforts:[...new Set(efforts)],modes:[...new Set(modes)],capabilities:{
  loadSession:!!init?.agentCapabilities?.loadSession,fork:!!init?.agentCapabilities?.sessionCapabilities?.fork,
 },updatedAt:Date.now()}
 if(agy&&agyBase.length&&legacy.length){
  const effortOption=configOptions(res,'effort')[0]
  const effortChoices=effortOption?selectChoices(effortOption):[]
  const effortCurrent=effortOption?.currentValue??effortOption?.value
  const sessionSteps=effortChoices.length>1&&effortCurrent&&effortChoices.some(choice=>choice.value===effortCurrent)?effortChoices:[]
  const byModel=new Map<string,{value:string;name:string}[]>()
  for(const model of legacy){
   const id=legacyId(model)
   if(!id)continue
   const name=legacyName(model)
   const direct=directMatch(model)
   if(direct){if(!byModel.has(direct.value))byModel.set(direct.value,[]);continue}
   const at=id.lastIndexOf('-')
   if(at<=0||at===id.length-1)continue
   const base=id.slice(0,at),level=id.slice(at+1)
   if(!agyBase.some(choice=>choice.value===base))continue
   const known=sessionSteps.find(step=>step.value===level)
   const levelName=known?(known.name??known.value):agyRank(level)>=0?agyLevelName(name,level):undefined
   if(levelName===undefined)continue
   const steps=byModel.get(base)??[]
   steps.push({value:level,name:levelName})
   byModel.set(base,steps)
  }
  const current=modelOption?.currentValue??modelOption?.value
  if(current)byModel.delete(current)
  for(const steps of byModel.values())steps.sort((a,b)=>{
   const ra=agyRank(a.value),rb=agyRank(b.value)
   return (ra<0?agyLadder.length:ra)-(rb<0?agyLadder.length:rb)
  })
  for(const model of entry.models){
   const steps=byModel.get(model.id)??sessionSteps
   model.efforts=steps.length>1?steps.map(step=>step.value):[]
  }
 }
 return entry
}

export function matchCatalogModel(requested:string,models:CatalogModel[]):CatalogModel|undefined{
 const lower=requested.trim().toLowerCase()
 if(!lower)return
 const idMatch=models.find(model=>model.id.toLowerCase()===lower)
 if(idMatch)return idMatch
 const labels=(model:CatalogModel)=>[model.id,model.name??''].map(value=>value.toLowerCase())
 const names=models.filter(model=>{
  const id=model.id.toLowerCase()
  return model.name?.toLowerCase()===lower||id.endsWith('\\'+lower)||id.endsWith('/'+lower)
 })
 if(names.length)return names.length===1?names[0]:undefined
 const normalize=(value:string)=>value.replace(/[-_\s]+/g,'')
 const normalized=normalize(lower)
 if(!normalized)return
 const normalizedMatches=models.filter(model=>labels(model).some(value=>normalize(value)===normalized))
 if(normalizedMatches.length)return normalizedMatches.length===1?normalizedMatches[0]:undefined
 const words=(value:string)=>value.split(/[-_\s()[\]]+/).filter(Boolean)
 const requestedWords=words(lower)
 if(!requestedWords.length)return
 const wordKey=(parts:string[])=>[...parts].sort().join(' ')
 const requestedKey=wordKey(requestedWords)
 const suffixes=models.filter(model=>labels(model).some(value=>{
  const parts=words(value)
  return parts.some((_,i)=>parts.slice(i).join('')===normalized)||wordKey(parts.slice(-requestedWords.length))===requestedKey
 }))
 if(suffixes.length)return suffixes.length===1?suffixes[0]:undefined
 const candidates=models.filter(model=>labels(model).some(value=>{
  const parts=words(value)
  return requestedWords.every(word=>parts.includes(word))
 }))
 return candidates.length===1?candidates[0]:undefined
}

export type ModelSuggestion={agentId:string;model:CatalogModel}
export class ModelUnavailableError extends Error{}
export function unavailableModel(requested:string,agent:string,models:CatalogModel[],suggestion?:ModelSuggestion){
 const found=suggestion?` Matching model found on "${suggestion.agentId}": "${suggestion.model.id}"${suggestion.model.name?` (${suggestion.model.name})`:''}.`:''
 const available=models.slice(0,25).map(model=>model.id).join(', ')
 return `Model "${requested}" is not available on agent "${agent}".${found} Available on "${agent}": ${available}${models.length>25?', …':''}.`
}

type ProbeStage='spawn'|'initialize'|'session/new'|'parse'

export class CatalogProbeError extends Error{
 constructor(readonly stage:ProbeStage,readonly reason:string,readonly elapsedMs:number){
  super(`${stage}: ${reason}`)
 }
}

function probeFailureReason(stage:ProbeStage,error:unknown){
 if(stage==='spawn'){
  const code=(error as NodeJS.ErrnoException)?.code
  return code==='ENOENT'?'executable or cwd not found':code==='EACCES'||code==='EPERM'?'permission denied':'could not start process'
 }
 if(stage==='parse')return 'invalid catalog response'
 const message=error instanceof Error?error.message:''
 if(/^acp process (exited|stopped)/.test(message))return 'ACP process exited'
 if(/authentication required|not authenticated|unauthorized/i.test(message))return 'authentication required'
 if(/method not found/i.test(message))return 'method not found'
 return 'ACP request failed'
}

export async function probeAgentCatalog(spec:AgentSpec,opts:{cwd?:string;signal?:AbortSignal;timeoutMs?:number}={}):Promise<AgentCatalogEntry>{
 const started=performance.now()
 const cwd=opts.cwd??process.cwd()
 const timeoutMs=opts.timeoutMs??20_000
 const deadline=AbortSignal.timeout(timeoutMs)
 const signal=opts.signal?AbortSignal.any([opts.signal,deadline]):deadline
 let stage:ProbeStage='spawn',client:AcpClient|undefined
 try{
  signal.throwIfAborted()
  client=new AcpClient([spec.command,...spec.args],cwd,{
   ...spec.env,TERN_ORCH_TSP_WRAPPED:'1',TERN_PANE:undefined,TERN_WINDOW_PANE:undefined,
  })
  let updates:AcpSessionConfig={}
  client.on('notification',m=>{
   const u=m.params?.update??m.params
   if((u?.sessionUpdate??u?.type)==='config_option_update')updates=mergeSessionConfig(updates,u)
  })
  stage='initialize'
  const init=await client.request(stage,acpInitialize,{signal})
  stage='session/new'
  const config=await client.request(stage,{cwd,mcpServers:[]},{signal})
  stage='parse'
  return parseAgentCatalog(spec.id,init,mergeSessionConfig(mergeSessionConfig(init,config),updates))
 }catch(error){
  const reason=deadline.aborted?'timed out after '+timeoutMs+'ms':signal.aborted?'broker shutdown':probeFailureReason(stage,error)
  throw new CatalogProbeError(stage,reason,Math.round(performance.now()-started))
 }finally{
  await client?.stop()
 }
}
