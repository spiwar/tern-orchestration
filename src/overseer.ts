import {isAbsolute} from 'node:path'
import type {Broker} from './broker'
import type {CoordinatorBinding} from './types'
import {rid} from './types'
import type {Action,Config,Decision,Evidence,Finding,Mode,Snapshot,Usage} from './overseer-types'
import {OverseerStore,type Policy} from './overseer-store'
import {sanitizeEvidence} from './overseer-evidence'
import {review,validateConfig} from './overseer-review'
import {reviewContext,transcriptReader} from './overseer-context'
import {cancelOverseerDeliveries,cancelOverseerWakes,deliver} from './overseer-delivery'
import {OverseerAcpSession} from './overseer-acp'
import {OverseerChat} from './overseer-chat'
import {corrections,preTool,sameTarget,type Target} from './overseer-progress'

const BATCH_MS=5000
const CHECKPOINT_MS=120_000

const zeroUsage=():Usage=>({calls:0,tokens:0,cost:null,latencyMs:0})
const unknownUsage:Usage={calls:1,tokens:0,cost:null,latencyMs:0,tokensUnknown:true,costUnknown:true}

const WORKSPACE_ERROR='Overseer workspace is missing or changed. Configure the reviewer for the current project.'
function projectKey(path:string){
 if(process.platform==='win32')path=path.replace(/\\/g,'/').replace(/^[A-Z]:/,drive=>drive.toLowerCase())
 return path.replace(/\/+$/,'')
}
function sameProject(project:string,cwd?:string){
 return !!cwd&&isAbsolute(cwd)&&(project===cwd||isAbsolute(project)&&projectKey(project)===projectKey(cwd))
}
function matchesWorkspace(policy:Policy,binding:CoordinatorBinding){
 return !policy.config.workspace||sameProject(policy.project,binding.cwd)
}
function sameConversation(a:Config,b:Config){
 const agent=a.agent?.toLowerCase()
 if(a.backend!==b.backend||agent!==b.agent?.toLowerCase()||a.workspace!==b.workspace||a.scope!==b.scope||a.workerId!==b.workerId)return false
 if(agent!=='omp'||a.model===b.model)return true
 const slash=a.model.indexOf('/')
 return slash>0&&b.model.startsWith(a.model.slice(0,slash+1))
}
function supported(config:Config){
 try{validateConfig(config);return true}
 catch{return false}
}
function siblingRelay(event:Evidence){return event.kind==='tool'&&event.tool==='sibling_message'}
function addUsage(a:Usage,b:Usage):Usage{
 const costUnknown=!!a.costUnknown||!!b.costUnknown||(a.calls>0&&a.cost==null)||(b.calls>0&&b.cost==null)
 const tokensUnknown=!!a.tokensUnknown||!!b.tokensUnknown
 let cost:number|null
 if(a.calls===0)cost=b.cost
 else if(b.calls===0)cost=a.cost
 else if(a.cost==null&&b.cost==null)cost=null
 else cost=(a.cost??0)+(b.cost??0)
 const usage:Usage={calls:a.calls+b.calls,tokens:a.tokens+b.tokens,cost,latencyMs:a.latencyMs+b.latencyMs}
 if(costUnknown)usage.costUnknown=true
 if(tokensUnknown)usage.tokensUnknown=true
 return usage
}
export class Overseer{
 private storeHandle?:OverseerStore
 private closed=false
 private timers=new Map<string,ReturnType<typeof setTimeout>>()
 private checkpoints=new Map<string,ReturnType<typeof setTimeout>>()
 private running=new Map<string,Promise<void>>()
 private inflight=new Map<string,AbortController>()
 private reviewers=new Map<string,OverseerAcpSession>()
 private charges=new Map<string,{pending:number;settled:Usage}>()
 readonly chat:OverseerChat

 constructor(private b:Broker){this.chat=new OverseerChat(b)}

 private reviewSession(id:string):OverseerAcpSession{
  let session=this.reviewers.get(id)
  if(!session)this.reviewers.set(id,session=new OverseerAcpSession())
  return session
 }

 private resetSession(id:string){
  this.reviewers.get(id)?.close()
  this.reviewers.delete(id)
 }

 private get store(){return this.storeHandle??=new OverseerStore(this.b.store.db)}

 private liveBinding(binding:CoordinatorBinding,writable:boolean):CoordinatorBinding|undefined{
  if(!binding||typeof binding.id!=='string'||!binding.id)return
  if(!writable){
   const local=this.b.coordinators.current(binding.pane)
   if(local&&local.id===binding.id&&local.connection===binding.connection&&local.generation===binding.generation&&
    local.pane===binding.pane&&local.windowKey===binding.windowKey)return local
  }
  const current=this.b.coordinators.byId(binding.id)
  if(!current||!current.connection)return
  if(current.connection!==binding.connection||current.generation!==binding.generation||
   current.pane!==binding.pane||current.windowKey!==binding.windowKey)return
  if(writable&&current.readOnly)return
  return current
 }

