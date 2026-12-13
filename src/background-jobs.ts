export interface BackgroundJob{
 id:string
 sessionId:string
 kind:'terminal'|'tool_call'|'async_task'
 label:string
 command?:string
 cwd?:string
 startedAt:number
 endedAt?:number
 exitCode?:number
 status:'running'|'paused'|'done'|'failed'|'stopped'|'unlisted'
 output:string
 cancellable:boolean
}

export function jobPublisher(endpoint?:string){
 if(!endpoint||!/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]+$/.test(endpoint))return
 const pending=new Map<string,BackgroundJob[]>()
 let sending=false
 return async(sessionId:string,jobs:BackgroundJob[])=>{
  pending.set(sessionId,jobs)
  if(sending)return
  sending=true
  while(pending.size){
   const [id,snapshot]=pending.entries().next().value!
   pending.delete(id)
   await fetch(endpoint,{method:'POST',body:JSON.stringify({sessionId:id,jobs:snapshot}),signal:AbortSignal.timeout(2000)}).catch(()=>{})
  }
  sending=false
 }
}

export function foregroundJobs(env:NodeJS.ProcessEnv,refresh:()=>void){
 let session:string|undefined
 const snapshots=new Map<string,BackgroundJob[]>()
 const path='/'+crypto.randomUUID()
 const server=Bun.serve({hostname:'127.0.0.1',port:0,maxRequestBodySize:4*1024*1024,async fetch(request){
  if(request.method!=='POST'||new URL(request.url).pathname!==path)return new Response(null,{status:404})
  const data=await request.json() as {sessionId:string;jobs:BackgroundJob[]}
  if(!data||!str(data.sessionId)||!Array.isArray(data.jobs))return new Response(null,{status:400})
  snapshots.delete(data.sessionId)
  snapshots.set(data.sessionId,data.jobs)
  if(snapshots.size>8)snapshots.delete(snapshots.keys().next().value!)
  if(data.sessionId===session)refresh()
  return new Response(null,{status:204})
 }})
 env.TERN_ORCH_JOB_SINK='http://127.0.0.1:'+server.port+path
 return {select(id?:string){session=id},jobs:()=>session?snapshots.get(session)??[]:[],close:()=>server.stop(true)}
}

export const outputLimit=8192
const str=(...values:unknown[])=>values.find((value):value is string=>typeof value==='string'&&!!value.trim())
const time=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)?value:undefined
const keyOf=(session:string,kind:string,id:string)=>JSON.stringify([session,kind,id])
const terminalStates=new Set(['completed','complete','done','succeeded','failed','error','stopped','cancelled','canceled','finished','aborted'])

export class BackgroundJobs{
 private jobs=new Map<string,BackgroundJob>()
 private candidates=new Map<string,BackgroundJob>()
 snapshot(){return [...this.jobs.values()]}
 clear(){this.jobs.clear();this.candidates.clear()}
 observe(session:string,u:any,typ=u.sessionUpdate??u.type,now=Date.now()){
  if(typ==='state_update'){
   const seen=new Set<string>()
   for(const item of Array.isArray(u.background)?u.background:[]){
    if(item?.type!=='terminal'&&item?.type!=='tool_call')continue
    const id=item.type==='terminal'?item.terminalId:item.toolCallId
    if(!str(id))continue
    seen.add(keyOf(session,item.type,id))
    this.record(session,item.type,id,item,true,now)
   }
   let changed=seen.size>0
   for(const [key,job] of this.jobs){
    if(job.sessionId!==session||job.kind==='async_task'||seen.has(key)||job.endedAt!=null)continue
    this.jobs.set(key,{...job,endedAt:now,status:'unlisted',cancellable:false})
    changed=true
   }
   return changed
  }
  if(typ==='terminal_update'||typ==='terminal_output_chunk'){
   const delta=typ==='terminal_output_chunk'&&typeof u.data==='string'?Buffer.from(u.data,'base64').toString():undefined
   return this.record(session,'terminal',u.terminalId,{...u,delta:delta??u.delta},u.background===true,now)
  }
  if(typ==='tool_call'||typ==='tool_call_update')return this.record(session,'tool_call',u.toolCallId,u,u.background===true,now)
  if(typeof typ==='string'&&typ.startsWith('async_task_')){
   const state=u.state?.state??u.state??u.status??typ.slice(11)
   return this.record(session,'async_task',u.asyncTaskId,{...u,state},typ==='async_task_spawned'||state==='running'||state==='paused',now)
  }
  return false
 }
 private record(session:string,kind:BackgroundJob['kind'],id:string,u:any,listed:boolean,now:number){
  if(!str(id))return false
  const key=keyOf(session,kind,id),visible=this.jobs.has(key)||listed
  const old=this.jobs.get(key)??this.candidates.get(key)
  const raw=u.command??u.rawInput?.command??u.rawInput?.cmd??u.rawInput?.CommandLine
  const source=Array.isArray(raw)?raw.join(' '):str(raw)
  const command=(source&&Array.isArray(u.args)?[source,...u.args].join(' '):source)?.slice(0,2048)??old?.command
  const code=u.exitStatus?.exitCode??u.exitCode??u.rawOutput?.exitCode??u.rawOutput?.exit_code
  const exitCode=Number.isInteger(code)?code:old?.exitCode
  const state=u.state?.state??u.state??u.status
  const ended=u.exitStatus!=null||exitCode!=null||terminalStates.has(state)||time(u.endedAt)!=null
  const status:BackgroundJob['status']=ended
   ?exitCode||state==='failed'||state==='error'?'failed':u.exitStatus?.signal||['stopped','cancelled','canceled','aborted'].includes(state)?'stopped':'done'
   :old?.endedAt!=null&&!(old.status==='unlisted'&&listed)?old.status
   :state==='paused'||((!state||state==='progress')&&old?.status==='paused')?'paused':'running'
  const content=Array.isArray(u.content)?u.content.map((part:any)=>str(part?.content?.text,part?.text)??'').join(''):u.content?.text
  const output=typeof u.delta==='string'?(old?.output??'')+u.delta
   :str(u.output,u.output?.text,u.rawOutput?.output,u.rawOutput?.stdout,u.rawOutput,u.summary,u.message,content)??old?.output??''
  const job:BackgroundJob={sessionId:session,id,kind,command,exitCode,status,cancellable:false,
   label:(str(u.label,u.title,u.name,u.description)??(old?.label!==id?old?.label:undefined)??command??id).slice(0,200),
   cwd:str(u.cwd,u.rawInput?.cwd)??old?.cwd,startedAt:time(u.startedAt)??old?.startedAt??now,
   endedAt:status==='running'||status==='paused'?undefined:time(u.endedAt)??old?.endedAt??now,
   output:output.slice(-outputLimit)}
  const dest=visible?this.jobs:this.candidates
  this.candidates.delete(key)
  dest.set(key,job)
  if(dest.size>64){
   const oldest=[...dest].find(([,j])=>!visible||j.endedAt!=null)
   if(oldest)dest.delete(oldest[0])
  }
  return visible
 }
}
