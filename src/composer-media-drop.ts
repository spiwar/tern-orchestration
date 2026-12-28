import {statSync} from 'node:fs'
import {mkdtemp,readFile,rm,stat,writeFile} from 'node:fs/promises'
import {homedir,tmpdir} from 'node:os'
import {basename,extname,join,posix,win32} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {deflateSync} from 'node:zlib'
import {CLIPBOARD_OSC,linkDisplayTransport,sniffImage,type MediaChip} from './composer-image-bridge'
import {MAX_AUDIO_SECONDS,audioMime,embedManifest,formatBytes,formatDuration,mediaKind,mediaTool,probeMedia,runMediaTool,type MediaKind,type MediaManifest,type MediaProbe} from './media-attachments'
import {pngChunk} from './png'
import {displayImageBlob,MAX_BLOB_BYTES,imageBlob,parseImageDimensions,type ImageBlob} from './read-image-preview'

export {sniffImage}

const ST='\x1b\\'
const MAX_SOURCE_BYTES=64*1024*1024
const HEADER_BYTES=64*1024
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
const MAX_PACKET_HEADER=4096
const MAX_FRAMING_BYTES=64*1024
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

function fitsImage(size:number,{width,height}:{width:number;height:number}){
 return size<=CARRIER_LIMIT&&width<=MAX_SIDE&&height<=MAX_SIDE
}

function jpegFirstPng(head:Buffer,mime:string,{width,height}:{width:number;height:number}){
 if(mime!=='image/png'||width>MAX_SIDE||height>MAX_SIDE||width*height*6<=CARRIER_LIMIT)return false
 if(head.length<41||head.readUInt32BE(8)!==13||head.toString('latin1',12,16)!=='IHDR'||head[24]!==16||head[25]!==2)return false
 for(let at=8;at+8<=head.length;){
  const length=head.readUInt32BE(at),type=head.toString('latin1',at+4,at+8)
  if(type==='tRNS')return false
  if(type==='IDAT')return true
  if(type==='IEND')return false
  const next=at+12+length
  if(next<=at||next+8>head.length)return false
  at=next
 }
 return false
}

