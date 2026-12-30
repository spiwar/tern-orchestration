import {expect,test} from 'bun:test'
import type {Broker} from '../src/broker'
import {acpConfig,attach,configure,overseerFixtures,until} from './helpers/overseer-fixtures'

const {setup,reviewer}=overseerFixtures()
async function setupBudget(){
 const {broker,dir}=await setup()
 const binding=attach(broker,'pane','win','sess',dir)
 return {broker,binding,fake:reviewer(broker)}
}

function policyUsage(broker:Broker,coordinatorId:string){
 const row=broker.store.db.query<{usage:string},[string]>('SELECT usage FROM overseer_policies WHERE coordinatorId=?').get(coordinatorId)
 return row?JSON.parse(row.usage) as {calls:number;tokens:number;cost:number|null;latencyMs:number;tokensUnknown?:boolean;costUnknown?:boolean}:undefined
}

test('serializes concurrent manual reviews and rechecks call budget after acquiring',async()=>{
 const {broker,binding,fake}=await setupBudget()
 fake.hold(true)
 await configure(broker,binding,acpConfig({mode:'observe',maxCalls:2}))
 const review=()=>broker.overseer.action({action:'review',coordinatorId:binding.id,generation:binding.generation})
 const first=review()
 await until(()=>fake.calls()===1?true:undefined)
 expect(broker.overseer.snapshot(binding).usage).toMatchObject({calls:1,tokensUnknown:true,costUnknown:true})
 const second=review()
 const third=review()
 const thirdError=third.then(()=>undefined,error=>error)
 fake.release()
 await until(()=>fake.calls()===2?true:undefined)
 expect(policyUsage(broker,binding.id)?.calls).toBe(2)
 fake.release()
 const [firstResult,secondResult,error]=await Promise.all([first,second,thirdError])
 expect(firstResult.state).toBe('active')
 expect(secondResult.state).toBe('error')
 expect(secondResult.error).toContain('budget')
 expect(error).toBeInstanceOf(Error)
 expect((error as Error).message).toContain('budget')
 expect(fake.calls()).toBe(2)
 expect(policyUsage(broker,binding.id)).toMatchObject({calls:2,tokens:240})
})

test('preflight failures leave the last call available for a successful retry',async()=>{
 const {broker,binding,fake}=await setupBudget()
 await configure(broker,binding,acpConfig({mode:'observe',maxCalls:1}))
 const review=()=>broker.overseer.action({action:'review',coordinatorId:binding.id,generation:binding.generation})
 fake.preflightFailure(true)
 const failed=await review()
 expect(failed.state).toBe('error')
 expect(failed.error).toContain('reviewer unavailable')
 expect(failed.usage.calls).toBe(0)
 expect(fake.calls()).toBe(0)
 fake.preflightFailure(false)
 const passed=await review()
 expect(passed.state).toBe('error')
 expect(passed.error).toContain('budget')
 expect(passed.usage).toMatchObject({calls:1,tokens:120})
 expect(fake.calls()).toBe(1)
})

test('paused chat shares the review budget and rejects stale reservations',async()=>{
 const {broker,binding}=await setupBudget()
 const {overseer}=broker
 const scope={coordinatorId:binding.id,generation:binding.generation}
 await configure(broker,binding,acpConfig({mode:'observe',maxCalls:1}))
 const before=overseer.chatContext(binding.id).policy
 await overseer.action({...scope,action:'pause'})
 const paused=overseer.chatContext(binding.id).policy
 expect(()=>overseer.reserveCall(before,'chat')).toThrow(/stale/)
 expect(()=>overseer.reserveCall(paused)).toThrow(/stale/)
 const settle=overseer.reserveCall(paused,'chat')
 settle({calls:1,tokens:12,cost:0.01,latencyMs:10})
 expect(()=>overseer.reserveCall(paused,'chat')).toThrow(/budget/)
 expect(overseer.snapshot(binding)).toMatchObject({state:'paused',usage:{calls:1,tokens:12}})
 await overseer.action({...scope,action:'resume'})
 await expect(overseer.action({...scope,action:'review'})).rejects.toThrow(/budget/)
})

test('pause cancels a dispatched review without refunding its call on resume',async()=>{
 const {broker,binding,fake}=await setupBudget()
 fake.hold(true)
 await configure(broker,binding,acpConfig({mode:'observe',maxCalls:1}))
 const pending=broker.overseer.action({action:'review',coordinatorId:binding.id,generation:binding.generation})
 await until(()=>fake.calls()===1?true:undefined)
 await broker.overseer.action({action:'pause',coordinatorId:binding.id,generation:binding.generation})
 const paused=await pending
 expect(paused.state).toBe('paused')
 await until(()=>policyUsage(broker,binding.id)?.calls===1?true:undefined)
 expect(policyUsage(broker,binding.id)).toMatchObject({calls:1,tokens:0,cost:null,tokensUnknown:true,costUnknown:true})
 await broker.overseer.action({action:'resume',coordinatorId:binding.id,generation:binding.generation})
 await expect(broker.overseer.action({action:'review',coordinatorId:binding.id,generation:binding.generation})).rejects.toThrow(/budget/)
 expect(fake.calls()).toBe(1)
 expect(policyUsage(broker,binding.id)).toMatchObject({calls:1,tokensUnknown:true,costUnknown:true})
})
