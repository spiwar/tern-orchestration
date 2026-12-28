import type {Database} from 'bun:sqlite'
import {isAbsolute} from 'node:path'
import {SupervisedProcess,type TerminationVerdict} from './supervised-process'
import type {Job} from './remote-policy'

export const retainedOutputBytes=64*1024
export const outputPageBytes=16*1024

const jobIdPattern=/^rj_[0-9a-f]{32}$/
const flushMs=250
const drainMs=200
const maxTimerMs=2_147_483_647

type Stream='stdout'|'stderr'
type Reason='cancelled'|'timed_out'
type Row={
 owner:string
 job_id:string
 host:string
 argv:string
 cwd:string
 timeout_ms:number|null
 state:Job['state']
 started_at:number
 ended_at:number|null
 exit_code:number|null
 error:string|null
 stdout:string
 stderr:string
 stdout_dropped:number
 stderr_dropped:number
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
 stdoutReader:ReadableStreamDefaultReader<Uint8Array>
 stdoutDone:Promise<void>
 timeout?:Timer
 flushTimer?:Timer
 dirty:boolean
 terminalReason?:Reason
 termination?:Promise<TerminationVerdict>
 settled:boolean
 done:Promise<void>
 resolveDone:()=>void
}
type ParsedExec={job_id:string;argv:string[];cwd:string;timeout_ms?:number}

class OutputTail{
 private chunks:Buffer[]=[]
 private size=0
 dropped=0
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
  return new TextDecoder().decode(Buffer.concat(this.chunks,this.size))
 }
}

function prefixWithin(text:string,maxBytes:number){
 if(Buffer.byteLength(text)<=maxBytes)return text
 let lo=0,hi=text.length
 while(lo<hi){
  const mid=(lo+hi+1)>>1
  if(Buffer.byteLength(text.slice(0,mid))<=maxBytes)lo=mid
  else hi=mid-1
 }
 let end=lo
 if(end>0&&end<text.length){
  const code=text.charCodeAt(end-1)
  if(code>=0xD800&&code<=0xDBFF)end--
 }
 return text.slice(0,end)
}

function cleanEnvironment(){
 const env:Record<string,string>={}
 for(const [key,value] of Object.entries(process.env)){
  if(value===undefined)continue
  const name=key.toUpperCase()
  if(name.startsWith('TERN_ORCH_')||name.startsWith('TERN_EMOJI_')||name==='TERN_PANE'||name==='TERN_WINDOW_PANE'||name==='TERN_WINDOW_KEY')continue
  env[key]=value
 }
 return env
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
 if(!args||typeof args!=='object'||Array.isArray(args))throw new Error('invalid request')
 const id=(args as Record<string,unknown>).job_id
 if(typeof id!=='string'||!jobIdPattern.test(id))throw new Error('invalid request')
 return id
}