 private syncPolicy(binding:CoordinatorBinding,policy:Policy):Policy|undefined{
  if(policy.generation===binding.generation)return policy
  if(policy.generation<binding.generation){
   const next:Policy={...policy,generation:binding.generation,epoch:crypto.randomUUID()}
   this.clearRuntime(binding.id)
   this.invalidateDecisions(binding.id)
   this.store.save(next)
   return next
  }
  return undefined
 }

 private invalidateDecisions(id:string,actions:readonly string[]=['pending','blocked','queued','interrupting','sending']){
  this.store.invalidate(id,actions)
  this.cancelPendingWakes(id)
  this.cancelPendingDeliveries(id)
 }

 private inScope(config:Config,event:Target):boolean{
  if(config.scope==='fleet')return true
  if(config.scope==='session')return !event.workerId
  return !!config.workerId&&event.workerId===config.workerId
 }

 private validTarget(id:string,target:Target){
  if(!target.workerId)return !target.dispatchId
  const worker=this.b.store.worker(target.workerId)
  return !!worker&&!worker.dismissed&&worker.coordinatorId===id&&!!target.dispatchId&&this.b.store.latestDispatchFor(worker.id)?.id===target.dispatchId
 }

 private contextFilter(id:string,config:Config){
  const targets=new Map<string,boolean>()
  return (event:Evidence)=>{
   if(!event.workerId)return !event.dispatchId&&(config.scope!=='worker'||event.kind==='intent'||event.kind==='assignment'||event.kind==='compaction')
   if(!this.inScope(config,event)||!event.dispatchId)return false
   const key=event.workerId+':'+event.dispatchId
   if(!targets.has(key))targets.set(key,this.validTarget(id,event))
   return targets.get(key)!
  }
 }

 chatContext(id:string):{binding:CoordinatorBinding;policy:Policy;events:Evidence[]}{
  if(this.closed)throw new Error('overseer closed')
  const binding=this.b.coordinators.byId(id)
  if(!binding?.connection||binding.readOnly)throw new Error('overseer chat requires an attached controller')
  const stored=this.store.get(id)
  if(!stored)throw new Error('overseer is not configured')
  validateConfig(stored.config)
  if(!matchesWorkspace(stored,binding))throw new Error(WORKSPACE_ERROR)
  const policy=this.syncPolicy(binding,stored)
  if(!policy)throw new Error('stale overseer generation')
  if(policy.config.scope==='worker'){
   const worker=this.b.store.worker(policy.config.workerId!)
   if(!worker||worker.dismissed||worker.coordinatorId!==id)throw new Error('worker does not belong to this coordinator')
  }
  return {binding,policy,events:this.store.context(id).filter(this.contextFilter(id,policy.config))}
 }

 private normalizeFinding(finding:Finding):Finding|undefined{
  if(!finding||typeof finding!=='object')return
  const rule=typeof finding.rule==='string'?finding.rule.trim():''
  if(!rule)return
  const message=typeof finding.message==='string'?finding.message.trim():''
  if(!message)return
  const evidence=typeof finding.evidence==='string'?finding.evidence.trim():''
  const normalized:Finding={rule,message,evidence}
  if(typeof finding.workerId==='string'&&finding.workerId)normalized.workerId=finding.workerId
  if(typeof finding.dispatchId==='string'&&finding.dispatchId)normalized.dispatchId=finding.dispatchId
  return normalized
 }

 private budgetReason(policy:Policy):string|undefined{
  const {maxCalls}=policy.config
  if(policy.config.backend==='acp'&&maxCalls!=null&&policy.usage.calls>=maxCalls)return 'overseer call budget exhausted'
 }

 reserveCall(policy:Policy,source:'review'|'chat'='review'){
  const id=policy.coordinatorId
  if(this.closed)throw new Error('overseer closed')
  const current=this.store.get(id)
  const binding=this.b.coordinators.byId(id)
  if(!current||(current.paused&&source!=='chat')||current.epoch!==policy.epoch||!binding?.connection||binding.readOnly||binding.generation!==policy.generation)throw new Error('stale overseer call')
  if(!matchesWorkspace(current,binding))throw new Error(WORKSPACE_ERROR)
  const budget=this.budgetReason(current)
  if(budget){
   this.setError(current,budget)
   this.emit(binding.pane)
   throw new Error(budget)
  }
  const charges=this.charges.get(id)??{pending:0,settled:current.usage}
  charges.pending++
  this.charges.set(id,charges)
  this.store.save({...current,usage:addUsage(current.usage,unknownUsage)})
  return (actual:Usage=unknownUsage)=>{
   if(this.charges.get(id)!==charges)return
   charges.settled=addUsage(charges.settled,actual)
   charges.pending--
   if(!charges.pending)this.charges.delete(id)
   const latest=this.store.get(id)
   if(!latest||latest.epoch!==policy.epoch)return
   const usage=charges.pending?addUsage(charges.settled,{...unknownUsage,calls:charges.pending}):charges.settled
   const next={...latest,usage}
   this.store.save(next)
   const exhausted=this.budgetReason(next)
   if(actual!==unknownUsage&&exhausted)this.setError(next,exhausted)
   this.emit(binding.pane)
  }
 }

