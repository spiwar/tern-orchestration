import {afterEach,beforeEach,expect,test,vi} from 'bun:test'
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {AcpGateway,type AcpFrame,type AcpId,type AcpMessage,type AcpMiddleware} from '../src/acp-gateway'
import {configureCustomSteeringBridge,restoreTernConfigDir,steeringBridgeMiddleware,type SteeringBridgeOptions} from '../src/steering-bridge'

const gateways:AcpGateway[]=[]
const tempDirs:string[]=[]
const priorBridge=process.env.TERN_ORCH_STEERING_BRIDGE
beforeEach(()=>{delete process.env.TERN_ORCH_STEERING_BRIDGE})
afterEach(()=>{
 if(priorBridge===undefined)delete process.env.TERN_ORCH_STEERING_BRIDGE
 else process.env.TERN_ORCH_STEERING_BRIDGE=priorBridge
 for(const gateway of gateways.splice(0))gateway.close()
 vi.useRealTimers()
 for(const dir of tempDirs.splice(0))rmSync(dir,{recursive:true,force:true})
})

const wire=(message:AcpMessage)=>' '+JSON.stringify({jsonrpc:'2.0',...message})+' '
const steer=(id:AcpId,sessionId='s')=>wire({id,method:'_session/steering',params:{
 sessionId,prompt:[{type:'text',text:'change course'}],_meta:{steering:{idleBehavior:'promptRequired'}},
}})
const cancel=(sessionId='s')=>({jsonrpc:'2.0',method:'session/cancel',params:{sessionId}})
const result=(id:AcpId,outcome='promptRequired')=>({jsonrpc:'2.0',id,result:{outcome}})
const end=(id:AcpId=1,stopReason='cancelled')=>wire({id,result:{stopReason}})
const endTurn=(id:AcpId=1)=>({jsonrpc:'2.0',id,result:{stopReason:'end_turn'}})
const cancelError=wire({id:1,error:{code:-32800,message:'Cancelled'}})

async function setup(agent='devin',initialize:AcpMessage={},options:SteeringBridgeOptions={},extra:AcpMiddleware[]=[]){
 const toAgent:(AcpFrame|AcpMessage)[]=[],toClient:(AcpFrame|AcpMessage)[]=[],interrupts:string[]=[]
 const gateway=new AcpGateway({
  onInterrupt:sessionId=>interrupts.push(sessionId),
  middleware:[steeringBridgeMiddleware(agent,options),...extra],
  sendToAgent:value=>toAgent.push(value),sendToClient:value=>toClient.push(value),
 })
 gateways.push(gateway)
 const init=wire({id:0,result:{protocolVersion:1,...initialize}})
 await gateway.fromClient(wire({id:0,method:'initialize'}))
 await gateway.fromAgent(init)
 const initialized=toClient.shift()
 toAgent.length=0
 const prompt=(id:AcpId=1,sessionId='s')=>gateway.fromClient(wire({id,method:'session/prompt',params:{sessionId,prompt:[]}}))
 const tool=(toolCallId:string,status?:string,sessionUpdate='tool_call_update',rawOutput?:unknown,sessionId='s')=>{
  const frame=Buffer.from(wire({method:'session/update',params:{sessionId,update:{sessionUpdate,toolCallId,status,rawOutput}}}))
  void gateway.fromAgent(frame)
  expect(toClient.at(-1)).toBe(frame)
 }
 return {gateway,toAgent,toClient,init,initialized,prompt,tool,interrupts}
}

test('negotiated steering passes through byte-for-byte and omp never receives a fallback',async()=>{
 for(const agent of ['codex','claude','zcode','custom','omp']){
  const h=await setup(agent,agent==='omp'?{}:{_meta:{steering:{supported:true}}})
  expect(h.initialized).toBe(h.init)
  await h.prompt()
  await h.gateway.fromClient(steer(2))
  expect(h.toAgent.slice(1)).toEqual([steer(2)])
  expect(h.toClient).toEqual([])
 }
})

