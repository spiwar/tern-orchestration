import {afterAll,afterEach,describe,expect,test,vi} from 'bun:test'
import {inflateSync} from 'node:zlib'
import {embedManifest,extractManifest,type MediaManifest} from '../src/media-attachments'
import {foregroundJobs} from '../src/background-jobs'
import {ImageRelay,RELAY_MIN_BYTES,announceImageRelay,isRelayImage,restoreImage} from '../src/image-relay'
import {imageBlob,parseImageDimensions,type ImageBlob} from '../src/read-image-preview'

const servers:{stop(closeActiveConnections?:boolean):unknown}[]=[]
const savedSink=process.env.TERN_ORCH_JOB_SINK
delete process.env.TERN_ORCH_JOB_SINK
afterEach(()=>{for(const server of servers.splice(0))server.stop(true)})
afterAll(()=>{if(savedSink===undefined)delete process.env.TERN_ORCH_JOB_SINK;else process.env.TERN_ORCH_JOB_SINK=savedSink})

function pngPixels(bytes:Uint8Array){
 const buf=Buffer.from(bytes)
 let idat:Buffer|undefined
 for(let at=8;at<buf.length;){
  const length=buf.readUInt32BE(at),type=buf.toString('latin1',at+4,at+8)
  if(type==='IDAT')idat=Buffer.concat([idat??Buffer.alloc(0),buf.subarray(at+8,at+8+length)])
  at+=12+length
 }
 if(!idat)throw new Error('missing IDAT')
 return inflateSync(idat)
}

function pngBytes(width:number,height:number,size=33){
 const buf=Buffer.alloc(Math.max(33,size))
 Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).copy(buf,0)
 buf.writeUInt32BE(13,8)
 buf.write('IHDR',12,'ascii')
 buf.writeUInt32BE(width,16)
 buf.writeUInt32BE(height,20)
 buf[24]=8;buf[25]=2
 for(let i=33;i<buf.length;i++)buf[i]=i%251
 return new Uint8Array(buf)
}

function blob(size=RELAY_MIN_BYTES,width=8,height=8){
 const image=imageBlob(pngBytes(width,height,size),'image/png')
 if(!image)throw new Error('expected image blob')
 return image
}

function blockOf(image:ImageBlob){
 return {type:'image',data:Buffer.from(image.bytes).toString('base64'),mimeType:image.mime}
}

function refOf(token:Uint8Array){
 const bytes=Buffer.from(token.buffer,token.byteOffset,token.byteLength)
 const marker=Buffer.from('tern-relay-image-v1\0','latin1')
 const at=bytes.indexOf(marker)
 if(at<0)throw new Error('missing relay marker')
 return bytes.toString('latin1',at+marker.length,at+marker.length+32)
}

async function startSink(relay:ImageRelay,wrap?:()=>Response|undefined){
 const secret=crypto.randomUUID()
 const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(request){
  const url=new URL(request.url)
  if(url.pathname!==`/${secret}/image`)return new Response(null,{status:404})
  const intercepted=wrap?.()
  if(intercepted)return intercepted
  return relay.handle(request)
 }})
 servers.push(server)
 return {server,sink:`http://127.0.0.1:${server.port}/${secret}`}
}

async function postImage(sink:string,body:unknown){
 return fetch(sink+'/image',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})
}