 private setError(policy:Policy,error?:string){
  if(policy.error===error)return
  this.store.save({...policy,error})
  if(error&&policy.config.mode!=='observe')this.b.overseerAlert(policy.coordinatorId,'Overseer review unavailable',error)
 }

 private emit(pane?:string){
  if(!this.closed&&pane)this.b.emitTray(pane)
 }

 private addDecision(binding:CoordinatorBinding,policy:Policy,finding:Finding,opts:{workerId?:string;dispatchId?:string;action:string;usage?:Usage}):Decision{
  const decision:Decision={
   id:rid('overseer'),coordinatorId:binding.id,rule:finding.rule,message:finding.message,evidence:finding.evidence,
   revision:policy.revision,generation:policy.generation,at:Date.now(),model:policy.config.model,
   action:opts.action,usage:opts.usage??zeroUsage(),
  }
  if(opts.workerId)decision.workerId=opts.workerId
  if(opts.dispatchId)decision.dispatchId=opts.dispatchId
  this.store.add(decision)
  if(policy.config.mode!=='observe'){
   if(opts.action==='escalated')this.b.overseerAlert(binding.id,'Overseer needs your attention',decision.message)
   else if(opts.action==='pending'&&policy.config.mode==='advise')this.b.overseerAlert(binding.id,'Overseer finding',decision.message)
  }
  return decision
 }

 private priorFor(id:string,generation:number,rule:string,target:Target):Decision|undefined{
  const rows=this.b.store.db.query<{id:string},[string,number,string]>(
   'SELECT id FROM overseer_decisions WHERE coordinatorId=?1 AND generation=?2 AND archived=0 AND rule=?3 ORDER BY rowid DESC'
  ).all(id,generation,rule)
  for(const row of rows){
   const decision=this.store.decision(row.id)
   if(decision&&sameTarget(decision,target))return decision
  }
  return undefined
 }

 private abortReview(id:string){
  const controller=this.inflight.get(id)
  if(!controller)return
  this.inflight.delete(id)
  controller.abort()
 }

 event(binding:CoordinatorBinding,raw:Evidence):{block:boolean;reason?:string;enabled?:boolean;mode?:Mode}{
  try{
   if(this.closed)return {block:false,enabled:false}
   const current=this.liveBinding(binding,true)
   if(!current)return {block:false,enabled:false}
   const event=sanitizeEvidence(raw)
   if(!event)return {block:false,enabled:false}
   if((event.kind==='tool'||event.kind==='permission')&&event.tool==='message_worker')return {block:false,enabled:false}
   const initial=this.store.get(current.id)
   if(!initial||!supported(initial.config)||!matchesWorkspace(initial,current))return {block:false,enabled:false}
   if(initial.paused)return {block:false,enabled:false,mode:initial.config.mode}
   const policy=this.syncPolicy(current,initial)
   if(!policy)return {block:false,enabled:false}
   const mode=policy.config.mode
   if(event.dispatchId&&!event.workerId)event.workerId=this.b.store.dispatch(event.dispatchId)?.workerId
   if(!this.inScope(policy.config,event)||!this.validTarget(current.id,event))return {block:false,enabled:true,mode}
   const revision=this.store.append(current.id,event)
   const duplicate=revision===0||revision<=policy.revision
   if(duplicate||siblingRelay(event))return {block:false,enabled:true,mode}
   const active={...policy,revision}
   this.store.save(active)
   if(!event.workerId&&(event.kind==='intent'||event.kind==='assignment')){
    for(const target of this.store.decisionIds(current.id,['queued','sending'])){
     const decision=this.store.decision(target)
     if(!decision||decision.workerId)continue
     this.store.mark(target,decision.action,'discarded')
     this.cancelPendingWakes(current.id,[target])
    }
   }
   this.afterEvent(current,active,event)
   return {block:false,enabled:true,mode}
  }catch(error){
   console.warn('Overseer event failed',error)
   return {block:false}
  }
 }

 private scheduleReview(id:string,delay:number){
  if(this.closed)return
  const existing=this.timers.get(id)
  if(existing!==undefined&&delay>0)return
  clearTimeout(existing)
  const timer=setTimeout(()=>{
   this.timers.delete(id)
   if(this.closed)return
   const binding=this.b.coordinators.byId(id)
   if(!binding?.connection||binding.readOnly)return
   const policy=this.store.get(id)
   if(!policy||policy.paused)return
   void this.performReview(binding,false)
  },delay)
  this.timers.set(id,timer)
 }