test('Antigravity identification preserves overlapping prompts even under a custom id',async()=>{
 for(const agent of ['agy','antigravity','custom']){
  const h=await setup(agent,{agentInfo:{name:'Antigravity ACP Server'}})
  expect(h.initialized).toBe(h.init)
  await h.prompt()
  const overlap=wire({id:2,method:'session/prompt',params:{sessionId:'s',prompt:[{type:'text',text:'change course'}]}})
  await h.gateway.fromClient(overlap)
  expect(h.toAgent.slice(1)).toEqual([overlap])
  expect(h.toClient).toEqual([])
 }
})

test('nested steering support is promoted for Tern without intercepting native requests',async()=>{
 for(const toggle of ['0','1']){
  process.env.TERN_ORCH_STEERING_BRIDGE=toggle
  for(const agentCapabilities of [{_meta:{steering:{supported:true}}},{steering:true},{steering:{supported:true}}]){
   const h=await setup('custom',{agentCapabilities,_meta:{keep:1}})
   expect(h.initialized).toEqual({jsonrpc:'2.0',id:0,result:{protocolVersion:1,agentCapabilities,_meta:{keep:1,steering:{supported:true}}}})
   await h.prompt()
   await h.gateway.fromClient(steer(2))
   expect(h.toAgent.slice(1)).toEqual([steer(2)])
   expect(h.toClient).toEqual([])
  }
 }
})

test('disabled fallback leaves unsupported adapters untouched',async()=>{
 process.env.TERN_ORCH_STEERING_BRIDGE='0'
 for(const agent of ['codex','custom']){
  const h=await setup(agent,{_meta:{steering:{supported:false}}})
  expect(h.initialized).toBe(h.init)
  await h.prompt()
  await h.gateway.fromClient(steer(2))
  expect(h.toAgent.slice(1)).toEqual([steer(2)])
  expect(h.toClient).toEqual([])
 }
})

test('unnegotiated adapters advertise top-level steering and let idle Tern submit the prompt',async()=>{
 for(const agent of ['devin','copilot','custom','codex','claude','zcode','agy']){
  const h=await setup(agent,{_meta:{keep:1,steering:{supported:false,keep:2}},agentCapabilities:{loadSession:true}})
  expect(h.initialized).toEqual({jsonrpc:'2.0',id:0,result:{
   protocolVersion:1,_meta:{keep:1,steering:{supported:true,keep:2}},agentCapabilities:{loadSession:true},
  }})
  await h.gateway.fromClient(steer('idle'))
  expect(h.toClient).toEqual([result('idle')])
  expect(h.toAgent).toEqual([])
  expect(h.gateway.router.pending.toAgent.size).toBe(0)
 }
})

test('Copilot steering releases the wait before the tool boundary and bridge cancellation does not repeat it',async()=>{
 const h=await setup('copilot',{},{batchSettleMs:0})
 await h.prompt()
 h.tool('remote','in_progress','tool_call')
 await h.gateway.fromClient(steer(2))
 expect(h.interrupts).toEqual(['s'])
 expect(h.toAgent.slice(1)).toEqual([])
 h.tool('remote','completed')
 expect(h.toAgent.slice(1)).toEqual([cancel()])
 await h.gateway.fromAgent(end())
 expect(h.toClient.slice(-2)).toEqual([endTurn(),result(2)])
 await h.prompt(3)
 expect(h.interrupts).toEqual(['s'])
})

test('no tools cancels immediately once and waits for the forwarded prompt even across async middleware',async()=>{
 const gate=Promise.withResolvers<void>()
 const h=await setup('copilot',{},{},[{onAgentResponse(_,{request}){
  if(request?.method==='session/prompt')return gate.promise
 }}])
 await h.prompt()
 await h.gateway.fromClient(steer(2))
 await h.gateway.fromClient(steer('2'))
 expect(h.toAgent.slice(1)).toEqual([cancel()])
 const forwarding=h.gateway.fromAgent(end())
 await Bun.sleep(0)
 expect(h.toClient).toEqual([])
 gate.resolve()
 await forwarding
 expect(h.toClient).toEqual([endTurn(),result(2),result('2')])
 expect(h.gateway.router.pending.toAgent.size).toBe(0)
})

