import {afterEach,test,expect,spyOn} from 'bun:test'
import {existsSync,mkdtempSync,readFileSync,rmSync,utimesSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path'
import {once} from 'node:events';import {createServer,type AddressInfo} from 'node:net'
import {Broker,type RuntimeLike} from '../src/broker'
import {BrokerAlreadyRunningError,brokerHealth,ensureBroker,stopBroker} from '../src/broker-lock'
import type {RuntimeStartOptions} from '../src/acp-runtime'
import {Store} from '../src/db'
import {generateWorkerName,sanitizeWorkerName} from '../src/worker-name'
import type {CoordinatorBinding} from '../src/types'
import {cleanEnv} from './helpers/clean-env'

class FakeRuntime implements RuntimeLike{static instances:FakeRuntime[]=[];sessionId='same-session';starts:string[]=[];constructor(public w:any,public h:any){FakeRuntime.instances.push(this)}async start(d:any,prompt:string){this.starts.push(prompt);setTimeout(()=>this.h.promptDone({...this.w,acpSessionId:this.sessionId},d,'raw saved output'),5)}async stop(){}}
class ManualRuntime implements RuntimeLike{starts:string[]=[];cancels=0;stops=0;async start(d:any,prompt:string){this.starts.push(prompt)}async cancel(){this.cancels++}async stop(){this.stops++}}
function factory(){return (w:any,h:any)=>new FakeRuntime(w,h)}
let dir:string|undefined,broker:Broker|undefined
const extraDirs:string[]=[]
afterEach(async()=>{
 try{await broker?.stop()}finally{
  if(dir)rmSync(dir,{recursive:true,force:true})
  for(const d of extraDirs.splice(0).reverse())rmSync(d,{recursive:true,force:true})
  broker=undefined;dir=undefined
 }
})
async function setup(){FakeRuntime.instances=[];dir=mkdtempSync(join(tmpdir(),'orch-br-'));broker=new Broker({dataDir:dir,quietGraceMs:5,runtimeFactory:factory()});return broker.start()}
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms))
async function until<T>(read:()=>T|undefined){
 for(const deadline=Date.now()+3000;Date.now()<deadline;await sleep(10)){const value=read();if(value!=null)return value}
 throw new Error('Timed out waiting for broker state')
}
type CapturedOptions=RuntimeStartOptions&{dispatchToken?:string;brokerUrl?:string}
async function capturingBroker(options:Map<string,CapturedOptions>,opts:{idleRuntimeMs?:number}={}){
 dir??=mkdtempSync(join(tmpdir(),'orch-br-'))
 broker=new Broker({dataDir:dir,quietGraceMs:5,...opts,runtimeFactory:(w,_,o)=>{options.set(w.id,o);return{async start(){},async stop(){}}}})
 return broker.start()
}

test('worker names preserve identifiers and turn prose into PascalCase',()=>{
 for(const name of ['ClipAudit','fix-media-drop','test_42'])expect(sanitizeWorkerName(name)).toBe(name)
 expect(sanitizeWorkerName(' audit plugin apis ')).toBe('AuditPluginApis')
 expect(sanitizeWorkerName('review: docs/ui!')).toBe('ReviewDocsUi')
 expect(sanitizeWorkerName('123')).toBe('Agent123')
 expect(sanitizeWorkerName('x'.repeat(60))).toBe('x'.repeat(48))
 expect(sanitizeWorkerName('1'.repeat(60))).toBe('Agent'+'1'.repeat(43))
})

test('worker names require an alphanumeric character within the 48-character limit',()=>{
 for(const name of ['--','__','_-','_'.repeat(48)+'a'])expect(sanitizeWorkerName(name)).toBeUndefined()
 expect(sanitizeWorkerName('_-a')).toBe('_-a')
})

test('generated worker names use every pair before adding a suffix',()=>{
 const workers:{name:string}[]=[]
 for(let i=0;i<65;i++){
  const name=generateWorkerName(workers)
  expect(name).toMatch(i<64?/^[A-Z][a-z]+[A-Z][a-z]+$/:/^[A-Z][a-z]+[A-Z][a-z]+-2$/)
  expect(workers.some(worker=>worker.name===name.toLowerCase())).toBe(false)
  workers.push({name:name.toLowerCase()})
 }
})

