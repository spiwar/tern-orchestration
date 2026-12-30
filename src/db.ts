import type {WorkerImage} from './types'
import {Database} from 'bun:sqlite'
import {createHash} from 'node:crypto'
import {boundedOutput,toolDetails} from './worker-output'
import type {AnnotationInput} from './annotations'
import type {AgentCatalogEntry,DispatchUsage,DispatchRecord,HandoffRecord,HandoffState,PeerMessageRecord,QueuedWorkerMessage,QuestionRecord,ToolEvent,ToolUpdate,TranscriptEntry,WakeRecord,WidgetPlacement,WidgetRecord,WorkerPin,WorkerRecord,WorkerThumbnail} from './types'
import {now,rid} from './types'

export const coordinatorAddressPrefix='@coordinator:'
const ternSummaryEscape=(s:string)=>s.replace(/\n/g,'\\n').replace(/\t/g,'\\t')
export type WakeLink={questionId?:string;dispatchId?:string}
type AnnotationRow=Required<AnnotationInput>&{coordinatorId:string;pane:string;createdAt:number}
export type WakeRow=WakeRecord&{questionId?:string|null;dispatchId?:string|null}
export type OverseerMessageProvenance={decisionId:string;coordinatorId:string;generation:number;epoch:string;dispatchId:string;brokerEpoch:string}
export type OverseerDeliveryRow=OverseerMessageProvenance&{messageId:string;workerId:string;createdAt:number}
export type LiveBinding={coordinatorId:string;pane:string;windowKey:string;connection:string;generation:number;readOnly:0|1|2}
export type ConnectionRecord={pane:string;connection:string;retired:boolean;seq:number}
export const questionSuffix=(questionId:string)=>` Use reply_to_worker("${questionId}", answer).`
export function questionMail(wake:WakeRow,questionId:string){
 return wake.questionId===questionId||(wake.questionId==null&&wake.dispatchId==null&&wake.text.endsWith(questionSuffix(questionId)))
}

export class CoordinatorLeases{
 private bindingsByPane=new Map<string,LiveBinding>()
 private controllersById=new Map<string,LiveBinding>()
 private connections=new Map<string,ConnectionRecord>()
 private activeConnectionByPane=new Map<string,ConnectionRecord>()
 private displaced=new Map<string,Set<string>>()
 nextGeneration=0
 connectionSeq=0

 bindingForPane(pane:string){return this.bindingsByPane.get(pane)}
 controllerFor(coordinatorId:string){return this.controllersById.get(coordinatorId)}
 allBindings(){return [...this.bindingsByPane.values()].sort((a,b)=>a.generation-b.generation)}
 bindingsFor(coordinatorId:string){
  return [...this.bindingsByPane.values()]
   .filter(b=>b.coordinatorId===coordinatorId)
   .sort((a,b)=>a.readOnly-b.readOnly||a.generation-b.generation)
 }
 viewersFor(coordinatorId:string){
  return [...this.bindingsByPane.values()]
   .filter(b=>b.coordinatorId===coordinatorId&&b.readOnly!==0)
   .sort((a,b)=>a.generation-b.generation)
   .map(b=>b.pane)
 }
 controllerIdsForWindow(windowKey:string){
  const ids:string[]=[]
  for(const b of this.controllersById.values())if(b.windowKey===windowKey)ids.push(b.coordinatorId)
  return ids
 }
 setBinding(next:LiveBinding){
  const existing=this.bindingsByPane.get(next.pane)
  if(existing&&existing.readOnly===0&&this.controllersById.get(existing.coordinatorId)===existing){
   this.controllersById.delete(existing.coordinatorId)
  }
  this.bindingsByPane.set(next.pane,next)
  if(next.readOnly===0)this.controllersById.set(next.coordinatorId,next)
 }
 removeBinding(pane:string){
  const existing=this.bindingsByPane.get(pane)
  if(!existing)return
  this.bindingsByPane.delete(pane)
  if(existing.readOnly===0&&this.controllersById.get(existing.coordinatorId)===existing){
   this.controllersById.delete(existing.coordinatorId)
  }
 }
 connection(connection:string){return this.connections.get(connection)}
 registerConnection(pane:string,connection:string){
  this.displaced.delete(pane)
  const active=this.activeConnectionByPane.get(pane)
  if(active)active.retired=true
  const record:ConnectionRecord={pane,connection,retired:false,seq:++this.connectionSeq}
  this.connections.set(connection,record)
  this.activeConnectionByPane.set(pane,record)
  return record
 }
 retireConnection(pane:string,connection:string){
  const record=this.connections.get(connection)
  if(record&&record.pane===pane){
   record.retired=true
   if(this.activeConnectionByPane.get(pane)===record)this.activeConnectionByPane.delete(pane)
  }
  this.clearDisplaced(pane,connection)
 }
 connectionsSince(pane:string,seq:number){
  const matches:ConnectionRecord[]=[]
  for(const record of this.connections.values())if(record.pane===pane&&record.seq>seq)matches.push(record)
  return matches.sort((a,b)=>a.seq-b.seq).map(record=>record.connection)
 }
 private displacedKey(connection:string,coordinatorId:string){return JSON.stringify([connection,coordinatorId])}
 markDisplaced(pane:string,connection:string,coordinatorId:string){
  let entries=this.displaced.get(pane)
  if(!entries)this.displaced.set(pane,entries=new Set())
  entries.add(this.displacedKey(connection,coordinatorId))
 }
 isDisplaced(pane:string,connection:string,coordinatorId:string){
  return this.displaced.get(pane)?.has(this.displacedKey(connection,coordinatorId))??false
 }
 clearDisplaced(pane:string,connection?:string,coordinatorId?:string){
  if(connection===undefined){this.displaced.delete(pane);return}
  const entries=this.displaced.get(pane)
  if(!entries)return
  if(coordinatorId!==undefined){
   entries.delete(this.displacedKey(connection,coordinatorId))
  }else{
   for(const entry of [...entries])if((JSON.parse(entry) as [string,string])[0]===connection)entries.delete(entry)
  }
  if(!entries.size)this.displaced.delete(pane)
 }
 clearLive(){
  this.bindingsByPane.clear()
  this.controllersById.clear()
  this.connections.clear()
  this.activeConnectionByPane.clear()
  this.displaced.clear()
 }
}

type WorkerRow=Omit<WorkerRecord,'agent'|'dismissed'|'filesModified'|'plan'>&{agent:string|null;dismissed:number|null;filesModified:string|null;plan:string|null;pruned:number}
type QuestionRow=Omit<QuestionRecord,'options'|'kind'|'fields'>&{options:string|null;kind:QuestionRecord['kind']|null;fields:string|null}
type WidgetRow=Omit<WidgetRecord,'spec'|'workerId'|'dispatchId'|'promoted'|'generation'|'brokerEpoch'>&{specJson:string|null;workerId:string|null;dispatchId:string|null;promoted:number|null;promotedPlacement:string|null;generation:number|null;brokerEpoch:string|null}
function rowWidget({specJson,promotedPlacement,...row}:WidgetRow):WidgetRecord{
 return {...row,placement:row.workerId&&row.promoted&&promotedPlacement?promotedPlacement as WidgetPlacement:row.placement,
  coordinatorId:row.coordinatorId??undefined,summary:row.summary??undefined,height:row.height??undefined,
  url:row.url??undefined,htmlPath:row.htmlPath??undefined,actionToken:row.actionToken??undefined,spec:specJson?JSON.parse(specJson):undefined,
  workerId:row.workerId??undefined,dispatchId:row.dispatchId??undefined,promoted:row.promoted?true:undefined,generation:row.generation??undefined,brokerEpoch:row.brokerEpoch??undefined}
}
const dispatchFields='id,workerId,task,status,createdAt,finishedAt,followUpOf,clientRequestId,reported'
const hashToken=(token:string)=>createHash('sha256').update(token).digest('hex')

