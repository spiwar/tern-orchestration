import {afterEach, expect, spyOn, test} from 'bun:test'
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {delimiter, dirname, join, resolve} from 'node:path'
import {discoverAgents, providerIcon, resolveAgent, resolveClaudeCli} from '../src/agent-registry'
import {providerProfile} from '../src/provider-profiles'
import {parseAgentCatalog,probeAgentCatalog} from '../src/agent-catalog'
import {createBroker} from '../src/broker'
import {Store} from '../src/db'
import {callTool} from '../src/mcp-server'
import {settledWorker} from './helpers/settled-worker'

let scratch: string | undefined
function tempDir() {return scratch = mkdtempSync(join(tmpdir(), 'tern-agents-'))}
afterEach(()=>{if(scratch)rmSync(scratch,{recursive:true,force:true});scratch=undefined})

test('Antigravity catalog scopes efforts to each model from legacy variants',()=>{
 const configOptions=[
  {id:'model',category:'model',currentValue:'gemini-4-neon',options:[
   {value:'gemini-4-neon',name:'Gemini Neon'},
   {value:'gemini-4-carbon',name:'Gemini Carbon'},
   {value:'orchestrator-neon',name:'Orchestrator (Neon)'},
  ]},
  {id:'thought_level',category:'thought_level',currentValue:'high',options:[
   {value:'low',name:'low'},{value:'high',name:'high'},{value:'xhigh',name:'xhigh'},
  ]},
 ]
 const legacy={currentModelId:'gemini-4-neon-high',availableModels:[
  {modelId:'gemini-4-neon-high',name:'Gemini Neon (High)'},
  {modelId:'gemini-4-neon-low',name:'Gemini Neon (Low)'},
  {modelId:'gemini-4-neon-xhigh',name:'Gemini Neon (XHigh)'},
  {modelId:'gemini-4-carbon-low',name:'Gemini Carbon (Low)'},
  {modelId:'gemini-4-carbon-high',name:'Gemini Carbon (High)'},
  {modelId:'orchestrator-neon',name:'Orchestrator (Neon)'},
 ]}
 const entry=parseAgentCatalog('agy',{},{configOptions,models:legacy})
 expect(entry.models).toEqual([
  {id:'gemini-4-neon',name:'Gemini Neon',efforts:['low','high','xhigh']},
  {id:'gemini-4-carbon',name:'Gemini Carbon',efforts:['low','high']},
  {id:'orchestrator-neon',name:'Orchestrator (Neon)',efforts:[]},
 ])
 expect(entry.efforts).toEqual(['low','high','xhigh'])
 const carbonCurrent=parseAgentCatalog('agy',{},{
  configOptions:configOptions.map(option=>option.id==='model'?{...option,currentValue:'gemini-4-carbon'}:option),
  models:legacy,
 })
 expect(carbonCurrent.models.find(model=>model.id==='gemini-4-carbon')?.efforts).toEqual(['low','high','xhigh'])
 const sparse=parseAgentCatalog('agy',{},{
  configOptions,
  models:{currentModelId:'gemini-4-neon',availableModels:[
   {modelId:'different-id',name:'Gemini Carbon'},
   {modelId:'gemini-4-neon-unknown',name:'Gemini Neon (Unknown)'},
  ]},
 })
 expect(sparse.models.find(model=>model.id==='gemini-4-carbon')?.efforts).toEqual([])
 expect(sparse.models.find(model=>model.id==='orchestrator-neon')?.efforts).toEqual(['low','high','xhigh'])
})

test('Antigravity catalog omits per-model efforts without legacy metadata and other providers keep none',()=>{
 const configOptions=[
  {id:'model',category:'model',currentValue:'gemini-4-neon',options:[
   {value:'gemini-4-neon',name:'Gemini Neon'},
   {value:'gemini-4-carbon',name:'Gemini Carbon'},
  ]},
  {id:'thought_level',category:'thought_level',currentValue:'high',options:[
   {value:'low',name:'low'},{value:'high',name:'high'},{value:'xhigh',name:'xhigh'},
  ]},
 ]
 const missing=parseAgentCatalog('agy',{},{configOptions})
 expect(missing.models).toEqual([
  {id:'gemini-4-neon',name:'Gemini Neon'},
  {id:'gemini-4-carbon',name:'Gemini Carbon'},
 ])
 expect(missing.efforts).toEqual(['low','high','xhigh'])
 const codex=parseAgentCatalog('codex',{},{configOptions,models:{availableModels:[{modelId:'gpt-5.4'}]}})
 expect(codex.models.every(model=>model.efforts===undefined)).toBe(true)
})

