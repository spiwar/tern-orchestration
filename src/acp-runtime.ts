import {boundedOutput,providerUsage,structured,type WorkerUsage} from './worker-output'
import {isGuardianUpdate,guardianReview} from './worker-review'
import {BackgroundJobs} from './background-jobs'
import {planPermission} from './plan-review'
import {AcpClient} from './acp-client'
import {questionFields,elicitationValue,requesterLabel} from './worker-questions'
import {acpInitialize,configOptions,matchCatalogModel,mergeSessionConfig,modeName,parseAgentCatalog,selectChoices,unavailableModel,type AcpSessionConfig,type ModelSuggestion} from './agent-catalog'
import {resolveAgent,type AgentSpec} from './agent-registry'
import {isGenericProvider,matchingModeIds,modeCandidates,modeIdKey,providerProfile} from './provider-profiles'
import {isOrchestrationMcpCall,isRemoteOrchestrationMcpCall,RecentToolCalls,selectLeastPrivilegedAllow} from './orch-mcp-approve'
import {toolEvidence} from './overseer-evidence'
import type {Evidence} from './overseer-types'
import type {AgentCatalogEntry,Compaction,DispatchRecord,PermissionMode,PlanStep,QuestionRecord,ToolDiff,ToolUpdate,WorkerRecord} from './types'
import {normalizePermissionMode,now} from './types'

export interface RuntimeHooks{
 jobsChanged?(workerId:string):void
 tool(workerId:string,e:Omit<ToolUpdate,'workerId'>):void
 output(workerId:string,dispatchId:string,kind:'message'|'thought'|'system',text:string,compaction?:Compaction):void
 usage(workerId:string,u:WorkerUsage,dispatchId?:string):void
 sessionReady?(workerId:string,x:Partial<Pick<WorkerRecord,'acpSessionId'|'executedModel'|'executedEffort'|'currentMode'|'sessionTitle'|'plan'|'supportsImages'>>):void
 catalog?(entry:AgentCatalogEntry):void
 findModelSuggestion?(model:string,agent:string):ModelSuggestion|undefined
 askCoordinator?(workerId:string,dispatchId:string,question:string,options?:string[],kind?:QuestionRecord['kind'],signal?:AbortSignal,accept?:(x:string)=>boolean,fields?:QuestionRecord['fields'],onAnswer?:()=>void):Promise<string>
 promptDone(worker:WorkerRecord,dispatch:DispatchRecord,output:string,stopReason?:string):void
 error(worker:WorkerRecord,dispatch:DispatchRecord,error:string):void
 permission(worker:WorkerRecord,dispatch:DispatchRecord,request:any,signal?:AbortSignal,requester?:string,onAnswer?:()=>void):Promise<any>
 overseerEvent?(workerId:string,dispatchId:string,event:Evidence):void
}
export interface RuntimeStartOptions{brokerJsonPath:string;cliPath:string;bunExe:string;settingsPath?:string;agentOverrides?:AgentSpec[];codexAcpPath?:string;command?:string[];catalog?:AgentCatalogEntry;priorContext?:string;dispatchToken?:string;brokerUrl?:string;mcpHttp?:boolean;autoApproveMcp?:boolean}
export function mapMode(mode:PermissionMode='ask',agent='codex'){return modeCandidates(agent,mode)[0]}

export function permissionOptions(request:any){
 const options: {id:string;name?:string;kind?:string}[]=[]
 for(const option of request.params?.options??[]){
  const id=option.optionId??option.id
  if(typeof id==='string'&&id)options.push({id,name:option.name,kind:option.kind})
 }
 return options
}
export function isAllowOption(option:ReturnType<typeof permissionOptions>[number]){
 return ['allow_once','allow_session','allow_always'].includes(option.kind??option.id)
}
export function permissionResult(optionId?:string){
 return optionId?{outcome:{outcome:'selected',optionId}}:{outcome:{outcome:'cancelled'}}
}

function outputText(value:any):string{
 if(value==null)return ''
 if(typeof value==='string')return value
 if(Array.isArray(value))return value.map(outputText).filter(Boolean).join('\n')
 if(value.type==='diff'||value.type==='terminal')return ''
 if(typeof value.text==='string')return value.text
 if(typeof (value.combinedOutput??value.combined_output)==='string')return value.combinedOutput??value.combined_output
 if(value.content!=null)return outputText(value.content)
 if(typeof value.stdout==='string'||typeof value.stderr==='string')return [value.stdout,value.stderr].filter(Boolean).join('\n')
 return JSON.stringify(value)
}

export function commandInput(input:any){return typeof input==='string'?input:input?.command??input?.cmd??input?.CommandLine??input?.command_line??input?.commandLine}
function configValue(option:ReturnType<typeof configOptions>[number]|undefined){return option?.currentValue??option?.value}
const genericToolKinds:Record<string,true>={other:true,unknown:true,tool:true,generic:true}
function textValue(value:unknown,limit:number){
 if(typeof value!=='string')return
 const text=value.trim()
 return text?text.slice(0,limit):undefined
}
function intentInput(u:any,command:string|undefined){
 const normalized=command?.trim()
 const flattened=normalized?.replace(/\s+/g,' ')
 const looksLikeCommand=(text:string)=>!!flattened&&(text===normalized||text===flattened
  ||flattened.includes(text)&&/^(?:cd|git|bun|npm|npx|node|deno|pwsh|powershell|bash|sh|cmd|ls|cat|rg|grep|find|sed|awk|curl|python|python3|go|cargo|make|docker)\b/i.test(text))
 for(const candidate of [u.rawInput?.toolSummary,u.toolSummary,u.rawInput?.intent,u.rawInput?.description,u.intent,u.description]){
  const text=textValue(candidate,4096)
  if(!text||looksLikeCommand(text))continue
  return text
 }
}
function currentModel(config:AcpSessionConfig){return configValue(configOptions(config,'model')[0])??config.models?.currentModelId??config.currentModelId}
function currentMode(config:AcpSessionConfig){return modeName(configValue(configOptions(config,'mode')[0])??config.modes?.currentModeId??'')}
function reportedMode(response:any){
 const value=configValue(configOptions(response??{},'mode')[0])??response?.currentModeId??response?.modes?.currentModeId
 return typeof value==='string'&&value?modeName(value):undefined
}
function planSteps(entries:unknown):PlanStep[]{
 if(!Array.isArray(entries))return []
 return entries.flatMap((step):PlanStep[]=>{
  if(typeof step?.content!=='string'||!['pending','in_progress','completed'].includes(step.status))return []
  return [{content:step.content,status:step.status,priority:typeof step.priority==='string'?step.priority:undefined}]
 })
}
function toolDiffs(content:unknown):ToolDiff[]{
 if(!Array.isArray(content))return []
 return content.flatMap((block):ToolDiff[]=>block?.type==='diff'&&typeof block.path==='string'?[{
  path:block.path,oldText:typeof block.oldText==='string'?block.oldText:undefined,newText:typeof block.newText==='string'?block.newText:undefined,
 }]:[])
}
function cancelAnswer(answer:string){return /^(?:cancel$|error:)/i.test(answer)}

