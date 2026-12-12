import {afterEach,test,expect,spyOn} from 'bun:test'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os';import {join} from 'node:path'
import {Broker} from '../src/broker'
import {AcpWorkerRuntime,mapMode} from '../src/acp-runtime'
import {callTool} from '../src/mcp-server'
import type {DispatchRecord,WorkerRecord} from '../src/types'
import {settledWorker} from './helpers/settled-worker'

const mock=join(process.cwd(),'tests','helpers','mock-worker-acp.ts')
function factory(){return (w:any,h:any,o:any)=>new AcpWorkerRuntime(w,h,{...o,command:[process.execPath,mock]}) as any}
let dir:string|undefined,broker:Broker|undefined
let releaseStdioHolder:(()=>void)|undefined
const priorBehavior=process.env.MOCK_WORKER_BEHAVIOR
afterEach(async()=>{
 try{
  releaseStdioHolder?.();releaseStdioHolder=undefined
  await broker?.stop()
 }finally{
  if(dir)rmSync(dir,{recursive:true,force:true})
  broker=undefined;dir=undefined
  if(priorBehavior===undefined)delete process.env.MOCK_WORKER_BEHAVIOR
  else process.env.MOCK_WORKER_BEHAVIOR=priorBehavior
 }
})
async function setup(behavior='report'){
 process.env.MOCK_WORKER_BEHAVIOR=behavior
 dir=mkdtempSync(join(tmpdir(),'orch-rt-'))
 broker=new Broker({dataDir:dir,quietGraceMs:20,runtimeFactory:factory()})
 return broker.start()
}
async function waitFor<T>(read:()=>T|undefined){
 const deadline=Date.now()+2000
 do{
  const value=read()
  if(value!==undefined&&value!==null)return value
  await Bun.sleep(10)
 }while(Date.now()<deadline)
 throw new Error('Timed out waiting for mock ACP')
}
test('codex runtime delegates to mock ACP, records tools/usage/report/wake',async()=>{
 const b=await setup('report')
 const r=await b.delegate({task:'do it',pane:'p',window_key:'p',model:'gpt-5.4',effort:'xhigh',mode:'full-access'})
 const w=await settledWorker(b,r.dispatch_id)
 expect(w.status).toBe('done');expect(w.summary).toContain('Finished prompt');expect(w.filesModified).toContain('src/a.ts');expect(w.toolCount).toBe(1);expect(w.tokens).toBe(3200);expect(w.contextPct).toBe(2);expect(w.executedModel).toBe('mock-model');expect(w.executedEffort).toBe('high')
 expect(w.currentDoing).toBe('Grep rg normal src/a.ts')
 const tool=b.store.tools(w.id)[0]
 expect(tool).toMatchObject({label:'Grep',target:'rg normal src/a.ts',state:'ok',files:['src/a.ts']})
 expect(tool.output).toStartWith('match\n');expect(tool.output).toHaveLength(2000)
 expect(b.store.pendingWakes('p')).toHaveLength(1)
},10000)
test('Codex workers keep inherited configuration when setting context and reasoning effort',async()=>{
 const b=await setup()
 const previous={CODEX_CONFIG:process.env.CODEX_CONFIG,MOCK_WORKER_RECEIPT:process.env.MOCK_WORKER_RECEIPT}
 const receipt=join(dir!,'worker.jsonl')
 try{
  process.env.MOCK_WORKER_RECEIPT=receipt
  process.env.CODEX_CONFIG=JSON.stringify({service_tier:'priority',model_reasoning_effort:'low'})
  for(const effort of [undefined,'high']){
   const r=await b.delegate({agent:'codex',task:'check settings',pane:'p',effort})
   expect((await settledWorker(b,r.dispatch_id)).status).toBe('done')
  }
  const sessions=readFileSync(receipt,'utf8').trim().split('\n').map(line=>JSON.parse(line)).filter(call=>call.method==='session/new')
  expect(sessions.map(call=>JSON.parse(call.codexConfig))).toEqual(['low','high'].map(model_reasoning_effort=>({
   model_context_window:1_000_000,service_tier:'priority',model_reasoning_effort,
  })))
 }finally{
  for(const [key,value] of Object.entries(previous)){
   if(value===undefined)delete process.env[key]
   else process.env[key]=value
  }
 }
})

