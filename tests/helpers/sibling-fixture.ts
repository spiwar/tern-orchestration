import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {RuntimeHooks,RuntimeStartOptions} from '../../src/acp-runtime'
import {Broker,type RuntimeLike} from '../../src/broker'
import type {CoordinatorBinding,DispatchRecord,NormalizedPermissionMode,WorkerRecord} from '../../src/types'

class SiblingRuntime implements RuntimeLike{
 supportsSteer=true
 supportsPeerRestore=true
 peerDisconnected=false
 hasBackgroundWork=false
 stopped=false
 sessionId:string
 turn=Promise.withResolvers<void>()
 prompt=''
 starts:string[]=[]
 steers:string[]=[]
 peers:string[]=[]
 steer?:RuntimeLike['steer']
 schedulePeerSteer?:RuntimeLike['schedulePeerSteer']
 peerSteerTake?:()=>string|undefined
 onSteer=async(_text:string)=>true
 onPeer=async(_text:string,_signal:AbortSignal)=>'Peer answer'
 constructor(readonly worker:WorkerRecord,private hooks:RuntimeHooks,readonly options:RuntimeStartOptions,private restore:{answer:SiblingRuntime['onPeer']}){
  this.sessionId=worker.acpSessionId??crypto.randomUUID()
 }
 get token(){return this.options.dispatchToken!}
 start(dispatch:DispatchRecord,prompt:string){
  this.hooks.sessionReady?.(this.worker.id,{acpSessionId:this.sessionId})
  this.prompt=prompt
  this.turn=Promise.withResolvers<void>()
  this.starts.push(dispatch.id)
  return this.turn.promise
 }
 peerSteer(text:string){this.steers.push(text);return this.onSteer(text)}
 armPeerSteerSchedule(){
  this.schedulePeerSteer=take=>{this.peerSteerTake=take;return true}
 }
 peerTurn(text:string,signal:AbortSignal){this.peers.push(text);return this.onPeer(text,signal)}
 restorePeerTurn(text:string,signal:AbortSignal){this.peers.push(text);return this.restore.answer(text,signal)}
 async stop(){this.stopped=true;this.turn.resolve()}
}

export type SiblingWorker={id:string;dispatchId:string;token:string;rt:SiblingRuntime}
export interface SiblingFixture{
 b:Broker
 owner:CoordinatorBinding
 runtimes:SiblingRuntime[]
 restore:{answer:SiblingRuntime['onPeer']}
 spawn(name:string,binding?:CoordinatorBinding,mode?:NormalizedPermissionMode):Promise<SiblingWorker>
 post(worker:SiblingWorker,path:string,body?:object,token?:string):Promise<Response>
 finish(worker:SiblingWorker,outcome?:'done'|'failed'):Promise<void>
 close():Promise<void>
}

export async function until(ready:()=>boolean){
 for(const deadline=Date.now()+1500;Date.now()<deadline;await Bun.sleep(2))if(ready())return
 throw new Error('Timed out waiting for sibling delivery')
}

export async function siblingFixture(idleRuntimeMs?:number):Promise<SiblingFixture>{
 const dataDir=mkdtempSync(join(tmpdir(),'orch-siblings-'))
 const runtimes:SiblingRuntime[]=[]
 const restore={answer:async(_text:string,_signal:AbortSignal)=>'Restored answer'}
 const b=new Broker({dataDir,idleRuntimeMs,settingsPath:join(dataDir,'settings.json'),runtimeFactory:(w,h,o)=>{
  const runtime=new SiblingRuntime(w,h,o,restore)
  runtimes.push(runtime)
  return runtime
 }})
 async function close(){
  try{await b.stop()}finally{rmSync(dataDir,{recursive:true,force:true})}
 }
 try{
  await b.start()
  const owner=b.attachCoordinator({pane:'main',windowKey:'window',connection:'owner',provider:'omp',sessionId:'main',cwd:dataDir})
  async function spawn(name:string,binding=owner,mode?:NormalizedPermissionMode):Promise<SiblingWorker>{
   const {worker_id:id,dispatch_id:dispatchId}=await b.delegate({name,task:`Review ${name}`,agent:'codex',cwd:dataDir,mode},binding)
   const rt=runtimes.find(r=>r.worker.id===id)!
   return {id,dispatchId,token:rt.token,rt}
  }
  function post(worker:SiblingWorker,path:string,body:object={},token=worker.token){
   return b.fetch(new Request(`${b.url}/api/worker/${path}`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},
    body:JSON.stringify({worker_id:worker.id,dispatch_id:worker.dispatchId,...body})}))
  }
  async function finish(worker:SiblingWorker,outcome:'done'|'failed'='done'){
   b.output(worker.id,worker.dispatchId,'message','Original output')
   const report={outcome,subject:'Complete',summary:'Original summary',report_path:'result.txt',files_modified:['source.ts']}
   const response=await post(worker,'report',{report})
   if(!response.ok||!(await response.json()).ok)throw new Error('Worker report rejected')
   worker.rt.turn.resolve()
   await until(()=>b.siblingAvailable(worker.id))
  }
  return {b,owner,spawn,post,finish,close,runtimes,restore}
 }catch(error){await close();throw error}
}