test('provider icons resolve aliases and normalize custom agent IDs',()=>{
 for(const [ids,icon] of [
  [['codex',' OpenAI '],'provider:openai'],
  [['claude','ANTHROPIC'],'provider:anthropic'],
  [['copilot','github-copilot'],'provider:github-copilot'],
  [['agy','antigravity'],'provider:google-antigravity'],
  [['vibe','vibe-acp','mistral','Mistral Vibe'],'provider:mistral'],
  [['devin','devin-acp'],'provider:devin'],
  [['zcode','zcode-acp'],'provider:zai'],
  [['omp'],'app-omp'],
  [['gemini'],'provider:gemini'],
  [['Cursor'],'provider:cursor'],
  [[' /Custom__Agent/ '],'provider:custom-agent'],
  [[undefined,'','  ','__'],'user'],
 ] as const){
  for(const id of ids)expect(providerIcon(id)).toBe(icon)
 }
})

test('discovers built-in and custom agents with case-insensitive lookup',()=>{
 const dir = tempDir()
 const settingsPath = join(dir, 'settings.json')
 const options = {settingsPath, localAppData: dir}
 const prior = {...process.env}
 delete process.env.TERN_CODEX_ACP
 delete process.env.TERN_CLAUDE_ACP
 process.env.TERN_COPILOT_BIN = process.execPath
 process.env.TERN_AGY_BIN = process.execPath
 process.env.TERN_OMP_BIN = process.execPath
 try {
  for (const [id, pkg] of [['codex','codex-acp'],['claude','claude-agent-acp']]) {
   const script = join(dir,'Tern','agents',id,'node_modules','@agentclientprotocol',pkg,'dist','index.js')
   mkdirSync(dirname(script),{recursive:true})
   writeFileSync(script,'')
  }
  const custom = [
   {id:'custom-agent',name:'Custom Agent',command:process.execPath,args:['run','mock.ts'],env:{HELLO:'world'}},
   {id:'disabled',enabled:false,command:process.execPath},
   {id:'bad-command',command:''},
   {id:'unavailable',command:join(dir,'missing.exe')},
  ]
  writeFileSync(settingsPath,JSON.stringify({agents:{custom}}))
  const agents = discoverAgents(options)
  expect(agents.map(agent=>agent.id)).toEqual(['codex','claude','copilot','agy','omp','vibe','custom-agent','unavailable'])
  expect(agents.slice(0,5).every(agent=>agent.source==='builtin'&&agent.ready)).toBe(true)
  expect(resolveAgent('CoPiLoT',options).args).toEqual(['--acp'])
  expect(resolveAgent('AGY',options).args).toEqual(['acp'])
  expect(resolveAgent('OMP',options).args).toEqual(['acp'])
  expect(resolveAgent('CUSTOM-AGENT',options)).toMatchObject({...custom[0],source:'custom',ready:true})
  expect(()=>resolveAgent('disabled',options)).toThrow(/Unknown Tern ACP agent.*Available agent IDs:.*custom-agent/)
  expect(()=>resolveAgent('unavailable',options)).toThrow(/Unavailable Tern ACP agent.*Available agent IDs:.*custom-agent/)
 } finally {
  for(const key of ['TERN_CODEX_ACP','TERN_CLAUDE_ACP','TERN_COPILOT_BIN','TERN_AGY_BIN','TERN_OMP_BIN']){
   if(prior[key]===undefined)delete process.env[key]
   else process.env[key]=prior[key]
  }
 }
})

test('custom settings cannot replace built-in agents even when unavailable or differently cased',()=>{
 const dir = tempDir()
 const options = {settingsPath:join(dir,'settings.json'),localAppData:dir,path:dir}
 const builtins = discoverAgents(options)
 const custom = ['CODEX','claude','CoPilot','AGY','omp','vIbE'].map(id=>({id,command:process.execPath}))
 writeFileSync(options.settingsPath,JSON.stringify({agents:{custom}}))
 expect(discoverAgents(options)).toEqual(builtins)
})

