import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {PassThrough} from 'node:stream'
import {fileURLToPath} from 'node:url'
import {AcpClient} from '../src/acp-client'
import {foregroundJobs} from '../src/background-jobs'
import {TspProxy} from '../src/tsp-proxy'
import {AcpGateway,type AcpFrame,type AcpMessage,type AcpMiddleware} from '../src/acp-gateway'
import {copilotModeMiddleware,runCopilotAcpBridge,transformCopilotNotification,transformCopilotResponse,translateCopilotModeRequest} from '../src/copilot-acp-bridge'
import {mcpMiddleware,visualMiddleware} from '../src/visual-bridge'
import {visualGuidance} from '../src/visual-guidance'

const agent='https://agentclientprotocol.com/protocol/session-modes#agent'
const plan='https://agentclientprotocol.com/protocol/session-modes#plan'
const autopilot='https://agentclientprotocol.com/protocol/session-modes#autopilot'
const realModes=[{id:agent,name:'Agent'},{id:plan,name:'Plan'},{id:autopilot,name:'Autopilot'}]
const model={id:'model',category:'model',currentValue:'original',options:[{value:'original'}]}
const permission=(value:string)=>({id:'allow_all',category:'permissions',currentValue:value,options:['off','auto','on'].map(value=>({value}))})
const config=(value='off')=>({
 modes:{currentModeId:agent,availableModes:realModes},
 configOptions:[{id:'mode',category:'mode',currentValue:agent,options:realModes.map(({id,name})=>({value:id,name}))},model,permission(value)],
})
const choices=[{id:'copilot:ask',name:'Ask for approval'},{id:'copilot:auto',name:'Auto'},{id:'copilot:full-access',name:'Full access'}]
const notification=(update:object)=>({jsonrpc:'2.0',method:'session/update',params:{sessionId:'test-session',update}})

test('session/new and session/load expose the same three approval choices and preserve the model option',()=>{
 for(const [response,id] of [[{sessionId:'test-session',...config()},'copilot:ask'],[config('auto'),'copilot:auto'],[config('on'),'copilot:full-access']] as const){
  const {result}=transformCopilotResponse(response)
  expect(result.modes).toMatchObject({currentModeId:id,availableModes:choices})
  expect(result.modes.availableModes).toHaveLength(3)
  expect(result.configOptions).toEqual([
   expect.objectContaining({id:'mode',currentValue:id,options:choices.map(({id,name})=>({value:id,name}))}),model,
  ])
 }
})

test('ACP notifications merge partial options and report the unified approval choice',()=>{
 const {state}=transformCopilotResponse(config())
 const result=transformCopilotNotification(notification({sessionUpdate:'config_option_update',configOptions:[{id:'allow_all',currentValue:'auto'}]}),state)
 expect(result.message.params.update.configOptions[0]).toMatchObject({id:'mode',currentValue:'copilot:auto'})
 expect(result.message.params.update.configOptions[1]).toEqual(model)
 const mode=transformCopilotNotification(notification({sessionUpdate:'current_mode_update',currentModeId:agent}),result.state)
 expect(mode.message.params.update.currentModeId).toBe('copilot:auto')
 const chunk=notification({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'A message'}})
 expect(transformCopilotNotification(chunk,state).message).toBe(chunk)
})

test('unsupported Copilot sessions and ordinary requests pass through untouched',()=>{
 const response=config()
 for(const options of [response.configOptions.slice(0,-1),[...response.configOptions.slice(0,-1),{...permission('off'),options:[{value:'off'},{value:'on'}]}]]){
  const raw={...response,configOptions:options}
  const {state,result}=transformCopilotResponse(raw)
  expect(result).toBe(raw)
  const update=notification({sessionUpdate:'current_mode_update',currentModeId:plan})
  expect(transformCopilotNotification(update,state).message).toBe(update)
  expect(translateCopilotModeRequest({method:'session/set_mode',params:{sessionId:'test-session',modeId:'copilot:ask'}},state)).toBeUndefined()
 }
 const {state}=transformCopilotResponse(response)
 expect(translateCopilotModeRequest({method:'session/set_config_option',params:{sessionId:'test-session',configId:'model',value:'other'}},state)).toBeUndefined()
})

