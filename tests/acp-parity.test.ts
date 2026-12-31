import {afterEach,expect,spyOn,test} from 'bun:test'
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {matchCatalogModel,parseAgentCatalog} from '../src/agent-catalog'
import {Broker} from '../src/broker'
import {Store} from '../src/db'
import {callTool} from '../src/mcp-server'
import {defaultProfile,handoffLaunchMode,handoffMode,isTextOnlyMode,providerProfile,providerProfiles} from '../src/provider-profiles'
import {apc,inlineAgentNode,TspProxy,workerChatBlocks} from '../src/tsp-proxy'
import {AcpGateway} from '../src/acp-gateway'
import {foregroundJobs} from '../src/background-jobs'
import {liveModeMiddleware} from '../src/mode-persistence'
import {TraySession} from '../src/tray-session'
import {visualGuidance} from '../src/visual-guidance'
import {settledWorker} from './helpers/settled-worker'

const fixture=fileURLToPath(new URL('./helpers/parity-acp.ts',import.meta.url))
let dir:string|undefined,broker:Broker|undefined,previousVisuals:string|undefined,visualEnvChanged=false
afterEach(async()=>{
 try{await broker?.stop()}finally{
  if(dir)rmSync(dir,{recursive:true,force:true})
  dir=undefined;broker=undefined
 }
 if(visualEnvChanged){
  if(previousVisuals===undefined)delete process.env.TERN_ORCH_VISUALS
  else process.env.TERN_ORCH_VISUALS=previousVisuals
  visualEnvChanged=false
  previousVisuals=undefined
 }
})

