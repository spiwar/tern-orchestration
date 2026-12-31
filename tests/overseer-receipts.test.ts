import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'
import {Coordinators} from '../src/coordinators'
import {Store,type OverseerMessageProvenance} from '../src/db'
import {OverseerStore} from '../src/overseer-store'
import type {Decision,Usage} from '../src/overseer-types'

const usage:Usage={calls:0,tokens:0,cost:null,latencyMs:0}
const dirs:string[]=[]
const brokers:Broker[]=[]

afterEach(async()=>{
 for(const broker of brokers.splice(0))await broker.stop().catch(()=>{})
 for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})
})

function setup(path?:string){
 const store=new Store(path)
 const overseer=new OverseerStore(store.db)
 const coordinator=new Coordinators(store).attach({pane:'pane',windowKey:'win',connection:'launch',provider:'codex',sessionId:'chat'})
 const worker=store.createWorker({task:'work',pane:coordinator.pane,cwd:'.',status:'running',coordinatorId:coordinator.id})
 return {store,overseer,coordinator,worker}
}

function addDecision(overseer:OverseerStore,coordinatorId:string,id:string,action='queued'){
 const decision:Decision={id,coordinatorId,rule:'drift',message:`message ${id}`,evidence:`evidence ${id}`,revision:1,generation:1,at:1,model:'review-model',action,usage}
 overseer.add(decision)
 return decision
}

function provenance(coordinatorId:string,decisionId:string):OverseerMessageProvenance{
 return {decisionId,coordinatorId,generation:1,epoch:'epoch-1',dispatchId:'dispatch-1',brokerEpoch:'broker-1'}
}

test('claims queued overseer messages and finalizes queued decisions as injected',()=>{
 const {store,overseer,coordinator,worker}=setup()
 try{
  addDecision(overseer,coordinator.id,'overseer_inject')
  const message=store.enqueueWorkerMessage(worker.id,'[Overseer] keep tests')
  store.recordOverseerDelivery(message.id,worker.id,provenance(coordinator.id,'overseer_inject'))
  const claimed=store.claimQueuedWorkerMessages(worker.id,'dispatch-next',false)
  expect(claimed).toHaveLength(1)
  expect(claimed[0]).toMatchObject({id:message.id,status:'delivered',dispatchId:'dispatch-next'})
  expect(overseer.decision('overseer_inject')).toMatchObject({action:'injected',dispatchId:'dispatch-next'})
  expect(store.overseerDeliveries(worker.id)).toEqual([])
 }finally{store.close()}
})

test('cancels queued overseer messages and finalizes queued decisions as discarded',()=>{
 const {store,overseer,coordinator,worker}=setup()
 try{
  addDecision(overseer,coordinator.id,'overseer_take')
  const first=store.enqueueWorkerMessage(worker.id,'[Overseer] first')
  store.recordOverseerDelivery(first.id,worker.id,provenance(coordinator.id,'overseer_take'))
  expect(store.takeQueuedWorkerMessage(worker.id,first.id)?.status).toBe('cancelled')
  expect(overseer.decision('overseer_take')?.action).toBe('discarded')

  addDecision(overseer,coordinator.id,'overseer_cancel')
  const second=store.enqueueWorkerMessage(worker.id,'[Overseer] second')
  store.recordOverseerDelivery(second.id,worker.id,provenance(coordinator.id,'overseer_cancel'))
  expect(store.cancelQueuedWorkerMessages(worker.id)).toBe(1)
  expect(overseer.decision('overseer_cancel')?.action).toBe('discarded')
  expect(store.overseerDeliveries(worker.id)).toEqual([])
 }finally{store.close()}
})