test('delegation avoids case-insensitive name collisions only within the same coordinator',async()=>{
 const b=await capturingBroker(new Map())
 const attach=(pane:string)=>b.attachCoordinator({pane,windowKey:'win',provider:'codex',connection:crypto.randomUUID(),sessionId:pane})
 const a=attach('a'),other=attach('b')
 const delegate=async(binding:CoordinatorBinding,name?:string)=>{
  const receipt=await b.delegate({task:'Do not use this task as a name',name},binding)
  return b.store.worker(receipt.worker_id)!.name
 }
 const random=spyOn(Math,'random').mockReturnValue(0)
 try{
  const first=await delegate(other)
  expect(first).toMatch(/^[A-Z][a-z]+[A-Z][a-z]+$/)
  expect(await delegate(a,first.toLowerCase())).toBe(first.toLowerCase())
  const second=await delegate(a,'?!')
  expect(second).toMatch(/^[A-Z][a-z]+[A-Z][a-z]+$/)
  expect(second).not.toBe(first)
  expect(await delegate(a)).not.toBe(second)
  expect(await delegate(other)).toBe(second)
 }finally{random.mockRestore()}
})

test('generated names respect legacy pane and window scope and avoid live native agents',async()=>{
 const b=await capturingBroker(new Map())
 const owner=b.attachCoordinator({pane:'omp',windowKey:'win',provider:'omp',connection:crypto.randomUUID(),sessionId:'session'})
 const legacy=async(pane:string,window_key:string)=>{
  const receipt=await b.delegate({task:'Legacy',pane,window_key})
  return b.store.worker(receipt.worker_id)!.name
 }
 const random=spyOn(Math,'random').mockReturnValue(0)
 try{
  const first=await legacy('p','win')
  expect(await legacy('p','other')).toBe(first)
  expect(await legacy('other','win')).toBe(first)
  expect(await legacy('p','win')).not.toBe(first)
  const published=await b.fetch(new Request(b.url+'/api/panes/omp/native-agents',{
   method:'POST',headers:{authorization:`Bearer ${b.token}`,'x-tern-pane':owner.pane,'x-tern-connection':owner.connection,'x-tern-generation':String(owner.generation)},
   body:JSON.stringify({agents:[{id:'native',name:first,status:'running'}]}),
  }))
  expect(published.status).toBe(200)
  const receipt=await b.delegate({task:'External'},owner)
  expect(b.store.worker(receipt.worker_id)!.name).not.toBe(first)
 }finally{random.mockRestore()}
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
  await fetchBroker('/window/event',{method:'POST',body:JSON.stringify({kind:'wake_failed',ev:{wake_ids:[second.id]},windowKey:'win'})})
  expect(b.store.pendingWakes('win')).toEqual([])
  expect(b.store.pendingWakes('other').map(wake=>wake.id)).toEqual([other.id])
 }finally{
  await stream.cancel()
 }
})
test('ask_coordinator blocks until reply and read budget paginates large output',async()=>{
 const b=await setup()
 const {id:workerId}=b.store.createWorker({task:'question',pane:'p',windowKey:'p',cwd:'.',status:'running'})
 const {id:dispatchId}=b.store.createDispatch({workerId,task:'question'})
 const pending=b.askCoordinator(workerId,dispatchId,'choose?',['a','b'])
 const q=b.store.pendingQuestionsForWorker(workerId)[0]!
 expect(b.store.getQuestion(q.id)?.status).toBe('pending')
 expect(await Promise.race([pending,Promise.resolve(undefined)])).toBeUndefined()
 b.replyToWorker(q.id,'a');expect(await pending).toBe('a');expect(b.store.getQuestion(q.id)?.status).toBe('answered')
 b.finish(workerId,dispatchId,'done',{output:'x'.repeat(9000)})
 expect(await b.askCoordinator(workerId,dispatchId,'too late?')).toBe('error: already settled')
 expect(b.store.pendingQuestionsForWorker(workerId)).toEqual([])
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

test('the exclusive lock keeps a rival broker from opening the store or recovering workers while the incumbent lives',async()=>{
 const b=await setup()
 const worker=b.store.createWorker({task:'Running',pane:'p',windowKey:'p',cwd:'.',status:'running'})
 const dispatch=b.store.createDispatch({workerId:worker.id,task:worker.task})
 expect(JSON.parse(readFileSync(join(dir!,'orch.lock'),'utf8'))).toEqual({pid:process.pid,epoch:b.epoch,url:b.url,startedAt:expect.any(Number)})
 expect(JSON.parse(readFileSync(join(dir!,'broker.json'),'utf8'))).toEqual({url:b.url,token:b.token,hostToken:b.hostToken,pid:process.pid,epoch:b.epoch,mcpHttp:true})
 const rival=new Broker({dataDir:dir!,runtimeFactory:factory()})
 const error=await rival.start().catch((error:unknown)=>error)
 expect(error).toBeInstanceOf(BrokerAlreadyRunningError)
 expect((error as BrokerAlreadyRunningError).incumbent).toMatchObject({pid:process.pid,epoch:b.epoch,url:b.url})
 expect(()=>rival.store).toThrow('broker not started')
 await rival.stop()
 expect(JSON.parse(readFileSync(join(dir!,'orch.lock'),'utf8')).epoch).toBe(b.epoch)
 expect(b.store.worker(worker.id)?.status).toBe('running')
 expect(b.store.dispatch(dispatch.id)?.status).toBe('running')
 expect(await brokerHealth(dir!)).toEqual({ok:true,url:b.url,pid:process.pid,epoch:b.epoch,mcpHttp:true,activeWorkers:1,pendingQuestions:0})
 expect(await ensureBroker({dataDir:dir!,cliPath:join(dir!,'unused-cli.ts')})).toMatchObject({status:'existing',url:b.url,epoch:b.epoch})
 writeFileSync(join(dir!,'orch.lock'),JSON.stringify({pid:process.pid,epoch:'successor',url:b.url,startedAt:2}))
 await b.stop()
 expect(JSON.parse(readFileSync(join(dir!,'orch.lock'),'utf8')).epoch).toBe('successor')
})

test('a stale lock is reclaimed only when its process is gone and its URL refuses connections',async()=>{
 dir=mkdtempSync(join(tmpdir(),'orch-br-'))
 const lockPath=join(dir,'orch.lock')
 const exited=Bun.spawn([process.execPath,'-e','0']);await exited.exited
 const closed=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('gone')}),refused=closed.url.origin;closed.stop(true)
 const answering=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('alive')})
 const silent=createServer(()=>{}).listen(0,'127.0.0.1');await once(silent,'listening')
 const seeded=new Store(join(dir,'orch.sqlite'))
 const worker=seeded.createWorker({task:'Interrupted',pane:'p',cwd:'.',status:'running'})
 seeded.createDispatch({workerId:worker.id,task:worker.task});seeded.close()
 const attempt=async(lock:object)=>{
  writeFileSync(lockPath,JSON.stringify({startedAt:1,...lock}))
  const candidate=new Broker({dataDir:dir!,runtimeFactory:factory()})
  try{return await candidate.start().then(()=>'started',(error:unknown)=>{if(error instanceof BrokerAlreadyRunningError)return 'refused';throw error})}
  finally{await candidate.stop()}
 }
 try{
  expect(await attempt({pid:process.pid,epoch:'live-process',url:refused})).toBe('refused')
  expect(await attempt({pid:exited.pid,epoch:'live-url',url:answering.url.origin})).toBe('refused')
  expect(await attempt({pid:exited.pid,epoch:'timeout',url:`http://127.0.0.1:${(silent.address() as AddressInfo).port}`})).toBe('refused')
  const reader=new Store(join(dir,'orch.sqlite'))
  try{expect(reader.worker(worker.id)?.status).toBe('running')}finally{reader.close()}
  const blank=async(ageMs:number)=>{
   writeFileSync(lockPath,'')
   utimesSync(lockPath,new Date(Date.now()-ageMs),new Date(Date.now()-ageMs))
   const candidate=new Broker({dataDir:dir!,runtimeFactory:factory()})
   try{return await candidate.start().then(()=>'started',()=>'refused')}finally{await candidate.stop()}
  }
  expect(await blank(0)).toBe('refused')
  expect(await blank(60000)).toBe('started')
  writeFileSync(lockPath,JSON.stringify({pid:exited.pid,epoch:'dead',url:refused,startedAt:1}))
  const b=broker=await new Broker({dataDir:dir,runtimeFactory:factory()}).start()
  expect(JSON.parse(readFileSync(lockPath,'utf8')).epoch).toBe(b.epoch)
  expect(b.store.worker(worker.id)).toMatchObject({status:'stopped',interruptedAt:expect.any(Number)})
  await b.stop();broker=undefined
  expect(existsSync(lockPath)).toBe(false)
 }finally{answering.stop(true);silent.close()}
})