test.each([['copilot:ask','off'],['copilot:auto','auto'],['copilot:full-access','on']])('%s keeps Agent mode and selects %s', (value,permission)=>{
 const sessionId='test-session',response=config()
 for(const message of [
  {method:'session/set_mode',params:{sessionId,modeId:value}},
  {method:'session/set_config_option',params:{sessionId,configId:'mode',value}},
 ]){
  expect(translateCopilotModeRequest(message,transformCopilotResponse(response).state)).toEqual([
   {method:'session/set_config_option',params:{sessionId,configId:'mode',value:agent}},
   {method:'session/set_config_option',params:{sessionId,configId:'allow_all',value:permission}},
  ])
  expect(translateCopilotModeRequest(message,transformCopilotResponse({...response,configOptions:response.configOptions.slice(1)}).state)?.[0])
   .toEqual({method:'session/set_mode',params:{sessionId,modeId:agent}})
 }
})

test('stdio bridge preserves request IDs and serializes ACP mode selections',async()=>{
 const fixture=fileURLToPath(new URL('./helpers/copilot-bridge-acp.ts',import.meta.url))
 const env:NodeJS.ProcessEnv={TERN_ORCH_BROKER:join(makeTempDir(),'broker.json'),TERN_ORCH_DEFAULT_MODE:undefined,TERN_ORCH_REMEMBER_MODE:'0'}
 const seen:string[]=[]
 const proxy=new TspProxy({workers:()=>[],action(){},modeChanged:mode=>seen.push(mode)},()=>{},undefined,'copilot')
 const relay=foregroundJobs(env,()=>{},{mcpRelay:false,onMode:mode=>proxy.setLiveMode(mode)})
 const client=new AcpClient([process.execPath,'run','src/cli.ts','copilot-acp-bridge','--',process.execPath,fixture],process.cwd(),env)
 const updates:any[]=[]
 client.on('notification',message=>updates.push(message.params.update))
 try{
  const sessionId='test-session'
  const opened=await client.request('session/new')
  expect(opened.modes.currentModeId).toBe('copilot:ask')
  relay.select(opened.sessionId)
  const auto=client.request('session/set_config_option',{sessionId,configId:'mode',value:'copilot:auto'})
  const full=client.request('session/set_mode',{sessionId,modeId:'copilot:full-access'})
  expect((await auto).configOptions[0].currentValue).toBe('copilot:auto')
  expect((await full).configOptions.map((option:{id:string})=>option.id)).toEqual(['mode'])
  expect(updates.filter(update=>update.sessionUpdate==='current_mode_update').map(update=>update.currentModeId)).toEqual(['copilot:auto','copilot:full-access'])
  expect(updates.filter(update=>update.sessionUpdate==='config_option_update').map(update=>update.configOptions[0].currentValue)).toEqual(['copilot:auto','copilot:full-access'])
  const loaded=await client.request('session/load',{sessionId})
  expect(loaded.modes.currentModeId).toBe('copilot:full-access')
  expect(seen).toEqual(['ask','auto','full-access'])
  expect((await client.request('test/calls')).values).toEqual([agent,'auto',agent,'on'])
  await client.request('session/set_config_option',{sessionId,configId:'allow_all',value:'off'})
  expect(proxy.coordinatorMode).toBe('ask')
 }finally{
  relay.close()
  const sink=client.proc.stdin
  if(sink&&typeof sink!=='number')await sink.end()
  await client.proc.exited
 }
},8000)

const tempDirs:string[]=[]
function makeTempDir(){
 const dir=mkdtempSync(join(tmpdir(),'orch-copilot-'))
 tempDirs.push(dir)
 return dir
}
afterEach(()=>{
 for(const dir of tempDirs.splice(0).reverse())rmSync(dir,{recursive:true,force:true})
})

