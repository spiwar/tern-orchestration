import type {Broker} from './broker'
import type {HeadlessEvent} from './remote-headless'
import {validHost,type Decision,type Hello,type Host,type Payload} from './remote-policy'
import type {CoordinatorBinding} from './types'

export type RemoteApproval={
 requestId:string
 host:string
 projectRoot:string
 provider:string
 detail:string
 onceOnly:boolean
 expiresAt:number
}

type Action='list'|'send'
type RemoteError=Error&{remote?:true}
type Envelope={v:2;requestId:string;host:string;body:string}
type ResponseEnvelope={v:2;requestId:string;receiver_id:string;body:string}
type WindowEvent={type:'remote_request';requestId:string;windowKey:string;pane:string;generation:number;coordinatorId:string;action:Action;host?:string;envelope?:Envelope}
type Pending={
 requestId:string
 binding:CoordinatorBinding
 windowKey:string
 action:Action
 envelope?:Envelope
 payload?:Payload
 event:WindowEvent
 resolve:(value:unknown)=>void
 reject:(error:Error)=>void
 timer?:NodeJS.Timeout
 dispatched:boolean
}
type Approval={
 requestId:string
 binding:CoordinatorBinding
 host:string
 projectRoot:string
 provider:string
 detail:string
 onceOnly:boolean
 expiresAt:number
 resolve:(decision:Decision)=>void
 reject:(error:Error)=>void
 timer?:NodeJS.Timeout
 cleanupAbort?:()=>void
}
type RequestFields={host?:string;body?:string;payload?:Payload}

const defaultTimeoutMs=310_000
const defaultApprovalTimeoutMs=240_000
const decisionValues:Record<string,true>={deny:true,once:true,session:true,project:true}
const controlPattern=/[\x00-\x1f\x7f]/
const idPattern=/^[0-9a-f]{32}$/

function requestTimeoutMs(){
 const raw=Number(process.env.TERN_ORCH_REMOTE_TIMEOUT_MS)
 return Number.isFinite(raw)&&raw>0?raw:defaultTimeoutMs
}

function approvalTimeoutMs(){
 const raw=Number(process.env.TERN_ORCH_REMOTE_TIMEOUT_MS)
 return Number.isFinite(raw)&&raw>0?Math.min(raw,defaultApprovalTimeoutMs):defaultApprovalTimeoutMs
}

function isObject(value:unknown):value is Record<string,unknown>{
 return !!value&&typeof value==='object'&&!Array.isArray(value)
}

function isName(value:unknown):value is string{
 return typeof value==='string'&&value.length>0&&value.trim()===value&&!controlPattern.test(value)
}

function targetHost(value:unknown):string{
 try{return validHost(value)}catch{throw new Error('invalid remote host')}
}

function bindingKey(binding:CoordinatorBinding){
 return JSON.stringify([binding.id,binding.provider,binding.sessionId??'',binding.pane,binding.windowKey,binding.connection,binding.generation])
}

function sameBinding(left:CoordinatorBinding,right:CoordinatorBinding){
 return left.id===right.id&&left.provider===right.provider&&(left.sessionId??'')===(right.sessionId??'')&&
  left.pane===right.pane&&left.windowKey===right.windowKey&&left.connection===right.connection&&left.generation===right.generation
}

