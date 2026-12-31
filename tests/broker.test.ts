import {afterEach,test,expect,spyOn} from 'bun:test'
import {existsSync,mkdtempSync,readFileSync,rmSync,utimesSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path'
import {once} from 'node:events';import {createServer,type AddressInfo} from 'node:net'
import {Broker,type RuntimeLike} from '../src/broker'
import {OmpToolDetails} from '../src/omp-tool-details'
import {BrokerAlreadyRunningError,brokerHealth,ensureBroker,stopBroker} from '../src/broker-lock'
import type {RuntimeStartOptions} from '../src/acp-runtime'
import {Store} from '../src/db'
import {generateWorkerName,sanitizeWorkerName} from '../src/worker-name'
import type {CoordinatorBinding,HandoffInput} from '../src/types'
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

async function toolDetailBroker(){
 const b=await capturingBroker(new Map())
 const attach=(pane:string,sessionId:string)=>b.attachCoordinator({pane,sessionId,windowKey:'win',connection:crypto.randomUUID(),provider:'codex'})
 const owner=attach('source','chat'),viewer=attach('viewer','chat')
 const peer=b.attachCoordinator({pane:'peer',sessionId:'other',windowKey:'win',connection:crypto.randomUUID(),provider:'claude',cwd:join(process.cwd(),'project'),model:'model'})
 expect(viewer.readOnly).toBe(true)
 const request=(path:string,binding:CoordinatorBinding,input?:object,token=b.token)=>b.fetch(new Request(b.url+'/api/'+path,{
  method:input?'POST':'GET',body:input&&JSON.stringify(input),
  headers:{authorization:'Bearer '+token,'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation)},
 }))
 const detail=(params:Record<string,string>,binding=owner,token=b.token)=>request('tool-detail?'+new URLSearchParams(params),binding,undefined,token)
 const verify=async(params:Record<string,string>,expected:object)=>{
  for(const binding of [owner,viewer]){
   const response=await detail(params,binding)
   expect(response.status).toBe(200)
   expect(await response.json()).toEqual(expected)
  }
  expect([403,404]).toContain((await detail(params,peer)).status)
 }
 return {b,owner,viewer,peer,attach,request,detail,verify}
}

test('tool detail limits peer messages and handoff briefs to the source session across pane reuse',async()=>{
 const {b,owner,peer,attach,request,detail,verify}=await toolDetailBroker()
 const message='Full message with a second paragraph\n\nAnd the remaining details.'
 const receipt=await (await request('sessions/message',owner,{to:peer.id,message})).json()
 const sent={tool:'message_session',id:receipt.message_id}
 await verify(sent,{message,to:{name:'project',provider:peer.provider,model:peer.model}})
 const handoff=b.store.createHandoff({
  id:'handoff',sourcePane:owner.pane,sourceWindowKey:owner.windowKey,sourceCoordinatorId:owner.id,targetCoordinatorId:peer.id,
  targetAgent:'claude',targetModel:'model',targetEffort:'high',placement:'split',cwd:process.cwd(),transcriptPath:'history',
  brief:'Continue the audit of the remaining files',nextStep:'Check the tests',turnsIncluded:1,turnsOmitted:0,totalTurns:1,workersTransferred:[],createdAt:Date.now(),
 })
 const transfer={tool:'handoff_session',id:handoff.id}
 await verify(transfer,{brief:handoff.brief,next_step:handoff.nextStep,placement:'split',agent:'claude',model:'model',effort:'high'})
 const legacy=b.store.createHandoff({...handoff,id:'legacy',sourceCoordinatorId:undefined})
 expect((await detail({...transfer,id:legacy.id})).status).toBe(404)
 const replacement=attach(owner.pane,'replacement')
 for(const params of [sent,transfer])expect((await detail(params,replacement)).status).toBe(404)
})

test('tool detail uses the requested worker message even after queue delivery',async()=>{
 const {b,owner,peer,detail,verify}=await toolDetailBroker()
 const task='Original dispatch with a long description'
 const {id:worker_id}=b.store.createWorker({task:'Previous work',coordinatorId:owner.id,pane:owner.pane,cwd:process.cwd(),status:'done'})
 const started=await b.sendToWorker(worker_id,task,'queue',owner)
 if(started.delivery!=='started')throw new Error('Expected a started dispatch')
 const {dispatch_id}=started
 const queued='Queued task that should survive delivery'
 const receipt=await b.sendToWorker(worker_id,queued,'queue',owner)
 if(receipt.delivery!=='queued')throw new Error('Expected a queued message')
 const message={tool:'send_to_worker',worker_id,message_id:receipt.message_id}
 await verify({...message,dispatch_id:'',delivery:'queued',prefix:'Queued task…'},{task:queued})
 b.store.claimQueuedWorkerMessages(worker_id,dispatch_id)
 await verify({...message,dispatch_id},{task:queued})
 expect((await detail({...message,message_id:'missing',dispatch_id})).status).toBe(404)
 const dispatch={tool:'send_to_worker',worker_id,dispatch_id}
 await verify({...dispatch,delivery:'started'},{task})
 await verify({...dispatch,message_id:'',prefix:'Original dispatch…'},{task})
 const other=await b.delegate({task:'Other worker'},peer)
 for(const params of [dispatch,message])expect((await detail({...params,worker_id:other.worker_id},peer)).status).toBe(404)
})

test('queued and waiting tool details require a message id even with a valid dispatch id',async()=>{
 const {b,owner,detail}=await toolDetailBroker()
 const {worker_id,dispatch_id}=await b.delegate({task:'Unrelated dispatch task'},owner)
 for(const delivery of ['queued','waiting_for_tool']){
  const response=await detail({tool:'send_to_worker',worker_id,dispatch_id,delivery})
  expect(response.status).toBe(404)
 }
})

test('tool detail scopes steers to a dispatch and matches separate adapter turns across worker history',async()=>{
 const {b,owner,detail,verify}=await toolDetailBroker()
 const task='Original dispatch task'
 const {id:worker_id}=b.store.createWorker({task,coordinatorId:owner.id,pane:owner.pane,cwd:process.cwd(),status:'done'})
 const turn=Promise.withResolvers<void>()
 const prefix='Review the worker queue'
 expect(prefix).toHaveLength(23)
 const first=prefix+' for races\n\nCheck all handlers',second=prefix+' for stale entries',adapter=prefix+' in a separate turn'
 b.runtimes.set(worker_id,{
  start:()=>turn.promise,async stop(){turn.resolve()},supportsSteer:true,
  async steer(text){return text===adapter?'startedNewTurn':true},
 })
 const started=await b.sendToWorker(worker_id,task,'queue',owner)
 if(started.delivery!=='started')throw new Error('Expected a started dispatch')
 const {dispatch_id}=started
 const dispatch={tool:'send_to_worker',worker_id,dispatch_id}
 const steer={...dispatch,delivery:'steered'},separate={tool:'send_to_worker',worker_id,delivery:'adapter_started'}
 expect((await detail(steer)).status).toBe(404)
 expect((await detail({tool:'send_to_worker',worker_id,delivery:'steered'})).status).toBe(400)
 for(const text of [first,first,second]){
  expect(await b.sendToWorker(worker_id,text,'steer',owner)).toMatchObject({delivery:'steered',dispatch_id})
 }
 const receipt=await b.sendToWorker(worker_id,adapter,'steer',owner)
 expect(receipt).toMatchObject({worker_id,delivery:'adapter_started'})
 expect(receipt).not.toHaveProperty('dispatch_id')
 b.output(worker_id,dispatch_id,'message','Steer sent to worker:\n\n'+prefix+' for races spoof')
 b.output(worker_id,'other','system','Steer sent to worker:\n\n'+prefix+' for races elsewhere')
 await verify({...steer,prefix:prefix+' for races…'},{task:first})
 await verify({...steer,prefix:prefix+' for stale'},{task:second})
 for(const query of [steer,{...steer,prefix:prefix+'…'},{...steer,prefix:'Original dispatch…'},{...steer,prefix:adapter},{...separate,prefix:first}]){
  expect((await detail(query)).status).toBe(404)
 }
 for(const delivery of ['started','interrupted'])await verify({...dispatch,delivery,prefix:first},{task})
 await verify({...dispatch,prefix:adapter},{task})
 const header='Adapter started a separate turn:\n\n'
 b.output('other-worker','other','system',header+prefix+' for another worker')
 b.output(worker_id,'previous','system',header+adapter)
 await verify({...separate,prefix:prefix+'…'},{task:adapter})
 await verify(separate,{task:adapter})
 expect((await detail({...separate,dispatch_id:'missing',prefix})).status).toBe(404)
 const previous=prefix+' again'
 b.output(worker_id,'previous','system',header+previous)
 expect((await detail({...separate,prefix})).status).toBe(404)
 expect((await detail(separate)).status).toBe(404)
 await verify({...separate,prefix:prefix+' ag…'},{task:previous})
 await verify({...separate,dispatch_id,prefix},{task:adapter})
 expect((await detail({...separate,dispatch_id:'previous',prefix})).status).toBe(404)
})

test('tool detail matches Tern summary escapes and rejects ambiguous Windows paths',async()=>{
 const {b,owner,detail,verify}=await toolDetailBroker()
 const {worker_id,dispatch_id}=await b.delegate({task:'Read project files'},owner)
 const steer={tool:'send_to_worker',worker_id,dispatch_id,delivery:'steered'}
 const record=(task:string)=>b.output(worker_id,dispatch_id,'system','Steer sent to worker:\n\n'+task)
 const path=String.raw`Read C:\My App\tools\new files`
 const wire=String.raw`Read C:\My App\tools\new`
 const decoded='Read C:\\My App\tools\new'
 const multiline='Line 1\nLine 2\tmore'
 record(path)
 record(multiline)
 await verify({...steer,prefix:wire+'…'},{task:path})
 await verify({...steer,prefix:decoded},{task:path})
 await verify({...steer,prefix:String.raw`Line 1\nLine 2\t`},{task:multiline})
 record(decoded+' files')
 for(const prefix of [wire,decoded])expect((await detail({...steer,prefix})).status).toBe(404)
})

test('tool detail exposes the question only after an answer is recorded',async()=>{
 const {b,owner,detail,verify}=await toolDetailBroker()
 const {worker_id,dispatch_id}=await b.delegate({task:'Ask for a decision'},owner)
 const question='Which of the two alternatives should I use?',answer='Use the first option and keep the existing defaults.'
 const {id}=b.store.question({workerId:worker_id,dispatchId:dispatch_id,question})
 expect((await detail({tool:'reply_to_worker',id})).status).toBe(404)
 b.store.answerQuestion(id,answer)
 await verify({tool:'reply_to_worker',id},{question,answer,worker_id})
 expect((await detail({tool:'answer_worker',id})).status).toBe(400)
})

test('tool detail preserves ordered pins through clear and restart and prevents cross-session overwrites',async()=>{
 const {b,owner,peer,request,verify,detail}=await toolDetailBroker()
 const first={id:'one',quote:'First exact quote',badge:'Check',note:'Inspect this claim',tone:'warning',look:'underline'}
 const second={id:'two',quote:'Second exact quote',badge:'Done',note:'Verified this claim',tone:'success',look:'highlight'}
 const result=await request('annotations',owner,{pins:[first,second]})
 expect(await result.json()).toEqual({ok:true,count:2,ids:['one','two']})
 const updated={...first,note:'Updated note with full context'}
 expect((await request('annotations',owner,updated)).status).toBe(200)
 expect((await request('annotations',peer,{pins:[{...second,id:'three'},first]})).status).toBe(403)
 expect(b.store.annotationsByIds(['three'])).toEqual([])
 expect((await request('annotations',peer,{...second,id:'other'})).status).toBe(200)
 const params={tool:'annotate_chat',ids:'two,one'}
 for(const ids of ['one,other','one,missing'])expect((await detail({...params,ids})).status).toBe(404)
 for(const clear of [{action:'clear',id:'one'},{action:'clear'}]){
  expect((await request('annotations',owner,clear)).status).toBe(200)
  await verify(params,{pins:[second,updated]})
 }
 await b.stop()
 const reopened=await toolDetailBroker()
 expect(reopened.owner.id).toBe(owner.id)
 await reopened.verify(params,{pins:[second,updated]})
 const replacement=reopened.attach(owner.pane,'replacement')
 expect((await reopened.detail(params,replacement)).status).toBe(404)
})

test('tool detail rejects invalid parameters, missing rows and unauthorized callers',async()=>{
 const {b,owner,detail}=await toolDetailBroker()
 const params={tool:'annotate_chat',ids:'unknown'}
 const invalid:Record<string,string>[]=[{},{tool:'unknown'},{tool:'message_session'},{tool:'reply_to_worker',id:''},{tool:'handoff_session'},
  {tool:'send_to_worker',worker_id:'worker'},{tool:'send_to_worker',dispatch_id:'dispatch'},
  {...params,ids:'one,'},{...params,ids:'bad id'},{...params,ids:Array(17).fill('one').join(',')}]
 for(const query of invalid)expect((await detail(query)).status).toBe(400)
 expect((await detail(params)).status).toBe(404)
 expect((await detail(params,owner,'invalid')).status).toBe(401)
 expect((await detail(params,owner,b.hostToken)).status).toBe(403)
 const unbound=await b.fetch(new Request(b.url+'/api/tool-detail?tool=annotate_chat&ids=one&pane='+owner.pane,{headers:{authorization:'Bearer '+b.token}}))
 expect(unbound.status).toBe(403)
})

test('tool detail only permits legacy worker access from the matching unmanaged pane',async()=>{
 const {b,owner,attach,detail}=await toolDetailBroker()
 const read=(worker_id:string,dispatch_id:string,pane:string,token=b.token)=>{
  const query=new URLSearchParams({tool:'send_to_worker',worker_id,dispatch_id,pane})
  return b.fetch(new Request(b.url+'/api/tool-detail?'+query,{headers:{authorization:'Bearer '+token}}))
 }
 const worker=b.store.createWorker({task:'Legacy task',pane:'legacy',cwd:process.cwd()})
 const token=crypto.randomUUID()
 const dispatch=b.store.createDispatch({workerId:worker.id,task:worker.task,token})
 expect(await (await read(worker.id,dispatch.id,worker.pane)).json()).toEqual({task:worker.task})
 expect((await read(worker.id,dispatch.id,'different')).status).toBe(404)
 expect((await read(worker.id,dispatch.id,worker.pane,token)).status).toBe(403)
 const replacement=attach(worker.pane,'new-session')
 const params={tool:'send_to_worker',worker_id:worker.id,dispatch_id:dispatch.id}
 expect([403,404]).toContain((await detail(params,replacement)).status)
 expect((await read(worker.id,dispatch.id,worker.pane)).status).toBe(403)
 const managed=await b.delegate({task:'Private task'},owner)
 expect(b.sessions.detach(owner)).toBe(true)
 expect((await read(managed.worker_id,managed.dispatch_id,owner.pane)).status).toBe(404)
})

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
test.each(['wake_delivered','wake_failed'] as const)('%s retries succeed only for the active owner and same outcome',async kind=>{
 const {b,owner,viewer,peer}=await toolDetailBroker()
 const wake=(binding:CoordinatorBinding)=>b.store.wake({coordinatorId:binding.id,pane:binding.pane,windowKey:binding.windowKey,kind:'wake_coordinator',text:'Result'})
 const first=wake(owner),second=wake(owner),foreign=wake(peer)
 const post=async(binding:CoordinatorBinding,ids:string[],event=kind)=>{
  const response=await b.fetch(new Request(b.url+'/window/event',{method:'POST',headers:{authorization:'Bearer '+b.hostToken},
   body:JSON.stringify({kind:event,windowKey:binding.windowKey,ev:{wake_ids:ids,pane:binding.pane,coordinatorId:binding.id,generation:binding.generation}})}))
  expect(response.status).toBe(200)
  return response.json()
 }
 expect(await post(owner,[first.id])).toEqual({ok:true})
 const receipt=()=>b.store.db.query('SELECT status,deliveredAt FROM wakes WHERE id=?').get(first.id)
 const original=receipt()
 expect(original).toMatchObject({status:kind==='wake_delivered'?'delivered':'cancelled',deliveredAt:expect.any(Number)})
 expect(await post(owner,[first.id])).toEqual({ok:true})
 expect(await post(owner,[first.id],kind==='wake_delivered'?'wake_failed':'wake_delivered')).toEqual({ok:false})
 expect(await post({...owner,generation:owner.generation-1},[first.id])).toEqual({ok:false})
 expect(await post({...owner,windowKey:'elsewhere'},[first.id])).toEqual({ok:false})
 expect(await post(viewer,[first.id])).toEqual({ok:false})
 expect(await post(peer,[first.id])).toEqual({ok:false})
 expect(await post(owner,[second.id,foreign.id])).toEqual({ok:false,acknowledged:[second.id]})
 expect(b.store.pendingWake(second.id)).toBeUndefined()
 expect(b.store.pendingWake(foreign.id)).toBeDefined()
 expect(await post(owner,[first.id,second.id])).toEqual({ok:true})
 expect(await post(owner,[first.id,second.id])).toEqual({ok:true})
 expect(b.store.pendingWake(second.id)).toBeUndefined()
 expect(receipt()).toEqual(original)
})

test.each(['wake_delivered','wake_failed'] as const)('%s commits every matching ID around a conflicting receipt',async kind=>{
 const {b,owner}=await toolDetailBroker()
 const wake=()=>b.store.wake({coordinatorId:owner.id,pane:owner.pane,windowKey:owner.windowKey,kind:'wake_coordinator',text:'Result'}).id
 const valid=b.store.db.transaction(()=>Array.from({length:514},wake))()
 const conflict=wake(),target=kind==='wake_delivered'?'delivered':'cancelled'
 const opposite=target==='delivered'?'cancelled':'delivered'
 b.store.markWakeForCoordinator(owner.id,valid[0],target)
 b.store.markWakeForCoordinator(owner.id,conflict,opposite)
 const event={kind,windowKey:owner.windowKey,ev:{pane:owner.pane,coordinatorId:owner.id,generation:owner.generation,
  wake_ids:[...valid.slice(0,257),conflict,...valid.slice(257)]}}
 const post=async()=>await (await b.fetch(new Request(b.url+'/window/event',{method:'POST',
  headers:{authorization:'Bearer '+b.hostToken},body:JSON.stringify(event)}))).json()
 expect(await post()).toEqual({ok:false,acknowledged:valid})
 expect(b.store.pendingWakesForCoordinator(owner.id)).toEqual([])
 expect(b.store.db.query('SELECT status FROM wakes WHERE id=?').get(conflict)).toEqual({status:opposite})
 expect(await post()).toEqual({ok:false,acknowledged:valid})
 expect(b.windowEvent(event)).toBe(true)
 expect(b.windowEvent({...event,ev:{...event.ev,wake_ids:[conflict]}})).toBe(false)
})

test.each(['wake_delivered','wake_failed'] as const)('%s accepts the legacy fallback recipient for the original pane only',async kind=>{
 const b=await setup()
 const received:string[]=[]
 b.winSubs.set('fallback',new Set([event=>received.push(event.wake.id)]))
 const create=()=>b.store.wake({pane:'legacy',windowKey:'gone',kind:'wake_coordinator',text:'Result'})
 const wake=b.routeWake(create())
 expect(received).toEqual([wake.id])
 const ack=(windowKey:string,pane?:string,id=wake.id)=>b.windowEvent({kind,windowKey,ev:{pane,wake_ids:[id]}})
 b.winSubs.set('late',new Set([()=>{}]))
 expect(ack('late','legacy')).toBe(false)
 expect(ack('fallback','other')).toBe(false)
 expect(ack('fallback')).toBe(false)
 expect(ack('fallback','legacy',b.routeWake(create(),'owner').id)).toBe(false)
 expect(b.store.pendingWake(wake.id)).toBeDefined()
 expect(ack('fallback','legacy')).toBe(true)
 expect(b.store.pendingWake(wake.id)).toBeUndefined()
 expect(ack('fallback','legacy')).toBe(true)
 b.winSubs.set('gone',new Set([()=>{}]))
 const exact=b.routeWake(create())
 expect(ack('fallback','legacy',exact.id)).toBe(false)
 expect(ack('gone','legacy',exact.id)).toBe(true)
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
 expect(page).toMatchObject({total_bytes:9000,has_more_output:true,has_more:false})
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
test('report_done cancels an unanswered permission, retracts its wake and still delivers the worker result',async()=>{
 const b=await setup()
 const worker=b.store.createWorker({task:'Change settings',pane:'p',windowKey:'p',cwd:'.',status:'running'})
 const dispatch=b.store.createDispatch({workerId:worker.id,task:worker.task})
 const answer=b.permission(worker,dispatch,{params:{toolCall:{title:'Write file'},options:[{optionId:'allow',name:'Allow',kind:'allow_once'}]}})
 const [question]=b.store.pendingQuestionsForWorker(worker.id)
 const [notice]=b.store.pendingWakesForQuestion(worker.id,question.id)
 expect(question.kind).toBe('permission')
 expect(b.store.getQuestion(question.id)?.status).toBe('pending')
 const receipt=b.reportDone(worker.id,dispatch.id,{outcome:'done',subject:'Done',summary:'Finished without approval'}) as any
 expect(receipt.ok).toBe(true)
 expect(await answer).toEqual({outcome:{outcome:'cancelled'}})
 expect(b.store.getQuestion(question.id)?.status).toBe('cancelled')
 expect(b.store.db.query('SELECT status FROM wakes WHERE id=?').get(notice.id)).toEqual({status:'cancelled'})
 expect(b.replyToWorker(question.id,'allow')).toMatchObject({ok:false})
 expect(b.store.dispatch(dispatch.id)?.status).toBe('done')
 const wakes=b.store.pendingWakesForWorker(worker.id)
 expect(wakes).toHaveLength(1)
 expect(wakes[0]).toMatchObject({kind:'wake_coordinator',dispatchId:dispatch.id})
 expect(wakes[0].text).toContain('Finished without approval')
})
test('report_done keeps a durable worker question pending and answerable',async()=>{
 const b=await setup()
 const worker=b.store.createWorker({task:'Ask',pane:'p',windowKey:'p',cwd:'.',status:'running'})
 const dispatch=b.store.createDispatch({workerId:worker.id,task:worker.task})
 const pending=b.askCoordinator(worker.id,dispatch.id,'Which branch?',['main','topic'],'question')
 const [question]=b.store.pendingQuestionsForWorker(worker.id)
 const [notice]=b.store.pendingWakesForQuestion(worker.id,question.id)
 const receipt=b.reportDone(worker.id,dispatch.id,{outcome:'done',subject:'Done',summary:'Result'}) as any
 expect(receipt.ok).toBe(true)
 expect(b.store.getQuestion(question.id)?.status).toBe('pending')
 expect(b.store.pendingWakesForQuestion(worker.id,question.id).map(wake=>wake.id)).toEqual([notice.id])
 expect(await Promise.race([pending,Promise.resolve('unsettled')])).toBe('unsettled')
 expect(b.replyToWorker(question.id,'topic')).toEqual({ok:true})
 expect(await pending).toBe('topic')
 expect(b.store.getQuestion(question.id)?.status).toBe('answered')
 expect(b.store.db.query('SELECT status FROM wakes WHERE id=?').get(notice.id)).toEqual({status:'delivered'})
})
test('a stale dispatch settlement cannot cancel a replacement dispatch permission',async()=>{
 const b=await setup()
 const worker=b.store.createWorker({task:'Replace',pane:'p',windowKey:'p',cwd:'.',status:'running'})
 const stale=b.store.createDispatch({workerId:worker.id,task:'old turn'})
 const staleAnswer=b.permission(worker,stale,{params:{toolCall:{title:'Old tool'},options:[{optionId:'allow',name:'Allow',kind:'allow_once'}]}})
 const replacement=b.store.createDispatch({workerId:worker.id,task:'new turn'})
 const liveAnswer=b.permission(worker,replacement,{params:{toolCall:{title:'New tool'},options:[{optionId:'allow',name:'Allow',kind:'allow_once'}]}})
 const [staleQuestion,liveQuestion]=b.store.pendingQuestionsForWorker(worker.id)
 expect(staleQuestion.dispatchId).toBe(stale.id)
 expect(liveQuestion.dispatchId).toBe(replacement.id)
 b.finish(worker.id,stale.id,'done',{summary:'stale result'},'stale result wake')
 expect(await staleAnswer).toEqual({outcome:{outcome:'cancelled'}})
 expect(b.store.getQuestion(staleQuestion.id)?.status).toBe('cancelled')
 expect(b.store.getQuestion(liveQuestion.id)?.status).toBe('pending')
 expect(b.replyToWorker(liveQuestion.id,'allow')).toEqual({ok:true})
 expect(await liveAnswer).toEqual({outcome:{outcome:'selected',optionId:'allow'}})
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

test('permission wakes keep the full question evidence while regular questions stay bounded',async()=>{
 const b=await setup()
 const worker=b.store.createWorker({task:'Ask',pane:'p',windowKey:'p',cwd:'.',status:'running'})
 const dispatch=b.store.createDispatch({workerId:worker.id,task:worker.task})
 const approvalText='Approve the deploy?\n'+'x'.repeat(700)
 const approval=b.askCoordinator(worker.id,dispatch.id,approvalText,['Allow','Deny'],'permission')
 const [question]=b.store.pendingQuestionsForWorker(worker.id)
 const [approvalWake]=b.store.pendingWakesForQuestion(worker.id,question.id)
 expect(approvalWake.text).toContain(approvalText)
 expect(b.replyToWorker(question.id,'Deny')).toEqual({ok:true})
 expect(await approval).toBe('Deny')
 const regular='y'.repeat(700)
 const answer=b.askCoordinator(worker.id,dispatch.id,regular,['main'],'question')
 const next=b.store.pendingQuestionsForWorker(worker.id).find(item=>item.question===regular)!
 const [regularWake]=b.store.pendingWakesForQuestion(worker.id,next.id)
 expect(regularWake.text).toContain('y'.repeat(500))
 expect(regularWake.text).not.toContain('y'.repeat(501))
 expect(b.replyToWorker(next.id,'main')).toEqual({ok:true})
 expect(await answer).toBe('main')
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

function seedHistory(store:Store,workerId:string,entries=150){
 const dispatchId='dispatch-'+workerId
 store.db.transaction(()=>{
  for(let i=0;i<entries;i++)store.transcript({workerId,dispatchId,kind:'message',text:String(i),createdAt:i})
  for(let i=0;i<40;i++)store.addTool({workerId,dispatchId,label:String(i),state:'ok',t0:i})
 })()
}

test('dismissing the oldest of 41 settled workers leaves the most recent 40 protected',async()=>{
 const b=await capturingBroker(new Map())
 const {store}=b
 for(let i=0;i<=40;i++)store.createWorker({id:'w'+i,task:'Check',pane:'p',cwd:process.cwd(),status:'done',
  createdAt:0,settledAt:i+1,updatedAt:i+1})
 seedHistory(store,'w0')
 seedHistory(store,'w1')
 expect(b.dismissWorker('w0').ok).toBe(true)
 expect(store.worker('w0')!.updatedAt).toBeGreaterThan(store.worker('w1')!.updatedAt)
 expect(store.pruneWorkerHistory()).toBe(false)
 expect(store.transcriptFor('w0')).toHaveLength(128)
 expect(store.tools('w0',100)).toHaveLength(32)
 expect(store.transcriptFor('w1')).toHaveLength(150)
 expect(store.tools('w1',100)).toHaveLength(40)
})

test('steady-state pruning skips 50k checked histories and reopening resets the marker',()=>{
 const store=new Store()
 try{
  store.db.exec(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<50000)
   INSERT INTO workers(id,status,createdAt) SELECT 'w'||i,'done',i FROM ids`)
  const marker=(id:string)=>store.db.query<{pruned:number},[string]>('SELECT pruned FROM workers WHERE id=?').get(id)!.pruned
  const first=store.createDispatch({workerId:'w1',task:'First',status:'done'})
  seedHistory(store,'w1')
  let batches=0
  while(store.pruneWorkerHistory())if(++batches>500)throw new Error('Pruning did not drain')
  expect(store.db.query('SELECT COUNT(*) AS n FROM workers WHERE pruned=1').get()).toEqual({n:49960})
  expect(marker('w49960')).toBe(1)
  expect(marker('w49961')).toBe(0)
  const before=store.db.query('SELECT total_changes() AS n').get()
  const start=performance.now()
  for(let i=0;i<100;i++)expect(store.pruneWorkerHistory()).toBe(false)
  expect((performance.now()-start)/100).toBeLessThan(5)
  expect(store.db.query('SELECT total_changes() AS n').get()).toEqual(before)
  const next=store.createDispatch({workerId:'w1',task:'Follow up',followUpOf:first.id})
  expect(marker('w1')).toBe(0)
  store.updateWorker('w2',{status:'queued'})
  expect(marker('w2')).toBe(0)
  store.transcript({workerId:'w1',dispatchId:next.id,kind:'message',text:'New result',createdAt:1})
  expect(store.pruneWorkerHistory()).toBe(false)
  expect(store.transcriptFor('w1')).toHaveLength(129)
  store.finishDispatch(next.id,'done')
  store.updateWorker('w1',{status:'done',settledAt:2})
  expect(store.pruneWorkerHistory()).toBe(false)
  expect(marker('w1')).toBe(1)
  expect(store.transcriptFor('w1')).toHaveLength(128)
  expect(store.transcriptFor('w1').at(-1)?.text).toBe('New result')
 }finally{store.close()}
})

test('history pruning keeps active and recent workers intact and preserves durable records',async()=>{
 const b=await capturingBroker(new Map())
 const store=b.store
 const defaults={task:'Audit',pane:'p',cwd:process.cwd(),summary:'Work saved',createdAt:0}
 for(const status of ['done','failed','stopped','queued','running'] as const){
  store.createWorker({...defaults,id:status,status,toolCount:40})
  seedHistory(store,status)
 }
 for(const id of ['pending','background','dispatch']){
  store.createWorker({...defaults,id,status:'done'})
  seedHistory(store,id)
 }
 store.question({workerId:'pending',dispatchId:'dispatch-pending',question:'Continue?'})
 store.createDispatch({workerId:'dispatch',task:'In progress'})
 for(let i=40;i>0;i--)store.createWorker({...defaults,status:'done',settledAt:i,id:'recent-'+i})
 seedHistory(store,'recent-1')
 store.createHandoff({id:'history',sourcePane:'p',sourceWindowKey:'win',targetAgent:'claude',placement:'split',cwd:process.cwd(),
  transcriptPath:'history',turnsIncluded:1,turnsOmitted:0,totalTurns:1,workersTransferred:['done'],createdAt:1})
 store.createPeerMessage({id:'message',threadId:'thread',hop:1,fromCoordinatorId:'a',toCoordinatorId:'b',body:'Audit ready',createdAt:1})
 store.saveAnnotations('a','p',[{id:'annotation',quote:'Check',badge:'Audit',note:'Saved',look:'highlight',tone:'info'}])
 const workers=store.workers()
 expect(store.pruneWorkerHistory(new Set(['background']))).toBe(false)
 for(const id of ['done','failed','stopped']){
  const entries=store.transcriptFor(id),tools=store.tools(id,100)
  expect(entries).toHaveLength(128)
  expect(entries[0].text).toBe('22')
  expect(entries.at(-1)?.text).toBe('149')
  expect(tools).toHaveLength(32)
  expect(tools[0].label).toBe('39')
  expect(tools.at(-1)?.label).toBe('8')
 }
 for(const id of ['queued','running','dispatch','pending','background','recent-1']){
  expect(store.transcriptFor(id)).toHaveLength(150)
  expect(store.tools(id,100)).toHaveLength(40)
 }
 expect(store.workers()).toEqual(workers)
 expect(store.handoff('history')?.workersTransferred).toEqual(['done'])
 expect(store.peerMessage('message')?.body).toBe('Audit ready')
 expect(store.annotationsByIds(['annotation'])[0].note).toBe('Saved')
})

test('broker drains large history in bounded batches at startup and prunes after settlement',async()=>{
 dir=mkdtempSync(join(tmpdir(),'orch-history-'))
 const store=new Store()
 broker=new Broker({dataDir:dir,runtimeFactory:()=>new ManualRuntime()},store)
 for(let i=0;i<=40;i++)store.createWorker({task:'Check',pane:'p',cwd:process.cwd(),id:'w'+i,status:'done',settledAt:i})
 seedHistory(store,'w0',2500)
 seedHistory(store,'w1')
 const b=await broker.start()
 expect(store.transcriptFor('w0')).toHaveLength(2500-2048)
 await until(()=>store.tools('w0',100).length===32?true:undefined)
 expect(store.transcriptFor('w0')).toHaveLength(128)
 expect(store.transcriptFor('w1')).toHaveLength(150)
 const next=await b.delegate({task:'More',pane:'p'})
 b.finish(next.worker_id,next.dispatch_id,'done',{summary:'Done'})
 await until(()=>store.transcriptFor('w1').length===128?true:undefined)
 expect(store.tools('w1',100)).toHaveLength(32)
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

async function ompToolDetailBroker(){
 const b=await capturingBroker(new Map())
 const attach=(pane:string,sessionId:string,provider='omp')=>b.attachCoordinator({pane,sessionId,windowKey:'win',connection:crypto.randomUUID(),provider})
 const owner=attach('omp','session'),viewer=attach('viewer','session'),other=attach('other','other-session')
 const headers=(binding:CoordinatorBinding)=>({authorization:'Bearer '+b.token,'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation)})
 const publish=(input:object,binding:CoordinatorBinding=owner,token=b.token)=>b.fetch(new Request(b.url+'/api/tool-detail',{
  method:'POST',headers:{...headers(binding),authorization:'Bearer '+token},body:JSON.stringify(input),
 }))
 const get=(params:Record<string,string>,binding:CoordinatorBinding=owner,token=b.token)=>b.fetch(new Request(b.url+'/api/tool-detail?'+new URLSearchParams(params),{
  headers:{...headers(binding),authorization:'Bearer '+token},
 }))
 const detail=(id:string,name:string,binding:CoordinatorBinding=owner,token=b.token)=>get({tool:'omp',id,name},binding,token)
 return {b,owner,viewer,other,attach,headers,publish,get,detail}
}

test('omp tool detail publishes only from a live writable native omp binding and scopes reads to the same coordinator',async()=>{
 const {b,owner,viewer,other,attach,headers,publish,get,detail}=await ompToolDetailBroker()
 const args={worker_id:'w_1',view:'full'},result={output:'full worker output'}
 expect(await (await publish({tool:'omp',id:'call_1',name:'read_worker',args,result})).json()).toEqual({ok:true})
 expect(viewer.readOnly).toBe(true)
 for(const binding of [owner,viewer]){
  const response=await detail('call_1','read_worker',binding)
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({args,result})
 }
 expect((await detail('call_1','read_worker',other)).status).toBe(404)
 expect((await detail('call_1','read_worker',{...owner,generation:owner.generation+1})).status).toBe(409)
 expect((await get({tool:'omp',id:'call_1',name:'read_worker',pane:'elsewhere'})).status).toBe(403)
 expect((await detail('call_1','send_to_worker')).status).toBe(404)
 expect((await detail('call_1','not_a_tool')).status).toBe(400)
 expect((await detail('call_1','read_worker',owner,b.hostToken)).status).toBe(403)
 const unbound=await b.fetch(new Request(b.url+'/api/tool-detail?'+new URLSearchParams({tool:'omp',id:'call_1',name:'read_worker'}),{headers:{authorization:'Bearer '+b.token}}))
 expect(unbound.status).toBe(403)
 const codex=attach('codex','session','codex')
 expect((await publish({tool:'omp',id:'call_codex',name:'read_worker',args,result},codex)).status).toBe(403)
 expect((await detail('call_1','read_worker',codex)).status).toBe(403)
 expect((await publish({tool:'omp',id:'call_viewer',name:'read_worker',args,result},viewer)).status).toBe(403)
 const worker=b.store.createWorker({task:'Task',coordinatorId:owner.id,pane:owner.pane,cwd:process.cwd()})
 const token=crypto.randomUUID()
 b.store.createDispatch({workerId:worker.id,task:worker.task,token})
 expect((await publish({tool:'omp',id:'call_worker',name:'read_worker',args,result},owner,token)).status).toBe(403)
 expect((await detail('call_1','read_worker',owner,token)).status).toBe(403)
 expect((await b.fetch(new Request(b.url+'/api/tool-detail',{method:'POST',headers:{authorization:'Bearer '+b.token},body:JSON.stringify({tool:'omp',id:'call_absent',name:'read_worker',args,result})}))).status).toBe(403)
})

test('omp tool detail validates tool names, ids, args and results',async()=>{
 const {b,owner,attach,publish,detail}=await ompToolDetailBroker()
 const valid={tool:'omp',id:'call_1',name:'list_agents',args:{refresh:true},result:{agents:[]}}
 const names=['list_agents','delegate_task','send_to_worker','reply_to_worker','read_worker','stop_worker','handoff_session','read_handoff','render_widget','message_session','annotate_chat','list_hosts','remote_exec','remote_job','remote_transfer']
 for(const name of names){
  const input={...valid,id:'call_'+name,name}
  expect((await publish(input)).status).toBe(200)
  expect(await (await detail(input.id,name)).json()).toEqual({args:valid.args,result:valid.result})
 }
 for(const input of [
  {...valid,tool:'message_session'},{...valid,tool:'omp',name:'report_done'},{...valid,name:''},{...valid,name:5},
  {...valid,id:''},{...valid,id:'has space'},{...valid,id:'tab\tid'},{...valid,id:'x'.repeat(257)},{...valid,id:5},
  {...valid,args:undefined},{...valid,args:null},{...valid,args:[]},{...valid,args:'text'},
  {...valid,result:undefined},{...valid,result:null},{...valid,result:[]},{...valid,result:7},
 ])expect((await publish(input)).status).toBe(400)
 const queries:Record<string,string>[]=[{},{tool:'omp'},{tool:'omp',id:'call_1'},{tool:'omp',name:'list_agents'},{tool:'omp',id:'has space',name:'list_agents'},{tool:'omp',id:'call_1',name:'report_done'}]
 for(const query of queries)
  expect((await b.fetch(new Request(b.url+'/api/tool-detail?'+new URLSearchParams(query),{headers:{authorization:'Bearer '+b.token,'x-tern-pane':owner.pane,'x-tern-connection':owner.connection,'x-tern-generation':String(owner.generation)}}))).status).toBe(400)
 const provisional=attach('prov','')
 expect(provisional.sessionId).toBeUndefined()
 expect((await publish(valid,provisional)).status).toBe(403)
 expect((await detail('call_list_agents','list_agents',provisional)).status).toBe(403)
})

test('omp tool detail rejects stale bindings and survives same-session rebind only',async()=>{
 const {b,owner,attach,publish,detail}=await ompToolDetailBroker()
 const args={worker_id:'w_1'},result={output:'details'}
 const input={tool:'omp',id:'call_1',name:'read_worker',args,result}
 expect((await publish(input)).status).toBe(200)
 expect(b.sessions.detach({pane:owner.pane,connection:owner.connection,generation:owner.generation})).toBe(true)
 expect((await detail('call_1','read_worker')).status).toBe(409)
 expect((await publish(input)).status).toBe(409)
 const rebound=attach(owner.pane,'session')
 expect(rebound.id).toBe(owner.id)
 expect(rebound.generation).not.toBe(owner.generation)
 expect((await detail('call_1','read_worker',{...rebound,generation:rebound.generation+1})).status).toBe(409)
 expect(await (await detail('call_1','read_worker',rebound)).json()).toEqual({args,result})
 expect((await publish({...input,id:'call_2'},rebound)).status).toBe(200)
 expect((await detail('call_2','read_worker',rebound)).status).toBe(200)
 expect(b.sessions.detach({pane:rebound.pane,connection:rebound.connection,generation:rebound.generation})).toBe(true)
 const replacement=attach(owner.pane,'different-session')
 expect(replacement.id).not.toBe(owner.id)
 expect((await detail('call_1','read_worker',replacement)).status).toBe(404)
 expect((await detail('call_2','read_worker',replacement)).status).toBe(404)
 expect((await publish({...input,id:'call_3'},replacement)).status).toBe(200)
 expect((await detail('call_3','read_worker',replacement)).status).toBe(200)
 expect((await detail('call_3','read_worker',owner)).status).toBe(409)
})

test('omp tool detail store enforces byte and count limits and clears on shutdown',async()=>{
 const one={args:{v:'x'},result:{v:'y'}}
 const bytes=Buffer.byteLength(JSON.stringify(one))
 const counted=new OmpToolDetails(1_000_000,2)
 expect(counted.put('c1','a','list_agents',one.args,one.result)).toBe(true)
 expect(counted.put('c1','b','list_agents',one.args,one.result)).toBe(true)
 expect(counted.put('c2','a','list_agents',one.args,one.result)).toBe(true)
 expect(counted.get('c1','a','list_agents')).toBeUndefined()
 expect(counted.get('c1','b','list_agents')).toEqual(one)
 expect(counted.get('c2','a','list_agents')).toEqual(one)
 const store=new OmpToolDetails(bytes*2,10)
 expect(store.put('c1','a','list_agents',one.args,one.result)).toBe(true)
 expect(store.put('c1','b','list_agents',one.args,one.result)).toBe(true)
 expect(store.put('c2','a','list_agents',one.args,one.result)).toBe(true)
 expect(store.get('c1','a','list_agents')).toBeUndefined()
 expect(store.get('c1','b','list_agents')).toEqual(one)
 expect(store.get('c2','a','list_agents')).toEqual(one)
 expect(store.get('c2','a','delegate_task')).toBeUndefined()
 store.put('c1','b','list_agents',one.args,one.result)
 store.put('c1','c','list_agents',one.args,one.result)
 expect(store.get('c2','a','list_agents')).toBeUndefined()
 expect(store.get('c1','b','list_agents')).toEqual(one)
 expect(store.get('c1','c','list_agents')).toEqual(one)
 const small=new OmpToolDetails(30,10)
 expect(small.put('c','big','list_agents',{v:'x'.repeat(20)},{})).toBe(false)
 expect(small.get('c','big','list_agents')).toBeUndefined()
 expect(small.put('c','ok','list_agents',{}, {})).toBe(true)
 expect(small.get('c','ok','list_agents')).toEqual({args:{},result:{}})
 store.clear()
 expect(store.get('c1','b','list_agents')).toBeUndefined()
 expect(store.get('c1','c','list_agents')).toBeUndefined()
 const b=await capturingBroker(new Map())
 const binding=b.attachCoordinator({pane:'omp',windowKey:'win',provider:'omp',connection:crypto.randomUUID(),sessionId:'session'})
 const request=(method:string,body?:object)=>b.fetch(new Request(b.url+'/api/tool-detail',{
  method,headers:{authorization:'Bearer '+b.token,'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation)},
  body:body&&JSON.stringify(body),
 }))
 expect((await request('POST',{tool:'omp',id:'call_1',name:'read_worker',args:{worker_id:'w'},result:{output:'x'}})).status).toBe(200)
 await b.stop()
 const reopened=await capturingBroker(new Map())
 const rebind=reopened.attachCoordinator({pane:'omp',windowKey:'win',provider:'omp',connection:crypto.randomUUID(),sessionId:'session'})
 expect(rebind.id).toBe(binding.id)
 const response=await reopened.fetch(new Request(reopened.url+'/api/tool-detail?'+new URLSearchParams({tool:'omp',id:'call_1',name:'read_worker'}),{
  headers:{authorization:'Bearer '+reopened.token,'x-tern-pane':rebind.pane,'x-tern-connection':rebind.connection,'x-tern-generation':String(rebind.generation)},
 }))
 expect(response.status).toBe(404)
})

test('handoff options and worker defaults scope efforts to the selected model and validate explicit choices',async()=>{
 dir=mkdtempSync(join(tmpdir(),'orch-br-'))
 const b=broker=new Broker({dataDir:dir,quietGraceMs:5,agentOverrides:[
  {id:'agy',name:'agy',source:'custom',ready:true,command:process.execPath,args:['-e','process.exit(0)']},
  {id:'other',name:'other',source:'custom',ready:true,command:process.execPath,args:['-e','process.exit(0)']},
 ],runtimeFactory:factory()})
 await b.start()
 b.catalog({agentId:'agy',models:[
  {id:'neon',name:'Neon',efforts:['xhigh']},
  {id:'carbon',name:'Carbon',efforts:['high']},
  {id:'orchestrator',name:'Orchestrator',efforts:[]},
  {id:'legacy',name:'Legacy'},
 ],efforts:['low','medium','high','xhigh'],modes:[],capabilities:{},updatedAt:1})
 b.catalog({agentId:'other',models:[{id:'plain'}],efforts:['low','high'],modes:[],capabilities:{},updatedAt:1})
 const owner=b.attachCoordinator({pane:'pane',connection:'conn',provider:'codex',sessionId:'s',cwd:dir,windowKey:'win'})
 const headers={authorization:`Bearer ${b.hostToken}`,'x-tern-widget':'1','x-tern-pane':'pane','x-tern-generation':String(owner.generation)}
 const options=async(agent:string,defaults=false)=>{
  const query=`?agent=${agent}&window_key=win${defaults?'&defaults=1':''}`
  return (await b.fetch(new Request(`${b.url}/api/handoff/options${query}`,{headers}))).json()
 }
 const expectedModels=[
  {id:'neon',name:'Neon',efforts:['xhigh']},
  {id:'carbon',name:'Carbon',efforts:['high']},
  {id:'orchestrator',name:'Orchestrator',efforts:[]},
  {id:'legacy',name:'Legacy'},
 ]
 for(const defaults of [false,true]){
  const agy=await options('agy',defaults)
  expect(agy.models).toEqual(expectedModels)
  expect(agy.efforts).toEqual(['low','medium','high','xhigh'])
  expect(agy.recent_models).toEqual([
   {agent:'agy',model:'neon',name:'Neon',efforts:['xhigh']},
   {agent:'agy',model:'carbon',name:'Carbon',efforts:['high']},
   {agent:'agy',model:'orchestrator',name:'Orchestrator',efforts:[]},
   {agent:'agy',model:'legacy',name:'Legacy'},
  ])
 }
 const other=await options('other')
 expect(other.models).toEqual([{id:'plain'}])
 expect(other.efforts).toEqual(['low','high'])
 const setDefaults=(selection:object)=>b.fetch(new Request(`${b.url}/api/worker-defaults`,{
  method:'POST',headers,body:JSON.stringify({pane:'pane',window_key:'win',...selection}),
 }))
 expect((await setDefaults({agent:'agy',model:'neon',effort:'xhigh'})).status).toBe(200)
 expect((await setDefaults({agent:'agy',model:'carbon',effort:'high'})).status).toBe(200)
 expect((await setDefaults({agent:'agy',model:'carbon',effort:'xhigh'})).status).toBe(400)
 expect((await setDefaults({agent:'agy',model:'orchestrator'})).status).toBe(200)
 expect((await setDefaults({agent:'agy',model:'orchestrator',effort:'high'})).status).toBe(400)
 expect((await setDefaults({agent:'agy',model:'legacy',effort:'low'})).status).toBe(200)
 expect((await setDefaults({agent:'agy',model:'legacy',effort:'unknown'})).status).toBe(400)
 expect((await setDefaults({agent:'agy',model:'missing'})).status).toBe(400)
 expect((await setDefaults({agent:'other',model:'plain',effort:'low'})).status).toBe(200)
 expect((await setDefaults({agent:'other',model:'plain',effort:'xhigh'})).status).toBe(400)
 const handoff=(input:HandoffInput)=>b.handoffSession({cwd:dir,transcript:[{role:'user',text:'Continue'}],...input},owner)
 await expect(handoff({agent:'agy',model:'carbon',effort:'xhigh'})).rejects.toThrow('Effort "xhigh" is not available for model "carbon" on agent "agy".')
 await expect(handoff({agent:'agy',model:'orchestrator',effort:'high'})).rejects.toThrow('Effort "high" is not available for model "orchestrator" on agent "agy".')
 expect(await handoff({agent:'agy',model:'neon',effort:'xhigh'})).toMatchObject({agent:'agy',model:'neon',effort:'xhigh',launched:false})
 expect(await handoff({agent:'agy',model:'orchestrator'})).toMatchObject({agent:'agy',model:'orchestrator',launched:false})
 expect((await handoff({agent:'agy',model:'orchestrator'})).effort).toBeUndefined()
 expect(await handoff({agent:'agy',model:'custom-model',effort:'xhigh'})).toMatchObject({agent:'agy',model:'custom-model',effort:'xhigh'})
 expect(await handoff({agent:'other',model:'plain',effort:'xhigh'})).toMatchObject({agent:'other',model:'plain',effort:'xhigh'})
})
