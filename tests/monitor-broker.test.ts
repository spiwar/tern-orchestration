import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker,type RuntimeLike} from '../src/broker'
import type {RuntimeHooks,RuntimeStartOptions} from '../src/acp-runtime'
import {MonitorStore} from '../src/monitor-store'
import type {Action,Evidence,Mode,Snapshot} from '../src/monitor-types'
import type {CoordinatorBinding,DispatchRecord,WorkerRecord} from '../src/types'

class ManualRuntime implements RuntimeLike{
 worker:WorkerRecord
 hooks:RuntimeHooks
 opts:RuntimeStartOptions
 dispatch?:DispatchRecord
 starts=0
 stops=0
 cancels=0
 constructor(w:WorkerRecord,h:RuntimeHooks,o:RuntimeStartOptions){this.worker=w;this.hooks=h;this.opts=o}
 async start(d:DispatchRecord){this.starts++;this.dispatch=d}
 async stop(){this.stops++}
 async cancel(){this.cancels++}
}

class FakeMonitor{
 events:{binding:CoordinatorBinding;event:Evidence}[]=[]
 actions:Action[]=[]
 snapshots=0
 closed=0
 statusResult:{enabled:boolean;mode?:Mode}={enabled:true,mode:'advise'}
 constructor(private broker:Broker){}
 sessions(offset=0){
  return [{coordinatorId:'host-session',generation:1,pane:'host',provider:'codex',workers:[],state:'idle',coverage:'native',usage:{calls:0,tokens:0,cost:null,latencyMs:0},history:[],offset}]
 }
 snapshot(binding:CoordinatorBinding,offset=0):Snapshot{
  this.snapshots++
  return{coordinatorId:binding.id,generation:binding.generation,pane:binding.pane,provider:binding.provider,workers:[],state:'idle',coverage:'native',usage:{calls:0,tokens:0,cost:null,latencyMs:0},history:[],...(offset?{error:`offset:${offset}`}:{})}
 }
 status(){return this.statusResult}
 event(binding:CoordinatorBinding,event:Evidence){
  this.events.push({binding,event})
  return event.tool==='blocked'?{block:true,reason:'blocked by policy',enabled:true,mode:'enforce' as Mode}:{block:false,enabled:true,mode:'advise' as Mode}
 }
 async action(a:Action){
  this.actions.push(a)
  const snapshot=this.snapshot(this.broker.coordinators.byId(a.coordinatorId)!,0)
  if(a.action==='send')snapshot.delivery='queued'
  return snapshot
 }
 close(){this.closed++}
}

const dirs:string[]=[]
const brokers:Broker[]=[]
const tick=async()=>{
 const {promise,resolve}=Promise.withResolvers<void>()
 setImmediate(resolve)
 await promise
}
async function until<T>(read:()=>T|undefined){
 for(const deadline=Date.now()+4000;Date.now()<deadline;await tick()){
  const value=read()
  if(value!=null)return value
 }
 throw new Error('Timed out waiting for broker state')
}
function tmpDir(){
 const dir=mkdtempSync(join(tmpdir(),'orch-monitor-br-'))
 dirs.push(dir)
 return dir
}
afterEach(async()=>{
 for(const broker of brokers.splice(0).reverse())await broker.stop().catch(()=>{})
 for(const dir of dirs.splice(0).reverse())rmSync(dir,{recursive:true,force:true})
})

async function setup(injectFake=true){
 const dir=tmpDir()
 const runtimes:ManualRuntime[]=[]
 const broker=new Broker({dataDir:join(dir,'data'),quietGraceMs:5,runtimeFactory:(w,h,o)=>{
  const runtime=new ManualRuntime(w,h,o)
  runtimes.push(runtime)
  return runtime
 }})
 brokers.push(broker)
 await broker.start()
 const fake=new FakeMonitor(broker)
 if(injectFake){
  type MonitorInternals={monitorHandle?:FakeMonitor}
  const internals:MonitorInternals=broker as unknown as MonitorInternals
  internals.monitorHandle=fake
 }
 const owner=broker.attachCoordinator({pane:'owner',sessionId:'chat',windowKey:'win',connection:'owner-connection',provider:'codex',cwd:dir})
 const viewer=broker.attachCoordinator({pane:'viewer',sessionId:'chat',windowKey:'win',connection:'viewer-connection',provider:'codex',cwd:dir})
 const peer=broker.attachCoordinator({pane:'peer',sessionId:'other',windowKey:'win',connection:'peer-connection',provider:'claude',cwd:dir})
 return{dir,broker,fake,owner,viewer,peer,runtimes}
}