test('mode mapping and follow-up reuses live runtime/session',async()=>{
 expect(mapMode('full-access')).toBe('agent-full-access');expect(mapMode('auto')).toBe('agent');expect(mapMode('read-only')).toBe('read-only')
 expect(mapMode('agent')).toBe('workspace-write')
 expect(mapMode('agent-full-access','claude')).toBe('bypassPermissions')
 expect(mapMode('read-only','agy')).toBe('plan')
 const b=await setup('report')
 const r=await b.delegate({task:'first',pane:'p'})
 await settledWorker(b,r.dispatch_id)
 const rt=b.runtimes.get(r.worker_id)!;expect(rt.sessionId).toBe('sess-1')
 const f=await b.sendToWorker(r.worker_id,'second')
 expect(f.reused_session).toBe(true)
 const follow=await waitFor(()=>b.store.dispatchesFor(r.worker_id).find(d=>d.followUpOf===r.dispatch_id))
 await settledWorker(b,follow.id)
 expect(b.runtimes.get(r.worker_id)).toBe(rt)
 expect(b.store.dispatchesFor(r.worker_id)).toHaveLength(2)
},10000)

test('read-only runtime approves titleless report_done permission and sends only the completion wake',async()=>{
 const b=await setup('report-permission')
 const r=await b.delegate({task:'Report completion',pane:'p',window_key:'win',mode:'read-only'})
 expect(await settledWorker(b,r.dispatch_id)).toMatchObject({status:'done',summary:'Finished prompt 1.'})
 expect(b.store.db.query('SELECT * FROM questions').all()).toHaveLength(0)
 expect(b.store.pendingWakes('win')).toMatchObject([{kind:'wake_coordinator',text:expect.stringContaining('Finished prompt 1.')}])
})

test('read-only runtime recovers the title of a workspace permission for the coordinator',async()=>{
 const b=await setup('write-permission')
 const r=await b.delegate({task:'Check a file write',pane:'p',window_key:'win',mode:'read-only'})
 const questions=b.store.db.query<{id:string;question:string},[]>("SELECT id, question FROM questions WHERE status = 'pending'")
 const question=await waitFor(()=>questions.get()??undefined)
 expect(question.question).toBe('Permission requested: Write foo.txt')
 expect(b.store.pendingWakes('win')[0]?.text).toContain(question.question)
 b.replyToWorker(question.id,'deny')
 expect(await waitFor(()=>b.store.worker(r.worker_id)?.output)).toContain('Permission cancelled.')
})

test.each([['hold','stopped',0],['report-hold','done',1]] as const)('closing an ACP worker with behavior %s preserves the %s outcome',async(behavior,status,wakes)=>{
 const b=await setup(behavior)
 const error=spyOn(b,'error')
 const {worker_id,dispatch_id}=await b.delegate({task:'Keep the ACP prompt open',pane:'p',window_key:'win'})
 await waitFor(()=>{
  const w=b.store.worker(worker_id)
  return w?.toolCount&&(status==='stopped'||w.status==='done')?w:undefined
 })
 expect(await callTool('stop_worker',{worker_id,close:true},{TERN_ORCH_BROKER:join(b.opts.dataDir,'broker.json')})).toEqual({ok:true})
 expect(await waitFor(()=>error.mock.calls[0]?.[2])).toContain('acp process exited')
 expect(b.store.worker(worker_id)?.status).toBe(status)
 expect(b.store.worker(worker_id)?.error).toBeUndefined()
 expect(b.store.dispatch(dispatch_id)?.status).toBe(status)
 expect(b.runtimes.has(worker_id)).toBe(false)
 expect(b.store.pendingWakes('win')).toHaveLength(wakes)
 expect(b.store.pendingWakes('win').some(wake=>wake.text.includes('acp process exited'))).toBe(false)
})

