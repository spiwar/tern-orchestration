import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {AcpWorkerRuntime} from '../src/acp-runtime'
import {Broker,type RuntimeLike} from '../src/broker'
import {Store} from '../src/db'

let broker:Broker|undefined,dir:string|undefined
afterEach(async()=>{
 try{await broker?.stop()}finally{
  delete process.env.TERN_ORCH_STEERING_BRIDGE
  if(dir)rmSync(dir,{recursive:true,force:true})
  broker=undefined;dir=undefined
 }
})

async function until(check:()=>boolean){
 const deadline=Date.now()+3000
 while(!check()){
  if(Date.now()>deadline)throw Error('Timed out waiting for mock ACP turn')
  await Bun.sleep(5)
 }
}

function saveSteeringBridge(value:string){
 writeFileSync(join(dir!,'kv.json'),JSON.stringify({preferences:{TERN_ORCH_STEERING_BRIDGE:value}}))
}

async function setup(agent='copilot'){
 dir=mkdtempSync(join(tmpdir(),'orch-boundary-'))
 const command=[process.execPath,join(import.meta.dir,'helpers','boundary-acp.ts')]
 const b=broker=new Broker({dataDir:dir,quietGraceMs:5,runtimeFactory:(w,h,o)=>new AcpWorkerRuntime(w,h,{...o,command})})
 await b.start()
 const owner=b.attachCoordinator({pane:'p',windowKey:'w',provider:'codex',sessionId:'main',connection:crypto.randomUUID()})
 const {worker_id:id,dispatch_id:first}=await b.delegate({task:'Initial',mode:'read-only',agent},owner)
 const rt=b.runtimes.get(id) as AcpWorkerRuntime
 await until(()=>rt.output==='Thinking')
 const request=(method:string,params={})=>rt.client!.request(method,params,{timeoutMs:2000})
 const log=():Promise<{prompts:string[];cancels:number;steers:number}>=>request('test/log')
 const tool=(toolCallId='build',title='Build')=>request('test/update',{sessionUpdate:'tool_call',toolCallId,title,status:'in_progress'})
 const end=(status='completed',toolCallId='build')=>request('test/update',{sessionUpdate:'tool_call_update',toolCallId,status})
 const steer=(task='Follow up')=>b.sendToWorker(id,task,'steer')
 const tray=()=>b.traySnapshot(owner.pane,owner.id)[0]
 const follow=async()=>{
  await until(()=>b.store.dispatchesFor(id).length===2&&rt.output==='Thinking')
  const result=await log()
  expect(result.prompts).toHaveLength(2)
  expect(b.store.activeDispatchFor(id)?.followUpOf).toBe(first)
  expect(b.store.queuedWorkerMessages(id)).toEqual([])
  expect(tray().pendingSteer).toBeUndefined()
  return result
 }
 const take=(message:string)=>b.fetch(new Request(b.url+'/api/workers/'+id+'/queue/'+message+'/take',{
  method:'POST',headers:{authorization:'Bearer '+b.token,'x-tern-pane':owner.pane,
   'x-tern-connection':owner.connection,'x-tern-generation':String(owner.generation)}
 }))
 return {b,id,first,rt,owner,tool,end,log,steer,tray,follow,take,finish:()=>request('test/finish')}
}

async function setupFake(runtime:RuntimeLike){
 dir=mkdtempSync(join(tmpdir(),'orch-boundary-'))
 const b=broker=new Broker({dataDir:dir,quietGraceMs:5,runtimeFactory:()=>runtime})
 await b.start()
 const owner=b.attachCoordinator({pane:'p',windowKey:'w',provider:'codex',sessionId:'main',connection:crypto.randomUUID()})
 const {worker_id:id,dispatch_id:first}=await b.delegate({task:'Initial',mode:'read-only',agent:'copilot'},owner)
 return {b,id,first,owner}
}

