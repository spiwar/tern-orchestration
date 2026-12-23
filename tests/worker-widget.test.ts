import {openWindowStream} from './helpers/settled-worker'
import {afterEach,expect,test} from 'bun:test'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'
import type {CoordinatorBinding,DispatchRecord,WorkerRecord} from '../src/types'
import {widgetSnapshot} from '../src/worker-widget'

let dir:string|undefined,broker:Broker|undefined
const turns:{worker:WorkerRecord;dispatch:DispatchRecord;prompt:string;priorContext?:string}[]=[]
afterEach(async()=>{
 try{await broker?.stop()}finally{
  if(dir)rmSync(dir,{recursive:true,force:true})
  dir=undefined;broker=undefined;turns.length=0
 }
})
async function setup(){
 if(broker){await broker.stop();broker=undefined}
 dir??=mkdtempSync(join(tmpdir(),'orch-widget-'))
 broker=new Broker({dataDir:dir,settingsPath:join(dir,'settings.json'),runtimeFactory:(worker,_,{priorContext})=>({async start(dispatch,prompt){turns.push({worker,dispatch,prompt,priorContext})},async stop(){}})})
 return broker.start()
}
const binding=(pane:string,sessionId?:string,provider='codex')=>({pane,windowKey:`win-${pane}`,connection:`launch-${pane}`,provider,sessionId,cwd:dir!})
function scope(target:Pick<CoordinatorBinding,'pane'|'windowKey'>,source?:CoordinatorBinding,expected?:CoordinatorBinding){
 return{pane:target.pane,windowKey:target.windowKey,coordinatorId:source?.id,generation:source?.generation,targetCoordinatorId:expected?.id,targetGeneration:expected?.generation}
}
function post(b:Broker,action:string,payload:object){
 return b.fetch(new Request(`${b.url}/api/widget/action`,{method:'POST',headers:{authorization:`Bearer ${b.token}`,'content-type':'application/json'},body:JSON.stringify({action,...payload})}))
}
function addWorker(b:Broker,owner:CoordinatorBinding,status:WorkerRecord['status']='running',fields:Partial<WorkerRecord>={}){
 return b.store.createWorker({coordinatorId:owner.id,pane:owner.pane,windowKey:owner.windowKey,cwd:'.',task:`Task in ${owner.pane}`,status,...fields})
}

test('widget reports global active work and actionable detached state but excludes settled history',async()=>{
 const b=await setup()
 const current=b.attachCoordinator(binding('current','Current'))
 const other=b.attachCoordinator(binding('other','Other'))
 const viewer=b.attachCoordinator(binding('viewer','Other'))
 const idle=b.attachCoordinator(binding('idle','Idle'))
 const detached=b.attachCoordinator(binding('detached','Detached'))
 const unbound=b.attachCoordinator(binding('unbound'))
 const active=addWorker(b,current)
 const waiting=addWorker(b,other,'queued',{model:'selected-model',effort:'low',executedModel:'used-model',executedEffort:'high'})
 const legacy=b.store.createWorker({pane:'legacy',windowKey:'legacy-win',cwd:'.',task:'Unmanaged work'})
 const result=addWorker(b,detached,'done',{summary:'Detached result'})
 const interrupted=addWorker(b,unbound,'stopped',{interruptedAt:12})
 const d=b.store.createDispatch({workerId:waiting.id,task:waiting.task})
 b.store.question({workerId:waiting.id,dispatchId:d.id,question:'Waiting for an answer',kind:'question'})
 b.store.wake({pane:detached.pane,windowKey:detached.windowKey,workerId:result.id,kind:'wake_coordinator',text:'Detached result'})
 for(let i=0;i<95;i++)addWorker(b,idle,i%2?'done':'stopped')
 addWorker(b,current,'queued',{dismissed:true})
 b.sessions.detach(detached)
 b.sessions.detach(unbound)
 const snapshot=widgetSnapshot(b)
 expect(snapshot.workers.map(w=>w.id)).toEqual([active.id,waiting.id,legacy.id])
 expect(snapshot.workers[1]).toMatchObject({coordinatorId:other.id,waiting:true,model:'used-model',effort:'high'})
 expect(snapshot.workers[2]).toMatchObject({pane:'legacy',windowKey:'legacy-win'})
 expect(snapshot.recoverable).toMatchObject([{id:interrupted.id,coordinatorId:unbound.id,interrupted:true}])
 expect(snapshot.coordinators).toEqual(expect.arrayContaining([
  expect.objectContaining({id:current.id,activeCount:1}),
  expect.objectContaining({id:other.id,waitingCount:1,viewers:[viewer.pane]}),
  expect.objectContaining({id:detached.id,state:'detached',activeCount:0,unreadCount:1}),
  expect.objectContaining({id:unbound.id,state:'unbound',interruptedCount:1}),
 ]))
 expect(snapshot.coordinators).toHaveLength(4)
 expect(snapshot.attached).toEqual(expect.arrayContaining([
  expect.objectContaining({id:current.id,provider:'codex',icon:'provider:openai',pane:current.pane,state:'attached'}),
  expect.objectContaining({id:other.id,provider:'codex',icon:'provider:openai',pane:other.pane,state:'attached'}),
  expect.objectContaining({id:idle.id,provider:'codex',icon:'provider:openai',pane:idle.pane,state:'attached'}),
 ]))
 expect(snapshot.attached.map(c=>c.id)).not.toContain(detached.id)
 expect(snapshot.attached.map(c=>c.id)).not.toContain(unbound.id)
 expect(snapshot.bindings).toContainEqual({id:idle.id,pane:idle.pane,windowKey:idle.windowKey,generation:idle.generation,readOnly:false,provider:'codex',cwd:dir})
 expect(snapshot.bindings.every(row=>!('connection'in row))).toBe(true)
 expect(await (await post(b,'inspect',scope(current,detached))).json()).toEqual({ok:true,summary:'Detached result'})
})

