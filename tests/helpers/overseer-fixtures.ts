import {afterEach} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker,type RuntimeLike} from '../../src/broker'
import type {OverseerAcpSession} from '../../src/overseer-acp'
import {OverseerStore} from '../../src/overseer-store'
import type {Config} from '../../src/overseer-types'
import type {CoordinatorBinding} from '../../src/types'

class ManualRuntime implements RuntimeLike{
 async start(){}
 async stop(){}
 async cancel(){}
}

export function tick(){
 const {promise,resolve}=Promise.withResolvers<void>()
 setImmediate(resolve)
 return promise
}
export async function until<T>(read:()=>T|undefined,timeout=4000){
 const deadline=Date.now()+timeout
 while(Date.now()<deadline){
  const value=read()
  if(value!==undefined)return value
  await tick()
 }
 throw new Error('Timed out waiting for overseer state')
}

export function attach(broker:Broker,pane='pane',windowKey='win',sessionId='sess',cwd?:string){
 return broker.attachCoordinator({pane,windowKey,connection:crypto.randomUUID(),provider:'codex',sessionId,cwd})
}
export const localConfig=(over:Partial<Config>={}):Config=>({scope:'session',mode:'observe',cadence:'manual',backend:'local',model:'rules',...over})
export const acpConfig=(over:Partial<Config>={}):Config=>({scope:'session',mode:'advise',cadence:'manual',backend:'acp',agent:'omp',model:'overseer-model',...over})
export async function spawnWorker(broker:Broker,binding:CoordinatorBinding,dir:string,task='work'){
 const worker=broker.store.createWorker({task:'seed',coordinatorId:binding.id,pane:binding.pane,cwd:dir,status:'done'})
 const receipt=await broker.sendToWorker(worker.id,task,'queue',binding)
 if(!('dispatch_id' in receipt)||typeof receipt.dispatch_id!=='string')throw new Error('worker did not start')
 return {workerId:worker.id,dispatchId:receipt.dispatch_id}
}
export function configure(broker:Broker,binding:CoordinatorBinding,config:Config){
 return broker.overseer.action({action:'configure',coordinatorId:binding.id,generation:binding.generation,config})
}
export function history(broker:Broker,id:string){return new OverseerStore(broker.store.db).history(id,0)}

type ReviewFinding={rule:string;message:string;evidence:string}

export function reviewer(broker:Broker){
 const prompts:string[]=[]
 const gates=new Set<()=>void>()
 let findings:ReviewFinding[]=[]
 let hold=false,preflight=false
 let failure:string|undefined
 const overseer=broker.overseer
 const sessionFor=overseer['reviewSession'].bind(overseer)
 const warmSessions=new WeakSet<OverseerAcpSession>()
 overseer['reviewSession']=id=>{
  const session=sessionFor(id)
  session.prompt=async(_config,prompt,signal,opts)=>{
   signal.throwIfAborted()
   const warm=warmSessions.delete(session)
   if(preflight)throw new Error('reviewer unavailable')
   const text=typeof prompt==='function'?prompt(warm):prompt
   opts?.onDispatch?.()
   prompts.push(text)
   if(hold){
    const {promise,resolve}=Promise.withResolvers<void>()
    const release=()=>resolve()
    gates.add(release)
    signal.addEventListener('abort',release,{once:true})
    await promise
    signal.removeEventListener('abort',release)
    gates.delete(release)
    signal.throwIfAborted()
   }
   if(failure)throw new Error(failure)
   warmSessions.add(session)
   return {text:JSON.stringify({findings}),tokens:120,cost:0.25}
  }
  return session
 }
 return {
  prompts,
  calls:()=>prompts.length,
  hold(value:boolean){hold=value},
  findings(next:ReviewFinding[]){findings=next},
  fail(value:boolean,message='review failed'){failure=value?message:undefined},
  preflightFailure(value:boolean){preflight=value},
  release(){for(const gate of gates)gate()},
 }
}

export function overseerFixtures(){
 const dirs:string[]=[]
 const brokers:Broker[]=[]
 afterEach(async()=>{
  for(const broker of brokers.splice(0).reverse())await broker.stop()
  for(const dir of dirs.splice(0).reverse())rmSync(dir,{recursive:true,force:true})
 })

 async function setup(existing?:string){
  const dir=existing??mkdtempSync(join(tmpdir(),'orch-overseer-'))
  if(existing===undefined)dirs.push(dir)
  const broker=new Broker({dataDir:dir,quietGraceMs:5,runtimeFactory:()=>new ManualRuntime()})
  brokers.push(broker)
  await broker.start()
  return {broker,dir}
 }
 async function stop(broker:Broker){
  await broker.stop()
  brokers.splice(brokers.indexOf(broker),1)
 }
 return {setup,stop,reviewer}
}
