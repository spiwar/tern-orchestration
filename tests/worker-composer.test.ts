import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {AcpWorkerRuntime} from '../src/acp-runtime'
import {Broker} from '../src/broker'
import {Store} from '../src/db'
import {apc,TspProxy,type TspEvents} from '../src/tsp-proxy'
import type {CoordinatorBinding,DispatchRecord,TrayWorkerSnapshot,WorkerView} from '../src/types'
import {WorkerComposer,deliveryNotice} from '../src/worker-composer'
import {WorkerQuestion,questionFields} from '../src/worker-questions'

let dir:string|undefined,broker:Broker|undefined
afterEach(async()=>{
 try{await broker?.stop()}finally{
  if(dir)rmSync(dir,{recursive:true,force:true})
  dir=undefined;broker=undefined
 }
})
const temp=()=>dir=mkdtempSync(join(tmpdir(),'orch-composer-'))
const key=(p:TspProxy,text:string)=>p.input(Buffer.from(text))
const event=(p:TspProxy,data:object)=>key(p,apc('e',{sf:'acp',...data}))
const worker=(id:string):TrayWorkerSnapshot=>({id,name:id,agent:'codex',status:'running',elapsedMs:0,toolCount:0,task:'task',filesModified:[],events:[]})
function proxy(events:Partial<TspEvents>={},omp=false){
 const frames:string[]=[]
 const p=new TspProxy({workers:()=>[worker('a'),worker('b')],action(){},...events},frame=>frames.push(frame))
 const sf=omp?'s:9':'acp'
 if(omp)p.output(Buffer.from(apc('o',{id:sf,mode:'inline',role:'omp.session',title:'omp'})))
 const composer=omp?{id:'dock/composer',k:'col',c:[{id:'dock/composer/0',k:'col',p:{role:'omp.editor'},c:[
  {id:'dock/composer/0/line',k:'row',p:{role:'omp.composer.line'},c:[{id:'dock/composer/0/line/input',k:'editor'}]},
  {id:'dock/composer/0/bar',k:'row',p:{role:'omp.composer.bar'}}
 ]}]}:{id:'dock.composer'}
 p.output(Buffer.from(apc('f',{sf,s:1,ops:[['add','main',sf,null,{id:'main',k:'col'}],['add','dock',sf,null,{id:'dock',k:'col'}],['add',composer.id,'dock',null,composer]]})))
 return {p,frames}
}

test('failed send restores its undo stack or appends safely after intervening typing',async()=>{
 const c=new WorkerComposer('a')
 c.key('one');c.key(' two')
 await c.send(c.text,()=>{throw Error('offline')})
 expect(c.notice?.error).toBe(true)
 expect(c.text).toBe('')
 c.recover(2)
 expect(c.text).toBe('one two')
 c.key('\x1a')
 expect(c.text).toBe('one')
 const gate=Promise.withResolvers<unknown>()
 let calls=0
 const pending=c.send(c.text,()=>{calls++;return gate.promise})
 c.key('fresh')
 gate.resolve({error:'worker stopped'})
 await pending
 expect(c.text).toBe('fresh')
 expect(c.notice?.text).toContain('worker stopped')
 c.recover(5)
 expect(c.text).toBe('fresh\none')
 c.key('\x1a')
 expect(c.text).toBe('fresh')
 expect(calls).toBe(1)
})

test('a delayed failed send stays with the original worker and never retries',async()=>{
 const gate=Promise.withResolvers<unknown>(),sent:string[]=[]
 const {p,frames}=proxy({sendWorker:(id,text)=>{sent.push(id+text);return gate.promise}})
 await p.openWorkerChat('a')
 key(p,'first\rnext')
 await p.openWorkerChat('b')
 key(p,'second')
 gate.resolve(undefined)
 await gate.promise
 expect(frames.at(-1)).not.toContain('unconfirmed')
 await p.openWorkerChat('a')
 expect(frames.at(-1)).toContain('Delivery unconfirmed')
 expect(frames.at(-1)).toContain('orch.worker_restore=a:1')
 p.dispatch('orch.worker_restore=a:1',{})
 expect(frames.at(-1)).toContain('next\\nfirst')
 expect(sent).toEqual(['afirst'])
})

