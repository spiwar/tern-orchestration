import {expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'
import {sendPeerMessage} from '../src/peer-messaging'
import {TraySession} from '../src/tray-session'
import {foregroundJobs} from '../src/background-jobs'
import {TspProxy,apc,createTrayBridge} from '../src/tsp-proxy'
import type {CoordinatorBinding,TrayWorkerSnapshot} from '../src/types'

type RecordedRequest={path:string;body:any}

interface StreamHandle{events:any[];wait:(predicate:(event:any)=>boolean)=>Promise<any>;close:()=>Promise<void>}

interface BrokerEnv{
 broker:Broker
 dir:string
 clients:{close:()=>Promise<void>}[]
 streams:{close:()=>Promise<void>}[]
 close:()=>Promise<void>
}

interface ClientOptions{pane:string;windowKey?:string;provider?:string;sessionId?:string;promptSink?:boolean}

interface Client{
 route:{pane:string;windowKey:string;connection:string;provider:string}
 writes:string[]
 messages:any[]
 requests:RecordedRequest[]
 tray:TraySession
 start:()=>Promise<void>
 close:()=>Promise<void>
 mount:()=>void
 setReady:(ready:boolean)=>void
 setWorking:(working:boolean)=>void
 echo:(text:string)=>void
 binding:()=>CoordinatorBinding
 headers:(owner?:CoordinatorBinding)=>Record<string,string>
 complete:(summary:string)=>Promise<{worker_id:string;dispatch_id:string;wake:{id:string;text:string}}>
 waitMessage:(predicate:(message:any)=>boolean)=>Promise<any>
 waitNextMessage:(predicate:(message:any)=>boolean)=>Promise<any>
 waitSend:(count:number)=>Promise<void>
 waitResponse:(path:string,predicate?:(request:RecordedRequest)=>boolean)=>Promise<RecordedRequest>
 sends:()=>{ev:string;sf:string;id:string;text:string}[]
 foreground:ReturnType<typeof foregroundJobs>|undefined
 postPrompt:(sessionId:string,text:string)=>Promise<Response>
 postSteering:(sessionId:string,supported:boolean)=>Promise<Response>
}

function acpSends(writes:string[]){
 const sends:{ev:string;sf:string;id:string;text:string}[]=[]
 const pattern=/\x1b\]877;tsp;e;([\s\S]*?)\x1b\\/g
 for(const write of writes)for(const match of write.matchAll(pattern)){
  const event=JSON.parse(match[1])
  if(event?.ev==='send')sends.push(event)
 }
 return sends
}

async function openStream(env:BrokerEnv,path:string,headers:Record<string,string>):Promise<StreamHandle>{
 const response=await env.broker.fetch(new Request(env.broker.url+path,{headers}))
 expect(response.status).toBe(200)
 const events:any[]=[]
 const waiters:{predicate:(event:any)=>boolean;resolve:(event:any)=>void}[]=[]
 const stream=response.body!.getReader(),decoder=new TextDecoder()
 let buffer='',closed=false
 const pump=(async()=>{
  try{
   while(!closed){
    const {done,value}=await stream.read()
    if(done)break
    buffer+=decoder.decode(value,{stream:true})
    for(let i;(i=buffer.indexOf('\n'))>=0;){
     const line=buffer.slice(0,i);buffer=buffer.slice(i+1)
     if(!line.trim())continue
     const event=JSON.parse(line)
     events.push(event)
     for(const waiter of [...waiters])if(waiter.predicate(event)){
      waiters.splice(waiters.indexOf(waiter),1)
      waiter.resolve(event)
     }
    }
   }
  }catch{}
 })()
 const wait=(predicate:(event:any)=>boolean)=>{
  const existing=events.find(predicate)
  if(existing!==undefined)return Promise.resolve(existing)
  const {promise,resolve}=Promise.withResolvers<any>()
  waiters.push({predicate,resolve})
  return promise
 }
 const handle={events,wait,async close(){closed=true;try{await stream.cancel()}catch{}await pump}}
 env.streams.push(handle)
 return handle
}

async function brokerEnv():Promise<BrokerEnv>{
 const dir=mkdtempSync(join(tmpdir(),'orch-acp-wake-'))
 const broker=new Broker({dataDir:dir,runtimeFactory:()=>{
  const {promise,resolve}=Promise.withResolvers<void>()
  return{start:()=>promise,async stop(){resolve()}}
 }})
 await broker.start()
 const clients:{close:()=>Promise<void>}[]=[]
 const streams:{close:()=>Promise<void>}[]=[]
 const close=async()=>{
  try{for(const stream of streams.splice(0))await stream.close().catch(()=>{})}finally{
   try{for(const client of clients.splice(0))await client.close().catch(()=>{})}finally{
    try{await broker.stop()}finally{rmSync(dir,{recursive:true,force:true})}
   }
  }
 }
 return{broker,dir,clients,streams,close}
}

