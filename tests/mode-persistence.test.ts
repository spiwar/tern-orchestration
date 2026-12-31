import {afterEach,beforeEach,expect,test} from 'bun:test'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join,resolve} from 'node:path'
import {AcpClient} from '../src/acp-client'
import {AcpGateway,type AcpMessage} from '../src/acp-gateway'
import {isTransientMode,liveModeMiddleware,modePersistenceMiddleware,resolveDesiredMode} from '../src/mode-persistence'
import {foregroundJobs} from '../src/background-jobs'
import {apc,TspProxy} from '../src/tsp-proxy'

let dir:string,storePath:string
const envKeys=['TERN_ORCH_DEFAULT_MODE','TERN_ORCH_EXPLICIT_MODE','TERN_ORCH_REMEMBER_MODE']
const previous=new Map<string,string|undefined>()
beforeEach(()=>{
 dir=mkdtempSync(join(tmpdir(),'orch-modes-'))
 storePath=join(dir,'last-modes.json')
 for(const key of envKeys){
  previous.set(key,process.env[key])
  delete process.env[key]
 }
})
afterEach(()=>{
 for(const [key,value] of previous){
  if(value===undefined)delete process.env[key]
  else process.env[key]=value
 }
 rmSync(dir,{force:true,recursive:true,maxRetries:5})
})
const read=()=>JSON.parse(readFileSync(storePath,'utf8'))
const seed=(data:object)=>writeFileSync(storePath,JSON.stringify(data))
const uri='https://agentclientprotocol.com/protocol/v1/session-modes#'
const config=(...ids:string[])=>({
 sessionId:'s',modes:{currentModeId:ids[0],availableModes:ids.map(id=>({id}))},
 configOptions:[{id:'mode',currentValue:ids[0],options:ids.map(value=>({value}))},{id:'model',currentValue:'keep'}],
})

function harness(agent:string,opts:Parameters<typeof modePersistenceMiddleware>[1]={},response:AcpMessage={result:{}}){
 const client:any[]=[],internal:AcpMessage[]=[]
 const gateway=new AcpGateway({
  middleware:[modePersistenceMiddleware(agent,{storePath,...opts})],
  sendToClient:value=>client.push(typeof value==='string'?JSON.parse(value):value),
  sendToAgent:value=>{
   if(typeof value==='string'||Buffer.isBuffer(value))return
   internal.push(value)
   expect(client).toHaveLength(0)
   void gateway.fromAgent(JSON.stringify({id:value.id,...response}))
  },
 })
 const exchange=async(method:string,params:object={},result:object={},error?:object)=>{
  await gateway.fromClient(JSON.stringify({id:1,method,params:{sessionId:'s',...params}}))
  await gateway.fromAgent(JSON.stringify({id:1,...(error?{error}:{result})}))
  return client.at(-1)
 }
 return {client,internal,exchange}
}

test('live modes follow the selected ACP session independently of saved defaults',async()=>{
 const env:NodeJS.ProcessEnv={}
 const received:(string|undefined)[]=[]
 const relay=foregroundJobs(env,()=>{},{mcpRelay:false,onMode:mode=>received.push(mode)})
 const gateway=new AcpGateway({middleware:[modePersistenceMiddleware('agy',{enabled:false}),liveModeMiddleware(env.TERN_ORCH_JOB_SINK!)],sendToAgent(){},sendToClient(){}})
 const update=(sessionId:string,update:object)=>gateway.fromAgent(JSON.stringify({method:'session/update',params:{sessionId,update}}))
 try{
  await gateway.fromClient(JSON.stringify({id:1,method:'session/new',params:{}}))
  await gateway.fromAgent(JSON.stringify({id:1,result:config('auto','default')}))
  expect(received).toEqual([])
  relay.select('s')
  await gateway.fromClient(JSON.stringify({id:2,method:'session/set_mode',params:{sessionId:'s',modeId:'default'}}))
  await gateway.fromAgent(JSON.stringify({id:2,error:{code:-32602,message:'rejected'}}))
  expect(received).toEqual(['auto'])
  await update('s',{sessionUpdate:'current_mode_update',currentModeId:'plan'})
  await update('s',{sessionUpdate:'config_option_update',configOptions:[{id:'mode',currentValue:'default'}]})
  relay.select('other')
  await update('s',{sessionUpdate:'current_mode_update',currentModeId:'auto'})
  expect(received).toEqual(['auto','plan','default',undefined])
  await gateway.fromClient(JSON.stringify({id:3,method:'session/set_mode',params:{sessionId:'other',modeId:'auto'}}))
  await gateway.fromAgent(JSON.stringify({id:3,result:{}}))
  expect(received.at(-1)).toBe('auto')
 }finally{relay.close()}
})

