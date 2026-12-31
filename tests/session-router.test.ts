import {afterEach,expect,test,vi} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'
import {Store} from '../src/db'
import {TraySession} from '../src/tray-session'
import type {CoordinatorBinding,WakeRecord} from '../src/types'

type Event={type:string;wake?:WakeRecord&{generation?:number};worker?:{id:string}}
const launch={pane:'pane-a',windowKey:'window-a',connection:'launch-a',provider:'codex',sessionId:'A',cwd:'.'}
const duplicate={...launch,pane:'pane-b',windowKey:'window-b',connection:'launch-b'}
let broker:Broker|undefined,dir:string|undefined

afterEach(async()=>{
 await broker?.stop();broker=undefined
 if(dir){rmSync(dir,{recursive:true,force:true});dir=undefined}
})

function setup(){
 dir=mkdtempSync(join(tmpdir(),'tern-session-router-'))
 return broker=new Broker({dataDir:dir,token:'router-test-token'},new Store())
}
function request(path:string,body?:unknown,headers:HeadersInit={}){
 return new Request('http://localhost'+path,{method:body===undefined?'GET':'POST',headers,body:body===undefined?undefined:JSON.stringify(body)})
}
function api(b:Broker,path:string,body?:unknown){
 return b.fetch(request('/api/coordinators/'+path,body,{authorization:`Bearer ${b.token}`,'content-type':'application/json'}))
}
function adoption({pane,id,generation,windowKey}:CoordinatorBinding,destination=duplicate.windowKey){
 return {kind:'pane_adopted',windowKey:destination,ev:{pane,coordinatorId:id,generation,previousWindowKey:windowKey}}
}
function windowEvent(b:Broker,event:unknown,token:string=b.hostToken){
 return b.fetch(request('/window/event',event,{authorization:`Bearer ${token}`}))
}
function actor(binding:CoordinatorBinding,stamp=true){
 const headers:Record<string,string>={'x-tern-pane':binding.pane,'x-tern-connection':binding.connection}
 if(stamp)headers['x-tern-generation']=String(binding.generation)
 return request('/api/workers',undefined,headers)
}
function record(subs:Broker['winSubs'],key:string){
 const events:Event[]=[]
 subs.set(key,new Set([x=>events.push(x)]))
 return events
}
function streamReader(response:Response){
 const reader=response.body!.getReader(),decoder=new TextDecoder()
 let buffer=''
 return{
  async next(){
   for(;;){
    const end=buffer.indexOf('\n')
    if(end>=0){
     const line=buffer.slice(0,end);buffer=buffer.slice(end+1)
     if(line.trim())return JSON.parse(line)
     continue
    }
    const {done,value}=await reader.read()
    if(done)return undefined
    buffer+=decoder.decode(value,{stream:true})
   }
  },
  async close(){await reader.cancel()},
 }
}

test('authenticated routes fence a replaced launch and scope workers to its current session',async()=>{
 const b=setup(),s=b.sessions
 expect((await b.fetch(request('/api/coordinators/attach',launch))).status).toBe(401)
 const attached=await api(b,'attach',launch)
 expect(attached.status).toBe(200)
 const first=await attached.json() as CoordinatorBinding
 expect(await (await api(b,'current?pane=pane-a&connection=launch-a')).json()).toEqual(first)
 expect(await (await api(b,'attach',launch)).json()).toEqual(first)
 expect((await api(b,'attach',{...duplicate,takeover:true})).status).toBe(403)
 const protectedWorker=b.store.createWorker({...launch,task:'owned',coordinatorId:first.id})
 const legacy=b.store.createWorker({...launch,task:'legacy'})
 expect(s.current(actor(first),true)).toEqual(first)
 expect(s.current(request('/api/workers'),false)).toBeUndefined()
 expect(()=>s.guardWorker(undefined,protectedWorker.id)).toThrow('another coordinator')
 expect(()=>s.guardWorker(first,legacy.id)).toThrow('another coordinator')
 s.guardWorker(undefined,legacy.id)
 s.guardWorker(first,protectedWorker.id)
 expect(()=>s.current(request('/tray/stream?pane=pane-b&connection=launch-a',undefined,actor(first).headers),false)).toThrow('conflicting coordinator pane')
 expect(()=>s.current(request('/tray/stream?pane=pane-a&connection=launch-a&generation=1e3'),false)).toThrow('invalid coordinator generation')
 b.paneModes.set(first.pane,'ask')
 const fork=s.attach({...launch,sessionId:'B'})
 expect(b.paneModes.has(first.pane)).toBe(false)
 expect(s.current(actor(first,false),true)?.id).toBe(fork.id)
 expect(()=>s.current(actor(first),true)).toThrow('stale coordinator attachment')
 expect(()=>s.guardWorker(fork,protectedWorker.id)).toThrow('another coordinator')
 expect(await (await api(b,'detach',{...first,retire:true})).json()).toEqual({ok:false})
 const late=request('/api/coordinators/attach',launch,{authorization:`Bearer ${b.token}`,'x-tern-generation':String(first.generation)})
 expect((await b.fetch(late)).status).toBe(409)
 const replacementInput={...launch,sessionId:'C',connection:'replacement'}
 const replacement=s.attach(replacementInput)
 expect((await api(b,'current?pane=pane-a&connection=launch-a')).status).toBe(404)
 expect((await api(b,'attach',launch)).status).toBe(409)
 expect(s.current(actor(replacement),true)).toEqual(replacement)
 expect(await (await api(b,'detach',replacement)).json()).toEqual({ok:true})
 const resumed=s.attach(replacementInput)
 expect(resumed.id).toBe(replacement.id)
 expect(await (await api(b,'detach',{...replacement,retire:true})).json()).toEqual({ok:false})
 expect(await (await api(b,'detach',{...resumed,retire:true})).json()).toEqual({ok:true})
 expect((await api(b,'attach',replacementInput)).status).toBe(409)
})

test('provisional-only wrapped omp attach cannot overwrite an extension registration',async()=>{
 const b=setup(),input={...launch,provider:'omp'}
 const exact=b.sessions.attach(input)
 const requestBody={...input,sessionId:undefined,provisionalOnly:true}
 expect(await (await api(b,'attach',requestBody)).json()).toEqual(exact)
 expect((await api(b,'attach',{...requestBody,connection:'other-launch'})).status).toBe(409)
 expect(b.coordinators.current(input.pane)).toEqual(exact)
})

test('stamped attach requires a matching live connection even for provisional omp',async()=>{
 const b=setup(),input={...launch,provider:'omp'}
 const first=b.sessions.attach(input)
 const provisional={...input,sessionId:undefined,provisionalOnly:true}
 const attach=(body:unknown,stamp=first.generation)=>b.fetch(request('/api/coordinators/attach',body,{
  authorization:`Bearer ${b.token}`,'x-tern-generation':String(stamp),
 }))
 expect((await attach(provisional)).status).toBe(200)
 expect((await attach(provisional,first.generation+1)).status).toBe(409)
 expect((await attach({...input,connection:'other'})).status).toBe(409)
 expect(b.sessions.detach(first)).toBe(true)
 expect((await attach(input)).status).toBe(409)
 expect((await attach(provisional)).status).toBe(409)
 expect(b.coordinators.current(first.pane)).toBeUndefined()
 expect((await api(b,'attach',input)).status).toBe(200)
})

