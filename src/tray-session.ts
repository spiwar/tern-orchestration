import {setTimeout as sleep} from 'node:timers/promises'
import {normalizePermissionMode,type CoordinatorBinding,type NativeAgent,type NormalizedPermissionMode,type PermissionMode,type TrayWorkerSnapshot,type WorkerPeerMessage} from './types'
import type {Action,Snapshot} from './overseer-types'
import type {Decision} from './remote-policy'
import type {RemoteApproval} from './remote-wire'

type Route={pane:string;windowKey:string;connection:string;provider?:string}
type Endpoint={url:string;token:string;hostToken?:string}
type TrayWake={id?:string;pane?:string;coordinatorId?:string;generation?:number;text?:string}
type TrayMessage={type:string;workers?:TrayWorkerSnapshot[];binding?:CoordinatorBinding;workerId?:string;requestId?:string;wakes?:TrayWake[];wake?:TrayWake;overseer?:Snapshot|null|boolean;remoteApproval?:RemoteApproval|null;coordinatorId?:string;message?:WorkerPeerMessage}
export type OverseerActionResult={ok:true;snapshot?:Snapshot;delivery?:string}|{ok:false;error:string;stale?:boolean}

function overseerDelivery(snapshot:Snapshot|undefined,id?:string){
 const direct=typeof snapshot?.delivery==='string'?snapshot.delivery.trim():''
 if(direct==='queued'||direct==='injected'||direct==='interrupted'||direct==='unavailable')return direct
 if(!snapshot||!id)return
 const action=(snapshot.history??[]).find(item=>item?.id===id)?.action
 return action==='queued'||action==='injected'||action==='interrupted'||action==='unavailable'?action:undefined
}

class TrayBindingError extends Error{}

function unavailable(operation:string,status:number){
 const Failure=status===403||status===409?TrayBindingError:Error
 return new Failure(`${operation} (${status})`)
}

export class TraySession{
 private target={sessionId:undefined as string|undefined,controller:new AbortController()}
 private scope=new AbortController()
 private stream?:AbortController
 private hasTray=false
 private expiry?:ReturnType<typeof setTimeout>
 private endpoint?:Endpoint
 private binding?:CoordinatorBinding
 private mode?:NormalizedPermissionMode
 private model?:string
 private ompRegistered=false
 private nativeAgents?:NativeAgent[]
 private publishing=false
 private listening?:Promise<void>
 private closing?:Promise<void>
 private ordered=Promise.resolve<Response|undefined>(undefined)
 private overseer?:Snapshot
 private overseerKey=''
 private overseerBusy=false
 private overseerQueued=false
 private overseerGeneration=0
 private overseerVersion=0
 private overseerActionSeq=0
 private overseerAppliedSeq=0
 private overseerActions=new Map<string,Promise<OverseerActionResult>>()
 private remoteApproval?:RemoteApproval

 constructor(private route:Route,private broker:()=>Promise<Endpoint>,private cwd:()=>string,
  private reset:(transcript:boolean)=>void,private event:(message:TrayMessage)=>void,private onError:(error:unknown)=>void,
  private reconnectGraceMs=9000){}

 private get managed(){return !!(this.route.pane&&this.route.provider)}
 private get acpWakes(){return this.managed&&this.route.provider!=='omp'}
 get readOnly(){return this.managed&&(!this.binding||this.scope.signal.aborted||this.binding.readOnly)}

 setMode(mode:PermissionMode|undefined){
  const normalized=mode===undefined?undefined:normalizePermissionMode(mode)
  if(mode!==undefined&&!normalized)return
  this.mode=normalized
  if(normalized&&this.route.pane)void this.request(`/api/panes/${encodeURIComponent(this.route.pane)}/mode`,{mode:normalized},true)
 }

 setModel(model:string|undefined){
  const normalized=model?.trim()||undefined
  if(normalized===this.model)return
  this.model=normalized
  if(normalized&&this.route.pane)void this.request(`/api/panes/${encodeURIComponent(this.route.pane)}/model`,{model:normalized},true)
 }

