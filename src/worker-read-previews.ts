import {createHash} from 'node:crypto'
import {basename} from 'node:path'
import {MAX_BLOB_BYTES,normalizeCandidatePath,pathKey,previewItem,stageImageBlob,type LoadedReadImage,type PreviewNode,type ReadPicture,type StagedBlob} from './read-image-preview'
import type {ToolEvent,WorkerThumbnail} from './types'
import {loadWorkerOriginal,originalImageAvailable,workerImagePath} from './worker-thumbnail'

type ViewNode=PreviewNode
type Entry={tool:ToolEvent;fallback:ViewNode[]}
type Options={
 load:(path:string)=>Promise<LoadedReadImage|undefined>
 loadThumbnail?:(workerId:string,thumbnail:WorkerThumbnail)=>Promise<Uint8Array|undefined>
 loadOriginal?:(thumbnail:WorkerThumbnail,signal?:AbortSignal)=>Promise<StagedBlob|undefined>
 unavailable?:(path:string)=>void
 stage?:(image:StagedBlob)=>Promise<boolean>
 publish:(image:StagedBlob,cached:boolean)=>void
 refresh:()=>void
 open:(path:string)=>void
}
type Candidate={entry:number;path:string;key:string;identity:string;thumbnail?:WorkerThumbnail}
type Group={shown:boolean;candidates:Candidate[];images:string[]}
type LegacyState={status:'pending'|'loading'|'ready'|'failed';generation:number;workerId:string;path:string;image?:ReadPicture}
type ThumbnailState={waiting?:Set<Candidate>;ready:boolean}
type OriginalState={refs:Set<Candidate>;scheduled:boolean;image?:Pick<StagedBlob,'id'|'mime'>;controller?:AbortController}
type Target={path:string;thumbnail?:WorkerThumbnail}
type LegacyTask={key:string;generation:number;workerId:string}
type LoadTask={load:()=>Promise<void>;finished?:()=>void}

function remainingOutput(nodes:ViewNode[],candidate:Candidate,cwd?:string):ViewNode[]{
 const matchesPath=(value:unknown)=>{
  if(typeof value!=='string')return false
  const text=value.trim()
  if(text===basename(candidate.path))return true
  const path=normalizeCandidatePath(text,cwd)
  return !!path&&pathKey(path)===candidate.key
 }
 return nodes.flatMap(node=>{
  const file=node.p?.role==='omp.tool.file'
  if(node.k==='section'&&(file||matchesPath(node.p?.head)))return remainingOutput(node.c??[],candidate,cwd)
  if((node.k==='text'||node.k==='code')&&!node.c?.length){
   if(file&&node.k==='text')return []
   const text=node.p?.text??''
   if(typeof text==='string'&&(!text.trim()||matchesPath(text)))return []
  }
  return [node]
 })
}

class LoadQueue{
 private pending=new Map<string,LoadTask>()
 private active=0
 constructor(private limit:number){}
 get idle(){return !this.active&&!this.pending.size}
 clear(){this.pending.clear()}
 remove(key:string){this.pending.delete(key)}
 add(key:string,task:LoadTask){
  this.pending.set(key,task)
  this.pump()
 }
 private pump(){
  while(this.active<this.limit&&this.pending.size){
   const [key,task]=this.pending.entries().next().value!
   this.pending.delete(key)
   this.active++
   void task.load().finally(()=>{
    this.active--
    this.pump()
    task.finished?.()
   })
  }
 }
}

const THUMBNAIL_CONCURRENCY=4
const THUMBNAIL_REFRESH_WAVE=16
const ORIGINAL_CONCURRENCY=2
const HASH=/^[0-9a-f]{64}$/i
const MIME=/^image\/[a-z0-9.+-]+$/i