test('duplicate viewers read without receiving mail, and takeover fences both old generations',async()=>{
 const b=setup(),s=b.sessions,oldWindow=record(b.winSubs,launch.windowKey),newWindow=record(b.winSubs,duplicate.windowKey)
 const owner=s.attach(launch),view=s.attach(duplicate)
 const worker=b.store.createWorker({...launch,coordinatorId:owner.id,task:'owned by the session'})
 expect(view).toMatchObject({id:owner.id,readOnly:true})
 expect(s.viewers(owner.id)).toEqual([owner,view])
 expect(s.current(actor(view),false)).toEqual(view)
 s.guardWorker(view,worker.id)
 expect(()=>s.current(actor(view),true)).toThrow('read-only')
 const wake=b.queueWake(owner.pane,'wake_coordinator','do not deliver to both windows',worker.id)
 s.wake(wake)
 expect(oldWindow.filter(e=>e.type==='wake_coordinator')).toMatchObject([{wake:{id:wake.id,generation:owner.generation}}])
 expect(newWindow.filter(e=>e.type==='wake_coordinator')).toEqual([])
 const taken=s.attach({...view,takeover:true})
 expect(oldWindow.filter(e=>e.type==='cancel_wake')).toMatchObject([{wake:{id:wake.id,pane:owner.pane,generation:owner.generation}}])
 expect(newWindow.filter(e=>e.type==='wake_coordinator')).toMatchObject([{wake:{id:wake.id,pane:taken.pane,generation:taken.generation}}])
 expect(await (await api(b,'validate',{pane:owner.pane,coordinatorId:owner.id,generation:owner.generation})).json()).toEqual({ok:false})
 expect(await (await api(b,'validate',{pane:taken.pane,coordinatorId:taken.id,generation:taken.generation})).json()).toEqual({ok:true})
 expect(()=>s.current(actor(owner),true)).toThrow('stale coordinator attachment')
 expect(()=>s.current(actor(view),true)).toThrow('stale coordinator attachment')
 expect(s.detach(taken)).toBe(true)
 expect(s.attach(launch).readOnly).toBe(true)
})

test.each(['before','after'])('an HTTP question disconnected %s report_done is retracted and never redriven',async order=>{
 const b=setup(),events=record(b.winSubs,launch.windowKey)
 const owner=b.sessions.attach(launch)
 const worker=b.store.createWorker({...launch,coordinatorId:owner.id,task:'Ask then finish',status:'running'})
 const dispatch=b.store.createDispatch({workerId:worker.id,task:worker.task})
 const controller=new AbortController()
 const pending=b.fetch(new Request('http://localhost/api/worker/ask',{
  method:'POST',signal:controller.signal,headers:{authorization:`Bearer ${b.token}`},
  body:JSON.stringify({worker_id:worker.id,dispatch_id:dispatch.id,question:'Which branch?'}),
 }))
 await Bun.sleep(0)
 const [q]=b.store.pendingQuestionsForWorker(worker.id)
 const [wake]=b.store.pendingWakesForQuestion(worker.id,q.id)
 expect(events.some(e=>e.type==='wake_coordinator'&&e.wake?.id===wake.id)).toBe(true)
 const disconnect=async()=>{
  controller.abort()
  expect(await (await pending).json()).toEqual({answer:'error: requester disconnected'})
 }
 if(order==='before')await disconnect()
 expect(b.store.getQuestion(q.id)?.status).toBe('pending')
 expect(b.reportDone(worker.id,dispatch.id,{outcome:'done',subject:'Complete',summary:'Saved'}).ok).toBe(true)
 if(order==='after'){
  expect(b.store.getQuestion(q.id)?.status).toBe('pending')
  expect(b.store.pendingWake(wake.id)).toBeTruthy()
  await disconnect()
 }
 expect(b.store.getQuestion(q.id)?.status).toBe('cancelled')
 expect(b.store.db.query('SELECT status FROM wakes WHERE id=?').get(wake.id)).toEqual({status:'cancelled'})
 expect(events.some(e=>e.type==='cancel_wake'&&e.wake?.id===wake.id)).toBe(true)
 const [completion]=b.store.pendingWakesForWorker(worker.id)
 b.sessions.detach(owner)
 events.length=0
 expect(b.sessions.attach({...launch,connection:'reopen'}).id).toBe(owner.id)
 expect(events.filter(e=>e.type==='wake_coordinator').map(e=>e.wake?.id)).toEqual([completion.id])
})

test('reopening a completed turn skips orphaned questions with and without existing wakes',()=>{
 const b=setup(),events=record(b.winSubs,launch.windowKey)
 const owner=b.sessions.attach(launch)
 b.sessions.detach(owner)
 const worker=b.store.createWorker({...launch,coordinatorId:owner.id,task:'Finished',status:'done'})
 const dispatch=b.store.createDispatch({workerId:worker.id,task:worker.task,status:'done'})
 const turn={workerId:worker.id,dispatchId:dispatch.id}
 const q=b.store.question({...turn,kind:'question',question:'Pending wake?'})
 b.store.wake({...launch,...turn,kind:'wake_coordinator',questionId:q.id,text:q.question})
 b.store.question({...turn,kind:'question',question:'Missing wake?'})
 expect(b.sessions.attach({...launch,connection:'reopen'}).id).toBe(owner.id)
 expect(events.filter(e=>e.type==='wake_coordinator')).toEqual([])
 expect(b.store.pendingQuestionsForWorker(worker.id)).toEqual([])
 expect(b.store.pendingWakesForWorker(worker.id)).toEqual([])
})

test('redrive after report_done skips the cancelled permission and redelivers the result and durable question',async()=>{
 const b=setup(),s=b.sessions,events=record(b.winSubs,launch.windowKey)
 const owner=s.attach(launch)
 const worker=b.store.createWorker({...launch,coordinatorId:owner.id,task:'Ask',status:'running'})
 const dispatch=b.store.createDispatch({workerId:worker.id,task:worker.task})
 const approval=b.askCoordinator(worker.id,dispatch.id,'Approve the deploy?',['Allow','Deny'],'permission')
 const durable=b.askCoordinator(worker.id,dispatch.id,'Which branch?',['main','topic'],'question')
 const [approvalQuestion,durableQuestion]=b.store.pendingQuestionsForWorker(worker.id)
 const receipt=b.reportDone(worker.id,dispatch.id,{outcome:'done',subject:'Done',summary:'Result'}) as any
 expect(receipt.ok).toBe(true)
 expect(await approval).toBe('error: worker turn ended')
 expect(b.store.getQuestion(approvalQuestion.id)?.status).toBe('cancelled')
 expect(b.store.getQuestion(durableQuestion.id)?.status).toBe('pending')
 s.detach(owner)
 events.length=0
 expect(s.attach({...launch,connection:'reopen'}).id).toBe(owner.id)
 const redriven=events.filter(e=>e.type==='wake_coordinator').map(e=>e.wake?.text??'')
 expect(redriven.some(text=>text.includes(approvalQuestion.id))).toBe(false)
 expect(redriven.some(text=>text.includes(durableQuestion.id))).toBe(true)
 expect(redriven.some(text=>text.includes('Result')&&!text.includes('reply_to_worker'))).toBe(true)
 expect(b.store.pendingQuestionsForWorker(worker.id).map(q=>q.id)).toEqual([durableQuestion.id])
 expect(b.replyToWorker(durableQuestion.id,'main')).toEqual({ok:true})
 expect(await durable).toBe('main')
})