function hostView(value:unknown):Host{
 if(!isObject(value))throw new Error('malformed remote host')
 const {id,name,state,kind,rtt_ms,compatible,error,info,enabled,workspace,receiver_id}=value
 if(typeof id!=='number'||!Number.isInteger(id))throw new Error('malformed remote host')
 if(typeof name!=='string'||!name||name.trim()!==name)throw new Error('malformed remote host')
 if(typeof state!=='string'||!state||state.trim()!==state)throw new Error('malformed remote host')
 if(typeof kind!=='string'||!kind||kind.trim()!==kind)throw new Error('malformed remote host')
 if(rtt_ms!==undefined&&(typeof rtt_ms!=='number'||!Number.isFinite(rtt_ms)))throw new Error('malformed remote host')
 if(compatible!==undefined&&typeof compatible!=='boolean')throw new Error('malformed remote host')
 if(error!==undefined&&typeof error!=='string')throw new Error('malformed remote host')
 if(enabled!==undefined&&typeof enabled!=='boolean')throw new Error('malformed remote host')
 if(workspace!==undefined&&!isName(workspace))throw new Error('malformed remote host')
 if(receiver_id!==undefined&&(typeof receiver_id!=='string'||!idPattern.test(receiver_id)))throw new Error('malformed remote host')
 const host:Host={id,name,state,kind}
 if(rtt_ms!==undefined)host.rtt_ms=rtt_ms
 if(compatible!==undefined)host.compatible=compatible
 if(error!==undefined)host.error=error
 if(info!==undefined)host.info=info
 if(enabled!==undefined)host.enabled=enabled
 if(workspace!==undefined)host.workspace=workspace
 if(receiver_id!==undefined)host.receiver_id=receiver_id
 return host
}

function hostList(value:unknown):Host[]{
 if(!Array.isArray(value))throw new Error('malformed remote host list')
 const hosts=value.map(hostView),names=new Set<string>(),ids=new Set<number>()
 for(const host of hosts){
  if(names.has(host.name)||ids.has(host.id))throw new Error('duplicate remote host identity')
  names.add(host.name);ids.add(host.id)
 }
 return hosts
}

function responseEnvelope(value:unknown):ResponseEnvelope{
 if(!isObject(value))throw new Error('invalid remote response')
 const {v,requestId,receiver_id,body}=value
 if(v!==2||!isName(requestId)||typeof receiver_id!=='string'||!idPattern.test(receiver_id)||typeof body!=='string')throw new Error('invalid remote response')
 return {v:2,requestId,receiver_id,body}
}

function helloBody(value:unknown,receiverId:string):Hello{
 if(!isObject(value))throw new Error('invalid remote response')
 const {version,receiver_id,enabled,workspace,delivery_root,info}=value
 if(version!==2||receiver_id!==receiverId||typeof enabled!=='boolean')throw new Error('invalid remote response')
 if(workspace!==undefined&&!isName(workspace))throw new Error('invalid remote response')
 if(delivery_root!==undefined&&!isName(delivery_root))throw new Error('invalid remote response')
 if(enabled){
  if(workspace===undefined)throw new Error('invalid remote response')
 }else if(workspace!==undefined||delivery_root!==undefined||info!==undefined)throw new Error('invalid remote response')
 const hello:Hello={version:2,receiver_id:receiverId,enabled}
 if(workspace!==undefined)hello.workspace=workspace
 if(delivery_root!==undefined)hello.delivery_root=delivery_root
 if(info!==undefined)hello.info=info
 return hello
}

function checkPayload(value:unknown,binding:CoordinatorBinding):Payload{
 if(!isObject(value))throw new Error('invalid remote payload')
 for(const key of Object.keys(value))if(key!=='owner'&&key!=='op'&&key!=='args'&&key!=='project'&&key!=='receiver_id')throw new Error('invalid remote payload')
 const {owner,op,args,project,receiver_id}=value
 if(typeof owner!=='string'||!owner||!isName(op)||args===undefined||typeof project!=='string'||!idPattern.test(project))throw new Error('invalid remote payload')
 if(receiver_id!==undefined&&(typeof receiver_id!=='string'||!idPattern.test(receiver_id)))throw new Error('invalid remote payload')
 if(op!=='hello'&&receiver_id===undefined)throw new Error('invalid remote payload')
 if(owner!==binding.id)throw new Error('remote payload owner mismatch')
 const payload:Payload={owner,op,args,project}
 if(receiver_id!==undefined)payload.receiver_id=receiver_id
 return payload
}

export class RemoteWire{
 private readonly pending=new Map<string,Pending>()
 private readonly approvals=new Map<string,Approval>()
 private readonly approvalQueues=new Map<string,Approval[]>()
 private readonly activeApprovals=new Map<string,Approval>()
 private readonly abort=new AbortController()
 private closed=false

 constructor(private b:Broker){}

 async list(binding:CoordinatorBinding):Promise<Host[]>{
  return this.owned(binding,()=>this.request(binding,'list'),value=>hostList(value))
 }

