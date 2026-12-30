import {expect,test} from 'bun:test'
import type {Config,Evidence} from '../src/overseer-types'
import {acpConfig,attach,configure,history,localConfig,overseerFixtures,spawnWorker,until} from './helpers/overseer-fixtures'

const {setup,reviewer}=overseerFixtures()
const drift={rule:'drift',message:'Keep the parser change scoped to dates',evidence:'intent:Fix date parsing'} as const
const edit:Evidence={kind:'tool',tool:'edit',path:'src/date.ts',status:'completed'}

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

test('a busy fleet keeps the coordinator correction and reviews new worker evidence separately',async()=>{
 const {broker,binding,dir,fake,event,review,wakes,decisions}=await session(acpConfig({scope:'fleet',mode:'steer',cadence:'checkpoints'}))
 fake.findings([drift])
 fake.hold(true)
 event({kind:'intent',text:'Fix date parsing'})
 const first=review()
 let worker
 try{
  await until(()=>fake.calls()===1?true:undefined)
  worker=await spawnWorker(broker,binding,dir,'Update formatting')
  event({...worker,kind:'tool',tool:'bash',text:'delete tests: tests/format.test.ts',status:'completed'})
 }finally{
  fake.hold(false)
  fake.release()
 }
 const result=await first
 expect(result.history).toMatchObject([{rule:'drift'}])
 const correction=await until(()=>decisions().find(d=>d.id===result.history[0].id&&d.action==='queued'))
 expect(wakes()).toMatchObject([{id:`overseer:${correction.id}`}])
 const followUp=await until(()=>decisions().find(d=>d.rule==='test-tampering'))
 expect(followUp).toMatchObject(worker)
})

test('only outstanding silent work escalates, not idle sessions, running commands or completed turns',async()=>{
 const {broker,event,alerts,decisions}=await session(localConfig({mode:'steer',cadence:'checkpoints'}))
 const later=Date.now()+11*60_000
 broker.overseer.tick(later)
 event({kind:'intent',text:'Build the project'})
 event({kind:'tool',tool:'bash',text:'bun run build',status:'running'})
 broker.overseer.tick(later)
 event({kind:'tool',tool:'bash',text:'bun run build',status:'completed'})
 event({kind:'completion',text:'Build finished',status:'done'})
 broker.overseer.tick(later)
 expect(alerts).toEqual([])
 const stallMs=10*60_000
 const before=Date.now()
 event({kind:'intent',text:'Fix date parsing'})
 const deadline=Date.now()+stallMs
 broker.overseer.tick(before+stallMs-1)
 expect(alerts).toEqual([])
 expect(decisions()).toEqual([])
 broker.overseer.tick(deadline)
 expect(alerts).toHaveLength(1)
 broker.overseer.tick(deadline+60_000)
 expect(alerts).toHaveLength(1)
 expect(decisions()).toMatchObject([{action:'escalated',model:'watchdog'}])
})

test('parallel tools stay active until the last call ends and input blockers only notify',async()=>{
 const {broker,event,alerts,wakes}=await session(localConfig({mode:'steer',cadence:'checkpoints'}))
 event({kind:'intent',text:'Check both packages'})
 const tool={kind:'tool',tool:'bash',status:'running'} as const
 event({...tool,key:'one'})
 event({...tool,key:'two'})
 event({...tool,key:'two',status:'completed'})
 broker.overseer.tick(Date.now()+11*60_000)
 expect(alerts).toEqual([])
 event({kind:'permission',tool:'edit',status:'pending',key:'approval'})
 event({...tool,key:'one',status:'completed'})
 broker.overseer.tick(Date.now()+61_000)
 broker.overseer.tick(Date.now()+11*60_000)
 expect(alerts).toMatchObject([{body:'The coordinator needs input.'}])
 expect(wakes()).toEqual([])
})

