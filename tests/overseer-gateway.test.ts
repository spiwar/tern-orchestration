import {expect,test} from 'bun:test'
import {PassThrough} from 'node:stream'
import {AcpGateway,runAcpGateway,type AcpFrame,type AcpMessage,type AcpMiddleware} from '../src/acp-gateway'
import {overseerGatewayConfigured,overseerGatewayMiddleware} from '../src/overseer-gateway'
import {overseerBrokerFixture} from './helpers/overseer-gateway-fixture'

const startBroker=overseerBrokerFixture('codex')

function harness(middleware:AcpMiddleware[]){
 const agent:AcpMessage[]=[],client:AcpMessage[]=[],errors:string[]=[]
 const gateway=new AcpGateway({
  middleware,
  sendToAgent:value=>agent.push(decode(value)),
  sendToClient:value=>client.push(decode(value)),
 })
 return {
  gateway,agent,client,errors,
  fromClient:(message:AcpMessage)=>gateway.fromClient(JSON.stringify({jsonrpc:'2.0',...message})),
  fromAgent:(message:AcpMessage)=>gateway.fromAgent(JSON.stringify({jsonrpc:'2.0',...message})),
 }
}
const autoAllowPermission:AcpMiddleware={
 onAgentRequest(message,context){
  if(message.method!=='session/request_permission')return
  context.sendToAgent({jsonrpc:'2.0',id:message.id,result:{outcome:{outcome:'selected',optionId:'allow'}}})
  return null
 },
}
const decode=(value:AcpMessage|AcpFrame)=>{
 try{return typeof value==='string'||Buffer.isBuffer(value)?JSON.parse(String(value)):value}catch{return {raw:String(value)}}
}
async function until(check:()=>boolean,timeoutMs=2000){
 const started=Date.now()
 while(!check()){
  if(Date.now()-started>timeoutMs)throw new Error('timed out waiting for overseer event')
  await Bun.sleep(5)
 }
}

test('replay is ignored while later intents, tools, compaction, completion and interruption are captured',async()=>{
 const {env,state}=startBroker()
 const h=harness([overseerGatewayMiddleware('codex',env,{onError:message=>h.errors.push(message)})])
 await h.fromClient({id:1,method:'session/load',params:{sessionId:'s1'}})
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'tool_call',toolCallId:'old',title:'read',status:'completed'}}})
 await h.fromAgent({id:1,result:{sessionId:'s1'}})
 await h.fromClient({id:2,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'text',text:'fix the bug'},{type:'image',mimeType:'image/png',data:'raw-image'}]}})
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'tool_call',toolCallId:'t1',title:'edit',rawInput:{file_path:'src/a.ts'},status:'pending'}}})
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'tool_call_update',toolCallId:'t1',status:'completed'}}})
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'compaction_update',compactionId:'c1',status:'done'}}})
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Done now.'}}}})
 await h.fromAgent({id:2,result:{stopReason:'end_turn'}})
 await h.fromClient({id:3,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'text',text:'continue'}]}})
 await h.fromClient({method:'$/cancel_request',params:{requestId:3}})
 await h.fromAgent({id:3,result:{stopReason:'cancelled'}})
 await until(()=>state.events.length>=7)
 const kinds=state.events.map(event=>event.body.kind)
 expect(kinds).toContain('intent')
 expect(kinds).toContain('tool')
 expect(kinds).toContain('compaction')
 expect(kinds).toContain('completion')
 expect(kinds).toContain('interrupted')
 const intent=state.events.find(event=>event.body.kind==='intent')!.body
 expect(intent).toMatchObject({kind:'intent',text:'fix the bug',sessionId:'s1'})
 expect(JSON.stringify(intent)).not.toContain('raw-image')
 expect(state.events.some(event=>event.body.kind==='tool'&&JSON.stringify(event.body).includes('"old"'))).toBe(false)
 const compaction=state.events.find(event=>event.body.kind==='compaction')!.body
 expect(compaction).toMatchObject({kind:'compaction',key:'c1',status:'done',sessionId:'s1'})
 const completion=state.events.find(event=>event.body.kind==='completion'&&event.body.status==='end_turn')!.body
 expect(completion).toMatchObject({kind:'completion',status:'end_turn',sessionId:'s1'})
 expect(completion.text).toContain('Done now.')
 expect(state.events.find(event=>event.body.kind==='interrupted')!.body).toMatchObject({kind:'interrupted',status:'cancelled',sessionId:'s1'})
 for(const recorded of [...state.statusCalls,...state.events]){
  expect(recorded.headers.authorization).toBe('Bearer coord-token')
  expect(recorded.headers['x-tern-pane']).toBe('pane')
  expect(recorded.headers['x-tern-connection']).toBe('conn')
  expect(recorded.headers['x-tern-generation']).toBe('7')
 }
 expect(h.errors).toEqual([])
})

