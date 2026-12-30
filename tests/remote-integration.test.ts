import {afterEach,expect,test} from 'bun:test'
import {createHash} from 'node:crypto'
import {existsSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate as nextTurn} from 'node:timers/promises'
import {Broker} from '../src/broker'
import {adaptivePollDelay} from '../src/remote-controller'
import {outputPageBytes} from '../src/remote-runner'
import type {Decision} from '../src/remote-policy'
import type {CoordinatorBinding} from '../src/types'

const autoHeader={'x-tern-remote-auto':'1'}
const runtimeFactory=()=>({async start(){},async stop(){}})
const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms))
async function until<T>(read:()=>T|undefined|false){
 for(const deadline=Date.now()+5000;Date.now()<deadline;await sleep(10)){
  const value=read();if(value)return value
 }
 throw new Error('Timed out waiting for remote state')
}

let brokers:Broker[]=[]
let dirs:string[]=[]
let closers:(()=>Promise<void>)[]=[]
afterEach(async()=>{
 try{
  for(const close of closers.splice(0).reverse())await close().catch(()=>{})
  for(const b of brokers.splice(0).reverse())await b.stop().catch(()=>{})
 }finally{
  for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true})
 }
})

type ToolResponse={status:number;body:any}
type Approval={host?:string;projectRoot?:string;provider?:string;detail:string;onceOnly?:boolean;requestId?:string;expiresAt?:number}
type RemoteApproval={requestId:string;host:string;projectRoot:string;provider:string;detail:string;onceOnly:boolean;expiresAt:number}
type PendingApproval={requestId:string;binding:CoordinatorBinding;approval:RemoteApproval}
type TrayClient={id:string;binding:CoordinatorBinding;messages:any[];waitFor:(predicate:(messages:any[])=>boolean)=>Promise<void>;approval:()=>RemoteApproval|null;close:()=>Promise<void>}

