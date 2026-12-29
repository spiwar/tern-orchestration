import {afterEach,describe,expect,test} from 'bun:test'
import {existsSync,mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,sep} from 'node:path'
import {Broker} from '../src/broker'
import {Store} from '../src/db'
import {RemoteReceiver} from '../src/remote-receiver'
import type {DeliveryFolderResolver} from '../src/remote-folders'

const project='a'.repeat(32)
const job='rj_'+'0'.repeat(32)
const cleanups:Array<()=>Promise<void>|void>=[]

afterEach(async()=>{
 for(const cleanup of cleanups.reverse())await cleanup()
 cleanups.length=0
})

function git(cwd:string,args:string[]){
 const proc=Bun.spawnSync({cmd:['git','-C',cwd,...args],stdout:'pipe',stderr:'pipe',env:{...process.env,GIT_TERMINAL_PROMPT:'0'},windowsHide:true})
 if(proc.exitCode!==0)throw new Error(proc.stderr.toString()||`git ${args.join(' ')} failed`)
}
function setup(resolveFolder?:DeliveryFolderResolver){
 const dir=mkdtempSync(join(tmpdir(),'remote-receiver-'))
 const store=new Store(':memory:')
 const broker=new Broker({dataDir:dir},store)
 const receiver=new RemoteReceiver(broker,resolveFolder)
 cleanups.push(async()=>{await receiver.close();store.db.close();rmSync(dir,{recursive:true,force:true})})
 return {broker,receiver,dir,policy:broker.remotePolicy}
}

function envelope(payload:any,overrides:Record<string,unknown>={}){
 return {v:2,requestId:'req-1',host:'receiver',body:JSON.stringify(payload),...overrides}
}

function send(receiver:RemoteReceiver,payload:any,overrides:Record<string,unknown>={},input:Record<string,unknown>={}){
 return receiver.receive({envelope:envelope(payload,overrides),client:1,window:'',...input})
}

async function call(receiver:RemoteReceiver,payload:any,overrides:Record<string,unknown>={}){
 const response=await send(receiver,payload,overrides)
 expect(response.v).toBe(2)
 expect(response.requestId).toBe('req-1')
 expect(typeof response.body).toBe('string')
 return {receiver_id:response.receiver_id,result:JSON.parse(response.body)}
}

