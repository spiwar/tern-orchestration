import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'
import type {Config,Snapshot,Usage} from '../src/monitor-types'
import type {CoordinatorBinding} from '../src/types'

type ChatRequest={model:string;messages:{role:string;content:string}[];stream:boolean;temperature:number}
type ReviewerCall={body:ChatRequest;headers:Record<string,string>}
type Reviewer={
 endpoint:string
 calls:ReviewerCall[]
 hold:()=>void
 release:()=>void
 respond:(fn:(body:ChatRequest)=>Response)=>void
 stop:()=>void
}

function startReviewer():Reviewer{
 const calls:ReviewerCall[]=[]
 let gate:Promise<void>|undefined
 let releaseGate:(()=>void)|undefined
 let respond:(body:ChatRequest)=>Response=body=>completionResponse({findings:[]},body.model)
 const server=Bun.serve({
  hostname:'127.0.0.1',
  port:0,
  async fetch(req){
   const body=await req.json() as ChatRequest
   calls.push({body,headers:Object.fromEntries(req.headers)})
   if(gate)await gate
   return respond(body)
  },
 })
 return{
  endpoint:`http://127.0.0.1:${server.port}/v1/chat/completions`,
  calls,
  hold(){const pending=Promise.withResolvers<void>();gate=pending.promise;releaseGate=pending.resolve},
  release(){releaseGate?.();releaseGate=undefined;gate=undefined},
  respond(fn:(body:ChatRequest)=>Response){respond=fn},
  stop(){releaseGate?.();server.stop(true)},
 }
}

function completionResponse(content:unknown,model='reviewer'){
 return Response.json({
  id:'chatcmpl-monitor-test',
  object:'chat.completion',
  created:1,
  model,
  choices:[{index:0,message:{role:'assistant',content:JSON.stringify(content)},finish_reason:'stop'}],
  usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},
 })
}

const driftFinding={rule:'drift',message:'Worker drifted from the requested task',evidence:'assignment Review parser changes'}

function findingResponse(body:ChatRequest){
 return completionResponse({findings:[driftFinding]},body.model)
}

function httpConfig(endpoint:string,overrides:Partial<Config>={}):Config{
 return {scope:'session',mode:'steer',cadence:'manual',backend:'http',model:'reviewer',endpoint,rules:['drift'],...overrides}
}

const brokers:Broker[]=[]
const reviewers:Reviewer[]=[]
const dirs:string[]=[]
const savedEnv=new Map<string,string|undefined>()

function setEnv(key:string,value:string|undefined){
 if(!savedEnv.has(key))savedEnv.set(key,process.env[key])
 if(value===undefined)delete process.env[key]
 else process.env[key]=value
}

afterEach(async()=>{
 try{
  for(const reviewer of reviewers.splice(0))reviewer.stop()
  for(const broker of brokers.splice(0))await broker.stop().catch(()=>{})
 }finally{
  for(const [key,value] of savedEnv){
   if(value===undefined)delete process.env[key]
   else process.env[key]=value
  }
  savedEnv.clear()
  for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})
 }
})

async function setup(){
 const dir=mkdtempSync(join(tmpdir(),'orch-monitor-int-'))
 dirs.push(dir)
 const tokens=new Map<string,string>()
 const broker=new Broker({
  dataDir:dir,
  quietGraceMs:5,
  runtimeFactory:(worker,_hooks,opts)=>{
   if(opts?.dispatchToken)tokens.set(worker.id,opts.dispatchToken)
   return{start(){return Promise.withResolvers<void>().promise},async stop(){}}
  },
 })
 brokers.push(broker)
 await broker.start()
 const binding=broker.attachCoordinator({pane:'pane-a',windowKey:'win-a',connection:crypto.randomUUID(),provider:'codex',sessionId:'session-a',cwd:dir})
 return{broker,dir,binding,tokens}
}

async function request(broker:Broker,path:string,opts:{method?:string;token?:string|null;binding?:CoordinatorBinding;body?:unknown}={}){
 const headers:Record<string,string>={'content-type':'application/json'}
 if(opts.token!==null)headers.authorization=`Bearer ${opts.token??broker.token}`
 if(opts.binding){
  headers['x-tern-pane']=opts.binding.pane
  headers['x-tern-connection']=opts.binding.connection
  headers['x-tern-generation']=String(opts.binding.generation)
 }
 const method=opts.method??(opts.body===undefined?'GET':'POST')
 return broker.fetch(new Request(broker.url+path,{method,headers,body:opts.body===undefined?undefined:JSON.stringify(opts.body)}))
}

