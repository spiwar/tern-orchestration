import {afterEach,expect,test} from 'bun:test'
import {createHash,randomBytes} from 'node:crypto'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'
import type {CoordinatorBinding} from '../src/types'

const KEY=randomBytes(32).toString('hex')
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

type Mode='ask'|'trusted'
type PairOptions={localMode?:Mode;remoteMode?:Mode;commands?:string[][];localOperations?:string[];remoteOperations?:string[]}
type ToolResponse={status:number;body:any}

async function pair(opts:PairOptions={}){
 const dirA=mkdtempSync(join(tmpdir(),'orch-remote-a-')),dirB=mkdtempSync(join(tmpdir(),'orch-remote-b-'))
 const rootA=join(dirA,'root'),rootB=join(dirB,'root')
 mkdirSync(rootA);mkdirSync(rootB);dirs.push(dirA,dirB)
 const commands=opts.commands??[]
 const operations=(value?:string[])=>value??['exec','cancel','upload','download','info']
 const peer=(name:string,roots:string[],mode:Mode,ops:string[])=>({name,key:KEY,mode,roots,operations:ops,commands})
 writeFileSync(join(dirA,'remote.json'),JSON.stringify({name:'a',peers:[peer('b',[rootA],opts.localMode??'trusted',operations(opts.localOperations))]}))
 writeFileSync(join(dirB,'remote.json'),JSON.stringify({name:'b',peers:[peer('a',[rootB],opts.remoteMode??'trusted',operations(opts.remoteOperations))]}))
 const a=await new Broker({dataDir:dirA,quietGraceMs:5,runtimeFactory}).start()
 brokers.push(a)
 const b=await new Broker({dataDir:dirB,quietGraceMs:5,runtimeFactory}).start()
 brokers.push(b)
 const owner=a.attachCoordinator({pane:'controller',sessionId:'chat',windowKey:'',connection:crypto.randomUUID(),provider:'codex'})
 const approvals:boolean[]=[]
 const details:string[]=[]
 const sent:any[]=[]
 const errors:unknown[]=[]
 let failExec=0
 let failRemote=0
 let rejectStatusAfter=-1
 let rejectStatusSeen=0
 let deferApproval=false
 const approvalQueue:{requestId:string;windowKey:string}[]=[]
 let holdStatus=false
 const windowKey=owner.windowKey
 const reply=(event:any,body:object)=>a.fetch(new Request(a.url+'/api/remote/reply',{method:'POST',headers:{authorization:'Bearer '+a.hostToken,'content-type':'application/json'},body:JSON.stringify({requestId:event.requestId,windowKey:event.windowKey,...body})}))
 const handle=async(event:any)=>{
  if(event.action==='list')return reply(event,{result:[{id:1,name:'b',state:'connected',kind:'remote'}]})
  if(event.action==='approve'){
   details.push(event.detail)
   if(deferApproval){approvalQueue.push(event);return}
   return reply(event,{result:approvals.length?approvals.shift()!:false})
  }
  sent.push(event)
  const payload=event.envelope?.body?JSON.parse(event.envelope.body):undefined
  const fail=failExec>0&&payload?.op==='exec'
  if(fail)failExec--
  const failR=failRemote>0&&payload?.op==='exec'
  if(failR)failRemote--
  if(holdStatus&&payload?.op==='status')return reply(event,{error:'remote host disconnected'})
  if(payload?.op==='status'&&rejectStatusAfter>=0){
   if(rejectStatusSeen>=rejectStatusAfter){
    rejectStatusAfter=-1
    return reply(event,{error:'operation not allowed',remote:true})
   }
   rejectStatusSeen++
  }
  const response=await b.fetch(new Request(b.url+'/api/remote/inbound',{method:'POST',headers:{authorization:'Bearer '+b.hostToken,'content-type':'application/json'},body:JSON.stringify({envelope:event.envelope,client:1,window:event.windowKey})}))
  const data=await response.json()
  if(fail)return reply(event,{error:'remote host disconnected'})
  if(failR)return reply(event,{error:'remote host disconnected',remote:true})
  return reply(event,response.ok?{result:data}:{error:typeof data?.error==='string'?data.error:'remote rejected',remote:true})
 }
 let closeWindow=async()=>{}
 const openWindow=async()=>{
  const stream=await a.fetch(new Request(`${a.url}/window/stream?windowKey=${encodeURIComponent(windowKey)}`,{headers:{authorization:'Bearer '+a.hostToken}}))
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
 const headers=(binding:CoordinatorBinding,token=a.token,override:Record<string,string>={})=>({
  authorization:'Bearer '+token,'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation),'content-type':'application/json',...override,
 })
 const tool=async(name:string,args:unknown,binding:CoordinatorBinding=owner,override:Record<string,string>={},token=a.token,signal?:AbortSignal):Promise<ToolResponse>=>{
  const response=await a.fetch(new Request(`${a.url}/api/remote/${name}`,{method:'POST',headers:headers(binding,token,override),body:JSON.stringify(args),...(signal?{signal}:{})}))
  return {status:response.status,body:await response.json()}
 }
 const dispatched=(op:string)=>sent.filter(event=>JSON.parse(event.envelope.body).op===op).length
  return {a,b,owner,rootA,rootB,approvals,details,errors,tool,dispatched,reconnectWindow,failExec:(count:number)=>{failExec=count},failExecRemote:(count:number)=>{failRemote=count},rejectStatusAfter:(count:number)=>{rejectStatusAfter=count;rejectStatusSeen=0},deferApproval:(on:boolean)=>{deferApproval=on},pendingApprovals:()=>approvalQueue,resolveApproval:(value:boolean)=>{const event=approvalQueue.shift();if(!event)throw new Error('no pending approval');return reply(event,{result:value})},holdStatus:(hold:boolean)=>{holdStatus=hold}}
}

test('approved foreground and background execution completes once',async()=>{
 const fg=[process.execPath,'-e',"console.log('remote-fg')"]
 const waitForGo="const fs=require('node:fs');while(!fs.existsSync('go.txt'))Bun.sleepSync(10);"
 const bg=[process.execPath,'-e',waitForGo+"console.log('remote-bg')"]
 const p=await pair({localMode:'ask',remoteMode:'ask',commands:[fg,bg]})
 expect(p.owner.windowKey).toBe('')
 const hosts=await p.tool('list_hosts',{})
 expect(hosts.status).toBe(200)
 expect(hosts.body.hosts).toEqual([expect.objectContaining({name:'b',state:'connected',kind:'remote',compatible:true})])
 p.approvals.push(true,true)
 const foreground=await p.tool('remote_exec',{host:'b',argv:fg,cwd:p.rootB})
 expect(foreground.status).toBe(200)
 expect(foreground.body).toMatchObject({host:'b',state:'done',exitCode:0})
 expect(foreground.body.job_id).toMatch(/^rj_[0-9a-f]{32}$/)
 expect(foreground.body.stdout).toContain('remote-fg')
 expect(p.details[0]).toContain('remote-fg')
 const background=await p.tool('remote_exec',{host:'b',argv:bg,cwd:p.rootB,background:true})
 expect(background.status).toBe(200)
 expect(background.body).toMatchObject({host:'b',state:'running'})
 const jobId=background.body.job_id
 writeFileSync(join(p.rootB,'go.txt'),'go')
 const wakes=()=>p.a.store.db.query<{id:string,text:string},[string]>('SELECT id,text FROM wakes WHERE coordinatorId=?').all(p.owner.id).filter(wake=>wake.text.includes(jobId))
 await until(()=>wakes().length===1)
 const wake=wakes()[0]
 expect(wake.text.startsWith(`[Remote job ${jobId} done on b] `)).toBe(true)
 const status=await p.tool('remote_job',{action:'status',job_id:jobId})
 expect(status.body).toMatchObject({job_id:jobId,state:'done',exitCode:0})
 expect(status.body.stdout).toContain('remote-bg')
 expect(wakes()).toHaveLength(1)
 expect(p.details).toHaveLength(2)
 expect(p.errors).toEqual([])
})

test('denies unapproved, out-of-scope, stale, read-only, worker, and foreign remote calls',async()=>{
 const argv=[process.execPath,'-e',"console.log('denied')"]
 const p=await pair({localMode:'ask',remoteMode:'ask',commands:[argv]})
 p.approvals.push(false)
 const denied=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB})
 expect([400,403]).toContain(denied.status)
 expect(p.dispatched('exec')).toBe(0)

 const viewer=p.a.attachCoordinator({pane:'viewer',sessionId:'chat',windowKey:p.owner.windowKey,connection:crypto.randomUUID(),provider:'codex'})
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

 const statusesBeforeForeign=p.dispatched('status')
 const foreign=await p.tool('remote_job',{action:'status',job_id:'rj_'+'0'.repeat(32)})
 expect([400,403,404]).toContain(foreign.status)
 expect(p.dispatched('status')).toBe(statusesBeforeForeign)
 p.approvals.push(true)
 const owned=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB})
 expect(owned.status).toBe(200)
 const other=p.a.attachCoordinator({pane:'other',sessionId:'other-chat',windowKey:p.owner.windowKey,connection:crypto.randomUUID(),provider:'codex'})
 const statusesBeforeOwnership=p.dispatched('status')
 const foreignJob=await p.tool('remote_job',{action:'status',job_id:owned.body.job_id},other)
 expect([400,403,404]).toContain(foreignJob.status)
 expect(p.dispatched('status')).toBe(statusesBeforeOwnership)

 const trusted=await pair({commands:[]})
 const notAllowed=await trusted.tool('remote_exec',{host:'b',argv,cwd:trusted.rootB})
 expect([400,403]).toContain(notAllowed.status)
 expect(trusted.dispatched('exec')).toBe(0)

 const remoteAsk=await pair({localMode:'trusted',remoteMode:'ask',commands:[argv]})
 remoteAsk.approvals.push(false)
 const remoteDenied=await remoteAsk.tool('remote_exec',{host:'b',argv,cwd:remoteAsk.rootB})
 expect([400,403]).toContain(remoteDenied.status)
 expect(remoteAsk.details).toHaveLength(1)
 expect(remoteAsk.dispatched('exec')).toBe(0)

 const noInfo=await pair({localOperations:['exec']})
 const infoDenied=await noInfo.tool('list_hosts',{details:true})
 expect([400,403]).toContain(infoDenied.status)
 expect((await noInfo.tool('list_hosts',{})).status).toBe(200)

 const remoteReject=await pair({commands:[argv],remoteOperations:['cancel']})
 const rejected=await remoteReject.tool('remote_exec',{host:'b',argv,cwd:remoteReject.rootB})
 expect(rejected.status).toBe(403)
 expect(rejected.body.error).toContain('operation not allowed')
 expect(remoteReject.dispatched('exec')).toBe(1)
})