test('pane switch cancels pending mail and redrives only pending messages to a verified reconnect',()=>{
 const b=setup(),s=b.sessions,windowEvents=record(b.winSubs,launch.windowKey)
 const owner=s.attach(launch)
 const worker=b.store.createWorker({...launch,coordinatorId:owner.id,task:'owned by A'})
 const dispatch=b.store.createDispatch({workerId:worker.id,task:worker.task})
 const pending=b.queueWake(owner.pane,'wake_coordinator','previously offered',worker.id)
 const seen=b.queueWake(owner.pane,'wake_coordinator','already seen',worker.id)
 b.store.markWakeForCoordinator(owner.id,seen.id,'delivered')
 windowEvents.length=0
 const fork=s.attach({...launch,sessionId:'fork'})
 expect(windowEvents.filter(e=>e.wake)).toMatchObject([{type:'cancel_wake',wake:{id:pending.id,generation:owner.generation}}])
 const deferred=b.queueWake(owner.pane,'wake_coordinator','finished while detached',worker.id)
 const question=b.store.question({workerId:worker.id,dispatchId:dispatch.id,kind:'question',question:'Which branch?',options:['main','topic']})
 expect(windowEvents.some(e=>e.type==='wake_coordinator')).toBe(false)
 const reopened=s.attach({...duplicate,windowKey:launch.windowKey})
 expect(reopened.id).toBe(owner.id)
 expect(s.stamped(pending).generation).toBeUndefined()
 expect(s.current(actor(fork),true)).toEqual(fork)
 const redriven=windowEvents.filter(e=>e.type==='wake_coordinator')
 expect(redriven.slice(0,2)).toMatchObject([pending,deferred].map(({id})=>({wake:{id,pane:reopened.pane,generation:reopened.generation}})))
 expect(redriven[2]?.wake?.text).toContain(`Use reply_to_worker("${question.id}", answer).`)
 expect(redriven).toHaveLength(3)
 s.attach({...duplicate,windowKey:launch.windowKey})
 s.wake(pending)
 s.wake(seen)
 expect(windowEvents.filter(e=>e.type==='wake_coordinator')).toEqual(redriven)
})

test.each([[launch.windowKey,duplicate.windowKey],['',duplicate.windowKey],[launch.windowKey,'']])('moving a pane from "%s" to "%s" revokes the prior window delivery route',async(from,to)=>{
 const b=setup(),s=b.sessions,oldWindow=record(b.winSubs,from),newWindow=record(b.winSubs,to)
 const origin={...launch,windowKey:from}
 const old=s.attach(origin),worker=b.store.createWorker({...origin,task:'moving',coordinatorId:old.id})
 const wake=b.queueWake(old.pane,'wake_coordinator','moving with worker',worker.id)
 const dispatch=b.store.createDispatch({workerId:worker.id,task:worker.task})
 const question=b.store.question({workerId:worker.id,dispatchId:dispatch.id,kind:'question',question:'Where?'})
 newWindow.length=0
 const event=adoption(old,to)
 expect(await (await windowEvent(b,event)).json()).toEqual({ok:true})
 const moved=b.coordinators.current(old.pane)!
 expect(moved).toEqual({...old,windowKey:to})
 expect(await (await windowEvent(b,event)).json()).toEqual({ok:false})
 expect(await (await windowEvent(b,adoption(moved,to))).json()).toEqual({ok:true})
 expect(await (await api(b,'attach',origin)).json()).toMatchObject(moved)
 s.wake(wake)
 expect(oldWindow.filter(e=>e.type==='cancel_wake')).toMatchObject([{wake:{id:wake.id,generation:old.generation}}])
 expect(newWindow.filter(e=>e.type==='wake_coordinator')).toMatchObject([
  {wake:{id:wake.id,windowKey:moved.windowKey,generation:moved.generation}},
  {wake:{questionId:question.id,windowKey:moved.windowKey,generation:moved.generation}},
 ])
 expect(newWindow.find(e=>e.type==='status_snapshot')).toMatchObject({
  workers:[{id:worker.id,pane:moved.pane,windowKey:moved.windowKey,waiting:true}],
  bindings:[{id:moved.id,windowKey:moved.windowKey}],
 })
 const lookup={pane:moved.pane,coordinatorId:moved.id,generation:moved.generation}
 expect(await (await api(b,'validate',{...lookup,windowKey:old.windowKey})).json()).toEqual({ok:false})
 expect(await (await api(b,'validate',{...lookup,windowKey:moved.windowKey})).json()).toEqual({ok:true})
 const ack=(windowKey?:string)=>windowEvent(b,{kind:'wake_delivered',windowKey,ev:{...lookup,wake_ids:[wake.id]}})
 expect(await (await ack(old.windowKey)).json()).toEqual({ok:false})
 expect(await (await ack()).json()).toEqual({ok:false})
 expect(await (await ack(moved.windowKey)).json()).toEqual({ok:true})
 const inspect=(windowKey:string)=>b.fetch(request('/api/widget/action',{action:'inspect',workerId:worker.id,...lookup,windowKey},{authorization:`Bearer ${b.hostToken}`}))
 expect((await inspect(old.windowKey)).status).toBe(409)
 expect(await (await inspect(moved.windowKey)).json()).toMatchObject({ok:true,windowKey:moved.windowKey})
 const fork=s.attach({...origin,sessionId:'fork'})
 expect(fork.windowKey).toBe(moved.windowKey)
 expect(b.store.workersForCoordinator(fork.id)).toEqual([])
 expect(b.store.worker(worker.id)?.coordinatorId).toBe(old.id)
})

test('only a host with the live pane stamp can change window ownership',async()=>{
 const b=setup(),owner=b.sessions.attach(launch),event=adoption(owner)
 const events=record(b.winSubs,launch.windowKey)
 expect((await windowEvent(b,event,b.token)).status).toBe(403)
 expect((await b.fetch(request('/window/event',event,{authorization:`Bearer ${b.hostToken}`,'x-tern-connection':owner.connection}))).status).toBe(403)
 for(const change of [{pane:'other'},{coordinatorId:'other'},{generation:owner.generation+1},{previousWindowKey:'other'}]){
  expect(await (await windowEvent(b,{...event,ev:{...event.ev,...change}})).json()).toEqual({ok:false})
 }
 for(const windowKey of [undefined,null,1,' ','@coordinator:other']){
  expect((await windowEvent(b,{...event,windowKey})).status).toBe(400)
  expect((await windowEvent(b,{...event,ev:{...event.ev,previousWindowKey:windowKey}})).status).toBe(400)
 }
 expect((await windowEvent(b,{...event,ev:{...event.ev,generation:String(owner.generation)}})).status).toBe(400)
 await windowEvent(b,{kind:'pane_closed',ev:{pane:owner.pane},windowKey:owner.windowKey})
 expect(await (await api(b,'register',{...launch,windowKey:event.windowKey})).json()).toMatchObject(owner)
 expect(events).toEqual([])
 expect(b.coordinators.current(owner.pane)).toEqual(owner)
})

