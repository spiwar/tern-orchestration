import type {Database} from 'bun:sqlite'
import {createHash} from 'node:crypto'
import {mkdir,open,type FileHandle} from 'node:fs/promises'
import {isAbsolute,join} from 'node:path'
import {SupervisedProcess,type TerminationVerdict} from './supervised-process'
import {envArg,envDigest,reservedEnvironmentKey,type Job} from './remote-policy'

export const retainedOutputBytes=64*1024
export const outputPageBytes=16*1024

const jobIdPattern=/^rj_[0-9a-f]{32}$/
const flushMs=250
const drainMs=200
const maxTimerMs=2_147_483_647
const decoder=new TextDecoder()

type Stream='stdout'|'stderr'
type Reason='cancelled'|'timed_out'
type Row={
 owner:string
 job_id:string
 host:string
 argv:string
 cwd:string
 timeout_ms:number|null
 env_digest:string|null
 state:Job['state']
 started_at:number
 ended_at:number|null
 exit_code:number|null
 error:string|null
 stdout:string
 stderr:string
 stdout_dropped:number
 stderr_dropped:number
 log_format:number
}
type ActiveJob={
 owner:string
 id:string
 host:string
 argv:string[]
 cwd:string
 timeoutMs?:number
 startedAt:number
 proc:SupervisedProcess
 stdout:OutputTail
 stderr:OutputTail
 stdoutLog:LogWriter
 stderrLog:LogWriter
 stdoutReader:ReadableStreamDefaultReader<Uint8Array>
 stdoutDone:Promise<void>
 timeout?:Timer
 flushTimer?:Timer
 dirty:boolean
 terminalReason?:Reason
 failure?:string
 logError?:Error
 captureTruncated?:boolean
 termination?:Promise<TerminationVerdict>
 settled:boolean
 finishing?:Promise<void>
 done:Promise<void>
 resolveDone:()=>void
}
type ParsedExec={job_id:string;argv:string[];cwd:string;timeout_ms?:number;env?:Record<string,string>}
type ParsedStatus={job_id:string;known_stdout?:number;known_stderr?:number}
type ActiveStatus=Job&{stdout_bytes:number;stderr_bytes:number}

function trailingIncomplete(buffer:Uint8Array){
 let index=buffer.length-1
 if(index<0)return -1
 let continuation=0
 while(index>=0&&continuation<3&&(buffer[index]&0xC0)===0x80){index--;continuation++}
 if(index<0)return -1
 const lead=buffer[index]
 let need=0
 if(lead<0x80)need=1
 else if((lead&0xE0)===0xC0)need=2
 else if((lead&0xF0)===0xE0)need=3
 else if((lead&0xF8)===0xF0)need=4
 else return -1
 return buffer.length-index<need?index:-1
}

 class OutputTail{
  private chunks:Buffer[]=[]
  private size=0
  dropped=0
  get total(){return this.dropped+this.size}
 append(data:Uint8Array){
  if(!data.length)return
  if(data.length>=retainedOutputBytes){
   this.dropped+=this.size+data.length-retainedOutputBytes
   this.chunks=[Buffer.from(data.subarray(data.length-retainedOutputBytes))]
   this.size=retainedOutputBytes
  }else{
   this.chunks.push(Buffer.from(data))
   this.size+=data.length
   let excess=this.size-retainedOutputBytes
   while(excess>0){
    const first=this.chunks[0]
    if(first.length<=excess){
     this.chunks.shift()
     this.size-=first.length
     this.dropped+=first.length
     excess-=first.length
    }else{
     this.chunks[0]=first.subarray(excess)
     this.size-=excess
     this.dropped+=excess
     excess=0
    }
   }
  }
  this.align()
 }
 private align(){
  while(this.size>0){
   const first=this.chunks[0]
   let skip=0
   while(skip<first.length&&(first[skip]&0xC0)===0x80)skip++
   if(skip===0)return
   this.size-=skip
   this.dropped+=skip
   if(skip===first.length)this.chunks.shift()
   else this.chunks[0]=first.subarray(skip)
  }
 }
 text(){
  const buffer=Buffer.concat(this.chunks,this.size)
  const cut=trailingIncomplete(buffer)
  return decoder.decode(cut>=0?buffer.subarray(0,cut):buffer)
 }
}

