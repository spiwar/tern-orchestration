import {win32} from 'node:path'
import {discoverAgents,providerIcon,type AgentSpec} from './agent-registry'
import {formatModelLabel,modelProviderIcon} from './model-icons'
import {workspaceDirectory} from './workspace'
import type {Broker} from './broker'
import {now,type CoordinatorBinding,type WorkerRecord} from './types'

type WidgetWorker=Pick<WorkerRecord,'id'|'name'|'agent'|'pane'|'windowKey'|'status'|'cwd'|'toolCount'>&{
 model:string|null;effort:string|null;startedAt:number;elapsedMs:number;coordinatorId:string|null
 summary:string|null;error:string|null;doing:string|null;native?:boolean
}
const widgetFields=`w.id,w.name,COALESCE(w.agent,'codex') AS agent,w.pane,w.windowKey,w.status,w.cwd,w.coordinatorId,
 COALESCE(w.executedModel,w.model) AS model,COALESCE(w.executedEffort,w.effort) AS effort,
 COALESCE(w.startedAt,w.createdAt) AS startedAt,COALESCE(w.toolCount,0) AS toolCount,
 substr(w.currentDoing,1,200) AS doing,substr(w.error,1,200) AS error,substr(w.summary,1,200) AS summary`
const recoveryTask='Reconcile the interrupted turn using the current working tree, saved outputs and session history. Continue only work you can verify is unfinished and safe to retry. Do not repeat actions with uncertain effects; report what happened and ask before retrying them.'
const pageSize=32

function compact(text?:string|null){
 return text?.slice(0,200).replace(/[\uD800-\uDBFF]$/,'').replace(/\s+/g,' ').trim()||undefined
}

function widgetWorker(b:Broker,{coordinatorId,summary,error,doing,...row}:WidgetWorker){
 const route=coordinatorId?b.store.resolveRoute(coordinatorId,row.pane,row.windowKey):{pane:row.pane,windowKey:row.windowKey}
 return{...row,...route,icon:providerIcon(row.agent),modelIcon:row.model?modelProviderIcon(row.model):undefined,
  modelLabel:row.model?formatModelLabel(row.model,row.effort??undefined)||undefined:undefined,
  coordinatorId:coordinatorId??undefined,
  summary:compact(summary),error:compact(error),doing:compact(doing)}
}

function resumeTarget({provider,sessionId,cwd}:Pick<CoordinatorBinding,'provider'|'sessionId'|'cwd'>,agents:()=>AgentSpec[]){
 if(!provider||provider.startsWith('-')||/[^a-z0-9._-]/.test(provider)||!sessionId?.trim()||/[\x00-\x1f\x7f-\x9f]/.test(sessionId))return
 if(provider==='omp'){
  if(!sessionId.startsWith('/')&&!(win32.isAbsolute(sessionId)&&win32.parse(sessionId).root.length>1))return
 }else if(!agents().some(agent=>agent.id.toLowerCase()===provider))return
 return{provider,sessionId,cwd}
}

function isInterrupted(worker:WorkerRecord){
 return worker.status==='stopped'&&worker.interruptedAt!==undefined
}

function reviewableQuestionId(b:Broker,workerId:string,interrupted:boolean,questionId?:string){
 const dispatchId=interrupted?b.store.latestDispatchFor(workerId)?.id:undefined
 if(interrupted&&!dispatchId)return
 return b.store.db.query<{id:string},[string,string|null,string|null]>(`SELECT id FROM questions
  WHERE workerId=?1 AND status='pending' AND (?2 IS NULL OR id=?2)
   AND (?3 IS NULL OR (kind='question' AND dispatchId=?3))
  ORDER BY createdAt,rowid LIMIT 1`).get(workerId,questionId??null,dispatchId??null)?.id
}

function coordinatorModel(b:Broker,model?:string,pane?:string){
 const resolved=model?.trim()||(pane?b.paneModels.get(pane):undefined)
 if(!resolved)return {}
 return {
  model:resolved,
  modelLabel:formatModelLabel(resolved)||undefined,
  modelIcon:modelProviderIcon(resolved),
 }
}