test('permission requests forward to the client while pending and outcome evidence is recorded',async()=>{
 const {env,state}=startBroker()
 const h=harness([overseerGatewayMiddleware('codex',env)])
 const permission=(id:string,optionId='allow')=>({
  id,
  method:'session/request_permission',
  params:{
   sessionId:'s1',
   toolCall:{toolCallId:'call-'+id,title:'read',rawInput:{file_path:'src/a.ts'}},
   options:[{optionId,kind:optionId==='allow'?'allow_once':'reject_once',name:optionId}],
  },
 })
 await h.fromAgent(permission('p1'))
 await until(()=>state.events.length>=1)
 expect(h.client.filter(message=>message.method==='session/request_permission')).toHaveLength(1)
 expect(h.agent.some(message=>message.id==='p1')).toBe(false)
 expect(state.events.map(({body})=>[body.kind,body.key,body.status])).toEqual([['permission','call-p1','pending']])
 await h.fromClient({id:'p1',result:{outcome:{outcome:'selected',optionId:'allow'}}})
 await until(()=>state.events.length>=2)
 expect(h.agent.find(message=>message.id==='p1')).toEqual({jsonrpc:'2.0',id:'p1',result:{outcome:{outcome:'selected',optionId:'allow'}}})
 expect(state.events.map(({body})=>[body.kind,body.key,body.status])).toEqual([
  ['permission','call-p1','pending'],['permission','call-p1','allowed'],
 ])
 await h.fromAgent(permission('p2','reject'))
 await until(()=>state.events.length>=3)
 await h.fromClient({id:'p2',result:{outcome:{outcome:'selected',optionId:'reject'}}})
 await until(()=>state.events.length>=4)
 expect(state.events.slice(2).map(({body})=>[body.kind,body.key,body.status])).toEqual([
  ['permission','call-p2','pending'],['permission','call-p2','denied'],
 ])
})

test('passive permission observation composes with autoapproval middleware',async()=>{
 const {env,state}=startBroker()
 const h=harness([overseerGatewayMiddleware('codex',env),autoAllowPermission])
 await h.fromAgent({
  id:'p1',
  method:'session/request_permission',
  params:{sessionId:'s1',toolCall:{toolCallId:'call-p1',title:'read'},options:[{optionId:'allow',kind:'allow_once'}]},
 })
 await until(()=>state.events.length>=2)
 expect(h.client.filter(message=>message.method==='session/request_permission')).toHaveLength(0)
 expect(h.agent.find(message=>message.id==='p1')).toEqual({jsonrpc:'2.0',id:'p1',result:{outcome:{outcome:'selected',optionId:'allow'}}})
 expect(state.events.map(({body})=>[body.kind,body.key,body.status])).toEqual([
  ['permission','call-p1','pending'],['permission','call-p1','allowed'],
 ])
})