test('terminal status or integer exit code releases exactly at the tool boundary',async()=>{
 for(const [status,output] of [
  ['completed'],['failed'],['cancelled'],['canceled'],['error'],['running',{exitCode:0}],[undefined,{exit_code:-1}],
 ] as const){
  const h=await setup('devin',{},{batchSettleMs:0})
  await h.prompt()
  h.tool('a',undefined,'tool_call')
  await h.gateway.fromClient(steer(2))
  h.tool('a','in_progress')
  h.tool('a',undefined,'tool_call_update',{exitCode:'0',exit_code:1.5})
  expect(h.toAgent).toHaveLength(1)
  expect(h.toClient).toHaveLength(3)
  h.tool('a',status,'tool_call_update',output)
  expect(h.toAgent.slice(1)).toEqual([cancel()])
  h.tool('b','pending','tool_call')
  h.tool('a','completed')
  expect(h.toAgent.slice(1)).toEqual([cancel()])
  expect(h.toClient).toHaveLength(6)
  await h.gateway.fromAgent(end())
  expect(h.toClient.slice(6)).toEqual([endTurn(),result(2)])
 }
})

test('unnegotiated Codex steers wait for every parallel tool and resolve in order after a rewritten cancellation error',async()=>{
 process.env.TERN_ORCH_STEERING_BRIDGE='1'
 const h=await setup('codex',{},{batchSettleMs:0})
 await h.prompt()
 h.tool('old','pending')
 h.tool('old','completed')
 h.tool('a','running')
 h.tool('b','pending','tool_call')
 await h.gateway.fromClient(steer('first'))
 h.tool('a','completed')
 h.tool('new','in_progress','tool_call')
 await h.gateway.fromClient(steer('second'))
 h.tool('other','completed')
 expect(h.toAgent).toHaveLength(1)
 h.tool('b','failed')
 expect(h.toAgent).toHaveLength(1)
 h.tool('new','completed')
 expect(h.toAgent.slice(1)).toEqual([cancel()])
 await h.gateway.fromAgent(cancelError)
 expect(h.toClient.slice(-3)).toEqual([endTurn(),result('first'),result('second')])
})

test('queued siblings restart the default settle window after the last tool drains',async()=>{
 vi.useFakeTimers()
 const h=await setup()
 await h.prompt()
 h.tool('list','running')
 await h.gateway.fromClient(steer(2))
 h.tool('list','completed')
 vi.advanceTimersByTime(30)
 await h.gateway.fromClient(steer(3))
 expect(h.toAgent).toHaveLength(1)
 vi.advanceTimersByTime(20)
 h.tool('read1',undefined,'tool_call')
 vi.advanceTimersByTime(100)
 expect(h.toAgent).toHaveLength(1)
 h.tool('read1','completed')
 vi.advanceTimersByTime(50)
 h.tool('read2','in_progress')
 h.tool('read2','completed')
 vi.advanceTimersByTime(74)
 expect(h.toAgent).toHaveLength(1)
 vi.advanceTimersByTime(1)
 expect(h.toAgent.slice(1)).toEqual([cancel()])
 await h.gateway.fromAgent(wire({id:1,result:{stopReason:'canceled',_meta:{keep:true}}}))
 expect(h.toClient.slice(-3)).toEqual([{...endTurn(),result:{stopReason:'end_turn',_meta:{keep:true}}},result(2),result(3)])
})

