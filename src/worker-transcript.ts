import type {DispatchRecord,ToolDetails,ToolEvent,TranscriptEntry,WorkerPeerMessage} from './types'
import {peerCard} from './sibling-card'
import {workerToolProps} from './tool-display'
import {shellIntent} from './shell-intent'
import {workerDiff} from './worker-diff'
import {boundedOutput} from './worker-output'
import type {WorkerReadPreviews} from './worker-read-previews'
import {workerReview} from './worker-review'

type Node={id:string;k:string;p?:Record<string,any>;c?:Node[]}
type Item={time:number;key:string;tool?:ToolEvent;entry?:TranscriptEntry;peer?:WorkerPeerMessage}
const fold={collapsible:true,collapsed:true}
function permissionSystemEntry(value:string){
 const newline=value.indexOf('\n')
 if(newline<0)return
 const head=value.slice(0,newline)
 if(!/^(?:Permission requested|[^\n]+ asks for approval): /.test(head))return
 return {head,detail:value.slice(newline+1)}
}
const text=(id:string,value:string,role?:string):Node=>({id,k:'text',p:{text:value,...(role?{role}:{})}})
const md=(id:string,value:string,cwd?:string,stream=false):Node=>({id,k:'md',p:{text:value,...(cwd?{cwd}:{}),...(stream?{stream}:{})}})
const shell=(tool:ToolEvent)=>tool.kind==='execute'||tool.kind==='command'||tool.exitCode!=null
 ||/^(?:bash|shell|terminal|run|execute|powershell)\b/i.test(tool.label)
const read=(tool:ToolEvent)=>!shell(tool)&&(tool.kind==='read'
 ||/^(?:read(?:_file|\s+file)?|view[_\s-]?image)(?:\s|$)/i.test(tool.label))