test('native omp agents share the live group only while their writable tray owns the pane',async()=>{
 const b=await setup()
 const owner=b.attachCoordinator(binding('omp/1','First','omp'))
 const viewer=b.attachCoordinator(binding('viewer','First','omp'))
 const other=b.attachCoordinator(binding('other','Other'))
 const regular=addWorker(b,owner)
 const events:any[]=[]
 b.winSubs.set(other.windowKey,new Set([(event:any)=>events.push(event)]))
 const publish=(target:CoordinatorBinding,agents:unknown[],pane=target.pane)=>b.fetch(new Request(`${b.url}/api/panes/${encodeURIComponent(pane)}/native-agents`,{
  method:'POST',headers:{
   authorization:`Bearer ${b.token}`,'content-type':'application/json',
   'x-tern-pane':target.pane,'x-tern-connection':target.connection,'x-tern-generation':String(target.generation),
  },body:JSON.stringify({agents}),
 }))
 const startedAt=Date.now()-2000
 const eventsAgent={id:regular.id,name:'Events',status:'running',model:'openai/gpt-6-3-astra',doing:'Reading\n files',startedAt,toolCount:4,output:'private'}
 const renderer={id:'2',name:'Renderer',status:'queued'}
 expect((await publish(viewer,[renderer])).status).toBe(403)
 expect((await publish(other,[renderer])).status).toBe(403)
 expect((await publish(owner,[renderer],other.pane)).status).toBe(403)
 expect((await publish(owner,[renderer,renderer])).status).toBe(400)
 expect((await publish(owner,[{...renderer,status:'done'}])).status).toBe(400)
 expect(events).toHaveLength(0)
 expect((await publish(owner,[eventsAgent,renderer])).status).toBe(200)
 await publish(owner,[eventsAgent,renderer])
 expect(events).toHaveLength(1)
 const live=widgetSnapshot(b)
 expect(events[0]).toMatchObject({type:'status_snapshot',workers:[{id:regular.id},{name:'Events'},{name:'Renderer'}]})
 expect(live.workers).toMatchObject([
  {id:regular.id},
  {native:true,agent:'omp',icon:'app-omp',name:'Events',status:'running',coordinatorId:owner.id,pane:owner.pane,windowKey:owner.windowKey,
   modelLabel:'GPT-6.3 Astra',doing:'Reading files',startedAt,toolCount:4,waiting:false},
  {native:true,name:'Renderer',status:'queued',coordinatorId:owner.id},
 ])
 expect(live.workers[1].elapsedMs).toBeGreaterThanOrEqual(2000)
 expect(live.workers[1]).not.toHaveProperty('output')
 expect(new Set(live.workers.map(w=>w.id)).size).toBe(3)
 expect(live.coordinators).toMatchObject([{id:owner.id,activeCount:3}])
 const name='n'.repeat(99),model='m'.repeat(255),doing='d'.repeat(199),pair='\u{1f680}'
 await publish(owner,[{...renderer,name:name+pair,model:model+pair,doing:doing+pair}])
 expect(widgetSnapshot(b).workers[1]).toMatchObject({name,model,doing})
 await publish(owner,[{...renderer,name:pair+name.slice(1),model:pair+model.slice(1),doing:pair+doing.slice(1)}])
 expect(widgetSnapshot(b).workers[1]).toMatchObject({name:pair+name.slice(1),model:pair+model.slice(1),doing:pair+doing.slice(1)})
 await publish(owner,[renderer])
 expect(events.at(-1)?.workers).toMatchObject([{id:regular.id},{id:live.workers[2].id}])
 await publish(owner,[])
 expect(events.at(-1)?.workers).toEqual([expect.objectContaining({id:regular.id})])
 expect(events.at(-1)?.coordinators[0].activeCount).toBe(1)
 await publish(owner,[renderer])
 const next=b.attachCoordinator(binding(owner.pane,'Second','omp'))
 expect(events.at(-1)?.workers).toEqual([expect.objectContaining({id:regular.id})])
 expect((await publish(owner,[eventsAgent])).status).toBe(409)
 await publish(next,[renderer])
 expect(events.at(-1)?.workers[1]).toMatchObject({coordinatorId:next.id,name:'Renderer'})
 const tray=await b.fetch(new Request(`${b.url}/tray/stream`,{headers:{
  authorization:`Bearer ${b.token}`,'x-tern-pane':next.pane,'x-tern-connection':next.connection,'x-tern-generation':String(next.generation),
 }}))
 await tray.body!.cancel()
 expect(events.at(-1)?.workers).toEqual([expect.objectContaining({id:regular.id})])
 await publish(next,[renderer])
 b.sessions.detach(next)
 expect(events.at(-1)?.workers).toEqual([expect.objectContaining({id:regular.id})])
 expect(widgetSnapshot(b).recent).toEqual([])
 b.winSubs.delete(other.windowKey)
})

test('live and interrupted rows show execution details and bounded progress without exposing transcripts',async()=>{
 const b=await setup()
 const owner=b.attachCoordinator(binding('work','Work'))
 const startedAt=Date.now()-3000
 const running=addWorker(b,owner,'running',{agent:'claude',model:'requested',executedModel:'sonnet',effort:'low',executedEffort:'high',
  toolCount:7,startedAt,currentDoing:'Running\n  tests',cwd:dir!,summary:'Latest update',output:'Full transcript'})
 const interrupted=addWorker(b,owner,'stopped',{agent:'codex',model:'gpt-6.3-astra',effort:'medium',toolCount:3,
  startedAt:100,settledAt:1600,interruptedAt:3000,cwd:dir!,currentDoing:'a'.repeat(300),error:'Broker restarted',summary:'Prior turn'})
 const snapshot=widgetSnapshot(b)
 expect(snapshot.workers[0]).toMatchObject({id:running.id,agent:'claude',icon:'provider:anthropic',modelIcon:'provider:anthropic',model:'sonnet',effort:'high',
  startedAt,toolCount:7,doing:'Running tests',cwd:dir,summary:'Latest update'})
 expect(snapshot.workers[0].elapsedMs).toBeGreaterThanOrEqual(3000)
 expect(snapshot.workers[0]).not.toHaveProperty('output')
 expect(snapshot.recoverable[0]).toMatchObject({id:interrupted.id,agent:'codex',icon:'provider:openai',modelIcon:'provider:openai',model:'gpt-6.3-astra',effort:'medium',
  elapsedMs:1500,startedAt:100,toolCount:3,doing:'a'.repeat(200),cwd:dir,error:'Broker restarted',summary:'Broker restarted'})
 expect(snapshot.coordinators[0]).toMatchObject({id:owner.id,provider:'codex',icon:'provider:openai'})
 expect(snapshot.recent).toEqual([])
})

