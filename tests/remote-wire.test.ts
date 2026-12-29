import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'
import type {Host,Payload} from '../src/remote-policy'
import {RemoteWire} from '../src/remote-wire'

type Envelope={v:number;requestId:string;host:string;body:string}
type WireEvent={type:string;requestId:string;windowKey:string;pane:string;generation:number;coordinatorId:string;action:string;host?:string;projectRoot?:string;provider?:string;detail?:string;onceOnly?:boolean;envelope?:Envelope}
type HostWindow={events:WireEvent[];next:(count?:number)=>Promise<WireEvent>;close:()=>Promise<void>}

const receiverId='a'.repeat(32)
const otherReceiverId='b'.repeat(32)
const project='1'.repeat(32)
const root='/work/project'

let dir:string|undefined,broker:Broker|undefined,wire:RemoteWire|undefined,previousTimeout:string|undefined
const windows:HostWindow[]=[]

afterEach(async()=>{
 for(const win of windows.splice(0))await win.close()
 wire?.close()
 try{await broker?.stop()}finally{
  if(previousTimeout===undefined)delete process.env.TERN_ORCH_REMOTE_TIMEOUT_MS
  else process.env.TERN_ORCH_REMOTE_TIMEOUT_MS=previousTimeout
  if(dir)rmSync(dir,{recursive:true,force:true})
  dir=undefined;broker=undefined;wire=undefined;previousTimeout=undefined
 }
})

