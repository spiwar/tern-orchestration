import {afterEach,expect,test,vi} from 'bun:test'
import {RemoteHeadless,type HeadlessEvent,type RemoteHeadlessOptions,type RemoteHelper} from '../src/remote-headless'

type Host={address:string;name?:string}

class FakeHelper{
 closeCalls=0
 closeImpl:()=>Promise<void>=()=>Promise.resolve()
 readonly exitDeferred=Promise.withResolvers<unknown>()
 readonly resolveDeferred=Promise.withResolvers<RemoteHelper>()
 readonly helper:RemoteHelper
 constructor(readonly exe:string,readonly url:string,readonly secret:string,readonly signal:AbortSignal,readonly hosts:Host[]){
  this.helper={hosts,exited:this.exitDeferred.promise,close:()=>{this.closeCalls++;return this.closeImpl()}}
 }
 resolve(hosts=this.hosts){this.helper.hosts=hosts;this.resolveDeferred.resolve(this.helper)}
 reject(error:unknown){this.resolveDeferred.reject(error)}
 exit(){this.exitDeferred.resolve(undefined)}
}

const cleanups:Array<()=>unknown>=[]

async function flush(){
 for(let index=0;index<4;index++)await Promise.resolve()
}

afterEach(async()=>{
 for(const cleanup of cleanups.splice(0).reverse()){try{await cleanup()}catch{}}
})

function harness(opts:Partial<RemoteHeadlessOptions>={}){
 const launched:FakeHelper[]=[]
 const hosts:Host[]=[{address:'alpha',name:'Laptop'}]
 const launch=(exe:string,url:string,secret:string,signal:AbortSignal)=>{
  const fake=new FakeHelper(exe,url,secret,signal,hosts)
  launched.push(fake)
  return fake.resolveDeferred.promise
 }
 const headless=new RemoteHeadless('tern','http://127.0.0.1:1',{launch,idleMs:40,startupMs:500,closeMs:50,requestMs:500,...opts})
 cleanups.push(()=>headless.close())
 return {headless,launched}
}

function list(requestId:string,windowKey='w1'):HeadlessEvent{
 return {requestId,windowKey,action:'list'}
}

function postReply(headless:RemoteHeadless,secret:string,body:unknown){
 return headless.fetch(new Request('http://127.0.0.1:1/api/remote/bridge/reply',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify(body)}))
}

type LineStream={lines:unknown[];next:()=>Promise<unknown>;cancel:()=>Promise<void>;waitEnded:()=>Promise<void>;ended:boolean}

async function openStream(headless:RemoteHeadless,secret:string):Promise<LineStream>{
 const response=await headless.fetch(new Request('http://127.0.0.1:1/api/remote/bridge/stream',{headers:{authorization:`Bearer ${secret}`}}))
 expect(response.status).toBe(200)
 const reader=response.body!.getReader(),decoder=new TextDecoder()
 const lines:unknown[]=[],waiters:Array<()=>void>=[]
 let buffer='',ended=false
 const wake=()=>{for(const waiter of waiters.splice(0))waiter()}
 const pump=(async()=>{
  try{
   while(true){
    const result=await reader.read()
    if(result.done)break
    buffer+=decoder.decode(result.value,{stream:true})
    let index
    while((index=buffer.indexOf('\n'))>=0){
     const line=buffer.slice(0,index);buffer=buffer.slice(index+1)
     if(!line)continue
     lines.push(JSON.parse(line));wake()
    }
   }
  }catch{}
  ended=true;wake()
 })()
 const stream:LineStream={
  lines,
  ended:false,
  next:async()=>{
   while(!lines.length&&!ended){
    const {promise,resolve}=Promise.withResolvers<void>()
    waiters.push(resolve)
    await promise
   }
   if(!lines.length)throw new Error('stream ended')
   return lines.shift()
  },
  cancel:async()=>{await reader.cancel().catch(()=>{});await pump},
  waitEnded:async()=>{
   while(!ended){
    const {promise,resolve}=Promise.withResolvers<void>()
    waiters.push(resolve)
    await promise
   }
   await pump
  },
 }
 Object.defineProperty(stream,'ended',{get:()=>ended})
 cleanups.push(()=>stream.cancel())
 return stream
}

