import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'
import type {Config,Snapshot,Usage} from '../src/overseer-types'
import type {CoordinatorBinding} from '../src/types'

import {acpConfig,localConfig,reviewer,tick} from './helpers/overseer-fixtures'

const config=acpConfig({scope:'session',mode:'steer',cadence:'manual',rules:['drift']})
const brokers:Broker[]=[]
const dirs:string[]=[]

afterEach(async()=>{
 try{
  for(const broker of brokers.splice(0))await broker.stop()
 }finally{
  for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})
 }
})

async function setup(){
 const dir=mkdtempSync(join(tmpdir(),'orch-overseer-int-'))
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
 const fake=reviewer(broker)
 fake.findings([{rule:'drift',message:'Worker drifted from the requested task',evidence:'assignment Review parser changes'}])
 return{broker,dir,binding,tokens,fake}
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
 const response=await request(broker,'/api/overseer',{token:broker.hostToken,body:{action:'configure',coordinatorId:binding.id,generation:binding.generation,config}})
 expect(response.status).toBe(200)
 return await response.json() as Snapshot
}

function policyUsage(broker:Broker,coordinatorId:string):Usage|undefined{
 const row=broker.store.db.query<{usage:string},[string]>('SELECT usage FROM overseer_policies WHERE coordinatorId=?').get(coordinatorId)
 return row?JSON.parse(row.usage) as Usage:undefined
}

function decisionRows(broker:Broker,coordinatorId?:string){
 return coordinatorId
  ?broker.store.db.query<Record<string,any>,[string]>('SELECT * FROM overseer_decisions WHERE coordinatorId=? ORDER BY rowid').all(coordinatorId)
  :broker.store.db.query<Record<string,any>,[]>('SELECT * FROM overseer_decisions ORDER BY rowid').all()
}

function overseerWakes(broker:Broker,coordinatorId:string){
 return broker.store.pendingWakesForCoordinator(coordinatorId).filter(wake=>wake.text.startsWith('[Overseer]'))
}

