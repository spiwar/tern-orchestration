import {afterEach,describe,expect,test} from 'bun:test'
import {createHash} from 'node:crypto'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,truncateSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {extractReadImagePath,extractReadMediaPaths,imageBlob,loadReadImagePreview,parseImageDimensions,tspBlob} from '../src/read-image-preview'
import {TspProxy,apc} from '../src/tsp-proxy'

const dirs:string[]=[]
function tmpDir(){
 const dir=mkdtempSync(join(tmpdir(),'tern-orch-img-'))
 dirs.push(dir)
 return dir
}
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})

function pngBytes(width:number,height:number){
 const buf=Buffer.alloc(33)
 Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).copy(buf,0)
 buf.writeUInt32BE(13,8)
 buf.write('IHDR',12,'ascii')
 buf.writeUInt32BE(width,16)
 buf.writeUInt32BE(height,20)
 return new Uint8Array(buf)
}

function gifBytes(width:number,height:number){
 const buf=Buffer.alloc(14)
 buf.write('GIF89a',0,'ascii')
 buf.writeUInt16LE(width,6)
 buf.writeUInt16LE(height,8)
 return new Uint8Array(buf)
}

function jpegBytes(width:number,height:number){
 const buf=Buffer.alloc(13)
 buf[0]=0xff;buf[1]=0xd8
 buf[2]=0xff;buf[3]=0xc0
 buf.writeUInt16BE(9,4)
 buf[6]=8
 buf.writeUInt16BE(height,7)
 buf.writeUInt16BE(width,9)
 buf[11]=0xff;buf[12]=0xd9
 return new Uint8Array(buf)
}

function webpVp8xBytes(width:number,height:number){
 const buf=Buffer.alloc(30)
 buf.write('RIFF',0,'ascii')
 buf.writeUInt32LE(22,4)
 buf.write('WEBP',8,'ascii')
 buf.write('VP8X',12,'ascii')
 const w=width-1,h=height-1
 buf[24]=w&0xff;buf[25]=(w>>8)&0xff;buf[26]=(w>>16)&0xff
 buf[27]=h&0xff;buf[28]=(h>>8)&0xff;buf[29]=(h>>16)&0xff
 return new Uint8Array(buf)
}

