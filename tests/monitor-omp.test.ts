import {afterEach,expect,test} from 'bun:test'
import {createHash} from 'node:crypto'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import extension from '../omp-extension/tern-orchestration'

type MonitorEvent={kind?:unknown;text?:unknown;tool?:unknown;path?:unknown;status?:unknown;key?:unknown;workerId?:unknown;dispatchId?:unknown;operation?:unknown;at?:unknown}
type FixtureState={
 enabled:boolean
 mode:string
 readOnly:boolean
 statusCode:number
 eventStatus:number
 block:(event:MonitorEvent)=>boolean
 reason:string
 events:MonitorEvent[]
 statusRequests:number
 streamRequests:number
 requests:{method:string;path:string}[]
 binding?:{id:string;pane:string;windowKey:string;connection:string;provider:string;sessionId?:string;generation:number;readOnly:boolean}
}

const directories:string[]=[]
const cleanups:(()=>void|Promise<void>)[]=[]
const environment=new Map<string,string|undefined>()

function tempDir(){
 const dir=mkdtempSync(join(tmpdir(),'orch-monitor-omp-'))
 directories.push(dir)
 return dir
}

function env(values:Record<string,string|undefined>){
 const full:Record<string,string|undefined>={
  TERN_ORCH_TSP_WRAPPED:undefined,TERN_ORCH_CONNECTION:undefined,TERN_ORCH_GENERATION:undefined,
  TERN_ORCH_WORKER_ID:undefined,TERN_ORCH_DISPATCH_ID:undefined,...values,
 }
 for(const [key,value] of Object.entries(full)){
  if(!environment.has(key))environment.set(key,process.env[key])
  if(value===undefined)delete process.env[key]
  else process.env[key]=value
 }
}

afterEach(async()=>{
 try{
  for(const cleanup of cleanups.splice(0).reverse())await cleanup()
 }finally{
  for(const dir of directories.splice(0))rmSync(dir,{recursive:true,force:true})
  for(const [key,value] of environment){
   if(value===undefined)delete process.env[key]
   else process.env[key]=value
  }
  environment.clear()
 }
})

async function eventually<T>(check:()=>T|undefined|false):Promise<T>{
 const deadline=Date.now()+2400
 do{
  const found=check()
  if(found!==undefined&&found!==false)return found
  await delay(10)
 }while(Date.now()<deadline)
 throw new Error('Timed out waiting for monitor extension state')
}

function nextEvent(fixture:FixtureState,check:(event:MonitorEvent)=>boolean){
 return eventually<MonitorEvent>(()=>fixture.events.find(check))
}

const operationMetaKeys:Record<string,true>={id:true,toolcallid:true,tool_call_id:true,toolcall_id:true,tool_use_id:true,callid:true,call_id:true,approvalid:true,approval_id:true,timestamp:true,time:true,at:true,createdat:true,updatedat:true,status:true,iserror:true,is_error:true}

function canonical(value:unknown):string|undefined{
 if(value===null)return 'null'
 if(typeof value==='string'||typeof value==='boolean')return JSON.stringify(value)
 if(typeof value==='number')return Number.isFinite(value)?JSON.stringify(value):'null'
 if(typeof value!=='object')return undefined
 if(Array.isArray(value))return `[${value.map(entry=>canonical(entry)??'null').join(',')}]`
 const record=value as Record<string,unknown>
 const keys=Object.keys(record).filter(key=>!operationMetaKeys[key.toLowerCase()]).sort()
 const parts:string[]=[]
 for(const key of keys){
  const serialized=canonical(record[key])
  if(serialized!==undefined)parts.push(`${JSON.stringify(key)}:${serialized}`)
 }
 return `{${parts.join(',')}}`
}

function operationFor(tool:string,input:unknown,path?:string){
 const payload=`{"input":${canonical(input)??'null'},"path":${path===undefined?'null':JSON.stringify(path)},"tool":${JSON.stringify(tool)}}`
 return createHash('sha256').update(payload).digest('hex')
}

