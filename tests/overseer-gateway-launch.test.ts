import {expect,test} from 'bun:test'
import {PassThrough} from 'node:stream'
import {runAcpGateway} from '../src/acp-gateway'
import {overseerBrokerFixture} from './helpers/overseer-gateway-fixture'

const startBroker=overseerBrokerFixture('claude')

async function until(check:()=>boolean,timeoutMs=4000){
 const started=Date.now()
 while(!check()){
  if(Date.now()-started>timeoutMs)throw new Error('timed out waiting for overseer event')
  await Bun.sleep(5)
 }
}

const script=[
 "const rl=require('node:readline').createInterface({input:process.stdin});",
 "const send=(m,done)=>{const text=JSON.stringify(m)+'\\n';if(done)process.stdout.write(text,done);else process.stdout.write(text);};",
 "const target=Number(process.env.TERN_TEST_SESSIONS||1);",
 "let sessions=0;",
 "rl.on('line',line=>{const m=JSON.parse(line);",
 "if(m.method==='initialize')send({jsonrpc:'2.0',id:m.id,result:{agentCapabilities:{}}});",
 "else if(m.method==='session/new'){sessions++;const last=sessions>=target;send({jsonrpc:'2.0',method:'test/params',params:{params:m.params,generation:process.env.TERN_ORCH_GENERATION,pid:process.pid,session:sessions}},last?()=>process.exit(0):undefined);}",
 "else if(m.method==='session/prompt'){",
 "const update=fields=>send({jsonrpc:'2.0',method:'session/update',params:{sessionId:m.params.sessionId,update:{toolCallId:'restore',...fields}}});",
 "update({sessionUpdate:'tool_call',title:'edit',rawInput:{path:'tests/parser.test.ts'},status:'in_progress'});",
 "update({sessionUpdate:'tool_call_update',status:'completed'});",
 "send({jsonrpc:'2.0',id:m.id,result:{stopReason:'end_turn'}});",
 "send({jsonrpc:'2.0',id:'check-'+m.id,method:'session/request_permission',params:{sessionId:m.params.sessionId,toolCall:{toolCallId:'verify',title:'read'},options:[{optionId:'once',kind:'allow_once'}]}});}});",
 "rl.on('close',()=>process.exit(0));",
].join('')

function harness(provider:string,env:NodeJS.ProcessEnv,sessions=1){
 const parsed:any[]=[]
 const waiters:Array<()=>boolean>=[]
 let pending=''
 const output=new PassThrough()
 output.on('data',chunk=>{
  pending+=String(chunk)
  for(let index=pending.indexOf('\n');index>=0;index=pending.indexOf('\n')){
   const line=pending.slice(0,index)
   pending=pending.slice(index+1)
   if(line)parsed.push(JSON.parse(line))
  }
  for(const waiter of [...waiters])if(waiter())waiters.splice(waiters.indexOf(waiter),1)
 })
 const stderrChunks:Buffer[]=[]
 const stderr=new PassThrough()
 stderr.on('data',chunk=>stderrChunks.push(chunk))
 const input=new PassThrough()
 const testEnv:NodeJS.ProcessEnv={...process.env,...env,TERN_TEST_SESSIONS:String(sessions)}
 delete testEnv.TERN_ORCH_GENERATION
 delete testEnv.TERN_ORCH_WORKER_ID
 const done=runAcpGateway([process.execPath,'-e',script],{input,output,stderr,provider,env:testEnv})
 return {
  input,done,
  close:()=>{input.end();output.destroy();stderr.destroy()},
  lines:()=>parsed,
  waitFor:(check:()=>boolean)=>{
   const {promise,resolve}=Promise.withResolvers<void>()
   if(check()){resolve();return promise}
   waiters.push(()=>{
    if(!check())return false
    resolve()
    return true
   })
   return promise
  },
  stderr:()=>Buffer.concat(stderrChunks).toString('utf8'),
 }
}

async function launch(provider:string,env:NodeJS.ProcessEnv){
 const h=harness(provider,env)
 try{
  h.input.write(JSON.stringify({jsonrpc:'2.0',id:0,method:'initialize',params:{}})+'\n')
  h.input.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'session/new',params:{cwd:'.'}})+'\n')
  expect(await h.done).toBe(0)
  const echo=h.lines().find(line=>line.method==='test/params')!
  return {params:echo.params.params,generation:echo.params.generation,stderr:h.stderr()}
 }finally{
  h.close()
 }
}