async function configure(broker:Broker,binding:CoordinatorBinding,config:Config){
 const response=await request(broker,'/api/monitor',{token:broker.hostToken,body:{action:'configure',coordinatorId:binding.id,generation:binding.generation,config}})
 expect(response.status).toBe(200)
 return await response.json() as Snapshot
}

function policyUsage(broker:Broker,coordinatorId:string):Usage|undefined{
 const row=broker.store.db.query<{usage:string},[string]>('SELECT usage FROM monitor_policies WHERE coordinatorId=?').get(coordinatorId)
 return row?JSON.parse(row.usage) as Usage:undefined
}

function decisionRows(broker:Broker,coordinatorId?:string){
 return coordinatorId
  ?broker.store.db.query<Record<string,any>,[string]>('SELECT * FROM monitor_decisions WHERE coordinatorId=? ORDER BY rowid').all(coordinatorId)
  :broker.store.db.query<Record<string,any>,[]>('SELECT * FROM monitor_decisions ORDER BY rowid').all()
}

function monitorWakes(broker:Broker,coordinatorId:string){
 return broker.store.pendingWakesForCoordinator(coordinatorId).filter(wake=>wake.text.startsWith('[Monitor]'))
}

function eventCount(broker:Broker,coordinatorId:string){
 const row=broker.store.db.query<{n:number},[string]>('SELECT COUNT(*) AS n FROM monitor_events WHERE coordinatorId=?').get(coordinatorId)
 return row?.n??0
}

const tick=()=>{
 const {promise,resolve}=Promise.withResolvers<void>()
 setImmediate(resolve)
 return promise
}

async function until<T>(read:()=>T|undefined|false,label:string){
 const deadline=Date.now()+5000
 for(;;){
  const value=read()
  if(value)return value
  if(Date.now()>deadline)throw new Error(`Timed out waiting for ${label}`)
  await tick()
 }
}

test('delayed HTTP review after pause is discarded and resumed review delivers advice',async()=>{
 const {broker,binding}=await setup()
 const reviewer=startReviewer()
 reviewers.push(reviewer)
 reviewer.respond(findingResponse)
 const configured=await configure(broker,binding,httpConfig(reviewer.endpoint,{cadence:'manual',mode:'steer'}))
 expect(configured.state).toBe('active')
 expect((await request(broker,'/api/monitor/event',{binding,body:{kind:'intent',text:'Audit parser without changing tests',at:1000}})).status).toBe(200)
 reviewer.hold()
 const pending=request(broker,'/api/monitor/action',{binding,body:{action:'review',coordinatorId:binding.id,generation:binding.generation}})
 await until(()=>reviewer.calls.length===1,'HTTP review request')
 const paused=await request(broker,'/api/monitor/action',{binding,body:{action:'pause',coordinatorId:binding.id,generation:binding.generation}})
 expect(paused.status).toBe(200)
 expect((await paused.json() as Snapshot).state).toBe('paused')
 reviewer.release()
 const late=await pending
 expect(late.status).toBe(200)
 const lateSnapshot=await late.json() as Snapshot
 expect(lateSnapshot.state).toBe('paused')
 expect(lateSnapshot.history).toEqual([])
 await until(()=>policyUsage(broker,binding.id)?.calls===1,'cancelled review usage')
 expect(policyUsage(broker,binding.id)).toMatchObject({calls:1,tokens:0,cost:null,tokensUnknown:true,costUnknown:true})
 expect(decisionRows(broker,binding.id)).toHaveLength(0)
 expect(monitorWakes(broker,binding.id)).toHaveLength(0)
 const resumed=await request(broker,'/api/monitor/action',{binding,body:{action:'resume',coordinatorId:binding.id,generation:binding.generation}})
 expect(resumed.status).toBe(200)
 expect((await resumed.json() as Snapshot).state).toBe('active')
 const fresh=await request(broker,'/api/monitor/action',{binding,body:{action:'review',coordinatorId:binding.id,generation:binding.generation}})
 expect(fresh.status).toBe(200)
 await until(()=>decisionRows(broker,binding.id).length===1&&monitorWakes(broker,binding.id).length===1,'resumed review advice')
 const [decision]=decisionRows(broker,binding.id)
 expect(decision).toMatchObject({coordinatorId:binding.id,generation:binding.generation,rule:'drift',model:'reviewer'})
 const [wake]=monitorWakes(broker,binding.id)
 expect(wake).toMatchObject({coordinatorId:binding.id,kind:'wake_coordinator',status:'pending'})
 expect(wake.text.startsWith('[Monitor] drift: ')).toBe(true)
 await until(()=>decisionRows(broker,binding.id)[0]?.action==='queued','resumed delivery outcome')
})

