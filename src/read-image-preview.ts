import {createHash} from 'node:crypto'
import {constants,existsSync} from 'node:fs'
import {lstat,mkdtemp,open,rename,rm,stat,unlink,writeFile} from 'node:fs/promises'
import {homedir,tmpdir} from 'node:os'
import {basename,extname,isAbsolute,join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {mediaTool,runMediaTool} from './media-attachments'

const ST='\x1b\\'
export const MAX_BLOB_BYTES=16*1024*1024
export const MAX_SVG_BYTES=256*1024
export const MAX_MEDIA_BYTES=64*1024*1024
export const MAX_RASTER_SIDE=4096
const MAX_DISPLAY_SIDE=16384
const MAX_DISPLAY_SOURCE_PIXELS=64<<20
const MAX_DISPLAY_WHOLE_PIXELS=16<<20
const MAX_PREVIEW_SIDE=2048
const SVG_MIME='image/svg+xml'
const IMAGE_MIMES:Record<string,string>={
 '.png':'image/png',
 '.jpg':'image/jpeg',
 '.jpeg':'image/jpeg',
 '.gif':'image/gif',
 '.webp':'image/webp',
}
const STREAM_MEDIA=/\.(?:mp4|webm|mov|mkv|avi|m4v|mp3|wav|ogg|m4a|flac|aac)$/i
const READ_VERB=/^(?:read|view|open|inspect)(?:[\s_-]+(?:file|image|media|video|audio))?$/i
const READ_PREFIX=/^(?:read|view|open|inspect)(?:\s+(?:file|(?:image|media|video|audio)(?=\s+(?:[`"']|\S*[\\/]))))?\s+(.+)$/i

let tmpCounter=0

export type ImageDimensions={width:number;height:number}
export type StagedBlob={id:string;mime:string;bytes:Uint8Array}
export type ImageBlob=ImageDimensions&StagedBlob
export type ReadPicture=Omit<StagedBlob,'bytes'>&{name:string;path:string;cachedInBlobDir:boolean}&(
 |(ImageDimensions&{kind:'blob'})
 |{kind:'svg'}
)
export type ReadMedia={kind:'media';path:string;name:string}
export type LoadedReadImage=(ReadPicture&StagedBlob)|ReadMedia

const isSvgPath=(path:string)=>extname(path).toLowerCase()==='.svg'

export function imageMimeForPath(path:string){
 return IMAGE_MIMES[extname(path).toLowerCase()]
}

export function parseImageDimensions(bytes:Uint8Array,mime:string):ImageDimensions|undefined{
 const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength)
 if(mime==='image/png'){
  if(bytes.byteLength<24)return undefined
  if(bytes[0]!==0x89||bytes[1]!==0x50||bytes[2]!==0x4e||bytes[3]!==0x47||bytes[4]!==0x0d||bytes[5]!==0x0a||bytes[6]!==0x1a||bytes[7]!==0x0a)return undefined
  if(bytes[12]!==0x49||bytes[13]!==0x48||bytes[14]!==0x44||bytes[15]!==0x52)return undefined
  const width=view.getUint32(16,false),height=view.getUint32(20,false)
  return width>0&&height>0?{width,height}:undefined
 }
 if(mime==='image/gif'){
  if(bytes.byteLength<10)return undefined
  const hdr=Buffer.from(bytes.subarray(0,6)).toString('ascii')
  if(hdr!=='GIF87a'&&hdr!=='GIF89a')return undefined
  const width=view.getUint16(6,true),height=view.getUint16(8,true)
  return width>0&&height>0?{width,height}:undefined
 }
 if(mime==='image/webp'){
  if(bytes.byteLength<30)return undefined
  if(Buffer.from(bytes.subarray(0,4)).toString('ascii')!=='RIFF'||Buffer.from(bytes.subarray(8,12)).toString('ascii')!=='WEBP')return undefined
  const chunk=Buffer.from(bytes.subarray(12,16)).toString('ascii')
  if(chunk==='VP8X'){
   const width=1+(bytes[24]|(bytes[25]<<8)|(bytes[26]<<16))
   const height=1+(bytes[27]|(bytes[28]<<8)|(bytes[29]<<16))
   return width>0&&height>0?{width,height}:undefined
  }
  if(chunk==='VP8L'){
   if(bytes[20]!==0x2f)return undefined
   const bits=view.getUint32(21,true)
   const width=(bits&0x3fff)+1,height=((bits>>14)&0x3fff)+1
   return width>0&&height>0?{width,height}:undefined
  }
  if(chunk==='VP8 '){
   const width=view.getUint16(26,true)&0x3fff,height=view.getUint16(28,true)&0x3fff
   return width>0&&height>0?{width,height}:undefined
  }
  return undefined
 }
 if(mime==='image/jpeg'){
  if(bytes.byteLength<4||bytes[0]!==0xff||bytes[1]!==0xd8)return undefined
  let i=2
  while(i+3<bytes.byteLength){
   if(bytes[i]!==0xff){i++;continue}
   while(i<bytes.byteLength&&bytes[i]===0xff)i++
   if(i>=bytes.byteLength)break
   const marker=bytes[i++]
   if(marker===0xd8||marker===0x01)continue
   if(marker===0xd9||marker===0xda)break
   if(i+1>=bytes.byteLength)break
   const len=view.getUint16(i,false)
   if(len<2||i+len>bytes.byteLength)break
   const sof=(marker>=0xc0&&marker<=0xc3)||(marker>=0xc5&&marker<=0xc7)||(marker>=0xc9&&marker<=0xcb)||(marker>=0xcd&&marker<=0xcf)
   if(sof&&len>=7){
    const height=view.getUint16(i+3,false),width=view.getUint16(i+5,false)
    return width>0&&height>0?{width,height}:undefined
   }
   i+=len
  }
  return undefined
 }
 return undefined
}

function unquotePath(raw:string){
 const trimmed=raw.trim()
 if(trimmed.length>=2&&/^[`"']/.test(trimmed)&&trimmed.at(-1)===trimmed[0]){
  return trimmed.slice(1,-1).trim()
 }
 return trimmed
}

function readTargets(source:string){
 const parts:string[]=[]
 let start=0,quote=''
 for(let i=0;i<source.length;i++){
  const ch=source[i]
  if(quote){
   if(ch===quote)quote=''
  }else if(i===start&&/\s/.test(ch))start++
  else if(i===start&&/[`"']/.test(ch))quote=ch
  else if(ch===','&&/\.\w{1,8}[`"']?$/.test(source.slice(Math.max(start,i-10),i))){
   parts.push(source.slice(start,i))
   start=i+1
  }
 }
 parts.push(source.slice(start))
 return parts
}

export function normalizeCandidatePath(raw:string,cwd?:string){
 let candidate=unquotePath(raw)
 if(!candidate||/[\r\n]/.test(candidate))return undefined
 if(/^file:\/\//i.test(candidate)){
  try{
   const url=new URL(candidate)
   if(url.hostname)return undefined
   candidate=fileURLToPath(url)
  }catch{return undefined}
 }else if(/^\w+:\/\//.test(candidate))return undefined
 else if(/^~[\\/]/.test(candidate)){
  const rest=candidate.replace(/^~[\\/]+/,'')
  candidate=join(homedir(),process.platform==='win32'?rest:rest.replaceAll('\\','/'))
 }
 if(!imageMimeForPath(candidate)&&!isSvgPath(candidate)&&!STREAM_MEDIA.test(candidate))return undefined
 return isAbsolute(candidate)||/^[A-Za-z]:[\\/]/.test(candidate)?candidate:resolve(cwd??process.cwd(),candidate)
}

function spanText(span:unknown):string{
 if(typeof span==='string')return span
 if(Array.isArray(span))return span.map(spanText).join('')
 if(span&&typeof span==='object'){
  if('text'in span)return spanText((span as {text?:unknown}).text)
  if('t'in span)return spanText((span as {t?:unknown}).t)
 }
 return ''
}

function collectSpanHrefs(span:unknown,out:string[]){
 if(Array.isArray(span)){for(const item of span)collectSpanHrefs(item,out);return}
 if(span&&typeof span==='object'){
  const obj=span as {href?:unknown;text?:unknown;t?:unknown}
  if(typeof obj.href==='string')out.push(obj.href)
  if(obj.text!==undefined)collectSpanHrefs(obj.text,out)
  if(obj.t!==undefined)collectSpanHrefs(obj.t,out)
 }
}

type ReadProps={title?:string;target?:string;name?:string;role?:string;href?:string;children?:string[]}

export function extractReadMediaPaths(props:ReadProps,cwd?:string,nodes?:ReadonlyMap<string,ReadNode>,
 nativeNames?:()=>ReadonlySet<string>|undefined,retained?:(key:string)=>boolean){
 const title=props.title?.trim()??''
 const match=title.match(READ_PREFIX)
 if(!match&&!READ_VERB.test(title)&&!READ_VERB.test(props.name?.trim()??'')&&props.role!=='omp.tool.read')return []
 const paths=new Map<string,string>(),short=new Set<string>(),names=new Set<string>()
 const add=(raw?:string)=>{
  if(typeof raw!=='string')return
  const path=normalizeCandidatePath(raw,cwd)
  if(!path)return
  const key=pathKey(path)
  if(unquotePath(raw)!==basename(path)){
   short.delete(key)
   names.add(basename(key))
  }else if(!paths.has(key))short.add(key)
  paths.set(key,path)
 }
 const textOf=(node:ReadNode)=>node.text||spanText(node.spans)
 const addNode=(node:ReadNode)=>{
  add(node.href)
  if(node.spans!==undefined){
   const hrefs:string[]=[]
   collectSpanHrefs(node.spans,hrefs)
   for(const href of hrefs)add(href)
  }
  add(node.path)
  add(textOf(node))
 }
 add(props.href)
 const headingTarget=match?.[1]??title
 const prose=!/^[`"']/.test(headingTarget)&&(
  !/[/\\]/.test(headingTarget)&&/^(?:the|an?)\s+/i.test(headingTarget)||
  /^[^/\\]+\s+(?:in|from|to|at|for|of|using|with|inside|into|about)\s+/i.test(headingTarget)
 )
 for(const source of [props.target,prose?undefined:headingTarget]){
  if(source)for(const part of readTargets(source))add(part)
 }
 const heading=new Set(paths.keys()),native=new Set<string>()
 let unnamedImage=false
 const collectFileRow=(id:string,parts:string[])=>{
  const node=nodes?.get(id)
  if(!node||node.k==='tool'||node.k==='image'||node.k==='media')return
  if(node.role&&node.role!=='omp.tool.file'&&node.role.startsWith('omp.tool.'))return
  if(node.role==='omp.tool.file'||node.k==='text'){
   addNode(node)
   const text=textOf(node)
   if(text)parts.push(text)
  }
  for(const childId of node.children)collectFileRow(childId,parts)
 }
 const visit=(id:string)=>{
  const child=nodes?.get(id)
  if(!child||child.k==='tool'||child.k==='media')return
  if(child.k==='image'){
   const key=nativePath(child,cwd)
   if(key)native.add(key)
   else unnamedImage=true
   return
  }
  if(child.role==='omp.tool.file'){
   const parts:string[]=[]
   collectFileRow(id,parts)
   let combined=''
   for(const part of parts){
    combined+=part
    add(combined)
   }
   return
  }
  if(child.k==='text')addNode(child)
  child.children.forEach(visit)
 }
 props.children?.forEach(visit)
 return [...paths].filter(([key])=>{
  if(heading.has(key)&&!STREAM_MEDIA.test(key)&&!retained?.(key)){
   if(unnamedImage||matchesNativePath(native,key,cwd)||matchesNativePath(nativeNames?.(),key,cwd))return false
  }
  if(!short.has(key))return true
  return !names.has(basename(key))
 }).map(([,path])=>path)
}

export function extractReadImagePath(props:ReadProps,cwd?:string){
 return extractReadMediaPaths(props,cwd).find(path=>imageMimeForPath(path))
}

export function imageBlob(bytes:Uint8Array,mime:string,dims=parseImageDimensions(bytes,mime)):ImageBlob|undefined{
 if(!dims||bytes.byteLength>MAX_BLOB_BYTES||dims.width>MAX_RASTER_SIDE||dims.height>MAX_RASTER_SIDE)return
 return {...dims,id:createHash('sha256').update(bytes).digest('hex'),bytes,mime}
}

export function displayImageBlob(bytes:Uint8Array,mime:string,dims=parseImageDimensions(bytes,mime)):ImageBlob|undefined{
 if(!dims||bytes.byteLength>MAX_BLOB_BYTES)return
 const pixels=mime==='image/png'||mime==='image/jpeg'?MAX_DISPLAY_SOURCE_PIXELS:MAX_DISPLAY_WHOLE_PIXELS
 if(dims.width>MAX_DISPLAY_SIDE||dims.height>MAX_DISPLAY_SIDE||dims.width*dims.height>pixels)return
 return {...dims,id:createHash('sha256').update(bytes).digest('hex'),bytes,mime}
}

type ReadOptions={signal?:AbortSignal;cache?:boolean;exact?:boolean}

export function readBoundedFile(path:string,limit:number,options:{digestOnly:true}):Promise<string|undefined>
export function readBoundedFile(path:string,limit:number,options?:ReadOptions):Promise<Uint8Array|undefined>
export async function readBoundedFile(path:string,limit:number,{signal,cache,exact,digestOnly}:ReadOptions&{digestOnly?:boolean}={}):Promise<string|Uint8Array|undefined>{
 if(signal?.aborted)return
 const validSize=(size:number)=>exact?size===limit:size>0&&size<=limit
 let handle
 try{
  const before=cache?await lstat(path):await stat(path)
  if(!before.isFile()||!validSize(before.size))return
  handle=await open(path,cache?constants.O_RDONLY|(constants.O_NOFOLLOW??0):'r')
  const info=await handle.stat()
  if(!info.isFile()||!validSize(info.size))return
  if(cache&&info.size!==before.size)return
  const hash=digestOnly?createHash('sha256'):undefined
  const bytes=new Uint8Array(hash?64*1024:info.size)
  let offset=0
  while(offset<info.size){
   if(signal?.aborted)return
   const length=Math.min(bytes.byteLength,info.size-offset)
   const {bytesRead}=await handle.read(bytes,hash?0:offset,length,offset)
   if(bytesRead<=0)return
   hash?.update(bytes.subarray(0,bytesRead))
   offset+=bytesRead
  }
  if(signal?.aborted)return
  if((await handle.read(new Uint8Array(1),0,1,info.size)).bytesRead>0)return
  return hash?hash.digest('hex'):bytes
 }catch{return}
 finally{await handle?.close().catch(()=>{})}
}

async function matchesStaged(path:string,bytes:Uint8Array){
 const existing=await readBoundedFile(path,bytes.byteLength,{cache:true,exact:true})
 return !!existing&&Buffer.from(existing.buffer,existing.byteOffset,existing.byteLength).equals(bytes)
}

export async function stageImageBlob({id,bytes}:StagedBlob,blobDir=process.env.TERN_BLOB_DIR){
 if(!blobDir||!existsSync(blobDir))return false
 const dest=join(blobDir,id)
 if(await matchesStaged(dest,bytes))return true
 let existing
 try{existing=await lstat(dest)}catch{}
 if(existing&&(!existing.isFile()||existing.isSymbolicLink()))return false
 const tmp=join(blobDir,`${id}.tmp.${process.pid}.${++tmpCounter}`)
 try{
  await writeFile(tmp,bytes,{flag:'wx'})
  try{await rename(tmp,dest)}
  catch{
   if(await matchesStaged(dest,bytes))return true
   let current
   try{current=await lstat(dest)}catch{}
   if(current&&(!current.isFile()||current.isSymbolicLink()))return false
   if(current)await rm(dest,{force:true})
   await rename(tmp,dest)
  }
  return true
 }catch{
  return matchesStaged(dest,bytes)
 }finally{
  try{await unlink(tmp)}catch{}
 }
}

export async function transcodePreviewBlob(path:string):Promise<ImageBlob|undefined>{
 if(!mediaTool('ffmpeg'))return undefined
 const dir=await mkdtemp(join(tmpdir(),'tern-orch-preview-'))
 try{
  const scale=`scale='min(${MAX_PREVIEW_SIDE},iw)':'min(${MAX_PREVIEW_SIDE},ih)':force_original_aspect_ratio=decrease`
  for(const quality of ['3','6']){
   const out=join(dir,`preview-${quality}.jpg`)
   try{
    await runMediaTool('ffmpeg',['-i',path,'-frames:v','1','-vf',scale,'-q:v',quality,out])
   }catch{return undefined}
   const bytes=await readBoundedFile(out,MAX_BLOB_BYTES)
   if(!bytes)continue
   const blob=imageBlob(bytes,'image/jpeg')
   if(blob)return blob
  }
  return undefined
 }finally{await rm(dir,{recursive:true,force:true}).catch(()=>{})}
}

export async function loadReadImagePreview(
 path:string,
 blobDir=process.env.TERN_BLOB_DIR,
 transcode:typeof transcodePreviewBlob=transcodePreviewBlob,
):Promise<LoadedReadImage|undefined>{
 const mime=imageMimeForPath(path)
 const svg=!mime&&isSvgPath(path)
 if(!mime&&!svg&&!STREAM_MEDIA.test(path))return undefined
 let info
 try{info=await stat(path)}catch{return undefined}
 if(!info.isFile()||info.size<=0)return undefined
 const name=basename(path)
 if(svg){
  const bytes=await readBoundedFile(path,MAX_SVG_BYTES)
  if(!bytes)return undefined
  if(!/<svg\b/i.test(Buffer.from(bytes).toString('utf8')))return undefined
  const blob:StagedBlob={id:createHash('sha256').update(bytes).digest('hex'),mime:SVG_MIME,bytes}
  return {kind:'svg',...blob,name,path,cachedInBlobDir:await stageImageBlob(blob,blobDir)}
 }
 if(!mime)return {kind:'media',path,name}
 if(info.size>MAX_MEDIA_BYTES)return undefined
 if(info.size>MAX_BLOB_BYTES){
  const fh=await open(path,'r')
  try{
   const head=new Uint8Array(Math.min(info.size,65536))
   const {bytesRead}=await fh.read(head,0,head.byteLength,0)
   if(!parseImageDimensions(head.subarray(0,bytesRead),mime))return undefined
  }catch{return undefined}finally{await fh.close()}
  const preview=await transcode(path)
  if(!preview)return undefined
  return {kind:'blob',...preview,name,path,cachedInBlobDir:await stageImageBlob(preview,blobDir)}
 }
 const bytes=await readBoundedFile(path,MAX_BLOB_BYTES)
 if(!bytes)return undefined
 const dims=parseImageDimensions(bytes,mime)
 if(!dims)return undefined
 const blob=displayImageBlob(bytes,mime,dims)??await transcode(path)
 if(!blob)return undefined
 return {kind:'blob',...blob,name,path,cachedInBlobDir:await stageImageBlob(blob,blobDir)}
}

export function tspBlob(bytes:Uint8Array,mime:string,limit=65_536,chunkId?:string){
 const b64=Buffer.from(bytes).toString('base64')
 const header=`\x1b_tsp;b;mime=${mime};`
 if(b64.length+header.length+ST.length<=limit)return `${header}${b64}${ST}`
 const cid=chunkId??createHash('sha256').update(bytes).digest('hex').slice(0,12)
 let out='',offset=0,first=true
 while(offset<b64.length){
  const prefix=`\x1b_tsp;b;c=${cid};`
  const mimePart=first?`mime=${mime};`:''
  const maxBody=Math.max(16,limit-prefix.length-mimePart.length-'m=1;'.length-ST.length)
  const slice=b64.slice(offset,offset+maxBody)
  offset+=slice.length
  const more=offset<b64.length?'m=1;':''
  out+=`${prefix}${more}${mimePart}${slice}${ST}`
  first=false
 }
 return out
}

type ReadNode=ReadProps&{id:string;parentId:string;k:string;chatPart?:string;blob?:string;path?:string;alt?:string;text?:string;spans?:unknown;status?:string;children:string[]}
export type PreviewNode={id:string;k:string;p?:Record<string,any>;c?:PreviewNode[]}
type ReadEntry={loaded?:LoadedReadImage|ReadPicture}
type Gallery={parent:string;before:string|null;node:PreviewNode}
export const pathKey=(path:string)=>process.platform==='win32'?resolve(path).toLowerCase():resolve(path)

function matchesNativePath(paths:ReadonlySet<string>|undefined,key:string,cwd?:string){
 if(!paths?.size)return false
 if(paths.has(key))return true
 const root=pathKey(cwd??process.cwd()).replaceAll('\\','/').replace(/\/$/,'')
 const normalized=key.replaceAll('\\','/')
 if(!normalized.startsWith(root+'/'))return false
 const suffix=normalized.slice(root.length)
 for(const path of paths)if(path.replaceAll('\\','/').endsWith(suffix))return true
 return false
}

function nativePath(node:ReadNode,cwd?:string){
 for(const source of [node.path,node.href,node.alt,node.title]){
  const path=typeof source==='string'&&normalizeCandidatePath(source,cwd)
  if(path)return pathKey(path)
 }
}

export function previewItem(id:string,loaded:ReadPicture|ReadMedia,kinds?:Set<string>,options?:{caption?:boolean;actions?:{click?:string};hoverBlob?:string;previewOnly?:boolean}):PreviewNode|undefined{
 if(loaded.kind==='media'){
  if(kinds&&!kinds.has('media'))return
  return {id:id+'.media',k:'media',p:{role:'orch.read.media',path:loaded.path,max:{w:'36ch',h:'12lines'}}}
 }
 if(kinds&&!kinds.has('image'))return
 const {name,path}=loaded
 const preview=!!options?.previewOnly
 const alt=preview?`${name} (preview only)`:name
 const picture=loaded.kind==='blob'
  ?{blob:loaded.id,w:loaded.width,h:loaded.height,alt}
  :{blob:loaded.id,alt}
 const hoverPicture=options?.hoverBlob
  ? loaded.kind==='blob'
   ?{blob:options.hoverBlob,w:loaded.width,h:loaded.height,alt:preview?alt:name}
   :{blob:options.hoverBlob,alt:preview?alt:name}
  : picture
 const baseCaption=loaded.kind==='blob'?`${name} · ${loaded.width}×${loaded.height}`:name
 const caption=preview?`${baseCaption} · preview only`:baseCaption
 const hovercard={k:'col',p:{role:'omp.reads.peek'},c:[
  {k:'image',p:hoverPicture},
  {k:'text',p:{text:caption,truncate:'middle'}},
 ]}
 return {id:id+'.pic',k:'image',p:{role:'omp.reads.image',...picture,title:path,path,hovercard,...(options?.actions?{actions:options.actions}:{})},
  c:[{id:id+'.name',k:'text',p:{text:options?.caption||preview?caption:name,truncate:'middle'}}]}
}

export class ReadGallery{
 private entries=new Map<string,Map<string,ReadEntry>>()
 private pending=new Map<string,Promise<LoadedReadImage|undefined>>()
 private mounted=new Map<string,Gallery>()
 private readyQueue:Array<()=>void>=[]
 private flushing=false
 private generation=0
 private dirty=true
 private hidden=false
 hasPath(id:string,key:string){return this.entries.get(id)?.has(key)??false}
 invalidate(){this.dirty=true}
 private enqueueReady(fn:()=>void){
  const gen=this.generation
  this.readyQueue.push(()=>{if(gen===this.generation)fn()})
  if(this.flushing)return
  this.flushing=true
  queueMicrotask(()=>{
   this.flushing=false
   for(const run of this.readyQueue.splice(0))run()
  })
 }
 observe(id:string,paths:string[],load:typeof loadReadImagePreview,ready:(image?:LoadedReadImage)=>void){
  const previous=this.entries.get(id)
  if(!previous&&!paths.length)return
  this.invalidate()
  if(!paths.length){this.entries.delete(id);return}
  const next=new Map<string,ReadEntry>()
  for(const path of paths){
   const key=pathKey(path),existing=previous?.get(key)
   if(existing){next.set(key,existing);continue}
   const pending=this.pending.get(key)??load(path).catch(()=>undefined)
   this.pending.set(key,pending)
   const entry:ReadEntry={}
   next.set(key,entry)
   void pending.then(loaded=>{
    if(this.pending.get(key)===pending)this.pending.delete(key)
    const group=this.entries.get(id)
    if(group?.get(key)!==entry)return
    if(!loaded){
     group.delete(key)
     if(!group.size)this.entries.delete(id)
    }
    this.invalidate()
    entry.loaded=loaded
    this.enqueueReady(()=>ready(loaded))
   })
  }
  this.entries.set(id,next)
 }
 blob(id:string):StagedBlob|undefined{
  for(const group of this.entries.values())for(const {loaded} of group.values()){
   if(loaded&&'bytes'in loaded&&loaded.id===id)return loaded
  }
 }
 releaseBlob(id:string){
  for(const group of this.entries.values())for(const entry of group.values()){
   const {loaded}=entry
   if(!loaded||!('bytes'in loaded)||loaded.id!==id)continue
   const {bytes,...picture}=loaded
   entry.loaded=picture
  }
 }
 forget(removed:Set<string>){
  this.invalidate()
  for(const id of removed)this.entries.delete(id)
  for(const [key,gallery] of this.mounted)if(removed.has(gallery.parent))this.mounted.delete(key)
 }
 reset(){
  this.generation++
  this.readyQueue.length=0
  this.entries.clear()
  this.pending.clear()
  const ops=[...this.mounted.keys()].map(id=>['del',id])
  this.mounted.clear()
  return ops
 }
 private groups(roots:Set<string>,nodes:ReadonlyMap<string,ReadNode>,cwd?:string,changed?:Set<string>){
  const groups=new Map<string,{tools:ReadNode[];native:Set<string>;aliases:Set<string>}>()
  let turn=''
  const visit=(id:string,group:string,owner?:string)=>{
   const node=nodes.get(id)
   if(!node)return
   if(node.role==='omp.turn'||node.chatPart==='turn')group=id
   let bucket=groups.get(group)
   if(!bucket)groups.set(group,bucket={tools:[],native:new Set(),aliases:new Set()})
   if(node.k==='image'||node.k==='media'){
    if(node.blob)bucket.native.add(node.blob)
    const key=nativePath(node,cwd)
    if(key){
     bucket.native.add(key)
     if(node.k==='image'&&key!==pathKey(resolve(cwd??process.cwd(),basename(key))))bucket.aliases.add(key)
    }
    if(owner&&!key)bucket.native.add(owner)
   }
   const entries=this.entries.get(id)
   if(changed?changed.has(id):entries&&!['error','failed','cancelled'].includes(node.status??''))bucket.tools.push(node)
   const source=entries?.size===1?entries.keys().next().value:node.k==='tool'?undefined:owner
   for(const child of node.children)visit(child,group,source)
  }
  for(const id of roots){
   const node=nodes.get(id)
   if(node?.role==='omp.user'||node?.chatPart==='prompt')turn=id
   visit(id,turn||((node?.k==='col'&&!node.role)?id:''))
  }
  return groups
 }
 nativeNames(roots:Set<string>,nodes:ReadonlyMap<string,ReadNode>,cwd:string|undefined,changed:Set<string>){
  const names=new Map<string,Set<string>>()
  for(const {aliases,tools} of this.groups(roots,nodes,cwd,changed).values()){
   if(aliases.size)for(const tool of tools)names.set(tool.id,aliases)
  }
  return names
 }
 sync(roots:Set<string>,nodes:ReadonlyMap<string,ReadNode>,cwd:string|undefined,hidden:boolean,
  kinds:Set<string>|undefined,update:(ops:any[],before:PreviewNode,after:PreviewNode)=>void){
  if(!this.dirty&&hidden===this.hidden||!this.entries.size&&!this.mounted.size)return []
  this.hidden=hidden
  this.dirty=false
  const groups=this.groups(roots,nodes,cwd)
  const next=new Map<string,Gallery>()
  for(const [scope,{tools,native,aliases}] of groups){
   const images:PreviewNode[]=[],files:PreviewNode[]=[],seen=new Set<string>()
   for(const tool of tools){
    let index=0
    for(const [key,{loaded:image}] of this.entries.get(tool.id)!){
     const id=index?'orch.read.item.'+index+'.'+tool.id:'orch.read.img.'+tool.id
     index++
     const isImage=image?.kind==='blob'||image?.kind==='svg'
     if(!image||native.has(key)||seen.has(key)||isImage&&(native.has(image.id)||matchesNativePath(aliases,key,cwd)))continue
     const item=previewItem(id,image,kinds)
     if(!item)continue
     seen.add(key)
     if(isImage)images.push(item)
     else files.push(item)
    }
   }
   if(!images.length&&!files.length)continue
   const anchor=tools[0],parent=anchor.parentId
   const siblings=parent==='main'?[...roots]:nodes.get(parent)?.children??[]
   const before=siblings[siblings.indexOf(anchor.id)+1]??null
   const id='orch.read.img.'+anchor.id
   const root=nodes.get(scope)
   const standalone=tools.length===1&&this.entries.get(anchor.id)?.size===1&&!root?.role&&!root?.chatPart
   let node:PreviewNode
   if(standalone){
    node=images.length
     ?{id,k:'row',p:{role:'omp.reads.images',wrap:true,hidden},c:images}
     :{id,k:'row',p:{role:'omp.reads.files',gap:'sm',wrap:true,hidden},c:files}
   }else{
    const rows:PreviewNode[]=[]
    if(images.length)rows.push({id,k:'row',p:{role:'omp.reads.images',wrap:true},c:images})
    if(files.length)rows.push({id:id+'.files',k:'row',p:{role:'omp.reads.files',gap:'sm',wrap:true},c:files})
    node={id:id+'.gallery',k:'col',p:{role:'omp.reads',chatPart:'reply',gap:'sm',hidden},c:rows}
   }
   next.set(node.id,{node,parent,before})
  }
  const ops:any[]=[]
  for(const key of this.mounted.keys())if(!next.has(key))ops.push(['del',key])
  for(const [id,{node,parent,before}] of next){
   const previous=this.mounted.get(id)
   if(!previous)ops.push(['add',id,parent,before,node])
   else{
    if(previous.parent!==parent||previous.before!==before)ops.push(['move',id,parent,before])
    update(ops,previous.node,node)
   }
  }
  this.mounted=next
  return ops
 }
}