class LogWriter{
 readonly tail=new OutputTail()
 private pending:Promise<void>=Promise.resolve()
 private suffix:Buffer=Buffer.alloc(0)
 private accepting=true
 failure?:Error
 private done?:Promise<void>
 private position=0
 constructor(private readonly handle:FileHandle,private readonly onFailure:(error:Error)=>void){}
 write(data:Uint8Array):Promise<void>{
  if(!this.accepting||this.failure||!data.length)return this.pending
  const chunk=Buffer.from(data.buffer,data.byteOffset,data.byteLength)
  this.tail.append(chunk)
  this.pending=this.pending.then(async()=>{
   if(this.failure)return
   try{await this.writeComplete(chunk)}catch(error){this.fail(error)}
  })
  return this.pending
 }
 private async writeComplete(chunk:Buffer){
  const data=this.suffix.length?Buffer.concat([this.suffix,chunk]):chunk
  const cut=trailingIncomplete(data)
  if(cut<0){
   this.suffix=Buffer.alloc(0)
   if(data.length)await this.rawWrite(data)
  }else{
   if(cut>0)await this.rawWrite(data.subarray(0,cut))
   this.suffix=Buffer.from(data.subarray(cut))
  }
 }
 private async rawWrite(data:Buffer){
  let offset=0
  while(offset<data.length){
   const {bytesWritten}=await this.handle.write(data,offset,data.length-offset,this.position)
   if(bytesWritten<=0)throw new Error('log write failed')
   offset+=bytesWritten
   this.position+=bytesWritten
  }
 }
 private fail(error:unknown){
  if(this.failure)return
  this.failure=error instanceof Error?error:new Error(String(error))
  this.onFailure(this.failure)
 }
 finish():Promise<void>{
  if(this.done)return this.done
  this.accepting=false
  this.done=(async()=>{
   await this.pending.catch(()=>{})
   if(!this.failure&&this.suffix.length){
    const tail=this.suffix
    this.suffix=Buffer.alloc(0)
    try{await this.rawWrite(tail)}catch(error){this.fail(error)}
   }
   try{await this.handle.close()}catch(error){this.fail(error)}
  })()
  return this.done
 }
}

function pageBytes(buffer:Buffer,start:number,total:number){
 let skip=0
 while(skip<buffer.length&&(buffer[skip]&0xC0)===0x80)skip++
 let slice=buffer.subarray(skip)
 const from=start+skip
 if(from+slice.length<total){
  const cut=trailingIncomplete(slice)
  if(cut>=0)slice=slice.subarray(0,cut)
 }
 const text=decoder.decode(slice)
 return {offset:from,next_offset:from+slice.length,has_more:from+slice.length<total,text}
}

function cleanEnvironment(overrides?:Record<string,string>){
 const env:Record<string,string>=Object.create(null)
 const replaced=process.platform==='win32'&&overrides?new Set(Object.keys(overrides).map(key=>key.toUpperCase())):undefined
 for(const [key,value] of Object.entries(process.env)){
  if(value===undefined||reservedEnvironmentKey(key)||replaced?.has(key.toUpperCase()))continue
  env[key]=value
 }
 return Object.assign(env,overrides)
}

function keyOf(owner:string,id:string){
 return JSON.stringify([owner,id])
}

function errorMessage(error:unknown){
 return error instanceof Error?error.message:String(error)
}

function unverifiableMessage(reason:Reason){
 return reason==='timed_out'?'timeout termination could not be verified':'cancellation could not be verified'
}

function parseJobId(args:unknown){
 if(!args||typeof args!=='object'||Array.isArray(args)||!('job_id' in args))throw new Error('invalid request')
 const id=args.job_id
 if(typeof id!=='string'||!jobIdPattern.test(id))throw new Error('invalid request')
 return id
}

