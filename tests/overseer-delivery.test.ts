import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker,type BrokerOpts} from '../src/broker'
import {cancelOverseerDeliveries,cancelOverseerWakes,deliver,isCurrent,relay} from '../src/overseer-delivery'
import {OverseerStore,type Policy} from '../src/overseer-store'
import type {Decision} from '../src/overseer-types'
import type {CoordinatorBinding} from '../src/types'
import {acpConfig,configure} from './helpers/overseer-fixtures'

type TestRuntime={finish?:()=>void;cancels:number;steers:number;supportsSteer:boolean;start:()=>Promise<void>;stop:()=>Promise<void>;cancel:()=>Promise<void>;steer:(text:string)=>Promise<boolean>}
type Behavior={steer?:boolean;steerGate?:Promise<void>;cancelGate?:Promise<void>}

let broker:Broker|undefined,dir:string|undefined
afterEach(async()=>{
 try{await broker?.stop()}finally{
  if(dir)rmSync(dir,{recursive:true,force:true})
  broker=undefined;dir=undefined
 }
})

function factory(runtimes:TestRuntime[],behavior:Behavior={}):BrokerOpts['runtimeFactory']{
 return ()=>{
  const rt:TestRuntime={
   cancels:0,steers:0,supportsSteer:!!behavior.steer||!!behavior.steerGate,
   start(){const {promise,resolve}=Promise.withResolvers<void>();rt.finish=resolve;return promise},
   async stop(){rt.finish?.()},
   async cancel(){rt.cancels++;if(behavior.cancelGate)await behavior.cancelGate;rt.finish?.()},
   async steer(){rt.steers++;if(behavior.steerGate)await behavior.steerGate;return !!behavior.steer},
  }
  runtimes.push(rt)
  return rt
 }
}

async function setup(behavior:Behavior={}){
 dir=mkdtempSync(join(tmpdir(),'orch-overseer-delivery-'))
 const runtimes:TestRuntime[]=[]
 broker=await new Broker({dataDir:dir,quietGraceMs:5,runtimeFactory:factory(runtimes,behavior)}).start()
 const binding=broker.attachCoordinator({pane:'p',windowKey:'win',provider:'codex',sessionId:'main',connection:crypto.randomUUID()})
 return {b:broker,binding,runtimes}
}

function decision(binding:CoordinatorBinding,overrides:Partial<Decision>={}):Decision{
 return {
  rule:'drift',message:'Check',evidence:'evidence',id:'decision-1',
  coordinatorId:binding.id,generation:binding.generation,revision:1,at:Date.now(),
  model:'overseer-model',action:'pending',usage:{calls:1,tokens:0,cost:null,latencyMs:0},
  ...overrides,
 }
}

function register(b:Broker,binding:CoordinatorBinding,d:Decision,overrides:Partial<Policy>={}){
 const store=new OverseerStore(b.store.db)
 store.save({
  coordinatorId:binding.id,config:acpConfig({scope:'fleet',mode:'steer'}),
  paused:false,epoch:'epoch-1',usage:{calls:0,tokens:0,cost:null,latencyMs:0},revision:0,
  generation:binding.generation,project:'test',...overrides,
 })
 store.add(d)
 return store
}

const tick=async()=>{const {promise,resolve}=Promise.withResolvers<void>();setImmediate(resolve);await promise}
async function until<T>(read:()=>T|undefined){
 for(const deadline=Date.now()+2000;Date.now()<deadline;await tick()){
  const value=read()
  if(value!=null)return value
 }
 throw new Error('Timed out waiting for broker state')
}

