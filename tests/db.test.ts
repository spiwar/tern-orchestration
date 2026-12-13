import {test,expect} from 'bun:test'
import {Database} from 'bun:sqlite'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {questionSuffix,Store} from '../src/db'
import {Coordinators} from '../src/coordinators'

test('store persists workers, dispatches, tools, questions, wakes and idempotency',()=>{
 const s=new Store()
 try{
  const w=s.createWorker({task:'task',pane:'p',cwd:process.cwd()})
  expect(s.worker(w.id)?.status).toBe('queued')
  s.updateWorker(w.id,{status:'running',filesModified:['a.ts'],toolCount:2})
  const d=s.createDispatch({workerId:w.id,task:'task'})
  s.addTool({workerId:w.id,dispatchId:d.id,label:'Grep',state:'ok',t0:1,t1:2,files:['a.ts']})
  s.transcript({workerId:w.id,dispatchId:d.id,kind:'message',text:'hello',createdAt:1})
  const q=s.question({workerId:w.id,dispatchId:d.id,question:'continue?'})
  s.answerQuestion(q.id,'yes')
  const wake=s.wake({windowKey:'win',pane:'p',workerId:w.id,kind:'wake_coordinator',text:'wake'})
  expect(s.worker(w.id)?.filesModified).toEqual(['a.ts'])
  expect(s.tools(w.id)[0].label).toBe('Grep')
  expect(s.transcriptFor(w.id)).toHaveLength(1)
  expect(s.getQuestion(q.id)?.answer).toBe('yes')
  expect(s.pendingWakes('win')[0].id).toBe(wake.id)
  const a=s.idempotent('k',()=>({x:1}));const b=s.idempotent('k',()=>({x:2}))
  expect(a.x).toBe(1);expect(b.x).toBe(1);expect(b.idempotent_replay).toBe(true)
 }finally{s.close()}
})