describe('read-image-preview helpers',()=>{
 test('parses PNG, GIF, JPEG, and WebP dimensions and rejects non-images',()=>{
  expect(parseImageDimensions(pngBytes(3840,2160),'image/png')).toEqual({width:3840,height:2160})
  expect(parseImageDimensions(gifBytes(320,240),'image/gif')).toEqual({width:320,height:240})
  expect(parseImageDimensions(jpegBytes(1920,1080),'image/jpeg')).toEqual({width:1920,height:1080})
  expect(parseImageDimensions(webpVp8xBytes(800,600),'image/webp')).toEqual({width:800,height:600})
  expect(parseImageDimensions(new TextEncoder().encode('not a png'),'image/png')).toBeUndefined()
 })

 test('extracts Read/View image paths including spaces, quotes, relative paths, and file URLs',()=>{
  const dir=tmpDir()
  expect(extractReadImagePath({title:'Read',target:'shots/banner.png'},dir)).toBe(join(dir,'shots','banner.png'))
  expect(extractReadImagePath({title:'Read "shots/my banner.webp"'},dir)).toBe(join(dir,'shots','my banner.webp'))
  expect(extractReadImagePath({name:'view_image',target:'preview.jpg'},dir)).toBe(join(dir,'preview.jpg'))
  expect(extractReadImagePath({title:'Edit',target:'banner.png'},dir)).toBeUndefined()
  expect(extractReadImagePath({title:'Read',target:'README.md'},dir)).toBeUndefined()
 })

 test('streams nonempty audio and video without image validation or the raster size limit',async()=>{
  const dir=tmpDir()
  for(const ext of ['MP4','webm','mov','mkv','avi','m4v','mp3','wav','ogg','m4a','flac','aac']){
   const name='clip.'+ext,path=join(dir,name)
   writeFileSync(path,'x')
   if(ext==='MP4')truncateSync(path,64*1024*1024+1)
   expect(await loadReadImagePreview(path,dir)).toEqual({kind:'media',path,name})
  }
  const large=join(dir,'large.png')
  writeFileSync(large,pngBytes(640,480))
  truncateSync(large,64*1024*1024+1)
  writeFileSync(join(dir,'empty.wav'),'')
  mkdirSync(join(dir,'folder.mp4'))
  for(const name of ['large.png','empty.wav','folder.mp4','missing.mov']){
   expect(await loadReadImagePreview(join(dir,name),dir)).toBeUndefined()
  }
 })

 test('resolves local Read media lists, titles and file links while keeping image attachment extraction image-only',()=>{
  const dir=tmpDir(),clip=join(dir,'shots','my clip.mov'),href=pathToFileURL(clip).href
  expect(extractReadMediaPaths({title:'Read',target:'"a.png", my clip.mov, sound.wav',href},dir))
   .toEqual([clip,join(dir,'a.png'),join(dir,'sound.wav')])
  expect(extractReadMediaPaths({title:'Open '+href},dir)).toEqual([clip])
  expect(extractReadMediaPaths({title:'Inspect',target:'a.mp4,b.webm'},dir)).toEqual([join(dir,'a.mp4'),join(dir,'b.webm')])
  expect(extractReadMediaPaths({title:'View',href:'https://example.org/a.mp4'},dir)).toEqual([])
  expect(extractReadMediaPaths({title:'Edit',href},dir)).toEqual([])
  expect(extractReadImagePath({title:'Read',target:clip},dir)).toBeUndefined()
 })

 test('stages valid images in TERN_BLOB_DIR and falls back to media when over 4096 px',async()=>{
  const dir=tmpDir(),blobDir=tmpDir()
  const banner=join(dir,'SilverPalace-RenoDX.png')
  const bytes=pngBytes(3840,2160)
  writeFileSync(banner,bytes)
  const loaded=await loadReadImagePreview(banner,blobDir)
  expect(loaded?.kind).toBe('blob')
  if(loaded?.kind==='blob'){
   const expectedId=createHash('sha256').update(bytes).digest('hex')
   expect(loaded.id).toBe(expectedId)
   expect(loaded.width).toBe(3840)
   expect(loaded.height).toBe(2160)
   expect(loaded.cachedInBlobDir).toBe(true)
   expect(existsSync(join(blobDir,expectedId))).toBe(true)
   expect(new Uint8Array(readFileSync(join(blobDir,expectedId)))).toEqual(bytes)
  }

  const huge=join(dir,'panorama.png')
  writeFileSync(huge,pngBytes(5000,1000))
  const loadedHuge=await loadReadImagePreview(huge,blobDir)
  expect(loadedHuge).toEqual({kind:'media',path:huge,name:'panorama.png'})

  const fake=join(dir,'fake.png')
  writeFileSync(fake,'definitely not a png')
  expect(await loadReadImagePreview(fake,blobDir)).toBeUndefined()
 })

 test('chunks TSP b verb with mime only on the first chunk',()=>{
  const bytes=new Uint8Array(400).fill(0xab)
  const framed=tspBlob(bytes,'image/png',120,'img1')
  const parts=framed.split('\x1b\\').filter(Boolean)
  expect(parts.length).toBeGreaterThan(2)
  expect(parts[0]).toContain('\x1b_tsp;b;c=img1;m=1;mime=image/png;')
  expect(parts[1]).toContain('\x1b_tsp;b;c=img1;m=1;')
  expect(parts[1]).not.toContain('mime=')
  expect(parts.at(-1)).toContain('\x1b_tsp;b;c=img1;')
  expect(parts.at(-1)).not.toContain('m=1;')
  const joined=parts.map(p=>p.slice(p.lastIndexOf(';')+1)).join('')
  expect(new Uint8Array(Buffer.from(joined,'base64'))).toEqual(bytes)
 })
})

