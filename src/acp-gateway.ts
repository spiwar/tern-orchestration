import {spawn} from 'node:child_process'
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
 optional?:{original:AcpMessage;retryWhen:(error:any)=>boolean;retried?:boolean}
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
  const sessionId=opening?returned??(resumed?request.sessionId:undefined):request.sessionId
  let session=sessionId?this.sessions.get(sessionId):undefined
  if(opening&&sessionId){
   session??={sessionId,sessionIdSource:'requested',permissions:{},plan:[]}
   session.sessionIdSource=returned?'returned':'requested'
   this.sessions.set(sessionId,session)
  }
  if(!session)return
  for(const update of replayed??[])this.apply(session,update)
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
 private apply(session:AcpSessionFacts,update:AcpMessage){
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
 snapshot(){return structuredClone({capabilities:this.capabilities,sessions:Object.fromEntries(this.sessions)})}
}

export interface AcpOptionalTransform{optional:true;message:AcpMessage;retryWhen?:(error:any)=>boolean}
export type AcpHookResult=AcpMessage|null|false|undefined|void
export interface AcpMiddlewareContext{
 facts:AcpStateFacts
 request?:PendingAcpRequest
 cancelled?:PendingAcpRequest[]
 sendToAgent(message:AcpMessage):void
 sendToClient(message:AcpMessage):void
 requestAgent(method:string,params?:unknown,timeoutMs?:number):Promise<AcpMessage>
 requestClient(method:string,params?:unknown,timeoutMs?:number):Promise<AcpMessage>
}
/** Hooks return `undefined` to pass the message on, `null`/`false` to drop it, or a replacement message. `onClientRequest` may return `optionalTransform(...)` to have the pre-transform request retried once if the agent rejects the transformed one. */
export interface AcpMiddleware{
 onInitializeResult?(result:AcpMessage,context:AcpMiddlewareContext):Maybe<AcpMessage|undefined|void>
 onClientRequest?(message:AcpMessage,context:AcpMiddlewareContext):Maybe<AcpHookResult|AcpOptionalTransform>
 onAgentResponse?(message:AcpMessage,context:AcpMiddlewareContext):Maybe<AcpHookResult>
 onAgentNotification?(message:AcpMessage,context:AcpMiddlewareContext):Maybe<AcpHookResult>
 onCancel?(message:AcpMessage,context:AcpMiddlewareContext):Maybe<AcpHookResult>
}
type MessageHook='onAgentResponse'|'onAgentNotification'|'onCancel'

export const optionalTransform=(message:AcpMessage,retryWhen?:(error:any)=>boolean):AcpOptionalTransform=>({optional:true,message,retryWhen})
const rejectedTransform=(error:any)=>error?.code===-32601||error?.code===-32602

export class AcpGateway{
 readonly router=new AcpRequestRouter()
 readonly facts:AcpStateFacts
 private readonly middleware:AcpMiddleware[]
 private readonly out:Record<AcpDirection,Send>
 constructor(opts:{sendToAgent:Send;sendToClient:Send;middleware?:AcpMiddleware[];facts?:AcpStateFacts}){
  this.out={toAgent:opts.sendToAgent,toClient:opts.sendToClient}
  this.middleware=opts.middleware??[]
  this.facts=opts.facts??new AcpStateFacts()
 }
 private context(extra:Partial<AcpMiddlewareContext>={}):AcpMiddlewareContext{
  return {
   facts:this.facts,
   sendToAgent:message=>this.out.toAgent(message),
   sendToClient:message=>this.out.toClient(message),
   requestAgent:(method,params,timeoutMs)=>this.request('toAgent',method,params,timeoutMs),
   requestClient:(method,params,timeoutMs)=>this.request('toClient',method,params,timeoutMs),
   ...extra,
  }
 }
 request(direction:AcpDirection,method:string,params?:unknown,timeoutMs?:number){
  const message={jsonrpc:'2.0',id:this.router.allocateId(),method,...(params===undefined?{}:{params})}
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
  for(const pending of Object.values(this.router.pending))for(const entry of pending.values())entry.settle?.({jsonrpc:'2.0',id:entry.id,error:{code:-32603,message:reason}})
 }
 private async forward(direction:AcpDirection,hook:MessageHook,message:AcpMessage,frame:AcpFrame,context:AcpMiddlewareContext,prepare?:(message:AcpMessage)=>Promise<AcpMessage>){
  let out=message
  try{
   if(prepare)out=await prepare(message)
   for(const middleware of this.middleware){
    const next:AcpHookResult=await middleware[hook]?.(out,context)
    if(next===null||next===false)return
    if(isObject(next))out=next
   }
  }catch{out=message}
  this.out[direction](out===message?frame:out)
 }
 private async initializeResult(message:AcpMessage,context:AcpMiddlewareContext){
  let result=message.result
  for(const middleware of this.middleware)result=await middleware.onInitializeResult?.(result,context)??result
  return result===message.result?message:{...message,result}
 }
 private cancel(direction:AcpDirection,message:AcpMessage,frame:AcpFrame){
  return this.forward(direction,'onCancel',message,frame,this.context({cancelled:this.router.cancel(direction,message)}))
 }
 async fromClient(frame:AcpFrame){
  const message=parse(frame)
  if(!message)return this.out.toAgent(frame)
  if(isResponse(message)){
   const entry=this.router.complete('toClient',message.id)
   if(entry?.settle)entry.settle(message)
   else if(!this.router.isInternal(message.id))this.out.toAgent(frame)
   return
  }
  if(isCancel(message))return this.cancel('toAgent',message,frame)
  if(!isRequest(message))return this.out.toAgent(frame)
  let current=message,optional:PendingAcpRequest['optional']
  try{
   for(const middleware of this.middleware){
    const next=await middleware.onClientRequest?.(current,this.context())
    if(next===null||next===false)return
    if(isObject(next)&&next.optional===true&&isObject(next.message)){
     optional??={original:current,retryWhen:next.retryWhen??rejectedTransform}
     current=next.message
    }else if(isObject(next))current=next
   }
  }catch(error){
   return this.out.toClient({jsonrpc:'2.0',id:message.id,error:{code:-32603,message:error instanceof Error?error.message:String(error)}})
  }
  this.router.track('toAgent',current).optional=optional
  this.facts.observeRequest(current)
  this.out.toAgent(current===message?frame:current)
 }
 async fromAgent(frame:AcpFrame){
  const message=parse(frame)
  if(!message)return this.out.toClient(frame)
  if(isRequest(message)){
   this.router.track('toClient',message)
   return this.out.toClient(frame)
  }
  if(isCancel(message))return this.cancel('toClient',message,frame)
  if(!isResponse(message)){
   if(typeof message.method!=='string')return this.out.toClient(frame)
   this.facts.observeNotification(message)
   return this.forward('toClient','onAgentNotification',message,frame,this.context())
  }
  const entry=this.router.get('toAgent',message.id)
  if(!entry){
   if(!this.router.isInternal(message.id))this.out.toClient(frame)
   return
  }
  const optional=entry.optional
  if(message.error&&optional&&!optional.retried&&!entry.cancelled&&message.error.code!==-32800
   &&!turnMethods.has(entry.method)&&!turnMethods.has(optional.original.method)&&optional.retryWhen(message.error)){
   optional.retried=true
   Object.assign(entry,{method:optional.original.method,message:optional.original,sessionId:sessionOf(optional.original.params)})
   this.facts.observeRequest(optional.original)
   return this.out.toAgent(optional.original)
  }
  this.router.complete('toAgent',message.id)
  if(entry.settle)return entry.settle(message)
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
   for(let end=buffer.indexOf(10);end>=0;start=end+1,end=buffer.indexOf(10,start))if(end>start)onLine(buffer.subarray(start,end))
   rest=buffer.subarray(start)
  },
  flush(){
   if(rest.length)onLine(rest)
   rest=Buffer.alloc(0)
  },
 }
}
const newline=Buffer.from('\n')
const encode=(value:AcpMessage|AcpFrame)=>Buffer.isBuffer(value)?Buffer.concat([value,newline]):`${typeof value==='string'?value:JSON.stringify(value)}\n`

