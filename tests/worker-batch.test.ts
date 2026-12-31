import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker,type RuntimeFactory} from '../src/broker'

let broker:Broker|undefined,dir:string|undefined
afterEach(async()=>{
 try{await broker?.stop()}finally{
  if(dir)rmSync(dir,{recursive:true,force:true})
  broker=undefined;dir=undefined
 }
})

async function setup(runtimeFactory:RuntimeFactory=()=>({async start(){},async stop(){}})){
 dir=mkdtempSync(join(tmpdir(),'orch-batch-'))
 const b=broker=await new Broker({dataDir:dir,runtimeFactory}).start()
 const attach=(pane:string,sessionId=pane)=>b.attachCoordinator({pane,sessionId,provider:'codex',windowKey:'win',connection:crypto.randomUUID()})
 const owner=attach('owner'),other=attach('other')
 const post=(input:object,binding:typeof owner|null=owner,path='followup',token=b.token)=>b.fetch(new Request(b.url+'/api/workers/'+path,{
  method:'POST',body:JSON.stringify(input),headers:{authorization:'Bearer '+token,
   ...binding&&{'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation)}},
 }))
 const settled=(coordinatorId?:string)=>b.store.createWorker({task:'Previous work',coordinatorId,pane:owner.pane,cwd:process.cwd(),status:'done'})
 return {b,owner,other,attach,post,settled}
}

test('invalid or unauthorized batches never dispatch even the valid first target',async()=>{
 const {b,owner,other,attach,post,settled}=await setup()
 const first=settled(owner.id),valid={worker_ids:[first.id],task:'Review'}
 for(const target of [settled(other.id).id,settled().id]){
  expect((await post({...valid,worker_ids:[first.id,target]})).status).toBe(403)
 }
 for(const target of ['all',first.name,' '+first.id]){
  expect((await post({...valid,worker_ids:[first.id,target]})).status).toBe(404)
 }
 for(const invalid of [{worker_id:first.id},{worker_ids:[]},{worker_ids:first.id},{worker_ids:[first.id,'']},
  {worker_ids:[first.id,1]},{task:' '},{task:7},{mode:null},{mode:'broadcast'},{mode:'steer_after_tool'}]){
  expect((await post({...valid,...invalid})).status).toBe(400)
 }
 expect((await post(valid,attach('viewer','owner'))).status).toBe(403)
 expect((await post(valid,null)).status).toBe(403)
 expect((await post(valid,owner,'followup',b.hostToken)).status).toBe(403)
 expect(b.store.dispatchesFor(first.id)).toEqual([])
 expect(b.store.queuedWorkerMessages(first.id)).toEqual([])
})

test('explicit settled IDs restart once in request order; single follow-ups keep their receipt',async()=>{
 const {b,owner,post,settled}=await setup()
 const a=settled(owner.id).id,v=settled(owner.id).id
 const response=await post({worker_ids:[v,a,v],task:'Review'})
 expect(await response.json()).toEqual({results:[v,a].map(worker_id=>({worker_id,delivery:'started',dispatch_id:b.store.activeDispatchFor(worker_id)!.id}))})
 expect(b.store.queuedWorkerMessages(v)).toEqual([])
 const single=await post({worker_id:v,task:'Next'},owner,v+'/followup')
 expect(await single.json()).toMatchObject({worker_id:v,delivery:'queued',queued_count:1,reused_session:true})
})

test('steers start concurrently; ownership loss blocks fallback without retrying either target',async()=>{
 const gate=Promise.withResolvers<boolean>(),both=Promise.withResolvers<void>()
 const calls:string[]=[]
 const {b,owner,other,post}=await setup(worker=>{
  const turn=Promise.withResolvers<void>()
  return {start:()=>turn.promise,async stop(){turn.resolve()},supportsSteer:true,async steer(){
   calls.push(worker.id)
   if(calls.length===1)return gate.promise
   both.resolve()
   return true
  }}
 })
 const a=await b.delegate({task:'First'},owner),v=await b.delegate({task:'Second'},owner)
 const pending=post({worker_ids:[a.worker_id,v.worker_id],task:'Update',mode:'steer'})
 await both.promise
 b.transferOwnership(owner.id,other.id,false,[a.worker_id])
 gate.resolve(false)
 expect(await (await pending).json()).toEqual({results:[
  {worker_id:a.worker_id,error:expect.stringContaining('belong')},
  {worker_id:v.worker_id,delivery:'steered',dispatch_id:v.dispatch_id},
 ]})
 expect(calls).toEqual([a.worker_id,v.worker_id])
 expect(b.store.queuedWorkerMessages(a.worker_id)).toEqual([])
})
