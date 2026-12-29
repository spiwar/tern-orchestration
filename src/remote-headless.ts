import {startRemoteHelper,type RemoteHelper,type RemoteHelperHost} from './remote-helper'

export type {RemoteHelper,RemoteHelperHost}
export type HeadlessEvent={requestId:string;windowKey:string;action:'list'|'send';host?:string;envelope?:unknown}
export type HeadlessHost=RemoteHelperHost
export type RemoteHeadlessOptions={
 launch?:(exe:string,brokerUrl:string,secret:string,signal:AbortSignal)=>Promise<RemoteHelper>
 idleMs?:number
 startupMs?:number
 closeMs?:number
 requestMs?:number
}

type Reply={requestId:string;windowKey:string;result?:unknown;error?:string;remote?:boolean}
type Pending={
 event:HeadlessEvent
 valid:()=>boolean
 signal:AbortSignal
 resolve:(value:unknown)=>void
 reject:(reason:unknown)=>void
 sent:boolean
 cleanup:()=>void
 timer?:ReturnType<typeof setTimeout>
}
type Stream={controller:ReadableStreamDefaultController<Uint8Array>;closed:boolean;detach:()=>void}
type Generation={
 secret:string
 state:'starting'|'active'|'closing'|'closed'
 controller:AbortController
 helper?:RemoteHelper
 launch?:Promise<RemoteHelper>
 helperClosing?:Promise<void>
 hosts?:HeadlessHost[]
 stream?:Stream
 hostsSent:boolean
 pending:Map<string,Pending>
 idleTimer?:ReturnType<typeof setTimeout>
 startupTimer?:ReturnType<typeof setTimeout>
 connectTimer?:ReturnType<typeof setTimeout>
 closing?:Promise<void>
}

function json(value:unknown,status=200,headers?:Record<string,string>){
 return new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json',...headers}})
}

function isObject(value:unknown):value is Record<string,unknown>{
 return !!value&&typeof value==='object'&&!Array.isArray(value)
}

function checkValid(valid:()=>boolean){
 try{return !!valid()}catch{return false}
}

function retired(gen:Generation){
 return gen.state==='closing'||gen.state==='closed'
}

function notConnected(error:Error){
 const message=error.message||'helper unavailable'
 return new Error(`remote bridge not connected: ${message}`)
}

function requestTimeoutMs(){
 const raw=Number(process.env.TERN_ORCH_REMOTE_TIMEOUT_MS)
 return Number.isFinite(raw)&&raw>0?raw:310_000
}

async function bounded<T>(promise:Promise<T>,ms:number):Promise<T|undefined>{
 const {promise:timeout,resolve}=Promise.withResolvers<undefined>()
 const timer=setTimeout(()=>resolve(undefined),ms)
 try{return await Promise.race([promise,timeout])}
 finally{clearTimeout(timer)}
}

export class RemoteHeadless{
 private readonly launch:(exe:string,brokerUrl:string,secret:string,signal:AbortSignal)=>Promise<RemoteHelper>
 private readonly idleMs:number
 private readonly startupMs:number
 private readonly closeMs:number
 private readonly requestMs:number|undefined
 private readonly encoder=new TextEncoder()
 private readonly closings=new Set<Promise<void>>()
 private gen?:Generation
 private closed=false
 private closing?:Promise<void>

 constructor(private exe:string,private brokerUrl:string,opts:RemoteHeadlessOptions={}){
  this.launch=opts.launch??startRemoteHelper
  this.idleMs=opts.idleMs??5000
  this.startupMs=opts.startupMs??65_000
  this.closeMs=opts.closeMs??8000
  this.requestMs=opts.requestMs
 }