const decode=(value:AcpMessage|AcpFrame)=>typeof value==='string'||Buffer.isBuffer(value)?JSON.parse(String(value)):value
function gatewayHarness(middleware:AcpMiddleware[]){
 const agent:AcpMessage[]=[],client:AcpMessage[]=[]
 const gateway=new AcpGateway({
  middleware,
  sendToAgent:value=>agent.push(decode(value)),
  sendToClient:value=>client.push(decode(value)),
 })
 return {
  gateway,agent,client,
  fromClient:(message:AcpMessage)=>gateway.fromClient(JSON.stringify({jsonrpc:'2.0',...message})),
  fromAgent:(message:AcpMessage)=>gateway.fromAgent(JSON.stringify({jsonrpc:'2.0',...message})),
 }
}
const flush=()=>new Promise(resolve=>setTimeout(resolve,0))

test('copilotModeMiddleware preserves the 3-choice pill, hides extra modes, and keeps raw gateway facts',async()=>{
 const h=gatewayHarness([copilotModeMiddleware()])
 await h.fromClient({id:1,method:'session/new',params:{cwd:'.'}})
 await h.fromAgent({id:1,result:{sessionId:'s1',...config('off')}})
 expect(h.client[0].result.modes.availableModes).toEqual(choices.map(({id,name})=>({id,name,description:name})))
 expect(h.client[0].result.modes.currentModeId).toBe('copilot:ask')
 expect(h.client[0].result.configOptions.map((o:{id:string})=>o.id)).toEqual(['mode','model'])
 expect(h.client[0].result.configOptions[0].options).toEqual(choices.map(({id,name})=>({value:id,name})))
 expect(h.gateway.facts.session('s1')).toMatchObject({currentModeId:agent,permissions:{allow_all:'off'}})
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'current_mode_update',currentModeId:autopilot}}})
 expect(h.client[1].params.update.currentModeId).toBe('copilot:ask')
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'config_option_update',configOptions:[{id:'allow_all',currentValue:'on'}]}}})
 expect(h.client[2].params.update.configOptions[0]).toMatchObject({id:'mode',currentValue:'copilot:full-access',options:choices.map(({id,name})=>({value:id,name}))})
})

test('mode-switch errors emit no synthetic config_option_update or current_mode_update on either step',async()=>{
 const h=gatewayHarness([copilotModeMiddleware()])
 await h.fromClient({id:1,method:'session/new',params:{cwd:'.'}})
 await h.fromAgent({id:1,result:{sessionId:'s1',...config('off')}})
 h.agent.length=0;h.client.length=0

 await h.fromClient({id:2,method:'session/set_mode',params:{sessionId:'s1',modeId:'copilot:auto'}})
 await flush()
 expect(h.agent).toHaveLength(1)
 expect(h.agent[0].params).toEqual({sessionId:'s1',configId:'mode',value:agent})
 await h.fromAgent({id:h.agent[0].id,error:{code:-32001,message:'step 1 rejected'}})
 await flush()
 expect(h.agent).toHaveLength(1)
 expect(h.client).toEqual([{jsonrpc:'2.0',id:2,error:{code:-32001,message:'step 1 rejected'}}])

 h.agent.length=0;h.client.length=0
 await h.fromClient({id:3,method:'session/set_config_option',params:{sessionId:'s1',configId:'mode',value:'copilot:full-access'}})
 await flush()
 expect(h.agent).toHaveLength(1)
 await h.fromAgent({method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'config_option_update',configOptions:[{id:'mode',currentValue:agent}]}}})
 await h.fromAgent({id:h.agent[0].id,result:{configOptions:config('off').configOptions}})
 await flush()
 expect(h.agent).toHaveLength(2)
 expect(h.agent[1].params).toEqual({sessionId:'s1',configId:'allow_all',value:'on'})
 await h.fromAgent({id:h.agent[1].id,error:{code:-32002,message:'step 2 rejected'}})
 await flush()
 expect(h.client).toEqual([{jsonrpc:'2.0',id:3,error:{code:-32002,message:'step 2 rejected'}}])

 h.agent.length=0;h.client.length=0
 await h.fromClient({id:4,method:'session/set_mode',params:{sessionId:'s1',modeId:'copilot:auto'}})
 await flush()
 await h.fromAgent({id:h.agent[0].id,result:{configOptions:config('off').configOptions}})
 await flush()
 await h.fromAgent({id:h.agent[1].id,result:{configOptions:config('auto').configOptions}})
 await flush()
 expect(h.client.filter(m=>m.method==='session/update').map(m=>m.params.update.sessionUpdate)).toEqual(['config_option_update','current_mode_update'])
 expect(h.client.at(-1)).toMatchObject({id:4,result:{modes:{currentModeId:'copilot:auto'}}})
})

