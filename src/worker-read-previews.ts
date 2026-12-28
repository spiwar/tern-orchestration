import {createHash} from 'node:crypto'
import {basename} from 'node:path'
import {pathKey,previewItem,stageImageBlob,type LoadedReadImage,type PreviewNode,type ReadPicture,type StagedBlob} from './read-image-preview'
import type {ToolEvent,WorkerThumbnail} from './types'
import {originalImageAvailable,workerImagePath} from './worker-thumbnail'

type ViewNode=PreviewNode
type Entry={tool:ToolEvent;fallback:ViewNode[]}
type Options={
 load:(path:string)=>Promise<LoadedReadImage|undefined>
 loadThumbnail?:(workerId:string,thumbnail:WorkerThumbnail)=>Promise<Uint8Array|undefined>
 unavailable?:(path:string)=>void
 stage?:(image:StagedBlob)=>Promise<boolean>
 publish:(image:StagedBlob,cached:boolean)=>void
 refresh:()=>void
 open:(path:string)=>void
}
type Candidate={entry:number;path:string;key:string;identity:string;thumbnail?:WorkerThumbnail}
type Group={shown:boolean;candidates:Candidate[];images:string[]}
type LegacyState={status:'pending'|'loading'|'ready'|'failed';generation:number;workerId:string;path:string;image?:ReadPicture}
type ThumbnailState={status:'pending'|'loading'|'ready'|'failed';generation:number;workerId:string;thumbnail:WorkerThumbnail}
type Target={path:string;thumbnail?:WorkerThumbnail}
type LegacyTask={key:string;generation:number;workerId:string}
type ThumbnailTask={hash:string;generation:number;workerId:string}

const THUMBNAIL_CONCURRENCY=4
const THUMBNAIL_REFRESH_WAVE=16