test('adoption updates a live tray stream and fences stale window subscriptions',async()=>{
 const b=setup(),owner=b.sessions.attach(launch)
 const subscribe=(windowKey:string)=>b.fetch(request(`/tray/stream?windowKey=${windowKey}`,undefined,{
  authorization:`Bearer ${b.token}`,'x-tern-pane':owner.pane,'x-tern-connection':owner.connection,'x-tern-generation':String(owner.generation),
 }))
 const reader=(await subscribe(owner.windowKey)).body!.getReader()
 const next=async()=>JSON.parse(new TextDecoder().decode((await reader.read()).value))
 try{
  expect(await next()).toMatchObject({type:'snapshot',binding:{windowKey:owner.windowKey}})
  await windowEvent(b,adoption(owner))
  expect(await next()).toMatchObject({type:'update',binding:{windowKey:duplicate.windowKey,generation:owner.generation}})
  expect((await subscribe(owner.windowKey)).status).toBe(409)
  const fresh=await subscribe(duplicate.windowKey)
  expect(fresh.status).toBe(200)
  await fresh.body?.cancel()
 }finally{await reader.cancel()}
})

test('managed ACP tray reconnects from the launch window and switches sessions in the adopted window',async()=>{
 const b=await setup().start(),owner=b.sessions.attach(launch)
 const move=adoption(owner)
 expect(await (await windowEvent(b,move)).json()).toEqual({ok:true})
 let snapshot=Promise.withResolvers<CoordinatorBinding>()
 const tray=new TraySession({...launch},async()=>({url:b.url,token:b.token}),()=>launch.cwd,()=>{},message=>{
  if(message.type==='snapshot'&&message.binding)snapshot.resolve(message.binding)
 },error=>snapshot.reject(error))
 const writable=async(binding:CoordinatorBinding)=>{
  expect(tray.readOnly).toBe(false)
  const lookup={pane:launch.pane,coordinatorId:binding.id,generation:binding.generation}
  expect(await (await api(b,'validate',{...lookup,windowKey:launch.windowKey})).json()).toEqual({ok:false})
  expect(await (await api(b,'validate',{...lookup,windowKey:move.windowKey})).json()).toEqual({ok:true})
  expect((await tray.request(`/api/panes/${launch.pane}/mode`,{mode:'auto'}))?.ok).toBe(true)
  expect(b.coordinators.modeOf(binding.id)).toBe('auto')
 }
 try{
  tray.switchTo(launch.sessionId)
  tray.start()
  const resumed=await snapshot.promise
  expect(resumed).toEqual({...owner,windowKey:move.windowKey})
  await writable(resumed)

  snapshot=Promise.withResolvers<CoordinatorBinding>()
  tray.switchTo('B')
  const switched=await snapshot.promise
  expect(switched).toMatchObject({pane:launch.pane,connection:launch.connection,sessionId:'B',windowKey:move.windowKey})
  expect(switched.id).not.toBe(owner.id)
  await writable(switched)
 }finally{await tray.close(true)}
})

test('native mail waits for its direct stream and is not duplicated on adoption',async()=>{
 const b=setup(),s=b.sessions,windowEvents=record(b.winSubs,launch.windowKey),direct=record(b.ompSubs,launch.pane)
 const binding=s.attach({...launch,provider:'omp'})
 const worker=b.store.createWorker({...launch,task:'native worker',coordinatorId:binding.id})
 const initial=b.queueWake(binding.pane,'wake_coordinator','snapshot only',worker.id)
 expect(direct.filter(e=>e.type==='wake_coordinator')).toEqual([])
 const disconnect=s.watch(binding,'omp')
 expect(s.stamped(initial).generation).toBe(binding.generation)
 s.wake(initial)
 const live=b.queueWake(binding.pane,'wake_coordinator','direct only',worker.id)
 const headers=actor(binding).headers
 headers.set('authorization',`Bearer ${b.token}`)
 const native=await b.fetch(request(`/api/panes/${binding.pane}/native-agents`,{agents:[{id:'job',name:'Job',status:'running'}]},headers))
 expect(native.status).toBe(200)
 const destination=record(b.winSubs,duplicate.windowKey)
 expect(await (await windowEvent(b,adoption(binding))).json()).toEqual({ok:true})
 s.wake(live)
 expect(direct.filter(e=>e.type==='cancel_wake')).toEqual([])
 expect(destination.filter(e=>e.wake)).toEqual([])
 expect(destination.find(e=>e.type==='status_snapshot')).toMatchObject({
  workers:[{id:worker.id,windowKey:duplicate.windowKey},{native:true,name:'Job',windowKey:duplicate.windowKey}],
 })
 const ack=await b.fetch(request('/window/event',{kind:'wake_delivered',ev:{
  wake_ids:[live.id],pane:binding.pane,coordinatorId:binding.id,generation:binding.generation,
 }},headers))
 expect(await ack.json()).toEqual({ok:true})
 expect(direct.filter(e=>e.type==='wake_coordinator')).toMatchObject([{wake:{id:live.id,generation:binding.generation},worker:{id:worker.id}}])
 expect(windowEvents.filter(e=>e.type==='wake_coordinator')).toEqual([])
 disconnect()
 expect(s.current(actor(binding),true)).toEqual({...binding,windowKey:duplicate.windowKey})
})

test.each([duplicate.windowKey,''])('managed handoff launches in adopted window "%s" despite the launch environment',async destination=>{
 const b=setup(),source=b.sessions.attach({...launch,cwd:dir})
 b.opts.agentOverrides=[{id:'target',name:'Target',command:process.execPath,args:[],source:'custom',ready:true}]
 await windowEvent(b,adoption(source,destination))
 const launches:string[]=[]
 for(const windowKey of [source.windowKey,destination]){
  b.winSubs.set(windowKey,new Set([event=>{
   if(event.type!=='launch_handoff')return
   launches.push(windowKey)
   const target=b.sessions.attach({...duplicate,windowKey,provider:'target',sessionId:'next',cwd:dir})
   void b.fetch(request(`/api/handoffs/${event.requestId}/launched`,{
    request_id:event.requestId,ok:true,target_pane:target.pane,window_key:windowKey,target_connection:target.connection,
   },{authorization:`Bearer ${b.hostToken}`}))
  }]))
 }
 const headers=actor(source).headers
 headers.set('authorization',`Bearer ${b.token}`)
 const response=await b.fetch(request('/api/handoff',{
  pane:source.pane,window_key:source.windowKey,agent:'target',transcript:[{role:'user',text:'Continue'}],
 },headers))
 expect(await response.json()).toMatchObject({launched:true,target_pane:duplicate.pane})
 expect(launches).toEqual([destination])
})