test.each([
 ['codex',uri+'agent','auto'],['claude','acceptEdits','accept-edits'],['devin','smart','auto'],
 ['zcode','guarded','auto'],['vibe','smart-approve','auto'],['vibe','auto-approve','full-access'],
 ['custom',uri+'Smart_Approve','auto'],['custom','mystery','ask'],
] as const)('%s coordinator uses live %s over stale dock text and falls back without a reported mode',async(agent,id,expected)=>{
 const proxy=new TspProxy({workers:()=>[],action(){}},()=>{},undefined,agent)
 const child:NodeJS.ProcessEnv={}
 const relay=foregroundJobs(child,()=>{},{mcpRelay:false,onMode:mode=>proxy.setLiveMode(mode)})
 const gateway=new AcpGateway({middleware:[liveModeMiddleware(child.TERN_ORCH_JOB_SINK)],sendToAgent(){},sendToClient(){}})
 try{
  const sessionId='s'
  await gateway.fromClient(JSON.stringify({id:1,method:'session/resume',params:{sessionId}}))
  await gateway.fromAgent(JSON.stringify({id:1,result:{configOptions:[{category:'mode',id:'approvalPolicy',currentValue:id}]}}))
  relay.select(sessionId)
  proxy.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[['add','dock','acp',null,{id:'dock',k:'col',c:[
   {id:'pill',k:'text',p:{role:'omp.composer.mode',text:'Full access'}},
  ]}]]})))
  expect(proxy.coordinatorMode).toBe(expected)
  await gateway.fromClient(JSON.stringify({id:2,method:'session/set_config_option',params:{sessionId,configId:'approvalPolicy',value:'ask'}}))
  await gateway.fromAgent(JSON.stringify({id:2,result:{}}))
  expect(proxy.coordinatorMode).toBe('ask')
  await gateway.fromAgent(JSON.stringify({method:'session/update',params:{sessionId,update:{sessionUpdate:'config_option_update',configOptions:[{id:'approvalPolicy',currentValue:id}]}}}))
  expect(proxy.coordinatorMode).toBe(expected)
  relay.select('other')
  expect(proxy.coordinatorMode).toBe('ask')
  proxy.output(Buffer.from(apc('f',{sf:'acp',s:2,ops:[['set','pill',{text:agent==='vibe'?'Read-only':'Plan'}]]})))
  expect(proxy.coordinatorMode).toBe('read-only')
 }finally{relay.close()}
})

test('only successful client mode selections persist by canonical provider and Plan is transient',async()=>{
 writeFileSync(storePath,'broken')
 const h=harness('devin-acp')
 await h.exchange('session/set_mode',{modeId:'smart'})
 expect(read()).toEqual({devin:'smart'})
 for(const modeId of ['plan',uri+'plan']){
  expect(isTransientMode(modeId)).toBe(true)
  await h.exchange('session/set_mode',{modeId})
 }
 await h.exchange('session/set_config_option',{configId:'model',value:'other'})
 await h.exchange('session/set_mode',{modeId:'bypass'},{},{code:-32602})
 await harness('agy').exchange('session/set_config_option',{configId:'mode',value:'auto'})
 expect(read()).toEqual({devin:'smart',agy:'auto'})
 expect(readdirSync(dir)).toEqual(['last-modes.json'])
 const bad=harness('agy',{storePath:join(storePath,'invalid')})
 expect(await bad.exchange('session/set_mode',{modeId:'auto'})).toEqual({id:1,result:{}})
})

test('saved modes prefer exact then normalized advertised IDs and never return missing modes',()=>{
 expect(resolveDesiredMode('codex',[uri+'agent','agent'],{savedMode:'agent'})).toBe('agent')
 expect(resolveDesiredMode('codex',[uri+'agent'],{savedMode:'AGENT'})).toBe(uri+'agent')
 expect(resolveDesiredMode('codex',['agent'],{savedMode:uri+'agent'})).toBe('agent')
 expect(resolveDesiredMode('devin',['smart','ask'],{defaultMode:'smart'})).toBe('smart')
 expect(resolveDesiredMode('devin',['ask'],{savedMode:'missing',defaultMode:'auto'})).toBeUndefined()
 expect(resolveDesiredMode('copilot',['copilot:ask','copilot:auto','copilot:full-access'],{defaultMode:'auto'})).toBe('copilot:auto')
})

