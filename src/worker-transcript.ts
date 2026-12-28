import type {DispatchRecord,ToolEvent,TranscriptEntry} from './types'
import {workerToolProps} from './tool-display'
import {workerDiff} from './worker-diff'
import {boundedOutput} from './worker-output'
import type {WorkerReadPreviews} from './worker-read-previews'

type Node={id:string;k:string;p?:Record<string,any>;c?:Node[]}
type Item={time:number;key:string;tool?:ToolEvent;entry?:TranscriptEntry}
const fold={collapsible:true,collapsed:true}
const text=(id:string,value:string,role?:string):Node=>({id,k:'text',p:{text:value,...(role?{role}:{})}})
const md=(id:string,value:string,cwd?:string,stream=false):Node=>({id,k:'md',p:{text:value,...(cwd?{cwd}:{}),...(stream?{stream}:{})}})
const shell=(tool:ToolEvent)=>tool.kind==='execute'||tool.kind==='command'||tool.exitCode!=null
 ||/^(?:bash|shell|terminal|run|execute|powershell)\b/i.test(tool.label)
const read=(tool:ToolEvent)=>!shell(tool)&&(tool.kind==='read'
 ||/^(?:read(?:_file|\s+file)?|view[_\s-]?image)(?:\s|$)/i.test(tool.label))
const pathOf=(tool:ToolEvent)=>tool.locations?.[0]?.path??tool.files?.[0]??tool.target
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
 const status={run:'running',ok:'done',err:'error',cancelled:'cancelled'}[e.state]
 const props=workerToolProps(e,counts)
 const body=toolBody(key,e,json,props)
 const preview=previews&&e.state==='ok'&&read(e)?previews.render(key,[{tool:e,fallback:body}],cwd):undefined
 return {id:key,k:'tool',p:{
  ...props,exit:e.exitCode,status,...fold,
  ...(badges.length?{badges}:{}),...(e.state==='cancelled'?{tone:'warning'}:{}),
  ...(e.state==='run'?{age:Math.max(0,Date.now()-e.t0),preview:'children'}:{took:Math.max(0,(e.t1??e.t0)-e.t0)}),
 },c:[...(preview??body),...diffs]}
}

function readGroup(items:Item[],json:boolean,previews?:WorkerReadPreviews,cwd?:string):Node{
 const key=items[0].key
 const rows=items.map(({tool},index)=>{
  const e=tool!,path=pathOf(e)??(e.thumbnail?resourceCaption(e,payload(e)):undefined)??e.label
  const row=key+'.file.'+(e.id??index)
  const body=toolBody(row,e,json)
  const content=e.thumbnail&&body.length===1&&body[0].k==='text'&&body[0].p?.role==='omp.tool.file'?[]:body
  return {id:row,k:'section',p:{role:'omp.tool.file',head:path,...fold},c:content}
 })
 const body=previews?previews.render(key,items.map(({tool},index)=>({tool:tool!,fallback:[rows[index]]})),cwd)??rows:rows
 const end=Math.max(...items.map(({tool})=>tool!.t1??tool!.t0))
 return {id:key,k:'tool',p:{role:'omp.tool.read',name:'read',title:'Read',target:rows.length+' files',
  frame:'inline',status:'done',took:Math.max(0,end-items[0].time),...fold},c:body}
}

function assistant(key:string,entry:TranscriptEntry,end?:number,live=false,cwd?:string):Node{
 const c:Node[]=[md(key+'.text',entry.text,cwd,live)]
 if(entry.kind==='message')return {id:key,k:'col',p:{role:'omp.assistant',chatPart:'reply'},c}
 const indicator:Node[] = live?[{id:key+'.live',k:'row',p:{role:'omp.thinking.live',chatPart:'thought'},c:[
  {id:key+'.spin',k:'spinner',p:{role:'omp.thinking.spin',style:'starburst'}},
  {id:key+'.elapsed',k:'elapsed',p:{age:Math.max(0,Date.now()-entry.createdAt),format:'short'}},
 ]}]:[]
 const timing=live?{head:'Thinking'}:{head:'Thought',took:Math.max(0,(end??entry.createdAt)-entry.createdAt)}
 return {id:key,k:'col',p:{role:'omp.assistant',chatPart:'reply'},c:[
  ...indicator,{id:key+'.thought',k:'section',p:{role:'omp.thinking',...timing,...fold,chatPart:'thought'},c},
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
 const items:Item[]=orderedEvents(tools,entries).map((e,i)=>'t0'in e
  ?{time:e.t0,tool:e,key:root+'.tool.'+(e.id??i)}
  :{time:e.createdAt,entry:e,key:root+'.entry.'+(e.id??i)})
 const nodes:Node[]=[]
 const compactions=new Map<string,Node>()
 const successfulRead=(t?:ToolEvent)=>t?.state==='ok'&&read(t)
 let adjacent:Node|undefined
 for(let i=0;i<items.length;i++){
  const {key,entry,tool}=items[i]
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
  if(tool){
   if(successfulRead(tool)&&successfulRead(items[i+1]?.tool)){
    const start=i
    while(successfulRead(items[i+1]?.tool))i++
    nodes.push(readGroup(items.slice(start,i+1),json,previews,cwd))
   }else nodes.push(toolNode(key,tool,surface,json,previews,cwd))
  }else if(entry?.kind==='message'||entry?.kind==='thought'){
   const end=items[i+1]?.time??d.finishedAt
   nodes.push(assistant(key,entry,end,d.status==='running'&&!d.reported&&end==null,cwd))
  }else if(entry&&entry.kind!=='report')nodes.push(entry.kind==='system'?text(key,entry.text):md(key,entry.text,cwd))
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