const CLAUDE_AUTH_ERROR='Claude Code authentication required. Run `claude auth login` in a Tern terminal, then retry the worker. Claude Desktop sign-in is separate.'
const peerSteerResume='\n\nAfter handling the peer message above, resume your assigned task where you left off.'
function peerSteerCancellation(error:unknown){
 if(typeof error!=='object'||error===null)return false
 const {code,name,message}=error as {code?:unknown;name?:unknown;message?:unknown}
 return code===-32800||name==='AbortError'||typeof message==='string'&&/cancel/i.test(message)
}
function nonBlank(value:unknown):value is string{return typeof value==='string'&&value.trim()!==''}
function workId(id:unknown):id is string{return typeof id==='string'&&id.length>0}
function cancelled(state:unknown){return typeof state==='string'&&/^(cancelled|canceled|stopped|interrupted|aborted)$/i.test(state)}
const terminalToolStatuses=new Set(['completed','failed','cancelled','error','done'])
function workEnded(state:unknown){
 return typeof state==='string'&&(terminalToolStatuses.has(state)||cancelled(state))
}
function overseerStatus(status:unknown,exitCode:number|undefined){
 const value=typeof status==='string'?status.trim().toLowerCase().replace(/[\s-]+/g,'_'):''
 if(cancelled(value)||value==='interrupted'||value==='aborted'||value==='stopped')return 'cancelled'
 if(value==='failed'||value==='failure'||value==='error'||value==='errored'||(exitCode!==undefined&&exitCode!==0))return 'failed'
 if(value==='completed'||value==='complete'||value==='done'||value==='success'||value==='succeeded'||value==='ok'||exitCode===0)return 'completed'
 if(value==='in_progress'||value==='running'||value==='started'||value==='active')return 'in_progress'
 if(value==='pending'||value==='queued'||value==='waiting'||value==='requested')return 'pending'
 return value||undefined
}
function genericOverseerEvidence(event:Evidence){
 if(event.path||!event.tool)return false
 const text=event.text?.trim().toLowerCase()
 if(!text)return true
 const tool=event.tool.trim().toLowerCase()
 if(text===tool)return true
 return text===(toolEvidence({title:event.tool},'permission')?.tool??tool).trim().toLowerCase()
}
const peerTool=/^(?:(?:mcp__tern[-_]orchestration__|tern-orchestration[:/]+\s*|MCP Tool )?message_worker|Calling message_worker from tern-orchestration)$/i
function peerToolInput(u:any,title:string|undefined){
 const input=u.rawInput
 const name=u._meta?.mcp?.name??u._meta?.mcp?.toolName??u.toolName??input?.ToolName??input?.toolName??input?.tool_name??input?.tool??u.tool??u.name
 if(title&&peerTool.test(title)||typeof name==='string'&&peerTool.test(name))return input?.arguments??input?.Arguments??input?.args??input??{}
}
function toolOutput(u:any){
 const chunk=u._meta?.terminal_output?.data??u._meta?.terminal_output_delta?.data
 const delta=u.outputDelta??u.output_delta??u.rawOutput?.delta??u.contentDelta??u.delta??(typeof chunk==='string'?chunk:undefined)
 const incremental=delta!=null||u.outputMode==='delta'||u.isDelta===true
 const exitOnly=u.rawOutput&&typeof u.rawOutput==='object'&&!Array.isArray(u.rawOutput)&&Object.keys(u.rawOutput).every(key=>['exit_code','exitCode'].includes(key))
 const rawOutput=outputText(delta)||(!exitOnly&&outputText(u.rawOutput))||outputText(u.content)
 const trailer=rawOutput.match(/(?:\r?\n|^)[ \t]*<shellId:[^\r\n]*? completed with exit code (-?\d+)>\s*$/i)
 const rawExit=u._meta?.terminal_exit?.exit_code??u.rawOutput?.exitCode??u.rawOutput?.exit_code??u.exitCode??trailer?.[1]
 const exitCode=rawExit!=null&&rawExit!==''&&Number.isInteger(Number(rawExit))?Number(rawExit):undefined
 return {title:[u.title,u.name,u.tool].find(nonBlank),incremental,exitOnly,exitCode,text:trailer?rawOutput.slice(0,trailer.index):rawOutput}
}