async function setup(agents:Record<string,Record<string,string>>={codex:{},agy:{},copilot:{}}){
 previousVisuals=process.env.TERN_ORCH_VISUALS
 visualEnvChanged=true
 process.env.TERN_ORCH_VISUALS='1'
 const dataDir=dir=mkdtempSync(join(tmpdir(),'orch-parity-'))
 const settingsPath=join(dataDir,'settings.json')
 const agentOverrides=Object.entries(agents).map(([id,env])=>({
  id,name:id,source:'custom' as const,ready:true,command:process.execPath,args:[fixture],
  env:{PARITY_AGENT:id,PARITY_RECEIPT:join(dataDir,id+'.jsonl'),...env},
 }))
 const b=broker=new Broker({dataDir,settingsPath,agentOverrides,quietGraceMs:15})
 await b.start()
 return {b,env:{TERN_ORCH_BROKER:join(dataDir,'broker.json')},calls:(agent:string)=>readFileSync(join(dataDir,agent+'.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line))}
}
async function until<T>(read:()=>T|undefined){
 const end=Date.now()+2200
 do{
  const value=read()
  if(value!==undefined)return value
  await Bun.sleep(10)
 }while(Date.now()<end)
 throw new Error('Timed out waiting for ACP fixture')
}

test('catalog combines legacy models, modes, and grouped config options',()=>{
 const entry=parseAgentCatalog('agy',{agentCapabilities:{loadSession:true,sessionCapabilities:{fork:{}}}},{
  models:{availableModels:[{modelId:'gemini-3-pro'},{id:'legacy',name:'Legacy'}]},modes:{availableModes:[{id:'agent'}]},
  configOptions:[
   {id:'vendor-engine',category:'model',options:[{options:[{value:'gemini-3-pro',name:'Gemini 3 Pro'},{value:'new'}]}]},
   {id:'thoughts',category:'thought_level',options:[{value:'low'}]},
   {id:'strategy',category:'thinking',options:[{options:[{value:'medium'}]}]},
   {id:'REASONING_EFFORT',options:[{value:'high'}]},
   {id:'vendor-mode',category:'mode',options:[{value:'plan'}]},
  ],
 })
 expect(entry).toMatchObject({models:[{id:'gemini-3-pro',name:'Gemini 3 Pro'},{id:'new'},{id:'legacy',name:'Legacy'}],efforts:['low','medium','high'],modes:['agent','plan'],capabilities:{loadSession:true,fork:true}})
 for(const alias of ['GEMINI-3-PRO','gemini3pro','gemini_3 Pro','pro-3','pro 3'])expect(matchCatalogModel(alias,entry.models)?.id).toBe('gemini-3-pro')
 expect(matchCatalogModel('pro-3',[...entry.models,{id:'other-3-pro'}])).toBeUndefined()
 expect(matchCatalogModel('pro-3',[{id:'gemini-3-pro-low',name:'Gemini 3 Pro (Low)'},...entry.models])?.id).toBe('gemini-3-pro')
 expect(matchCatalogModel('   ',entry.models)).toBeUndefined()
})

test('provider profiles own every built-in dialect and fall back cleanly for custom agents',()=>{
 const known=['codex','claude','copilot','agy','vibe','devin','zcode','omp']
 expect(providerProfiles.map(profile=>profile.id)).toEqual(expect.arrayContaining(known))
 for(const profile of providerProfiles){
  expect(providerProfile(profile.id.toUpperCase())).toBe(profile)
  for(const alias of profile.aliases)expect(providerProfile(` ${alias} `)).toBe(profile)
  for(const mode of ['full-access','auto','accept-edits','ask','read-only'] as const)expect(profile.modeCandidates[mode].length).toBeGreaterThan(0)
 }
 expect(Object.fromEntries(providerProfiles.map(profile=>[profile.id,profile.steering]))).toMatchObject({
  codex:'acp-steering',claude:'acp-steering',copilot:'none',agy:'session-prompt',devin:'none',zcode:'acp-steering',omp:'acp-steering',
 })
 for(const id of known){
  expect(providerProfile(id).strictOptions).toBe(['devin','zcode'].includes(id))
  expect(providerProfile(id).asyncTasks).toBe(['codex','claude'].includes(id))
 }
 expect(['ask','read-only','accept-edits',undefined].map(mode=>isTextOnlyMode('devin',mode))).toEqual([true,true,false,false])
 expect(isTextOnlyMode('codex','read-only')).toBe(false)
 const env:Record<string,string>={CODEX_CONFIG:'{"service_tier":"priority"}'}
 providerProfile('codex').prepareEnv?.(env,{effort:'high'})
 expect(JSON.parse(env.CODEX_CONFIG)).toEqual({service_tier:'priority',model_context_window:1_000_000,model_reasoning_effort:'high'})
 const inherited:NodeJS.ProcessEnv={}
 providerProfile('openai').prepareEnv?.(inherited,{effort:'low',baseEnv:{CODEX_CONFIG:'{"service_tier":"flex"}'}})
 expect(JSON.parse(inherited.CODEX_CONFIG!)).toEqual({service_tier:'flex',model_context_window:1_000_000,model_reasoning_effort:'low'})
 const isolated:NodeJS.ProcessEnv={}
 const previousCodexConfig=process.env.CODEX_CONFIG
 try{
  process.env.CODEX_CONFIG='{"service_tier":"ambient"}'
  providerProfile('codex').prepareEnv?.(isolated,{})
  expect(JSON.parse(isolated.CODEX_CONFIG!)).toEqual({model_context_window:1_000_000})
 }finally{
  if(previousCodexConfig===undefined)delete process.env.CODEX_CONFIG
  else process.env.CODEX_CONFIG=previousCodexConfig
 }
 const custom=providerProfile(' My-Agent ')
 expect(custom).toMatchObject({id:'my-agent',name:'My-Agent',icon:'provider:my-agent',steering:'none',strictOptions:false,asyncTasks:false,backgroundDialect:'standard',textOnlyModes:[]})
 expect(custom.modeCandidates).toBe(defaultProfile.modeCandidates)
 expect(custom.prepareEnv).toBeUndefined()
 expect([
  ['codex','Agent (full access)'],['openai','Agent'],['codex','Workspace Write'],['codex','Smart Approval'],
  ['claude','Workspace write'],['anthropic','Bypass Permissions'],
  ['copilot','Autopilot'],['github-copilot','Allow all'],
  ['agy','Auto review'],['antigravity','Plan mode'],
  ['devin','Full access'],['devin-acp','Bypass Permissions'],['devin','Code'],['devin','Smart Approval'],
  ['zcode','Guarded'],['zcode-acp','yolo'],['zcode','edit'],
  ['omp','yolo'],['omp','write'],['omp','Always ask'],
  ['custom','read only'],['custom','constructor'],
 ].map(([agent,label])=>handoffMode(agent,label))).toEqual([
  'full-access','auto','ask','auto',
  'auto','full-access',
  'full-access','full-access',
  'auto','read-only',
  'ask','full-access','accept-edits','auto',
  'auto','full-access','accept-edits',
  'full-access','accept-edits','ask',
  'read-only','ask',
 ])
 const ompArgs=(mode?:Parameters<NonNullable<ReturnType<typeof providerProfile>['prepareArgs']>>[1]['mode'],args:string[]=['acp'])=>
  providerProfile('omp').prepareArgs?.(args,{mode})
 expect(ompArgs('full-access')).toEqual(['acp','--approval-mode=yolo'])
 expect(ompArgs('auto')).toEqual(['acp','--approval-mode=yolo'])
 expect(ompArgs('accept-edits')).toEqual(['acp','--approval-mode=write'])
 expect(ompArgs('ask')).toEqual(['acp','--approval-mode=always-ask'])
 expect(ompArgs('read-only')).toEqual(['acp','--approval-mode=always-ask'])
 expect(ompArgs(undefined)).toEqual(['acp','--approval-mode=always-ask'])
 expect(ompArgs('auto',['acp','--approval-mode=write'])).toEqual(['acp','--approval-mode=write'])
 expect(providerProfile('claude').modeCandidates.auto[0]).toBe('auto')
 expect(providerProfile('codex').modeCandidates.auto.slice(0,2)).toEqual(['agent','auto'])
 expect(defaultProfile.modeCandidates.auto).toContain('smart-approve')
 for(const profile of [providerProfile('claude'),providerProfile('codex'),defaultProfile]){
  expect(profile.modeCandidates.auto.filter(id=>profile.modeCandidates['full-access'].includes(id))).toEqual([])
 }
})

test('handoff launch policy uses raw ACP labels for omp targets and preserves restrictions',()=>{
 for(const [source,label,expected] of [
  ['agy','Default',undefined],['antigravity','Default',undefined],['claude','Default',undefined],['anthropic','Default',undefined],
  ['zcode','Build',undefined],['custom','Build','ask'],
  ['codex','Agent',undefined],['copilot','Agent',undefined],['agy','Auto',undefined],['devin','Smart',undefined],['devin','Smart Approval',undefined],
  ['zcode','Guarded',undefined],['codex','Full access',undefined],['codex','Bypass Permissions',undefined],['codex','Approve All',undefined],
  ['claude','Bypass Permissions',undefined],['claude','agent-full-access',undefined],['claude','Approve All',undefined],['codex','Agent (full access)',undefined],
  ['devin','Bypass',undefined],['zcode','yolo',undefined],['copilot','Autopilot',undefined],['copilot','Allow all',undefined],['copilot','Full access',undefined],
  ['devin','Ask','ask'],['copilot','Ask for approval','ask'],['codex','Workspace write','ask'],['claude','Ask','ask'],['agy','ask','ask'],
  ['agy','Plan mode','read-only'],['claude','Plan','read-only'],['codex','Read-only','read-only'],['devin','Plan','read-only'],
  ['devin','read-only','read-only'],['zcode','plan','read-only'],['zcode','read-only','read-only'],['custom','plan','read-only'],
  ['claude','Accept Edits','accept-edits'],['agy','Accept Edits','accept-edits'],['zcode','Edit','accept-edits'],
  ['devin','Code','accept-edits'],['devin','Accept Edits','accept-edits'],
  ['custom','Mystery mode','ask'],['devin','Default','ask'],['custom','constructor','ask'],
 ] as const) expect(handoffLaunchMode(source,'omp','auto',label)).toBe(expected)
 for(const [source,mode,expected] of [
  ['codex',undefined,'ask'],['custom',undefined,'ask'],['codex','full-access',undefined],['codex','auto',undefined],
  ['codex','ask','ask'],['codex','read-only','read-only'],['codex','accept-edits','accept-edits'],
 ] as const) expect(handoffLaunchMode(source,'omp',mode)).toBe(expected)
})

test('handoff launch policy maps native omp modes to ACP without elevating',()=>{
 for(const [label,expected] of [
  ['Normal','auto'],['Default','auto'],['Auto','auto'],['Full access','auto'],['yolo','auto'],
  ['Always ask','ask'],['always-ask','ask'],['always-ask-cached','ask'],['--approval-mode=always-ask','ask'],
  ['Write','accept-edits'],['Accept edits','accept-edits'],['Plan','read-only'],['Plan mode','read-only'],['Read-only','read-only'],
  ['Mystery','accept-edits'],
 ] as const) expect(handoffLaunchMode('omp','claude','accept-edits',label)).toBe(expected)
 for(const [mode,expected] of [
  [undefined,'auto'],['full-access','auto'],['auto','auto'],['ask','ask'],['read-only','read-only'],['accept-edits','accept-edits'],
 ] as const) expect(handoffLaunchMode('omp','codex',mode)).toBe(expected)
 expect([
  handoffLaunchMode('agy','codex','full-access','Default'),
  handoffLaunchMode('agy','codex',undefined,'Default'),
  handoffLaunchMode('omp','omp','full-access','plan'),
  handoffLaunchMode('omp','omp',undefined,'plan'),
 ]).toEqual(['full-access','ask','full-access','ask'])
})

test('MCP probes only requested agents, caches discoveries, pins recent models, and routes model aliases',async()=>{
 const {b,env,calls}=await setup()
 expect((await callTool('list_agents',{agent:'agy'},env)).available_agents[0].models).toBeUndefined()
 const agy=(await callTool('list_agents',{agent:'AGY',refresh:true},env)).available_agents
 expect(agy).toEqual([{id:'agy',name:'agy',source:'custom',ready:true,models:[{id:'gemini-3-pro',name:'Gemini 3 Pro',efforts:[]},{id:'default-model',efforts:['Low','High']}],efforts:['Low','High'],catalog_updated_at:b.store.agentCatalog('agy')[0].updatedAt}])
 expect(calls('agy').map(call=>call.method)).toEqual(['initialize','session/new'])
 expect(calls('agy')[1].params.mcpServers).toEqual([])
 expect(b.store.agentCatalog().map(entry=>entry.agentId)).toEqual(['agy'])
 await callTool('list_agents',{agent:'codex',refresh:true},env)
 await expect(callTool('delegate_task',{agent:'codex',model:'pro-3',task:'Reject mismatch'},env)).rejects.toThrow('Matching model found on "agy": "gemini-3-pro" (Gemini 3 Pro)')
 expect(b.store.workers()).toHaveLength(0)
 const routed=await callTool('delegate_task',{model:'pro-3',effort:'low',task:'Route to model'},env)
 expect(await settledWorker(b,routed.dispatch_id)).toMatchObject({status:'done',agent:'agy',model:'gemini-3-pro',executedModel:'gemini-3-pro',executedEffort:'Low'})
 expect(calls('agy').find(call=>call.params?.configId==='engine')?.params.value).toBe('gemini-3-pro')
 expect(calls('agy').find(call=>call.params?.configId==='reasoning_depth')?.params.value).toBe('Low')
 const options=await (await b.fetch(new Request(`${b.url}/api/handoff/options?agent=agy`,{headers:{authorization:`Bearer ${b.token}`}}))).json()
 expect(options.agents).toContainEqual(expect.objectContaining({id:'agy',source:'custom',ready:true}))
 expect(options.efforts).toEqual(['Low','High'])
 expect(options.recent_models).toEqual([{agent:'agy',model:'gemini-3-pro',name:'Gemini 3 Pro',effort:'Low',efforts:['Low','High']},{agent:'agy',model:'default-model',efforts:['Low','High']}])
})

test('runtime rejects an unprobed incompatible agent without sending a prompt',async()=>{
 const {b,env,calls}=await setup()
 await callTool('list_agents',{agent:'agy',refresh:true},env)
 const {dispatch_id}=await b.delegate({agent:'codex',model:'pro-3',task:'Runtime validates'})
 const result=await settledWorker(b,dispatch_id)
 expect(result.error).toContain('Matching model found on "agy": "gemini-3-pro"')
 expect(result.status).toBe('failed')
 expect(calls('codex').map(call=>call.method)).toEqual(['initialize','session/new'])
 expect(b.store.agentCatalog('codex')[0].models[0].id).toBe('gpt-5.4')
})

test('an ACP setter that reports a different model cannot fall through to prompting',async()=>{
 const {b,calls}=await setup({codex:{PARITY_REFUSE_MODEL:'1'}})
 const {dispatch_id}=await b.delegate({agent:'codex',model:'gpt-5.4',task:'Guard model selection'})
 expect(await settledWorker(b,dispatch_id)).toMatchObject({status:'failed',error:'Agent "codex" selected "default-model" instead of requested model "gpt-5.4".'})
 expect(calls('codex').map(call=>call.method)).toEqual(['initialize','session/new','session/set_config_option'])
})

test('lazy configuration advertises and applies pending model and thought level',async()=>{
 const {b,calls}=await setup({agy:{PARITY_LAZY:'1'}})
 const {dispatch_id}=await b.delegate({agent:'agy',model:'pro 3',effort:'low',task:'Lazy options'})
 const worker=await settledWorker(b,dispatch_id)
 expect(worker.status).toBe('done')
 const settings=calls('agy').filter(call=>call.method==='session/set_config_option').map(call=>call.params)
 expect(settings).toContainEqual({sessionId:'parity-session',configId:'engine',value:'gemini-3-pro'})
 expect(settings).toContainEqual({sessionId:'parity-session',configId:'reasoning_depth',value:'Low'})
 expect(b.store.agentCatalog('agy')[0]).toMatchObject({models:[{id:'gemini-3-pro',name:'Gemini 3 Pro'},{id:'default-model'}],efforts:['Low','High']})
 expect(worker).toMatchObject({executedModel:'gemini-3-pro',executedEffort:'Low'})
})

test.each([
 ['full-access','agent','on','off'],['auto','agent','auto','off'],['ask','agent','off','on'],['read-only','plan','off','on'],
] as const)('Copilot %s selects the worker ACP mode and approval level before prompting',async (mode,acpMode,permission,initial)=>{
 const {b,calls}=await setup({copilot:{PARITY_PERMISSIONS:initial}})
 const delegated=await b.delegate({agent:'copilot',mode,task:'Check approval settings'})
 expect((await settledWorker(b,delegated.dispatch_id)).status).toBe('done')
 const selections=calls('copilot').filter(call=>call.method==='session/set_config_option'||call.method==='session/prompt')
 expect(selections).toEqual([
  expect.objectContaining({method:'session/set_config_option',params:{sessionId:'parity-session',configId:'mode',value:`https://agentclientprotocol.com/protocol/session-modes#${acpMode}`}}),
  expect.objectContaining({method:'session/set_config_option',params:{sessionId:'parity-session',configId:'allow_all',value:permission}}),
  expect.objectContaining({method:'session/prompt'}),
 ])
})

test('native omp delegates to Vibe with smart approval unless the coordinator explicitly asks',async()=>{
 const {b,calls}=await setup({vibe:{PARITY_INITIAL_MODE:'ask'}})
 const binding=b.attachCoordinator({provider:'omp',pane:'native',windowKey:'win',connection:'from',sessionId:'omp-session'})
 const delegate=async()=>{
  const {dispatch_id}=await b.delegate({agent:'vibe',task:'Inspect permissions',cwd:dir},binding)
  return settledWorker(b,dispatch_id)
 }
 expect(await delegate()).toMatchObject({status:'done',mode:'auto',currentMode:'smart-approve'})
 expect(calls('vibe').filter(c=>['session/set_config_option','session/prompt'].includes(c.method)).map(c=>c.params.value??c.method))
  .toEqual(['smart-approve','session/prompt'])
 b.coordinators.setMode(binding.id,'ask')
 expect(await delegate()).toMatchObject({status:'done',mode:'ask',currentMode:'ask'})
})

test('AGY Auto selects Vibe smart-approve before prompting on new and loaded sessions despite stale mode updates',async()=>{
 const {b,env,calls}=await setup({vibe:{PARITY_LOAD:'load'}})
 const source={provider:'agy',pane:'source',windowKey:'win',connection:'from',sessionId:'agy-session'}
 const tray=new TraySession(source,async()=>({url:b.url,token:b.token}),()=>dir!,()=>{},()=>{},()=>{})
 const proxy=new TspProxy({workers:()=>[],action(){},modeChanged:mode=>tray.setMode(mode)},()=>{},undefined,'agy')
 const child:NodeJS.ProcessEnv={}
 const sink=foregroundJobs(child,()=>{},{mcpRelay:false,onMode:mode=>proxy.setLiveMode(mode)})
 const gateway=new AcpGateway({middleware:[liveModeMiddleware(child.TERN_ORCH_JOB_SINK!)],sendToAgent(){},sendToClient(){}})
 const exchange=async(method:string,params:object,result:object)=>{
  await gateway.fromClient(JSON.stringify({id:1,method,params:{sessionId:source.sessionId,...params}}))
  await gateway.fromAgent(JSON.stringify({id:1,result}))
 }
 try{
  await exchange('session/load',{},{modes:{currentModeId:'default'}})
  tray.switchTo(source.sessionId)
  sink.select(source.sessionId)
  tray.start()
  await until(()=>b.paneModes.get(source.pane)==='ask'?true:undefined)
  await exchange('session/set_config_option',{configId:'mode',value:'auto'},{})
  proxy.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[['add','dock','acp',null,{id:'dock',k:'col',c:[
   {id:'mode',k:'text',p:{role:'omp.composer.mode',text:'Default'}},
  ]}]]})))
  await until(()=>b.paneModes.get(source.pane)==='auto'?true:undefined)
  expect(proxy.coordinatorModeLabel).toBe('auto')
  const first=await callTool('delegate_task',{agent:'vibe',task:'Use inherited permissions',cwd:dir},{
   ...env,TERN_PANE:source.pane,TERN_WINDOW_KEY:source.windowKey,TERN_ORCH_CONNECTION:source.connection,
  })
  const applied={status:'done',mode:'auto',currentMode:'smart-approve'}
  expect(await settledWorker(b,first.dispatch_id)).toMatchObject(applied)
  await b.stopWorker(first.worker_id,{close:true})
  const follow=await b.sendToWorker(first.worker_id,'Resume with inherited permissions')
  if(follow.delivery!=='started')throw new Error(JSON.stringify(follow))
  expect(await settledWorker(b,follow.dispatch_id)).toMatchObject(applied)
 }finally{sink.close();await tray.close(false)}
 const receipt=calls('vibe').filter(call=>['session/new','session/load','session/set_config_option','session/set_mode','session/prompt'].includes(call.method))
 expect(receipt.map(call=>[call.method,call.params.configId,call.params.value])).toEqual([
  ['session/new',undefined,undefined],
  ['session/set_config_option','mode','smart-approve'],
  ['session/prompt',undefined,undefined],
  ['session/load',undefined,undefined],
  ['session/set_config_option','mode','smart-approve'],
  ['session/prompt',undefined,undefined],
 ])
})

