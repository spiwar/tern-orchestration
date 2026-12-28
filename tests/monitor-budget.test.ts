import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker,type RuntimeLike} from '../src/broker'
import type {Config} from '../src/monitor-types'

class ManualRuntime implements RuntimeLike{
 async start(){}
 async stop(){}
 async cancel(){}
}

const tick=()=>{
 const {promise,resolve}=Promise.withResolvers<void>()
 setImmediate(resolve)
 return promise
}
async function until<T>(read:()=>T|undefined,timeout=4000){
 const deadline=Date.now()+timeout
 for(;;){
  const value=read()
  if(value!==undefined)return value
  if(Date.now()>deadline)throw new Error('Timed out waiting for monitor state')
  await tick()
 }
}

const dirs:string[]=[]
const brokers:Broker[]=[]
const servers:Array<{stop:(force?:boolean)=>void}>=[]
afterEach(async()=>{
 for(const server of servers.splice(0).reverse())server.stop(true)
 for(const broker of brokers.splice(0).reverse())await broker.stop()
 for(const dir of dirs.splice(0).reverse())rmSync(dir,{recursive:true,force:true})
})

async function setup(){
 const dir=mkdtempSync(join(tmpdir(),'orch-monitor-budget-'))
 dirs.push(dir)
 const broker=new Broker({dataDir:dir,quietGraceMs:5,runtimeFactory:()=>new ManualRuntime()})
 brokers.push(broker)
 await broker.start()
 const binding=broker.attachCoordinator({pane:'pane',windowKey:'win',connection:crypto.randomUUID(),provider:'codex',sessionId:'sess',cwd:dir})
 return{broker,binding}
}

function reviewer(){
 let calls=0,hold=false,failure=false
 const gates:Array<()=>void>=[]
 const server=Bun.serve({
  hostname:'127.0.0.1',port:0,
  async fetch(){
   calls++
   if(hold){
    const {promise,resolve}=Promise.withResolvers<void>()
    gates.push(resolve)
    await promise
   }
   if(failure)return Response.json({error:'failed'},{status:500})
   return Response.json({
    model:'monitor-model',
    choices:[{message:{content:JSON.stringify({findings:[]})}}],
    usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},
   })
  },
 })
 servers.push(server)
 return{
  url:`http://127.0.0.1:${server.port}/v1/chat/completions`,
  calls:()=>calls,
  hold(value:boolean){hold=value},
  fail(value:boolean){failure=value},
  release(){for(const gate of gates.splice(0))gate()},
 }
}

const httpConfig=(url:string,over:Partial<Config>={}):Config=>({scope:'session',mode:'observe',cadence:'manual',backend:'http',model:'monitor-model',endpoint:url,inputRate:1,outputRate:2,...over})

function policyUsage(broker:Broker,coordinatorId:string){
 const row=broker.store.db.query<{usage:string},[string]>('SELECT usage FROM monitor_policies WHERE coordinatorId=?').get(coordinatorId)
 return row?JSON.parse(row.usage) as {calls:number;tokens:number;cost:number|null;latencyMs:number;tokensUnknown?:boolean;costUnknown?:boolean}:undefined
}

test('serializes concurrent manual reviews and rechecks call budget after acquiring',async()=>{
 const {broker,binding}=await setup()
 const server=reviewer()
 server.hold(true)
 await broker.monitor.action({action:'configure',coordinatorId:binding.id,generation:binding.generation,config:httpConfig(server.url,{maxCalls:2})})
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
 const {broker,binding}=await setup()
 const server=reviewer()
 server.hold(true)
 await broker.monitor.action({action:'configure',coordinatorId:binding.id,generation:binding.generation,config:httpConfig(server.url,{maxCost:0.01})})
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
 const {broker,binding}=await setup()
 const server=reviewer()
 const key='TERN_MONITOR_BUDGET_TEST_API_KEY'
 const saved=process.env[key]
 delete process.env[key]
 try{
  await broker.monitor.action({action:'configure',coordinatorId:binding.id,generation:binding.generation,config:httpConfig(server.url,{maxCalls:1,keyEnv:key})})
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
 const {broker,binding}=await setup()
 const server=reviewer()
 server.hold(true)
 await broker.monitor.action({action:'configure',coordinatorId:binding.id,generation:binding.generation,config:httpConfig(server.url,{maxCost:1})})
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