function eventCount(broker:Broker,coordinatorId:string){
 const row=broker.store.db.query<{n:number},[string]>('SELECT COUNT(*) AS n FROM overseer_events WHERE coordinatorId=?').get(coordinatorId)
 return row?.n??0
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

test('delayed ACP review after pause is discarded and resumed review delivers advice',async()=>{
 const {broker,binding,fake}=await setup()
 const configured=await configure(broker,binding,{...config,maxCalls:2})
 expect(configured.state).toBe('active')
 expect((await request(broker,'/api/overseer/event',{binding,body:{kind:'intent',text:'Audit parser without changing tests',at:1000}})).status).toBe(200)
 fake.hold(true)
 const pending=request(broker,'/api/overseer/action',{binding,body:{action:'review',coordinatorId:binding.id,generation:binding.generation}})
 await until(()=>fake.calls()===1,'ACP review request')
 const paused=await request(broker,'/api/overseer/action',{binding,body:{action:'pause',coordinatorId:binding.id,generation:binding.generation}})
 expect(paused.status).toBe(200)
 expect((await paused.json() as Snapshot).state).toBe('paused')
 fake.hold(false)
 fake.release()
 const late=await pending
 expect(late.status).toBe(200)
 const lateSnapshot=await late.json() as Snapshot
 expect(lateSnapshot.state).toBe('paused')
 expect(lateSnapshot.history).toEqual([])
 await until(()=>policyUsage(broker,binding.id)?.calls===1,'cancelled review usage')
 expect(policyUsage(broker,binding.id)).toMatchObject({calls:1,tokens:0,cost:null,tokensUnknown:true,costUnknown:true})
 expect(decisionRows(broker,binding.id)).toHaveLength(0)
 expect(overseerWakes(broker,binding.id)).toHaveLength(0)
 const resumed=await request(broker,'/api/overseer/action',{binding,body:{action:'resume',coordinatorId:binding.id,generation:binding.generation}})
 expect(resumed.status).toBe(200)
 expect((await resumed.json() as Snapshot).state).toBe('active')
 const fresh=await request(broker,'/api/overseer/action',{binding,body:{action:'review',coordinatorId:binding.id,generation:binding.generation}})
 expect(fresh.status).toBe(200)
 await until(()=>decisionRows(broker,binding.id).length===1&&overseerWakes(broker,binding.id).length===1,'resumed review advice')
 const [decision]=decisionRows(broker,binding.id)
 expect(decision).toMatchObject({coordinatorId:binding.id,generation:binding.generation,rule:'drift',model:config.model})
 expect(policyUsage(broker,binding.id)?.calls).toBe(2)
 expect(fake.calls()).toBe(2)
 const [wake]=overseerWakes(broker,binding.id)
 expect(wake).toMatchObject({coordinatorId:binding.id,kind:'wake_coordinator',status:'pending'})
 expect(wake.text.startsWith('[Overseer] drift: ')).toBe(true)
 await until(()=>decisionRows(broker,binding.id)[0]?.action==='queued','resumed delivery outcome')
})

test('delayed ACP review from a displaced generation is discarded after takeover',async()=>{
 const {broker,binding,fake}=await setup()
 await configure(broker,binding,config)
 expect((await request(broker,'/api/overseer/event',{binding,body:{kind:'intent',text:'Audit parser',at:1000}})).status).toBe(200)
 fake.hold(true)
 const pending=request(broker,'/api/overseer/action',{binding,body:{action:'review',coordinatorId:binding.id,generation:binding.generation}})
 await until(()=>fake.calls()===1,'ACP review request')
 const viewer=broker.attachCoordinator({pane:'pane-b',windowKey:'win-b',connection:crypto.randomUUID(),provider:'codex',sessionId:'session-a'})
 expect(viewer).toMatchObject({id:binding.id,readOnly:true})
 const taken=broker.attachCoordinator({pane:'pane-b',windowKey:'win-b',connection:viewer.connection,provider:'codex',sessionId:'session-a',takeover:true})
 expect(taken.id).toBe(binding.id)
 expect(taken.readOnly).toBe(false)
 expect(taken.generation).toBeGreaterThan(binding.generation)
 fake.hold(false)
 fake.release()
 const stale=await pending
 expect(stale.status).toBe(409)
 await tick()
 expect(decisionRows(broker,binding.id)).toHaveLength(0)
 expect(overseerWakes(broker,binding.id)).toHaveLength(0)
 const fresh=await request(broker,'/api/overseer/action',{binding:taken,body:{action:'review',coordinatorId:taken.id,generation:taken.generation}})
 expect(fresh.status).toBe(200)
 await until(()=>decisionRows(broker,taken.id).length===1&&overseerWakes(broker,taken.id).length===1,'takeover review advice')
 const [decision]=decisionRows(broker,taken.id)
 expect(decision).toMatchObject({coordinatorId:taken.id,generation:taken.generation,rule:'drift',model:config.model})
 const [wake]=overseerWakes(broker,taken.id)
 expect(wake.pane).toBe(taken.pane)
 expect(wake.text.startsWith('[Overseer] drift: ')).toBe(true)
 await until(()=>decisionRows(broker,taken.id)[0]?.action==='queued','takeover delivery outcome')
})

test('delayed ACP review is discarded when its scoped worker moves to another coordinator',async()=>{
 const {broker,dir,binding:source,fake}=await setup()
 const target=broker.attachCoordinator({pane:'pane-t',windowKey:'win-t',connection:crypto.randomUUID(),provider:'codex',sessionId:'session-t',cwd:dir})
 const {worker_id,dispatch_id}=await broker.delegate({task:'Refactor parser',agent:'codex',cwd:dir},source)
 await configure(broker,source,{...config,scope:'worker',workerId:worker_id,cadence:'continuous'})
 fake.hold(true)
 const event=await request(broker,'/api/overseer/event',{binding:source,body:{kind:'tool',tool:'Read',path:'src/parser.ts',status:'completed',key:'read-1',workerId:worker_id,dispatchId:dispatch_id,at:2000}})
 expect(event.status).toBe(200)
 await until(()=>fake.calls()===1,'scoped ACP review request')
 expect(broker.transferOwnership(source.id,target.id,false)).toEqual([worker_id])
 expect(broker.store.worker(worker_id)?.coordinatorId).toBe(target.id)
 fake.hold(false)
 fake.release()
 await until(()=>policyUsage(broker,source.id)?.calls===1,'late scoped review usage')
 await tick()
 expect(decisionRows(broker,source.id)).toHaveLength(0)
 expect(overseerWakes(broker,source.id)).toHaveLength(0)
 expect(decisionRows(broker,target.id)).toHaveLength(0)
 expect(overseerWakes(broker,target.id)).toHaveLength(0)
})

test('duplicate event is ignored without a second review or decision',async()=>{
 const {broker,binding,fake}=await setup()
 await configure(broker,binding,{...config,cadence:'checkpoints'})
 const event={kind:'compaction',text:'Context compacted after assignment',at:3000}
 const first=await request(broker,'/api/overseer/event',{binding,body:event})
 expect(first.status).toBe(200)
 expect(await first.json()).toEqual({block:false,enabled:true,mode:'steer'})
 await until(()=>fake.calls()===1&&decisionRows(broker,binding.id).length===1&&overseerWakes(broker,binding.id).length===1,'first review')
 await until(()=>decisionRows(broker,binding.id)[0]?.action==='queued','first delivery')
 const second=await request(broker,'/api/overseer/event',{binding,body:{...event}})
 expect(second.status).toBe(200)
 expect(await second.json()).toEqual({block:false,enabled:true,mode:'steer'})
 await tick()
 await tick()
 expect(fake.calls()).toBe(1)
 expect(decisionRows(broker,binding.id)).toHaveLength(1)
 expect(overseerWakes(broker,binding.id)).toHaveLength(1)
 expect(eventCount(broker,binding.id)).toBe(1)
})

test('completion cadence recovers on identical native replies across turns but ignores retries',async()=>{
 const {broker,binding}=await setup()
 await configure(broker,binding,localConfig({mode:'steer',cadence:'completion',rules:['benchmark-mismatch']}))
 const event=async(body:unknown)=>{
  expect((await request(broker,'/api/overseer/event',{binding,body})).status).toBe(200)
 }
 const decisions=()=>decisionRows(broker,binding.id)
 const run={kind:'tool',tool:'bash',status:'completed'}
 const first={kind:'completion',status:'stop',text:'Task done',key:crypto.randomUUID()}
 await event({kind:'intent',text:'Run benchmark parser',key:first.key})
 await event({...run,text:'run benchmark: tokenizer',key:'call-tokenizer'})
 await event(first)
 const {id}=await until(()=>decisions().find(d=>d.action==='queued'&&d.rule==='benchmark-mismatch'),'automatic benchmark correction')
 const [wake]=overseerWakes(broker,binding.id)
 expect(wake.id).toBe(`overseer:${id}`)
 const receipt={kind:'wake_delivered' as const,windowKey:binding.windowKey,ev:{wake_ids:[wake.id],pane:binding.pane,coordinatorId:binding.id,generation:binding.generation}}
 expect(broker.windowEvent(receipt,binding)).toBe(true)
 expect(decisions()).toMatchObject([{id,action:'injected'}])

 const second={...first,key:crypto.randomUUID()}
 expect((await request(broker,'/api/overseer/event',{binding,body:{kind:'intent',text:wake.text,key:second.key}})).status).toBe(400)
 await event({...run,text:'run benchmark: parser',key:'call-parser'})
 await event(first)
 expect(eventCount(broker,binding.id)).toBe(4)
 expect(decisions()).toMatchObject([{id,action:'injected'}])
 await event(second)
 await until(()=>decisions()[0]?.action==='recovered','automatic benchmark recovery')
 await event(second)
 broker.windowEvent(receipt,binding)
 expect(eventCount(broker,binding.id)).toBe(5)
 expect(decisions()).toMatchObject([{id,action:'recovered'}])
 expect(overseerWakes(broker,binding.id)).toEqual([])
})

test('workerless sessions and detached history stay available through host routes',async()=>{
 const {broker,binding,fake}=await setup()
 const initial=await request(broker,'/api/overseer',{token:broker.hostToken})
 expect(initial.status).toBe(200)
 const listed=await initial.json() as {sessions:Snapshot[]}
 const off=listed.sessions.find(session=>session.coordinatorId===binding.id)
 expect(off).toMatchObject({coordinatorId:binding.id,generation:binding.generation,pane:binding.pane,provider:'codex',workers:[],state:'off'})
 expect(off?.config).toBeUndefined()
 const configured=await configure(broker,binding,{...config,mode:'advise'})
 expect(configured).toMatchObject({coordinatorId:binding.id,workers:[],state:'active'})
 expect(configured.config).toMatchObject({scope:'session',mode:'advise',cadence:'manual',backend:'acp',model:config.model,agent:config.agent})
 const current=await request(broker,'/api/overseer/current',{binding})
 expect(current.status).toBe(200)
 const currentSnapshot=await current.json() as Snapshot
 expect(currentSnapshot).toMatchObject({coordinatorId:binding.id,workers:[],state:'active'})
 expect(currentSnapshot.config).toMatchObject({backend:'acp',model:config.model,agent:config.agent,mode:'advise'})
 expect((await request(broker,'/api/overseer/event',{binding,body:{kind:'intent',text:'Audit parser without changing tests',at:4000}})).status).toBe(200)
 const review=await request(broker,'/api/overseer/action',{binding,body:{action:'review',coordinatorId:binding.id,generation:binding.generation}})
 expect(review.status).toBe(200)
 await until(()=>decisionRows(broker,binding.id).length===1&&decisionRows(broker,binding.id)[0]?.action==='pending','advise decision')
 expect(fake.prompts[0]).toContain('Audit parser without changing tests')
 const [decision]=decisionRows(broker,binding.id)
 await tick()
 expect(overseerWakes(broker,binding.id)).toHaveLength(0)
 const send=await request(broker,'/api/overseer/action',{binding,body:{action:'send',coordinatorId:binding.id,generation:binding.generation,id:decision.id,text:'Review parser findings before completion',confirmed:true}})
 expect(send.status).toBe(200)
 expect((await send.json() as Snapshot).delivery).toBe('queued')
 await until(()=>overseerWakes(broker,binding.id).length===1&&decisionRows(broker,binding.id)[0]?.action==='queued','explicit send')
 const [wake]=overseerWakes(broker,binding.id)
 expect(wake.id).toBe(`overseer:${decision.id}`)
 expect(wake.text.startsWith('[Overseer] ')).toBe(true)
 expect(wake.text).toContain('Review parser findings before completion')
 const detached=await request(broker,'/api/coordinators/detach',{body:{pane:binding.pane,connection:binding.connection,generation:binding.generation}})
 expect(detached.status).toBe(200)
 expect(await detached.json()).toEqual({ok:true})
 const afterDetach=await request(broker,'/api/overseer',{token:broker.hostToken})
 expect(afterDetach.status).toBe(200)
 const detachedList=await afterDetach.json() as {sessions:Snapshot[]}
 const active=detachedList.sessions.find(session=>session.coordinatorId===binding.id)
 expect(active).toMatchObject({coordinatorId:binding.id,state:'active',workers:[]})
 expect(active?.history.map(item=>item.id)).toEqual([decision.id])
 expect(active?.config).toMatchObject({model:config.model,backend:'acp'})
 const disabled=await request(broker,'/api/overseer',{token:broker.hostToken,body:{action:'disable',coordinatorId:binding.id,generation:active!.generation}})
 expect(disabled.status).toBe(200)
 const disabledSnapshot=await disabled.json() as Snapshot
 expect(disabledSnapshot).toMatchObject({coordinatorId:binding.id,state:'off'})
 expect(disabledSnapshot.config).toBeUndefined()
 expect(disabledSnapshot.history.map(item=>item.id)).toEqual([decision.id])
 const history=await request(broker,'/api/overseer',{token:broker.hostToken})
 expect(history.status).toBe(200)
 const historyList=await history.json() as {sessions:Snapshot[]}
 const retained=historyList.sessions.find(session=>session.coordinatorId===binding.id)
 expect(retained).toMatchObject({coordinatorId:binding.id,state:'off'})
 expect(retained?.history.map(item=>item.id)).toEqual([decision.id])
})

test('overseer routes enforce host, coordinator binding and worker capability separation',async()=>{
 const {broker,dir,binding,tokens}=await setup()
 const {worker_id,dispatch_id}=await broker.delegate({task:'Inspect parser',agent:'codex',cwd:dir},binding)
 const workerToken=tokens.get(worker_id)
 expect(workerToken).toBeTruthy()
 expect((await request(broker,'/api/overseer',{token:broker.token,body:{action:'configure',coordinatorId:binding.id,generation:binding.generation,config}})).status).toBe(403)
 const status=await request(broker,'/api/overseer/status',{binding})
 expect(status.status).toBe(200)
 expect(await status.json()).toEqual({enabled:false})
 for(const path of ['/api/overseer','/api/overseer/current','/api/overseer/action','/api/overseer/event','/api/overseer/status']){
  const response=await request(broker,path,{token:workerToken,binding,body:path==='/api/overseer'||path==='/api/overseer/action'||path==='/api/overseer/event'?{kind:'intent',text:'worker'}:undefined})
  expect(response.status).toBe(403)
 }
 const viewer=broker.attachCoordinator({pane:'pane-v',windowKey:'win-v',connection:crypto.randomUUID(),provider:'codex',sessionId:'session-a'})
 expect(viewer).toMatchObject({id:binding.id,readOnly:true})
 await configure(broker,binding,config)
 expect(await (await request(broker,'/api/overseer/status',{binding})).json()).toEqual({enabled:true,mode:'steer'})
 const viewerCurrent=await request(broker,'/api/overseer/current',{binding:viewer})
 expect(viewerCurrent.status).toBe(200)
 const viewerSnapshot=await viewerCurrent.json() as Snapshot
 expect(viewerSnapshot.coordinatorId).toBe(binding.id)
 expect(viewerSnapshot.config).toMatchObject({backend:'acp',model:config.model,mode:'steer'})
 expect(await (await request(broker,'/api/overseer/status',{binding:viewer})).json()).toEqual({enabled:true,mode:'steer'})
 expect((await request(broker,'/api/overseer/action',{binding:viewer,body:{action:'pause',coordinatorId:viewer.id,generation:viewer.generation}})).status).toBe(403)
 expect((await request(broker,'/api/overseer/event',{binding:viewer,body:{kind:'intent',text:'read only'}})).status).toBe(403)
 expect((await request(broker,'/api/overseer/action',{binding,body:{action:'configure',coordinatorId:binding.id,generation:binding.generation,config}})).status).toBe(403)
 expect((await request(broker,'/api/overseer/action',{binding,body:{action:'pause',coordinatorId:'other',generation:binding.generation}})).status).toBe(403)
 expect((await request(broker,'/api/overseer/event',{binding,body:{kind:'intent',text:'x',sessionId:123}})).status).toBe(400)
 expect((await request(broker,'/api/overseer/event',{binding,body:{kind:'tool',tool:'Read',path:'src/a.ts',status:'completed',workerId:worker_id,dispatchId:'missing'}})).status).toBe(403)
 expect((await request(broker,'/api/overseer/event',{binding,body:{kind:'tool',tool:'Read',path:'src/a.ts',status:'completed',workerId:worker_id,dispatchId:dispatch_id}})).status).toBe(200)
})
