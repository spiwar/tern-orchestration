import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {RuntimeHooks} from '../src/acp-runtime'
import {Broker} from '../src/broker'
import {callTool} from '../src/mcp-server'
import type {CoordinatorBinding,DispatchRecord,WakeRecord,WorkerRecord} from '../src/types'

type Launch=Pick<CoordinatorBinding,'pane'|'windowKey'|'connection'>
type ScopedWake=WakeRecord&{generation:number}
type Receipt={worker_id:string;dispatch_id:string}
type Turn={worker:WorkerRecord;hooks:RuntimeHooks;dispatch:DispatchRecord;prompt:string;release:()=>void}
let dir:string|undefined,broker:Broker|undefined
const readers=new Set<ReadableStreamDefaultReader<string>>()

afterEach(async()=>{
 try{
  await Promise.allSettled([...readers].map(reader=>reader.cancel()))
  readers.clear()
 }finally{
  try{await broker?.stop()}finally{
   if(dir)rmSync(dir,{recursive:true,force:true})
   dir=undefined
   broker=undefined
  }
 }
})

async function start(retention?:'warm'|'evicted'){
 dir??=mkdtempSync(join(tmpdir(),'orch-continuity-'))
 const settingsPath=join(dir,'settings.json'),turns=new Map<string,Turn[]>()
 writeFileSync(settingsPath,'{}')
 broker=new Broker({dataDir:dir,settingsPath,idleRuntimeMs:retention?0:undefined,runtimeFactory:(worker,hooks)=>{
  const history:Turn[]=turns.get(worker.id)??[],releases:(()=>void)[]=[]
  turns.set(worker.id,history)
  return{
   hasBackgroundWork:retention==='warm',
   start(dispatch,prompt){
    const {promise,resolve}=Promise.withResolvers<void>()
    releases.push(resolve)
    history.push({worker,hooks,dispatch,prompt,release:resolve})
    return promise
   },
   async stop(){for(const release of releases)release()},
  }
 }})
 await broker.start()
 return turns
}

const launch=(pane:string,windowKey:string):Launch=>({pane,windowKey,connection:crypto.randomUUID()})
const env=({pane,windowKey,connection}:Launch)=>({TERN_ORCH_BROKER:join(dir!,'broker.json'),TERN_PANE:pane,TERN_WINDOW_KEY:windowKey,TERN_ORCH_CONNECTION:connection})
const tool=(binding:Launch,name:string,args:object={})=>callTool(name,args,env(binding))
const delegate=(binding:Launch,task:string):Promise<Receipt>=>tool(binding,'delegate_task',{task,agent:'agy',cwd:dir})
const ids=(rows:{id:string}[])=>rows.map(row=>row.id).sort()
const list=async(binding:Launch)=>ids((await tool(binding,'list_agents',{agent:'agy'})).workers)

