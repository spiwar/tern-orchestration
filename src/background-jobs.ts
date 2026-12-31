import {ImageRelay} from './image-relay'

export interface BackgroundJob{
 id:string
 sessionId:string
 kind:'terminal'|'tool_call'|'async_task'|'remote'
 label:string
 command?:string
 cwd?:string
 startedAt:number
 endedAt?:number
 exitCode?:number
 status:'running'|'paused'|'done'|'failed'|'stopped'|'unlisted'
 remoteStage?:'connecting'|'awaiting_approval'|'dispatching'
 output:string
 cancellable:boolean
}

export function jobDisplayStatus(job:BackgroundJob){
 if(job.status==='paused')return job.kind==='remote'?job.remoteStage??'unknown':'running'
 return job.status==='unlisted'?'stopped':job.status
}

export function isActiveJob(job:BackgroundJob){
 return job.endedAt==null&&jobDisplayStatus(job)==='running'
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

export function foregroundPublisher(endpoint?:string){
 if(!endpoint||!/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]+$/.test(endpoint))return
 const post=(path:string,body:object)=>{
  void fetch(endpoint+path,{method:'POST',redirect:'error',body:JSON.stringify(body),signal:AbortSignal.timeout(2000)}).catch(()=>{})
 }
 return {
  prompt:(text:string,sessionId:string)=>post('/prompt',{sessionId,text}),
  steering:(sessionId:string,supported:boolean)=>post('/steering',{sessionId,supported}),
 }
}

async function relayMcp(request:Request,env:NodeJS.ProcessEnv,cwd?:()=>string|undefined){
 const {brokerInfo,coordinatorMcpEnv,handleMcpHttp,mcpError,mcpVersionError}=await import('./mcp-server')
 const version=request.headers.get('mcp-protocol-version')
 const invalidVersion=mcpVersionError(version)
 if(invalidVersion)return invalidVersion
 const body=await request.text()
 try{
  const {url,token,mcpHttp}=brokerInfo(env)
  if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)||!token)throw new Error('invalid broker')
  const headers:Record<string,string>={
   authorization:'Bearer '+token,'content-type':'application/json',
   'x-tern-pane':env.TERN_PANE||env.TERN_WINDOW_PANE||'',
   'x-tern-window-key':env.TERN_WINDOW_KEY??'',
   'x-tern-connection':env.TERN_ORCH_CONNECTION??'',
  }
  if(env.TERN_ORCH_GENERATION!==undefined)headers['x-tern-generation']=env.TERN_ORCH_GENERATION
  const perOpenHint=request.headers.get('x-tern-visual-hint')
  const visualHint=perOpenHint==='0'||perOpenHint==='1'?perOpenHint:env.TERN_ORCH_VISUAL_HINT
  if(visualHint!==undefined)headers['x-tern-visual-hint']=visualHint
  if(env.TERN_ORCH_VISUALS!==undefined)headers['x-tern-visuals']=env.TERN_ORCH_VISUALS
  if(env.TERN_EMOJI_GUIDANCE)headers['x-tern-emoji-guidance']=Buffer.from(env.TERN_EMOJI_GUIDANCE).toString('base64')
  if(env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS)headers['x-tern-copilot-instructions-dirs']=encodeURIComponent(env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS)
  if(mcpHttp===true){
   if(version!==null)headers['mcp-protocol-version']=version
   const response=await fetch(url+'/mcp',{method:'POST',headers,body,signal:request.signal,redirect:'error'})
   if(response.status!==404)return response
   await response.body?.cancel()
  }
  return handleMcpHttp(body,{...coordinatorMcpEnv(new Headers(headers)),mcpBroker:{url,token,cwd:cwd?.(),signal:request.signal}})
 }catch{
  let id
  try{id=JSON.parse(body)?.id}catch{}
  return Response.json(mcpError(-32000,'Orchestration broker unavailable',id),{status:503})
 }
}

function createMcpRelay(port:number){
 const hosts=new Set(['127.0.0.1','localhost','[::1]'].map(name=>name+':'+port))
 const origins=new Set([...hosts].map(host=>'http://'+host))
 return {path:'/mcp/'+crypto.randomUUID(),token:crypto.randomUUID(),hosts,origins}
}