describe('RemoteReceiver',()=>{
 test('requires inbound client and string window origins',async()=>{
  const {receiver}=setup()
  const payload={owner:'c1',op:'hello',args:{},project}
  await expect(send(receiver,payload,{},{client:undefined})).rejects.toThrow('invalid request')
  await expect(send(receiver,payload,{},{client:0})).rejects.toThrow('invalid request')
  await expect(send(receiver,payload,{},{window:undefined})).rejects.toThrow('invalid request')
  await expect(send(receiver,payload,{v:1})).rejects.toThrow('invalid request')
  await expect(send(receiver,payload,{host:'local'})).rejects.toThrow('invalid host')
  const response=await send(receiver,payload)
  expect(response.v).toBe(2)
  expect(response.requestId).toBe('req-1')
 })

 test('disabled receiver answers hello without leaking workspace or info',async()=>{
  const {receiver,policy,dir}=setup(()=>{throw new Error('unexpected folder lookup')})
  const id=policy.settings().receiver_id
  const workspace=join(dir,'workspaces',project)
  const {result,receiver_id}=await call(receiver,{owner:'c1',op:'hello',args:{details:true,toolchains:['git'],delivery_folder:'downloads'},project})
  expect(receiver_id).toBe(id)
  expect(result).toEqual({version:2,receiver_id:id,enabled:false})
  expect(result.workspace).toBeUndefined()
  expect(result.info).toBeUndefined()
  expect(existsSync(workspace)).toBe(false)
  await expect(send(receiver,{owner:'c1',op:'status',args:{job_id:job},project,receiver_id:id})).rejects.toThrow('remote disabled')
  expect(existsSync(workspace)).toBe(false)
 })

 test('enabled hello computes workspace without creating it and reports info on request',async()=>{
  const {receiver,policy,dir}=setup()
  policy.enable(true)
  const id=policy.settings().receiver_id
  const workspace=join(dir,'workspaces',project)
  const {result,receiver_id}=await call(receiver,{owner:'c1',op:'hello',args:{},project})
  expect(receiver_id).toBe(id)
  expect(result).toEqual({version:2,receiver_id:id,enabled:true,workspace})
  expect(existsSync(workspace)).toBe(false)
  const toolchains=Array.from({length:40},(_,index)=>`tool${index}`)
  const detailed=await call(receiver,{owner:'c1',op:'hello',args:{details:true,toolchains},project})
  expect(typeof detailed.result.info.os).toBe('string')
  expect(typeof detailed.result.info.toolchains).toBe('object')
  expect(existsSync(workspace)).toBe(false)
 })

 test('hello resolves only an explicitly requested delivery folder',async()=>{
  const {receiver,policy,dir}=setup((folder):string=>realpathSync.native(join(dir,folder)))
  policy.enable(true)
  mkdirSync(join(dir,'documents'))
  const hello={owner:'c1',op:'hello',project}
  const {result}=await call(receiver,{...hello,args:{delivery_folder:'documents'}})
  expect(result.delivery_root).toBe(realpathSync.native(join(dir,'documents')))
  expect(result.info).toBeUndefined()
  expect((await call(receiver,{...hello,args:{delivery_folder:''}})).result.delivery_root).toBeUndefined()
  for(const delivery_folder of ['../documents','Desktop','constructor',null,1]){
   await expect(send(receiver,{...hello,args:{delivery_folder}})).rejects.toThrow('invalid delivery folder')
  }
 })

 test('requires valid owner, project and receiver id and rejects approved',async()=>{
  const {receiver,policy}=setup()
  policy.enable(true)
  const id=policy.settings().receiver_id
  await expect(send(receiver,{owner:'',op:'hello',args:{},project})).rejects.toThrow('invalid owner')
  await expect(send(receiver,{owner:'c1',op:'hello',args:{},project:'A'.repeat(32)})).rejects.toThrow('invalid project')
  await expect(send(receiver,{owner:'c1',op:'hello',args:{details:'yes'},project})).rejects.toThrow('invalid request')
  await expect(send(receiver,{owner:'c1',op:'hello',args:{},project,approved:false})).rejects.toThrow('invalid payload')
  await expect(send(receiver,{owner:'c1',op:'status',args:{job_id:job},project})).rejects.toThrow('receiver changed')
  await expect(send(receiver,{owner:'c1',op:'status',args:{job_id:job},project,receiver_id:'0'.repeat(32)})).rejects.toThrow('receiver changed')
  await expect(send(receiver,{owner:'c1',op:'status',args:{job_id:job},project,receiver_id:id})).rejects.toThrow('unknown job')
 })

 test('rejects actions after receiver id changes or is disabled',async()=>{
  const {receiver,policy,dir}=setup()
  const workspace=join(dir,'workspaces',project)
  policy.enable(true)
  const first=policy.settings().receiver_id
  const payload={owner:'c1',op:'status',args:{job_id:job},project,receiver_id:first}
  policy.enable(false)
  const second=policy.settings().receiver_id
  expect(second).not.toBe(first)
  await expect(send(receiver,payload)).rejects.toThrow('remote disabled')
  expect(existsSync(workspace)).toBe(false)
  policy.enable(true)
  const third=policy.settings().receiver_id
  expect(third).not.toBe(first)
  await expect(send(receiver,payload)).rejects.toThrow('receiver changed')
  expect(existsSync(workspace)).toBe(false)
  const hello=await call(receiver,{owner:'c1',op:'hello',args:{},project})
  expect(hello.receiver_id).toBe(third)
 await expect(send(receiver,{...payload,receiver_id:third})).rejects.toThrow('unknown job')
 expect(existsSync(workspace)).toBe(false)
})

test('validates optional known byte counts on status only',async()=>{
 const {receiver,policy}=setup()
 policy.enable(true)
 const id=policy.settings().receiver_id
 const payload={owner:'c1',op:'status',args:{job_id:job},project,receiver_id:id}
 for(const bad of ['-1','01','+1','1.0','',' 1','1e3','9007199254740992',1,null,{}]){
  await expect(send(receiver,{...payload,args:{job_id:job,known_stdout:bad}})).rejects.toThrow('invalid request')
  await expect(send(receiver,{...payload,args:{job_id:job,known_stderr:bad}})).rejects.toThrow('invalid request')
 }
 await expect(send(receiver,{...payload,args:{job_id:job,known_stdout:'0',known_stderr:'12'}})).rejects.toThrow('unknown job')
 await expect(send(receiver,{...payload,args:{job_id:job}})).rejects.toThrow('unknown job')
 await expect(send(receiver,{...payload,op:'cancel',args:{job_id:job,known_stdout:'0'}})).rejects.toThrow('invalid request')
 await expect(send(receiver,{...payload,op:'cancel',args:{job_id:job,known_stderr:'0'}})).rejects.toThrow('invalid request')
 await expect(send(receiver,{...payload,op:'cancel',args:{job_id:job}})).rejects.toThrow('unknown job')
})

test('exec validates env before creating a workspace and forwards overrides to the runner',async()=>{
 const {receiver,policy,dir}=setup()
 policy.enable(true)
 const payload={owner:'c1',op:'exec',project,receiver_id:policy.settings().receiver_id}
 const cwd=join(dir,'workspaces',project)
 const args={job_id:job,argv:[process.execPath,'-e','process.exit(0)'],cwd}
 for(const env of [null,[],{A:1},{'A=B':'x'},{A:'x\0'},{tern_orch_token:'x'}]){
  await expect(send(receiver,{...payload,args:{...args,env}})).rejects.toThrow('invalid env')
 }
 expect(existsSync(cwd)).toBe(false)
 const {result}=await call(receiver,{...payload,args:{...args,env:{A:'receiver-only'}}})
 expect(JSON.stringify(result)).not.toContain('receiver-only')
 await expect(send(receiver,{...payload,args})).rejects.toThrow('different request')
})

test('status forwards known byte counts to active jobs',async()=>{
 const {receiver,policy,dir}=setup()
 policy.enable(true)
 const id=policy.settings().receiver_id
 const workspace=join(dir,'workspaces',project)
 const script=`process.stdout.write('é');setInterval(()=>{},1000)`
 await call(receiver,{owner:'c1',op:'exec',args:{job_id:job,argv:[process.execPath,'-e',script],cwd:workspace,timeout_ms:5000},project,receiver_id:id})
 let first:Record<string,unknown>|undefined
 const deadline=Date.now()+5000
 for(;;){
  const status=await call(receiver,{owner:'c1',op:'status',args:{job_id:job},project,receiver_id:id})
  if(status.result.stdout_bytes===2){first=status.result;break}
  if(Date.now()>=deadline)throw new Error('job output did not arrive')
  await Bun.sleep(20)
 }
 expect(first).toMatchObject({state:'running',stdout:'é',stdout_bytes:2,stderr_bytes:0})
 const unchanged=await call(receiver,{owner:'c1',op:'status',args:{job_id:job,known_stdout:'2',known_stderr:'0'},project,receiver_id:id})
 expect(unchanged.result).toMatchObject({state:'running',stdout_bytes:2,stderr_bytes:0})
 expect('stdout' in unchanged.result).toBe(false)
 expect('stderr' in unchanged.result).toBe(false)
 const cancelled=await call(receiver,{owner:'c1',op:'cancel',args:{job_id:job},project,receiver_id:id})
 expect(cancelled.result.state).toBe('cancelled')
})

 test('rejects workspace escapes for exec and file operations',async()=>{
  const {receiver,policy,dir}=setup()
  policy.enable(true)
  const id=policy.settings().receiver_id
  const outside=join(dir,'outside')
  mkdirSync(outside,{recursive:true})
  const workspace=join(dir,'workspaces',project)
  await expect(send(receiver,{owner:'c1',op:'exec',args:{job_id:job,argv:['git','status'],cwd:outside},project,receiver_id:id})).rejects.toThrow('path not allowed')
  await expect(send(receiver,{owner:'c1',op:'exec',args:{job_id:job,argv:['git','status'],cwd:workspace+sep+'..'},project,receiver_id:id})).rejects.toThrow('unsafe path')
  await expect(send(receiver,{owner:'c1',op:'file.upload.begin',args:{direction:'upload',transfer_id:'b'.repeat(32),path:join(outside,'file.txt'),total:1,sha256:'0'.repeat(64)},project,receiver_id:id})).rejects.toThrow('path not allowed')
  await expect(send(receiver,{owner:'c1',op:'file.upload.begin',args:{direction:'upload',transfer_id:'c'.repeat(32),path:workspace+sep+'..'+sep+'escape.txt',total:1,sha256:'0'.repeat(64)},project,receiver_id:id})).rejects.toThrow('unsafe path')
  await expect(send(receiver,{owner:'c1',op:'file.write.begin',args:{direction:'upload',transfer_id:'d'.repeat(32),path:join(outside,'file.txt')},project,receiver_id:id})).rejects.toThrow('unsupported operation')
 })

 test('job operations do not resolve or create workspace',async()=>{
  const {receiver,policy,dir}=setup()
  policy.enable(true)
  const id=policy.settings().receiver_id
  const workspace=join(dir,'workspaces',project)
  for(const op of ['status','output','cancel']){
   await expect(send(receiver,{owner:'c1',op,args:{job_id:job},project,receiver_id:id})).rejects.toThrow('unknown job')
  }
  expect(existsSync(workspace)).toBe(false)
  mkdirSync(join(dir,'workspaces'),{recursive:true})
  writeFileSync(workspace,'blocked')
  for(const op of ['status','output','cancel']){
   await expect(send(receiver,{owner:'c1',op,args:{job_id:job},project,receiver_id:id})).rejects.toThrow('unknown job')
  }
 })

 test('file chunks and abort do not resolve workspace after opening',async()=>{
  const {receiver,policy,dir}=setup()
  const checkoutPath=join(dir,'checkout')
  mkdirSync(checkoutPath,{recursive:true})
  git(checkoutPath,['init','-q'])
  const checkout=realpathSync(checkoutPath)
  policy.checkout(project,checkout)
  policy.enable(true)
  const id=policy.settings().receiver_id
  const upload='a'.repeat(32)
  const download='b'.repeat(32)
  const uploadPath=join(checkout,'upload.txt')
  const source=join(checkout,'source.txt')
  writeFileSync(source,'hello')
  await call(receiver,{owner:'c1',op:'file.upload.begin',args:{direction:'upload',transfer_id:upload,path:uploadPath,total:3,sha256:'0'.repeat(64)},project,receiver_id:id})
  await call(receiver,{owner:'c1',op:'file.download.begin',args:{direction:'download',transfer_id:download,path:source},project,receiver_id:id})
  rmSync(join(checkout,'.git'),{recursive:true,force:true})
  const chunk=await call(receiver,{owner:'c1',op:'file.upload.chunk',args:{direction:'upload',transfer_id:upload,offset:0,data:Buffer.from('he').toString('base64')},project,receiver_id:id})
  expect(chunk.result).toEqual({offset:2})
  const read=await call(receiver,{owner:'c1',op:'file.download.chunk',args:{direction:'download',transfer_id:download,offset:0,length:2},project,receiver_id:id})
  expect(read.result).toEqual({offset:2,data:Buffer.from('he').toString('base64'),eof:false})
  await expect(send(receiver,{owner:'c1',op:'file.verify',args:{direction:'upload',path:source,revision:'HEAD'},project,receiver_id:id})).rejects.toThrow('not a git checkout')
  await expect(send(receiver,{owner:'c1',op:'file.upload.finish',args:{direction:'upload',transfer_id:upload},project,receiver_id:id})).rejects.toThrow('not a git checkout')
  const aborted=await call(receiver,{owner:'c1',op:'file.upload.abort',args:{direction:'upload',transfer_id:upload},project,receiver_id:id})
  expect(aborted.result).toEqual({ok:true})
  const abortedDownload=await call(receiver,{owner:'c1',op:'file.download.abort',args:{direction:'download',transfer_id:download},project,receiver_id:id})
  expect(abortedDownload.result).toEqual({ok:true})
 })

 test('file chunks and abort keep receiver, project and owner checks',async()=>{
  const {receiver,policy,dir}=setup()
  policy.enable(true)
  const id=policy.settings().receiver_id
  const workspace=join(dir,'workspaces',project)
  const transfer='c'.repeat(32)
  const begin=await call(receiver,{owner:'c1',op:'file.upload.begin',args:{direction:'upload',transfer_id:transfer,path:join(workspace,'file.txt'),total:3,sha256:'0'.repeat(64)},project,receiver_id:id})
  expect(begin.result).toEqual({transfer_id:transfer,offset:0})
  expect(existsSync(workspace)).toBe(true)
  await expect(send(receiver,{owner:'c2',op:'file.upload.abort',args:{direction:'upload',transfer_id:transfer},project,receiver_id:id})).rejects.toThrow('transfer belongs to another owner')
  const otherProject='b'.repeat(32)
  const chunkArgs={direction:'upload',transfer_id:transfer,offset:0,data:Buffer.from('he').toString('base64')}
  await expect(send(receiver,{owner:'c1',op:'file.upload.chunk',args:chunkArgs,project:otherProject,receiver_id:id})).rejects.toThrow('transfer belongs to another owner')
  await expect(send(receiver,{owner:'c1',op:'file.upload.abort',args:{direction:'upload',transfer_id:transfer},project:otherProject,receiver_id:id})).rejects.toThrow('transfer belongs to another owner')
  expect(existsSync(join(dir,'workspaces',otherProject))).toBe(false)
  await expect(send(receiver,{owner:'c1',op:'file.upload.chunk',args:chunkArgs,project,receiver_id:'0'.repeat(32)})).rejects.toThrow('receiver changed')
  policy.enable(false)
  await expect(send(receiver,{owner:'c1',op:'file.upload.abort',args:{direction:'upload',transfer_id:transfer},project,receiver_id:id})).rejects.toThrow('remote disabled')
  policy.enable(true)
  const current=policy.settings().receiver_id
  await expect(send(receiver,{owner:'c1',op:'file.upload.chunk',args:chunkArgs,project,receiver_id:id})).rejects.toThrow('receiver changed')
  const chunk=await call(receiver,{owner:'c1',op:'file.upload.chunk',args:chunkArgs,project,receiver_id:current})
  expect(chunk.result).toEqual({offset:2})
  const abort=await call(receiver,{owner:'c1',op:'file.upload.abort',args:{direction:'upload',transfer_id:transfer},project,receiver_id:current})
  expect(abort.result).toEqual({ok:true})
 })
})
