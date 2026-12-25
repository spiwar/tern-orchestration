import {afterEach,expect,test} from 'bun:test'
import {createHash} from 'node:crypto'
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {TspProxy,apc} from '../src/tsp-proxy'
import {ImageRelay,restoreImage} from '../src/image-relay'
import {encodePng} from '../src/composer-media-drop'
import {extractManifest} from '../src/media-attachments'
import {MAX_BLOB_BYTES,parseImageDimensions} from '../src/read-image-preview'

const st='\x1b\\',bel='\x07',chips='dock.composer.chips'
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex')
const b64=(s:string)=>Buffer.from(s).toString('base64')
const osc=(body:string,end=st)=>'\x1b]5522;'+body+end
const read=(body:string,end=st)=>osc('type=read:status='+body,end)
const host=(j:object,end=st)=>'\x1b]877;tsp;'+('r'in j?'r;':'e;')+JSON.stringify(j)+end
const quote=(path:string)=>"'"+path.replaceAll("'","'\\''")+"'"
const pwOf=(event:string)=>event.match(/type=read:status=OK:pw=([^\x1b]+)\x1b\\/)?.[1]
const childRead=(pw:string,mime:string)=>osc('type=read:pw='+pw+':name='+b64('Paste event')+';'+b64(mime))
const replyData=(wire:string)=>Buffer.concat([...wire.matchAll(/status=DATA[^;\x1b\x07]*;([A-Za-z0-9+/=]+)/g)].map(m=>Buffer.from(m[1],'base64')))
const blobFrames=(frames:string[])=>Buffer.from([...frames.join('').matchAll(/\x1b_tsp;b;([^\x1b]*)\x1b\\/g)].map(m=>m[1].slice(m[1].lastIndexOf(';')+1)).join(''),'base64')

const originalDir=process.env.TERN_BLOB_DIR
let dir:string|undefined
afterEach(()=>{
 if(originalDir===undefined)delete process.env.TERN_BLOB_DIR
 else process.env.TERN_BLOB_DIR=originalDir
 if(dir){rmSync(dir,{recursive:true,force:true,maxRetries:5});dir=undefined}
})

function recorder(){
 const items:string[]=[]
 const waiters:{check:()=>boolean;resolve:()=>void}[]=[]
 const push=(value:string)=>{
  items.push(value)
  for(let i=waiters.length-1;i>=0;i--)if(waiters[i].check()){waiters[i].resolve();waiters.splice(i,1)}
 }
 const when=(check:()=>boolean)=>{
  if(check())return Promise.resolve()
  const {promise,resolve}=Promise.withResolvers<void>()
  waiters.push({check,resolve})
  return promise
 }
 return {items,push,when}
}

function largePng(){
 const rgba=new Uint8Array(256*256*4)
 let x=0x12345678
 for(let i=0;i<rgba.length;i+=4){
  x^=x<<13;x^=x>>>17;x^=x<<5
  rgba[i]=x&255;rgba[i+1]=x>>>8&255;rgba[i+2]=x>>>16&255;rgba[i+3]=255
 }
 const bytes=encodePng(rgba,256,256)
 expect(bytes.length).toBeGreaterThanOrEqual(64*1024)
 expect(bytes.length).toBeLessThan(MAX_BLOB_BYTES)
 return bytes
}

function transfer(bytes:Buffer,mime='image/png',size=3072){
 const attr=':mime='+b64(mime)
 let frames=read('OK:pw=host',bel)+read('DATA'+attr)+read('DONE')+read('OK')
 for(let i=0;i<bytes.length;i+=size)frames+=read('DATA'+attr+';'+bytes.toString('base64',i,i+size),i%2?st:bel)
 return frames+read('DONE',bel)
}

function nativeChip(n:number,blob:string){
 const key='a'+n,id=chips+'.'+key
 return {id,k:'card',p:{key,role:'omp.composer.chip',kind:'image',head:'#'+(n+1),end:id+'.end'},c:[
  {id:id+'.picture',k:'image',p:{key:'picture',blob,alt:'Image '+(n+1),w:1,h:1}},
  {id:id+'.size',k:'text',p:{key:'size',text:'1×1'}},
  {id:id+'.end',k:'icon',p:{key:'end',name:'x',title:'Remove image',actions:{click:'click'}}},
 ]}
}

function imageTurn(count:number,id='main.e1'){
 return ['add',id,'main',null,{id,k:'card',p:{role:'omp.user',tone:'user'},c:[
  {id:id+'.body',k:'md',p:{text:'Look at this'}},
  {id:id+'.images',k:'badge',p:{key:'images',text:count+' image'+(count===1?'':'s')}},
 ]}]
}

