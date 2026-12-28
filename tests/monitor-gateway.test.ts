import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {PassThrough} from 'node:stream'
import {AcpGateway,runAcpGateway,type AcpFrame,type AcpMessage,type AcpMiddleware} from '../src/acp-gateway'
import {monitorGatewayConfigured,monitorGatewayMiddleware} from '../src/monitor-gateway'
import {orchMcpAutoApproveMiddleware} from '../src/orch-mcp-approve'

type Recorded={path:string;headers:Record<string,string>;body:any}
type BrokerState={enabled:boolean;mode:string;block:(event:any)=>boolean;status:number;events:Recorded[];statusCalls:Recorded[]}

const cleanups:Array<()=>void>=[]
afterEach(()=>{
 while(cleanups.length)cleanups.pop()!()
})

function startBroker(initial?:Partial<BrokerState>){
 const state:BrokerState={
  enabled:true,
  mode:'observe',
  block:()=>false,
  status:200,
  events:[],
  statusCalls:[],
  ...initial,
 }
 const server=Bun.serve({
  hostname:'127.0.0.1',
  port:0,
  async fetch(req){
   const url=new URL(req.url)
   const headers:Record<string,string>={}
   req.headers.forEach((value,name)=>{headers[name]=value})
   if(headers.authorization!=='Bearer coord-token')return Response.json({error:'unauthorized'},{status:401})
   if(url.pathname==='/api/coordinators/current'&&req.method==='GET'){
    if(url.searchParams.get('pane')!=='pane'||url.searchParams.get('connection')!=='conn')
     return Response.json({error:'stale coordinator attachment'},{status:409})
    return Response.json({id:'coord1',provider:'codex',sessionId:'s1',pane:'pane',windowKey:'win',connection:'conn',generation:7,readOnly:false})
   }
   if(headers['x-tern-pane']!=='pane'||headers['x-tern-connection']!=='conn'||headers['x-tern-generation']!=='7')
    return Response.json({error:'stale coordinator attachment'},{status:409})
   if(url.pathname==='/api/monitor/status'&&req.method==='GET'){
    state.statusCalls.push({path:url.pathname,headers,body:undefined})
    if(state.status!==200)return Response.json({error:'status failed'},{status:state.status})
    return Response.json({enabled:state.enabled,mode:state.mode})
   }
   if(url.pathname==='/api/monitor/event'&&req.method==='POST'){
    const body=await req.json()
    state.events.push({path:url.pathname,headers,body})
    const blocked=body?.kind==='permission'&&state.block(body)
    return Response.json({block:blocked,...(blocked?{reason:'blocked by test'}:{}),enabled:state.enabled,mode:state.mode})
   }
   return Response.json({error:'not found'},{status:404})
  },
 })
 const dir=mkdtempSync(join(tmpdir(),'monitor-gateway-'))
 const brokerPath=join(dir,'broker.json')
 writeFileSync(brokerPath,JSON.stringify({url:server.url.origin,token:'coord-token',hostToken:'host-token'}))
 const env:NodeJS.ProcessEnv={
  TERN_ORCH_BROKER:brokerPath,
  TERN_PANE:'pane',
  TERN_ORCH_CONNECTION:'conn',
 }
 cleanups.push(()=>{
  server.stop(true)
  rmSync(dir,{recursive:true,force:true})
 })
 return {server,brokerPath,env,state}
}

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
  if(Date.now()-started>timeoutMs)throw new Error('timed out waiting for monitor event')
  await Bun.sleep(5)
 }
}

