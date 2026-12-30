import {BackgroundJobs,jobPublisher,type BackgroundJob} from './background-jobs'
import {publishFork,validFork,type ForkEdge} from './session-lineage'
import {spawn,type ChildProcess} from 'node:child_process'
import {overseerGatewayConfigured,overseerGatewayMiddleware,overseerGatewayStatus} from './overseer-gateway'
import {interruptRemote,isUserPrompt} from './remote-input'
import {coverage,launchHooks} from './overseer-hooks'
import {randomUUID} from 'node:crypto'
import type {Readable,Writable} from 'node:stream'

export type AcpId=string|number
export type AcpMessage=Record<string,any>
export type AcpFrame=string|Buffer
export type AcpDirection='toAgent'|'toClient'
type Send=(value:AcpMessage|AcpFrame)=>void
type Maybe<T>=T|Promise<T>

export const idKey=(id:unknown)=>`${typeof id}:${id}`
const isObject=(value:unknown):value is AcpMessage=>typeof value==='object'&&value!==null&&!Array.isArray(value)
const isThenable=(value:unknown):value is PromiseLike<any>=>typeof value==='object'&&value!==null&&typeof (value as any).then==='function'
const hasId=(message:AcpMessage)=>typeof message.id==='string'||typeof message.id==='number'
const isRequest=(message:AcpMessage)=>hasId(message)&&typeof message.method==='string'
const isResponse=(message:AcpMessage)=>hasId(message)&&message.method===undefined&&('result' in message||'error' in message)
const isCancel=(message:AcpMessage)=>message.method==='$/cancel_request'||message.method==='$/cancelRequest'||message.method==='session/cancel'
const sessionOf=(value:unknown):string|undefined=>isObject(value)&&typeof value.sessionId==='string'&&value.sessionId||undefined
const parse=(frame:AcpFrame)=>{
 try{
  const value=JSON.parse(String(frame))
  return isObject(value)?value:undefined
 }catch{}
}
const turnMethods=new Set(['session/prompt','_session/steering'])

export interface PendingAcpRequest{
 id:AcpId
 method:string
 message:AcpMessage
 sessionId?:string
 cancelled?:boolean
 settle?:(response:AcpMessage)=>void
 optional?:{original:AcpMessage;originalFrame?:AcpFrame;retryWhen:(error:any)=>boolean;retryMessage?:(error:any,original:AcpMessage,originalFrame?:AcpFrame)=>AcpMessage|AcpFrame|undefined;retried?:boolean}
}

export class AcpRequestRouter{
 readonly pending:Record<AcpDirection,Map<string,PendingAcpRequest>>={toAgent:new Map(),toClient:new Map()}
 private readonly prefix=`tern-orch:${randomUUID()}:`
 private sequence=0
 track(direction:AcpDirection,message:AcpMessage){
  const entry:PendingAcpRequest={id:message.id,method:message.method,message,sessionId:sessionOf(message.params)}
  this.pending[direction].set(idKey(message.id),entry)
  return entry
 }
 get(direction:AcpDirection,id:unknown){return this.pending[direction].get(idKey(id))}
 complete(direction:AcpDirection,id:unknown){
  const entry=this.get(direction,id)
  this.pending[direction].delete(idKey(id))
  return entry
 }
 allocateId(){
  let id:string
  do id=`${this.prefix}${++this.sequence}`
  while(this.get('toAgent',id)||this.get('toClient',id))
  return id
 }
 isInternal(id:unknown){return typeof id==='string'&&id.startsWith(this.prefix)}
 cancel(direction:AcpDirection,message:AcpMessage):PendingAcpRequest[]{
  const params=message.params??{},pending=this.pending[direction]
  const hit=message.method==='session/cancel'
   ?[...pending.values()].filter(entry=>entry.sessionId&&entry.sessionId===params.sessionId)
   :[this.get(direction,params.requestId??params.id)].filter(entry=>entry!==undefined)
  for(const entry of hit)entry.cancelled=true
  return hit
 }
}

export interface AcpCapabilityFacts{
 systemPrompt?:boolean
 antigravitySystemPrompt?:boolean
 steering?:boolean
 midTurnPrompts?:boolean
 loadSession?:boolean
 forkSession?:boolean
}
export interface AcpPlanEntry{content:string;status:'pending'|'in_progress'|'completed';priority?:string}
export interface AcpSessionFacts{
 jobs?:BackgroundJob[]
 sessionId:string
 sessionIdSource:'returned'|'requested'
 currentModeId?:string
 permissions:Record<string,unknown>
 plan:AcpPlanEntry[]
}

