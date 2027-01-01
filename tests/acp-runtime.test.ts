import {afterEach,beforeEach,test,expect,spyOn} from 'bun:test'
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os';import {join} from 'node:path'
import {Broker} from '../src/broker'
import {Store} from '../src/db'
import {AcpClient} from '../src/acp-client'
import {AcpWorkerRuntime,mapMode,type RuntimeStartOptions} from '../src/acp-runtime'
import {handoffMode,isGenericProvider,matchingModeIds} from '../src/provider-profiles'
import {callTool} from '../src/mcp-server'
import {SupervisedProcess} from '../src/supervised-process'
import {WorkerQuestion} from '../src/worker-questions'
import type {DispatchRecord,ToolUpdate,WorkerRecord} from '../src/types'
import {settledWorker} from './helpers/settled-worker'

const mock=join(process.cwd(),'tests','helpers','mock-worker-acp.ts')
function factory(){return (w:any,h:any,o:any)=>new AcpWorkerRuntime(w,h,{...o,command:[process.execPath,mock]}) as any}
let dir:string|undefined,broker:Broker|undefined
let releaseStdioHolder:(()=>void)|undefined
const priorBehavior=process.env.MOCK_WORKER_BEHAVIOR
const priorSteeringBridge=process.env.TERN_ORCH_STEERING_BRIDGE
beforeEach(()=>{delete process.env.TERN_ORCH_STEERING_BRIDGE})
afterEach(async()=>{
 try{
  releaseStdioHolder?.();releaseStdioHolder=undefined
  await broker?.stop()
 }finally{
  if(dir)rmSync(dir,{recursive:true,force:true})
  broker=undefined;dir=undefined
  if(priorBehavior===undefined)delete process.env.MOCK_WORKER_BEHAVIOR
  else process.env.MOCK_WORKER_BEHAVIOR=priorBehavior
  if(priorSteeringBridge===undefined)delete process.env.TERN_ORCH_STEERING_BRIDGE
  else process.env.TERN_ORCH_STEERING_BRIDGE=priorSteeringBridge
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
 expect(tool).toMatchObject({label:'Grep',target:'rg  normal\n src/a.ts',state:'ok',files:['src/a.ts']})
 expect(tool.output).toStartWith('match\n');expect(tool.output).toHaveLength(2000)
 expect(b.store.pendingWakes('p')).toHaveLength(1)
},10000)
function strictSteerScript(dirPath:string,receipt:string,outcome:string){
 const script=join(dirPath,'strict-steer-mock.ts')
 writeFileSync(script,[
  "import {appendFileSync} from 'node:fs'",
  "let buf='',held,prompts=0",
  "const send=x=>process.stdout.write(JSON.stringify(x)+'\\n')",
  "const notify=update=>send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'sess-1',update}})",
  "const outcome="+JSON.stringify(outcome),
  "process.stdin.on('data',d=>{buf+=d.toString();let i;while((i=buf.indexOf('\\n'))>=0){const line=buf.slice(0,i).trim();buf=buf.slice(i+1);if(!line)continue;const m=JSON.parse(line);if(m.method)appendFileSync("+JSON.stringify(receipt)+",JSON.stringify({method:m.method,params:m.params})+'\\n');if(m.method==='initialize')send({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,_meta:outcome!=='unsupported'?{steering:{supported:true}}:undefined}});else if(m.method==='session/new')send({jsonrpc:'2.0',id:m.id,result:{sessionId:'sess-1',modes:{availableModes:[{id:'plan'}],currentModeId:'plan'}}});else if(m.method==='session/set_mode'){notify({sessionUpdate:'current_mode_update',currentModeId:m.params.modeId});send({jsonrpc:'2.0',id:m.id,result:{}})}else if(m.method==='_session/steering'){if(outcome==='rejected')send({jsonrpc:'2.0',id:m.id,error:{code:-32600,message:'Turn cannot be steered'}});else send({jsonrpc:'2.0',id:m.id,result:{outcome,reason:outcome==='promptRequired'?'noRunningTurn':undefined}})}else if(m.method==='session/prompt'){prompts++;notify({sessionUpdate:'tool_call',toolCallId:'tc1',title:'Grep'});if(prompts===1){held=m.id;notify({sessionUpdate:'tool_call',toolCallId:'command',name:'run_command',status:'in_progress'})}else{notify({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'mock output '+prompts}});send({jsonrpc:'2.0',id:m.id,result:{stopReason:'end_turn'}})}}else if(m.method==='test/finish'&&held!==undefined){send({jsonrpc:'2.0',id:held,result:{stopReason:'end_turn'}});held=undefined;send({jsonrpc:'2.0',id:m.id,result:{}})}else if(m.id!==undefined)send({jsonrpc:'2.0',id:m.id,result:{}})}})",
 ].join('\n'))
 return script
}
test.each([
 ...['injected','promptRequired','failed','rejected','unsupported','startedNewTurn'].map(outcome=>['codex',outcome]),
 ['claude','injected'],['claude','unsupported'],
 ...['injected','queued','promptRequired','rejected','unsupported'].map(outcome=>['zcode',outcome]),
])('%s steering: %s delivers exactly once',async(agent,outcome)=>{
 const strict=agent==='zcode'
 dir=mkdtempSync(join(tmpdir(),'orch-rt-'))
 writeFileSync(join(dir,'kv.json'),JSON.stringify({preferences:{TERN_ORCH_STEERING_BRIDGE:'0'}}))
 const receipt=join(dir,'steering.jsonl'),previous=process.env.MOCK_WORKER_RECEIPT
 const script=strict?strictSteerScript(dir,receipt,outcome):mock
 try{
  process.env.MOCK_WORKER_BEHAVIOR=`steer-${outcome}`
  process.env.MOCK_WORKER_RECEIPT=receipt
  broker=new Broker({dataDir:dir,quietGraceMs:20,runtimeFactory:(w:any,h:any,o:any)=>new AcpWorkerRuntime(w,h,{...o,command:[process.execPath,script]}) as any})
  const b=await broker.start()
  const {worker_id,dispatch_id}=await b.delegate({agent,mode:'read-only',task:'Initial task',pane:'p'})
  await waitFor(()=>b.store.worker(worker_id)?.toolCount===2?true:undefined)
  const rt=b.runtimes.get(worker_id) as AcpWorkerRuntime
  const advertised=outcome!=='unsupported'
  expect(rt.supportsSteer).toBe(advertised)
  const task='Only change the parser'
  const result=await b.sendToWorker(worker_id,task,'steer')
  const accepted=outcome==='injected'||outcome==='queued'
  const fallback=!accepted&&outcome!=='startedNewTurn'
  if(fallback)expect(result).toMatchObject({delivery:'queued',steer_fallback:true,queued_count:1})
  else if(accepted)expect(result).toMatchObject({delivery:'steered',dispatch_id})
  else{
   expect(result).toMatchObject({delivery:'adapter_started'})
   expect(result).not.toHaveProperty('dispatch_id')
  }
  expect(b.store.queuedWorkerMessages(worker_id).map(m=>m.task)).toEqual(fallback?[task]:[])
  await rt.client!.request('test/finish')
  if(fallback){
   const follow=await waitFor(()=>b.store.dispatchesFor(worker_id).find(d=>d.followUpOf===dispatch_id))
   expect(follow.task).toBe(task)
   await settledWorker(b,follow.id)
  }else await settledWorker(b,dispatch_id)
  expect(rt.hasBackgroundWork).toBe(false)
  expect(await rt.steer('Idle')).toBe(false)
  const calls=readFileSync(receipt,'utf8').trim().split('\n').map(line=>JSON.parse(line))
  expect(calls.filter(c=>c.method==='_session/steering').map(c=>c.params)).toEqual(advertised?[
   {sessionId:'sess-1',prompt:[{type:'text',text:task}],_meta:{steering:{idleBehavior:'promptRequired'}}},
  ]:[])
  const prompts=calls.filter(c=>c.method==='session/prompt')
  expect(prompts).toHaveLength(fallback?2:1)
  if(fallback)expect(prompts[1].params.prompt[0].text).toEndWith(task)
 }finally{
  if(previous===undefined)delete process.env.MOCK_WORKER_RECEIPT
  else process.env.MOCK_WORKER_RECEIPT=previous
 }
})

test.each(['accept','reject'] as const)('agy session-prompt steering (%s) uses overlapping session/prompt and falls back to queue on rejection',async mode=>{
 dir=mkdtempSync(join(tmpdir(),'orch-agy-steer-'))
 writeFileSync(join(dir,'kv.json'),JSON.stringify({preferences:{TERN_ORCH_STEERING_BRIDGE:'0'}}))
 const receipt=join(dir,'agy.jsonl'),script=join(dir,'agy-mock.ts')
 writeFileSync(script,[
  "import {appendFileSync} from 'node:fs'",
  "let buf='',held,prompts=0",
  "const send=x=>process.stdout.write(JSON.stringify(x)+'\\n')",
  "process.stdin.on('data',d=>{buf+=d.toString();let i;while((i=buf.indexOf('\\n'))>=0){const line=buf.slice(0,i).trim();buf=buf.slice(i+1);if(!line)continue;const m=JSON.parse(line);if(m.method)appendFileSync("+JSON.stringify(receipt)+",JSON.stringify({method:m.method,params:m.params})+'\\n');if(m.method==='initialize')send({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1}});else if(m.method==='session/new')send({jsonrpc:'2.0',id:m.id,result:{sessionId:'agy-1'}});else if(m.method==='session/prompt'){prompts++;if(prompts===1){held=m.id;send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'agy-1',update:{sessionUpdate:'tool_call',toolCallId:'tc1',title:'Run',status:'in_progress'}}})}else if(prompts===2&&"+JSON.stringify(mode)+"==='reject'){send({jsonrpc:'2.0',id:m.id,error:{code:-32603,message:'the running prompt is waiting for a permission or question answer'}})}else{send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'agy-1',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'prompt '+prompts}}}});send({jsonrpc:'2.0',id:m.id,result:{stopReason:'end_turn'}})}}else if(m.method==='test/finish'&&held!==undefined){send({jsonrpc:'2.0',id:held,result:{stopReason:'end_turn'}});held=undefined;send({jsonrpc:'2.0',id:m.id,result:{}})}else if(m.id!==undefined)send({jsonrpc:'2.0',id:m.id,result:{}})}})",
 ].join('\n'))
 broker=new Broker({dataDir:dir,quietGraceMs:20,runtimeFactory:(w:any,h:any,o:any)=>new AcpWorkerRuntime(w,h,{...o,command:[process.execPath,script]}) as any})
 const b=await broker.start()
 const {worker_id,dispatch_id}=await b.delegate({agent:'agy',task:'Initial task',pane:'p'})
 await waitFor(()=>b.store.worker(worker_id)?.toolCount===1?true:undefined)
 const rt=b.runtimes.get(worker_id) as AcpWorkerRuntime
 expect(rt.supportsSteer).toBe(true)
 const task='Narrow to parser'
 const result=await b.sendToWorker(worker_id,task,'steer')
 if(mode==='accept'){
  expect(result).toMatchObject({delivery:'steered',dispatch_id})
  expect(b.store.queuedWorkerMessages(worker_id)).toEqual([])
 }else{
  expect(result).toMatchObject({delivery:'queued',steer_fallback:true,queued_count:1})
  expect(b.store.queuedWorkerMessages(worker_id).map(m=>m.task)).toEqual([task])
 }
 await rt.client!.request('test/finish')
 if(mode==='reject'){
  const follow=await waitFor(()=>b.store.dispatchesFor(worker_id).find(d=>d.followUpOf===dispatch_id))
  expect(follow.task).toBe(task)
  await settledWorker(b,follow.id)
 }else await settledWorker(b,dispatch_id)
 const calls=readFileSync(receipt,'utf8').trim().split('\n').map(line=>JSON.parse(line))
 expect(calls.filter(c=>c.method==='_session/steering')).toEqual([])
 const prompts=calls.filter(c=>c.method==='session/prompt')
 expect(prompts).toHaveLength(mode==='accept'?2:3)
 expect(prompts[1].params).toEqual({sessionId:'agy-1',prompt:[{type:'text',text:task}]})
 if(mode==='reject')expect(prompts[2].params.prompt[0].text).toEndWith(task)
})

test.each(['copilot','devin','custom-acp'])('%s with steering none queues instead of sending live steer requests',async agent=>{
 dir=mkdtempSync(join(tmpdir(),'orch-no-steer-'))
 writeFileSync(join(dir,'kv.json'),JSON.stringify({preferences:{TERN_ORCH_STEERING_BRIDGE:'0'}}))
 const receipt=join(dir,'no-steer.jsonl')
 const script=strictSteerScript(dir,receipt,'injected')
 broker=new Broker({dataDir:dir,quietGraceMs:20,runtimeFactory:(w:any,h:any,o:any)=>new AcpWorkerRuntime(w,h,{...o,command:[process.execPath,script]}) as any})
 const b=await broker.start()
 const {worker_id,dispatch_id}=await b.delegate({agent,mode:'read-only',task:'Initial task',pane:'p'})
 await waitFor(()=>b.store.worker(worker_id)?.toolCount===2?true:undefined)
 const rt=b.runtimes.get(worker_id) as AcpWorkerRuntime
 expect(rt.supportsSteer).toBe(false)
 const task='Wait for next turn'
 expect(await b.sendToWorker(worker_id,task,'steer')).toMatchObject({delivery:'queued',steer_fallback:true,queued_count:1})
 const beforeFinish=readFileSync(receipt,'utf8').trim().split('\n').map(line=>JSON.parse(line))
 expect(beforeFinish.filter(c=>c.method==='_session/steering')).toEqual([])
 expect(beforeFinish.filter(c=>c.method==='session/prompt')).toHaveLength(1)
 await rt.client!.request('test/finish')
 const follow=await waitFor(()=>b.store.dispatchesFor(worker_id).find(d=>d.followUpOf===dispatch_id))
 await settledWorker(b,follow.id)
 const afterFinish=readFileSync(receipt,'utf8').trim().split('\n').map(line=>JSON.parse(line))
 expect(afterFinish.filter(c=>c.method==='_session/steering')).toEqual([])
 expect(afterFinish.filter(c=>c.method==='session/prompt')).toHaveLength(2)
})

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

test.each([['devin','ask','smart','bypass'],['zcode','build','guarded','yolo']] as const)('%s maps normalized permission modes without using its provider default',(agent,ask,auto,full)=>{
 expect(mapMode(undefined,agent)).toBe(ask)
 expect(mapMode('ask',agent)).toBe(ask)
 expect(mapMode('auto',agent)).toBe(auto)
 expect(mapMode('accept-edits',agent)).toBe(agent==='devin'?'accept-edits':'edit')
 expect(mapMode('read-only',agent)).toBe('plan')
 expect(mapMode('full-access',agent)).toBe(full)
})

test.each(['vibe','mistral','vibe-acp','Mistral Vibe'])('%s separates smart approval from unrestricted approval',agent=>{
 expect(isGenericProvider(agent)).toBe(false)
 expect(mapMode('ask',agent)).toBe('ask')
 expect(mapMode('accept-edits',agent)).toBe('accept-edits')
 expect(mapMode('auto',agent)).toBe('smart-approve')
 expect(mapMode('full-access',agent)).toBe('auto-approve')
 expect(matchingModeIds(agent,'read-only',['ask','plan'])).toEqual([])
 expect(matchingModeIds(agent,'auto',['auto','auto-approve','guarded'])).toEqual([])
 expect(handoffMode(agent,'Smart Approval')).toBe('auto')
 expect(handoffMode(agent,'auto_approve')).toBe('full-access')
})

test('custom ACP modes preserve advertised identifiers and use only exact normalized aliases',()=>{
 const agent='custom-acp'
 const smart='https://agentclientprotocol.com/protocol/v1/session-modes#Smart_Approve'
 const available=['auto-approve','yolo','guarded','Smart',smart,'acceptEdits','ASK','Plan','Auto approve all','https://other.example/#auto']
 expect(isGenericProvider(agent)).toBe(true)
 expect(matchingModeIds(agent,'auto',available)).toEqual([smart,'Smart','guarded'])
 expect(matchingModeIds(agent,'full-access',available)).toEqual(['auto-approve','yolo'])
 expect(matchingModeIds(agent,'accept-edits',available)).toEqual(['acceptEdits'])
 expect(matchingModeIds(agent,'ask',available)).toEqual(['ASK'])
 expect(matchingModeIds(agent,'read-only',available)).toEqual(['Plan'])
 expect(handoffMode(agent,smart)).toBe('auto')
 expect(handoffMode(agent,'Auto Approve')).toBe('full-access')
 expect(handoffMode(agent,'Accept_Edits')).toBe('accept-edits')
 expect(handoffMode(agent,'Smart approval with bypass')).toBe('ask')
 for(const label of ['smart','guarded','yolo','Bypass Permissions','unrestricted'])expect(handoffMode(agent,label)).toBe('ask')
})

test.each(['custom-acp','codex','claude'])('%s never matches unrestricted modes for Auto',agent=>{
 expect(matchingModeIds(agent,'auto',['full-access','bypassPermissions','agent-full-access','approveAll','yolo','auto-approve','bypass','unrestricted'])).toEqual([])
})

test('mode mapping and follow-up reuses live runtime/session',async()=>{
 expect(mapMode()).toBe('workspace-write');expect(mapMode('full-access')).toBe('agent-full-access');expect(mapMode('auto')).toBe('agent');expect(mapMode('read-only')).toBe('read-only')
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
 expect(b.store.pendingQuestionsForWorker(r.worker_id)).toHaveLength(0)
 expect(b.store.pendingWakes('win')).toMatchObject([{kind:'wake_coordinator',text:expect.stringContaining('Finished prompt 1.')}])
})

test('read-only runtime recovers the title of a workspace permission for the coordinator',async()=>{
 const b=await setup('write-permission')
 const r=await b.delegate({task:'Check a file write',pane:'p',window_key:'win',mode:'read-only'})
 const question=await waitFor(()=>b.store.pendingQuestionsForWorker(r.worker_id)[0])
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
let finalId,capabilities,waiting
const replies=[]
function receive(line){
 const message=JSON.parse(line)
 const {id,method,params}=message
 if(id===undefined)return
 if(!method){
  replies.push(message)
  if(waiting&&replies.length>=waiting.count){send({id:waiting.id,result:replies});waiting=undefined}
  return
 }
 let result={}
 if(method==='test/send')send(params)
 if(method==='test/replies'){
  if(replies.length<params.count){waiting={id,count:params.count};return}
  result=replies
 }
 if(method==='initialize'){
  capabilities=params.clientCapabilities
  result={protocolVersion:1,agentCapabilities:{loadSession:true}}
 }
 if(method==='test/capabilities')result=capabilities
 if(method==='session/new')result={sessionId:'root',models:{currentModelId:'root-model'}}
 if(method==='session/load'){
  update({sessionId:'root',update:{sessionUpdate:'subagent_update',sessionId:'replayed',state:{state:'running'}}})
  update({sessionId:'root',update:{sessionUpdate:'subagent_update',sessionId:'restored',state:{state:'idle'}}})
  send({id,result})
  update({sessionId:'restored',update:{sessionUpdate:'state_update',state:'running'}})
  return
 }
 if(method==='session/prompt'){
  if(!params.prompt[0].text.startsWith('['))return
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
function protocolRuntime(agent='codex',acpSessionId?:string,exe=process.execPath,script=protocolScript,extra:Partial<RuntimeStartOptions>={}){
 const worker:WorkerRecord={id:'w_test',name:'test',windowKey:'win',pane:'pane',task:'test',agent,mode:'full-access',
  status:'running',dismissed:false,createdAt:0,updatedAt:0,filesModified:[],toolCount:0,cwd:process.cwd(),acpSessionId}
 const dispatch:DispatchRecord={id:'d_test',workerId:worker.id,task:worker.task,status:'running',createdAt:0,reported:false}
 const messages:string[]=[],sessionChanges:Partial<WorkerRecord>[]=[],stops:(string|undefined)[]=[]
 const tools:ToolUpdate[]=[]
 const runtime=new AcpWorkerRuntime(worker,{
  output:(_worker,_dispatch,_kind,text)=>{messages.push(text)},
  sessionReady:(_worker,patch)=>{sessionChanges.push(patch)},
  tool:(workerId,event)=>{tools.push({workerId,...event})},usage:()=>{},promptDone:(_worker,_dispatch,_output,reason)=>{stops.push(reason)},permission:async()=>({outcome:{outcome:'cancelled'}}),
  error:(_worker,_dispatch,message)=>{throw new Error(message)},
 },{brokerJsonPath:'',cliPath:'',bunExe:process.execPath,command:[exe,'-e',script],...extra})
 return {
  runtime,messages,sessionChanges,stops,tools,
  start:(updates:object[]=[])=>runtime.start(dispatch,JSON.stringify(updates)),
  update:(sessionId:string,sessionUpdate:string,fields:object={})=>runtime.client!.request('test/update',{sessionId,update:{sessionUpdate,...fields}}),
 }
}

test.each(['codex','claude'])('%s AIR workers request terminal output without advertising terminal RPCs',async agent=>{
 const {runtime,start}=protocolRuntime(agent)
 try{
  await start()
  const capabilities=await runtime.client!.request('test/capabilities')
  expect(capabilities).toMatchObject({_meta:{terminal_output:true,jetbrains:{air:{version:1,capabilities:['asyncTasks']}}}})
  expect(capabilities.terminal).toBeUndefined()
 }finally{await runtime.stop()}
})

test('Codex AIR appends terminal chunks without the terminal reference and records exit codes',async()=>{
 const {runtime,start,tools}=protocolRuntime()
 const store=new Store()
 try{
  await start([
   {sessionUpdate:'tool_call',toolCallId:'cmd',title:'bun test',name:'exec_command',kind:'execute',
    content:[{type:'terminal',terminalId:'cmd'}],_meta:{terminal_info:{terminal_id:'cmd',cwd:process.cwd()}}},
   {sessionUpdate:'tool_call_update',toolCallId:'cmd',_meta:{terminal_output:{terminal_id:'cmd',data:'running\n'}}},
   {sessionUpdate:'tool_call_update',toolCallId:'cmd',name:'exec_command',status:'completed',
    _meta:{terminal_output:{terminal_id:'cmd',data:'failed\n'},terminal_exit:{terminal_id:'cmd',exit_code:2,signal:null}}},
   {sessionUpdate:'tool_call',toolCallId:'ok',_meta:{terminal_output:{terminal_id:'ok',data:'ready'}}},
   {sessionUpdate:'tool_call_update',toolCallId:'ok',_meta:{terminal_exit:{terminal_id:'ok',exit_code:0,signal:null}}},
   {sessionUpdate:'tool_call_update',toolCallId:'ok',rawOutput:'ready\nfinished'},
  ])
  const events=tools.map(tool=>store.upsertTool(tool).event)
  expect(events[0].output).toBeUndefined()
  expect(events[2]).toMatchObject({label:'bun test',output:'running\nfailed\n',state:'err',exitCode:2})
  expect(events[4]).toMatchObject({output:'ready',state:'ok',exitCode:0})
  expect(events[5].output).toBe('ready\nfinished')
 }finally{store.close();await runtime.stop()}
})

test('worker targets preserve quoted spaces, newlines and closing quotes in long PowerShell commands',async()=>{
 const {runtime,start,tools}=protocolRuntime()
 const command=`pwsh.exe -Command "Write-Output 'two  spaces'\n  Write-Output '${'pattern'.repeat(600)}'"`
 try{
  await start([
   {sessionUpdate:'tool_call',toolCallId:'wrapped',name:'exec_command',rawInput:{command:`  ${command}  `}},
   {sessionUpdate:'tool_call',toolCallId:'oversized',name:'exec_command',rawInput:{command:'x'.repeat(20_000)}},
   {sessionUpdate:'tool_call',toolCallId:'direct',kind:'execute',target:`  ${command}  `,locations:[{path:'src/db.ts'}]},
  ])
  expect(command.length).toBeGreaterThan(4096)
  expect(tools[0].target).toBe(command)
  expect(tools[1].target).toHaveLength(16_384)
  expect(tools[2].target).toBe(command)
 }finally{await runtime.stop()}
})

test('updates without a kind retain the full multiline target of an execute tool',async()=>{
 const {runtime,start,tools}=protocolRuntime()
 const store=new Store()
 const command=`pwsh.exe -Command "Write-Output 'two  spaces'\n  Write-Output '${'x'.repeat(4995)}'"`
 try{
  expect(command).toHaveLength(5059)
  await start([
   {sessionUpdate:'tool_call',toolCallId:'run',kind:'execute',target:command},
   {sessionUpdate:'tool_call_update',toolCallId:'run',target:command,status:'completed'},
   {sessionUpdate:'tool_call_update',toolCallId:'run',target:command},
  ])
  expect(tools[1].target).toBe(command)
  expect(tools[2].target).toBe(command)
  for(const tool of tools)store.upsertTool(tool)
  expect(store.tools(runtime.worker.id)[0]).toMatchObject({kind:'execute',target:command,state:'ok'})
  const flattened=command.replace(/\s+/g,' ').slice(0,4096)
  expect(store.upsertTool({...tools[1],target:flattened}).event.target).toBe(command)
 }finally{store.close();await runtime.stop()}
})

test('execute tools report affected files without promoting them to commands',async()=>{
 const {runtime,start,tools}=protocolRuntime()
 try{
  await start([
   {sessionUpdate:'tool_call',toolCallId:'run',kind:'execute',locations:[{path:'src/app.ts'}]},
   {sessionUpdate:'tool_call_update',toolCallId:'run',content:[{type:'diff',path:'src/db.ts',oldText:'a',newText:'b'}]},
  ])
  expect(tools[0].target).toBeUndefined()
  expect(tools[0]).toMatchObject({locations:[{path:'src/app.ts'}],files:['src/app.ts']})
  expect(tools[1].target).toBeUndefined()
  expect(tools[1].files).toEqual(['src/db.ts'])
 }finally{await runtime.stop()}
})

test('read and edit tools pick up paths first supplied by location and diff updates',async()=>{
 const {runtime,start,tools}=protocolRuntime()
 try{
  await start([
   {sessionUpdate:'tool_call',toolCallId:'read',kind:'read'},
   {sessionUpdate:'tool_call',toolCallId:'edit',kind:'edit'},
   {sessionUpdate:'tool_call_update',toolCallId:'read',locations:[{path:'src/app.ts'}]},
   {sessionUpdate:'tool_call_update',toolCallId:'edit',content:[{type:'diff',path:'src/db.ts',oldText:'a',newText:'b'}]},
  ])
  expect(tools[2].target).toBe('src/app.ts')
  expect(tools[3].target).toBe('src/db.ts')
 }finally{await runtime.stop()}
})

test('location and diff updates preserve an execute command while adding file details',async()=>{
 const {runtime,start,tools}=protocolRuntime()
 const store=new Store()
 const command='bun test tests/acp-runtime.test.ts'
 try{
  await start([
   {sessionUpdate:'tool_call',toolCallId:'test',kind:'execute',rawInput:{command}},
   {sessionUpdate:'tool_call_update',toolCallId:'test',locations:[{path:'src/db.ts',line:42}]},
   {sessionUpdate:'tool_call_update',toolCallId:'test',content:[{type:'diff',path:'src/acp-runtime.ts',oldText:'a',newText:'b'}]},
  ])
  expect(tools[1].target).toBeUndefined()
  expect(tools[2].target).toBeUndefined()
  for(const tool of tools)store.upsertTool(tool)
  expect(store.tools(runtime.worker.id)[0]).toMatchObject({target:command,locations:[{path:'src/db.ts',line:42}],files:['src/db.ts','src/acp-runtime.ts']})
  expect(store.upsertTool({...tools[1],target:'src/db.ts'}).event.target).toBe(command)
  expect(store.upsertTool({...tools[1],target:'bun test'}).event.target).toBe(command)
  expect(store.upsertTool({...tools[1],target:'git status'}).event.target).toBe('git status')
  expect(store.upsertTool({...tools[1],target:command+' --bail'}).event.target).toBe(command+' --bail')
 }finally{store.close();await runtime.stop()}
})

test('untyped rawInput commands stay protected on location updates and yield when kind changes to read',async()=>{
 const {runtime,start,tools}=protocolRuntime()
 try{
  await start([
   {sessionUpdate:'tool_call',toolCallId:'untyped',name:'exec_command',rawInput:{command:'git status'}},
   {sessionUpdate:'tool_call_update',toolCallId:'untyped',locations:[{path:'src/db.ts'}]},
   {sessionUpdate:'tool_call_update',toolCallId:'untyped',kind:'read',locations:[{path:'src/db.ts'}]},
  ])
  expect(tools[0].target).toBe('git status')
  expect(tools[1].target).toBeUndefined()
  expect(tools[2].target).toBe('src/db.ts')
 }finally{await runtime.stop()}
})

test('explicit MCP names override the execute kind on tool calls and updates',async()=>{
 const {runtime,start,tools}=protocolRuntime()
 const store=new Store()
 try{
  await start([
   {sessionUpdate:'tool_call',toolCallId:'lookup',title:'catalog/lookup',name:'mcp',kind:'execute'},
   {sessionUpdate:'tool_call_update',toolCallId:'lookup',tool:'mcp',kind:'execute'},
   {sessionUpdate:'tool_call_update',toolCallId:'lookup',title:'mcp',kind:'execute',status:'completed'},
  ])
  expect(tools[0]).toMatchObject({label:'catalog/lookup',kind:'mcp'})
  expect(tools[1].kind).toBe('mcp')
  for(const tool of tools)store.upsertTool(tool)
  expect(store.tools(runtime.worker.id)[0]).toMatchObject({label:'catalog/lookup',kind:'mcp',state:'ok'})
 }finally{store.close();await runtime.stop()}
})

test('tool summaries take precedence over adapter names and survive sparse updates',async()=>{
 const {runtime,start,tools}=protocolRuntime('agy')
 const store=new Store()
 try{
  await start([
   {sessionUpdate:'tool_call',toolCallId:'a',title:'run_command',toolSummary:'Fallback',rawInput:{toolSummary:'List sources',CommandLine:'ls src'}},
   {sessionUpdate:'tool_call_update',toolCallId:'a',name:'run_command',status:'completed'},
   {sessionUpdate:'tool_call',toolCallId:'b',name:'exec_command'},
   {sessionUpdate:'tool_call_update',toolCallId:'b',toolSummary:'Run tests',status:'completed'},
   {sessionUpdate:'tool_call',toolCallId:'c',title:'run_command',rawInput:{toolSummary:'   '},toolSummary:'  Check types  '},
  ])
  for(const tool of tools)store.upsertTool(tool)
  expect(store.toolsForView(runtime.worker.id)).toMatchObject([{label:'List sources',target:'ls src'},{label:'Run tests'},{label:'Check types'}])
 }finally{store.close();await runtime.stop()}
})

test('Store preserves descriptive tool titles across empty and generic labels but accepts a revised title',()=>{
 const store=new Store()
 try{
  const tool={workerId:'worker',dispatchId:'dispatch',toolCallId:'read',t0:1}
  const title="Read file 'src/broker.ts'"
  store.upsertTool({...tool,label:title})
  for(const label of ['','  ','exec_command','shell_command','shell','Bash','tool','run_command']){
   expect(store.upsertTool({...tool,label}).event.label).toBe(title)
  }
  expect(store.tools(tool.workerId)[0].label).toBe(title)
  expect(store.upsertTool({...tool,label:'Inspect broker'}).event.label).toBe('Inspect broker')
 }finally{store.close()}
})

test('explicit tool descriptions become intent separate from raw commands',async()=>{
 const {runtime,start,tools}=protocolRuntime()
 const store=new Store()
 try{
  await start([
   {sessionUpdate:'tool_call',toolCallId:'described',title:'Bash',kind:'execute',
    rawInput:{command:'bun test tests/acp-runtime.test.ts',description:'Run the focused ACP runtime tests'}},
   {sessionUpdate:'tool_call_update',toolCallId:'described',status:'completed'},
   {sessionUpdate:'tool_call',toolCallId:'raw',title:'git status',kind:'execute',
    rawInput:{command:'git status',description:'git status'}},
   {sessionUpdate:'tool_call',toolCallId:'raw-title',title:'git diff --stat',kind:'execute',
    rawInput:{command:'git diff --stat'}},
   {sessionUpdate:'tool_call',toolCallId:'summary',title:'run_command',toolSummary:'List sources',
    rawInput:{toolSummary:'List sources',CommandLine:'ls src'}},
   {sessionUpdate:'tool_call',toolCallId:'shell-description',kind:'execute',
    rawInput:{command:"bash -lc 'ls -la'",description:'ls -la'}},
  ])
  expect(tools[0]).toMatchObject({target:'bun test tests/acp-runtime.test.ts',intent:'Run the focused ACP runtime tests'})
  expect(tools[1].intent).toBeUndefined()
  expect(tools[2]).toMatchObject({label:'git status',target:'git status'})
  expect(tools[2].intent).toBeUndefined()
  expect(tools[3].intent).toBeUndefined()
  expect(tools[4]).toMatchObject({label:'List sources',target:'ls src',intent:'List sources'})
  expect(tools[5].intent).toBeUndefined()
  for(const tool of tools)store.upsertTool(tool)
  const stored=store.toolsForView(runtime.worker.id)
  expect(stored.find(tool=>tool.toolCallId==='described')).toMatchObject({target:'bun test tests/acp-runtime.test.ts',intent:'Run the focused ACP runtime tests'})
  expect(stored.find(tool=>tool.toolCallId==='raw')?.intent).toBeUndefined()
  expect(stored.find(tool=>tool.toolCallId==='raw-title')?.intent).toBeUndefined()
  expect(stored.find(tool=>tool.toolCallId==='summary')).toMatchObject({label:'List sources',target:'ls src',intent:'List sources'})
 }finally{store.close();await runtime.stop()}
})

test('oversized commands are marked truncated and retain command targets across sparse updates',async()=>{
 const {runtime,start,tools}=protocolRuntime()
 const store=new Store()
 const command='bun test '+'x'.repeat(20_000)
 try{
  await start([
   {sessionUpdate:'tool_call',toolCallId:'long',kind:'execute',rawInput:{command}},
   {sessionUpdate:'tool_call_update',toolCallId:'long',status:'completed'},
   {sessionUpdate:'tool_call',toolCallId:'short',kind:'execute',rawInput:{command:'bun test'}},
  ])
  expect(tools[0].commandTruncated).toBe(true)
  expect(tools[0].target).toHaveLength(16_384)
  expect(tools[1].commandTruncated).toBeUndefined()
  expect(tools[2].commandTruncated).toBe(false)
  for(const tool of tools)store.upsertTool(tool)
  const stored=store.toolsForView(runtime.worker.id)
  expect(stored.find(tool=>tool.toolCallId==='long')).toMatchObject({commandTruncated:true,target:tools[0].target})
  expect(stored.find(tool=>tool.toolCallId==='short')).toMatchObject({commandTruncated:false,target:'bun test'})
 }finally{store.close();await runtime.stop()}
})

test('Codex Guardian reviews capture action and verdict fields without raw input secrets',async()=>{
 const {runtime,start,tools}=protocolRuntime()
 const store=new Store()
 const secret='sk-secret-token'
 try{
  await start([
   {sessionUpdate:'tool_call',toolCallId:'guardian',title:'Guardian Review',
    rawInput:{action:{command:['bash','-lc','rm -rf /tmp/build'],env:{API_TOKEN:secret},token:secret}},
    rawOutput:{review:{verdict:'denied',riskLevel:'high',userAuthorization:'required',rationale:'Destructive command'}}},
   {sessionUpdate:'tool_call_update',toolCallId:'guardian',status:'completed',
    rawOutput:{review:{rationale:'Confirmed destructive command'},status:'denied'}},
   {sessionUpdate:'tool_call',toolCallId:'plain',title:'List',kind:'execute',rawInput:{command:'ls'},rawOutput:{status:'completed'}},
   {sessionUpdate:'tool_call',toolCallId:'string-action',title:'Guardian Review',rawInput:{action:'apply_patch'},rawOutput:{status:'approved'}},
   {sessionUpdate:'tool_call',toolCallId:'guardian_assessment:spaced',rawInput:{action:{command:'  curl  x\n'}},
    rawOutput:{review:{verdict:'approved'}}},
   {sessionUpdate:'tool_call',toolCallId:'guardian_assessment:long',rawInput:{action:{command:'x'.repeat(20_000)}},
    rawOutput:{review:{verdict:'approved'}}},
  ])
  expect(tools[0].review).toEqual({action:'bash -lc rm -rf /tmp/build',status:'denied',risk:'high',authorization:'required',rationale:'Destructive command'})
  expect(tools[1].review).toEqual({status:'denied',rationale:'Confirmed destructive command'})
  expect(tools[2].review).toBeUndefined()
  expect(tools[3].review).toEqual({action:'apply_patch',status:'approved'})
  expect(tools[4].review).toEqual({action:'  curl  x\n',status:'approved'})
  expect(tools[5].review).toEqual({action:'x'.repeat(16_384),status:'approved'})
  expect(tools[5].commandTruncated).toBe(true)
  expect(JSON.stringify(tools)).not.toContain(secret)
  for(const tool of tools)store.upsertTool(tool)
  const stored=store.toolsForView(runtime.worker.id)
  expect(stored.find(tool=>tool.toolCallId==='guardian')?.review).toEqual({
   action:'bash -lc rm -rf /tmp/build',status:'denied',risk:'high',authorization:'required',rationale:'Confirmed destructive command',
  })
  expect(stored.find(tool=>tool.toolCallId==='plain')?.review).toBeUndefined()
  expect(stored.find(tool=>tool.toolCallId==='string-action')?.review).toEqual({action:'apply_patch',status:'approved'})
  expect(stored.find(tool=>tool.toolCallId==='guardian_assessment:spaced')?.review).toEqual({action:'  curl  x\n',status:'approved'})
  expect(stored.find(tool=>tool.toolCallId==='guardian_assessment:long')).toMatchObject({commandTruncated:true,review:{action:'x'.repeat(16_384),status:'approved'}})
  expect(JSON.stringify(stored)).not.toContain(secret)
 }finally{store.close();await runtime.stop()}
})

test('ordinary MCP action and status events are not captured or persisted as Guardian reviews',async()=>{
 const {runtime,start,tools}=protocolRuntime()
 const store=new Store()
 try{
  await start([
   {sessionUpdate:'tool_call',toolCallId:'mcp-search',title:'catalog/search',name:'mcp',kind:'other',
    rawInput:{action:'search'},rawOutput:{status:'approved'}},
   {sessionUpdate:'tool_call_update',toolCallId:'mcp-search',status:'completed',
    rawInput:{action:'fetch'},rawOutput:{status:'denied'}},
   {sessionUpdate:'tool_call',toolCallId:'review-like',title:'Review',rawInput:{action:'apply_patch'},rawOutput:{status:'approved'}},
  ])
  expect(tools[0].review).toBeUndefined()
  expect(tools[1].review).toBeUndefined()
  expect(tools[2].review).toBeUndefined()
  for(const tool of tools)store.upsertTool(tool)
  const stored=store.toolsForView(runtime.worker.id)
  expect(stored.every(tool=>tool.review===undefined)).toBe(true)
 }finally{store.close();await runtime.stop()}
})

test('read kind survives generic tool updates and details merge and hydrate on reread',async()=>{
 const {runtime,start,tools}=protocolRuntime()
 const store=new Store()
 try{
  await start([
   {sessionUpdate:'tool_call',toolCallId:'read',title:'Read file',kind:'read',rawInput:{file_path:'src/app.ts'},
    rawOutput:{review:{verdict:'approved',riskLevel:'low'}}},
   {sessionUpdate:'tool_call_update',toolCallId:'read',kind:'other',status:'completed',
    rawOutput:{review:{rationale:'Safe read'}}},
   {sessionUpdate:'tool_call_update',toolCallId:'read',kind:'execute',status:'completed'},
  ])
  expect(tools[0].kind).toBe('read')
  expect(tools[1].kind).toBe('other')
  expect(tools[2].kind).toBe('execute')
  for(const tool of tools)store.upsertTool(tool)
  expect(store.toolsForView(runtime.worker.id)[0]).toMatchObject({
   kind:'read',target:'src/app.ts',review:{status:'approved',risk:'low',rationale:'Safe read'},
  })
 }finally{store.close();await runtime.stop()}
})

test('Store merges partial details and hydrates intent, truncation and review on reread',()=>{
 const store=new Store()
 try{
  const base={workerId:'w',dispatchId:'d',toolCallId:'t',t0:1}
  store.upsertTool({...base,label:'Read file',kind:'read',target:'src/app.ts',intent:'Inspect parser',commandTruncated:true,
   review:{action:'cat src/app.ts',status:'approved',risk:'low'}})
  const updated=store.upsertTool({...base,label:'Read file',kind:'other',review:{rationale:'Read-only access'}}).event
  expect(updated).toMatchObject({
   kind:'read',target:'src/app.ts',intent:'Inspect parser',commandTruncated:true,
   review:{action:'cat src/app.ts',status:'approved',risk:'low',rationale:'Read-only access'},
  })
  expect(store.upsertTool({...base,label:'Read file',kind:'execute'}).event.kind).toBe('read')
  expect(store.tools('w')[0]).toMatchObject({
   intent:'Inspect parser',commandTruncated:true,
   review:{action:'cat src/app.ts',status:'approved',risk:'low',rationale:'Read-only access'},
  })
  expect(store.trayEvents('w')[0]).toMatchObject({
   intent:'Inspect parser',commandTruncated:true,
   review:{action:'cat src/app.ts',status:'approved',risk:'low',rationale:'Read-only access'},
  })
 }finally{store.close()}
})

test('agy accepts repeated steers after earlier prompts end and settles only on the last reply',async()=>{
 const {runtime,start,stops}=protocolRuntime('agy')
 const prompts=Array.from({length:3},()=>Promise.withResolvers<{stopReason:string}>())
 const texts:string[]=[]
 runtime.sessionId='agy'
 runtime.client={
  request(method:string,params:{prompt:{text:string}[]}){
   expect(method).toBe('session/prompt')
   texts.push(params.prompt[0].text)
   return prompts[texts.length-1].promise
  },
 } as unknown as AcpClient
 const turn=start()
 const first=runtime.steer('Review parser')
 prompts[0].resolve({stopReason:'end_turn'})
 await Bun.sleep(0)
 expect(runtime.promptEnded).toBe(false)
 const second=runtime.steer('Check errors')
 expect(texts).toEqual(['[]','Review parser','Check errors'])
 prompts[1].resolve({stopReason:'end_turn'})
 expect(await first).toBe(true)
 await Bun.sleep(0)
 expect(runtime.promptEnded).toBe(false)
 expect(stops).toEqual([])
 prompts[2].resolve({stopReason:'max_tokens'})
 expect(await second).toBe(true)
 await turn
 expect(runtime.promptEnded).toBe(true)
 expect(stops).toEqual(['max_tokens'])
 expect(await runtime.steer('Too late')).toBe(false)
})

const agyChild='12345678-ABCD-4321-9876-abcdef123456'

test('Antigravity child commands retain background work without becoming primary tools',async()=>{
 const child=agyChild+':call_RC'
 const {runtime,start,tools,update}=protocolRuntime('agy')
 try{
  await start([
   {sessionUpdate:'tool_call',toolCallId:child,name:'run_command',status:'in_progress'},
   {sessionUpdate:'tool_call',toolCallId:'other:command',title:'Read',status:'completed'},
   {sessionUpdate:'tool_call',toolCallId:'Z'+child.slice(1),title:'Check',status:'completed'},
  ])
  expect(runtime.hasBackgroundWork).toBe(true)
  await update('root','tool_call_update',{toolCallId:child,rawOutput:{exit_code:1}})
  expect(runtime.hasBackgroundWork).toBe(false)
  expect(tools.map(t=>t.label)).toEqual(['Read','Check'])
 }finally{await runtime.stop()}
 const other=protocolRuntime('codex')
 try{
  await other.start([{sessionUpdate:'tool_call',toolCallId:child,title:'Read',status:'completed'}])
  expect(other.tools).toHaveLength(1)
 }finally{await other.runtime.stop()}
})

test('Antigravity only validates the ASCII UUID before the first colon',async()=>{
 const {runtime,start,tools}=protocolRuntime('agy')
 const children=['',' ','\n','::',' more:parts','run:command'].map(suffix=>agyChild+':'+suffix)
 const primary=[agyChild,agyChild.replace('-','_')+':call','0'+agyChild+':call','１２'+agyChild.slice(2)+':call','prefix:'+agyChild+':call']
 try{
  await start([...children,...primary].map(toolCallId=>({sessionUpdate:'tool_call',toolCallId,title:'Read',status:'completed'})))
  expect(tools.map(tool=>tool.toolCallId)).toEqual(primary)
 }finally{await runtime.stop()}
})

async function approvalWorker(){
 dir=mkdtempSync(join(tmpdir(),'orch-approvals-'))
 broker=new Broker({dataDir:dir,runtimeFactory:(w,h,o)=>new AcpWorkerRuntime(w,h,{...o,command:[process.execPath,'-e',protocolScript]})})
 const b=await broker.start()
 const {worker_id:id}=await b.delegate({agent:'agy',task:'Check approvals',pane:'p',mode:'ask'})
 const runtime=b.runtimes.get(id) as AcpWorkerRuntime
 const client=await waitFor(()=>runtime.sessionId&&!runtime.promptEnded?runtime.client:undefined)
 const update=(sessionId:string,sessionUpdate:string,fields:object)=>client.request('test/update',{sessionId,update:{sessionUpdate,...fields}})
 const ask=(requestId:number,sessionId:string,toolCallId:string,title?:string)=>client.request('test/send',{
  id:requestId,method:'session/request_permission',params:{sessionId,toolCall:{toolCallId,title},options:[
   {optionId:'yes',kind:'allow_once',name:'Allow'},{optionId:'no',kind:'reject_once',name:'Deny'},
  ]},
 })
 const pending=()=>b.store.pendingQuestionsForWorker(id)
 return {b,id,runtime,client,update,ask,pending}
}

test('output and exit codes leave approval pending until the tool reports a terminal status',async()=>{
 const {b,id,client,ask,update,pending}=await approvalWorker()
 const toolCallId='check'
 await ask(1,'root',toolCallId,'Check files')
 const [question]=pending()
 for(const patch of [
  {status:'in_progress',rawOutput:{exit_code:0}},
  {status:'running',_meta:{terminal_exit:{exit_code:1}}},
  {status:'pending',exitCode:1},
  {outputDelta:'<shellId:task completed with exit code 0>'},
  {rawOutput:{exitCode:0}},
 ]){
  await update('root','tool_call_update',{toolCallId,...patch})
  expect(pending().map(q=>q.id)).toEqual([question.id])
  expect(b.store.pendingWakesForQuestion(id,question.id)).toHaveLength(1)
 }
 await update('root','tool_call_update',{toolCallId,status:'done'})
 expect(pending()).toHaveLength(0)
 expect(b.store.pendingWakesForQuestion(id,question.id)).toHaveLength(0)
 expect(await client.request('test/replies',{count:1},{timeoutMs:1500})).toMatchObject([{id:1,result:{outcome:{outcome:'cancelled'}}}])
})

test('cancellation aliases settle tool accounting, approvals and wakes together',async()=>{
 const {b,id,runtime,client,ask,update,pending}=await approvalWorker()
 const aliases=['canceled','stopped','aborted','interrupted']
 for(const [index,status] of aliases.entries()){
  const toolCallId='call-'+index
  await update('root','tool_call',{toolCallId,title:'Run',status:'in_progress'})
  await ask(index+1,'root',toolCallId)
  const [question]=pending()
  expect(runtime.activeTools().map(tool=>tool.id)).toEqual([toolCallId])
  await update('root','tool_call_update',{toolCallId,status})
  expect(runtime.activeTools()).toEqual([])
  expect(b.store.tools(id)[0]).toMatchObject({toolCallId,state:'cancelled'})
  expect(b.store.getQuestion(question.id)?.status).toBe('cancelled')
  expect(b.store.pendingWakesForQuestion(id,question.id)).toHaveLength(0)
  expect(pending()).toHaveLength(0)
 }
 const replies=await client.request('test/replies',{count:aliases.length},{timeoutMs:1500})
 expect(replies).toEqual(aliases.map((_,i)=>({jsonrpc:'2.0',id:i+1,result:{outcome:{outcome:'cancelled'}}})))
})

test('a same-turn withdrawal preserves an answered elicitation and cancels an unanswered one',async()=>{
 const {b,client,pending}=await approvalWorker()
 const ask=(id:number)=>client.request('test/send',{id,method:'elicitation/create',params:{sessionId:'root',
  message:'Which file?',requestedSchema:{type:'object',properties:{file:{type:'string'}},required:['file']}}})
 const withdraw=(requestId:number)=>client.emit('notification',{method:'$/cancel_request',params:{requestId}})
 await ask(1)
 const [first]=pending()
 expect(b.replyToWorker(first.id,'source.ts').ok).toBe(true)
 withdraw(1)
 await ask(2)
 const [second]=pending()
 withdraw(2)
 expect(b.replyToWorker(second.id,'late.ts').ok).toBe(false)
 expect(pending()).toHaveLength(0)
 expect(await client.request('test/replies',{count:2},{timeoutMs:1500})).toEqual([
  {jsonrpc:'2.0',id:1,result:{action:'accept',content:{file:'source.ts'}}},
  {jsonrpc:'2.0',id:2,result:{action:'cancel'}},
 ])
})

test('same-turn answers and settlements preserve the first decision and a reentrant approval',async()=>{
 const {b,id,client,ask,pending}=await approvalWorker()
 const toolCallId='same-call'
 const settle=()=>client.emit('notification',{method:'session/update',params:{sessionId:'root',
  update:{sessionUpdate:'tool_call_update',toolCallId,status:'completed'}}})
 await ask(1,'root',toolCallId,'First')
 const [first]=pending()
 expect(b.replyToWorker(first.id,'yes').ok).toBe(true)
 settle()
 expect(b.store.getQuestion(first.id)?.status).toBe('answered')
 const permission=b.permission.bind(b)
 const hook=spyOn(b,'permission').mockImplementationOnce(async(...args)=>{
  await permission(...args)
  throw new Error('Late rejection after cancellation')
 })
 try{
  await ask(2,'root',toolCallId,'Second')
  const [second]=pending()
  hook.mock.calls[0][3]!.addEventListener('abort',()=>client.emit('request',{
   id:3,method:'session/request_permission',params:{sessionId:'root',toolCall:{toolCallId,title:'Third'},
    options:[{optionId:'yes',kind:'allow_once',name:'Allow'}]},
  }),{once:true})
  settle()
  expect(b.replyToWorker(second.id,'yes').ok).toBe(false)
  expect(b.store.getQuestion(second.id)?.status).toBe('cancelled')
  const [third]=pending()
  expect(third.question).toContain('Third')
  expect(b.store.pendingWakesForQuestion(id,third.id)).toHaveLength(1)
  expect(b.replyToWorker(third.id,'yes').ok).toBe(true)
  const replies=await client.request('test/replies',{count:3},{timeoutMs:1500})
  expect(replies).toHaveLength(3)
  for(const id of [1,3])expect(replies).toContainEqual({jsonrpc:'2.0',id,result:{outcome:{outcome:'selected',optionId:'yes'}}})
  expect(replies).toContainEqual({jsonrpc:'2.0',id:2,result:{outcome:{outcome:'cancelled'}}})
  expect(pending()).toHaveLength(0)
 }finally{hook.mockRestore()}
})

test('settled calls retract only matching approvals and wakes across nested sessions',async()=>{
 const {b,id,runtime,client,update,ask,pending}=await approvalWorker()
 const childCall=agyChild+':call_RC'
 await update('root','subagent_update',{sessionId:'child',title:'Reviewer'})
 await update('child','subagent_spawned',{subagentSessionId:'nested',name:'Verifier'})
 await update('root','tool_call',{toolCallId:'parent',title:'Parent read',status:'pending'})
 await update('root','tool_call',{toolCallId:childCall,title:'Child command',status:'pending'})
 await ask(1,'root',childCall)
 await ask(2,'root','parent')
 await ask(3,'child','parent','Review files')
 await ask(4,'nested','parent','Verify files')
 await ask(5,'root',childCall,'Second request')
 const [child,parent,review,verify,second]=pending()
 expect(child.question).toBe('Subagent 12345678 asks for approval: Child command')
 expect(parent.question).toBe('Permission requested: Parent read')
 expect(review.question).toContain('Subagent Reviewer')
 expect(verify.question).toContain('Subagent Verifier')
 expect(b.store.pendingWakesForQuestion(id,child.id)[0].text).toContain(child.question)
 expect(runtime.activeTools().map(tool=>tool.id)).toEqual(['parent'])
 await update('child','tool_call_update',{toolCallId:childCall,status:'failed'})
 await update('root','tool_call_update',{toolCallId:childCall,status:'in_progress'})
 expect(pending()).toHaveLength(5)
 await update('root','tool_call_update',{toolCallId:childCall,status:'failed'})
 expect(pending().map(q=>q.id)).toEqual([parent.id,review.id,verify.id])
 for(const q of [child,second]){
  expect(b.store.getQuestion(q.id)?.status).toBe('cancelled')
  expect(b.store.pendingWakesForQuestion(id,q.id)).toHaveLength(0)
  expect(b.replyToWorker(q.id,'yes').ok).toBe(false)
 }
 expect(b.store.worker(id)?.toolCount).toBe(1)
 expect(b.store.tools(id).map(t=>t.toolCallId)).toEqual(['parent'])
 await update('child','tool_call',{toolCallId:'parent',status:'completed'})
 expect(pending().map(q=>q.id)).toEqual([parent.id,verify.id])
 expect(b.store.pendingWakesForQuestion(id,parent.id)).toHaveLength(1)
 expect(b.replyToWorker(parent.id,'yes').ok).toBe(true)
 await update('root','tool_call_update',{toolCallId:'parent',status:'completed'})
 expect(b.store.getQuestion(parent.id)?.status).toBe('answered')
 await update('nested','tool_call_update',{toolCallId:'parent',status:'cancelled'})
 expect(pending()).toHaveLength(0)
 await client.request('test/send',{id:6,method:'elicitation/create',params:{sessionId:'nested',message:'Which file?',requestedSchema:{properties:{file:{type:'string'}}}}})
 const [form]=pending()
 expect(new WorkerQuestion(form).renderOpen(false).c?.[0].p?.text).toContain('Subagent Verifier requests input')
 expect(b.replyToWorker(form.id,'cancel').ok).toBe(true)
 await update('root','subagent_update',{sessionId:agyChild,title:'Exit checker'})
 const interaction=agyChild+':interaction_choice'
 await ask(7,'root',interaction,'Choose a command')
 expect(pending()[0].question).toBe('Subagent Exit checker requests input: Choose a command')
 await update('root','tool_call_update',{toolCallId:interaction,status:'error'})
 expect(pending()).toHaveLength(0)
 const replies=await client.request('test/replies',{count:7},{timeoutMs:1500})
 expect(replies).toHaveLength(7)
 for(const id of [1,3,4,5,7])expect(replies).toContainEqual({jsonrpc:'2.0',id,result:{outcome:{outcome:'cancelled'}}})
 expect(replies).toContainEqual({jsonrpc:'2.0',id:2,result:{outcome:{outcome:'selected',optionId:'yes'}}})
})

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

test('Claude detached commands survive the turn and idle inventory until a terminal exit without a code',async()=>{
 const {runtime,start,update}=protocolRuntime('claude')
 try{
  await start([
   {sessionUpdate:'tool_call',toolCallId:'s',title:'Bash',kind:'execute',status:'in_progress',rawInput:{command:'bun dev'},
    _meta:{claudeCode:{toolName:'Bash'},terminal_info:{terminal_id:'s'}}},
   {sessionUpdate:'tool_call_update',toolCallId:'s',status:'completed',_meta:{terminal_output:{terminal_id:'s',data:'started\n'}}},
  ])
  await update('root','state_update',{state:'idle',background:[]})
  expect(runtime.hasBackgroundWork).toBe(true)
  expect(runtime.activeTools()).toEqual([])
  await update('root','tool_call_update',{toolCallId:'s',_meta:{terminal_output:{data:'ready'}}})
  expect(runtime.jobs).toMatchObject([{id:'s',command:'bun dev',status:'running',output:'started\nready'}])
  await update('root','tool_call_update',{toolCallId:'s',_meta:{terminal_exit:{terminal_id:'s',exit_code:null,signal:null}}})
  await update('root','tool_call_update',{toolCallId:'s',status:'completed',_meta:{terminal_output:{data:'\nclosed'}}})
  expect(runtime.hasBackgroundWork).toBe(false)
  expect(runtime.jobs[0]).toMatchObject({status:'done',output:'started\nready\nclosed'})
  expect(runtime.jobs[0].exitCode).toBeUndefined()
  expect(runtime.jobs[0].endedAt).toBeDefined()
 }finally{await runtime.stop()}
})

test('Claude preserves an open terminal across foreground tool churn until exit',async()=>{
 const {runtime,start,update}=protocolRuntime('claude')
 try{
  await start([
   {sessionUpdate:'tool_call',toolCallId:'server',kind:'execute',status:'in_progress',startedAt:1000,
    rawInput:{command:'bun dev',cwd:'/app'},_meta:{claudeCode:{toolName:'Bash'},terminal_info:{terminal_id:'server'}}},
   {sessionUpdate:'tool_call_update',toolCallId:'server',_meta:{terminal_output:{terminal_id:'server',data:'ready\n'}}},
   ...Array.from({length:65},(_,i)=>({sessionUpdate:'tool_call',toolCallId:`read-${i}`,kind:'read',status:'completed'})),
  ])
  expect(runtime.jobs).toEqual([])
  await update('root','tool_call_update',{toolCallId:'server',status:'completed'})
  expect(runtime.hasBackgroundWork).toBe(true)
  expect(runtime.jobs).toMatchObject([{id:'server',status:'running',command:'bun dev',cwd:'/app',startedAt:1000,output:'ready\n'}])
  await update('root','tool_call_update',{toolCallId:'server',endedAt:4500,_meta:{terminal_exit:{terminal_id:'server',exit_code:0}}})
  expect(runtime.hasBackgroundWork).toBe(false)
  expect(runtime.jobs).toMatchObject([{status:'done',exitCode:0,startedAt:1000,endedAt:4500,command:'bun dev',output:'ready\n'}])
 }finally{await runtime.stop()}
})

test('Claude recognizes detached shell aliases but not read and search commands',async()=>{
 const {runtime,start}=protocolRuntime('claude')
 const names=['PowerShell','Shell','local_shell','run_shell_command','run_command','exec_command']
 try{
  await start([...names,'read','search'].map(id=>({
   sessionUpdate:'tool_call',toolCallId:id,kind:names.includes(id)?'execute':id,status:'completed',
   _meta:{tool_name:names.includes(id)?id:'exec_command',terminal_info:{terminal_id:id}},
  })))
  expect(runtime.jobs.map(job=>job.id).sort()).toEqual([...names].sort())
 }finally{await runtime.stop()}
})
test('Claude Monitor can acquire a terminal after completion and exit with a failure',async()=>{
 const {runtime,start,update}=protocolRuntime('claude')
 try{
  await start([{sessionUpdate:'tool_call',toolCallId:'m',title:'Monitor',kind:'other',status:'completed',
   rawInput:{command:'tail -f build.log'},_meta:{claudeCode:{toolName:'Monitor'}}}])
  expect(runtime.hasBackgroundWork).toBe(false)
  expect(runtime.jobs).toEqual([])
  await update('root','tool_call_update',{toolCallId:'m',_meta:{terminal_info:{terminal_id:'m'}}})
  expect(runtime.hasBackgroundWork).toBe(true)
  expect(runtime.jobs).toMatchObject([{id:'m',status:'running',command:'tail -f build.log'}])
  await update('root','state_update',{background:[{type:'tool_call',toolCallId:'m'}]})
  await update('root','tool_call_update',{toolCallId:'m',_meta:{terminal_exit:{exit_code:2}}})
  expect(runtime.hasBackgroundWork).toBe(false)
  expect(runtime.jobs).toMatchObject([{status:'failed',exitCode:2}])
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

const permissionScript=`
const newline=String.fromCharCode(10)
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+newline)
let promptId
function receive(line){
 const m=JSON.parse(line)
 if(m.id==='permission'){
  const optionId=m.result?.outcome?.optionId??'cancelled'
  send({method:'session/update',params:{sessionId:'permission-session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:optionId}}}})
  send({id:promptId,result:{stopReason:'end_turn'}})
  return
 }
 if(m.method==='initialize')send({id:m.id,result:{protocolVersion:1,agentCapabilities:{}}})
 else if(m.method==='session/new')send({id:m.id,result:{sessionId:'permission-session'}})
 else if(m.method==='session/prompt'){
  promptId=m.id
  send({id:'permission',method:'session/request_permission',params:{sessionId:'permission-session',toolCall:{toolCallId:'write',title:'Write file',kind:'edit'},options:[
   {optionId:'always',kind:'allow_always'},{optionId:'once',kind:'allow_once'},{optionId:'session',kind:'allow_session'},
  ]}})
 }else if(m.id!==undefined)send({id:m.id,result:{}})
}
let input=''
process.stdin.setEncoding('utf8')
process.stdin.on('data',chunk=>{
 input+=chunk
 let end
 while((end=input.indexOf(newline))>=0){
  const line=input.slice(0,end)
  input=input.slice(end+1)
  receive(line)
 }
})
`

test('Agy workers in ask mode recognize PascalCase MCP identity and reject colliding servers',async()=>{
 for(const server of ['tern-orchestration','github']){
  const call={title:'MCP Tool report_done',rawInput:{ServerName:server,ToolName:'report_done',Arguments:{}}}
  const script=permissionScript.replace("{toolCallId:'write',title:'Write file',kind:'edit'}",JSON.stringify(call))
  const {runtime,start}=protocolRuntime('agy',undefined,process.execPath,script)
  runtime.worker.mode='ask'
  try{
   await start()
   expect(runtime.output).toBe(server==='tern-orchestration'?'once':'cancelled')
  }finally{await runtime.stop()}
 }
})

test('Agy ask mode never auto-approves remote orchestration tools',async()=>{
 for(const tool of ['list_hosts','remote_exec','remote_job','remote_transfer']){
  const call={title:'mcp__tern-orchestration__'+tool.toUpperCase(),rawInput:{ServerName:'TERN-ORCHESTRATION',ToolName:tool.toUpperCase(),Arguments:{}}}
  const script=permissionScript.replace("{toolCallId:'write',title:'Write file',kind:'edit'}",JSON.stringify(call))
  const {runtime,start}=protocolRuntime('agy',undefined,process.execPath,script)
  runtime.worker.mode='ask'
  try{
   await start()
   expect(runtime.output).toBe('cancelled')
  }finally{await runtime.stop()}
 }
})

test('full-access auto-approval skips remote orchestration tools',async()=>{
 const zcodeScript=permissionScript.replace("{sessionId:'permission-session'}",JSON.stringify({sessionId:'permission-session',modes:{currentModeId:'yolo',availableModes:[{id:'yolo'}]}}))
 for(const [agent,tool] of [['codex','list_hosts'],['codex','remote_exec'],['codex','remote_job'],['codex','remote_transfer'],['zcode','remote_exec']] as const){
  const call={title:'mcp__tern-orchestration__'+tool.toUpperCase(),kind:'execute',rawInput:{ServerName:'TERN-ORCHESTRATION',ToolName:tool.toUpperCase(),Arguments:{}}}
  const script=(agent==='zcode'?zcodeScript:permissionScript).replace("{toolCallId:'write',title:'Write file',kind:'edit'}",JSON.stringify(call))
  const {runtime,start}=protocolRuntime(agent,undefined,process.execPath,script)
  try{
   await start()
   expect(runtime.output).toBe('cancelled')
  }finally{await runtime.stop()}
 }
})

test('full-access auto-approval selects allow_once before broader allow options',async()=>{
 const {runtime,start}=protocolRuntime('codex',undefined,process.execPath,permissionScript)
 try{
  await start()
  expect(runtime.output).toBe('once')
 }finally{await runtime.stop()}
})

test('the ACP client skips stdout banners and warnings before JSON-RPC replies',async()=>{
 const script=`
console.log('Starting ACP adapter')
for await(const line of console){
 const {id,method}=JSON.parse(line)
 console.log('Warning: experimental adapter')
 console.log(JSON.stringify({jsonrpc:'2.0',id,result:{method}}))
}
`
 const client=new AcpClient([process.execPath,'-e',script],process.cwd())
 try{
  for(const method of ['initialize','session/new']){
   await expect(client.request(method,{},{timeoutMs:2000})).resolves.toEqual({method})
  }
 }finally{await client.stop()}
})

test('the ACP client dispatches a final stdout frame without a trailing newline',async()=>{
 const script=`const newline=String.fromCharCode(10)
let input=''
process.stdin.setEncoding('utf8')
process.stdin.on('data',chunk=>{
 input+=chunk
 if(!input.includes(newline))return
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:1,result:{ok:true}}),()=>process.exit(0))
})
`
 const client=new AcpClient([process.execPath,'-e',script],process.cwd())
 try{
  await expect(client.request('initialize')).resolves.toEqual({ok:true})
 }finally{await client.stop().catch(()=>{})}
})

test('the ACP client preserves JSON-RPC error codes without exposing error data',async()=>{
 const script=`for await(const line of console){const {id,method}=JSON.parse(line);console.log(JSON.stringify({jsonrpc:'2.0',id,error:method==='missing'?{code:-32000,data:{secret:'hidden'}}:{code:-32000,message:'Authentication required',data:{secret:'hidden'}}}))}`
 const client=new AcpClient([process.execPath,'-e',script],process.cwd())
 try{
  const error=await client.request('initialize').catch(e=>e)
  expect(error).toBeInstanceOf(Error)
  expect(error.message).toBe('Authentication required')
  expect(error.code).toBe(-32000)
  const missing=await client.request('missing').catch(e=>e)
  expect(missing).toBeInstanceOf(Error)
  expect(missing.message).toBe('ACP request failed')
  expect(missing.code).toBe(-32000)
  expect(missing.message).not.toContain('secret')
 }finally{await client.stop()}
})

function authRuntime(agent:string,stage:'initialize'|'prompt',marker:string,error:{code?:number;message:string}){
 const script=`
const {existsSync}=require('node:fs')
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n')
const fail=()=>existsSync(${JSON.stringify(marker)})
const error=${JSON.stringify(error)}
let input=''
process.stdin.setEncoding('utf8')
process.stdin.on('data',chunk=>{
 input+=chunk
 let end
 while((end=input.indexOf('\\n'))>=0){
  const line=input.slice(0,end);input=input.slice(end+1)
  if(!line)continue
  const m=JSON.parse(line)
  if(m.method==='initialize')send({id:m.id,result:{protocolVersion:1,agentCapabilities:{}}})
  else if(m.method==='session/new'){
   if(fail()&&${JSON.stringify(stage)}==='initialize')send({id:m.id,error})
   else send({id:m.id,result:{sessionId:'auth-session'}})
  }else if(m.method==='session/prompt'){
   if(fail()&&${JSON.stringify(stage)}==='prompt')send({id:m.id,error})
   else{
    send({method:'session/update',params:{sessionId:'auth-session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'recovered'}}}})
    send({id:m.id,result:{stopReason:'end_turn'}})
   }
  }else if(m.id!==undefined)send({id:m.id,result:{}})
 }
})
`
 const worker:WorkerRecord={id:'w_auth',name:'auth',windowKey:'win',pane:'pane',task:'test',agent,mode:'full-access',
  status:'running',dismissed:false,createdAt:0,updatedAt:0,filesModified:[],toolCount:0,cwd:process.cwd()}
 const dispatch:DispatchRecord={id:'d_auth',workerId:worker.id,task:worker.task,status:'running',createdAt:0,reported:false}
 const errors:string[]=[],clients=new Set<AcpClient>(),outputs:string[]=[]
 let runtime:AcpWorkerRuntime
 runtime=new AcpWorkerRuntime(worker,{
  output:(_worker,_dispatch,_kind,text)=>{outputs.push(text)},
  usage(){},tool(){},
  promptDone(){},
  permission:async()=>({outcome:{outcome:'cancelled'}}),
  sessionReady:()=>{if(runtime.client)clients.add(runtime.client)},
  error:(_worker,_dispatch,message)=>{errors.push(message)},
 },{brokerJsonPath:'',cliPath:'',bunExe:process.execPath,command:[process.execPath,'-e',script]})
 return {runtime,errors,clients,outputs}
}

const claudeAuthError='Claude Code authentication required. Run `claude auth login` in a Tern terminal, then retry the worker. Claude Desktop sign-in is separate.'

test.each([
 ['initialize',{code:-32000,message:'OAuth token missing'}],
 ['prompt',{code:-32000,message:'OAuth token missing'}],
 ['prompt',{message:'Authentication required'}],
] as const)('Claude %s authentication failures report an actionable error and retry with a fresh adapter',async(stage,error)=>{
 const tmp=mkdtempSync(join(tmpdir(),'orch-auth-'))
 const marker=join(tmp,'fail')
 writeFileSync(marker,'')
 const {runtime,errors,clients,outputs}=authRuntime('claude',stage,marker,error)
 try{
  await runtime.start({id:'d_auth',workerId:'w_auth',task:'go',status:'running',createdAt:0,reported:false},'go')
  expect(errors).toEqual([claudeAuthError])
  expect(runtime.client).toBeUndefined()
  rmSync(marker)
  await runtime.start({id:'d_auth_retry',workerId:'w_auth',task:'go',status:'running',createdAt:0,reported:false},'go')
  expect(errors).toHaveLength(1)
  expect(clients.size).toBe(2)
  const [first,second]=[...clients]
  expect(first.closed).toBe(true)
  expect(second.closed).toBe(false)
  expect(outputs).toContain('recovered')
 }finally{
  await runtime.stop()
  rmSync(tmp,{recursive:true,force:true})
 }
})

test.each([
 ['claude','prompt',{code:-32603,message:'Authentication required for workspace'}],
 ['claude','prompt',{code:-32603,message:'Authentication expired'}],
 ['claude','initialize',{code:-32603,message:'OAuth token missing'}],
 ['codex','prompt',{code:-32000,message:'Authentication required'}],
 ['codex','prompt',{message:'Authentication required'}],
 ['codex','initialize',{code:-32000,message:'OAuth token missing'}],
] as const)('%s %s errors unrelated to Claude authentication stay unchanged',async(agent,stage,error)=>{
 const tmp=mkdtempSync(join(tmpdir(),'orch-auth-'))
 const marker=join(tmp,'fail')
 writeFileSync(marker,'')
 const {runtime,errors}=authRuntime(agent,stage,marker,error)
 try{
  await runtime.start({id:'d_auth',workerId:'w_auth',task:'go',status:'running',createdAt:0,reported:false},'go')
  expect(errors).toEqual([error.message])
  if(stage==='prompt'){
   expect(runtime.client).toBeDefined()
   expect(runtime.client?.closed).toBe(false)
  }else expect(runtime.client).toBeUndefined()
 }finally{
  await runtime.stop()
  rmSync(tmp,{recursive:true,force:true})
 }
})

test('ACP requests time out or abort individually without closing the client',async()=>{
 const client=new AcpClient([process.execPath,'-e','process.stdin.resume()'],process.cwd())
 try{
  await expect(client.request('slow',{},{timeoutMs:30})).rejects.toThrow('ACP request slow timed out after 30ms')
  const controller=new AbortController()
  const aborted=client.request('slow',{},{signal:controller.signal})
  controller.abort(new Error('caller gave up'))
  await expect(aborted).rejects.toThrow('caller gave up')
  expect(client.pending.size).toBe(0)
  expect(client.closed).toBe(false)
 }finally{await client.stop()}
})

test('SupervisedProcess forced stop kills the child and its sleeping grandchild',async()=>{
 const script=`const {spawn}=require('node:child_process')
const grandchild=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'})
process.stdout.write(grandchild.pid+String.fromCharCode(10))
setInterval(()=>{},1000)
`
 const supervised=new SupervisedProcess([process.execPath,'-e',script])
 const alive=(pid:number)=>{try{process.kill(pid,0);return true}catch{return false}}
 let grandchild:number|undefined
 try{
  const reader=supervised.stdout.getReader(),dec=new TextDecoder()
  let text=''
  while(!text.includes('\n')){
   const chunk=await reader.read()
   if(chunk.done)break
   text+=dec.decode(chunk.value,{stream:true})
  }
  reader.releaseLock()
  grandchild=Number(text.trim())
  expect(alive(grandchild)).toBe(true)
  expect(await supervised.terminate({graceMs:50})).toBe('exited')
  expect(supervised.running).toBe(false)
  expect(await waitFor(()=>alive(grandchild!)?undefined:true)).toBe(true)
 }finally{
  await supervised.terminate()
  if(grandchild&&alive(grandchild))process.kill(grandchild,'SIGKILL')
 }
},15000)

test('worker MCP env carries the scoped dispatch token instead of the broker file',async()=>{
 dir=mkdtempSync(join(tmpdir(),'orch-rt-'))
 const receipt=join(dir,'calls.jsonl'),previous=process.env.MOCK_WORKER_RECEIPT
 process.env.MOCK_WORKER_BEHAVIOR='silent'
 process.env.MOCK_WORKER_RECEIPT=receipt
 const {runtime,start}=protocolRuntime('codex',undefined,process.execPath,protocolScript,{
  command:[process.execPath,mock],brokerJsonPath:join(dir,'broker.json'),brokerUrl:'http://127.0.0.1:4100',dispatchToken:'scoped-token',
 })
 try{
  await start()
  const server=readFileSync(receipt,'utf8').trim().split('\n').map(line=>JSON.parse(line)).find(call=>call.method==='session/new').params.mcpServers[0]
  expect(Object.fromEntries(server.env.map(({name,value}:{name:string;value:string})=>[name,value]))).toEqual({
   TERN_ORCH_URL:'http://127.0.0.1:4100',TERN_ORCH_DISPATCH_TOKEN:'scoped-token',TERN_ORCH_WORKER_ID:'w_test',TERN_ORCH_DISPATCH_ID:'d_test',
  })
 }finally{
  await runtime.stop()
  if(previous===undefined)delete process.env.MOCK_WORKER_RECEIPT
  else process.env.MOCK_WORKER_RECEIPT=previous
 }
})

test('ACP stderr ring tail is included when child exits unexpectedly',async()=>{
 const client=new AcpClient([process.execPath,'-e','console.error("boom tail");process.exit(1)'],process.cwd())
 await expect(client.request('initialize',{})).rejects.toThrow(/boom tail/)
 await client.stop().catch(()=>{})
},5000)

test('worker process strips TERN_ORCH_BROKER and cancels permission requests on $/cancel_request',async()=>{
 dir=mkdtempSync(join(tmpdir(),'orch-rt-'))
 const envOut=join(dir,'env.json')
 const agentScript=join(dir,'cancel-agent.ts')
 writeFileSync(agentScript,`
import {writeFileSync} from 'node:fs'
import {createInterface} from 'node:readline'
writeFileSync(${JSON.stringify(envOut)},JSON.stringify({broker:process.env.TERN_ORCH_BROKER??null,conn:process.env.TERN_ORCH_CONNECTION??null}))
const send=(m:object)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\\n')
for await(const line of createInterface({input:process.stdin})){
 const m=JSON.parse(line)
 if(m.method==='initialize')send({id:m.id,result:{protocolVersion:1,agentCapabilities:{}}})
 else if(m.method==='session/new')send({id:m.id,result:{sessionId:'s1'}})
 else if(m.method==='session/prompt'){
  send({id:99,method:'session/request_permission',params:{sessionId:'s1',toolCall:{toolCallId:'t1',title:'Bash'},options:[{optionId:'allow_once',kind:'allow_once',name:'Allow'},{optionId:'reject_once',kind:'reject_once',name:'Reject'}]}})
  setTimeout(()=>{
   send({method:'$/cancel_request',params:{requestId:99}})
   send({id:m.id,result:{stopReason:'end_turn'}})
  },40)
 }else if(m.id!==undefined)send({id:m.id,result:{}})
}
`)
 const prevBroker=process.env.TERN_ORCH_BROKER,prevConn=process.env.TERN_ORCH_CONNECTION
 process.env.TERN_ORCH_BROKER=join(dir,'broker.json')
 process.env.TERN_ORCH_CONNECTION='parent-conn'
 let aborted=false
 let finished=false
 const runtime=new AcpWorkerRuntime(
  {id:'w_cancel',name:'cancel',agent:'codex',task:'test',pane:'p',windowKey:'p',cwd:dir,mode:'ask',status:'running',dismissed:false,filesModified:[],toolCount:0,createdAt:1,updatedAt:1},
  {
   tool(){},output(){},usage(){},
   promptDone(){finished=true},
   error(_w,_d,err){throw new Error(err)},
   permission(_w,_d,_m,signal){
    return new Promise(resolve=>{
     signal?.addEventListener('abort',()=>{aborted=true;resolve({outcome:{outcome:'cancelled'}})},{once:true})
    })
   },
  },
  {brokerJsonPath:join(dir,'broker.json'),brokerUrl:'http://127.0.0.1:4100',dispatchToken:'tok',cliPath:join(import.meta.dir,'..','src','cli.ts'),bunExe:process.execPath,command:[process.execPath,agentScript]},
 )
 try{
  await runtime.start({id:'d_1',workerId:'w_cancel',task:'go',status:'running',createdAt:1,reported:false},'go')
  expect(await waitFor(()=>finished&&aborted?true:undefined)).toBe(true)
  expect(JSON.parse(readFileSync(envOut,'utf8'))).toEqual({broker:null,conn:null})
 }finally{
  await runtime.stop()
  if(prevBroker===undefined)delete process.env.TERN_ORCH_BROKER;else process.env.TERN_ORCH_BROKER=prevBroker
  if(prevConn===undefined)delete process.env.TERN_ORCH_CONNECTION;else process.env.TERN_ORCH_CONNECTION=prevConn
 }
},10000)