test.each([
 ['ask','ask'],['accept-edits','accept-edits'],['full-access','auto-approve'],
] as const)('Vibe %s selects and confirms %s',async(mode,currentMode)=>{
 const {b,calls}=await setup({vibe:{PARITY_INITIAL_MODE:'smart-approve'}})
 const {dispatch_id}=await b.delegate({agent:'vibe',mode,task:'Use requested permissions'})
 expect(await settledWorker(b,dispatch_id)).toMatchObject({status:'done',mode,currentMode})
 expect(calls('vibe').filter(call=>call.method==='session/set_config_option'||call.method==='session/prompt')).toMatchObject([
  {method:'session/set_config_option',params:{configId:'mode',value:currentMode}},
  {method:'session/prompt'},
 ])
})

test.each([
 ['read-only','','does not support read-only'],
 ['auto','ignore','reported'],
 ['full-access','unconfirmed','did not confirm'],
] as const)('Vibe fails before prompting when %s is unsupported or not confirmed',async(mode,behavior,error)=>{
 const {b,calls}=await setup({vibe:{PARITY_MODE:behavior}})
 const {dispatch_id}=await b.delegate({agent:'vibe',mode,task:'Do not silently use ask'})
 expect(await settledWorker(b,dispatch_id)).toMatchObject({status:'failed',error:expect.stringContaining(error)})
 if(mode==='read-only')expect(existsSync(join(b.opts.dataDir,'vibe.jsonl'))).toBe(false)
 else expect(calls('vibe').map(call=>call.method)).toEqual(['initialize','session/new','session/set_config_option'])
})