 async approve(binding:CoordinatorBinding,detail:string,host:string,projectRoot:string,onceOnly=false,signal?:AbortSignal):Promise<Decision>{
  if(typeof detail!=='string'||!detail)throw new Error('invalid approval detail')
  const target=targetHost(host)
  if(!isName(projectRoot))throw new Error('invalid approval project root')
  if(typeof onceOnly!=='boolean')throw new Error('invalid approval scope')
  if(signal!==undefined&&(typeof signal!=='object'||signal===null||typeof signal.aborted!=='boolean'||typeof signal.addEventListener!=='function'))throw new Error('invalid approval signal')
  if(this.closed)throw new Error('remote wire closed')
  const current=this.assertOwner(binding)
  if(!sameBinding(binding,current))throw new Error('stale coordinator attachment')
  if(signal?.aborted)throw new Error('remote approval aborted')
  if(!this.b.hasRemoteApprovalTray(current))throw new Error('remote approval unavailable')
  const timeout=approvalTimeoutMs()
  const requestId=crypto.randomUUID()
  const expiresAt=Date.now()+timeout
  const {promise,resolve,reject}=Promise.withResolvers<Decision>()
  const approval:Approval={
   requestId,
   binding:{...current},
   host:target,
   projectRoot,
   provider:current.provider,
   detail,
   onceOnly,
   expiresAt,
   resolve,
   reject,
  }
  const key=bindingKey(approval.binding)
  this.approvals.set(requestId,approval)
  let queue=this.approvalQueues.get(key)
  if(!queue){queue=[];this.approvalQueues.set(key,queue)}
  queue.push(approval)
  approval.timer=setTimeout(()=>{
   if(this.approvals.get(approval.requestId)!==approval)return
   if(this.settleApproval(approval,false,new Error('remote approval timed out')))this.emitApproval(approval.binding)
  },timeout)
  if(signal){
   const onAbort=()=>{
    if(this.approvals.get(approval.requestId)!==approval)return
    if(this.settleApproval(approval,false,new Error('remote approval aborted')))this.emitApproval(approval.binding)
   }
   signal.addEventListener('abort',onAbort,{once:true})
   approval.cleanupAbort=()=>signal.removeEventListener('abort',onAbort)
  }
  this.failStaleForPane(current.pane,key)
  this.pumpApprovals(key)
  if(signal?.aborted)this.settleApproval(approval,false,new Error('remote approval aborted'))
  this.emitApproval(current)
  return promise
 }

 approvalFor(binding:CoordinatorBinding):RemoteApproval|null{
  if(this.closed||!binding||binding.readOnly)return null
  const active=this.activeApprovals.get(bindingKey(binding))
  if(!active||this.approvals.get(active.requestId)!==active)return null
  try{
   const current=this.assertOwner(binding)
   if(!sameBinding(active.binding,current))return null
  }catch{return null}
  if(Date.now()>=active.expiresAt)return null
  return{
   requestId:active.requestId,
   host:active.host,
   projectRoot:active.projectRoot,
   provider:active.provider,
   detail:active.detail,
   onceOnly:active.onceOnly,
   expiresAt:active.expiresAt,
  }
 }

 decide(binding:CoordinatorBinding,requestId:string,decision:unknown):void{
  if(this.closed)throw new Error('remote wire closed')
  if(typeof requestId!=='string'||!requestId)throw new Error('invalid remote approval')
  if(typeof decision!=='string'||!Object.hasOwn(decisionValues,decision))throw new Error('invalid remote approval')
  const key=bindingKey(binding)
  let current:CoordinatorBinding
  try{current=this.assertOwner(binding)}
  catch(error){
   const active=this.activeApprovals.get(key)
   if(active){
    const failure=error instanceof Error?error:new Error(String(error))
    if(this.settleApproval(active,false,failure))this.emitApproval(active.binding)
   }
   throw error
  }
  const active=this.activeApprovals.get(key)
  if(!active||active.requestId!==requestId||!sameBinding(active.binding,current))throw new Error('stale remote approval')
  if(Date.now()>=active.expiresAt){
   if(this.settleApproval(active,false,new Error('remote approval timed out')))this.emitApproval(active.binding)
   throw new Error('stale remote approval')
  }
  if(active.onceOnly&&decision!=='once'&&decision!=='deny')throw new Error('invalid remote approval')
  if(this.settleApproval(active,true,decision as Decision))this.emitApproval(active.binding)
 }