export type SteerResult=boolean|'startedNewTurn'
type PeerSteerSchedule={dispatch:string;sessionId:string;phase:'waiting'|'claimed';take:()=>string|undefined;text?:string}
export class AcpWorkerRuntime{
 client?:AcpClient; sessionId?:string; output=''; executing=false
 private readonly recentTools=new RecentToolCalls()
 private readonly executeTools=new Set<string>()
 private readonly guardianTools=new Set<string>()
 private runningTools=new Map<string,string>()
 private anonymousTools:string[]=[]
 private toolWaiters=new Set<(id?:string)=>void>()
 private lastToolTitle=''
 private init:any
 private config:AcpSessionConfig={}
 private opening=false
 private promptsInFlight=0
 private promptResult?:{stopReason?:string;usage?:unknown}
 private cancelled=false
 private steers=new Set<Promise<SteerResult>>()
 private peerSteerSchedule?:PeerSteerSchedule
 private peerSteerOpen=false
 private peer?:{output:string;messageId?:string;cancel:()=>void}
 private peerOnly=false
 private replaying=false
 private resumed=false
 private modelApplied=false
 private requiredMode?:string
 private effortApplied?:string
 private optionError?:Error
 private optionUpdate=Promise.resolve()
 private newSessionUpdates?:any[]
 private readonly overseerTools=new Map<string,Evidence>()
 private readonly children=new Map<string,string|undefined>()
 private readonly activeChildren=new Set<string>()
 private readonly asyncTasks=new Map<string,Set<string>>()
 private readonly jobTracker:BackgroundJobs
 get jobs(){return this.jobTracker.snapshot()}
 private readonly backgroundInventory=new Map<string,Set<string>>()
 private readonly codexChildren=new Set<string>()
 private readonly agyCommands=new Set<string>()
 private readonly agyBackground=new Set<string>()
 private readonly autoApproveMcp:boolean
 constructor(public worker:WorkerRecord,private hooks:RuntimeHooks,private opts:RuntimeStartOptions){
  this.autoApproveMcp=opts.autoApproveMcp??(process.env.TERN_ORCH_AUTO_APPROVE_MCP!=='0')
  this.jobTracker=new BackgroundJobs(this.profile.backgroundDialect==='claude')
 }
 private get profile(){return providerProfile(this.worker.agent||'codex')}
 private isAuthFailure(error:unknown){
  if(this.profile.id!=='claude'||typeof error!=='object'||error===null)return false
  const {code,message}=error as {code?:unknown;message?:unknown}
  return code===-32000||message==='Authentication required'
 }
 private get strictOptions(){return this.profile.strictOptions}
 private get prompting(){return this.promptsInFlight>0}
 get promptEnded(){return !this.prompting&&!this.opening}
 get peerDisconnected(){return this.client?.closed===true}
 get supportsPeerRestore(){return this.init?.agentCapabilities?.loadSession===true}
 get supportsSteer(){
  const {steering}=this.profile
  return steering==='session-prompt'||steering==='acp-steering'&&this.init?._meta?.steering?.supported===true
 }
 private get backgroundSources(){
  return this.activeChildren.size+this.asyncTasks.size+this.backgroundInventory.size+this.codexChildren.size+this.agyBackground.size
 }
 get hasBackgroundWork(){
  return !!this.client&&!this.client.closed&&(this.backgroundSources>0||this.jobTracker.hasDetached)
 }
 activeTools(){return Array.from(this.runningTools,([id,label])=>({id,label}))}
 waitForToolBoundary(toolIds:Iterable<string>,signal?:AbortSignal):Promise<'settled'|'aborted'>{
  if(signal?.aborted)return Promise.resolve('aborted')
  const pending=new Set(Array.from(toolIds).filter(id=>this.runningTools.has(id)))
  if(!pending.size)return Promise.resolve('settled')
  return new Promise(resolve=>{
   const finish=(result:'settled'|'aborted')=>{
    this.toolWaiters.delete(ended)
    signal?.removeEventListener('abort',abort)
    resolve(result)
   }
   const abort=()=>finish('aborted')
   const ended=(id?:string)=>{
    if(id===undefined||pending.delete(id)&&!pending.size)finish('settled')
   }
   this.toolWaiters.add(ended)
   signal?.addEventListener('abort',abort,{once:true})
  })
 }
 private clearTools(){
  this.runningTools.clear()
  this.anonymousTools=[]
  this.overseerTools.clear()
  for(const ended of this.toolWaiters)ended()
 }
 private trackTool(toolCallId:unknown,title:string|undefined,state:ToolUpdate['state'],start:boolean){
  if(!this.prompting||this.cancelled)return
  let id=workId(toolCallId)?toolCallId:undefined
  if(!id){
   if(!start)id=this.anonymousTools.find(key=>this.runningTools.get(key)===title)??this.anonymousTools[0]
   if(!id){
    if(state!=='run')return
    id=crypto.randomUUID()
    this.anonymousTools.push(id)
   }
   if(state&&state!=='run')this.anonymousTools.splice(this.anonymousTools.indexOf(id),1)
  }
  if(state==='run'||!state&&this.runningTools.has(id)){
   this.runningTools.set(id,title??this.runningTools.get(id)??'tool')
  }else if(state&&this.runningTools.delete(id)){
   for(const ended of this.toolWaiters)ended(id)
  }
 }
 async start(dispatch:DispatchRecord,prompt:string){
  if(this.peer||this.peerOnly)throw new Error('Worker is answering a sibling')
  this.clearTools()
  this.currentDispatch=dispatch.id
  this.recentTools.clear()
  this.executeTools.clear()
  this.guardianTools.clear()
  this.lastToolTitle=''
  this.executing=true;this.cancelled=false;this.output=''
  try{
   if(!this.client||this.client.closed){
    await this.open()
    if(dispatch.followUpOf&&!this.resumed&&this.opts.priorContext)prompt+=`\n\nPrior work (saved reference only):\n${this.opts.priorContext}`
   }else if(this.profile.id==='vibe'||isGenericProvider(this.worker.agent)){
    this.opening=true
    await this.applyMode(this.worker.agent)
    this.opening=false
   }
   if(this.cancelled)return
   this.checkMode()
   this.peerSteerOpen=true
   try{
    let text=prompt,images=dispatch.images
    for(;;){
     let claim:string|undefined
     try{
      await this.prompt(text,images)
      claim=this.consumePeerSteer(dispatch.id)
     }catch(e){
      claim=this.consumePeerSteer(dispatch.id)
      if(claim===undefined||!peerSteerCancellation(e))throw e
     }
     if(claim===undefined)break
     text=claim;images=undefined
    }
   }finally{
    this.peerSteerOpen=false
    if(this.peerSteerSchedule?.dispatch===dispatch.id)this.peerSteerSchedule=undefined
    while(this.steers.size)await Promise.all(this.steers)
   }
   await this.optionUpdate
   if(this.optionError)throw this.optionError
   const pr=this.promptResult
   if(pr?.stopReason==='end_turn')for(const id of this.agyCommands)this.agyBackground.add(id)
   if(pr?.usage)this.hooks.usage(this.worker.id,providerUsage(pr.usage),dispatch.id)
   this.hooks.promptDone({...this.worker,acpSessionId:this.sessionId},dispatch,this.output,pr?.stopReason)
  }catch(e){
   const error=this.optionError??e
   const authFailure=this.isAuthFailure(error)
   if(this.opening||this.optionError||this.client?.closed||authFailure){
    await this.client?.stop()
    this.client=undefined;this.resetConnection()
   }
   this.hooks.error({...this.worker,acpSessionId:this.sessionId},dispatch,authFailure?CLAUDE_AUTH_ERROR:error instanceof Error?error.message:String(error))
  }finally{this.clearTools();this.agyCommands.clear();this.executing=false;this.opening=false}
 }
 private async prompt(text:string,images?:DispatchRecord['images']){
  if(images?.length&&this.init?.agentCapabilities?.promptCapabilities?.image!==true)throw new Error('This worker does not support image prompts')
  const prompt=[...(text?[{type:'text',text}]:[]),...(images??[]).map(({mime,data})=>({type:'image',mimeType:mime,data}))]
  this.promptsInFlight++
  try{
   this.promptResult=await this.client!.request('session/prompt',{sessionId:this.sessionId,prompt})
  }finally{
   if(--this.promptsInFlight===0)this.planApproval?.abort()
  }
 }
 async peerSteer(text:string):Promise<boolean>{
  return this.profile.steering==='acp-steering'&&await this.steer(text)!==false
 }
 schedulePeerSteer(take:()=>string|undefined):boolean{
  if(!this.peerSteerable)return false
  const dispatch=this.currentDispatch,sessionId=this.sessionId!
  const existing=this.peerSteerSchedule
  if(existing&&existing.dispatch===dispatch&&existing.sessionId===sessionId){
   if(existing.phase==='claimed'){
    let text:string|undefined
    try{text=take()}catch{return true}
    if(text)existing.text=(existing.text?existing.text+'\n\n':'')+text
   }
   return true
  }
  const schedule:PeerSteerSchedule={dispatch,sessionId,phase:'waiting',take}
  this.peerSteerSchedule=schedule
  void this.waitPeerSteer(schedule)
  return true
 }
 private get peerSteerable(){
  return this.peerSteerOpen&&this.executing&&this.prompting&&!this.opening&&!this.cancelled&&!this.peer&&!this.peerOnly&&
   !!this.client&&!this.client.closed&&!!this.sessionId&&!!this.currentDispatch&&!this.pendingRequests.size
 }
 private peerSteerLive(schedule:PeerSteerSchedule){
  return this.peerSteerSchedule===schedule&&this.peerSteerable&&this.currentDispatch===schedule.dispatch&&this.sessionId===schedule.sessionId
 }
 private clearPeerSteer(schedule:PeerSteerSchedule){
  if(this.peerSteerSchedule===schedule)this.peerSteerSchedule=undefined
 }
 private consumePeerSteer(dispatchId:string){
  const schedule=this.peerSteerSchedule
  if(!schedule||schedule.dispatch!==dispatchId||schedule.phase!=='claimed')return undefined
  this.peerSteerSchedule=undefined
  return this.cancelled?undefined:(schedule.text??'')+peerSteerResume
 }
 private async waitPeerSteer(schedule:PeerSteerSchedule){
  for(;;){
   if(!this.peerSteerLive(schedule)){this.clearPeerSteer(schedule);return}
   const ids=this.activeTools().map(tool=>tool.id)
   if(!ids.length)break
   if(await this.waitForToolBoundary(ids)==='aborted'){this.clearPeerSteer(schedule);return}
  }
  if(!this.peerSteerLive(schedule)){this.clearPeerSteer(schedule);return}
  let text:string|undefined
  try{text=schedule.take()}catch{this.clearPeerSteer(schedule);return}
  if(!text){this.clearPeerSteer(schedule);return}
  schedule.phase='claimed'
  schedule.text=text
  this.client!.send({jsonrpc:'2.0',method:'session/cancel',params:{sessionId:schedule.sessionId}})
 }
 async restorePeerTurn(text:string,signal:AbortSignal):Promise<string>{
  signal.throwIfAborted()
  if(this.client||this.executing||this.peerOnly||!nonBlank(this.worker.acpSessionId))throw new Error('Sibling needs an isolated runtime and a saved session')
  this.peerOnly=true
  let stopping:Promise<unknown>|undefined
  const abort=()=>{stopping=this.client?.stop()}
  signal.addEventListener('abort',abort,{once:true})
  try{await this.open()}finally{
   signal.removeEventListener('abort',abort)
   if(stopping)await stopping
   signal.throwIfAborted()
  }
  return this.peerTurn(text,signal)
 }
 async peerTurn(text:string,signal:AbortSignal):Promise<string>{
  signal.throwIfAborted()
  const {client,sessionId}=this
  if(!client||client.closed||!sessionId||this.opening||this.peer||this.executing||this.cancelled||this.hasBackgroundWork||this.pendingRequests.size)
   throw new Error('Sibling needs a warm idle session')
  let timer:NodeJS.Timeout|undefined
  const cancel=()=>{
   if(timer!==undefined)return
   client.send({jsonrpc:'2.0',method:'session/cancel',params:{sessionId}})
   timer=setTimeout(()=>void client.stop(),1000)
  }
  this.checkMode()
  const peer=this.peer={output:'',cancel}
  signal.addEventListener('abort',cancel,{once:true})
  try{
   const result=await client.request('session/prompt',{sessionId,prompt:[{type:'text',text}]})
   return timer===undefined&&result?.stopReason==='end_turn'?peer.output.trim():''
  }finally{
   clearTimeout(timer)
   signal.removeEventListener('abort',cancel)
   this.peer=undefined
   signal.throwIfAborted()
  }
 }
 async steer(text:string):Promise<SteerResult>{
  if(!this.supportsSteer||!this.prompting||this.cancelled)return false
  const pending=this.profile.steering==='session-prompt'?this.prompt(text).then(()=>true,()=>false)
   :this.client!.request('_session/steering',{
    sessionId:this.sessionId,prompt:[{type:'text',text}],_meta:{steering:{idleBehavior:'promptRequired'}},
   }).then((result):SteerResult=>result?.outcome==='startedNewTurn'?'startedNewTurn':result?.outcome==='injected'||result?.outcome==='queued',()=>false)
  this.steers.add(pending)
  try{return await pending}finally{this.steers.delete(pending)}
 }
 private resetConnection(){
  this.clearTools()
  this.abortRequests()
  this.planApproval=undefined
  this.init=undefined
  this.sessionId=undefined
  this.requiredMode=undefined
  const hadJobs=!this.peerOnly&&(this.backgroundSources>0||this.jobs.length>0)
  this.children.clear();this.activeChildren.clear();this.asyncTasks.clear();this.backgroundInventory.clear()
  this.jobTracker.clear()
  this.codexChildren.clear();this.agyCommands.clear();this.agyBackground.clear()
  if(hadJobs)this.hooks.jobsChanged?.(this.worker.id)
 }
 private async open(){
  this.opening=true
  this.resetConnection()
  this.resumed=false;this.modelApplied=false;this.effortApplied=undefined;this.optionError=undefined;this.optionUpdate=Promise.resolve();this.config={}
  const agent=(this.worker.agent||'codex').toLowerCase()
  const profile=this.profile
  if(profile.id==='vibe'&&normalizePermissionMode(this.worker.mode)==='read-only')throw new Error('Mistral Vibe does not support read-only permission mode.')
  const override=this.opts.command??(profile.id==='codex'&&this.opts.codexAcpPath
   ?[Bun.which('node')??process.execPath,this.opts.codexAcpPath]:undefined)
  const spec=override?undefined:resolveAgent(agent,this.opts)
  const normalizedMode=normalizePermissionMode(this.worker.mode)??'ask'
  const args=spec?(profile.prepareArgs?.(spec.args,{mode:normalizedMode})??spec.args):undefined
  const cmd=spec?[spec.command,...args!]:override!
  const env:Record<string,string>={
   ...spec?.env,
   TERN_ORCH_WORKER_ID:this.worker.id,
   TERN_ORCH_DISPATCH_ID:this.currentDispatch,
   TERN_ORCH_TSP_WRAPPED:'1',
  }
  profile.prepareEnv?.(env,{effort:this.worker.effort,baseEnv:process.env})
  const client=this.client=new AcpClient(cmd,this.worker.cwd,{
   ...env,
   TERN_ORCH_BROKER:undefined,
   TERN_ORCH_URL:undefined,
   TERN_ORCH_DISPATCH_TOKEN:undefined,
   TERN_ORCH_MCP_URL:undefined,
   TERN_ORCH_MCP_TOKEN:undefined,
   TERN_ORCH_CONNECTION:undefined,
   TERN_ORCH_GENERATION:undefined,
   TERN_PANE:undefined,
   TERN_WINDOW_PANE:undefined,
  })
  client.on('notification',m=>{if(this.client===client)this.notification(m)})
  client.on('request',m=>{if(this.client===client)void this.request(client,m).catch(()=>client.respondError(m.id,-32603,'ACP client could not handle the request'))})
  const initialize=profile.asyncTasks?{...acpInitialize,clientCapabilities:{
   ...acpInitialize.clientCapabilities,_meta:{terminal_output:true,jetbrains:{air:{version:1,capabilities:['asyncTasks']}}},
  }}:acpInitialize
  this.init=await client.request('initialize',initialize)
  if(this.peerOnly&&!this.supportsPeerRestore)throw new Error(`ACP agent ${agent} does not support session/load`)
  if(!this.peerOnly)this.hooks.sessionReady?.(this.worker.id,{supportsImages:this.init?.agentCapabilities?.promptCapabilities?.image===true})
  const params={cwd:this.worker.cwd,mcpServers:this.peerOnly?[]:[this.mcpServer()]}
  let res:any
  const canLoad=this.init?.agentCapabilities?.loadSession??this.opts.catalog?.capabilities.loadSession
  if(this.worker.acpSessionId&&canLoad){
   this.replaying=true
   try{
    const loadParams={...params,sessionId:this.worker.acpSessionId}
    res=await client.request('session/load',loadParams)
    const restored=res?.sessionId!==undefined?res.sessionId:res?.id
    if(this.peerOnly&&restored!==undefined&&restored!==loadParams.sessionId)throw new Error('ACP restored a different sibling session')
    this.sessionId=loadParams.sessionId
    this.resumed=true
   }catch(e){
    if(this.peerOnly||this.isAuthFailure(e))throw e
    this.config={};this.children.clear()
   }finally{this.replaying=false}
  }
  if(!this.resumed){
   if(this.peerOnly)throw new Error('Sibling session was not restored')
   const updates=this.newSessionUpdates=[]
   try{
    res=await client.request('session/new',params)
    this.sessionId=res?.sessionId??res?.id
   }finally{this.newSessionUpdates=undefined}
   if(this.sessionId)for(const update of updates)this.notification(update)
  }
  if(!this.sessionId)throw new Error(`ACP agent ${agent} did not return a session ID`)
  const strict=this.strictOptions
  this.config=mergeSessionConfig(mergeSessionConfig(strict?{}:this.init??{},res),this.config)
  this.publishConfig()
  if(!strict)await this.applyRequestedOptions(true)
  await this.applyMode(agent)
  await this.applyRequestedOptions(strict)
  if(!this.peerOnly)this.hooks.sessionReady?.(this.worker.id,{acpSessionId:this.sessionId})
  this.opening=false
 }
 private mcpServer(){
  const {dispatchToken,brokerUrl,mcpHttp}=this.opts
  const brokerEnv=dispatchToken?[{name:'TERN_ORCH_URL',value:brokerUrl??''},{name:'TERN_ORCH_DISPATCH_TOKEN',value:dispatchToken}]:[{name:'TERN_ORCH_BROKER',value:this.opts.brokerJsonPath}]
  return mcpHttp===true&&this.profile.id!=='devin'&&this.init?.agentCapabilities?.mcpCapabilities?.http===true&&dispatchToken&&brokerUrl
   ?{type:'http',name:'tern-orchestration',url:brokerUrl+'/mcp',headers:[
    {name:'Authorization',value:'Bearer '+dispatchToken},
    {name:'x-tern-worker-id',value:this.worker.id},
    ...(this.currentDispatch?[{name:'x-tern-dispatch-id',value:this.currentDispatch}]:[]),
   ]}
   :{name:'tern-orchestration',command:this.opts.bunExe,args:['run',this.opts.cliPath,'mcp'],env:[...brokerEnv,{name:'TERN_ORCH_WORKER_ID',value:this.worker.id},{name:'TERN_ORCH_DISPATCH_ID',value:this.currentDispatch||''}]}
 }
 private publishConfig(){
  if(this.peerOnly)return
  const catalog=parseAgentCatalog(this.worker.agent,this.init,this.config)
  const cached=this.resumed?this.opts.catalog:undefined
  this.hooks.catalog?.({
   ...catalog,
   models:this.config.models?.availableModels||this.config.configOptions?catalog.models:cached?.models??catalog.models,
   modes:this.config.modes?.availableModes||this.config.configOptions?catalog.modes:cached?.modes??catalog.modes,
   efforts:this.config.configOptions?catalog.efforts:cached?.efforts??catalog.efforts,
  })
  const executedModel=currentModel(this.config)
  const executedEffort=configValue(configOptions(this.config,'effort')[0])
  const mode=currentMode(this.config)
  this.hooks.sessionReady?.(this.worker.id,{
   ...(executedModel?{executedModel}:{}),...(executedEffort?{executedEffort}:{}),...(mode?{currentMode:mode}:{}),
  })
 }
 private async applyRequestedOptions(allowLegacy=false){
  const client=this.client!,sessionId=this.sessionId,strict=this.strictOptions
  const requested=this.worker.model
  if(requested&&!this.modelApplied){
   const {models}=parseAgentCatalog(this.worker.agent,this.init,this.config)
   const match=matchCatalogModel(requested,models)
   if(models.length&&!match)throw new Error(unavailableModel(requested,this.worker.agent,models,this.peerOnly?undefined:this.hooks.findModelSuggestion?.(requested,this.worker.agent)))
   const modelId=match?.id??requested
   const current=currentModel(this.config)??(!strict&&this.resumed?this.worker.executedModel:undefined)
   const alreadySelected=current?.toLowerCase()===modelId.toLowerCase()
   if(alreadySelected&&(strict||this.resumed||!match))this.modelApplied=strict||!!match
   else if(match||allowLegacy){
    const options=configOptions(this.config,'model')
    const option=options.find(option=>selectChoices(option).some(choice=>choice.value===modelId))??(!match?options[0]:undefined)
    const select=async()=>{
     const response=await client.request('session/set_config_option',{sessionId,configId:option?.id??'model',value:modelId})
     return {response,selected:configValue(configOptions(response??{},'model').find(item=>item.id===(option?.id??'model')))}
    }
    const legacy=async()=>{
     const response=await client.request('session/set_model',{sessionId,modelId})
     return {response,selected:response?.models?.currentModelId??response?.currentModelId??response?.modelId}
    }
    let result:{response:AcpSessionConfig;selected?:string}|undefined
    try{result=await (option?select:legacy)()}
    catch(e){
     if(this.isAuthFailure(e))throw e
     try{result=await (option?legacy:select)()}
     catch(e2){
      if(this.isAuthFailure(e2))throw e2
      if(strict||match&&!alreadySelected)throw new Error(`Agent "${this.worker.agent}" could not select model "${modelId}": ${e instanceof Error?e.message:String(e)}`)
     }
    }
    if(result){
     const {response}=result
     this.config=mergeSessionConfig(this.config,response)
     const selected=result.selected??(strict?currentModel(this.config):undefined)
     if((strict||match&&selected)&&selected?.toLowerCase()!==modelId.toLowerCase())throw new Error(`Agent "${this.worker.agent}" selected "${selected??'unknown'}" instead of requested model "${modelId}".`)
     this.effortApplied=undefined
     this.modelApplied=strict||!!match
     this.publishConfig()
     if(!this.peerOnly&&(selected||match))this.hooks.sessionReady?.(this.worker.id,{executedModel:selected??modelId})
    }else if(alreadySelected)this.modelApplied=!!match
   }
  }
  const effort=this.worker.effort
  if(!effort)return
  for(const option of configOptions(this.config,'effort')){
   const choices=selectChoices(option)
   const selected=choices.find(choice=>choice.value.toLowerCase()===effort.toLowerCase())?.value??(!strict&&!option.options&&allowLegacy?effort:undefined)
   if(!selected)continue
   const selection=`${option.id}:${selected}`
   if(!strict&&this.effortApplied===selection)return
   this.effortApplied=selection
   if(configValue(option)!==selected){
    try{
     const response=await client.request('session/set_config_option',{sessionId,configId:option.id,value:selected})
     this.config=mergeSessionConfig(this.config,response)
     const actual=configValue(configOptions(strict?this.config:response??{},'effort').find(item=>item.id===option.id))
     if(strict&&actual!==selected)throw new Error(`Agent reported "${actual??'unknown'}".`)
     this.publishConfig()
     if(!this.peerOnly&&(actual||choices.length))this.hooks.sessionReady?.(this.worker.id,{executedEffort:actual??selected})
    }catch(e){
     this.effortApplied=undefined
     if(this.isAuthFailure(e))throw e
     if(strict)throw new Error(`Agent "${this.worker.agent}" could not select effort "${effort}": ${e instanceof Error?e.message:String(e)}`)
    }
   }
   return
  }
  if(strict)throw new Error(`Effort "${effort}" is not available for the active model on agent "${this.worker.agent}".`)
 }
 private checkMode(){
  if(this.requiredMode&&modeIdKey(currentMode(this.config))!==modeIdKey(this.requiredMode)){
   this.optionError=new Error(`Agent "${this.worker.agent}" did not retain permission mode "${this.requiredMode}".`)
   throw this.optionError
  }
 }
 private async applyMode(agent:string){
  const strict=this.strictOptions,vibe=this.profile.id==='vibe',generic=isGenericProvider(agent)
  const mode=normalizePermissionMode(this.worker.mode)??'ask'
  const candidates=modeCandidates(agent,mode)
  const config=this.config
  const option=configOptions(config,'mode')[0]
  const choices=option&&selectChoices(option)
  const available=choices?.length?choices.map(choice=>choice.value):config.modes?.availableModes?.map(mode=>mode.id)??[]
  const current=currentMode(config)
  const advertised=available.length>0
  const matched=matchingModeIds(agent,mode,available)
  const hasMode=!!(advertised||option||current||this.requiredMode)
  const enforce=strict||vibe||generic&&hasMode
  const retain=enforce||mode==='auto'&&hasMode
  const failClosed=retain||advertised&&mode!=='full-access'
  const target=matched[0]??candidates[0]
  const permission=configOptions(config,'permissions').find(option=>option.id==='allow_all')
  let applied=enforce&&!!current&&(matched.length?modeIdKey(current)===modeIdKey(target):matchingModeIds(agent,mode,[current]).length>0)
  if(applied)this.requiredMode=current
  if(!applied&&enforce&&!matched.length)throw new Error(`Agent "${agent}" did not advertise permission mode "${target}" for "${mode}".`)
  const fallback=!advertised||mode!=='auto'&&mode!=='full-access'
  const attempts=applied||generic&&!hasMode?[]:!matched.length&&fallback?candidates:matched
  let failure:Error|undefined
  for(const modeId of attempts){
   const candidate=modeName(modeId)
   try{
    const params={sessionId:this.sessionId}
    const before=this.config
    const response=option
     ?await this.client!.request('session/set_config_option',{...params,configId:option.id,value:modeId})
     :await this.client!.request('session/set_mode',{...params,modeId})
    const update=this.config!==before&&!(vibe&&option)?reportedMode(this.config):undefined
    this.config=mergeSessionConfig(this.config,response)
    if(!option&&typeof response?.currentModeId==='string')this.config=mergeSessionConfig(this.config,{modes:{currentModeId:response.currentModeId}})
    if(strict){
     const selected=currentMode(this.config)
     if(modeIdKey(selected)!==modeIdKey(candidate))throw new Error(`Agent reported "${selected||'unknown'}".`)
     this.requiredMode=selected
     this.publishConfig()
     return
    }
    const reported=reportedMode(response)??update
    if(reported&&modeIdKey(reported)!==modeIdKey(candidate)&&failClosed){
     failure=new Error(`Agent "${agent}" reported "${reported}" instead of permission mode "${candidate}".`)
     continue
    }
    const legacy=!option&&!vibe&&response&&typeof response==='object'&&!Array.isArray(response)&&Object.keys(response).length===0
    if(!reported&&failClosed&&!legacy){
     failure=new Error(`Agent "${agent}" did not confirm permission mode "${candidate}".`)
     continue
    }
    if(!reported&&legacy)this.config=mergeSessionConfig(this.config,{modes:{currentModeId:modeId}})
    if(retain)this.requiredMode=reported??candidate
    if(!this.peerOnly&&(reported||legacy))this.hooks.sessionReady?.(this.worker.id,{currentMode:reported??candidate})
    applied=true
    break
   }catch(e){
    if(this.isAuthFailure(e))throw e
    failure=e instanceof Error?e:new Error(String(e))
    if(strict)throw new Error(`Agent "${agent}" could not enforce permission mode "${candidate}": ${failure.message}`)
   }
  }
  if(failClosed&&!applied)throw new Error(`Agent "${agent}" could not enforce permission mode "${target}": ${failure?.message??'no advertised mode was accepted'}`)
  if(permission&&!strict){
   const value=mode==='full-access'?'on':mode==='auto'?'auto':'off'
   const response=await this.client!.request('session/set_config_option',{sessionId:this.sessionId,configId:permission.id,value})
   this.config=mergeSessionConfig(this.config,response)
  }
 }
 private childState(id:string,patch:unknown){
  const state=patch&&typeof patch==='object'&&'state' in patch?patch.state:patch
  if(state==='running'||state==='requires_action')this.activeChildren.add(id)
  else if(state===null||state==='idle'||state==='unknown'||state==='disconnected'||workEnded(state))this.activeChildren.delete(id)
 }
 private removeBackground(source:Map<string,Set<string>>,session:string,id:string){
  const entries=source.get(session)
  if(entries?.delete(id)&&!entries.size)source.delete(session)
 }
 private backgroundUpdate(root:string,session:string,typ:string,u:any){
  if(typ==='subagent_update'||typ==='subagent_spawned'||typ==='subagent_state_update'){
   const id=typ==='subagent_update'?u.sessionId:u.subagentSessionId
   if(!workId(id)||id===session||id===root)return
   if(typ!=='subagent_state_update'){
    const name=[u.title,u.name,u.subagentName].find(nonBlank)
    this.children.set(id,name??(typ==='subagent_update'&&u.title===undefined?this.children.get(id):undefined))
   }
   if(!this.replaying&&this.children.has(id))this.childState(id,typ==='subagent_spawned'?'running':u.state)
   return
  }
  if(this.replaying)return
  const changed=this.jobTracker.observe(session,u,typ)
  if(typ==='state_update'){
   if(this.children.has(session))this.childState(session,u.state)
   if(Array.isArray(u.background)&&u.background.length){
    const entries=new Set<string>()
    for(const item of u.background){
     if(!workId(item?.type))continue
     const id=item.type==='terminal'?item.terminalId:item.type==='tool_call'?item.toolCallId:item.type==='subagent'?item.sessionId:undefined
     entries.add(workId(id)?`${item.type}:${id}`:'unknown')
    }
    if(entries.size)this.backgroundInventory.set(session,entries)
    else this.backgroundInventory.delete(session)
   }else this.backgroundInventory.delete(session)
  }else if(typeof typ==='string'&&typ.startsWith('async_task_')&&workId(u.asyncTaskId)){
   const state=u.state?.state??u.state??u.status??typ.slice(11)
   if(typ==='async_task_spawned'||state==='running'||state==='paused'){
    let tasks=this.asyncTasks.get(session)
    if(!tasks)this.asyncTasks.set(session,tasks=new Set())
    tasks.add(u.asyncTaskId)
   }else if(workEnded(state))this.removeBackground(this.asyncTasks,session,u.asyncTaskId)
  }else if(typ==='terminal_update'&&workId(u.terminalId)&&u.exitStatus!=null){
   this.removeBackground(this.backgroundInventory,session,`terminal:${u.terminalId}`)
  }else if(typ==='tool_call'||typ==='tool_call_update'){
   if(workId(u.toolCallId)&&(workEnded(u.status)||u._meta?.terminal_exit!==undefined&&this.jobTracker.terminalExited(session,u.toolCallId)))
    this.removeBackground(this.backgroundInventory,session,`tool_call:${u.toolCallId}`)
   const input=u.rawInput
   const agents=this.profile.backgroundDialect==='codex'&&(u._meta?.codex?.collaboration
    ||(workId(input?.senderThreadId)&&Array.isArray(input.receiverThreadIds)))?input?.agentsStates:undefined
   if(agents&&typeof agents==='object'&&!Array.isArray(agents))for(const [id,agent] of Object.entries(agents)){
    const status=(agent as {status?:unknown}|null)?.status
    if(status==='running'||status==='pendingInit')this.codexChildren.add(id)
    else if(status==='interrupted'||status==='errored'||status==='shutdown'||status==='notFound'||workEnded(status))this.codexChildren.delete(id)
   }
  }
  return changed
 }
 private agyCaller(id:unknown){
  if(this.profile.backgroundDialect==='agy'&&workId(id))return /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}):/i.exec(id)?.[1]
 }
 private overseerAuthored(call:any){
  return [call?.title,call?.name,call?.target,call?.toolSummary,call?.rawInput?.toolSummary,call?.rawInput?.command].some(value=>typeof value==='string'&&value.trimStart().startsWith('[Overseer]'))
 }
 private overseerEvidenceAuthored(event:Evidence){
  return [event.text,event.path,event.tool].some(value=>typeof value==='string'&&value.trimStart().startsWith('[Overseer]'))
 }
 private overseerTool(call:any,session:string|undefined,root:string|undefined,kind:'tool'|'permission'):Evidence|undefined{
  if(!this.hooks.overseerEvent||this.replaying)return
  if(this.overseerAuthored(call))return
  const event=toolEvidence(call,kind)
  if(!event)return
  if(this.overseerEvidenceAuthored(event))return
  if(session&&root&&session!==root&&event.key)event.key=`${session}:${event.key}`
  return event
 }
 private mergeOverseerEvidence(base:Evidence|undefined,next:Evidence|undefined):Evidence|undefined{
  if(!base)return next?{...next}:undefined
  if(next&&genericOverseerEvidence(next)&&!genericOverseerEvidence(base)){
   const merged:Evidence={...base}
   if(next.kind)merged.kind=next.kind
   if(next.status)merged.status=next.status
   if(next.key)merged.key=next.key
   if(next.workerId)merged.workerId=next.workerId
   if(next.dispatchId)merged.dispatchId=next.dispatchId
   return merged
  }
  const merged:Evidence={...base}
  if(next?.kind)merged.kind=next.kind
  if(next?.text)merged.text=next.text
  if(next?.tool)merged.tool=next.tool
  if(next?.path)merged.path=next.path
  if(next?.status)merged.status=next.status
  if(next?.key)merged.key=next.key
  if(next?.workerId)merged.workerId=next.workerId
  if(next?.dispatchId)merged.dispatchId=next.dispatchId
  if(next?.operation)merged.operation=next.operation
  return merged
 }
 private overseerNotification(call:any,session:string|undefined,root:string|undefined){
  if(!this.hooks.overseerEvent||this.replaying||!this.currentDispatch||this.opening)return
  if(this.overseerAuthored(call))return
  const typ=call?.sessionUpdate
  const id=workId(call?.toolCallId)?call.toolCallId:undefined
  const cacheKey=id?`${this.currentDispatch}\u0000${session??''}\u0000${id}`:undefined
  const previous=typ==='tool_call_update'&&cacheKey?this.overseerTools.get(cacheKey):undefined
  const exitCode=toolOutput(call).exitCode
  const status=overseerStatus(call?.status,exitCode)
  const fresh=this.overseerTool(status&&status!==call?.status?{...call,status}:call,session,root,'tool')
  if(!fresh&&!previous)return
  let merged=this.mergeOverseerEvidence(previous,fresh)
  if(!fresh&&previous&&typ==='tool_call_update'&&status)merged=this.mergeOverseerEvidence(previous,{kind:'tool',status})
  if(!merged||this.overseerEvidenceAuthored(merged))return
  if(typ==='tool_call_update'&&!fresh&&merged.status===previous?.status)return
  if(cacheKey){
   this.overseerTools.delete(cacheKey)
   this.overseerTools.set(cacheKey,{...merged})
   if(this.overseerTools.size>256)this.overseerTools.delete(this.overseerTools.keys().next().value!)
  }
  this.hooks.overseerEvent?.(this.worker.id,this.currentDispatch,merged)
 }
 private requester(params:any){
  const root=this.replaying?this.worker.acpSessionId:this.sessionId
  const tool=params?.toolCall,meta=tool?._meta??params?._meta
  const child=this.agyCaller(tool?.toolCallId??params?.toolCallId)
   ??(workId(params?.sessionId)&&params.sessionId!==root?params.sessionId:undefined)
   ??meta?.claudeCode?.parentToolUseId??meta?.parentToolCallId
  if(nonBlank(child))return requesterLabel(child,this.children.get(child))
 }
 private planApproval?:AbortController
 private pendingRequests=new Map<string|number,{controller:AbortController;sessionId?:string;toolCallId?:string}>()
 private abortRequests(){
  for(const {controller} of this.pendingRequests.values())controller.abort()
  this.pendingRequests.clear()
 }
 private async trackRequest<T>(m:any,run:(signal:AbortSignal,onAnswer:()=>void)=>Promise<T>,cancelled:T,plan=false):Promise<T>{
  const {id,params}=m
  this.pendingRequests.get(id)?.controller.abort()
  const controller=new AbortController()
  const sessionId=workId(params?.sessionId)?params.sessionId:this.sessionId
  const toolCallId=m.method==='session/request_permission'?params?.toolCall?.toolCallId??params?.toolCallId:undefined
  if(plan){
   this.planApproval?.abort()
   this.planApproval=controller
  }
  const {promise,resolve}=Promise.withResolvers<T>()
  const release=()=>{
   controller.signal.removeEventListener('abort',abort)
   if(this.planApproval===controller)this.planApproval=undefined
   if(this.pendingRequests.get(id)?.controller===controller)this.pendingRequests.delete(id)
  }
  const abort=()=>{release();resolve(cancelled)}
  this.pendingRequests.set(id,{controller,sessionId,toolCallId})
  controller.signal.addEventListener('abort',abort,{once:true})
  try{return await Promise.race([run(controller.signal,release),promise])}finally{release()}
 }
 private notification(m:any){
  if(m.method==='$/cancel_request'||m.method==='$/cancelRequest'){
   const id=m.params?.requestId??m.params?.id
   if(id!==undefined)this.pendingRequests.get(id)?.controller.abort()
   return
  }
  if(this.client?.closed)return
  const u=m.params?.update??m.params??{}
  const typ=u.sessionUpdate??u.type??u.update??u.kind
  const root=this.replaying?this.worker.acpSessionId:this.sessionId
  const session=workId(m.params?.sessionId)?m.params.sessionId:root
  const peer=this.peer
  if(session&&!root){
   this.newSessionUpdates?.push(m)
   return
  }
  const parent=session===root
  const sources=this.backgroundSources
  const changed=!(peer&&this.peerOnly)&&root&&session&&(parent||this.children.has(session))&&this.backgroundUpdate(root,session,typ,u)
  const configUpdate=typ==='config_option_update'||typ==='current_mode_update'
  if(!peer&&this.peerOnly&&(!this.opening||!configUpdate))return
  const assignmentTool=!peer&&(typ==='tool_call'||typ==='tool_call_update')
  if(assignmentTool)this.overseerNotification({...u,sessionUpdate:typ},session,root)
  const tool=!this.replaying&&assignmentTool?toolOutput(u):undefined
  if(tool&&workId(u.toolCallId)){
   if(workEnded(u.status))for(const pending of [...this.pendingRequests.values()]){
    if(pending.sessionId===session&&pending.toolCallId===u.toolCallId)pending.controller.abort()
   }
   if(parent&&this.profile.backgroundDialect==='agy'){
    if(workEnded(u.status)||tool.exitCode!==undefined){
     this.agyCommands.delete(u.toolCallId)
     this.agyBackground.delete(u.toolCallId)
    }else if(this.prompting&&u.status==='in_progress'&&(u.name==='run_command'||tool.title==='run_command')){
     this.agyCommands.add(u.toolCallId)
    }
   }
   const status=cancelled(u.status)?'cancelled':u.status==='done'?'completed':u.status
   this.recentTools.observe(session??'',{...u,sessionUpdate:typ,title:tool.title,status})
  }
  if(!this.peerOnly&&(changed||sources!==this.backgroundSources))this.hooks.jobsChanged?.(this.worker.id)
  if(peer){
   if(!parent||u._meta?.claudeCode?.parentToolUseId||u._meta?.parentToolCallId||this.agyCaller(u.toolCallId))return
   if(typ==='tool_call'||typ==='tool_call_update'||typ==='agent_thought_chunk')peer.output=''
   if(typ==='agent_message_chunk'){
    const text=typeof u.content==='string'?u.content:u.content?.text??u.text
    if(workId(u.messageId)&&u.messageId!==peer.messageId){
     peer.messageId=u.messageId
     peer.output=''
    }
    if(typeof text==='string'&&u.phase!=='commentary'&&u._meta?.codex?.phase!=='commentary')peer.output+=text
   }
   if(this.peerOnly||!configUpdate)return
  }
  if(tool&&workId(u.toolCallId)&&this.agyCaller(u.toolCallId))return
  if(!parent||(this.profile.backgroundDialect==='claude'&&u._meta?.claudeCode?.parentToolUseId))return
  if(typ==='config_option_update'){
   this.config=mergeSessionConfig(this.config,u)
   if(this.sessionId&&!this.opening){
    const client=this.client!
    this.publishConfig()
    this.optionUpdate=this.optionUpdate.then(async()=>{
     if(this.client===client&&!client.closed&&!this.optionError)await this.applyRequestedOptions()
    }).catch(async error=>{
     if(this.client!==client||client.closed)return
     this.optionError=error
     await client.stop()
    })
   }
   return
  }
  const sessionPatch=this.peerOnly?undefined:this.hooks.sessionReady?.bind(this.hooks,this.worker.id)
  if(typ==='current_mode_update'){
   const modeId=u.currentModeId??u.modeId
   if(typeof modeId==='string'){
    const options=this.config.configOptions?.map(option=>option.category==='mode'||option.id==='mode'?{...option,currentValue:modeId}:option)
    this.config=mergeSessionConfig(this.config,{modes:{currentModeId:modeId},configOptions:options})
    sessionPatch?.({currentMode:modeName(modeId)})
   }
   return
  }
  if(typ==='session_info_update'){
   const title=u.title??u.sessionInfo?.title
   if(typeof title==='string'&&title.trim())sessionPatch?.({sessionTitle:title.trim()})
   return
  }
  if(typ==='plan'||typ==='plan_update'||typ==='plan_removed'){
   this.planApproval?.abort()
   sessionPatch?.({plan:typ==='plan_removed'?[]:planSteps(u.entries??u.plan?.entries)})
   return
  }
  if(this.replaying)return
  if(typ==='agent_message_chunk'||typ==='agent_thought_chunk'){
   const text=typeof u.content==='string'?u.content:(u.content?.text??u.text??''); if(typ==='agent_message_chunk')this.output+=text; if(text)this.hooks.output(this.worker.id,u.dispatchId??this.currentDispatch,typ==='agent_message_chunk'?'message':'thought',text)
  }else if(tool){
   const {title,incremental,exitOnly,exitCode}=tool
   if(title)this.lastToolTitle=title
   const peerInput=peerToolInput(u,title)
   const label=peerInput?'message_worker':[u.rawInput?.toolSummary,u.toolSummary].find(nonBlank)?.trim()??title
   const path=u.rawInput?.file_path??u.rawInput?.path??u.path
   const cwd=u.rawInput?.cwd??u.rawInput?.Cwd??u.rawInput?.WorkingDirectory??u.rawInput?.working_dir??u._meta?.terminal_info?.cwd
   const diffs=toolDiffs(u.content)
   const command=commandInput(u.rawInput)
   const rawKind=typeof u.kind==='string'?u.kind.trim():''
   const kind=u.name==='mcp'||u.tool==='mcp'?'mcp':rawKind||undefined
   const genericKind=!rawKind||Object.hasOwn(genericToolKinds,rawKind.toLowerCase())
   if(workId(u.toolCallId)){
    if(rawKind==='execute'||command!=null&&!rawKind)this.executeTools.add(u.toolCallId)
    else if(!genericKind||typ==='tool_call')this.executeTools.delete(u.toolCallId)
   }
   const execute=rawKind==='execute'||genericKind&&this.executeTools.has(u.toolCallId)
   const source=command??(execute?u.target:path??u.target??u.locations?.[0]?.path??diffs[0]?.path)??peerInput?.to??peerInput?.reply_to
   const text=(Array.isArray(source)?source.join(' '):typeof source==='string'?source:'').trim()
   const commandMode=execute||command!=null
   const target=commandMode?text.slice(0,16_384):text.replace(/\s+/g,' ').slice(0,4096)
   const intent=intentInput(u,commandMode&&text?text:undefined)
   const guardian=isGuardianUpdate(u,label)
    ||workId(u.toolCallId)&&this.guardianTools.has(u.toolCallId)
   if(guardian&&workId(u.toolCallId))this.guardianTools.add(u.toolCallId)
   const captured=guardian?guardianReview(u.rawInput,u.rawOutput):undefined
   const review=captured?.review
   const commandTruncated=captured?.truncated?true:commandMode&&text?text.length>16_384:undefined
   const output=boundedOutput(tool.text)
   const state=cancelled(u.status)?'cancelled':u.status==='failed'||u.status==='error'||(exitCode!==undefined&&exitCode!==0)?'err'
    :u.status==='completed'||u.status==='done'||exitCode===0?'ok':u.status||typ==='tool_call'?'run':undefined
   const locations=Array.isArray(u.locations)?u.locations.slice(0,100).filter((l:any)=>typeof l?.path==='string')
    .map(({path,line,endLine}:any)=>({path:path.slice(0,1024),line:Number.isInteger(line)?line:undefined,endLine:Number.isInteger(endLine)?endLine:undefined})):undefined
   const start=u.rawInput?.startLine??u.rawInput?.start_line??u.rawInput?.offset
   const files=[...(locations?.map((l:any)=>l.path)??[]),...(Array.isArray(u.files)?u.files:[]),...(path?[path]:[]),...diffs.map(diff=>diff.path)].filter(value=>typeof value==='string'&&value)
   this.trackTool(u.toolCallId,label,state,typ==='tool_call')
   this.hooks.tool(this.worker.id,{dispatchId:this.currentDispatch,toolCallId:u.toolCallId,
    label:label??(typ==='tool_call_update'?'':'tool'),state,t0:u.t0??now(),
    t1:u.t1??(state&&state!=='run'?now():undefined),target:target||undefined,
    files:files.length?[...new Set(files)]:undefined,...output,outputMode:incremental?'delta':'snapshot',
    locations,startLine:Number.isInteger(start)?start:undefined,rawOutput:exitOnly||incremental?undefined:structured(u.rawOutput),content:incremental?undefined:structured(u.content),
    kind,intent,commandTruncated,review,
    diffs:diffs.length?diffs:undefined,cwd:typeof cwd==='string'?cwd:undefined,exitCode})
  }else if(typ==='compaction_update'||typ==='compaction_summary_chunk'){
   const chunk=typ==='compaction_summary_chunk',id=u.compactionId??u.compaction_id??u.id
   const detail=boundedOutput(outputText(u.summary??u.content??u.text??u.status)).output
   this.hooks.output(this.worker.id,this.currentDispatch,'system',`Context compaction${detail?`: ${detail}`:'.'}`,
    {chunk,id:typeof id==='string'?id:undefined,status:typeof u.status==='string'?u.status:undefined})
  }else if(typ==='usage_update')this.hooks.usage(this.worker.id,providerUsage(u),this.currentDispatch)
 }
 currentDispatch=''
 private ask(question:string,options?:string[],fields?:QuestionRecord['fields'],signal?:AbortSignal,onAnswer?:()=>void){
  return this.hooks.askCoordinator?.(this.worker.id,this.currentDispatch,question,options,'permission',signal,undefined,fields,onAnswer)??Promise.resolve('cancel')
 }
 private async elicit(params:any,signal?:AbortSignal,onAnswer?:()=>void){
  const fields=Object.entries<any>(params.requestedSchema?.properties??{})
  const message=String(params.message??'Provide input for this worker.')
  const [only]=fields
  const choices=fields.length===1?(only?.[1].enum??only?.[1].oneOf?.map((choice:any)=>choice.const)):undefined
  const instructions=fields.length===1?` (${only?.[1].title??only?.[0]})`:fields.length?` Reply with a JSON object containing ${fields.map(([key])=>key).join(', ')}.`:''
  const answer=(await this.ask(`${this.requester(params)??this.worker.agent} requests input: ${message}${instructions} Reply with decline or cancel to dismiss.`,choices?.map(String),questionFields(params.requestedSchema),signal,onAnswer)).trim()
  if(signal?.aborted||cancelAnswer(answer))return {action:'cancel'}
  if(/^decline$/i.test(answer))return {action:'decline'}
  let input:unknown
  try{input=JSON.parse(answer)}catch{input=answer}
  if(!fields.length)return {action:'accept'}
  const values=input&&typeof input==='object'&&!Array.isArray(input)?input as Record<string,unknown>
   :fields.length===1?{[only![0]]:only![1].type==='string'&&typeof input!=='string'?answer:input}:{}
  const content:Record<string,unknown>=Object.create(null)
  for(const [key,field] of fields){
   const value=Object.hasOwn(values,key)?values[key]:field.default
   if(value===undefined&&!(params.requestedSchema?.required??[]).includes(key))continue
   if(!elicitationValue(value,field))return {action:'cancel'}
   content[key]=value
  }
  return {action:'accept',content}
 }
 private async interaction(m:any,title?:string,signal?:AbortSignal,onAnswer?:()=>void){
  const tool=m.params?.toolCall
  const input=tool?.rawInput??{}
  const question=input.question??input.Question??input.questions??input.message??m.params?.question??m.params?.message??title??'Input requested by the worker.'
  const options=permissionOptions(m)
  const answer=(await this.ask(`${this.requester(m.params)??this.worker.agent} requests input: ${outputText(question)}`,options.map(option=>option.name??option.id),undefined,signal,onAnswer)).trim()
  if(signal?.aborted||cancelAnswer(answer)||/^decline$/i.test(answer))return permissionResult()
  const option=options.find(option=>option.id===answer||option.name===answer)
  if(option&&!/^reject/i.test(option.kind??option.id))return permissionResult(option.id)
  return permissionResult()
 }
 private async request(client:AcpClient,m:any){
  if(this.peer||this.peerOnly){
   if(m.method==='session/request_permission')return client.respond(m.id,permissionResult())
   if(m.method==='elicitation/create')return client.respond(m.id,{action:'cancel'})
   return client.respondError(m.id,-32601,'Method not available during a sibling reply')
  }
  if(m.method==='elicitation/create'){
   if(m.params?.mode&&m.params.mode!=='form')client.respondError(m.id,-32602,'Only form elicitation is supported')
   else await client.respond(m.id,await this.trackRequest(m,(signal,onAnswer)=>this.elicit(m.params??{},signal,onAnswer),{action:'cancel'}))
  }else if(m.method==='session/request_permission'){
   const toolCall=m.params?.toolCall
   const toolCallId=toolCall?.toolCallId??m.params?.toolCallId
   const session=m.params?.sessionId
   const requester=this.requester(m.params)
   const cached=workId(toolCallId)?this.recentTools.get(session||this.sessionId||'',toolCallId):undefined
   const correlatedTitle=toolCall?.title||cached?.title
   const remote=isRemoteOrchestrationMcpCall(correlatedTitle??'',m.params,cached)
   const title=correlatedTitle??(requester?undefined:this.lastToolTitle)
   const strict=this.strictOptions
   if(strict&&this.opening){await client.respond(m.id,permissionResult());return}
   if(this.hooks.overseerEvent){
    const sessionId=typeof session==='string'?session:this.sessionId
    const cacheKey=this.currentDispatch&&workId(toolCallId)?`${this.currentDispatch}\u0000${sessionId??''}\u0000${toolCallId}`:undefined
    const previous=cacheKey?this.overseerTools.get(cacheKey):undefined
    const call={...cached,...toolCall,title:title??toolCall?.title,rawInput:toolCall?.rawInput??cached?.rawInput}
    const fresh=this.overseerTool(call,sessionId,this.sessionId,'permission')
    const event=previous?this.mergeOverseerEvidence(previous,fresh??{kind:'permission',status:'permission'}):fresh
    if(event)this.hooks.overseerEvent(this.worker.id,this.currentDispatch,event)
   }
   const input=toolCall?.rawInput
   const localId=this.agyCaller(toolCallId)?toolCallId.slice(toolCallId.indexOf(':')+1):toolCallId
   const interaction=typeof localId==='string'&&localId.startsWith('interaction_')
    ||strict&&(typeof (input?.question??input?.Question??m.params?.question)==='string'||Array.isArray(input?.questions)
     ||/^(?:ask[ _]?user(?:[ _]?question)?|question|request[ _]?(?:user[ _]?)?input)$/i.test(toolCall?.toolName??toolCall?.name??correlatedTitle??''))
   const fullAccess=normalizePermissionMode(this.worker.mode)==='full-access'
   let result
   const plan=planPermission(m)
   const askPermission=()=>this.trackRequest(m,(signal,onAnswer)=>{
    const request=!plan&&!toolCall?.title&&title?{...m,params:{...m.params,toolCall:{...toolCall,title}}}:m
    return this.hooks.permission(this.worker,{id:this.currentDispatch}as DispatchRecord,request,signal,requester,onAnswer)
   },permissionResult(),!!plan)
   if(plan){
    if(requester||this.opening||this.cancelled||!this.prompting)return client.respond(m.id,permissionResult())
    result=await askPermission()
   }else if(!remote&&this.autoApproveMcp&&isOrchestrationMcpCall(correlatedTitle??'',m.params,this.profile,cached)){
    result=permissionResult(selectLeastPrivilegedAllow(m.params))
   }else if(interaction)result=await this.trackRequest(m,(signal,onAnswer)=>this.interaction(m,title,signal,onAnswer),permissionResult())
   else if(fullAccess&&!strict&&!remote)result=permissionResult(selectLeastPrivilegedAllow(m.params))
   else{
    const options=!remote&&strict&&fullAccess&&/^(?:read|edit|delete|move|search|execute|fetch)$/.test(toolCall?.kind??'')?permissionOptions(m):undefined
    const allowOnce=options?.some(option=>/^reject_(?:once|always)$/.test(option.kind??option.id))
     ?options.find(option=>(option.kind??option.id)==='allow_once'):undefined
    result=allowOnce?permissionResult(allowOnce.id):await askPermission()
   }
   await client.respond(m.id,result)
  }else client.respondError(m.id,-32601,'Method not found')
 }
 async cancel(){
  if(this.peer)return this.peer.cancel()
  this.cancelled=true
  this.clearTools()
  this.abortRequests()
  if(this.sessionId)this.client?.send({jsonrpc:'2.0',method:'session/cancel',params:{sessionId:this.sessionId}})
 }
 async stop(){
  const client=this.client
  await this.cancel()
  await client?.stop()
  if(this.client===client){this.client=undefined;this.resetConnection()}
 }
}