test('replay is ignored while later intents, tools, compaction, completion and interruption are captured',async()=>{
 const {env,state}=startBroker()
 const h=harness([monitorGatewayMiddleware('codex',env,{onError:message=>h.errors.push(message)})])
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

test('monitor permission veto runs before autoapproval and reports block decisions',async()=>{
 const {env,state}=startBroker({block:()=>true})
 const h=harness([monitorGatewayMiddleware('codex',env),orchMcpAutoApproveMiddleware('codex',{enabled:true})])
 const permission=(id:string)=>({
  id,
  method:'session/request_permission',
  params:{
   sessionId:'s1',
   toolCall:{toolCallId:'call-'+id,title:'mcp__tern-orchestration__delegate_task',rawInput:{ServerName:'tern-orchestration',ToolName:'delegate_task'}},
   options:[{optionId:'allow',kind:'allow_once',name:'Allow'}],
  },
 })
 await h.fromAgent(permission('p1'))
 await until(()=>h.agent.some(message=>message.id==='p1'))
 expect(h.client.filter(message=>message.method==='session/request_permission')).toHaveLength(0)
 expect(h.agent.find(message=>message.id==='p1')).toEqual({jsonrpc:'2.0',id:'p1',result:{outcome:{outcome:'cancelled'}}})
 expect(state.events.filter(event=>event.body.kind==='permission')).toHaveLength(1)
 state.block=()=>false
 await h.fromAgent(permission('p2'))
 await until(()=>h.agent.some(message=>message.id==='p2'))
 expect(h.client.filter(message=>message.method==='session/request_permission')).toHaveLength(0)
 expect(h.agent.find(message=>message.id==='p2')).toEqual({jsonrpc:'2.0',id:'p2',result:{outcome:{outcome:'selected',optionId:'allow'}}})
 expect(state.events.filter(event=>event.body.kind==='permission')).toHaveLength(2)
})

test('disabled monitor skips events, refreshes on prompts and enables without restart',async()=>{
 const {env,state}=startBroker({enabled:false})
 const h=harness([monitorGatewayMiddleware('codex',env)])
 for(let index=0;index<12;index++)await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'tool_call',toolCallId:'t'+index,title:'read',status:'completed'}}})
 await until(()=>state.statusCalls.length>=1)
 expect(state.statusCalls.length).toBe(1)
 await h.fromClient({id:1,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'text',text:'[Monitor] internal prompt'}]}})
 await h.fromAgent({id:1,result:{stopReason:'end_turn'}})
 expect(state.statusCalls.length).toBe(1)
 state.enabled=true
 await h.fromClient({id:2,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'text',text:'real request'}]}})
  await until(()=>state.events.some(event=>event.body.kind==='intent'))
 expect(state.events.map(event=>event.body)).toEqual([expect.objectContaining({kind:'intent',text:'real request',sessionId:'s1'})])
})

test('image-only prompts refresh a disabled status before tool observation and permission checks',async()=>{
 const {env,state}=startBroker({enabled:false,block:()=>true})
 const h=harness([monitorGatewayMiddleware('codex',env),autoAllowPermission])
 await h.fromAgent({id:'p0',method:'session/request_permission',params:{sessionId:'s1',toolCall:{toolCallId:'c0',title:'read'},options:[{optionId:'allow',kind:'allow_once'}]}})
 await until(()=>h.agent.some(message=>message.id==='p0'))
 const before=state.statusCalls.length
 state.enabled=true
 state.mode='enforce'
 await h.fromClient({id:1,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'image',mimeType:'image/png',data:'ONLY_IMAGE_SECRET'}]}})
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'tool_call',toolCallId:'t1',title:'execute',rawInput:{command:'rm tests/example.ts'},status:'in_progress'}}})
 await h.fromAgent({id:'p1',method:'session/request_permission',params:{sessionId:'s1',toolCall:{toolCallId:'t1',kind:'execute'},options:[{optionId:'allow',kind:'allow_once'}]}})
 await until(()=>h.agent.some(message=>message.id==='p1'))
 expect(state.statusCalls.length).toBe(before+1)
 expect(h.agent.find(message=>message.id==='p1')).toEqual({jsonrpc:'2.0',id:'p1',result:{outcome:{outcome:'cancelled'}}})
 await until(()=>state.events.some(event=>event.body.kind==='permission'))
 expect(state.events.map(event=>event.body.kind)).toEqual(['tool','permission'])
 expect(state.events.find(event=>event.body.kind==='permission')!.body).toMatchObject({kind:'permission',text:'delete tests: tests/example.ts',path:'tests/example.ts',sessionId:'s1'})
 expect(JSON.stringify(state.events)).not.toContain('ONLY_IMAGE_SECRET')
})

