import {afterEach,describe,expect,test} from 'bun:test'
import {existsSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,sep} from 'node:path'
import {Broker} from '../src/broker'
import {Store} from '../src/db'
import {RemoteReceiver} from '../src/remote-receiver'

const project='a'.repeat(32)
const job='rj_'+'0'.repeat(32)
const cleanups:Array<()=>Promise<void>|void>=[]

afterEach(async()=>{
 for(const cleanup of cleanups.reverse())await cleanup()
 cleanups.length=0
})

function setup(){
 const dir=mkdtempSync(join(tmpdir(),'remote-receiver-'))
 const store=new Store(':memory:')
 const broker=new Broker({dataDir:dir},store)
 const receiver=new RemoteReceiver(broker)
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
  const {receiver,policy,dir}=setup()
  const id=policy.settings().receiver_id
  const workspace=join(dir,'workspaces',project)
  const {result,receiver_id}=await call(receiver,{owner:'c1',op:'hello',args:{details:true,toolchains:['git']},project})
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
  expect(existsSync(workspace)).toBe(true)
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

 test('allows file operations inside workspace and scopes them by project and owner',async()=>{
  const {receiver,policy,dir}=setup()
  policy.enable(true)
  const id=policy.settings().receiver_id
  const workspace=join(dir,'workspaces',project)
  const transfer='e'.repeat(32)
  const begin=await call(receiver,{owner:'c1',op:'file.upload.begin',args:{direction:'upload',transfer_id:transfer,path:join(workspace,'file.txt'),total:1,sha256:'0'.repeat(64)},project,receiver_id:id})
  expect(begin.result).toEqual({transfer_id:transfer,offset:0})
  expect(existsSync(workspace)).toBe(true)
  await expect(send(receiver,{owner:'c2',op:'file.upload.abort',args:{direction:'upload',transfer_id:transfer},project,receiver_id:id})).rejects.toThrow('transfer belongs to another owner')
  const abort=await call(receiver,{owner:'c1',op:'file.upload.abort',args:{direction:'upload',transfer_id:transfer},project,receiver_id:id})
  expect(abort.result).toEqual({ok:true})
 })
})