test('Mistral Vibe requires vibe-acp on PATH and uses standard ACP with queued steering',()=>{
 const dir = tempDir()
 const options = {settingsPath:join(dir,'settings.json'),localAppData:dir,path:dir}
 const exe = process.platform==='win32'?'.exe':''
 writeFileSync(join(dir,'vibe'+exe),'',{mode:0o755})
 expect(()=>resolveAgent('vibe',options)).toThrow('Executable not found: vibe-acp')
 const command = join(dir,'vibe-acp'+exe)
 writeFileSync(command,'',{mode:0o755})
 const vibe = resolveAgent('VIBE',options)
 expect(vibe).toMatchObject({id:'vibe',name:'Mistral Vibe',source:'builtin',command,args:[],ready:true})
 expect(vibe.env).toBeUndefined()
 expect(providerProfile('mistral')).toBe(providerProfile(vibe.id))
 expect(providerProfile(vibe.id)).toMatchObject({backgroundDialect:'standard',steering:'none'})
})

test('built-in omp prefers TERN_OMP_BIN, then PATH outside shims, then Tern bundled omp',()=>{
 const dir = tempDir()
 const settingsPath = join(dir,'settings.json')
 const shim = resolve('shims')
 const ompSpec = (path:string)=>discoverAgents({settingsPath,localAppData:dir,path}).find(agent=>agent.id==='omp')!
 const prior = process.env.TERN_OMP_BIN
 try {
  delete process.env.TERN_OMP_BIN
  expect(ompSpec(shim).ready).toBe(false)
  const bundled = join(dir,'Tern','omp','bin',process.platform==='win32'?'omp.exe':'omp')
  mkdirSync(dirname(bundled),{recursive:true})
  writeFileSync(bundled,'',{mode:0o755})
  expect(ompSpec(shim)).toMatchObject({command:bundled,args:['acp'],ready:true})
  const onPath = join(dir,process.platform==='win32'?'omp.exe':'omp')
  writeFileSync(onPath,'',{mode:0o755})
  expect(ompSpec([shim,dir].join(delimiter))).toMatchObject({command:onPath,args:['acp'],ready:true})
  process.env.TERN_OMP_BIN = process.execPath
  expect(ompSpec(shim)).toMatchObject({command:process.execPath,args:['acp'],ready:true})
 } finally {
  if(prior===undefined)delete process.env.TERN_OMP_BIN
  else process.env.TERN_OMP_BIN=prior
 }
})

test('built-in Codex prefers an explicit executable, then native Codex outside shims, then the adapter bundle',()=>{
 const dir = tempDir()
 const settingsPath = join(dir,'settings.json')
 const native = join(dir, process.platform === 'win32' ? 'codex.exe' : 'codex')
 const shim = resolve('shims')
 const codexPath = (path:string)=>discoverAgents({settingsPath,localAppData:dir,path})
  .find(agent=>agent.id==='codex')?.env?.CODEX_PATH
 const prior = process.env.CODEX_PATH
 try {
  delete process.env.CODEX_PATH
  expect(codexPath([shim,dir].join(delimiter))).toBeUndefined()
  writeFileSync(native,'',{mode:0o755})
  expect(codexPath([shim,dir].join(delimiter))).toBe(native)
  if(process.platform==='win32'){
   const installed = join(dir,'Programs','OpenAI','Codex','bin','codex.exe')
   mkdirSync(dirname(installed),{recursive:true})
   writeFileSync(installed,'')
   expect(codexPath(shim)).toBe(installed)
  }
  process.env.CODEX_PATH = process.execPath
  expect(codexPath(dir)).toBe(process.execPath)
 } finally {
  if(prior===undefined)delete process.env.CODEX_PATH
  else process.env.CODEX_PATH=prior
 }
})

