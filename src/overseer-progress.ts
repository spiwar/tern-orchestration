import type {Broker} from './broker'
import type {Decision,Evidence,Finding} from './overseer-types'
import type {OverseerStore,Policy} from './overseer-store'

export type Target=Pick<Evidence,'workerId'|'dispatchId'>
export type Change={revision:number;event:Evidence}

export function sameTarget(a:Target,b:Target){
 return a.workerId===b.workerId&&a.dispatchId===b.dispatchId
}

const SUCCESS=/^(ok|done|complete|completed|success|succeeded|finished)$/i
const FAILURE=/^(err|error|errored|failed|failure|cancelled|canceled|stopped|interrupted|aborted)$/i

export function preTool(status?:string){
 return !status||!SUCCESS.test(status)&&!FAILURE.test(status)&&!/^(allowed|approved)$/i.test(status)
}

export function progress(event:Evidence){
 if(event.kind==='completion')return !event.status||/^(ok|done|completed|success|succeeded|finished|end_turn)$/.test(event.status)
 if(event.kind!=='tool'||!SUCCESS.test(event.status??''))return false
 return /edit|write|patch|replace|create|move|delete|test|build|verify|bench/i.test(event.tool??'')||/\b(tests?|check|lint|typecheck|build|verify|pytest|bench(?:mark)?)\b/i.test(event.text??'')
}

export function superseded(target:Target,changes:Change[],finding?:Finding,start=0){
 for(let i=start;i<changes.length;i++){
  const {event}=changes[i]
  if(event.kind==='intent'&&!event.workerId)return true
  if(!sameTarget(event,target))continue
  if(event.kind==='tool'){
   if(!finding){
    if(SUCCESS.test(event.status??'')&&/^read$/i.test(event.tool??''))continue
    if(!preTool(event.status))return true
   }else if(finding.rule==='test-tampering'){
    if(addresses(finding,event))return true
   }else{
    const {evidence}=finding
    if(progress(event)&&(event.path&&evidence.includes(event.path)||event.key&&evidence.includes(event.key)))return true
   }
  }else if(event.kind==='intent'||event.kind==='assignment'||event.kind==='interrupted'||event.kind==='override')return true
 }
 return false
}

export function corrections(b:Broker,store:OverseerStore,policy:Policy):Decision[]{
 const rows=b.store.db.query<{id:string},[string,number]>(`SELECT id FROM overseer_decisions WHERE rowid IN (
  SELECT MAX(rowid) FROM overseer_decisions WHERE coordinatorId=?1 AND generation=?2 AND archived=0 AND model!='watchdog'
  GROUP BY workerId,dispatchId,rule
 ) AND action IN ('sending','queued','injected','unavailable','escalated','recovered')
 AND (workerId IS NOT NULL OR revision>=COALESCE((
  SELECT MAX(revision) FROM overseer_events WHERE coordinatorId=?1 AND kind IN ('intent','assignment') AND json_extract(data,'$.workerId') IS NULL
 ),0))`).all(policy.coordinatorId,policy.generation)
 return rows.map(row=>store.decision(row.id)!)
}