test('bridge endpoints require the dedicated bearer secret and exact routes',async()=>{
 const {headless,launched}=harness()
 const pending=headless.request(list('r1'),()=>true,new AbortController().signal)
 expect(launched.length).toBe(1)
 const secret=launched[0].secret
 const streamUrl='http://127.0.0.1:1/api/remote/bridge/stream'
 const replyUrl='http://127.0.0.1:1/api/remote/bridge/reply'
 expect((await headless.fetch(new Request(streamUrl))).status).toBe(401)
 expect((await headless.fetch(new Request(`${streamUrl}?token=${secret}`))).status).toBe(401)
 expect((await headless.fetch(new Request(streamUrl,{headers:{authorization:`Bearer ${secret}x`}}))).status).toBe(401)
 expect((await headless.fetch(new Request(replyUrl,{method:'POST',body:'{}'}))).status).toBe(401)
 expect((await headless.fetch(new Request('http://127.0.0.1:1/api/remote/bridge/other',{headers:{authorization:`Bearer ${secret}`}}))).status).toBe(404)
 expect((await headless.fetch(new Request(streamUrl,{method:'POST',headers:{authorization:`Bearer ${secret}`}}))).status).toBe(405)
 expect((await headless.fetch(new Request(replyUrl,{method:'GET',headers:{authorization:`Bearer ${secret}`}}))).status).toBe(405)
 const stream=await openStream(headless,secret)
 expect((await headless.fetch(new Request(streamUrl,{headers:{authorization:`Bearer ${secret}`}}))).status).toBe(409)
 const rejected=pending.catch((error:unknown)=>error)
 const closing=headless.close()
 launched[0].resolve()
 await closing
 const error=await rejected
 expect(error).toBeInstanceOf(Error)
 expect((error as Error).message).toBe('remote bridge not connected: remote headless closed')
 expect(launched[0].closeCalls).toBe(1)
 await stream.waitEnded()
})

test('stream waits for helper hosts, sends hosts first, then requests, and reuses the helper',async()=>{
 const {headless,launched}=harness({idleMs:200})
 const p1=headless.request(list('r1'),()=>true,new AbortController().signal)
 const stream=await openStream(headless,launched[0].secret)
 expect(stream.lines.length).toBe(0)
 launched[0].resolve([{address:'laptop',name:'Laptop'},{address:'desk'}])
 expect(await stream.next()).toEqual({type:'hosts',hosts:[{address:'laptop',name:'Laptop'},{address:'desk'}]})
 expect(await stream.next()).toEqual({type:'request',requestId:'r1',windowKey:'w1',action:'list'})
 const reply=await postReply(headless,launched[0].secret,{requestId:'r1',windowKey:'w1',result:[{id:1}]})
 expect(reply.status).toBe(200)
 expect(await reply.json()).toEqual({ok:true})
 expect(await p1).toEqual({requestId:'r1',windowKey:'w1',result:[{id:1}]})
 const p2=headless.request(list('r2'),()=>true,new AbortController().signal)
 expect(launched.length).toBe(1)
 expect(await stream.next()).toEqual({type:'request',requestId:'r2',windowKey:'w1',action:'list'})
 expect(stream.lines.length).toBe(0)
 await postReply(headless,launched[0].secret,{requestId:'r2',windowKey:'w1',result:[]})
 expect(await p2).toEqual({requestId:'r2',windowKey:'w1',result:[]})
 await headless.close()
})

test('stream connected after helper readiness still sends hosts before the queued request',async()=>{
 const {headless,launched}=harness()
 const p=headless.request(list('r1'),()=>true,new AbortController().signal)
 launched[0].resolve()
 await Promise.resolve()
 const stream=await openStream(headless,launched[0].secret)
 expect(await stream.next()).toEqual({type:'hosts',hosts:[{address:'alpha',name:'Laptop'}]})
 expect(await stream.next()).toEqual({type:'request',requestId:'r1',windowKey:'w1',action:'list'})
 await postReply(headless,launched[0].secret,{requestId:'r1',windowKey:'w1',result:[1]})
 expect(await p).toEqual({requestId:'r1',windowKey:'w1',result:[1]})
 await headless.close()
})

