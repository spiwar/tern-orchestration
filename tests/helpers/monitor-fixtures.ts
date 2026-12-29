import {afterEach} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker,type RuntimeLike} from '../../src/broker'
import {MonitorStore} from '../../src/monitor-store'
import type {Config} from '../../src/monitor-types'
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
 throw new Error('Timed out waiting for monitor state')
}

export function attach(broker:Broker,pane='pane',windowKey='win',sessionId='sess',cwd?:string){
 return broker.attachCoordinator({pane,windowKey,connection:crypto.randomUUID(),provider:'codex',sessionId,cwd})
}
export const localConfig=(over:Partial<Config>={}):Config=>({scope:'session',mode:'observe',cadence:'manual',backend:'local',model:'rules',...over})
export const httpConfig=(url:string,over:Partial<Config>={}):Config=>({scope:'session',mode:'advise',cadence:'manual',backend:'http',model:'monitor-model',endpoint:url,inputRate:1,outputRate:2,...over})
export async function spawnWorker(broker:Broker,binding:CoordinatorBinding,dir:string,task='work'){
 const worker=broker.store.createWorker({task:'seed',coordinatorId:binding.id,pane:binding.pane,cwd:dir,status:'done'})
 const receipt=await broker.sendToWorker(worker.id,task,'queue',binding)
 if(!('dispatch_id' in receipt)||typeof receipt.dispatch_id!=='string')throw new Error('worker did not start')
 return {workerId:worker.id,dispatchId:receipt.dispatch_id}
}
export function configure(broker:Broker,binding:CoordinatorBinding,config:Config){
 return broker.monitor.action({action:'configure',coordinatorId:binding.id,generation:binding.generation,config})
}
export function history(broker:Broker,id:string){return new MonitorStore(broker.store.db).history(id,0)}

type ReviewFinding={rule:string;message:string;evidence:string}
type ReviewUsage={prompt_tokens:number;completion_tokens:number;total_tokens:number}

export function monitorFixtures(){
 const dirs:string[]=[]
 const brokers:Broker[]=[]
 const servers:Array<{stop:(force?:boolean)=>void}>=[]
 afterEach(async()=>{
  for(const server of servers.splice(0).reverse())server.stop(true)
  for(const broker of brokers.splice(0).reverse())await broker.stop()
  for(const dir of dirs.splice(0).reverse())rmSync(dir,{recursive:true,force:true})
 })

 async function setup(existing?:string){
  const dir=existing??mkdtempSync(join(tmpdir(),'orch-mon-'))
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
 function reviewer(usage?:ReviewUsage){
  let calls=0,hold=false
  const gates:Array<()=>void>=[]
  let findings:ReviewFinding[]=[]
  let failure:number|undefined
  const server=Bun.serve({
   hostname:'127.0.0.1',port:0,
   async fetch(){
    calls++
    if(hold){
     const {promise,resolve}=Promise.withResolvers<void>()
     gates.push(resolve)
     await promise
    }
    if(failure!==undefined)return Response.json({error:'failed'},{status:failure})
    return Response.json({
     model:'monitor-model',
     choices:[{message:{content:JSON.stringify({findings})}}],
     ...(usage?{usage}:{}),
    })
   },
  })
  servers.push(server)
  return {
   url:`http://127.0.0.1:${server.port}/v1/chat/completions`,
   calls:()=>calls,
   hold(value:boolean){hold=value},
   findings(next:ReviewFinding[]){findings=next},
   usage(next:ReviewUsage){usage=next},
   fail(status:number|undefined){failure=status},
   release(){for(const gate of gates.splice(0))gate()},
  }
 }
 return {setup,stop,reviewer}
}
