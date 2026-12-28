import {createHash,type Hash} from 'node:crypto'
import {closeSync,fstatSync,fsyncSync,linkSync,lstatSync,mkdirSync,openSync,readSync,renameSync,statSync,unlinkSync,writeSync,type Stats} from 'node:fs'
import {dirname,join} from 'node:path'
import {allowed,safePath,type Peer} from './remote-policy'
import {finalizeSource,verifyCheckout} from './remote-source'

export const LOCAL_OP=Symbol('tern.remote.local')

const MAX_CHUNK=65536
const MAX_B64=Math.ceil(MAX_CHUNK/3)*4
const TRANSFER_ID=/^[0-9a-f]{32}$/
const SHA256=/^[0-9a-f]{64}$/
const TTL=10*60*1000
const MAX_TRANSFERS=64
const BASE64=/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

type Role='upload'|'download'|'read'|'write'
type Direction='upload'|'download'
type Phase='begin'|'chunk'|'finish'|'abort'
type OpSpec={role:Role;direction:Direction;phase:Phase;mode:'read'|'write'}
type Options={ttlMs?:number;maxTransfers?:number;now?:()=>number}
type WriteState={kind:'write';role:Role;owner:string;id:string;path:string;temp:string;fd:number;offset:number;total:number;sha256:string;hash:Hash;overwrite:boolean;archive:boolean;revision?:string;files?:number;updatedAt:number}
type ReadState={kind:'read';role:Role;owner:string;id:string;path:string;fd:number;total:number;sha256:string;offset:number;hash:Hash;updatedAt:number}
type TransferState=WriteState|ReadState

const OPS:Record<string,OpSpec>={
 'file.upload.begin':{role:'upload',direction:'upload',phase:'begin',mode:'write'},
 'file.upload.chunk':{role:'upload',direction:'upload',phase:'chunk',mode:'write'},
 'file.upload.finish':{role:'upload',direction:'upload',phase:'finish',mode:'write'},
 'file.upload.abort':{role:'upload',direction:'upload',phase:'abort',mode:'write'},
 'file.write.begin':{role:'write',direction:'download',phase:'begin',mode:'write'},
 'file.write.chunk':{role:'write',direction:'download',phase:'chunk',mode:'write'},
 'file.write.finish':{role:'write',direction:'download',phase:'finish',mode:'write'},
 'file.write.abort':{role:'write',direction:'download',phase:'abort',mode:'write'},
 'file.download.begin':{role:'download',direction:'download',phase:'begin',mode:'read'},
 'file.download.chunk':{role:'download',direction:'download',phase:'chunk',mode:'read'},
 'file.download.finish':{role:'download',direction:'download',phase:'finish',mode:'read'},
 'file.download.abort':{role:'download',direction:'download',phase:'abort',mode:'read'},
 'file.read.begin':{role:'read',direction:'upload',phase:'begin',mode:'read'},
 'file.read.chunk':{role:'read',direction:'upload',phase:'chunk',mode:'read'},
 'file.read.finish':{role:'read',direction:'upload',phase:'finish',mode:'read'},
 'file.read.abort':{role:'read',direction:'upload',phase:'abort',mode:'read'},
}

function transferId(value:unknown):string{
 if(typeof value!=='string'||!TRANSFER_ID.test(value))throw new Error('invalid transfer id')
 return value
}

function digest(value:unknown):string{
 if(typeof value!=='string'||!SHA256.test(value))throw new Error('invalid digest')
 return value
}

function chunkData(value:unknown):Buffer{
 if(typeof value!=='string'||value.length>MAX_B64||value.length%4!==0||!BASE64.test(value))throw new Error('invalid chunk')
 const bytes=Buffer.from(value,'base64')
 if(bytes.length<1||bytes.length>MAX_CHUNK)throw new Error('invalid chunk')
 return bytes
}

function writeAll(fd:number,bytes:Buffer,position:number):void{
 let written=0
 while(written<bytes.length){
  const count=writeSync(fd,bytes,written,bytes.length-written,position+written)
  if(!count)throw new Error('write failed')
  written+=count
 }
}

function lstatIfExists(path:string):Stats|undefined{
 try{return lstatSync(path)}catch(error:any){
  if(error?.code==='ENOENT')return undefined
  throw error
 }
}

export class RemoteFiles{
 private readonly states=new Map<string,TransferState>()
 private readonly ttl:number
 private readonly maxTransfers:number
 private readonly now:()=>number

 constructor(dir:string,options:Options={}){
  mkdirSync(dir,{recursive:true})
  this.ttl=options.ttlMs??TTL
  this.maxTransfers=options.maxTransfers??MAX_TRANSFERS
  this.now=options.now??Date.now
 }

