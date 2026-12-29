import {randomBytes} from 'node:crypto'
import {posix,win32} from 'node:path'
import type {Broker} from './broker'
import type {BackgroundJob} from './background-jobs'
import {argvArg,envArg,envDigest,safePath,toolchainsArg,validHost,type Decision,type Hello,type Host,type Job,type Peer,type Payload} from './remote-policy'
import type {Folder} from './remote-folders'
import {transferArgs,transferRemote} from './remote-transfer'
import type {RemoteWire} from './remote-wire'
import type {CoordinatorBinding} from './types'

type JobRow={
 job_id:string
 owner:string
 host:string
 argv:string
 env_digest:string|null
 cwd:string
 timeout_ms:number|null
 background:number
 state:Job['state']
 started_at:number
 ended_at:number|null
 exit_code:number|null
 stdout:string|null
 stderr:string|null
 error:string|null
 wake_sent:number
 client_request_id:string|null
 pane:string
 window_key:string
 project:string|null
 receiver_id:string|null
 updated_at:number
}

type Project={root:string;id:string}
type TransferEntry={id:string;owner:string;host:string;path:string;bytes:number;total:number;startedAt:number}
type Progress=(progress:string,host:string)=>void
type Args=Record<string,unknown>
type HelloArgs={details?:boolean;toolchains?:string[];delivery_folder?:Folder}
type PreparedHello=Hello&{workspace:string;delivery_folder?:Folder}
type PollState={key:string;attempts:number;failures:number;nextAt:number}
type KnownBytes={stdout?:number;stderr?:number}

const jobIdPattern=/^rj_[0-9a-f]{32}$/
const validState:Record<string,boolean>={running:true,done:true,failed:true,cancelled:true,timed_out:true,unknown:true}
const terminalState:Record<string,boolean>={running:false,done:true,failed:true,cancelled:true,timed_out:true,unknown:false}
const pollInitialMs=120
const pollMaxMs=2000
const pollBackoffMs=500
const pollBackoffMaxMs=30_000
const listHelloTimeoutMs=10_000
const controlChars=/[\x00-\x1f\x7f]/

export function adaptivePollDelay(attempts:number):number{
 const step=Number.isFinite(attempts)&&attempts>0?Math.floor(attempts):0
 return Math.min(pollMaxMs,Math.round(pollInitialMs*1.5**step))
}

const isObject=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value)
const isTerminal=(state:Job['state'])=>terminalState[state]===true
const isRemoteError=(error:unknown)=>!!error&&typeof error==='object'&&'remote' in error&&error.remote===true
const remoteRejection=/^(invalid request|invalid command|unsupported operation|operation not allowed|approval required|command not allowed|unsafe path|unsafe workspace|path not allowed|no allowed roots|unauthorized|remote disabled|remote receiver closed|unknown peer|unknown job|job id was already used for a different request|invalid receiver|receiver changed|receiver mismatch|invalid receiver id|invalid project|invalid owner|invalid workspace|workspace unavailable)$/i
const sameBinding=(left:CoordinatorBinding,right:CoordinatorBinding)=>left.id===right.id&&left.pane===right.pane&&left.windowKey===right.windowKey&&left.connection===right.connection&&left.generation===right.generation

function noExtra(value:Record<string,unknown>,keys:readonly string[]){
 for(const key of Object.keys(value))if(!keys.includes(key))throw new Error(`unexpected field: ${key}`)
}

function stringArg(value:unknown,name:string):string{
 if(typeof value!=='string'||!value||value.includes('\0'))throw new Error(`invalid ${name}`)
 return value
}

function timeoutArg(value:unknown):number|undefined{
 if(value===undefined)return undefined
 if(typeof value!=='number'||!Number.isSafeInteger(value)||value<=0||value>2_147_483_647)throw new Error('invalid timeout_ms')
 return value
}

function requestIdArg(value:unknown):string|undefined{
 if(value===undefined)return undefined
 if(typeof value!=='string'||!value||controlChars.test(value))throw new Error('invalid client_request_id')
 return value
}

function jobIdArg(value:unknown):string{
 if(typeof value!=='string'||!jobIdPattern.test(value))throw new Error('invalid job_id')
 return value
}

function isWindowsAbsolute(value:string):boolean{
 return /^[A-Za-z]:[\\/]/.test(value)||/^\\\\[^\\/]+[\\/][^\\/]+/.test(value)
}

function remotePathUnder(workspace:unknown,target:unknown):boolean{
 if(typeof workspace!=='string'||typeof target!=='string'||!workspace||!target)return false
 if(controlChars.test(workspace)||controlChars.test(target))return false
 if(isWindowsAbsolute(workspace)){
  if(!isWindowsAbsolute(target))return false
  const rest=/^[A-Za-z]:/.test(target)?target.slice(2):target
  if(rest.includes(':'))return false
  const root=workspace.split(/[\\/]+/).filter(Boolean).map(segment=>segment.toLowerCase())
  const parts=target.split(/[\\/]+/).filter(Boolean).map(segment=>segment.toLowerCase())
  if(parts.some(segment=>segment==='.'||segment==='..')||parts.length<root.length)return false
  return root.every((segment,index)=>parts[index]===segment)
 }
 if(!workspace.startsWith('/')||!target.startsWith('/'))return false
 const root=workspace.split('/').filter(Boolean)
 const parts=target.split('/').filter(Boolean)
 if(parts.some(segment=>segment==='.'||segment==='..')||parts.length<root.length)return false
 return root.every((segment,index)=>parts[index]===segment)
}