function parseExec(args:unknown):ParsedExec{
 const job_id=parseJobId(args)
 const record=args as Record<string,unknown>
 const raw=record.argv
 if(!Array.isArray(raw)||!raw.length||raw.some(value=>typeof value!=='string'||value.includes('\0')))throw new Error('invalid request')
 const argv=raw as string[]
 if(!argv[0])throw new Error('invalid request')
 const cwd=record.cwd
 if(typeof cwd!=='string'||!cwd||cwd.includes('\0')||!isAbsolute(cwd))throw new Error('invalid request')
 const timeout=record.timeout_ms
 if(timeout!==undefined&&(typeof timeout!=='number'||!Number.isSafeInteger(timeout)||timeout<=0||timeout>maxTimerMs))throw new Error('invalid request')
 return {job_id,argv,cwd,timeout_ms:timeout}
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
 private closed=false
 private closing?:Promise<void>
 constructor(_dir:string,private readonly db:Database){
  this.db.exec(`CREATE TABLE IF NOT EXISTS remote_runner_jobs(
   owner TEXT NOT NULL,
   job_id TEXT NOT NULL,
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
   PRIMARY KEY(owner,job_id)
  )`)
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

 private activeJob(job:ActiveJob):Job{
  const result:Job={job_id:job.id,host:job.host,argv:job.argv,cwd:job.cwd,state:'running',startedAt:job.startedAt,stdout:job.stdout.text(),stderr:job.stderr.text()}
  if(job.timeoutMs!==undefined)result.timeout_ms=job.timeoutMs
  return result
 }

 private exec(owner:string,host:string,args:unknown):Job{
  const request=parseExec(args)
  const existing=this.row(owner,request.job_id)
  if(existing){
   if(existing.host!==host||existing.argv!==JSON.stringify(request.argv)||existing.cwd!==request.cwd||existing.timeout_ms!==(request.timeout_ms??null))throw new Error('job id was already used for a different request')
   const active=this.active.get(keyOf(owner,request.job_id))
   return active?this.activeJob(active):toJob(existing)
  }
  const startedAt=Date.now()
  this.db.run('INSERT INTO remote_runner_jobs(owner,job_id,host,argv,cwd,timeout_ms,state,started_at) VALUES (?,?,?,?,?,?,?,?)',[owner,request.job_id,host,JSON.stringify(request.argv),request.cwd,request.timeout_ms??null,'running',startedAt])
  const key=keyOf(owner,request.job_id)
  let active!:ActiveJob
  let proc:SupervisedProcess
  try{
   proc=new SupervisedProcess(request.argv,{cwd:request.cwd,env:cleanEnvironment(),stderr:text=>this.append(active,'stderr',Buffer.from(text))})
  }catch(error){
   this.db.run("UPDATE remote_runner_jobs SET state='failed',ended_at=?,error=? WHERE owner=? AND job_id=?",[Date.now(),errorMessage(error),owner,request.job_id])
   return toJob(this.row(owner,request.job_id)!)
  }
  const done=Promise.withResolvers<void>()
  const reader=proc.stdout.getReader()
  active={owner,id:request.job_id,host,argv:request.argv,cwd:request.cwd,timeoutMs:request.timeout_ms,startedAt,proc,stdout:new OutputTail(),stderr:new OutputTail(),stdoutReader:reader,stdoutDone:Promise.resolve(),dirty:false,settled:false,done:done.promise,resolveDone:()=>done.resolve()}
  this.active.set(key,active)
  try{
   const ended=proc.stdin.end()
   if(ended instanceof Promise)void ended.catch(()=>{})
  }catch{}
  active.stdoutDone=this.readStdout(active,reader)
  if(request.timeout_ms!==undefined){
   active.timeout=setTimeout(()=>{
    if(active.settled||active.terminalReason||!active.proc.running)return
    this.beginTermination(active,'timed_out')
   },request.timeout_ms)
  }
  void this.watchExit(active).catch(()=>{})
  return toJob(this.row(owner,request.job_id)!)
 }

 private async readStdout(active:ActiveJob,reader:ReadableStreamDefaultReader<Uint8Array>){
  try{
   for(;;){
    const next=await reader.read()
    if(next.done)break
    if(next.value?.length)this.append(active,'stdout',next.value)
   }
  }catch{}
 }

 private append(active:ActiveJob,stream:Stream,data:Uint8Array){
  if(active.settled||!data.length)return
  active[stream].append(data)
  active.dirty=true
  if(!active.flushTimer)active.flushTimer=setTimeout(()=>{
   active.flushTimer=undefined
   try{this.flush(active)}catch{}
  },flushMs)
 }

 private flush(active:ActiveJob){
  if(active.settled||!active.dirty)return
  active.dirty=false
  this.db.run('UPDATE remote_runner_jobs SET stdout=?,stderr=?,stdout_dropped=?,stderr_dropped=? WHERE owner=? AND job_id=?',[active.stdout.text(),active.stderr.text(),active.stdout.dropped,active.stderr.dropped,active.owner,active.id])
 }

 private async watchExit(active:ActiveJob){
  let code:number|undefined
  let failure:unknown
  try{code=await active.proc.exited}catch(error){failure=error}
  if(active.settled)return
  if(failure!==undefined){
   await active.proc.drain(active.stdoutDone,drainMs)
   if(!active.settled)this.finalize(active,'failed',undefined,errorMessage(failure))
   return
  }
  let verdict:TerminationVerdict='exited'
  if(active.termination)verdict=await active.termination
  await active.proc.drain(active.stdoutDone,drainMs)
  if(active.settled)return
  if(active.terminalReason){
   if(verdict==='unverifiable')this.finalize(active,'unknown',code,unverifiableMessage(active.terminalReason))
   else this.finalize(active,active.terminalReason,code)
  }else this.finalize(active,code===0?'done':'failed',code)
 }

 private beginTermination(active:ActiveJob,reason:Reason){
  if(active.settled||active.terminalReason)return
  active.terminalReason=reason
  const termination=active.proc.terminate({immediate:process.platform==='win32'})
  active.termination=termination
  void termination.then(async verdict=>{
   if(verdict==='unverifiable'&&!active.settled){
    await active.proc.drain(active.stdoutDone,100)
    if(!active.settled)this.finalize(active,'unknown',active.proc.proc.exitCode??undefined,unverifiableMessage(reason))
   }
  },error=>{
   if(!active.settled)this.finalize(active,'unknown',active.proc.proc.exitCode??undefined,errorMessage(error))
  }).catch(()=>{})
 }

 private finalize(active:ActiveJob,state:Job['state'],exitCode?:number,error?:string){
  if(active.settled)return
  active.settled=true
  clearTimeout(active.timeout)
  clearTimeout(active.flushTimer)
  try{
   this.db.run('UPDATE remote_runner_jobs SET state=?,ended_at=?,exit_code=?,error=?,stdout=?,stderr=?,stdout_dropped=?,stderr_dropped=? WHERE owner=? AND job_id=?',[state,Date.now(),exitCode??null,error??null,active.stdout.text(),active.stderr.text(),active.stdout.dropped,active.stderr.dropped,active.owner,active.id])
  }finally{
   this.active.delete(keyOf(active.owner,active.id))
   void active.stdoutReader.cancel().catch(()=>{})
   active.resolveDone()
  }
 }

 private status(owner:string,args:unknown):Job{
  const id=parseJobId(args)
  const active=this.active.get(keyOf(owner,id))
  if(active)return this.activeJob(active)
  const row=this.row(owner,id)
  if(!row)throw new Error('unknown job')
  return toJob(row)
 }

 private output(owner:string,args:unknown){
  const id=parseJobId(args)
  const record=args as Record<string,unknown>
  const stream=record.stream===undefined?'stdout':record.stream
  if(stream!=='stdout'&&stream!=='stderr')throw new Error('invalid request')
  const offset=record.offset===undefined?0:record.offset
  if(typeof offset!=='number'||!Number.isSafeInteger(offset)||offset<0)throw new Error('invalid request')
  const active=this.active.get(keyOf(owner,id))
  let text:string,dropped:number,host:string
  if(active){
   text=active[stream].text()
   dropped=active[stream].dropped
   host=active.host
  }else{
   const row=this.row(owner,id)
   if(!row)throw new Error('unknown job')
   text=stream==='stdout'?row.stdout:row.stderr
   dropped=stream==='stdout'?row.stdout_dropped:row.stderr_dropped
   host=row.host
  }
  const start=Math.min(offset,text.length)
  const page=prefixWithin(text.slice(start),outputPageBytes)
  const next_offset=start+page.length
  return {job_id:id,host,stream,offset:start,next_offset,has_more:next_offset<text.length,text:page,truncated:dropped>0,dropped_bytes:dropped}
 }

 private async cancel(owner:string,args:unknown):Promise<Job>{
  const id=parseJobId(args)
  const active=this.active.get(keyOf(owner,id))
  if(active){
   if(!active.settled&&!active.terminalReason&&active.proc.running)this.beginTermination(active,'cancelled')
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
  const active=[...this.active.values()]
  for(const job of active){
   if(!job.settled&&!job.terminalReason&&job.proc.running)this.beginTermination(job,'cancelled')
  }
  await Promise.allSettled(active.map(job=>job.done))
 }
}
