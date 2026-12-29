import {afterEach,describe,expect,test} from 'bun:test'
import {createHash} from 'node:crypto'
import {existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,truncateSync,writeFileSync} from 'node:fs'
import {homedir,tmpdir} from 'node:os'
import {basename,join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {displayImageBlob,extractReadImagePath,extractReadMediaPaths,imageBlob,loadReadImagePreview,MAX_BLOB_BYTES,parseImageDimensions,previewItem,stageImageBlob,tspBlob,type ImageBlob} from '../src/read-image-preview'
import {TspProxy,apc} from '../src/tsp-proxy'
import {WorkerImages,validateImages} from '../src/worker-images'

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
  expect(extractReadImagePath({title:'Read `dir/my image.png`'},dir)).toBe(join(dir,'dir','my image.png'))
  expect(extractReadMediaPaths({title:'Read image assets.png'},dir)).toEqual([join(dir,'image assets.png')])
  expect(extractReadMediaPaths({title:'Read the instructions in notes.png'},dir)).toEqual([])
  expect(extractReadMediaPaths({title:'Read the instructions in notes.png',target:'actual.png'},dir)).toEqual([join(dir,'actual.png')])
  expect(extractReadMediaPaths({title:'Read "the instructions in notes.png"'},dir)).toEqual([join(dir,'the instructions in notes.png')])
  expect(extractReadMediaPaths({title:'Read file assets.png'},dir)).toEqual([join(dir,'assets.png')])
  expect(extractReadMediaPaths({title:'Read image shots/banner.png'},dir)).toEqual([join(dir,'shots','banner.png')])
  expect(extractReadMediaPaths({title:'Read "a.png, b.png", `one.jpg, two.jpg`, tail.svg'},dir))
   .toEqual(['a.png, b.png','one.jpg, two.jpg','tail.svg'].map(name=>join(dir,name)))
  expect(extractReadMediaPaths({title:'Read',target:'`my image.png`, "other file.jpg", audio clip.wav'},dir))
   .toEqual(['my image.png','other file.jpg','audio clip.wav'].map(name=>join(dir,name)))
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

 test('article-led read prose is ignored while explicit filenames remain eligible',()=>{
  const dir=tmpDir()
  for(const title of ['Read the file notes.png','Read a file notes.png','Read an image notes.png']){
   expect(extractReadMediaPaths({title},dir)).toEqual([])
  }
  for(const title of ['Read file notes.png','Read notes.png']){
   expect(extractReadMediaPaths({title},dir)).toEqual([join(dir,'notes.png')])
  }
  for(const title of ['Read "the file notes.png"','Read `the file notes.png`']){
   expect(extractReadMediaPaths({title},dir)).toEqual([join(dir,'the file notes.png')])
  }
  expect(extractReadMediaPaths({title:'Read the file notes.png',target:'real.png'},dir)).toEqual([join(dir,'real.png')])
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

 test('stages valid images in TERN_BLOB_DIR and keeps display originals while downscaling oversized files',async()=>{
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
  const hugeBytes=pngBytes(5000,1000)
  writeFileSync(huge,hugeBytes)
  const preview=imageBlob(jpegBytes(2048,410),'image/jpeg')!
  const transcoded:string[]=[]
  const loadedHuge=await loadReadImagePreview(huge,blobDir,async path=>{
   transcoded.push(path)
   return preview
  })
  expect(transcoded).toEqual([])
  const hugeId=createHash('sha256').update(hugeBytes).digest('hex')
  expect(loadedHuge).toEqual({kind:'blob',id:hugeId,mime:'image/png',bytes:hugeBytes,width:5000,height:1000,name:'panorama.png',path:huge,cachedInBlobDir:true})
  expect(existsSync(join(blobDir,hugeId))).toBe(true)

  const bigBytes=join(dir,'4k-uncompressed.png')
  writeFileSync(bigBytes,pngBytes(3840,2160))
  truncateSync(bigBytes,22*1024*1024)
  const bigTranscoded:string[]=[]
  const loadedBig=await loadReadImagePreview(bigBytes,blobDir,async path=>{
   bigTranscoded.push(path)
   return preview
  })
  expect(bigTranscoded).toEqual([bigBytes])
  expect(loadedBig).toEqual({kind:'blob',...preview,name:'4k-uncompressed.png',path:bigBytes,cachedInBlobDir:true})
  expect(existsSync(join(blobDir,preview.id))).toBe(true)
  expect(await loadReadImagePreview(bigBytes,blobDir,async ()=>undefined)).toBeUndefined()

  const invalidSide=join(dir,'too-wide.png')
  writeFileSync(invalidSide,pngBytes(16385,100))
  const invalidTranscoded:string[]=[]
  expect(await loadReadImagePreview(invalidSide,blobDir,async path=>{
   invalidTranscoded.push(path)
   return preview
  })).toEqual({kind:'blob',...preview,name:'too-wide.png',path:invalidSide,cachedInBlobDir:true})
  expect(invalidTranscoded).toEqual([invalidSide])
  expect(await loadReadImagePreview(invalidSide,blobDir,async ()=>undefined)).toBeUndefined()

  const fake=join(dir,'fake.png')
  writeFileSync(fake,'definitely not a png')
  expect(await loadReadImagePreview(fake,blobDir,async ()=>preview)).toBeUndefined()
 })

 test('displayImageBlob follows native shrink bounds while imageBlob stays strict',()=>{
  const allowed:[Uint8Array,string,number,number][]=[
   [pngBytes(4097,100),'image/png',4097,100],
   [pngBytes(1440,8000),'image/png',1440,8000],
   [pngBytes(5000,1000),'image/png',5000,1000],
   [pngBytes(16384,100),'image/png',16384,100],
   [pngBytes(8192,8192),'image/png',8192,8192],
   [jpegBytes(8192,8192),'image/jpeg',8192,8192],
   [webpVp8xBytes(4096,4096),'image/webp',4096,4096],
   [gifBytes(4096,4096),'image/gif',4096,4096],
   [webpVp8xBytes(16384,1),'image/webp',16384,1],
  ]
  for(const [bytes,mime,width,height] of allowed){
   const blob=displayImageBlob(bytes,mime)
   expect(blob).toMatchObject({width,height,mime})
   expect(blob?.bytes).toBe(bytes)
   if(width<=4096&&height<=4096)expect(imageBlob(bytes,mime)?.id).toBe(blob?.id)
   else expect(imageBlob(bytes,mime)).toBeUndefined()
  }
  const rejected:[Uint8Array,string][]=[
   [pngBytes(16385,1),'image/png'],
   [pngBytes(1,16385),'image/png'],
   [pngBytes(8193,8192),'image/png'],
   [pngBytes(16384,4097),'image/png'],
   [jpegBytes(8193,8192),'image/jpeg'],
   [webpVp8xBytes(5000,5000),'image/webp'],
   [webpVp8xBytes(4097,4096),'image/webp'],
   [webpVp8xBytes(16385,1),'image/webp'],
   [gifBytes(4097,4096),'image/gif'],
   [gifBytes(16385,1),'image/gif'],
  ]
  for(const [bytes,mime] of rejected)expect(displayImageBlob(bytes,mime)).toBeUndefined()
  const oversized=new Uint8Array(MAX_BLOB_BYTES+1)
  oversized.set(pngBytes(100,100))
  expect(displayImageBlob(oversized,'image/png')).toBeUndefined()
  expect(displayImageBlob(pngBytes(4096,4096),'image/png')).toBeDefined()
  expect(imageBlob(pngBytes(4096,4096),'image/png')).toBeDefined()
 })

 test('loadReadImagePreview uses display bounds for originals and falls back for invalid rasters and oversized files',async()=>{
  const dir=tmpDir(),blobDir=tmpDir()
  const preview=imageBlob(jpegBytes(2048,410),'image/jpeg')!
  const originals=[
   ['side-png.png',pngBytes(4097,100),'image/png',4097,100],
   ['tall.png',pngBytes(1440,8000),'image/png',1440,8000],
   ['screenshot.png',pngBytes(5000,1000),'image/png',5000,1000],
   ['wide.png',pngBytes(16384,100),'image/png',16384,100],
   ['max-png.png',pngBytes(8192,8192),'image/png',8192,8192],
   ['max-jpeg.jpg',jpegBytes(8192,8192),'image/jpeg',8192,8192],
   ['max-webp.webp',webpVp8xBytes(4096,4096),'image/webp',4096,4096],
   ['max-gif.gif',gifBytes(4096,4096),'image/gif',4096,4096],
  ] as const
  let transcodes=0
  for(const [name,bytes,mime,width,height] of originals){
   const path=join(dir,name)
   writeFileSync(path,bytes)
   const loaded=await loadReadImagePreview(path,blobDir,async()=>{transcodes++;return preview})
   expect(loaded).toMatchObject({kind:'blob',mime,width,height,name,path,cachedInBlobDir:true})
   if(loaded?.kind==='blob')expect(loaded.id).toBe(createHash('sha256').update(bytes).digest('hex'))
  }
  expect(transcodes).toBe(0)
  const fallbacks=[
   ['side.png',pngBytes(16385,100)],
   ['pixels.png',pngBytes(8193,8192)],
   ['webp-pixels.webp',webpVp8xBytes(5000,5000)],
   ['gif-pixels.gif',gifBytes(4097,4096)],
  ] as const
  for(const [name,bytes] of fallbacks){
   const path=join(dir,name)
   writeFileSync(path,bytes)
   const called:string[]=[]
   const loaded=await loadReadImagePreview(path,blobDir,async p=>{called.push(p);return preview})
   expect(called).toEqual([path])
   expect(loaded).toEqual({kind:'blob',...preview,name,path,cachedInBlobDir:true})
   expect(await loadReadImagePreview(path,blobDir,async()=>undefined)).toBeUndefined()
  }
  const hugeWebp=join(dir,'huge.webp')
  writeFileSync(hugeWebp,webpVp8xBytes(2048,2048))
  truncateSync(hugeWebp,MAX_BLOB_BYTES+1)
  const called:string[]=[]
  expect(await loadReadImagePreview(hugeWebp,blobDir,async p=>{called.push(p);return preview}))
   .toEqual({kind:'blob',...preview,name:'huge.webp',path:hugeWebp,cachedInBlobDir:true})
  expect(called).toEqual([hugeWebp])
 })

 test('display-only dimensions stay rejected by strict attachment, upload and worker capture validation',()=>{
  const cases:[Uint8Array,string,number,number][]=[
   [pngBytes(4097,100),'image/png',4097,100],
   [pngBytes(1440,8000),'image/png',1440,8000],
   [pngBytes(5000,1000),'image/png',5000,1000],
   [pngBytes(8192,8192),'image/png',8192,8192],
   [jpegBytes(8192,8192),'image/jpeg',8192,8192],
   [webpVp8xBytes(16384,1),'image/webp',16384,1],
   [gifBytes(8192,1),'image/gif',8192,1],
  ]
  for(const [bytes,mime,width,height] of cases){
   expect(displayImageBlob(bytes,mime)).toBeDefined()
   expect(imageBlob(bytes,mime)).toBeUndefined()
   expect(()=>validateImages([{id:'x',name:'x',mime,width,height,data:Buffer.from(bytes).toString('base64')}])).toThrow('Invalid worker image')
  }
  const strict=pngBytes(4096,4096)
  expect(validateImages([{id:'ok',name:'ok.png',mime:'image/png',width:4096,height:4096,data:Buffer.from(strict).toString('base64')}])).toHaveLength(1)
  const capture=(bytes:Uint8Array)=>{
   const images=new WorkerImages(),published:ImageBlob[]=[]
   const mime=Buffer.from('image/png').toString('base64')
   images.capture('w',`type=read:status=DATA:mime=${mime};${Buffer.from(bytes).toString('base64')}`,blob=>published.push(blob))
   images.capture('w','type=read:status=DONE',blob=>published.push(blob))
   return {images,published}
  }
  const accepted=capture(pngBytes(4096,4096))
  expect(accepted.images.drafts.get('w')).toHaveLength(1)
  expect(accepted.published).toHaveLength(1)
  expect(accepted.images.notice).toBe('')
  const rejected=capture(pngBytes(4097,100))
  expect(rejected.images.drafts.get('w')).toBeUndefined()
  expect(rejected.published).toHaveLength(0)
  expect(rejected.images.notice).toBe('Unsupported or oversized image')
 })

 test('previewItem keeps the thumbnail in the hover while preview-only images are labeled in alt, caption and child text',()=>{
  const loaded={kind:'blob' as const,id:'original-id',mime:'image/png',width:640,height:480,name:'shot.png',path:'/tmp/shot.png',cachedInBlobDir:true}
  const upgraded=previewItem('x',loaded,undefined,{caption:true,hoverBlob:'thumb-id'})
  expect(upgraded?.p).toMatchObject({blob:'original-id',w:640,h:480,alt:'shot.png'})
  expect(upgraded?.p?.hovercard.c[0].p).toMatchObject({blob:'thumb-id',w:640,h:480,alt:'shot.png'})
  expect(upgraded?.p?.hovercard.c[1].p?.text).toBe('shot.png · 640×480')
  expect(upgraded?.c?.[0].p?.text).toBe('shot.png · 640×480')
  const previewOnly=previewItem('y',loaded,undefined,{hoverBlob:'thumb-id',previewOnly:true})
  expect(previewOnly?.p).toMatchObject({blob:'original-id',alt:'shot.png (preview only)'})
  expect(previewOnly?.p?.hovercard.c[0].p).toMatchObject({blob:'thumb-id',alt:'shot.png (preview only)'})
  expect(previewOnly?.p?.hovercard.c[1].p?.text).toBe('shot.png · 640×480 · preview only')
  expect(previewOnly?.c?.[0].p?.text).toBe('shot.png · 640×480 · preview only')
 })

 test('stageImageBlob replaces corrupt preexisting cache entries instead of trusting them',async()=>{
  const dir=tmpDir()
  const bytes=pngBytes(100,50)
  const id=createHash('sha256').update(bytes).digest('hex')
  const dest=join(dir,id)
  writeFileSync(dest,'corrupt')
  expect(await stageImageBlob({id,mime:'image/png',bytes},dir)).toBe(true)
  expect(new Uint8Array(readFileSync(dest))).toEqual(bytes)
  expect(await stageImageBlob({id,mime:'image/png',bytes},dir)).toBe(true)
  expect(new Uint8Array(readFileSync(dest))).toEqual(bytes)
 })

 test('stageImageBlob refuses non-regular cache paths and does not trust symlinked content',async()=>{
  const dir=tmpDir()
  const bytes=pngBytes(100,50)
  const id=createHash('sha256').update(bytes).digest('hex')
  const dest=join(dir,id)
  const target=join(dir,'target')
  writeFileSync(target,bytes)
  mkdirSync(dest)
  expect(await stageImageBlob({id,mime:'image/png',bytes},dir)).toBe(false)
  expect(existsSync(dest)).toBe(true)
  rmSync(dest,{recursive:true})
  try{symlinkSync(target,dest)}catch{return}
  expect(await stageImageBlob({id,mime:'image/png',bytes},dir)).toBe(false)
  expect(new Uint8Array(readFileSync(target))).toEqual(bytes)
  expect(lstatSync(dest).isSymbolicLink()).toBe(true)
 })

 test('stageImageBlob rejects oversized existing cache entries by size before reading and replaces them',async()=>{
  const dir=tmpDir()
  const bytes=pngBytes(100,50)
  const id=createHash('sha256').update(bytes).digest('hex')
  const dest=join(dir,id)
  writeFileSync(dest,'')
  truncateSync(dest,MAX_BLOB_BYTES+1)
  expect(await stageImageBlob({id,mime:'image/png',bytes},dir)).toBe(true)
  expect(new Uint8Array(readFileSync(dest))).toEqual(bytes)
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

 function repeatedReads(cachedInBlobDir:boolean){
  const bytes=new Uint8Array(1024*1024)
  bytes.set(pngBytes(1600,900))
  const blob=imageBlob(bytes,'image/png')!
  const injected:string[]=[]
  let loads=0
  const proxy=new TspProxy({workers:()=>[],action:()=>{},loadReadImage:async path=>{
   loads++
   return {kind:'blob',...blob,bytes:bytes.slice(),cachedInBlobDir,path,name:basename(path)}
  }},frame=>injected.push(frame))
  proxy.output(Buffer.from(apc('o',{id:'acp',role:'acp'})))
  let s=0
  const add=(parent:string,node:{id:string;k:string;p?:object;c?:object[]})=>
   proxy.output(Buffer.from(apc('f',{sf:'acp',s:++s,ops:[['add',node.id,parent,null,node]]})))
  add('acp',{id:'main',k:'col',c:[{id:'turn',k:'col',p:{role:'omp.turn'}}]})
  proxy.input(Buffer.from('show the banner\r'))
  const read=async (id:string)=>{
   add('turn',{id,k:'tool',p:{title:'Read',target:'banner.png',status:'done'}})
   await Bun.sleep(0)
  }
  const gallery=proxy['readPreviews']
  const retainedBytes=()=>{
   let total=0
   for(const group of gallery['entries'].values())for(const {loaded} of group.values()){
    if(loaded&&'bytes'in loaded)total+=loaded.bytes?.byteLength??0
   }
   return total
  }
  const reply=(have:string[])=>proxy.input(Buffer.from(apc('r',{r:'blobs',have})))
  return {proxy,read,reply,blob,injected,gallery,retainedBytes,loads:()=>loads}
 }

 for(const mode of ['uncached','hit','miss']){
  test(`12 sequential 1 MiB reads keep one intact preview and zero published bytes (cache ${mode})`,async()=>{
   const {proxy,read,reply,blob,injected,gallery,retainedBytes,loads}=repeatedReads(mode!=='uncached')
   await read('r0')
   const frames=parseFrames(injected)
   const mounted=frames.filter(f=>f.verb==='f').flatMap(f=>JSON.parse(f.rest).ops)
    .find(op=>op[0]==='add'&&op[1]==='orch.read.img.r0.gallery')[4]
   expect(mounted.c[0].c[0].p).toMatchObject({role:'omp.reads.image',blob:blob.id,w:1600,h:900,alt:'banner.png'})
   if(mode!=='uncached'){
    expect(gallery.blob(blob.id)?.bytes.byteLength).toBe(1024*1024)
    expect(frames.some(f=>f.verb==='b')).toBe(false)
    expect(reply(mode==='hit'?[blob.id]:[])).toHaveLength(0)
   }
   for(let i=0;i<12;i++){
    if(i)await read('r'+i)
    expect(retainedBytes()).toBe(0)
    expect(gallery.blob(blob.id)).toBeUndefined()
   }
   expect(loads()).toBe(12)
   expect(gallery['entries'].size).toBe(12)
   gallery.invalidate()
   expect(proxy['readPreviewOps']()).toEqual([])
   expect([...gallery['mounted'].values()].map(g=>g.node)).toEqual([mounted])
   expect(injected.filter(f=>f.startsWith('\x1b_tsp;q;'))).toEqual(mode==='uncached'?[]:[apc('q',{q:'blobs',ids:[blob.id]})])
   const sent=injected.filter(f=>f.startsWith('\x1b_tsp;b;')).join('')
   expect(sent).toBe(mode==='hit'?'':tspBlob(blob.bytes,blob.mime))
   expect(proxy['pendingControlFrames']).toHaveLength(0)
  })
 }

 test('a single cache miss publishes and releases all matching pending reads',async()=>{
  const {read,reply,blob,gallery,retainedBytes,injected}=repeatedReads(true)
  await read('first')
  await read('second')
  expect(reply([])).toHaveLength(0)
  expect(injected.filter(f=>f.startsWith('\x1b_tsp;b;')).join('')).toBe(tspBlob(blob.bytes,blob.mime))
  expect(retainedBytes()).toBe(0)
  expect(gallery.blob(blob.id)).toBeUndefined()
 })

 test('gone drops pending bytes when the last matching read disappears',async()=>{
  const {proxy,read,reply,blob,gallery,retainedBytes,injected}=repeatedReads(true)
  await read('first')
  await read('second')
  const gone=(id:string)=>proxy.input(Buffer.from(apc('e',{sf:'acp',ev:'gone',ids:[id]})))
  gone('first')
  expect(gallery.blob(blob.id)?.bytes.byteLength).toBe(1024*1024)
  gone('second')
  expect(retainedBytes()).toBe(0)
  expect(gallery.blob(blob.id)).toBeUndefined()
  expect(reply([])).toHaveLength(0)
  expect(parseFrames(injected).some(f=>f.verb==='b')).toBe(false)
 })

 test('reset and surface close drop pending queries and their bytes',async()=>{
  for(const reset of [true,false]){
   const {proxy,read,reply,blob,gallery}=repeatedReads(true)
   await read('first')
   expect(gallery.blob(blob.id)).toBeDefined()
   if(reset)proxy.resetSession()
   else proxy.output(Buffer.from(apc('x',{id:'acp'})))
   expect(gallery.blob(blob.id)).toBeUndefined()
   expect(reply([])).toHaveLength(0)
   expect(Buffer.from(reply([])).toString()).toBe(apc('r',{r:'blobs',have:[]}))
  }
 })

 function cacheQueries(){
  const a=imageBlob(pngBytes(800,600),'image/png')!
  const b=imageBlob(pngBytes(640,480),'image/png')!
  const injected:string[]=[]
  const proxy=new TspProxy({workers:()=>[],action:()=>{},loadReadImage:async path=>{
   const name=basename(path)
   return {kind:'blob',...(name==='a.png'?a:b),path,name,cachedInBlobDir:true}
  }},frame=>injected.push(frame))
  proxy.output(Buffer.from(apc('o',{id:'acp',role:'acp'})))
  let s=0
  const read=async (target:string)=>{
   const tool={id:'read'+s,k:'tool',p:{title:'Read',target,status:'running'}}
   const ops=[['add','main','acp',null,{id:'main',k:'col',c:[tool]}]]
   proxy.output(Buffer.from(apc('f',{sf:'acp',s:++s,ops})))
   await Bun.sleep(0)
  }
  const reply=(have:string[])=>proxy.input(Buffer.from(apc('r',{r:'blobs',have})))
  const queries=()=>parseFrames(injected).filter(f=>f.verb==='q').flatMap(f=>JSON.parse(f.rest).ids)
  const sent=()=>injected.filter(f=>f.startsWith('\x1b_tsp;b;')).join('')
  return {proxy,gallery:proxy['readPreviews'],a,b,read,reply,queries,sent}
 }

 for(const chunked of [false,true]){
  test(`a ${chunked?'chunked':'plain'} child blob query precedes stale and active proxy queries in wire order`,async()=>{
   const {proxy,gallery,a,b,read,reply,queries,sent}=cacheQueries()
   const child={q:'blobs',ids:['first','second']}
   if(chunked){
    const json=JSON.stringify(child)
    const first='\x1b_tsp;q;c=child;m=1;'+json.slice(0,8)+'\x1b\\'
    const last='\x1b_tsp;q;c=child;'+json.slice(8)+'\x1b\\'
    const loading=read('a.png')
    expect(proxy.output(Buffer.from(first))).toHaveLength(0)
    await loading
    expect(queries()).toEqual([])
    expect(Buffer.from(proxy.output(Buffer.from(last))).toString()).toBe(first+last)
   }else{
    const frame=apc('q',child)
    expect(Buffer.from(proxy.output(Buffer.from(frame))).toString()).toBe(frame)
    await read('a.png')
   }
   proxy.resetSession()
   await read('b.png')
   expect(queries()).toEqual([a.id,b.id])
   const childReply=Buffer.from('\x1b]877;tsp;r;{ "r": "blobs", "have": ["second"] }\x1b\\')
   expect(Buffer.from(proxy.input(childReply,true))).toEqual(childReply)
   expect(reply([a.id])).toHaveLength(0)
   expect(sent()).toBe('')
   expect(gallery.blob(b.id)?.bytes).toEqual(b.bytes)
   expect(reply([])).toHaveLength(0)
   expect(sent()).toBe(tspBlob(b.bytes,b.mime))
   expect(gallery.blob(b.id)).toBeUndefined()
  })
 }

 test('a child query between two proxy queries passes through after the first preview is evicted',async()=>{
  const {proxy,gallery,a,read,reply,queries,sent}=cacheQueries()
  await read('a.png')
  proxy.output(Buffer.from(apc('q',{q:'blobs',ids:['child']})))
  proxy.input(Buffer.from(apc('e',{ev:'gone',sf:'acp',ids:['main']})))
  await read('a.png')
  expect(queries()).toEqual([a.id,a.id])
  expect(reply([])).toHaveLength(0)
  expect(Buffer.from(reply([])).toString()).toBe(apc('r',{r:'blobs',have:[]}))
  expect(gallery.blob(a.id)?.bytes).toEqual(a.bytes)
  expect(reply([a.id])).toHaveLength(0)
  expect(gallery.blob(a.id)).toBeUndefined()
  expect(sent()).toBe('')
 })

 for(const event of ['reset','gone']){
  test(`a late cache hit after ${event} cannot settle the next image before its own miss`,async()=>{
   const {proxy,gallery,a,b,read,reply,queries,sent}=cacheQueries()
   await read('a.png')
   if(event==='reset')proxy.resetSession()
   else proxy.input(Buffer.from(apc('e',{sf:'acp',ev:'gone',ids:['main']})))
   expect(gallery.blob(a.id)).toBeUndefined()
   await read('b.png')
   expect(queries()).toEqual([a.id,b.id])
   expect(reply([a.id])).toHaveLength(0)
   expect(sent()).toBe('')
   expect(gallery.blob(b.id)?.bytes).toEqual(b.bytes)
   expect(reply([])).toHaveLength(0)
   expect(sent()).toBe(tspBlob(b.bytes,b.mime))
   expect(gallery.blob(b.id)).toBeUndefined()
   expect(Buffer.from(reply([])).toString()).toBe(apc('r',{r:'blobs',have:[]}))
  })
 }

 test('stale misses across consecutive resets preserve a fresh query for the same image',async()=>{
  const {proxy,gallery,a,b,read,reply,queries,sent}=cacheQueries()
  await read('a.png')
  proxy.resetSession()
  await read('b.png')
  proxy.resetSession()
  await read('b.png')
  expect(queries()).toEqual([a.id,b.id,b.id])
  expect(reply([])).toHaveLength(0)
  expect(reply([])).toHaveLength(0)
  expect(gallery.blob(b.id)?.bytes).toEqual(b.bytes)
  expect(reply([b.id])).toHaveLength(0)
  expect(gallery.blob(b.id)).toBeUndefined()
  expect(sent()).toBe('')
 })

 for(const event of ['reset','gone']){
  test(`${event} drops a query held behind a partial APC without waiting for a reply`,async()=>{
   const {proxy,gallery,b,read,reply,queries,sent}=cacheQueries()
   const loading=read('a.png')
   const partial=apc('s',{})
   proxy.output(Buffer.from(partial.slice(0,-2)))
   await loading
   expect(queries()).toEqual([])
   expect(proxy['pendingControlFrames']).toHaveLength(1)
   if(event==='reset')proxy.resetSession()
   else proxy.input(Buffer.from(apc('e',{sf:'acp',ev:'gone',ids:['main']})))
   proxy.output(Buffer.from(partial.slice(-2)))
   await read('b.png')
   expect(queries()).toEqual([b.id])
   expect(reply([])).toHaveLength(0)
   expect(sent()).toBe(tspBlob(b.bytes,b.mime))
   expect(gallery.blob(b.id)).toBeUndefined()
  })
 }

 test('reopening a settled read never substitutes a replaced file, and a new read yields to its native image',async()=>{
  const dir=tmpDir(),path=join(dir,'my image.png'),blobDir=tmpDir()
  const original=pngBytes(20,10),replacement=pngBytes(40,30)
  const oldId=imageBlob(original,'image/png')!.id,newId=imageBlob(replacement,'image/png')!.id
  const injected:string[]=[],loads:ReturnType<typeof loadReadImagePreview>[]=[]
  const proxy=new TspProxy({workers:()=>[],action(){},loadReadImage:path=>{
   const load=loadReadImagePreview(path,blobDir)
   loads.push(load)
   return load
  }},frame=>injected.push(frame))
  const open=()=>proxy.output(Buffer.from(apc('o',{id:'acp',role:'acp'})))
  const output=(s:number,...ops:any[])=>Buffer.from(proxy.output(Buffer.from(apc('f',{sf:'acp',s,ops})))).toString()
  const read=(id:string,status:string)=>({id,k:'tool',p:{title:'Read',target:'`'+path+'`',status}})
  const main=(status:string)=>output(1,['add','main','acp',null,{id:'main',k:'col',c:[read('old',status)]}])
  writeFileSync(path,original)
  open()
  main('running')
  await Promise.all(loads)
  await Bun.sleep(0)
  expect(injected.join('')).toContain(oldId)
  injected.length=0
  writeFileSync(path,replacement)
  open()
  output(1,['add','main','acp',null,{id:'main',k:'col'}])
  output(2,['add','old','main',null,read('old','done')])
  output(3,['set','old',{href:pathToFileURL(path).href}])
  expect(loads).toHaveLength(1)
  expect(injected.join('')).not.toContain('orch.read.img.old')
  proxy.input(Buffer.from('show the new image\r'))
  output(4,['add','new','main',null,read('new','done')])
  await Promise.all(loads)
  await Bun.sleep(0)
  expect(loads).toHaveLength(2)
  expect(injected.join('')).toContain(newId)
  expect(injected.join('')).toContain('orch.read.img.new')
  const native={id:'native',k:'image',p:{role:'omp.reads.image',path,blob:'native-copy'}}
  expect(output(5,['add','native','new',null,native])).toContain('["del","orch.read.img.new"]')
  expect(loads).toHaveLength(2)
 })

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
     {id:'t1',k:'tool',p:{title:'Read',target:imgPath,status:'running'}},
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
   {id:'r1',k:'tool',p:{title:'Read',target:singlePath,status:'running'}},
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

 test('native grouped reads never load heading abbreviations from the working directory',async()=>{
  for(const source of ['path','alt','blob']){
   const {dir,main,loaded,added}=groupedRead()
   const native=['a.svg','b.svg'].map(name=>({id:name,k:'image',p:{
    role:'omp.reads.image',blob:'native-'+name,...(source==='blob'?{}:{[source]:join(dir,'sub',name)})
   }}))
   main({target:'a.svg, b.svg'},[{id:'pictures',k:'row',p:{role:'omp.reads.images'},c:native}])
   await Bun.sleep(0)
   expect(loaded).toEqual([])
   expect(added()).toEqual([])
  }
 })

 test('grouped native paths match the shortest distinguishing suffix without loading cwd lookalikes',()=>{
  const {dir,main,loaded}=groupedRead()
  const native=['a','b'].map(id=>({id,k:'image',p:{role:'omp.reads.image',blob:id,path:join(dir,'root',id,'icon.svg')}}))
  main({target:'a/icon.svg, b/icon.svg, other/icon.svg'},native)
  expect(loaded).toEqual([join(dir,'other','icon.svg')])
 })

 test('a native image outside the tool suppresses abbreviated targets only in its own turn',()=>{
  const {dir,output,loaded}=groupedRead()
  const read=(id:string)=>({id,k:'tool',p:{title:'Read',target:'a.png',status:'running'}})
  output(['add','main','acp',null,{id:'main',k:'col',c:[
   {id:'one',k:'col',p:{role:'omp.user'}},read('r1'),{id:'native',k:'image',p:{path:join(dir,'sub','a.png')}},
   {id:'two',k:'col',p:{role:'omp.user'}},read('r2'),
  ]}])
  expect(loaded).toEqual([join(dir,'a.png')])
 })

 test('late native read images use alt paths to suppress only their own grouped fallback',async()=>{
  const {main,output,added}=groupedRead()
  main({target:'`dir/my image.png`, `other/my image.png`'},[])
  await Bun.sleep(0)
  const gallery=added().find(n=>n.p?.role==='omp.reads')
  expect(gallery.c[0].c).toHaveLength(2)
  const native=(id:string,alt:string)=>['add',id,'body',null,{id,k:'image',p:{role:'omp.reads.image',alt,blob:id}}]
  const first=output(native('n1','dir/my image.png'))
  expect(first).toContain(JSON.stringify(['del',gallery.c[0].c[0].id]))
  expect(first).not.toContain(JSON.stringify(['del',gallery.id]))
  expect(output(native('n2','other/my image.png'))).toContain(JSON.stringify(['del',gallery.id]))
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
     {id:'t1',k:'tool',p:{title:'Read',target:icon,status:'running'}},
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
   expect(proxy['readPreviews'].blob(loaded.id)).toBeUndefined()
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

 test('tall and wide gallery originals render without transcoding and yield to native images',async()=>{
  const dir=tmpDir(),blobDir=tmpDir()
  const tallPath=join(dir,'tall.png'),widePath=join(dir,'wide.png')
  const tallBytes=pngBytes(1440,8000),wideBytes=pngBytes(5000,1000)
  writeFileSync(tallPath,tallBytes)
  writeFileSync(widePath,wideBytes)
  const tallId=createHash('sha256').update(tallBytes).digest('hex')
  const wideId=createHash('sha256').update(wideBytes).digest('hex')
  let transcodes=0
  const tall=await loadReadImagePreview(tallPath,blobDir,async()=>{transcodes++;return undefined})
  const wide=await loadReadImagePreview(widePath,blobDir,async()=>{transcodes++;return undefined})
  expect(tall?.kind).toBe('blob')
  expect(wide?.kind).toBe('blob')
  expect(transcodes).toBe(0)
  const injected:string[]=[]
  const mounted=Promise.withResolvers<void>()
  const proxy=new TspProxy({workers:()=>[],action:()=>{},loadReadImage:async path=>path===tallPath?tall:wide},frame=>{
   injected.push(frame)
   const ops=parseFrames([frame]).filter(f=>f.verb==='f').flatMap(f=>JSON.parse(f.rest).ops)
   if(ops.some(op=>op[0]==='add'&&op[1]==='orch.read.img.read.gallery'))mounted.resolve()
  })
  proxy.currentCwd=dir
  proxy.output(Buffer.from(apc('o',{id:'acp',role:'acp'})))
  proxy.input(Buffer.from(apc('r',{r:'hello',kinds:['image'],credits:32})))
  proxy.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[
   ['add','main','acp',null,{id:'main',k:'col',c:[
    {id:'read',k:'tool',p:{title:'Read',target:'tall.png, wide.png',status:'running'},c:[{id:'body',k:'col',c:[]}]},
   ]}],
  ]})))
  await mounted.promise
  const galleryOps=parseFrames(injected.splice(0)).filter(f=>f.verb==='f').flatMap(f=>JSON.parse(f.rest).ops)
  const gallery=galleryOps.find(op=>op[0]==='add'&&op[1]==='orch.read.img.read.gallery')?.[4]
  expect(gallery).toBeDefined()
  expect(gallery.c.map((node:any)=>node.p.role)).toEqual(['omp.reads.images'])
  expect(gallery.c[0].c.map((node:any)=>[node.p.alt,node.p.w,node.p.h,node.p.blob])).toEqual([
   ['tall.png',1440,8000,tallId],
   ['wide.png',5000,1000,wideId],
  ])
  const nativeOut=Buffer.from(proxy.output(Buffer.from(apc('f',{sf:'acp',s:2,ops:[
   ['add','native','body',null,{id:'native',k:'image',p:{role:'omp.reads.image',path:tallPath,blob:'native-copy'}}],
  ]})))).toString()
  const nativeOps=parseFrames([...injected.splice(0),nativeOut]).filter(f=>f.verb==='f').flatMap(f=>JSON.parse(f.rest).ops)
  expect(nativeOps).toContainEqual(['del','orch.read.img.read.pic'])
  expect(nativeOps).not.toContainEqual(['del','orch.read.item.1.read.pic'])
 })
})
