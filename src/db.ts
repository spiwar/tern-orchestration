import {Database} from 'bun:sqlite'
import {createHash} from 'node:crypto'
import type {AgentCatalogEntry,DispatchRecord,HandoffRecord,QueuedWorkerMessage,QuestionRecord,ToolEvent,ToolUpdate,TranscriptEntry,WakeRecord,WorkerRecord} from './types'
import {now,rid} from './types'

export const coordinatorAddressPrefix='@coordinator:'
export type WakeLink={questionId?:string;dispatchId?:string}
export type WakeRow=WakeRecord&{questionId?:string|null;dispatchId?:string|null}
export const questionSuffix=(questionId:string)=>` Use reply_to_worker("${questionId}", answer).`
export function questionMail(wake:WakeRow,questionId:string){
 return wake.questionId===questionId||(wake.questionId==null&&wake.dispatchId==null&&wake.text.endsWith(questionSuffix(questionId)))
}

type WorkerRow=Omit<WorkerRecord,'agent'|'dismissed'|'filesModified'|'plan'>&{agent:string|null;dismissed:number|null;filesModified:string|null;plan:string|null}
type QuestionRow=Omit<QuestionRecord,'options'|'kind'>&{options:string|null;kind:QuestionRecord['kind']|null}
const dispatchFields='id,workerId,task,status,createdAt,finishedAt,followUpOf,clientRequestId,reported'
const hashToken=(token:string)=>createHash('sha256').update(token).digest('hex')

