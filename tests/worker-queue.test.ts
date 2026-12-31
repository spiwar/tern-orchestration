import {afterEach,beforeEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {AcpClient} from '../src/acp-client'
import {Broker} from '../src/broker'
import {AcpWorkerRuntime,type RuntimeHooks,type RuntimeStartOptions} from '../src/acp-runtime'
import {Store} from '../src/db'
import {callTool,schemas} from '../src/mcp-server'
import {apc,inlineAgentNode,TspProxy,workerChatBlocks} from '../src/tsp-proxy'
import type {QueuedWorkerMessage,WorkerRecord} from '../src/types'

class ControlledRuntime extends AcpWorkerRuntime{
 prompts:{text:string;sessionId:string;resolve:()=>void;reject:()=>void}[]=[]
 promptDispatch?:string
 activePrompts=0
 maxActivePrompts=0
 cancels:{method:string;params:{sessionId:string}}[]=[]
 onCancel?:()=>void

 constructor(worker:WorkerRecord,hooks:RuntimeHooks,opts:RuntimeStartOptions){
  super(worker,hooks,opts)
  this.sessionId='controlled-session'
  this.client={
   request:(method:string,params:{sessionId:string;prompt:{text:string}[]})=>{
    expect(method).toBe('session/prompt')
    const {sessionId}=params,text=params.prompt[0].text
    const result=Promise.withResolvers<{stopReason:string}>()
    this.prompts.push({text,sessionId,resolve:()=>result.resolve({stopReason:'end_turn'}),reject:()=>result.reject(new Error('-32600 Turn ended'))})
    if(this.activePrompts>0&&this.promptDispatch===this.currentDispatch)return result.promise
    this.promptDispatch=this.currentDispatch
    this.activePrompts++
    this.maxActivePrompts=Math.max(this.maxActivePrompts,this.activePrompts)
    return result.promise.finally(()=>this.activePrompts--)
   },
   send:(notification:{method:string;params:{sessionId:string}})=>{
    this.cancels.push(notification)
    this.onCancel?.()
   },
   stop:async()=>{for(const prompt of this.prompts)prompt.resolve()},
  } as unknown as AcpClient
 }
}

let dir:string|undefined,broker:Broker|undefined
const priorSteeringBridge=process.env.TERN_ORCH_STEERING_BRIDGE
beforeEach(()=>{delete process.env.TERN_ORCH_STEERING_BRIDGE})
afterEach(async()=>{
 try{await broker?.stop()}finally{
  if(dir)rmSync(dir,{recursive:true,force:true})
  broker=undefined;dir=undefined
  if(priorSteeringBridge===undefined)delete process.env.TERN_ORCH_STEERING_BRIDGE
  else process.env.TERN_ORCH_STEERING_BRIDGE=priorSteeringBridge
 }
})

async function start(dataDir:string){
 broker=new Broker({dataDir,quietGraceMs:5,runtimeFactory:(w,h,o)=>new ControlledRuntime(w,h,o)})
 return broker.start()
}
async function setup(agent='codex',preferences?:Record<string,string>){
 const dataDir=dir=mkdtempSync(join(tmpdir(),'orch-queue-'))
 if(preferences)writeFileSync(join(dataDir,'kv.json'),JSON.stringify({preferences}))
 const b=await start(dataDir)
 const {worker_id,dispatch_id}=await b.delegate({task:'Initial task',agent,pane:'p',window_key:'win'})
 const rt=b.runtimes.get(worker_id) as ControlledRuntime
 return {b,dataDir,worker_id,dispatch_id,rt}
}
async function until<T>(read:()=>T|undefined){
 const deadline=Date.now()+1000
 do{
  const value=read()
  if(value!=null)return value
  await Bun.sleep(5)
 }while(Date.now()<deadline)
 throw new Error('Timed out waiting for worker turn')
}
const report={outcome:'done',subject:'Complete',summary:'Saved result'} as const
const bridgeOff={TERN_ORCH_STEERING_BRIDGE:'0'}

test('queued messages persist and coalesce after the reporting ACP prompt unwinds',async()=>{
 const {b,dataDir,worker_id,dispatch_id,rt}=await setup()
 const env={TERN_ORCH_BROKER:join(dataDir,'broker.json')}
 expect(schemas.send_to_worker.properties.mode).toMatchObject({enum:['queue','steer','interrupt'],default:'queue'})
 await expect(callTool('send_to_worker',{worker_id,task:'Removed mode',mode:'steer_after_tool'},env)).rejects.toThrow('invalid follow-up mode')
 const first=await callTool('send_to_worker',{worker_id,task:'**First** note'},env)
 expect(first).toMatchObject({delivery:'queued',queued_count:1,reused_session:true})
 expect(first.next).toContain('do not poll')
 const second=await b.sendToWorker(worker_id,'Second note','queue')
 expect(second).toMatchObject({delivery:'queued',queued_count:2})
 expect(b.store.dispatchesFor(worker_id)).toHaveLength(1)
 expect(rt.prompts).toHaveLength(1)

 const reader=new Store(join(dataDir,'orch.sqlite'))
 try{
  const queued=reader.queuedWorkerMessages(worker_id)
  expect(queued.map(message=>message.task)).toEqual(['**First** note','Second note'])
  expect(queued[0].id).toBe(first.message_id)
  expect(b.workerView(worker_id)?.queuedMessages).toEqual(queued)
  expect(b.traySnapshot('p')[0].queuedCount).toBe(2)

  expect(b.reportDone(worker_id,dispatch_id,report)).toEqual({ok:true,dispatch_id})
  expect(b.store.pendingWakes('win')).toHaveLength(0)
  expect(rt.prompts).toHaveLength(1)
  const third=await b.sendToWorker(worker_id,'After report')
  expect(third).toMatchObject({delivery:'queued',queued_count:3})
  rt.prompts[0].resolve()
  const next=await until(()=>b.store.activeDispatchFor(worker_id))
  const task='Follow-up instructions queued while you were working:\n\n1. **First** note\n\n2. Second note\n\n3. After report'
  expect(next).toMatchObject({task,followUpOf:dispatch_id})
  expect(rt.prompts).toHaveLength(2)
  expect(rt.prompts[1].text).toEndWith(task)
  expect(rt.maxActivePrompts).toBe(1)
  expect(b.store.worker(worker_id)?.summary).toBe(report.summary)
  expect(b.traySnapshot('p')[0].queuedCount).toBeUndefined()
  expect(b.workerView(worker_id)?.queuedMessages).toEqual([])
  const delivered=reader.db.query<QueuedWorkerMessage,[string]>('SELECT * FROM worker_messages WHERE workerId=? ORDER BY rowid').all(worker_id)
  expect(delivered).toHaveLength(3)
  for(const message of delivered)expect(message).toMatchObject({status:'delivered',dispatchId:next.id,deliveredAt:expect.any(Number)})
  expect(reader.claimQueuedWorkerMessages(worker_id,'other')).toEqual([])
  expect(b.store.pendingWakes('win')).toHaveLength(0)
  b.reportDone(worker_id,next.id,{...report,subject:'Follow-ups completed'})
  rt.prompts[1].resolve()
  expect(b.store.pendingWakes('win')).toMatchObject([{text:expect.stringContaining('Follow-ups completed')}])
 }finally{reader.close()}
})

test('interrupt persists first, fences late reports and coalesces with other queued messages',async()=>{
 const {b,worker_id,dispatch_id,rt}=await setup()
 await b.sendToWorker(worker_id,'Already waiting')
 rt.onCancel=()=>{
  rt.onCancel=undefined
  expect(b.store.queuedWorkerMessages(worker_id).map(message=>message.task)).toEqual(['Already waiting','New direction'])
  expect(b.store.dispatch(dispatch_id)?.status).toBe('stopped')
 }
 const interrupt=b.sendToWorker(worker_id,'New direction','interrupt')
 expect(rt.cancels).toMatchObject([{method:'session/cancel',params:{sessionId:rt.sessionId}}])
 expect(await b.sendToWorker(worker_id,'Another direction','interrupt')).toMatchObject({delivery:'queued',queued_count:3})
 expect(rt.activePrompts).toBe(1)
 expect(b.store.activeDispatchFor(worker_id)).toBeNull()
 expect(rt.prompts).toHaveLength(1)
 expect(b.reportDone(worker_id,dispatch_id,report).ok).toBe(false)
 rt.prompts[0].reject()
 const delivered=await interrupt
 expect(delivered).toMatchObject({delivery:'interrupted'})
 const next=b.store.activeDispatchFor(worker_id)!
 expect(next).toMatchObject({followUpOf:dispatch_id,task:expect.stringContaining('2. New direction\n\n3. Another direction')})
 expect(b.reportDone(worker_id,dispatch_id,report).ok).toBe(false)
 expect(b.store.pendingWakes('win')).toHaveLength(0)
 expect(rt.prompts).toHaveLength(2)
 expect(rt.maxActivePrompts).toBe(1)
})

test('interrupt leaves the durable message queued if cancellation does not settle within the wait bound',async()=>{
 const {b,worker_id,rt}=await setup()
 const receipt=await b.sendToWorker(worker_id,'Wait for cancellation','interrupt')
 expect(receipt).toMatchObject({delivery:'queued',queued_count:1})
 expect(rt.prompts).toHaveLength(1)
 rt.prompts[0].resolve()
 await until(()=>rt.prompts[1])
 expect(rt.prompts[1].text).toEndWith('Wait for cancellation')
 expect(rt.maxActivePrompts).toBe(1)
 expect(b.store.pendingWakes('win')).toHaveLength(0)
},6000)

test('Antigravity steers the live session and queues a rejected steer',async()=>{
 const {b,worker_id,dispatch_id,rt}=await setup('agy',bridgeOff)
 const steering=b.sendToWorker(worker_id,'Stay focused','steer')
 expect(rt.prompts[1]).toMatchObject({text:'Stay focused',sessionId:rt.sessionId})
 rt.prompts[1].resolve()
 expect(await steering).toMatchObject({delivery:'steered',dispatch_id})
 expect(b.workerView(worker_id)?.transcript).toMatchObject([{kind:'system',dispatchId:dispatch_id,text:expect.stringContaining('Stay focused')}])
 expect(b.store.queuedWorkerMessages(worker_id)).toEqual([])

 const refused=b.sendToWorker(worker_id,'Run the checks','steer')
 rt.prompts[2].reject()
 expect(await refused).toMatchObject({delivery:'queued',steer_fallback:true,queued_count:1})
 rt.prompts[0].resolve()
 await until(()=>rt.prompts[3])
 expect(rt.prompts[3].text).toEndWith('Run the checks')
 expect(rt.maxActivePrompts).toBe(1)
 expect(b.store.pendingWakes('win')).toHaveLength(0)
})

test('a late steer rejection cannot restart a stopped worker',async()=>{
 const {b,worker_id,rt}=await setup('agy')
 const steering=b.sendToWorker(worker_id,'Discard on stop','steer')
 await b.stopWorker(worker_id)
 rt.prompts[0].resolve()
 rt.prompts[1].reject()
 expect(await steering).toEqual({error:'follow-up cancelled'})
 expect(b.store.queuedWorkerMessages(worker_id)).toEqual([])
 expect(b.store.worker(worker_id)?.status).toBe('stopped')
})

test('a late steer rejection cannot join the replacement interrupt',async()=>{
 const {b,worker_id,rt}=await setup('agy')
 const steering=b.sendToWorker(worker_id,'Discard on interrupt','steer')
 const replacement=b.sendToWorker(worker_id,'Replacement','interrupt')
 rt.prompts[1].reject()
 expect(await steering).toEqual({error:'follow-up cancelled'})
 rt.prompts[0].resolve()
 expect(await replacement).toMatchObject({delivery:'interrupted'})
 expect(b.store.activeDispatchFor(worker_id)?.task).toBe('Replacement')
 expect(b.store.queuedWorkerMessages(worker_id)).toEqual([])
})

test('a failing prompt waits for its steer before draining the next dispatch',async()=>{
 const {b,worker_id,dispatch_id,rt}=await setup('agy',bridgeOff)
 const steering=b.sendToWorker(worker_id,'Recheck inputs','steer')
 await b.sendToWorker(worker_id,'Check outputs')
 rt.prompts[0].reject()
 await until(()=>rt.activePrompts===0?true:undefined)
 expect(b.store.activeDispatchFor(worker_id)?.id).toBe(dispatch_id)
 rt.prompts[1].reject()
 expect(await steering).toMatchObject({delivery:'queued',steer_fallback:true,queued_count:2})
 const follow=await until(()=>rt.prompts[2])
 expect(follow.text).toEndWith('1. Check outputs\n\n2. Recheck inputs')
 expect(b.store.dispatchesFor(worker_id)).toHaveLength(2)
 expect(b.store.pendingWakes('win')).toEqual([])
})

test('a reported turn still unwinding receives no more live steers',async()=>{
 const {b,worker_id,dispatch_id,rt}=await setup('agy',bridgeOff)
 b.reportDone(worker_id,dispatch_id,report)
 expect(await b.sendToWorker(worker_id,'Next task','steer')).toMatchObject({delivery:'queued',steer_fallback:true})
 expect(rt.prompts).toHaveLength(1)
 rt.prompts[0].resolve()
 expect((await until(()=>rt.prompts[1])).text).toEndWith('Next task')
})

test.each(['codex','claude','copilot','custom-acp'])('%s without advertised steering queues instead of sending a competing ACP prompt',async agent=>{
 const {b,worker_id,rt}=await setup(agent,bridgeOff)
 b.opts.idleRuntimeMs=0
 expect(rt.supportsSteer).toBe(false)
 expect(await b.sendToWorker(worker_id,'Follow-up','steer')).toMatchObject({delivery:'queued',steer_fallback:true})
 expect(rt.prompts).toHaveLength(1)
 rt.prompts[0].resolve()
 await until(()=>rt.prompts[1])
 expect(rt.prompts[1].text).toEndWith('Follow-up')
 expect(rt.maxActivePrompts).toBe(1)
})

test('stopping cancels queued messages even while an interrupt waits for ACP',async()=>{
 const {b,worker_id,rt}=await setup()
 await b.sendToWorker(worker_id,'Discard this note')
 const interrupt=b.sendToWorker(worker_id,'Discard this too','interrupt')
 await b.stopWorker(worker_id)
 rt.prompts[0].resolve()
 expect(await interrupt).toEqual({error:'follow-up cancelled'})
 expect(b.store.worker(worker_id)?.status).toBe('stopped')
 expect(b.store.queuedWorkerMessages(worker_id)).toEqual([])
 expect(b.store.db.query('SELECT status FROM worker_messages ORDER BY rowid').all()).toEqual([{status:'cancelled'},{status:'cancelled'}])
 expect(b.traySnapshot('p')[0].queuedCount).toBeUndefined()
 expect(rt.prompts).toHaveLength(1)
 expect(b.store.pendingWakes('win')).toHaveLength(0)
})

test('stop during interruption of a reported turn evicts the idle runtime',async()=>{
 const {b,worker_id,dispatch_id,rt}=await setup()
 b.opts.idleRuntimeMs=0
 b.reportDone(worker_id,dispatch_id,report)
 const epoch=b.store.turnEpoch(worker_id)
 expect(b.reported.has(dispatch_id)).toBe(false)
 expect(b.store.dispatchesFor(worker_id)[0].reported).toBe(true)
 const interrupt=b.sendToWorker(worker_id,'Discard','interrupt')
 await b.stopWorker(worker_id)
 rt.prompts[0].resolve()
 expect(await interrupt).toEqual({error:'follow-up cancelled'})
 expect(b.runtimes.has(worker_id)).toBe(false)
 expect(b.store.turnEpoch(worker_id)).toBe(epoch)
})

test('a failed follow-up has no success summary or files from the previous turn',async()=>{
 const {b,worker_id,dispatch_id,rt}=await setup()
 b.reportDone(worker_id,dispatch_id,{...report,report_path:'report.md',files_modified:['changed.ts']})
 await b.sendToWorker(worker_id,'Fail this turn')
 rt.prompts[0].resolve()
 const next=await until(()=>b.store.activeDispatchFor(worker_id))
 rt.prompts[1].reject()
 await until(()=>b.store.dispatch(next.id)?.status==='failed'?true:undefined)
 expect(b.readWorker(worker_id)).toMatchObject({status:'failed',summary:null,report_path:null,files_modified:[],error:expect.stringContaining('Turn ended')})
})

test('reads acknowledge completion wakes but leave open questions for their answers',async()=>{
 const {b,worker_id,dispatch_id}=await setup()
 const answer=b.askCoordinator(worker_id,dispatch_id,'Proceed?',undefined,'question')
 const [q]=b.store.pendingQuestionsForWorker(worker_id)
 const [questionWake]=b.store.pendingWakesForQuestion(worker_id,q.id)
 for(const view of ['summary','transcript','tools']){
  b.queueWake('p','wake_coordinator','Completed other work',worker_id)
  expect(b.store.pendingWakesForWorker(worker_id)).toHaveLength(2)
  b.readWorker(worker_id,0,view)
  expect(b.store.pendingWakesForWorker(worker_id)).toEqual([questionWake])
 }
 expect(b.replyToWorker(q.id,'yes')).toEqual({ok:true})
 expect(await answer).toBe('yes')
 expect(b.store.pendingWakesForWorker(worker_id)).toEqual([])
})

test.each([
 ['Permission requested',undefined],
 ['requester approval','Subagent Reviewer'],
] as const)('%s permission renders an expandable section while pending and after settlement',async (_,requester)=>{
 const {b,worker_id,dispatch_id}=await setup()
 const worker=b.store.worker(worker_id)!,dispatch=b.store.dispatch(dispatch_id)!
 const command='printf "'+'x'.repeat(620)+'"'
 const path='/tmp/very-long-'+'p'.repeat(240)+'/file.ts'
 const request={
  method:'session/request_permission',
  params:{
   toolCall:{title:command,locations:[{path}],rawInput:{command}},
   options:[{optionId:'allow',name:'Allow',kind:'allow_once'},{optionId:'deny',name:'Deny',kind:'reject_once'}]
  }
 }
 const pending=b.permission(worker,dispatch,request,undefined,requester)
 const [question]=b.store.pendingQuestionsForWorker(worker.id)
 const [heading,detail]=question.question.split('\n')
 const prompt=requester?`${requester} asks for approval: `:'Permission requested: '
 expect(heading).toStartWith(prompt)
 expect(heading).not.toContain(command)
 expect(detail).toBe(command)
 const [wake]=b.store.pendingWakesForQuestion(worker.id,question.id)
 expect(wake.text).toContain(question.question)
 const section=()=>{
  const blocks=workerChatBlocks(b.workerView(worker.id)!)
  expect(blocks.some(node=>node.p?.role==='omp.ask.card')).toBe(false)
  return blocks.find(node=>node.k==='section')
 }
 const pendingSection=section()
 expect(pendingSection).toMatchObject({p:{head:heading,collapsible:true,collapsed:true},c:[{k:'code',p:{text:command}}]})
 expect(JSON.stringify(pendingSection)).not.toContain('"k":"md"')
 expect(b.replyToWorker(question.id,'allow')).toEqual({ok:true})
 expect(await pending).toEqual({outcome:{outcome:'selected',optionId:'allow'}})
 expect(b.workerView(worker.id)!.questions).toHaveLength(0)
 const settledSection=section()
 expect(settledSection).toMatchObject({id:pendingSection!.id,p:{head:heading,collapsible:true,collapsed:true},c:[{k:'code',p:{text:command}}]})
})

test('restart stops abandoned dispatches and drops unanswerable questions without losing saved work',async()=>{
 const {b,dataDir,worker_id,dispatch_id}=await setup()
 b.output(worker_id,dispatch_id,'message','saved before restart')
 void b.askCoordinator(worker_id,dispatch_id,'Proceed?')
 const question=b.store.pendingQuestionsForWorker(worker_id)[0]
 await b.stop()
 broker=undefined
 const restarted=await start(dataDir)
 expect(restarted.store.worker(worker_id)?.status).toBe('stopped')
 expect(restarted.store.activeDispatchFor(worker_id)).toBeNull()
 expect(restarted.store.getQuestion(question.id)?.status).toBe('cancelled')
 expect(restarted.store.pendingWakes('win')).toHaveLength(0)
 expect(restarted.store.transcriptFor(worker_id)[0].text).toBe('saved before restart')
 expect((await restarted.sendToWorker(worker_id,'continue')).delivery).toBe('started')
})

test('idle cleanup waits for completion and leaves the worker available for follow-up',async()=>{
 const {b,worker_id,dispatch_id,rt}=await setup()
 b.opts.idleRuntimeMs=0
 const stopped=Promise.withResolvers<void>()
 rt.stop=async()=>stopped.resolve()
 b.reportDone(worker_id,dispatch_id,report)
 expect(b.runtimes.get(worker_id)).toBe(rt)
 rt.prompts[0].resolve()
 await stopped.promise
 expect(b.store.worker(worker_id)?.status).toBe('done')
 expect((await b.sendToWorker(worker_id,'next task')).delivery).toBe('started')
 expect(b.runtimes.get(worker_id)).not.toBe(rt)
 expect(b.store.activeDispatchFor(worker_id)?.followUpOf).toBe(dispatch_id)
})

test('restart cancels unanswered questions on completed turns and preserves interrupted ones',async()=>{
 const {b,dataDir,worker_id,dispatch_id}=await setup()
 const other=await b.delegate({task:'Interrupted task',agent:'codex',pane:'p',window_key:'win'})
 const completed=b.askCoordinator(worker_id,dispatch_id,'Already finished?',undefined,'question')
 const interrupted=b.askCoordinator(other.worker_id,other.dispatch_id,'Still needed?',undefined,'question')
 const [stale]=b.store.pendingQuestionsForWorker(worker_id)
 const [saved]=b.store.pendingQuestionsForWorker(other.worker_id)
 b.reportDone(worker_id,dispatch_id,report)
 expect(b.store.pendingWakesForQuestion(worker_id,stale.id)).toHaveLength(1)
 await b.stop()
 broker=undefined
 await Promise.all([completed,interrupted])
 const restarted=await start(dataDir)
 expect(restarted.store.dispatch(dispatch_id)?.status).toBe('done')
 expect(restarted.store.getQuestion(stale.id)?.status).toBe('cancelled')
 expect(restarted.store.pendingWakesForQuestion(worker_id,stale.id)).toEqual([])
 expect(restarted.store.dispatch(other.dispatch_id)?.status).toBe('stopped')
 expect(restarted.store.getQuestion(saved.id)?.status).toBe('pending')
 expect(restarted.store.pendingWakesForQuestion(other.worker_id,saved.id)).toHaveLength(1)
})

test('an HTTP worker question survives restart and delivers its answer without replaying the interrupted turn',async()=>{
 const {b,dataDir,worker_id,dispatch_id}=await setup()
 const pending=b.fetch(new Request(b.url+'/api/worker/ask',{
  method:'POST',headers:{authorization:`Bearer ${b.token}`},
  body:JSON.stringify({worker_id,dispatch_id,question:'Which config should I update?'}),
 }))
 const question=await until(()=>b.store.pendingQuestionsForWorker(worker_id)[0])
 await b.sendToWorker(worker_id,'Keep the previous configuration as a backup')
 await b.stop()
 broker=undefined
 expect(await (await pending).json()).toMatchObject({answer:expect.stringContaining('broker stopped')})
 const restarted=await start(dataDir)
 expect(restarted.runtimes.has(worker_id)).toBe(false)
 expect(restarted.store.activeDispatchFor(worker_id)).toBeNull()
 expect(restarted.store.getQuestion(question.id)).toMatchObject({kind:'question',status:'pending'})
 expect(await restarted.sendToWorker(worker_id,'Follow-up after restart')).toMatchObject({delivery:'queued',queued_count:2})
 expect(restarted.store.activeDispatchFor(worker_id)).toBeNull()
 expect(restarted.store.getQuestion(question.id)?.status).toBe('pending')
 expect(restarted.store.pendingWakesForQuestion(worker_id,question.id)).toHaveLength(1)
 expect(restarted.replyToWorker(question.id,'the staging config')).toEqual({ok:true})
 const next=restarted.store.activeDispatchFor(worker_id)!
 expect(next.followUpOf).toBe(dispatch_id)
 expect(next.task).toContain('Answer: the staging config')
 expect(next.task).toContain('Keep the previous configuration as a backup')
 expect(next.task).toContain('Follow-up after restart')
 expect(next.task).not.toContain('Initial task')
 expect(restarted.replyToWorker(question.id,'the production config')).toMatchObject({ok:false})
 expect(restarted.store.dispatchesFor(worker_id)).toHaveLength(2)
})

test('idle cleanup reconciles after delayed fallback settlement',async()=>{
 const {b,worker_id,dispatch_id,rt}=await setup()
 b.opts.idleRuntimeMs=0
 const stopped=Promise.withResolvers<void>()
 rt.stop=async()=>stopped.resolve()
 rt.prompts[0].resolve()
 await stopped.promise
 expect(b.store.dispatch(dispatch_id)?.status).toBe('done')
 expect(b.runtimes.has(worker_id)).toBe(false)
})

test.each(['background work','live decision'])('expired idle TTL cannot evict a runtime pinned by %s',async pin=>{
 const {b,worker_id,dispatch_id,rt}=await setup()
 b.opts.idleRuntimeMs=0
 const checked=Promise.withResolvers<void>(),stopped=Promise.withResolvers<void>()
 Object.defineProperty(rt,'hasBackgroundWork',{get(){checked.resolve();return pin==='background work'}})
 rt.stop=async()=>stopped.resolve()
 const answer=pin==='live decision'?b.askCoordinator(worker_id,dispatch_id,'Continue?', ['yes','no'],'question'):undefined
 b.reportDone(worker_id,dispatch_id,report)
 rt.prompts[0].resolve()
 await checked.promise
 expect(b.runtimes.get(worker_id)).toBe(rt)
 if(answer){
  const [question]=b.store.pendingQuestionsForWorker(worker_id)
  expect(b.replyToWorker(question.id,'no')).toEqual({ok:true})
  expect(await answer).toBe('no')
  await stopped.promise
  expect(b.runtimes.has(worker_id)).toBe(false)
 }
})

test('a restarted broker resumes persisted follow-ups from an abandoned dispatch',async()=>{
 const {b,dataDir,worker_id,dispatch_id}=await setup()
 await b.sendToWorker(worker_id,'Outlast the broker')
 await b.stop()
 broker=undefined
 const restarted=await start(dataDir)
 expect(restarted.store.dispatch(dispatch_id)?.status).toBe('stopped')
 expect(restarted.store.activeDispatchFor(worker_id)).toMatchObject({followUpOf:dispatch_id,task:'Outlast the broker'})
 expect(restarted.store.queuedWorkerMessages(worker_id)).toHaveLength(0)
 expect(restarted.store.pendingWakes('win')).toHaveLength(0)
})

test('the inline agent and open TSP worker chat render queued follow-ups',async()=>{
 const {b,worker_id}=await setup()
 await b.sendToWorker(worker_id,'**Pending** note')
 await b.sendToWorker(worker_id,'Another pending note')
 const inline=inlineAgentNode(b.traySnapshot('p')[0],undefined,false)
 expect(inline.c?.[1]).toMatchObject({k:'agent',p:{badges:expect.arrayContaining([{text:'2 queued',tone:'info'}])}})
 const cards=workerChatBlocks(b.workerView(worker_id)!).slice(-2)
 expect(cards).toMatchObject(['**Pending** note','Another pending note'].map(text=>({k:'card',p:{head:'Queued follow-up',tone:'info'},c:[{k:'md',p:{text}}]})))

 const frames:string[]=[]
 const proxy=new TspProxy({workers:()=>b.traySnapshot('p'),workerView:async id=>b.workerView(id),action:()=>{}},frame=>frames.push(frame))
 proxy.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[['add','dock.composer','dock',null,{id:'dock.composer'}]]})))
 proxy.openWorkerChat(worker_id)
 const frame=await until(()=>frames.find(frame=>frame.includes('Queued follow-up')))
 expect(frame).toContain('**Pending** note')
 expect(frame).toContain('Another pending note')
})
