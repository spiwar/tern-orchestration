import {afterEach,expect,test} from 'bun:test'
import {randomBytes} from 'node:crypto'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'
import {RemoteAuth,type Payload} from '../src/remote-policy'
import {RemoteWire} from '../src/remote-wire'

type WireEvent={type:string;requestId:string;windowKey:string;pane:string;generation:number;coordinatorId:string;action:string;host?:string;detail?:string;envelope?:unknown}
type HostWindow={events:WireEvent[];next:(count?:number)=>Promise<WireEvent>;close:()=>Promise<void>}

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
 const hostDir=join(dir,'host')
 mkdirSync(hostDir,{recursive:true})
 const key=randomBytes(32).toString('hex')
 const operations=['exec','cancel','upload','download','info']
 writeFileSync(join(dir,'remote.json'),JSON.stringify({name:'controller',peers:[{name:'host-a',key,mode:'trusted',roots:[dir],operations,commands:[]}]}))
 writeFileSync(join(hostDir,'remote.json'),JSON.stringify({name:'host-a',peers:[{name:'controller',key,mode:'trusted',roots:[dir],operations,commands:[]}]}))
 broker=new Broker({dataDir:dir,runtimeFactory:()=>({async start(){},async stop(){}})})
 await broker.start()
 wire=new RemoteWire(broker)
 const binding=broker.attachCoordinator({provider:'codex',sessionId:'session',pane:'pane-1',windowKey:'window-1',connection:'connection-1'})
 return {b:broker,binding,hostDir}
}