export interface AcpGatewayRunOptions{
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
 const child=spawn(command[0],command.slice(1),{cwd:opts.cwd,env:opts.env,stdio:'pipe',windowsHide:true})
 const {stdin:agentIn,stdout:agentOut,stderr:agentErr}=child
 const gateway=new AcpGateway({
  middleware:opts.middleware,facts:opts.facts,
  sendToAgent:value=>{if(!agentIn.write(encode(value)))input.pause()},
  sendToClient:value=>{if(!output.write(encode(value)))agentOut.pause()},
 })
 let fromClient=Promise.resolve(),fromAgent=Promise.resolve(),exitCode:number|undefined
 let killTimer:ReturnType<typeof setTimeout>|undefined,idleTimer:ReturnType<typeof setTimeout>|undefined,capTimer:ReturnType<typeof setTimeout>|undefined
 const report=(error:unknown)=>{stderr.write(`acp-gateway: ${error instanceof Error?error.message:String(error)}\n`)}
 const clientLines=lineSplitter(line=>{fromClient=fromClient.then(()=>gateway.fromClient(line)).catch(report)})
 const agentLines=lineSplitter(line=>{fromAgent=fromAgent.then(()=>gateway.fromAgent(line)).catch(report)})
 const onInput=(chunk:Buffer|string)=>clientLines.push(chunk)
 const onInputEnd=()=>{
  input.off('end',onInputEnd).off('close',onInputEnd)
  clientLines.flush()
  void fromClient.then(()=>{
   agentIn.end()
   if(exitCode===undefined)killTimer=setTimeout(()=>child.kill(),opts.stdinEofKillMs??2000)
  })
 }
 const resumeInput=()=>input.resume()
 const resumeAgent=()=>agentOut.resume()
 const killAgent=()=>child.kill()
 const armIdle=()=>{
  clearTimeout(idleTimer)
  idleTimer=setTimeout(()=>agentOut.isPaused()?armIdle():agentOut.destroy(),opts.drainIdleMs??500)
 }
 input.on('data',onInput).once('end',onInputEnd).once('close',onInputEnd)
 output.on('drain',resumeAgent).once('error',killAgent)
 agentIn.on('drain',resumeInput).on('error',()=>{})
 agentErr.pipe(stderr,{end:false})
 agentOut.on('data',chunk=>{
  agentLines.push(chunk)
  if(exitCode!==undefined)armIdle()
 })
 const agentOutClosed=new Promise(resolve=>agentOut.once('close',resolve))
 try{
  exitCode=await new Promise<number>((resolve,reject)=>child.once('exit',code=>resolve(code??1)).once('error',reject))
  clearTimeout(killTimer)
  armIdle()
  capTimer=setTimeout(()=>agentOut.destroy(),opts.drainMaxMs??5000)
  await agentOutClosed
  agentLines.flush()
  await fromAgent
  await new Promise(resolve=>output.write(Buffer.alloc(0),resolve))
  return exitCode
 }finally{
  for(const timer of [killTimer,idleTimer,capTimer])clearTimeout(timer)
  gateway.close()
  input.off('data',onInput).off('end',onInputEnd).off('close',onInputEnd)
  output.off('drain',resumeAgent).off('error',killAgent)
  input.pause()
 }
}