type CallOptions={method?:string;token?:string;binding?:CoordinatorBinding;headers?:Record<string,string>;body?:unknown}
function headersFor(binding:CoordinatorBinding,extra:Record<string,string>={}){
 return{'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation),...extra}
}
async function call(broker:Broker,path:string,opts:CallOptions={}){
 const headers:Record<string,string>={}
 if(opts.token)headers.authorization='Bearer '+opts.token
 if(opts.binding)Object.assign(headers,headersFor(opts.binding))
 Object.assign(headers,opts.headers??{})
 return broker.fetch(new Request(broker.url+path,{method:opts.method??'GET',headers,body:opts.body===undefined?undefined:JSON.stringify(opts.body)}))
}

test('monitor routes enforce host, coordinator, viewer and worker scopes',async()=>{
 const {broker,fake,owner,viewer,peer,runtimes}=await setup()
 const worker=await broker.delegate({task:'Inspect',cwd:owner.cwd},owner)
 const runtime=await until(()=>runtimes.find(r=>r.worker.id===worker.worker_id))
 const workerToken=runtime.opts.dispatchToken!

 expect((await call(broker,'/api/monitor')).status).toBe(401)
 expect((await call(broker,'/api/monitor',{token:broker.hostToken})).status).toBe(200)
 expect((await call(broker,'/api/monitor?offset=2',{token:broker.hostToken})).status).toBe(200)
 expect((await call(broker,'/api/monitor?offset=-1',{token:broker.hostToken})).status).toBe(400)
 expect((await call(broker,'/api/monitor',{token:broker.token})).status).toBe(403)
 expect((await call(broker,'/api/monitor',{token:workerToken})).status).toBe(403)
 expect((await call(broker,'/api/monitor/current',{token:broker.token})).status).toBe(400)
 expect((await call(broker,'/api/monitor/current',{token:broker.hostToken,binding:owner})).status).toBe(403)
 expect((await call(broker,'/api/monitor/current',{token:workerToken,binding:owner})).status).toBe(403)
 expect((await call(broker,'/api/monitor/current',{token:broker.token,binding:owner})).status).toBe(200)
 expect((await call(broker,'/api/monitor/current?offset=1',{token:broker.token,binding:owner})).status).toBe(200)
 expect((await call(broker,'/api/monitor/current',{token:broker.token,binding:viewer})).status).toBe(200)
 expect((await call(broker,'/api/monitor/current',{token:broker.token,binding:owner,headers:{'x-tern-generation':'abc'}})).status).toBe(400)
 expect((await call(broker,'/api/monitor/current',{token:broker.token,binding:owner,headers:{'x-tern-generation':String(owner.generation+1)}})).status).toBe(409)
 expect((await call(broker,'/api/monitor/current',{token:broker.token,binding:owner,headers:{'x-tern-connection':'wrong'}})).status).toBe(409)
 expect((await call(broker,'/api/monitor/current',{token:broker.token,binding:owner,headers:{'x-tern-pane':peer.pane}})).status).toBe(409)
 expect((await call(broker,'/api/monitor/status',{token:broker.token,binding:owner})).status).toBe(200)
 expect((await call(broker,'/api/monitor/status',{token:broker.hostToken,binding:owner})).status).toBe(403)
 expect((await call(broker,'/api/monitor/status',{token:broker.token,binding:viewer})).status).toBe(200)

 expect((await call(broker,'/api/monitor',{method:'POST',token:broker.token,binding:owner,body:{action:'pause',coordinatorId:owner.id,generation:owner.generation}})).status).toBe(403)
 expect((await call(broker,'/api/monitor',{method:'POST',token:broker.hostToken,body:{action:'nope',coordinatorId:owner.id,generation:owner.generation}})).status).toBe(400)
 expect((await call(broker,'/api/monitor',{method:'POST',token:broker.hostToken,body:{action:'pause',coordinatorId:owner.id,generation:owner.generation}})).status).toBe(200)
 expect(fake.actions.at(-1)).toEqual({action:'pause',coordinatorId:owner.id,generation:owner.generation})

 expect((await call(broker,'/api/monitor/action',{method:'POST',token:broker.hostToken,binding:owner,body:{action:'pause',coordinatorId:owner.id,generation:owner.generation}})).status).toBe(403)
 expect((await call(broker,'/api/monitor/action',{method:'POST',token:broker.token,binding:viewer,body:{action:'pause',coordinatorId:owner.id,generation:owner.generation}})).status).toBe(403)
 expect((await call(broker,'/api/monitor/action',{method:'POST',token:broker.token,binding:owner,body:{action:'configure',coordinatorId:owner.id,generation:owner.generation}})).status).toBe(403)
 expect((await call(broker,'/api/monitor/action',{method:'POST',token:broker.token,binding:owner,body:{action:'disable',coordinatorId:owner.id,generation:owner.generation}})).status).toBe(403)
 expect((await call(broker,'/api/monitor/action',{method:'POST',token:broker.token,binding:owner,body:{action:'pause',coordinatorId:peer.id,generation:owner.generation}})).status).toBe(403)
 expect((await call(broker,'/api/monitor/action',{method:'POST',token:broker.token,binding:owner,body:{action:'pause',coordinatorId:owner.id,generation:owner.generation+1}})).status).toBe(409)
 expect((await call(broker,'/api/monitor/action',{method:'POST',token:broker.token,binding:owner,body:{action:'pause'}})).status).toBe(200)
 expect(fake.actions.at(-1)).toEqual({action:'pause',coordinatorId:owner.id,generation:owner.generation})
 for(const action of ['pause','resume','review','dismiss','send'] as const){
  expect((await call(broker,'/api/monitor/action',{method:'POST',token:broker.token,binding:owner,body:{action,coordinatorId:owner.id,generation:owner.generation,text:action==='send'?'hello':undefined}})).status).toBe(200)
 }
 const sent=await call(broker,'/api/monitor/action',{method:'POST',token:broker.token,binding:owner,body:{action:'send',coordinatorId:owner.id,generation:owner.generation,text:'hello'}})
 expect(sent.status).toBe(200)
 expect(await sent.json()).toMatchObject({delivery:'queued'})
 for(const action of ['override','interrupt'] as const){
  expect((await call(broker,'/api/monitor/action',{method:'POST',token:broker.token,binding:owner,body:{action,coordinatorId:owner.id,generation:owner.generation,id:'decision',text:'apply'}})).status).toBe(400)
  expect((await call(broker,'/api/monitor/action',{method:'POST',token:broker.token,binding:owner,body:{action,coordinatorId:owner.id,generation:owner.generation,id:'decision',text:'apply',confirmed:true}})).status).toBe(200)
 }

 expect((await call(broker,'/api/monitor/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',text:'Build feature'}})).status).toBe(200)
 expect((await call(broker,'/api/monitor/event',{method:'POST',token:broker.token,binding:viewer,body:{kind:'intent',text:'Build feature'}})).status).toBe(403)
 expect((await call(broker,'/api/monitor/event',{method:'POST',token:broker.hostToken,binding:owner,body:{kind:'intent',text:'Build feature'}})).status).toBe(403)
 expect((await call(broker,'/api/monitor/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',text:'Build feature',sessionId:'other'}})).status).toBe(403)
 expect((await call(broker,'/api/monitor/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',text:'Build feature',sessionId:'chat'}})).status).toBe(200)
 expect((await call(broker,'/api/monitor/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',workerId:'w_missing'}})).status).toBe(403)
 expect((await call(broker,'/api/monitor/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',dispatchId:'d_missing'}})).status).toBe(403)
 const peerWorker=await broker.delegate({task:'Peer work',cwd:peer.cwd},peer)
 expect((await call(broker,'/api/monitor/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',workerId:peerWorker.worker_id}})).status).toBe(403)
 expect((await call(broker,'/api/monitor/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',dispatchId:peerWorker.dispatch_id}})).status).toBe(403)
 expect((await call(broker,'/api/monitor/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',workerId:worker.worker_id,dispatchId:peerWorker.dispatch_id}})).status).toBe(403)
 expect((await call(broker,'/api/monitor/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',workerId:worker.worker_id,dispatchId:worker.dispatch_id}})).status).toBe(200)
 expect(fake.events.at(-1)?.event.workerId).toBe(worker.worker_id)
 expect(fake.events.at(-1)?.event.dispatchId).toBe(worker.dispatch_id)
 expect((await call(broker,'/api/monitor/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'nope'}})).status).toBe(400)
 expect((await call(broker,'/api/monitor/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'tool',tool:'blocked'}})).status).toBe(200)
 expect(await (await call(broker,'/api/monitor/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'tool',tool:'blocked'}})).json()).toEqual({block:true,reason:'blocked by policy',enabled:true,mode:'enforce'})

 await broker.stopWorker(worker.worker_id)
 expect((await call(broker,'/api/monitor/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',text:'still active'}})).status).toBe(200)
})

test('worker monitor route uses active dispatch token and canonical permission identity',async()=>{
 const {broker,fake,owner,runtimes}=await setup()
 const receipt=await broker.delegate({task:'Inspect',cwd:owner.cwd},owner)
 const runtime=await until(()=>runtimes.find(r=>r.worker.id===receipt.worker_id))
 const token=runtime.opts.dispatchToken!
 const other=await broker.delegate({task:'Other',cwd:owner.cwd},owner)
 const otherRuntime=await until(()=>runtimes.find(r=>r.worker.id===other.worker_id))
 const otherToken=otherRuntime.opts.dispatchToken!

 expect((await call(broker,'/api/worker/monitor',{method:'POST',token:broker.hostToken,body:{kind:'permission'}})).status).toBe(403)
 expect((await call(broker,'/api/worker/monitor',{method:'POST',token:broker.token,body:{kind:'permission'}})).status).toBe(403)
 expect((await call(broker,'/api/worker/monitor',{method:'POST',token:'bogus',body:{kind:'permission'}})).status).toBe(401)
 expect((await call(broker,'/api/worker/monitor',{method:'POST',token,body:{kind:'tool',tool:'bash'}})).status).toBe(400)
 expect((await call(broker,'/api/worker/monitor',{method:'POST',token,body:{kind:'permission',worker_id:other.worker_id}})).status).toBe(403)
 expect((await call(broker,'/api/worker/monitor',{method:'POST',token,body:{kind:'permission',dispatch_id:other.dispatch_id}})).status).toBe(403)
 expect((await call(broker,'/api/worker/monitor',{method:'POST',token,body:['permission']})).status).toBe(400)

 const response=await call(broker,'/api/worker/monitor',{method:'POST',token,body:{kind:'permission',tool:'bash',text:'npm test',workerId:'spoofed',dispatchId:'spoofed',output:'raw secret output'}})
 expect(response.status).toBe(200)
 expect(await response.json()).toEqual({block:false})
 const recorded=fake.events.at(-1)!
 expect(recorded.binding.id).toBe(owner.id)
 expect(recorded.event).toMatchObject({kind:'permission',tool:'bash',workerId:receipt.worker_id,dispatchId:receipt.dispatch_id})
 expect(recorded.event).not.toHaveProperty('output')
 expect(recorded.event.workerId).toBe(receipt.worker_id)

 const blocked=await call(broker,'/api/worker/monitor',{method:'POST',token,body:{kind:'permission',tool:'blocked',text:'rm -rf tests'}})
 expect(blocked.status).toBe(200)
 expect(await blocked.json()).toEqual({block:true,reason:'blocked by policy'})

 runtime.hooks.promptDone(runtime.worker,runtime.dispatch!,'Done summary')
 await until(()=>fake.events.some(item=>item.event.workerId===receipt.worker_id&&item.event.kind==='completion')?true:undefined)
 expect((await call(broker,'/api/worker/monitor',{method:'POST',token,body:{kind:'permission'}})).status).toBe(403)
 expect((await call(broker,'/api/worker/monitor',{method:'POST',token:otherToken,body:{kind:'permission'}})).status).toBe(200)
})

test('broker records worker assignment completion failure interruption and ignores monitor dispatches',async()=>{
 const {broker,fake,owner,runtimes}=await setup()
 const first=await broker.delegate({task:'Build the parser',cwd:owner.cwd},owner)
 const firstRuntime=await until(()=>runtimes.find(r=>r.worker.id===first.worker_id))
 expect(fake.events.filter(item=>item.event.workerId===first.worker_id&&item.event.kind==='assignment')).toMatchObject([{event:{status:'running',text:'Build the parser',dispatchId:first.dispatch_id}}])
 fake.statusResult={enabled:true,mode:'enforce'}
 expect(broker.monitorEnforcing(first.worker_id)).toBe(true)
 fake.statusResult={enabled:true,mode:'advise'}
 expect(broker.monitorEnforcing(first.worker_id)).toBe(false)
 fake.statusResult={enabled:false,mode:'enforce'}
 expect(broker.monitorEnforcing(first.worker_id)).toBe(false)
 fake.statusResult={enabled:true,mode:'enforce'}
 expect(broker.monitorEnforcing('w_missing')).toBe(false)

 firstRuntime.hooks.promptDone(firstRuntime.worker,firstRuntime.dispatch!,'Parser implemented and tested')
 await until(()=>fake.events.some(item=>item.event.workerId===first.worker_id&&item.event.kind==='completion')?true:undefined)
 expect(broker.monitorEnforcing(first.worker_id)).toBe(false)
 expect(fake.events.at(-1)).toMatchObject({binding:{id:owner.id},event:{kind:'completion',status:'done',text:'Parser implemented and tested',workerId:first.worker_id,dispatchId:first.dispatch_id}})

 const second=await broker.delegate({task:'Fix failing build',cwd:owner.cwd},owner)
 const secondRuntime=await until(()=>runtimes.find(r=>r.worker.id===second.worker_id))
 secondRuntime.hooks.error(secondRuntime.worker,secondRuntime.dispatch!,'compiler exploded')
 expect(fake.events.at(-1)).toMatchObject({event:{kind:'completion',status:'failed',text:'compiler exploded',workerId:second.worker_id,dispatchId:second.dispatch_id}})

 const third=await broker.delegate({task:'Long task',cwd:owner.cwd},owner)
 await until(()=>runtimes.find(r=>r.worker.id===third.worker_id))
 await broker.stopWorker(third.worker_id)
 expect(fake.events.at(-1)).toMatchObject({event:{kind:'interrupted',status:'stopped',workerId:third.worker_id,dispatchId:third.dispatch_id}})

 const before=fake.events.length
 const hidden=await broker.delegate({task:'[Monitor] Review the work',cwd:owner.cwd},owner)
 await until(()=>runtimes.find(r=>r.worker.id===hidden.worker_id))
 expect(fake.events.length).toBe(before)
 expect(broker.monitorEnforcing(hidden.worker_id)).toBe(true)
 expect(broker.monitorEvent(hidden.worker_id,hidden.dispatch_id,{kind:'permission',tool:'blocked',text:'rm tests/a.test.ts',key:'hidden-permission'})).toEqual({block:true,reason:'blocked by policy'})
 expect(broker.monitorEvent(hidden.worker_id,hidden.dispatch_id,{kind:'tool',tool:'blocked',text:'rm tests/a.test.ts',key:'hidden-tool'})).toEqual({block:true,reason:'blocked by policy'})
 await broker.stopWorker(hidden.worker_id)
 expect(fake.events.at(-1)).toMatchObject({event:{kind:'interrupted',workerId:hidden.worker_id,dispatchId:hidden.dispatch_id}})
 expect(fake.events.some(item=>item.event.kind==='assignment'&&item.event.workerId===hidden.worker_id)).toBe(false)

 const mixed=await broker.delegate({task:'Mixed base',cwd:owner.cwd},owner)
 const mixedRuntime=await until(()=>runtimes.find(r=>r.worker.id===mixed.worker_id))
 await broker.sendToWorker(mixed.worker_id,'User follow-up','queue',owner)
 broker.store.enqueueWorkerMessage(mixed.worker_id,'[Monitor] Verify tests')
 mixedRuntime.hooks.promptDone(mixedRuntime.worker,mixedRuntime.dispatch!,'Mixed done')
 const mixedFollowUp=await until(()=>{
  const dispatch=broker.store.activeDispatchFor(mixed.worker_id)
  return dispatch&&dispatch.id!==mixed.dispatch_id?dispatch:undefined
 })
 const mixedAssignment=fake.events.find(item=>item.event.workerId===mixed.worker_id&&item.event.kind==='assignment'&&item.event.dispatchId===mixedFollowUp.id)
 expect(mixedAssignment?.event.text).toContain('User follow-up')
 expect(mixedAssignment?.event.text).not.toContain('[Monitor]')
 expect(broker.monitorEnforcing(mixed.worker_id)).toBe(true)
 expect(broker.monitorEvent(mixed.worker_id,mixedFollowUp.id,{kind:'permission',tool:'blocked',text:'rm tests/a.test.ts',key:'mixed-permission'})).toEqual({block:true,reason:'blocked by policy'})
 await broker.stopWorker(mixed.worker_id)
 expect(fake.events.some(item=>item.event.workerId===hidden.worker_id&&item.event.kind==='assignment')).toBe(false)

 await broker.sendToWorker(first.worker_id,'Follow-up instructions','queue',owner)
 const followUp=await until(()=>fake.events.find(item=>item.event.workerId===first.worker_id&&item.event.kind==='assignment'&&item.event.text==='Follow-up instructions'))
 expect(followUp.event.dispatchId).not.toBe(first.dispatch_id)
 expect(followUp.event.status).toBe('running')
})

test('assignment evidence filters structured monitor messages without parsing numbered paragraphs',async()=>{
 const {broker,fake,owner,runtimes}=await setup()
 const first=await broker.delegate({task:'Initial',cwd:owner.cwd},owner)
 const runtime=await until(()=>runtimes.find(r=>r.worker.id===first.worker_id))
 const store=new MonitorStore(broker.store.db)
 store.save({coordinatorId:owner.id,config:{scope:'fleet',mode:'steer',cadence:'manual',backend:'local',model:'rules'},paused:false,epoch:'epoch-1',usage:{calls:0,tokens:0,cost:null,latencyMs:0},revision:0,generation:owner.generation,project:'test'})
 const d={rule:'drift' as const,message:'Check',evidence:'evidence',id:'decision-paragraph',coordinatorId:owner.id,generation:owner.generation,revision:1,at:Date.now(),model:'rules',action:'queued',usage:{calls:1,tokens:0,cost:null,latencyMs:0},workerId:first.worker_id,dispatchId:first.dispatch_id}
 store.add(d)
 const message=broker.store.enqueueWorkerMessage(first.worker_id,'[Monitor] Review:\n\n1. check alpha\n\n2. check beta')
 broker.store.recordMonitorDelivery(message.id,first.worker_id,{decisionId:d.id,coordinatorId:owner.id,generation:owner.generation,epoch:'epoch-1',dispatchId:first.dispatch_id,brokerEpoch:broker.epoch})
 await broker.sendToWorker(first.worker_id,'User follow-up','queue',owner)
 runtime.hooks.promptDone(runtime.worker,runtime.dispatch!,'Done')
 const next=await until(()=>{const dispatch=broker.store.activeDispatchFor(first.worker_id);return dispatch&&dispatch.id!==first.dispatch_id?dispatch:undefined})
 const assignment=fake.events.find(item=>item.event.workerId===first.worker_id&&item.event.kind==='assignment'&&item.event.dispatchId===next.id)
 expect(assignment?.event.text).toBe('User follow-up')
 expect(store.decision(d.id)?.action).toBe('injected')
})

test('filtered assignment persists per dispatch across restart and is reused by retry',async()=>{
 const {dir,broker,owner,runtimes}=await setup()
 const assignmentOf=(broker:Broker,dispatchId:string)=>broker.store.db.query<{assignment:string|null},[string]>('SELECT assignment FROM dispatches WHERE id=?').get(dispatchId)?.assignment
 const finish=async(workerId:string,dispatchId:string)=>{
  const runtime=await until(()=>runtimes.find(r=>r.worker.id===workerId))
  await until(()=>runtime.dispatch?.id===dispatchId?true:undefined)
  runtime.hooks.promptDone(runtime.worker,runtime.dispatch!,'Done')
  await until(()=>broker.store.worker(workerId)?.status==='done'?true:undefined)
 }

 const mixed=await broker.delegate({task:'Mixed base',cwd:owner.cwd},owner)
 expect(assignmentOf(broker,mixed.dispatch_id)).toBeNull()
 const mixedRuntime=await until(()=>runtimes.find(r=>r.worker.id===mixed.worker_id))
 await broker.sendToWorker(mixed.worker_id,'User follow-up','queue',owner)
 broker.store.enqueueWorkerMessage(mixed.worker_id,'[Monitor] Verify tests')
 mixedRuntime.hooks.promptDone(mixedRuntime.worker,mixedRuntime.dispatch!,'Mixed done')
 const mixedFollowUp=await until(()=>{const d=broker.store.activeDispatchFor(mixed.worker_id);return d&&d.id!==mixed.dispatch_id?d:undefined})
 expect(mixedFollowUp.task).toContain('[Monitor] Verify tests')
 expect(assignmentOf(broker,mixedFollowUp.id)).toBe('User follow-up')
 await finish(mixed.worker_id,mixedFollowUp.id)

 const monitor=await broker.delegate({task:'Monitor base',cwd:owner.cwd},owner)
 const monitorRuntime=await until(()=>runtimes.find(r=>r.worker.id===monitor.worker_id))
 await broker.sendToWorker(monitor.worker_id,'[Monitor] Hidden follow-up','queue',owner)
 monitorRuntime.hooks.promptDone(monitorRuntime.worker,monitorRuntime.dispatch!,'Base done')
 const monitorFollowUp=await until(()=>{const d=broker.store.activeDispatchFor(monitor.worker_id);return d&&d.id!==monitor.dispatch_id?d:undefined})
 expect(monitorFollowUp.task).toBe('[Monitor] Hidden follow-up')
 expect(assignmentOf(broker,monitorFollowUp.id)).toBe('')
 await finish(monitor.worker_id,monitorFollowUp.id)

 const plain=await broker.delegate({task:'Plain base',cwd:owner.cwd},owner)
 const plainRuntime=await until(()=>runtimes.find(r=>r.worker.id===plain.worker_id))
 await broker.sendToWorker(plain.worker_id,'Plain follow-up','queue',owner)
 plainRuntime.hooks.promptDone(plainRuntime.worker,plainRuntime.dispatch!,'Base done')
 const plainFollowUp=await until(()=>{const d=broker.store.activeDispatchFor(plain.worker_id);return d&&d.id!==plain.dispatch_id?d:undefined})
 expect(plainFollowUp.task).toBe('Plain follow-up')
 expect(assignmentOf(broker,plainFollowUp.id)).toBeNull()
 await finish(plain.worker_id,plainFollowUp.id)

 await broker.stop()
 const restarted:ManualRuntime[]=[]
 const next=new Broker({dataDir:join(dir,'data'),quietGraceMs:5,runtimeFactory:(w,h,o)=>{
  const runtime=new ManualRuntime(w,h,o)
  restarted.push(runtime)
  return runtime
 }})
 brokers.push(next)
 await next.start()
 const restartedFake=new FakeMonitor(next)
 type MonitorInternals={monitorHandle?:FakeMonitor}
 const internals:MonitorInternals=next as unknown as MonitorInternals
 internals.monitorHandle=restartedFake
 const binding=next.attachCoordinator({pane:owner.pane,sessionId:owner.sessionId,windowKey:owner.windowKey,connection:owner.connection,provider:owner.provider,cwd:owner.cwd})
 expect(binding.id).toBe(owner.id)
 const retry=async(workerId:string,dispatchId:string)=>{
  const response=await call(next,`/api/workers/${workerId}/retry`,{method:'POST',token:next.token,binding,body:{dispatch_id:dispatchId}})
  expect(response.status).toBe(200)
  return response.json() as Promise<{worker_id:string;dispatch_id:string}>
 }

 const retriedMixed=await retry(mixed.worker_id,mixedFollowUp.id)
 expect(retriedMixed.dispatch_id).not.toBe(mixedFollowUp.id)
 expect(next.store.dispatch(retriedMixed.dispatch_id)?.task).toBe(mixedFollowUp.task)
 expect(assignmentOf(next,retriedMixed.dispatch_id)).toBe('User follow-up')
 const mixedRestarted=await until(()=>restarted.find(r=>r.worker.id===mixed.worker_id))
 await until(()=>mixedRestarted.dispatch?.id===retriedMixed.dispatch_id?true:undefined)
 const assignment=restartedFake.events.find(item=>item.event.workerId===mixed.worker_id&&item.event.kind==='assignment'&&item.event.dispatchId===retriedMixed.dispatch_id)
 expect(assignment?.event.text).toBe('User follow-up')
 expect(assignment?.event.text).not.toContain('[Monitor]')

 const retriedMonitor=await retry(monitor.worker_id,monitorFollowUp.id)
 expect(next.store.dispatch(retriedMonitor.dispatch_id)?.task).toBe('[Monitor] Hidden follow-up')
 expect(assignmentOf(next,retriedMonitor.dispatch_id)).toBe('')

 const retriedPlain=await retry(plain.worker_id,plainFollowUp.id)
 expect(next.store.dispatch(retriedPlain.dispatch_id)?.task).toBe('Plain follow-up')
 expect(assignmentOf(next,retriedPlain.dispatch_id)).toBeNull()
})

test('workerless session is listed, configurable, redacted for coordinators and survives detach',async()=>{
 const {broker,owner}=await setup(false)
 const config={scope:'fleet',mode:'observe',cadence:'manual',backend:'http',model:'reviewer-model',endpoint:'http://127.0.0.1:9/v1/chat/completions',keyEnv:'TEST_API_KEY'}
 const configured=await call(broker,'/api/monitor',{method:'POST',token:broker.hostToken,body:{action:'configure',coordinatorId:owner.id,generation:owner.generation,config}})
 expect(configured.status).toBe(200)
 const hostSessions=await call(broker,'/api/monitor?offset=0',{token:broker.hostToken})
 expect(hostSessions.status).toBe(200)
 const sessions:Snapshot[]=(await hostSessions.json()).sessions
 const hostSnapshot=sessions.find(session=>session.coordinatorId===owner.id)!
 expect(hostSnapshot.workers).toEqual([])
 expect(hostSnapshot.state).toBe('active')
 expect(hostSnapshot.config).toMatchObject({endpoint:config.endpoint,keyEnv:config.keyEnv})

 const current=await call(broker,'/api/monitor/current',{token:broker.token,binding:owner})
 expect(current.status).toBe(200)
 const coordinatorSnapshot:Snapshot=await current.json()
 expect(coordinatorSnapshot.workers).toEqual([])
 expect(coordinatorSnapshot.state).toBe('active')
 expect(coordinatorSnapshot.config).not.toHaveProperty('endpoint')
 expect(coordinatorSnapshot.config).not.toHaveProperty('keyEnv')
 expect(coordinatorSnapshot.config?.mode).toBe('observe')
 expect(await (await call(broker,'/api/monitor/status',{token:broker.token,binding:owner})).json()).toEqual({enabled:true,mode:'observe'})

 const event=await call(broker,'/api/monitor/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',text:'Ship the monitor feature'}})
 expect(event.status).toBe(200)
 expect(await event.json()).toEqual({block:false,enabled:true,mode:'observe'})
 expect(broker.sessions.detach({pane:owner.pane,connection:owner.connection,generation:owner.generation})).toBe(true)
 expect((await call(broker,'/api/monitor/current',{token:broker.token,binding:owner})).status).toBe(409)
 const detached:Snapshot[]=(await (await call(broker,'/api/monitor?offset=0',{token:broker.hostToken})).json()).sessions
 const detachedSnapshot=detached.find(session=>session.coordinatorId===owner.id)!
 expect(detachedSnapshot.state).toBe('active')
 expect(detachedSnapshot.config).toMatchObject({endpoint:config.endpoint,keyEnv:config.keyEnv})
})

test('coordinator monitor action responses redact sensitive config and keep host responses intact',async()=>{
 const {broker,owner}=await setup(false)
 const config={scope:'fleet',mode:'observe',cadence:'manual',backend:'http',model:'reviewer-model',endpoint:'http://127.0.0.1:9/v1/chat/completions',keyEnv:'TEST_API_KEY'}
 const configured=await call(broker,'/api/monitor',{method:'POST',token:broker.hostToken,body:{action:'configure',coordinatorId:owner.id,generation:owner.generation,config}})
 expect(configured.status).toBe(200)
 const paused=await call(broker,'/api/monitor/action',{method:'POST',token:broker.token,binding:owner,body:{action:'pause',coordinatorId:owner.id,generation:owner.generation}})
 expect(paused.status).toBe(200)
 const snapshot:Snapshot=await paused.json()
 expect(snapshot.state).toBe('paused')
 expect(snapshot.config?.mode).toBe('observe')
 expect(snapshot.config).not.toHaveProperty('endpoint')
 expect(snapshot.config).not.toHaveProperty('keyEnv')
 const hostPaused=await call(broker,'/api/monitor',{method:'POST',token:broker.hostToken,body:{action:'pause',coordinatorId:owner.id,generation:owner.generation}})
 expect(hostPaused.status).toBe(200)
 const hostSnapshot:Snapshot=await hostPaused.json()
 expect(hostSnapshot.config).toMatchObject({endpoint:config.endpoint,keyEnv:config.keyEnv})
})

test('broker close shuts down the lazy monitor once',async()=>{
 const {broker,fake,owner}=await setup()
 expect(fake.closed).toBe(0)
 await broker.stop()
 expect(fake.closed).toBe(1)
 await broker.stop()
 expect(fake.closed).toBe(1)
 expect(owner.id).toBeTruthy()
})
