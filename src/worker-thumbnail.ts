import {createHash} from 'node:crypto'
import {basename,extname,isAbsolute,join,resolve} from 'node:path'
import {displayImageBlob,extractReadMediaPaths,imageMimeForPath,MAX_MEDIA_BYTES,MAX_SVG_BYTES,normalizeCandidatePath,parseImageDimensions,readBoundedFile,type ImageDimensions,type StagedBlob} from './read-image-preview'
import type {ToolEvent,WorkerThumbnail} from './types'
import {losslessPreview} from './worker-lossless'

const SVG_MIME='image/svg+xml'
const MAX_THUMBNAIL_SIDE=640
const MAX_THUMBNAIL_BYTES=256*1024
const MAX_RASTER_PIXELS=8192*8192
const HASH=/^[a-f0-9]{64}$/i
const WINDOWS_DEVICE=/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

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

export function workerImagePath(tool:ToolEvent,cwd?:string){
 if(!tool||!isReadTool(tool))return undefined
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

function localPath(path:unknown){
 if(typeof path!=='string'||!path||/[\0\r\n]/.test(path))return
 if(/^[\\/]{2}/.test(path))return
 if(/^[A-Za-z][A-Za-z0-9+.-]*:/.test(path)&&!/^[A-Za-z]:[\\/]/.test(path))return
 if(!isAbsolute(path))return
 const resolved=resolve(path)
 if(/^[\\/]{2}/.test(resolved))return
 if(process.platform==='win32'){
  if(/^[\\/]{2}[?.]/.test(resolved))return
  if(resolved.slice(2).includes(':'))return
  if(WINDOWS_DEVICE.test(basename(resolved)))return
 }
 return resolved
}

const hashBytes=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex')

function svgDimensions(text:string){
 const tag=/<svg\b([^>]*)>/i.exec(text)?.[1]??''
 const attr=(name:string)=>{
  const match=new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>]+))`,'i').exec(tag)
  return match?.[1]??match?.[2]??match?.[3]
 }
 const length=(value:string|undefined)=>{
  const match=/^\s*([0-9]*\.?[0-9]+)(?:px)?\s*$/i.exec(value??'')
  if(!match)return
  const valueNumber=Number(match[1])
  return Number.isFinite(valueNumber)&&valueNumber>0?Math.max(1,Math.round(valueNumber)):undefined
 }
 const width=length(attr('width')),height=length(attr('height'))
 if(width&&height)return {width,height}
 const viewBox=attr('viewBox')?.trim().split(/[\s,]+/).map(Number)
 if(viewBox?.length===4&&viewBox.every(Number.isFinite)&&viewBox[2]>0&&viewBox[3]>0)return {width:Math.round(viewBox[2]),height:Math.round(viewBox[3])}
 return {width:300,height:150}
}

function originalDimensions(bytes:Uint8Array,mime:string,thumbnail:WorkerThumbnail){
 const dimensions=parseImageDimensions(bytes,mime)
 if(!dimensions)return
 if(dimensions.width!==thumbnail.width||dimensions.height!==thumbnail.height)return
 return dimensions
}

async function eligibleOriginal(bytes:Uint8Array,mime:string,dimensions:ImageDimensions,signal?:AbortSignal):Promise<StagedBlob|undefined>{
 if(signal?.aborted)return
 const blob=displayImageBlob(bytes,mime,dimensions)
 if(blob)return {id:blob.id,bytes:blob.bytes,mime:blob.mime}
 if(mime!=='image/png')return
 let preview:StagedBlob|undefined
 try{preview=await losslessPreview(bytes,mime,dimensions.width,dimensions.height)}catch{return}
 if(signal?.aborted||!preview)return
 if(typeof preview.id!=='string'||!preview.id||typeof preview.mime!=='string'||!preview.mime)return
 if(!(preview.bytes instanceof Uint8Array)||preview.bytes.byteLength<=0)return
 return {id:preview.id,bytes:preview.bytes,mime:preview.mime}
}

async function captureSvg(path:string):Promise<{thumbnail:WorkerThumbnail;bytes:Uint8Array}|undefined>{
 const bytes=await readBoundedFile(path,MAX_SVG_BYTES)
 if(!bytes)return
 const text=Buffer.from(bytes).toString('utf8')
 if(!/<svg\b/i.test(text))return
 const dimensions=svgDimensions(text)
 const sourceHash=hashBytes(bytes)
 return {
  thumbnail:{id:sourceHash,mime:SVG_MIME,width:dimensions.width,height:dimensions.height,sourceHash,path},
  bytes,
 }
}

async function encodeThumbnail(original:Uint8Array){
 const attempts:ReadonlyArray<readonly [number,number]>=[[MAX_THUMBNAIL_SIDE,80],[MAX_THUMBNAIL_SIDE,60],[MAX_THUMBNAIL_SIDE,40],[MAX_THUMBNAIL_SIDE,20],[320,40],[160,20]]
 for(const [side,quality] of attempts){
  let bytes:Uint8Array
  try{
   bytes=await new Bun.Image(original,{maxPixels:MAX_RASTER_PIXELS}).resize(side,side,{fit:'inside',withoutEnlargement:true}).webp({quality}).bytes()
  }catch{return undefined}
  if(bytes.byteLength>0&&bytes.byteLength<=MAX_THUMBNAIL_BYTES)return bytes
 }
 return undefined
}

export async function captureWorkerThumbnail(path:string):Promise<{thumbnail:WorkerThumbnail;bytes:Uint8Array}|undefined>{
 const target=localPath(path)
 if(!target)return
 const mime=imageMimeForPath(target)
 const svg=!mime&&extname(target).toLowerCase()==='.svg'
 if(!mime&&!svg)return
 if(svg)return captureSvg(target)
 const original=await readBoundedFile(target,MAX_MEDIA_BYTES)
 if(!original)return
 const dimensions=parseImageDimensions(original,mime)
 if(!dimensions)return
 const bytes=await encodeThumbnail(original)
 if(!bytes)return
 return {
  thumbnail:{id:hashBytes(bytes),mime:'image/webp',width:dimensions.width,height:dimensions.height,sourceHash:hashBytes(original),path:target},
  bytes,
 }
}

export async function loadWorkerOriginal(thumbnail:WorkerThumbnail,signal?:AbortSignal):Promise<StagedBlob|undefined>{
 if(signal?.aborted)return
 if(!thumbnail||typeof thumbnail!=='object')return
 if(typeof thumbnail.sourceHash!=='string'||!HASH.test(thumbnail.sourceHash))return
 const expected=thumbnail.sourceHash.toLowerCase()
 const target=localPath(thumbnail.path)
 if(!target)return
 const mime=imageMimeForPath(target)
 if(!mime)return
 if(thumbnail.mime===SVG_MIME||(typeof thumbnail.id==='string'&&thumbnail.id.toLowerCase()===expected))return
 if(!Number.isFinite(thumbnail.width)||!Number.isFinite(thumbnail.height)||thumbnail.width<=0||thumbnail.height<=0)return
 const blobDir=typeof process.env.TERN_BLOB_DIR==='string'?localPath(process.env.TERN_BLOB_DIR):undefined
 let bytes=blobDir?await readBoundedFile(join(blobDir,expected),MAX_MEDIA_BYTES,{cache:true,signal}):undefined
 if(!bytes||hashBytes(bytes)!==expected){
  bytes=await readBoundedFile(target,MAX_MEDIA_BYTES,{signal})
  if(!bytes||signal?.aborted||hashBytes(bytes)!==expected)return
 }
 const dimensions=originalDimensions(bytes,mime,thumbnail)
 if(!dimensions)return
 return eligibleOriginal(bytes,mime,dimensions,signal)
}

export async function originalImageAvailable(thumbnail:WorkerThumbnail):Promise<boolean>{
 if(!thumbnail||typeof thumbnail!=='object')return false
 const target=localPath(thumbnail.path)
 if(!target||typeof thumbnail.sourceHash!=='string'||!HASH.test(thumbnail.sourceHash))return false
 const expected=thumbnail.sourceHash.toLowerCase()
 const limit=thumbnail.mime===SVG_MIME?MAX_SVG_BYTES:MAX_MEDIA_BYTES
 return (await readBoundedFile(target,limit,{digestOnly:true}))===expected
}
