import {statfsSync,statSync} from 'node:fs'
import * as os from 'node:os'
import {join} from 'node:path'
import type {Broker} from './broker'
import {argvArg,envArg,safePath,toolchainsArg,validHost,type Peer,type RemotePolicy} from './remote-policy'
import {RemoteRunner} from './remote-runner'
import {RemoteFiles} from './remote-files'
import {deliveryFolder,resolveDeliveryFolder,type DeliveryFolderResolver} from './remote-folders'

const jobIdPattern=/^rj_[0-9a-f]{32}$/
const projectPattern=/^[0-9a-f]{32}$/
const receiverIdPattern=/^[0-9a-f]{32}$/
const controlPattern=/[\x00-\x1f\x7f]/
const uploadOps:Record<string,true>={'file.upload.begin':true,'file.upload.chunk':true,'file.upload.finish':true,'file.upload.abort':true}
const downloadOps:Record<string,true>={'file.download.begin':true,'file.download.chunk':true,'file.download.finish':true,'file.download.abort':true}
const maxTimeout=2147483647

type RequestPayload={owner:string;op:string;args:any;project:string;receiver_id?:string}
type Request={requestId:string;host:string;payload:RequestPayload}

function object(value:unknown):value is Record<string,any>{
 return !!value&&typeof value==='object'&&!Array.isArray(value)
}

function only(value:Record<string,any>,keys:string[],message='invalid request'){
 for(const key of Object.keys(value))if(!keys.includes(key))throw new Error(message)
}

function ownerArg(value:unknown):string{
 if(typeof value!=='string'||!value||controlPattern.test(value))throw new Error('invalid owner')
 return value
}

function projectArg(value:unknown):string{
 if(typeof value!=='string'||!projectPattern.test(value))throw new Error('invalid project')
 return value
}

function jobId(value:unknown):string{
 if(typeof value!=='string'||!jobIdPattern.test(value))throw new Error('invalid request')
 return value
}

function safeError(error:unknown):Error{
 const message=error instanceof Error?error.message:''
 return new Error(/^[a-z][a-z0-9 _-]{0,79}$/.test(message)?message:'remote operation failed')
}

function helloArgs(value:unknown){
 if(!object(value))throw new Error('invalid request')
 only(value,['details','toolchains','delivery_folder'])
 if(value.details!==undefined&&typeof value.details!=='boolean')throw new Error('invalid request')
 return {details:value.details===true,toolchains:toolchainsArg(value.toolchains),folder:deliveryFolder(value.delivery_folder)}
}

function execArgs(value:unknown){
 if(!object(value))throw new Error('invalid request')
 only(value,['job_id','argv','cwd','timeout_ms','env'])
 const job_id=jobId(value.job_id)
 const argv=argvArg(value.argv)
 if(typeof value.cwd!=='string'||!value.cwd)throw new Error('invalid request')
 const timeout_ms=value.timeout_ms
 if(timeout_ms!==undefined&&(!Number.isSafeInteger(timeout_ms)||timeout_ms<=0||timeout_ms>maxTimeout))throw new Error('invalid request')
 return {job_id,argv,cwd:value.cwd,timeout_ms,env:envArg(value.env)}
}

function countArg(value:unknown){
 if(value===undefined)return undefined
 if(typeof value!=='string'||!/^(0|[1-9][0-9]*)$/.test(value))throw new Error('invalid request')
 const count=Number(value)
 if(!Number.isSafeInteger(count))throw new Error('invalid request')
 return value
}

function statusArgs(value:unknown){
 if(!object(value))throw new Error('invalid request')
 only(value,['job_id','known_stdout','known_stderr'])
 const job_id=jobId(value.job_id)
 const known_stdout=countArg(value.known_stdout)
 const known_stderr=countArg(value.known_stderr)
 return {job_id,...(known_stdout!==undefined?{known_stdout}:{}),...(known_stderr!==undefined?{known_stderr}:{})}
}

