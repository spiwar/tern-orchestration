import {afterEach,test,expect} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path'
import {Broker,type RuntimeLike} from '../src/broker'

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
 const b=await setup();const r=await b.delegate({task:'question',pane:'p'}) as any
 const pending=b.askCoordinator(r.worker_id,r.dispatch_id,'choose?',['a','b'])
 await sleep(5);const q=b.store.db.query('SELECT * FROM questions').get() as any;expect(q.status).toBe('pending')
 b.replyToWorker(q.id,'a');expect(await pending).toBe('a');expect(b.store.getQuestion(q.id).status).toBe('answered')
 b.store.updateWorker(r.worker_id,{output:'x'.repeat(9000)});const page=b.readWorker(r.worker_id,0) as any
 expect(page.total_bytes).toBeGreaterThan(6500);expect(JSON.stringify(page).length).toBeLessThan(6900);expect(page.has_more).toBe(true)
})
test('stop_worker and idempotent client_request_id preserve the original dispatch',async()=>{
 const b=await setup();const r=await b.delegate({task:'slow',pane:'p',client_request_id:'abc'})
 expect(r.status).toBe('running')
 expect(await b.delegate({task:'slow',pane:'p',client_request_id:'abc'})).toEqual({...r,idempotent_replay:true})
 b.store.putIdempotent('legacy',{worker_id:r.worker_id,dispatch_id:r.dispatch_id,result:{status:'done'}})
 expect(await b.delegate({task:'slow',pane:'p',client_request_id:'legacy'})).toEqual({...r,idempotent_replay:true})
 const st=await b.stopWorker(r.worker_id,true);expect(st.ok).toBe(true);expect(b.store.worker(r.worker_id)?.status).toBe('stopped')
})
