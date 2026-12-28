import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'
import {Coordinators} from '../src/coordinators'
import {Store,type MonitorMessageProvenance} from '../src/db'
import {MonitorStore} from '../src/monitor-store'
import type {Decision,Usage} from '../src/monitor-types'

const usage:Usage={calls:0,tokens:0,cost:null,latencyMs:0}
const dirs:string[]=[]
const brokers:Broker[]=[]

afterEach(async()=>{
 for(const broker of brokers.splice(0))await broker.stop().catch(()=>{})
 for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})
})

function setup(){
 const store=new Store()
 const monitor=new MonitorStore(store.db)
 const coordinator=new Coordinators(store).attach({pane:'pane',windowKey:'win',connection:'launch',provider:'codex',sessionId:'chat'})
 const worker=store.createWorker({task:'work',pane:coordinator.pane,cwd:'.',status:'running',coordinatorId:coordinator.id})
 return {store,monitor,coordinator,worker}
}

function addDecision(monitor:MonitorStore,coordinatorId:string,id:string,action='queued'){
 const decision:Decision={id,coordinatorId,rule:'drift',message:`message ${id}`,evidence:`evidence ${id}`,revision:1,generation:1,at:1,model:'rules',action,usage}
 monitor.add(decision)
 return decision
}

function provenance(coordinatorId:string,decisionId:string):MonitorMessageProvenance{
 return {decisionId,coordinatorId,generation:1,epoch:'epoch-1',dispatchId:'dispatch-1',brokerEpoch:'broker-1'}
}

test('claims queued monitor messages and finalizes queued decisions as injected',()=>{
 const {store,monitor,coordinator,worker}=setup()
 try{
  addDecision(monitor,coordinator.id,'mon_inject')
  const message=store.enqueueWorkerMessage(worker.id,'[Monitor] keep tests')
  store.recordMonitorDelivery(message.id,worker.id,provenance(coordinator.id,'mon_inject'))
  const claimed=store.claimQueuedWorkerMessages(worker.id,'dispatch-next',false)
  expect(claimed).toHaveLength(1)
  expect(claimed[0]).toMatchObject({id:message.id,status:'delivered',dispatchId:'dispatch-next'})
  expect(monitor.decision('mon_inject')?.action).toBe('injected')
  expect(store.monitorDeliveries(worker.id)).toEqual([])
 }finally{store.close()}
})

test('cancels queued monitor messages and finalizes queued decisions as discarded',()=>{
 const {store,monitor,coordinator,worker}=setup()
 try{
  addDecision(monitor,coordinator.id,'mon_take')
  const first=store.enqueueWorkerMessage(worker.id,'[Monitor] first')
  store.recordMonitorDelivery(first.id,worker.id,provenance(coordinator.id,'mon_take'))
  expect(store.takeQueuedWorkerMessage(worker.id,first.id)?.status).toBe('cancelled')
  expect(monitor.decision('mon_take')?.action).toBe('discarded')

  addDecision(monitor,coordinator.id,'mon_cancel')
  const second=store.enqueueWorkerMessage(worker.id,'[Monitor] second')
  store.recordMonitorDelivery(second.id,worker.id,provenance(coordinator.id,'mon_cancel'))
  expect(store.cancelQueuedWorkerMessages(worker.id)).toBe(1)
  expect(monitor.decision('mon_cancel')?.action).toBe('discarded')
  expect(store.monitorDeliveries(worker.id)).toEqual([])
 }finally{store.close()}
})

test('finalizes monitor decisions when wakes are acknowledged or cancelled',()=>{
 const {store,monitor,coordinator}=setup()
 try{
  addDecision(monitor,coordinator.id,'mon_wake_delivered')
  const delivered=store.wake({id:'monitor:mon_wake_delivered',coordinatorId:coordinator.id,windowKey:coordinator.windowKey,pane:coordinator.pane,kind:'wake_coordinator',text:'[Monitor] delivered'})
  expect(store.acknowledgeWake(delivered.id,'delivered',coordinator.pane,coordinator.windowKey,coordinator.id)).toBe(true)
  expect(monitor.decision('mon_wake_delivered')?.action).toBe('injected')

  addDecision(monitor,coordinator.id,'mon_wake_cancelled')
  const cancelled=store.wake({id:'monitor:mon_wake_cancelled',coordinatorId:coordinator.id,windowKey:coordinator.windowKey,pane:coordinator.pane,kind:'wake_coordinator',text:'[Monitor] cancelled'})
  expect(store.markWakeForCoordinator(coordinator.id,cancelled.id,'cancelled')).toBe(true)
  expect(monitor.decision('mon_wake_cancelled')?.action).toBe('discarded')

  addDecision(monitor,coordinator.id,'mon_wake_failed')
  const failed=store.wake({id:'monitor:mon_wake_failed',coordinatorId:coordinator.id,windowKey:coordinator.windowKey,pane:coordinator.pane,kind:'wake_coordinator',text:'[Monitor] failed'})
  expect(store.acknowledgeWake(failed.id,'cancelled',coordinator.pane,coordinator.windowKey,coordinator.id)).toBe(true)
  expect(monitor.decision('mon_wake_failed')?.action).toBe('discarded')

  addDecision(monitor,coordinator.id,'mon_wake_mark')
  const marked=store.wake({id:'monitor:mon_wake_mark',coordinatorId:coordinator.id,windowKey:coordinator.windowKey,pane:coordinator.pane,kind:'wake_coordinator',text:'[Monitor] mark'})
  store.markWake(marked.id,'delivered')
  expect(monitor.decision('mon_wake_mark')?.action).toBe('injected')
 }finally{store.close()}
})