test('dedups client requests and reconciles an interrupted background job once',async()=>{
 const script="const fs=require('node:fs');fs.writeFileSync('ran.txt',(fs.existsSync('ran.txt')?fs.readFileSync('ran.txt','utf8'):'')+'x\\n');console.log('ran')"
 const argv=[process.execPath,'-e',script]
 const waitForGo="const fs=require('node:fs');while(!fs.existsSync('go.txt'))Bun.sleepSync(10);"
 const bg=[process.execPath,'-e',waitForGo+"fs.writeFileSync('bg.txt','done');console.log('bg')"]
 const p=await pair({commands:[argv,bg]})
 const first=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB,client_request_id:'dedup'})
 expect(first.status).toBe(200)
 expect(first.body).toMatchObject({state:'done',exitCode:0})
 const second=await p.tool('remote_exec',{host:'b',argv,cwd:p.rootB,client_request_id:'dedup'})
 expect(second.status).toBe(200)
 expect(second.body.job_id).toBe(first.body.job_id)
 expect(readFileSync(join(p.rootB,'ran.txt'),'utf8')).toBe('x\n')
 expect(p.dispatched('exec')).toBe(1)
 const mismatch=await p.tool('remote_exec',{host:'b',argv:bg,cwd:p.rootB,client_request_id:'dedup'})
 expect([400,403]).toContain(mismatch.status)
 expect(mismatch.body.job_id).toBeUndefined()
 expect(p.dispatched('exec')).toBe(1)

 p.holdStatus(true)
 p.failExec(1)
 const dropped=await p.tool('remote_exec',{host:'b',argv:bg,cwd:p.rootB,background:true,client_request_id:'reconnect'})
 expect(dropped.status).toBe(200)
 expect(dropped.body).toMatchObject({host:'b',state:'unknown'})
 const jobId=dropped.body.job_id
 expect(jobId).toMatch(/^rj_[0-9a-f]{32}$/)
 const retry=await p.tool('remote_exec',{host:'b',argv:bg,cwd:p.rootB,background:true,client_request_id:'reconnect'})
 expect(retry.status).toBe(200)
 expect(retry.body).toMatchObject({job_id:jobId,state:'unknown'})
 expect(p.dispatched('exec')).toBe(2)
 writeFileSync(join(p.rootB,'go.txt'),'go')
 await until(()=>existsSync(join(p.rootB,'bg.txt')))
 await p.reconnectWindow()
 expect(p.a.coordinators.current(p.owner.pane)?.generation).toBe(p.owner.generation)
 p.holdStatus(false)
 const wakes=()=>p.a.store.db.query<{id:string,text:string},[string]>('SELECT id,text FROM wakes WHERE coordinatorId=?').all(p.owner.id).filter(wake=>wake.text.includes(jobId))
 let status=await p.tool('remote_job',{action:'status',job_id:jobId})
 for(const deadline=Date.now()+5000;status.body.state==='running'&&Date.now()<deadline;status=await p.tool('remote_job',{action:'status',job_id:jobId}))await sleep(10)
 expect(status.body).toMatchObject({job_id:jobId,state:'done',exitCode:0})
 expect(status.body.stdout).toContain('bg')
 await until(()=>wakes().length===1)
 const settled=await p.tool('remote_exec',{host:'b',argv:bg,cwd:p.rootB,background:true,client_request_id:'reconnect'})
 expect(settled.status).toBe(200)
 expect(settled.body).toMatchObject({job_id:jobId,state:'done'})
 expect(p.dispatched('exec')).toBe(2)
 expect(wakes()).toHaveLength(1)
 expect(p.errors).toEqual([])
})

