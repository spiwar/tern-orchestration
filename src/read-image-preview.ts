import {createHash} from 'node:crypto'
import {existsSync} from 'node:fs'
import {open,readFile,rename,stat,unlink,writeFile} from 'node:fs/promises'
import {basename,extname,isAbsolute,join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const ST='\x1b\\'
export const MAX_BLOB_BYTES=16*1024*1024
const MAX_MEDIA_BYTES=64*1024*1024
const MAX_RASTER_SIDE=4096
const IMAGE_MIMES:Record<string,string>={
 '.png':'image/png',
 '.jpg':'image/jpeg',
 '.jpeg':'image/jpeg',
 '.gif':'image/gif',
 '.webp':'image/webp',
}
const STREAM_MEDIA=/\.(?:mp4|webm|mov|mkv|avi|m4v|mp3|wav|ogg|m4a|flac|aac)$/i
const READ_VERB=/^(?:read|view|open|inspect)(?:[\s_-]+(?:file|image|media|video|audio))?$/i
const READ_PREFIX=/^(?:read|view|open|inspect)(?:\s+(?:file|image|media|video|audio))?\s+(.+)$/i

let tmpCounter=0

export type ImageDimensions={width:number;height:number}
export type ImageBlob=ImageDimensions&{id:string;mime:string;bytes:Uint8Array}
export type LoadedReadImage=
 |(ImageBlob&{kind:'blob';name:string;path:string;cachedInBlobDir:boolean})
 |{kind:'media';path:string;name:string}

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
 if(trimmed.length>=2&&((trimmed.startsWith('"')&&trimmed.endsWith('"'))||(trimmed.startsWith("'")&&trimmed.endsWith("'")))){
  return trimmed.slice(1,-1).trim()
 }
 return trimmed
}

