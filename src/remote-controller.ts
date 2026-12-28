import {randomBytes} from 'node:crypto'
import type {Broker} from './broker'
import type {BackgroundJob} from './background-jobs'
import {allowed,config,peerFor,type Job,type Peer,type Payload} from './remote-policy'
import {transferRemote} from './remote-transfer'
import type {RemoteWire} from './remote-wire'
import type {CoordinatorBinding} from './types'

type JobRow={
 job_id:string
 owner:string
 host:string
 argv:string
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
 updated_at:number
}

type TransferEntry={id:string;owner:string;host:string;path:string;bytes:number;total:number;startedAt:number}
type Args=Record<string,unknown>
type HelloArgs={details?:boolean;toolchains?:string[]}
type HelloResult={version:1;mode:'ask'|'trusted';info?:unknown}
type PollBackoff={key:string;attempts:number;nextAt:number}

const jobIdPattern=/^rj_[0-9a-f]{32}$/
const validState:Record<string,boolean>={running:true,done:true,failed:true,cancelled:true,timed_out:true,unknown:true}
const terminalState:Record<string,boolean>={running:false,done:true,failed:true,cancelled:true,timed_out:true,unknown:false}
const validStrategy:Record<string,boolean>={file:true,existing:true,revision:true,snapshot:true}
const pollMs=250
const foregroundPollMs=120
const listHelloTimeoutMs=10_000

const isObject=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value)
const isTerminal=(state:Job['state'])=>terminalState[state]===true
const isRemoteError=(error:unknown)=>!!error&&typeof error==='object'&&'remote' in error&&error.remote===true
const remoteRejection=/^(invalid request|invalid command|unsupported operation|operation not allowed|approval required|command not allowed|unsafe path|path not allowed|no allowed roots|unauthorized|remote disabled|remote receiver closed|unknown peer|unknown job|job id was already used for a different request)$/i
const sameBinding=(left:CoordinatorBinding,right:CoordinatorBinding)=>left.id===right.id&&left.pane===right.pane&&left.windowKey===right.windowKey&&left.connection===right.connection&&left.generation===right.generation

function noExtra(value:Record<string,unknown>,keys:readonly string[]){
 for(const key of Object.keys(value))if(!keys.includes(key))throw new Error(`unexpected field: ${key}`)
}

function stringArg(value:unknown,name:string,max=4096):string{
 if(typeof value!=='string'||!value||value.length>max||value.includes('\0'))throw new Error(`invalid ${name}`)
 return value
}

function argvArg(value:unknown):string[]{
 if(!Array.isArray(value)||value.length===0||value.length>4096)throw new Error('invalid argv')
 let total=0
 const argv=value.map(arg=>{
  if(typeof arg!=='string'||arg.length>32768||arg.includes('\0'))throw new Error('invalid argv')
  total+=arg.length
  if(total>262144)throw new Error('invalid argv')
  return arg
 })
 if(!argv[0])throw new Error('invalid argv')
 return argv
}

function timeoutArg(value:unknown):number|undefined{
 if(value===undefined)return undefined
 if(typeof value!=='number'||!Number.isSafeInteger(value)||value<=0||value>2_147_483_647)throw new Error('invalid timeout_ms')
 return value
}

function requestIdArg(value:unknown):string|undefined{
 if(value===undefined)return undefined
 if(typeof value!=='string'||!value||value.length>256||/[\x00-\x1f\x7f]/.test(value))throw new Error('invalid client_request_id')
 return value
}

function jobIdArg(value:unknown):string{
 if(typeof value!=='string'||!jobIdPattern.test(value))throw new Error('invalid job_id')
 return value
}

function toolchainsArg(value:unknown):string[]|undefined{
 if(value===undefined)return undefined
 if(!Array.isArray(value)||value.length>32)throw new Error('invalid toolchains')
 const seen=new Set<string>()
 const names:string[]=[]
 for(const item of value){
  if(typeof item!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(item))throw new Error('invalid toolchains')
  if(!seen.has(item)){seen.add(item);names.push(item)}
 }
 return names
}