 cancelApprovals(binding?:CoordinatorBinding):void{
  if(!this.approvals.size)return
  const panes=new Set<string>()
  if(binding){
   const queue=this.approvalQueues.get(bindingKey(binding))
   if(!queue?.length)return
   for(const approval of [...queue]){
    if(!this.removeApproval(approval))continue
    approval.reject(new Error('remote approval revoked'))
    panes.add(approval.binding.pane)
   }
  }else{
   for(const approval of [...this.approvals.values()]){
    if(!this.removeApproval(approval))continue
    approval.reject(new Error('remote approval revoked'))
    panes.add(approval.binding.pane)
   }
  }
  if(!this.closed)for(const pane of panes)this.b.emitTray(pane)
 }

 async call(binding:CoordinatorBinding,host:string,payload:Payload):Promise<any>{
  const target=targetHost(host)
  const canonical=checkPayload(payload,binding)
  this.assertOwner(binding)
  let body:string
  try{body=JSON.stringify(canonical)}catch{throw new Error('invalid remote payload')}
  if(typeof body!=='string')throw new Error('invalid remote payload')
  return this.owned(binding,()=>this.request(binding,'send',{host:target,body,payload:canonical}),value=>value)
 }

 reply(input:unknown):void{
  if(this.closed)throw new Error('remote wire closed')
  if(!isObject(input))throw new Error('malformed remote reply')
  const {requestId,windowKey}=input
  if(typeof requestId!=='string'||!requestId||typeof windowKey!=='string')throw new Error('malformed remote reply')
  if(input.remote!==undefined&&typeof input.remote!=='boolean')throw new Error('malformed remote reply')
  const pending=this.pending.get(requestId)
  if(!pending||!pending.dispatched)throw new Error('unknown remote request')
  if(pending.windowKey!==windowKey)throw new Error('remote reply window mismatch')
  const errorInput=input.error,resultInput=input.result
  if(errorInput!==undefined){
   if(resultInput!==undefined||typeof errorInput!=='string'||!errorInput)throw new Error('malformed remote reply')
  }else if(resultInput===undefined)throw new Error('malformed remote reply')
  try{this.assertOwner(pending.binding)}
  catch(error){
   this.finish(pending,false,error instanceof Error?error:new Error(String(error)))
   throw error
  }
  if(errorInput!==undefined){
   const error:RemoteError=new Error(errorInput)
   if(input.remote===true)error.remote=true
   this.finish(pending,false,error);return
  }
  try{
   if(pending.action==='list')this.finish(pending,true,hostList(resultInput))
   else{
    if(!pending.envelope||!pending.payload)throw new Error('invalid remote response')
    const response=responseEnvelope(resultInput)
    if(response.requestId!==pending.envelope.requestId)throw new Error('invalid remote response')
    let body:unknown
    try{body=JSON.parse(response.body)}catch{throw new Error('invalid remote response')}
    if(pending.payload.op==='hello'){
     this.finish(pending,true,helloBody(body,response.receiver_id))
    }else{
     if(!pending.payload.receiver_id||response.receiver_id!==pending.payload.receiver_id)throw new Error('invalid remote response')
     this.finish(pending,true,body)
    }
   }
  }catch(error){
   const failure=error instanceof Error?error:new Error(String(error))
   this.finish(pending,false,failure)
   throw failure
  }
 }

 close():void{
  if(this.closed)return
  this.closed=true
  this.abort.abort()
  const entries=[...this.pending.values()]
  this.pending.clear()
  for(const pending of entries){
   clearTimeout(pending.timer)
   pending.reject(new Error('remote wire closed'))
  }
  const approvals=[...this.approvals.values()]
  this.approvals.clear()
  this.approvalQueues.clear()
  this.activeApprovals.clear()
  for(const approval of approvals){
   clearTimeout(approval.timer)
   approval.cleanupAbort?.()
   approval.cleanupAbort=undefined
   approval.reject(new Error('remote wire closed'))
  }
 }