const protocolScript=`
const {spawn}=require('node:child_process')
const send=(value,done)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n',done)
const update=params=>send({method:'session/update',params})
let finalId
function receive(line){
 const {id,method,params}=JSON.parse(line)
 if(id===undefined)return
 let result={}
 if(method==='initialize')result={protocolVersion:1,agentCapabilities:{loadSession:true}}
 if(method==='session/new')result={sessionId:'root',models:{currentModelId:'root-model'}}
 if(method==='session/load'){
  update({sessionId:'root',update:{sessionUpdate:'subagent_update',sessionId:'replayed',state:{state:'running'}}})
  update({sessionId:'root',update:{sessionUpdate:'subagent_update',sessionId:'restored',state:{state:'idle'}}})
  send({id,result})
  update({sessionId:'restored',update:{sessionUpdate:'state_update',state:'running'}})
  return
 }
 if(method==='session/prompt'){
  for(const item of JSON.parse(params.prompt[0].text))update({sessionId:'root',update:item})
  result={stopReason:'end_turn'}
 }
 if(method==='test/update')update(params)
 if(method==='test/hold-stdio'){
  const hold='require("node:net").connect('+params.port+',"127.0.0.1").resume()'
  spawn(process.execPath,['-e',hold],{stdio:['ignore','inherit','inherit']}).unref()
 }
 if(method==='test/final-response'){finalId=id;return}
 if(method==='test/exit'){
  send({id:finalId,result:{final:true}},()=>process.stderr.write('transport fixture exit',()=>{
   process.stdin.pause()
   process.exit(0)
  }))
  return
 }
 send({id,result})
}
let input=''
process.stdin.setEncoding('utf8')
process.stdin.on('data',chunk=>{
 input+=chunk
 let end
 while((end=input.indexOf('\\n'))>=0){
  const line=input.slice(0,end)
  input=input.slice(end+1)
  receive(line)
 }
})
`
function protocolRuntime(agent='codex',acpSessionId?:string,exe=process.execPath){
 const worker:WorkerRecord={id:'w_test',name:'test',windowKey:'win',pane:'pane',task:'test',agent,mode:'full-access',
  status:'running',dismissed:false,createdAt:0,updatedAt:0,filesModified:[],toolCount:0,cwd:process.cwd(),acpSessionId}
 const dispatch:DispatchRecord={id:'d_test',workerId:worker.id,task:worker.task,status:'running',createdAt:0,reported:false}
 const messages:string[]=[],sessionChanges:Partial<WorkerRecord>[]=[]
 const runtime=new AcpWorkerRuntime(worker,{
  output:(_worker,_dispatch,_kind,text)=>{messages.push(text)},
  sessionReady:(_worker,patch)=>{sessionChanges.push(patch)},
  tool:()=>{},usage:()=>{},promptDone:()=>{},permission:async()=>({outcome:{outcome:'cancelled'}}),
  error:(_worker,_dispatch,message)=>{throw new Error(message)},
 },{brokerJsonPath:'',cliPath:'',bunExe:process.execPath,command:[exe,'-e',protocolScript]})
 return {
  runtime,messages,sessionChanges,
  start:(updates:object[]=[])=>runtime.start(dispatch,JSON.stringify(updates)),
  update:(sessionId:string,sessionUpdate:string,fields:object={})=>runtime.client!.request('test/update',{sessionId,update:{sessionUpdate,...fields}}),
 }
}

test('native child work survives the parent turn and late child output never mutates the parent',async()=>{
 const {runtime,start,update,messages,sessionChanges}=protocolRuntime()
 try{
  await start([{sessionUpdate:'agent_message_chunk',content:{text:'parent output'}},
   {sessionUpdate:'subagent_update',sessionId:'child',state:{state:'running'}}])
  expect(runtime.hasBackgroundWork).toBe(true)
  await update('root','subagent_update',{sessionId:'child',title:'renamed'})
  expect(runtime.hasBackgroundWork).toBe(true)
  await update('child','subagent_update',{sessionId:'grandchild',state:{state:'requires_action'}})
  await update('root','subagent_update',{sessionId:'child',state:{state:'idle'}})
  expect(runtime.hasBackgroundWork).toBe(true)
  await update('child','subagent_update',{sessionId:'grandchild',state:{state:'unknown'}})
  expect(runtime.hasBackgroundWork).toBe(false)
  await update('child','agent_message_chunk',{content:{text:'late child output'}})
  await update('child','config_option_update',{models:{currentModelId:'child-model'}})
  await update('child','session_info_update',{title:'child title'})
  expect(runtime.output).toBe('parent output')
  expect(messages).toEqual(['parent output'])
  expect(sessionChanges.flatMap(change=>change.executedModel?[change.executedModel]:[])).toEqual(['root-model'])
  expect(sessionChanges.some(change=>change.sessionTitle==='child title')).toBe(false)
 }finally{await runtime.stop()}
})

test('session load remembers child associations without treating replayed statuses as current',async()=>{
 const {runtime,start,update}=protocolRuntime('codex','root')
 try{
  await start()
  expect(runtime.hasBackgroundWork).toBe(true)
  await update('restored','state_update',{state:'idle'})
  expect(runtime.hasBackgroundWork).toBe(false)
 }finally{await runtime.stop()}
})

