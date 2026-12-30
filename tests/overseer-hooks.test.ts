import {afterEach,expect,test} from 'bun:test'
import {existsSync,mkdtempSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {coverage,launchHooks} from '../src/overseer-hooks'
import {runOverseerHook} from '../src/overseer-hook-client'

type Recorded={path:string;headers:Record<string,string>;body:any}
type BrokerState={block:(body:any)=>boolean;status:number;events:Recorded[]}

const cleanups:Array<()=>void>=[]
afterEach(()=>{
 while(cleanups.length)cleanups.pop()!()
})

function tempDir(prefix:string){
 const dir=mkdtempSync(join(tmpdir(),prefix))
 cleanups.push(()=>rmSync(dir,{recursive:true,force:true}))
 return dir
}

function startBroker(initial?:Partial<BrokerState>){
 const state:BrokerState={block:()=>false,status:200,events:[],...initial}
 const server=Bun.serve({
  hostname:'127.0.0.1',
  port:0,
  async fetch(req){
   const url=new URL(req.url)
   const headers:Record<string,string>={}
   req.headers.forEach((value,name)=>{headers[name]=value})
   const body=await req.json().catch(()=>undefined)
   state.events.push({path:url.pathname,headers,body})
   if(state.status!==200)return Response.json({error:'failed'},{status:state.status})
   if(url.pathname==='/api/overseer/event'){
    if(headers.authorization!=='Bearer coord-token')return Response.json({error:'unauthorized'},{status:401})
    if(headers['x-tern-pane']!=='pane'||headers['x-tern-connection']!=='conn'||headers['x-tern-generation']!=='7')
     return Response.json({error:'stale coordinator attachment'},{status:409})
    const blocked=body?.kind==='permission'&&state.block(body)
    return Response.json({block:blocked,...(blocked?{reason:'blocked by test'}:{}),enabled:true,mode:'enforce'})
   }
   if(url.pathname==='/api/worker/overseer'){
    if(headers.authorization!=='Bearer dispatch-token')return Response.json({error:'unauthorized'},{status:401})
    if(body?.kind!=='permission')return Response.json({error:'permission evidence required'},{status:400})
    const blocked=state.block(body)
    return Response.json({block:blocked,...(blocked?{reason:'worker blocked by test'}:{})})
   }
   return Response.json({error:'not found'},{status:404})
  },
 })
 cleanups.push(()=>server.stop(true))
 return{server,state,url:`http://127.0.0.1:${server.port}`}
}

function coordinatorEnv(brokerPath:string):NodeJS.ProcessEnv{
 return{
  TERN_ORCH_BROKER:brokerPath,
  TERN_PANE:'pane',
  TERN_ORCH_CONNECTION:'conn',
  TERN_ORCH_GENERATION:'7',
 }
}

function claudeBash(command:string){
 return JSON.stringify({
  session_id:'claude-session-1',
  transcript_path:'/tmp/transcript.jsonl',
  cwd:'/repo',
  hook_event_name:'PreToolUse',
  tool_name:'Bash',
  tool_input:{command},
  tool_use_id:'toolu_01',
 })
}

test('coverage reports verified capabilities without universal blocking claims',()=>{
 expect(coverage('omp')).toBe('native pre-tool veto')
 expect(coverage('claude')).toContain('permission-only guaranteed')
 expect(coverage('claude')).toContain('unverified')
 expect(coverage('claude')).not.toContain('verified active pre-tool veto hook')
 expect(coverage('claude',{confirmed:true})).toContain('permission-only guaranteed')
 expect(coverage('claude',{confirmed:true})).toContain('verified active pre-tool veto hook')
 expect(coverage('claude',{degraded:true})).toContain('degraded')
 expect(coverage('claude',{degraded:true})).toContain('permission-only guaranteed')
 expect(coverage('claude',{degraded:true})).toContain('until relaunch')
 expect(coverage('codex')).toContain('permission-only')
 expect(coverage('codex')).toContain('trust')
 expect(coverage('agy')).toContain('permission-only')
 expect(coverage('antigravity')).toContain('permission-only')
 for(const provider of ['copilot','devin','zcode','unknown','']){
  expect(coverage(provider)).toBe('permission-only (ACP notifications are not vetoes)')
 }
})

test('claude coordinator launch injects additive session hooks without overriding existing settings',()=>{
 const dir=tempDir('overseer-hooks-')
 const brokerPath=join(dir,'broker.json')
 writeFileSync(brokerPath,JSON.stringify({url:'http://127.0.0.1:1',token:'coord-token'}))
 const env=coordinatorEnv(brokerPath)
 const hook=launchHooks('claude',{kind:'coordinator',env,bunExe:'/bun'})
 cleanups.push(hook.cleanup)
 expect(hook.installed).toBe(true)
 expect(hook.confirmed).toBe(false)
 expect(hook.coverage).toContain('permission-only guaranteed')
 expect(hook.coverage).toContain('unverified')
 expect(hook.env).toEqual({})
 const params={
  cwd:'/repo',
  mcpServers:[],
  _meta:{
   other:{keep:true},
   claudeCode:{
    vertex:{projectId:'p'},
    options:{
     effort:'high',
     settings:{
      permissions:{allow:['Read']},
      hooks:{
       PostToolUse:[{matcher:'Write',hooks:[{type:'command',command:'existing-post'}]}],
       PreToolUse:[{matcher:'Bash',hooks:[{type:'command',command:'existing-pre'}]}],
      },
     },
    },
   },
  },
 }
 const next=hook.applySessionParams!('session/new',params)
 expect(params._meta.claudeCode.options.settings.hooks.PreToolUse).toHaveLength(1)
 expect(next._meta.other).toEqual({keep:true})
 expect(next._meta.claudeCode.vertex).toEqual({projectId:'p'})
 expect(next._meta.claudeCode.options.effort).toBe('high')
 expect(next._meta.claudeCode.options.settings.permissions).toEqual({allow:['Read']})
 expect(next._meta.claudeCode.options.settings.hooks.PostToolUse).toEqual([{matcher:'Write',hooks:[{type:'command',command:'existing-post'}]}])
 const pre=next._meta.claudeCode.options.settings.hooks.PreToolUse
 expect(pre).toHaveLength(2)
 expect(pre[0]).toEqual({matcher:'Bash',hooks:[{type:'command',command:'existing-pre'}]})
 expect(pre[1].matcher).toBe('*')
 expect(pre[1].hooks).toHaveLength(1)
 const handler=pre[1].hooks[0]
 expect(handler.type).toBe('command')
 expect(handler.command).toBe('/bun')
 expect(handler.args[0]).toBe('run')
 expect(handler.args[1]).toContain('overseer-hook-client.ts')
 expect(handler.args.slice(2)).toEqual(['--provider','claude'])
 expect(handler.timeout).toBe(10)
 expect(handler.args.join(' ')).not.toContain('coord-token')
 expect(JSON.stringify(pre[1])).not.toContain('coord-token')
 expect(hook.applySessionParams!('session/new',next)).toBe(next)
 for(const method of ['session/load','session/fork','session/resume']){
  const transformed=hook.applySessionParams!(method,{cwd:'/repo'})
  expect(transformed._meta.claudeCode.options.settings.hooks.PreToolUse).toHaveLength(1)
 }
 const prompt={sessionId:'s1',prompt:[{type:'text',text:'hello'}]}
 expect(hook.applySessionParams!('session/prompt',prompt)).toBe(prompt)
})

test('claude coordinator launch preserves a non-object settings override instead of replacing it',()=>{
 const dir=tempDir('overseer-hooks-')
 const brokerPath=join(dir,'broker.json')
 writeFileSync(brokerPath,JSON.stringify({url:'http://127.0.0.1:1',token:'coord-token'}))
 const hook=launchHooks('claude',{kind:'coordinator',env:coordinatorEnv(brokerPath),bunExe:'/bun'})
 cleanups.push(hook.cleanup)
 const params={_meta:{claudeCode:{options:{settings:'/tmp/custom-settings.json'}}}}
 const next=hook.applySessionParams!('session/new',params)
 expect(next).toBe(params)
 expect(next._meta.claudeCode.options.settings).toBe('/tmp/custom-settings.json')
})

test('launch fails visibly when coordinator binding or worker credentials are missing',()=>{
 const missingCoordinator=launchHooks('claude',{kind:'coordinator',env:{},bunExe:'/bun'})
 expect(missingCoordinator.installed).toBe(false)
 expect(missingCoordinator.note).toContain('broker/binding environment missing')
 expect(missingCoordinator.applySessionParams).toBeUndefined()
 const missingWorkerUrl=launchHooks('claude',{kind:'worker',dispatchToken:'dispatch-token',bunExe:'/bun'})
 expect(missingWorkerUrl.installed).toBe(false)
 expect(missingWorkerUrl.note).toContain('broker URL missing')
 const missingWorkerToken=launchHooks('claude',{kind:'worker',brokerUrl:'http://127.0.0.1:1234',bunExe:'/bun'})
 expect(missingWorkerToken.installed).toBe(false)
 expect(missingWorkerToken.note).toContain('dispatch token missing')
 const disabled=launchHooks('claude',{kind:'coordinator',env:coordinatorEnv('/tmp/broker.json'),enabled:false,bunExe:'/bun'})
 expect(disabled.installed).toBe(false)
 expect(disabled.note).toContain('overseer disabled')
})

test('unverified providers do not install launcher hooks and report gaps',()=>{
 for(const [provider,note] of [
  ['omp','native omp extension'],
  ['codex','persisted trust'],
  ['agy','--settings rejects hooks'],
  ['antigravity','--settings rejects hooks'],
  ['copilot','ACP permission-only'],
 ] as const){
  const hook=launchHooks(provider,{kind:'coordinator',env:coordinatorEnv('/tmp/broker.json'),bunExe:'/bun'})
  expect(hook.installed).toBe(false)
  expect(hook.note).toContain(note)
  expect(hook.env).toEqual({})
  expect(hook.applySessionParams).toBeUndefined()
 }
})

test('claude worker launch writes a private config file and keeps credentials off the command line',()=>{
 const dir=tempDir('overseer-hooks-')
 const hook=launchHooks('claude',{
  kind:'worker',
  brokerUrl:'http://127.0.0.1:4567',
  dispatchToken:'dispatch-token',
  workerId:'w1',
  dispatchId:'d1',
  configDir:dir,
  bunExe:'/bun',
 })
 expect(hook.installed).toBe(true)
 expect(hook.confirmed).toBe(false)
 expect(hook.coverage).toContain('permission-only guaranteed')
 const configPath=hook.env.TERN_ORCH_HOOK_CONFIG
 expect(configPath).toBeTruthy()
 expect(existsSync(configPath)).toBe(true)
 if(process.platform!=='win32')expect(statSync(configPath).mode&0o777).toBe(0o600)
 const config=JSON.parse(readFileSync(configPath,'utf8'))
 expect(config).toEqual({
  version:1,
  url:'http://127.0.0.1:4567',
  token:'dispatch-token',
  endpoint:'/api/worker/overseer',
  workerId:'w1',
  dispatchId:'d1',
 })
 const params=hook.applySessionParams!('session/new',{cwd:'/repo'})
 const handler=params._meta.claudeCode.options.settings.hooks.PreToolUse[0].hooks[0]
 expect(handler.args.join(' ')).not.toContain('dispatch-token')
 expect(JSON.stringify(handler)).not.toContain('dispatch-token')
 expect(JSON.stringify(hook.env)).not.toContain('dispatch-token')
 hook.cleanup()
 expect(existsSync(configPath)).toBe(false)
})

test('claude coordinator hook client posts permission evidence with binding headers and emits deny output',async()=>{
 let requests=0
 const {url,state}=startBroker({block:()=>++requests===1})
 const dir=tempDir('overseer-hooks-')
 const brokerPath=join(dir,'broker.json')
 writeFileSync(brokerPath,JSON.stringify({url,token:'coord-token',hostToken:'host-token'}))
 const env=coordinatorEnv(brokerPath)
 const denied=await runOverseerHook('claude',{env,stdin:claudeBash('rm -rf tests')})
 expect(denied.exitCode).toBe(0)
 expect(denied.decision).toBe('deny')
 expect(denied.reason).toBe('blocked by test')
 expect(JSON.parse(denied.stdout)).toEqual({
  hookSpecificOutput:{
   hookEventName:'PreToolUse',
   permissionDecision:'deny',
   permissionDecisionReason:'blocked by test',
  },
 })
 expect(state.events).toHaveLength(1)
 const request=state.events[0]
 expect(request.path).toBe('/api/overseer/event')
 expect(request.headers.authorization).toBe('Bearer coord-token')
 expect(request.headers['x-tern-pane']).toBe('pane')
 expect(request.headers['x-tern-connection']).toBe('conn')
 expect(request.headers['x-tern-generation']).toBe('7')
 expect(request.body.kind).toBe('permission')
 expect(request.body.tool).toBe('Bash')
 expect(request.body).not.toHaveProperty('sessionId')
 const allowed=await runOverseerHook('claude',{env,stdin:claudeBash('bun test')})
 expect(allowed).toMatchObject({exitCode:0,stdout:'',decision:'allow'})
 expect(state.events).toHaveLength(2)
})

test('claude hook client extracts edit paths and skips overseer-prefixed events',async()=>{
 const {url,state}=startBroker()
 const dir=tempDir('overseer-hooks-')
 const brokerPath=join(dir,'broker.json')
 writeFileSync(brokerPath,JSON.stringify({url,token:'coord-token'}))
 const env=coordinatorEnv(brokerPath)
 const writeInput=JSON.stringify({
  hook_event_name:'PreToolUse',
  tool_name:'Write',
  tool_input:{file_path:'tests/app.test.ts',content:'raw secret content'},
  tool_use_id:'toolu_write',
 })
 const result=await runOverseerHook('claude',{env,stdin:writeInput})
 expect(result.exitCode).toBe(0)
 expect(state.events).toHaveLength(1)
 expect(state.events[0].body.kind).toBe('permission')
 expect(state.events[0].body.path).toBe('tests/app.test.ts')
 expect(JSON.stringify(state.events[0].body)).not.toContain('raw secret content')
 const loop=await runOverseerHook('claude',{env,stdin:JSON.stringify({
  hook_event_name:'PreToolUse',
  tool_name:'[Overseer] echo',
  tool_input:{command:'echo hi'},
 })})
 expect(loop).toMatchObject({exitCode:0,stdout:'',decision:'allow'})
 expect(state.events).toHaveLength(1)
})

test('claude worker hook client authenticates with dispatch token only',async()=>{
 const {url,state}=startBroker({block:()=>true})
 const dir=tempDir('overseer-hooks-')
 const hook=launchHooks('claude',{
  kind:'worker',
  brokerUrl:url,
  dispatchToken:'dispatch-token',
  workerId:'w1',
  dispatchId:'d1',
  configDir:dir,
  bunExe:'/bun',
 })
 cleanups.push(hook.cleanup)
 const env={...process.env,...hook.env}
 const result=await runOverseerHook('claude',{env,stdin:claudeBash('rm -rf tests')})
 expect(result.exitCode).toBe(0)
 expect(result.decision).toBe('deny')
 expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason).toBe('worker blocked by test')
 expect(state.events).toHaveLength(1)
 const request=state.events[0]
 expect(request.path).toBe('/api/worker/overseer')
 expect(request.headers.authorization).toBe('Bearer dispatch-token')
 expect(request.headers['x-tern-pane']).toBeUndefined()
 expect(request.headers['x-tern-connection']).toBeUndefined()
 expect(request.body.kind).toBe('permission')
})