const flag=(...values:unknown[])=>{
 const value=values.find(value=>value!==undefined&&value!==null)
 return value===undefined?undefined:value!==false
}
const planStatuses=new Set(['pending','in_progress','completed'])
const planOf=(entries:unknown):AcpPlanEntry[]=>Array.isArray(entries)
 ?entries.filter(entry=>isObject(entry)&&typeof entry.content==='string'&&planStatuses.has(entry.status))
  .map(({content,status,priority})=>({content,status,...(typeof priority==='string'?{priority}:{})}))
 :[]

export class AcpStateFacts{
 private readonly background=new Map<string,BackgroundJobs>()
 onJobs?:(session:string,jobs:BackgroundJob[])=>void
 readonly lineage:ForkEdge[]=[]
 onFork?:(edge:ForkEdge)=>void
 capabilities:AcpCapabilityFacts={}
 readonly sessions=new Map<string,AcpSessionFacts>()
 private readonly replay=new Map<string,AcpMessage[]>()
 observeInitialize(result:AcpMessage){
  const caps=isObject(result.agentCapabilities)?result.agentCapabilities:{}
  const session=isObject(caps.sessionCapabilities)?caps.sessionCapabilities:{}
  const meta={...result._meta,...caps._meta}
  this.capabilities={
   systemPrompt:flag(session.systemPrompt,caps.systemPrompt,meta.systemPrompt),
   antigravitySystemPrompt:flag(meta.antigravity?.systemPrompt,meta.antigravitySystemPrompt),
   steering:flag(meta.steering,caps.steering,session.steering),
   midTurnPrompts:flag(meta.midTurnPrompts,caps.midTurnPrompts,session.midTurnPrompts),
   loadSession:flag(caps.loadSession),
   forkSession:flag(session.fork,caps.forkSession),
  }
 }
 observeRequest(message:AcpMessage){
  const sessionId=sessionOf(message.params)
  if(sessionId&&/^session\/(load|resume)$/.test(message.method))this.replay.set(sessionId,[])
 }
 observeResponse(request:PendingAcpRequest,response:AcpMessage){
  const result=response.error===undefined&&isObject(response.result)?response.result:undefined
  if(request.method==='initialize'){
   if(result)this.observeInitialize(result)
   return
  }
  const opening=/^session\/(new|load|resume|fork)$/.exec(request.method)?.[1]
  const resumed=opening==='load'||opening==='resume'
  const replayed=resumed&&request.sessionId?this.replay.get(request.sessionId):undefined
  if(replayed)this.replay.delete(request.sessionId!)
  if(!result)return
  const returned=sessionOf(result)
  const source=sessionOf(request.message.params)
  if(opening==='fork'&&!request.cancelled&&source&&returned&&validFork(source,returned)&&!this.lineage.some(edge=>edge.childSessionId===returned)){
   const edge={parentSessionId:source,childSessionId:returned}
   this.lineage.push(edge)
   this.onFork?.(edge)
  }
  const sessionId=opening?returned??(resumed?request.sessionId:undefined):request.sessionId
  let session=sessionId?this.sessions.get(sessionId):undefined
  if(opening&&sessionId){
   session??={sessionId,sessionIdSource:'requested',permissions:{},plan:[]}
   session.sessionIdSource=returned?'returned':'requested'
   this.sessions.set(sessionId,session)
  }
  if(!session)return
  if(opening&&this.background.delete(session.sessionId)){
   delete session.jobs
   this.onJobs?.(session.sessionId,[])
  }
  for(const update of replayed??[])this.apply(session,update,true)
  const mode=result.modes?.currentModeId??result.currentModeId
  if(typeof mode==='string')session.currentModeId=mode
  this.applyConfig(session,result.configOptions)
 }
 observeNotification(message:AcpMessage){
  const sessionId=sessionOf(message.params),update=message.params?.update
  if(message.method!=='session/update'||!sessionId||!isObject(update))return
  const replay=this.replay.get(sessionId),session=this.sessions.get(sessionId)
  if(replay)replay.push(structuredClone(update))
  else if(session)this.apply(session,update)
 }
 private apply(session:AcpSessionFacts,update:AcpMessage,replay=false){
  if(!replay&&/^(state_update|terminal_update|terminal_output_chunk|tool_call|tool_call_update|async_task_.*)$/.test(update.sessionUpdate)){
   const jobs=this.background.get(session.sessionId)??new BackgroundJobs()
   this.background.set(session.sessionId,jobs)
   if(jobs.observe(session.sessionId,update)){
    session.jobs=jobs.snapshot()
    this.onJobs?.(session.sessionId,session.jobs)
   }
  }
  if(update.sessionUpdate==='current_mode_update'&&typeof update.currentModeId==='string')session.currentModeId=update.currentModeId
  if(update.sessionUpdate==='config_option_update')this.applyConfig(session,update.configOptions)
  if(update.sessionUpdate==='plan')session.plan=planOf(update.entries)
 }
 private applyConfig(session:AcpSessionFacts,options:unknown){
  if(!Array.isArray(options))return
  for(const option of options)if(isObject(option)&&typeof option.id==='string'&&(option.category==='permissions'||option.id==='allow_all'))session.permissions[option.id]=option.currentValue??option.value
 }
 session(sessionId:string){
  const session=this.sessions.get(sessionId)
  return session&&structuredClone(session)
 }
 snapshot(){return structuredClone({capabilities:this.capabilities,lineage:this.lineage,sessions:Object.fromEntries(this.sessions)})}
}