 setNativeAgents(agents:NativeAgent[]){
  this.nativeAgents=agents
  void this.publishNativeAgents()
 }

 private async publishNativeAgents(){
  if(this.publishing||!this.nativeAgents||this.binding?.provider!=='omp'||this.readOnly||this.closing)return
  this.publishing=true
  const {signal}=this.scope,path=`/api/panes/${encodeURIComponent(this.route.pane)}/native-agents`
  let delay=250
  try{
   while(!signal.aborted&&this.nativeAgents){
    const agents:NativeAgent[]=this.nativeAgents
    const result=await this.sendRequest(path,{agents},false,true)
    if(signal.aborted)return
    if(result?.ok||result&&result.status<500&&result.status!==408&&result.status!==429){
     if(this.nativeAgents===agents)return
     delay=250
    }else{
     await sleep(delay,undefined,{signal,ref:false}).catch(()=>{})
     delay=Math.min(delay*2,2000)
    }
   }
  }finally{
   this.publishing=false
   if(signal!==this.scope.signal)void this.publishNativeAgents()
  }
 }

 switchTo(sessionId:string|undefined){
  if(this.closing||sessionId===this.target.sessionId)return
  this.target.controller.abort()
  this.target={sessionId,controller:new AbortController()}
  this.binding=undefined
  this.nativeAgents=undefined
  this.clear(true)
 }

 private abortRequests(){
  this.scope.abort()
  this.ordered=Promise.resolve(undefined)
 }

 private cancelExpiry(){
  clearTimeout(this.expiry)
  this.expiry=undefined
 }

 private clear(transcript:boolean){
  this.cancelExpiry()
  this.hasTray=false
  this.clearOverseerState()
  this.clearRemoteApproval()
  this.abortRequests()
  this.reset(transcript)
 }
 private clearRemoteApproval(){
  if(!this.remoteApproval)return
  this.remoteApproval=undefined
  this.event({type:'update',remoteApproval:null})
 }
 private trustedStream(endpoint:Endpoint,binding=this.binding){
  return !!(this.managed&&binding&&typeof endpoint.hostToken==='string'&&endpoint.hostToken)
 }
 private bindingHeaders(binding:CoordinatorBinding){
  return {'x-tern-pane':this.route.pane,'x-tern-connection':this.route.connection,'x-tern-generation':String(binding.generation)}
 }

