import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {AcpWorkerRuntime,permissionResult,type RuntimeHooks} from '../src/acp-runtime'
import type {Evidence} from '../src/overseer-types'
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
  notify({sessionUpdate:'tool_call',toolCallId:'tc-mon',title:'[Overseer] feedback',kind:'execute',rawInput:{command:'rm tests/overseer.test.ts'},status:'completed'})
  notify({sessionUpdate:'tool_call_update',toolCallId:'tc-mon',status:'completed'})
  send({jsonrpc:'2.0',id:'perm-1',method:'session/request_permission',params:{sessionId:session,toolCall:{toolCallId:'tc-rm',title:'Bash',kind:'execute',rawInput:{command:'rm tests/a.test.ts'}},options:[{optionId:'allow_once',kind:'allow_once'},{optionId:'reject_once',kind:'reject_once'}]}})
  send({jsonrpc:'2.0',id:'perm-2',method:'session/request_permission',params:{sessionId:session,toolCall:{toolCallId:'tc-ls',title:'Bash',kind:'execute',rawInput:{command:'ls src'}},options:[{optionId:'allow_once',kind:'allow_once'},{optionId:'reject_once',kind:'reject_once'}]}})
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
 return {id:'w_overseer',name:'overseer',agent:'codex',task:'test',pane:'p',windowKey:'p',cwd:dir!,mode:'full-access',status:'running',dismissed:false,filesModified:[],toolCount:0,createdAt:1,updatedAt:1,acpSessionId}
}
async function run(hooks:Partial<RuntimeHooks>,source=scriptSource,acpSessionId?:string){
 dir=mkdtempSync(join(tmpdir(),'orch-overseer-'))
 const script=join(dir,'mock-overseer-acp.ts')
 writeFileSync(script,source)
 const errors:string[]=[]
 runtime=new AcpWorkerRuntime(worker(acpSessionId),{
  ...hooks,
  error(_w,_d,error){errors.push(error)},
 } as RuntimeHooks,{brokerJsonPath:'',cliPath:'',bunExe:process.execPath,command:[process.execPath,script]})
 await runtime.start({id:'d_overseer'} as DispatchRecord,'do it')
 return {runtime,errors}
}
test('headless ACP captures sanitized tool events before child filtering and observes permission requests',async()=>{
 const events:Evidence[]=[]
 let permissionCalls=0
 const {runtime,errors}=await run({
  tool(){},output(){},usage(){},promptDone(){},
  permission(){permissionCalls++;return Promise.resolve(permissionResult())},
  overseerEvent(workerId,dispatchId,event){events.push({...event,workerId,dispatchId})},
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
 expect(events.every(event=>event.workerId==='w_overseer'&&event.dispatchId==='d_overseer')).toBe(true)
 const serialized=JSON.stringify(events)
 expect(serialized).toContain('bun test tests/a.test.ts --token sk-proj-123456789012345678901234')
 for(const secret of ['RAW_SECRET','IMG_SECRET','LATE_SECRET','LATE_IMG'])expect(serialized).not.toContain(secret)
 const permissions=events.filter(event=>event.kind==='permission')
 expect(permissions.map(event=>event.key)).toEqual(['tc-rm','tc-ls'])
 expect(JSON.parse(runtime.output)).toEqual({
  'perm-1':{outcome:{outcome:'selected',optionId:'allow_once'}},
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
async function collectEvidence(source:string){
 const events:Evidence[]=[]
 const {errors}=await run({
  tool(){},output(){},usage(){},promptDone(){},
  permission(){return Promise.resolve(permissionResult())},
  overseerEvent(workerId,dispatchId,event){events.push({...event,workerId,dispatchId})},
 },source)
 expect(errors).toEqual([])
 return events
}
test('nonzero exit codes fail completed updates and retain sanitized operation across partial updates and generic permissions',async()=>{
 const events=await collectEvidence(exitScriptSource)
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
 expect(permTool?.text).toBe('rm tests/perm.test.ts')
 expect(perm?.status).toBe('permission')
 expect(perm?.text).toBe(permTool?.text)
 expect(perm?.path).toBe(permTool?.path)
 expect(perm?.operation).toBe(permTool?.operation)
 expect(perm?.operation).toMatch(/^[0-9a-f]{64}$/)
 const serialized=JSON.stringify(events)
 expect(serialized).toContain('bun test tests/exit.test.ts --token sk-proj-123456789012345678901234')
 for(const secret of ['RAW_EXIT_SECRET','IMG_EXIT_SECRET'])expect(serialized).not.toContain(secret)
 expect(serialized).toContain('rm tests/perm.test.ts')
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
test('run_command alias and generic permission requests retain cached command evidence while new commands replace it',async()=>{
 const events=await collectEvidence(aliasPermissionScriptSource)
 for(const [key,file] of [['tc-alias','alias'],['tc-id','id'],['tc-generic','generic']]){
  const tool=events.find(event=>event.key===key&&event.kind==='tool')
  const perm=events.find(event=>event.key===key&&event.kind==='permission')
  expect(tool?.text).toBe(`rm tests/${file}.test.ts`)
  expect(perm?.status).toBe('permission')
  expect(perm?.text).toBe(tool?.text)
  expect(perm?.path).toBe(tool?.path)
  expect(perm?.operation).toBe(tool?.operation)
  expect(perm?.operation).toMatch(/^[0-9a-f]{64}$/)
 }
 const stale=events.find(event=>event.key==='tc-fresh'&&event.kind==='tool')
 const fresh=events.find(event=>event.key==='tc-fresh'&&event.kind==='permission')
 expect(stale?.text).toBe('rm tests/stale.test.ts')
 expect(fresh?.text).toBe('rm tests/fresh.test.ts')
 expect(fresh?.path).toBeUndefined()
 expect(fresh?.operation).toMatch(/^[0-9a-f]{64}$/)
 expect(fresh?.operation).not.toBe(stale?.operation)
},10000)
test('replayed session load tool events are not captured',async()=>{
 const events:Evidence[]=[]
 const {errors}=await run({
  tool(){},output(){},usage(){},promptDone(){},
  overseerEvent(_workerId,_dispatchId,event){events.push(event);return {block:false}},
 },scriptSource,'sess-old')
 expect(errors).toEqual([])
 expect(events.some(event=>event.key==='replay-tool')).toBe(false)
 expect(events.some(event=>event.key==='tc1')).toBe(true)
},10000)
test('workers without an overseer observer keep auto-approval behavior unchanged',async()=>{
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
 dir=mkdtempSync(join(tmpdir(),'orch-overseer-partial-'))
 const script=join(dir,'mock-partial-acp.ts')
 writeFileSync(script,dispatchScriptSource)
 const events:Evidence[]=[]
 const errors:string[]=[]
 runtime=new AcpWorkerRuntime(worker(),{
  tool(){},output(){},usage(){},promptDone(){},error(_w,_d,error){errors.push(error)},
  permission(){return Promise.resolve(permissionResult())},
  overseerEvent(workerId,dispatchId,event){events.push({...event,workerId,dispatchId});return {block:false}},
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