test('delivery notices distinguish each broker outcome including steering fallback',async()=>{
 const deliveries=['started','interrupted','steered','adapter_started','queued','steer_fallback']
 const notices=deliveries.map(delivery=>deliveryNotice({delivery}).text)
 expect(new Set(notices).size).toBe(6)
 expect(deliveryNotice({delivery:'queued',steer_fallback:true}).text).toBe(notices[5])
 for(const delivery of deliveries){
  const {p,frames}=proxy({sendWorker:async()=>({delivery})})
  await p.openWorkerChat('a')
  key(p,'hello\r')
  await Promise.resolve()
  expect(frames.at(-1)).toContain(deliveryNotice({delivery}).text)
 }
})

test('running worker composer steers on Enter for non-native providers and keeps queue and interrupt explicit',async()=>{
 const w={...worker('a'),agent:'copilot',pendingSteer:{state:'waiting_for_tool' as const,tool:'Build'}}
 const sent:string[][]=[]
 const {p,frames}=proxy({workers:()=>[w],sendWorker:(id,text,mode)=>{
  sent.push([id,text,mode])
  return {delivery:'waiting_for_tool',waiting_tool:'Build'}
 }})
 await p.openWorkerChat(w.id)
 const menu=frames.join('')
 expect(menu).toContain('Waiting for Build…')
 expect(menu).toContain('Steer (Enter)')
 expect(menu).not.toContain('Steer after tool')
 expect(menu).not.toContain('orch.worker_steer_tool')
 expect(menu).toContain('Queue follow-up')
 expect(menu).toContain('orch.worker_queue=a')
 expect(menu).toContain('orch.worker_interrupt=a')
 key(p,'new task\r')
 await Promise.resolve()
 expect(sent).toEqual([['a','new task','steer']])
 expect(frames.at(-1)).toContain('Waiting for Build to finish before steering')
 key(p,'queued task')
 p.dispatch('orch.worker_queue=a',{})
 await Promise.resolve()
 expect(sent).toEqual([['a','new task','steer'],['a','queued task','queue']])
 key(p,'urgent')
 p.dispatch('orch.worker_interrupt=a',{})
 await Promise.resolve()
 expect(sent).toEqual([['a','new task','steer'],['a','queued task','queue'],['a','urgent','interrupt']])
})

test('history retains authored messages, scratch, multiline boundaries and incremental search',async()=>{
 const c=new WorkerComposer('a')
 for(const text of ['first note','second note','third'])await c.send(text,()=>({delivery:'queued'}))
 c.edit(0,0,'scratch\ntext')
 c.key('\x1b[A')
 expect(c.text).toBe('scratch\ntext')
 c.key('\x1b[A')
 expect(c.text).toBe('third')
 c.key('\x1b[A')
 expect(c.text).toBe('second note')
 c.key('\x1b[B');c.key('\x1b[B')
 expect(c.text).toBe('scratch\ntext')
 c.key('\x12');c.key('NOTE')
 expect(c.matches).toEqual(['second note','first note'])
 c.key('\x1b')
 expect(c.text).toBe('scratch\ntext')
 c.key('\x12');c.key('note');c.key('\x1b[B');c.key('\r')
 expect(c.text).toBe('first note')
 for(let i=0;i<105;i++)await c.send(String(i),()=>({delivery:'started'}))
 c.key('\x12')
 expect(c.matches).toHaveLength(100)
 expect(c.matches.at(-1)).toBe('5')
})

test('worker composer accepts keypad Enter and edits while ignoring functional keys, Meta chords and releases',()=>{
 const c=new WorkerComposer('a')
 c.key('draft')
 for(const code of [57344,57358,...Array.from({length:23},(_,i)=>57376+i),57427,57454]){
  expect(c.key('\x1b['+code+'u')).toBeUndefined()
 }
 for(const code of [48,57,57399,57408,13,57414,27,127]){
  for(const event of ['3','03','003'])expect(c.key('\x1b['+code+';1:'+event+'u')).toBeUndefined()
 }
 for(const key of ['\x1b[13;33u','\x1b[13;9u','\x1b[57414;9u','\x1b[97;33u','\x1b[97;9u','\x1b[27;3u','\x1b\x1b',
  '\x1b[27;3;27~','\x1b[27;1;57414~','\x1b[27;1;57454~','\x1b[13;1:3u','\x1b[57414;1:3u','\x1b[127;1:3u',
  '\x1b[97:65;1:3;97u','\x1b[13;28;13;0;256;1_','\x1b[8;14;8;0;256;1_'])expect(c.key(key)).toBeUndefined()
 expect(c.editor).toEqual({text:'draft',cursor:5})
 for(const key of ['\x1bOM','\x1b[57414u','\x1b[57414;1:1u','\x1b[13;28;0;1;256;1_'])expect(c.key(key)).toBe('send')
 for(const key of ['\x1b[57414;2u','\x1b[57414;3u','\x1b[57414;5u'])expect(c.key(key)).toBeUndefined()
 expect(c.text).toBe('draft\n\n\n')
 for(const key of ['\x1b[8u','\x1b[127u','\x1b[8;14;0;1;256;1_'])c.key(key)
 c.key('\x1b[57417u')
 c.key('\x1b[57399u')
 c.key('\x1b[57424u')
 c.key('\x1b[27;1;57455~')
 c.key('\x1b[27;1;63743~')
 c.key('\x1b[57504u')
 c.key('\ue000')
 expect(c.text).toBe('draf0t\ue06f\uf8ff\ue0a0\ue000')
})