function normalizeCandidatePath(raw:string,cwd?:string){
 let candidate=unquotePath(raw)
 if(!candidate||/[\r\n]/.test(candidate))return undefined
 if(/^file:\/\//i.test(candidate)){
  try{
   const url=new URL(candidate)
   if(url.hostname)return undefined
   candidate=fileURLToPath(url)
  }catch{return undefined}
 }else if(/^\w+:\/\//.test(candidate))return undefined
 if(!imageMimeForPath(candidate)&&!STREAM_MEDIA.test(candidate))return undefined
 return isAbsolute(candidate)||/^[A-Za-z]:[\\/]/.test(candidate)?candidate:resolve(cwd??process.cwd(),candidate)
}

type ReadProps={title?:string;target?:string;name?:string;href?:string;children?:string[]}

export function extractReadMediaPaths(props:ReadProps,cwd?:string,nodes?:Map<string,ReadNode>){
 const title=props.title?.trim()??''
 const match=title.match(READ_PREFIX)
 if(!match&&!READ_VERB.test(title)&&!READ_VERB.test(props.name?.trim()??''))return []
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
 add(props.href)
 for(const source of [props.target,match?.[1]??title]){
  for(const part of source?.split(/(?<=\.\w{1,8}["']?)\s*,\s*/)??[])add(part)
 }
 const visit=(id:string)=>{
  const child=nodes?.get(id)
  if(!child||child.k==='tool'||child.k==='image'||child.k==='media')return
  if(child.role==='omp.tool.file'||child.k==='text'){
   add(child.href)
   add(child.path)
   add(child.text)
  }
  child.children.forEach(visit)
 }
 props.children?.forEach(visit)
 return [...paths].filter(([key])=>!short.has(key)||!names.has(basename(key))).map(([,path])=>path)
}

export function extractReadImagePath(props:ReadProps,cwd?:string){
 return extractReadMediaPaths(props,cwd).find(path=>imageMimeForPath(path))
}

export function imageBlob(bytes:Uint8Array,mime:string,dims=parseImageDimensions(bytes,mime)):ImageBlob|undefined{
 if(!dims||bytes.byteLength>MAX_BLOB_BYTES||dims.width>MAX_RASTER_SIDE||dims.height>MAX_RASTER_SIDE)return
 return {...dims,id:createHash('sha256').update(bytes).digest('hex'),bytes,mime}
}

export async function stageImageBlob({id,bytes}:ImageBlob,blobDir=process.env.TERN_BLOB_DIR){
 if(!blobDir||!existsSync(blobDir))return false
 const dest=join(blobDir,id)
 if(existsSync(dest))return true
 const tmp=join(blobDir,`${id}.tmp.${process.pid}.${++tmpCounter}`)
 try{
  await writeFile(tmp,bytes)
  await rename(tmp,dest)
  return true
 }catch{
  try{await unlink(tmp)}catch{}
  return existsSync(dest)
 }
}

export async function loadReadImagePreview(path:string,blobDir=process.env.TERN_BLOB_DIR):Promise<LoadedReadImage|undefined>{
 const mime=imageMimeForPath(path)
 if(!mime&&!STREAM_MEDIA.test(path))return undefined
 let info
 try{info=await stat(path)}catch{return undefined}
 if(!info.isFile()||info.size<=0)return undefined
 const name=basename(path)
 if(!mime)return {kind:'media',path,name}
 if(info.size>MAX_MEDIA_BYTES)return undefined
 if(info.size>MAX_BLOB_BYTES){
  const fh=await open(path,'r')
  try{
   const head=new Uint8Array(Math.min(info.size,65536))
   const {bytesRead}=await fh.read(head,0,head.byteLength,0)
   if(!parseImageDimensions(head.subarray(0,bytesRead),mime))return undefined
   return {kind:'media',path,name}
  }catch{return undefined}finally{await fh.close()}
 }
 let bytes:Uint8Array
 try{bytes=await readFile(path)}catch{return undefined}
 const dims=parseImageDimensions(bytes,mime)
 if(!dims)return undefined
 const blob=imageBlob(bytes,mime,dims)
 if(!blob)return {kind:'media',path,name}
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

type ReadNode=ReadProps&{id:string;parentId:string;k:string;role?:string;chatPart?:string;blob?:string;path?:string;text?:string;status?:string;children:string[]}
type PreviewNode={id:string;k:string;p?:Record<string,any>;c?:PreviewNode[]}
type ReadEntry={loaded?:LoadedReadImage}
type Gallery={parent:string;before:string|null;node:PreviewNode}
const pathKey=(path:string)=>process.platform==='win32'?resolve(path).toLowerCase():resolve(path)

function previewItem(id:string,loaded:LoadedReadImage,kinds?:Set<string>):PreviewNode|undefined{
 if(loaded.kind==='media'){
  if(kinds&&!kinds.has('media'))return
  return {id:id+'.media',k:'media',p:{role:'orch.read.media',path:loaded.path,max:{w:'36ch',h:'12lines'}}}
 }
 if(kinds&&!kinds.has('image'))return
 const {name,path,width,height}=loaded
 const picture={blob:loaded.id,w:width,h:height,alt:name}
 const hovercard={k:'col',p:{role:'omp.reads.peek'},c:[
  {k:'image',p:picture},
  {k:'text',p:{text:`${name} · ${width}×${height}`,truncate:'middle'}},
 ]}
 return {id:id+'.pic',k:'image',p:{role:'omp.reads.image',...picture,title:path,path,hovercard},
  c:[{id:id+'.name',k:'text',p:{text:name,truncate:'middle'}}]}
}

export class ReadGallery{
 private entries=new Map<string,Map<string,ReadEntry>>()
 private pending=new Map<string,Promise<LoadedReadImage|undefined>>()
 private mounted=new Map<string,Gallery>()
 private dirty=true
 private hidden=false
 invalidate(){this.dirty=true}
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
    ready(loaded)
   })
  }
  this.entries.set(id,next)
 }
 blob(id:string){
  for(const group of this.entries.values())for(const {loaded} of group.values())if(loaded?.kind==='blob'&&loaded.id===id)return loaded
 }
 forget(removed:Set<string>){
  this.invalidate()
  for(const id of removed)this.entries.delete(id)
  for(const [key,gallery] of this.mounted)if(removed.has(gallery.parent))this.mounted.delete(key)
 }
 reset(){
  this.entries.clear()
  this.pending.clear()
  const ops=[...this.mounted.keys()].map(id=>['del',id])
  this.mounted.clear()
  return ops
 }
 sync(roots:Set<string>,nodes:Map<string,ReadNode>,cwd:string|undefined,hidden:boolean,
  kinds:Set<string>|undefined,update:(ops:any[],before:PreviewNode,after:PreviewNode)=>void){
  if(!this.dirty&&hidden===this.hidden||!this.entries.size&&!this.mounted.size)return []
  this.hidden=hidden
  this.dirty=false
  const groups=new Map<string,{tools:ReadNode[];native:Set<string>}>()
  let turn=''
  const visit=(id:string,group:string,owner?:string)=>{
   const node=nodes.get(id)
   if(!node)return
   if(node.role==='omp.turn'||node.chatPart==='turn')group=id
   let bucket=groups.get(group)
   if(!bucket)groups.set(group,bucket={tools:[],native:new Set()})
   if(node.k==='image'||node.k==='media'){
    if(node.blob)bucket.native.add(node.blob)
    let key=owner
    for(const source of [node.path,node.href,node.title]){
     const path=typeof source==='string'&&normalizeCandidatePath(source,cwd)
     if(path){key=pathKey(path);break}
    }
    if(key)bucket.native.add(key)
   }
   const entries=this.entries.get(id)
   if(entries&&!['error','failed','cancelled'].includes(node.status??''))bucket.tools.push(node)
   const source=entries?.size===1?entries.keys().next().value:node.k==='tool'?undefined:owner
   for(const child of node.children)visit(child,group,source)
  }
  for(const id of roots){
   const node=nodes.get(id)
   if(node?.role==='omp.user'||node?.chatPart==='prompt')turn=id
   visit(id,turn||((node?.k==='col'&&!node.role)?id:''))
  }
  const next=new Map<string,Gallery>()
  for(const [scope,{tools,native}] of groups){
   const items:PreviewNode[]=[],files:PreviewNode[]=[],seen=new Set<string>()
   for(const tool of tools){
    let index=0
    for(const [key,{loaded:image}] of this.entries.get(tool.id)!){
     const id=index?'orch.read.item.'+index+'.'+tool.id:'orch.read.img.'+tool.id
     index++
     if(!image||native.has(key)||seen.has(key)||image.kind==='blob'&&native.has(image.id))continue
     const item=previewItem(id,image,kinds)
     if(!item)continue
     seen.add(key)
     items.push(item)
     files.push({id:id+'.file',k:'text',p:{text:image.name,title:image.path,path:image.path,truncate:'middle'}})
    }
   }
   if(!items.length)continue
   const anchor=tools[0],parent=anchor.parentId
   const siblings=parent==='main'?[...roots]:nodes.get(parent)?.children??[]
   const before=siblings[siblings.indexOf(anchor.id)+1]??null
   const id='orch.read.img.'+anchor.id
   const images={id,k:'row',p:{role:'omp.reads.images',wrap:true,hidden},c:items}
   const root=nodes.get(scope)
   const standalone=tools.length===1&&this.entries.get(anchor.id)?.size===1&&!root?.role&&!root?.chatPart
   const node=standalone?images:{id:id+'.gallery',k:'col',p:{role:'omp.reads',chatPart:'reply',hidden},c:[
    images,{id:id+'.files',k:'row',p:{role:'omp.reads.files',wrap:true},c:files},
   ]}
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