export interface AcpOptionalTransform{optional:true;message:AcpMessage;retryWhen?:(error:any)=>boolean;retryMessage?:(error:any,original:AcpMessage,originalFrame?:AcpFrame)=>AcpMessage|AcpFrame|undefined}
export type AcpHookResult=AcpMessage|null|false|undefined|void
export interface AcpMiddlewareContext{
 facts:AcpStateFacts
 request?:PendingAcpRequest
 cancelled?:PendingAcpRequest[]
 cancelDirection?:AcpDirection
 sendToAgent(message:AcpMessage):void
 sendToClient(message:AcpMessage):void
 requestAgent(method:string,params?:unknown,timeoutMs?:number):Promise<AcpMessage>
 requestClient(method:string,params?:unknown,timeoutMs?:number):Promise<AcpMessage>
}
/** Hooks return `undefined` to pass the message on, `null`/`false` to drop it, or a replacement message. `onClientRequest` may return `optionalTransform(...)` to have the pre-transform request retried once if the agent rejects the transformed one. */
export interface AcpMiddleware{
 onInitializeResult?(result:AcpMessage,context:AcpMiddlewareContext):Maybe<AcpMessage|undefined|void>
 onClientRequest?(message:AcpMessage,context:AcpMiddlewareContext):Maybe<AcpHookResult|AcpOptionalTransform>
 onClientResponse?(message:AcpMessage):void
 onAgentRequest?(message:AcpMessage,context:AcpMiddlewareContext):Maybe<AcpHookResult>
 onAgentResponse?(message:AcpMessage,context:AcpMiddlewareContext):Maybe<AcpHookResult>
 onAgentResponseForwarded?(request:PendingAcpRequest,context:AcpMiddlewareContext):void
 onAgentNotification?(message:AcpMessage,context:AcpMiddlewareContext):Maybe<AcpHookResult>
 onCancel?(message:AcpMessage,context:AcpMiddlewareContext):Maybe<AcpHookResult>
 onClose?():void
}
type MessageHook='onAgentRequest'|'onAgentResponse'|'onAgentNotification'|'onCancel'

export const optionalTransform=(message:AcpMessage,retryWhen?:(error:any)=>boolean,retryMessage?:(error:any,original:AcpMessage,originalFrame?:AcpFrame)=>AcpMessage|AcpFrame|undefined):AcpOptionalTransform=>({optional:true,message,retryWhen,retryMessage})
const rejectedTransform=(error:any)=>error?.code===-32601||error?.code===-32602