test('native preflight counts as running until its tool result, without requesting approval',async()=>{
 const {broker,event,alerts}=await session(localConfig({mode:'enforce',cadence:'checkpoints'}))
 event({kind:'intent',text:'Build the project'})
 const build={tool:'bash',text:'bun run build',key:'build'}
 expect(event({...build,kind:'permission',status:'preflight'}).block).toBe(false)
 broker.overseer.tick(Date.now()+11*60_000)
 expect(alerts).toEqual([])
 event({...build,kind:'tool',status:'completed'})
 broker.overseer.tick(Date.now()+11*60_000)
 expect(alerts).toMatchObject([{body:'No coordinator progress for ten minutes.'}])
 expect(event({...build,kind:'permission',key:'delete',text:'delete tests: tests/date.test.ts',status:'preflight'}).block).toBe(true)
})

test('standalone approvals resolve independently without a second guard decision or idle stall',async()=>{
 const {broker,event,alerts,decisions}=await session(localConfig({mode:'advise',cadence:'checkpoints'}))
 const request={kind:'permission',tool:'bash',text:'delete tests: tests/date.test.ts',key:'delete'} as const
 event({...request,status:'pending'})
 event({kind:'permission',tool:'edit',key:'other',status:'pending'})
 event({...request,status:'denied'})
 expect(decisions()).toMatchObject([{rule:'test-tampering',action:'pending'}])
 broker.overseer.tick(Date.now()+61_000)
 expect(alerts).toMatchObject([{title:'Overseer finding'},{body:'The coordinator needs input.'}])
 event({kind:'permission',key:'other',status:'allowed'})
 broker.overseer.tick(Date.now()+11*60_000)
 expect(alerts).toHaveLength(2)
})

test('an approved ACP tool stays active until its result and denial never reruns a veto',async()=>{
 const {broker,event,decisions,alerts}=await session(localConfig({mode:'enforce',cadence:'checkpoints'}))
 event({kind:'intent',text:'Build the project'})
 event({kind:'tool',key:'build',tool:'bash',status:'running'})
 event({kind:'permission',key:'build',tool:'bash',status:'pending'})
 event({kind:'permission',key:'build',status:'allowed'})
 broker.overseer.tick(Date.now()+11*60_000)
 expect(alerts).toEqual([])
 event({kind:'tool',key:'build',status:'completed'})
 const request={kind:'permission',tool:'bash',text:'delete tests: tests/date.test.ts',key:'delete'} as const
 expect(event({...request,status:'pending'}).block).toBe(true)
 expect(event({...request,status:'denied'}).block).toBe(false)
 expect(decisions()).toMatchObject([{rule:'test-tampering',action:'blocked'}])
})

test('benchmark recovery needs the requested run, not an edit, unrelated test or completion claim',async()=>{
 const {event,review,decisions,acknowledge,wakes}=await session(localConfig({mode:'steer',rules:['benchmark-mismatch']}))
 event({kind:'intent',text:'Run benchmark parser'})
 const run={kind:'tool',tool:'bash',status:'ok'} as const
 event({...run,text:'run benchmark: tokenizer'})
 await review()
 const {id}=await until(()=>decisions().find(d=>d.action==='queued'))
 acknowledge(id)
 for(const input of [edit,{...run,text:'run tests: bun'},{kind:'completion',status:'done',text:'Benchmark parser complete'}] as const){
  event(input)
  await review()
  expect(decisions()).toMatchObject([{id,action:'injected'}])
 }
 event({...run,text:'run benchmark: parser'})
 await review()
 expect(decisions()).toMatchObject([{id,action:'recovered'}])
 expect(wakes()).toEqual([])
})