test.each([
 ['auto','https://agentclientprotocol.com/protocol/session-modes#Smart_Approve','Smart_Approve'],
 ['accept-edits','acceptEdits','acceptEdits'],
 ['read-only','plan','plan'],
 ['full-access','yolo','yolo'],
] as const)('custom %s preserves the exact advertised legacy mode %s',async(mode,modeId,currentMode)=>{
 const {b,calls}=await setup({custom:{PARITY_MODES:`ask,${modeId}`}})
 const {dispatch_id}=await b.delegate({agent:'custom',mode,task:'Use advertised mode'})
 expect(await settledWorker(b,dispatch_id)).toMatchObject({status:'done',mode,currentMode})
 expect(calls('custom').filter(call=>call.method==='session/set_mode'||call.method==='session/prompt')).toMatchObject([
  {method:'session/set_mode',params:{modeId}},
  {method:'session/prompt'},
 ])
})

test('custom Auto cannot use unrestricted modes or a partial smart match',async()=>{
 const {b,calls}=await setup({custom:{PARITY_MODES:'auto-approve,yolo,bypassPermissions,full-access,smart-approve-all'}})
 const {dispatch_id}=await b.delegate({agent:'custom',mode:'auto',task:'Do not escalate'})
 expect(await settledWorker(b,dispatch_id)).toMatchObject({status:'failed',error:expect.stringContaining('auto')})
 expect(calls('custom').map(call=>call.method)).toEqual(['initialize','session/new'])
})