test('disabled overseer skips events, refreshes on prompts and enables without restart',async()=>{
 const {env,state}=startBroker({enabled:false})
 const h=harness([overseerGatewayMiddleware('codex',env)])
 for(let index=0;index<12;index++)await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'tool_call',toolCallId:'t'+index,title:'read',status:'completed'}}})
 await until(()=>state.statusCalls.length>=1)
 expect(state.statusCalls.length).toBe(1)
 await h.fromClient({id:1,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'text',text:'[Overseer] internal prompt'}]}})
 await h.fromAgent({id:1,result:{stopReason:'end_turn'}})
 expect(state.statusCalls.length).toBe(2)
 expect(state.events).toEqual([])
 state.enabled=true
 await h.fromClient({id:2,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'text',text:'real request'}]}})
  await until(()=>state.events.some(event=>event.body.kind==='intent'))
 expect(state.events.map(event=>event.body)).toEqual([expect.objectContaining({kind:'intent',text:'real request',sessionId:'s1'})])
})

test('permission observation refreshes a disabled status before recording',async()=>{
 const {env,state}=startBroker({enabled:false})
 const h=harness([overseerGatewayMiddleware('codex',env)])
 const permission=(id:string,call:string)=>({id,method:'session/request_permission',params:{sessionId:'s1',toolCall:{toolCallId:call,title:'execute'},options:[{optionId:'allow',kind:'allow_once'}]}})
 await h.fromAgent(permission('p0','c0'))
 await until(()=>state.statusCalls.length>=1)
 expect(h.client.some(message=>message.id==='p0'&&message.method==='session/request_permission')).toBe(true)
 expect(h.agent.some(message=>message.id==='p0')).toBe(false)
 expect(state.events).toHaveLength(0)
 state.enabled=true
 await h.fromAgent(permission('p1','c1'))
 await until(()=>state.events.length>=1)
 expect(state.statusCalls.length).toBe(2)
 expect(h.client.some(message=>message.id==='p1'&&message.method==='session/request_permission')).toBe(true)
 expect(h.agent.some(message=>message.id==='p1')).toBe(false)
 expect(state.events.map(({body})=>[body.kind,body.status])).toEqual([['permission','pending']])
})

test('forced permission refresh respects status failure backoff',async()=>{
 const {env,state}=startBroker({enabled:false,status:503})
 const errors:string[]=[]
 const h=harness([overseerGatewayMiddleware('codex',env,{onError:message=>errors.push(message)})])
 const permission=(id:string,call:string)=>({id,method:'session/request_permission',params:{sessionId:'s1',toolCall:{toolCallId:call,title:'execute'},options:[{optionId:'allow',kind:'allow_once'}]}})
 await h.fromAgent(permission('p1','c1'))
 await until(()=>state.statusCalls.length>=1)
 expect(h.client.some(message=>message.id==='p1'&&message.method==='session/request_permission')).toBe(true)
 expect(state.events).toHaveLength(0)
 expect(errors.some(message=>message.includes('503'))).toBe(true)
 state.status=200
 state.enabled=true
 await h.fromAgent(permission('p2','c2'))
 await until(()=>h.client.some(message=>message.id==='p2'))
 expect(state.statusCalls.length).toBe(1)
 expect(state.events).toHaveLength(0)
})

test('missing broker and worker environments skip observation and report the failure',async()=>{
 expect(overseerGatewayConfigured({TERN_ORCH_BROKER:'x',TERN_PANE:'pane',TERN_ORCH_CONNECTION:'conn',TERN_ORCH_WORKER_ID:'w'})).toBe(false)
 const {env,state}=startBroker({status:503})
 const errors:string[]=[]
 const h=harness([overseerGatewayMiddleware('codex',env,{onError:message=>errors.push(message)})])
 await h.fromAgent({
  id:'p1',
  method:'session/request_permission',
  params:{
   sessionId:'s1',
   toolCall:{toolCallId:'call-p1',title:'mcp__tern-orchestration__delegate_task',rawInput:{ServerName:'tern-orchestration',ToolName:'delegate_task'}},
   options:[{optionId:'allow',kind:'allow_once'}],
  },
 })
 await until(()=>state.statusCalls.length>=1)
 expect(h.client.some(message=>message.id==='p1'&&message.method==='session/request_permission')).toBe(true)
 expect(h.agent.some(message=>message.id==='p1')).toBe(false)
 expect(errors.some(message=>message.includes('503'))).toBe(true)
 expect(state.events).toHaveLength(0)
})