function client(env:BrokerEnv,options:ClientOptions):Client{
 const broker=env.broker
 const route={pane:options.pane,windowKey:options.windowKey??'win-1',connection:crypto.randomUUID(),provider:options.provider??'agy'}
 const writes:string[]=[],messages:any[]=[],requests:RecordedRequest[]=[]
 const completed:RecordedRequest[]=[]
 const messageWaiters:{predicate:(message:any)=>boolean;resolve:(message:any)=>void}[]=[]
 const sendWaiters:{count:number;resolve:()=>void}[]=[]
 const responseWaiters:{path:string;predicate:(request:RecordedRequest)=>boolean;resolve:(request:RecordedRequest)=>void}[]=[]
 let workers:TrayWorkerSnapshot[]=[]
 let proxy!:TspProxy
 let tray!:TraySession
 const bridge=createTrayBridge({
  pane:route.pane,sourceAgent:route.provider,proxy:()=>proxy,
  onWorkers:next=>{workers=next},
  request:(path,body,write)=>{
   const record={path,body}
   requests.push(record)
   const result=tray.request(path,body,write)
   if(result)result.then(()=>{
    completed.push(record)
    for(const waiter of [...responseWaiters])if(waiter.path===path&&waiter.predicate(record)){
     responseWaiters.splice(responseWaiters.indexOf(waiter),1)
     waiter.resolve(record)
    }
   },()=>{})
   return result
  },
  setMode:mode=>tray.setMode(mode),
  setModel:model=>tray.setModel(model),
  isReadOnly:()=>tray.readOnly,
 })
 const jobEnv:NodeJS.ProcessEnv={}
 const foreground=options.promptSink?foregroundJobs(jobEnv,()=>{},{
  mcpRelay:false,onPrompt:(text,sessionId)=>bridge.observed(text,sessionId),onSteering:supported=>proxy.setAcpSteering(supported),
 }):undefined
 const post=(path:string,body:object)=>fetch(jobEnv.TERN_ORCH_JOB_SINK!+path,{
  method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),
 })
 const postPrompt=(sessionId:string,text:string)=>post('/prompt',{sessionId,text})
 const postSteering=(sessionId:string,supported:boolean)=>post('/steering',{sessionId,supported})
 proxy=new TspProxy({
  workers:()=>workers,readOnly:()=>tray.readOnly,action(){},
  modeChanged:bridge.modeChanged,modelChanged:bridge.modelChanged,
  writeChild:data=>{
   writes.push(Buffer.from(data,'latin1').toString('utf8'))
   const count=acpSends(writes).length
   for(const waiter of [...sendWaiters])if(count>=waiter.count){
    sendWaiters.splice(sendWaiters.indexOf(waiter),1)
    waiter.resolve()
   }
  },
 },()=>{},undefined,route.provider)
 tray=new TraySession(route,async()=>({url:broker.url,token:broker.token}),()=>process.cwd(),bridge.reset,m=>{
  messages.push(m)
  bridge.event(m)
  for(const waiter of [...messageWaiters])if(waiter.predicate(m)){
   messageWaiters.splice(messageWaiters.indexOf(waiter),1)
   waiter.resolve(m)
  }
 },()=>{})
 if(options.sessionId)tray.switchTo(options.sessionId)
 let sequence=0,promptSequence=0
 const frame=(ops:any[])=>proxy.output(Buffer.from(apc('f',{sf:'acp',s:++sequence,ops})))
 const mount=()=>{
  proxy.output(Buffer.from(apc('o',{id:'acp'})))
  frame([
   ['add','main','acp',null,{id:'main',k:'col'}],
   ['add','dock.composer','dock',null,{id:'dock.composer',k:'col',p:{role:'omp.composer'},c:[
    {id:'dock.composer.line',k:'row',p:{role:'omp.composer.line'},c:[
     {id:'dock.composer.line.input',k:'editor',p:{role:'omp.editor',sendable:true,readonly:false,text:'',cursor:0}},
    ]},
    {id:'dock.composer.bar',k:'row',p:{role:'omp.composer.bar'}},
   ]}],
  ])
 }
 const setReady=(ready:boolean)=>frame([['set','dock.composer.line.input',{sendable:ready}]])
 const setWorking=(working:boolean)=>frame([
  ['set','dock.composer',{busy:working}],
  working?['add','dock.activity.hud.working','dock',null,{id:'dock.activity.hud.working',k:'row',p:{role:'omp.working'}}]:['del','dock.activity.hud.working'],
 ])
 const echo=(text:string)=>{
  const id='prompt'+(++promptSequence)
  frame([['add',id,'main',null,{id,k:'col',p:{role:'omp.user'},c:[{id:id+'.md',k:'md',p:{text}}]}]])
 }
 const binding=()=>broker.coordinators.current(route.pane)!
 const headers=(owner=binding())=>({
  authorization:`Bearer ${broker.token}`,
  'x-tern-pane':owner.pane,'x-tern-connection':owner.connection,'x-tern-generation':String(owner.generation),
 })
 const complete=async(summary:string)=>{
  const owner=binding()
  const {worker_id,dispatch_id}=await broker.delegate({task:'Review parser'},owner)
  expect(broker.reportDone(worker_id,dispatch_id,{outcome:'done',subject:'Review complete',summary})).toMatchObject({ok:true,dispatch_id})
  const wake=broker.store.pendingWakesForCoordinator(owner.id).find(item=>item.workerId===worker_id)
  if(!wake)throw new Error('completion wake was not recorded')
  return{worker_id,dispatch_id,wake}
 }
 const sends=()=>acpSends(writes)
 const waitMessage=(predicate:(message:any)=>boolean)=>{
  const existing=messages.find(predicate)
  if(existing!==undefined)return Promise.resolve(existing)
  const {promise,resolve}=Promise.withResolvers<any>()
  messageWaiters.push({predicate,resolve})
  return promise
 }
 const waitNextMessage=(predicate:(message:any)=>boolean)=>{
  const {promise,resolve}=Promise.withResolvers<any>()
  messageWaiters.push({predicate,resolve})
  return promise
 }
 const waitSend=(count:number)=>{
  if(acpSends(writes).length>=count)return Promise.resolve()
  const {promise,resolve}=Promise.withResolvers<void>()
  sendWaiters.push({count,resolve})
  return promise
 }
 const waitResponse=(path:string,predicate:(request:RecordedRequest)=>boolean=()=>true)=>{
  const existing=completed.find(record=>record.path===path&&predicate(record))
  if(existing)return Promise.resolve(existing)
  const {promise,resolve}=Promise.withResolvers<RecordedRequest>()
  responseWaiters.push({path,predicate,resolve})
  return promise
 }
 const start=async()=>{
  const snapshot=waitMessage(message=>message.type==='snapshot')
  tray.start()
  await snapshot
 }
 const close=async()=>{foreground?.close();await tray.close(true)}
 env.clients.push({close})
 return{route,writes,messages,requests,tray,start,close,mount,setReady,setWorking,echo,binding,headers,complete,waitMessage,waitNextMessage,waitSend,waitResponse,sends,foreground,postPrompt,postSteering}
}

