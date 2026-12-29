import {expect,test} from 'bun:test'
import type {Broker} from '../src/broker'
import {attach,configure,httpConfig,monitorFixtures,until} from './helpers/monitor-fixtures'

const {setup,reviewer}=monitorFixtures()
async function setupBudget(){
 const {broker,dir}=await setup()
 const binding=attach(broker,'pane','win','sess',dir)
 const server=reviewer({prompt_tokens:100,completion_tokens:20,total_tokens:120})
 return {broker,binding,server}
}

function policyUsage(broker:Broker,coordinatorId:string){
 const row=broker.store.db.query<{usage:string},[string]>('SELECT usage FROM monitor_policies WHERE coordinatorId=?').get(coordinatorId)
 return row?JSON.parse(row.usage) as {calls:number;tokens:number;cost:number|null;latencyMs:number;tokensUnknown?:boolean;costUnknown?:boolean}:undefined
}

test('serializes concurrent manual reviews and rechecks call budget after acquiring',async()=>{
 const {broker,binding,server}=await setupBudget()
 server.hold(true)
 await configure(broker,binding,httpConfig(server.url,{mode:'observe',maxCalls:2}))
 const review=()=>broker.monitor.action({action:'review',coordinatorId:binding.id,generation:binding.generation})
 const first=review()
 await until(()=>server.calls()===1?true:undefined)
 expect(broker.monitor.snapshot(binding).usage).toMatchObject({calls:1,tokensUnknown:true,costUnknown:true})
 const second=review()
 const third=review()
 const thirdError=third.then(()=>undefined,error=>error)
 server.release()
 await until(()=>server.calls()===2?true:undefined)
 expect(policyUsage(broker,binding.id)?.calls).toBe(2)
 server.release()
 const [firstResult,secondResult,error]=await Promise.all([first,second,thirdError])
 expect(firstResult.state).toBe('active')
 expect(secondResult.state).toBe('error')
 expect(secondResult.error).toContain('budget')
 expect(error).toBeInstanceOf(Error)
 expect((error as Error).message).toContain('budget')
 expect(server.calls()).toBe(2)
 expect(policyUsage(broker,binding.id)).toMatchObject({calls:2,tokens:240})
})

test('manual reviews check cost budgets after acquiring the serialized slot',async()=>{
 const {broker,binding,server}=await setupBudget()
 server.hold(true)
 await configure(broker,binding,httpConfig(server.url,{mode:'observe',maxCost:0.01}))
 const review=()=>broker.monitor.action({action:'review',coordinatorId:binding.id,generation:binding.generation})
 const first=review()
 await until(()=>server.calls()===1?true:undefined)
 expect(broker.monitor.snapshot(binding).usage).toMatchObject({calls:1,costUnknown:true})
 const second=review()
 server.release()
 await until(()=>server.calls()===2?true:undefined)
 server.release()
 const [firstResult,secondResult]=await Promise.all([first,second])
 expect(firstResult.state).toBe('active')
 expect(secondResult.state).toBe('active')
 expect(server.calls()).toBe(2)
 expect(policyUsage(broker,binding.id)).toMatchObject({calls:2,tokens:240})
})

test('does not charge quota for preflight failures',async()=>{
 const {broker,binding,server}=await setupBudget()
 const key='TERN_MONITOR_BUDGET_TEST_API_KEY'
 const saved=process.env[key]
 delete process.env[key]
 try{
  await configure(broker,binding,httpConfig(server.url,{mode:'observe',maxCalls:1,keyEnv:key}))
  const failed=await broker.monitor.action({action:'review',coordinatorId:binding.id,generation:binding.generation})
  expect(failed.state).toBe('error')
  expect(failed.error).toContain(key)
  expect(failed.usage.calls).toBe(0)
  expect(server.calls()).toBe(0)
  process.env[key]='budget-test-secret'
  const passed=await broker.monitor.action({action:'review',coordinatorId:binding.id,generation:binding.generation})
  expect(passed.state).toBe('error')
  expect(passed.error).toContain('budget')
  expect(passed.usage.calls).toBe(1)
  expect(passed.usage.tokens).toBe(120)
  expect(server.calls()).toBe(1)
 }finally{
  if(saved===undefined)delete process.env[key]
  else process.env[key]=saved
 }
})

test('retains unknown usage for a dispatched review cancelled by pause and stops unknown cost budgets',async()=>{
 const {broker,binding,server}=await setupBudget()
 server.hold(true)
 await configure(broker,binding,httpConfig(server.url,{mode:'observe',maxCost:1}))
 const pending=broker.monitor.action({action:'review',coordinatorId:binding.id,generation:binding.generation})
 await until(()=>server.calls()===1?true:undefined)
 await broker.monitor.action({action:'pause',coordinatorId:binding.id,generation:binding.generation})
 server.release()
 const paused=await pending
 expect(paused.state).toBe('paused')
 await until(()=>policyUsage(broker,binding.id)?.calls===1?true:undefined)
 expect(policyUsage(broker,binding.id)).toMatchObject({calls:1,tokens:0,cost:null,tokensUnknown:true,costUnknown:true})
 await broker.monitor.action({action:'resume',coordinatorId:binding.id,generation:binding.generation})
 await expect(broker.monitor.action({action:'review',coordinatorId:binding.id,generation:binding.generation})).rejects.toThrow(/budget/)
 expect(server.calls()).toBe(1)
 expect(policyUsage(broker,binding.id)).toMatchObject({calls:1,tokensUnknown:true,costUnknown:true})
})
