import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'
import type {Host,Payload} from '../src/remote-policy'
import {RemoteWire,type RemoteApproval} from '../src/remote-wire'
import type {CoordinatorBinding} from '../src/types'

type Envelope={v:number;requestId:string;host:string;body:string}
type WireEvent={type:string;requestId:string;windowKey:string;pane:string;generation:number;coordinatorId:string;action:string;host?:string;envelope?:Envelope}
type HostWindow={events:WireEvent[];next:(count?:number)=>Promise<WireEvent>;close:()=>Promise<void>}
type TrayEvent={type:string;remoteApproval?:RemoteApproval|null}
type TrayStream={events:TrayEvent[];next:(count?:number)=>Promise<TrayEvent>;close:()=>Promise<void>}

const receiverId='a'.repeat(32)
const otherReceiverId='b'.repeat(32)
const project='1'.repeat(32)
const root='/work/project'

let dir:string|undefined,broker:Broker|undefined,wire:RemoteWire|undefined,previousTimeout:string|undefined
const windows:HostWindow[]=[]
const trays:TrayStream[]=[]

afterEach(async()=>{
 for(const win of windows.splice(0))await win.close()
 wire?.close()
 for(const tray of trays.splice(0))await tray.close()
 try{await broker?.stop()}finally{
  if(previousTimeout===undefined)delete process.env.TERN_ORCH_REMOTE_TIMEOUT_MS
  else process.env.TERN_ORCH_REMOTE_TIMEOUT_MS=previousTimeout
  if(dir)rmSync(dir,{recursive:true,force:true})
  dir=undefined;broker=undefined;wire=undefined;previousTimeout=undefined
 }
})

function remoteWireFor(b:Broker){
 const owned=Reflect.get(b,'remoteWire')
 if(!(owned instanceof RemoteWire))throw new Error('remote wire unavailable')
 return owned
}

async function setup(timeout='5000',extra:Record<string,unknown>={}){
 dir=mkdtempSync(join(tmpdir(),'orch-remote-wire-'))
 previousTimeout=process.env.TERN_ORCH_REMOTE_TIMEOUT_MS
 process.env.TERN_ORCH_REMOTE_TIMEOUT_MS=timeout
 broker=new Broker({dataDir:dir,runtimeFactory:()=>({async start(){},async stop(){}}),...extra})
 await broker.start()
 wire=remoteWireFor(broker)
 const binding=broker.attachCoordinator({provider:'codex',sessionId:'session',pane:'pane-1',windowKey:'window-1',connection:'connection-1'})
 return {b:broker,binding}
}

function remoteFlag(error:unknown){
 if(!error||typeof error!=='object'||!('remote' in error))return undefined
 return error.remote
}

function response(envelope:Envelope,result:unknown,receiver_id=receiverId){
 return {v:2,requestId:envelope.requestId,receiver_id,body:JSON.stringify(result)}
}

async function hostWindow(b:Broker,windowKey:string):Promise<HostWindow>{
 const response=b.stream(b.winSubs,windowKey,()=>({type:'snapshot'}),undefined,undefined,undefined,true)
 const reader=response.body!.getReader(),decoder=new TextDecoder()
 const events:WireEvent[]=[],waiters:Array<()=>void>=[]
 let buffer='',closed=false
 const pump=(async()=>{
  try{
   while(!closed){
    const result=await reader.read()
    if(result.done)break
    buffer+=decoder.decode(result.value,{stream:true})
    let index
    while((index=buffer.indexOf('\n'))>=0){
     const line=buffer.slice(0,index);buffer=buffer.slice(index+1)
     if(!line)continue
     const event=JSON.parse(line) as WireEvent
     if(event.type==='remote_request'){events.push(event);for(const wake of waiters.splice(0))wake()}
    }
   }
  }catch{}
 })()
 const next=async(count=1)=>{
  while(events.length<count){
   const {promise,resolve}=Promise.withResolvers<void>()
   waiters.push(resolve)
   await promise
  }
  return events[count-1]
 }
 const close=async()=>{
  if(closed)return
  closed=true
  await reader.cancel().catch(()=>{})
  await pump
 }
 const win:HostWindow={events,next,close}
 windows.push(win)
 return win
}

async function openTray(b:Broker,binding:CoordinatorBinding,path='/tray/stream',headers:Record<string,string>={}):Promise<TrayStream>{
 const query=new URLSearchParams({pane:binding.pane,windowKey:binding.windowKey,connection:binding.connection,generation:String(binding.generation)})
 const response=await b.fetch(new Request(`${b.url}${path}?${query}`,{headers}))
 if(!response.ok||!response.body)throw new Error('tray stream failed')
 const reader=response.body.getReader(),decoder=new TextDecoder()
 const events:TrayEvent[]=[],waiters:Array<()=>void>=[]
 let buffer='',closed=false
 const pump=(async()=>{
  try{
   while(!closed){
    const result=await reader.read()
    if(result.done)break
    buffer+=decoder.decode(result.value,{stream:true})
    let index
    while((index=buffer.indexOf('\n'))>=0){
     const line=buffer.slice(0,index);buffer=buffer.slice(index+1)
     if(!line)continue
     const event=JSON.parse(line) as TrayEvent
     if(event.type==='snapshot'||event.type==='update'){events.push(event);for(const wake of waiters.splice(0))wake()}
    }
   }
  }catch{}
 })()
 const next=async(count=1)=>{
  while(events.length<count){
   const {promise,resolve}=Promise.withResolvers<void>()
   waiters.push(resolve)
   await promise
  }
  return events[count-1]
 }
 const close=async()=>{
  if(closed)return
  closed=true
  await reader.cancel().catch(()=>{})
  await pump
 }
 const stream:TrayStream={events,next,close}
 trays.push(stream)
 return stream
}

