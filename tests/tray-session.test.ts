import {expect,test} from 'bun:test'
import {TraySession} from '../src/tray-session'
import type {CoordinatorBinding} from '../src/types'

async function until(condition:()=>boolean){
 const deadline=Date.now()+3000
 while(!condition()){
  if(Date.now()>deadline)throw new Error('tray condition timed out')
  await Bun.sleep(5)
 }
}

function fixture(grace=9000,managed=true){
 const route={pane:'1',windowKey:'window',connection:'launch',provider:'omp'}
 const binding:CoordinatorBinding={...route,id:'one',sessionId:'first',generation:1,readOnly:false}
 const resets:boolean[]=[],snapshots:string[][]=[],errors:unknown[]=[],detached:unknown[]=[]
 const pending=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
 let stream!:ReadableStreamDefaultController<Uint8Array>
 const state={lookup:200,status:200,mode:200,model:200,attempts:0,silent:false}
 const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  const {pathname}=new URL(req.url)
  if(pathname==='/api/coordinators/current')return Response.json(binding,{status:state.lookup})
  if(pathname==='/api/panes/1/mode')return new Response(null,{status:state.mode})
  if(pathname==='/api/panes/1/model')return new Response(null,{status:state.model})
  if(pathname==='/api/coordinators/detach'){
   detached.push(await req.json())
   return Response.json({ok:true})
  }
  if(pathname==='/pending'){
   pending.resolve()
   await release.promise
   return Response.json({ok:true})
  }
  if(pathname!=='/tray/stream')return new Response(null,{status:404})
  state.attempts++
  if(state.status!==200)return new Response(null,{status:state.status})
  return new Response(new ReadableStream<Uint8Array>({start(controller){
   stream=controller
   const workers=[{id:'worker-'+state.attempts}]
   const packet=state.silent?'\n':JSON.stringify({type:'snapshot',binding:managed?binding:undefined,workers})+'\n'
   stream.enqueue(new TextEncoder().encode(packet))
  }}))
 }})
 const tray=new TraySession({...route,provider:managed?route.provider:undefined},async()=>({url:server.url.origin,token:'fixture'}),()=>'.',
  transcript=>resets.push(transcript),message=>{
   if(message.type==='snapshot')snapshots.push(message.workers!.map(w=>w.id))
  },error=>errors.push(error),grace)
 tray.start()
 return {tray,state,binding,resets,snapshots,errors,detached,pending:pending.promise,drop:()=>stream.close(),
  async stop(){
   release.resolve()
   try{await tray.close(false)}finally{await server.stop(true)}
  }}
}

test('a brief drop cancels old requests but replaces the full snapshot without clearing cards',async()=>{
 const f=fixture(800)
 try{
  await until(()=>f.snapshots.length===1)
  const old=f.tray.request('/pending',{},true)
  await f.pending
  f.drop()
  expect(await old).toBeUndefined()
  expect(f.tray.readOnly).toBe(true)
  await until(()=>f.snapshots.length===2)
  expect(f.snapshots).toEqual([['worker-1'],['worker-2']])
  expect(f.tray.readOnly).toBe(false)
  expect((await f.tray.request('/api/coordinators/current',undefined,true))?.ok).toBe(true)
  await Bun.sleep(850)
  expect(f.resets).toEqual([])
  expect(f.errors).toEqual([])
 }finally{await f.stop()}
})

test('failed retries do not extend the grace period or reset the tray twice',async()=>{
 const f=fixture(500)
 try{
  await until(()=>f.snapshots.length===1)
  f.state.status=503
  f.drop()
  await until(()=>f.errors.length===1)
  expect(f.resets).toEqual([])
  await until(()=>f.errors.length===2)
  expect(f.resets).toEqual([false])
  f.state.status=200
  await until(()=>f.snapshots.length===2)
  expect(f.resets).toEqual([false])
  expect(f.tray.readOnly).toBe(false)
 }finally{await f.stop()}
})

test('a reconnect with only a heartbeat cannot keep a stale snapshot alive',async()=>{
 const f=fixture(550)
 try{
  await until(()=>f.snapshots.length===1)
  f.state.silent=true
  f.drop()
  await until(()=>f.state.attempts===2)
  await until(()=>f.resets.length>0)
  expect(f.resets).toEqual([false])
  expect(f.tray.readOnly).toBe(true)
 }finally{await f.stop()}
})

