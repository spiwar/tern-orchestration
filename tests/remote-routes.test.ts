import {afterEach,expect,test} from 'bun:test'
import {mkdirSync,mkdtempSync,realpathSync,rmSync} from 'node:fs'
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
function git(cwd:string,args:string[]){
 const proc=Bun.spawnSync({cmd:['git','-C',cwd,...args],stdout:'pipe',stderr:'pipe',env:{...process.env,GIT_TERMINAL_PROMPT:'0'},windowsHide:true})
 if(proc.exitCode!==0)throw new Error(proc.stderr.toString()||`git ${args.join(' ')} failed`)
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

test('remote settings route is host-only and rejects non-window POSTs and invalid actions',async()=>{
 const b=await setup()
 const owner=b.attachCoordinator({pane:'p',sessionId:'s',windowKey:'win',connection:crypto.randomUUID(),provider:'codex'})
 const worker=b.store.createWorker({task:'Task',coordinatorId:owner.id,pane:owner.pane,cwd:process.cwd()})
 const workerToken=crypto.randomUUID()
 b.store.createDispatch({workerId:worker.id,task:worker.task,token:workerToken})
 const path='/api/remote/settings'
 expect((await b.fetch(new Request(b.url+path,{headers:{authorization:'Bearer '+b.hostToken}}))).status).toBe(405)
 expect((await post(b,path,{action:'status'})).status).toBe(401)
 expect((await post(b,path,{action:'status'},b.token)).status).toBe(403)
 expect((await post(b,path,{action:'status'},b.token,bindingHeaders(owner))).status).toBe(403)
 expect((await post(b,path,{action:'status'},workerToken)).status).toBe(403)
 expect((await post(b,path,{action:'status'},b.hostToken,bindingHeaders(owner))).status).toBe(403)
 expect((await b.fetch(new Request(b.url+path+'?connection=x',{method:'POST',headers:{authorization:'Bearer '+b.hostToken,'content-type':'application/json'},body:JSON.stringify({action:'status'})}))).status).toBe(403)
 for(const payload of [{},{action:'invalid'},{action:'status',extra:true},{action:1},null,[],'enable']){
  expect((await post(b,path,payload,b.hostToken)).status).toBe(400)
 }
 expect(b.remotePolicy.settings().enabled).toBe(false)
})

test('remote settings administration enables, disables and revokes outgoing grants',async()=>{
 const b=await setup()
 const owner=b.attachCoordinator({pane:'p',sessionId:'s',windowKey:'win',connection:crypto.randomUUID(),provider:'codex',cwd:dir!})
 const settings=async(action:string)=>post(b,'/api/remote/settings',{action},b.hostToken)
 expect(await (await settings('status')).json()).toEqual({enabled:false})
 expect(await (await settings('enable')).json()).toEqual({enabled:true})
 expect(await (await settings('status')).json()).toEqual({enabled:true})
 expect(b.remotePolicy.settings().enabled).toBe(true)
 const project=b.remotePolicy.project(owner),receiverId=b.remotePolicy.settings().receiver_id
 b.remotePolicy.grant(owner,project.root,'peer-host',receiverId,'project')
 expect(b.remotePolicy.granted(owner,project.root,'peer-host',receiverId)).toBe(true)
 const revoked=await settings('revoke')
 expect(revoked.status).toBe(200)
 expect(typeof (await revoked.json()).enabled).toBe('boolean')
 expect(b.remotePolicy.granted(owner,project.root,'peer-host',receiverId)).toBe(false)
 expect(await (await settings('disable')).json()).toEqual({enabled:false})
 expect(b.remotePolicy.settings().enabled).toBe(false)
 expect(await (await settings('status')).json()).toEqual({enabled:false})
})

test('remote settings checkout maps managed workspaces, lists checkouts and rotates identity',async()=>{
 const b=await setup()
 const owner=b.attachCoordinator({pane:'p',sessionId:'s',windowKey:'win',connection:crypto.randomUUID(),provider:'codex',cwd:dir!})
 const worker=b.store.createWorker({task:'Task',coordinatorId:owner.id,pane:owner.pane,cwd:dir!})
 const workerToken=crypto.randomUUID()
 b.store.createDispatch({workerId:worker.id,task:worker.task,token:workerToken})
 const path='/api/remote/settings'
 const settings=async(payload:unknown,token:string=b.hostToken,headers:Record<string,string>={})=>post(b,path,payload,token,headers)
 const project=b.remotePolicy.project(owner),managed=b.remotePolicy.workspace(project.id,false)
 const checkout=join(dir!,'checkout'),worktree=join(dir!,'worktree')
 mkdirSync(checkout,{recursive:true})
 git(checkout,['init','-q'])
 mkdirSync(worktree,{recursive:true})
 git(worktree,['init','-q',`--separate-git-dir=${join(dir!,'worktree-gitdir')}`])
 const canonicalCheckout=realpathSync(checkout),canonicalWorktree=realpathSync(worktree)
 expect((await post(b,path,{action:'checkout',project:project.id,path:checkout})).status).toBe(401)
 expect((await settings({action:'checkout',project:project.id,path:checkout},b.token)).status).toBe(403)
 expect((await settings({action:'checkout',project:project.id,path:checkout},b.hostToken,bindingHeaders(owner))).status).toBe(403)
 expect((await settings({action:'checkout',project:project.id,path:checkout},workerToken)).status).toBe(403)
 expect((await b.fetch(new Request(b.url+path+'?connection=x',{method:'POST',headers:{authorization:'Bearer '+b.hostToken,'content-type':'application/json'},body:JSON.stringify({action:'checkout',project:project.id,path:checkout})}))).status).toBe(403)
 for(const payload of [
  {action:'checkout'},
  {action:'checkout',project:project.id},
  {action:'checkout',project:project.id,path:checkout,extra:true},
  {action:'checkout',project:'relative',path:checkout},
  {action:'checkout',project:project.id,path:'relative'},
  {action:'checkout',project:project.id,path:dir!},
 ])expect((await settings(payload)).status).toBe(400)
 expect(await (await settings({action:'status'})).json()).toEqual({enabled:false})
 expect(await (await settings({action:'enable'})).json()).toEqual({enabled:true})
 const initial=b.remotePolicy.settings().receiver_id,epoch=b.remotePolicy.epoch()
 const otherHost='other-host',otherReceiver='e'.repeat(32)
 const sessionHost='session-host',sessionReceiver='f'.repeat(32)
 b.remotePolicy.grant(owner,project.root,'old-host',initial,'project')
 b.remotePolicy.grant(owner,project.root,otherHost,otherReceiver,'project')
 b.remotePolicy.grant(owner,project.root,sessionHost,sessionReceiver,'session')
 const bound=await settings({action:'checkout',project:managed,path:checkout})
 expect(bound.status).toBe(200)
 expect(await bound.json()).toEqual({enabled:true,checkouts:[{project:project.id,path:canonicalCheckout}]})
 const mapped=b.remotePolicy.settings().receiver_id
 expect(mapped).not.toBe(initial)
 expect(b.remotePolicy.epoch()).toBe(epoch)
 expect(b.remotePolicy.granted(owner,project.root,'old-host',initial)).toBe(true)
 expect(b.remotePolicy.granted(owner,project.root,'old-host',mapped)).toBe(false)
 expect(b.remotePolicy.granted(owner,project.root,otherHost,otherReceiver)).toBe(true)
 expect(b.remotePolicy.granted(owner,project.root,sessionHost,sessionReceiver)).toBe(true)
 expect(b.remotePolicy.workspace(project.id,false)).toBe(canonicalCheckout)
 expect(await (await settings({action:'status'})).json()).toEqual({enabled:true,checkouts:[{project:project.id,path:canonicalCheckout}]})
 const disabled=await (await settings({action:'disable'})).json()
 expect(disabled.enabled).toBe(false)
 expect(disabled.checkouts).toEqual([{project:project.id,path:canonicalCheckout}])
 expect(await (await settings({action:'enable'})).json()).toEqual({enabled:true,checkouts:[{project:project.id,path:canonicalCheckout}]})
 const rebound=await settings({action:'checkout',project:project.id,path:worktree})
 expect(rebound.status).toBe(200)
 expect(await rebound.json()).toEqual({enabled:true,checkouts:[{project:project.id,path:canonicalWorktree}]})
 expect(b.remotePolicy.epoch()).toBe(epoch)
 expect(b.remotePolicy.granted(owner,project.root,'old-host',initial)).toBe(true)
 expect(b.remotePolicy.granted(owner,project.root,'old-host',b.remotePolicy.settings().receiver_id)).toBe(false)
 expect(b.remotePolicy.granted(owner,project.root,otherHost,otherReceiver)).toBe(true)
 expect(b.remotePolicy.granted(owner,project.root,sessionHost,sessionReceiver)).toBe(true)
 expect(b.remotePolicy.workspace(project.id,false)).toBe(canonicalWorktree)
 const unbound=await settings({action:'checkout',project:managed,path:''})
 expect(unbound.status).toBe(200)
 expect(await unbound.json()).toEqual({enabled:true})
 expect(b.remotePolicy.epoch()).toBe(epoch)
 expect(b.remotePolicy.granted(owner,project.root,otherHost,otherReceiver)).toBe(true)
 expect(b.remotePolicy.granted(owner,project.root,sessionHost,sessionReceiver)).toBe(true)
 expect(b.remotePolicy.checkouts()).toEqual([])
 expect(b.remotePolicy.workspace(project.id,false)).toBe(managed)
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