test('finalizes overseer decisions when wakes are acknowledged or cancelled',()=>{
 const {store,overseer,coordinator}=setup()
 try{
  addDecision(overseer,coordinator.id,'overseer_wake_delivered')
  const delivered=store.wake({id:'overseer:overseer_wake_delivered',coordinatorId:coordinator.id,windowKey:coordinator.windowKey,pane:coordinator.pane,kind:'wake_coordinator',text:'[Overseer] delivered'})
  expect(store.acknowledgeWake(delivered.id,'delivered',coordinator.pane,coordinator.windowKey,coordinator.id)).toBe(true)
  expect(overseer.decision('overseer_wake_delivered')?.action).toBe('injected')

  addDecision(overseer,coordinator.id,'overseer_wake_cancelled')
  const cancelled=store.wake({id:'overseer:overseer_wake_cancelled',coordinatorId:coordinator.id,windowKey:coordinator.windowKey,pane:coordinator.pane,kind:'wake_coordinator',text:'[Overseer] cancelled'})
  expect(store.markWakeForCoordinator(coordinator.id,cancelled.id,'cancelled')).toBe(true)
  expect(overseer.decision('overseer_wake_cancelled')?.action).toBe('discarded')

  addDecision(overseer,coordinator.id,'overseer_wake_failed')
  const failed=store.wake({id:'overseer:overseer_wake_failed',coordinatorId:coordinator.id,windowKey:coordinator.windowKey,pane:coordinator.pane,kind:'wake_coordinator',text:'[Overseer] failed'})
  expect(store.acknowledgeWake(failed.id,'cancelled',coordinator.pane,coordinator.windowKey,coordinator.id)).toBe(true)
  expect(overseer.decision('overseer_wake_failed')?.action).toBe('discarded')

  addDecision(overseer,coordinator.id,'overseer_wake_mark')
  const marked=store.wake({id:'overseer:overseer_wake_mark',coordinatorId:coordinator.id,windowKey:coordinator.windowKey,pane:coordinator.pane,kind:'wake_coordinator',text:'[Overseer] mark'})
  store.markWake(marked.id,'delivered')
  expect(overseer.decision('overseer_wake_mark')?.action).toBe('injected')
 }finally{store.close()}
})

test('delivery finalization never overwrites final decision states',()=>{
 const {store,overseer,coordinator,worker}=setup()
 try{
  const cases=[['overseer_dismissed','dismissed'],['overseer_injected','injected'],['overseer_discarded','discarded'],['overseer_interrupted','interrupted'],['overseer_unavailable','unavailable']] as const
  for(const [id,action] of cases){
   addDecision(overseer,coordinator.id,id,action)
   const message=store.enqueueWorkerMessage(worker.id,`[Overseer] ${id}`)
   store.recordOverseerDelivery(message.id,worker.id,provenance(coordinator.id,id))
  }
  store.claimQueuedWorkerMessages(worker.id,'dispatch-next',false)
  for(const [id,action] of cases)expect(overseer.decision(id)?.action).toBe(action)
  for(const [id] of cases){
   const message=store.enqueueWorkerMessage(worker.id,`[Overseer] ${id} again`)
   store.recordOverseerDelivery(message.id,worker.id,provenance(coordinator.id,id))
  }
  store.cancelQueuedWorkerMessages(worker.id)
  for(const [id,action] of cases)expect(overseer.decision(id)?.action).toBe(action)

  addDecision(overseer,coordinator.id,'overseer_wake_final','dismissed')
  const wake=store.wake({id:'overseer:overseer_wake_final',coordinatorId:coordinator.id,windowKey:coordinator.windowKey,pane:coordinator.pane,kind:'wake_coordinator',text:'[Overseer] final'})
  expect(store.markWakeForCoordinator(coordinator.id,wake.id,'delivered')).toBe(true)
  expect(overseer.decision('overseer_wake_final')?.action).toBe('dismissed')
  const cancelled=store.wake({id:'overseer:overseer_injected',coordinatorId:coordinator.id,windowKey:coordinator.windowKey,pane:coordinator.pane,kind:'wake_coordinator',text:'[Overseer] final cancelled'})
  expect(store.markWakeForCoordinator(coordinator.id,cancelled.id,'cancelled')).toBe(true)
  expect(overseer.decision('overseer_injected')?.action).toBe('injected')
 }finally{store.close()}
})

