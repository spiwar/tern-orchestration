import {formatModelLabel} from './model-icons'
import {shellIntent,shellWrapper,unwrapShellCommand} from './shell-intent'
import type {ToolEvent} from './types'
export {shellIntent,unwrapShellCommand}

type Props=Record<string,any>
type Node={id:string;k:string;p?:Props;c?:Node[]}
type Tracked={k:string;parentId:string;children:string[];text:string;value?:unknown;role?:string;status?:string;tone?:string}

const commandToolVerbs=new Set(['bash','ran','run','shell','terminal','execute','exec'])
const patternToolVerbs=new Set(['grep','glob','rg','find'])
const queryToolVerbs=new Set(['search','query','web search'])
const pathToolVerbs=new Set(['read','edit','write','open','delete','move','copy','list','ls','notebook'])
function pathLikeTarget(target:string,allowSpaces=false){
 return /^(?:[A-Za-z]:[\\/]|\\\\|\/|~[\\/]|\.{1,2}[\\/]|(?:[\w. -]+[\\/])+)/.test(target)
  ||(allowSpaces||!target.includes(' '))&&/^\S+(?: +\S+)*\.[A-Za-z0-9]{1,12}(?::\d+(?:-\d+)?)?$/.test(target)
}
function inferToolTargetKind(verb:string|undefined,target:string){
 const name=(verb??'').toLowerCase().split(/\s+/,1)[0]
 if(commandToolVerbs.has(name))return 'command'
 if(patternToolVerbs.has(name))return 'pattern'
 if(queryToolVerbs.has(name))return 'query'
 if(pathToolVerbs.has(name)||pathLikeTarget(target))return 'path'
 return 'text'
}
const toolVerbPattern=/^(Read|Edit|Write|Open|Delete|Move|Copy|Bash|Ran|Run|Shell|Terminal|Execute|Grep|Glob|Rg|Search|List|LS)\s+(.+)$/
const toolVerbFillers:Record<string,RegExp>={Read:/^(?:file|at)(?:\s+|$)/,Edit:/^file(?:\s+|$)/,Write:/^(?:file|to)(?:\s+|$)/,Run:/^command(?:\s+|$)/,Execute:/^command(?:\s+|$)/,Search:/^for(?:\s+|$)/,List:/^(?:files|directory|dir)(?:\s+|$)/}
function splitToolHead(title:string){
 const match=title.match(toolVerbPattern)??title.match(/^(PowerShell|Exec|Eval|Patch|Apply|NotebookEdit|Find|Web Search)\s+(.+)$/i)
 if(!match)return
 const [,verb,rest]=match
 if(/^(?:Run|Execute)$/.test(verb)&&!/^command\s+/.test(rest)&&!shellWrapper(rest))return
 const target=rest.trim().replace(toolVerbFillers[verb]??/^$/,'').trim()
 if(!target)return
 if(pathToolVerbs.has(verb.toLowerCase())){
  const quoted=target.match(/^([`"'])(.+)\1$/)
  if(quoted&&!quoted[2].includes(quoted[1]))return {title:verb,target:quoted[2]}
  if(!/[/\\]/.test(target)&&/^(?:the|an?|these|those|all|this|that)\s+/i.test(target))return
  if(/^[^/\\]+\s+(?:in|from|to|at|for|of|using|with|inside|into|about)\s+/i.test(target))return
  if(!pathLikeTarget(target,true)&&/\s/.test(target))return
 }
 return {title:verb,target}
}
function inlineShellCommand(verb:string,target:string){
 if(accessFor(icon(verb))!=='execute')return false
 if(shellWrapper(target))return true
 if(verb==='PowerShell'&&/^[A-Z][a-z]+-[A-Z]\w*$/.test(target))return true
 return /^(?:git (?:status|diff|log)|(?:bun|npm|cargo) test|bunx tsc|(?:rg|cat) \S+|ls|pytest|tsc)(?:\s+--?\S+)*$/.test(target)
}

const icons:Record<string,string>={
 read:'read',open:'read',list:'ls',ls:'ls',grep:'grep',rg:'grep',glob:'glob',find:'find',search:'search',query:'search',
 web:'web',websearch:'web',webfetch:'fetch',fetch:'fetch',browser:'browser',lsp:'lsp',
 edit:'edit',write:'write',delete:'edit',move:'edit',copy:'write',patch:'edit',apply:'edit',applypatch:'edit',notebookedit:'edit',
 bash:'bash',shell:'shell',terminal:'bash',run:'bash',ran:'bash',execute:'bash',exec:'bash',powershell:'bash',eval:'eval',
 runcommand:'bash',execcommand:'bash',shellcommand:'bash',readfile:'read',writefile:'write',editfile:'edit',
 python:'python',proc:'proc',task:'task',todo:'todo',mcp:'mcp',
}
function icon(value:unknown){
 if(typeof value!=='string')return
 const key=value.trim().toLowerCase().replace(/[_-]/g,'').replace(/^web (search|fetch)$/,'web$1')
 if(Object.hasOwn(icons,key))return icons[key]
}
function isCodeLabel(value:string){
 const label=value.trim()
 if(!label)return false
 if(icon(label))return true
 if(/^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)+$/i.test(label))return true
 if(/^[a-z0-9][\w.-]*(?:[/\\][\w.-]+)+$/i.test(label))return true
 if(/^\$?[A-Za-z_][A-Za-z0-9_:]*=|;|&&|\|\||\$\(|`/.test(label))return true
 return /^(?:run|execute)\s+(?:a\s+)?command$|^(?:bash|shell|terminal|powershell|exec|cmd)(?:\s+(?:command|shell|tool))?$/i.test(label)
}
type ShellIntentFn=(script:string)=>string|undefined
function shellIntentReader():ShellIntentFn{
 let previousCommand:string|undefined
 let previousScript:string|undefined
 let result:string|undefined
 return command=>{
  if(command===previousCommand)return result
  previousCommand=command
  const script=unwrapShellCommand(command)
  if(script!==previousScript){
   previousScript=script
   result=shellIntent(script)
  }
  return result
 }
}
function shellDisplay(command:string,title?:string,intent:ShellIntentFn=shellIntent){
 const wrapped=shellWrapper(command)
 const target=wrapped?.script??command
 const shell=wrapped?.powershell||title==='PowerShell'?'PowerShell':'Bash'
 return {target,title:intent(target)??shell,shell,wrapped:!!wrapped}
}
export function summarizeShellCommand(command:string){
 return shellDisplay(command).title
}
function accessFor(name?:string){
 switch(name){
  case 'write':case 'edit':return 'write'
  case 'bash':case 'shell':case 'eval':case 'python':return 'execute'
  case 'read':case 'ls':case 'grep':case 'glob':case 'find':case 'search':case 'web':case 'fetch':case 'browser':return 'read'
 }
}
const toolTitles:Record<string,string>={
 read_worker:'Read worker',list_agents:'List agents',delegate_task:'Delegate task',send_to_worker:'Send to worker',
 stop_worker:'Stop worker',render_widget:'Render widget',report_done:'Report done',ask_coordinator:'Ask coordinator',
 handoff_session:'Hand off session',read_handoff:'Read handoff',reply_to_worker:'Reply to worker',
 message_session:'Message session',message_worker:'Message worker',annotate_chat:'Annotate chat',
 list_hosts:'List hosts',remote_exec:'Run remote',remote_job:'Remote job',remote_transfer:'Transfer files',
}
const remoteTools:Record<string,true>={list_hosts:true,remote_exec:true,remote_job:true,remote_transfer:true}
export function isRemoteTool(tool:string){return Object.hasOwn(remoteTools,tool)}
const ternServerAlias=/^tern-orchestration_[0-9a-f]{8}$/
function isTernServer(server:string){return server==='tern-orchestration'||ternServerAlias.test(server)}
function canonicalServer(server:string){return isTernServer(server)?'tern-orchestration':server}
export function mcpCall(title:string,props:Props={}){
 const called=/^Called ([\w.-]+) from ([\w.-]+)$/i.exec(title)
 if(called)return {server:canonicalServer(called[2]),tool:called[1]}
 const prefixed=/^mcp__(.+?)__([\w.-]+)$/.exec(title)
 if(prefixed)return {server:canonicalServer(prefixed[1]),tool:prefixed[2]}
 const pair=/^([a-z0-9][a-z0-9_.-]*):\s+([\w.-]+)$/.exec(title)
 if(pair&&!icon(pair[1]))return {server:canonicalServer(pair[1]),tool:pair[2]}
 const slash=/^([a-z0-9][\w.-]*)\/([\w-]+)$/i.exec(title)
 if(!slash||props.command||props.targetKind==='path')return
 if(props.name!=='mcp'&&!/[-_]/.test(slash[1]))return
 const target=typeof props.target==='string'?props.target.trim():''
 const args=/^(?:[\w.-]+\s*=|\{)/.test(target)
 if(props.targetKind==='command'&&!(args&&isTernServer(slash[1])&&ternTools.has(slash[2])))return
 if(target&&!args&&(target===title||target.startsWith(title+' ')||accessFor(icon(props.name))==='execute'||shellWrapper(target)||shellIntent(target)))return
 return {server:canonicalServer(slash[1]),tool:slash[2]}
}
function summaryText(value:string,key:string){
 return value.replace(/(?:(?<!\w)|(?<=\\[nt]))(?:[a-zA-Z]:\\|\\\\|\.{1,2}\\)[^\s"<>|]*|\\[nt"]/g,part=>{
  if(part==='\\n')return '\n'
  if(part==='\\t')return '\t'
  if(part==='\\"'&&key!=='task')return '"'
  return part
 })
}
function mcpFields(target:string,coordinator=false){
 const values:[string,string][]=[]
 const field=/\s*([\w.-]+)\s*=\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[\w.-]+)\s*(?:,|$)/y
 const wrapped=/\s*([\w.-]+)\s*=\s*(\{.*?\}|\[.*?\])\s*(?:,(?=\s*[\w.-]+\s*=)|$)/sy
 const text=/\s*(task|answer|message|brief|next_step|summary|title|note|quote|to|badge)\s*=\s*([\s\S]*?)(?:,(?=\s*[\w.-]+\s*=)|$)/y
 for(let at=0;at<target.length;){
  field.lastIndex=wrapped.lastIndex=text.lastIndex=at
  const match=field.exec(target)??(coordinator&&(wrapped.exec(target)??text.exec(target)))
  if(!match)return
  at+=match[0].length
  const [,key,raw]=match
  if(coordinator&&raw.startsWith('"')&&raw.endsWith('"')){
   if(key==='Arguments'){
    try{values.push([key,JSON.parse(raw)]);continue}catch{}
   }
   values.push([key,summaryText(raw.slice(1,-1),key)])
   continue
  }
  const value=/^["']/.test(raw)&&raw.endsWith(raw[0])?raw.slice(1,-1).replace(/\\(["'\\])/g,'$1'):raw
  values.push([key,value])
 }
 return values
}
function mcpTarget(target:string){
 return mcpFields(target)?.map(([key,value])=>value&&/^(worker_id|view|dispatch_id|handoff_id)$/.test(key)?value:key+'='+value).join(' · ')??target
}
type WorkerResolver=(id:string)=>string|undefined
const workerTools=new Set(['send_to_worker','reply_to_worker','read_worker','stop_worker'])
const coordinatorTools=new Set([...workerTools,'delegate_task','message_session','handoff_session','list_agents','read_handoff','render_widget','annotate_chat','list_hosts','remote_exec','remote_job','remote_transfer'])
const ternTools=new Set([...coordinatorTools,'message_worker'])
function jsonObject(value:unknown):Props|undefined{
 if(typeof value==='string'&&value.trimStart().startsWith('{')){
  try{value=JSON.parse(value)}catch{return}
 }
 if(value&&typeof value==='object'&&!Array.isArray(value))return value
}
function workerArgs(target:unknown){
 const object=jsonObject(target)
 if(object)return object
 if(typeof target!=='string')return
 const fields=mcpFields(target.replace(/,\s*(?:…|\.\.\.)\s*$/,''),true)
 if(!fields)return
 const args=Object.fromEntries(fields)
 for(const key of ['pins','worker_ids'])if(args[key]?.startsWith('[')){
  try{args[key]=JSON.parse(args[key])}catch{}
 }
 return args
}
type McpCall={server:string;tool:string;wrapper?:Props}
function toolCall(props:Props):McpCall|undefined{
 const title=typeof props.title==='string'?props.title.trim():''
 const name=String(props.name??'')
 const role=typeof props.role==='string'?props.role.replace(/^omp\.tool\./,''):''
 const call=mcpCall(title,props)??mcpCall(name,props)??(role.startsWith('mcp__')?mcpCall(role,props):undefined)
 if(call)return call
 if(![name,title,role].includes('call_mcp_tool')){
  const tool=[name,role,title].find(key=>ternTools.has(key))
  if(tool&&!props.command&&props.targetKind!=='path'&&!(props.targetKind==='command'&&accessFor(icon(name))==='execute'))return {server:'tern-orchestration',tool}
  return
 }
 const wrapper={...workerArgs(props.target),...workerArgs(props.rawInput)}
 if(!isTernServer(wrapper?.ServerName)||typeof wrapper.ToolName!=='string')return
 return {server:canonicalServer(wrapper.ServerName),tool:wrapper.ToolName,wrapper}
}
function isWorkerCall(call?:McpCall){
 return !!call&&isTernServer(call.server)&&workerTools.has(call.tool)
}
export type CoordinatorCall={tool:string;args:Props;result?:Props;settled?:boolean;failed?:boolean;nativeKey?:string;authoritative?:boolean}
export type ToolDetailQuery=
 |{tool:'message_session'|'handoff_session'|'reply_to_worker';id:string}
 |{tool:'send_to_worker';worker_id:string;dispatch_id?:string;message_id?:string;delivery?:string;prefix?:string}
 |{tool:'annotate_chat';ids:string}
 |{tool:'omp';id:string;name:string}
export function incompleteArgument(value:unknown){
 return typeof value!=='string'||!value.trim()||value.trimEnd().endsWith('…')
}
export function toolDetailQuery({tool,args,result,settled,failed,nativeKey}:CoordinatorCall):ToolDetailQuery|undefined{
 if(failed||result?.ok===false||result?.error)return
 if(nativeKey)return coordinatorTools.has(tool)&&settled&&!/\s/.test(nativeKey)?{tool:'omp',id:nativeKey,name:tool}:undefined
 const field=(key:string)=>{
  const value=result?.[key]||args[key]
  return incompleteArgument(value)?'':String(value)
 }
 switch(tool){
  case 'message_session':{
   const id=field('message_id')
   if(id&&incompleteArgument(args.message))return {tool,id}
   break
  }
  case 'reply_to_worker':{
   if(result?.status==='pending'||!settled&&result?.ok!==true&&typeof result?.answer!=='string')return
   const id=field('question_id')
   if(id&&incompleteArgument(args.answer))return {tool,id}
   break
  }
  case 'handoff_session':{
   const id=field('handoff_id')
   if(id&&(incompleteArgument(args.brief)||incompleteArgument(args.next_step)))return {tool,id}
   break
  }
  case 'send_to_worker':{
   if(args.worker_ids!=null||Array.isArray(result?.results))return
   const worker_id=field('worker_id'),dispatch_id=field('dispatch_id'),message_id=field('message_id'),delivery=field('delivery')
   if(!worker_id||!incompleteArgument(args.task))return
   const queued=delivery==='queued'||delivery==='waiting_for_tool'||!delivery&&!!message_id
   const lookup=queued?message_id:dispatch_id
   if(!lookup&&delivery!=='adapter_started')return
   const prefix=typeof args.task==='string'?args.task.trimEnd().replace(/…$/,'').replace(/\n/g,'\\n').replace(/\t/g,'\\t'):''
   return {tool,worker_id,...(lookup&&(queued?{message_id}:{dispatch_id})),...(delivery&&{delivery}),...(prefix&&{prefix})}
  }
  case 'annotate_chat':{
   const ids=result?.ids??args.ids
   if(args.action==='clear'||!Array.isArray(ids)||!ids.length||ids.some(incompleteArgument))break
   const pins=Array.isArray(args.pins)?args.pins:args.quote?[args]:[]
   if(pins.length!==ids.length||pins.some(pin=>[pin?.quote,pin?.badge,pin?.note].some(incompleteArgument)))return {tool,ids:ids.join(',')}
  }
 }
}
function remoteArg(value:unknown){
 if(typeof value!=='string'||!/^\s*[\[{]/.test(value))return value
 try{return JSON.parse(value)}catch{return value}
}
function coordinatorArgs(call:McpCall,props:Props){
 const raw=jsonObject(props.rawInput)
 let args:Props
 if(call.wrapper){
  const {ServerName,ToolName,Arguments,...rest}=call.wrapper
  args={...rest,...jsonObject(Arguments)}
 }else args={...workerArgs(props.target),...(jsonObject(raw?.arguments)??raw)}
 if(isRemoteTool(call.tool))for(const key of Object.keys(args))args[key]=remoteArg(args[key])
 return args
}
export function acpToolIdentity(props:Props){
 const call=toolCall(props)
 const coordinator:CoordinatorCall|undefined=call&&isTernServer(call.server)&&coordinatorTools.has(call.tool)
  ?{tool:call.tool,args:coordinatorArgs(call,props)}:undefined
 return {delegate:coordinator?.tool==='delegate_task',workerControl:isWorkerCall(call),coordinator}
}
function remoteHost(value:unknown){
 const endpoint=jsonObject(value)
 return endpoint&&typeof endpoint.host==='string'?endpoint.host:undefined
}
function coordinatorHeading(tool:string,args:Props,result?:Props){
 const model=formatModelLabel(result?.model??args.model,result?.effort??args.effort)
 let title=toolTitles[tool],target:string|undefined
 switch(tool){
  case 'list_hosts':
   target=Array.isArray(args.toolchains)&&args.toolchains.length?args.toolchains.join(', '):undefined
   break
  case 'remote_exec':
   target=typeof args.host==='string'?args.host:''
   break
  case 'remote_job':{
   const action=typeof args.action==='string'?args.action:''
   title=action==='list'?'List jobs':action==='status'?'Job status':action==='wait'?'Wait for job':action==='output'?'Read job output':action==='cancel'?'Cancel job':title
   target=[typeof args.stream==='string'?args.stream:undefined,Number.isSafeInteger(args.offset)&&args.offset>0?'offset '+args.offset:undefined].filter(Boolean).join(' · ')
   break
  }
  case 'remote_transfer':
   target=[remoteHost(args.source),remoteHost(args.destination),typeof args.strategy==='string'?args.strategy:undefined].filter(Boolean).join(' · ')
   break
  case 'message_session':
   title=args.reply_to?'Replied to':'Sent to'
   target=[result?.to?.name||args.to||'peer',preview(args.message)].filter(Boolean).join(' · ')
   break
  case 'handoff_session':
   title='Hand off'
   target=[model||args.agent||result?.target_agent||result?.agent,(args.placement??result?.placement)==='split'?'Split':'New tab',preview(args.next_step||args.brief)].filter(Boolean).join(' · ')
   break
  case 'delegate_task':target=[args.name,model||args.agent,preview(args.task)].filter(Boolean).join(' · ');break
  case 'list_agents':target=args.agent;break
  case 'read_handoff':target=[args.handoff_id??result?.handoff_id,'offset '+(args.offset??result?.offset??0)].filter(Boolean).join(' · ');break
  case 'render_widget':
   title='Render '+(args.kind||result?.kind||'widget')
   target=preview(args.title||result?.title||args.summary)
   break
  case 'annotate_chat':{
   const count=Array.isArray(args.pins)?args.pins.length:result?.count??(args.quote?1:0)
   if(args.action==='clear'||result?.cleared){title='Clear annotations';target=args.id}
   else if(count)target=count+' review pin'+(count===1?'':'s')
   break
  }
 }
 return {title,target:typeof target==='string'?target:''}
}
function preview(value:unknown){
 if(typeof value!=='string')return
 const line=value.replace(/\s+/g,' ').trim()
 const chars=Array.from(line)
 return chars.length>80?chars.slice(0,79).join('').trimEnd()+'…':line
}
export function deliveryLabel(result?:Props){
 if(!result)return
 switch(result.delivery){
  case 'started':return 'Started'
  case 'steered':return 'Steered'
  case 'queued':return result.steer_fallback===true?'Queued after steer fallback':'Queued'
  case 'steer_fallback':return 'Queued after steer fallback'
  case 'interrupted':return 'Interrupted'
  case 'adapter_started':return 'Separate turn started'
  case 'waiting_for_tool':return 'Waiting for tool'
 }
}
function workerHeading(tool:string,args:Props,resolve?:WorkerResolver,result?:Props){
 const id=args.worker_id??args.question_id??result?.worker_id
 const worker=typeof id==='string'?resolve?.(id)??id:undefined
 let title=toolTitles[tool],detail:string|undefined
 if(tool==='send_to_worker'){
  const batch=args.worker_ids!=null||Array.isArray(result?.results)
  const noun=batch?'workers':'worker'
  title=args.mode==='steer'?'Steer '+noun:args.mode==='steer_after_tool'?'Steer '+noun+' after tool'
   :args.mode==='interrupt'?'Interrupt '+noun:'Send to '+noun
  detail=preview(args.task)
  if(batch){
   const count=Array.isArray(args.worker_ids)?args.worker_ids.length:result?.results?.length
   return {title,target:[count&&count+' recipient'+(count===1?'':'s'),detail].filter(Boolean).join(' · ')}
  }
 }else if(tool==='read_worker'){
  const view=args.view??result?.view??(worker?'summary':undefined)
  const raw=args.offset??result?.offset
  const offset=typeof raw==='string'?Number(raw):raw
  if(['summary','transcript','tools'].includes(view))detail=view+(Number.isSafeInteger(offset)&&offset>0?' · offset '+offset:'')
 }else if(tool==='stop_worker'){
  if(args.close===true||args.close==='true')title='Close worker'
 }else detail=preview(args.answer)
 return {title,target:[worker,detail].filter(Boolean).join(' · ')}
}
type Counts={added:number;removed:number}
function addCounts(total:Counts,part:Counts){
 total.added+=part.added
 total.removed+=part.removed
}
function diffCounts({hunks,text}:Props):Counts{
 let added=0,removed=0
 const count=(line:unknown)=>{
  if(typeof line!=='string')return
  if(line.startsWith('+'))added++
  if(line.startsWith('-'))removed++
 }
 if(Array.isArray(hunks)){
  for(const hunk of hunks)if(Array.isArray(hunk?.lines))for(const line of hunk.lines)count(line)
 }else if(typeof text==='string'){
  const lines=text.split(/\r?\n/)
  let inHunk=false
  for(let i=0;i<lines.length;i++){
   const line=lines[i]
   if(line.startsWith('diff --git '))inHunk=false
   if(line.startsWith('@@ '))inHunk=true
   if((!inHunk||lines[i+2]?.startsWith('@@ '))&&/^---\s/.test(line)&&/^\+\+\+\s/.test(lines[i+1])){i++;continue}
   count(line)
  }
 }
 return {added,removed}
}
function withStats(meta:unknown[]|undefined,{added,removed}:Counts){
 if(!added&&!removed||meta?.some(item=>typeof item==='string'&&/(?:^|[\s(,])[+−-]\d+\b/.test(item)))return meta
 const stat=[added?'+'+added:'',removed?'−'+removed:''].filter(Boolean).join(' ')
 return [...(meta??[]),stat]
}
function kindFor(name:string|undefined,target:string){
 if(accessFor(name)==='execute')return 'command'
 if(name==='web'||name==='search')return 'query'
 const kind=inferToolTargetKind(name,target)
 return kind==='text'?undefined:kind
}
function displayShellTarget(props:Props,source:Props,intent:ShellIntentFn=shellIntent){
 const raw:string=props.target
 const display=shellDisplay(raw,props.title,intent)
 if(props.targetKind==='text'&&(props.intent===raw||!display.wrapped&&props.command!==raw))return
 props.command??=raw
 props.target=display.target
 if(!props.intent&&(source.target||source.command||source.title===raw||display.wrapped))props.title=display.title
 else if(props.title===raw||typeof props.title==='string'&&shellWrapper(props.title))props.title=display.shell
}
function setupTarget(value:unknown){
 return typeof value==='string'&&/^(?:\$?[A-Za-z_][A-Za-z0-9_:]*\s*=|(?:export|set|local|declare)\s+[A-Za-z_]\w*=)/.test(value.trim().replace(/^["']+/,''))
}
function normalizeShellSetup(props:Props,execute:boolean,intent:ShellIntentFn){
 if(props.name==='mcp')return
 const title=props.title
 if(typeof title==='string'&&(execute||props.targetKind==='command'||/[;\n]/.test(title))&&setupTarget(title)){
  const inferred=intent(typeof props.command==='string'?props.command:title)
  props.command??=props.title
  props.title=props.intent??inferred??(/powershell/i.test(props.title)?'PowerShell':'Bash')
  if(inferred)props.intent??=inferred
  props.name??='bash'
  props.access??='execute'
  props.targetKind??='command'
 }
 if(!execute&&props.name!=='bash'&&props.name!=='shell')return
 if(props.targetKind!==undefined&&props.targetKind!=='command'&&props.targetKind!=='text')return
 const command=typeof props.command==='string'?props.command:undefined
 const script=typeof props.target==='string'?props.target:command&&unwrapShellCommand(command)
 if(!script||!setupTarget(script)&&!(/^(?:if|while|switch)\s*\(/i.test(script.trimStart())&&props.title===props.intent))return
 const inferred=intent(command??script)
 props.target=inferred&&props.title!==inferred?inferred:undefined
}
export function normalizeToolProps(source:Props,counts:Counts={added:0,removed:0},origin:'acp'|'worker'='acp',resolve?:WorkerResolver,receipt?:Props|Props[],intent:ShellIntentFn=shellIntentReader()):Props{
 const props={...source}
 const title=typeof props.title==='string'?props.title.trim():''
 const target=typeof props.target==='string'?props.target:undefined
 const call=toolCall(props)
 if(typeof props.description==='string'&&props.description.trim())props.intent??=props.description
 if(typeof props.toolSummary==='string'&&props.toolSummary.trim())props.intent??=props.toolSummary.trim()
 let meta=Array.isArray(props.meta)?props.meta:undefined
 const coordinator=call&&isTernServer(call.server)&&coordinatorTools.has(call.tool)
 const peer=call&&isTernServer(call.server)&&call.tool==='message_worker'
 if(call&&(!call.wrapper||coordinator||peer)){
  props.title=Object.hasOwn(toolTitles,call.tool)?toolTitles[call.tool]:call.tool
  props.name='mcp'
  if(!meta?.includes(call.server)&&call.server!==call.tool)meta=[...(meta??[]),call.server]
  if(peer){
   const args=coordinatorArgs(call,source)
   if(origin==='worker')props.role='omp.tool.irc'
   props.targetKind='text'
   if(args.reply_to)props.title='Reply to worker'
   props.target=[args.to??args.reply_to??(Object.keys(args).length?undefined:target),preview(args.message)].filter(Boolean).join(' · ')
  }else if(coordinator){
   const args=coordinatorArgs(call,source)
   if(props.targetKind==='command')props.targetKind='text'
   if(isWorkerCall(call)){
    const result=workerResult(receipt,args.worker_id)
    if(target||result||source.rawInput)Object.assign(props,workerHeading(call.tool,args,resolve,result))
    const delivery=call.tool==='send_to_worker'&&args.worker_ids==null&&deliveryLabel(result)
    if(delivery&&!meta?.includes(delivery))meta=[...(meta??[]),delivery]
   }else if(target||receipt||source.rawInput)Object.assign(props,coordinatorHeading(call.tool,args,Array.isArray(receipt)?receipt[0]:receipt))
  }else if(target&&(!props.targetKind||props.targetKind==='text'))props.target=mcpTarget(target)
 }else{
  const verb=title.split(/\s+/,1)[0]
  const inferred=icon(props.name)??icon(title)??icon(verb)
  const wrappedTitle=shellWrapper(title)
  const literalList=!props.name&&!props.targetKind&&/^ls\s+\S/.test(title)&&(!target||target===title)
  const commandTitle=wrappedTitle||literalList
  const command:string|undefined=typeof props.command==='string'?props.command:!target&&commandTitle?source.title:undefined
  const shellTarget=!props.targetKind&&target&&(shellWrapper(target)||!props.name&&!icon(title)&&/\S\s+\S/.test(target)&&intent(target))
  const explicitCommand=props.targetKind==='command'||command||commandTitle||shellTarget
  const name=explicitCommand&&accessFor(inferred)!=='execute'?'bash':inferred
  const execute=accessFor(name)==='execute'
  const raw=command||(execute?target:undefined)
  const prose=raw&&title&&!commandTitle&&!icon(title)&&!isCodeLabel(title)&&title!==raw.trim()&&title!==target?.trim()
   &&title!==unwrapShellCommand(raw).trim()&&!title.endsWith(' '+raw)&&!raw.startsWith(title+' ')
   &&!/^(?:Run command|Tool|Command)$|^(?:Bash|Shell|Terminal|PowerShell|Exec)\s/i.test(title)
  if(prose)props.intent??=title
  if(!props.name&&name)props.name=name
  if(props.target==null||target?.trim()===''){
   if(command&&(!props.intent||wrappedTitle)&&command!=='…'){
    props.target=command
    props.targetKind='command'
   }else if(title&&!prose&&title!==command&&!wrappedTitle){
    const head=splitToolHead(title)
    if(head&&(!execute||origin==='acp'&&!props.intent&&inlineShellCommand(head.title,head.target))){
     props.title=head.title
     props.target=head.target
    }
   }
  }
  if(typeof props.target==='string'&&props.target.trim()){
   const kind=props.targetKind??kindFor(name??verb,props.target)
   if(kind)props.targetKind=kind
   if(kind==='text'&&props.intent&&props.intent!==props.target&&execute)props.command??=props.target
   if((name==='bash'||name==='shell')&&(kind==='command'||kind==='text'))displayShellTarget(props,source,intent)
  }
  const access=accessFor(name)??(props.targetKind==='command'?'execute':['path','pattern','query'].includes(props.targetKind)?'read':undefined)
  if(access)props.access??=access
  if(!props.name&&props.targetKind==='path')props.name='read'
  if(!props.name&&props.targetKind==='pattern')props.name='grep'
  if(!props.name&&props.targetKind==='query')props.name='search'
  if(!props.intent&&typeof props.command==='string'&&(props.targetKind==='command'||execute)){
   const inferred=intent(props.command)
   if(inferred)props.intent=inferred
  }
  normalizeShellSetup(props,execute,intent)
 }
 if(typeof props.target==='string'){
  const kind=props.targetKind
  if(kind==='command'&&props.target.trim())props.command??=props.target
  if((kind==='path'||(!kind||kind==='text')&&props.target.startsWith('~/'))&&!/^(?:[a-z]:[\\/]|\\\\)/i.test(props.target)){
   props.target=props.target.replaceAll('\\','/')
   props.targetKind='path'
  }
 }
 meta=withStats(meta,counts)
 if(meta)props.meta=meta
 return props
}
export function normalizeToolHead(title?:string,target?:string,targetKind?:string){
 return normalizeToolProps({title,target,targetKind})
}
export function workerToolProps(event:ToolEvent,counts:Counts={added:0,removed:0}){
 return workerToolDisplay(event,counts).props
}
function workerToolDisplay(event:ToolEvent,counts:Counts={added:0,removed:0}){
 const {label,kind,target,cwd,t0}=event
 const meta=cwd?[cwd]:undefined
 const source=event as Props
 const explicit=[source.intent,source.description,source.toolSummary].find(value=>typeof value==='string'&&value.trim())?.trim()
 const rawLabel=typeof label==='string'?label.trim():''
 const targetText=typeof target==='string'?target.trim():''
 const callProps=toolCall({title:rawLabel,target,targetKind:source.targetKind})
  ?normalizeToolProps({title:rawLabel,target,meta,at:t0,...(explicit?{intent:explicit}:{})},counts,'worker')
  :undefined
 if(callProps?.name==='mcp')return {props:callProps}
 const wrappedLabel=shellWrapper(rawLabel)
 const wrappedTarget=targetText===rawLabel?wrappedLabel:shellWrapper(targetText)
 const labelScript=wrappedLabel?.script
 const targetScript=wrappedTarget?.script
 if(callProps)return {props:callProps,labelScript,targetScript}
 const intent=shellIntentReader()
 const name=icon(kind)??(kind==='command'||event.exitCode!=null?'bash':undefined)
 const shell=!!(kind==='execute'||kind==='command'||event.exitCode!=null||accessFor(icon(rawLabel))==='execute'||wrappedLabel||wrappedTarget
  ||rawLabel&&/[\s;=&|]/.test(rawLabel)&&intent(rawLabel))
 const head=target?splitToolHead(rawLabel):undefined
 const code=isCodeLabel(rawLabel)
 const labelProse=!!rawLabel&&!wrappedLabel&&(!code||/^[A-Z][A-Z0-9]*(?:[\\/][A-Z][A-Z0-9]*)+(?:\s|$)/.test(rawLabel))
 const codeLabel=!!(shell&&target&&((!labelProse&&code)||rawLabel===targetText||rawLabel===targetScript
  ||head&&accessFor(icon(head.title))==='execute'&&head.target===targetText
  ||rawLabel.includes(targetText)&&/^(?:bash|shell|terminal|powershell|exec|cmd|run|execute)\b/i.test(rawLabel)))
 const title=codeLabel?explicit??undefined:head&&head.target===target?head.title:label||explicit||'Tool'
 const script=targetScript&&rawLabel&&!wrappedLabel&&rawLabel!==targetText&&rawLabel===targetScript.trim()?rawLabel:undefined
 const proseIntent=!codeLabel&&shell&&labelProse&&!intent(rawLabel)?rawLabel:undefined
 const sourceIntent=explicit??proseIntent
 const props=normalizeToolProps({name,title,target:script??target,meta,at:t0,...(script?{command:target}:{}),...(sourceIntent?{intent:sourceIntent}:{})},counts,'worker',undefined,undefined,intent)
 props.name??=kind
 const command=typeof props.command==='string'?props.command:props.target
 if(props.name!=='mcp'&&shell&&typeof command==='string'&&(!props.intent||!props.title)){
  const inferred=intent(command)??intent(rawLabel)
  if(!props.intent&&inferred)props.intent=inferred
  if(!props.title)props.title=inferred??(shellWrapper(command)?.powershell?'PowerShell':'Bash')
 }
 props.title??=explicit??rawLabel??'Tool'
 return {props,labelScript,targetScript}
}
export function formatWorkerToolRow(event:ToolEvent){
 const {props,labelScript,targetScript}=workerToolDisplay(event)
 const label:string=props.title
 const target:string|undefined=props.target
 let command:string|undefined
 if(props.targetKind==='command'){
  const raw=props.command
  if(typeof raw!=='string'||!raw)command=target
  else if(raw===event.target)command=targetScript??raw
  else command=unwrapShellCommand(raw)
 }
 const intent=typeof props.intent==='string'?props.intent.trim():undefined
 const setup=props.name!=='mcp'&&(props.targetKind==='command'||accessFor(props.name)==='execute')
  &&[event.target,targetScript,event.label,labelScript].some(setupTarget)
 let activity=label
 if(setup)activity=intent||label
 else if(target&&!label.includes(target)){
  const prefix=(target.toLowerCase()+' ').startsWith(label.toLowerCase()+' ')
  if(prefix)activity+=target.slice(label.length)
  else if(props.targetKind==='command'&&intent===label&&event.label!==label)activity=label
  else activity+=' '+target
 }
 return {label,target,command,activity:activity.replace(/\s+/g,' ').trim()}
}

const displayKeys=['title','target','targetKind','name','intent','description','command','access','meta']
const sourceKeys=[...displayKeys,'role','rawInput']
type Head={source:Props;display:Props}
function workerResult(value:unknown,workerId?:string):Props|undefined{
 if(Array.isArray(value)){
  for(const item of value){const match=workerResult(item,workerId);if(match)return match}
  return
 }
 const result=jsonObject(value)
 if(!result||result.ok===false||result.error)return
 if(!workerId&&Array.isArray(result.results))return {results:result.results}
 const {worker_id,view,offset,delivery,steer_fallback}=result
 if(typeof worker_id!=='string'||!/^w_[\w-]+$/.test(worker_id)||workerId&&worker_id!==workerId)return
 return {worker_id,view,offset,delivery,steer_fallback}
}
export class ToolDisplay{
 private heads=new Map<string,Head>()
 private unresolved=new Map<string,{ref:string;name?:string}>()
 private diffs=new Map<string,Counts&{structured:boolean}>()
 constructor(private nodes:ReadonlyMap<string,Tracked>,private resolve?:(id:string)=>string|{fallback:string}|undefined){}
 delete(id:string){
  this.heads.delete(id)
  this.unresolved.delete(id)
  this.diffs.delete(id)
 }
 clear(){
  this.heads.clear()
  this.unresolved.clear()
  this.diffs.clear()
 }
 private toolOutput(id:string){
  const receipts:Props[]=[]
  const source=this.nodes.get(id)
  const status=source?.status??''
  const settled=['ok','done','completed','success'].includes(status)
  let failed=source?.tone==='error'||['err','error','failed','cancelled','canceled'].includes(status)
  const plain:string[]=[]
  for(const key of source?.children??[]){
   const child=this.nodes.get(key)
   if(!child||child.k==='tool'||child.role==='omp.changelog')continue
   if(child.role==='omp.tool.error'||child.tone==='error'||child.status==='error'){
    failed=true
    continue
   }
   const value=child.k==='json'?child.value:child.text
   const result=jsonObject(value)
   if(result){
    if(Object.keys(result).length)receipts.push(result)
   }else if(typeof value==='string'&&value.trim())plain.push(value.trim())
  }
  return {receipts:receipts.reverse(),plain,settled,failed}
 }
 coordinator(id:string,call:CoordinatorCall):CoordinatorCall{
  const {receipts,plain,settled,failed}=this.toolOutput(id)
  const result=receipts.find(value=>!value.worker_id||!call.args.worker_id||value.worker_id===call.args.worker_id)
  const diagnostic=result?.ok!==true&&plain.some(text=>call.tool==='stop_worker'||/^(?:error\b|failed\b|failure\b|exception\b)|\b(?:denied|not found|unauthorized|forbidden|timed out|failed)\b/i.test(text))
  return {...call,result,settled,failed:failed||diagnostic}
 }
 private display(id:string,source:Props,counts?:Counts){
  this.unresolved.delete(id)
  const receipts=acpToolIdentity(source).coordinator?this.toolOutput(id).receipts:undefined
  return normalizeToolProps(source,counts,'acp',ref=>{
   const resolved=this.resolve?.(ref)
   if(typeof resolved==='string'&&resolved!==ref)return resolved
   const name=typeof resolved==='string'?resolved:resolved?.fallback
   if(this.resolve&&this.nodes.has(id))this.unresolved.set(id,{ref,name})
   return name
  },receipts?.length?receipts:undefined)
 }
 refreshWorkers(ops:any[]){
  for(const [id,{ref,name}] of [...this.unresolved]){
   const resolved=this.resolve?.(ref)
   if(resolved&&(typeof resolved==='string'?resolved:resolved.fallback)!==name)this.refreshHead(id,ops)
  }
 }
 private counts(id:string){
  const total={added:0,removed:0}
  const visit=(parent:string)=>{
   for(const child of this.nodes.get(parent)?.children??[]){
    if(this.nodes.get(child)?.k==='tool')continue
    const diff=this.diffs.get(child)
    if(diff)addCounts(total,diff)
    else visit(child)
   }
  }
  visit(id)
  return total
 }
 private normalizeAddedToolTree(node:Node):Counts|undefined{
  if(node.k==='diff'){
   const diff=diffCounts(node.p??{})
   if(this.nodes.has(node.id))this.diffs.set(node.id,{...diff,structured:Array.isArray(node.p?.hunks)})
   return diff
  }
  let counts:Counts|undefined
  for(const child of node.c??[]){
   const diff=this.normalizeAddedToolTree(child)
   if(diff)addCounts(counts??={added:0,removed:0},diff)
  }
  if(node.k!=='tool')return counts
  const source:Props={}
  for(const key of sourceKeys)if(node.p&&key in node.p)source[key]=node.p[key]
  const display=this.display(node.id,source,counts)
  if(this.nodes.has(node.id))this.heads.set(node.id,{source,display})
  if(Object.keys(display).length)node.p={...node.p,...display}
 }
 private normalizeToolSetDisplay(id:string,head:Head,props:Props){
  for(const key of sourceKeys)if(key in props)head.source[key]=props[key]
  const next=this.display(id,head.source,this.counts(id))
  for(const key of displayKeys){
   if(key in props||JSON.stringify(next[key])!==JSON.stringify(head.display[key]))props[key]=next[key]??null
  }
  head.display=next
 }
 private refreshHead(id:string,ops:any[]){
  const head=this.heads.get(id)
  if(!head)return
  const patch:Props={}
  this.normalizeToolSetDisplay(id,head,patch)
  if(Object.keys(patch).length)ops.push(['set',id,patch])
 }
 private updateResult(id:string,ops:any[]){
  const parent=this.nodes.get(id)?.parentId
  const head=parent&&this.heads.get(parent)
  if(parent&&head&&acpToolIdentity(head.source).coordinator)this.refreshHead(parent,ops)
 }
 private refreshStats(parent:string|undefined,ops:any[]){
  while(parent){
   if(this.heads.has(parent))return this.refreshHead(parent,ops)
   parent=this.nodes.get(parent)?.parentId
  }
 }
 normalize([op,id,parent,,node]:any[],ops:any[],previousParent?:string){
  if(op==='add'&&node){
   if(this.normalizeAddedToolTree(node))this.refreshStats(parent,ops)
   else this.updateResult(id,ops)
  }else if(op==='del'||op==='move'){
   this.refreshStats(previousParent,ops)
   if(op==='move')this.refreshStats(parent,ops)
  }else if(op==='set'||op==='text'||op==='splice'){
   const head=this.heads.get(id)
   if(op==='set'&&parent&&head&&sourceKeys.some(key=>key in parent))this.normalizeToolSetDisplay(id,head,parent)
   if(!head)this.updateResult(id,ops)
   const diff=this.diffs.get(id),tracked=this.nodes.get(id)
   if(!diff||!tracked)return
   const props=op==='set'?parent:{}
   if(diff.structured&&!('hunks'in props))return
   this.diffs.set(id,{...diffCounts({hunks:props.hunks,text:tracked.text}),structured:Array.isArray(props.hunks)})
   this.refreshStats(tracked.parentId,ops)
  }
 }
}