function knownCount(value:unknown){
 if(value===undefined)return undefined
 if(typeof value!=='string'||!/^(0|[1-9][0-9]*)$/.test(value))throw new Error('invalid request')
 const count=Number(value)
 if(!Number.isSafeInteger(count))throw new Error('invalid request')
 return count
}

function parseExec(args:unknown):ParsedExec{
 if(!args||typeof args!=='object'||Array.isArray(args))throw new Error('invalid request')
 const job_id=parseJobId(args)
 const raw='argv' in args?args.argv:undefined
 if(!Array.isArray(raw)||!raw.length||raw.some(value=>typeof value!=='string'||value.includes('\0')))throw new Error('invalid request')
 const argv=raw as string[]
 if(!argv[0])throw new Error('invalid request')
 const cwd='cwd' in args?args.cwd:undefined
 if(typeof cwd!=='string'||!cwd||cwd.includes('\0')||!isAbsolute(cwd))throw new Error('invalid request')
 const timeout='timeout_ms' in args?args.timeout_ms:undefined
 if(timeout!==undefined&&(typeof timeout!=='number'||!Number.isSafeInteger(timeout)||timeout<=0||timeout>maxTimerMs))throw new Error('invalid request')
 return {job_id,argv,cwd,timeout_ms:timeout,env:envArg('env' in args?args.env:undefined)}
}

function parseStatus(args:unknown):ParsedStatus{
 if(!args||typeof args!=='object'||Array.isArray(args))throw new Error('invalid request')
 const job_id=parseJobId(args)
 const known_stdout=knownCount('known_stdout' in args?args.known_stdout:undefined)
 const known_stderr=knownCount('known_stderr' in args?args.known_stderr:undefined)
 return {job_id,...(known_stdout!==undefined?{known_stdout}:{}),...(known_stderr!==undefined?{known_stderr}:{})}
}

function parseCancel(args:unknown){
 if(args&&typeof args==='object'&&!Array.isArray(args)&&('known_stdout' in args||'known_stderr' in args))throw new Error('invalid request')
 return parseJobId(args)
}

function toJob(row:Row):Job{
 const job:Job={job_id:row.job_id,host:row.host,argv:JSON.parse(row.argv) as string[],cwd:row.cwd,state:row.state,startedAt:row.started_at,stdout:row.stdout,stderr:row.stderr}
 if(row.ended_at!==null)job.endedAt=row.ended_at
 if(row.exit_code!==null)job.exitCode=row.exit_code
 if(row.error!==null)job.error=row.error
 if(row.timeout_ms!==null)job.timeout_ms=row.timeout_ms
 return job
}

export class RemoteRunner{
 private readonly active=new Map<string,ActiveJob>()
 private readonly starting=new Map<string,Promise<void>>()
 private readonly ownerDirs=new Set<string>()
 private readonly logRoot:string
 private closed=false
 private closing?:Promise<void>
 constructor(dir:string,private readonly db:Database){
  this.logRoot=join(dir,'remote-logs')
  this.db.exec(`CREATE TABLE IF NOT EXISTS remote_runner_jobs(
   owner TEXT NOT NULL,
   job_id TEXT NOT NULL,
   env_digest TEXT,
   host TEXT NOT NULL,
   argv TEXT NOT NULL,
   cwd TEXT NOT NULL,
   timeout_ms INTEGER,
   state TEXT NOT NULL,
   started_at INTEGER NOT NULL,
   ended_at INTEGER,
   exit_code INTEGER,
   error TEXT,
   stdout TEXT NOT NULL DEFAULT '',
   stderr TEXT NOT NULL DEFAULT '',
   stdout_dropped INTEGER NOT NULL DEFAULT 0,
   stderr_dropped INTEGER NOT NULL DEFAULT 0,
   log_format INTEGER NOT NULL DEFAULT 0,
   PRIMARY KEY(owner,job_id)
  )`)
  const columns=this.db.query<{name:string},[]>('PRAGMA table_info(remote_runner_jobs)').all()
  if(!columns.some(column=>column.name==='env_digest'))this.db.exec('ALTER TABLE remote_runner_jobs ADD COLUMN env_digest TEXT')
  if(!columns.some(column=>column.name==='log_format'))this.db.exec('ALTER TABLE remote_runner_jobs ADD COLUMN log_format INTEGER NOT NULL DEFAULT 0')
  this.db.run("UPDATE remote_runner_jobs SET state='unknown',ended_at=COALESCE(ended_at,?),error=COALESCE(error,?) WHERE state='running'",[Date.now(),'runner restarted; process outcome unverifiable'])
 }