test('EOF during an in-flight Copilot mode switch does not deadlock and emits no fake updates',async()=>{
 const dir=makeTempDir()
 const hangFixture=join(dir,'hang-mode.ts')
 writeFileSync(hangFixture,`
import {createInterface} from 'node:readline'
const sessionId='test-session'
const agent=${JSON.stringify(agent)}
const modes={currentModeId:agent,availableModes:[{id:agent,name:'Agent'},{id:${JSON.stringify(plan)},name:'Plan'}]}
const configOptions=[
 {id:'mode',category:'mode',currentValue:agent,options:[{value:agent,name:'Agent'},{value:${JSON.stringify(plan)},name:'Plan'}]},
 {id:'allow_all',category:'permissions',currentValue:'off',options:['off','auto','on'].map(value=>({value}))},
]
const send=(message:object)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...message})+'\\n')
const rl=createInterface({input:process.stdin})
rl.on('line',line=>{
 const {id,method}=JSON.parse(line)
 if(method==='session/new')send({id,result:{sessionId,modes,configOptions}})
 else if(method==='session/set_config_option')send({method:'test/step1_received',params:{id}})
})
if(process.env.IGNORE_EOF==='1')setInterval(()=>{},1000)
else rl.on('close',()=>process.exit(0))
`)

 for(const ignoreEof of ['0','1'] as const){
  const input=new PassThrough(),output=new PassThrough(),chunks:Buffer[]=[]
  const lines=()=>Buffer.concat(chunks).toString('utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line))
  const waitFor=(predicate:(m:any)=>boolean)=>new Promise<any>(resolve=>{
   const check=()=>{const hit=lines().find(predicate);if(hit){output.off('data',onData);resolve(hit)}}
   const onData=(chunk:Buffer)=>{chunks.push(chunk);check()}
   output.on('data',onData)
   check()
  })
  const run=runCopilotAcpBridge([process.execPath,hangFixture],{
   input,output,stderr:new PassThrough(),visuals:false,stdinEofKillMs:120,
   env:{IGNORE_EOF:ignoreEof,TERN_ORCH_REMEMBER_MODE:'0'},
  })
  const opened=waitFor(m=>m.id===1)
  input.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'session/new',params:{cwd:'.'}})+'\n')
  expect((await opened).result.modes.currentModeId).toBe('copilot:ask')

  const sawStep1=waitFor(m=>m.method==='test/step1_received')
  input.write(JSON.stringify({jsonrpc:'2.0',id:2,method:'session/set_mode',params:{sessionId:'test-session',modeId:'copilot:auto'}})+'\n')
  await sawStep1
  const started=Date.now()
  input.end()
  const code=await run
  expect(Date.now()-started).toBeLessThan(process.platform==='win32'?10000:5000)
  if(ignoreEof==='0')expect(code).toBe(0)
  else expect(code).not.toBe(0)
  expect(lines().filter(m=>m.method==='session/update')).toEqual([])
 }
},20000)

test('composed visualMiddleware + copilotModeMiddleware handles systemPrompt retry and 3-choice pill together',async()=>{
 const hint='Visual guidance: use var(--accent)'
 const h=gatewayHarness([visualMiddleware('copilot',hint),copilotModeMiddleware()])
 await h.fromClient({id:0,method:'initialize',params:{protocolVersion:1}})
 await h.fromAgent({id:0,result:{agentCapabilities:{sessionCapabilities:{systemPrompt:{}}}}})
 await h.fromClient({id:1,method:'session/new',params:{cwd:'.'}})
 expect(h.agent[1].params.systemPrompt).toEqual({mode:'append',content:[{type:'text',text:hint}]})
 await h.fromAgent({id:1,result:{sessionId:'s1',...config('off')}})
 expect(h.client[1].result.modes.availableModes).toHaveLength(3)
 expect(h.client[1].result.modes.currentModeId).toBe('copilot:ask')

 await h.fromClient({id:2,method:'session/load',params:{sessionId:'s2'}})
 expect(h.agent[2].params.systemPrompt).toEqual({mode:'append',content:[{type:'text',text:hint}]})
 await h.fromAgent({id:2,error:{code:-32602,message:'unsupported systemPrompt'}})
 expect(h.agent[3]).toEqual({jsonrpc:'2.0',id:2,method:'session/load',params:{sessionId:'s2'}})
 await h.fromAgent({id:2,result:{...config('on')}})
 expect(h.client[2].result.modes.currentModeId).toBe('copilot:full-access')
 expect(h.client[2].result.modes.availableModes.map((m:{id:string})=>m.id)).toEqual(['copilot:ask','copilot:auto','copilot:full-access'])
})