function uploadPath(workspace:string,path:string,folder?:Folder,root?:string):string{
 const windows=isWindowsAbsolute(workspace)
 const valid=(value:string)=>{
  if(controlChars.test(value))return false
  if(!windows)return value.startsWith('/')&&!value.split('/').some(part=>part==='.'||part==='..')
  return /^[A-Za-z]:[\\/]/.test(value)&&!value.slice(3).split(/[\\/]/).some(part=>
   /[<>:"|?*]|[. ]$/.test(part)||/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(\.|$)/i.test(part))
 }
 if(!valid(workspace))throw new Error('invalid remote workspace')
 if(folder){
  if(!root||!valid(root))throw new Error('remote delivery folder unavailable')
  path=(windows?win32:posix).join(root,path)
 }
 if(!valid(path)||path.endsWith('/')||(windows&&path.endsWith('\\')))throw new Error('unsafe path')
 return path
}

function parseHello(value:unknown):Hello{
 if(!isObject(value)||value.version!==2)throw new Error('incompatible remote peer')
 const {receiver_id,enabled,workspace,delivery_root,info}=value
 if(typeof receiver_id!=='string'||!receiver_id||controlChars.test(receiver_id))throw new Error('incompatible remote peer')
 if(typeof enabled!=='boolean')throw new Error('incompatible remote peer')
 if(workspace!==undefined&&(typeof workspace!=='string'||!workspace||controlChars.test(workspace)))throw new Error('incompatible remote peer')
 if(delivery_root!==undefined&&(!enabled||typeof delivery_root!=='string'||!delivery_root||controlChars.test(delivery_root)))throw new Error('incompatible remote peer')
 return {version:2,receiver_id,enabled,...(workspace!==undefined?{workspace}:{}),...(delivery_root!==undefined?{delivery_root}:{}),...(info!==undefined?{info}:{})}
}

function tailText(value:string,limit:number):string{
 if(value.length<=limit)return value
 return value.slice(value.length-limit).replace(/^[\uDC00-\uDFFF]/,'')
}

function preDispatch(error:unknown):boolean{
 const message=error instanceof Error?error.message:String(error)
 return /invalid coordinator binding|coordinator window is not connected|invalid remote host|invalid remote payload|owner mismatch|remote disabled|invalid payload|not connected|remote wire closed/i.test(message)
}

function sleep(ms:number,signal:AbortSignal):Promise<void>{
 const {promise,resolve,reject}=Promise.withResolvers<void>()
 if(signal.aborted){reject(new Error('aborted'));return promise}
 let timer:ReturnType<typeof setTimeout>
 const onAbort=()=>{clearTimeout(timer);reject(new Error('aborted'))}
 timer=setTimeout(()=>{signal.removeEventListener('abort',onAbort);resolve()},ms)
 signal.addEventListener('abort',onAbort,{once:true})
 return promise
}

function raceCall<T>(promise:Promise<T>,signal:AbortSignal,deadline?:number):Promise<T>{
 const {promise:result,resolve,reject}=Promise.withResolvers<T>()
 let settled=false
 let timer:ReturnType<typeof setTimeout>|undefined
 let onAbort:()=>void
 const cleanup=()=>{clearTimeout(timer);signal.removeEventListener('abort',onAbort)}
 const finish=(run:()=>void)=>{
  if(settled)return
  settled=true
  cleanup()
  run()
 }
 onAbort=()=>finish(()=>reject(new Error('aborted')))
 promise.then(value=>finish(()=>resolve(value)),error=>finish(()=>reject(error)))
 if(signal.aborted){finish(()=>reject(new Error('aborted')));return result}
 signal.addEventListener('abort',onAbort,{once:true})
 if(deadline!==undefined){
  const remaining=deadline-Date.now()
  if(remaining<=0){finish(()=>reject(new Error('remote request timed out')));return result}
  timer=setTimeout(()=>finish(()=>reject(new Error('remote request timed out'))),remaining)
 }
 return result
}

export class RemoteController{
 private readonly closeAbort=new AbortController()
 private readonly observers=new Map<string,number>()
 private readonly inFlight=new Set<string>()
 private readonly pollState=new Map<string,PollState>()
 private readonly knownBytes=new Map<string,KnownBytes>()
 private readonly transfers=new Map<string,TransferEntry>()
 private pollTimer:ReturnType<typeof setTimeout>|undefined
 private pollAt=0
 private closed=false
 private ticking=false

 constructor(private readonly b:Broker,private readonly wire:RemoteWire){
  b.store.db.exec(`CREATE TABLE IF NOT EXISTS remote_jobs(
   job_id TEXT PRIMARY KEY,
   owner TEXT NOT NULL,
   host TEXT NOT NULL,
   argv TEXT NOT NULL,
   env_digest TEXT,
   cwd TEXT NOT NULL,
   timeout_ms INTEGER,
   background INTEGER NOT NULL DEFAULT 0,
   state TEXT NOT NULL,
   started_at INTEGER NOT NULL,
   ended_at INTEGER,
   exit_code INTEGER,
   stdout TEXT,
   stderr TEXT,
   error TEXT,
   wake_sent INTEGER NOT NULL DEFAULT 0,
   client_request_id TEXT,
   pane TEXT NOT NULL,
   window_key TEXT NOT NULL,
   project TEXT,
   receiver_id TEXT,
   updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS remote_jobs_request ON remote_jobs(owner,client_request_id) WHERE client_request_id IS NOT NULL;`)
  const columns=b.store.db.query<{name:string},[]>("PRAGMA table_info(remote_jobs)").all().map(column=>column.name)
  if(!columns.includes('env_digest'))b.store.db.exec('ALTER TABLE remote_jobs ADD COLUMN env_digest TEXT')
  if(!columns.includes('project'))b.store.db.exec('ALTER TABLE remote_jobs ADD COLUMN project TEXT')
  if(!columns.includes('receiver_id'))b.store.db.exec('ALTER TABLE remote_jobs ADD COLUMN receiver_id TEXT')
  try{b.store.db.run("UPDATE remote_jobs SET state='unknown',updated_at=? WHERE state='running' AND (project IS NULL OR receiver_id IS NULL)",[Date.now()])}catch{}
  this.scheduleNext()
 }

 async tool(binding:CoordinatorBinding,name:string,args:unknown,signal?:AbortSignal,progress?:Progress):Promise<unknown>{
  this.assertBinding(binding)
  if(this.closed)throw new Error('remote controller closed')
  if(!isObject(args))throw new Error('invalid remote arguments')
  if(name==='list_hosts')return this.listHosts(binding,args,signal)
  if(name==='remote_exec')return this.exec(binding,args,signal,progress)
  if(name==='remote_job')return this.job(binding,args,signal,progress)
  if(name==='remote_transfer')return this.transfer(binding,args,signal,progress)
  throw new Error('unknown remote tool')
 }

 jobs(owner:string):BackgroundJob[]{
  if(typeof owner!=='string'||!owner)return []
  const rows=this.b.store.db.query<JobRow,[string]>('SELECT * FROM remote_jobs WHERE owner=? ORDER BY started_at,rowid').all(owner)
  const out=rows.map(row=>this.backgroundJob(row))
  for(const entry of this.transfers.values()){
   if(entry.owner!==owner)continue
   out.push({
    id:entry.id,
    sessionId:owner,
    kind:'remote',
    label:`${entry.host}: ${entry.path}`.slice(0,160),
    command:'transfer',
    startedAt:entry.startedAt,
    status:'running',
    output:entry.total>0?`${entry.bytes}/${entry.total} bytes`:`${entry.bytes} bytes`,
    cancellable:false,
   })
  }
  if(!this.closed)this.scheduleNext()
  return out.sort((a,b)=>a.startedAt-b.startedAt)
 }

 close():void{
  if(this.closed)return
  this.closed=true
  clearTimeout(this.pollTimer)
  this.pollTimer=undefined
  this.closeAbort.abort()
  try{this.b.store.db.run("UPDATE remote_jobs SET state='unknown',updated_at=? WHERE state='running'",[Date.now()])}catch{}
  this.pollState.clear()
  this.knownBytes.clear()
  this.transfers.clear()
 }

 private async listHosts(binding:CoordinatorBinding,args:Args,signal?:AbortSignal){
  noExtra(args,['details','toolchains'])
  if(args.details!==undefined&&typeof args.details!=='boolean')throw new Error('invalid details')
  const details=args.details===true
  const toolchains=toolchainsArg(args.toolchains)
  const project=this.b.remotePolicy.project(this.assertBinding(binding))
  const listed=await this.wire.list(binding)
  const helloArgs:HelloArgs={}
  if(details)helloArgs.details=true
  if(toolchains!==undefined)helloArgs.toolchains=toolchains
  const linked=this.link(signal)
  try{
   const hosts=await Promise.all(listed.map(async(host):Promise<Host>=>{
    if(host.kind!=='remote')return host
    if(host.state!=='connected'){
     const result:Host={...host,compatible:false,error:host.error??'host disconnected'}
     delete result.enabled
     delete result.workspace
     delete result.receiver_id
     delete result.info
     return result
    }
    try{
     const hello=await raceCall(this.hello(binding,host.name,project.id,helloArgs),linked.signal,Date.now()+listHelloTimeoutMs)
     const result:Host={...host,compatible:true,enabled:hello.enabled,receiver_id:hello.receiver_id}
     if(hello.workspace!==undefined)result.workspace=hello.workspace
     else delete result.workspace
     if(hello.info!==undefined)result.info=hello.info
     else delete result.info
     return result
    }catch{
     if(linked.signal.aborted)throw new Error('remote request aborted')
     const result:Host={...host,compatible:false,error:'remote peer unavailable or incompatible'}
     delete result.enabled
     delete result.workspace
     delete result.receiver_id
     delete result.info
     return result
    }
   }))
   this.recheck(binding,project,linked.signal)
   return {hosts}
  }finally{linked.dispose()}
 }

 private async exec(binding:CoordinatorBinding,args:Args,signal?:AbortSignal,progress?:Progress){
  noExtra(args,['host','argv','env','cwd','timeout_ms','background','client_request_id'])
  const host=validHost(args.host)
  const argv=argvArg(args.argv)
  const env=envArg(args.env)
  const digest=envDigest(env)
  const cwd=stringArg(args.cwd,'cwd')
  const timeout_ms=timeoutArg(args.timeout_ms)
  if(args.background!==undefined&&typeof args.background!=='boolean')throw new Error('invalid background')
  const background=args.background===true
  const client_request_id=requestIdArg(args.client_request_id)
  if(signal?.aborted)throw new Error('remote request aborted')
  const project=this.b.remotePolicy.project(this.assertBinding(binding))
  const encoded=JSON.stringify(argv)
  if(client_request_id){
   const existing=this.findRequest(binding.id,client_request_id)
   if(existing){
    this.checkRequest(existing,host,encoded,digest,cwd,timeout_ms,background,project.id)
    return this.replay(binding,existing,signal)
   }
  }
  const hello=await this.prepare(binding,host,project,signal,progress)
  if(!remotePathUnder(hello.workspace,cwd))throw new Error('cwd outside remote workspace')
  await this.authorize(binding,project,host,hello,`Run on ${host}: argv=${encoded}${env?` env=${JSON.stringify(env)}`:''} cwd=${cwd} timeout_ms=${timeout_ms!==undefined?timeout_ms:'none'}`,'remote execution approval denied',signal,progress)
  const job_id=`rj_${randomBytes(16).toString('hex')}`
  const startedAt=Date.now()
  try{
   this.b.store.db.run(`INSERT INTO remote_jobs(job_id,owner,host,argv,env_digest,cwd,timeout_ms,background,state,started_at,wake_sent,client_request_id,pane,window_key,project,receiver_id,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [job_id,binding.id,host,encoded,digest,cwd,timeout_ms??null,background?1:0,'running',startedAt,0,client_request_id??null,binding.pane,binding.windowKey,project.id,hello.receiver_id,startedAt])
  }catch(error){
   if(client_request_id){
    const existing=this.findRequest(binding.id,client_request_id)
    if(existing){
     this.checkRequest(existing,host,encoded,digest,cwd,timeout_ms,background,project.id)
     return this.replay(binding,existing,signal)
    }
   }
   throw error
  }
  this.pollState.set(job_id,{key:this.paceKey(binding),attempts:0,failures:0,nextAt:startedAt+adaptivePollDelay(0)})
  this.inFlight.add(job_id)
  this.emitTray(binding.id,binding.pane)
  const linked=this.link(signal)
  const deadline=timeout_ms!==undefined?Date.now()+timeout_ms+5000:undefined
  try{
   let response:unknown
   try{
    const payload:Payload={owner:binding.id,op:'exec',args:{job_id,argv,cwd,...(env?{env}:{}),...(timeout_ms!==undefined?{timeout_ms}:{})},project:project.id,receiver_id:hello.receiver_id}
    progress?.('executing',host)
    response=await raceCall(this.wire.call(binding,host,payload),linked.signal,deadline)
   }catch(error){
    if(this.closed)return this.getJob(job_id)!
    if(isRemoteError(error)){
     if(error instanceof Error&&remoteRejection.test(error.message)){
      this.b.store.db.run('DELETE FROM remote_jobs WHERE job_id=?',[job_id])
      this.forgetJob(job_id)
      this.emitTray(binding.id,binding.pane)
      throw error
     }
     this.markUnknown(job_id)
     this.emitTray(binding.id,binding.pane)
     return this.getJob(job_id)!
    }
    if(preDispatch(error)){
     this.b.store.db.run('DELETE FROM remote_jobs WHERE job_id=?',[job_id])
     this.forgetJob(job_id)
     this.emitTray(binding.id,binding.pane)
     throw error
    }
    this.markUnknown(job_id)
    this.emitTray(binding.id,binding.pane)
    return this.getJob(job_id)!
   }
   const row=this.row(job_id)!
   const applied=this.applyRemoteJob(row,response)
   if(applied.changed)this.emitTray(binding.id,binding.pane)
   if(background||isTerminal(applied.job.state)||applied.job.state==='unknown')return applied.job
   return await this.waitForeground(binding,job_id,linked.signal,deadline)
  }finally{
   this.inFlight.delete(job_id)
   linked.dispose()
   this.scheduleNext()
  }
 }

 private findRequest(owner:string,client_request_id:string):JobRow|undefined{
  return this.b.store.db.query<JobRow,[string,string]>('SELECT * FROM remote_jobs WHERE owner=? AND client_request_id=?').get(owner,client_request_id)??undefined
 }

 private checkRequest(row:JobRow,host:string,encoded:string,digest:string|null,cwd:string,timeout_ms:number|undefined,background:boolean,projectId:string){
  if(row.host!==host||row.argv!==encoded||row.env_digest!==digest||row.cwd!==cwd||(row.timeout_ms??undefined)!==timeout_ms||!!row.background!==background||(row.project!==null&&row.project!==projectId))throw new Error('client_request_id conflict')
 }

 private async replay(binding:CoordinatorBinding,row:JobRow,signal?:AbortSignal){
  if(row.background||isTerminal(row.state))return this.jobView(row)
  if(!row.project||!row.receiver_id){
   this.markUnknown(row.job_id)
   return this.getJob(row.job_id)!
  }
  const linked=this.link(signal)
  const had=this.inFlight.has(row.job_id)
  if(!had)this.inFlight.add(row.job_id)
  try{
   if(row.state==='unknown'){
    if(linked.signal.aborted)return this.getJob(row.job_id)!
    const current=this.ownerBinding(binding.id)
    if(!current||!sameBinding(current,binding))return this.getJob(row.job_id)!
    try{
     const applied=await this.fetchJob(current,row,linked.signal,row.timeout_ms!==null?Date.now()+row.timeout_ms+5000:undefined)
     if(!applied)return this.getJob(row.job_id)!
     if(applied.changed)this.emitTray(binding.id,current.pane)
     if(applied.job.state!=='running')return applied.job
    }catch(error){
     if(error instanceof Error&&/stale coordinator attachment/.test(error.message))throw error
     if(isRemoteError(error)&&!(error instanceof Error&&/unknown job/i.test(error.message)))throw error
     this.markUnknown(row.job_id)
     return this.getJob(row.job_id)!
    }
   }
   const deadline=row.timeout_ms!==null?Date.now()+row.timeout_ms+5000:undefined
   return await this.waitForeground(binding,row.job_id,linked.signal,deadline)
  }finally{
   if(!had)this.inFlight.delete(row.job_id)
   linked.dispose()
   this.scheduleNext()
  }
 }

 private async waitForeground(binding:CoordinatorBinding,job_id:string,signal:AbortSignal,deadline?:number,observing=false):Promise<Job>{
  const owner=binding.id
  let job=this.getJob(job_id)!
  let attempts=0
  while(!isTerminal(job.state)&&job.state!=='unknown'){
   if(this.closed||signal.aborted)break
   if(deadline!==undefined&&Date.now()>=deadline)break
   const current=observing?this.assertBinding(binding):this.ownerBinding(owner)
   if(!current){this.markUnknown(job_id);job=this.getJob(job_id)!;break}
   if(!sameBinding(current,binding))throw new Error('stale coordinator attachment')
   let wait=adaptivePollDelay(attempts)
   if(deadline!==undefined){
    const remaining=deadline-Date.now()
    if(remaining<=0)break
    wait=Math.min(wait,remaining)
   }
   try{await sleep(wait,signal)}catch{break}
   attempts++
   if(this.closed||signal.aborted)break
   if(deadline!==undefined&&Date.now()>=deadline)break
   const active=observing?this.assertBinding(binding):this.ownerBinding(owner)
   if(!active){this.markUnknown(job_id);job=this.getJob(job_id)!;break}
   if(!sameBinding(active,binding))throw new Error('stale coordinator attachment')
   const row=this.row(job_id)
   if(!row||row.owner!==owner)break
   if(isTerminal(row.state))return this.jobView(row)
   if(!row.project||!row.receiver_id){this.markUnknown(job_id);job=this.getJob(job_id)!;break}
   try{
    const applied=await this.fetchJob(active,row,signal,deadline)
    if(!applied)break
    job=applied.job
    if(applied.changed)this.emitTray(owner,active.pane)
   }catch(error){
    if(observing)throw error
    if(error instanceof Error&&/stale coordinator attachment/.test(error.message))throw error
    if(isRemoteError(error)&&!(error instanceof Error&&/unknown job/i.test(error.message)))throw error
    this.markUnknown(job_id)
    job=this.getJob(job_id)!
    this.emitTray(owner)
    break
   }
  }
  if(observing&&signal.aborted)throw new Error('remote request aborted')
  if(job.state==='running'){
   this.markUnknown(job_id)
   job=this.getJob(job_id)!
   this.emitTray(owner)
  }
  return job
 }

 private async job(binding:CoordinatorBinding,args:Args,signal?:AbortSignal,progress?:Progress){
  noExtra(args,['action','job_id','offset','stream'])
  const action=args.action
  if(action!=='list'&&action!=='status'&&action!=='wait'&&action!=='output'&&action!=='cancel')throw new Error('invalid remote_job action')
  if(action==='list'){
   const rows=this.b.store.db.query<JobRow,[string]>('SELECT * FROM remote_jobs WHERE owner=? ORDER BY started_at,rowid').all(binding.id)
   return {jobs:rows.map(row=>this.jobView(row))}
  }
  const job_id=jobIdArg(args.job_id)
  if(action==='output'){
   if(args.stream!==undefined&&args.stream!=='stdout'&&args.stream!=='stderr')throw new Error('invalid stream')
   if(args.offset!==undefined&&(typeof args.offset!=='number'||!Number.isSafeInteger(args.offset)||args.offset<0))throw new Error('invalid offset')
  }
  const row=this.ownedRow(binding.id,job_id)
  if(action==='output'){
   if(!row.project||!row.receiver_id)throw new Error('remote job has no pinned target')
   const stream=args.stream==='stderr'?'stderr':'stdout'
   const offset=typeof args.offset==='number'?args.offset:0
   const linked=this.link(signal)
   try{
    const response=await raceCall(this.wire.call(binding,row.host,this.jobPayload(row,'output',{job_id,stream,offset})),linked.signal)
    if(!isObject(response))throw new Error('invalid remote output response')
    const {text,has_more,next_offset,offset:actualOffset,truncated,dropped_bytes}=response
    if(typeof text!=='string'||typeof has_more!=='boolean'||typeof next_offset!=='number'||!Number.isSafeInteger(next_offset)||next_offset<0||typeof actualOffset!=='number'||!Number.isSafeInteger(actualOffset)||actualOffset<0||actualOffset>next_offset)throw new Error('invalid remote output response')
    const dropped=typeof dropped_bytes==='number'&&Number.isSafeInteger(dropped_bytes)&&dropped_bytes>=0?dropped_bytes:0
    return {job_id,host:row.host,stream,offset:actualOffset,next_offset,has_more,text,truncated:truncated===true,dropped_bytes:dropped}
   }finally{linked.dispose()}
  }
  if(signal?.aborted)throw new Error('remote request aborted')
  if(isTerminal(row.state))return this.consumeJob(row)
  if(!row.project||!row.receiver_id){
   this.markUnknown(job_id)
   return this.getJob(job_id)!
  }
  if(action==='cancel'){
   const project=this.b.remotePolicy.project(this.assertBinding(binding))
   if(project.id!==row.project)throw new Error('remote job project changed')
   const hello=await this.prepare(binding,row.host,project,signal,progress)
   if(hello.receiver_id!==row.receiver_id)throw new Error('remote receiver changed')
   await this.authorize(binding,project,row.host,hello,`Cancel job ${job_id} on ${row.host}: argv=${JSON.stringify(this.argv(row))} cwd=${row.cwd}`,'remote cancel approval denied',signal,progress)
  }
  const linked=this.link(signal)
  this.observers.set(job_id,(this.observers.get(job_id)??0)+1)
  try{
   if(action==='wait')progress?.('waiting',row.host)
   if(action==='cancel')progress?.('executing',row.host)
   try{
    const applied=await this.fetchJob(binding,row,linked.signal,undefined,action==='cancel'?'cancel':'status')
    if(!applied)throw new Error('remote job not found')
    if(applied.changed)this.emitTray(binding.id)
    if(action==='wait'&&applied.job.state==='running')await this.waitForeground(binding,job_id,linked.signal,undefined,true)
   }catch(error){
    if(linked.signal.aborted)throw new Error('remote request aborted')
    this.assertBinding(binding)
    if(error instanceof Error&&/stale coordinator attachment/.test(error.message))throw error
    if(isRemoteError(error)&&!(error instanceof Error&&/unknown job/i.test(error.message)))throw error
    this.markUnknown(job_id)
    this.emitTray(binding.id)
   }
   if(linked.signal.aborted)throw new Error('remote request aborted')
   this.assertBinding(binding)
   return this.consumeJob(this.ownedRow(binding.id,job_id))
  }finally{
   linked.dispose()
   const remaining=this.observers.get(job_id)!-1
   if(remaining)this.observers.set(job_id,remaining)
   else{
    this.observers.delete(job_id)
    if(!this.closed){
     const fresh=this.row(job_id)
     if(fresh)this.wakeJob(fresh)
     this.scheduleNext()
    }
   }
  }
 }

 private consumeJob(row:JobRow){
  const job=this.jobView(row)
  if(row.background&&isTerminal(row.state)){
   if(!row.wake_sent)this.b.store.db.run('UPDATE remote_jobs SET wake_sent=1 WHERE job_id=? AND owner=?',[row.job_id,row.owner])
   else{
    const text=this.wakeText(job)
    for(const wake of this.b.store.pendingWakesForCoordinator(row.owner)){
     if(wake.kind==='wake_coordinator'&&!wake.workerId&&wake.text===text)this.b.resolveWake(wake,'delivered')
    }
   }
  }
  return job
 }

 private async transfer(binding:CoordinatorBinding,args:Args,signal?:AbortSignal,progress?:Progress){
  const {clean,source,destination,strategy,revision,untracked,overwrite,remoteHost,direction}=transferArgs(args)
  const host=validHost(remoteHost)
  if(signal?.aborted)throw new Error('remote request aborted')
  const project=this.b.remotePolicy.project(this.assertBinding(binding))
  const peer:Peer={name:host,roots:[project.root]}
  const sourceLocal=source.host==='local'
  safePath(peer,sourceLocal?source.path:destination.path,!sourceLocal)
  const hello=await this.prepare(binding,host,project,signal,progress,destination.folder)
  const upload=sourceLocal&&strategy==='file'
  const destinationPath=upload?uploadPath(hello.workspace,destination.path,destination.folder,hello.delivery_root):destination.path
  if(destination.folder)clean.destination={host,path:destinationPath}
  const remotePath=sourceLocal?destinationPath:source.path
  const delivery=!remotePathUnder(hello.workspace,remotePath)
  if(delivery&&!upload)throw new Error('path outside remote workspace')
  const onceOnly=overwrite&&direction==='download'
  const detail=`Transfer on ${host}: source=${source.host}:${source.path} destination=${destination.host}:${destinationPath} direction=${direction} strategy=${strategy}${revision!==undefined?` revision=${revision}`:''} untracked=${JSON.stringify(untracked??[])} overwrite=${overwrite}`
  const approvalDetail=overwrite?(direction==='download'?`Overwrite local file: ${detail}`:`Overwrite on ${host}: ${detail}`):detail
  const epoch=await this.authorize(binding,project,host,hello,approvalDetail,overwrite?'remote overwrite approval denied':'remote transfer approval denied',signal,progress,onceOnly)
  const linked=this.link(signal)
  const startedAt=Date.now()
  const id=`rt_${randomBytes(16).toString('hex')}`
  const entry:TransferEntry={id,owner:binding.id,host,path:remotePath,bytes:0,total:0,startedAt}
  this.transfers.set(id,entry)
  this.emitTray(binding.id,binding.pane)
  let lastEmit=0
  const check=(full:boolean)=>{
   if(full){
    this.recheck(binding,project,linked.signal)
    if(this.b.remotePolicy.epoch()!==epoch)throw new Error('remote approval revoked')
   }else this.checkTransfer(binding,epoch,linked.signal)
  }
  try{
   progress?.('transferring',host)
   return await transferRemote(peer,binding.id,clean,async(op,opArgs)=>{
    if(this.closed)throw new Error('remote controller closed')
    const abort=op.endsWith('.abort')
    if(linked.signal.aborted&&!abort)throw new Error('transfer aborted')
    const full=!abort&&(op.endsWith('.begin')||op.endsWith('.finish')||op==='file.verify')
    if(abort)this.assertBinding(binding)
    else check(full)
    if(delivery&&op==='file.upload.begin')opArgs.delivery=true
    const payload:Payload={owner:binding.id,op,args:opArgs,project:project.id,receiver_id:hello.receiver_id}
    const result=await this.wire.call(binding,host,payload)
    if(!abort)check(full)
    return result
   },(bytes,total)=>{
    entry.bytes=bytes
    entry.total=total
    const now=Date.now()
    if(now-lastEmit>=100){lastEmit=now;this.emitTray(binding.id,binding.pane)}
   },linked.signal)
  }finally{
   this.transfers.delete(id)
   this.emitTray(binding.id,binding.pane)
   linked.dispose()
  }
 }

 private async hello(binding:CoordinatorBinding,host:string,project:string,args:HelloArgs):Promise<Hello>{
  this.assertBinding(binding)
  const payload:Payload={owner:binding.id,op:'hello',args,project}
  const response=await this.wire.call(binding,host,payload)
  return parseHello(response)
 }

 private async prepare(binding:CoordinatorBinding,host:string,project:Project,signal?:AbortSignal,progress?:Progress,folder?:Folder):Promise<PreparedHello>{
  progress?.('connecting',host)
  const hello=await this.hello(binding,host,project.id,folder?{delivery_folder:folder}:{})
  if(signal?.aborted)throw new Error('remote request aborted')
  if(!hello.enabled)throw new Error('remote receiver disabled')
  if(!hello.workspace)throw new Error('incompatible remote peer')
  this.recheck(binding,project,signal)
  return {...hello,workspace:hello.workspace,delivery_folder:folder}
 }

 private recheck(binding:CoordinatorBinding,project:Project,signal?:AbortSignal){
  if(signal?.aborted)throw new Error('remote request aborted')
  const current=this.assertBinding(binding)
  if(this.closed)throw new Error('remote controller closed')
  const fresh=this.b.remotePolicy.project(current)
  if(fresh.id!==project.id||fresh.root!==project.root)throw new Error('coordinator project changed')
 }

 private checkTransfer(binding:CoordinatorBinding,epoch:number,signal?:AbortSignal){
  if(signal?.aborted)throw new Error('remote request aborted')
  if(this.closed)throw new Error('remote controller closed')
  const current=this.assertBinding(binding)
  if(current.cwd!==binding.cwd)throw new Error('coordinator project changed')
  if(this.b.remotePolicy.epoch()!==epoch)throw new Error('remote approval revoked')
 }

 private async revalidate(binding:CoordinatorBinding,project:Project,host:string,expected:PreparedHello,signal?:AbortSignal){
  this.recheck(binding,project,signal)
  const folder=expected.delivery_folder
  const hello=await this.hello(binding,host,project.id,folder?{delivery_folder:folder}:{})
  if(!hello.enabled)throw new Error('remote receiver disabled')
  if(!hello.workspace)throw new Error('incompatible remote peer')
  if(hello.receiver_id!==expected.receiver_id||hello.workspace!==expected.workspace)throw new Error('remote receiver changed')
  if(folder&&hello.delivery_root!==expected.delivery_root)throw new Error('remote delivery folder changed')
  this.recheck(binding,project,signal)
 }

 private async authorize(binding:CoordinatorBinding,project:Project,host:string,hello:PreparedHello,detail:string,denied:string,signal?:AbortSignal,progress?:Progress,onceOnly=false):Promise<number>{
  const policy=this.b.remotePolicy
  const epoch=policy.epoch()
  const granted=!onceOnly&&policy.granted(binding,project.root,host,hello.receiver_id)
  let decision:Decision|undefined
  if(!granted){
   progress?.('awaiting_approval',host)
   decision=await this.approve(binding,detail,host,project.root,onceOnly,signal)
   if(decision==='deny'||(onceOnly&&decision!=='once'))throw new Error(denied)
   if(signal?.aborted)throw new Error('remote request aborted')
   if(policy.epoch()!==epoch)throw new Error('remote approval revoked')
   await this.revalidate(binding,project,host,hello,signal)
   if(signal?.aborted)throw new Error('remote request aborted')
   if(policy.epoch()!==epoch)throw new Error('remote approval revoked')
  }
  if(decision==='session'||decision==='project')policy.grant(binding,project.root,host,hello.receiver_id,decision)
  this.recheck(binding,project,signal)
  return epoch
 }

 private async approve(binding:CoordinatorBinding,detail:string,host:string,projectRoot:string,onceOnly:boolean,signal?:AbortSignal):Promise<Decision>{
  if(signal?.aborted)throw new Error('remote request aborted')
  const decision=await this.wire.approve(binding,detail,host,projectRoot,onceOnly,signal)
  if(signal?.aborted)throw new Error('remote request aborted')
  if(decision==='deny'||decision==='once')return decision
  if(decision==='session'||decision==='project')return onceOnly?'deny':decision
  throw new Error('invalid remote approval')
 }

 private jobPayload(row:JobRow,op:string,args:unknown):Payload{
  if(!row.project||!row.receiver_id)throw new Error('remote job has no pinned target')
  return {owner:row.owner,op,args,project:row.project,receiver_id:row.receiver_id}
 }

 private statusArgs(job_id:string){
  const known=this.knownBytes.get(job_id)
  const args:Record<string,unknown>={job_id}
  if(known?.stdout!==undefined)args.known_stdout=String(known.stdout)
  if(known?.stderr!==undefined)args.known_stderr=String(known.stderr)
  return args
 }

 private async fetchJob(binding:CoordinatorBinding,row:JobRow,signal?:AbortSignal,deadline?:number,op:'status'|'cancel'='status'){
  const args=op==='cancel'?{job_id:row.job_id}:this.statusArgs(row.job_id)
  const response=await raceCall(this.wire.call(binding,row.host,this.jobPayload(row,op,args)),signal??this.closeAbort.signal,deadline)
  this.assertBinding(binding)
  const fresh=this.row(row.job_id)
  if(!fresh||fresh.owner!==binding.id)return undefined
  return this.applyRemoteJob(fresh,response)
 }

 private paceKey(binding:CoordinatorBinding){
  return `${binding.id}\n${binding.pane}\n${binding.connection}\n${binding.generation}\n${binding.windowKey}`
 }

 private forgetJob(job_id:string){
  this.knownBytes.delete(job_id)
  this.pollState.delete(job_id)
 }

 private schedulePoll(delay:number){
  if(this.closed)return
  const at=Date.now()+Math.max(50,delay)
  if(this.pollTimer!==undefined&&this.pollAt<=at)return
  clearTimeout(this.pollTimer)
  this.pollAt=at
  const timer=setTimeout(()=>{
   this.pollTimer=undefined
   this.pollAt=0
   this.poll()
  },Math.max(50,at-Date.now()))
  timer.unref()
  this.pollTimer=timer
 }

 private scheduleNext(){
  if(this.closed)return
  let rows:{job_id:string;state:string;owner:string;background:number}[]
  try{
   rows=this.b.store.db.query<{job_id:string;state:string;owner:string;background:number},[]>("SELECT job_id,state,owner,background FROM remote_jobs WHERE state IN ('running','unknown') AND project IS NOT NULL AND receiver_id IS NOT NULL AND ((background=1 AND wake_sent=0) OR background=0)").all()
  }catch{return}
  const now=Date.now()
  let next=Infinity
  for(const row of rows){
   if(this.inFlight.has(row.job_id)||this.observers.has(row.job_id))continue
   const binding=this.ownerBinding(row.owner)
   if(!binding)continue
   const key=this.paceKey(binding)
   const state=this.pollState.get(row.job_id)
   const at=state&&state.key===key?Math.max(now,state.nextAt):now+adaptivePollDelay(0)
   if(at<next)next=at
  }
  if(next===Infinity)return
  this.schedulePoll(Math.max(50,next-now))
 }

 private notePollFailure(job_id:string,key:string){
  const previous=this.pollState.get(job_id)
  const failures=previous&&previous.key===key?Math.min(previous.failures+1,16):1
  const attempts=previous&&previous.key===key?previous.attempts:0
  const delay=Math.min(pollBackoffMaxMs,pollBackoffMs*2**(failures-1))
  this.pollState.set(job_id,{key,attempts,failures,nextAt:Date.now()+delay})
 }

 private notePollSuccess(job_id:string,key:string,state:Job['state']){
  if(isTerminal(state)||state==='unknown'){
   this.pollState.delete(job_id)
   return
  }
  const previous=this.pollState.get(job_id)
  const reset=!previous||previous.key!==key||previous.failures>0
  const attempts=reset?0:previous.attempts+1
  this.pollState.set(job_id,{key,attempts,failures:0,nextAt:Date.now()+adaptivePollDelay(attempts)})
 }

 private poll(){
  if(this.closed||this.ticking)return
  this.ticking=true
  try{
   const rows=this.b.store.db.query<JobRow,[]>("SELECT * FROM remote_jobs WHERE state IN ('running','unknown') AND project IS NOT NULL AND receiver_id IS NOT NULL AND ((background=1 AND wake_sent=0) OR background=0) ORDER BY started_at").all()
   if(!rows.length)return
   const byOwner=new Map<string,JobRow[]>()
   for(const row of rows){
    const list=byOwner.get(row.owner)??[]
    list.push(row)
    byOwner.set(row.owner,list)
   }
   const now=Date.now()
   for(const [owner,list] of byOwner){
    if(this.closed)return
    const binding=this.ownerBinding(owner)
    if(!binding){
     for(const row of list){
      if(this.inFlight.has(row.job_id)||this.observers.has(row.job_id))continue
      if(row.state==='running')this.markUnknown(row.job_id)
      this.notePollFailure(row.job_id,'no-binding')
     }
     continue
    }
    const key=this.paceKey(binding)
    for(const row of list){
     if(this.closed)return
     if(this.inFlight.has(row.job_id)||this.observers.has(row.job_id))continue
     const state=this.pollState.get(row.job_id)
     if(state&&state.key===key&&state.nextAt>now)continue
     this.inFlight.add(row.job_id)
     void this.pollJob(owner,row,key)
    }
   }
  }catch{}finally{
   this.ticking=false
   this.scheduleNext()
  }
 }

 private async pollJob(owner:string,row:JobRow,key:string){
  try{
   if(this.closed)return
   const current=this.ownerBinding(owner)
   if(!current||this.paceKey(current)!==key)return
   const applied=await this.fetchJob(current,row)
   if(this.closed)return
   const after=this.ownerBinding(owner)
   if(!after||this.paceKey(after)!==key)return
   if(!applied)return
   if(applied.job.state==='unknown'){
    this.notePollFailure(row.job_id,key)
    this.markUnknown(row.job_id)
    if(applied.changed)this.emitTray(owner,after.pane)
    return
   }
   if(isTerminal(applied.job.state))this.pollState.delete(row.job_id)
   else this.notePollSuccess(row.job_id,key,applied.job.state)
   if(applied.changed)this.emitTray(owner,after.pane)
  }catch{
   if(this.closed)return
   const current=this.ownerBinding(owner)
   if(!current||this.paceKey(current)!==key)return
   this.notePollFailure(row.job_id,key)
   this.markUnknown(row.job_id)
   this.emitTray(owner)
  }finally{
   this.inFlight.delete(row.job_id)
   this.scheduleNext()
  }
 }

 private applyRemoteJob(row:JobRow,value:unknown):{job:Job;changed:boolean}{
  if(!isObject(value)||typeof value.state!=='string'||!validState[value.state])throw new Error('invalid remote job response')
  const next=value.state as Job['state']
  if(isTerminal(row.state))return {job:this.jobView(row),changed:false}
  const rawStdoutBytes=value.stdout_bytes,rawStderrBytes=value.stderr_bytes
  if(rawStdoutBytes!==undefined&&(typeof rawStdoutBytes!=='number'||!Number.isSafeInteger(rawStdoutBytes)||rawStdoutBytes<0))throw new Error('invalid remote job response')
  if(rawStderrBytes!==undefined&&(typeof rawStderrBytes!=='number'||!Number.isSafeInteger(rawStderrBytes)||rawStderrBytes<0))throw new Error('invalid remote job response')
  const stdoutBytes=rawStdoutBytes as number|undefined
  const stderrBytes=rawStderrBytes as number|undefined
  const endedAt=typeof value.endedAt==='number'&&Number.isFinite(value.endedAt)?value.endedAt:isTerminal(next)?(row.ended_at??Date.now()):null
  const exitCode=typeof value.exitCode==='number'&&Number.isSafeInteger(value.exitCode)?value.exitCode:row.exit_code
  const stdout=typeof value.stdout==='string'?value.stdout:row.stdout
  const stderr=typeof value.stderr==='string'?value.stderr:row.stderr
  const error=typeof value.error==='string'?value.error:row.error
  const changed=next!==row.state||endedAt!==row.ended_at||exitCode!==row.exit_code||stdout!==row.stdout||stderr!==row.stderr||error!==row.error
  if(changed)this.b.store.db.run('UPDATE remote_jobs SET state=?,ended_at=?,exit_code=?,stdout=?,stderr=?,error=?,updated_at=? WHERE job_id=?',
   [next,endedAt,exitCode,stdout,stderr,error,Date.now(),row.job_id])
  if(isTerminal(next)){
   this.knownBytes.delete(row.job_id)
   this.pollState.delete(row.job_id)
  }else if(stdoutBytes!==undefined||stderrBytes!==undefined){
   const known:KnownBytes={...(this.knownBytes.get(row.job_id)??{})}
   if(stdoutBytes!==undefined)known.stdout=stdoutBytes
   if(stderrBytes!==undefined)known.stderr=stderrBytes
   this.knownBytes.set(row.job_id,known)
  }
  const fresh=this.row(row.job_id)!
  if(!this.observers.has(row.job_id))this.wakeJob(fresh)
  return {job:this.jobView(fresh),changed}
 }

 private wakeJob(row:JobRow){
  if(!row.background||!isTerminal(row.state)||row.wake_sent)return
  const wake=this.b.store.db.transaction(()=>{
   const claimed=this.b.store.db.run('UPDATE remote_jobs SET wake_sent=1 WHERE job_id=? AND wake_sent=0',[row.job_id]).changes
   if(claimed!==1)return undefined
   return this.b.store.wake({coordinatorId:row.owner,windowKey:row.window_key,pane:row.pane,kind:'wake_coordinator',text:this.wakeText(this.jobView(row))})
  }).immediate()
  if(wake)this.b.routeWake(wake,'owner')
 }

 private wakeText(job:Job){
  const exit=job.exitCode===undefined?'none':String(job.exitCode)
  return `[Remote job ${job.job_id} ${job.state} on ${job.host}] exit ${exit}. Use remote_job status/output to read results.`
 }

 private markUnknown(job_id:string){
  try{
   this.b.store.db.run("UPDATE remote_jobs SET state='unknown',updated_at=? WHERE job_id=? AND state NOT IN ('done','failed','cancelled','timed_out')",[Date.now(),job_id])
  }catch{}
 }

 private emitTray(owner:string,extraPane?:string){
  if(this.closed)return
  const panes=new Set<string>()
  if(extraPane)panes.add(extraPane)
  try{
   for(const binding of this.b.coordinators.bindingsFor(owner))panes.add(binding.pane)
   for(const row of this.b.store.db.query<{pane:string},[string]>('SELECT DISTINCT pane FROM remote_jobs WHERE owner=?').all(owner))panes.add(row.pane)
  }catch{}
  for(const pane of panes){
   try{this.b.emitTray(pane)}catch{}
  }
 }

 private row(job_id:string):JobRow|undefined{
  return this.b.store.db.query<JobRow,[string]>('SELECT * FROM remote_jobs WHERE job_id=?').get(job_id)??undefined
 }

 private ownedRow(owner:string,job_id:string):JobRow{
  const row=this.row(job_id)
  if(!row||row.owner!==owner)throw new Error('remote job not found or foreign')
  return row
 }

 private getJob(job_id:string):Job|undefined{
  const row=this.row(job_id)
  return row?this.jobView(row):undefined
 }

 private argv(row:JobRow):string[]{
  try{
   const value=JSON.parse(row.argv)
   return Array.isArray(value)?value.map(item=>String(item)):[]
  }catch{return []}
 }

 private jobView(row:JobRow):Job{
  const job:Job={job_id:row.job_id,host:row.host,argv:this.argv(row),cwd:row.cwd,state:row.state,startedAt:row.started_at}
  if(row.timeout_ms!==null)job.timeout_ms=row.timeout_ms
  if(row.ended_at!==null)job.endedAt=row.ended_at
  if(row.exit_code!==null)job.exitCode=row.exit_code
  if(row.stdout!==null)job.stdout=row.stdout
  if(row.stderr!==null)job.stderr=row.stderr
  if(row.error!==null)job.error=row.error
  return job
 }

 private backgroundJob(row:JobRow):BackgroundJob{
  const command=this.argv(row).join(' ')
  const status:Record<Job['state'],BackgroundJob['status']>={running:'running',done:'done',failed:'failed',cancelled:'stopped',timed_out:'failed',unknown:'paused'}
  const output=[row.stdout,row.stderr,row.error].filter((item):item is string=>!!item).join('\n')
  return {
   id:row.job_id,
   sessionId:row.owner,
   kind:'remote',
   label:`${row.host}: ${command}`.slice(0,160),
   command,
   cwd:row.cwd,
   startedAt:row.started_at,
   ...(row.ended_at!==null?{endedAt:row.ended_at}:{}),
   ...(row.exit_code!==null?{exitCode:row.exit_code}:{}),
   status:status[row.state],
   output:tailText(output,1000),
   cancellable:row.state==='running',
  }
 }

 private ownerBinding(owner:string):CoordinatorBinding|undefined{
  try{
   const binding=this.b.coordinators.byId(owner)
   if(!binding||binding.readOnly||!binding.connection)return undefined
   return binding
  }catch{return undefined}
 }

 private assertBinding(binding:CoordinatorBinding):CoordinatorBinding{
  if(!binding||typeof binding.id!=='string'||!binding.id||typeof binding.pane!=='string'||!binding.pane||typeof binding.windowKey!=='string'||typeof binding.connection!=='string'||!binding.connection||!Number.isSafeInteger(binding.generation))throw new Error('invalid coordinator binding')
  const current=this.b.coordinators.assertOwner({pane:binding.pane,connection:binding.connection,generation:binding.generation})
  if(current.id!==binding.id||current.pane!==binding.pane||current.windowKey!==binding.windowKey||current.generation!==binding.generation||current.connection!==binding.connection||current.readOnly)throw new Error('stale coordinator attachment')
  return current
 }

 private link(signal?:AbortSignal){
  const controller=new AbortController()
  const abort=()=>controller.abort()
  if(signal){
   if(signal.aborted)controller.abort()
   else signal.addEventListener('abort',abort,{once:true})
  }
  if(this.closeAbort.signal.aborted)controller.abort()
  else this.closeAbort.signal.addEventListener('abort',abort,{once:true})
  return {signal:controller.signal,dispose:()=>{
   signal?.removeEventListener('abort',abort)
   this.closeAbort.signal.removeEventListener('abort',abort)
  }}
 }
}