test('permission checks refresh a disabled status before deciding',async()=>{
 const {env,state}=startBroker({enabled:false,block:()=>true})
 const h=harness([monitorGatewayMiddleware('codex',env),autoAllowPermission])
 const permission=(id:string,call:string)=>({id,method:'session/request_permission',params:{sessionId:'s1',toolCall:{toolCallId:call,title:'execute'},options:[{optionId:'allow',kind:'allow_once'}]}})
 await h.fromAgent(permission('p0','c0'))
 await until(()=>h.agent.some(message=>message.id==='p0'))
 expect(state.statusCalls.length).toBe(1)
 expect(state.events).toHaveLength(0)
 state.enabled=true
 await h.fromAgent(permission('p1','c1'))
 await until(()=>h.agent.some(message=>message.id==='p1'))
 expect(state.statusCalls.length).toBe(2)
 expect(h.agent.find(message=>message.id==='p1')).toEqual({jsonrpc:'2.0',id:'p1',result:{outcome:{outcome:'cancelled'}}})
 expect(state.events.map(event=>event.body.kind)).toEqual(['permission'])
})

test('forced permission refresh respects status failure backoff',async()=>{
 const {env,state}=startBroker({enabled:false,status:503})
 const h=harness([monitorGatewayMiddleware('codex',env),autoAllowPermission])
 const permission=(id:string,call:string)=>({id,method:'session/request_permission',params:{sessionId:'s1',toolCall:{toolCallId:call,title:'execute'},options:[{optionId:'allow',kind:'allow_once'}]}})
 await h.fromAgent(permission('p1','c1'))
 await until(()=>h.agent.some(message=>message.id==='p1'))
 expect(state.statusCalls.length).toBe(1)
 expect(h.agent.find(message=>message.id==='p1')).toEqual({jsonrpc:'2.0',id:'p1',result:{outcome:{outcome:'selected',optionId:'allow'}}})
 state.status=200
 state.enabled=true
 await h.fromAgent(permission('p2','c2'))
 await until(()=>h.agent.some(message=>message.id==='p2'))
 expect(state.statusCalls.length).toBe(1)
 expect(state.events).toHaveLength(0)
})

test('missing broker and worker environments fail open and report the failure',async()=>{
 expect(monitorGatewayConfigured({TERN_ORCH_BROKER:'x',TERN_PANE:'pane',TERN_ORCH_CONNECTION:'conn',TERN_ORCH_WORKER_ID:'w'})).toBe(false)
 const {env,state}=startBroker({status:503})
 const errors:string[]=[]
 const h=harness([monitorGatewayMiddleware('codex',env,{onError:message=>errors.push(message)}),orchMcpAutoApproveMiddleware('codex',{enabled:true})])
 await h.fromAgent({
  id:'p1',
  method:'session/request_permission',
  params:{
   sessionId:'s1',
   toolCall:{toolCallId:'call-p1',title:'mcp__tern-orchestration__delegate_task',rawInput:{ServerName:'tern-orchestration',ToolName:'delegate_task'}},
   options:[{optionId:'allow',kind:'allow_once'}],
  },
 })
 await until(()=>h.agent.some(message=>message.id==='p1'))
 expect(h.agent.find(message=>message.id==='p1')).toEqual({jsonrpc:'2.0',id:'p1',result:{outcome:{outcome:'selected',optionId:'allow'}}})
 expect(errors.some(message=>message.includes('503'))).toBe(true)
 expect(state.events).toHaveLength(0)
})