export function foregroundJobs(env:NodeJS.ProcessEnv,refresh:()=>void,options?:{mcpRelay?:boolean;cwd?:()=>string|undefined;onMode?:(mode:string|undefined)=>void;onSteering?:(supported:boolean)=>void;onPrompt?:(text:string,sessionId:string)=>void}){
 let session:string|undefined
 let opening:{sessionId:string;mode?:string}|undefined
 let openingSteering:{sessionId:string;supported:boolean}|undefined
 const snapshots=new Map<string,BackgroundJob[]>()
 const path='/'+crypto.randomUUID()
 const images=new ImageRelay({enabled:false})
 const server=Bun.serve({hostname:'127.0.0.1',port:0,maxRequestBodySize:4*1024*1024,async fetch(request,server){
  const url=new URL(request.url)
  if(url.pathname===path+'/image')return images.handle(request)
  if(options?.onMode&&request.method==='POST'&&url.pathname===path+'/mode'){
   const data=await request.json() as {sessionId:string;mode?:string;opening?:boolean}
   if(!str(data?.sessionId)||(!str(data.mode)&&data.opening!==true))return new Response(null,{status:400})
   if(data.sessionId===session)options.onMode(str(data.mode))
   else if(data.opening===true||opening?.sessionId===data.sessionId)opening={sessionId:data.sessionId,mode:str(data.mode)}
   return new Response(null,{status:204})
  }
  if(options?.onSteering&&request.method==='POST'&&url.pathname===path+'/steering'){
   const data=await request.json() as {sessionId:string;supported:boolean}
   if(!str(data?.sessionId)||typeof data.supported!=='boolean')return new Response(null,{status:400})
   if(data.sessionId===session)options.onSteering(data.supported)
   else openingSteering={sessionId:data.sessionId,supported:data.supported}
   return new Response(null,{status:204})
  }
  if(request.method==='POST'&&url.pathname===path+'/prompt'){
   const data=await request.json() as {sessionId:string;text?:string}
   const text=str(data?.text)
   if(!str(data?.sessionId)||!text)return new Response(null,{status:400})
   if(data.sessionId===session)options?.onPrompt?.(text,data.sessionId)
   return new Response(null,{status:204})
  }
  if(relay&&url.pathname===relay.path){
   const host=request.headers.get('host')?.toLowerCase(),origin=request.headers.get('origin')?.toLowerCase()
   if(!host||!relay.hosts.has(host)||origin!==undefined&&!relay.origins.has(origin))return new Response(null,{status:403})
   if(request.method!=='POST')return new Response(null,{status:405,headers:{Allow:'POST'}})
   if(request.headers.get('authorization')!=='Bearer '+relay.token)return new Response(null,{status:401})
   server.timeout(request,0)
   return relayMcp(request,env,options?.cwd)
  }
  if(request.method!=='POST'||url.pathname!==path)return new Response(null,{status:404})
  const data=await request.json() as {sessionId:string;jobs:BackgroundJob[]}
  if(!data||!str(data.sessionId)||!Array.isArray(data.jobs))return new Response(null,{status:400})
  snapshots.delete(data.sessionId)
  snapshots.set(data.sessionId,data.jobs)
  if(snapshots.size>8)snapshots.delete(snapshots.keys().next().value!)
  if(data.sessionId===session)refresh()
  return new Response(null,{status:204})
 }})
 const relay=options?.mcpRelay===false?undefined:createMcpRelay(server.port!)
 env.TERN_ORCH_JOB_SINK='http://127.0.0.1:'+server.port+path
 if(relay){
  env.TERN_ORCH_MCP_URL='http://127.0.0.1:'+server.port+relay.path
  env.TERN_ORCH_MCP_TOKEN=relay.token
 }else{
  delete env.TERN_ORCH_MCP_URL
  delete env.TERN_ORCH_MCP_TOKEN
 }
 return {select(id?:string){
  if(id!==session){
   session=id
   options?.onMode?.(opening?.sessionId===id?opening?.mode:undefined)
   options?.onSteering?.(openingSteering?.sessionId===id&&openingSteering?.supported===true)
   if(id){
    opening=undefined
    openingSteering=undefined
   }
  }
  images.select(id)
 },jobs:()=>session?snapshots.get(session)??[]:[],images,close:()=>{images.close();server.stop(true)}}
}

export const outputLimit=8192
const str=(...values:unknown[])=>values.find((value):value is string=>typeof value==='string'&&!!value.trim())
const time=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)?value:undefined
const keyOf=(session:string,kind:string,id:string)=>JSON.stringify([session,kind,id])
const terminalStates=new Set(['completed','complete','done','succeeded','failed','error','stopped','cancelled','canceled','finished','aborted'])

class ClaudeTool{
 private name?:string
 private kind?:string
 private status?:string
 pending?:BackgroundJob
 output?:string
 exited=false
 exitCode?:number
 signal?:string
 update(u:any){
  const meta=u._meta
  this.name=str(meta?.tool_name,meta?.claudeCode?.toolName,u.name)??this.name
  this.kind=u.kind??this.kind
  this.status=u.status??this.status
  if(meta?.terminal_info!=null||meta?.terminal_output!=null)this.output??=''
  const data=meta?.terminal_output?.data
  if(typeof data==='string')this.output=((this.output??'')+data).slice(-outputLimit)
  if(meta?.terminal_exit!==undefined){
   this.exited=true
   const exit=meta.terminal_exit
   if(Number.isInteger(exit?.exit_code))this.exitCode=exit.exit_code
   this.signal=str(exit?.signal)
  }
 }
 get shell(){
  if(!this.name)return this.kind==='execute'
  if(/^exec_command$/i.test(this.name))return this.kind!=='read'&&this.kind!=='search'
  return this.name==='Monitor'||/^(bash|powershell|shell|local_shell|run_shell_command|run_command)$/i.test(this.name)
 }
 get openTerminal(){return this.output!==undefined&&!this.exited&&this.shell}
 get detached(){return this.status==='completed'&&this.openTerminal}
}