test('chat relays use cancellable wakes and worker queues without findings',async()=>{
 const {b,binding}=await setup()
 const {worker_id,dispatch_id}=await b.delegate({task:'Initial'},binding)
 const scope={coordinatorId:binding.id,generation:binding.generation}
 await configure(b,binding,acpConfig({scope:'fleet'}))
 expect(await relay(b,binding,'Check the plan')).toBe('queued')
 expect(b.store.pendingWakesForCoordinator(binding.id).map(wake=>wake.text)).toEqual(['[Overseer] Check the plan'])
 expect(await relay(b,binding,'Verify tests',worker_id,dispatch_id)).toBe('queued')
 expect(b.store.queuedWorkerMessages(worker_id).map(message=>message.task)).toEqual(['[Overseer] Verify tests'])
 expect(b.overseer.snapshot(binding).history).toEqual([])
 await b.overseer.action({...scope,action:'pause'})
 expect(b.store.pendingWakesForCoordinator(binding.id)).toEqual([])
 expect(b.store.queuedWorkerMessages(worker_id)).toEqual([])
 expect(await relay(b,binding,'Paused')).toBe('unavailable')
})

test('chat relay cannot follow a worker outside policy or across a pending steer handoff',async()=>{
 const gate=Promise.withResolvers<void>()
 const {b,binding,runtimes}=await setup({steerGate:gate.promise})
 const {worker_id,dispatch_id}=await b.delegate({task:'Initial'},binding)
 const other=await b.delegate({task:'Other'},binding)
 const target=b.attachCoordinator({pane:'q',windowKey:'win2',provider:'claude',sessionId:'target',connection:crypto.randomUUID()})
 await configure(b,binding,acpConfig({scope:'worker',workerId:worker_id}))
 expect(await relay(b,binding,'Wrong worker',other.worker_id,other.dispatch_id)).toBe('unavailable')
 expect(await relay(b,binding,'Wrong dispatch',worker_id,other.dispatch_id)).toBe('unavailable')
 const pending=relay(b,binding,'Review',worker_id,dispatch_id)
 await until(()=>runtimes[0].steers===1?true:undefined)
 b.transferOwnership(binding.id,target.id,false,[worker_id])
 gate.resolve()
 expect(await pending).toBe('unavailable')
 expect(b.store.queuedWorkerMessages(worker_id)).toEqual([])
})

test.each(['steer','advise'] as const)('managed ACP stamps only automatic coordinator interventions in %s mode',async mode=>{
 const {b,binding}=await setup()
 b.sessions.enableAcpWakes(binding)
 const events:any[]=[]
 b.traySubs.set(binding.pane,new Set([event=>events.push(event)]))
 const d=decision(binding,{action:mode==='steer'?'sending':'pending'})
 const store=register(b,binding,d,{config:acpConfig({mode})})
 if(mode==='steer'){
  expect(await deliver(b,binding,d,'Check',false)).toBe('queued')
  store.mark(d.id,'sending','queued')
 }else{
  await b.overseer.action({action:'send',coordinatorId:binding.id,generation:binding.generation,id:d.id,text:'Check'})
 }
 expect(await relay(b,binding,'Check')).toBe('queued')
 const live=events.filter(event=>event.type==='wake_coordinator').map(event=>event.wake)
 const snapshot=b.store.pendingWakesForCoordinator(binding.id).map(wake=>b.sessions.stamped(wake))
 for(const wakes of [live,snapshot]){
  expect(wakes).toHaveLength(2)
  expect(wakes[0]).toMatchObject({id:`overseer:${d.id}`,text:'[Overseer] Check'})
  expect(wakes[0].steer).toBe(mode==='steer'?true:undefined)
  expect(wakes[1].id).toStartWith('overseer:chat:')
  expect(wakes[1].steer).toBeUndefined()
 }
 expect(b.windowEvent({kind:'wake_delivered',windowKey:binding.windowKey,ev:{wake_ids:[live[0].id],pane:binding.pane,coordinatorId:binding.id,generation:binding.generation}},binding)).toBe(true)
 expect(store.decision(d.id)?.action).toBe('injected')
 expect(cancelOverseerWakes(b,binding.id)).toBe(1)
 expect(events.filter(event=>event.type==='cancel_wake').map(event=>event.wake.id)).toEqual([live[1].id])
})