 async run(owner:string,host:string,op:string,args:any):Promise<any>{
  if(this.closed)throw new Error('runner closed')
  if(typeof owner!=='string'||!owner||typeof host!=='string'||!host)throw new Error('invalid request')
  if(op==='exec')return this.exec(owner,host,args)
  if(op==='status')return this.status(owner,args)
  if(op==='output')return this.output(owner,args)
  if(op==='cancel')return this.cancel(owner,args)
  throw new Error('unsupported operation')
 }

 private row(owner:string,id:string){
  return this.db.query<Row,[string,string]>('SELECT * FROM remote_runner_jobs WHERE owner=? AND job_id=?').get(owner,id)??undefined
 }

 private activeJob(job:ActiveJob,known?:{stdout?:number;stderr?:number}):Job|ActiveStatus{
  const result:Job={job_id:job.id,host:job.host,argv:job.argv,cwd:job.cwd,state:'running',startedAt:job.startedAt}
  if(job.timeoutMs!==undefined)result.timeout_ms=job.timeoutMs
  if(known){
   const stdoutBytes=job.stdout.total
   const stderrBytes=job.stderr.total
   if(known.stdout!==stdoutBytes)result.stdout=job.stdout.text()
   if(known.stderr!==stderrBytes)result.stderr=job.stderr.text()
   return {...result,stdout_bytes:stdoutBytes,stderr_bytes:stderrBytes}
  }
  result.stdout=job.stdout.text()
  result.stderr=job.stderr.text()
  return result
 }

 private async openLogs(owner:string,id:string){
  const dir=join(this.logRoot,createHash('sha256').update(owner).digest('hex'))
  if(!this.ownerDirs.has(dir)){
   await mkdir(dir,{recursive:true})
   this.ownerDirs.add(dir)
  }
  const stdout=await open(join(dir,`${id}.stdout.log`),'w')
  try{
   const stderr=await open(join(dir,`${id}.stderr.log`),'w')
   return {stdout,stderr}
  }catch(error){
   await stdout.close().catch(()=>{})
   throw error
  }
 }

 private async readLog(owner:string,id:string,stream:Stream,offset:number){
  let handle:FileHandle|undefined
  try{
   handle=await open(join(this.logRoot,createHash('sha256').update(owner).digest('hex'),`${id}.${stream}.log`),'r')
   const size=(await handle.stat()).size
   const start=Math.min(offset,size)
   const want=Math.min(outputPageBytes,size-start)
   if(!want)return {buffer:Buffer.alloc(0),start,total:size}
   const buffer=Buffer.allocUnsafe(want)
   let filled=0
   while(filled<want){
    const {bytesRead}=await handle.read(buffer,filled,want-filled,start+filled)
    if(bytesRead<=0)break
    filled+=bytesRead
   }
   return {buffer:buffer.subarray(0,filled),start,total:filled<want?start+filled:size}
  }catch(error){
   const code=typeof error==='object'&&error&&'code' in error?String(error.code):''
   throw new Error(code?`job output log unavailable: ${code}`:'job output log unavailable')
  }finally{
   await handle?.close().catch(()=>{})
  }
 }