 async handle(peer:Peer,owner:string,op:string,args:any,approved:boolean):Promise<any>{
  this.sweep()
  if(typeof owner!=='string'||!owner)throw new Error('invalid owner')
  if(!args||typeof args!=='object'||Array.isArray(args))throw new Error('invalid args')
  const direction=args.direction
  if(direction!=='upload'&&direction!=='download')throw new Error('direction required')
  if(op==='file.verify'){
   if(Object.prototype.hasOwnProperty.call(args,LOCAL_OP))throw new Error('local operation not allowed')
   allowed(peer,direction,approved)
   if(typeof args.path!=='string'||!args.path)throw new Error('invalid path')
   if(typeof args.revision!=='string'||!args.revision.trim())throw new Error('invalid revision')
   const path=safePath(peer,args.path,false)
   const result=await verifyCheckout(peer,path,args.revision.trim())
   return {path,revision:result.revision,files:result.files}
  }
  const spec=OPS[op]
  if(!spec)throw new Error('unsupported file operation')
  if(direction!==spec.direction)throw new Error('direction mismatch')
  const local=spec.role==='read'||spec.role==='write'
  if(local){
   if(args[LOCAL_OP]!==true)throw new Error('local operation required')
  }else if(Object.prototype.hasOwnProperty.call(args,LOCAL_OP))throw new Error('local operation not allowed')
  allowed(peer,direction,approved)
  const id=transferId(args.transfer_id)
  const state=this.states.get(id)
  if(state&&state.owner!==owner)throw new Error('transfer belongs to another owner')
  if(state&&state.role!==spec.role)throw new Error('transfer mismatch')
  if(spec.phase==='abort'){
   if(state)this.discard(state)
   return {ok:true}
  }
  if(spec.phase==='begin'){
   if(state)throw new Error('transfer already active')
   if(this.states.size>=this.maxTransfers)throw new Error('too many active transfers')
   return spec.mode==='write'?this.beginWrite(peer,owner,id,args,spec.role):this.beginRead(peer,owner,id,args,spec.role)
  }
  if(!state)throw new Error('unknown transfer')
  if(spec.phase==='chunk')return spec.mode==='write'?this.chunkWrite(state as WriteState,args):this.chunkRead(state as ReadState,args)
  return spec.mode==='write'?await this.finishWrite(peer,state as WriteState):this.finishRead(state as ReadState)
 }

 close():void{
  for(const state of [...this.states.values()])this.discard(state)
 }

 private sweep():void{
  const cutoff=this.now()-this.ttl
  for(const state of [...this.states.values()])if(state.updatedAt<=cutoff)this.discard(state)
 }

 private discard(state:TransferState):void{
  if(this.states.get(state.id)===state)this.states.delete(state.id)
  if(state.fd>=0){
   try{closeSync(state.fd)}catch{}
   state.fd=-1
  }
  if(state.kind==='write')try{unlinkSync(state.temp)}catch{}
 }

 private staging(temp:string):number{
  try{return openSync(temp,'wx',0o600)}catch(error:any){
   if(error?.code!=='EEXIST')throw error
   try{
    const stat=statSync(temp)
    if(this.now()-stat.mtimeMs>this.ttl){
     unlinkSync(temp)
     return openSync(temp,'wx',0o600)
    }
   }catch{}
   throw new Error('staging exists')
  }
 }

 private beginWrite(peer:Peer,owner:string,id:string,args:any,role:Role):any{
  const total=args.total
  if(!Number.isSafeInteger(total)||total<0)throw new Error('invalid total')
  const sha256=digest(args.sha256)
  const kind=args.kind===undefined?'file':args.kind
  if(kind!=='file'&&kind!=='archive')throw new Error('invalid kind')
  const overwrite=args.overwrite===undefined?false:args.overwrite
  if(typeof overwrite!=='boolean')throw new Error('invalid overwrite')
  if(args.revision!==undefined&&typeof args.revision!=='string')throw new Error('invalid revision')
  if(args.files!==undefined&&(!Number.isSafeInteger(args.files)||args.files<0))throw new Error('invalid files')
  if(typeof args.path!=='string'||!args.path)throw new Error('invalid path')
  const path=safePath(peer,args.path,true)
  const existing=lstatIfExists(path)
  if(existing){
   if(existing.isDirectory())throw new Error('destination is a directory')
   if(!existing.isFile())throw new Error('invalid destination')
   if(kind==='archive')throw new Error('destination exists')
   if(!overwrite)throw new Error('destination exists')
  }
  const temp=join(dirname(path),'.tern-transfer-'+id+'.part')
  const fd=this.staging(temp)
  const state:WriteState={kind:'write',role,owner,id,path,temp,fd,offset:0,total,sha256,hash:createHash('sha256'),overwrite,archive:kind==='archive',revision:args.revision,files:args.files,updatedAt:this.now()}
  this.states.set(id,state)
  return {transfer_id:id,offset:0}
 }