test('startup migrates legacy history into unbound recovery without assigning it to reused panes',()=>{
 const dir=mkdtempSync(join(tmpdir(),'orch-db-')),path=join(dir,'orch.sqlite')
 try{
  const legacy=new Database(path)
  try{
   legacy.exec(`CREATE TABLE workers(id TEXT PRIMARY KEY,name TEXT,windowKey TEXT,pane TEXT,task TEXT,model TEXT,effort TEXT,mode TEXT,status TEXT,dismissed INTEGER,createdAt INTEGER,updatedAt INTEGER,startedAt INTEGER,settledAt INTEGER,summary TEXT,output TEXT,error TEXT,reportPath TEXT,filesModified TEXT,toolCount INTEGER,tokens INTEGER,contextPct REAL,currentDoing TEXT,acpSessionId TEXT,executedModel TEXT,executedEffort TEXT,worktreePath TEXT,worktreeBranch TEXT,cwd TEXT,agent TEXT DEFAULT 'codex');
CREATE TABLE wakes(id TEXT PRIMARY KEY,windowKey TEXT,pane TEXT,workerId TEXT,kind TEXT,text TEXT,status TEXT,createdAt INTEGER,deliveredAt INTEGER);
CREATE TABLE questions(id TEXT PRIMARY KEY,workerId TEXT,dispatchId TEXT,question TEXT,options TEXT,status TEXT,answer TEXT,createdAt INTEGER,answeredAt INTEGER);
CREATE TABLE transcript_entries(id INTEGER PRIMARY KEY AUTOINCREMENT,workerId TEXT,dispatchId TEXT,kind TEXT,text TEXT,createdAt INTEGER,report TEXT);
INSERT INTO workers(id,name,windowKey,pane,task,status,createdAt,updatedAt,cwd,acpSessionId) VALUES ('old','first','win','pane','First task','running',1,2,'same path','worker-session'),('other','second','win','pane','Second task','done',1,2,'same path',NULL);
INSERT INTO transcript_entries(workerId,dispatchId,kind,text,createdAt) VALUES ('old','d','message','saved history',2);
INSERT INTO questions(id,workerId,dispatchId,question,status,createdAt) VALUES ('q','old','d','Legacy request','pending',2);
INSERT INTO wakes(id,windowKey,pane,workerId,kind,text,status,createdAt) VALUES
 ('result','win','pane','old','wake_coordinator','Saved completion','pending',2),
 ('ask','win','pane','old','wake_coordinator','Worker old asks: Legacy request Use reply_to_worker("q", answer).','pending',3);`)
  }finally{legacy.close()}
  const s=new Store(path)
  try{
   const coordinators=new Coordinators(s)
   expect(s.recoverWorkers()).toEqual([])
   const old=s.worker('old')!,other=s.worker('other')!
   expect(old).toMatchObject({status:'stopped',interruptedAt:expect.any(Number),acpSessionId:'worker-session'})
   expect(other.interruptedAt).toBeUndefined()
   expect(old.coordinatorId).toBeDefined()
   expect(other.coordinatorId).not.toBe(old.coordinatorId)
   expect(s.transcriptFor('old')[0].text).toBe('saved history')
   expect(s.getQuestion('q')?.status).toBe('cancelled')
   expect(s.pendingWakesForCoordinator(old.coordinatorId!).map(w=>w.id)).toEqual(['result'])
   expect(coordinators.summaries()).toMatchObject([{id:old.coordinatorId,state:'unbound',interruptedCount:1,unreadCount:1}])
   const current=coordinators.attach({pane:'pane',windowKey:'win',connection:'new',provider:'codex',sessionId:'worker-session',cwd:'same path'})
   expect(s.workers('pane')).toEqual([])
   expect(s.pendingWakes('win')).toEqual([])
   expect(s.workerForCoordinator(current.id,'old')).toBeUndefined()
   expect(coordinators.transfer(old.coordinatorId!,current.id).workerIds).toEqual(['old'])
   expect(s.workers('pane')[0]).toMatchObject({id:'old',coordinatorId:current.id})
   expect(s.pendingWakes('win').map(w=>w.id)).toEqual(['result'])
  }finally{s.close()}
 }finally{rmSync(dir,{recursive:true,force:true})}
})

test('startup keeps only unsent messages for replay and only durable questions for answers',()=>{
 const s=new Store()
 try{
  const coordinator=new Coordinators(s).attach({pane:'pane',windowKey:'win',connection:'launch',provider:'codex',sessionId:'chat'})
  const worker=s.createWorker({task:'work',pane:coordinator.pane,cwd:'.',status:'running',coordinatorId:coordinator.id})
  const old=s.createDispatch({workerId:worker.id,task:'might have run'})
  const attempted=s.enqueueWorkerMessage(worker.id,'may have executed')
  s.claimQueuedWorkerMessages(worker.id,old.id)
  const queued=s.enqueueWorkerMessage(worker.id,'not dispatched')
  const notification={pane:coordinator.pane,windowKey:coordinator.windowKey,workerId:worker.id,kind:'wake_coordinator'}
  const ask=s.question({workerId:worker.id,dispatchId:old.id,kind:'question',question:'Which option?',options:['first','second']})
  const approval=s.question({workerId:worker.id,dispatchId:old.id,kind:'permission',question:'Approve tool?'})
  const savedWake=s.wake({...notification,text:`Worker ${worker.id} asks: ${ask.question} Use reply_to_worker("${ask.id}", answer).`})
  s.wake({...notification,text:`Worker ${worker.id} asks: ${approval.question} Use reply_to_worker("${approval.id}", answer).`})
  const completion=s.wake({...notification,text:'Completion'})
  expect(s.recoverWorkers()).toEqual([{workerId:worker.id}])
  expect(s.dispatch(old.id)?.status).toBe('stopped')
  expect(s.queuedWorkerMessages(worker.id).map(q=>q.id)).toEqual([queued.id])
  expect(s.db.query('SELECT status,dispatchId FROM worker_messages WHERE id=?').get(attempted.id)).toMatchObject({status:'delivered',dispatchId:old.id})
  expect(s.pendingWakesForCoordinator(coordinator.id).map(w=>w.id)).toEqual([savedWake.id,completion.id])
  expect(s.pendingQuestionsForCoordinator(coordinator.id)).toMatchObject([{id:ask.id,options:['first','second']}])
  expect(s.questionForCoordinator(coordinator.id,approval.id)?.status).toBe('cancelled')
  expect(s.answerQuestion(approval.id,'allow')).toBe(false)
  expect(s.answerQuestion(ask.id,'first')).toBe(true)
  expect(s.answerQuestion(ask.id,'second')).toBe(false)
  expect(s.getQuestion(ask.id)?.answer).toBe('first')
 }finally{s.close()}
})