 private scheduleCheckpoint(id:string){
  if(this.closed||this.checkpoints.has(id))return
  const timer=setTimeout(()=>{
   this.checkpoints.delete(id)
   if(this.closed)return
   const binding=this.b.coordinators.byId(id)
   if(!binding?.connection||binding.readOnly)return
   const policy=this.store.get(id)
   if(!policy||policy.paused||policy.generation!==binding.generation||!supported(policy.config)||!matchesWorkspace(policy,binding))return
   const cursor=this.store.checkpoint(id)
   const scoped=this.contextFilter(id,policy.config)
   const fresh=this.store.eventsAfter(id,cursor).some(entry=>entry.revision<=policy.revision&&!siblingRelay(entry.event)&&scoped(entry.event))
   if(fresh)void this.performReview(binding,false)
  },CHECKPOINT_MS)
  this.checkpoints.set(id,timer)
 }

 private afterEvent(binding:CoordinatorBinding,policy:Policy,event:Evidence){
  const cadence=policy.config.cadence
  if(cadence==='manual')return
  if(event.kind==='permission'||event.kind==='assignment'||event.kind==='compaction')return
  if(event.kind==='tool'&&preTool(event.status))return
  if(event.kind==='completion'||event.kind==='interrupted'){
   this.scheduleReview(binding.id,BATCH_MS)
   return
  }
  if(cadence==='continuous'){
   this.scheduleReview(binding.id,BATCH_MS)
   return
  }
  if(cadence==='checkpoints'&&event.kind==='tool')this.scheduleCheckpoint(binding.id)
 }

 private async performReview(binding:CoordinatorBinding,manual:boolean):Promise<void>{
  const id=binding.id
  for(;;){
   const active=this.running.get(id)
   if(!active)break
   const epoch=this.store.get(id)?.epoch
   await active.catch(error=>console.warn('Overseer review failed',error))
   if(this.closed)return
   const policy=this.store.get(id)
   const current=this.b.coordinators.byId(id)
   if(!policy||policy.epoch!==epoch||policy.paused||!current?.connection||current.readOnly||current.generation!==policy.generation)return
   if(!manual){
    const cursor=this.store.checkpoint(id)
    const scoped=this.contextFilter(id,policy.config)
    const fresh=this.store.eventsAfter(id,cursor).some(entry=>entry.revision<=policy.revision&&!siblingRelay(entry.event)&&scoped(entry.event))
    if(!fresh)return
   }
  }
  if(this.closed)return
  let task:Promise<void>=Promise.resolve()
  task=this.reviewOnce(binding,manual).catch(error=>{
   if(manual&&error instanceof Error&&error.name==='OverseerBudgetError')throw error
   console.warn('Overseer review failed',error)
  }).finally(()=>{
   if(this.running.get(id)===task)this.running.delete(id)
  })
  this.running.set(id,task)
  await task
 }

 private processFindings(binding:CoordinatorBinding,policy:Policy,fallback:Target,findings:Finding[],usage:Usage,resolved?:string[]){
  const {config}=policy
  const id=binding.id
  const seen=new Set<string>()
  for(const raw of findings){
   const finding=this.normalizeFinding(raw)
   if(!finding)continue
   const target:Target={workerId:finding.workerId??fallback.workerId,dispatchId:finding.dispatchId??fallback.dispatchId}
   if(!this.inScope(config,target)||!this.validTarget(id,target))continue
   const key=`${finding.rule}\n${target.workerId??''}\n${target.dispatchId??''}`
   if(seen.has(key))continue
   seen.add(key)
   const prior=this.priorFor(id,policy.generation,finding.rule,target)
   if(prior){
    if(prior.action==='pending'||prior.action==='sending'||prior.action==='escalated'||prior.action==='dismissed')continue
    if(config.mode==='steer'&&prior.action==='queued')continue
    if(config.mode==='steer'&&(prior.action==='injected'||prior.action==='interrupted')){
     this.addDecision(binding,policy,{...finding,message:`Still unresolved after correction: ${finding.message}`},{...target,action:'escalated'})
     continue
    }
   }
   if(config.mode==='observe'){
    this.addDecision(binding,policy,finding,{...target,action:'observed',usage})
    continue
   }
   if(config.mode==='advise'){
    this.addDecision(binding,policy,finding,{...target,action:'pending',usage})
    continue
   }
   if(target.workerId&&this.b.store.activeDispatchFor(target.workerId)?.id!==target.dispatchId){
    this.addDecision(binding,policy,finding,{...target,action:'escalated',usage})
    continue
   }
   const decision=this.addDecision(binding,policy,finding,{...target,action:'sending',usage})
   void this.deliverDecision(binding,decision,`${finding.rule}: ${finding.message}`,false,policy.epoch)
  }
  for(const decisionId of resolved??[]){
   const decision=this.store.decision(decisionId)
   if(!decision||decision.coordinatorId!==id||decision.generation!==policy.generation||decision.action!=='injected')continue
   if(!this.inScope(config,decision))continue
   this.store.mark(decision.id,'injected','recovered')
  }
 }