 private assertOwner(binding:CoordinatorBinding){
  if(!binding||typeof binding.id!=='string'||!binding.id||typeof binding.pane!=='string'||!binding.pane||typeof binding.windowKey!=='string'||typeof binding.connection!=='string'||!binding.connection||!Number.isSafeInteger(binding.generation))throw new Error('invalid coordinator binding')
  const current=this.b.coordinators.assertOwner({pane:binding.pane,connection:binding.connection,generation:binding.generation})
  if(current.id!==binding.id||current.pane!==binding.pane||current.windowKey!==binding.windowKey||current.generation!==binding.generation||current.connection!==binding.connection||current.readOnly)throw new Error('stale coordinator attachment')
  return current
 }

 private async owned<T>(binding:CoordinatorBinding,run:()=>Promise<unknown>,map:(value:unknown)=>T):Promise<T>{
  this.assertOwner(binding)
  let value:unknown
  try{value=await run()}
  catch(error){
   this.assertOwner(binding)
   throw error
  }
  this.assertOwner(binding)
  return map(value)
 }

 private request(binding:CoordinatorBinding,action:Action,fields:RequestFields={}):Promise<unknown>{
  this.assertOwner(binding)
  if(this.closed)throw new Error('remote wire closed')
  const requestId=crypto.randomUUID()
  const event:WindowEvent={type:'remote_request',requestId,windowKey:binding.windowKey,pane:binding.pane,generation:binding.generation,coordinatorId:binding.id,action}
  let envelope:Envelope|undefined
  if(action==='send'){
   if(fields.host===undefined||fields.body===undefined||fields.payload===undefined)throw new Error('invalid remote payload')
   envelope={v:2,requestId,host:fields.host,body:fields.body}
   event.host=fields.host
   event.envelope=envelope
  }
  const {promise,resolve,reject}=Promise.withResolvers<unknown>()
  const pending:Pending={requestId,binding:{...binding},windowKey:binding.windowKey,action,envelope,payload:fields.payload,event,resolve,reject,dispatched:false}
  this.pending.set(requestId,pending)
  try{this.dispatch(pending)}
  catch(error){
   if(this.pending.get(requestId)===pending)this.pending.delete(requestId)
   throw error instanceof Error?error:new Error(String(error))
  }
  return promise
 }

 private dispatch(pending:Pending){
  if(this.pending.get(pending.requestId)!==pending)return
  pending.dispatched=true
  pending.timer=setTimeout(()=>{
   if(this.pending.get(pending.requestId)!==pending)return
   this.finish(pending,false,new Error('remote request timed out'))
  },requestTimeoutMs())
  let sent:boolean
  try{
   sent=this.b.sendWindowRemote(pending.windowKey,pending.event)
  }catch(error){
   pending.dispatched=false
   clearTimeout(pending.timer)
   pending.timer=undefined
   throw error instanceof Error?error:new Error(String(error))
  }
  if(sent)return
  const event:HeadlessEvent={requestId:pending.requestId,windowKey:pending.windowKey,action:pending.action}
  if(pending.action==='send'){
   event.host=pending.event.host
   event.envelope=pending.event.envelope
  }
  const valid=()=>{
   if(this.closed||this.pending.get(pending.requestId)!==pending)return false
   try{this.assertOwner(pending.binding);return true}catch{return false}
  }
  let request:Promise<unknown>|undefined
  try{request=this.b.headlessRemote(event,valid,this.abort.signal)}
  catch(error){
   pending.dispatched=false
   clearTimeout(pending.timer)
   pending.timer=undefined
   throw error instanceof Error?error:new Error(String(error))
  }
  if(!request){
   pending.dispatched=false
   clearTimeout(pending.timer)
   pending.timer=undefined
   throw new Error('coordinator window is not connected')
  }
  request.then(reply=>{
   if(this.pending.get(pending.requestId)!==pending)return
   if(!isObject(reply)||reply.requestId!==pending.requestId){
    this.finish(pending,false,new Error('malformed remote reply'))
    return
   }
   if(reply.windowKey!==pending.windowKey){
    this.finish(pending,false,new Error('remote reply window mismatch'))
    return
   }
   try{this.reply(reply)}
   catch(error){
    if(this.pending.get(pending.requestId)===pending)this.finish(pending,false,error instanceof Error?error:new Error(String(error)))
   }
  },error=>{
   if(this.pending.get(pending.requestId)!==pending)return
   try{this.assertOwner(pending.binding)}
   catch(stale){this.finish(pending,false,stale instanceof Error?stale:new Error(String(stale)));return}
   this.finish(pending,false,error instanceof Error?error:new Error(String(error)))
  })
 }

