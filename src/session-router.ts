import type {Broker} from './broker'
import type {Coordinators} from './coordinators'
import {questionMail,questionSuffix,type WakeRow} from './db'
import {normalizePermissionMode,now,type CoordinatorBinding,type NormalizedPermissionMode,type WakeRecord} from './types'
import {isAutomaticOverseerWake,isOverseerWake} from './overseer-delivery'

type Attachment=Parameters<Coordinators['attach']>[0]&{mode?:NormalizedPermissionMode;acpWakes?:boolean}
type Actor={pane:string;connection:string;generation?:number}
type StreamKind='tray'|'omp'
type Streams={connection:string;tray:number;omp:number;timer?:ReturnType<typeof setTimeout>}
type TargetWaiter=(result:CoordinatorBinding|Error)=>void
type Delivery={ids:Set<string>;added:number}
const detachGraceMs=5000
const targetTimeoutMs=5000

class RouteError extends Error{
 constructor(message:string,readonly status:number){super(message)}
}
function field(value:unknown,name:string,allowEmpty=false){
 if(typeof value!=='string'||(!allowEmpty&&!value))throw new RouteError(`${name} is required`,400)
 return value
}
function generation(value:unknown){
 if(typeof value!=='number'||!Number.isSafeInteger(value)||value<1)throw new RouteError('invalid coordinator generation',400)
 return value
}

export class SessionRouter{
 private streams=new Map<string,Streams>()
 private acpWakeConnections=new Set<string>()
 private sent=new Map<number,Delivery>()
 private targets=new Map<string,TargetWaiter>()
 private closed=false
 constructor(private b:Broker){}
 private acpWakeKey(pane:string,connection:string){return pane+'\0'+connection}
 acpWakes(binding:CoordinatorBinding){return binding.provider!=='omp'&&!binding.readOnly&&this.acpWakeConnections.has(this.acpWakeKey(binding.pane,binding.connection))}
 acpWakesRequested(binding:CoordinatorBinding){return binding.provider!=='omp'&&this.acpWakeConnections.has(this.acpWakeKey(binding.pane,binding.connection))}
 enableAcpWakes(binding:CoordinatorBinding){
  if(binding.provider!=='omp'&&!binding.readOnly)this.acpWakeConnections.add(this.acpWakeKey(binding.pane,binding.connection))
 }

 attach(input:Attachment):CoordinatorBinding{
  if(this.closed)throw new Error('broker stopped')
  const coordinators=this.b.coordinators,previous=coordinators.current(input.pane)
  let incumbent:CoordinatorBinding|undefined
  if(input.takeover){
   if(!previous?.readOnly||previous.connection!==input.connection||previous.provider!==input.provider.trim().toLowerCase()||previous.sessionId!==(input.sessionId||undefined))
    throw new Error('takeover requires the current coordinator viewer')
   incumbent=coordinators.byId(previous.id)
  }
  const binding=coordinators.attach(input)
  if(incumbent?.connection&&incumbent.pane!==binding.pane)this.changed(incumbent,coordinators.current(incumbent.pane))
  const routeChanged=previous?.generation!==binding.generation
  if(routeChanged)this.changed(previous,binding)
  else if(previous?.cwd!==binding.cwd)this.b.emitTray(binding.pane)
  const wasOpted=!!previous&&this.acpWakes(previous)
  const willOpted=input.acpWakes===undefined?wasOpted:!!input.acpWakes&&binding.provider!=='omp'
  const optInChanged=!routeChanged&&!!previous&&!previous.readOnly&&input.acpWakes!==undefined&&wasOpted!==willOpted
  if(optInChanged)this.cancelPending(previous)
  const key=this.acpWakeKey(binding.pane,binding.connection)
  for(const existing of [...this.acpWakeConnections])if(existing!==key&&existing.startsWith(binding.pane+'\0'))this.acpWakeConnections.delete(existing)
  if(input.acpWakes!==undefined){
   if(willOpted)this.acpWakeConnections.add(key)
   else this.acpWakeConnections.delete(key)
  }
  if(!binding.readOnly){
   const mode=input.mode??this.b.coordinators.modeOf(binding.id)
   if(input.mode)this.b.coordinators.setMode(binding.id,input.mode)
   if(mode)this.b.paneModes.set(binding.pane,mode)
   const model=binding.model??this.b.paneModels.get(binding.pane)
   let modelChanged=previous?.model!==binding.model
   if(binding.model){
    if(this.b.paneModels.get(binding.pane)!==binding.model)modelChanged=true
    this.b.paneModels.set(binding.pane,binding.model)
   }else if(model){
    if(this.b.coordinators.setModel(binding.id,model))modelChanged=true
    binding.model=model
   }
   if(!routeChanged&&modelChanged)this.b.notifyStatus()
  }
  if((routeChanged||optInChanged)&&!binding.readOnly)this.redrive(binding)
  this.targets.get(binding.pane)?.(binding)
  return binding
 }