async function trustedTray(b:Broker,binding:CoordinatorBinding){
 const stream=await openTray(b,binding,'/tray/stream',{authorization:`Bearer ${b.hostToken}`,'x-tern-remote-approvals':'1'})
 await stream.next(1)
 return stream
}

test('list uses the host window transport and never emits approval window events',async()=>{
 const {b,binding}=await setup()
 const win=await hostWindow(b,binding.windowKey),other=await hostWindow(b,'window-other')
 const listing=wire!.list(binding)
 const listEvent=await win.next(1)
 expect(listEvent).toMatchObject({type:'remote_request',windowKey:'window-1',pane:'pane-1',generation:binding.generation,coordinatorId:binding.id,action:'list'})
 expect(listEvent).not.toHaveProperty('host')
 expect(listEvent).not.toHaveProperty('detail')
 const hosts:Host[]=[{id:7,name:'host-a',state:'connected',kind:'remote',rtt_ms:3,compatible:true,error:'slow',info:{os:'linux'},enabled:true,workspace:'/remote/ws',receiver_id:receiverId}]
 wire!.reply({requestId:listEvent.requestId,windowKey:binding.windowKey,result:[{...hosts[0],extra:'drop'}]})
 expect(await listing).toEqual(hosts)
 await expect(wire!.approve(binding,'detail','host-a',root)).rejects.toThrow('remote approval unavailable')
 expect(win.events).toHaveLength(1)
 expect(other.events).toEqual([])
})

test('approvals are published on the trusted tray and decisions validate scope',async()=>{
 const {b,binding}=await setup()
 const win=await hostWindow(b,binding.windowKey)
 const tray=await trustedTray(b,binding)
 expect(tray.events[0]).toMatchObject({type:'snapshot',remoteApproval:null})
 const detail='approve '.repeat(1000)
 const approval=wire!.approve(binding,detail,'host-a',root)
 const update=await tray.next(2)
 const active=wire!.approvalFor(binding)
 expect(active).toMatchObject({host:'host-a',projectRoot:root,provider:'codex',detail,onceOnly:false})
 if(!active)throw new Error('expected active approval')
 expect(active.requestId).not.toHaveLength(0)
 expect(active.expiresAt).toBeGreaterThan(Date.now())
 expect(active.expiresAt-Date.now()).toBeLessThanOrEqual(240_000)
 expect(update).toMatchObject({type:'update',remoteApproval:active})
 expect(win.events).toEqual([])
 expect(()=>wire!.reply({requestId:active.requestId,windowKey:binding.windowKey,result:'session'})).toThrow('unknown remote request')
 wire!.decide(binding,active.requestId,'session')
 expect(await approval).toBe('session')
 expect(wire!.approvalFor(binding)).toBeNull()
 expect((await tray.next(3)).remoteApproval).toBeNull()
 const broad=wire!.approve(binding,'overwrite','host-a',root,true)
 const broadActive=wire!.approvalFor(binding)
 if(!broadActive)throw new Error('expected broad approval')
 expect(broadActive.onceOnly).toBe(true)
 expect(()=>wire!.decide(binding,broadActive.requestId,'session')).toThrow('invalid remote approval')
 expect(()=>wire!.decide(binding,broadActive.requestId,'project')).toThrow('invalid remote approval')
 wire!.decide(binding,broadActive.requestId,'once')
 expect(await broad).toBe('once')
 const denied=wire!.approve(binding,'deny','host-a',root,true)
 const deniedActive=wire!.approvalFor(binding)
 if(!deniedActive)throw new Error('expected denied approval')
 wire!.decide(binding,deniedActive.requestId,'deny')
 expect(await denied).toBe('deny')
 const scoped=wire!.approve(binding,'project','host-a',root)
 const scopedActive=wire!.approvalFor(binding)
 if(!scopedActive)throw new Error('expected scoped approval')
 wire!.decide(binding,scopedActive.requestId,'project')
 expect(await scoped).toBe('project')
 const invalid=wire!.approve(binding,'invalid','host-a',root)
 const invalidActive=wire!.approvalFor(binding)
 if(!invalidActive)throw new Error('expected invalid approval')
 const queued=wire!.approve(binding,'queued-after-invalid','host-a',root)
 for(const bad of ['always',true,1,null,undefined,'toString','__proto__','constructor']){
  expect(()=>wire!.decide(binding,invalidActive.requestId,bad)).toThrow('invalid remote approval')
 }
 expect(wire!.approvalFor(binding)!.requestId).toBe(invalidActive.requestId)
 wire!.decide(binding,invalidActive.requestId,'once')
 expect(await invalid).toBe('once')
 const queuedActive=wire!.approvalFor(binding)
 if(!queuedActive)throw new Error('expected queued approval')
 expect(queuedActive.detail).toBe('queued-after-invalid')
 wire!.decide(binding,queuedActive.requestId,'deny')
 expect(await queued).toBe('deny')
})