test('delivers a scoped prefixed coordinator wake once',async()=>{
 const {b,binding}=await setup()
 const d=decision(binding,{id:'decision-wake'})
 expect(isCurrent(b,binding,d)).toBe(true)
 expect(await deliver(b,binding,d,'Check the plan',false)).toBe('queued')
 const wakes=b.store.pendingWakesForCoordinator(binding.id)
 expect(wakes).toHaveLength(1)
 expect(wakes[0]).toMatchObject({id:'overseer:decision-wake',coordinatorId:binding.id,pane:binding.pane,windowKey:binding.windowKey,kind:'wake_coordinator',text:'[Overseer] Check the plan'})
 expect(await deliver(b,binding,d,'Check the plan',false)).toBe('queued')
 expect(b.store.pendingWakesForCoordinator(binding.id)).toHaveLength(1)
 const prefixed=decision(binding,{id:'decision-prefixed'})
 expect(await deliver(b,binding,prefixed,'[Overseer] Already tagged',false)).toBe('queued')
 expect(b.store.pendingWakesForCoordinator(binding.id).find(wake=>wake.id==='overseer:decision-prefixed')?.text).toBe('[Overseer] Already tagged')
 expect(await deliver(b,binding,decision(binding,{id:'decision-empty'}),'   ',false)).toBe('unavailable')
 expect(await deliver(b,binding,decision(binding,{id:'decision-interrupt'}),'Stop',true)).toBe('unavailable')
 expect(b.store.pendingWakesForCoordinator(binding.id).map(wake=>wake.id)).toEqual(['overseer:decision-wake','overseer:decision-prefixed'])
})

test('rejects stale, detached, and read-only coordinator bindings',async()=>{
 const {b,binding}=await setup()
 const d=decision(binding,{id:'decision-current'})
 const stale={...binding,generation:binding.generation-1}
 expect(isCurrent(b,stale,decision(stale))).toBe(false)
 expect(await deliver(b,stale,decision(stale),'Stale',false)).toBe('unavailable')
 const viewer=b.attachCoordinator({pane:'p2',windowKey:'win2',provider:'codex',sessionId:'main',connection:crypto.randomUUID()})
 expect(viewer.readOnly).toBe(true)
 expect(isCurrent(b,viewer,decision(viewer))).toBe(false)
 expect(await deliver(b,viewer,decision(viewer),'Read only',false)).toBe('unavailable')
 expect(b.store.pendingWakesForCoordinator(binding.id)).toHaveLength(0)
 expect(b.sessions.detach({pane:binding.pane,connection:binding.connection,generation:binding.generation})).toBe(true)
 expect(isCurrent(b,binding,d)).toBe(false)
 expect(await deliver(b,binding,d,'Detached',false)).toBe('unavailable')
 expect(b.store.pendingWakesForCoordinator(binding.id)).toHaveLength(0)
})

test('queues a worker intervention without interrupting and suppresses duplicates',async()=>{
 const {b,binding,runtimes}=await setup()
 const {worker_id,dispatch_id}=await b.delegate({task:'Initial'},binding)
 const d=decision(binding,{id:'decision-worker-queue',workerId:worker_id,dispatchId:dispatch_id})
 register(b,binding,d)
 expect(isCurrent(b,binding,d)).toBe(true)
 expect(await Promise.all([deliver(b,binding,d,'Verify tests',false),deliver(b,binding,d,'Verify tests',false)])).toEqual(['queued','queued'])
 expect(b.store.queuedWorkerMessages(worker_id).map(message=>message.task)).toEqual(['[Overseer] Verify tests'])
 expect(runtimes[0].cancels).toBe(0)
 expect(b.store.queuedWorkerMessages(worker_id)).toHaveLength(1)
})

test('injects a worker steer and suppresses duplicates',async()=>{
 const {b,binding,runtimes}=await setup({steer:true})
 const {worker_id,dispatch_id}=await b.delegate({task:'Initial'},binding)
 const d=decision(binding,{id:'decision-worker-inject',workerId:worker_id,dispatchId:dispatch_id})
 register(b,binding,d)
 expect(await Promise.all([deliver(b,binding,d,'Tighten scope',false),deliver(b,binding,d,'Tighten scope',false)])).toEqual(['injected','injected'])
 expect(runtimes[0].steers).toBe(1)
 expect(b.store.queuedWorkerMessages(worker_id)).toEqual([])
})