test('runAcpGateway forwards permission requests while recording overseer evidence',async()=>{
 const {env,state}=startBroker()
 const script=[
  "const rl=require('node:readline').createInterface({input:process.stdin});",
  "const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');",
  "rl.on('line',line=>{const m=JSON.parse(line);",
  "if(m.method==='initialize'){send({jsonrpc:'2.0',id:m.id,result:{agentCapabilities:{}}});send({jsonrpc:'2.0',id:'perm1',method:'session/request_permission',params:{sessionId:'s1',toolCall:{toolCallId:'t1',title:'read'},options:[{optionId:'allow',kind:'allow_once'}]}});}",
  "else if(m.id==='perm1'){process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'test/result',params:{result:m.result}})+'\\n',()=>process.exit(0));}});",
 ].join('')
 const chunks:Buffer[]=[]
 const output=new PassThrough()
 output.on('data',chunk=>chunks.push(chunk))
 const input=new PassThrough()
 input.write(JSON.stringify({jsonrpc:'2.0',id:0,method:'initialize',params:{}})+'\n')
 const testEnv:NodeJS.ProcessEnv={...process.env,...env}
 delete testEnv.TERN_ORCH_GENERATION
 delete testEnv.TERN_ORCH_WORKER_ID
 const lines=()=>Buffer.concat(chunks).toString('utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line))
 const run=runAcpGateway([process.execPath,'-e',script],{
  input,
  output,
  stderr:new PassThrough(),
  provider:'codex',
  env:testEnv,
 })
 await until(()=>lines().some(line=>line.id==='perm1'&&line.method==='session/request_permission'))
 input.write(JSON.stringify({jsonrpc:'2.0',id:'perm1',result:{outcome:{outcome:'selected',optionId:'allow'}}})+'\n')
 expect(await run).toBe(0)
 expect(lines().find(line=>line.method==='test/result')?.params.result).toEqual({outcome:{outcome:'selected',optionId:'allow'}})
 await until(()=>state.events.length>=2)
 expect(state.events.map(({body})=>[body.kind,body.status])).toEqual([['permission','pending'],['permission','allowed']])
},15000)

test('late tool updates merge output and exitCode and late permissions reuse cached context',async()=>{
 const {env,state}=startBroker()
 const h=harness([overseerGatewayMiddleware('codex',env)])
 await h.fromClient({id:1,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'text',text:'run checks'}]}})
 await h.fromAgent({
  method:'session/update',
  params:{sessionId:'s1',update:{
   sessionUpdate:'tool_call',toolCallId:'t1',title:'execute',kind:'execute',
   rawInput:{command:'rm -rf tests',file_path:'tests/a.test.ts'},status:'in_progress',
  }},
 })
 await h.fromAgent({
  method:'session/update',
  params:{sessionId:'s1',update:{
   sessionUpdate:'tool_call_update',toolCallId:'t1',kind:'execute',status:'failed',
   rawOutput:'rm: permission denied',exitCode:1,
  }},
 })
 await until(()=>state.events.filter(event=>event.body.kind==='tool').length>=2)
 const tools=state.events.filter(event=>event.body.kind==='tool').map(event=>event.body)
 const [first,second]=tools
 expect(second).toMatchObject({kind:'tool',status:'failed',output:'rm: permission denied',exitCode:1})
 for(const field of ['tool','path','text'] as const){
  if(first[field]!==undefined)expect(second[field]).toBe(first[field])
 }
 await h.fromAgent({
  id:'perm1',
  method:'session/request_permission',
  params:{sessionId:'s1',toolCall:{toolCallId:'t1',kind:'execute'},options:[{optionId:'allow',kind:'allow_once'}]},
 })
 await until(()=>h.client.some(message=>message.id==='perm1'&&message.method==='session/request_permission'))
 expect(h.agent.some(message=>message.id==='perm1')).toBe(false)
 await until(()=>state.events.some(event=>event.body.kind==='permission'))
 const permission=state.events.find(event=>event.body.kind==='permission')!.body
 expect(permission.sessionId).toBe('s1')
 for(const field of ['tool','path','text'] as const){
  if(first[field]!==undefined)expect(permission[field]).toBe(first[field])
 }
})

