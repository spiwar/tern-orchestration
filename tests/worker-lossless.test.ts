import {describe,expect,test} from 'bun:test'
import {createHash} from 'node:crypto'
import {deflateSync} from 'node:zlib'
import {pngChunk} from '../src/png'
import {MAX_BLOB_BYTES} from '../src/read-image-preview'
import {losslessPreview} from '../src/worker-lossless'

const signature=Buffer.from('89504e470d0a1a0a','hex')

function rawRows(width:number,height:number,channels:number,pixel:(x:number,y:number)=>readonly number[]){
 const stride=width*channels+1
 const raw=Buffer.alloc(stride*height)
 for(let y=0;y<height;y++)for(let x=0;x<width;x++)raw.set(pixel(x,y),y*stride+1+x*channels)
 return raw
}

function rgbaPng(width:number,height:number,pixel:(x:number,y:number)=>readonly [number,number,number,number]){
 return buildPng(width,height,6,rawRows(width,height,4,pixel))
}

function buildPng(width:number,height:number,colorType:number,raw:Buffer,options:{bitDepth?:number;interlace?:number;before?:Buffer[];after?:Buffer[]}={}){
 const ihdr=Buffer.alloc(13)
 ihdr.writeUInt32BE(width,0);ihdr.writeUInt32BE(height,4)
 ihdr[8]=options.bitDepth??8;ihdr[9]=colorType;ihdr[10]=0;ihdr[11]=0;ihdr[12]=options.interlace??0
 return Buffer.concat([signature,pngChunk('IHDR',ihdr),...(options.before??[]),pngChunk('IDAT',deflateSync(raw)),...(options.after??[]),pngChunk('IEND',Buffer.alloc(0))])
}

function exifOrientation(value:number){
 const data=Buffer.alloc(26)
 data[0]=0x49;data[1]=0x49;data[2]=0x2a;data[3]=0
 data.writeUInt32LE(8,4)
 data.writeUInt16LE(1,8)
 data.writeUInt16LE(0x0112,10)
 data.writeUInt16LE(3,12)
 data.writeUInt32LE(1,14)
 data.writeUInt16LE(value,18)
 data.writeUInt32LE(0,22)
 return data
}

async function expectLossless(original:Uint8Array,width:number,height:number){
 const blob=await losslessPreview(original,'image/png',width,height)
 expect(blob).toBeDefined()
 expect(blob!.mime).toBe('image/webp')
 expect(blob!.id).toBe(createHash('sha256').update(blob!.bytes).digest('hex'))
 expect(blob!.bytes.byteLength).toBeLessThanOrEqual(MAX_BLOB_BYTES)
 expect(Buffer.from(blob!.bytes.subarray(12,16)).toString('ascii')).toBe('VP8L')
 const meta=await new Bun.Image(blob!.bytes).metadata()
 expect(meta.format).toBe('webp')
 expect([meta.width,meta.height]).toEqual([width,height])
 const [source,target]=await Promise.all([
  new Bun.Image(original,{maxPixels:16<<20,autoOrient:false}).png().bytes(),
  new Bun.Image(blob!.bytes,{maxPixels:16<<20,autoOrient:false}).png().bytes(),
 ])
 expect(Buffer.compare(Buffer.from(source),Buffer.from(target))).toBe(0)
 return blob!
}

