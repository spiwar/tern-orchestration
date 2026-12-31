import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {AcpGateway,optionalTransform,runAcpGateway,type AcpFrame,type AcpGatewayRunOptions,type AcpMessage,type AcpMiddleware} from './acp-gateway'
import {visualGuidance} from './visual-guidance'
import {steeringBridgeMiddleware} from './steering-bridge'
import {liveModeMiddleware,modePersistenceMiddleware} from './mode-persistence'
import {orchMcpAutoApproveMiddleware} from './orch-mcp-approve'
import {mediaAttachmentMiddleware} from './media-attachments'
import {providerProfile} from './provider-profiles'

type Fields=Record<string,unknown>
type VisualRoute='standard'|'antigravity'
type HintValue='0'|'1'
type AppendResult={kind:'blocked'}|{kind:'unchanged'}|{kind:'changed';params:Fields}
const openMethods:Record<string,true>={'session/new':true,'session/load':true,'session/resume':true,'session/fork':true}
const emojiMarker='Custom chat emojis: '
function emojiReplay(text:string){
 if(text.startsWith('Custom chat emojis (use in prose when the vibe fits): '))return true
 const marker=text.indexOf(emojiMarker)
 if(marker<0||/[\r\n]/.test(text))return false
 const entries=text.slice(marker+emojiMarker.length).split(/, (?=:[a-z0-9][a-z0-9_-]{1,31}:)/,33)
 return entries.length<=32&&entries.every(entry=>/^:[a-z0-9][a-z0-9_-]{1,31}:(?: \(.{1,80}\))?$/u.test(entry))
}
const copilotRoot=join(fileURLToPath(new URL('../',import.meta.url)),'skill','visuals')

function fields(value:unknown):value is Fields{return typeof value==='object'&&value!==null&&!Array.isArray(value)}
function supportsSystemPrompt(value:unknown){return value===true||fields(value)}
function samePath(a:string,b:string){return process.platform==='win32'?resolve(a).toLowerCase()===resolve(b).toLowerCase():resolve(a)===resolve(b)}
function hasCopilotDirectory(dirs:string|undefined){return !!dirs&&dirs.split(',').some(path=>path.trim()&&samePath(path.trim(),copilotRoot))}
function hasOrchestration(params:Fields){const servers=params.mcpServers;return Array.isArray(servers)&&servers.some(server=>fields(server)&&server.name==='tern-orchestration')}
function isAssistantOnly(block:Fields){
 const annotations=fields(block.annotations)?block.annotations:undefined
 const audience=annotations&&Array.isArray(annotations.audience)?annotations.audience:undefined
 return Array.isArray(audience)&&audience.length===1&&audience[0]==='assistant'
}
function hasExplicitPromptOverride(params:Fields){
 if(params.systemPrompt!=null)return true
 const meta=params._meta
 if(!fields(meta))return false
 if(meta.systemPrompt!=null)return true
 if(fields(meta.claudeCode)&&fields(meta.claudeCode.options)&&meta.claudeCode.options.systemPrompt!=null)return true
 if(fields(meta.antigravity)&&fields(meta.antigravity.systemPrompt)&&meta.antigravity.systemPrompt.override!=null)return true
 return false
}
function isNormalPrompt(prompt:unknown[]){
 let firstText:string|undefined
 let visible=false
 for(const block of prompt){
  if(!fields(block)||isAssistantOnly(block))continue
  visible=true
  if(firstText===undefined&&block.type==='text'&&typeof block.text==='string')firstText=block.text.trim()
 }
 if(!visible)return false
 if(firstText!==undefined&&/^\/[a-z0-9][\w-]*(?:\s|$)/i.test(firstText))return false
 return true
}

function removeExact(text:string,item:string){
 if(!item||!text.includes(item))return text
 if(text===item)return ''
 if(text.startsWith(item+'\n\n'))return text.slice(item.length+2)
 if(text.endsWith('\n\n'+item))return text.slice(0,-item.length-2)
 const middle='\n\n'+item+'\n\n'
 if(text.includes(middle))return text.split(middle).join('\n\n')
 return text
}
function dedupeExact(text:string,item:string){
 if(!item)return text
 const first=text.indexOf(item)
 if(first<0)return text
 let rest=text.slice(first+item.length)
 while(rest.includes(item)){
  const next=removeExact(rest,item)
  if(next===rest)break
  rest=next
 }
 return text.slice(0,first+item.length)+rest
}