test('ACP completion stays pending over the tray until its matching prompt is observed and acknowledged once',async()=>{
 const env=await brokerEnv()
 try{
  const owner=client(env,{pane:'acp-1'})
  await owner.start()
  owner.mount()
  expect(owner.tray.readOnly).toBe(false)
  expect(owner.binding().readOnly).toBe(false)
  const {wake}=await owner.complete('Parser reviewed ✓ — café')
  await owner.waitSend(1)
  const [send]=owner.sends()
  expect(send).toEqual({ev:'send',sf:'acp',id:'dock.composer.line.input',text:wake.text})
  expect(owner.requests).toEqual([{path:'/api/coordinators/wake-check',body:{wake_ids:[wake.id]}}])
  expect(env.broker.store.pendingWake(wake.id)).toBeDefined()
  expect(env.broker.winSubs.size).toBe(0)

  owner.echo('Manual prompt unrelated to the wake')
  expect(owner.requests.filter(request=>request.path==='/window/event')).toEqual([])
  expect(owner.sends()).toHaveLength(1)
  expect(env.broker.store.pendingWake(wake.id)).toBeDefined()

  const ack=owner.waitResponse('/window/event',request=>request.body?.ev?.wake_ids?.includes(wake.id))
  owner.echo(wake.text)
  await ack
  expect(env.broker.store.pendingWake(wake.id)).toBeUndefined()
  const binding=owner.binding()
  expect(owner.requests.filter(request=>request.path==='/window/event')).toEqual([{
   path:'/window/event',
   body:{kind:'wake_delivered',windowKey:binding.windowKey,ev:{pane:binding.pane,coordinatorId:binding.id,generation:binding.generation,wake_ids:[wake.id]}},
  }])
  expect(owner.sends()).toHaveLength(1)
  expect(env.broker.store.db.query('SELECT status FROM wakes WHERE id=?').get(wake.id)).toEqual({status:'delivered'})

  owner.echo(wake.text)
  expect(owner.requests.filter(request=>request.path==='/window/event')).toHaveLength(1)
  expect(owner.sends()).toHaveLength(1)
 }finally{await env.close()}
})