test('queues approvals FIFO per exact binding and independently by pane',async()=>{
 const {b,binding}=await setup()
 await trustedTray(b,binding)
 const otherBinding=b.attachCoordinator({provider:'codex',sessionId:'session-2',pane:'pane-2',windowKey:'window-2',connection:'connection-2'})
 await trustedTray(b,otherBinding)
 const first=wire!.approve(binding,'first','host-a',root)
 const firstActive=wire!.approvalFor(binding)
 if(!firstActive)throw new Error('expected first approval')
 const second=wire!.approve(binding,'second','host-a',root)
 expect(wire!.approvalFor(binding)!.requestId).toBe(firstActive.requestId)
 expect(wire!.approvalFor(binding)!.detail).toBe('first')
 const other=wire!.approve(otherBinding,'other','host-b','/work/other')
 const otherActive=wire!.approvalFor(otherBinding)
 if(!otherActive)throw new Error('expected other approval')
 expect(otherActive.detail).toBe('other')
 expect(otherActive.requestId).not.toBe(firstActive.requestId)
 wire!.decide(otherBinding,otherActive.requestId,'once')
 expect(await other).toBe('once')
 wire!.decide(binding,firstActive.requestId,'deny')
 expect(await first).toBe('deny')
 const secondActive=wire!.approvalFor(binding)
 if(!secondActive)throw new Error('expected second approval')
 expect(secondActive.detail).toBe('second')
 expect(secondActive.requestId).not.toBe(firstActive.requestId)
 wire!.decide(binding,secondActive.requestId,'session')
 expect(await second).toBe('session')
})

test('rejects duplicate decisions, queued decisions and decisions from another binding',async()=>{
 const {b,binding}=await setup()
 await trustedTray(b,binding)
 const first=wire!.approve(binding,'first','host-a',root)
 const active=wire!.approvalFor(binding)
 if(!active)throw new Error('expected active approval')
 const second=wire!.approve(binding,'second','host-a',root)
 wire!.decide(binding,active.requestId,'once')
 expect(await first).toBe('once')
 expect(()=>wire!.decide(binding,active.requestId,'deny')).toThrow('stale remote approval')
 const secondActive=wire!.approvalFor(binding)
 if(!secondActive)throw new Error('expected second approval')
 const otherBinding=b.attachCoordinator({provider:'codex',sessionId:'session-2',pane:'pane-2',windowKey:'window-2',connection:'connection-2'})
 await trustedTray(b,otherBinding)
 const other=wire!.approve(otherBinding,'other','host-b','/work/other')
 const otherActive=wire!.approvalFor(otherBinding)
 if(!otherActive)throw new Error('expected other approval')
 expect(()=>wire!.decide(binding,otherActive.requestId,'once')).toThrow('stale remote approval')
 expect(()=>wire!.decide({...binding,generation:binding.generation+1},secondActive.requestId,'once')).toThrow('stale coordinator attachment')
 wire!.decide(binding,secondActive.requestId,'session')
 expect(await second).toBe('session')
 expect(()=>wire!.decide(binding,secondActive.requestId,'once')).toThrow('stale remote approval')
 expect(()=>wire!.decide(binding,'missing','once')).toThrow('stale remote approval')
 wire!.decide(otherBinding,otherActive.requestId,'deny')
 expect(await other).toBe('deny')
})

test('aborts active and queued approvals immediately and never promotes cancelled work',async()=>{
 const {b,binding}=await setup()
 await trustedTray(b,binding)
 const firstAbort=new AbortController()
 const first=wire!.approve(binding,'first','host-a',root,false,firstAbort.signal)
 const firstError=first.catch((error:unknown)=>error)
 const firstActive=wire!.approvalFor(binding)
 if(!firstActive)throw new Error('expected first approval')
 const secondAbort=new AbortController()
 const second=wire!.approve(binding,'second','host-a',root,false,secondAbort.signal)
 const secondError=second.catch((error:unknown)=>error)
 const third=wire!.approve(binding,'third','host-a',root)
 const thirdError=third.catch((error:unknown)=>error)
 expect(wire!.approvalFor(binding)!.requestId).toBe(firstActive.requestId)
 secondAbort.abort()
 expect(await secondError).toMatchObject({message:'remote approval aborted'})
 expect(wire!.approvalFor(binding)!.requestId).toBe(firstActive.requestId)
 firstAbort.abort()
 expect(await firstError).toMatchObject({message:'remote approval aborted'})
 const thirdActive=wire!.approvalFor(binding)
 if(!thirdActive)throw new Error('expected third approval')
 expect(thirdActive.detail).toBe('third')
 const fourthAbort=new AbortController()
 const fourth=wire!.approve(binding,'fourth','host-a',root,false,fourthAbort.signal)
 const fourthError=fourth.catch((error:unknown)=>error)
 wire!.decide(binding,thirdActive.requestId,'deny')
 expect(await third).toBe('deny')
 const fourthActive=wire!.approvalFor(binding)
 if(!fourthActive)throw new Error('expected fourth approval')
 expect(fourthActive.detail).toBe('fourth')
 wire!.decide(binding,fourthActive.requestId,'once')
 expect(await fourth).toBe('once')
 fourthAbort.abort()
 expect(await fourthError).toBe('once')
 expect(wire!.approvalFor(binding)).toBeNull()
 const preAborted=new AbortController()
 preAborted.abort()
 await expect(wire!.approve(binding,'pre','host-a',root,false,preAborted.signal)).rejects.toThrow('remote approval aborted')
 expect(wire!.approvalFor(binding)).toBeNull()
 expect(await thirdError).toBe('deny')
})

test('expires active and queued approvals from enqueue time and keeps the default below client timeout',async()=>{
 const {b,binding}=await setup('80')
 await trustedTray(b,binding)
 const start=Date.now()
 const first=wire!.approve(binding,'first','host-a',root)
 const firstError=first.catch((error:unknown)=>error)
 const second=wire!.approve(binding,'second','host-a',root)
 const secondError=second.catch((error:unknown)=>error)
 const active=wire!.approvalFor(binding)
 if(!active)throw new Error('expected active approval')
 expect(active.expiresAt-Date.now()).toBeLessThanOrEqual(80)
 expect(await firstError).toMatchObject({message:'remote approval timed out'})
 expect(await secondError).toMatchObject({message:'remote approval timed out'})
 expect(Date.now()-start).toBeLessThan(300)
 expect(wire!.approvalFor(binding)).toBeNull()
 delete process.env.TERN_ORCH_REMOTE_TIMEOUT_MS
 const long=wire!.approve(binding,'long','host-a',root)
 const longError=long.catch((error:unknown)=>error)
 const longActive=wire!.approvalFor(binding)
 if(!longActive)throw new Error('expected long approval')
 expect(longActive.expiresAt-Date.now()).toBeGreaterThan(200_000)
 expect(longActive.expiresAt-Date.now()).toBeLessThanOrEqual(240_000)
 wire!.cancelApprovals(binding)
 expect(await longError).toMatchObject({message:'remote approval revoked'})
})