 adopt(ev:Record<string,unknown>,destination:unknown):boolean{
  if(this.closed)throw new RouteError('broker stopped',409)
  const windowKey=field(destination,'windowKey',true)
  const previous=this.b.coordinators.adopt({
   pane:field(ev.pane,'pane'),coordinatorId:field(ev.coordinatorId,'coordinatorId'),
   generation:generation(ev.generation),previousWindowKey:field(ev.previousWindowKey,'previousWindowKey',true),
  },windowKey)
  if(!previous)return false
  if(previous.windowKey===windowKey)return true
  const windowMail=!previous.readOnly&&previous.provider!=='omp'
  if(windowMail&&!this.acpWakes(previous))this.cancelPending(previous)
  this.b.emitTray(previous.pane)
  if(windowMail&&!this.acpWakes(previous))this.redrive({...previous,windowKey})
  return true
 }

 transfer(sourceId:string,targetId:string,brief:boolean,workerIds?:readonly string[]):string[]{
  if(this.closed)throw new Error('broker stopped')
  const source=this.b.coordinators.byId(sourceId),target=this.b.coordinators.byId(targetId)
  if(!target?.connection)throw new Error('transfer target is not attached')
  const moved=this.b.coordinators.transfer(sourceId,targetId,workerIds)
  if(!moved.workerIds.length&&!moved.wakes.length){
   if(brief)throw new Error('coordinator has no work left to attach')
   return moved.workerIds
  }
  this.notifyTransfer(source,target,moved,brief)
  return moved.workerIds
 }

 notifyTransfer(source:CoordinatorBinding|undefined,target:CoordinatorBinding,moved:{workerIds:string[];wakes:WakeRow[]},brief=false){
  if(!moved.workerIds.length&&!moved.wakes.length)return
  if(source?.connection)for(const wake of moved.wakes)this.cancel(source,wake.id)
  this.b.reconcileTransfer(source,target,moved.workerIds)
  for(const binding of [...(source?this.viewers(source.id):[]),...this.viewers(target.id)])this.b.emitTray(binding.pane)
  this.redrive(target,new Set(moved.workerIds),moved.wakes)
  if(brief&&moved.workerIds.length){
   const count=moved.workerIds.length
   const preview=moved.workerIds.slice(0,4).map(id=>{
    const {name,status,task}=this.b.store.worker(id)!
    return `- ${id} (${status}, ${name.slice(0,24).replace(/\s+/g,' ').trim()}): ${task.slice(0,96).replace(/\s+/g,' ').trim()}`
   })
   const more=count>preview.length?`\n… and ${count-preview.length} more.`:''
   this.b.queueWake(target.pane,'wake_coordinator',`Attached ${count} worker${count===1?'':'s'}:\n${preview.join('\n')}${more}\nUse list_agents to see current work.`,moved.workerIds[0])
  }
 }

 detach(input:{pane:string;connection:string;generation:number}):boolean{
  return this.disconnect(input,false)
 }