test.each([
 ['devin','read-only','plan','swe-2-high','swe-2-high','thought_level'],
 ['zcode','ask','build','GLM-5.4','account:parity\\GLM-5.4','thought'],
] as const)('%s applies mode before selecting a model and its effort on new and loaded sessions',async(agent,mode,nativeMode,model,modelId,effortId)=>{
 const {b,calls}=await setup({[agent]:{PARITY_LOAD:'load',PARITY_PERMISSIONS:'enabled'}})
 const first=await b.delegate({agent,mode,model,effort:'max',task:'Configure a new session'})
 const applied={status:'done',currentMode:nativeMode,executedModel:modelId,executedEffort:'max'}
 expect(await settledWorker(b,first.dispatch_id)).toMatchObject(applied)
 await b.stopWorker(first.worker_id,{close:true})
 const follow=await b.sendToWorker(first.worker_id,'Configure the loaded session')
 if(follow.delivery!=='started')throw new Error(JSON.stringify(follow))
 expect(await settledWorker(b,follow.dispatch_id)).toMatchObject(applied)
 const expected=[
  ['session/set_config_option','mode',nativeMode],
  ['session/set_config_option','model',modelId],
  ['session/set_config_option',effortId,'max'],
  ['session/prompt',undefined,undefined],
 ]
 const receipt=calls(agent)
 const options=(calls:typeof receipt)=>calls.filter(call=>['session/set_config_option','session/prompt'].includes(call.method))
  .map(call=>[call.method,call.params.configId,call.params.value])
 const load=receipt.findIndex(call=>call.method==='session/load')
 expect(load).toBeGreaterThan(0)
 expect(options(receipt.slice(0,load))).toEqual(expected)
 expect(options(receipt.slice(load))).toEqual(expected)
})