test('fails fast without a trusted approval tray and revokes when the trusted tray closes',async()=>{
 const {b,binding}=await setup()
 await expect(wire!.approve(binding,'detail','host-a',root)).rejects.toThrow('remote approval unavailable')
 const ordinary=await openTray(b,binding,'/tray/stream',{authorization:`Bearer ${b.token}`})
 await ordinary.next(1)
 expect(ordinary.events[0]).not.toHaveProperty('remoteApproval')
 await expect(wire!.approve(binding,'detail','host-a',root)).rejects.toThrow('remote approval unavailable')
 const ompBinding=b.attachCoordinator({provider:'omp',sessionId:'omp-session',pane:'pane-omp',windowKey:'window-omp',connection:'connection-omp'})
 const omp=await openTray(b,ompBinding,'/omp/stream',{authorization:`Bearer ${b.hostToken}`,'x-tern-remote-approvals':'1'})
 await omp.next(1)
 expect(omp.events[0]).not.toHaveProperty('remoteApproval')
 await expect(wire!.approve(ompBinding,'detail','host-a',root)).rejects.toThrow('remote approval unavailable')
 const trusted=await trustedTray(b,binding)
 expect(trusted.events[0]).toMatchObject({remoteApproval:null})
 const pending=wire!.approve(binding,'detail','host-a',root)
 const pendingError=pending.catch((error:unknown)=>error)
 expect(wire!.approvalFor(binding)?.detail).toBe('detail')
 await trusted.close()
 expect(await pendingError).toMatchObject({message:'remote approval revoked'})
 expect(wire!.approvalFor(binding)).toBeNull()
})

test('fails stale bindings, validates approval inputs, cancels by binding and closes pending work',async()=>{
 const {b,binding}=await setup()
 await trustedTray(b,binding)
 await expect(wire!.approve(binding,'','host-a',root)).rejects.toThrow('invalid approval detail')
 await expect(wire!.approve(binding,'detail','local',root)).rejects.toThrow('invalid remote host')
 await expect(wire!.approve(binding,'detail','host-a','')).rejects.toThrow('invalid approval project root')
 await expect(wire!.approve(binding,'detail','host-a',root,'yes' as unknown as boolean)).rejects.toThrow('invalid approval scope')
 await expect(wire!.approve(binding,'detail','host-a',root,false,{} as unknown as AbortSignal)).rejects.toThrow('invalid approval signal')
 expect(wire!.approvalFor(binding)).toBeNull()
 b.coordinators.detach({pane:binding.pane,connection:binding.connection,generation:binding.generation})
 await expect(wire!.approve(binding,'stale','host-a',root)).rejects.toThrow('stale coordinator attachment')
 const replacement=b.attachCoordinator({provider:'codex',sessionId:'session',pane:'pane-1',windowKey:'window-1',connection:'connection-2'})
 await trustedTray(b,replacement)
 const otherBinding=b.attachCoordinator({provider:'codex',sessionId:'session-2',pane:'pane-2',windowKey:'window-2',connection:'connection-3'})
 await trustedTray(b,otherBinding)
 const first=wire!.approve(replacement,'first','host-a',root)
 const firstError=first.catch((error:unknown)=>error)
 const firstActive=wire!.approvalFor(replacement)
 if(!firstActive)throw new Error('expected first approval')
 const second=wire!.approve(replacement,'second','host-a',root)
 const secondError=second.catch((error:unknown)=>error)
 const other=wire!.approve(otherBinding,'other','host-b','/work/other')
 const otherError=other.catch((error:unknown)=>error)
 wire!.cancelApprovals(replacement)
 expect(await firstError).toMatchObject({message:'remote approval revoked'})
 expect(await secondError).toMatchObject({message:'remote approval revoked'})
 expect(wire!.approvalFor(replacement)).toBeNull()
 const otherActive=wire!.approvalFor(otherBinding)
 if(!otherActive)throw new Error('expected other approval')
 wire!.cancelApprovals()
 expect(await otherError).toMatchObject({message:'remote approval revoked'})
 expect(wire!.approvalFor(otherBinding)).toBeNull()
 b.coordinators.detach({pane:replacement.pane,connection:replacement.connection,generation:replacement.generation})
 const nextBinding=b.attachCoordinator({provider:'codex',sessionId:'session',pane:'pane-1',windowKey:'window-1',connection:'connection-4'})
 await trustedTray(b,nextBinding)
 const active=wire!.approve(nextBinding,'active','host-a',root)
 const activeError=active.catch((error:unknown)=>error)
 const activeApproval=wire!.approvalFor(nextBinding)
 if(!activeApproval)throw new Error('expected replacement approval')
 b.coordinators.detach({pane:nextBinding.pane,connection:nextBinding.connection,generation:nextBinding.generation})
 expect(()=>wire!.decide(nextBinding,activeApproval.requestId,'once')).toThrow('stale coordinator attachment')
 expect(await activeError).toMatchObject({message:'stale coordinator attachment'})
 expect(wire!.approvalFor(nextBinding)).toBeNull()
 const finalBinding=b.attachCoordinator({provider:'codex',sessionId:'session',pane:'pane-1',windowKey:'window-1',connection:'connection-5'})
 await trustedTray(b,finalBinding)
 const closing=wire!.approve(finalBinding,'closing','host-a',root)
 const closingError=closing.catch((error:unknown)=>error)
 const queued=wire!.approve(finalBinding,'queued','host-a',root)
 const queuedError=queued.catch((error:unknown)=>error)
 wire!.close()
 expect(await closingError).toMatchObject({message:'remote wire closed'})
 expect(await queuedError).toMatchObject({message:'remote wire closed'})
 expect(wire!.approvalFor(finalBinding)).toBeNull()
 expect(()=>wire!.decide(finalBinding,'missing','once')).toThrow('remote wire closed')
})

