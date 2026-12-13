import {test,expect} from 'bun:test'
import {Database} from 'bun:sqlite'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Store} from '../src/db'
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
  expect(s.db.query('SELECT status,dispatchId FROM worker_messages WHERE id=?').get(attempted.id)).toEqual({status:'delivered',dispatchId:old.id})
  expect(s.pendingWakesForCoordinator(coordinator.id).map(w=>w.id)).toEqual([savedWake.id,completion.id])
  expect(s.pendingQuestionsForCoordinator(coordinator.id)).toMatchObject([{id:ask.id,options:['first','second']}])
  expect(s.questionForCoordinator(coordinator.id,approval.id)?.status).toBe('cancelled')
  expect(s.answerQuestion(approval.id,'allow')).toBe(false)
  expect(s.answerQuestion(ask.id,'first')).toBe(true)
  expect(s.answerQuestion(ask.id,'second')).toBe(false)
  expect(s.getQuestion(ask.id)?.answer).toBe('first')
 }finally{s.close()}
})