function appendPrompt(params:Fields,text:string,injected:ReadonlySet<string>,targets:ReadonlySet<string>):AppendResult{
 const meta=params._meta
 if(fields(meta)&&(meta.systemPrompt!=null||fields(meta.claudeCode)&&fields(meta.claudeCode.options)&&meta.claudeCode.options.systemPrompt!=null))return {kind:'blocked'}
 const prompt=params.systemPrompt
 if(prompt==null)return {kind:'changed',params:{...params,systemPrompt:{mode:'append',content:[{type:'text',text}]}}}
 if(!fields(prompt)||prompt.mode!=='append'||!Array.isArray(prompt.content))return {kind:'blocked'}
 const own=new Set([...injected,...targets])
 const content:unknown[]=[]
 const seen=new Set<string>()
 let changed=false
 for(const block of prompt.content){
  if(fields(block)&&typeof block.text==='string'){
   if(injected.has(block.text)&&!targets.has(block.text)){changed=true;continue}
   if(own.has(block.text)){
    if(seen.has(block.text)){changed=true;continue}
    seen.add(block.text)
   }
  }
  content.push(block)
 }
 if(!content.some(block=>fields(block)&&typeof block.text==='string'&&block.text.includes(text))){
  content.push({type:'text',text})
  changed=true
 }
 if(!changed)return {kind:'unchanged'}
 return {kind:'changed',params:{...params,systemPrompt:{...prompt,content}}}
}

function appendAntigravity(params:Fields,text:string,injected:ReadonlySet<string>,targets:ReadonlySet<string>):AppendResult{
 if(params.systemPrompt!=null)return {kind:'blocked'}
 const meta=params._meta??{}
 if(!fields(meta))return {kind:'blocked'}
 const agy=meta.antigravity??{}
 if(!fields(agy))return {kind:'blocked'}
 const prompt=agy.systemPrompt??{}
 if(!fields(prompt)||prompt.override!=null)return {kind:'blocked'}
 const previous=prompt.append??''
 if(typeof previous!=='string')return {kind:'blocked'}
 let next=previous
 let changed=false
 for(const item of injected){
  if(!targets.has(item)&&item){
   const stripped=removeExact(next,item)
   if(stripped!==next){next=stripped;changed=true}
  }
 }
 for(const item of targets){
  const deduped=dedupeExact(next,item)
  if(deduped!==next){next=deduped;changed=true}
 }
 if(!next.includes(text)){
  next=next?next+'\n\n'+text:text
  changed=true
 }
 if(!changed)return {kind:'unchanged'}
 return {kind:'changed',params:{...params,_meta:{...meta,antigravity:{...agy,systemPrompt:{...prompt,append:next}}}}}
}