 current(req:Request,write:boolean):CoordinatorBinding|undefined{
  const url=new URL(req.url)
  const scoped=url.pathname==='/tray/stream'||url.pathname==='/omp/stream'||url.pathname==='/api/coordinators/current'
  const value=(name:string)=>{
   const header=req.headers.get(`x-tern-${name}`),query=scoped?url.searchParams.get(name):null
   if(header!==null&&query!==null&&header!==query)throw new RouteError(`conflicting coordinator ${name}`,400)
   return header??query
  }
  const connection=value('connection')
  if(connection===null)return undefined
  const pane=field(value('pane'),'pane'),stamp=value('generation')
  const actor={pane,connection:field(connection,'connection'),generation:stamp===null?undefined:generation(/^\d+$/.test(stamp)?Number(stamp):NaN)}
  const binding=this.actor(actor,write)
  const windowKey=scoped?url.searchParams.get('windowKey'):null
  if(windowKey!==null&&windowKey!==binding.windowKey)throw new RouteError('stale coordinator window',409)
  return binding
 }

 guardWorker(binding:CoordinatorBinding|undefined,workerId:string):void{
  const worker=this.b.store.worker(workerId)
  if(!worker)return
  if(binding)this.actor(binding,false)
  if((worker.coordinatorId??undefined)!==binding?.id)throw new RouteError('worker belongs to another coordinator',403)
 }

 async handle(req:Request,path:string):Promise<Response>{
  try{
   if(path==='/api/coordinators/wake-check'){
    if(req.method!=='POST')throw new RouteError('not found',404)
    const input=await req.json().catch(()=>null)
    if(!input||typeof input!=='object'||Array.isArray(input))throw new RouteError('expected a JSON object',400)
    const ids=input.wake_ids
    if(!Array.isArray(ids)||ids.some(id=>typeof id!=='string'||!id))throw new RouteError('invalid wake ids',400)
    const binding=this.current(req,true)
    if(!binding)throw new RouteError('coordinator attachment is required',400)
    const pending=new Set(this.b.store.pendingWakesForCoordinator(binding.id).map(wake=>wake.id))
    const seen=new Set<string>(),out:string[]=[]
    for(const id of ids)if(pending.has(id)&&!seen.has(id)){seen.add(id);out.push(id)}
    return Response.json({pending:out})
   }
   if(path==='/api/coordinators/current'&&req.method==='GET'){
    const binding=this.current(req,false)
    if(!binding)throw new RouteError('pane and connection are required',400)
    return Response.json(binding)
   }
   const registering=path==='/api/coordinators/attach'||path==='/api/coordinators/register'
   if(req.method==='POST'&&(registering||path==='/api/coordinators/detach'||path==='/api/coordinators/validate')){
    const input=await req.json().catch(()=>null)
    if(!input||typeof input!=='object'||Array.isArray(input))throw new RouteError('expected a JSON object',400)
    const pane=field(input.pane,'pane')
    if(path==='/api/coordinators/validate'){
     const id=field(input.coordinatorId,'coordinatorId'),stamp=generation(input.generation)
     const windowKey=input.windowKey===undefined?undefined:field(input.windowKey,'windowKey',true)
     const active=this.b.coordinators.current(pane)
     return Response.json({ok:!!active&&!active.readOnly&&active.id===id&&active.generation===stamp&&(windowKey===undefined||windowKey===active.windowKey)})
    }
    const connection=field(input.connection,'connection')
    if(path==='/api/coordinators/detach'){
     if(input.retire!==undefined&&typeof input.retire!=='boolean')throw new RouteError('invalid retire flag',400)
     return Response.json({ok:this.disconnect({pane,connection,generation:generation(input.generation)},input.retire===true)})
    }
    if('takeover' in input)throw new RouteError('takeover requires an explicit widget action',403)
    const provider=field(input.provider,'provider'),windowKey=field(input.windowKey,'windowKey',true)
    const sessionId=input.sessionId===undefined?undefined:field(input.sessionId,'sessionId',true)
    const cwd=input.cwd===undefined?undefined:field(input.cwd,'cwd',true)
    const model=input.model===undefined?undefined:field(input.model,'model',true).trim()||undefined
    let mode:NormalizedPermissionMode|undefined
    if(input.mode!==undefined){
     mode=normalizePermissionMode(input.mode)
     if(!mode)throw new RouteError('invalid permission mode',400)
    }
    let acpWakes:boolean|undefined
    if(input.acpWakes!==undefined){
     if(typeof input.acpWakes!=='boolean')throw new RouteError('invalid acpWakes flag',400)
     acpWakes=input.acpWakes
    }
    const stamp=req.headers.get('x-tern-generation')
    if(stamp!==null)this.actor({pane,connection,generation:generation(/^\d+$/.test(stamp)?Number(stamp):NaN)},false)
    if(input.provisionalOnly!==undefined&&input.provisionalOnly!==false){
     if(input.provisionalOnly!==true||sessionId||provider.trim().toLowerCase()!=='omp')throw new RouteError('invalid provisional attachment',400)
     const existing=this.b.coordinators.current(pane)
     if(existing){
      if(existing.connection!==connection)throw new RouteError('stale coordinator attachment',409)
      if(mode&&!existing.readOnly){
       this.b.coordinators.setMode(existing.id,mode)
       this.b.paneModes.set(existing.pane,mode)
      }
      if(model&&!existing.readOnly){
       const prevPane=this.b.paneModels.get(existing.pane)
       this.b.paneModels.set(existing.pane,model)
       const changed=this.b.coordinators.setModel(existing.id,model)
       if(changed||prevPane!==model)this.b.notifyStatus()
       existing.model=model
      }
      return Response.json(existing)
     }
    }
    return Response.json(this.attach({pane,connection,provider,windowKey,sessionId,cwd,mode,model,acpWakes}))
   }
   return Response.json({error:'not found'},{status:404})
  }catch(error){
   const status=error instanceof RouteError?error.status:409
   return Response.json({error:error instanceof Error?error.message:'coordinator request failed'},{status:path==='/api/coordinators/current'&&status===409?404:status})
  }
 }