test('Copilot directory instructions take precedence and emoji guidance goes through MCP when configured',async()=>{
 const directory=join(process.cwd(),'skill','visuals')
 const relay={TERN_ORCH_MCP_URL:'http://127.0.0.1:4111/mcp/tab',TERN_ORCH_MCP_TOKEN:'tab-token'}
 const stdio={name:'tern-orchestration',command:'bun',args:['run','cli.ts','mcp'],env:[]}
 const other={name:'other',command:'custom',args:[],env:[]}
 const start=async(env:NodeJS.ProcessEnv,capabilities:object)=>{
  const h=gatewayHarness([mcpMiddleware('copilot',env),visualMiddleware('copilot',()=>visualGuidance(env),{env})])
  await h.fromClient({id:0,method:'initialize',params:{protocolVersion:1}})
  await h.fromAgent({id:0,result:{agentCapabilities:capabilities}})
  return h
 }
 const standard={sessionCapabilities:{systemPrompt:{}},mcpCapabilities:{http:true}}
 const emojiEnv={...relay,COPILOT_CUSTOM_INSTRUCTIONS_DIRS:directory,TERN_ORCH_VISUALS:'1',TERN_EMOJI_GUIDANCE:'Host policy: :win:',TERN_ORCH_VISUAL_HINT:'0'}
 const http=await start(emojiEnv,standard)
 await http.fromClient({id:1,method:'session/new',params:{cwd:'.',mcpServers:[stdio,other]}})
 const opened=http.agent.at(-1)!
 expect(opened.params.systemPrompt).toBeUndefined()
 expect(opened.params.mcpServers).toEqual([
  {type:'http',name:'tern-orchestration',url:relay.TERN_ORCH_MCP_URL,headers:[
   {name:'Authorization',value:'Bearer tab-token'},{name:'x-tern-visual-hint',value:'1'}]},
  other,
 ])
 const nonHttp=await start(emojiEnv,{sessionCapabilities:{systemPrompt:{}}})
 await nonHttp.fromClient({id:1,method:'session/new',params:{cwd:'.',mcpServers:[stdio]}})
 const nonHttpOpened=nonHttp.agent.at(-1)!
 expect(nonHttpOpened.params.systemPrompt).toBeUndefined()
 expect(nonHttpOpened.params.mcpServers[0].env).toEqual([{name:'TERN_ORCH_VISUAL_HINT',value:'1'}])
 const noEmojiEnv={...relay,COPILOT_CUSTOM_INSTRUCTIONS_DIRS:directory,TERN_ORCH_VISUALS:'1',TERN_ORCH_VISUAL_HINT:'0'}
 const noEmoji=await start(noEmojiEnv,standard)
 await noEmoji.fromClient({id:1,method:'session/new',params:{cwd:'.',mcpServers:[stdio]}})
 const noEmojiOpened=noEmoji.agent.at(-1)!
 expect(noEmojiOpened.params.systemPrompt).toBeUndefined()
 expect(noEmojiOpened.params.mcpServers[0].headers).toEqual([{name:'Authorization',value:'Bearer tab-token'}])
 const fallback=await start(emojiEnv,{sessionCapabilities:{systemPrompt:{}}})
 await fallback.fromClient({id:1,method:'session/new',params:{cwd:'.',mcpServers:[]}})
 const fallbackText=fallback.agent.at(-1)!.params.systemPrompt.content.map((block:any)=>block.text).join('\n')
 expect(fallbackText).toContain(':win:')
 expect(fallbackText).not.toContain('var(--accent)')
})