export class Store{
 db:Database
 readonly leases=new CoordinatorLeases()
 constructor(path=':memory:'){
  this.db=new Database(path)
  this.db.exec('PRAGMA busy_timeout=5000')
  this.db.exec('PRAGMA journal_mode=WAL')
  this.db.exec(`CREATE TABLE IF NOT EXISTS workers(id TEXT PRIMARY KEY,name TEXT,windowKey TEXT,pane TEXT,task TEXT,model TEXT,effort TEXT,mode TEXT,status TEXT,dismissed INTEGER,createdAt INTEGER,updatedAt INTEGER,startedAt INTEGER,settledAt INTEGER,summary TEXT,output TEXT,error TEXT,reportPath TEXT,filesModified TEXT,toolCount INTEGER,tokens INTEGER,contextPct REAL,currentDoing TEXT,acpSessionId TEXT,executedModel TEXT,executedEffort TEXT,worktreePath TEXT,worktreeBranch TEXT,cwd TEXT,agent TEXT DEFAULT 'codex');
CREATE TABLE IF NOT EXISTS session_forks(provider TEXT NOT NULL,parentSessionId TEXT NOT NULL,childSessionId TEXT NOT NULL,PRIMARY KEY(provider,childSessionId));
CREATE INDEX IF NOT EXISTS fork_parent ON session_forks(provider,parentSessionId);
CREATE TABLE IF NOT EXISTS dispatches(id TEXT PRIMARY KEY,workerId TEXT,task TEXT,status TEXT,createdAt INTEGER,finishedAt INTEGER,followUpOf TEXT,clientRequestId TEXT,reported INTEGER,assignment TEXT,wakeSuppressed INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS dispatches_worker_created ON dispatches(workerId,createdAt);
CREATE TABLE IF NOT EXISTS worker_messages(id TEXT PRIMARY KEY,workerId TEXT,task TEXT,status TEXT,createdAt INTEGER,deliveredAt INTEGER,dispatchId TEXT);
CREATE TABLE IF NOT EXISTS overseer_deliveries(messageId TEXT PRIMARY KEY,workerId TEXT NOT NULL,decisionId TEXT NOT NULL,coordinatorId TEXT NOT NULL,generation INTEGER NOT NULL,epoch TEXT NOT NULL,dispatchId TEXT NOT NULL,brokerEpoch TEXT NOT NULL,createdAt INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS worker_drafts(coordinatorId TEXT NOT NULL,sessionKey TEXT NOT NULL,workerId TEXT NOT NULL,text TEXT NOT NULL,updatedAt INTEGER NOT NULL,PRIMARY KEY(coordinatorId,sessionKey,workerId));
CREATE INDEX IF NOT EXISTS worker_messages_dispatch ON worker_messages(dispatchId);
CREATE INDEX IF NOT EXISTS worker_messages_pending ON worker_messages(workerId,createdAt) WHERE status='queued';
CREATE TABLE IF NOT EXISTS tool_events(id INTEGER PRIMARY KEY AUTOINCREMENT,toolCallId TEXT,workerId TEXT,dispatchId TEXT,label TEXT,state TEXT,t0 INTEGER,t1 INTEGER,target TEXT,files TEXT,output TEXT);
CREATE INDEX IF NOT EXISTS tool_events_worker ON tool_events(workerId,id);
CREATE INDEX IF NOT EXISTS tool_events_activity ON tool_events(workerId,MAX(t0,COALESCE(t1,t0)));
CREATE TABLE IF NOT EXISTS tool_thumbnails(toolId INTEGER PRIMARY KEY,hash TEXT NOT NULL,workerId TEXT NOT NULL,mime TEXT NOT NULL,width INTEGER NOT NULL,height INTEGER NOT NULL,sourceHash TEXT NOT NULL,path TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS thumbnail_blobs(hash TEXT PRIMARY KEY,bytes BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS questions(id TEXT PRIMARY KEY,workerId TEXT,dispatchId TEXT,question TEXT,options TEXT,status TEXT,answer TEXT,createdAt INTEGER,answeredAt INTEGER);
CREATE TABLE IF NOT EXISTS transcript_entries(id INTEGER PRIMARY KEY AUTOINCREMENT,workerId TEXT,dispatchId TEXT,kind TEXT,text TEXT,createdAt INTEGER,report TEXT);
CREATE INDEX IF NOT EXISTS transcript_worker ON transcript_entries(workerId,id);
CREATE INDEX IF NOT EXISTS transcript_system_dispatch ON transcript_entries(workerId,dispatchId) WHERE kind='system';
CREATE TABLE IF NOT EXISTS chat_annotations(id TEXT PRIMARY KEY,coordinatorId TEXT NOT NULL,pane TEXT NOT NULL,quote TEXT NOT NULL,badge TEXT NOT NULL,note TEXT NOT NULL,tone TEXT NOT NULL,look TEXT NOT NULL,createdAt INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS wakes(id TEXT PRIMARY KEY,windowKey TEXT,pane TEXT,workerId TEXT,kind TEXT,text TEXT,status TEXT,createdAt INTEGER,deliveredAt INTEGER);
CREATE TABLE IF NOT EXISTS widgets(id TEXT PRIMARY KEY,coordinatorId TEXT,pane TEXT NOT NULL,windowKey TEXT NOT NULL,kind TEXT NOT NULL,title TEXT NOT NULL,summary TEXT,placement TEXT NOT NULL,height INTEGER,url TEXT,htmlPath TEXT,specJson TEXT,actionToken TEXT,createdAt INTEGER NOT NULL,workerId TEXT,dispatchId TEXT,promoted INTEGER NOT NULL DEFAULT 0,promotedPlacement TEXT,generation INTEGER,brokerEpoch TEXT);
CREATE INDEX IF NOT EXISTS widgets_owner ON widgets(coordinatorId,createdAt);
CREATE INDEX IF NOT EXISTS widgets_pane ON widgets(pane,createdAt) WHERE coordinatorId IS NULL;
CREATE TABLE IF NOT EXISTS worker_pins(workerId TEXT NOT NULL,target TEXT NOT NULL,id TEXT NOT NULL,dispatchId TEXT NOT NULL,workerName TEXT NOT NULL,quote TEXT NOT NULL,badge TEXT NOT NULL,note TEXT NOT NULL,tone TEXT NOT NULL,look TEXT NOT NULL,createdAt INTEGER NOT NULL,PRIMARY KEY(workerId,target,id));
CREATE TABLE IF NOT EXISTS idempotency_keys(key TEXT PRIMARY KEY,response TEXT,createdAt INTEGER);
CREATE TABLE IF NOT EXISTS agent_catalog(agentId TEXT PRIMARY KEY,models TEXT,efforts TEXT,modes TEXT,capabilities TEXT,updatedAt INTEGER);
CREATE TABLE IF NOT EXISTS coordinators(id TEXT PRIMARY KEY,provider TEXT NOT NULL,sessionId TEXT,launchConnection TEXT,cwd TEXT,generation INTEGER NOT NULL DEFAULT 0,mode TEXT,model TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS coordinators_session ON coordinators(provider,sessionId) WHERE sessionId IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS coordinators_launch ON coordinators(provider,launchConnection) WHERE launchConnection IS NOT NULL;
CREATE TABLE IF NOT EXISTS peer_messages(id TEXT PRIMARY KEY,threadId TEXT NOT NULL,hop INTEGER NOT NULL,fromCoordinatorId TEXT NOT NULL,toCoordinatorId TEXT NOT NULL,replyTo TEXT,body TEXT NOT NULL,createdAt INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_peer_messages_thread ON peer_messages(threadId,createdAt);
CREATE TABLE IF NOT EXISTS handoffs(id TEXT PRIMARY KEY,sourcePane TEXT,sourceWindowKey TEXT,sourceAgent TEXT,targetPane TEXT,targetWindowKey TEXT,targetAgent TEXT,targetModel TEXT,targetEffort TEXT,targetMode TEXT,placement TEXT,cwd TEXT,brief TEXT,nextStep TEXT,transcriptPath TEXT,turnsIncluded INTEGER,turnsOmitted INTEGER,totalTurns INTEGER,workersTransferred TEXT,parentHandoffId TEXT,createdAt INTEGER)`)
  this.db.transaction(()=>{
   for(const [table,column,definition] of [
    ['tool_events','output','TEXT'],['tool_events','kind','TEXT'],['tool_events','diffs','TEXT'],['tool_events','cwd','TEXT'],['tool_events','exitCode','INTEGER'],
    ['tool_events','details','TEXT'],['dispatches','usage','TEXT'],['dispatches','assignment','TEXT'],['dispatches','wakeSuppressed','INTEGER NOT NULL DEFAULT 0'],['transcript_entries','compaction','TEXT'],['transcript_entries','afterToolId','INTEGER'],
    ['transcript_entries','report','TEXT'],['workers','agent',"TEXT DEFAULT 'codex'"],
    ['workers','supportsImages','INTEGER'],['worker_messages','images','TEXT'],['workers','plan','TEXT'],['workers','currentMode','TEXT'],['workers','sessionTitle','TEXT'],
    ['workers','coordinatorId','TEXT'],['workers','interruptedAt','INTEGER'],['workers','pruned','INTEGER NOT NULL DEFAULT 0'],
    ['wakes','coordinatorId','TEXT'],['questions','kind','TEXT'],['questions','fields','TEXT'],
    ['handoffs','sourceCoordinatorId','TEXT'],['handoffs','targetCoordinatorId','TEXT'],
    ['handoffs','state','TEXT'],['handoffs','error','TEXT'],
    ['workers','turnEpoch','INTEGER NOT NULL DEFAULT 0'],['dispatches','tokenHash','TEXT'],['dispatches','tokenRevokedAt','INTEGER'],
    ['wakes','questionId','TEXT'],['wakes','dispatchId','TEXT'],['coordinators','mode','TEXT'],['coordinators','model','TEXT'],
    ['widgets','workerId','TEXT'],['widgets','dispatchId','TEXT'],['widgets','promoted','INTEGER NOT NULL DEFAULT 0'],['widgets','promotedPlacement','TEXT'],['widgets','generation','INTEGER'],['widgets','brokerEpoch','TEXT'],
   ]){
    if(!this.db.query<{name:string},[]>(`PRAGMA table_info(${table})`).all().some(info=>info.name===column)){
     this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
    }
   }
   let legacyMaxGeneration=0
   if(this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coordinator_bindings'").get()){
    legacyMaxGeneration=this.db.query<{gen:number},[]>('SELECT COALESCE(MAX(generation),0) AS gen FROM coordinator_bindings').get()?.gen??0
    if(this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'").get()){
     const seq=this.db.query<{seq:number},[]>("SELECT seq FROM sqlite_sequence WHERE name='coordinator_bindings'").get()?.seq??0
     if(seq>legacyMaxGeneration)legacyMaxGeneration=seq
    }
   }
   this.db.exec(`DROP TABLE IF EXISTS coordinator_bindings;
DROP TABLE IF EXISTS coordinator_connections;
DROP TABLE IF EXISTS coordinator_displaced;`)
   const coordMax=this.db.query<{gen:number},[]>('SELECT COALESCE(MAX(generation),0) AS gen FROM coordinators').get()?.gen??0
   const userVersion=this.db.query<{user_version:number},[]>('PRAGMA user_version').get()?.user_version??0
   const floor=Math.max(coordMax,legacyMaxGeneration,userVersion)
   if(floor>userVersion)this.db.exec(`PRAGMA user_version=${floor}`)
   this.leases.nextGeneration=floor
   this.db.exec(`CREATE INDEX IF NOT EXISTS workers_coordinator ON workers(coordinatorId);
CREATE INDEX IF NOT EXISTS workers_settled ON workers(COALESCE(settledAt,createdAt) DESC,id DESC) WHERE status IN ('done','failed','stopped');
CREATE INDEX IF NOT EXISTS workers_unpruned ON workers(id) WHERE pruned=0 AND status IN ('done','failed','stopped');
CREATE INDEX IF NOT EXISTS wakes_coordinator_pending ON wakes(coordinatorId,createdAt) WHERE status='pending';
CREATE INDEX IF NOT EXISTS questions_worker_pending ON questions(workerId) WHERE status='pending';
CREATE INDEX IF NOT EXISTS wakes_question ON wakes(questionId) WHERE questionId IS NOT NULL;
CREATE INDEX IF NOT EXISTS wakes_dispatch ON wakes(dispatchId) WHERE dispatchId IS NOT NULL;
CREATE INDEX IF NOT EXISTS dispatches_token ON dispatches(tokenHash) WHERE tokenHash IS NOT NULL;
CREATE INDEX IF NOT EXISTS overseer_deliveries_coordinator ON overseer_deliveries(coordinatorId,decisionId);
CREATE INDEX IF NOT EXISTS overseer_deliveries_worker ON overseer_deliveries(workerId);
CREATE INDEX IF NOT EXISTS widgets_worker ON widgets(workerId,createdAt);
CREATE INDEX IF NOT EXISTS worker_pins_worker ON worker_pins(workerId,target,createdAt);
CREATE INDEX IF NOT EXISTS tool_thumbnails_hash ON tool_thumbnails(hash);
CREATE INDEX IF NOT EXISTS tool_thumbnails_worker_hash ON tool_thumbnails(workerId,hash);
CREATE TRIGGER IF NOT EXISTS tool_thumbnails_delete AFTER DELETE ON tool_thumbnails BEGIN
 DELETE FROM thumbnail_blobs WHERE hash=OLD.hash AND NOT EXISTS (SELECT 1 FROM tool_thumbnails WHERE hash=OLD.hash);
END;
CREATE TRIGGER IF NOT EXISTS tool_events_thumbnails_delete AFTER DELETE ON tool_events BEGIN
 DELETE FROM tool_thumbnails WHERE toolId=OLD.id;
END;`)
  }).immediate()
 }
 resolveRoute(coordinatorId:string|null|undefined,fallbackPane:string,fallbackWindowKey:string){
  if(!coordinatorId)return {pane:fallbackPane,windowKey:fallbackWindowKey}
  const controller=this.leases.controllerFor(coordinatorId)
  if(controller)return {pane:controller.pane,windowKey:controller.windowKey}
  const address=coordinatorAddressPrefix+coordinatorId
  return {pane:address,windowKey:address}
 }
 coordinatorRoute(id:string){
  const controller=this.leases.controllerFor(id)
  if(controller)return {pane:controller.pane,windowKey:controller.windowKey}
  if(!this.db.query('SELECT 1 FROM coordinators WHERE id=?').get(id))throw new Error('unknown coordinator')
  const address=coordinatorAddressPrefix+id
  return {pane:address,windowKey:address}
 }
 private rowWorker({pruned,...r}:WorkerRow):WorkerRecord{
  const coordinatorId=r.coordinatorId??undefined
  const route=this.resolveRoute(coordinatorId,r.pane,r.windowKey)
  return{...r,...route,supportsImages:r.supportsImages==null?undefined:!!r.supportsImages,agent:r.agent??'codex',dismissed:!!r.dismissed,filesModified:JSON.parse(r.filesModified||'[]'),model:r.model??undefined,effort:r.effort??undefined,startedAt:r.startedAt??undefined,settledAt:r.settledAt??undefined,summary:r.summary??undefined,output:r.output??undefined,error:r.error??undefined,reportPath:r.reportPath??undefined,tokens:r.tokens??undefined,contextPct:r.contextPct??undefined,currentDoing:r.currentDoing??undefined,acpSessionId:r.acpSessionId??undefined,executedModel:r.executedModel??undefined,executedEffort:r.executedEffort??undefined,worktreePath:r.worktreePath??undefined,worktreeBranch:r.worktreeBranch??undefined,plan:r.plan?JSON.parse(r.plan):undefined,currentMode:r.currentMode??undefined,sessionTitle:r.sessionTitle??undefined,coordinatorId,interruptedAt:r.interruptedAt??undefined}
 }
 private rowWake(r:WakeRow):WakeRow{
  if(!r.coordinatorId||r.status!=='pending')return r
  return {...r,...this.resolveRoute(r.coordinatorId,r.pane,r.windowKey)}
 }
 createWorker(w:Partial<WorkerRecord>&{task:string;pane:string;cwd:string}):WorkerRecord{
  const t=now(),x:WorkerRecord={id:w.id??rid('w'),name:w.name??w.id??'worker',windowKey:w.windowKey??'',mode:'agent',status:'queued',dismissed:false,createdAt:t,updatedAt:t,filesModified:[],toolCount:0,...w,agent:w.agent??'codex'}
  let dbPane=x.pane,dbWindowKey=x.windowKey
  if(x.coordinatorId){
   Object.assign(x,this.coordinatorRoute(x.coordinatorId))
   dbPane=dbWindowKey=coordinatorAddressPrefix+x.coordinatorId
  }
  this.db.run('INSERT INTO workers (id,name,windowKey,pane,task,model,effort,mode,status,dismissed,createdAt,updatedAt,startedAt,settledAt,summary,output,error,reportPath,filesModified,toolCount,tokens,contextPct,currentDoing,acpSessionId,executedModel,executedEffort,worktreePath,worktreeBranch,cwd,agent,plan,currentMode,sessionTitle,coordinatorId,interruptedAt,supportsImages) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',[x.id,x.name,dbWindowKey,dbPane,x.task,x.model??null,x.effort??null,x.mode,x.status,x.dismissed?1:0,x.createdAt,x.updatedAt,x.startedAt??null,x.settledAt??null,x.summary??null,x.output??null,x.error??null,x.reportPath??null,JSON.stringify(x.filesModified),x.toolCount,x.tokens??null,x.contextPct??null,x.currentDoing??null,x.acpSessionId??null,x.executedModel??null,x.executedEffort??null,x.worktreePath??null,x.worktreeBranch??null,x.cwd,x.agent,x.plan?JSON.stringify(x.plan):null,x.currentMode??null,x.sessionTitle??null,x.coordinatorId??null,x.interruptedAt??null,x.supportsImages==null?null:+x.supportsImages])
  return x
 }
 updateWorker(id:string,p:Partial<WorkerRecord>){
  const cur=this.worker(id);if(!cur)throw new Error('unknown worker')
  const x={...cur,interruptedAt:p.status==='running'?undefined:cur.interruptedAt,...p,agent:p.agent??cur.agent,coordinatorId:cur.coordinatorId,updatedAt:now()}
  let dbPane=x.pane,dbWindowKey=x.windowKey
  if(cur.coordinatorId){
   x.pane=cur.pane;x.windowKey=cur.windowKey
   dbPane=dbWindowKey=coordinatorAddressPrefix+cur.coordinatorId
  }
  this.db.run('UPDATE workers SET pane=?,windowKey=?,task=?,model=?,effort=?,mode=?,status=?,dismissed=?,createdAt=?,updatedAt=?,startedAt=?,settledAt=?,summary=?,output=?,error=?,reportPath=?,filesModified=?,toolCount=?,tokens=?,contextPct=?,currentDoing=?,acpSessionId=?,executedModel=?,executedEffort=?,worktreePath=?,worktreeBranch=?,cwd=?,agent=?,plan=?,currentMode=?,sessionTitle=?,interruptedAt=?,supportsImages=?,pruned=CASE WHEN ? THEN 0 ELSE pruned END WHERE id=?',[dbPane,dbWindowKey,x.task,x.model??null,x.effort??null,x.mode,x.status,x.dismissed?1:0,x.createdAt,x.updatedAt,x.startedAt??null,x.settledAt??null,x.summary??null,x.output??null,x.error??null,x.reportPath??null,JSON.stringify(x.filesModified),x.toolCount,x.tokens??null,x.contextPct??null,x.currentDoing??null,x.acpSessionId??null,x.executedModel??null,x.executedEffort??null,x.worktreePath??null,x.worktreeBranch??null,x.cwd,x.agent,x.plan?JSON.stringify(x.plan):null,x.currentMode??null,x.sessionTitle??null,x.interruptedAt??null,x.supportsImages==null?null:+x.supportsImages,+(x.status==='running'||x.status==='queued'),x.id])
  return x
 }
 worker(id:string){const r=this.db.query<WorkerRow,[string]>('SELECT * FROM workers WHERE id=?').get(id);return r?this.rowWorker(r):undefined}
 workerForCoordinator(coordinatorId:string,id:string){
  const r=this.db.query<WorkerRow,[string,string]>('SELECT * FROM workers WHERE coordinatorId=? AND id=?').get(coordinatorId,id)
  return r?this.rowWorker(r):undefined
 }
 workers(pane?:string,includeDismissed=false){
  if(pane===undefined)return this.db.query<WorkerRow,[number]>('SELECT * FROM workers WHERE ? OR NOT COALESCE(dismissed,0)').all(+includeDismissed).map(r=>this.rowWorker(r))
  const lease=this.leases.bindingForPane(pane)
  if(lease)return lease.readOnly===0?this.workersForCoordinator(lease.coordinatorId,includeDismissed):[]
  if(pane.startsWith(coordinatorAddressPrefix)){
   const coordinatorId=pane.slice(coordinatorAddressPrefix.length)
   return this.leases.controllerFor(coordinatorId)?[]:this.workersForCoordinator(coordinatorId,includeDismissed)
  }
  return this.legacyWorkers(pane,includeDismissed)
 }
 legacyWorkers(pane?:string,includeDismissed=false){
  return this.db.query<WorkerRow,[string|null,number]>(`SELECT * FROM workers WHERE coordinatorId IS NULL
   AND (?1 IS NULL OR pane=?1) AND (?2 OR NOT COALESCE(dismissed,0))`).all(pane??null,+includeDismissed).map(r=>this.rowWorker(r))
 }
 workersForCoordinator(coordinatorId:string,includeDismissed=false){
  return this.db.query<WorkerRow,[string,number]>('SELECT * FROM workers WHERE coordinatorId=? AND (? OR NOT COALESCE(dismissed,0))').all(coordinatorId,+includeDismissed).map(r=>this.rowWorker(r))
 }
 pruneWorkerHistory(busy:ReadonlySet<string>=new Set(),removedWidgetIds?:string[]){
  const removed:string[]=[]
  const more=this.db.transaction(()=>{
   const batchSize=128
   type Candidate={id:string;transcript_entries:number|null;tool_events:number|null}
   const candidates=this.db.query<Candidate,[string,number]>(`SELECT id,
    (SELECT id FROM transcript_entries WHERE workerId=old.id ORDER BY id DESC LIMIT 1 OFFSET 128) AS transcript_entries,
    (SELECT id FROM tool_events WHERE workerId=old.id ORDER BY id DESC LIMIT 1 OFFSET 32) AS tool_events
    FROM workers AS old INDEXED BY workers_unpruned
    WHERE pruned=0 AND status IN ('done','failed','stopped')
    AND id NOT IN (SELECT id FROM workers WHERE status IN ('done','failed','stopped')
     ORDER BY COALESCE(settledAt,createdAt) DESC,id DESC LIMIT 40)
    AND id NOT IN (SELECT value FROM json_each(?))
    AND NOT EXISTS (SELECT 1 FROM dispatches WHERE workerId=old.id AND status='running')
    AND NOT EXISTS (SELECT 1 FROM questions WHERE workerId=old.id AND status='pending')
    AND NOT EXISTS (SELECT 1 FROM worker_messages WHERE workerId=old.id AND status='queued')
    LIMIT ?`).all(JSON.stringify([...busy]),batchSize)
   const completed:string[]=[]
   let remaining=2048
   for(const worker of candidates){
    for(const table of ['transcript_entries','tool_events'] as const){
     const cutoff=worker[table]
     if(cutoff===null)continue
     remaining-=this.db.query(`DELETE FROM ${table} WHERE id IN (
      SELECT id FROM ${table} WHERE workerId=? AND id<=? ORDER BY id LIMIT ?
     )`).run(worker.id,cutoff,remaining).changes
     if(!remaining)break
    }
    if(!remaining)break
    completed.push(worker.id)
   }
   if(completed.length){
    const ids=JSON.stringify(completed)
    this.db.query('UPDATE workers SET pruned=1 WHERE id IN (SELECT value FROM json_each(?))').run(ids)
    removed.push(...this.db.query<{id:string},[string]>('SELECT id FROM widgets WHERE workerId IS NOT NULL AND COALESCE(promoted,0)=0 AND workerId IN (SELECT value FROM json_each(?))').all(ids).map(row=>row.id))
    this.db.query('DELETE FROM widgets WHERE workerId IS NOT NULL AND COALESCE(promoted,0)=0 AND workerId IN (SELECT value FROM json_each(?))').run(ids)
    this.db.query('DELETE FROM worker_pins WHERE workerId IN (SELECT value FROM json_each(?))').run(ids)
   }
   return !remaining||candidates.length===batchSize
  }).immediate()
  if(removed.length)removedWidgetIds?.push(...removed)
  return more
 }
 recoverWorkers():{workerId:string}[]{
  const queued=this.db.transaction(()=>{
   const t=now()
   this.db.run("UPDATE wakes SET status='cancelled',deliveredAt=? WHERE status='pending' AND id GLOB 'monitor:*'",[t])
   if(this.hasTable('monitor_deliveries')){
    this.db.run(`UPDATE worker_messages SET status='cancelled' WHERE status='queued' AND EXISTS (
     SELECT 1 FROM monitor_deliveries d WHERE d.messageId=worker_messages.id AND d.workerId=worker_messages.workerId)`)
   }
   const staleWakes=this.db.query<{id:string},[number]>("UPDATE wakes SET status='cancelled',deliveredAt=? WHERE status='pending' AND id GLOB 'overseer:*' RETURNING id").all(t)
   for(const {id} of staleWakes)this.finalizeOverseerWake(id,'cancelled')
   const actionableQuestion=(alias:string)=>`(${alias}.kind IS 'question' AND COALESCE((
    SELECT d.id=${alias}.dispatchId AND d.status<>'done' AND w.status<>'done'
    FROM dispatches d JOIN workers w ON w.id=d.workerId
    WHERE d.workerId=${alias}.workerId ORDER BY d.createdAt DESC,d.rowid DESC LIMIT 1),0))`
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
INSERT OR IGNORE INTO coordinators(id,provider)
 SELECT 'legacy-wake:'||w.id,'' FROM wakes w WHERE w.coordinatorId IS NULL AND NOT EXISTS (SELECT 1 FROM workers WHERE id=w.workerId);`)
   this.db.run(`UPDATE workers SET coordinatorId='legacy-worker:'||id,pane=?1||'legacy-worker:'||id,windowKey=?1||'legacy-worker:'||id WHERE coordinatorId IS NULL`,[coordinatorAddressPrefix])
   this.db.run(`UPDATE wakes SET (coordinatorId,pane,windowKey)=(
    SELECT id,?1||id,?1||id FROM coordinators WHERE id=COALESCE((SELECT coordinatorId FROM workers WHERE id=wakes.workerId),'legacy-wake:'||wakes.id)
   ) WHERE coordinatorId IS NULL`,[coordinatorAddressPrefix])
   return this.db.query<{workerId:string},[]>("SELECT DISTINCT workerId FROM worker_messages WHERE status='queued'").all()
  }).immediate()
  this.leases.clearLive()
  return queued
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
 createDispatch({token,assignment,...d}:Partial<DispatchRecord>&{workerId:string;task:string;token?:string;assignment?:string}):DispatchRecord{
  const x:DispatchRecord={id:d.id??rid('d'),status:'running',createdAt:now(),reported:false,...d}as DispatchRecord
  this.db.transaction(()=>{
   this.db.run('INSERT INTO dispatches (id,workerId,task,status,createdAt,finishedAt,followUpOf,clientRequestId,reported,tokenHash,assignment) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [x.id,x.workerId,x.task,x.status,x.createdAt,x.finishedAt??null,x.followUpOf??null,x.clientRequestId??null,x.reported?1:0,token?hashToken(token):null,assignment??null])
   this.db.run('UPDATE workers SET turnEpoch=turnEpoch+1,pruned=0 WHERE id=?',[x.workerId])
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
 setDispatchWakeSuppressed(id:string,suppressed:boolean){
  this.db.run('UPDATE dispatches SET wakeSuppressed=? WHERE id=?',[suppressed?1:0,id])
 }
 dispatchWakeStates(workerId:string){
  return this.db.query<{id:string;wakeSuppressed:number},[string]>('SELECT id,wakeSuppressed FROM dispatches WHERE workerId=? ORDER BY createdAt,rowid').all(workerId)
   .map(row=>({id:row.id,suppressed:!!row.wakeSuppressed}))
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
 dispatchAssignment(id:string){
  return this.db.query<{assignment:string|null},[string]>('SELECT assignment FROM dispatches WHERE id=?').get(id)?.assignment??undefined
 }
 updateUsage(workerId:string,id:string,usage:DispatchUsage){
  const patch={...usage,currency:usage.cost==null?undefined:usage.currency??null}
  this.db.run("UPDATE dispatches SET usage=json_patch(COALESCE(usage,'{}'),?) WHERE workerId=? AND id=?",[JSON.stringify(patch),workerId,id])
 }
 dispatchesFor(workerId:string){
  type Row=Omit<DispatchRecord,'usage'>&{usage:string|null}
  return this.db.query<Row,[string]>(`SELECT ${dispatchFields},usage FROM dispatches WHERE workerId=? ORDER BY createdAt,rowid`).all(workerId)
   .map(d=>({...d,reported:!!d.reported,usage:d.usage?JSON.parse(d.usage):undefined}))
 }
 latestDispatchFor(workerId:string){return this.db.query<DispatchRecord,[string]>(`SELECT ${dispatchFields} FROM dispatches WHERE workerId=? ORDER BY createdAt DESC,rowid DESC LIMIT 1`).get(workerId)}
 enqueueWorkerMessage(workerId:string,task:string,images?:WorkerImage[]):QueuedWorkerMessage{
  const message:QueuedWorkerMessage={id:rid('msg'),workerId,task,status:'queued',createdAt:now()}
  this.db.run('INSERT INTO worker_messages (id,workerId,task,status,createdAt,images) VALUES (?,?,?,?,?,?)',[message.id,workerId,task,message.status,message.createdAt,images?.length?JSON.stringify(images):null])
  if(images?.length)message.images=images
  return message
 }
 workerMessage(workerId:string,id:string){
  return this.db.query<{task:string;status:string;dispatchId:string|null},[string,string]>('SELECT task,status,dispatchId FROM worker_messages WHERE workerId=? AND id=?').get(workerId,id)
 }
 hasPendingWorkerMessages(workerId:string){
  return this.db.query("SELECT 1 FROM worker_messages WHERE workerId=? AND status='queued' LIMIT 1").get(workerId)!==null
 }
 dispatchImages(dispatchId:string):WorkerImage[]|undefined{
  const rows=this.db.query<{images:string},[string]>("SELECT images FROM worker_messages WHERE dispatchId=? AND status='delivered' AND images IS NOT NULL ORDER BY createdAt,rowid").all(dispatchId)
  if(rows.length)return rows.flatMap(row=>JSON.parse(row.images))
 }
 workerDraft(coordinatorId:string,sessionKey:string,workerId:string){
  return this.db.query<{text:string},[string,string,string]>('SELECT text FROM worker_drafts WHERE coordinatorId=? AND sessionKey=? AND workerId=?').get(coordinatorId,sessionKey,workerId)?.text
 }
 saveWorkerDraft(coordinatorId:string,sessionKey:string,workerId:string,text:string){
  const key=[coordinatorId,sessionKey,workerId]
  this.db.transaction(()=>{
   if(!text||text.length>65536){
    this.db.run('DELETE FROM worker_drafts WHERE coordinatorId=? AND sessionKey=? AND workerId=?',key)
    return
   }
   this.db.run('INSERT OR REPLACE INTO worker_drafts VALUES (?,?,?,?,?)',[...key,text,now()])
   this.db.run('DELETE FROM worker_drafts WHERE rowid IN (SELECT rowid FROM worker_drafts ORDER BY updatedAt DESC,rowid DESC LIMIT -1 OFFSET 128)')
  }).immediate()
 }
 takeQueuedWorkerMessage(workerId:string,messageId:string){
  return this.db.transaction(()=>{
   const row=this.db.query<QueuedWorkerMessage,[string,string]>(
    "UPDATE worker_messages SET status='cancelled' WHERE workerId=? AND id=? AND status='queued' RETURNING id,workerId,task,status,createdAt"
   ).get(workerId,messageId)
   if(row){
    this.finalizeOverseerDelivery(messageId,'discarded')
    this.deleteOverseerDelivery(messageId)
   }
   return row
  }).immediate()
 }
 private hasTable(name:string){
  return this.db.query<{name:string},[string]>("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name)!==null
 }
 finalizeOverseerDecision(decisionId:string,outcome:'injected'|'discarded',dispatchId?:string):boolean{
  if(typeof decisionId!=='string'||!decisionId||!this.hasTable('overseer_decisions'))return false
  return this.db.run(`UPDATE overseer_decisions SET action=?1,dispatchId=COALESCE(?3,dispatchId),
   revision=CASE WHEN ?1='injected' THEN COALESCE((SELECT revision FROM overseer_policies WHERE coordinatorId=overseer_decisions.coordinatorId),revision) ELSE revision END
   WHERE id=?2 AND action='queued'`,[outcome,decisionId,dispatchId??null]).changes>0
 }
 private finalizeOverseerWake(id:string,status:'delivered'|'cancelled'){
  if(!id.startsWith('overseer:'))return
  this.finalizeOverseerDecision(id.slice('overseer:'.length),status==='delivered'?'injected':'discarded')
 }
 private finalizeOverseerDelivery(messageId:string,outcome:'injected'|'discarded'){
  if(!this.hasTable('overseer_deliveries'))return
  const row=this.db.query<{decisionId:string},[string]>('SELECT decisionId FROM overseer_deliveries WHERE messageId=?').get(messageId)
  if(row)this.finalizeOverseerDecision(row.decisionId,outcome)
 }
 private finalizeQueuedOverseerDeliveries(workerId:string,outcome:'injected'|'discarded',dispatchId?:string){
  if(!this.hasTable('overseer_deliveries'))return
  const rows=this.db.query<{decisionId:string},[string]>(`SELECT d.decisionId FROM overseer_deliveries d JOIN worker_messages m ON m.id=d.messageId AND m.workerId=d.workerId
   WHERE d.workerId=? AND m.status='queued'`).all(workerId)
  for(const row of rows)this.finalizeOverseerDecision(row.decisionId,outcome,dispatchId)
 }
 recordOverseerDelivery(messageId:string,workerId:string,p:OverseerMessageProvenance){
  if(!this.hasTable('overseer_deliveries'))return
  this.db.run('INSERT OR REPLACE INTO overseer_deliveries(messageId,workerId,decisionId,coordinatorId,generation,epoch,dispatchId,brokerEpoch,createdAt) VALUES (?,?,?,?,?,?,?,?,?)',
   [messageId,workerId,p.decisionId,p.coordinatorId,p.generation,p.epoch,p.dispatchId,p.brokerEpoch,now()])
 }
 overseerDeliveriesForWorker(workerId:string){
  if(!this.hasTable('overseer_deliveries'))return []
  return this.db.query<OverseerDeliveryRow,[string]>(`SELECT d.* FROM overseer_deliveries d JOIN worker_messages m ON m.id=d.messageId AND m.workerId=d.workerId
   WHERE d.workerId=? AND m.status='queued' ORDER BY d.createdAt,d.rowid`).all(workerId)
 }
 overseerDeliveriesForCoordinator(coordinatorId:string,decisionIds?:readonly string[]){
  if(decisionIds&&!decisionIds.length)return []
  if(!this.hasTable('overseer_deliveries'))return []
  const filter=decisionIds?` AND d.decisionId IN (${decisionIds.map(()=>'?').join(',')})`:''
  return this.db.query<OverseerDeliveryRow,any[]>(`SELECT d.* FROM overseer_deliveries d JOIN worker_messages m ON m.id=d.messageId AND m.workerId=d.workerId
   WHERE d.coordinatorId=? AND m.status='queued'${filter} ORDER BY d.createdAt,d.rowid`).all(coordinatorId,...(decisionIds?[...decisionIds]:[]))
 }
 overseerDeliveries(workerId?:string){
  if(workerId)return this.overseerDeliveriesForWorker(workerId)
  if(!this.hasTable('overseer_deliveries'))return []
  return this.db.query<OverseerDeliveryRow,[]>(`SELECT d.* FROM overseer_deliveries d JOIN worker_messages m ON m.id=d.messageId AND m.workerId=d.workerId
   WHERE m.status='queued' ORDER BY d.createdAt,d.rowid`).all()
 }
 deleteOverseerDelivery(messageId:string){
  if(!this.hasTable('overseer_deliveries'))return 0
  return this.db.run('DELETE FROM overseer_deliveries WHERE messageId=?',[messageId]).changes
 }
 queuedWorkerMessages(workerId:string,includeImages=true):QueuedWorkerMessage[]{
  const fields=includeImages?',images':''
  return this.db.query<Omit<QueuedWorkerMessage,'images'>&{images?:string|null},[string]>(`SELECT id,workerId,task,status,createdAt${fields} FROM worker_messages WHERE workerId=? AND status='queued' ORDER BY createdAt,rowid`).all(workerId)
   .map(({images,...row})=>images?{...row,images:JSON.parse(images)}:row)
 }
 claimQueuedWorkerMessages(workerId:string,dispatchId:string,includeImages=true):QueuedWorkerMessage[]{
  return this.db.transaction(()=>{
   const messages=this.queuedWorkerMessages(workerId,includeImages),deliveredAt=now()
   this.finalizeQueuedOverseerDeliveries(workerId,'injected',dispatchId)
   this.db.run("UPDATE worker_messages SET status='delivered',deliveredAt=?,dispatchId=? WHERE workerId=? AND status='queued'",[deliveredAt,dispatchId,workerId])
   for(const message of messages)this.deleteOverseerDelivery(message.id)
   return messages.map(message=>({...message,status:'delivered' as const,deliveredAt,dispatchId}))
  }).immediate()
 }
 cancelQueuedWorkerMessages(workerId:string):number{
  return this.db.transaction(()=>{
   const ids=this.db.query<{id:string},[string]>("SELECT id FROM worker_messages WHERE workerId=? AND status='queued'").all(workerId)
   this.finalizeQueuedOverseerDeliveries(workerId,'discarded')
   const changes=this.db.run("UPDATE worker_messages SET status='cancelled' WHERE workerId=? AND status='queued'",[workerId]).changes
   for(const {id} of ids)this.deleteOverseerDelivery(id)
   return changes
  }).immediate()
 }
 idempotent(key:string,make:()=>any){
  const hit=this.db.query('SELECT response FROM idempotency_keys WHERE key=?').get(key)as any
  if(hit)return{...JSON.parse(hit.response),idempotent_replay:true}
  const response=make();this.db.run('INSERT INTO idempotency_keys VALUES (?,?,?)',[key,JSON.stringify(response),now()]);return response
 }
 getIdempotent(key:string){const r=this.db.query('SELECT response FROM idempotency_keys WHERE key=?').get(key)as any;return r?JSON.parse(r.response):undefined}
 putIdempotent(key:string,response:any){this.db.run('INSERT OR REPLACE INTO idempotency_keys VALUES (?,?,?)',[key,JSON.stringify(response),now()])}
 addTool(e:Omit<ToolEvent,'id'>){this.upsertTool(e)}
 recordToolActivity(workerId:string,dispatchId:string,inserted:boolean,doing:string){
  this.db.run(`UPDATE workers SET updatedAt=?,toolCount=toolCount+?,currentDoing=CASE WHEN ?=(
   SELECT id FROM dispatches WHERE workerId=workers.id ORDER BY createdAt DESC,rowid DESC LIMIT 1
  ) THEN COALESCE(?,currentDoing) ELSE currentDoing END WHERE id=?`,[now(),+inserted,dispatchId,doing||null,workerId])
 }
 private rowTool({details,...r}:any){
  const {fileCounts,...rest}=JSON.parse(details||'{}')
  const event:ToolEvent={...r,...rest,files:JSON.parse(r.files||'[]'),output:r.output??undefined,kind:r.kind??undefined,diffs:r.diffs?JSON.parse(r.diffs):undefined,cwd:r.cwd??undefined,exitCode:r.exitCode??undefined}
  return {event,fileCounts}
 }
 upsertTool(e:ToolUpdate){
  const row=e.toolCallId&&this.db.query('SELECT * FROM tool_events WHERE workerId=? AND dispatchId=? AND toolCallId=?').get(e.workerId,e.dispatchId,e.toolCallId)
  const previous=row?this.rowTool(row):undefined
  const old=previous?.event
  const {output,details,diffs,fileCounts}=toolDetails(e,old,previous?.fileCounts)
  if(old){
   const label=e.label.trim()
   const generic=/^(?:exec_command|shell_command|shell|bash|tool|run_command|mcp)$/i
   const keepLabel=!label||generic.test(label)&&old.label.trim()&&!generic.test(old.label.trim())
   const target=e.target?.trim()
   const flattened=old.target?.replace(/\s+/g,' ')
   const keepCommand=old.kind==='execute'&&target&&(
    e.locations?.some(l=>l.path===target)||e.diffs?.some(d=>d.path===target)||
    flattened&&(target===flattened||flattened.startsWith(target))
   )
   if(keepCommand)details.commandTruncated=old.commandTruncated
   const incomingKind=typeof e.kind==='string'?e.kind.trim():''
   const genericKind=!incomingKind||/^(?:other|unknown|tool|generic)$/i.test(incomingKind)
   const kind=old.kind==='mcp'&&incomingKind==='execute'?old.kind
    :old.kind&&(genericKind||incomingKind==='execute'&&old.kind==='read')?old.kind
    :incomingKind||old.kind
   const stored=JSON.stringify({...details,fileCounts})
   const event:ToolEvent={...old,label:keepLabel?old.label:label,target:keepCommand?old.target:target||old.target,
    state:old.state!=='run'&&e.state==='run'?old.state:e.state??old.state,t1:old.t1??e.t1,files:e.files?[...new Set([...(old.files??[]),...e.files])]:old.files,output,...details,
    kind,diffs,cwd:e.cwd??old.cwd,exitCode:e.exitCode??old.exitCode}
   this.db.run('UPDATE tool_events SET label=?,state=?,t1=?,target=?,files=?,output=?,kind=?,diffs=?,cwd=?,exitCode=?,details=? WHERE id=?',
    [event.label,event.state,event.t1??null,event.target??null,JSON.stringify(event.files??[]),event.output??null,event.kind??null,event.diffs?JSON.stringify(event.diffs):null,event.cwd??null,event.exitCode??null,stored,event.id!])
   return{inserted:false,event}
  }
  const stored=JSON.stringify({...details,fileCounts})
  const state=e.state??'run'
  const insert=this.db.run('INSERT INTO tool_events(toolCallId,workerId,dispatchId,label,state,t0,t1,target,files,output,kind,diffs,cwd,exitCode,details) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
   [e.toolCallId??null,e.workerId,e.dispatchId,e.label,state,e.t0,e.t1??null,e.target??null,JSON.stringify(e.files??[]),output??null,e.kind??null,diffs?JSON.stringify(diffs):null,e.cwd??null,e.exitCode??null,stored])
  const {outputMode,...event}=e
  return{inserted:true,event:{...event,diffs,output,...details,state,id:Number(insert.lastInsertRowid)}}
 }
 saveToolThumbnail(workerId:string,toolId:number,thumbnail:WorkerThumbnail,bytes:Uint8Array):boolean{
  return this.db.transaction(()=>{
   if(!this.db.query("SELECT 1 FROM tool_events WHERE id=? AND workerId=? AND state='ok'").get(toolId,workerId))return false
   const linked=this.db.run('INSERT OR IGNORE INTO tool_thumbnails(toolId,hash,workerId,mime,width,height,sourceHash,path) VALUES (?,?,?,?,?,?,?,?)',
    [toolId,thumbnail.id,workerId,thumbnail.mime,thumbnail.width,thumbnail.height,thumbnail.sourceHash,thumbnail.path])
   if(!linked.changes)return false
   this.db.run('INSERT OR IGNORE INTO thumbnail_blobs(hash,bytes) VALUES (?,?)',[thumbnail.id,bytes])
   return true
  }).immediate()
 }
 toolThumbnail(workerId:string,id:string):Uint8Array|undefined{
  const row=this.db.query<{bytes:Uint8Array},[string,string]>(`SELECT b.bytes FROM thumbnail_blobs b
   WHERE b.hash=? AND EXISTS (SELECT 1 FROM tool_thumbnails t WHERE t.hash=b.hash AND t.workerId=?) LIMIT 1`).get(id,workerId)
  return row?row.bytes:undefined
 }
 hasToolThumbnail(toolId:number){return this.db.query('SELECT 1 FROM tool_thumbnails WHERE toolId=? LIMIT 1').get(toolId)!==null}
 trayWorkers(pane:string,coordinatorId?:string){
  type Row=WorkerRow&{dispatchId:string|null;usage:string|null;lastTool:number|null;followUpAt:number|null}
  return this.db.query<Row,[string|null,string]>(`SELECT w.*,d.id AS dispatchId,d.usage,CASE WHEN d.followUpOf IS NOT NULL THEN d.createdAt END AS followUpAt,
   (SELECT MAX(t0,COALESCE(t1,t0)) FROM tool_events WHERE workerId=w.id ORDER BY MAX(t0,COALESCE(t1,t0)) DESC LIMIT 1) AS lastTool
   FROM workers w LEFT JOIN dispatches d ON d.rowid=(
    SELECT rowid FROM dispatches WHERE workerId=w.id ORDER BY createdAt DESC,rowid DESC LIMIT 1)
   WHERE w.coordinatorId IS ?1 AND (?1 IS NOT NULL OR w.pane=?2) AND NOT COALESCE(w.dismissed,0)`)
   .all(coordinatorId??null,pane).map(row=>({
    worker:this.rowWorker(row),dispatchId:row.dispatchId??undefined,usage:row.usage?JSON.parse(row.usage) as DispatchUsage:undefined,
    activityAt:Math.max(row.settledAt??row.startedAt??row.createdAt,row.lastTool??0,row.followUpAt??0),
   }))
 }
 trayEvents(workerId:string){
  return this.db.query(`SELECT id,workerId,dispatchId,toolCallId,label,state,t0,t1,target,files,kind,cwd,exitCode,
   json_remove(details,'$.fileCounts','$.rawOutput','$.content','$.locations') AS details
   FROM tool_events WHERE workerId=? ORDER BY id DESC LIMIT 8`).all(workerId).reverse().map(row=>this.rowTool(row).event)
 }
 tools(workerId:string,limit=20){return this.db.query('SELECT * FROM tool_events WHERE workerId=? ORDER BY id DESC LIMIT ?').all(workerId,limit).map(r=>{
  const {event}=this.rowTool(r)
  return event.output?{...event,...boundedOutput(event.output,event.totalChars,2000)}:event
 })}
 toolsForView(workerId:string){
  type Row=Record<string,unknown>&{thumbnailHash:string|null;thumbnailMime:string|null;thumbnailWidth:number|null;thumbnailHeight:number|null;thumbnailSourceHash:string|null;thumbnailPath:string|null}
  return this.db.query<Row,[string]>(`SELECT e.*,t.hash AS thumbnailHash,t.mime AS thumbnailMime,t.width AS thumbnailWidth,t.height AS thumbnailHeight,
   t.sourceHash AS thumbnailSourceHash,t.path AS thumbnailPath FROM tool_events e LEFT JOIN tool_thumbnails t ON t.toolId=e.id
   WHERE e.workerId=? ORDER BY e.t0 DESC,e.id DESC LIMIT 200`).all(workerId).reverse().map(row=>{
   const {thumbnailHash,thumbnailMime,thumbnailWidth,thumbnailHeight,thumbnailSourceHash,thumbnailPath,...rest}=row
   const event=this.rowTool(rest).event
   return thumbnailHash?{...event,thumbnail:{id:thumbnailHash,mime:thumbnailMime!,width:thumbnailWidth!,height:thumbnailHeight!,sourceHash:thumbnailSourceHash!,path:thumbnailPath!}}:event
  })
 }
 transcript(e:Omit<TranscriptEntry,'id'>){
  this.db.run(`INSERT INTO transcript_entries(workerId,dispatchId,kind,text,createdAt,report,compaction,afterToolId)
   VALUES (?,?,?,?,?,?,?,(SELECT COALESCE(MAX(id),0) FROM tool_events WHERE workerId=?))`,
   [e.workerId,e.dispatchId,e.kind,e.text,e.createdAt,e.report?JSON.stringify(e.report):null,e.compaction?JSON.stringify(e.compaction):null,e.workerId])
 }
 uniqueSystemEntry(workerId:string,header:string,prefix:string,dispatchId?:string){
  const target=ternSummaryEscape(prefix),matches=new Set<string>()
  const entries=this.db.query<{text:string},[string,string,string|null]>(`SELECT text FROM transcript_entries
   WHERE workerId=?1 AND kind='system' AND (?3 IS NULL OR dispatchId=?3) AND instr(text,?2)=1`).all(workerId,header,dispatchId??null)
  for(const {text} of entries){
   const task=text.slice(header.length)
   if(ternSummaryEscape(task).startsWith(target))matches.add(task)
   if(matches.size>1)return undefined
  }
  return matches.values().next().value
 }
 transcriptFor(workerId:string){
  type Row=Omit<TranscriptEntry,'report'|'compaction'>&{report:string|null;compaction:string|null}
  return this.db.query<Row,[string]>('SELECT * FROM transcript_entries WHERE workerId=? ORDER BY id').all(workerId)
   .map((e):TranscriptEntry=>({...e,compaction:e.compaction?JSON.parse(e.compaction):undefined,report:e.report?JSON.parse(e.report):undefined}))
 }
 question(q:Partial<QuestionRecord>&{workerId:string;dispatchId:string;question:string}):QuestionRecord{
  const x:QuestionRecord={id:q.id??rid('q'),status:'pending',createdAt:now(),...q}as QuestionRecord
  this.db.run('INSERT INTO questions (id,workerId,dispatchId,question,options,status,answer,createdAt,answeredAt,kind,fields) VALUES (?,?,?,?,?,?,?,?,?,?,?)',[x.id,x.workerId,x.dispatchId,x.question,JSON.stringify(x.options??null),x.status,x.answer??null,x.createdAt,x.answeredAt??null,x.kind??null,JSON.stringify(x.fields??null)]);return x
 }
 answerQuestion(id:string,answer:string){
  return this.db.run("UPDATE questions SET status='answered',answer=?,answeredAt=? WHERE id=? AND status='pending'",[answer,now(),id]).changes>0
 }
 private rowQuestion(r:QuestionRow):QuestionRecord{
  return {...r,options:r.options?JSON.parse(r.options)??undefined:undefined,fields:r.fields?JSON.parse(r.fields)??undefined:undefined,kind:r.kind??undefined}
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
 cancelQuestionAndWakes(q:QuestionRecord){
  return this.db.transaction(()=>{
   this.cancelQuestion(q.id)
   const wakes=this.pendingWakesForQuestion(q.workerId,q.id)
   for(const wake of wakes)this.markWake(wake.id,'cancelled')
   return wakes
  }).immediate()
 }
 pendingWakesForQuestion(workerId:string,questionId:string){
  return this.db.query<WakeRow,[string,string,string]>(`SELECT * FROM wakes WHERE status='pending' AND workerId=?1
   AND (questionId=?2 OR (questionId IS NULL AND dispatchId IS NULL AND substr(text,-length(?3))=?3)) ORDER BY createdAt,rowid`).all(workerId,questionId,questionSuffix(questionId))
   .map(w=>this.rowWake(w))
 }
 pendingQuestionsForCoordinator(coordinatorId:string){
  return this.db.query<QuestionRow,[string]>("SELECT q.* FROM workers w JOIN questions q ON q.workerId=w.id WHERE w.coordinatorId=? AND q.status='pending' ORDER BY q.createdAt,q.rowid")
   .all(coordinatorId).map(q=>this.rowQuestion(q))
 }
 wake(w:Partial<WakeRecord>&WakeLink&{windowKey:string;pane:string;kind:string;text:string}):WakeRow{
  const x:WakeRow={id:w.id??rid('wake'),status:'pending',createdAt:now(),...w}as WakeRow
  const owner=x.workerId?this.db.query<Pick<WorkerRow,'pane'|'windowKey'|'coordinatorId'>,[string]>('SELECT coordinatorId,pane,windowKey FROM workers WHERE id=?').get(x.workerId):null
  if(owner)x.coordinatorId=owner.coordinatorId??undefined
  let dbPane=x.pane,dbWindowKey=x.windowKey
  if(x.coordinatorId){
   Object.assign(x,this.coordinatorRoute(x.coordinatorId))
   dbPane=dbWindowKey=coordinatorAddressPrefix+x.coordinatorId
  }
  this.db.run('INSERT INTO wakes (id,windowKey,pane,workerId,kind,text,status,createdAt,deliveredAt,coordinatorId,questionId,dispatchId) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',[x.id,dbWindowKey,dbPane,x.workerId??null,x.kind,x.text,x.status,x.createdAt,x.deliveredAt??null,x.coordinatorId??null,x.questionId??null,x.dispatchId??null]);return x
 }
 pendingWake(id:string){
  const r=this.db.query<WakeRow,[string]>("SELECT * FROM wakes WHERE id=? AND status='pending'").get(id)
  return r?this.rowWake(r):undefined
 }
 pendingWakes(windowKey:string){
  if(windowKey.startsWith(coordinatorAddressPrefix)){
   const coordinatorId=windowKey.slice(coordinatorAddressPrefix.length)
   return this.leases.controllerFor(coordinatorId)?[]:this.pendingWakesForCoordinator(coordinatorId)
  }
  const controllers=this.leases.controllerIdsForWindow(windowKey)
  return this.db.query<WakeRow,[string,string|null]>(`SELECT * FROM wakes WHERE status='pending' AND (
   (coordinatorId IS NULL AND windowKey=?1)
   OR (?2 IS NOT NULL AND coordinatorId IN (SELECT value FROM json_each(?2)))
  ) ORDER BY createdAt,rowid`).all(windowKey,controllers.length?JSON.stringify(controllers):null).map(w=>this.rowWake(w))
 }
 legacyWakesForPane(pane:string){
  return this.db.query<WakeRecord,[string]>(`SELECT id,windowKey,pane,workerId,kind,text,status,createdAt FROM wakes
   WHERE pane=? AND coordinatorId IS NULL AND status='pending' ORDER BY createdAt,rowid`).all(pane)
 }
 pendingWakesForPane(pane:string){
  const lease=this.leases.bindingForPane(pane)
  if(lease)return lease.readOnly===0?this.pendingWakesForCoordinator(lease.coordinatorId):[]
  if(pane.startsWith(coordinatorAddressPrefix)){
   const coordinatorId=pane.slice(coordinatorAddressPrefix.length)
   return this.leases.controllerFor(coordinatorId)?[]:this.pendingWakesForCoordinator(coordinatorId)
  }
  return this.legacyWakesForPane(pane)
 }
 pendingWakesForCoordinator(coordinatorId:string){
  return this.db.query<WakeRow,[string]>("SELECT * FROM wakes WHERE coordinatorId=? AND status='pending' ORDER BY createdAt,rowid").all(coordinatorId).map(w=>this.rowWake(w))
 }
 markWake(id:string,status:'delivered'|'cancelled',pane?:string){
  if(pane===undefined){
   const changes=this.db.run("UPDATE wakes SET status=?,deliveredAt=? WHERE id=? AND status='pending'",[status,now(),id]).changes
   if(changes)this.finalizeOverseerWake(id,status)
   return
  }
  const row=this.pendingWake(id)
  if(!row||row.pane!==pane)return
  const changes=this.db.run("UPDATE wakes SET status=?,deliveredAt=? WHERE id=? AND status='pending'",[status,now(),id]).changes
  if(changes)this.finalizeOverseerWake(id,status)
 }
 markWakeForCoordinator(coordinatorId:string,id:string,status:'delivered'|'cancelled'){
  const changes=this.db.run("UPDATE wakes SET status=?,deliveredAt=? WHERE coordinatorId=? AND id=? AND status='pending'",[status,now(),coordinatorId,id]).changes
  if(changes)this.finalizeOverseerWake(id,status)
  return changes>0
 }
 acknowledgeWake(id:string,status:'delivered'|'cancelled',pane?:string,windowKey?:string,coordinatorId?:string){
  if(coordinatorId!==undefined){
   const route=this.resolveRoute(coordinatorId,'','')
   if((pane!==undefined&&route.pane!==pane)||(windowKey!==undefined&&route.windowKey!==windowKey))return false
   const changes=this.db.run("UPDATE wakes SET status=?1,deliveredAt=?2 WHERE id=?3 AND status='pending' AND coordinatorId=?4",[status,now(),id,coordinatorId]).changes
   if(changes)this.finalizeOverseerWake(id,status)
   return changes>0
  }
  const changes=this.db.run(`UPDATE wakes SET status=?1,deliveredAt=?2 WHERE id=?3 AND status='pending' AND coordinatorId IS NULL
   AND (?4 IS NULL OR pane=?4) AND (?5 IS NULL OR windowKey=?5)`,[status,now(),id,pane??null,windowKey??null]).changes
  if(changes)this.finalizeOverseerWake(id,status)
  return changes>0
 }
 activeDispatchFor(workerId:string){return this.db.query(`SELECT ${dispatchFields} FROM dispatches WHERE workerId=? AND status=? ORDER BY rowid DESC LIMIT 1`).get(workerId,'running')as DispatchRecord|undefined}
 pendingWakesForWorker(workerId:string){return this.db.query<WakeRow,[string,string]>('SELECT * FROM wakes WHERE workerId=? AND status=? ORDER BY createdAt').all(workerId,'pending').map(w=>this.rowWake(w))}
 private rowHandoff(r:any):HandoffRecord{return{...r,sourceAgent:r.sourceAgent??undefined,sourceCoordinatorId:r.sourceCoordinatorId??undefined,targetPane:r.targetPane??undefined,targetWindowKey:r.targetWindowKey??undefined,targetCoordinatorId:r.targetCoordinatorId??undefined,targetModel:r.targetModel??undefined,targetEffort:r.targetEffort??undefined,targetMode:r.targetMode??undefined,brief:r.brief??undefined,nextStep:r.nextStep??undefined,parentHandoffId:r.parentHandoffId??undefined,state:r.state??undefined,error:r.error??undefined,workersTransferred:JSON.parse(r.workersTransferred||'[]')}}
 createHandoff(h:HandoffRecord):HandoffRecord{
  this.db.run('INSERT INTO handoffs (id,sourcePane,sourceWindowKey,sourceAgent,targetPane,targetWindowKey,targetAgent,targetModel,targetEffort,targetMode,placement,cwd,brief,nextStep,transcriptPath,turnsIncluded,turnsOmitted,totalTurns,workersTransferred,parentHandoffId,createdAt,sourceCoordinatorId,targetCoordinatorId,state,error) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',[h.id,h.sourcePane,h.sourceWindowKey,h.sourceAgent??null,h.targetPane??null,h.targetWindowKey??null,h.targetAgent,h.targetModel??null,h.targetEffort??null,h.targetMode??null,h.placement,h.cwd,h.brief??null,h.nextStep??null,h.transcriptPath,h.turnsIncluded,h.turnsOmitted,h.totalTurns,JSON.stringify(h.workersTransferred),h.parentHandoffId??null,h.createdAt,h.sourceCoordinatorId??null,h.targetCoordinatorId??null,h.state??null,h.error??null])
  return h
 }
 handoff(id:string){const r=this.db.query('SELECT * FROM handoffs WHERE id=?').get(id)as any;return r?this.rowHandoff(r):undefined}
 updateHandoffTarget(id:string,targetPane:string,targetWindowKey:string,workersTransferred:string[],targetCoordinatorId?:string){
  this.db.run('UPDATE handoffs SET targetPane=?,targetWindowKey=?,workersTransferred=?,targetCoordinatorId=? WHERE id=?',[targetPane,targetWindowKey,JSON.stringify(workersTransferred),targetCoordinatorId??null,id])
  return this.handoff(id)
 }
 updateHandoffState(id:string,state:HandoffState,patch?:{targetPane?:string;targetWindowKey?:string;workersTransferred?:string[];targetCoordinatorId?:string;error?:string|null}){
  const current=this.handoff(id)
  if(!current)return
  const targetPane=patch?.targetPane!==undefined?patch.targetPane:current.targetPane??null
  const targetWindowKey=patch?.targetWindowKey!==undefined?patch.targetWindowKey:current.targetWindowKey??null
  const workersTransferred=patch?.workersTransferred!==undefined?JSON.stringify(patch.workersTransferred):JSON.stringify(current.workersTransferred)
  const targetCoordinatorId=patch?.targetCoordinatorId!==undefined?patch.targetCoordinatorId:current.targetCoordinatorId??null
  const error=patch?.error!==undefined?patch.error:current.error??null
  this.db.run('UPDATE handoffs SET state=?,targetPane=?,targetWindowKey=?,workersTransferred=?,targetCoordinatorId=?,error=? WHERE id=?',[state,targetPane,targetWindowKey,workersTransferred,targetCoordinatorId,error,id])
  return this.handoff(id)
 }
 transferPaneWorkersInTx(fromPane:string,toPane:string,toWindowKey:string,workerIds?:readonly string[]){
  const selected=workerIds===undefined?null:JSON.stringify(workerIds)
  const workerFilter=`pane=?1 AND coordinatorId IS NULL AND NOT COALESCE(dismissed,0) AND (?2 IS NULL OR id IN (SELECT value FROM json_each(?2)))`
  const wakeFilter=`pane=?1 AND coordinatorId IS NULL AND status='pending' AND (?2 IS NULL OR workerId IN (SELECT id FROM workers WHERE ${workerFilter}))`
  const rows=this.db.query<{id:string},[string,string|null]>(`SELECT id FROM workers WHERE ${workerFilter}`).all(fromPane,selected)
  const wakes=this.db.query<WakeRecord,[string,string|null]>(`SELECT * FROM wakes WHERE ${wakeFilter} ORDER BY createdAt`).all(fromPane,selected)
  this.db.run(`UPDATE wakes SET pane=?3,windowKey=?4 WHERE ${wakeFilter}`,[fromPane,selected,toPane,toWindowKey])
  this.db.run(`UPDATE workers SET pane=?3,windowKey=?4 WHERE ${workerFilter}`,[fromPane,selected,toPane,toWindowKey])
  return {workerIds:rows.map(r=>r.id),wakes}
 }
 transferPaneWorkers(fromPane:string,toPane:string,toWindowKey:string,workerIds?:readonly string[]){
  return this.db.transaction(()=>this.transferPaneWorkersInTx(fromPane,toPane,toWindowKey,workerIds)).immediate()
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
 private widgetOwner(w:WidgetRecord):WidgetRecord{
  if(!w.workerId)return w
  const worker=this.worker(w.workerId)
  return {...w,coordinatorId:worker?.coordinatorId,pane:worker?.pane??w.pane,windowKey:worker?.windowKey??w.windowKey}
 }
 saveWidget(w:WidgetRecord){
  this.db.run('INSERT INTO widgets (id,coordinatorId,pane,windowKey,kind,title,summary,placement,height,url,htmlPath,specJson,actionToken,createdAt,workerId,dispatchId,promoted,promotedPlacement,generation,brokerEpoch) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
   [w.id,w.coordinatorId??null,w.pane,w.windowKey,w.kind,w.title,w.summary??null,w.workerId?'inline':w.placement,w.height??null,w.url??null,w.htmlPath??null,w.spec?JSON.stringify(w.spec):null,w.actionToken??null,w.createdAt,w.workerId??null,w.dispatchId??null,w.promoted?1:0,w.workerId&&w.promoted?w.placement:null,w.generation??null,w.brokerEpoch??null])
 }
 getWidget(id:string):WidgetRecord|undefined{
  const row=this.db.query<WidgetRow,[string]>('SELECT * FROM widgets WHERE id=?').get(id)
  return row?this.widgetOwner(rowWidget(row)):undefined
 }
 widgetsFor({coordinatorId,pane}:{coordinatorId?:string;pane?:string},limit=20,includeSide=true):WidgetRecord[]{
  const side=includeSide?'':" AND COALESCE(w.promotedPlacement,w.placement)!='side'"
  if(coordinatorId){
   return this.db.query<WidgetRow,[string,number]>(`SELECT w.* FROM widgets w WHERE ((w.workerId IS NULL AND w.coordinatorId=?1)
    OR (w.workerId IS NOT NULL AND COALESCE(w.promoted,0)=1 AND EXISTS (SELECT 1 FROM workers wk WHERE wk.id=w.workerId AND wk.coordinatorId=?1)))${side}
    ORDER BY w.createdAt DESC,w.rowid DESC LIMIT ?2`).all(coordinatorId,Math.max(0,limit)).map(row=>this.widgetOwner(rowWidget(row)))
  }
  return this.db.query<WidgetRow,[string,number]>(`SELECT w.* FROM widgets w WHERE w.workerId IS NULL AND w.coordinatorId IS NULL AND w.pane=?${side} ORDER BY w.createdAt DESC,w.rowid DESC LIMIT ?`)
   .all(pane||'',Math.max(0,limit)).map(rowWidget)
 }
 workerWidgetRefs(workerId:string,dispatchId?:string):{id:string;title:string;summary?:string}[]{
  const rows=dispatchId===undefined
   ? this.db.query<{id:string;title:string;summary:string|null},[string]>('SELECT id,title,summary FROM widgets WHERE workerId=? ORDER BY createdAt,rowid').all(workerId)
   : this.db.query<{id:string;title:string;summary:string|null},[string,string]>('SELECT id,title,summary FROM widgets WHERE workerId=? AND dispatchId=? ORDER BY createdAt,rowid').all(workerId,dispatchId)
  return rows.map(row=>({id:row.id,title:row.title,...(row.summary?{summary:row.summary}:{})}))
 }
 workerWidgets(workerId:string,dispatchId?:string):WidgetRecord[]{
  const rows=dispatchId===undefined
   ? this.db.query<WidgetRow,[string]>('SELECT * FROM widgets WHERE workerId=? ORDER BY createdAt,rowid').all(workerId)
   : this.db.query<WidgetRow,[string,string]>('SELECT * FROM widgets WHERE workerId=? AND dispatchId=? ORDER BY createdAt,rowid').all(workerId,dispatchId)
  const worker=this.worker(workerId)
  return rows.map(row=>{
   const widget=rowWidget(row)
   return {...widget,placement:'inline',coordinatorId:worker?.coordinatorId,pane:worker?.pane??widget.pane,windowKey:worker?.windowKey??widget.windowKey}
  })
 }
 promoteWidget(id:string,placement:WidgetPlacement){
  this.db.run('UPDATE widgets SET promoted=1,promotedPlacement=?,coordinatorId=(SELECT coordinatorId FROM workers WHERE id=widgets.workerId) WHERE id=? AND workerId IS NOT NULL',[placement,id])
 }
 saveWorkerPins(pins:readonly WorkerPin[]){
  if(!pins.length)return
  const save=this.db.query(`INSERT INTO worker_pins(workerId,target,id,dispatchId,workerName,quote,badge,note,tone,look,createdAt)
   VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(workerId,target,id) DO UPDATE SET dispatchId=excluded.dispatchId,
   workerName=excluded.workerName,quote=excluded.quote,badge=excluded.badge,note=excluded.note,tone=excluded.tone,look=excluded.look`)
  this.db.transaction(()=>{
   const createdAt=now()
   for(const pin of pins)save.run(pin.workerId,pin.target,pin.id,pin.dispatchId,pin.workerName,pin.quote,pin.badge,pin.note,pin.tone,pin.look,createdAt)
  }).immediate()
 }
 workerPinCount(workerId:string,target:WorkerPin['target'],dispatchId?:string){
  const row=dispatchId===undefined
   ? this.db.query<{count:number},[string,string]>('SELECT COUNT(*) AS count FROM worker_pins WHERE workerId=? AND target=?').get(workerId,target)
   : this.db.query<{count:number},[string,string,string]>('SELECT COUNT(*) AS count FROM worker_pins WHERE workerId=? AND target=? AND dispatchId=?').get(workerId,target,dispatchId)
  return row?.count??0
 }
 workerPins(workerId:string,target:WorkerPin['target'],dispatchId?:string):WorkerPin[]{
  const select='SELECT workerId,target,id,dispatchId,workerName,quote,badge,note,tone,look FROM worker_pins WHERE workerId=? AND target=?'
  const rows=dispatchId===undefined
   ? this.db.query<WorkerPin,[string,string]>(`${select} ORDER BY createdAt,rowid`).all(workerId,target)
   : this.db.query<WorkerPin,[string,string,string]>(`${select} AND dispatchId=? ORDER BY createdAt,rowid`).all(workerId,target,dispatchId)
  return rows
 }
 clearWorkerPins(workerId:string,target:WorkerPin['target'],id?:string):string[]{
  return this.db.transaction(()=>{
   const removed=id===undefined
    ? this.db.query<{id:string},[string,string]>('SELECT id FROM worker_pins WHERE workerId=? AND target=? ORDER BY createdAt,rowid').all(workerId,target)
    : this.db.query<{id:string},[string,string,string]>('SELECT id FROM worker_pins WHERE workerId=? AND target=? AND id=? ORDER BY createdAt,rowid').all(workerId,target,id)
   if(removed.length)this.db.run('DELETE FROM worker_pins WHERE workerId=? AND target=? AND id IN (SELECT value FROM json_each(?))',[workerId,target,JSON.stringify(removed.map(row=>row.id))])
   return removed.map(row=>row.id)
  }).immediate()
 }
 coordinatorWorkerPins(coordinatorId:string):WorkerPin[]{
  return this.db.query<WorkerPin,[string]>(`SELECT p.workerId,p.target,p.id,p.dispatchId,w.name AS workerName,p.quote,p.badge,p.note,p.tone,p.look
   FROM worker_pins p JOIN workers w ON w.id=p.workerId WHERE w.coordinatorId=? AND p.target='coordinator' ORDER BY p.createdAt,p.rowid`).all(coordinatorId)
 }
 saveAnnotations(coordinatorId:string,pane:string,pins:readonly Required<AnnotationInput>[]){
  const save=this.db.query(`INSERT INTO chat_annotations(id,coordinatorId,pane,quote,badge,note,tone,look,createdAt)
   VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET pane=excluded.pane,quote=excluded.quote,
   badge=excluded.badge,note=excluded.note,tone=excluded.tone,look=excluded.look,createdAt=excluded.createdAt
   WHERE chat_annotations.coordinatorId=excluded.coordinatorId`)
  this.db.transaction(()=>{
   const createdAt=now()
   for(const pin of pins){
    const result=save.run(pin.id,coordinatorId,pane,pin.quote,pin.badge,pin.note,pin.tone,pin.look,createdAt)
    if(!result.changes)throw new Error('Annotation id belongs to another coordinator')
   }
  }).immediate()
 }
 annotationsByIds(ids:readonly string[]){
  const lookup=this.db.query<AnnotationRow,[string]>('SELECT * FROM chat_annotations WHERE id=?')
  return ids.flatMap(id=>lookup.get(id)??[])
 }
 createPeerMessage(row:PeerMessageRecord):PeerMessageRecord{
  this.db.run('INSERT INTO peer_messages (id,threadId,hop,fromCoordinatorId,toCoordinatorId,replyTo,body,createdAt) VALUES (?,?,?,?,?,?,?,?)',
   [row.id,row.threadId,row.hop,row.fromCoordinatorId,row.toCoordinatorId,row.replyTo??null,row.body,row.createdAt])
  return row
 }
 peerMessage(id:string):PeerMessageRecord|undefined{
  const row=this.db.query<Omit<PeerMessageRecord,'replyTo'>&{replyTo:string|null},[string]>('SELECT * FROM peer_messages WHERE id=?').get(id)
  return row?{...row,replyTo:row.replyTo??undefined}:undefined
 }
 close(){this.db.close()}
}