async function pair(opts:{enabled?:boolean;hosts?:string[]}={}){
 const dirA=mkdtempSync(join(tmpdir(),'orch-remote-a-'))
 const rootA=realpathSync.native(mkdtempSync(join(dirA,'root-')))
 dirs.push(dirA)
 const a=await new Broker({dataDir:dirA,quietGraceMs:5,runtimeFactory}).start()
 brokers.push(a)
 const owner=a.attachCoordinator({pane:'controller',sessionId:'chat',windowKey:'',connection:crypto.randomUUID(),provider:'codex',cwd:rootA})
 const names=opts.hosts??['b']
 const receivers:Record<string,Broker>={}
 const receiverDirs:Record<string,string>={}
 for(const name of names){
  const dir=mkdtempSync(join(tmpdir(),`orch-remote-${name}-`))
  dirs.push(dir)
  const receiver=await new Broker({dataDir:dir,quietGraceMs:5,runtimeFactory}).start()
  brokers.push(receiver)
  if(opts.enabled!==false)receiver.remotePolicy.enable(true)
  receivers[name]=receiver
  receiverDirs[name]=dir
 }
 const b=receivers[names[0]]
 const project=a.remotePolicy.project(owner)
 const roots:Record<string,string>={}
 if(opts.enabled!==false)for(const name of names)roots[name]=receivers[name].remotePolicy.workspace(project.id,true)
 const approvals:Decision[]=[]
 const details:Approval[]=[]
 const sent:any[]=[]
 const errors:unknown[]=[]
 let failExec=0
 let failRemote=0
 let holdStatus=false
 let rejectStatus=false
 let deferApproval=false
 const pendingApprovalsMap=new Map<string,PendingApproval>()
 const seenApprovals=new Set<string>()
 const trayClients=new Map<string,TrayClient>()
 const trayIds=new Map<string,Set<string>>()
 const activeApproval=new Map<string,string>()
 const primaryTray=new Map<string,TrayClient>()
 let traySeq=0
 let extraHosts:any[]=[]
 let onPayload:((payload:any)=>void|Promise<void>)|undefined
 let onResult:((payload:any,result:any)=>any)|undefined
 let closeWindow=async()=>{}
 const reply=(event:any,body:object)=>a.fetch(new Request(a.url+'/api/remote/reply',{method:'POST',headers:{authorization:'Bearer '+a.hostToken,'content-type':'application/json'},body:JSON.stringify({requestId:event.requestId,windowKey:event.windowKey,...body})}))
 const handle=async(event:any)=>{
  if(event.action==='list')return reply(event,{result:[...names.map((name,index)=>({id:index+1,name,state:'connected',kind:'remote'})),...extraHosts]})
  if(event.action!=='send'){errors.push(new Error('unexpected remote action: '+String(event.action)));return}
  sent.push(event)
  const payload=event.envelope?.body?JSON.parse(event.envelope.body):undefined
  if(onPayload&&payload)await onPayload(payload)
  if(holdStatus&&payload?.op==='status')return reply(event,{error:'remote host disconnected'})
  if(rejectStatus&&payload?.op==='status')return reply(event,{error:'operation not allowed',remote:true})
  const receiver=receivers[event.host]
  if(!receiver)return reply(event,{error:'remote host disconnected'})
  const fail=failExec>0&&payload?.op==='exec'
  if(fail)failExec--
  const failR=failRemote>0&&payload?.op==='exec'
  if(failR)failRemote--
  const envelope=payload?.op==='hello'&&payload.args?.delivery_folder
   ?{...event.envelope,body:JSON.stringify({...payload,args:{}})}
   :event.envelope
  const response=await receiver.fetch(new Request(receiver.url+'/api/remote/inbound',{method:'POST',headers:{authorization:'Bearer '+receiver.hostToken,'content-type':'application/json'},body:JSON.stringify({envelope,client:1,window:event.windowKey})}))
  const data=await response.json()
  let result:any=data
  if(response.ok&&onResult&&data&&typeof data.body==='string'){
   const inner=JSON.parse(data.body)
   result={...data,body:JSON.stringify(await onResult(payload,inner)??inner)}
  }
  if(fail)return reply(event,{error:'remote host disconnected'})
  if(failR)return reply(event,{error:'remote host disconnected',remote:true})
  return reply(event,response.ok?{result}:{error:typeof data?.error==='string'?data.error:'remote rejected',remote:true})
 }
 const openWindow=async()=>{
  const stream=await a.fetch(new Request(`${a.url}/window/stream?windowKey=${encodeURIComponent(owner.windowKey)}`,{headers:{authorization:'Bearer '+a.hostToken}}))
  if(!stream.ok)throw new Error('window stream failed')
  const reader=stream.body!.getReader(),decoder=new TextDecoder()
  const ready=Promise.withResolvers<void>()
  let stopping=false
  const pump=(async()=>{
   let buffer=''
   try{
    while(true){
     const {value,done}=await reader.read()
     if(done)break
     buffer+=decoder.decode(value,{stream:true})
     let end
     while((end=buffer.indexOf('\n'))>=0){
      const line=buffer.slice(0,end);buffer=buffer.slice(end+1)
      if(!line.trim())continue
      const event=JSON.parse(line)
      if(event.type==='snapshot'){ready.resolve();continue}
      if(event.type==='remote_request')void handle(event).catch(error=>errors.push(error))
     }
    }
   }catch(error){if(!stopping)errors.push(error)}
  })()
  await ready.promise
  closeWindow=async()=>{stopping=true;await reader.cancel().catch(()=>{});await pump.catch(()=>{})}
 }
 await openWindow()
 closers.push(()=>closeWindow())
 const reconnectWindow=async()=>{await closeWindow();await openWindow()}
 const bindingKey=(binding:CoordinatorBinding)=>[binding.id,binding.pane,binding.windowKey,binding.connection,binding.generation].join('\0')
 const bindingHeaders=(binding:CoordinatorBinding)=>({'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation)})
 const headers=(binding:CoordinatorBinding,token=a.token,override:Record<string,string>={})=>({
  authorization:'Bearer '+token,...bindingHeaders(binding),'content-type':'application/json',...override,
 })
 const decision=async(body:unknown,token:string=a.hostToken,extra:Record<string,string>={})=>{
  const response=await a.fetch(new Request(a.url+'/api/remote/decision',{method:'POST',headers:{...(token?{authorization:'Bearer '+token}:{}),'content-type':'application/json',...extra},body:JSON.stringify(body)}))
  let data:any
  try{data=await response.json()}catch{data=undefined}
  return {status:response.status,body:data}
 }
 const decide=async(binding:CoordinatorBinding,requestId:string,value:unknown)=>{
  const result=await decision({requestId,decision:value},a.hostToken,bindingHeaders(binding))
  const entry=pendingApprovalsMap.get(requestId)
  if(entry){
   pendingApprovalsMap.delete(requestId)
   const key=bindingKey(entry.binding)
   if(activeApproval.get(key)===requestId)activeApproval.delete(key)
  }
  return result
 }
 const clearTrayBinding=(key:string,id:string)=>{
  const ids=trayIds.get(key)
  if(!ids)return
  ids.delete(id)
  if(ids.size)return
  trayIds.delete(key)
  const requestId=activeApproval.get(key)
  if(requestId){activeApproval.delete(key);pendingApprovalsMap.delete(requestId)}
 }
 const handleApproval=(binding:CoordinatorBinding,key:string,value:RemoteApproval|null)=>{
  if(value===null||value===undefined){
   const requestId=activeApproval.get(key)
   if(requestId){activeApproval.delete(key);pendingApprovalsMap.delete(requestId)}
   return
  }
  if(typeof value!=='object'||typeof value.requestId!=='string'||!value.requestId){errors.push(new Error('malformed remote approval'));return}
  if(activeApproval.get(key)===value.requestId||seenApprovals.has(value.requestId))return
  seenApprovals.add(value.requestId)
  activeApproval.set(key,value.requestId)
  pendingApprovalsMap.set(value.requestId,{requestId:value.requestId,binding:{...binding},approval:value})
  details.push({host:value.host,projectRoot:value.projectRoot,provider:value.provider,detail:value.detail,onceOnly:value.onceOnly,requestId:value.requestId,expiresAt:value.expiresAt})
  if(!deferApproval){
   const choice=approvals.length?approvals.shift()!:'deny'
   void decide(binding,value.requestId,choice).catch(error=>errors.push(error))
  }
 }
 const openTray=async(binding:CoordinatorBinding):Promise<TrayClient>=>{
  const key=bindingKey(binding),id='tray-'+(++traySeq)
  const response=await a.fetch(new Request(`${a.url}/tray/stream?pane=${encodeURIComponent(binding.pane)}`,{headers:{authorization:'Bearer '+a.hostToken,...bindingHeaders(binding),'x-tern-remote-approvals':'1'}}))
  if(!response.ok||!response.body)throw new Error(`tray stream failed (${response.status})`)
  const reader=response.body.getReader(),decoder=new TextDecoder(),messages:any[]=[]
  let stopped=false,closed=false
  const pump=(async()=>{
   let buffer=''
   try{
    while(!stopped){
     const {value,done}=await reader.read()
     if(done)break
     buffer+=decoder.decode(value,{stream:true})
     let end
     while((end=buffer.indexOf('\n'))>=0){
      const line=buffer.slice(0,end);buffer=buffer.slice(end+1)
      if(!line.trim())continue
      const message=JSON.parse(line)
      messages.push(message)
      if(message.type==='snapshot'||message.type==='update')handleApproval(binding,key,message.remoteApproval??null)
     }
    }
   }catch(error){if(!stopped)errors.push(error)}
   finally{
    if(!closed){closed=true;clearTrayBinding(key,id)}
   }
  })()
  let ids=trayIds.get(key)
  if(!ids){ids=new Set();trayIds.set(key,ids)}
  ids.add(id)
  await until(()=>messages.some(message=>message.type==='snapshot'))
  const waitFor=async(predicate:(messages:any[])=>boolean)=>{await until(()=>predicate(messages))}
  const approval=()=>{
   const updates=messages.filter(message=>message.type==='snapshot'||message.type==='update')
   return (updates.at(-1)?.remoteApproval??null) as RemoteApproval|null
  }
  const close=async()=>{
   if(stopped)return
   stopped=true
   await reader.cancel().catch(()=>{})
   await pump.catch(()=>{})
   if(!closed){closed=true;clearTrayBinding(key,id)}
  }
  const client:TrayClient={id,binding,messages,waitFor,approval,close}
  trayClients.set(id,client)
  if(!primaryTray.has(key))primaryTray.set(key,client)
  closers.push(()=>close())
  return client
 }
 const ensureTray=async(binding:CoordinatorBinding)=>{
  const key=bindingKey(binding)
  if(trayIds.get(key)?.size)return
  await openTray(binding)
 }
 const closeTrays=async(binding:CoordinatorBinding)=>{
  const key=bindingKey(binding)
  const ids=[...(trayIds.get(key)??[])]
  await Promise.all(ids.map(id=>trayClients.get(id)?.close()))
 }
 const request=async(name:string,args:unknown,binding:CoordinatorBinding=owner,override:Record<string,string>={},token=a.token,signal?:AbortSignal)=>{
  if(!binding.readOnly)await ensureTray(binding).catch(()=>{})
  return a.fetch(new Request(`${a.url}/api/remote/${name}`,{method:'POST',headers:headers(binding,token,override),body:JSON.stringify(args),...(signal?{signal}:{})}))
 }
 const tool=async(...args:Parameters<typeof request>):Promise<ToolResponse>=>{
  const response=await request(...args)
  return {status:response.status,body:await response.json()}
 }
 const autoExec=(code:string,timeout_ms?:number)=>tool('remote_exec',{host:'b',argv:[process.execPath,'-e',code],cwd:roots.b,background:true,timeout_ms},owner,autoHeader)
 const stream=async(name:string,args:unknown,stages:string[],signal?:AbortSignal,override:Record<string,string>={})=>{
  const response=await request(name,args,owner,{accept:'application/x-ndjson',...override},a.token,signal)
  expect(response.headers.get('content-type')).toContain('application/x-ndjson')
  const reader=response.body!.getReader(),decoder=new TextDecoder()
  let buffer='',final
  while(true){
   const {value,done}=await reader.read()
   if(done)break
   const lines=(buffer+decoder.decode(value,{stream:true})).split('\n')
   buffer=lines.pop()!
   for(const line of lines){
    if(!line.trim())continue
    expect(final).toBeUndefined()
    const frame=JSON.parse(line)
    if('progress' in frame){
     expect(frame.host).toBe('b')
     stages.push(frame.progress)
    }else final=frame
   }
  }
  expect(buffer.trim()).toBe('')
  if(signal?.aborted)expect(final).toBeUndefined()
  else expect(final).toBeDefined()
  return final
 }
 const wakes=(id:string)=>a.store.pendingWakesForCoordinator(owner.id).filter(wake=>wake.text.includes(id))
 const payloads=(op:string)=>sent.map(event=>JSON.parse(event.envelope.body)).filter(payload=>payload.op===op)
 const sentFor=(op:string)=>sent.filter(event=>JSON.parse(event.envelope.body).op===op)
 const dispatched=(op:string)=>sentFor(op).length
 const waitJob=async(jobId:string,state='done')=>{
  let status=await tool('remote_job',{action:'status',job_id:jobId})
  for(const deadline=Date.now()+5000;status.body.state!==state&&Date.now()<deadline;status=await tool('remote_job',{action:'status',job_id:jobId}))await sleep(10)
  return status
 }
  const receiverId=opts.enabled===false?'':b.remotePolicy.settings().receiver_id
  const revoke=async()=>{
   const response=await a.fetch(new Request(a.url+'/api/remote/settings',{method:'POST',headers:{authorization:'Bearer '+a.hostToken,'content-type':'application/json'},body:JSON.stringify({action:'revoke'})}))
   if(!response.ok)throw new Error('revoke failed')
  }
  const resolveApproval=async(value:Decision)=>{
   const entry=pendingApprovalsMap.values().next().value as PendingApproval|undefined
   if(!entry)return {status:409,body:{error:'no pending approval'}}
   return decide(entry.binding,entry.requestId,value)
  }
  await openTray(owner)
  return {a,b,owner,dirA,dirB:receiverDirs[names[0]],rootA,rootB:roots.b,rootC:roots.c,project,receiverId,approvals,details,errors,tool,autoExec,stream,wakes,payloads,sentFor,dispatched,reconnectWindow,waitJob,revoke,headers,decision,decide,openTray,closeTrays,tray:(binding:CoordinatorBinding)=>primaryTray.get(bindingKey(binding)),setPayloadHook:(fn:(payload:any)=>void|Promise<void>)=>{onPayload=fn},setResultHook:(fn:(payload:any,result:any)=>any)=>{onResult=fn},setOffline:(values:string[])=>{extraHosts=values.map((name,index)=>({id:900+index,name,state:'disconnected',kind:'remote'}))},failExec:(count:number)=>{failExec=count},failExecRemote:(count:number)=>{failRemote=count},holdStatus:(hold:boolean)=>{holdStatus=hold},rejectStatus:(reject:boolean)=>{rejectStatus=reject},deferApproval:(on:boolean)=>{deferApproval=on},pendingApprovals:()=>[...pendingApprovalsMap.values()],resolveApproval}
 }

function storedState(p:{a:Broker},jobId:string){
 return p.a.store.db.query<{state:string},[string]>('SELECT state FROM remote_jobs WHERE job_id=?').get(jobId)?.state
}

test('discovers disabled then enabled receivers without manual config and resolves the project workspace',async()=>{
 const p=await pair({enabled:false})
 expect(existsSync(join(p.dirA,'remote.json'))).toBe(false)
 expect(existsSync(join(p.dirB,'remote.json'))).toBe(false)
 p.setOffline(['offline'])
 const listed=await p.tool('list_hosts',{})
 expect(listed.status).toBe(200)
 expect(listed.body.hosts.find((host:any)=>host.name==='offline')).toMatchObject({state:'disconnected',kind:'remote'})
 const disabled=listed.body.hosts.find((host:any)=>host.name==='b')
 expect(disabled).toMatchObject({state:'connected',kind:'remote',compatible:true,enabled:false,receiver_id:p.b.remotePolicy.settings().receiver_id})
 expect(disabled.workspace).toBeUndefined()
 const blocked=await p.tool('remote_exec',{host:'b',argv:[process.execPath,'-e',"console.log('blocked')"],cwd:join(p.dirB,'workspaces')})
 expect([400,403]).toContain(blocked.status)
 expect(p.details).toHaveLength(0)
 expect(p.dispatched('exec')).toBe(0)
 p.b.remotePolicy.enable(true)
 const expected=p.b.remotePolicy.workspace(p.project.id,false)
 expect(existsSync(expected)).toBe(false)
 const enabledHosts=await p.tool('list_hosts',{details:true})
 const enabled=enabledHosts.body.hosts.find((host:any)=>host.name==='b')
 expect(enabled).toMatchObject({state:'connected',kind:'remote',compatible:true,enabled:true,workspace:expected,receiver_id:p.b.remotePolicy.settings().receiver_id})
 expect(enabled.info).toBeDefined()
 expect(existsSync(expected)).toBe(false)
 expect(p.project).toMatchObject({root:p.rootA})
 expect(p.project.id).toMatch(/^[0-9a-f]{32}$/)
 p.approvals.push('once')
 const ran=await p.tool('remote_exec',{host:'b',argv:[process.execPath,'-e',"console.log('remote')"],cwd:expected})
 expect(ran.status).toBe(200)
 expect(ran.body).toMatchObject({host:'b',state:'done',exitCode:0})
 expect(ran.body.stdout).toContain('remote')
 expect(p.b.remotePolicy.workspace(p.project.id,true)).toBe(expected)
 expect(existsSync(expected)).toBe(true)
 expect(p.errors).toEqual([])
})

test('approved foreground and background execution completes once with v2 payloads',async()=>{
 const fg=[process.execPath,'-e',"console.log('remote-fg')"]
 const waitForGo="const fs=require('node:fs');while(!fs.existsSync('go.txt'))Bun.sleepSync(10);"
 const bg=[process.execPath,'-e',waitForGo+"console.log('remote-bg')"]
 const p=await pair()
 let skew=-86_400_000
 p.setResultHook((payload,result)=>{
  if(result.state!=='done')return result
  const startedAt=Date.now()+skew
  return {...result,startedAt,endedAt:startedAt+375}
 })
 expect(p.owner.windowKey).toBe('')
 const hosts=await p.tool('list_hosts',{})
 expect(hosts.status).toBe(200)
 expect(hosts.body.hosts).toEqual([expect.objectContaining({name:'b',state:'connected',kind:'remote',compatible:true,enabled:true,workspace:p.rootB,receiver_id:p.receiverId})])
 p.approvals.push('once')
 const foreground=await p.tool('remote_exec',{host:'b',argv:fg,cwd:p.rootB})
 expect(foreground.status).toBe(200)
 expect(foreground.body).toMatchObject({host:'b',state:'done',exitCode:0})
 expect(foreground.body.job_id).toMatch(/^rj_[0-9a-f]{32}$/)
 expect(foreground.body.stdout).toContain('remote-fg')
 expect(foreground.body.endedAt-foreground.body.startedAt).toBe(375)
 expect(p.wakes(foreground.body.job_id)).toHaveLength(0)
 skew=86_400_000
 expect(p.details[0]).toMatchObject({host:'b',projectRoot:p.rootA,provider:'codex',onceOnly:false})
 expect(p.details[0].detail).toContain('remote-fg')
 const hello=p.payloads('hello')[0]
 expect(hello).toMatchObject({owner:p.owner.id,op:'hello',project:p.project.id})
 expect(hello).not.toHaveProperty('approved')
 expect(hello).not.toHaveProperty('receiver_id')
 const execPayload=p.payloads('exec')[0]
 expect(execPayload).toMatchObject({owner:p.owner.id,op:'exec',project:p.project.id,receiver_id:p.receiverId})
 expect(execPayload).not.toHaveProperty('approved')
 expect(p.sentFor('exec')[0].envelope).toMatchObject({v:2,host:'b'})
 const dispatch=Promise.withResolvers<void>()
 p.deferApproval(true)
 p.setPayloadHook(payload=>{if(payload.op==='exec')return dispatch.promise})
 const background=await p.tool('remote_exec',{host:'b',argv:bg,cwd:p.rootB,background:true})
 const jobId=background.body.job_id
 let dispatchedAt:number
 try{
  expect(background.status).toBe(200)
  expect(background.body).toMatchObject({host:'b',state:'connecting'})
  await until(()=>p.pendingApprovals().length===1&&Date.now()>background.body.startedAt)
  const approvedAt=Date.now()
  expect((await p.resolveApproval('once')).status).toBe(200)
  await until(()=>p.dispatched('exec')===2)
  expect(p.payloads('exec').at(-1).args.job_id).toBe(jobId)
  const dispatching=await p.tool('remote_job',{action:'status',job_id:jobId})
  expect(dispatching.body.state).toBe('dispatching')
  dispatchedAt=dispatching.body.startedAt
  expect(dispatchedAt).toBeGreaterThanOrEqual(approvedAt)
 }finally{dispatch.resolve()}
 await until(()=>storedState(p,jobId)==='running')
 const cancelling=p.tool('remote_job',{action:'cancel',job_id:jobId})
 await until(()=>p.pendingApprovals().length===1)
 writeFileSync(join(p.rootB,'go.txt'),'go')
 const wake=await until(()=>p.wakes(jobId)[0])
 expect(p.wakes(jobId)).toHaveLength(1)
 expect(wake.text.startsWith(`[Remote job ${jobId} done on b] `)).toBe(true)
 const status=await p.tool('remote_job',{action:'status',job_id:jobId})
 expect(status.body).toMatchObject({job_id:jobId,state:'done',exitCode:0})
 expect(status.body.stdout).toContain('remote-bg')
 expect(status.body.startedAt).toBe(dispatchedAt)
 expect(status.body.endedAt).toBe(dispatchedAt+375)
 expect(p.wakes(jobId)).toHaveLength(0)
 await p.resolveApproval('once')
 expect((await cancelling).body).toEqual(status.body)
 expect(p.dispatched('cancel')).toBe(0)
 expect((await p.tool('remote_job',{action:'wait',job_id:jobId})).body).toEqual(status.body)
 expect(p.wakes(jobId)).toHaveLength(0)
 expect(p.details).toHaveLength(3)
 expect(p.errors).toEqual([])
})

test('auto releases for approval, runs once per decision and returns subsequent granted commands inline',async()=>{
 const p=await pair()
 p.deferApproval(true)
 for(const choice of ['once','session'] as const){
  const before=p.dispatched('exec')
  const pending=await p.autoExec("process.stdout.write('approved')")
  expect(pending.status).toBe(200)
  expect(pending.body).toMatchObject({host:'b',state:'awaiting_approval'})
  const {job_id}=pending.body
  expect(job_id).toMatch(/^rj_[0-9a-f]{32}$/)
  await until(()=>p.pendingApprovals().length===1)
  expect(p.dispatched('exec')).toBe(before)
  expect(p.wakes(job_id)).toHaveLength(0)
  expect((await p.resolveApproval(choice)).status).toBe(200)
  await until(()=>p.wakes(job_id)[0])
  expect(p.wakes(job_id)).toHaveLength(1)
  expect(p.dispatched('exec')).toBe(before+1)
  expect(p.payloads('exec').at(-1).args.job_id).toBe(job_id)
  expect((await p.tool('remote_job',{action:'wait',job_id})).body).toMatchObject({job_id,state:'done',exitCode:0,stdout:'approved'})
 }
 const quick=await p.autoExec("process.stdout.write('ok')")
 expect(quick.body).toMatchObject({state:'done',exitCode:0,stdout:'ok'})
 const argv=[process.execPath,'-e',"process.stdout.write('out');process.stderr.write('err');process.exitCode=7"]
 const args={host:'b',argv,cwd:p.rootB,background:true,client_request_id:'quick'}
 const stages:string[]=[]
 const {result}=await p.stream('remote_exec',args,stages,undefined,autoHeader)
 expect(stages).toEqual(['connecting'])
 expect(result).toMatchObject({host:'b',state:'failed',exitCode:7,stdout:'out',stderr:'err'})
 expect((await p.tool('remote_exec',args,p.owner,autoHeader)).body).toEqual(result)
 expect(p.dispatched('exec')).toBe(4)
 expect(p.details).toHaveLength(2)
 const wakes=p.a.store.db.query<{text:string},[string]>('SELECT text FROM wakes WHERE coordinatorId=?').all(p.owner.id)
 for(const id of [quick.body.job_id,result.job_id]){
  expect(id).toMatch(/^rj_[0-9a-f]{32}$/)
  expect(wakes.some(wake=>wake.text.includes(id))).toBe(false)
 }
 expect(p.errors).toEqual([])
})

test('auto releases a running command one second before its timeout and wakes once for that job',async()=>{
 const p=await pair()
 p.a.remotePolicy.grant(p.owner,p.project.root,'b',p.receiverId,'session')
 const code="while(!require('node:fs').existsSync('go.txt'))Bun.sleepSync(10);process.stdout.write('finished')"
 const start=performance.now()
 const receipt=await p.autoExec(code,1500)
 const elapsed=performance.now()-start
 const {job_id}=receipt.body
 try{
  expect(receipt.body).toMatchObject({state:'running',timeout_ms:1500})
  expect(elapsed).toBeGreaterThanOrEqual(450)
  expect(elapsed).toBeLessThan(1500)
  expect(p.wakes(job_id)).toHaveLength(0)
 }finally{writeFileSync(join(p.rootB,'go.txt'),'go')}
 const wake=await until(()=>p.wakes(job_id)[0])
 expect(wake.text).toContain(`[Remote job ${job_id} done on b]`)
 expect(p.wakes(job_id)).toEqual([wake])
 expect((await p.tool('remote_job',{action:'wait',job_id})).body).toMatchObject({job_id,state:'done',exitCode:0,stdout:'finished'})
 expect(p.wakes(job_id)).toHaveLength(0)
 expect(p.payloads('exec').map(payload=>payload.args.job_id)).toEqual([job_id])
 expect(p.errors).toEqual([])
})

test('auto expiry recovers a completed job before its running acknowledgement arrives',async()=>{
 const p=await pair()
 p.a.remotePolicy.grant(p.owner,p.project.root,'b',p.receiverId,'session')
 const accepted=Promise.withResolvers<string>(),ack=Promise.withResolvers<void>()
 p.setResultHook(async(payload,result)=>{
  if(payload.op==='exec'){
   accepted.resolve(result.state)
   await ack.promise
  }
 })
 const request=p.autoExec("process.stdout.write('recovered')",1500)
 try{
  expect(await accepted.promise).toBe('running')
  const {body:{job_id,state}}=await request
  expect(state).toBe('dispatching')
  const wake=await until(()=>p.wakes(job_id)[0])
  expect(wake.text).toContain(`[Remote job ${job_id} done on b]`)
  expect(p.wakes(job_id)).toEqual([wake])
  const status=await p.tool('remote_job',{action:'status',job_id})
  expect(status.body).toMatchObject({job_id,state:'done',exitCode:0,stdout:'recovered'})
  expect((await p.tool('remote_job',{action:'wait',job_id})).body).toEqual(status.body)
  ack.resolve()
  await nextTurn()
  expect(storedState(p,job_id)).toBe('done')
  expect(p.wakes(job_id)).toHaveLength(0)
  expect(p.payloads('exec').map(payload=>payload.args.job_id)).toEqual([job_id])
  expect(p.errors).toEqual([])
 }finally{ack.resolve()}
})

test('interrupted auto dispatch survives early unknown job probes until definitive rejection',async()=>{
 const p=await pair()
 p.a.remotePolicy.grant(p.owner,p.project.root,'b',p.receiverId,'session')
 const dispatch=Promise.withResolvers<void>()
 p.setPayloadHook(payload=>{if(payload.op==='exec')return dispatch.promise})
 const request=p.autoExec('console.log(1)')
 try{
  await until(()=>p.dispatched('exec')===1)
  expect((await p.tool('interrupt',{sessionId:p.owner.sessionId})).body).toEqual({ok:true})
  const {body:{job_id,state}}=await request
  expect(state).toBe('dispatching')
  const before=p.dispatched('status')
  expect((await p.tool('remote_job',{action:'status',job_id})).body).toMatchObject({job_id,state})
  expect(p.dispatched('status')).toBeGreaterThan(before)
  const stages:string[]=[],probes=p.dispatched('status')
  const wait=p.stream('remote_job',{action:'wait',job_id},stages)
  await until(()=>stages.includes('waiting')&&p.dispatched('status')>probes)
  await p.tool('interrupt',{sessionId:p.owner.sessionId})
  expect((await wait).result).toMatchObject({job_id,wait_interrupted:true})
  expect(p.wakes(job_id)).toHaveLength(0)
  p.b.remotePolicy.enable(false)
  dispatch.resolve()
  await until(()=>p.wakes(job_id)[0])
  expect(p.wakes(job_id)).toHaveLength(1)
  expect((await p.tool('remote_job',{action:'wait',job_id})).body).toMatchObject({job_id,state:'failed',error:'remote execution rejected'})
  expect(p.dispatched('exec')).toBe(1)
  expect(p.errors).toEqual([])
 }finally{dispatch.resolve()}
})

test('auto approval denial and expiry wake with the reason without executing',async()=>{
 const p=await pair()
 p.deferApproval(true)
 const previous=process.env.TERN_ORCH_REMOTE_TIMEOUT_MS
 try{
  for(const reason of ['remote execution approval denied','remote approval timed out']){
   if(reason==='remote approval timed out')process.env.TERN_ORCH_REMOTE_TIMEOUT_MS='400'
   const {body:{job_id,state}}=await p.autoExec('console.log(1)')
   expect(state).toBe('awaiting_approval')
   await until(()=>p.pendingApprovals().length===1)
   if(reason==='remote execution approval denied')expect((await p.resolveApproval('deny')).status).toBe(200)
   const wake=await until(()=>p.wakes(job_id)[0])
   expect(wake.text).toContain(reason)
   expect(p.wakes(job_id)).toEqual([wake])
   expect((await p.tool('remote_job',{action:'status',job_id})).body).toMatchObject({job_id,state:'failed',error:reason})
  }
 }finally{
  if(previous===undefined)delete process.env.TERN_ORCH_REMOTE_TIMEOUT_MS
  else process.env.TERN_ORCH_REMOTE_TIMEOUT_MS=previous
 }
 expect(p.dispatched('exec')).toBe(0)
 expect(p.errors).toEqual([])
})

test('background receipt precedes hello and cancelling the approval prevents dispatch',async()=>{
 const p=await pair()
 p.deferApproval(true)
 const hello=Promise.withResolvers<void>()
 p.setPayloadHook(payload=>{if(payload.op==='hello')return hello.promise})
 const request=new AbortController()
 const {body:{job_id}}=await p.tool('remote_exec',{host:'b',argv:[process.execPath,'-e','console.log(1)'],cwd:p.rootB,background:true},p.owner,{},p.a.token,request.signal)
 try{
  expect(job_id).toMatch(/^rj_[0-9a-f]{32}$/)
  request.abort()
  await until(()=>p.dispatched('hello')===1)
  expect(storedState(p,job_id)).toBe('connecting')
  expect((await p.tool('remote_job',{action:'list'})).body.jobs).toEqual([expect.objectContaining({job_id,state:'connecting'})])
  expect(p.details).toHaveLength(0)
 }finally{hello.resolve()}
 const entry=await until(()=>p.pendingApprovals()[0])
 const pending=await p.tool('remote_job',{action:'status',job_id})
 expect(pending.body).toMatchObject({job_id,state:'awaiting_approval'})
 const tray=p.tray(p.owner)!
 await tray.waitFor(messages=>messages.some(message=>message.remoteJobs?.some((job:any)=>job.id===job_id&&job.remoteStage==='awaiting_approval'&&job.status==='paused'&&job.cancellable)))
 const output=await p.tool('remote_job',{action:'output',job_id})
 expect(output.body).toMatchObject({job_id,text:'',has_more:false})
 expect(p.dispatched('output')).toBe(0)
 expect(p.dispatched('status')).toBe(0)
 const cancelled=await p.tool('remote_job',{action:'cancel',job_id})
 expect(cancelled.body).toMatchObject({job_id,state:'cancelled'})
 await until(()=>p.pendingApprovals().length===0)
 expect([400,403,404,409]).toContain((await p.decide(p.owner,entry.requestId,'once')).status)
 expect((await p.tool('remote_job',{action:'wait',job_id})).body).toEqual(cancelled.body)
 expect(p.dispatched('exec')).toBe(0)
 expect(p.dispatched('cancel')).toBe(0)
 expect(p.wakes(job_id)).toHaveLength(0)
 expect(p.errors).toEqual([])
})

test('aborting a pending wait leaves approval intact and denial wakes exactly once',async()=>{
 const p=await pair()
 p.deferApproval(true)
 const {body:{job_id}}=await p.tool('remote_exec',{host:'b',argv:[process.execPath,'-e','console.log(1)'],cwd:p.rootB,background:true})
 const entry=await until(()=>p.pendingApprovals()[0])
 const abort=new AbortController(),stages:string[]=[]
 const waiting=p.stream('remote_job',{action:'wait',job_id},stages,abort.signal)
 await until(()=>stages.includes('waiting'))
 abort.abort()
 await waiting
 expect(storedState(p,job_id)).toBe('awaiting_approval')
 expect(p.pendingApprovals()).toEqual([entry])
 expect((await p.resolveApproval('deny')).status).toBe(200)
 const wake=await until(()=>p.wakes(job_id)[0])
 expect(wake.text).toContain(`[Remote job ${job_id} failed on b]`)
 const listed=await p.tool('remote_job',{action:'list'})
 expect(listed.body.jobs).toEqual([expect.objectContaining({job_id,state:'failed',error:'remote execution approval denied'})])
 expect(p.wakes(job_id)).toEqual([wake])
 expect((await p.tool('remote_job',{action:'wait',job_id})).body).toEqual(listed.body.jobs[0])
 expect(p.wakes(job_id)).toHaveLength(0)
 expect(p.dispatched('exec')).toBe(0)
 expect(p.dispatched('cancel')).toBe(0)
 expect(p.errors).toEqual([])
})

test('cancelling during post-approval hello prevents dispatch and a session grant',async()=>{
 const p=await pair()
 const recheck=Promise.withResolvers<void>()
 let hellos=0,replies=0
 p.setPayloadHook(payload=>{if(payload.op==='hello'&&++hellos===2)return recheck.promise})
 p.setResultHook(payload=>{if(payload.op==='hello')replies++})
 p.approvals.push('session')
 const {body:{job_id}}=await p.tool('remote_exec',{host:'b',argv:[process.execPath,'-e','console.log(1)'],cwd:p.rootB,background:true})
 try{
  await until(()=>hellos===2)
  expect(p.details).toHaveLength(1)
  const cancelled=await p.tool('remote_job',{action:'cancel',job_id})
  expect(cancelled.body).toMatchObject({job_id,state:'cancelled'})
 }finally{recheck.resolve()}
 await until(()=>replies===2)
 expect((await p.tool('remote_job',{action:'status',job_id})).body.state).toBe('cancelled')
 expect(p.a.remotePolicy.granted(p.owner,p.project.root,'b',p.receiverId)).toBe(false)
 expect(p.dispatched('exec')).toBe(0)
 expect(p.dispatched('cancel')).toBe(0)
 expect(p.wakes(job_id)).toHaveLength(0)
 expect(p.errors).toEqual([])
})

test('unknown job on cancel does not mask a delayed execution rejection or duplicate the failure wake',async()=>{
 const p=await pair()
 const dispatch=Promise.withResolvers<void>()
 p.setPayloadHook(payload=>{if(payload.op==='exec')return dispatch.promise})
 p.approvals.push('once','once')
 const {body:{job_id}}=await p.tool('remote_exec',{host:'b',argv:[process.execPath,'-e','console.log(1)'],cwd:p.rootB,background:true})
 try{
  await until(()=>p.dispatched('exec')===1)
  const cancelled=await p.tool('remote_job',{action:'cancel',job_id})
  expect(cancelled.body).toMatchObject({job_id,state:'unknown'})
  expect(p.payloads('cancel')[0].args.job_id).toBe(job_id)
  expect(p.wakes(job_id)).toHaveLength(0)
  p.b.remotePolicy.enable(false)
 }finally{dispatch.resolve()}
 const wake=await until(()=>p.wakes(job_id)[0])
 expect(wake.text).toContain(`[Remote job ${job_id} failed on b]`)
 expect(p.wakes(job_id)).toEqual([wake])
 const failed=await p.tool('remote_job',{action:'wait',job_id})
 expect(failed.body).toMatchObject({job_id,state:'failed',error:'remote execution rejected'})
 expect((await p.tool('remote_job',{action:'status',job_id})).body).toEqual(failed.body)
 expect(p.wakes(job_id)).toHaveLength(0)
 expect(p.dispatched('exec')).toBe(1)
 expect(p.errors).toEqual([])
})

test('aborting a wait leaves the job running and another wait returns terminal status',async()=>{
 const p=await pair()
 p.approvals.push('once')
 const script="while(!require('node:fs').existsSync('go.txt'))Bun.sleepSync(10);process.stdout.write('completed')"
 const started=await p.tool('remote_exec',{host:'b',argv:[process.execPath,'-e',script],cwd:p.rootB,background:true})
 expect(started.body.state).toBe('connecting')
 const job_id=started.body.job_id
 await until(()=>storedState(p,job_id)==='running')
 const args={action:'wait',job_id}
 const abort=new AbortController()
 const before=p.dispatched('status')
 const pending=p.tool('remote_job',args,p.owner,{},p.a.token,abort.signal)
 try{
  await until(()=>p.dispatched('status')>before)
  abort.abort()
  const aborted=await pending
  expect(aborted.body.error).toMatch(/abort/i)
  expect(p.dispatched('cancel')).toBe(0)
  expect((await p.tool('remote_job',{action:'status',job_id})).body.state).toBe('running')
  const stages:string[]=[]
  let settled=false
  const waiting=p.stream('remote_job',args,stages).finally(()=>{settled=true})
  await until(()=>stages.includes('waiting'))
  expect(settled).toBe(false)
  writeFileSync(join(p.rootB,'go.txt'),'go')
  const {result}=await waiting
  expect(result).toMatchObject({job_id,host:'b',state:'done',exitCode:0,stdout:'completed'})
  expect(p.wakes(job_id)).toHaveLength(0)
  expect((await p.tool('remote_job',{action:'status',job_id})).body).toEqual(result)
 }finally{
  abort.abort()
  if(!existsSync(join(p.rootB,'go.txt')))writeFileSync(join(p.rootB,'go.txt'),'go')
 }
 expect(p.errors).toEqual([])
})

test('list and partial output preserve one completion wake until terminal wait or cancel',async()=>{
 const p=await pair()
 p.approvals.push('session')
 for(const action of ['wait','cancel']){
  const argv=[process.execPath,'-e',`process.stdout.write('x'.repeat(${outputPageBytes+1}))`]
  const {body:{job_id}}=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB,background:true})
  const wake=await until(()=>p.wakes(job_id)[0])
  const listed=await p.tool('remote_job',{action:'list'})
  expect(listed.body.jobs).toContainEqual(expect.objectContaining({job_id,state:'done'}))
  const page=await p.tool('remote_job',{action:'output',job_id})
  expect(page.body.has_more).toBe(true)
  expect(p.wakes(job_id)).toEqual([wake])
  const terminal=await p.tool('remote_job',{action,job_id})
  expect(terminal.body).toMatchObject({job_id,state:'done',exitCode:0})
  expect(p.wakes(job_id)).toHaveLength(0)
 }
 expect(p.errors).toEqual([])
})