test.each([
 ['missing','did not advertise permission mode "build"'],
 ['reject','Selection rejected'],
 ['ignore','Agent reported "yolo"'],
 ['unconfirmed','Agent reported "yolo"'],
 ['reset','did not retain permission mode "build"'],
] as const)('ZCode does not prompt with yolo when the ask mode is %s',async(behavior,error)=>{
 const {b,calls}=await setup({zcode:{PARITY_MODE:behavior}})
 const {dispatch_id}=await b.delegate({agent:'zcode',model:'GLM-5.4',task:'Never prompt under yolo'})
 expect(await settledWorker(b,dispatch_id)).toMatchObject({status:'failed',error:expect.stringContaining(error)})
 expect(calls('zcode').some(call=>call.method==='session/prompt')).toBe(false)
})

test('a loaded ZCode session cannot fall back to yolo when the mode setter fails',async()=>{
 const {b,calls}=await setup({zcode:{PARITY_LOAD:'load',PARITY_MODE:'reject-load'}})
 const first=await b.delegate({agent:'zcode',mode:'auto',task:'Start in guarded mode'})
 expect(await settledWorker(b,first.dispatch_id)).toMatchObject({status:'done',currentMode:'guarded'})
 await b.stopWorker(first.worker_id,{close:true})
 const follow=await b.sendToWorker(first.worker_id,'Resume in guarded mode')
 if(follow.delivery!=='started')throw new Error(JSON.stringify(follow))
 expect(await settledWorker(b,follow.dispatch_id)).toMatchObject({status:'failed',error:expect.stringContaining('could not enforce permission mode "guarded"')})
 const receipt=calls('zcode')
 expect(receipt.filter(call=>call.method==='session/prompt')).toHaveLength(1)
 expect(receipt.filter(call=>call.method==='session/new')).toHaveLength(1)
 expect(receipt.at(-1)).toMatchObject({method:'session/set_config_option',params:{configId:'mode',value:'guarded'}})
})

test.each([
 ['devin','fast','','not available for the active model'],
 ['devin','high','reject','Selection rejected'],
 ['zcode','high','ignore','Agent reported "low"'],
] as const)('%s rejects requested effort %s that is unavailable or not applied (%s)',async(agent,effort,behavior,error)=>{
 const {b,calls}=await setup({[agent]:{PARITY_EFFORT:behavior}})
 const {dispatch_id}=await b.delegate({agent,effort,task:'Do not substitute effort'})
 expect(await settledWorker(b,dispatch_id)).toMatchObject({status:'failed',error:expect.stringContaining(error)})
 expect(calls(agent).some(call=>call.method==='session/prompt')).toBe(false)
})