test('only the host token can shut the broker down and window routes refuse connection-scoped callers',async()=>{
 const b=await setup()
 const get=(path:string,bearer:string,headers:Record<string,string>={})=>fetch(b.url+path,{headers:{authorization:`Bearer ${bearer}`,...headers}})
 for(const bearer of [b.token,b.hostToken])expect(await (await get('/health',bearer)).json()).toEqual({ok:true,pid:process.pid,epoch:b.epoch,mcpHttp:true,activeWorkers:0,pendingQuestions:0})
 expect((await get('/health','forged')).status).toBe(401)
 const stream=await get('/window/stream?windowKey=p',b.hostToken)
 expect(stream.status).toBe(200)
 await stream.body?.cancel()
 for(const bearer of [b.token,b.hostToken])expect((await get('/window/stream?windowKey=p',bearer,{'x-tern-pane':'p','x-tern-connection':'launch'})).status).toBe(403)
 expect((await fetch(b.url+'/api/broker/shutdown',{method:'POST',headers:{authorization:`Bearer ${b.token}`}})).status).toBe(403)
 expect(b.closed).toBe(false)
 expect(await stopBroker(dir!)).toEqual({ok:true,pid:process.pid,epoch:b.epoch,released:true})
 expect(b.closed).toBe(true)
 expect(existsSync(join(dir!,'orch.lock'))).toBe(false)
 expect(await brokerHealth(dir!)).toBeUndefined()
})