function hostArg(dir:string,value:unknown):{host:string;peer:Peer}{
 const host=stringArg(value,'host',256)
 if(host.trim()!==host||host==='local')throw new Error('invalid host')
 return {host,peer:peerFor(dir,host)}
}

function endpointArg(value:unknown,name:string):{host:string;path:string}{
 if(!isObject(value))throw new Error(`invalid ${name}`)
 noExtra(value,['host','path'])
 const host=stringArg(value.host,`${name}.host`,256)
 if(host.trim()!==host)throw new Error(`invalid ${name}.host`)
 return {host,path:stringArg(value.path,`${name}.path`,4096)}
}

function transferArgs(args:Args){
 noExtra(args,['source','destination','strategy','revision','untracked','overwrite'])
 const source=endpointArg(args.source,'source'),destination=endpointArg(args.destination,'destination')
 const sourceLocal=source.host==='local',destinationLocal=destination.host==='local'
 if(sourceLocal===destinationLocal)throw new Error('exactly one endpoint must be local')
 let strategy:string|undefined
 if(args.strategy!==undefined){
  if(typeof args.strategy!=='string'||!validStrategy[args.strategy])throw new Error('invalid strategy')
  strategy=args.strategy
 }
 let revision:string|undefined
 if(args.revision!==undefined){
  revision=stringArg(args.revision,'revision',256)
  if(/[\x00-\x1f\x7f]/.test(revision))throw new Error('invalid revision')
 }
 let untracked:string[]|undefined
 if(args.untracked!==undefined){
  if(!Array.isArray(args.untracked)||args.untracked.length>1000)throw new Error('invalid untracked')
  untracked=args.untracked.map(item=>{
   if(typeof item!=='string'||!item||item.length>4096||item.includes('\0'))throw new Error('invalid untracked')
   return item
  })
 }
 let overwrite:boolean|undefined
 if(args.overwrite!==undefined){
  if(typeof args.overwrite!=='boolean')throw new Error('invalid overwrite')
  overwrite=args.overwrite
 }
 const clean:Args={source,destination}
 if(strategy!==undefined)clean.strategy=strategy
 if(revision!==undefined)clean.revision=revision
 if(untracked!==undefined)clean.untracked=untracked
 if(overwrite!==undefined)clean.overwrite=overwrite
 if(strategy&&strategy!=='file'&&!sourceLocal)throw new Error('source must be local')
 const remoteHost=sourceLocal?destination.host:source.host
 return {
  clean,
  source,
  destination,
  strategy:strategy??'file',
  revision,
  untracked,
  overwrite:overwrite===true,
  remoteHost,
  direction:sourceLocal?'upload':'download',
  remotePath:sourceLocal?destination.path:source.path,
 }
}

function tailText(value:string,limit:number):string{
 if(value.length<=limit)return value
 return value.slice(value.length-limit).replace(/^[\uDC00-\uDFFF]/,'')
}

function preDispatch(error:unknown):boolean{
 const message=error instanceof Error?error.message:String(error)
 return /invalid coordinator binding|coordinator window is not connected|invalid remote host|invalid remote payload|owner mismatch|remote disabled|unknown peer|invalid payload|not connected/i.test(message)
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
 if(signal.aborted){reject(new Error('aborted'));return result}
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
 signal.addEventListener('abort',onAbort,{once:true})
 if(deadline!==undefined){
  const remaining=deadline-Date.now()
  if(remaining<=0){finish(()=>reject(new Error('remote request timed out')));return result}
  timer=setTimeout(()=>finish(()=>reject(new Error('remote request timed out'))),remaining)
 }
 promise.then(value=>finish(()=>resolve(value)),error=>finish(()=>reject(error)))
 return result
}