test('migrations add epoch, capability and typed mail columns idempotently without exposing token hashes',()=>{
 const dir=mkdtempSync(join(tmpdir(),'orch-db-')),path=join(dir,'orch.sqlite')
 try{
  const legacy=new Database(path)
  try{
   legacy.exec(`CREATE TABLE workers(id TEXT PRIMARY KEY,name TEXT,windowKey TEXT,pane TEXT,task TEXT,model TEXT,effort TEXT,mode TEXT,status TEXT,dismissed INTEGER,createdAt INTEGER,updatedAt INTEGER,startedAt INTEGER,settledAt INTEGER,summary TEXT,output TEXT,error TEXT,reportPath TEXT,filesModified TEXT,toolCount INTEGER,tokens INTEGER,contextPct REAL,currentDoing TEXT,acpSessionId TEXT,executedModel TEXT,executedEffort TEXT,worktreePath TEXT,worktreeBranch TEXT,cwd TEXT,agent TEXT DEFAULT 'codex');
CREATE TABLE dispatches(id TEXT PRIMARY KEY,workerId TEXT,task TEXT,status TEXT,createdAt INTEGER,finishedAt INTEGER,followUpOf TEXT,clientRequestId TEXT,reported INTEGER);
CREATE TABLE wakes(id TEXT PRIMARY KEY,windowKey TEXT,pane TEXT,workerId TEXT,kind TEXT,text TEXT,status TEXT,createdAt INTEGER,deliveredAt INTEGER);
INSERT INTO workers(id,name,windowKey,pane,task,status,createdAt,updatedAt,cwd) VALUES ('old','old','win','pane','Old task','done',1,2,'.');
INSERT INTO dispatches VALUES ('saved','old','Old task','done',1,2,NULL,NULL,1);`)
  }finally{legacy.close()}
  for(const reopen of [false,true]){
   const s=new Store(path)
   try{
    expect(s.turnEpoch('old')).toBe(reopen?1:0)
    if(!reopen)s.createDispatch({id:'next',workerId:'old',task:'Next task',token:'never-stored-in-clear'})
    expect(s.dispatchForToken('never-stored-in-clear')).toMatchObject({id:'next',tokenRevokedAt:null})
    if(!reopen)s.wake({workerId:'old',windowKey:'win',pane:'pane',kind:'wake_coordinator',text:'Question',questionId:'q',dispatchId:'next'})
    expect(s.pendingWakesForWorker('old')).toMatchObject([{questionId:'q',dispatchId:'next'}])
    const dispatches=s.dispatchesFor('old')
    for(const dispatch of dispatches)expect(dispatch).not.toHaveProperty('tokenHash')
    expect(dispatches).toMatchObject([
     {id:'saved',workerId:'old',task:'Old task',status:'done',createdAt:1,finishedAt:2,followUpOf:null,clientRequestId:null,reported:true},
     {id:'next',workerId:'old',task:'Next task',status:'running',createdAt:expect.any(Number),finishedAt:null,followUpOf:null,clientRequestId:null,reported:false},
    ])
    expect(JSON.stringify(s.db.query('SELECT * FROM dispatches').all())).not.toContain('never-stored-in-clear')
   }finally{s.close()}
  }
 }finally{rmSync(dir,{recursive:true,force:true})}
})