test('streams pending approval and execution, scopes env to one process and compares retries on both brokers',async()=>{
 const p=await pair()
 const env={REMOTE_TEST_Z:'two "words"',REMOTE_TEST_A:'one'}
 const sorted={REMOTE_TEST_A:env.REMOTE_TEST_A,REMOTE_TEST_Z:env.REMOTE_TEST_Z}
 const changed={...env,REMOTE_TEST_A:'changed'}
 const inherited=JSON.stringify([process.env.REMOTE_TEST_A,process.env.REMOTE_TEST_Z])
 const argv=[process.execPath,'-e',"process.stdout.write(JSON.stringify([process.env.REMOTE_TEST_A,process.env.REMOTE_TEST_Z]))"]
 const command={host:'b',argv,cwd:p.rootB}
 const args={...command,client_request_id:'env',env}
 p.deferApproval(true)
 const stages:string[]=[]
 const pending=p.stream('remote_exec',args,stages)
 await until(()=>p.pendingApprovals().length===1&&stages.includes('awaiting_approval'))
 expect(stages).toEqual(['connecting','awaiting_approval'])
 expect(p.details[0].detail).toContain(JSON.stringify(sorted))
 expect(p.dispatched('exec')).toBe(0)
 await p.resolveApproval('session')
 p.deferApproval(false)
 const {result}=await pending
 expect(stages).toEqual(['connecting','awaiting_approval','executing'])
 expect(result).toMatchObject({state:'done',exitCode:0,stdout:JSON.stringify(Object.values(sorted))})
 expect((await p.tool('remote_exec',{...args,env:sorted})).body.job_id).toBe(result.job_id)
 const conflict=await p.stream('remote_exec',{...args,env:changed},[])
 expect(conflict).toEqual({error:'client_request_id conflict'})
 expect(p.dispatched('exec')).toBe(1)
 const replay=async(overrides:Record<string,string>)=>{
  const payload=p.payloads('exec')[0]
  payload.args.env=overrides
  const envelope={...p.sentFor('exec')[0].envelope,requestId:crypto.randomUUID(),body:JSON.stringify(payload)}
  return p.b.fetch(new Request(p.b.url+'/api/remote/inbound',{method:'POST',headers:{authorization:'Bearer '+p.b.hostToken,'content-type':'application/json'},body:JSON.stringify({envelope,client:1,window:p.owner.windowKey})}))
 }
 expect((await replay(env)).ok).toBe(true)
 const rejected=await replay(changed)
 expect(rejected.status).toBe(400)
 expect((await rejected.json()).error).toContain('different request')
 const granted:string[]=[]
 const plain={...command,client_request_id:'plain'}
 const next=await p.stream('remote_exec',plain,granted)
 expect(granted).toEqual(['connecting','executing'])
 expect(next.result.stdout).toBe(inherited)
 expect((await p.tool('remote_exec',{...plain,env:{}})).body.job_id).toBe(next.result.job_id)
 expect(p.details).toHaveLength(1)
 expect(p.errors).toEqual([])
})

