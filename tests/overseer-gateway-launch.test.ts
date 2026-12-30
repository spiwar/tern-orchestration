import {expect,test} from 'bun:test'
import {PassThrough} from 'node:stream'
import {runAcpGateway} from '../src/acp-gateway'
import {overseerBrokerFixture} from './helpers/overseer-gateway-fixture'

const startBroker=overseerBrokerFixture('claude')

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

test('startup enforce injects hooks only for Claude and reports unverified coverage',async()=>{
 const {env}=startBroker({mode:'enforce'})
 const claude=await launch('claude',env)
 expect(claude.generation).toBe('7')
 const hooks=claude.params._meta.claudeCode.options.settings.hooks.PreToolUse
 expect(Array.isArray(hooks)).toBe(true)
 expect(hooks[0].hooks[0].args.some((arg:string)=>arg.endsWith('overseer-hook-client.ts'))).toBe(true)
 expect(claude.stderr).toContain('overseer coverage:')
 expect(claude.stderr).toContain('permission-only guaranteed')
 expect(claude.stderr).toContain('unverified')
 expect(claude.stderr).not.toContain('verified active')
 const codex=await launch('codex',env)
 expect(codex.params).toEqual({cwd:'.'})
 expect(codex.generation).toBeUndefined()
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
 const h=harness('codex',env)
 try{
  const prompt=(id:number,text:string)=>h.input.write(JSON.stringify({jsonrpc:'2.0',id,method:'session/prompt',params:{sessionId:'s1',prompt:[{type:'text',text}]}})+'\n')
  prompt(1,'[Overseer] inspect')
  await h.waitFor(()=>h.lines().some(line=>line.id==='check-1'))
  expect(state.events).toEqual([])
  h.input.write(JSON.stringify({jsonrpc:'2.0',id:'check-1',result:{outcome:{outcome:'cancelled'}}})+'\n')
  state.enabled=true
  prompt(2,'[Overseer] restore the tests')
  await h.waitFor(()=>h.lines().some(line=>line.id==='check-2'))
  expect(state.events.map(({body})=>[body.kind,body.status])).toEqual([
   ['tool','in_progress'],['tool','completed'],['completion','end_turn'],['permission','pending'],
  ])
  expect(state.events[1].body).toMatchObject({key:'restore',path:'tests/parser.test.ts'})
 }finally{
  h.close()
  await h.done
 }
},15000)

test('mid-session enforce reports degraded coverage until relaunch without restarting the session',async()=>{
 const {env,state}=startBroker({enabled:true,mode:'observe'})
 const h=harness('claude',env,2)
 h.input.write(JSON.stringify({jsonrpc:'2.0',id:0,method:'initialize',params:{}})+'\n')
 h.input.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'session/new',params:{cwd:'.'}})+'\n')
 await h.waitFor(()=>h.lines().some(line=>line.method==='test/params'))
 state.mode='enforce'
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
 expect(stderr).toContain('overseer coverage degraded:')
 expect(stderr).toContain('permission-only guaranteed')
 expect(stderr).toContain('until relaunch')
 expect(stderr).not.toContain('verified active')
},15000)