export function widgetSnapshot(b:Broker){
 const workers=[],recoverable=[]
 const rows=b.store.db.query<WidgetWorker&{waiting:number},[number]>(`SELECT ${widgetFields},
  MAX(0,COALESCE(w.settledAt,w.interruptedAt,?)-COALESCE(w.startedAt,w.createdAt)) AS elapsedMs,
  EXISTS(SELECT 1 FROM questions q WHERE q.workerId=w.id AND q.status='pending') AS waiting
  FROM workers w WHERE NOT COALESCE(w.dismissed,0) AND (w.status IN ('running','queued') OR (w.status='stopped' AND w.interruptedAt IS NOT NULL))
  ORDER BY w.rowid`).all(now())
 for(const {waiting,...row} of rows){
  const item={...widgetWorker(b,row),waiting:!!waiting}
  if(row.status==='stopped')recoverable.push({...item,interrupted:true,reviewable:!!waiting&&!!reviewableQuestionId(b,row.id,true),summary:item.error??item.summary})
  else workers.push(item)
 }
 const recent=b.store.db.query<WidgetWorker&{generation:number|null},[]>(`SELECT ${widgetFields},c.generation,
  MAX(0,COALESCE(w.settledAt,w.updatedAt)-COALESCE(w.startedAt,w.createdAt)) AS elapsedMs
  FROM workers w LEFT JOIN coordinators c ON c.id=w.coordinatorId
  WHERE w.status IN ('done','failed','stopped') AND w.interruptedAt IS NULL AND NOT COALESCE(w.dismissed,0)
   AND (c.id IS NULL OR c.provider<>'' OR c.id<>'legacy-worker:'||w.id)
  ORDER BY COALESCE(w.settledAt,w.updatedAt) DESC,w.rowid DESC LIMIT 10`).all()
  .map(({generation,...row})=>({...widgetWorker(b,row),generation:generation??undefined}))
 const bindings=b.coordinators.bindings()
 let agents:AgentSpec[]|undefined
 const coordinators=b.coordinators.summaries().map(owner=>({
  ...owner,...coordinatorModel(b,owner.model,owner.pane),
  icon:providerIcon(owner.provider),resumable:owner.state==='detached'&&!!resumeTarget(owner,()=>agents??=discoverAgents({settingsPath:b.opts.settingsPath})),
 }))
 const attached=bindings.filter(item=>!item.readOnly&&item.provider).map(item=>({
  id:item.id,provider:item.provider,icon:providerIcon(item.provider),cwd:item.cwd,
  ...coordinatorModel(b,item.model,item.pane),
  pane:item.pane,windowKey:item.windowKey,generation:item.generation,state:'attached' as const,
  activeCount:0,waitingCount:0,interruptedCount:0,unreadCount:0,
 }))
 for(const owner of attached){
  const agents=b.nativeAgentsFor(owner.pane)
  if(!agents)continue
  const summary=coordinators.find(c=>c.id===owner.id)??owner
  summary.activeCount+=agents.length
  const time=now()
  for(const agent of agents){
   const startedAt=agent.startedAt??time
   const row=widgetWorker(b,{
    id:`native:${owner.generation}:${agent.id}`,native:true,agent:'omp',name:agent.name,status:agent.status,
    coordinatorId:owner.id,pane:owner.pane,windowKey:owner.windowKey,cwd:owner.cwd??'',
    model:agent.model??null,effort:null,doing:agent.doing??null,toolCount:agent.toolCount??0,
    startedAt,elapsedMs:Math.max(0,time-startedAt),summary:null,error:null,
   })
   workers.push({...row,waiting:false})
  }
 }
 return{workers,coordinators,attached,recoverable,bindings,recent}
}

function legacyHistory(b:Broker,offset:number){
 const workers=b.store.db.query<Pick<WorkerRecord,'id'|'name'|'agent'|'status'>&{coordinatorId:string;generation:number;summary:string|null},[number,number]>(`
  SELECT w.id,w.name,COALESCE(w.agent,'codex') AS agent,w.status,w.coordinatorId,c.generation,substr(COALESCE(w.summary,w.error,w.task),1,200) AS summary
  FROM workers w JOIN coordinators c ON c.id=w.coordinatorId AND c.id='legacy-worker:'||w.id AND c.provider=''
  WHERE w.status IN ('done','failed','stopped') AND w.interruptedAt IS NULL AND NOT COALESCE(w.dismissed,0)
  ORDER BY COALESCE(w.settledAt,w.updatedAt) DESC,w.rowid DESC LIMIT ? OFFSET ?`).all(pageSize+1,offset)
 const more=workers.length>pageSize
 if(more)workers.pop()
 return{ok:true,workers:workers.map(w=>({...w,summary:compact(w.summary)})),nextOffset:more?offset+pageSize:undefined}
}