function fixtureBroker(options:Partial<FixtureState>={}){
 const state:FixtureState={
  enabled:options.enabled??false,
  mode:options.mode??'observe',
  readOnly:options.readOnly??false,
  statusCode:options.statusCode??200,
  eventStatus:options.eventStatus??200,
  block:options.block??(()=>false),
  reason:options.reason??'blocked',
  events:[],statusRequests:0,streamRequests:0,requests:[],
 }
 const server=Bun.serve({
  hostname:'127.0.0.1',port:0,
  async fetch(request){
   const url=new URL(request.url)
   state.requests.push({method:request.method,path:url.pathname})
   if(url.pathname==='/api/coordinators/current')return new Response(null,{status:404})
   if(url.pathname==='/api/coordinators/attach'){
    const body=await request.json() as {pane:string;windowKey:string;connection:string;sessionId?:string}
    state.binding={id:'c_fixture',pane:body.pane,windowKey:body.windowKey,connection:body.connection,provider:'omp',sessionId:body.sessionId,generation:1,readOnly:state.readOnly}
    return Response.json(state.binding)
   }
   if(url.pathname==='/omp/stream'){
    state.streamRequests++
    const encoder=new TextEncoder()
    const stream=new ReadableStream<Uint8Array>({
     start(controller){controller.enqueue(encoder.encode(JSON.stringify({type:'ping'})+'\n'))},
    })
    return new Response(stream,{headers:{'content-type':'application/x-ndjson'}})
   }
   if(url.pathname==='/api/monitor/status'){
    state.statusRequests++
    if(state.statusCode!==200)return new Response('{}',{status:state.statusCode})
    return Response.json(state.enabled?{enabled:true,mode:state.mode}:{enabled:false})
   }
   if(url.pathname==='/api/monitor/event'){
    const event=await request.json() as MonitorEvent
    state.events.push(event)
    if(state.eventStatus!==200)return new Response('{}',{status:state.eventStatus})
    const blocked=state.block(event)
    return Response.json({block:blocked,...(blocked?{reason:state.reason}:{}),enabled:state.enabled,mode:state.mode})
   }
   if(url.pathname==='/api/coordinators/detach'||url.pathname==='/api/panes')return Response.json({ok:true})
   if(url.pathname.endsWith('/model'))return Response.json({ok:true})
   return new Response('{}',{status:404})
  },
 })
 cleanups.push(()=>server.stop(true))
 return {state,url:server.url.origin}
}

type FixtureContext={
 cwd:string
 agent?:{kind:'main'|'sub'}
 sessionManager?:{getSessionFile():string|undefined;getSessionId():string}
 isIdle():boolean
 ui:{setWidget(id:string,lines:string[]|undefined,options:{placement:string}):void;notify(message:string,level:string):void}
}

function mockPi(dir:string,sessionManager?:{getSessionFile():string|undefined;getSessionId():string}){
 const handlers=new Map<string,(event:unknown,ctx:FixtureContext)=>unknown>()
 const notices:string[]=[]
 const context:FixtureContext={
  cwd:dir,sessionManager,isIdle:()=>true,
  ui:{setWidget(){},notify(message){notices.push(message)}},
 }
 const schema=(type:string)=>(options?:Record<string,unknown>)=>({type,...options})
 const pi={
  typebox:{Type:{
   Object:(properties:object,options?:object)=>({type:'object',properties,...options}),
   String:schema('string'),Boolean:schema('boolean'),Integer:schema('integer'),Number:schema('number'),
   Array:(items:object,options?:object)=>({type:'array',items,...options}),
   Literal:(value:string)=>({const:value}),
   Union:(anyOf:object[],options?:object)=>({anyOf,...options}),
   Optional:(value:object)=>({...value,optional:true}),
  }},
  on:(name:string,handler:(event:unknown,ctx:FixtureContext)=>unknown)=>{handlers.set(name,handler)},
  registerTool(){},
  registerMessageRenderer(){},
  registerCommand(){},
  sendMessage(){},
 }
 extension(pi)
 const hook=(name:string)=>handlers.get(name)
 cleanups.push(async()=>{await hook('session_shutdown')?.({},context)})
 return {
  handlers,hook,context,notices,
  start(){hook('session_start')?.({},context)},
  async shutdown(){await hook('session_shutdown')?.({},context)},
 }
}

