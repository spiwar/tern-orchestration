import {statfsSync,statSync} from 'node:fs'
import * as os from 'node:os'
import {join} from 'node:path'
import type {Broker} from './broker'
import {RemoteAuth,allowed,config,safePath,type Peer,type Payload} from './remote-policy'
import {RemoteRunner} from './remote-runner'
import {RemoteFiles} from './remote-files'

const jobIdPattern=/^rj_[0-9a-f]{32}$/
const toolchainPattern=/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/
const uploadOps:Record<string,true>={'file.upload.begin':true,'file.upload.chunk':true,'file.upload.finish':true,'file.upload.abort':true}
const downloadOps:Record<string,true>={'file.download.begin':true,'file.download.chunk':true,'file.download.finish':true,'file.download.abort':true}
const maxToolchains=32
const maxArgv=4096
const maxArgLength=32768
const maxArgvLength=262144
const maxTimeout=2147483647

function object(value:unknown):value is Record<string,any>{
 return !!value&&typeof value==='object'&&!Array.isArray(value)
}

function only(value:Record<string,any>,keys:string[]){
 for(const key of Object.keys(value))if(!keys.includes(key))throw new Error('invalid request')
}

function text(value:unknown,limit=4096){
 if(typeof value!=='string'||!value||value.length>limit)throw new Error('invalid request')
 return value
}

function jobId(value:unknown){
 if(typeof value!=='string'||!jobIdPattern.test(value))throw new Error('invalid request')
 return value
}

function safeError(error:unknown):Error{
 const message=error instanceof Error?error.message:''
 return new Error(/^[a-z][a-z0-9 _-]{0,79}$/.test(message)?message:'remote operation failed')
}

function helloArgs(value:unknown){
 if(!object(value))throw new Error('invalid request')
 only(value,['details','toolchains'])
 if(value.details!==undefined&&typeof value.details!=='boolean')throw new Error('invalid request')
 let toolchains:string[]|undefined
 if(value.toolchains!==undefined){
  if(!Array.isArray(value.toolchains)||value.toolchains.length>maxToolchains)throw new Error('invalid request')
  const seen=new Set<string>()
  toolchains=[]
  for(const name of value.toolchains){
   if(typeof name!=='string'||!toolchainPattern.test(name))throw new Error('invalid request')
   if(!seen.has(name)){seen.add(name);toolchains.push(name)}
  }
 }
 return {details:value.details===true,toolchains}
}

function execArgs(value:unknown){
 if(!object(value))throw new Error('invalid request')
 only(value,['job_id','argv','cwd','timeout_ms'])
 const job_id=jobId(value.job_id)
 const argv=value.argv
 if(!Array.isArray(argv)||argv.length===0||argv.length>maxArgv)throw new Error('invalid request')
 let total=0
 const copy:string[]=[]
 for(const arg of argv){
  if(typeof arg!=='string'||arg.length>maxArgLength||arg.includes('\0'))throw new Error('invalid request')
  total+=arg.length
  if(total>maxArgvLength)throw new Error('invalid request')
  copy.push(arg)
 }
 if(!copy[0])throw new Error('invalid request')
 const cwd=text(value.cwd)
 const timeout_ms=value.timeout_ms
 if(timeout_ms!==undefined&&(!Number.isSafeInteger(timeout_ms)||timeout_ms<=0||timeout_ms>maxTimeout))throw new Error('invalid request')
 return {job_id,argv:copy,cwd,timeout_ms}
}

function statusArgs(value:unknown){
 if(!object(value))throw new Error('invalid request')
 only(value,['job_id'])
 return {job_id:jobId(value.job_id)}
}

function outputArgs(value:unknown){
 if(!object(value))throw new Error('invalid request')
 only(value,['job_id','stream','offset'])
 const job_id=jobId(value.job_id)
 const stream=value.stream
 if(stream!==undefined&&stream!=='stdout'&&stream!=='stderr')throw new Error('invalid request')
 const offset=value.offset
 if(offset!==undefined&&(!Number.isSafeInteger(offset)||offset<0))throw new Error('invalid request')
 const result:any={job_id}
 if(stream!==undefined)result.stream=stream
 if(offset!==undefined)result.offset=offset
 return result
}

function fileDirection(op:string,value:unknown):'upload'|'download'{
 if(!object(value))throw new Error('invalid request')
 const direction=value.direction
 if(op==='file.verify'){
  if(direction!=='upload'&&direction!=='download')throw new Error('invalid request')
  return direction
 }
 if(uploadOps[op]){
  if(direction!=='upload')throw new Error('invalid request')
  return 'upload'
 }
 if(downloadOps[op]){
  if(direction!=='download')throw new Error('invalid request')
  return 'download'
 }
 throw new Error('unsupported operation')
}

