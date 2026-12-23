import {setTimeout as sleep} from 'node:timers/promises'
import {normalizePermissionMode,type CoordinatorBinding,type NativeAgent,type NormalizedPermissionMode,type PermissionMode,type TrayWorkerSnapshot} from './types'

type Route={pane:string;windowKey:string;connection:string;provider?:string}
type Endpoint={url:string;token:string}
type TrayMessage={type:string;workers?:TrayWorkerSnapshot[];binding?:CoordinatorBinding;workerId?:string;requestId?:string}

export class TraySession{
 private target={sessionId:undefined as string|undefined,controller:new AbortController()}
 private scope=new AbortController()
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
  private reset:(transcript:boolean)=>void,private event:(message:TrayMessage)=>void,private onError:(error:unknown)=>void){}

 private get managed(){return !!(this.route.pane&&this.route.provider)}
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

 private clear(transcript:boolean){
  this.scope.abort()
  this.ordered=Promise.resolve(undefined)
  this.reset(transcript)
 }

 private accept(binding:CoordinatorBinding){
  if(binding.pane!==this.route.pane||binding.connection!==this.route.connection||binding.provider!==this.route.provider)
   throw new Error('unexpected tray binding')
  const old=this.binding
  if(old&&(old.id!==binding.id||old.sessionId!==binding.sessionId||old.generation!==binding.generation||old.readOnly!==binding.readOnly)){
   if(old.sessionId&&old.sessionId!==binding.sessionId)this.nativeAgents=undefined
   this.clear(old.sessionId!==binding.sessionId||old.id!==binding.id)
  }
  if(this.scope.signal.aborted)this.scope=new AbortController()
  if(binding.windowKey!==this.route.windowKey)this.route={...this.route,windowKey:binding.windowKey}
  this.binding=binding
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
    if(!signal.aborted&&(result.ok||includeErrors))return result
   }catch{}
  }
  if(ordered)return this.ordered=this.ordered.then(send)
  return send()
 }

 private async current(endpoint:Endpoint){
  const {pane,connection}=this.route
  const query=new URLSearchParams({pane,connection})
  const result=await fetch(`${endpoint.url}/api/coordinators/current?${query}`,{headers:this.headers(endpoint),signal:AbortSignal.timeout(2000)})
  if(result.status===404)return
  if(!result.ok)throw new Error(`coordinator lookup failed (${result.status})`)
  return await result.json() as CoordinatorBinding
 }

 private async attach(endpoint:Endpoint,sessionId:string|undefined,signal:AbortSignal):Promise<{binding:CoordinatorBinding;syncedMode?:NormalizedPermissionMode;syncedModel?:string}|undefined>{
  const omp=this.route.provider==='omp'
  const current=await this.current(endpoint)
  if(signal.aborted)return
  if(omp&&current){this.ompRegistered=true;return {binding:current}}
  if(!omp&&current&&current.provider===this.route.provider&&current.sessionId===sessionId)return {binding:current}
  if(omp&&this.ompRegistered)return
  const sentMode=this.mode
  const sentModel=this.model
  const result=await fetch(`${endpoint.url}/api/coordinators/attach`,{
   method:'POST',headers:{...this.headers(endpoint,current),'content-type':'application/json'},
   body:JSON.stringify({...this.route,windowKey:current?.windowKey??this.route.windowKey,sessionId,cwd:this.cwd(),...(sentMode?{mode:sentMode}:{}),...(sentModel?{model:sentModel}:{}),...(omp?{provisionalOnly:true}:{})}),signal:AbortSignal.timeout(2000)
  })
  if(!result.ok)throw new Error(`coordinator attach failed (${result.status})`)
  const binding=await result.json() as CoordinatorBinding
  if(omp)this.ompRegistered=true
  return {binding,syncedMode:sentMode,syncedModel:sentModel}
 }

 private async syncMode(){
  const mode=this.mode
  if(!mode||!this.route.pane)return true
  const response=await this.request(`/api/panes/${encodeURIComponent(this.route.pane)}/mode`,{mode},true)
  return !!response?.ok
 }

 private async syncModel(){
  const model=this.model
  if(!model||!this.route.pane)return true
  const response=await this.request(`/api/panes/${encodeURIComponent(this.route.pane)}/model`,{model},true)
  return !!response?.ok
 }

 start(){this.listening=this.listen()}

 private async listen(){
  let delay=250
  while(!this.closing){
   const {sessionId,controller}=this.target
   const signal=controller.signal
   const stream=new AbortController()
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
    }else if((this.mode||this.model)&&this.route.pane){
     if(this.scope.signal.aborted)this.scope=new AbortController()
     if(this.mode&&!(await this.syncMode()))throw new Error('pane mode sync failed')
     if(this.model&&!(await this.syncModel()))throw new Error('pane model sync failed')
    }
    const query=new URLSearchParams({pane:this.route.pane,windowKey:this.route.windowKey,token:endpoint.token})
    if(this.binding){query.set('connection',this.binding.connection);query.set('generation',String(this.binding.generation))}
    let timeout=setTimeout(()=>stream.abort(),4000).unref()
    try{
     const result=await fetch(`${endpoint.url}/tray/stream?${query}`,{headers:this.headers(endpoint,this.binding),signal:streamSignal})
     if(!result.ok||!result.body)throw new Error(`tray stream unavailable (${result.status})`)
     delay=250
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
         if(this.route.provider!=='omp'&&message.binding.sessionId!==sessionId)throw new Error('tray identity changed')
         const wasReadOnly=this.readOnly
         this.accept(message.binding)
         if(wasReadOnly&&!this.readOnly&&this.route.pane){
          if(this.mode)void this.syncMode().then(ok=>{if(!ok)stream.abort()})
          if(this.model)void this.syncModel().then(ok=>{if(!ok)stream.abort()})
         }
         if(message.type==='snapshot'||wasReadOnly&&!this.readOnly)void this.publishNativeAgents()
        }else if(message.workers)throw new Error('tray binding missing')
       }
       this.event(message)
      }
     }
    }finally{clearTimeout(timeout)}
   }catch(error){if(!signal.aborted)this.onError(error)}
   finally{
    stream.abort()
    if(!signal.aborted&&this.binding&&!this.scope.signal.aborted)this.clear(false)
   }
   if(!signal.aborted){
    await sleep(delay,undefined,{signal,ref:false}).catch(()=>{})
    delay=Math.min(delay*2,2000)
   }
  }
 }

 close(retire:boolean){
  if(this.closing)return this.closing
  this.target.controller.abort()
  this.scope.abort()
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
