import {readFileSync} from 'node:fs'
import type {AcpMessage,AcpMiddleware} from './acp-gateway'
import {redact,sanitizeEvidence,toolEvidence} from './overseer-evidence'
import type {Evidence,Mode} from './overseer-types'

export interface OverseerGatewayOptions{
 onError?:(message:string)=>void
 brokerPath?:string
}

type Broker={url:string;token:string}
type OverseerResponse={block?:boolean;reason?:string;enabled?:boolean}
type CachedTool={evidence:Evidence;status?:string}

const modes=new Set<Mode>(['observe','advise','steer','enforce'])
const statusTimeoutMs=500
const eventTimeoutMs=1500
const statusTtlMs=2000
const disabledStatusTtlMs=10_000
const failureBackoffMs=5000
const maxCompletionChars=8000
const maxPendingCompletion=64_000
const maxToolCalls=256
const maxCompactionKeys=256
const mask='[redacted]'
const pemBegin=/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/
const pemEnd=/-----END [A-Z0-9 ]*PRIVATE KEY-----/
const overseerLine=/^\s*(?:[-*]|\d+\.)?\s*\[overseer\]/i

const isObject=(value:unknown):value is AcpMessage=>typeof value==='object'&&value!==null&&!Array.isArray(value)
const isOverseerText=(value:unknown)=>typeof value==='string'&&value.trimStart().toLowerCase().startsWith('[overseer]')

function splitPrompt(text:string){
 const trimmed=text.trim()
 if(!trimmed)return {overseerOnly:false,userText:''}
 const lines=text.split(/\r?\n/)
 if(isOverseerText(trimmed)){
  const blank=lines.findIndex((line,index)=>index>0&&!line.trim())
  if(blank>=0){
   const userText=lines.slice(blank+1).join('\n').trim()
   if(userText)return {overseerOnly:false,userText}
  }
  return {overseerOnly:true,userText:''}
 }
 if(!lines.some(line=>overseerLine.test(line)))return {overseerOnly:false,userText:text}
 const userText=lines.filter(line=>!overseerLine.test(line)&&line!=='Follow-up instructions queued while you were working:').join('\n').trim()
 return {overseerOnly:!userText,userText}
}

type CompletionState={pending:string;inPem:boolean;output:string;dropped:boolean}
function appendCompletion(state:CompletionState,text:string){
 if(!text)return
 state.output=(state.output+text).slice(-maxCompletionChars)
}
function redactCompletionLine(state:CompletionState,line:string){
 let rest=line
 while(rest){
  if(state.inPem){
   const end=pemEnd.exec(rest)
   if(!end)return
   state.inPem=false
   rest=rest.slice(end.index+end[0].length)
   continue
  }
  const begin=pemBegin.exec(rest)
  if(!begin){
   appendCompletion(state,redact(rest))
   return
  }
  appendCompletion(state,redact(rest.slice(0,begin.index)))
  appendCompletion(state,mask)
  state.inPem=true
  rest=rest.slice(begin.index+begin[0].length)
 }
}
function processCompletionLines(state:CompletionState){
 if(state.dropped)return
 let index:number
 while((index=state.pending.indexOf('\n'))>=0){
  const line=state.pending.slice(0,index+1)
  state.pending=state.pending.slice(index+1)
  redactCompletionLine(state,line)
 }
 if(state.pending.length>maxPendingCompletion){
  state.dropped=true
  state.pending=''
  state.output=''
 }
}
function pushCompletion(state:CompletionState,chunk:string){
 if(state.dropped)return
 state.pending+=chunk
 processCompletionLines(state)
}
function finishCompletion(state:CompletionState){
 if(state.dropped)return {text:undefined,dropped:true}
 if(state.pending){
  const rest=state.pending
  state.pending=''
  redactCompletionLine(state,rest)
 }
 return {text:state.output.slice(-maxCompletionChars),dropped:false}
}

function textBlocks(content:unknown):string[]{
 if(typeof content==='string')return content?[content]:[]
 if(Array.isArray(content))return content.flatMap(textBlocks)
 if(isObject(content)&&typeof content.text==='string'&&(content.type===undefined||content.type==='text'))return [content.text]
 return []
}

function hasImageBlocks(content:unknown):boolean{
 if(Array.isArray(content))return content.some(hasImageBlocks)
 if(isObject(content)&&(content.type==='image'||content.type==='image_url'))return true
 return false
}