test('delayed HTTP review from a displaced generation is discarded after takeover',async()=>{
 const {broker,binding}=await setup()
 const reviewer=startReviewer()
 reviewers.push(reviewer)
 reviewer.respond(findingResponse)
 await configure(broker,binding,httpConfig(reviewer.endpoint,{cadence:'manual',mode:'steer'}))
 expect((await request(broker,'/api/monitor/event',{binding,body:{kind:'intent',text:'Audit parser',at:1000}})).status).toBe(200)
 reviewer.hold()
 const pending=request(broker,'/api/monitor/action',{binding,body:{action:'review',coordinatorId:binding.id,generation:binding.generation}})
 await until(()=>reviewer.calls.length===1,'HTTP review request')
 const viewer=broker.attachCoordinator({pane:'pane-b',windowKey:'win-b',connection:crypto.randomUUID(),provider:'codex',sessionId:'session-a'})
 expect(viewer).toMatchObject({id:binding.id,readOnly:true})
 const taken=broker.attachCoordinator({pane:'pane-b',windowKey:'win-b',connection:viewer.connection,provider:'codex',sessionId:'session-a',takeover:true})
 expect(taken.id).toBe(binding.id)
 expect(taken.readOnly).toBe(false)
 expect(taken.generation).toBeGreaterThan(binding.generation)
 reviewer.release()
 const stale=await pending
 expect(stale.status).toBe(409)
 await tick()
 expect(decisionRows(broker,binding.id)).toHaveLength(0)
 expect(monitorWakes(broker,binding.id)).toHaveLength(0)
 const fresh=await request(broker,'/api/monitor/action',{binding:taken,body:{action:'review',coordinatorId:taken.id,generation:taken.generation}})
 expect(fresh.status).toBe(200)
 await until(()=>decisionRows(broker,taken.id).length===1&&monitorWakes(broker,taken.id).length===1,'takeover review advice')
 const [decision]=decisionRows(broker,taken.id)
 expect(decision).toMatchObject({coordinatorId:taken.id,generation:taken.generation,rule:'drift',model:'reviewer'})
 const [wake]=monitorWakes(broker,taken.id)
 expect(wake.pane).toBe(taken.pane)
 expect(wake.text.startsWith('[Monitor] drift: ')).toBe(true)
 await until(()=>decisionRows(broker,taken.id)[0]?.action==='queued','takeover delivery outcome')
})

test('delayed HTTP review is discarded when its scoped worker moves to another coordinator',async()=>{
 const {broker,dir,binding:source}=await setup()
 const target=broker.attachCoordinator({pane:'pane-t',windowKey:'win-t',connection:crypto.randomUUID(),provider:'codex',sessionId:'session-t',cwd:dir})
 const reviewer=startReviewer()
 reviewers.push(reviewer)
 reviewer.respond(findingResponse)
 const {worker_id,dispatch_id}=await broker.delegate({task:'Refactor parser',agent:'codex',cwd:dir},source)
 await configure(broker,source,httpConfig(reviewer.endpoint,{scope:'worker',workerId:worker_id,cadence:'continuous',mode:'steer'}))
 reviewer.hold()
 const event=await request(broker,'/api/monitor/event',{binding:source,body:{kind:'tool',tool:'Read',path:'src/parser.ts',status:'completed',key:'read-1',workerId:worker_id,dispatchId:dispatch_id,at:2000}})
 expect(event.status).toBe(200)
 await until(()=>reviewer.calls.length===1,'scoped HTTP review request')
 expect(broker.transferOwnership(source.id,target.id,false)).toEqual([worker_id])
 expect(broker.store.worker(worker_id)?.coordinatorId).toBe(target.id)
 reviewer.release()
 await until(()=>policyUsage(broker,source.id)?.calls===1,'late scoped review usage')
 await tick()
 expect(decisionRows(broker,source.id)).toHaveLength(0)
 expect(monitorWakes(broker,source.id)).toHaveLength(0)
 expect(decisionRows(broker,target.id)).toHaveLength(0)
 expect(monitorWakes(broker,target.id)).toHaveLength(0)
})