test('dispatch capabilities bind to the running dispatch, advance the turn epoch and are revoked on settlement and restart',()=>{
 const s=new Store()
 try{
  const worker=s.createWorker({task:'work',pane:'p',cwd:'.',status:'running'})
  expect(s.turnEpoch(worker.id)).toBe(0)
  const first=s.createDispatch({workerId:worker.id,task:'first',token:'capability'})
  expect(s.turnEpoch(worker.id)).toBe(1)
  expect(s.dispatchForToken('capability')).toEqual({id:first.id,workerId:worker.id,status:'running',tokenRevokedAt:null})
  expect(s.dispatchForToken('forged')).toBeUndefined()
  s.finishDispatch(first.id,'done',true)
  expect(s.turnEpoch(worker.id)).toBe(2)
  expect(s.dispatchForToken('capability')).toMatchObject({id:first.id,status:'done',tokenRevokedAt:expect.any(Number)})
  const next=s.createDispatch({workerId:worker.id,task:'next',followUpOf:first.id,token:'capability'})
  expect(s.dispatchForToken('capability')).toMatchObject({id:next.id,status:'running',tokenRevokedAt:null})
  s.recoverWorkers()
  expect(s.turnEpoch(worker.id)).toBe(4)
  expect(s.dispatchForToken('capability')).toMatchObject({id:next.id,status:'stopped',tokenRevokedAt:expect.any(Number)})
 }finally{s.close()}
})

test('typed question mail outranks notice text and only untyped legacy rows fall back to the reply hint',()=>{
 const s=new Store()
 try{
  const worker=s.createWorker({task:'work',pane:'p',cwd:'.',status:'running'})
  const dispatch=s.createDispatch({workerId:worker.id,task:'work'})
  const question=s.question({workerId:worker.id,dispatchId:dispatch.id,kind:'question',question:'Proceed?'})
  const other=s.question({workerId:worker.id,dispatchId:dispatch.id,kind:'question',question:'Other?'})
  const mail={windowKey:'win',pane:'p',workerId:worker.id,kind:'wake_coordinator'}
  const typed=s.wake({...mail,text:'A reworded notice without the reply hint',questionId:question.id,dispatchId:dispatch.id})
  const legacy=s.wake({...mail,text:`Worker ${worker.id} asks: Proceed?${questionSuffix(question.id)}`})
  s.wake({...mail,text:`A completion quoting${questionSuffix(question.id)}`,dispatchId:dispatch.id})
  s.wake({...mail,text:`Worker ${worker.id} asks: Other?${questionSuffix(question.id)}`,questionId:other.id,dispatchId:dispatch.id})
  expect(s.pendingWakesForQuestion(worker.id,question.id).map(wake=>wake.id)).toEqual([typed.id,legacy.id])
 }finally{s.close()}
})

test('restart retires typed notices for unanswerable questions regardless of wording and keeps durable ones',()=>{
 const s=new Store()
 try{
  const worker=s.createWorker({task:'work',pane:'p',cwd:'.',status:'running'})
  const dispatch=s.createDispatch({workerId:worker.id,task:'work'})
  const durable=s.question({workerId:worker.id,dispatchId:dispatch.id,kind:'question',question:'Which option?'})
  const approval=s.question({workerId:worker.id,dispatchId:dispatch.id,kind:'permission',question:'Approve tool?'})
  const mail={windowKey:'win',pane:'p',workerId:worker.id,kind:'wake_coordinator',dispatchId:dispatch.id}
  const kept=s.wake({...mail,text:'Reworded durable question',questionId:durable.id})
  const retired=s.wake({...mail,text:'Reworded approval request',questionId:approval.id})
  s.recoverWorkers()
  expect(s.getQuestion(durable.id)?.status).toBe('pending')
  expect(s.getQuestion(approval.id)?.status).toBe('cancelled')
  expect(s.db.query('SELECT id,status FROM wakes ORDER BY rowid').all()).toMatchObject([{id:kept.id,status:'pending'},{id:retired.id,status:'cancelled'}])
 }finally{s.close()}
})