test('transfers a file to and from the remote root',async()=>{
 const p=await pair({localOperations:['upload','download'],remoteOperations:['upload','download']})
 const content=Buffer.from('remote transfer payload\n'.repeat(10))
 const localSource=join(p.rootA,'source.txt')
 writeFileSync(localSource,content)
 const upload=await p.tool('remote_transfer',{source:{host:'local',path:localSource},destination:{host:'b',path:join(p.rootB,'uploaded.txt')}})
 expect(upload.status).toBe(200)
 expect(upload.body).toMatchObject({host:'b',bytes:content.length,sha256:createHash('sha256').update(content).digest('hex'),path:join(p.rootB,'uploaded.txt'),strategy:'file'})
 expect(readFileSync(join(p.rootB,'uploaded.txt'))).toEqual(content)
 const localDestination=join(p.rootA,'downloaded.txt')
 const download=await p.tool('remote_transfer',{source:{host:'b',path:join(p.rootB,'uploaded.txt')},destination:{host:'local',path:localDestination}})
 expect(download.status).toBe(200)
 expect(download.body).toMatchObject({host:'b',bytes:content.length,sha256:upload.body.sha256,path:join(p.rootB,'uploaded.txt'),strategy:'file'})
 expect(readFileSync(localDestination)).toEqual(content)
 expect(p.errors).toEqual([])
})

