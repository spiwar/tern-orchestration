import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {PassThrough} from 'node:stream'
import {runAcpGateway} from '../src/acp-gateway'

type BrokerState={enabled:boolean;mode:string}

const cleanups:Array<()=>void>=[]
afterEach(()=>{
 while(cleanups.length)cleanups.pop()!()
})

function startBroker(initial?:Partial<BrokerState>){
 const state:BrokerState={enabled:true,mode:'observe',...initial}
 const server=Bun.serve({
  hostname:'127.0.0.1',
  port:0,
  fetch(req){
   const url=new URL(req.url)
   if(req.headers.get('authorization')!=='Bearer coord-token')return Response.json({error:'unauthorized'},{status:401})
   if(url.pathname==='/api/coordinators/current'&&req.method==='GET'){
    if(url.searchParams.get('pane')!=='pane'||url.searchParams.get('connection')!=='conn')
     return Response.json({error:'stale coordinator attachment'},{status:409})
    return Response.json({id:'coord1',provider:'claude',sessionId:'s1',pane:'pane',windowKey:'win',connection:'conn',generation:7,readOnly:false})
   }
   if(url.pathname==='/api/monitor/status'&&req.method==='GET'){
    if(req.headers.get('x-tern-pane')!=='pane'||req.headers.get('x-tern-connection')!=='conn'||req.headers.get('x-tern-generation')!=='7')
     return Response.json({error:'stale coordinator attachment'},{status:409})
    return Response.json({enabled:state.enabled,mode:state.mode})
   }
   return Response.json({error:'not found'},{status:404})
  },
 })
 const dir=mkdtempSync(join(tmpdir(),'monitor-gateway-launch-'))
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
 return {env,state}
}

const script=[
 "const rl=require('node:readline').createInterface({input:process.stdin});",
 "const send=(m,done)=>{const text=JSON.stringify(m)+'\\n';if(done)process.stdout.write(text,done);else process.stdout.write(text);};",
 "const target=Number(process.env.TERN_TEST_SESSIONS||1);",
 "let sessions=0;",
 "rl.on('line',line=>{const m=JSON.parse(line);",
 "if(m.method==='initialize')send({jsonrpc:'2.0',id:m.id,result:{agentCapabilities:{}}});",
 "else if(m.method==='session/new'){sessions++;const last=sessions>=target;send({jsonrpc:'2.0',method:'test/params',params:{params:m.params,generation:process.env.TERN_ORCH_GENERATION,pid:process.pid,session:sessions}},last?()=>process.exit(0):undefined);}",
 "else if(m.method==='session/prompt')send({jsonrpc:'2.0',id:m.id,result:{stopReason:'end_turn'}});});",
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

test('startup enforce injects hooks only for Claude and reports unverified coverage',async()=>{
 const {env}=startBroker({enabled:true,mode:'enforce'})
 const claude=harness('claude',env)
 claude.input.write(JSON.stringify({jsonrpc:'2.0',id:0,method:'initialize',params:{}})+'\n')
 claude.input.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'session/new',params:{cwd:'.'}})+'\n')
 expect(await claude.done).toBe(0)
 claude.close()
 const echo=claude.lines().find(line=>line.method==='test/params')!
 expect(echo.params.generation).toBe('7')
 const hooks=echo.params.params._meta.claudeCode.options.settings.hooks.PreToolUse
 expect(Array.isArray(hooks)).toBe(true)
 expect(hooks[0].hooks[0].args.some((arg:string)=>arg.endsWith('monitor-hook-client.ts'))).toBe(true)
 expect(claude.stderr()).toContain('monitor coverage:')
 expect(claude.stderr()).toContain('permission-only guaranteed')
 expect(claude.stderr()).toContain('unverified')
 expect(claude.stderr()).not.toContain('verified active')
 const codex=harness('codex',env)
 codex.input.write(JSON.stringify({jsonrpc:'2.0',id:0,method:'initialize',params:{}})+'\n')
 codex.input.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'session/new',params:{cwd:'.'}})+'\n')
 expect(await codex.done).toBe(0)
 codex.close()
 const codexEcho=codex.lines().find(line=>line.method==='test/params')!
 expect(codexEcho.params.params).toEqual({cwd:'.'})
 expect(codexEcho.params.generation).toBeUndefined()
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
 expect(stderr).toContain('monitor coverage degraded:')
 expect(stderr).toContain('permission-only guaranteed')
 expect(stderr).toContain('until relaunch')
 expect(stderr).not.toContain('verified active')
},15000)
