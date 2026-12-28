import {afterEach,expect,test} from 'bun:test'
import {randomBytes} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {SteerResult} from '../src/acp-runtime'
import {Broker,type RuntimeLike} from '../src/broker'
import type {CoordinatorBinding,WidgetRecord,WorkerRecord} from '../src/types'

let dir:string|undefined,broker:Broker|undefined
afterEach(async()=>{
 try{await broker?.stop()}finally{
  if(dir)rmSync(dir,{recursive:true,force:true})
  dir=undefined;broker=undefined
 }
})
async function setup(){
 dir=mkdtempSync(join(tmpdir(),'orch-widget-events-'))
 broker=new Broker({dataDir:dir,quietGraceMs:5,runtimeFactory:()=>({async start(){},async stop(){}})})
 return broker.start()
}
function attach(b:Broker,pane='p',sessionId='s',connection='conn-'+pane,windowKey='win'){
 return b.attachCoordinator({provider:'codex',sessionId,connection,pane,windowKey})
}
function auth(b:Broker,binding:CoordinatorBinding){
 return {authorization:'Bearer '+b.token,'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation)}
}
function postEvent(b:Broker,id:string,headers:Record<string,string>,payload:unknown){
 return b.fetch(new Request(`${b.url}/api/widgets/${id}/event`,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(payload)}))
}
function heldRuntime(b:Broker,workerId:string,opts:{supportsSteer?:boolean;steer?:(text:string)=>SteerResult|Promise<SteerResult>}={}){
 const turn=Promise.withResolvers<void>(),steers:string[]=[]
 const runtime:RuntimeLike={
  supportsSteer:opts.supportsSteer??true,
  start:()=>turn.promise,
  stop:async()=>{turn.resolve()},
  steer:async text=>{steers.push(text);return opts.steer?await opts.steer(text):true},
 }
 b.runtimes.set(workerId,runtime)
 return {steers}
}
async function activeWorker(b:Broker,owner?:CoordinatorBinding,opts:{supportsSteer?:boolean;steer?:(text:string)=>SteerResult|Promise<SteerResult>}={}){
 const worker=b.store.createWorker({task:'Initial',coordinatorId:owner?.id,pane:owner?.pane??'pane',windowKey:owner?.windowKey??'win',cwd:process.cwd(),status:'done'})
 const held=heldRuntime(b,worker.id,opts)
 const started=await b.sendToWorker(worker.id,'Initial','queue',owner)
 if(started.delivery!=='started')throw new Error('Expected a started dispatch')
 return {...held,worker:b.store.worker(worker.id)!,dispatchId:started.dispatch_id}
}
function addWidget(b:Broker,worker:WorkerRecord,dispatchId:string,fields:Partial<WidgetRecord>={}){
 const owner=worker.coordinatorId?b.coordinators.byId(worker.coordinatorId):undefined
 const widget:WidgetRecord={
  id:'a_'+randomBytes(8).toString('hex'),workerId:worker.id,dispatchId,promoted:false,generation:owner?.generation??0,
  brokerEpoch:b.epoch,coordinatorId:undefined,pane:worker.pane,windowKey:worker.windowKey,kind:'doc',title:'Draft',
  spec:{text:'Review'},placement:'inline',actionToken:randomBytes(16).toString('hex'),createdAt:Date.now(),...fields,
 }
 b.store.saveWidget(widget)
 return widget
}
function noWakes(b:Broker,owner:CoordinatorBinding|undefined,worker:WorkerRecord){
 expect(b.store.pendingWakesForWorker(worker.id)).toEqual([])
 if(owner)expect(b.store.pendingWakesForCoordinator(owner.id)).toEqual([])
}
function noFeedback(b:Broker,owner:CoordinatorBinding|undefined,worker:WorkerRecord){
 expect(b.store.queuedWorkerMessages(worker.id,false)).toEqual([])
 noWakes(b,owner,worker)
}

const submit={event:'action',data:{act:'submit'}}

