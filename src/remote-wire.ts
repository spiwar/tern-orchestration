import type {Broker} from './broker'
import {validHost,type Decision,type Hello,type Host,type Payload} from './remote-policy'
import type {CoordinatorBinding} from './types'

type Action='list'|'approve'|'send'
type RemoteError=Error&{remote?:true}
type Envelope={v:2;requestId:string;host:string;body:string}
type ResponseEnvelope={v:2;requestId:string;receiver_id:string;body:string}
type WindowEvent={type:'remote_request';requestId:string;windowKey:string;pane:string;generation:number;coordinatorId:string;action:Action;host?:string;projectRoot?:string;provider?:string;detail?:string;onceOnly?:boolean;envelope?:Envelope}
type Pending={
 requestId:string
 binding:CoordinatorBinding
 windowKey:string
 action:Action
 envelope?:Envelope
 payload?:Payload
 onceOnly?:boolean
 event:WindowEvent
 resolve:(value:unknown)=>void
 reject:(error:Error)=>void
 timer?:ReturnType<typeof setTimeout>
 dispatched:boolean
}
type RequestFields={host?:string;projectRoot?:string;provider?:string;detail?:string;onceOnly?:boolean;body?:string;payload?:Payload}

const defaultTimeoutMs=310_000
const decisionValues:Record<string,true>={deny:true,once:true,session:true,project:true}
const controlPattern=/[\x00-\x1f\x7f]/
const idPattern=/^[0-9a-f]{32}$/