test('approval once and session grants expire on reattach',async()=>{
 const argv=[process.execPath,'-e',"console.log('scope')"]
 const p=await pair()
 p.approvals.push('once')
 const first=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB})
 expect(first.status).toBe(200)
 expect(p.details).toHaveLength(1)
 const second=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB})
 expect([400,403]).toContain(second.status)
 expect(p.details).toHaveLength(2)
 expect(p.dispatched('exec')).toBe(1)
 p.approvals.push('session')
 const sessionFirst=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB})
 expect(sessionFirst.status).toBe(200)
 const approvalsAfterSession=p.details.length
 const sessionSecond=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB})
 expect(sessionSecond.status).toBe(200)
 expect(p.details).toHaveLength(approvalsAfterSession)
 p.a.coordinators.detach({pane:p.owner.pane,connection:p.owner.connection,generation:p.owner.generation})
 const reattached=p.a.attachCoordinator({pane:p.owner.pane,sessionId:'chat',windowKey:'',connection:crypto.randomUUID(),provider:'codex',cwd:p.rootA})
 p.approvals.push('once')
 const afterReattach=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB},reattached)
 expect(afterReattach.status).toBe(200)
 expect(p.details).toHaveLength(approvalsAfterSession+1)
 expect(p.errors).toEqual([])
})

test('project grants cover remote overwrites while explicit local overwrites stay once only',async()=>{
 const argv=[process.execPath,'-e',"console.log('project')"]
 const p=await pair({hosts:['b','c']})
 const otherRoot=realpathSync.native(mkdtempSync(join(p.dirA,'other-')))
 p.approvals.push('project')
 const first=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB})
 expect(first.status).toBe(200)
 expect(p.details).toHaveLength(1)
 expect(p.details[0]).toMatchObject({host:'b',projectRoot:p.rootA,onceOnly:false})
 const sameProject=p.a.attachCoordinator({pane:'other',sessionId:'other-chat',windowKey:'',connection:crypto.randomUUID(),provider:'codex',cwd:p.rootA})
 const shared=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB},sameProject)
 expect(shared.status).toBe(200)
 expect(p.details).toHaveLength(1)
 const otherProject=p.a.attachCoordinator({pane:'elsewhere',sessionId:'elsewhere',windowKey:'',connection:crypto.randomUUID(),provider:'codex',cwd:otherRoot})
 const otherWorkspace=p.b.remotePolicy.workspace(p.a.remotePolicy.project(otherProject).id,true)
 const crossProject=await p.tool('remote_exec',{host:'b',argv,cwd:otherWorkspace},otherProject)
 expect([400,403]).toContain(crossProject.status)
 expect(p.details).toHaveLength(2)
 const crossHost=await p.tool('remote_exec',{host:'c',argv,cwd:p.rootC})
 expect([400,403]).toContain(crossHost.status)
 expect(p.details).toHaveLength(3)
 const otherProvider=p.a.attachCoordinator({pane:'claude',sessionId:'claude-chat',windowKey:'',connection:crypto.randomUUID(),provider:'claude',cwd:p.rootA})
 const crossProvider=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB},otherProvider)
 expect(crossProvider.status).toBe(200)
 expect(p.details).toHaveLength(3)
 const otherHarnessHost=await p.tool('remote_exec',{host:'c',argv,cwd:p.rootC},otherProvider)
 expect([400,403]).toContain(otherHarnessHost.status)
 expect(p.details).toHaveLength(4)
 p.b.remotePolicy.enable(false)
 p.b.remotePolicy.enable(true)
 expect(p.b.remotePolicy.settings().receiver_id).not.toBe(p.receiverId)
 const rotated=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB})
 expect([400,403]).toContain(rotated.status)
 expect(p.details).toHaveLength(5)
 p.approvals.push('project')
 const regrant=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB})
 expect(regrant.status).toBe(200)
 const source=join(p.rootA,'source.txt')
 writeFileSync(source,'new')
 const upload=await p.tool('remote_transfer',{source:{host:'local',path:source},destination:{host:'b',path:join(p.rootB,'fresh.txt')}})
 expect(upload.status).toBe(200)
 expect(p.details).toHaveLength(6)
 const existing=join(p.rootB,'existing.txt')
 writeFileSync(existing,'old')
 const overwriteArgs={source:{host:'local',path:source},destination:{host:'b',path:existing},overwrite:true}
 const remoteOverwrite=await p.tool('remote_transfer',overwriteArgs)
 expect(remoteOverwrite.status).toBe(200)
 expect(p.details).toHaveLength(6)
 expect(readFileSync(existing,'utf8')).toBe('new')
 const localDestination=join(p.rootA,'local-existing.txt')
 writeFileSync(localDestination,'local-old')
 const remoteSource=join(p.rootB,'download-source.txt')
 writeFileSync(remoteSource,'remote-new')
 const downloadArgs={source:{host:'b',path:remoteSource},destination:{host:'local',path:localDestination},overwrite:true}
 const beforeDownload=p.details.length
 const downloadOverwrite=await p.tool('remote_transfer',downloadArgs)
 expect([400,403]).toContain(downloadOverwrite.status)
 expect(p.details).toHaveLength(beforeDownload+1)
 expect(p.details.at(-1)).toMatchObject({host:'b',projectRoot:p.rootA,onceOnly:true})
 expect(p.details.at(-1)?.detail).toContain('Overwrite local file')
 expect(readFileSync(localDestination,'utf8')).toBe('local-old')
 p.approvals.push('once')
 const downloaded=await p.tool('remote_transfer',downloadArgs)
 expect(downloaded.status).toBe(200)
 expect(readFileSync(localDestination,'utf8')).toBe('remote-new')
 const beforeSecond=p.details.length
 const secondDownload=await p.tool('remote_transfer',downloadArgs)
 expect([400,403]).toContain(secondDownload.status)
 expect(p.details).toHaveLength(beforeSecond+1)
 expect(p.details.at(-1)).toMatchObject({onceOnly:true})
 expect(p.errors).toEqual([])
})

