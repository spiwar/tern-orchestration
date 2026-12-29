import {afterEach,expect,test} from 'bun:test'
import {mkdirSync,mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'
import {RemoteWire} from '../src/remote-wire'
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
function post(b:Broker,path:string,payload:unknown,token?:string,headers:Record<string,string>={},signal?:AbortSignal){
 return b.fetch(new Request(b.url+path,{
  method:'POST',
  headers:{'content-type':'application/json',...(token?{authorization:`Bearer ${token}`}:{}),...headers},
  body:JSON.stringify(payload),signal,
 }))
}
function readerFor(b:Broker,path:string,token:string,headers:Record<string,string>={}){
 return b.fetch(new Request(b.url+path,{headers:{authorization:`Bearer ${token}`,...headers}}))
}
function remoteWireFor(b:Broker){
 const wire=Reflect.get(b,'remoteWire')
 if(!(wire instanceof RemoteWire))throw new Error('remote wire unavailable')
 return wire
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

test('remote progress is opt-in and keeps authorization failures outside the stream',async()=>{
 const b=await setup()
 const owner=b.attachCoordinator({pane:'p',sessionId:'s',windowKey:'win',connection:crypto.randomUUID(),provider:'codex'})
 const path='/api/remote/remote_job',headers=bindingHeaders(owner),accept='application/x-ndjson'
 const args={action:'wait',job_id:'j'},result={job_id:'j',status:'completed'}
 const pending=Promise.withResolvers<void>()
 let calls=0
 Reflect.set(Reflect.get(b,'remoteController'),'tool',async(binding:CoordinatorBinding,name:string,input:unknown,signal:AbortSignal,progress?:(stage:string,host:string)=>void)=>{
  calls++
  expect(binding.id).toBe(owner.id)
  expect(name).toBe('remote_job')
  expect(input).toEqual(args)
  expect(signal.aborted).toBe(false)
  if(progress){
   progress('waiting','peer')
   await pending.promise
  }
  return result
 })
 const stale=await post(b,path,args,b.token,{...bindingHeaders(owner,owner.generation+1),accept})
 expect(stale.status).toBe(409)
 expect(stale.headers.get('content-type')).toBe('application/json')
 expect((await post(b,path,args,b.hostToken,{...headers,accept})).status).toBe(403)
 expect(calls).toBe(0)
 const legacy=await post(b,path,args,b.token,headers)
 expect(legacy.headers.get('content-type')).toBe('application/json')
 expect(await legacy.json()).toEqual(result)
 const response=await post(b,path,args,b.token,{...headers,accept})
 expect(response.headers.get('content-type')).toBe(accept)
 const stream=await events(response)
 try{
  expect(await stream.next()).toEqual({progress:'waiting',host:'peer'})
  pending.resolve()
  expect(await stream.next()).toEqual({result})
  await expect(stream.next()).rejects.toThrow('Stream ended')
 }finally{pending.resolve();await stream.cancel()}
 expect(calls).toBe(2)
})

test('remote errors retain HTTP status for JSON and terminate an opted-in stream',async()=>{
 const b=await setup()
 const owner=b.attachCoordinator({pane:'p',sessionId:'s',windowKey:'win',connection:crypto.randomUUID(),provider:'codex'})
 const path='/api/remote/remote_exec',headers=bindingHeaders(owner)
 Reflect.set(Reflect.get(b,'remoteController'),'tool',async()=>{throw new Error('permission denied')})
 const legacy=await post(b,path,{},b.token,{...headers,accept:'*/*'})
 expect(legacy.status).toBe(403)
 expect(await legacy.json()).toEqual({error:'permission denied'})
 const response=await post(b,path,{},b.token,{...headers,accept:'application/x-ndjson'})
 expect(response.status).toBe(200)
 expect(await response.text()).toBe('{"error":"permission denied"}\n')
})

test('remote streams abort the tool on request abort or reader cancellation',async()=>{
 const b=await setup()
 const owner=b.attachCoordinator({pane:'p',sessionId:'s',windowKey:'win',connection:crypto.randomUUID(),provider:'codex'})
 const headers={...bindingHeaders(owner),accept:'application/x-ndjson'}
 for(const cancelReader of [true,false]){
  const request=new AbortController(),aborted=Promise.withResolvers<void>()
  Reflect.set(Reflect.get(b,'remoteController'),'tool',async(_binding:CoordinatorBinding,_name:string,_args:unknown,signal:AbortSignal,progress:(stage:string,host:string)=>void)=>{
   signal.addEventListener('abort',()=>aborted.resolve(),{once:true})
   progress('waiting','peer')
   await aborted.promise
   throw new Error('aborted')
  })
  const stream=await events(await post(b,'/api/remote/remote_job',{action:'wait',job_id:'j'},b.token,headers,request.signal))
  try{
   expect(await stream.next()).toEqual({progress:'waiting',host:'peer'})
   if(cancelReader)await stream.cancel()
   else request.abort()
   await aborted.promise
   await expect(stream.next()).rejects.toThrow('Stream ended')
  }finally{request.abort();await stream.cancel()}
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

test('remote approval tray is trusted only for host authorization header on an exact tray binding',async()=>{
 const b=await setup()
 const owner=b.attachCoordinator({pane:'p',sessionId:'s',windowKey:'win',connection:crypto.randomUUID(),provider:'codex',cwd:dir!})
 const viewer=b.attachCoordinator({pane:'v',sessionId:'s',windowKey:'win',connection:crypto.randomUUID(),provider:'codex'})
 const omp=b.attachCoordinator({pane:'o',sessionId:'os',windowKey:'owin',connection:crypto.randomUUID(),provider:'omp'})
 expect(viewer.readOnly).toBe(true)
 const query=(binding:CoordinatorBinding)=>new URLSearchParams({pane:binding.pane,windowKey:binding.windowKey,connection:binding.connection,generation:String(binding.generation)}).toString()
 const ordinary=await events(await readerFor(b,'/tray/stream?'+query(owner),b.token))
 try{
  const snap=await ordinary.next()
  expect(snap.type).toBe('snapshot')
  expect('remoteApproval' in snap).toBe(false)
  expect(b.hasRemoteApprovalTray(owner)).toBe(false)
 }finally{await ordinary.cancel()}
 const trusted1=await events(await readerFor(b,'/tray/stream',b.hostToken,{...bindingHeaders(owner),'x-tern-remote-approvals':'1'}))
 const trusted2=await events(await readerFor(b,'/tray/stream?'+query(owner),b.hostToken,{'x-tern-remote-approvals':'1'}))
 try{
  expect(await trusted1.next()).toMatchObject({type:'snapshot',remoteApproval:null})
  expect(await trusted2.next()).toMatchObject({type:'snapshot',remoteApproval:null})
  expect(b.hasRemoteApprovalTray(owner)).toBe(true)
  await trusted1.cancel()
  expect(b.hasRemoteApprovalTray(owner)).toBe(true)
 }finally{await trusted1.cancel();await trusted2.cancel()}
 expect(b.hasRemoteApprovalTray(owner)).toBe(false)
 const viewerStream=await events(await readerFor(b,'/tray/stream?'+query(viewer),b.hostToken,{'x-tern-remote-approvals':'1'}))
 try{
  expect(await viewerStream.next()).toMatchObject({type:'snapshot',remoteApproval:null})
  expect(b.hasRemoteApprovalTray(owner)).toBe(false)
  expect(b.hasRemoteApprovalTray(viewer)).toBe(true)
 }finally{await viewerStream.cancel()}
 const wrongRole=await events(await readerFor(b,'/tray/stream?'+query(owner),b.token,{'x-tern-remote-approvals':'1'}))
 try{
  const snap=await wrongRole.next()
  expect(snap.type).toBe('snapshot')
  expect('remoteApproval' in snap).toBe(false)
  expect(b.hasRemoteApprovalTray(owner)).toBe(false)
 }finally{await wrongRole.cancel()}
 const queryHost=await events(await b.fetch(new Request(b.url+'/tray/stream?token='+b.hostToken+'&'+query(owner),{headers:{'x-tern-remote-approvals':'1'}})))
 try{
  const snap=await queryHost.next()
  expect(snap.type).toBe('snapshot')
  expect('remoteApproval' in snap).toBe(false)
  expect(b.hasRemoteApprovalTray(owner)).toBe(false)
 }finally{await queryHost.cancel()}
 const ompStream=await events(await readerFor(b,'/omp/stream?'+query(omp),b.hostToken,{'x-tern-remote-approvals':'1'}))
 try{
  const snap=await ompStream.next()
  expect(snap.type).toBe('snapshot')
  expect('remoteApproval' in snap).toBe(false)
  expect(b.hasRemoteApprovalTray(omp)).toBe(false)
 }finally{await ompStream.cancel()}
})

test('remote decision route enforces host header auth, exact writable binding and payload',async()=>{
 const b=await setup()
 const owner=b.attachCoordinator({pane:'p',sessionId:'s',windowKey:'win',connection:crypto.randomUUID(),provider:'codex',cwd:dir!})
 const viewer=b.attachCoordinator({pane:'v',sessionId:'s',windowKey:'win',connection:crypto.randomUUID(),provider:'codex'})
 const other=b.attachCoordinator({pane:'p2',sessionId:'s2',windowKey:'win2',connection:crypto.randomUUID(),provider:'codex',cwd:dir!})
 const worker=b.store.createWorker({task:'Task',coordinatorId:owner.id,pane:owner.pane,cwd:dir!})
 const workerToken=crypto.randomUUID()
 b.store.createDispatch({workerId:worker.id,task:worker.task,token:workerToken})
 const wire=remoteWireFor(b)
 const query=new URLSearchParams({pane:owner.pane,windowKey:owner.windowKey,connection:owner.connection,generation:String(owner.generation)}).toString()
 await expect(wire.approve(owner,'Run test command','peer-host',dir!)).rejects.toThrow()
 const stream=await events(await readerFor(b,'/tray/stream?'+query,b.hostToken,{'x-tern-remote-approvals':'1'}))
 try{
  expect(await stream.next()).toMatchObject({type:'snapshot',remoteApproval:null})
  const pending=wire.approve(owner,'Run test command','peer-host',dir!,false)
  const settled=pending.then(v=>({ok:true as const,v}),e=>({ok:false as const,e}))
  const update=await stream.next()
  expect(update.type).toBe('update')
  expect(update.remoteApproval).toMatchObject({host:'peer-host',projectRoot:dir!,provider:'codex',detail:'Run test command',onceOnly:false})
  expect(typeof update.remoteApproval.requestId).toBe('string')
  expect(typeof update.remoteApproval.expiresAt).toBe('number')
  expect(JSON.stringify(update)).not.toContain(b.hostToken)
  const requestId=update.remoteApproval.requestId
  const decisionPath='/api/remote/decision'
  const payload={requestId,decision:'deny'}
  expect((await post(b,decisionPath,payload)).status).toBe(401)
  expect((await post(b,decisionPath,payload,b.token,bindingHeaders(owner))).status).toBe(403)
  expect((await post(b,decisionPath,payload,workerToken,bindingHeaders(owner))).status).toBe(403)
  expect((await post(b,decisionPath+'?token='+b.hostToken,payload,undefined,bindingHeaders(owner))).status).toBe(403)
  expect((await post(b,decisionPath+'?token='+b.token,payload,b.hostToken,bindingHeaders(owner))).status).toBe(403)
  expect((await post(b,decisionPath,payload,b.hostToken)).status).toBe(400)
  expect((await post(b,decisionPath,payload,b.hostToken,{'x-tern-pane':owner.pane,'x-tern-connection':owner.connection,'x-tern-generation':'bad'})).status).toBe(400)
  expect((await post(b,decisionPath,payload,b.hostToken,bindingHeaders(owner,owner.generation+1))).status).toBe(409)
  expect((await post(b,decisionPath,payload,b.hostToken,bindingHeaders(viewer))).status).toBe(403)
  expect((await post(b,decisionPath,payload,b.hostToken,bindingHeaders(other))).status).toBe(409)
  for(const bad of [null,[],{}, {requestId}, {decision:'deny'}, {requestId,decision:'deny',extra:true}, {requestId:1,decision:'deny'}, {requestId:'',decision:'deny'}])
   expect((await post(b,decisionPath,bad,b.hostToken,bindingHeaders(owner))).status).toBe(400)
  expect((await post(b,decisionPath,{requestId,decision:'bogus'},b.hostToken,bindingHeaders(owner))).status).toBe(400)
  expect((await post(b,decisionPath,{requestId:'missing',decision:'once'},b.hostToken,bindingHeaders(owner))).status).toBe(409)
  expect((await post(b,decisionPath,payload,b.hostToken,bindingHeaders(owner))).status).toBe(200)
  expect(await settled).toEqual({ok:true,v:'deny'})
  expect(await stream.next()).toMatchObject({type:'update',remoteApproval:null})
  expect(wire.approvalFor(owner)).toBeNull()
 }finally{await stream.cancel()}
})

test('once-only remote approvals reject broad decisions',async()=>{
 const b=await setup()
 const owner=b.attachCoordinator({pane:'p',sessionId:'s',windowKey:'win',connection:crypto.randomUUID(),provider:'codex',cwd:dir!})
 const wire=remoteWireFor(b)
 const query=new URLSearchParams({pane:owner.pane,windowKey:owner.windowKey,connection:owner.connection,generation:String(owner.generation)}).toString()
 const stream=await events(await readerFor(b,'/tray/stream?'+query,b.hostToken,{'x-tern-remote-approvals':'1'}))
 try{
  expect(await stream.next()).toMatchObject({type:'snapshot',remoteApproval:null})
  const pending=wire.approve(owner,'Overwrite file','peer-host',dir!,true)
  const settled=pending.then(v=>({ok:true as const,v}),e=>({ok:false as const,e}))
  const update=await stream.next()
  expect(update.remoteApproval).toMatchObject({onceOnly:true,detail:'Overwrite file'})
  const requestId=update.remoteApproval.requestId
  for(const decision of ['session','project'])
   expect((await post(b,'/api/remote/decision',{requestId,decision},b.hostToken,bindingHeaders(owner))).status).toBe(400)
  expect(wire.approvalFor(owner)).toMatchObject({requestId,onceOnly:true})
  expect((await post(b,'/api/remote/decision',{requestId,decision:'once'},b.hostToken,bindingHeaders(owner))).status).toBe(200)
  expect(await settled).toEqual({ok:true,v:'once'})
  expect(await stream.next()).toMatchObject({type:'update',remoteApproval:null})
 }finally{await stream.cancel()}
})

test('pending remote approvals cancel when the last trusted tray closes, the binding changes or grants are revoked',async()=>{
 const b=await setup()
 const owner=b.attachCoordinator({pane:'p',sessionId:'s',windowKey:'win',connection:crypto.randomUUID(),provider:'codex',cwd:dir!})
 const wire=remoteWireFor(b)
 const queryFor=(binding:CoordinatorBinding)=>new URLSearchParams({pane:binding.pane,windowKey:binding.windowKey,connection:binding.connection,generation:String(binding.generation)}).toString()
 const first=await events(await readerFor(b,'/tray/stream?'+queryFor(owner),b.hostToken,{'x-tern-remote-approvals':'1'}))
 const second=await events(await readerFor(b,'/tray/stream?'+queryFor(owner),b.hostToken,{'x-tern-remote-approvals':'1'}))
 try{
  expect(await first.next()).toMatchObject({type:'snapshot',remoteApproval:null})
  expect(await second.next()).toMatchObject({type:'snapshot',remoteApproval:null})
  const pending=wire.approve(owner,'Close test','peer-host',dir!)
  const settled=pending.then(v=>({ok:true as const,v}),e=>({ok:false as const,e}))
  expect((await first.next()).remoteApproval).toMatchObject({detail:'Close test'})
  expect((await second.next()).remoteApproval).toMatchObject({detail:'Close test'})
  await first.cancel()
  expect(b.hasRemoteApprovalTray(owner)).toBe(true)
  expect(wire.approvalFor(owner)).not.toBeNull()
  await second.cancel()
  expect((await settled).ok).toBe(false)
  expect(wire.approvalFor(owner)).toBeNull()
  expect(b.hasRemoteApprovalTray(owner)).toBe(false)
 }finally{await first.cancel();await second.cancel()}
 const changed=await events(await readerFor(b,'/tray/stream?'+queryFor(owner),b.hostToken,{'x-tern-remote-approvals':'1'}))
 try{
  expect(await changed.next()).toMatchObject({type:'snapshot',remoteApproval:null})
  const pending=wire.approve(owner,'Detach test','peer-host',dir!)
  const settled=pending.then(v=>({ok:true as const,v}),e=>({ok:false as const,e}))
  expect((await changed.next()).remoteApproval).toMatchObject({detail:'Detach test'})
  expect(b.sessions.detach({pane:owner.pane,connection:owner.connection,generation:owner.generation})).toBe(true)
  expect((await settled).ok).toBe(false)
  expect(wire.approvalFor(owner)).toBeNull()
  expect(b.hasRemoteApprovalTray(owner)).toBe(false)
 }finally{await changed.cancel()}
 const rebound=b.attachCoordinator({pane:'p3',sessionId:'s3',windowKey:'win3',connection:crypto.randomUUID(),provider:'codex',cwd:dir!})
 const revoked=await events(await readerFor(b,'/tray/stream?'+queryFor(rebound),b.hostToken,{'x-tern-remote-approvals':'1'}))
 try{
  expect(await revoked.next()).toMatchObject({type:'snapshot',remoteApproval:null})
  const pending=wire.approve(rebound,'Revoke test','peer-host',dir!)
  const settled=pending.then(v=>({ok:true as const,v}),e=>({ok:false as const,e}))
  expect((await revoked.next()).remoteApproval).toMatchObject({detail:'Revoke test'})
  expect((await post(b,'/api/remote/settings',{action:'revoke'},b.hostToken)).status).toBe(200)
  expect((await settled).ok).toBe(false)
  expect(wire.approvalFor(rebound)).toBeNull()
  expect(await revoked.next()).toMatchObject({type:'update',remoteApproval:null})
 }finally{await revoked.cancel()}
})

test('remote bridge routes forward to the headless bridge before token auth and are disabled without opt-in',async()=>{
 const b=await setup()
 expect(Reflect.get(b,'remoteHeadless')).toBeUndefined()
 expect((await b.fetch(new Request(b.url+'/api/remote/bridge/stream'))).status).toBe(404)
 expect((await b.fetch(new Request(b.url+'/api/remote/bridge/reply',{method:'POST'}))).status).toBe(404)
 const forwarded:Request[]=[]
 Reflect.set(b,'remoteHeadless',{
  request(){throw new Error('not used')},
  async close(){},
  fetch(req:Request){
   forwarded.push(req)
   return new Response('{"ok":true}',{status:200,headers:{'content-type':'application/json'}})
  },
 })
 const stream=await b.fetch(new Request(b.url+'/api/remote/bridge/stream'))
 expect(stream.status).toBe(200)
 expect(forwarded).toHaveLength(1)
 expect(new URL(forwarded[0]!.url).pathname).toBe('/api/remote/bridge/stream')
 const reply=await b.fetch(new Request(b.url+'/api/remote/bridge/reply',{method:'POST',body:'{}'}))
 expect(reply.status).toBe(200)
 expect(forwarded).toHaveLength(2)
 expect(new URL(forwarded[1]!.url).pathname).toBe('/api/remote/bridge/reply')
 expect((await b.fetch(new Request(b.url+'/api/remote/bridge/stream',{method:'POST'}))).status).toBe(405)
 expect((await b.fetch(new Request(b.url+'/api/remote/bridge/reply'))).status).toBe(405)
 expect(forwarded).toHaveLength(2)
 expect((await b.fetch(new Request(b.url+'/api/remote/settings',{method:'POST'}))).status).toBe(401)
 expect((await b.fetch(new Request(b.url+'/api/remote/reply',{method:'POST'}))).status).toBe(401)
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