test('concurrent and reconnected desktop windows never duplicate an opted ACP wake',async()=>{
 const env=await brokerEnv()
 try{
  const owner=client(env,{pane:'acp-2',windowKey:'win-2'})
  const windowHeaders={authorization:`Bearer ${env.broker.hostToken}`}
  const windowPath='/window/stream?'+new URLSearchParams({windowKey:owner.route.windowKey})
  const firstWindow=await openStream(env,windowPath,windowHeaders)
  const secondWindow=await openStream(env,windowPath,windowHeaders)
  expect((await firstWindow.wait(event=>event.type==='snapshot')).wakes).toEqual([])
  expect((await secondWindow.wait(event=>event.type==='snapshot')).wakes).toEqual([])
  await owner.start()
  owner.mount()
  const {wake}=await owner.complete('Window race completion')
  const binding=owner.binding()
  await owner.waitSend(1)
  await firstWindow.wait(event=>event.type==='status_snapshot')
  await secondWindow.wait(event=>event.type==='status_snapshot')
  for(const window of [firstWindow,secondWindow])expect(window.events.filter(event=>event.type==='wake_coordinator'||event.type==='cancel_wake')).toEqual([])
  const pendingWindow=await openStream(env,windowPath,windowHeaders)
  expect((await pendingWindow.wait(event=>event.type==='snapshot')).wakes).toEqual([])

  const reconnected=owner.waitNextMessage(message=>message.type==='snapshot')
  owner.tray['stream']?.abort()
  expect((await reconnected).wakes).toMatchObject([{
   id:wake.id,pane:binding.pane,coordinatorId:binding.id,generation:binding.generation,text:wake.text,
  }])
  expect(owner.requests.filter(request=>request.path==='/api/coordinators/wake-check')).toHaveLength(1)
  expect(owner.sends()).toHaveLength(1)

  const ack=owner.waitResponse('/window/event',request=>request.body?.ev?.wake_ids?.includes(wake.id))
  owner.echo(wake.text)
  await ack
  expect(env.broker.store.pendingWake(wake.id)).toBeUndefined()
  expect(owner.sends()).toHaveLength(1)
  expect(owner.requests.filter(request=>request.path==='/window/event')).toHaveLength(1)

  const afterAck=owner.waitNextMessage(message=>message.type==='snapshot')
  owner.tray['stream']?.abort()
  expect((await afterAck).wakes).toEqual([])
  expect(owner.requests.filter(request=>request.path==='/api/coordinators/wake-check')).toHaveLength(1)
  expect(owner.sends()).toHaveLength(1)
  const reconnectedWindow=await openStream(env,windowPath,windowHeaders)
  expect((await reconnectedWindow.wait(event=>event.type==='snapshot')).wakes).toEqual([])
 }finally{await env.close()}
})

test('manually reading a worker cancels its queued ACP wake before any prompt is sent',async()=>{
 const env=await brokerEnv()
 try{
  const owner=client(env,{pane:'acp-3'})
  await owner.start()
  owner.mount()
  owner.setReady(false)
  const first=await owner.complete('Queued manual read completion')
  await owner.waitMessage(message=>message.type==='wake_coordinator'&&message.wake.id===first.wake.id)
  expect(owner.sends()).toEqual([])
  expect(owner.requests).toEqual([])

  const cancelled=owner.waitMessage(message=>message.type==='cancel_wake'&&message.wake.id===first.wake.id)
  const read=await env.broker.fetch(new Request(env.broker.url+'/api/workers/'+first.worker_id+'/read',{headers:owner.headers()}))
  expect(read.status).toBe(200)
  await cancelled
  expect(env.broker.store.pendingWake(first.wake.id)).toBeUndefined()
  owner.setReady(true)
  expect(owner.requests).toEqual([])
  expect(owner.sends()).toEqual([])

  const second=await owner.complete('Delivered completion')
  await owner.waitSend(1)
  expect(owner.sends()[0]).toEqual({ev:'send',sf:'acp',id:'dock.composer.line.input',text:second.wake.text})
  expect(owner.requests).toEqual([{path:'/api/coordinators/wake-check',body:{wake_ids:[second.wake.id]}}])
  const ack=owner.waitResponse('/window/event',request=>request.body?.ev?.wake_ids?.includes(second.wake.id))
  owner.echo(second.wake.text)
  await ack
  expect(env.broker.store.pendingWake(second.wake.id)).toBeUndefined()
  expect(owner.requests.filter(request=>request.path==='/window/event')).toHaveLength(1)
  expect(owner.requests.filter(request=>request.path==='/window/event')[0]!.body.ev.wake_ids).toEqual([second.wake.id])
 }finally{await env.close()}
})