test('unmanaged tray drops expire and restore the request scope on reconnect',async()=>{
 const f=fixture(100,false)
 try{
  await until(()=>f.snapshots.length===1)
  f.drop()
  await until(()=>f.resets.length===1)
  await until(()=>f.snapshots.length===2)
  expect(f.resets).toEqual([false])
  expect((await f.tray.request('/api/panes/1/mode',{mode:'auto'}))?.ok).toBe(true)
 }finally{await f.stop()}
})

for(const [setting,status] of [['mode',409],['model',403]] as const){
 test(`live ${setting} rejection ${status} invalidates the stream and cancels outstanding requests`,async()=>{
  const f=fixture()
  try{
   await until(()=>f.snapshots.length===1)
   const pending=f.tray.request('/pending')
   await f.pending
   f.state[setting]=status
   if(setting==='mode')f.tray.setMode('auto')
   else f.tray.setModel('new-model')
   await until(()=>f.resets.length===1)
   expect(f.tray.readOnly).toBe(true)
   expect(await pending).toBeUndefined()
   f.state[setting]=200
   await until(()=>f.snapshots.length===2)
   expect(f.resets).toEqual([false])
   expect(f.tray.readOnly).toBe(false)
  }finally{await f.stop()}
 })
}

for(const [stage,status] of [['lookup',409],['status',403],['mode',409]] as const){
 test(`reconnect rejection ${status} at ${stage} clears the tray before grace expiry`,async()=>{
  const f=fixture()
  try{
   await until(()=>f.snapshots.length===1)
   f.state[stage]=status
   f.drop()
   await until(()=>f.tray.readOnly)
   if(stage==='mode')f.tray.setMode('auto')
   await until(()=>f.errors.length>0)
   expect(f.resets).toEqual([false])
   expect(f.tray.readOnly).toBe(true)
   f.state[stage]=200
   await until(()=>f.snapshots.length===2)
   expect(f.resets).toEqual([false])
  }finally{await f.stop()}
 })
}

test('a new generation clears cards and a new session also clears the transcript',async()=>{
 const f=fixture()
 try{
  await until(()=>f.snapshots.length===1)
  f.binding.generation++
  f.drop()
  await until(()=>f.snapshots.length===2)
  expect(f.resets).toEqual([false])
  Object.assign(f.binding,{id:'two',sessionId:'second',generation:3})
  f.drop()
  await until(()=>f.snapshots.length===3)
  expect(f.resets).toEqual([false,true])
 }finally{await f.stop()}
})

test('close cancels reconnect and pending expiry and detaches once',async()=>{
 const f=fixture(150)
 try{
  await until(()=>f.snapshots.length===1)
  f.drop()
  await until(()=>f.tray.readOnly)
  await Promise.all([f.tray.close(true),f.tray.close(false)])
  await Bun.sleep(300)
  expect(f.state.attempts).toBe(1)
  expect(f.detached).toEqual([{pane:'1',connection:'launch',generation:1,retire:true}])
  expect(f.resets).toEqual([])
  expect(f.errors).toEqual([])
 }finally{await f.stop()}
})

test('close aborts the live stream and pending requests without scheduling expiry',async()=>{
 const f=fixture(50)
 try{
  await until(()=>f.snapshots.length===1)
  const old=f.tray.request('/pending')
  await f.pending
  await f.tray.close(false)
  expect(await old).toBeUndefined()
  await Bun.sleep(100)
  expect(f.detached).toEqual([{pane:'1',connection:'launch',generation:1}])
  expect(f.resets).toEqual([])
  expect(f.errors).toEqual([])
 }finally{await f.stop()}
})