test('dispatch capability tokens act only for their own active worker dispatch',async()=>{
 const options=new Map<string,CapturedOptions>()
 const b=await capturingBroker(options)
 const first=await b.delegate({task:'First',pane:'p',window_key:'p'}),second=await b.delegate({task:'Second',pane:'p',window_key:'p'})
 const token=options.get(first.worker_id)!.dispatchToken!,other=options.get(second.worker_id)!.dispatchToken!
 expect(options.get(first.worker_id)?.brokerUrl).toBe(b.url)
 expect(token).not.toBe(other)
 const call=(path:string,payload:object,bearer=token,method='POST')=>fetch(b.url+path,{method,headers:{authorization:`Bearer ${bearer}`},body:method==='POST'?JSON.stringify(payload):undefined})
 const progress={worker_id:first.worker_id,dispatch_id:first.dispatch_id,text:'Working'}
 expect(await (await call('/api/worker/progress',progress)).json()).toEqual({ok:true,dispatch_id:first.dispatch_id})
 expect((await call('/api/worker/progress',{...progress,worker_id:second.worker_id})).status).toBe(403)
 expect((await call('/api/worker/progress',{...progress,dispatch_id:second.dispatch_id})).status).toBe(403)
 for(const [path,method] of [['/api/delegate','POST'],['/api/widget/action','POST'],['/window/stream?windowKey=p','GET'],['/health','GET'],['/api/broker/shutdown','POST'],[`/api/workers/${first.worker_id}/read`,'GET']]){
  expect((await call(path,{task:'Escalate',action:'inspect',pane:'p',windowKey:'p'},token,method)).status).toBe(403)
 }
 expect(b.store.workers(undefined,true).map(w=>w.id).sort()).toEqual([first.worker_id,second.worker_id].sort())
 expect(b.closed).toBe(false)
 const asked=call('/api/worker/ask',{worker_id:first.worker_id,question:'Proceed?'})
 const question=await until(()=>b.store.pendingQuestionsForWorker(first.worker_id)[0])
 expect(b.replyToWorker(question.id,'yes')).toEqual({ok:true})
 expect(await (await asked).json()).toEqual({answer:'yes'})
 const report={worker_id:first.worker_id,dispatch_id:first.dispatch_id,report:{outcome:'done',subject:'Done',summary:'Finished'}}
 expect(await (await call('/api/worker/report',report)).json()).toEqual({ok:true,dispatch_id:first.dispatch_id})
 for(const [path,payload] of [['/api/worker/report',report],['/api/worker/progress',progress],['/api/worker/ask',{worker_id:first.worker_id,question:'Late?'}]] as const){
  expect((await call(path,payload)).status).toBe(403)
 }
 expect(b.store.db.query('SELECT tokenRevokedAt FROM dispatches WHERE id=?').get(first.dispatch_id)).toEqual({tokenRevokedAt:expect.any(Number)})
 await b.stopWorker(second.worker_id)
 expect((await call('/api/worker/progress',{worker_id:second.worker_id,text:'Late'},other)).status).toBe(403)
 const follow=await b.sendToWorker(first.worker_id,'Next') as {delivery:string;dispatch_id:string}
 expect(follow.delivery).toBe('started')
 expect((await call('/api/worker/progress',progress)).status).toBe(403)
 expect(await (await call('/api/worker/progress',{worker_id:first.worker_id,text:'Next turn'})).json()).toEqual({ok:true,dispatch_id:follow.dispatch_id})
 expect(await (await call('/api/worker/progress',{worker_id:first.worker_id,text:'Legacy'},b.token)).json()).toEqual({ok:true,dispatch_id:follow.dispatch_id})
 expect((await call('/api/worker/progress',{worker_id:first.worker_id,text:'Host'},b.hostToken)).status).toBe(403)
})