 private finish(pending:Pending,ok:boolean,value:unknown){
  if(this.pending.get(pending.requestId)!==pending)return
  clearTimeout(pending.timer)
  pending.timer=undefined
  this.pending.delete(pending.requestId)
  pending.dispatched=false
  if(ok)pending.resolve(value)
  else pending.reject(value instanceof Error?value:new Error(String(value)))
 }

 private removeApproval(approval:Approval){
  if(this.approvals.get(approval.requestId)!==approval)return false
  this.approvals.delete(approval.requestId)
  clearTimeout(approval.timer)
  approval.timer=undefined
  approval.cleanupAbort?.()
  approval.cleanupAbort=undefined
  const key=bindingKey(approval.binding)
  const queue=this.approvalQueues.get(key)
  if(queue){
   const index=queue.indexOf(approval)
   if(index>=0)queue.splice(index,1)
   if(!queue.length)this.approvalQueues.delete(key)
  }
  if(this.activeApprovals.get(key)===approval)this.activeApprovals.delete(key)
  return true
 }

 private settleApproval(approval:Approval,ok:boolean,value:Decision|Error){
  if(this.approvals.get(approval.requestId)!==approval)return false
  const key=bindingKey(approval.binding)
  const wasActive=this.activeApprovals.get(key)===approval
  this.removeApproval(approval)
  if(ok)approval.resolve(value as Decision)
  else approval.reject(value instanceof Error?value:new Error(String(value)))
  if(wasActive)this.pumpApprovals(key)
  return true
 }

 private failStaleForPane(pane:string,keepKey:string){
  let changed=false
  for(const [key,queue] of [...this.approvalQueues]){
   if(key===keepKey)continue
   const sample=queue[0]
   if(!sample||sample.binding.pane!==pane)continue
   let failure:Error|undefined
   try{this.assertOwner(sample.binding)}
   catch(error){failure=error instanceof Error?error:new Error(String(error))}
   if(!failure)continue
   for(const approval of [...queue]){
    if(!this.removeApproval(approval))continue
    approval.reject(failure)
    changed=true
   }
  }
  return changed
 }

 private pumpApprovals(key:string){
  if(this.closed)return false
  if(this.activeApprovals.has(key))return false
  let queue=this.approvalQueues.get(key)
  if(!queue||!queue.length){this.approvalQueues.delete(key);return false}
  let changed=false
  while(queue.length){
   const next=queue[0]
   if(this.approvals.get(next.requestId)!==next){queue.shift();changed=true;continue}
   if(Date.now()>=next.expiresAt){
    if(this.removeApproval(next)){
     next.reject(new Error('remote approval timed out'))
     changed=true
    }
    continue
   }
   try{this.assertOwner(next.binding)}
   catch(error){
    if(this.removeApproval(next)){
     next.reject(error instanceof Error?error:new Error(String(error)))
     changed=true
    }
    continue
   }
   if(!this.b.hasRemoteApprovalTray(next.binding)){
    if(this.removeApproval(next)){
     next.reject(new Error('remote approval unavailable'))
     changed=true
    }
    continue
   }
   this.activeApprovals.set(key,next)
   changed=true
   break
  }
  return changed
 }

 private emitApproval(binding:CoordinatorBinding){
  if(!this.closed)this.b.emitTray(binding.pane)
 }
}
