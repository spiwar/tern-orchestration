import {createHash} from 'node:crypto'
import {existsSync} from 'node:fs'
import {open,readFile,rename,stat,unlink,writeFile} from 'node:fs/promises'
import {basename,extname,isAbsolute,join,resolve} from 'node:path'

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
const READ_IMAGE_VERB=/^(?:read|view|open|inspect)(?:[\s_-]+(?:file|image|media))?$/i
const READ_IMAGE_PREFIX=/^(?:read|view|open|inspect)(?:\s+(?:file|image|media))?\s+(.+)$/i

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
 if(!candidate)return undefined
 if(/^file:\/\//i.test(candidate)){
  try{
   const url=new URL(candidate)
   let pathname=decodeURIComponent(url.pathname)
   if(process.platform==='win32'&&/^\/[A-Za-z]:(?:\/|$)/.test(pathname))pathname=pathname.slice(1)
   candidate=pathname
  }catch{return undefined}
 }
 if(!imageMimeForPath(candidate))return undefined
 return isAbsolute(candidate)||/^[A-Za-z]:[\\/]/.test(candidate)?candidate:resolve(cwd??process.cwd(),candidate)
}

export function extractReadImagePath(props:{title?:string;target?:string;name?:string},cwd?:string){
 const title=props.title?.trim()??''
 const name=props.name?.trim()??''
 const target=props.target?.trim()??''
 if(target&&(READ_IMAGE_VERB.test(title)||READ_IMAGE_VERB.test(name))){
  return normalizeCandidatePath(target,cwd)
 }
 if(title){
  const match=title.match(READ_IMAGE_PREFIX)
  if(match?.[1])return normalizeCandidatePath(match[1],cwd)
 }
 return undefined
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
 if(!mime)return undefined
 let info
 try{info=await stat(path)}catch{return undefined}
 if(!info.isFile()||info.size<=0||info.size>MAX_MEDIA_BYTES)return undefined
 const name=basename(path)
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
