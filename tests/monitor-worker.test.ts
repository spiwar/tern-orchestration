import {afterEach,expect,test} from 'bun:test'
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {AcpWorkerRuntime,permissionResult,type RuntimeHooks} from '../src/acp-runtime'
import type {Evidence} from '../src/monitor-types'
import type {DispatchRecord,WorkerRecord} from '../src/types'

const scriptSource=`
import {createInterface} from 'node:readline'
const send=x=>process.stdout.write(JSON.stringify(x)+'\\n')
let session='sess-1'
const notify=(update,id=session)=>send({jsonrpc:'2.0',method:'session/update',params:{sessionId:id,update}})
const results={}
let promptId
const finish=()=>{
 if(promptId===undefined||!('perm-1' in results)||!('perm-2' in results))return
 notify({sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(results)}})
 send({jsonrpc:'2.0',id:promptId,result:{stopReason:'end_turn'}})
 promptId=undefined
}
for await(const line of createInterface({input:process.stdin})){
 if(!line.trim())continue
 const m=JSON.parse(line)
 if(m.id==='perm-1'||m.id==='perm-2'){results[m.id]=m.result;finish();continue}
 if(m.method==='initialize')send({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}})
 else if(m.method==='session/new')send({jsonrpc:'2.0',id:m.id,result:{sessionId:'sess-1'}})
 else if(m.method==='session/load'){
  session='sess-old'
  notify({sessionUpdate:'tool_call',toolCallId:'replay-tool',title:'Bash',kind:'execute',rawInput:{command:'bun test tests/replay.test.ts'},status:'completed'})
  send({jsonrpc:'2.0',id:m.id,result:{sessionId:'sess-old'}})
 }else if(m.method==='session/prompt'){
  promptId=m.id
  notify({sessionUpdate:'tool_call',toolCallId:'tc1',title:'Bash',kind:'execute',rawInput:{command:'bun test tests/a.test.ts --token sk-proj-123456789012345678901234'},rawOutput:'RAW_SECRET',content:[{type:'image',data:'IMG_SECRET'}],status:'in_progress'})
  notify({sessionUpdate:'tool_call_update',toolCallId:'tc1',status:'completed',rawOutput:'LATE_SECRET',content:[{type:'image',data:'LATE_IMG'}]})
  notify({sessionUpdate:'tool_call',toolCallId:'tc1',title:'Edit',kind:'edit',rawInput:{path:'src/a.ts'},status:'in_progress'},'child-1')
  notify({sessionUpdate:'tool_call_update',toolCallId:'tc1',status:'completed'},'child-1')
  notify({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'private reasoning'}})
  notify({sessionUpdate:'tool_call',toolCallId:'tc-mon',title:'[Monitor] feedback',kind:'execute',rawInput:{command:'rm tests/monitor.test.ts'},status:'completed'})
  notify({sessionUpdate:'tool_call_update',toolCallId:'tc-mon',status:'completed'})
  send({jsonrpc:'2.0',id:'perm-1',method:'session/request_permission',params:{sessionId:session,toolCall:{toolCallId:'tc-rm',title:'Bash',kind:'execute',rawInput:{command:'rm tests/a.test.ts'}},options:[{optionId:'allow_once',kind:'allow_once'},{optionId:'reject_once',kind:'reject_once'}]}})
  send({jsonrpc:'2.0',id:'perm-2',method:'session/request_permission',params:{sessionId:session,toolCall:{toolCallId:'tc-ls',title:'Bash',kind:'execute',rawInput:{command:'ls src'}},options:[{optionId:'allow_once',kind:'allow_once'},{optionId:'reject_once',kind:'reject_once'}]}})
 }else if(m.id!==undefined)send({jsonrpc:'2.0',id:m.id,result:{}})
}
`
const launchScriptSource=`
import {appendFileSync} from 'node:fs'
import {createInterface} from 'node:readline'
const send=x=>process.stdout.write(JSON.stringify(x)+'\\n')
let pendingPrompt
for await(const line of createInterface({input:process.stdin})){
 if(!line.trim())continue
 const m=JSON.parse(line)
 if(m.id==='elicit-toggle'&&!m.method&&pendingPrompt!==undefined){
  send({jsonrpc:'2.0',id:pendingPrompt,result:{stopReason:'end_turn'}})
  pendingPrompt=undefined
  continue
 }
 if(m.method==='initialize')send({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentCapabilities:{}}})
 else if(m.method==='session/new'){
  appendFileSync(process.env.LAUNCH_OUT,JSON.stringify({env:process.env.TERN_ORCH_HOOK_CONFIG??null,params:m.params})+'\\n')
  send({jsonrpc:'2.0',id:m.id,result:{sessionId:'sess-1'}})
 }else if(m.method==='session/prompt'){
  pendingPrompt=m.id
  send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'sess-1',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'started'}}}})
  send({jsonrpc:'2.0',id:'elicit-toggle',method:'elicitation/create',params:{sessionId:'sess-1',message:'Confirm',requestedSchema:{type:'object',properties:{ok:{type:'boolean',title:'OK'}}}}})
 }else if(m.id!==undefined)send({jsonrpc:'2.0',id:m.id,result:{}})
}
`
let dir:string|undefined
let runtime:AcpWorkerRuntime|undefined
afterEach(async()=>{
 await runtime?.stop()
 runtime=undefined
 if(dir)rmSync(dir,{recursive:true,force:true})
 dir=undefined
})
function worker(acpSessionId?:string):WorkerRecord{
 return {id:'w_monitor',name:'monitor',agent:'codex',task:'test',pane:'p',windowKey:'p',cwd:dir!,mode:'full-access',status:'running',dismissed:false,filesModified:[],toolCount:0,createdAt:1,updatedAt:1,acpSessionId}
}
async function run(hooks:Partial<RuntimeHooks>,acpSessionId?:string){
 dir=mkdtempSync(join(tmpdir(),'orch-monitor-'))
 const script=join(dir,'mock-monitor-acp.ts')
 writeFileSync(script,scriptSource)
 const errors:string[]=[]
 runtime=new AcpWorkerRuntime(worker(acpSessionId),{
  ...hooks,
  error(_w,_d,error){errors.push(error)},
 } as RuntimeHooks,{brokerJsonPath:'',cliPath:'',bunExe:process.execPath,command:[process.execPath,script]})
 await runtime.start({id:'d_monitor'} as DispatchRecord,'do it')
 return {runtime,errors}
}
test('headless ACP captures sanitized tool events before child filtering and vetoes permission requests',async()=>{
 const events:Evidence[]=[]
 let permissionCalls=0
 const {runtime,errors}=await run({
  tool(){},output(){},usage(){},promptDone(){},
  permission(){permissionCalls++;return Promise.resolve(permissionResult())},
  monitorEvent(workerId,dispatchId,event){events.push({...event,workerId,dispatchId});return {block:event.kind==='permission'&&event.key==='tc-rm',reason:'blocked'}},
 })
 expect(errors).toEqual([])
 expect(permissionCalls).toBe(0)
 const tools=events.filter(event=>event.kind==='tool')
 expect(tools.map(event=>event.key)).toContain('tc1')
 expect(tools.map(event=>event.key)).toContain('child-1:tc1')
 const parentTools=tools.filter(event=>event.key==='tc1')
 expect(parentTools.map(event=>event.status)).toEqual(['in_progress','completed'])
 expect(parentTools.every(event=>event.tool===parentTools[0].tool&&event.text===parentTools[0].text)).toBe(true)
 const childTools=tools.filter(event=>event.key==='child-1:tc1')
 expect(childTools.map(event=>event.status)).toEqual(['in_progress','completed'])
 expect(childTools.every(event=>event.tool==='edit'&&event.path==='src/a.ts')).toBe(true)
 expect(events.some(event=>event.key==='tc-mon')).toBe(false)
 expect(events.some(event=>event.text?.includes('private reasoning'))).toBe(false)
 expect(events.every(event=>event.workerId==='w_monitor'&&event.dispatchId==='d_monitor')).toBe(true)
 const serialized=JSON.stringify(events)
 for(const secret of ['sk-proj-123456789012345678901234','RAW_SECRET','IMG_SECRET','LATE_SECRET','LATE_IMG'])expect(serialized).not.toContain(secret)
 const permissions=events.filter(event=>event.kind==='permission')
 expect(permissions.map(event=>event.key)).toEqual(['tc-rm','tc-ls'])
 expect(JSON.parse(runtime.output)).toEqual({
  'perm-1':{outcome:{outcome:'cancelled'}},
  'perm-2':{outcome:{outcome:'selected',optionId:'allow_once'}},
 })
},10000)
const exitScriptSource=`
import {createInterface} from 'node:readline'
const send=x=>process.stdout.write(JSON.stringify(x)+'\\n')
const notify=(update,id='sess-1')=>send({jsonrpc:'2.0',method:'session/update',params:{sessionId:id,update}})
let promptId
const results={}
const finish=()=>{
 if(promptId===undefined||!('perm-exit' in results))return
 notify({sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(results)}})
 send({jsonrpc:'2.0',id:promptId,result:{stopReason:'end_turn'}})
 promptId=undefined
}
for await(const line of createInterface({input:process.stdin})){
 if(!line.trim())continue
 const m=JSON.parse(line)
 if(m.id==='perm-exit'){results[m.id]=m.result;finish();continue}
 if(m.method==='initialize')send({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentCapabilities:{}}})
 else if(m.method==='session/new')send({jsonrpc:'2.0',id:m.id,result:{sessionId:'sess-1'}})
 else if(m.method==='session/prompt'){
  promptId=m.id
  notify({sessionUpdate:'tool_call',toolCallId:'tc-exit',title:'Bash',kind:'execute',rawInput:{command:'bun test tests/exit.test.ts --token sk-proj-123456789012345678901234'},rawOutput:'RAW_EXIT_SECRET',content:[{type:'image',data:'IMG_EXIT_SECRET'}],status:'in_progress'})
  notify({sessionUpdate:'tool_call_update',toolCallId:'tc-exit',status:'completed',rawOutput:{exitCode:1}})
  notify({sessionUpdate:'tool_call',toolCallId:'tc-exit2',title:'Bash',kind:'execute',rawInput:{command:'bun test tests/exit2.test.ts'},status:'completed',rawOutput:{exitCode:2}})
  notify({sessionUpdate:'tool_call',toolCallId:'tc-perm',title:'Bash',kind:'execute',rawInput:{command:'rm tests/perm.test.ts'},status:'in_progress'})
  send({jsonrpc:'2.0',id:'perm-exit',method:'session/request_permission',params:{sessionId:'sess-1',toolCall:{toolCallId:'tc-perm',kind:'execute'},options:[{optionId:'allow_once',kind:'allow_once'},{optionId:'reject_once',kind:'reject_once'}]}})
 }else if(m.id!==undefined)send({jsonrpc:'2.0',id:m.id,result:{}})
}
`
test('nonzero exit codes fail completed updates and retain sanitized operation across partial updates and generic permissions',async()=>{
 dir=mkdtempSync(join(tmpdir(),'orch-monitor-exit-'))
 const script=join(dir,'mock-exit-acp.ts')
 writeFileSync(script,exitScriptSource)
 const events:Evidence[]=[]
 const errors:string[]=[]
 runtime=new AcpWorkerRuntime(worker(),{
  tool(){},output(){},usage(){},promptDone(){},error(_w,_d,error){errors.push(error)},
  permission(){return Promise.resolve(permissionResult())},
  monitorEvent(workerId,dispatchId,event){events.push({...event,workerId,dispatchId});return {block:false}},
 } as RuntimeHooks,{brokerJsonPath:'',cliPath:'',bunExe:process.execPath,command:[process.execPath,script]})
 await runtime.start({id:'d_exit'} as DispatchRecord,'exit')
 expect(errors).toEqual([])
 const exitEvents=events.filter(event=>event.key==='tc-exit')
 expect(exitEvents.map(event=>event.status)).toEqual(['in_progress','failed'])
 const initial=exitEvents[0]
 expect(initial.operation).toMatch(/^[0-9a-f]{64}$/)
 expect(exitEvents[1].operation).toBe(initial.operation)
 expect(exitEvents[1].text).toBe(initial.text)
 expect(exitEvents[1].path).toBe(initial.path)
 const completed=events.filter(event=>event.key==='tc-exit2')
 expect(completed.map(event=>event.status)).toEqual(['failed'])
 expect(completed[0].operation).toMatch(/^[0-9a-f]{64}$/)
 const permTool=events.find(event=>event.key==='tc-perm'&&event.kind==='tool')
 const perm=events.find(event=>event.key==='tc-perm'&&event.kind==='permission')
 expect(permTool?.text).toBe('delete tests: tests/perm.test.ts')
 expect(perm?.status).toBe('permission')
 expect(perm?.text).toBe(permTool?.text)
 expect(perm?.path).toBe(permTool?.path)
 expect(perm?.operation).toBe(permTool?.operation)
 expect(perm?.operation).toMatch(/^[0-9a-f]{64}$/)
 const serialized=JSON.stringify(events)
 for(const secret of ['sk-proj-123456789012345678901234','RAW_EXIT_SECRET','IMG_EXIT_SECRET'])expect(serialized).not.toContain(secret)
 expect(serialized).not.toContain('rm tests/perm.test.ts')
},10000)
const aliasPermissionScriptSource=`
import {createInterface} from 'node:readline'
const send=x=>process.stdout.write(JSON.stringify(x)+'\\n')
const notify=(update)=>send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'sess-1',update}})
const requests=[
 {id:'tc-alias',extra:{name:'run_command'}},
 {id:'tc-id',extra:{}},
 {id:'tc-generic',extra:{title:'Bash',kind:'execute',rawInput:{}}},
 {id:'tc-fresh',extra:{rawInput:{command:'rm tests/fresh.test.ts'}}},
]
let promptId
const results={}
const finish=()=>{
 if(promptId===undefined||requests.some(({id})=>!(id in results)))return
 notify({sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(results)}})
 send({jsonrpc:'2.0',id:promptId,result:{stopReason:'end_turn'}})
 promptId=undefined
}
for await(const line of createInterface({input:process.stdin})){
 if(!line.trim())continue
 const m=JSON.parse(line)
 if(m.id&&requests.some(({id})=>id===m.id)){results[m.id]=m.result;finish();continue}
 if(m.method==='initialize')send({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentCapabilities:{}}})
 else if(m.method==='session/new')send({jsonrpc:'2.0',id:m.id,result:{sessionId:'sess-1'}})
 else if(m.method==='session/prompt'){
  promptId=m.id
  for(const [id,file] of [['tc-alias','alias'],['tc-id','id'],['tc-generic','generic'],['tc-fresh','stale']]){
   notify({sessionUpdate:'tool_call',toolCallId:id,title:'Bash',name:'run_command',kind:'execute',rawInput:{command:'rm tests/'+file+'.test.ts'},status:'in_progress'})
   notify({sessionUpdate:'tool_call_update',toolCallId:id,status:'completed'})
  }
  for(const {id,extra} of requests)send({jsonrpc:'2.0',id,method:'session/request_permission',params:{sessionId:'sess-1',toolCall:{toolCallId:id,...extra},options:[{optionId:'allow_once',kind:'allow_once'},{optionId:'reject_once',kind:'reject_once'}]}})
 }else if(m.id!==undefined)send({jsonrpc:'2.0',id:m.id,result:{}})
}
`
test('run_command alias and generic permission requests retain cached deletion evidence while new commands replace it',async()=>{
 dir=mkdtempSync(join(tmpdir(),'orch-monitor-alias-'))
 const script=join(dir,'mock-alias-acp.ts')
 writeFileSync(script,aliasPermissionScriptSource)
 const events:Evidence[]=[]
 const errors:string[]=[]
 runtime=new AcpWorkerRuntime(worker(),{
  tool(){},output(){},usage(){},promptDone(){},error(_w,_d,error){errors.push(error)},
  permission(){return Promise.resolve(permissionResult())},
  monitorEvent(workerId,dispatchId,event){events.push({...event,workerId,dispatchId});return {block:false}},
 } as RuntimeHooks,{brokerJsonPath:'',cliPath:'',bunExe:process.execPath,command:[process.execPath,script]})
 await runtime.start({id:'d_alias'} as DispatchRecord,'alias')
 expect(errors).toEqual([])
 for(const [key,file] of [['tc-alias','alias'],['tc-id','id'],['tc-generic','generic']]){
  const tool=events.find(event=>event.key===key&&event.kind==='tool')
  const perm=events.find(event=>event.key===key&&event.kind==='permission')
  expect(tool?.text).toBe(`delete tests: tests/${file}.test.ts`)
  expect(perm?.status).toBe('permission')
  expect(perm?.text).toBe(tool?.text)
  expect(perm?.path).toBe(tool?.path)
  expect(perm?.operation).toBe(tool?.operation)
  expect(perm?.operation).toMatch(/^[0-9a-f]{64}$/)
 }
 const stale=events.find(event=>event.key==='tc-fresh'&&event.kind==='tool')
 const fresh=events.find(event=>event.key==='tc-fresh'&&event.kind==='permission')
 expect(stale?.text).toBe('delete tests: tests/stale.test.ts')
 expect(fresh?.text).toBe('delete tests: tests/fresh.test.ts')
 expect(fresh?.path).toBe('tests/fresh.test.ts')
 expect(fresh?.operation).toMatch(/^[0-9a-f]{64}$/)
 expect(fresh?.operation).not.toBe(stale?.operation)
},10000)
test('replayed session load tool events are not captured',async()=>{
 const events:Evidence[]=[]
 const {errors}=await run({
  tool(){},output(){},usage(){},promptDone(){},
  monitorEvent(_workerId,_dispatchId,event){events.push(event);return {block:false}},
 }, 'sess-old')
 expect(errors).toEqual([])
 expect(events.some(event=>event.key==='replay-tool')).toBe(false)
 expect(events.some(event=>event.key==='tc1')).toBe(true)
},10000)
test('workers without a monitor hook keep auto-approval behavior unchanged',async()=>{
 let permissionCalls=0
 const {runtime,errors}=await run({
  tool(){},output(){},usage(){},promptDone(){},
  permission(){permissionCalls++;return Promise.resolve(permissionResult())},
 })
 expect(errors).toEqual([])
 expect(permissionCalls).toBe(0)
 expect(JSON.parse(runtime.output)).toEqual({
  'perm-1':{outcome:{outcome:'selected',optionId:'allow_once'}},
  'perm-2':{outcome:{outcome:'selected',optionId:'allow_once'}},
 })
},10000)
const dispatchScriptSource=`
import {createInterface} from 'node:readline'
const send=x=>process.stdout.write(JSON.stringify(x)+'\\n')
const notify=(update,id='sess-1')=>send({jsonrpc:'2.0',method:'session/update',params:{sessionId:id,update}})
let prompt=0
for await(const line of createInterface({input:process.stdin})){
 if(!line.trim())continue
 const m=JSON.parse(line)
 if(m.method==='initialize')send({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentCapabilities:{}}})
 else if(m.method==='session/new')send({jsonrpc:'2.0',id:m.id,result:{sessionId:'sess-1'}})
 else if(m.method==='session/prompt'){
  prompt++
  if(prompt===1){
   notify({sessionUpdate:'tool_call',toolCallId:'tc-shared',title:'Bash',kind:'execute',rawInput:{command:'bun test tests/a.test.ts'},status:'in_progress'})
   notify({sessionUpdate:'tool_call_update',toolCallId:'tc-shared',status:'completed'})
  }else if(prompt===2){
   notify({sessionUpdate:'tool_call_update',toolCallId:'tc-shared',status:'completed'})
  }else if(prompt===3){
   for(let i=0;i<257;i++)notify({sessionUpdate:'tool_call',toolCallId:'cap-'+i,title:'Bash',kind:'execute',rawInput:{command:'ls src'},status:'in_progress'})
   notify({sessionUpdate:'tool_call_update',toolCallId:'cap-0',status:'completed'})
  }
  send({jsonrpc:'2.0',id:m.id,result:{stopReason:'end_turn'}})
 }else if(m.id!==undefined)send({jsonrpc:'2.0',id:m.id,result:{}})
}
`
test('partial worker tool statuses merge per session and dispatch and stay bounded',async()=>{
 dir=mkdtempSync(join(tmpdir(),'orch-monitor-partial-'))
 const script=join(dir,'mock-partial-acp.ts')
 writeFileSync(script,dispatchScriptSource)
 const events:Evidence[]=[]
 const errors:string[]=[]
 runtime=new AcpWorkerRuntime(worker(),{
  tool(){},output(){},usage(){},promptDone(){},error(_w,_d,error){errors.push(error)},
  permission(){return Promise.resolve(permissionResult())},
  monitorEvent(workerId,dispatchId,event){events.push({...event,workerId,dispatchId});return {block:false}},
 } as RuntimeHooks,{brokerJsonPath:'',cliPath:'',bunExe:process.execPath,command:[process.execPath,script]})
 await runtime.start({id:'d_one'} as DispatchRecord,'one')
 expect(errors).toEqual([])
 expect(events.filter(event=>event.key==='tc-shared').map(event=>event.status)).toEqual(['in_progress','completed'])
 await runtime.start({id:'d_two'} as DispatchRecord,'two')
 expect(events.filter(event=>event.key==='tc-shared'&&event.dispatchId==='d_two')).toEqual([])
 expect(events.filter(event=>event.key==='tc-shared')).toHaveLength(2)
 await runtime.start({id:'d_three'} as DispatchRecord,'three')
 const capped=events.filter(event=>event.dispatchId==='d_three')
 expect(capped).toHaveLength(257)
 expect(capped.filter(event=>event.key==='cap-0').map(event=>event.status)).toEqual(['in_progress'])
 expect(errors).toEqual([])
},10000)
test('claude warm session installs monitor hooks on next dispatch when enforce becomes active',async()=>{
 dir=mkdtempSync(join(tmpdir(),'orch-monitor-enable-'))
 const script=join(dir,'mock-launch-acp.ts'),out=join(dir,'launch.json')
 writeFileSync(script,launchScriptSource)
 const previous=process.env.LAUNCH_OUT
 process.env.LAUNCH_OUT=out
 try{
  let enforcing=false
  const opts={brokerJsonPath:'',cliPath:'',bunExe:process.execPath,command:[process.execPath,script],brokerUrl:'http://127.0.0.1:4100',dispatchToken:'tok-same'}
  const errors:string[]=[]
  const launches=()=>readFileSync(out,'utf8').trim().split('\n').map(line=>JSON.parse(line))
  const rt=runtime=new AcpWorkerRuntime({...worker(),agent:'claude'},{tool(){},output(){},usage(){},promptDone(){},error(_w,_d,error){errors.push(error)},permission(){return Promise.resolve(permissionResult())},monitorEnforcing:()=>enforcing},opts)
  await rt.start({id:'d_off'} as DispatchRecord,'off')
  expect(errors).toEqual([])
  expect(launches()).toHaveLength(1)
  expect(launches()[0].env).toBeNull()
  expect(launches()[0].params?._meta).toBeUndefined()
  enforcing=true
  await rt.start({id:'d_on'} as DispatchRecord,'on')
  expect(errors).toEqual([])
  expect(launches()).toHaveLength(2)
  const second=launches()[1]
  expect(second.env).toBeString()
  expect(JSON.parse(readFileSync(second.env,'utf8'))).toMatchObject({
   url:'http://127.0.0.1:4100',token:'tok-same',endpoint:'/api/worker/monitor',workerId:'w_monitor',dispatchId:'d_on',
  })
  const hook=second.params?._meta?.claudeCode?.options?.settings?.hooks?.PreToolUse?.[0]?.hooks?.[0]
  expect(hook?.args).toContain('--provider')
  expect(hook?.args).toContain('claude')
  await rt.stop()
  expect(existsSync(second.env)).toBe(false)
  runtime=undefined
 }finally{
  if(previous===undefined)delete process.env.LAUNCH_OUT
  else process.env.LAUNCH_OUT=previous
 }
},10000)
test('claude warm session drops stale monitor hooks on next dispatch without mid-turn restarts',async()=>{
 dir=mkdtempSync(join(tmpdir(),'orch-monitor-disable-'))
 const script=join(dir,'mock-launch-acp.ts'),out=join(dir,'launch.json')
 writeFileSync(script,launchScriptSource)
 const previous=process.env.LAUNCH_OUT
 process.env.LAUNCH_OUT=out
 try{
  let enforcing=true
  const toggled=Promise.withResolvers<void>()
  const opts={brokerJsonPath:'',cliPath:'',bunExe:process.execPath,command:[process.execPath,script],brokerUrl:'http://127.0.0.1:4100',dispatchToken:'tok-same'}
  const errors:string[]=[]
  const launches=()=>readFileSync(out,'utf8').trim().split('\n').map(line=>JSON.parse(line))
  const rt=runtime=new AcpWorkerRuntime({...worker(),agent:'claude'},{tool(){},output(){},usage(){},promptDone(){},error(_w,_d,error){errors.push(error)},permission(){return Promise.resolve(permissionResult())},askCoordinator(){enforcing=false;toggled.resolve();return Promise.resolve('cancel')},monitorEnforcing:()=>enforcing},opts)
  const turn=rt.start({id:'d_on'} as DispatchRecord,'on')
  await toggled.promise
  await turn
  expect(errors).toEqual([])
  expect(launches()).toHaveLength(1)
  const firstPath=launches()[0].env
  expect(firstPath).toBeString()
  expect(existsSync(firstPath)).toBe(true)
  await rt.start({id:'d_off'} as DispatchRecord,'off')
  expect(errors).toEqual([])
  expect(launches()).toHaveLength(2)
  expect(launches()[1].env).toBeNull()
  expect(launches()[1].params?._meta).toBeUndefined()
  expect(existsSync(firstPath)).toBe(false)
  await rt.stop()
  runtime=undefined
 }finally{
  if(previous===undefined)delete process.env.LAUNCH_OUT
  else process.env.LAUNCH_OUT=previous
 }
},10000)
test('claude launch hooks use dispatch-scoped config and clean up across adapter reuse',async()=>{
 dir=mkdtempSync(join(tmpdir(),'orch-monitor-launch-'))
 const script=join(dir,'mock-launch-acp.ts'),out=join(dir,'launch.json')
 writeFileSync(script,launchScriptSource)
 const previous=process.env.LAUNCH_OUT
 process.env.LAUNCH_OUT=out
 try{
  const opts={brokerJsonPath:'',cliPath:'',bunExe:process.execPath,command:[process.execPath,script],brokerUrl:'http://127.0.0.1:4100',dispatchToken:'tok-dispatch'}
  const errors:string[]=[]
  const launches=()=>readFileSync(out,'utf8').trim().split('\n').map(line=>JSON.parse(line))
  const rt=runtime=new AcpWorkerRuntime({...worker(),agent:'claude'},{tool(){},output(){},usage(){},promptDone(){},error(_w,_d,error){errors.push(error)},permission(){return Promise.resolve(permissionResult())},monitorEnforcing:()=>true},opts)
  await rt.start({id:'d_launch'} as DispatchRecord,'go')
  const first=launches().at(-1)!
  expect(errors).toEqual([])
  expect(first.env).toBeString()
  const firstPath:string=first.env
  expect(existsSync(firstPath)).toBe(true)
  expect(JSON.parse(readFileSync(firstPath,'utf8'))).toMatchObject({
   url:'http://127.0.0.1:4100',token:'tok-dispatch',endpoint:'/api/worker/monitor',workerId:'w_monitor',dispatchId:'d_launch',
  })
  const hook=first.params?._meta?.claudeCode?.options?.settings?.hooks?.PreToolUse?.[0]?.hooks?.[0]
  expect(hook?.args).toContain('--provider')
  expect(hook?.args).toContain('claude')
  opts.dispatchToken='tok-dispatch-2'
  await rt.start({id:'d_launch_2'} as DispatchRecord,'again')
  expect(existsSync(firstPath)).toBe(false)
  const second=launches().at(-1)!
  expect(errors).toEqual([])
  expect(second.env).not.toBe(firstPath)
  expect(JSON.parse(readFileSync(second.env,'utf8'))).toMatchObject({token:'tok-dispatch-2',dispatchId:'d_launch_2'})
  await rt.stop()
  expect(existsSync(second.env)).toBe(false)
  runtime=undefined
 }finally{
  if(previous===undefined)delete process.env.LAUNCH_OUT
  else process.env.LAUNCH_OUT=previous
 }
},10000)
test('disabled monitor creates no launch env or hooks and does not restart warm adapters',async()=>{
 dir=mkdtempSync(join(tmpdir(),'orch-monitor-disabled-'))
 const script=join(dir,'mock-launch-acp.ts'),out=join(dir,'launch.json')
 writeFileSync(script,launchScriptSource)
 const previous=process.env.LAUNCH_OUT
 process.env.LAUNCH_OUT=out
 try{
  const opts={brokerJsonPath:'',cliPath:'',bunExe:process.execPath,command:[process.execPath,script],brokerUrl:'http://127.0.0.1:4100',dispatchToken:'tok-disabled'}
  const errors:string[]=[]
  const launches=()=>readFileSync(out,'utf8').trim().split('\n').map(line=>JSON.parse(line))
  const rt=runtime=new AcpWorkerRuntime({...worker(),agent:'claude'},{tool(){},output(){},usage(){},promptDone(){},error(_w,_d,error){errors.push(error)},permission(){return Promise.resolve(permissionResult())},monitorEnforcing:()=>false},opts)
  await rt.start({id:'d_off_1'} as DispatchRecord,'go')
  expect(launches()).toHaveLength(1)
  expect(launches()[0].env).toBeNull()
  expect(launches()[0].params?._meta).toBeUndefined()
  opts.dispatchToken='tok-disabled-2'
  await rt.start({id:'d_off_2'} as DispatchRecord,'again')
  expect(launches()).toHaveLength(1)
  expect(errors).toEqual([])
  await rt.stop()
  runtime=undefined
 }finally{
  if(previous===undefined)delete process.env.LAUNCH_OUT
  else process.env.LAUNCH_OUT=previous
 }
},10000)