test('worker widget feedback steers the active dispatch without waking the coordinator',async()=>{
 const b=await setup(),owner=attach(b)
 const active=await activeWorker(b,owner)
 const poll=addWidget(b,active.worker,active.dispatchId,{kind:'html',title:'Poll',spec:undefined})
 const response=await postEvent(b,poll.id,{'x-tern-widget-token':poll.actionToken!},{event:'vote',data:{choice:'yes'}})
 expect(response.ok).toBeTrue()
 expect(await response.json()).toEqual({ok:true,delivery:'injected'})
 expect(active.steers).toEqual([`[Widget "Poll" (${poll.id})] vote: {"choice":"yes"}`])
 expect(b.store.dispatchesFor(active.worker.id)).toHaveLength(1)
 noFeedback(b,owner,active.worker)

 const inline=addWidget(b,active.worker,active.dispatchId)
 const ownerResponse=await postEvent(b,inline.id,auth(b,owner),submit)
 expect(ownerResponse.ok).toBeTrue()
 expect(await ownerResponse.json()).toEqual({ok:true,delivery:'injected'})
 expect(active.steers).toHaveLength(2)
 noFeedback(b,owner,active.worker)

 const promoted=addWidget(b,active.worker,active.dispatchId,{promoted:true})
 const promotedResponse=await postEvent(b,promoted.id,{'x-tern-widget-token':promoted.actionToken!},submit)
 expect(promotedResponse.ok).toBeTrue()
 expect(await promotedResponse.json()).toEqual({ok:true,delivery:'injected'})
 expect(active.steers).toHaveLength(3)
 noFeedback(b,owner,active.worker)

 const started=await activeWorker(b,owner,{steer:()=>'startedNewTurn'})
 const adapterWidget=addWidget(b,started.worker,started.dispatchId)
 const adapter=await postEvent(b,adapterWidget.id,{'x-tern-widget-token':adapterWidget.actionToken!},submit)
 expect(adapter.ok).toBeTrue()
 expect(await adapter.json()).toEqual({ok:true,delivery:'started'})
 expect(b.store.dispatchesFor(started.worker.id)).toHaveLength(1)
 expect(b.store.transcriptFor(started.worker.id).some(entry=>entry.kind==='system'&&entry.text.startsWith('Adapter started a separate turn:'))).toBeTrue()
 noFeedback(b,owner,started.worker)

 const standalone=await activeWorker(b)
 const standaloneWidget=addWidget(b,standalone.worker,standalone.dispatchId)
 const standaloneResponse=await postEvent(b,standaloneWidget.id,{'x-tern-widget-token':standaloneWidget.actionToken!},submit)
 expect(standaloneResponse.ok).toBeTrue()
 expect(await standaloneResponse.json()).toEqual({ok:true,delivery:'injected'})
 expect(standalone.steers).toHaveLength(1)
 expect(b.store.dispatchesFor(standalone.worker.id)).toHaveLength(1)
 noFeedback(b,undefined,standalone.worker)
})

test('worker widget steering redacts tokens and falls back to the busy queue',async()=>{
 const b=await setup(),owner=attach(b)
 const refused=await activeWorker(b,owner,{steer:()=>false})
 const widget=addWidget(b,refused.worker,refused.dispatchId,{kind:'html',title:'Editor'})
 const first=await postEvent(b,widget.id,{'x-tern-widget-token':widget.actionToken!},{event:'edit',data:{text:widget.actionToken}})
 expect(first.ok).toBeTrue()
 expect(await first.json()).toEqual({ok:true,delivery:'queued'})
 expect(refused.steers).toHaveLength(1)
 expect(refused.steers[0]).toContain('[redacted]')
 expect(refused.steers[0]).not.toContain(widget.actionToken!)
 const queued=b.store.queuedWorkerMessages(refused.worker.id,false)
 expect(queued).toHaveLength(1)
 expect(queued[0].task).toContain(`[Widget "Editor" (${widget.id})] edit: `)
 expect(queued[0].task).toContain('[redacted]')
 expect(queued[0].task).not.toContain(widget.actionToken!)
 expect(b.store.dispatchesFor(refused.worker.id)).toHaveLength(1)
 noWakes(b,owner,refused.worker)

 const unsupported=await activeWorker(b,owner,{supportsSteer:false})
 const second=addWidget(b,unsupported.worker,unsupported.dispatchId)
 const unsupportedResponse=await postEvent(b,second.id,{'x-tern-widget-token':second.actionToken!},{event:'select',data:'row-2'})
 expect(unsupportedResponse.ok).toBeTrue()
 expect(await unsupportedResponse.json()).toEqual({ok:true,delivery:'queued'})
 expect(unsupported.steers).toEqual([])
 expect(b.store.queuedWorkerMessages(unsupported.worker.id,false)).toHaveLength(1)
 noWakes(b,owner,unsupported.worker)

 const failed=await activeWorker(b,owner,{steer:()=>{throw new Error('steer unavailable')}})
 const third=addWidget(b,failed.worker,failed.dispatchId)
 const failedResponse=await postEvent(b,third.id,{'x-tern-widget-token':third.actionToken!},submit)
 expect(failedResponse.ok).toBeTrue()
 expect(await failedResponse.json()).toEqual({ok:true,delivery:'queued'})
 expect(failed.steers).toHaveLength(1)
 expect(b.store.queuedWorkerMessages(failed.worker.id,false)).toHaveLength(1)
 noWakes(b,owner,failed.worker)
})