test('typed question mail links and retires question wakes even when the notice wording changes',async()=>{
 const b=await setup()
 const worker=b.store.createWorker({task:'Ask',pane:'p',windowKey:'p',cwd:'.',status:'running'})
 const dispatch=b.store.createDispatch({workerId:worker.id,task:worker.task})
 const answered=b.askCoordinator(worker.id,dispatch.id,'Which branch?',['main','topic'],'question')
 const [question]=b.store.pendingQuestionsForWorker(worker.id)
 const [notice]=b.store.pendingWakesForQuestion(worker.id,question.id)
 expect(notice).toMatchObject({questionId:question.id,dispatchId:dispatch.id})
 b.store.db.run('UPDATE wakes SET text=? WHERE id=?',['A reworded notice without any reply hint',notice.id])
 expect(b.store.pendingWakesForQuestion(worker.id,question.id).map(wake=>wake.id)).toEqual([notice.id])
 expect(b.replyToWorker(question.id,'topic')).toEqual({ok:true})
 expect(await answered).toBe('topic')
 expect(b.store.db.query('SELECT status FROM wakes WHERE id=?').get(notice.id)).toEqual({status:'delivered'})
 const cancelled=b.askCoordinator(worker.id,dispatch.id,'Approve the deploy?',undefined,'permission')
 const [approval]=b.store.pendingQuestionsForWorker(worker.id)
 const [approvalNotice]=b.store.pendingWakesForQuestion(worker.id,approval.id)
 b.store.db.run('UPDATE wakes SET text=? WHERE id=?',['Reworded approval notice',approvalNotice.id])
 b.finish(worker.id,dispatch.id,'stopped')
 expect(await cancelled).toBe('error: worker turn ended')
 expect(b.store.getQuestion(approval.id)?.status).toBe('cancelled')
 expect(b.store.db.query('SELECT status FROM wakes WHERE id=?').get(approvalNotice.id)).toEqual({status:'cancelled'})
})