test('overseer-enabled startup leaves session params and child environment untouched for Claude and Codex',async()=>{
 const {env}=startBroker()
 for(const provider of ['claude','codex']){
  const launched=await launch(provider,env)
  expect(launched.params).toEqual({cwd:'.'})
  expect(launched.generation).toBeUndefined()
  expect(launched.stderr).not.toContain('overseer hooks')
  expect(launched.stderr).not.toContain('overseer coverage')
 }
},15000)

test('disabled overseer leaves Claude params unchanged and sets no generation or hook warning',async()=>{
 const {env}=startBroker({enabled:false})
 const claude=await launch('claude',env)
 expect(claude.params).toEqual({cwd:'.'})
 expect(claude.generation).toBeUndefined()
 expect(claude.stderr).not.toContain('overseer hooks')
},15000)

test('a launched gateway observes a correction after enablement without a new user intent',async()=>{
 const {env,state}=startBroker({enabled:false})
 const script=[
  "const rl=require('node:readline').createInterface({input:process.stdin});",
  "const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');",
  "rl.on('line',line=>{const m=JSON.parse(line);",
  "if(m.method==='initialize')send({jsonrpc:'2.0',id:m.id,result:{agentCapabilities:{}}});",
  "else if(m.method==='session/new')send({jsonrpc:'2.0',id:m.id,result:{sessionId:'s1'}});",
  "else if(m.method==='session/prompt'){",
  "send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'tool_call',toolCallId:'t1',title:'edit',rawInput:{path:'tests/parser.test.ts'},status:'in_progress'}}});",
  "send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'tool_call_update',toolCallId:'t1',status:'completed'}}});",
  "send({jsonrpc:'2.0',id:m.id,result:{stopReason:'end_turn'}});}});",
  "rl.on('close',()=>process.exit(0));",
 ].join('')
 const output=new PassThrough()
 const lines:any[]=[]
 let pending=''
 output.on('data',chunk=>{
  pending+=String(chunk)
  for(let index=pending.indexOf('\n');index>=0;index=pending.indexOf('\n')){
   const line=pending.slice(0,index)
   pending=pending.slice(index+1)
   if(line)lines.push(JSON.parse(line))
  }
 })
 const stderr=new PassThrough()
 stderr.on('data',()=>{})
 const input=new PassThrough()
 const testEnv:NodeJS.ProcessEnv={...process.env,...env}
 delete testEnv.TERN_ORCH_GENERATION
 delete testEnv.TERN_ORCH_WORKER_ID
 const run=runAcpGateway([process.execPath,'-e',script],{input,output,stderr,provider:'codex',env:testEnv})
 const prompt=(id:number,text:string)=>input.write(JSON.stringify({jsonrpc:'2.0',id,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'text',text}]}})+'\n')
 try{
  input.write(JSON.stringify({jsonrpc:'2.0',id:0,method:'initialize',params:{}})+'\n')
  input.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'session/new',params:{cwd:'.'}})+'\n')
  prompt(2,'[Overseer] inspect')
  await until(()=>state.statusCalls.length>=1&&lines.some(line=>line.id===2&&line.result!==undefined))
  expect(state.events).toEqual([])
  state.enabled=true
  prompt(3,'[Overseer] restore the tests')
  await until(()=>state.events.length>=3)
  expect(state.events.map(({body})=>[body.kind,body.status])).toEqual([
   ['tool','in_progress'],['tool','completed'],['completion','end_turn'],
  ])
 }finally{
  input.end()
  output.destroy()
  stderr.destroy()
 }
 expect(await run).toBe(0)
},15000)

test('overseer state changes mid-session leave startup untouched without restart or hook injection',async()=>{
 const {env,state}=startBroker()
 const h=harness('claude',env,2)
 h.input.write(JSON.stringify({jsonrpc:'2.0',id:0,method:'initialize',params:{}})+'\n')
 h.input.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'session/new',params:{cwd:'.'}})+'\n')
 await h.waitFor(()=>h.lines().some(line=>line.method==='test/params'))
 state.enabled=false
 h.input.write(JSON.stringify({jsonrpc:'2.0',id:2,method:'session/new',params:{cwd:'.'}})+'\n')
 expect(await h.done).toBe(0)
 h.close()
 const echoes=h.lines().filter(line=>line.method==='test/params')
 expect(echoes).toHaveLength(2)
 for(const echo of echoes){
  expect(echo.params.params).toEqual({cwd:'.'})
  expect(echo.params.generation).toBeUndefined()
 }
 expect(echoes[1].params.pid).toBe(echoes[0].params.pid)
 const stderr=h.stderr()
 expect(stderr).not.toContain('overseer hooks')
 expect(stderr).not.toContain('overseer coverage')
},15000)