test('recent history is globally ordered, limited, inspectable and excludes active, dismissed and interrupted work',async()=>{
 const b=await setup()
 const a=b.attachCoordinator(binding('first','First')),other=b.attachCoordinator(binding('second','Second'))
 const older=Array.from({length:12},(_,i)=>addWorker(b,a,'done',{startedAt:1,settledAt:100+i}))
 const stopped=addWorker(b,a,'stopped',{startedAt:2,settledAt:500})
 const failed=addWorker(b,other,'failed',{startedAt:20,settledAt:500,error:'Build failed'})
 const newest=addWorker(b,other,'done',{agent:'codex',model:'requested',executedModel:'actual',effort:'medium',startedAt:10,
  settledAt:750,summary:'Verified\n output',cwd:dir!,toolCount:2})
 addWorker(b,a,'stopped',{settledAt:900,interruptedAt:905})
 addWorker(b,a,'done',{settledAt:910,dismissed:true})
 addWorker(b,a,'running')
 const {recent,coordinators}=widgetSnapshot(b)
 expect(coordinators.some(c=>c.id===other.id)).toBe(false)
 expect(recent.map(w=>w.id)).toEqual([newest.id,failed.id,stopped.id,...older.slice(-7).reverse().map(w=>w.id)])
 expect(recent[0]).toMatchObject({agent:'codex',model:'actual',effort:'medium',status:'done',toolCount:2,elapsedMs:740,
  cwd:dir,summary:'Verified output',coordinatorId:other.id,generation:other.generation})
 expect(recent[1]).toMatchObject({status:'failed',elapsedMs:480,error:'Build failed'})
 expect((await post(b,'inspect',{...scope(a),workerId:newest.id,coordinatorId:recent[0].coordinatorId,generation:recent[0].generation})).ok).toBe(true)
})

test('the window stream moves completed workers into history on the next status snapshot',async()=>{
 const b=await setup(),owner=b.attachCoordinator(binding('panel','Panel'))
 const worker=addWorker(b,owner,'running',{currentDoing:'Testing',toolCount:2})
 const response=await b.fetch(new Request(`${b.url}/window/stream?windowKey=${owner.windowKey}`,{headers:{authorization:`Bearer ${b.token}`}}))
 const reader=response.body!.getReader()
 const next=async()=>JSON.parse(new TextDecoder().decode((await reader.read()).value))
 try{
  expect(await next()).toMatchObject({type:'snapshot',workers:[{id:worker.id,doing:'Testing',toolCount:2}],recent:[]})
  b.store.updateWorker(worker.id,{status:'done',settledAt:Date.now(),summary:'Tests passed'})
  b.notifyStatus()
  expect(await next()).toMatchObject({type:'status_snapshot',workers:[],recent:[{id:worker.id,summary:'Tests passed',generation:owner.generation}]})
 }finally{await reader.cancel()}
})

test('attach fences old source and target generations and moves the explicit detached group with a briefing',async()=>{
 const b=await setup()
 const source=b.attachCoordinator(binding('source','Source'))
 const target=b.attachCoordinator(binding('target','Target'))
 const worker=addWorker(b,source,'done',{name:'Finished task',summary:'Retained completed result'})
 const existing=addWorker(b,target)
 const wake=b.store.wake({pane:source.pane,windowKey:source.windowKey,workerId:worker.id,kind:'wake_coordinator',text:'Original result'})
 expect((await post(b,'attach',scope(target,source,target))).ok).toBe(false)
 b.sessions.detach(source)
 const reopened=b.attachCoordinator(binding('reopened','Source'))
 b.sessions.detach(reopened)
 expect((await post(b,'attach',scope(target,source,target))).ok).toBe(false)
 const replacement=b.attachCoordinator(binding('target','Replacement'))
 const targetWorker=addWorker(b,replacement)
 expect((await post(b,'attach',scope(target,reopened,target))).ok).toBe(false)
 expect((await post(b,'attach',{...scope(replacement,reopened,replacement),windowKey:'wrong'})).ok).toBe(false)
 expect(b.store.worker(worker.id)?.coordinatorId).toBe(source.id)
 expect(await (await post(b,'attach',scope(replacement,reopened,replacement))).json()).toMatchObject({ok:true,workerIds:[worker.id]})
 expect(b.store.worker(worker.id)).toMatchObject({coordinatorId:replacement.id,pane:replacement.pane,status:'done'})
 expect(b.store.worker(existing.id)?.coordinatorId).toBe(target.id)
 expect(b.store.worker(targetWorker.id)?.coordinatorId).toBe(replacement.id)
 expect(b.store.pendingWakesForCoordinator(replacement.id).map(w=>w.id)).toContain(wake.id)
 const brief=b.store.pendingWakesForCoordinator(replacement.id).find(w=>w.id!==wake.id)
 expect(brief?.text).toContain(worker.name)
 expect(turns).toEqual([])
})