test('call sends a v2 envelope pinned to the host and validates hello and operation responses',async()=>{
 const {b,binding}=await setup()
 const win=await hostWindow(b,binding.windowKey),other=await hostWindow(b,'window-other')
 const helloPayload:Payload={owner:binding.id,op:'hello',args:{details:true},project}
 const pending=wire!.call(binding,'host-a',helloPayload)
 const sendEvent=await win.next(1)
 expect(sendEvent).toMatchObject({type:'remote_request',action:'send',host:'host-a',windowKey:'window-1',pane:'pane-1',generation:binding.generation,coordinatorId:binding.id})
 const envelope=sendEvent.envelope!
 expect(Object.keys(envelope).sort()).toEqual(['body','host','requestId','v'])
 expect(envelope).toMatchObject({v:2,requestId:sendEvent.requestId,host:'host-a'})
 expect(JSON.parse(envelope.body)).toEqual(helloPayload)
 const hello={version:2,receiver_id:receiverId,enabled:true,workspace:'/remote/ws',info:{os:'linux'},extra:'drop'}
 wire!.reply({requestId:sendEvent.requestId,windowKey:binding.windowKey,result:response(envelope,hello)})
 expect(await pending).toEqual({version:2,receiver_id:receiverId,enabled:true,workspace:'/remote/ws',info:{os:'linux'}})
 const disabled=wire!.call(binding,'host-a',helloPayload)
 const disabledEvent=await win.next(2)
 wire!.reply({requestId:disabledEvent.requestId,windowKey:binding.windowKey,result:response(disabledEvent.envelope!,{version:2,receiver_id:receiverId,enabled:false})})
 expect(await disabled).toEqual({version:2,receiver_id:receiverId,enabled:false})
 const execPayload:Payload={owner:binding.id,op:'exec',args:{job_id:'rj_x',argv:['echo','ok'],cwd:'/remote/ws'},project,receiver_id:receiverId}
 const exec=wire!.call(binding,'host-a',execPayload)
 const execEvent=await win.next(3)
 expect(JSON.parse(execEvent.envelope!.body)).toEqual(execPayload)
 const result={job_id:'rj_x',state:'running'}
 wire!.reply({requestId:execEvent.requestId,windowKey:binding.windowKey,result:response(execEvent.envelope!,result)})
 expect(await exec).toEqual(result)
 const denied=wire!.call(binding,'host-a',execPayload)
 const deniedEvent=await win.next(4)
 wire!.reply({requestId:deniedEvent.requestId,windowKey:binding.windowKey,error:'receiver changed',remote:true})
 const deniedError=await denied.catch((error:unknown)=>error)
 expect(deniedError).toBeInstanceOf(Error)
 if(!(deniedError instanceof Error))throw new Error('expected Error')
 expect(deniedError.message).toBe('receiver changed')
 expect(remoteFlag(deniedError)).toBe(true)
 const delivery=wire!.call(binding,'host-a',{...helloPayload,args:{delivery_folder:'downloads'}})
 const deliveryEvent=await win.next(5)
 const deliveredHello={version:2,receiver_id:receiverId,enabled:true,workspace:'/remote/ws',delivery_root:'/remote/Downloads'}
 wire!.reply({requestId:deliveryEvent.requestId,windowKey:binding.windowKey,result:response(deliveryEvent.envelope!,{...deliveredHello,extra:'drop'})})
 expect(await delivery).toEqual(deliveredHello)
 expect(other.events).toEqual([])
})

test('call rejects malformed responses, receiver mismatches and leaked disabled hello data',async()=>{
 const {b,binding}=await setup()
 const win=await hostWindow(b,binding.windowKey)
 const execPayload:Payload={owner:binding.id,op:'exec',args:{job_id:'rj_x'},project,receiver_id:receiverId}
 const cases:Array<(envelope:Envelope)=>unknown>=[
  envelope=>({v:1,requestId:envelope.requestId,receiver_id:receiverId,body:'{}'}),
  envelope=>({v:2,requestId:'other',receiver_id:receiverId,body:'{}'}),
  envelope=>({v:2,requestId:envelope.requestId,receiver_id:otherReceiverId,body:'{}'}),
  envelope=>({v:2,requestId:envelope.requestId,receiver_id:'bad',body:'{}'}),
  envelope=>({v:2,requestId:envelope.requestId,receiver_id:receiverId,body:{}}),
  envelope=>({v:2,requestId:envelope.requestId,receiver_id:receiverId,body:'not json'}),
  envelope=>response(envelope,{ok:true},otherReceiverId)
 ]
 for(const build of cases){
  const pending=wire!.call(binding,'host-a',execPayload)
  const event=await win.next(win.events.length+1)
  const bad=build(event.envelope!)
  expect(()=>wire!.reply({requestId:event.requestId,windowKey:binding.windowKey,result:bad})).toThrow('invalid remote response')
  await expect(pending).rejects.toThrow('invalid remote response')
 }
 const helloPayload:Payload={owner:binding.id,op:'hello',args:{},project}
 const helloCases:Array<(envelope:Envelope)=>unknown>=[
  envelope=>response(envelope,{version:2,receiver_id:otherReceiverId,enabled:true,workspace:'/remote/ws'}),
  envelope=>response(envelope,{version:2,receiver_id:receiverId,enabled:true}),
  envelope=>response(envelope,{version:2,receiver_id:receiverId,enabled:true,workspace:'/remote/ws',delivery_root:null}),
  envelope=>response(envelope,{version:2,receiver_id:receiverId,enabled:true,workspace:'/remote/ws',delivery_root:'/remote/\0Downloads'}),
  envelope=>response(envelope,{version:2,receiver_id:receiverId,enabled:false,delivery_root:'/remote/Downloads'}),
  envelope=>response(envelope,{version:2,receiver_id:receiverId,enabled:false,workspace:'/remote/ws'}),
  envelope=>response(envelope,{version:2,receiver_id:receiverId,enabled:false,info:{os:'linux'}}),
  envelope=>response(envelope,{version:1,receiver_id:receiverId,enabled:true,workspace:'/remote/ws'})
 ]
 for(const build of helloCases){
  const pending=wire!.call(binding,'host-a',helloPayload)
  const event=await win.next(win.events.length+1)
  const bad=build(event.envelope!)
  expect(()=>wire!.reply({requestId:event.requestId,windowKey:binding.windowKey,result:bad})).toThrow('invalid remote response')
  await expect(pending).rejects.toThrow('invalid remote response')
 }
})