test('built-in Claude skips batch files and shims, prefers an explicit CLI and otherwise uses the SDK fallback',()=>{
 const dir=tempDir(),settingsPath=join(dir,'settings.json')
 const batch=join(dir,'batch'),native=join(dir,process.platform==='win32'?'claude.exe':'claude')
 mkdirSync(batch)
 for(const ext of ['cmd','bat'])writeFileSync(join(batch,'claude.'+ext),'',{mode:0o755})
 const path=[resolve('shims'),batch,dir].join(delimiter)
 const cli=()=>discoverAgents({settingsPath,localAppData:dir,path}).find(spec=>spec.id==='claude')?.env?.CLAUDE_CODE_EXECUTABLE
 const prior=process.env.CLAUDE_CODE_EXECUTABLE
 try{
  delete process.env.CLAUDE_CODE_EXECUTABLE
  expect(cli()).toBeUndefined()
  writeFileSync(native,'',{mode:0o755})
  expect(cli()).toBe(native)
  process.env.CLAUDE_CODE_EXECUTABLE=process.execPath
  expect(cli()).toBe(process.execPath)
  const override=join(dir,'custom')
  writeFileSync(settingsPath,JSON.stringify({agents:{custom:[{id:'claude',command:process.execPath,env:{CLAUDE_CODE_EXECUTABLE:override}}]}}))
  expect(cli()).toBe(process.execPath)
 }finally{
  if(prior===undefined)delete process.env.CLAUDE_CODE_EXECUTABLE
  else process.env.CLAUDE_CODE_EXECUTABLE=prior
 }
})

test('Claude CLI resolution prefers explicit executables and PATH, then trusted bundled SDK layouts',()=>{
 const dir=tempDir(),local=join(dir,'Tern with spaces'),adapterRoot=join(local,'Tern','agents','claude')
 const binary=process.platform==='win32'?'claude.exe':'claude'
 const pkg=join(adapterRoot,'node_modules','@anthropic-ai',`claude-agent-sdk-${process.platform}-${process.arch}`)
 const bundled=join(pkg,binary)
 mkdirSync(pkg,{recursive:true});writeFileSync(bundled,'',{mode:0o755})
 const env={} as NodeJS.ProcessEnv
 try{
  expect(resolveClaudeCli({localAppData:local,env,path:''})).toBe(bundled)
  const pathDir=join(dir,'bin with spaces')
  mkdirSync(pathDir)
  const onPath=join(pathDir,binary)
  writeFileSync(onPath,'',{mode:0o755})
  expect(resolveClaudeCli({localAppData:local,env,path:pathDir})).toBe(onPath)
  expect(resolveClaudeCli({localAppData:local,env,path:[resolve('shims'),pathDir].join(delimiter)})).toBe(onPath)
  env.CLAUDE_CODE_EXECUTABLE=process.execPath
  expect(resolveClaudeCli({localAppData:local,env,path:pathDir})).toBe(process.execPath)
  const explicitRoot=join(dir,'custom adapter with spaces')
  const explicitAdapter=join(explicitRoot,'node_modules','@agentclientprotocol','claude-agent-acp','dist','index.js')
  mkdirSync(dirname(explicitAdapter),{recursive:true});writeFileSync(explicitAdapter,'')
  const nested=join(explicitRoot,'node_modules','@agentclientprotocol','claude-agent-acp','node_modules','@anthropic-ai',`claude-agent-sdk-${process.platform}-${process.arch}`,binary)
  mkdirSync(dirname(nested),{recursive:true});writeFileSync(nested,'',{mode:0o755})
  delete env.CLAUDE_CODE_EXECUTABLE
  env.TERN_CLAUDE_ACP=explicitAdapter
  expect(resolveClaudeCli({localAppData:local,env,path:''})).toBe(nested)
 }finally{
  delete env.CLAUDE_CODE_EXECUTABLE
  delete env.TERN_CLAUDE_ACP
 }
})

test('Claude CLI resolution honors nested SDK packages and reports missing binaries',()=>{
 const dir=tempDir(),local=join(dir,'Tern'),adapterRoot=join(local,'Tern','agents','claude')
 const binary=process.platform==='win32'?'claude.exe':'claude'
 const env={} as NodeJS.ProcessEnv
 expect(resolveClaudeCli({localAppData:local,env,path:''})).toBeUndefined()
 const nested=join(adapterRoot,'node_modules','@anthropic-ai','claude-agent-sdk','node_modules','@anthropic-ai',`claude-agent-sdk-${process.platform}-${process.arch}`,binary)
 mkdirSync(dirname(nested),{recursive:true});writeFileSync(nested,'',{mode:0o755})
 expect(resolveClaudeCli({localAppData:local,env,path:''})).toBe(nested)
})