test('viewer takeover is explicit and inspection follows the live owner or falls back to detached metadata',async()=>{
 const b=await setup()
 const owner=b.attachCoordinator(binding('owner','Shared'))
 const view=b.attachCoordinator(binding('viewer','Shared'))
 const worker=addWorker(b,owner,'running',{task:'Original task',summary:'Available output'})
 const events:unknown[]=[]
 b.traySubs.set(owner.pane,new Set([event=>events.push(event)]))
 expect(await (await post(b,'inspect',{...scope(view,owner,view),workerId:worker.id})).json()).toMatchObject({ok:true,pane:owner.pane,windowKey:owner.windowKey})
 expect(events).toEqual([{type:'inspect_worker',workerId:worker.id}])
 expect((await post(b,'stop',{...scope(view,owner,view),workerId:worker.id})).ok).toBe(false)
 expect((await post(b,'takeover',{...scope(view,owner,view),targetGeneration:view.generation+1})).ok).toBe(false)
 expect((await post(b,'takeover',scope(view,owner,view))).ok).toBe(true)
 const taken=b.coordinators.current(view.pane)!
 expect(taken).toMatchObject({id:owner.id,readOnly:false})
 expect(b.coordinators.current(owner.pane)?.readOnly).toBe(true)
 expect((await post(b,'inspect',{...scope(taken,owner,taken),workerId:worker.id})).ok).toBe(false)
 b.sessions.detach(taken)
 expect(await (await post(b,'inspect',{...scope(view,taken),workerId:worker.id})).json()).toEqual({ok:true,summary:'Available output',task:'Original task'})
 expect(await (await post(b,'resume',scope(view,taken))).json()).toEqual({ok:true,provider:'codex',sessionId:'Shared',cwd:dir})
 const temporary=b.attachCoordinator(binding('temporary'))
 expect((await post(b,'resume',scope(view,temporary))).ok).toBe(false)
 const unsupported=b.attachCoordinator(binding('unsupported','Stored identity','unsupported'))
 expect((await post(b,'resume',scope(view,unsupported))).ok).toBe(false)
})

test('resume is offered only for verified sessions of registered providers',async()=>{
 const b=await setup()
 writeFileSync(b.opts.settingsPath!,JSON.stringify({agents:{custom:[
  {id:'Fixture-Custom',command:process.execPath},
  {id:'fixture:unsafe',command:process.execPath},
 ]}}))
 const focus=b.attachCoordinator(binding('focus','Focus'))
 const source=(provider:string,sessionId:string|undefined,pane=provider)=>{
  const owner=b.attachCoordinator(binding(pane,sessionId,provider))
  addWorker(b,owner)
  b.sessions.detach(owner)
  return owner
 }
 const custom=source('fixture-custom','Fixture session')
 const omp=source('omp','/fixture/session.jsonl')
 const rejected=[
  source('custom','Fake provider'),
  source('fixture:unsafe','Invalid provider token'),
  source('codex','Unsafe\nsession','control'),
  source('omp','relative.jsonl','relative'),
  source('codex',undefined,'provisional'),
 ]
 expect(widgetSnapshot(b).coordinators.filter(c=>c.resumable).map(c=>c.id)).toEqual([omp.id,custom.id])
 expect(await (await post(b,'resume',scope(focus,custom,focus))).json()).toEqual({ok:true,provider:'fixture-custom',sessionId:'Fixture session',cwd:dir})
 expect(await (await post(b,'resume',scope(focus,omp,focus))).json()).toEqual({ok:true,provider:'omp',sessionId:'/fixture/session.jsonl',cwd:dir})
 for(const owner of rejected)expect((await post(b,'resume',scope(focus,owner,focus))).ok).toBe(false)
})

test('resume repairs an encoded directory and refuses to reopen a deleted directory',async()=>{
 const b=await setup(),focus=b.attachCoordinator(binding('focus','Focus'))
 const project=join(dir!,'project folder')
 const owner=b.attachCoordinator({...binding('source','Stored'),cwd:join(dir!,'project%20folder')})
 addWorker(b,owner)
 b.sessions.detach(owner)
 const resume=()=>post(b,'resume',scope(focus,owner,focus))
 expect((await resume()).ok).toBe(false)
 mkdirSync(project)
 expect(await (await resume()).json()).toMatchObject({cwd:project})
 const reopened=b.attachCoordinator({...binding('new','Stored'),cwd:join(dir!,'project%20folder')})
 expect(reopened.cwd).toBe(project)
})

test('review and answer accept only pending questions and exact permission choices; stop leaves siblings alone',async()=>{
 const b=await setup()
 const owner=b.attachCoordinator(binding('owner','Owner'))
 const focus=b.attachCoordinator(binding('focus','Focus'))
 const worker=addWorker(b,owner),sibling=addWorker(b,owner)
 const d=b.store.createDispatch({workerId:worker.id,task:worker.task})
 b.store.createDispatch({workerId:sibling.id,task:sibling.task})
 const pending=b.permission(worker,d,{params:{toolCall:{title:'Write file'},options:[{optionId:'allow-once',name:'Allow once',kind:'allow_once'}]}})
 const request={...scope(focus,owner,focus),workerId:worker.id}
 const review=await (await post(b,'review',request)).json()
 expect(review).toMatchObject({ok:true,kind:'permission',question:'Permission requested: Write file',options:['Allow once [allow-once]','deny']})
 const {questionId}=review
 expect((await post(b,'answer',{...request,workerId:sibling.id,questionId,answer:'Allow once [allow-once]'})).ok).toBe(false)
 expect((await post(b,'answer',{...request,questionId,answer:'sure'})).ok).toBe(false)
 expect(b.store.getQuestion(questionId)?.status).toBe('pending')
 expect((await post(b,'answer',{...request,questionId,answer:'Allow once [allow-once]'})).ok).toBe(true)
 expect(await Promise.race([pending,Promise.resolve(undefined)])).toEqual({outcome:{outcome:'selected',optionId:'allow-once'}})
 expect((await post(b,'review',request)).ok).toBe(false)
 expect((await post(b,'answer',{...request,questionId,answer:'deny'})).ok).toBe(false)
 const open=b.askCoordinator(worker.id,d.id,'What now?',undefined,'permission')
 const openReview=await (await post(b,'review',request)).json()
 expect(openReview).toMatchObject({ok:true,kind:'permission',question:'What now?'})
 expect((await post(b,'answer',{...scope(focus,owner),questionId:openReview.questionId,answer:'Read existing output'})).ok).toBe(true)
 expect(await Promise.race([open,Promise.resolve(undefined)])).toBe('Read existing output')
 expect((await post(b,'stop',request)).ok).toBe(true)
 expect(b.store.worker(worker.id)?.status).toBe('stopped')
 expect(b.store.worker(sibling.id)?.status).toBe('running')
})