test('handoff waits on the launched pane, rejects unrelated launches, and cancels on shutdown',async()=>{
 const b=setup(),s=b.sessions
 const waiting=s.waitForTarget(launch.pane,' CODEX ')
 const wrong=s.waitForTarget(duplicate.pane,'codex').catch((error:unknown)=>error)
 s.attach({...duplicate,provider:'claude'})
 const candidate=s.attach({...launch,sessionId:undefined})
 expect(await waiting).toEqual(candidate)
 expect(await s.waitForTarget(launch.pane,'codex')).toEqual(candidate)
 expect(s.attach(launch)).toMatchObject({id:candidate.id,sessionId:launch.sessionId})
 const rejected=await wrong
 expect(rejected).toBeInstanceOf(Error)
 expect(rejected).toHaveProperty('message','handoff target is not the expected coordinator controller')
 const pending=s.waitForTarget('missing','codex').catch((error:unknown)=>error)
 s.close()
 const closed=await pending
 expect(closed).toBeInstanceOf(Error)
 expect(closed).toHaveProperty('message','broker stopped')
})

test('transfer validates its selection atomically and briefs only explicit attach',()=>{
 const b=setup(),s=b.sessions,old=record(b.winSubs,launch.windowKey),next=record(b.winSubs,duplicate.windowKey)
 const source=s.attach(launch),target=s.attach({...duplicate,sessionId:'target'})
 const selected=b.store.createWorker({...launch,task:'selected',name:'Selected',coordinatorId:source.id})
 const siblings=b.store.createWorker({...launch,task:'Review the remaining changes',name:'Reviewer',status:'running',coordinatorId:source.id})
 const existing=b.store.createWorker({...duplicate,task:'already there',coordinatorId:target.id})
 const one=b.queueWake(source.pane,'wake_coordinator','selected result',selected.id)
 const two=b.queueWake(source.pane,'wake_coordinator','other result',siblings.id)
 expect(()=>s.transfer(source.id,target.id,false,[selected.id,existing.id])).toThrow('no longer belongs')
 expect(b.store.worker(selected.id)?.coordinatorId).toBe(source.id)
 expect(s.transfer(source.id,target.id,false,[selected.id])).toEqual([selected.id])
 expect(old.filter(e=>e.type==='cancel_wake')).toMatchObject([{wake:{id:one.id,generation:source.generation}}])
 expect(next.filter(e=>e.type==='wake_coordinator')).toMatchObject([{wake:{id:one.id,coordinatorId:target.id,generation:target.generation}}])
 expect(b.store.pendingWakesForCoordinator(source.id)).toMatchObject([{id:two.id}])
 expect(b.store.worker(siblings.id)?.coordinatorId).toBe(source.id)
 expect(b.store.worker(existing.id)?.coordinatorId).toBe(target.id)
 expect(s.detach(source)).toBe(true)
 expect(s.transfer(source.id,target.id,true)).toEqual([siblings.id])
 expect(()=>s.transfer(source.id,target.id,true)).toThrow('no work left to attach')
 const deliveries=next.filter(e=>e.type==='wake_coordinator')
 expect(deliveries).toMatchObject([
  {wake:{id:one.id}},{wake:{id:two.id}},{wake:{coordinatorId:target.id,workerId:siblings.id}},
 ])
 const brief=deliveries[2]?.wake?.text
 expect(brief).toContain('Attached 1 worker:')
 expect(brief).toContain(`${siblings.id} (running, Reviewer): Review the remaining changes`)
 expect(brief).toContain('list_agents')
})

test('grace expiry detaches only after both streams close and ignores a replaced launch',()=>{
 vi.useFakeTimers()
 try{
  const b=setup(),s=b.sessions,detached=b.coordinators
  const owner=s.attach(launch),other=s.attach({...duplicate,sessionId:'other'})
  const stopTray=s.watch(owner,'tray'),stopOmp=s.watch(owner,'omp'),stopOther=s.watch(other,'tray')
  stopTray()
  vi.runOnlyPendingTimers()
  expect(s.current(actor(owner),true)).toEqual(owner)
  stopOmp()
  stopOther()
  const replacement=s.attach({...duplicate,sessionId:'replacement',connection:'new-launch'})
  s.watch(replacement,'tray')
  expect(s.current(actor(owner),true)).toEqual(owner)
  vi.runOnlyPendingTimers()
  expect(detached.current(owner.pane)).toBeUndefined()
  expect(s.current(actor(replacement),true)).toEqual(replacement)
 }finally{vi.useRealTimers()}
})

test('register endpoint accepts optional mode, rejects invalid modes, and prevents viewers from overwriting pane mode',async()=>{
 const b=setup()
 const invalid=await api(b,'register',{...launch,mode:'super-admin'})
 expect(invalid.status).toBe(400)

 const registered=await api(b,'register',{...launch,mode:'full-access'})
 expect(registered.status).toBe(200)
 const owner=await registered.json() as CoordinatorBinding
 expect(owner).toMatchObject({pane:launch.pane,readOnly:false})
 expect(b.paneModes.get(launch.pane)).toBe('full-access')

 const updated=await api(b,'register',{...launch,mode:'accept-edits'})
 expect(updated.status).toBe(200)
 expect(b.paneModes.get(launch.pane)).toBe('accept-edits')

 const viewerRes=await api(b,'register',{...duplicate,mode:'full-access'})
 expect(viewerRes.status).toBe(200)
 expect((await viewerRes.json() as CoordinatorBinding).readOnly).toBe(true)
 expect(b.paneModes.has(duplicate.pane)).toBe(false)
})

test('omp tray publishes pre-attach subagents to the widget and keeps rapid updates in order',async()=>{
 const b=await setup().start()
 const route={...launch,provider:'omp'}
 const tray=new TraySession(route,async()=>({url:b.url,token:b.token}),()=>'.',()=>{},()=>{},()=>{})
 const agent={id:'events',name:'Events',status:'running' as const}
 const visible=(...names:string[])=>{
  const {promise,resolve}=Promise.withResolvers<void>()
  b.winSubs.set(route.windowKey,new Set([event=>{
   if(event.type==='status_snapshot'&&event.workers.length===names.length&&
    event.workers.every((w:{name:string},i:number)=>w.name===names[i]))resolve()
  }]))
  return promise
 }
 try{
  const initial=visible('Events')
  tray.setNativeAgents([agent])
  tray.start()
  await initial
  expect(b.traySnapshot(route.pane,b.coordinators.current(route.pane)!.id)).toEqual([])
  const both=visible('Events','Renderer')
  tray.setNativeAgents([])
  tray.setNativeAgents([agent,{...agent,id:'renderer',name:'Renderer'}])
  await both
  const empty=visible()
  tray.setNativeAgents([])
  await empty
 }finally{await tray.close(true)}
})