export class WorkerReadPreviews{
 private workerId:string|undefined
 private generation=0
 private groups=new Map<string,Group>()
 private legacyCache=new Map<string,LegacyState>()
 private thumbnailCache=new Map<string,ThumbnailState>()
 private registered=new Set<string>()
 private images=new Map<string,Target>()
 private legacyQueue:LegacyTask[]=[]
 private legacyPumping=false
 private legacyToken=0
 private thumbnailQueue:ThumbnailTask[]=[]
 private thumbnailInFlight=0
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
  this.registered.clear()
  this.images.clear()
  this.legacyQueue.length=0
  this.thumbnailQueue.length=0
  this.legacyToken++
  this.legacyPumping=false
  this.thumbnailInFlight=0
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
   if(previous){
    for(const id of previous.images)this.images.delete(id)
    this.groups.delete(key)
   }
   this.registered.delete(key)
   return undefined
  }
  const group:Group={shown:previous?.shown??false,candidates,images:previous?.images??[]}
  this.groups.set(key,group)
  const legacyCandidates=candidates.filter(candidate=>!candidate.thumbnail)
  if(legacyCandidates.length)this.registered.add(key)
  else this.registered.delete(key)
  for(const candidate of candidates)if(candidate.thumbnail)this.scheduleThumbnail(candidate)
  if(group.shown)this.scheduleLegacy(group)
  const images:ViewNode[]=[]
  const ready=new Set<number>()
  const seen=new Set<string>()
  const imageIds=new Set<string>()
  for(const candidate of candidates){
   let picture:ReadPicture
   let target:Target
   if(candidate.thumbnail){
    const state=this.thumbnailCache.get(candidate.thumbnail.id)
    if(!state||state.generation!==this.generation||state.workerId!==this.workerId||state.status!=='ready')continue
    if(seen.has(candidate.identity))continue
    seen.add(candidate.identity)
    picture={
     kind:'blob',id:candidate.thumbnail.id,mime:candidate.thumbnail.mime,
     width:candidate.thumbnail.width,height:candidate.thumbnail.height,
     name:basename(candidate.path),path:candidate.path,cachedInBlobDir:false,
    }
    target={path:candidate.path,thumbnail:candidate.thumbnail}
   }else{
    const state=this.legacyCache.get(candidate.key)
    if(!state||state.generation!==this.generation||state.workerId!==this.workerId||state.status!=='ready'||!state.image)continue
    ready.add(candidate.entry)
    if(seen.has(candidate.identity))continue
    seen.add(candidate.identity)
    picture=state.image
    target={path:state.image.path}
   }
   const base=key+'.readImage.'+candidate.entry
   const node=previewItem(base,picture,undefined,{
    caption:true,actions:{click:'orch.read.open='+base+'.pic'},
   })
   if(!node)continue
   images.push(node)
   imageIds.add(node.id)
   this.images.set(node.id,target)
  }
  for(const id of group.images)if(!imageIds.has(id))this.images.delete(id)
  group.images=[...imageIds]
  const body:ViewNode[]=[]
  if(images.length)body.push({id:key+'.readImages',k:'row',p:{role:'omp.reads.images',wrap:true},c:images})
  if(legacyCandidates.length&&!group.shown)body.push({id:key+'.readShow',k:'button',p:{
   text:legacyCandidates.length===1?'Show image':'Show images',size:'sm',variant:'quiet',
   actions:{click:'orch.read.show='+key},
  }})
  for(const [index,entry] of entries.entries()){
   const candidate=byEntry[index]
   if(candidate&&!candidate.thumbnail&&ready.has(candidate.entry))continue
   body.push(...entry.fallback)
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
 private scheduleThumbnail(candidate:Candidate){
  const thumbnail=candidate.thumbnail
  if(!thumbnail||!this.options.loadThumbnail)return
  const workerId=this.workerId
  if(!workerId)return
  if(this.thumbnailCache.has(thumbnail.id))return
  const generation=this.generation
  this.thumbnailCache.set(thumbnail.id,{status:'pending',generation,workerId,thumbnail})
  this.thumbnailQueue.push({hash:thumbnail.id,generation,workerId})
  this.pumpThumbnails()
 }
 private pumpThumbnails(){
  while(this.thumbnailInFlight<THUMBNAIL_CONCURRENCY&&this.thumbnailQueue.length){
   const task=this.thumbnailQueue.shift()!
   if(task.generation!==this.generation||task.workerId!==this.workerId)continue
   const state=this.thumbnailCache.get(task.hash)
   if(!state||state.generation!==task.generation||state.workerId!==task.workerId||state.status!=='pending')continue
   state.status='loading'
   this.thumbnailInFlight++
   void this.loadThumbnail(task,state)
  }
 }
 private async loadThumbnail(task:ThumbnailTask,state:ThumbnailState){
  let bytes:Uint8Array|undefined
  try{bytes=await this.options.loadThumbnail?.(state.workerId,state.thumbnail)}catch{}
  if(!bytes||!bytes.byteLength||createHash('sha256').update(bytes).digest('hex')!==state.thumbnail.id){
   const current=task.generation===this.generation&&task.workerId===this.workerId&&this.thumbnailCache.get(task.hash)===state&&state.status==='loading'
   if(current)state.status='failed'
   this.finishThumbnail(task)
   if(current)this.scheduleThumbnailRefresh()
   return
  }
  if(task.generation!==this.generation||task.workerId!==this.workerId||this.thumbnailCache.get(task.hash)!==state){
   this.finishThumbnail(task)
   return
  }
  let staged=false
  try{staged=await (this.options.stage??stageImageBlob)({id:state.thumbnail.id,mime:state.thumbnail.mime,bytes})}catch{}
  if(task.generation!==this.generation||task.workerId!==this.workerId||this.thumbnailCache.get(task.hash)!==state){
   this.finishThumbnail(task)
   return
  }
  state.status='ready'
  this.options.publish({id:state.thumbnail.id,mime:state.thumbnail.mime,bytes},staged)
  const current=task.generation===this.generation&&task.workerId===this.workerId&&this.thumbnailCache.get(task.hash)===state
  this.finishThumbnail(task)
  if(current)this.scheduleThumbnailRefresh()
 }
 private finishThumbnail(task:ThumbnailTask){
  if(task.generation!==this.generation||task.workerId!==this.workerId)return
  this.thumbnailInFlight=Math.max(0,this.thumbnailInFlight-1)
  this.pumpThumbnails()
 }
 private scheduleThumbnailRefresh(){
  this.thumbnailWave++
  const idle=this.thumbnailInFlight===0&&!this.thumbnailQueue.length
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