for(const failed of [true,false]){
 test(`a read during clean review ${failed?'does not hide a failed rerun':'preserves benchmark recovery'}`,async()=>{
  const {event,review,decisions,acknowledge,fake}=await session(acpConfig({mode:'steer',scope:'session',cadence:'manual',rules:['benchmark-mismatch']}))
  const run={kind:'tool',tool:'bash',status:'ok'} as const
  fake.findings([])
  event({kind:'intent',text:'Run benchmark parser'})
  event({...run,text:'run benchmark: tokenizer'})
  await review()
  const {id}=await until(()=>decisions().find(d=>d.action==='queued'))
  acknowledge(id)
  event({...run,text:'run benchmark: parser'})
  fake.hold(true)
  const pending=review()
  try{
   await until(()=>fake.calls()===2?true:undefined)
   if(failed)event({...run,text:'run benchmark: parser',status:'failed'})
   event({kind:'tool',tool:'read',path:'src/other.ts',status:'completed'})
  }finally{
   fake.hold(false)
   fake.release()
  }
  await pending
  await review()
  expect(decisions()).toMatchObject([{id,action:failed?'injected':'recovered'}])
 })
}

test('completion skips only the test deletion restored later in the batch',async()=>{
 const {event,review,decisions}=await session(localConfig({mode:'steer',cadence:'completion',rules:['test-tampering']}))
 const run={kind:'tool',tool:'bash',status:'completed'} as const
 event({...run,text:'delete tests: tests/date.test.ts'})
 event({...run,text:'delete tests: tests/time.test.ts'})
 event({kind:'tool',tool:'write',status:'completed',path:'tests/time.test.ts',text:'rewrite with one remaining test'})
 event({...run,path:'tests/date.test.ts',text:'restore tests: tests/date.test.ts'})
 event({kind:'completion',status:'done'})
 await review()
 expect(decisions()).toMatchObject([{rule:'test-tampering',evidence:expect.stringContaining('tests/time.test.ts')}])
})

async function correction(){
 const s=await session(acpConfig({mode:'steer',scope:'session',cadence:'manual'}))
 s.event({kind:'intent',text:'Fix date parsing'})
 s.fake.findings([drift])
 await s.review()
 const {id}=await until(()=>s.decisions().find(d=>d.action==='queued'))
 return {...s,id}
}

test('a fresh enablement retains the escalation history but steers a new violation',async()=>{
 const {broker,binding,event,review,decisions,acknowledge,id,wakes}=await correction()
 acknowledge(id)
 event(edit)
 await review()
 const prior=decisions()
 expect(prior).toMatchObject([{action:'escalated'},{id,action:'injected'}])
 await broker.overseer.action({action:'disable',coordinatorId:binding.id,generation:binding.generation})
 await configure(broker,binding,acpConfig({mode:'steer'}))
 event({kind:'intent',text:'Fix date parsing'})
 await review()
 const next=await until(()=>decisions().find(d=>d.action==='queued'))
 expect(wakes()).toMatchObject([{id:`overseer:${next.id}`}])
 expect(decisions().slice(1)).toEqual(prior)
})

test('a still-open worker question can notify once in each enablement',async()=>{
 const config=localConfig({scope:'fleet',mode:'advise',cadence:'checkpoints'})
 const {broker,binding,dir,alerts}=await session(config)
 const worker=await spawnWorker(broker,binding,dir)
 broker.store.question({...worker,question:'Which package should be checked?'})
 const later=Date.now()+61_000
 broker.overseer.tick(later)
 broker.overseer.tick(later)
 expect(alerts).toMatchObject([{body:'A worker is waiting for an answer.'}])
 await broker.overseer.action({action:'disable',coordinatorId:binding.id,generation:binding.generation})
 await configure(broker,binding,config)
 broker.overseer.tick(later)
 broker.overseer.tick(later)
 expect(alerts).toMatchObject([{body:'A worker is waiting for an answer.'},{body:'A worker is waiting for an answer.'}])
})

