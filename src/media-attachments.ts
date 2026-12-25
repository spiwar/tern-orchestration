import {existsSync} from 'node:fs'
import {mkdtemp,readFile,rm,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {basename,delimiter,extname,join} from 'node:path'
import type {AcpMessage,AcpMiddleware} from './acp-gateway'
import {announceImageRelay,isRelayImage,restoreImage} from './image-relay'
import {pngChunk} from './png'

export type MediaKind='image'|'video'|'audio'
export interface MediaManifest{
 v:1
 kind:MediaKind
 path:string
 name:string
 size?:number
 mime?:string
 durationSec?:number
 width?:number
 height?:number
 fps?:number
 videoCodec?:string
 audioCodec?:string
 formatName?:string
 sampleRate?:number
 channels?:number
}
export interface MediaProbe{
 durationSec?:number
 width?:number
 height?:number
 fps?:number
 videoCodec?:string
 audioCodec?:string
 formatName?:string
 sampleRate?:number
 channels?:number
}

export const MEDIA_KEY='tern-orch-media'
export const MAX_AUDIO_SECONDS=20*60
export const MAX_AUDIO_INLINE=50*1024*1024
const MARKER=Buffer.from(MEDIA_KEY+'\0','latin1')
const WEBP_CHUNK='TOMD'
const PNG_SIGNATURE=Buffer.from('89504e470d0a1a0a','hex')
const IMAGE_EXT:Record<string,string>={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif','.webp':'image/webp'}
const VIDEO_EXT:Record<string,string>={'.mp4':'video/mp4','.mov':'video/quicktime','.mkv':'video/x-matroska','.webm':'video/webm','.m4v':'video/x-m4v','.avi':'video/x-msvideo','.wmv':'video/x-ms-wmv'}
const AUDIO_EXT:Record<string,string>={'.mp3':'audio/mpeg','.wav':'audio/wav','.m4a':'audio/mp4','.ogg':'audio/ogg','.opus':'audio/ogg','.flac':'audio/flac','.aac':'audio/aac','.aiff':'audio/aiff','.aif':'audio/aiff','.wma':'audio/x-ms-wma'}
const INLINE_AUDIO=new Set(['audio/wav','audio/mpeg','audio/mp4','audio/webm','audio/ogg','audio/pcm'])

export function mediaKind(path:string):MediaKind|undefined{
 const ext=extname(path).toLowerCase()
 return ext in IMAGE_EXT?'image':ext in VIDEO_EXT?'video':ext in AUDIO_EXT?'audio':undefined
}
export function audioMime(path:string){
 const ext=extname(path).toLowerCase()
 return ext==='.webm'?'audio/webm':AUDIO_EXT[ext]
}

const payload=(manifest:MediaManifest)=>Buffer.concat([MARKER,Buffer.from(Buffer.from(JSON.stringify(manifest),'utf8').toString('base64'),'latin1')])
function parsePayload(data:Buffer):MediaManifest|undefined{
 if(!data.subarray(0,MARKER.length).equals(MARKER))return
 try{
  const value=JSON.parse(Buffer.from(data.subarray(MARKER.length).toString('latin1'),'base64').toString('utf8'))
  return value&&value.v===1&&typeof value.path==='string'&&typeof value.name==='string'&&['image','video','audio'].includes(value.kind)?value:undefined
 }catch{}
}
function gifInsertAt(bytes:Buffer){
 if(bytes.length<13||!/^GIF8[79]a$/.test(bytes.toString('latin1',0,6)))return
 const packed=bytes[10]
 const at=13+(packed&0x80?3*(1<<((packed&7)+1)):0)
 return at<=bytes.length?at:undefined
}
function webpAlpha(bytes:Buffer){
 return bytes.toString('latin1',12,16)==='VP8L'&&bytes.length>=25&&!!(bytes.readUInt32LE(21)>>>28&1)
}
function webpCanvas(bytes:Buffer){
 const kind=bytes.toString('latin1',12,16)
 if(kind==='VP8L'&&bytes.length>=25&&bytes[20]===0x2f){
  const bits=bytes.readUInt32LE(21)
  return {width:(bits&0x3fff)+1,height:((bits>>>14)&0x3fff)+1}
 }
 if(kind==='VP8 '&&bytes.length>=30)return {width:bytes.readUInt16LE(26)&0x3fff,height:bytes.readUInt16LE(28)&0x3fff}
}
function riff(chunks:Buffer[]){
 const body=Buffer.concat([Buffer.from('WEBP','latin1'),...chunks])
 const head=Buffer.alloc(8)
 head.write('RIFF',0,'latin1');head.writeUInt32LE(body.length,4)
 return Buffer.concat([head,body])
}
function webpChunk(type:string,data:Buffer){
 const head=Buffer.alloc(8)
 head.write(type,0,'latin1');head.writeUInt32LE(data.length,4)
 return Buffer.concat([head,data,data.length&1?Buffer.alloc(1):Buffer.alloc(0)])
}

/** Embeds a manifest at a fixed, format-native metadata position: PNG `tEXt`, JPEG `COM`, GIF comment extension or a WebP chunk. */
export function embedManifest(input:Uint8Array,mime:string,manifest:MediaManifest):Buffer|undefined{
 const bytes=Buffer.from(input.buffer,input.byteOffset,input.byteLength),data=payload(manifest)
 if(mime==='image/png'){
  if(bytes.length<33||!bytes.subarray(0,8).equals(PNG_SIGNATURE)||bytes.toString('latin1',12,16)!=='IHDR')return
  return Buffer.concat([bytes.subarray(0,33),pngChunk('tEXt',data),bytes.subarray(33)])
 }
 if(mime==='image/jpeg'){
  if(bytes.length<4||bytes[0]!==0xff||bytes[1]!==0xd8||data.length>65533)return
  const head=Buffer.from([0xff,0xfe,0,0]);head.writeUInt16BE(data.length+2,2)
  return Buffer.concat([bytes.subarray(0,2),head,data,bytes.subarray(2)])
 }
 if(mime==='image/gif'){
  const at=gifInsertAt(bytes)
  if(at===undefined)return
  const blocks:Buffer[]=[Buffer.from([0x21,0xfe])]
  for(let i=0;i<data.length;i+=255){const part=data.subarray(i,i+255);blocks.push(Buffer.from([part.length]),part)}
  blocks.push(Buffer.from([0]))
  return Buffer.concat([bytes.subarray(0,at),...blocks,bytes.subarray(at)])
 }
 if(mime==='image/webp'){
  if(bytes.length<20||bytes.toString('latin1',0,4)!=='RIFF'||bytes.toString('latin1',8,12)!=='WEBP')return
  const end=Math.min(bytes.length,8+bytes.readUInt32LE(4))
  if(bytes.toString('latin1',12,16)==='VP8X'){
   if(end<30)return
   return riff([bytes.subarray(12,30),webpChunk(WEBP_CHUNK,Buffer.concat([Buffer.from([0]),data])),bytes.subarray(30,end)])
  }
  const canvas=webpCanvas(bytes)
  if(!canvas||!canvas.width||!canvas.height)return
  const vp8x=Buffer.alloc(10)
  vp8x[0]=webpAlpha(bytes)?0x10:0
  vp8x.writeUIntLE(canvas.width-1,4,3);vp8x.writeUIntLE(canvas.height-1,7,3)
  return riff([webpChunk('VP8X',vp8x),webpChunk(WEBP_CHUNK,Buffer.concat([Buffer.from([1]),data])),bytes.subarray(12,end)])
 }
}

/** Reads a manifest written by {@link embedManifest} and returns it with the exact original bytes. */
export function extractManifest(input:Uint8Array,mime:string):{manifest:MediaManifest;original:Buffer}|undefined{
 const bytes=Buffer.from(input.buffer,input.byteOffset,input.byteLength)
 if(mime==='image/png'){
  if(bytes.length<45||bytes.toString('latin1',37,41)!=='tEXt')return
  const length=bytes.readUInt32BE(33),end=45+length
  if(end>bytes.length)return
  const manifest=parsePayload(bytes.subarray(41,41+length))
  return manifest&&{manifest,original:Buffer.concat([bytes.subarray(0,33),bytes.subarray(end)])}
 }
 if(mime==='image/jpeg'){
  if(bytes.length<6||bytes[2]!==0xff||bytes[3]!==0xfe)return
  const end=4+bytes.readUInt16BE(4)
  if(end>bytes.length)return
  const manifest=parsePayload(bytes.subarray(6,end))
  return manifest&&{manifest,original:Buffer.concat([bytes.subarray(0,2),bytes.subarray(end)])}
 }
 if(mime==='image/gif'){
  const at=gifInsertAt(bytes)
  if(at===undefined||bytes[at]!==0x21||bytes[at+1]!==0xfe)return
  const parts:Buffer[]=[]
  let i=at+2
  while(i<bytes.length&&bytes[i]){parts.push(bytes.subarray(i+1,i+1+bytes[i]));i+=1+bytes[i]}
  if(i>=bytes.length)return
  const manifest=parsePayload(Buffer.concat(parts))
  return manifest&&{manifest,original:Buffer.concat([bytes.subarray(0,at),bytes.subarray(i+1)])}
 }
 if(mime==='image/webp'){
  if(bytes.length<38||bytes.toString('latin1',0,4)!=='RIFF'||bytes.toString('latin1',12,16)!=='VP8X'||bytes.toString('latin1',30,34)!==WEBP_CHUNK)return
  const length=bytes.readUInt32LE(34),end=38+length+(length&1),fileEnd=Math.min(bytes.length,8+bytes.readUInt32LE(4))
  if(end>fileEnd||length<1)return
  const manifest=parsePayload(bytes.subarray(39,38+length))
  if(!manifest)return
  const synthesized=bytes[38]===1
  return {manifest,original:synthesized?riff([bytes.subarray(end,fileEnd)]):riff([bytes.subarray(12,30),bytes.subarray(end,fileEnd)])}
 }
}

export function mediaTool(name:'ffmpeg'|'ffprobe',env:NodeJS.ProcessEnv=process.env){
 const extra=['/opt/homebrew/bin','/usr/local/bin',...(env.LOCALAPPDATA?[join(env.LOCALAPPDATA,'Microsoft','WinGet','Links')]:[])]
 const path=env.PATH??env.Path??''
 return Bun.which(name,{PATH:path})??Bun.which(name,{PATH:extra.join(delimiter)})??undefined
}

export class MediaToolError extends Error{}

export async function runMediaTool(name:'ffmpeg'|'ffprobe',args:string[],signal?:AbortSignal):Promise<Buffer>{
 const tool=mediaTool(name)
 if(!tool)throw new MediaToolError(`Media attachments need ${name}, which was not found on PATH`)
 if(signal?.aborted)throw new MediaToolError('Media operation cancelled')
 const child=Bun.spawn([tool,...(name==='ffmpeg'?['-hide_banner','-loglevel','error','-y']:[]),...args],{stdin:'ignore',stdout:'pipe',stderr:'pipe',windowsHide:true})
 const kill=()=>{try{child.kill()}catch{}}
 signal?.addEventListener('abort',kill,{once:true})
 try{
  const [out,err,code]=await Promise.all([new Response(child.stdout).arrayBuffer(),new Response(child.stderr).text(),child.exited])
  if(signal?.aborted)throw new MediaToolError('Media operation cancelled')
  if(code!==0)throw new MediaToolError(`${name} failed: ${err.trim().split(/\r?\n/).at(-1)?.slice(0,300)||`exit ${code}`}`)
  return Buffer.from(out)
 }finally{signal?.removeEventListener('abort',kill)}
}

const rate=(value:unknown)=>{
 if(typeof value!=='string'||!value||value==='0/0')return
 const [n,d=1]=value.split('/').map(Number)
 return Number.isFinite(n)&&Number.isFinite(d)&&d&&n>0?n/d:undefined
}
const positive=(value:unknown)=>{
 const n=typeof value==='number'?value:Number.parseFloat(String(value))
 return Number.isFinite(n)&&n>0?n:undefined
}

export async function probeMedia(path:string,signal?:AbortSignal):Promise<MediaProbe|undefined>{
 if(!mediaTool('ffprobe'))return
 const raw=await runMediaTool('ffprobe',['-v','error','-show_entries','format=duration,format_name:stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,sample_rate,channels,duration','-of','json',path],signal)
 let json:any
 try{json=JSON.parse(raw.toString('utf8'))}catch{throw new MediaToolError(`Could not probe ${basename(path)}`)}
 const video=json.streams?.find((s:any)=>s.codec_type==='video'),audio=json.streams?.find((s:any)=>s.codec_type==='audio')
 return {
  durationSec:positive(json.format?.duration)??positive(audio?.duration)??positive(video?.duration),
  width:positive(video?.width),height:positive(video?.height),
  fps:rate(video?.avg_frame_rate)??rate(video?.r_frame_rate),
  videoCodec:video?.codec_name,audioCodec:audio?.codec_name,formatName:json.format?.format_name,
  sampleRate:positive(audio?.sample_rate),channels:positive(audio?.channels),
 }
}

export function formatDuration(seconds:number){
 const total=Math.max(0,Math.floor(seconds)),h=Math.floor(total/3600),m=Math.floor(total%3600/60),s=total%60
 return [...(h?[`${h}h`]:[]),...(h||m?[`${m}m`]:[]),`${s}s`].join(' ')
}
export function formatBytes(bytes:number){
 if(bytes<1024)return `${bytes} B`
 const units=['KiB','MiB','GiB']
 let value=bytes/1024,unit=0
 while(value>=1024&&unit<units.length-1){value/=1024;unit++}
 return `${value.toFixed(1)} ${units[unit]}`
}

function audioDetails(m:MediaManifest){
 const parts=[
  ...(m.formatName?[m.formatName]:[]),
  ...(m.durationSec!==undefined?[formatDuration(m.durationSec)]:[]),
  ...(m.audioCodec?[m.audioCodec]:[]),
  ...(m.sampleRate!==undefined?[m.sampleRate>=1000?`${Number((m.sampleRate/1000).toFixed(1))} kHz`:`${m.sampleRate} Hz`]:[]),
  ...(m.channels!==undefined?[m.channels===1?'mono':m.channels===2?'stereo':`${m.channels}ch`]:[]),
  ...(m.size!==undefined?[formatBytes(m.size)]:[]),
 ]
 return `${m.name}${parts.length?` (${parts.join(', ')})`:''}`
}

export function mediaNotice(m:MediaManifest,index:number,audioAttached=false){
 if(m.kind==='image')return [
  `The user attached an image as \`[Image #${index}]\` in their visible message.`,'',
  `Source path: \`${m.path}\``,'',
  'The image is attached to this message — do not read the file just to view it again. Use the source path with file tools only when you need the file\'s bytes — to copy, upload, or pass it to a tool that cannot take an image.',
 ].join('\n')
 if(m.kind==='video')return [
  `The user attached a video as \`[Video #${index}]\` in their visible message.`,'',
  `Source path: \`${m.path}\``,'',
  `Video: ${m.name}`,
  `- Container: ${m.mime??'unknown'}${m.formatName?` (${m.formatName})`:''}`,
  `- Duration: ${m.durationSec!==undefined?`${formatDuration(m.durationSec)} (${m.durationSec.toFixed(1)}s)`:'unknown'}`,
  `- Resolution: ${m.width&&m.height?`${m.width}x${m.height}`:'unknown'}`,
  `- FPS: ${m.fps!==undefined?m.fps.toFixed(2):'unknown'}`,
  `- Video codec: ${m.videoCodec??'unknown'}`,
  `- Audio codec: ${m.audioCodec??'none'}`,
  ...(m.size!==undefined?[`- Size: ${formatBytes(m.size)}`]:[]),'',
  'The attached image is a contact-sheet preview (6 frames, 3x2). Read the source path directly with your tools (for example ffprobe or ffmpeg) for full metadata or a specific frame.',
 ].join('\n')
 return [
  `The user attached an audio recording as \`[Audio #${index}]\` in their visible message.`,'',
  `Source path: \`${m.path}\``,
  `Details: ${audioDetails(m)}`,
  ...(audioAttached?[]:['','This agent does not accept audio input, so the recording itself is not attached. Use the source path with your tools when you need to process it.']),
 ].join('\n')
}

export async function audioPayload(m:MediaManifest,signal?:AbortSignal):Promise<{data:string;mimeType:string}>{
 if(m.durationSec!==undefined&&m.durationSec>MAX_AUDIO_SECONDS)throw new MediaToolError(`Audio is ${formatDuration(m.durationSec)}, exceeding the ${formatDuration(MAX_AUDIO_SECONDS)} limit`)
 const info=await stat(m.path)
 if(!info.size)throw new MediaToolError(`Audio file ${m.name} is empty`)
 const mime=m.mime??audioMime(m.path)
 const inlineSize=(type:string,size:number)=>`data:${type};base64,`.length+4*Math.ceil(size/3)
 if(mime&&INLINE_AUDIO.has(mime)&&inlineSize(mime,info.size)<=MAX_AUDIO_INLINE)return {data:(await readFile(m.path)).toString('base64'),mimeType:mime}
 const dir=await mkdtemp(join(tmpdir(),'tern-orch-audio-'))
 try{
  const out=join(dir,'audio.m4a')
  await runMediaTool('ffmpeg',['-i',m.path,'-vn','-ac','1','-c:a','aac','-b:a','96k','-movflags','+faststart',out],signal)
  const bytes=await readFile(out)
  if(!bytes.length)throw new MediaToolError(`Audio ${m.name} produced no decodable audio stream`)
  if(inlineSize('audio/mp4',bytes.length)>MAX_AUDIO_INLINE)throw new MediaToolError(`Audio ${m.name} exceeds the 50 MiB inline limit even after transcoding`)
  return {data:bytes.toString('base64'),mimeType:'audio/mp4'}
 }finally{await rm(dir,{recursive:true,force:true}).catch(()=>{})}
}

const MANIFEST_MIMES=new Set(['image/png','image/jpeg','image/gif','image/webp'])
const PREFIX_CHARS=1368

function manifestOf(block:any){
 if(block?.type!=='image'||typeof block.data!=='string'||!MANIFEST_MIMES.has(block.mimeType))return
 const head=Buffer.from(block.data.slice(0,PREFIX_CHARS),'base64')
 if(!head.includes(MARKER))return
 return extractManifest(Buffer.from(block.data,'base64'),block.mimeType)
}

type Resolved=unknown[]|Promise<unknown[]>

function resolveBlock(block:unknown,hit:NonNullable<ReturnType<typeof manifestOf>>,index:number,audio:boolean,signal?:AbortSignal):Resolved{
 const {manifest,original}=hit
 if(manifest.kind!=='audio')return [{...(block as AcpMessage),data:original.toString('base64')},{type:'text',text:mediaNotice(manifest,index)}]
 const notice=[{type:'text',text:mediaNotice(manifest,index)}]
 const kind=mediaKind(manifest.path)
 if(!audio||(kind!=='audio'&&kind!=='video')||!existsSync(manifest.path))return notice
 return audioPayload(manifest,signal).then(
  ({data,mimeType})=>[{type:'audio',data,mimeType},{type:'text',text:mediaNotice(manifest,index,true)}],
  ()=>notice,
 )
}

/** Returns the prompt with every media carrier resolved, or `undefined` when it holds none; a promise only when audio must be read or transcoded. */
export function transformMediaPrompt(prompt:unknown[],audio:boolean,signal?:AbortSignal):unknown[]|Promise<unknown[]>|undefined{
 const found=prompt.map(manifestOf)
 if(!found.some(Boolean))return
 const counts:Record<MediaKind,number>={image:0,video:0,audio:0}
 const parts=prompt.map((block,i)=>{
  const hit=found[i]
  return hit?resolveBlock(block,hit,++counts[hit.manifest.kind],audio,signal):[block]
 })
 return parts.some(part=>part instanceof Promise)?Promise.all(parts).then(all=>all.flat()):(parts as unknown[][]).flat()
}

interface ImageLimits{maxBytes?:number;maxImages?:number}
const imageLimit=(value:unknown)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value:undefined

function enforceImageLimits(prompt:unknown[],limits:ImageLimits){
 if(limits.maxBytes===undefined&&limits.maxImages===undefined)return
 let count=0
 for(const block of prompt){
  if(!block||typeof block!=='object'||(block as AcpMessage).type!=='image')continue
  count++
  if(limits.maxImages!==undefined&&count>limits.maxImages)throw new Error(`Prompt has ${count} images, exceeding the agent's ${limits.maxImages}-image limit`)
  const data=(block as AcpMessage).data
  if(limits.maxBytes!==undefined&&typeof data==='string'){
   const bytes=Buffer.byteLength(data,'base64')
   if(bytes>limits.maxBytes)throw new Error(`Image ${count} is ${bytes} bytes, exceeding the agent's ${limits.maxBytes}-byte limit`)
  }
 }
}

const isRelayBlock=(block:unknown)=>!!block&&typeof block==='object'&&(block as AcpMessage).type==='image'&&typeof (block as AcpMessage).data==='string'&&isRelayImage((block as AcpMessage).data)

/** Resolves composer media carriers (images holding a {@link MediaManifest}) into the agent's native prompt blocks plus hidden source notices. */
export function mediaAttachmentMiddleware(sink?: string):AcpMiddleware{
 let audio=false
 let limits:ImageLimits={}
 return {
  onInitializeResult(result){
   audio=result?.agentCapabilities?.promptCapabilities?.audio===true
   const image=result?.agentCapabilities?._meta?.imageCapability
   limits={maxBytes:imageLimit(image?.maxBytes),maxImages:imageLimit(image?.maxImagesPerTurn)}
   if(sink)return announceImageRelay(sink).then(()=>undefined)
  },
  onClientRequest(message){
   if(message.method==='initialize'){limits={};return}
   if(message.method!=='session/prompt'&&message.method!=='_session/steering')return
   const prompt=message.params?.prompt
   if(!Array.isArray(prompt))return
   const wrap=(blocks:unknown[])=>{
    enforceImageLimits(blocks,limits)
    return {...message,params:{...message.params,prompt:blocks}}
   }
   if(!prompt.some(isRelayBlock)){
    const next=transformMediaPrompt(prompt,audio)
    if(next instanceof Promise)return next.then(wrap)
    if(next)return wrap(next)
    enforceImageLimits(prompt,limits)
    return
   }
   const sessionId=typeof message.params?.sessionId==='string'?message.params.sessionId:''
   return Promise.all(prompt.map(block=>isRelayBlock(block)?restoreImage(block as {type:string;data:string;mimeType:string},sessionId,sink):block)).then(restored=>{
    const next=transformMediaPrompt(restored,audio)
    return next instanceof Promise?next.then(wrap):wrap(next??restored)
   })
  },
 }
}