 private accept(binding:CoordinatorBinding){
  if(binding.pane!==this.route.pane||binding.connection!==this.route.connection||binding.provider!==this.route.provider)
   throw new TrayBindingError('unexpected tray binding')
  const old=this.binding
  if(old&&(old.id!==binding.id||old.sessionId!==binding.sessionId||old.generation!==binding.generation||old.readOnly!==binding.readOnly)){
   if(old.sessionId&&old.sessionId!==binding.sessionId)this.nativeAgents=undefined
   this.clear(old.sessionId!==binding.sessionId||old.id!==binding.id)
  }else if(old&&old.connection!==binding.connection)this.clearOverseerState()
  if(this.scope.signal.aborted)this.scope=new AbortController()
  if(binding.windowKey!==this.route.windowKey)this.route={...this.route,windowKey:binding.windowKey}
  this.binding=binding
 }
 private bindingCurrent(binding:CoordinatorBinding){
  const current=this.binding
  return !!current&&current.id===binding.id&&current.pane===binding.pane&&current.connection===binding.connection&&
   current.sessionId===binding.sessionId&&current.generation===binding.generation
 }
 private clearOverseerState(emit=true){
  const had=!!this.overseer||!!this.overseerKey
  this.overseerGeneration++
  this.overseerVersion++
  this.overseer=undefined
  this.overseerKey=''
  this.overseerBusy=false
  this.overseerQueued=false
  this.overseerActions.clear()
  if(had&&emit)this.event({type:'overseer',overseer:null})
 }
 private emitOverseer(snapshot?:Snapshot){
  const key=snapshot?JSON.stringify(snapshot):''
  if(key===this.overseerKey)return
  this.overseerVersion++
  this.overseerKey=key
  this.overseer=snapshot
  this.event({type:'overseer',overseer:snapshot??null})
 }
 private scheduleOverseerRefresh(endpoint:Endpoint,signal:AbortSignal){
  if(!this.managed||!this.binding||this.closing||signal.aborted)return
  void this.refreshOverseer(endpoint,signal)
 }
 private async refreshOverseer(endpoint:Endpoint,signal:AbortSignal){
  const binding=this.binding
  if(!this.managed||!binding||this.closing||signal.aborted)return
  if(this.overseerBusy){this.overseerQueued=true;return}
  const generation=this.overseerGeneration
  const version=this.overseerVersion
  const fresh=()=>!signal.aborted&&!this.closing&&generation===this.overseerGeneration&&version===this.overseerVersion&&this.bindingCurrent(binding)
  this.overseerBusy=true
  try{
   const headers=this.headers(endpoint,binding)
   const statusResponse=await fetch(endpoint.url+'/api/overseer/status',{headers,signal:AbortSignal.any([signal,AbortSignal.timeout(2000)])}).catch(()=>undefined)
   if(!fresh())return
   if(!statusResponse||!statusResponse.ok){
    if(statusResponse&&[401,403,409].includes(statusResponse.status))this.clearOverseerState()
    return
   }
   const status=await statusResponse.json().catch(()=>undefined) as {enabled?:boolean;mode?:string}|undefined
   if(!fresh())return
   if(status?.enabled!==true&&!status?.mode){this.emitOverseer(undefined);return}
   const currentResponse=await fetch(endpoint.url+'/api/overseer/current',{headers,signal:AbortSignal.any([signal,AbortSignal.timeout(2000)])}).catch(()=>undefined)
   if(!fresh())return
   if(!currentResponse||!currentResponse.ok){
    if(currentResponse&&[401,403,409].includes(currentResponse.status))this.clearOverseerState()
    return
   }
   const snapshot=await currentResponse.json().catch(()=>undefined) as Snapshot|undefined
   if(!fresh())return
   if(!snapshot||snapshot.coordinatorId!==binding.id||snapshot.generation!==binding.generation)return
   this.emitOverseer(snapshot)
  }finally{
   if(generation===this.overseerGeneration)this.overseerBusy=false
   if(this.overseerQueued&&!signal.aborted&&!this.closing&&generation===this.overseerGeneration){
    this.overseerQueued=false
    this.scheduleOverseerRefresh(endpoint,signal)
   }
  }
 }
 overseerAction(action:'pause'|'resume'|'review'|'dismiss'|'send',input?:{id?:string;text?:string}){
  const endpoint=this.endpoint,binding=this.binding,snapshot=this.overseer
  if(!this.managed||!endpoint||!binding||!snapshot||binding.readOnly||this.closing||this.scope.signal.aborted)return false
  if(snapshot.coordinatorId!==binding.id||snapshot.generation!==binding.generation)return false
  if(!['pause','resume','review','dismiss','send'].includes(action))return false
  const payload:Action={action,coordinatorId:binding.id,generation:binding.generation}
  if(action==='review'&&/^paus/i.test(snapshot.state??''))return false
  if(action==='dismiss'||action==='send'){
    const id=typeof input?.id==='string'?input.id.trim():''
    if(!id)return false
    const decision=(snapshot.history??[]).find(item=>item?.id===id)
    if(decision){
     if(decision.action!=='pending'||decision.coordinatorId!==binding.id||decision.generation!==binding.generation)return false
    }else if(action==='dismiss')return false
    payload.id=id
    if(action==='send'){
     const text=typeof input?.text==='string'?input.text.trim():''
     if(!text)return false
     payload.text=text
    }
   }
  const key=[action,binding.id,binding.generation,payload.id??''].join(':')
  const pending=this.overseerActions.get(key)
  if(pending)return pending
  const signal=this.scope.signal
  const seq=++this.overseerActionSeq
  const operation=this.performOverseerAction(endpoint,binding,payload,signal,seq).finally(()=>{
   if(this.overseerActions.get(key)===operation)this.overseerActions.delete(key)
  })
  this.overseerActions.set(key,operation)
  return operation
 }

