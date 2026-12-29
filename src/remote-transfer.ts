import {randomBytes} from 'node:crypto'
import {dirname,isAbsolute} from 'node:path'
import {FileDestination,FileSource,MAX_CHUNK} from './remote-files'
import {deliveryFolder,type Folder} from './remote-folders'
import type {Peer} from './remote-policy'
import {prepareSource,verifyCheckout} from './remote-source'

const STRATEGIES=['file','existing','revision','snapshot'] as const
type Strategy=(typeof STRATEGIES)[number]
const isWindows=process.platform==='win32'

type Endpoint={host:string;path:string;folder?:Folder}
type TransferOptions={
 clean:Record<string,unknown>
 source:Endpoint
 destination:Endpoint
 strategy:Strategy
 revision?:string
 untracked?:string[]
 overwrite:boolean
 remoteHost:string
 direction:'upload'|'download'
 remotePath:string
}
type Call=(op:string,args:any)=>Promise<any>
type TransferResult={bytes:number;sha256:string;revision?:string;files?:number}

function isObject(value:unknown):value is Record<string,unknown>{
 return !!value&&typeof value==='object'&&!Array.isArray(value)
}

function noExtra(value:Record<string,unknown>,keys:readonly string[]){
 for(const key of Reflect.ownKeys(value))if(typeof key!=='string'||!keys.includes(key))throw new Error(`unexpected field: ${String(key)}`)
}

function stringArg(value:unknown,name:string):string{
 if(typeof value!=='string'||!value||value.includes('\0'))throw new Error(`invalid ${name}`)
 return value
}

function endpointArg(value:unknown,name:'source'|'destination'):Endpoint{
 if(!isObject(value))throw new Error(`invalid ${name}`)
 noExtra(value,name==='destination'?['host','path','folder']:['host','path'])
 const host=stringArg(value.host,`${name}.host`)
 if(host.trim()!==host)throw new Error(`invalid ${name}.host`)
 const path=stringArg(value.path,`${name}.path`)
 const folder=name==='destination'?deliveryFolder(value.folder):undefined
 if(!folder)return{host,path}
 if(path==='.'||path==='..'||/[\\/:\x00-\x1f\x7f-\x9f]/.test(path))throw new Error('destination.path must be a single filename')
 return{host,path,folder}
}

function isLocalAbsolute(input:string):boolean{
 if(!input||input.includes('\0'))return false
 return isWindows?/^[A-Za-z]:[\\/]/.test(input):isAbsolute(input)
}

export function transferArgs(args:Record<string,unknown>):TransferOptions{
 if(!isObject(args))throw new Error('invalid transfer args')
 noExtra(args,['source','destination','strategy','revision','untracked','overwrite'])
 const source=endpointArg(args.source,'source'),destination=endpointArg(args.destination,'destination')
 const sourceLocal=source.host==='local',destinationLocal=destination.host==='local'
 if(sourceLocal===destinationLocal)throw new Error('exactly one endpoint must be local')
 if(sourceLocal&&!isLocalAbsolute(source.path))throw new Error('paths must be absolute')
 let strategy:Strategy|undefined
 if(args.strategy!==undefined){
  if(typeof args.strategy!=='string'||!STRATEGIES.includes(args.strategy as Strategy))throw new Error('invalid strategy')
  strategy=args.strategy as Strategy
 }
 if(destination.folder&&(!sourceLocal||(strategy??'file')!=='file'))throw new Error('destination.folder requires a file upload')
 if(destinationLocal&&!isLocalAbsolute(destination.path))throw new Error('paths must be absolute')
 let revision:string|undefined
 if(args.revision!==undefined&&!(args.revision===''&&(strategy??'file')==='file')){
  revision=stringArg(args.revision,'revision')
  if(/[\x00-\x1f\x7f]/.test(revision))throw new Error('invalid revision')
 }
 let untracked:string[]|undefined
 if(args.untracked!==undefined){
  if(!Array.isArray(args.untracked))throw new Error('invalid untracked')
  untracked=args.untracked.map(item=>{
   if(typeof item!=='string'||!item||item.includes('\0'))throw new Error('invalid untracked')
   return item
  })
 }
 let overwrite:boolean|undefined
 if(args.overwrite!==undefined){
  if(typeof args.overwrite!=='boolean')throw new Error('invalid overwrite')
  overwrite=args.overwrite
 }
 const clean:Record<string,unknown>={source,destination}
 if(strategy!==undefined)clean.strategy=strategy
 if(revision!==undefined)clean.revision=revision
 if(untracked!==undefined)clean.untracked=untracked
 if(overwrite!==undefined)clean.overwrite=overwrite
 if(strategy&&strategy!=='file'&&!sourceLocal)throw new Error('source must be local')
 const remoteHost=sourceLocal?destination.host:source.host
 return{
  clean,
  source,
  destination,
  strategy:strategy??'file',
  revision,
  untracked,
  overwrite:overwrite===true,
  remoteHost,
  direction:sourceLocal?'upload':'download',
  remotePath:sourceLocal?destination.path:source.path,
 }
}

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

async function bestEffort(op:()=>Promise<any>):Promise<void>{
 try{await op()}catch{}
}