 private async reviewOnce(binding:CoordinatorBinding,manual=false):Promise<void>{
  if(this.closed)return
  const current=this.liveBinding(binding,true)
  if(!current)return
  const id=current.id
  const stored=this.store.get(id)
  if(!stored||stored.paused||!supported(stored.config)||!matchesWorkspace(stored,current))return
  const policy=this.syncPolicy(current,stored)
  if(!policy)return
  const {config,epoch,revision}=policy
  const workerId=config.workerId
  const dispatchId=workerId?this.b.store.latestDispatchFor(workerId)?.id:undefined
  const target:Target={workerId,dispatchId}
  if(!this.validTarget(id,target))return
  const cursor=this.store.checkpoint(id)
  if(!manual&&cursor>=revision)return
  clearTimeout(this.checkpoints.get(id))
  this.checkpoints.delete(id)
  if(manual){
   clearTimeout(this.timers.get(id))
   this.timers.delete(id)
  }
  const budget=this.budgetReason(policy)
  if(budget){
   this.setError(policy,budget)
   this.emit(current.pane)
   if(manual){
    const error=new Error(budget)
    error.name='OverseerBudgetError'
    throw error
   }
   return
  }
  const scoped=this.contextFilter(id,config)
  const inContext=(event:Evidence)=>!siblingRelay(event)&&scoped(event)
  const changed=this.store.eventsAfter(id,cursor).filter(entry=>entry.revision<=revision&&inContext(entry.event))
  const context=reviewContext(this.b,current,config,this.store.context(id,revision).filter(inContext))
  const delta=reviewContext(this.b,current,config,changed.map(entry=>entry.event),true)
  const prior=corrections(this.b,this.store,policy).filter(decision=>this.inScope(config,decision))
  const controller=new AbortController()
  this.inflight.set(id,controller)
  const settlements:Array<(usage?:Usage)=>void>=[]
  const onDispatch=()=>{
   if(controller.signal.aborted||!this.liveBinding(binding,true)||!this.validTarget(id,target))throw new Error('stale overseer review')
   settlements.push(this.reserveCall(policy))
  }
  let result:Awaited<ReturnType<typeof review>>|undefined
  let failure:unknown
  try{
   result=await review(config,context,controller.signal,{
    settingsPath:this.b.opts.settingsPath,
    agentOverrides:this.b.opts.agentOverrides,
    workspaceCwd:config.workspace?current.cwd:undefined,
    session:this.reviewSession(id),
    delta,
    corrections:prior,
    read:transcriptReader(this.b,current,config),
    onDispatch,
   })
  }catch(error){
   failure=error
   this.resetSession(id)
  }finally{
   if(this.inflight.get(id)===controller)this.inflight.delete(id)
   if(result){
    const [first,...rest]=settlements
    if(first){
     first(rest.length?{...result.usage,calls:Math.max(1,result.usage.calls-rest.length)}:result.usage)
     for(const settle of rest)settle({calls:1,tokens:0,cost:result.usage.cost===null?null:0,latencyMs:0})
    }
   }else for(const settle of settlements)settle()
  }
  if(this.closed)return
  const latest=this.store.get(id)
  if(!latest||latest.epoch!==epoch||latest.paused||controller.signal.aborted)return
  const live=this.liveBinding(binding,true)
  if(!live||!matchesWorkspace(latest,live)){
   this.resetSession(id)
   return
  }
  if(result){
   if(config.scope==='worker'){
    const worker=this.b.store.worker(config.workerId!)
    if(!worker||worker.dismissed||worker.coordinatorId!==id){
     this.resetSession(id)
     this.emit(live.pane)
     return
    }
   }
   this.setError(latest,this.budgetReason(latest))
   this.processFindings(live,latest,target,result.findings,result.usage,result.resolved)
   this.store.advanceCheckpoint(id,revision)
  }else{
   this.setError(latest,(failure instanceof Error?failure.message:String(failure)).slice(0,300))
  }
  this.emit(live.pane)
 }

 private decisionCurrent(decision:Decision,interrupt:boolean):boolean{
  const stored=this.store.decision(decision.id)??decision
  if(stored.action==='dismissed'||stored.action==='discarded')return false
  const binding=this.b.coordinators.byId(decision.coordinatorId)
  if(!binding?.connection||binding.readOnly||binding.generation!==decision.generation)return false
  if(decision.workerId){
   const worker=this.b.store.worker(decision.workerId)
   if(!worker||worker.dismissed||worker.coordinatorId!==decision.coordinatorId)return false
   if(!decision.dispatchId)return false
   const dispatch=this.b.store.dispatch(decision.dispatchId)
   if(!dispatch||dispatch.workerId!==decision.workerId)return false
   if(this.b.store.latestDispatchFor(decision.workerId)?.id!==decision.dispatchId)return false
   if(this.b.store.activeDispatchFor(decision.workerId)?.id!==decision.dispatchId)return false
   return true
  }
  if(decision.dispatchId){
   const dispatch=this.b.store.dispatch(decision.dispatchId)
   if(!dispatch)return false
   const worker=this.b.store.worker(dispatch.workerId)
   if(!worker||worker.dismissed||worker.coordinatorId!==decision.coordinatorId)return false
   if(this.b.store.latestDispatchFor(worker.id)?.id!==decision.dispatchId)return false
   if(this.b.store.activeDispatchFor(worker.id)?.id!==decision.dispatchId)return false
  }
  return true
 }

