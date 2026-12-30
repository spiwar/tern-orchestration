import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate as nextTurn} from 'node:timers/promises'
import {Broker} from '../src/broker'
import {RemoteWire} from '../src/remote-wire'
import type {CoordinatorBinding} from '../src/types'

let broker:Broker|undefined
afterEach(async()=>{
 const b=broker
 broker=undefined
 if(b)try{await b.stop()}finally{rmSync(b.opts.dataDir,{recursive:true,force:true})}
})

async function setup(running=false){
 const b=broker=new Broker({dataDir:mkdtempSync(join(tmpdir(),'orch-auto-')),quietGraceMs:5})
 await b.start()
 const attach=(sessionId:string)=>b.attachCoordinator({pane:sessionId,sessionId,windowKey:'win',connection:crypto.randomUUID(),provider:'codex',cwd:b.opts.dataDir})
 const owner=attach('owner'),receiver_id='a'.repeat(32)
 const launch={host:'peer',argv:['run'],cwd:'/work',background:true,client_request_id:'launch'}
 b.remotePolicy.grant(owner,b.remotePolicy.project(owner).root,launch.host,receiver_id,'session')
 const wire=Reflect.get(b,'remoteWire')
 if(!(wire instanceof RemoteWire))throw new Error('remote wire unavailable')
 const calls:string[]=[],hello=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
 const status=Promise.withResolvers<void>(),finish=Promise.withResolvers<void>(),done=Promise.withResolvers<void>()
 const complete=()=>{running=false;finish.resolve()}
 wire.call=async(_binding,_host,payload)=>{
  calls.push(payload.op==='exec'?`exec:${payload.args.job_id}`:payload.op)
  if(payload.op==='hello'){
   hello.resolve()
   await release.promise
   return {version:2,enabled:true,receiver_id,workspace:launch.cwd}
  }
  const {job_id}=payload.args
  if(payload.op==='exec'&&running)return {job_id,state:'running'}
  if(payload.op==='status'&&running){
   status.resolve()
   await finish.promise
   return {job_id,state:'running'}
  }
  done.resolve()
  return {job_id,state:'done',exitCode:0}
 }
 const post=(route:string,body:unknown,binding:CoordinatorBinding=owner,headers:Record<string,string>={})=>b.fetch(new Request(`${b.url}/api/remote/${route}`,{
  method:'POST',body:JSON.stringify(body),headers:{authorization:`Bearer ${b.token}`,'content-type':'application/json',
   'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation),...headers},
 }))
 const auto=(accept='application/json')=>post('remote_exec',launch,owner,{'x-tern-remote-auto':'1',accept})
 const interrupt=async(binding=owner)=>expect(await (await post('interrupt',{sessionId:binding.sessionId},binding)).json()).toEqual({ok:true})
 const wakes=()=>b.store.pendingWakesForCoordinator(owner.id).map(w=>w.text)
 const completed=async(job_id:string)=>{
  await done.promise
  await nextTurn()
  expect(calls.filter(op=>op!=='status')).toEqual(['hello',`exec:${job_id}`])
  expect(wakes()).toEqual([expect.stringContaining(job_id)])
  expect(await (await post('remote_job',{action:'list'})).json()).toMatchObject({jobs:[{job_id,state:'done',exitCode:0}]})
 }
 return {b,attach,auto,interrupt,post,hello:hello.promise,release:release.resolve,status:status.promise,finish:complete,completed,wakes,calls}
}

test('input during hello releases only matching auto observers without resubmitting the launch',async()=>{
 const f=await setup(),foreign=f.attach('other')
 let settled=false
 const first=f.auto().then(r=>r.json()).finally(()=>{settled=true})
 try{
  await f.hello
  await f.interrupt(foreign)
  await nextTurn()
  expect(settled).toBe(false)
  const retry=f.auto().then(r=>r.json())
  await nextTurn()
  await f.interrupt()
  const {job_id,state}=await first
  expect(job_id).toMatch(/^rj_[0-9a-f]{32}$/)
  expect(state).toBe('connecting')
  expect(await retry).toMatchObject({job_id,state})
  expect(f.wakes()).toEqual([])
  f.release()
  await f.completed(job_id)
  expect(await (await f.auto()).json()).toMatchObject({job_id,state:'done'})
  expect(f.calls).toEqual(['hello',`exec:${job_id}`])
 }finally{f.release()}
})

test('interrupting a running auto observer and a later manual wait leaves the process running',async()=>{
 const f=await setup(true)
 const request=f.auto()
 try{
  await f.hello
  f.release()
  await f.status
  await f.interrupt()
  const {job_id,state}=await (await request).json()
  expect(state).toBe('running')
  const wait=f.post('remote_job',{action:'wait',job_id})
  await nextTurn()
  await f.interrupt()
  expect(await (await wait).json()).toMatchObject({job_id,wait_interrupted:true,note:expect.any(String)})
  expect(f.wakes()).toEqual([])
  f.finish()
  await f.completed(job_id)
 }finally{f.release();f.finish()}
})

test('cancelling the auto response stream detaches the observer, not the launch',async()=>{
 const f=await setup()
 try{
  const response=await f.auto('application/x-ndjson')
  const reader=response.body!.getReader()
  expect(JSON.parse(new TextDecoder().decode((await reader.read()).value))).toEqual({progress:'connecting',host:'peer'})
  expect(f.calls).toEqual([])
  await f.hello
  await reader.cancel()
  const {jobs:[{job_id}]}=await (await f.post('remote_job',{action:'list'})).json()
  f.release()
  await f.completed(job_id)
 }finally{f.release()}
})

test('shutdown releases an auto request before a late hello can dispatch',async()=>{
 const f=await setup()
 const request=f.auto()
 try{
  await f.hello
  await f.b.stop()
  const result=await (await request).text()
  expect(result).not.toMatch(/sqlite|database is closed/i)
  f.release()
  await nextTurn()
  expect(f.calls).toEqual(['hello'])
 }finally{f.release()}
})
