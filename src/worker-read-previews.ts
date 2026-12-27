import {extname} from 'node:path'
import {extractReadMediaPaths,imageMimeForPath,normalizeCandidatePath,pathKey,previewItem,type LoadedReadImage,type PreviewNode,type ReadPicture,type StagedBlob} from './read-image-preview'
import type {ToolEvent} from './types'

type ViewNode=PreviewNode
type Entry={tool:ToolEvent;fallback:ViewNode[]}
type Options={
 load:(path:string)=>Promise<LoadedReadImage|undefined>
 publish:(image:StagedBlob,cached:boolean)=>void
 refresh:()=>void
 open:(path:string)=>void
}
type Candidate={entry:number;path:string;key:string}
type Group={shown:boolean;candidates:Candidate[];images:string[]}
type CacheState={status:'pending'|'loading'|'ready'|'failed';generation:number;workerId:string;path:string;image?:ReadPicture}

const isImagePath=(path:string)=>!!imageMimeForPath(path)||extname(path).toLowerCase()==='.svg'
const isReadTool=(tool:ToolEvent)=>{
 if(tool.state!=='ok')return false
 if(tool.kind==='execute'||tool.kind==='command'||tool.exitCode!=null)return false
 if(/^(?:bash|shell|terminal|run|execute|powershell)\b/i.test(tool.label))return false
 return tool.kind==='read'||/^(?:read(?:_file|\s+file)?|view[_\s-]?image)(?:\s|$)/i.test(tool.label)
}