 private async deliverDecision(binding:CoordinatorBinding,decision:Decision,text:string,interrupt:boolean,epoch:string):Promise<string>{
  const outcome=await this.deliverChecked(binding,decision,text,interrupt,epoch)
  this.emit(binding.pane)
  return outcome
 }

 private async deliverChecked(binding:CoordinatorBinding,decision:Decision,text:string,interrupt:boolean,epoch:string):Promise<string>{
  const policy=this.store.get(decision.coordinatorId)
  if(this.closed||!policy||policy.paused||policy.epoch!==epoch||policy.generation!==decision.generation){
   if(!this.closed){
    this.store.mark(decision.id,decision.action,'discarded')
    this.cancelPendingWakes(decision.coordinatorId,[decision.id])
    this.cancelPendingDeliveries(decision.coordinatorId,[decision.id])
   }
   return 'discarded'
  }
  if(!this.decisionCurrent(decision,interrupt)){
   if(!this.closed){
    this.store.mark(decision.id,decision.action,'unavailable')
    this.cancelPendingWakes(decision.coordinatorId,[decision.id])
    this.cancelPendingDeliveries(decision.coordinatorId,[decision.id])
   }
   return 'unavailable'
  }
  let outcome='unavailable'
  try{outcome=await deliver(this.b,binding,decision,text,interrupt,epoch)}catch(error){console.warn('Overseer delivery failed',error)}
  if(!this.closed){
   const current=this.store.decision(decision.id)
   if(current&&current.action===decision.action){
    if(outcome==='injected')this.b.store.db.query('UPDATE overseer_decisions SET revision=(SELECT revision FROM overseer_policies WHERE coordinatorId=?) WHERE id=?').run(binding.id,decision.id)
    this.store.mark(decision.id,decision.action,outcome)
   }
   if(outcome==='unavailable'){
    this.cancelPendingWakes(decision.coordinatorId,[decision.id])
    this.cancelPendingDeliveries(decision.coordinatorId,[decision.id])
   }
  }
  return outcome
 }

 status(binding:CoordinatorBinding):{enabled:boolean;mode?:Mode}{
  if(this.closed)return {enabled:false}
  const current=this.liveBinding(binding,false)
  if(!current)return {enabled:false}
  let policy=this.store.get(current.id)
  if(!policy||!supported(policy.config)||!matchesWorkspace(policy,current))return {enabled:false}
  if(!current.readOnly&&policy.generation!==current.generation){
   if(policy.generation>current.generation)return {enabled:false}
   policy=this.syncPolicy(current,policy)
   if(!policy)return {enabled:false}
  }
  if(policy.paused)return {enabled:false,mode:policy.config.mode}
  return {enabled:true,mode:policy.config.mode}
 }

 private pageOffset(offset:number|undefined):number{
  const value=offset??0
  if(!Number.isSafeInteger(value)||value<0)throw new Error('invalid overseer offset')
  return value
 }

 private buildSnapshot(coordinatorId:string,binding:CoordinatorBinding|undefined,policy:Policy|undefined,offset:number,{delivery,chat=false}:{delivery?:string;chat?:boolean}={}):Snapshot{
  const attached=!!binding?.connection
  const generation=(attached||chat)&&binding?binding.generation:(policy?.generation??binding?.generation??0)
  const pane=chat&&!attached?'':binding?.pane??''
  const provider=binding?.provider??''
  const workers=binding?this.b.store.db.query<Snapshot['workers'][number],[string,number]>('SELECT id,name FROM workers WHERE coordinatorId=? AND (? OR NOT COALESCE(dismissed,0))').all(coordinatorId,+!chat):[]
  const state=!policy?'off':policy.paused?'paused':policy.error?'error':'active'
  const snapshot:Snapshot={
   coordinatorId,generation,pane,provider,workers,state,
   usage:policy?policy.usage:zeroUsage(),history:this.store.history(coordinatorId,offset),
   pendingCount:this.store.pendingCount(coordinatorId,generation),
  }
  if(policy){
   if(binding?.connection&&policy.config?.workspace&&!matchesWorkspace(policy,binding)){
    snapshot.state='error'
    snapshot.error=WORKSPACE_ERROR
   }else if(supported(policy.config)){
    snapshot.config=policy.config
    if(policy.error)snapshot.error=policy.error
   }else{
    snapshot.state='error'
    snapshot.error='Unsupported Overseer configuration. Reconfigure the reviewer.'
   }
  }
  if(delivery)snapshot.delivery=delivery
  return snapshot
 }