test('reply accepts only the current pending request with a matching windowKey',async()=>{
 const {headless,launched}=harness()
 const event:HeadlessEvent={requestId:'r1',windowKey:'w1',action:'send',host:'desk',envelope:{v:2,requestId:'e1',host:'desk',body:'{}'}}
 const p=headless.request(event,()=>true,new AbortController().signal)
 const stream=await openStream(headless,launched[0].secret)
 expect((await postReply(headless,launched[0].secret,{requestId:'r1',windowKey:'w1',result:{}})).status).toBe(404)
 launched[0].resolve()
 await stream.next()
 expect(await stream.next()).toEqual({type:'request',requestId:'r1',windowKey:'w1',action:'send',host:'desk',envelope:event.envelope})
 expect((await postReply(headless,launched[0].secret,{requestId:'r1',windowKey:'w2',result:{}})).status).toBe(409)
 expect((await postReply(headless,launched[0].secret,{requestId:'r1',windowKey:'w1'})).status).toBe(400)
 expect((await postReply(headless,launched[0].secret,{requestId:'nope',windowKey:'w1',result:{}})).status).toBe(404)
 expect((await postReply(headless,launched[0].secret,{requestId:'r1',windowKey:'w1',result:{ok:1}})).status).toBe(200)
 expect(await p).toEqual({requestId:'r1',windowKey:'w1',result:{ok:1}})
 expect((await postReply(headless,launched[0].secret,{requestId:'r1',windowKey:'w1',result:{ok:2}})).status).toBe(404)
 const p2=headless.request(list('r2','w2'),()=>true,new AbortController().signal)
 expect(await stream.next()).toEqual({type:'request',requestId:'r2',windowKey:'w2',action:'list'})
 expect((await postReply(headless,launched[0].secret,{requestId:'r2',windowKey:'w2',error:'denied',remote:true})).status).toBe(200)
 expect(await p2).toEqual({requestId:'r2',windowKey:'w2',error:'denied',remote:true})
 expect(stream.lines.length).toBe(0)
 await headless.close()
})

test('empty windowKey list requests round-trip and replies reject missing or non-string windowKey',async()=>{
 const {headless,launched}=harness()
 const p=headless.request(list('r0',''),()=>true,new AbortController().signal)
 const stream=await openStream(headless,launched[0].secret)
 launched[0].resolve()
 await stream.next()
 expect(await stream.next()).toEqual({type:'request',requestId:'r0',windowKey:'',action:'list'})
 expect((await postReply(headless,launched[0].secret,{requestId:'r0',result:[]})).status).toBe(400)
 expect((await postReply(headless,launched[0].secret,{requestId:'r0',windowKey:123,result:[]})).status).toBe(400)
 expect((await postReply(headless,launched[0].secret,{requestId:'r0',windowKey:'',result:[{id:1}]})).status).toBe(200)
 expect(await p).toEqual({requestId:'r0',windowKey:'',result:[{id:1}]})
 expect(stream.lines.length).toBe(0)
 await headless.close()
})

test('valid guard runs before enqueue and cancellation neither sends nor replays',async()=>{
 const {headless,launched}=harness()
 let calls=0
 await expect(headless.request(list('bad'),()=>{calls++;return false},new AbortController().signal)).rejects.toThrow('remote request is no longer valid')
 expect(calls).toBe(1)
 expect(launched.length).toBe(0)
 const aborted=new AbortController()
 aborted.abort()
 await expect(headless.request(list('a'),()=>true,aborted.signal)).rejects.toThrow('remote request aborted')
 expect(launched.length).toBe(0)
 let valid=true
 const p=headless.request(list('r1'),()=>valid,new AbortController().signal)
 const stream=await openStream(headless,launched[0].secret)
 valid=false
 launched[0].resolve()
 expect(await stream.next()).toEqual({type:'hosts',hosts:[{address:'alpha',name:'Laptop'}]})
 await expect(p).rejects.toThrow('remote request is no longer valid')
 expect(stream.lines.length).toBe(0)
 const controller=new AbortController()
 const p2=headless.request(list('r2'),()=>true,controller.signal)
 expect(await stream.next()).toEqual({type:'request',requestId:'r2',windowKey:'w1',action:'list'})
 controller.abort()
 await expect(p2).rejects.toThrow('remote request aborted')
 expect((await postReply(headless,launched[0].secret,{requestId:'r2',windowKey:'w1',result:[]})).status).toBe(404)
 expect(stream.lines.length).toBe(0)
 await headless.close()
})