test('interrupts a busy worker only when explicitly requested',async()=>{
 const {b,binding,runtimes}=await setup()
 const {worker_id,dispatch_id}=await b.delegate({task:'Initial'},binding)
 const d=decision(binding,{id:'decision-worker-interrupt',workerId:worker_id,dispatchId:dispatch_id,action:'interrupting'})
 const store=register(b,binding,d)
 expect(await deliver(b,binding,d,'Stop the turn',true)).toBe('interrupted')
 expect(runtimes[0].cancels).toBe(1)
 expect(b.store.dispatch(dispatch_id)?.status).toBe('stopped')
 expect(b.store.queuedWorkerMessages(worker_id)).toEqual([])
 expect(b.store.latestDispatchFor(worker_id)?.task).toBe('[Overseer] Stop the turn')
 expect(store.decision(d.id)?.dispatchId).toBe(b.store.latestDispatchFor(worker_id)?.id)
})

test('rejects worker advice after handoff or when a newer dispatch is active',async()=>{
 const {b,binding}=await setup()
 const {worker_id,dispatch_id}=await b.delegate({task:'Initial'},binding)
 const d=decision(binding,{id:'decision-worker-owned',workerId:worker_id,dispatchId:dispatch_id})
 expect(isCurrent(b,binding,d)).toBe(true)
 const target=b.attachCoordinator({pane:'q',windowKey:'win2',provider:'claude',sessionId:'target',connection:crypto.randomUUID()})
 b.transferOwnership(binding.id,target.id,false,[worker_id])
 expect(isCurrent(b,binding,d)).toBe(false)
 expect(await deliver(b,binding,d,'After handoff',false)).toBe('unavailable')
 expect(b.store.queuedWorkerMessages(worker_id)).toEqual([])
 expect(isCurrent(b,binding,decision(binding,{id:'decision-session-ok'}))).toBe(true)
 const {worker_id:other,dispatch_id:first}=await b.delegate({task:'Other'},binding)
 expect(isCurrent(b,binding,decision(binding,{id:'decision-no-dispatch',workerId:other}))).toBe(false)
 b.store.finishDispatch(first,'done')
 const second=b.store.createDispatch({workerId:other,task:'Second'})
 expect(isCurrent(b,binding,decision(binding,{id:'decision-old-dispatch',workerId:other,dispatchId:first}))).toBe(false)
 expect(isCurrent(b,binding,decision(binding,{id:'decision-new-dispatch',workerId:other,dispatchId:second.id}))).toBe(true)
 b.store.finishDispatch(second.id,'done')
 expect(isCurrent(b,binding,decision(binding,{id:'decision-old-after-settle',workerId:other,dispatchId:first}))).toBe(false)
 expect(isCurrent(b,binding,decision(binding,{id:'decision-new-after-settle',workerId:other,dispatchId:second.id}))).toBe(true)
 expect(await deliver(b,binding,decision(binding,{id:'decision-stale-dispatch',workerId:other,dispatchId:first}),'Old',false)).toBe('unavailable')
 expect(await deliver(b,binding,decision(binding,{id:'decision-stale-interrupt',workerId:other,dispatchId:first}),'Stop',true)).toBe('unavailable')
 expect(b.store.queuedWorkerMessages(other)).toEqual([])
})

test('attributes immediate guidance to the follow-up it started',async()=>{
 const {b,binding}=await setup()
 const worker=b.store.createWorker({task:'Initial',coordinatorId:binding.id,pane:binding.pane,cwd:dir!,status:'done'})
 const previous=b.store.createDispatch({workerId:worker.id,task:'Initial'})
 b.store.finishDispatch(previous.id,'done')
 const d=decision(binding,{workerId:worker.id,dispatchId:previous.id,action:'sending'})
 const store=register(b,binding,d)
 expect(await deliver(b,binding,d,'Verify tests',false)).toBe('injected')
 const next=b.store.latestDispatchFor(worker.id)!
 expect(next.followUpOf).toBe(previous.id)
 expect(store.decision(d.id)?.dispatchId).toBe(next.id)
})