async function fitImage(path:string,name:string,mime:string,signal:AbortSignal,jpegFirst=false){
 if(!mediaTool('ffmpeg'))throw new MediaDropError(`${name} is over Tern's 16 MiB / 4096 px image limit and ffmpeg is needed to downscale it`)
 return withTempDir('tern-orch-image-',async dir=>{
  const scale=`scale='min(${MAX_SIDE},iw)':'min(${MAX_SIDE},ih)':force_original_aspect_ratio=decrease`
  const attempts:[string,string[]][]=[...(mime==='image/jpeg'||jpegFirst?[]:[['png',[]] as [string,string[]]]),['jpg',['-q:v','2']],['jpg',['-q:v','5']],['jpg',['-q:v','10']]]
  for(const [i,[ext,extra]] of attempts.entries()){
   const out=join(dir,`fit-${i}.${ext}`)
   await runMediaTool('ffmpeg',['-i',path,'-frames:v','1','-vf',scale,...extra,out],signal)
   if((await stat(out)).size>CARRIER_LIMIT)continue
   const fitted=await readFile(out),fittedMime=ext==='png'?'image/png':'image/jpeg',fittedDims=parseImageDimensions(fitted,fittedMime)
   if(fittedDims&&fitsImage(fitted.length,fittedDims))return {bytes:fitted,mime:fittedMime}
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

export interface PreparedMedia{bytes:Buffer;mime:string;chip:MediaChip;display?:ImageBlob}
export interface PrepareOptions{gateway:boolean;signal?:AbortSignal}

const dims=(w?:number,h?:number)=>w&&h?`${w}×${h}`:undefined
const meta=(...parts:(string|undefined)[])=>parts.filter(Boolean).join(' · ')
const label=(mime:string|undefined,path:string)=>mime?.split('/')[1]?.replace(/^mpeg$/,'mp3').replace(/^x-/,'').toUpperCase()??extname(path).slice(1).toUpperCase()

async function jpegFileDimensions(path:string,size:number,head:Buffer,signal:AbortSignal){
 let start=0,offset=2
 while(offset+9<=size){
  if(offset+9>start+head.length){
   signal.throwIfAborted()
   start=offset
   head=Buffer.from(await Bun.file(path).slice(start,start+HEADER_BYTES).arrayBuffer())
   if(head.length<9)return
  }
  const at=offset-start
  if(head[at]!==0xff)return
  const marker=head[at+1]
  if(marker===0xff){offset++;continue}
  if(marker===0xda||marker===0xd9)return
  const length=head.readUInt16BE(at+2)
  if(length<2||offset+2+length>size)return
  if(marker>=0xc0&&marker<=0xcf&&![0xc4,0xc8,0xcc].includes(marker)&&length>=7){
   const width=head.readUInt16BE(at+7),height=head.readUInt16BE(at+5)
   return width&&height?{width,height}:undefined
  }
  offset+=2+length
 }
}

async function prepareImage(path:string,name:string,size:number,gateway:boolean,signal:AbortSignal):Promise<PreparedMedia>{
 if(size>MAX_SOURCE_BYTES)throw new MediaDropError(`${name} is ${formatBytes(size)}, over the 64 MiB image source limit`)
 const original=Buffer.from(await Bun.file(path).slice(0,size>CARRIER_LIMIT?HEADER_BYTES:size).arrayBuffer())
 const mime=sniffImage(original)
 const size0=mime==='image/jpeg'&&size>original.length?await jpegFileDimensions(path,size,original,signal):mime&&parseImageDimensions(original,mime)
 if(!mime||!size0)throw new MediaDropError(`${name} is not a supported image`)
 const jpegFirst=jpegFirstPng(original,mime,size0)
 const fitted=fitsImage(size,size0)?{bytes:original,mime}:await fitImage(path,name,mime,signal,jpegFirst)
 const manifest:MediaManifest={v:1,kind:'image',path,name,size,mime,width:size0.width,height:size0.height}
 let display:ImageBlob|undefined
 if((size0.width>MAX_SIDE||size0.height>MAX_SIDE)&&size<=MAX_BLOB_BYTES){
  const bytes=original.length===size?original:Buffer.from(await Bun.file(path).slice(0,size).arrayBuffer())
  display=displayImageBlob(bytes,mime,size0)
 }
 return {bytes:gateway?embedManifest(fitted.bytes,fitted.mime,manifest)??fitted.bytes:fitted.bytes,mime:fitted.mime,
  chip:{kind:'image',name,meta:dims(size0.width,size0.height)??'',path},...(display?{display}:{})}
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

function pasteData(header:string,buf:Buffer,capture?:(body:string)=>void){
 let frames=''
 for(let i=0;i<buf.length;i+=3072){
  const data=header+buf.toString('base64',i,i+3072)
  capture?.(data.slice(CLIPBOARD_OSC.length))
  frames+=data+ST
 }
 return frames
}

const clipboardId=(id?:string)=>id&&id.length<=512?':id='+id:''

export function pasteReply(mime:string,bytes:Uint8Array,id?:string){
 const read=CLIPBOARD_OSC+'type=read:status=',tail=clipboardId(id)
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
 capture?(body:string):void
 expect(image:ImageBlob,chip?:MediaChip,wireMime?:string):void
 pack?(image:ImageBlob):ImageBlob
 toast(text:string,sub?:string):void
 gateway():boolean
 cwd():string|undefined
}
type Transfer={mime:string;bytes:Uint8Array;expect?:{image:ImageBlob;display?:ImageBlob;chip?:MediaChip;pack?:boolean};done:(ok:boolean)=>void}

const packetBody=(frame:string)=>frame.slice(CLIPBOARD_OSC.length,frame.endsWith(ST)?-2:-1)
const packetCost=(frame:string)=>Math.max(128,frame.length)
const excessiveFraming=(headerBytes:number,wireBytes:number,payloadBytes:number)=>headerBytes>MAX_PACKET_HEADER||wireBytes>MAX_FRAMING_BYTES+2*payloadBytes
const payload=(frame:string)=>frame.slice(frame.indexOf(';',CLIPBOARD_OSC.length)+1,frame.endsWith(ST)?-2:-1)
const clipboardMime=(encoded?:string)=>Buffer.from(encoded??'','base64').toString().split(';')[0].trim().toLowerCase()

class ClipboardImage{
 private frames:string[]=[]
 private parts:Buffer[]=[]
 private size=0
 private wireBytes=0
 private reason?:string
 private mime?:string
 private jpegFirst=false
 private dims?:{width:number;height:number}
 private full?:Buffer
 private display?:ImageBlob
 private header=''
 done:string

 constructor(id?:string){
  this.done=CLIPBOARD_OSC+'type=read:status=DONE'+clipboardId(id)+ST
 }

 get started(){return this.wireBytes>0}
 get rejected(){return !!this.reason}

 add(frame:string){
  const headerEnd=frame.indexOf(';',CLIPBOARD_OSC.length)+1
  const data=payload(frame)
  this.size+=Buffer.byteLength(data,'base64')
  this.wireBytes+=packetCost(frame)
  if(this.size>MAX_SOURCE_BYTES)this.reason='Clipboard image exceeds the 64 MiB source limit'
  else if(this.frames.length+this.parts.length>=65536)this.reason='Too many clipboard image packets'
  else if(excessiveFraming(headerEnd,this.wireBytes,this.size))this.reason='Clipboard image packet overhead exceeds the limit'
  if(this.reason){
   this.frames=[];this.parts=[];this.header=''
   return
  }
  if(!this.header)this.header=frame.slice(0,headerEnd)
  if(this.size<=CARRIER_LIMIT)this.frames.push(frame)
  else{
   if(this.frames.length)this.decode()
   this.parts.push(Buffer.from(data,'base64'))
  }
 }

 private decode(){
  for(const frame of this.frames)this.parts.push(Buffer.from(payload(frame),'base64'))
  this.frames=[]
 }

 private head(limit:number){
  const chunks:Buffer[]=[]
  let remaining=limit
  for(let i=0;remaining>0&&i<this.parts.length+this.frames.length;i++){
   const part=this.parts[i]??Buffer.from(payload(this.frames[i]).slice(0,4*Math.ceil(remaining/3)),'base64')
   if(!i&&part.length>=limit)return part.subarray(0,limit)
   chunks.push(part)
   remaining-=part.length
  }
  return Buffer.concat(chunks,Math.min(limit,limit-remaining))
 }

 finish(done:string){
  this.done=done
  if(this.reason||!this.started)return
  let head=this.head(32)
  if(head[0]===0xff||this.size>CARRIER_LIMIT)head=this.head(HEADER_BYTES)
  const mime=sniffImage(head)
  if(!mime){
   this.reason='Clipboard image has an unsupported or invalid header'
   return
  }
  let dims=parseImageDimensions(head,mime),full:Buffer|undefined
  if(this.size<=CARRIER_LIMIT){
   if(!dims&&mime==='image/jpeg'&&this.size>head.length){
    full=this.bytes()
    dims=parseImageDimensions(full,mime)
   }
   if(dims&&fitsImage(this.size,dims))return
   if(full&&this.size<=MAX_BLOB_BYTES)this.full=full
  }
  if(mime==='image/png')this.jpegFirst=!!dims&&jpegFirstPng(head,mime,dims)
  this.mime=mime
  this.dims=dims
 }

 get resize(){return !!this.mime}

 private bytes(){
  return Buffer.concat(this.parts.length?this.parts:this.frames.map(frame=>Buffer.from(payload(frame),'base64')))
 }

 forward(host:MediaDropHost,fitted?:{bytes:Buffer;mime:string}){
  if(this.reason){
   host.toast(this.reason,'Clipboard image')
   return this.done
  }
  if(host.pack){
   const bytes=fitted?.bytes??this.bytes(),mime=fitted?(sniffImage(bytes)??fitted.mime):sniffImage(bytes)
   const image=mime&&imageBlob(bytes,mime)
   if(image){
    const packed=host.pack(image)
    host.capture?.('type=read:status=ERROR')
    const shown=fitted?this.display??image:image
    if(shown!==image)linkDisplayTransport(shown,image)
    if(packed!==image){
     host.expect(shown,undefined,packed.mime)
     return pasteData(this.header,Buffer.from(packed.bytes.buffer,packed.bytes.byteOffset,packed.bytes.byteLength))+this.done
    }
    host.expect(shown,undefined,image.mime)
    return (fitted?pasteData(this.header,fitted.bytes):this.frames.join(''))+this.done
   }
  }
  let data=''
  if(fitted)data=pasteData(this.header,fitted.bytes,host.capture)
  else{
   if(host.capture)for(const frame of this.frames)host.capture(packetBody(frame))
   data=this.frames.join('')
  }
  host.capture?.(packetBody(this.done))
  return data+this.done
 }

 async fit(signal:AbortSignal){
  const mime=this.mime!
  let bytes=this.full
  this.full=undefined
  if(bytes)this.frames=[]
  else{
   this.decode()
   const known=this.dims
   if(this.size<=MAX_BLOB_BYTES&&(!known||known.width>MAX_SIDE||known.height>MAX_SIDE)){
    bytes=this.bytes()
    this.parts=[]
   }
  }
  if(bytes){
   const sniffed=sniffImage(bytes)
   const dims=sniffed&&parseImageDimensions(bytes,sniffed)
   if(dims&&(dims.width>MAX_SIDE||dims.height>MAX_SIDE))this.display=displayImageBlob(bytes,sniffed,dims)
  }
  return withTempDir('tern-orch-clipboard-',async dir=>{
   const path=join(dir,'clipboard.'+mime.split('/')[1])
   await writeFile(path,bytes??this.parts,{signal})
   this.parts=[]
   return fitImage(path,'Clipboard image',mime,signal,this.jpegFirst)
  })
 }
}

function submissionKey(data:string){
 const keys=/\x1b?[\r\n\x11]|\x1bOM|\x1b\[(?:13;\d+;\d+;1;\d+;\d+_|0*(13|57414|81|113)(?::[\d:]*)?(?:;([\d:]*)(?:;[\d:;]*)?)?u|27;(\d+);(13|81|113)~)/g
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
 private wireBytes=0
 private passthrough=false
 private clipboard?:ClipboardImage
 private clipboardTimer?:ReturnType<typeof setTimeout>
 private discardClipboard:false|'all'|'data'=false
 private resizing=false
 private queue:(DropTarget|ClipboardImage|string)[]=[]
 private current?:Transfer
 private running=false
 private generation=0
 private abort=new AbortController()

 constructor(private host:MediaDropHost,private options:{clipboardTimeoutMs?:number}={}){}

 private beginClipboard(id?:string){
  const image=new ClipboardImage(id)
  this.queue.push(image)
  this.clipboard=image
  this.clipboardTimer=setTimeout(()=>{
   if(this.clipboard!==image)return
   this.cancelClipboard()
   this.host.toast('Clipboard image transfer timed out','Clipboard image')
  },this.options.clipboardTimeoutMs??READ_TIMEOUT_MS)
  this.clipboardTimer.unref()
  return image
 }

 private clearClipboard(){
  clearTimeout(this.clipboardTimer)
  this.clipboardTimer=undefined
  this.clipboard=undefined
 }

 cancelClipboard(){
  const image=this.clipboard
  if(!image)return
  this.clearClipboard()
  this.discardClipboard='all'
  this.queue[this.queue.indexOf(image)]=image.done
  void this.run()
 }

 private release(){
  const held=this.held.join('')
  this.held=[];this.text={};this.size=this.wireBytes=0
  return held
 }

 private clipboardReply(data:string){
  if(!data)return ''
  return this.resizing||this.queue.some(item=>typeof item==='string')?this.ordered(data):data
 }

 host5522(body:string,frame:string):string{
  if(!body.startsWith('type=read:'))return frame
  const end=body.indexOf(';'),attrs=attributes(end<0?body:body.slice(0,end))
  if(attrs.status==='OK'){
   this.cancelClipboard()
   this.discardClipboard=this.passthrough=false
   const reply=this.clipboardReply(this.release()+frame)
   if(attrs.pw===undefined&&(!attrs.mime||clipboardMime(attrs.mime).startsWith('image/')))this.beginClipboard(attrs.id)
   return reply
  }
  return this.clipboardReply(this.readReply(attrs,body,end,frame))
 }

 private readReply(attrs:Record<string,string>,body:string,end:number,frame:string){
  if(this.discardClipboard){
   if(attrs.status==='DATA')return ''
   const reply=this.discardClipboard==='data'?frame:''
   this.discardClipboard=false
   return reply
  }
  if(attrs.pw!==undefined)return frame
  if(this.clipboard&&attrs.status!=='DATA'){
   const image=this.clipboard
   this.clearClipboard()
   if(attrs.status!=='DONE'){
    if(!this.running&&this.queue.length===1){
     this.queue.shift()
     return frame
    }
    this.queue[this.queue.indexOf(image)]=frame
    void this.run()
    return ''
   }
   image.finish(frame)
   if(!this.running&&this.queue.length===1&&!image.resize){
    this.queue.shift()
    return image.forward(this.host)
   }
   void this.run()
   return ''
  }
  if(attrs.status==='DATA'){
   if(this.clipboard?.rejected)return ''
   if(this.passthrough)return frame
   const mime=clipboardMime(attrs.mime)
   if(!this.held.length&&mime.startsWith('image/')&&end>=0&&end<body.length-1){
    const image=this.clipboard??this.beginClipboard(attrs.id)
    image.add(frame)
    this.clipboardTimer?.refresh()
    return ''
   }
   if(this.clipboard?.started)return ''
   if(this.clipboard){
    this.queue.splice(this.queue.indexOf(this.clipboard),1)
    this.clearClipboard()
    if(this.queue.length)void this.run()
   }
   const text=TEXT_MIMES.has(mime)
   if(this.nativeMedia&&(!text||end<0||this.held.length>0&&!this.text[mime])){
    this.passthrough=true
    return this.release()+frame
   }
   if(!this.held.length&&!text)return frame
   const data=text&&end>=0?body.slice(end+1):undefined
   if(data)this.size+=Buffer.byteLength(data,'base64')
   this.wireBytes+=packetCost(frame)
   if(excessiveFraming(CLIPBOARD_OSC.length+(end<0?body.length:end+1),this.wireBytes,this.size)){
    this.release()
    this.discardClipboard='data'
    this.host.toast('Clipboard text packet overhead exceeds the limit')
    return ''
   }
   if(this.size>MAX_DROP_TEXT){this.passthrough=true;return this.release()+frame}
   this.held.push(frame)
   if(data)(this.text[mime]??=[]).push(Buffer.from(data,'base64'))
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

 get pending(){return this.running||!!this.clipboard}

 ordered(data:string,_submit=false){
  if(!this.pending||!data)return data
  this.queue.push(data)
  return ''
 }

 keys(data:string,discard=false):string{
  if(discard){
   const key=submissionKey(data)
   return key?.index===0?data.slice(key[0].length):data
  }
  if(!this.pending)return data
  const replies=data.match(/^(?:\x1b\[[?>=][0-9;:]*c)+/)?.[0]??''
  return replies+this.ordered(data.slice(replies.length))
 }

 private startPrepare(item:DropTarget){
  const promise=prepareMedia(item.path,item.kind,{gateway:this.host.gateway(),signal:this.abort.signal})
  promise.catch(()=>{})
  return promise
 }

 private async run(){
  if(this.running)return
  this.running=true
  const generation=this.generation
  let prefetched:{item:DropTarget;promise:Promise<PreparedMedia>}|undefined
  try{
   while(this.queue.length&&generation===this.generation){
    if(this.queue[0]===this.clipboard)return
    const item=this.queue.shift()!
    if(typeof item==='string'){
     this.host.writeChild(item)
     continue
    }
    if(item instanceof ClipboardImage){
     this.resizing=item.resize
     try{
      const result=item.resize?await item.fit(AbortSignal.any([this.abort.signal,AbortSignal.timeout(MEDIA_TIMEOUT_MS)])):undefined
      if(generation!==this.generation)return
      this.host.writeChild(item.forward(this.host,result))
     }catch(error){
      if(generation!==this.generation)return
      this.host.writeChild(item.done)
      this.host.toast(error instanceof Error?error.message:String(error),'Clipboard image')
     }finally{if(generation===this.generation)this.resizing=false}
     continue
    }
    let reason='The composer did not accept the attachment'
    try{
     const ready=prefetched?.item===item?prefetched.promise:undefined
     if(ready)prefetched=undefined
     const preparing=ready??this.startPrepare(item)
     const next=this.queue[0]
     if(item.kind==='image'&&next&&typeof next!=='string'&&!(next instanceof ClipboardImage)&&next.kind==='image')prefetched={item:next,promise:this.startPrepare(next)}
     const prepared=await preparing
     if(generation!==this.generation)return
     const image=imageBlob(prepared.bytes,prepared.mime)
     if(await this.transfer(prepared.mime,prepared.bytes,image&&{image,display:prepared.display,chip:prepared.chip,pack:item.kind==='image'}))continue
    }catch(error){reason=error instanceof Error?error.message:String(error)}
    if(generation!==this.generation)return
    const fallback=item.kind==='image'?`[Image not attached] ${pathToFileURL(item.path).href}`:item.raw
    await this.transfer('text/plain',Buffer.from(fallback+' ','utf8'))
    if(generation!==this.generation)return
    this.host.toast(reason,item.name)
   }
  }finally{if(generation===this.generation)this.running=false}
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
  let bytes=current.bytes,wireMime:string|undefined
  if(current.expect){
   const {image,display,chip,pack}=current.expect
   if(pack&&this.host.pack){
    const packed=this.host.pack(image)
    if(packed!==image){bytes=packed.bytes;wireMime=packed.mime}
   }
   if(display&&display!==image)linkDisplayTransport(display,image)
   this.host.expect(display??image,chip,wireMime??(display&&display!==image?image.mime:undefined))
  }
  this.host.writeChild(pasteReply(current.mime,bytes,frame.match(/:id=([A-Za-z0-9_+.-]+)/)?.[1]))
  current.done(true)
 }

 reset(){
  this.generation++
  this.abort.abort()
  this.abort=new AbortController()
  this.queue=[];this.running=this.resizing=false
  if(this.clipboard)this.discardClipboard='all'
  this.clearClipboard()
  this.release();this.passthrough=false
  const current=this.current
  this.current=undefined
  current?.done(false)
 }
}
