import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {AcpWorkerRuntime} from '../src/acp-runtime'
import {Broker} from '../src/broker'
import {Store} from '../src/db'

let broker:Broker|undefined,dir:string|undefined
afterEach(async()=>{
 try{await broker?.stop()}finally{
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
 const steer=(task='Follow up')=>b.sendToWorker(id,task,'steer_after_tool')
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
 return {b,id,first,rt,tool,end,log,steer,tray,follow,take,finish:()=>request('test/finish')}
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
 expect(await b.sendToWorker(id,'Inspect','steer_after_tool',undefined,[image])).toMatchObject({delivery:'waiting_for_tool'})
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
