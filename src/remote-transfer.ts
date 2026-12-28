import {randomBytes} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,isAbsolute,join} from 'node:path'
import {LOCAL_OP,RemoteFiles} from './remote-files'
import type {Peer} from './remote-policy'
import {prepareSource,verifyCheckout} from './remote-source'

const MAX_CHUNK=64*1024
const STRATEGIES=['file','existing','revision','snapshot'] as const
type Strategy=(typeof STRATEGIES)[number]

type Options={
 source:{host:string;path:string}
 destination:{host:string;path:string}
 strategy:Strategy
 overwrite:boolean
 revision?:string
 untracked?:string[]
 upload:boolean
}

type Call=(op:string,args:any)=>Promise<any>

function digest(value:unknown):string{
 if(typeof value!=='string'||!/^[0-9a-f]{64}$/.test(value))throw new Error('invalid digest')
 return value
}

function size(value:unknown):number{
 if(!Number.isSafeInteger(value)||(value as number)<0)throw new Error('invalid size')
 return value as number
}

function checkAbort(signal?:AbortSignal):void{
 if(signal?.aborted)throw new Error('transfer aborted')
}

function validate(peer:Peer,args:any):Options{
 if(!args||typeof args!=='object'||Array.isArray(args))throw new Error('invalid transfer args')
 const source=args.source,destination=args.destination
 if(!source||typeof source!=='object'||!destination||typeof destination!=='object')throw new Error('invalid transfer endpoints')
 if(typeof source.host!=='string'||typeof source.path!=='string'||typeof destination.host!=='string'||typeof destination.path!=='string')throw new Error('invalid transfer endpoints')
 if(!source.path||!destination.path||!isAbsolute(source.path)||!isAbsolute(destination.path))throw new Error('paths must be absolute')
 const localSource=source.host==='local'
 const localDestination=destination.host==='local'
 if(localSource===localDestination)throw new Error('exactly one endpoint must be local')
 const remoteHost=localSource?destination.host:source.host
 if(remoteHost!==peer.name)throw new Error('unknown remote host')
 const raw=args.strategy===undefined?'file':args.strategy
 if(typeof raw!=='string'||!STRATEGIES.includes(raw as Strategy))throw new Error('invalid strategy')
 const strategy=raw as Strategy
 if(args.overwrite!==undefined&&typeof args.overwrite!=='boolean')throw new Error('invalid overwrite')
 if(args.revision!==undefined&&(typeof args.revision!=='string'||!args.revision.trim()))throw new Error('invalid revision')
 if(args.untracked!==undefined&&(!Array.isArray(args.untracked)||args.untracked.some((item:any)=>typeof item!=='string'||!item.trim())))throw new Error('invalid untracked')
 if(strategy!=='file'&&!localSource)throw new Error('source must be local for '+strategy)
 return{
  source:{host:source.host,path:source.path},
  destination:{host:destination.host,path:destination.path},
  strategy,
  overwrite:args.overwrite===true,
  revision:typeof args.revision==='string'?args.revision.trim():undefined,
  untracked:Array.isArray(args.untracked)?args.untracked as string[]:undefined,
  upload:localSource,
 }
}

async function bestEffort(op:()=>Promise<any>):Promise<void>{
 try{await op()}catch{}
}

