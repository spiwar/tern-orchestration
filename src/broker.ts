import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {join,dirname} from 'node:path'
import {Store} from './db'
import {compactWake,fallbackWake,workerPreamble} from './preamble'
import {createWorktree,removeWorktree} from './worktree'
import type {AgentCatalogEntry,DelegateInput,DispatchRecord,HandoffInput,HandoffTurn,PermissionMode,ReportDoneInput,ToolEvent,ToolUpdate,TranscriptEntry,TrayWorkerSnapshot,WakeRecord,WorkerOutcome,WorkerRecord,WorkerView} from './types'
import {normalizePermissionMode,now,rid} from './types'
import {fileURLToPath} from 'node:url'
import {AcpWorkerRuntime,commandInput,isAllowOption,permissionOptions,permissionResult,type RuntimeHooks,type RuntimeStartOptions} from './acp-runtime'
import {discoverAgents,effortsForAgent,handoffAgents} from './agent-registry'
import {matchCatalogModel,ModelUnavailableError,probeAgentCatalog,unavailableModel} from './agent-catalog'
import {buildHandoffPacket,captureGitSnapshot} from './handoff'

export interface RuntimeLike{start(d:DispatchRecord,prompt:string):Promise<void>;stop():Promise<void>;cancel?():Promise<void>;steer?(prompt:string):Promise<boolean>;supportsSteer?:boolean;sessionId?:string}
export type RuntimeFactory=(w:WorkerRecord,h:RuntimeHooks,o:RuntimeStartOptions)=>RuntimeLike
export interface BrokerOpts{dataDir:string;port?:number;token?:string;quietGraceMs?:number;runtimeFactory?:RuntimeFactory;cliPath?:string;bunExe?:string;settingsPath?:string}
interface WaitInput{worker_ids?:string[];mode?:'all'|'any';timeout_ms?:number;pane?:string;window_key?:string}
type FinishResult={status:WorkerOutcome}&Partial<WorkerRecord>
interface FinishListener{resolve:(result:FinishResult)=>void;suppressWake:boolean}
const defaultCliPath=fileURLToPath(new URL('./cli.ts',import.meta.url))
const defaultFactory:RuntimeFactory=(w,h,o)=>new AcpWorkerRuntime(w,h,o)
const workerCompletion='Completion will wake this chat automatically — do not poll; continue other work or end your turn.'
function json(x:any,init:ResponseInit={}){return new Response(JSON.stringify(x),{...init,headers:{'content-type':'application/json',...(init.headers||{})}})}
async function body(req:Request){try{return await req.json()}catch{return{}}}
function shortName(task:string,explicit?:string){return(explicit??task).replace(/[\r\n]+/g,' ').replace(/\s+/g,' ').trim().slice(0,24)||'worker'}
function cliPath(opts:BrokerOpts){return opts.cliPath??defaultCliPath}
function cleanTail(text:string,limit:number){
 text=text.trim()
 if(text.length<=limit)return text
 const start=text.length-limit,tail=text.slice(start).replace(/^[\uDC00-\uDFFF]/,'')
 const boundary=tail.search(/\s/)
 return (!/\s/.test(text[start-1])&&boundary>=0?tail.slice(boundary):tail).trimStart()
}
function jsonBytes(value:unknown){return Buffer.byteLength(JSON.stringify(value))}
function fitText(text:string,budget:number,tail=false){
 if(jsonBytes(text)-2<=budget)return text
 const slice=(length:number)=>tail
  ?text.slice(text.length-length).replace(/^[\uDC00-\uDFFF]/,'')
  :text.slice(0,length).replace(/[\uD800-\uDBFF]$/,'')
 let min=0,max=Math.min(text.length,budget)
 while(min<max){
  const length=Math.ceil((min+max)/2)
  if(jsonBytes(slice(length))-2<=budget)min=length
  else max=length-1
 }
 return slice(min)
}
function toolRow(e:ToolEvent){return{label:fitText(e.label,50),state:e.state,target:e.target?fitText(e.target,80):null}}
function ompWorker(w:WorkerRecord){
 return {
  name:w.name,agent:w.agent,model:w.executedModel??w.model,effort:w.executedEffort??w.effort,status:w.status,
  elapsedMs:(w.settledAt??now())-(w.startedAt??w.createdAt),toolCount:w.toolCount,summary:w.summary??w.error,
 }
}
function mergeTranscript(entries:TranscriptEntry[],tools?:ToolEvent[]){
 const timeline=tools?[...tools,...entries].sort((a,b)=>('t0'in a?a.t0:a.createdAt)-('t0'in b?b.t0:b.createdAt)):entries
 const blocks:TranscriptEntry[]=[]
 let previous:TranscriptEntry|undefined
 for(const entry of timeline){
  if('t0'in entry){previous=undefined;continue}
  if((entry.kind==='message'||entry.kind==='thought')&&previous?.kind===entry.kind&&previous.dispatchId===entry.dispatchId)previous.text+=entry.text
  else{previous={...entry};blocks.push(previous)}
 }
 return blocks
}