test.each(['completed','failed','cancelled'])('steers when a running ACP tool becomes %s',async status=>{
 const {b,id,first,rt,tool,end,log,steer,tray,follow}=await setup()
 await tool()
 expect(rt.activeTools()).toEqual([{id:'build',label:'Build'}])
 const receipt=await steer()
 expect(receipt).toMatchObject({worker_id:id,delivery:'waiting_for_tool',waiting_tool:'Build',queued_count:1,reused_session:true})
 expect(receipt).toMatchObject({message_id:b.store.queuedWorkerMessages(id)[0].id})
 const pending={state:'waiting_for_tool',tool:'Build'} as const
 expect(tray().pendingSteer).toEqual(pending)
 expect(b.workerView(id)?.worker.pendingSteer).toEqual(pending)
 expect((await log()).cancels).toBe(0)
 await end(status)
 const result=await follow()
 expect(result.cancels).toBe(1)
 expect(result.prompts[1]).toEndWith('Follow up')
 expect(b.store.dispatch(first)?.status).toBe('stopped')
 expect(rt.activeTools()).toEqual([])
})

test('streaming without tools interrupts immediately',async()=>{
 const {steer,follow}=await setup('devin')
 expect(await steer()).toMatchObject({delivery:'interrupted'})
 expect((await follow()).cancels).toBe(1)
})

test('natural prompt completion drains the queue without cancelling an unfinished tool',async()=>{
 const {b,first,tool,steer,finish,follow}=await setup()
 await tool()
 await steer()
 await finish()
 expect((await follow()).cancels).toBe(0)
 expect(b.store.dispatch(first)?.status).toBe('done')
})

test('stop discards deferred steering even if a late completion arrives',async()=>{
 const {b,id,rt,tool,steer,tray}=await setup()
 await tool()
 await steer()
 await b.stopWorker(id)
 await until(()=>!rt.executing)
 expect(tray().pendingSteer).toBeUndefined()
 expect(b.store.worker(id)?.status).toBe('stopped')
 expect(b.store.queuedWorkerMessages(id)).toEqual([])
 expect(b.store.dispatchesFor(id)).toHaveLength(1)
 expect(rt.activeTools()).toEqual([])
})

test('explicit interrupt delivers both messages without waiting for the tool',async()=>{
 const {b,id,tool,steer,follow}=await setup()
 await tool()
 await steer()
 expect(await b.sendToWorker(id,'Urgent','interrupt')).toMatchObject({delivery:'interrupted'})
 const result=await follow()
 expect(result.cancels).toBe(1)
 expect(result.prompts[1]).toEndWith('1. Follow up\n\n2. Urgent')
})

test('coalesced steers wait for every original tool and ignore later starts',async()=>{
 const {tool,end,log,steer,follow}=await setup()
 await tool()
 await tool('test','Test')
 await steer()
 await tool('later','Later')
 expect(await steer('Again')).toMatchObject({delivery:'waiting_for_tool',queued_count:2,waiting_tool:'Build'})
 await end()
 expect((await log()).cancels).toBe(0)
 await end('completed','test')
 const result=await follow()
 expect(result.cancels).toBe(1)
 expect(result.prompts[1]).toEndWith('1. Follow up\n\n2. Again')
})

test('taking the last queued message disarms the boundary',async()=>{
 const {b,id,first,tool,end,steer,take,tray,log}=await setup()
 await tool()
 await steer()
 await steer('Second')
 const [one,two]=b.store.queuedWorkerMessages(id)
 expect((await take(one.id)).ok).toBe(true)
 expect(tray().pendingSteer?.state).toBe('waiting_for_tool')
 expect((await take(two.id)).ok).toBe(true)
 expect(tray().pendingSteer).toBeUndefined()
 await end()
 expect((await log()).cancels).toBe(0)
 expect(b.store.activeDispatchFor(id)?.id).toBe(first)
})

test('native steering wins, then a declined steer falls back to the tool boundary',async()=>{
 const {rt,tool,end,steer,log,follow}=await setup('codex')
 await tool()
 expect(rt.supportsSteer).toBe(true)
 expect(await steer()).toMatchObject({delivery:'steered'})
 expect(await log()).toMatchObject({steers:1,cancels:0})
 expect(await steer('decline')).toMatchObject({delivery:'waiting_for_tool'})
 expect(await log()).toMatchObject({steers:2,cancels:0})
 await end()
 expect((await follow()).prompts[1]).toEndWith('decline')
})