test('host answers, stops and dismissals require a live focused controller so an unattached pane cannot self-approve',async()=>{
 const b=await setup()
 const owner=b.attachCoordinator(binding('owner','Owner'))
 const viewer=b.attachCoordinator(binding('viewer','Owner'))
 const worker=addWorker(b,owner),d=b.store.createDispatch({workerId:worker.id,task:worker.task})
 const interrupted=addWorker(b,owner,'stopped',{interruptedAt:1})
 const pending=b.permission(worker,d,{params:{toolCall:{title:'Delete files'},options:[{optionId:'allow-once',name:'Allow once',kind:'allow_once'}]}})
 const [question]=b.store.pendingQuestionsForWorker(worker.id)
 const forged={pane:'fake',windowKey:'',workerId:worker.id,coordinatorId:owner.id,generation:owner.generation,questionId:question.id}
 const answer='Allow once [allow-once]'
 expect(await (await post(b,'review',forged)).json()).toMatchObject({ok:true,questionId:question.id})
 for(const scoped of [forged,{...forged,pane:viewer.pane,windowKey:viewer.windowKey}]){
  expect((await post(b,'answer',{...scoped,answer})).ok).toBe(false)
  expect((await post(b,'stop',scoped)).ok).toBe(false)
  expect((await post(b,'dismiss',{...scoped,workerId:interrupted.id})).ok).toBe(false)
 }
 expect(b.store.getQuestion(question.id)?.status).toBe('pending')
 expect(b.store.worker(worker.id)?.status).toBe('running')
 expect(b.store.worker(interrupted.id)?.interruptedAt).toBe(1)
 expect(await Promise.race([pending,Promise.resolve('still waiting')])).toBe('still waiting')
 expect((await post(b,'answer',{...scope(owner,owner,owner),workerId:worker.id,questionId:question.id,answer})).ok).toBe(true)
 expect(await pending).toEqual({outcome:{outcome:'selected',optionId:'allow-once'}})
})

test('restart recovery transfers only the selected interrupted worker and sends a reconciliation follow-up',async()=>{
 let b=await setup()
 let source=b.attachCoordinator(binding('source','Source'))
 const first=addWorker(b,source,'running',{task:'Original potentially destructive instruction',acpSessionId:'saved-acp-session'})
 const sibling=addWorker(b,source,'running',{task:'Unrelated original instruction'})
 const original=b.store.createDispatch({workerId:first.id,task:first.task})
 b.store.createDispatch({workerId:sibling.id,task:sibling.task})
 const firstWake=b.store.wake({pane:source.pane,windowKey:source.windowKey,workerId:first.id,kind:'wake_coordinator',text:'First saved notice'})
 const siblingWake=b.store.wake({pane:source.pane,windowKey:source.windowKey,workerId:sibling.id,kind:'wake_coordinator',text:'Sibling saved notice'})
 b=await setup()
 expect(turns).toEqual([])
 expect(widgetSnapshot(b).recoverable.map(w=>w.id)).toEqual([first.id,sibling.id])
 source=b.attachCoordinator(binding('source','Source'))
 const focus=b.attachCoordinator(binding('focus','Focus'))
 const request={...scope(focus,source,focus),workerId:first.id}
 expect((await post(b,'recover',request)).ok).toBe(false)
 b.sessions.detach(source)
 expect((await post(b,'recover',{...request,targetGeneration:focus.generation+1})).ok).toBe(false)
 expect((await post(b,'recover',request)).ok).toBe(true)
 expect((await post(b,'recover',request)).ok).toBe(false)
 expect(turns).toHaveLength(1)
 expect(turns[0].worker).toMatchObject({id:first.id,acpSessionId:'saved-acp-session',coordinatorId:focus.id})
 expect(turns[0].dispatch).toMatchObject({followUpOf:original.id})
 expect(turns[0].dispatch.task).toContain('Reconcile the interrupted turn')
 expect(turns[0].prompt).not.toContain(first.task)
 expect(b.store.dispatch(original.id)).toMatchObject({task:first.task,status:'stopped'})
 expect(b.store.worker(first.id)?.interruptedAt).toBeUndefined()
 expect(b.store.worker(sibling.id)).toMatchObject({status:'stopped',coordinatorId:source.id})
 expect(b.store.pendingWakesForCoordinator(focus.id).map(w=>w.id)).toEqual([firstWake.id])
 expect(b.store.pendingWakesForCoordinator(source.id).map(w=>w.id)).toEqual([siblingWake.id])
})

test('recovery keeps the first report separate from the interrupted follow-up output',async()=>{
 let b=await setup()
 const source=b.attachCoordinator(binding('source','Source'))
 const worker=addWorker(b,source)
 const first=b.store.createDispatch({workerId:worker.id,task:'First turn'})
 b.reportDone(worker.id,first.id,{outcome:'done',subject:'Complete',summary:'First success',files_modified:['a.ts'],report_path:'a.md'})
 await b.sendToWorker(worker.id,'Second turn')
 const second=b.store.activeDispatchFor(worker.id)!
 b.output(worker.id,second.id,'message','Partial second result')
 b=await setup()
 const focus=b.attachCoordinator(binding('source','Source'))
 const request={...scope(focus,focus,focus),workerId:worker.id}
 const summary='Broker restarted before this worker finished'
 expect(widgetSnapshot(b).recoverable).toMatchObject([{id:worker.id,summary}])
 expect(await (await post(b,'inspect',request)).json()).toMatchObject({summary})
 expect(b.readWorker(worker.id)).toMatchObject({summary:null,files_modified:[],report_path:null,output_excerpt:'Partial second result'})
 expect((await post(b,'recover',request)).ok).toBe(true)
 expect(turns.at(-1)?.priorContext).toBe('- done: First turn\n  Result: First success\n- stopped: Second turn\n  Result: Partial second result')
})

test('active workers resist dismissal and abandoned hidden workers return on restart',async()=>{
 let b=await setup()
 const source=b.attachCoordinator(binding('source','Source'))
 const workers=[addWorker(b,source),addWorker(b,source,'queued')]
 for(const worker of workers){
  expect(b.dismissWorker(worker.id)).toEqual({ok:false,error:'cannot dismiss active worker'})
  expect(b.store.worker(worker.id)?.dismissed).toBe(false)
  b.store.updateWorker(worker.id,{dismissed:true})
 }
 const settled=addWorker(b,source,'done')
 expect(b.dismissWorker(settled.id)).toEqual({ok:true})
 b=await setup()
 expect(widgetSnapshot(b).recoverable.map(w=>w.id)).toEqual(workers.map(w=>w.id))
 expect(b.store.worker(settled.id)?.dismissed).toBe(true)
})