 watch(binding:CoordinatorBinding,kind:StreamKind):()=>void{
  if(this.closed)throw new Error('broker stopped')
  this.actor(binding,false)
  const stream:Streams=this.streams.get(binding.pane)??{connection:binding.connection,tray:0,omp:0}
  this.streams.set(binding.pane,stream)
  clearTimeout(stream.timer);stream.timer=undefined
  stream[kind]++
  let disposed=false
  return ()=>{
   if(disposed)return
   disposed=true
   if(this.streams.get(binding.pane)!==stream)return
   stream[kind]--
   const active=this.b.coordinators.current(binding.pane)
   if(active?.connection===stream.connection)this.arm(active,stream)
  }
 }

 close():void{
  this.closed=true
  for(const stream of this.streams.values())clearTimeout(stream.timer)
  this.streams.clear()
  this.acpWakeConnections.clear()
  this.sent.clear()
  for(const waiter of this.targets.values())waiter(new Error('broker stopped'))
 }

 viewers(coordinatorId:string):CoordinatorBinding[]{
  return this.b.coordinators.bindingsFor(coordinatorId)
 }

 wake(wake:WakeRecord):void{
  if(this.closed||!wake.coordinatorId)return
  const pending=this.b.store.pendingWake(wake.id)
  if(!pending?.coordinatorId)return
  const active=this.b.coordinators.byId(pending.coordinatorId)
  if(active?.connection)this.deliver(active,pending)
 }

 stamped(wake:WakeRow):WakeRow & {generation?:number;steer?:boolean}{
  if(!wake.coordinatorId||wake.status!=='pending')return wake
  const active=this.b.coordinators.byId(wake.coordinatorId)
  if(!active?.connection||active.pane!==wake.pane||active.windowKey!==wake.windowKey)return wake
  return this.stamp(active,wake,this.acpWakes(active))
 }