test('preserves unknown foreground jobs on remote failures and reconciles without wake',async()=>{
 const waitForGo="const fs=require('node:fs');while(!fs.existsSync('go.txt'))Bun.sleepSync(10);"
 const fg=[process.execPath,'-e',waitForGo+"fs.writeFileSync('fg.txt','done');console.log('fg')"]
 const p=await pair({commands:[fg]})
 p.holdStatus(true)
 p.failExecRemote(1)
 const dropped=await p.tool('remote_exec',{host:'b',argv:fg,cwd:p.rootB,client_request_id:'fg-proxy'})
 expect(dropped.status).toBe(200)
 expect(dropped.body).toMatchObject({host:'b',state:'unknown'})
 const jobId=dropped.body.job_id
 expect(jobId).toMatch(/^rj_[0-9a-f]{32}$/)
 const retry=await p.tool('remote_exec',{host:'b',argv:fg,cwd:p.rootB,client_request_id:'fg-proxy'})
 expect(retry.status).toBe(200)
 expect(retry.body.job_id).toBe(jobId)
 expect(p.dispatched('exec')).toBe(1)
 writeFileSync(join(p.rootB,'go.txt'),'go')
 await until(()=>existsSync(join(p.rootB,'fg.txt')))
 await p.reconnectWindow()
 p.holdStatus(false)
 await until(()=>p.a.store.db.query<{state:string},[string]>('SELECT state FROM remote_jobs WHERE job_id=?').get(jobId)?.state==='done')
 const wakes=p.a.store.db.query<{id:string;text:string},[string]>('SELECT id,text FROM wakes WHERE coordinatorId=?').all(p.owner.id).filter(wake=>wake.text.includes(jobId))
 expect(wakes).toHaveLength(0)
 expect(p.errors).toEqual([])
})