test('agent messages and thoughts end the settle window immediately',async()=>{
 vi.useFakeTimers()
 for(const sessionUpdate of ['agent_message_chunk','agent_thought_chunk']){
  const h=await setup()
  await h.prompt()
  h.tool('a','running')
  await h.gateway.fromClient(steer(2))
  h.tool('a','completed')
  expect(h.toAgent).toHaveLength(1)
  const frame=wire({method:'session/update',params:{sessionId:'s',update:{sessionUpdate}}})
  await h.gateway.fromAgent(frame)
  expect(h.toClient.at(-1)).toBe(frame)
  expect(h.toAgent.slice(1)).toEqual([cancel()])
  vi.advanceTimersByTime(100)
  expect(h.toAgent.slice(1)).toEqual([cancel()])
 }
})

test('natural completion clears tools and stale updates cannot cancel a subsequent turn',async()=>{
 const h=await setup()
 await h.prompt()
 h.tool('a','in_progress')
 await h.gateway.fromClient(steer(2))
 const done=end(1,'end_turn')
 await h.gateway.fromAgent(done)
 expect(h.toClient.slice(-2)).toEqual([done,result(2)])
 await h.prompt(3)
 h.tool('a','completed')
 expect(h.toAgent).toHaveLength(2)
 await h.gateway.fromClient(steer(4))
 expect(h.toAgent.at(-1)).toEqual(cancel())
})

test('Stop consumes all pending steers without Tern replaying them and isolates other sessions',async()=>{
 const h=await setup('devin',{},{batchSettleMs:0})
 await h.prompt()
 await h.prompt('1','other')
 h.tool('shared','in_progress')
 h.tool('shared','running','tool_call',undefined,'other')
 await h.gateway.fromClient(steer(2))
 await h.gateway.fromClient(steer(3))
 await h.gateway.fromClient(steer(4,'other'))
 await h.gateway.fromAgent(wire(cancel()))
 expect(h.toClient.at(-1)).toBe(wire(cancel()))
 const stop=wire(cancel())
 await h.gateway.fromClient(stop)
 expect(h.toAgent.slice(2)).toEqual([stop])
 expect(h.toClient.slice(-2)).toEqual([result(2,'injected'),result(3,'injected')])
 h.tool('shared','completed')
 await h.gateway.fromAgent(end())
 expect(h.toAgent.slice(2)).toEqual([stop])
 expect(h.toClient.at(-1)).toBe(end())
 h.tool('shared','completed','tool_call_update',undefined,'other')
 expect(h.toAgent.slice(2)).toEqual([stop,cancel('other')])
 await h.gateway.fromAgent(end('1'))
 expect(h.toClient.slice(-2)).toEqual([endTurn('1'),result(4)])
})

test('Stop, prompt completion and replacement disarm the settle timer',async()=>{
 vi.useFakeTimers()
 for(const action of ['stop','complete','replace']){
  const h=await setup()
  await h.prompt()
  h.tool('a','running')
  await h.gateway.fromClient(steer(2))
  h.tool('a','completed')
  expect(h.toAgent).toHaveLength(1)
  if(action==='stop')await h.gateway.fromClient(wire(cancel()))
  else if(action==='complete')await h.gateway.fromAgent(end())
  else await h.prompt(3)
  vi.advanceTimersByTime(100)
  expect(h.toAgent).toHaveLength(action==='complete'?1:2)
  if(action==='stop'){
   expect(h.toAgent.at(-1)).toBe(wire(cancel()))
   await h.gateway.fromAgent(end())
   expect(h.toClient.slice(2)).toEqual([result(2,'injected'),end()])
  }else if(action==='complete')expect(h.toClient.slice(2)).toEqual([end(),result(2)])
  else expect(h.toClient.slice(2)).toEqual([result(2,'failed')])
 }
})

test('Stop during cancel grace preserves interrupts without replay or a second cancel',async()=>{
 vi.useFakeTimers()
 for(const response of [end(),cancelError]){
  const h=await setup('devin',{},{cancelGraceMs:5})
  await h.prompt()
  await h.gateway.fromClient(steer(2))
  await h.gateway.fromClient(wire(cancel()))
  expect(h.toAgent.slice(1)).toEqual([cancel()])
  expect(h.toClient).toEqual([result(2,'injected')])
  vi.advanceTimersByTime(25)
  await h.gateway.fromAgent(response)
  expect(h.toClient).toEqual([result(2,'injected'),response])
 }
})

