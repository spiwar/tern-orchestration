import {afterEach,test,expect} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path'
import {Broker,type RuntimeLike} from '../src/broker'
import type {CoordinatorBinding} from '../src/types'

class FakeRuntime implements RuntimeLike{static instances:FakeRuntime[]=[];sessionId='same-session';starts:string[]=[];constructor(public w:any,public h:any){FakeRuntime.instances.push(this)}async start(d:any,prompt:string){this.starts.push(prompt);setTimeout(()=>this.h.promptDone({...this.w,acpSessionId:this.sessionId},d,'raw saved output'),5)}async stop(){}}
function factory(){return (w:any,h:any)=>new FakeRuntime(w,h)}
let dir:string|undefined,broker:Broker|undefined
afterEach(async()=>{
 try{await broker?.stop()}finally{if(dir)rmSync(dir,{recursive:true,force:true});broker=undefined;dir=undefined}
})
async function setup(){FakeRuntime.instances=[];dir=mkdtempSync(join(tmpdir(),'orch-br-'));broker=new Broker({dataDir:dir,quietGraceMs:5,runtimeFactory:factory()});return broker.start()}
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms))

test('delegate fallback unreported turn creates compact wake and read_worker delivers it',async()=>{
 const b=await setup();const r=await b.delegate({task:'fallback',pane:'p',window_key:'p'}) as any
 await sleep(30)
 const w=b.store.worker(r.worker_id)!;expect(w.status).toBe('done');expect(w.output).toContain('raw saved')
 const wakes=b.store.pendingWakes('p');expect(wakes.length).toBe(1);expect(wakes[0].text.length).toBeLessThan(350);expect(wakes[0].text).toContain('read_worker')
 const read=b.readWorker(r.worker_id) as any;expect(read.worker.id).toBe(r.worker_id);expect(read.has_more).toBe(false)
 expect(b.store.pendingWakes('p')).toHaveLength(0)
})
test('report_done fences dispatch, settles correctly, and wake stays compact',async()=>{
 const b=await setup();const r=await b.delegate({task:'report',pane:'p',window_key:'p'}) as any
 const bad=b.reportDone(r.worker_id,'wrong',{outcome:'done',subject:'bad',summary:'bad'}) as any;expect(bad.ok).toBe(false)
 const rep=b.reportDone(r.worker_id,r.dispatch_id,{outcome:'done',subject:'Good',summary:'compact summary',files_modified:['x.ts']}) as any;expect(rep.ok).toBe(true)
 await sleep(20)
 const w=b.store.worker(r.worker_id)!;expect(w.summary).toBe('compact summary');expect(w.filesModified).toEqual(['x.ts'])
 expect(b.store.pendingWakes('p')[0].text.length).toBeLessThan(700)
})
test('window stream replays pending wakes for every pane in the subscribed window',async()=>{
 const b=await setup()
 const fetchBroker=(path:string,init?:RequestInit)=>b.fetch(new Request(b.url+path,{
  ...init,headers:{authorization:`Bearer ${b.token}`}
 }))
 const {id:worker_id}=b.store.createWorker({task:'Snapshot worker',pane:'p1',windowKey:'win',cwd:'.'})
 const active=b.store.createWorker({task:'Running',pane:'p2',windowKey:'win',cwd:'.',status:'running'})
 for(const status of ['done','stopped','failed'] as const)b.store.createWorker({task:'History',pane:'p1',windowKey:'win',cwd:'.',status})
 b.store.createWorker({task:'Dismissed',pane:'p1',windowKey:'win',cwd:'.',status:'running',dismissed:true})
 const first=b.store.wake({windowKey:'win',pane:'p1',kind:'wake_coordinator',text:'First wake'})
 const second=b.store.wake({windowKey:'win',pane:'p2',kind:'wake_coordinator',text:'Second wake'})
 const other=b.store.wake({windowKey:'other',pane:'p1',kind:'wake_coordinator',text:'Other window'})
 const stream=(await fetchBroker('/window/stream?windowKey=win')).body!.getReader()
 try{
  const {value}=await stream.read()
  const snapshot=JSON.parse(new TextDecoder().decode(value))
  expect(snapshot).toMatchObject({type:'snapshot',wakes:[{id:first.id},{id:second.id}]})
  expect(snapshot.workers.map((w:{id:string})=>w.id).sort()).toEqual([worker_id,active.id].sort())
  b.finish(active.id,b.store.createDispatch({workerId:active.id,task:'Running'}).id,'done')
  const update=JSON.parse(new TextDecoder().decode((await stream.read()).value))
  expect(update).toMatchObject({type:'status_snapshot',workers:[{id:worker_id,status:'queued'}]})
  expect(await (await fetchBroker('/status')).json()).toMatchObject({windowSubscribers:1,traySubscribers:0})
  await fetchBroker('/window/event',{method:'POST',body:JSON.stringify({kind:'wake_delivered',ev:{wake_ids:[first.id]},windowKey:'win'})})
  expect(b.store.pendingWakes('win').map(wake=>wake.id)).toEqual([second.id])
  expect(b.store.pendingWakes('other').map(wake=>wake.id)).toEqual([other.id])
 }finally{
  await stream.cancel()
 }
})
test('follow-up creates dispatch linked to prior and reuses runtime',async()=>{
 const b=await setup();const r=await b.delegate({task:'first',pane:'p'}) as any;await sleep(20)
 const f=await b.sendToWorker(r.worker_id,'second') as any;const ds=b.store.dispatchesFor(r.worker_id)
 expect(ds).toHaveLength(2);expect(ds[1].followUpOf).toBe(r.dispatch_id);expect(b.runtimes.get(r.worker_id)).toBe(FakeRuntime.instances[0]);expect(FakeRuntime.instances).toHaveLength(1)
})
test('ask_coordinator blocks until reply and read budget paginates large output',async()=>{
 const b=await setup()
 const {id:workerId}=b.store.createWorker({task:'question',pane:'p',windowKey:'p',cwd:'.',status:'running'})
 const {id:dispatchId}=b.store.createDispatch({workerId,task:'question'})
 const pending=b.askCoordinator(workerId,dispatchId,'choose?',['a','b'])
 const pendingQuestions=b.store.db.query<{id:string},[]>("SELECT id FROM questions WHERE status='pending'")
 const q=pendingQuestions.get()!
 expect(b.store.getQuestion(q.id)?.status).toBe('pending')
 expect(await Promise.race([pending,Promise.resolve(undefined)])).toBeUndefined()
 b.replyToWorker(q.id,'a');expect(await pending).toBe('a');expect(b.store.getQuestion(q.id)?.status).toBe('answered')
 b.finish(workerId,dispatchId,'done',{output:'x'.repeat(9000)})
 expect(await b.askCoordinator(workerId,dispatchId,'too late?')).toBe('error: already settled')
 expect(pendingQuestions.all()).toEqual([])
 const page=b.readWorker(workerId,0)
 expect(page).toMatchObject({total_bytes:9000,has_more:true})
 expect(JSON.stringify(page).length).toBeLessThan(6900)
})
test('stop_worker and idempotent client_request_id preserve the original dispatch',async()=>{
 const b=await setup();const r=await b.delegate({task:'slow',pane:'p',client_request_id:'abc'})
 expect(r.status).toBe('running')
 expect(await b.delegate({task:'slow',pane:'p',client_request_id:'abc'})).toEqual({...r,idempotent_replay:true})
 b.store.putIdempotent('legacy',{worker_id:r.worker_id,dispatch_id:r.dispatch_id,result:{status:'done'}})
 expect(await b.delegate({task:'slow',pane:'p',client_request_id:'legacy'})).toEqual({...r,idempotent_replay:true})
 const st=await b.stopWorker(r.worker_id,true);expect(st.ok).toBe(true);expect(b.store.worker(r.worker_id)?.status).toBe('stopped')
})
test('concurrent delegation keys deduplicate only inside their coordinator and cannot leak via legacy reads',async()=>{
 const b=await setup()
 const attach=(pane:string,sessionId:string)=>b.attachCoordinator({pane,windowKey:'win',provider:'codex',connection:crypto.randomUUID(),sessionId})
 const a=attach('a','chat-a'),other=attach('b','chat-b')
 const request=(path:string,binding?:CoordinatorBinding,input?:object)=>b.fetch(new Request(b.url+path,{
  method:input?'POST':'GET',body:input&&JSON.stringify(input),
  headers:{authorization:`Bearer ${b.token}`,...binding&&{'x-tern-pane':binding.pane,'x-tern-connection':binding.connection}},
 }))
 const input={task:'Scoped work',client_request_id:'same-key'}
 const [first,repeat]=await Promise.all([request('/api/delegate',a,input),request('/api/delegate',a,input)]).then(responses=>Promise.all(responses.map(r=>r.json())))
 expect(repeat).toEqual({...first,idempotent_replay:true})
 const second=await (await request('/api/delegate',other,input)).json()
 expect(second.worker_id).not.toBe(first.worker_id)
 expect(b.store.workersForCoordinator(a.id).map(w=>w.id)).toEqual([first.worker_id])
 expect((await request(`/api/workers/${first.worker_id}/read`)).status).toBe(403)
 const legacy=await (await request(`/api/agents?pane=${a.pane}`)).json()
 expect(legacy.workers).toEqual([])
})

test('permission replies never select an approval from an unrecognized answer',async()=>{
 const b=await setup()
 const worker=b.store.createWorker({task:'Change settings',pane:'p',cwd:'.',status:'running'})
 const dispatch=b.store.createDispatch({workerId:worker.id,task:worker.task})
 const answer=b.permission(worker,dispatch,{params:{options:[{optionId:'permanent',name:'Always',kind:'allow_always'}]}})
 const [question]=b.store.pendingQuestionsForWorker(worker.id)
 expect(b.replyToWorker(question.id,'allow')).toMatchObject({ok:false})
 expect(b.replyToWorker(question.id,'I do not approve')).toMatchObject({ok:false})
 expect(b.store.getQuestion(question.id)?.status).toBe('pending')
 expect(b.replyToWorker(question.id,'deny')).toEqual({ok:true})
 expect(await answer).toEqual({outcome:{outcome:'cancelled'}})
})