function headerValue(headers:unknown,name:string){
 if(Array.isArray(headers)){
  for(const item of headers)if(fields(item)&&typeof item.name==='string'&&item.name.toLowerCase()===name.toLowerCase()&&typeof item.value==='string')return item.value
 }else if(fields(headers)){
  for(const [key,value] of Object.entries(headers))if(key.toLowerCase()===name.toLowerCase()&&typeof value==='string')return value
 }
}
function setHeader(headers:unknown,name:string,value:string){
 if(Array.isArray(headers)){
  let found=false
  const next=headers.map(item=>{
   if(fields(item)&&typeof item.name==='string'&&item.name.toLowerCase()===name.toLowerCase()){found=true;return {...item,value}}
   return item
  })
  if(!found)next.push({name,value})
  return next
 }
 if(fields(headers)){
  const next:{[key:string]:unknown}={...headers}
  for(const key of Object.keys(next))if(key.toLowerCase()===name.toLowerCase())delete next[key]
  next[name]=value
  return next
 }
 return [{name,value}]
}
function envValue(env:unknown,name:string){
 if(Array.isArray(env)){
  for(const item of env)if(fields(item)&&item.name===name&&typeof item.value==='string')return item.value
 }else if(fields(env)&&typeof env[name]==='string')return env[name] as string
}
function setEnv(env:unknown,name:string,value:string){
 if(Array.isArray(env)){
  let found=false
  const next=env.map(item=>{
   if(fields(item)&&item.name===name){found=true;return {...item,value}}
   return item
  })
  if(!found)next.push({name,value})
  return next
 }
 if(fields(env))return {...env,[name]:value}
 return [{name,value}]
}
function isHttpServer(server:Fields){return server.type==='http'||Array.isArray(server.headers)||typeof server.url==='string'&&server.command===undefined}
function applyVisualHint(params:Fields,desired:HintValue,env:NodeJS.ProcessEnv){
 const servers=params.mcpServers
 if(!Array.isArray(servers))return
 const index=servers.findIndex(server=>fields(server)&&server.name==='tern-orchestration')
 if(index<0)return
 const server=servers[index] as Fields
 const http=isHttpServer(server)
 const explicit=http?headerValue(server.headers,'x-tern-visual-hint'):envValue(server.env,'TERN_ORCH_VISUAL_HINT')
 const current=http?explicit??env.TERN_ORCH_VISUAL_HINT
  :explicit??(desired==='0'?env.TERN_ORCH_VISUAL_HINT:undefined)
 const needed=desired==='1'?current!=='1':current!==undefined&&current!=='0'
 if(!needed)return
 const nextServer=http?{...server,headers:setHeader(server.headers,'x-tern-visual-hint',desired)}
  :{...server,env:setEnv(server.env,'TERN_ORCH_VISUAL_HINT',desired)}
 const mcpServers=servers.slice()
 mcpServers[index]=nextServer
 return {...params,mcpServers}
}

export function mcpMiddleware(agent:string,env:NodeJS.ProcessEnv=process.env):AcpMiddleware{
 const {TERN_ORCH_MCP_URL:url,TERN_ORCH_MCP_TOKEN:token}=env
 if(!url||!token||providerProfile(agent).id==='devin')return {}
 let http=false
 return {
  onInitializeResult(result){
   const caps=fields(result)?result.agentCapabilities:undefined
   const mcp=fields(caps)?caps.mcpCapabilities:undefined
   http=fields(mcp)&&mcp.http===true
  },
  onClientRequest(message){
   if(message.method==='initialize')http=false
   if(!http||!openMethods[message.method]||!fields(message.params))return
   const servers=message.params.mcpServers
   if(!Array.isArray(servers))return
   const name='tern-orchestration',index=servers.findIndex(server=>fields(server)&&server.name===name)
   if(index<0)return
   const existing=servers[index] as Fields
   const preserved=Array.isArray(existing.headers)
    ?existing.headers.filter(header=>fields(header)&&String(header.name).toLowerCase()!=='authorization')
    :[]
   const mcpServers=servers.filter((server,i)=>i===index||!(fields(server)&&server.name===name))
   mcpServers[index]={type:'http',name,url,headers:[{name:'Authorization',value:'Bearer '+token},...preserved]}
   return {...message,params:{...message.params,mcpServers}}
  },
 }
}

const agyLazyMcp='For tern-orchestration MCP tools: if they are exposed only through call_mcp_tool, call call_mcp_tool with ServerName: use the exact advertised server name for tern-orchestration, including suffix (see <mcp_servers>), ToolName (e.g. "delegate_task"), and Arguments as an object; never invent a server name or invoke lazy tools by bare name. If the tools are exposed directly, call them directly.'

function isRejectedAppend(error:unknown){
 if(!fields(error))return false
 const code=error.code,message=typeof error.message==='string'?error.message:''
 return (code===-32602||code===-32600)&&/(?:system[ _-]?prompt|antigravity[ _-]?system[ _-]?prompt)/i.test(message)
}

export interface VisualMiddlewareOptions{env?:NodeJS.ProcessEnv}