describe('losslessPreview',()=>{
 test('losslessly converts ordinary 8-bit PNG color types and preserves alpha',async()=>{
  const rgba=rgbaPng(3,2,(x,y)=>x===0&&y===0?[0,0,0,0]:[10+x*30,20+y*40,60,x===1?128:255])
  await expectLossless(rgba,3,2)
  const gray=buildPng(2,2,0,rawRows(2,2,1,(x,y)=>[(x+y*2)*60]))
  await expectLossless(gray,2,2)
  const rgb=buildPng(2,1,2,rawRows(2,1,3,x=>[10+x*100,20,30]))
  await expectLossless(rgb,2,1)
  const grayAlpha=buildPng(2,1,4,rawRows(2,1,2,x=>[x?200:10,x?128:255]))
  await expectLossless(grayAlpha,2,1)
  const palette=buildPng(2,1,3,rawRows(2,1,1,x=>[x]),{before:[pngChunk('PLTE',Buffer.from([255,0,0,0,0,255]))]})
  await expectLossless(palette,2,1)
 })

 test('accepts standard sRGB metadata and rejects nonstandard gamma',async()=>{
  const raw=rawRows(2,1,4,x=>[20+x*30,40,60,255])
  const gamma=Buffer.alloc(4)
  gamma.writeUInt32BE(45455)
  const before=[pngChunk('sRGB',Buffer.of(0)),pngChunk('gAMA',gamma)]
  await expectLossless(buildPng(2,1,6,raw,{before}),2,1)
  gamma.writeUInt32BE(50000)
  const nonstandard=buildPng(2,1,6,raw,{before:[pngChunk('gAMA',gamma)]})
  expect(await losslessPreview(nonstandard,'image/png',2,1)).toBeUndefined()
 })

 test('accepts harmless orientation metadata',async()=>{
  const png=rgbaPng(2,1,x=>[20+x*30,40,60,255])
  const oriented=buildPng(2,1,6,rawRows(2,1,4,x=>[20+x*30,40,60,255]),{before:[pngChunk('eXIf',exifOrientation(1))]})
  await expectLossless(oriented,2,1)
  expect(await losslessPreview(png,'image/png',2,1)).toBeDefined()
 })

 test('rejects unsupported formats, profiles, animation, orientation and oversized budgets',async()=>{
  const png=rgbaPng(2,1,x=>[20+x*30,40,60,255])
  const raw=rawRows(2,1,4,x=>[20+x*30,40,60,255])
  expect(await losslessPreview(png,'image/jpeg',2,1)).toBeUndefined()
  expect(await losslessPreview(png,'image/png',3,1)).toBeUndefined()
  expect(await losslessPreview(Buffer.from('not a png'),'image/png',2,1)).toBeUndefined()
  const high=buildPng(2,1,2,rawRows(2,1,6,x=>[20+x*30,40,60,1,2,3]),{bitDepth:16})
  expect(await losslessPreview(high,'image/png',2,1)).toBeUndefined()
  const low=buildPng(2,1,0,Buffer.from([0,0]),{bitDepth:4})
  expect(await losslessPreview(low,'image/png',2,1)).toBeUndefined()
  for(const type of ['iCCP','sRGB','gAMA','cHRM','cICP','mDCV','cLLI']){
   const profile=buildPng(2,1,6,raw,{before:[pngChunk(type,Buffer.from([1,2,3]))]})
   expect(await losslessPreview(profile,'image/png',2,1),type).toBeUndefined()
  }
  for(const type of ['acTL','fcTL','fdAT']){
   const animated=buildPng(2,1,6,raw,{before:[pngChunk(type,Buffer.alloc(8))]})
   expect(await losslessPreview(animated,'image/png',2,1),type).toBeUndefined()
  }
  const rotated=buildPng(2,1,6,raw,{before:[pngChunk('eXIf',exifOrientation(6))]})
  expect(await losslessPreview(rotated,'image/png',2,1)).toBeUndefined()
  const unknownCritical=buildPng(2,1,6,raw,{before:[pngChunk('ABCD',Buffer.from([1]))]})
  expect(await losslessPreview(unknownCritical,'image/png',2,1)).toBeUndefined()
  const wide=buildPng(16384,1,6,Buffer.from([0]))
  expect(await losslessPreview(wide,'image/png',16384,1)).toBeUndefined()
  const tooManyPixels=buildPng(4097,4096,6,Buffer.from([0]))
  expect(await losslessPreview(tooManyPixels,'image/png',4097,4096)).toBeUndefined()
  const corrupt=Buffer.from(png);corrupt[corrupt.length-1]^=1
  expect(await losslessPreview(corrupt,'image/png',2,1)).toBeUndefined()
  expect(await losslessPreview(png.subarray(0,png.length-4),'image/png',2,1)).toBeUndefined()
 })

 test('rejects PNGs that would silently lose transparent color data',async()=>{
  const rgba=rgbaPng(2,1,x=>x?[0,0,0,0]:[255,0,0,0])
  expect(await losslessPreview(rgba,'image/png',2,1)).toBeUndefined()
  const palette=buildPng(1,1,3,rawRows(1,1,1,()=>[0]),{before:[pngChunk('PLTE',Buffer.from([255,0,0])),pngChunk('tRNS',Buffer.from([0]))]})
  expect(await losslessPreview(palette,'image/png',1,1)).toBeUndefined()
 })
})