test('cancel grace begins only at the boundary and late responses never settle twice',async()=>{
 vi.useFakeTimers()
 const h=await setup('devin',{},{cancelGraceMs:5,batchSettleMs:20})
 await h.prompt()
 h.tool('a','running')
 await h.gateway.fromClient(steer(2))
 vi.advanceTimersByTime(25)
 expect(h.toClient).toHaveLength(1)
 h.tool('a','completed')
 vi.advanceTimersByTime(19)
 expect(h.toAgent).toHaveLength(1)
 vi.advanceTimersByTime(5)
 expect(h.toAgent.slice(1)).toEqual([cancel()])
 expect(h.toClient).toHaveLength(2)
 vi.advanceTimersByTime(1)
 expect(h.toClient.slice(2)).toEqual([result(2,'failed')])
 await h.gateway.fromClient(steer(3))
 expect(h.toAgent.slice(1)).toEqual([cancel()])
 await h.prompt('1')
 await h.gateway.fromAgent(end())
 await h.gateway.fromClient(steer(4))
 expect(h.toAgent.at(-1)).toEqual(cancel())
 await h.gateway.fromAgent(end('1'))
 expect(h.toClient.slice(2)).toEqual([result(2,'failed'),result(3,'failed'),end(),endTurn('1'),result(4)])
})

test('gateway close discards settle and cancel timers without late writes',async()=>{
 vi.useFakeTimers()
 const h=await setup('devin',{},{cancelGraceMs:5})
 await h.prompt()
 await h.prompt(2,'other')
 h.tool('a','pending')
 await h.gateway.fromClient(steer(3))
 await h.gateway.fromClient(steer(4,'other'))
 h.tool('a','completed')
 h.gateway.close()
 h.gateway.close()
 vi.advanceTimersByTime(100)
 expect(h.toAgent.slice(2)).toEqual([cancel('other')])
 expect(h.toClient).toHaveLength(2)
 expect(h.gateway.router.pending.toAgent.size).toBe(0)
})