function transportFixture(provider:string|undefined,options:{current?:CoordinatorBinding;wakes?:unknown[];hostToken?:string;decision?:()=>Promise<Response>|Response}={}){
 const route={pane:'1',windowKey:'window',connection:'launch',...(provider===undefined?{}:{provider})}
 const binding:CoordinatorBinding={pane:'1',windowKey:'window',connection:'launch',provider:provider??'omp',id:'one',sessionId:'first',generation:1,readOnly:false}
 const attachBodies:Record<string,unknown>[]=[],streams:string[]=[],streamHeaders:Record<string,string>[]=[],decisionRequests:{headers:Record<string,string>;body:unknown}[]=[],messages:Record<string,any>[]=[],resets:boolean[]=[],errors:unknown[]=[]
 const state={current:options.current,attachBinding:binding,wakes:options.wakes??[] as unknown[]}
 const encoder=new TextEncoder()
 let stream:ReadableStreamDefaultController<Uint8Array>|undefined
 const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  const url=new URL(req.url)
  if(url.pathname==='/api/coordinators/current')return state.current?Response.json(state.current):new Response(null,{status:404})
  if(url.pathname==='/api/coordinators/attach'){
   attachBodies.push(await req.json() as Record<string,unknown>)
   return Response.json(state.attachBinding)
  }
  if(url.pathname==='/api/coordinators/detach')return Response.json({ok:true})
  if(url.pathname==='/api/remote/decision'){
   decisionRequests.push({headers:Object.fromEntries(req.headers),body:await req.json()})
   return options.decision?await options.decision():Response.json({ok:true})
  }
  if(url.pathname!=='/tray/stream')return new Response(null,{status:404})
  streams.push(url.search)
  streamHeaders.push(Object.fromEntries(req.headers))
  return new Response(new ReadableStream<Uint8Array>({start(controller){
   stream=controller
   controller.enqueue(encoder.encode(JSON.stringify({type:'snapshot',binding:provider===undefined?undefined:state.attachBinding,wakes:state.wakes})+'\n'))
  }}))
 }})
 const tray=new TraySession(route,async()=>({url:server.url.origin,token:'fixture',...(options.hostToken?{hostToken:options.hostToken}:{})}),()=>'.',
  transcript=>resets.push(transcript),message=>messages.push(message),error=>errors.push(error))
 return {tray,binding,state,attachBodies,streams,streamHeaders,decisionRequests,messages,resets,errors,
  send:(message:unknown)=>stream?.enqueue(encoder.encode(JSON.stringify(message)+'\n')),
  drop:()=>stream?.close(),
  async stop(){
   try{await tray.close(false)}finally{await server.stop(true)}
  }}
}

test('managed ACP attaches with acpWakes and streams on the tray with acpWakes=1',async()=>{
 const f=transportFixture('codex')
 try{
  f.tray.switchTo('first')
  f.tray.start()
  await until(()=>f.messages.some(m=>m.type==='snapshot'))
  expect(f.attachBodies).toHaveLength(1)
  expect(f.attachBodies[0]).toMatchObject({pane:'1',connection:'launch',provider:'codex',sessionId:'first',acpWakes:true})
  expect(new URLSearchParams(f.streams[0]).get('acpWakes')).toBe('1')
  const snapshot=f.messages.find(m=>m.type==='snapshot')!
  expect(snapshot.binding).toMatchObject({id:'one',generation:1})
  expect(snapshot.wakes).toEqual([])
  expect(f.errors).toEqual([])
 }finally{await f.stop()}
})

test('AGY reattaches with its last live mode after a broker disconnect',async()=>{
 const f=transportFixture('agy')
 try{
  f.tray.switchTo('first')
  f.tray.setMode('auto')
  f.tray.start()
  await until(()=>f.messages.some(m=>m.type==='snapshot'))
  f.drop()
  await until(()=>f.attachBodies.length===2)
  expect(f.attachBodies[1]).toMatchObject({sessionId:'first',mode:'auto'})
 }finally{await f.stop()}
})

test('managed omp and unmanaged trays never opt into acpWakes',async()=>{
 for(const provider of ['omp',undefined] as const){
  const f=transportFixture(provider)
  try{
   f.tray.start()
   await until(()=>f.messages.some(m=>m.type==='snapshot'))
   expect(new URLSearchParams(f.streams[0]).has('acpWakes')).toBe(false)
   if(provider==='omp'){
    expect(f.attachBodies).toHaveLength(1)
    expect(f.attachBodies[0]).not.toHaveProperty('acpWakes')
    expect(f.attachBodies[0]).toMatchObject({provisionalOnly:true})
   }else expect(f.attachBodies).toEqual([])
  }finally{await f.stop()}
 }
})

test('a matching current binding still re-registers acpWakes after a broker restart',async()=>{
 const current:CoordinatorBinding={pane:'1',windowKey:'window',connection:'launch',provider:'codex',id:'one',generation:1,readOnly:false}
 const f=transportFixture('codex',{current})
 f.state.attachBinding=current
 try{
  f.tray.start()
  await until(()=>f.messages.filter(m=>m.type==='snapshot').length===1)
  expect(f.attachBodies).toHaveLength(1)
  expect(f.attachBodies[0]).toMatchObject({acpWakes:true,windowKey:'window'})
  f.drop()
  await until(()=>f.messages.filter(m=>m.type==='snapshot').length===2)
  expect(f.attachBodies).toHaveLength(2)
  expect(f.attachBodies[1]).toMatchObject({acpWakes:true,windowKey:'window'})
  expect(f.resets).toEqual([])
  expect(f.errors).toEqual([])
 }finally{await f.stop()}
})