test('call validates payload shape, ownership, target host and project',async()=>{
 const {b,binding}=await setup()
 const win=await hostWindow(b,binding.windowKey)
 const good:Payload={owner:binding.id,op:'hello',args:{},project}
 await expect(wire!.call(binding,'host-a',{...good,owner:'other'})).rejects.toThrow('remote payload owner mismatch')
 await expect(wire!.call(binding,'host-a',{...good,approved:false} as unknown as Payload)).rejects.toThrow('invalid remote payload')
 await expect(wire!.call(binding,'host-a',{...good,project:'bad'})).rejects.toThrow('invalid remote payload')
 await expect(wire!.call(binding,'host-a',{...good,op:'exec'})).rejects.toThrow('invalid remote payload')
 await expect(wire!.call(binding,'host-a',{...good,op:'exec',receiver_id:'bad'})).rejects.toThrow('invalid remote payload')
 await expect(wire!.call(binding,'host-a',{...good,args:undefined})).rejects.toThrow('invalid remote payload')
 await expect(wire!.call(binding,' host-a',good)).rejects.toThrow('invalid remote host')
 await expect(wire!.call(binding,'local',good)).rejects.toThrow('invalid remote host')
 await expect(wire!.call(binding,'@current',good)).rejects.toThrow('invalid remote host')
 expect(win.events).toEqual([])
})

test('fails closed when the binding is replaced before or after a reply',async()=>{
 const {b,binding}=await setup()
 const win=await hostWindow(b,binding.windowKey)
 const before=wire!.list(binding)
 const firstEvent=await win.next(1)
 b.coordinators.detach({pane:binding.pane,connection:binding.connection,generation:binding.generation})
 expect(()=>wire!.reply({requestId:firstEvent.requestId,windowKey:binding.windowKey,result:[]})).toThrow('stale coordinator attachment')
 await expect(before).rejects.toThrow('stale coordinator attachment')
 await expect(wire!.list(binding)).rejects.toThrow('stale coordinator attachment')
 expect(win.events).toHaveLength(1)
 const replacement=b.attachCoordinator({provider:'codex',sessionId:'session',pane:'pane-1',windowKey:'window-2',connection:'connection-2'})
 const nextWin=await hostWindow(b,'window-2')
 const after=wire!.list(replacement)
 const secondEvent=await nextWin.next(1)
 wire!.reply({requestId:secondEvent.requestId,windowKey:'window-2',result:[]})
 b.coordinators.detach({pane:replacement.pane,connection:replacement.connection,generation:replacement.generation})
 await expect(after).rejects.toThrow('stale coordinator attachment')
})

test('times out window requests, rejects late replies, and close rejects pending work',async()=>{
 const {b,binding}=await setup('40')
 const win=await hostWindow(b,binding.windowKey)
 const timeoutError=await wire!.list(binding).catch((error:unknown)=>error)
 expect(timeoutError).toBeInstanceOf(Error)
 if(!(timeoutError instanceof Error))throw new Error('expected Error')
 expect(timeoutError.message).toBe('remote request timed out')
 expect(remoteFlag(timeoutError)).toBeUndefined()
 const firstEvent=await win.next(1)
 expect(()=>wire!.reply({requestId:firstEvent.requestId,windowKey:binding.windowKey,result:[]})).toThrow('unknown remote request')
 const pending=wire!.list(binding)
 const pendingEvent=await win.next(2)
 const pendingError=pending.catch((error:unknown)=>error)
 process.env.TERN_ORCH_REMOTE_TIMEOUT_MS='5000'
 wire!.close()
 expect(await pendingError).toMatchObject({message:'remote wire closed'})
 expect(()=>wire!.reply({requestId:pendingEvent.requestId,windowKey:binding.windowKey,result:[]})).toThrow('remote wire closed')
 await expect(wire!.list(binding)).rejects.toThrow('remote wire closed')
})

