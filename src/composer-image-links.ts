import {createHash} from 'node:crypto'
import {rmSync} from 'node:fs'
import {mkdtemp,rename,rm,stat,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {isAbsolute,join} from 'node:path'
import {pathToFileURL} from 'node:url'
import type {ImageBlob} from './read-image-preview'

const TEMP_PREFIX='tern-orch-image-links-'
const EXTENSIONS:Record<string,string>={'image/png':'.png','image/jpeg':'.jpg','image/jpg':'.jpg','image/gif':'.gif','image/webp':'.webp'}
let tmpSerial=0

function removeDir(dir:string|undefined){
 if(!dir)return
 try{rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:50})}catch{}
}

/** Resolves composer image links: existing local drop paths stay in place, clipboard and edited images live in a private temp dir until closed. */
export class ComposerImageLinks{
 private dir?:string
 private dirPromise?:Promise<string>
 private readonly pending=new Map<string,Promise<string|undefined>>()
 private closed=false
 private readonly exitHandler=()=>{
  const dir=this.dir
  this.dir=undefined
  removeDir(dir)
 }

 async prepare(image:ImageBlob,path?:string):Promise<string|undefined>{
  if(this.closed||!image)return
  if(typeof path==='string'&&path&&!path.includes('\0')&&isAbsolute(path)){
   try{
    const info=await stat(path)
    if(this.closed)return
    if(info.isFile())return pathToFileURL(path).href
   }catch{}
   if(this.closed)return
  }
  return this.materialize(image)
 }

 close(){
  if(this.closed)return
  this.closed=true
  process.off('exit',this.exitHandler)
  const dir=this.dir
  this.dir=undefined
  removeDir(dir)
  this.pending.clear()
 }

 private materialize(image:ImageBlob){
  const mime=image.mime?.toLowerCase().split(';')[0].trim()
  const ext=mime?EXTENSIONS[mime]:undefined
  if(!ext||typeof image.id!=='string'||!image.id)return Promise.resolve<string|undefined>(undefined)
  const id=image.id
  const inflight=this.pending.get(id)
  if(inflight)return inflight
  const task=this.writeImage(image,id,ext)
  this.pending.set(id,task)
  const done=()=>{if(this.pending.get(id)===task)this.pending.delete(id)}
  void task.then(done,done)
  return task
 }

 private ensureDir(){
  if(this.dir)return Promise.resolve(this.dir)
  if(!this.dirPromise)this.dirPromise=mkdtemp(join(tmpdir(),TEMP_PREFIX)).then(dir=>{
   if(this.closed){removeDir(dir);throw new Error('closed')}
   this.dir=dir
   process.once('exit',this.exitHandler)
   return dir
  }).catch(error=>{
   this.dirPromise=undefined
   throw error
  })
  return this.dirPromise
 }

 private async writeImage(image:ImageBlob,id:string,ext:string):Promise<string|undefined>{
  let dir:string
  try{dir=await this.ensureDir()}catch{return}
  if(this.closed){removeDir(dir);return}
  const safe=/^[A-Za-z0-9_-]{1,128}$/.test(id)?id:createHash('sha256').update(id).digest('hex')
  const dest=join(dir,safe+ext)
  const tmp=join(dir,`.${safe}.${process.pid}.${++tmpSerial}.tmp`)
  try{
   await writeFile(tmp,image.bytes,{mode:0o600,flag:'wx'})
   if(this.closed){removeDir(dir);return}
   await rm(dest,{force:true})
   await rename(tmp,dest)
   if(this.closed){removeDir(dir);return}
   return pathToFileURL(dest).href
  }catch{
   await rm(tmp,{force:true}).catch(()=>{})
   if(this.closed)removeDir(dir)
   return
  }
 }
}
