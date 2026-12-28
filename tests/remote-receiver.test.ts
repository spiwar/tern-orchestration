import {afterEach,describe,expect,test} from 'bun:test'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'
import {Store} from '../src/db'
import {RemoteAuth} from '../src/remote-policy'
import {RemoteReceiver} from '../src/remote-receiver'

const key='a'.repeat(64)
const cleanups:Array<()=>Promise<void>|void>=[]

afterEach(async()=>{
 for(const cleanup of cleanups.reverse())await cleanup()
 cleanups.length=0
})

function setup(options:{mode:'ask'|'trusted';operations:string[];commands?:string[][]}){
 const senderDir=mkdtempSync(join(tmpdir(),'remote-sender-'))
 const receiverDir=mkdtempSync(join(tmpdir(),'remote-receiver-'))
 const peer=(name:string)=>({name,key,mode:options.mode,roots:[tmpdir()],operations:options.operations,commands:options.commands??[]})
 writeFileSync(join(senderDir,'remote.json'),JSON.stringify({name:'sender',peers:[peer('receiver')]}))
 writeFileSync(join(receiverDir,'remote.json'),JSON.stringify({name:'receiver',peers:[peer('sender')]}))
 const store=new Store(':memory:')
 const receiver=new RemoteReceiver(new Broker({dataDir:receiverDir},store))
 const sender=new RemoteAuth(senderDir,store.db)
 cleanups.push(async()=>{await receiver.close();store.db.close();rmSync(senderDir,{recursive:true,force:true});rmSync(receiverDir,{recursive:true,force:true})})
 const send=(payload:any)=>sender.seal('receiver',payload)
 const receive=(envelope:any,input:any={})=>receiver.receive({envelope,client:1,window:'',...input})
 return {receiver,sender,send,receive}
}

describe('RemoteReceiver',()=>{
 test('requires inbound client and string window origins',async()=>{
  const {sender,send,receive}=setup({mode:'ask',operations:[]})
  const envelope=send({owner:'c1',op:'hello',args:{},approved:false})
  await expect(receive(envelope,{client:undefined})).rejects.toThrow('invalid request')
  await expect(receive(envelope,{client:0})).rejects.toThrow('invalid request')
  await expect(receive(envelope,{window:undefined})).rejects.toThrow('invalid request')
  const reply=await receive(envelope)
  expect(sender.verify(envelope,reply)).toEqual({version:1,mode:'ask'})
 })

 test('allows bare hello without info scope but rejects details',async()=>{
  const {send,receive}=setup({mode:'ask',operations:[]})
  await expect(receive(send({owner:'c1',op:'hello',args:{details:true},approved:false}))).rejects.toThrow('operation not allowed')
  await expect(receive(send({owner:'c1',op:'hello',args:{details:'yes'},approved:false}))).rejects.toThrow('invalid request')
 })

 test('enforces trusted exec commands and ask approval',async()=>{
  const trusted=setup({mode:'trusted',operations:['exec'],commands:[['git','status']]})
  const job='rj_'+'0'.repeat(32)
  await expect(trusted.receive(trusted.send({owner:'c1',op:'exec',args:{job_id:job,argv:['git','diff'],cwd:tmpdir()},approved:false}))).rejects.toThrow('command not allowed')
  const ask=setup({mode:'ask',operations:['exec'],commands:[['git','status']]})
  await expect(ask.receive(ask.send({owner:'c1',op:'exec',args:{job_id:job,argv:['git','status'],cwd:tmpdir()},approved:false}))).rejects.toThrow('approval required')
 })

 test('rejects file direction mismatch and controller-only ops',async()=>{
  const {send,receive}=setup({mode:'trusted',operations:['upload','download']})
  await expect(receive(send({owner:'c1',op:'file.upload.begin',args:{direction:'download',transfer_id:'a'.repeat(32),path:'x'},approved:false}))).rejects.toThrow('invalid request')
  await expect(receive(send({owner:'c1',op:'file.read.begin',args:{direction:'upload',transfer_id:'a'.repeat(32),path:'x'},approved:false}))).rejects.toThrow('unsupported operation')
 })

 test('rejects replayed and wrong-target envelopes',async()=>{
  const {send,receive}=setup({mode:'ask',operations:[]})
  const envelope=send({owner:'c1',op:'hello',args:{},approved:false})
  await receive(envelope)
  await expect(receive(envelope)).rejects.toThrow('unauthorized')
  await expect(receive({...envelope,to:'other'})).rejects.toThrow('unauthorized')
 })
})
