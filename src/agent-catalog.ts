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

export function parseAgentCatalog(agentId:string,init:any,res:AcpSessionConfig):AgentCatalogEntry{
 const models=new Map<string,CatalogModel>()
 const addModel=(id:string|undefined,name?:string)=>{
  if(!id)return
  const key=id.toLowerCase(),old=models.get(key)
  models.set(key,{id:old?.id??id,...(old?.name||name?{name:old?.name||name}:{})})
 }
 for(const option of configOptions(res,'model'))for(const choice of selectChoices(option))addModel(choice.value,choice.name)
 for(const model of res.models?.availableModels??[])addModel(model.modelId??model.id,model.name)
 const efforts=configOptions(res,'effort').flatMap(option=>selectChoices(option).map(choice=>choice.value))
 const modes=[...(res.modes?.availableModes??[]).map(mode=>mode.id),...configOptions(res,'mode').flatMap(option=>selectChoices(option).map(choice=>choice.value))]
 return {agentId,models:[...models.values()],efforts:[...new Set(efforts)],modes:[...new Set(modes)],capabilities:{
  loadSession:!!init?.agentCapabilities?.loadSession,fork:!!init?.agentCapabilities?.sessionCapabilities?.fork,
 },updatedAt:Date.now()}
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

export async function probeAgentCatalog(spec:AgentSpec,opts:{cwd?:string;signal?:AbortSignal}={}):Promise<AgentCatalogEntry>{
 const cwd=opts.cwd??process.cwd()
 const deadline=AbortSignal.timeout(spec.source==='custom'||spec.id==='omp'?20_000:5000)
 const signal=opts.signal?AbortSignal.any([opts.signal,deadline]):deadline
 signal.throwIfAborted()
 const client=new AcpClient([spec.command,...spec.args],cwd,{
  ...spec.env,TERN_ORCH_TSP_WRAPPED:'1',TERN_PANE:undefined,TERN_WINDOW_PANE:undefined,
 })
 const stop=()=>{void client.stop()}
 let updates:AcpSessionConfig={}
 client.on('notification',m=>{
  const u=m.params?.update??m.params
  if((u?.sessionUpdate??u?.type)==='config_option_update')updates=mergeSessionConfig(updates,u)
 })
 signal.addEventListener('abort',stop,{once:true})
 try{
  const init=await client.request('initialize',acpInitialize)
  const config=await client.request('session/new',{cwd,mcpServers:[]})
  return parseAgentCatalog(spec.id,init,mergeSessionConfig(mergeSessionConfig(init,config),updates))
 }finally{
  signal.removeEventListener('abort',stop)
  await client.stop()
 }
}
