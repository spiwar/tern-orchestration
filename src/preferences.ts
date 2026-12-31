import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {normalizePermissionMode,type NormalizedPermissionMode} from './types'

export interface WorkerPreferences{
 mode?:NormalizedPermissionMode
 autoApproveMcp:boolean
 visuals:boolean
}

function isMap(value:unknown):value is Record<string,unknown>{
 return typeof value==='object'&&value!==null&&!Array.isArray(value)
}

function savedPreferences(dataDir:string):Record<string,unknown>|undefined{
 try{
  const kv:unknown=JSON.parse(readFileSync(join(dataDir,'kv.json'),'utf8'))
  if(!isMap(kv))return
  if(kv.preferences===undefined)return {}
  if(isMap(kv.preferences))return kv.preferences
 }catch(error){
  if((error as NodeJS.ErrnoException).code==='ENOENT')return {}
 }
}

export function workerPreferences(dataDir:string):WorkerPreferences{
 const saved=savedPreferences(dataDir)
 const requested=process.env.TERN_ORCH_WORKER_MODE??saved?.TERN_ORCH_WORKER_MODE
 const mode=normalizePermissionMode(requested)
 const approval=process.env.TERN_ORCH_AUTO_APPROVE_MCP??saved?.TERN_ORCH_AUTO_APPROVE_MCP
 return {
  mode:mode===requested?mode:undefined,
  autoApproveMcp:approval==='1'||approval===undefined&&saved!==undefined,
  visuals:(process.env.TERN_ORCH_VISUALS??saved?.TERN_ORCH_VISUALS)!=='0',
 }
}

export function steeringBridgeEnabled(dataDir:string):boolean{
 const saved=savedPreferences(dataDir)
 return (process.env.TERN_ORCH_STEERING_BRIDGE??saved?.TERN_ORCH_STEERING_BRIDGE)!=='0'
}