async function uploadFromLocal(
 peer:Peer,
 local:RemoteFiles,
 owner:string,
 call:Call,
 sourcePath:string,
 destinationPath:string,
 kind:'file'|'archive',
 overwrite:boolean,
 meta:{revision?:string;files?:number},
 approved:boolean,
 transferId:string,
 progress:(bytes:number,total:number)=>void,
 signal?:AbortSignal,
):Promise<{path:string;bytes:number;sha256:string;revision?:string;files?:number}>{
 const localArgs=(extra:Record<string,unknown>)=>({direction:'upload',transfer_id:transferId,path:sourcePath,...extra,[LOCAL_OP]:true})
 let begun=false
 try{
  checkAbort(signal)
  const begin=await local.handle(peer,owner,'file.read.begin',localArgs({}),approved)
  const total=size(begin?.total)
  const sha256=digest(begin?.sha256)
  checkAbort(signal)
  const remoteBegin=await call('file.upload.begin',{direction:'upload',transfer_id:transferId,path:destinationPath,total,sha256,kind,overwrite,...(kind==='archive'?{revision:meta.revision,files:meta.files}:{})})
  begun=true
  if(remoteBegin?.offset!==undefined&&remoteBegin.offset!==0)throw new Error('chunk offset mismatch')
  let offset=0
  while(offset<total){
   checkAbort(signal)
   const length=Math.min(MAX_CHUNK,total-offset)
   const chunk=await local.handle(peer,owner,'file.read.chunk',localArgs({offset,length}),approved)
   const data=typeof chunk?.data==='string'?chunk.data:''
   const raw=Buffer.from(data,'base64')
   if(raw.length===0||raw.length>length)throw new Error('invalid chunk')
   if(chunk?.offset!==offset+raw.length)throw new Error('chunk offset mismatch')
   const result=await call('file.upload.chunk',{direction:'upload',transfer_id:transferId,offset,data})
   if(result?.offset!==offset+raw.length)throw new Error('chunk offset mismatch')
   offset+=raw.length
   progress(offset,total)
   if(chunk?.eof===true&&offset<total)throw new Error('unexpected eof')
  }
  checkAbort(signal)
  const localFinish=await local.handle(peer,owner,'file.read.finish',localArgs({}),approved)
  if(localFinish?.bytes!==total||digest(localFinish?.sha256)!==sha256)throw new Error('integrity mismatch')
  checkAbort(signal)
  const done=await call('file.upload.finish',{direction:'upload',transfer_id:transferId})
  if(done?.bytes!==total||digest(done?.sha256)!==sha256)throw new Error('integrity mismatch')
  return{
   path:typeof done.path==='string'?done.path:destinationPath,
   bytes:total,
   sha256,
   ...(kind==='archive'?{revision:meta.revision,files:meta.files}:{}),
  }
 }catch(error){
  if(begun)await bestEffort(()=>call('file.upload.abort',{direction:'upload',transfer_id:transferId}))
  await bestEffort(()=>local.handle(peer,owner,'file.read.abort',localArgs({}),approved))
  throw error
 }
}

async function downloadToLocal(
 peer:Peer,
 local:RemoteFiles,
 owner:string,
 call:Call,
 sourcePath:string,
 destinationPath:string,
 overwrite:boolean,
 approved:boolean,
 transferId:string,
 progress:(bytes:number,total:number)=>void,
 signal?:AbortSignal,
):Promise<{path:string;bytes:number;sha256:string}>{
 const localArgs=(extra:Record<string,unknown>)=>({direction:'download',transfer_id:transferId,path:destinationPath,...extra,[LOCAL_OP]:true})
 let begun=false
 try{
  checkAbort(signal)
  const begin=await call('file.download.begin',{direction:'download',transfer_id:transferId,path:sourcePath})
  begun=true
  const total=size(begin?.total)
  const sha256=digest(begin?.sha256)
  checkAbort(signal)
  const localBegin=await local.handle(peer,owner,'file.write.begin',localArgs({total,sha256,kind:'file',overwrite}),approved)
  if(localBegin?.offset!==undefined&&localBegin.offset!==0)throw new Error('chunk offset mismatch')
  let offset=0
  while(offset<total){
   checkAbort(signal)
   const length=Math.min(MAX_CHUNK,total-offset)
   const chunk=await call('file.download.chunk',{direction:'download',transfer_id:transferId,offset,length})
   const data=typeof chunk?.data==='string'?chunk.data:''
   const raw=Buffer.from(data,'base64')
   if(raw.length===0||raw.length>length)throw new Error('invalid chunk')
   if(chunk?.offset!==offset+raw.length)throw new Error('chunk offset mismatch')
   const written=await local.handle(peer,owner,'file.write.chunk',localArgs({offset,data}),approved)
   if(written?.offset!==offset+raw.length)throw new Error('chunk offset mismatch')
   offset+=raw.length
   progress(offset,total)
  }
  checkAbort(signal)
  const remoteFinish=await call('file.download.finish',{direction:'download',transfer_id:transferId})
  if(remoteFinish?.bytes!==total||digest(remoteFinish?.sha256)!==sha256)throw new Error('integrity mismatch')
  checkAbort(signal)
  const localFinish=await local.handle(peer,owner,'file.write.finish',localArgs({}),approved)
  if(localFinish?.bytes!==total||digest(localFinish?.sha256)!==sha256)throw new Error('integrity mismatch')
  return{path:typeof localFinish.path==='string'?localFinish.path:destinationPath,bytes:total,sha256}
 }catch(error){
  if(begun)await bestEffort(()=>call('file.download.abort',{direction:'download',transfer_id:transferId}))
  await bestEffort(()=>local.handle(peer,owner,'file.write.abort',localArgs({}),approved))
  throw error
 }
}