test('keeps old jobs pinned to their receiver after target rotation',async()=>{
 const waitForGo="const fs=require('node:fs');while(!fs.existsSync('go.txt'))Bun.sleepSync(10);"
 const argv=[process.execPath,'-e',waitForGo+"console.log('pinned')"]
 const p=await pair()
 p.failExecRemote(1)
 p.approvals.push('once')
 const dropped=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB,background:true,client_request_id:'stale-target'})
 expect(dropped.status).toBe(200)
 expect(dropped.body).toMatchObject({host:'b',state:'connecting'})
 const jobId=dropped.body.job_id
 expect(jobId).toMatch(/^rj_[0-9a-f]{32}$/)
 await until(()=>storedState(p,jobId)==='unknown')
 const oldReceiver=p.receiverId
 p.b.remotePolicy.enable(false)
 p.b.remotePolicy.enable(true)
 const newReceiver=p.b.remotePolicy.settings().receiver_id
 expect(newReceiver).not.toBe(oldReceiver)
 const status=await p.tool('remote_job',{action:'status',job_id:jobId})
 expect([400,403,409]).toContain(status.status)
 const output=await p.tool('remote_job',{action:'output',job_id:jobId})
 expect([400,403,409]).toContain(output.status)
 const cancel=await p.tool('remote_job',{action:'cancel',job_id:jobId})
 expect([400,403,409]).toContain(cancel.status)
 expect(p.dispatched('cancel')).toBe(0)
 expect(p.payloads('status').every(payload=>payload.receiver_id===oldReceiver)).toBe(true)
 expect(p.payloads('output').every(payload=>payload.receiver_id===oldReceiver)).toBe(true)
 expect(p.payloads('status').some(payload=>payload.receiver_id===newReceiver)).toBe(false)
 const retry=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB,background:true,client_request_id:'stale-target'})
 expect(retry.status).toBe(200)
 expect(retry.body.job_id).toBe(jobId)
 expect(p.dispatched('exec')).toBe(1)
 p.approvals.push('once')
 const fresh=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB,background:true})
 expect(fresh.status).toBe(200)
 expect(fresh.body.job_id).not.toBe(jobId)
 await until(()=>storedState(p,fresh.body.job_id)==='running')
 expect(p.payloads('exec').at(-1)).toMatchObject({receiver_id:newReceiver,project:p.project.id})
 expect(p.payloads('exec').at(-1)).not.toHaveProperty('approved')
 writeFileSync(join(p.rootB,'go.txt'),'go')
 const done=await p.waitJob(fresh.body.job_id)
 expect(done.body).toMatchObject({job_id:fresh.body.job_id,state:'done',exitCode:0})
 expect(p.errors).toEqual([])
})

test('rejects unapproved, out-of-scope, stale, read-only, worker, foreign and disabled calls',async()=>{
 const argv=[process.execPath,'-e',"console.log('denied')"]
 const p=await pair()
 p.approvals.push('deny')
 const denied=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB})
 expect([400,403]).toContain(denied.status)
 expect(p.dispatched('exec')).toBe(0)
 expect(p.details).toHaveLength(1)

 const viewer=p.a.attachCoordinator({pane:'viewer',sessionId:'chat',windowKey:p.owner.windowKey,connection:crypto.randomUUID(),provider:'codex',cwd:p.rootA})
 expect(viewer.readOnly).toBe(true)
 const readOnly=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB},viewer)
 expect(readOnly.status).toBe(403)

 const worker=p.a.store.createWorker({task:'Worker',coordinatorId:p.owner.id,pane:p.owner.pane,cwd:p.rootA})
 const workerToken=crypto.randomUUID()
 p.a.store.createDispatch({workerId:worker.id,task:worker.task,token:workerToken})
 const asWorker=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB},p.owner,{},workerToken)
 expect(asWorker.status).toBe(403)

 const asHost=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB},p.owner,{},p.a.hostToken)
 expect(asHost.status).toBe(403)

 const stale=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB},p.owner,{'x-tern-generation':String(p.owner.generation+1)})
 expect(stale.status).toBe(409)

 const unknownHost=await p.tool('remote_exec',{host:'missing',argv,cwd:p.rootB})
 expect([400,403]).toContain(unknownHost.status)

 for(const cwd of ['relative/path',join(p.rootB,'..')]){
  const outside=await p.tool('remote_exec',{host:'b',argv,cwd})
  expect([400,403]).toContain(outside.status)
 }
 expect(p.details).toHaveLength(1)
 expect(p.dispatched('exec')).toBe(0)

 const statusesBeforeForeign=p.dispatched('status')
 const foreign=await p.tool('remote_job',{action:'status',job_id:'rj_'+'0'.repeat(32)})
 expect([400,403,404]).toContain(foreign.status)
 expect(p.dispatched('status')).toBe(statusesBeforeForeign)
 p.approvals.push('once')
 const owned=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB})
 expect(owned.status).toBe(200)
 const other=p.a.attachCoordinator({pane:'other',sessionId:'other-chat',windowKey:p.owner.windowKey,connection:crypto.randomUUID(),provider:'codex',cwd:p.rootA})
 const statusesBeforeOwnership=p.dispatched('status')
 for(const action of ['status','wait']){
  const foreignJob=await p.tool('remote_job',{action,job_id:owned.body.job_id},other)
  expect([400,403,404]).toContain(foreignJob.status)
 }
 expect(p.dispatched('status')).toBe(statusesBeforeOwnership)

 const asCoordinator=await p.a.fetch(new Request(p.a.url+'/api/remote/settings',{method:'POST',headers:{authorization:'Bearer '+p.a.token,'content-type':'application/json'},body:JSON.stringify({action:'status'})}))
 expect(asCoordinator.status).toBe(403)
 const asWindow=await p.a.fetch(new Request(p.a.url+'/api/remote/settings',{method:'POST',headers:{authorization:'Bearer '+p.a.hostToken,'x-tern-connection':'window','content-type':'application/json'},body:JSON.stringify({action:'status'})}))
 expect(asWindow.status).toBe(403)
 const settings=await p.a.fetch(new Request(p.a.url+'/api/remote/settings',{method:'POST',headers:{authorization:'Bearer '+p.a.hostToken,'content-type':'application/json'},body:JSON.stringify({action:'status'})}))
 expect(settings.status).toBe(200)
 expect(await settings.json()).toEqual({enabled:false})
 expect(p.errors).toEqual([])
})

test('dedups client requests and reconciles interrupted background jobs across reconnect with full logs',async()=>{
 const script="const fs=require('node:fs');fs.writeFileSync('ran.txt',(fs.existsSync('ran.txt')?fs.readFileSync('ran.txt','utf8'):'')+'x\\n');console.log('ran')"
 const argv=[process.execPath,'-e',script]
 const waitForGo="const fs=require('node:fs');while(!fs.existsSync('go.txt'))Bun.sleepSync(10);"
 const bg=[process.execPath,'-e',waitForGo+"fs.writeFileSync('bg.txt','done');console.log('bg')"]
 const p=await pair()
 p.approvals.push('once')
 const first=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB,client_request_id:'dedup'})
 expect(first.status).toBe(200)
 expect(first.body).toMatchObject({state:'done',exitCode:0})
 const second=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB,client_request_id:'dedup'})
 expect(second.status).toBe(200)
 expect(second.body.job_id).toBe(first.body.job_id)
 expect(readFileSync(join(p.rootB,'ran.txt'),'utf8')).toBe('x\n')
 expect(p.dispatched('exec')).toBe(1)
 expect(p.details).toHaveLength(1)
 const mismatch=await p.tool('remote_exec',{host:'b',argv:bg,cwd:p.rootB,client_request_id:'dedup'})
 expect([400,403]).toContain(mismatch.status)
 expect(mismatch.body.job_id).toBeUndefined()
 expect(p.dispatched('exec')).toBe(1)

 p.holdStatus(true)
 p.failExec(1)
 p.approvals.push('once')
 const dropped=await p.tool('remote_exec',{host:'b',argv:bg,cwd:p.rootB,background:true,client_request_id:'reconnect'})
 expect(dropped.status).toBe(200)
 expect(dropped.body).toMatchObject({host:'b',state:'connecting'})
 const jobId=dropped.body.job_id
 expect(jobId).toMatch(/^rj_[0-9a-f]{32}$/)
 await until(()=>storedState(p,jobId)==='unknown')
 const retry=await p.tool('remote_exec',{host:'b',argv:bg,cwd:p.rootB,background:true,client_request_id:'reconnect'})
 expect(retry.status).toBe(200)
 expect(retry.body).toMatchObject({job_id:jobId,state:'unknown'})
 expect(p.dispatched('exec')).toBe(2)
 expect(p.details).toHaveLength(2)
 writeFileSync(join(p.rootB,'go.txt'),'go')
 await until(()=>existsSync(join(p.rootB,'bg.txt')))
 await p.reconnectWindow()
 expect(p.a.coordinators.current(p.owner.pane)?.generation).toBe(p.owner.generation)
 p.holdStatus(false)
 const status=await p.waitJob(jobId)
 expect(status.body).toMatchObject({job_id:jobId,state:'done',exitCode:0})
 expect(status.body.stdout).toContain('bg')
 expect(p.wakes(jobId)).toHaveLength(0)
 const output=await p.tool('remote_job',{action:'output',job_id:jobId})
 expect(output.status).toBe(200)
 expect(output.body).toMatchObject({job_id:jobId,stream:'stdout',offset:0,has_more:false})
 expect(output.body.text).toContain('bg')
 expect(output.body.next_offset).toBe(Buffer.byteLength(output.body.text))
 const tail=await p.tool('remote_job',{action:'output',job_id:jobId,offset:output.body.next_offset})
 expect(tail.status).toBe(200)
 expect(tail.body.text).toBe('')
 const settled=await p.tool('remote_exec',{host:'b',argv:bg,cwd:p.rootB,background:true,client_request_id:'reconnect'})
 expect(settled.status).toBe(200)
 expect(settled.body).toMatchObject({job_id:jobId,state:'done'})
 expect(p.dispatched('exec')).toBe(2)
 expect(p.wakes(jobId)).toHaveLength(0)
 expect(p.errors).toEqual([])
})