test('pending approval and waiting workers queue feedback without answering or steering',async()=>{
 const b=await setup(),owner=attach(b)
 const active=await activeWorker(b,owner)
 const question=b.store.question({workerId:active.worker.id,dispatchId:active.dispatchId,question:'Allow shell access?',kind:'permission'})
 const stale=addWidget(b,active.worker,'d_previous')
 const staleResponse=await postEvent(b,stale.id,{'x-tern-widget-token':stale.actionToken!},submit)
 expect(staleResponse.status).toBe(409)
 expect(active.steers).toEqual([])
 expect(b.store.queuedWorkerMessages(active.worker.id,false)).toEqual([])
 expect(b.store.getQuestion(question.id)).toMatchObject({status:'pending'})
 expect(b.store.hasPendingQuestion(active.worker.id)).toBeTrue()
 noFeedback(b,owner,active.worker)

 const widget=addWidget(b,active.worker,active.dispatchId)
 const response=await postEvent(b,widget.id,{'x-tern-widget-token':widget.actionToken!},submit)
 expect(response.ok).toBeTrue()
 expect(await response.json()).toEqual({ok:true,delivery:'queued'})
 expect(active.steers).toEqual([])
 expect(b.store.queuedWorkerMessages(active.worker.id,false)).toHaveLength(1)
 expect(b.store.getQuestion(question.id)).toMatchObject({status:'pending'})
 expect(b.store.getQuestion(question.id)?.answer ?? undefined).toBeUndefined()
 expect(b.store.hasPendingQuestion(active.worker.id)).toBeTrue()
 expect(b.store.dispatchesFor(active.worker.id)).toHaveLength(1)
 noWakes(b,owner,active.worker)
})

test('settled, stopped and stale-epoch worker widgets reject without followup or wake',async()=>{
 const b=await setup(),owner=attach(b)
 const reject=async(kind:'settled'|'stopped'|'stale')=>{
  const active=await activeWorker(b,owner)
  const widget=addWidget(b,active.worker,active.dispatchId,kind==='stale'?{brokerEpoch:'previous-broker'}:{})
  if(kind==='settled'){
   b.store.finishDispatch(active.dispatchId,'done',false)
   b.store.updateWorker(active.worker.id,{status:'done',settledAt:Date.now()})
  }
  if(kind==='stopped'){
   b.store.finishDispatch(active.dispatchId,'stopped',false)
   b.store.updateWorker(active.worker.id,{status:'stopped',settledAt:Date.now(),interruptedAt:Date.now()})
  }
  const response=await postEvent(b,widget.id,{'x-tern-widget-token':widget.actionToken!},submit)
  expect(response.status).toBe(409)
  expect(active.steers).toEqual([])
  expect(b.store.dispatchesFor(active.worker.id)).toHaveLength(1)
  noFeedback(b,owner,active.worker)
 }
 await reject('settled')
 await reject('stopped')
 await reject('stale')
})

