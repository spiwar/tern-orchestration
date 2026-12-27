import {setTimeout as sleep} from 'node:timers/promises'
import {normalizePermissionMode,type CoordinatorBinding,type NativeAgent,type NormalizedPermissionMode,type PermissionMode,type TrayWorkerSnapshot} from './types'

type Route={pane:string;windowKey:string;connection:string;provider?:string}
type Endpoint={url:string;token:string}
type TrayWake={id?:string;pane?:string;coordinatorId?:string;generation?:number;text?:string}
type TrayMessage={type:string;workers?:TrayWorkerSnapshot[];binding?:CoordinatorBinding;workerId?:string;requestId?:string;wakes?:TrayWake[];wake?:TrayWake}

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
  this.abortRequests()
  this.reset(transcript)
 }

 private accept(binding:CoordinatorBinding){
  if(binding.pane!==this.route.pane||binding.connection!==this.route.connection||binding.provider!==this.route.provider)
   throw new TrayBindingError('unexpected tray binding')
  const old=this.binding
  if(old&&(old.id!==binding.id||old.sessionId!==binding.sessionId||old.generation!==binding.generation||old.readOnly!==binding.readOnly)){
   if(old.sessionId&&old.sessionId!==binding.sessionId)this.nativeAgents=undefined
   this.clear(old.sessionId!==binding.sessionId||old.id!==binding.id)
  }
  if(this.scope.signal.aborted)this.scope=new AbortController()
  if(binding.windowKey!==this.route.windowKey)this.route={...this.route,windowKey:binding.windowKey}
  this.binding=binding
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
    const query=new URLSearchParams({pane:this.route.pane,windowKey:this.route.windowKey,token:endpoint.token})
    if(this.binding){query.set('connection',this.binding.connection);query.set('generation',String(this.binding.generation))}
    if(this.acpWakes)query.set('acpWakes','1')
    let timeout=setTimeout(()=>stream.abort(),4000).unref()
    try{
     const result=await fetch(`${endpoint.url}/tray/stream?${query}`,{headers:this.headers(endpoint,this.binding),signal:streamSignal})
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
       if(message.type==='snapshot'||Array.isArray(message.workers)){
        if(!this.managed&&this.scope.signal.aborted)this.scope=new AbortController()
        this.cancelExpiry()
        this.hasTray=true
        delay=250
       }
       this.event(message)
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