describe('image relay tokens',()=>{
 test('carrier is a tiny valid PNG with an unmistakable prefix',()=>{
  const relay=new ImageRelay()
  relay.select('s')
  const original=blob()
  const carrier=relay.pack(original)
  expect(carrier).not.toBe(original)
  expect(carrier.mime).toBe('image/png')
  expect(carrier.bytes.byteLength).toBeLessThan(1024)
  expect(parseImageDimensions(carrier.bytes,'image/png')).toEqual({width:1,height:1})
  expect(imageBlob(carrier.bytes,'image/png')?.id).toBe(carrier.id)
  expect(pngPixels(carrier.bytes)).toEqual(Buffer.from([0,0x80,0x80,0x80]))
  const data=Buffer.from(carrier.bytes).toString('base64')
  expect(isRelayImage(data)).toBe(true)
  expect(isRelayImage(Buffer.from(original.bytes).toString('base64'))).toBe(false)
  expect(isRelayImage('iVBORw0KGgo'+'A'.repeat(120))).toBe(false)
  expect(isRelayImage('')).toBe(false)
  expect(relay.original(carrier.id)).toBe(original)
  expect(relay.original(original.id)).toBeUndefined()
  expect(relay.originalById(original.id)).toBe(original)
  expect(relay.originalById(carrier.id)).toBeUndefined()
  expect(original.bytes.byteLength).toBe(RELAY_MIN_BYTES)
 })

 test('small images, unbound sessions and disabled relays stay on the original object',()=>{
  const small=blob(RELAY_MIN_BYTES-1,4,4)
  const relay=new ImageRelay()
  expect(relay.pack(small)).toBe(small)
  relay.select('s')
  expect(relay.pack(small)).toBe(small)
  const disabled=new ImageRelay({enabled:false})
  disabled.select('s')
  const large=blob()
  expect(disabled.pack(large)).toBe(large)
  expect(disabled.original(disabled.pack(large).id)).toBeUndefined()
 })

 test('restore rejects forged and truncated tokens before fetching',async()=>{
  const relay=new ImageRelay()
  relay.select('s')
  const carrier=relay.pack(blob())
  const data=Buffer.from(carrier.bytes).toString('base64')
  const forged=data.slice(0,-3)+(data.at(-3)==='A'?'B':'A')+'=='
  expect(isRelayImage(forged)).toBe(true)
  await expect(restoreImage({type:'image',data:forged,mimeType:'image/png'},'s','http://127.0.0.1:1/'+crypto.randomUUID())).rejects.toThrow()
  expect(isRelayImage(data.slice(0,100))).toBe(true)
  await expect(restoreImage({type:'image',data:data.slice(0,100),mimeType:'image/png'},'s','http://127.0.0.1:1/'+crypto.randomUUID())).rejects.toThrow()
  await expect(restoreImage({type:'image',data:data,mimeType:'image/png'},'s','http://evil.example:80/'+crypto.randomUUID())).rejects.toThrow()
  await expect(restoreImage({type:'image',data:data,mimeType:'image/png'},'s','')).rejects.toThrow()
 })

 test('non-relay blocks are returned unchanged',async()=>{
  const block={type:'image',data:'AAAA',mimeType:'image/png'}
  expect(await restoreImage(block,'s',undefined)).toBe(block)
  const text={type:'text',data:block.data,mimeType:'text/plain'}
  expect(await restoreImage(text,'s',undefined)).toBe(text)
 })
})