 async waitForTarget(pane:string,provider:string):Promise<CoordinatorBinding>{
  if(this.closed)throw new Error('broker stopped')
  const expected=provider.trim().toLowerCase()
  const target=(binding:CoordinatorBinding)=>binding.provider===expected&&!binding.readOnly
   ?binding:new Error('handoff target is not the expected coordinator controller')
  const existing=this.b.coordinators.current(pane)
  if(existing){
   const result=target(existing)
   if(result instanceof Error)throw result
   return result
  }
  if(this.targets.has(pane))throw new Error('already waiting for this handoff target')
  const {promise,resolve,reject}=Promise.withResolvers<CoordinatorBinding>()
  const finish:TargetWaiter=result=>{
   clearTimeout(timer);this.targets.delete(pane)
   const checked=result instanceof Error?result:target(result)
   if(checked instanceof Error)reject(checked)
   else resolve(checked)
  }
  const timer=setTimeout(()=>finish(new Error('handoff target attachment timed out')),targetTimeoutMs)
  this.targets.set(pane,finish)
  return promise
 }

 private actor({pane,connection,generation}:Actor,write:boolean):CoordinatorBinding{
  const binding=this.b.coordinators.current(pane)
  if(!binding||binding.connection!==connection||(generation!==undefined&&binding.generation!==generation))throw new RouteError('stale coordinator attachment',409)
  if(write&&binding.readOnly)throw new RouteError('coordinator attachment is read-only',403)
  return binding
 }

 private disconnect(input:{pane:string;connection:string;generation:number},retire:boolean){
  const previous=this.b.coordinators.current(input.pane)
  if(!previous||!this.b.coordinators.detach(input,retire))return false
  this.changed(previous,undefined)
  if(retire)this.acpWakeConnections.delete(this.acpWakeKey(previous.pane,previous.connection))
  return true
 }

 private cancelPending(previous:CoordinatorBinding){
  for(const wake of this.b.store.pendingWakesForCoordinator(previous.id)){
   if(isOverseerWake(wake))this.b.store.markWakeForCoordinator(previous.id,wake.id,'cancelled')
   this.cancel(previous,wake.id)
  }
  this.sent.delete(previous.generation)
 }

 cancelOverseerWakes(coordinatorId:string,decisionIds?:readonly string[]):number{
  if(this.closed)return 0
  const filter=decisionIds?new Set(decisionIds.map(id=>id.startsWith('overseer:')?id:`overseer:${id}`)):undefined
  const pending=this.b.store.pendingWakesForCoordinator(coordinatorId).filter(wake=>isOverseerWake(wake)&&(!filter||filter.has(wake.id)))
  if(!pending.length)return 0
  const binding=this.b.coordinators.byId(coordinatorId)
  let cancelled=0
  for(const wake of pending){
   if(!this.b.store.markWakeForCoordinator(coordinatorId,wake.id,'cancelled'))continue
   cancelled++
   if(binding?.connection)this.cancel(binding,wake.id)
   for(const delivery of this.sent.values())delivery.ids.delete(wake.id)
  }
  if(cancelled)this.b.notifyStatus()
  return cancelled
 }

 private changed(previous:CoordinatorBinding|undefined,next:CoordinatorBinding|undefined){
  const pane=(next??previous)!.pane
  if(previous&&!previous.readOnly){
   this.cancelPending(previous)
   this.b.detachOverseer(previous.id)
  }
  if(previous)this.b.cancelRemoteApprovals(previous)
  const stream=this.streams.get(pane)
  clearTimeout(stream?.timer)
  if(next){
   const active:Streams=stream?.connection===next.connection?stream:{connection:next.connection,tray:0,omp:0}
   active.timer=undefined
   this.streams.set(pane,active)
   this.arm(next,active)
  }else this.streams.delete(pane)
  this.b.paneModes.delete(pane)
  this.b.emitTray(pane)
 }

 private arm(binding:CoordinatorBinding,stream:Streams){
  if(stream.tray||stream.omp||stream.timer)return
  stream.timer=setTimeout(()=>{
   stream.timer=undefined
   if(this.streams.get(binding.pane)===stream&&!stream.tray&&!stream.omp)this.detach(binding)
  },detachGraceMs)
  stream.timer.unref()
 }

 private cancel(binding:CoordinatorBinding,id:string){
  this.sent.get(binding.generation)?.ids.delete(id)
  const event={type:'cancel_wake',wake:{id,pane:binding.pane,coordinatorId:binding.id,generation:binding.generation}}
  if(binding.provider==='omp')this.b.emitMap(this.b.ompSubs,binding.pane,event)
  else if(this.acpWakes(binding))this.b.emitMap(this.b.traySubs,binding.pane,event)
  else this.b.emitMap(this.b.winSubs,binding.windowKey,event)
 }

