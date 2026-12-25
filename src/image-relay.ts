import {createHash} from 'node:crypto'
import {crc32,pngChunk} from './png'
import type {ImageBlob} from './read-image-preview'

export const RELAY_MIN_BYTES=64*1024
export const RELAY_MAX_BYTES=64*1024*1024
export const RELAY_GRACE_MS=30_000
export interface ImageRelayOptions{enabled?:boolean;maxBytes?:number;graceMs?:number}
export type RelayImageBlock={type:string;data:string;mimeType:string}

const PNG_SIGNATURE=Buffer.from('89504e470d0a1a0a','hex')
const IHDR=Buffer.from([0,0,0,1,0,0,0,1,8,2,0,0,0])
const IDAT=Buffer.from('789c63686868000003040181','hex')
const KEYWORD='tern-relay-image-v1'
const KEYWORD_DATA=Buffer.from(KEYWORD+'\0','latin1')
const REF_OFFSET=41+KEYWORD_DATA.length
const REF_LENGTH=32
const CRC_OFFSET=REF_OFFSET+REF_LENGTH
const TAIL=Buffer.concat([pngChunk('IDAT',IDAT),pngChunk('IEND',Buffer.alloc(0))])
const TOKEN_LENGTH=CRC_OFFSET+4+TAIL.length
const TEMPLATE=Buffer.concat([
 PNG_SIGNATURE,
 pngChunk('IHDR',IHDR),
 pngChunk('tEXt',Buffer.concat([KEYWORD_DATA,Buffer.alloc(REF_LENGTH,48)])),
 TAIL,
])
const TOKEN_PREFIX=TEMPLATE.subarray(0,REF_OFFSET-1).toString('base64')
const TOKEN_BASE64_LENGTH=TEMPLATE.toString('base64').length
const SINK_PATTERN=/^http:\/\/127\.0\.0\.1:(\d{1,5})\/[a-f0-9-]{36}$/
const RELAY_ATTEMPTS=3
const RELAY_RETRY_MS=25
const RELAY_TIMEOUT_MS=5000
const ANNOUNCE_TIMEOUT_MS=500

function tokenFor(ref:string){
 const token=Buffer.from(TEMPLATE)
 Buffer.from(ref,'latin1').copy(token,REF_OFFSET)
 token.writeUInt32BE(crc32(token.subarray(37,CRC_OFFSET)),CRC_OFFSET)
 return token
}

function parseToken(data:string){
 if(data.length!==TOKEN_BASE64_LENGTH||!/^[A-Za-z0-9+/]+={0,2}$/.test(data))throw new Error('Invalid image relay token')
 const token=Buffer.from(data,'base64')
 if(token.length!==TOKEN_LENGTH||token.toString('base64')!==data)throw new Error('Invalid image relay token')
 if(token[REF_OFFSET-1]!==0||!token.subarray(0,REF_OFFSET-1).equals(TEMPLATE.subarray(0,REF_OFFSET-1)))throw new Error('Invalid image relay token')
 const ref=token.toString('latin1',REF_OFFSET,CRC_OFFSET)
 if(!/^[0-9a-f]{32}$/.test(ref))throw new Error('Invalid image relay token')
 if(token.readUInt32BE(CRC_OFFSET)!==crc32(token.subarray(37,CRC_OFFSET)))throw new Error('Invalid image relay token')
 if(!token.subarray(CRC_OFFSET+4).equals(TEMPLATE.subarray(CRC_OFFSET+4)))throw new Error('Invalid image relay token')
 return ref
}

export function isRelayImage(data:string){
 return typeof data==='string'&&data.startsWith(TOKEN_PREFIX)
}

function sinkBase(sink:string|undefined){
 const value=sink??process.env.TERN_ORCH_JOB_SINK
 const match=value?SINK_PATTERN.exec(value):null
 if(!match)return
 const port=Number(match[1])
 return port>0&&port<=65535?value:undefined
}

const delay=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms))

async function postSink(base:string,body:unknown,attempts:number,timeoutMs:number){
 let last:unknown
 for(let attempt=0;attempt<attempts;attempt++){
  try{
   const response=await fetch(base+'/image',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(timeoutMs)})
   if(response.status>=500&&attempt<attempts-1){
    try{await response.body?.cancel()}catch{}
    await delay(RELAY_RETRY_MS)
    continue
   }
   return response
  }catch(error){
   last=error
   if(attempt<attempts-1)await delay(RELAY_RETRY_MS)
  }
 }
 throw last instanceof Error?last:new Error('Image relay unavailable')
}

export async function announceImageRelay(sink:string|undefined):Promise<void>{
 const base=sinkBase(sink)
 if(!base)return
 try{
  const response=await postSink(base,{ready:true},1,ANNOUNCE_TIMEOUT_MS)
  try{await response.body?.cancel()}catch{}
 }catch{}
}