test('fails closed without a host window sender and preserves empty window keys',async()=>{
 const {b,binding}=await setup()
 const legacy:WireEvent[]=[]
 b.winSubs.set(binding.windowKey,new Set([(event:WireEvent)=>legacy.push(event)]))
 await expect(wire!.list(binding)).rejects.toThrow('coordinator window is not connected')
 expect(legacy).toEqual([])
 await expect(wire!.list({...binding,generation:binding.generation+1})).rejects.toThrow('stale coordinator attachment')
 const empty=b.attachCoordinator({provider:'codex',sessionId:'session-empty',pane:'pane-empty',windowKey:'',connection:'connection-empty'})
 const win=await hostWindow(b,'')
 const listing=wire!.list(empty)
 const listEvent=await win.next(1)
 expect(listEvent).toMatchObject({windowKey:'',pane:'pane-empty',action:'list'})
 expect(()=>wire!.reply({requestId:listEvent.requestId,windowKey:'other',result:[]})).toThrow('remote reply window mismatch')
 wire!.reply({requestId:listEvent.requestId,windowKey:'',result:[]})
 expect(await listing).toEqual([])
 await expect(wire!.approve(empty,'empty window','host-a',root)).rejects.toThrow('remote approval unavailable')
 expect(win.events).toHaveLength(1)
 const payload:Payload={owner:empty.id,op:'hello',args:{},project}
 const call=wire!.call(empty,'host-a',payload)
 const callEvent=await win.next(2)
 expect(callEvent.envelope).toMatchObject({v:2,host:'host-a',requestId:callEvent.requestId})
 expect(JSON.parse(callEvent.envelope!.body)).toEqual(payload)
 wire!.reply({requestId:callEvent.requestId,windowKey:'',result:response(callEvent.envelope!,{version:2,receiver_id:receiverId,enabled:false})})
 expect(await call).toEqual({version:2,receiver_id:receiverId,enabled:false})
})
type HeadlessEvent={requestId:string;windowKey:string;action:'list'|'send';host?:string;envelope?:Envelope}
type HeadlessCall={event:HeadlessEvent;valid:()=>boolean;signal:AbortSignal}

function injectHeadless(b:Broker,handler:(call:HeadlessCall)=>Promise<unknown>){
 const calls:HeadlessCall[]=[]
 Reflect.set(b,'remoteHeadless',{
  request(event:HeadlessEvent,valid:()=>boolean,signal:AbortSignal){
   const call={event,valid,signal}
   calls.push(call)
   return handler(call)
  },
  async close(){},
  fetch(){return new Response(null,{status:404})},
 })
 return calls
}

test('falls back to the headless bridge only when no desktop window stream is connected',async()=>{
 const {b,binding}=await setup()
 const calls=injectHeadless(b,call=>{
  if(call.event.action==='list'){
   const result:Host[]=[{id:7,name:'host-a',state:'connected',kind:'remote'}]
   return Promise.resolve({requestId:call.event.requestId,windowKey:binding.windowKey,result})
  }
  const envelope=call.event.envelope!
  return Promise.resolve({requestId:call.event.requestId,windowKey:binding.windowKey,result:response(envelope,{job_id:'rj_x',state:'running'})})
 })
 const listing=wire!.list(binding)
 expect(calls).toHaveLength(1)
 expect(calls[0]!.event).toMatchObject({windowKey:'window-1',action:'list'})
 expect(calls[0]!.event).not.toHaveProperty('host')
 expect(calls[0]!.valid()).toBe(true)
 expect(calls[0]!.signal.aborted).toBe(false)
 expect(await listing).toEqual([{id:7,name:'host-a',state:'connected',kind:'remote'}])
 const payload:Payload={owner:binding.id,op:'exec',args:{job_id:'rj_x'},project,receiver_id:receiverId}
 const result=await wire!.call(binding,'host-a',payload)
 expect(calls).toHaveLength(2)
 expect(calls[1]!.event).toMatchObject({windowKey:'window-1',action:'send',host:'host-a'})
 expect(calls[1]!.event.envelope).toMatchObject({v:2,host:'host-a',requestId:calls[1]!.event.requestId})
 expect(JSON.parse(calls[1]!.event.envelope!.body as string)).toEqual(payload)
 expect(result).toEqual({job_id:'rj_x',state:'running'})
})

test('aborting a window hello rejects late replies without dispatching a fallback',async()=>{
 const {b,binding}=await setup()
 const win=await hostWindow(b,binding.windowKey)
 const calls=injectHeadless(b,()=>Promise.resolve({}))
 const payload:Payload={owner:binding.id,op:'hello',args:{},project}
 const abort=new AbortController()
 const pending=wire!.call(binding,'host-a',payload,abort.signal)
 const event=await win.next()
 abort.abort()
 const result=response(event.envelope!,{version:2,receiver_id:receiverId,enabled:false})
 expect(()=>wire!.reply({requestId:event.requestId,windowKey:binding.windowKey,result})).toThrow('unknown remote request')
 await expect(pending).rejects.toThrow('remote request aborted')
 await expect(wire!.call(binding,'host-a',payload,abort.signal)).rejects.toThrow('remote request aborted')
 expect(win.events).toHaveLength(1)
 expect(calls).toEqual([])
})

test('aborting during window selection prevents headless dispatch',async()=>{
 const {b,binding}=await setup()
 const calls=injectHeadless(b,()=>Promise.resolve({}))
 const abort=new AbortController()
 b.sendWindowRemote=()=>{abort.abort();return false}
 await expect(wire!.call(binding,'host-a',{owner:binding.id,op:'hello',args:{},project},abort.signal)).rejects.toThrow('remote request aborted')
 expect(calls).toEqual([])
})