test('binds worker decisions to the latest settled dispatch and interrupts only an active match',async()=>{
 const {b,binding}=await setup()
 const {worker_id,dispatch_id}=await b.delegate({task:'Initial'},binding)
 const missing=decision(binding,{id:'decision-missing-dispatch',workerId:worker_id})
 expect(isCurrent(b,binding,missing)).toBe(false)
 expect(await deliver(b,binding,missing,'No dispatch',false)).toBe('unavailable')
 const d=decision(binding,{id:'decision-settled',workerId:worker_id,dispatchId:dispatch_id})
 register(b,binding,d)
 b.store.finishDispatch(dispatch_id,'done')
 expect(isCurrent(b,binding,d)).toBe(true)
 expect(await deliver(b,binding,d,'After completion',false)).toBe('queued')
 expect(await deliver(b,binding,d,'Stop',true)).toBe('unavailable')
})

test('cancels queued overseer interventions on pause while preserving user messages',async()=>{
 const {b,binding}=await setup()
 const {worker_id,dispatch_id}=await b.delegate({task:'Initial'},binding)
 const d=decision(binding,{id:'decision-pause',workerId:worker_id,dispatchId:dispatch_id})
 const store=register(b,binding,d)
 expect(await deliver(b,binding,d,'Verify tests',false)).toBe('queued')
 await b.sendToWorker(worker_id,'User follow-up','queue',binding)
 expect(b.store.queuedWorkerMessages(worker_id,false).map(message=>message.task)).toEqual(['[Overseer] Verify tests','User follow-up'])
 store.save({...store.get(binding.id)!,paused:true,epoch:'epoch-2'})
 expect(cancelOverseerDeliveries(b,binding.id)).toBe(1)
 expect(b.store.queuedWorkerMessages(worker_id,false).map(message=>message.task)).toEqual(['User follow-up'])
 expect(cancelOverseerDeliveries(b,binding.id)).toBe(0)
})

test('revalidates queued overseer interventions before claiming mixed batches',async()=>{
 const {b,binding,runtimes}=await setup()
 const {worker_id,dispatch_id}=await b.delegate({task:'Initial'},binding)
 const d=decision(binding,{id:'decision-mixed',workerId:worker_id,dispatchId:dispatch_id})
 const store=register(b,binding,d)
 expect(await deliver(b,binding,d,'Verify tests',false)).toBe('queued')
 await b.sendToWorker(worker_id,'User follow-up','queue',binding)
 store.save({...store.get(binding.id)!,epoch:'epoch-2'})
 b.reportDone(worker_id,dispatch_id,{outcome:'done',subject:'Done',summary:'Done'})
 runtimes[0].finish?.()
 const next=await until(()=>{const latest=b.store.latestDispatchFor(worker_id);return latest&&latest.id!==dispatch_id?latest:undefined})
 expect(next.task).toBe('User follow-up')
 expect(b.store.queuedWorkerMessages(worker_id,false)).toEqual([])
 const messages=b.store.db.query<{task:string;status:string},[string]>('SELECT task,status FROM worker_messages WHERE workerId=? ORDER BY rowid').all(worker_id)
 expect(messages).toContainEqual({task:'[Overseer] Verify tests',status:'cancelled'})
 expect(messages).toContainEqual({task:'User follow-up',status:'delivered'})
})

test('drops a stale pure overseer intervention before claiming',async()=>{
 const {b,binding,runtimes}=await setup()
 const {worker_id,dispatch_id}=await b.delegate({task:'Initial'},binding)
 const d=decision(binding,{id:'decision-pure',workerId:worker_id,dispatchId:dispatch_id})
 const store=register(b,binding,d)
 expect(await deliver(b,binding,d,'Verify tests',false)).toBe('queued')
 store.save({...store.get(binding.id)!,paused:true,epoch:'epoch-2'})
 b.reportDone(worker_id,dispatch_id,{outcome:'done',subject:'Done',summary:'Done'})
 runtimes[0].finish?.()
 await until(()=>b.store.queuedWorkerMessages(worker_id,false).length===0?true:undefined)
 await tick()
 expect(b.store.latestDispatchFor(worker_id)?.id).toBe(dispatch_id)
})