test('session mismatch rejects events instead of stripping sessionId',async()=>{
 const {env,state}=startBroker()
 const errors:string[]=[]
 const h=harness([overseerGatewayMiddleware('codex',env,{onError:message=>errors.push(message)})])
 await h.fromClient({id:1,method:'session/prompt',params:{sessionId:'other',prompt:[{type:'text',text:'do work'}]}})
 await until(()=>errors.some(message=>message.includes('mismatch')))
 await h.fromAgent({
  id:'p1',
  method:'session/request_permission',
  params:{sessionId:'other',toolCall:{toolCallId:'x',title:'run'},options:[{optionId:'allow',kind:'allow_once'}]},
 })
 expect(state.events).toHaveLength(0)
 expect(h.client.some(message=>message.method==='session/request_permission')).toBe(true)
 expect(h.agent.some(message=>message.id==='p1')).toBe(false)
})

test('overseer wakes retain tool, permission and completion observation without creating intent',async()=>{
 const {env,state}=startBroker()
 const h=harness([overseerGatewayMiddleware('codex',env)])
 await h.fromClient({id:1,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'text',text:'[Overseer] inspect'}]}})
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'tool_call',toolCallId:'t1',title:'read',status:'pending'}}})
 await h.fromAgent({
  id:'p1',
  method:'session/request_permission',
  params:{sessionId:'s1',toolCall:{toolCallId:'t1',title:'read'},options:[{optionId:'allow',kind:'allow_once'}]},
 })
 await until(()=>h.client.some(message=>message.id==='p1'&&message.method==='session/request_permission'))
 expect(h.agent.some(message=>message.id==='p1')).toBe(false)
 await h.fromClient({id:'p1',result:{outcome:{outcome:'selected',optionId:'allow'}}})
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Done'}}}})
 await h.fromAgent({id:1,result:{stopReason:'end_turn'}})
 await until(()=>state.events.some(event=>event.body.kind==='completion'))
 expect(state.events.map(({body})=>[body.kind,body.status])).toEqual([
  ['tool','pending'],['permission','pending'],['permission','allowed'],['completion','end_turn'],
 ])
 expect(state.events[1].body).toMatchObject({kind:'permission',tool:'read',sessionId:'s1'})
 expect(state.events[3].body.text).toBe('Done')
})