test('restart exposes actionable ordinary questions without recovering or stopping pending workers',async()=>{
 let b=await setup()
 const source=b.attachCoordinator(binding('source','Source'))
 const worker=addWorker(b,source,'running',{task:'Original instruction',summary:'Saved result',acpSessionId:'saved-session'})
 const d=b.store.createDispatch({workerId:worker.id,task:worker.task})
 const pending=b.askCoordinator(worker.id,d.id,'Which result should I use?',['Existing result'],'question')
 const q=b.store.pendingQuestionsForWorker(worker.id)[0]
 const stale=['recover','dismiss'].map(action=>{
  const staleWorker=addWorker(b,source)
  const old=b.store.createDispatch({workerId:staleWorker.id,task:staleWorker.task,status:'done',createdAt:1})
  const question=b.store.question({workerId:staleWorker.id,dispatchId:old.id,question:'Question from an earlier turn',kind:'question'})
  const wake=b.store.wake({pane:source.pane,windowKey:source.windowKey,workerId:staleWorker.id,kind:'wake_coordinator',
   text:`Worker ${staleWorker.id} asks: ${question.question} Use reply_to_worker("${question.id}", answer).`})
  const latest=b.store.createDispatch({workerId:staleWorker.id,task:'Later turn',createdAt:old.createdAt})
  return{action,staleWorker,question,wake,latest}
 })

 b=await setup()
 await pending
 const focus=b.attachCoordinator(binding('focus','Focus'))
 const request={...scope(focus,source,focus),workerId:worker.id}
 expect(widgetSnapshot(b).recoverable).toMatchObject([
  {id:worker.id,interrupted:true,waiting:true,reviewable:true},
  ...stale.map(({staleWorker})=>({id:staleWorker.id,interrupted:true,waiting:false,reviewable:false})),
 ])
 expect(await (await post(b,'review',request)).json()).toMatchObject({
  ok:true,questionId:q.id,question:q.question,options:['Existing result'],kind:'question',
 })
 for(const action of ['recover','stop','dismiss'])expect((await post(b,action,request)).ok).toBe(false)
 expect((await post(b,'answer',{...request,questionId:q.id,answer:'Wrong option'})).ok).toBe(false)
 expect(turns).toEqual([])

 for(const {action,staleWorker,question,wake} of stale){
  const staleRequest={...request,workerId:staleWorker.id}
  expect(b.store.getQuestion(question.id)).toMatchObject({status:'cancelled',question:question.question,dispatchId:question.dispatchId})
  expect(b.store.db.query('SELECT status FROM wakes WHERE id=?').get(wake.id)).toEqual({status:'cancelled'})
  expect((await post(b,'review',staleRequest)).ok).toBe(false)
  expect((await post(b,'answer',{...staleRequest,questionId:question.id,answer:'Not actionable'})).ok).toBe(false)
  expect((await post(b,action,staleRequest)).ok).toBe(true)
  expect(b.store.worker(staleWorker.id)?.interruptedAt).toBeUndefined()
 }
 expect(turns.map(({worker})=>worker.id)).toEqual([stale[0].staleWorker.id])
 expect(turns[0].dispatch.followUpOf).toBe(stale[0].latest.id)
 expect(b.store.getQuestion(q.id)?.status).toBe('pending')
 expect(b.store.pendingWakesForQuestion(worker.id,q.id)).toHaveLength(1)
 expect(b.store.worker(worker.id)).toMatchObject({status:'stopped',coordinatorId:source.id,summary:'Saved result'})

 expect((await post(b,'answer',{...request,questionId:q.id,answer:'Existing result'})).ok).toBe(true)
 expect(b.store.getQuestion(q.id)).toMatchObject({status:'answered',answer:'Existing result'})
 expect(b.store.dispatch(d.id)).toMatchObject({task:worker.task,status:'stopped'})
 expect(turns).toHaveLength(2)
 const reply=turns[1]
 expect(reply.worker).toMatchObject({id:worker.id,coordinatorId:source.id,acpSessionId:'saved-session',summary:'Saved result'})
 expect(reply.dispatch.followUpOf).toBe(d.id)
 expect(reply.dispatch.task).toContain('Answer: Existing result')
 expect(reply.dispatch.task).not.toContain(worker.task)
})

