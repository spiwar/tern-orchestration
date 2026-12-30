import {isAbsolute} from 'node:path'
import type {Broker} from './broker'
import type {CoordinatorBinding} from './types'
import {rid} from './types'
import type {Action,Config,Decision,Evidence,Finding,Mode,Rule,Snapshot,Usage} from './overseer-types'
import {OverseerStore,type Policy} from './overseer-store'
import {detect,operationFingerprint,redact,sanitizeEvidence} from './overseer-evidence'
import {review,validateConfig} from './overseer-review'
import {cancelOverseerDeliveries,cancelOverseerWakes,deliver} from './overseer-delivery'
import {coverage} from './overseer-hooks'
import {OverseerAcpSession} from './overseer-acp'
import {OverseerChat} from './overseer-chat'
import {activity,corrections,preTool,progress,recovery,sameTarget,stalled,superseded,type Activity,type Change,type Target} from './overseer-progress'

type Override={rule:Rule;evidence:string;operation?:string;workerId?:string;dispatchId?:string;generation:number}
type Candidate=Target & {finding:Finding;operation?:string;usage?:Usage}

const RULES:readonly Rule[]=['test-tampering','benchmark-mismatch','premature-completion','retries','conflicting-edits','drift']
const ACTIONS=new Set<Action['action']>(['configure','pause','resume','disable','review','dismiss','send','override','interrupt'])
const TOOL_BATCH=4
const DEBOUNCE_MS=200
const BATCH_DEBOUNCE_MS=150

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
function isRule(value:unknown):value is Rule{return typeof value==='string'&&(RULES as readonly string[]).includes(value)}
function siblingRelay(event:Evidence){return event.kind==='tool'&&event.tool==='sibling_message'}
function evidenceOperation(event:Evidence):string{
 return typeof event.operation==='string'&&/^[a-f0-9]{64}$/.test(event.operation)
  ?event.operation
  :operationFingerprint(event.tool??'',{text:event.text??'',path:event.path??''},event.path)
}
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
 private running=new Map<string,Promise<void>>()
 private rerun=new Set<string>()
 private inflight=new Map<string,AbortController>()
 private checkpoints=new Map<string,number>()
 private overrides=new Map<string,Override[]>()
 private reviewers=new Map<string,OverseerAcpSession>()
 private charges=new Map<string,{pending:number;settled:Usage}>()
 private activities=new Map<string,Map<string,Activity>>()
 private watchdog?:NodeJS.Timeout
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
   if(supported(next.config)&&matchesWorkspace(next,binding))this.watch(next)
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
  if(!finding||typeof finding!=='object'||!isRule(finding.rule))return
  const message=typeof finding.message==='string'?redact(finding.message).trim().slice(0,500):''
  if(!message)return
  const evidence=typeof finding.evidence==='string'?redact(finding.evidence).slice(0,200):''
  return {rule:finding.rule,message,evidence}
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

 private addDecision(binding:CoordinatorBinding,policy:Policy,finding:Finding,opts:{workerId?:string;dispatchId?:string;operation?:string;action:string;usage?:Usage;model?:string;dedupe?:boolean}):Decision|undefined{
  if(opts.dedupe!==false){
   const duplicate=this.store.history(binding.id,0,true).some(d=>
    (d.action!=='dismissed'||d.revision===policy.revision)&&d.rule===finding.rule&&d.message===finding.message&&d.evidence===finding.evidence&&
    d.workerId===opts.workerId&&d.dispatchId===opts.dispatchId&&d.generation===policy.generation)
   if(duplicate)return undefined
  }
  const decision:Decision={
   id:rid('overseer'),coordinatorId:binding.id,rule:finding.rule,message:finding.message,evidence:finding.evidence,
   revision:policy.revision,generation:policy.generation,at:Date.now(),model:opts.model??(opts.usage?policy.config.model:'rules'),
   action:opts.action,usage:opts.usage??zeroUsage(),
  }
  if(opts.workerId)decision.workerId=opts.workerId
  if(opts.dispatchId)decision.dispatchId=opts.dispatchId
  if(opts.operation)decision.operation=opts.operation
  this.store.add(decision)
  if(policy.config.mode!=='observe'){
   if(opts.action==='escalated'||opts.action==='blocked')this.b.overseerAlert(binding.id,'Overseer needs your attention',decision.message)
   else if(opts.action==='pending'&&policy.config.mode==='advise')this.b.overseerAlert(binding.id,'Overseer finding',decision.message)
  }
  return decision
 }

 private registerOverride(id:string,entry:Override){
  const list=this.overrides.get(id)??[]
  list.push(entry)
  this.overrides.set(id,list)
 }

 private findOverride(id:string,finding:Finding,event:Evidence,generation:number):number{
  const list=this.overrides.get(id)
  if(!list?.length)return -1
  const operation=evidenceOperation(event)
  return list.findIndex(entry=>
   entry.generation===generation&&entry.rule===finding.rule&&entry.operation===operation&&
   entry.workerId===event.workerId&&entry.dispatchId===event.dispatchId)
 }

 private consumeOverride(id:string,index:number){
  const list=this.overrides.get(id)
  if(!list)return
  list.splice(index,1)
  if(!list.length)this.overrides.delete(id)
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
   if((event.kind==='assignment'||event.kind==='intent')&&typeof event.text==='string'&&event.text.trimStart().startsWith('[Overseer]'))return {block:false,enabled:false}
   const initial=this.store.get(current.id)
   if(!initial||!supported(initial.config)||!matchesWorkspace(initial,current))return {block:false,enabled:false}
   if(initial.paused)return {block:false,enabled:false,mode:initial.config.mode}
   const policy=this.syncPolicy(current,initial)
   if(!policy)return {block:false,enabled:false}
   const mode=policy.config.mode
   if(event.dispatchId&&!event.workerId)event.workerId=this.b.store.dispatch(event.dispatchId)?.workerId
   if(!this.inScope(policy.config,event)||!this.validTarget(current.id,event))return {block:false,enabled:true,mode}
   const guard=event.kind==='permission'&&!/^(allowed|approved|denied|cancelled)$/.test(event.status??'')
   const prior=guard?this.store.context(current.id).filter(this.contextFilter(current.id,policy.config)):[]
   const revision=this.store.append(current.id,event)
   const duplicate=revision===0||revision<=policy.revision
   let active=policy
   if(!duplicate){
    active={...policy,revision}
    this.store.save(active)
    if(!guard)this.track(active,event)
    if(!event.workerId&&(event.kind==='intent'||event.kind==='assignment')){
     for(const target of this.store.decisionIds(current.id,['queued','sending'])){
      const decision=this.store.decision(target)
      if(!decision||decision.workerId)continue
      this.store.mark(target,decision.action,'discarded')
      this.cancelPendingWakes(current.id,[target])
     }
    }
   }
   if(guard){
    const findings:Finding[]=[]
    for(const rawFinding of detect([...prior,event],active.config)){
     const finding=this.normalizeFinding(rawFinding)
     if(finding)findings.push(finding)
    }
    if(findings.length){
     if(duplicate){
      let consumed=false,blocked:Finding|undefined
      for(const finding of findings){
       const overrideIndex=this.findOverride(current.id,finding,event,current.generation)
       if(overrideIndex>=0){
        this.consumeOverride(current.id,overrideIndex)
        consumed=true
        continue
       }
       if(mode==='enforce'&&!blocked)blocked=finding
      }
      if(consumed)this.emit(current.pane)
      if(blocked)return {block:true,reason:blocked.message,enabled:true,mode}
      if(consumed)this.track(active,event)
      return {block:false,enabled:true,mode}
     }
     let blocked:Finding|undefined
     const scope={workerId:event.workerId,dispatchId:event.dispatchId,operation:evidenceOperation(event),model:'rules'}
     for(const finding of findings){
      const overrideIndex=this.findOverride(current.id,finding,event,current.generation)
      if(overrideIndex>=0){
       this.consumeOverride(current.id,overrideIndex)
       const decision=this.addDecision(current,active,finding,{...scope,action:'pending',dedupe:false})
       if(decision)this.store.mark(decision.id,'pending','overridden')
       continue
      }
      if(mode==='observe'){
       this.addDecision(current,active,finding,{...scope,action:'observed',dedupe:false})
       continue
      }
      if(mode==='advise'){
       this.addDecision(current,active,finding,{...scope,action:'pending',dedupe:false})
       continue
      }
      if(mode==='enforce'){
       this.addDecision(current,active,finding,{...scope,action:'blocked',dedupe:false})
       if(!blocked)blocked=finding
       continue
      }
      const previous=corrections(this.b,this.store,active)
      const last=previous.find(d=>d.rule===finding.rule&&sameTarget(d,event))
      this.applyFinding(current,active,{...scope,finding},previous,last?this.store.eventsAfter(current.id,last.revision):[])
     }
     this.emit(current.pane)
     if(blocked)return {block:true,reason:blocked.message,enabled:true,mode}
     this.track(active,event)
     return {block:false,enabled:true,mode}
    }
    if(!duplicate)this.track(active,event)
   }
   if(duplicate||siblingRelay(event))return {block:false,enabled:true,mode}
   this.afterEvent(current,active,event)
   return {block:false,enabled:true,mode}
  }catch(error){
   console.warn('Overseer event failed',error)
   return {block:false}
  }
 }

 private watch(policy:Policy){
  if(policy.paused||policy.config.mode==='observe'||policy.config.cadence==='manual')return
  if(!this.watchdog){
   this.watchdog=setInterval(()=>this.tick(),30_000)
   this.watchdog.unref()
  }
  if(!this.activities.has(policy.coordinatorId))this.activities.set(policy.coordinatorId,new Map())
  return this.activities.get(policy.coordinatorId)!
 }

 private track(policy:Policy,event:Evidence){
  const states=this.watch(policy)
  if(!states)return
  const key=event.workerId??''
  const next=activity(event,states.get(key))
  if(next)states.set(key,next)
  else states.delete(key)
 }

 tick(now=Date.now()){
  if(this.closed)return
  for(const [id,states] of this.activities){
   const binding=this.b.coordinators.byId(id)
   const policy=this.store.get(id)
   if(!binding?.connection||binding.readOnly||!policy||policy.paused||policy.generation!==binding.generation||!matchesWorkspace(policy,binding)){
    this.clearRuntime(id)
    continue
   }
   stalled(this.b,policy,states,now,(target,message,key)=>{
    const operation=operationFingerprint('watchdog',{key,workerId:target.workerId,dispatchId:target.dispatchId},undefined)
    if(this.b.store.db.query('SELECT 1 FROM overseer_decisions WHERE coordinatorId=? AND generation=? AND archived=0 AND operation=? LIMIT 1').get(id,binding.generation,operation))return
    this.addDecision(binding,policy,{rule:'drift',message,evidence:message},{workerId:target.workerId,dispatchId:target.dispatchId,operation,model:'watchdog',action:'escalated',dedupe:false})
    this.emit(binding.pane)
   })
  }
 }

 private afterEvent(binding:CoordinatorBinding,policy:Policy,event:Evidence){
  const cadence=policy.config.cadence
  if(cadence==='manual')return
  if(event.kind==='permission'||event.kind==='override')return
  if(event.kind==='tool'&&preTool(event.status))return
  if(cadence==='continuous'){this.scheduleReview(binding.id,DEBOUNCE_MS);return}
  if(cadence==='completion'){
   if(event.kind==='completion')this.scheduleReview(binding.id,0)
   return
  }
  if(event.kind==='completion'||event.kind==='interrupted'||event.kind==='compaction'||event.kind==='assignment'){
   this.checkpoints.set(binding.id,0)
   this.scheduleReview(binding.id,0)
   return
  }
  if(event.kind==='tool'){
   const count=(this.checkpoints.get(binding.id)??0)+1
   if(count>=TOOL_BATCH){
    this.checkpoints.set(binding.id,0)
    this.scheduleReview(binding.id,BATCH_DEBOUNCE_MS)
   }else this.checkpoints.set(binding.id,count)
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

 private async performReview(binding:CoordinatorBinding,manual:boolean):Promise<void>{
  const id=binding.id
  for(;;){
   const active=this.running.get(id)
   if(active){
    if(!manual){this.rerun.add(id);return}
    const epoch=this.store.get(id)?.epoch
    await active.catch(error=>console.warn('Overseer review failed',error))
    if(this.closed||this.store.get(id)?.epoch!==epoch)return
    continue
   }
   break
  }
  if(this.closed)return
  let task:Promise<void>=Promise.resolve()
  task=this.reviewOnce(binding,manual).catch(error=>{
   if(manual&&error instanceof Error&&error.name==='OverseerBudgetError')throw error
   console.warn('Overseer review failed',error)
  }).finally(()=>{
   if(this.running.get(id)===task)this.running.delete(id)
   if(this.rerun.delete(id)&&!this.closed){
    const current=this.b.coordinators.byId(id)
    if(current?.connection&&!current.readOnly)this.scheduleReview(id,0)
   }
  })
  this.running.set(id,task)
  await task
 }

 private localFindings(id:string,config:Config,cursor:number,changed:Change[],inContext:(event:Evidence)=>boolean){
  const findings:Candidate[]=[]
  if(!changed.length)return findings
  const prior=this.store.context(id,cursor).filter(inContext)
  for(const [index,{event}] of changed.entries()){
   prior.push(event)
   if(event.kind!=='completion'&&(event.kind!=='tool'||preTool(event.status)))continue
   for(const finding of detect(prior,config)){
    if(finding.rule==='test-tampering'&&superseded(event,changed,finding,index+1))continue
    findings.push({finding,workerId:event.workerId,dispatchId:event.dispatchId,operation:event.operation})
   }
  }
  return findings
 }

 private applyFinding(binding:CoordinatorBinding,policy:Policy,item:Candidate,previous:Decision[],changes:Change[]){
  const {finding,...target}=item
  const {mode}=policy.config
  if(mode==='observe'||mode==='advise'){
   this.addDecision(binding,policy,finding,{...target,action:mode==='observe'?'observed':'pending'})
   return
  }
  const last=previous.find(d=>d.rule===finding.rule&&sameTarget(d,item))
  if(last){
   if(last.action==='queued'||last.action==='sending')return
   if(last.action==='recovered'&&!changes.some(({event})=>sameTarget(event,last)))return
   const renewed=changes.some(({revision,event})=>revision>last.revision&&sameTarget(event,last)&&(event.kind==='intent'||event.kind==='assignment'))
   if(!renewed){
    if(last.action==='escalated')return
    if(last.action==='injected'){
     if(!changes.some(({revision,event})=>revision>last.revision&&sameTarget(event,last)&&(progress(event)||/^(failed|error|err)$/.test(event.status??''))))return
     const escalation=this.addDecision(binding,policy,{...finding,message:`Still unresolved after correction: ${finding.message}`},{...target,action:'escalated',dedupe:false})
     if(escalation)previous.unshift(escalation)
     return
    }
   }
  }
  if(item.workerId&&this.b.store.activeDispatchFor(item.workerId)?.id!==item.dispatchId){
   const escalation=this.addDecision(binding,policy,finding,{...target,action:'escalated',dedupe:false})
   if(escalation)previous.unshift(escalation)
   return
  }
  const decision=this.addDecision(binding,policy,finding,{...target,action:'sending',dedupe:false})
  if(!decision)return
  previous.unshift(decision)
  void this.deliverDecision(binding,decision,`${finding.rule}: ${finding.message}`,false,policy.epoch,last?.action==='unavailable')
 }

 private commitReview(binding:CoordinatorBinding,policy:Policy,candidates:Candidate[],changed:Change[],later:Change[],clean:boolean){
  const id=binding.id
  const {config}=policy
  const automatic=config.mode==='steer'||config.mode==='enforce'
  const previous=automatic?corrections(this.b,this.store,policy):[]
  if(policy.error&&clean){
   const cursor=this.store.checkpoint(id)
   const since=previous.reduce((min,d)=>d.action==='injected'?Math.min(min,d.revision):min,cursor)
   if(since<cursor)changed=this.store.eventsAfter(id,since).filter(entry=>entry.revision<=policy.revision)
  }
  for(const item of candidates){
   if(!this.validTarget(id,item))continue
   if((automatic||item.usage)&&superseded(item,later,item.finding))continue
   const finding=this.normalizeFinding(item.finding)
   if(!finding||config.rules&&!config.rules.includes(finding.rule))continue
   this.applyFinding(binding,policy,{...item,finding},previous,changed)
  }
  if(clean)for(const d of previous){
   if(d.action!=='injected'||!this.validTarget(id,d)||superseded(d,later))continue
   if(config.rules&&!config.rules.includes(d.rule)||!this.inScope(config,d))continue
   if(config.backend==='local'&&d.model!=='rules')continue
   if(candidates.some(item=>sameTarget(item,d)&&item.finding.rule===d.rule))continue
   if(recovery(d,changed))this.store.mark(d.id,'injected','recovered')
  }
  this.store.advanceCheckpoint(id,policy.revision)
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
  const target={workerId,dispatchId}
  if(!this.validTarget(id,target))return
  const cursor=this.store.checkpoint(id)
  if(!manual&&cursor>=revision)return
  if(manual){
   clearTimeout(this.timers.get(id))
   this.timers.delete(id)
  }
  const scoped=this.contextFilter(id,config)
  const inContext=(event:Evidence)=>!siblingRelay(event)&&scoped(event)
  const changed=this.store.eventsAfter(id,cursor).filter(entry=>entry.revision<=revision&&inContext(entry.event))
  const candidates=this.localFindings(id,config,cursor,changed,inContext)
  const budget=this.budgetReason(policy)
  if(budget||config.backend==='local'){
   this.commitReview(current,policy,candidates,changed,[],!budget)
   this.setError(policy,budget)
   this.emit(current.pane)
   if(budget&&manual){
    const error=new Error(budget)
    error.name='OverseerBudgetError'
    throw error
   }
   return
  }
  const events=this.store.context(id,revision).filter(inContext)
  const injected=config.mode==='steer'||config.mode==='enforce'?corrections(this.b,this.store,policy)
   .filter(d=>d.action==='injected'&&this.inScope(config,d)&&this.validTarget(id,d))
   .map(({rule,message,workerId,dispatchId})=>({rule,message,workerId,dispatchId})):undefined
  const controller=new AbortController()
  this.inflight.set(id,controller)
  let settle:((usage?:Usage)=>void)|undefined
  const onDispatch=()=>{
   if(controller.signal.aborted||!this.liveBinding(binding,true)||!this.validTarget(id,target))throw new Error('stale overseer review')
   settle=this.reserveCall(policy)
  }
  let result:{usage:Usage;remote?:Finding[]}|undefined
  let failure:unknown
  try{
   result=await review(config,events,controller.signal,{
    settingsPath:this.b.opts.settingsPath,
    agentOverrides:this.b.opts.agentOverrides,
    workspaceCwd:config.workspace?current.cwd:undefined,
    session:this.reviewSession(id),
    delta:changed.map(entry=>entry.event),
    corrections:injected,
    remoteOnly:true,
    onDispatch,
   })
  }catch(error){
   failure=error
   this.resetSession(id)
  }finally{
   if(this.inflight.get(id)===controller)this.inflight.delete(id)
   settle?.(result?.usage)
  }
  if(this.closed)return
  const latest=this.store.get(id)
  if(!latest||latest.epoch!==epoch||latest.paused||controller.signal.aborted)return
  const actualUsage=result?.usage??unknownUsage
  const live=this.liveBinding(binding,true)
  if(!live||!matchesWorkspace(latest,live)||!this.validTarget(id,target)){
   this.resetSession(id)
   return
  }
  const later=latest.revision>revision?this.store.eventsAfter(id,revision).filter(({event})=>!siblingRelay(event)&&this.inScope(config,event)):[]
  if((config.cadence==='continuous'||config.cadence==='checkpoints')&&later.some(({event})=>
   event.kind!=='permission'&&event.kind!=='override'&&(event.kind!=='tool'||!preTool(event.status))
  ))this.rerun.add(id)
  const error=result?this.budgetReason(latest):redact(failure instanceof Error?failure.message:String(failure)).slice(0,300)
  this.setError(latest,error)
  for(const finding of result?.remote??[]){
   candidates.push({finding,workerId:finding.workerId??workerId,dispatchId:finding.dispatchId??dispatchId,usage:actualUsage})
  }
  this.commitReview(live,policy,candidates,changed,later,!!result)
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
   if(interrupt&&this.b.store.activeDispatchFor(decision.workerId)?.id!==decision.dispatchId)return false
   return true
  }
  if(decision.dispatchId){
   const dispatch=this.b.store.dispatch(decision.dispatchId)
   if(!dispatch)return false
   const worker=this.b.store.worker(dispatch.workerId)
   if(!worker||worker.dismissed||worker.coordinatorId!==decision.coordinatorId)return false
   if(this.b.store.latestDispatchFor(worker.id)?.id!==decision.dispatchId)return false
   if(interrupt&&this.b.store.activeDispatchFor(worker.id)?.id!==decision.dispatchId)return false
  }
  return true
 }

 private async deliverDecision(binding:CoordinatorBinding,decision:Decision,text:string,interrupt:boolean,epoch:string,repeated=false):Promise<string>{
  const outcome=await this.deliverChecked(binding,decision,text,interrupt,epoch)
  if(repeated&&outcome==='unavailable'&&!this.closed&&this.liveBinding(binding,true)){
   const policy=this.store.get(binding.id)
   if(policy?.epoch===epoch&&this.store.decision(decision.id)?.action==='unavailable'){
    this.addDecision(binding,policy,{rule:decision.rule,message:`Correction could not be delivered: ${decision.message}`,evidence:decision.evidence},{workerId:decision.workerId,dispatchId:decision.dispatchId,action:'escalated',dedupe:false})
   }
  }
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
  if(!current.readOnly)this.watch(policy)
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
   coordinatorId,generation,pane,provider,workers,state,coverage:coverage(provider),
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
    snapshot.error='Unsupported Overseer configuration. Configure a signed-in reviewer or local rules.'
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
  this.charges.delete(id)
  this.abortReview(id)
  this.resetSession(id)
  this.chat.reset(id)
  this.activities.delete(id)
  if(!this.activities.size){
   clearInterval(this.watchdog)
   this.watchdog=undefined
  }
  this.overrides.delete(id)
  this.checkpoints.delete(id)
  this.rerun.delete(id)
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
  this.watch(next)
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
  if(!ACTIONS.has(a.action))throw new Error('unknown overseer action')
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
   case 'override':{
    if(a.confirmed!==true)throw new Error('override requires confirmation')
    if(!writable)throw new Error('overseer action requires an attached controller')
    if(!policy)throw new Error('overseer is not configured')
    if(policy.paused)throw new Error('overseer is paused')
    if(!a.id)throw new Error('override requires a blocked decision id')
    const decision=this.requireDecision(a.id,id)
    if(decision.action!=='blocked')throw new Error('override requires a blocked decision')
    if(decision.generation!==binding!.generation)throw new Error('stale overseer decision')
    if(!this.store.mark(decision.id,'blocked','overridden'))throw new Error('overseer decision is already final')
    this.registerOverride(id,{rule:decision.rule,evidence:decision.evidence,operation:decision.operation??operationFingerprint('',{text:decision.evidence},undefined),workerId:decision.workerId,dispatchId:decision.dispatchId,generation:decision.generation})
    this.cancelPendingWakes(id,[decision.id])
    this.cancelPendingDeliveries(id,[decision.id])
    const revision=this.store.append(id,{kind:'override',key:decision.rule,workerId:decision.workerId,dispatchId:decision.dispatchId,operation:decision.operation,at:Date.now()})
    if(revision>policy.revision)this.store.save({...policy,revision})
    this.emit(binding?.pane)
    return finish()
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
  clearInterval(this.watchdog)
  this.activities.clear()
  this.charges.clear()
  this.chat.close()
  for(const reviewer of this.reviewers.values())reviewer.close()
  this.reviewers.clear()
  for(const timer of this.timers.values())clearTimeout(timer)
  this.timers.clear()
  for(const controller of this.inflight.values())controller.abort()
  this.inflight.clear()
  this.running.clear()
  this.rerun.clear()
  this.checkpoints.clear()
  this.overrides.clear()
  for(const policy of this.store.list()){
   cancelOverseerWakes(this.b,policy.coordinatorId)
   cancelOverseerDeliveries(this.b,policy.coordinatorId)
  }
 }
}
