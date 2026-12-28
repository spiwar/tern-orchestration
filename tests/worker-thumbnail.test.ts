import {afterAll,describe,expect,test} from 'bun:test'
import {createHash} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {mkdir,readFile,rm,truncate,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {encodePng} from '../src/composer-media-drop'
import {MAX_MEDIA_BYTES,MAX_SVG_BYTES} from '../src/read-image-preview'
import type {ToolEvent} from '../src/types'
import {captureWorkerThumbnail,originalImageAvailable,workerImagePath} from '../src/worker-thumbnail'

const root=mkdtempSync(join(tmpdir(),'tern-thumb-'))
let counter=0
const temp=(name:string)=>join(root,`${++counter}-${name}`)
afterAll(()=>rmSync(root,{recursive:true,force:true}))

const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex')

function pngBytes(width:number,height:number,color:(x:number,y:number)=>readonly [number,number,number]=()=>[40,120,200]){
 const rgba=new Uint8Array(width*height*4)
 for(let y=0;y<height;y++){
  for(let x=0;x<width;x++){
   const [r,g,b]=color(x,y)
   rgba.set([r,g,b,255],(y*width+x)*4)
  }
 }
 return encodePng(rgba,width,height)
}

function noisePng(width:number,height:number){
 let seed=0x9e3779b9
 return pngBytes(width,height,()=>{
  seed=(Math.imul(seed,1664525)+1013904223)>>>0
  return [seed>>>24,(seed>>>16)&255,(seed>>>8)&255]
 })
}

function tool(overrides:Partial<ToolEvent>={}):ToolEvent{
 return {workerId:'w',dispatchId:'d',label:'Read',state:'ok',t0:1,t1:2,...overrides}
}

describe('workerImagePath',()=>{
 test('resolves local image read targets against the worker worktree',()=>{
  const cwd=join(root,'work')
  const linked={type:'content',content:{type:'resource_link',uri:'shots/linked.png',name:'shots/linked.png'}}
  const cases:Array<{name:string;tool:ToolEvent;cwd?:string;expected?:string}>=[
   {name:'content resource link',tool:tool({kind:'read',label:'View Image',content:[linked]}),cwd,expected:join(cwd,'shots','linked.png')},
   {name:'direct resource link',tool:tool({kind:'read',label:'Read',content:[{type:'resource_link',uri:'shots/direct.png'}],cwd}),expected:join(cwd,'shots','direct.png')},
   {name:'file URL resource link',tool:tool({kind:'read',label:'Read',content:[{type:'content',content:{type:'resource_link',uri:pathToFileURL(join(cwd,'linked-url.png')).href}}],cwd}),expected:join(cwd,'linked-url.png')},
   {name:'label path',tool:tool({kind:'read',label:'View Image shots/label.png'}),cwd,expected:join(cwd,'shots','label.png')},
   {name:'tool cwd fallback',tool:tool({kind:'read',label:'View Image shots/tool.png',cwd}),expected:join(cwd,'shots','tool.png')},
   {name:'explicit worktree cwd wins',tool:tool({kind:'read',label:'View Image shots/w.png',cwd:join(root,'other')}),cwd,expected:join(cwd,'shots','w.png')},
   {name:'local file URL target',tool:tool({kind:'read',label:'View Image',target:pathToFileURL(join(cwd,'url.png')).href}),cwd,expected:join(cwd,'url.png')},
   {name:'target path',tool:tool({kind:'read',label:'Read',target:'shots/target.jpg'}),cwd,expected:join(cwd,'shots','target.jpg')},
   {name:'files entry',tool:tool({kind:'read',label:'Read',files:['shots/file.webp']}),cwd,expected:join(cwd,'shots','file.webp')},
   {name:'location entry',tool:tool({kind:'read',label:'Read',locations:[{path:'shots/loc.gif'}]}),cwd,expected:join(cwd,'shots','loc.gif')},
   {name:'svg',tool:tool({kind:'read',label:'Read',target:'icon.svg'}),cwd,expected:join(cwd,'icon.svg')},
   {name:'remote URL',tool:tool({kind:'read',label:'Read',target:'https://example.org/a.png'}),cwd},
   {name:'file URL with host',tool:tool({kind:'read',label:'Read',target:'file://server/share/a.png'}),cwd},
   {name:'UNC path',tool:tool({kind:'read',label:'Read',target:'\\\\server\\share\\a.png'}),cwd},
   {name:'slash UNC path',tool:tool({kind:'read',label:'Read',target:'//server/share/a.png'}),cwd},
   {name:'device path',tool:tool({kind:'read',label:'Read',target:'\\\\?\\C:\\a.png'}),cwd},
   {name:'media path',tool:tool({kind:'read',label:'Read',target:'clip.mp4'}),cwd},
   {name:'text path',tool:tool({kind:'read',label:'Read',target:'notes.txt'}),cwd},
   {name:'execute tool',tool:tool({kind:'execute',label:'Read',target:'a.png'}),cwd},
   {name:'command kind',tool:tool({kind:'command',label:'View Image a.png',target:'a.png'}),cwd},
   {name:'nonzero exit',tool:tool({kind:'read',label:'View Image a.png',target:'a.png',exitCode:1}),cwd},
   {name:'bash label',tool:tool({kind:'read',label:'bash cat a.png',target:'a.png'}),cwd},
   {name:'failed read',tool:tool({kind:'read',label:'Read',target:'a.png',state:'err'}),cwd},
   {name:'remote resource link does not fall back to its name',tool:tool({kind:'read',label:'Read',content:[{type:'content',content:{type:'resource_link',uri:'https://example.org/a.png',name:'a.png'}}]}),cwd},
  ]
  for(const item of cases)expect(workerImagePath(item.tool,item.cwd),item.name).toBe(item.expected)
 })
})

describe('captureWorkerThumbnail',()=>{
 test('captures bounded webp thumbnails from generated PNGs without enlargement',async()=>{
  const cases=[
   {width:1200,height:800,side:640},
   {width:120,height:60,side:120},
   {width:800,height:800,side:640},
  ]
  for(const item of cases){
   const file=temp(`shot-${item.width}x${item.height}.png`)
   const original=pngBytes(item.width,item.height,(x,y)=>[x%256,y%256,(x+y)%256])
   await writeFile(file,original)
   const result=await captureWorkerThumbnail(file)
   expect(result).toBeDefined()
   const {thumbnail,bytes}=result!
   expect(thumbnail.mime).toBe('image/webp')
   expect(thumbnail.width).toBe(item.width)
   expect(thumbnail.height).toBe(item.height)
   expect(thumbnail.path).toBe(file)
   expect(thumbnail.sourceHash).toBe(sha(original))
   expect(thumbnail.id).toBe(sha(bytes))
   expect(bytes.byteLength).toBeGreaterThan(0)
   expect(bytes.byteLength).toBeLessThanOrEqual(256*1024)
   expect(Buffer.from(bytes.subarray(0,4)).toString('ascii')).toBe('RIFF')
   expect(Buffer.from(bytes.subarray(8,12)).toString('ascii')).toBe('WEBP')
   const meta=await new Bun.Image(bytes).metadata()
   expect(meta.format).toBe('webp')
   expect(Math.max(meta.width,meta.height)).toBe(item.side)
   if(item.width>=item.height){
    expect(meta.width).toBe(item.side)
    expect(Math.abs(meta.height-Math.round(item.height*item.side/item.width))).toBeLessThanOrEqual(1)
   }else{
    expect(meta.height).toBe(item.side)
    expect(Math.abs(meta.width-Math.round(item.width*item.side/item.height))).toBeLessThanOrEqual(1)
   }
  }
 })

 test('thumbnail bytes track source image data and stay bounded for noise',async()=>{
  const red=temp('red.png'),blue=temp('blue.png'),noise=temp('noise.png')
  await writeFile(red,pngBytes(320,200,()=>[255,0,0]))
  await writeFile(blue,pngBytes(320,200,()=>[0,0,255]))
  await writeFile(noise,noisePng(640,640))
  const a=await captureWorkerThumbnail(red)
  const b=await captureWorkerThumbnail(blue)
  const n=await captureWorkerThumbnail(noise)
  expect(a).toBeDefined()
  expect(b).toBeDefined()
  expect(n).toBeDefined()
  expect(a!.bytes).not.toEqual(b!.bytes)
  expect(a!.thumbnail.id).not.toBe(b!.thumbnail.id)
  expect(a!.thumbnail.sourceHash).not.toBe(b!.thumbnail.sourceHash)
  const again=await captureWorkerThumbnail(red)
  expect(again!.thumbnail).toEqual(a!.thumbnail)
  expect(again!.bytes).toEqual(a!.bytes)
  expect(n!.bytes.byteLength).toBeLessThanOrEqual(256*1024)
  const meta=await new Bun.Image(n!.bytes).metadata()
  expect(meta.width).toBe(640)
  expect(meta.height).toBe(640)
  expect(n!.thumbnail.width).toBe(640)
  expect(n!.thumbnail.height).toBe(640)
 })

 test('accepts wide originals beyond the 4096px transport cap',async()=>{
  const file=temp('wide.png')
  const original=pngBytes(5000,50,(x,y)=>[x%256,y%256,80])
  await writeFile(file,original)
  const result=await captureWorkerThumbnail(file)
  expect(result).toBeDefined()
  expect(result!.thumbnail.width).toBe(5000)
  expect(result!.thumbnail.height).toBe(50)
  expect(result!.thumbnail.path).toBe(file)
  expect(result!.thumbnail.sourceHash).toBe(sha(original))
  expect(result!.thumbnail.id).toBe(sha(result!.bytes))
  expect(result!.bytes.byteLength).toBeLessThanOrEqual(256*1024)
  const meta=await new Bun.Image(result!.bytes).metadata()
  expect(meta.format).toBe('webp')
  expect(meta.width).toBe(640)
  expect(Math.abs(meta.height-Math.round(50*640/5000))).toBeLessThanOrEqual(1)
  expect(await originalImageAvailable(result!.thumbnail)).toBe(true)
 })

 test('captures JPEG, WebP and GIF originals',async()=>{
  const source=pngBytes(360,240,(x,y)=>[x%256,y%256,90])
  const jpeg=temp('shot.jpg'),webp=temp('shot.webp'),gif=temp('tiny.gif')
  await writeFile(jpeg,await new Bun.Image(source).jpeg({quality:85}).bytes())
  await writeFile(webp,await new Bun.Image(source).webp({quality:85}).bytes())
  await writeFile(gif,Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64'))
  for(const [file,width,height] of [[jpeg,360,240],[webp,360,240],[gif,1,1]] as const){
   const result=await captureWorkerThumbnail(file)
   expect(result).toBeDefined()
   expect(result!.thumbnail.width).toBe(width)
   expect(result!.thumbnail.height).toBe(height)
   expect(result!.thumbnail.mime).toBe('image/webp')
   expect(result!.thumbnail.path).toBe(file)
   expect(result!.thumbnail.sourceHash).toBe(sha(await readFile(file)))
   expect(result!.thumbnail.id).toBe(sha(result!.bytes))
   const meta=await new Bun.Image(result!.bytes).metadata()
   expect(meta.format).toBe('webp')
   expect(Math.max(meta.width,meta.height)).toBeLessThanOrEqual(640)
  }
 })

 test('handles bounded validated SVG originals with parsed dimensions',async()=>{
  const sized=temp('icon.svg'),view=temp('view.svg'),bare=temp('bare.svg'),bad=temp('bad.svg'),big=temp('big.svg')
  await writeFile(sized,'<svg xmlns="http://www.w3.org/2000/svg" width="320px" height="180"><rect width="320" height="180" fill="red"/></svg>')
  await writeFile(view,'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 16"><circle cx="12" cy="8" r="6"/></svg>')
  await writeFile(bare,'<svg xmlns="http://www.w3.org/2000/svg"></svg>')
  await writeFile(bad,'<div>not svg</div>')
  await writeFile(big,Buffer.concat([Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">'),Buffer.alloc(MAX_SVG_BYTES,0x20)]))
  for(const [file,width,height] of [[sized,320,180],[view,24,16],[bare,300,150]] as const){
   const original=await readFile(file)
   const result=await captureWorkerThumbnail(file)
   expect(result).toBeDefined()
   expect(result!.thumbnail).toMatchObject({mime:'image/svg+xml',width,height,path:file,sourceHash:sha(original),id:sha(original)})
   expect(Buffer.compare(Buffer.from(result!.bytes),original)).toBe(0)
  }
  expect(await captureWorkerThumbnail(bad)).toBeUndefined()
  expect(await captureWorkerThumbnail(big)).toBeUndefined()
 })

 test('returns undefined for missing, invalid, oversized and unsafe inputs',async()=>{
  const valid=pngBytes(20,20)
  const bad=temp('bad.png'),text=temp('notes.txt'),directory=temp('dir.png'),oversized=temp('huge.png'),empty=temp('empty.png')
  await writeFile(bad,Buffer.from('not an image'))
  await writeFile(text,valid)
  await writeFile(empty,new Uint8Array(0))
  await mkdir(directory)
  await writeFile(oversized,valid)
  await truncate(oversized,MAX_MEDIA_BYTES+1)
  expect(await captureWorkerThumbnail(temp('missing.png'))).toBeUndefined()
  expect(await captureWorkerThumbnail(bad)).toBeUndefined()
  expect(await captureWorkerThumbnail(text)).toBeUndefined()
  expect(await captureWorkerThumbnail(empty)).toBeUndefined()
  expect(await captureWorkerThumbnail(directory)).toBeUndefined()
  expect(await captureWorkerThumbnail(oversized)).toBeUndefined()
  const good=temp('good.png')
  await writeFile(good,valid)
  expect(await captureWorkerThumbnail('good.png')).toBeUndefined()
  expect(await captureWorkerThumbnail(pathToFileURL(good).href)).toBeUndefined()
  expect(await captureWorkerThumbnail('\\\\server\\share\\a.png')).toBeUndefined()
  expect(await captureWorkerThumbnail('\\\\?\\C:\\a.png')).toBeUndefined()
  expect(await captureWorkerThumbnail(good+'\n')).toBeUndefined()
  expect(await captureWorkerThumbnail(good+'\0')).toBeUndefined()
  if(process.platform==='win32')expect(await captureWorkerThumbnail(join(root,'NUL.png'))).toBeUndefined()
  expect(await captureWorkerThumbnail(good)).toBeDefined()
 })
})

describe('originalImageAvailable',()=>{
 test('verifies the original hash from current file contents and detects overwrite',async()=>{
  const file=temp('changing.png')
  const first=pngBytes(40,30,()=>[255,0,0])
  await writeFile(file,first)
  const captured=await captureWorkerThumbnail(file)
  expect(captured).toBeDefined()
  const thumbnail=captured!.thumbnail
  expect(await originalImageAvailable(thumbnail)).toBe(true)
  await writeFile(file,pngBytes(40,30,()=>[0,255,0]))
  expect(await originalImageAvailable(thumbnail)).toBe(false)
  const replaced=await captureWorkerThumbnail(file)
  expect(replaced).toBeDefined()
  expect(replaced!.thumbnail.sourceHash).not.toBe(thumbnail.sourceHash)
  expect(replaced!.thumbnail.id).not.toBe(thumbnail.id)
  expect(await originalImageAvailable(thumbnail)).toBe(false)
  expect(await originalImageAvailable(replaced!.thumbnail)).toBe(true)
  await writeFile(file,first)
  expect(await originalImageAvailable(thumbnail)).toBe(true)
  await rm(file)
  expect(await originalImageAvailable(thumbnail)).toBe(false)
  expect(await originalImageAvailable(replaced!.thumbnail)).toBe(false)
 })

 test('rejects unsafe, missing, malformed and mismatched references',async()=>{
  const file=temp('orig.png')
  await writeFile(file,pngBytes(30,20))
  const captured=await captureWorkerThumbnail(file)
  expect(captured).toBeDefined()
  const thumbnail=captured!.thumbnail
  expect(await originalImageAvailable({...thumbnail,path:'relative.png'})).toBe(false)
  expect(await originalImageAvailable({...thumbnail,path:pathToFileURL(file).href})).toBe(false)
  expect(await originalImageAvailable({...thumbnail,path:'\\\\server\\share\\a.png'})).toBe(false)
  expect(await originalImageAvailable({...thumbnail,path:'\\\\?\\C:\\a.png'})).toBe(false)
  expect(await originalImageAvailable({...thumbnail,path:root})).toBe(false)
  expect(await originalImageAvailable({...thumbnail,path:temp('missing.png')})).toBe(false)
  expect(await originalImageAvailable({...thumbnail,sourceHash:'abc'})).toBe(false)
  expect(await originalImageAvailable({...thumbnail,sourceHash:sha(pngBytes(30,20,()=>[1,2,3]))})).toBe(false)
  expect(await originalImageAvailable({...thumbnail,sourceHash:thumbnail.sourceHash.toUpperCase()})).toBe(true)
  const svg=temp('orig.svg')
  await writeFile(svg,'<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>')
  const svgCaptured=await captureWorkerThumbnail(svg)
  expect(svgCaptured).toBeDefined()
  expect(await originalImageAvailable(svgCaptured!.thumbnail)).toBe(true)
  await writeFile(svg,'<svg xmlns="http://www.w3.org/2000/svg" width="11" height="10"/>')
  expect(await originalImageAvailable(svgCaptured!.thumbnail)).toBe(false)
 })
})