test('the persistent turn epoch rises monotonically across settlement, runtime eviction and restart',async()=>{
 const options=new Map<string,CapturedOptions>()
 let b=await capturingBroker(options,{idleRuntimeMs:0})
 const {worker_id,dispatch_id}=await b.delegate({task:'Epochs',pane:'p',window_key:'p'})
 const epochs=[b.store.turnEpoch(worker_id)!]
 const firstToken=options.get(worker_id)!.dispatchToken
 b.reportDone(worker_id,dispatch_id,{outcome:'done',subject:'Done',summary:'First turn'})
 epochs.push(b.store.turnEpoch(worker_id)!)
 await until(()=>b.runtimes.has(worker_id)?undefined:true)
 epochs.push(b.store.turnEpoch(worker_id)!)
 const follow=await b.sendToWorker(worker_id,'Second turn') as {dispatch_id:string}
 expect(options.get(worker_id)?.dispatchToken).not.toBe(firstToken)
 epochs.push(b.store.turnEpoch(worker_id)!)
 await b.stop()
 b=broker=await new Broker({dataDir:dir!,runtimeFactory:factory()}).start()
 expect(b.store.dispatch(follow.dispatch_id)?.status).toBe('stopped')
 epochs.push(b.store.turnEpoch(worker_id)!)
 expect(epochs[0]).toBeGreaterThan(0)
 expect(epochs[1]).toBeGreaterThan(epochs[0])
 expect(epochs[2]).toBe(epochs[1])
 expect(epochs[3]).toBeGreaterThan(epochs[2])
 expect(epochs[4]).toBeGreaterThan(epochs[3])
 expect(b.store.db.query('SELECT COUNT(*) AS live FROM dispatches WHERE tokenHash IS NOT NULL AND tokenRevokedAt IS NULL').get()).toEqual({live:0})
})

test('a stale quiet-grace fallback cannot settle a turn whose epoch moved on',async()=>{
 const b=await setup()
 const worker=b.store.createWorker({task:'Grace',pane:'p',windowKey:'p',cwd:'.',status:'running'})
 const dispatch=b.store.createDispatch({workerId:worker.id,task:worker.task})
 b.promptDone(worker,dispatch,'fallback output')
 b.store.db.run('UPDATE workers SET turnEpoch=turnEpoch+1 WHERE id=?',[worker.id])
 await sleep(30)
 expect(b.store.dispatch(dispatch.id)?.status).toBe('running')
 expect(b.store.pendingWakesForWorker(worker.id)).toEqual([])
})

test('follow-up report_done with stale initial dispatch id resolves to active running dispatch',async()=>{
 dir=mkdtempSync(join(tmpdir(),'orch-br-'))
 broker=new Broker({dataDir:dir,quietGraceMs:1000,runtimeFactory:()=>new ManualRuntime()})
 const b=await broker.start()
 const r=await b.delegate({task:'first',pane:'p',window_key:'win'}) as any
 expect((b.reportDone(r.worker_id,r.dispatch_id,{outcome:'done',subject:'first',summary:'first complete'}) as any).ok).toBe(true)
 const f=await b.sendToWorker(r.worker_id,'followup') as any
 const rep=b.reportDone(r.worker_id,r.dispatch_id,{outcome:'done',subject:'late env',summary:'stale resolved'}) as any
 expect(rep.ok).toBe(true);expect(rep.dispatch_id).toBe(f.dispatch_id)
 expect(b.store.dispatch(f.dispatch_id)?.status).toBe('done')
 const again=b.reportDone(r.worker_id,r.dispatch_id,{outcome:'done',subject:'too late',summary:'no stomp'}) as any
 expect(again.ok).toBe(false);expect(again.error).toContain('settled')
})

