import {existsSync,mkdirSync,readFileSync,realpathSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {ARTIFACT_CSP,buildCanvasNode,isSafeArtifactId,readHtmlArtifact,saveHtmlArtifact,validateWidgetInput,validateWorkerWidgetInput,widgetBridgeScript,wrapHtmlArtifact} from './artifacts'
import type {NativeAgent,WidgetRecord,WorkerPeerMessage} from './types'
import {SiblingMail} from './sibling-mail'
import {sendWorkerBatch} from './worker-batch'
import {questionSuffix,Store,type OverseerMessageProvenance,type WakeLink,type WakeRow} from './db'
import {acquireBrokerLock,releaseBrokerLock,writeJsonAtomic} from './broker-lock'
import {compactWake,fallbackWake,workerPreamble} from './preamble'
import {workerPreferences,type WorkerPreferences} from './preferences'
import {createWorktree,removeWorktree} from './worktree'
import {orderedEvents} from './worker-transcript'
import type {WorkerUsage} from './worker-output'
import {lineageRoute} from './session-lineage'
import {planPermission,type PlanDecision} from './plan-review'
import {validateImages} from './worker-images'
import {captureWorkerThumbnail,workerImagePath} from './worker-thumbnail'
import {generateWorkerName,sanitizeWorkerName} from './worker-name'
import {formatWorkerToolRow,shellIntent,unwrapShellCommand} from './tool-display'
import type {AgentCatalogEntry,CatalogModel,Compaction,CoordinatorBinding,DelegateInput,DispatchRecord,FollowUpMode,HandoffInput,HandoffTurn,NormalizedPermissionMode,PeerSession,PendingSteer,PermissionMode,QuestionRecord,ReportDoneInput,ToolEvent,ToolUpdate,TranscriptEntry,TrayWorkerSnapshot,WakeRecord,WorkerImage,WorkerOutcome,WorkerPin,WorkerRecord,WorkerView} from './types'
import {normalizePermissionMode,now,rid} from './types'
import {fileURLToPath} from 'node:url'
import {AcpWorkerRuntime,commandInput,isAllowOption,permissionOptions,permissionResult,type RuntimeHooks,type RuntimeStartOptions,type SteerResult} from './acp-runtime'
import {discoverAgents,effortsForAgent,handoffAgents,type AgentSpec} from './agent-registry'
import {handoffLaunchMode,isGenericProvider,isTextOnlyMode,matchingModeIds,providerProfile} from './provider-profiles'
import {CatalogProbeError,matchCatalogModel,ModelUnavailableError,probeAgentCatalog,unavailableModel} from './agent-catalog'
import {buildHandoffPacket,captureGitSnapshot} from './handoff'
import {Coordinators} from './coordinators'
import {SessionRouter} from './session-router'
import {widgetAction,widgetSnapshot} from './worker-widget'
import {runtimeRetention} from './runtime-retention'
import {workspaceDirectory} from './workspace'
import {folderBasename,listPeerSessions,sendPeerMessage} from './peer-messaging'
import {annotationId,sanitizeAnnotations,workerPinId,workerPinTargets,type WorkerPinTarget} from './annotations'
import {coordinatorMcpEnv,handleMcpHttp,mcpVersionError,toolsFor,type McpEnv} from './mcp-server'
import {isToolDetailObject,OmpToolDetails,validOmpToolDetailId} from './omp-tool-details'
import {Overseer} from './overseer'
import {sanitizeEvidence} from './overseer-evidence'
import type {Action,Evidence} from './overseer-types'
import {RemoteController} from './remote-controller'
import {RemotePolicy} from './remote-policy'
import {RemoteReceiver} from './remote-receiver'
import {RemoteWire} from './remote-wire'
import {RemoteHeadless,type HeadlessEvent} from './remote-headless'
const ompToolNames=new Set(toolsFor('coordinator').map(t=>t.name))
const overseerHostActions:Record<Action['action'],boolean>={configure:true,pause:true,resume:true,disable:true,review:true,dismiss:true,send:true,override:true,interrupt:true}
const overseerCoordinatorActions:Record<Action['action'],boolean>={configure:false,pause:true,resume:true,disable:false,review:true,dismiss:true,send:true,override:true,interrupt:true}
function isOverseerInstruction(text:string|undefined){
 return !!text&&text.trimStart().startsWith('[Overseer]')
}
function followUpTask(tasks:string[]){
 return tasks.length===1?tasks[0]:`Follow-up instructions queued while you were working:\n\n${tasks.map((text,index)=>`${index+1}. ${text}`).join('\n\n')}`
}

type BoundarySteer=PendingSteer&{abort:AbortController;turn:Promise<void>;messages:Set<string>}
export interface RuntimeLike{
 readonly supportsPeerRestore?:boolean
 readonly peerDisconnected?:boolean
 restorePeerTurn?(text:string,signal:AbortSignal):Promise<string>
 peerTurn?(text:string,signal:AbortSignal):Promise<string>
 peerSteer?(text:string):Promise<boolean>
 readonly promptEnded?:boolean
 activeTools?():{id:string;label:string}[]
 waitForToolBoundary?(toolIds:Iterable<string>,signal?:AbortSignal):Promise<'settled'|'aborted'>
 readonly jobs?:TrayWorkerSnapshot['jobs'];start(d:DispatchRecord,prompt:string):Promise<void>;stop():Promise<void>;cancel?():Promise<void>;steer?(prompt:string):Promise<SteerResult>;supportsSteer?:boolean;sessionId?:string;readonly hasBackgroundWork?:boolean}
export type RuntimeFactory=(w:WorkerRecord,h:RuntimeHooks,o:RuntimeStartOptions)=>RuntimeLike
export interface BrokerOpts{dataDir:string;port?:number;token?:string;quietGraceMs?:number;idleRuntimeMs?:number;catalogProbeTimeoutMs?:number;catalogWaitMs?:number;runtimeFactory?:RuntimeFactory;cliPath?:string;bunExe?:string;settingsPath?:string;agentOverrides?:AgentSpec[];onShutdown?:()=>void;remoteTern?:string}
const defaultCliPath=fileURLToPath(new URL('./cli.ts',import.meta.url))
const defaultFactory:RuntimeFactory=(w,h,o)=>new AcpWorkerRuntime(w,h,o)
const peerHooks:RuntimeHooks={
 tool(){},output(){},usage(){},promptDone(){},error(){},
 async permission(){return permissionResult()},
}
const steerHeader='Steer sent to worker:\n\n'
const adapterTurnHeader='Adapter started a separate turn:\n\n'
const workerCompletion='Completion will wake this chat automatically — do not poll; continue other work or end your turn.'
type HandoffLaunch={ok:boolean;targetPane?:string;targetWindowKey?:string;connection?:string;error?:string}
type DelegateReceipt={worker_id:string;dispatch_id:string;status:'running';idempotent_replay?:true}
type HandoffReceipt={handoff_id:string;launched:boolean;source_pane?:string;target_pane?:string;agent:string;model?:string;effort?:string;placement:'tab'|'split';transcript_path:string;turns_included:number;turns_omitted:number;total_turns:number;workers_transferred:string[]}
type CapturedTranscript={turns?:HandoffTurn[];cwd?:string;sourceAgent?:string;modeLabel?:string}
type WorkerCapability=Pick<DispatchRecord,'id'|'workerId'|'status'>&{tokenRevokedAt:number|null}
type Caller={role:'host'}|{role:'coordinator'}|{role:'worker';dispatch:WorkerCapability}
type Settlement={worker:WorkerRecord;questions:QuestionRecord[];retracted:WakeRow[];wake?:WakeRow;followUp?:DispatchRecord}
type WorkerPinRange={node:string;from:number;to:number;of:string}
type WorkerPinView={pane:string;windowKey:string;workerId:string;workerName:string;dispatchId:string;surface?:string;pins:{id:string;badge:string;note:string;tone:WorkerPin['tone'];look:WorkerPin['look'];surface:string;ranges:WorkerPinRange[]}[]}
type CachedWorkerPinView=WorkerPinView&{coordinatorId:string;connection:string;generation:number}
class RequestError extends Error{constructor(message:string,readonly status:number){super(message)}}
function json(x:any,init:ResponseInit={}){return new Response(JSON.stringify(x),{...init,headers:{'content-type':'application/json',...(init.headers||{})}})}
async function body(req:Request){try{return await req.json()}catch{return{}}}
function nativeText(value:string,limit:number){
 return value.slice(0,limit).replace(/[\uD800-\uDFFF]/gu,'')
}
function parseNativeAgents(input:unknown):NativeAgent[]{
 if(!Array.isArray(input)||input.length>128)throw new RequestError('invalid native agents',400)
 const ids=new Set<string>()
 return input.map(row=>{
  const {id,name,status,model,doing,startedAt,toolCount}=row??{}
  if(typeof id!=='string'||!id.trim()||id.length>256||/[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(id)||ids.has(id)||
   typeof name!=='string'||!name.trim()||(status!=='running'&&status!=='queued')||
   (model!==undefined&&typeof model!=='string')||(doing!==undefined&&typeof doing!=='string')||
   (startedAt!==undefined&&(!Number.isSafeInteger(startedAt)||startedAt<0))||
   (toolCount!==undefined&&(!Number.isSafeInteger(toolCount)||toolCount<0)))throw new RequestError('invalid native agent',400)
  ids.add(id)
  return {id,name:nativeText(name.trim(),100)||'worker',status,model:model===undefined?undefined:nativeText(model.trim(),256),
   doing:doing===undefined?undefined:nativeText(doing,200),startedAt,toolCount}
 })
}
function cliPath(opts:BrokerOpts){return opts.cliPath??defaultCliPath}
function textOnlyReport(worker:WorkerRecord){
 return isTextOnlyMode(worker.agent,normalizePermissionMode(worker.mode))
}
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
function toolRow(e:ToolEvent){
 const {label,target}=formatWorkerToolRow(e)
 return {label:fitText(label,50),state:e.state,target:target?fitText(target,80):null}
}
type ListedWorker=Pick<WorkerRecord,'id'|'name'|'agent'|'status'|'model'|'effort'|'mode'|'summary'>&{tool_count:number;elapsed_ms:number}
function ompWorker(w:WorkerRecord){
 return {
  name:w.name,agent:w.agent,model:w.executedModel??w.model,effort:w.executedEffort??w.effort,status:w.status,
  elapsedMs:(w.settledAt??now())-(w.startedAt??w.createdAt),toolCount:w.toolCount,summary:w.summary??w.error,
 }
}
function mergeTranscript(entries:TranscriptEntry[],tools?:ToolEvent[]){
 const timeline=tools?orderedEvents(tools,entries):entries
 const blocks:TranscriptEntry[]=[]
 let previous:TranscriptEntry|undefined
 for(const entry of timeline){
  if('t0'in entry){previous=undefined;continue}
  if((entry.kind==='message'||entry.kind==='thought')&&previous?.kind===entry.kind&&previous.dispatchId===entry.dispatchId)previous.text+=entry.text
  else{previous={...entry};blocks.push(previous)}
 }
 return blocks
}
const visualReceiptPrefix='\n[tern-orch-visual] '
const visualMetaBudget=2000
type VisualWidgetRef={id:string;title:string;summary?:string}
type VisualReceipt={widgets:VisualWidgetRef[];annotations:number}
function visualReceipt(store:Store,workerId:string,dispatchId:string|undefined):VisualReceipt{
 if(!dispatchId)return{widgets:[],annotations:0}
 return{widgets:store.workerWidgetRefs(workerId,dispatchId),annotations:store.workerPinCount(workerId,'coordinator',dispatchId)}
}
function suppressedVisualReceipts(store:Store,workerId:string,dispatchId:string|undefined):VisualReceipt[]{
 if(!dispatchId)return[]
 const states=store.dispatchWakeStates(workerId)
 const index=states.findIndex(state=>state.id===dispatchId)
 if(index<0)return[]
 const receipts:VisualReceipt[]=[]
 for(let i=index-1;i>=0;i--){
  if(!states[i].suppressed)break
  receipts.push(visualReceipt(store,workerId,states[i].id))
 }
 return receipts.reverse()
}
function mergeVisualReceipts(receipts:readonly VisualReceipt[]):VisualReceipt{
 const widgets:VisualWidgetRef[]=[],seen=new Set<string>()
 let annotations=0
 for(const receipt of receipts){
  annotations+=receipt.annotations
  for(const widget of receipt.widgets){
   if(seen.has(widget.id))continue
   seen.add(widget.id);widgets.push(widget)
  }
 }
 return{widgets,annotations}
}
function fitVisualRef(ref:VisualWidgetRef,available:number):VisualWidgetRef{
 if(jsonBytes(ref)<=available)return ref
 if(ref.summary){
  const fullTitle={id:ref.id,title:ref.title,summary:''}
  if(jsonBytes(fullTitle)<=available){
   const summary=fitText(ref.summary,Math.max(0,available-jsonBytes(fullTitle)))
   return{id:ref.id,title:ref.title,...(summary?{summary}:{})}
  }
 }
 const title=fitText(ref.title,Math.max(0,available-jsonBytes({id:ref.id,title:''})))
 return{id:ref.id,title}
}
function visualPage(receipt:VisualReceipt,offset=0){
 const total=receipt.widgets.length
 const start=Math.max(0,Math.min(total,Number.isFinite(offset)?Math.trunc(offset):0))
 const remaining=receipt.widgets.slice(start)
 const envelope=(widgets:VisualWidgetRef[],next:number,more:boolean)=>({widgets,annotations:receipt.annotations,widgets_total:total,next_offset:next,has_more:more})
 if(!remaining.length||jsonBytes(envelope(remaining,total,false))<=visualMetaBudget)
  return{widgets:remaining,annotations:receipt.annotations,next_offset:start+remaining.length,has_more:false}
 const widgets:VisualWidgetRef[]=[]
 for(let i=0;i<remaining.length;i++){
  const widget=remaining[i]
  widgets.push(widget)
  const next=start+widgets.length
  const overflow=next<total
  if(jsonBytes(envelope(widgets,next,overflow))<=visualMetaBudget)continue
  widgets.pop()
  if(widgets.length)break
  const available=visualMetaBudget-jsonBytes(envelope([],next,overflow))
  widgets.push(fitVisualRef(widget,Math.max(0,available)))
  break
 }
 return{widgets,annotations:receipt.annotations,next_offset:start+widgets.length,has_more:start+widgets.length<total}
}
function visualMetaText(receipt:VisualReceipt){
 const page=visualPage(receipt)
 const meta={widgets:page.widgets,annotations:page.annotations,...(page.has_more?{widgets_total:receipt.widgets.length,next_offset:page.next_offset,has_more:true}:{})}
 return JSON.stringify(meta)
}
const launchModeRank:Record<NormalizedPermissionMode,number>={'read-only':0,ask:1,'accept-edits':2,auto:3,'full-access':3}

export class Broker implements RuntimeHooks{
 server?:ReturnType<typeof Bun.serve>;token:string;url=''
 readonly mcpHttp=true
 readonly epoch=crypto.randomUUID()
 readonly hostToken=crypto.randomUUID()
 readonly sessions:SessionRouter
 readonly siblings=new SiblingMail(this)
 runtimes=new Map<string,RuntimeLike>();questions=new Map<string,{resolve:(x:string)=>void;accept?:(x:string)=>boolean;plan?:ReturnType<typeof planPermission>}>()
 private readonly mutedVisuals=new WeakSet<RuntimeLike>()
 traySubs=new Map<string,Set<(x:any)=>void>>();winSubs=new Map<string,Set<(x:any)=>void>>()
 private hostWinSubs=new Map<string,Set<(x:any)=>void>>()
 ompSubs=new Map<string,Set<(x:any)=>void>>()
 reported=new Set<string>();timers=new Set<ReturnType<typeof setTimeout>>();closed=false
 readonly paneModes=new Map<string,NormalizedPermissionMode>()
 readonly paneModels=new Map<string,string>()
 private nativeAgents=new Map<string,{generation:number;agents:NativeAgent[]}>()
 private ompToolDetails=new OmpToolDetails()
 private dirtyWorkers=new Set<string>()
 private dirtyTrays=new Set<string>()
 private idleTimers=new Map<string,ReturnType<typeof setTimeout>>()
 private readonly evictedPeers=new Map<string,{owner:string;dispatchId:string;sessionId:string}>()
 private readonly stoppedPeers=new Set<string>()
 private pruningScheduled=false
 private delegations=new Map<string,Promise<DelegateReceipt>>()
 private handoffs=new Map<string,Promise<HandoffReceipt>>()
 private legacyOmp=new Map<string,number>()
 private fallbackRecipients=new Map<string,Set<string>>()
 private workerPinCache=new Map<string,CachedWorkerPinView>()
 private inFlight=new Map<string,Promise<void>>()
 private stoppedTurns=new WeakSet<Promise<void>>()
 private draining=new Set<string>()
 private interrupting=new Set<string>()
 private pendingSteers=new Map<string,BoundarySteer>()
 private thumbnailJobs=new Set<number>()
 private thumbnailQueue:{workerId:string;toolId:number;path:string}[]=[]
 private thumbnailRunning=0
 private workerDefaults=new Map<string,Pick<DelegateInput,'agent'|'model'|'effort'>>()
 private transcriptCaptures=new Map<string,{pane:string;binding?:CoordinatorBinding;resolve:(x:CapturedTranscript)=>void}>()
 private handoffLaunches=new Map<string,(x:HandoffLaunch)=>void>()
 private shutdown=new AbortController()
 private catalogProbes=new Map<string,Promise<void>>()
 private catalogErrors=new Map<string,string>()
 private overseerHandle?:Overseer
 private storeHandle?:Store
 private coordinatorHandle?:Coordinators
 private remoteWire?:RemoteWire
 private remoteHeadless?:RemoteHeadless
 private remoteController?:RemoteController
 private remoteReceiver?:RemoteReceiver
 private remotePolicyHandle?:RemotePolicy
 private lockHeld=false
 private stopping?:Promise<void>
 private dispatchTokens=new Map<string,string>()
 private remoteApprovalTrays=new Map<string,Map<symbol,CoordinatorBinding>>()
 private trayEmitting=new Set<string>()
 private trayQueued=new Set<string>()
 constructor(public opts:BrokerOpts,store?:Store){
  mkdirSync(opts.dataDir,{recursive:true})
  this.storeHandle=store
  this.sessions=new SessionRouter(this)
  this.token=opts.token??crypto.randomUUID().replaceAll('-','')+crypto.randomUUID().replaceAll('-','')
 }
 get store(){
  if(!this.storeHandle)throw new RequestError('broker not started',503)
  return this.storeHandle
 }
 get remotePolicy(){
  return this.remotePolicyHandle??=new RemotePolicy(this.opts.dataDir,this.store.db)
 }
 get coordinators(){return this.coordinatorHandle??=new Coordinators(this.store)}
 get overseer(){return this.overseerHandle??=new Overseer(this)}
 detachOverseer(id:string){this.overseerHandle?.detach(id)}
 attachCoordinator(input:Parameters<Coordinators['attach']>[0]):CoordinatorBinding{return this.sessions.attach(input)}
 hasRemoteApprovalTray(binding:CoordinatorBinding):boolean{
  if(this.closed)return false
  const current=this.matchingBinding(binding)
  if(!current||current.windowKey!==binding.windowKey)return false
  const subs=this.remoteApprovalTrays.get(binding.pane)
  if(!subs?.size)return false
  for(const trusted of subs.values())if(trusted.id===current.id&&trusted.pane===current.pane&&trusted.connection===current.connection&&trusted.generation===current.generation&&trusted.windowKey===current.windowKey)return true
  return false
 }
 cancelRemoteApprovals(binding?:CoordinatorBinding){
  this.remoteWire?.cancelApprovals(binding)
 }
 transferOwnership(sourceId:string,targetId:string,brief:boolean,workerIds?:readonly string[]):string[]{
  const moved=this.sessions.transfer(sourceId,targetId,brief,workerIds)
  for(const workerId of moved)this.revalidateOverseerDeliveries(workerId)
  return moved
 }
 reconcileTransfer(source:CoordinatorBinding|undefined,target:CoordinatorBinding,workerIds:readonly string[]){
  if(!workerIds.length)return
  const oldBindings=(source?this.sessions.viewers(source.id):[]).filter(binding=>binding.connection)
  const newBindings=this.sessions.viewers(target.id).filter(binding=>binding.connection)
  for(const workerId of workerIds){
   this.siblings.cancel(workerId)
   this.evictedPeers.delete(workerId)
   this.clearWorkerPinViews(workerId)
   const worker=this.store.worker(workerId)
   const pins=this.store.workerPins(workerId,'coordinator')
   if(!pins.length)continue
   const ids=pins.map(pin=>pin.id)
   for(const binding of oldBindings)this.emitWorkerParentClear({pane:binding.pane,windowKey:binding.windowKey},ids)
   if(!worker||worker.dismissed)continue
   const visible=pins.map(({id,quote,badge,note,tone,look})=>({id,quote,badge,note,tone,look}))
   for(const binding of newBindings)this.emitMap(this.winSubs,binding.windowKey,{type:'annotations',pane:binding.pane,windowKey:binding.windowKey,workerId,workerName:worker.name,pins:visible})
  }
  const seen=new Set<string>()
  for(const binding of [...oldBindings,...newBindings]){
   if(seen.has(binding.pane))continue
   seen.add(binding.pane)
   this.refreshTrayWidgets(binding)
  }
 }
 async start(){
  if(this.server)return this
  const server=Bun.serve({hostname:'127.0.0.1',port:this.opts.port??0,fetch:(r,s)=>this.fetch(r,s)})
  const url=`http://127.0.0.1:${server.port}`
  try{await acquireBrokerLock(this.opts.dataDir,{pid:process.pid,epoch:this.epoch,url,startedAt:now()})}
  catch(error){server.stop(true);throw error}
  this.lockHeld=true;this.server=server;this.url=url
  this.storeHandle??=new Store(join(this.opts.dataDir,'orch.sqlite'))
  if(this.opts.remoteTern)this.remoteHeadless=new RemoteHeadless(this.opts.remoteTern,url)
  this.remoteWire=new RemoteWire(this)
  this.remoteController=new RemoteController(this,this.remoteWire)
  this.remoteReceiver=new RemoteReceiver(this)
  this.pruneWorkerHistory()
  writeJsonAtomic(join(this.opts.dataDir,'broker.json'),{url,token:this.token,hostToken:this.hostToken,pid:process.pid,epoch:this.epoch,mcpHttp:this.mcpHttp})
  const recovered=this.store.recoverWorkers()
  this.revalidateOverseerDeliveries()
  for(const {workerId} of recovered)this.drainQueuedMessages(workerId)
  return this
 }
 private pruneWorkerHistory(){
  if(this.closed)return
  const busy=new Set(this.inFlight.keys())
  for(const [id,runtime] of this.runtimes)if(runtime.hasBackgroundWork||this.siblings.busy(id))busy.add(id)
  const removed:string[]=[]
  try{
   const more=this.store.pruneWorkerHistory(busy,removed)
   for(const id of removed)if(isSafeArtifactId(id))rmSync(join(this.opts.dataDir,'artifacts',id+'.html'),{force:true})
   if(more)this.scheduleHistoryPrune()
  }catch(error){console.warn('Worker history pruning failed',error)}
 }
 private scheduleHistoryPrune(){
  if(this.closed||this.pruningScheduled)return
  this.pruningScheduled=true
  const timer=setTimeout(()=>{
   this.timers.delete(timer)
   this.pruningScheduled=false
   this.pruneWorkerHistory()
  },50)
  this.timers.add(timer)
 }
 stop(){return this.stopping??=this.halt()}
 private async halt(){
  this.closed=true;this.siblings.close();this.sessions.close();this.shutdown.abort()
  this.evictedPeers.clear()
  this.stoppedPeers.clear()
  try{this.overseerHandle?.close()}catch{}
  this.overseerHandle=undefined
  try{this.remoteController?.close()}catch{}
  try{this.remoteWire?.close()}catch{}
  try{await this.remoteHeadless?.close()}catch{}
  this.remoteHeadless=undefined
  this.remoteApprovalTrays.clear()
  this.trayEmitting.clear()
  this.trayQueued.clear()
  try{await this.remoteReceiver?.close()}catch{}
  this.remoteController=undefined;this.remoteWire=undefined;this.remoteReceiver=undefined
  this.nativeAgents.clear()
  this.workerPinCache.clear()
  this.ompToolDetails.clear()
  for(const id of this.pendingSteers.keys())this.discardSteer(id)
  for(const timer of this.timers)clearTimeout(timer)
  for(const {resolve} of this.questions.values())resolve('error: broker stopped')
  this.questions.clear()
  this.thumbnailQueue.length=0
  this.thumbnailJobs.clear()
  for(const {resolve} of this.transcriptCaptures.values())resolve({})
  this.transcriptCaptures.clear()
  for(const resolve of this.handoffLaunches.values())resolve({ok:false,error:'broker stopped'})
  this.handoffLaunches.clear()
  for(const r of this.runtimes.values())await r.stop().catch(()=>{})
  await Promise.allSettled(this.catalogProbes.values())
  this.server?.stop(true)
  this.storeHandle?.close()
  if(this.lockHeld)releaseBrokerLock(this.opts.dataDir,this.epoch)
 }
 private caller(req:Request,u?:URL):Caller|undefined{
  const header=req.headers.get('authorization'),query=u?.searchParams.get('token')
  const presented=(token:string)=>header===`Bearer ${token}`||query===token
  if(presented(this.hostToken))return{role:'host'}
  if(presented(this.token))return{role:'coordinator'}
  const bearer=header?.startsWith('Bearer ')?header.slice(7):query
  const dispatch=bearer?this.storeHandle?.dispatchForToken(bearer):undefined
  if(dispatch)return{role:'worker',dispatch}
 }
 private activeWorker(req:Request,dispatch:WorkerCapability){
  if(this.closed||dispatch.tokenRevokedAt!==null||dispatch.status!=='running')return false
  const current=this.caller(req,req.headers.has('authorization')?undefined:new URL(req.url))
  return current?.role==='worker'&&current.dispatch.id===dispatch.id&&current.dispatch.tokenRevokedAt===null&&
   this.store.activeDispatchFor(dispatch.workerId)?.id===dispatch.id
 }
 private sideReply(req:Request,dispatch:WorkerCapability){
  const {workerId,id}=dispatch
  if(this.closed||dispatch.status!=='done'||dispatch.tokenRevokedAt===null||!this.runtimes.has(workerId)||
   req.headers.get('authorization')!==`Bearer ${this.dispatchTokens.get(workerId)}`||this.store.latestDispatchFor(workerId)?.id!==id)return
  const reply=this.siblings.currentReplyTo(workerId)
  if(reply&&this.siblings.canReply(workerId,id,reply))return reply
 }
 private async mcp(req:Request,server?:Bun.Server<unknown>){
  if(req.method!=='POST')return new Response(null,{status:405,headers:{Allow:'POST'}})
  const headers=req.headers,caller=this.caller(req)
  if(!caller||caller.role==='host')return json({error:'unauthorized'},{status:401})
  const origin=headers.get('origin')
  if(origin!==null&&origin!==this.url)return json({error:'forbidden origin'},{status:403})
  const invalidVersion=mcpVersionError(headers.get('mcp-protocol-version'))
  if(invalidVersion)return invalidVersion
  let env:McpEnv,owner:string|undefined
  if(caller.role==='worker'){
   const {dispatch}=caller
   const peerReplyTo=this.sideReply(req,dispatch)
   if(!peerReplyTo&&(dispatch.tokenRevokedAt!==null||dispatch.status!=='running'))return json({error:'unauthorized'},{status:401})
   owner=this.store.worker(dispatch.workerId)?.coordinatorId
   const worker=headers.get('x-tern-worker-id'),initial=headers.get('x-tern-dispatch-id')
   if(!worker||worker!==dispatch.workerId||initial&&initial!==dispatch.id&&this.store.dispatch(initial)?.workerId!==worker)
    return json({error:'worker capability does not match the requested worker'},{status:403})
   env={TERN_ORCH_WORKER_ID:worker,mcpBroker:{url:this.url,token:headers.get('authorization')!.slice(7),signal:req.signal,activeDispatchId:dispatch.id,peerReplyTo}}
  }else{
   env=coordinatorMcpEnv(headers)
   const cwd=env.TERN_PANE&&env.TERN_ORCH_CONNECTION?this.coordinators.current(env.TERN_PANE)?.cwd:undefined
   env.mcpBroker={url:this.url,token:this.token,signal:req.signal,cwd}
  }
  const payload=await req.text()
  if(caller.role==='worker'){
   const reply=env.mcpBroker?.peerReplyTo
   if(this.closed||this.store.worker(caller.dispatch.workerId)?.coordinatorId!==owner||
    (reply?this.sideReply(req,caller.dispatch)!==reply:!this.activeWorker(req,caller.dispatch)))return json({error:'unauthorized'},{status:401})
  }
  server?.timeout(req,0)
  return handleMcpHttp(payload,env,req.headers.get('accept')??undefined)
 }
 async fetch(req:Request,server?:Bun.Server<unknown>){
  const u=new URL(req.url)
  try{
   if(u.pathname==='/mcp')return await this.mcp(req,server)
   if(req.method==='GET'&&u.pathname.startsWith('/artifacts/'))return this.artifact(u.pathname.slice('/artifacts/'.length),u.searchParams.get('grant')??undefined)
   const event=u.pathname.match(/^\/api\/widgets\/([^/]+)\/event$/)
   if(req.method==='POST'&&event)return await this.widgetEvent(req,u,event[1])
   const bridgeMethod=u.pathname==='/api/remote/bridge/stream'?'GET':u.pathname==='/api/remote/bridge/reply'?'POST':undefined
   if(bridgeMethod){
    const headless=this.remoteHeadless
    if(!headless)return json({error:'remote bridge unavailable'},{status:404})
    if(req.method!==bridgeMethod)return new Response(null,{status:405,headers:{Allow:bridgeMethod}})
    const response=await headless.fetch(req)
    if(bridgeMethod==='GET'&&response.status===200)server?.timeout(req,0)
    return response
   }
   const caller=this.caller(req,u)
   if(!caller)return json({error:'unauthorized'},{status:401})
   if(caller.role==='worker'&&!u.pathname.startsWith('/api/worker/'))return json({error:'worker capability cannot call coordinator or host routes'},{status:403})
   return await this.route(req,u,caller,server)
  }
  catch(error){
   const message=error instanceof Error?error.message:String(error)
   const status=error&&typeof error==='object'&&'status'in error&&typeof error.status==='number'?error.status:
    /\b(stale|expired|changed)\b/i.test(message)?409:/read.only|foreign|scope|belong|does not match/i.test(message)?403:400
   return json({error:message},{status})
  }
 }
 private async route(req:Request,u:URL,caller:Caller,server?:Bun.Server<unknown>){
  const p=u.pathname
  if(p==='/api/sessions/lineage'){
   if(caller.role!=='host')throw new RequestError('Session lineage requires the host token',403)
   return json(await lineageRoute(this.store.db,req,u))
  }
  if(p==='/api/sessions'&&req.method==='GET'){
   const binding=this.sessions.current(req,false)
   if(binding&&!this.matchingBinding(binding))throw new RequestError('stale coordinator attachment',409)
   return json({sessions:listPeerSessions(this,binding?.id)})
  }
  if(p==='/api/sessions/message'&&req.method==='POST'){
   if(caller.role!=='coordinator')throw new RequestError('message_session requires an attached coordinator session',403)
   const binding=this.sessions.current(req,true)
   if(!binding)throw new RequestError('message_session requires an attached coordinator session',403)
   this.requireBinding(binding)
   return json(sendPeerMessage(this,await body(req),binding))
  }
  if(p==='/health'&&req.method==='GET')return json({ok:!this.closed,pid:process.pid,epoch:this.epoch,mcpHttp:this.mcpHttp,...this.store.activity()})
  const remoteTool=p.match(/^\/api\/remote\/(list_hosts|remote_exec|remote_job|remote_transfer)$/)
  if(remoteTool||p==='/api/remote/interrupt'){
   if(req.method!=='POST')throw new RequestError('Method not allowed',405)
   if(caller.role!=='coordinator')throw new RequestError('coordinator required',403)
   if(!remoteTool&&(req.headers.get('authorization')!==`Bearer ${this.token}`||u.searchParams.has('token')))
    throw new RequestError('coordinator authorization header required',403)
   if(remoteTool)server?.timeout(req,0)
   const source=this.remoteBinding(req),controller=this.remoteController
   if(!controller)throw new RequestError('remote unavailable',503)
   const args=await body(req)
   const binding=this.requireBinding(source)
   if(!remoteTool){
    if(typeof args?.sessionId!=='string'||!args.sessionId||Object.keys(args).length!==1)throw new RequestError('Invalid remote interrupt request',400)
    if(args.sessionId!==binding.sessionId)throw new RequestError('remote interrupt session does not match binding',403)
    controller.interrupt(binding)
    return json({ok:true})
   }
   const name=remoteTool[1],auto=name==='remote_exec'&&args?.background===true&&req.headers.get('x-tern-remote-auto')==='1'
   if(req.headers.get('accept')?.toLowerCase()==='application/x-ndjson')
    return this.remoteStream(controller,binding,name,args,req.signal,auto)
   try{return json(await controller.tool(binding,name,args,req.signal,undefined,auto))}
   catch(error){throw this.remoteError(error)}
  }
  if(p==='/api/remote/settings'){
   if(req.method!=='POST')throw new RequestError('Method not allowed',405)
   if(caller.role!=='host')throw new RequestError('host token required',403)
   this.requireWindow(req)
   const input=await body(req)
   if(!input||typeof input!=='object'||Array.isArray(input))throw new RequestError('Invalid remote settings request',400)
   const keys=Object.keys(input),action=(input as Record<string,unknown>).action
   const policy=this.remotePolicy
   const status=()=>{
    const checkouts=policy.checkouts()
    return json({enabled:policy.settings().enabled,...(checkouts.length?{checkouts}: {})})
   }
   if(keys.length===1&&keys[0]==='action'&&(action==='status'||action==='enable'||action==='disable'||action==='revoke')){
    if(action==='enable')policy.enable(true)
    else if(action==='disable')policy.enable(false)
    else if(action==='revoke'){policy.revoke();this.remoteWire?.cancelApprovals()}
    return status()
   }
   if(keys.length===3&&keys.includes('action')&&keys.includes('project')&&keys.includes('path')&&action==='checkout'){
    const {project,path}=input as Record<string,unknown>
    try{policy.checkout(project,path)}
    catch{throw new RequestError('Invalid remote settings request',400)}
    return status()
   }
   throw new RequestError('Invalid remote settings request',400)
  }
  if(p==='/api/remote/decision'){
   if(req.method!=='POST')throw new RequestError('Method not allowed',405)
   if(req.headers.get('authorization')!==`Bearer ${this.hostToken}`)throw new RequestError('host authorization header required',403)
   if(u.searchParams.has('token'))throw new RequestError('host token must not be in the query',403)
   const binding=this.remoteBinding(req)
   const input=await body(req)
   if(!input||typeof input!=='object'||Array.isArray(input))throw new RequestError('Invalid remote decision request',400)
   const keys=Object.keys(input)
   if(keys.length!==2||!keys.includes('requestId')||!keys.includes('decision'))throw new RequestError('Invalid remote decision request',400)
   const requestId=input.requestId,decision=input.decision
   if(typeof requestId!=='string'||!requestId)throw new RequestError('Invalid remote decision request',400)
   const wire=this.remoteWire
   if(!wire)throw new RequestError('remote unavailable',503)
   try{wire.decide(binding,requestId,decision);return json({ok:true})}
   catch(error){throw this.remoteError(error)}
  }
  if(p==='/api/remote/reply'||p==='/api/remote/inbound'){
   if(req.method!=='POST')throw new RequestError('Method not allowed',405)
   if(caller.role!=='host')throw new RequestError('host token required',403)
   this.requireWindow(req)
   if(p==='/api/remote/reply'){
    const wire=this.remoteWire
    if(!wire)throw new RequestError('remote unavailable',503)
    try{wire.reply(await body(req));return json({ok:true})}
    catch(error){throw this.remoteError(error)}
   }
   const receiver=this.remoteReceiver
   if(!receiver)throw new RequestError('remote unavailable',503)
   server?.timeout(req,0)
   try{return json(await receiver.receive(await body(req)))}
   catch(error){throw this.remoteError(error)}
  }
  if(p==='/api/overseer/chat'){
   if(caller.role!=='host')throw new RequestError('Overseer chat requires the host token',403)
   this.requireWindow(req)
   if(req.method==='GET'){
    const id=u.searchParams.get('coordinatorId')
    if(!id?.trim())throw new RequestError('Invalid overseer coordinator',400)
    const offset=Number(u.searchParams.get('offset')??0)
    if(u.searchParams.get('sessionOnly')==='1')return json({session:this.overseer.chatSession(id,offset)})
    const since=u.searchParams.get('since')
    if(offset===0&&since&&since===this.chatToken(id))return json({unchanged:true})
    const session=this.overseer.chatSession(id,offset),messages=this.overseer.chat.history(id)
    return json({session,messages,token:session&&offset===0?this.chatToken(id):undefined})
   }
   if(req.method!=='POST')throw new RequestError('Method not allowed',405)
   const input=await body(req)
   if(typeof input?.coordinatorId!=='string'||!input.coordinatorId.trim()||!Number.isSafeInteger(input.generation)||input.generation<1||typeof input.text!=='string'||!input.text.trim())throw new RequestError('Invalid overseer chat message',400)
   server?.timeout(req,0)
   const messages=await this.overseer.chat.send(input.coordinatorId,input.generation,input.text)
   return json({messages,session:this.overseer.chatSession(input.coordinatorId)})
  }
  if(p==='/api/overseer'||p==='/api/overseer/current'||p==='/api/overseer/action'||p==='/api/overseer/event'||p==='/api/overseer/status')return await this.overseerRoute(req,u,caller)
  if(p==='/api/broker/shutdown'&&req.method==='POST'){
   if(caller.role!=='host')throw new RequestError('broker shutdown requires the host token',403)
   setTimeout(()=>void this.stop().then(this.opts.onShutdown),0)
   return json({ok:true,pid:process.pid,epoch:this.epoch})
  }
  if(p.startsWith('/api/coordinators/'))return await this.sessions.handle(req,p)
   if(p==='/api/widgets'||p.startsWith('/api/widgets/')){
   if(caller.role!=='coordinator')throw new RequestError('coordinator required',403)
   if(p==='/api/widgets'&&req.method==='POST'){
    const binding=this.sessions.current(req,true),input=await body(req)
    if(input?.kind==='reference')return json(this.referenceWidget(input,binding))
    return json(this.createWidget({...input,pane:this.widgetPane(req,u,input?.pane)},binding))
   }
   const match=p.match(/^\/api\/widgets\/([^/]+)(\/open)?$/)
   if(match&&req.method===(match[2]?'POST':'GET')){
    const widget=this.store.getWidget(match[1])
    if(!widget)throw new RequestError('unknown widget',404)
    const input=match[2]?await body(req):undefined
    const binding=this.guardWidget(widget,req,u,!!match[2],input?.pane)
    const visible=this.publicWidget(widget,binding)
    if(!match[2])return json(visible)
    this.openWidget(visible)
    return json({ok:true})
   }
  }
  if(p==='/api/widget/action'&&req.method==='POST'){
   this.requireWindow(req)
   return json(await widgetAction(this,await body(req)))
  }
  if(p==='/api/agents'&&req.method==='GET'){
   const started=performance.now(),agent=u.searchParams.get('agent')??undefined
   const pane=u.searchParams.get('pane')??undefined,offset=Number(u.searchParams.get('offset')??0)
   if(!Number.isSafeInteger(offset)||offset<0)return json({error:'Invalid list_agents offset'},{status:400})
   const binding=this.sessions.current(req,false)
   this.checkPane(binding,pane)
   if(u.searchParams.get('refresh')==='1'){
    const refresh=this.warmCatalog(agent)
    const budget=Promise.withResolvers<void>()
    const timer=setTimeout(budget.resolve,this.opts.catalogWaitMs??5000)
    try{await Promise.race([refresh,budget.promise])}finally{clearTimeout(timer)}
   }
   if(binding&&!this.matchingBinding(binding))throw new RequestError('stale coordinator attachment',409)
   const page=this.listAgents(agent,binding?.pane??pane,binding?.windowKey??u.searchParams.get('window_key')??undefined,offset,binding?.id)
   const ms=Math.round(performance.now()-started)
   if(ms>=500)console.warn(`list_agents: broker took ${ms}ms`)
   return json(page)
  }
  if(p==='/api/delegate'&&req.method==='POST'){
   server?.timeout(req,0)
   const binding=this.sessions.current(req,true),input=await body(req)
   if(binding)this.requireBinding(binding)
   this.checkPane(binding,input.pane)
   const result=await this.delegate(input,binding)
   if(binding)this.requireBinding(binding)
   this.sessions.guardWorker(binding,result.worker_id)
   const worker=u.searchParams.get('worker')==='1'?this.store.worker(result.worker_id):undefined
   const active=binding&&!result.idempotent_replay?this.store.db.query<{n:number},[string,string]>(`
    SELECT COUNT(*) AS n FROM workers
    WHERE coordinatorId=? AND status IN ('running','queued') AND NOT dismissed AND interruptedAt IS NULL
    HAVING MAX(id=(SELECT workerId FROM dispatches WHERE id=? AND status='running'))
   `).get(binding.id,result.dispatch_id)?.n:undefined
   const coordination=active&&active>=2?`${active} workers run together. Overlapping files? Give each file one owner via send_to_worker; siblings message only to unblock, never to announce edits. list_agents shows active workers.`:undefined
   return json({...result,worker:worker?ompWorker(worker):undefined,coordination})
  }
  if((p==='/api/window/delegate'||p==='/api/window/message')&&req.method==='POST'){
   this.requireWindow(req)
   const pane=req.headers.get('x-tern-pane')
   if(caller.role!=='host'||req.headers.get('x-tern-widget')!=='1'||!pane)throw new RequestError('window client required',403)
   const input=await body(req),binding=this.coordinators.current(pane)
   if(!binding||String(binding.generation)!==req.headers.get('x-tern-generation')||
    (input.window_key!==undefined&&input.window_key!==binding.windowKey))throw new RequestError('stale coordinator attachment',409)
   this.checkPane(binding,input.pane)
   this.requireBinding(binding)
   if(p==='/api/window/message'){
    const {message_id,thread_id,to}=sendPeerMessage(this,{to:input.to,message:input.message},binding)
    return json({message_id,thread_id,to_name:to.name,to_pane:this.coordinators.byId(to.id)!.pane,to_coordinator_id:to.id})
   }
   const {task,agent,model,effort,name}=input
   const {worker_id,dispatch_id}=await this.delegate({task,agent,model,effort,name,cwd:binding.cwd,isolation:'current'},binding)
   this.requireBinding(binding)
   const worker=this.store.worker(worker_id)!
   return json({worker_id,dispatch_id,name:worker.name,agent:worker.agent,model:worker.model})
  }
  if(p==='/api/tool-detail'&&req.method==='GET'){
   if(caller.role!=='coordinator')throw new RequestError('coordinator required',403)
   const binding=this.sessions.current(req,false)
   const pane=req.headers.get('x-tern-pane')??u.searchParams.get('pane')
   this.checkPane(binding,u.searchParams.get('pane')??undefined)
   if(u.searchParams.get('tool')==='omp'){
    if(!binding||binding.provider!=='omp'||!binding.sessionId)throw new RequestError('omp coordinator required',403)
    return json(this.ompToolDetail(u.searchParams,binding.id),{headers:{'Cache-Control':'no-store'}})
   }
   if(!pane||!binding&&this.coordinators.current(pane))throw new RequestError('coordinator connection required',403)
   return json(this.toolDetail(u.searchParams,binding,pane),{headers:{'Cache-Control':'no-store'}})
  }
  if(p==='/api/tool-detail'&&req.method==='POST'){
   if(caller.role!=='coordinator')throw new RequestError('coordinator required',403)
   const binding=this.sessions.current(req,true)
   if(!binding)throw new RequestError('coordinator connection required',403)
   this.requireBinding(binding)
   if(binding.provider!=='omp'||!binding.sessionId)throw new RequestError('omp coordinator required',403)
   const input=await body(req)
   this.requireBinding(binding)
   if(!isToolDetailObject(input)||input.tool!=='omp')throw new RequestError('expected omp tool detail',400)
   if(!validOmpToolDetailId(input.id))throw new RequestError('invalid or missing id',400)
   if(typeof input.name!=='string'||!ompToolNames.has(input.name))throw new RequestError('invalid or missing name',400)
   if(!isToolDetailObject(input.args)||!isToolDetailObject(input.result))throw new RequestError('invalid args or result',400)
   if(!this.ompToolDetails.put(binding.id,input.id,input.name,input.args,input.result))throw new RequestError('tool detail too large',413)
   return json({ok:true})
  }
  if(p==='/api/worker-pins/view'&&req.method==='POST')return json(await this.workerPinsView(req,caller))
  if(p==='/api/annotations'&&req.method==='POST'){
   if(caller.role!=='coordinator')throw new RequestError('coordinator required',403)
   const binding=this.sessions.current(req,true)
   if(!binding)throw new RequestError('annotate_chat requires an attached coordinator session',403)
   const {action='add',pins:batch,...single}=await body(req)
   const {pane,windowKey}=this.requireBinding(binding)
   if(action==='clear'){
    if(batch!==undefined||Object.keys(single).some(key=>key!=='id'))throw new RequestError('clear accepts only an optional id',400)
    const id=single.id===undefined?undefined:annotationId(single.id)
    this.emitMap(this.winSubs,windowKey,{type:'annotations_clear',pane,windowKey,id})
    return json({ok:true,cleared:id??'all'})
   }
   if(action!=='add'||(batch!==undefined&&Object.keys(single).length))throw new RequestError('Expected a single annotation or pins',400)
   const pins=sanitizeAnnotations(batch===undefined?[single]:batch)
   this.store.saveAnnotations(binding.id,pane,pins)
   this.emitMap(this.winSubs,windowKey,{type:'annotations',pane,windowKey,pins})
   return json({ok:true,count:pins.length,ids:pins.map(pin=>pin.id)})
  }
  if(p==='/api/worker-defaults'&&req.method==='POST'){
   if(caller.role!=='host')throw new RequestError('Worker defaults require the window client',403)
   const input=await body(req)
   const source=this.handoffSource(req,input)
   if(!source)throw new RequestError('Worker defaults require a controller',403)
   const {agent,model,effort}=input
   if(!agent)this.workerDefaults.delete(source.id)
   else{
    const catalog=this.store.agentCatalog(agent)[0]
    const selected=model?catalog?.models.find(m=>m.id===model):undefined
    const efforts=selected?.efforts??catalog?.efforts??effortsForAgent(agent)
    if(!this.agentSpecs(agent).some(a=>a.ready)||model&&!selected||effort&&!efforts?.includes(effort))
      throw new RequestError('Worker option unavailable',400)
    this.workerDefaults.set(source.id,{agent,model,effort})
   }
   return json({ok:true})
  }
  if(p==='/api/handoff/options'&&req.method==='GET'){
   const binding=req.headers.get('x-tern-widget')==='1'
    ?this.handoffSource(req,{pane:req.headers.get('x-tern-pane')??'',window_key:u.searchParams.get('window_key')??undefined})
    :this.sessions.current(req,false)
   const agent=u.searchParams.get('agent')??undefined
   const cached=agent?this.store.agentCatalog(agent)[0]:undefined
   const recent_models:{agent:string;model:string;name?:string;effort?:string;efforts?:string[]}[]=this.store.recentModels(agent,binding?.id)
   if(cached){
    const recent=new Map(recent_models.map(row=>[row.model.toLowerCase(),row]))
    for(const {id,name,efforts} of cached.models){
     let row=recent.get(id.toLowerCase())
     if(!row){row={agent:cached.agentId,model:id};recent_models.push(row)}
     if(name&&name!==id)row.name=name
     if(efforts!==undefined)row.efforts=efforts
    }
   }
   return json({
    agents:handoffAgents(this.opts),recent_models,
    models:cached?.models??[],
    efforts:cached?.efforts??(agent?effortsForAgent(agent):undefined),
   })
  }
  if(p==='/api/handoff'&&req.method==='POST'){
   server?.timeout(req,0)
   const binding=this.sessions.current(req,true),input=await body(req)
   return json(await this.handoffSession(input,this.handoffSource(req,input,binding),req.signal))
  }
  const hm=p.match(/^\/api\/handoffs\/([^/]+)\/(\w+)$/)
  if(hm){
   const[,id,act]=hm
   if(act==='read'&&req.method==='GET'){
    const binding=this.sessions.current(req,false),handoff=this.store.handoff(id)
    if(handoff&&(handoff.sourceCoordinatorId||handoff.targetCoordinatorId)&&
     (!binding||(binding.id!==handoff.sourceCoordinatorId&&binding.id!==handoff.targetCoordinatorId)))throw new RequestError('handoff belongs to another coordinator',403)
    return json(this.readHandoff(id,Number(u.searchParams.get('offset')??0)))
   }
   if(act==='launched'&&req.method==='POST'){
    this.requireWindow(req)
    const b=await body(req)
    const resolve=b.request_id===id&&this.handoffLaunches.get(id)
    if(resolve){
     this.handoffLaunches.delete(id)
     resolve({ok:b.ok===true,targetPane:typeof b.target_pane==='string'?b.target_pane:undefined,targetWindowKey:typeof b.window_key==='string'?b.window_key:undefined,connection:typeof b.target_connection==='string'?b.target_connection:undefined,error:b.error})
    }
    return json({ok:true})
   }
  }
  const paneMode=p.match(/^\/api\/panes\/([^/]+)\/mode$/)
  if(paneMode&&req.method==='POST'){
   const binding=this.sessions.current(req,true),mode=normalizePermissionMode((await body(req))?.mode)
   const pane=decodeURIComponent(paneMode[1])
   this.checkPane(binding,pane)
   if(binding)this.requireBinding(binding)
   if(!binding&&this.coordinators.current(pane))throw new RequestError('managed pane requires a coordinator connection',403)
   if(!mode)return json({error:'invalid permission mode'},{status:400})
   this.paneModes.set(pane,mode)
   if(binding&&!binding.readOnly)this.coordinators.setMode(binding.id,mode)
   return json({ok:true})
  }
  const native=p.match(/^\/api\/panes\/([^/]+)\/native-agents$/)
  if(native&&req.method==='POST'){
   const input=await body(req),binding=this.sessions.current(req,true)
   if(caller.role!=='coordinator'||binding?.provider!=='omp')throw new RequestError('omp coordinator required',403)
   this.checkPane(binding,decodeURIComponent(native[1]))
   const {pane,generation}=binding
   if(String(generation)!==req.headers.get('x-tern-generation'))throw new RequestError('stale coordinator attachment',409)
   const agents=parseNativeAgents(input?.agents)
   const previous=this.nativeAgents.get(pane)
   if(!agents.length){
    if(this.nativeAgents.delete(pane))this.notifyStatus()
   }else if(previous?.generation!==generation||!isDeepStrictEqual(previous.agents,agents)){
    this.nativeAgents.set(pane,{generation,agents})
    this.notifyStatus()
   }
   return json({ok:true})
  }
  const paneModel=p.match(/^\/api\/panes\/([^/]+)\/model$/)
  if(paneModel&&req.method==='POST'){
   const binding=this.sessions.current(req,true),raw=(await body(req))?.model
   const pane=decodeURIComponent(paneModel[1])
   this.checkPane(binding,pane)
   if(binding)this.requireBinding(binding)
   if(!binding&&this.coordinators.current(pane))throw new RequestError('managed pane requires a coordinator connection',403)
   if(raw!==undefined&&raw!==null&&typeof raw!=='string')return json({error:'invalid model'},{status:400})
   const model=typeof raw==='string'?raw.trim()||undefined:undefined
   const prevPane=this.paneModels.get(pane)
   if(model)this.paneModels.set(pane,model)
   else this.paneModels.delete(pane)
   const changed=binding&&!binding.readOnly?this.coordinators.setModel(binding.id,model):false
   if(changed||prevPane!==model)this.notifyStatus()
   return json({ok:true})
  }
  const pm=p.match(/^\/api\/panes\/([^/]+)\/transcript$/)
  if(pm&&req.method==='POST'){
   const b=await body(req),pane=decodeURIComponent(pm[1]),binding=this.sessions.current(req,true)
   this.checkPane(binding,pane)
   const capture=b.request_id&&this.transcriptCaptures.get(String(b.request_id))
   if(capture&&capture.pane===pane){
    if(capture.binding)this.requireBinding(capture.binding)
    else if(binding||this.coordinators.current(pane))throw new RequestError('stale transcript capture',409)
    this.transcriptCaptures.delete(String(b.request_id))
    capture.resolve({turns:Array.isArray(b.turns)?b.turns:undefined,cwd:typeof b.cwd==='string'?b.cwd:undefined,sourceAgent:typeof b.source_agent==='string'?b.source_agent:undefined,modeLabel:typeof b.mode_label==='string'&&b.mode_label.trim()?b.mode_label.trim():undefined})
   }
   return json({ok:true})
  }
  if(p==='/api/workers/followup'&&req.method==='POST'){
   if(caller.role!=='coordinator')throw new RequestError('coordinator required',403)
   const binding=this.sessions.current(req,true)
   if(!binding)throw new RequestError('coordinator connection required',403)
   const input=await body(req)
   this.requireBinding(binding)
   this.checkPane(binding,input?.pane)
   server?.timeout(req,0)
   return json(await sendWorkerBatch(this,binding,input))
  }
  if(req.method==='POST'&&(p==='/api/worker/siblings'||p==='/api/worker/read'||p==='/api/worker/message')){
   if(caller.role!=='worker')throw new RequestError('worker capability required',403)
   const {dispatch}=caller,{workerId,id}=dispatch
   const owner=this.store.worker(workerId)?.coordinatorId
   const reply=p==='/api/worker/message'?this.sideReply(req,dispatch):undefined
   const b=await body(req)
   if(this.closed)throw new RequestError('broker stopped',409)
   const worker=this.store.worker(workerId)
   if(!owner||worker?.coordinatorId!==owner||worker.dismissed||textOnlyReport(worker)||b?.worker_id!==workerId||
    b.dispatch_id!==undefined&&b.dispatch_id!==id)
    throw new RequestError('worker capability does not match the requested worker',403)
   if(reply){
    if(b.reply_to!==reply||b.to!==undefined||this.sideReply(req,dispatch)!==reply)
     throw new RequestError('worker capability does not match the pending reply',403)
   }else if(!this.activeWorker(req,dispatch))throw new RequestError('worker capability does not match the active dispatch',403)
   if(p==='/api/worker/siblings')return json({workers:this.siblings.roster(workerId)})
   if(p==='/api/worker/read')return json(this.siblings.read(workerId,b.target_id,b.view,b.offset))
   server?.timeout(req,0)
   return json(await this.siblings.send(workerId,id,b))
  }
  if(p==='/api/worker/overseer'&&req.method==='POST'){
   if(caller.role!=='worker')throw new RequestError('worker capability required',403)
   const {dispatch}=caller
   const b=await body(req)
   if(!this.activeWorker(req,dispatch)||!this.store.worker(dispatch.workerId))
    throw new RequestError('worker capability does not match the active dispatch',403)
   if(!b||typeof b!=='object'||Array.isArray(b))throw new RequestError('Invalid overseer event',400)
   if(b.worker_id!==undefined&&b.worker_id!==dispatch.workerId||b.dispatch_id!==undefined&&b.dispatch_id!==dispatch.id)
    throw new RequestError('worker capability does not match the active dispatch',403)
   if(b.kind!=='permission')throw new RequestError('Worker overseer events must be permission evidence',400)
   const evidence=sanitizeEvidence({...b,kind:'permission',workerId:dispatch.workerId,dispatchId:dispatch.id})
   if(!evidence)throw new RequestError('Invalid overseer event',400)
   return json(this.overseerEvent(dispatch.workerId,dispatch.id,evidence))
  }
  if(p==='/api/worker/annotations'&&req.method==='POST')return json(this.workerAnnotations(req,caller,await body(req)))
  if(p==='/api/worker/report'&&req.method==='POST'){const b=await body(req),{workerId,dispatchId}=this.workerScope(req,caller,b);return json(this.reportDone(workerId,dispatchId,b.report))}
  if(p==='/api/worker/progress'&&req.method==='POST'){const b=await body(req),{workerId,dispatchId}=this.workerScope(req,caller,b);return json(this.progress(workerId,dispatchId,b))}
  if(p==='/api/worker/widgets'){
   if(req.method!=='POST')throw new RequestError('method not allowed',405)
   if(caller.role!=='worker')throw new RequestError('worker capability required',403)
   const b=await body(req),{workerId,dispatchId}=this.workerScope(req,caller,b)
   if(!dispatchId||this.store.activeDispatchFor(workerId)?.id!==dispatchId)throw new RequestError('worker capability does not match the active dispatch',403)
   return json(this.createWorkerWidget(workerId,dispatchId,b))
  }
  if(p==='/api/worker/ask'&&req.method==='POST'){
   server?.timeout(req,0)
   const b=await body(req),{workerId,dispatchId}=this.workerScope(req,caller,b)
   return json({answer:await this.askCoordinator(workerId,dispatchId,b.question,b.options,'question',req.signal)})
  }
  const take=p.match(/^\/api\/workers\/([^/]+)\/queue\/([^/]+)\/take$/)
  if(take&&req.method==='POST'){
   if(caller.role!=='coordinator')throw new RequestError('coordinator required',403)
   const binding=this.sessions.current(req,true),id=decodeURIComponent(take[1])
   this.sessions.guardWorker(binding,id)
   const worker=this.store.worker(id)
   if(!worker)return json({error:'unknown worker'},{status:404})
   const message=this.store.takeQueuedWorkerMessage(id,decodeURIComponent(take[2]))
   if(!message)return json({error:'message is no longer queued'},{status:409})
   this.pendingSteers.get(id)?.messages.delete(message.id)
   if(!this.store.hasPendingWorkerMessages(id))this.clearSteer(id)
   this.emitWorkerTray(worker)
   this.workerDirty(id)
   return json(message)
  }
  const thumb=p.match(/^\/api\/workers\/([^/]+)\/thumbnail$/)
  if(thumb){
   if(req.method!=='GET')return json({error:'method not allowed'},{status:405,headers:{Allow:'GET'}})
   const id=decodeURIComponent(thumb[1])
   const binding=this.sessions.current(req,false)
   this.checkPane(binding,undefined)
   this.sessions.guardWorker(binding,id)
   if(!this.store.worker(id))return json({error:'unknown worker'},{status:404})
   const hash=u.searchParams.get('hash')??''
   if(!/^[0-9a-f]{64}$/.test(hash))throw new RequestError('invalid or missing hash',400)
   const bytes=this.store.toolThumbnail(id,hash)
   if(!bytes)return json({error:'thumbnail not found'},{status:404})
   return new Response(Buffer.from(bytes.buffer as ArrayBuffer,bytes.byteOffset,bytes.byteLength),{headers:{'Content-Type':'application/octet-stream','Cache-Control':'private, max-age=31536000, immutable','X-Content-Type-Options':'nosniff'}})
  }
  const m=p.match(/^\/api\/workers\/([^/]+)\/(\w+)$/)
  if(m){
   const id=decodeURIComponent(m[1]),act=m[2],post=req.method==='POST'
   const b=post?await body(req):{}
   const binding=this.sessions.current(req,act!=='read'&&act!=='view')
   this.checkPane(binding,b.pane)
   if(act==='reply'&&post){
    const q=this.store.getQuestion(b.question_id)
    if(!q)return json({error:'unknown question'},{status:404})
    if((id!=='x'&&q.workerId!==id)||(b.worker_id!==undefined&&b.worker_id!==q.workerId))throw new RequestError('question does not match the worker',403)
    this.sessions.guardWorker(binding,q.workerId)
    const result=this.replyToWorker(q.id,b.answer??'')
    return json(result,{status:result.ok?200:409})
   }
   this.sessions.guardWorker(binding,id)
   if(!this.store.worker(id))return json({error:'unknown worker'},{status:404})
   if(act==='draft'&&(post||req.method==='GET')){
    if(caller.role!=='coordinator'||!binding?.sessionId)throw new RequestError('worker drafts require a bound session',403)
    if(!post)return json({text:this.store.workerDraft(binding.id,binding.sessionId,id)??''})
    if(typeof b.text!=='string')throw new RequestError('expected draft text',400)
    this.store.saveWorkerDraft(binding.id,binding.sessionId,id,b.text)
    return json({ok:true})
   }
   if(act==='plan'&&post){
    const result=this.decidePlan(id,b)
    return json(result,{status:result.ok?200:409})
   }
   if(act==='stop'&&post)return json(await this.stopWorker(id,b))
   if(act==='dismiss'&&post)return json(this.dismissWorker(id))
   if(act==='retry'&&post){
    if(!binding||caller.role!=='coordinator')throw new RequestError('Retry requires a controller',403)
    this.requireBinding(binding)
    return json(this.retryWorker(id,b.dispatch_id))
   }
   if(act==='followup'&&post){
    if(b.worker_ids!==undefined)throw new RequestError('Specify either worker_id or worker_ids',400)
    const receipt=await this.sendToWorker(id,b.task??'',b.mode??'queue',binding,b.images)
    return json(receipt,{status:b.images&&'error'in receipt?409:200})
   }
   if(act==='read'&&(post||req.method==='GET')){
    const mark=!binding?.readOnly&&u.searchParams.get('mark')!=='false'
    if(mark)this.sessions.current(req,true)
    return json(this.readWorker(id,Number(u.searchParams.get('offset')??b.offset??0),u.searchParams.get('view')??b.view??'summary',mark))
   }
   if(act==='view'&&req.method==='GET')return json(this.workerView(id,binding))
  }
  if((p==='/tray/stream'||p==='/omp/stream')&&req.method==='GET'){
   server?.timeout(req,0)
   const binding=this.sessions.current(req,false),kind=p==='/tray/stream'?'tray':'omp'
   const pane=binding?.pane??u.searchParams.get('pane')??''
   if(!pane&&kind==='omp')return json({error:'pane is required'},{status:400})
   if(binding&&kind==='omp'&&binding.provider!=='omp')throw new RequestError('omp stream requires an omp coordinator',403)
   if(binding&&kind==='tray'&&u.searchParams.get('acpWakes')==='1')this.sessions.enableAcpWakes(binding)
   const trusted=kind==='tray'&&!!binding&&req.headers.get('x-tern-remote-approvals')==='1'&&req.headers.get('authorization')===`Bearer ${this.hostToken}`
   return this.paneStream(pane,kind,binding,trusted)
  }
  if(p==='/window/stream'){
   this.requireWindow(req)
   server?.timeout(req,0)
   const windowKey=u.searchParams.get('windowKey')??''
   return this.stream(this.winSubs,windowKey,()=>({type:'snapshot',...widgetSnapshot(this),wakes:this.windowWakes(windowKey),workerPins:this.windowWorkerPins(windowKey),workerAnnotations:this.windowWorkerAnnotations(windowKey)}),undefined,undefined,caller.role==='host'?undefined:x=>x.type!=='remote_request',caller.role==='host')
  }
  if(p==='/window/event'&&req.method==='POST'){
   const x=await body(req)
   if(x?.kind==='pane_adopted'){
    if(caller.role!=='host')throw new RequestError('pane adoption requires the host token',403)
    this.requireWindow(req)
    return json({ok:this.sessions.adopt(x.ev??{},x.windowKey)})
   }
   const binding=this.sessions.current(req,true)
   if(binding&&x.kind!=='wake_delivered'&&x.kind!=='wake_failed')throw new RequestError('window event requires the window client',403)
   return json(this.windowEventResult(x,binding))
  }
  if(p==='/status'){
   const binding=this.sessions.current(req,false)
   return json({
    workers:binding?this.store.workersForCoordinator(binding.id,true):this.store.legacyWorkers(undefined,true),
    available_agents:discoverAgents(this.opts).map(({env,...agent})=>agent),
    windowSubscribers:[...this.winSubs.values()].reduce((total,subs)=>total+subs.size,0),
    traySubscribers:[...this.traySubs.values()].reduce((total,subs)=>total+subs.size,0),
   })
  }
  return json({error:'not found'},{status:404})
 }
 private async overseerRoute(req:Request,u:URL,caller:Caller){
  const p=u.pathname
  if(p==='/api/overseer'){
   if(caller.role!=='host')throw new RequestError('Overseer sessions require the host token',403)
   if(req.method==='GET'){
    const offset=Number(u.searchParams.get('offset')??0)
    if(!Number.isSafeInteger(offset)||offset<0)throw new RequestError('Invalid overseer offset',400)
    return json({sessions:this.overseer.sessions(offset)})
   }
   if(req.method!=='POST')throw new RequestError('Method not allowed',405)
   const input=await body(req)
   if(!input||typeof input!=='object'||Array.isArray(input)||typeof input.action!=='string'||overseerHostActions[input.action as Action['action']]!==true)throw new RequestError('Invalid overseer action',400)
   return json(await this.overseer.action(input as Action))
  }
  if(caller.role!=='coordinator')throw new RequestError('Overseer requires an attached coordinator session',403)
  const binding=this.overseerBinding(req,p==='/api/overseer/action'||p==='/api/overseer/event')
  if(p==='/api/overseer/current'){
   if(req.method!=='GET')throw new RequestError('Method not allowed',405)
   const offset=Number(u.searchParams.get('offset')??0)
   if(!Number.isSafeInteger(offset)||offset<0)throw new RequestError('Invalid overseer offset',400)
   return json(this.overseer.snapshot(binding,offset))
  }
  if(p==='/api/overseer/status'){
   if(req.method!=='GET')throw new RequestError('Method not allowed',405)
   return json(this.overseer.status(binding))
  }
  if(p==='/api/overseer/action'){
   if(req.method!=='POST')throw new RequestError('Method not allowed',405)
   const input=await body(req)
   if(!input||typeof input!=='object'||Array.isArray(input)||typeof input.action!=='string'||overseerCoordinatorActions[input.action as Action['action']]!==true)
    throw new RequestError('Overseer action is not available to coordinators',403)
   if(input.coordinatorId!==undefined&&input.coordinatorId!==binding.id)throw new RequestError('overseer action coordinator does not match binding',403)
   if(input.generation!==undefined&&input.generation!==binding.generation)throw new RequestError('stale overseer generation',409)
   if((input.action==='override'||input.action==='interrupt')&&input.confirmed!==true)
    throw new RequestError('Overseer override and interrupt require confirmation',400)
   this.requireBinding(binding)
   const result=await this.overseer.action({...input,coordinatorId:binding.id,generation:binding.generation} as Action)
   this.requireBinding(binding)
   return json({...this.overseer.snapshot(binding),delivery:result.delivery})
  }
  if(p==='/api/overseer/event'){
   if(req.method!=='POST')throw new RequestError('Method not allowed',405)
   const input=await body(req)
   if(!input||typeof input!=='object'||Array.isArray(input))throw new RequestError('Invalid overseer event',400)
   const sessionId=input.sessionId
   if(sessionId!==undefined&&typeof sessionId!=='string')throw new RequestError('Invalid overseer session',400)
   if(sessionId!==undefined&&sessionId!==binding.sessionId)throw new RequestError('overseer event session does not match binding',403)
   const evidence=this.overseerEvidence(input,binding)
   if(!evidence)throw new RequestError('Invalid overseer event',400)
   return json(this.overseer.event(binding,evidence))
  }
  throw new RequestError('not found',404)
 }
 private remoteStream(controller:RemoteController,binding:CoordinatorBinding,name:string,args:unknown,request:AbortSignal,auto:boolean){
  const abort=new AbortController(),encoder=new TextEncoder()
  let closed=false
  const disconnect=()=>abort.abort()
  const stream=new ReadableStream<Uint8Array>({
   start:output=>{
    const close=()=>{
     request.removeEventListener('abort',disconnect)
     abort.signal.removeEventListener('abort',close)
     if(!closed)output.close()
     closed=true
    }
    const send=(frame:unknown)=>{
     if(!closed)output.enqueue(encoder.encode(JSON.stringify(frame)+'\n'))
    }
    if(request.aborted)return close()
    request.addEventListener('abort',disconnect,{once:true})
    abort.signal.addEventListener('abort',close,{once:true})
    const run=async()=>{
     try{
      const result=await controller.tool(binding,name,args,abort.signal,(progress,host)=>send({progress,host}),auto)
      send({result})
     }catch(error){send({error:this.remoteError(error).message})}
     finally{close()}
    }
    void run()
   },
   cancel(){closed=true;disconnect()},
  })
  return new Response(stream,{headers:{'content-type':'application/x-ndjson'}})
 }
 private remoteBinding(req:Request){
  const pane=req.headers.get('x-tern-pane'),connection=req.headers.get('x-tern-connection'),generation=req.headers.get('x-tern-generation')
  if(!pane||!connection||!generation)throw new RequestError('coordinator binding headers are required',400)
  if(!/^\d+$/.test(generation))throw new RequestError('invalid coordinator generation',400)
  const binding=this.sessions.current(req,true)
  if(!binding)throw new RequestError('coordinator attachment is required',400)
  if(binding.generation!==Number(generation))throw new RequestError('stale coordinator attachment',409)
  if(!binding.sessionId)throw new RequestError('coordinator session required',403)
  return binding
 }
 private remoteError(error:unknown){
  if(error instanceof RequestError)return error
  const message=error instanceof Error?error.message:String(error)
  const status=error&&typeof error==='object'&&'status'in error&&typeof error.status==='number'?error.status:
   /\b(stale|expired|changed)\b/i.test(message)?409:/read.only|foreign|scope|belong|does not match|forbidden|denied|not allowed|permission/i.test(message)?403:400
  return new RequestError(message,status)
 }
 private overseerBinding(req:Request,write:boolean){
  const pane=req.headers.get('x-tern-pane'),connection=req.headers.get('x-tern-connection'),generation=req.headers.get('x-tern-generation')
  if(!pane||!connection||!generation)throw new RequestError('coordinator binding headers are required',400)
  if(!/^\d+$/.test(generation))throw new RequestError('invalid coordinator generation',400)
  const binding=this.sessions.current(req,write)
  if(!binding)throw new RequestError('coordinator attachment is required',400)
  if(binding.generation!==Number(generation))throw new RequestError('stale coordinator attachment',409)
  return binding
 }
 private overseerEvidence(input:any,binding:CoordinatorBinding){
  const {sessionId,...raw}=input
  if(typeof raw.workerId==='string'&&!raw.workerId)throw new RequestError('Invalid overseer worker',400)
  if(typeof raw.dispatchId==='string'&&!raw.dispatchId)throw new RequestError('Invalid overseer dispatch',400)
  if(raw.workerId!==undefined&&typeof raw.workerId!=='string')throw new RequestError('Invalid overseer worker',400)
  if(raw.dispatchId!==undefined&&typeof raw.dispatchId!=='string')throw new RequestError('Invalid overseer dispatch',400)
  if(raw.workerId!==undefined){
   this.sessions.guardWorker(binding,raw.workerId)
   if(!this.store.worker(raw.workerId))throw new RequestError('worker does not belong to this coordinator',403)
  }
  if(raw.dispatchId!==undefined){
   const dispatch=this.store.dispatch(raw.dispatchId)
   if(!dispatch||(raw.workerId!==undefined&&dispatch.workerId!==raw.workerId)||!this.store.worker(dispatch.workerId))
    throw new RequestError('dispatch does not belong to this coordinator',403)
   if(raw.workerId===undefined)this.sessions.guardWorker(binding,dispatch.workerId)
  }
  return sanitizeEvidence(raw)
 }
 private overseerActive(coordinatorId:string){
  if(this.overseerHandle)return true
  try{return !!this.storeHandle?.db.query<{one:number},[string]>('SELECT 1 AS one FROM overseer_policies WHERE coordinatorId=?').get(coordinatorId)}catch{return false}
 }
 private overseerPolicyState(coordinatorId:string){
  try{
   return this.storeHandle?.db.query<{paused:number;epoch:string;generation:number},[string]>(
    'SELECT paused,epoch,generation FROM overseer_policies WHERE coordinatorId=?'
   ).get(coordinatorId)
  }catch{return undefined}
 }
 private overseerDecisionState(id:string){
  try{
   return this.storeHandle?.db.query<{coordinatorId:string;dispatchId:string|null;action:string},[string]>(
    'SELECT coordinatorId,dispatchId,action FROM overseer_decisions WHERE id=?'
   ).get(id)
  }catch{return undefined}
 }
 private overseerProvenanceValid(p:OverseerMessageProvenance,workerId:string):boolean{
  if(this.closed||!p||typeof p.decisionId!=='string'||!p.decisionId||typeof p.coordinatorId!=='string'||!p.coordinatorId||
   typeof p.dispatchId!=='string'||!p.dispatchId||typeof p.epoch!=='string'||typeof p.brokerEpoch!=='string')return false
  if(p.brokerEpoch!==this.epoch)return false
  const worker=this.store.worker(workerId)
  if(!worker||worker.dismissed||worker.coordinatorId!==p.coordinatorId)return false
  const binding=this.coordinators.byId(p.coordinatorId)
  if(!binding||!binding.connection||binding.readOnly||binding.generation!==p.generation)return false
  const policy=this.overseerPolicyState(p.coordinatorId)
  if(!policy||policy.paused||policy.epoch!==p.epoch||policy.generation!==p.generation)return false
  if(!p.decisionId.startsWith('chat:')){
   const decision=this.overseerDecisionState(p.decisionId)
   if(!decision||decision.coordinatorId!==p.coordinatorId||decision.dispatchId!==p.dispatchId)return false
   if(!['pending','sending','queued','interrupting'].includes(decision.action))return false
  }
  return this.store.latestDispatchFor(workerId)?.id===p.dispatchId
 }
 private cancelQueuedOverseerDelivery(row:{workerId:string;messageId:string}):boolean{
  const taken=this.store.takeQueuedWorkerMessage(row.workerId,row.messageId)
  this.store.deleteOverseerDelivery(row.messageId)
  if(!taken)return false
  const pending=this.pendingSteers.get(row.workerId)
  if(pending?.messages.delete(row.messageId)&&!pending.messages.size)this.clearSteer(row.workerId)
  const worker=this.store.worker(row.workerId)
  if(worker){this.emitWorkerTray(worker);this.workerDirty(row.workerId)}
  return true
 }
 revalidateOverseerDeliveries(workerId?:string):number{
  if(this.closed)return 0
  let cancelled=0
  for(const row of this.store.overseerDeliveries(workerId)){
   if(this.overseerProvenanceValid(row,row.workerId))continue
   if(this.cancelQueuedOverseerDelivery(row))cancelled++
  }
  return cancelled
 }
 cancelOverseerDeliveries(coordinatorId:string,decisionIds?:readonly string[]):number{
  if(this.closed||typeof coordinatorId!=='string'||!coordinatorId)return 0
  let cancelled=0
  for(const row of this.store.overseerDeliveriesForCoordinator(coordinatorId,decisionIds)){
   if(this.cancelQueuedOverseerDelivery(row))cancelled++
  }
  return cancelled
 }
 overseerEnforcing(workerId:string):boolean{
  if(this.closed||typeof workerId!=='string'||!workerId)return false
  const store=this.storeHandle
  if(!store)return false
  const worker=store.worker(workerId)
  if(!worker?.coordinatorId)return false
  const dispatch=store.activeDispatchFor(workerId)
  if(!dispatch)return false
  const binding=this.coordinators.byId(worker.coordinatorId)
  if(!binding||!this.overseerActive(binding.id))return false
  try{
   const status=this.overseer.status(binding)
   return status.enabled===true&&status.mode==='enforce'
  }catch{return false}
 }
 overseerEvent(workerId:string,dispatchId:string,event:Evidence):{block:boolean;reason?:string}{
  if(this.closed||typeof workerId!=='string'||typeof dispatchId!=='string'||!workerId||!dispatchId)return{block:false}
  const store=this.storeHandle
  if(!store)return{block:false}
  const worker=store.worker(workerId),dispatch=store.dispatch(dispatchId)
  if(!worker||!dispatch||dispatch.workerId!==workerId)return{block:false}
  if(!worker.coordinatorId)return{block:false}
  const binding=this.coordinators.byId(worker.coordinatorId)
  if(!binding||!this.overseerActive(binding.id))return{block:false}
  const evidence=sanitizeEvidence({...event,workerId,dispatchId})
  if(!evidence)return{block:false}
  if(evidence.kind!=='permission'&&evidence.kind!=='tool'&&isOverseerInstruction(evidence.text))return{block:false}
  try{
   const result=this.overseer.event(binding,evidence)
   return result.block?{block:true,...(result.reason?{reason:result.reason}:{})}:{block:false}
  }catch(error){console.warn('Overseer event failed',error);return{block:false}}
 }
 private recordOverseerWorkerEvent(worker:WorkerRecord,dispatchId:string,evidence:Evidence){
  if(this.closed||!worker.coordinatorId)return
  if(evidence.kind==='assignment'&&!evidence.text)return
  const store=this.storeHandle
  if(!store)return
  const dispatch=store.dispatch(dispatchId)
  if(!dispatch||dispatch.workerId!==worker.id)return
  const binding=this.coordinators.byId(worker.coordinatorId)
  if(!binding||!this.overseerActive(binding.id))return
  const sanitized=sanitizeEvidence({...evidence,workerId:worker.id,dispatchId})
  if(!sanitized)return
  try{this.overseer.event(binding,sanitized)}catch(error){console.warn('Overseer event failed',error)}
 }
 private ompToolDetail(params:URLSearchParams,coordinatorId:string){
  const id=params.get('id'),name=params.get('name')
  if(!validOmpToolDetailId(id))throw new RequestError('invalid or missing id',400)
  if(!name||!ompToolNames.has(name))throw new RequestError('invalid or missing name',400)
  const record=this.ompToolDetails.get(coordinatorId,id,name)
  if(!record)throw new RequestError('tool detail not found',404)
  return record
 }
 private toolDetail(params:URLSearchParams,binding:CoordinatorBinding|undefined,pane:string){
  const required=(key:string)=>{
   const value=params.get(key)
   if(!value||/\s/.test(value))throw new RequestError(`invalid or missing ${key}`,400)
   return value
  }
  const missing=new RequestError('tool detail not found',404)
  const owns=(owner:string|undefined,sourcePane:string)=>binding?owner===binding.id:!owner&&sourcePane===pane
  const requireWorker=(workerId:string)=>{
   const worker=this.store.worker(workerId)
   if(!worker||!owns(worker.coordinatorId,worker.pane))throw missing
  }
  switch(required('tool')){
   case 'message_session':{
    const row=this.store.peerMessage(required('id'))
    if(!row||row.fromCoordinatorId!==binding?.id)throw missing
    const target=this.coordinators.byId(row.toCoordinatorId)
    return {message:row.body,to:target&&{name:folderBasename(target.cwd)||target.provider,provider:target.provider,model:target.model}}
   }
   case 'send_to_worker':{
    const workerId=required('worker_id')
    if(params.get('message_id')){
     const messageId=required('message_id')
     requireWorker(workerId)
     const message=this.store.workerMessage(workerId,messageId)
     if(!message)throw missing
     return {task:message.task}
    }
    const delivery=params.get('delivery')
    if(delivery==='steered'||delivery==='adapter_started'){
     const dispatchId=delivery==='steered'||params.has('dispatch_id')?required('dispatch_id'):undefined
     requireWorker(workerId)
     const header=delivery==='steered'?steerHeader:adapterTurnHeader
     const prefix=params.get('prefix')?.replace(/…$/,'')??''
     const task=this.store.uniqueSystemEntry(workerId,header,prefix,dispatchId)
     if(task===undefined)throw missing
     return {task}
    }
    if(delivery!==null&&delivery!=='started'&&delivery!=='interrupted')throw missing
    const dispatchId=required('dispatch_id')
    requireWorker(workerId)
    const dispatch=this.store.dispatch(dispatchId)
    if(!dispatch||dispatch.workerId!==workerId)throw missing
    return {task:dispatch.task}
   }
   case 'reply_to_worker':{
    const row=this.store.getQuestion(required('id'))
    if(row?.answer==null)throw missing
    requireWorker(row.workerId)
    return {answer:row.answer,worker_id:row.workerId,question:row.question}
   }
   case 'handoff_session':{
    const row=this.store.handoff(required('id'))
    if(!row||!owns(row.sourceCoordinatorId,row.sourcePane))throw missing
    return {brief:row.brief,next_step:row.nextStep,placement:row.placement,agent:row.targetAgent,model:row.targetModel,effort:row.targetEffort}
   }
   case 'annotate_chat':{
    const ids=required('ids').split(',',17)
    if(ids.length>16)throw new RequestError('too many annotation ids',400)
    const rows=this.store.annotationsByIds(ids.map(annotationId))
    if(rows.length!==ids.length||rows.some(row=>!owns(row.coordinatorId,row.pane)))throw missing
    return {pins:rows.map(({id,quote,badge,note,tone,look})=>({id,quote,badge,note,tone,look}))}
   }
   default:throw new RequestError('unknown tool',400)
  }
 }
 private artifact(id:string,grant?:string){
  let html=readHtmlArtifact(this.opts.dataDir,id)
  if(html===undefined)return new Response('Not found',{status:404})
  const widget=isSafeArtifactId(id)?this.store.getWidget(id):undefined
  if(widget?.workerId&&widget.kind==='html'&&grant&&this.validWidgetGrant(widget,grant)){
   const bridge=this.widgetBridge(widget),head=/<head\b[^>]*>/i.exec(html)
   const at=head?head.index+head[0].length:html.indexOf('</head>')
   if(bridge&&at>=0)html=html.slice(0,at)+bridge+html.slice(at)
  }
  return new Response(html,{headers:{
   'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':ARTIFACT_CSP,
   'X-Content-Type-Options':'nosniff','Cache-Control':'no-store',
  }})
 }
 private widgetPane(req:Request,u:URL,pane?:string){
  const header=req.headers.get('x-tern-pane'),query=u.searchParams.get('pane')
  const scope=header??query??pane
  if((pane!==undefined&&pane!==scope)||(query!==null&&query!==scope))throw new RequestError('conflicting widget pane scope',403)
  return scope
 }
 private guardWidget(widget:WidgetRecord,req:Request,u:URL,write:boolean,pane?:string){
  const binding=this.sessions.current(req,write)
  const scope=this.widgetPane(req,u,pane)??process.env.TERN_PANE??'pane'
  const owner=widget.workerId?this.store.worker(widget.workerId)?.coordinatorId:widget.coordinatorId
  if(binding){
   if(owner!==binding.id)throw new RequestError('widget belongs to another coordinator or pane',403)
  }else if(widget.workerId||widget.coordinatorId!==undefined||scope!==widget.pane||this.coordinators.current(scope)){
   throw new RequestError('widget belongs to another coordinator or pane',403)
  }
  return binding
 }
 private grantToken(widget:WidgetRecord,ownerId:string,generation:number){
  return createHmac('sha256',this.token).update(['widget-grant',widget.id,widget.workerId??'',widget.dispatchId??'',ownerId,String(generation),this.epoch].join('|')).digest('hex')
 }
 private widgetGrant(widget:WidgetRecord){
  if(!widget.workerId||widget.kind!=='html'||widget.brokerEpoch!==this.epoch)return
  if(!widget.dispatchId||this.store.activeDispatchFor(widget.workerId)?.id!==widget.dispatchId)return
  const worker=this.store.worker(widget.workerId)
  if(!worker)return
  if(!worker.coordinatorId){
   if(widget.generation!==0)return
   return this.grantToken(widget,'',0)
  }
  const owner=this.coordinators.byId(worker.coordinatorId)
  if(!owner||owner.readOnly||!owner.connection||widget.generation!==owner.generation)return
  return this.grantToken(widget,owner.id,owner.generation)
 }
 private validWidgetGrant(widget:WidgetRecord,grant:string){
  const expected=this.widgetGrant(widget)
  if(!expected)return false
  const a=Buffer.from(grant),b=Buffer.from(expected)
  return a.length===b.length&&timingSafeEqual(a,b)
 }
 private widgetBridge(widget:WidgetRecord){
  if(!widget.actionToken)return ''
  return widgetBridgeScript(widget.id,`${this.url}/api/widgets/${widget.id}/event`,widget.actionToken)
 }
 private publicWidget(widget:WidgetRecord,binding?:CoordinatorBinding){
  const {actionToken,htmlPath,brokerEpoch,...visible}=widget
  if(visible.coordinatorId===undefined)delete visible.coordinatorId
  if(visible.workerId===undefined)delete visible.workerId
  if(visible.dispatchId===undefined)delete visible.dispatchId
  if(visible.promoted===undefined)delete visible.promoted
  if(visible.generation===undefined)delete visible.generation
  if(visible.kind==='html'){
   const grant=binding?.readOnly?undefined:this.widgetGrant(widget)
   visible.url=`${this.url}/artifacts/${visible.id}${grant?`?grant=${grant}`:''}`
  }
  if(binding){visible.pane=binding.pane;visible.windowKey=binding.windowKey}
  return visible
 }
 referenceWidget(input:unknown,binding?:CoordinatorBinding){
  if(!binding)throw new RequestError('coordinator connection required',403)
  const current=this.requireBinding(binding)
  const request=input&&typeof input==='object'&&!Array.isArray(input)?input as Record<string,unknown>:{}
  const widgetId=request.widget_id
  if(typeof widgetId!=='string'||!isSafeArtifactId(widgetId))throw new RequestError('invalid widget_id',400)
  const widget=this.store.getWidget(widgetId)
  if(!widget)throw new RequestError('unknown widget',404)
  if(!widget.workerId)throw new RequestError('reference requires a worker widget',400)
  const worker=this.store.worker(widget.workerId)
  if(!worker)throw new RequestError('unknown widget',404)
  if(worker.coordinatorId!==current.id)throw new RequestError('widget belongs to another coordinator',403)
  const placement=request.placement===undefined?widget.placement:request.placement
  if(placement!=='auto'&&placement!=='inline'&&placement!=='side')throw new RequestError('invalid widget placement',400)
  const changed=!widget.promoted||widget.placement!==placement
  if(changed)this.store.promoteWidget(widget.id,placement)
  const promoted=this.store.getWidget(widget.id)??{...widget,promoted:true,placement}
  if(changed){
   for(const viewer of this.sessions.viewers(worker.coordinatorId).filter(target=>target.connection))
    this.emitMap(this.traySubs,viewer.pane,{type:'render_widget',widget:this.publicWidget(promoted,viewer)})
   if(placement==='side'||(promoted.kind==='html'&&placement==='auto'&&process.platform==='win32'))this.openWidget(this.publicWidget(promoted,current))
  }
  return {ok:true,widget_id:promoted.id,kind:promoted.kind,title:promoted.title,placement:promoted.placement,...(promoted.kind==='html'?{url:`${this.url}/artifacts/${promoted.id}`}:{})}
 }
 createWorkerWidget(workerId:string,dispatchId:string,input:unknown){
  const worker=this.store.worker(workerId)
  if(!worker)throw new RequestError('unknown worker',404)
  const {html,...fields}=validateWorkerWidgetInput(input,worker)
  const id='a_'+randomBytes(8).toString('hex'),actionToken=randomBytes(16).toString('hex')
  const owner=worker.coordinatorId?this.coordinators.byId(worker.coordinatorId):undefined
  const widget:WidgetRecord={...fields,placement:'inline',id,actionToken,coordinatorId:undefined,workerId,dispatchId,promoted:false,generation:owner?.generation??0,brokerEpoch:this.epoch,pane:worker.pane,windowKey:worker.windowKey,createdAt:now()}
  if(html!==undefined){
   widget.url=`${this.url}/artifacts/${id}`
   widget.htmlPath=saveHtmlArtifact(this.opts.dataDir,id,wrapHtmlArtifact(html,{title:widget.title,widgetId:id}))
  }
  this.store.saveWidget(widget)
  this.workerDirty(workerId)
  return {ok:true,widget_id:id,kind:widget.kind,title:widget.title,placement:'inline'}
 }
 private openWidget(widget:WidgetRecord){
  this.emitMap(this.winSubs,widget.windowKey,{type:'open_widget',widget,node:widget.kind==='html'?undefined:buildCanvasNode(widget)})
 }
 createWidget(input:any,binding?:CoordinatorBinding){
  if(binding)this.requireBinding(binding)
  this.checkPane(binding,input?.pane)
  const pane=binding?.pane??input?.pane??process.env.TERN_PANE??'pane'
  const windowKey=binding?.windowKey??input?.window_key??input?.windowKey??''
  if(typeof pane!=='string'||!pane||typeof windowKey!=='string')throw new RequestError('invalid widget pane or window',400)
  if(!binding&&this.coordinators.current(pane))throw new RequestError('managed pane requires a coordinator connection',403)
  const {html,...fields}=validateWidgetInput(input)
  const id='a_'+randomBytes(8).toString('hex'),actionToken=randomBytes(16).toString('hex')
  const widget:WidgetRecord={...fields,id,actionToken,coordinatorId:binding?.id,pane,windowKey,createdAt:now()}
  if(html!==undefined){
   widget.url=`${this.url}/artifacts/${id}`
   const actionUrl=`${this.url}/api/widgets/${id}/event`
   widget.htmlPath=saveHtmlArtifact(this.opts.dataDir,id,wrapHtmlArtifact(html,{title:widget.title,widgetId:id,actionUrl,actionToken}))
  }
  this.store.saveWidget(widget)
  const visible=this.publicWidget(widget)
  this.emitMap(this.traySubs,pane,{type:'render_widget',widget:visible})
  if(widget.placement==='side'||(widget.kind==='html'&&widget.placement==='auto'&&process.platform==='win32'))this.openWidget(visible)
  return {ok:true,widget_id:id,kind:widget.kind,title:widget.title,placement:widget.placement,...(widget.url?{url:widget.url}:{})}
 }
 private async widgetEvent(req:Request,u:URL,id:string){
  const widget=isSafeArtifactId(id)&&this.store.getWidget(id)
  if(!widget)throw new RequestError('unknown widget',404)
  const token=widget.actionToken
  const authorized=token&&[req.headers.get('x-tern-widget-token'),u.searchParams.get('token')].some(value=>
   value!==null&&Buffer.byteLength(value)===Buffer.byteLength(token)&&timingSafeEqual(Buffer.from(value),Buffer.from(token)))
  const bearer=req.headers.get('authorization')
  const canvas=widget.kind!=='html'&&bearer===`Bearer ${this.hostToken}`
  if(canvas)this.requireWindow(req)
  if(!authorized&&!canvas&&bearer!==`Bearer ${this.token}`)throw new RequestError('unauthorized',401)
  const input=await body(req)
  if(canvas&&input?.event!=='action')throw new RequestError('canvas action required',403)
  const binding=!authorized&&!canvas?this.guardWidget(widget,req,u,true,input?.pane):undefined
  if(typeof input?.event!=='string'||!input.event.trim())throw new RequestError('widget event is required',400)
  const compact=(s:string)=>{
   const line=s.replace(/\s+/g,' ').trim()
   return token?line.replaceAll(token,'[redacted]'):line
  }
  const data=typeof input.data==='string'?input.data:JSON.stringify(input.data??{})
  const prefix=`[Widget "${compact(widget.title)}" (${id})] ${fitText(compact(input.event),120)}: `
  const summary=compact(data)
  const text=prefix+(summary.length+prefix.length<900?summary:summary.slice(0,898-prefix.length).replace(/[\uD800-\uDBFF]$/,'')+'…')
  if(widget.workerId)return await this.workerWidgetEvent(widget,text,binding)
  const {coordinatorId,windowKey,pane}=widget
  this.routeWake(this.store.wake({coordinatorId,windowKey,pane,kind:'wake_coordinator',text}),'owner')
  return json({ok:true})
 }
 private workerWidgetTarget(widget:WidgetRecord,binding?:CoordinatorBinding){
  const stale=()=>new RequestError('widget interaction is stale',409)
  if(widget.brokerEpoch!==undefined&&widget.brokerEpoch!==this.epoch)throw stale()
  const worker=this.store.worker(widget.workerId!)
  if(!worker||worker.dismissed)throw stale()
  if(worker.coordinatorId){
   const owner=this.coordinators.byId(worker.coordinatorId)
   if(!owner?.connection)throw stale()
   if(owner.readOnly)throw new RequestError('coordinator attachment is read-only',403)
   if(binding){
    if(binding.id!==worker.coordinatorId||binding.generation!==owner.generation||binding.connection!==owner.connection||
     (widget.generation!==undefined&&binding.generation!==widget.generation))throw stale()
   }else if(widget.generation!==undefined&&owner.generation!==widget.generation)throw stale()
  }else{
   if(binding)throw stale()
   if(widget.generation!==undefined&&widget.generation!==0)throw stale()
  }
  const active=this.store.activeDispatchFor(worker.id)
  if(!active||active.id!==widget.dispatchId||worker.status!=='running'||worker.interruptedAt!=null||this.interrupting.has(worker.id))throw stale()
  return {worker,active}
 }
 private async workerWidgetEvent(widget:WidgetRecord,text:string,binding?:CoordinatorBinding){
  let target=this.workerWidgetTarget(widget,binding)
  if(!this.store.hasPendingQuestion(target.worker.id)){
   const rt=this.runtimes.get(target.worker.id),turn=this.inFlight.get(target.worker.id)
   if(rt?.supportsSteer&&rt.steer&&turn){
    let result:SteerResult=false
    const invalidate=this.siblings.captureActivity(target.worker.id)
    try{result=await rt.steer(text)}catch{}
    if(result)invalidate()
    if(this.closed)throw new RequestError('broker stopped',409)
    const next=this.workerWidgetTarget(widget,binding)
    if(next.worker.coordinatorId!==target.worker.coordinatorId||next.active.id!==target.active.id)throw new RequestError('widget interaction is stale',409)
    target=next
    if(result==='startedNewTurn'){
     this.output(target.worker.id,target.active.id,'system',adapterTurnHeader+text)
     return json({ok:true,delivery:'started'})
    }
    if(result){
     this.output(target.worker.id,target.active.id,'system',steerHeader+text)
     return json({ok:true,delivery:'injected'})
    }
   }
  }
  this.store.enqueueWorkerMessage(target.worker.id,text)
  this.emitWorkerTray(this.store.worker(target.worker.id)!)
  this.workerDirty(target.worker.id)
  return json({ok:true,delivery:'queued'})
 }
 private chatToken(id:string){
  const version=this.store.db.query('SELECT total_changes() AS changes,data_version FROM pragma_data_version').get()
  return createHmac('sha256',this.hostToken).update(JSON.stringify([id,this.coordinators.byId(id),version])).digest('hex')
 }
 private requireWindow(req:Request){
  if(req.headers.has('x-tern-connection')||new URL(req.url).searchParams.has('connection'))throw new RequestError('window client required',403)
 }
 private workerAnnotations(req:Request,caller:Caller,b:any){
  if(caller.role!=='worker')throw new RequestError('worker capability required',403)
  if(!b||typeof b!=='object'||Array.isArray(b))throw new RequestError('Invalid annotation request',400)
  const {workerId}=this.workerScope(req,caller,b)
  if(this.store.activeDispatchFor(workerId)?.id!==caller.dispatch.id)
   throw new RequestError('worker capability does not match the active dispatch',403)
  const worker=this.store.worker(workerId)
  if(!worker)throw new RequestError('unknown worker',404)
  const target=this.workerPinTarget(b.target)
  const single={...b}
  delete single.action;delete single.pins;delete single.worker_id;delete single.dispatch_id;delete single.target
  const {action='add',pins:batch}=b
  const routes=this.workerParentRoutes(worker)
  if(action==='clear'){
   if(batch!==undefined||Object.keys(single).some(key=>key!=='id'))throw new RequestError('clear accepts only an optional id',400)
   const id=single.id===undefined?undefined:workerPinId(workerId,target,single.id)
   const removed=this.store.clearWorkerPins(workerId,target,id)
   if(target==='self'){
    this.clearWorkerPinIds(workerId,removed)
    this.workerDirty(workerId)
   }else for(const route of routes)this.emitWorkerParentClear(route,removed)
   return{ok:true,cleared:id??'all'}
  }
  if(action!=='add'||(batch!==undefined&&Object.keys(single).length))throw new RequestError('Expected a single annotation or pins',400)
  const prefix=`wpin:${target}:${workerId}:`
  const normalize=(value:any)=>value&&typeof value==='object'&&!Array.isArray(value)&&typeof value.id==='string'&&value.id.startsWith(prefix)?{...value,id:value.id.slice(prefix.length)}:value
  const pins=sanitizeAnnotations(batch===undefined?[normalize(single)]:Array.isArray(batch)?batch.map(normalize):batch)
  const dispatchId=caller.dispatch.id
  const stored:WorkerPin[]=pins.map(pin=>({...pin,id:workerPinId(workerId,target,pin.id),workerId,dispatchId,target,workerName:worker.name}))
  const existing=target==='coordinator'?new Map<string,WorkerPin>(this.store.workerPins(workerId,target).map(pin=>[pin.id,pin] as [string,WorkerPin])):undefined
  this.store.saveWorkerPins(stored)
  if(target==='self'){
   this.workerDirty(workerId)
  }else{
   for(const pin of stored){
    const previous=existing?.get(pin.id)
    if(previous&&(previous.dispatchId!==pin.dispatchId||previous.workerName!==pin.workerName||previous.quote!==pin.quote||
     previous.badge!==pin.badge||previous.note!==pin.note||previous.tone!==pin.tone||previous.look!==pin.look))
     for(const route of routes)this.emitWorkerParentClear(route,[pin.id])
   }
   const visible=stored.map(({id,quote,badge,note,tone,look})=>({id,quote,badge,note,tone,look}))
   for(const route of routes)this.emitMap(this.winSubs,route.windowKey,{type:'annotations',pane:route.pane,windowKey:route.windowKey,workerId,workerName:worker.name,
    pins:visible})
  }
  return{ok:true,count:stored.length,ids:stored.map(pin=>pin.id)}
 }
 private async workerPinsView(req:Request,caller:Caller){
  if(caller.role!=='coordinator')throw new RequestError('coordinator required',403)
  const input=await body(req)
  const binding=this.sessions.current(req,true)
  if(!binding)throw new RequestError('coordinator connection required',403)
  if(!input||typeof input!=='object'||Array.isArray(input))throw new RequestError('Invalid worker pin view',400)
  const {worker_id:workerId,dispatch_id:dispatchId,surface:topSurface,pins:rawPins,closed}=input
  if(typeof workerId!=='string'||!workerId)throw new RequestError('invalid worker id',400)
  if(typeof dispatchId!=='string'||!dispatchId)throw new RequestError('dispatch_id is required',400)
  if(topSurface!==undefined&&(typeof topSurface!=='string'||!topSurface))throw new RequestError('Invalid pin surface',400)
  if(!Array.isArray(rawPins))throw new RequestError('pins must be an array',400)
  if(closed!==undefined&&closed!==true)throw new RequestError('Invalid closed flag',400)
  if(closed&&rawPins.length)throw new RequestError('closed worker pin view must have empty pins',400)
  this.sessions.guardWorker(binding,workerId)
  const worker=this.store.worker(workerId)
  if(!worker||worker.dismissed)throw new RequestError('unknown worker',404)
  if(this.store.latestDispatchFor(workerId)?.id!==dispatchId)throw new RequestError('stale worker dispatch',409)
  const stored=new Map(this.store.workerPins(workerId,'self').map(pin=>[pin.id,pin]))
  const pins:WorkerPinView['pins']=[]
  for(const raw of rawPins){
   if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new RequestError('Invalid worker pin view',400)
   if(typeof raw.id!=='string'||!stored.has(raw.id))continue
   if(raw.surface!==undefined&&(typeof raw.surface!=='string'||!raw.surface))throw new RequestError('Invalid pin surface',400)
   const surface=raw.surface??topSurface
   if(typeof surface!=='string'||!surface)throw new RequestError('pin surface is required',400)
   if(!Array.isArray(raw.ranges)||raw.ranges.length>16)throw new RequestError('Invalid pin ranges',400)
   if(!raw.ranges.length)continue
   const ranges=raw.ranges.map((range:any):WorkerPinRange=>{
    if(!range||typeof range!=='object'||Array.isArray(range)||typeof range.node!=='string'||!range.node||
     !Number.isSafeInteger(range.from)||range.from<0||!Number.isSafeInteger(range.to)||range.to<range.from||
     typeof range.of!=='string'||!range.of)throw new RequestError('Invalid pin ranges',400)
    return{node:range.node,from:range.from,to:range.to,of:range.of}
   })
   const pin=stored.get(raw.id)!
   pins.push({id:pin.id,badge:pin.badge,note:pin.note,tone:pin.tone,look:pin.look,surface,ranges})
  }
  const view:WorkerPinView={pane:binding.pane,windowKey:binding.windowKey,workerId,workerName:worker.name,dispatchId,...(topSurface?{surface:topSurface}:{}),pins}
  const key=binding.windowKey+'\0'+binding.pane+'\0'+workerId
  if(pins.length)this.workerPinCache.set(key,{...view,coordinatorId:binding.id,connection:binding.connection,generation:binding.generation})
  else this.workerPinCache.delete(key)
  this.emitMap(this.winSubs,binding.windowKey,closed?{type:'worker_pins',...view,closed:true}:{type:'worker_pins',...view})
  return{ok:true,count:pins.length}
 }
 private workerPinTarget(value:unknown):WorkerPinTarget{
  const target=value??'self'
  if(typeof target!=='string'||!workerPinTargets.includes(target as WorkerPinTarget))throw new RequestError('Invalid annotation target',400)
  return target as WorkerPinTarget
 }
 private clearWorkerPinViews(workerId:string){
  let changed=false
  for(const [key,view] of [...this.workerPinCache]){
   if(view.workerId!==workerId)continue
   this.workerPinCache.delete(key)
   this.emitMap(this.winSubs,view.windowKey,{type:'worker_pins',pane:view.pane,windowKey:view.windowKey,workerId,workerName:view.workerName,dispatchId:view.dispatchId,...(view.surface?{surface:view.surface}:{}),pins:[]})
   changed=true
  }
  return changed
 }
 private clearWorkerPinIds(workerId:string,ids:readonly string[]){
  if(!ids.length)return false
  const removed=new Set(ids)
  let changed=false
  for(const [key,view] of [...this.workerPinCache]){
   if(view.workerId!==workerId)continue
   const gone=view.pins.filter(pin=>removed.has(pin.id))
   if(!gone.length)continue
   const kept=view.pins.filter(pin=>!removed.has(pin.id))
   if(kept.length)this.workerPinCache.set(key,{...view,pins:kept})
   else this.workerPinCache.delete(key)
   for(const pin of gone)this.emitMap(this.winSubs,view.windowKey,{type:'worker_pins_clear',pane:view.pane,windowKey:view.windowKey,workerId,id:pin.id})
   changed=true
  }
  return changed
 }
 private publicWorkerPinView(view:CachedWorkerPinView):WorkerPinView{
  return{pane:view.pane,windowKey:view.windowKey,workerId:view.workerId,workerName:view.workerName,dispatchId:view.dispatchId,...(view.surface?{surface:view.surface}:{}),pins:view.pins}
 }
 private windowWorkerPins(windowKey:string){
  const out:WorkerPinView[]=[]
  for(const [key,view] of [...this.workerPinCache]){
   if(view.windowKey!==windowKey)continue
   const binding=this.coordinators.byId(view.coordinatorId),worker=this.store.worker(view.workerId)
   if(!binding?.connection||binding.id!==view.coordinatorId||binding.pane!==view.pane||binding.windowKey!==windowKey||
    binding.connection!==view.connection||binding.generation!==view.generation||!worker||worker.dismissed||worker.coordinatorId!==binding.id){
    this.workerPinCache.delete(key);continue
   }
   out.push(this.publicWorkerPinView(view))
  }
  return out
 }
 private windowWorkerAnnotations(windowKey:string){
  const out:{pane:string;windowKey:string;workerId:string;workerName:string;pins:{id:string;quote:string;badge:string;note:string;tone:WorkerPin['tone'];look:WorkerPin['look']}[]}[]=[]
  const seen=new Set<string>()
  for(const summary of this.coordinators.bindings()){
   if(seen.has(summary.id))continue
   seen.add(summary.id)
   for(const binding of this.coordinators.bindingsFor(summary.id)){
    if(!binding.connection||binding.windowKey!==windowKey)continue
    const grouped=new Map<string,{pane:string;windowKey:string;workerId:string;workerName:string;pins:{id:string;quote:string;badge:string;note:string;tone:WorkerPin['tone'];look:WorkerPin['look']}[]}>()
    for(const pin of this.store.coordinatorWorkerPins(binding.id)){
     const worker=this.store.worker(pin.workerId)
     if(!worker||worker.dismissed||worker.coordinatorId!==binding.id)continue
     const group=grouped.get(pin.workerId)??{pane:binding.pane,windowKey:binding.windowKey,workerId:pin.workerId,workerName:pin.workerName,pins:[]}
     group.pins.push({id:pin.id,quote:pin.quote,badge:pin.badge,note:pin.note,tone:pin.tone,look:pin.look})
     grouped.set(pin.workerId,group)
    }
    out.push(...grouped.values())
   }
  }
  return out
 }
 private workerParentRoutes(worker:WorkerRecord){
  if(!worker.coordinatorId)return [{pane:worker.pane,windowKey:worker.windowKey}]
  return this.sessions.viewers(worker.coordinatorId).filter(binding=>binding.connection).map(binding=>({pane:binding.pane,windowKey:binding.windowKey}))
 }
 private emitWorkerParentClear(route:{pane:string;windowKey:string},ids:string[]){
  for(const id of ids)this.emitMap(this.winSubs,route.windowKey,{type:'annotations_clear',pane:route.pane,windowKey:route.windowKey,id})
 }
 private workerScope(req:Request,caller:Caller,b:any):{workerId:string;dispatchId?:string}{
  if(caller.role==='host')throw new RequestError('worker routes require a worker capability',403)
  if(caller.role==='coordinator'){
   const binding=this.sessions.current(req,true)
   if(binding)this.sessions.guardWorker(binding,String(b.worker_id??''))
   return{workerId:b.worker_id,dispatchId:b.dispatch_id}
  }
  const {dispatch}=caller
  if(!this.activeWorker(req,dispatch)||b.worker_id!==dispatch.workerId||(b.dispatch_id!==undefined&&b.dispatch_id!==dispatch.id))
   throw new RequestError('worker capability does not match the active dispatch',403)
  return{workerId:dispatch.workerId,dispatchId:dispatch.id}
 }
 private checkPane(binding:CoordinatorBinding|undefined,pane:unknown){
  if(binding&&pane!==undefined&&pane!==binding.pane)throw new RequestError('pane does not match coordinator binding',403)
 }
 private matchingBinding(binding:CoordinatorBinding){
  const current=this.coordinators.current(binding.pane)
  if(current?.id===binding.id&&current.connection===binding.connection&&current.generation===binding.generation)return current
 }
 private requireBinding(binding:CoordinatorBinding){
  const current=this.matchingBinding(binding)
  if(!current||current.windowKey!==binding.windowKey)throw new RequestError('stale coordinator attachment',409)
  if(current.readOnly)throw new RequestError('coordinator attachment is read-only',403)
  return current
 }
 windowEvent(x:any,binding?:CoordinatorBinding){
  const result=this.windowEventResult(x,binding)
  return result.ok||!!result.acknowledged?.length
 }
 private windowEventResult(x:any,binding?:CoordinatorBinding):{ok:boolean;acknowledged?:string[]}{
  const ev=x.ev??{},pane=typeof ev.pane==='string'?ev.pane:undefined
  if(x.kind==='pane_closed'&&pane&&!this.coordinators.current(pane)){this.paneModes.delete(pane);this.paneModels.delete(pane)}
  if(x.kind!=='wake_delivered'&&x.kind!=='wake_failed')return {ok:true}
  const ids=new Set<unknown>(Array.isArray(ev.wake_ids)?ev.wake_ids:ev.wake_id?[ev.wake_id]:[])
  const status=x.kind==='wake_delivered'?'delivered':'cancelled'
  if(!ids.size)return {ok:false}
  let coordinatorId:string|undefined
  if(binding||ev.coordinatorId!==undefined||ev.generation!==undefined){
   const current=pane?this.coordinators.current(pane):undefined
   if(!current||current.readOnly||current.id!==ev.coordinatorId||current.generation!==ev.generation||
    (binding&&(binding.readOnly||binding.id!==current.id||binding.pane!==pane||binding.connection!==current.connection||
     binding.generation!==current.generation||binding.windowKey!==current.windowKey))||
    (x.windowKey!==current.windowKey&&!(x.windowKey===undefined&&binding?.provider==='omp')))return {ok:false}
   coordinatorId=current.id
  }
  const windowKey=x.windowKey??binding?.windowKey
  const acknowledged:string[]=[]
  let changed=false
  this.store.db.transaction(()=>{
   const lookup=this.store.db.query<Pick<WakeRecord,'status'|'windowKey'>,[string,string|null,string|null]>(`SELECT status,windowKey FROM wakes
    WHERE id=?1 AND coordinatorId IS ?2 AND (?2 IS NOT NULL OR ?3 IS NULL OR pane=?3)`)
   for(const id of ids){
    if(typeof id!=='string'||!id)continue
    const row=lookup.get(id,coordinatorId??null,pane??null)
    if(!row)continue
    const fallback=!coordinatorId&&windowKey!==undefined&&windowKey!==row.windowKey
    if(fallback&&(!pane||!this.fallbackRecipients.get(id)?.has(windowKey)))continue
    if(row.status==='pending'){
     if(!this.store.acknowledgeWake(id,status,pane,fallback?row.windowKey:windowKey,coordinatorId))continue
     if(fallback)this.store.db.run('UPDATE wakes SET windowKey=? WHERE id=? AND coordinatorId IS NULL',[windowKey,id])
     changed=true
    }else if(row.status!==status)continue
    acknowledged.push(id)
   }
  }).immediate()
  for(const id of acknowledged)this.fallbackRecipients.delete(id)
  if(changed&&coordinatorId)this.notifyStatus()
  if(acknowledged.length&&acknowledged.length<ids.size)return {ok:false,acknowledged}
  return {ok:acknowledged.length===ids.size}
 }
 private windowWakes(windowKey:string){
  return this.store.pendingWakes(windowKey).flatMap(wake=>{
   if(!wake.coordinatorId)return this.legacyOmp.has(wake.pane)||this.coordinators.current(wake.pane)?[]:[{...wake,coordinatorId:undefined}]
   const owner=this.coordinators.byId(wake.coordinatorId)
   if(!owner?.connection||owner.provider==='omp'||owner.pane!==wake.pane||owner.windowKey!==windowKey||this.sessions.acpWakes(owner))return []
   const stamped=this.sessions.stamped(wake)
   return stamped.generation===owner.generation?[stamped]:[]
  })
 }
 private trustRemoteApprovalTray(binding:CoordinatorBinding){
  const token=Symbol(),snapshot={...binding}
  let subs=this.remoteApprovalTrays.get(snapshot.pane)
  if(!subs){subs=new Map();this.remoteApprovalTrays.set(snapshot.pane,subs)}
  subs.set(token,snapshot)
  return ()=>{
   const current=this.remoteApprovalTrays.get(snapshot.pane)
   if(!current?.delete(token))return
   if(!current.size)this.remoteApprovalTrays.delete(snapshot.pane)
   for(const trusted of current.values())if(trusted.id===snapshot.id&&trusted.pane===snapshot.pane&&trusted.connection===snapshot.connection&&trusted.generation===snapshot.generation&&trusted.windowKey===snapshot.windowKey)return
   this.cancelRemoteApprovals(snapshot)
  }
 }
 private trayWidgets(binding:CoordinatorBinding|undefined,pane:string,limit=20){
  return this.store.widgetsFor({coordinatorId:binding?.id,pane},limit,false).reverse().map(widget=>this.publicWidget(widget,binding))
 }
 refreshTrayWidgets(binding:CoordinatorBinding){
  this.emitMap(this.traySubs,binding.pane,{type:'update',widgets:this.trayWidgets(binding,binding.pane,100_000)})
 }
 private paneStream(pane:string,kind:'tray'|'omp',binding?:CoordinatorBinding,trusted=false){
  const map=kind==='tray'?this.traySubs:this.ompSubs
  const legacyOmp=!binding&&kind==='omp'
  if(legacyOmp)this.legacyOmp.set(pane,(this.legacyOmp.get(pane)??0)+1)
  const unwatch=binding?this.sessions.watch(binding,kind):undefined
  const releaseTrust=trusted&&binding?this.trustRemoteApprovalTray(binding):undefined
  return this.stream(map,pane,()=>{
   const snapshot={type:'snapshot'}
   if(kind==='tray'){
    const widgets=this.trayWidgets(binding,pane)
    if(binding&&this.sessions.acpWakesRequested(binding)){
     const wakes=binding.readOnly?[]:this.store.pendingWakesForCoordinator(binding.id).map(wake=>this.sessions.stamped(wake)).filter(wake=>wake.generation===binding.generation)
     return {...snapshot,widgets,wakes}
    }
    return {...snapshot,widgets}
   }
   const wakes=binding
    ?binding.readOnly?[]:this.store.pendingWakesForCoordinator(binding.id).map(wake=>this.sessions.stamped(wake)).filter(wake=>wake.generation===binding.generation)
    :this.store.legacyWakesForPane(pane)
   if(legacyOmp)for(const wake of wakes)this.emitMap(this.winSubs,wake.windowKey,{type:'cancel_wake',wake:{id:wake.id,pane}})
   return{...snapshot,wakes}
  },x=>{
   if(x.type==='cancel_wake'&&binding&&!binding.readOnly&&x.wake?.coordinatorId===binding.id&&x.wake.generation===binding.generation)return x
   const current=binding&&this.matchingBinding(binding)
   if(binding&&!current)return null
   if(x.type==='peer_relay')return kind==='tray'&&current&&current.id===x.coordinatorId?x:undefined
   if(x.type==='render_widget'){
    if(x.widget.coordinatorId!==current?.id)return
    if(current?.readOnly&&x.widget.kind==='html')return {...x,widget:{...x.widget,url:`${this.url}/artifacts/${x.widget.id}`}}
    return x
   }
   if(x.type==='snapshot'||x.type==='update'){
    const event={...x,workers:this.traySnapshot(pane,current?.id),binding:current,remoteJobs:current&&current.sessionId&&!current.readOnly?this.remoteController?.jobs(current.id)??[]:[]}
    return trusted?{...event,remoteApproval:current?this.remoteWire?.approvalFor(current)??null:null}:event
   }
   if(x.type==='worker_dirty'||x.type==='inspect_worker'){
    const worker=this.store.worker(x.workerId)
    if(!worker||worker.coordinatorId!==current?.id||(!current&&worker.pane!==pane))return
   }
   if(x.type==='capture_transcript'&&this.transcriptCaptures.get(x.requestId)?.binding?.generation!==current?.generation)return
   if(x.wake&&(current?.readOnly||(x.wake.coordinatorId??undefined)!==current?.id||
    (current&&x.wake.generation!==current.generation)))return
   return x
  },()=>{
   unwatch?.()
   releaseTrust?.()
   if(kind==='tray'&&binding&&!map.has(pane)&&this.nativeAgents.get(pane)?.generation===binding.generation){
    this.nativeAgents.delete(pane)
    this.notifyStatus()
   }
   if(legacyOmp){
    const count=this.legacyOmp.get(pane)!
    if(count===1)this.legacyOmp.delete(pane)
    else this.legacyOmp.set(pane,count-1)
   }
  })
 }
 overseerAlert(id:string,title:string,body:string):void{
  const owner=this.coordinators.byId(id)
  if(!owner?.connection||owner.readOnly)return
  this.emitMap(this.hostWinSubs,owner.windowKey,{type:'overseer_alert',coordinatorId:id,title,body})
 }
 sendWindowRemote(windowKey:string,event:any){
  const subs=this.hostWinSubs.get(windowKey),send=subs?.size?[...subs].at(-1):undefined
  if(!send)return false
  send(event)
  return true
 }
 headlessRemote(event:HeadlessEvent,valid:()=>boolean,signal:AbortSignal){
  return this.remoteHeadless?.request(event,valid,signal)
 }
 stream(map:Map<string,Set<(x:any)=>void>>,key:string,initial:()=>any,project?:(x:any)=>any,dispose?:()=>void,accept?:(x:any)=>boolean,hostOnly=false){
  let closed=false,ping:ReturnType<typeof setInterval>|undefined,send:(x:any)=>void=()=>{}
  const subs=map.get(key)??new Set();map.set(key,subs)
  const encoder=new TextEncoder()
  let latest:unknown
  const close=()=>{
   if(closed)return
   closed=true;clearInterval(ping);subs.delete(send)
   if(!subs.size)map.delete(key)
   if(hostOnly){
    const hosts=this.hostWinSubs.get(key)
    hosts?.delete(send)
    if(hosts&&!hosts.size)this.hostWinSubs.delete(key)
   }
   dispose?.()
  }
  const rs=new ReadableStream({
   start:c=>{
    send=x=>{
     if(closed)return
     if(this.closed){close();c.close();return}
     if(accept&&!accept(x))return
     const event=project?project(x):x
     if(event===null){close();c.close();return}
     if(event===undefined)return
     if((c.desiredSize??0)<=0){
      if(x.type==='ping')return
      if(x.type==='update'||x.type==='status_snapshot'){latest=x;return}
     }
     c.enqueue(encoder.encode(JSON.stringify(event)+'\n'))
    }
    subs.add(send)
    if(hostOnly){
     const hosts=this.hostWinSubs.get(key)??new Set()
     hosts.add(send);this.hostWinSubs.set(key,hosts)
    }
    send(initial())
    if(!closed){ping=setInterval(()=>send({type:'ping'}),10000);ping.unref()}
   },
   pull(){if(latest){const update=latest;latest=undefined;send(update)}},
   cancel:close,
  })
  return new Response(rs,{headers:{'content-type':'application/x-ndjson'}})
 }
 emitMap(map:Map<string,Set<(x:any)=>void>>,key:string,x:any){for(const f of map.get(key)??[])f(x)}
 broadcastWin(x:any){for(const subs of this.winSubs.values())for(const f of subs)f(x)}
 private agentSpecs(agent?:string){return discoverAgents(this.opts).filter(spec=>!agent||spec.id.toLowerCase()===agent.toLowerCase())}
 async warmCatalog(agent?:string){
  await Promise.all(this.agentSpecs(agent).filter(spec=>spec.ready).map(spec=>{
   const id=spec.id.toLowerCase(),pending=this.catalogProbes.get(id)
   if(pending)return pending
   const updatedAt=now()
   const probe=probeAgentCatalog(spec,{signal:this.shutdown.signal,timeoutMs:this.opts.catalogProbeTimeoutMs})
    .then(entry=>this.catalog({...entry,updatedAt}),error=>{
     const failure=error instanceof CatalogProbeError?error:new CatalogProbeError('spawn','probe failed',now()-updatedAt)
     console.warn(`Catalog refresh failed: agent=${JSON.stringify(id)} stage=${failure.stage} elapsedMs=${failure.elapsedMs} reason=${failure.reason}`)
     this.catalogErrors.set(id,failure.message)
    })
    .finally(()=>this.catalogProbes.delete(id))
   this.catalogProbes.set(id,probe)
   return probe
  }))
 }
 listAgents(agent?:string,pane?:string,windowKey?:string,offset=0,coordinatorId?:string){
  const catalog=new Map(this.store.agentCatalog(agent).map(entry=>[entry.agentId,entry]))
  const entries=this.agentSpecs(agent).map(({id,name,source,ready})=>{
   const key=id.toLowerCase(),entry=catalog.get(key)
   let models=entry?.models
   if(!agent&&entry&&id==='codex'){
    const ids=new Set(entry.models.map(m=>m.id))
    models=entry.models.filter(m=>{
     const variant=/^(.+)\[([^\]]+)\]$/.exec(m.id)
     return !variant||!ids.has(variant[1])||!entry.efforts.includes(variant[2])
    })
   }
   const refreshing=this.catalogProbes.has(key)
   const catalog_error=refreshing?undefined:this.catalogErrors.get(key)
   const catalog_status=refreshing?'refreshing':catalog_error?'refresh_failed':undefined
   const row={id,name,source,ready,models:entry?[] as AgentCatalogEntry['models']:undefined,efforts:entry?.efforts,
    catalog_status,catalog_error,catalog_updated_at:entry?.updatedAt}
   return {row,models,header:jsonBytes(row)+1}
  })
  const available_agents:typeof entries[number]['row'][]=[]
  const workers:ListedWorker[]=[]
  let index=0,budget=6300
  let sessions:PeerSession[]|undefined
  if(!agent&&offset===0){
   const peers=listPeerSessions(this,coordinatorId)
   if(peers.length){
    const fitted:PeerSession[]=[]
    let remaining=2000
    for(const peer of peers){
     const size=jsonBytes(peer)+1
     if(size>remaining)break
     fitted.push(peer)
     remaining-=size
    }
    if(fitted.length){
     sessions=fitted
     budget-=jsonBytes(fitted)+14
    }
   }
  }
  const page=(next_offset?:number):{available_agents:typeof available_agents;workers:ListedWorker[];sessions?:PeerSession[];next_offset?:number}=>({
   available_agents,workers,...(sessions?{sessions}:{}),...(next_offset!==undefined?{next_offset}:{}),
  })
  const maxModels=entries.reduce((n,e)=>Math.max(n,e.models?.length??0),1)
  for(let i=0;i<maxModels;i++){
   for(const entry of entries){
    const {row,models,header}=entry
    const model=models?.[i]
    if(i&&!model)continue
    if(index++<offset)continue
    const bytes=header+(model?jsonBytes(model)+1:0)
    if(bytes>budget){
     if(index-1===offset)throw new Error(`Agent ${row.id} has a catalog entry too large for list_agents`)
     return page(index-1)
    }
    if(header){available_agents.push(row);entry.header=0}
    if(model)row.models!.push(model)
    budget-=bytes
   }
  }
  for(const w of this.store.agentWorkers(pane,windowKey,coordinatorId)){
   if(index++<offset)continue
   const row={id:w.id,name:w.name,agent:w.agent,status:w.status,model:w.model??undefined,effort:w.effort??undefined,mode:w.mode,
    tool_count:w.toolCount,elapsed_ms:(w.settledAt??now())-(w.startedAt??w.createdAt),summary:w.summary?fitText(w.summary,160):undefined}
   budget-=jsonBytes(row)+1
   if(budget<0){
    if(index-1===offset)throw new Error(`Worker ${w.id} has metadata too large for list_agents`)
    return page(index-1)
   }
   workers.push(row)
  }
  return page()
 }
 catalog(entry:AgentCatalogEntry){
  if(this.closed)return
  this.store.putAgentCatalog(entry)
  this.catalogErrors.delete(entry.agentId.toLowerCase())
 }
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
 traySnapshot(pane:string,coordinatorId?:string):TrayWorkerSnapshot[]{
  return this.store.trayWorkers(pane,coordinatorId).map(({worker:w,dispatchId,usage,activityAt})=>{
   const startedAt=w.startedAt??w.createdAt,tokens=usage?.tokens
   const cost=usage?.currency?.toUpperCase()==='USD'?usage.cost:undefined
   const stats=[w.contextPct!=null?`${Math.round(w.contextPct)}%`:'',tokens!=null?`${tokens} tok`:'',cost!=null?`$${cost.toFixed(2)}`:''].filter(Boolean).join(' · ')||undefined
   return{pendingSteer:this.steerSnapshot(w.id),supportsImages:w.supportsImages,jobs:this.runtimes.get(w.id)?.jobs,waiting:this.store.hasPendingQuestion(w.id),retryDispatchId:coordinatorId?this.retrySource(w)?.id??null:null,
    id:w.id,dispatchId,name:w.name,agent:w.agent,status:w.status,createdAt:w.createdAt,startedAt,elapsedMs:(w.settledAt??now())-startedAt,activityAt,
    toolCount:w.toolCount,doing:w.currentDoing,model:w.executedModel??w.model,effort:w.executedEffort??w.effort,mode:w.currentMode??w.mode,tokens,contextPct:w.contextPct,cost,stats,
    error:w.error,task:w.task,summary:w.summary,output:w.output,filesModified:w.filesModified,events:this.store.trayEvents(w.id),planDone:w.plan?.length?w.plan.filter(step=>step.status==='completed').length/w.plan.length:undefined,queuedCount:this.store.queuedWorkerMessages(w.id,false).length||undefined}
  })
 }
 workerView(id:string,binding?:CoordinatorBinding):WorkerView|undefined{
  const worker=this.store.worker(id)
  if(!worker)return
  const tools=this.store.toolsForView(id)
  const questions=this.store.pendingQuestionsForWorker(id)
  const pending=questions.find(q=>this.questions.get(q.id)?.plan)
  const planRequest=pending?{questionId:pending.id,dispatchId:pending.dispatchId,document:this.questions.get(pending.id)!.plan!.document}:undefined
  return{worker:{...worker,pendingSteer:this.steerSnapshot(id)},planRequest,plan:worker.plan,tools,dispatches:this.store.dispatchesFor(id).map(d=>({...d,images:this.store.dispatchImages(d.id)})),transcript:mergeTranscript(this.store.transcriptFor(id),tools),queuedMessages:this.store.queuedWorkerMessages(id),questions,widgets:this.store.workerWidgets(id).map(widget=>this.publicWidget(widget,binding)),annotations:this.store.workerPins(id,'self')}
 }
 requestKey(operation:string,key:string,pane:string,windowKey:string,binding?:CoordinatorBinding){
  return JSON.stringify(binding?[operation,binding.id,key]:[operation,null,pane,windowKey,key])
 }
 async delegate(input:DelegateInput,binding?:CoordinatorBinding):Promise<DelegateReceipt>{
  const pane=binding?.pane??input.pane??process.env.TERN_PANE??'pane'
  const windowKey=binding?.windowKey??input.window_key??''
  const requestId=input.client_request_id
  if(!requestId)return this.delegateInner(input,pane,windowKey,binding)
  const key=this.requestKey('delegate',requestId,pane,windowKey,binding)
  let hit=this.store.getIdempotent(key)
  if(!hit&&!binding){
   const legacy=this.store.getIdempotent(requestId)
   const worker=legacy&&this.store.worker(legacy.worker_id)
   if(worker&&!worker.coordinatorId&&worker.pane===pane&&worker.windowKey===windowKey)hit=legacy
  }
  if(hit){
   this.sessions.guardWorker(binding,hit.worker_id)
   return {worker_id:hit.worker_id,dispatch_id:hit.dispatch_id,status:'running',idempotent_replay:true}
  }
  const pending=this.delegations.get(key)
  if(pending)return {...await pending,idempotent_replay:true}
  const operation=this.delegateInner(input,pane,windowKey,binding,key)
  this.delegations.set(key,operation)
  try{return await operation}finally{this.delegations.delete(key)}
 }
 private async delegateInner(input:DelegateInput,pane:string,windowKey:string,binding?:CoordinatorBinding,key?:string){
  if(typeof input.task!=='string'||!input.task.trim())throw new RequestError('task is required',400)
  const defaults=binding&&this.workerDefaults.get(binding.id)
  if(defaults&&input.agent==null&&input.model==null)input={...input,...defaults,effort:input.effort??defaults.effort}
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
  try{
   if(this.closed)throw new RequestError('broker stopped',409)
   if(binding)this.requireBinding(binding)
  }catch(error){
   if(worktreePath)await removeWorktree(cwd,worktreePath)
   throw error
  }
  const preferences=workerPreferences(this.opts.dataDir)
  const paneMode=binding?this.paneModes.get(pane)??this.coordinators.modeOf(binding.id):!this.coordinators.current(pane)?this.paneModes.get(pane):undefined
  const mode=preferences.mode??normalizePermissionMode(input.mode)??paneMode??(binding?.provider==='omp'?'auto':'ask')
  const receipt=this.store.db.transaction(()=>{
   const name=sanitizeWorkerName(input.name)??generateWorkerName(this.workerNames(pane,windowKey,binding))
   const w=this.store.createWorker({id:workerId,name,windowKey,task:input.task,pane,cwd,agent,model,effort:input.effort,mode,status:'queued',worktreePath,worktreeBranch,coordinatorId:binding?.id})
   const d=this.store.createDispatch({workerId:w.id,task:input.task,clientRequestId:input.client_request_id,token:this.nextDispatchToken(w.id),assignment:isOverseerInstruction(input.task)?'':undefined})
   const receipt={worker_id:w.id,dispatch_id:d.id,status:'running' as const}
   if(key)this.store.putIdempotent(key,receipt)
   return receipt
  }).immediate()
  this.startRuntime(receipt.worker_id,receipt.dispatch_id,preferences)
  return receipt
 }
 private workerNames(pane:string,windowKey:string,binding?:CoordinatorBinding){
  const workers=binding
   ?this.store.db.query<{name:string},[string]>('SELECT name FROM workers WHERE coordinatorId=?').all(binding.id)
   :this.store.db.query<{name:string},[string,string]>('SELECT name FROM workers WHERE coordinatorId IS NULL AND pane=? AND windowKey=?').all(pane,windowKey)
  if(binding)workers.push(...(this.nativeAgentsFor(pane)??[]))
  return workers
 }
 private nextDispatchToken(workerId:string){
  let token=this.runtimes.has(workerId)?this.dispatchTokens.get(workerId):undefined
  if(!token)this.dispatchTokens.set(workerId,token=crypto.randomUUID())
  return token
 }
 private dropRuntime(workerId:string){
  if(this.runtimes.get(workerId)?.jobs?.length)this.scheduleTray(workerId)
  this.runtimes.delete(workerId)
  this.dispatchTokens.delete(workerId)
 }
 startRuntime(workerId:string,dispatchId:string,preferences?:WorkerPreferences){
  this.evictedPeers.delete(workerId)
  this.stoppedPeers.delete(workerId)
  this.siblings.clearActivity(workerId)
  this.clearWorkerPinViews(workerId)
  const w=this.store.worker(workerId)!,d=this.store.dispatch(dispatchId)!
  this.clearRuntimeTimer(workerId)
  const running=this.store.updateWorker(workerId,{status:'running',startedAt:w.startedAt??now()})
  const assignment=this.store.dispatchAssignment(dispatchId)??(isOverseerInstruction(d.task)?'':d.task)
  this.recordOverseerWorkerEvent(running,dispatchId,{kind:'assignment',status:'running',text:assignment,at:now()})
  const {promise,resolve}=Promise.withResolvers<void>()
  this.inFlight.set(workerId,promise.finally(()=>{
   this.inFlight.delete(workerId)
   this.clearSteer(workerId)
   if(this.closed)return
   const settled=this.store.worker(workerId)
   if(settled&&settled.status!=='running'&&settled.status!=='queued')this.scheduleTray(workerId)
   this.drainQueuedMessages(workerId)
   this.siblings.drain(workerId)
   this.reconcileRuntime(workerId,dispatchId)
  }))
  this.emitWorkerTray(w)
  void this.runPrompt(w,d,preferences).finally(resolve)
 }
 private clearRuntimeTimer(workerId:string){
  const timer=this.idleTimers.get(workerId)
  if(timer===undefined)return
  clearTimeout(timer)
  this.timers.delete(timer)
  this.idleTimers.delete(workerId)
 }
 private reconcileRuntime(workerId:string,dispatchId:string){
  if(this.closed)return
  const runtime=this.runtimes.get(workerId),worker=this.store.worker(workerId)
  if(!runtime||!worker||this.store.latestDispatchFor(workerId)?.id!==dispatchId)return
  this.clearRuntimeTimer(workerId)
  const {settledAt}=worker
  const busy=this.workerBusy(workerId)||this.store.hasPendingWorkerMessages(workerId)
  const decision=runtimeRetention({
   settled:settledAt!==undefined,busy,
   hasBackgroundWork:!busy&&(!!runtime.hasBackgroundWork||this.store.hasPendingQuestion(workerId)),
   idleMs:settledAt===undefined?0:now()-settledAt,idleTtlMs:this.opts.idleRuntimeMs,
  })
  if(decision.evict){
   const sessionId=runtime.sessionId??worker.acpSessionId
   if(runtime.supportsPeerRestore&&sessionId&&worker.coordinatorId&&worker.status==='done'&&!worker.dismissed&&worker.interruptedAt==null&&!this.isPeerStopped(workerId))
    this.evictedPeers.set(workerId,{owner:worker.coordinatorId,dispatchId,sessionId})
   this.dropRuntime(workerId)
   void runtime.stop().catch(error=>console.warn('Closing idle worker failed',workerId,error))
  }else if(decision.recheckInMs!==undefined){
   const timer=setTimeout(()=>{
    this.timers.delete(timer)
    this.idleTimers.delete(workerId)
    if(this.runtimes.get(workerId)===runtime)this.reconcileRuntime(workerId,dispatchId)
   },decision.recheckInMs)
   this.idleTimers.set(workerId,timer)
   this.timers.add(timer)
  }
 }
 private runtimeOptions(w:WorkerRecord,brokerJsonPath:string):RuntimeStartOptions{
  return {brokerJsonPath,cliPath:cliPath(this.opts),bunExe:this.opts.bunExe??process.execPath,
   settingsPath:this.opts.settingsPath,agentOverrides:this.opts.agentOverrides,catalog:this.store.agentCatalog(w.agent)[0]}
 }
 isPeerStopped(id:string):boolean{
  return this.stoppedPeers.has(id)
 }
 private restorableSibling(id:string){
  const peer=this.evictedPeers.get(id)
  if(!peer||this.closed||this.runtimes.has(id))return
  const worker=this.store.workerForCoordinator(peer.owner,id)
  if(!worker||worker.dismissed||worker.status!=='done'||worker.interruptedAt!=null||
   worker.acpSessionId&&worker.acpSessionId!==peer.sessionId)return
  const latest=this.store.latestDispatchFor(id)
  if(latest?.id!==peer.dispatchId||latest.status!=='done')return
  worker.acpSessionId=peer.sessionId
  return worker
 }
 canRestoreSibling(id:string):boolean{
  return !!this.restorableSibling(id)
 }
 async restoreSibling(id:string,text:string,signal:AbortSignal):Promise<string>{
  signal.throwIfAborted()
  const worker=this.restorableSibling(id)
  if(!worker||!this.siblingAvailable(id))throw new Error('Sibling session unavailable')
  const options=this.runtimeOptions(worker,'')
  options.autoApproveMcp=false
  const runtime=(this.opts.runtimeFactory??defaultFactory)(worker,peerHooks,options)
  try{
   if(!runtime.restorePeerTurn)throw new Error('Sibling session cannot be restored')
   return await runtime.restorePeerTurn(text,signal)
  }finally{await runtime.stop()}
 }
 private async runPrompt(w:WorkerRecord,d:DispatchRecord,preferences?:WorkerPreferences){
  try{
   if(this.closed||this.store.activeDispatchFor(w.id)?.id!==d.id)return
   let rt=this.runtimes.get(w.id)
   if(!rt){
    preferences??=workerPreferences(this.opts.dataDir)
    const ro=this.runtimeOptions(w,join(this.opts.dataDir,'broker.json'))
    if(d.followUpOf)ro.priorContext=this.followUpContext(w,d)
    ro.dispatchToken=this.dispatchTokens.get(w.id)
    ro.brokerUrl=this.url
    ro.mcpHttp=this.mcpHttp
    ro.autoApproveMcp=preferences.autoApproveMcp
    rt=(this.opts.runtimeFactory??defaultFactory)(w,this,ro)
    if(!preferences.visuals)this.mutedVisuals.add(rt)
    this.runtimes.set(w.id,rt)
   }
   d.images=this.store.dispatchImages(d.id)
   const textOnly=textOnlyReport(w)
   await rt.start(d,workerPreamble({workerId:w.id,dispatchId:d.id,task:d.task,textOnly,visuals:!this.mutedVisuals.has(rt),siblings:textOnly?undefined:this.siblings.roster(w.id)}))
  }catch(error){this.error(w,d,error instanceof Error?error.message:String(error))}
 }
 private followUpContext(worker:WorkerRecord,dispatch:DispatchRecord){
  const recent=this.store.dispatchesFor(worker.id).filter(d=>d.id!==dispatch.id).slice(-3)
  const entries=this.store.transcriptFor(worker.id)
  return recent.map(d=>{
   const messages=entries.filter(entry=>entry.dispatchId===d.id)
   const result=messages.filter(entry=>entry.kind==='report').at(-1)?.text||messages.filter(entry=>entry.kind==='message').map(entry=>entry.text).join('')
   return `- ${d.status}: ${fitText(d.task,300)}${result?`\n  Result: ${fitText(result,600,true)}`:''}`
  }).join('\n')
 }
 finish(workerId:string,dispatchId:string,status:WorkerOutcome,patch:Partial<WorkerRecord>={},wake?:string){
  this.revalidateOverseerDeliveries(workerId)
  if(wake!==undefined){
   const merged=mergeVisualReceipts([...suppressedVisualReceipts(this.store,workerId,dispatchId),visualReceipt(this.store,workerId,dispatchId)])
   if(merged.widgets.length||merged.annotations)wake+=visualReceiptPrefix+visualMetaText(merged)
  }
  const reported=this.reported.delete(dispatchId)
  const settled=this.store.db.transaction(():Settlement=>{
   this.store.finishDispatch(dispatchId,status,reported)
   const worker=this.store.updateWorker(workerId,{status,summary:undefined,reportPath:undefined,filesModified:[],...patch,settledAt:now()})
   const questions=this.store.pendingQuestionsForWorker(workerId).filter(q=>q.dispatchId===dispatchId&&(status!=='done'||!this.questions.has(q.id)))
   const retracted=questions.filter(q=>status!=='failed'||q.kind!=='question').flatMap(q=>this.store.cancelQuestionAndWakes(q))
   if(wake===undefined)return{worker,questions,retracted}
   if(this.store.hasPendingWorkerMessages(workerId)){
    this.store.setDispatchWakeSuppressed(dispatchId,true)
    return{worker,questions,retracted,followUp:this.canDrain(workerId)?this.claimFollowUp(workerId):undefined}
   }
   return{worker,questions,retracted,wake:this.recordWake(worker.pane,'wake_coordinator',wake,workerId,{dispatchId})}
  }).immediate()
  this.siblings.clearActivity(workerId,dispatchId)
  for(const {id} of settled.questions){
   this.questions.get(id)?.resolve('error: worker turn ended')
   this.questions.delete(id)
  }
  for(const retracted of settled.retracted)this.retractWake(retracted)
  this.recordOverseerWorkerEvent(settled.worker,dispatchId,status==='stopped'
   ?{kind:'interrupted',status,text:patch.summary??'Worker interrupted',at:now()}
   :{kind:'completion',status,text:patch.summary??patch.error??(status==='failed'?'Worker failed':'Worker completed'),at:now()})
  this.emitWorkerTray(settled.worker)
  if(settled.wake)this.routeWake(settled.wake)
  if(settled.followUp)this.launchFollowUp(workerId,settled.followUp)
  if(!this.inFlight.has(workerId))this.siblings.drain(workerId)
  this.reconcileRuntime(workerId,dispatchId)
  this.scheduleHistoryPrune()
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
  const rr=this.activeOrResolve(workerId,dispatchId);if('error'in rr)return{ok:false,error:rr.error};const d=rr.dispatch
  const pins=r.annotations===undefined?undefined:sanitizeAnnotations(r.annotations)
  this.reported.add(d.id);this.store.transcript({workerId,dispatchId:d.id,kind:'report',text:r.summary,createdAt:now(),report:{files_modified:r.files_modified,report_path:r.report_path}})
  const outcome=r.outcome==='done'||r.outcome==='succeeded'?'done':r.outcome==='failed'?'failed':'stopped'
  this.finish(workerId,d.id,outcome,{summary:r.summary,reportPath:r.report_path,filesModified:r.files_modified??[],error:outcome==='failed'?r.subject:undefined},
   compactWake({workerId,outcome,subject:r.subject,summary:r.summary,dispatchId:d.id}))
  if(pins){
   const {pane,windowKey,name}=this.store.worker(workerId)!
   this.emitMap(this.winSubs,windowKey,{type:'annotations',pane,windowKey,workerId,workerName:name,pins})
  }
  return{ok:true,dispatch_id:d.id}
 }
 promptDone(worker:WorkerRecord,dispatch:DispatchRecord,output:string,stopReason?:string){
  if(this.closed)return
  if(output&&!this.store.transcriptFor(worker.id).some(e=>e.dispatchId===dispatch.id&&e.kind==='message'))this.output(worker.id,dispatch.id,'message',output)
  if(this.store.activeDispatchFor(worker.id)?.id!==dispatch.id)return
  const epoch=this.store.turnEpoch(worker.id)
  const timer=setTimeout(()=>{
   this.timers.delete(timer)
   if(this.closed||this.store.turnEpoch(worker.id)!==epoch||this.store.activeDispatchFor(worker.id)?.id!==dispatch.id)return
   const files=this.store.tools(worker.id,100).flatMap(e=>e.dispatchId===dispatch.id?e.files??[]:[])
   const textOnly=textOnlyReport(worker)
   const stopError=stopReason==='max_tokens'?'ACP stopped after reaching the token limit (max_tokens).'
    :stopReason==='refusal'?'ACP agent refused the request (refusal).'
    :textOnly&&!output.trim()?'Devin returned no result.':undefined
   const summary=[stopError,cleanTail(output,textOnly?900:500)].filter(Boolean).join(' ')
   const error=stopError??(textOnly&&/^FAILED:/i.test(output.trimStart())?summary:undefined)
   const outcome=error?'failed':'done'
   const receipt={workerId:worker.id,dispatchId:dispatch.id}
   this.finish(worker.id,dispatch.id,outcome,{output,filesModified:[...new Set(files)],summary,error},textOnly
    ?compactWake({...receipt,outcome,summary})
    :fallbackWake({...receipt,excerpt:[error,cleanTail(output.replace(/\s+/g,' '),280)||'No output captured.'].filter(Boolean).join(' ')}))
  },this.opts.quietGraceMs??1500)
  this.timers.add(timer)
 }
 error(worker:WorkerRecord,dispatch:DispatchRecord,error:string){
  if(this.closed||this.store.activeDispatchFor(worker.id)?.id!==dispatch.id)return
  this.finish(worker.id,dispatch.id,'failed',{error},compactWake({workerId:worker.id,outcome:'failed',subject:error,summary:'',dispatchId:dispatch.id}))
 }
 tool(workerId:string,e:Omit<ToolUpdate,'workerId'>){
  if(this.closed)return
  const w=this.store.worker(workerId)
  if(!w)return
  const {inserted,event}=this.store.upsertTool({...e,workerId})
  this.store.recordToolActivity(workerId,event.dispatchId,inserted,formatWorkerToolRow(event).activity)
  if(inserted&&w.coordinatorId&&w.status==='running'&&this.store.activeDispatchFor(workerId)?.id===event.dispatchId)this.siblings.observeTool(event)
  this.scheduleTray(workerId)
  this.workerDirty(workerId)
  this.queueWorkerThumbnail(w,event)
 }
 private queueWorkerThumbnail(worker:WorkerRecord,event:ToolEvent){
  if(event.state!=='ok'||event.id===undefined)return
  if(this.thumbnailJobs.has(event.id))return
  const path=workerImagePath(event,worker.worktreePath||worker.cwd)
  if(!path)return
  if(this.store.hasToolThumbnail(event.id))return
  this.thumbnailJobs.add(event.id)
  this.thumbnailQueue.push({workerId:worker.id,toolId:event.id,path})
  this.drainWorkerThumbnails()
 }
 private drainWorkerThumbnails(){
  while(this.thumbnailRunning<2&&this.thumbnailQueue.length){
   const job=this.thumbnailQueue.shift()!
   this.thumbnailRunning++
   void this.runThumbnailJob(job)
    .catch(error=>console.warn('Worker thumbnail capture failed',error))
    .finally(()=>{
     this.thumbnailJobs.delete(job.toolId)
     this.thumbnailRunning--
     if(!this.closed)this.drainWorkerThumbnails()
    })
  }
 }
 private async runThumbnailJob(job:{workerId:string;toolId:number;path:string}){
  if(this.closed)return
  const captured=await captureWorkerThumbnail(job.path).catch(()=>undefined)
  if(!captured||this.closed)return
  if(this.store.saveToolThumbnail(job.workerId,job.toolId,captured.thumbnail,captured.bytes))this.workerDirty(job.workerId)
 }
 output(workerId:string,dispatchId:string,kind:'message'|'thought'|'system',text:string,compaction?:Compaction){
  if(!dispatchId||!text||this.closed)return
  this.store.transcript({workerId,dispatchId,kind,text,compaction,createdAt:now()})
  this.workerDirty(workerId)
 }
 relaySibling(message:WorkerPeerMessage){
  const from=this.store.worker(message.from),to=this.store.worker(message.to)
  if(!from?.coordinatorId||from.coordinatorId!==to?.coordinatorId||from.dismissed||to.dismissed||from.id===to.id)return
  const sent=this.store.latestDispatchFor(from.id),received=this.store.latestDispatchFor(to.id)
  if(!sent||!received)return
  const text=JSON.stringify(message)
  this.store.db.transaction(()=>{
   for(const d of [sent,received])this.store.transcript({workerId:d.workerId,dispatchId:d.id,kind:'peer',text,createdAt:message.at})
  }).immediate()
  this.recordOverseerWorkerEvent(from,sent.id,{kind:'tool',tool:'sibling_message',status:'completed',key:message.id,at:message.at})
  this.workerDirty(from.id)
  this.workerDirty(to.id)
  const event={type:'peer_relay',coordinatorId:from.coordinatorId,message}
  for(const pane of this.workerPanes(from))this.emitMap(this.traySubs,pane,event)
 }
 private workerDirty(workerId:string){
  if(this.dirtyWorkers.has(workerId))return
  this.dirtyWorkers.add(workerId)
  const timer=setTimeout(()=>{
   this.timers.delete(timer)
   this.dirtyWorkers.delete(workerId)
   if(this.closed)return
   const worker=this.store.worker(workerId)
   if(worker)for(const pane of this.workerPanes(worker))this.emitMap(this.traySubs,pane,{type:'worker_dirty',workerId})
  },150)
  this.timers.add(timer)
 }
 usage(workerId:string,{contextPct,used,...usage}:WorkerUsage,dispatchId?:string){
  if(this.closed)return
  const workerTokens=usage.tokens??(contextPct!=null?used:undefined)
  if(workerTokens!=null||contextPct!=null)this.store.updateWorker(workerId,{...(workerTokens!=null?{tokens:workerTokens}:{}),...(contextPct!=null?{contextPct}:{})})
  if(Object.values(usage).some(value=>value!=null)){
   const id=dispatchId??this.store.activeDispatchFor(workerId)?.id
   if(id)this.store.updateUsage(workerId,id,usage)
  }else if(contextPct==null)return
  this.workerDirty(workerId)
  this.scheduleTray(workerId)
 }
 sessionReady(workerId:string,x:Parameters<NonNullable<RuntimeHooks['sessionReady']>>[1]){
  if(this.closed||!Object.keys(x).length)return
  this.store.updateWorker(workerId,x)
  this.scheduleTray(workerId)
 }
 progress(workerId:string,dispatchId:string|undefined,b:any){
  const rr=this.activeOrResolve(workerId,dispatchId)
  if('error'in rr)return{ok:false,error:rr.error}
  const text=b.text??b.doing
  const worker=this.store.updateWorker(workerId,{currentDoing:String(text??'progress')})
  if(worker.coordinatorId&&typeof text==='string'&&(dispatchId===undefined||dispatchId===rr.dispatch.id))this.siblings.observeProgress(workerId,rr.dispatch.id,text)
  this.scheduleTray(workerId)
  return{ok:true,dispatch_id:rr.dispatch.id}
 }
 decidePlan(workerId:string,input:PlanDecision){
  const q=this.store.getQuestion(input.questionId),plan=this.questions.get(input.questionId)?.plan
  if(!plan||q?.workerId!==workerId||q.dispatchId!==input.dispatchId||this.store.activeDispatchFor(workerId)?.id!==q.dispatchId)
   return {ok:false,error:'Plan request expired'}
  if(input.decision==='approve')return this.replyToWorker(q.id,plan.approve)
  if(input.decision==='revise'&&typeof input.feedback==='string'&&input.feedback.trim())
   return this.replyToWorker(q.id,plan.revise,input.feedback)
  return {ok:false,error:'Invalid plan decision'}
 }
 async permission(worker:WorkerRecord,dispatch:DispatchRecord,request:any,signal?:AbortSignal,requester?:string,onAnswer?:()=>void){
  const plan=planPermission(request)
  if(plan&&this.store.activeDispatchFor(worker.id)?.id!==dispatch.id)return permissionResult()
  const tool=request.params?.toolCall
  const input=tool?.rawInput
  const rawCommand=commandInput(input)
  const command=typeof rawCommand==='string'?rawCommand:Array.isArray(rawCommand)&&rawCommand.length?JSON.stringify(rawCommand):undefined
  const paths=tool?.locations?.map((location:{path?:string})=>location.path).filter(Boolean).join(', ')
  const fallback=[paths,typeof input?.file_path==='string'?input.file_path:undefined,typeof input?.path==='string'?input.path:undefined]
   .find(value=>typeof value==='string'&&value.trim())
  const detail=command?.trim()?command:fallback
  const commandKey=command?.replace(/\s+/g,' ').trim()??''
  const shellCommand=typeof rawCommand==='string'?rawCommand:Array.isArray(rawCommand)&&rawCommand.every(value=>typeof value==='string')?rawCommand.join(' '):undefined
  const normalize=(value:string|undefined)=>value?.replace(/\s+/g,' ').trim()??''
  const commandKeys=[commandKey,normalize(command?unwrapShellCommand(command):undefined),normalize(shellCommand)].filter(Boolean)
  const summary=[tool?.description,tool?.summary,tool?.toolSummary,input?.toolSummary,input?.description,input?.summary,
   request.params?.description,request.params?.summary,request.params?.toolSummary]
   .map(value=>typeof value==='string'?value.replace(/\s+/g,' ').trim():'')
   .find(value=>value&&!commandKeys.some(key=>value===key||value.includes(key)))
  const title=[tool?.title,request.params?.title]
   .map(value=>typeof value==='string'?value.replace(/\s+/g,' ').trim():'').find(Boolean)
  const generic=/^(?:tool action|tool|bash|shell|terminal|run|run command|execute|exec|command|powershell)$/i
  const titleVariants=title?[title,normalize(unwrapShellCommand(title))]:[]
  const resemblesCommand=titleVariants.some(value=>commandKeys.some(key=>value===key||value.includes(key)||key.includes(value)))
  const usableTitle=title&&!resemblesCommand?title:undefined
  const needsShell=!summary&&(!usableTitle||generic.test(usableTitle))
  const shell=needsShell&&shellCommand?shellIntent(shellCommand)?.trim():undefined
  const description=summary??(usableTitle&&!generic.test(usableTitle)?usableTitle:undefined)??shell??usableTitle??(command?'Run command':'Tool action')
  const options=permissionOptions(request)
  const choices=options.map(({id,name,kind})=>name?name+' ['+id+']':kind&&kind!==id?kind+' ['+id+']':id)
  const optionFor=(answer:string)=>{
   const matching=options.filter((option,i)=>option.id===answer||option.name===answer||choices[i]===answer)
   if(!matching.length&&answer==='allow')for(const option of options)if(option.kind==='allow_once')matching.push(option)
   if(matching.length===1)return matching[0]
  }
  const deny=(answer:string)=>/^(?:(deny|cancel|reject)$|error:)/i.test(answer.trim())
  const prompt=requester?`${requester} asks for approval: `:'Permission requested: '
  const question=prompt+description+(detail?'\n'+detail:'')
  const answer=await this.askCoordinator(worker.id,dispatch.id,question,[...choices,'deny'],
   'permission',signal,answer=>deny(answer)||optionFor(answer)!==undefined,undefined,onAnswer,plan)
  if(plan&&answer===plan.revise)return permissionResult(plan.revise)
  const option=optionFor(answer)
  return permissionResult(!deny(answer)&&option&&isAllowOption(option)?option.id:undefined)
 }
 askCoordinator(workerId:string,dispatchId:string|undefined,question:string,options?:string[],kind:QuestionRecord['kind']='permission',signal?:AbortSignal,accept?:(x:string)=>boolean,fields?:QuestionRecord['fields'],onAnswer?:()=>void,plan?:ReturnType<typeof planPermission>){
  if(this.closed||signal?.aborted)return Promise.resolve('error: question cancelled')
  const rr=this.activeOrResolve(workerId,dispatchId)
  if('error'in rr)return Promise.resolve(`error: ${rr.error}`)
  const worker=this.store.worker(workerId)!
  const choices=options?.length?' Options: '+options.join(', ')+'.':''
  const wakeQuestion=kind==='permission'?question:question.slice(0,500)
  const {q,wake}=this.store.db.transaction(()=>{
   const q=this.store.question({workerId,dispatchId:rr.dispatch.id,question,options,kind,fields})
   return{q,wake:this.recordWake(worker.pane,'wake_coordinator',`Worker ${workerId} asks: ${wakeQuestion}${choices}${questionSuffix(q.id)}`,workerId,{questionId:q.id,dispatchId:q.dispatchId})}
  }).immediate()
  const {promise,resolve}=Promise.withResolvers<string>()
  this.questions.set(q.id,{resolve:answer=>{onAnswer?.();resolve(answer)},accept,plan})
  this.output(workerId,q.dispatchId,'system',question)
  this.scheduleTray(workerId)
  const abort=()=>{
   if(!this.questions.delete(q.id))return
   if(!this.closed&&(kind!=='question'||this.store.dispatch(q.dispatchId)?.status==='done')){
    for(const wake of this.store.cancelQuestionAndWakes(q))this.retractWake(wake)
    this.scheduleTray(workerId)
    this.workerDirty(workerId)
    this.drainQueuedMessages(workerId)
    this.siblings.drain(workerId)
    this.reconcileRuntime(workerId,q.dispatchId)
   }
   resolve('error: requester disconnected')
  }
  signal?.addEventListener('abort',abort,{once:true})
  this.routeWake(wake)
  if(!worker.coordinatorId)this.notifyStatus()
  return signal?promise.finally(()=>signal.removeEventListener('abort',abort)):promise
 }
 replyToWorker(questionId:string,answer:string,revision?:string){
  const question=this.store.getQuestion(questionId)
  if(question?.status!=='pending')return{ok:false,error:'question is no longer pending'}
  const worker=this.store.worker(question.workerId),dispatch=this.store.latestDispatchFor(question.workerId)
  const callback=this.questions.get(questionId)
  if(!worker||dispatch?.id!==question.dispatchId||(!callback&&question.kind!=='question'))
   return{ok:false,error:'question no longer matches the worker turn'}
  if(typeof answer!=='string'||!answer.trim()||(callback?.accept&&!callback.accept(answer)))return{ok:false,error:'invalid answer to the worker question'}
  const recorded=this.store.db.transaction(()=>{
   if(!this.store.answerQuestion(questionId,answer))return false
   if(revision&&callback?.plan)this.store.enqueueWorkerMessage(worker.id,revision)
   if(!callback)this.store.enqueueWorkerMessage(worker.id,`Answer to your pending question (not an approval):\n\nQuestion: ${question.question}\nAnswer: ${answer}`)
   return true
  }).immediate()
  if(!recorded)return{ok:false,error:'question is no longer pending'}
  this.questions.delete(questionId)
  if(callback?.plan)this.workerDirty(worker.id)
  callback?.resolve(answer)
  for(const wake of this.store.pendingWakesForQuestion(worker.id,questionId))this.resolveWake(wake,'delivered')
  if(!callback||this.store.hasPendingWorkerMessages(worker.id))this.drainQueuedMessages(worker.id)
  this.siblings.drain(worker.id)
  this.emitWorkerTray(this.store.worker(worker.id)!)
  this.reconcileRuntime(worker.id,dispatch.id)
  return{ok:true}
 }
 private expireQuestions(workerId:string,dispatchId?:string,keepDurable=false){
  const questions=this.store.pendingQuestionsForWorker(workerId)
  for(const q of questions){
   if(dispatchId!==undefined&&q.dispatchId!==dispatchId)continue
   this.questions.get(q.id)?.resolve('error: worker turn ended')
   this.questions.delete(q.id)
   if(keepDurable&&q.kind==='question')continue
   for(const wake of this.store.cancelQuestionAndWakes(q))this.retractWake(wake)
  }
  return questions.length!==0
 }
 private retrySource(w:WorkerRecord){
  if(w.dismissed||w.interruptedAt!=null||w.status==='running'||w.status==='queued'||this.workerBusy(w.id)||
   this.store.hasPendingQuestion(w.id)||this.store.hasPendingWorkerMessages(w.id)||!workspaceDirectory(w.cwd))return
  const source=this.store.latestDispatchFor(w.id)
  if(source&&source.status!=='running'&&source.task.trim())return source
 }
 private retryWorker(id:string,dispatchId:string){
  if(typeof dispatchId!=='string'||!dispatchId)throw new RequestError('Missing retry dispatch',400)
  const key=JSON.stringify(['retry',id,dispatchId])
  const hit=this.store.getIdempotent(key)
  if(hit)return {...hit,idempotent_replay:true}
  const source=this.retrySource(this.store.worker(id)!)
  if(source?.id!==dispatchId||!this.runtimes.has(id)&&!this.opts.runtimeFactory&&!this.agentSpecs(this.store.worker(id)!.agent).some(a=>a.ready))
   throw new RequestError('Retry unavailable for this dispatch',409)
  const dispatch=this.store.db.transaction(()=>{
   const next=this.claimFollowUp(id,source.task,this.store.dispatchAssignment(source.id))!
   this.store.putIdempotent(key,{worker_id:id,dispatch_id:next.id})
   return next
  }).immediate()
  this.launchFollowUp(id,dispatch)
  return {worker_id:id,dispatch_id:dispatch.id}
 }
 async sendToWorker(workerId:string,task:string,mode:FollowUpMode='queue',binding?:CoordinatorBinding,attachments?:WorkerImage[],overseer?:OverseerMessageProvenance){
  const worker=this.store.worker(workerId)
  if(!worker)return{error:'unknown worker'}
  if(typeof task!=='string')throw new Error('Invalid worker task')
  const images=attachments===undefined?[]:validateImages(attachments,this.store.queuedWorkerMessages(workerId).flatMap(m=>m.images??[]))
  if(images.length&&worker.supportsImages!==true)throw new Error('Worker does not support image input')
  if(!task.trim()&&!images.length)throw new Error('A task or image is required')
  if(overseer&&!this.overseerProvenanceValid(overseer,workerId))return{error:'overseer intervention is stale'}
  const rt=this.runtimes.get(workerId)
  const busy=this.workerBusy(workerId)
  let steerFallback=false
  const enqueue=(text:string,img?:WorkerImage[])=>{
   const message=this.store.enqueueWorkerMessage(workerId,text,img)
   if(overseer)this.store.recordOverseerDelivery(message.id,workerId,overseer)
   return message
  }
  if((mode==='steer'||mode==='steer_after_tool')&&busy){
   const turn=this.inFlight.get(workerId),active=this.store.activeDispatchFor(workerId)
   if(!images.length&&turn&&active&&!this.interrupting.has(workerId)&&rt?.supportsSteer&&rt.steer){
    let result:SteerResult=false
    const invalidate=this.siblings.captureActivity(workerId)
    try{result=await rt.steer(task)}catch{}
    if(result)invalidate()
    if(this.closed)return{error:'broker stopped'}
    if(result&&overseer){
     if(binding)this.requireBinding(binding)
     if(!this.overseerProvenanceValid(overseer,workerId))return{error:'overseer intervention is stale'}
    }
    if(result==='startedNewTurn'){
     this.output(workerId,active.id,'system',adapterTurnHeader+task)
     return{worker_id:workerId,delivery:'adapter_started' as const,reused_session:true,next:'The adapter started a separate turn. No broker dispatch or completion wake is available for it.'}
    }
    if(result){
     this.output(workerId,active.id,'system',steerHeader+task)
     return{worker_id:workerId,dispatch_id:active.id,delivery:'steered' as const,reused_session:true,next:workerCompletion}
    }
    if(this.stoppedTurns.has(turn))return{error:'follow-up cancelled'}
   }
   if(overseer&&!this.overseerProvenanceValid(overseer,workerId))return{error:'overseer intervention is stale'}
   if(binding){
    this.requireBinding(binding)
    this.sessions.guardWorker(binding,workerId)
   }
   steerFallback=mode==='steer'
  }
  if(mode==='interrupt'){
   const message=enqueue(task,images)
   this.emitWorkerTray(worker)
   this.workerDirty(workerId)
   if(this.interrupting.has(workerId))return this.queuedReceipt(workerId,message.id)
   if(this.siblings.busy(workerId)){
    this.siblings.cancel(workerId)
    return this.queuedReceipt(workerId,message.id)
   }
   if(busy)return this.interruptWorker(workerId,message.id)
   this.expireQuestions(workerId)
   return this.deliverQueued(workerId,message.id,false)
  }
  if(this.workerBusy(workerId)||this.store.hasPendingQuestion(workerId)){
   const message=enqueue(task,images)
   this.emitWorkerTray(worker)
   this.workerDirty(workerId)
   if(mode==='steer_after_tool'&&!this.interrupting.has(workerId)){
    const turn=this.inFlight.get(workerId)
    if(turn&&!rt?.promptEnded&&!this.stoppedTurns.has(turn)&&this.store.activeDispatchFor(workerId)){
     return this.steerAfterTool(workerId,message.id,turn)
    }
   }
   return this.queuedReceipt(workerId,message.id,steerFallback)
  }
  if(images.length||overseer)enqueue(task,images)
  const dispatch=this.drainQueuedMessages(workerId,images.length||overseer?undefined:task)!
  return{worker_id:workerId,dispatch_id:dispatch.id,delivery:'started' as const,reused_session:true,next:workerCompletion}
 }
 private taskBusy(workerId:string){
  return this.interrupting.has(workerId)||this.inFlight.has(workerId)||!!this.store.activeDispatchFor(workerId)
 }
 private workerBusy(workerId:string){
  return this.siblings.busy(workerId)||this.taskBusy(workerId)
 }
 siblingSteerable(id:string){
  const turn=this.inFlight.get(id)
  return !this.closed&&!!turn&&!this.stoppedTurns.has(turn)&&!this.interrupting.has(id)&&!this.runtimes.get(id)?.promptEnded&&
   !!this.store.activeDispatchFor(id)&&!this.store.hasPendingQuestion(id)
 }
 siblingAvailable(id:string){
  return !this.closed&&!this.draining.has(id)&&!this.taskBusy(id)&&!this.store.hasPendingQuestion(id)&&
   !this.store.hasPendingWorkerMessages(id)&&!this.runtimes.get(id)?.hasBackgroundWork
 }
 siblingSettled(id:string){
  if(this.closed)return
  const runtime=this.runtimes.get(id)
  if(runtime?.peerDisconnected){
   this.dropRuntime(id)
   void runtime.stop().catch(error=>console.warn('Closing disconnected worker failed',id,error))
  }
  this.drainQueuedMessages(id)
  this.siblings.drain(id)
  this.scheduleTray(id)
  const latest=this.store.latestDispatchFor(id)
  if(latest)this.reconcileRuntime(id,latest.id)
 }
 private queuedReceipt(workerId:string,messageId:string,steerFallback=false){
  return{worker_id:workerId,message_id:messageId,delivery:'queued' as const,queued_count:this.store.queuedWorkerMessages(workerId,false).length,reused_session:true,
   ...(steerFallback?{steer_fallback:true}:{}),next:'Queued for this worker. All queued messages will coalesce into its next turn automatically — do not poll; continue other work or end your turn.'}
 }
 private steerSnapshot(workerId:string):PendingSteer|undefined{
  const pending=this.pendingSteers.get(workerId)
  if(pending)return{state:pending.state,tool:pending.tool}
 }
 private discardSteer(workerId:string){
  const pending=this.pendingSteers.get(workerId)
  if(!pending)return
  this.clearSteer(workerId)
  for(const id of pending.messages)this.store.takeQueuedWorkerMessage(workerId,id)
 }
 private clearSteer(workerId:string){
  const pending=this.pendingSteers.get(workerId)
  if(!pending)return
  this.pendingSteers.delete(workerId)
  pending.abort.abort()
  if(!this.closed){
   this.scheduleTray(workerId)
   this.workerDirty(workerId)
  }
 }
 private steerAfterTool(workerId:string,messageId:string,turn:Promise<void>){
  let pending=this.pendingSteers.get(workerId)
  if(pending)pending.messages.add(messageId)
  else{
   const rt=this.runtimes.get(workerId),active=rt?.activeTools?.()??[]
   if(!active.length)return this.interruptWorker(workerId,messageId)
   if(!rt?.waitForToolBoundary)return this.queuedReceipt(workerId,messageId)
   pending={state:'waiting_for_tool',tool:active[0].label,abort:new AbortController(),turn,messages:new Set([messageId])}
   this.pendingSteers.set(workerId,pending)
   this.emitWorkerTray(this.store.worker(workerId)!)
   this.workerDirty(workerId)
   const boundary=rt.waitForToolBoundary(active.map(t=>t.id),pending.abort.signal)
   void this.waitToSteer(workerId,messageId,pending,boundary)
  }
  return{...this.queuedReceipt(workerId,messageId),delivery:'waiting_for_tool' as const,waiting_tool:pending.tool,
   next:'Waiting for current tools to finish before steering. Queued messages will coalesce into one follow-up.'}
 }
 private async waitToSteer(workerId:string,messageId:string,pending:BoundarySteer,boundary:Promise<'settled'|'aborted'>){
  try{
   const result=await Promise.race([boundary,pending.turn])
   if(result!=='settled'||pending.abort.signal.aborted||this.inFlight.get(workerId)!==pending.turn||
    this.runtimes.get(workerId)?.promptEnded||!this.store.activeDispatchFor(workerId)||!this.store.hasPendingWorkerMessages(workerId))return
   pending.state='interrupting'
   this.emitWorkerTray(this.store.worker(workerId)!)
   this.workerDirty(workerId)
   await this.interruptWorker(workerId,messageId)
  }finally{
   if(this.pendingSteers.get(workerId)===pending)this.clearSteer(workerId)
  }
 }
 private async interruptWorker(workerId:string,messageId:string){
  if(this.pendingSteers.get(workerId)?.state==='waiting_for_tool')this.clearSteer(workerId)
  const turn=this.inFlight.get(workerId),active=this.store.activeDispatchFor(workerId)
  if(turn)this.stoppedTurns.add(turn)
  this.interrupting.add(workerId)
  try{
   if(active)this.finish(workerId,active.id,'stopped')
   else if(this.expireQuestions(workerId))this.emitWorkerTray(this.store.worker(workerId)!)
   try{await this.runtimes.get(workerId)?.cancel?.()}catch{}
   if(turn){
    let timer:ReturnType<typeof setTimeout>|undefined
    try{await Promise.race([turn.catch(()=>{}),new Promise<void>(resolve=>{timer=setTimeout(resolve,3000)})])}
    finally{clearTimeout(timer)}
   }
  }finally{this.interrupting.delete(workerId)}
  const receipt=this.deliverQueued(workerId,messageId,true)
  if(!this.closed&&!this.workerBusy(workerId)){
   const latest=this.store.latestDispatchFor(workerId)
   if(latest)this.reconcileRuntime(workerId,latest.id)
  }
  return receipt
 }
 private deliverQueued(workerId:string,messageId:string,interrupted:boolean){
  if(this.closed)return{error:'broker stopped'}
  const dispatch=this.drainQueuedMessages(workerId)
  const message=this.store.workerMessage(workerId,messageId)
  if(!message||message.status==='cancelled')return{error:'follow-up cancelled'}
  if(!dispatch)return this.queuedReceipt(workerId,messageId)
  return{worker_id:workerId,dispatch_id:dispatch.id,delivery:interrupted?'interrupted' as const:'started' as const,reused_session:true,next:workerCompletion}
 }
 private canDrain(workerId:string,task?:string){
  return !this.closed&&!this.draining.has(workerId)&&!this.workerBusy(workerId)&&
   (task!==undefined||(this.store.hasPendingWorkerMessages(workerId)&&!this.store.hasPendingQuestion(workerId)))
 }
 private claimFollowUp(workerId:string,task?:string,assignmentOverride?:string){
  const queued=this.store.queuedWorkerMessages(workerId,false)
  const overseerIds=new Set(this.store.overseerDeliveriesForWorker(workerId).map(row=>row.messageId))
  const tasks=queued.map(message=>message.task)
  if(task!==undefined)tasks.push(task)
  if(!tasks.length)return
  const instruction=followUpTask(tasks)
  const assignmentTasks=queued.filter(message=>!overseerIds.has(message.id)&&!isOverseerInstruction(message.task)).map(message=>message.task)
  if(task!==undefined){
   const direct=assignmentOverride??(isOverseerInstruction(task)?'':task)
   if(direct)assignmentTasks.push(direct)
  }
  const assignment=assignmentTasks.length?followUpTask(assignmentTasks):''
  const prev=this.store.dispatchesFor(workerId).at(-1)
  const d=this.store.createDispatch({workerId,task:instruction,followUpOf:prev?.id,token:this.nextDispatchToken(workerId),assignment:assignment===instruction?undefined:assignment})
  this.store.claimQueuedWorkerMessages(workerId,d.id,false)
  this.store.updateWorker(workerId,{status:'running',dismissed:false,settledAt:undefined,currentDoing:undefined,output:undefined,error:undefined,reportPath:undefined,filesModified:[]})
  return d
 }
 private launchFollowUp(workerId:string,dispatch:DispatchRecord){
  this.draining.add(workerId)
  try{
   if(dispatch.followUpOf)this.expireQuestions(workerId,dispatch.followUpOf)
   this.startRuntime(workerId,dispatch.id)
   this.workerDirty(workerId)
  }finally{this.draining.delete(workerId)}
 }
 private drainQueuedMessages(workerId:string,task?:string){
  if(!this.canDrain(workerId,task))return
  this.revalidateOverseerDeliveries(workerId)
  if(!this.canDrain(workerId,task))return
  const dispatch=this.store.db.transaction(()=>this.claimFollowUp(workerId,task)).immediate()
  if(dispatch)this.launchFollowUp(workerId,dispatch)
  return dispatch
 }
 async stopWorker(id:string,opts:{close?:boolean;removeWorktree?:boolean}|boolean=false){
  const o=typeof opts==='boolean'?{close:opts}:opts,w=this.store.worker(id)
  if(!w)return{ok:false}
  this.stoppedPeers.add(id)
  this.evictedPeers.delete(id)
  this.siblings.cancel(id)
  this.clearSteer(id)
  const active=this.store.activeDispatchFor(id),rt=this.runtimes.get(id)
  this.siblings.clearActivity(id,active?.id)
  const close=o.close
  const turn=this.inFlight.get(id)
  if(turn)this.stoppedTurns.add(turn)
  if(close){
   this.clearRuntimeTimer(id)
   this.dropRuntime(id)
  }
  const cancelled=this.store.cancelQueuedWorkerMessages(id)
  if(active){
   for(const dispatch of this.store.dispatchesFor(id)){
    if(dispatch.status==='running'&&dispatch.id!==active.id)this.finish(id,dispatch.id,'stopped')
   }
   this.finish(id,active.id,'stopped')
  }
  if(cancelled){
   if(!active)this.emitWorkerTray(this.store.updateWorker(id,{status:'stopped',settledAt:now()}))
   this.workerDirty(id)
  }
  if(this.expireQuestions(id))this.emitWorkerTray(this.store.worker(id)!)
  if(close)await rt?.stop()
  else if(active||this.inFlight.has(id))await rt?.cancel?.()
  if(!this.closed){
   const latest=this.store.latestDispatchFor(id)
   if(latest)this.reconcileRuntime(id,latest.id)
  }
  if(o.removeWorktree&&w.worktreePath)await removeWorktree(w.cwd,w.worktreePath).catch(()=>{})
  return{ok:true}
 }
 dismissWorker(id:string){
  const worker=this.store.worker(id)
  if(!worker)return{ok:false,error:'unknown worker'}
  if(worker.status==='running'||worker.status==='queued')return{ok:false,error:'cannot dismiss active worker'}
  this.evictedPeers.delete(id)
  this.siblings.cancel(id)
  this.discardSteer(id)
  const parentIds=this.store.workerPins(id,'coordinator').map(pin=>pin.id)
  for(const route of this.workerParentRoutes(worker))this.emitWorkerParentClear(route,parentIds)
  this.clearWorkerPinViews(id)
  this.emitWorkerTray(this.store.updateWorker(id,{dismissed:true}))
  return{ok:true}
 }
 resolveWake(wake:WakeRecord,status:'delivered'|'cancelled'){
  if(wake.coordinatorId)this.store.markWakeForCoordinator(wake.coordinatorId,wake.id,status)
  else this.store.acknowledgeWake(wake.id,status,wake.pane)
  this.retractWake(wake)
 }
 private retractWake({id,pane,windowKey,coordinatorId}:WakeRecord){
  this.fallbackRecipients.delete(id)
  if(coordinatorId){
   const owner=this.coordinators.byId(coordinatorId)
   if(owner?.connection){
    const event={type:'cancel_wake',wake:{id,pane:owner.pane,coordinatorId,generation:owner.generation}}
    if(owner.provider==='omp')this.emitMap(this.ompSubs,owner.pane,event)
    else if(this.sessions.acpWakes(owner))this.emitMap(this.traySubs,owner.pane,event)
    else this.emitMap(this.winSubs,owner.windowKey,event)
   }
  }else{
   const event={type:'cancel_wake',wake:{id,pane}}
   if(this.legacyOmp.has(pane))this.emitMap(this.ompSubs,pane,event)
   else this.queueWindow({windowKey},event)
  }
 }
 readWorker(id:string,offset=0,view='summary',mark=true){
  const w=this.store.worker(id);if(!w)return{error:'unknown worker'}
  if(!['summary','transcript','tools'].includes(view))return{error:'unknown worker view'}
  if(mark){
   const questions=new Set(this.store.pendingQuestionsForWorker(id).flatMap(q=>this.store.pendingWakesForQuestion(id,q.id).map(wake=>wake.id)))
   const wakes=this.store.pendingWakesForWorker(id).filter(wake=>!questions.has(wake.id))
   for(const wake of wakes)this.resolveWake(wake,'delivered')
   if(wakes.length&&w.coordinatorId)this.notifyStatus()
  }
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
  const visual=mergeVisualReceipts([...suppressedVisualReceipts(this.store,id,dispatchId),visualReceipt(this.store,id,dispatchId)])
  const visualMeta=visualPage(visual,offset)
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
   widgets:visualMeta.widgets,annotations:visual.annotations,widgets_total:visual.widgets.length,next_offset:visualMeta.next_offset,
   output_excerpt,total_output_chars:output.length,has_more_output,
   worker:{id},has_more:visualMeta.has_more,total_bytes:Buffer.byteLength(output)
  }
 }
 queueWindow(w:Pick<WorkerRecord,'windowKey'>,x:any){
  const exact=this.winSubs.get(w.windowKey)
  if(exact?.size){
   for(const send of exact)send(x)
   return
  }
  if(x.wake?.status==='pending'&&!x.wake.coordinatorId){
   const recipients=new Set<string>()
   for(const [key,subs] of this.winSubs)if(subs.size)recipients.add(key)
   if(recipients.size)this.fallbackRecipients.set(x.wake.id,recipients)
  }
  this.broadcastWin(x)
 }
 private requestCapture(pane:string,binding:CoordinatorBinding|undefined,send:(requestId:string)=>void){
  const requestId=rid('cap'),{promise,resolve}=Promise.withResolvers<CapturedTranscript>()
  const timer=setTimeout(()=>{this.timers.delete(timer);this.transcriptCaptures.delete(requestId);resolve({})},1500)
  this.timers.add(timer)
  this.transcriptCaptures.set(requestId,{pane,binding,resolve:result=>{clearTimeout(timer);this.timers.delete(timer);resolve(result)}})
  send(requestId)
  return promise
 }
 private async capturePaneContext(pane:string,windowKey:string,binding?:CoordinatorBinding,signal?:AbortSignal,sourceHint?:string,modeOnly=false){
  let turns:HandoffTurn[]=[],cwd:string|undefined,sourceAgent:string|undefined,modeLabel:string|undefined
  const native=binding?.provider==='omp'||sourceHint==='omp'
  let complete=false
  if(modeOnly){
   for(const windowFirst of [true,false]){
    if(!pane||complete)break
    this.checkHandoffSource(pane,binding,signal)
    let r:CapturedTranscript
    if(windowFirst){
     const send=[...this.winSubs.get(windowKey)??[]].at(-1)
     if(!send)continue
     r=await this.requestCapture(pane,binding,requestId=>send({type:'capture_transcript',requestId,pane,modeOnly:true}))
    }else{
     if(!this.traySubs.get(pane)?.size)continue
     r=await this.requestCapture(pane,binding,requestId=>this.emitMap(this.traySubs,pane,{type:'capture_transcript',requestId,modeOnly:true}))
    }
    modeLabel??=r.modeLabel
    complete=!!modeLabel
   }
   return{turns,cwd,sourceAgent,modeLabel}
  }
  for(const windowFirst of [native,!native]){
   if(!pane||complete)break
   this.checkHandoffSource(pane,binding,signal)
   let r:CapturedTranscript
   if(windowFirst){
    const send=[...this.winSubs.get(windowKey)??[]].at(-1)
    if(!send)continue
    r=await this.requestCapture(pane,binding,requestId=>send({type:'capture_transcript',requestId,pane}))
   }else{
    if(!this.traySubs.get(pane)?.size)continue
    r=await this.requestCapture(pane,binding,requestId=>this.emitMap(this.traySubs,pane,{type:'capture_transcript',requestId}))
   }
   if(!turns.length&&r.turns?.length)turns=r.turns
   cwd??=workspaceDirectory(r.cwd);sourceAgent||=r.sourceAgent;modeLabel??=r.modeLabel
   complete=!!(turns.length&&cwd&&(sourceAgent||(native&&(binding?.provider||sourceHint))))
   if(windowFirst&&native&&complete&&!modeLabel&&this.traySubs.get(pane)?.size){
    const trayMode=await this.requestCapture(pane,binding,requestId=>this.emitMap(this.traySubs,pane,{type:'capture_transcript',requestId,modeOnly:true}))
    modeLabel??=trayMode.modeLabel
   }
  }
  return{turns,cwd,sourceAgent,modeLabel}
 }
 private handoffSource(req:Request,input:Pick<HandoffInput,'pane'|'window_key'>,binding?:CoordinatorBinding){
  if(binding){
   this.checkPane(binding,input.pane)
   return binding
  }
  const pane=input.pane??process.env.TERN_PANE??''
  const current=this.coordinators.current(pane)
  if(req.headers.get('x-tern-widget')!=='1'){
   if(current)throw new RequestError('managed handoff requires a coordinator connection',403)
   return
  }
  if(req.headers.get('x-tern-pane')!==pane)throw new RequestError('pane does not match handoff source',403)
  const generation=req.headers.get('x-tern-generation')
  if(!current||String(current.generation)!==generation||current.windowKey!==input.window_key)throw new RequestError('stale handoff source',409)
  return this.requireBinding(current)
 }
 private checkHandoffSource(pane:string,binding?:CoordinatorBinding,signal?:AbortSignal){
  if(this.closed)throw new RequestError('broker stopped',409)
  if(signal?.aborted)throw new RequestError('handoff request cancelled',409)
  if(binding)this.requireBinding(binding)
  else if(this.coordinators.current(pane))throw new RequestError('stale handoff source',409)
 }
 async handoffSession(input:HandoffInput,binding?:CoordinatorBinding,signal?:AbortSignal):Promise<HandoffReceipt>{
  const pane=binding?.pane??String(input.pane??process.env.TERN_PANE??'')
  const windowKey=binding?.windowKey??input.window_key??''
  this.checkHandoffSource(pane,binding,signal)
  if(!input.client_request_id)return this.handoffInner(input,pane,windowKey,binding,signal)
  const key=this.requestKey('handoff',input.client_request_id,pane,windowKey,binding)
  const pending=this.handoffs.get(key)
  if(pending){
   const receipt=await pending
   this.checkHandoffSource(pane,binding,signal)
   return receipt
  }
  const hit=this.store.getIdempotent(key)
  if(hit)return hit
  const operation=this.handoffInner(input,pane,windowKey,binding,signal,key)
  this.handoffs.set(key,operation)
  try{return await operation}finally{this.handoffs.delete(key)}
 }
 private async handoffInner(input:HandoffInput,sourcePane:string,sourceWindowKey:string,source?:CoordinatorBinding,signal?:AbortSignal,key?:string):Promise<HandoffReceipt>{
  const requested=(input.agent??'').trim()
  if(!requested)throw new Error('agent is required')
  const available=handoffAgents(this.opts)
  const target=available.find(a=>a.id.toLowerCase()===requested.toLowerCase())
  if(!target)throw new Error(`Unknown handoff agent "${requested}". Available: ${available.filter(a=>a.ready).map(a=>a.id).join(', ')||'(none)'}`)
  if(!target.ready)throw new Error(`Unavailable handoff agent "${target.id}": ${target.detail}`)
  const placement=input.placement==='split'?'split':'tab'
  const transferWorkers=input.transfer_workers!==false
  const workers=source?this.store.workersForCoordinator(source.id):sourcePane?this.store.legacyWorkers(sourcePane):[]
  const selected=transferWorkers?workers.map(worker=>worker.id):[]
  const profile=providerProfile(target.id)
  const suppliedModeOnly=!!input.transcript?.length&&(source?.provider??input.source_agent)==='omp'&&profile.id!=='omp'
  const captured=input.transcript?.length
   ?{turns:input.transcript,cwd:workspaceDirectory(input.cwd),sourceAgent:input.source_agent,modeLabel:suppliedModeOnly?(await this.capturePaneContext(sourcePane,sourceWindowKey,source,signal,input.source_agent,true)).modeLabel:undefined}
   :await this.capturePaneContext(sourcePane,sourceWindowKey,source,signal,input.source_agent)
  this.checkHandoffSource(sourcePane,source,signal)
  const cwd=captured.cwd??workspaceDirectory(source?.cwd)??workspaceDirectory(input.cwd)
  if(!cwd)throw new RequestError('Handoff cancelled: no existing working directory for the source conversation. Reopen it in the project folder and retry.',400)
  const sourceAgent=captured.sourceAgent||source?.provider||input.source_agent||'unknown'
  const policySource=source?.provider||captured.sourceAgent||input.source_agent||'unknown'
  const git=await captureGitSnapshot(cwd)
  this.checkHandoffSource(sourcePane,source,signal)
  if(workspaceDirectory(cwd)!==cwd)throw new RequestError(`Handoff cancelled: working directory is no longer available: ${cwd}`,409)
  const handoffId=rid('h')
  const launch=[...this.winSubs.get(sourceWindowKey)??[]].at(-1)
  const explicitMode=normalizePermissionMode(input.mode)
  const sourceMode=explicitMode??this.paneModes.get(sourcePane)??(source?this.coordinators.modeOf(source.id):undefined)
  let mode=handoffLaunchMode(policySource,target.id,sourceMode,captured.modeLabel)
  if(explicitMode!==undefined){
   const explicitLaunch=handoffLaunchMode(policySource,target.id,explicitMode)
   if(explicitLaunch!==undefined&&(mode===undefined||launchModeRank[explicitLaunch]<launchModeRank[mode]))mode=explicitLaunch
  }
  const mapMode=profile.id==='vibe'||isGenericProvider(target.id)
  const catalog=input.model||mapMode?this.store.agentCatalog(target.id)[0]:undefined
  let nativeMode:string|undefined
  if(mapMode&&mode!==undefined){
   const vibe=profile.id==='vibe'
   if(catalog)nativeMode=matchingModeIds(target.id,mode,catalog.modes)[0]
   else if(vibe)nativeMode=profile.modeCandidates[mode][0]
   if((vibe&&mode==='read-only')||(!nativeMode&&(vibe||catalog?.modes.length)))
    throw new RequestError(`Mode "${mode}" is not available for agent "${target.id}".`,400)
  }
  let model=input.model,matched:CatalogModel|undefined
  if(model){
   const models=catalog?.models??[]
   const match=matchCatalogModel(model,models)
   if(!match&&models.filter(candidate=>matchCatalogModel(model!,[candidate])).length>1)
    throw new RequestError(`Ambiguous model "${model}" for ${target.id}. Use the full model ID.`,400)
   matched=match
   model=match?.id??model
  }
  if(input.effort&&matched&&matched.efforts!==undefined&&!matched.efforts.includes(input.effort))
   throw new RequestError(`Effort "${input.effort}" is not available for model "${matched.id}" on agent "${target.id}".`,400)
  const sourceModel=source?.model??this.paneModels.get(sourcePane)
  const packet=buildHandoffPacket({
   handoffId,dataDir:this.opts.dataDir,sourceAgent,targetAgent:target.id,cwd,sourceModel,targetModel:model,
   rawTurns:captured.turns,workers,transferWorkers:transferWorkers&&!!launch,git,brief:input.brief,nextStep:input.next_step,
  })
  this.store.createHandoff({
   id:handoffId,sourcePane,sourceWindowKey,sourceAgent,sourceCoordinatorId:source?.id,
   targetAgent:target.id,targetModel:model,targetEffort:input.effort,...(mode!==undefined?{targetMode:mode}:{}),
   placement,cwd,brief:input.brief,nextStep:input.next_step,
   transcriptPath:packet.transcriptPath,turnsIncluded:packet.turnsIncluded,
   turnsOmitted:packet.turnsOmitted,totalTurns:packet.totalTurns,
   workersTransferred:[],parentHandoffId:packet.parentHandoffId,state:'prepared',createdAt:now(),
  })
  const receipt:HandoffReceipt={
   handoff_id:handoffId,launched:false,agent:target.id,model,effort:input.effort,placement,
   transcript_path:packet.transcriptPath,turns_included:packet.turnsIncluded,turns_omitted:packet.turnsOmitted,
   total_turns:packet.totalTurns,workers_transferred:[],
  }
  if(!launch){
   if(key)this.store.putIdempotent(key,receipt)
   return receipt
  }
  let committed=false
  try{
   this.store.updateHandoffState(handoffId,'launching')
   const startedAfter=this.coordinators.connectionSeq()
   const {promise,resolve}=Promise.withResolvers<HandoffLaunch>()
   const settle=(result:HandoffLaunch)=>{
    clearTimeout(timer);this.timers.delete(timer);this.handoffLaunches.delete(handoffId);resolve(result)
   }
   const cancel=()=>settle({ok:false,error:'handoff request cancelled'})
   const timer=setTimeout(()=>settle({ok:false,error:'window launch timed out'}),10000)
   this.timers.add(timer)
   this.handoffLaunches.set(handoffId,settle)
   signal?.addEventListener('abort',cancel,{once:true})
   launch({
    type:'launch_handoff',requestId:handoffId,
    handoff:{id:handoffId,sourcePane,sourceAgent:policySource,cwd,agent:target.id,model,effort:input.effort,...(mode!==undefined?{mode}:{}),...(nativeMode?{nativeMode}:{}),placement,prompt:packet.prompt},
   })
   const launched=await promise.finally(()=>signal?.removeEventListener('abort',cancel))
   this.checkHandoffSource(sourcePane,source,signal)
   const targetPane=launched.targetPane
   if(!launched.ok||!targetPane)throw new Error(launched.error||'failed to launch handoff target')
   if(sourcePane===targetPane)throw new RequestError('handoff target must be a new pane',409)
   let targetWindowKey=launched.targetWindowKey??sourceWindowKey
   let destination:CoordinatorBinding|undefined
   if(source){
    destination=await this.sessions.waitForTarget(targetPane,target.id)
    this.checkHandoffSource(sourcePane,source,signal)
    destination=this.requireBinding(destination)
    const registrations=this.coordinators.connectionsSince(targetPane,startedAfter)
    if(destination.id===source.id||registrations.length!==1||registrations[0]!==destination.connection||
     (launched.connection!==undefined&&launched.connection!==destination.connection)||
     (launched.targetWindowKey!==undefined&&launched.targetWindowKey!==destination.windowKey))
     throw new RequestError('handoff target does not match the launched coordinator',409)
    const opened=workspaceDirectory(destination.cwd)
    if(!opened||opened!==cwd&&realpathSync.native(opened)!==realpathSync.native(cwd))
     throw new RequestError(`Handoff opened in ${destination.cwd||'an unknown folder'} instead of ${cwd}. Workers were not transferred.`,409)
    targetWindowKey=destination.windowKey
   }else if(this.coordinators.current(targetPane))throw new RequestError('legacy handoff cannot target a managed pane',409)
   this.store.updateHandoffState(handoffId,'verified',{targetPane,targetWindowKey,targetCoordinatorId:destination?.id})
   if(target.id!=='omp'&&mode&&!this.paneModes.has(targetPane)){
    const targetMode=target.id==='copilot'&&mode==='read-only'?'ask':mode
    this.paneModes.set(targetPane,targetMode)
    if(destination&&!destination.readOnly)this.coordinators.setMode(destination.id,targetMode)
   }
   let workersTransferred:string[]=[]
   if(transferWorkers&&sourcePane){
    if(source&&destination){
     const moved=this.store.db.transaction(()=>{
      const moved=this.coordinators.transferInTx(source.id,destination.id,selected)
      this.store.updateHandoffState(handoffId,'committed',{targetPane,targetWindowKey,workersTransferred:moved.workerIds,targetCoordinatorId:destination.id})
      return moved
     }).immediate()
     committed=true
     workersTransferred=moved.workerIds
     this.sessions.notifyTransfer(source,destination,moved)
    }else{
     const moved=this.store.db.transaction(()=>{
      const moved=this.store.transferPaneWorkersInTx(sourcePane,targetPane,targetWindowKey,selected)
      this.store.updateHandoffState(handoffId,'committed',{targetPane,targetWindowKey,workersTransferred:moved.workerIds})
      return moved
     }).immediate()
     committed=true
     workersTransferred=moved.workerIds
     for(const wake of moved.wakes){
      this.fallbackRecipients.delete(wake.id)
      const cancel={type:'cancel_wake',wake:{id:wake.id,pane:sourcePane}}
      this.emitMap(this.winSubs,wake.windowKey,cancel)
      this.emitMap(this.ompSubs,sourcePane,cancel)
      const targetWake={...wake,pane:targetPane,windowKey:targetWindowKey,coordinatorId:undefined}
      if(!this.emitOmpWake(targetWake))this.emitMap(this.winSubs,targetWindowKey,{type:wake.kind,wake:targetWake})
     }
     this.emitTray(sourcePane)
     this.emitTray(targetPane)
    }
   }else{
    this.store.updateHandoffState(handoffId,'committed',{targetPane,targetWindowKey,workersTransferred:[],targetCoordinatorId:destination?.id})
    committed=true
   }
   for(const workerId of workersTransferred)this.revalidateOverseerDeliveries(workerId)
   const complete={...receipt,launched:true,source_pane:sourcePane||undefined,target_pane:targetPane,workers_transferred:workersTransferred}
   this.store.db.transaction(()=>{
    this.store.updateHandoffState(handoffId,'delivered',{targetPane,targetWindowKey,workersTransferred,targetCoordinatorId:destination?.id,error:null})
    if(key)this.store.putIdempotent(key,complete)
   }).immediate()
   return complete
  }catch(error){
   if(!committed){
    const message=error instanceof Error?error.message:String(error)
    this.store.updateHandoffState(handoffId,'failed',{error:message,workersTransferred:[]})
   }
   throw error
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
  if(!this.legacyOmp.has(wake.pane))return false
  this.emitMap(this.ompSubs,wake.pane,{type:wake.kind,wake,worker:worker&&ompWorker(worker)})
  return true
 }
 queueWake(pane:string,kind:string,text:string,workerId?:string,link?:WakeLink){
  return this.routeWake(this.recordWake(pane,kind,text,workerId,link))
 }
 private recordWake(pane:string,kind:string,text:string,workerId?:string,link?:WakeLink){
  const worker=workerId?this.store.worker(workerId):undefined
  return this.store.wake({windowKey:worker?.windowKey??pane,pane:worker?.pane??pane,workerId,kind,text,...link})
 }
 routeWake(wake:WakeRow,delivery:'owner'|'fallback'='fallback'){
  if(wake.coordinatorId){this.sessions.wake(wake);this.notifyStatus()}
  else if(!this.coordinators.current(wake.pane)&&!this.emitOmpWake(wake)){
   const event={type:wake.kind,wake}
   if(delivery==='owner')this.emitMap(this.winSubs,wake.windowKey,event)
   else this.queueWindow(wake,event)
  }
  return wake
 }
 jobsChanged(workerId:string){
  if(this.closed)return
  this.scheduleTray(workerId)
  this.siblings.drain(workerId)
 }
 private scheduleTray(workerId:string){
  if(this.dirtyTrays.has(workerId))return
  this.dirtyTrays.add(workerId)
  const timer=setTimeout(()=>{
   this.timers.delete(timer)
   if(!this.dirtyTrays.delete(workerId))return
   const worker=this.store.worker(workerId)
   if(worker)this.emitWorkerTray(worker)
  },100)
  this.timers.add(timer)
 }
 private workerPanes(worker:WorkerRecord){
  return worker.coordinatorId?this.sessions.viewers(worker.coordinatorId).map(binding=>binding.pane):[worker.pane]
 }
 private emitWorkerTray(worker:WorkerRecord){
  this.dirtyTrays.delete(worker.id)
  for(const pane of this.workerPanes(worker))this.emitPaneUpdate(pane)
  this.notifyStatus()
 }
 private emitPaneUpdate(pane:string,overseer=false){
  const event=overseer?{type:'update',overseer:true}:{type:'update'}
  this.emitMap(this.traySubs,pane,event)
  this.emitMap(this.ompSubs,pane,event)
 }
 nativeAgentsFor(pane:string){
  const entry=this.nativeAgents.get(pane)
  if(!entry)return
  if(this.store.leases.bindingForPane(pane)?.generation===entry.generation)return entry.agents
  this.nativeAgents.delete(pane)
 }
 emitTray(pane:string){
  if(this.trayEmitting.has(pane)){this.trayQueued.add(pane);return}
  this.trayEmitting.add(pane)
  try{
   this.nativeAgentsFor(pane)
   this.emitPaneUpdate(pane,true)
   this.notifyStatus()
  }finally{
   this.trayEmitting.delete(pane)
   if(this.trayQueued.delete(pane))this.emitTray(pane)
  }
 }
 notifyStatus(){
  if(this.winSubs.size)this.broadcastWin({type:'status_snapshot',...widgetSnapshot(this)})
 }
}
export async function createBroker(opts:BrokerOpts){return new Broker(opts).start()}