test.each([['devin','smart'],['agy','auto'],['claude','auto'],['codex','agent'],['zcode','guarded']])('%s restores saved %s or falls back to the mapped default on a fresh session',async(agent,desired)=>{
 const result=config('initial',desired)
 for(const saved of [desired,'unavailable']){
  seed({[agent]:saved})
  process.env.TERN_ORCH_DEFAULT_MODE=saved===desired?'initial':'auto'
  const h=harness(agent)
  const opened=await h.exchange('session/new',{},result)
  expect(h.internal).toMatchObject([{method:'session/set_mode',params:{sessionId:'s',modeId:desired}}])
  expect(h.client).toHaveLength(1)
  expect(opened.result.modes.currentModeId).toBe(desired)
  expect(opened.result.configOptions.map((o:any)=>o.currentValue)).toEqual([desired,'keep'])
  expect(read()[agent]).toBe(saved)
 }
})

test('config-only sessions restore from grouped choices and rejected RPCs preserve the exact result',async()=>{
 seed({devin:'smart'})
 const result={sessionId:'s',configOptions:[{id:'mode',currentValue:'ask',options:[{options:[{value:'smart'}]}]}]}
 const opened=await harness('devin').exchange('session/new',{},result)
 expect(opened.result.configOptions[0].currentValue).toBe('smart')
 const failed=harness('devin',{},{error:{code:-32602}})
 expect(await failed.exchange('session/new',{},result)).toEqual({id:1,result})
 expect(failed.internal).toHaveLength(1)
})

test.each(['mistral','custom-client'])('%s applies Auto via the advertised config ID and exact native value',async agent=>{
 const desired=uri+'Smart_Approve'
 const result={sessionId:'s',configOptions:[{id:'approvalPolicy',category:'mode',currentValue:'ask',options:['ask','auto-approve',desired].map(value=>({value}))}]}
 const h=harness(agent,{defaultMode:'auto'})
 const opened=await h.exchange('session/new',{},result)
 expect(h.internal).toMatchObject([{method:'session/set_config_option',params:{sessionId:'s',configId:'approvalPolicy',value:desired}}])
 expect(opened.result.configOptions[0].currentValue).toBe(desired)
 const mismatch=harness(agent,{defaultMode:'auto'},{result})
 expect(await mismatch.exchange('session/new',{},result)).toEqual({id:1,result})
 await mismatch.exchange('session/set_config_option',{configId:'approvalPolicy',value:desired},result)
 expect(existsSync(storePath)).toBe(false)
 await h.exchange('session/set_config_option',{configId:'approvalPolicy',value:desired},opened.result)
 expect(read()).toEqual({[agent==='mistral'?'vibe':agent]:desired})
})

test('an explicit legacy mode mismatch does not change the displayed or saved mode',async()=>{
 const result=config('ask','smart')
 const h=harness('custom-client',{defaultMode:'auto'},{result:{modes:{currentModeId:'ask'}}})
 expect(await h.exchange('session/new',{},result)).toEqual({id:1,result})
 await h.exchange('session/set_mode',{modeId:'smart'},result)
 expect(existsSync(storePath)).toBe(false)
})

test('Vibe and custom Auto never fall back to unrestricted options',()=>{
 for(const agent of ['vibe','custom-client']){
  expect(resolveDesiredMode(agent,['auto-approve','yolo','full-access'],{defaultMode:'auto'})).toBeUndefined()
 }
})

test('Vibe ignores read-only defaults without overriding saved modes or custom IDs',()=>{
 const ids=['ask','read-only','custom']
 expect(resolveDesiredMode('vibe',ids,{defaultMode:'read-only'})).toBeUndefined()
 expect(resolveDesiredMode('mistral',ids,{defaultMode:'read-only',savedMode:'missing'})).toBeUndefined()
 expect(resolveDesiredMode('vibe',ids,{defaultMode:'read-only',savedMode:'ask'})).toBe('ask')
 expect(resolveDesiredMode('vibe',ids,{defaultMode:'custom'})).toBe('custom')
})

test('resume, load, fork, explicit mode, stale or current mode do not trigger an RPC',async()=>{
 seed({devin:'smart'})
 const result=config('ask','smart')
 const h=harness('devin')
 for(const method of ['session/resume','session/load','session/fork'])expect(await h.exchange(method,{},result)).toEqual({id:1,result})
 await h.exchange('session/new',{},config('ask'))
 await h.exchange('session/new',{},config('smart'))
 expect(h.internal).toEqual([])
 process.env.TERN_ORCH_EXPLICIT_MODE='1'
 const explicit=harness('devin')
 expect(await explicit.exchange('session/new',{},result)).toEqual({id:1,result})
 expect(explicit.internal).toEqual([])
 await explicit.exchange('session/set_mode',{modeId:'ask'})
 expect(read()).toEqual({devin:'ask'})
})