function requestTimeoutMs(){
 const raw=Number(process.env.TERN_ORCH_REMOTE_TIMEOUT_MS)
 return Number.isFinite(raw)&&raw>0?raw:defaultTimeoutMs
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
 const {version,receiver_id,enabled,workspace,info}=value
 if(version!==2||receiver_id!==receiverId||typeof enabled!=='boolean')throw new Error('invalid remote response')
 if(workspace!==undefined&&!isName(workspace))throw new Error('invalid remote response')
 if(enabled){
  if(workspace===undefined)throw new Error('invalid remote response')
 }else if(workspace!==undefined||info!==undefined)throw new Error('invalid remote response')
 const hello:Hello={version:2,receiver_id:receiverId,enabled}
 if(workspace!==undefined)hello.workspace=workspace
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
 private readonly approvalQueues=new Map<string,Pending[]>()
 private readonly activeApprovals=new Map<string,Pending>()
 private readonly pumping=new Set<string>()
 private closed=false

 constructor(private b:Broker){}

 async list(binding:CoordinatorBinding):Promise<Host[]>{
  return this.owned(binding,()=>this.request(binding,'list'),value=>hostList(value))
 }

 async approve(binding:CoordinatorBinding,detail:string,host:string,projectRoot:string,onceOnly=false):Promise<Decision>{
  if(typeof detail!=='string'||!detail)throw new Error('invalid approval detail')
  const target=targetHost(host)
  if(!isName(projectRoot))throw new Error('invalid approval project root')
  if(typeof onceOnly!=='boolean')throw new Error('invalid approval scope')
  return this.owned(binding,()=>this.request(binding,'approve',{host:target,projectRoot,detail,onceOnly,provider:binding.provider}),value=>{
   if(typeof value!=='string'||!decisionValues[value])throw new Error('malformed remote approval')
   return value as Decision
  })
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
   this.settle(pending,false,error instanceof Error?error:new Error(String(error)))
   throw error
  }
  if(errorInput!==undefined){
   const error:RemoteError=new Error(errorInput)
   if(input.remote===true)error.remote=true
   this.settle(pending,false,error);return
  }
  try{
   if(pending.action==='list')this.settle(pending,true,hostList(resultInput))
   else if(pending.action==='approve'){
    if(typeof resultInput!=='string'||!decisionValues[resultInput])throw new Error('malformed remote approval')
    if(pending.onceOnly&&resultInput!=='once'&&resultInput!=='deny')throw new Error('malformed remote approval')
    this.settle(pending,true,resultInput)
   }else{
    if(!pending.envelope||!pending.payload)throw new Error('invalid remote response')
    const response=responseEnvelope(resultInput)
    if(response.requestId!==pending.envelope.requestId)throw new Error('invalid remote response')
    let body:unknown
    try{body=JSON.parse(response.body)}catch{throw new Error('invalid remote response')}
    if(pending.payload.op==='hello'){
     this.settle(pending,true,helloBody(body,response.receiver_id))
    }else{
     if(!pending.payload.receiver_id||response.receiver_id!==pending.payload.receiver_id)throw new Error('invalid remote response')
     this.settle(pending,true,body)
    }
   }
  }catch(error){
   const failure=error instanceof Error?error:new Error(String(error))
   this.settle(pending,false,failure)
   throw failure
  }
 }

 close():void{
  if(this.closed)return
  this.closed=true
  const entries=[...this.pending.values()]
  this.pending.clear()
  this.approvalQueues.clear()
  this.activeApprovals.clear()
  this.pumping.clear()
  for(const pending of entries){
   clearTimeout(pending.timer)
   pending.reject(new Error('remote wire closed'))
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
  }else if(action==='approve'){
   if(fields.host===undefined||fields.projectRoot===undefined||fields.detail===undefined||fields.onceOnly===undefined)throw new Error('invalid approval detail')
   event.host=fields.host
   event.projectRoot=fields.projectRoot
   event.detail=fields.detail
   event.onceOnly=fields.onceOnly
   if(fields.provider!==undefined)event.provider=fields.provider
  }
  const {promise,resolve,reject}=Promise.withResolvers<unknown>()
  const pending:Pending={requestId,binding:{...binding},windowKey:binding.windowKey,action,envelope,payload:fields.payload,onceOnly:fields.onceOnly,event,resolve,reject,dispatched:false}
  this.pending.set(requestId,pending)
  if(action==='approve'){
   let queue=this.approvalQueues.get(binding.windowKey)
   if(!queue){queue=[];this.approvalQueues.set(binding.windowKey,queue)}
   queue.push(pending)
   this.pumpApprovals(binding.windowKey)
  }else{
   try{this.dispatch(pending)}
   catch(error){
    if(this.pending.get(requestId)===pending)this.pending.delete(requestId)
    throw error instanceof Error?error:new Error(String(error))
   }
  }
  return promise
 }

 private dispatch(pending:Pending){
  if(this.pending.get(pending.requestId)!==pending)return
  pending.dispatched=true
  pending.timer=setTimeout(()=>{
   if(this.pending.get(pending.requestId)!==pending)return
   this.settle(pending,false,new Error('remote request timed out'))
  },requestTimeoutMs())
  try{
   if(!this.b.sendWindowRemote(pending.windowKey,pending.event))throw new Error('coordinator window is not connected')
  }catch(error){
   pending.dispatched=false
   clearTimeout(pending.timer)
   pending.timer=undefined
   throw error instanceof Error?error:new Error(String(error))
  }
 }

 private finish(pending:Pending,ok:boolean,value:unknown){
  if(this.pending.get(pending.requestId)!==pending)return
  clearTimeout(pending.timer)
  pending.timer=undefined
  this.pending.delete(pending.requestId)
  pending.dispatched=false
  if(pending.action==='approve'){
   const queue=this.approvalQueues.get(pending.windowKey)
   if(queue){
    const index=queue.indexOf(pending)
    if(index>=0)queue.splice(index,1)
    if(!queue.length)this.approvalQueues.delete(pending.windowKey)
   }
   if(this.activeApprovals.get(pending.windowKey)===pending)this.activeApprovals.delete(pending.windowKey)
  }
  if(ok)pending.resolve(value)
  else pending.reject(value instanceof Error?value:new Error(String(value)))
 }

 private settle(pending:Pending,ok:boolean,value:unknown){
  const wasPending=this.pending.get(pending.requestId)===pending
  this.finish(pending,ok,value)
  if(wasPending&&pending.action==='approve')this.pumpApprovals(pending.windowKey)
 }

 private pumpApprovals(windowKey:string){
  if(this.closed||this.pumping.has(windowKey))return
  this.pumping.add(windowKey)
  try{
   while(true){
    if(this.closed)return
    const queue=this.approvalQueues.get(windowKey)
    if(!queue||queue.length===0){this.approvalQueues.delete(windowKey);return}
    const active=this.activeApprovals.get(windowKey)
    if(active){
     if(this.pending.get(active.requestId)!==active){this.activeApprovals.delete(windowKey);continue}
     try{this.assertOwner(active.binding)}
     catch(error){this.finish(active,false,error);continue}
     return
    }
    const pending=queue[0]
    if(this.pending.get(pending.requestId)!==pending){queue.shift();continue}
    try{this.assertOwner(pending.binding)}
    catch(error){this.finish(pending,false,error);continue}
    this.activeApprovals.set(windowKey,pending)
    try{this.dispatch(pending)}
    catch(error){
     this.activeApprovals.delete(windowKey)
     this.finish(pending,false,error)
     continue
    }
    return
   }
  }finally{this.pumping.delete(windowKey)}
 }
}