test('restart cancels legacy monitor mail before redrive and preserves ordinary mail',()=>{
 const dir=mkdtempSync(join(tmpdir(),'orch-legacy-mail-'))
 dirs.push(dir)
 const path=join(dir,'store.db')
 const {store,coordinator,worker}=setup(path)
 const other=store.createWorker({task:'other',pane:coordinator.pane,cwd:'.',status:'running',coordinatorId:coordinator.id})
 const wake={coordinatorId:coordinator.id,windowKey:coordinator.windowKey,pane:coordinator.pane,kind:'wake_coordinator' as const,text:'[Monitor] check progress'}
 const stale=store.wake({...wake,id:'monitor:stale'})
 const ordinary=store.wake({...wake,id:'ordinary'})
 const mixed=store.enqueueWorkerMessage(worker.id,wake.text)
 const only=store.enqueueWorkerMessage(other.id,wake.text)
 const keep=store.enqueueWorkerMessage(worker.id,wake.text)
 try{
  store.db.exec(`CREATE TABLE monitor_deliveries(messageId TEXT PRIMARY KEY,workerId TEXT NOT NULL,decisionId TEXT NOT NULL,coordinatorId TEXT NOT NULL,generation INTEGER NOT NULL,epoch TEXT NOT NULL,dispatchId TEXT NOT NULL,brokerEpoch TEXT NOT NULL,createdAt INTEGER NOT NULL)`)
  for(const message of [mixed,only]){
   store.db.run('INSERT INTO monitor_deliveries VALUES (?,?,?,?,?,?,?,?,?)',[message.id,message.workerId,`decision-${message.id}`,coordinator.id,1,'epoch-1','dispatch-1','broker-1',message.createdAt])
  }
 }finally{store.close()}

 const restarted=new Store(path)
 try{
  expect(restarted.recoverWorkers()).toEqual([{workerId:worker.id}])
  expect(restarted.pendingWakesForCoordinator(coordinator.id).map(w=>w.id)).toEqual([ordinary.id])
  expect(restarted.db.query('SELECT status FROM wakes WHERE id=?').get(stale.id)).toEqual({status:'cancelled'})
  for(const message of [mixed,only])expect(restarted.workerMessage(message.workerId,message.id)?.status).toBe('cancelled')
  expect(restarted.claimQueuedWorkerMessages(worker.id,'dispatch-next').map(m=>m.id)).toEqual([keep.id])
  expect(restarted.db.query('SELECT count(*) AS n FROM monitor_deliveries').get()).toEqual({n:2})
 }finally{restarted.close()}
})

test('preserves stores without overseer schema',()=>{
 const {store,coordinator,worker}=setup()
 try{
  store.db.exec('DROP TABLE IF EXISTS overseer_deliveries')
  expect(store.db.query("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('overseer_deliveries','overseer_decisions')").all()).toEqual([])
  const first=store.enqueueWorkerMessage(worker.id,'[Overseer] no schema')
  store.recordOverseerDelivery(first.id,worker.id,provenance(coordinator.id,'missing'))
  expect(store.overseerDeliveries(worker.id)).toEqual([])
  expect(store.takeQueuedWorkerMessage(worker.id,first.id)?.status).toBe('cancelled')
  const second=store.enqueueWorkerMessage(worker.id,'[Overseer] claim')
  expect(store.claimQueuedWorkerMessages(worker.id,'dispatch-next',false)).toHaveLength(1)
  const third=store.enqueueWorkerMessage(worker.id,'[Overseer] cancel')
  expect(store.cancelQueuedWorkerMessages(worker.id)).toBe(1)
  expect(store.finalizeOverseerDecision('missing','injected')).toBe(false)
  const wake=store.wake({id:'overseer:missing',coordinatorId:coordinator.id,windowKey:coordinator.windowKey,pane:coordinator.pane,kind:'wake_coordinator',text:'[Overseer] no schema'})
  expect(store.acknowledgeWake(wake.id,'delivered',coordinator.pane,coordinator.windowKey,coordinator.id)).toBe(true)
  expect(store.db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='overseer_decisions'").all()).toEqual([])
 }finally{store.close()}
})

test('broker wake acknowledgment and session cancellation finalize overseer decisions',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'orch-overseer-receipts-'))
 dirs.push(dir)
 const broker=new Broker({dataDir:dir,quietGraceMs:5})
 brokers.push(broker)
 await broker.start()
 const binding=broker.attachCoordinator({pane:'pane',windowKey:'win',connection:crypto.randomUUID(),provider:'codex',sessionId:'chat',cwd:dir})
 const overseer=new OverseerStore(broker.store.db)
 addDecision(overseer,binding.id,'overseer_ack')
 const ackWake=broker.store.wake({id:'overseer:overseer_ack',coordinatorId:binding.id,windowKey:binding.windowKey,pane:binding.pane,kind:'wake_coordinator',text:'[Overseer] ack'})
 expect(broker.windowEvent({kind:'wake_delivered',windowKey:binding.windowKey,ev:{wake_ids:[ackWake.id],coordinatorId:binding.id,generation:binding.generation,pane:binding.pane}},binding)).toBe(true)
 expect(overseer.decision('overseer_ack')?.action).toBe('injected')

 addDecision(overseer,binding.id,'overseer_cancel')
 const cancelWake=broker.store.wake({id:'overseer:overseer_cancel',coordinatorId:binding.id,windowKey:binding.windowKey,pane:binding.pane,kind:'wake_coordinator',text:'[Overseer] cancel'})
 expect(broker.sessions.cancelOverseerWakes(binding.id,['overseer_cancel'])).toBe(1)
 expect(overseer.decision('overseer_cancel')?.action).toBe('discarded')
 expect(broker.store.pendingWakesForCoordinator(binding.id).map(wake=>wake.id)).not.toContain(cancelWake.id)
})