test('legacy history stays out of the idle widget and can be attached without a wake or worker turn',async()=>{
 let b=await setup()
 const past={pane:'past',windowKey:'past-win'}
 for(let i=0;i<33;i++)b.store.createWorker({id:`old-${i}`,...past,cwd:'.',task:`Saved task ${i}`,status:'done',settledAt:i+1})
 const summary='Saved historical result'
 b.store.updateWorker('old-1',{summary})
 const completed=b.store.createDispatch({workerId:'old-1',task:'Saved task 1',status:'done'})
 b.store.transcript({workerId:'old-1',dispatchId:completed.id,kind:'message',text:'Full saved transcript',createdAt:1})
 const report=b.store.wake({...past,workerId:'old-1',kind:'wake_coordinator',text:`Worker old-1 done: ${summary}`,createdAt:2})
 const otherReport=b.store.wake({...past,workerId:'old-0',kind:'wake_coordinator',text:'Another old result',createdAt:1})
 const approval=b.store.createWorker({...past,cwd:'.',task:'Old approval',status:'done',settledAt:100})
 const d=b.store.createDispatch({workerId:approval.id,task:approval.task,status:'done'})
 const q=b.store.question({workerId:approval.id,dispatchId:d.id,question:'Obsolete permission'})
 b.store.wake({pane:approval.pane,windowKey:approval.windowKey,workerId:approval.id,kind:'wake_coordinator',text:`Worker ${approval.id} asks: Obsolete permission. Use reply_to_worker("${q.id}", answer).`})
 b=await setup()
 expect(widgetSnapshot(b)).toEqual({workers:[],coordinators:[],attached:[],recoverable:[],bindings:[],recent:[]})
 expect(b.store.getQuestion(q.id)?.status).toBe('cancelled')
 const focus=b.attachCoordinator({...binding('focus','Focus'),windowKey:''})
 await using window=await openWindowStream(b,focus.windowKey)
 const list={...scope(focus),legacyHistory:true}
 const first=await (await post(b,'inspect',list)).json()
 const last=await (await post(b,'inspect',{...list,offset:first.nextOffset})).json()
 expect(first.workers).toHaveLength(32)
 expect(last.workers.map((worker:{id:string})=>worker.id)).toEqual(['old-1','old-0'])
 expect(last.nextOffset).toBeUndefined()
 const saved=last.workers[0]
 const selection={...scope(focus,undefined,focus),workerId:saved.id,coordinatorId:saved.coordinatorId,generation:saved.generation}
 expect((await post(b,'recover',selection)).ok).toBe(false)
 expect(await (await post(b,'attach',selection)).json()).toEqual({ok:true,workerIds:[saved.id]})
 expect((await post(b,'attach',selection)).ok).toBe(false)
 expect(b.store.worker(saved.id)).toMatchObject({coordinatorId:focus.id,task:'Saved task 1',status:'done'})
 expect(b.store.worker('old-0')?.coordinatorId).toBe('legacy-worker:old-0')
 expect(b.store.pendingWakesForCoordinator(focus.id)).toEqual([])
 expect(b.store.pendingWakesForWorker('old-0').map(w=>w.id)).toEqual([otherReport.id])
 expect(b.store.db.query('SELECT status,text,deliveredAt FROM wakes WHERE id=?').get(report.id))
  .toEqual({status:'delivered',text:report.text,deliveredAt:expect.any(Number)})
 expect((await window.drain()).filter(event=>event.type==='wake_coordinator').map(event=>event.wake.id)).toEqual([])
 expect(b.store.dispatchesFor(saved.id).map(d=>d.id)).toEqual([completed.id])
 expect(turns).toEqual([])
 expect(await (await post(b,'inspect',{...scope(focus,focus,focus),workerId:saved.id})).json()).toMatchObject({ok:true,summary})
 const read=await b.fetch(new Request(`${b.url}/api/workers/${saved.id}/read?view=transcript&mark=false`,{headers:{
  authorization:`Bearer ${b.token}`,'x-tern-pane':focus.pane,'x-tern-connection':focus.connection,'x-tern-generation':String(focus.generation),
 }}))
 expect(await read.json()).toMatchObject({worker_id:saved.id,text:'[message] Full saved transcript'})
})

test('legacy history attach transfers question mail without replaying an old report for the same worker',async()=>{
 let b=await setup()
 const past={pane:'past',windowKey:'past-win'}
 const worker=b.store.createWorker({...past,cwd:'.',task:'Saved task',status:'failed'})
 const dispatch=b.store.createDispatch({workerId:worker.id,task:worker.task,status:'failed'})
 const q=b.store.question({workerId:worker.id,dispatchId:dispatch.id,kind:'question',question:'Keep this question'})
 b.store.wake({...past,workerId:worker.id,kind:'wake_coordinator',text:'Old completion',createdAt:1})
 const question=b.store.wake({...past,workerId:worker.id,kind:'wake_coordinator',text:`Worker ${worker.id} asks: ${q.question}. Use reply_to_worker("${q.id}", answer).`})
 b=await setup()
 const focus=b.attachCoordinator(binding('focus','Focus'))
 const source=b.coordinators.byId(`legacy-worker:${worker.id}`)!
 await using window=await openWindowStream(b,focus.windowKey)
 expect((await post(b,'attach',{...scope(focus,source,focus),workerId:worker.id})).ok).toBe(true)
 expect((await window.drain()).filter(event=>event.type==='wake_coordinator').map(event=>event.wake.id)).toEqual([question.id])
 expect(b.store.pendingWakesForCoordinator(focus.id).map(w=>w.id)).toEqual([question.id])
 expect(b.store.getQuestion(q.id)?.status).toBe('pending')
})

test('dismiss clears detached notices and the selected recovery badge without deleting history or pending questions',async()=>{
 const b=await setup()
 const source=b.attachCoordinator(binding('source','Source'))
 const focus=b.attachCoordinator(binding('focus','Focus'))
 const settled=addWorker(b,source,'done',{summary:'Keep this result'})
 const restore=addWorker(b,source,'stopped',{interruptedAt:1})
 const waiting=addWorker(b,source,'running')
 const d=b.store.createDispatch({workerId:waiting.id,task:waiting.task})
 const q=b.store.question({workerId:waiting.id,dispatchId:d.id,question:'Keep this question',kind:'question'})
 const notice=b.store.wake({pane:source.pane,windowKey:source.windowKey,workerId:settled.id,kind:'wake_coordinator',text:'Stale notification'})
 const questionWake=b.store.wake({pane:source.pane,windowKey:source.windowKey,workerId:waiting.id,kind:'wake_coordinator',text:'Pending question'})
 expect((await post(b,'dismiss',scope(focus,source))).ok).toBe(false)
 b.sessions.detach(source)
 expect((await post(b,'dismiss',scope(focus,source))).ok).toBe(true)
 expect(b.store.pendingWakesForCoordinator(source.id).map(w=>w.id)).toEqual([questionWake.id])
 expect(b.store.pendingWakesForWorker(settled.id).map(w=>w.id)).not.toContain(notice.id)
 expect(b.store.worker(settled.id)?.summary).toBe('Keep this result')
 expect(b.store.getQuestion(q.id)?.status).toBe('pending')
 expect((await post(b,'dismiss',{...scope(focus,source),workerId:restore.id})).ok).toBe(true)
 expect(widgetSnapshot(b).recoverable).toEqual([])
 expect(b.store.worker(restore.id)).toMatchObject({status:'stopped',coordinatorId:source.id})
 expect((await post(b,'recover',{...scope(focus,source),workerId:restore.id})).ok).toBe(false)
})