test('cancels queued overseer interventions for transferred workers',async()=>{
 const {b,binding}=await setup()
 const {worker_id,dispatch_id}=await b.delegate({task:'Initial'},binding)
 const d=decision(binding,{id:'decision-transfer',workerId:worker_id,dispatchId:dispatch_id})
 register(b,binding,d)
 expect(await deliver(b,binding,d,'Verify tests',false)).toBe('queued')
 await b.sendToWorker(worker_id,'User follow-up','queue',binding)
 const target=b.attachCoordinator({pane:'q',windowKey:'win2',provider:'claude',sessionId:'target',connection:crypto.randomUUID()})
 expect(b.transferOwnership(binding.id,target.id,false,[worker_id])).toEqual([worker_id])
 expect(b.store.queuedWorkerMessages(worker_id,false).map(message=>message.task)).toEqual(['User follow-up'])
})

test('restart cancels overseer interventions from the previous broker instance and keeps user messages',async()=>{
 const {b,binding}=await setup()
 const {worker_id,dispatch_id}=await b.delegate({task:'Initial'},binding)
 const d=decision(binding,{id:'decision-restart',workerId:worker_id,dispatchId:dispatch_id})
 register(b,binding,d)
 expect(await deliver(b,binding,d,'Verify tests',false)).toBe('queued')
 await b.sendToWorker(worker_id,'User follow-up','queue',binding)
 await b.stop()
 const restarted:TestRuntime[]=[]
 const next=await new Broker({dataDir:dir!,quietGraceMs:5,runtimeFactory:factory(restarted)}).start()
 broker=next
 const latest=await until(()=>{const dispatch=next.store.latestDispatchFor(worker_id);return dispatch&&dispatch.id!==dispatch_id?dispatch:undefined})
 expect(latest.task).toBe('User follow-up')
 const messages=next.store.db.query<{task:string;status:string},[string]>('SELECT task,status FROM worker_messages WHERE workerId=? ORDER BY rowid').all(worker_id)
 expect(messages).toContainEqual({task:'[Overseer] Verify tests',status:'cancelled'})
 expect(messages).toContainEqual({task:'User follow-up',status:'delivered'})
 expect(next.store.db.query<{count:number},[]>('SELECT COUNT(*) AS count FROM overseer_deliveries').get()).toEqual({count:0})
})

test('drains user follow-up when a overseer interrupt is dismissed while cancellation is pending',async()=>{
 const gate=Promise.withResolvers<void>()
 const {b,binding,runtimes}=await setup({cancelGate:gate.promise})
 const {worker_id,dispatch_id}=await b.delegate({task:'Initial'},binding)
 const d=decision(binding,{id:'decision-dismiss-interrupt',workerId:worker_id,dispatchId:dispatch_id,action:'interrupting'})
 const store=register(b,binding,d)
 await b.sendToWorker(worker_id,'User follow-up','queue',binding)
 const pending=deliver(b,binding,d,'Stop now',true)
 await until(()=>runtimes[0].cancels===1?true:undefined)
 store.mark(d.id,'interrupting','dismissed')
 gate.resolve()
 expect(await pending).toBe('unavailable')
 const next=await until(()=>{const latest=b.store.latestDispatchFor(worker_id);return latest&&latest.id!==dispatch_id?latest:undefined})
 expect(next.task).toBe('User follow-up')
 expect(b.store.queuedWorkerMessages(worker_id,false)).toEqual([])
})

test('rejects dispatch-only advice after a newer dispatch or dismissal',async()=>{
 const {b,binding}=await setup()
 const {worker_id,dispatch_id}=await b.delegate({task:'Initial'},binding)
 const dispatchOnly=decision(binding,{id:'decision-dispatch-only',dispatchId:dispatch_id})
 expect(isCurrent(b,binding,dispatchOnly)).toBe(true)
 b.store.finishDispatch(dispatch_id,'done')
 const second=b.store.createDispatch({workerId:worker_id,task:'Second'})
 expect(isCurrent(b,binding,dispatchOnly)).toBe(false)
 expect(await deliver(b,binding,dispatchOnly,'Old dispatch',false)).toBe('unavailable')
 expect(b.store.pendingWakesForCoordinator(binding.id)).toEqual([])
 const current=decision(binding,{id:'decision-dispatch-current',dispatchId:second.id})
 expect(isCurrent(b,binding,current)).toBe(true)
 b.store.updateWorker(worker_id,{dismissed:true})
 expect(isCurrent(b,binding,current)).toBe(false)
 expect(await deliver(b,binding,current,'Dismissed worker',false)).toBe('unavailable')
})