test('Kitty associated text overrides shifted keys without turning text into actions',async()=>{
 const c=new WorkerComposer('a')
 c.key('\x1b[49;2;33u')
 c.key('\x1b[97;;233u')
 c.key('\x1b[101:69;2:1;101:769u')
 c.key('\x1b[57409;1;44u')
 expect(c.text).toBe('!\u00e9e\u0301,')
 for(const report of ['49;2:3;33','49;33;33','49;3;33','49;5;33','57376;1;33']){
  expect(c.key('\x1b['+report+'u')).toBeUndefined()
 }
 expect(c.text).toBe('!\u00e9e\u0301,')
 const sent:string[]=[]
 const {p}=proxy({sendWorker:(_,text)=>sent.push(text)})
 await p.openWorkerChat('a')
 for(const byte of Buffer.from('one\x1b[49;2;33u\r'))expect(p.input(Uint8Array.of(byte),true)).toHaveLength(0)
 expect(sent).toEqual(['one!'])
})

test('Kitty shifted, associated, keypad and malformed subparameters follow text semantics',()=>{
 const c=new WorkerComposer('a')
 for(const [key,want] of [
  ['\x1b[49;2u','!'],['\x1b[49:33;2u','!'],['\x1b[49:38;2u','&'],['\x1b[47;2u','?'],
  ['\x1b[97;2u','A'],['\x1b[97:65;2u','A'],['\x1b[65;2u','A'],['\x1b[65u','A'],
  ['\x1b[97;;233u','\u00e9'],['\x1b[233:201;2u','\u00c9'],['\x1b[233;2u','\u00c9'],
  ['\x1b[223;2u','\u00df'],['\x1b[1092;2u','\u0424'],
  ['\x1b[0;;65:66u','AB'],['\x1b[0;;228u','\u00e4'],['\x1b[0;;20320:22909u','\u4f60\u597d'],
  ['\x1b[57399u','0'],['\x1b[57399;2u','0'],['\x1b[57409u','.'],['\x1b[57409;2u','.'],
  ['\x1b[57415;2u','='],['\x1b[57416;2u',','],['\x1b[57409;1;44u',','],
  ['\x1b[97;1;104:105u','hi'],['\x1b[97;1;104::105u','hi'],['\x1b[97;1;55296u','a'],
  ['\x1b[97;1;13u','a'],['\x1b[97;1;27u','a'],['\x1b[97;1;1114112u','a'],
  ['\x1b[97;1;0u','a'],['\x1b[97;1;u','a'],['\x1b[97:55296;2u','A'],
  ['\x1b[49:27;2u','!'],['\x1b[49:127;2u','!'],['\x1b[49:133;2u','!'],['\x1b[97:3u','a'],
  ['\x1b[57409;1;55296u','.'],['\x1b[97;1:2u','a']
 ] as const){
  c.key(key)
  expect(c.text).toBe(want)
  c.key('\x15')
 }
 expect(c.text).toBe('')
})