test('Claude CLI resolution never searches parent node_modules for TERN_CLAUDE_ACP',()=>{
 const dir=tempDir(),local=join(dir,'Tern'),binary=process.platform==='win32'?'claude.exe':'claude'
 const pkg=`claude-agent-sdk-${process.platform}-${process.arch}`
 const env={} as NodeJS.ProcessEnv
 const forbidden=join(dir,'node_modules','@anthropic-ai',pkg,binary)
 mkdirSync(dirname(forbidden),{recursive:true});writeFileSync(forbidden,'',{mode:0o755})
 const adapter=join(dir,'project','src','adapter.js')
 mkdirSync(dirname(adapter),{recursive:true});writeFileSync(adapter,'')
 env.TERN_CLAUDE_ACP=adapter
 expect(resolveClaudeCli({localAppData:local,env,path:''})).toBeUndefined()
 const own=join(dir,'project','src','node_modules','@anthropic-ai',pkg,binary)
 mkdirSync(dirname(own),{recursive:true});writeFileSync(own,'',{mode:0o755})
 expect(resolveClaudeCli({localAppData:local,env,path:''})).toBe(own)
 env.TERN_CLAUDE_ACP='project/src/adapter.js'
 expect(resolveClaudeCli({localAppData:local,env,path:''})).toBeUndefined()
})

test('Claude CLI resolution derives package names and binary names for other platforms',()=>{
 const dir=tempDir(),local=join(dir,'Tern'),root=join(local,'Tern','agents','claude','node_modules','@anthropic-ai')
 const cases=[
  ['linux','arm64','claude-agent-sdk-linux-arm64-musl','claude'],
  ['darwin','arm64','claude-agent-sdk-darwin-arm64','claude'],
  ['win32','x64','claude-agent-sdk-win32-x64','claude.exe'],
 ] as const
 for(const [, ,pkg,binary] of cases){
  const packageDir=join(root,pkg)
  mkdirSync(packageDir,{recursive:true});writeFileSync(join(packageDir,binary),'',{mode:0o755})
 }
 const env={} as NodeJS.ProcessEnv
 for(const [platform,arch,pkg,binary] of cases){
  expect(resolveClaudeCli({localAppData:local,env,path:'',platform,arch})).toBe(join(root,pkg,binary))
 }
 expect(resolveClaudeCli({localAppData:local,env,path:'',platform:'freebsd',arch:'x64'})).toBeUndefined()
})

test('migrates an existing workers table and preserves legacy rows',()=>{
 const path = join(tempDir(),'orch.sqlite')
 const old = new Store(path)
 try {
  old.db.exec('ALTER TABLE workers DROP COLUMN agent')
  old.db.run('INSERT INTO workers (id, name, task, pane, cwd) VALUES (?, ?, ?, ?, ?)',['old','Legacy','old task','test','.'])
 } finally {old.close()}
 const migrated = new Store(path)
 try {
  expect(migrated.worker('old')).toMatchObject({name:'Legacy',agent:'codex',task:'old task'})
  const worker=migrated.createWorker({agent:'custom-mock',task:'new task',pane:'test',cwd:'.'})
  expect(migrated.worker(worker.id)?.agent).toBe('custom-mock')
 } finally {migrated.close()}
 const reopened = new Store(path)
 try {expect(reopened.workers().map(worker=>worker.agent)).toEqual(['codex','custom-mock'])}
 finally {reopened.close()}
})

function catalogAdapter(dir:string){
 const script=join(dir,'adapter.cjs')
 writeFileSync(script,`
  const fs=require('node:fs'),path=require('node:path')
  const behavior=process.argv[2]
  const lines=require('node:readline').createInterface({input:process.stdin})
  lines.on('close',()=>process.exit(0))
  lines.on('line',line=>{
   const {id,method}=JSON.parse(line)
   fs.appendFileSync(path.join(__dirname,'requests'),method+'\\n')
   const send=body=>console.log(JSON.stringify({jsonrpc:'2.0',id,...body}))
   if(behavior===method)return send({error:{code:-32603,message:'private request details\\nsecret'}})
   if(method==='initialize')return send({result:{protocolVersion:1}})
   const respond=()=>send({result:{sessionId:'catalog',models:{availableModels:[{modelId:'fresh'}]}}})
   if(behavior==='ready')return respond()
   const timer=setInterval(()=>{
    if(!fs.existsSync(path.join(__dirname,'release')))return
    clearInterval(timer)
    respond()
   },10)
  })
 `)
 return script
}