test('finalizes queued overseer decisions on claim and wake acknowledgment',async()=>{
 const {b,binding,runtimes}=await setup()
 const {worker_id,dispatch_id}=await b.delegate({task:'Initial'},binding)
 const workerDecision=decision(binding,{id:'decision-claim',workerId:worker_id,dispatchId:dispatch_id,action:'queued'})
 const store=register(b,binding,workerDecision)
 expect(await deliver(b,binding,workerDecision,'Verify tests',false)).toBe('queued')
 b.reportDone(worker_id,dispatch_id,{outcome:'done',subject:'Done',summary:'Done'})
 runtimes[0].finish?.()
 const next=await until(()=>{const latest=b.store.latestDispatchFor(worker_id);return latest&&latest.id!==dispatch_id?latest:undefined})
 expect(store.decision(workerDecision.id)).toMatchObject({action:'injected',dispatchId:next.id})
 const wakeDecision=decision(binding,{id:'decision-wake-ack',action:'queued'})
 store.add(wakeDecision)
 expect(await deliver(b,binding,wakeDecision,'Check',false)).toBe('queued')
 expect(b.windowEvent({kind:'wake_delivered',windowKey:binding.windowKey,ev:{wake_ids:['overseer:decision-wake-ack'],pane:binding.pane,coordinatorId:binding.id,generation:binding.generation}},binding)).toBe(true)
 expect(store.decision(wakeDecision.id)?.action).toBe('injected')
 const cancelDecision=decision(binding,{id:'decision-wake-cancel',action:'queued'})
 store.add(cancelDecision)
 expect(await deliver(b,binding,cancelDecision,'Check again',false)).toBe('queued')
 expect(cancelOverseerWakes(b,binding.id,[cancelDecision.id])).toBe(1)
 expect(store.decision(cancelDecision.id)?.action).toBe('discarded')
})

test('revalidates after an async steer fallback before queueing',async()=>{
 const gate=Promise.withResolvers<void>()
 const {b,binding,runtimes}=await setup({steer:false,steerGate:gate.promise})
 const {worker_id,dispatch_id}=await b.delegate({task:'Initial'},binding)
 const d=decision(binding,{id:'decision-fallback',workerId:worker_id,dispatchId:dispatch_id})
 const store=register(b,binding,d)
 const pending=deliver(b,binding,d,'Advice',false)
 await until(()=>runtimes[0].steers===1?true:undefined)
 store.save({...store.get(binding.id)!,paused:true,epoch:'epoch-2'})
 expect(cancelOverseerDeliveries(b,binding.id)).toBe(0)
 gate.resolve()
 expect(await pending).toBe('unavailable')
 expect(b.store.queuedWorkerMessages(worker_id,false)).toEqual([])
})

