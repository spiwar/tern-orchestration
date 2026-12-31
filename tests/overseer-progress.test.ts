import {expect,test,vi} from 'bun:test'
import type {Config,Evidence} from '../src/overseer-types'
import {acpConfig,attach,configure,history,overseerFixtures,spawnWorker,until} from './helpers/overseer-fixtures'

const {setup,reviewer}=overseerFixtures()
const drift={rule:'drift',message:'Keep the parser change scoped to dates',evidence:'intent:Fix date parsing'}

async function flush(rounds=25){
 for(let index=0;index<rounds;index++)await Promise.resolve()
}

async function session(config:Config){
 const {broker,dir}=await setup()
 const binding=attach(broker,'pane','win','sess',dir)
 const alerts:{coordinatorId:string;title:string;body:string}[]=[]
 broker['hostWinSubs'].set(binding.windowKey,new Set([event=>{if(event.type==='overseer_alert')alerts.push(event)}]))
 const fake=reviewer(broker)
 await configure(broker,binding,config)
 const event=(input:Evidence)=>broker.overseer.event(binding,input)
 const review=()=>broker.overseer.action({action:'review',coordinatorId:binding.id,generation:binding.generation})
 const decisions=()=>history(broker,binding.id)
 const wakes=()=>broker.store.pendingWakesForCoordinator(binding.id).filter(wake=>wake.id.startsWith('overseer:'))
 function acknowledge(id:string){
  expect(broker.windowEvent({kind:'wake_delivered',windowKey:binding.windowKey,ev:{wake_ids:[`overseer:${id}`],pane:binding.pane,coordinatorId:binding.id,generation:binding.generation}},binding)).toBe(true)
 }
 return {broker,dir,binding,alerts,fake,event,review,decisions,wakes,acknowledge}
}

test('steer delivers a correction once and escalates only when the reviewer confirms it persists',async()=>{
 const {alerts,fake,event,review,decisions,wakes,acknowledge}=await session(acpConfig({mode:'steer',cadence:'manual'}))
 event({kind:'intent',text:'Fix date parsing'})
 fake.findings([drift])
 await review()
 const queued=await until(()=>decisions().find(d=>d.rule==='drift'&&d.action==='queued'))
 expect(wakes()).toMatchObject([{id:`overseer:${queued.id}`}])
 acknowledge(queued.id)
 await until(()=>decisions().find(d=>d.id===queued.id&&d.action==='injected'))
 fake.findings([drift])
 await review()
 const escalated=await until(()=>decisions().find(d=>d.rule==='drift'&&d.action==='escalated'))
 expect(escalated.message).toContain('Still unresolved after correction')
 expect(alerts).toMatchObject([{title:'Overseer needs your attention'}])
 expect(wakes()).toEqual([])
 fake.findings([drift])
 await review()
 expect(decisions().filter(d=>d.rule==='drift')).toHaveLength(2)
 expect(alerts).toHaveLength(1)
 expect(wakes()).toEqual([])
})

test('marks recovery only on explicit reviewer confirmation for injected decisions',async()=>{
 const {broker,binding,alerts,fake,event,review,decisions,wakes,acknowledge}=await session(acpConfig({mode:'advise',cadence:'manual'}))
 event({kind:'intent',text:'Fix date parsing'})
 fake.findings([drift])
 await review()
 const pending=await until(()=>decisions().find(d=>d.action==='pending'))
 expect(alerts).toMatchObject([{title:'Overseer finding'}])
 fake.findings([])
 fake.resolved([pending.id])
 await review()
 expect(decisions().find(d=>d.id===pending.id)?.action).toBe('pending')
 fake.resolved(undefined)
 await broker.overseer.action({action:'send',coordinatorId:binding.id,generation:binding.generation,id:pending.id,text:'Keep the parser change scoped to dates'})
 await until(()=>decisions().find(d=>d.id===pending.id&&d.action==='queued'))
 acknowledge(pending.id)
 await until(()=>decisions().find(d=>d.id===pending.id&&d.action==='injected'))
 fake.resolved([pending.id])
 await review()
 expect(decisions().find(d=>d.id===pending.id)?.action).toBe('recovered')
 expect(wakes()).toEqual([])
})

test('dedups pending and dismissed findings by stable slug and target without repeat spam',async()=>{
 const {broker,binding,alerts,fake,event,review,decisions}=await session(acpConfig({mode:'advise',cadence:'manual'}))
 event({kind:'intent',text:'Fix date parsing'})
 fake.findings([drift])
 await review()
 const pending=await until(()=>decisions().find(d=>d.action==='pending'))
 await review()
 expect(decisions()).toHaveLength(1)
 expect(alerts).toHaveLength(1)
 await broker.overseer.action({action:'dismiss',coordinatorId:binding.id,generation:binding.generation,id:pending.id})
 expect(decisions().find(d=>d.id===pending.id)?.action).toBe('dismissed')
 await review()
 expect(decisions()).toHaveLength(1)
 expect(alerts).toHaveLength(1)
})