function request(path:string,payload?:object,binding?:CoordinatorBinding,signal?:AbortSignal){
 const headers:Record<string,string>={authorization:`Bearer ${broker!.token}`,'content-type':'application/json'}
 if(binding)Object.assign(headers,{'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation)})
 return fetch(broker!.url+path,{method:payload===undefined?'GET':'POST',headers,body:payload===undefined?undefined:JSON.stringify(payload),signal})
}
async function json(path:string,payload?:object,binding?:CoordinatorBinding){
 const response=await request(path,payload,binding),result=await response.json()
 expect(response.ok).toBe(true)
 return result
}
const attach=(where:Launch,sessionId?:string):Promise<CoordinatorBinding>=>json('/api/coordinators/attach',{...where,provider:'agy',sessionId,cwd:dir})
const windowPath=(windowKey:string)=>`/window/stream?${new URLSearchParams({windowKey})}`
const trayPath=({pane,windowKey,connection,generation}:CoordinatorBinding)=>`/tray/stream?${new URLSearchParams({pane,windowKey,connection,generation:String(generation)})}`
const validate=({pane,coordinatorId,generation}:ScopedWake)=>json('/api/coordinators/validate',{pane,coordinatorId,generation})
const ack=({id,pane,windowKey,coordinatorId,generation}:ScopedWake)=>json('/window/event',{kind:'wake_delivered',windowKey,ev:{wake_ids:[id],pane,coordinatorId,generation}})

async function subscribe(path:string){
 const response=await request(path,undefined,undefined,AbortSignal.timeout(6000))
 expect(response.ok).toBe(true)
 const reader=response.body!.pipeThrough(new TextDecoderStream()).getReader()
 readers.add(reader)
 let buffer=''
 return{
  async next(type:string){
   while(true){
    const end=buffer.indexOf('\n')
    if(end>=0){
     const event=JSON.parse(buffer.slice(0,end))
     buffer=buffer.slice(end+1)
     if(event.type===type)return event
     continue
    }
    const {value,done}=await reader.read()
    if(done)throw new Error(`Stream ended before ${type}`)
    buffer+=value
   }
  },
  async close(){
   readers.delete(reader)
   await reader.cancel()
  },
 }
}
async function snapshot(path:string){
 const stream=await subscribe(path)
 try{return await stream.next('snapshot')}finally{await stream.close()}
}
async function finish(turn:Turn,summary:string){
 const result=await callTool('report_done',{dispatch_id:turn.dispatch.id,outcome:'done',subject:'Complete',summary},
  {TERN_ORCH_BROKER:join(dir!,'broker.json'),TERN_ORCH_WORKER_ID:turn.worker.id})
 expect(result).toMatchObject({ok:true,dispatch_id:turn.dispatch.id})
 turn.release()
}

test('four Antigravity workers follow the conversation from A to B, not a fork or a cleared session',async()=>{
 const turns=await start(),a=await attach(launch('agy-A','window-A'),'conversation'),other=await attach(launch('other','window-A'),'unrelated')
 const source=await subscribe(windowPath(a.windowKey))
 await source.next('snapshot')
 expect(await json(`/api/panes/${a.pane}/mode`,{mode:'ask'},a)).toEqual({ok:true})
 const first=(await delegate(a,'Review parser')).worker_id,second=(await delegate(a,'Review renderer')).worker_id
 const waiting=(await delegate(a,'Apply reviewed change')).worker_id,running=(await delegate(a,'Review documentation')).worker_id
 const unrelated=(await delegate(other,'Other conversation work')).worker_id
 const owned=[first,second,waiting,running].sort()
 expect(await list(a)).toEqual(owned)
 expect(await list(other)).toEqual([unrelated])

 const {worker,hooks,dispatch}=turns.get(waiting)![0]
 const permission=hooks.permission(worker,dispatch,{params:{toolCall:{title:'Apply reviewed change'},options:[{optionId:'allow',name:'Allow',kind:'allow_once'}]}})
 const oldWake:ScopedWake=(await source.next('wake_coordinator')).wake
 expect(oldWake).toMatchObject({workerId:waiting,pane:a.pane,coordinatorId:a.id,generation:a.generation})
 expect(await validate(oldWake)).toEqual({ok:true})
 expect(await json('/api/coordinators/detach',{pane:a.pane,connection:a.connection,generation:a.generation})).toEqual({ok:true})
 expect((await source.next('cancel_wake')).wake).toMatchObject({id:oldWake.id,pane:a.pane})

 await finish(turns.get(first)![0],'Parser review completed while detached')
 await finish(turns.get(second)![0],'Renderer review completed while detached')
 await finish(turns.get(unrelated)![0],'Other conversation completed independently')
 expect((await source.next('wake_coordinator')).wake).toMatchObject({workerId:unrelated,coordinatorId:other.id})
 const detached=await snapshot(windowPath(a.windowKey))
 expect(detached.wakes.map((wake:ScopedWake)=>wake.workerId)).toEqual([unrelated])
 expect(detached.coordinators).toContainEqual(expect.objectContaining({id:a.id,state:'detached',activeCount:2,waitingCount:1,unreadCount:3}))

 const inB=launch('agy-B','window-B'),destination=await subscribe(windowPath(inB.windowKey))
 expect((await destination.next('snapshot')).wakes).toEqual([])
 const b=await attach(inB,'conversation')
 expect(b).toMatchObject({id:a.id,sessionId:'conversation',readOnly:false})
 expect(b.generation).toBeGreaterThan(a.generation)
 const replayed:ScopedWake[]=[]
 for(let i=0;i<3;i++)replayed.push((await destination.next('wake_coordinator')).wake)
 expect(replayed.map(wake=>wake.workerId).sort()).toEqual([waiting,first,second].sort())
 for(const wake of replayed)expect(wake).toMatchObject({pane:b.pane,windowKey:b.windowKey,coordinatorId:b.id,generation:b.generation})
 expect(replayed.find(wake=>wake.workerId===waiting)?.id).toBe(oldWake.id)
 expect(await attach(inB,'conversation')).toEqual(b)

 const liveTray=await subscribe(trayPath(b)),tray=await liveTray.next('snapshot')
 expect(tray.binding).toMatchObject({id:b.id,generation:b.generation})
 expect(ids(tray.workers)).toEqual(owned)
 expect(tray.workers).toEqual(expect.arrayContaining([
  expect.objectContaining({id:first,status:'done',summary:'Parser review completed while detached'}),
  expect.objectContaining({id:second,status:'done',summary:'Renderer review completed while detached'}),
  expect.objectContaining({id:waiting,status:'running'}),
 ]))
 expect(await list(b)).toEqual(owned)
 await expect(tool(other,'read_worker',{worker_id:first})).rejects.toThrow()
 const legacy={...env(b),TERN_ORCH_CONNECTION:undefined}
 expect((await callTool('list_agents',{agent:'agy'},legacy)).workers).toEqual([])
 await expect(callTool('read_worker',{worker_id:first},legacy)).rejects.toThrow()

 expect(await validate(oldWake)).toEqual({ok:false})
 await ack(oldWake)
 await ack({...replayed[0],generation:a.generation})
 expect(ids((await snapshot(windowPath(b.windowKey))).wakes)).toEqual(ids(replayed))
 for(const wake of replayed)await ack(wake)
 await ack(replayed[0])
 expect((await snapshot(windowPath(b.windowKey))).wakes).toEqual([])

 const review=await json('/api/widget/action',{action:'review',workerId:waiting,coordinatorId:b.id,generation:b.generation,pane:b.pane,windowKey:b.windowKey})
 expect(review).toMatchObject({question:expect.stringContaining('Apply reviewed change'),options:expect.arrayContaining(['Allow [allow]'])})
 expect(await tool(b,'reply_to_worker',{worker_id:waiting,question_id:review.questionId,answer:'Allow [allow]'})).toEqual({ok:true})
 expect(await permission).toEqual({outcome:{outcome:'selected',optionId:'allow'}})
 await finish(turns.get(running)![0],'Documentation review completed in B')
 const newWake:ScopedWake=(await destination.next('wake_coordinator')).wake
 expect(newWake).toMatchObject({workerId:running,coordinatorId:b.id,generation:b.generation})
 await ack(replayed[0])
 expect(ids((await snapshot(windowPath(b.windowKey))).wakes)).toEqual([newWake.id])

 const fork=await attach(inB,'conversation-fork')
 expect(fork.id).not.toBe(b.id)
 expect(await json('/api/coordinators/detach',{pane:b.pane,connection:b.connection,generation:b.generation})).toEqual({ok:false})
 expect(await list(b)).toEqual([])
 expect((await snapshot(trayPath(fork))).workers).toEqual([])
 const stale=await request(`/api/workers/${waiting}/stop`,{close:true},b)
 expect([403,409]).toContain(stale.status)
 await stale.text()
 const forkWorker=(await delegate(fork,'Work only on the fork')).worker_id
 expect(await list(fork)).toEqual([forkWorker])
 const cleared=await attach(inB)
 expect(cleared.id).not.toBe(fork.id)
 expect(cleared.id).not.toBe(b.id)
 expect(await list(cleared)).toEqual([])
 expect((await snapshot(trayPath(cleared))).workers).toEqual([])
 const clearedWorker=(await delegate(cleared,'Work only in the cleared chat')).worker_id
 expect(await list(cleared)).toEqual([clearedWorker])
 const resumed=await attach(inB,'conversation')
 expect(resumed.id).toBe(b.id)
 expect(await list(resumed)).toEqual(owned)
 expect(ids((await snapshot(trayPath(resumed))).workers)).toEqual(owned)
 expect(ids((await snapshot(windowPath(b.windowKey))).wakes)).toEqual([newWake.id])
},8000)

test.each(['warm','evicted'] as const)('a duplicate sees results without consuming wakes or controlling work until explicit takeover (%s runtime)',async retention=>{
 const turns=await start(retention),owner=await attach(launch('owner','origin'),'shared')
 const {worker_id}=await delegate(owner,'Prepare result')
 const original=broker!.runtimes.get(worker_id)!
 await finish(turns.get(worker_id)![0],'Ready for the original controller')
 const [wake]:ScopedWake[]=(await snapshot(windowPath(owner.windowKey))).wakes
 const view=await attach(launch('viewer','destination'),'shared')
 expect(view).toMatchObject({id:owner.id,readOnly:true})
 const viewerTray=await subscribe(trayPath(view))
 const viewerSnapshot=await viewerTray.next('snapshot')
 expect(viewerSnapshot.binding).toMatchObject({id:owner.id,readOnly:true})
 expect(ids(viewerSnapshot.workers)).toEqual([worker_id])
 expect(await list(view)).toEqual([worker_id])
 expect(await tool(view,'read_worker',{worker_id})).toMatchObject({summary:'Ready for the original controller'})
 await expect(tool(view,'send_to_worker',{worker_id,task:'Unauthorized follow-up'})).rejects.toThrow()
 expect((await snapshot(windowPath(view.windowKey))).wakes).toEqual([])
 await ack({...wake,pane:view.pane,windowKey:view.windowKey,generation:view.generation})
 expect(ids((await snapshot(windowPath(owner.windowKey))).wakes)).toEqual([wake.id])

 expect(await json('/api/widget/action',{action:'takeover',coordinatorId:owner.id,generation:owner.generation,pane:view.pane,windowKey:view.windowKey})).toMatchObject({ok:true})
 const current:CoordinatorBinding=await json(`/api/coordinators/current?${new URLSearchParams({pane:view.pane,connection:view.connection})}`)
 expect(current).toMatchObject({id:owner.id,readOnly:false})
 expect(current.generation).toBeGreaterThan(view.generation)
 await expect(tool(owner,'stop_worker',{worker_id,close:true})).rejects.toThrow()
 const stale=await request(`/api/workers/${worker_id}/followup`,{task:'Stale viewer request'},view)
 expect([403,409]).toContain(stale.status)
 await stale.text()
 await ack(wake)
 const [moved]:ScopedWake[]=(await snapshot(windowPath(view.windowKey))).wakes
 expect(moved).toMatchObject({id:wake.id,pane:view.pane,coordinatorId:owner.id,generation:current.generation})
 expect((await snapshot(windowPath(owner.windowKey))).wakes).toEqual([])
 await ack(moved)
 expect((await snapshot(windowPath(view.windowKey))).wakes).toEqual([])
 expect(broker!.runtimes.get(worker_id)===original).toBe(retention==='warm')
 expect(await tool(current,'send_to_worker',{worker_id,task:'Authorized follow-up'})).toMatchObject({delivery:'started'})
 expect(turns.get(worker_id)?.map(turn=>turn.dispatch.task)).toEqual(['Prepare result','Authorized follow-up'])
})

test('broker restart restores pending wakes and sends the unsent follow-up without replaying the abandoned prompt',async()=>{
 const before=await start(),pane=launch('agy','window'),a=await attach(pane,'persistent')
 const settled=await delegate(a,'Completed before restart')
 const queued=await delegate(a,'Original in-flight prompt')
 const interrupted=await delegate(a,'Interrupted without a follow-up')
 await finish(before.get(settled.worker_id)![0],'Saved result before restart')
 const [wake]:ScopedWake[]=(await snapshot(windowPath(a.windowKey))).wakes
 expect(await tool(a,'send_to_worker',{worker_id:queued.worker_id,task:'Unsent follow-up'})).toMatchObject({delivery:'queued',queued_count:1})
 expect(before.get(queued.worker_id)?.map(turn=>turn.dispatch.task)).toEqual(['Original in-flight prompt'])
 await broker!.stop()
 broker=undefined

 const after=await start(),b=await attach(pane,'persistent')
 expect(b).toMatchObject({id:a.id,readOnly:false})
 expect(b.generation).toBeGreaterThan(a.generation)
 expect(await validate(wake)).toEqual({ok:false})
 await ack(wake)
 const state=await snapshot(windowPath(b.windowKey))
 expect(state.wakes).toMatchObject([{id:wake.id,workerId:settled.worker_id,coordinatorId:b.id,generation:b.generation}])
 expect(ids(state.workers)).toEqual([queued.worker_id])
 expect(state.recoverable).toMatchObject([{id:interrupted.worker_id,coordinatorId:b.id}])
 expect(await list(b)).toEqual([settled.worker_id,queued.worker_id,interrupted.worker_id].sort())
 expect(after.get(interrupted.worker_id)).toBeUndefined()
 const sent=after.get(queued.worker_id)!
 expect(sent.map(turn=>turn.dispatch)).toMatchObject([{task:'Unsent follow-up',followUpOf:queued.dispatch_id}])
 expect(sent[0].prompt).toContain('Unsent follow-up')
 const restored=await subscribe(windowPath(b.windowKey))
 await restored.next('snapshot')
 await finish(sent[0],'Follow-up completed after restart')
 expect((await restored.next('wake_coordinator')).wake).toMatchObject({workerId:queued.worker_id,pane:b.pane,coordinatorId:b.id,generation:b.generation})
 expect(await tool(b,'read_worker',{worker_id:settled.worker_id})).toMatchObject({summary:'Saved result before restart'})
})