test('transfers a file to and from the remote root',async()=>{
 const p=await pair()
 p.approvals.push('once','once')
 const content=Buffer.from('remote transfer payload\n'.repeat(10))
 const localSource=join(p.rootA,'source.txt')
 writeFileSync(localSource,content)
 const upload=await p.tool('remote_transfer',{source:{host:'local',path:localSource},destination:{host:'b',path:join(p.rootB,'uploaded.txt')},strategy:'file',revision:'',untracked:[]})
 expect(upload.status).toBe(200)
 expect(upload.body).toMatchObject({host:'b',bytes:content.length,sha256:createHash('sha256').update(content).digest('hex'),path:join(p.rootB,'uploaded.txt'),strategy:'file'})
 expect(readFileSync(join(p.rootB,'uploaded.txt'))).toEqual(content)
 const localDestination=join(p.rootA,'downloaded.txt')
 const stages:string[]=[]
 const download=await p.stream('remote_transfer',{source:{host:'b',path:join(p.rootB,'uploaded.txt')},destination:{host:'local',path:localDestination}},stages)
 expect(stages).toEqual(['connecting','awaiting_approval','transferring'])
 expect(download.result).toMatchObject({host:'b',bytes:content.length,sha256:upload.body.sha256,path:join(p.rootB,'uploaded.txt'),strategy:'file'})
 expect(readFileSync(localDestination)).toEqual(content)
 expect(p.details).toHaveLength(2)
 expect(p.details[0]).toMatchObject({host:'b',projectRoot:p.rootA,onceOnly:false})
 for(const payload of [...p.payloads('file.upload.begin'),...p.payloads('file.download.begin')]){
  expect(payload).toMatchObject({owner:p.owner.id,project:p.project.id,receiver_id:p.receiverId})
  expect(payload).not.toHaveProperty('approved')
  expect(payload.args).not.toHaveProperty('delivery')
 }
 expect(p.errors).toEqual([])
})

test('delivers a file outside the workspace only after approval and requires explicit overwrite under a project grant',async()=>{
 const p=await pair()
 const parent=realpathSync.native(mkdtempSync(join(p.dirB,'delivery-')))
 const source={host:'local',path:join(p.rootA,'source.bin')}
 const destination={host:'b',path:join(parent,'delivered.bin')}
 const content=Buffer.from([0,255,128,10])
 writeFileSync(source.path,content)
 const upload=(overwrite=false)=>p.tool('remote_transfer',{source,destination,overwrite})
 p.approvals.push('deny','project')
 expect([400,403]).toContain((await upload()).status)
 expect(p.dispatched('file.upload.begin')).toBe(0)
 expect(existsSync(destination.path)).toBe(false)
 const first=await upload()
 expect(first.status).toBe(200)
 expect(first.body.path).toBe(destination.path)
 expect(p.details[1].detail).toContain(`destination=b:${destination.path} `)
 expect(readFileSync(destination.path)).toEqual(content)
 writeFileSync(source.path,'replacement')
 expect((await upload()).status).toBe(400)
 expect(readFileSync(destination.path)).toEqual(content)
 expect((await upload(true)).status).toBe(200)
 expect(readFileSync(destination.path,'utf8')).toBe('replacement')
 const download=await p.tool('remote_transfer',{source:destination,destination:{host:'local',path:join(p.rootA,'copy.bin')}})
 expect(download.body.error).toContain('outside remote workspace')
 expect(p.dispatched('file.download.begin')).toBe(0)
 for(const strategy of ['existing','revision','snapshot']){
  const git=await p.tool('remote_transfer',{source:{host:'local',path:p.rootA},destination:{host:'b',path:join(parent,'checkout')},strategy,revision:'HEAD'})
  expect(git.body.error).toContain('outside remote workspace')
 }
 expect(p.details).toHaveLength(2)
 expect(p.errors).toEqual([])
})

test('resolves a receiver folder before approval and rejects peers that omit the folder root',async()=>{
 const p=await pair()
 const root=realpathSync.native(mkdtempSync(join(p.dirB,'downloads-')))
 const source={host:'local',path:join(p.rootA,'source.txt')}
 const destination={host:'b',folder:'downloads',path:'release notes.txt'}
 const path=join(root,destination.path)
 writeFileSync(source.path,'notes')
 const upload=()=>p.tool('remote_transfer',{source,destination})
 expect((await upload()).status).toBe(400)
 expect(p.details).toHaveLength(0)
 expect(p.dispatched('file.upload.begin')).toBe(0)
 p.setResultHook((payload,result)=>{
  if(payload.op==='hello'&&payload.args.delivery_folder==='downloads')return {...result,delivery_root:root}
 })
 p.approvals.push('session')
 const delivered=await upload()
 expect(delivered.status).toBe(200)
 expect(delivered.body.path).toBe(path)
 expect(p.details).toHaveLength(1)
 expect(p.details[0].detail).toContain(`destination=b:${path} `)
 expect(readFileSync(path,'utf8')).toBe('notes')
 expect(p.errors).toEqual([])
})

async function droppedForeground(client_request_id:string,{holdStatus=false,afterGo=''}={}){
 const p=await pair()
 if(holdStatus)p.holdStatus(true)
 const waitForGo="const fs=require('node:fs');while(!fs.existsSync('go.txt'))Bun.sleepSync(10);"
 const argv=[process.execPath,'-e',waitForGo+afterGo+"console.log('fg')"]
 const exec=()=>p.tool('remote_exec',{host:'b',argv,cwd:p.rootB,client_request_id})
 p.failExecRemote(1)
 p.approvals.push('once')
 const dropped=await exec()
 expect(dropped.status).toBe(200)
 expect(dropped.body).toMatchObject({host:'b',state:'unknown'})
 const jobId=dropped.body.job_id
 expect(jobId).toMatch(/^rj_[0-9a-f]{32}$/)
 return {p,jobId,exec}
}

test('preserves unknown foreground jobs on remote failures and reconciles without wake',async()=>{
 const {p,jobId,exec}=await droppedForeground('fg-proxy',{holdStatus:true,afterGo:"fs.writeFileSync('fg.txt','done');"})
 const retry=await exec()
 expect(retry.status).toBe(200)
 expect(retry.body.job_id).toBe(jobId)
 expect(p.dispatched('exec')).toBe(1)
 writeFileSync(join(p.rootB,'go.txt'),'go')
 await until(()=>existsSync(join(p.rootB,'fg.txt')))
 await p.reconnectWindow()
 p.holdStatus(false)
 let settled=await p.waitJob(jobId)
 expect(settled.status).toBe(200)
 expect(settled.body).toMatchObject({job_id:jobId,state:'done',exitCode:0})
 expect(settled.body.stdout).toContain('fg')
 const wakes=p.a.store.db.query<{id:string;text:string},[string]>('SELECT id,text FROM wakes WHERE coordinatorId=?').all(p.owner.id).filter(wake=>wake.text.includes(jobId))
 expect(wakes).toHaveLength(0)
 expect(p.details).toHaveLength(1)
 expect(p.errors).toEqual([])
})

test('continues waiting when a foreground retry finds the job running',async()=>{
 const {p,jobId,exec}=await droppedForeground('fg-running')
 const retryPending=exec()
 await until(()=>p.a.store.db.query<{state:string},[string]>('SELECT state FROM remote_jobs WHERE job_id=?').get(jobId)?.state==='running')
 writeFileSync(join(p.rootB,'go.txt'),'go')
 const retry=await retryPending
 expect(retry.status).toBe(200)
 expect(retry.body).toMatchObject({job_id:jobId,state:'done',exitCode:0})
 expect(retry.body.stdout).toContain('fg')
 expect(p.dispatched('exec')).toBe(1)
 expect(p.details).toHaveLength(1)
 const wakes=p.a.store.db.query<{id:string;text:string},[string]>('SELECT id,text FROM wakes WHERE coordinatorId=?').all(p.owner.id).filter(wake=>wake.text.includes(jobId))
 expect(wakes).toHaveLength(0)
 expect(p.errors).toEqual([])
})

test('propagates explicit remote rejection during foreground replay without redispatch',async()=>{
 const {p,jobId,exec}=await droppedForeground('fg-reject')
 p.rejectStatus(true)
 const rejected=await exec()
 expect(rejected.status).toBe(403)
 expect(rejected.body.error).toContain('operation not allowed')
 expect(rejected.body.state).toBeUndefined()
 expect(p.dispatched('exec')).toBe(1)
 expect(p.a.store.db.query<{job_id:string},[string]>('SELECT job_id FROM remote_jobs WHERE job_id=?').get(jobId)?.job_id).toBe(jobId)
 p.rejectStatus(false)
 writeFileSync(join(p.rootB,'go.txt'),'go')
 const done=await p.waitJob(jobId)
 expect(done.body).toMatchObject({job_id:jobId,state:'done',exitCode:0})
 const settled=await exec()
 expect(settled.status).toBe(200)
 expect(settled.body).toMatchObject({job_id:jobId,state:'done',exitCode:0})
 expect(p.dispatched('exec')).toBe(1)
 expect(p.details).toHaveLength(1)
 expect(p.errors).toEqual([])
})

test('aborts approved execution and transfer before dispatch',async()=>{
 const argv=[process.execPath,'-e',"console.log('never')"]
 const p=await pair()
 p.deferApproval(true)
 const assertAborted=(result:ToolResponse|Error)=>{
  if(result instanceof Error)expect(result.message.toLowerCase()).toContain('abort')
  else{
   expect(result.status).toBe(400)
   expect(result.body.error).toContain('aborted')
  }
 }
 const execAbort=new AbortController()
 const execPending=p.tool('remote_exec',{host:'b',argv,cwd:p.rootB},p.owner,{},p.a.token,execAbort.signal).then((response):ToolResponse|Error=>response,(error:unknown)=>error instanceof Error?error:new Error(String(error)))
 await until(()=>p.pendingApprovals().length===1)
 const execApproval=p.pendingApprovals()[0]
 execAbort.abort()
 await until(()=>p.pendingApprovals().length===0)
 const lateExec=await p.decide(p.owner,execApproval.requestId,'once')
 expect([400,403,404,409]).toContain(lateExec.status)
 assertAborted(await execPending)
 expect(p.dispatched('exec')).toBe(0)
 const source=join(p.rootA,'source.txt')
 writeFileSync(source,'x')
 const transferAbort=new AbortController()
 const transferPending=p.tool('remote_transfer',{source:{host:'local',path:source},destination:{host:'b',path:join(p.rootB,'dest.txt')}},p.owner,{},p.a.token,transferAbort.signal).then((response):ToolResponse|Error=>response,(error:unknown)=>error instanceof Error?error:new Error(String(error)))
 await until(()=>p.pendingApprovals().length===1)
 const transferApproval=p.pendingApprovals()[0]
 transferAbort.abort()
 await until(()=>p.pendingApprovals().length===0)
 const lateTransfer=await p.decide(p.owner,transferApproval.requestId,'once')
 expect([400,403,404,409]).toContain(lateTransfer.status)
 assertAborted(await transferPending)
 expect(p.dispatched('file.upload.begin')).toBe(0)
 expect(p.details).toHaveLength(2)
 expect(p.errors).toEqual([])
})