export function readBrokerFile(path:string):Broker|undefined{
 try{
  const parsed=JSON.parse(readFileSync(path,'utf8'))
  if(isObject(parsed)&&typeof parsed.url==='string'&&/^http:\/\/127\.0\.0\.1:\d+$/.test(parsed.url)
   &&typeof parsed.token==='string'&&parsed.token)return {url:parsed.url,token:parsed.token}
 }catch{}
 return
}

export function overseerGatewayConfigured(env:NodeJS.ProcessEnv=process.env):boolean{
 if(env.TERN_ORCH_WORKER_ID)return false
 return !!(env.TERN_ORCH_BROKER&&env.TERN_ORCH_CONNECTION&&(env.TERN_PANE||env.TERN_WINDOW_PANE))
}

export interface OverseerBinding{generation:string;sessionId?:string;provider?:string;readOnly:boolean}

export interface OverseerGatewayStatus{enabled:boolean;mode?:Mode;binding:OverseerBinding}

export async function overseerGatewayStatus(env:NodeJS.ProcessEnv=process.env,opts:OverseerGatewayOptions={}):Promise<OverseerGatewayStatus|undefined>{
 const binding=await resolveOverseerBinding(env,opts)
 if(!binding)return
 const info=readBrokerFile(opts.brokerPath??env.TERN_ORCH_BROKER!)
 if(!info)return
 try{
  const response=await fetch(info.url+'/api/overseer/status',{
   headers:{
    authorization:`Bearer ${info.token}`,
    'x-tern-pane':env.TERN_PANE||env.TERN_WINDOW_PANE!,
    'x-tern-connection':env.TERN_ORCH_CONNECTION!,
    'x-tern-generation':binding.generation,
   },
   signal:AbortSignal.timeout(statusTimeoutMs),
   redirect:'error',
  })
  if(!response.ok){
   await response.body?.cancel().catch(()=>{})
   return
  }
  const data=await response.json() as Record<string,unknown>
  const mode=typeof data?.mode==='string'&&modes.has(data.mode as Mode)?data.mode as Mode:undefined
  return {enabled:data?.enabled===true,...(mode?{mode}:{}),binding}
 }catch{}
 return
}

export async function resolveOverseerBinding(env:NodeJS.ProcessEnv=process.env,opts:OverseerGatewayOptions&{broker?:Broker}={}):Promise<OverseerBinding|undefined>{
 if(!overseerGatewayConfigured(env))return
 const info=opts.broker??readBrokerFile(opts.brokerPath??env.TERN_ORCH_BROKER!)
 if(!info)return
 const query=new URLSearchParams({pane:env.TERN_PANE||env.TERN_WINDOW_PANE!,connection:env.TERN_ORCH_CONNECTION!})
 try{
  const response=await fetch(info.url+'/api/coordinators/current?'+query,{
   headers:{authorization:`Bearer ${info.token}`},
   signal:AbortSignal.timeout(statusTimeoutMs),
   redirect:'error',
  })
  if(!response.ok){
   await response.body?.cancel().catch(()=>{})
   return
  }
  const data=await response.json() as Record<string,unknown>
  if(typeof data?.generation==='number'&&Number.isSafeInteger(data.generation)&&data.generation>0){
   return{
    generation:String(data.generation),
    sessionId:typeof data.sessionId==='string'&&data.sessionId?data.sessionId:undefined,
    provider:typeof data.provider==='string'?data.provider:undefined,
    readOnly:data.readOnly===true,
   }
  }
 }catch{}
 return
}