test('slow built-in refresh shares one probe past the list wait and replaces cached models',async()=>{
 const dir=tempDir(),settingsPath=join(dir,'settings.json')
 const script=catalogAdapter(dir)
 const broker=await createBroker({dataDir:dir,settingsPath,catalogWaitMs:30,catalogProbeTimeoutMs:3000})
 const prior=process.env.TERN_CLAUDE_ACP
 try{
  process.env.TERN_CLAUDE_ACP=script
  broker.catalog({agentId:'claude',models:[{id:'old'}],efforts:[],modes:[],capabilities:{},updatedAt:1})
  const env={TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'test'}
  const list=async(agent:string,refresh=false)=>(await callTool('list_agents',{agent,refresh},env)).available_agents[0]
  const pages=await Promise.all([list('claude',true),list('CLAUDE',true)])
  for(const row of pages){
   expect(row).toMatchObject({source:'builtin',catalog_status:'refreshing',catalog_updated_at:1,models:[{id:'old'}]})
   expect(row).not.toHaveProperty('catalog_error')
  }
  writeFileSync(join(dir,'release'),'')
  const end=Date.now()+3500
  let row=await list('claude')
  while(row.catalog_status==='refreshing'&&Date.now()<end){
   await Bun.sleep(15)
   row=await list('claude')
  }
  expect(row.models).toEqual([{id:'fresh'}])
  expect(row.catalog_updated_at).toBeGreaterThan(1)
  expect(row).not.toHaveProperty('catalog_status')
  expect(row).not.toHaveProperty('catalog_error')
  expect(readFileSync(join(dir,'requests'),'utf8').trim().split('\n')).toEqual(['initialize','session/new'])
 }finally{
  if(prior===undefined)delete process.env.TERN_CLAUDE_ACP
  else process.env.TERN_CLAUDE_ACP=prior
  await broker.stop()
 }
})

test('catalog errors distinguish spawn, ACP requests, deadline and shutdown without exposing adapter text',async()=>{
 const dir=tempDir(),script=catalogAdapter(dir)
 const spec={id:'claude',name:'Claude',source:'builtin' as const,ready:true,command:process.execPath,args:[script]}
 await expect(probeAgentCatalog({...spec,command:join(dir,'missing')})).rejects.toThrow(/^spawn: /)
 for(const stage of ['initialize','session/new']){
  await expect(probeAgentCatalog({...spec,args:[script,stage]})).rejects.toThrow(new RegExp('^'+stage+': ACP request failed$'))
 }
 await expect(probeAgentCatalog(spec,{timeoutMs:500})).rejects.toThrow(/^session\/new: timed out after 500ms$/)
 const shutdown=new AbortController()
 const pending=probeAgentCatalog(spec,{signal:shutdown.signal})
 shutdown.abort()
 await expect(pending).rejects.toThrow(/^initialize: broker shutdown$/)
})

test('a failed custom catalog refresh keeps the last usable model and clears diagnostics after recovery',async()=>{
 const dir=tempDir(),settingsPath=join(dir,'settings.json')
 const configure=(args:string[])=>writeFileSync(settingsPath,JSON.stringify({agents:{custom:[{id:'zcode',command:process.execPath,args}]}}))
 configure(['-e','console.error("private stderr\\nsecret");process.exit(1)'])
 const broker=await createBroker({dataDir:dir,settingsPath})
 const warn=spyOn(console,'warn').mockImplementation(()=>{})
 try{
  const env={TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'test'}
  const catalog={agentId:'zcode',models:[{id:'plan\\GLM-5.4'}],efforts:['high'],modes:['plan'],capabilities:{},updatedAt:1}
  broker.catalog(catalog)
  const {available_agents}=await callTool('list_agents',{agent:'ZCode',refresh:true},env)
  expect(available_agents[0]).toMatchObject({ready:true,catalog_status:'refresh_failed',catalog_updated_at:1,catalog_error:'initialize: ACP process exited',models:catalog.models})
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/agent="zcode" stage=initialize elapsedMs=\d+ reason=ACP process exited$/))
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private|secret/)
  expect((await callTool('list_agents',{agent:'zcode'},env)).available_agents[0]).toEqual(available_agents[0])
  broker.catalog({...catalog,updatedAt:Date.now()})
  const current=await callTool('list_agents',{agent:'zcode'},env)
  expect(current.available_agents[0]).not.toHaveProperty('catalog_status')
  expect(current.available_agents[0]).not.toHaveProperty('catalog_error')
  const retry=async()=>(await callTool('list_agents',{agent:'zcode',refresh:true},env)).available_agents[0]
  expect((await retry()).catalog_status).toBe('refresh_failed')
  configure([catalogAdapter(dir),'ready'])
  const recovered=await retry()
  expect(recovered.models).toEqual([{id:'fresh'}])
  expect(recovered).not.toHaveProperty('catalog_status')
  expect(recovered).not.toHaveProperty('catalog_error')
 }finally{warn.mockRestore();await broker.stop()}
})