test('read-only viewers neither send nor acknowledge ACP wakes and takeover hands delivery to the new controller',async()=>{
 const env=await brokerEnv()
 try{
  const owner=client(env,{pane:'acp-owner',windowKey:'win-owner',sessionId:'shared-session'})
  await owner.start()
  const viewer=client(env,{pane:'acp-viewer',windowKey:'win-viewer',sessionId:'shared-session'})
  await viewer.start()
  const original=owner.binding()
  expect(original.readOnly).toBe(false)
  expect(viewer.binding()).toMatchObject({id:original.id,readOnly:true})
  expect(viewer.tray.readOnly).toBe(true)
  expect(viewer.messages.filter(message=>message.type==='snapshot').at(-1)!.wakes).toEqual([])
  owner.mount()
  viewer.mount()

  const first=await owner.complete('Controller completion')
  await owner.waitSend(1)
  expect(viewer.sends()).toEqual([])
  expect(viewer.requests).toEqual([])
  expect(viewer.messages.filter(message=>message.type==='wake_coordinator')).toEqual([])
  const firstAck=owner.waitResponse('/window/event',request=>request.body?.ev?.wake_ids?.includes(first.wake.id))
  owner.echo(first.wake.text)
  await firstAck
  expect(env.broker.store.pendingWake(first.wake.id)).toBeUndefined()
  expect(viewer.sends()).toEqual([])

  owner.setReady(false)
  const second=await owner.complete('Pending takeover completion')
  await owner.waitMessage(message=>message.type==='wake_coordinator'&&message.wake.id===second.wake.id)
  expect(owner.sends()).toHaveLength(1)
  expect(owner.requests.filter(request=>request.path==='/api/coordinators/wake-check')).toHaveLength(1)

  const currentViewer=viewer.binding()
  expect(currentViewer.readOnly).toBe(true)
  const ownerCancel=owner.waitMessage(message=>message.type==='cancel_wake'&&message.wake.id===second.wake.id)
  const ownerDemoted=owner.waitNextMessage(message=>message.type==='snapshot'&&message.binding?.readOnly===true)
  const viewerPromoted=viewer.waitNextMessage(message=>message.type==='snapshot'&&message.binding?.readOnly===false)
  const viewerSend=viewer.waitSend(1)
  const promoted=env.broker.attachCoordinator({...currentViewer,takeover:true})
  expect(promoted).toMatchObject({id:original.id,pane:'acp-viewer',readOnly:false})
  expect(promoted.generation).toBeGreaterThan(original.generation)
  const demoted=await ownerDemoted
  const promotedSnapshot=await viewerPromoted
  expect(demoted.binding).toMatchObject({id:original.id,pane:'acp-owner',readOnly:true})
  expect(demoted.binding!.generation).toBeGreaterThan(original.generation)
  expect(demoted.wakes).toEqual([])
  expect(promotedSnapshot.binding).toMatchObject({id:original.id,pane:'acp-viewer',readOnly:false,generation:promoted.generation})
  expect(promotedSnapshot.wakes).toMatchObject([{
   id:second.wake.id,pane:promoted.pane,coordinatorId:promoted.id,generation:promoted.generation,text:second.wake.text,
  }])
  expect(owner.tray.readOnly).toBe(true)
  expect(viewer.tray.readOnly).toBe(false)
  await ownerCancel
  await viewerSend
  expect(viewer.sends()).toEqual([{ev:'send',sf:'acp',id:'dock.composer.line.input',text:second.wake.text}])
  const viewerDelivered=viewer.messages.flatMap(message=>
   message.type==='wake_coordinator'&&message.wake?.id===second.wake.id?[message.wake]:
   message.type==='snapshot'&&Array.isArray(message.wakes)?message.wakes.filter((wake:any)=>wake.id===second.wake.id):[])
  expect(viewerDelivered).toMatchObject([{
   id:second.wake.id,pane:promoted.pane,coordinatorId:promoted.id,generation:promoted.generation,text:second.wake.text,
  }])

  owner.setReady(true)
  expect(owner.sends()).toHaveLength(1)
  expect(owner.requests.filter(request=>request.path==='/api/coordinators/wake-check')).toHaveLength(1)

  const secondAck=viewer.waitResponse('/window/event',request=>request.body?.ev?.wake_ids?.includes(second.wake.id))
  viewer.echo(second.wake.text)
  await secondAck
  expect(env.broker.store.pendingWake(second.wake.id)).toBeUndefined()
  const updated=viewer.binding()
  expect(updated).toMatchObject({id:original.id,pane:'acp-viewer',readOnly:false,generation:promoted.generation})
  expect(viewer.requests.filter(request=>request.path==='/window/event')).toEqual([{
   path:'/window/event',
   body:{kind:'wake_delivered',windowKey:updated.windowKey,ev:{pane:updated.pane,coordinatorId:updated.id,generation:updated.generation,wake_ids:[second.wake.id]}},
  }])
  expect(viewer.requests.filter(request=>request.path==='/api/coordinators/wake-check')).toEqual([{
   path:'/api/coordinators/wake-check',body:{wake_ids:[second.wake.id]},
  }])
 }finally{await env.close()}
})