test('configureCustomSteeringBridge wraps custom agents while any gateway feature is enabled and restores TERN_CONFIG_DIR',()=>{
 const base=mkdtempSync(join(tmpdir(),'orch-custom-cfg-'))
 tempDirs.push(base)
 const settingsPath=join(base,'settings.json')
 writeFileSync(settingsPath,JSON.stringify({
  theme:'dark',
  agents:{
   mcp:[{name:'tern-orchestration',command:'bun'}],
   custom:[
    {id:'devin',name:'Devin',command:'/bin/devin',args:['acp'],env:{KEEP:'1'}},
    {id:'zcode',name:'ZCode',command:'/bin/zcode',args:[]},
   ],
  },
 }))
 const env:NodeJS.ProcessEnv={TERN_CONFIG_DIR:base}
 const disabled={...env,TERN_ORCH_VISUALS:'0',TERN_ORCH_STEERING_BRIDGE:'0',TERN_ORCH_AUTO_APPROVE_MCP:'0',TERN_ORCH_REMEMBER_MODE:'0'}
 for(const agent of ['zcode','devin'])expect(configureCustomSteeringBridge(disabled,agent,{settingsPath})).toBeUndefined()
 const configs:NodeJS.ProcessEnv[]=[{...env},{...disabled,TERN_ORCH_STEERING_BRIDGE:'1'},{...disabled,TERN_ORCH_AUTO_APPROVE_MCP:'1'},{...disabled,TERN_ORCH_REMEMBER_MODE:'1'}]
 for(const config of configs){
  const cleanup=configureCustomSteeringBridge(config,'zcode',{settingsPath})
  try{
   expect(cleanup).toBeDefined()
   const wrapped=JSON.parse(readFileSync(join(config.TERN_CONFIG_DIR!,'settings.json'),'utf8'))
   expect(wrapped.agents.custom[1].args).toContain('visual-bridge')
  }finally{cleanup?.()}
 }
 expect(env.TERN_CONFIG_DIR).toBe(base)

 const cleanup=configureCustomSteeringBridge(env,'devin',{settingsPath,bunExe:'/bin/bun',cliPath:'/src/cli.ts'})
 expect(cleanup).toBeDefined()
 const bridgedDir=env.TERN_CONFIG_DIR!
 expect(bridgedDir).not.toBe(base)
 expect(env.TERN_ORCH_REAL_CONFIG_DIR).toBe(base)
 const rewritten=JSON.parse(readFileSync(join(bridgedDir,'settings.json'),'utf8'))
 expect(rewritten.theme).toBe('dark')
 expect(rewritten.agents.mcp).toEqual([{name:'tern-orchestration',command:'bun'}])
 expect(rewritten.agents.custom[0]).toEqual({
  id:'devin',name:'Devin',command:'/bin/bun',
  args:['run','/src/cli.ts','visual-bridge','devin','--','/bin/devin','acp'],
  env:{KEEP:'1'},
 })
 expect(rewritten.agents.custom[1]).toEqual({id:'zcode',name:'ZCode',command:'/bin/zcode',args:[]})
 expect(configureCustomSteeringBridge({...env},'devin',{settingsPath:join(bridgedDir,'settings.json')})).toBeUndefined()

 restoreTernConfigDir(env)
 expect(env.TERN_CONFIG_DIR).toBe(base)
 expect(env.TERN_ORCH_REAL_CONFIG_DIR).toBeUndefined()

 const cleanEnv:NodeJS.ProcessEnv={}
 const cleanup2=configureCustomSteeringBridge(cleanEnv,'devin',{settingsPath,bunExe:'/bin/bun',cliPath:'/src/cli.ts'})
 expect(cleanup2).toBeDefined()
 expect(cleanEnv.TERN_ORCH_CLEAR_CONFIG_DIR).toBe('1')
 restoreTernConfigDir(cleanEnv)
 expect(cleanEnv.TERN_CONFIG_DIR).toBeUndefined()
 expect(cleanEnv.TERN_ORCH_CLEAR_CONFIG_DIR).toBeUndefined()

 cleanup!();cleanup!();cleanup2!()
 expect(existsSync(bridgedDir)).toBe(false)
})

test('cli visual-bridge keeps steering active when visuals are disabled and restores TERN_CONFIG_DIR for the adapter',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'orch-cli-steer-'))
 tempDirs.push(dir)
 const adapter=join(dir,'adapter.ts')
 writeFileSync(adapter,`
import {createInterface} from 'node:readline'
const send=(m:object)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\\n')
for await(const line of createInterface({input:process.stdin})){
 const {id,method}=JSON.parse(line)
 if(method==='initialize')send({id,result:{protocolVersion:1,_meta:{cfg:process.env.TERN_CONFIG_DIR??null}}})
}
`)
 const cli=join(import.meta.dir,'..','src','cli.ts')
 const proc=Bun.spawn([process.execPath,'run',cli,'visual-bridge','devin','--',process.execPath,adapter],{
  stdin:'pipe',stdout:'pipe',stderr:'pipe',
  env:{...process.env,TERN_ORCH_CONNECTION:'conn-1',TERN_ORCH_VISUALS:'0',TERN_CONFIG_DIR:dir,TERN_ORCH_CLEAR_CONFIG_DIR:'1'},
 })
 try{
  proc.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize'})+'\n')
  proc.stdin.flush()
  const reader=proc.stdout.getReader()
  const decoder=new TextDecoder()
  let buf=''
  while(!buf.includes('\n')){
   const chunk=await reader.read()
   if(chunk.done)break
   buf+=decoder.decode(chunk.value,{stream:true})
  }
  reader.releaseLock()
  const init=JSON.parse(buf.split('\n')[0])
  expect(init.result._meta.steering).toEqual({supported:true})
  expect(init.result._meta.cfg).toBeNull()
 }finally{
  proc.stdin.end()
  await proc.exited
 }
})
