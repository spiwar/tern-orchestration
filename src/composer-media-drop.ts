import {statSync} from 'node:fs'
import {mkdtemp,readFile,rm,stat} from 'node:fs/promises'
import {homedir,tmpdir} from 'node:os'
import {basename,extname,join,posix,win32} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {deflateSync} from 'node:zlib'
import {CLIPBOARD_OSC,type MediaChip} from './composer-image-bridge'
import {MAX_AUDIO_SECONDS,audioMime,embedManifest,formatBytes,formatDuration,mediaKind,mediaTool,pngChunk,probeMedia,runMediaTool,type MediaKind,type MediaManifest,type MediaProbe} from './media-attachments'
import {MAX_BLOB_BYTES,imageBlob,parseImageDimensions,type ImageBlob} from './read-image-preview'

const ST='\x1b\\'
const MAX_IMAGE_BYTES=20*1024*1024
const CARRIER_LIMIT=MAX_BLOB_BYTES-64*1024
const MAX_SIDE=4096
const SHEET_FRAMES=6
const SHEET_COLUMNS=3
const SHEET_WIDTH=320
const PEAK_BINS=32
const DEFAULT_PEAKS=[0.18,0.34,0.56,0.42,0.78,0.94,0.62,0.38,0.72,0.88,0.54,0.32,0.64,0.48,0.28,0.16]
const VIDEO_MIMES:Record<string,string>={'.mp4':'video/mp4','.mov':'video/quicktime','.mkv':'video/x-matroska','.webm':'video/webm','.m4v':'video/x-m4v','.avi':'video/x-msvideo','.wmv':'video/x-ms-wmv'}
const TEXT_MIMES=new Set(['text/plain','text/uri-list'])
const MAX_DROP_TEXT=64*1024
const READ_TIMEOUT_MS=5000
const MEDIA_TIMEOUT_MS=60_000

export class MediaDropError extends Error{}
export interface DropTarget{raw:string;path:string;kind:MediaKind;name:string}
type FileTarget=DropTarget|{raw:string;path:string;kind:'pdf';name:string}
export interface DropOptions{cwd?:string;home?:string;platform?:NodeJS.Platform;nativeMedia?:boolean}
type Word={raw:string;value:string;tilde:boolean}