test('remember-mode opt-out disables reads, default application and writes',async()=>{
 process.env.TERN_ORCH_REMEMBER_MODE='0'
 process.env.TERN_ORCH_DEFAULT_MODE='auto'
 const h=harness('devin')
 await h.exchange('session/new',{},config('ask','smart'))
 await h.exchange('session/set_mode',{modeId:'smart'})
 expect(h.internal).toEqual([])
 expect(existsSync(storePath)).toBe(false)
})

test('Copilot uses allow_all for advertised permission IDs and records direct permission changes',async()=>{
 seed({copilot:'copilot:auto'})
 const result=config('copilot:ask','copilot:auto','copilot:full-access')
 const h=harness('copilot')
 const opened=await h.exchange('session/new',{},{...result,configOptions:[...result.configOptions,{id:'allow_all',currentValue:'off'}]})
 expect(h.internal).toMatchObject([{method:'session/set_config_option',params:{sessionId:'s',configId:'allow_all',value:'auto'}}])
 expect(opened.result.modes.currentModeId).toBe('copilot:auto')
 expect(opened.result.configOptions[0].currentValue).toBe('copilot:auto')
 await h.exchange('session/set_config_option',{configId:'allow_all',value:'on'})
 expect(read()).toEqual({copilot:'copilot:full-access'})
})

test('visual-launch restores Codex and approves MCP calls with visuals and steering disabled',async()=>{
 const adapter=join(dir,'node_modules','@agentclientprotocol','codex-acp','dist','index.js')
 mkdirSync(dirname(adapter),{recursive:true})
 writeFileSync(adapter,`
 const send=message=>console.log(JSON.stringify({jsonrpc:'2.0',...message}))
 let pending
 require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params,result}=JSON.parse(line)
  if(method==='session/new')send({id,result:${JSON.stringify(config('read-only','agent'))}})
  else if(method==='session/set_mode'&&params.modeId==='agent')send({id,result:{}})
  else if(method==='session/prompt'){
   pending=id
   send({id:'perm',method:'session/request_permission',params:{
    sessionId:'s',toolCall:{title:'tern-orchestration: list_agents'},options:[{optionId:'allow_once'}],
   }})
  }else if(id==='perm')send({id:pending,result})
 })
 `)
 const client=new AcpClient([process.execPath,'run','src/cli.ts','visual-launch','--',process.execPath,adapter],process.cwd(),{
  TERN_ORCH_VISUAL_AGENT:'codex',TERN_ORCH_CONNECTION:'test',TERN_ORCH_BROKER:join(dir,'broker.json'),
  TERN_ORCH_VISUALS:'0',TERN_ORCH_STEERING_BRIDGE:'0',TERN_ORCH_AUTO_APPROVE_MCP:'1',TERN_ORCH_DEFAULT_MODE:'auto',
 })
 try{
  const opened=await client.request('session/new',{},{timeoutMs:3000})
  expect(opened.modes.currentModeId).toBe('agent')
  const prompt=await client.request('session/prompt',{sessionId:'s'},{timeoutMs:3000})
  expect(prompt.outcome).toEqual({outcome:'selected',optionId:'allow_once'})
 }finally{
  const sink=client.proc.stdin
  if(sink&&typeof sink!=='number')await sink.end()
  await client.proc.exited
 }
},10000)

test('Copilot stdio restores allow_all before displaying the pill and saves confirmed synthetic choices',async()=>{
 const fixture=resolve('tests/helpers/copilot-bridge-acp.ts')
 for(const [desired,value] of [['copilot:auto','auto'],['copilot:full-access','on'],['copilot:ask','off']]){
  const client=new AcpClient([process.execPath,'run','src/cli.ts','copilot-acp-bridge','--',process.execPath,fixture],process.cwd(),{
   TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_ORCH_DEFAULT_MODE:'auto',TERN_ORCH_VISUALS:'0',
  })
  try{
   const opened=await client.request('session/new',{},{timeoutMs:3000})
   expect(opened.modes.availableModes.map((mode:any)=>mode.id)).toEqual(['copilot:ask','copilot:auto','copilot:full-access'])
   expect(opened.modes.currentModeId).toBe(desired)
   expect(opened.configOptions[0].currentValue).toBe(desired)
   expect((await client.request('test/calls')).values).toEqual(value==='off'?[]:[value])
   const sessionId=opened.sessionId
   if(value==='auto')await client.request('session/set_mode',{sessionId,modeId:'copilot:full-access'})
   else await client.request('session/set_config_option',{sessionId,configId:'mode',value:'copilot:ask'})
   expect(read()).toEqual({copilot:value==='auto'?'copilot:full-access':'copilot:ask'})
  }finally{
   const sink=client.proc.stdin
   if(sink&&typeof sink!=='number')await sink.end()
   await client.proc.exited
  }
 }
},15000)