test('reconnected owner generation and transferred ownership invalidate widget feedback',async()=>{
 const b=await setup(),owner=attach(b)
 const active=await activeWorker(b,owner)
 const widget=addWidget(b,active.worker,active.dispatchId)
 b.sessions.detach(owner)
 expect((await postEvent(b,widget.id,{'x-tern-widget-token':widget.actionToken!},submit)).status).toBe(409)
 expect(active.steers).toEqual([])
 noFeedback(b,owner,active.worker)
 const reattached=attach(b,owner.pane,'s','reconnected-'+owner.pane)
 expect(reattached.id).toBe(owner.id)
 expect(reattached.generation).toBeGreaterThan(owner.generation)
 expect((await postEvent(b,widget.id,{'x-tern-widget-token':widget.actionToken!},submit)).status).toBe(409)
 expect((await postEvent(b,widget.id,auth(b,reattached),submit)).status).toBe(409)
 expect(active.steers).toEqual([])
 expect(b.store.dispatchesFor(active.worker.id)).toHaveLength(1)
 noFeedback(b,reattached,active.worker)

 const target=attach(b,'target','other-session','target-conn','win-target')
 const moved=await activeWorker(b,reattached)
 const movedWidget=addWidget(b,moved.worker,moved.dispatchId)
 expect(b.sessions.transfer(reattached.id,target.id,false,[moved.worker.id])).toEqual([moved.worker.id])
 expect(b.store.worker(moved.worker.id)?.coordinatorId).toBe(target.id)
 expect((await postEvent(b,movedWidget.id,{'x-tern-widget-token':movedWidget.actionToken!},submit)).status).toBe(409)
 expect((await postEvent(b,movedWidget.id,auth(b,reattached),submit)).status).toBe(403)
 expect((await postEvent(b,movedWidget.id,auth(b,target),submit)).status).toBe(409)
 expect(moved.steers).toEqual([])
 expect(b.store.dispatchesFor(moved.worker.id)).toHaveLength(1)
 expect(b.store.queuedWorkerMessages(moved.worker.id,false)).toEqual([])
 expect(b.store.pendingWakesForCoordinator(reattached.id)).toEqual([])
 expect(b.store.pendingWakesForCoordinator(target.id)).toEqual([])
})