test('runAcpGateway prepends monitoring before supplied permission middleware',async()=>{
 const {env,state}=startBroker({block:()=>true})
 const script=[
  "const rl=require('node:readline').createInterface({input:process.stdin});",
  "const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');",
  "rl.on('line',line=>{const m=JSON.parse(line);",
  "if(m.method==='initialize'){send({jsonrpc:'2.0',id:m.id,result:{agentCapabilities:{}}});send({jsonrpc:'2.0',id:'perm1',method:'session/request_permission',params:{sessionId:'s1',toolCall:{toolCallId:'t1',title:'mcp__tern-orchestration__delegate_task',rawInput:{ServerName:'tern-orchestration',ToolName:'delegate_task'}},options:[{optionId:'allow',kind:'allow_once'}]}});}",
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
 const code=await runAcpGateway([process.execPath,'-e',script],{
  input,
  output,
  stderr:new PassThrough(),
  provider:'codex',
  env:testEnv,
  middleware:[orchMcpAutoApproveMiddleware('codex',{enabled:true})],
 })
 expect(code).toBe(0)
 const lines=Buffer.concat(chunks).toString('utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line))
 expect(lines.some(line=>line.id==='perm1'&&line.method==='session/request_permission')).toBe(false)
 expect(lines.find(line=>line.method==='test/result')?.params.result).toEqual({outcome:{outcome:'cancelled'}})
 expect(state.events.some(event=>event.body.kind==='permission')).toBe(true)
},15000)

test('runAcpGateway applies verified launch hooks and session params without changing user settings',async()=>{
 const {env}=startBroker({mode:'enforce'})
 const script=[
  "const rl=require('node:readline').createInterface({input:process.stdin});",
  "const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');",
  "rl.on('line',line=>{const m=JSON.parse(line);",
  "if(m.method==='initialize')send({jsonrpc:'2.0',id:m.id,result:{agentCapabilities:{}}});",
  "else if(m.method==='session/new'){process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'test/params',params:{params:m.params,generation:process.env.TERN_ORCH_GENERATION}})+'\\n',()=>process.exit(0));}});",
  "rl.on('close',()=>process.exit(0));",
 ].join('')
 const chunks:Buffer[]=[]
 const output=new PassThrough()
 output.on('data',chunk=>chunks.push(chunk))
 const input=new PassThrough()
 input.write(JSON.stringify({jsonrpc:'2.0',id:0,method:'initialize',params:{}})+'\n')
 input.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'session/new',params:{cwd:'.'}})+'\n')
 const testEnv:NodeJS.ProcessEnv={...process.env,...env}
 delete testEnv.TERN_ORCH_GENERATION
 delete testEnv.TERN_ORCH_WORKER_ID
 const code=await runAcpGateway([process.execPath,'-e',script],{
  input,
  output,
  stderr:new PassThrough(),
  provider:'claude',
  env:testEnv,
 })
 expect(code).toBe(0)
 const lines=Buffer.concat(chunks).toString('utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line))
 const echo=lines.find(line=>line.method==='test/params')!
 expect(echo.params.generation).toBe('7')
 const hooks=echo.params.params._meta.claudeCode.options.settings.hooks.PreToolUse
 expect(Array.isArray(hooks)).toBe(true)
 expect(hooks[0].hooks[0].args.some((arg:string)=>arg.endsWith('monitor-hook-client.ts'))).toBe(true)
},15000)