 async request(event:HeadlessEvent,valid:()=>boolean,signal:AbortSignal):Promise<unknown>{
  if(this.closed)throw new Error('remote headless closed')
  if(signal?.aborted)throw new Error('remote request aborted')
  if(!checkValid(valid))throw new Error('remote request is no longer valid')
  let gen=this.gen,fresh=false
  if(!gen||(gen.state!=='starting'&&gen.state!=='active')){
   gen=this.createGeneration()
   this.gen=gen
   fresh=true
  }
  if(gen.pending.has(event.requestId))throw new Error('duplicate remote request')
  const {promise,resolve,reject}=Promise.withResolvers<unknown>()
  const pending:Pending={event,valid,signal,resolve,reject,sent:false,cleanup:()=>{}}
  gen.pending.set(event.requestId,pending)
  if(gen.idleTimer!==undefined){clearTimeout(gen.idleTimer);gen.idleTimer=undefined}
  const onAbort=()=>{this.settle(gen!,pending,false,new Error('remote request aborted'))}
  if(signal){
   signal.addEventListener('abort',onAbort,{once:true})
   pending.cleanup=()=>signal.removeEventListener('abort',onAbort)
  }
  pending.timer=setTimeout(()=>{
   if(gen.pending.get(event.requestId)!==pending)return
   const error=pending.sent?new Error('remote request timed out'):notConnected(new Error('remote request timed out'))
   this.settle(gen,pending,false,error)
  },this.requestMs??requestTimeoutMs())
  if(fresh)this.start(gen)
  this.flush(gen)
  this.armConnect(gen)
  return promise
 }

 async close():Promise<void>{
  if(this.closing)return this.closing
  this.closed=true
  const gen=this.gen
  if(gen)this.retire(gen,new Error('remote headless closed'))
  this.closing=Promise.allSettled([...this.closings]).then(()=>{})
  return this.closing
 }

 fetch(req:Request):Response|Promise<Response>{
  const u=new URL(req.url)
  const isStream=u.pathname==='/api/remote/bridge/stream'
  const isReply=u.pathname==='/api/remote/bridge/reply'
  if(!isStream&&!isReply)return json({error:'not found'},404)
  const gen=this.gen
  if(!gen||retired(gen)||req.headers.get('authorization')!==`Bearer ${gen.secret}`)return json({error:'unauthorized'},401)
  if(isStream){
   if(req.method!=='GET')return json({error:'method not allowed'},405,{Allow:'GET'})
   return this.openStream(req,gen)
  }
  if(req.method!=='POST')return json({error:'method not allowed'},405,{Allow:'POST'})
  return this.reply(req,gen)
 }

 private createGeneration():Generation{
  return{
   secret:crypto.randomUUID().replaceAll('-','')+crypto.randomUUID().replaceAll('-',''),
   state:'starting',
   controller:new AbortController(),
   hostsSent:false,
   pending:new Map(),
  }
 }

 private start(gen:Generation){
  gen.startupTimer=setTimeout(()=>{
   gen.startupTimer=undefined
   if(this.starting(gen))void this.retire(gen,new Error('helper startup timed out'))
  },this.startupMs)
  let result:Promise<RemoteHelper>
  try{result=this.launch(this.exe,this.brokerUrl,gen.secret,gen.controller.signal)}
  catch(error){this.startupFailed(gen,error);return}
  const launch=Promise.resolve(result)
  gen.launch=launch
  launch.then(helper=>this.activate(gen,helper),error=>this.startupFailed(gen,error))
 }

 private starting(gen:Generation){
  return gen.state==='starting'&&this.gen===gen
 }

 private activate(gen:Generation,helper:RemoteHelper){
  gen.helper=helper
  if(!this.starting(gen)||gen.controller.signal.aborted){void this.closeHelper(gen,helper);return}
  if(gen.startupTimer!==undefined){clearTimeout(gen.startupTimer);gen.startupTimer=undefined}
  gen.hosts=helper.hosts
  gen.state='active'
  const exited=Promise.resolve(helper.exited)
  exited.then(()=>this.onExit(gen,helper),()=>this.onExit(gen,helper))
  if(gen.stream)this.flush(gen)
  else this.armConnect(gen)
  if(!gen.pending.size&&gen.state==='active')this.scheduleIdle(gen)
 }