export class WorkerReadPreviews{
 private workerId:string|undefined
 private generation=0
 private groups=new Map<string,Group>()
 private legacyCache=new Map<string,LegacyState>()
 private thumbnailCache=new Map<string,ThumbnailState>()
 private originalCache=new Map<string,OriginalState>()
 private registered=new Set<string>()
 private images=new Map<string,Target>()
 private legacyQueue:LegacyTask[]=[]
 private legacyPumping=false
 private legacyToken=0
 private thumbnailQueue=new LoadQueue(THUMBNAIL_CONCURRENCY)
 private originalQueue=new LoadQueue(ORIGINAL_CONCURRENCY)
 private refreshQueued=false
 private refreshToken=0
 private thumbnailWave=0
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
  this.legacyCache.clear()
  this.thumbnailCache.clear()
  for(const state of this.originalCache.values())state.controller?.abort()
  this.originalCache.clear()
  this.registered.clear()
  this.images.clear()
  this.legacyQueue.length=0
  this.thumbnailQueue.clear()
  this.originalQueue.clear()
  this.legacyToken++
  this.legacyPumping=false
  this.refreshToken++
  this.refreshQueued=false
  this.thumbnailWave=0
 }
 handle(action:string){
  if(action.startsWith('orch.read.show=')){
   const key=action.slice('orch.read.show='.length)
   if(!key||!this.registered.has(key))return false
   const group=this.groups.get(key)
   if(!group?.candidates.length)return false
   if(!group.candidates.some(candidate=>!candidate.thumbnail))return false
   if(!group.shown){
    group.shown=true
    this.scheduleLegacy(group)
    this.options.refresh()
   }else this.scheduleLegacy(group)
   return true
  }
  if(action.startsWith('orch.read.open=')){
   const id=action.slice('orch.read.open='.length)
   const target=id?this.images.get(id):undefined
   if(!target)return false
   if(!target.thumbnail){
    this.options.open(target.path)
    return true
   }
   this.openThumbnail(id,target)
   return true
  }
  return false
 }
 render(key:string,entries:Entry[],cwd?:string){
  const candidates:Candidate[]=[]
  const byEntry:Array<Candidate|undefined>=[]
  for(const [entry,{tool}] of entries.entries()){
   const detected=workerImagePath(tool,cwd)
   if(!detected)continue
   const thumbnail=this.options.loadThumbnail&&tool.thumbnail?.id&&tool.thumbnail.path?tool.thumbnail:undefined
   const path=thumbnail?.path||detected
   const normalized=pathKey(path)
   const candidate:Candidate={
    entry,path,key:normalized,
    identity:thumbnail?`t\0${thumbnail.sourceHash}\0${normalized}`:`l\0${normalized}`,
    thumbnail,
   }
   candidates.push(candidate)
   byEntry[entry]=candidate
  }
  const previous=this.groups.get(key)
  if(!candidates.length){
   if(!previous){
    this.registered.delete(key)
    return undefined
   }
   for(const id of previous.images)this.images.delete(id)
   this.groups.delete(key)
   this.updateGroupRefs(previous,undefined)
   this.registered.delete(key)
   return undefined
  }
  const group:Group={shown:previous?.shown??false,candidates,images:previous?.images??[]}
  this.groups.set(key,group)
  const legacyCandidates=candidates.filter(candidate=>!candidate.thumbnail)
  if(legacyCandidates.length)this.registered.add(key)
  else this.registered.delete(key)
  this.updateGroupRefs(previous,group)
  if(group.shown)this.scheduleLegacy(group)
  const images:ViewNode[]=[]
  const paths:ViewNode[]=[]
  const seen=new Set<string>()
  const imageIds=new Set<string>()
  for(const candidate of candidates){
   if(seen.has(candidate.identity))continue
   let picture:ReadPicture
   let target:Target
   let upgraded:OriginalState['image']
   if(candidate.thumbnail){
    if(!this.thumbnailCache.get(candidate.thumbnail.id)?.ready)continue
    upgraded=this.originalCache.get(candidate.thumbnail.sourceHash)?.image
    picture={
     kind:'blob',id:upgraded?.id??candidate.thumbnail.id,mime:upgraded?.mime??candidate.thumbnail.mime,
     width:candidate.thumbnail.width,height:candidate.thumbnail.height,
     name:basename(candidate.path),path:candidate.path,cachedInBlobDir:false,
    }
    target={path:candidate.path,thumbnail:candidate.thumbnail}
   }else{
    const state=this.legacyCache.get(candidate.key)
    if(!state||state.generation!==this.generation||state.workerId!==this.workerId||state.status!=='ready'||!state.image)continue
    picture=state.image
    target={path:state.image.path}
   }
   const base=key+'.readImage.'+candidate.entry
   const itemOptions:{caption:boolean;actions:{click:string};hoverBlob?:string;previewOnly?:boolean}={
    caption:true,actions:{click:'zoom'},
   }
   if(candidate.thumbnail){
    itemOptions.hoverBlob=candidate.thumbnail.id
    itemOptions.previewOnly=!upgraded&&!isExactThumbnail(candidate.thumbnail)
   }
   const node=previewItem(base,picture,undefined,itemOptions)
   if(!node)continue
   seen.add(candidate.identity)
   images.push(node)
   paths.push({id:base+'.path',k:'text',p:{text:target.path,actions:{click:'orch.read.open='+node.id}}})
   imageIds.add(node.id)
   this.images.set(node.id,target)
  }
  for(const id of group.images)if(!imageIds.has(id))this.images.delete(id)
  group.images=[...imageIds]
  const body:ViewNode[]=[]
  if(images.length)body.push({id:key+'.readImages',k:'row',p:{role:'omp.reads.images',wrap:true},c:images},...paths)
  if(legacyCandidates.length&&!group.shown)body.push({id:key+'.readShow',k:'button',p:{
   text:legacyCandidates.length===1?'Show image':'Show images',size:'sm',variant:'quiet',
   actions:{click:'orch.read.show='+key},
  }})
  for(const [index,entry] of entries.entries()){
   const candidate=byEntry[index]
   if(candidate&&seen.has(candidate.identity))body.push(...remainingOutput(entry.fallback,candidate,cwd||entry.tool.cwd))
   else body.push(...entry.fallback)
  }
  return body
 }
 private openThumbnail(id:string,target:Target){
  const thumbnail=target.thumbnail!
  const generation=this.generation
  const workerId=this.workerId
  void (async()=>{
   let available=false
   try{available=await originalImageAvailable(thumbnail)}catch{}
   if(generation!==this.generation||workerId!==this.workerId)return
   const current=this.images.get(id)
   if(!current||current.path!==target.path||current.thumbnail?.id!==thumbnail.id||current.thumbnail?.sourceHash!==thumbnail.sourceHash)return
   if(available)this.options.open(target.path)
   else this.options.unavailable?.(target.path)
  })()
 }
 private updateGroupRefs(previous:Group|undefined,next:Group|undefined){
  const workerId=this.workerId
  if(!workerId)return
  for(const candidate of next?.candidates??[]){
   const {thumbnail}=candidate
   if(!thumbnail)continue
   const {sourceHash}=thumbnail
   let original=this.originalCache.get(sourceHash)
   if(!original){
    original={refs:new Set(),scheduled:false}
    this.originalCache.set(sourceHash,original)
   }
   original.refs.add(candidate)
   this.scheduleThumbnail(workerId,candidate,thumbnail)
  }
  for(const candidate of previous?.candidates??[]){
   const {thumbnail}=candidate
   if(!thumbnail)continue
   const {sourceHash,id}=thumbnail
   this.thumbnailCache.get(id)?.waiting?.delete(candidate)
   const original=this.originalCache.get(sourceHash)
   if(!original)continue
   original.refs.delete(candidate)
   if(original.refs.size)continue
   this.originalCache.delete(sourceHash)
   this.originalQueue.remove(sourceHash)
   original.controller?.abort()
  }
 }
 private scheduleThumbnail(workerId:string,candidate:Candidate,thumbnail:WorkerThumbnail){
  const {id}=thumbnail
  const existing=this.thumbnailCache.get(id)
  if(existing){
   if(existing.ready)this.scheduleOriginal(thumbnail)
   else existing.waiting?.add(candidate)
   return
  }
  const waiting=new Set([candidate])
  const state:ThumbnailState={waiting,ready:false}
  this.thumbnailCache.set(id,state)
  this.thumbnailQueue.add(id,{
   load:()=>this.loadThumbnail(workerId,thumbnail,state),
   finished:()=>{
    if(this.thumbnailCache.get(id)!==state)return
    this.scheduleThumbnailRefresh()
    state.waiting=undefined
    if(state.ready)for(const ref of waiting)this.scheduleOriginal(ref.thumbnail!)
   },
  })
 }
 private async stage(blob:StagedBlob){
  try{return await (this.options.stage??stageImageBlob)(blob)}catch{return false}
 }
 private async loadThumbnail(workerId:string,thumbnail:WorkerThumbnail,state:ThumbnailState){
  const {id,mime}=thumbnail
  let bytes:Uint8Array|undefined
  try{bytes=await this.options.loadThumbnail?.(workerId,thumbnail)}catch{return}
  if(this.thumbnailCache.get(id)!==state||!bytes?.byteLength||createHash('sha256').update(bytes).digest('hex')!==id)return
  const blob={id,mime,bytes}
  const staged=await this.stage(blob)
  if(this.thumbnailCache.get(id)!==state)return
  state.ready=true
  this.options.publish(blob,staged)
 }
 private scheduleOriginal(thumbnail:WorkerThumbnail){
  const hash=thumbnail.sourceHash
  if(!hash||isExactThumbnail(thumbnail))return
  const state=this.originalCache.get(hash)
  if(!state||state.scheduled)return
  state.scheduled=true
  this.originalQueue.add(hash,{load:()=>this.loadOriginal(thumbnail,state)})
 }
 private async loadOriginal(thumbnail:WorkerThumbnail,state:OriginalState){
  const controller=new AbortController()
  state.controller=controller
  const {signal}=controller
  try{
   let blob:StagedBlob|undefined
   try{blob=await (this.options.loadOriginal??loadWorkerOriginal)(thumbnail,signal)}catch{return}
   if(signal.aborted||!validOriginal(blob))return
   const staged=await this.stage(blob)
   if(signal.aborted)return
   try{this.options.publish(blob,staged)}catch{return}
   if(signal.aborted)return
   state.image={id:blob.id,mime:blob.mime}
   this.scheduleRefresh()
  }finally{
   state.controller=undefined
  }
 }
 private scheduleThumbnailRefresh(){
  this.thumbnailWave++
  const idle=this.thumbnailQueue.idle
  const due=this.thumbnailWave===1||this.thumbnailWave%THUMBNAIL_REFRESH_WAVE===0||idle
  if(idle)this.thumbnailWave=0
  if(due)this.scheduleRefresh()
 }
 private scheduleLegacy(group:Group){
  const workerId=this.workerId
  if(!workerId)return
  const generation=this.generation
  for(const candidate of group.candidates){
   if(candidate.thumbnail)continue
   if(this.legacyCache.has(candidate.key))continue
   this.legacyCache.set(candidate.key,{status:'pending',generation,workerId,path:candidate.path})
   this.legacyQueue.push({key:candidate.key,generation,workerId})
  }
  this.pumpLegacy()
 }
 private pumpLegacy(){
  if(this.legacyPumping)return
  this.legacyPumping=true
  const token=++this.legacyToken
  void this.drainLegacy(token).finally(()=>{
   if(token!==this.legacyToken)return
   this.legacyPumping=false
   if(this.legacyQueue.length)this.pumpLegacy()
  })
 }
 private async drainLegacy(token:number){
  while(token===this.legacyToken&&this.legacyQueue.length){
   const task=this.legacyQueue.shift()!
   if(task.generation!==this.generation||task.workerId!==this.workerId)continue
   const state=this.legacyCache.get(task.key)
   if(!state||state.generation!==task.generation||state.workerId!==task.workerId||state.status!=='pending')continue
   state.status='loading'
   let loaded:LoadedReadImage|undefined
   try{loaded=await this.options.load(state.path)}catch{}
   if(token!==this.legacyToken||task.generation!==this.generation||task.workerId!==this.workerId)continue
   if(this.legacyCache.get(task.key)!==state)continue
   if(loaded&&(loaded.kind==='blob'||loaded.kind==='svg')){
    const {bytes,...image}=loaded
    this.legacyCache.set(task.key,{status:'ready',generation:task.generation,workerId:task.workerId,path:image.path,image})
    this.options.publish({id:loaded.id,mime:loaded.mime,bytes},loaded.cachedInBlobDir)
   }else{
    this.legacyCache.set(task.key,{status:'failed',generation:task.generation,workerId:task.workerId,path:state.path})
   }
   this.scheduleRefresh()
  }
 }
 private scheduleRefresh(){
  if(this.refreshQueued)return
  this.refreshQueued=true
  const token=++this.refreshToken
  const generation=this.generation
  queueMicrotask(()=>{
   if(token!==this.refreshToken)return
   this.refreshQueued=false
   if(generation!==this.generation)return
   this.options.refresh()
  })
 }
}

const isExactThumbnail=(thumbnail:WorkerThumbnail)=>thumbnail.mime==='image/svg+xml'||thumbnail.id===thumbnail.sourceHash
const validOriginal=(blob:StagedBlob|undefined):blob is StagedBlob=>{
 if(!blob||typeof blob!=='object')return false
 const {id,bytes,mime}=blob
 if(typeof id!=='string'||!HASH.test(id)||typeof mime!=='string'||!MIME.test(mime))return false
 if(!(bytes instanceof Uint8Array)||!bytes.byteLength||bytes.byteLength>MAX_BLOB_BYTES)return false
 return createHash('sha256').update(bytes).digest('hex')===id.toLowerCase()
}