test('cancelOverseerWakes cancels streamed pending overseer wakes and notifies the stream',async()=>{
 const {b,binding}=await setup()
 const events:any[]=[]
 b.winSubs.set(binding.windowKey,new Set([event=>events.push(event)]))
 const first=decision(binding,{id:'decision-cancel-1'})
 const second=decision(binding,{id:'decision-cancel-2'})
 const normal=b.store.wake({coordinatorId:binding.id,windowKey:binding.windowKey,pane:binding.pane,kind:'wake_coordinator',text:'Worker finished'})
 expect(await deliver(b,binding,first,'First advice',false)).toBe('queued')
 expect(await deliver(b,binding,second,'Second advice',false)).toBe('queued')
 b.routeWake(normal,'owner')
 expect(events.filter(event=>event.type==='wake_coordinator')).toHaveLength(3)
 expect(cancelOverseerWakes(b,binding.id,['decision-cancel-1'])).toBe(1)
 expect(b.store.db.query<{status:string},[string]>('SELECT status FROM wakes WHERE id=?').get('overseer:decision-cancel-1')?.status).toBe('cancelled')
 expect(b.store.pendingWakesForCoordinator(binding.id).map(wake=>wake.id).sort()).toEqual(['overseer:decision-cancel-2',normal.id].sort())
 expect(events.filter(event=>event.type==='cancel_wake').map(event=>event.wake?.id)).toEqual(['overseer:decision-cancel-1'])
 expect(cancelOverseerWakes(b,binding.id)).toBe(1)
 expect(b.store.pendingWakesForCoordinator(binding.id).map(wake=>wake.id)).toEqual([normal.id])
 expect(events.filter(event=>event.type==='cancel_wake').map(event=>event.wake?.id)).toEqual(['overseer:decision-cancel-1','overseer:decision-cancel-2'])
 expect(cancelOverseerWakes(b,binding.id)).toBe(0)
 events.length=0
 b.routeWake({...normal,id:'overseer:decision-cancel-1',text:'[Overseer] First advice'},'owner')
 expect(events.filter(event=>event.type==='wake_coordinator')).toEqual([])
})

test('pending overseer wakes are not redriven after detach, reconnect, or broker restart',async()=>{
 const {b,binding}=await setup()
 const events:any[]=[]
 b.winSubs.set(binding.windowKey,new Set([event=>events.push(event)]))
 const d=decision(binding,{id:'decision-detach'})
 expect(await deliver(b,binding,d,'Pending advice',false)).toBe('queued')
 const normal=b.store.wake({coordinatorId:binding.id,windowKey:binding.windowKey,pane:binding.pane,kind:'wake_coordinator',text:'Worker finished'})
 b.routeWake(normal,'owner')
 expect(b.sessions.detach({pane:binding.pane,connection:binding.connection,generation:binding.generation})).toBe(true)
 expect(b.store.db.query<{status:string},[string]>('SELECT status FROM wakes WHERE id=?').get('overseer:decision-detach')?.status).toBe('cancelled')
 expect(events.filter(event=>event.type==='cancel_wake').map(event=>event.wake?.id)).toContain('overseer:decision-detach')
 events.length=0
 const reopened=b.attachCoordinator({pane:binding.pane,windowKey:binding.windowKey,provider:'codex',sessionId:'main',connection:crypto.randomUUID()})
 expect(reopened.id).toBe(binding.id)
 expect(events.filter(event=>event.type==='wake_coordinator').map(event=>event.wake?.id)).toEqual([normal.id])
 expect(b.store.pendingWakesForCoordinator(binding.id).map(wake=>wake.id)).toEqual([normal.id])
 b.store.markWakeForCoordinator(reopened.id,normal.id,'delivered')
 const restart=decision(reopened,{id:'decision-restart'})
 expect(await deliver(b,reopened,restart,'Restart advice',false)).toBe('queued')
 await b.stop()
 const restartedRuntimes:TestRuntime[]=[]
 const next=await new Broker({dataDir:dir!,quietGraceMs:5,runtimeFactory:factory(restartedRuntimes)}).start()
 broker=next
 const restartedEvents:any[]=[]
 next.winSubs.set(reopened.windowKey,new Set([event=>restartedEvents.push(event)]))
 const reattached=next.attachCoordinator({pane:reopened.pane,windowKey:reopened.windowKey,provider:'codex',sessionId:'main',connection:crypto.randomUUID()})
 expect(reattached.id).toBe(reopened.id)
 expect(next.store.db.query<{status:string},[string]>('SELECT status FROM wakes WHERE id=?').get('overseer:decision-restart')?.status).toBe('cancelled')
 expect(restartedEvents.filter(event=>event.type==='wake_coordinator')).toEqual([])
 expect(next.store.pendingWakesForCoordinator(reattached.id).some(wake=>wake.id.startsWith('overseer:'))).toBe(false)
})