export class AcpGateway{
 readonly router=new AcpRequestRouter()
 readonly facts:AcpStateFacts
 private readonly middleware:AcpMiddleware[]
 private readonly out:Record<AcpDirection,Send>
 private closedReason?:string
 private readonly onInterrupt?:(sessionId:string)=>void
 constructor(opts:{sendToAgent:Send;sendToClient:Send;middleware?:AcpMiddleware[];facts?:AcpStateFacts;onInterrupt?:(sessionId:string)=>void}){
  this.onInterrupt=opts.onInterrupt
  this.out={toAgent:opts.sendToAgent,toClient:opts.sendToClient}
  this.middleware=opts.middleware??[]
  this.facts=opts.facts??new AcpStateFacts()
 }
 private context(extra:Partial<AcpMiddlewareContext>={}):AcpMiddlewareContext{
  return {
   facts:this.facts,
   sendToAgent:message=>{
    if(isResponse(message))this.observeClientResponse(message)
    this.out.toAgent(message)
   },
   sendToClient:message=>this.out.toClient(message),
   requestAgent:(method,params,timeoutMs)=>this.request('toAgent',method,params,timeoutMs),
   requestClient:(method,params,timeoutMs)=>this.request('toClient',method,params,timeoutMs),
   ...extra,
  }
 }
 request(direction:AcpDirection,method:string,params?:unknown,timeoutMs?:number){
  const id=this.router.allocateId()
  if(this.closedReason!==undefined)return Promise.resolve({jsonrpc:'2.0',id,error:{code:-32603,message:this.closedReason}})
  const message={jsonrpc:'2.0',id,method,...(params===undefined?{}:{params})}
  return new Promise<AcpMessage>(resolve=>{
   const entry=this.router.track(direction,message)
   const timer=timeoutMs===undefined?undefined:setTimeout(()=>{
    this.router.complete(direction,message.id)
    resolve({jsonrpc:'2.0',id:message.id,error:{code:-32603,message:`${method} timed out`}})
    this.out[direction]({jsonrpc:'2.0',method:'$/cancel_request',params:{requestId:message.id}})
   },timeoutMs)
   entry.settle=response=>{
    clearTimeout(timer)
    resolve(response)
   }
   this.out[direction](message)
  })
 }
 close(reason='ACP gateway closed'){
  if(this.closedReason!==undefined)return
  this.closedReason=reason
  for(const middleware of this.middleware)middleware.onClose?.()
  for(const pending of Object.values(this.router.pending)){
   const entries=[...pending.values()]
   pending.clear()
   for(const entry of entries)entry.settle?.({jsonrpc:'2.0',id:entry.id,error:{code:-32603,message:reason}})
  }
 }
 private writeForwarded(direction:AcpDirection,hook:MessageHook,out:AcpMessage,message:AcpMessage,frame:AcpFrame,context:AcpMiddlewareContext){
  if(hook==='onAgentRequest'){
   if(this.closedReason!==undefined)return
   this.router.track('toClient',out)
  }
  this.out[direction](out===message?frame:out)
  if(context.request)for(const middleware of this.middleware)middleware.onAgentResponseForwarded?.(context.request,context)
 }
 private async forwardAsync(direction:AcpDirection,hook:MessageHook,message:AcpMessage,frame:AcpFrame,context:AcpMiddlewareContext,startIndex:number,current:AcpMessage,pending:PromiseLike<any>,preparing=false){
  let out=current
  try{
   const resolved=await pending
   if(preparing)out=resolved
   else if(resolved===null||resolved===false)return
   else if(isObject(resolved))out=resolved
   for(let i=startIndex;i<this.middleware.length;i++){
    const next:AcpHookResult=await this.middleware[i][hook]?.(out,context)
    if(next===null||next===false)return
    if(isObject(next))out=next
   }
  }catch{out=message}
  this.writeForwarded(direction,hook,out,message,frame,context)
 }
 private forward(direction:AcpDirection,hook:MessageHook,message:AcpMessage,frame:AcpFrame,context:AcpMiddlewareContext,prepare?:(message:AcpMessage)=>Maybe<AcpMessage>):Promise<void>{
  let out=message
  try{
   if(prepare){
    const prepared=prepare(message)
    if(isThenable(prepared))return this.forwardAsync(direction,hook,message,frame,context,0,out,prepared,true)
    out=prepared
   }
   for(let i=0;i<this.middleware.length;i++){
    const next=this.middleware[i][hook]?.(out,context)
    if(isThenable(next))return this.forwardAsync(direction,hook,message,frame,context,i+1,out,next)
    if(next===null||next===false)return Promise.resolve()
    if(isObject(next))out=next
   }
  }catch{out=message}
  this.writeForwarded(direction,hook,out,message,frame,context)
  return Promise.resolve()
 }
 private initializeResult(message:AcpMessage,context:AcpMiddlewareContext):Maybe<AcpMessage>{
  let result=message.result
  for(let i=0;i<this.middleware.length;i++){
   const next=this.middleware[i].onInitializeResult?.(result,context)
   if(isThenable(next)){
    return (async()=>{
     let current=await next??result
     for(let j=i+1;j<this.middleware.length;j++)current=await this.middleware[j].onInitializeResult?.(current,context)??current
     return current===message.result?message:{...message,result:current}
    })()
   }
   if(next!==undefined)result=next
  }
  return result===message.result?message:{...message,result}
 }
 private cancel(direction:AcpDirection,message:AcpMessage,frame:AcpFrame){
  return this.forward(direction,'onCancel',message,frame,this.context({cancelDirection:direction,cancelled:this.router.cancel(direction,message)}))
 }
 private applyClientHook(next:AcpHookResult|AcpOptionalTransform,current:AcpMessage,message:AcpMessage,frame:AcpFrame,optional:PendingAcpRequest['optional']){
  if(next===null||next===false)return {drop:true as const,current,optional}
  if(isObject(next)&&next.optional===true&&isObject(next.message)){
   optional??={original:current,originalFrame:current===message?frame:undefined,retryWhen:next.retryWhen??rejectedTransform,retryMessage:next.retryMessage}
   current=next.message
  }else if(isObject(next))current=next
  return {drop:false as const,current,optional}
 }
 private finishClientRequest(message:AcpMessage,frame:AcpFrame,current:AcpMessage,optional:PendingAcpRequest['optional']){
  this.router.track('toAgent',current).optional=optional
  this.facts.observeRequest(current)
  this.out.toAgent(current===message?frame:current)
 }
 private async finishClientAsync(message:AcpMessage,frame:AcpFrame,startIndex:number,current:AcpMessage,optional:PendingAcpRequest['optional'],pending:PromiseLike<AcpHookResult|AcpOptionalTransform>){
  try{
   let step=this.applyClientHook(await pending,current,message,frame,optional)
   if(step.drop)return
   current=step.current;optional=step.optional
   for(let i=startIndex;i<this.middleware.length;i++){
    const next=await this.middleware[i].onClientRequest?.(current,this.context())
    step=this.applyClientHook(next,current,message,frame,optional)
    if(step.drop)return
    current=step.current;optional=step.optional
   }
  }catch(error){
   this.out.toClient({jsonrpc:'2.0',id:message.id,error:{code:-32603,message:error instanceof Error?error.message:String(error)}})
   return
  }
  this.finishClientRequest(message,frame,current,optional)
 }
 private observeClientResponse(message:AcpMessage){
  for(const middleware of this.middleware)middleware.onClientResponse?.(message)
 }
 private observeInterrupt(message:AcpMessage){
  if(!this.onInterrupt)return
  const sessionId=sessionOf(message.params)
  if(!sessionId||message.replay===true||message.params.replay===true||message.params._meta?.replay===true)return
  if(message.method!=='session/cancel'&&(!isRequest(message)||!turnMethods.has(message.method)||this.router.get('toAgent',message.id)))return
  let active=false
  for(const entry of this.router.pending.toAgent.values()){
   if(entry.sessionId!==sessionId||entry.settle)continue
   if(entry.method==='session/load'||entry.method==='session/resume')return
   if(entry.method==='session/prompt'&&!entry.cancelled)active=true
  }
  if(active&&(message.method==='session/cancel'||isUserPrompt(message.params.prompt)))this.onInterrupt(sessionId)
 }
 fromClient(frame:AcpFrame):Promise<void>{
  const message=parse(frame)
  if(!message){this.out.toAgent(frame);return Promise.resolve()}
  if(isResponse(message)){
   const entry=this.router.complete('toClient',message.id)
   if(entry?.settle)entry.settle(message)
   else if(!this.router.isInternal(message.id)){
    if(entry)this.observeClientResponse(message)
    this.out.toAgent(frame)
   }
   return Promise.resolve()
  }
  this.observeInterrupt(message)
  if(isCancel(message))return this.cancel('toAgent',message,frame)
  if(!isRequest(message)){this.out.toAgent(frame);return Promise.resolve()}
  let current=message,optional:PendingAcpRequest['optional']
  try{
   for(let i=0;i<this.middleware.length;i++){
    const next=this.middleware[i].onClientRequest?.(current,this.context())
    if(isThenable(next))return this.finishClientAsync(message,frame,i+1,current,optional,next)
    const step=this.applyClientHook(next,current,message,frame,optional)
    if(step.drop)return Promise.resolve()
    current=step.current;optional=step.optional
   }
  }catch(error){
   this.out.toClient({jsonrpc:'2.0',id:message.id,error:{code:-32603,message:error instanceof Error?error.message:String(error)}})
   return Promise.resolve()
  }
  this.finishClientRequest(message,frame,current,optional)
  return Promise.resolve()
 }
 fromAgent(frame:AcpFrame,previous?:Promise<void>):Promise<void>{
  const message=parse(frame)
  if(message&&isResponse(message)&&this.router.isInternal(message.id)){
   this.router.complete('toAgent',message.id)?.settle?.(message)
   return previous??Promise.resolve()
  }
  return previous?previous.then(()=>this.routeAgent(frame,message)):this.routeAgent(frame,message)
 }
 private routeAgent(frame:AcpFrame,message:AcpMessage|undefined):Promise<void>{
  if(!message){this.out.toClient(frame);return Promise.resolve()}
  if(isRequest(message))return this.forward('toClient','onAgentRequest',message,frame,this.context())
  if(isCancel(message))return this.cancel('toClient',message,frame)
  if(!isResponse(message)){
   if(typeof message.method!=='string'){this.out.toClient(frame);return Promise.resolve()}
   this.facts.observeNotification(message)
   return this.forward('toClient','onAgentNotification',message,frame,this.context())
  }
  const entry=this.router.get('toAgent',message.id)
  if(!entry){
   this.out.toClient(frame)
   return Promise.resolve()
  }
  const optional=entry.optional
  if(message.error&&optional&&!optional.retried&&!entry.cancelled&&message.error.code!==-32800
   &&!turnMethods.has(entry.method)&&!turnMethods.has(optional.original.method)&&optional.retryWhen(message.error)){
   optional.retried=true
   const fallback=optional.retryMessage?.(message.error,optional.original,optional.originalFrame)
   let next=optional.original,nextFrame=optional.originalFrame
   if(isObject(fallback)){next=fallback;nextFrame=undefined}
   else if(fallback!==undefined){
    nextFrame=fallback
    const parsed=parse(fallback)
    if(parsed)next=parsed
   }
   Object.assign(entry,{method:next.method,message:next,sessionId:sessionOf(next.params)})
   this.facts.observeRequest(next)
   this.out.toAgent(nextFrame??next)
   return Promise.resolve()
  }
  this.router.complete('toAgent',message.id)
  this.facts.observeResponse(entry,message)
  const context=this.context({request:entry})
  return this.forward('toClient','onAgentResponse',message,frame,context,entry.method==='initialize'&&isObject(message.result)?start=>this.initializeResult(start,context):undefined)
 }
}

