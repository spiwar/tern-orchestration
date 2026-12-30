import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker,type RuntimeLike} from '../src/broker'
import type {RuntimeHooks,RuntimeStartOptions} from '../src/acp-runtime'
import {OverseerStore} from '../src/overseer-store'
import type {Action,Evidence,Mode,Snapshot} from '../src/overseer-types'
import type {CoordinatorBinding,DispatchRecord,WorkerRecord} from '../src/types'
import {acpConfig,localConfig} from './helpers/overseer-fixtures'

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

class FakeOverseer{
 events:{binding:CoordinatorBinding;event:Evidence}[]=[]
 actions:Action[]=[]
 detached:string[]=[]
 detach(id:string){this.detached.push(id)}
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
 const dir=mkdtempSync(join(tmpdir(),'orch-overseer-br-'))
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
 const fake=new FakeOverseer(broker)
 if(injectFake){
  type OverseerInternals={overseerHandle?:FakeOverseer}
  const internals:OverseerInternals=broker as unknown as OverseerInternals
  internals.overseerHandle=fake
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

test('overseer routes enforce host, coordinator, viewer and worker scopes',async()=>{
 const {broker,fake,owner,viewer,peer,runtimes}=await setup()
 const worker=await broker.delegate({task:'Inspect',cwd:owner.cwd},owner)
 const runtime=await until(()=>runtimes.find(r=>r.worker.id===worker.worker_id))
 const workerToken=runtime.opts.dispatchToken!

 expect((await call(broker,'/api/overseer')).status).toBe(401)
 expect((await call(broker,'/api/overseer',{token:broker.hostToken})).status).toBe(200)
 expect((await call(broker,'/api/overseer?offset=2',{token:broker.hostToken})).status).toBe(200)
 expect((await call(broker,'/api/overseer?offset=-1',{token:broker.hostToken})).status).toBe(400)
 expect((await call(broker,'/api/overseer',{token:broker.token})).status).toBe(403)
 expect((await call(broker,'/api/overseer',{token:workerToken})).status).toBe(403)
 const chat='/api/overseer/chat?coordinatorId='+encodeURIComponent(owner.id)
 const message={coordinatorId:owner.id,generation:owner.generation,text:'Private question'}
 for(const opts of [{token:broker.token,binding:owner},{token:broker.token,binding:viewer},{token:workerToken},{token:broker.hostToken,binding:owner}]){
  expect((await call(broker,chat,opts)).status).toBe(403)
  expect((await call(broker,'/api/overseer/chat',{...opts,method:'POST',body:message})).status).toBe(403)
 }
 expect((await call(broker,'/api/overseer/current',{token:broker.token})).status).toBe(400)
 expect((await call(broker,'/api/overseer/current',{token:broker.hostToken,binding:owner})).status).toBe(403)
 expect((await call(broker,'/api/overseer/current',{token:workerToken,binding:owner})).status).toBe(403)
 expect((await call(broker,'/api/overseer/current',{token:broker.token,binding:owner})).status).toBe(200)
 expect((await call(broker,'/api/overseer/current?offset=1',{token:broker.token,binding:owner})).status).toBe(200)
 expect((await call(broker,'/api/overseer/current',{token:broker.token,binding:viewer})).status).toBe(200)
 expect((await call(broker,'/api/overseer/current',{token:broker.token,binding:owner,headers:{'x-tern-generation':'abc'}})).status).toBe(400)
 expect((await call(broker,'/api/overseer/current',{token:broker.token,binding:owner,headers:{'x-tern-generation':String(owner.generation+1)}})).status).toBe(409)
 expect((await call(broker,'/api/overseer/current',{token:broker.token,binding:owner,headers:{'x-tern-connection':'wrong'}})).status).toBe(409)
 expect((await call(broker,'/api/overseer/current',{token:broker.token,binding:owner,headers:{'x-tern-pane':peer.pane}})).status).toBe(409)
 expect((await call(broker,'/api/overseer/status',{token:broker.token,binding:owner})).status).toBe(200)
 expect((await call(broker,'/api/overseer/status',{token:broker.hostToken,binding:owner})).status).toBe(403)
 expect((await call(broker,'/api/overseer/status',{token:broker.token,binding:viewer})).status).toBe(200)

 expect((await call(broker,'/api/overseer',{method:'POST',token:broker.token,binding:owner,body:{action:'pause',coordinatorId:owner.id,generation:owner.generation}})).status).toBe(403)
 expect((await call(broker,'/api/overseer',{method:'POST',token:broker.hostToken,body:{action:'nope',coordinatorId:owner.id,generation:owner.generation}})).status).toBe(400)
 expect((await call(broker,'/api/overseer',{method:'POST',token:broker.hostToken,body:{action:'pause',coordinatorId:owner.id,generation:owner.generation}})).status).toBe(200)
 expect(fake.actions.at(-1)).toEqual({action:'pause',coordinatorId:owner.id,generation:owner.generation})

 expect((await call(broker,'/api/overseer/action',{method:'POST',token:broker.hostToken,binding:owner,body:{action:'pause',coordinatorId:owner.id,generation:owner.generation}})).status).toBe(403)
 expect((await call(broker,'/api/overseer/action',{method:'POST',token:broker.token,binding:viewer,body:{action:'pause',coordinatorId:owner.id,generation:owner.generation}})).status).toBe(403)
 expect((await call(broker,'/api/overseer/action',{method:'POST',token:broker.token,binding:owner,body:{action:'configure',coordinatorId:owner.id,generation:owner.generation}})).status).toBe(403)
 expect((await call(broker,'/api/overseer/action',{method:'POST',token:broker.token,binding:owner,body:{action:'disable',coordinatorId:owner.id,generation:owner.generation}})).status).toBe(403)
 expect((await call(broker,'/api/overseer/action',{method:'POST',token:broker.token,binding:owner,body:{action:'pause',coordinatorId:peer.id,generation:owner.generation}})).status).toBe(403)
 expect((await call(broker,'/api/overseer/action',{method:'POST',token:broker.token,binding:owner,body:{action:'pause',coordinatorId:owner.id,generation:owner.generation+1}})).status).toBe(409)
 expect((await call(broker,'/api/overseer/action',{method:'POST',token:broker.token,binding:owner,body:{action:'pause'}})).status).toBe(200)
 expect(fake.actions.at(-1)).toEqual({action:'pause',coordinatorId:owner.id,generation:owner.generation})
 for(const action of ['pause','resume','review','dismiss','send'] as const){
  expect((await call(broker,'/api/overseer/action',{method:'POST',token:broker.token,binding:owner,body:{action,coordinatorId:owner.id,generation:owner.generation,text:action==='send'?'hello':undefined}})).status).toBe(200)
 }
 const sent=await call(broker,'/api/overseer/action',{method:'POST',token:broker.token,binding:owner,body:{action:'send',coordinatorId:owner.id,generation:owner.generation,text:'hello'}})
 expect(sent.status).toBe(200)
 expect(await sent.json()).toMatchObject({delivery:'queued'})
 for(const action of ['override','interrupt'] as const){
  expect((await call(broker,'/api/overseer/action',{method:'POST',token:broker.token,binding:owner,body:{action,coordinatorId:owner.id,generation:owner.generation,id:'decision',text:'apply'}})).status).toBe(400)
  expect((await call(broker,'/api/overseer/action',{method:'POST',token:broker.token,binding:owner,body:{action,coordinatorId:owner.id,generation:owner.generation,id:'decision',text:'apply',confirmed:true}})).status).toBe(200)
 }

 expect((await call(broker,'/api/overseer/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',text:'Build feature'}})).status).toBe(200)
 expect((await call(broker,'/api/overseer/event',{method:'POST',token:broker.token,binding:viewer,body:{kind:'intent',text:'Build feature'}})).status).toBe(403)
 expect((await call(broker,'/api/overseer/event',{method:'POST',token:broker.hostToken,binding:owner,body:{kind:'intent',text:'Build feature'}})).status).toBe(403)
 expect((await call(broker,'/api/overseer/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',text:'Build feature',sessionId:'other'}})).status).toBe(403)
 expect((await call(broker,'/api/overseer/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',text:'Build feature',sessionId:'chat'}})).status).toBe(200)
 expect((await call(broker,'/api/overseer/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',workerId:'w_missing'}})).status).toBe(403)
 expect((await call(broker,'/api/overseer/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',dispatchId:'d_missing'}})).status).toBe(403)
 const peerWorker=await broker.delegate({task:'Peer work',cwd:peer.cwd},peer)
 expect((await call(broker,'/api/overseer/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',workerId:peerWorker.worker_id}})).status).toBe(403)
 expect((await call(broker,'/api/overseer/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',dispatchId:peerWorker.dispatch_id}})).status).toBe(403)
 expect((await call(broker,'/api/overseer/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',workerId:worker.worker_id,dispatchId:peerWorker.dispatch_id}})).status).toBe(403)
 expect((await call(broker,'/api/overseer/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',workerId:worker.worker_id,dispatchId:worker.dispatch_id}})).status).toBe(200)
 expect(fake.events.at(-1)?.event.workerId).toBe(worker.worker_id)
 expect(fake.events.at(-1)?.event.dispatchId).toBe(worker.dispatch_id)
 expect((await call(broker,'/api/overseer/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'nope'}})).status).toBe(400)
 expect((await call(broker,'/api/overseer/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'tool',tool:'blocked'}})).status).toBe(200)
 expect(await (await call(broker,'/api/overseer/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'tool',tool:'blocked'}})).json()).toEqual({block:true,reason:'blocked by policy',enabled:true,mode:'enforce'})

 await broker.stopWorker(worker.worker_id)
 expect((await call(broker,'/api/overseer/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',text:'still active'}})).status).toBe(200)
})

test('worker overseer route uses active dispatch token and canonical permission identity',async()=>{
 const {broker,fake,owner,runtimes}=await setup()
 const receipt=await broker.delegate({task:'Inspect',cwd:owner.cwd},owner)
 const runtime=await until(()=>runtimes.find(r=>r.worker.id===receipt.worker_id))
 const token=runtime.opts.dispatchToken!
 const other=await broker.delegate({task:'Other',cwd:owner.cwd},owner)
 const otherRuntime=await until(()=>runtimes.find(r=>r.worker.id===other.worker_id))
 const otherToken=otherRuntime.opts.dispatchToken!

 expect((await call(broker,'/api/worker/overseer',{method:'POST',token:broker.hostToken,body:{kind:'permission'}})).status).toBe(403)
 expect((await call(broker,'/api/worker/overseer',{method:'POST',token:broker.token,body:{kind:'permission'}})).status).toBe(403)
 expect((await call(broker,'/api/worker/overseer',{method:'POST',token:'bogus',body:{kind:'permission'}})).status).toBe(401)
 expect((await call(broker,'/api/worker/overseer',{method:'POST',token,body:{kind:'tool',tool:'bash'}})).status).toBe(400)
 expect((await call(broker,'/api/worker/overseer',{method:'POST',token,body:{kind:'permission',worker_id:other.worker_id}})).status).toBe(403)
 expect((await call(broker,'/api/worker/overseer',{method:'POST',token,body:{kind:'permission',dispatch_id:other.dispatch_id}})).status).toBe(403)
 expect((await call(broker,'/api/worker/overseer',{method:'POST',token,body:['permission']})).status).toBe(400)

 const response=await call(broker,'/api/worker/overseer',{method:'POST',token,body:{kind:'permission',tool:'bash',text:'npm test',workerId:'spoofed',dispatchId:'spoofed',output:'raw secret output'}})
 expect(response.status).toBe(200)
 expect(await response.json()).toEqual({block:false})
 const recorded=fake.events.at(-1)!
 expect(recorded.binding.id).toBe(owner.id)
 expect(recorded.event).toMatchObject({kind:'permission',tool:'bash',workerId:receipt.worker_id,dispatchId:receipt.dispatch_id})
 expect(recorded.event).not.toHaveProperty('output')
 expect(recorded.event.workerId).toBe(receipt.worker_id)

 const blocked=await call(broker,'/api/worker/overseer',{method:'POST',token,body:{kind:'permission',tool:'blocked',text:'rm -rf tests'}})
 expect(blocked.status).toBe(200)
 expect(await blocked.json()).toEqual({block:true,reason:'blocked by policy'})

 runtime.hooks.promptDone(runtime.worker,runtime.dispatch!,'Done summary')
 await until(()=>fake.events.some(item=>item.event.workerId===receipt.worker_id&&item.event.kind==='completion')?true:undefined)
 expect((await call(broker,'/api/worker/overseer',{method:'POST',token,body:{kind:'permission'}})).status).toBe(403)
 expect((await call(broker,'/api/worker/overseer',{method:'POST',token:otherToken,body:{kind:'permission'}})).status).toBe(200)
})

test('broker records worker assignment completion failure interruption and ignores overseer dispatches',async()=>{
 const {broker,fake,owner,runtimes}=await setup()
 const first=await broker.delegate({task:'Build the parser',cwd:owner.cwd},owner)
 const firstRuntime=await until(()=>runtimes.find(r=>r.worker.id===first.worker_id))
 expect(fake.events.filter(item=>item.event.workerId===first.worker_id&&item.event.kind==='assignment')).toMatchObject([{event:{status:'running',text:'Build the parser',dispatchId:first.dispatch_id}}])
 fake.statusResult={enabled:true,mode:'enforce'}
 expect(broker.overseerEnforcing(first.worker_id)).toBe(true)
 fake.statusResult={enabled:true,mode:'advise'}
 expect(broker.overseerEnforcing(first.worker_id)).toBe(false)
 fake.statusResult={enabled:false,mode:'enforce'}
 expect(broker.overseerEnforcing(first.worker_id)).toBe(false)
 fake.statusResult={enabled:true,mode:'enforce'}
 expect(broker.overseerEnforcing('w_missing')).toBe(false)

 firstRuntime.hooks.promptDone(firstRuntime.worker,firstRuntime.dispatch!,'Parser implemented and tested')
 await until(()=>fake.events.some(item=>item.event.workerId===first.worker_id&&item.event.kind==='completion')?true:undefined)
 expect(broker.overseerEnforcing(first.worker_id)).toBe(false)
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
 const hidden=await broker.delegate({task:'[Overseer] Review the work',cwd:owner.cwd},owner)
 await until(()=>runtimes.find(r=>r.worker.id===hidden.worker_id))
 expect(fake.events.length).toBe(before)
 expect(broker.overseerEnforcing(hidden.worker_id)).toBe(true)
 expect(broker.overseerEvent(hidden.worker_id,hidden.dispatch_id,{kind:'permission',tool:'blocked',text:'rm tests/a.test.ts',key:'hidden-permission'})).toEqual({block:true,reason:'blocked by policy'})
 expect(broker.overseerEvent(hidden.worker_id,hidden.dispatch_id,{kind:'tool',tool:'blocked',text:'rm tests/a.test.ts',key:'hidden-tool'})).toEqual({block:true,reason:'blocked by policy'})
 await broker.stopWorker(hidden.worker_id)
 expect(fake.events.at(-1)).toMatchObject({event:{kind:'interrupted',workerId:hidden.worker_id,dispatchId:hidden.dispatch_id}})
 expect(fake.events.some(item=>item.event.kind==='assignment'&&item.event.workerId===hidden.worker_id)).toBe(false)

 const mixed=await broker.delegate({task:'Mixed base',cwd:owner.cwd},owner)
 const mixedRuntime=await until(()=>runtimes.find(r=>r.worker.id===mixed.worker_id))
 await broker.sendToWorker(mixed.worker_id,'User follow-up','queue',owner)
 broker.store.enqueueWorkerMessage(mixed.worker_id,'[Overseer] Verify tests')
 mixedRuntime.hooks.promptDone(mixedRuntime.worker,mixedRuntime.dispatch!,'Mixed done')
 const mixedFollowUp=await until(()=>{
  const dispatch=broker.store.activeDispatchFor(mixed.worker_id)
  return dispatch&&dispatch.id!==mixed.dispatch_id?dispatch:undefined
 })
 const mixedAssignment=fake.events.find(item=>item.event.workerId===mixed.worker_id&&item.event.kind==='assignment'&&item.event.dispatchId===mixedFollowUp.id)
 expect(mixedAssignment?.event.text).toContain('User follow-up')
 expect(mixedAssignment?.event.text).not.toContain('[Overseer]')
 expect(broker.overseerEnforcing(mixed.worker_id)).toBe(true)
 expect(broker.overseerEvent(mixed.worker_id,mixedFollowUp.id,{kind:'permission',tool:'blocked',text:'rm tests/a.test.ts',key:'mixed-permission'})).toEqual({block:true,reason:'blocked by policy'})
 await broker.stopWorker(mixed.worker_id)
 expect(fake.events.some(item=>item.event.workerId===hidden.worker_id&&item.event.kind==='assignment')).toBe(false)

 await broker.sendToWorker(first.worker_id,'Follow-up instructions','queue',owner)
 const followUp=await until(()=>fake.events.find(item=>item.event.workerId===first.worker_id&&item.event.kind==='assignment'&&item.event.text==='Follow-up instructions'))
 expect(followUp.event.dispatchId).not.toBe(first.dispatch_id)
 expect(followUp.event.status).toBe('running')
})

test('assignment evidence filters structured overseer messages without parsing numbered paragraphs',async()=>{
 const {broker,fake,owner,runtimes}=await setup()
 const first=await broker.delegate({task:'Initial',cwd:owner.cwd},owner)
 const runtime=await until(()=>runtimes.find(r=>r.worker.id===first.worker_id))
 const store=new OverseerStore(broker.store.db)
 store.save({coordinatorId:owner.id,config:{scope:'fleet',mode:'steer',cadence:'manual',backend:'local',model:'rules'},paused:false,epoch:'epoch-1',usage:{calls:0,tokens:0,cost:null,latencyMs:0},revision:0,generation:owner.generation,project:'test'})
 const d={rule:'drift' as const,message:'Check',evidence:'evidence',id:'decision-paragraph',coordinatorId:owner.id,generation:owner.generation,revision:1,at:Date.now(),model:'rules',action:'queued',usage:{calls:1,tokens:0,cost:null,latencyMs:0},workerId:first.worker_id,dispatchId:first.dispatch_id}
 store.add(d)
 const message=broker.store.enqueueWorkerMessage(first.worker_id,'[Overseer] Review:\n\n1. check alpha\n\n2. check beta')
 broker.store.recordOverseerDelivery(message.id,first.worker_id,{decisionId:d.id,coordinatorId:owner.id,generation:owner.generation,epoch:'epoch-1',dispatchId:first.dispatch_id,brokerEpoch:broker.epoch})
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
 broker.store.enqueueWorkerMessage(mixed.worker_id,'[Overseer] Verify tests')
 mixedRuntime.hooks.promptDone(mixedRuntime.worker,mixedRuntime.dispatch!,'Mixed done')
 const mixedFollowUp=await until(()=>{const d=broker.store.activeDispatchFor(mixed.worker_id);return d&&d.id!==mixed.dispatch_id?d:undefined})
 expect(mixedFollowUp.task).toContain('[Overseer] Verify tests')
 expect(assignmentOf(broker,mixedFollowUp.id)).toBe('User follow-up')
 await finish(mixed.worker_id,mixedFollowUp.id)

 const overseer=await broker.delegate({task:'Overseer base',cwd:owner.cwd},owner)
 const overseerRuntime=await until(()=>runtimes.find(r=>r.worker.id===overseer.worker_id))
 await broker.sendToWorker(overseer.worker_id,'[Overseer] Hidden follow-up','queue',owner)
 overseerRuntime.hooks.promptDone(overseerRuntime.worker,overseerRuntime.dispatch!,'Base done')
 const overseerFollowUp=await until(()=>{const d=broker.store.activeDispatchFor(overseer.worker_id);return d&&d.id!==overseer.dispatch_id?d:undefined})
 expect(overseerFollowUp.task).toBe('[Overseer] Hidden follow-up')
 expect(assignmentOf(broker,overseerFollowUp.id)).toBe('')
 await finish(overseer.worker_id,overseerFollowUp.id)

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
 const restartedFake=new FakeOverseer(next)
 type OverseerInternals={overseerHandle?:FakeOverseer}
 const internals:OverseerInternals=next as unknown as OverseerInternals
 internals.overseerHandle=restartedFake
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
 expect(assignment?.event.text).not.toContain('[Overseer]')

 const retriedOverseer=await retry(overseer.worker_id,overseerFollowUp.id)
 expect(next.store.dispatch(retriedOverseer.dispatch_id)?.task).toBe('[Overseer] Hidden follow-up')
 expect(assignmentOf(next,retriedOverseer.dispatch_id)).toBe('')

 const retriedPlain=await retry(plain.worker_id,plainFollowUp.id)
 expect(next.store.dispatch(retriedPlain.dispatch_id)?.task).toBe('Plain follow-up')
 expect(assignmentOf(next,retriedPlain.dispatch_id)).toBeNull()
})

test('workerless session exposes ACP settings and survives detach',async()=>{
 const {broker,owner}=await setup(false)
 const config=acpConfig({scope:'fleet',mode:'observe'})
 const configured=await call(broker,'/api/overseer',{method:'POST',token:broker.hostToken,body:{action:'configure',coordinatorId:owner.id,generation:owner.generation,config}})
 expect(configured.status).toBe(200)
 const hostSessions=await call(broker,'/api/overseer?offset=0',{token:broker.hostToken})
 expect(hostSessions.status).toBe(200)
 const sessions:Snapshot[]=(await hostSessions.json()).sessions
 const hostSnapshot=sessions.find(session=>session.coordinatorId===owner.id)!
 expect(hostSnapshot.workers).toEqual([])
 expect(hostSnapshot.state).toBe('active')
 expect(hostSnapshot.config).toMatchObject(config)

 const current=await call(broker,'/api/overseer/current',{token:broker.token,binding:owner})
 expect(current.status).toBe(200)
 const coordinatorSnapshot:Snapshot=await current.json()
 expect(coordinatorSnapshot.workers).toEqual([])
 expect(coordinatorSnapshot.state).toBe('active')
 expect(coordinatorSnapshot.config).toMatchObject(config)
 expect(await (await call(broker,'/api/overseer/status',{token:broker.token,binding:owner})).json()).toEqual({enabled:true,mode:'observe'})

 const event=await call(broker,'/api/overseer/event',{method:'POST',token:broker.token,binding:owner,body:{kind:'intent',text:'Ship the overseer feature'}})
 expect(event.status).toBe(200)
 expect(await event.json()).toEqual({block:false,enabled:true,mode:'observe'})
 expect(broker.sessions.detach({pane:owner.pane,connection:owner.connection,generation:owner.generation})).toBe(true)
 expect((await call(broker,'/api/overseer/current',{token:broker.token,binding:owner})).status).toBe(409)
 const detached:Snapshot[]=(await (await call(broker,'/api/overseer?offset=0',{token:broker.hostToken})).json()).sessions
 const detachedSnapshot=detached.find(session=>session.coordinatorId===owner.id)!
 expect(detachedSnapshot.state).toBe('active')
 expect(detachedSnapshot.config).toMatchObject(config)
})

test('coordinator and host pause actions preserve ACP configuration',async()=>{
 const {broker,owner}=await setup(false)
 const config=acpConfig({scope:'fleet',mode:'observe'})
 const configured=await call(broker,'/api/overseer',{method:'POST',token:broker.hostToken,body:{action:'configure',coordinatorId:owner.id,generation:owner.generation,config}})
 expect(configured.status).toBe(200)
 const paused=await call(broker,'/api/overseer/action',{method:'POST',token:broker.token,binding:owner,body:{action:'pause',coordinatorId:owner.id,generation:owner.generation}})
 expect(paused.status).toBe(200)
 const snapshot:Snapshot=await paused.json()
 expect(snapshot.state).toBe('paused')
 expect(snapshot.config).toMatchObject(config)
 const hostPaused=await call(broker,'/api/overseer',{method:'POST',token:broker.hostToken,body:{action:'pause',coordinatorId:owner.id,generation:owner.generation}})
 expect(hostPaused.status).toBe(200)
 const hostSnapshot:Snapshot=await hostPaused.json()
 expect(hostSnapshot.config).toMatchObject(config)
})

test('host chat rejects invalid and stale sends without changing history',async()=>{
 const {broker,owner}=await setup(false)
 const path='/api/overseer/chat',token=broker.hostToken
 const scope={coordinatorId:owner.id,generation:owner.generation}
 await broker.overseer.action({...scope,action:'configure',config:acpConfig()})
 expect((await call(broker,path,{token})).status).toBe(400)
 expect((await call(broker,path,{method:'POST',token,body:{...scope,text:'  '}})).status).toBe(400)
 expect((await call(broker,path,{method:'POST',token,body:{...scope,generation:owner.generation+1,text:'Hello'}})).status).toBe(409)
 const response=await call(broker,path+'?coordinatorId='+encodeURIComponent(owner.id),{token})
 expect(await response.json()).toMatchObject({messages:[],session:{...scope,state:'active'}})
 expect(await (await call(broker,path+'?coordinatorId=missing',{token})).json()).toEqual({messages:[]})
 expect((await call(broker,path+'?coordinatorId='+owner.id+'&offset=-1',{token})).status).toBe(400)
})

test('two host clients share scoped Snitch findings and chat without exposing private messages to agents',async()=>{
 const {broker,owner,peer}=await setup(false)
 const token=broker.hostToken,path='/api/overseer/chat'
 const scope={coordinatorId:owner.id,generation:owner.generation}
 const worker=await broker.delegate({task:'Inspect tests',cwd:owner.cwd},owner)
 const other=await broker.delegate({task:'Other work',cwd:peer.cwd},peer)
 await broker.overseer.action({...scope,action:'configure',config:localConfig({scope:'fleet',mode:'advise',cadence:'checkpoints'})})
 const target={workerId:worker.worker_id,dispatchId:worker.dispatch_id}
 broker.overseer.event(owner,{...target,kind:'permission',tool:'bash',text:'delete tests: tests/date.test.ts',status:'pending'})
 const read=async(id:string)=>(await call(broker,path+'?coordinatorId='+id,{token})).json()
 expect(await read(owner.id)).toMatchObject({messages:[],session:{history:[{...target,action:'pending'}]}})
 const text='Private review question'
 const sent=await call(broker,path,{token,method:'POST',body:{...scope,text}})
 expect(sent.status).toBe(200)
 const first=await sent.json()
 expect(first).toMatchObject({messages:[{role:'user',text},{role:'assistant'}],session:{
  ...scope,pane:owner.pane,state:'active',workers:[{id:target.workerId}],
  history:[{...target,rule:'test-tampering',action:'pending'}],
 }})
 const {token:pollToken,...latest}=await read(owner.id)
 expect(latest).toEqual(first)
 expect(await (await call(broker,`${path}?coordinatorId=${owner.id}&sessionOnly=1&since=${pollToken}`,{token})).json()).toEqual({session:first.session})
 expect(await read(peer.id)).toMatchObject({messages:[],session:{coordinatorId:peer.id,history:[]}})
 expect(broker.store.queuedWorkerMessages(target.workerId,false)).toEqual([])
 for(const binding of [owner,peer]){
  const opts={token:broker.token,binding}
  const listing=await (await call(broker,'/api/agents',opts)).json()
  expect(listing.sessions.map((s:{id:string})=>s.id)).toEqual([binding===owner?peer.id:owner.id])
  expect(listing.workers.map((w:{id:string})=>w.id)).toEqual([binding===owner?worker.worker_id:other.worker_id])
  expect(JSON.stringify(listing)).not.toContain(text)
  expect(await (await call(broker,'/api/overseer/current',opts)).text()).not.toContain(text)
 }
})

test('host chat polls refresh for action, usage, messages and ownership without mixing sources',async()=>{
 const {broker,owner,peer}=await setup(false)
 const scope={coordinatorId:owner.id,generation:owner.generation}
 const token=broker.hostToken,path='/api/overseer/chat'
 const poll=async(since='',id=owner.id,offset=0)=>(await call(broker,`${path}?coordinatorId=${id}&since=${since}&offset=${offset}`,{token})).json()
 await broker.overseer.action({...scope,action:'configure',config:localConfig()})
 const store=new OverseerStore(broker.store.db)
 store.add({...scope,id:'finding',rule:'drift',message:'Review',evidence:'Evidence',revision:1,at:1,model:'rules',action:'pending',usage:{calls:0,tokens:0,cost:null,latencyMs:0}})
 const initial=await poll()
 expect(await poll(initial.token)).toEqual({unchanged:true})
 expect(await poll(initial.token,peer.id)).toMatchObject({session:{coordinatorId:peer.id},messages:[]})
 expect(await poll(initial.token,owner.id,1)).toMatchObject({session:{history:[]}})
 store.mark('finding','pending','dismissed')
 const dismissed=await poll(initial.token)
 expect(dismissed.session).toMatchObject({pendingCount:0,history:[{action:'dismissed'}]})
 const policy=store.get(owner.id)!
 store.save({...policy,usage:{...policy.usage,calls:1,tokens:17}})
 const charged=await poll(dismissed.token)
 expect(charged.session.usage).toMatchObject({calls:1,tokens:17})
 await call(broker,path,{token,method:'POST',body:{...scope,text:'Private question'}})
 const sent=await poll(charged.token)
 expect(sent.messages).toMatchObject([{text:'Private question'},{role:'assistant'}])
 expect(await poll(sent.token)).toEqual({unchanged:true})
 expect(broker.sessions.detach(owner)).toBe(true)
 const detached=await poll(sent.token)
 expect(detached.session.pane).toBe('')
 const current=broker.attachCoordinator({...owner,connection:'new-connection'})
 expect((await poll(detached.token)).session).toMatchObject({pane:current.pane,generation:current.generation})
})

test('host chat keeps older evidence available separately from the latest page',async()=>{
 const {broker,owner}=await setup(false)
 const scope={coordinatorId:owner.id,generation:owner.generation}
 const store=new OverseerStore(broker.store.db)
 for(let i=1;i<=21;i++)store.add({...scope,rule:'drift',message:'Review',evidence:`Evidence ${i}`,id:`decision-${i}`,revision:i,at:i,model:'rules',action:'observed',usage:{calls:0,tokens:0,cost:null,latencyMs:0}})
 const page=async(offset:number)=>{
  const response=await call(broker,`/api/overseer/chat?coordinatorId=${owner.id}&offset=${offset}`,{token:broker.hostToken})
  return (await response.json()).session as Snapshot
 }
 const latest=await page(0)
 expect(latest.history[0].evidence).toBe('Evidence 21')
 expect(latest.history.at(-1)?.evidence).toBe('Evidence 2')
 expect((await page(latest.history.length)).history).toMatchObject([{evidence:'Evidence 1'}])
})

test('workspace consent tolerates equivalent paths but not a different project',async()=>{
 const {broker,owner,dir}=await setup(false)
 const scope={coordinatorId:owner.id,generation:owner.generation}
 await broker.overseer.action({...scope,action:'configure',config:acpConfig({workspace:true})})
 const store=new OverseerStore(broker.store.db)
 const policy=store.get(owner.id)!
 const equivalent=process.platform==='win32'?dir.replace(/\\/g,'/').replace(/^[a-z]:/i,drive=>drive===drive.toLowerCase()?drive.toUpperCase():drive.toLowerCase()):dir
 store.save({...policy,project:equivalent+'/'})
 expect(broker.overseer.snapshot(owner).state).toBe('active')
 store.save({...policy,project:join(dir,'other')})
 expect(broker.overseer.snapshot(owner).error).toMatch(/workspace/i)
 expect(()=>broker.overseer.chatContext(owner.id)).toThrow(/workspace/i)
})

test('paused chat accepts messages but detached and stale controllers cannot send',async()=>{
 const {broker,owner}=await setup(false)
 const scope={coordinatorId:owner.id,generation:owner.generation}
 const path='/api/overseer/chat',token=broker.hostToken
 const read=async()=>(await call(broker,path+'?coordinatorId='+owner.id,{token})).json()
 const send=(generation:number,text:string)=>call(broker,path,{method:'POST',token,body:{...scope,generation,text}})
 await broker.overseer.action({...scope,action:'configure',config:localConfig()})
 const before=await (await send(owner.generation,'Before pause')).json()
 await broker.overseer.action({...scope,action:'pause'})
 expect(await read()).toMatchObject({messages:before.messages,session:{...scope,state:'paused'}})
 const edited=await broker.overseer.action({...scope,action:'configure',config:localConfig({cadence:'completion'})})
 expect(edited.state).toBe('paused')
 const {messages}=await (await send(owner.generation,'While paused')).json()
 expect(messages).toMatchObject([...before.messages,{role:'user',text:'While paused'},{role:'assistant'}])
 await broker.overseer.action({...scope,action:'resume'})
 expect(broker.sessions.detach(owner)).toBe(true)
 expect(await read()).toMatchObject({messages,session:{...scope,pane:'',state:'active'}})
 expect((await send(owner.generation,'While detached')).status).toBe(400)
 const current=broker.attachCoordinator({...owner,connection:'new-connection'})
 expect(current.id).toBe(owner.id)
 expect(await read()).toMatchObject({messages,session:{coordinatorId:owner.id,pane:current.pane,generation:current.generation}})
 expect((await send(owner.generation,'Stale draft')).status).toBe(409)
 const recovered=await send(current.generation,'After reconnect')
 expect(await recovered.json()).toMatchObject({messages:[...messages,{role:'user',text:'After reconnect'},{role:'assistant'}],session:{generation:current.generation}})
})

test('overseer alerts reach only the owning host window',async()=>{
 const {broker,owner}=await setup(false)
 const watch=async(windowKey:string,token:string)=>{
  const response=await call(broker,'/window/stream?windowKey='+windowKey,{token})
  const reader=response.body!.getReader()
  await reader.read()
  return reader
 }
 const host=await watch(owner.windowKey,broker.hostToken)
 const foreign=await watch('other',broker.hostToken)
 const coordinator=await watch(owner.windowKey,broker.token)
 try{
  broker.overseerAlert(owner.id,'Review','Check the plan')
  broker.broadcastWin({type:'boundary'})
  const read=async(reader:typeof host)=>JSON.parse(new TextDecoder().decode((await reader.read()).value))
  expect(await read(host)).toEqual({type:'overseer_alert',coordinatorId:owner.id,title:'Review',body:'Check the plan'})
  expect(await read(foreign)).toEqual({type:'boundary'})
  expect(await read(coordinator)).toEqual({type:'boundary'})
 }finally{
  await Promise.all([host.cancel(),foreign.cancel(),coordinator.cancel()])
 }
})

test('broker close shuts down the lazy overseer once',async()=>{
 const {broker,fake,owner}=await setup()
 expect(fake.closed).toBe(0)
 await broker.stop()
 expect(fake.closed).toBe(1)
 await broker.stop()
 expect(fake.closed).toBe(1)
 expect(owner.id).toBeTruthy()
})