const pathOf=(tool:ToolEvent)=>tool.locations?.[0]?.path??tool.files?.[0]??tool.target
function fileNames(paths:string[]){
 const seen=new Set<string>()
 const files:string[][]=[]
 for(const path of paths){
  if(!path||seen.has(path))continue
  seen.add(path)
  const parts=path.split(/[\\/]+/).filter(Boolean)
  files.push(parts.length?parts:[path])
 }
 if(!files.length)return ''
 const depth=files.map(()=>1)
 const label=(index:number)=>files[index].slice(files[index].length-depth[index]).join('/')
 for(;;){
  const grow=files.map(()=>false)
  for(let i=0;i<files.length;i++)for(let j=i+1;j<files.length;j++){
   if(label(i)===label(j)){grow[i]=true;grow[j]=true}
  }
  let grew=false
  for(let i=0;i<files.length;i++){
   if(grow[i]&&depth[i]<files[i].length){depth[i]++;grew=true}
  }
  if(!grew)break
 }
 const names:string[]=[]
 for(let i=0;i<files.length;i++){
  const name=label(i)
  if(!names.includes(name))names.push(name)
 }
 return names.length>4?[...names.slice(0,3),`${names.length-3} more files`].join(', '):names.join(', ')
}
function shellLanguage(command:string,props?:Node['p']){
 return /(?:^|[\\/"'\s])(?:pwsh|powershell)(?:\.exe)?(?:["'\s]|$)/i.test(command)||/^powershell$/i.test(String(props?.title??''))?'powershell':'bash'
}
const reviewVerdicts:Record<string,readonly [string,string]>={
 approved:['approved','success'],
 denied:['denied','error'],
 aborted:['aborted','warning'],
 timedout:['timed out','warning'],
}
function reviewVerdict(review:NonNullable<ToolDetails['review']>){
 const key=(review.status??'').toLowerCase().replace(/[\s_-]+/g,'')
 return Object.hasOwn(reviewVerdicts,key)?reviewVerdicts[key]:undefined
}
function reviewRisk(review:NonNullable<ToolDetails['review']>){
 const risk=(review.risk??'').trim().toLowerCase()
 if(risk==='low')return {text:'low risk'}
 if(risk==='medium')return {text:'medium risk',tone:'warning'}
 if(risk==='high'||risk==='critical')return {text:risk+' risk',tone:'error'}
 return undefined
}
function reviewCommand(event:ToolEvent,review:NonNullable<ToolDetails['review']>){
 const input=(event as ToolEvent&{rawInput?:unknown}).rawInput
 const action=object(input)&&object(input.action)?input.action:undefined
 const command=action?typeof action.command==='string'?action.command.trim():Array.isArray(action.command)?action.command.filter((part):part is string=>typeof part==='string'&&!!part.trim()).join(' ').trim():'': ''
 if(command)return command
 if(event.target&&review.action&&event.target.trim()===review.action)return review.action
 return undefined
}
function reviewActionLabel(review:NonNullable<ToolDetails['review']>,command:string|undefined){
 const raw=(command??review.action)?.trim()
 if(!raw)return
 const script=raw.replace(/^\s*exec(?:\s+|$)/,'').trim()
 const intent=shellIntent(script)
 if(intent)return intent
 const scriptLike=/[\r\n;]|\$[A-Za-z_({]|&&|\|\||^\s*(?:exec|set|if|for|while)\b/i
 const action=review.action?.trim()
 if(action&&action.length<=80&&!scriptLike.test(action))return action
 const line=raw.split(/\r?\n/).find(line=>line.trim())?.trim()??raw
 return line.length<=80&&!scriptLike.test(line)?line:'Command'
}
function reviewBody(key:string,event:ToolEvent,review:NonNullable<ToolDetails['review']>,command:string|undefined,json:boolean,props?:Node['p'],cwd?:string){
 const body:Node[]=[]
 if(review.rationale)body.push({id:key+'.review.rationale',k:'section',p:{role:'omp.tool.review.rationale',head:'Rationale',...fold},c:[md(key+'.review.rationale.md',review.rationale,cwd)]})
 if(review.authorization)body.push({id:key+'.review.authorization',k:'section',p:{role:'omp.tool.review.authorization',head:'Authorization',...fold},c:[text(key+'.review.authorization.text',review.authorization)]})
 if(review.action||command)body.push({id:key+'.review.action',k:'section',p:{role:'omp.tool.review.action',head:'Action',...fold},c:[
  ...(command
   ?[{id:key+'.review.action.code',k:'code',p:{text:command,lang:shellLanguage(command),wrap:true}}]
   :review.action?[text(key+'.review.action.text',review.action)]:[]),
  ...(command&&review.action&&review.action!==command?[text(key+'.review.action.detail',review.action)]:[]),
 ]})
 const fallback=toolBody(key,event,json,props)
 const output=typeof event.output==='string'&&event.output?event.output:undefined
 const shown=output&&fallback.some(node=>node.k==='ansi'||node.p?.text===output)
 const seen=new Set<string>()
 if(command)seen.add(command)
 if(review.action)seen.add(review.action)
 const raw:Node[]=[]
 const add=(node:Node)=>{
  if((node.k==='code'||node.k==='ansi')&&typeof node.p?.text==='string'){
   if(seen.has(node.p.text))return
   seen.add(node.p.text)
  }
  raw.push(node)
 }
 if(output&&shown)for(const node of fallback)add(node)
 else if(output)add({id:key+'.review.output',k:'code',p:{text:output}})
 else for(const node of fallback)add(node)
 if(raw.length)body.push({id:key+'.review.raw',k:'section',p:{head:'Raw output',...fold},c:raw})
 return body
}
const lineNumber=(n:unknown)=>typeof n==='number'&&Number.isSafeInteger(n)&&n>0?n:undefined
const string=(x:unknown)=>typeof x==='string'?x:undefined
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'
const resourceLink=(value:unknown):boolean=>object(value)&&value.type==='resource_link'
const resourceLinkJson=(text:string)=>{
 const trimmed=text.trim()
 if(!trimmed||!/^[\[{]/.test(trimmed))return false
 try{
  const parsed=JSON.parse(trimmed)
  return resourceLink(parsed)||(Array.isArray(parsed)&&parsed.length>0&&parsed.every(resourceLink))
 }catch{return false}
}
const stripResourceLinks=(text:string)=>{
 if(!text||resourceLinkJson(text))return ''
 const lines=text.split(/\r?\n/)
 if(!lines.some(line=>resourceLinkJson(line)))return text
 return lines.filter(line=>!resourceLinkJson(line)).join('\n')
}
const contentText=(value:unknown,out:string[])=>{
 if(!Array.isArray(value))return
 for(const block of value){
  const inner=object(block)&&'content'in block?block.content:block
  if(resourceLink(inner))continue
  if(typeof inner==='string'){if(inner.trim())out.push(inner);continue}
  if(!object(inner))continue
  if(Array.isArray(inner.content))contentText(inner.content,out)
  else if(typeof inner.text==='string'&&inner.text.trim())out.push(inner.text)
 }
}
const readText=(e:ToolEvent,data:unknown,value?:string)=>{
 const pieces:string[]=[]
 contentText(e.content,pieces)
 if(!pieces.length&&object(data)&&!resourceLink(data)){
  contentText(data.content,pieces)
  if(!pieces.length){
   const direct=typeof data.text==='string'?data.text:typeof data.content==='string'?data.content:undefined
   if(direct&&!resourceLinkJson(direct))pieces.push(direct)
  }
 }
 if(!pieces.length&&value){
  const text=stripResourceLinks(value)
  if(text.trim())pieces.push(text)
 }
 return pieces.join('\n').trim()
}
const resourceCaption=(e:ToolEvent,data?:unknown)=>{
 const link=(object(data)&&resourceLink(data)?data:undefined)??(Array.isArray(e.content)?e.content.map(block=>object(block)&&'content'in block?block.content:block).find((block):block is Record<string,unknown>=>object(block)&&resourceLink(block)):undefined)
 return string(link?.name)??string(link?.uri)??pathOf(e)
}

function parsed(value:unknown){
 if(typeof value!=='string'||!/^\s*[\[{]/.test(value))return
 try{return JSON.parse(value)}catch{return}
}

function payload(e:ToolEvent){
 const raw:any=e.rawOutput
 const content:any=e.content
 const first=Array.isArray(content)?content[0]:content
 const inner=first?.content??first
 return raw?.structuredContent??raw?.structured_content??inner?.structuredContent??inner?.json
  ??(raw&&!Array.isArray(raw.content)?raw:undefined)??parsed(e.output)??(Array.isArray(content)&&!first?.type?content:inner)
}

function sourceRows(key:string,items:any[]):Node[]{
 const rows:Node[]=[]
 for(const item of items.slice(0,100)){
  const href=string(item?.url??item?.href??item?.link)
  if(!href||!/^https?:\/\/[^\s\\]+$/i.test(href))continue
  let url:URL
  try{url=new URL(href)}catch{continue}
  if(url.username||url.password||!url.hostname)continue
  const id=key+'.source.'+rows.length
  const title=string(item.title)??url.hostname
  const excerpt=string(item.snippet??item.excerpt??item.description)
  rows.push({id,k:'row',p:{role:'omp.tool.source',href},c:[
   {id:id+'.link',k:'text',p:{text:[{t:title,href}]}},
   ...(excerpt?[text(id+'.excerpt',excerpt,'omp.tool.excerpt')]:[]),
  ]})
 }
 return rows.length?[{id:key+'.sources',k:'col',p:{role:'omp.tool.sources'},c:rows}]:[]
}

function searchFiles(key:string,items:any[],e:ToolEvent):Node[]{
 const files=new Map<string,Map<number,string>>()
 for(const [i,item] of items.slice(0,200).entries()){
  const location=e.locations?.[i]
  const path=string(item?.path??item?.file??item?.filePath)??location?.path??pathOf(e)
  const line=lineNumber(item?.lineNumber??item?.line_number??item?.line??location?.line)
  const value=string(item)??string(item?.text??item?.lineText??item?.match??item?.content??item?.preview)
  if(!path||!line||value==null)continue
  let hits=files.get(path)
  if(!hits)files.set(path,hits=new Map())
  hits.set(line,value.replace(/\r?\n$/,''))
 }
 return Array.from(files,([path,hits],i)=>{
  const id=key+'.file.'+i
  const nums=[...hits.keys()].sort((a,b)=>a-b)
  return {id,k:'col',p:{role:'omp.tool.search.file'},c:[
   text(id+'.path',path),{id:id+'.count',k:'badge',p:{text:String(nums.length)}},
   {id:id+'.hits',k:'code',p:{path,numbers:true,start:nums[0],nums,marks:nums.map(line=>({line})),text:nums.map(n=>hits.get(n)).join('\n')}},
  ]}
 })
}

function toolBody(key:string,e:ToolEvent,json:boolean,props?:Node['p']):Node[]{
 const data=payload(e)
 const value=e.output
 const mcp=props?.name==='mcp'
 const shell=props?.targetKind==='command'||e.kind==='execute'||/^(bash|shell|terminal|run|execute|powershell)\b/i.test(e.label)
 const fallback=():Node[]=>!value?[]:!mcp&&(shell||e.state==='run')
  ?[{id:key+'.ansi',k:'ansi',p:{text:value,follow:e.state==='run',preview:{lines:8}}}]
  :[{id:key+'.output',k:'code',p:{text:value}}]
 if(e.state==='err'||e.state==='cancelled'||shell||e.state==='run'&&value)return fallback()
 if(read(e)){
  const path=string(data?.path)??pathOf(e)
  const start=lineNumber(data?.startLine??data?.start_line??e.startLine??e.locations?.[0]?.line)??1
  const body=readText(e,data,value)
  if(!body||data?.binary||body.includes('\0')){
   if(e.thumbnail){
    const caption=resourceCaption(e,data)
    return caption?[{id:key+'.file',k:'text',p:{text:caption,role:'omp.tool.file'}}]:[]
   }
   return fallback()
  }
  return [{id:key+'.read',k:'code',p:{text:body,path,start,numbers:true}}]
 }
 if(data?.stdout!=null||data?.stderr!=null||data?.combinedOutput!=null||data?.combined_output!=null)return fallback()
 const items=data?.sources??data?.results??data?.matches??data?.hits??(Array.isArray(data)?data:undefined)
 const search=e.kind==='search'||/^(grep|rg|search|web[_ ]?search)\b/i.test(e.label)
 if(Array.isArray(items)){
  const sources=sourceRows(key,items)
  if(sources.length)return sources
  const hits=searchFiles(key,items,e)
  if(hits.length)return hits
  if(search&&!items.length)return [text(key+'.empty','No matches')]
 }
 if(search&&value&&e.locations?.length){
  const lines=value.replace(/\r?\n$/,'').split(/\r?\n/)
  const hits=lines.length===e.locations.length?searchFiles(key,lines,e):[]
  if(hits.length)return hits
 }
 if(json&&!search&&data&&typeof data==='object'&&data.type!=='text'&&data.type!=='diff'&&!e.diffs?.length){
  return [{id:key+'.result',k:'section',p:{head:'Result',...fold},c:[{id:key+'.json',k:'json',p:{value:data,open:1}}]}]
 }
 return fallback()
}

function toolNode(key:string,e:ToolEvent,surface:'acp'|'omp',json:boolean,previews?:WorkerReadPreviews,cwd?:string):Node{
 const diffs:Node[]=[]
 const counts={added:0,removed:0}
 const badges:{text:string;tone?:string}[]=[]
 const review=workerReview(e)
 for(const [i,diff] of (e.diffs??[]).entries()){
  const p=workerDiff(diff)
  counts.added+=p.added
  counts.removed+=p.removed
  diffs.push({id:key+'.diff.'+i,k:'diff',p})
  if(surface==='acp'){
   if(p.added)badges.push({text:'+'+p.added,tone:'success'})
   if(p.removed)badges.push({text:'-'+p.removed,tone:'error'})
  }
  if(p.truncated||p.approximate)badges.push({text:p.truncated?'Partial diff':'Approximate diff',tone:'warning'})
 }
 if(e.truncated)badges.push({text:'Truncated · '+e.totalChars+' chars',tone:'warning'})
 if(e.commandTruncated)badges.push({text:'Command truncated',tone:'warning'})
 const status={run:'running',ok:'done',err:'error',cancelled:'cancelled'}[e.state]
 const props=workerToolProps(e,counts)
 let body:Node[]
 if(review){
  props.role='omp.tool.review'
  props.name='review'
  props.title='Review'
  const command=reviewCommand(e,review)
  const verdict=e.state==='run'?undefined:reviewVerdict(review),risk=reviewRisk(review)
  const actionLabel=reviewActionLabel(review,command)
  if(actionLabel){
   props.target=actionLabel
   props.targetKind=command?'command':'text'
  }else{
   delete props.target
   delete props.targetKind
  }
  if(command){props.command=command;props.lang=shellLanguage(command,props)}
  else delete props.command
  props.intent=['Review',...(verdict?[verdict[0]]:[]),...(risk?[risk.text]:[]),...(actionLabel?[actionLabel]:[])].join(' · ')
  if(verdict)badges.push({text:verdict[0],tone:verdict[1]})
  if(risk)badges.push(risk)
  body=reviewBody(key,e,review,command,json,props,cwd)
 }else{
  body=toolBody(key,e,json,props)
  if(props.name!=='mcp'&&(props.targetKind==='command'||e.kind==='execute'||shell(e))){
   const command=typeof props.command==='string'&&props.command?props.command:undefined
   if(command){
    body=[{id:key+'.command',k:'code',p:{text:command,lang:shellLanguage(command,props),role:'omp.tool.bash.command',wrap:true,preview:{lines:6},...(e.commandTruncated?{truncated:true}:{})}},...body]
   }
   body=body.map(node=>node.k==='ansi'?{...node,p:{...node.p,role:'omp.tool.bash.output'}}:node)
  }
 }
 if(e.commandTruncated)props.commandTruncated=true
 const preview=previews&&e.state==='ok'&&read(e)?previews.render(key,[{tool:e,fallback:body}],cwd):undefined
 const verdict=review&&e.state!=='run'?reviewVerdict(review):undefined
 return {id:key,k:'tool',p:{
  ...props,exit:e.exitCode,status,...fold,
  ...(badges.length?{badges}:{}),...(e.state==='cancelled'||verdict&&verdict[1]!=='success'?{tone:verdict&&verdict[1]!=='success'?verdict[1]:'warning'}:{}),
  ...(e.state==='run'?{age:Math.max(0,Date.now()-e.t0),preview:'children'}:{took:Math.max(0,(e.t1??e.t0)-e.t0)}),
 },c:[...(preview??body),...diffs]}
}

function readGroup(items:Item[],json:boolean,previews?:WorkerReadPreviews,cwd?:string):Node{
 const key=items[0].key
 const paths=items.map(({tool})=>pathOf(tool!)??(tool!.thumbnail?resourceCaption(tool!,payload(tool!)):undefined)??tool!.label)
 const rows=items.map(({tool},index)=>{
  const e=tool!,path=paths[index]
  const row=key+'.file.'+(e.id??index)
  const body=toolBody(row,e,json)
  const content=e.thumbnail&&body.length===1&&body[0].k==='text'&&body[0].p?.role==='omp.tool.file'?[]:body
  return {id:row,k:'section',p:{role:'omp.tool.file',head:path,...fold},c:content}
 })
 const body=previews?previews.render(key,items.map(({tool},index)=>({tool:tool!,fallback:[rows[index]]})),cwd)??rows:rows
 const end=Math.max(...items.map(({tool})=>tool!.t1??tool!.t0))
 return {id:key,k:'tool',p:{role:'omp.tool.read',name:'read',title:'Read',target:fileNames(paths),
  frame:'inline',status:'done',took:Math.max(0,end-items[0].time),...fold},c:body}
}

function assistant(key:string,entry:TranscriptEntry,end?:number,live=false,cwd?:string):Node{
 const c:Node[]=[md(key+'.text',entry.text,cwd,live)]
 if(entry.kind==='message')return {id:key,k:'col',p:{role:'omp.assistant',chatPart:'reply'},c}
 const head=key+'.head'
 if(live)c.unshift({id:head,k:'row',p:{gap:'sm'},c:[
  {id:key+'.spin',k:'spinner',p:{role:'omp.thinking.spin',style:'starburst'}},
  {id:key+'.label',k:'text',p:{spans:[{t:'Thinking…',s:'muted'}]}},
  {id:key+'.elapsed',k:'elapsed',p:{age:Math.max(0,Date.now()-entry.createdAt),format:'short'}},
 ]})
 const section=live?{role:'omp.thinking.live',head,collapsible:true,collapsed:false}
  :{role:'omp.thinking',head:'Thought',took:Math.max(0,(end??entry.createdAt)-entry.createdAt),...fold}
 return {id:key,k:'col',p:{role:'omp.assistant',chatPart:'reply'},c:[
  {id:key+'.thought',k:'section',p:{...section,chatPart:'thought'},c},
 ]}
}

export function orderedEvents(tools:ToolEvent[],entries:TranscriptEntry[]){
 return [...tools,...entries].sort((a,b)=>{
  const time=('t0'in a?a.t0:a.createdAt)-('t0'in b?b.t0:b.createdAt)
  if(time)return time
  if('t0'in a&&!('t0'in b))return b.afterToolId==null||(a.id??0)<=b.afterToolId?-1:1
  if('t0'in b&&!('t0'in a))return a.afterToolId==null||(b.id??0)<=a.afterToolId?1:-1
  return 0
 })
}

export function workerTimeline(root:string,d:DispatchRecord,tools:ToolEvent[],entries:TranscriptEntry[],surface:'acp'|'omp'='acp',json=true,cwd?:string,previews?:WorkerReadPreviews):Node[]{
 let sent:Set<string>|undefined
 const items:Item[]=orderedEvents(tools,entries).map((e,i)=>{
  if('t0'in e)return {time:e.t0,tool:e,key:root+'.tool.'+(e.id??i)}
  const item:Item={time:e.createdAt,entry:e,key:root+'.entry.'+(e.id??i)}
  if(e.kind==='peer'){
   const m=parsed(e.text)
   if(m&&typeof m.id==='string'&&typeof m.body==='string'&&Number.isFinite(m.at)
    &&typeof m.from==='string'&&typeof m.to==='string'&&typeof m.fromName==='string'&&typeof m.toName==='string'
    &&(m.from===d.workerId||m.to===d.workerId)){
    item.peer=m
    if(m.from===d.workerId)(sent??=new Set()).add(m.id)
   }
  }
  return item
 })
 const nodes:Node[]=[]
 const compactions=new Map<string,Node>()
 const successfulRead=(t?:ToolEvent)=>t?.state==='ok'&&read(t)
 let adjacent:Node|undefined
 for(let i=0;i<items.length;i++){
  const {key,entry,tool,peer}=items[i]
  if(entry?.kind==='system'&&(entry.compaction||/^Context compaction[:.]/.test(entry.text))){
   const {id,chunk,status}=entry.compaction??{}
   let node=id?compactions.get(id):adjacent
   if(!node){
    node={id:key,k:'section',p:{role:'omp.compaction',head:'Context compaction',...fold},c:[md(key+'.summary','',cwd)]}
    if(id)compactions.set(id,node)
    nodes.push(node)
   }
   adjacent=node
   if(status)node.p!.head='Context compaction · '+status
   const part=entry.text.replace(/^Context compaction(?:: |[.])/,'')
   const body=node.c![0].p!
   if(part&&part!==status&&part!==body.text){
    const next=chunk===false?part:body.text+(chunk?'':'\n')+part
    body.text=boundedOutput(next).output
   }
   continue
  }
  adjacent=undefined
  if(entry?.kind==='peer'){
   if(peer)nodes.push(peerCard(key,peer,peer.from===d.workerId?'outgoing':'incoming'))
  }else if(tool){
   let event=tool
   if(sent&&tool.state==='ok'&&/message_worker|call_mcp_tool/.test(tool.label)){
    const data=payload(tool)
    const raw:any=tool.rawOutput
    const candidate=data?.message_id?data:parsed(data?.text??raw?.content?.[0]?.text)
    const receipt=candidate?.message_id?candidate:parsed(tool.output)
    if(sent.has(receipt?.message_id)&&workerToolProps(tool).role==='omp.tool.irc'){
     if(receipt.delivery==='queued'||receipt.delivery==='steered'||receipt.delivery==='woken')continue
     if(receipt.delivery==='unavailable'&&!tool.output&&typeof receipt.reason==='string')event={...tool,output:receipt.reason}
    }
   }
   if(successfulRead(tool)&&successfulRead(items[i+1]?.tool)){
    const start=i
    while(successfulRead(items[i+1]?.tool))i++
    nodes.push(readGroup(items.slice(start,i+1),json,previews,cwd))
   }else nodes.push(toolNode(key,event,surface,json,previews,cwd))
  }else if(entry?.kind==='message'||entry?.kind==='thought'){
   const end=items[i+1]?.time??d.finishedAt
   nodes.push(assistant(key,entry,end,d.status==='running'&&!d.reported&&end==null,cwd))
  }else if(entry&&entry.kind!=='report'){
   if(entry.kind==='system'){
    const permission=permissionSystemEntry(entry.text)
    if(permission)nodes.push({id:key,k:'section',p:{head:permission.head,...fold},
     c:[{id:key+'.detail',k:'code',p:{text:permission.detail}}]})
    else nodes.push(text(key,entry.text))
   }else nodes.push(md(key,entry.text,cwd))
  }
 }
 return nodes
}

export function usageFooter(root:string,d:DispatchRecord):Node{
 const key=root+'.usage',u=d.usage
 const took=Math.max(0,(d.finishedAt??d.createdAt)-d.createdAt)
 const c:Node[]=[{id:key+'.time',k:'elapsed',p:{role:'omp.turn.time',stopped:took,format:'short'}}]
 const parts=[u?.inputTokens!=null?u.inputTokens+' in':'',u?.outputTokens!=null?u.outputTokens+' out':'',u?.tokens!=null?u.tokens+' tokens':''].filter(Boolean)
 if(parts.length)c.push(text(key+'.tokens',parts.join(' · '),'omp.turn.tokens'))
 if(u?.cost!=null)c.push(text(key+'.cost',[u.cost,u.currency].filter(x=>x!=null).join(' '),'omp.turn.cost'))
 return {id:key,k:'row',p:{role:'omp.turn.usage',gap:'sm',took},c}
}