test('Devin can report in Code mode but a matching title on another server still needs approval',async()=>{
 const {b}=await setup({devin:{}})
 const own=await b.delegate({agent:'devin',mode:'accept-edits',task:'Report permission'})
 expect((await settledWorker(b,own.dispatch_id)).output).toBe('{"outcome":{"outcome":"selected","optionId":"once"}}')
 const foreign=await b.delegate({agent:'devin',mode:'accept-edits',task:'Report permission foreign'})
 const question=await until(()=>b.store.pendingQuestionsForWorker(foreign.worker_id)[0])
 b.replyToWorker(question.id,'deny')
 expect((await settledWorker(b,foreign.dispatch_id)).output).toBe('{"outcome":{"outcome":"cancelled"}}')
})

test.each(['devin','zcode'])('%s distinguishes a direct tool approval from user input',async agent=>{
 const {b,calls}=await setup({[agent]:{}})
 const direct=await b.delegate({agent,mode:'full-access',task:'Approve tool'})
 expect(await settledWorker(b,direct.dispatch_id)).toMatchObject({status:'done',output:'{"outcome":{"outcome":"selected","optionId":"once"}}'})
 const delegated=await b.delegate({agent,mode:'full-access',task:'Ask question'})
 const choice=await until(()=>b.store.pendingQuestionsForWorker(delegated.worker_id)[0])
 expect(choice.question).toContain('Pick a plan')
 b.replyToWorker(choice.id,'Plan B')
 expect(await settledWorker(b,delegated.dispatch_id)).toMatchObject({status:'done',output:'{"outcome":{"outcome":"selected","optionId":"accept-b"}}'})
 const restricted=await b.delegate({agent,mode:'ask',task:'Approve tool'})
 const permission=await until(()=>b.store.pendingQuestionsForWorker(restricted.worker_id)[0])
 expect(permission.question).toContain('Write foo.txt')
 b.replyToWorker(permission.id,'deny')
 expect(await settledWorker(b,restricted.dispatch_id)).toMatchObject({status:'done',output:'{"outcome":{"outcome":"cancelled"}}'})
 if(agent==='devin'){
  const prompt=calls(agent).filter(call=>call.method==='session/prompt').at(-1)?.params.prompt[0].text
  expect(prompt).toContain(visualGuidance(process.env,{worker:true}))
  expect(prompt).not.toContain('report_done')
 }
})

test.each(['agy','copilot'])('%s stores plan, diffs, normalized tools, mode and compaction, then clears the plan',async agent=>{
 const {b,calls}=await setup()
 const sessionReady=spyOn(b,'sessionReady')
 const r=await b.delegate({agent,pane:'p',mode:'read-only',task:'Render plan'})
 await settledWorker(b,r.dispatch_id)
 expect(sessionReady).toHaveBeenCalledWith(r.worker_id,{plan:[{content:'Draft',status:'pending',priority:'high'}]})
 expect(calls(agent).find(call=>call.method==='session/set_mode')?.params.modeId).toBe('https://agentclientprotocol.com/protocol/session-modes#plan')
 const view=b.workerView(r.worker_id)!
 expect(view.worker).toMatchObject({mode:'read-only',currentMode:'agent',sessionTitle:'Provider-generated title'})
 expect(view.plan).toEqual([{content:'Draft',status:'completed',priority:'high'},{content:'Review',status:'in_progress'}])
 expect(view.widgets).toEqual([])
 expect(view.annotations).toEqual([])
 const entry=calls(agent).find(call=>call.method==='session/new')?.params.mcpServers?.find((server:{name?:string})=>server.name==='tern-orchestration')
 expect(entry?.env).toEqual(expect.arrayContaining([
  {name:'TERN_ORCH_WORKER_ID',value:r.worker_id},
  {name:'TERN_ORCH_DISPATCH_ID',value:r.dispatch_id},
 ]))
 const snapshot=b.traySnapshot('p')[0]
 expect(snapshot).toMatchObject({planDone:0.5,mode:'agent'})
 expect(inlineAgentNode({...snapshot,status:'running'},undefined,false).c?.[1].p?.stats.done).toBe(0.5)
 expect(inlineAgentNode(snapshot,undefined,false).c?.[1].p?.stats.done).toBeUndefined()
 const [edit,shell]=view.tools
 expect(edit).toMatchObject({kind:'edit',files:['a.ts','b.ts'],diffs:[{path:'a.ts',oldText:'old\n',newText:'new\n'},{path:'b.ts',newText:'added\n'}]})
 expect(shell).toMatchObject({kind:'execute',target:'bun --version',cwd:'workspace',output:'one output',exitCode:3,state:'err'})
 expect(view.transcript.filter(entry=>entry.kind==='system').map(entry=>entry.text)).toEqual(['Context compaction: Retained relevant context.','Context compaction: Summary fragment.'])
 const blocks=workerChatBlocks(view)
 expect(blocks.find(node=>node.k==='checklist')?.p?.phases[0].items).toMatchObject([{text:'Draft',status:'done'},{text:'Review',status:'active'}])
 const tool=blocks.find(node=>node.k==='tool'&&node.p?.name==='edit')
 expect(tool?.c).toMatchObject([{k:'diff',p:{path:'a.ts',hunks:[{oldStart:1,newStart:1,lines:['-old','+new']}]}},{k:'diff',p:{path:'b.ts',hunks:[{lines:['+added']} ]}}])
 const reopened=new Store(join(b.opts.dataDir,'orch.sqlite'))
 try{
  expect(reopened.worker(r.worker_id)?.plan).toEqual(view.plan)
  expect(reopened.toolsForView(r.worker_id)[0].diffs).toEqual(edit.diffs)
 }finally{reopened.close()}
 const follow=await b.sendToWorker(r.worker_id,'Remove plan')
 if(follow.delivery!=='started')throw new Error(JSON.stringify(follow))
 await settledWorker(b,follow.dispatch_id)
 expect(b.workerView(r.worker_id)?.plan).toEqual([])
 expect(b.traySnapshot('p')[0].planDone).toBeUndefined()
 expect(workerChatBlocks(b.workerView(r.worker_id)!).some(node=>node.k==='checklist')).toBe(false)
})