test('startup failure, startup timeout, and helper exit reject pending without replay',async()=>{
 vi.useFakeTimers()
 try{
 const {headless,launched}=harness()
 const p1=headless.request(list('r1'),()=>true,new AbortController().signal)
 launched[0].reject(new Error('spawn failed'))
 await expect(p1).rejects.toThrow(/remote bridge not connected: spawn failed/)
 const p2=headless.request(list('r2'),()=>true,new AbortController().signal)
 expect(launched.length).toBe(2)
 launched[1].resolve()
 await Promise.resolve()
 launched[1].exit()
 await expect(p2).rejects.toThrow(/remote bridge not connected: helper exited/)
 const p3=headless.request(list('r3'),()=>true,new AbortController().signal)
 expect(launched.length).toBe(3)
 const stream=await openStream(headless,launched[2].secret)
 launched[2].resolve()
 await stream.next()
 expect(await stream.next()).toEqual({type:'request',requestId:'r3',windowKey:'w1',action:'list'})
 launched[2].exit()
 await expect(p3).rejects.toThrow('helper exited')
 expect(stream.lines.length).toBe(0)
 await headless.close()
 const timeout=harness({startupMs:20,closeMs:10})
 const p4=timeout.headless.request(list('r4'),()=>true,new AbortController().signal)
 const rejected4=p4.catch((error:unknown)=>error)
 vi.advanceTimersByTime(20)
 const error4=await rejected4
 expect(error4).toBeInstanceOf(Error)
 expect((error4 as Error).message).toMatch(/remote bridge not connected: helper startup timed out/)
 expect(timeout.launched[0].signal.aborted).toBe(true)
 timeout.launched[0].resolve()
 await flush()
 expect(timeout.launched[0].closeCalls).toBe(1)
 await timeout.headless.close()
 }finally{vi.useRealTimers()}
})

test('idle helper closes after the idle window and a reentrant request starts a fresh generation',async()=>{
 vi.useFakeTimers()
 try{
 const {headless,launched}=harness({idleMs:30})
 const closeGate=Promise.withResolvers<void>()
 const p1=headless.request(list('r1'),()=>true,new AbortController().signal)
 const s1=await openStream(headless,launched[0].secret)
 launched[0].resolve()
 await s1.next()
 expect(await s1.next()).toEqual({type:'request',requestId:'r1',windowKey:'w1',action:'list'})
 launched[0].closeImpl=()=>closeGate.promise
 await postReply(headless,launched[0].secret,{requestId:'r1',windowKey:'w1',result:[]})
 expect(await p1).toEqual({requestId:'r1',windowKey:'w1',result:[]})
 vi.advanceTimersByTime(30)
 await flush()
 expect(launched[0].closeCalls).toBe(1)
 await s1.waitEnded()
 const p2=headless.request(list('r2'),()=>true,new AbortController().signal)
 expect(launched.length).toBe(2)
 const s2=await openStream(headless,launched[1].secret)
 launched[1].resolve([{address:'other'}])
 expect(await s2.next()).toEqual({type:'hosts',hosts:[{address:'other'}]})
 expect(await s2.next()).toEqual({type:'request',requestId:'r2',windowKey:'w1',action:'list'})
 expect((await postReply(headless,launched[0].secret,{requestId:'r2',windowKey:'w1',result:[]})).status).toBe(401)
 closeGate.resolve()
 await flush()
 expect(launched[0].closeCalls).toBe(1)
 expect((await postReply(headless,launched[1].secret,{requestId:'r2',windowKey:'w1',result:[{id:2}]})).status).toBe(200)
 expect(await p2).toEqual({requestId:'r2',windowKey:'w1',result:[{id:2}]})
 await headless.close()
 expect(launched[1].closeCalls).toBe(1)
 }finally{vi.useRealTimers()}
})