 snapshot(binding:CoordinatorBinding,offset=0):Snapshot{
  const page=this.pageOffset(offset)
  if(this.closed)throw new Error('overseer closed')
  const current=this.liveBinding(binding,false)
  if(!current)throw new Error('stale overseer generation')
  let policy=this.store.get(current.id)
  if(policy&&!current.readOnly&&policy.generation!==current.generation){
   if(policy.generation>current.generation)throw new Error('stale overseer generation')
   policy=this.syncPolicy(current,policy)
  }
  return this.buildSnapshot(current.id,current,policy,page)
 }

 private hostPolicy(id:string,binding:CoordinatorBinding|undefined){
  const policy=this.store.get(id)
  if(policy&&binding?.connection&&!binding.readOnly&&policy.generation<binding.generation)return this.syncPolicy(binding,policy)
  return policy
 }

 chatSession(id:string,offset=0):Snapshot|undefined{
  const page=this.pageOffset(offset)
  if(this.closed)return
  const binding=this.b.coordinators.byId(id)
  const policy=this.hostPolicy(id,binding)
  if(!binding&&!policy&&!this.store.history(id).length)return
  return this.buildSnapshot(id,binding,policy,page,{chat:true})
 }

 sessions(offset=0):Snapshot[]{
  const page=this.pageOffset(offset)
  if(this.closed)return []
  const ids:string[]=[],seen=new Set<string>()
  for(const binding of this.b.coordinators.bindings())if(!binding.readOnly&&!seen.has(binding.id)){seen.add(binding.id);ids.push(binding.id)}
  for(const policy of this.store.list())if(!seen.has(policy.coordinatorId)){seen.add(policy.coordinatorId);ids.push(policy.coordinatorId)}
  for(const id of this.store.historyIds())if(!seen.has(id)){seen.add(id);ids.push(id)}
  return ids.map(id=>{
   const binding=this.b.coordinators.byId(id)
   return this.buildSnapshot(id,binding,this.hostPolicy(id,binding),page)
  })
 }

 private requireDecision(id:string|undefined,coordinatorId:string):Decision{
  if(typeof id!=='string'||!id)throw new Error('decision id is required')
  const decision=this.store.decision(id)
  if(!decision)throw new Error('unknown overseer decision')
  if(decision.coordinatorId!==coordinatorId)throw new Error('decision belongs to another coordinator')
  return decision
 }

 detach(id:string){
  if(this.closed)return
  this.clearRuntime(id)
  this.invalidateDecisions(id)
 }

 private clearRuntime(id:string){
  clearTimeout(this.timers.get(id))
  this.timers.delete(id)
  clearTimeout(this.checkpoints.get(id))
  this.checkpoints.delete(id)
  this.charges.delete(id)
  this.abortReview(id)
  this.resetSession(id)
  this.chat.reset(id)
 }

 private replacePolicy(binding:CoordinatorBinding,previous:Policy|undefined,next:Policy){
  const {id}=binding
  this.clearRuntime(id)
  this.invalidateDecisions(id)
  this.store.save(next)
  if(previous&&previous.generation===binding.generation&&sameProject(previous.project,binding.cwd)&&
   supported(previous.config)&&sameConversation(previous.config,next.config)){
   this.chat.carryHistory(id,previous.epoch,next.epoch)
  }
  this.emit(binding.pane)
 }

 private cancelPendingWakes(id:string,decisionIds?:readonly string[]){
  if(cancelOverseerWakes(this.b,id,decisionIds)>0)this.emit(this.b.coordinators.byId(id)?.pane)
 }

 private cancelPendingDeliveries(id:string,decisionIds?:readonly string[]){
  if(cancelOverseerDeliveries(this.b,id,decisionIds)>0)this.emit(this.b.coordinators.byId(id)?.pane)
 }