test('duplicate event is ignored without a second review or decision',async()=>{
 const {broker,binding}=await setup()
 const reviewer=startReviewer()
 reviewers.push(reviewer)
 reviewer.respond(findingResponse)
 await configure(broker,binding,httpConfig(reviewer.endpoint,{cadence:'checkpoints',mode:'steer'}))
 const event={kind:'compaction',text:'Context compacted after assignment',at:3000}
 const first=await request(broker,'/api/monitor/event',{binding,body:event})
 expect(first.status).toBe(200)
 expect(await first.json()).toEqual({block:false,enabled:true,mode:'steer'})
 await until(()=>reviewer.calls.length===1&&decisionRows(broker,binding.id).length===1&&monitorWakes(broker,binding.id).length===1,'first review')
 await until(()=>decisionRows(broker,binding.id)[0]?.action==='queued','first delivery')
 const second=await request(broker,'/api/monitor/event',{binding,body:{...event}})
 expect(second.status).toBe(200)
 expect(await second.json()).toEqual({block:false,enabled:true,mode:'steer'})
 await tick()
 await tick()
 expect(reviewer.calls).toHaveLength(1)
 expect(decisionRows(broker,binding.id)).toHaveLength(1)
 expect(monitorWakes(broker,binding.id)).toHaveLength(1)
 expect(eventCount(broker,binding.id)).toBe(1)
})

