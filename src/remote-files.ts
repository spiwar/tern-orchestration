import {createHash,type Hash} from 'node:crypto'
import {closeSync,fstatSync,fsyncSync,linkSync,lstatSync,mkdirSync,openSync,readSync,renameSync,unlinkSync,writeSync,type Stats} from 'node:fs'
import {dirname,join,relative} from 'node:path'
import {safePath,type Peer} from './remote-policy'
import {finalizeSource,verifyCheckout} from './remote-source'

export const MAX_CHUNK=65536
const MAX_B64=Math.ceil(MAX_CHUNK/3)*4
const TRANSFER_ID=/^[0-9a-f]{32}$/
const SHA256=/^[0-9a-f]{64}$/
const TTL=10*60*1000
const MAX_TRANSFERS=64
const BASE64=/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

type Direction='upload'|'download'
type Phase='begin'|'chunk'|'finish'|'abort'
type OpSpec={direction:Direction;phase:Phase;mode:'read'|'write'}
type Options={ttlMs?:number;maxTransfers?:number;now?:()=>number}
type Delivery=Peer&{parent:Stats}
type WriteState={kind:'write';role:Direction;owner:string;id:string;destination:FileDestination;delivery?:Delivery;updatedAt:number}
type ReadState={kind:'read';role:Direction;owner:string;id:string;source:FileSource;updatedAt:number}
type TransferState=WriteState|ReadState
export type DestinationSpec={id:string;path:string;total:number;sha256:string;kind?:'file'|'archive';overwrite?:boolean;revision?:string;files?:number}