test('Copilot emoji guidance uses MCP when configured and falls back to prompt without it',async()=>{
 const relay={TERN_ORCH_MCP_URL:'http://127.0.0.1:4111/mcp/tab',TERN_ORCH_MCP_TOKEN:'tab-token'}
 const stdio={name:'tern-orchestration',command:'bun',args:['run','cli.ts','mcp'],env:[]}
 const standard={sessionCapabilities:{systemPrompt:{}},mcpCapabilities:{http:true}}
 const env={...relay,TERN_ORCH_VISUALS:'0',TERN_EMOJI_GUIDANCE:'Host policy: :wave:',TERN_ORCH_CONNECTION:'conn',TERN_ORCH_VISUAL_HINT:'0'}
 const h=gatewayHarness([mcpMiddleware('copilot',env),visualMiddleware('copilot',()=>visualGuidance({...env,TERN_ORCH_VISUALS:'0'}),{env})])
 await h.fromClient({id:0,method:'initialize',params:{protocolVersion:1}})
 await h.fromAgent({id:0,result:{agentCapabilities:standard}})
 await h.fromClient({id:1,method:'session/new',params:{cwd:'.',mcpServers:[stdio]}})
 const opened=h.agent.at(-1)!
 expect(opened.params.systemPrompt).toBeUndefined()
 expect(opened.params.mcpServers[0].headers).toEqual([{name:'Authorization',value:'Bearer tab-token'},{name:'x-tern-visual-hint',value:'1'}])
 const plain=gatewayHarness([visualMiddleware('copilot',()=>visualGuidance({...env,TERN_ORCH_VISUALS:'0'}),{env})])
 await plain.fromClient({id:0,method:'initialize',params:{protocolVersion:1}})
 await plain.fromAgent({id:0,result:{agentCapabilities:{sessionCapabilities:{systemPrompt:{}}}}})
 await plain.fromClient({id:1,method:'session/new',params:{cwd:'.',mcpServers:[]}})
 expect(plain.agent.at(-1)!.params.systemPrompt.content.map((block:any)=>block.text).join('\n')).toContain(':wave:')
 const dedupEnv={...relay,TERN_ORCH_VISUALS:'1',TERN_ORCH_VISUAL_HINT:'1'}
 const dedup=gatewayHarness([mcpMiddleware('copilot',dedupEnv),visualMiddleware('copilot',()=>'Visual sample',{env:dedupEnv})])
 await dedup.fromClient({id:0,method:'initialize',params:{protocolVersion:1}})
 await dedup.fromAgent({id:0,result:{agentCapabilities:standard}})
 await dedup.fromClient({id:1,method:'session/new',params:{cwd:'.',mcpServers:[stdio]}})
 const dedupOpened=dedup.agent.at(-1)!
 expect(dedupOpened.params.systemPrompt.content.at(-1).text).toBe('Visual sample')
 expect(dedupOpened.params.mcpServers[0].headers).toEqual([{name:'Authorization',value:'Bearer tab-token'},{name:'x-tern-visual-hint',value:'0'}])
})

test('Copilot without directory instructions receives the shared visual prompt',async()=>{
 const env={TERN_ORCH_VISUALS:'1',TERN_EMOJI_GUIDANCE:'',COPILOT_CUSTOM_INSTRUCTIONS_DIRS:undefined}
 const h=gatewayHarness([visualMiddleware('copilot',()=>visualGuidance(env),{env})])
 await h.fromClient({id:0,method:'initialize',params:{protocolVersion:1}})
 await h.fromAgent({id:0,result:{agentCapabilities:{sessionCapabilities:{systemPrompt:{}}}}})
 await h.fromClient({id:1,method:'session/new',params:{cwd:'.'}})
 const text=h.agent.at(-1)!.params.systemPrompt.content.map((block:{text:string})=>block.text).join('\n')
 expect(text).toBe(visualGuidance(env))
 expect(text).toContain('skill://tern-visuals')
})