test('tool_call_update deduplicates by toolCallId and only increments tool count once',async()=>{
 dir=mkdtempSync(join(tmpdir(),'orch-br-'))
 broker=new Broker({dataDir:dir,quietGraceMs:1000,runtimeFactory:()=>new ManualRuntime()})
 const b=await broker.start()
 const r=await b.delegate({task:'tools',pane:'p'}) as any
 b.tool(r.worker_id,{dispatchId:r.dispatch_id,toolCallId:'tc1',label:'Read',state:'run',t0:1,target:'a.ts',files:['a.ts']})
 b.tool(r.worker_id,{dispatchId:r.dispatch_id,toolCallId:'tc1',label:'Read',state:'ok',t0:1,t1:2,target:'a.ts',files:['a.ts']})
 expect(b.store.tools(r.worker_id)).toHaveLength(1)
 expect(b.store.tools(r.worker_id)[0].state).toBe('ok')
 expect(b.store.worker(r.worker_id)?.toolCount).toBe(1)
})

test('stop interrupt calls cancel and close calls runtime stop',async()=>{
 const rts:ManualRuntime[]=[]
 dir=mkdtempSync(join(tmpdir(),'orch-br-'))
 broker=new Broker({dataDir:dir,quietGraceMs:1000,runtimeFactory:()=>{const r=new ManualRuntime();rts.push(r);return r}})
 const b=await broker.start()
 const r=await b.delegate({task:'tools',pane:'p'}) as any
 const followup=await b.sendToWorker(r.worker_id,'interrupt now','interrupt')
 expect(rts[0].cancels).toBe(1)
 if(followup.delivery!=='interrupted')throw new Error(JSON.stringify(followup))
 await b.stopWorker(r.worker_id,{close:false})
 expect(rts[0].cancels).toBe(2);expect(rts[0].stops).toBe(0)
 expect(b.store.dispatch(r.dispatch_id)?.status).toBe('stopped')
 expect(b.store.dispatch(followup.dispatch_id)?.status).toBe('stopped')
 const r2=await b.delegate({task:'tools2',pane:'p'}) as any
 await b.stopWorker(r2.worker_id,{close:true})
 expect(rts[1].stops).toBe(1)
})

test('worktree isolation stores branch path and stop can remove it',async()=>{
 const repo=mkdtempSync(join(tmpdir(),'orch-repo-'));extraDirs.push(repo)
 const git=async(...args:string[])=>{const p=Bun.spawn({cmd:['git','-C',repo,...args],stdout:'pipe',stderr:'pipe',env:cleanEnv()});expect(await p.exited).toBe(0)}
 await git('init');await git('config','user.email','test@example.com');await git('config','user.name','test');writeFileSync(join(repo,'a.txt'),'a');await git('add','a.txt');await git('commit','-m','init')
 dir=mkdtempSync(join(tmpdir(),'orch-br-'))
 broker=new Broker({dataDir:dir,quietGraceMs:1000,runtimeFactory:()=>new ManualRuntime()})
 const b=await broker.start()
 const r=await b.delegate({task:'isolated',pane:'p',cwd:repo,isolation:'worktree'}) as any
 const w=b.store.worker(r.worker_id)!
 if(w.worktreePath)extraDirs.push(w.worktreePath)
 expect(w.worktreePath).toBeTruthy();expect(w.cwd).toBe(w.worktreePath!);expect(w.worktreeBranch).toContain(r.worker_id);expect(existsSync(w.worktreePath!)).toBe(true)
 await b.stopWorker(w.id,{close:false,removeWorktree:true})
 expect(existsSync(w.worktreePath!)).toBe(false)
},10000)