 private async performOverseerAction(endpoint:Endpoint,binding:CoordinatorBinding,payload:Action,signal:AbortSignal,seq:number):Promise<OverseerActionResult>{
  const staleBinding=()=>this.closing||signal.aborted||!this.bindingCurrent(binding)
  if(staleBinding())return {ok:false,error:'Overseer binding changed',stale:true}
  const generation=this.overseerGeneration
  const staleAll=()=>staleBinding()||generation!==this.overseerGeneration
  try{
   const headers=this.headers(endpoint,binding)
   const result=await fetch(endpoint.url+'/api/overseer/action',{
    method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify(payload),
    signal:AbortSignal.any([signal,AbortSignal.timeout(payload.action==='review'?130000:6000)]),
   })
   if(staleAll())return {ok:false,error:'Overseer binding changed',stale:true}
   const data=await result.json().catch(()=>undefined) as (Snapshot&{error?:string})|undefined
   if(staleAll())return {ok:false,error:'Overseer binding changed',stale:true}
   if(!result.ok){
    const error=typeof data?.error==='string'&&data.error.trim()?data.error.trim():`Overseer action failed (${result.status})`
    if(result.status===409)return {ok:false,error,stale:true}
    return {ok:false,error}
   }
   const snapshot=data
   if(!snapshot||snapshot.coordinatorId!==binding.id||snapshot.generation!==binding.generation)
    return {ok:false,error:'Overseer action returned an invalid snapshot'}
   if(seq>this.overseerAppliedSeq){
    this.overseerAppliedSeq=seq
    this.emitOverseer(snapshot)
    return {ok:true,snapshot,delivery:overseerDelivery(snapshot,payload.id)}
   }
   return {ok:true,delivery:overseerDelivery(snapshot,payload.id)}
  }catch(error){
   if(staleAll())return {ok:false,error:'Overseer binding changed',stale:true}
   const message=error instanceof Error&&error.message?error.message:'network error'
   return {ok:false,error:`Overseer action failed: ${message}`}
  }
 }

 private matchesWake(wake:TrayWake|undefined,binding=this.binding){
  return !!binding&&!binding.readOnly&&wake?.pane===binding.pane&&wake.coordinatorId===binding.id&&wake.generation===binding.generation
 }

 private headers(endpoint:Endpoint,binding?:CoordinatorBinding){
  return {authorization:`Bearer ${endpoint.token}`,...(this.managed?{
   'x-tern-pane':this.route.pane,'x-tern-connection':this.route.connection,
   ...(binding?{'x-tern-generation':String(binding.generation)}:{})
  }:{})}
 }

 request(path:string,body?:object,ordered=false){
  return this.sendRequest(path,body,ordered,false)
 }

 async remoteDecision(requestId:string,decision:Decision):Promise<boolean>{
  const endpoint=this.endpoint,binding=this.binding,signal=this.scope.signal
  if(!this.managed||!endpoint||!binding||this.closing||signal.aborted)return false
  if(binding.readOnly||!this.trustedStream(endpoint,binding))return false
  if(typeof requestId!=='string'||!requestId)return false
  if(decision!=='deny'&&decision!=='once'&&decision!=='session'&&decision!=='project')return false
  const approval=this.remoteApproval
  if(!approval||approval.requestId!==requestId)return false
  if(!Number.isFinite(approval.expiresAt)||approval.expiresAt<=Date.now())return false
  if(approval.onceOnly&&decision!=='once'&&decision!=='deny')return false
  try{
   const response=await fetch(endpoint.url+'/api/remote/decision',{
    method:'POST',redirect:'error',
    headers:{...this.bindingHeaders(binding),authorization:`Bearer ${endpoint.hostToken}`,'content-type':'application/json'},
    body:JSON.stringify({requestId,decision}),
    signal:AbortSignal.any([signal,AbortSignal.timeout(10_000)]),
   })
   if(signal.aborted||!this.bindingCurrent(binding))return false
   return response.ok
  }catch{
   return false
  }
 }

