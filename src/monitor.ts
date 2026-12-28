import type {Broker} from './broker'
import type {CoordinatorBinding} from './types'
import {rid} from './types'
import type {Action,Config,Decision,Evidence,Finding,Mode,Rule,Snapshot,Usage} from './monitor-types'
import {MonitorStore,type Policy} from './monitor-store'
import {detect,operationFingerprint,redact,sanitizeEvidence} from './monitor-evidence'
import {review,validateConfig} from './monitor-review'
import {cancelMonitorDeliveries,cancelMonitorWakes,deliver} from './monitor-delivery'
import {coverage} from './monitor-hooks'

type Override={rule:Rule;evidence:string;operation?:string;workerId?:string;dispatchId?:string;generation:number}

const RULES:readonly Rule[]=['test-tampering','benchmark-mismatch','premature-completion','retries','conflicting-edits','drift']
const ACTIONS=new Set<Action['action']>(['configure','pause','resume','disable','review','dismiss','send','override','interrupt'])
const TOOL_BATCH=4
const DEBOUNCE_MS=200
const BATCH_DEBOUNCE_MS=150

const zeroUsage=():Usage=>({calls:0,tokens:0,cost:null,latencyMs:0})

function newEpoch(){return crypto.randomUUID()}
function isRule(value:unknown):value is Rule{return typeof value==='string'&&(RULES as readonly string[]).includes(value)}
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
export class Monitor{
 private storeHandle?:MonitorStore
 private closed=false
 private timers=new Map<string,ReturnType<typeof setTimeout>>()
 private running=new Map<string,Promise<void>>()
 private rerun=new Set<string>()
 private inflight=new Map<string,AbortController>()
 private checkpoints=new Map<string,number>()
 private overrides=new Map<string,Override[]>()
 constructor(private b:Broker){}

