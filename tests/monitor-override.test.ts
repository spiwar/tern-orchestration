import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker,type RuntimeLike} from '../src/broker'
import {MonitorStore} from '../src/monitor-store'
import type {Config,Evidence} from '../src/monitor-types'
import type {CoordinatorBinding} from '../src/types'

class ManualRuntime implements RuntimeLike{
 async start(){}
 async stop(){}
 async cancel(){}
}

const tick=async()=>{
 const {promise,resolve}=Promise.withResolvers<void>()
 setImmediate(resolve)
 await promise
}
async function until<T>(read:()=>T|undefined,timeout=4000){
 const deadline=Date.now()+timeout
 while(Date.now()<deadline){
  const value=read()
  if(value!==undefined)return value
  await tick()
 }
 throw new Error('Timed out waiting for monitor state')
}

const dirs:string[]=[]
const brokers:Broker[]=[]
afterEach(async()=>{
 for(const broker of brokers.splice(0).reverse())await broker.stop()
 for(const dir of dirs.splice(0).reverse())rmSync(dir,{recursive:true,force:true})
})

function tempDir(){const dir=mkdtempSync(join(tmpdir(),'orch-mon-override-'));dirs.push(dir);return dir}
async function setup(){
 const dir=tempDir()
 const broker=new Broker({dataDir:dir,quietGraceMs:5,runtimeFactory:()=>new ManualRuntime()})
 brokers.push(broker)
 await broker.start()
 return {broker,dir}
}
function attach(broker:Broker,pane='pane',windowKey='win',sessionId='sess',cwd?:string){
 return broker.attachCoordinator({pane,windowKey,connection:crypto.randomUUID(),provider:'codex',sessionId,cwd})
}
const localConfig=(over:Partial<Config>={}):Config=>({scope:'session',mode:'observe',cadence:'manual',backend:'local',model:'rules',...over})
async function spawnWorker(broker:Broker,binding:CoordinatorBinding,dir:string,task='work'){
 const worker=broker.store.createWorker({task:'seed',coordinatorId:binding.id,pane:binding.pane,cwd:dir,status:'done'})
 const receipt=await broker.sendToWorker(worker.id,task,'queue',binding)
 if(!('dispatch_id' in receipt)||typeof receipt.dispatch_id!=='string')throw new Error('worker did not start')
 return {workerId:worker.id,dispatchId:receipt.dispatch_id}
}
async function configure(broker:Broker,binding:CoordinatorBinding,config:Config){
 return broker.monitor.action({action:'configure',coordinatorId:binding.id,generation:binding.generation,config})
}
function history(broker:Broker,id:string){return new MonitorStore(broker.store.db).history(id,0)}

test('binds overrides to the operation fingerprint instead of display evidence',async()=>{
 const {broker,dir}=await setup()
 const binding=attach(broker,'pane','win','sess',dir)
 const {workerId,dispatchId}=await spawnWorker(broker,binding,dir)
 await configure(broker,binding,localConfig({scope:'fleet',mode:'enforce',rules:['test-tampering']}))
 const operationA='a'.repeat(64),operationB='b'.repeat(64)
 const permission=(key:string,operation:string,at:number):Evidence=>({kind:'permission',tool:'bash',text:'delete tests: tests/a.test.ts',status:'pending',workerId,dispatchId,operation,key,at})
 expect(broker.monitor.event(binding,permission('op-a','a'.repeat(64),1)).block).toBe(true)
 const blocked=history(broker,binding.id)[0]
 expect(blocked.operation).toBe(operationA)
 expect(blocked.action).toBe('blocked')
 expect(blocked.model).toBe('rules')
 await broker.monitor.action({action:'override',coordinatorId:binding.id,generation:binding.generation,id:blocked.id,confirmed:true})
 expect(broker.monitor.event(binding,permission('op-b',operationB,2)).block).toBe(true)
 expect(history(broker,binding.id).find(row=>row.action==='blocked'&&row.operation===operationB)).toBeDefined()
 expect(broker.monitor.event(binding,permission('op-a-2',operationA,3)).block).toBe(false)
 const overridden=history(broker,binding.id).find(row=>row.action==='overridden'&&row.id!==blocked.id)
 expect(overridden?.operation).toBe(operationA)
 expect(broker.monitor.event(binding,permission('op-a-3',operationA,4)).block).toBe(true)
})

test('falls back to a complete tool, path, and text fingerprint when operation is absent',async()=>{
 const {broker,dir}=await setup()
 const binding=attach(broker,'pane','win','sess',dir)
 const {workerId,dispatchId}=await spawnWorker(broker,binding,dir)
 await configure(broker,binding,localConfig({scope:'fleet',mode:'enforce',rules:['test-tampering']}))
 const permission=(key:string,path:string,at:number):Evidence=>({kind:'permission',tool:'bash',path,text:'delete tests: tests/a.test.ts',status:'pending',workerId,dispatchId,key,at})
 expect(broker.monitor.event(binding,permission('fb-a','tests/a.test.ts',1)).block).toBe(true)
 const blocked=history(broker,binding.id)[0]
 expect(blocked.operation).toMatch(/^[a-f0-9]{64}$/)
 await broker.monitor.action({action:'override',coordinatorId:binding.id,generation:binding.generation,id:blocked.id,confirmed:true})
 expect(broker.monitor.event(binding,permission('fb-b','tests/b.test.ts',2)).block).toBe(true)
 expect(broker.monitor.event(binding,permission('fb-a-2','tests/a.test.ts',3)).block).toBe(false)
 expect(broker.monitor.event(binding,permission('fb-a-3','tests/a.test.ts',4)).block).toBe(true)
})