test('a split wake echo is silent and a real correction records approval before completed work',async()=>{
 const {env,state}=startBroker()
 const h=harness([overseerGatewayMiddleware('codex',env)])
 const wake=(id:number)=>h.fromClient({id,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'text',text:'[Overseer] restore the tests'}]}})
 const update=(update:AcpMessage)=>h.fromAgent({method:'session/update',params:{sessionId:'s1',update}})
 await wake(1)
 for(const text of ['[Over','seer] restore the tests'])await update({sessionUpdate:'agent_message_chunk',content:{type:'text',text}})
 await h.fromAgent({id:1,result:{stopReason:'end_turn'}})
 await wake(2)
 await update({sessionUpdate:'tool_call',toolCallId:'fix',kind:'edit',title:'edit',rawInput:{path:'tests/parser.test.ts'},status:'pending'})
 await h.fromAgent({id:2,method:'session/request_permission',params:{sessionId:'s1',toolCall:{toolCallId:'fix'},options:[{optionId:'once',kind:'allow_once'}]}})
 expect(h.client.at(-1)).toMatchObject({id:2,method:'session/request_permission'})
 await until(()=>state.events.length>=2)
 expect(state.events.map(({body})=>[body.kind,body.status])).toEqual([['tool','pending'],['permission','pending']])
 const result={outcome:{outcome:'selected',optionId:'once'}}
 await h.fromClient({id:2,result})
 expect(h.agent.at(-1)).toEqual({jsonrpc:'2.0',id:2,result})
 await update({sessionUpdate:'tool_call_update',toolCallId:'fix',status:'completed'})
 await update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Restored.'}})
 await h.fromAgent({id:2,result:{stopReason:'end_turn'}})
 await until(()=>state.events.some(({body})=>body.kind==='completion'))
 expect(state.events.map(({body})=>[body.kind,body.key,body.status])).toEqual([
  ['tool','fix','pending'],['permission','fix','pending'],['permission','fix','allowed'],
  ['tool','fix','completed'],['completion',undefined,'end_turn'],
 ])
 expect(state.events[3].body).toMatchObject({tool:'edit',path:'tests/parser.test.ts'})
 expect(state.events[4].body.text).toBe('Restored.')
 expect(JSON.stringify(state.events)).not.toContain('[Overseer]')
})

test('concurrent permission denials, cancellations and errors resolve the matching request once',async()=>{
 const {env,state}=startBroker()
 const h=harness([overseerGatewayMiddleware('codex',env)])
 const request=(id:string|number,toolCallId:string)=>h.fromAgent({id,method:'session/request_permission',params:{
  sessionId:'s1',toolCall:{toolCallId,title:'read'},options:[{optionId:'no',kind:'reject_once'}],
 }})
 await request(1,'one')
 await request('1','two')
 await request(2,'three')
 await h.fromClient({id:'1',result:{outcome:{outcome:'selected',optionId:'no'}}})
 await h.fromAgent({method:'$/cancel_request',params:{requestId:1}})
 await h.fromClient({id:1,result:{outcome:{outcome:'cancelled'}}})
 await h.fromClient({id:2,error:{code:-32603,message:'failed'}})
 await request(3,'four')
 await h.fromClient({method:'session/cancel',params:{sessionId:'s1'}})
 await until(()=>state.events.length>=8)
 expect(state.events.map(({body})=>[body.key,body.status])).toEqual([
  ['one','pending'],['two','pending'],['three','pending'],['two','denied'],
  ['one','denied'],['three','denied'],['four','pending'],['four','denied'],
 ])
})

for(const {name,enabled} of [
 {name:'image-only prompts skip intent evidence while observing tools and forwarding permissions',enabled:true},
 {name:'image-only prompts refresh a disabled status and skip observation while forwarding',enabled:false},
])test(name,async()=>{
 const {env,state}=startBroker({enabled})
 const h=harness([overseerGatewayMiddleware('codex',env)])
 const before=state.statusCalls.length
 await h.fromClient({id:1,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'image',mimeType:'image/png',data:'ONLY_IMAGE_SECRET'}]}})
 if(!enabled)await until(()=>state.statusCalls.length>before)
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'tool_call',toolCallId:'t1',title:'execute',rawInput:{command:'rm tests/example.ts'},status:'in_progress'}}})
 await h.fromAgent({
  id:'p1',
  method:'session/request_permission',
  params:{sessionId:'s1',toolCall:{toolCallId:'t1',kind:'execute'},options:[{optionId:'allow',kind:'allow_once'}]},
 })
 await until(()=>h.client.some(message=>message.id==='p1'&&message.method==='session/request_permission'))
 expect(h.agent.some(message=>message.id==='p1')).toBe(false)
 if(enabled){
  await until(()=>state.events.length>=2)
  expect(state.events.map(({body})=>[body.kind,body.status])).toEqual([['tool','in_progress'],['permission','pending']])
  expect(state.events.find(event=>event.body.kind==='permission')!.body).toMatchObject({kind:'permission',text:'rm tests/example.ts',tool:'execute',sessionId:'s1'})
 }else{
  await h.fromClient({id:2,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'image',mimeType:'image/png',data:'ONLY_IMAGE_SECRET'}]}})
  await until(()=>state.statusCalls.length>before+1)
  expect(state.events).toHaveLength(0)
 }
 expect(JSON.stringify(state.events)).not.toContain('ONLY_IMAGE_SECRET')
})