test('single-process visual+copilot gateway sets TERN_ORCH_COPILOT_BRIDGED and prevents double-bridging',async()=>{
 const dir=makeTempDir()
 const fixture=join(dir,'copilot-visual-acp.ts')
 writeFileSync(fixture,`
import {createInterface} from 'node:readline'
const sessionId='test-session'
const agent=${JSON.stringify(agent)}
const plan=${JSON.stringify(plan)}
const autopilot=${JSON.stringify(autopilot)}
let approval='off'
let receivedPrompt:unknown
const realModes=[{id:agent,name:'Agent'},{id:plan,name:'Plan'},{id:autopilot,name:'Autopilot'}]
const configOptions=()=>[
 {id:'mode',category:'mode',currentValue:agent,options:realModes.map(({id,name})=>({value:id,name}))},
 {id:'model',category:'model',currentValue:'gpt',options:[{value:'gpt'}]},
 {id:'allow_all',category:'permissions',currentValue:approval,options:['off','auto','on'].map(value=>({value}))},
]
const send=(message:object)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...message})+'\\n')
createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params}=JSON.parse(line)
 if(method==='initialize')return send({id,result:{agentCapabilities:{sessionCapabilities:{systemPrompt:{}}}}})
 if(method==='session/new'){
  receivedPrompt=params?.systemPrompt
  return send({id,result:{sessionId,modes:{currentModeId:agent,availableModes:realModes},configOptions:configOptions()}})
 }
 if(method==='session/set_config_option'){
  if(params.configId==='allow_all')approval=params.value
  return send({id,result:{modes:{currentModeId:agent,availableModes:realModes},configOptions:configOptions()}})
 }
 if(method==='test/info')return send({id,result:{bridged:process.env.TERN_ORCH_COPILOT_BRIDGED,receivedPrompt}})
 send({id,result:{}})
})
`)

 const runCheck=async(cliArgs:string[],env:Record<string,string>)=>{
  const client=new AcpClient([process.execPath,'run','src/cli.ts',...cliArgs,'--',process.execPath,fixture,'--acp'],process.cwd(),{...env,TERN_ORCH_BROKER:join(makeTempDir(),'broker.json')})
  try{
   await client.request('initialize',{protocolVersion:1})
   const opened=await client.request('session/new',{cwd:'.'})
   const switched=await client.request('session/set_mode',{sessionId:'test-session',modeId:'copilot:auto'})
   const info=await client.request('test/info')
   return {opened,switched,info}
  }finally{
   const sink=client.proc.stdin
   if(sink&&typeof sink!=='number')await sink.end()
   await client.proc.exited
  }
 }

 const enabled=await runCheck(['copilot-acp-bridge'],{TERN_ORCH_CONNECTION:'conn-1',TERN_ORCH_VISUALS:'1',TERN_ORCH_COPILOT_BRIDGED:''})
 expect(enabled.info.bridged).toBe('1')
 expect(enabled.info.receivedPrompt?.mode).toBe('append')
 expect(enabled.opened.modes.availableModes.map((m:{id:string})=>m.id)).toEqual(['copilot:ask','copilot:auto','copilot:full-access'])
 expect(enabled.switched.modes.currentModeId).toBe('copilot:auto')

 const disabled=await runCheck(['copilot-acp-bridge'],{TERN_ORCH_CONNECTION:'conn-1',TERN_ORCH_VISUALS:'0',TERN_ORCH_COPILOT_BRIDGED:'',TERN_EMOJI_GUIDANCE:''})
 expect(disabled.info.bridged).toBe('1')
 expect(disabled.info.receivedPrompt).toBeUndefined()
 expect(disabled.opened.modes.availableModes.map((m:{id:string})=>m.id)).toEqual(['copilot:ask','copilot:auto','copilot:full-access'])

 const viaVisual=await runCheck(['visual-bridge','copilot'],{TERN_ORCH_CONNECTION:'conn-1',TERN_ORCH_VISUALS:'1',TERN_ORCH_COPILOT_BRIDGED:''})
 expect(viaVisual.info.bridged).toBe('1')
 expect(viaVisual.info.receivedPrompt?.mode).toBe('append')
 expect(viaVisual.opened.modes.availableModes.map((m:{id:string})=>m.id)).toEqual(['copilot:ask','copilot:auto','copilot:full-access'])
 expect(viaVisual.switched.modes.currentModeId).toBe('copilot:auto')
},20000)