function words(text:string,platform:NodeJS.Platform):Word[]|undefined{
 const escapable=platform==='win32'?/[\s'"]/:/[\\\s'"()[\]{}&;<>|?*!$`]/
 const out:Word[]=[]
 let raw='',value='',quote='',tilde=false
 const push=()=>{if(raw)out.push({raw,value,tilde});raw='';value='';tilde=false}
 for(let i=0;i<text.length;i++){
  const c=text[i]
  if(quote==="'"){raw+=c;if(c==="'")quote='';else value+=c;continue}
  if(quote==='"'){
   raw+=c
   if(c==='"')quote=''
   else if(c==='\\'&&/["\\$`]/.test(text[i+1]??'')){value+=text[++i];raw+=text[i]}
   else value+=c
   continue
  }
  if(/\s/.test(c)){push();continue}
  if(c==="'"||c==='"'){quote=c;raw+=c;continue}
  if(c==='\\'&&escapable.test(text[i+1]??'')){raw+=c+text[i+1];value+=text[++i];continue}
  if(c==='~'&&!raw&&/^(?:[\\/]|\s|$)/.test(text.slice(i+1,i+2)))tilde=true
  raw+=c;value+=c
 }
 if(quote)return
 push()
 return out
}

function toPath(value:string,tilde:boolean,{cwd,home=homedir(),platform=process.platform}:DropOptions){
 const api=platform==='win32'?win32:posix
 let path=value.trim()
 if(!path||/[\r\n]/.test(path))return
 if(/^file:\/\//i.test(path)){
  if(/[?#]/.test(path))return
  try{path=fileURLToPath(path)}catch{try{path=fileURLToPath(path,{windows:platform==='win32'})}catch{return}}
 }else if(/^[a-z][a-z0-9+.-]*:\/\//i.test(path))return
 if(/[\r\n\x1b]/.test(path))return
 if(tilde&&(path==='~'||/^~[\\/]/.test(path)))path=api.join(home,path.slice(2))
 if(/^\.\.?[\\/]/.test(path))return api.resolve(cwd??process.cwd(),path)
 if(api.isAbsolute(path)||/^[A-Za-z]:[\\/]/.test(path)||path.startsWith('\\\\'))return api.normalize(path)
}

function target(raw:string,path:string|undefined,nativeMedia?:boolean):FileTarget|undefined{
 if(!path)return
 const kind=nativeMedia&&extname(path).toLowerCase()==='.pdf'?'pdf':mediaKind(path)
 if(!kind)return
 try{if(!statSync(path).isFile())return}catch{return}
 return {raw,path,kind,name:basename(path)}
}

export function dropTargets(text:string,opts:DropOptions={}):FileTarget[]|undefined{
 const platform=opts.platform??process.platform
 const list=words(text.trim(),platform)
 if(list?.length){
  const targets=list.map(word=>target(word.raw,toPath(word.value,word.tilde,opts),opts.nativeMedia))
  if(targets.every(Boolean))return targets as FileTarget[]
 }
 const whole=text.trim()
 if(!whole||/[\r\n]/.test(whole))return
 const unquoted=whole.length>1&&(whole[0]==='"'||whole[0]==="'")&&whole.at(-1)===whole[0]?whole.slice(1,-1):whole
 const single=target(whole,toPath(unquoted,unquoted.startsWith('~'),opts),opts.nativeMedia)
 return single&&[single]
}

export function uriListTargets(text:string,opts:DropOptions={}){
 const lines=text.split(/\r?\n/).map(line=>line.trim()).filter(line=>line&&!line.startsWith('#'))
 if(!lines.length)return
 const targets=lines.map(line=>target(line,toPath(line,line.startsWith('~'),opts),opts.nativeMedia))
 return targets.every(Boolean)?targets as FileTarget[]:undefined
}

export function sniffImage(bytes:Uint8Array){
 const b=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength)
 if(b.length>=8&&b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))return 'image/png'
 if(b.length>=3&&b[0]===0xff&&b[1]===0xd8&&b[2]===0xff)return 'image/jpeg'
 if(b.length>=6&&/^GIF8[79]a$/.test(b.toString('latin1',0,6)))return 'image/gif'
 if(b.length>=12&&b.toString('latin1',0,4)==='RIFF'&&b.toString('latin1',8,12)==='WEBP')return 'image/webp'
}

export function encodePng(rgba:Uint8Array,width:number,height:number){
 const raw=Buffer.alloc((width*4+1)*height)
 for(let y=0;y<height;y++)Buffer.from(rgba.buffer,rgba.byteOffset+y*width*4,width*4).copy(raw,y*(width*4+1)+1)
 const ihdr=Buffer.alloc(13)
 ihdr.writeUInt32BE(width,0);ihdr.writeUInt32BE(height,4);ihdr[8]=8;ihdr[9]=6
 return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),pngChunk('IHDR',ihdr),pngChunk('IDAT',deflateSync(raw)),pngChunk('IEND',Buffer.alloc(0))])
}

export function waveformPng(peaks:number[]){
 const bar=4,gap=2,height=64,width=peaks.length*(bar+gap)
 const rgba=new Uint8Array(width*height*4)
 for(const [i,peak] of peaks.entries()){
  const h=Math.max(4,Math.round(Math.min(1,Math.max(0,peak))*(height-8))),top=Math.floor((height-h)/2)
  for(let y=top;y<top+h;y++)for(let x=i*(bar+gap)+1;x<i*(bar+gap)+1+bar;x++)rgba.set([0xf2,0x8c,0x28,0xff],(y*width+x)*4)
 }
 return encodePng(rgba,width,height)
}

export function peaksOf(samples:Int16Array,bins=PEAK_BINS){
 const n=samples.length
 if(!n)return
 const values=new Float64Array(bins)
 let max=0
 for(let o=0;o<bins;o++){
  const from=Math.floor(o*n/bins),to=Math.max(from+1,Math.floor((o+1)*n/bins))
  let squares=0,peak=0,count=0
  for(let g=from;g<to&&g<n;g++){const v=Math.abs(samples[g]/32768);squares+=v*v;if(v>peak)peak=v;count++}
  if(!count)continue
  values[o]=0.65*Math.sqrt(squares/count)+0.35*peak
  if(values[o]>max)max=values[o]
 }
 if(max<=1e-6)return Array.from({length:bins},()=>0)
 return Array.from(values,v=>Math.round(Math.min(1,Math.pow(v/max,0.72))*100)/100)
}

async function audioPeaks(path:string,signal:AbortSignal){
 if(!mediaTool('ffmpeg'))return
 try{
  const pcm=await runMediaTool('ffmpeg',['-i',path,'-vn','-ac','1','-ar','8000','-f','s16le','pipe:1'],signal)
  return peaksOf(new Int16Array(pcm.buffer,pcm.byteOffset,Math.floor(pcm.length/2)))
 }catch{}
}

async function withTempDir<T>(prefix:string,run:(dir:string)=>Promise<T>){
 const dir=await mkdtemp(join(tmpdir(),prefix))
 try{return await run(dir)}finally{await rm(dir,{recursive:true,force:true}).catch(()=>{})}
}

async function fitImage(path:string,name:string,bytes:Buffer,mime:string,dims:{width:number;height:number},signal:AbortSignal){
 if(bytes.length<=CARRIER_LIMIT&&dims.width<=MAX_SIDE&&dims.height<=MAX_SIDE)return {bytes,mime,dims}
 if(!mediaTool('ffmpeg'))throw new MediaDropError(`${name} is over Tern's 16 MiB / 4096 px image limit and ffmpeg is needed to downscale it`)
 return withTempDir('tern-orch-image-',async dir=>{
  const scale=`scale='min(${MAX_SIDE},iw)':'min(${MAX_SIDE},ih)':force_original_aspect_ratio=decrease`
  const attempts:[string,string[]][]=[...(mime==='image/jpeg'?[]:[['png',[]] as [string,string[]]]),['jpg',['-q:v','2']],['jpg',['-q:v','5']],['jpg',['-q:v','10']]]
  for(const [i,[ext,extra]] of attempts.entries()){
   const out=join(dir,`fit-${i}.${ext}`)
   await runMediaTool('ffmpeg',['-i',path,'-frames:v','1','-vf',scale,...extra,out],signal)
   const fitted=await readFile(out),fittedMime=ext==='png'?'image/png':'image/jpeg',fittedDims=parseImageDimensions(fitted,fittedMime)
   if(fittedDims&&fitted.length<=CARRIER_LIMIT)return {bytes:fitted,mime:fittedMime,dims:fittedDims}
  }
  throw new MediaDropError(`${name} could not be downscaled under Tern's 16 MiB image limit`)
 })
}

export async function contactSheet(path:string,durationSec:number|undefined,signal:AbortSignal){
 return withTempDir('tern-orch-sheet-',async dir=>{
  const times=Array.from({length:SHEET_FRAMES},(_,i)=>durationSec?durationSec*(i+0.5)/SHEET_FRAMES:i)
  const frames=times.map((_,i)=>join(dir,`thumb-${i}.png`))
  await Promise.all(times.map((t,i)=>runMediaTool('ffmpeg',['-ss',String(t),'-i',path,'-frames:v','1','-vf',`scale=${SHEET_WIDTH}:-1`,frames[i]],signal).catch(error=>{if(signal.aborted)throw error})))
  const present=frames.filter(frame=>{try{return statSync(frame).size>0}catch{return false}})
  if(!present.length)throw new MediaDropError('Could not extract any preview frames from this video')
  const sheet=join(dir,'sheet.png')
  const inputs=present.map((_,i)=>`[${i}:v]`).join('')
  await runMediaTool('ffmpeg',[...present.flatMap(frame=>['-i',frame]),'-filter_complex',`${inputs}concat=n=${present.length}:v=1:a=0,tile=${SHEET_COLUMNS}x${Math.ceil(SHEET_FRAMES/SHEET_COLUMNS)}`,'-frames:v','1',sheet],signal)
  const bytes=await readFile(sheet)
  if(!bytes.length)throw new MediaDropError('Could not build a video preview grid for this file')
  return bytes
 })
}

export interface PreparedMedia{bytes:Buffer;mime:string;chip:MediaChip}
export interface PrepareOptions{gateway:boolean;signal?:AbortSignal}

const dims=(w?:number,h?:number)=>w&&h?`${w}×${h}`:undefined
const meta=(...parts:(string|undefined)[])=>parts.filter(Boolean).join(' · ')
const label=(mime:string|undefined,path:string)=>mime?.split('/')[1]?.replace(/^mpeg$/,'mp3').replace(/^x-/,'').toUpperCase()??extname(path).slice(1).toUpperCase()

async function prepareImage(path:string,name:string,size:number,gateway:boolean,signal:AbortSignal):Promise<PreparedMedia>{
 if(size>MAX_IMAGE_BYTES)throw new MediaDropError(`${name} is ${formatBytes(size)}, over the 20 MiB image limit`)
 const original=await readFile(path),mime=sniffImage(original),size0=mime&&parseImageDimensions(original,mime)
 if(!mime||!size0)throw new MediaDropError(`${name} is not a supported image`)
 const fitted=await fitImage(path,name,original,mime,size0,signal)
 const manifest:MediaManifest={v:1,kind:'image',path,name,size,mime,width:size0.width,height:size0.height}
 return {bytes:gateway?embedManifest(fitted.bytes,fitted.mime,manifest)??fitted.bytes:fitted.bytes,mime:fitted.mime,
  chip:{kind:'image',name,meta:dims(size0.width,size0.height)??''}}
}

async function prepareAudio(path:string,name:string,size:number,gateway:boolean,signal:AbortSignal,mime=audioMime(path),known?:MediaProbe):Promise<PreparedMedia>{
 if(!gateway)throw new MediaDropError('Audio attachments need the tern-orchestration ACP gateway')
 if(!size)throw new MediaDropError(`Audio file ${name} is empty`)
 const probe=known??await probeMedia(path,signal).catch(()=>undefined)
 if(probe?.durationSec!==undefined&&probe.durationSec>MAX_AUDIO_SECONDS)throw new MediaDropError(`Audio ${name} is ${formatDuration(probe.durationSec)}, exceeding the ${formatDuration(MAX_AUDIO_SECONDS)} limit`)
 const peaks=await audioPeaks(path,signal)??[...DEFAULT_PEAKS,...DEFAULT_PEAKS]
 const manifest:MediaManifest={v:1,kind:'audio',path,name,size,mime,durationSec:probe?.durationSec,audioCodec:probe?.audioCodec,formatName:probe?.formatName,sampleRate:probe?.sampleRate,channels:probe?.channels}
 return {bytes:embedManifest(waveformPng(peaks),'image/png',manifest)!,mime:'image/png',
  chip:{kind:'audio',name,meta:meta(probe?.durationSec!==undefined?formatDuration(probe.durationSec):undefined,label(mime,path))}}
}

async function prepareVideo(path:string,name:string,size:number,gateway:boolean,signal:AbortSignal):Promise<PreparedMedia>{
 if(!gateway)throw new MediaDropError('Video attachments need the tern-orchestration ACP gateway')
 if(!mediaTool('ffprobe')||!mediaTool('ffmpeg'))throw new MediaDropError('Video attachments need ffmpeg and ffprobe on PATH')
 const probe=await probeMedia(path,signal)
 if(!probe?.videoCodec&&probe?.audioCodec)return prepareAudio(path,name,size,gateway,signal,extname(path).toLowerCase()==='.webm'?'audio/webm':undefined,probe)
 if(!probe?.videoCodec)throw new MediaDropError(`${name} has no video stream`)
 const sheet=await contactSheet(path,probe.durationSec,signal)
 const manifest:MediaManifest={v:1,kind:'video',path,name,size,mime:VIDEO_MIMES[extname(path).toLowerCase()],durationSec:probe.durationSec,
  width:probe.width,height:probe.height,fps:probe.fps,videoCodec:probe.videoCodec,audioCodec:probe.audioCodec,formatName:probe.formatName}
 return {bytes:embedManifest(sheet,'image/png',manifest)!,mime:'image/png',
  chip:{kind:'video',name,meta:meta(probe.durationSec!==undefined?formatDuration(probe.durationSec):undefined,dims(probe.width,probe.height))}}
}

export async function prepareMedia(path:string,kind:MediaKind,{gateway,signal}:PrepareOptions):Promise<PreparedMedia>{
 const name=basename(path),limit=AbortSignal.timeout(MEDIA_TIMEOUT_MS),any=signal?AbortSignal.any([signal,limit]):limit
 const {size}=await stat(path)
 if(kind==='image')return prepareImage(path,name,size,gateway,any)
 if(kind==='video')return prepareVideo(path,name,size,gateway,any)
 return prepareAudio(path,name,size,gateway,any)
}

const b64=(text:string)=>Buffer.from(text).toString('base64')

export function pasteEvent(pw:string,mime:string){
 const read=CLIPBOARD_OSC+'type=read:status='
 return read+'OK:pw='+pw+ST+read+'DATA:mime=Lg==:pw='+pw+';'+b64(mime)+ST+read+'DONE:pw='+pw+ST
}

function pasteData(header:string,buf:Buffer){
 let frames=''
 for(let i=0;i<buf.length;i+=3072)frames+=header+buf.toString('base64',i,i+3072)+ST
 return frames
}

export function pasteReply(mime:string,bytes:Uint8Array,id?:string){
 const read=CLIPBOARD_OSC+'type=read:status=',tail=id?':id='+id:''
 const data=read+'DATA'+tail+':mime='+b64(mime)+';'
 const buf=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength)
 return read+'OK'+tail+ST+pasteData(data,buf)+read+'DONE'+tail+ST
}

