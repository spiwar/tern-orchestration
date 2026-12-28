import type {Broker} from './broker'
import {RemoteAuth,type Host,type Payload} from './remote-policy'
import type {CoordinatorBinding} from './types'

type Action='list'|'approve'|'send'
type RemoteError=Error&{remote?:true}
type WindowEvent={type:'remote_request';requestId:string;windowKey:string;pane:string;generation:number;coordinatorId:string;action:Action;host?:string;detail?:string;envelope?:unknown}
type Pending={
 requestId:string
 binding:CoordinatorBinding
 windowKey:string
 action:Action
 envelope?:unknown
 event:WindowEvent
 resolve:(value:unknown)=>void
 reject:(error:Error)=>void
 timer?:ReturnType<typeof setTimeout>
 dispatched:boolean
}

const defaultTimeoutMs=310_000

function requestTimeoutMs(){
 const raw=Number(process.env.TERN_ORCH_REMOTE_TIMEOUT_MS)
 return Number.isFinite(raw)&&raw>0?raw:defaultTimeoutMs
}

function isObject(value:unknown):value is Record<string,unknown>{
 return !!value&&typeof value==='object'&&!Array.isArray(value)
}

function hostView(value:unknown):Host{
 if(!isObject(value))throw new Error('malformed remote host')
 const {id,name,state,kind,rtt_ms,compatible,error,info}=value
 if(typeof id!=='number'||!Number.isInteger(id))throw new Error('malformed remote host')
 if(typeof name!=='string'||!name||name.trim()!==name)throw new Error('malformed remote host')
 if(typeof state!=='string'||!state||state.trim()!==state)throw new Error('malformed remote host')
 if(typeof kind!=='string'||!kind||kind.trim()!==kind)throw new Error('malformed remote host')
 if(rtt_ms!==undefined&&(typeof rtt_ms!=='number'||!Number.isFinite(rtt_ms)))throw new Error('malformed remote host')
 if(compatible!==undefined&&typeof compatible!=='boolean')throw new Error('malformed remote host')
 if(error!==undefined&&typeof error!=='string')throw new Error('malformed remote host')
 const host:Host={id,name,state,kind}
 if(rtt_ms!==undefined)host.rtt_ms=rtt_ms
 if(compatible!==undefined)host.compatible=compatible
 if(error!==undefined)host.error=error
 if(info!==undefined)host.info=info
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

export class RemoteWire{
 private readonly auth:RemoteAuth
 private readonly pending=new Map<string,Pending>()
 private readonly approvalQueues=new Map<string,Pending[]>()
 private readonly activeApprovals=new Map<string,Pending>()
 private closed=false

 constructor(private b:Broker){
  this.auth=new RemoteAuth(b.opts.dataDir,b.store.db)
 }

 async list(binding:CoordinatorBinding):Promise<Host[]>{
  return this.owned(binding,()=>this.request(binding,'list'),value=>hostList(value))
 }

 async approve(binding:CoordinatorBinding,detail:string):Promise<boolean>{
  if(typeof detail!=='string'||!detail)throw new Error('invalid approval detail')
  return this.owned(binding,()=>this.request(binding,'approve',{detail}),value=>{
   if(typeof value!=='boolean')throw new Error('malformed remote approval')
   return value
  })
 }

 async call(binding:CoordinatorBinding,host:string,payload:Payload):Promise<unknown>{
  if(typeof host!=='string'||!host||host.trim()!==host)throw new Error('invalid remote host')
  if(!isObject(payload)||typeof payload.owner!=='string'||typeof payload.op!=='string'||!payload.op||typeof payload.approved!=='boolean'||payload.args===undefined)throw new Error('invalid remote payload')
  if(payload.owner!==binding.id)throw new Error('remote payload owner mismatch')
  this.assertOwner(binding)
  const canonical:Payload={owner:payload.owner,op:payload.op,args:payload.args,approved:payload.approved}
  const envelope=this.auth.seal(host,canonical)
  return this.owned(binding,()=>this.request(binding,'send',{host,envelope}),value=>value)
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
    if(typeof resultInput!=='boolean')throw new Error('malformed remote approval')
    this.settle(pending,true,resultInput)
   }else{
    let value:unknown
    try{value=this.auth.verify(pending.envelope,resultInput)}
    catch{throw new Error('invalid remote response')}
    this.settle(pending,true,value)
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
  for(const pending of entries){
   if(pending.timer!==undefined)clearTimeout(pending.timer)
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

 private request(binding:CoordinatorBinding,action:Action,fields:{host?:string;detail?:string;envelope?:unknown}={}):Promise<unknown>{
  this.assertOwner(binding)
  if(this.closed)throw new Error('remote wire closed')
  const requestId=crypto.randomUUID()
  const event:WindowEvent={type:'remote_request',requestId,windowKey:binding.windowKey,pane:binding.pane,generation:binding.generation,coordinatorId:binding.id,action}
  if(fields.host!==undefined)event.host=fields.host
  if(fields.detail!==undefined)event.detail=fields.detail
  if(fields.envelope!==undefined)event.envelope=fields.envelope
  const {promise,resolve,reject}=Promise.withResolvers<unknown>()
  const pending:Pending={requestId,binding:{...binding},windowKey:binding.windowKey,action,envelope:fields.envelope,event,resolve,reject,dispatched:false}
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
   if(pending.timer!==undefined){clearTimeout(pending.timer);pending.timer=undefined}
   throw error instanceof Error?error:new Error(String(error))
  }
 }

 private pumpApprovals(windowKey:string){
  if(this.closed)return
  const queue=this.approvalQueues.get(windowKey)
  if(!queue)return
  while(queue.length>0){
   if(this.activeApprovals.has(windowKey))return
   const pending=queue[0]
   if(this.pending.get(pending.requestId)!==pending){queue.shift();continue}
   try{this.assertOwner(pending.binding)}
   catch(error){
    queue.shift()
    this.settle(pending,false,error instanceof Error?error:new Error(String(error)))
    continue
   }
   this.activeApprovals.set(windowKey,pending)
   try{this.dispatch(pending)}
   catch(error){
    this.activeApprovals.delete(windowKey)
    queue.shift()
    this.settle(pending,false,error instanceof Error?error:new Error(String(error)))
    continue
   }
   return
  }
  this.approvalQueues.delete(windowKey)
 }

 private settle(pending:Pending,ok:boolean,value:unknown){
  if(this.pending.get(pending.requestId)!==pending)return
  if(pending.timer!==undefined){clearTimeout(pending.timer);pending.timer=undefined}
  this.pending.delete(pending.requestId)
  pending.dispatched=false
  if(pending.action==='approve'){
   const queue=this.approvalQueues.get(pending.windowKey)
   if(queue){const index=queue.indexOf(pending);if(index>=0)queue.splice(index,1)}
   if(this.activeApprovals.get(pending.windowKey)===pending)this.activeApprovals.delete(pending.windowKey)
  }
  if(ok)pending.resolve(value)
  else pending.reject(value instanceof Error?value:new Error(String(value)))
  if(pending.action==='approve')this.pumpApprovals(pending.windowKey)
 }
}
