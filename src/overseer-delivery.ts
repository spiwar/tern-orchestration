import type {Broker} from './broker'
import type {OverseerMessageProvenance} from './db'
import type {Decision} from './overseer-types'
import type {CoordinatorBinding} from './types'

const inflight=new WeakMap<Broker,Map<string,Promise<string>>>()
const overseerPrefix='[Overseer] '
type Target=Pick<Decision,'id'|'coordinatorId'|'generation'|'workerId'|'dispatchId'>

function activeBinding(b:Broker,binding:CoordinatorBinding){
 if(binding.readOnly)return
 const current=b.coordinators.current(binding.pane)
 if(!current||current.readOnly)return
 if(current.id!==binding.id||current.connection!==binding.connection||current.generation!==binding.generation||current.windowKey!==binding.windowKey)return
 return current
}

export function isOverseerWake(wake:{id?:string}):boolean{
 return typeof wake?.id==='string'&&wake.id.startsWith('overseer:')
}

export function isAutomaticOverseerWake(b:Broker,binding:CoordinatorBinding,wake:{id:string}):boolean{
 if(!isOverseerWake(wake)||wake.id.startsWith('overseer:chat:'))return false
 const status=b.overseer.status(binding)
 if(!status.enabled||status.mode!=='steer')return false
 return !!b.store.db.query<{id:string},[string,string,number]>(`SELECT id FROM overseer_decisions
  WHERE id=? AND coordinatorId=? AND generation=? AND workerId IS NULL AND archived=0 AND action IN ('sending','queued')`)
  .get(wake.id.slice('overseer:'.length),binding.id,binding.generation)
}

export function cancelOverseerWakes(b:Broker,coordinatorId:string,decisionIds?:readonly string[]):number{
 return b.sessions.cancelOverseerWakes(coordinatorId,decisionIds)
}

export function cancelOverseerDeliveries(b:Broker,coordinatorId:string,decisionIds?:readonly string[]):number{
 return b.cancelOverseerDeliveries(coordinatorId,decisionIds)
}

export function isCurrent(b:Broker,binding:CoordinatorBinding,d:Target):boolean{
 if(!b||!binding||!d||b.closed)return false
 if(d.coordinatorId!==binding.id||d.generation!==binding.generation)return false
 const current=activeBinding(b,binding)
 if(!current)return false
 if(d.workerId){
  const worker=b.store.worker(d.workerId)
  if(!worker||worker.dismissed||worker.coordinatorId!==current.id)return false
  if(typeof d.dispatchId!=='string'||!d.dispatchId)return false
  const dispatch=b.store.dispatch(d.dispatchId)
  if(!dispatch||dispatch.workerId!==d.workerId)return false
  if(b.store.latestDispatchFor(d.workerId)?.id!==d.dispatchId)return false
 }else if(d.dispatchId){
  const dispatch=b.store.dispatch(d.dispatchId)
  if(!dispatch)return false
  const worker=b.store.worker(dispatch.workerId)
  if(!worker||worker.dismissed||worker.coordinatorId!==current.id)return false
  if(b.store.latestDispatchFor(worker.id)?.id!==d.dispatchId)return false
 }
 return true
}

async function deliverOnce(b:Broker,binding:CoordinatorBinding,d:Target,message:string,interrupt:boolean,epoch:string|undefined):Promise<string>{
 if(d.workerId){
  if(interrupt&&b.store.activeDispatchFor(d.workerId)?.id!==d.dispatchId)return 'unavailable'
  let policyEpoch=epoch
  if(policyEpoch===undefined){
   try{policyEpoch=b.store.db.query<{epoch:string},[string]>('SELECT epoch FROM overseer_policies WHERE coordinatorId=?').get(d.coordinatorId)?.epoch??''}catch{policyEpoch=''}
  }
  const provenance:OverseerMessageProvenance={
   decisionId:d.id,coordinatorId:d.coordinatorId,generation:d.generation,epoch:policyEpoch,
   dispatchId:d.dispatchId!,brokerEpoch:b.epoch,
  }
  let receipt:unknown
  try{receipt=await b.sendToWorker(d.workerId,message,interrupt?'interrupt':'steer',binding,undefined,provenance)}
  catch{return 'unavailable'}
  if(!receipt||typeof receipt!=='object'||'error' in receipt||!('delivery' in receipt)||typeof receipt.delivery!=='string')return 'unavailable'
  const delivery=receipt.delivery
  if((delivery==='started'||delivery==='interrupted')&&!d.id.startsWith('chat:')&&!b.closed&&'dispatch_id' in receipt&&typeof receipt.dispatch_id==='string'){
   b.store.db.run(`UPDATE overseer_decisions SET dispatchId=?1
    WHERE id=?2 AND workerId=?3 AND dispatchId=?4 AND action IN ('sending','interrupting')
    AND EXISTS (SELECT 1 FROM dispatches WHERE id=?1 AND workerId=?3 AND followUpOf=?4)`,
    [receipt.dispatch_id,d.id,d.workerId,d.dispatchId!])
  }
  return delivery==='interrupted'?'interrupted':
   delivery==='queued'||delivery==='waiting_for_tool'?'queued':
   delivery==='started'||delivery==='steered'||delivery==='adapter_started'?'injected':'unavailable'
 }
 if(interrupt)return 'unavailable'
 const wakeId=`overseer:${d.id}`
 const existing=b.store.db.query<{status:string},[string]>('SELECT status FROM wakes WHERE id=?').get(wakeId)
 if(existing)return existing.status==='pending'?'queued':existing.status==='delivered'?'injected':'unavailable'
 const wake=b.store.wake({id:wakeId,coordinatorId:binding.id,windowKey:binding.windowKey,pane:binding.pane,kind:'wake_coordinator',text:message,...(d.dispatchId?{dispatchId:d.dispatchId}:{})})
 b.routeWake(wake,'owner')
 return 'queued'
}

function instruction(text:string){
 const body=typeof text==='string'?text.trim():''
 return !body||body.startsWith('[Overseer]')?body:overseerPrefix+body
}

export async function relay(b:Broker,binding:CoordinatorBinding,text:string,workerId?:string,dispatchId?:string):Promise<string>{
 const message=instruction(text)
 if(!message||(workerId===undefined?dispatchId!==undefined:!workerId||!dispatchId))return 'unavailable'
 const target:Target={id:`chat:${crypto.randomUUID()}`,coordinatorId:binding.id,generation:binding.generation,workerId,dispatchId}
 if(!isCurrent(b,binding,target))return 'unavailable'
 let policy
 try{policy=b.overseer.chatContext(binding.id).policy}catch{return 'unavailable'}
 if(policy.paused)return 'unavailable'
 const {config}=policy
 if(config.scope==='session'&&workerId||config.scope==='worker'&&(!workerId||config.workerId!==workerId))return 'unavailable'
 return deliverOnce(b,binding,target,message,false,policy.epoch)
}

export async function deliver(b:Broker,binding:CoordinatorBinding,d:Decision,text:string,interrupt:boolean,epoch?:string):Promise<string>{
 if(!isCurrent(b,binding,d))return 'unavailable'
 const message=instruction(text)
 if(!message)return 'unavailable'
 const map=inflight.get(b)
 const pending=map?.get(d.id)
 if(pending)return pending
 const operation=deliverOnce(b,binding,d,message,interrupt,epoch)
 const active=map??new Map<string,Promise<string>>()
 if(!map)inflight.set(b,active)
 active.set(d.id,operation)
 try{return await operation}
 finally{
  if(active.get(d.id)===operation)active.delete(d.id)
  if(!active.size)inflight.delete(b)
 }
}