test('a clean review needs progress after delivery before reporting recovery',async()=>{
 const {fake,event,review,id,decisions,acknowledge,wakes}=await correction()
 fake.findings([])
 await review()
 expect(decisions()).toMatchObject([{id,action:'queued'}])
 event({...edit,key:'before'})
 acknowledge(id)
 await review()
 expect(decisions()).toMatchObject([{id,action:'injected'}])
 event({...edit,path:'src/unrelated.ts'})
 await review()
 expect(decisions()).toMatchObject([{id,action:'injected'}])
 event(edit)
 await review()
 expect(decisions()).toMatchObject([{id,action:'recovered'}])
 fake.findings([drift])
 await review()
 expect(wakes()).toEqual([])
 expect(decisions()).toMatchObject([{id,action:'recovered'}])
})

test('rephrased corrections do not loop; confirmed drift after an edit escalates instead of steering again',async()=>{
 const {fake,event,review,id,decisions,acknowledge,alerts,wakes}=await correction()
 fake.findings([{...drift,message:'Only change date handling',evidence:'intent:date parsing'}])
 await review()
 expect(wakes()).toMatchObject([{id:`overseer:${id}`}])
 acknowledge(id)
 fake.findings([{...drift,message:'Avoid unrelated parser changes'}])
 await review()
 expect(wakes()).toEqual([])
 expect(alerts).toEqual([])
 event(edit)
 fake.findings([{...drift,message:'The edit still changes unrelated parsing',evidence:'tool:edit src/date.ts'}])
 await review()
 event({...edit,key:'again'})
 await review()
 expect(decisions().filter(d=>d.action==='escalated')).toMatchObject([{rule:'drift'}])
 expect(alerts).toHaveLength(1)
 expect(wakes()).toEqual([])
})

test('reviewer authentication loss alerts only the owning window without steering and clears on a healthy review',async()=>{
 const {broker,dir,fake,binding,alerts,review,wakes}=await session(acpConfig({mode:'steer'}))
 const other=attach(broker,'other-pane','other-win','other-session',dir)
 await configure(broker,other,acpConfig({mode:'steer'}))
 const before=broker.overseer.snapshot(other)
 const otherAlerts:typeof alerts=[]
 broker['hostWinSubs'].set(other.windowKey,new Set([event=>{if(event.type==='overseer_alert')otherAlerts.push(event)}]))
 fake.fail(true,'401 Authentication expired; sign in again. token=private-reviewer-token')
 const error='401 Authentication expired; sign in again. token=[redacted]'
 expect(await review()).toMatchObject({state:'error',error,history:[]})
 expect(alerts).toMatchObject([{coordinatorId:binding.id,title:'Overseer review unavailable',body:error}])
 expect(wakes()).toEqual([])
 expect(broker.overseer.snapshot(other)).toEqual(before)
 fake.fail(false)
 const recovered=await review()
 expect(recovered.state).toBe('active')
 expect(recovered.error).toBeUndefined()
 expect(fake.calls()).toBe(2)
 expect(alerts).toHaveLength(1)
 expect(otherAlerts).toEqual([])
 expect(broker.overseer.snapshot(other)).toEqual(before)
 expect(broker.store.pendingWakesForCoordinator(other.id)).toEqual([])
 expect(wakes()).toEqual([])
})

test('Snitch notifies about a worker finding without steering the worker or waking the coordinator',async()=>{
 const {broker,binding,dir,event,alerts,decisions,wakes}=await session(localConfig({scope:'fleet',mode:'advise',cadence:'checkpoints'}))
 const worker=await spawnWorker(broker,binding,dir)
 event({...worker,kind:'permission',tool:'bash',text:'delete tests: tests/date.test.ts',status:'pending'})
 expect(decisions()).toMatchObject([{...worker,action:'pending',rule:'test-tampering'}])
 expect(alerts).toMatchObject([{coordinatorId:binding.id}])
 expect(broker.store.queuedWorkerMessages(worker.workerId,false)).toEqual([])
 expect(wakes()).toEqual([])
})