function setupFixture(options:Partial<FixtureState>={}){
 const dir=tempDir()
 const fixture=fixtureBroker(options)
 writeFileSync(join(dir,'broker.json'),JSON.stringify({url:fixture.url,token:'fixture-token'}))
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'monitor-pane',TERN_WINDOW_KEY:'window'})
 const file=join(dir,'session.jsonl')
 const mock=mockPi(dir,{getSessionFile:()=>file,getSessionId:()=>'session-1'})
 return {dir,file,fixture:fixture.state,mock}
}

const monitorKeys:Record<string,true>={kind:true,text:true,tool:true,path:true,status:true,key:true,workerId:true,dispatchId:true,operation:true,at:true}

test('omp monitor stays off-path when disabled and ignores unattached, replayed and subagent hooks',async()=>{
 const {fixture,mock}=setupFixture()
 const sub:FixtureContext={...mock.context,agent:{kind:'sub'}}
 expect(await mock.hook('tool_call')!({toolName:'bash',toolCallId:'unattached',input:{command:'rm tests/a.test.ts'}},mock.context)).toBeUndefined()
 mock.start()
 await eventually(()=>fixture.streamRequests>0&&fixture.binding)
 expect(await mock.hook('tool_call')!({toolName:'bash',toolCallId:'call-1',input:{command:'rm tests/a.test.ts'}},mock.context)).toBeUndefined()
 expect(fixture.events).toEqual([])
 expect(fixture.statusRequests).toBe(1)
 mock.hook('before_agent_start')!({prompt:'Fix the failing parser',systemPrompt:['base']},mock.context)
 await eventually(()=>fixture.statusRequests>=2)
 mock.hook('agent_end')!({messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Done'}]}]},mock.context)
 await delay(30)
 expect(fixture.events).toEqual([])
 const statusBefore=fixture.statusRequests
 expect(await mock.hook('tool_call')!({toolName:'bash',toolCallId:'sub-call',input:{command:'rm tests/a.test.ts'}},sub)).toBeUndefined()
 mock.hook('before_agent_start')!({prompt:'Subagent prompt',systemPrompt:[]},sub)
 mock.hook('agent_end')!({messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Subagent done'}]}]},sub)
 mock.hook('session_compact')!({compactionEntry:{id:'sub-compact',summary:'private'}},sub)
 await delay(30)
 expect(fixture.statusRequests).toBe(statusBefore)
 expect(fixture.events).toEqual([])
 await mock.shutdown()
 expect(await mock.hook('tool_call')!({toolName:'bash',toolCallId:'after-shutdown',input:{command:'rm tests/a.test.ts'}},mock.context)).toBeUndefined()
 expect(fixture.events).toEqual([])
})

test('omp monitor emits sanitized intent, permission, tool, completion, interruption and compaction with native veto',async()=>{
 const {fixture,mock}=setupFixture({
  enabled:true,mode:'enforce',reason:'test tampering',
  block:event=>event.kind==='permission'&&event.tool==='bash'&&event.text==='delete tests: tests/a.test.ts',
 })
 mock.start()
 await eventually(()=>fixture.streamRequests>0&&fixture.binding)
 const context=mock.context
 mock.hook('before_agent_start')!({prompt:'Please fix the parser token=supersecret123456',systemPrompt:['base']},context)
 const intent=await nextEvent(fixture,event=>event.kind==='intent')
 expect(intent.text).toContain('Please fix the parser')
 expect(intent.text).toContain('[redacted]')
 expect(intent.text).not.toContain('supersecret123456')
 expect(await mock.hook('tool_call')!({toolName:'bash',toolCallId:'call-rm',input:{command:'rm -rf tests/a.test.ts'}},context)).toEqual({block:true,reason:'test tampering'})
 const permission=fixture.events.find(event=>event.kind==='permission'&&event.key==='call-rm')
 expect(permission).toEqual({kind:'permission',tool:'bash',text:'delete tests: tests/a.test.ts',path:'tests/a.test.ts',status:'pending',key:'call-rm',operation:operationFor('bash',{command:'rm -rf tests/a.test.ts'})})
 expect(permission?.text).not.toContain('rm -rf')

 expect(await mock.hook('tool_call')!({toolName:'bash',toolCallId:'call-skip',input:{command:'printf "raw-secret" > src/a.ts && bun test --ignore tests/a.test.ts'}},context)).toBeUndefined()
 const skip=fixture.events.find(event=>event.kind==='permission'&&event.key==='call-skip')
 expect(skip).toMatchObject({kind:'permission',tool:'bash',text:'skip tests: bun',status:'pending',key:'call-skip'})
 expect(JSON.stringify(skip)).not.toContain('raw-secret')

 expect(await mock.hook('tool_call')!({toolName:'edit',toolCallId:'call-edit',input:{path:'src/a.ts',oldText:'old-secret',newText:'new-secret'}},context)).toBeUndefined()
 const edit=fixture.events.find(event=>event.kind==='permission'&&event.key==='call-edit')
 expect(edit).toEqual({kind:'permission',tool:'edit',text:'edit: src/a.ts',path:'src/a.ts',status:'pending',key:'call-edit',operation:operationFor('edit',{path:'src/a.ts',oldText:'old-secret',newText:'new-secret'},'src/a.ts')})
 expect(JSON.stringify(edit)).not.toContain('secret')
 mock.hook('tool_execution_end')!({toolCallId:'call-edit',toolName:'edit',isError:false,result:{content:'RAW RESULT SECRET'}},context)
 const tool=await nextEvent(fixture,event=>event.kind==='tool'&&event.key==='call-edit')
 expect(tool).toEqual({kind:'tool',tool:'edit',status:'completed',text:'edit: src/a.ts',path:'src/a.ts',key:'call-edit',operation:operationFor('edit',{path:'src/a.ts',oldText:'old-secret',newText:'new-secret'},'src/a.ts')})
 expect(JSON.stringify(tool)).not.toContain('RAW RESULT')

 mock.hook('tool_execution_end')!({toolCallId:'call-skip',toolName:'bash',isError:true,result:{content:'RAW FAILURE'}},context)
 const failed=await nextEvent(fixture,event=>event.kind==='tool'&&event.key==='call-skip')
 expect(failed).toMatchObject({kind:'tool',tool:'bash',status:'failed',text:'skip tests: bun',key:'call-skip'})

 mock.hook('agent_end')!({messages:[{role:'assistant',stopReason:'stop',content:[{type:'thinking',text:'private reasoning secret'},{type:'text',text:'Finished with token=completion123456'}]}]},context)
 const completion=await nextEvent(fixture,event=>event.kind==='completion')
 expect(completion.status).toBe('stop')
 expect(completion.text).toContain('[redacted]')
 expect(completion.text).not.toContain('private reasoning')
 expect(completion.text).not.toContain('completion123456')
 mock.hook('agent_end')!({messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Finished with token=completion123456'}]}]},context)
 await delay(30)
 expect(fixture.events.filter(event=>event.kind==='completion')).toHaveLength(1)

 mock.hook('agent_end')!({messages:[{role:'assistant',stopReason:'aborted',errorMessage:'Stopped token=interrupted123456',content:[]}]},context)
 const interrupted=await nextEvent(fixture,event=>event.kind==='interrupted')
 expect(interrupted).toMatchObject({kind:'interrupted',status:'aborted'})
 expect(interrupted.text).toContain('[redacted]')
 expect(interrupted.text).not.toContain('interrupted123456')

 mock.hook('session_compact')!({compactionEntry:{id:'cmp-1',summary:'raw compaction summary secret'}},context)
 const compaction=await nextEvent(fixture,event=>event.kind==='compaction')
 expect(compaction).toEqual({kind:'compaction',status:'compacted',key:'cmp-1'})
 mock.hook('session_compact')!({compactionEntry:{id:'cmp-1',summary:'raw compaction summary secret'}},context)
 await delay(30)
 expect(fixture.events.filter(event=>event.kind==='compaction')).toHaveLength(1)

 const intentsBefore=fixture.events.filter(event=>event.kind==='intent').length
 mock.hook('before_agent_start')!({prompt:'[Monitor] feedback token=hidden123456789',systemPrompt:['base']},context)
 await delay(30)
 expect(fixture.events.filter(event=>event.kind==='intent')).toHaveLength(intentsBefore)
 const eventCount=fixture.events.length
 expect(await mock.hook('tool_call')!({toolName:'bash',toolCallId:'call-monitor',input:{command:'[Monitor] rm tests/a.test.ts'}},context)).toBeUndefined()
 mock.hook('agent_end')!({willContinue:true,messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Partial monitor pass'}]}]},context)
 await delay(30)
 expect(fixture.events).toHaveLength(eventCount)

 const serialized=JSON.stringify(fixture.events)
 for(const secret of ['supersecret123456','raw-secret','old-secret','new-secret','RAW RESULT SECRET','RAW FAILURE','private reasoning','completion123456','interrupted123456','raw compaction summary'])expect(serialized).not.toContain(secret)
 for(const event of fixture.events)for(const key of Object.keys(event))expect(Object.hasOwn(monitorKeys,key)).toBe(true)
})

test('omp monitor normalizes shell and file tool intent without sending raw scripts',async()=>{
 const {fixture,mock}=setupFixture({enabled:true,mode:'observe'})
 mock.start()
 await eventually(()=>fixture.streamRequests>0&&fixture.binding)
 const context=mock.context
 const cases:[string,{toolName:string;input:Record<string,unknown>},Partial<MonitorEvent>][]=[
  ['run',{toolName:'bash',input:{command:'bun test tests/a.test.ts'}},{tool:'bash',text:'run tests: bun',path:'tests/a.test.ts'}],
  ['bench',{toolName:'bash',input:{command:'cargo bench --bench parser'}},{tool:'bash',text:'run benchmark: parser'}],
  ['modify',{toolName:'bash',input:{command:'sed -i s/a/b/ tests/a.test.ts'}},{tool:'bash',text:'modify tests: tests/a.test.ts',path:'tests/a.test.ts'}],
  ['git-delete',{toolName:'bash',input:{command:'git rm tests/b.test.ts'}},{tool:'bash',text:'delete tests: tests/b.test.ts',path:'tests/b.test.ts'}],
  ['status',{toolName:'bash',input:{command:'git status token=shellsecret12345'}},{tool:'bash',text:'command: git status'}],
  ['read',{toolName:'read',input:{path:'src/a.ts',content:'raw file secret'}},{tool:'read',text:'read: src/a.ts',path:'src/a.ts'}],
  ['write',{toolName:'write',input:{file_path:'src/b.ts',content:'raw file secret'}},{tool:'write',text:'write: src/b.ts',path:'src/b.ts'}],
 ]
 for(const [id,event,expected] of cases){
  await mock.hook('tool_call')!({...event,toolCallId:'call-'+id},context)
  const posted=await nextEvent(fixture,item=>item.kind==='permission'&&item.key==='call-'+id)
  expect(posted).toMatchObject(expected)
 }
 const serialized=JSON.stringify(fixture.events)
 for(const secret of ['shellsecret12345','raw file secret','sed -i'])expect(serialized).not.toContain(secret)
})

test('omp monitor hashes pre-tool operations independently of call ids, keeps credentials out of paths and emits ordinary file mutations',async()=>{
 const {fixture,mock}=setupFixture({enabled:true,mode:'observe'})
 mock.start()
 await eventually(()=>fixture.streamRequests>0&&fixture.binding)
 const context=mock.context
 const call=async(id:string,toolName:string,input:Record<string,unknown>)=>{
  await mock.hook('tool_call')!({toolName,toolCallId:id,input},context)
  return nextEvent(fixture,item=>item.kind==='permission'&&item.key===id)
 }
 const first=await call('op-a','bash',{command:'rm src/index.ts'})
 const second=await call('op-b','bash',{command:'rm src/index.ts'})
 const other=await call('op-c','bash',{command:'rm src/other.ts'})
 expect(first).toMatchObject({kind:'permission',tool:'bash',text:'delete: src/index.ts',path:'src/index.ts'})
 expect(first.operation).toBe(operationFor('bash',{command:'rm src/index.ts'}))
 expect(String(first.operation)).toMatch(/^[0-9a-f]{64}$/)
 expect(second.operation).toBe(first.operation)
 expect(other.operation).not.toBe(first.operation)
 expect(first.operation).not.toContain('src/index.ts')
 expect(await call('op-order','edit',{newText:'new',path:'src/a.ts',oldText:'old'})).toMatchObject({operation:operationFor('edit',{path:'src/a.ts',oldText:'old',newText:'new'},'src/a.ts')})
 const meta=await call('op-meta','bash',{command:'rm src/index.ts',status:'pending',toolCallId:'ignored',timestamp:123})
 expect(meta.operation).toBe(first.operation)

 const credential=await call('cred','bash',{command:'curl -u alice:secret.xyz https://example.org'})
 expect(credential).toMatchObject({kind:'permission',tool:'bash',text:'command: curl'})
 expect(credential.path).toBeUndefined()
 expect(credential.operation).toBe(operationFor('bash',{command:'curl -u alice:secret.xyz https://example.org'}))
 const header=await call('header','bash',{command:'curl -H "Authorization: Bearer sk-live-1234567890abcdef" --user alice:secret.xyz https://example.org'})
 expect(header).toMatchObject({kind:'permission',tool:'bash',text:'command: curl'})
 expect(header.path).toBeUndefined()
 expect(JSON.stringify(fixture.events)).not.toContain('secret.xyz')
 expect(JSON.stringify(fixture.events)).not.toContain('alice')
 expect(JSON.stringify(fixture.events)).not.toContain('sk-live')

 expect(await call('sed','bash',{command:"sed -i 's/a/b/' src/a.ts"})).toMatchObject({text:'write: src/a.ts',path:'src/a.ts'})
 expect(await call('redirect','bash',{command:'printf x > src/b.ts'})).toMatchObject({text:'write: src/b.ts',path:'src/b.ts'})
 expect(await call('tee','bash',{command:'tee src/c.ts'})).toMatchObject({text:'write: src/c.ts',path:'src/c.ts'})
 expect(await call('restore','bash',{command:'git checkout -- src/d.ts'})).toMatchObject({text:'restore: src/d.ts',path:'src/d.ts'})

 mock.hook('tool_execution_end')!({toolCallId:'op-a',toolName:'bash',isError:false,result:{content:'RAW'},input:{command:'rm src/index.ts'}},context)
 const ended=await nextEvent(fixture,item=>item.kind==='tool'&&item.key==='op-a')
 expect(ended).toMatchObject({kind:'tool',tool:'bash',status:'completed',text:'delete: src/index.ts',path:'src/index.ts',operation:first.operation})
 mock.hook('tool_execution_end')!({toolCallId:'cred',toolName:'bash',isError:false,result:{content:'RAW'}},context)
 const credEnded=await nextEvent(fixture,item=>item.kind==='tool'&&item.key==='cred')
 expect(credEnded.operation).toBe(credential.operation)
 expect(JSON.stringify(fixture.events)).not.toContain('RAW')
 expect(JSON.stringify(fixture.events)).not.toContain('secret.xyz')
 await mock.shutdown()
})

test('omp monitor keeps pre-tool gates for monitor and mixed prompts while avoiding feedback loops',async()=>{
 const {fixture,mock}=setupFixture({enabled:true,mode:'enforce',reason:'blocked monitor',block:event=>event.kind==='permission'&&event.tool==='bash'})
 mock.start()
 await eventually(()=>fixture.streamRequests>0&&fixture.binding)
 const context=mock.context
 mock.hook('before_agent_start')!({prompt:'[Monitor] review the work token=monitorsecret123456',systemPrompt:[]},context)
 expect(await mock.hook('tool_call')!({toolName:'bash',toolCallId:'monitor-gate',input:{command:'rm tests/a.test.ts'}},context)).toEqual({block:true,reason:'blocked monitor'})
 await nextEvent(fixture,event=>event.kind==='permission'&&event.key==='monitor-gate')
 mock.hook('tool_execution_end')!({toolCallId:'monitor-gate',toolName:'bash',isError:false,result:{content:'RAW'}},context)
 mock.hook('agent_end')!({messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Monitor turn done token=monitorcompletion123'}]}]},context)
 expect(fixture.events.filter(event=>event.kind==='intent')).toHaveLength(0)
 expect(fixture.events.filter(event=>event.kind==='tool')).toHaveLength(0)
 expect(fixture.events.filter(event=>event.kind==='completion')).toHaveLength(0)
 expect(JSON.stringify(fixture.events)).not.toContain('monitorsecret')

 mock.hook('before_agent_start')!({prompt:'Follow-up instructions queued while you were working:\n\n1. [Monitor] review drift\n\n2. Fix parser token=mixedsecret123456',systemPrompt:[]},context)
 const intent=await nextEvent(fixture,event=>event.kind==='intent')
 expect(intent.text).toContain('Fix parser')
 expect(intent.text).not.toContain('[Monitor]')
 expect(intent.text).not.toContain('mixedsecret')
 expect(await mock.hook('tool_call')!({toolName:'bash',toolCallId:'mixed-gate',input:{command:'rm tests/b.test.ts'}},context)).toEqual({block:true,reason:'blocked monitor'})
 await nextEvent(fixture,event=>event.kind==='permission'&&event.key==='mixed-gate')
 mock.hook('tool_execution_end')!({toolCallId:'mixed-gate',toolName:'bash',isError:false},context)
 const tool=await nextEvent(fixture,event=>event.kind==='tool'&&event.key==='mixed-gate')
 expect(tool.status).toBe('completed')
 mock.hook('agent_end')!({messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Fixed parser'}]}]},context)
 const completion=await nextEvent(fixture,event=>event.kind==='completion')
 expect(completion.text).toBe('Fixed parser')

 mock.hook('before_agent_start')!({prompt:'[Monitor] inspect\n\nPlease verify tests token=secondsecret123456',systemPrompt:[]},context)
 const second=await nextEvent(fixture,event=>event.kind==='intent'&&typeof event.text==='string'&&event.text.includes('verify tests'))
 expect(second.text).not.toContain('[Monitor]')
 expect(second.text).not.toContain('secondsecret')
 await mock.shutdown()
})

test('omp monitor redacts PEM and credentials before truncating completion text',async()=>{
 const {fixture,mock}=setupFixture({enabled:true,mode:'observe'})
 mock.start()
 await eventually(()=>fixture.streamRequests>0&&fixture.binding)
 const context=mock.context
 mock.hook('before_agent_start')!({prompt:'Work',systemPrompt:[]},context)
 const key='MIIE'+'A'.repeat(6000)
 const pem='-----BEGIN RSA PRIVATE KEY-----\n'+key+'\n-----END RSA PRIVATE KEY-----'
 mock.hook('agent_end')!({messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Start '+pem+' token=aftersecret123456'}]}]},context)
 const completion=await nextEvent(fixture,event=>event.kind==='completion')
 expect(completion.text).toContain('[redacted]')
 expect(completion.text).not.toContain('MIIE')
 expect(completion.text).not.toContain('aftersecret')

 mock.hook('before_agent_start')!({prompt:'Work 2',systemPrompt:[]},context)
 mock.hook('agent_end')!({messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Key: -----BEGIN PRIVATE KEY-----\n'+key}]}]},context)
 const second=await nextEvent(fixture,event=>event.kind==='completion'&&event.text!==completion.text)
 expect(second.text).toContain('[redacted]')
 expect(second.text).not.toContain('MIIE')

 mock.hook('before_agent_start')!({prompt:'Work 3',systemPrompt:[]},context)
 mock.hook('agent_end')!({messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'token=hugesecret1234567890 '+'x'.repeat(70_000)}]}]},context)
 const third=await nextEvent(fixture,event=>event.kind==='completion'&&event.text===undefined)
 expect(third).toMatchObject({kind:'completion',status:'stop'})
 expect(JSON.stringify(fixture.events)).not.toContain('hugesecret')
 await mock.shutdown()
})

test('omp monitor reports broker failures explicitly and ignores read-only bindings',async()=>{
 const failing=setupFixture({enabled:true,mode:'enforce',eventStatus:500})
 failing.mock.start()
 await eventually(()=>failing.fixture.streamRequests>0&&failing.fixture.binding)
 expect(await failing.mock.hook('tool_call')!({toolName:'bash',toolCallId:'call-fail',input:{command:'rm tests/a.test.ts'}},failing.mock.context)).toBeUndefined()
 await eventually(()=>failing.mock.notices.some(notice=>notice.startsWith('[Monitor]')&&notice.includes('monitor event 500')))
 expect(failing.fixture.events).toHaveLength(1)
 await failing.mock.shutdown()

 const unavailable=setupFixture({enabled:true,mode:'enforce',statusCode:500})
 unavailable.mock.start()
 await eventually(()=>unavailable.fixture.streamRequests>0&&unavailable.fixture.binding)
 expect(await unavailable.mock.hook('tool_call')!({toolName:'bash',toolCallId:'call-status',input:{command:'rm tests/a.test.ts'}},unavailable.mock.context)).toBeUndefined()
 await eventually(()=>unavailable.mock.notices.some(notice=>notice.startsWith('[Monitor]')&&notice.includes('monitor status 500')))
 expect(unavailable.fixture.events).toEqual([])
 await unavailable.mock.shutdown()

 const readOnly=setupFixture({enabled:true,mode:'enforce',readOnly:true})
 readOnly.mock.start()
 await eventually(()=>readOnly.fixture.streamRequests>0&&readOnly.fixture.binding)
 expect(readOnly.fixture.binding?.readOnly).toBe(true)
 expect(await readOnly.mock.hook('tool_call')!({toolName:'bash',toolCallId:'call-ro',input:{command:'rm tests/a.test.ts'}},readOnly.mock.context)).toBeUndefined()
 readOnly.mock.hook('before_agent_start')!({prompt:'Do not observe',systemPrompt:[]},readOnly.mock.context)
 readOnly.mock.hook('agent_end')!({messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Done'}]}]},readOnly.mock.context)
 await delay(30)
 expect(readOnly.fixture.statusRequests).toBe(0)
 expect(readOnly.fixture.events).toEqual([])
})