function diskInfo(dir:string){
 try{
  const stats=statfsSync(dir)
  const total=Number(stats.bsize)*Number(stats.blocks)
  const free=Number(stats.bsize)*Number(stats.bavail)
  if(!Number.isFinite(total)||!Number.isFinite(free))return undefined
  return {total,free}
 }catch{return undefined}
}

export class RemoteReceiver{
 private readonly dir:string
 private readonly auth:RemoteAuth
 private readonly runner:RemoteRunner
 private readonly files:RemoteFiles
 private closed=false

 constructor(b:Broker){
  this.dir=b.opts.dataDir
  this.auth=new RemoteAuth(this.dir,b.store.db)
  this.runner=new RemoteRunner(this.dir,b.store.db)
  this.files=new RemoteFiles(join(this.dir,'remote-files'))
 }

 async receive(input:any):Promise<any>{
  if(this.closed)throw new Error('remote receiver closed')
  if(!object(input))throw new Error('invalid request')
  const {envelope,client,window}=input
  if(typeof client!=='number'||!Number.isFinite(client)||client<=0)throw new Error('invalid request')
  if(typeof window!=='string')throw new Error('invalid request')
  let peer:Peer,payload:Payload
  try{
   const opened=this.auth.open(envelope)
   peer=opened.peer
   payload=opened.payload
  }catch{throw new Error('unauthorized')}
  let result:any
  try{result=await this.dispatch(peer,payload)}
  catch(error){throw safeError(error)}
  try{return this.auth.reply(envelope,result)}
  catch{throw new Error('unauthorized')}
 }

 private async dispatch(peer:Peer,payload:Payload):Promise<any>{
  const op=payload.op
  const args=payload.args
  if(op==='hello')return this.hello(peer,payload,args)
  if(op==='exec')return this.exec(peer,payload,args)
  if(op==='status'){
   const value=statusArgs(args)
   allowed(peer,'status',payload.approved)
   return this.run(peer,payload,op,value)
  }
  if(op==='output'){
   const value=outputArgs(args)
   allowed(peer,'output',payload.approved)
   return this.run(peer,payload,op,value)
  }
  if(op==='cancel'){
   const value=statusArgs(args)
   allowed(peer,'cancel',payload.approved)
   return this.run(peer,payload,op,value)
  }
  if(op.startsWith('file.')){
   const direction=fileDirection(op,args)
   allowed(peer,direction,payload.approved)
   return this.files.handle(peer,JSON.stringify([peer.name,payload.owner]),op,args,payload.approved)
  }
  throw new Error('unsupported operation')
 }

 private async hello(peer:Peer,payload:Payload,args:unknown){
  const {details,toolchains}=helloArgs(args)
  const result:any={version:1,mode:peer.mode}
  const wantsToolchains=!!toolchains&&toolchains.length>0
  if(!details&&!wantsToolchains)return result
  allowed(peer,'info',payload.approved)
  const info:any={}
  if(details){
   const cpus=os.cpus()
   info.os=`${os.platform()} ${os.release()}`
   info.arch=os.arch()
   info.cpu=cpus[0]?.model?.trim()||cpus.length
   info.ram=os.totalmem()
   const disk=diskInfo(this.dir)
   if(disk)info.disk=disk
  }
  if(wantsToolchains){
   const found:Record<string,string>={}
   for(const name of toolchains!){
    let path:string|null=null
    try{path=Bun.which(name)}catch{}
    if(path)found[name]=path
   }
   info.toolchains=found
  }
  result.info=info
  return result
 }

 private async exec(peer:Peer,payload:Payload,args:unknown){
  const value=execArgs(args)
  allowed(peer,'exec',payload.approved,value.argv)
  const cwd=safePath(peer,value.cwd,false)
  let directory=false
  try{directory=statSync(cwd).isDirectory()}catch{throw new Error('invalid request')}
  if(!directory)throw new Error('invalid request')
  const request:any={job_id:value.job_id,argv:value.argv,cwd}
  if(value.timeout_ms!==undefined)request.timeout_ms=value.timeout_ms
  return this.run(peer,payload,'exec',request)
 }

 private async run(peer:Peer,payload:Payload,op:string,args:any){
  const cfg=config(this.dir)
  if(!cfg.name)throw new Error('remote disabled')
  return this.runner.run(JSON.stringify([peer.name,payload.owner]),cfg.name,op,args)
 }

 async close():Promise<void>{
  if(this.closed)return
  this.closed=true
  this.files.close()
  await this.runner.close()
 }
}
