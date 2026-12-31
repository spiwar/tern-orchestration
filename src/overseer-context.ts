import type {Broker} from './broker'
import type {Config, Evidence, ReadTranscript} from './overseer-types'
import type {CoordinatorBinding, HandoffToolSummary, TranscriptEntry, WorkerRecord} from './types'
import {boundedOutput} from './worker-output'

export type {ReadTranscript}

const TRANSCRIPT_SLICE=5500
const TRANSCRIPT_BUDGET=6300
const STATE_STATUS:Record<string,string>={run:'in_progress',ok:'completed',err:'failed',cancelled:'cancelled'}

function overseerAuthored(text:unknown):boolean{
 return typeof text==='string'&&text.trimStart().startsWith('[Overseer]')
}

function jsonBytes(value:unknown){return Buffer.byteLength(JSON.stringify(value))}

function fitText(text:string,budget:number){
 if(jsonBytes(text)-2<=budget)return text
 const slice=(length:number)=>text.slice(0,length).replace(/[\uD800-\uDBFF]$/,'')
 let min=0,max=Math.min(text.length,budget)
 while(min<max){
  const length=Math.ceil((min+max)/2)
  if(jsonBytes(slice(length))-2<=budget)min=length
  else max=length-1
 }
 return slice(min)
}

function liveBinding(b:Broker,binding:CoordinatorBinding):CoordinatorBinding|undefined{
 if(!binding||typeof binding.id!=='string'||!binding.id)return
 const current=b.coordinators.byId(binding.id)
 if(!current?.connection)return
 if(current.connection!==binding.connection||current.generation!==binding.generation||current.pane!==binding.pane||current.windowKey!==binding.windowKey)return
 return current
}

function ownedWorker(b:Broker,coordinatorId:string,workerId:string):WorkerRecord|undefined{
 const worker=b.store.worker(workerId)
 if(!worker||worker.dismissed||worker.coordinatorId!==coordinatorId)return
 return worker
}

function inScope(config:Config,workerId:string|undefined):boolean{
 if(config.scope==='fleet')return true
 if(config.scope==='worker')return workerId===config.workerId
 return workerId===undefined
}

function assignmentFor(b:Broker,dispatchId:string|undefined,fallback:string|undefined):string|undefined{
 const candidates=dispatchId?[b.store.dispatchAssignment(dispatchId),b.store.dispatch(dispatchId)?.task,fallback]:[fallback]
 for(const candidate of candidates)if(typeof candidate==='string'&&candidate&&!overseerAuthored(candidate))return candidate
 return undefined
}

type ToolRow={label:string;state:string;target:string|null;files:string|null;exitCode:number|null;output:string|null}

function toolForKey(b:Broker,workerId:string,dispatchId:string,key:string,cache:Map<string,ToolRow|undefined>){
 const cacheKey=`${workerId}\n${dispatchId}\n${key}`
 if(cache.has(cacheKey))return cache.get(cacheKey)
 const row=b.store.db.query<ToolRow,[string,string,string]>('SELECT label,state,target,files,exitCode,output FROM tool_events WHERE workerId=? AND dispatchId=? AND toolCallId=?').get(workerId,dispatchId,key) as ToolRow|undefined
 cache.set(cacheKey,row)
 return row
}

function toolFiles(row:ToolRow):string[]{
 if(!row.files)return []
 try{
  const parsed:unknown=JSON.parse(row.files)
  return Array.isArray(parsed)?parsed.filter((file):file is string=>typeof file==='string'):[]
 }catch{return []}
}