test('ACP snapshots and updates carry the active binding and only matching wakes',async()=>{
 const wake=(id:string,overrides:Record<string,unknown>={})=>({id,pane:'1',coordinatorId:'one',generation:1,text:id,...overrides})
 const f=transportFixture('codex')
 try{
  f.tray.switchTo('first')
  f.tray.start()
  await until(()=>f.messages.some(m=>m.type==='snapshot'))
  f.send({type:'snapshot',binding:f.binding,wakes:[wake('keep'),wake('stale',{generation:0}),wake('other',{coordinatorId:'two'}),wake('pane',{pane:'2'})]})
  await until(()=>f.messages.filter(m=>m.type==='snapshot').length===2)
  const snapshot=f.messages.filter(m=>m.type==='snapshot')[1]!
  expect(snapshot.binding).toEqual(f.binding)
  expect(snapshot.wakes.map((w:{id:string})=>w.id)).toEqual(['keep'])

  f.send({type:'update',wakes:[wake('keep'),wake('stale',{generation:0})]})
  await until(()=>f.messages.some(m=>m.type==='update'&&!m.marker))
  const update=f.messages.find(m=>m.type==='update'&&!m.marker)!
  expect(update.binding).toEqual(f.binding)
  expect(update.wakes.map((w:{id:string})=>w.id)).toEqual(['keep'])

  f.send({type:'wake_coordinator',wake:wake('live')})
  f.send({type:'wake_coordinator',wake:wake('stale',{generation:0})})
  f.send({type:'cancel_wake',wake:wake('live')})
  f.send({type:'cancel_wake',wake:wake('other',{coordinatorId:'two'})})
  f.send({type:'update',marker:1})
  await until(()=>f.messages.some(m=>m.marker===1))
  expect(f.messages.filter(m=>m.type==='wake_coordinator').map(m=>m.wake.id)).toEqual(['live'])
  expect(f.messages.filter(m=>m.type==='cancel_wake').map(m=>m.wake.id)).toEqual(['live'])
 }finally{await f.stop()}
})

test('read-only takeover and reconnect drop stale ACP wakes and cancels',async()=>{
 const wake=(id:string,generation:number)=>({id,pane:'1',coordinatorId:'one',generation,text:id})
 const f=transportFixture('codex')
 try{
  f.tray.switchTo('first')
  f.tray.start()
  await until(()=>f.messages.some(m=>m.type==='snapshot'))
  const readOnly={...f.binding,generation:2,readOnly:true}
  f.send({type:'update',binding:readOnly,wakes:[wake('old',1),wake('ro',2)]})
  await until(()=>f.messages.some(m=>m.type==='update'))
  expect(f.tray.readOnly).toBe(true)
  const takeover=f.messages.find(m=>m.type==='update')!
  expect(takeover.binding).toEqual(readOnly)
  expect(takeover.wakes).toEqual([])

  f.state.current=readOnly
  f.state.attachBinding=readOnly
  f.state.wakes=[wake('old',1),wake('ro',2)]
  f.drop()
  await until(()=>f.messages.filter(m=>m.type==='snapshot').length===2)
  const readOnlySnapshot=f.messages.filter(m=>m.type==='snapshot')[1]!
  expect(readOnlySnapshot.binding).toEqual(readOnly)
  expect(readOnlySnapshot.wakes).toEqual([])
  f.send({type:'wake_coordinator',wake:wake('ro',2)})
  f.send({type:'cancel_wake',wake:wake('ro',2)})
  f.send({type:'update',marker:1})
  await until(()=>f.messages.some(m=>m.marker===1))
  expect(f.messages.filter(m=>m.type==='wake_coordinator'||m.type==='cancel_wake')).toEqual([])

  const writable={...f.binding,generation:3,readOnly:false}
  f.state.current=writable
  f.state.attachBinding=writable
  f.state.wakes=[wake('old',2),wake('live',3)]
  f.drop()
  await until(()=>f.messages.filter(m=>m.type==='snapshot').length===3)
  const writableSnapshot=f.messages.filter(m=>m.type==='snapshot')[2]!
  expect(writableSnapshot.binding).toEqual(writable)
  expect(writableSnapshot.wakes.map((w:{id:string})=>w.id)).toEqual(['live'])
  f.send({type:'wake_coordinator',wake:wake('old',2)})
  f.send({type:'wake_coordinator',wake:wake('live',3)})
  f.send({type:'cancel_wake',wake:wake('old',2)})
  f.send({type:'cancel_wake',wake:wake('live',3)})
  f.send({type:'update',marker:2})
  await until(()=>f.messages.some(m=>m.marker===2))
  expect(f.messages.filter(m=>m.type==='wake_coordinator').map(m=>m.wake.id)).toEqual(['live'])
  expect(f.messages.filter(m=>m.type==='cancel_wake').map(m=>m.wake.id)).toEqual(['live'])
  expect(f.errors).toEqual([])
 }finally{await f.stop()}
})