 private startupFailed(gen:Generation,error:unknown){
  if(!this.starting(gen))return
  const message=error instanceof Error?error.message:String(error)
  void this.retire(gen,new Error(message||'helper startup failed'))
 }

 private onExit(gen:Generation,helper:RemoteHelper){
  if(retired(gen)||gen.helper!==helper||this.gen!==gen)return
  void this.retire(gen,new Error('helper exited'))
 }

 private openStream(req:Request,gen:Generation):Response{
  if(gen.stream)return json({error:'remote bridge stream already connected'},409)
  let stream:Stream|undefined
  const rs=new ReadableStream<Uint8Array>({
   start:controller=>{
    const onAbort=()=>{if(stream)this.onStreamClosed(gen,stream,false)}
    stream={controller,closed:false,detach:()=>req.signal?.removeEventListener('abort',onAbort)}
    gen.stream=stream
    if(gen.connectTimer!==undefined){clearTimeout(gen.connectTimer);gen.connectTimer=undefined}
    req.signal?.addEventListener('abort',onAbort,{once:true})
    if(req.signal?.aborted){onAbort();return}
    if(gen.state==='active'&&gen.hosts)this.flush(gen)
   },
   cancel:()=>{if(stream)this.onStreamClosed(gen,stream,true)},
  })
  return new Response(rs,{status:200,headers:{'content-type':'application/x-ndjson','cache-control':'no-store'}})
 }

 private async reply(req:Request,gen:Generation):Promise<Response>{
  let input:unknown
  try{input=await req.json()}catch{return json({error:'invalid remote reply'},400)}
  if(!isObject(input))return json({error:'invalid remote reply'},400)
  const {requestId,windowKey,result,error,remote}=input
  if(typeof requestId!=='string'||!requestId||typeof windowKey!=='string')return json({error:'invalid remote reply'},400)
  if(remote!==undefined&&typeof remote!=='boolean')return json({error:'invalid remote reply'},400)
  if(error!==undefined){
   if(result!==undefined||typeof error!=='string'||!error)return json({error:'invalid remote reply'},400)
  }else if(result===undefined)return json({error:'invalid remote reply'},400)
  if(this.gen!==gen||retired(gen))return json({error:'stale remote request'},409)
  const pending=gen.pending.get(requestId)
  if(!pending||!pending.sent)return json({error:'unknown remote request'},404)
  if(pending.event.windowKey!==windowKey)return json({error:'remote reply window mismatch'},409)
  const reply:Reply={requestId,windowKey}
  if(error!==undefined)reply.error=error
  else reply.result=result
  if(remote!==undefined)reply.remote=remote
  this.settle(gen,pending,true,reply)
  return json({ok:true})
 }

 private flush(gen:Generation){
  const stream=gen.stream
  if(gen.state!=='active'||!stream||stream.closed||!gen.hosts)return
  if(!gen.hostsSent){
   if(!this.writeLine(stream,{type:'hosts',hosts:gen.hosts})){this.onStreamClosed(gen,stream,false);return}
   gen.hostsSent=true
  }
  for(const pending of [...gen.pending.values()]){
   if(pending.sent)continue
   if(pending.signal?.aborted){this.settle(gen,pending,false,new Error('remote request aborted'));continue}
   if(!checkValid(pending.valid)){this.settle(gen,pending,false,new Error('remote request is no longer valid'));continue}
   if(!this.writeLine(stream,{type:'request',...pending.event})){this.onStreamClosed(gen,stream,false);return}
   pending.sent=true
  }
 }

 private writeLine(stream:Stream,value:unknown){
  if(stream.closed)return false
  try{
   stream.controller.enqueue(this.encoder.encode(JSON.stringify(value)+'\n'))
   return true
  }catch{return false}
 }