async function setup(timeout='5000'){
 dir=mkdtempSync(join(tmpdir(),'orch-remote-wire-'))
 previousTimeout=process.env.TERN_ORCH_REMOTE_TIMEOUT_MS
 process.env.TERN_ORCH_REMOTE_TIMEOUT_MS=timeout
 broker=new Broker({dataDir:dir,runtimeFactory:()=>({async start(){},async stop(){}})})
 await broker.start()
 wire=new RemoteWire(broker)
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

test('list and approve carry scoped picker fields and preserve approval detail',async()=>{
 const {b,binding}=await setup()
 const win=await hostWindow(b,binding.windowKey),other=await hostWindow(b,'window-other')
 const listing=wire!.list(binding)
 const listEvent=await win.next(1)
 expect(listEvent).toMatchObject({type:'remote_request',windowKey:'window-1',pane:'pane-1',generation:binding.generation,coordinatorId:binding.id,action:'list'})
 const hosts:Host[]=[{id:7,name:'host-a',state:'connected',kind:'remote',rtt_ms:3,compatible:true,error:'slow',info:{os:'linux'},enabled:true,workspace:'/remote/ws',receiver_id:receiverId}]
 wire!.reply({requestId:listEvent.requestId,windowKey:binding.windowKey,result:[{...hosts[0],extra:'drop'}]})
 expect(await listing).toEqual(hosts)
 const detail='approve '.repeat(1000)
 const approval=wire!.approve(binding,detail,'host-a',root)
 const approveEvent=await win.next(2)
 expect(approveEvent).toMatchObject({type:'remote_request',action:'approve',windowKey:'window-1',pane:'pane-1',generation:binding.generation,coordinatorId:binding.id,host:'host-a',projectRoot:root,detail,onceOnly:false,provider:'codex'})
 expect(approveEvent.requestId).not.toBe(listEvent.requestId)
 wire!.reply({requestId:approveEvent.requestId,windowKey:binding.windowKey,result:'session'})
 expect(await approval).toBe('session')
 expect(other.events).toEqual([])
})

test('scoped decisions validate onceOnly approvals and reject legacy booleans',async()=>{
 const {b,binding}=await setup()
 const win=await hostWindow(b,binding.windowKey)
 const broad=wire!.approve(binding,'overwrite','host-a',root,true)
 const broadEvent=await win.next(1)
 expect(broadEvent.onceOnly).toBe(true)
 expect(()=>wire!.reply({requestId:broadEvent.requestId,windowKey:binding.windowKey,result:'session'})).toThrow('malformed remote approval')
 await expect(broad).rejects.toThrow('malformed remote approval')
 const once=wire!.approve(binding,'overwrite','host-a',root,true)
 const onceEvent=await win.next(2)
 wire!.reply({requestId:onceEvent.requestId,windowKey:binding.windowKey,result:'once'})
 expect(await once).toBe('once')
 const deny=wire!.approve(binding,'overwrite','host-a',root,true)
 const denyEvent=await win.next(3)
 wire!.reply({requestId:denyEvent.requestId,windowKey:binding.windowKey,result:'deny'})
 expect(await deny).toBe('deny')
 const scoped=wire!.approve(binding,'project','host-a',root)
 const scopedEvent=await win.next(4)
 wire!.reply({requestId:scopedEvent.requestId,windowKey:binding.windowKey,result:'project'})
 expect(await scoped).toBe('project')
 const boolean=wire!.approve(binding,'boolean','host-a',root)
 const booleanEvent=await win.next(5)
 expect(()=>wire!.reply({requestId:booleanEvent.requestId,windowKey:binding.windowKey,result:true})).toThrow('malformed remote approval')
 await expect(boolean).rejects.toThrow('malformed remote approval')
 const invalid=wire!.approve(binding,'invalid','host-a',root)
 const invalidEvent=await win.next(6)
 expect(()=>wire!.reply({requestId:invalidEvent.requestId,windowKey:binding.windowKey,result:'always'})).toThrow('malformed remote approval')
 await expect(invalid).rejects.toThrow('malformed remote approval')
})

test('serializes remote approvals per window and never dispatches stale or closed queued work',async()=>{
 const {b,binding}=await setup()
 const win=await hostWindow(b,binding.windowKey),otherWin=await hostWindow(b,'window-2')
 const otherBinding=b.attachCoordinator({provider:'codex',sessionId:'session-2',pane:'pane-2',windowKey:'window-2',connection:'connection-2'})
 const first=wire!.approve(binding,'first','host-a',root)
 const firstEvent=await win.next(1)
 const second=wire!.approve(binding,'second','host-a',root)
 expect(win.events).toHaveLength(1)
 const other=wire!.approve(otherBinding,'other','host-b','/work/other')
 const otherEvent=await otherWin.next(1)
 expect(otherEvent.detail).toBe('other')
 wire!.reply({requestId:otherEvent.requestId,windowKey:otherBinding.windowKey,result:'once'})
 expect(await other).toBe('once')
 wire!.reply({requestId:firstEvent.requestId,windowKey:binding.windowKey,result:'deny'})
 expect(await first).toBe('deny')
 const secondEvent=await win.next(2)
 expect(secondEvent.detail).toBe('second')
 wire!.reply({requestId:secondEvent.requestId,windowKey:binding.windowKey,result:'session'})
 expect(await second).toBe('session')
 const third=wire!.approve(binding,'third','host-a',root)
 const thirdEvent=await win.next(3)
 const fourth=wire!.approve(binding,'fourth','host-a',root)
 expect(win.events).toHaveLength(3)
 const thirdError=third.catch((error:unknown)=>error)
 const fourthError=fourth.catch((error:unknown)=>error)
 b.coordinators.detach({pane:binding.pane,connection:binding.connection,generation:binding.generation})
 expect(()=>wire!.reply({requestId:thirdEvent.requestId,windowKey:binding.windowKey,result:'once'})).toThrow('stale coordinator attachment')
 expect(await thirdError).toMatchObject({message:'stale coordinator attachment'})
 expect(await fourthError).toMatchObject({message:'stale coordinator attachment'})
 expect(win.events).toHaveLength(3)
 const replacement=b.attachCoordinator({provider:'codex',sessionId:'session',pane:'pane-1',windowKey:'window-1',connection:'connection-3'})
 const fifth=wire!.approve(replacement,'fifth','host-a',root)
 expect((await win.next(4)).detail).toBe('fifth')
 const sixth=wire!.approve(replacement,'sixth','host-a',root)
 expect(win.events).toHaveLength(4)
 const fifthError=fifth.catch((error:unknown)=>error)
 const sixthError=sixth.catch((error:unknown)=>error)
 wire!.close()
 expect(await fifthError).toMatchObject({message:'remote wire closed'})
 expect(await sixthError).toMatchObject({message:'remote wire closed'})
 expect(win.events).toHaveLength(4)
})

test('clears a stale active approval on reconnect before dispatching the replacement',async()=>{
 const {b,binding}=await setup()
 const win=await hostWindow(b,binding.windowKey)
 const first=wire!.approve(binding,'first','host-a',root)
 const firstEvent=await win.next(1)
 const firstError=first.catch((error:unknown)=>error)
 b.coordinators.detach({pane:binding.pane,connection:binding.connection,generation:binding.generation})
 const replacement=b.attachCoordinator({provider:'codex',sessionId:'session',pane:'pane-1',windowKey:'window-1',connection:'connection-2'})
 const second=wire!.approve(replacement,'second','host-a',root)
 const secondEvent=await win.next(2)
 expect(secondEvent.detail).toBe('second')
 expect(secondEvent.provider).toBe('codex')
 expect(await firstError).toMatchObject({message:'stale coordinator attachment'})
 expect(firstEvent.requestId).not.toBe(secondEvent.requestId)
 wire!.reply({requestId:secondEvent.requestId,windowKey:'window-1',result:'once'})
 expect(await second).toBe('once')
})

test('rejects malformed replies and replies bound to another window',async()=>{
 const {b,binding}=await setup()
 const win=await hostWindow(b,binding.windowKey)
 const listing=wire!.list(binding)
 const listEvent=await win.next(1)
 expect(()=>wire!.reply({requestId:listEvent.requestId,windowKey:'window-other',result:[]})).toThrow('remote reply window mismatch')
 expect(()=>wire!.reply({requestId:listEvent.requestId,windowKey:binding.windowKey,error:'denied',result:[]})).toThrow('malformed remote reply')
 expect(()=>wire!.reply({requestId:'missing',windowKey:binding.windowKey,result:[]})).toThrow('unknown remote request')
 expect(()=>wire!.reply({requestId:listEvent.requestId,windowKey:binding.windowKey,result:[{id:1,name:'host-a',state:'connected',kind:'remote'},{id:1,name:'host-b',state:'connected',kind:'remote'}]})).toThrow('duplicate remote host identity')
 await expect(listing).rejects.toThrow('duplicate remote host identity')
 const approval=wire!.approve(binding,'yes','host-a',root)
 const approveEvent=await win.next(2)
 expect(()=>wire!.reply({requestId:approveEvent.requestId,windowKey:binding.windowKey,result:1})).toThrow('malformed remote approval')
 await expect(approval).rejects.toThrow('malformed remote approval')
 const second=wire!.list(binding)
 const secondEvent=await win.next(3)
 expect(()=>wire!.reply({requestId:secondEvent.requestId,windowKey:binding.windowKey,result:[{id:1,name:'host-a',state:'connected'}]})).toThrow('malformed remote host')
 await expect(second).rejects.toThrow('malformed remote host')
 for(const badHost of [{id:1,name:'host-a',state:'connected',kind:'remote',enabled:'yes'},{id:1,name:'host-a',state:'connected',kind:'remote',workspace:''},{id:1,name:'host-a',state:'connected',kind:'remote',receiver_id:'nope'}]){
  const pending=wire!.list(binding)
  const event=await win.next(win.events.length+1)
  expect(()=>wire!.reply({requestId:event.requestId,windowKey:binding.windowKey,result:[badHost]})).toThrow('malformed remote host')
  await expect(pending).rejects.toThrow('malformed remote host')
 }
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
 await expect(wire!.approve(binding,'','host-a',root)).rejects.toThrow('invalid approval detail')
 await expect(wire!.approve(binding,'detail','local',root)).rejects.toThrow('invalid remote host')
 await expect(wire!.approve(binding,'detail','host-a','')).rejects.toThrow('invalid approval project root')
 await expect(wire!.approve(binding,'detail','host-a',root,'yes' as unknown as boolean)).rejects.toThrow('invalid approval scope')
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

test('times out requests, rejects late replies, and close rejects pending work',async()=>{
 const {b,binding}=await setup('40')
 const win=await hostWindow(b,binding.windowKey)
 const timeoutError=await wire!.list(binding).catch((error:unknown)=>error)
 expect(timeoutError).toBeInstanceOf(Error)
 if(!(timeoutError instanceof Error))throw new Error('expected Error')
 expect(timeoutError.message).toBe('remote request timed out')
 expect(remoteFlag(timeoutError)).toBeUndefined()
 const firstEvent=await win.next(1)
 expect(()=>wire!.reply({requestId:firstEvent.requestId,windowKey:binding.windowKey,result:[]})).toThrow('unknown remote request')
 const first=wire!.approve(binding,'first','host-a',root)
 const firstError=first.catch((error:unknown)=>error)
 await win.next(2)
 const second=wire!.approve(binding,'second','host-a',root)
 process.env.TERN_ORCH_REMOTE_TIMEOUT_MS='5000'
 expect(await firstError).toMatchObject({message:'remote request timed out'})
 const secondEvent=await win.next(3)
 expect(secondEvent.detail).toBe('second')
 const pending=wire!.list(binding)
 const pendingEvent=await win.next(4)
 const pendingError=pending.catch((error:unknown)=>error)
 const secondError=second.catch((error:unknown)=>error)
 wire!.close()
 expect(await pendingError).toMatchObject({message:'remote wire closed'})
 expect(await secondError).toMatchObject({message:'remote wire closed'})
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
 const approval=wire!.approve(empty,'empty window','host-a',root)
 const approveEvent=await win.next(2)
 expect(approveEvent).toMatchObject({windowKey:'',action:'approve',host:'host-a',projectRoot:root,onceOnly:false,provider:'codex'})
 wire!.reply({requestId:approveEvent.requestId,windowKey:'',result:'deny'})
 expect(await approval).toBe('deny')
 const payload:Payload={owner:empty.id,op:'hello',args:{},project}
 const call=wire!.call(empty,'host-a',payload)
 const callEvent=await win.next(3)
 expect(callEvent.envelope).toMatchObject({v:2,host:'host-a',requestId:callEvent.requestId})
 expect(JSON.parse(callEvent.envelope!.body)).toEqual(payload)
 wire!.reply({requestId:callEvent.requestId,windowKey:'',result:response(callEvent.envelope!,{version:2,receiver_id:receiverId,enabled:false})})
 expect(await call).toEqual({version:2,receiver_id:receiverId,enabled:false})
})