 private chunkWrite(state:WriteState,args:any):any{
  const offset=args.offset
  if(!Number.isSafeInteger(offset)||offset<0)throw new Error('invalid offset')
  if(offset!==state.offset)throw new Error('chunk offset mismatch')
  const bytes=chunkData(args.data)
  if(offset+bytes.length>state.total)throw new Error('chunk exceeds total')
  try{
   writeAll(state.fd,bytes,offset)
  }catch(error){
   this.discard(state)
   throw error
  }
  state.hash.update(bytes)
  state.offset+=bytes.length
  state.updatedAt=this.now()
  return {offset:state.offset}
 }

 private async finishWrite(peer:Peer,state:WriteState):Promise<any>{
  const actual=state.hash.digest('hex')
  const staged=lstatIfExists(state.temp)
  if(state.offset!==state.total||!staged||staged.size!==state.total||actual!==state.sha256){
   this.discard(state)
   throw new Error('digest mismatch')
  }
  try{
   fsyncSync(state.fd)
   closeSync(state.fd)
   state.fd=-1
   const canonical=safePath(peer,state.path,true)
   if(canonical!==state.path)throw new Error('path changed')
   const existing=lstatIfExists(state.path)
   if(state.archive){
    if(existing)throw new Error('destination exists')
    await finalizeSource(state.temp,state.path)
    try{unlinkSync(state.temp)}catch{}
    this.states.delete(state.id)
    return {path:state.path,bytes:state.total,sha256:state.sha256,revision:state.revision,files:state.files}
   }
   if(existing){
    if(existing.isDirectory())throw new Error('destination is a directory')
    if(!existing.isFile()||existing.isSymbolicLink())throw new Error('invalid destination')
    if(!state.overwrite)throw new Error('destination exists')
    renameSync(state.temp,state.path)
   }else if(state.overwrite){
    renameSync(state.temp,state.path)
   }else{
    try{linkSync(state.temp,state.path)}catch(error:any){
     if(error?.code==='EEXIST')throw new Error('destination exists')
     throw error
    }
    unlinkSync(state.temp)
   }
   this.states.delete(state.id)
   return {path:state.path,bytes:state.total,sha256:state.sha256}
  }catch(error){
   this.discard(state)
   throw error
  }
 }

 private beginRead(peer:Peer,owner:string,id:string,args:any,role:Role):any{
  if(typeof args.path!=='string'||!args.path)throw new Error('invalid path')
  const path=safePath(peer,args.path,false)
  const before=lstatIfExists(path)
  if(!before||before.isSymbolicLink()||!before.isFile())throw new Error('not a regular file')
  const fd=openSync(path,'r')
  try{
   const after=fstatSync(fd)
   if(!after.isFile()||after.ino!==before.ino||after.dev!==before.dev)throw new Error('file changed')
   const hash=createHash('sha256')
   const buffer=Buffer.allocUnsafe(MAX_CHUNK)
   let total=0
   for(;;){
    const read=readSync(fd,buffer,0,MAX_CHUNK,total)
    if(!read)break
    hash.update(buffer.subarray(0,read))
    total+=read
   }
   const state:ReadState={kind:'read',role,owner,id,path,fd,total,sha256:hash.digest('hex'),offset:0,hash:createHash('sha256'),updatedAt:this.now()}
   this.states.set(id,state)
   return {transfer_id:id,total:state.total,sha256:state.sha256}
  }catch(error){
   try{closeSync(fd)}catch{}
   throw error
  }
 }

 private chunkRead(state:ReadState,args:any):any{
  const offset=args.offset
  if(!Number.isSafeInteger(offset)||offset<0)throw new Error('invalid offset')
  if(offset!==state.offset)throw new Error('chunk offset mismatch')
  const length=args.length
  if(!Number.isSafeInteger(length)||length<1||length>MAX_CHUNK)throw new Error('invalid length')
  const count=Math.min(length,state.total-offset)
  const buffer=Buffer.allocUnsafe(count)
  try{
   let read=0
   while(read<count){
    const bytes=readSync(state.fd,buffer,read,count-read,offset+read)
    if(!bytes)throw new Error('file changed')
    read+=bytes
   }
   if(count)state.hash.update(buffer)
   state.offset+=count
   state.updatedAt=this.now()
   return {offset:state.offset,data:buffer.toString('base64'),eof:state.offset>=state.total}
  }catch(error){
   this.discard(state)
   throw error
  }
 }

 private finishRead(state:ReadState):any{
  let actual:string
  try{actual=state.hash.digest('hex')}catch{actual=''}
  const ok=state.offset===state.total&&actual===state.sha256
  try{closeSync(state.fd)}catch{}
  state.fd=-1
  this.states.delete(state.id)
  if(!ok)throw new Error('digest mismatch')
  return {bytes:state.total,sha256:state.sha256}
 }
}