describe('image relay recovery',()=>{
 test('restores exact prepared bytes including an existing manifest',async()=>{
  const relay=new ImageRelay()
  relay.select('session-a')
  const manifest:MediaManifest={v:1,kind:'image',path:'deleted-original.png',name:'shot.png',mime:'image/png',width:4,height:4}
  const base=Buffer.from(pngBytes(4,4,70*1024))
  const prepared=embedManifest(base,'image/png',manifest)!
  const original=imageBlob(prepared,'image/png')!
  const carrier=relay.pack(original)
  expect(carrier).not.toBe(original)
  const {sink}=await startSink(relay)
  const restored=await restoreImage(blockOf(carrier),'session-a',sink)
  expect(restored.type).toBe('image')
  expect(restored.mimeType).toBe('image/png')
  const restoredBytes=Buffer.from(restored.data,'base64')
  expect(restoredBytes.equals(prepared)).toBe(true)
  const extracted=extractManifest(restoredBytes,'image/png')
  expect(extracted?.manifest).toEqual(manifest)
  expect(extracted?.original.equals(base)).toBe(true)
 })

 test('handle serves exact bytes and mime over the authenticated local route',async()=>{
  const relay=new ImageRelay()
  relay.select('session-a')
  const original=blob(RELAY_MIN_BYTES+7,12,10)
  const carrier=relay.pack(original)
  const {sink}=await startSink(relay)
  const response=await postImage(sink,{sessionId:'session-a',ref:refOf(carrier.bytes)})
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toBe(original.mime)
  expect(Buffer.from(await response.arrayBuffer()).equals(Buffer.from(original.bytes))).toBe(true)
  const wrongSession=await postImage(sink,{sessionId:'session-b',ref:refOf(carrier.bytes)})
  expect(wrongSession.status).toBe(404)
  const forged=await postImage(sink,{sessionId:'session-a',ref:'0'.repeat(32)})
  expect(forged.status).toBe(404)
  const malformed=await postImage(sink,{sessionId:'session-a'})
  expect(malformed.status).toBe(400)
 })

 test('cross-session access and close invalidate stored refs',async()=>{
  const relay=new ImageRelay()
  relay.select('session-a')
  const original=blob()
  const carrier=relay.pack(original)
  const {sink}=await startSink(relay)
  relay.select('session-b')
  expect(relay.original(carrier.id)).toBeUndefined()
  await expect(restoreImage(blockOf(carrier),'session-b',sink)).rejects.toThrow()
  relay.select('session-a')
  expect(relay.original(carrier.id)).toBeUndefined()
  const fresh=relay.pack(original)
  expect(fresh).not.toBe(original)
  relay.close()
  expect(relay.original(fresh.id)).toBeUndefined()
  expect(relay.pack(original)).toBe(original)
  await expect(restoreImage(blockOf(fresh),'session-a',sink)).rejects.toThrow()
 })

 test('provider-independent restore fetches only the local sink with bounded retries',async()=>{
  const relay=new ImageRelay()
  relay.select('session-a')
  const original=blob(RELAY_MIN_BYTES+11,16,9)
  const carrier=relay.pack(original)
  let attempts=0
  const {sink}=await startSink(relay,()=>{
   attempts++
   return attempts<3?new Response(null,{status:503}):undefined
  })
  const restored=await restoreImage(blockOf(carrier),'session-a',sink)
  expect(attempts).toBe(3)
  expect(restored.mimeType).toBe(original.mime)
  expect(Buffer.from(restored.data,'base64').equals(Buffer.from(original.bytes))).toBe(true)
 })

 test('retry count is bounded and failures throw',async()=>{
  const relay=new ImageRelay()
  relay.select('session-a')
  const carrier=relay.pack(blob())
  let attempts=0
  const {sink}=await startSink(relay,()=>{
   attempts++
   return new Response(null,{status:500})
  })
  await expect(restoreImage(blockOf(carrier),'session-a',sink)).rejects.toThrow()
  expect(attempts).toBe(3)
 })

 test('restore fails on missing ref and invalid sink',async()=>{
  const relay=new ImageRelay()
  relay.select('session-a')
  const carrier=relay.pack(blob())
  const other=new ImageRelay()
  other.select('session-a')
  const {sink}=await startSink(other)
  await expect(restoreImage(blockOf(carrier),'session-a',sink)).rejects.toThrow()
  await expect(restoreImage(blockOf(carrier),'session-a','not-a-sink')).rejects.toThrow()
  await expect(restoreImage(blockOf(carrier),'session-a',undefined)).rejects.toThrow()
 })
})