export function visualMiddleware(agent:string,guidance:string|(()=>string)=visualGuidance,options:VisualMiddlewareOptions|NodeJS.ProcessEnv={env:process.env}):AcpMiddleware{
 const configured=options as VisualMiddlewareOptions
 const env:NodeJS.ProcessEnv=fields(configured.env)?configured.env as NodeJS.ProcessEnv:Object.keys(options).length?options as NodeJS.ProcessEnv:process.env
 const providerId=providerProfile(agent).id
 const isAgy=providerId==='agy'
 const isCopilot=providerId==='copilot'
 const guidanceAt=()=>typeof guidance==='function'?guidance():guidance
 let route:VisualRoute|undefined
 const rejected=new Set<string>()
 const injected=new Set<string>()
 const pendingLoads=new Map<string,{sessionId:string;arm:boolean}>()
 const armed=new Set<string>()
 const sessionGuidance=new Map<string,Set<string>>()
 const prompts=new Map<string,number>()
 const promptSessions=new Map<string,string>()
 const replayKnown=new Map<string,Set<string>>()
 const keyOf=(message:AcpMessage)=>`${typeof message.id}:${message.id}`
 const isLoadMethod=(method:string)=>method==='session/load'||method==='session/resume'
 const isGuidanceReplay=(sessionId:string,text:string)=>{
  if(sessionGuidance.get(sessionId)?.has(text))return true
  const known=replayKnown.get(sessionId)
  if(!known)return false
  if(known.has(text))return true
  for(const item of known)if(item&&text.startsWith(item+'\n\n'))return true
  return emojiReplay(text)
 }
 const retryFallback=(original:AcpMessage)=>{
  const originalParams=fields(original.params)?original.params:undefined
  if(!originalParams)return
  const hinted=applyVisualHint(originalParams,'1',env)
  return hinted?{...original,params:hinted}:undefined
 }
 const rejectWith=(key:string|undefined)=>(error:unknown)=>{
  if(!isRejectedAppend(error))return false
  if(key)rejected.add(key)
  return true
 }
 const copilotOpen=(message:AcpMessage,params:Fields,method:string)=>{
  const directory=hasCopilotDirectory(env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS)
  const mcpEntry=hasOrchestration(params)
  const routeAtOpen=route
  const key=routeAtOpen?`${routeAtOpen}:${method}`:undefined
  const supported=routeAtOpen==='standard'
  if(directory){
   const emoji=env.TERN_EMOJI_GUIDANCE
   if(!emoji)return
   if(mcpEntry){
    const hinted=applyVisualHint(params,'1',env)
    return hinted?{...message,params:hinted}:undefined
   }
   if(!supported||(key&&rejected.has(key)))return
   const targets=new Set<string>([emoji])
   const result=appendPrompt(params,emoji,injected,targets)
   if(result.kind==='blocked')return
   if(result.kind==='unchanged')return
   for(const target of targets)injected.add(target)
   return optionalTransform({...message,params:result.params},rejectWith(key))
  }
  const text=guidanceAt()
  if(!text)return
  if(mcpEntry&&env.TERN_EMOJI_GUIDANCE){
   const hinted=applyVisualHint(params,'1',env)
   return hinted?{...message,params:hinted}:undefined
  }
  const canPrompt=supported&&!(key&&rejected.has(key))
  const targets=new Set<string>([text])
  let current=params,blocked=false,promptChanged=false
  if(canPrompt){
   const result=appendPrompt(current,text,injected,targets)
   if(result.kind==='blocked')blocked=true
   else{
    if(result.kind==='changed'){current=result.params;promptChanged=true}
    for(const target of targets)injected.add(target)
   }
  }
  let desired:HintValue|undefined
  if(blocked)desired=undefined
  else if(canPrompt)desired='0'
  else desired='1'
  if(desired&&mcpEntry){
   const hinted=applyVisualHint(current,desired,env)
   if(hinted)current=hinted
  }
  if(current===params)return
  const transformed={...message,params:current}
  if(canPrompt&&!blocked&&promptChanged)return optionalTransform(transformed,rejectWith(key),(_error,original)=>retryFallback(original))
  return transformed
 }
 return {
  onInitializeResult(result){
   const caps=fields(result)?result.agentCapabilities:undefined
   if(!fields(caps)){route=undefined;return}
   const resultMeta=fields(result._meta)?result._meta:undefined
   const capMeta=fields(caps._meta)?caps._meta:undefined
   const meta=resultMeta||capMeta?{...resultMeta,...capMeta}:undefined
   const session=caps.sessionCapabilities
   const agy=fields(meta)?meta.antigravity:undefined
   const antigravityPrompt=fields(agy)?agy.systemPrompt:undefined
   if(supportsSystemPrompt(fields(session)?session.systemPrompt:undefined)||supportsSystemPrompt(caps.systemPrompt)||supportsSystemPrompt(fields(meta)?meta.systemPrompt:undefined))route='standard'
   else if(isAgy&&fields(antigravityPrompt)&&antigravityPrompt.append===true)route='antigravity'
   else route=undefined
  },
  onAgentResponse(message,context){
   const request=context.request
   if(!request)return
   const key=keyOf({id:request.id} as AcpMessage)
   if(isLoadMethod(request.method)){
    const pending=pendingLoads.get(key)
    pendingLoads.delete(key)
    if(message.error==null&&fields(message.result)){
     const sessionId=typeof message.result.sessionId==='string'?message.result.sessionId:pending?.sessionId??request.sessionId
     if(sessionId&&pending?.arm)armed.add(sessionId)
     else if(sessionId)armed.delete(sessionId)
    }
   }else if(request.method==='session/prompt'){
    const sessionId=promptSessions.get(key)??request.sessionId
    promptSessions.delete(key)
    if(sessionId){
     const count=(prompts.get(sessionId)??0)-1
     if(count>0)prompts.set(sessionId,count)
     else prompts.delete(sessionId)
    }
   }else if(request.method==='session/new'||request.method==='session/fork'){
    if(typeof message.result?.sessionId==='string')armed.delete(message.result.sessionId)
   }
  },
  onAgentNotification(message){
   if(!isAgy||message.method!=='session/update'||!fields(message.params))return
   const params=message.params
   const sessionId=typeof params.sessionId==='string'?params.sessionId:undefined
   const update=fields(params.update)?params.update:undefined
   if(!sessionId||!update||update.sessionUpdate!=='user_message_chunk')return
   const content=fields(update.content)?update.content:undefined
   if(!content||content.type!=='text'||typeof content.text!=='string')return
   if(isGuidanceReplay(sessionId,content.text))return null
  },
  onClientRequest(message){
   if(message.method==='initialize'){
    route=undefined;rejected.clear();pendingLoads.clear();armed.clear();sessionGuidance.clear();prompts.clear();promptSessions.clear();replayKnown.clear();return
   }
   if(message.method==='session/prompt'){
    if(!fields(message.params))return
    const params=message.params,key=keyOf(message)
    const sessionId=typeof params.sessionId==='string'?params.sessionId:undefined
    if(sessionId){prompts.set(sessionId,(prompts.get(sessionId)??0)+1);promptSessions.set(key,sessionId)}
    if(!isAgy||!sessionId||!armed.has(sessionId)||(prompts.get(sessionId)??0)>1)return
    const prompt=params.prompt
    if(!Array.isArray(prompt)||!isNormalPrompt(prompt))return
    const text=guidanceAt()
    if(!text)return
    if(prompt.some(block=>fields(block)&&isAssistantOnly(block)&&block.type==='text'&&block.text===text)){armed.delete(sessionId);return}
    armed.delete(sessionId)
    let own=sessionGuidance.get(sessionId)
    if(!own){own=new Set();sessionGuidance.set(sessionId,own)}
    own.add(text)
    return {...message,params:{...params,prompt:[...prompt,{type:'text',text,annotations:{audience:['assistant']}}]}}
   }
   if(!openMethods[message.method]||!fields(message.params))return
   const params=message.params,method=message.method
   const routeAtOpen=route
   if(isAgy&&isLoadMethod(method)&&typeof params.sessionId==='string'){
    const sessionId=params.sessionId
    if(!replayKnown.has(sessionId)){
     const known=new Set<string>()
     const current=guidanceAt()
     if(current)known.add(current)
     const visuals=visualGuidance({...env,TERN_ORCH_VISUALS:'1',TERN_EMOJI_GUIDANCE:'',TERN_ORCH_VISUAL_HINT:'0'})
     if(visuals)known.add(visuals)
     if(env.TERN_EMOJI_GUIDANCE)known.add(env.TERN_EMOJI_GUIDANCE)
     replayKnown.set(sessionId,known)
    }
   }
   if(isCopilot)return copilotOpen(message,params,method)
   if(isAgy&&isLoadMethod(method)&&typeof params.sessionId==='string'){
    pendingLoads.set(keyOf(message),{sessionId:params.sessionId,arm:routeAtOpen!=='standard'&&!hasExplicitPromptOverride(params)})
   }
   const text=guidanceAt()
   if(!text)return
   const supported=routeAtOpen==='standard'||(routeAtOpen==='antigravity'&&isAgy&&(method==='session/new'||method==='session/fork'))
   const key=routeAtOpen?`${routeAtOpen}:${method}`:undefined
   const canPrompt=supported&&!(key&&rejected.has(key))
   const lazy=isAgy&&supported&&hasOrchestration(params)
   const targets=new Set<string>([text])
   if(lazy)targets.add(agyLazyMcp)
   let current=params,blocked=false,promptChanged=false
   if(canPrompt){
    const append=routeAtOpen==='standard'?appendPrompt:appendAntigravity
    const first=append(current,text,injected,targets)
    if(first.kind==='blocked')blocked=true
    else{
     if(first.kind==='changed'){current=first.params;promptChanged=true}
     if(lazy){
      const second=append(current,agyLazyMcp,injected,targets)
      if(second.kind==='blocked')blocked=true
      else if(second.kind==='changed'){current=second.params;promptChanged=true}
     }
     if(!blocked)injected.add(text)
    }
   }
   let desired:HintValue|undefined
   if(blocked)desired=undefined
   else if(canPrompt)desired='0'
   else if(isAgy&&isLoadMethod(method)&&routeAtOpen!=='standard'&&!hasExplicitPromptOverride(params))desired='0'
   else desired='1'
   if(desired){
    const hinted=applyVisualHint(current,desired,env)
    if(hinted)current=hinted
   }
   if(current===params)return
   const transformed={...message,params:current}
   if(canPrompt&&!blocked&&promptChanged)return optionalTransform(transformed,rejectWith(key),(_error,original)=>retryFallback(original))
   return transformed
  },
 }
}