describe('TspProxy Read image previews',()=>{
 function parseFrames(injected:string[]){
  return injected.flatMap(s=>s.split('\x1b\\').filter(Boolean)).map(raw=>{
   const body=raw.replace(/^\x1b_tsp;/,'')
   const semi=body.indexOf(';')
   const verb=body.slice(0,semi)
   const rest=body.slice(semi+1)
   return {verb,rest,raw}
  })
 }

 test('mounts omp.reads.image after ACP Read tool, queries blob cache, falls back to b on cache miss, and cleans up on del',async()=>{
  const dir=tmpDir(),blobDir=tmpDir()
  const imgPath=join(dir,'banner.png')
  const bytes=pngBytes(1600,900)
  writeFileSync(imgPath,bytes)
  const sha=createHash('sha256').update(bytes).digest('hex')
  const injected:string[]=[]
  const proxy=new TspProxy(
   {workers:()=>[],action:()=>{},loadReadImage:p=>loadReadImagePreview(p,blobDir)},
   s=>injected.push(s),
  )
  proxy.output(Buffer.from(apc('o',{id:'acp',role:'acp'})))
  proxy.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[
   ['add','main','acp',null,{id:'main',k:'col',c:[
    {id:'turn1',k:'col',c:[
     {id:'t1',k:'tool',p:{title:'Read',target:imgPath,status:'done'}},
     {id:'m1',k:'md',p:{text:'Done'}},
    ]},
   ]}],
  ]})))

  await Bun.sleep(25)
  const frames=parseFrames(injected)
  const query=frames.find(f=>f.verb==='q'&&f.rest.includes(sha))
  expect(query).toBeDefined()
  const addFrame=frames.find(f=>f.verb==='f'&&f.rest.includes('orch.read.img.t1'))
  expect(addFrame).toBeDefined()
  const parsed=JSON.parse(addFrame!.rest)
  const addOp=parsed.ops.find((op:any)=>op[0]==='add'&&op[1]==='orch.read.img.t1')
  expect(addOp[2]).toBe('turn1')
  expect(addOp[3]).toBe('m1')
  expect(addOp[4].p.role).toBe('omp.reads.images')
  expect(addOp[4].c[0].p.role).toBe('omp.reads.image')
  expect(addOp[4].c[0].p.blob).toBe(sha)
  expect(addOp[4].c[0].p.w).toBe(1600)
  expect(addOp[4].c[0].p.h).toBe(900)
  expect(addOp[4].c[0].p.hovercard.p.role).toBe('omp.reads.peek')

  injected.length=0
  const forwarded=proxy.input(Buffer.from(`\x1b]877;tsp;r;${JSON.stringify({r:'blobs',have:[]})}\x1b\\`),true)
  expect(forwarded.length).toBe(0)
  expect(parseFrames(injected).some(f=>f.verb==='b'&&f.rest.includes('mime=image/png;'))).toBe(true)

  const out=Buffer.from(proxy.output(Buffer.from(apc('f',{sf:'acp',s:2,ops:[['del','t1']]})))).toString('utf8')
  expect(out).toContain('["del","orch.read.img.t1"]')
 })

 function groupedRead(kinds=['image','media']){
  const dir=tmpDir(),injected:string[]=[],loaded:string[]=[]
  const blob=imageBlob(pngBytes(12,8),'image/png')!
  const proxy=new TspProxy({workers:()=>[],action:()=>{},loadReadImage:async path=>{
   loaded.push(path)
   const name=basename(path)
   return name.endsWith('.png')?{kind:'blob',...blob,cachedInBlobDir:false,path,name}:{kind:'media',path,name}
  }},s=>injected.push(s))
  proxy.currentCwd=dir
  proxy.output(Buffer.from(apc('o',{id:'acp',role:'acp'})))
  proxy.input(Buffer.from(apc('r',{r:'hello',kinds,credits:32})))
  let sequence=0
  const output=(...ops:any[])=>Buffer.from(proxy.output(Buffer.from(apc('f',{sf:'acp',s:++sequence,ops})))).toString()
  const main=(p:object,c:object[])=>output(['add','main','acp',null,{id:'main',k:'col',c:[
   {id:'read',k:'tool',p:{title:'Read',...p},c:[{id:'body',k:'col',c}]},
  ]}])
  const added=()=>parseFrames(injected.splice(0)).filter(f=>f.verb==='f')
   .flatMap(f=>JSON.parse(f.rest).ops).filter(op=>op[0]==='add').map(op=>op[4])
  return {dir,loaded,output,main,added,blob}
 }

 test('groups nested ACP file rows and shortened targets into one Fold Work reply with distinct image and media nodes',async()=>{
  const {dir,main,added,loaded}=groupedRead()
  const paths=['stage.png','profile.mp4','hands.wav'].map(name=>join(dir,'shots',name))
  main({target:'stage.png, profile.mp4, hands.wav'},[
   {id:'stage',k:'text',p:{text:join('shots','stage.png')}},
   {id:'profile',k:'row',p:{role:'omp.tool.file',path:paths[1]}},
   {id:'hands',k:'text',p:{text:'hands.wav',href:pathToFileURL(paths[2]).href}},
  ])
  await Bun.sleep(0)
  expect(loaded).toEqual(paths)
  const nodes=added(),gallery=nodes.find(n=>n.p?.role==='omp.reads')
  expect(gallery.p.chatPart).toBe('reply')
  const items=[...gallery.c[0].c,...nodes.filter(n=>n.k==='media')]
  expect(items.map(n=>[n.k,n.p.path])).toEqual([['image',paths[0]],['media',paths[1]],['media',paths[2]]])
  expect(new Set(items.map(n=>n.id)).size).toBe(3)
 })

 test('reconciles late add, set and del rows, drops stale loads and restores native-suppressed grouped paths',async()=>{
  const {dir,main,output,added,loaded,blob}=groupedRead()
  const clip=join(dir,'my clip.mp4'),audio=join(dir,'audio.mp3')
  main({},[{id:'native',k:'image',p:{blob:blob.id}},{id:'first',k:'text',p:{text:'stage.png'}}])
  output(['add','row','body',null,{id:'row',k:'text',p:{text:'old.mov'}}])
  output(['set','row',{text:'',href:pathToFileURL(clip).href}])
  await Bun.sleep(0)
  const gallery=added().find(n=>n.p?.role==='omp.reads')
  expect(gallery.c[0].c.map((n:any)=>n.p.path)).toEqual([clip])
  expect(output(['add','player','body',null,{id:'player',k:'media',p:{path:clip}}])).toContain(JSON.stringify(['del',gallery.id]))
  expect(output(['del','player'])).toContain(JSON.stringify(clip))
  expect(output(['del','native'])).toContain(blob.id)
  expect(output(['del','row'])).toContain(JSON.stringify(['del',gallery.id]))
  output(['del','first'],['set','read',{href:pathToFileURL(audio).href}])
  await Bun.sleep(0)
  expect(added().find(n=>n.p?.role==='omp.reads.images').c[0].p.path).toBe(audio)
  expect(loaded).toEqual([join(dir,'stage.png'),join(dir,'old.mov'),clip,audio])
  expect(output(['set','read',{href:null}])).toContain('["del","orch.read.img.read"]')
 })

 test('skips streaming media when the host only supports images',async()=>{
  const {main,added}=groupedRead(['image'])
  main({target:'video.webm, audio.ogg'},[])
  await Bun.sleep(0)
  expect(added()).toEqual([])
 })

 test('a remaining native player only suppresses its own path after a grouped row is removed',async()=>{
  const {dir,main,output,added}=groupedRead()
  main({},[
   {id:'one',k:'text',p:{text:'one.mp4'}},
   {id:'two',k:'text',p:{text:'two.mp4'}},
   {id:'player',k:'media',p:{path:'one.mp4'}},
  ])
  await Bun.sleep(0)
  const remaining=join(dir,'two.mp4')
  expect(added().find(n=>n.p?.role==='omp.reads').c[0].c.map((n:any)=>n.p.path)).toEqual([remaining])
  expect(output(['del','one'])).toContain(JSON.stringify(remaining))
 })

 test('does not duplicate Read image previews on native omp surfaces',async()=>{
  let calls=0
  const proxy=new TspProxy(
   {workers:()=>[],action:()=>{},loadReadImage:async()=>{calls++;return undefined}},
   ()=>{},
  )
  proxy.output(Buffer.from(apc('o',{id:'omp1',role:'omp.session'})))
  proxy.output(Buffer.from(apc('f',{sf:'omp1',s:1,ops:[
   ['add','main','omp1',null,{id:'main',k:'col',c:[
    {id:'t1',k:'tool',p:{title:'Read',target:'a.png',status:'done'},c:[{id:'video',k:'text',p:{text:'clip.mp4'}}]},
   ]}],
  ]})))
  await Bun.sleep(15)
  expect(calls).toBe(0)
 })
})