 private onStreamClosed(gen:Generation,stream:Stream,fromCancel:boolean){
  if(stream.closed)return
  stream.closed=true
  stream.detach()
  if(gen.stream===stream)gen.stream=undefined
  if(!fromCancel){try{stream.controller.close()}catch{}}
  if(this.gen===gen&&!retired(gen))void this.retire(gen,new Error('stream disconnected'))
 }

 private closeStream(gen:Generation){
  const stream=gen.stream
  if(!stream)return
  gen.stream=undefined
  if(stream.closed)return
  stream.closed=true
  stream.detach()
  try{stream.controller.close()}catch{}
 }

 private settle(gen:Generation,pending:Pending,ok:boolean,value:unknown){
  const id=pending.event.requestId
  if(gen.pending.get(id)!==pending)return false
  gen.pending.delete(id)
  clearTimeout(pending.timer)
  pending.timer=undefined
  pending.cleanup()
  if(ok)pending.resolve(value)
  else pending.reject(value instanceof Error?value:new Error(String(value)))
  if(!gen.pending.size){
   if(gen.connectTimer!==undefined){clearTimeout(gen.connectTimer);gen.connectTimer=undefined}
   if(gen.state==='starting')void this.retire(gen,new Error('request cancelled before startup'))
   else if(gen.state==='active')this.scheduleIdle(gen)
  }
  return true
 }

 private armConnect(gen:Generation){
  if(gen.state!=='active'||gen.stream||!gen.pending.size||gen.connectTimer!==undefined)return
  gen.connectTimer=setTimeout(()=>{
   gen.connectTimer=undefined
   if(this.gen===gen&&gen.state==='active'&&!gen.stream&&gen.pending.size)void this.retire(gen,new Error('stream not connected'))
  },Math.min(this.startupMs,15_000))
 }

 private scheduleIdle(gen:Generation){
  if(gen.state!=='active'||gen.pending.size||gen.idleTimer!==undefined)return
  gen.idleTimer=setTimeout(()=>{
   gen.idleTimer=undefined
   if(this.gen===gen&&gen.state==='active'&&!gen.pending.size)void this.retire(gen,new Error('helper idle'))
  },this.idleMs)
 }

 private retire(gen:Generation,reason:Error):Promise<void>{
  if(retired(gen))return gen.closing??Promise.resolve()
  gen.state='closing'
  if(this.gen===gen)this.gen=undefined
  if(gen.idleTimer!==undefined){clearTimeout(gen.idleTimer);gen.idleTimer=undefined}
  if(gen.startupTimer!==undefined){clearTimeout(gen.startupTimer);gen.startupTimer=undefined}
  if(gen.connectTimer!==undefined){clearTimeout(gen.connectTimer);gen.connectTimer=undefined}
  gen.controller.abort()
  const pending=[...gen.pending.values()]
  gen.pending.clear()
  for(const entry of pending){
   clearTimeout(entry.timer)
   entry.timer=undefined
   entry.cleanup()
   entry.reject(entry.sent?reason:notConnected(reason))
  }
  this.closeStream(gen)
  const helper=gen.helper,launch=gen.launch
  const closing=(async()=>{
   if(helper)await this.closeHelper(gen,helper)
   else if(launch)await bounded(launch.then(helper=>this.closeHelper(gen,helper),()=>{}),this.closeMs)
   gen.state='closed'
  })()
  gen.closing=closing
  this.closings.add(closing)
  closing.then(()=>{this.closings.delete(closing)},()=>{this.closings.delete(closing)})
  return closing
 }

 private closeHelper(gen:Generation,helper:RemoteHelper):Promise<void>{
  return gen.helperClosing??=bounded(Promise.resolve().then(()=>helper.close()),this.closeMs).then(()=>{},()=>{})
 }
}