const serialize=(value:AcpMessage|AcpFrame)=>typeof value==='string'?value:Buffer.isBuffer(value)?value.toString('utf8'):JSON.stringify(value)

export class VisualRelay{
 private readonly gateway:AcpGateway
 constructor(agent:string,guidance:string|(()=>string),send:(line:string)=>void,receive:(line:string)=>void,env:NodeJS.ProcessEnv=process.env){
  this.gateway=new AcpGateway({
   middleware:[mcpMiddleware(agent,env),visualMiddleware(agent,guidance,{env})],
   sendToAgent:value=>send(serialize(value)),
   sendToClient:value=>receive(serialize(value)),
  })
 }
 fromClient(line:string){void this.gateway.fromClient(line)}
 fromAgent(line:string){void this.gateway.fromAgent(line)}
}

export async function runVisualBridge(agent:string,command:string[],opts:AcpGatewayRunOptions={}):Promise<number>{
 if(!command.length||!command[0])throw new Error('visual bridge requires a command executable')
 if(providerProfile(agent).id==='copilot'){
  const {runCopilotAcpBridge}=await import('./copilot-acp-bridge')
  return runCopilotAcpBridge(command,{...opts,visuals:true})
 }
 const env={...process.env,...opts.env}
 const guidance=()=>visualGuidance(env)
 return runAcpGateway(command,{...opts,provider:agent,middleware:[
  mcpMiddleware(agent,env),
  visualMiddleware(agent,guidance,{env}),
  mediaAttachmentMiddleware(env.TERN_ORCH_JOB_SINK),
  orchMcpAutoApproveMiddleware(agent,{enabled:env.TERN_ORCH_AUTO_APPROVE_MCP!=='0'}),
  modePersistenceMiddleware(agent,{env}),
  liveModeMiddleware(env.TERN_ORCH_JOB_SINK),
  steeringBridgeMiddleware(agent),
  ...(opts.middleware??[]),
 ]})
}