 private async exec(owner:string,host:string,args:unknown):Promise<Job>{
  const request=parseExec(args)
  const key=keyOf(owner,request.job_id)
  const digest=envDigest(request.env)
  const existing=this.row(owner,request.job_id)
  if(existing){
   if(existing.host!==host||existing.argv!==JSON.stringify(request.argv)||existing.cwd!==request.cwd||existing.timeout_ms!==(request.timeout_ms??null)||existing.env_digest!==digest)throw new Error('job id was already used for a different request')
   await this.starting.get(key)
   const active=this.active.get(key)
   return active?this.activeJob(active):toJob(this.row(owner,request.job_id)!)
  }
  const startedAt=Date.now()
  this.db.run('INSERT INTO remote_runner_jobs(owner,job_id,host,argv,cwd,timeout_ms,env_digest,state,started_at,log_format) VALUES (?,?,?,?,?,?,?,?,?,1)',[owner,request.job_id,host,JSON.stringify(request.argv),request.cwd,request.timeout_ms??null,digest,'running',startedAt])
  const gate=Promise.withResolvers<void>()
  this.starting.set(key,gate.promise)
  let stdoutHandle:FileHandle|undefined
  let stderrHandle:FileHandle|undefined
  try{
   const handles=await this.openLogs(owner,request.job_id)
   stdoutHandle=handles.stdout
   stderrHandle=handles.stderr
   if(this.closed)throw new Error('runner closed')
   let active:ActiveJob|undefined
   const stdoutLog=new LogWriter(handles.stdout,error=>{if(active)this.logFailed(active,error)})
   const stderrLog=new LogWriter(handles.stderr,error=>{if(active)this.logFailed(active,error)})
   stdoutHandle=undefined
   stderrHandle=undefined
   const done=Promise.withResolvers<void>()
   let proc:SupervisedProcess
   try{
    proc=new SupervisedProcess(request.argv,{cwd:request.cwd,env:cleanEnvironment(request.env),stderr:text=>{
     if(!active)return Promise.resolve()
     return this.append(active,'stderr',Buffer.from(text))
    }})
   }catch(error){
    await Promise.allSettled([stdoutLog.finish(),stderrLog.finish()])
    this.db.run("UPDATE remote_runner_jobs SET state='failed',ended_at=?,error=? WHERE owner=? AND job_id=?",[Date.now(),errorMessage(error),owner,request.job_id])
    return toJob(this.row(owner,request.job_id)!)
   }
   const reader=proc.stdout.getReader()
   const job:ActiveJob={owner,id:request.job_id,host,argv:request.argv,cwd:request.cwd,timeoutMs:request.timeout_ms,startedAt,proc,stdout:stdoutLog.tail,stderr:stderrLog.tail,stdoutLog,stderrLog,stdoutReader:reader,stdoutDone:Promise.resolve(),dirty:false,settled:false,done:done.promise,resolveDone:()=>done.resolve()}
   active=job
   this.active.set(key,job)
   try{
    const ended=proc.stdin.end()
    if(ended instanceof Promise)void ended.catch(()=>{})
   }catch{}
   job.stdoutDone=this.readStdout(job,reader)
   if(request.timeout_ms!==undefined){
    job.timeout=setTimeout(()=>{
     if(job.settled||job.finishing||job.terminalReason||job.failure||!job.proc.running)return
     this.beginTermination(job,'timed_out')
    },request.timeout_ms)
   }
   void this.watchExit(job).catch(()=>{})
   return toJob(this.row(owner,request.job_id)!)
  }catch(error){
   if(stdoutHandle)await stdoutHandle.close().catch(()=>{})
   if(stderrHandle)await stderrHandle.close().catch(()=>{})
   this.db.run("UPDATE remote_runner_jobs SET state='failed',ended_at=?,error=? WHERE owner=? AND job_id=? AND state='running'",[Date.now(),errorMessage(error),owner,request.job_id])
   return toJob(this.row(owner,request.job_id)!)
  }finally{
   this.starting.delete(key)
   gate.resolve()
  }
 }

 private async readStdout(active:ActiveJob,reader:ReadableStreamDefaultReader<Uint8Array>){
  try{
   for(;;){
    const next=await reader.read()
    if(next.done)break
    if(next.value?.length){
     await this.append(active,'stdout',next.value)
     if(active.logError)break
    }
   }
  }catch{}
 }