test('opening a legacy database drops old binding tables, preserves generation floor, and adds handoff state/error columns',()=>{
 const dir=mkdtempSync(join(tmpdir(),'orch-db-legacy-'))
 const path=join(dir,'orch.sqlite')
 const raw=new Database(path)
 try{
  raw.exec(`CREATE TABLE coordinators(id TEXT PRIMARY KEY,provider TEXT NOT NULL,sessionId TEXT,launchConnection TEXT,cwd TEXT,generation INTEGER NOT NULL DEFAULT 0);
CREATE TABLE coordinator_bindings(generation INTEGER PRIMARY KEY AUTOINCREMENT,coordinatorId TEXT NOT NULL,pane TEXT NOT NULL UNIQUE,windowKey TEXT NOT NULL,connection TEXT NOT NULL,readOnly INTEGER NOT NULL);
CREATE TABLE coordinator_connections(pane TEXT NOT NULL,connection TEXT NOT NULL,retired INTEGER NOT NULL,PRIMARY KEY(pane,connection));
CREATE TABLE coordinator_displaced(pane TEXT NOT NULL,connection TEXT NOT NULL,coordinatorId TEXT NOT NULL,PRIMARY KEY(pane,connection,coordinatorId));
CREATE TABLE handoffs(id TEXT PRIMARY KEY,sourcePane TEXT,sourceWindowKey TEXT,sourceAgent TEXT,targetPane TEXT,targetWindowKey TEXT,targetAgent TEXT,targetModel TEXT,targetEffort TEXT,targetMode TEXT,placement TEXT,cwd TEXT,brief TEXT,nextStep TEXT,transcriptPath TEXT,turnsIncluded INTEGER,turnsOmitted INTEGER,totalTurns INTEGER,workersTransferred TEXT,parentHandoffId TEXT,createdAt INTEGER);
INSERT INTO coordinators(id,provider,sessionId,generation) VALUES ('coord_old','codex','sess-old',11);
INSERT INTO coordinator_bindings(generation,coordinatorId,pane,windowKey,connection,readOnly) VALUES (17,'coord_old','pane-old','win-old','conn-old',1);
INSERT INTO coordinator_connections VALUES ('pane-old','conn-old',0);
INSERT INTO coordinator_displaced VALUES ('pane-old','conn-old','coord_old');
INSERT INTO handoffs(id,sourcePane,sourceWindowKey,targetAgent,placement,cwd,transcriptPath,turnsIncluded,turnsOmitted,totalTurns,workersTransferred,createdAt) VALUES ('h_old','pane-old','win-old','claude','tab','.','/tmp/t.md',1,0,1,'[]',100);`)
  raw.close()

  const s=new Store(path)
  try{
   const dropped=s.db.query<{name:string},[]>("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('coordinator_bindings','coordinator_connections','coordinator_displaced')").all()
   expect(dropped).toEqual([])
   const cols=s.db.query<{name:string},[]>('PRAGMA table_info(handoffs)').all().map(c=>c.name)
   expect(cols).toEqual(expect.arrayContaining(['state','error']))
   expect(s.handoff('h_old')).toMatchObject({id:'h_old',state:undefined,error:undefined})
   const coords=new Coordinators(s)
   expect(coords.current('pane-old')).toBeUndefined()
   expect(coords.bindings()).toEqual([])
   const reattached=coords.attach({pane:'pane-new',windowKey:'win-new',connection:'conn-new',provider:'codex',sessionId:'sess-old'})
   expect(reattached.id).toBe('coord_old')
   expect(reattached.generation).toBeGreaterThan(17)
  }finally{s.close()}
 }finally{rmSync(dir,{recursive:true,force:true})}
})