test('omp tray retries a failed final clear and sends only the latest agents after a failure',async()=>{
 const b=await setup().start(),route={...launch,provider:'omp'}
 const tray=new TraySession(route,async()=>({url:b.url,token:b.token}),()=>'.',()=>{},()=>{},()=>{})
 const agent={id:'events',name:'Events',status:'running' as const}
 const sent:string[][]=[],fetch=b.fetch.bind(b)
 const initial=Promise.withResolvers<void>(),empty=Promise.withResolvers<void>(),latest=Promise.withResolvers<void>()
 const stale=Promise.withResolvers<void>(),closing=Promise.withResolvers<void>()
 b.winSubs.set(route.windowKey,new Set([event=>{
  if(event.type!=='status_snapshot')return
  if(event.workers[0]?.name==='Events')initial.resolve()
  if(event.workers[0]?.name==='Latest')latest.resolve()
  if(!event.workers.length&&sent.length>=3)empty.resolve()
 }]))
 b.fetch=async(req,server)=>{
  if(req.url.endsWith('/native-agents')){
   const {agents}=await req.clone().json() as {agents:typeof agent[]}
   sent.push(agents.map(a=>a.name))
   if(sent.length===2)return new Response(null,{status:503})
   if(agents[0]?.name==='Stale'||agents[0]?.name==='Closing'){
    if(agents[0].name==='Stale')stale.resolve()
    else closing.resolve()
    return new Response(null,{status:503})
   }
  }
  return fetch(req,server)
 }
 try{
  tray.setNativeAgents([agent])
  tray.start()
  await initial.promise
  tray.setNativeAgents([])
  await empty.promise
  expect(b.nativeAgentsFor(route.pane)).toBeUndefined()
  tray.setNativeAgents([{...agent,name:'Stale'}])
  await stale.promise
  tray.setNativeAgents([{...agent,name:'Latest'}])
  await latest.promise
  tray.setNativeAgents([{...agent,name:'Closing'}])
  await closing.promise
  await tray.close(true)
  expect(b.nativeAgentsFor(route.pane)).toBeUndefined()
  expect(sent).toEqual([['Events'],[],[],['Stale'],['Latest'],['Closing']])
 }finally{await tray.close(true)}
})

test('TraySession.setMode re-syncs permission mode across broker restart without downgrading to ask',async()=>{
 const dataDir=dir=mkdtempSync(join(tmpdir(),'tern-tray-mode-sync-'))
 const dbPath=join(dataDir,'orch.sqlite')
 const b1=await new Broker({dataDir,token:'tok-1'},new Store(dbPath)).start()
 let activeBroker=b1
 let b2:Broker|undefined
 const route={pane:'pane-resync',windowKey:'win-resync',connection:'conn-resync',provider:'codex'}
 const tray=new TraySession(route,async()=>({url:activeBroker.url,token:activeBroker.token}),()=>dataDir,()=>{},()=>{},()=>{})
 const waitUntil=async(check:()=>boolean)=>{
  const deadline=Date.now()+4000
  while(!check()){
   if(Date.now()>deadline)throw new Error('timed out waiting for tray mode sync')
   await Bun.sleep(15)
  }
 }
 try{
  tray.setMode('full-access')
  tray.switchTo('sess-resync')
  tray.start()
  await waitUntil(()=>b1.coordinators.current(route.pane)?.sessionId==='sess-resync'&&b1.paneModes.get(route.pane)==='full-access')
  expect(b1.paneModes.get(route.pane)).toBe('full-access')

  await b1.stop()
  b2=await new Broker({dataDir:dir,token:'tok-2'},new Store(dbPath)).start()
  activeBroker=b2
  expect(b2.coordinators.current(route.pane)).toBeUndefined()
  expect(b2.paneModes.get(route.pane)).toBeUndefined()

  await waitUntil(()=>b2!.coordinators.current(route.pane)?.sessionId==='sess-resync'&&b2!.paneModes.get(route.pane)==='full-access')
  expect(b2.paneModes.get(route.pane)).toBe('full-access')

  tray.setMode('auto')
  await waitUntil(()=>b2!.paneModes.get(route.pane)==='auto')
  expect(b2.paneModes.get(route.pane)).toBe('auto')
 }finally{
  await tray.close(true)
  await b1.stop()
  await b2?.stop()
 }
})

test('persisted coordinator mode survives broker restart even when client re-attaches without mode and never leaks across sessions',async()=>{
 const dataDir=dir=mkdtempSync(join(tmpdir(),'tern-coord-mode-persist-'))
 const dbPath=join(dataDir,'orch.sqlite')
 const runtimeFactory=()=>({start:async()=>{},stop:async()=>{}})
 const b1=new Broker({dataDir,token:'tok-1',runtimeFactory},new Store(dbPath))
 let b2:Broker|undefined
 try{
  const first=await (await api(b1,'attach',{...launch,sessionId:'sess-auto'})).json() as CoordinatorBinding
  const post=await b1.fetch(new Request(`http://127.0.0.1/api/panes/${encodeURIComponent(launch.pane)}/mode`,{
   method:'POST',
   headers:{authorization:`Bearer ${b1.token}`,'content-type':'application/json','x-tern-pane':first.pane,'x-tern-connection':first.connection,'x-tern-generation':String(first.generation)},
   body:JSON.stringify({mode:'auto'}),
  }))
  expect(post.status).toBe(200)
  expect(b1.coordinators.modeOf(first.id)).toBe('auto')

  const viewer=await (await api(b1,'attach',{...duplicate,sessionId:'sess-auto',mode:'read-only'})).json() as CoordinatorBinding
  expect(viewer.readOnly).toBe(true)
  expect(b1.coordinators.modeOf(first.id)).toBe('auto')
  await b1.stop()

  b2=new Broker({dataDir,token:'tok-2',runtimeFactory},new Store(dbPath))
  expect(b2.paneModes.get(launch.pane)).toBeUndefined()
  const reattached=await (await api(b2,'attach',{...launch,sessionId:'sess-auto'})).json() as CoordinatorBinding
  expect(reattached.id).toBe(first.id)
  expect(b2.paneModes.get(launch.pane)).toBe('auto')
  const {worker_id}=await b2.delegate({agent:'codex',task:'Inherit persisted auto'},reattached)
  expect(b2.store.worker(worker_id)?.mode).toBe('auto')

  const switched=await (await api(b2,'attach',{...launch,sessionId:'sess-fresh'})).json() as CoordinatorBinding
  expect(switched.id).not.toBe(first.id)
  expect(b2.paneModes.get(launch.pane)).toBeUndefined()
  expect(b2.coordinators.modeOf(switched.id)).toBeUndefined()
  const {worker_id:freshWorker}=await b2.delegate({agent:'codex',task:'Fresh session stays ask'},switched)
  expect(b2.store.worker(freshWorker)?.mode).toBe('ask')
 }finally{
  await b1.stop()
  await b2?.stop()
 }
})