 async remoteJob(job_id:string):Promise<{ok:true;job?:unknown}|{ok:false;error:string}>{
  const endpoint=this.endpoint,binding=this.binding,signal=this.scope.signal
  if(!this.managed||!endpoint||!binding||this.closing||signal.aborted)return {ok:false,error:'Remote jobs unavailable'}
  if(binding.readOnly)return {ok:false,error:'Read-only session'}
  if(typeof job_id!=='string'||!/^rj_[0-9a-f]{32}$/.test(job_id))return {ok:false,error:'Invalid remote job'}
  try{
   const response=await fetch(endpoint.url+'/api/remote/remote_job',{
    method:'POST',headers:{...this.headers(endpoint,binding),'content-type':'application/json'},
    body:JSON.stringify({action:'cancel',job_id}),
    signal:AbortSignal.any([signal,AbortSignal.timeout(130_000)]),
   })
   if(signal.aborted||!this.bindingCurrent(binding))return {ok:false,error:'Connection changed'}
   const data:unknown=await response.json().catch(()=>undefined)
   const error=data&&typeof data==='object'&&'error' in data&&typeof data.error==='string'&&data.error.trim()?data.error.trim():undefined
   if(!response.ok||error)return {ok:false,error:error??`Remote job failed (${response.status})`}
   if(!data||typeof data!=='object'||!('job_id' in data)||data.job_id!==job_id)return {ok:false,error:'Invalid remote job response'}
   return {ok:true,job:data}
  }catch(error){
   if(signal.aborted||!this.bindingCurrent(binding))return {ok:false,error:'Connection changed'}
   return {ok:false,error:error instanceof Error&&error.message?error.message:'Remote job failed'}
  }
 }

 private sendRequest(path:string,body:object|undefined,ordered:boolean,includeErrors:boolean){
  const endpoint=this.endpoint,binding=this.binding,signal=this.scope.signal
  if(!endpoint||this.closing||signal.aborted||(this.managed&&(!binding||(body!==undefined&&binding.readOnly))))return
  const headers=this.headers(endpoint,binding)
  const send=async()=>{
   if(signal.aborted)return
   try{
    const options=body===undefined?{headers}:{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify(body)}
    const result=await fetch(endpoint.url+path,{...options,signal:AbortSignal.any([signal,AbortSignal.timeout(4000)])})
    if(signal.aborted)return
    if(path.startsWith('/api/panes/')&&(result.status===403||result.status===409)){
     this.stream?.abort()
     if(this.hasTray)this.clear(false)
     else this.abortRequests()
     return
    }
    if(result.ok||includeErrors)return result
   }catch{}
  }
  if(ordered)return this.ordered=this.ordered.then(send)
  return send()
 }

 private async current(endpoint:Endpoint,signal?:AbortSignal){
  const {pane,connection}=this.route
  const query=new URLSearchParams({pane,connection})
  const timeout=AbortSignal.timeout(2000)
  const result=await fetch(`${endpoint.url}/api/coordinators/current?${query}`,{headers:this.headers(endpoint),signal:signal?AbortSignal.any([signal,timeout]):timeout})
  if(result.status===404)return
  if(!result.ok)throw unavailable('coordinator lookup failed',result.status)
  return await result.json() as CoordinatorBinding
 }