test('close rejects pending and disconnecting stream retires helper without resending',async()=>{
 const closing=harness()
 const pending=closing.headless.request(list('r1'),()=>true,new AbortController().signal)
 const rejected=pending.catch((error:unknown)=>error)
 const closed=closing.headless.close()
 closing.launched[0].resolve()
 await closed
 const error=await rejected
 expect(error).toBeInstanceOf(Error)
 expect((error as Error).message).toBe('remote bridge not connected: remote headless closed')
 expect(closing.launched[0].signal.aborted).toBe(true)
 expect(closing.launched[0].closeCalls).toBe(1)
 await expect(closing.headless.request(list('r2'),()=>true,new AbortController().signal)).rejects.toThrow('remote headless closed')
 const disconnected=harness()
 const p2=disconnected.headless.request(list('r3'),()=>true,new AbortController().signal)
 const stream=await openStream(disconnected.headless,disconnected.launched[0].secret)
 disconnected.launched[0].resolve()
 await stream.next()
 expect(await stream.next()).toEqual({type:'request',requestId:'r3',windowKey:'w1',action:'list'})
 await stream.cancel()
 await expect(p2).rejects.toThrow('stream disconnected')
 await flush()
 expect(disconnected.launched[0].closeCalls).toBe(1)
 const p3=disconnected.headless.request(list('r4'),()=>true,new AbortController().signal)
 expect(disconnected.launched.length).toBe(2)
 expect((await postReply(disconnected.headless,disconnected.launched[0].secret,{requestId:'r4',windowKey:'w1',result:[]})).status).toBe(401)
 disconnected.launched[1].resolve()
 const next=await openStream(disconnected.headless,disconnected.launched[1].secret)
 await next.next()
 expect(await next.next()).toEqual({type:'request',requestId:'r4',windowKey:'w1',action:'list'})
 await postReply(disconnected.headless,disconnected.launched[1].secret,{requestId:'r4',windowKey:'w1',result:[]})
 expect(await p3).toEqual({requestId:'r4',windowKey:'w1',result:[]})
 await disconnected.headless.close()
})

test('request timeout and missing stream are bounded',async()=>{
 vi.useFakeTimers()
 try{
 const timed=harness({requestMs:25})
 const p1=timed.headless.request(list('r1'),()=>true,new AbortController().signal)
 const rejected1=p1.catch((error:unknown)=>error)
 vi.advanceTimersByTime(25)
 const error1=await rejected1
 expect(error1).toBeInstanceOf(Error)
 expect((error1 as Error).message).toBe('remote bridge not connected: remote request timed out')
 expect(timed.launched[0].signal.aborted).toBe(true)
 timed.launched[0].resolve()
 await flush()
 expect(timed.launched[0].closeCalls).toBe(1)
 await timed.headless.close()
 const sent=harness({requestMs:25,idleMs:200})
 const p2=sent.headless.request(list('r2'),()=>true,new AbortController().signal)
 const stream=await openStream(sent.headless,sent.launched[0].secret)
 sent.launched[0].resolve()
 await stream.next()
 await stream.next()
 const rejected2=p2.catch((error:unknown)=>error)
 vi.advanceTimersByTime(25)
 const error2=await rejected2
 expect(error2).toBeInstanceOf(Error)
 expect((error2 as Error).message).toBe('remote request timed out')
 expect((await postReply(sent.headless,sent.launched[0].secret,{requestId:'r2',windowKey:'w1',result:[]})).status).toBe(404)
 await sent.headless.close()
 const missing=harness({requestMs:200,startupMs:25})
 const p3=missing.headless.request(list('r3'),()=>true,new AbortController().signal)
 missing.launched[0].resolve()
 await flush()
 const rejected3=p3.catch((error:unknown)=>error)
 vi.advanceTimersByTime(25)
 const error3=await rejected3
 expect(error3).toBeInstanceOf(Error)
 expect((error3 as Error).message).toMatch(/remote bridge not connected: stream not connected/)
 await flush()
 expect(missing.launched[0].closeCalls).toBe(1)
 await missing.headless.close()
 }finally{vi.useRealTimers()}
})