export class Store{
 db:Database
 constructor(path=':memory:'){
  this.db=new Database(path)
  this.db.exec('PRAGMA busy_timeout=5000')
  this.db.exec('PRAGMA journal_mode=WAL')
  this.db.exec(`CREATE TABLE IF NOT EXISTS workers(id TEXT PRIMARY KEY,name TEXT,windowKey TEXT,pane TEXT,task TEXT,model TEXT,effort TEXT,mode TEXT,status TEXT,dismissed INTEGER,createdAt INTEGER,updatedAt INTEGER,startedAt INTEGER,settledAt INTEGER,summary TEXT,output TEXT,error TEXT,reportPath TEXT,filesModified TEXT,toolCount INTEGER,tokens INTEGER,contextPct REAL,currentDoing TEXT,acpSessionId TEXT,executedModel TEXT,executedEffort TEXT,worktreePath TEXT,worktreeBranch TEXT,cwd TEXT,agent TEXT DEFAULT 'codex');
CREATE TABLE IF NOT EXISTS dispatches(id TEXT PRIMARY KEY,workerId TEXT,task TEXT,status TEXT,createdAt INTEGER,finishedAt INTEGER,followUpOf TEXT,clientRequestId TEXT,reported INTEGER);
CREATE TABLE IF NOT EXISTS worker_messages(id TEXT PRIMARY KEY,workerId TEXT,task TEXT,status TEXT,createdAt INTEGER,deliveredAt INTEGER,dispatchId TEXT);
CREATE INDEX IF NOT EXISTS worker_messages_pending ON worker_messages(workerId,createdAt) WHERE status='queued';
CREATE TABLE IF NOT EXISTS tool_events(id INTEGER PRIMARY KEY AUTOINCREMENT,toolCallId TEXT,workerId TEXT,dispatchId TEXT,label TEXT,state TEXT,t0 INTEGER,t1 INTEGER,target TEXT,files TEXT,output TEXT);
CREATE INDEX IF NOT EXISTS tool_events_worker ON tool_events(workerId,id);
CREATE TABLE IF NOT EXISTS questions(id TEXT PRIMARY KEY,workerId TEXT,dispatchId TEXT,question TEXT,options TEXT,status TEXT,answer TEXT,createdAt INTEGER,answeredAt INTEGER);
CREATE TABLE IF NOT EXISTS transcript_entries(id INTEGER PRIMARY KEY AUTOINCREMENT,workerId TEXT,dispatchId TEXT,kind TEXT,text TEXT,createdAt INTEGER,report TEXT);
CREATE TABLE IF NOT EXISTS wakes(id TEXT PRIMARY KEY,windowKey TEXT,pane TEXT,workerId TEXT,kind TEXT,text TEXT,status TEXT,createdAt INTEGER,deliveredAt INTEGER);
CREATE TABLE IF NOT EXISTS idempotency_keys(key TEXT PRIMARY KEY,response TEXT,createdAt INTEGER);
CREATE TABLE IF NOT EXISTS agent_catalog(agentId TEXT PRIMARY KEY,models TEXT,efforts TEXT,modes TEXT,capabilities TEXT,updatedAt INTEGER);
CREATE TABLE IF NOT EXISTS coordinators(id TEXT PRIMARY KEY,provider TEXT NOT NULL,sessionId TEXT,launchConnection TEXT,cwd TEXT,generation INTEGER NOT NULL DEFAULT 0);
CREATE UNIQUE INDEX IF NOT EXISTS coordinators_session ON coordinators(provider,sessionId) WHERE sessionId IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS coordinators_launch ON coordinators(provider,launchConnection) WHERE launchConnection IS NOT NULL;
CREATE TABLE IF NOT EXISTS coordinator_bindings(generation INTEGER PRIMARY KEY AUTOINCREMENT,coordinatorId TEXT NOT NULL,pane TEXT NOT NULL UNIQUE,windowKey TEXT NOT NULL,connection TEXT NOT NULL,readOnly INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS coordinator_bindings_owner ON coordinator_bindings(coordinatorId) WHERE readOnly=0;
CREATE TABLE IF NOT EXISTS coordinator_connections(pane TEXT NOT NULL,connection TEXT NOT NULL,retired INTEGER NOT NULL,PRIMARY KEY(pane,connection));
CREATE UNIQUE INDEX IF NOT EXISTS coordinator_connections_current ON coordinator_connections(pane) WHERE retired=0;
CREATE TABLE IF NOT EXISTS coordinator_displaced(pane TEXT NOT NULL,connection TEXT NOT NULL,coordinatorId TEXT NOT NULL,PRIMARY KEY(pane,connection,coordinatorId));
INSERT OR IGNORE INTO coordinator_displaced SELECT pane,connection,coordinatorId FROM coordinator_bindings WHERE readOnly=2;
CREATE TABLE IF NOT EXISTS handoffs(id TEXT PRIMARY KEY,sourcePane TEXT,sourceWindowKey TEXT,sourceAgent TEXT,targetPane TEXT,targetWindowKey TEXT,targetAgent TEXT,targetModel TEXT,targetEffort TEXT,targetMode TEXT,placement TEXT,cwd TEXT,brief TEXT,nextStep TEXT,transcriptPath TEXT,turnsIncluded INTEGER,turnsOmitted INTEGER,totalTurns INTEGER,workersTransferred TEXT,parentHandoffId TEXT,createdAt INTEGER)`)
  this.db.transaction(()=>{
   for(const [table,column,definition] of [
    ['tool_events','output','TEXT'],['tool_events','kind','TEXT'],['tool_events','diffs','TEXT'],['tool_events','cwd','TEXT'],['tool_events','exitCode','INTEGER'],
    ['transcript_entries','report','TEXT'],['workers','agent',"TEXT DEFAULT 'codex'"],
    ['workers','plan','TEXT'],['workers','currentMode','TEXT'],['workers','sessionTitle','TEXT'],
    ['workers','coordinatorId','TEXT'],['workers','interruptedAt','INTEGER'],
    ['wakes','coordinatorId','TEXT'],['questions','kind','TEXT'],
    ['handoffs','sourceCoordinatorId','TEXT'],['handoffs','targetCoordinatorId','TEXT'],
    ['workers','turnEpoch','INTEGER NOT NULL DEFAULT 0'],['dispatches','tokenHash','TEXT'],['dispatches','tokenRevokedAt','INTEGER'],
    ['wakes','questionId','TEXT'],['wakes','dispatchId','TEXT'],
   ]){
    if(!this.db.query<{name:string},[]>(`PRAGMA table_info(${table})`).all().some(info=>info.name===column)){
     this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
    }
   }
   this.db.exec(`CREATE INDEX IF NOT EXISTS workers_coordinator ON workers(coordinatorId);
CREATE INDEX IF NOT EXISTS wakes_coordinator_pending ON wakes(coordinatorId,createdAt) WHERE status='pending';
CREATE INDEX IF NOT EXISTS questions_worker_pending ON questions(workerId) WHERE status='pending';
CREATE INDEX IF NOT EXISTS wakes_question ON wakes(questionId) WHERE questionId IS NOT NULL;
CREATE INDEX IF NOT EXISTS wakes_dispatch ON wakes(dispatchId) WHERE dispatchId IS NOT NULL;
CREATE INDEX IF NOT EXISTS dispatches_token ON dispatches(tokenHash) WHERE tokenHash IS NOT NULL`)
  }).immediate()
 }
 coordinatorRoute(id:string){
  const address=coordinatorAddressPrefix+id
  const row=this.db.query<{pane:string;windowKey:string},[string,string]>(`SELECT COALESCE(b.pane,?1) AS pane,COALESCE(b.windowKey,?1) AS windowKey
   FROM coordinators c LEFT JOIN coordinator_bindings b ON b.coordinatorId=c.id AND b.readOnly=0 WHERE c.id=?2`).get(address,id)
  if(!row)throw new Error('unknown coordinator')
  return row
 }
 private rowWorker(r:WorkerRow):WorkerRecord{return{...r,agent:r.agent??'codex',dismissed:!!r.dismissed,filesModified:JSON.parse(r.filesModified||'[]'),model:r.model??undefined,effort:r.effort??undefined,startedAt:r.startedAt??undefined,settledAt:r.settledAt??undefined,summary:r.summary??undefined,output:r.output??undefined,error:r.error??undefined,reportPath:r.reportPath??undefined,tokens:r.tokens??undefined,contextPct:r.contextPct??undefined,currentDoing:r.currentDoing??undefined,acpSessionId:r.acpSessionId??undefined,executedModel:r.executedModel??undefined,executedEffort:r.executedEffort??undefined,worktreePath:r.worktreePath??undefined,worktreeBranch:r.worktreeBranch??undefined,plan:r.plan?JSON.parse(r.plan):undefined,currentMode:r.currentMode??undefined,sessionTitle:r.sessionTitle??undefined,coordinatorId:r.coordinatorId??undefined,interruptedAt:r.interruptedAt??undefined}}
 createWorker(w:Partial<WorkerRecord>&{task:string;pane:string;cwd:string}):WorkerRecord{
  const t=now(),x:WorkerRecord={id:w.id??rid('w'),name:w.name??w.id??'worker',windowKey:w.windowKey??'',mode:'agent',status:'queued',dismissed:false,createdAt:t,updatedAt:t,filesModified:[],toolCount:0,...w,agent:w.agent??'codex'}
  if(x.coordinatorId)Object.assign(x,this.coordinatorRoute(x.coordinatorId))
  this.db.run('INSERT INTO workers (id,name,windowKey,pane,task,model,effort,mode,status,dismissed,createdAt,updatedAt,startedAt,settledAt,summary,output,error,reportPath,filesModified,toolCount,tokens,contextPct,currentDoing,acpSessionId,executedModel,executedEffort,worktreePath,worktreeBranch,cwd,agent,plan,currentMode,sessionTitle,coordinatorId,interruptedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',[x.id,x.name,x.windowKey,x.pane,x.task,x.model??null,x.effort??null,x.mode,x.status,x.dismissed?1:0,x.createdAt,x.updatedAt,x.startedAt??null,x.settledAt??null,x.summary??null,x.output??null,x.error??null,x.reportPath??null,JSON.stringify(x.filesModified),x.toolCount,x.tokens??null,x.contextPct??null,x.currentDoing??null,x.acpSessionId??null,x.executedModel??null,x.executedEffort??null,x.worktreePath??null,x.worktreeBranch??null,x.cwd,x.agent,x.plan?JSON.stringify(x.plan):null,x.currentMode??null,x.sessionTitle??null,x.coordinatorId??null,x.interruptedAt??null])
  return x
 }
 updateWorker(id:string,p:Partial<WorkerRecord>){
  const cur=this.worker(id);if(!cur)throw new Error('unknown worker')
  const x={...cur,interruptedAt:p.status==='running'?undefined:cur.interruptedAt,...p,agent:p.agent??cur.agent,coordinatorId:cur.coordinatorId,updatedAt:now()}
  if(cur.coordinatorId){x.pane=cur.pane;x.windowKey=cur.windowKey}
  this.db.run('UPDATE workers SET pane=?,windowKey=?,task=?,model=?,effort=?,mode=?,status=?,dismissed=?,createdAt=?,updatedAt=?,startedAt=?,settledAt=?,summary=?,output=?,error=?,reportPath=?,filesModified=?,toolCount=?,tokens=?,contextPct=?,currentDoing=?,acpSessionId=?,executedModel=?,executedEffort=?,worktreePath=?,worktreeBranch=?,cwd=?,agent=?,plan=?,currentMode=?,sessionTitle=?,interruptedAt=? WHERE id=?',[x.pane,x.windowKey,x.task,x.model??null,x.effort??null,x.mode,x.status,x.dismissed?1:0,x.createdAt,x.updatedAt,x.startedAt??null,x.settledAt??null,x.summary??null,x.output??null,x.error??null,x.reportPath??null,JSON.stringify(x.filesModified),x.toolCount,x.tokens??null,x.contextPct??null,x.currentDoing??null,x.acpSessionId??null,x.executedModel??null,x.executedEffort??null,x.worktreePath??null,x.worktreeBranch??null,x.cwd,x.agent,x.plan?JSON.stringify(x.plan):null,x.currentMode??null,x.sessionTitle??null,x.interruptedAt??null,x.id])
  return x
 }
 worker(id:string){const r=this.db.query<WorkerRow,[string]>('SELECT * FROM workers WHERE id=?').get(id);return r?this.rowWorker(r):undefined}
 workerForCoordinator(coordinatorId:string,id:string){
  const r=this.db.query<WorkerRow,[string,string]>('SELECT * FROM workers WHERE coordinatorId=? AND id=?').get(coordinatorId,id)
  return r?this.rowWorker(r):undefined
 }
 workers(pane?:string,includeDismissed=false){
  return (pane?this.db.query<WorkerRow,[string,number]>(`SELECT w.* FROM workers w LEFT JOIN coordinator_bindings b ON b.pane=w.pane
   WHERE w.pane=? AND (b.pane IS NULL OR (b.readOnly=0 AND b.coordinatorId=w.coordinatorId)) AND (? OR NOT COALESCE(w.dismissed,0))`).all(pane,+includeDismissed):
   this.db.query<WorkerRow,[number]>('SELECT * FROM workers WHERE ? OR NOT COALESCE(dismissed,0)').all(+includeDismissed)).map(r=>this.rowWorker(r))
 }
 legacyWorkers(pane?:string,includeDismissed=false){
  return this.db.query<WorkerRow,[string|null,number]>(`SELECT * FROM workers WHERE coordinatorId IS NULL
   AND (?1 IS NULL OR pane=?1) AND (?2 OR NOT COALESCE(dismissed,0))`).all(pane??null,+includeDismissed).map(r=>this.rowWorker(r))
 }
 workersForCoordinator(coordinatorId:string,includeDismissed=false){
  return this.db.query<WorkerRow,[string,number]>('SELECT * FROM workers WHERE coordinatorId=? AND (? OR NOT COALESCE(dismissed,0))').all(coordinatorId,+includeDismissed).map(r=>this.rowWorker(r))
 }
 recoverWorkers():{workerId:string}[]{
  return this.db.transaction(()=>{
   const t=now()
   const actionableQuestion=(alias:string)=>`(${alias}.kind IS 'question' AND COALESCE(${alias}.dispatchId=(
    SELECT id FROM dispatches WHERE workerId=${alias}.workerId ORDER BY createdAt DESC,rowid DESC LIMIT 1),0))`
   this.db.run(`UPDATE wakes SET status='cancelled',deliveredAt=? WHERE status='pending' AND EXISTS (
    SELECT 1 FROM questions q WHERE q.workerId=wakes.workerId AND q.status='pending' AND NOT ${actionableQuestion('q')}
     AND (wakes.questionId=q.id OR (wakes.questionId IS NULL AND wakes.dispatchId IS NULL AND (
      substr(wakes.text,-length(' Use reply_to_worker("'||q.id||'", answer).'))=' Use reply_to_worker("'||q.id||'", answer).'
      OR (wakes.text LIKE 'Worker % asks: %' AND instr(wakes.text,'Use reply_to_worker("')=0
       AND NOT EXISTS (SELECT 1 FROM questions saved WHERE saved.workerId=q.workerId AND saved.status='pending' AND ${actionableQuestion('saved')}))))))`,[t])
   this.db.run(`UPDATE questions AS q SET status='cancelled',answeredAt=? WHERE status='pending' AND NOT ${actionableQuestion('q')}`,[t])
   this.db.run("UPDATE workers SET turnEpoch=turnEpoch+1 WHERE id IN (SELECT workerId FROM dispatches WHERE status='running')")
   this.db.run("UPDATE dispatches SET status='stopped',finishedAt=? WHERE status='running'",[t])
   this.db.run('UPDATE dispatches SET tokenRevokedAt=? WHERE tokenHash IS NOT NULL AND tokenRevokedAt IS NULL',[t])
   this.db.run(`UPDATE workers SET status='stopped',settledAt=updatedAt,currentDoing=NULL,interruptedAt=?,dismissed=0,
    summary=CASE WHEN NOT EXISTS (SELECT 1 FROM dispatches d WHERE d.workerId=workers.id LIMIT 1 OFFSET 1) THEN summary END,
    reportPath=NULL,filesModified='[]',
    error='Broker restarted before this worker finished' WHERE status IN ('running','queued')`,[t])
   this.db.exec(`INSERT OR IGNORE INTO coordinators(id,provider,cwd)
 SELECT 'legacy-worker:'||id,'',cwd FROM workers WHERE coordinatorId IS NULL;
UPDATE workers SET coordinatorId='legacy-worker:'||id WHERE coordinatorId IS NULL;
INSERT OR IGNORE INTO coordinators(id,provider)
 SELECT 'legacy-wake:'||w.id,'' FROM wakes w WHERE w.coordinatorId IS NULL AND NOT EXISTS (SELECT 1 FROM workers WHERE id=w.workerId);
DELETE FROM coordinator_bindings;`)
   this.db.run(`UPDATE wakes SET (coordinatorId,pane,windowKey)=(
    SELECT id,?1||id,?1||id FROM coordinators WHERE id=COALESCE((SELECT coordinatorId FROM workers WHERE id=wakes.workerId),'legacy-wake:'||wakes.id)
   ) WHERE coordinatorId IS NULL`,[coordinatorAddressPrefix])
   this.db.run(`UPDATE workers SET pane=?1||coordinatorId,windowKey=?1||coordinatorId
    WHERE pane IS NOT ?1||coordinatorId OR windowKey IS NOT ?1||coordinatorId`,[coordinatorAddressPrefix])
   this.db.run(`UPDATE wakes SET pane=?1||coordinatorId,windowKey=?1||coordinatorId
    WHERE status='pending' AND (pane IS NOT ?1||coordinatorId OR windowKey IS NOT ?1||coordinatorId)`,[coordinatorAddressPrefix])
   return this.db.query<{workerId:string},[]>("SELECT DISTINCT workerId FROM worker_messages WHERE status='queued'").all()
  }).immediate()
 }
 agentWorkers(pane?:string,windowKey?:string,coordinatorId?:string){
  return this.db.query<Pick<WorkerRecord,'id'|'name'|'agent'|'status'|'model'|'effort'|'mode'|'toolCount'|'createdAt'|'startedAt'|'settledAt'|'interruptedAt'|'summary'>,[string|null,string|null,string|null]>(`WITH candidates AS (
   SELECT w.rowid AS seq,w.id,w.name,COALESCE(w.agent,'codex') AS agent,w.status,COALESCE(w.executedModel,w.model) AS model,
    COALESCE(w.executedEffort,w.effort) AS effort,COALESCE(w.currentMode,w.mode) AS mode,w.toolCount,w.createdAt,w.startedAt,w.settledAt,w.interruptedAt,w.summary,
    COALESCE(w.settledAt,w.createdAt) AS recentAt,w.dismissed
   FROM workers w WHERE (?3 IS NOT NULL AND w.coordinatorId=?3) OR (?3 IS NULL AND w.coordinatorId IS NULL
    AND (?1 IS NULL OR w.pane=?1) AND (?2 IS NULL OR w.windowKey=?2))
  ), recent_settled AS (
   SELECT * FROM candidates WHERE status IN ('done','failed','stopped') AND NOT COALESCE(dismissed,0) ORDER BY recentAt DESC,seq DESC LIMIT 10
  )
  SELECT * FROM candidates WHERE status IN ('queued','running')
  UNION ALL SELECT * FROM recent_settled ORDER BY recentAt DESC,seq DESC`).all(pane??null,windowKey??null,coordinatorId??null)
 }
 createDispatch({token,...d}:Partial<DispatchRecord>&{workerId:string;task:string;token?:string}):DispatchRecord{
  const x:DispatchRecord={id:d.id??rid('d'),status:'running',createdAt:now(),reported:false,...d}as DispatchRecord
  this.db.transaction(()=>{
   this.db.run('INSERT INTO dispatches (id,workerId,task,status,createdAt,finishedAt,followUpOf,clientRequestId,reported,tokenHash) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [x.id,x.workerId,x.task,x.status,x.createdAt,x.finishedAt??null,x.followUpOf??null,x.clientRequestId??null,x.reported?1:0,token?hashToken(token):null])
   this.db.run('UPDATE workers SET turnEpoch=turnEpoch+1 WHERE id=?',[x.workerId])
  }).immediate()
  return x
 }
 finishDispatch(id:string,status:DispatchRecord['status'],reported=false){
  const t=now()
  this.db.transaction(()=>{
   this.db.run('UPDATE dispatches SET status=?,finishedAt=?,reported=?,tokenRevokedAt=COALESCE(tokenRevokedAt,?) WHERE id=?',[status,t,reported?1:0,t,id])
   this.db.run('UPDATE workers SET turnEpoch=turnEpoch+1 WHERE id=(SELECT workerId FROM dispatches WHERE id=?)',[id])
  }).immediate()
 }
 dispatchForToken(token:string){
  return this.db.query<Pick<DispatchRecord,'id'|'workerId'|'status'>&{tokenRevokedAt:number|null},[string]>(`SELECT id,workerId,status,tokenRevokedAt
   FROM dispatches WHERE tokenHash=? ORDER BY tokenRevokedAt IS NULL DESC,rowid DESC LIMIT 1`).get(hashToken(token))??undefined
 }
 turnEpoch(workerId:string){return this.db.query<{turnEpoch:number},[string]>('SELECT turnEpoch FROM workers WHERE id=?').get(workerId)?.turnEpoch}
 activity(){
  return this.db.query<{activeWorkers:number;pendingQuestions:number},[]>(`SELECT (SELECT COUNT(*) FROM workers WHERE status IN ('running','queued')) AS activeWorkers,
   (SELECT COUNT(*) FROM questions WHERE status='pending') AS pendingQuestions`).get()!
 }
 dispatch(id:string){return this.db.query(`SELECT ${dispatchFields} FROM dispatches WHERE id=?`).get(id)as DispatchRecord|undefined}
 dispatchesFor(workerId:string){return (this.db.query(`SELECT ${dispatchFields} FROM dispatches WHERE workerId=? ORDER BY createdAt,rowid`).all(workerId) as DispatchRecord[]).map(d=>({...d,reported:!!d.reported}))}
 latestDispatchFor(workerId:string){return this.db.query<DispatchRecord,[string]>(`SELECT ${dispatchFields} FROM dispatches WHERE workerId=? ORDER BY createdAt DESC,rowid DESC LIMIT 1`).get(workerId)}
 enqueueWorkerMessage(workerId:string,task:string):QueuedWorkerMessage{
  const message:QueuedWorkerMessage={id:rid('msg'),workerId,task,status:'queued',createdAt:now()}
  this.db.run('INSERT INTO worker_messages (id,workerId,task,status,createdAt) VALUES (?,?,?,?,?)',[message.id,workerId,task,message.status,message.createdAt])
  return message
 }
 hasPendingWorkerMessages(workerId:string){
  return this.db.query("SELECT 1 FROM worker_messages WHERE workerId=? AND status='queued' LIMIT 1").get(workerId)!==null
 }
 queuedWorkerMessages(workerId:string):QueuedWorkerMessage[]{
  return this.db.query<QueuedWorkerMessage,[string]>("SELECT id,workerId,task,status,createdAt FROM worker_messages WHERE workerId=? AND status='queued' ORDER BY createdAt,rowid").all(workerId)
 }
 claimQueuedWorkerMessages(workerId:string,dispatchId:string):QueuedWorkerMessage[]{
  return this.db.transaction(()=>{
   const messages=this.queuedWorkerMessages(workerId),deliveredAt=now()
   this.db.run("UPDATE worker_messages SET status='delivered',deliveredAt=?,dispatchId=? WHERE workerId=? AND status='queued'",[deliveredAt,dispatchId,workerId])
   return messages.map(message=>({...message,status:'delivered' as const,deliveredAt,dispatchId}))
  }).immediate()
 }
 cancelQueuedWorkerMessages(workerId:string):number{
  return this.db.run("UPDATE worker_messages SET status='cancelled' WHERE workerId=? AND status='queued'",[workerId]).changes
 }
 idempotent(key:string,make:()=>any){
  const hit=this.db.query('SELECT response FROM idempotency_keys WHERE key=?').get(key)as any
  if(hit)return{...JSON.parse(hit.response),idempotent_replay:true}
  const response=make();this.db.run('INSERT INTO idempotency_keys VALUES (?,?,?)',[key,JSON.stringify(response),now()]);return response
 }
 getIdempotent(key:string){const r=this.db.query('SELECT response FROM idempotency_keys WHERE key=?').get(key)as any;return r?JSON.parse(r.response):undefined}
 putIdempotent(key:string,response:any){this.db.run('INSERT OR REPLACE INTO idempotency_keys VALUES (?,?,?)',[key,JSON.stringify(response),now()])}
 addTool(e:Omit<ToolEvent,'id'>){this.upsertTool(e)}
 private rowTool(r:any):ToolEvent{return{...r,files:JSON.parse(r.files||'[]'),output:r.output??undefined,kind:r.kind??undefined,diffs:r.diffs?JSON.parse(r.diffs):undefined,cwd:r.cwd??undefined,exitCode:r.exitCode??undefined}}
 upsertTool(e:ToolUpdate){
  const row=e.toolCallId&&this.db.query('SELECT * FROM tool_events WHERE workerId=? AND dispatchId=? AND toolCallId=?').get(e.workerId,e.dispatchId,e.toolCallId)
  if(row){
   const old=this.rowTool(row)
   const diffs=e.diffs?new Map([...(old.diffs??[]),...e.diffs].map(diff=>[diff.path,diff])):undefined
   const event:ToolEvent={...old,label:e.label.trim()||old.label,target:e.target?.trim()||old.target,
    state:e.state??old.state,t1:e.t1??old.t1,files:e.files?[...new Set([...(old.files??[]),...e.files])]:old.files,output:e.output||old.output,
    kind:e.kind??old.kind,diffs:diffs?[...diffs.values()]:old.diffs,cwd:e.cwd??old.cwd,exitCode:e.exitCode??old.exitCode}
   this.db.run('UPDATE tool_events SET label=?,state=?,t1=?,target=?,files=?,output=?,kind=?,diffs=?,cwd=?,exitCode=? WHERE id=?',
    [event.label,event.state,event.t1??null,event.target??null,JSON.stringify(event.files??[]),event.output??null,event.kind??null,event.diffs?JSON.stringify(event.diffs):null,event.cwd??null,event.exitCode??null,event.id!])
   return{inserted:false,event}
  }
  const state=e.state??'run'
  const insert=this.db.run('INSERT INTO tool_events(toolCallId,workerId,dispatchId,label,state,t0,t1,target,files,output,kind,diffs,cwd,exitCode) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
   [e.toolCallId??null,e.workerId,e.dispatchId,e.label,state,e.t0,e.t1??null,e.target??null,JSON.stringify(e.files??[]),e.output??null,e.kind??null,e.diffs?JSON.stringify(e.diffs):null,e.cwd??null,e.exitCode??null])
  return{inserted:true,event:{...e,state,id:Number(insert.lastInsertRowid)}}
 }
 trayEvents(workerId:string){
  return this.db.query(`SELECT id,workerId,dispatchId,toolCallId,label,state,t0,t1,target,files,kind,cwd,exitCode
   FROM tool_events WHERE workerId=? ORDER BY id DESC LIMIT 8`).all(workerId).reverse().map(row=>this.rowTool(row))
 }
 tools(workerId:string,limit=20){return this.db.query('SELECT * FROM tool_events WHERE workerId=? ORDER BY id DESC LIMIT ?').all(workerId,limit).map(r=>this.rowTool(r))}
 toolsForView(workerId:string){return this.db.query('SELECT * FROM tool_events WHERE workerId=? ORDER BY t0 DESC,id DESC LIMIT 200').all(workerId).reverse().map(r=>this.rowTool(r))}
 transcript(e:Omit<TranscriptEntry,'id'>){this.db.run('INSERT INTO transcript_entries(workerId,dispatchId,kind,text,createdAt,report) VALUES (?,?,?,?,?,?)',[e.workerId,e.dispatchId,e.kind,e.text,e.createdAt,e.report?JSON.stringify(e.report):null])}
 transcriptFor(workerId:string){return (this.db.query('SELECT * FROM transcript_entries WHERE workerId=? ORDER BY id').all(workerId) as (Omit<TranscriptEntry,'report'>&{report:string|null})[]).map(e=>({...e,report:e.report?JSON.parse(e.report):undefined} as TranscriptEntry))}
 question(q:Partial<QuestionRecord>&{workerId:string;dispatchId:string;question:string}):QuestionRecord{
  const x:QuestionRecord={id:q.id??rid('q'),status:'pending',createdAt:now(),...q}as QuestionRecord
  this.db.run('INSERT INTO questions (id,workerId,dispatchId,question,options,status,answer,createdAt,answeredAt,kind) VALUES (?,?,?,?,?,?,?,?,?,?)',[x.id,x.workerId,x.dispatchId,x.question,JSON.stringify(x.options??null),x.status,x.answer??null,x.createdAt,x.answeredAt??null,x.kind??null]);return x
 }
 answerQuestion(id:string,answer:string){
  return this.db.run("UPDATE questions SET status='answered',answer=?,answeredAt=? WHERE id=? AND status='pending'",[answer,now(),id]).changes>0
 }
 private rowQuestion(r:QuestionRow):QuestionRecord{
  return {...r,options:r.options?JSON.parse(r.options)??undefined:undefined,kind:r.kind??undefined}
 }
 getQuestion(id:string){
  const r=this.db.query<QuestionRow,[string]>('SELECT * FROM questions WHERE id=?').get(id)
  return r?this.rowQuestion(r):undefined
 }
 questionForCoordinator(coordinatorId:string,id:string){
  const r=this.db.query<QuestionRow,[string,string]>('SELECT q.* FROM questions q JOIN workers w ON w.id=q.workerId WHERE w.coordinatorId=? AND q.id=?').get(coordinatorId,id)
  return r?this.rowQuestion(r):undefined
 }
 hasPendingQuestion(workerId:string){
  return this.db.query("SELECT 1 FROM questions WHERE workerId=? AND status='pending' LIMIT 1").get(workerId)!==null
 }
 pendingQuestionsForWorker(workerId:string){
  return this.db.query<QuestionRow,[string]>("SELECT * FROM questions WHERE workerId=? AND status='pending' ORDER BY createdAt,rowid").all(workerId)
   .map(q=>this.rowQuestion(q))
 }
 cancelQuestion(id:string){
  this.db.run("UPDATE questions SET status='cancelled',answeredAt=? WHERE id=? AND status='pending'",[now(),id])
 }
 pendingWakesForQuestion(workerId:string,questionId:string){
  return this.db.query<WakeRow,[string,string,string]>(`SELECT * FROM wakes WHERE status='pending' AND workerId=?1
   AND (questionId=?2 OR (questionId IS NULL AND dispatchId IS NULL AND substr(text,-length(?3))=?3)) ORDER BY createdAt,rowid`).all(workerId,questionId,questionSuffix(questionId))
 }
 pendingQuestionsForCoordinator(coordinatorId:string){
  return this.db.query<QuestionRow,[string]>("SELECT q.* FROM workers w JOIN questions q ON q.workerId=w.id WHERE w.coordinatorId=? AND q.status='pending' ORDER BY q.createdAt,q.rowid")
   .all(coordinatorId).map(q=>this.rowQuestion(q))
 }
 wake(w:Partial<WakeRecord>&WakeLink&{windowKey:string;pane:string;kind:string;text:string}):WakeRow{
  const x:WakeRow={id:w.id??rid('wake'),status:'pending',createdAt:now(),...w}as WakeRow
  const owner=x.workerId?this.db.query<Pick<WorkerRow,'pane'|'windowKey'|'coordinatorId'>,[string]>('SELECT coordinatorId,pane,windowKey FROM workers WHERE id=?').get(x.workerId):null
  if(owner){
   x.coordinatorId=owner.coordinatorId??undefined
   if(x.coordinatorId){x.pane=owner.pane;x.windowKey=owner.windowKey}
  }else if(x.coordinatorId)Object.assign(x,this.coordinatorRoute(x.coordinatorId))
  this.db.run('INSERT INTO wakes (id,windowKey,pane,workerId,kind,text,status,createdAt,deliveredAt,coordinatorId,questionId,dispatchId) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',[x.id,x.windowKey,x.pane,x.workerId??null,x.kind,x.text,x.status,x.createdAt,x.deliveredAt??null,x.coordinatorId??null,x.questionId??null,x.dispatchId??null]);return x
 }
 pendingWakes(windowKey:string){return this.db.query('SELECT * FROM wakes WHERE windowKey=? AND status=? ORDER BY createdAt').all(windowKey,'pending')as WakeRecord[]}
 legacyWakesForPane(pane:string){
  return this.db.query<WakeRecord,[string]>(`SELECT id,windowKey,pane,workerId,kind,text,status,createdAt FROM wakes
   WHERE pane=? AND coordinatorId IS NULL AND status='pending' ORDER BY createdAt,rowid`).all(pane)
 }
 pendingWakesForPane(pane:string){
  return this.db.query<WakeRecord,[string]>(`SELECT w.* FROM wakes w LEFT JOIN coordinator_bindings b ON b.pane=w.pane
   WHERE w.pane=? AND w.status='pending' AND (b.pane IS NULL OR (b.readOnly=0 AND b.coordinatorId=w.coordinatorId)) ORDER BY w.createdAt,w.rowid`).all(pane)
 }
 pendingWakesForCoordinator(coordinatorId:string){
  return this.db.query<WakeRow,[string]>("SELECT * FROM wakes WHERE coordinatorId=? AND status='pending' ORDER BY createdAt,rowid").all(coordinatorId)
 }
 markWake(id:string,status:'delivered'|'cancelled',pane?:string){
  this.db.run("UPDATE wakes SET status=?,deliveredAt=? WHERE id=? AND status='pending' AND (? IS NULL OR pane=?)",[status,now(),id,pane??null,pane??null])
 }
 markWakeForCoordinator(coordinatorId:string,id:string,status:'delivered'|'cancelled'){
  return this.db.run("UPDATE wakes SET status=?,deliveredAt=? WHERE coordinatorId=? AND id=? AND status='pending'",[status,now(),coordinatorId,id]).changes>0
 }
 acknowledgeWake(id:string,status:'delivered'|'cancelled',pane?:string,windowKey?:string,coordinatorId?:string){
  return this.db.run(`UPDATE wakes SET status=?1,deliveredAt=?2 WHERE id=?3 AND status='pending' AND coordinatorId IS ?4
   AND (?5 IS NULL OR pane=?5) AND (?6 IS NULL OR windowKey=?6)`,[status,now(),id,coordinatorId??null,pane??null,windowKey??null]).changes>0
 }
 activeDispatchFor(workerId:string){return this.db.query(`SELECT ${dispatchFields} FROM dispatches WHERE workerId=? AND status=? ORDER BY rowid DESC LIMIT 1`).get(workerId,'running')as DispatchRecord|undefined}
 pendingWakesForWorker(workerId:string){return this.db.query('SELECT * FROM wakes WHERE workerId=? AND status=? ORDER BY createdAt').all(workerId,'pending')as WakeRecord[]}
 private rowHandoff(r:any):HandoffRecord{return{...r,sourceAgent:r.sourceAgent??undefined,targetPane:r.targetPane??undefined,targetWindowKey:r.targetWindowKey??undefined,targetModel:r.targetModel??undefined,targetEffort:r.targetEffort??undefined,targetMode:r.targetMode??undefined,brief:r.brief??undefined,nextStep:r.nextStep??undefined,parentHandoffId:r.parentHandoffId??undefined,workersTransferred:JSON.parse(r.workersTransferred||'[]')}}
 createHandoff(h:HandoffRecord):HandoffRecord{
  this.db.run('INSERT INTO handoffs (id,sourcePane,sourceWindowKey,sourceAgent,targetPane,targetWindowKey,targetAgent,targetModel,targetEffort,targetMode,placement,cwd,brief,nextStep,transcriptPath,turnsIncluded,turnsOmitted,totalTurns,workersTransferred,parentHandoffId,createdAt,sourceCoordinatorId,targetCoordinatorId) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',[h.id,h.sourcePane,h.sourceWindowKey,h.sourceAgent??null,h.targetPane??null,h.targetWindowKey??null,h.targetAgent,h.targetModel??null,h.targetEffort??null,h.targetMode??null,h.placement,h.cwd,h.brief??null,h.nextStep??null,h.transcriptPath,h.turnsIncluded,h.turnsOmitted,h.totalTurns,JSON.stringify(h.workersTransferred),h.parentHandoffId??null,h.createdAt,h.sourceCoordinatorId??null,h.targetCoordinatorId??null])
  return h
 }
 handoff(id:string){const r=this.db.query('SELECT * FROM handoffs WHERE id=?').get(id)as any;return r?this.rowHandoff(r):undefined}
 updateHandoffTarget(id:string,targetPane:string,targetWindowKey:string,workersTransferred:string[],targetCoordinatorId?:string){
  this.db.run('UPDATE handoffs SET targetPane=?,targetWindowKey=?,workersTransferred=?,targetCoordinatorId=? WHERE id=?',[targetPane,targetWindowKey,JSON.stringify(workersTransferred),targetCoordinatorId??null,id])
  return this.handoff(id)
 }
 transferPaneWorkers(fromPane:string,toPane:string,toWindowKey:string,workerIds?:readonly string[]){
  return this.db.transaction(()=>{
   const selected=workerIds===undefined?null:JSON.stringify(workerIds)
   const workerFilter=`pane=?1 AND coordinatorId IS NULL AND NOT COALESCE(dismissed,0) AND (?2 IS NULL OR id IN (SELECT value FROM json_each(?2)))`
   const wakeFilter=`pane=?1 AND coordinatorId IS NULL AND status='pending' AND (?2 IS NULL OR workerId IN (SELECT id FROM workers WHERE ${workerFilter}))`
   const rows=this.db.query<{id:string},[string,string|null]>(`SELECT id FROM workers WHERE ${workerFilter}`).all(fromPane,selected)
   const wakes=this.db.query<WakeRecord,[string,string|null]>(`SELECT * FROM wakes WHERE ${wakeFilter} ORDER BY createdAt`).all(fromPane,selected)
   this.db.run(`UPDATE wakes SET pane=?3,windowKey=?4 WHERE ${wakeFilter}`,[fromPane,selected,toPane,toWindowKey])
   this.db.run(`UPDATE workers SET pane=?3,windowKey=?4 WHERE ${workerFilter}`,[fromPane,selected,toPane,toWindowKey])
   return {workerIds:rows.map(r=>r.id),wakes}
  }).immediate()
 }
 recentModels(agent?:string,coordinatorId?:string):{agent:string;model:string;effort?:string}[]{
  const rows=this.db.query<{agent:string;model:string;effort:string|null},[string|null,string|null]>(`SELECT agent,model,effort FROM (
   SELECT LOWER(targetAgent) AS agent,targetModel AS model,targetEffort AS effort,createdAt AS ts,rowid AS insertion FROM handoffs WHERE targetModel IS NOT NULL AND targetModel!=''
    AND ((?2 IS NULL AND sourceCoordinatorId IS NULL AND targetCoordinatorId IS NULL) OR sourceCoordinatorId=?2 OR targetCoordinatorId=?2)
   UNION ALL
   SELECT LOWER(COALESCE(agent,'codex')) AS agent,COALESCE(executedModel,model) AS model,COALESCE(executedEffort,effort) AS effort,updatedAt AS ts,rowid AS insertion FROM workers WHERE COALESCE(executedModel,model) IS NOT NULL AND COALESCE(executedModel,model)!=''
    AND coordinatorId IS ?2
  ) WHERE (?1 IS NULL OR agent=LOWER(?1)) ORDER BY ts DESC,insertion DESC LIMIT 50`).all(agent??null,coordinatorId??null)
  const seen=new Set<string>(),out:{agent:string;model:string;effort?:string}[]=[]
  for(const row of rows){
   const key=JSON.stringify([row.agent,row.model.toLowerCase()])
   if(seen.has(key))continue
   seen.add(key)
   out.push({agent:row.agent,model:row.model,effort:row.effort??undefined})
  }
  return out
 }
 agentCatalog(agentId?:string):AgentCatalogEntry[]{
  return this.db.query('SELECT * FROM agent_catalog WHERE (?1 IS NULL OR agentId=LOWER(?1)) ORDER BY agentId').all(agentId??null).map((row:any)=>({
   agentId:row.agentId,updatedAt:row.updatedAt,models:JSON.parse(row.models),efforts:JSON.parse(row.efforts),modes:JSON.parse(row.modes),capabilities:JSON.parse(row.capabilities),
  }))
 }
 putAgentCatalog(entry:AgentCatalogEntry){
  this.db.run(`INSERT INTO agent_catalog VALUES (?,?,?,?,?,?) ON CONFLICT(agentId) DO UPDATE SET
   models=excluded.models,efforts=excluded.efforts,modes=excluded.modes,capabilities=excluded.capabilities,updatedAt=excluded.updatedAt
   WHERE excluded.updatedAt>=agent_catalog.updatedAt`,[
   entry.agentId.toLowerCase(),JSON.stringify(entry.models),JSON.stringify(entry.efforts),JSON.stringify(entry.modes),JSON.stringify(entry.capabilities),entry.updatedAt,
  ])
 }
 close(){this.db.close()}
}