 private get store(){return this.storeHandle??=new MonitorStore(this.b.store.db)}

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
   const next:Policy={...policy,generation:binding.generation,epoch:newEpoch()}
   this.abortReview(binding.id)
   this.overrides.delete(binding.id)
   this.invalidateDecisions(binding.id)
   this.store.save(next)
   return next
  }
  return undefined
 }

 private invalidateDecisions(id:string,actions:readonly string[]=['pending','blocked','queued','interrupting','sending']){
  const changed=this.store.invalidate(id,actions)
  if(changed.length){
   this.cancelPendingWakes(id)
   this.cancelPendingDeliveries(id)
  }
  return changed.length
 }

 private inScope(config:Config,event:Evidence):boolean{
  if(config.scope==='fleet')return true
  if(config.scope==='session')return !event.workerId
  return !!config.workerId&&event.workerId===config.workerId
 }

 private scopeEvent(config:Config,event:Evidence):boolean{
  if(config.scope==='fleet')return true
  if(config.scope==='session')return !event.workerId
  return event.workerId===config.workerId||(!event.workerId&&(event.kind==='intent'||event.kind==='assignment'||event.kind==='compaction'))
 }

 private eventInContext(config:Config,event:Evidence):boolean{
  if(config.scope==='fleet')return true
  if(config.scope==='session')return !event.workerId
  return !event.workerId?event.kind==='intent'||event.kind==='assignment'||event.kind==='compaction':event.workerId===config.workerId
 }

 private scopedContext(id:string,config:Config):Evidence[]{
  const events=this.store.context(id)
  return events.filter(event=>this.eventInContext(config,event))
 }

 private normalizeFinding(finding:Finding):Finding|undefined{
  if(!finding||typeof finding!=='object'||!isRule(finding.rule))return
  const message=typeof finding.message==='string'?redact(finding.message).trim().slice(0,500):''
  if(!message)return
  const evidence=typeof finding.evidence==='string'?finding.evidence.slice(0,200):''
  return {rule:finding.rule,message,evidence}
 }

 private budgetReason(policy:Policy):string|undefined{
  const {maxCalls,maxTokens,maxCost}=policy.config
  if(maxCalls!=null&&policy.usage.calls>=maxCalls)return 'monitor call budget exhausted'
  if(maxTokens!=null){
   if(policy.usage.tokensUnknown)return 'monitor token budget cannot be verified'
   if(policy.usage.tokens>=maxTokens)return 'monitor token budget exhausted'
  }
  if(maxCost!=null){
   if(policy.usage.costUnknown||(policy.usage.calls>0&&policy.usage.cost==null))return 'monitor cost budget cannot be verified'
   if(policy.usage.cost!=null&&policy.usage.cost>=maxCost)return 'monitor cost budget exhausted'
  }
 }

 private reviewConfig(policy:Policy):Config{
  const config={...policy.config}
  if(config.maxCalls!==undefined)config.maxCalls=Math.max(0,Math.floor(config.maxCalls-policy.usage.calls))
  if(config.maxTokens!==undefined)config.maxTokens=Math.max(0,Math.floor(config.maxTokens-policy.usage.tokens))
  if(config.maxCost!==undefined)config.maxCost=Math.max(0,config.maxCost-(policy.usage.cost??0))
  return config
 }

 private setError(policy:Policy,error:string){
  const latest=this.store.get(policy.coordinatorId)??policy
  const next:Policy={...latest,error}
  this.store.save(next)
  const binding=this.b.coordinators.byId(policy.coordinatorId)
  this.emit(binding?.pane)
 }

 private emit(pane?:string){
  if(!this.closed&&pane)this.b.emitTray(pane)
 }

 private addDecision(binding:CoordinatorBinding,policy:Policy,finding:Finding,opts:{workerId?:string;dispatchId?:string;operation?:string;action:string;usage?:Usage;model?:string;dedupe?:boolean}):Decision|undefined{
  if(opts.dedupe!==false){
   const duplicate=this.store.history(binding.id,0).some(d=>
    d.rule===finding.rule&&d.message===finding.message&&d.evidence===finding.evidence&&
    d.workerId===opts.workerId&&d.dispatchId===opts.dispatchId&&d.generation===policy.generation)
   if(duplicate)return undefined
  }
  const decision:Decision={
   id:rid('mon'),coordinatorId:binding.id,rule:finding.rule,message:finding.message,evidence:finding.evidence,
   revision:policy.revision,generation:policy.generation,at:Date.now(),model:opts.model??(opts.usage?policy.config.model:'rules'),
   action:opts.action,usage:opts.usage??zeroUsage(),
  }
  if(opts.workerId)decision.workerId=opts.workerId
  if(opts.dispatchId)decision.dispatchId=opts.dispatchId
  if(opts.operation)decision.operation=opts.operation
  this.store.add(decision)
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
   if((event.kind==='assignment'||event.kind==='intent')&&typeof event.text==='string'&&event.text.trimStart().startsWith('[Monitor]'))return {block:false,enabled:false}
   const initial=this.store.get(current.id)
   if(!initial)return {block:false,enabled:false}
   if(initial.paused)return {block:false,enabled:false,mode:initial.config.mode}
   const policy=this.syncPolicy(current,initial)
   if(!policy)return {block:false,enabled:false}
   const mode=policy.config.mode
   if(event.workerId){
    const worker=this.b.store.worker(event.workerId)
    if(!worker||worker.dismissed||worker.coordinatorId!==current.id)return {block:false,enabled:true,mode}
   }
   if(!this.inScope(policy.config,event))return {block:false,enabled:true,mode}
   const prior=this.scopedContext(current.id,policy.config)
   const revision=this.store.append(current.id,event)
   const duplicate=revision===0||revision<=policy.revision
   let active=policy
   if(!duplicate){
    active={...policy,revision}
    this.store.save(active)
   }
   if(event.kind==='permission'){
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
       const decision=this.addDecision(current,active,finding,{...scope,action:'pending',dedupe:false})
       if(decision)this.store.mark(decision.id,'pending','blocked')
       if(!blocked)blocked=finding
       continue
      }
      const decision=this.addDecision(current,active,finding,{...scope,action:'pending',dedupe:false})
      if(decision)void this.deliverDecision(current,decision,`${finding.rule}: ${finding.message}`,false,active.epoch)
     }
     this.emit(current.pane)
     if(blocked)return {block:true,reason:blocked.message,enabled:true,mode}
     return {block:false,enabled:true,mode}
    }
   }
   if(duplicate)return {block:false,enabled:true,mode}
   this.afterEvent(current,active,event)
   return {block:false,enabled:true,mode}
  }catch(error){
   console.warn('Monitor event failed',error)
   return {block:false}
  }
 }

 private preToolStatus(status:string|undefined):boolean{
  if(!status)return true
  return !/^(ok|done|completed|success|succeeded|allowed|approved|finished|err|error|failed|cancelled|canceled|stopped|interrupted)$/i.test(status)
 }

 private afterEvent(binding:CoordinatorBinding,policy:Policy,event:Evidence){
  const cadence=policy.config.cadence
  if(cadence==='manual')return
  if(event.kind==='permission'||event.kind==='override')return
  if(event.kind==='tool'&&this.preToolStatus(event.status))return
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
  if(existing!==undefined)clearTimeout(existing)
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
    await active.catch(error=>console.warn('Monitor review failed',error))
    if(this.closed)return
    continue
   }
   break
  }
  if(this.closed)return
  let task:Promise<void>=Promise.resolve()
  task=this.reviewOnce(binding,manual).catch(error=>{
   if(manual&&error instanceof Error&&error.name==='MonitorBudgetError')throw error
   console.warn('Monitor review failed',error)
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

 private collectChanged(binding:CoordinatorBinding,config:Config):{findings:{finding:Finding;workerId?:string;dispatchId?:string;operation?:string}[];revision:number}|undefined{
  const cursor=this.store.checkpoint(binding.id)
  const changed=this.store.eventsAfter(binding.id,cursor)
  if(!changed.length)return
  const revision=changed[changed.length-1].revision
  const prior=this.store.context(binding.id,cursor).filter(event=>this.eventInContext(config,event))
  const findings:{finding:Finding;workerId?:string;dispatchId?:string;operation?:string}[]=[]
  for(const entry of changed){
   const event=entry.event
   const evaluate=this.scopeEvent(config,event)&&(event.kind==='completion'||(event.kind==='tool'&&!this.preToolStatus(event.status)))
   if(evaluate){
    prior.push(event)
    for(const rawFinding of detect(prior,config)){
     const finding=this.normalizeFinding(rawFinding)
     if(!finding)continue
     if(config.rules&&!config.rules.includes(finding.rule))continue
     findings.push({finding,workerId:event.workerId,dispatchId:event.dispatchId,operation:event.operation})
    }
   }else if(this.eventInContext(config,event)){
    prior.push(event)
   }
  }
  return {findings,revision}
 }

 private commitChanged(binding:CoordinatorBinding,policy:Policy,config:Config,batch:{findings:{finding:Finding;workerId?:string;dispatchId?:string;operation?:string}[];revision:number}){
  const tuned=this.store.tune(binding.id,batch.findings.map(item=>item.finding))
  const allowed=new Set(tuned)
  for(const item of batch.findings){
   if(!allowed.has(item.finding))continue
   const action=config.mode==='observe'?'observed':'pending'
   const decision=this.addDecision(binding,policy,item.finding,{workerId:item.workerId,dispatchId:item.dispatchId,operation:item.operation,action,model:'rules',dedupe:true})
   if(!decision)continue
   if(config.mode==='steer'||config.mode==='enforce')void this.deliverDecision(binding,decision,`${item.finding.rule}: ${item.finding.message}`,false,policy.epoch)
  }
  this.store.advanceCheckpoint(binding.id,batch.revision)
 }

 private async reviewOnce(binding:CoordinatorBinding,manual=false):Promise<void>{
  if(this.closed)return
  const current=this.liveBinding(binding,true)
  if(!current)return
  let policy=this.store.get(current.id)
  if(!policy||policy.paused)return
  policy=this.syncPolicy(current,policy)
  if(!policy)return
  const epoch=policy.epoch,generation=policy.generation
  const config=this.reviewConfig(policy)
  let workerId:string|undefined,capturedDispatch:string|undefined
  if(config.scope==='worker'){
   workerId=config.workerId
   const worker=workerId?this.b.store.worker(workerId):undefined
   if(!worker||worker.dismissed||worker.coordinatorId!==current.id)return
   capturedDispatch=this.b.store.latestDispatchFor(workerId!)?.id
  }
  const batch=this.collectChanged(current,config)
  const revision=policy.revision
  const budget=this.budgetReason(policy)
  if(budget){
   if(batch)this.commitChanged(current,policy,config,batch)
   this.setError(policy,budget)
   if(manual){
    const error=new Error(budget)
    error.name='MonitorBudgetError'
    throw error
   }
   return
  }
  const events=this.scopedContext(current.id,config)
  const controller=new AbortController()
  this.inflight.set(current.id,controller)
  const reservation:Usage={calls:1,tokens:0,cost:null,latencyMs:0,tokensUnknown:true,costUnknown:true}
  const unknownUsage:Usage={calls:1,tokens:0,cost:null,latencyMs:0,tokensUnknown:true,costUnknown:true}
  let dispatched=false,reserved=false
  let baseUsage:Usage|undefined
  const onDispatch=()=>{
   if(dispatched)return
   if(this.closed)throw new Error('monitor closed')
   const latest=this.store.get(current.id)
   if(!latest){dispatched=true;return}
   baseUsage=latest.usage
   this.store.save({...latest,usage:addUsage(latest.usage,reservation)})
   reserved=true
   dispatched=true
  }
  let result:{findings:Finding[];usage:Usage;remote?:Finding[]}|undefined
  let failure:unknown
  try{
   result=await review(config,events,controller.signal,{
    settingsPath:this.b.opts.settingsPath,
    agentOverrides:this.b.opts.agentOverrides,
    remoteOnly:true,
    onDispatch,
   })
  }catch(error){
   failure=error
  }finally{
   if(this.inflight.get(current.id)===controller)this.inflight.delete(current.id)
  }
  if(this.closed)return
  const actualUsage=result?(result.usage??zeroUsage()):dispatched?unknownUsage:zeroUsage()
  const latest=this.store.get(current.id)
  if(latest){
   let usage=latest.usage
   if(reserved&&baseUsage){
    const matches=latest.usage.calls===baseUsage.calls+1&&latest.usage.tokens===baseUsage.tokens&&latest.usage.latencyMs===baseUsage.latencyMs&&
     ((baseUsage.calls===0&&latest.usage.cost===null)||(baseUsage.calls>0&&latest.usage.cost===baseUsage.cost))
    if(matches)usage=addUsage(baseUsage,actualUsage)
    else{
     const stripped:Usage={calls:Math.max(0,latest.usage.calls-1),tokens:latest.usage.tokens,cost:latest.usage.cost,latencyMs:latest.usage.latencyMs}
     if(latest.usage.costUnknown)stripped.costUnknown=true
     if(latest.usage.tokensUnknown)stripped.tokensUnknown=true
     usage=addUsage(stripped,actualUsage)
    }
   }else if(dispatched||result){
    usage=addUsage(latest.usage,actualUsage)
   }
   let next:Policy={...latest,usage}
   if(result){
    if(latest.epoch===epoch){
     const budgetAfter=this.budgetReason(next)
     if(budgetAfter)next={...next,error:budgetAfter}
     else if(next.error&&!/budget/.test(next.error))next={...next,error:undefined}
    }
   }else if(!controller.signal.aborted&&!this.closed&&latest.epoch===epoch&&!latest.paused){
    const message=redact(failure instanceof Error?failure.message:String(failure)).slice(0,300)
    next={...next,error:message}
   }
   this.store.save(next)
   if(dispatched||result)this.store.recordReview(current.id,actualUsage)
  }
  if(result){
   if(this.closed)return
   const saved=this.store.get(current.id)
   if(!saved)return
   const live=this.liveBinding(binding,true)
   if(!live||live.generation!==generation||saved.epoch!==epoch||saved.paused){
    this.emit(current.pane)
    return
   }
   if(config.scope==='worker'){
    const worker=workerId?this.b.store.worker(workerId):undefined
    if(!worker||worker.dismissed||worker.coordinatorId!==current.id){
     this.emit(current.pane)
     return
    }
    if(this.b.store.latestDispatchFor(workerId!)?.id!==capturedDispatch){
     this.emit(current.pane)
     return
    }
   }
   if(batch)this.commitChanged(live,saved,config,batch)
   if(saved.revision!==revision){
    this.emit(current.pane)
    return
   }
   const remote=Array.isArray(result.remote)?result.remote:[]
  const tuned=this.store.tune(current.id,remote)
   for(const rawFinding of tuned){
    const finding=this.normalizeFinding(rawFinding)
    if(!finding)continue
    if(config.rules&&!config.rules.includes(finding.rule))continue
    const action=config.mode==='observe'?'observed':'pending'
    const decision=this.addDecision(live,saved,finding,{workerId,dispatchId:capturedDispatch,action,usage:actualUsage,dedupe:true})
    if(!decision)continue
    if(config.mode==='steer'||config.mode==='enforce')void this.deliverDecision(live,decision,`${finding.rule}: ${finding.message}`,false,epoch)
   }
   this.emit(current.pane)
   return
  }
  if(controller.signal.aborted||this.closed)return
  const saved=this.store.get(current.id)
  if(!saved)return
  if(batch){
   const live=this.liveBinding(binding,true)
   let workerOk=true
   if(config.scope==='worker'){
    const worker=workerId?this.b.store.worker(workerId):undefined
    workerOk=!!worker&&!worker.dismissed&&worker.coordinatorId===current.id&&this.b.store.latestDispatchFor(workerId!)?.id===capturedDispatch
   }
   if(live&&live.generation===generation&&saved.epoch===epoch&&!saved.paused&&workerOk)this.commitChanged(live,saved,config,batch)
  }
  this.emit(current.pane)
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
  try{outcome=await deliver(this.b,binding,decision,text,interrupt,epoch)}catch(error){console.warn('Monitor delivery failed',error)}
  if(!this.closed){
   const current=this.store.decision(decision.id)
   if(current&&current.action===decision.action)this.store.mark(decision.id,decision.action,outcome)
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
  if(!policy)return {enabled:false}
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
  if(!Number.isSafeInteger(value)||value<0)throw new Error('invalid monitor offset')
  return value
 }

 private publicConfig(config:Config):Config{
  const {keyEnv,endpoint,...rest}=config
  return {...rest}
 }

 private buildSnapshot(coordinatorId:string,binding:CoordinatorBinding|undefined,policy:Policy|undefined,offset:number,redactConfig:boolean,delivery?:string):Snapshot{
  const attached=!!binding?.connection
  const generation=attached&&binding?binding.generation:(policy?.generation??binding?.generation??0)
  const pane=binding?.pane??''
  const provider=binding?.provider??''
  const workers=binding?this.b.store.workersForCoordinator(coordinatorId,true).map(worker=>({id:worker.id,name:worker.name})):[]
  const state=!policy?'off':policy.paused?'paused':policy.error?'error':'active'
  const snapshot:Snapshot={
   coordinatorId,generation,pane,provider,workers,state,coverage:coverage(provider),
   usage:policy?policy.usage:zeroUsage(),history:this.store.history(coordinatorId,offset),
   pendingCount:this.store.pendingCount(coordinatorId,generation),
  }
  if(policy){
   snapshot.config=redactConfig?this.publicConfig(policy.config):policy.config
   if(policy.error)snapshot.error=policy.error
  }
  if(delivery)snapshot.delivery=delivery
  const calibration=this.store.calibration(coordinatorId)
  if(calibration!==undefined)snapshot.calibration=calibration
  return snapshot
 }

 snapshot(binding:CoordinatorBinding,offset=0):Snapshot{
  const page=this.pageOffset(offset)
  if(this.closed)throw new Error('monitor closed')
  const current=this.liveBinding(binding,false)
  if(!current)throw new Error('stale monitor generation')
  let policy=this.store.get(current.id)
  if(policy&&!current.readOnly&&policy.generation!==current.generation){
   if(policy.generation>current.generation)throw new Error('stale monitor generation')
   policy=this.syncPolicy(current,policy)
  }
  return this.buildSnapshot(current.id,current,policy,page,true)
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
   let policy=this.store.get(id)
   if(policy&&binding?.connection&&!binding.readOnly&&policy.generation<binding.generation)policy=this.syncPolicy(binding,policy)??policy
   return this.buildSnapshot(id,binding,policy,page,false)
  })
 }

 private requireDecision(id:string|undefined,coordinatorId:string):Decision{
  if(typeof id!=='string'||!id)throw new Error('decision id is required')
  const decision=this.store.decision(id)
  if(!decision)throw new Error('unknown monitor decision')
  if(decision.coordinatorId!==coordinatorId)throw new Error('decision belongs to another coordinator')
  return decision
 }

 private clearRuntime(id:string){
  const timer=this.timers.get(id)
  if(timer!==undefined){clearTimeout(timer);this.timers.delete(id)}
  this.abortReview(id)
  this.overrides.delete(id)
  this.checkpoints.delete(id)
  this.rerun.delete(id)
 }

 private cancelPendingWakes(id:string,decisionIds?:readonly string[]){
  if(cancelMonitorWakes(this.b,id,decisionIds)>0)this.emit(this.b.coordinators.byId(id)?.pane)
 }

 private cancelPendingDeliveries(id:string,decisionIds?:readonly string[]){
  if(cancelMonitorDeliveries(this.b,id,decisionIds)>0)this.emit(this.b.coordinators.byId(id)?.pane)
 }

 async action(a:Action):Promise<Snapshot>{
  if(this.closed)throw new Error('monitor closed')
  if(!a||typeof a!=='object')throw new Error('invalid monitor action')
  if(!ACTIONS.has(a.action))throw new Error('unknown monitor action')
  const kind=a.action
  const id=a.coordinatorId
  if(typeof id!=='string'||!id)throw new Error('coordinatorId is required')
  if(!Number.isSafeInteger(a.generation)||a.generation<1)throw new Error('invalid monitor generation')
  const binding=this.b.coordinators.byId(id)
  let policy=this.store.get(id)
  const attached=!!binding?.connection
  const expected=attached?binding!.generation:(policy?.generation??binding?.generation)
  if(expected!==undefined&&expected!==a.generation)throw new Error('stale monitor generation')
  const writable=attached&&!binding!.readOnly
  if(kind!=='dismiss'&&kind!=='disable'&&!writable)throw new Error('monitor action requires an attached controller')
  const finish=(delivery?:string)=>this.buildSnapshot(id,this.b.coordinators.byId(id)??binding,this.store.get(id),0,false,delivery)
  switch(kind){
   case 'configure':{
    const config=validateConfig(a.config)
    if(config.scope==='worker'){
     const worker=config.workerId?this.b.store.worker(config.workerId):undefined
     if(!worker||worker.dismissed||worker.coordinatorId!==id)throw new Error('worker does not belong to this coordinator')
    }
    const next:Policy={
     coordinatorId:id,config,paused:false,epoch:newEpoch(),usage:policy?.usage??zeroUsage(),
     revision:policy?.revision??0,generation:a.generation,project:binding?.cwd??policy?.project??'unknown',
    }
    this.clearRuntime(id)
    this.invalidateDecisions(id)
    this.store.save(next)
    this.emit(binding?.pane)
    return finish()
   }
   case 'pause':{
    if(!policy)throw new Error('monitor is not configured')
    const next:Policy={...policy,paused:true,epoch:newEpoch()}
    this.clearRuntime(id)
    this.store.save(next)
    this.invalidateDecisions(id)
    this.emit(binding?.pane)
    return finish()
   }
   case 'resume':{
    if(!policy)throw new Error('monitor is not configured')
    const next:Policy={...policy,paused:false,epoch:newEpoch(),error:undefined}
    this.store.save(next)
    this.emit(binding?.pane)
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
    if(!policy)throw new Error('monitor is not configured')
    if(policy.paused)throw new Error('monitor is paused')
    if(!writable)throw new Error('monitor action requires an attached controller')
    await this.performReview(binding!,true)
    return finish()
   }
   case 'dismiss':{
    const decision=this.requireDecision(a.id,id)
    if(!this.store.mark(decision.id,decision.action,'dismissed'))throw new Error('monitor decision is already final')
    this.cancelPendingWakes(id,[decision.id])
    this.cancelPendingDeliveries(id,[decision.id])
    this.emit(binding?.pane)
    return finish()
   }
   case 'send':{
    if(!writable)throw new Error('monitor action requires an attached controller')
    if(!policy)throw new Error('monitor is not configured')
    if(policy.paused)throw new Error('monitor is paused')
    const text=typeof a.text==='string'?a.text.trim():''
    if(!text)throw new Error('send requires text')
    const decision=this.requireDecision(a.id,id)
    if(decision.generation!==binding!.generation)throw new Error('stale monitor decision')
    if(decision.action!=='pending')throw new Error('monitor decision is not actionable')
    if(!this.decisionCurrent(decision,false)){
     this.store.mark(decision.id,'pending','unavailable')
     this.emit(binding?.pane)
     return finish('unavailable')
    }
    if(!this.store.mark(decision.id,'pending','sending'))throw new Error('monitor decision is not actionable')
    let outcome='unavailable'
    try{outcome=await deliver(this.b,binding!,decision,text,false,policy.epoch)}catch(error){this.store.mark(decision.id,'sending','unavailable');throw error}
    this.store.mark(decision.id,'sending',outcome)
    this.emit(binding?.pane)
    return finish(outcome)
   }
   case 'override':{
    if(a.confirmed!==true)throw new Error('override requires confirmation')
    if(!writable)throw new Error('monitor action requires an attached controller')
    if(!policy)throw new Error('monitor is not configured')
    if(policy.paused)throw new Error('monitor is paused')
    if(!a.id)throw new Error('override requires a blocked decision id')
    const decision=this.requireDecision(a.id,id)
    if(decision.action!=='blocked')throw new Error('override requires a blocked decision')
    if(decision.generation!==binding!.generation)throw new Error('stale monitor decision')
    if(!this.store.mark(decision.id,'blocked','overridden'))throw new Error('monitor decision is already final')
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
    if(!writable)throw new Error('monitor action requires an attached controller')
    if(!policy)throw new Error('monitor is not configured')
    if(policy.paused)throw new Error('monitor is paused')
    const decision=this.requireDecision(a.id,id)
    if(!decision.workerId)throw new Error('interrupt requires a worker decision')
    if(decision.generation!==binding!.generation)throw new Error('stale monitor decision')
    if(decision.action!=='pending')throw new Error('monitor decision is not actionable')
    if(!this.decisionCurrent(decision,true)){
     this.store.mark(decision.id,'pending','unavailable')
     this.emit(binding?.pane)
     return finish('unavailable')
    }
    if(!this.store.mark(decision.id,'pending','interrupting'))throw new Error('monitor decision is not actionable')
    const text=typeof a.text==='string'&&a.text.trim()?a.text.trim():'Interrupted by user request.'
    let outcome='unavailable'
    try{outcome=await deliver(this.b,binding!,decision,text,true,policy.epoch)}catch(error){this.store.mark(decision.id,'interrupting','unavailable');throw error}
    this.store.mark(decision.id,'interrupting',outcome)
    this.emit(binding?.pane)
    return finish(outcome)
   }
  }
  throw new Error('unknown monitor action')
 }

 close():void{
  if(this.closed)return
  this.closed=true
  for(const timer of this.timers.values())clearTimeout(timer)
  this.timers.clear()
  for(const controller of this.inflight.values())controller.abort()
  this.inflight.clear()
  this.running.clear()
  this.rerun.clear()
  this.checkpoints.clear()
  this.overrides.clear()
  for(const policy of this.store.list()){
   cancelMonitorWakes(this.b,policy.coordinatorId)
   cancelMonitorDeliveries(this.b,policy.coordinatorId)
  }
 }
}