test('managed trusted tray streams and decides remote approvals with host auth only',async()=>{
 for(const provider of ['codex','omp'] as const){
  const f=transportFixture(provider,{hostToken:'host-secret'})
  try{
   f.tray.switchTo('first')
   f.tray.start()
   await until(()=>f.messages.some(m=>m.type==='snapshot'))
   const baseline=f.resets.slice()
   const query=new URLSearchParams(f.streams[0])
   expect(query.has('token')).toBe(false)
   expect(query.get('pane')).toBe('1')
   expect(query.get('windowKey')).toBe('window')
   expect(query.get('connection')).toBe('launch')
   expect(query.get('generation')).toBe('1')
   expect(f.streamHeaders[0].authorization).toBe('Bearer host-secret')
   expect(f.streamHeaders[0]['x-tern-remote-approvals']).toBe('1')
   expect(f.streamHeaders[0]['x-tern-pane']).toBe('1')
   expect(f.streamHeaders[0]['x-tern-connection']).toBe('launch')
   expect(f.streamHeaders[0]['x-tern-generation']).toBe('1')
   const approval={requestId:'req-1',host:'laptop',projectRoot:'/project',provider,detail:'exact detail\nsecond line',onceOnly:false,expiresAt:Date.now()+60000}
   f.send({type:'update',binding:f.binding,remoteApproval:approval})
   await until(()=>f.messages.some(m=>m.remoteApproval?.requestId==='req-1'))
   expect(f.messages.find(m=>m.remoteApproval?.requestId==='req-1')!.remoteApproval).toEqual(approval)
   expect(await f.tray.remoteDecision('req-1','session')).toBe(true)
   expect(f.decisionRequests).toHaveLength(1)
   const request=f.decisionRequests[0]
   expect(request.body).toEqual({requestId:'req-1',decision:'session'})
   expect(request.headers.authorization).toBe('Bearer host-secret')
   expect(request.headers['x-tern-pane']).toBe('1')
   expect(request.headers['x-tern-connection']).toBe('launch')
   expect(request.headers['x-tern-generation']).toBe('1')
   expect(request.headers['x-tern-remote-approvals']).toBeUndefined()
   expect(JSON.stringify(request.headers)).not.toContain('fixture')
   expect(JSON.stringify(request.body)).not.toContain('host-secret')
   f.send({type:'update',binding:f.binding,remoteApproval:null})
   await until(()=>f.messages.some(m=>m.remoteApproval===null))
   expect(f.resets).toEqual(baseline)
   expect(f.errors).toEqual([])
  }finally{await f.stop()}
 }
})

test('ordinary tray transport ignores remote approvals and refuses decisions',async()=>{
 for(const [provider,hostToken] of [['codex',undefined],[undefined,'host-secret']] as const){
  const f=transportFixture(provider,hostToken?{hostToken}:{})
  try{
   if(provider)f.tray.switchTo('first')
   f.tray.start()
   await until(()=>f.messages.some(m=>m.type==='snapshot'))
   const query=new URLSearchParams(f.streams[0])
   expect(query.get('token')).toBe('fixture')
   expect(f.streamHeaders[0].authorization).toBe('Bearer fixture')
   expect(f.streamHeaders[0]['x-tern-remote-approvals']).toBeUndefined()
   expect(JSON.stringify(f.streamHeaders[0])).not.toContain('host-secret')
   const approval={requestId:'req-1',host:'laptop',projectRoot:'/project',provider:provider??'omp',detail:'exact',onceOnly:false,expiresAt:Date.now()+60000}
   f.send({type:'update',...(provider?{binding:f.binding}:{}),remoteApproval:approval})
   await until(()=>f.messages.some(m=>m.type==='update'))
   expect('remoteApproval' in f.messages.find(m=>m.type==='update')!).toBe(false)
   expect(await f.tray.remoteDecision('req-1','once')).toBe(false)
   expect(f.decisionRequests).toEqual([])
  }finally{await f.stop()}
 }
})