test('attached coordinators and bindings expose provider, cwd and harness icon for all supported harnesses',async()=>{
 const b=await setup()
 const expected:[string,string][]=[
  ['omp','app-omp'],
  ['devin','provider:devin'],
  ['agy','provider:google-antigravity'],
  ['codex','provider:openai'],
  ['claude','provider:anthropic'],
  ['copilot','provider:github-copilot'],
  ['zcode','provider:zai'],
 ]
 const attached=expected.map(([provider],i)=>b.attachCoordinator(binding(`p-${i}`,`s-${i}`,provider)))
 const viewer=b.attachCoordinator(binding('p-view','s-1','devin'))
 const snapshot=widgetSnapshot(b)
 for(let i=0;i<expected.length;i++){
  const [provider,icon]=expected[i]
  const owner=attached[i]
  expect(snapshot.attached).toContainEqual(expect.objectContaining({
   id:owner.id,pane:owner.pane,windowKey:owner.windowKey,provider,icon,cwd:dir,state:'attached',
  }))
  expect(snapshot.bindings).toContainEqual({
   id:owner.id,pane:owner.pane,windowKey:owner.windowKey,generation:owner.generation,readOnly:false,provider,cwd:dir,
  })
 }
 expect(snapshot.attached.map(c=>c.pane)).not.toContain(viewer.pane)
 expect(snapshot.bindings).toContainEqual({
  id:viewer.id,pane:viewer.pane,windowKey:viewer.windowKey,generation:viewer.generation,readOnly:true,provider:'devin',cwd:dir,
 })
})

test('widget worker rows expose clean modelLabel while preserving raw model and modelIcon',async()=>{
 const b=await setup()
 const owner=b.attachCoordinator(binding('models','Models','devin'))
 addWorker(b,owner,'running',{agent:'devin',model:'claude-opus-5-5-medium',effort:'high'})
 addWorker(b,owner,'running',{agent:'devin',model:'gemini-4-neon-high',effort:'high'})
 addWorker(b,owner,'running',{agent:'codex',model:'openai/gpt-6-3-astra',effort:'medium'})
 addWorker(b,owner,'running',{agent:'zcode',model:'account:zai-individual-coding-plan\\GLM-5.4'})
 const snapshot=widgetSnapshot(b)
 expect(snapshot.workers.map(w=>({model:w.model,modelLabel:w.modelLabel,modelIcon:w.modelIcon,effort:w.effort}))).toEqual([
  {model:'claude-opus-5-5-medium',modelLabel:'Claude Opus 5.5',modelIcon:'provider:anthropic',effort:'high'},
  {model:'gemini-4-neon-high',modelLabel:'Gemini 4 Neon',modelIcon:'provider:gemini',effort:'high'},
  {model:'openai/gpt-6-3-astra',modelLabel:'GPT-6.3 Astra',modelIcon:'provider:openai',effort:'medium'},
  {model:'account:zai-individual-coding-plan\\GLM-5.4',modelLabel:'GLM-5.4',modelIcon:'provider:zai',effort:null},
 ])
})

test('coordinator model persists via attach and /api/panes/:pane/model and populates widgetSnapshot without redundant broadcasts',async()=>{
 const b=await setup()
 const owner=b.attachCoordinator({...binding('coord-1','sess-1','devin'),model:'gemini-4-neon-high'})
 const other=b.attachCoordinator(binding('coord-2','sess-2','omp'))
 const viewer=b.attachCoordinator(binding('coord-view','sess-1','devin'))
 addWorker(b,owner,'running',{agent:'devin',model:'claude-opus-5-5-medium',effort:'high'})
 b.paneModels.set(other.pane,'openai/gpt-6-3-astra')

 const initial=widgetSnapshot(b)
 expect(initial.coordinators).toContainEqual(expect.objectContaining({
  id:owner.id,model:'gemini-4-neon-high',modelLabel:'Gemini 4 Neon',modelIcon:'provider:gemini',
 }))
 expect(initial.attached).toContainEqual(expect.objectContaining({
  id:owner.id,model:'gemini-4-neon-high',modelLabel:'Gemini 4 Neon',modelIcon:'provider:gemini',
 }))
 expect(initial.attached).toContainEqual(expect.objectContaining({
  id:other.id,model:'openai/gpt-6-3-astra',modelLabel:'GPT-6.3 Astra',modelIcon:'provider:openai',
 }))
 expect(initial.bindings).toContainEqual(expect.objectContaining({
  id:owner.id,pane:owner.pane,model:'gemini-4-neon-high',
 }))

 const events:any[]=[]
 const subs=new Set<(x:any)=>void>([x=>events.push(x)])
 b.winSubs.set(owner.windowKey,subs)
 const postModel=(target:CoordinatorBinding,model:unknown)=>b.fetch(new Request(`${b.url}/api/panes/${encodeURIComponent(target.pane)}/model`,{
  method:'POST',
  headers:{
   authorization:`Bearer ${b.token}`,'content-type':'application/json',
   'x-tern-pane':target.pane,'x-tern-connection':target.connection,'x-tern-generation':String(target.generation),
  },
  body:JSON.stringify({model}),
 }))

 expect((await postModel(viewer,'claude-opus-5-5-medium')).status).toBe(403)
 expect((await postModel(owner,123)).status).toBe(400)
 expect(events).toHaveLength(0)

 expect((await postModel(owner,'gemini-4-neon-high')).status).toBe(200)
 expect(events).toHaveLength(0)

 expect((await postModel(owner,'claude-opus-5-5-medium')).status).toBe(200)
 expect(events).toHaveLength(1)
 expect((await postModel(owner,'claude-opus-5-5-medium')).status).toBe(200)
 expect(events).toHaveLength(1)

 const updated=widgetSnapshot(b)
 expect(updated.coordinators).toContainEqual(expect.objectContaining({
  id:owner.id,model:'claude-opus-5-5-medium',modelLabel:'Claude Opus 5.5',modelIcon:'provider:anthropic',
 }))
 expect(updated.attached).toContainEqual(expect.objectContaining({
  id:owner.id,model:'claude-opus-5-5-medium',modelLabel:'Claude Opus 5.5',modelIcon:'provider:anthropic',
 }))
 b.winSubs.delete(owner.windowKey)
})