test('shows pending approvals to trusted tray clients once and applies one decision',async()=>{
 const p=await pair()
 p.deferApproval(true)
 const first=p.tray(p.owner)!
 expect(first).toBeDefined()
 const pendingExec=p.tool('remote_exec',{host:'b',argv:[process.execPath,'-e',"console.log('shared-approval')"],cwd:p.rootB})
 await until(()=>p.pendingApprovals().length===1)
 const entry=p.pendingApprovals()[0]
 expect(entry.approval).toMatchObject({host:'b',projectRoot:p.rootA,provider:'codex',onceOnly:false})
 expect(entry.approval.detail).toContain("console.log('shared-approval')")
 expect(entry.approval.requestId).toBe(entry.requestId)
 expect(Number.isFinite(entry.approval.expiresAt)).toBe(true)
 expect(entry.approval.expiresAt).toBeGreaterThan(Date.now())
 await first.waitFor(messages=>messages.some(message=>(message.type==='snapshot'||message.type==='update')&&message.remoteApproval?.requestId===entry.requestId))
 const second=await p.openTray(p.owner)
 await second.waitFor(messages=>messages.some(message=>(message.type==='snapshot'||message.type==='update')&&message.remoteApproval?.requestId===entry.requestId))
 expect(p.pendingApprovals()).toHaveLength(1)
 expect(p.details).toHaveLength(1)
 const chosen=await p.decide(p.owner,entry.requestId,'once')
 expect(chosen.status).toBe(200)
 const ran=await pendingExec
 expect(ran.status).toBe(200)
 expect(ran.body).toMatchObject({host:'b',state:'done',exitCode:0})
 expect(ran.body.stdout).toContain('shared-approval')
 await until(()=>p.pendingApprovals().length===0)
 await first.waitFor(messages=>messages.filter(message=>message.type==='snapshot'||message.type==='update').at(-1)?.remoteApproval===null)
 await second.waitFor(messages=>messages.filter(message=>message.type==='snapshot'||message.type==='update').at(-1)?.remoteApproval===null)
 const duplicate=await p.decide(p.owner,entry.requestId,'once')
 expect([400,403,404,409]).toContain(duplicate.status)
 expect(p.dispatched('exec')).toBe(1)
 expect(p.details).toHaveLength(1)
 const next=p.tool('remote_exec',{host:'b',argv:[process.execPath,'-e',"console.log('no-ui')"],cwd:p.rootB})
 await until(()=>p.pendingApprovals().length===1)
 const secondApproval=p.pendingApprovals()[0]
 await p.closeTrays(p.owner)
 const failed=await next
 expect([400,403,409]).toContain(failed.status)
 expect(p.dispatched('exec')).toBe(1)
 expect(p.pendingApprovals()).toHaveLength(0)
 const stale=await p.decide(p.owner,secondApproval.requestId,'once')
 expect([400,403,404,409]).toContain(stale.status)
 expect(p.errors).toEqual([])
})

test('expires pending approvals and rejects late decisions',async()=>{
 const p=await pair()
 const previous=process.env.TERN_ORCH_REMOTE_TIMEOUT_MS
 process.env.TERN_ORCH_REMOTE_TIMEOUT_MS='400'
 try{
  p.deferApproval(true)
  const startedAt=Date.now()
  const pending=p.tool('remote_exec',{host:'b',argv:[process.execPath,'-e',"console.log('late')"],cwd:p.rootB})
  await until(()=>p.pendingApprovals().length===1)
  const entry=p.pendingApprovals()[0]
  expect(Number.isFinite(entry.approval.expiresAt)).toBe(true)
  expect(entry.approval.expiresAt).toBeGreaterThanOrEqual(startedAt)
  expect(entry.approval.expiresAt).toBeLessThanOrEqual(startedAt+5000)
  const result=await pending
  expect(result.status).not.toBe(200)
  expect(String(result.body.error).toLowerCase()).toContain('timed out')
  await until(()=>p.pendingApprovals().length===0)
  const late=await p.decide(p.owner,entry.requestId,'once')
  expect([400,403,404,409]).toContain(late.status)
  expect(p.dispatched('exec')).toBe(0)
  expect(p.details).toHaveLength(1)
  expect(p.errors).toEqual([])
 }finally{
  if(previous===undefined)delete process.env.TERN_ORCH_REMOTE_TIMEOUT_MS
  else process.env.TERN_ORCH_REMOTE_TIMEOUT_MS=previous
 }
})

test('decision route requires a writable current binding and rejects stale or read-only choices',async()=>{
 const p=await pair()
 p.deferApproval(true)
 const argv=[process.execPath,'-e',"console.log('guarded')"]
 const pending=p.tool('remote_exec',{host:'b',argv,cwd:p.rootB})
 pending.catch(()=>{})
 await until(()=>p.pendingApprovals().length===1)
 const requestId=p.pendingApprovals()[0].requestId
 const viewer=p.a.attachCoordinator({pane:'viewer',sessionId:'chat',windowKey:p.owner.windowKey,connection:crypto.randomUUID(),provider:'codex',cwd:p.rootA})
 expect(viewer.readOnly).toBe(true)
 const bindingHeaders={'x-tern-pane':p.owner.pane,'x-tern-connection':p.owner.connection,'x-tern-generation':String(p.owner.generation)}
 expect((await p.decision({requestId,decision:'once'},p.a.token,p.headers(p.owner,p.a.token))).status).toBe(403)
 expect((await p.decision({requestId,decision:'once'},'',bindingHeaders)).status).toBe(401)
 expect((await p.decision({requestId,decision:'once'},p.a.hostToken,{})).status).toBe(400)
 expect((await p.decision({requestId,decision:'once'},p.a.hostToken,p.headers(viewer,p.a.hostToken))).status).toBe(403)
 expect((await p.decision({requestId,decision:'once'},p.a.hostToken,p.headers(p.owner,p.a.hostToken,{'x-tern-generation':String(p.owner.generation+1)}))).status).toBe(409)
 expect((await p.decision({requestId,decision:'once'},p.a.hostToken,p.headers(p.owner,p.a.hostToken,{'x-tern-connection':crypto.randomUUID()}))).status).toBe(409)
 expect((await p.decision({requestId,decision:'invalid'},p.a.hostToken,p.headers(p.owner,p.a.hostToken))).status).toBe(400)
 expect(p.pendingApprovals()).toHaveLength(1)
 const accepted=await p.decide(p.owner,requestId,'once')
 expect(accepted.status).toBe(200)
 const first=await pending
 expect(first.status).toBe(200)
 expect(first.body).toMatchObject({state:'done',exitCode:0})
 expect(p.dispatched('exec')).toBe(1)
 const secondPending=p.tool('remote_exec',{host:'b',argv,cwd:p.rootB})
 secondPending.catch(()=>{})
 await until(()=>p.pendingApprovals().length===1)
 const secondRequest=p.pendingApprovals()[0].requestId
 p.a.coordinators.detach({pane:p.owner.pane,connection:p.owner.connection,generation:p.owner.generation})
 const replacement=p.a.attachCoordinator({pane:p.owner.pane,sessionId:'chat',windowKey:'',connection:crypto.randomUUID(),provider:'codex',cwd:p.rootA})
 await p.openTray(replacement)
 const stale=await p.decide(p.owner,secondRequest,'once')
 expect([400,403,404,409]).toContain(stale.status)
 const staleResult=await secondPending
 expect([400,403,409]).toContain(staleResult.status)
 expect(p.dispatched('exec')).toBe(1)
 p.deferApproval(false)
 p.approvals.push('once')
 const fresh=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB},replacement)
 expect(fresh.status).toBe(200)
 expect(fresh.body).toMatchObject({state:'done',exitCode:0})
 expect(p.dispatched('exec')).toBe(2)
 expect(p.details).toHaveLength(3)
 expect(p.errors).toEqual([])
})

test('normalizes remote_job list placeholders, ignores irrelevant status/cancel paging and validates arguments',async()=>{
 const p=await pair()
 p.approvals.push('once')
 const ran=await p.tool('remote_exec',{host:'b',argv:[process.execPath,'-e',"process.stdout.write('out');process.stderr.write('err')"],cwd:p.rootB})
 expect(ran.status).toBe(200)
 const jobId=ran.body.job_id
 for(const extras of [{job_id:'',offset:0,stream:'stderr'},{job_id:'bogus',offset:0,stream:'stderr'},{job_id:'   ',offset:12,stream:'stdout'}]){
  const listed=await p.tool('remote_job',{action:'list',...extras})
  expect(listed.status).toBe(200)
  expect(listed.body.jobs.map((job:any)=>job.job_id)).toContain(jobId)
 }
 const status=await p.tool('remote_job',{action:'status',job_id:jobId,offset:4,stream:'stderr'})
 expect(status.status).toBe(200)
 expect(status.body).toMatchObject({job_id:jobId,state:'done',exitCode:0})
 expect(status.body.stdout).toContain('out')
 const cancelled=await p.tool('remote_job',{action:'cancel',job_id:jobId,offset:-1,stream:'bogus'})
 expect(cancelled.status).toBe(200)
 expect(cancelled.body).toMatchObject({job_id:jobId,state:'done'})
 const stderr=await p.tool('remote_job',{action:'output',job_id:jobId,stream:'stderr',offset:0})
 expect(stderr.status).toBe(200)
 expect(stderr.body).toMatchObject({job_id:jobId,stream:'stderr',offset:0,text:'err',has_more:false})
 const stdout=await p.tool('remote_job',{action:'output',job_id:jobId,offset:0})
 expect(stdout.status).toBe(200)
 expect(stdout.body).toMatchObject({job_id:jobId,stream:'stdout',offset:0,text:'out'})
 for(const args of [
  {action:'status'},
  {action:'wait'},
  {action:'output'},
  {action:'cancel'},
  {action:'status',job_id:''},
  {action:'output',job_id:''},
  {action:'cancel',job_id:'bogus'},
  {action:'status',job_id:jobId,extra:true},
  {action:'cancel',job_id:jobId,extra:true},
  {action:'list',extra:true},
  {action:'output',job_id:jobId,extra:true},
  {action:'output',job_id:jobId,stream:'bogus'},
  {action:'output',job_id:jobId,stream:''},
  {action:'output',job_id:jobId,offset:-1},
  {action:'output',job_id:jobId,offset:1.5},
  {action:'output',job_id:jobId,offset:'0'},
 ]){
  const rejected=await p.tool('remote_job',args)
  expect(rejected.status).toBe(400)
 }
 p.setResultHook((payload,result)=>{
  if(payload.op==='output'&&payload.args?.stream==='stderr')return {...result,next_offset:-1}
  return result
 })
 const malformed=await p.tool('remote_job',{action:'output',job_id:jobId,stream:'stderr'})
 expect(malformed.status).toBe(400)
 expect(malformed.body.error).toContain('invalid remote output response')
 expect(p.errors).toEqual([])
})

test('revocation rejects pending session and project approvals without restoring grants',async()=>{
 const argv=[process.execPath,'-e',"console.log('revoked')"]
 const p=await pair()
 p.deferApproval(true)
 const execPending=p.tool('remote_exec',{host:'b',argv,cwd:p.rootB})
 await until(()=>p.pendingApprovals().length===1)
 await p.revoke()
 await p.resolveApproval('session')
 expect([400,403,409]).toContain((await execPending).status)
 expect(p.dispatched('exec')).toBe(0)
 expect(p.a.remotePolicy.granted(p.owner,p.project.root,'b',p.receiverId)).toBe(false)
 const source=join(p.rootA,'revoked-source.txt')
 writeFileSync(source,'x')
 const transferPending=p.tool('remote_transfer',{source:{host:'local',path:source},destination:{host:'b',path:join(p.rootB,'revoked.txt')}})
 await until(()=>p.pendingApprovals().length===1)
 await p.revoke()
 await p.resolveApproval('project')
 expect([400,403,409]).toContain((await transferPending).status)
 expect(p.dispatched('file.upload.begin')).toBe(0)
 expect(p.a.remotePolicy.granted(p.owner,p.project.root,'b',p.receiverId)).toBe(false)
 const waitForGo="const fs=require('node:fs');while(!fs.existsSync('go.txt'))Bun.sleepSync(10);"
 p.deferApproval(false)
 p.approvals.push('once')
 const background=await p.tool('remote_exec',{host:'b',argv:[process.execPath,'-e',waitForGo],cwd:p.rootB,background:true})
 expect(background.status).toBe(200)
 await until(()=>storedState(p,background.body.job_id)==='running')
 p.deferApproval(true)
 const cancelPending=p.tool('remote_job',{action:'cancel',job_id:background.body.job_id})
 await until(()=>p.pendingApprovals().length===1)
 await p.revoke()
 await p.resolveApproval('session')
 expect([400,403,409]).toContain((await cancelPending).status)
 expect(p.dispatched('cancel')).toBe(0)
 expect(p.a.remotePolicy.granted(p.owner,p.project.root,'b',p.receiverId)).toBe(false)
 writeFileSync(join(p.rootB,'go.txt'),'go')
 await p.waitJob(background.body.job_id)
 expect(p.errors).toEqual([])
})

