import {crc32} from './png'
import {displayImageBlob,parseImageDimensions,type StagedBlob} from './read-image-preview'

const MAX_WEBP_SIDE=16383
const MAX_PREVIEW_PIXELS=16<<20
const IMAGE_OPTIONS={maxPixels:MAX_PREVIEW_PIXELS,autoOrient:false}
const UNSUPPORTED=new Set(['iCCP','cICP','mDCV','cLLI','acTL','fcTL','fdAT'])
const SRGB_CHROMATICITIES=[31270,32900,64000,33000,30000,60000,15000,6000]

function unsupportedOrientation(data:Uint8Array){
 if(data.byteLength<8)return true
 const view=new DataView(data.buffer,data.byteOffset,data.byteLength)
 const little=data[0]===0x49&&data[1]===0x49&&data[2]===0x2a&&data[3]===0
 const big=data[0]===0x4d&&data[1]===0x4d&&data[2]===0&&data[3]===0x2a
 if(!little&&!big)return true
 const offset=view.getUint32(4,little)
 if(offset<8||offset+2>data.byteLength)return true
 const count=view.getUint16(offset,little)
 if(offset+2+count*12>data.byteLength)return true
 for(let i=0;i<count;i++){
  const at=offset+2+i*12
  if(view.getUint16(at,little)!==0x0112)continue
  if(view.getUint16(at+2,little)!==3||view.getUint32(at+4,little)!==1)return true
  return view.getUint16(at+8,little)!==1
 }
 return false
}

function standardColor(type:string,data:Buffer){
 switch(type){
  case 'sRGB':return data.length===1&&data[0]<=3
  case 'gAMA':return data.length===4&&data.readUInt32BE()===45455
  case 'cHRM':return data.length===32&&SRGB_CHROMATICITIES.every((value,i)=>data.readUInt32BE(i*4)===value)
 }
 return false
}

function validTransparency(colorType:number,length:number,paletteEntries:number){
 switch(colorType){
  case 0:return length===2
  case 2:return length===6
  case 3:return paletteEntries>0&&length<=paletteEntries
  default:return false
 }
}

function validPng(bytes:Uint8Array,width:number,height:number){
 const dims=parseImageDimensions(bytes,'image/png')
 if(!dims||dims.width!==width||dims.height!==height)return false
 if(width>MAX_WEBP_SIDE||height>MAX_WEBP_SIDE||width*height>MAX_PREVIEW_PIXELS)return false

 const png=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength)
 const colorType=png[25]
 if(png.length<33||png.readUInt32BE(8)!==13||png[24]!==8||![0,2,3,4,6].includes(colorType))return false
 if(png[26]!==0||png[27]!==0||png[28]>1)return false

 const seen=new Set<string>()
 let paletteEntries=0,inIdat=false
 for(let offset=8;offset+12<=png.length;){
  const length=png.readUInt32BE(offset)
  const end=offset+8+length
  if(end+4>png.length||crc32(png.subarray(offset+4,end))!==png.readUInt32BE(end))return false
  const type=png.toString('latin1',offset+4,offset+8)
  if(!/^[A-Za-z]{4}$/.test(type)||UNSUPPORTED.has(type))return false
  const data=png.subarray(offset+8,end)
  offset=end+4

  const started=seen.has('IDAT')
  if(type==='IDAT'&&started&&!inIdat)return false
  inIdat=type==='IDAT'
  switch(type){
   case 'IHDR':
    if(seen.has(type))return false
    break
   case 'IEND':return started&&length===0&&offset===png.length
   case 'IDAT':
    if(colorType===3&&!paletteEntries)return false
    break
   case 'PLTE':
    if(started||paletteEntries||colorType===0||colorType===4||!length||length%3||length>768)return false
    paletteEntries=length/3
    break
   case 'tRNS':
    if(started||seen.has(type)||!validTransparency(colorType,length,paletteEntries))return false
    break
   case 'eXIf':
    if(seen.has(type)||unsupportedOrientation(data))return false
    break
   case 'sRGB':
   case 'gAMA':
   case 'cHRM':
    if(started||paletteEntries||seen.has(type)||!standardColor(type,data))return false
    break
   default:
    if(/^[A-Z]/.test(type))return false
    continue
  }
  seen.add(type)
 }
 return false
}

export async function losslessPreview(original:Uint8Array,mime:string,width:number,height:number):Promise<StagedBlob|undefined>{
 if(mime!=='image/png'||!validPng(original,width,height))return
 try{
  const bytes=await new Bun.Image(original,IMAGE_OPTIONS).webp({lossless:true}).bytes()
  const blob=displayImageBlob(bytes,'image/webp')
  if(!blob||blob.width!==width||blob.height!==height)return
  const [source,target]=await Promise.all([
   new Bun.Image(original,IMAGE_OPTIONS).png().buffer(),
   new Bun.Image(bytes,IMAGE_OPTIONS).png().buffer(),
  ])
  if(source.equals(target))return blob
 }catch{return}
}