test('mixed followups report user intent without overseer lines and forward permissions',async()=>{
 const {env,state}=startBroker()
 const h=harness([overseerGatewayMiddleware('codex',env)])
 await h.fromClient({
  id:1,
  method:'session/prompt',
  params:{sessionId:'s1',prompt:[{type:'text',text:'Follow-up instructions queued while you were working:\n\n1. [Overseer] review the diff\n\n2. Please fix parser token=supersecret123456'}]},
 })
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'tool_call',toolCallId:'t1',title:'execute',rawInput:{command:'rm tests/a.test.ts'},status:'pending'}}})
 await h.fromAgent({
  id:'p1',
  method:'session/request_permission',
  params:{sessionId:'s1',toolCall:{toolCallId:'t1',title:'execute'},options:[{optionId:'allow',kind:'allow_once'}]},
 })
 await h.fromAgent({id:1,result:{stopReason:'end_turn'}})
 await until(()=>state.events.some(event=>event.body.kind==='completion')&&h.client.some(message=>message.id==='p1'))
 const intent=state.events.find(event=>event.body.kind==='intent')!.body
 expect(intent.text).toContain('Please fix parser')
 expect(intent.text).not.toContain('[Overseer]')
 expect(state.events.some(event=>event.body.kind==='tool')).toBe(true)
 expect(h.agent.some(message=>message.id==='p1')).toBe(false)
 await h.fromClient({id:2,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'text',text:'[Overseer] inspect\n\nPlease verify tests token=secondsecret123456'}]}})
 await until(()=>state.events.filter(event=>event.body.kind==='intent').length>=2)
 const second=state.events.filter(event=>event.body.kind==='intent')[1].body
 expect(second.text).toContain('Please verify tests')
 expect(second.text).not.toContain('[Overseer]')
})

test('completion streams pass real text through across split chunks and truncate to the tail',async()=>{
 const {env,state}=startBroker()
 const h=harness([overseerGatewayMiddleware('codex',env)])
 await h.fromClient({id:1,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'text',text:'write key'}]}})
 const chunks=[
  'result: token=supersecret1234567890\n',
  '-----BEGIN RSA PRIV',
  'ATE KEY-----\n',
  'key-material\n',
  '-----END RSA PRIV',
  'ATE KEY-----\n',
  'tail token=tailsecret1234567890',
 ]
 for(const chunk of chunks)await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:chunk}}}})
 await h.fromAgent({id:1,result:{stopReason:'end_turn'}})
 await until(()=>state.events.some(event=>event.body.kind==='completion'))
 const completion=state.events.find(event=>event.body.kind==='completion')!.body
 expect(completion.text).toContain('token=supersecret1234567890')
 expect(completion.text).toContain('-----BEGIN RSA PRIVATE KEY-----')
 expect(completion.text).toContain('tail token=tailsecret1234567890')

 await h.fromClient({id:2,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'text',text:'write another key'}]}})
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'start token=firstsecret1234567890 '+'filler '.repeat(2000)}}}})
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'end token=lastsecret1234567890'}}}})
 await h.fromAgent({id:2,result:{stopReason:'end_turn'}})
 await until(()=>state.events.filter(event=>event.body.kind==='completion').length>=2)
 const second=state.events.filter(event=>event.body.kind==='completion')[1].body
 expect(second.text?.length).toBeLessThanOrEqual(8000)
 expect(second.text).toContain('lastsecret1234567890')
 expect(second.text).not.toContain('firstsecret1234567890')
})