describe('image relay limits and handshake',()=>{
 test('saturation falls back to original transport without evicting active images',()=>{
  const relay=new ImageRelay({maxBytes:150*1024,graceMs:20})
  relay.select('session-a')
  const first=blob(100*1024,8,8)
  const second=blob(100*1024+3,8,8)
  const firstCarrier=relay.pack(first)
  expect(firstCarrier).not.toBe(first)
  expect(relay.pack(second)).toBe(second)
  expect(relay.original(firstCarrier.id)).toBe(first)
  const huge=blob(151*1024,8,8)
  relay.release(first.id)
  expect(relay.pack(huge)).toBe(huge)
 })

 test('released refs keep a grace window, still count against budget, then reclaim',()=>{
  vi.useFakeTimers()
  try{
   const relay=new ImageRelay({maxBytes:150*1024,graceMs:20})
   relay.select('session-a')
   const first=blob(100*1024,8,8)
   const second=blob(100*1024+1,8,8)
   const firstCarrier=relay.pack(first)
   relay.release(first.id)
   expect(relay.original(firstCarrier.id)).toBe(first)
   expect(relay.pack(second)).toBe(second)
   vi.advanceTimersByTime(21)
   expect(relay.original(firstCarrier.id)).toBeUndefined()
   const secondCarrier=relay.pack(second)
   expect(secondCarrier).not.toBe(second)
   expect(relay.original(secondCarrier.id)).toBe(second)
  }finally{vi.useRealTimers()}
 })

 test('repacking during grace cancels retirement and reuses the carrier',()=>{
  vi.useFakeTimers()
  try{
   const relay=new ImageRelay({maxBytes:150*1024,graceMs:20})
   relay.select('session-a')
   const original=blob(100*1024,8,8)
   const carrier=relay.pack(original)
   relay.release(original.id)
   expect(relay.pack(original)).toBe(carrier)
   vi.advanceTimersByTime(21)
   expect(relay.original(carrier.id)).toBe(original)
  }finally{vi.useRealTimers()}
 })

 test('handle enforces POST, local host, no origin and gates ready handshake',async()=>{
  const relay=new ImageRelay({enabled:false})
  relay.select('session-a')
  const original=blob()
  expect(relay.pack(original)).toBe(original)
  const url='http://127.0.0.1:4567/image'
  const local={host:'127.0.0.1:4567'}
  expect((await relay.handle(new Request(url,{method:'GET'}))).status).toBe(405)
  expect((await relay.handle(new Request('http://evil.example/image',{method:'POST',headers:{host:'evil.example'},body:'{}'}))).status).toBe(403)
  expect((await relay.handle(new Request(url,{method:'POST',headers:{...local,origin:'http://127.0.0.1:4567'},body:'{}'}))).status).toBe(403)
  expect((await relay.handle(new Request(url,{method:'POST',headers:local,body:'not-json'}))).status).toBe(400)
  expect((await relay.handle(new Request(url,{method:'POST',headers:{...local,'content-type':'application/json'},body:JSON.stringify({ready:true})}))).status).toBe(204)
  const carrier=relay.pack(original)
  expect(carrier).not.toBe(original)
 })

 test('foregroundJobs exposes a disabled relay enabled by announceImageRelay',async()=>{
  const env:NodeJS.ProcessEnv={}
  const jobs=foregroundJobs(env,()=>{})
  const original=blob(RELAY_MIN_BYTES+5,10,10)
  try{
   expect(jobs.images).toBeInstanceOf(ImageRelay)
   jobs.images.select('session-a')
   expect(jobs.images.pack(original)).toBe(original)
   await announceImageRelay(env.TERN_ORCH_JOB_SINK)
   const carrier=jobs.images.pack(original)
   expect(carrier).not.toBe(original)
   const restored=await restoreImage(blockOf(carrier),'session-a',env.TERN_ORCH_JOB_SINK)
   expect(restored.mimeType).toBe(original.mime)
   expect(Buffer.from(restored.data,'base64').equals(Buffer.from(original.bytes))).toBe(true)
   const get=await fetch(env.TERN_ORCH_JOB_SINK!+'/image',{method:'GET'})
   expect(get.status).toBe(405)
  }finally{
   jobs.close()
  }
  expect(jobs.images.pack(original)).toBe(original)
 })

 test('announceImageRelay never throws for missing, invalid or silent sinks',async()=>{
  await expect(announceImageRelay(undefined)).resolves.toBeUndefined()
  await expect(announceImageRelay('')).resolves.toBeUndefined()
  await expect(announceImageRelay('http://127.0.0.1:1/'+crypto.randomUUID())).resolves.toBeUndefined()
  const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){return new Response(null,{status:404})}})
  servers.push(server)
  await expect(announceImageRelay(`http://127.0.0.1:${server.port}/${crypto.randomUUID()}`)).resolves.toBeUndefined()
 })
})