test('standard background inventory pins listed work but ignores ordinary foreground tools and terminal output',async()=>{
 const {runtime,start,update}=protocolRuntime()
 try{
  await start([{sessionUpdate:'tool_call',toolCallId:'shell',kind:'execute',status:'in_progress'}])
  await update('root','terminal_update',{terminalId:'shell',command:'check'})
  expect(runtime.hasBackgroundWork).toBe(false)
  await update('root','state_update',{state:'idle',background:[{type:'terminal',terminalId:'shell'},{type:'tool_call',toolCallId:'shell'}]})
  await update('root','tool_call_update',{toolCallId:'shell',status:'completed'})
  await update('root','terminal_update',{terminalId:'shell',capabilities:null})
  expect(runtime.hasBackgroundWork).toBe(true)
  await update('root','terminal_update',{terminalId:'shell',exitStatus:{exitCode:0}})
  await update('root','terminal_output_chunk',{terminalId:'shell',data:'bGF0ZQ=='})
  expect(runtime.hasBackgroundWork).toBe(false)
 }finally{await runtime.stop()}
})

test('Codex child states and AIR task lifecycle clear independently of tool results and progress patches',async()=>{
 const {runtime,start,update}=protocolRuntime()
 const collab=(status:string)=>({senderThreadId:'root',receiverThreadIds:['child'],agentsStates:{child:{status}}})
 try{
  await start([{sessionUpdate:'tool_call',toolCallId:'spawn',rawInput:collab('running')}])
  await update('root','tool_call_update',{toolCallId:'spawn',status:'completed'})
  expect(runtime.hasBackgroundWork).toBe(true)
  await update('root','async_task_spawned',{asyncTaskId:'task'})
  await update('root','async_task_state_update',{asyncTaskId:'task',state:'paused'})
  await update('root','tool_call_update',{toolCallId:'wait',rawInput:collab('completed')})
  expect(runtime.hasBackgroundWork).toBe(true)
  await update('root','async_task_state_update',{asyncTaskId:'task',state:'stopped'})
  await update('root','async_task_progress',{asyncTaskId:'task',summary:'late progress'})
  expect(runtime.hasBackgroundWork).toBe(false)
 }finally{await runtime.stop()}
})

test('Antigravity retains commands that outlive a successful parent turn until an exit arrives',async()=>{
 const {runtime,start,update}=protocolRuntime('agy')
 try{
  await start([
   {sessionUpdate:'tool_call',toolCallId:'foreground',name:'run_command',status:'in_progress'},
   {sessionUpdate:'tool_call_update',toolCallId:'foreground',status:'completed'},
   {sessionUpdate:'tool_call',toolCallId:'background',name:'run_command',status:'in_progress'},
  ])
  expect(runtime.hasBackgroundWork).toBe(true)
  await update('root','tool_call_update',{toolCallId:'background',rawOutput:{exit_code:1}})
  expect(runtime.hasBackgroundWork).toBe(false)
 }finally{await runtime.stop()}
})

test('the ACP client rejects pending and subsequent requests after transport exit',async()=>{
 const {runtime,start}=protocolRuntime('codex',undefined,Bun.which('node')??process.execPath)
 const connected=Promise.withResolvers<void>()
 const listener=Bun.listen({hostname:'127.0.0.1',port:0,socket:{open(){connected.resolve()},data(){}}})
 releaseStdioHolder=()=>listener.stop(true)
 try{
  await start([{sessionUpdate:'async_task_spawned',asyncTaskId:'task'}])
  expect(runtime.hasBackgroundWork).toBe(true)
  const client=runtime.client!
  await client.request('test/hold-stdio',{port:listener.port})
  await connected.promise
  const [final,exit]=await Promise.allSettled([
   client.request('test/final-response'),
   client.request('test/exit'),
  ])
  expect(final).toEqual({status:'fulfilled',value:{final:true}})
  expect(exit.status).toBe('rejected')
  if(exit.status==='rejected')expect(exit.reason.message).toContain('acp process exited: transport fixture exit')
  expect(runtime.hasBackgroundWork).toBe(false)
  const [subsequent]=await Promise.allSettled([client.request('session/prompt')])
  expect(subsequent.status).toBe('rejected')
  if(subsequent.status==='rejected')expect(subsequent.reason.message).toContain('acp process stopped')
 }finally{
  releaseStdioHolder?.();releaseStdioHolder=undefined
  await runtime.stop()
 }
})