export class Broker implements RuntimeHooks{
 store:Store; server?:ReturnType<typeof Bun.serve>; token:string; url=''
 runtimes=new Map<string,RuntimeLike>(); questions=new Map<string,(x:string)=>void>()
 traySubs=new Map<string,Set<(x:any)=>void>>(); winSubs=new Map<string,Set<(x:any)=>void>>()
 ompSubs=new Map<string,Set<(x:any)=>void>>()
 reported=new Set<string>(); waitingDispatches=new Set<string>(); generations=new Map<string,number>(); timers=new Set<ReturnType<typeof setTimeout>>(); closed=false
 private dirtyWorkers=new Set<string>()
 private inFlight=new Map<string,Promise<void>>()
 private draining=new Set<string>()
 private interrupting=new Set<string>()
 private finishes=new Map<string,Set<FinishListener>>()
 private transcriptCaptures=new Map<string,(x:{turns?:HandoffTurn[];cwd?:string;sourceAgent?:string})=>void>()
 private paneModes=new Map<string,PermissionMode>()
 private handoffLaunches=new Map<string,(x:{ok:boolean;targetPane?:string;targetWindowKey?:string;error?:string})=>void>()
 private shutdown=new AbortController()
 private catalogProbes=new Map<string,Promise<void>>()
 constructor(public opts:BrokerOpts,store?:Store){mkdirSync(opts.dataDir,{recursive:true});this.store=store??new Store(join(opts.dataDir,'orch.sqlite'));this.token=opts.token??crypto.randomUUID().replaceAll('-','')+crypto.randomUUID().replaceAll('-','')}
 async start(){
  if(this.server)return this
  this.server=Bun.serve({hostname:'127.0.0.1',port:this.opts.port??0,fetch:(r,s)=>this.fetch(r,s)})
  this.url=`http://127.0.0.1:${this.server.port}`
  writeFileSync(join(this.opts.dataDir,'broker.json'),JSON.stringify({url:this.url,token:this.token},null,2))
  for(const worker of this.store.workers(undefined,true)){
   if(!this.store.queuedWorkerMessages(worker.id).length)continue
   for(const dispatch of this.store.dispatchesFor(worker.id)){
    if(dispatch.status==='running')this.store.finishDispatch(dispatch.id,'stopped')
   }
   this.drainQueuedMessages(worker.id)
  }
  return this
 }
 async stop(){this.closed=true;this.shutdown.abort();for(const t of this.timers)clearTimeout(t);for(const resolve of this.transcriptCaptures.values())resolve({});this.transcriptCaptures.clear();for(const resolve of this.handoffLaunches.values())resolve({ok:false,error:'broker stopped'});this.handoffLaunches.clear();for(const r of this.runtimes.values())await r.stop().catch(()=>{});this.server?.stop();this.store.close()}
 auth(req:Request){return req.headers.get('authorization')===`Bearer ${this.token}`||new URL(req.url).searchParams.get('token')===this.token}
 async fetch(req:Request,server?:Bun.Server<unknown>){
  const u=new URL(req.url);if(!this.auth(req))return json({error:'unauthorized'},{status:401});const p=u.pathname
  if(p==='/api/agents'&&req.method==='GET'){
   const agent=u.searchParams.get('agent')??undefined
   if(u.searchParams.get('refresh')==='1')await this.warmCatalog(agent)
   return json(this.listAgents(agent))
  }
  if(p==='/api/delegate'&&req.method==='POST'){
   server?.timeout(req,0)
   try{
    const result=await this.delegate(await body(req))
    const worker=u.searchParams.get('worker')==='1'?this.store.worker(result.worker_id):undefined
    return json(worker?{...result,worker:ompWorker(worker)}:result)
   }
   catch(error){if(error instanceof ModelUnavailableError)return json({error:error.message},{status:400});throw error}
  }
  if(p==='/api/handoff/options'&&req.method==='GET'){
   const agent=u.searchParams.get('agent')??undefined
   const cached=agent?this.store.agentCatalog(agent)[0]:undefined
   const recent_models=this.store.recentModels(agent)
   const seen=new Set(recent_models.map(row=>row.model.toLowerCase()))
   if(cached)for(const model of cached.models)if(!seen.has(model.id.toLowerCase()))recent_models.push({agent:cached.agentId,model:model.id})
   return json({
    agents:handoffAgents({settingsPath:this.opts.settingsPath}),recent_models,
    efforts:cached?.efforts??(agent?effortsForAgent(agent):undefined),
   })
  }
  if(p==='/api/handoff'&&req.method==='POST'){
   server?.timeout(req,0)
   try{return json(await this.handoffSession(await body(req)))}
   catch(e){return json({error:e instanceof Error?e.message:String(e)},{status:400})}
  }
  const hm=p.match(/^\/api\/handoffs\/([^/]+)\/(\w+)$/)
  if(hm){
   const[,id,act]=hm
   if(act==='read'&&req.method==='GET')return json(this.readHandoff(id,Number(u.searchParams.get('offset')??0)))
   if(act==='launched'&&req.method==='POST'){
    const b=await body(req)
    const resolve=b.request_id===id&&this.handoffLaunches.get(id)
    if(resolve){this.handoffLaunches.delete(id);resolve({ok:b.ok===true,targetPane:b.target_pane!=null?String(b.target_pane):undefined,targetWindowKey:b.window_key!=null?String(b.window_key):undefined,error:b.error})}
    return json({ok:true})
   }
  }
  const paneMode=p.match(/^\/api\/panes\/([^/]+)\/mode$/)
  if(paneMode&&req.method==='POST'){
   const mode=normalizePermissionMode((await body(req))?.mode)
   if(!mode)return json({error:'invalid permission mode'},{status:400})
   this.paneModes.set(decodeURIComponent(paneMode[1]),mode)
   return json({ok:true})
  }
  const pm=p.match(/^\/api\/panes\/([^/]+)\/transcript$/)
  if(pm&&req.method==='POST'){
   const b=await body(req)
   const resolve=b.request_id&&this.transcriptCaptures.get(String(b.request_id))
   if(resolve){this.transcriptCaptures.delete(String(b.request_id));resolve({turns:Array.isArray(b.turns)?b.turns:undefined,cwd:typeof b.cwd==='string'?b.cwd:undefined,sourceAgent:typeof b.source_agent==='string'?b.source_agent:undefined})}
   return json({ok:true})
  }
  if(p==='/api/wait'&&req.method==='POST'){
   server?.timeout(req,0)
   const input=await body(req)
   if(!input||(input.worker_ids!==undefined&&(!Array.isArray(input.worker_ids)||input.worker_ids.some((id:unknown)=>typeof id!=='string'))))return json({error:'worker_ids must be an array of strings'},{status:400})
   return json(await this.waitForWorkers(input,req.signal))
  }
  if(p==='/api/worker/report'&&req.method==='POST'){const b=await body(req);return json(this.reportDone(b.worker_id,b.dispatch_id,b.report))}
  if(p==='/api/worker/progress'&&req.method==='POST'){const b=await body(req);return json(this.progress(b.worker_id,b.dispatch_id,b))}
  if(p==='/api/worker/ask'&&req.method==='POST'){const b=await body(req);return json({answer:await this.askCoordinator(b.worker_id,b.dispatch_id,b.question,b.options)})}
  const m=p.match(/^\/api\/workers\/([^/]+)\/(\w+)$/)
  if(m){const[,id,act]=m;const b=req.method==='POST'?await body(req):{}
   if(act==='stop')return json(await this.stopWorker(id,b))
   if(act==='dismiss')return json(this.dismissWorker(id))
   if(act==='followup'){
    const result=await this.sendToWorker(id,b.task??'',b.mode??'queue')
    return json(result,{status:'error'in result&&result.error==='unknown worker'?404:200})
   }
   if(act==='read')return json(this.readWorker(id,Number(u.searchParams.get('offset')??b.offset??0),u.searchParams.get('view')??b.view??'summary'))
   if(act==='view'&&req.method==='GET'){
    const view=this.workerView(id)
    return view?json(view):json({error:'unknown worker'},{status:404})
   }
   if(act==='reply')return json(this.replyToWorker(b.question_id,b.answer??''))
  }
  if(p==='/tray/stream'){
   server?.timeout(req,0)
   const pane=u.searchParams.get('pane')??''
   return this.stream(this.traySubs,pane,()=>({type:'snapshot',workers:this.traySnapshot(pane)}))
  }
  if(p==='/window/stream'){
   server?.timeout(req,0)
   const windowKey=u.searchParams.get('windowKey')??''
   return this.stream(this.winSubs,windowKey,()=>({type:'snapshot',workers:this.statusSnapshot(),wakes:this.store.pendingWakes(windowKey).filter(wake=>!this.ompSubs.get(wake.pane)?.size)}))
  }
  if(p==='/omp/stream'&&req.method==='GET'){
   const pane=u.searchParams.get('pane')
   if(!pane)return json({error:'pane is required'},{status:400})
   server?.timeout(req,0)
   return this.stream(this.ompSubs,pane,()=>{
    const wakes=this.store.pendingWakesForPane(pane)
    for(const wake of wakes)this.emitMap(this.winSubs,wake.windowKey,{type:'cancel_wake',wake:{id:wake.id,pane}})
    return{type:'snapshot',workers:this.traySnapshot(pane),wakes}
   })
  }
  if(p==='/window/event'&&req.method==='POST'){const x=await body(req);this.windowEvent(x);return json({ok:true})}
  if(p==='/status')return json({
   workers:this.store.workers(undefined,true),
   available_agents:discoverAgents({settingsPath:this.opts.settingsPath}).map(({env,...agent})=>agent),
   windowSubscribers:[...this.winSubs.values()].reduce((total,subs)=>total+subs.size,0),
   traySubscribers:[...this.traySubs.values()].reduce((total,subs)=>total+subs.size,0)
  })
  return json({error:'not found'},{status:404})
 }
 windowEvent(x:any){
  if(x.kind==='pane_closed'&&x.ev?.pane!=null)this.paneModes.delete(String(x.ev.pane))
  const ids=x.ev?.wake_ids??(x.ev?.wake_id?[x.ev.wake_id]:[])
  if(x.kind==='wake_delivered')for(const id of ids)this.store.markWake(id,'delivered',x.ev?.pane!=null?String(x.ev.pane):undefined)
  if(x.kind==='wake_failed')for(const id of ids)this.store.markWake(id,'cancelled')
 }
 stream(map:Map<string,Set<(x:any)=>void>>,key:string,initial:()=>any){
  let closed=false,ping:any,send:(x:any)=>void=()=>{}
  const subs=map.get(key)??new Set();map.set(key,subs)
  const rs=new ReadableStream({start:c=>{send=x=>{if(!closed)c.enqueue(new TextEncoder().encode(JSON.stringify(x)+'\n'))};subs.add(send);send(initial());ping=setInterval(()=>send({type:'ping'}),10000)},cancel:()=>{closed=true;clearInterval(ping);subs.delete(send)}})
  return new Response(rs,{headers:{'content-type':'application/x-ndjson'}})
 }
 emitMap(map:Map<string,Set<(x:any)=>void>>,key:string,x:any){for(const f of map.get(key)??[])f(x)}
 broadcastWin(x:any){for(const subs of this.winSubs.values())for(const f of subs)f(x)}
 private agentSpecs(agent?:string){return discoverAgents({settingsPath:this.opts.settingsPath}).filter(spec=>!agent||spec.id.toLowerCase()===agent.toLowerCase())}
 async warmCatalog(agent?:string){
  await Promise.all(this.agentSpecs(agent).filter(spec=>spec.ready).map(spec=>{
   const id=spec.id.toLowerCase(),pending=this.catalogProbes.get(id)
   if(pending)return pending
   const updatedAt=now()
   const probe=probeAgentCatalog(spec,{signal:this.shutdown.signal}).then(entry=>this.catalog({...entry,updatedAt}),()=>{}).finally(()=>this.catalogProbes.delete(id))
   this.catalogProbes.set(id,probe)
   return probe
  }))
 }
 listAgents(agent?:string){
  const catalog=new Map(this.store.agentCatalog(agent).map(entry=>[entry.agentId,entry]))
  return {
   available_agents:this.agentSpecs(agent).map(({id,name,source,ready})=>{
    const entry=catalog.get(id.toLowerCase())
    return {id,name,source,ready,...(entry?{models:entry.models.slice(0,25),efforts:entry.efforts}:{})}
   }),
   workers:this.store.agentWorkers().map(w=>({
    id:w.id,name:w.name,agent:w.agent,status:w.status,model:w.model??undefined,effort:w.effort??undefined,mode:w.mode,
    tool_count:w.toolCount,elapsed_ms:(w.settledAt??now())-(w.startedAt??w.createdAt),summary:w.summary?.slice(0,160),
   })),
  }
 }
 catalog(entry:AgentCatalogEntry){if(!this.closed)this.store.putAgentCatalog(entry)}
 private modelMatches(model:string){
  return this.store.agentCatalog().flatMap(({agentId,models})=>{
   const match=matchCatalogModel(model,models)
   return match?[{agentId,model:match}]:[]
  })
 }
 findModelSuggestion(model:string,agent:string){
  const matches=this.modelMatches(model).filter(match=>match.agentId!==agent.toLowerCase())
  const ready=new Set(this.agentSpecs().filter(spec=>spec.ready).map(spec=>spec.id.toLowerCase()))
  return matches.find(match=>ready.has(match.agentId))??matches[0]
 }
 statusSnapshot(){return this.store.workers(undefined,false).map(w=>({id:w.id,name:w.name,agent:w.agent,pane:w.pane,status:w.status,model:w.executedModel??w.model,effort:w.executedEffort??w.effort,elapsedMs:(w.settledAt??now())-(w.startedAt??w.createdAt)}))}
 traySnapshot(pane:string):TrayWorkerSnapshot[]{return this.store.workers(pane).map(w=>{const events=this.store.tools(w.id,8).reverse().map(({output,diffs,...event})=>event);return{id:w.id,name:w.name,agent:w.agent,status:w.status,elapsedMs:(w.settledAt??now())-(w.startedAt??w.createdAt),activityAt:w.settledAt??w.startedAt??w.createdAt,toolCount:w.toolCount,doing:w.currentDoing,model:w.executedModel??w.model,effort:w.executedEffort??w.effort,mode:w.currentMode??w.mode,tokens:w.tokens,contextPct:w.contextPct,stats:w.contextPct!=null?`${Math.round(w.contextPct)}%`:w.tokens?`${Math.round(w.tokens/1000)}k tok`:undefined,error:w.error,task:w.task,summary:w.summary,output:w.output,filesModified:w.filesModified,events,planDone:w.plan?.length?w.plan.filter(step=>step.status==='completed').length/w.plan.length:undefined,queuedCount:this.store.queuedWorkerMessages(w.id).length||undefined}})}
 workerView(id:string):WorkerView|undefined{
  const worker=this.store.worker(id)
  if(!worker)return
  const tools=this.store.toolsForView(id)
  return{worker,plan:worker.plan,tools,dispatches:this.store.dispatchesFor(id),transcript:mergeTranscript(this.store.transcriptFor(id),tools),queuedMessages:this.store.queuedWorkerMessages(id)}
 }
 async delegate(input:DelegateInput){if(input.client_request_id){const hit=this.store.getIdempotent(input.client_request_id);if(hit)return{...hit,idempotent_replay:true};const response=await this.delegateInner(input);this.store.putIdempotent(input.client_request_id,response);return response}return this.delegateInner(input)}
 async delegateInner(input:DelegateInput){
  const pane=input.pane??process.env.TERN_PANE??'pane'
  let agent=input.agent??'codex',model=input.model
  if(model){
   if(input.agent===undefined){
    const ready=new Set(this.agentSpecs().filter(spec=>spec.ready).map(spec=>spec.id.toLowerCase()))
    const matches=this.modelMatches(model).filter(match=>ready.has(match.agentId))
    if(matches.length===1)agent=matches[0].agentId
   }
   const models=this.store.agentCatalog(agent)[0]?.models
   if(models?.length){
    const match=matchCatalogModel(model,models)
    if(!match)throw new ModelUnavailableError(unavailableModel(model,agent,models,this.findModelSuggestion(model,agent)))
    model=match.id
   }
  }
  const workerId=rid('w');let cwd=input.cwd??process.cwd(),worktreePath:string|undefined,worktreeBranch:string|undefined
  if(input.isolation==='worktree'){worktreePath=await createWorktree(cwd,workerId);worktreeBranch=`tern-orch-${workerId}`;cwd=worktreePath}
  const requestedOverride=process.env.TERN_ORCH_WORKER_MODE
  const override=normalizePermissionMode(requestedOverride)
  const mode=(override===requestedOverride?override:undefined)
   ??normalizePermissionMode(input.mode)??this.paneModes.get(pane)??'full-access'
  const w=this.store.createWorker({id:workerId,name:shortName(input.task,input.name),windowKey:input.window_key??'',task:input.task,pane,cwd,agent,model,effort:input.effort,mode,status:'queued',worktreePath,worktreeBranch})
  const d=this.store.createDispatch({workerId:w.id,task:input.task,clientRequestId:input.client_request_id})
  if(input.wait){
   const result=await new Promise<FinishResult|undefined>(resolve=>{
    const unsubscribe=this.onFinish(d.id,result=>{clearTimeout(timer);resolve(result)},true)
    const timer=setTimeout(()=>{unsubscribe();resolve(undefined)},input.timeout_ms??30000)
    this.startRuntime(w.id,d.id)
   })
   return result?{worker_id:w.id,dispatch_id:d.id,result}:{worker_id:w.id,dispatch_id:d.id,waiting:true,wake_upgraded:true}
  }
  this.startRuntime(w.id,d.id)
  return{worker_id:w.id,dispatch_id:d.id}
 }
 startRuntime(workerId:string,dispatchId:string){
  const w=this.store.worker(workerId)!,d=this.store.dispatch(dispatchId)!
  this.generations.set(workerId,(this.generations.get(workerId)??0)+1)
  this.store.updateWorker(workerId,{status:'running',startedAt:w.startedAt??now()})
  const {promise,resolve}=Promise.withResolvers<void>()
  this.inFlight.set(workerId,promise.finally(()=>{
   this.inFlight.delete(workerId)
   this.drainQueuedMessages(workerId)
  }))
  this.emitTray(w.pane)
  void this.runPrompt(w,d).finally(resolve)
 }
 private async runPrompt(w:WorkerRecord,d:DispatchRecord){
  try{
   if(this.closed||this.store.activeDispatchFor(w.id)?.id!==d.id)return
   let rt=this.runtimes.get(w.id)
   if(!rt){
    const priorContext=d.followUpOf?this.followUpContext(w,d):undefined
    const ro={brokerJsonPath:join(this.opts.dataDir,'broker.json'),cliPath:cliPath(this.opts),bunExe:this.opts.bunExe??process.execPath,settingsPath:this.opts.settingsPath,catalog:this.store.agentCatalog(w.agent)[0],priorContext}
    rt=this.opts.runtimeFactory?.(w,this,ro)??defaultFactory(w,this,ro)
    this.runtimes.set(w.id,rt)
   }
   await rt.start(d,workerPreamble({workerId:w.id,dispatchId:d.id,task:d.task}))
  }catch(error){this.error(w,d,error instanceof Error?error.message:String(error))}
 }
 private followUpContext(worker:WorkerRecord,dispatch:DispatchRecord){
  const recent=this.store.dispatchesFor(worker.id).filter(d=>d.id!==dispatch.id).slice(-3)
  const entries=this.store.transcriptFor(worker.id)
  return recent.map(d=>{
   const saved=d.id===dispatch.followUpOf?worker.summary:undefined
   const messages=entries.filter(entry=>entry.dispatchId===d.id)
   const result=saved||messages.filter(entry=>entry.kind==='report').at(-1)?.text||messages.filter(entry=>entry.kind==='message').map(entry=>entry.text).join('')
   return `- ${d.status}: ${fitText(d.task,300)}${result?`\n  Result: ${fitText(result,600,true)}`:''}`
  }).join('\n')
 }
 private onFinish(dispatchId:string,resolve:FinishListener['resolve'],suppressWake=false){
  const listeners=this.finishes.get(dispatchId)??new Set<FinishListener>()
  const listener={resolve,suppressWake}
  listeners.add(listener)
  this.finishes.set(dispatchId,listeners)
  if(suppressWake)this.waitingDispatches.add(dispatchId)
  return ()=>{
   listeners.delete(listener)
   if(!listeners.size)this.finishes.delete(dispatchId)
   if(suppressWake&&![...listeners].some(listener=>listener.suppressWake))this.waitingDispatches.delete(dispatchId)
  }
 }
 waitFinish(dispatchId:string){return new Promise<FinishResult>(resolve=>this.onFinish(dispatchId,resolve))}
 waitForWorkers(input:WaitInput,signal?:AbortSignal){
  const abort=signal?AbortSignal.any([signal,this.shutdown.signal]):this.shutdown.signal
  const aborted={completed:false,timed_out:false,workers:[]}
  if(abort.aborted)return Promise.resolve(aborted)
  const pane=input.pane??process.env.TERN_PANE??'pane'
  const ids=[...new Set(input.worker_ids??this.store.agentWorkers(pane,input.window_key).map(w=>w.id))]
  const receipt=(id:string)=>{
   const worker=this.store.worker(id)
   return worker?{worker,wakeIds:new Set(this.store.pendingWakesForWorker(id).map(wake=>wake.id))}:undefined
  }
  const targets=ids.map(id=>{
   const dispatch=this.store.activeDispatchFor(id)
   return{id,dispatch,settled:dispatch?undefined:receipt(id)}
  })
  const active=targets.flatMap(target=>target.dispatch?[{target,dispatch:target.dispatch}]:[])
  let remaining=active.length
  const result=(completed:boolean)=>{
   const workers=targets.map(({id,settled})=>{
    const w=settled?.worker??this.store.worker(id)
    if(!w)return{worker_id:id,error:'unknown worker'}
    if(settled&&w.status!=='queued'&&w.status!=='running')this.deliverWorkerWakes(w,settled.wakeIds)
    return{worker_id:id,name:fitText(w.name,144),status:w.status,summary:w.summary?fitText(w.summary,800):undefined,error:w.error?fitText(w.error,220):undefined,report_path:w.reportPath?fitText(w.reportPath,300):undefined}
   })
   return{completed,timed_out:!completed,workers,...(remaining?{next:'Running workers will wake this chat when they settle. End your turn, or wait again if your harness requires it.'}:{})}
  }
  if(!remaining||(input.mode==='any'&&targets.some(target=>target.settled)))return Promise.resolve(result(true))
  const requestedTimeout=input.timeout_ms??120000
  const timeout=Number.isFinite(requestedTimeout)?Math.max(100,Math.min(300000,requestedTimeout)):120000
  return new Promise<ReturnType<typeof result>>(resolve=>{
   const end=(completed:boolean)=>{
    clearTimeout(timer)
    abort.removeEventListener('abort',onAbort)
    for(const unsubscribe of subscriptions)unsubscribe()
    resolve(abort.aborted?aborted:result(completed))
   }
   const onAbort=()=>end(false)
   const timer=setTimeout(()=>end(false),timeout)
   const subscriptions=active.map(({target,dispatch})=>this.onFinish(dispatch.id,()=>{
    target.settled=receipt(target.id)
    remaining--
    if(input.mode==='any'||!remaining)end(true)
   },true))
   abort.addEventListener('abort',onAbort,{once:true})
  })
 }
 finish(workerId:string,dispatchId:string,status:WorkerOutcome,patch:Partial<WorkerRecord>={}){
  this.store.finishDispatch(dispatchId,status,this.reported.has(dispatchId));this.store.updateWorker(workerId,{status,...patch,settledAt:now()});this.waitingDispatches.delete(dispatchId)
  const listeners=this.finishes.get(dispatchId)
  this.finishes.delete(dispatchId)
  for(const listener of listeners??[])listener.resolve({...patch,status})
  const w=this.store.worker(workerId)!;this.emitTray(w.pane)
 }
 activeOrResolve(workerId:string,dispatchId?:string){
  const active=this.store.activeDispatchFor(workerId)
  if(!active)return{error:'already settled'}as const
  if(!dispatchId||dispatchId===active.id)return{dispatch:active}as const
  const previous=this.store.dispatch(dispatchId)
  if(previous?.workerId===workerId&&previous.status!=='stopped')return{dispatch:active}as const
  return{error:'unknown or mismatched dispatch'}as const
 }
 reportDone(workerId:string,dispatchId:string|undefined,r:Omit<ReportDoneInput,'outcome'>&{outcome:ReportDoneInput['outcome']|'succeeded'}){
  const rr=this.activeOrResolve(workerId,dispatchId);if('error'in rr)return{ok:false,error:rr.error};const d=rr.dispatch,w=this.store.worker(workerId)!
  this.reported.add(d.id);this.generations.set(workerId,(this.generations.get(workerId)??0)+1);this.store.transcript({workerId,dispatchId:d.id,kind:'report',text:r.summary,createdAt:now(),report:{files_modified:r.files_modified,report_path:r.report_path}})
  const outcome=r.outcome==='done'||r.outcome==='succeeded'?'done':r.outcome==='failed'?'failed':'stopped'
  const wasWaiting=this.waitingDispatches.has(d.id);this.finish(workerId,d.id,outcome,{summary:r.summary,reportPath:r.report_path,filesModified:r.files_modified??[],error:outcome==='failed'?r.subject:undefined})
  this.afterTurn(workerId,wasWaiting,()=>this.queueWake(w.pane,'wake_coordinator',compactWake({workerId,outcome,subject:r.subject,summary:r.summary,dispatchId:d.id}),workerId))
  return{ok:true,dispatch_id:d.id}
 }
 promptDone(worker:WorkerRecord,dispatch:DispatchRecord,output:string,stopReason?:string){
  if(this.closed)return
  if(output&&!this.store.transcriptFor(worker.id).some(e=>e.dispatchId===dispatch.id&&e.kind==='message'))this.output(worker.id,dispatch.id,'message',output)
  if(this.store.activeDispatchFor(worker.id)?.id!==dispatch.id)return
  const generation=this.generations.get(worker.id)
  const timer=setTimeout(()=>{
   this.timers.delete(timer)
   if(this.closed||this.generations.get(worker.id)!==generation||this.store.activeDispatchFor(worker.id)?.id!==dispatch.id)return
   const files=this.store.tools(worker.id,100).flatMap(e=>e.files??[])
   const wasWaiting=this.waitingDispatches.has(dispatch.id)
   const error=stopReason==='max_tokens'?'ACP stopped after reaching the token limit (max_tokens).'
    :stopReason==='refusal'?'ACP agent refused the request (refusal).':undefined
   const summary=[error,cleanTail(output,500)].filter(Boolean).join(' ')
   this.finish(worker.id,dispatch.id,error?'failed':'done',{output,filesModified:[...new Set(files)],summary,error})
   const excerpt=[error,cleanTail(output.replace(/\s+/g,' '),280)||'No output captured.'].filter(Boolean).join(' ')
   const live=this.store.worker(worker.id)??worker
   this.afterTurn(worker.id,wasWaiting,()=>this.queueWake(live.pane,'wake_coordinator',fallbackWake({workerId:worker.id,dispatchId:dispatch.id,excerpt}),worker.id))
  },this.opts.quietGraceMs??1500)
  this.timers.add(timer)
 }
 error(worker:WorkerRecord,dispatch:DispatchRecord,error:string){
  if(this.closed||this.store.activeDispatchFor(worker.id)?.id!==dispatch.id)return
  const wasWaiting=this.waitingDispatches.has(dispatch.id)
  this.finish(worker.id,dispatch.id,'failed',{error})
  const live=this.store.worker(worker.id)??worker
  this.afterTurn(worker.id,wasWaiting,()=>this.queueWake(live.pane,'wake_coordinator',compactWake({workerId:worker.id,outcome:'failed',subject:error,summary:'',dispatchId:dispatch.id}),worker.id))
 }
 private afterTurn(workerId:string,wasWaiting:boolean,wake:()=>void){
  if(this.store.queuedWorkerMessages(workerId).length)this.drainQueuedMessages(workerId)
  else if(!wasWaiting)wake()
 }
 tool(workerId:string,e:Omit<ToolUpdate,'workerId'>){
  if(this.closed)return
  const w=this.store.worker(workerId)
  if(!w)return
  const {inserted,event}=this.store.upsertTool({...e,workerId})
  const target=event.target&&!event.label.includes(event.target)?event.target:undefined
  const currentDoing=[event.label,target].filter(Boolean).join(' ')||w.currentDoing
  this.store.updateWorker(workerId,{toolCount:w.toolCount+(inserted?1:0),currentDoing})
  this.emitTray(w.pane)
 }
 output(workerId:string,dispatchId:string,kind:'message'|'thought'|'system',text:string){
  if(!dispatchId||!text||this.closed)return
  this.store.transcript({workerId,dispatchId,kind,text,createdAt:now()})
  this.workerDirty(workerId)
 }
 private workerDirty(workerId:string){
  if(this.dirtyWorkers.has(workerId))return
  this.dirtyWorkers.add(workerId)
  const timer=setTimeout(()=>{
   this.timers.delete(timer)
   this.dirtyWorkers.delete(workerId)
   const worker=this.store.worker(workerId)
   if(worker)this.emitMap(this.traySubs,worker.pane,{type:'worker_dirty',workerId})
  },150)
  this.timers.add(timer)
 }
 usage(workerId:string,u:{tokens?:number;contextPct?:number}){if(!this.closed){this.store.updateWorker(workerId,u);this.workerDirty(workerId)}}
 sessionReady(workerId:string,x:Parameters<NonNullable<RuntimeHooks['sessionReady']>>[1]){
  if(this.closed||!Object.keys(x).length)return
  const w=this.store.updateWorker(workerId,x)
  this.emitTray(w.pane)
 }
 progress(workerId:string,dispatchId:string|undefined,b:any){const rr=this.activeOrResolve(workerId,dispatchId);if('error'in rr)return{ok:false,error:rr.error};this.store.updateWorker(workerId,{currentDoing:String(b.text??b.doing??'progress')});return{ok:true,dispatch_id:rr.dispatch.id}}
 async permission(worker:WorkerRecord,dispatch:DispatchRecord,request:any){
  const tool=request.params?.toolCall
  const input=tool?.rawInput
  const command=commandInput(input)
  const paths=tool?.locations?.map((location:{path?:string})=>location.path).filter(Boolean).join(', ')
  const detail=paths||(Array.isArray(command)?command.join(' '):command)||input?.file_path||input?.path
  const description=String(tool?.title||'Tool action').replace(/\s+/g,' ').trim().slice(0,180)
  const context=detail?' ('+String(detail).replace(/\s+/g,' ').trim().slice(0,240)+')':''
  const options=permissionOptions(request)
  const choices=options.map(({id,name,kind})=>name?name+' ['+id+']':kind&&kind!==id?kind+' ['+id+']':id)
  const answer=(await this.askCoordinator(worker.id,dispatch.id,'Permission requested: '+description+context,[...choices,'deny'])).trim()
  const option=options.find((o,i)=>o.id===answer||o.name===answer||choices[i]===answer)
  if(/^(deny|cancel|reject)\b/i.test(answer)||answer.startsWith('error:')||/^(reject|deny|cancel)/i.test(option?.kind??option?.id??''))return permissionResult()
  return permissionResult((option??options.find(isAllowOption))?.id)
 }
 askCoordinator(workerId:string,dispatchId:string|undefined,question:string,options?:string[]){
  const rr=this.activeOrResolve(workerId,dispatchId);if('error'in rr)return Promise.resolve(`error: ${rr.error}`);const d=rr.dispatch,q=this.store.question({workerId,dispatchId:d.id,question,options});const w=this.store.worker(workerId)!
  const choices=options?.length?' Options: '+options.join(', ')+'.':''
  const answer=new Promise<string>(resolve=>this.questions.set(q.id,resolve))
  this.queueWake(w.pane,'wake_coordinator',`Worker ${workerId} asks: ${question.slice(0,500)}${choices} Use reply_to_worker("${q.id}", answer).`,workerId)
  return answer
 }
 replyToWorker(questionId:string,answer:string){this.store.answerQuestion(questionId,answer);this.questions.get(questionId)?.(answer);this.questions.delete(questionId);return{ok:true}}
 async sendToWorker(workerId:string,task:string,mode:'queue'|'steer'|'interrupt'='queue'){
  const worker=this.store.worker(workerId)
  if(!worker)return{error:'unknown worker'}
  const rt=this.runtimes.get(workerId)
  const busy=this.workerBusy(workerId)
  let steerFallback=false
  if(mode==='steer'&&busy){
   if(!this.interrupting.has(workerId)&&rt?.supportsSteer&&rt.steer){
    const active=this.store.activeDispatchFor(workerId)??this.store.dispatchesFor(workerId).at(-1)
    let steered=false
    try{steered=await rt.steer(task)}catch{}
    if(this.closed)return{error:'broker stopped'}
    if(steered){
     if(active)this.output(workerId,active.id,'system',`Steer sent to worker:\n\n${task}`)
     else this.workerDirty(workerId)
     return{worker_id:workerId,dispatch_id:active?.id,delivery:'steered' as const,reused_session:true,next:workerCompletion}
    }
   }
   steerFallback=true
  }
  if(mode==='interrupt'){
   const message=this.store.enqueueWorkerMessage(workerId,task)
   this.emitTray(worker.pane)
   this.workerDirty(workerId)
   if(this.interrupting.has(workerId))return this.queuedReceipt(workerId,message.id)
   return busy?this.interruptWorker(workerId,message.id):this.deliverQueued(workerId,message.id,false)
  }
  if(this.workerBusy(workerId)){
   const message=this.store.enqueueWorkerMessage(workerId,task)
   this.emitTray(worker.pane)
   this.workerDirty(workerId)
   return this.queuedReceipt(workerId,message.id,steerFallback)
  }
  const dispatch=this.drainQueuedMessages(workerId,task)!
  return{worker_id:workerId,dispatch_id:dispatch.id,delivery:'started' as const,reused_session:true,next:workerCompletion}
 }
 private workerBusy(workerId:string){
  return this.interrupting.has(workerId)||this.inFlight.has(workerId)||!!this.store.activeDispatchFor(workerId)
 }
 private queuedReceipt(workerId:string,messageId:string,steerFallback=false){
  return{worker_id:workerId,message_id:messageId,delivery:'queued' as const,queued_count:this.store.queuedWorkerMessages(workerId).length,reused_session:true,
   ...(steerFallback?{steer_fallback:true}:{}),next:'Queued for this worker. All queued messages will coalesce into its next turn automatically — do not poll; continue other work or end your turn.'}
 }
 private async interruptWorker(workerId:string,messageId:string){
  const turn=this.inFlight.get(workerId),active=this.store.activeDispatchFor(workerId)
  this.interrupting.add(workerId)
  try{
   this.generations.set(workerId,(this.generations.get(workerId)??0)+1)
   if(active)this.finish(workerId,active.id,'stopped')
   try{await this.runtimes.get(workerId)?.cancel?.()}catch{}
   if(turn){
    let timer:ReturnType<typeof setTimeout>|undefined
    try{await Promise.race([turn.catch(()=>{}),new Promise<void>(resolve=>{timer=setTimeout(resolve,3000)})])}
    finally{clearTimeout(timer)}
   }
  }finally{this.interrupting.delete(workerId)}
  return this.deliverQueued(workerId,messageId,true)
 }
 private deliverQueued(workerId:string,messageId:string,interrupted:boolean){
  if(this.closed)return{error:'broker stopped'}
  const pending=this.store.queuedWorkerMessages(workerId).some(message=>message.id===messageId)
  const dispatch=this.drainQueuedMessages(workerId)
  if(!pending)return{error:'follow-up cancelled'}
  if(!dispatch)return this.queuedReceipt(workerId,messageId)
  return{worker_id:workerId,dispatch_id:dispatch.id,delivery:interrupted?'interrupted' as const:'started' as const,reused_session:true,next:workerCompletion}
 }
 private drainQueuedMessages(workerId:string,task?:string){
  if(this.closed||this.draining.has(workerId)||this.workerBusy(workerId))return
  this.draining.add(workerId)
  try{
   const dispatch=this.store.db.transaction(()=>{
    const tasks=this.store.queuedWorkerMessages(workerId).map(message=>message.task)
    if(task!==undefined)tasks.push(task)
    if(!tasks.length)return
    const instruction=tasks.length===1?tasks[0]:`Follow-up instructions queued while you were working:\n\n${tasks.map((text,index)=>`${index+1}. ${text}`).join('\n\n')}`
    const prev=this.store.dispatchesFor(workerId).at(-1)
    const d=this.store.createDispatch({workerId,task:instruction,followUpOf:prev?.id})
    this.store.claimQueuedWorkerMessages(workerId,d.id)
    this.store.updateWorker(workerId,{status:'running',settledAt:undefined,output:undefined,error:undefined})
    return d
   }).immediate()
   if(dispatch){
    this.startRuntime(workerId,dispatch.id)
    this.workerDirty(workerId)
   }
   return dispatch
  }finally{this.draining.delete(workerId)}
 }
 async stopWorker(id:string,opts:{close?:boolean;removeWorktree?:boolean}|boolean=false){
  const o=typeof opts==='boolean'?{close:opts}:opts,w=this.store.worker(id)
  if(!w)return{ok:false}
  const active=this.store.activeDispatchFor(id),rt=this.runtimes.get(id)
  const cancelled=this.store.cancelQueuedWorkerMessages(id)
  if(active){
   this.generations.set(id,(this.generations.get(id)??0)+1)
   for(const dispatch of this.store.dispatchesFor(id)){
    if(dispatch.status==='running'&&dispatch.id!==active.id)this.finish(id,dispatch.id,'stopped')
   }
   this.finish(id,active.id,'stopped')
  }
  if(cancelled){
   if(!active){this.store.updateWorker(id,{status:'stopped',settledAt:now()});this.emitTray(w.pane)}
   this.workerDirty(id)
  }
  if(o.close){
   this.runtimes.delete(id)
   await rt?.stop()
  }else if(active||this.inFlight.has(id))await rt?.cancel?.()
  if(o.removeWorktree&&w.worktreePath)await removeWorktree(w.cwd,w.worktreePath).catch(()=>{})
  return{ok:true}
 }
 dismissWorker(id:string){this.store.updateWorker(id,{dismissed:true});const w=this.store.worker(id)!;this.emitTray(w.pane);return{ok:true}}
 private deliverWorkerWakes(w:WorkerRecord,wakeIds?:Set<string>){
  for(const wake of this.store.pendingWakesForWorker(w.id)){
   if(wakeIds&&!wakeIds.has(wake.id))continue
   this.store.markWake(wake.id,'delivered')
   const event={type:'cancel_wake',wake:{id:wake.id,pane:wake.pane}}
   if(this.ompSubs.get(w.pane)?.size)this.emitMap(this.ompSubs,w.pane,event)
   else this.queueWindow(w,event)
  }
 }
 readWorker(id:string,offset=0,view='summary'){
  const w=this.store.worker(id);if(!w)return{error:'unknown worker'}
  if(!['summary','transcript','tools'].includes(view))return{error:'unknown worker view'}
  this.deliverWorkerWakes(w)
  offset=Number.isFinite(offset)?Math.max(0,Math.trunc(offset)):0
  if(view==='transcript'){
   const transcript=mergeTranscript(this.store.transcriptFor(id)).map(entry=>'['+entry.kind+'] '+entry.text.trim()).join('\n')
   const text=fitText(transcript.slice(offset,offset+5500).replace(/[\uD800-\uDBFF]$/,''),6300)
   const next_offset=offset+text.length
   return{worker_id:id,view,text,offset,next_offset,has_more:next_offset<transcript.length,total_chars:transcript.length}
  }
  if(view==='tools'){
   const events=this.store.tools(id,-1),tools:ReturnType<typeof toolRow>[]=[]
   let budget=6200
   for(let i=offset;i<events.length;i++){
    const row=toolRow(events[i])
    budget-=jsonBytes(row)+1
    if(budget<0)break
    tools.push(row)
   }
   const next_offset=offset+tools.length
   return{worker_id:id,view,tools,offset,next_offset,has_more:next_offset<events.length,total:events.length}
  }
  const dispatchId=this.store.dispatchesFor(id).at(-1)?.id
  const output=w.output??this.store.transcriptFor(id).filter(e=>e.kind==='message'&&e.dispatchId===dispatchId).map(e=>e.text).join('')
  const output_excerpt=cleanTail(output,fitText(output.trim(),2000,true).length)
  const has_more_output=output.length>output_excerpt.length
  const files_modified:string[]=[]
  let fileBudget=480
  for(const file of w.filesModified){
   const size=jsonBytes(file)+1
   if(size>fileBudget)continue
   files_modified.push(file)
   fileBudget-=size
  }
  return{
   worker_id:id,name:fitText(w.name,144),agent:w.agent,status:w.status,
   model:fitText(w.executedModel??w.model??'',96)||null,effort:fitText(w.executedEffort??w.effort??'',40)||null,
   mode:w.mode,elapsed_ms:(w.settledAt??now())-(w.startedAt??w.createdAt),tool_count:w.toolCount,
   tokens:w.tokens??null,context_pct:w.contextPct??null,
   summary:w.summary?fitText(w.summary,800):null,report_path:w.reportPath?fitText(w.reportPath,300):null,
   files_modified,error:w.error?fitText(w.error,220):null,recent_tools:this.store.tools(id,10).map(toolRow),
   output_excerpt,total_output_chars:output.length,has_more_output,
   worker:{id},has_more:has_more_output,total_bytes:Buffer.byteLength(output)
  }
 }
 queueWindow(w:WorkerRecord,x:any){const exact=this.winSubs.get(w.windowKey);if(exact?.size)for(const f of exact)f(x);else this.broadcastWin(x)}
 private requestCapture(send:(requestId:string)=>void,timeoutMs=1500){
  const requestId=rid('cap')
  return new Promise<{turns?:HandoffTurn[];cwd?:string;sourceAgent?:string}>(resolve=>{
   const timer=setTimeout(()=>{this.timers.delete(timer);this.transcriptCaptures.delete(requestId);resolve({})},timeoutMs)
   this.timers.add(timer)
   this.transcriptCaptures.set(requestId,result=>{clearTimeout(timer);this.timers.delete(timer);resolve(result)})
   send(requestId)
  })
 }
 private async capturePaneContext(pane:string,windowKey:string){
  let turns:HandoffTurn[]=[],cwd:string|undefined,sourceAgent:string|undefined
  if(pane&&this.traySubs.get(pane)?.size){
   const r=await this.requestCapture(requestId=>this.emitMap(this.traySubs,pane,{type:'capture_transcript',requestId}))
   if(r.turns?.length)turns=r.turns
   cwd=r.cwd??cwd;sourceAgent=r.sourceAgent??sourceAgent
  }
  if(pane&&(!turns.length||!cwd||!sourceAgent)&&this.winSubs.get(windowKey)?.size){
   const send=[...this.winSubs.get(windowKey)!].at(-1)!
   const r=await this.requestCapture(requestId=>send({type:'capture_transcript',requestId,pane}))
   if(!turns.length&&r.turns?.length)turns=r.turns
   cwd=cwd??r.cwd;sourceAgent=sourceAgent??r.sourceAgent
  }
  return{turns,cwd,sourceAgent}
 }
 async handoffSession(input:HandoffInput){
  const requested=(input.agent??'').trim()
  if(!requested)throw new Error('agent is required')
  const available=handoffAgents({settingsPath:this.opts.settingsPath})
  const target=available.find(a=>a.id.toLowerCase()===requested.toLowerCase())
  if(!target)throw new Error(`Unknown handoff agent "${requested}". Available: ${available.filter(a=>a.ready).map(a=>a.id).join(', ')||'(none)'}`)
  if(!target.ready)throw new Error(`Unavailable handoff agent "${target.id}": ${target.detail}`)
  const sourcePane=String(input.pane??process.env.TERN_PANE??'')
  const sourceWindowKey=input.window_key??''
  const placement: 'tab'|'split'=input.placement==='split'?'split':'tab'
  const transferWorkers=input.transfer_workers!==false
  const captured=input.transcript?.length
   ?{turns:input.transcript,cwd:input.cwd,sourceAgent:input.source_agent}
   :await this.capturePaneContext(sourcePane,sourceWindowKey)
  if(this.closed)throw new Error('broker stopped')
  const cwd=captured.cwd||input.cwd||process.cwd()
  const sourceAgent=captured.sourceAgent||input.source_agent||'unknown'
  const workers=sourcePane?this.store.workers(sourcePane):[]
  const git=await captureGitSnapshot(cwd)
  if(this.closed)throw new Error('broker stopped')
  const handoffId=rid('h')
  const launch=[...this.winSubs.get(sourceWindowKey)??[]].at(-1)
  const mode=normalizePermissionMode(input.mode)??this.paneModes.get(sourcePane)
  const packet=buildHandoffPacket({
   handoffId,dataDir:this.opts.dataDir,sourceAgent,targetAgent:target.id,cwd,
   rawTurns:captured.turns,workers,transferWorkers:transferWorkers&&!!launch,git,brief:input.brief,nextStep:input.next_step,
  })
  this.store.createHandoff({
   id:handoffId,sourcePane,sourceWindowKey,sourceAgent,
   targetAgent:target.id,targetModel:input.model,targetEffort:input.effort,targetMode:mode,
   placement,cwd,brief:input.brief,nextStep:input.next_step,
   transcriptPath:packet.transcriptPath,turnsIncluded:packet.turnsIncluded,
   turnsOmitted:packet.turnsOmitted,totalTurns:packet.totalTurns,
   workersTransferred:[],parentHandoffId:packet.parentHandoffId,createdAt:now(),
  })
  if(!launch){
   return{
    handoff_id:handoffId,launched:false,agent:target.id,model:input.model,effort:input.effort,placement,
    transcript_path:packet.transcriptPath,turns_included:packet.turnsIncluded,turns_omitted:packet.turnsOmitted,
    total_turns:packet.totalTurns,workers_transferred:[],
   }
  }
  const requestId=handoffId
  const launched=await new Promise<{ok:boolean;targetPane?:string;targetWindowKey?:string;error?:string}>(resolve=>{
   const timer=setTimeout(()=>{this.timers.delete(timer);this.handoffLaunches.delete(requestId);resolve({ok:false,error:'window launch timed out'})},10000)
   this.timers.add(timer)
   this.handoffLaunches.set(requestId,result=>{clearTimeout(timer);this.timers.delete(timer);resolve(result)})
   launch({
    type:'launch_handoff',requestId,
    handoff:{id:handoffId,sourcePane,cwd,agent:target.id,model:input.model,effort:input.effort,mode,placement,prompt:packet.prompt},
   })
  })
  if(this.closed||!launched.ok||!launched.targetPane)throw new Error(launched.error||'failed to launch handoff target')
  let workersTransferred:string[]=[]
  const targetPane=launched.targetPane
  const targetWindowKey=launched.targetWindowKey??sourceWindowKey
  if(mode&&sourcePane!==targetPane&&!this.paneModes.has(targetPane)){
   this.paneModes.set(targetPane,target.id==='copilot'&&mode==='read-only'?'ask':mode)
  }
  if(transferWorkers&&sourcePane&&sourcePane!==targetPane){
   const moved=this.store.transferPaneWorkers(sourcePane,targetPane,targetWindowKey)
   workersTransferred=moved.workerIds
   for(const wake of moved.wakes){
    const cancel={type:'cancel_wake',wake:{id:wake.id,pane:sourcePane}}
    this.emitMap(this.winSubs,wake.windowKey,cancel)
    this.emitMap(this.ompSubs,sourcePane,cancel)
    const targetWake={...wake,pane:targetPane,windowKey:targetWindowKey}
    if(!this.emitOmpWake(targetWake))this.emitMap(this.winSubs,targetWindowKey,{type:wake.kind,wake:targetWake})
   }
   this.emitTray(sourcePane)
   this.emitTray(targetPane)
  }
  this.store.updateHandoffTarget(handoffId,targetPane,targetWindowKey,workersTransferred)
  return{
   handoff_id:handoffId,launched:true,source_pane:sourcePane||undefined,target_pane:targetPane,
   agent:target.id,model:input.model,effort:input.effort,placement,
   transcript_path:packet.transcriptPath,turns_included:packet.turnsIncluded,
   turns_omitted:packet.turnsOmitted,total_turns:packet.totalTurns,workers_transferred:workersTransferred,
  }
 }
 readHandoff(id:string,offset=0){
  const h=this.store.handoff(id)
  if(!h)return{error:'unknown handoff'}
  if(!existsSync(h.transcriptPath))return{error:'handoff transcript file missing'}
  const full=readFileSync(h.transcriptPath,'utf8')
  offset=Number.isFinite(offset)?Math.max(0,Math.min(full.length,Math.trunc(offset))):0
  if(/^[\uDC00-\uDFFF]/.test(full.slice(offset,offset+1)))offset--
  const page={handoff_id:h.id,source_agent:h.sourceAgent??null,target_agent:h.targetAgent,transcript_path:h.transcriptPath,offset,total_chars:full.length}
  const text=fitText(full.slice(offset,offset+5500).replace(/[\uD800-\uDBFF]$/,''),6499-jsonBytes({...page,text:'',next_offset:full.length,has_more:false}))
  const next_offset=offset+text.length
  return{
   ...page,text,next_offset,has_more:next_offset<full.length,
  }
 }
 private emitOmpWake(wake:WakeRecord,worker=wake.workerId?this.store.worker(wake.workerId):undefined){
  if(!this.ompSubs.get(wake.pane)?.size)return false
  this.emitMap(this.ompSubs,wake.pane,{type:wake.kind,wake,worker:worker&&ompWorker(worker)})
  return true
 }
 queueWake(pane:string,kind:string,text:string,workerId?:string){
  const worker=workerId?this.store.worker(workerId):undefined,windowKey=worker?.windowKey??pane
  const wake=this.store.wake({windowKey,pane,workerId,kind,text})
  if(!this.emitOmpWake(wake,worker))this.queueWindow(worker??{windowKey}as WorkerRecord,{type:kind,wake})
  return wake
 }
 emitTray(pane:string){
  const update={type:'update',workers:this.traySnapshot(pane)}
  this.emitMap(this.traySubs,pane,update)
  this.emitMap(this.ompSubs,pane,update)
  this.broadcastWin({type:'status_snapshot',workers:this.statusSnapshot()})
 }
}
export async function createBroker(opts:BrokerOpts){return new Broker(opts).start()}
