import {expect,test} from 'bun:test'
import {OverseerStore} from '../src/overseer-store'
import {acpConfig,attach,configure,history,overseerFixtures,spawnWorker,tick} from './helpers/overseer-fixtures'

const {setup,reviewer}=overseerFixtures()

const targeted=(worker:{workerId:string;dispatchId:string},rule:string,message:string,evidence:string)=>({
 rule,message,evidence,workerId:worker.workerId,dispatchId:worker.dispatchId,
})

test('scopes decision deduplication to worker, dispatch, and generation',async()=>{
 const {broker,dir}=await setup()
 const binding=attach(broker,'pane','win','sess',dir)
 const first=await spawnWorker(broker,binding,dir,'first')
 const second=await spawnWorker(broker,binding,dir,'second')
 const fake=reviewer(broker)
 await configure(broker,binding,acpConfig({scope:'fleet',mode:'observe',cadence:'manual'}))
 broker.overseer.event(binding,{kind:'completion',text:'Tests passed',status:'done',workerId:first.workerId,dispatchId:first.dispatchId,at:1})
 broker.overseer.event(binding,{kind:'completion',text:'Tests passed',status:'done',workerId:second.workerId,dispatchId:second.dispatchId,at:2})
 fake.findings([
  targeted(first,'drift','Tests passed without verification','completion'),
  targeted(second,'drift','Tests passed without verification','completion'),
 ])
 await broker.overseer.action({action:'review',coordinatorId:binding.id,generation:binding.generation})
 const decisions=history(broker,binding.id)
 expect(decisions).toHaveLength(2)
 expect(decisions.map(row=>row.workerId).sort()).toEqual([first.workerId,second.workerId].sort())
 expect(decisions.map(row=>row.dispatchId).sort()).toEqual([first.dispatchId,second.dispatchId].sort())
 expect(decisions.every(row=>row.generation===binding.generation)).toBe(true)
})

test('rejects stale dispatch decisions when a newer dispatch exists',async()=>{
 const {broker,dir}=await setup()
 const binding=attach(broker,'pane','win','sess',dir)
 const {workerId,dispatchId}=await spawnWorker(broker,binding,dir)
 await tick()
 const fake=reviewer(broker)
 await configure(broker,binding,acpConfig({scope:'fleet',mode:'advise',cadence:'manual'}))
 broker.overseer.event(binding,{kind:'tool',tool:'bash',text:'delete tests: tests/a.test.ts',status:'ok',workerId,dispatchId,at:1})
 fake.findings([targeted({workerId,dispatchId},'drift','worker drifted','assignment: work')])
 await broker.overseer.action({action:'review',coordinatorId:binding.id,generation:binding.generation})
 const decision=history(broker,binding.id)[0]
 expect(decision.action).toBe('pending')
 expect(decision.workerId).toBe(workerId)
 expect(decision.dispatchId).toBe(dispatchId)
 broker.store.finishDispatch(dispatchId,'done')
 const followUp=broker.store.createDispatch({workerId,task:'follow-up',followUpOf:dispatchId})
 expect(followUp.id).not.toBe(dispatchId)
 expect(broker.store.latestDispatchFor(workerId)?.id).toBe(followUp.id)
 const snapshot=await broker.overseer.action({action:'send',coordinatorId:binding.id,generation:binding.generation,id:decision.id,text:'Proceed'})
 expect(snapshot.delivery).toBe('unavailable')
 expect(new OverseerStore(broker.store.db).decision(decision.id)?.action).toBe('unavailable')
 expect(broker.store.queuedWorkerMessages(workerId,false)).toEqual([])
 expect(broker.store.pendingWakesForCoordinator(binding.id)).not.toContainEqual(expect.objectContaining({id:`overseer:${decision.id}`}))
})