export class BackgroundJobs{
 private jobs=new Map<string,BackgroundJob>()
 private candidates=new Map<string,BackgroundJob>()
 private readonly claudeTools?:Map<string,ClaudeTool>
 constructor(claudeWorker=false){
  if(claudeWorker)this.claudeTools=new Map()
 }
 get hasDetached(){
  if(this.claudeTools)for(const tool of this.claudeTools.values())if(tool.detached)return true
  return false
 }
 terminalExited(session:string,id:string){
  const tool=this.claudeTools?.get(keyOf(session,'tool_call',id))
  return tool?.shell&&tool.exited
 }
 snapshot(){return [...this.jobs.values()]}
 clear(){this.jobs.clear();this.candidates.clear();this.claudeTools?.clear()}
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
    if(job.sessionId!==session||job.kind==='async_task'||seen.has(key)||job.endedAt!=null||this.claudeTools?.get(key)?.detached)continue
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
  const key=keyOf(session,kind,id)
  let tool=this.claudeTools?.get(key)
  if(this.claudeTools&&kind==='tool_call'){
   if(!tool){
    tool=new ClaudeTool()
    this.claudeTools.set(key,tool)
   }
   tool.update(u)
  }
  const detached=tool?.detached
  const visible=this.jobs.has(key)||listed||!!detached
  const old=this.jobs.get(key)??this.candidates.get(key)??tool?.pending
  if(tool)tool.pending=undefined
  const raw=u.command??u.rawInput?.command??u.rawInput?.cmd??u.rawInput?.CommandLine
  const source=Array.isArray(raw)?raw.join(' '):str(raw)
  const command=(source&&Array.isArray(u.args)?[source,...u.args].join(' '):source)?.slice(0,2048)??old?.command
  const code=u.exitStatus?.exitCode??u.exitCode??u.rawOutput?.exitCode??u.rawOutput?.exit_code
  const exit=tool?.shell&&tool.exited?tool:undefined
  const exitCode=detached?undefined:exit?exit.exitCode:Number.isInteger(code)?code:old?.exitCode
  const state=u.state?.state??u.state??u.status
  const ended=exit||u.exitStatus!=null||exitCode!=null||terminalStates.has(state)||time(u.endedAt)!=null
  const status:BackgroundJob['status']=detached?'running':ended
   ?exitCode||state==='failed'||state==='error'?'failed':u.exitStatus?.signal||exit?.signal||['stopped','cancelled','canceled','aborted'].includes(state)?'stopped':'done'
   :old?.endedAt!=null&&!(old.status==='unlisted'&&listed)?old.status
   :state==='paused'||((!state||state==='progress')&&old?.status==='paused')?'paused':'running'
  const content=Array.isArray(u.content)?u.content.map((part:any)=>str(part?.content?.text,part?.text)??'').join(''):u.content?.text
  const output=typeof u.delta==='string'?(old?.output??'')+u.delta
   :str(u.output,u.output?.text,u.rawOutput?.output,u.rawOutput?.stdout,u.rawOutput,u.summary,u.message,content)??old?.output??''
  const job:BackgroundJob={sessionId:session,id,kind,command,exitCode,status,cancellable:false,
   label:(str(u.label,u.title,u.name,u.description)??(old?.label!==id?old?.label:undefined)??command??id).slice(0,200),
   cwd:str(u.cwd,u.rawInput?.cwd)??old?.cwd,startedAt:time(u.startedAt)??old?.startedAt??now,
   endedAt:status==='running'||status==='paused'?undefined:time(u.endedAt)??old?.endedAt??now,
   output:tool?.shell&&tool.output!==undefined?tool.output:output.slice(-outputLimit)}
  const dest=visible?this.jobs:this.candidates
  this.candidates.delete(key)
  dest.set(key,job)
  if(dest.size>64){
   const oldest=[...dest].find(([,j])=>!visible||j.endedAt!=null)
   if(oldest){
    dest.delete(oldest[0])
    const evicted=this.claudeTools?.get(oldest[0])
    if(evicted?.openTerminal)evicted.pending=oldest[1]
    else this.claudeTools?.delete(oldest[0])
   }
  }
  return visible
 }
}