function setup(){
 delete process.env.TERN_BLOB_DIR
 const injected=recorder(),child=recorder()
 const proxy=new TspProxy({workers:()=>[],action(){},writeChild:data=>child.push(data)},s=>injected.push(s))
 const input=(s:string)=>Buffer.from(proxy.input(Buffer.from(s),true)).toString('latin1')
 const output=(s:string)=>Buffer.from(proxy.output(Buffer.from(s))).toString('latin1')
 const outputText=(s:string)=>Buffer.from(proxy.output(Buffer.from(s))).toString('utf8')
 let seq=0
 const frame=(...ops:any[])=>outputText(apc('f',{sf:'acp',s:++seq,ops}))
 input(host({r:'hello',features:[],kinds:['card','image','attachment','row','text','button','toast'],credits:100,apc:65536}))
 output(apc('o',{id:'acp',role:'omp.session'}))
 frame(['add','main','acp',null,{id:'main',k:'col'}],['add','dock','acp',null,{id:'dock',k:'col',c:[
  {id:'dock.composer',k:'col',p:{role:'omp.editor'},c:[
   {id:chips,k:'row',p:{role:'omp.composer.chips',hidden:true,composerPart:'attachments'}},
   {id:'dock.composer.line',k:'row',p:{role:'omp.composer.line'}},
  ]},
 ]}])
 injected.items.length=0
 return {proxy,injected,child,input,output,outputText,frame}
}

function relayServer(){
 const relay=new ImageRelay()
 relay.select('session-1')
 const path='/'+crypto.randomUUID()
 const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:request=>{
  const url=new URL(request.url)
  return request.method==='POST'&&url.pathname===path+'/image'?relay.handle(request):new Response(null,{status:404})
 }})
 return {relay,server,sink:`http://127.0.0.1:${server.port}${path}`}
}

test('a large dropped file crosses the child as a tiny carrier and restores the exact manifest image after the file is deleted',async()=>{
 const {proxy,injected,child,input,output,outputText,frame}=setup()
 const {relay,server,sink}=relayServer()
 const blobDir=dir=mkdtempSync(join(tmpdir(),'tern-proxy-relay-'))
 process.env.TERN_BLOB_DIR=blobDir
 const source=join(dir,'large.png')
 try{
  writeFileSync(source,largePng())
  const size=readFileSync(source).length
  proxy.mediaGateway=true
  proxy.imageRelay=relay
  expect(proxy.imageRelay).toBe(relay)
  expect(input('\x1b[200~'+quote(source)+'\x1b[201~')).toBe('')
  await child.when(()=>child.items.length>=1)
  const pw=pwOf(child.items[0])!
  expect(child.items[0]).toContain(':mime=Lg==:pw='+pw+';'+b64('image/png'))
  expect(output(childRead(pw,'image/png'))).toBe('')
  await child.when(()=>child.items.length>1)
  expect(child.items.join('').length).toBeLessThan(4096)
  const carrier=replyData(child.items[1])
  expect(carrier.length).toBeLessThan(512)
  expect(parseImageDimensions(carrier,'image/png')).toEqual({width:1,height:1})
  expect(extractManifest(carrier,'image/png')).toBeUndefined()
  const carrierId=sha(carrier)
  const original=relay.original(carrierId)!
  expect(original).toBeDefined()
  const prepared=Buffer.from(original.bytes)
  expect(original.id).toBe(sha(prepared))
  expect(extractManifest(prepared,'image/png')?.manifest).toMatchObject({kind:'image',path:source,name:'large.png',size,mime:'image/png',width:256,height:256})
  await injected.when(()=>injected.items.some(f=>f.startsWith('\x1b_tsp;q;')))
  expect(injected.items).toContain(apc('q',{q:'blobs',ids:[original.id]}))
  expect(existsSync(join(blobDir,original.id))).toBe(true)
  expect(readFileSync(join(blobDir,original.id)).equals(prepared)).toBe(true)
  expect(input(host({r:'blobs',have:[]}))).toBe('')
  await injected.when(()=>injected.items.some(f=>f.startsWith('\x1b_tsp;b;')))
  expect(blobFrames(injected.items).equals(prepared)).toBe(true)
  const card=nativeChip(0,carrierId)
  const forwarded=frame(['set',chips,{hidden:false}],['add',card.id,chips,null,card])
  expect(forwarded).not.toContain(carrierId)
  expect(forwarded).toContain('"blob":"'+original.id+'"')
  expect(forwarded).toContain('"w":256,"h":256')
  expect(forwarded).toContain('256×256')
  expect(child.items.join('')).not.toContain(prepared.toString('base64').slice(0,256))
  rmSync(source)
  const restored=await restoreImage({type:'image',data:carrier.toString('base64'),mimeType:'image/png'},'session-1',sink)
  const restoredBytes=Buffer.from(restored.data,'base64')
  expect(restored.mimeType).toBe('image/png')
  expect(restoredBytes.equals(prepared)).toBe(true)
  expect(extractManifest(restoredBytes,restored.mimeType)?.manifest).toMatchObject({kind:'image',path:source,name:'large.png',size,mime:'image/png',width:256,height:256})
  expect(Buffer.from(proxy.input(Buffer.from('\r'))).toString()).toBe('\r')
  const clear=[['set',chips,{hidden:true}],['del',card.id]]
  const ops=outputText(apc('f',{sf:'acp',s:99,ops:[imageTurn(1),...clear]})).split('\x1b_tsp;f;').filter(Boolean).flatMap(frame=>JSON.parse(frame.slice(0,-2)).ops)
  const added=ops.find(([op,id])=>op==='add'&&id==='main.e1')
  expect(ops.filter(op=>op!==added)).toEqual(clear)
  expect(added[4].c.at(-1)).toEqual({
   id:'main.e1.images',k:'row',p:{key:'images',role:'omp.user.images',gap:'xs',wrap:true},
   c:[{id:'main.e1.images.i0',k:'image',p:{key:'i0',role:'omp.user.image',blob:original.id}}],
  })
  expect(JSON.stringify(added)).not.toContain('1 image')
  const transcript={id:'main.e2',k:'card',p:{role:'omp.user'},c:[{id:'main.e2.images',k:'row',p:{role:'omp.user.images'},c:[
   {id:'main.e2.images.i0',k:'image',p:{key:'i0',role:'omp.user.image',blob:carrierId,w:1,h:1}},
  ]}]}
  const submitted=outputText(apc('f',{sf:'acp',s:100,ops:[['add','main.e2','main',null,transcript]]}))
  expect(submitted).not.toContain(carrierId)
  expect(submitted).toContain('"blob":"'+original.id+'"')
  expect(submitted).toContain('"w":256,"h":256')
  await expect(restoreImage({type:'image',data:carrier.toString('base64'),mimeType:'image/png'},'session-2',sink)).rejects.toThrow()
  proxy.imageRelay=undefined
  expect(proxy.imageRelay).toBeUndefined()
 }finally{
  await server.stop(true)
  relay.close()
 }
})