export class RemoteController{
 private readonly dir:string
 private readonly closeAbort=new AbortController()
 private readonly inFlight=new Set<string>()
 private readonly pollBackoff=new Map<string,PollBackoff>()
 private readonly transfers=new Map<string,TransferEntry>()
 private pollTimer:ReturnType<typeof setTimeout>|undefined
 private pollAt=0
 private closed=false
 private ticking=false

 constructor(private readonly b:Broker,private readonly wire:RemoteWire){
  this.dir=b.opts.dataDir
  b.store.db.exec(`CREATE TABLE IF NOT EXISTS remote_jobs(
   job_id TEXT PRIMARY KEY,
   owner TEXT NOT NULL,
   host TEXT NOT NULL,
   argv TEXT NOT NULL,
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
   updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS remote_jobs_request ON remote_jobs(owner,client_request_id) WHERE client_request_id IS NOT NULL;`)
  this.scheduleNext()
 }

 async tool(binding:CoordinatorBinding,name:string,args:unknown,signal?:AbortSignal):Promise<unknown>{
  this.assertBinding(binding)
  if(this.closed)throw new Error('remote controller closed')
  if(!isObject(args))throw new Error('invalid remote arguments')
  if(name==='list_hosts')return this.listHosts(binding,args,signal)
  if(name==='remote_exec')return this.exec(binding,args,signal)
  if(name==='remote_job')return this.job(binding,args,signal)
  if(name==='remote_transfer')return this.transfer(binding,args,signal)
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
  this.pollBackoff.clear()
  this.transfers.clear()
 }

 private async listHosts(binding:CoordinatorBinding,args:Args,signal?:AbortSignal){
  noExtra(args,['details','toolchains'])
  if(args.details!==undefined&&typeof args.details!=='boolean')throw new Error('invalid details')
  const details=args.details===true
  const toolchains=toolchainsArg(args.toolchains)
  const listed=await this.wire.list(binding)
  const peers=new Map<string,Peer>(config(this.dir).peers.map(peer=>[peer.name,peer] as const))
  const wantsInfo=details||(toolchains!==undefined&&toolchains.length>0)
  if(wantsInfo){
   for(const host of listed){
    if(host.kind!=='remote'||host.state!=='connected')continue
    const peer=peers.get(host.name)
    if(peer)allowed(peer,'info',false)
   }
  }
  const linked=this.link(signal)
  try{
   const hosts=await Promise.all(listed.map(async host=>{
    if(host.kind!=='remote'||host.state!=='connected')return host
    if(!peers.has(host.name))return {...host,compatible:false,error:'peer not configured'}
    const helloArgs:HelloArgs={}
    if(details)helloArgs.details=true
    if(toolchains!==undefined)helloArgs.toolchains=toolchains
    try{
     const hello=await raceCall(this.hello(binding,host.name,helloArgs),linked.signal,Date.now()+listHelloTimeoutMs)
     return {...host,compatible:true,...(hello.info!==undefined?{info:hello.info}:{})}
    }catch{
     if(linked.signal.aborted)throw new Error('remote request aborted')
     return {...host,compatible:false,error:'remote peer unavailable or incompatible'}
    }
   }))
   this.assertBinding(binding)
   return {hosts}
  }finally{linked.dispose()}
 }