export async function restoreImage(block:RelayImageBlock,sessionId:string,sink:string|undefined):Promise<RelayImageBlock>{
 if(block.type!=='image'||!isRelayImage(block.data))return block
 const ref=parseToken(block.data)
 if(!sessionId)throw new Error('Image relay requires a session')
 const base=sinkBase(sink)
 if(!base)throw new Error('Image relay sink unavailable')
 const response=await postSink(base,{sessionId,ref},RELAY_ATTEMPTS,RELAY_TIMEOUT_MS)
 if(response.status!==200){
  try{await response.body?.cancel()}catch{}
  throw new Error('Image relay unavailable: '+response.status)
 }
 const bytes=Buffer.from(await response.arrayBuffer())
 const mime=response.headers.get('content-type')?.split(';',1)[0].trim()||block.mimeType
 return {type:block.type,data:bytes.toString('base64'),mimeType:mime}
}

type Entry={ref:string;sessionId:string;original:ImageBlob;carrier:ImageBlob;size:number;timer?:ReturnType<typeof setTimeout>}

export class ImageRelay{
 private enabled:boolean
 private active?:string
 private closed=false
 private usedBytes=0
 private readonly entries=new Map<string,Entry>()
 private readonly byOriginal=new Map<string,Entry>()
 private readonly byCarrier=new Map<string,Entry>()

 constructor(private readonly options:ImageRelayOptions={}){
  this.enabled=options.enabled??true
 }

 select(sessionId?:string){
  if(this.active===sessionId)return
  this.active=sessionId
  this.clear()
 }

 original(carrierBlobId:string){
  return this.byCarrier.get(carrierBlobId)?.original
 }

 originalById(id:string):ImageBlob|undefined{
  return this.byOriginal.get(id)?.original
 }

 release(originalId:string){
  const entry=this.byOriginal.get(originalId)
  if(!entry||entry.timer||this.closed)return
  entry.timer=setTimeout(()=>{entry.timer=undefined;this.remove(entry)},this.options.graceMs??RELAY_GRACE_MS)
  entry.timer.unref?.()
 }

 close(){
  this.closed=true
  this.clear()
 }

 pack(image:ImageBlob){
  if(!this.enabled||this.closed||!this.active)return image
  if(image.bytes.byteLength<RELAY_MIN_BYTES)return image
  const current=this.byOriginal.get(image.id)
  if(current){
   if(current.timer){clearTimeout(current.timer);current.timer=undefined}
   return current.carrier
  }
  const size=image.bytes.byteLength,limit=this.options.maxBytes??RELAY_MAX_BYTES
  if(size>limit||this.usedBytes+size>limit)return image
  const ref=crypto.randomUUID().replaceAll('-','')
  const bytes=tokenFor(ref)
  const carrier:ImageBlob={id:createHash('sha256').update(bytes).digest('hex'),mime:'image/png',bytes,width:1,height:1}
  const entry:Entry={ref,sessionId:this.active,original:image,carrier,size}
  this.entries.set(ref,entry)
  this.byOriginal.set(image.id,entry)
  this.byCarrier.set(carrier.id,entry)
  this.usedBytes+=size
  return carrier
 }

 async handle(request:Request):Promise<Response>{
  if(request.method!=='POST')return new Response(null,{status:405,headers:{Allow:'POST'}})
  const host=request.headers.get('host')?.toLowerCase()
  if(!host||!/^(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(host)||request.headers.has('origin'))return new Response(null,{status:403})
  if(this.closed)return new Response(null,{status:404})
  let body:any
  try{body=await request.json()}catch{return new Response(null,{status:400})}
  if(body&&typeof body==='object'&&body.ready===true){
   this.enabled=true
   return new Response(null,{status:204})
  }
  const sessionId=body?.sessionId,ref=body?.ref
  if(typeof sessionId!=='string'||!sessionId||typeof ref!=='string'||!ref)return new Response(null,{status:400})
  if(!this.active||sessionId!==this.active)return new Response(null,{status:404})
  const entry=this.entries.get(ref)
  if(!entry||entry.sessionId!==sessionId)return new Response(null,{status:404})
  const {bytes}=entry.original
  return new Response(Buffer.from(bytes.buffer as ArrayBuffer,bytes.byteOffset,bytes.byteLength),{status:200,headers:{'content-type':entry.original.mime,'cache-control':'no-store'}})
 }

 private clear(){
  for(const entry of [...this.entries.values()])this.remove(entry)
 }

 private remove(entry:Entry){
  if(this.entries.get(entry.ref)!==entry)return
  if(entry.timer){clearTimeout(entry.timer);entry.timer=undefined}
  this.entries.delete(entry.ref)
  this.byCarrier.delete(entry.carrier.id)
  if(this.byOriginal.get(entry.original.id)===entry)this.byOriginal.delete(entry.original.id)
  this.usedBytes-=entry.size
 }
}