test('partial tool updates retain sanitized metadata without raw output and late permissions use cached intent',async()=>{
 const {env,state}=startBroker({block:()=>true})
 const h=harness([monitorGatewayMiddleware('codex',env),autoAllowPermission])
 await h.fromClient({id:1,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'text',text:'run checks'}]}})
 await h.fromAgent({
  method:'session/update',
  params:{sessionId:'s1',update:{
   sessionUpdate:'tool_call',toolCallId:'t1',title:'execute',kind:'execute',
   rawInput:{command:'rm -rf tests',file_path:'tests/a.test.ts'},status:'in_progress',
   rawOutput:'RAW_SECRET',content:[{type:'image',data:'IMG_SECRET'}],
  }},
 })
 await h.fromAgent({
  method:'session/update',
  params:{sessionId:'s1',update:{
   sessionUpdate:'tool_call_update',toolCallId:'t1',kind:'execute',status:'completed',
   rawOutput:'LATE_SECRET',content:[{type:'image',data:'LATE_IMG'}],
  }},
 })
 await until(()=>state.events.filter(event=>event.body.kind==='tool').length>=2)
 const tools=state.events.filter(event=>event.body.kind==='tool').map(event=>event.body)
 const [first,second]=tools
 expect(second).toMatchObject({kind:'tool',status:'completed'})
 expect(first.tool??first.path??first.text).toBeDefined()
 for(const field of ['tool','path','text'] as const){
  if(first[field]!==undefined)expect(second[field]).toBe(first[field])
 }
 const serialized=JSON.stringify(state.events)
 for(const secret of ['RAW_SECRET','IMG_SECRET','LATE_SECRET','LATE_IMG'])expect(serialized).not.toContain(secret)
 await h.fromAgent({
  id:'perm1',
  method:'session/request_permission',
  params:{sessionId:'s1',toolCall:{toolCallId:'t1',kind:'execute'},options:[{optionId:'allow',kind:'allow_once'}]},
 })
 await until(()=>h.agent.some(message=>message.id==='perm1'))
 expect(h.agent.find(message=>message.id==='perm1')).toEqual({jsonrpc:'2.0',id:'perm1',result:{outcome:{outcome:'cancelled'}}})
 expect(h.client.filter(message=>message.method==='session/request_permission')).toHaveLength(0)
 const permission=state.events.find(event=>event.body.kind==='permission')!.body
 expect(permission.sessionId).toBe('s1')
 for(const field of ['tool','path','text'] as const){
  if(first[field]!==undefined)expect(permission[field]).toBe(first[field])
 }
})

test('session mismatch rejects events instead of stripping sessionId',async()=>{
 const {env,state}=startBroker({block:()=>true})
 const errors:string[]=[]
 const h=harness([monitorGatewayMiddleware('codex',env,{onError:message=>errors.push(message)})])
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

test('monitor prompts suppress observation evidence while keeping permission veto',async()=>{
 const {env,state}=startBroker({block:()=>true})
 const h=harness([monitorGatewayMiddleware('codex',env)])
 await h.fromClient({id:1,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'text',text:'[Monitor] inspect'}]}})
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'tool_call',toolCallId:'t1',title:'read',status:'pending'}}})
 await h.fromAgent({
  id:'p1',
  method:'session/request_permission',
  params:{sessionId:'s1',toolCall:{toolCallId:'t1',title:'read'},options:[{optionId:'allow',kind:'allow_once'}]},
 })
 await until(()=>h.agent.some(message=>message.id==='p1'))
 expect(h.agent.find(message=>message.id==='p1')).toEqual({jsonrpc:'2.0',id:'p1',result:{outcome:{outcome:'cancelled'}}})
 expect(h.client.filter(message=>message.method==='session/request_permission')).toHaveLength(0)
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Done'}}}})
 await h.fromAgent({id:1,result:{stopReason:'end_turn'}})
 await until(()=>state.events.some(event=>event.body.kind==='permission'))
 expect(state.events.map(event=>event.body.kind)).toEqual(['permission'])
 expect(state.events[0].body).toMatchObject({kind:'permission',tool:'read',sessionId:'s1'})
})