test('tray snapshot recovery restores pending ACP wakes and replaces cancelled ones across reconnects',async()=>{
 const env=await brokerEnv()
 try{
  const owner=client(env,{pane:'acp-recover',windowKey:'win-recover'})
  await owner.start()
  owner.mount()
  owner.setReady(false)
  const first=await owner.complete('Recovered pending completion')
  await owner.waitMessage(message=>message.type==='wake_coordinator'&&message.wake.id===first.wake.id)
  expect(owner.sends()).toEqual([])
  const binding=owner.binding()

  const recovered=owner.waitNextMessage(message=>message.type==='snapshot')
  owner.tray['stream']?.abort()
  expect((await recovered).wakes).toMatchObject([{
   id:first.wake.id,pane:binding.pane,coordinatorId:binding.id,generation:binding.generation,text:first.wake.text,
  }])
  expect(owner.requests).toEqual([])
  const firstSend=owner.waitSend(1)
  owner.setReady(true)
  await firstSend
  expect(owner.sends()[0]).toEqual({ev:'send',sf:'acp',id:'dock.composer.line.input',text:first.wake.text})
  const firstAck=owner.waitResponse('/window/event',request=>request.body?.ev?.wake_ids?.includes(first.wake.id))
  owner.echo(first.wake.text)
  await firstAck
  expect(env.broker.store.pendingWake(first.wake.id)).toBeUndefined()
  expect(owner.requests.filter(request=>request.path==='/api/coordinators/wake-check')).toHaveLength(1)
  expect(owner.requests.filter(request=>request.path==='/window/event')).toHaveLength(1)

  owner.setReady(false)
  const second=await owner.complete('Cancelled while disconnected')
  await owner.waitMessage(message=>message.type==='wake_coordinator'&&message.wake.id===second.wake.id)
  expect(owner.sends()).toHaveLength(1)
  const replacement=owner.waitNextMessage(message=>message.type==='snapshot')
  owner.tray['stream']?.abort()
  expect(env.broker.readWorker(second.worker_id)).toMatchObject({worker_id:second.worker_id})
  expect(env.broker.store.pendingWake(second.wake.id)).toBeUndefined()
  expect((await replacement).wakes).toEqual([])
  owner.setReady(true)
  expect(owner.requests.filter(request=>request.path==='/api/coordinators/wake-check')).toHaveLength(1)
  expect(owner.requests.filter(request=>request.path==='/window/event')).toHaveLength(1)
  expect(owner.sends()).toHaveLength(1)
 }finally{await env.close()}
})