export async function transferRemote(
 peer:Peer,
 owner:string,
 args:any,
 approved:boolean,
 call:Call,
 progress:(bytes:number,total:number)=>void,
 signal?:AbortSignal,
):Promise<any>{
 if(!peer||typeof peer.name!=='string'||!peer.name)throw new Error('invalid peer')
 if(typeof owner!=='string'||!owner)throw new Error('invalid owner')
 if(typeof call!=='function')throw new Error('invalid call')
 const options=validate(peer,args)
 const transferId=randomBytes(16).toString('hex')
 const scratch=mkdtempSync(join(tmpdir(),'tern-transfer-'))
 const local=new RemoteFiles(scratch)
 const remotePath=options.upload?options.destination.path:options.source.path
 try{
  checkAbort(signal)
  let result:{path:string;bytes:number;sha256:string;revision?:string;files?:number}
  if(options.strategy==='file'){
   if(options.upload){
    result=await uploadFromLocal(peer,local,owner,call,options.source.path,options.destination.path,'file',options.overwrite,{},approved,transferId,progress,signal)
   }else{
    result=await downloadToLocal(peer,local,owner,call,options.source.path,options.destination.path,options.overwrite,approved,transferId,progress,signal)
   }
  }else if(options.strategy==='existing'){
   checkAbort(signal)
   const localCheck=await verifyCheckout(peer,options.source.path,options.revision??'HEAD')
   checkAbort(signal)
   const remote=await call('file.verify',{direction:'upload',path:options.destination.path,revision:localCheck.revision})
   if(typeof remote?.revision!=='string'||remote.revision!==localCheck.revision)throw new Error('checkout revision mismatch')
   result={path:remotePath,bytes:0,sha256:'',revision:remote.revision,files:size(remote.files)}
  }else{
   checkAbort(signal)
   const prepared=await prepareSource(peer,{path:options.source.path,strategy:options.strategy,revision:options.revision,untracked:options.untracked})
   try{
    const archivePeer:Peer={...peer,roots:[...peer.roots,dirname(prepared.path)]}
    const uploaded=await uploadFromLocal(archivePeer,local,owner,call,prepared.path,options.destination.path,'archive',false,{revision:prepared.revision,files:prepared.files},approved,transferId,progress,signal)
    result={...uploaded,revision:prepared.revision,files:prepared.files}
   }finally{
    prepared.cleanup()
   }
  }
  return{
   host:peer.name,
   transfer_id:transferId,
   bytes:result.bytes,
   sha256:result.sha256,
   path:remotePath,
   strategy:options.strategy,
   ...(result.revision!==undefined?{revision:result.revision}:{}),
   ...(result.files!==undefined?{files:result.files}:{}),
  }
 }finally{
  try{local.close()}catch{}
  try{rmSync(scratch,{recursive:true,force:true})}catch{}
 }
}