async function transferFile(
 peer:Peer,
 call:Call,
 direction:'upload'|'download',
 localPath:string,
 remotePath:string,
 kind:'file'|'archive',
 overwrite:boolean,
 meta:{revision?:string;files?:number},
 transferId:string,
 progress:(bytes:number,total:number)=>void,
 signal?:AbortSignal,
):Promise<TransferResult>{
 const upload=direction==='upload'
 const remoteOp=upload?'file.upload':'file.download'
 const remoteArgs=(extra:Record<string,unknown>)=>({direction,transfer_id:transferId,...extra})
 let begun=false
 let source:FileSource|undefined
 let destination:FileDestination|undefined
 try{
  checkAbort(signal)
  let total:number
  let sha256:string
  if(upload){
   source=FileSource.open(peer,localPath)
   total=source.size
   sha256=source.sha256
   checkAbort(signal)
   begun=true
   const remoteBegin=await call(remoteOp+'.begin',remoteArgs({path:remotePath,total,sha256,kind,overwrite,...(kind==='archive'?{revision:meta.revision,files:meta.files}:{})}))
   if(remoteBegin?.offset!==undefined&&remoteBegin.offset!==0)throw new Error('chunk offset mismatch')
  }else{
   begun=true
   const begin=await call(remoteOp+'.begin',remoteArgs({path:remotePath}))
   total=size(begin?.total)
   sha256=digest(begin?.sha256)
   checkAbort(signal)
   destination=FileDestination.begin(peer,{id:transferId,path:localPath,total,sha256,kind:'file',overwrite})
  }
  let offset=0
  while(offset<total){
   checkAbort(signal)
   const length=Math.min(MAX_CHUNK,total-offset)
   if(upload){
    const raw=source!.read(offset,length)
    if(raw.length===0)throw new Error('invalid chunk')
    const result=await call(remoteOp+'.chunk',remoteArgs({offset,data:raw.toString('base64')}))
    if(result?.offset!==offset+raw.length)throw new Error('chunk offset mismatch')
    offset+=raw.length
   }else{
    const chunk=await call(remoteOp+'.chunk',remoteArgs({offset,length}))
    const data=typeof chunk?.data==='string'?chunk.data:''
    const raw=Buffer.from(data,'base64')
    if(raw.length===0||raw.length>length)throw new Error('invalid chunk')
    if(chunk?.offset!==offset+raw.length)throw new Error('chunk offset mismatch')
    const written=destination!.write(offset,raw)
    if(written!==offset+raw.length)throw new Error('chunk offset mismatch')
    offset+=raw.length
   }
   progress(offset,total)
  }
  checkAbort(signal)
  if(upload){
   const localFinish=source!.finish()
   if(localFinish.bytes!==total||localFinish.sha256!==sha256)throw new Error('integrity mismatch')
   checkAbort(signal)
   const done=await call(remoteOp+'.finish',remoteArgs({}))
   if(done?.bytes!==total||digest(done?.sha256)!==sha256)throw new Error('integrity mismatch')
   return{bytes:total,sha256,...(kind==='archive'?{revision:meta.revision,files:meta.files}:{})}
  }
  const remoteFinish=await call(remoteOp+'.finish',remoteArgs({}))
  if(remoteFinish?.bytes!==total||digest(remoteFinish?.sha256)!==sha256)throw new Error('integrity mismatch')
  checkAbort(signal)
  const localFinish=await destination!.finish(peer)
  if(localFinish.bytes!==total||localFinish.sha256!==sha256)throw new Error('integrity mismatch')
  return{bytes:total,sha256}
 }catch(error){
  if(begun)await bestEffort(()=>call(remoteOp+'.abort',remoteArgs({})))
  source?.close()
  destination?.abort()
  throw error
 }
}

export async function transferRemote(
 peer:Peer,
 owner:string,
 args:Record<string,unknown>,
 call:Call,
 progress:(bytes:number,total:number)=>void,
 signal?:AbortSignal,
):Promise<any>{
 if(!peer||typeof peer.name!=='string'||!peer.name)throw new Error('invalid peer')
 if(typeof owner!=='string'||!owner)throw new Error('invalid owner')
 if(typeof call!=='function')throw new Error('invalid call')
 const options=transferArgs(args)
 if(options.destination.folder)throw new Error('unresolved destination folder')
 if(options.remoteHost!==peer.name)throw new Error('unknown remote host')
 const transferId=randomBytes(16).toString('hex')
 const remotePath=options.remotePath
 checkAbort(signal)
 let result:TransferResult
 if(options.strategy==='file'){
  const upload=options.direction==='upload'
  result=await transferFile(
   peer,
   call,
   options.direction,
   upload?options.source.path:options.destination.path,
   remotePath,
   'file',
   options.overwrite,
   {},
   transferId,
   progress,
   signal,
  )
 }else if(options.strategy==='existing'){
  checkAbort(signal)
  const localCheck=await verifyCheckout(peer,options.source.path,options.revision??'HEAD')
  checkAbort(signal)
  const remote=await call('file.verify',{direction:'upload',path:options.destination.path,revision:localCheck.revision})
  if(typeof remote?.revision!=='string'||remote.revision!==localCheck.revision)throw new Error('checkout revision mismatch')
  result={bytes:0,sha256:'',revision:remote.revision,files:size(remote.files)}
 }else{
  checkAbort(signal)
  const prepared=await prepareSource(peer,{path:options.source.path,strategy:options.strategy,revision:options.revision,untracked:options.untracked})
  try{
   const archivePeer:Peer={...peer,roots:[...peer.roots,dirname(prepared.path)]}
   result=await transferFile(
    archivePeer,
    call,
    'upload',
    prepared.path,
    options.destination.path,
    'archive',
    false,
    {revision:prepared.revision,files:prepared.files},
    transferId,
    progress,
    signal,
   )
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
}