export async function widgetAction(b:Broker,payload:unknown){
 if(!payload||typeof payload!=='object')throw new Error('invalid widget action')
 const {action,pane,windowKey,workerId,coordinatorId,generation,targetCoordinatorId,targetGeneration,questionId,answer,legacyHistory:history,offset=0}=payload as Record<string,unknown>
 if(typeof pane!=='string'||!pane||typeof windowKey!=='string')throw new Error('focused pane and window are required')
 const focused=b.coordinators.current(pane)
 if((focused&&focused.windowKey!==windowKey)||(targetCoordinatorId!==undefined&&focused?.id!==targetCoordinatorId)||(targetGeneration!==undefined&&focused?.generation!==targetGeneration))throw new Error('stale focused coordinator attachment')
 const controller=()=>{
  if(!focused||focused.readOnly)throw new Error('focused pane must be a registered coordinator controller')
  return focused
 }
 if(action==='inspect'&&history===true){
  if(typeof offset!=='number'||!Number.isSafeInteger(offset)||offset<0)throw new Error('invalid legacy history offset')
  return legacyHistory(b,offset)
 }
 if(workerId!==undefined&&(typeof workerId!=='string'||!workerId))throw new Error('invalid worker id')
 if(questionId!==undefined&&(typeof questionId!=='string'||!questionId))throw new Error('invalid question id')
 const question=typeof questionId==='string'&&(action==='answer'||action==='review')?b.store.getQuestion(questionId):undefined
 const id=workerId??question?.workerId
 const worker=typeof id==='string'?b.store.worker(id):undefined
 if(id!==undefined&&(!worker||worker.dismissed))throw new Error('unknown worker')
 if(worker&&worker.coordinatorId!==coordinatorId)throw new Error('worker does not belong to this coordinator')
 const source=typeof coordinatorId==='string'?b.coordinators.byId(coordinatorId):undefined
 if((coordinatorId!==undefined||generation!==undefined)&&(!source||source.generation!==generation))throw new Error('stale source coordinator attachment')
 const selectedWorker=()=>{
  if(!worker)throw new Error('worker is required')
  return worker
 }
 const selectedSource=()=>{
  if(!source)throw new Error('coordinator is required')
  return source
 }
 const detachedSource=()=>{
  const group=selectedSource()
  if(group.connection)throw new Error('coordinator is still attached')
  return group
 }
 const writableSource=()=>{
  if(focused?.readOnly&&focused.id===source?.id)throw new Error('focused coordinator attachment is read-only')
  controller()
 }
 switch(action){
 case 'inspect':{
  if(worker){
   const route=source?(source.connection?source:undefined):(!b.coordinators.current(worker.pane)?worker:undefined)
   if(route)b.emitMap(b.traySubs,route.pane,{type:'inspect_worker',workerId:worker.id})
   const summary=isInterrupted(worker)?worker.error??worker.summary:worker.summary??worker.error
   return{ok:true,pane:route?.pane,windowKey:route?.windowKey,summary:compact(summary??worker.output),task:compact(worker.task)}
  }
  const group=selectedSource()
  const unread=b.store.db.query<{text:string},[string]>(`SELECT substr(text,1,200) AS text FROM wakes WHERE coordinatorId=? AND status='pending'
   ORDER BY createdAt DESC,rowid DESC LIMIT 1`).get(group.id)
  const recent=unread??b.store.db.query<{text:string},[string]>(`SELECT substr(COALESCE(summary,error,task),1,200) AS text FROM workers
   WHERE coordinatorId=? AND NOT COALESCE(dismissed,0) ORDER BY updatedAt DESC,rowid DESC LIMIT 1`).get(group.id)
  return{ok:true,pane:group.connection?group.pane:undefined,windowKey:group.connection?group.windowKey:undefined,summary:compact(recent?.text)}
 }
 case 'review':{
  const w=selectedWorker()
  const pending=reviewableQuestionId(b,w.id,isInterrupted(w),questionId)
  if(!pending)throw new Error('no actionable pending question for this worker')
  const q=question??b.store.getQuestion(pending)!
  return{ok:true,questionId:q.id,question:q.question,options:q.options,kind:q.kind}
 }
 case 'answer':{
  const w=selectedWorker()
  writableSource()
  if(question?.status!=='pending'||question.workerId!==w.id)throw new Error('question is not pending for this worker')
  if(isInterrupted(w)&&question.kind!=='question')throw new Error('interrupted permission requests cannot be answered')
  if(typeof answer!=='string'||!answer.trim()||(question.options?.length&&!question.options.includes(answer)))throw new Error('answer must match a displayed option or provide text for an open question')
  const result=await b.replyToWorker(question.id,answer)
  if(!result.ok)throw new Error(result.error??'question could not be answered')
  return{ok:true}
 }
 case 'stop':{
  const w=selectedWorker()
  writableSource()
  if(w.status!=='queued'&&w.status!=='running')throw new Error('worker is not active')
  const result=await b.stopWorker(w.id)
  if(!result.ok)throw new Error('worker could not be stopped')
  return{ok:true}
 }
 case 'attach':{
  const group=detachedSource(),target=controller()
  if(worker){
   if(group.provider||group.id!==`legacy-worker:${worker.id}`||worker.status==='running'||worker.status==='queued'||worker.interruptedAt!==undefined)throw new Error('selected worker is not legacy history')
   const db=b.store.db
   const workerIds=db.transaction(()=>{
    db.run(`UPDATE wakes SET status='delivered',deliveredAt=?
     WHERE coordinatorId=? AND workerId=? AND status='pending' AND kind='wake_coordinator'
      AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.workerId=wakes.workerId AND q.status='pending'
       AND (wakes.questionId=q.id OR (wakes.questionId IS NULL AND wakes.dispatchId IS NULL AND (
        substr(wakes.text,-length(' Use reply_to_worker("'||q.id||'", answer).'))=' Use reply_to_worker("'||q.id||'", answer).'
        OR (wakes.text LIKE 'Worker % asks: %' AND instr(wakes.text,'Use reply_to_worker("')=0)))))`,[now(),group.id,worker.id])
    return b.transferOwnership(group.id,target.id,false,[worker.id])
   }).immediate()
   return{ok:true,workerIds}
  }
  return{ok:true,workerIds:b.transferOwnership(group.id,target.id,true)}
 }
 case 'takeover':{
  const group=selectedSource()
  if(focused?.id!==group.id||!focused.readOnly)throw new Error('focused pane is not a viewer of this coordinator')
  b.attachCoordinator({...focused,takeover:true})
  return{ok:true}
 }
 case 'recover':{
  const w=selectedWorker(),group=selectedSource(),target=controller()
  if(!isInterrupted(w))throw new Error('worker has no interrupted work to recover')
  if(b.store.hasPendingQuestion(w.id))throw new Error('worker is waiting on a pending question')
  if(group.id!==target.id){
   detachedSource()
   if(!b.transferOwnership(group.id,target.id,false,[w.id]).includes(w.id))throw new Error('worker ownership could not be transferred')
  }
  const result=await b.sendToWorker(w.id,recoveryTask)
  if('error'in result)throw new Error(result.error)
  return{ok:true,workerId:w.id}
 }
 case 'dismiss':{
  writableSource()
  if(worker){
   if(!isInterrupted(worker))throw new Error('worker has no interrupted work to dismiss')
   if(b.store.hasPendingQuestion(worker.id))throw new Error('worker is waiting on a pending question')
   b.store.updateWorker(worker.id,{interruptedAt:undefined})
   b.emitTray(worker.pane)
  }else{
   const group=detachedSource()
   b.store.db.run(`UPDATE wakes SET status='cancelled',deliveredAt=? WHERE coordinatorId=? AND status='pending'
    AND NOT EXISTS(SELECT 1 FROM questions q WHERE q.workerId=wakes.workerId AND q.status='pending')`,[now(),group.id])
   b.notifyStatus()
  }
  return{ok:true}
 }
 case 'resume':{
  const target=resumeTarget(selectedSource(),()=>discoverAgents({settingsPath:b.opts.settingsPath}))
  if(!target)throw new Error('coordinator has no recognized session to resume')
  const cwd=workspaceDirectory(target.cwd)
  if(!cwd)throw new Error('Cannot resume: the conversation’s working directory is unavailable')
  return{ok:true,...target,cwd}
 }
 default:throw new Error('unknown widget action')
 }
}