function unquotePath(raw:string){
 const trimmed=raw.trim()
 if(trimmed.length>=2&&/^[`"']/.test(trimmed)&&trimmed.at(-1)===trimmed[0])return trimmed.slice(1,-1).trim()
 return trimmed
}

function workerCandidatePath(raw:string,cwd?:string){
 const candidate=unquotePath(raw)
 if(!candidate||/[\r\n]/.test(candidate))return undefined
 if(/^[\\/]{2}/.test(candidate))return undefined
 if(/^file:/i.test(candidate)){
  if(!/^file:\/\//i.test(candidate))return undefined
  try{
   const url=new URL(candidate)
   if(url.protocol!=='file:'||url.username||url.password||url.hostname)return undefined
  }catch{return undefined}
 }else if(/^[A-Za-z][A-Za-z0-9+.-]*:/.test(candidate)&&!/^[A-Za-z]:[\\/]/.test(candidate))return undefined
 const path=normalizeCandidatePath(candidate,cwd)
 if(!path||/^[\\/]{2}/.test(path))return undefined
 return path
}

function resourceLinks(content:unknown,out:string[]){
 if(!Array.isArray(content))return
 for(const item of content){
  if(!item||typeof item!=='object')continue
  const inner='content'in item?item.content:item
  if(!inner||typeof inner!=='object')continue
  const uri='uri'in inner&&typeof inner.uri==='string'?inner.uri.trim():''
  const name='name'in inner&&typeof inner.name==='string'?inner.name.trim():''
  if(!('type'in inner)||inner.type!=='resource_link')continue
  if(uri){
   if(/^file:\/\//i.test(uri)||!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(uri)||/^[A-Za-z]:[\\/]/.test(uri))out.push(uri)
  }else if(name)out.push(name)
 }
}

export class WorkerReadPreviews{
 private workerId:string|undefined
 private generation=0
 private groups=new Map<string,Group>()
 private cache=new Map<string,CacheState>()
 private registered=new Set<string>()
 private images=new Map<string,string>()
 private queue:Array<{key:string;generation:number;workerId:string}>=[]
 private pumping=false
 private drainToken=0
 constructor(private options:Options){}
 begin(workerId:string){
  if(this.workerId!==workerId){
   this.reset()
   this.workerId=workerId
  }
  this.registered.clear()
  this.images.clear()
 }
 reset(){
  this.generation++
  this.workerId=undefined
  this.groups.clear()
  this.cache.clear()
  this.registered.clear()
  this.images.clear()
  this.queue.length=0
  this.drainToken++
  this.pumping=false
 }
 handle(action:string){
  if(action.startsWith('orch.read.show=')){
   const key=action.slice('orch.read.show='.length)
   if(!key||!this.registered.has(key))return false
   const group=this.groups.get(key)
   if(!group?.candidates.length)return false
   if(!group.shown){
    group.shown=true
    this.schedule(group)
    this.options.refresh()
   }else this.schedule(group)
   return true
  }
  if(action.startsWith('orch.read.open=')){
   const id=action.slice('orch.read.open='.length)
   const path=id?this.images.get(id):undefined
   if(!path)return false
   this.options.open(path)
   return true
  }
  return false
 }
 render(key:string,entries:Entry[],cwd?:string){
  const candidates:Candidate[]=[]
  const byEntry:Array<Candidate|undefined>=[]
  for(const [entry,{tool}] of entries.entries()){
   if(!isReadTool(tool))continue
   const path=this.imagePath(tool,cwd)
   if(!path)continue
   const candidate={entry,path,key:pathKey(path)}
   candidates.push(candidate)
   byEntry[entry]=candidate
  }
  const previous=this.groups.get(key)
  if(!candidates.length){
   if(previous){
    for(const id of previous.images)this.images.delete(id)
    this.groups.delete(key)
   }
   return undefined
  }
  const group:Group={shown:previous?.shown??false,candidates,images:previous?.images??[]}
  this.groups.set(key,group)
  this.registered.add(key)
  if(!group.shown)return [{id:key+'.readShow',k:'button',p:{
   text:candidates.length===1?'Show image':'Show images',size:'sm',variant:'quiet',
   actions:{click:'orch.read.show='+key},
  }},...entries.flatMap(entry=>entry.fallback)]
  this.schedule(group)
  const images:ViewNode[]=[]
  const ready=new Set<string>()
  const seen=new Set<string>()
  const imageIds=new Set<string>()
  for(const candidate of candidates){
   const state=this.cache.get(candidate.key)
   if(!state||state.generation!==this.generation||state.status!=='ready'||!state.image)continue
   ready.add(candidate.key)
   if(seen.has(candidate.key))continue
   seen.add(candidate.key)
   const base=key+'.readImage.'+candidate.entry
   const node=previewItem(base,state.image,undefined,{
    caption:true,actions:{click:'orch.read.open='+base+'.pic'},
   })
   if(!node)continue
   images.push(node)
   imageIds.add(node.id)
   this.images.set(node.id,state.image.path)
  }
  for(const id of group.images)if(!imageIds.has(id))this.images.delete(id)
  group.images=[...imageIds]
  const body:ViewNode[]=[]
  if(images.length)body.push({id:key+'.readImages',k:'row',p:{role:'omp.reads.images',wrap:true},c:images})
  for(const [index,entry] of entries.entries()){
   const candidate=byEntry[index]
   if(candidate&&ready.has(candidate.key))continue
   body.push(...entry.fallback)
  }
  return body
 }
 private imagePath(tool:ToolEvent,cwd?:string){
  const base=cwd||tool.cwd||undefined
  const pick=(values:readonly string[])=>{
   for(const value of values){
    const path=workerCandidatePath(value,base)
    if(path&&isImagePath(path))return path
   }
  }
  const direct:string[]=[]
  const add=(value:unknown)=>{if(typeof value==='string'&&value.trim())direct.push(value)}
  for(const file of tool.files??[])add(file)
  for(const location of tool.locations??[])add(location.path)
  resourceLinks(tool.content,direct)
  const found=pick(direct)
  if(found)return found
  const label=tool.label?.trim()??''
  const view=/^view[_\s-]?image\s+(.+)$/i.exec(label)
  const labelPaths=view?extractReadMediaPaths({title:'Read',target:view[1]},base):extractReadMediaPaths({title:label},base)
  if(tool.target&&!(labelPaths.length&&/^(?:read|view|open|inspect)\b/i.test(tool.target.trim()))){
   const targetPath=pick(extractReadMediaPaths({title:'Read',target:tool.target},base))
   if(targetPath)return targetPath
  }
  return pick(labelPaths)
 }
 private schedule(group:Group){
  const workerId=this.workerId
  if(!workerId)return
  const generation=this.generation
  for(const candidate of group.candidates){
   if(this.cache.has(candidate.key))continue
   this.cache.set(candidate.key,{status:'pending',generation,workerId,path:candidate.path})
   this.queue.push({key:candidate.key,generation,workerId})
  }
  this.pump()
 }
 private pump(){
  if(this.pumping)return
  this.pumping=true
  const token=++this.drainToken
  void this.drain(token).finally(()=>{
   if(token!==this.drainToken)return
   this.pumping=false
   if(this.queue.length)this.pump()
  })
 }
 private async drain(token:number){
  while(token===this.drainToken&&this.queue.length){
   const task=this.queue.shift()!
   if(task.generation!==this.generation||task.workerId!==this.workerId)continue
   const state=this.cache.get(task.key)
   if(!state||state.generation!==task.generation||state.status!=='pending')continue
   state.status='loading'
   let loaded:LoadedReadImage|undefined
   try{loaded=await this.options.load(state.path)}catch{}
   if(token!==this.drainToken||task.generation!==this.generation||task.workerId!==this.workerId)continue
   if(this.cache.get(task.key)!==state)continue
   if(loaded&&(loaded.kind==='blob'||loaded.kind==='svg')){
    const {bytes,...image}=loaded
    this.cache.set(task.key,{status:'ready',generation:task.generation,workerId:task.workerId,path:image.path,image})
    this.options.publish({id:loaded.id,mime:loaded.mime,bytes},loaded.cachedInBlobDir)
   }else{
    this.cache.set(task.key,{status:'failed',generation:task.generation,workerId:task.workerId,path:state.path})
   }
   this.options.refresh()
  }
 }
}
