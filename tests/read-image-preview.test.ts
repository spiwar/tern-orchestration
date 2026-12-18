import {afterEach,describe,expect,test} from 'bun:test'
import {createHash} from 'node:crypto'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,truncateSync,writeFileSync} from 'node:fs'
import {homedir,tmpdir} from 'node:os'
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

 test('extracts Read/View image paths including spaces, quotes, relative paths, tilde paths, and file URLs',()=>{
  const dir=tmpDir()
  expect(extractReadImagePath({title:'Read',target:'shots/banner.png'},dir)).toBe(join(dir,'shots','banner.png'))
  expect(extractReadImagePath({title:'Read "shots/my banner.webp"'},dir)).toBe(join(dir,'shots','my banner.webp'))
  expect(extractReadImagePath({name:'view_image',target:'preview.jpg'},dir)).toBe(join(dir,'preview.jpg'))
  expect(extractReadImagePath({title:'Read',target:'~/AppData/Local/Temp/devin-pasted-images\\1-pasted.png'},dir))
   .toBe(join(homedir(),'AppData','Local','Temp','devin-pasted-images','1-pasted.png'))
  expect(extractReadImagePath({title:'Read',target:'"~\\shots\\my banner.png"'},dir))
   .toBe(join(homedir(),'shots','my banner.png'))
  expect(extractReadImagePath({title:'Read',target:'~other/banner.png'},dir))
   .toBe(join(dir,'~other','banner.png'))
  expect(extractReadImagePath({title:'Edit',target:'banner.png'},dir)).toBeUndefined()
  expect(extractReadImagePath({title:'Read',target:'README.md'},dir)).toBeUndefined()
 })

 test('combines split omp.tool.file child text, spans, and span hrefs while deduplicating shortened targets',()=>{
  const dir=tmpDir()
  const first='1797565667758970500-15412-1-pasted.png'
  const second='1797565667769662400-15412-2-pasted.png'
  const third=join(dir,'shots','span-href.webp')
  const nodes=new Map<string,any>([
   ['f1',{id:'f1',parentId:'read',k:'row',role:'omp.tool.file',children:['ic1','dir1','name1','chip1','size1']}],
   ['ic1',{id:'ic1',parentId:'f1',k:'icon',children:[]}],
   ['dir1',{id:'dir1',parentId:'f1',k:'text',text:'~/AppData/Local/Temp/devin-pasted-images\\',children:[]}],
   ['name1',{id:'name1',parentId:'f1',k:'text',text:first,children:[]}],
   ['chip1',{id:'chip1',parentId:'f1',k:'text',role:'omp.tool.chip',text:'12 KB',children:[]}],
   ['size1',{id:'size1',parentId:'f1',k:'text',text:' · 800×600',children:[]}],
   ['f2',{id:'f2',parentId:'read',k:'row',role:'omp.tool.file',children:['sp2']}],
   ['sp2',{id:'sp2',parentId:'f2',k:'text',text:'',spans:[
    {t:'~/AppData/Local/Temp/devin-pasted-images\\',s:'muted'},
    {t:second,s:'strong'},
   ],children:[]}],
   ['f3',{id:'f3',parentId:'read',k:'row',role:'omp.tool.file',children:['sp3']}],
   ['sp3',{id:'sp3',parentId:'f3',k:'text',text:'',spans:[
    {t:'span-href.webp',s:'path',href:pathToFileURL(third).href},
   ],children:[]}],
  ])
  expect(extractReadMediaPaths({
   title:'Read',
   target:`${first}, ${second}, span-href.webp`,
   children:['f1','f2','f3'],
  },dir,nodes)).toEqual([
   join(homedir(),'AppData','Local','Temp','devin-pasted-images',first),
   join(homedir(),'AppData','Local','Temp','devin-pasted-images',second),
   third,
  ])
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

 test('stages valid images in TERN_BLOB_DIR and downscales oversized rasters to blobs instead of media',async()=>{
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
  const preview=imageBlob(jpegBytes(2048,410),'image/jpeg')!
  const transcoded:string[]=[]
  const loadedHuge=await loadReadImagePreview(huge,blobDir,async path=>{
   transcoded.push(path)
   return preview
  })
  expect(transcoded).toEqual([huge])
  expect(loadedHuge).toEqual({kind:'blob',...preview,name:'panorama.png',path:huge,cachedInBlobDir:true})
  expect(existsSync(join(blobDir,preview.id))).toBe(true)

  const bigBytes=join(dir,'4k-uncompressed.png')
  writeFileSync(bigBytes,pngBytes(3840,2160))
  truncateSync(bigBytes,22*1024*1024)
  const loadedBig=await loadReadImagePreview(bigBytes,blobDir,async ()=>preview)
  expect(loadedBig).toEqual({kind:'blob',...preview,name:'4k-uncompressed.png',path:bigBytes,cachedInBlobDir:true})
  expect(await loadReadImagePreview(bigBytes,blobDir,async ()=>undefined)).toBeUndefined()
  expect(await loadReadImagePreview(huge,blobDir,async ()=>undefined)).toBeUndefined()

  const fake=join(dir,'fake.png')
  writeFileSync(fake,'definitely not a png')
  expect(await loadReadImagePreview(fake,blobDir,async ()=>preview)).toBeUndefined()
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
  expect(gallery.c.map((n:any)=>n.p.role)).toEqual(['omp.reads.images','omp.reads.files'])
  expect(gallery.c[0].c.map((n:any)=>[n.k,n.p.path])).toEqual([['image',paths[0]]])
  expect(gallery.c[1].c.map((n:any)=>[n.k,n.p.path])).toEqual([['media',paths[1]],['media',paths[2]]])
  const items=gallery.c.flatMap((row:any)=>row.c)
  expect(new Set(items.map((n:any)=>n.id)).size).toBe(3)
 })

 test('single and batched image reads in an ACP turn omit omp.reads.files and never duplicate filenames',async()=>{
  const {dir,output,added,loaded}=groupedRead()
  const first='1797565667758970500-15412-1-pasted.png'
  const second='1797565667769662400-15412-2-pasted.png'
  const singlePath=join(dir,'solo.png')
  output(['add','main','acp',null,{id:'main',k:'col',c:[
   {id:'u1',k:'col',p:{role:'omp.user'}},
   {id:'r1',k:'tool',p:{title:'Read',target:singlePath,status:'done'}},
   {id:'u2',k:'col',p:{role:'omp.user'}},
   {id:'r2',k:'tool',p:{title:`Read ${first}, ${second}`,status:'running'}},
  ]}])
  await Bun.sleep(0)
  const firstGallery=added().find(n=>n.p?.role==='omp.reads'&&n.id==='orch.read.img.r1.gallery')
  expect(firstGallery).toBeDefined()
  expect(firstGallery.c.map((n:any)=>n.p.role)).toEqual(['omp.reads.images'])
  const flatten=(node:any):any[]=>[node,...(node.c??[]).flatMap(flatten)]
  expect(flatten(firstGallery).filter(n=>n.k==='text'&&n.p?.text==='solo.png')).toHaveLength(1)

  loaded.length=0
  output(
   ['add','f1','r2',null,{id:'f1',k:'row',p:{role:'omp.tool.file'},c:[
    {id:'d1',k:'text',p:{text:'~/AppData/Local/Temp/devin-pasted-images\\'}},
    {id:'n1',k:'text',p:{text:first}},
   ]}],
   ['add','f2','r2',null,{id:'f2',k:'row',p:{role:'omp.tool.file'},c:[
    {id:'d2',k:'text',p:{text:'~/AppData/Local/Temp/devin-pasted-images\\'}},
    {id:'n2',k:'text',p:{text:second}},
   ]}],
   ['set','r2',{status:'done'}],
  )
  await Bun.sleep(0)
  const expected=[
   join(homedir(),'AppData','Local','Temp','devin-pasted-images',first),
   join(homedir(),'AppData','Local','Temp','devin-pasted-images',second),
  ]
  expect(loaded).toEqual(expected)
  const secondGallery=added().find(n=>n.p?.role==='omp.reads'&&n.id==='orch.read.img.r2.gallery')
  expect(secondGallery).toBeDefined()
  expect(secondGallery.c.map((n:any)=>n.p.role)).toEqual(['omp.reads.images'])
  expect(secondGallery.c[0].c.map((n:any)=>n.p.path)).toEqual(expected)
  expect(flatten(secondGallery).filter(n=>n.k==='text').map(n=>n.p.text)).toEqual([first,second])
 })

 test('reconciles late add, set and del rows, drops stale loads and restores native-suppressed grouped paths',async()=>{
  const {dir,main,output,added,loaded,blob}=groupedRead()
  const clip=join(dir,'my clip.mp4'),audio=join(dir,'audio.mp3')
  main({},[{id:'native',k:'image',p:{blob:blob.id}},{id:'first',k:'text',p:{text:'stage.png'}}])
  output(['add','row','body',null,{id:'row',k:'text',p:{text:'old.mov'}}])
  output(['set','row',{text:'',href:pathToFileURL(clip).href}])
  await Bun.sleep(0)
  const gallery=added().find(n=>n.p?.role==='omp.reads')
  expect(gallery.c.map((n:any)=>n.p.role)).toEqual(['omp.reads.files'])
  expect(gallery.c[0].c.map((n:any)=>n.p.path)).toEqual([clip])
  expect(output(['add','player','body',null,{id:'player',k:'media',p:{path:clip}}])).toContain(JSON.stringify(['del',gallery.id]))
  expect(output(['del','player'])).toContain(JSON.stringify(clip))
  expect(output(['del','native'])).toContain(blob.id)
  expect(output(['del','row'])).toContain(JSON.stringify(['del',gallery.id]))
  output(['del','first'],['set','read',{href:pathToFileURL(audio).href}])
  await Bun.sleep(0)
  expect(added().find(n=>n.p?.role==='omp.reads.files').c[0].p.path).toBe(audio)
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

 test('tracks span-based omp.tool.file chips on add and late set updates',async()=>{
  const {dir,main,output,added,loaded}=groupedRead()
  const first='span-one.png',second='span-two.png'
  const secondPath=join(dir,'nested',second)
  main({title:'Read',target:`${first}, ${second}`},[
   {id:'f1',k:'row',p:{role:'omp.tool.file'},c:[{id:'f1.t',k:'text',p:{spans:[{t:'~/AppData/Local/Temp/devin-pasted-images/'},{t:first,s:'strong'}]}}]},
   {id:'f2',k:'row',p:{role:'omp.tool.file'},c:[{id:'f2.t',k:'text',p:{text:''}}]},
  ])
  output(['set','f2.t',{spans:[{t:second,href:pathToFileURL(secondPath).href}]}])
  await Bun.sleep(0)
  const expected=[
   join(homedir(),'AppData','Local','Temp','devin-pasted-images',first),
   secondPath,
  ]
  expect(loaded).toContain(expected[0])
  expect(loaded).toContain(expected[1])
  const gallery=added().find(n=>n.p?.role==='omp.reads')
  expect(gallery).toBeDefined()
  expect(gallery.c.map((n:any)=>n.p.role)).toEqual(['omp.reads.images'])
  expect(gallery.c[0].c.map((n:any)=>n.p.path)).toEqual(expected)
 })

 test('previews valid SVG reads up to 256 KiB in omp.reads.images while keeping raster image extraction raster-only',async()=>{
  const dir=tmpDir(),blobDir=tmpDir()
  const icon=join(dir,'gemini.svg')
  const svgBytes=new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>')
  writeFileSync(icon,svgBytes)
  expect(extractReadMediaPaths({title:'Read',target:'gemini.svg'},dir)).toEqual([icon])
  expect(extractReadImagePath({title:'Read',target:'gemini.svg'},dir)).toBeUndefined()

  const loaded=await loadReadImagePreview(icon,blobDir)
  expect(loaded?.kind).toBe('svg')
  if(loaded?.kind==='svg'){
   const expectedId=createHash('sha256').update(svgBytes).digest('hex')
   expect(loaded.id).toBe(expectedId)
   expect(loaded.mime).toBe('image/svg+xml')
   expect(loaded.cachedInBlobDir).toBe(true)
   expect(existsSync(join(blobDir,expectedId))).toBe(true)
  }

  const oversized=join(dir,'huge.svg')
  writeFileSync(oversized,`<svg>${'a'.repeat(256*1024)}</svg>`)
  expect(await loadReadImagePreview(oversized,blobDir)).toBeUndefined()

  const fake=join(dir,'not-an-svg.svg')
  writeFileSync(fake,'plain text without svg tag')
  expect(await loadReadImagePreview(fake,blobDir)).toBeUndefined()

  const injected:string[]=[]
  const proxy=new TspProxy(
   {workers:()=>[],action:()=>{},loadReadImage:path=>loadReadImagePreview(path,blobDir)},
   chunk=>injected.push(chunk),
  )
  proxy.output(Buffer.from(apc('o',{id:'acp',role:'acp'})))
  proxy.input(Buffer.from(apc('r',{r:'hello',kinds:['image','media'],credits:32})))
  proxy.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[
   ['add','main','acp',null,{id:'main',k:'col',c:[
    {id:'turn1',k:'col',c:[
     {id:'t1',k:'tool',p:{title:'Read',target:icon,status:'done'}},
    ]},
   ]}],
  ]})))
  await Bun.sleep(25)
  const out=injected.join('')
  expect(out).toContain('"role":"omp.reads.images"')
  expect(out).toContain('"role":"omp.reads.image"')
  expect(out).toContain('"text":"gemini.svg"')
  expect(out).not.toContain('undefined×undefined')
  expect(out).toContain('"q":"blobs"')
  if(loaded?.kind==='svg'){
   proxy.input(Buffer.from(`\x1b]877;tsp;r;${JSON.stringify({r:'blobs',have:[]})}\x1b\\`),true)
   expect(injected.join('')).toContain('mime=image/svg+xml;')
  }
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