 private async attach(endpoint:Endpoint,sessionId:string|undefined,signal:AbortSignal):Promise<{binding:CoordinatorBinding;syncedMode?:NormalizedPermissionMode;syncedModel?:string}|undefined>{
  const omp=this.route.provider==='omp'
  const current=await this.current(endpoint,signal)
  if(signal.aborted)return
  if(omp&&current){this.ompRegistered=true;return {binding:current}}
  const same=!omp&&!!current&&current.provider===this.route.provider&&current.sessionId===sessionId
  if(!same&&current&&this.hasTray)this.clear(true)
  if(omp&&this.ompRegistered)return
  const sentMode=this.mode
  const sentModel=this.model
  const result=await fetch(`${endpoint.url}/api/coordinators/attach`,{
   method:'POST',headers:{...this.headers(endpoint,current),'content-type':'application/json'},
   body:JSON.stringify({...this.route,windowKey:current?.windowKey??this.route.windowKey,sessionId,cwd:this.cwd(),...(sentMode?{mode:sentMode}:{}),...(sentModel?{model:sentModel}:{}),...(this.acpWakes?{acpWakes:true}:{}),...(omp?{provisionalOnly:true}:{})}),signal:AbortSignal.any([signal,AbortSignal.timeout(2000)])
  })
  if(!result.ok)throw unavailable('coordinator attach failed',result.status)
  const binding=await result.json() as CoordinatorBinding
  if(!omp&&binding.sessionId!==sessionId)throw new TrayBindingError('tray identity changed')
  if(omp)this.ompRegistered=true
  return {binding,syncedMode:sentMode,syncedModel:sentModel}
 }

 private async syncMode(){
  const mode=this.mode
  if(!mode||!this.route.pane)return true
  return !!(await this.request(`/api/panes/${encodeURIComponent(this.route.pane)}/mode`,{mode},true))?.ok
 }

 private async syncModel(){
  const model=this.model
  if(!model||!this.route.pane)return true
  return !!(await this.request(`/api/panes/${encodeURIComponent(this.route.pane)}/model`,{model},true))?.ok
 }

 start(){this.listening=this.listen()}

