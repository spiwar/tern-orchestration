import {afterEach, expect, test} from 'bun:test'
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {delimiter, dirname, join, resolve} from 'node:path'
import {discoverAgents, providerIcon, resolveAgent} from '../src/agent-registry'
import {createBroker} from '../src/broker'
import {Store} from '../src/db'
import {callTool} from '../src/mcp-server'
import {settledWorker} from './helpers/settled-worker'
import {cleanEnv} from './helpers/clean-env'

let scratch: string | undefined
function tempDir() {return scratch = mkdtempSync(join(tmpdir(), 'tern-agents-'))}
afterEach(()=>{if(scratch)rmSync(scratch,{recursive:true,force:true});scratch=undefined})

test('provider icons resolve aliases and normalize custom agent IDs',()=>{
 for(const [ids,icon] of [
  [['codex',' OpenAI '],'provider:openai'],
  [['claude','ANTHROPIC'],'provider:anthropic'],
  [['copilot','github-copilot'],'provider:github-copilot'],
  [['agy','antigravity'],'provider:google-antigravity'],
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

test('discovers built-in and custom agents with case-insensitive overrides',()=>{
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
  expect(agents.map(agent=>agent.id)).toEqual(['codex','claude','copilot','agy','omp','custom-agent','unavailable'])
  expect(agents.slice(0,5).every(agent=>agent.source==='builtin'&&agent.ready)).toBe(true)
  expect(resolveAgent('CoPiLoT',options).args).toEqual(['--acp'])
  expect(resolveAgent('AGY',options).args).toEqual(['acp'])
  expect(resolveAgent('OMP',options).args).toEqual(['acp'])
  expect(resolveAgent('CUSTOM-AGENT',options)).toMatchObject({...custom[0],source:'custom',ready:true})
  expect(()=>resolveAgent('disabled',options)).toThrow(/Unknown Tern ACP agent.*Available agent IDs:.*custom-agent/)
  expect(()=>resolveAgent('unavailable',options)).toThrow(/Unavailable Tern ACP agent.*Available agent IDs:.*custom-agent/)
  writeFileSync(settingsPath,JSON.stringify({agents:{custom:[...custom,{id:'CODEX',command:process.execPath}]}}))
  expect(discoverAgents(options).filter(agent=>agent.id.toLowerCase()==='codex')).toHaveLength(1)
  expect(resolveAgent('codex',options)).toMatchObject({source:'custom',id:'CODEX',name:'CODEX',args:[],env:{}})
 } finally {
  for(const key of ['TERN_CODEX_ACP','TERN_CLAUDE_ACP','TERN_COPILOT_BIN','TERN_AGY_BIN','TERN_OMP_BIN']){
   if(prior[key]===undefined)delete process.env[key]
   else process.env[key]=prior[key]
  }
 }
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

test('a failed custom catalog refresh keeps the last usable model and reports the failed refresh',async()=>{
 const dir=tempDir(),settingsPath=join(dir,'settings.json')
 writeFileSync(settingsPath,JSON.stringify({agents:{custom:[{id:'zcode',command:process.execPath,args:['-e','process.exit(1)']}]}}))
 const broker=await createBroker({dataDir:dir,settingsPath})
 try{
  const env={TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'test'}
  const catalog={agentId:'zcode',models:[{id:'plan\\GLM-5.4'}],efforts:['high'],modes:['plan'],capabilities:{},updatedAt:1}
  broker.catalog(catalog)
  const {available_agents}=await callTool('list_agents',{agent:'ZCode',refresh:true},env)
  expect(available_agents[0]).toMatchObject({ready:true,catalog_status:'refresh_failed',models:catalog.models})
  broker.catalog({...catalog,updatedAt:Date.now()})
  const current=await callTool('list_agents',{agent:'zcode'},env)
  expect(current.available_agents[0]).not.toHaveProperty('catalog_status')
 }finally{await broker.stop()}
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
  expect(agents.available_agents.at(-1)).toEqual({id:custom.id,name:custom.id,source:'custom',ready:true,models:[],efforts:[]})
  expect(agents.workers).toContainEqual(expect.objectContaining({id:result.worker_id,agent:custom.id,status:'done'}))
 } finally {await broker.stop()}
})