const OPS:Record<string,OpSpec>={
 'file.upload.begin':{direction:'upload',phase:'begin',mode:'write'},
 'file.upload.chunk':{direction:'upload',phase:'chunk',mode:'write'},
 'file.upload.finish':{direction:'upload',phase:'finish',mode:'write'},
 'file.upload.abort':{direction:'upload',phase:'abort',mode:'write'},
 'file.download.begin':{direction:'download',phase:'begin',mode:'read'},
 'file.download.chunk':{direction:'download',phase:'chunk',mode:'read'},
 'file.download.finish':{direction:'download',phase:'finish',mode:'read'},
 'file.download.abort':{direction:'download',phase:'abort',mode:'read'},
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

function deliveryPeer(peer:Peer,path:string):Delivery{
 if(typeof path!=='string'||!path)throw new Error('invalid path')
 if(process.platform==='win32'&&/(?:^|[\\/])(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|[\\/]|$)/i.test(path))throw new Error('unsafe path')
 const scoped={name:peer.name,roots:[dirname(path)]}
 const target=safePath(scoped,path,true)
 const existing=lstatIfExists(path)
 if(relative(path,target)!==''||existing&&(!existing.isFile()||existing.isSymbolicLink()))throw new Error('unsafe path')
 const root=dirname(target)
 const parent=lstatSync(root)
 if(!parent.isDirectory()||parent.isSymbolicLink())throw new Error('unsafe path')
 return {name:peer.name,roots:[root],parent}
}

export class FileSource{
 private fd:number
 private closed=false
 private pos=0
 private readonly hash:Hash
 readonly size:number
 readonly sha256:string

 private constructor(fd:number,size:number,sha256:string){
  this.fd=fd
  this.size=size
  this.sha256=sha256
  this.hash=createHash('sha256')
 }

 static open(peer:Peer,path:string):FileSource{
  const resolved=safePath(peer,path,false)
  const before=lstatIfExists(resolved)
  if(!before||before.isSymbolicLink()||!before.isFile())throw new Error('not a regular file')
  const fd=openSync(resolved,'r')
  try{
   const after=fstatSync(fd)
   if(!after.isFile()||after.ino!==before.ino||after.dev!==before.dev)throw new Error('file changed')
   const hash=createHash('sha256')
   const buffer=Buffer.allocUnsafe(MAX_CHUNK)
   let size=0
   for(;;){
    const read=readSync(fd,buffer,0,MAX_CHUNK,size)
    if(!read)break
    hash.update(buffer.subarray(0,read))
    size+=read
   }
   return new FileSource(fd,size,hash.digest('hex'))
  }catch(error){
   try{closeSync(fd)}catch{}
   throw error
  }
 }

 get offset():number{return this.pos}

 get eof():boolean{return this.pos>=this.size}

 read(offset:number,length:number):Buffer{
  if(this.closed)throw new Error('file closed')
  if(!Number.isSafeInteger(offset)||offset<0)throw new Error('invalid offset')
  if(offset!==this.pos)throw new Error('chunk offset mismatch')
  if(!Number.isSafeInteger(length)||length<1||length>MAX_CHUNK)throw new Error('invalid length')
  const count=Math.min(length,this.size-offset)
  const buffer=Buffer.allocUnsafe(count)
  try{
   let read=0
   while(read<count){
    const bytes=readSync(this.fd,buffer,read,count-read,offset+read)
    if(!bytes)throw new Error('file changed')
    read+=bytes
   }
   if(count)this.hash.update(buffer)
   this.pos+=count
   return buffer
  }catch(error){
   this.close()
   throw error
  }
 }

 finish():{bytes:number;sha256:string}{
  let actual:string
  try{actual=this.hash.digest('hex')}catch{actual=''}
  const ok=this.pos===this.size&&actual===this.sha256
  this.close()
  if(!ok)throw new Error('digest mismatch')
  return {bytes:this.size,sha256:this.sha256}
 }

 close():void{
  if(this.closed)return
  this.closed=true
  if(this.fd>=0){
   try{closeSync(this.fd)}catch{}
   this.fd=-1
  }
 }
}

export class FileDestination{
 private fd:number
 private pos=0
 private readonly hash:Hash
 private readonly overwrite:boolean
 private readonly archive:boolean
 private done=false
 readonly path:string
 readonly temp:string
 readonly total:number
 readonly sha256:string
 readonly revision?:string
 readonly files?:number

 private constructor(fd:number,path:string,temp:string,total:number,sha256:string,overwrite:boolean,archive:boolean,revision?:string,files?:number){
  this.fd=fd
  this.path=path
  this.temp=temp
  this.total=total
  this.sha256=sha256
  this.overwrite=overwrite
  this.archive=archive
  this.revision=revision
  this.files=files
  this.hash=createHash('sha256')
 }

 static begin(peer:Peer,spec:DestinationSpec):FileDestination{
  const total=spec.total
  if(!Number.isSafeInteger(total)||total<0)throw new Error('invalid total')
  const sha256=digest(spec.sha256)
  const kind=spec.kind===undefined?'file':spec.kind
  if(kind!=='file'&&kind!=='archive')throw new Error('invalid kind')
  const overwrite=spec.overwrite===undefined?false:spec.overwrite
  if(typeof overwrite!=='boolean')throw new Error('invalid overwrite')
  if(spec.revision!==undefined&&typeof spec.revision!=='string')throw new Error('invalid revision')
  if(spec.files!==undefined&&(!Number.isSafeInteger(spec.files)||spec.files<0))throw new Error('invalid files')
  if(typeof spec.id!=='string'||!TRANSFER_ID.test(spec.id))throw new Error('invalid transfer id')
  if(typeof spec.path!=='string'||!spec.path)throw new Error('invalid path')
  const path=safePath(peer,spec.path,true)
  const existing=lstatIfExists(path)
  if(existing){
   if(existing.isDirectory())throw new Error('destination is a directory')
   if(!existing.isFile())throw new Error('invalid destination')
   if(kind==='archive')throw new Error('destination exists')
   if(!overwrite)throw new Error('destination exists')
  }
  const temp=join(dirname(path),'.tern-transfer-'+spec.id+'.part')
  let fd:number
  try{fd=openSync(temp,'wx',0o600)}catch(error:any){
   if(error?.code==='EEXIST')throw new Error('staging exists')
   throw error
  }
  return new FileDestination(fd,path,temp,total,sha256,overwrite,kind==='archive',spec.revision,spec.files)
 }

 get offset():number{return this.pos}

 write(offset:number,bytes:Buffer):number{
  if(this.done)throw new Error('transfer closed')
  if(!Number.isSafeInteger(offset)||offset<0)throw new Error('invalid offset')
  if(offset!==this.pos)throw new Error('chunk offset mismatch')
  if(offset+bytes.length>this.total)throw new Error('chunk exceeds total')
  try{
   writeAll(this.fd,bytes,offset)
  }catch(error){
   this.abort()
   throw error
  }
  this.hash.update(bytes)
  this.pos+=bytes.length
  return this.pos
 }

 async finish(peer:Peer):Promise<{path:string;bytes:number;sha256:string;revision?:string;files?:number}>{
  if(this.done)throw new Error('transfer closed')
  try{
   const actual=this.hash.digest('hex')
   const fdStat=fstatSync(this.fd)
   const staged=lstatIfExists(this.temp)
   if(this.pos!==this.total||!staged||staged.isSymbolicLink()||!staged.isFile()||staged.size!==this.total||staged.dev!==fdStat.dev||staged.ino!==fdStat.ino||actual!==this.sha256)throw new Error('digest mismatch')
   fsyncSync(this.fd)
   closeSync(this.fd)
   this.fd=-1
   const canonical=safePath(peer,this.path,true)
   if(canonical!==this.path)throw new Error('path changed')
   const existing=lstatIfExists(this.path)
   if(this.archive){
    if(existing)throw new Error('destination exists')
    await finalizeSource(this.temp,this.path)
    try{unlinkSync(this.temp)}catch{}
    this.done=true
    return {path:this.path,bytes:this.total,sha256:this.sha256,revision:this.revision,files:this.files}
   }
   if(existing){
    if(existing.isDirectory())throw new Error('destination is a directory')
    if(!existing.isFile()||existing.isSymbolicLink())throw new Error('invalid destination')
    if(!this.overwrite)throw new Error('destination exists')
    renameSync(this.temp,this.path)
   }else if(this.overwrite){
    renameSync(this.temp,this.path)
   }else{
    try{linkSync(this.temp,this.path)}catch(error:any){
     if(error?.code==='EEXIST')throw new Error('destination exists')
     throw error
    }
    unlinkSync(this.temp)
   }
   this.done=true
   return {path:this.path,bytes:this.total,sha256:this.sha256}
  }catch(error){
   this.abort()
   throw error
  }
 }

 abort():void{
  if(this.done)return
  this.done=true
  if(this.fd>=0){
   try{
    const opened=fstatSync(this.fd),staged=lstatSync(this.temp)
    if(staged.dev!==opened.dev||staged.ino!==opened.ino)return
   }catch{return}finally{
    try{closeSync(this.fd)}catch{}
    this.fd=-1
   }
  }
  try{unlinkSync(this.temp)}catch{}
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

 async handle(peer:Peer,owner:string,op:string,args:any):Promise<any>{
  this.sweep()
  if(typeof owner!=='string'||!owner)throw new Error('invalid owner')
  if(!args||typeof args!=='object'||Array.isArray(args))throw new Error('invalid args')
  const direction=args.direction
  if(direction!=='upload'&&direction!=='download')throw new Error('direction required')
  if(args.delivery===true&&(op!=='file.upload.begin'||args.kind!=='file'))throw new Error('invalid delivery')
  if(op==='file.verify'){
   if(typeof args.path!=='string'||!args.path)throw new Error('invalid path')
   if(typeof args.revision!=='string'||!args.revision.trim())throw new Error('invalid revision')
   const path=safePath(peer,args.path,false)
   const result=await verifyCheckout(peer,path,args.revision.trim())
   return {path,revision:result.revision,files:result.files}
  }
  const spec=OPS[op]
  if(!spec)throw new Error('unsupported file operation')
  if(direction!==spec.direction)throw new Error('direction mismatch')
  const id=transferId(args.transfer_id)
  const state=this.states.get(id)
  if(state&&state.owner!==owner)throw new Error('transfer belongs to another owner')
  if(state&&state.role!==spec.direction)throw new Error('transfer mismatch')
  if(spec.phase==='abort'){
   if(state)this.discard(state)
   return {ok:true}
  }
  if(spec.phase==='begin'){
   if(state)throw new Error('transfer already active')
   if(this.states.size>=this.maxTransfers)throw new Error('too many active transfers')
   return spec.mode==='write'?this.beginWrite(peer,owner,id,args):this.beginRead(peer,owner,id,args)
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
  if(state.kind==='write')state.destination.abort()
  else state.source.close()
 }

 private beginWrite(peer:Peer,owner:string,id:string,args:any):any{
  const delivery=args.delivery===true?deliveryPeer(peer,args.path):undefined
  const destination=FileDestination.begin(delivery??peer,{
   id,
   path:args.path,
   total:args.total,
   sha256:args.sha256,
   kind:args.kind,
   overwrite:args.overwrite,
   revision:args.revision,
   files:args.files,
  })
  if(delivery&&relative(args.path,destination.path)!==''){
   destination.abort()
   throw new Error('path changed')
  }
  const state:WriteState={kind:'write',role:'upload',owner,id,destination,delivery,updatedAt:this.now()}
  this.states.set(id,state)
  return {transfer_id:id,offset:0}
 }

 private chunkWrite(state:WriteState,args:any):any{
  const offset=args.offset
  if(!Number.isSafeInteger(offset)||offset<0)throw new Error('invalid offset')
  if(offset!==state.destination.offset)throw new Error('chunk offset mismatch')
  const bytes=chunkData(args.data)
  if(offset+bytes.length>state.destination.total)throw new Error('chunk exceeds total')
  try{
   state.destination.write(offset,bytes)
  }catch(error){
   this.discard(state)
   throw error
  }
  state.updatedAt=this.now()
  return {offset:state.destination.offset}
 }

 private async finishWrite(peer:Peer,state:WriteState):Promise<any>{
  try{
   if(state.delivery){
    const {parent}=deliveryPeer(state.delivery,state.destination.path)
    if(parent.dev!==state.delivery.parent.dev||parent.ino!==state.delivery.parent.ino)throw new Error('path changed')
   }
   const result=await state.destination.finish(state.delivery??peer)
   this.states.delete(state.id)
   return result
  }catch(error){
   this.discard(state)
   throw error
  }
 }

 private beginRead(peer:Peer,owner:string,id:string,args:any):any{
  if(typeof args.path!=='string'||!args.path)throw new Error('invalid path')
  const source=FileSource.open(peer,args.path)
  const state:ReadState={kind:'read',role:'download',owner,id,source,updatedAt:this.now()}
  this.states.set(id,state)
  return {transfer_id:id,total:source.size,sha256:source.sha256}
 }

 private chunkRead(state:ReadState,args:any):any{
  const offset=args.offset
  if(!Number.isSafeInteger(offset)||offset<0)throw new Error('invalid offset')
  if(offset!==state.source.offset)throw new Error('chunk offset mismatch')
  const length=args.length
  if(!Number.isSafeInteger(length)||length<1||length>MAX_CHUNK)throw new Error('invalid length')
  try{
   const bytes=state.source.read(offset,length)
   state.updatedAt=this.now()
   return {offset:state.source.offset,data:bytes.toString('base64'),eof:state.source.eof}
  }catch(error){
   this.discard(state)
   throw error
  }
 }

 private finishRead(state:ReadState):any{
  this.states.delete(state.id)
  return state.source.finish()
 }
}