test('opted ACP wakes route through tray snapshots, checks and acknowledgements only',async()=>{
 const b=setup(),s=b.sessions,windowEvents=record(b.winSubs,launch.windowKey)
 const owner=s.attach({...launch,acpWakes:true})
 const worker=b.store.createWorker({...launch,coordinatorId:owner.id,task:'opted'})
 const first=b.queueWake(owner.pane,'wake_coordinator','snapshot mail',worker.id)
 const headers={
  authorization:`Bearer ${b.token}`,'x-tern-pane':owner.pane,'x-tern-connection':owner.connection,'x-tern-generation':String(owner.generation),
 }
 const response=await b.fetch(request(`/tray/stream?acpWakes=1&windowKey=${encodeURIComponent(owner.windowKey)}`,undefined,headers))
 const stream=streamReader(response)
 try{
  const snapshot=await stream.next()
  expect(snapshot).toMatchObject({type:'snapshot',binding:{id:owner.id,generation:owner.generation}})
  expect(snapshot.wakes).toMatchObject([{id:first.id,workerId:worker.id,pane:owner.pane,coordinatorId:owner.id,generation:owner.generation,text:'snapshot mail'}])
  expect(windowEvents.filter(e=>e.wake)).toEqual([])
  const live=b.queueWake(owner.pane,'wake_coordinator','live mail',worker.id)
  expect(await stream.next()).toMatchObject({
   type:'wake_coordinator',
   wake:{id:live.id,workerId:worker.id,pane:owner.pane,coordinatorId:owner.id,generation:owner.generation,text:'live mail'},
  })
  const check=async(ids:string[])=>{
   const result=await b.fetch(request('/api/coordinators/wake-check',{wake_ids:ids},{...headers,'content-type':'application/json'}))
   return{status:result.status,body:await result.json()}
  }
  const checked=await check([first.id,live.id,'missing'])
  expect(checked).toEqual({status:200,body:{pending:[first.id,live.id]}})
  expect(JSON.stringify(checked.body)).not.toContain('mail')
  const ack=await b.fetch(request('/window/event',{
   kind:'wake_delivered',windowKey:owner.windowKey,
   ev:{pane:owner.pane,coordinatorId:owner.id,generation:owner.generation,wake_ids:[first.id]},
  },{...headers,'content-type':'application/json'}))
  expect(await ack.json()).toEqual({ok:true})
  expect((await check([first.id,live.id])).body).toEqual({pending:[live.id]})
  const read=await b.fetch(request(`/api/workers/${worker.id}/read`,undefined,headers))
  expect(read.status).toBe(200)
  expect(await stream.next()).toMatchObject({
   type:'cancel_wake',
   wake:{id:live.id,pane:owner.pane,coordinatorId:owner.id,generation:owner.generation},
  })
  expect((await check([live.id])).body).toEqual({pending:[]})
  expect(windowEvents.filter(e=>e.type==='wake_coordinator'||e.type==='cancel_wake')).toEqual([])
 }finally{await stream.close()}
})

test('opted attach redrives before its stream opens and stays reserved until the connection retires',async()=>{
 const b=setup(),s=b.sessions
 const first=s.attach(launch)
 const worker=b.store.createWorker({...launch,coordinatorId:first.id,task:'pending before opt-in'})
 const wake=b.queueWake(first.pane,'wake_coordinator','redrive mail',worker.id)
 expect(s.detach(first)).toBe(true)
 const trayEvents=record(b.traySubs,launch.pane),windowEvents=record(b.winSubs,launch.windowKey)
 const opted=s.attach({...launch,acpWakes:true})
 expect(trayEvents.filter(e=>e.type==='wake_coordinator')).toMatchObject([{
  wake:{id:wake.id,pane:opted.pane,coordinatorId:opted.id,generation:opted.generation,text:'redrive mail'},
 }])
 expect(windowEvents.filter(e=>e.wake)).toEqual([])
 expect(s.detach(opted)).toBe(true)
 trayEvents.length=0;windowEvents.length=0
 const resumed=s.attach(launch)
 expect(resumed.generation).not.toBe(opted.generation)
 expect(trayEvents.filter(e=>e.type==='wake_coordinator')).toMatchObject([{
  wake:{id:wake.id,pane:resumed.pane,coordinatorId:resumed.id,generation:resumed.generation},
 }])
 expect(windowEvents.filter(e=>e.wake)).toEqual([])
 expect(await (await api(b,'detach',{pane:resumed.pane,connection:resumed.connection,generation:resumed.generation,retire:true})).json()).toEqual({ok:true})
 expect((await api(b,'attach',launch)).status).toBe(409)
 trayEvents.length=0;windowEvents.length=0
 const legacy=s.attach({...launch,connection:'launch-new'})
 expect(legacy.generation).not.toBe(resumed.generation)
 expect(windowEvents.filter(e=>e.type==='wake_coordinator')).toMatchObject([{
  wake:{id:wake.id,pane:legacy.pane,coordinatorId:legacy.id,generation:legacy.generation},
 }])
 expect(trayEvents.filter(e=>e.wake)).toEqual([])
})

test('wake-check is scoped to the active writable binding and exposes only pending ids',async()=>{
 const b=setup(),s=b.sessions
 const owner=s.attach({...launch,acpWakes:true})
 const other=s.attach({...duplicate,sessionId:'other',acpWakes:true})
 const viewer=s.attach({...launch,pane:'pane-v',windowKey:'window-v',connection:'view-v'})
 expect(viewer).toMatchObject({id:owner.id,readOnly:true})
 const worker=b.store.createWorker({...launch,coordinatorId:owner.id,task:'owner'})
 const otherWorker=b.store.createWorker({...duplicate,coordinatorId:other.id,task:'other'})
 const mine=b.queueWake(owner.pane,'wake_coordinator','secret owner text',worker.id)
 const theirs=b.queueWake(other.pane,'wake_coordinator','secret other text',otherWorker.id)
 const bindingHeaders=(binding:CoordinatorBinding)=>({
  authorization:`Bearer ${b.token}`,'content-type':'application/json',
  'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation),
 })
 const check=async(ids:string[],headers:Record<string,string>)=>{
  const result=await b.fetch(request('/api/coordinators/wake-check',{wake_ids:ids},headers))
  return{status:result.status,body:await result.json()}
 }
 const ownerHeaders=bindingHeaders(owner)
 expect(await check([mine.id,theirs.id,'missing'],ownerHeaders)).toEqual({status:200,body:{pending:[mine.id]}})
 expect(await check([mine.id],bindingHeaders(other))).toEqual({status:200,body:{pending:[]}})
 expect(JSON.stringify((await check([mine.id],ownerHeaders)).body)).not.toContain('secret')
 expect((await check([mine.id],{authorization:`Bearer ${b.token}`,'content-type':'application/json'})).status).toBe(400)
 expect((await check([mine.id],{...ownerHeaders,'x-tern-generation':String(owner.generation+1)})).status).toBe(409)
 expect((await check([mine.id],bindingHeaders(viewer))).status).toBe(403)
 const invalid=await b.fetch(request('/api/coordinators/wake-check',{wake_ids:'not-an-array'},ownerHeaders))
 expect(invalid.status).toBe(400)
})