export function overseerGatewayMiddleware(provider:string,env:NodeJS.ProcessEnv=process.env,opts:OverseerGatewayOptions={}):AcpMiddleware{
 if(!overseerGatewayConfigured(env))return {}
 const brokerPath=opts.brokerPath??env.TERN_ORCH_BROKER!
 const pane=env.TERN_PANE||env.TERN_WINDOW_PANE!
 const connection=env.TERN_ORCH_CONNECTION!
 let generation=env.TERN_ORCH_GENERATION
 let bindingSessionId:string|undefined
 let bindingReadOnly=false,bindingLoaded=false,bindingLoading:Promise<boolean>|undefined
 let broker:Broker|undefined
 let enabled=false,checkedAt=0,known=false,nextRetryAt=0
 let queue:Promise<void>=Promise.resolve()
 let lastError='',lastErrorAt=0
 const replaySessions=new Set<string>()
 const activePrompts=new Set<string>()
 const ignoredPrompts=new Set<string>()
 const quietWakes=new Set<string>()
 const permissions=new Map<string|number,{sessionId?:string;key:string;options:AcpMessage[]}>()
 const completionStreams=new Map<string,CompletionState>()
 const toolCalls=new Map<string,CachedTool>()
 const compactionSeen=new Set<string>()

 const fail=(message:string)=>{
  const now=Date.now()
  if(message===lastError&&now-lastErrorAt<10_000)return
  lastError=message;lastErrorAt=now
  opts.onError?.(message)
 }
 const headers=():Record<string,string>=>({
  'x-tern-pane':pane,
  'x-tern-connection':connection,
  ...(generation!==undefined?{'x-tern-generation':generation}:{}),
 })
 const loadBroker=(force=false):Broker|undefined=>{
  if(broker&&!force)return broker
  broker=readBrokerFile(brokerPath)
  return broker
 }
 async function loadBinding(force=false):Promise<boolean>{
  if(bindingLoaded&&!force)return true
  if(bindingLoading&&!force)return bindingLoading
  const run=(async()=>{
   const resolved=await resolveOverseerBinding(env,{brokerPath})
   if(resolved){
    generation=resolved.generation
    bindingSessionId=resolved.sessionId
    bindingReadOnly=resolved.readOnly
    bindingLoaded=true
    return true
   }
   if(generation!==undefined){bindingLoaded=true;return true}
   fail('overseer binding unavailable')
   return false
  })()
  bindingLoading=run.finally(()=>{bindingLoading=undefined})
  return bindingLoading
 }
 async function request(path:string,init:RequestInit,timeoutMs:number,retry=true):Promise<Response|undefined>{
  if(!await loadBinding())return
  const info=loadBroker()
  if(!info){fail('overseer broker unavailable');return}
  try{
   const response=await fetch(info.url+path,{
    ...init,
    headers:{...init.headers,authorization:`Bearer ${info.token}`,...headers()},
    signal:AbortSignal.timeout(timeoutMs),
    redirect:'error',
   })
   if(response.status===401&&retry){
    await response.body?.cancel().catch(()=>{})
    loadBroker(true);bindingLoaded=false
    return request(path,init,timeoutMs,false)
   }
   if((response.status===409||response.status===400)&&retry){
    await response.body?.cancel().catch(()=>{})
    await loadBinding(true)
    return request(path,init,timeoutMs,false)
   }
   return response
  }catch(error){
   if(retry&&!(error instanceof Error&&error.name==='TimeoutError')){
    loadBroker(true);bindingLoaded=false
    return request(path,init,timeoutMs,false)
   }
   fail(`overseer ${path} failed`)
   return
  }
 }
 async function refreshStatus(force=false):Promise<boolean>{
  const now=Date.now()
  if(now<nextRetryAt)return false
  if(!force){
   if(known){
    if(enabled&&now-checkedAt<statusTtlMs)return true
    if(!enabled&&now-checkedAt<disabledStatusTtlMs)return false
   }
  }
  const response=await request('/api/overseer/status',{method:'GET'},statusTimeoutMs)
  checkedAt=Date.now()
  if(!response){
   known=true;enabled=false;nextRetryAt=checkedAt+failureBackoffMs
   return false
  }
  if(!response.ok){
   await response.body?.cancel().catch(()=>{})
   fail(`overseer status ${response.status}`)
   known=true;enabled=false;nextRetryAt=checkedAt+failureBackoffMs
   return false
  }
  try{
   const data=await response.json() as Record<string,unknown>
   enabled=data?.enabled===true
   known=true;nextRetryAt=0
   return enabled
  }catch{
   fail('overseer status invalid')
   known=true;enabled=false;nextRetryAt=checkedAt+failureBackoffMs
   return false
  }
 }
 async function deliver(evidence:Evidence,sessionId:string|undefined,forceStatus:boolean):Promise<OverseerResponse|undefined>{
  if(sessionId!==undefined){
   if(!await loadBinding())return
   if(bindingSessionId!==sessionId){
    await loadBinding(true)
    if(bindingSessionId!==sessionId){
     fail('overseer session mismatch')
     return
    }
   }
  }
  if(!await refreshStatus(forceStatus)||!enabled||bindingReadOnly)return
  const body=sessionId!==undefined?{...evidence,sessionId}:evidence
  const response=await request('/api/overseer/event',{
   method:'POST',
   headers:{'content-type':'application/json'},
   body:JSON.stringify(body),
  },eventTimeoutMs)
  if(!response){
   nextRetryAt=Date.now()+failureBackoffMs
   return
  }
  if(!response.ok){
   await response.body?.cancel().catch(()=>{})
   fail(`overseer event ${response.status}`)
   nextRetryAt=Date.now()+failureBackoffMs
   return
  }
  try{
   const data=await response.json() as OverseerResponse
   if(typeof data?.enabled==='boolean'){enabled=data.enabled;known=true;checkedAt=Date.now()}
   return data
  }catch{
   fail('overseer event invalid')
   nextRetryAt=Date.now()+failureBackoffMs
   return
  }
 }
 function send(evidence:Evidence|undefined,sessionId:string|undefined,wait:true,forceStatus:boolean):Promise<OverseerResponse|undefined>
 function send(evidence:Evidence|undefined,sessionId:string|undefined,wait:false,forceStatus?:boolean):void
 function send(evidence:Evidence|undefined,sessionId:string|undefined,wait:boolean,forceStatus=false){
  if(!evidence)return wait?Promise.resolve(undefined):undefined
  let safe:Evidence|undefined
  try{safe=sanitizeEvidence(evidence)}catch{return wait?Promise.resolve(undefined):undefined}
  if(!safe)return wait?Promise.resolve(undefined):undefined
  const task=queue.then(()=>deliver(safe,sessionId,forceStatus)).catch(error=>{
   fail(`overseer event failed: ${error instanceof Error?error.name:'error'}`)
   return
  })
  queue=task.then(()=>{},()=>{})
  if(wait)return task
 }
 const refreshStatusQueued=():Promise<void>=>{
  const task=queue.then(()=>refreshStatus(true)).then(()=>{},error=>{
   fail(`overseer status failed: ${error instanceof Error?error.name:'error'}`)
  })
  queue=task
  return task
 }
 const shouldConsider=()=>!known||enabled
 const sessionIdOf=(message:AcpMessage)=>{
  const params=message.params
  return isObject(params)&&typeof params.sessionId==='string'&&params.sessionId?params.sessionId:undefined
 }
 const toolKey=(sessionId:string|undefined,toolCallId:string)=>`${sessionId??''}\u0000${toolCallId}`
 const mergeEvidence=(base:Evidence|undefined,next:Evidence|undefined):Evidence|undefined=>{
  if(!base)return next?{...next}:undefined
  if(!next)return {...base}
  const merged:Evidence={...base}
  const generic=!next.text||(!next.path&&(next.text===next.tool||/^[A-Za-z][A-Za-z0-9_-]*$/.test(next.text)))
  if(generic){
   if(!merged.text&&next.text)merged.text=next.text
   if(!merged.tool&&next.tool)merged.tool=next.tool
   if(!merged.path&&next.path)merged.path=next.path
  }else{
   if(next.text)merged.text=next.text
   if(next.tool)merged.tool=next.tool
   if(next.path)merged.path=next.path
  }
  if(next.status)merged.status=next.status
  if(next.key)merged.key=next.key
  if(next.workerId)merged.workerId=next.workerId
  if(next.dispatchId)merged.dispatchId=next.dispatchId
  const operation=(next as Evidence&{operation?:string}).operation
  if(operation&&(!generic||!(base as Evidence&{operation?:string}).operation))(merged as Evidence&{operation?:string}).operation=operation
  return merged
 }
 const rememberTool=(sessionId:string|undefined,update:AcpMessage)=>{
  const id=typeof update.toolCallId==='string'&&update.toolCallId?update.toolCallId:undefined
  if(!id)return undefined
  const key=toolKey(sessionId,id)
  const previous=toolCalls.get(key)
  const raw=toolEvidence(update,'tool') as Evidence|undefined
  let safe:Evidence|undefined
  if(raw)try{safe=sanitizeEvidence(raw)}catch{safe=undefined}
  const status=typeof update.status==='string'&&update.status?update.status:undefined
  const merged=mergeEvidence(previous?.evidence,safe)
  if(!merged)return undefined
  merged.kind='tool'
  if(status!==undefined)merged.status=status
  const current:CachedTool={evidence:merged,status:status??previous?.status}
  toolCalls.delete(key)
  toolCalls.set(key,current)
  if(toolCalls.size>maxToolCalls)toolCalls.delete(toolCalls.keys().next().value!)
  return {key,previous,current}
 }
 const sendEvidence=(kind:Evidence['kind'],sessionId:string|undefined,fields:Partial<Evidence>,wait=false,forceStatus=false)=>{
  const evidence=sanitizeEvidence({kind,...fields,at:Date.now()})
  if(!evidence)return wait?Promise.resolve(undefined):undefined
  return wait?send(evidence,sessionId,true,forceStatus):send(evidence,sessionId,false,forceStatus)
 }

 const resolvePermission=(id:string|number,response?:AcpMessage)=>{
  const pending=permissions.get(id)
  if(!pending)return
  permissions.delete(id)
  const outcome=response?.result?.outcome
  const allowed=outcome?.outcome==='selected'&&pending.options.some(option=>{
   const id=option?.optionId??option?.id
   return typeof id==='string'&&id===outcome.optionId&&['allow_once','allow_session','allow_always'].includes(option.kind??id)
  })
  sendEvidence('permission',pending.sessionId,{key:pending.key,status:allowed?'allowed':'denied'})
 }
 const cancelPermissions=(sessionId:string|undefined)=>{
  for(const [id,pending] of permissions)if(pending.sessionId===sessionId)resolvePermission(id)
 }

 return {
  onClientResponse(message){
   resolvePermission(message.id,message)
  },
  onClientRequest(message){
   if(message.method==='session/load'||message.method==='session/resume'){
    const sessionId=sessionIdOf(message)
    if(sessionId)replaySessions.add(sessionId)
    return
   }
   if(message.method!=='session/prompt')return
   const params=isObject(message.params)?message.params:{}
   const sessionId=typeof params.sessionId==='string'&&params.sessionId?params.sessionId:undefined
   const key=sessionId??''
   completionStreams.delete(key)
   const text=textBlocks(params.prompt).join('\n')
   if(!text.trim()&&!hasImageBlocks(params.prompt)){
    ignoredPrompts.add(key)
    quietWakes.delete(key)
    return
   }
   ignoredPrompts.delete(key)
   const prompt=splitPrompt(text)
   if(sessionId)activePrompts.add(sessionId)
   if(prompt.overseerOnly){
    quietWakes.add(key)
    if(!enabled)return refreshStatusQueued()
    return
   }
   quietWakes.delete(key)
   if(prompt.userText.trim())sendEvidence('intent',sessionId,{text:prompt.userText},false,true)
   else if(hasImageBlocks(params.prompt))return refreshStatusQueued()
  },
  onAgentResponse(message,context){
   const request=context.request
   if(!request)return
   if(request.method==='session/load'||request.method==='session/resume'){
    const sessionId=request.sessionId??sessionIdOf(request.message)
    if(sessionId)replaySessions.delete(sessionId)
    return
   }
   if(request.method!=='session/prompt')return
   const sessionId=request.sessionId??sessionIdOf(request.message)
   const key=sessionId??''
   if(sessionId)activePrompts.delete(sessionId)
   const stream=completionStreams.get(key)
   completionStreams.delete(key)
   if(ignoredPrompts.delete(key))return
   cancelPermissions(sessionId)
   const quietWake=quietWakes.delete(key)
   if(message.error){
    sendEvidence('completion',sessionId,{status:'error'})
    return
   }
   const result=isObject(message.result)?message.result:{}
   const status=typeof result.stopReason==='string'&&result.stopReason?result.stopReason:'completed'
   const finished=stream?finishCompletion(stream):{text:'',dropped:false}
   const text=finished.dropped?'':finished.text??''
   if(quietWake&&isOverseerText(text))return
   sendEvidence('completion',sessionId,{status,...(text&&!isOverseerText(text)?{text}:{})})
  },
  onAgentNotification(message){
   if(message.method!=='session/update')return
   const params=isObject(message.params)?message.params:{}
   const sessionId=typeof params.sessionId==='string'&&params.sessionId?params.sessionId:undefined
   const key=sessionId??''
   if(sessionId&&replaySessions.has(sessionId))return
   if(ignoredPrompts.has(key))return
   const update=params.update
   if(!isObject(update))return
   const typ=update.sessionUpdate
   if(typ==='tool_call'||typ==='tool_call_update'){
    if(!shouldConsider())return
    const remembered=rememberTool(sessionId,update)
    if(!remembered)return
    if(typ!=='tool_call'&&!(typeof update.status==='string'&&update.status!==remembered.previous?.status))return
    const safe=remembered.current.evidence
    if([safe.text,safe.path,safe.tool].some(isOverseerText))return
    const sanitized=sanitizeEvidence(safe)
    if(sanitized){
     quietWakes.delete(key)
     send(sanitized,sessionId,false)
    }
    return
   }
   if(typ==='agent_message_chunk'){
    if(!shouldConsider())return
    const text=textBlocks(update.content).join('')
    if(!text||!quietWakes.has(key)&&isOverseerText(text))return
    let state=completionStreams.get(key)
    if(!state){
     state={pending:'',inPem:false,output:'',dropped:false}
     completionStreams.set(key,state)
    }
    pushCompletion(state,text)
    return
   }
   if(typ==='compaction_update'||typ==='compaction_summary_chunk'){
    if(!shouldConsider())return
    const rawId=update.compactionId??update.compaction_id??update.id
    const key=typeof rawId==='string'&&rawId?rawId:undefined
    const status=typeof update.status==='string'&&update.status?update.status:typ==='compaction_summary_chunk'?'chunk':undefined
    const seenKey=`${key??''}\u0000${status??''}`
    if(compactionSeen.has(seenKey))return
    compactionSeen.add(seenKey)
    if(compactionSeen.size>maxCompactionKeys)compactionSeen.delete(compactionSeen.values().next().value!)
    sendEvidence('compaction',sessionId,{...(key?{key}:{}),...(status?{status}:{})})
   }
  },
  async onAgentRequest(message,context){
   if(message.method!=='session/request_permission')return
   const params=isObject(message.params)?message.params:{}
   const sessionId=typeof params.sessionId==='string'&&params.sessionId?params.sessionId:undefined
   if(sessionId&&replaySessions.has(sessionId))return
   if(ignoredPrompts.has(sessionId??''))return
   const toolCall=isObject(params.toolCall)?params.toolCall:undefined
   const toolCallId=typeof toolCall?.toolCallId==='string'?toolCall.toolCallId:
    typeof params.toolCallId==='string'?params.toolCallId:undefined
   const cached=toolCallId?toolCalls.get(toolKey(sessionId,toolCallId))?.evidence:undefined
   const call:AcpMessage={}
   if(toolCall)for(const [name,value] of Object.entries(toolCall))if(value!==undefined)call[name]=value
   if(call.title===undefined&&typeof params.title==='string')call.title=params.title
   let permission:Evidence|undefined
   if(toolCall){
    const raw=toolEvidence(call,'permission') as Evidence|undefined
    if(raw)try{permission=sanitizeEvidence(raw)}catch{permission=undefined}
   }
   let merged=mergeEvidence(cached,permission)
   if(merged)merged.kind='permission'
   if(!merged){
    const title=[call.title,call.name,call.toolName].find(value=>typeof value==='string'&&value)
    if(typeof title==='string')merged={kind:'permission',tool:title}
   }
   if(!merged&&toolCallId)merged={kind:'permission'}
   if(!merged)return
   if([merged.text,merged.path,merged.tool].some(isOverseerText))return
   merged.status='pending'
   merged.key??=sanitizeEvidence({kind:'permission',key:toolCallId})?.key??crypto.randomUUID()
   let safe:Evidence|undefined
   try{safe=sanitizeEvidence(merged)}catch{return}
   if(!safe?.key)return
   quietWakes.delete(sessionId??'')
   permissions.set(message.id,{sessionId,key:safe.key,options:Array.isArray(params.options)?params.options:[]})
   try{
    const result=await send(safe,sessionId,true,!enabled)
    if(!result)permissions.delete(message.id)
    if(result?.block===true){
     context.sendToAgent({jsonrpc:'2.0',id:message.id,result:{outcome:{outcome:'cancelled'}}})
     return null
    }
   }catch{
    fail('overseer permission check failed')
   }
   return
  },
  onCancel(message,context){
   if(context.cancelDirection==='toClient'){
    for(const entry of context.cancelled??[])resolvePermission(entry.id)
    return
   }
   if(context.cancelDirection!=='toAgent')return
   if(message.method==='session/cancel')cancelPermissions(sessionIdOf(message))
   const sessions=new Set<string>()
   for(const entry of context.cancelled??[])if(entry.sessionId&&activePrompts.has(entry.sessionId))sessions.add(entry.sessionId)
   const direct=sessionIdOf(message)
   if(direct&&activePrompts.has(direct))sessions.add(direct)
   for(const sessionId of sessions){
    activePrompts.delete(sessionId)
    ignoredPrompts.delete(sessionId)
    cancelPermissions(sessionId)
    sendEvidence('interrupted',sessionId,{status:'cancelled'})
   }
  },
  onClose(){
   for(const id of permissions.keys())resolvePermission(id)
   replaySessions.clear();activePrompts.clear();ignoredPrompts.clear();quietWakes.clear();completionStreams.clear();toolCalls.clear();compactionSeen.clear()
  },
 }
}