 private async listen(){
  let delay=250
  while(!this.closing){
   const {sessionId,controller}=this.target
   const signal=controller.signal
   const stream=this.stream=new AbortController()
   const streamSignal=AbortSignal.any([signal,stream.signal])
   try{
    const endpoint=this.endpoint=await this.broker()
    if(signal.aborted)continue
    if(this.managed){
     const attached=await this.attach(endpoint,sessionId,signal)
     if(signal.aborted)continue
     if(!attached)throw new Error('waiting for omp coordinator')
     this.accept(attached.binding)
     if(this.mode&&attached.syncedMode!==this.mode&&!attached.binding.readOnly&&!(await this.syncMode()))
      throw new Error('coordinator mode sync failed')
     if(this.model&&attached.syncedModel!==this.model&&!attached.binding.readOnly&&!(await this.syncModel()))
      throw new Error('coordinator model sync failed')
    }else{
     if(this.scope.signal.aborted)this.scope=new AbortController()
     if(this.mode&&!(await this.syncMode()))throw new Error('pane mode sync failed')
     if(this.model&&!(await this.syncModel()))throw new Error('pane model sync failed')
    }
    const trusted=this.trustedStream(endpoint)
    const query=new URLSearchParams({pane:this.route.pane,windowKey:this.route.windowKey})
    if(!trusted)query.set('token',endpoint.token)
    if(this.binding){query.set('connection',this.binding.connection);query.set('generation',String(this.binding.generation))}
    if(this.acpWakes)query.set('acpWakes','1')
    let timeout=setTimeout(()=>stream.abort(),4000).unref()
    try{
     const headers=trusted?{...this.bindingHeaders(this.binding!),authorization:`Bearer ${endpoint.hostToken}`,'x-tern-remote-approvals':'1'}:this.headers(endpoint,this.binding)
     const result=await fetch(`${endpoint.url}/tray/stream?${query}`,{headers,redirect:trusted?'error':'follow',signal:streamSignal})
     if(!result.ok||!result.body)throw unavailable('tray stream unavailable',result.status)
     const reader=result.body.getReader(),decoder=new TextDecoder()
     let buf=''
     while(!streamSignal.aborted){
      clearTimeout(timeout)
      timeout=setTimeout(()=>stream.abort(),30_000).unref()
      const {done,value}=await reader.read()
      if(done||streamSignal.aborted)break
      buf+=decoder.decode(value,{stream:true})
      for(let i;(i=buf.indexOf('\n'))>=0&&!streamSignal.aborted;){
       const line=buf.slice(0,i);buf=buf.slice(i+1)
       if(!line.trim())continue
       const message=JSON.parse(line) as TrayMessage
       if(message.type==='peer_relay'){
        if(this.managed&&this.binding?.id&&message.coordinatorId===this.binding.id&&message.message)this.event(message)
        continue
       }
       if(this.managed){
        if(message.binding){
         if(this.binding&&message.binding.generation<this.binding.generation)continue
         if(this.route.provider!=='omp'&&message.binding.sessionId!==sessionId)throw new TrayBindingError('tray identity changed')
         const wasReadOnly=this.readOnly
         this.accept(message.binding)
         if(wasReadOnly&&!this.readOnly&&this.route.pane){
          if(this.mode)void this.syncMode().then(ok=>{if(!ok)stream.abort()})
          if(this.model)void this.syncModel().then(ok=>{if(!ok)stream.abort()})
         }
         if(message.type==='snapshot'||wasReadOnly&&!this.readOnly)void this.publishNativeAgents()
         if(wasReadOnly&&!this.readOnly&&message.type==='update'&&message.overseer!==true)this.scheduleOverseerRefresh(endpoint,this.scope.signal)
        }else if(message.type==='snapshot'||message.type==='update'){
         if(!this.binding)throw new TrayBindingError('tray binding missing')
        }else if(message.workers)throw new TrayBindingError('tray binding missing')
        if(message.type==='snapshot'||message.type==='update'){
         if(!message.binding&&this.binding)message.binding=this.binding
         if(this.acpWakes){
          const binding=this.binding
          message.wakes=(Array.isArray(message.wakes)?message.wakes:[]).filter(wake=>this.matchesWake(wake,binding))
         }
        }
        if(this.acpWakes&&(message.type==='wake_coordinator'||message.type==='cancel_wake')&&!this.matchesWake(message.wake))continue
       }
       if('remoteApproval' in message){
        if(trusted){
         const value=message.remoteApproval
         if(value===null)this.remoteApproval=undefined
         else if(value&&typeof value==='object'&&typeof value.requestId==='string'&&value.requestId)this.remoteApproval=value
         else{delete message.remoteApproval;this.remoteApproval=undefined}
        }else delete message.remoteApproval
       }
       if(message.type==='snapshot'||Array.isArray(message.workers)){
        if(!this.managed&&this.scope.signal.aborted)this.scope=new AbortController()
        this.cancelExpiry()
        this.hasTray=true
        delay=250
       }
       this.event(message)
       if(this.managed&&(message.type==='snapshot'||message.type==='update'&&message.overseer===true))this.scheduleOverseerRefresh(endpoint,this.scope.signal)
      }
      }
    }finally{clearTimeout(timeout)}
   }catch(error){
    if(!signal.aborted){
     if(error instanceof TrayBindingError&&this.hasTray)this.clear(false)
     this.onError(error)
    }
   }
   finally{
    stream.abort()
    this.stream=undefined
    if(!signal.aborted){
     this.clearRemoteApproval()
     this.abortRequests()
     if(this.hasTray&&!this.expiry)this.expiry=setTimeout(()=>this.clear(false),this.reconnectGraceMs).unref()
    }
   }
   if(!signal.aborted){
    await sleep(delay,undefined,{signal,ref:false}).catch(()=>{})
    delay=Math.min(delay*2,2000)
   }
  }
 }

 close(retire:boolean){
  if(this.closing)return this.closing
  this.cancelExpiry()
  this.target.controller.abort()
  this.clearOverseerState(false)
  this.clearRemoteApproval()
  this.abortRequests()
  return this.closing=this.detach(retire)
 }

 private async detach(retire:boolean){
  await this.listening
  if(!this.managed||!this.endpoint)return
  const endpoint=this.endpoint
  try{
   const binding=await this.current(endpoint)
   if(binding)await fetch(`${endpoint.url}/api/coordinators/detach`,{
    method:'POST',headers:{...this.headers(endpoint,binding),'content-type':'application/json'},
    body:JSON.stringify({pane:binding.pane,connection:binding.connection,generation:binding.generation,...(retire?{retire:true}:{})}),signal:AbortSignal.timeout(2000)
   })
  }catch(error){this.onError(error)}
 }
}