test('unflagged ACP coordinators keep legacy window wake delivery and wake-free tray snapshots',async()=>{
 const env=await brokerEnv()
 try{
  const binding=env.broker.attachCoordinator({provider:'agy',sessionId:'legacy-session',pane:'legacy-pane',windowKey:'legacy-win',connection:crypto.randomUUID()})
  const windowHeaders={authorization:`Bearer ${env.broker.hostToken}`}
  const windowPath='/window/stream?'+new URLSearchParams({windowKey:binding.windowKey})
  const window=await openStream(env,windowPath,windowHeaders)
  expect((await window.wait(event=>event.type==='snapshot')).wakes).toEqual([])
  const trayQuery=new URLSearchParams({pane:binding.pane,windowKey:binding.windowKey,connection:binding.connection,generation:String(binding.generation)})
  const trayHeaders={authorization:`Bearer ${env.broker.token}`}
  const tray=await openStream(env,'/tray/stream?'+trayQuery,trayHeaders)
  const traySnapshot=await tray.wait(event=>event.type==='snapshot')
  expect(traySnapshot).toMatchObject({type:'snapshot',binding:{id:binding.id,generation:binding.generation}})
  expect(traySnapshot.wakes).toBeUndefined()

  const {worker_id,dispatch_id}=await env.broker.delegate({task:'Review parser'},binding)
  expect(env.broker.reportDone(worker_id,dispatch_id,{outcome:'done',subject:'Review complete',summary:'Legacy window completion'})).toMatchObject({ok:true,dispatch_id})
  const wake=env.broker.store.pendingWakesForCoordinator(binding.id).find(item=>item.workerId===worker_id)!
  const windowWake=await window.wait(event=>event.type==='wake_coordinator'&&event.wake.id===wake.id)
  expect(windowWake.wake).toMatchObject({id:wake.id,pane:binding.pane,coordinatorId:binding.id,generation:binding.generation,text:wake.text})
  const secondTray=await openStream(env,'/tray/stream?'+trayQuery,trayHeaders)
  expect((await secondTray.wait(event=>event.type==='snapshot')).wakes).toBeUndefined()

  const ack=await env.broker.fetch(new Request(env.broker.url+'/window/event',{
   method:'POST',headers:{...windowHeaders,'content-type':'application/json'},
   body:JSON.stringify({kind:'wake_delivered',windowKey:binding.windowKey,ev:{pane:binding.pane,coordinatorId:binding.id,generation:binding.generation,wake_ids:[wake.id]}}),
  }))
  expect(ack.status).toBe(200)
  expect(await ack.json()).toEqual({ok:true})
  expect(env.broker.store.pendingWake(wake.id)).toBeUndefined()
  const reconnected=await openStream(env,windowPath,windowHeaders)
  expect((await reconnected.wait(event=>event.type==='snapshot')).wakes).toEqual([])
 }finally{await env.close()}
})

test('busy AGY steers a worker question with pending results but leaves peer and remote notices for idle',async()=>{
 const env=await brokerEnv()
 const {broker}=env
 try{
  const sessionId='agy-active'
  const owner=client(env,{pane:'acp-busy',provider:'agy',sessionId,promptSink:true})
  await owner.start()
  owner.mount()
  owner.setWorking(true)
  expect((await owner.postSteering(sessionId,true)).ok).toBe(true)
  owner.foreground!.select(sessionId)
  const binding=owner.binding()
  const peer=broker.attachCoordinator({provider:'agy',sessionId:'peer',pane:'acp-peer',windowKey:binding.windowKey,connection:crypto.randomUUID()})
  const {message_id}=sendPeerMessage(broker,{to:binding.id,message:'Review is ready'},peer)
  const {wake:peerWake}=await owner.waitMessage(m=>m.type==='wake_coordinator'&&m.wake.text.includes(message_id))
  const remote=broker.routeWake(broker.store.wake({
   coordinatorId:binding.id,windowKey:binding.windowKey,pane:binding.pane,kind:'wake_coordinator',
   text:'[Remote job rj_build completed on build] exit 0. Use remote_job status/output to read results.',
  }),'owner')
  const result=await owner.complete('Parser review finished')
  await owner.waitMessage(m=>m.type==='wake_coordinator'&&m.wake.id===result.wake.id)
  expect(owner.requests).toEqual([])
  expect(owner.sends()).toEqual([])

  const {worker_id,dispatch_id}=await broker.delegate({task:'Check parser options'},binding)
  const asked=broker.askCoordinator(worker_id,dispatch_id,'Keep strict parsing?',['yes','no'],'question')
  const question=broker.store.pendingQuestionsForWorker(worker_id)[0]!
  const {wake}=await owner.waitMessage(m=>m.type==='wake_coordinator'&&m.wake.questionId===question.id)
  await owner.waitSend(1)
  const batch=wake.text+'\n\n---\n\n'+result.wake.text
  expect(owner.sends()).toEqual([{ev:'send',sf:'acp',id:'dock.composer.line.input',text:batch}])
  expect(broker.store.pendingWake(result.wake.id)).toBeDefined()
  expect(broker.readWorker(result.worker_id)).toMatchObject({worker_id:result.worker_id})
  await owner.waitMessage(m=>m.type==='cancel_wake'&&m.wake.id===result.wake.id)
  await owner.postPrompt(sessionId,wake.text)
  await owner.postPrompt('other-session',batch)
  const acknowledgements=()=>owner.requests.filter(r=>r.path==='/window/event').map(r=>r.body.ev.wake_ids)
  expect(acknowledgements()).toEqual([])
  expect((await owner.postPrompt(sessionId,batch)).ok).toBe(true)
  await owner.waitResponse('/window/event')
  owner.echo(batch)
  expect(acknowledgements()).toEqual([[wake.id]])
  expect(broker.store.pendingWakesForCoordinator(binding.id).map(w=>w.id).sort()).toEqual([peerWake.id,remote.id].sort())
  broker.replyToWorker(question.id,'yes')
  expect(await asked).toBe('yes')
  expect(owner.sends()).toHaveLength(1)

  owner.setWorking(false)
  await owner.waitSend(2)
  const idle=owner.sends()[1]!.text
  expect(idle.split('\n\n---\n\n').sort()).toEqual([peerWake.text,remote.text].sort())
  owner.echo(idle)
  await owner.waitResponse('/window/event',r=>r.body.ev.wake_ids.includes(remote.id))
  expect(acknowledgements().flat().sort()).toEqual([wake.id,peerWake.id,remote.id].sort())
  expect(broker.store.pendingWakesForCoordinator(binding.id)).toEqual([])
  expect(owner.sends()).toHaveLength(2)
 }finally{await env.close()}
})