test('stream disconnect clears active approval immediately and a stale binding resets it',async()=>{
 const f=transportFixture('codex',{hostToken:'host-secret'})
 try{
  f.tray.switchTo('first')
  f.tray.start()
  await until(()=>f.messages.some(m=>m.type==='snapshot'))
  const baseline=f.resets.slice()
  const approval={requestId:'req-1',host:'laptop',projectRoot:'/project',provider:'codex',detail:'exact',onceOnly:false,expiresAt:Date.now()+60000}
  f.send({type:'update',binding:f.binding,remoteApproval:approval})
  await until(()=>f.messages.some(m=>m.remoteApproval?.requestId==='req-1'))
  f.drop()
  await until(()=>f.messages.some(m=>m.remoteApproval===null))
  expect(f.resets).toEqual(baseline)
  expect(await f.tray.remoteDecision('req-1','once')).toBe(false)
  expect(f.decisionRequests).toEqual([])
  await until(()=>f.messages.filter(m=>m.type==='snapshot').length===2)
  f.send({type:'update',binding:f.binding,remoteApproval:{...approval,requestId:'req-2'}})
  await until(()=>f.messages.some(m=>m.remoteApproval?.requestId==='req-2'))
  f.send({type:'snapshot',binding:{...f.binding,generation:2},remoteApproval:{...approval,requestId:'req-3'}})
  await until(()=>f.messages.some(m=>m.binding?.generation===2))
  expect(f.resets.slice(baseline.length)).toEqual([false])
  expect(f.messages.filter(m=>m.remoteApproval===null).length).toBeGreaterThanOrEqual(1)
  expect(f.messages.at(-1)!.remoteApproval?.requestId).toBe('req-3')
  expect(f.errors).toEqual([])
 }finally{await f.stop()}
})

test('remote decisions reject broad onceOnly choices and never retry stale submissions',async()=>{
 const gate=Promise.withResolvers<void>()
 const f=transportFixture('codex',{hostToken:'host-secret',decision:async()=>{await gate.promise;return Response.json({ok:true})}})
 try{
  f.tray.switchTo('first')
  f.tray.start()
  await until(()=>f.messages.some(m=>m.type==='snapshot'))
  const approval={requestId:'req-once',host:'laptop',projectRoot:'/project',provider:'codex',detail:'exact',onceOnly:true,expiresAt:Date.now()+60000}
  f.send({type:'update',binding:f.binding,remoteApproval:approval})
  await until(()=>f.messages.some(m=>m.remoteApproval?.requestId==='req-once'))
  expect(await f.tray.remoteDecision('req-once','session')).toBe(false)
  expect(await f.tray.remoteDecision('req-once','project')).toBe(false)
  expect(f.decisionRequests).toEqual([])
  f.send({type:'update',binding:f.binding,remoteApproval:{...approval,requestId:'req-expired',expiresAt:Date.now()-1}})
  await until(()=>f.messages.some(m=>m.remoteApproval?.requestId==='req-expired'))
  expect(await f.tray.remoteDecision('req-expired','once')).toBe(false)
  expect(f.decisionRequests).toEqual([])
  f.send({type:'update',binding:f.binding,remoteApproval:approval})
  await until(()=>f.messages.at(-1)?.remoteApproval?.requestId==='req-once')
  const pending=f.tray.remoteDecision('req-once','once')
  await until(()=>f.decisionRequests.length===1)
  f.send({type:'snapshot',binding:{...f.binding,generation:2}})
  await until(()=>f.messages.some(m=>m.binding?.generation===2))
  gate.resolve()
  expect(await pending).toBe(false)
  expect(f.decisionRequests).toHaveLength(1)
  expect(f.decisionRequests[0].body).toEqual({requestId:'req-once',decision:'once'})
  expect(f.decisionRequests[0].headers['x-tern-generation']).toBe('1')
 }finally{await f.stop()}
})