 private append(active:ActiveJob,stream:Stream,data:Uint8Array):Promise<void>{
  if(active.settled||active.finishing||!data.length)return Promise.resolve()
  const writer=stream==='stdout'?active.stdoutLog:active.stderrLog
  active.dirty=true
  if(!active.flushTimer)active.flushTimer=setTimeout(()=>{
   active.flushTimer=undefined
   try{this.flush(active)}catch{}
  },flushMs)
  return writer.write(data)
 }

 private flush(active:ActiveJob){
  if(active.settled||!active.dirty)return
  active.dirty=false
  this.db.run('UPDATE remote_runner_jobs SET stdout=?,stderr=?,stdout_dropped=?,stderr_dropped=? WHERE owner=? AND job_id=?',[active.stdout.text(),active.stderr.text(),active.stdout.dropped,active.stderr.dropped,active.owner,active.id])
 }

 private logFailed(active:ActiveJob,error:Error){
  if(active.logError)return
  active.logError=error
  if(active.settled||active.finishing||active.terminalReason||active.failure)return
  if(active.proc.running)this.beginTermination(active,'log_failed')
 }

 private async watchExit(active:ActiveJob){
  let code:number|undefined
  let failure:unknown
  try{code=await active.proc.exited}catch(error){failure=error}
  if(active.settled||active.finishing)return
  if(failure!==undefined){
   const drained=await active.proc.drain(active.stdoutDone,drainMs)
   if(!drained)active.captureTruncated=true
   if(!active.settled&&!active.finishing)await this.finalize(active,'failed',undefined,errorMessage(failure))
   return
  }
  let verdict:TerminationVerdict='exited'
  if(active.termination)verdict=await active.termination
  const drained=await active.proc.drain(active.stdoutDone,drainMs)
  if(!drained)active.captureTruncated=true
  if(active.settled||active.finishing)return
  if(active.failure){
   if(verdict==='unverifiable')await this.finalize(active,'unknown',code,`${active.failure}; termination could not be verified`)
   else await this.finalize(active,'failed',code,active.failure)
  }else if(active.terminalReason){
   if(verdict==='unverifiable')await this.finalize(active,'unknown',code,unverifiableMessage(active.terminalReason))
   else await this.finalize(active,active.terminalReason,code)
  }else await this.finalize(active,code===0?'done':'failed',code)
 }

 private beginTermination(active:ActiveJob,reason:Reason|'log_failed'){
  if(active.settled||active.finishing||active.terminalReason||active.failure)return
  if(reason==='log_failed')active.failure=active.logError?`log storage failed: ${errorMessage(active.logError)}`:'log storage failed'
  else active.terminalReason=reason
  const termination=active.proc.terminate({immediate:process.platform==='win32',deferStderr:true})
  active.termination=termination
  void termination.then(async verdict=>{
   if(verdict==='unverifiable'&&!active.settled&&!active.finishing){
    const drained=await active.proc.drain(active.stdoutDone,100)
    if(!drained)active.captureTruncated=true
    if(!active.settled&&!active.finishing)await this.finalize(active,'unknown',active.proc.proc.exitCode??undefined,active.failure?`${active.failure}; termination could not be verified`:unverifiableMessage(active.terminalReason!))
   }
  },error=>{
   if(!active.settled&&!active.finishing)void this.finalize(active,'unknown',active.proc.proc.exitCode??undefined,errorMessage(error))
  }).catch(()=>{})
 }

 private finalize(active:ActiveJob,state:Job['state'],exitCode?:number,error?:string):Promise<void>{
  if(active.finishing)return active.finishing
  active.finishing=(async()=>{
   clearTimeout(active.timeout)
   clearTimeout(active.flushTimer)
   active.flushTimer=undefined
   await Promise.allSettled([active.stdoutLog.finish(),active.stderrLog.finish()])
   clearTimeout(active.flushTimer)
   active.flushTimer=undefined
   const logFailure=active.logError??active.stdoutLog.failure??active.stderrLog.failure
   if(logFailure){
    const message=`log storage failed: ${errorMessage(logFailure)}`
    if(state==='done'){state='failed';error=message}
    else if(!error)error=message
   }
   const captureTruncated=active.captureTruncated===true
   if(captureTruncated&&!error)error='output capture truncated: stdio did not close in time'
   if(active.settled)return
   active.settled=true
   try{
    this.db.run('UPDATE remote_runner_jobs SET state=?,ended_at=?,exit_code=?,error=?,stdout=?,stderr=?,stdout_dropped=?,stderr_dropped=?,log_format=? WHERE owner=? AND job_id=?',[state,Date.now(),exitCode??null,error??null,active.stdout.text(),active.stderr.text(),active.stdout.dropped,active.stderr.dropped,logFailure?2:captureTruncated?3:1,active.owner,active.id])
   }finally{
    this.active.delete(keyOf(active.owner,active.id))
    void active.stdoutReader.cancel().catch(()=>{})
    active.proc.cancelStderr()
    active.resolveDone()
   }
  })()
  return active.finishing
 }