 private async exec(binding:CoordinatorBinding,args:Args,signal?:AbortSignal){
  noExtra(args,['host','argv','cwd','timeout_ms','background','client_request_id'])
  const {host,peer}=hostArg(this.dir,args.host)
  const argv=argvArg(args.argv)
  const cwd=stringArg(args.cwd,'cwd')
  const timeout_ms=timeoutArg(args.timeout_ms)
  if(args.background!==undefined&&typeof args.background!=='boolean')throw new Error('invalid background')
  const background=args.background===true
  const client_request_id=requestIdArg(args.client_request_id)
  if(signal?.aborted)throw new Error('remote request aborted')
  if(client_request_id){
   const existing=this.b.store.db.query<JobRow,[string,string]>('SELECT * FROM remote_jobs WHERE owner=? AND client_request_id=?').get(binding.id,client_request_id)
   if(existing){
    if(existing.host!==host||existing.argv!==JSON.stringify(argv)||existing.cwd!==cwd||(existing.timeout_ms??undefined)!==timeout_ms||!!existing.background!==background)throw new Error('client_request_id conflict')
    return this.replay(binding,existing,signal)
   }
  }
  if(!peer.operations.includes('exec'))throw new Error('operation not allowed')
  if(peer.mode==='trusted')allowed(peer,'exec',false,argv)
  const remote=await this.hello(binding,host,{})
  if(signal?.aborted)throw new Error('remote request aborted')
  this.assertBinding(binding)
  if(this.closed)throw new Error('remote controller closed')
  let approved=false
  if(peer.mode==='ask'||remote.mode==='ask'){
   const detail=`Run on ${host}: argv=${JSON.stringify(argv)} cwd=${cwd} timeout_ms=${timeout_ms!==undefined?timeout_ms:'none'}`
   approved=await this.wire.approve(binding,detail)
   if(signal?.aborted)throw new Error('remote request aborted')
   if(approved!==true)throw new Error('remote execution approval denied')
  }
  if(signal?.aborted)throw new Error('remote request aborted')
  allowed(peer,'exec',approved,argv)
  this.assertBinding(binding)
  if(this.closed)throw new Error('remote controller closed')
  const job_id=`rj_${randomBytes(16).toString('hex')}`
  const startedAt=Date.now()
  try{
   this.b.store.db.run(`INSERT INTO remote_jobs(job_id,owner,host,argv,cwd,timeout_ms,background,state,started_at,wake_sent,client_request_id,pane,window_key,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [job_id,binding.id,host,JSON.stringify(argv),cwd,timeout_ms??null,background?1:0,'running',startedAt,0,client_request_id??null,binding.pane,binding.windowKey,startedAt])
  }catch(error){
   if(client_request_id){
    const existing=this.b.store.db.query<JobRow,[string,string]>('SELECT * FROM remote_jobs WHERE owner=? AND client_request_id=?').get(binding.id,client_request_id)
    if(existing){
     if(existing.host!==host||existing.argv!==JSON.stringify(argv)||existing.cwd!==cwd||(existing.timeout_ms??undefined)!==timeout_ms||!!existing.background!==background)throw new Error('client_request_id conflict')
     return this.replay(binding,existing,signal)
    }
   }
   throw error
  }
  this.inFlight.add(job_id)
  this.emitTray(binding.id,binding.pane)
  const linked=this.link(signal)
  const deadline=timeout_ms!==undefined?Date.now()+timeout_ms+5000:undefined
  try{
   let response:unknown
   try{
    const payload:Payload={owner:binding.id,op:'exec',args:{job_id,argv,cwd,...(timeout_ms!==undefined?{timeout_ms}:{})},approved}
    response=await raceCall(this.wire.call(binding,host,payload),linked.signal,deadline)
   }catch(error){
    if(this.closed)return this.getJob(job_id)!
    if(isRemoteError(error)){
     if(error instanceof Error&&remoteRejection.test(error.message)){
      this.b.store.db.run('DELETE FROM remote_jobs WHERE job_id=?',[job_id])
      this.emitTray(binding.id,binding.pane)
      throw error
     }
     this.markUnknown(job_id)
     this.emitTray(binding.id,binding.pane)
     return this.getJob(job_id)!
    }
    if(preDispatch(error)){
     this.b.store.db.run('DELETE FROM remote_jobs WHERE job_id=?',[job_id])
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

 private async replay(binding:CoordinatorBinding,row:JobRow,signal?:AbortSignal){
  if(row.background||isTerminal(row.state))return this.jobView(row)
  const linked=this.link(signal)
  const had=this.inFlight.has(row.job_id)
  if(!had)this.inFlight.add(row.job_id)
  try{
   if(row.state==='unknown'){
    if(linked.signal.aborted)return this.getJob(row.job_id)!
    const current=this.ownerBinding(binding.id)
    if(!current||!sameBinding(current,binding))return this.getJob(row.job_id)!
    try{
     const payload:Payload={owner:binding.id,op:'status',args:{job_id:row.job_id},approved:false}
     const response=await raceCall(this.wire.call(current,row.host,payload),linked.signal)
     const fresh=this.row(row.job_id)
     if(!fresh)return this.getJob(row.job_id)!
     const applied=this.applyRemoteJob(fresh,response)
     if(applied.changed)this.emitTray(binding.id,current.pane)
     if(applied.job.state!=='running')return applied.job
    }catch(error){
     if(error instanceof Error&&/stale coordinator attachment/.test(error.message))throw error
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

 private async waitForeground(binding:CoordinatorBinding,job_id:string,signal:AbortSignal,deadline?:number):Promise<Job>{
  const owner=binding.id
  let job=this.getJob(job_id)!
  while(!isTerminal(job.state)&&job.state!=='unknown'){
   if(this.closed||signal.aborted)break
   if(deadline!==undefined&&Date.now()>=deadline)break
   const current=this.ownerBinding(owner)
   if(!current){this.markUnknown(job_id);job=this.getJob(job_id)!;break}
   if(!sameBinding(current,binding))throw new Error('stale coordinator attachment')
   try{await sleep(foregroundPollMs,signal)}catch{break}
   if(this.closed||signal.aborted)break
   if(deadline!==undefined&&Date.now()>=deadline)break
   const active=this.ownerBinding(owner)
   if(!active){this.markUnknown(job_id);job=this.getJob(job_id)!;break}
   if(!sameBinding(active,binding))throw new Error('stale coordinator attachment')
   try{
    const payload:Payload={owner,op:'status',args:{job_id},approved:false}
    const response=await raceCall(this.wire.call(active,job.host,payload),signal,deadline)
    const fresh=this.row(job_id)
    if(!fresh)break
    const applied=this.applyRemoteJob(fresh,response)
    job=applied.job
    if(applied.changed)this.emitTray(owner,active.pane)
   }catch(error){
    if(error instanceof Error&&/stale coordinator attachment/.test(error.message))throw error
    if(isRemoteError(error)&&!(error instanceof Error&&/unknown job/i.test(error.message)))throw error
    this.markUnknown(job_id)
    job=this.getJob(job_id)!
    this.emitTray(owner)
    break
   }
  }
  if(job.state==='running'){
   this.markUnknown(job_id)
   job=this.getJob(job_id)!
   this.emitTray(owner)
  }
  return job
 }

 private async job(binding:CoordinatorBinding,args:Args,signal?:AbortSignal){
  noExtra(args,['action','job_id','offset','stream'])
  const action=args.action
  if(action!=='list'&&action!=='status'&&action!=='output'&&action!=='cancel')throw new Error('invalid remote_job action')
  if(action==='list'){
   if(args.job_id!==undefined||args.offset!==undefined||args.stream!==undefined)throw new Error('invalid remote_job args')
   const rows=this.b.store.db.query<JobRow,[string]>('SELECT * FROM remote_jobs WHERE owner=? ORDER BY started_at,rowid').all(binding.id)
   return {jobs:rows.map(row=>this.jobView(row))}
  }
  const job_id=jobIdArg(args.job_id)
  if(args.stream!==undefined&&args.stream!=='stdout'&&args.stream!=='stderr')throw new Error('invalid stream')
  if(args.offset!==undefined&&(typeof args.offset!=='number'||!Number.isSafeInteger(args.offset)||args.offset<0))throw new Error('invalid offset')
  if(action!=='output'&&(args.stream!==undefined||args.offset!==undefined))throw new Error('invalid remote_job args')
  const row=this.ownedRow(binding.id,job_id)
  const {host,peer}=hostArg(this.dir,row.host)
  if(action==='status'){
   if(isTerminal(row.state))return this.jobView(row)
   allowed(peer,'status',false)
   const linked=this.link(signal)
   try{
    let response:unknown
    try{
     const payload:Payload={owner:binding.id,op:'status',args:{job_id},approved:false}
     response=await raceCall(this.wire.call(binding,host,payload),linked.signal)
    }catch(error){
     if(isRemoteError(error)&&!(error instanceof Error&&/unknown job/i.test(error.message)))throw error
     this.markUnknown(job_id)
     this.emitTray(binding.id)
     return this.getJob(job_id)!
    }
    const fresh=this.row(job_id)!
    const applied=this.applyRemoteJob(fresh,response)
    if(applied.changed)this.emitTray(binding.id)
    return applied.job
   }finally{linked.dispose()}
  }
  if(action==='output'){
   allowed(peer,'output',false)
   const stream=args.stream==='stderr'?'stderr':'stdout'
   const offset=typeof args.offset==='number'?args.offset:0
   const linked=this.link(signal)
   try{
    const payload:Payload={owner:binding.id,op:'output',args:{job_id,stream,offset},approved:false}
    const response=await raceCall(this.wire.call(binding,host,payload),linked.signal)
    if(!isObject(response))throw new Error('invalid remote output response')
    const {text,has_more,next_offset,truncated,dropped_bytes}=response
    if(typeof text!=='string'||typeof has_more!=='boolean'||typeof next_offset!=='number'||!Number.isSafeInteger(next_offset)||next_offset<0)throw new Error('invalid remote output response')
    const dropped=typeof dropped_bytes==='number'&&Number.isSafeInteger(dropped_bytes)&&dropped_bytes>=0?dropped_bytes:0
    return {job_id,host,stream,offset,next_offset,has_more,text,truncated:truncated===true,dropped_bytes:dropped}
   }finally{linked.dispose()}
  }
  if(isTerminal(row.state))return this.jobView(row)
  if(signal?.aborted)throw new Error('remote request aborted')
  if(!peer.operations.includes('cancel'))throw new Error('operation not allowed')
  if(peer.mode==='trusted')allowed(peer,'cancel',false)
  const remote=await this.hello(binding,host,{})
  this.assertBinding(binding)
  if(this.closed)throw new Error('remote controller closed')
  let approved=false
  if(peer.mode==='ask'||remote.mode==='ask'){
   const detail=`Cancel job ${job_id} on ${host}: argv=${JSON.stringify(this.argv(row))} cwd=${row.cwd}`
   approved=await this.wire.approve(binding,detail)
   if(signal?.aborted)throw new Error('remote request aborted')
   if(approved!==true)throw new Error('remote cancel approval denied')
  }
  if(signal?.aborted)throw new Error('remote request aborted')
  allowed(peer,'cancel',approved)
  this.assertBinding(binding)
  if(this.closed)throw new Error('remote controller closed')
  if(signal?.aborted)throw new Error('remote request aborted')
  const linked=this.link(signal)
  try{
   let response:unknown
   try{
    const payload:Payload={owner:binding.id,op:'cancel',args:{job_id},approved}
    response=await raceCall(this.wire.call(binding,host,payload),linked.signal)
   }catch(error){
    if(isRemoteError(error)&&!(error instanceof Error&&/unknown job/i.test(error.message)))throw error
    this.markUnknown(job_id)
    this.emitTray(binding.id)
    return this.getJob(job_id)!
   }
   const fresh=this.row(job_id)!
   const applied=this.applyRemoteJob(fresh,response)
   if(applied.changed)this.emitTray(binding.id)
   return applied.job
  }finally{linked.dispose()}
 }

 private async transfer(binding:CoordinatorBinding,args:Args,signal?:AbortSignal){
  const {clean,source,destination,strategy,revision,untracked,overwrite,remoteHost,direction,remotePath}=transferArgs(args)
  const {peer}=hostArg(this.dir,remoteHost)
  if(signal?.aborted)throw new Error('remote request aborted')
  if(!peer.operations.includes(direction))throw new Error('operation not allowed')
  if(peer.mode==='trusted')allowed(peer,direction,false)
  const remote=await this.hello(binding,remoteHost,{})
  this.assertBinding(binding)
  if(this.closed)throw new Error('remote controller closed')
  let approved=false
  if(peer.mode==='ask'||remote.mode==='ask'){
   const parts=[
    `source=${source.host}:${source.path}`,
    `destination=${destination.host}:${destination.path}`,
    `direction=${direction}`,
    `strategy=${strategy}`,
    ...(revision!==undefined?[`revision=${revision}`]:[]),
    `untracked=${JSON.stringify(untracked??[])}`,
    `overwrite=${overwrite}`,
   ]
   approved=await this.wire.approve(binding,`Transfer on ${remoteHost}: ${parts.join(' ')}`)
   if(signal?.aborted)throw new Error('remote request aborted')
   if(approved!==true)throw new Error('remote transfer approval denied')
  }
  if(signal?.aborted)throw new Error('remote request aborted')
  allowed(peer,direction,approved)
  this.assertBinding(binding)
  if(this.closed)throw new Error('remote controller closed')
  if(signal?.aborted)throw new Error('remote request aborted')
  const linked=this.link(signal)
  const startedAt=Date.now()
  const id=`rt_${randomBytes(16).toString('hex')}`
  const entry:TransferEntry={id,owner:binding.id,host:remoteHost,path:remotePath,bytes:0,total:0,startedAt}
  this.transfers.set(id,entry)
  this.emitTray(binding.id,binding.pane)
  let lastEmit=0
  try{
   return await transferRemote(peer,binding.id,clean,approved,(op,opArgs)=>{
    this.assertBinding(binding)
    const payload:Payload={owner:binding.id,op,args:opArgs,approved}
    return this.wire.call(binding,remoteHost,payload)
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

 private async hello(binding:CoordinatorBinding,host:string,args:HelloArgs):Promise<HelloResult>{
  this.assertBinding(binding)
  const payload:Payload={owner:binding.id,op:'hello',args,approved:false}
  const response=await this.wire.call(binding,host,payload)
  if(!isObject(response)||response.version!==1)throw new Error('incompatible remote peer')
  const mode=response.mode
  if(mode!=='ask'&&mode!=='trusted')throw new Error('incompatible remote peer')
  return {version:1,mode,...(response.info!==undefined?{info:response.info}:{})}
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
   rows=this.b.store.db.query<{job_id:string;state:string;owner:string;background:number},[]>("SELECT job_id,state,owner,background FROM remote_jobs WHERE state IN ('running','unknown') AND ((background=1 AND wake_sent=0) OR background=0)").all()
  }catch{return}
  const now=Date.now()
  let next=Infinity
  for(const row of rows){
   if(this.inFlight.has(row.job_id))continue
   const binding=this.ownerBinding(row.owner)
   if(!binding)continue
   const key=`${binding.connection}\n${binding.generation}\n${binding.windowKey}`
   let at=now+pollMs
   if(row.state==='unknown'){
    const back=this.pollBackoff.get(row.job_id)
    if(back&&back.key===key)at=back.nextAt
   }
   if(at<next)next=at
  }
  if(next===Infinity)return
  this.schedulePoll(Math.max(50,next-now))
 }

 private notePollFailure(job_id:string,key:string){
  const previous=this.pollBackoff.get(job_id)
  const attempts=previous&&previous.key===key?Math.min(previous.attempts+1,16):1
  const delay=Math.min(30_000,500*2**(attempts-1))
  this.pollBackoff.set(job_id,{key,attempts,nextAt:Date.now()+delay})
 }

 private poll(){
  if(this.closed||this.ticking)return
  this.ticking=true
  try{
   const rows=this.b.store.db.query<JobRow,[]>("SELECT * FROM remote_jobs WHERE state IN ('running','unknown') AND ((background=1 AND wake_sent=0) OR background=0) ORDER BY started_at").all()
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
      if(this.inFlight.has(row.job_id))continue
      if(row.state==='running')this.markUnknown(row.job_id)
      this.notePollFailure(row.job_id,'no-binding')
     }
     continue
    }
    const key=`${binding.connection}\n${binding.generation}\n${binding.windowKey}`
    for(const row of list){
     if(this.closed)return
     if(this.inFlight.has(row.job_id))continue
     if(row.state==='unknown'){
      const back=this.pollBackoff.get(row.job_id)
      if(back&&back.key===key&&back.nextAt>now)continue
     }
     try{
      const peer=peerFor(this.dir,row.host)
      allowed(peer,'status',false)
     }catch{
      this.notePollFailure(row.job_id,key)
      this.markUnknown(row.job_id)
      this.emitTray(owner)
      continue
     }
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
   if(!current)return
   if(`${current.connection}\n${current.generation}\n${current.windowKey}`!==key)return
   const payload:Payload={owner,op:'status',args:{job_id:row.job_id},approved:false}
   const response=await this.wire.call(current,row.host,payload)
   if(this.closed)return
   const after=this.ownerBinding(owner)
   if(!after||`${after.connection}\n${after.generation}\n${after.windowKey}`!==key)return
   if(isObject(response)&&response.state==='unknown'){
    this.notePollFailure(row.job_id,key)
    this.markUnknown(row.job_id)
    return
   }
   this.pollBackoff.delete(row.job_id)
   const fresh=this.row(row.job_id)
   if(!fresh)return
   const applied=this.applyRemoteJob(fresh,response)
   if(applied.changed)this.emitTray(owner,after.pane)
  }catch{
   if(this.closed)return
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
  if(isTerminal(row.state)&&!isTerminal(next))return {job:this.jobView(row),changed:false}
  const endedAt=typeof value.endedAt==='number'&&Number.isFinite(value.endedAt)?value.endedAt:isTerminal(next)?(row.ended_at??Date.now()):null
  const exitCode=typeof value.exitCode==='number'&&Number.isSafeInteger(value.exitCode)?value.exitCode:row.exit_code
  const stdout=typeof value.stdout==='string'?value.stdout:row.stdout
  const stderr=typeof value.stderr==='string'?value.stderr:row.stderr
  const error=typeof value.error==='string'?value.error:row.error
  const changed=next!==row.state||endedAt!==row.ended_at||exitCode!==row.exit_code||stdout!==row.stdout||stderr!==row.stderr||error!==row.error
  if(changed)this.b.store.db.run('UPDATE remote_jobs SET state=?,ended_at=?,exit_code=?,stdout=?,stderr=?,error=?,updated_at=? WHERE job_id=?',
   [next,endedAt,exitCode,stdout,stderr,error,Date.now(),row.job_id])
  const fresh=this.row(row.job_id)!
  if(fresh.background&&isTerminal(fresh.state)&&!fresh.wake_sent)this.wakeJob(fresh)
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

 private assertBinding(binding:CoordinatorBinding){
  if(!binding||typeof binding.id!=='string'||!binding.id||typeof binding.pane!=='string'||!binding.pane||typeof binding.windowKey!=='string'||typeof binding.connection!=='string'||!binding.connection||!Number.isSafeInteger(binding.generation))throw new Error('invalid coordinator binding')
  const current=this.b.coordinators.assertOwner({pane:binding.pane,connection:binding.connection,generation:binding.generation})
  if(current.id!==binding.id||current.pane!==binding.pane||current.windowKey!==binding.windowKey||current.generation!==binding.generation||current.connection!==binding.connection||current.readOnly)throw new Error('stale coordinator attachment')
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