test('without selected steering support a busy ACP permission waits for idle and POST /prompt confirms only the surviving wake',async()=>{
 const env=await brokerEnv()
 try{
  const owner=client(env,{pane:'acp-prompt',sessionId:'session-1',promptSink:true})
  await owner.start()
  owner.mount()
  owner.foreground!.select('session-1')
  owner.setWorking(true)
  expect((await owner.postSteering('session-2',true)).ok).toBe(true)
  const first=await owner.complete('Batched completion wake')
  await owner.waitMessage(message=>message.type==='wake_coordinator'&&message.wake.id===first.wake.id)
  const {worker_id,dispatch_id}=await env.broker.delegate({task:'Review parser'},owner.binding())
  const asked=env.broker.askCoordinator(worker_id,dispatch_id,'Allow the review?',['yes','no'],'permission')
  const question=env.broker.store.pendingQuestionsForWorker(worker_id)[0]!
  const questionWake=env.broker.store.pendingWakesForCoordinator(owner.binding().id).find(item=>item.workerId===worker_id)!
  await owner.waitMessage(message=>message.type==='wake_coordinator'&&message.wake.id===questionWake.id)
  expect(owner.requests).toEqual([])
  expect(owner.sends()).toEqual([])
  owner.setWorking(false)
  await owner.waitSend(1)
  const [send]=owner.sends()
  expect(send.text.split('\n\n---\n\n').sort()).toEqual([first.wake.text,questionWake.text].sort())
  const batchText=send.text
  const ackCount=()=>owner.requests.filter(request=>request.path==='/window/event').length

  const cancelled=owner.waitMessage(message=>message.type==='cancel_wake'&&message.wake.id===questionWake.id)
  const reply=await env.broker.fetch(new Request(env.broker.url+'/api/workers/'+worker_id+'/reply',{
   method:'POST',headers:{...owner.headers(),'content-type':'application/json'},
   body:JSON.stringify({question_id:question.id,answer:'yes'}),
  }))
  expect(reply.status).toBe(200)
  await cancelled
  expect(await asked).toBe('yes')
  expect(ackCount()).toBe(0)

  const ack=owner.waitResponse('/window/event',request=>request.body?.ev?.wake_ids?.includes(first.wake.id))
  expect((await owner.postPrompt('session-1',batchText)).ok).toBe(true)
  await ack
  expect(ackCount()).toBe(1)
  expect(owner.requests.filter(request=>request.path==='/window/event')[0]!.body.ev.wake_ids).toEqual([first.wake.id])
  expect(env.broker.store.pendingWake(first.wake.id)).toBeUndefined()
  expect(owner.sends()).toHaveLength(1)

  await owner.postPrompt('session-1','Manual prompt unrelated to any wake')
  expect(ackCount()).toBe(1)

  const third=await owner.complete('Next completion after gateway confirmation')
  await owner.waitSend(2)
  expect(owner.sends()[1]!.text).toBe(third.wake.text)
  await owner.postPrompt('session-2',third.wake.text)
  expect(ackCount()).toBe(1)
  const nextAck=owner.waitResponse('/window/event',request=>request.body?.ev?.wake_ids?.includes(third.wake.id))
  expect((await owner.postPrompt('session-1',third.wake.text)).ok).toBe(true)
  await nextAck
  expect(ackCount()).toBe(2)
  expect(owner.requests.filter(request=>request.path==='/window/event')[1]!.body.ev.wake_ids).toEqual([third.wake.id])
  expect(env.broker.store.pendingWake(third.wake.id)).toBeUndefined()

  const afterAck=owner.waitNextMessage(message=>message.type==='snapshot')
  owner.tray['stream']?.abort()
  expect((await afterAck).wakes).toEqual([])
  expect(owner.sends()).toHaveLength(2)
 }finally{await env.close()}
})