test('workerless sessions and detached history stay available through host routes',async()=>{
 const {broker,binding}=await setup()
 const reviewer=startReviewer()
 reviewers.push(reviewer)
 reviewer.respond(findingResponse)
 setEnv('TERN_MONITOR_TEST_API_KEY','monitor-test-secret')
 const initial=await request(broker,'/api/monitor',{token:broker.hostToken})
 expect(initial.status).toBe(200)
 const listed=await initial.json() as {sessions:Snapshot[]}
 const off=listed.sessions.find(session=>session.coordinatorId===binding.id)
 expect(off).toMatchObject({coordinatorId:binding.id,generation:binding.generation,pane:binding.pane,provider:'codex',workers:[],state:'off'})
 expect(off?.config).toBeUndefined()
 const configured=await configure(broker,binding,httpConfig(reviewer.endpoint,{mode:'advise',cadence:'manual',keyEnv:'TERN_MONITOR_TEST_API_KEY'}))
 expect(configured).toMatchObject({coordinatorId:binding.id,workers:[],state:'active'})
 expect(configured.config).toMatchObject({scope:'session',mode:'advise',cadence:'manual',backend:'http',model:'reviewer'})
 const current=await request(broker,'/api/monitor/current',{binding})
 expect(current.status).toBe(200)
 const currentSnapshot=await current.json() as Snapshot
 expect(currentSnapshot).toMatchObject({coordinatorId:binding.id,workers:[],state:'active'})
 expect(currentSnapshot.config).toMatchObject({backend:'http',model:'reviewer',mode:'advise'})
 expect(currentSnapshot.config?.endpoint).toBeUndefined()
 expect(currentSnapshot.config?.keyEnv).toBeUndefined()
 expect(JSON.stringify(currentSnapshot)).not.toContain(reviewer.endpoint)
 expect(JSON.stringify(currentSnapshot)).not.toContain('TERN_MONITOR_TEST_API_KEY')
 expect((await request(broker,'/api/monitor/event',{binding,body:{kind:'intent',text:'Audit parser without changing tests',at:4000}})).status).toBe(200)
 const review=await request(broker,'/api/monitor/action',{binding,body:{action:'review',coordinatorId:binding.id,generation:binding.generation}})
 expect(review.status).toBe(200)
 await until(()=>decisionRows(broker,binding.id).length===1&&decisionRows(broker,binding.id)[0]?.action==='pending','advise decision')
 expect(reviewer.calls[0].headers.authorization).toBe('Bearer monitor-test-secret')
 const [decision]=decisionRows(broker,binding.id)
 await tick()
 expect(monitorWakes(broker,binding.id)).toHaveLength(0)
 const send=await request(broker,'/api/monitor/action',{binding,body:{action:'send',coordinatorId:binding.id,generation:binding.generation,id:decision.id,text:'Review parser findings before completion',confirmed:true}})
 expect(send.status).toBe(200)
 expect((await send.json() as Snapshot).delivery).toBe('queued')
 await until(()=>monitorWakes(broker,binding.id).length===1&&decisionRows(broker,binding.id)[0]?.action==='queued','explicit send')
 const [wake]=monitorWakes(broker,binding.id)
 expect(wake.id).toBe(`monitor:${decision.id}`)
 expect(wake.text.startsWith('[Monitor] ')).toBe(true)
 expect(wake.text).toContain('Review parser findings before completion')
 const detached=await request(broker,'/api/coordinators/detach',{body:{pane:binding.pane,connection:binding.connection,generation:binding.generation}})
 expect(detached.status).toBe(200)
 expect(await detached.json()).toEqual({ok:true})
 const afterDetach=await request(broker,'/api/monitor',{token:broker.hostToken})
 expect(afterDetach.status).toBe(200)
 const detachedList=await afterDetach.json() as {sessions:Snapshot[]}
 const active=detachedList.sessions.find(session=>session.coordinatorId===binding.id)
 expect(active).toMatchObject({coordinatorId:binding.id,state:'active',workers:[]})
 expect(active?.history.map(item=>item.id)).toEqual([decision.id])
 expect(active?.config).toMatchObject({model:'reviewer',backend:'http'})
 const disabled=await request(broker,'/api/monitor',{token:broker.hostToken,body:{action:'disable',coordinatorId:binding.id,generation:active!.generation}})
 expect(disabled.status).toBe(200)
 const disabledSnapshot=await disabled.json() as Snapshot
 expect(disabledSnapshot).toMatchObject({coordinatorId:binding.id,state:'off'})
 expect(disabledSnapshot.config).toBeUndefined()
 expect(disabledSnapshot.history.map(item=>item.id)).toEqual([decision.id])
 const history=await request(broker,'/api/monitor',{token:broker.hostToken})
 expect(history.status).toBe(200)
 const historyList=await history.json() as {sessions:Snapshot[]}
 const retained=historyList.sessions.find(session=>session.coordinatorId===binding.id)
 expect(retained).toMatchObject({coordinatorId:binding.id,state:'off'})
 expect(retained?.history.map(item=>item.id)).toEqual([decision.id])
})