export const zcodeSteeringShield=():AcpMiddleware=>({
 onAgentResponse(message,{request}){
  const result=message.result
  if(request?.method!=='_session/steering'||result?.outcome!=='queued')return
  return {...message,result:{...result,outcome:'injected',_meta:{...result._meta,steering:{...result._meta?.steering,originalOutcome:'queued'}}}}
 },
})

export function lineSplitter(onLine:(line:Buffer)=>void){
 let rest=Buffer.alloc(0)
 return {
  push(chunk:Buffer|string){
   const buffer=Buffer.concat([rest,typeof chunk==='string'?Buffer.from(chunk):chunk])
   let start=0
   for(let end=buffer.indexOf(10);end>=0;start=end+1,end=buffer.indexOf(10,start)){
    const trim=end>start&&buffer[end-1]===13?end-1:end
    if(trim>start)onLine(buffer.subarray(start,trim))
   }
   rest=buffer.subarray(start)
  },
  flush(){
   const end=rest.length&&rest[rest.length-1]===13?rest.length-1:rest.length
   if(end>0)onLine(rest.subarray(0,end))
   rest=Buffer.alloc(0)
  },
 }
}
const newline=Buffer.from('\n')
const encode=(value:AcpMessage|AcpFrame)=>Buffer.isBuffer(value)?Buffer.concat([value,newline]):`${typeof value==='string'?value:JSON.stringify(value)}\n`