 async action(a:Action):Promise<Snapshot>{
  if(this.closed)throw new Error('overseer closed')
  if(!a||typeof a!=='object')throw new Error('invalid overseer action')
  const kind=a.action
  const id=a.coordinatorId
  if(typeof id!=='string'||!id)throw new Error('coordinatorId is required')
  if(!Number.isSafeInteger(a.generation)||a.generation<1)throw new Error('invalid overseer generation')
  const binding=this.b.coordinators.byId(id)
  let policy=this.store.get(id)
  const attached=!!binding?.connection
  const expected=attached?binding!.generation:(policy?.generation??binding?.generation)
  if(expected!==undefined&&expected!==a.generation)throw new Error('stale overseer generation')
  const writable=attached&&!binding!.readOnly
  if(policy&&kind!=='configure'&&kind!=='disable'&&kind!=='dismiss'){
   validateConfig(policy.config)
   if(kind!=='pause'&&binding?.connection&&!matchesWorkspace(policy,binding))throw new Error(WORKSPACE_ERROR)
  }
  if(kind!=='dismiss'&&kind!=='disable'&&!writable)throw new Error('overseer action requires an attached controller')
  const finish=(delivery?:string)=>this.buildSnapshot(id,this.b.coordinators.byId(id)??binding,this.store.get(id),0,{delivery})
  switch(kind){
   case 'configure':{
    const config=validateConfig(a.config)
    if(config.workspace&&(!binding?.cwd||!isAbsolute(binding.cwd)))throw new Error(WORKSPACE_ERROR)
    if(config.scope==='worker'){
     const worker=config.workerId?this.b.store.worker(config.workerId):undefined
     if(!worker||worker.dismissed||worker.coordinatorId!==id)throw new Error('worker does not belong to this coordinator')
    }
    const next:Policy={
     coordinatorId:id,config,paused:policy?.paused??false,epoch:crypto.randomUUID(),usage:policy?.usage??zeroUsage(),
     revision:policy?.revision??0,generation:a.generation,project:binding?.cwd??policy?.project??'unknown',
    }
    this.replacePolicy(binding!,policy,next)
    return finish()
   }
   case 'pause':
   case 'resume':{
    if(!policy)throw new Error('overseer is not configured')
    const paused=kind==='pause'
    this.replacePolicy(binding!,policy,{...policy,paused,epoch:crypto.randomUUID(),error:paused?policy.error:undefined})
    return finish()
   }
   case 'disable':{
    this.clearRuntime(id)
    this.invalidateDecisions(id)
    this.store.remove(id)
    this.emit(binding?.pane)
    return finish()
   }
   case 'review':{
    if(!policy)throw new Error('overseer is not configured')
    if(policy.paused)throw new Error('overseer is paused')
    if(!writable)throw new Error('overseer action requires an attached controller')
    await this.performReview(binding!,true)
    return finish()
   }
   case 'dismiss':{
    const decision=this.requireDecision(a.id,id)
    if(!this.store.mark(decision.id,decision.action,'dismissed'))throw new Error('overseer decision is already final')
    this.cancelPendingWakes(id,[decision.id])
    this.cancelPendingDeliveries(id,[decision.id])
    this.emit(binding?.pane)
    return finish()
   }
   case 'send':{
    if(!writable)throw new Error('overseer action requires an attached controller')
    if(!policy)throw new Error('overseer is not configured')
    if(policy.paused)throw new Error('overseer is paused')
    const text=typeof a.text==='string'?a.text.trim():''
    if(!text)throw new Error('send requires text')
    const decision=this.requireDecision(a.id,id)
    if(decision.generation!==binding!.generation)throw new Error('stale overseer decision')
    if(decision.action!=='pending')throw new Error('overseer decision is not actionable')
    if(!this.decisionCurrent(decision,false)){
     this.store.mark(decision.id,'pending','unavailable')
     this.emit(binding?.pane)
     return finish('unavailable')
    }
    if(!this.store.mark(decision.id,'pending','sending'))throw new Error('overseer decision is not actionable')
    const outcome=await this.deliverDecision(binding!,{...decision,action:'sending'},text,false,policy.epoch)
    return finish(outcome)
   }
   case 'interrupt':{
    if(a.confirmed!==true)throw new Error('interrupt requires confirmation')
    if(!writable)throw new Error('overseer action requires an attached controller')
    if(!policy)throw new Error('overseer is not configured')
    if(policy.paused)throw new Error('overseer is paused')
    const decision=this.requireDecision(a.id,id)
    if(!decision.workerId)throw new Error('interrupt requires a worker decision')
    if(decision.generation!==binding!.generation)throw new Error('stale overseer decision')
    if(decision.action!=='pending')throw new Error('overseer decision is not actionable')
    if(!this.decisionCurrent(decision,true)){
     this.store.mark(decision.id,'pending','unavailable')
     this.emit(binding?.pane)
     return finish('unavailable')
    }
    if(!this.store.mark(decision.id,'pending','interrupting'))throw new Error('overseer decision is not actionable')
    const text=typeof a.text==='string'&&a.text.trim()?a.text.trim():'Interrupted by user request.'
    const outcome=await this.deliverDecision(binding!,{...decision,action:'interrupting'},text,true,policy.epoch)
    return finish(outcome)
   }
  }
  throw new Error('unknown overseer action')
 }

 close():void{
  if(this.closed)return
  this.closed=true
  this.charges.clear()
  this.chat.close()
  for(const reviewer of this.reviewers.values())reviewer.close()
  this.reviewers.clear()
  for(const timer of this.timers.values())clearTimeout(timer)
  this.timers.clear()
  for(const timer of this.checkpoints.values())clearTimeout(timer)
  this.checkpoints.clear()
  for(const controller of this.inflight.values())controller.abort()
  this.inflight.clear()
  this.running.clear()
  for(const policy of this.store.list()){
   cancelOverseerWakes(this.b,policy.coordinatorId)
   cancelOverseerDeliveries(this.b,policy.coordinatorId)
  }
 }
}