test('Kitty releases, malformed fields and filtered chords are dropped',()=>{
 const c=new WorkerComposer('a')
 c.key('draft')
 for(const key of ['\x1b[97;1:3u','\x1b[97;1:03u','\x1b[97;1:003u','\x1b[97;1:3:1u','\x1b[97;1:3;97u',
  '\x1b[1;1:3A','\x1b[1;1:03A','\x1b[1;1:3:1A','\x1b[u','\x1b[;2u','\x1b[97;1;abc u',
  '\x1b[0u','\x1b[0;1u','\x1b[0;;13u','\x1b[57344u','\x1b[55296u','\x1b[1114112u','\x1b[128u',
  '\x1b[57400;5u','\x1b[57409;3u','\x1b[49;3;33u','\x1b[49;5;33u','\x1b[49;33;33u']){
  expect(c.key(key)).toBeUndefined()
 }
 expect(c.editor).toEqual({text:'draft',cursor:5})
})

test('tmux modified keys edit only the worker draft and retain their wire encoding for the child',async()=>{
 const sent:string[]=[]
 const {p}=proxy({sendWorker:(_,task)=>sent.push(task)})
 const keys='one two\x1b[27;3;127~\x1b[27;5;122~\x1b[27;6;122~\x1b[27;2;97~\x1b[27;2;13~next\x1b[27;1;13~'
 expect(Buffer.from(key(p,keys))).toEqual(Buffer.from(keys))
 await p.openWorkerChat('a')
 for(const byte of Buffer.from(keys))expect(p.input(Uint8Array.of(byte),true)).toHaveLength(0)
 expect(sent).toEqual(['one A\nnext'])
})

test('word movement and deletion, line kills and both redo bindings work through TSP',async()=>{
 const sent:string[]=[]
 const {p}=proxy({sendWorker:(_,task)=>{sent.push(task);return {delivery:'started'}}})
 await p.openWorkerChat('a')
 key(p,'one two three\x1bb\x17\x1a\x19\x1bf\r')
 key(p,'one two\x1b\x7f\x1a\x1b[122;6u!\r')
 key(p,'one two three\x1b[1;5D\x1b[1;5D\x1b[1;5C\x0b!\r')
 key(p,'line\nremove\x15keep\r')
 expect(sent).toEqual(['one three','one !','one two !','line\nkeep'])
})

test('long pastes move with edits, expand or remove with undo, and send exactly once',async()=>{
 const c=new WorkerComposer('a'),paste='one\ntwo\nthree\nfour\nfive\nsix'
 c.key('end');c.edit(0,0,paste,undefined,true)
 expect(c.editor.text).not.toContain(paste)
 expect(JSON.stringify(c.controls(false))).toContain('omp.composer.chip')
 expect(JSON.stringify(c.controls(false))).toContain('6 lines')
 c.edit(0,0,'before ')
 const id=c.pastes[0].id
 c.chip(id,true)
 expect(c.editor.text).toBe('before '+paste+'end')
 c.key('\x1a');c.chip(id,false)
 expect(c.text).toBe('before end')
 c.key('\x1a')
 const big='x'.repeat(400)
 c.edit(0,0,big,undefined,true)
 expect(c.pastes).toHaveLength(2)
 const sent:string[]=[]
 await c.send(c.editor.text,text=>{sent.push(text);return {delivery:'queued'}})
 expect(sent).toEqual([big+'before '+paste+'end'])
 expect(c.pastes).toHaveLength(0)
 c.key('\x1a')
 expect(c.text).toBe('')
})

for(const omp of [false,true])test((omp?'wrapped omp':'ACP')+' drains split worker clipboard frames and leaves main bytes unchanged',async()=>{
 const sent:string[]=[]
 let readOnly=false
 const {p,frames}=proxy({readOnly:()=>readOnly,sendWorker:(_,task)=>sent.push(task)},omp)
 const frame=Buffer.from('\x1b]5522;type=read:status=DATA;'+'z'.repeat(4096)+'\x1b\\')
 const parts=[frame.subarray(0,1),frame.subarray(1,5),frame.subarray(5,-1),frame.subarray(-1)]
 expect(Buffer.concat(parts.map(part=>p.input(part,true)))).toEqual(frame)
 expect(p.input(frame.subarray(0,10),true)).toHaveLength(0)
 await p.openWorkerChat('a')
 expect(Buffer.from(p.input(frame.subarray(10),true))).toEqual(frame)
 key(p,'before')
 for(const part of parts)expect(p.input(part,true)).toHaveLength(0)
 expect(frames.join('')).toContain('text paste only')
 key(p,' after\r')
 readOnly=true
 p.input(frame.subarray(0,100),true)
 await p.openWorkerChat('b')
 readOnly=false
 p.input(frame.subarray(100),true)
 key(p,'\x1b]5522;ignored\x07next\r')
 expect(sent).toEqual(['before after','next'])
})