test('continues waiting when a foreground retry finds the job running',async()=>{
 const waitForGo="const fs=require('node:fs');while(!fs.existsSync('go.txt'))Bun.sleepSync(10);"
 const fg=[process.execPath,'-e',waitForGo+"console.log('fg')"]
 const p=await pair({commands:[fg]})
 p.failExecRemote(1)
 const dropped=await p.tool('remote_exec',{host:'b',argv:fg,cwd:p.rootB,client_request_id:'fg-running'})
 expect(dropped.status).toBe(200)
 expect(dropped.body).toMatchObject({host:'b',state:'unknown'})
 const jobId=dropped.body.job_id
 expect(jobId).toMatch(/^rj_[0-9a-f]{32}$/)
 const retryPending=p.tool('remote_exec',{host:'b',argv:fg,cwd:p.rootB,client_request_id:'fg-running'})
 await until(()=>p.a.store.db.query<{state:string},[string]>('SELECT state FROM remote_jobs WHERE job_id=?').get(jobId)?.state==='running')
 writeFileSync(join(p.rootB,'go.txt'),'go')
 const retry=await retryPending
 expect(retry.status).toBe(200)
 expect(retry.body).toMatchObject({job_id:jobId,state:'done',exitCode:0})
 expect(retry.body.stdout).toContain('fg')
 expect(p.dispatched('exec')).toBe(1)
 const wakes=p.a.store.db.query<{id:string;text:string},[string]>('SELECT id,text FROM wakes WHERE coordinatorId=?').all(p.owner.id).filter(wake=>wake.text.includes(jobId))
 expect(wakes).toHaveLength(0)
 expect(p.errors).toEqual([])
})

test('propagates explicit remote rejection during foreground replay without redispatch',async()=>{
 const waitForGo="const fs=require('node:fs');while(!fs.existsSync('go.txt'))Bun.sleepSync(10);"
 const fg=[process.execPath,'-e',waitForGo+"console.log('fg')"]
 const p=await pair({commands:[fg]})
 p.failExecRemote(1)
 const dropped=await p.tool('remote_exec',{host:'b',argv:fg,cwd:p.rootB,client_request_id:'fg-reject'})
 expect(dropped.status).toBe(200)
 expect(dropped.body).toMatchObject({host:'b',state:'unknown'})
 const jobId=dropped.body.job_id
 expect(jobId).toMatch(/^rj_[0-9a-f]{32}$/)
 p.rejectStatusAfter(4)
 const rejected=await p.tool('remote_exec',{host:'b',argv:fg,cwd:p.rootB,client_request_id:'fg-reject'})
 expect(rejected.status).toBe(403)
 expect(rejected.body.error).toContain('operation not allowed')
 expect(rejected.body.state).toBeUndefined()
 expect(p.dispatched('exec')).toBe(1)
 expect(p.a.store.db.query<{job_id:string},[string]>('SELECT job_id FROM remote_jobs WHERE job_id=?').get(jobId)?.job_id).toBe(jobId)
 writeFileSync(join(p.rootB,'go.txt'),'go')
 await until(()=>p.a.store.db.query<{state:string},[string]>('SELECT state FROM remote_jobs WHERE job_id=?').get(jobId)?.state==='done')
 const settled=await p.tool('remote_exec',{host:'b',argv:fg,cwd:p.rootB,client_request_id:'fg-reject'})
 expect(settled.status).toBe(200)
 expect(settled.body).toMatchObject({job_id:jobId,state:'done',exitCode:0})
 expect(p.dispatched('exec')).toBe(1)
 expect(p.errors).toEqual([])
})

test('aborts approved execution and transfer before dispatch',async()=>{
 const argv=[process.execPath,'-e',"console.log('never')"]
 const p=await pair({localMode:'ask',remoteMode:'ask'})
 p.deferApproval(true)
 const settled=(pending:Promise<ToolResponse|Error>)=>Promise.race([pending,sleep(2000).then(():never=>{throw new Error('Timed out waiting for aborted remote request')})])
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
 execAbort.abort()
 await p.resolveApproval(true)
 assertAborted(await settled(execPending))
 await sleep(50)
 expect(p.dispatched('exec')).toBe(0)
 const source=join(p.rootA,'source.txt')
 writeFileSync(source,'x')
 const transferAbort=new AbortController()
 const transferPending=p.tool('remote_transfer',{source:{host:'local',path:source},destination:{host:'b',path:join(p.rootB,'dest.txt')}},p.owner,{},p.a.token,transferAbort.signal).then((response):ToolResponse|Error=>response,(error:unknown)=>error instanceof Error?error:new Error(String(error)))
 await until(()=>p.pendingApprovals().length===1)
 transferAbort.abort()
 await p.resolveApproval(true)
 assertAborted(await settled(transferPending))
 await sleep(50)
 expect(p.dispatched('file.upload.begin')).toBe(0)
 expect(p.errors).toEqual([])
})
