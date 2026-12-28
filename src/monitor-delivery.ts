import type {Broker} from './broker'
import type {MonitorMessageProvenance} from './db'
import type {Decision} from './monitor-types'
import type {CoordinatorBinding} from './types'

const inflight=new WeakMap<Broker,Map<string,Promise<string>>>()
const monitorPrefix='[Monitor] '

function activeBinding(b:Broker,binding:CoordinatorBinding){
 if(binding.readOnly)return
 const current=b.coordinators.current(binding.pane)
 if(!current||current.readOnly)return
 if(current.id!==binding.id||current.connection!==binding.connection||current.generation!==binding.generation||current.windowKey!==binding.windowKey)return
 return current
}

export function isMonitorWake(wake:{id?:string}):boolean{
 return typeof wake?.id==='string'&&wake.id.startsWith('monitor:')
}

export function cancelMonitorWakes(b:Broker,coordinatorId:string,decisionIds?:readonly string[]):number{
 return b.sessions.cancelMonitorWakes(coordinatorId,decisionIds)
}

export function cancelMonitorDeliveries(b:Broker,coordinatorId:string,decisionIds?:readonly string[]):number{
 return b.cancelMonitorDeliveries(coordinatorId,decisionIds)
}

export function isCurrent(b:Broker,binding:CoordinatorBinding,d:Decision):boolean{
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

async function deliverOnce(b:Broker,binding:CoordinatorBinding,current:CoordinatorBinding,d:Decision,message:string,interrupt:boolean,epoch:string|undefined):Promise<string>{
 if(d.workerId){
  if(interrupt&&b.store.activeDispatchFor(d.workerId)?.id!==d.dispatchId)return 'unavailable'
  let policyEpoch=epoch
  if(policyEpoch===undefined){
   try{policyEpoch=b.store.db.query<{epoch:string},[string]>('SELECT epoch FROM monitor_policies WHERE coordinatorId=?').get(d.coordinatorId)?.epoch??''}catch{policyEpoch=''}
  }
  const provenance:MonitorMessageProvenance={
   decisionId:d.id,coordinatorId:d.coordinatorId,generation:d.generation,epoch:policyEpoch,
   dispatchId:d.dispatchId!,brokerEpoch:b.epoch,
  }
  let receipt:unknown
  try{receipt=await b.sendToWorker(d.workerId,message,interrupt?'interrupt':'steer',binding,undefined,provenance)}
  catch{return 'unavailable'}
  if(!receipt||typeof receipt!=='object'||'error' in receipt||!('delivery' in receipt)||typeof receipt.delivery!=='string')return 'unavailable'
  const delivery=receipt.delivery
  return delivery==='interrupted'?'interrupted':
   delivery==='queued'||delivery==='waiting_for_tool'?'queued':
   delivery==='started'||delivery==='steered'||delivery==='adapter_started'?'injected':'unavailable'
 }
 if(interrupt)return 'unavailable'
 const wakeId=`monitor:${d.id}`
 const existing=b.store.db.query<{status:string},[string]>('SELECT status FROM wakes WHERE id=?').get(wakeId)
 if(existing)return existing.status==='pending'?'queued':existing.status==='delivered'?'injected':'unavailable'
 const wake=b.store.wake({id:wakeId,coordinatorId:current.id,windowKey:current.windowKey,pane:current.pane,kind:'wake_coordinator',text:message,...(d.dispatchId?{dispatchId:d.dispatchId}:{})})
 b.routeWake(wake,'owner')
 return 'queued'
}

export async function deliver(b:Broker,binding:CoordinatorBinding,d:Decision,text:string,interrupt:boolean,epoch?:string):Promise<string>{
 if(!isCurrent(b,binding,d))return 'unavailable'
 const current=b.coordinators.current(binding.pane)
 if(!current)return 'unavailable'
 if(interrupt&&d.workerId&&b.store.activeDispatchFor(d.workerId)?.id!==d.dispatchId)return 'unavailable'
 const body=typeof text==='string'?text.trim():''
 if(!body)return 'unavailable'
 const message=body.startsWith('[Monitor]')?body:monitorPrefix+body
 const map=inflight.get(b)
 const pending=map?.get(d.id)
 if(pending)return pending
 const operation=deliverOnce(b,binding,current,d,message,interrupt,epoch)
 const active=map??new Map<string,Promise<string>>()
 if(!map)inflight.set(b,active)
 active.set(d.id,operation)
 try{return await operation}
 finally{
  if(active.get(d.id)===operation)active.delete(d.id)
  if(!active.size)inflight.delete(b)
 }
}
