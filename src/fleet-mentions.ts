import {jobDisplayStatus,type BackgroundJob} from './background-jobs'
import {fleetJobs} from './fleet-chrome'
import type {TrayWorkerSnapshot} from './types'

type Job=BackgroundJob&{ref?:string;owner?:string}
type Occurrence={from:number;to:number;kind:'uri'|'code'}
type Entry={
 kind:'agent'|'job'
 href:string
 status:string
 preferred:string
 fallback:string
 occurrences:Occurrence[]
 display?:string
}
type Found={entry:Entry;occ:Occurrence}
type Rendered={text:string;spans:{entry:Entry;from:number;to:number}[]}

const URI_RE=/(?<![\p{L}\p{N}_./\\:@$%\-])(agent|proc):\/\/([\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*)(?![\p{L}\p{N}_/\\:@%\-]|\.[\p{L}\p{N}_-]|[?#&=])/gu
const URI_TOKEN_RE=/^(agent|proc):\/\/([\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*)$/u
const CODE_URI_RE=/^(`+) ?((?:agent|proc):\/\/[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*) ?\1$/u

const safeUnderscores=(text:string)=>{
 for(let i=0;i<text.length;i++)if(text[i]==='_'&&!(i>0&&/[\p{L}\p{N}]/u.test(text[i-1])&&i+1<text.length&&/[\p{L}\p{N}]/u.test(text[i+1])))return false
 return true
}
const safeLabel=(text:string)=>!!text&&/^[\p{L}\p{N}]/u.test(text)&&!/[\x00-\x1f\x7f`*\[\]<>\\#&!|~{}^=]|:\/\//.test(text)&&!/^\d+[.)]\s/.test(text)&&safeUnderscores(text)
const safeUri=(text:string)=>!!text&&!/[\x00-\x1f\x7f\s`*\[\]<>\\#&!|~{}^=]/.test(text)&&safeUnderscores(text)

function fencedBlocked(text:string){
 const blocked=new Uint8Array(text.length)
 let fence='',pos=0
 while(pos<=text.length){
  const nl=text.indexOf('\n',pos)
  const end=nl<0?text.length:nl
  const line=text.slice(pos,end)
  const match=/^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
  if(fence){
   for(let i=pos;i<end;i++)blocked[i]=1
   if(match&&match[1][0]===fence[0]&&match[1].length>=fence.length&&!match[2].trim())fence=''
  }else if(match&&!(match[1][0]==='`'&&match[2].includes('`'))){
   fence=match[1]
   for(let i=pos;i<end;i++)blocked[i]=1
  }
  if(nl<0)break
  pos=nl+1
 }
 return blocked
}

function tagNameAt(text:string,index:number){
 if(index>=text.length||!/[A-Za-z]/.test(text[index]))return
 let end=index
 while(end<text.length&&/[A-Za-z0-9-]/.test(text[end]))end++
 return {name:text.slice(index,end),end}
}

function tagEnd(text:string,from:number){
 let quote=''
 for(let i=from;i<text.length;i++){
  const c=text[i]
  if(quote){if(c===quote)quote='';continue}
  if(c==='"'||c==="'"){quote=c;continue}
  if(c==='>')return i
  if(c==='<')return -1
 }
 return -1
}

function matchingClose(text:string,from:number,name:string,blocked:Uint8Array){
 let depth=1
 for(let i=from;i<text.length;){
  if(blocked[i]||text[i]!=='<'){i++;continue}
  let j=i+1,closing=false
  if(text[j]==='/'){closing=true;j++}
  const tag=tagNameAt(text,j)
  if(!tag){i++;continue}
  const gt=tagEnd(text,tag.end)
  if(gt<0){i++;continue}
  if(tag.name.toLowerCase()===name){
   if(closing){
    depth--
    if(depth===0)return gt+1
   }else if(text[gt-1]!=='/')depth++
  }
  i=gt+1
 }
 return -1
}

function maskHtml(text:string,start:number,blocked:Uint8Array){
 if(text.startsWith('<!--',start)){
  const close=text.indexOf('-->',start+4)
  const end=close<0?text.length:close+3
  for(let i=start;i<end;i++)blocked[i]=1
  return end
 }
 let i=start+1,closing=false
 if(text[i]==='/'){closing=true;i++}
 const tag=tagNameAt(text,i)
 if(!tag)return start
 const gt=tagEnd(text,tag.end)
 if(gt<0)return start
 const end=gt+1,selfClosing=text[gt-1]==='/'
 for(let k=start;k<end;k++)blocked[k]=1
 if(closing||selfClosing)return end
 const close=matchingClose(text,end,tag.name.toLowerCase(),blocked)
 if(close<0)return end
 for(let k=end;k<close;k++)blocked[k]=1
 return close
}

function maskLinks(text:string,blocked:Uint8Array){
 for(const re of [/!?\[[^\]\n]*\]\([^)\n]*\)/g,/!?\[[^\]\n]*\]\[[^\]\n]*\]/g]){
  for(const match of text.matchAll(re)){
   const from=match.index!,to=from+match[0].length
   for(let i=from;i<to;i++)blocked[i]=1
  }
 }
}

function scanInline(text:string,blocked:Uint8Array){
 const code:{from:number;to:number}[]=[]
 const n=text.length
 for(let i=0;i<n;){
  if(blocked[i]){i++;continue}
  const c=text[i]
  if(c==='`'){
   let j=i
   while(j<n&&text[j]==='`')j++
   const len=j-i
   let close=-1,k=j
   while(k<n){
    if(blocked[k]){k++;continue}
    if(text[k]==='`'){
     let e=k
     while(e<n&&text[e]==='`')e++
     if(e-k===len){close=e;break}
     k=e
     continue
    }
    k++
   }
   if(close<0){i=j;continue}
   for(let p=i;p<close;p++)blocked[p]=1
   code.push({from:i,to:close})
   i=close
   continue
  }
  if(c==='<'){
   const end=maskHtml(text,i,blocked)
   i=end>i?end:i+1
   continue
  }
  i++
 }
 return code
}

function countAll(text:string,needle:string,blocked:Uint8Array){
 if(!needle)return 0
 let count=0,at=0
 while(true){
  const found=text.indexOf(needle,at)
  if(found<0)return count
  if(!blocked[found])count++
  at=found+1
 }
}

function workerLabel(entry:Entry,group:Entry[],out:string){
 const name='@'+entry.preferred
 const peers=group.filter(other=>other!==entry&&other.kind==='agent')
 if(!peers.length&&entry.display===entry.preferred)return name
 const id=URI_TOKEN_RE.exec(entry.href)?.[2]
 if(!id)return
 for(let size=Math.min(4,id.replace(/^w_/,'').length);size<=id.length;size++){
  const suffix=id.slice(-size)
  if(!/^[\p{L}\p{N}]/u.test(suffix)||!safeUnderscores(suffix))continue
  if(size<id.length&&peers.some(other=>other.href.endsWith(suffix)))continue
  const label=`${name} (${suffix})`
  if(!out.includes(label))return label
 }
}

function render(text:string,found:Found[]):Rendered{
 const ordered=[...found].sort((a,b)=>a.occ.from-b.occ.from||b.occ.to-a.occ.to)
 let out='',cursor=0
 const spans:{entry:Entry;from:number;to:number}[]=[]
 for(const {entry,occ} of ordered){
  const display=entry.display
  if(!display||occ.from<cursor)continue
  out+=text.slice(cursor,occ.from)
  const from=out.length
  out+=display
  spans.push({entry,from,to:out.length})
  cursor=occ.to
 }
 out+=text.slice(cursor)
 return {text:out,spans}
}

export function fleetMentions(text:string,workers:readonly TrayWorkerSnapshot[],jobs:readonly BackgroundJob[]):{text:string;marks:{t:string;href:string;status:string}[]}|undefined{
 if(!text||(!workers.length&&!jobs.length))return
 if(!text.includes('agent://')&&!text.includes('proc://'))return

 const workersById=new Map<string,TrayWorkerSnapshot[]>()
 const workersByName=new Map<string,TrayWorkerSnapshot[]>()
 for(const worker of workers){
  const ids=workersById.get(worker.id)
  if(ids)ids.push(worker)
  else workersById.set(worker.id,[worker])
  const name=worker.name.trim()
  if(name){
   const names=workersByName.get(name)
   if(names)names.push(worker)
   else workersByName.set(name,[worker])
  }
 }

 const workerEntries=new Map<TrayWorkerSnapshot,Entry>()
 const agentEntry=(worker:TrayWorkerSnapshot)=>{
  const existing=workerEntries.get(worker)
  if(existing)return existing
  const id=worker.id
  const entry:Entry={
   kind:'agent',
   href:'agent://'+id,
   status:worker.status,
   preferred:worker.name.trim()||id,
   fallback:'agent://'+id,
   occurrences:[],
  }
  workerEntries.set(worker,entry)
  return entry
 }

 const jobEntriesByRef=new Map<string,Entry>()
 const jobIds=new Map<string,Entry[]>()
 const addJobEntry=(job:BackgroundJob,ref:string)=>{
  let entry=jobEntriesByRef.get(ref)
  if(!entry){
   const label=job.label.replace(/\s+/g,' ').trim()
   entry={
    kind:'job',
    href:'job://'+ref,
    status:jobDisplayStatus(job),
    preferred:label||ref,
    fallback:job.kind==='remote'&&/^(?:rj_[0-9a-f]{32}|rt_[0-9a-f]+(?:_\d+)?)$/.test(job.id)?'proc://'+job.id:'proc://'+ref,
    occurrences:[],
   }
   jobEntriesByRef.set(ref,entry)
  }
  const ids=jobIds.get(job.id)
  if(ids)ids.push(entry)
  else jobIds.set(job.id,[entry])
  return entry
 }

 const foreground:BackgroundJob[]=[]
 const encodedOwners=new Set<string>()
 for(const raw of jobs as readonly Job[]){
  if(typeof raw.ref==='string'&&raw.ref){
   addJobEntry(raw,raw.ref)
   if(typeof raw.owner==='string')encodedOwners.add(raw.owner)
  }else foreground.push(raw)
 }
 for(const job of fleetJobs([],foreground))addJobEntry(job,job.ref)
 const rawWorkers=workers.filter(worker=>!encodedOwners.has(worker.id))
 for(const job of fleetJobs(rawWorkers,[]))addJobEntry(job,job.ref)

 const resolveUri=(scheme:string,token:string):Entry|undefined=>{
  if(scheme==='agent'){
   const byId=workersById.get(token)
   if(byId)return byId.length===1?agentEntry(byId[0]):undefined
   const byName=workersByName.get(token)
   return byName?.length===1?agentEntry(byName[0]):undefined
  }
  const byRef=jobEntriesByRef.get(token)
  if(byRef)return byRef
  const byId=jobIds.get(token)
  return byId?.length===1?byId[0]:undefined
 }

 const blocked=fencedBlocked(text)
 maskLinks(text,blocked)
 const codeSpans=scanInline(text,blocked)
 const entries=new Set<Entry>()

 for(const match of text.matchAll(URI_RE)){
  const from=match.index!,to=from+match[0].length
  if(blocked[from])continue
  const entry=resolveUri(match[1],match[2])
  if(!entry)continue
  entry.occurrences.push({from,to,kind:'uri'})
  entries.add(entry)
 }

 for(const span of codeSpans){
  const raw=text.slice(span.from,span.to)
  const code=CODE_URI_RE.exec(raw)
  if(!code)continue
  const token=URI_TOKEN_RE.exec(code[2])
  if(!token)continue
  const entry=resolveUri(token[1],token[2])
  if(!entry)continue
  entry.occurrences.push({from:span.from,to:span.to,kind:'code'})
  entries.add(entry)
 }

 if(!entries.size)return
 const active=[...entries]
 for(const entry of active){
  entry.display=safeLabel(entry.preferred)?entry.preferred:safeUri(entry.fallback)?entry.fallback:undefined
 }

 const byPreferred=new Map<string,Entry[]>()
 for(const entry of active){
  if(entry.display!==entry.preferred)continue
  const list=byPreferred.get(entry.preferred)
  if(list)list.push(entry)
  else byPreferred.set(entry.preferred,[entry])
 }
 for(const group of byPreferred.values()){
  if(group.length<2)continue
  for(const entry of group)if(entry.kind==='job')entry.display=safeUri(entry.fallback)?entry.fallback:undefined
 }

 const found:Found[]=active.flatMap(entry=>entry.occurrences.map(occ=>({entry,occ})))
 let guard=active.length*3+4
 while(guard-->0){
  const {text:out,spans}=render(text,found)
  const blockedOut=fencedBlocked(out)
  let changed=false
  for(const entry of active){
   if(!entry.display)continue
   const intended=spans.filter(span=>span.entry===entry).length
   if(!intended)continue
   if(countAll(out,entry.display,blockedOut)===intended)continue
   const next=entry.kind==='agent'&&entry.display!==entry.fallback
    ?workerLabel(entry,byPreferred.get(entry.preferred)!,out)
    :entry.display!==entry.fallback&&safeUri(entry.fallback)?entry.fallback:undefined
   if(next!==entry.display){
    entry.display=next
    changed=true
   }
  }
  if(!changed)break
 }

 const {text:out,spans}=render(text,found)
 if(!spans.length)return
 const seenEntries=new Set<Entry>()
 const marks:{t:string;href:string;status:string}[]=[]
 for(const span of spans){
  if(seenEntries.has(span.entry))continue
  seenEntries.add(span.entry)
  marks.push({t:span.entry.display!,href:span.entry.href,status:span.entry.status})
 }
 return marks.length?{text:out,marks}:undefined
}