test('window stream cancellation removes subscriber and wake routing uses exact window key with broadcast fallback',async()=>{
 dir=mkdtempSync(join(tmpdir(),'orch-br-'))
 broker=new Broker({dataDir:dir,quietGraceMs:1000,runtimeFactory:()=>new ManualRuntime()})
 const b=await broker.start()
 const open=async(windowKey:string)=>{
  const res=await b.fetch(new Request(`${b.url}/window/stream?windowKey=${encodeURIComponent(windowKey)}`,{headers:{authorization:`Bearer ${b.token}`}}))
  const reader=res.body!.getReader(),dec=new TextDecoder()
  let buf='',queue:any[]=[]
  const next=async()=>{
   while(!queue.length){
    const {done,value}=await reader.read()
    if(done)return
    buf+=dec.decode(value,{stream:true})
    for(let i;(i=buf.indexOf('\n'))>=0;){const line=buf.slice(0,i).trim();buf=buf.slice(i+1);if(line)queue.push(JSON.parse(line))}
   }
   return queue.shift()
  }
  await next()
  return {reader,next}
 }
 const temp=await open('exact')
 expect(await (await b.fetch(new Request(`${b.url}/status`,{headers:{authorization:`Bearer ${b.token}`}}))).json()).toMatchObject({windowSubscribers:1})
 await temp.reader.cancel()
 expect(await (await b.fetch(new Request(`${b.url}/status`,{headers:{authorization:`Bearer ${b.token}`}}))).json()).toMatchObject({windowSubscribers:0})
 const exact=await open('exact'),other=await open('other')
 try{
  const r=await b.delegate({task:'routing',pane:'p',window_key:'exact'}) as any
  b.reportDone(r.worker_id,r.dispatch_id,{outcome:'done',subject:'done',summary:'route'})
  let ev:any
  for(let i=0;i<5;i++){ev=await exact.next();if(ev?.type==='wake_coordinator')break}
  expect(ev?.type).toBe('wake_coordinator')
  await exact.reader.cancel()
  const r2=await b.delegate({task:'fallback routing',pane:'p',window_key:'missing'}) as any
  b.reportDone(r2.worker_id,r2.dispatch_id,{outcome:'done',subject:'done',summary:'fallback'})
  let fallback:any
  for(let i=0;i<5;i++){fallback=await other.next();if(fallback?.type==='wake_coordinator')break}
  expect(fallback?.type).toBe('wake_coordinator')
 }finally{
  await exact.reader.cancel().catch(()=>{})
  await other.reader.cancel().catch(()=>{})
 }
})

test('worker callback routes enforce coordinator ownership for bound coordinators',async()=>{
 const b=await setup()
 const attach=(pane:string,connection:string)=>b.attachCoordinator({pane,connection,provider:'codex',windowKey:'w'})
 const a=attach('pane-a','conn-a'),c=attach('pane-b','conn-b')
 const w=await b.delegate({task:'owned by b',pane:'pane-b',window_key:'w'},c) as any
 const post=(path:string,payload:object,binding:typeof a)=>b.fetch(new Request(`${b.url}${path}`,{
  method:'POST',
  headers:{authorization:`Bearer ${b.token}`,'content-type':'application/json','x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation)},
  body:JSON.stringify(payload),
 }))
 expect((await post('/api/worker/report',{worker_id:w.worker_id,dispatch_id:w.dispatch_id,report:{outcome:'done',subject:'forged',summary:'forged'}},a)).status).toBe(403)
 expect((await post('/api/worker/progress',{worker_id:w.worker_id,dispatch_id:w.dispatch_id,text:'forged'},a)).status).toBe(403)
 expect((await post('/api/worker/ask',{worker_id:w.worker_id,dispatch_id:w.dispatch_id,question:'forged?'},a)).status).toBe(403)
 expect(b.store.worker(w.worker_id)?.status).toBe('running')
 expect((await post('/api/worker/report',{worker_id:w.worker_id,dispatch_id:w.dispatch_id,report:{outcome:'done',subject:'ok',summary:'owned'}},c)).status).toBe(200)
 expect(b.store.worker(w.worker_id)?.status).toBe('done')
})

test('aborted permission request retracts the pending question and unblocks follow-ups',async()=>{
 const b=await setup()
 const w=await b.delegate({task:'first',pane:'p'}) as any
 const controller=new AbortController()
 const pending=b.askCoordinator(w.worker_id,w.dispatch_id,'Allow tool?',['Allow','Deny'],'permission',controller.signal)
 expect(b.store.pendingQuestionsForWorker(w.worker_id)).toHaveLength(1)
 controller.abort()
 expect(await pending).toBe('error: requester disconnected')
 expect(b.store.pendingQuestionsForWorker(w.worker_id)).toHaveLength(0)

 b.finish(w.worker_id,w.dispatch_id,'done',{summary:'finished'},'done')
 const follow=await b.sendToWorker(w.worker_id,'next step','queue') as any
 expect(follow.delivery).toBe('started')
})