function attributes(header:string){
 const attrs:Record<string,string>={}
 for(const part of header.split(':').slice(1)){
  const eq=part.indexOf('=')
  if(eq>0)attrs[part.slice(0,eq)]=part.slice(eq+1)
 }
 return attrs
}

export interface MediaDropHost{
 writeChild(data:string):void
 expect(image:ImageBlob,chip:MediaChip):void
 toast(text:string,sub?:string):void
 gateway():boolean
 cwd():string|undefined
}
type Transfer={mime:string;bytes:Uint8Array;expect?:{image:ImageBlob;chip:MediaChip};done:(ok:boolean)=>void}

function submissionKey(data:string){
 const keys=/\x1b?[\r\n\x11]|\x1bOM|\x1b\[(?:0*(13|57414|81|113)(?::[\d:]*)?(?:;([\d:]*)(?:;[\d:;]*)?)?u|27;(\d+);(13|81|113)~)/g
 for(const match of data.matchAll(keys)){
  const [,kitty,params,xterm,code]=match
  if(!kitty&&!code)return match
  const [mods,event]=(params??xterm??'').split(':',2)
  if(Number(event)===3)continue
  const key=kitty??code
  const chord=(Number(mods)-1)&(1|2|4|8|32)
  if((key==='81'||key==='113')&&chord!==4)continue
  return match
 }
}

/** Turns dropped or pasted media paths into native composer image attachments through synthetic OSC 5522 paste events. */
export class ComposerMediaDrop{
 nativeMedia=false
 private readonly tag=b64('orchdrop'+crypto.randomUUID().replaceAll('-',''))
 readonly localRead=CLIPBOARD_OSC+'type=read:pw='+this.tag
 private held:string[]=[]
 private text:Record<string,Buffer[]>={}
 private size=0
 private passthrough=false
 private queue:(DropTarget|string)[]=[]
 private submitting=false
 private current?:Transfer
 private running=false
 private generation=0
 private abort=new AbortController()

 constructor(private host:MediaDropHost){}

 private release(){
  const held=this.held.join('')
  this.held=[];this.text={};this.size=0
  return held
 }

 host5522(body:string,frame:string):string{
  const end=body.indexOf(';'),header=end<0?body:body.slice(0,end)
  if(!header.startsWith('type=read:'))return frame
  const attrs=attributes(header)
  if(attrs.pw!==undefined)return this.ordered(frame)
  if(attrs.status==='DATA'){
   if(this.passthrough)return frame
   let mime=''
   try{mime=Buffer.from(attrs.mime??'','base64').toString().split(';')[0].trim().toLowerCase()}catch{}
   const text=TEXT_MIMES.has(mime)
   if(this.nativeMedia&&(!text||end<0||this.held.length>0&&!this.text[mime])){
    this.passthrough=true
    return this.release()+frame
   }
   if(!this.held.length&&!text)return frame
   this.held.push(frame)
   if(text&&end>=0){
    const part=Buffer.from(body.slice(end+1),'base64')
    this.size+=part.length
    ;(this.text[mime]??=[]).push(part)
   }
   if(this.size>MAX_DROP_TEXT){this.passthrough=true;return this.release()}
   return ''
  }
  if(attrs.status==='DONE'){
   this.passthrough=false
   if(!this.held.length)return frame
   const text=this.text,held=this.release()
   const uri=text['text/uri-list'],parts=uri??text['text/plain']
   if(!parts)return held+frame
   const replacement=this.paste(Buffer.concat(parts).toString('utf8'),!!uri)
   if(replacement===undefined)return held+frame
   if(!replacement)return frame
   return pasteData(held.slice(0,held.indexOf(';',CLIPBOARD_OSC.length)+1),Buffer.from(replacement))+frame
  }
  this.passthrough=false
  return this.release()+frame
 }

 paste(text:string,uri=false){
  const opts={cwd:this.host.cwd(),nativeMedia:this.nativeMedia}
  const targets=uri?uriListTargets(text,opts):dropTargets(text,opts)
  if(!targets)return
  const native:string[]=[]
  for(const item of targets){
   if(item.kind==='pdf'||this.nativeMedia&&item.kind!=='image'){
    native.push(uri?pathToFileURL(item.path).href:"'"+item.path.replaceAll("'","'\\''")+"'")
   }else this.queue.push(item)
  }
  if(this.queue.length)void this.run()
  const replacement=native.join(uri?'\r\n':' ')
  if(native.length===targets.length&&replacement===text.trim())return
  return replacement
 }

 get pending(){return this.running}

 ordered(data:string,submit=false){
  if(!this.running||!submit&&!this.submitting)return data
  this.submitting=true
  this.queue.push(data)
  return ''
 }

 keys(data:string,discard=false):string{
  if(discard){
   const key=submissionKey(data)
   return key?.index===0?data.slice(key[0].length):data
  }
  if(!this.running)return data
  if(this.submitting){
   const replies=data.match(/^(?:\x1b\[[?>=][0-9;:]*c)+/)?.[0]??''
   return replies+this.ordered(data.slice(replies.length))
  }
  const at=submissionKey(data)?.index
  if(at===undefined)return data
  return data.slice(0,at)+this.ordered(data.slice(at),true)
 }

 private async run(){
  if(this.running)return
  this.running=true
  const generation=this.generation
  try{
   while(this.queue.length&&generation===this.generation){
    const item=this.queue.shift()!
    if(typeof item==='string'){
     this.host.writeChild(item)
     continue
    }
    let reason='The composer did not accept the attachment'
    try{
     const prepared=await prepareMedia(item.path,item.kind,{gateway:this.host.gateway(),signal:this.abort.signal})
     if(generation!==this.generation)return
     const image=imageBlob(prepared.bytes,prepared.mime)
     if(await this.transfer(prepared.mime,prepared.bytes,image&&{image,chip:prepared.chip}))continue
    }catch(error){reason=error instanceof Error?error.message:String(error)}
    if(generation!==this.generation)return
    await this.transfer('text/plain',Buffer.from(item.raw+' ','utf8'))
    if(generation!==this.generation)return
    this.host.toast(reason,item.name)
   }
  }finally{if(generation===this.generation)this.running=this.submitting=false}
 }

 private transfer(mime:string,bytes:Uint8Array,expect?:Transfer['expect']){
  return new Promise<boolean>(resolve=>{
   const timer=setTimeout(()=>{
    if(this.current===transfer)this.current=undefined
    resolve(false)
   },READ_TIMEOUT_MS)
   const transfer:Transfer={mime,bytes,expect,done:ok=>{clearTimeout(timer);resolve(ok)}}
   this.current=transfer
   this.host.writeChild(pasteEvent(this.tag,mime))
  })
 }

 childRead(frame:string){
  const current=this.current
  this.current=undefined
  if(!current)return
  if(current.expect)this.host.expect(current.expect.image,current.expect.chip)
  this.host.writeChild(pasteReply(current.mime,current.bytes,frame.match(/:id=([A-Za-z0-9_+.-]+)/)?.[1]))
  current.done(true)
 }

 reset(){
  this.generation++
  this.abort.abort()
  this.abort=new AbortController()
  this.queue=[];this.running=this.submitting=false
  this.release();this.passthrough=false
  const current=this.current
  this.current=undefined
  current?.done(false)
 }
}
