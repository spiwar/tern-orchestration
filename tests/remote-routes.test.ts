import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'
import type {CoordinatorBinding} from '../src/types'

let dir:string|undefined,broker:Broker|undefined
afterEach(async()=>{
 try{await broker?.stop()}finally{
  if(dir)rmSync(dir,{recursive:true,force:true})
  dir=undefined;broker=undefined
 }
})
async function setup(){
 dir=mkdtempSync(join(tmpdir(),'orch-remote-'))
 broker=new Broker({dataDir:dir,quietGraceMs:5})
 return broker.start()
}
const bindingHeaders=(binding:CoordinatorBinding,generation=binding.generation)=>({
 'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(generation),
})
function post(b:Broker,path:string,payload:unknown,token?:string,headers:Record<string,string>={}){
 return b.fetch(new Request(b.url+path,{
  method:'POST',
  headers:{'content-type':'application/json',...(token?{authorization:`Bearer ${token}`}:{}),...headers},
  body:JSON.stringify(payload),
 }))
}
function readerFor(b:Broker,path:string,token:string){
 return b.fetch(new Request(b.url+path,{headers:{authorization:`Bearer ${token}`}}))
}
async function events(response:Response){
 const reader=response.body!.getReader(),decoder=new TextDecoder()
 let buffer=''
 const next=async()=>{
  while(!buffer.includes('\n')){
   const read=await reader.read()
   if(read.done)throw new Error('Stream ended')
   buffer+=decoder.decode(read.value,{stream:true})
  }
  const end=buffer.indexOf('\n'),line=buffer.slice(0,end)
  buffer=buffer.slice(end+1)
  return JSON.parse(line)
 }
 return {next,cancel:()=>reader.cancel()}
}

test('remote tool routes reject non-coordinator callers and require a current writable binding',async()=>{
 const b=await setup()
 const owner=b.attachCoordinator({pane:'p',sessionId:'s',windowKey:'win',connection:crypto.randomUUID(),provider:'codex'})
 const viewer=b.attachCoordinator({pane:'v',sessionId:'s',windowKey:'win',connection:crypto.randomUUID(),provider:'codex'})
 const provisional=b.attachCoordinator({pane:'prov',windowKey:'win',connection:crypto.randomUUID(),provider:'omp'})
 expect(viewer.readOnly).toBe(true)
 expect(provisional.sessionId).toBeUndefined()
 const worker=b.store.createWorker({task:'Task',coordinatorId:owner.id,pane:owner.pane,cwd:process.cwd()})
 const workerToken=crypto.randomUUID()
 b.store.createDispatch({workerId:worker.id,task:worker.task,token:workerToken})
 for(const route of ['list_hosts','remote_exec','remote_job','remote_transfer']){
  const path='/api/remote/'+route
  expect((await post(b,path,{},b.hostToken,bindingHeaders(owner))).status).toBe(403)
  expect((await post(b,path,{},b.token)).status).toBe(400)
  expect((await post(b,path,{},b.token,{'x-tern-pane':owner.pane,'x-tern-connection':owner.connection})).status).toBe(400)
  expect((await post(b,path,{},b.token,{...bindingHeaders(owner),'x-tern-generation':'bad'})).status).toBe(400)
  expect((await post(b,path,{},b.token,bindingHeaders(owner,owner.generation+1))).status).toBe(409)
  expect((await post(b,path,{},b.token,bindingHeaders(viewer))).status).toBe(403)
  expect((await post(b,path,{},b.token,bindingHeaders(provisional))).status).toBe(403)
  expect((await post(b,path,{},b.token,{'x-tern-pane':'missing','x-tern-connection':'missing','x-tern-generation':'1'})).status).toBe(409)
  expect((await post(b,path,{},workerToken,bindingHeaders(owner))).status).toBe(403)
  expect((await b.fetch(new Request(b.url+path,{headers:{authorization:'Bearer '+b.token,...bindingHeaders(owner)}}))).status).toBe(405)
 }
})

test('remote reply and inbound routes require the host token',async()=>{
 const b=await setup()
 const owner=b.attachCoordinator({pane:'p',sessionId:'s',windowKey:'win',connection:crypto.randomUUID(),provider:'codex'})
 const worker=b.store.createWorker({task:'Task',coordinatorId:owner.id,pane:owner.pane,cwd:process.cwd()})
 const workerToken=crypto.randomUUID()
 b.store.createDispatch({workerId:worker.id,task:worker.task,token:workerToken})
 for(const route of ['reply','inbound']){
  const path='/api/remote/'+route
  expect((await post(b,path,{})).status).toBe(401)
  expect((await post(b,path,{},b.token)).status).toBe(403)
  expect((await post(b,path,{},b.token,bindingHeaders(owner))).status).toBe(403)
  expect((await post(b,path,{},b.hostToken,bindingHeaders(owner))).status).toBe(403)
  expect((await post(b,path,{},workerToken)).status).toBe(403)
  const host=await post(b,path,{},b.hostToken)
  expect([401,403]).not.toContain(host.status)
 }
})

test('window stream forwards remote requests only to host-token subscribers including empty window keys',async()=>{
 const b=await setup()
 for(const windowKey of ['win','']){
  const path='/window/stream?'+new URLSearchParams({windowKey})
  const host=await events(await readerFor(b,path,b.hostToken))
  const coordinator=await events(await readerFor(b,path,b.token))
  try{
   expect((await host.next()).type).toBe('snapshot')
   expect((await coordinator.next()).type).toBe('snapshot')
   const request={type:'remote_request',requestId:'r1',windowKey,pane:'p',generation:1,coordinatorId:'c',action:'send',host:'h',envelope:{payload:'x'}}
   b.emitMap(b.winSubs,windowKey,request)
   b.emitMap(b.winSubs,windowKey,{type:'marker'})
   expect(await host.next()).toEqual(request)
   expect((await host.next()).type).toBe('marker')
   expect((await coordinator.next()).type).toBe('marker')
   expect(b.sendWindowRemote(windowKey,request)).toBe(true)
   b.emitMap(b.winSubs,windowKey,{type:'marker'})
   expect(await host.next()).toEqual(request)
   expect((await host.next()).type).toBe('marker')
   expect((await coordinator.next()).type).toBe('marker')
  }finally{
   await host.cancel();await coordinator.cancel()
  }
 }
})
