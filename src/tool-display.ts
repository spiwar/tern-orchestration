import type {ToolEvent} from './types'

type Props=Record<string,any>
type Node={id:string;k:string;p?:Props;c?:Node[]}
type Tracked={k:string;parentId:string;children:string[];text:string}

const commandToolVerbs=new Set(['bash','ran','run','shell','terminal','execute','exec'])
const patternToolVerbs=new Set(['grep','glob','rg','find'])
const queryToolVerbs=new Set(['search','query','web search'])
const pathToolVerbs=new Set(['read','edit','write','open','delete','move','copy','list','ls','notebook'])
function pathLikeTarget(target:string){
 return /^(?:[A-Za-z]:[\\/]|\\\\|\/|~[\\/]|\.{1,2}[\\/]|(?:[\w. -]+[\\/])+)/.test(target)
  ||/^[^\s]+\.[A-Za-z0-9]{1,12}(?::\d+(?:-\d+)?)?$/.test(target)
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
 if(pathToolVerbs.has(verb.toLowerCase())&&!pathLikeTarget(target)&&/\s/.test(target))return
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
function shellWrapper(command:string){
 const match=/^(?:"([^"]+)"|'([^']+)'|([a-z]:[\\/][\w .\\/-]*[\\/](?:pwsh|powershell|cmd)\.exe|[^\s"']+))\s+([\s\S]+)$/i.exec(command.trim())
 if(!match)return
 if(match[3]&&/\.(?:exe|com|bat|cmd)\s|\s\.{0,2}[\\/]/i.test(match[3]))return
 const program=(match[1]??match[2]??match[3]).split(/[\\/]/).pop()!
 const powershell=/^(?:pwsh|powershell)(?:\.exe)?$/i.test(program)
 const flags=powershell?/^(?:-(?:NoLogo|NoProfile|NonInteractive|NoExit|ExecutionPolicy\s+\w+)\s+)*-(?:Command|c)\s+/i
  :/^cmd(?:\.exe)?$/i.test(program)?/^(?:\/[dsq]\s+)*\/c\s+/i
  :/^(?:ba|z)?sh$/.test(program)?/^-(?:lc|c)\s+/:undefined
 const prefix=flags?.exec(match[4])
 if(!prefix)return
 let script=match[4].slice(prefix[0].length)
 if(powershell&&/^["']/.test(script)){
  const quote=script[0]
  if(script.endsWith(quote))script=script.slice(1,-1)
  else if(!script.includes(quote,1)||command.length>=4096)script=script.slice(1)
 }else if(/^"(?:[^"\\]|\\[\s\S])*"$|^'[^']*'$/.test(script))script=script.slice(1,-1)
 if(script.trim())return {script,powershell}
}
export function unwrapShellCommand(command:string){
 return shellWrapper(command)?.script??command
}
function shellHeading(script:string){
 const [program,action]=script.trim().toLowerCase().split(/\s+/,2)
 switch(program.replace(/\.(?:exe|cmd)$/,'')){
  case 'git':return ['diff','status','log'].includes(action)?'Git '+action:undefined
  case 'bun':case 'npm':case 'cargo':return action==='test'?'Run tests':undefined
  case 'pytest':return 'Run tests'
  case 'bunx':return action==='tsc'?'Typecheck':undefined
  case 'tsc':return 'Typecheck'
  case 'rg':case 'select-string':return 'Search'
  case 'get-content':case 'cat':return 'Read'
  case 'get-childitem':case 'ls':return 'List'
 }
}
function shellDisplay(command:string,title?:string){
 const wrapped=shellWrapper(command)
 const target=wrapped?.script??command
 const shell=wrapped?.powershell||title==='PowerShell'?'PowerShell':'Bash'
 return {target,title:shellHeading(target)??shell,shell,wrapped:!!wrapped}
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
 handoff_session:'Hand off session',read_handoff:'Read handoff',reply_to_worker:'Reply to worker',answer_worker:'Answer worker',
 message_session:'Message session',annotate_chat:'Annotate chat',
}
export function mcpCall(title:string,props:Props={}){
 const called=/^Called ([\w.-]+) from ([\w.-]+)$/i.exec(title)
 if(called)return {server:called[2],tool:called[1]}
 const prefixed=/^mcp__(.+?)__([\w.-]+)$/.exec(title)
 if(prefixed)return {server:prefixed[1],tool:prefixed[2]}
 const pair=/^([a-z0-9][a-z0-9_.-]*):\s+([\w.-]+)$/.exec(title)
 if(pair&&!icon(pair[1]))return {server:pair[1],tool:pair[2]}
 const slash=/^([a-z0-9][\w.-]*)\/([\w-]+)$/i.exec(title)
 if(!slash||props.command||props.targetKind==='path')return
 if(props.name!=='mcp'&&!/[-_]/.test(slash[1]))return
 const target=typeof props.target==='string'?props.target.trim():''
 const args=/^(?:[\w.-]+\s*=|\{)/.test(target)
 if(props.targetKind==='command'&&!(args&&slash[1]==='tern-orchestration'&&workerTools.has(slash[2])))return
 if(target&&!args&&(target===title||target.startsWith(title+' ')||accessFor(icon(props.name))==='execute'||shellWrapper(target)||shellHeading(target)))return
 return {server:slash[1],tool:slash[2]}
}
function mcpFields(target:string,worker=false){
 const values:[string,string][]=[]
 const field=/\s*([\w.-]+)\s*=\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[\w.-]+)\s*(?:,|$)/y
 const wrapped=/\s*(Arguments)\s*=\s*(\{(?:[^"{}]|"(?:[^"\\]|\\.)*")*\})\s*(?:,|$)/y
 const text=/\s*(task|answer)\s*=\s*([\s\S]*?)(?:,(?=\s*[\w.-]+\s*=)|$)/y
 for(let at=0;at<target.length;){
  field.lastIndex=wrapped.lastIndex=text.lastIndex=at
  const match=field.exec(target)??(worker&&(wrapped.exec(target)??text.exec(target)))
  if(!match)return
  at+=match[0].length
  const [,key,raw]=match
  const value=/^["']/.test(raw)&&raw.endsWith(raw[0])?raw.slice(1,-1).replace(/\\(["'\\])/g,'$1'):raw
  values.push([key,value])
 }
 return values
}
function mcpTarget(target:string){
 return mcpFields(target)?.map(([key,value])=>value&&/^(worker_id|view|dispatch_id|handoff_id)$/.test(key)?value:key+'='+value).join(' · ')??target
}
type WorkerResolver=(id:string)=>string|undefined
const workerTools=new Set(['send_to_worker','reply_to_worker','answer_worker','read_worker','stop_worker'])
function jsonObject(value:unknown):Props|undefined{
 if(typeof value==='string'&&value.trimStart().startsWith('{')){
  try{value=JSON.parse(value)}catch{return}
 }
 if(value&&typeof value==='object'&&!Array.isArray(value))return value
}
function workerArgs(target:string){
 const object=jsonObject(target)
 if(object)return object
 const fields=mcpFields(target.replace(/,\s*(?:…|\.\.\.)\s*$/,''),true)
 if(fields)return Object.fromEntries(fields)
}
type McpCall={server:string;tool:string;wrapper?:Props}
function toolCall(props:Props):McpCall|undefined{
 const title=typeof props.title==='string'?props.title.trim():''
 const name=String(props.name??'')
 const call=mcpCall(title,props)??mcpCall(name,props)
 if(call)return call
 if(typeof props.target!=='string'||title!=='call_mcp_tool'&&name!=='call_mcp_tool')return
 const wrapper=workerArgs(props.target)
 if(wrapper?.ServerName!=='tern-orchestration'||typeof wrapper.ToolName!=='string')return
 return {server:wrapper.ServerName,tool:wrapper.ToolName,wrapper}
}
function isWorkerCall(call?:McpCall){
 return call?.server==='tern-orchestration'&&workerTools.has(call.tool)
}
export function acpToolIdentity(props:Props){
 const call=props.name||props.title?toolCall(props):undefined
 const delegate=call?call.server==='tern-orchestration'&&call.tool==='delegate_task'
  :props.name==='delegate_task'||props.role==='omp.tool.delegate_task'||props.title==='delegate_task'
 return {delegate,workerControl:isWorkerCall(call)}
}
function preview(value:unknown){
 if(typeof value!=='string')return
 const line=value.replace(/(?:\\[nrt]|\s)+/g,' ').trim()
 const chars=Array.from(line)
 return chars.length>80?chars.slice(0,79).join('').trimEnd()+'…':line
}
function deliveryLabel(result?:Props){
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
  if(args.mode==='steer')title='Steer worker'
  if(args.mode==='steer_after_tool')title='Steer worker after tool'
  if(args.mode==='interrupt')title='Interrupt worker'
  detail=preview(args.task)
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
function displayShellTarget(props:Props,source:Props){
 const raw:string=props.target
 const display=shellDisplay(raw,props.title)
 if(props.targetKind==='text'&&(props.intent===raw||!display.wrapped&&props.command!==raw))return
 props.command??=raw
 props.target=display.target
 if(!props.intent&&(source.target||source.command||source.title===raw||display.wrapped))props.title=display.title
 else if(props.title===raw||typeof props.title==='string'&&shellWrapper(props.title))props.title=display.shell
}
export function normalizeToolProps(source:Props,counts:Counts={added:0,removed:0},origin:'acp'|'worker'='acp',resolve?:WorkerResolver,receipt?:Props|Props[]):Props{
 const props={...source}
 const title=typeof props.title==='string'?props.title.trim():''
 const target=typeof props.target==='string'?props.target:undefined
 const call=toolCall(props)
 if(typeof props.description==='string'&&props.description.trim())props.intent??=props.description
 let meta=Array.isArray(props.meta)?props.meta:undefined
 if(call&&(!call.wrapper||isWorkerCall(call))){
  props.title=Object.hasOwn(toolTitles,call.tool)?toolTitles[call.tool]:call.tool
  props.name='mcp'
  if(!meta?.includes(call.server)&&call.server!==call.tool)meta=[...(meta??[]),call.server]
  if(isWorkerCall(call)){
   const args=call.wrapper?jsonObject(call.wrapper.Arguments)??call.wrapper:workerArgs(target??'')
   const result=workerResult(receipt,args?.worker_id)
   if(args&&(target||result))Object.assign(props,workerHeading(call.tool,args,resolve,result))
   if(props.targetKind==='command')props.targetKind='text'
   const delivery=call.tool==='send_to_worker'&&deliveryLabel(result)
   if(delivery&&!meta?.includes(delivery))meta=[...(meta??[]),delivery]
  }else if(target&&(!props.targetKind||props.targetKind==='text'))props.target=mcpTarget(target)
 }else{
  const verb=title.split(/\s+/,1)[0]
  const inferred=icon(props.name)??icon(title)??icon(verb)
  const wrappedTitle=shellWrapper(title)
  const literalList=!props.name&&!props.targetKind&&/^ls\s+\S/.test(title)&&(!target||target===title)
  const commandTitle=wrappedTitle||literalList
  const command:string|undefined=typeof props.command==='string'?props.command:!target&&commandTitle?source.title:undefined
  const shellTarget=!props.targetKind&&target&&(shellWrapper(target)||!props.name&&!icon(title)&&/\S\s+\S/.test(target)&&shellHeading(target))
  const explicitCommand=props.targetKind==='command'||command||commandTitle||shellTarget
  const name=explicitCommand&&accessFor(inferred)!=='execute'?'bash':inferred
  const raw=command||(accessFor(name)==='execute'?target:undefined)
  const prose=raw&&title&&!commandTitle&&!icon(title)&&title!==raw.trim()&&title!==target?.trim()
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
    if(head&&(accessFor(name)!=='execute'||origin==='acp'&&!props.intent&&inlineShellCommand(head.title,head.target))){
     props.title=head.title
     props.target=head.target
    }
   }
  }
  if(typeof props.target==='string'&&props.target.trim()){
   const kind=props.targetKind??kindFor(name??verb,props.target)
   if(kind)props.targetKind=kind
   if(kind==='text'&&props.intent&&props.intent!==props.target&&accessFor(name)==='execute')props.command??=props.target
   if((name==='bash'||name==='shell')&&(kind==='command'||kind==='text'))displayShellTarget(props,source)
  }
  const access=accessFor(name)??(props.targetKind==='command'?'execute':['path','pattern','query'].includes(props.targetKind)?'read':undefined)
  if(access)props.access??=access
  if(!props.name&&props.targetKind==='path')props.name='read'
  if(!props.name&&props.targetKind==='pattern')props.name='grep'
  if(!props.name&&props.targetKind==='query')props.name='search'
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
 const {label,kind,target,cwd,t0}=event
 const meta=cwd?[cwd]:undefined
 const name=icon(kind)??(kind==='command'||event.exitCode!=null?'bash':undefined)
 const head=target&&label.endsWith(' '+target)?splitToolHead(label):undefined
 const title=head&&head.target===target?head.title:label||'Tool'
 const props=normalizeToolProps({name,title,target,meta,at:t0},counts,'worker')
 props.name??=kind
 return props
}
export function formatWorkerToolRow(event:ToolEvent){
 const props=workerToolProps(event)
 const label:string=props.title
 const target:string|undefined=props.target
 const command=props.targetKind==='command'?target:undefined
 let activity=label
 if(target&&!label.includes(target)){
  const prefix=(target.toLowerCase()+' ').startsWith(label.toLowerCase()+' ')
  activity+=prefix?target.slice(label.length):' '+target
 }
 return {label,target,command,activity:activity.replace(/\s+/g,' ').trim()}
}

const displayKeys=['title','target','targetKind','name','intent','description','command','access','meta']
type Head={source:Props;display:Props}
function workerResult(value:unknown,workerId?:string):Props|undefined{
 if(Array.isArray(value)){
  for(const item of value){const match=workerResult(item,workerId);if(match)return match}
  return
 }
 const result=jsonObject(value)
 if(!result||result.ok===false||result.error)return
 const {worker_id,view,offset,delivery,steer_fallback}=result
 if(typeof worker_id!=='string'||!/^w_[\w-]+$/.test(worker_id)||workerId&&worker_id!==workerId)return
 return {worker_id,view,offset,delivery,steer_fallback}
}
export class ToolDisplay{
 private heads=new Map<string,Head>()
 private unresolved=new Map<string,{ref:string;name?:string}>()
 private results=new Map<string,Props>()
 private diffs=new Map<string,Counts&{structured:boolean}>()
 constructor(private nodes:ReadonlyMap<string,Tracked>,private resolve?:(id:string)=>string|{fallback:string}|undefined){}
 delete(id:string){
  this.heads.delete(id)
  this.unresolved.delete(id)
  this.results.delete(id)
  this.diffs.delete(id)
 }
 clear(){
  this.heads.clear()
  this.unresolved.clear()
  this.results.clear()
  this.diffs.clear()
 }
 private display(id:string,source:Props,counts?:Counts){
  this.unresolved.delete(id)
  const receipts=this.results.size?this.nodes.get(id)?.children.map(key=>this.results.get(key)).filter((value):value is Props=>!!value):undefined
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
  for(const key of displayKeys)if(node.p&&key in node.p)source[key]=node.p[key]
  if(node.c?.length){
   const control=isWorkerCall(toolCall(source))
   for(const child of node.c){
    if(!control&&child.k!=='json')continue
    if(this.nodes.has(child.id))this.trackResult(child.id,child.k==='json'?child.p?.value:child.p?.text)
   }
  }
  const display=this.display(node.id,source,counts)
  if(this.nodes.has(node.id))this.heads.set(node.id,{source,display})
  if(Object.keys(display).length)node.p={...node.p,...display}
 }
 private normalizeToolSetDisplay(id:string,head:Head,props:Props){
  for(const key of displayKeys)if(key in props)head.source[key]=props[key]
  if(('title'in props||'name'in props||'target'in props)&&isWorkerCall(toolCall(head.source))){
   for(const child of this.nodes.get(id)?.children??[]){
    const node=this.nodes.get(child)
    if(node&&node.k!=='json')this.trackResult(child,node.text)
   }
  }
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
 private trackResult(id:string,value:unknown){
  const result=workerResult(value)
  if(!result)return this.results.delete(id)
  this.results.set(id,result)
  return true
 }
 private updateResult(id:string,props:Props|undefined,ops:any[]){
  const node=this.nodes.get(id)
  if(!node)return
  const head=this.heads.get(node.parentId)
  if(!head)return
  const control=head.display.name==='mcp'&&isWorkerCall(toolCall(head.source))
  if(!control&&node.k!=='json')return
  if(node.k==='json'&&(!props||!('value'in props)))return
  if(this.trackResult(id,node.k==='json'?props?.value:node.text)&&control)this.refreshHead(node.parentId,ops)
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
   else this.updateResult(id,node.p,ops)
  }else if(op==='del'||op==='move'){
   this.refreshStats(previousParent,ops)
   if(op==='move')this.refreshStats(parent,ops)
  }else if(op==='set'||op==='text'||op==='splice'){
   const head=this.heads.get(id)
   if(op==='set'&&parent&&head&&displayKeys.some(key=>key in parent))this.normalizeToolSetDisplay(id,head,parent)
   if(!head)this.updateResult(id,op==='set'?parent:undefined,ops)
   const diff=this.diffs.get(id),tracked=this.nodes.get(id)
   if(!diff||!tracked)return
   const props=op==='set'?parent:{}
   if(diff.structured&&!('hunks'in props))return
   this.diffs.set(id,{...diffCounts({hunks:props.hunks,text:tracked.text}),structured:Array.isArray(props.hunks)})
   this.refreshStats(tracked.parentId,ops)
  }
 }
}