function addresses(d:Finding & {operation?:string},event:Evidence){
 if(event.kind!=='tool'||!SUCCESS.test(event.status??''))return false
 const text=event.text??''
 const path=event.path
 const cited=!!path&&[d.evidence,d.message].some(value=>value.split(/[\s,:;"'`()[\]]+/).includes(path))
 const edit=/^(edit|write|patch|replace|apply_patch)$/i.test(event.tool??'')
 switch(d.rule){
  case 'benchmark-mismatch':{
   const requested=/\brequested (.+?) but observed /i.exec(d.message)?.[1]
   const run=/^run benchmark:\s*(\S+)$/i.exec(text)?.[1]
   return event.tool==='bash'&&!!requested&&!!run&&requested.split(', ').includes(run)
  }
  case 'premature-completion':
   if(/\btests?\b/i.test(d.message))return event.tool==='bash'&&/^(run tests:|(?:bun|npm|cargo|go|dotnet) test\b|pytest\b)/i.test(text)&&(!path||cited)
   return !!text&&d.message.endsWith(`: ${text}`)
  case 'test-tampering':
   return cited&&/^restore tests:/.test(text)
  case 'conflicting-edits':
   return cited&&edit
  case 'retries':
   return d.operation?event.operation===d.operation:!!text&&text===d.evidence
  case 'drift':{
   if(!edit||!path)return false
   if(cited)return true
   const stem=path.split(/[\\/]/).pop()!.split('.')[0].toLowerCase()
   return stem.length>=3&&/^intent:/i.test(d.evidence)&&d.evidence.toLowerCase().split(/\W+/).includes(stem)
  }
 }
}

export function recovery(d:Decision,changes:Change[]){
 for(let i=changes.length-1;i>=0;i--){
  const {revision,event}=changes[i]
  if(revision<=d.revision)break
  if(!sameTarget(event,d))continue
  if(addresses(d,event))return true
  if(event.kind==='interrupted'||event.kind==='intent'||event.kind==='assignment'||FAILURE.test(event.status??''))return false
 }
 return false
}

const STALL_MS=10*60_000
const BLOCKED_MS=60_000

export type Activity=Target & {at:number;running:Set<string>;blocked:Set<string>;transient:boolean}

export function activity(event:Evidence,previous?:Activity):Activity|undefined{
 if(event.kind==='compaction'||event.kind==='override')return previous
 const blocked=/^(blocked|waiting_for_user|awaiting_approval|needs_input)$/.test(event.status??'')||
  event.kind==='permission'&&event.status==='pending'
 if(event.kind==='interrupted'||event.kind==='completion'&&!blocked)return
 const transient=!event.workerId&&event.kind!=='intent'&&event.kind!=='assignment'
 const running=event.kind==='permission'&&event.status==='preflight'||event.kind==='tool'&&!blocked&&preTool(event.status)
 if(!previous&&transient&&!blocked&&!running)return
 const state=previous&&sameTarget(previous,event)&&event.kind!=='intent'&&event.kind!=='assignment'
  ?previous
  :{workerId:event.workerId,dispatchId:event.dispatchId,at:0,running:new Set<string>(),blocked:new Set<string>(),transient}
 state.at=Date.now()
 const key=event.key??event.operation??`${event.tool}:${event.text??''}`
 if(blocked)state.blocked.add(key)
 else if(!running)state.blocked.delete(key)
 if(running)state.running.add(key)
 else if(event.kind!=='permission'||event.status==='denied'||event.status==='cancelled')state.running.delete(key)
 if(state.transient&&!state.running.size&&!state.blocked.size)return
 return state
}

export function stalled(b:Broker,policy:Policy,activities:Map<string,Activity>,now:number,alert:(target:Target,message:string,key:string)=>void){
 const id=policy.coordinatorId
 let delegated=false
 if(activities.has('')||policy.config.scope!=='session')for(const worker of b.store.workersForCoordinator(id)){
  if(worker.dismissed)continue
  if(policy.config.scope==='worker'&&worker.id!==policy.config.workerId)continue
  if(worker.status!=='running'&&!b.store.hasPendingQuestion(worker.id))continue
  const dispatch=b.store.latestDispatchFor(worker.id)
  if(!dispatch)continue
  const target={workerId:worker.id,dispatchId:dispatch.id}
  const question=b.store.pendingQuestionsForWorker(worker.id).find(q=>q.dispatchId===dispatch.id)
  if(question){
   delegated=true
   if(policy.config.scope!=='session'&&now-question.createdAt>=BLOCKED_MS)alert(target,'A worker is waiting for an answer.',question.id)
   continue
  }
  if(worker.status!=='running'||dispatch.status!=='running')continue
  delegated=true
  if(policy.config.scope==='session')continue
  const latest=activities.get(worker.id)
  const work=latest?.dispatchId===dispatch.id?latest:undefined
  const at=Math.max(worker.updatedAt,dispatch.createdAt,work?.at??0)
  const runtime=b.runtimes.get(worker.id)
  if(work?.blocked.size){
   if(now-at>=BLOCKED_MS)alert(target,'A worker needs input.',String(at))
  }else if(now-at>=STALL_MS&&!work?.running.size&&!runtime?.promptEnded&&!runtime?.activeTools?.().length&&!runtime?.hasBackgroundWork&&!runtime?.jobs?.some(job=>job.status==='running')){
   alert(target,'No worker progress for ten minutes.',String(at))
  }
 }
 const session=activities.get('')
 if(!session)return
 if(session.blocked.size){
  if(now-session.at>=BLOCKED_MS)alert(session,'The coordinator needs input.',String(session.at))
 }else if(!delegated&&!session.running.size&&now-session.at>=STALL_MS)alert(session,'No coordinator progress for ten minutes.',String(session.at))
}