test('aborting a headless hello stops only its helper and ignores its late reply',async()=>{
 const {b,binding}=await setup()
 const first=Promise.withResolvers<unknown>(),second=Promise.withResolvers<unknown>()
 const calls=injectHeadless(b,call=>call.event.host==='host-a'?first.promise:second.promise)
 const payload:Payload={owner:binding.id,op:'hello',args:{},project}
 const abort=new AbortController(),other=new AbortController()
 const pending=wire!.call(binding,'host-a',payload,abort.signal)
 const sibling=wire!.call(binding,'host-b',payload,other.signal)
 const hello={version:2,receiver_id:receiverId,enabled:false}
 abort.abort()
 expect(calls[0]!.signal.aborted).toBe(true)
 expect(calls[0]!.valid()).toBe(false)
 expect(calls[1]!.signal.aborted).toBe(false)
 expect(calls[1]!.valid()).toBe(true)
 for(const [index,deferred] of [first,second].entries()){
  const {event}=calls[index]!
  deferred.resolve({requestId:event.requestId,windowKey:binding.windowKey,result:response(event.envelope!,hello)})
 }
 await expect(pending).rejects.toThrow('remote request aborted')
 expect(await sibling).toEqual(hello)
 other.abort()
 expect(calls[1]!.signal.aborted).toBe(false)
 expect(calls).toHaveLength(2)
})

test('prefers the desktop window stream and never falls back on timeout or send failure',async()=>{
 const {b,binding}=await setup('40')
 const win=await hostWindow(b,binding.windowKey)
 const calls=injectHeadless(b,()=>Promise.resolve({}))
 await expect(wire!.list(binding)).rejects.toThrow('remote request timed out')
 expect(win.events).toHaveLength(1)
 expect(calls).toEqual([])
 const original=b.sendWindowRemote.bind(b)
 b.sendWindowRemote=()=>{throw new Error('send failed')}
 try{
  await expect(wire!.list(binding)).rejects.toThrow('send failed')
 }finally{
  b.sendWindowRemote=original
 }
 expect(calls).toEqual([])
})

test('rechecks binding ownership after headless startup and rejects stale headless replies',async()=>{
 const {b,binding}=await setup()
 const deferred=Promise.withResolvers<unknown>()
 const calls=injectHeadless(b,()=>deferred.promise)
 const listing=wire!.list(binding)
 expect(calls).toHaveLength(1)
 expect(calls[0]!.valid()).toBe(true)
 b.coordinators.detach({pane:binding.pane,connection:binding.connection,generation:binding.generation})
 expect(calls[0]!.valid()).toBe(false)
 deferred.reject(new Error('remote request is no longer valid'))
 await expect(listing).rejects.toThrow('stale coordinator attachment')
 expect(()=>wire!.reply({requestId:calls[0]!.event.requestId,windowKey:binding.windowKey,result:[]})).toThrow('unknown remote request')
 const replacement=b.attachCoordinator({provider:'codex',sessionId:'session',pane:'pane-1',windowKey:'window-1',connection:'connection-2'})
 const mismatch=Promise.withResolvers<unknown>()
 const badCalls=injectHeadless(b,()=>mismatch.promise)
 const bad=wire!.list(replacement)
 mismatch.resolve({requestId:badCalls[0]!.event.requestId,windowKey:'other-window',result:[]})
 await expect(bad).rejects.toThrow('remote reply window mismatch')
 const remoteError=Promise.withResolvers<unknown>()
 const errorCalls=injectHeadless(b,()=>remoteError.promise)
 const failed=wire!.call(replacement,'host-a',{owner:replacement.id,op:'hello',args:{},project})
 remoteError.resolve({requestId:errorCalls[0]!.event.requestId,windowKey:replacement.windowKey,error:'receiver changed',remote:true})
 const rejection=await failed.catch((error:unknown)=>error)
 expect(rejection).toBeInstanceOf(Error)
 if(!(rejection instanceof Error))throw new Error('expected Error')
 expect(rejection.message).toBe('receiver changed')
 expect(remoteFlag(rejection)).toBe(true)
})

test('headless requests share one abort signal and cancel pending work on close',async()=>{
 const {b,binding}=await setup()
 const pending:Array<{resolve:(value:unknown)=>void}>=[]
 const calls=injectHeadless(b,()=>{
  const deferred=Promise.withResolvers<unknown>()
  pending.push(deferred)
  return deferred.promise
 })
 const first=wire!.list(binding)
 const second=wire!.list(binding)
 const firstResult=first.catch((error:unknown)=>error)
 const secondResult=second.catch((error:unknown)=>error)
 expect(calls).toHaveLength(2)
 expect(calls[0]!.signal).toBe(calls[1]!.signal)
 expect(calls[0]!.signal.aborted).toBe(false)
 wire!.close()
 expect(calls[0]!.signal.aborted).toBe(true)
 const firstError=await firstResult
 const secondError=await secondResult
 expect(firstError).toBeInstanceOf(Error)
 expect(secondError).toBeInstanceOf(Error)
 expect((firstError as Error).message).toBe('remote wire closed')
 expect((secondError as Error).message).toBe('remote wire closed')
 pending[0]!.resolve({requestId:calls[0]!.event.requestId,windowKey:binding.windowKey,result:[]})
 await Promise.resolve()
 expect(()=>wire!.reply({requestId:calls[0]!.event.requestId,windowKey:binding.windowKey,result:[]})).toThrow('remote wire closed')
})

test('headless replies arriving after timeout are ignored',async()=>{
 const {b,binding}=await setup('40')
 const deferred=Promise.withResolvers<unknown>()
 const calls=injectHeadless(b,()=>deferred.promise)
 await expect(wire!.list(binding)).rejects.toThrow('remote request timed out')
 deferred.resolve({requestId:calls[0]!.event.requestId,windowKey:binding.windowKey,result:[]})
 await Promise.resolve()
 expect(()=>wire!.reply({requestId:calls[0]!.event.requestId,windowKey:binding.windowKey,result:[]})).toThrow('unknown remote request')
})