test('image follow-ups bypass native text steering and keep the image on the next dispatch',async()=>{
 const {b,id,tool,log,end,follow}=await setup('codex')
 const image={id:'pixel',name:'pixel.png',width:1,height:1,mime:'image/png',
  data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='}
 await tool()
 expect(await b.sendToWorker(id,'Inspect','steer',undefined,[image])).toMatchObject({delivery:'waiting_for_tool'})
 expect(await log()).toMatchObject({steers:0,cancels:0})
 await end()
 expect((await follow()).cancels).toBe(1)
 expect(b.store.dispatchImages(b.store.activeDispatchFor(id)!.id)).toEqual([image])
})

test('shutdown disarms coalesced steers and preserves ordinary queued messages for recovery',async()=>{
 const {b,id,tool,steer}=await setup()
 await tool()
 await steer()
 await b.sendToWorker(id,'Durable')
 await steer('Another')
 await b.stop()
 const reader=new Store(join(b.opts.dataDir,'orch.sqlite'))
 try{
  expect(reader.queuedWorkerMessages(id).map(m=>m.task)).toEqual(['Durable'])
  expect(reader.dispatchesFor(id)).toHaveLength(1)
 }finally{reader.close()}
})

test('dismissal while a reported prompt unwinds disarms the pending steer',async()=>{
 const {b,id,first,rt,tool,steer,finish}=await setup()
 await tool()
 await steer()
 b.reportDone(id,first,{outcome:'done',subject:'Complete',summary:'Complete'})
 expect(b.dismissWorker(id)).toEqual({ok:true})
 expect(b.workerView(id)?.worker.pendingSteer).toBeUndefined()
 expect(b.store.queuedWorkerMessages(id)).toEqual([])
 await finish()
 await until(()=>!rt.executing)
 expect(b.store.dispatchesFor(id)).toHaveLength(1)
})

test('anonymous tools have independent boundaries and waiters can be aborted',async()=>{
 const {rt,tool,end,steer,log,follow}=await setup()
 await tool('','')
 await tool('','')
 const ids=rt.activeTools().map(t=>t.id)
 expect(new Set(ids).size).toBe(2)
 expect(await rt.waitForToolBoundary(['absent'])).toBe('settled')
 const controller=new AbortController()
 const waiting=rt.waitForToolBoundary(ids,controller.signal)
 controller.abort()
 expect(await waiting).toBe('aborted')
 await steer()
 await end('completed','')
 expect((await log()).cancels).toBe(0)
 await end('cancelled','')
 expect((await follow()).cancels).toBe(1)
})

test('saved steering bridge toggle is read at fallback during an active worker with concurrent tools',async()=>{
 const {tool,end,steer,tray,log,follow}=await setup()
 await tool()
 await tool('test','Test')
 saveSteeringBridge('0')
 expect(await steer('Queued')).toMatchObject({delivery:'queued',steer_fallback:true})
 expect(tray().pendingSteer).toBeUndefined()
 saveSteeringBridge('1')
 expect(await steer('Boundary')).toMatchObject({delivery:'waiting_for_tool',queued_count:2,waiting_tool:'Build'})
 expect(tray().pendingSteer).toEqual({state:'waiting_for_tool',tool:'Build'})
 await end()
 expect((await log()).cancels).toBe(0)
 await end('completed','test')
 const result=await follow()
 expect(result.cancels).toBe(1)
 expect(result.prompts[1]).toEndWith('1. Queued\n\n2. Boundary')
})

test('bridge toggle decides between immediate interrupt and queue when no tools are active',async()=>{
 const {steer,log,follow}=await setup()
 saveSteeringBridge('0')
 expect(await steer('Queued')).toMatchObject({delivery:'queued',steer_fallback:true})
 expect((await log()).cancels).toBe(0)
 saveSteeringBridge('1')
 expect(await steer('Now')).toMatchObject({delivery:'interrupted'})
 const result=await follow()
 expect(result.cancels).toBe(1)
 expect(result.prompts[1]).toEndWith('1. Queued\n\n2. Now')
})

test('environment steering bridge disable overrides the saved enable',async()=>{
 const {tool,end,steer,follow}=await setup()
 await tool()
 saveSteeringBridge('1')
 process.env.TERN_ORCH_STEERING_BRIDGE='0'
 try{
  expect(await steer()).toMatchObject({delivery:'queued',steer_fallback:true})
 }finally{delete process.env.TERN_ORCH_STEERING_BRIDGE}
 expect(await steer('Again')).toMatchObject({delivery:'waiting_for_tool',queued_count:2})
 await end()
 expect((await follow()).prompts[1]).toEndWith('1. Follow up\n\n2. Again')
})

test('environment steering bridge enable overrides the saved disable',async()=>{
 const {tool,end,steer,follow}=await setup()
 await tool()
 saveSteeringBridge('0')
 process.env.TERN_ORCH_STEERING_BRIDGE='1'
 try{
  expect(await steer()).toMatchObject({delivery:'waiting_for_tool'})
 }finally{delete process.env.TERN_ORCH_STEERING_BRIDGE}
 await end()
 await follow()
})

test('native steering is tried first even when the steering bridge is off',async()=>{
 const {rt,tool,steer,log}=await setup('codex')
 await tool()
 process.env.TERN_ORCH_STEERING_BRIDGE='0'
 try{
  expect(rt.supportsSteer).toBe(true)
  expect(await steer()).toMatchObject({delivery:'steered'})
  expect(await log()).toMatchObject({steers:1,cancels:0})
  expect(await steer('decline')).toMatchObject({delivery:'queued',steer_fallback:true})
  expect(await log()).toMatchObject({steers:2,cancels:0})
 }finally{delete process.env.TERN_ORCH_STEERING_BRIDGE}
})

test('invalid follow-up modes are rejected for a single worker',async()=>{
 const {b,id,owner}=await setup()
 await expect(b.sendToWorker(id,'Nope','steer_after_tool' as any)).rejects.toThrow('invalid follow-up mode')
 await expect(b.sendToWorker(id,'Nope','bogus' as any)).rejects.toThrow('invalid follow-up mode')
 const response=await b.fetch(new Request(b.url+'/api/workers/'+id+'/followup',{
  method:'POST',headers:{authorization:'Bearer '+b.token,'x-tern-pane':owner.pane,
   'x-tern-connection':owner.connection,'x-tern-generation':String(owner.generation),'content-type':'application/json'},
  body:JSON.stringify({task:'Nope',mode:'steer_after_tool'})}))
 expect(response.status).toBe(400)
 expect(await response.json()).toEqual({error:'invalid follow-up mode'})
})

test('taking a steered message disarms the boundary even when other messages stay queued',async()=>{
 const {b,id,first,tool,end,steer,take,tray,log,finish}=await setup()
 await tool()
 await steer()
 await b.sendToWorker(id,'Durable')
 const [steered]=b.store.queuedWorkerMessages(id)
 expect((await take(steered.id)).ok).toBe(true)
 expect(tray().pendingSteer).toBeUndefined()
 expect(b.store.queuedWorkerMessages(id).map(m=>m.task)).toEqual(['Durable'])
 await end()
 expect((await log()).cancels).toBe(0)
 expect(b.store.activeDispatchFor(id)?.id).toBe(first)
 await finish()
 await until(()=>b.store.dispatchesFor(id).length===2)
 expect((await log()).cancels).toBe(0)
 expect(b.store.dispatchesFor(id)[1].task).toBe('Durable')
})

test('a pending question queues the steer instead of interrupting a tool-free turn',async()=>{
 const {b,id,first,steer,tray,log}=await setup()
 b.store.question({workerId:id,dispatchId:first,question:'Continue?'})
 expect(await steer()).toMatchObject({delivery:'queued',queued_count:1,steer_fallback:true})
 expect(tray().pendingSteer).toBeUndefined()
 expect((await log()).cancels).toBe(0)
 expect(b.store.dispatch(first)?.status).toBe('running')
 expect(b.store.hasPendingQuestion(id)).toBe(true)
})

test('a pending question queues the steer instead of arming a tool boundary',async()=>{
 const {b,id,first,tool,end,steer,tray,log}=await setup()
 await tool()
 b.store.question({workerId:id,dispatchId:first,question:'Continue?'})
 expect(await steer()).toMatchObject({delivery:'queued',queued_count:1,steer_fallback:true})
 expect(tray().pendingSteer).toBeUndefined()
 await end()
 expect((await log()).cancels).toBe(0)
 expect(b.store.dispatch(first)?.status).toBe('running')
 expect(b.store.hasPendingQuestion(id)).toBe(true)
})

test('a question raised while waiting for the tool boundary disarms the steer without cancelling',async()=>{
 const {b,id,first,tool,end,steer,tray,log}=await setup()
 await tool()
 await steer()
 expect(tray().pendingSteer).toEqual({state:'waiting_for_tool',tool:'Build'})
 b.store.question({workerId:id,dispatchId:first,question:'Continue?'})
 await end()
 await until(()=>tray().pendingSteer===undefined)
 expect((await log()).cancels).toBe(0)
 expect(b.store.dispatch(first)?.status).toBe('running')
 expect(b.store.hasPendingQuestion(id)).toBe(true)
 expect(b.store.queuedWorkerMessages(id).map(m=>m.task)).toEqual(['Follow up'])
})

test('a runtime that cannot report active tools queues the steer without cancelling',async()=>{
 let started=false,release:(()=>void)|undefined,cancels=0
 const runtime:RuntimeLike={
  promptEnded:false,
  async start(){started=true;await new Promise<void>(resolve=>{release=resolve})},
  async stop(){release?.()},
  async cancel(){cancels++},
  waitForToolBoundary:async()=>'settled',
 }
 const {b,id,first}=await setupFake(runtime)
 await until(()=>started)
 const receipt=await b.sendToWorker(id,'Follow up','steer')
 expect(receipt).toMatchObject({delivery:'queued',queued_count:1,steer_fallback:true})
 expect(cancels).toBe(0)
 expect(b.store.dispatch(first)?.status).toBe('running')
 expect(b.store.queuedWorkerMessages(id).map(m=>m.task)).toEqual(['Follow up'])
})

test('a runtime that cannot cancel queues the steer even when no tools are active',async()=>{
 let started=false,release:(()=>void)|undefined
 const runtime:RuntimeLike={
  promptEnded:false,
  activeTools:()=>[],
  async start(){started=true;await new Promise<void>(resolve=>{release=resolve})},
  async stop(){release?.()},
 }
 const {b,id,first}=await setupFake(runtime)
 await until(()=>started)
 const receipt=await b.sendToWorker(id,'Follow up','steer')
 expect(receipt).toMatchObject({delivery:'queued',queued_count:1,steer_fallback:true})
 expect(b.store.dispatch(first)?.status).toBe('running')
 expect(b.store.worker(id)?.status).toBe('running')
 expect(b.store.queuedWorkerMessages(id).map(m=>m.task)).toEqual(['Follow up'])
})

test('a steer on an unwound turn queues with steer fallback',async()=>{
 let started=false
 const runtime:RuntimeLike={async start(){started=true},async stop(){}}
 const {b,id,first}=await setupFake(runtime)
 await until(()=>started)
 await Bun.sleep(20)
 const receipt=await b.sendToWorker(id,'Follow up','steer')
 expect(receipt).toMatchObject({delivery:'queued',queued_count:1,steer_fallback:true})
 expect(b.store.dispatch(first)?.status).toBe('running')
 expect(b.store.queuedWorkerMessages(id).map(m=>m.task)).toEqual(['Follow up'])
})
