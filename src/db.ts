import {Database} from 'bun:sqlite'
import type {AgentCatalogEntry,DispatchRecord,HandoffRecord,QueuedWorkerMessage,QuestionRecord,ToolEvent,ToolUpdate,TranscriptEntry,WakeRecord,WorkerRecord} from './types'
import {now,rid} from './types'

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
CREATE TABLE IF NOT EXISTS handoffs(id TEXT PRIMARY KEY,sourcePane TEXT,sourceWindowKey TEXT,sourceAgent TEXT,targetPane TEXT,targetWindowKey TEXT,targetAgent TEXT,targetModel TEXT,targetEffort TEXT,targetMode TEXT,placement TEXT,cwd TEXT,brief TEXT,nextStep TEXT,transcriptPath TEXT,turnsIncluded INTEGER,turnsOmitted INTEGER,totalTurns INTEGER,workersTransferred TEXT,parentHandoffId TEXT,createdAt INTEGER)`)
  this.db.transaction(()=>{
   for(const [table,column,definition] of [
    ['tool_events','output','TEXT'],['tool_events','kind','TEXT'],['tool_events','diffs','TEXT'],['tool_events','cwd','TEXT'],['tool_events','exitCode','INTEGER'],
    ['transcript_entries','report','TEXT'],['workers','agent',"TEXT DEFAULT 'codex'"],
    ['workers','plan','TEXT'],['workers','currentMode','TEXT'],['workers','sessionTitle','TEXT'],
   ]){
    if(!this.db.query<{name:string},[]>(`PRAGMA table_info(${table})`).all().some(info=>info.name===column)){
     this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
    }
   }
  }).immediate()
 }
 private rowWorker(r:any):WorkerRecord{return{...r,agent:r.agent??'codex',dismissed:!!r.dismissed,filesModified:JSON.parse(r.filesModified||'[]'),model:r.model??undefined,effort:r.effort??undefined,startedAt:r.startedAt??undefined,settledAt:r.settledAt??undefined,summary:r.summary??undefined,output:r.output??undefined,error:r.error??undefined,reportPath:r.reportPath??undefined,tokens:r.tokens??undefined,contextPct:r.contextPct??undefined,currentDoing:r.currentDoing??undefined,acpSessionId:r.acpSessionId??undefined,executedModel:r.executedModel??undefined,executedEffort:r.executedEffort??undefined,worktreePath:r.worktreePath??undefined,worktreeBranch:r.worktreeBranch??undefined,plan:r.plan?JSON.parse(r.plan):undefined,currentMode:r.currentMode??undefined,sessionTitle:r.sessionTitle??undefined}}
 createWorker(w:Partial<WorkerRecord>&{task:string;pane:string;cwd:string}):WorkerRecord{
  const t=now(),x:WorkerRecord={id:w.id??rid('w'),name:w.name??w.id??'worker',windowKey:w.windowKey??'',mode:'agent',status:'queued',dismissed:false,createdAt:t,updatedAt:t,filesModified:[],toolCount:0,...w,agent:w.agent??'codex'}
  this.db.run('INSERT INTO workers (id,name,windowKey,pane,task,model,effort,mode,status,dismissed,createdAt,updatedAt,startedAt,settledAt,summary,output,error,reportPath,filesModified,toolCount,tokens,contextPct,currentDoing,acpSessionId,executedModel,executedEffort,worktreePath,worktreeBranch,cwd,agent,plan,currentMode,sessionTitle) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',[x.id,x.name,x.windowKey,x.pane,x.task,x.model??null,x.effort??null,x.mode,x.status,x.dismissed?1:0,x.createdAt,x.updatedAt,x.startedAt??null,x.settledAt??null,x.summary??null,x.output??null,x.error??null,x.reportPath??null,JSON.stringify(x.filesModified),x.toolCount,x.tokens??null,x.contextPct??null,x.currentDoing??null,x.acpSessionId??null,x.executedModel??null,x.executedEffort??null,x.worktreePath??null,x.worktreeBranch??null,x.cwd,x.agent,x.plan?JSON.stringify(x.plan):null,x.currentMode??null,x.sessionTitle??null])
  return x
 }
 updateWorker(id:string,p:Partial<WorkerRecord>){
  const cur=this.worker(id);if(!cur)throw new Error('unknown worker');const x={...cur,...p,agent:p.agent??cur.agent,updatedAt:now()}
  this.db.run('UPDATE workers SET pane=?,task=?,model=?,effort=?,mode=?,status=?,dismissed=?,createdAt=?,updatedAt=?,startedAt=?,settledAt=?,summary=?,output=?,error=?,reportPath=?,filesModified=?,toolCount=?,tokens=?,contextPct=?,currentDoing=?,acpSessionId=?,executedModel=?,executedEffort=?,worktreePath=?,worktreeBranch=?,cwd=?,agent=?,plan=?,currentMode=?,sessionTitle=? WHERE id=?',[x.pane,x.task,x.model??null,x.effort??null,x.mode,x.status,x.dismissed?1:0,x.createdAt,x.updatedAt,x.startedAt??null,x.settledAt??null,x.summary??null,x.output??null,x.error??null,x.reportPath??null,JSON.stringify(x.filesModified),x.toolCount,x.tokens??null,x.contextPct??null,x.currentDoing??null,x.acpSessionId??null,x.executedModel??null,x.executedEffort??null,x.worktreePath??null,x.worktreeBranch??null,x.cwd,x.agent,x.plan?JSON.stringify(x.plan):null,x.currentMode??null,x.sessionTitle??null,x.id])
  return x
 }
 worker(id:string){const r=this.db.query('SELECT * FROM workers WHERE id=?').get(id)as any;return r?this.rowWorker(r):undefined}
 workers(pane?:string,includeDismissed=false){const rows=(pane?this.db.query('SELECT * FROM workers WHERE pane=?').all(pane):this.db.query('SELECT * FROM workers').all())as any[];return rows.map(r=>this.rowWorker(r)).filter(w=>includeDismissed||!w.dismissed)}
 recoverWorkers(){
  return this.db.transaction(()=>{
   const t=now()
   this.db.run(`UPDATE wakes SET status='cancelled',deliveredAt=? WHERE status='pending'
    AND text LIKE 'Worker % asks: %' AND workerId IN (SELECT workerId FROM questions WHERE status='pending')`,[t])
   this.db.run("UPDATE questions SET status='cancelled',answeredAt=? WHERE status='pending'",[t])
   this.db.run("UPDATE dispatches SET status='stopped',finishedAt=? WHERE status='running'",[t])
   this.db.run(`UPDATE workers SET status='stopped',settledAt=updatedAt,currentDoing=NULL,
    error='Broker restarted before this worker finished' WHERE status IN ('running','queued')`)
   return this.db.query<{workerId:string},[]>("SELECT DISTINCT workerId FROM worker_messages WHERE status='queued'").all()
  }).immediate()
 }
 agentWorkers(pane?:string,windowKey?:string){
  return this.db.query<Pick<WorkerRecord,'id'|'name'|'agent'|'status'|'model'|'effort'|'mode'|'toolCount'|'createdAt'|'startedAt'|'settledAt'|'summary'>,[string|null,string|null]>(`WITH candidates AS (
   SELECT rowid AS seq,id,name,COALESCE(agent,'codex') AS agent,status,COALESCE(executedModel,model) AS model,
    COALESCE(executedEffort,effort) AS effort,COALESCE(currentMode,mode) AS mode,toolCount,createdAt,startedAt,settledAt,summary,
    COALESCE(settledAt,createdAt) AS recentAt,dismissed
   FROM workers WHERE (?1 IS NULL OR pane=?1) AND (?2 IS NULL OR windowKey=?2)
  ), recent_settled AS (
   SELECT * FROM candidates WHERE status IN ('done','failed','stopped') AND NOT COALESCE(dismissed,0) ORDER BY recentAt DESC,seq DESC LIMIT 10
  )
  SELECT * FROM candidates WHERE status IN ('queued','running')
  UNION ALL SELECT * FROM recent_settled ORDER BY recentAt DESC,seq DESC`).all(pane??null,windowKey??null)
 }
 createDispatch(d:Partial<DispatchRecord>&{workerId:string;task:string}):DispatchRecord{
  const x:DispatchRecord={id:d.id??rid('d'),status:'running',createdAt:now(),reported:false,...d}as DispatchRecord
  this.db.run('INSERT INTO dispatches VALUES (?,?,?,?,?,?,?,?,?)',[x.id,x.workerId,x.task,x.status,x.createdAt,x.finishedAt??null,x.followUpOf??null,x.clientRequestId??null,x.reported?1:0]);return x
 }
 finishDispatch(id:string,status:DispatchRecord['status'],reported=false){this.db.run('UPDATE dispatches SET status=?,finishedAt=?,reported=? WHERE id=?',[status,now(),reported?1:0,id])}
 dispatch(id:string){return this.db.query('SELECT * FROM dispatches WHERE id=?').get(id)as DispatchRecord|undefined}
 dispatchesFor(workerId:string){return (this.db.query('SELECT * FROM dispatches WHERE workerId=? ORDER BY createdAt,rowid').all(workerId) as DispatchRecord[]).map(d=>({...d,reported:!!d.reported}))}
 enqueueWorkerMessage(workerId:string,task:string):QueuedWorkerMessage{
  const message:QueuedWorkerMessage={id:rid('msg'),workerId,task,status:'queued',createdAt:now()}
  this.db.run('INSERT INTO worker_messages (id,workerId,task,status,createdAt) VALUES (?,?,?,?,?)',[message.id,workerId,task,message.status,message.createdAt])
  return message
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
  this.db.run('INSERT INTO questions VALUES (?,?,?,?,?,?,?,?,?)',[x.id,x.workerId,x.dispatchId,x.question,JSON.stringify(x.options??null),x.status,x.answer??null,x.createdAt,x.answeredAt??null]);return x
 }
 answerQuestion(id:string,answer:string){this.db.run('UPDATE questions SET status=?,answer=?,answeredAt=? WHERE id=?',['answered',answer,now(),id])}
 getQuestion(id:string){const r=this.db.query('SELECT * FROM questions WHERE id=?').get(id)as any;return r?{...r,options:JSON.parse(r.options||'null')}:undefined}
 wake(w:Partial<WakeRecord>&{windowKey:string;pane:string;kind:string;text:string}):WakeRecord{
  const x:WakeRecord={id:w.id??rid('wake'),status:'pending',createdAt:now(),...w}as WakeRecord
  this.db.run('INSERT INTO wakes VALUES (?,?,?,?,?,?,?,?,?)',[x.id,x.windowKey,x.pane,x.workerId??null,x.kind,x.text,x.status,x.createdAt,x.deliveredAt??null]);return x
 }
 pendingWakes(windowKey:string){return this.db.query('SELECT * FROM wakes WHERE windowKey=? AND status=? ORDER BY createdAt').all(windowKey,'pending')as WakeRecord[]}
 pendingWakesForPane(pane:string){return this.db.query('SELECT * FROM wakes WHERE pane=? AND status=? ORDER BY createdAt').all(pane,'pending')as WakeRecord[]}
 markWake(id:string,status:'delivered'|'cancelled',pane?:string){
  this.db.run('UPDATE wakes SET status=?,deliveredAt=? WHERE id=? AND (? IS NULL OR pane=?)',[status,now(),id,pane??null,pane??null])
 }
 activeDispatchFor(workerId:string){return this.db.query('SELECT * FROM dispatches WHERE workerId=? AND status=? ORDER BY rowid DESC LIMIT 1').get(workerId,'running')as DispatchRecord|undefined}
 pendingWakesForWorker(workerId:string){return this.db.query('SELECT * FROM wakes WHERE workerId=? AND status=? ORDER BY createdAt').all(workerId,'pending')as WakeRecord[]}
 private rowHandoff(r:any):HandoffRecord{return{...r,sourceAgent:r.sourceAgent??undefined,targetPane:r.targetPane??undefined,targetWindowKey:r.targetWindowKey??undefined,targetModel:r.targetModel??undefined,targetEffort:r.targetEffort??undefined,targetMode:r.targetMode??undefined,brief:r.brief??undefined,nextStep:r.nextStep??undefined,parentHandoffId:r.parentHandoffId??undefined,workersTransferred:JSON.parse(r.workersTransferred||'[]')}}
 createHandoff(h:HandoffRecord):HandoffRecord{
  this.db.run('INSERT INTO handoffs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',[h.id,h.sourcePane,h.sourceWindowKey,h.sourceAgent??null,h.targetPane??null,h.targetWindowKey??null,h.targetAgent,h.targetModel??null,h.targetEffort??null,h.targetMode??null,h.placement,h.cwd,h.brief??null,h.nextStep??null,h.transcriptPath,h.turnsIncluded,h.turnsOmitted,h.totalTurns,JSON.stringify(h.workersTransferred),h.parentHandoffId??null,h.createdAt])
  return h
 }
 handoff(id:string){const r=this.db.query('SELECT * FROM handoffs WHERE id=?').get(id)as any;return r?this.rowHandoff(r):undefined}
 updateHandoffTarget(id:string,targetPane:string,targetWindowKey:string,workersTransferred:string[]){
  this.db.run('UPDATE handoffs SET targetPane=?,targetWindowKey=?,workersTransferred=? WHERE id=?',[targetPane,targetWindowKey,JSON.stringify(workersTransferred),id])
  return this.handoff(id)
 }
 transferPaneWorkers(fromPane:string,toPane:string,toWindowKey:string){
  return this.db.transaction(()=>{
   const rows=this.db.query<{id:string},[string]>('SELECT id FROM workers WHERE pane=? AND NOT COALESCE(dismissed,0)').all(fromPane)
   const wakes=this.db.query<WakeRecord,[string,string]>('SELECT * FROM wakes WHERE pane=? AND status=? ORDER BY createdAt').all(fromPane,'pending')
   this.db.run('UPDATE workers SET pane=?,windowKey=? WHERE pane=? AND NOT COALESCE(dismissed,0)',[toPane,toWindowKey,fromPane])
   this.db.run('UPDATE wakes SET pane=?,windowKey=? WHERE pane=? AND status=?',[toPane,toWindowKey,fromPane,'pending'])
   return {workerIds:rows.map(r=>r.id),wakes}
  }).immediate()
 }
 recentModels(agent?:string):{agent:string;model:string;effort?:string}[]{
  const rows=this.db.query<{agent:string;model:string;effort:string|null},[string|null]>(`SELECT agent,model,effort FROM (
   SELECT LOWER(targetAgent) AS agent,targetModel AS model,targetEffort AS effort,createdAt AS ts,rowid AS insertion FROM handoffs WHERE targetModel IS NOT NULL AND targetModel!=''
   UNION ALL
   SELECT LOWER(COALESCE(agent,'codex')) AS agent,COALESCE(executedModel,model) AS model,COALESCE(executedEffort,effort) AS effort,updatedAt AS ts,rowid AS insertion FROM workers WHERE COALESCE(executedModel,model) IS NOT NULL AND COALESCE(executedModel,model)!=''
  ) WHERE (?1 IS NULL OR agent=LOWER(?1)) ORDER BY ts DESC,insertion DESC LIMIT 50`).all(agent??null)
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