test('delegates to a custom ACP agent and lists it through status and MCP',async()=>{
 const dir = tempDir()
 const settingsPath = join(dir,'settings.json')
 const receipt = join(dir,'acp.jsonl')
 const propagatedConfig='{"test_propagation":true}'
 const custom = {id:'custom-mock',command:process.execPath,args:[resolve('tests/helpers/mock-worker-acp.ts')],env:{
  MOCK_WORKER_BEHAVIOR:'report-permission',MOCK_WORKER_RECEIPT:receipt,CODEX_CONFIG:propagatedConfig,
 }}
 writeFileSync(settingsPath,JSON.stringify({agents:{custom:[custom]}}))
 const broker = await createBroker({dataDir:dir,settingsPath})
 try {
  const mcpEnv = {TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'test'}
  await broker.fetch(new Request(broker.url+'/api/panes/test/mode',{
   method:'POST',headers:{authorization:`Bearer ${broker.token}`},body:JSON.stringify({mode:'read-only'}),
  }))
  const result = await callTool('delegate_task',{
   agent:custom.id,task:'complete the mock task',pane:'test',model:'mock-model',effort:'high',
  },mcpEnv)
  expect(await settledWorker(broker,result.dispatch_id)).toMatchObject({status:'done',summary:'Finished prompt 1.'})
  expect(broker.readWorker(result.worker_id)).toMatchObject({agent:custom.id})
  expect(broker.traySnapshot('test')[0].agent).toBe(custom.id)
  const calls = readFileSync(receipt,'utf8').trim().split('\n').map(line=>JSON.parse(line))
  expect(calls.length).toBeGreaterThan(0)
  expect(calls.every(call=>call.codexConfig===propagatedConfig)).toBe(true)
  expect(calls).toContainEqual(expect.objectContaining({method:'session/set_mode',params:{sessionId:'sess-1',modeId:'plan'}}))
  const server = calls.find(call=>call.method==='session/new').params.mcpServers[0]
  expect(server.name).toBe('tern-orchestration')
  const serverEnv = Object.fromEntries(server.env.map(({name,value}:{name:string;value:string})=>[name,value]))
  expect(serverEnv).toMatchObject({
   TERN_ORCH_URL:broker.url,TERN_ORCH_WORKER_ID:result.worker_id,TERN_ORCH_DISPATCH_ID:result.dispatch_id,
  })
  expect(serverEnv.TERN_ORCH_DISPATCH_TOKEN).toBeString()
  expect(serverEnv.TERN_ORCH_DISPATCH_TOKEN.length).toBeGreaterThan(10)
  expect(serverEnv.TERN_ORCH_BROKER).toBeUndefined()
  const response = await fetch(broker.url+'/status',{headers:{authorization:`Bearer ${broker.token}`}})
  const status = await response.json() as {available_agents: {id:string;ready:boolean;env?:unknown}[]}
  expect(status.available_agents.map(agent=>agent.id)).toContain('custom-mock')
  expect(status.available_agents.at(-1)?.ready).toBe(true)
  expect(status.available_agents.at(-1)?.env).toBeUndefined()
  const agents = await callTool('list_agents',{},mcpEnv)
  expect(agents.available_agents.at(-1)).toEqual({id:custom.id,name:custom.id,source:'custom',ready:true,models:[],efforts:[],catalog_updated_at:expect.any(Number)})
  expect(agents.workers).toContainEqual(expect.objectContaining({id:result.worker_id,agent:custom.id,status:'done'}))
 } finally {await broker.stop()}
})