test('queue take and claim exclude each other across two SQLite connections',()=>{
 const file=join(temp(),'store.sqlite'),a=new Store(file),b=new Store(file)
 try{
  const m=a.enqueueWorkerMessage('a','edit me'),other=a.enqueueWorkerMessage('a','claimed')
  expect(b.takeQueuedWorkerMessage('b',m.id)).toBeNull()
  expect(b.takeQueuedWorkerMessage('a',m.id)?.task).toBe('edit me')
  expect(a.takeQueuedWorkerMessage('a',m.id)).toBeNull()
  expect(a.claimQueuedWorkerMessages('a','dispatch').map(m=>m.id)).toEqual([other.id])
  expect(b.takeQueuedWorkerMessage('a',other.id)).toBeNull()
  expect(b.queuedWorkerMessages('a')).toEqual([])
 }finally{a.db.close();b.db.close()}
})

test('draft recovery is bounded, scoped, empty-only and cleared after acknowledgement',async()=>{
 const path=join(temp(),'saved.sqlite')
 const db=new Store(path)
 try{
  for(let i=0;i<130;i++)db.saveWorkerDraft('coord','s',String(i),'old')
  expect(db.workerDraft('coord','s','0')).toBeUndefined()
  db.saveWorkerDraft('coord','s','a','saved')
 }finally{db.db.close()}
 const reopened=new Store(path)
 try{
  expect(reopened.workerDraft('coord','other','a')).toBeUndefined()
  expect(reopened.workerDraft('other','s','a')).toBeUndefined()
  const events={loadDraft:async(id:string)=>reopened.workerDraft('coord','s',id),
   saveDraft:async(id:string,text:string)=>{reopened.saveWorkerDraft('coord','s',id,text);return true}}
  const c=new WorkerComposer('a',events)
  const pending=c.restore()
  c.key('fresh')
  await pending
  expect(c.text).toBe('fresh')
  c.dispose()
  const next=new WorkerComposer('a',events)
  await next.restore()
  expect(next.text).toBe('saved')
  await next.send(next.text,()=>({delivery:'started'}))
  expect(reopened.workerDraft('coord','s','a')).toBeUndefined()
  next.key('more');next.flush()
  expect(reopened.workerDraft('coord','s','a')).toBe('more')
  next.dispose()
 }finally{reopened.db.close()}
})

test('a late acknowledgement preserves newer edits and shutdown waits for the last draft write',async()=>{
 const gate=Promise.withResolvers<unknown>(),saved=Promise.withResolvers<boolean>()
 const writes:string[]=[]
 const {p}=proxy({loadDraft:async()=>'restored',saveDraft:async(_,text)=>{writes.push(text);return saved.promise},sendWorker:()=>gate.promise})
 await p.openWorkerChat('a')
 await Promise.resolve()
 key(p,'\rintervening')
 gate.resolve({delivery:'queued'})
 await gate.promise
 expect(writes).toEqual(['intervening'])
 let complete=false
 const shutdown=p.flushWorkerDrafts().then(()=>{complete=true})
 await Promise.resolve()
 expect(complete).toBe(false)
 saved.resolve(true)
 await shutdown
 expect(complete).toBe(true)
})

test('native paste edits retain the chip during a stale send and expand only in the original worker',async()=>{
 const sent:string[]=[]
 const {p,frames}=proxy({sendWorker:(_,task)=>{sent.push(task);return {delivery:'started'}}})
 await p.openWorkerChat('a')
 const id='orch.worker.input.a',text='x'.repeat(401)
 event(p,{ev:'edit',id,from:0,to:0,text,cursor:text.length})
 expect(frames.at(-1)).toContain('omp.composer.chip')
 event(p,{ev:'send',id,text:'obsolete'})
 expect(sent).toEqual([])
 await p.openWorkerChat('b')
 p.dispatch('orch.worker_expand=a:1',{})
 await p.openWorkerChat('a')
 expect(frames.at(-1)).toContain('omp.composer.chip')
 p.dispatch('orch.worker_expand=a:1',{})
 key(p,'\r')
 expect(sent).toEqual([text])
})