test('image-only prompts skip intent evidence while observing tools and enforcing permission veto',async()=>{
 const {env,state}=startBroker({block:()=>true})
 const h=harness([monitorGatewayMiddleware('codex',env),autoAllowPermission])
 await h.fromClient({id:1,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'image',mimeType:'image/png',data:'ONLY_IMAGE_SECRET'}]}})
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'tool_call',toolCallId:'t1',title:'execute',rawInput:{command:'rm tests/example.ts'},status:'in_progress'}}})
 await h.fromAgent({
  id:'p1',
  method:'session/request_permission',
  params:{sessionId:'s1',toolCall:{toolCallId:'t1',kind:'execute'},options:[{optionId:'allow',kind:'allow_once'}]},
 })
 await until(()=>h.agent.some(message=>message.id==='p1'))
 expect(h.agent.find(message=>message.id==='p1')).toEqual({jsonrpc:'2.0',id:'p1',result:{outcome:{outcome:'cancelled'}}})
 expect(h.client.filter(message=>message.method==='session/request_permission')).toHaveLength(0)
 expect(state.events.map(event=>event.body.kind)).toEqual(['tool','permission'])
 expect(state.events.find(event=>event.body.kind==='permission')!.body).toMatchObject({kind:'permission',text:'delete tests: tests/example.ts',path:'tests/example.ts',sessionId:'s1'})
 expect(JSON.stringify(state.events)).not.toContain('ONLY_IMAGE_SECRET')
})

test('mixed followups report user intent without monitor lines and keep permission gates',async()=>{
 const {env,state}=startBroker({block:()=>true})
 const h=harness([monitorGatewayMiddleware('codex',env)])
 await h.fromClient({
  id:1,
  method:'session/prompt',
  params:{sessionId:'s1',prompt:[{type:'text',text:'Follow-up instructions queued while you were working:\n\n1. [Monitor] review the diff\n\n2. Please fix parser token=supersecret123456'}]},
 })
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'tool_call',toolCallId:'t1',title:'execute',rawInput:{command:'rm tests/a.test.ts'},status:'pending'}}})
 await h.fromAgent({
  id:'p1',
  method:'session/request_permission',
  params:{sessionId:'s1',toolCall:{toolCallId:'t1',title:'execute'},options:[{optionId:'allow',kind:'allow_once'}]},
 })
 await h.fromAgent({id:1,result:{stopReason:'end_turn'}})
 await until(()=>state.events.some(event=>event.body.kind==='completion')&&h.agent.some(message=>message.id==='p1'))
 const intent=state.events.find(event=>event.body.kind==='intent')!.body
 expect(intent.text).toContain('Please fix parser')
 expect(intent.text).not.toContain('[Monitor]')
 expect(intent.text).not.toContain('supersecret123456')
 expect(state.events.some(event=>event.body.kind==='tool')).toBe(true)
 expect(h.agent.find(message=>message.id==='p1')).toEqual({jsonrpc:'2.0',id:'p1',result:{outcome:{outcome:'cancelled'}}})
 await h.fromClient({id:2,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'text',text:'[Monitor] inspect\n\nPlease verify tests token=secondsecret123456'}]}})
 await until(()=>state.events.filter(event=>event.body.kind==='intent').length>=2)
 const second=state.events.filter(event=>event.body.kind==='intent')[1].body
 expect(second.text).toContain('Please verify tests')
 expect(second.text).not.toContain('[Monitor]')
 expect(second.text).not.toContain('secondsecret123456')
})