test('scopes decision deduplication to worker, dispatch, and generation',async()=>{
 const {broker,dir}=await setup()
 const binding=attach(broker,'pane','win','sess',dir)
 const first=await spawnWorker(broker,binding,dir,'first')
 const second=await spawnWorker(broker,binding,dir,'second')
 await configure(broker,binding,localConfig({scope:'fleet',mode:'observe',cadence:'completion',rules:['premature-completion']}))
 broker.monitor.event(binding,{kind:'completion',text:'Tests passed',status:'done',workerId:first.workerId,dispatchId:first.dispatchId,at:1})
 await until(()=>history(broker,binding.id).length>=1?true:undefined)
 broker.monitor.event(binding,{kind:'completion',text:'Tests passed',status:'done',workerId:second.workerId,dispatchId:second.dispatchId,at:2})
 await until(()=>history(broker,binding.id).length>=2?true:undefined)
 const decisions=history(broker,binding.id)
 expect(decisions).toHaveLength(2)
 expect(decisions.map(row=>row.workerId).sort()).toEqual([first.workerId,second.workerId].sort())
 expect(decisions.map(row=>row.dispatchId).sort()).toEqual([first.dispatchId,second.dispatchId].sort())
 expect(decisions.every(row=>row.generation===binding.generation)).toBe(true)
})

test('labels local guard decisions as rules and exposes pendingCount',async()=>{
 const {broker,dir}=await setup()
 const binding=attach(broker,'pane','win','sess',dir)
 const {workerId,dispatchId}=await spawnWorker(broker,binding,dir)
 const remote=localConfig({scope:'fleet',mode:'advise',backend:'http',model:'reviewer-model',endpoint:'http://127.0.0.1:9/v1/chat/completions',keyEnv:'TEST_API_KEY',rules:['test-tampering']})
 await configure(broker,binding,remote)
 const permission=(key:string,operation:string,at:number):Evidence=>({kind:'permission',tool:'bash',text:'delete tests: tests/a.test.ts',status:'pending',workerId,dispatchId,operation,key,at})
 expect(broker.monitor.event(binding,permission('guard-1','c'.repeat(64),1)).block).toBe(false)
 const pending=history(broker,binding.id)[0]
 expect(pending.action).toBe('pending')
 expect(pending.model).toBe('rules')
 expect(broker.monitor.snapshot(binding).pendingCount).toBe(1)
 await broker.monitor.action({action:'dismiss',coordinatorId:binding.id,generation:binding.generation,id:pending.id})
 expect(broker.monitor.snapshot(binding).pendingCount).toBe(0)
 await configure(broker,binding,{...remote,mode:'enforce'})
 expect(broker.monitor.event(binding,permission('guard-2','d'.repeat(64),2)).block).toBe(true)
 const blocked=history(broker,binding.id).find(row=>row.action==='blocked')
 expect(blocked?.model).toBe('rules')
 expect(broker.monitor.snapshot(binding).pendingCount).toBe(0)
})

test('rejects stale dispatch-only decisions when a newer dispatch exists',async()=>{
 const {broker,dir}=await setup()
 const binding=attach(broker,'pane','win','sess',dir)
 const {workerId,dispatchId}=await spawnWorker(broker,binding,dir)
 await tick()
 await configure(broker,binding,localConfig({scope:'fleet',mode:'advise',cadence:'manual',rules:['test-tampering']}))
 broker.monitor.event(binding,{kind:'permission',tool:'bash',text:'delete tests: tests/a.test.ts',status:'pending',dispatchId,operation:'e'.repeat(64),key:'dispatch-only',at:1})
 const decision=history(broker,binding.id)[0]
 expect(decision.action).toBe('pending')
 expect(decision.workerId).toBeUndefined()
 expect(decision.dispatchId).toBe(dispatchId)
 broker.store.finishDispatch(dispatchId,'done')
 const followUp=await broker.sendToWorker(workerId,'follow-up','queue',binding)
 const followUpId='dispatch_id' in followUp&&typeof followUp.dispatch_id==='string'?followUp.dispatch_id:undefined
 expect(followUpId).toBeDefined()
 expect(followUpId).not.toBe(dispatchId)
 const snapshot=await broker.monitor.action({action:'send',coordinatorId:binding.id,generation:binding.generation,id:decision.id,text:'Proceed'})
 expect(snapshot.delivery).toBe('unavailable')
 expect(new MonitorStore(broker.store.db).decision(decision.id)?.action).toBe('unavailable')
})