test('opted ACP generation switch cancels old tray wakes and projects only the new generation',async()=>{
 const b=setup(),s=b.sessions,windowEvents=record(b.winSubs,launch.windowKey)
 const owner=s.attach({...launch,acpWakes:true})
 const headers=(binding:CoordinatorBinding)=>({
  authorization:`Bearer ${b.token}`,
  'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation),
 })
 const open=async(binding:CoordinatorBinding)=>{
  const response=await b.fetch(request(`/tray/stream?acpWakes=1&windowKey=${encodeURIComponent(binding.windowKey)}`,undefined,headers(binding)))
  return streamReader(response)
 }
 const first=await open(owner)
 try{
  expect(await first.next()).toMatchObject({type:'snapshot',wakes:[],binding:{id:owner.id,generation:owner.generation}})
  const worker=b.store.createWorker({...launch,coordinatorId:owner.id,task:'switch'})
  const wake=b.queueWake(owner.pane,'wake_coordinator','old generation',worker.id)
  expect(await first.next()).toMatchObject({type:'wake_coordinator',wake:{id:wake.id,generation:owner.generation}})
  expect(await (await windowEvent(b,adoption(owner))).json()).toEqual({ok:true})
  expect(await first.next()).toMatchObject({
   type:'update',
   binding:{id:owner.id,generation:owner.generation,windowKey:duplicate.windowKey},
  })
  const adopted=b.coordinators.current(owner.pane)!
  const check=await b.fetch(request('/api/coordinators/wake-check',{wake_ids:[wake.id]},{
   ...headers(adopted),'content-type':'application/json',
  }))
  expect(await check.json()).toEqual({pending:[wake.id]})
  const switched=s.attach({...launch,windowKey:duplicate.windowKey,sessionId:'B',acpWakes:true})
  expect(switched.generation).not.toBe(owner.generation)
  expect(await first.next()).toMatchObject({
   type:'cancel_wake',
   wake:{id:wake.id,pane:owner.pane,coordinatorId:owner.id,generation:owner.generation},
  })
  expect(await first.next()).toBeUndefined()
  const second=await open(switched)
  try{
   expect(await second.next()).toMatchObject({
    type:'snapshot',wakes:[],binding:{id:switched.id,generation:switched.generation,windowKey:duplicate.windowKey},
   })
  }finally{await second.close()}
  expect(windowEvents.filter(e=>e.wake)).toEqual([])
 }finally{await first.close()}
})

test('opted ACP cancellations stay on tray across questions, transfers and disconnect',async()=>{
 const b=setup(),s=b.sessions,windowEvents=record(b.winSubs,launch.windowKey)
 const trayA=record(b.traySubs,launch.pane),trayB=record(b.traySubs,duplicate.pane)
 const source=s.attach({...launch,acpWakes:true})
 const target=s.attach({...duplicate,sessionId:'target',acpWakes:true})
 const sourceHeaders={
  authorization:`Bearer ${b.token}`,'content-type':'application/json',
  'x-tern-pane':source.pane,'x-tern-connection':source.connection,'x-tern-generation':String(source.generation),
 }
 const worker=b.store.createWorker({...launch,coordinatorId:source.id,task:'question',status:'running'})
 const dispatch=b.store.createDispatch({workerId:worker.id,task:worker.task})
 const question=b.store.question({workerId:worker.id,dispatchId:dispatch.id,kind:'question',question:'Which branch?'})
 const qwake=b.queueWake(source.pane,'wake_coordinator','Worker asks',worker.id,{questionId:question.id,dispatchId:dispatch.id})
 const questionMail={id:qwake.id,generation:source.generation,workerId:worker.id,questionId:question.id}
 expect(trayA.filter(e=>e.type==='wake_coordinator')).toMatchObject([{wake:questionMail}])
 expect(s.stamped(b.store.pendingWake(qwake.id)!)).toMatchObject(questionMail)
 const reply=await b.fetch(request(`/api/workers/${worker.id}/reply`,{question_id:question.id,answer:'main'},sourceHeaders))
 expect(await reply.json()).toEqual({ok:true})
 expect(trayA.filter(e=>e.type==='cancel_wake')).toMatchObject([{
  wake:{id:qwake.id,pane:source.pane,coordinatorId:source.id,generation:source.generation},
 }])
 const movedWorker=b.store.createWorker({...launch,coordinatorId:source.id,task:'move'})
 const movedWake=b.queueWake(source.pane,'wake_coordinator','moving',movedWorker.id)
 trayA.length=0;trayB.length=0
 expect(s.transfer(source.id,target.id,false,[movedWorker.id])).toEqual([movedWorker.id])
 expect(trayA.filter(e=>e.type==='cancel_wake')).toMatchObject([{
  wake:{id:movedWake.id,pane:source.pane,coordinatorId:source.id,generation:source.generation},
 }])
 expect(trayB.filter(e=>e.type==='wake_coordinator')).toMatchObject([{
  wake:{id:movedWake.id,pane:target.pane,coordinatorId:target.id,generation:target.generation},
 }])
 const pending=b.queueWake(source.pane,'wake_coordinator','before disconnect',worker.id)
 trayA.length=0
 expect(s.detach(source)).toBe(true)
 expect(trayA.filter(e=>e.type==='cancel_wake')).toMatchObject([{
  wake:{id:pending.id,pane:source.pane,coordinatorId:source.id,generation:source.generation},
 }])
 expect(windowEvents.filter(e=>e.wake)).toEqual([])
})

test('unflagged ACP and native omp retain legacy wake routing',()=>{
 const b=setup(),s=b.sessions
 const legacyWindow=record(b.winSubs,launch.windowKey),legacyTray=record(b.traySubs,launch.pane)
 const owner=s.attach(launch)
 const worker=b.store.createWorker({...launch,coordinatorId:owner.id,task:'legacy'})
 const wake=b.queueWake(owner.pane,'wake_coordinator','legacy mail',worker.id)
 expect(legacyWindow.filter(e=>e.type==='wake_coordinator')).toMatchObject([{
  wake:{id:wake.id,pane:owner.pane,coordinatorId:owner.id,generation:owner.generation},
 }])
 expect(legacyTray.filter(e=>e.type==='wake_coordinator')).toEqual([])
 const nativeEvents=record(b.ompSubs,duplicate.pane),nativeWindow=record(b.winSubs,duplicate.windowKey),nativeTray=record(b.traySubs,duplicate.pane)
 const native=s.attach({...duplicate,provider:'omp',acpWakes:true})
 const nativeWorker=b.store.createWorker({...duplicate,agent:'omp',coordinatorId:native.id,task:'native'})
 const nativeWake=b.queueWake(native.pane,'wake_coordinator','native mail',nativeWorker.id)
 const stop=s.watch(native,'omp')
 try{
  s.wake(nativeWake)
  expect(nativeEvents.filter(e=>e.type==='wake_coordinator')).toMatchObject([{
   wake:{id:nativeWake.id,pane:native.pane,coordinatorId:native.id,generation:native.generation},
  }])
  expect(nativeWindow.filter(e=>e.wake)).toEqual([])
  expect(nativeTray.filter(e=>e.wake)).toEqual([])
 }finally{stop()}
})