function cancelArgs(value:unknown){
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
 private readonly policy:RemotePolicy
 private readonly runner:RemoteRunner
 private readonly files:RemoteFiles
 private closed=false

 constructor(b:Broker,private readonly resolveFolder:DeliveryFolderResolver=resolveDeliveryFolder){
  this.dir=b.opts.dataDir
  this.policy=b.remotePolicy
  this.runner=new RemoteRunner(this.dir,b.store.db)
  this.files=new RemoteFiles(join(this.dir,'remote-files'))
 }

 async receive(input:any):Promise<any>{
  if(this.closed)throw new Error('remote receiver closed')
  if(!object(input))throw new Error('invalid request')
  const {envelope,client,window}=input
  if(typeof client!=='number'||!Number.isFinite(client)||client<=0)throw new Error('invalid request')
  if(typeof window!=='string')throw new Error('invalid request')
  const request=this.parseEnvelope(envelope)
  let result:any
  try{result=await this.dispatch(request)}
  catch(error){throw safeError(error)}
  let body:string|undefined
  try{body=JSON.stringify(result??null)}catch{throw new Error('invalid response')}
  if(typeof body!=='string')throw new Error('invalid response')
  const receiver_id=request.payload.op==='hello'&&result&&typeof result.receiver_id==='string'?result.receiver_id:this.policy.settings().receiver_id
  return {v:2,requestId:request.requestId,receiver_id,body}
 }

 private parseEnvelope(value:unknown):Request{
  if(!object(value))throw new Error('invalid request')
  only(value,['v','requestId','host','body'])
  if(value.v!==2)throw new Error('invalid request')
  const requestId=value.requestId
  if(typeof requestId!=='string'||!requestId||controlPattern.test(requestId))throw new Error('invalid request')
  let host:string
  try{host=validHost(value.host)}catch{throw new Error('invalid host')}
  if(typeof value.body!=='string')throw new Error('invalid payload')
  let payload:unknown
  try{payload=JSON.parse(value.body)}catch{throw new Error('invalid payload')}
  if(!object(payload))throw new Error('invalid payload')
  only(payload,['owner','op','args','project','receiver_id'],'invalid payload')
  const owner=ownerArg(payload.owner)
  const op=payload.op
  if(typeof op!=='string'||!op||controlPattern.test(op))throw new Error('invalid payload')
  const project=projectArg(payload.project)
  if(payload.receiver_id!==undefined&&(typeof payload.receiver_id!=='string'||!receiverIdPattern.test(payload.receiver_id)))throw new Error('invalid receiver')
  if(payload.args===undefined)throw new Error('invalid payload')
  return {requestId,host,payload:{owner,op,args:payload.args,project,receiver_id:payload.receiver_id}}
 }

 private async dispatch(request:Request):Promise<any>{
  const {host,payload}=request
  const op=payload.op,args=payload.args
  if(op==='hello')return this.hello(payload,args)
  const settings=this.policy.settings()
  if(!settings.enabled)throw new Error('remote disabled')
  if(payload.receiver_id!==settings.receiver_id)throw new Error('receiver changed')
  let clean:any
  if(op==='exec')clean=execArgs(args)
  else if(op==='status')clean=statusArgs(args)
  else if(op==='cancel')clean=cancelArgs(args)
  else if(op==='output')clean=outputArgs(args)
  else if(op.startsWith('file.'))fileDirection(op,args)
  else throw new Error('unsupported operation')
  const owner=JSON.stringify([payload.project,payload.owner])
  if(op==='status')return this.runner.run(owner,host,op,clean)
  if(op==='output')return this.runner.run(owner,host,op,clean)
  if(op==='cancel')return this.runner.run(owner,host,op,clean)
  const needsWorkspace=op==='exec'||op==='file.verify'||op.endsWith('.begin')||op.endsWith('.finish')
  const workspace=needsWorkspace?this.policy.workspace(payload.project,true):undefined
  const peer:Peer={name:host,roots:workspace===undefined?[]:[workspace]}
  if(op==='exec')return this.exec(peer,owner,host,clean)
  return this.files.handle(peer,owner,op,args)
 }

 private async hello(payload:RequestPayload,args:unknown){
  const {details,toolchains,folder}=helloArgs(args)
  const settings=this.policy.settings()
  const result:any={version:2,receiver_id:settings.receiver_id,enabled:settings.enabled}
  if(!settings.enabled)return result
  result.workspace=this.policy.workspace(payload.project,false)
  if(folder)result.delivery_root=await this.resolveFolder(folder)
  const wantsToolchains=!!toolchains&&toolchains.length>0
  if(!details&&!wantsToolchains)return result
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

 private async exec(peer:Peer,owner:string,host:string,value:ReturnType<typeof execArgs>){
  const cwd=safePath(peer,value.cwd,false)
  let directory=false
  try{directory=statSync(cwd).isDirectory()}catch{throw new Error('invalid request')}
  if(!directory)throw new Error('invalid request')
  const request:any={job_id:value.job_id,argv:value.argv,cwd}
  if(value.timeout_ms!==undefined)request.timeout_ms=value.timeout_ms
  if(value.env)request.env=value.env
  return this.runner.run(owner,host,'exec',request)
 }

 async close():Promise<void>{
  if(this.closed)return
  this.closed=true
  this.files.close()
  await this.runner.close()
 }
}