 private async status(owner:string,args:unknown):Promise<Job|ActiveStatus>{
  const request=parseStatus(args)
  const key=keyOf(owner,request.job_id)
  await this.starting.get(key)
  const active=this.active.get(key)
  if(active)return this.activeJob(active,{stdout:request.known_stdout,stderr:request.known_stderr})
  const row=this.row(owner,request.job_id)
  if(!row)throw new Error('unknown job')
  return toJob(row)
 }

 private async output(owner:string,args:unknown){
  if(!args||typeof args!=='object'||Array.isArray(args))throw new Error('invalid request')
  const id=parseJobId(args)
  const stream='stream' in args&&args.stream!==undefined?args.stream:'stdout'
  if(stream!=='stdout'&&stream!=='stderr')throw new Error('invalid request')
  const offset='offset' in args&&args.offset!==undefined?args.offset:0
  if(typeof offset!=='number'||!Number.isSafeInteger(offset)||offset<0)throw new Error('invalid request')
  const key=keyOf(owner,id)
  await this.starting.get(key)
  const active=this.active.get(key)
  if(active?.logError)throw new Error('job output log unavailable')
  const row=this.row(owner,id)
  if(!row)throw new Error('unknown job')
  if(row.log_format===2)throw new Error('job output log unavailable')
  if(row.log_format===1||row.log_format===3){
   const {buffer,start,total}=await this.readLog(owner,id,stream,offset)
   const page=pageBytes(buffer,start,total)
   return {job_id:id,host:row.host,stream,offset:page.offset,next_offset:page.next_offset,has_more:page.has_more,text:page.text,truncated:row.log_format===3||active?.captureTruncated===true,dropped_bytes:0}
  }
  const text=stream==='stdout'?row.stdout:row.stderr
  const dropped=stream==='stdout'?row.stdout_dropped:row.stderr_dropped
  const bytes=Buffer.from(text,'utf8')
  const start=Math.min(offset,bytes.length)
  const page=pageBytes(bytes.subarray(start,start+outputPageBytes),start,bytes.length)
  return {job_id:id,host:row.host,stream,offset:page.offset,next_offset:page.next_offset,has_more:page.has_more,text:page.text,truncated:dropped>0,dropped_bytes:dropped}
 }

 private async cancel(owner:string,args:unknown):Promise<Job>{
  const id=parseCancel(args)
  const key=keyOf(owner,id)
  await this.starting.get(key)
  const active=this.active.get(key)
  if(active){
   if(!active.settled&&!active.finishing&&!active.terminalReason&&!active.failure&&active.proc.running)this.beginTermination(active,'cancelled')
   await active.done
   const row=this.row(owner,id)
   if(row)return toJob(row)
  }
  const row=this.row(owner,id)
  if(!row)throw new Error('unknown job')
  return toJob(row)
 }

 close(){
  return this.closing??=this.shutdown()
 }

 private async shutdown(){
  this.closed=true
  await Promise.allSettled([...this.starting.values()])
  const active=[...this.active.values()]
  for(const job of active){
   if(!job.settled&&!job.finishing&&!job.terminalReason&&!job.failure&&job.proc.running)this.beginTermination(job,'cancelled')
  }
  await Promise.allSettled(active.map(job=>job.done))
 }
}