function remoteFlag(error:unknown){
 if(!error||typeof error!=='object'||!('remote' in error))return undefined
 return error.remote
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

test('list and approve use the exact window sender and preserve approval detail',async()=>{
 const {b,binding}=await setup()
 const win=await hostWindow(b,binding.windowKey),other=await hostWindow(b,'window-other')
 const listing=wire!.list(binding)
 const listEvent=await win.next(1)
 expect(listEvent).toMatchObject({type:'remote_request',windowKey:'window-1',pane:'pane-1',generation:binding.generation,coordinatorId:binding.id,action:'list'})
 wire!.reply({requestId:listEvent.requestId,windowKey:binding.windowKey,result:[{id:7,name:'host-a',state:'connected',kind:'remote',rtt_ms:3,compatible:true,error:'slow',info:{os:'linux'},extra:'drop'}]})
 expect(await listing).toEqual([{id:7,name:'host-a',state:'connected',kind:'remote',rtt_ms:3,compatible:true,error:'slow',info:{os:'linux'}}])
 const detail='approve '.repeat(1000)
 const approval=wire!.approve(binding,detail)
 const approveEvent=await win.next(2)
 expect(approveEvent).toMatchObject({type:'remote_request',action:'approve',windowKey:'window-1',pane:'pane-1',generation:binding.generation,coordinatorId:binding.id})
 expect(approveEvent.detail).toBe(detail)
 expect(approveEvent.requestId).not.toBe(listEvent.requestId)
 wire!.reply({requestId:approveEvent.requestId,windowKey:binding.windowKey,result:true})
 expect(await approval).toBe(true)
 expect(other.events).toEqual([])
})

test('serializes remote approvals per window and never dispatches stale or closed queued work',async()=>{
 const {b,binding}=await setup()
 const win=await hostWindow(b,binding.windowKey),otherWin=await hostWindow(b,'window-2')
 const otherBinding=b.attachCoordinator({provider:'codex',sessionId:'session-2',pane:'pane-2',windowKey:'window-2',connection:'connection-2'})
 const first=wire!.approve(binding,'first')
 const firstEvent=await win.next(1)
 const second=wire!.approve(binding,'second')
 expect(win.events).toHaveLength(1)
 const other=wire!.approve(otherBinding,'other')
 const otherEvent=await otherWin.next(1)
 expect(otherEvent.detail).toBe('other')
 wire!.reply({requestId:otherEvent.requestId,windowKey:otherBinding.windowKey,result:true})
 expect(await other).toBe(true)
 wire!.reply({requestId:firstEvent.requestId,windowKey:binding.windowKey,result:false})
 expect(await first).toBe(false)
 const secondEvent=await win.next(2)
 expect(secondEvent.detail).toBe('second')
 wire!.reply({requestId:secondEvent.requestId,windowKey:binding.windowKey,result:true})
 expect(await second).toBe(true)
 const third=wire!.approve(binding,'third')
 const thirdEvent=await win.next(3)
 const fourth=wire!.approve(binding,'fourth')
 expect(win.events).toHaveLength(3)
 const thirdError=third.catch((error:unknown)=>error)
 const fourthError=fourth.catch((error:unknown)=>error)
 b.coordinators.detach({pane:binding.pane,connection:binding.connection,generation:binding.generation})
 expect(()=>wire!.reply({requestId:thirdEvent.requestId,windowKey:binding.windowKey,result:true})).toThrow('stale coordinator attachment')
 expect(await thirdError).toMatchObject({message:'stale coordinator attachment'})
 expect(await fourthError).toMatchObject({message:'stale coordinator attachment'})
 expect(win.events).toHaveLength(3)
 const replacement=b.attachCoordinator({provider:'codex',sessionId:'session',pane:'pane-1',windowKey:'window-1',connection:'connection-3'})
 const fifth=wire!.approve(replacement,'fifth')
 const fifthEvent=await win.next(4)
 expect(fifthEvent.detail).toBe('fifth')
 const sixth=wire!.approve(replacement,'sixth')
 expect(win.events).toHaveLength(4)
 const fifthError=fifth.catch((error:unknown)=>error)
 const sixthError=sixth.catch((error:unknown)=>error)
 wire!.close()
 expect(await fifthError).toMatchObject({message:'remote wire closed'})
 expect(await sixthError).toMatchObject({message:'remote wire closed'})
 expect(win.events).toHaveLength(4)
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
 const approval=wire!.approve(binding,'yes')
 const approveEvent=await win.next(2)
 expect(()=>wire!.reply({requestId:approveEvent.requestId,windowKey:binding.windowKey,result:1})).toThrow('malformed remote approval')
 await expect(approval).rejects.toThrow('malformed remote approval')
 const second=wire!.list(binding)
 const secondEvent=await win.next(3)
 expect(()=>wire!.reply({requestId:secondEvent.requestId,windowKey:binding.windowKey,result:[{id:1,name:'host-a',state:'connected'}]})).toThrow('malformed remote host')
 await expect(second).rejects.toThrow('malformed remote host')
})

test('call seals payload to the explicit host and verifies the signed response',async()=>{
 const {b,binding,hostDir}=await setup()
 const auth=new RemoteAuth(hostDir,b.store.db)
 const win=await hostWindow(b,binding.windowKey),other=await hostWindow(b,'window-other')
 const payload:Payload={owner:binding.id,op:'hello',args:{details:true},approved:false}
 const pending=wire!.call(binding,'host-a',payload)
 const sendEvent=await win.next(1)
 expect(sendEvent).toMatchObject({type:'remote_request',action:'send',host:'host-a',windowKey:'window-1',pane:'pane-1',generation:binding.generation,coordinatorId:binding.id})
 const value={version:1,mode:'trusted',info:{os:'linux'}}
 wire!.reply({requestId:sendEvent.requestId,windowKey:binding.windowKey,result:auth.reply(sendEvent.envelope,value)})
 expect(await pending).toEqual(value)
 expect(other.events).toEqual([])
 const denied=wire!.call(binding,'host-a',payload)
 const deniedEvent=await win.next(2)
 wire!.reply({requestId:deniedEvent.requestId,windowKey:binding.windowKey,error:'host denied',remote:true})
 const deniedError=await denied.catch((error:unknown)=>error)
 expect(deniedError).toBeInstanceOf(Error)
 if(!(deniedError instanceof Error))throw new Error('expected Error')
 expect(deniedError.message).toBe('host denied')
 expect(remoteFlag(deniedError)).toBe(true)
 const forged=wire!.call(binding,'host-a',payload)
 const forgedEvent=await win.next(3)
 expect(()=>wire!.reply({requestId:forgedEvent.requestId,windowKey:binding.windowKey,result:{version:1}})).toThrow('invalid remote response')
 await expect(forged).rejects.toThrow('invalid remote response')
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
 const replacement=b.attachCoordinator({provider:'codex',sessionId:'session',pane:binding.pane,windowKey:'window-2',connection:'connection-2'})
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
 process.env.TERN_ORCH_REMOTE_TIMEOUT_MS='5000'
 const pending=wire!.list(binding)
 const secondEvent=await win.next(2)
 wire!.close()
 await expect(pending).rejects.toThrow('remote wire closed')
 expect(()=>wire!.reply({requestId:secondEvent.requestId,windowKey:binding.windowKey,result:[]})).toThrow('remote wire closed')
 await expect(wire!.list(binding)).rejects.toThrow('remote wire closed')
})

test('fails closed without a host window sender and validates call identity',async()=>{
 const {b,binding}=await setup()
 const legacy:WireEvent[]=[]
 b.winSubs.set(binding.windowKey,new Set([(event:WireEvent)=>legacy.push(event)]))
 await expect(wire!.list(binding)).rejects.toThrow('coordinator window is not connected')
 expect(legacy).toEqual([])
 await expect(wire!.list({...binding,generation:binding.generation+1})).rejects.toThrow('stale coordinator attachment')
 const win=await hostWindow(b,binding.windowKey)
 await expect(wire!.call(binding,'host-a',{owner:'other',op:'hello',args:{},approved:false})).rejects.toThrow('remote payload owner mismatch')
 await expect(wire!.call(binding,' host-a',{owner:binding.id,op:'hello',args:{},approved:false})).rejects.toThrow('invalid remote host')
 expect(win.events).toEqual([])
})