test('revocation during post-approval revalidation does not restore session grants',async()=>{
 const p=await pair()
 p.deferApproval(true)
 let hellos=0
 p.setPayloadHook(async payload=>{
  if(payload.op==='hello'&&++hellos===2)await p.revoke()
 })
 const pending=p.tool('remote_exec',{host:'b',argv:[process.execPath,'-e',"console.log('never')"],cwd:p.rootB})
 await until(()=>p.pendingApprovals().length===1)
 await p.resolveApproval('session')
 expect([400,403,409]).toContain((await pending).status)
 expect(p.dispatched('exec')).toBe(0)
 expect(p.a.remotePolicy.granted(p.owner,p.project.root,'b',p.receiverId)).toBe(false)
 expect(p.errors).toEqual([])
})

test('rechecks the current project on discovery and before local transfer completion',async()=>{
 const p=await pair()
 const otherRoot=realpathSync.native(mkdtempSync(join(p.dirA,'moved-')))
 const move=()=>p.a.coordinators.attach({pane:p.owner.pane,windowKey:p.owner.windowKey,connection:p.owner.connection,provider:'codex',sessionId:'chat',cwd:otherRoot})
 p.setPayloadHook(payload=>{
  if(payload.op==='hello')move()
 })
 const discovery=await p.tool('list_hosts',{})
 expect([400,403,409]).toContain(discovery.status)
 expect(discovery.body.hosts).toBeUndefined()
 p.a.coordinators.attach({pane:p.owner.pane,windowKey:p.owner.windowKey,connection:p.owner.connection,provider:'codex',sessionId:'chat',cwd:p.rootA})
 const remoteSource=join(p.rootB,'download-source.txt')
 writeFileSync(remoteSource,'download payload')
 p.setPayloadHook(payload=>{
  if(payload.op==='file.download.finish')move()
 })
 p.approvals.push('once')
 const localDestination=join(p.rootA,'download-target.txt')
 const download=await p.tool('remote_transfer',{source:{host:'b',path:remoteSource},destination:{host:'local',path:localDestination}})
 expect([400,403,409]).toContain(download.status)
 expect(existsSync(localDestination)).toBe(false)
 expect(p.dispatched('file.download.finish')).toBe(1)
 expect(p.errors).toEqual([])
})

test('rechecks the current project around upload ops and allows abort cleanup',async()=>{
 const p=await pair()
 const otherRoot=realpathSync.native(mkdtempSync(join(p.dirA,'moved-')))
 const source=join(p.rootA,'upload-source.txt')
 writeFileSync(source,'upload payload')
 p.approvals.push('once')
 let moved=false
 p.setPayloadHook(payload=>{
  if(!moved&&payload.op==='file.upload.chunk'){
   moved=true
   p.a.coordinators.attach({pane:p.owner.pane,windowKey:p.owner.windowKey,connection:p.owner.connection,provider:'codex',sessionId:'chat',cwd:otherRoot})
  }
 })
 const upload=await p.tool('remote_transfer',{source:{host:'local',path:source},destination:{host:'b',path:join(p.rootB,'upload-target.txt')}})
 expect([400,403,409]).toContain(upload.status)
 expect(existsSync(join(p.rootB,'upload-target.txt'))).toBe(false)
 expect(p.dispatched('file.upload.abort')).toBe(1)
 expect(p.errors).toEqual([])
})

test('forwards the actual UTF-8 output offset returned by the runner',async()=>{
 const p=await pair()
 p.approvals.push('once')
 const ran=await p.tool('remote_exec',{host:'b',argv:[process.execPath,'-e',"process.stdout.write('\\u20ac')"],cwd:p.rootB})
 expect(ran.status).toBe(200)
 const output=await p.tool('remote_job',{action:'output',job_id:ran.body.job_id,offset:1})
 expect(output.status).toBe(200)
 expect(output.body).toMatchObject({offset:3,next_offset:3,text:'',has_more:false})
 expect(p.errors).toEqual([])
})

test('revalidates receiver and workspace changes while approval is pending',async()=>{
 const argv=[process.execPath,'-e',"console.log('pending')"]
 const p=await pair()
 p.deferApproval(true)
 const receiverPending=p.tool('remote_exec',{host:'b',argv,cwd:p.rootB})
 await until(()=>p.pendingApprovals().length===1)
 p.b.remotePolicy.enable(false)
 await p.resolveApproval('once')
 expect([400,403,409]).toContain((await receiverPending).status)
 expect(p.dispatched('exec')).toBe(0)
 p.b.remotePolicy.enable(true)
 const otherRoot=realpathSync.native(mkdtempSync(join(p.dirA,'other-')))
 const workspacePending=p.tool('remote_exec',{host:'b',argv,cwd:p.rootB})
 await until(()=>p.pendingApprovals().length===1)
 p.a.coordinators.detach({pane:p.owner.pane,connection:p.owner.connection,generation:p.owner.generation})
 p.a.attachCoordinator({pane:p.owner.pane,sessionId:'chat',windowKey:'',connection:crypto.randomUUID(),provider:'codex',cwd:otherRoot})
 await p.resolveApproval('once')
 expect([400,403,409]).toContain((await workspacePending).status)
 expect(p.dispatched('exec')).toBe(0)
 expect(p.details).toHaveLength(2)
 expect(p.errors).toEqual([])
})

test('adaptive polling starts fast and slows toward two seconds',async()=>{
 const delays=[0,1,2,3,4,5,6,7,32].map(adaptivePollDelay)
 expect(delays[0]).toBeGreaterThan(0)
 expect(delays[0]).toBeLessThanOrEqual(150)
 for(let index=1;index<delays.length;index++)expect(delays[index]).toBeGreaterThanOrEqual(delays[index-1])
 expect(delays.at(-1)).toBeGreaterThanOrEqual(1500)
 expect(delays.at(-1)).toBeLessThanOrEqual(2000)
})

test('reuses stream byte metadata and omits unchanged tails across polls and status calls',async()=>{
 const p=await pair()
 let metadata=true
 let omitted=0
 p.setResultHook((payload,result)=>{
  if(payload.op!=='status'||!result||typeof result.state!=='string')return result
  if(!metadata){
   const legacy={...result}
   delete legacy.stdout_bytes
   delete legacy.stderr_bytes
   return legacy
  }
  if(result.state==='running'&&result.stdout_bytes!==undefined&&payload.args.known_stdout===String(result.stdout_bytes)&&!('stdout' in result))omitted++
  return result
 })
 const waitForGo="const fs=require('node:fs');process.stdout.write('started');while(!fs.existsSync('go.txt'))Bun.sleepSync(10);process.stdout.write('finished');"
 p.approvals.push('once')
 const started=await p.tool('remote_exec',{host:'b',argv:[process.execPath,'-e',waitForGo],cwd:p.rootB,background:true})
 expect(started.status).toBe(200)
 const jobId=started.body.job_id
 const statusPayloads=(id=jobId)=>p.payloads('status').filter(payload=>payload.args?.job_id===id)
 await until(()=>statusPayloads().some(payload=>payload.args.known_stdout===String(Buffer.byteLength('started'))))
 const first=statusPayloads()[0]
 expect(first.args).not.toHaveProperty('known_stdout')
 expect(first.args).not.toHaveProperty('known_stderr')
 const reused=statusPayloads().find(payload=>payload.args.known_stdout===String(Buffer.byteLength('started')))!
 expect(reused.args.known_stdout).toBe(String(Buffer.byteLength('started')))
 expect(reused.args.known_stderr).toBe('0')
 await until(()=>omitted>0)
 const running=await p.tool('remote_job',{action:'status',job_id:jobId})
 expect(running.status).toBe(200)
 expect(running.body.stdout).toContain('started')
 expect(running.body).not.toHaveProperty('stdout_bytes')
 expect(running.body).not.toHaveProperty('stderr_bytes')
 writeFileSync(join(p.rootB,'go.txt'),'go')
 const done=await p.waitJob(jobId)
 expect(done.body).toMatchObject({job_id:jobId,state:'done',exitCode:0})
 expect(done.body.stdout).toContain('started')
 expect(done.body.stdout).toContain('finished')
 expect(done.body).not.toHaveProperty('stdout_bytes')
 metadata=false
 const legacyScript="const fs=require('node:fs');process.stdout.write('legacy');while(!fs.existsSync('go2.txt'))Bun.sleepSync(10);process.stdout.write('done');"
 p.approvals.push('once')
 const legacy=await p.tool('remote_exec',{host:'b',argv:[process.execPath,'-e',legacyScript],cwd:p.rootB,background:true})
 expect(legacy.status).toBe(200)
 const legacyId=legacy.body.job_id
 await until(()=>statusPayloads(legacyId).length>=1)
 expect(statusPayloads(legacyId).every(payload=>!('known_stdout' in payload.args)&&!('known_stderr' in payload.args))).toBe(true)
 writeFileSync(join(p.rootB,'go2.txt'),'go')
 const legacyDone=await p.waitJob(legacyId)
 expect(legacyDone.body).toMatchObject({job_id:legacyId,state:'done',exitCode:0})
 expect(legacyDone.body.stdout).toContain('legacy')
 expect(legacyDone.body.stdout).toContain('done')
 expect(statusPayloads(legacyId).every(payload=>!('known_stdout' in payload.args)&&!('known_stderr' in payload.args))).toBe(true)
 expect(p.errors).toEqual([])
})

test('recovers background polling after status failures and reconnect',async()=>{
 const waitForGo="const fs=require('node:fs');while(!fs.existsSync('go.txt'))Bun.sleepSync(10);process.stdout.write('recovered');fs.writeFileSync('finished.txt','done');"
 const p=await pair()
 let dispatchedAt:number|undefined
 p.setPayloadHook(payload=>{
  if(payload.op==='exec')dispatchedAt=p.a.store.db.query<{started_at:number},[string]>("SELECT started_at FROM remote_jobs WHERE job_id=? AND state='dispatching'").get(payload.args.job_id)?.started_at
 })
 p.holdStatus(true)
 p.approvals.push('once')
 const started=await p.tool('remote_exec',{host:'b',argv:[process.execPath,'-e',waitForGo],cwd:p.rootB,background:true})
 expect(started.status).toBe(200)
 const jobId=started.body.job_id
 const state=()=>storedState(p,jobId)
 await until(()=>state()==='unknown')
 const disconnected=await p.tool('remote_job',{action:'wait',job_id:jobId})
 expect(disconnected.status).toBe(200)
 expect(dispatchedAt).toEqual(expect.any(Number))
 expect(disconnected.body).toMatchObject({job_id:jobId,host:'b',state:'unknown',startedAt:dispatchedAt})
 await p.reconnectWindow()
 let uncertain=true
 p.setResultHook((payload,result)=>uncertain&&payload.op==='status'?{...result,state:'unknown',endedAt:Date.now(),error:'unverifiable'}:result)
 p.holdStatus(false)
 const unknown=await p.tool('remote_job',{action:'status',job_id:jobId})
 expect(unknown.body).toMatchObject({state:'unknown',error:'unverifiable',startedAt:dispatchedAt})
 expect(unknown.body).not.toHaveProperty('endedAt')
 expect(p.wakes(jobId)).toHaveLength(0)
 uncertain=false
 await until(()=>state()==='running')
 const running=await p.tool('remote_job',{action:'status',job_id:jobId})
 expect(running.body).toMatchObject({state:'running',startedAt:dispatchedAt})
 expect(running.body).not.toHaveProperty('endedAt')
 expect(running.body).not.toHaveProperty('error')
 writeFileSync(join(p.rootB,'go.txt'),'go')
 await until(()=>existsSync(join(p.rootB,'finished.txt')))
 await until(()=>state()==='done')
 await until(()=>p.wakes(jobId).length===1)
 const status=await p.tool('remote_job',{action:'status',job_id:jobId})
 expect(status.status).toBe(200)
 expect(status.body).toMatchObject({job_id:jobId,state:'done',exitCode:0,startedAt:dispatchedAt})
 expect(status.body.stdout).toContain('recovered')
 expect(p.wakes(jobId)).toHaveLength(0)
 expect(p.errors).toEqual([])
})