test('fleet scope delivers worker findings to the worker dispatch separately from coordinator corrections',async()=>{
 const {broker,binding,dir,alerts,fake,event,review,decisions,wakes,acknowledge}=await session(acpConfig({scope:'fleet',mode:'steer',cadence:'manual'}))
 event({kind:'intent',text:'Fix date parsing'})
 fake.findings([drift])
 await review()
 const coordinator=await until(()=>decisions().find(d=>d.rule==='drift'&&d.action==='queued'))
 acknowledge(coordinator.id)
 await until(()=>decisions().find(d=>d.id===coordinator.id&&d.action==='injected'))
 const worker=await spawnWorker(broker,binding,dir,'Update formatting')
 event({...worker,kind:'tool',tool:'bash',text:'delete tests: tests/format.test.ts',status:'completed'})
 const targeted={rule:'test-deletion',message:'Removed a test file',evidence:'tool:delete tests: tests/format.test.ts',workerId:worker.workerId,dispatchId:worker.dispatchId}
 fake.findings([targeted])
 await review()
 const followUp=await until(()=>decisions().find(d=>d.rule==='test-deletion'))
 expect(followUp).toMatchObject({workerId:worker.workerId,dispatchId:worker.dispatchId})
 expect(wakes()).toEqual([])
 expect(alerts).toEqual([])
})

test('reviewer failure sets an error without fallback findings and a healthy review clears it',async()=>{
 const {broker,binding,alerts,fake,event,review,decisions,wakes}=await session(acpConfig({mode:'steer',cadence:'manual'}))
 event({kind:'intent',text:'Fix date parsing'})
 fake.fail(true,'401 Authentication expired')
 const failed=await review()
 expect(failed.state).toBe('error')
 expect(failed.error).toContain('401 Authentication expired')
 expect(decisions()).toEqual([])
 expect(alerts).toMatchObject([{coordinatorId:binding.id,title:'Overseer review unavailable'}])
 expect(wakes()).toEqual([])
 fake.fail(false)
 fake.findings([])
 const recovered=await review()
 expect(recovered.state).toBe('active')
 expect(recovered.error).toBeUndefined()
 expect(alerts).toHaveLength(1)
 expect(decisions()).toEqual([])
})

test('completion cadence batches completion and interruption reviews on a fixed five second window',async()=>{
 const {fake,event}=await session(acpConfig({mode:'observe',cadence:'completion'}))
 vi.useFakeTimers()
 try{
  event({kind:'intent',text:'Fix date parsing'})
  event({kind:'completion',status:'done'})
  await flush()
  expect(fake.calls()).toBe(0)
  vi.advanceTimersByTime(4999)
  await flush()
  expect(fake.calls()).toBe(0)
  vi.advanceTimersByTime(1)
  await flush()
  expect(fake.calls()).toBe(1)
  event({kind:'completion',status:'done'})
  event({kind:'interrupted',status:'interrupted'})
  vi.advanceTimersByTime(5000)
  await flush()
  expect(fake.calls()).toBe(2)
 }finally{vi.useRealTimers()}
})

test('checkpoint cadence reviews long runs every two minutes only with new activity and never polls idle',async()=>{
 const {fake,event}=await session(acpConfig({mode:'observe',cadence:'checkpoints'}))
 vi.useFakeTimers()
 try{
  event({kind:'intent',text:'Build the project'})
  event({kind:'tool',tool:'bash',text:'bun run build',status:'completed'})
  await flush()
  expect(fake.calls()).toBe(0)
  vi.advanceTimersByTime(119_999)
  await flush()
  expect(fake.calls()).toBe(0)
  vi.advanceTimersByTime(1)
  await flush()
  expect(fake.calls()).toBe(1)
  vi.advanceTimersByTime(120_000)
  await flush()
  expect(fake.calls()).toBe(1)
  event({kind:'tool',tool:'bash',text:'bun run test',status:'completed'})
  vi.advanceTimersByTime(120_000)
  await flush()
  expect(fake.calls()).toBe(2)
 }finally{vi.useRealTimers()}
})

test('manual cadence never reviews automatically',async()=>{
 const {fake,event}=await session(acpConfig({mode:'observe',cadence:'manual'}))
 vi.useFakeTimers()
 try{
  event({kind:'intent',text:'Fix date parsing'})
  event({kind:'completion',status:'done'})
  event({kind:'tool',tool:'bash',text:'bun run build',status:'completed'})
  vi.advanceTimersByTime(600_000)
  await flush()
  expect(fake.calls()).toBe(0)
 }finally{vi.useRealTimers()}
})