export function reviewContext(b:Broker,binding:CoordinatorBinding,config:Config,events:Evidence[],delta=false):Evidence[]{
 const current=liveBinding(b,binding)
 if(!current)return []
 const kept:Evidence[]=[]
 const workers=new Map<string,WorkerRecord>()
 for(const event of Array.isArray(events)?events:[]){
  if(!event||typeof event!=='object'||overseerAuthored(event.text))continue
  const workerId=typeof event.workerId==='string'&&event.workerId?event.workerId:undefined
  const dispatchId=typeof event.dispatchId==='string'&&event.dispatchId?event.dispatchId:undefined
  if(!workerId){
   if(dispatchId)continue
   if(config.scope==='worker'&&event.kind!=='intent'&&event.kind!=='assignment'&&event.kind!=='compaction')continue
   kept.push({...event})
   continue
  }
  if(!inScope(config,workerId)||!dispatchId)continue
  const worker=ownedWorker(b,current.id,workerId)
  if(!worker)continue
  if(b.store.latestDispatchFor(workerId)?.id!==dispatchId)continue
  const dispatch=b.store.dispatch(dispatchId)
  if(!dispatch||dispatch.workerId!==workerId)continue
  workers.set(workerId,worker)
  kept.push({...event})
 }
 const toolCache=new Map<string,ToolRow|undefined>()
 const out:Evidence[]=[]
 for(const event of kept){
  const enriched:Evidence={...event}
  const workerId=event.workerId,dispatchId=event.dispatchId
  if(workerId&&dispatchId){
   if(event.kind==='assignment'){
    const worker=workers.get(workerId)
    const assignment=worker?assignmentFor(b,dispatchId,undefined):undefined
    if(worker&&assignment)enriched.text=`${worker.name}: ${assignment}`
   }
   if((event.kind==='tool'||event.kind==='permission')&&typeof event.key==='string'&&event.key){
    const tool=toolForKey(b,workerId,dispatchId,event.key,toolCache)
    if(tool){
     if(tool.target)enriched.text=tool.target
     const status=STATE_STATUS[tool.state]
     if(status&&(event.kind==='tool'||enriched.status===undefined))enriched.status=status
     const file=toolFiles(tool)[0]
     if(file)enriched.path=file
     if(typeof tool.exitCode==='number')enriched.exitCode=tool.exitCode
     if(tool.output&&(tool.state==='err'||(typeof tool.exitCode==='number'&&tool.exitCode!==0)))enriched.output=boundedOutput(tool.output,tool.output.length,2000).output
    }
   }
  }
  out.push(enriched)
 }
 if(!delta){
  if(config.scope==='worker'&&typeof config.workerId==='string'){
   const worker=ownedWorker(b,current.id,config.workerId)
   if(worker)workers.set(config.workerId,worker)
  }
  if(config.scope==='fleet'){
   for(const worker of b.store.workersForCoordinator(current.id)){
    if(worker.status==='running'||worker.status==='queued')workers.set(worker.id,worker)
   }
  }
  for(const [workerId,worker] of workers){
   const dispatches=b.store.dispatchesFor(workerId)
   const latest=dispatches.at(-1)
   const dispatchId=latest?.id
   const assignment=assignmentFor(b,dispatchId,worker.task)
   if(assignment){
    const represented=out.some(event=>event.kind==='assignment'&&event.workerId===workerId&&event.dispatchId===dispatchId)
    if(!represented)out.push({kind:'assignment',workerId,...(dispatchId?{dispatchId}:{}),status:worker.status,text:`${worker.name}: ${assignment}`})
   }
   const files=worker.filesModified??[]
   const outcomeText=[worker.summary,files.length?`modified: ${files.join(', ')}`:undefined].filter((part):part is string=>!!part).join(' ')||undefined
   if(worker.reportPath||outcomeText){
    const active=worker.status==='running'||worker.status==='queued'
    const settled=[...dispatches].reverse().find(dispatch=>dispatch.status!=='running')
    if(settled){
     for(const event of out){
      if(event.kind!=='completion'||event.workerId!==workerId||event.dispatchId!==settled.id)continue
      if(event.path===undefined&&worker.reportPath)event.path=worker.reportPath
      if(event.text===undefined&&outcomeText)event.text=outcomeText
      else if(event.text&&files.length&&!event.text.includes('modified:'))event.text=`${event.text} modified: ${files.join(', ')}`
     }
    }
    if(!active&&latest&&settled&&latest.id===settled.id){
     const represented=out.some(event=>event.kind==='completion'&&event.workerId===workerId&&event.dispatchId===latest.id)
     if(!represented)out.push({kind:'completion',workerId,dispatchId:latest.id,...(worker.reportPath?{path:worker.reportPath}:{}),...(outcomeText?{text:outcomeText}:{}),status:worker.status})
    }
   }
  }
 }
 return out
}

function mergeEntries(entries:TranscriptEntry[]){
 const blocks:TranscriptEntry[]=[]
 let previous:TranscriptEntry|undefined
 for(const entry of entries){
  if((entry.kind==='message'||entry.kind==='thought')&&previous?.kind===entry.kind&&previous.dispatchId===entry.dispatchId)previous.text+=entry.text
  else{previous={...entry};blocks.push(previous)}
 }
 return blocks
}

