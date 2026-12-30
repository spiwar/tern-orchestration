import type {Broker} from './broker'
import type {CoordinatorBinding} from './types'

export async function sendWorkerBatch(b:Broker,binding:CoordinatorBinding,input:unknown){
 const owner=b.coordinators.assertOwner(binding)
 if(owner.id!==binding.id||owner.windowKey!==binding.windowKey)throw new Error('stale coordinator attachment')
 if(!input||typeof input!=='object'||Array.isArray(input))throw new Error('expected a JSON object')
 if('worker_id'in input)throw new Error('use either worker_id or worker_ids')
 if('images'in input)throw new Error('batch follow-ups accept text only')
 const {worker_ids,task,mode='queue'}=input as Record<string,unknown>
 if(!Array.isArray(worker_ids)||!worker_ids.length)throw new Error('worker_ids must be a nonempty array')
 if(typeof task!=='string'||!task.trim())throw new Error('a nonempty task is required')
 if(mode!=='queue'&&mode!=='steer'&&mode!=='steer_after_tool'&&mode!=='interrupt')throw new Error('invalid follow-up mode')
 const targets=new Set<string>()
 for(const id of worker_ids){
  if(typeof id!=='string'||!id.trim())throw new Error('expected a worker ID')
  if(targets.has(id))continue
  const worker=b.store.worker(id)
  if(!worker)throw Object.assign(new Error('unknown worker'),{status:404})
  if(worker.coordinatorId!==owner.id)throw new Error('worker does not belong to this coordinator')
  targets.add(id)
 }
 const results=await Promise.all(Array.from(targets,async worker_id=>{
  try{
   const receipt=await b.sendToWorker(worker_id,task,mode,owner)
   if('error'in receipt)return{worker_id,error:receipt.error}
   return{worker_id,delivery:receipt.delivery,
    ...('message_id'in receipt&&{message_id:receipt.message_id}),
    ...('dispatch_id'in receipt&&{dispatch_id:receipt.dispatch_id}),
    ...('steer_fallback'in receipt&&{steer_fallback:receipt.steer_fallback})}
  }catch(error){return{worker_id,error:error instanceof Error?error.message:String(error)}}
 }))
 return{results}
}