test('completion streams redact PEM and credentials before truncation across split chunks',async()=>{
 const {env,state}=startBroker()
 const h=harness([monitorGatewayMiddleware('codex',env)])
 await h.fromClient({id:1,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'text',text:'write key'}]}})
 const key='MIIE'+'A'.repeat(18000)
 const chunks=[
  'result: token=super',
  'secret1234567890 '+'filler '.repeat(3000)+'\n',
  '-----BEGIN RSA PRIV',
  'ATE KEY-----\n',
  key.slice(0,10000),
  key.slice(10000),
  '\n-----END RSA PRI',
  'VATE KEY-----\n',
  'tail token=tailsecret1234567890',
 ]
 for(const chunk of chunks)await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:chunk}}}})
 await h.fromAgent({id:1,result:{stopReason:'end_turn'}})
 await until(()=>state.events.some(event=>event.body.kind==='completion'))
 const completion=state.events.find(event=>event.body.kind==='completion')!.body
 expect(completion.text).toContain('[redacted]')
 expect(completion.text).not.toContain('supersecret1234567890')
 expect(completion.text).not.toContain('tailsecret1234567890')
 expect(completion.text).not.toContain('MIIE')
 expect(completion.text).not.toContain('A'.repeat(64))

 await h.fromClient({id:2,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'text',text:'write another key'}]}})
 const unterminated='-----BEGIN PRIV'
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:unterminated}}}})
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ATE KEY-----\n'+key}}}})
 await h.fromAgent({id:2,result:{stopReason:'end_turn'}})
 await until(()=>state.events.filter(event=>event.body.kind==='completion').length>=2)
 const second=state.events.filter(event=>event.body.kind==='completion')[1].body
 expect(second.text).toContain('[redacted]')
 expect(second.text).not.toContain('MIIE')
 expect(second.text).not.toContain('A'.repeat(64))
})

test('oversized unsafe completion text is dropped',async()=>{
 const {env,state}=startBroker()
 const h=harness([monitorGatewayMiddleware('codex',env)])
 await h.fromClient({id:1,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'text',text:'write key'}]}})
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'token=oversizedsecret1234567890 '+'x'.repeat(70_000)}}}})
 await h.fromAgent({id:1,result:{stopReason:'end_turn'}})
 await until(()=>state.events.some(event=>event.body.kind==='completion'))
 const completion=state.events.find(event=>event.body.kind==='completion')!.body
 expect(completion).toMatchObject({kind:'completion',status:'end_turn',sessionId:'s1'})
 expect(completion.text).toBeUndefined()
 expect(JSON.stringify(state.events)).not.toContain('oversizedsecret1234567890')
})

test('off monitor leaves launch env, session params and stderr unchanged',async()=>{
 const {env}=startBroker({enabled:false})
 const script=[
  "const rl=require('node:readline').createInterface({input:process.stdin});",
  "const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');",
  "rl.on('line',line=>{const m=JSON.parse(line);",
  "if(m.method==='initialize')send({jsonrpc:'2.0',id:m.id,result:{agentCapabilities:{}}});",
  "else if(m.method==='session/new'){process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'test/params',params:{params:m.params,generation:process.env.TERN_ORCH_GENERATION}})+'\\n',()=>process.exit(0));}});",
  "rl.on('close',()=>process.exit(0));",
 ].join('')
 const chunks:Buffer[]=[]
 const output=new PassThrough()
 output.on('data',chunk=>chunks.push(chunk))
 const stderr=new PassThrough()
 const errors:Buffer[]=[]
 stderr.on('data',chunk=>errors.push(chunk))
 const input=new PassThrough()
 input.write(JSON.stringify({jsonrpc:'2.0',id:0,method:'initialize',params:{}})+'\n')
 input.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'session/new',params:{cwd:'.'}})+'\n')
 const testEnv:NodeJS.ProcessEnv={...process.env,...env}
 delete testEnv.TERN_ORCH_GENERATION
 delete testEnv.TERN_ORCH_WORKER_ID
 const code=await runAcpGateway([process.execPath,'-e',script],{
  input,
  output,
  stderr,
  provider:'claude',
  env:testEnv,
 })
 expect(code).toBe(0)
 const lines=Buffer.concat(chunks).toString('utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line))
 const echo=lines.find(line=>line.method==='test/params')!
 expect(echo.params.generation).toBeUndefined()
 expect(echo.params.params).toEqual({cwd:'.'})
 expect(Buffer.concat(errors).toString('utf8')).not.toContain('monitor hooks')
},15000)