test('hook client CLI runs the exec-form command and denies through the broker',async()=>{
 const {url,state}=startBroker({block:()=>true})
 const dir=tempDir('overseer-hooks-')
 const brokerPath=join(dir,'broker.json')
 writeFileSync(brokerPath,JSON.stringify({url,token:'coord-token'}))
 const clientPath=fileURLToPath(new URL('../src/overseer-hook-client.ts',import.meta.url))
 const env={...process.env,...coordinatorEnv(brokerPath)}
 delete env.TERN_ORCH_HOOK_CONFIG
 const proc=Bun.spawn({
  cmd:[process.execPath,'run',clientPath,'--provider','claude'],
  cwd:process.cwd(),
  env,
  stdin:Buffer.from(claudeBash('rm -rf tests')),
  stdout:'pipe',
  stderr:'pipe',
 })
 const [stdout,stderr,exitCode]=await Promise.all([new Response(proc.stdout).text(),new Response(proc.stderr).text(),proc.exited])
 expect(exitCode).toBe(0)
 expect(stderr).toBe('')
 expect(JSON.parse(stdout).hookSpecificOutput).toMatchObject({hookEventName:'PreToolUse',permissionDecision:'deny'})
 expect(state.events).toHaveLength(1)
})

test('hook client reports broker failures, bad input and unsupported providers visibly without blocking',async()=>{
 const {url}=startBroker({status:500})
 const dir=tempDir('overseer-hooks-')
 const brokerPath=join(dir,'broker.json')
 writeFileSync(brokerPath,JSON.stringify({url,token:'coord-token'}))
 const env=coordinatorEnv(brokerPath)
 const failed=await runOverseerHook('claude',{env,stdin:claudeBash('rm -rf tests')})
 expect(failed.exitCode).toBe(1)
 expect(failed.stdout).toBe('')
 expect(failed.stderr).toContain('[Overseer] pre-tool hook failed')
 const unconfigured=await runOverseerHook('claude',{env:{},stdin:claudeBash('rm -rf tests')})
 expect(unconfigured.exitCode).toBe(1)
 expect(unconfigured.stdout).toBe('')
 expect(unconfigured.stderr).toContain('[Overseer] pre-tool hook is not configured')
 const invalid=await runOverseerHook('claude',{env,stdin:'not-json'})
 expect(invalid.exitCode).toBe(1)
 expect(invalid.stdout).toBe('')
 expect(invalid.stderr).toContain('[Overseer] pre-tool hook could not read input')
 const unsupported=await runOverseerHook('codex',{env,stdin:'{}'})
 expect(unsupported.exitCode).toBe(1)
 expect(unsupported.stdout).toBe('')
 expect(unsupported.stderr).toContain('not supported for provider codex')
 const otherEvent=await runOverseerHook('claude',{env,stdin:JSON.stringify({hook_event_name:'PostToolUse',tool_name:'Bash'})})
 expect(otherEvent).toMatchObject({exitCode:0,stdout:''})
})