class Runtime extends AcpWorkerRuntime{
 async start(dispatch:DispatchRecord){this.currentDispatch=dispatch.id}
}
async function setup(){
 broker=new Broker({dataDir:temp(),runtimeFactory:(w,h,o)=>new Runtime(w,h,o)})
 const b=await broker.start()
 const attach=(pane:string,sessionId='session')=>b.attachCoordinator({pane,windowKey:pane,provider:'codex',connection:crypto.randomUUID(),sessionId})
 const owner=attach('main')
 const {worker_id:id}=await b.delegate({task:'task'},owner)
 const viewer=attach('viewer'),other=attach('other','another')
 const request=(path:string,body?:object,binding:CoordinatorBinding=owner)=>b.fetch(new Request(b.url+'/api/workers/'+id+path,{
  method:body?'POST':'GET',body:body&&JSON.stringify(body),headers:{authorization:'Bearer '+b.token,
   'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation)}
 }))
 const events={workers:()=>b.traySnapshot(owner.pane,owner.id),workerView:async()=>b.workerView(id)}
 return {b,id,viewer,other,request,events,rt:b.runtimes.get(id) as Runtime}
}

test('controller queue edit and Alt+Up take once, reject stale edits and block read-only or foreign attachments',async()=>{
 const {b,id,viewer,other,request,events}=await setup()
 await b.sendToWorker(id,'first')
 await b.sendToWorker(id,'second')
 const [first,second]=b.store.queuedWorkerMessages(id)
 const path=(msg:string)=>'/queue/'+msg+'/take'
 for(const binding of [viewer,other]){
  expect((await request(path(first.id),{},binding)).ok).toBe(false)
  expect((await request('/draft',{text:'foreign'},binding)).ok).toBe(false)
 }
 expect((await request('/draft',{text:'private'})).ok).toBe(true)
 expect(await (await request('/draft')).json()).toEqual({text:'private'})
 expect((await request('/draft',undefined,viewer)).ok).toBe(false)
 let readOnly=true
 const taken:string[]=[]
 const {p,frames}=proxy({...events,readOnly:()=>readOnly,takeQueued:async(_,msg)=>{
  taken.push(msg)
  const result=await request(path(msg),{})
  return result.ok?await result.json():undefined
 }})
 await p.openWorkerChat(id)
 expect(frames.join('')).toContain('omp.queue')
 key(p,'\x1b[1;3A')
 p.dispatch('orch.worker_take='+id+':'+first.id,{})
 expect(taken).toEqual([])
 readOnly=false
 p.workersUpdated()
 key(p,'draft')
 for(const byte of Buffer.from('\x1b\x1b[A'))expect(p.input(Uint8Array.of(byte),true)).toHaveLength(0)
 expect(taken).toEqual([second.id])
 key(p,'\x1b[1;3A')
 await Bun.sleep(10)
 expect(taken).toEqual([second.id])
 expect(frames.join('')).toContain('draft\\nsecond')
 expect((await request(path(second.id),{})).status).toBe(409)
 p.dispatch('orch.worker_take='+id+':'+first.id,{})
 await Bun.sleep(10)
 expect(taken).toEqual([second.id,first.id])
 expect(b.store.queuedWorkerMessages(id)).toEqual([])
})

const schema={required:['strategy','files','count','note'],properties:{
 strategy:{type:'string',title:'Strategy',oneOf:[{const:'exact:1=a',title:'Friendly label'},{const:'cancel',title:'Cancel option'}]},
 files:{type:'array',title:'Files',items:{type:'string',enum:['a','b','c']},minItems:2},
 count:{type:'integer',minimum:1,maximum:5},note:{type:'string',description:'Why?',minLength:2},
 enabled:{type:'boolean'}
}}
test('elicitation survives broker projection, validates fields and returns exact option IDs once via native controls',async()=>{
 const {b,id,rt,request,viewer,events}=await setup()
 const result=rt['elicit']({message:'Choose',requestedSchema:schema})
 const q=b.workerView(id)!.questions![0]
 expect(q.fields).toEqual(questionFields(schema))
 expect(q.question).toContain('JSON object')
 expect(q.fields![1]).toMatchObject({multi:true,enum:['a','b','c'],required:true})
 expect((await request('/reply',{question_id:q.id,answer:'cancel'},viewer)).ok).toBe(false)
 const replies:string[]=[]
 let readOnly=true
 const {p,frames}=proxy({...events,readOnly:()=>readOnly,replyWorker:async(_,question_id,answer)=>{
  replies.push(answer)
  return (await request('/reply',{question_id,answer})).ok
 }})
 await p.openWorkerChat(id)
 expect(frames.join('')).toContain('omp.ask.card')
 expect(frames.join('')).toContain('Friendly label')
 const action=(verb:string)=>event(p,{ev:'action',act:'orch.worker_question='+q.id+':'+verb})
 const edit=(i:number,text:string,to=0)=>event(p,{ev:'edit',id:'orch.worker.question.'+q.id+'.'+i+'.input',from:0,to,text,cursor:text.length})
 action('decline');action('option:0:0');edit(3,'hidden')
 expect(replies).toEqual([])
 readOnly=false
 p.workersUpdated()
 await Promise.resolve()
 action('submit')
 expect(frames.join('')).toContain('Strategy is required')
 action('option:0:0');action('option:1:0');action('submit')
 expect(frames.join('')).toContain('Invalid value for Files')
 action('option:1:1');action('option:1:0');action('option:1:2')
 edit(2,'0');edit(3,'yes')
 action('submit')
 expect(frames.join('')).toContain('Invalid value for count')
 expect(replies).toEqual([])
 edit(2,'3',1);action('option:4:1');action('submit');action('submit')
 const content={strategy:'exact:1=a',files:['b','c'],count:3,note:'yes',enabled:false}
 expect(replies).toEqual([JSON.stringify(content)])
 expect(await result).toEqual({action:'accept',content})
 expect(b.workerView(id)?.questions).toHaveLength(0)
 expect((await request('/reply',{question_id:q.id,answer:'cancel'})).status).toBe(409)
})

for(const action of ['cancel','decline'])test('structured '+action+' is distinct from choice text and needs no fields',async()=>{
 const {b,id,rt}=await setup()
 const pending=rt['elicit']({requestedSchema:schema})
 const q=b.store.pendingQuestionsForWorker(id)[0],form=new WorkerQuestion(q)
 const answer=form.action(action)!
 expect(form.action('submit')).toBeUndefined()
 expect(b.replyToWorker(q.id,answer)).toEqual({ok:true})
 expect(await pending).toEqual({action})
})

test('an expired question cannot be answered by a late action or block a replacement form',async()=>{
 const {b,id,rt,events}=await setup()
 const first=rt['elicit']({requestedSchema:schema})
 const q=b.store.pendingQuestionsForWorker(id)[0]
 const replies:string[]=[]
 const {p}=proxy({...events,replyWorker:async(_,qid,answer)=>{
  replies.push(qid)
  return b.replyToWorker(qid,answer).ok
 }})
 await p.openWorkerChat(id)
 b.replyToWorker(q.id,'cancel')
 expect(await first).toEqual({action:'cancel'})
 const replacement=rt['elicit']({requestedSchema:schema})
 const next=b.store.pendingQuestionsForWorker(id)[0]
 await p.openWorkerChat(id)
 p.dispatch('orch.worker_question='+q.id+':decline',{})
 p.dispatch('orch.worker_question='+next.id+':cancel',{})
 expect(replies).toEqual([next.id])
 expect(await replacement).toEqual({action:'cancel'})
})

const stateSchema={required:['strategy'],properties:{
 strategy:{type:'string',title:'Strategy',oneOf:[{const:'fast',title:'Fast'},{const:'safe',title:'Safe'}]}
}}
const stateQuestion=(id:string,workerId:string,status:'pending'|'answered'='pending')=>({
 id,workerId,dispatchId:'d',question:'Pick',status,createdAt:2,fields:questionFields(stateSchema)
})
const stateView=(questions:any[])=>({questions}) as WorkerView

test('composer form state survives view refreshes and cleans up answered questions',()=>{
 const c=new WorkerComposer('a')
 c.sync(stateView([stateQuestion('q1','a')]))
 const form=c.forms.get('q1')!
 expect(form).toBeDefined()
 form.action('option:0:0')
 c.sync(stateView([stateQuestion('q1','a')]))
 expect(c.forms.get('q1')).toBe(form)
 expect(c.forms.size).toBe(1)
 c.sync(stateView([stateQuestion('q1','a','answered')]))
 expect(c.forms.size).toBe(0)
 c.sync(stateView([stateQuestion('q2','a')]))
 expect(c.forms.size).toBe(1)
 expect(c.forms.get('q1')).toBeUndefined()
 expect(c.forms.get('q2')).toBeDefined()
})