function transcriptPage(joined:string,offset:number,extra:Record<string,unknown>){
 const text=fitText(joined.slice(offset,offset+TRANSCRIPT_SLICE).replace(/[\uD800-\uDBFF]$/,''),TRANSCRIPT_BUDGET)
 const next=offset+text.length
 return {...extra,text,offset,next_offset:next,has_more:next<joined.length,total_chars:joined.length}
}

type ToolRowFull={toolCallId:string|null;dispatchId:string;label:string;state:string;target:string|null;exitCode:number|null;output:string|null}

function toolRows(b:Broker,workerId:string,dispatchId:string|undefined){
 const rows=b.store.db.query<ToolRowFull,[string]>('SELECT toolCallId,dispatchId,label,state,target,exitCode,output FROM tool_events WHERE workerId=? ORDER BY id DESC').all(workerId) as ToolRowFull[]
 return dispatchId?rows.filter(row=>row.dispatchId===dispatchId):rows
}

function serializeToolRow(row:ToolRowFull){
 const parts=[`[${row.dispatchId}] ${row.label} state=${row.state} exitCode=${row.exitCode??'-'}${row.toolCallId?` call=${row.toolCallId}`:''}`]
 if(row.target)parts.push(`target: ${row.target}`)
 if(row.output)parts.push(`output:\n${row.output}`)
 return parts.join('\n')
}

function serializeSummary(role:string,tool:HandoffToolSummary){
 const parts=[`[${role}] ${tool.label}${tool.state?` state=${tool.state}`:''}`]
 if(tool.target)parts.push(`target: ${tool.target}`)
 if(tool.output)parts.push(`output:\n${tool.output}`)
 return parts.join('\n')
}

export function transcriptReader(b:Broker,binding:CoordinatorBinding,config:Config):ReadTranscript{
 return async input=>{
  if(!input||typeof input!=='object')throw new Error('invalid transcript read')
  const target=input.target
  if(typeof target!=='string'||!target)throw new Error('transcript target is required')
  const view=input.view??'transcript'
  if(view!=='transcript'&&view!=='tools')throw new Error('invalid transcript view')
  const offset=input.offset??0
  if(!Number.isSafeInteger(offset)||offset<0)throw new Error('invalid transcript offset')
  const dispatchId=input.dispatchId
  if(dispatchId!==undefined&&(typeof dispatchId!=='string'||!dispatchId))throw new Error('invalid transcript dispatch')
  const guard=():CoordinatorBinding=>{
   const current=liveBinding(b,binding)
   if(!current)throw new Error('stale overseer generation')
   if(target==='coordinator'){
    if(config.scope==='worker')throw new Error('coordinator transcript is outside the overseer scope')
    if(dispatchId!==undefined)throw new Error('dispatch filter requires a worker target')
    return current
   }
   if(!ownedWorker(b,current.id,target))throw new Error('worker does not belong to this coordinator')
   if(!inScope(config,target))throw new Error('worker is outside the overseer scope')
   if(dispatchId!==undefined){
    const dispatch=b.store.dispatch(dispatchId)
    if(!dispatch||dispatch.workerId!==target)throw new Error('dispatch does not belong to this worker')
   }
   return current
  }
  const current=guard()
  if(target==='coordinator'){
   const turns=(await b.overseerTurns(current)).filter(turn=>turn&&typeof turn==='object'&&!overseerAuthored(turn.text))
   guard()
   if(view==='tools'){
    const joined=turns.flatMap(turn=>(turn.tools??[]).map(tool=>serializeSummary(turn.role,tool))).join('\n')
    return transcriptPage(joined,offset,{target,view})
   }
   const joined=turns.map(turn=>'['+turn.role+'] '+turn.text.trim()).join('\n')
   return transcriptPage(joined,offset,{target,view})
  }
  const worker=ownedWorker(b,current.id,target)!
  if(view==='tools'){
   const joined=toolRows(b,target,dispatchId).map(serializeToolRow).join('\n')
   return transcriptPage(joined,offset,{target,name:worker.name,view})
  }
  let entries=b.store.transcriptFor(target)
  if(dispatchId)entries=entries.filter(entry=>entry.dispatchId===dispatchId)
  const joined=mergeEntries(entries).filter(entry=>entry.kind==='message'&&!overseerAuthored(entry.text)).map(entry=>'['+entry.kind+' '+entry.dispatchId+'] '+entry.text.trim()).join('\n')
  return transcriptPage(joined,offset,{target,name:worker.name,view})
 }
}