test('delivery finalization never overwrites final decision states',()=>{
 const {store,monitor,coordinator,worker}=setup()
 try{
  const cases=[['mon_dismissed','dismissed'],['mon_injected','injected'],['mon_discarded','discarded'],['mon_interrupted','interrupted'],['mon_unavailable','unavailable']] as const
  for(const [id,action] of cases){
   addDecision(monitor,coordinator.id,id,action)
   const message=store.enqueueWorkerMessage(worker.id,`[Monitor] ${id}`)
   store.recordMonitorDelivery(message.id,worker.id,provenance(coordinator.id,id))
  }
  store.claimQueuedWorkerMessages(worker.id,'dispatch-next',false)
  for(const [id,action] of cases)expect(monitor.decision(id)?.action).toBe(action)
  for(const [id] of cases){
   const message=store.enqueueWorkerMessage(worker.id,`[Monitor] ${id} again`)
   store.recordMonitorDelivery(message.id,worker.id,provenance(coordinator.id,id))
  }
  store.cancelQueuedWorkerMessages(worker.id)
  for(const [id,action] of cases)expect(monitor.decision(id)?.action).toBe(action)

  addDecision(monitor,coordinator.id,'mon_wake_final','dismissed')
  const wake=store.wake({id:'monitor:mon_wake_final',coordinatorId:coordinator.id,windowKey:coordinator.windowKey,pane:coordinator.pane,kind:'wake_coordinator',text:'[Monitor] final'})
  expect(store.markWakeForCoordinator(coordinator.id,wake.id,'delivered')).toBe(true)
  expect(monitor.decision('mon_wake_final')?.action).toBe('dismissed')
  const cancelled=store.wake({id:'monitor:mon_injected',coordinatorId:coordinator.id,windowKey:coordinator.windowKey,pane:coordinator.pane,kind:'wake_coordinator',text:'[Monitor] final cancelled'})
  expect(store.markWakeForCoordinator(coordinator.id,cancelled.id,'cancelled')).toBe(true)
  expect(monitor.decision('mon_injected')?.action).toBe('injected')
 }finally{store.close()}
})

test('preserves stores without monitor schema',()=>{
 const {store,coordinator,worker}=setup()
 try{
  store.db.exec('DROP TABLE IF EXISTS monitor_deliveries')
  expect(store.db.query("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('monitor_deliveries','monitor_decisions')").all()).toEqual([])
  const first=store.enqueueWorkerMessage(worker.id,'[Monitor] no schema')
  store.recordMonitorDelivery(first.id,worker.id,provenance(coordinator.id,'missing'))
  expect(store.monitorDeliveries(worker.id)).toEqual([])
  expect(store.takeQueuedWorkerMessage(worker.id,first.id)?.status).toBe('cancelled')
  const second=store.enqueueWorkerMessage(worker.id,'[Monitor] claim')
  expect(store.claimQueuedWorkerMessages(worker.id,'dispatch-next',false)).toHaveLength(1)
  const third=store.enqueueWorkerMessage(worker.id,'[Monitor] cancel')
  expect(store.cancelQueuedWorkerMessages(worker.id)).toBe(1)
  expect(store.finalizeMonitorDecision('missing','injected')).toBe(false)
  const wake=store.wake({id:'monitor:missing',coordinatorId:coordinator.id,windowKey:coordinator.windowKey,pane:coordinator.pane,kind:'wake_coordinator',text:'[Monitor] no schema'})
  expect(store.acknowledgeWake(wake.id,'delivered',coordinator.pane,coordinator.windowKey,coordinator.id)).toBe(true)
  expect(store.db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='monitor_decisions'").all()).toEqual([])
 }finally{store.close()}
})

test('broker wake acknowledgment and session cancellation finalize monitor decisions',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'orch-monitor-receipts-'))
 dirs.push(dir)
 const broker=new Broker({dataDir:dir,quietGraceMs:5})
 brokers.push(broker)
 await broker.start()
 const binding=broker.attachCoordinator({pane:'pane',windowKey:'win',connection:crypto.randomUUID(),provider:'codex',sessionId:'chat',cwd:dir})
 const monitor=new MonitorStore(broker.store.db)
 addDecision(monitor,binding.id,'mon_ack')
 const ackWake=broker.store.wake({id:'monitor:mon_ack',coordinatorId:binding.id,windowKey:binding.windowKey,pane:binding.pane,kind:'wake_coordinator',text:'[Monitor] ack'})
 expect(broker.windowEvent({kind:'wake_delivered',windowKey:binding.windowKey,ev:{wake_ids:[ackWake.id],coordinatorId:binding.id,generation:binding.generation,pane:binding.pane}},binding)).toBe(true)
 expect(monitor.decision('mon_ack')?.action).toBe('injected')

 addDecision(monitor,binding.id,'mon_cancel')
 const cancelWake=broker.store.wake({id:'monitor:mon_cancel',coordinatorId:binding.id,windowKey:binding.windowKey,pane:binding.pane,kind:'wake_coordinator',text:'[Monitor] cancel'})
 expect(broker.sessions.cancelMonitorWakes(binding.id,['mon_cancel'])).toBe(1)
 expect(monitor.decision('mon_cancel')?.action).toBe('discarded')
 expect(broker.store.pendingWakesForCoordinator(binding.id).map(wake=>wake.id)).not.toContain(cancelWake.id)
})