function killProcessTree(child:ChildProcess,force=false){
 const pid=child.pid
 if(!pid){
  try{child.kill(force?'SIGKILL':undefined)}catch{}
  return
 }
 if(process.platform==='win32'){
  try{
   const killer=spawn('taskkill.exe',['/pid',String(pid),'/t','/f'],{stdio:'ignore',windowsHide:true})
   killer.on('error',()=>{try{child.kill()}catch{}})
   killer.unref()
  }catch{try{child.kill()}catch{}}
  return
 }
 const signal=force?'SIGKILL':'SIGTERM'
 try{process.kill(-pid,signal)}
 catch{try{child.kill(signal)}catch{}}
}

export interface AcpGatewayRunOptions{
 provider?:string
 middleware?:AcpMiddleware[]
 facts?:AcpStateFacts
 input?:Readable
 output?:Writable
 stderr?:Writable
 cwd?:string
 env?:NodeJS.ProcessEnv
 drainIdleMs?:number
 drainMaxMs?:number
 stdinEofKillMs?:number
}

export async function runAcpGateway(command:string[],opts:AcpGatewayRunOptions={}):Promise<number>{
 if(!command[0])throw new Error('ACP gateway requires an agent command')
 const {input=process.stdin,output=process.stdout,stderr=process.stderr}=opts
 const windows=process.platform==='win32'
 const provider=opts.provider?.toLowerCase()
 const baseEnv=opts.env??process.env
 const {TERN_ORCH_JOB_SINK,TERN_ORCH_MCP_URL,TERN_ORCH_MCP_TOKEN,...env}=baseEnv
 const managed=overseerGatewayConfigured(baseEnv)
 const initialStatus=managed&&provider==='claude'?await overseerGatewayStatus(baseEnv):undefined
 const initialEnforcing=initialStatus?.enabled===true&&initialStatus.mode==='enforce'
 const hook=initialEnforcing&&provider?launchHooks(provider,{kind:'coordinator',env,cliPath:env.TERN_ORCH_CLI,bunExe:env.TERN_ORCH_BUN}):undefined
 if(hook&&!hook.installed&&hook.note)stderr.write(`acp-gateway: overseer hooks: ${hook.note}\n`)
 let degradedReported=false
 const reportDegraded=(reason:string)=>{
  if(degradedReported)return
  degradedReported=true
  stderr.write(`acp-gateway: overseer coverage degraded: ${coverage(provider??'',{degraded:true})} (${reason})\n`)
 }
 if(initialEnforcing&&provider==='claude'){
  if(hook?.installed)stderr.write(`acp-gateway: overseer coverage: ${hook.coverage}\n`)
  else reportDegraded('pre-tool hook not installed; relaunch required')
 }
 const childEnv:NodeJS.ProcessEnv={...env,...hook?.env}
 if(hook?.installed&&childEnv.TERN_ORCH_GENERATION===undefined&&initialStatus?.binding){
  childEnv.TERN_ORCH_GENERATION=initialStatus.binding.generation
 }
 const overseerEnv=childEnv.TERN_ORCH_GENERATION!==undefined&&baseEnv.TERN_ORCH_GENERATION===undefined
  ?{...baseEnv,TERN_ORCH_GENERATION:childEnv.TERN_ORCH_GENERATION}
  :baseEnv
 const child=spawn(command[0],command.slice(1),{cwd:opts.cwd,env:childEnv,stdio:'pipe',detached:!windows,windowsHide:true})
 const {stdin:agentIn,stdout:agentOut,stderr:agentErr}=child
 let finished=false
 let statusCheck:Promise<void>|undefined
 const checkCoverage=()=>{
  if(!managed||provider!=='claude'||hook?.installed)return Promise.resolve()
  if(statusCheck)return statusCheck
  statusCheck=(async()=>{
   const status=await overseerGatewayStatus(baseEnv)
   if(status?.enabled===true&&status.mode==='enforce'){
    reportDegraded('enforce enabled mid-session; relaunch required for pre-tool hooks')
   }
  })().catch(()=>{}).finally(()=>{statusCheck=undefined})
  return statusCheck
 }
 const coverageMiddleware:AcpMiddleware={
  async onClientRequest(message){
   if(!managed||provider!=='claude'||hook?.installed)return
   if(typeof message.method!=='string'||!/^session\/(new|load|fork|resume|prompt)$/.test(message.method))return
   await checkCoverage()
  },
 }
 const hookMiddleware:AcpMiddleware|undefined=hook?.applySessionParams?{
  onClientRequest(message){
   if(!hook?.applySessionParams||typeof message.method!=='string'||!isObject(message.params))return
   if(!/^session\/(new|load|fork|resume)$/.test(message.method))return
   const params=hook.applySessionParams(message.method,message.params)
   if(params!==message.params)return {...message,params}
  },
 }:undefined
 const overseer=managed?overseerGatewayMiddleware(provider??'',overseerEnv,{
  onError:message=>stderr.write(`acp-gateway: overseer: ${message}\n`),
 }):undefined
 const middleware=[
  coverageMiddleware,
  ...(hookMiddleware?[hookMiddleware]:[]),
  ...(overseer?[overseer]:[]),
  ...(opts.middleware??[]),
 ]
 const gateway=new AcpGateway({
  middleware,facts:opts.facts,
  onInterrupt:managed&&provider&&provider!=='omp'
   ?sessionId=>{void interruptRemote(provider,baseEnv,sessionId)}
   :undefined,
  sendToAgent:value=>{if(!finished&&!agentIn.destroyed&&!agentIn.writableEnded&&!agentIn.write(encode(value)))input.pause()},
  sendToClient:value=>{if(!finished&&!output.destroyed&&!output.writableEnded&&!output.write(encode(value)))agentOut.pause()},
 })
 if(TERN_ORCH_JOB_SINK)gateway.facts.onJobs=jobPublisher(TERN_ORCH_JOB_SINK)
 const publications=new Set<Promise<void>>()
 const previous=gateway.facts.onFork
 const broker=opts.env?.TERN_ORCH_BROKER??process.env.TERN_ORCH_BROKER
 if(provider&&broker)gateway.facts.onFork=edge=>{
  previous?.(edge)
  const sent=publishFork(provider,edge,broker).catch(()=>{})
  publications.add(sent)
  void sent.finally(()=>publications.delete(sent))
 }
 let fromClient=Promise.resolve(),fromAgent=Promise.resolve(),exitCode:number|undefined,killing=false
 let killTimer:ReturnType<typeof setTimeout>|undefined,forceKillTimer:ReturnType<typeof setTimeout>|undefined
 let idleTimer:ReturnType<typeof setTimeout>|undefined,capTimer:ReturnType<typeof setTimeout>|undefined
 const report=(error:unknown)=>{stderr.write(`acp-gateway: ${error instanceof Error?error.message:String(error)}\n`)}
 const clientLines=lineSplitter(line=>{fromClient=fromClient.then(()=>gateway.fromClient(line)).catch(report)})
 const agentLines=lineSplitter(line=>{fromAgent=gateway.fromAgent(line,fromAgent).catch(report)})
 const endAgentIn=()=>{if(!agentIn.destroyed&&!agentIn.writableEnded)try{agentIn.end()}catch{}}
 const killAgent=()=>{
  if(exitCode!==undefined||killing)return
  killing=true
  killProcessTree(child,false)
  if(!windows&&!forceKillTimer){
   forceKillTimer=setTimeout(()=>{if(exitCode===undefined)killProcessTree(child,true)},500)
   forceKillTimer.unref?.()
  }
 }
 const onSignal=()=>{endAgentIn();killAgent()}
 const onProcessExit=()=>{if(exitCode===undefined)killProcessTree(child,true)}
 const onInput=(chunk:Buffer|string)=>clientLines.push(chunk)
 const onInputEnd=()=>{
  input.off('end',onInputEnd).off('close',onInputEnd)
  clientLines.flush()
  if(exitCode===undefined&&!killTimer)killTimer=setTimeout(()=>{endAgentIn();killAgent()},opts.stdinEofKillMs??2000)
  void fromClient.then(endAgentIn)
 }
 const resumeInput=()=>input.resume()
 const armIdle=()=>{
  clearTimeout(idleTimer)
  idleTimer=setTimeout(()=>agentOut.isPaused()?armIdle():agentOut.destroy(),opts.drainIdleMs??500)
 }
 const resumeAgent=()=>{
  agentOut.resume()
  if(exitCode!==undefined)armIdle()
 }
 input.on('data',onInput).once('end',onInputEnd).once('close',onInputEnd)
 output.on('drain',resumeAgent).once('error',killAgent)
 agentIn.on('drain',resumeInput).on('error',()=>{})
 agentErr.pipe(stderr,{end:false})
 agentOut.on('data',chunk=>{
  agentLines.push(chunk)
  if(exitCode!==undefined)armIdle()
 })
 process.once('SIGINT',onSignal).once('SIGTERM',onSignal).once('exit',onProcessExit)
 const agentOutClosed=new Promise(resolve=>agentOut.once('close',resolve))
 try{
  exitCode=await new Promise<number>((resolve,reject)=>child.once('exit',code=>resolve(code??1)).once('error',reject))
  clearTimeout(killTimer)
  clearTimeout(forceKillTimer)
  armIdle()
  capTimer=setTimeout(()=>agentOut.destroy(),opts.drainMaxMs??5000)
  await agentOutClosed
  agentLines.flush()
  await fromAgent
  await Promise.all(publications)
  gateway.close('ACP agent exited')
  if(!output.destroyed&&!output.writableEnded)await new Promise(resolve=>output.write(Buffer.alloc(0),resolve))
  return exitCode
 }finally{
  finished=true
  gateway.facts.onFork=previous
  for(const timer of [killTimer,forceKillTimer,idleTimer,capTimer])clearTimeout(timer)
  gateway.close()
  if(exitCode===undefined)killProcessTree(child,true)
  hook?.cleanup()
  process.off('SIGINT',onSignal).off('SIGTERM',onSignal).off('exit',onProcessExit)
  input.off('data',onInput).off('end',onInputEnd).off('close',onInputEnd)
  output.off('drain',resumeAgent).off('error',killAgent)
  agentErr.unpipe(stderr)
  input.pause()
 }
}