test('a large raw clipboard image reaches the child as a carrier and rewrites its chip to the original preview',async()=>{
 const {proxy,injected,child,input,frame}=setup()
 const {relay,server}=relayServer()
 try{
  const bytes=largePng()
  proxy.mediaGateway=true
  proxy.imageRelay=relay
  const wire=input(transfer(bytes))
  expect(wire.length).toBeLessThan(4096)
  expect(wire).not.toContain(bytes.toString('base64').slice(0,256))
  const carrier=replyData(wire)
  expect(carrier.length).toBeLessThan(512)
  expect(parseImageDimensions(carrier,'image/png')).toEqual({width:1,height:1})
  const carrierId=sha(carrier)
  const original=relay.original(carrierId)!
  expect(Buffer.from(original.bytes).equals(bytes)).toBe(true)
  expect(child.items).toEqual([])
  const card=nativeChip(0,carrierId)
  const forwarded=frame(['set',chips,{hidden:false}],['add',card.id,chips,null,card])
  expect(forwarded).not.toContain(carrierId)
  expect(forwarded).toContain('"blob":"'+original.id+'"')
  expect(forwarded).toContain('"w":256,"h":256')
  await injected.when(()=>injected.items.some(f=>f.startsWith('\x1b_tsp;b;')))
  expect(blobFrames(injected.items).equals(bytes)).toBe(true)
 }finally{
  await server.stop(true)
  relay.close()
 }
})

test('without a relay the dropped file still travels in full with its manifest',async()=>{
 const {proxy,child,input,output}=setup()
 dir=mkdtempSync(join(tmpdir(),'tern-proxy-relay-off-'))
 const source=join(dir,'large.png')
 writeFileSync(source,largePng())
 try{
  proxy.mediaGateway=true
  expect(input('\x1b[200~'+quote(source)+'\x1b[201~')).toBe('')
  await child.when(()=>child.items.length>=1)
  const pw=pwOf(child.items[0])!
  expect(output(childRead(pw,'image/png'))).toBe('')
  await child.when(()=>child.items.length>1)
  const sent=replyData(child.items[1])
  expect(sent.length).toBeGreaterThan(64*1024)
  expect(extractManifest(sent,'image/png')?.manifest).toMatchObject({kind:'image',name:'large.png',mime:'image/png',width:256,height:256})
 }finally{
  rmSync(source,{force:true})
 }
})