test('worker widget authorization requires the owning writable binding or widget token and not an HTML grant',async()=>{
 const b=await setup(),owner=attach(b),viewer=attach(b,'viewer','s','viewer-conn','win-viewer'),foreign=attach(b,'foreign','foreign','foreign-conn','win-foreign')
 expect(viewer.readOnly).toBeTrue()
 const active=await activeWorker(b,owner)
 const widget=addWidget(b,active.worker,active.dispatchId,{kind:'html',title:'Auth',spec:undefined})
 const unauthorized:Record<string,string>[]=[{},{'x-tern-widget-token':'wrong'},{authorization:'Bearer '+b.hostToken}]
 for(const headers of unauthorized)
  expect((await postEvent(b,widget.id,headers,submit)).status).toBe(401)
 for(const headers of [auth(b,viewer),auth(b,foreign)])
  expect((await postEvent(b,widget.id,headers,submit)).status).toBe(403)
 expect(active.steers).toEqual([])
 expect(b.store.queuedWorkerMessages(active.worker.id,false)).toEqual([])
 noFeedback(b,owner,active.worker)

 const view=await (await b.fetch(new Request(`${b.url}/api/workers/${active.worker.id}/view`,{headers:auth(b,owner)}))).json()
 const visible=view.widgets.find((item:any)=>item.id===widget.id)
 expect(visible.actionToken).toBeUndefined()
 expect(visible.url).toContain(`/artifacts/${widget.id}?grant=`)
 const grant=new URL(visible.url).searchParams.get('grant')!
 const denied=await b.fetch(new Request(`${b.url}/api/widgets/${widget.id}/event?grant=${grant}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(submit)}))
 expect(denied.status).toBe(401)
 expect((await postEvent(b,widget.id,{'x-tern-widget-token':grant},submit)).status).toBe(401)
 expect(active.steers).toEqual([])
 expect(b.store.queuedWorkerMessages(active.worker.id,false)).toEqual([])
 noFeedback(b,owner,active.worker)

 const inline=await postEvent(b,widget.id,auth(b,owner),submit)
 expect(inline.ok).toBeTrue()
 expect(await inline.json()).toEqual({ok:true,delivery:'injected'})
 expect(active.steers).toHaveLength(1)
 noFeedback(b,owner,active.worker)
})

test('canvas worker widgets accept only host window actions and reject stale callbacks',async()=>{
 const b=await setup(),owner=attach(b)
 const active=await activeWorker(b,owner)
 const widget=addWidget(b,active.worker,active.dispatchId,{kind:'doc',title:'Review',spec:{text:'Review'}})
 const host={authorization:'Bearer '+b.hostToken}
 expect((await postEvent(b,widget.id,{...host,'x-tern-connection':'conn'},submit)).status).toBe(403)
 expect((await postEvent(b,widget.id,host,{event:'change',data:{value:'x'}})).status).toBe(403)
 const accepted=await postEvent(b,widget.id,host,submit)
 expect(accepted.ok).toBeTrue()
 expect(await accepted.json()).toEqual({ok:true,delivery:'injected'})
 expect(active.steers).toHaveLength(1)
 b.store.finishDispatch(active.dispatchId,'done',false)
 b.store.updateWorker(active.worker.id,{status:'done',settledAt:Date.now()})
 expect((await postEvent(b,widget.id,host,submit)).status).toBe(409)
 expect(b.store.dispatchesFor(active.worker.id)).toHaveLength(1)
 expect(b.store.queuedWorkerMessages(active.worker.id,false)).toEqual([])
 expect(b.store.pendingWakesForCoordinator(owner.id)).toEqual([])
})

test('settlement and ownership transfer during awaited steering reject the fallback',async()=>{
 const b=await setup(),owner=attach(b),target=attach(b,'target','target-s','target-conn','win-target')
 const wait=async(after:(active:{worker:WorkerRecord;dispatchId:string;steers:string[]})=>void)=>{
  const gate=Promise.withResolvers<SteerResult>(),entered=Promise.withResolvers<void>()
  const active=await activeWorker(b,owner,{steer:()=>{entered.resolve();return gate.promise}})
  const widget=addWidget(b,active.worker,active.dispatchId)
  const pending=postEvent(b,widget.id,{'x-tern-widget-token':widget.actionToken!},submit)
  await entered.promise
  after(active)
  gate.resolve(false)
  return {active,response:await pending}
 }
 const settled=await wait(active=>{
  b.store.finishDispatch(active.dispatchId,'done',false)
  b.store.updateWorker(active.worker.id,{status:'done',settledAt:Date.now()})
 })
 expect(settled.response.status).toBe(409)
 expect(settled.active.steers).toHaveLength(1)
 expect(b.store.dispatchesFor(settled.active.worker.id)).toHaveLength(1)
 expect(b.store.queuedWorkerMessages(settled.active.worker.id,false)).toEqual([])
 expect(b.store.pendingWakesForWorker(settled.active.worker.id)).toEqual([])
 expect(b.store.pendingWakesForCoordinator(owner.id)).toEqual([])

 const moved=await wait(active=>{b.sessions.transfer(owner.id,target.id,false,[active.worker.id])})
 expect(moved.response.status).toBe(409)
 expect(moved.active.steers).toHaveLength(1)
 expect(b.store.dispatchesFor(moved.active.worker.id)).toHaveLength(1)
 expect(b.store.queuedWorkerMessages(moved.active.worker.id,false)).toEqual([])
 expect(b.store.pendingWakesForCoordinator(owner.id)).toEqual([])
 expect(b.store.pendingWakesForCoordinator(target.id)).toEqual([])
})

test('coordinator widgets still wake their owner without steering workers',async()=>{
 const b=await setup(),owner=attach(b)
 const active=await activeWorker(b,owner)
 const widget=b.createWidget({kind:'doc',title:'Parent',spec:{text:'Review'}},owner).widget_id
 const token=b.store.getWidget(widget)!.actionToken!
 const response=await postEvent(b,widget,{'x-tern-widget-token':token},{event:'edit',data:{text:'updated'}})
 expect(response.ok).toBeTrue()
 const wakes=b.store.pendingWakesForCoordinator(owner.id)
 expect(wakes).toHaveLength(1)
 expect(wakes[0].text).toContain('Parent')
 expect(active.steers).toEqual([])
 expect(b.store.queuedWorkerMessages(active.worker.id,false)).toEqual([])
})