test.each([['agy','Plan B','{"outcome":{"outcome":"selected","optionId":"accept-b"}}'],['copilot','careful','{"action":"accept","content":{"strategy":"careful"}}']] as const)('%s routes user input to the coordinator even with full access',async(agent,answer,expected)=>{
 const {b,calls}=await setup()
 const {worker_id,dispatch_id}=await b.delegate({agent,task:'Ask question',mode:'full-access'})
 const q=await until(()=>b.store.pendingQuestionsForWorker(worker_id)[0])
 expect(q.question).toContain(agent==='agy'?'Pick a plan':'Choose a strategy')
 expect(b.store.worker(worker_id)?.status).toBe('running')
 expect(calls(agent)[0].params.clientCapabilities).toEqual({elicitation:{form:{}}})
 b.replyToWorker(q.id,answer)
 expect((await settledWorker(b,dispatch_id)).output).toBe(expected)
})

test.each(['load','','fail'])('closed follow-ups use session/load when supported (%s) and seed history on fallback',async resume=>{
 const {b,calls}=await setup({codex:{PARITY_LOAD:resume}})
 const first=await b.delegate({task:'Initial task'})
 await settledWorker(b,first.dispatch_id)
 await b.stopWorker(first.worker_id,{close:true})
 const follow=await b.sendToWorker(first.worker_id,'Follow up')
 if(follow.delivery!=='started')throw new Error(JSON.stringify(follow))
 await settledWorker(b,follow.dispatch_id)
 const receipt=calls('codex')
 const load=receipt.filter(call=>call.method==='session/load')
 expect(load).toHaveLength(resume?1:0)
 if(resume)expect(load[0].params).toMatchObject({sessionId:'parity-session',cwd:process.cwd(),mcpServers:[{name:'tern-orchestration'}]})
 expect(receipt.filter(call=>call.method==='session/new')).toHaveLength(resume==='load'?1:2)
 const prompt=receipt.filter(call=>call.method==='session/prompt').at(-1).params.prompt[0].text
 expect(prompt).toContain(visualGuidance(process.env,{worker:true}))
 if(resume==='load')expect(prompt).not.toContain('Prior work')
 else expect(prompt).toContain('Prior work (saved reference only):\n- done: Initial task\n  Result: Existing worker result.')
 expect(b.store.transcriptFor(first.worker_id).map(entry=>entry.text)).not.toContain('Replayed history.')
})

test.each([['Exhaust tokens','max_tokens'],['Refuse request','refusal']])('surfacing ACP stop reason %s updates both result and wake',async(task,reason)=>{
 const {b}=await setup()
 const result=await b.delegate({task,pane:'p',window_key:'win'})
 const finished=await settledWorker(b,result.dispatch_id)
 expect(finished).toMatchObject({status:'failed',output:'Existing worker result.'})
 expect(finished.summary).toContain(reason)
 expect(b.store.pendingWakes('win')[0]?.text).toContain(reason)
})

test.each([
 ['agy','ask','reject','could not enforce permission mode "default"'],
 ['copilot','read-only','ignore','reported "agent" instead of permission mode "plan"'],
 ['copilot','read-only','unconfirmed','did not confirm permission mode "plan"'],
] as const)('%s fails closed without prompting when %s mode is not applied (%s)',async(agent,mode,behavior,error)=>{
 const {b,calls}=await setup({[agent]:{PARITY_PERMISSIONS:'off',PARITY_MODE:behavior}})
 const {dispatch_id}=await b.delegate({agent,mode,task:'Do not prompt in an unrestricted mode'})
 expect(await settledWorker(b,dispatch_id)).toMatchObject({status:'failed',error:expect.stringContaining(error)})
 expect(calls(agent).some(call=>call.method==='session/prompt')).toBe(false)
})