test('monitor routes enforce host, coordinator binding and worker capability separation',async()=>{
 const {broker,dir,binding,tokens}=await setup()
 const {worker_id,dispatch_id}=await broker.delegate({task:'Inspect parser',agent:'codex',cwd:dir},binding)
 const workerToken=tokens.get(worker_id)
 expect(workerToken).toBeTruthy()
 expect((await request(broker,'/api/monitor',{token:null})).status).toBe(401)
 expect((await request(broker,'/api/monitor',{token:broker.hostToken})).status).toBe(200)
 expect((await request(broker,'/api/monitor',{token:broker.token})).status).toBe(403)
 expect((await request(broker,'/api/monitor',{token:broker.token,body:{action:'configure',coordinatorId:binding.id,generation:binding.generation,config:httpConfig('http://127.0.0.1:9/v1/chat/completions')}})).status).toBe(403)
 expect((await request(broker,'/api/monitor/current',{token:broker.hostToken,binding})).status).toBe(403)
 expect((await request(broker,'/api/monitor/status',{token:broker.hostToken,binding})).status).toBe(403)
 expect((await request(broker,'/api/monitor/event',{token:broker.hostToken,binding,body:{kind:'intent',text:'x'}})).status).toBe(403)
 expect((await request(broker,'/api/monitor/action',{token:broker.hostToken,binding,body:{action:'pause',coordinatorId:binding.id,generation:binding.generation}})).status).toBe(403)
 expect((await request(broker,'/api/monitor/current',{binding})).status).toBe(200)
 expect((await request(broker,'/api/monitor/current',{token:broker.token})).status).toBe(400)
 const status=await request(broker,'/api/monitor/status',{binding})
 expect(status.status).toBe(200)
 expect(await status.json()).toEqual({enabled:false})
 for(const path of ['/api/monitor','/api/monitor/current','/api/monitor/action','/api/monitor/event','/api/monitor/status']){
  const response=await request(broker,path,{token:workerToken,binding,body:path==='/api/monitor'||path==='/api/monitor/action'||path==='/api/monitor/event'?{kind:'intent',text:'worker'}:undefined})
  expect(response.status).toBe(403)
 }
 const viewer=broker.attachCoordinator({pane:'pane-v',windowKey:'win-v',connection:crypto.randomUUID(),provider:'codex',sessionId:'session-a'})
 expect(viewer).toMatchObject({id:binding.id,readOnly:true})
 await configure(broker,binding,httpConfig('http://127.0.0.1:9/v1/chat/completions',{cadence:'manual'}))
 expect(await (await request(broker,'/api/monitor/status',{binding})).json()).toEqual({enabled:true,mode:'steer'})
 const viewerCurrent=await request(broker,'/api/monitor/current',{binding:viewer})
 expect(viewerCurrent.status).toBe(200)
 const viewerSnapshot=await viewerCurrent.json() as Snapshot
 expect(viewerSnapshot.coordinatorId).toBe(binding.id)
 expect(viewerSnapshot.config?.endpoint).toBeUndefined()
 expect(viewerSnapshot.config?.keyEnv).toBeUndefined()
 expect(await (await request(broker,'/api/monitor/status',{binding:viewer})).json()).toEqual({enabled:true,mode:'steer'})
 expect((await request(broker,'/api/monitor/action',{binding:viewer,body:{action:'pause',coordinatorId:viewer.id,generation:viewer.generation}})).status).toBe(403)
 expect((await request(broker,'/api/monitor/event',{binding:viewer,body:{kind:'intent',text:'read only'}})).status).toBe(403)
 expect((await request(broker,'/api/monitor/action',{binding,body:{action:'configure',coordinatorId:binding.id,generation:binding.generation,config:httpConfig('http://127.0.0.1:9/v1/chat/completions')}})).status).toBe(403)
 expect((await request(broker,'/api/monitor/action',{binding,body:{action:'pause',coordinatorId:'other',generation:binding.generation}})).status).toBe(403)
 expect((await request(broker,'/api/monitor/action',{binding,body:{action:'pause',coordinatorId:binding.id,generation:binding.generation+1}})).status).toBe(409)
 expect((await request(broker,'/api/monitor/event',{binding,body:{kind:'intent',text:'x',sessionId:'other-session'}})).status).toBe(403)
 expect((await request(broker,'/api/monitor/event',{binding,body:{kind:'intent',text:'x',sessionId:123}})).status).toBe(400)
 expect((await request(broker,'/api/monitor/event',{binding,body:{kind:'bogus',text:'x'}})).status).toBe(400)
 expect((await request(broker,'/api/monitor/event',{binding,body:{kind:'intent',text:'x',workerId:'w_missing'}})).status).toBe(403)
 expect((await request(broker,'/api/monitor/event',{binding,body:{kind:'intent',text:'x',dispatchId:'d_missing'}})).status).toBe(403)
 expect((await request(broker,'/api/monitor/event',{binding,body:{kind:'tool',tool:'Read',path:'src/a.ts',status:'completed',workerId:worker_id,dispatchId:'missing'}})).status).toBe(403)
 const other=broker.attachCoordinator({pane:'pane-o',windowKey:'win-o',connection:crypto.randomUUID(),provider:'codex',sessionId:'session-o',cwd:dir})
 const otherWorker=await broker.delegate({task:'Other work',agent:'codex',cwd:dir},other)
 expect((await request(broker,'/api/monitor/event',{binding,body:{kind:'intent',text:'x',workerId:otherWorker.worker_id}})).status).toBe(403)
 expect((await request(broker,'/api/monitor/event',{binding,body:{kind:'tool',tool:'Read',path:'src/a.ts',status:'completed',workerId:worker_id,dispatchId:dispatch_id}})).status).toBe(200)
})
