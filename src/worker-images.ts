import {extractReadImagePath,imageBlob,loadReadImagePreview,MAX_BLOB_BYTES,MAX_RASTER_SIDE,transcodePreviewBlob,type ImageBlob} from './read-image-preview'
import type {WorkerImage} from './types'

function decode(data:unknown){
 if(typeof data!=='string'||!data.length||data.length>4*Math.ceil(MAX_BLOB_BYTES/3)||data.length%4||!/^[A-Za-z0-9+/]+={0,2}$/.test(data))return
 return Buffer.from(data,'base64')
}

export function validateImages(input:unknown,queued:WorkerImage[]=[]):WorkerImage[]{
 if(!Array.isArray(input)||input.length+queued.length>32)throw new Error('Invalid image list or too many images')
 let total=queued.reduce((n,image)=>n+Buffer.byteLength(image.data,'base64'),0)
 return input.map(item=>{
  const bytes=decode(item?.data)
  const blob=bytes&&imageBlob(bytes,item.mime)
  if(!blob||blob.width!==item.width||blob.height!==item.height||typeof item.name!=='string'||!item.name.trim()||item.name.length>256||
   typeof item.id!=='string'||!item.id||item.id.length>128)throw new Error('Invalid worker image')
  total+=blob.bytes.length
  if(total>MAX_BLOB_BYTES)throw new Error('Queued images exceed 16 MiB')
  const {id,name,mime,data,width,height}=item
  return {id,name,mime,data,width,height}
 })
}

const blobIds=new WeakMap<WorkerImage,string>()
export function asBlob(image:WorkerImage){
 const blob=imageBlob(Buffer.from(image.data,'base64'),image.mime)!
 blobIds.set(image,blob.id)
 return blob
}

export function thumbnails(id:string,images?:WorkerImage[],remove=false){
 if(!images?.length)return []
 return [{id,k:'row',p:{role:remove?'omp.composer.chips':'omp.user.images',wrap:true,composerPart:remove?'attachments':undefined},c:images.map((image,i)=>{
  const key=id+'.'+i
  return {id:key,k:'image',p:{blob:blobIds.get(image)??asBlob(image).id,w:image.width,h:image.height,alt:image.name,max:{w:'16ch',h:'6lines'},fit:'contain',
   ...(remove?{title:'Remove '+image.name,actions:{click:'orch.remove_image='+image.id}}:{title:image.name})}}
 })}]
}

export class WorkerImages{
 readonly drafts=new Map<string,WorkerImage[]>()
 private transfer?:{mime:string;parts:Buffer[];size:number;worker:string}
 notice=''
 reset(){this.transfer=undefined;this.notice=''}
 capture(worker:string,body:string,publish:(image:ImageBlob)=>void){
  const [header,data]=body.split(';',2)
  const status=header.match(/^type=read:.*?status=([^:]+)/)?.[1]
  if(status==='DATA'&&data){
   const encoded=header.match(/:mime=([^:]+)/)?.[1]
   if(!encoded||encoded.length>128)return
   const mime=Buffer.from(encoded,'base64').toString()
   if(!mime.startsWith('image/'))return
   const current=this.transfer??={worker,mime,parts:[],size:0}
   if(current.size>MAX_BLOB_BYTES)return
   const part=decode(data)
   if(!part||current.worker!==worker||current.mime!==mime||(current.size+=part.length)>MAX_BLOB_BYTES){
    current.parts=[];current.size=MAX_BLOB_BYTES+1
   }else current.parts.push(part)
   return
  }
  const complete=this.transfer
  this.transfer=undefined
  if(status!=='DONE'||complete?.worker!==worker)return
  const blob=imageBlob(Buffer.concat(complete.parts),complete.mime)
  this.attach(worker,blob,publish)
  return true
 }
 async fromPath(worker:string,text:string,cwd:string|undefined,active:()=>boolean,publish:(image:ImageBlob)=>void){
  const path=!/[\r\n]/.test(text.trim())&&extractReadImagePath({title:'Read',target:text},cwd)
  const image=path&&await loadReadImagePreview(path,'').catch(()=>undefined)
  if(!active())return
  if(!image||image.kind!=='blob'){
   this.notice='Enter a single PNG, JPEG, GIF or WebP path (≤16 MiB, ≤4096 px).'
   return
  }
  let blob:ImageBlob={id:image.id,mime:image.mime,bytes:image.bytes,width:image.width,height:image.height}
  if(image.width>MAX_RASTER_SIDE||image.height>MAX_RASTER_SIDE){
   const preview=await transcodePreviewBlob(image.path)
   if(!active())return
   if(!preview){
    this.notice='Enter a single PNG, JPEG, GIF or WebP path (≤16 MiB, ≤4096 px).'
    return
   }
   blob=preview
  }
  return this.attach(worker,blob,publish,image.name)
 }
 private attach(worker:string,blob:ImageBlob|undefined,publish:(image:ImageBlob)=>void,name?:string){
  const images=this.drafts.get(worker)??[]
  try{
   if(!blob)throw new Error('Unsupported or oversized image')
   const {id,mime,width,height,bytes}=blob
   if(!images.some(image=>image.id===id)){
    const added=validateImages([{id,name:name??'Image '+(images.length+1),mime,width,height,data:Buffer.from(bytes).toString('base64')}],images)
    blobIds.set(added[0],id)
    this.drafts.set(worker,[...images,...added])
    publish(blob)
   }
   this.notice=''
   return true
  }catch(error){this.notice=(error as Error).message}
 }
}
