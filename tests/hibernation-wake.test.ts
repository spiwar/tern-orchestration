import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'
import type {CoordinatorBinding,WakeRecord} from '../src/types'

let dir:string|undefined,broker:Broker|undefined
const readers:ReadableStreamDefaultReader<Uint8Array>[]=[]
async function disconnect(){
 await Promise.all(readers.splice(0).map(reader=>reader.cancel()))
}
afterEach(async()=>{
 try{await disconnect()}finally{
  try{await broker?.stop()}finally{
   if(dir)rmSync(dir,{recursive:true,force:true})
   dir=undefined;broker=undefined
  }
 }
})

async function connect(b:Broker,owner:CoordinatorBinding){
 const {pane,windowKey,connection,generation}=owner
 async function snapshot(path:string){
  const response=await b.fetch(new Request(b.url+path,{headers:{authorization:'Bearer '+b.token}}))
  expect(response.status).toBe(200)
  const reader=response.body!.getReader()
  readers.push(reader)
  const event=JSON.parse(new TextDecoder().decode((await reader.read()).value))
  expect(event.type).toBe('snapshot')
  return event
 }
 const window=await snapshot('/window/stream?'+new URLSearchParams({windowKey}))
 const tray=await snapshot('/tray/stream?'+new URLSearchParams({pane,windowKey,connection,generation:String(generation)}))
 expect(tray.binding).toMatchObject({id:owner.id,generation})
 return {wakes:window.wakes as WakeRecord[],workers:tray.workers}
}

test.each(['attached','detached'])('hibernating pane recovers receipts and an open question while %s',async state=>{
 dir=mkdtempSync(join(tmpdir(),'orch-hibernate-'))
 const releases=new Map<string,()=>void>()
 broker=new Broker({dataDir:dir,runtimeFactory:worker=>{
  const {promise,resolve}=Promise.withResolvers<void>()
  releases.set(worker.id,resolve)
  return {start:()=>promise,async stop(){resolve()}}
 }})
 const b=await broker.start()
 const attach=()=>b.attachCoordinator({provider:'codex',sessionId:'session',pane:'pane',windowKey:'win',connection:crypto.randomUUID()})
 const initial=attach()
 expect(await connect(b,initial)).toEqual({wakes:[],workers:[]})
 const first=await b.delegate({task:'Review parser'},initial)
 const second=await b.delegate({task:'Check fixtures'},initial)
 expect(b.traySnapshot(initial.pane,initial.id).map(w=>w.status)).toEqual(['running','running'])
 await disconnect()
 expect(b.winSubs.size).toBe(0)
 expect(b.traySubs.size).toBe(0)
 if(state==='detached')expect(b.sessions.detach(initial)).toBe(true)

 function complete({worker_id,dispatch_id}:typeof first,summary:string){
  expect(b.reportDone(worker_id,dispatch_id,{outcome:'done',subject:'Complete',summary})).toMatchObject({ok:true,dispatch_id})
  releases.get(worker_id)!()
 }
 complete(first,'Parser reviewed')
 const answer=b.askCoordinator(second.worker_id,second.dispatch_id,'Which fixtures?',['Small','All'],'question')
 const owner=state==='detached'?attach():initial
 expect(owner.id).toBe(initial.id)
 if(state==='detached')expect(owner.generation).toBeGreaterThan(initial.generation)
 const {wakes,workers}=await connect(b,owner)
 expect(workers).toHaveLength(2)
 expect(workers).toContainEqual(expect.objectContaining({id:first.worker_id,status:'done',summary:'Parser reviewed'}))
 expect(workers).toContainEqual(expect.objectContaining({id:second.worker_id,status:'running',waiting:true}))
 const route={pane:owner.pane,coordinatorId:owner.id,generation:owner.generation}
 expect(wakes).toHaveLength(2)
 for(const wake of wakes)expect(wake).toMatchObject({...route,windowKey:owner.windowKey,kind:'wake_coordinator',status:'pending'})
 expect(wakes[0]).toMatchObject({workerId:first.worker_id,dispatchId:first.dispatch_id,text:expect.stringContaining('Parser reviewed')})
 const [question]=b.store.pendingQuestionsForWorker(second.worker_id)
 expect(wakes[1]).toMatchObject({workerId:second.worker_id,dispatchId:second.dispatch_id,questionId:question.id,text:expect.stringContaining('Which fixtures?')})
 const ack=(ids:string[])=>b.windowEvent({kind:'wake_delivered',windowKey:owner.windowKey,ev:{...route,wake_ids:ids}})
 expect(ack([wakes[0].id])).toBe(true)
 await disconnect()
 expect((await connect(b,owner)).wakes).toEqual([wakes[1]])
 expect(ack([wakes[1].id])).toBe(true)
 expect(b.replyToWorker(question.id,'All')).toEqual({ok:true})
 expect(await answer).toBe('All')

 await disconnect()
 complete(second,'All fixtures checked')
 const resumed=await connect(b,owner)
 expect(resumed.wakes).toHaveLength(1)
 expect(resumed.wakes[0]).toMatchObject({workerId:second.worker_id,dispatchId:second.dispatch_id,text:expect.stringContaining('All fixtures checked')})
 expect(resumed.workers).toContainEqual(expect.objectContaining({id:second.worker_id,status:'done',waiting:false}))
 expect(ack([resumed.wakes[0].id])).toBe(true)
 await disconnect()
 expect((await connect(b,owner)).wakes).toEqual([])
})