 private redrive(binding:CoordinatorBinding,workers?:Set<string>,moved?:WakeRow[]){
  const {store}=this.b
  const questions=store.pendingQuestionsForCoordinator(binding.id).filter(q=>{
   if(workers&&!workers.has(q.workerId))return false
   if(this.b.questions.has(q.id))return true
   if(store.dispatch(q.dispatchId)?.status!=='done'&&store.worker(q.workerId)?.status!=='done')return true
   store.cancelQuestionAndWakes(q)
   return false
  })
  let dropped=false
  const pending=(moved?moved.filter(wake=>store.pendingWake(wake.id)):store.pendingWakesForCoordinator(binding.id)).filter(wake=>{
   if(!isOverseerWake(wake))return true
   store.markWakeForCoordinator(binding.id,wake.id,'cancelled')
   dropped=true
   return false
  })
  for(const wake of pending)this.deliver(binding,moved?{...wake,pane:binding.pane,windowKey:binding.windowKey,coordinatorId:binding.id}:wake)
  for(const q of questions){
   if(pending.some(wake=>wake.workerId===q.workerId&&questionMail(wake,q.id)))continue
   const choices=q.options?.length?' Options: '+q.options.join(', ')+'.':''
   this.b.queueWake(binding.pane,'wake_coordinator',`Worker ${q.workerId} asks: ${q.question.slice(0,500)}${choices}${questionSuffix(q.id)}`,q.workerId,{questionId:q.id,dispatchId:q.dispatchId})
  }
  if(dropped)this.b.notifyStatus()
 }

 private note(binding:CoordinatorBinding,id:string){
  let delivery=this.sent.get(binding.generation)
  if(!delivery)this.sent.set(binding.generation,delivery={ids:new Set(),added:0})
  if(delivery.ids.has(id))return
  delivery.ids.add(id)
  if(++delivery.added===64){
   const pending=new Set(this.b.store.pendingWakesForCoordinator(binding.id).map(wake=>wake.id))
   for(const id of delivery.ids)if(!pending.has(id))delivery.ids.delete(id)
   delivery.added=0
  }
 }

 private stamp(binding:CoordinatorBinding,wake:WakeRow,tray:boolean){
  this.note(binding,wake.id)
  return {...wake,pane:binding.pane,windowKey:binding.windowKey,generation:binding.generation,
   ...tray&&isAutomaticOverseerWake(this.b,binding,wake)&&{steer:true}}
 }

 private deliver(binding:CoordinatorBinding,wake:WakeRow){
  if(this.sent.get(binding.generation)?.ids.has(wake.id))return
  const direct=binding.provider==='omp',tray=!direct&&this.acpWakes(binding)
  if(direct){
   if(!this.streams.get(binding.pane)?.omp||!this.b.ompSubs.get(binding.pane)?.size)return
  }else if(tray){
   if(!this.b.traySubs.get(binding.pane)?.size)return
  }else if(!this.b.winSubs.get(binding.windowKey)?.size)return
  const stamped=this.stamp(binding,wake,tray)
  if(direct){
   const worker=wake.workerId?this.b.store.worker(wake.workerId):undefined
   this.b.emitMap(this.b.ompSubs,binding.pane,{type:'wake_coordinator',wake:stamped,worker:worker&&{
    id:worker.id,name:worker.name,agent:worker.agent,model:worker.executedModel??worker.model,effort:worker.executedEffort??worker.effort,
    status:worker.status,elapsedMs:(worker.settledAt??now())-(worker.startedAt??worker.createdAt),toolCount:worker.toolCount,summary:worker.summary??worker.error,
   }})
  }else if(tray)this.b.emitMap(this.b.traySubs,binding.pane,{type:'wake_coordinator',wake:stamped})
  else this.b.emitMap(this.b.winSubs,binding.windowKey,{type:'wake_coordinator',wake:stamped})
 }
}
