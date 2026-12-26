import {expect,test} from 'bun:test'
import {dirname,join,resolve} from 'node:path'
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {AcpClient} from '../src/acp-client'
import {configureVisuals,gatewayEnabled,isVisualAdapter,visualGuidance} from '../src/visual-guidance'
import {cleanEnv} from './helpers/clean-env'
import {workerPreamble} from '../src/preamble'

const shims=resolve('shims')

test('base visual guidance includes inline and coordinator formatting guidance',()=>{
 const before=process.env.TERN_ORCH_VISUALS,pack=process.env.TERN_EMOJI_PACK
 try{
  process.env.TERN_ORCH_VISUALS='1'
  delete process.env.TERN_EMOJI_PACK
  const guidance=visualGuidance()
  expect(guidance.length).toBeGreaterThan(0)
  expect(guidance).not.toContain('\r')
  for(const term of ['svg','mermaid','TikZ','render_widget','<iframe','agent://','proc://','tern-visuals'])expect(guidance).toContain(term)
  for(const token of ['var(--fg)','var(--muted)','var(--border)','var(--surface)','var(--accent)','var(--success)','var(--warning)','var(--error)','var(--c1)','var(--c6)'])expect(guidance).toContain(token)
  expect(guidance).toContain('In ACP coordinator')
 }finally{
  if(pack!==undefined)process.env.TERN_EMOJI_PACK=pack
  if(before===undefined)delete process.env.TERN_ORCH_VISUALS
  else process.env.TERN_ORCH_VISUALS=before
 }
})

test('worker dispatches include only worker-safe inline Tern formatting and emoji guidance',()=>{
 const before=process.env.TERN_ORCH_VISUALS,pack=process.env.TERN_EMOJI_PACK
 const dir=mkdtempSync(join(tmpdir(),'tern-worker-emoji-'))
 try{
  process.env.TERN_ORCH_VISUALS='1'
  delete process.env.TERN_EMOJI_PACK
  for(const textOnly of [false,true]){
   const task={workerId:'w_test',dispatchId:'d_test',task:'Compare both screenshots.',textOnly}
   const prompt=workerPreamble(task)
   const workerGuidance=visualGuidance(process.env,{worker:true})
   expect(workerGuidance).toContain('::::tabs')
   expect(workerGuidance).toContain('<iframe')
   expect(prompt).toContain(workerGuidance)
   for(const term of ['render_widget','annotate_chat','agent://','proc://','fleet','In ACP coordinator'])expect(prompt).not.toContain(term)
   expect(prompt).toEndWith('Task:\n'+task.task)
   if(textOnly){
    expect(prompt).toContain('text-only')
    expect(prompt).toContain('without modifying files or spawning agents')
    expect(prompt).toContain('Report directly in your final answer')
    expect(prompt).not.toContain('read-only')
    expect(prompt).not.toContain('report_done')
   }else{
    expect(prompt).toContain('Do this task yourself')
    expect(prompt).toContain('Optional report_done annotations must quote the coordinator\'s exact chat text.')
   }
  }
  writeFileSync(join(dir,'win.png'),'')
  process.env.TERN_EMOJI_PACK=dir
  const emojiPrompt=workerPreamble({workerId:'w_test',dispatchId:'d_test',task:'Compare both screenshots.'})
  expect(emojiPrompt).toContain(':win:')
  expect(emojiPrompt).not.toContain('render_widget')
  process.env.TERN_ORCH_VISUALS='0'
  const muted=workerPreamble({workerId:'w_test',dispatchId:'d_test',task:'Compare both screenshots.'})
  expect(muted).not.toContain('::::tabs')
  expect(muted).toContain(':win:')
 }finally{
  if(pack===undefined)delete process.env.TERN_EMOJI_PACK
  else process.env.TERN_EMOJI_PACK=pack
  if(before===undefined)delete process.env.TERN_ORCH_VISUALS
  else process.env.TERN_ORCH_VISUALS=before
  rmSync(dir,{recursive:true,force:true})
 }
})

test('cached visual guidance follows the current emoji pack and drops it when unset',()=>{
 const dir=mkdtempSync(join(tmpdir(),'tern-visual-emoji-'))
 const pack=process.env.TERN_EMOJI_PACK,visuals=process.env.TERN_ORCH_VISUALS
 try{
  process.env.TERN_ORCH_VISUALS='1'
  delete process.env.TERN_EMOJI_PACK
  const base=visualGuidance()
  process.env.TERN_EMOJI_PACK=dir
  expect(visualGuidance()).toBe(base)
  writeFileSync(join(dir,'win.png'),'')
  expect(visualGuidance()).toBe(base+'\n\nCustom chat emojis (use in prose when the vibe fits): :win:')
  process.env.TERN_ORCH_VISUALS='0'
  expect(visualGuidance()).toBe('Custom chat emojis (use in prose when the vibe fits): :win:')
  process.env.TERN_ORCH_VISUALS='1'
  const second=join(dir,'second')
  mkdirSync(second)
  writeFileSync(join(second,'wave.png'),'')
  process.env.TERN_EMOJI_PACK=second
  expect(visualGuidance()).toContain(':wave:')
  expect(visualGuidance()).not.toContain(':win:')
  process.env.TERN_EMOJI_PACK=''
  expect(visualGuidance()).toBe(base)
  delete process.env.TERN_EMOJI_PACK
  expect(visualGuidance()).toBe(base)
 }finally{
  if(pack===undefined)delete process.env.TERN_EMOJI_PACK
  else process.env.TERN_EMOJI_PACK=pack
  if(visuals===undefined)delete process.env.TERN_ORCH_VISUALS
  else process.env.TERN_ORCH_VISUALS=visuals
  rmSync(dir,{recursive:true,force:true})
 }
})

async function initializeMcp(env:NodeJS.ProcessEnv){
 const child=Bun.spawn([process.execPath,resolve('src/cli.ts'),'mcp'],{env,stdin:'pipe',stdout:'pipe',stderr:'pipe'})
 try{
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25'}})+'\n')
  child.stdin.end()
  return JSON.parse(await new Response(child.stdout).text()).result
 }finally{if(child.exitCode===null)child.kill();await child.exited}
}

test('Copilot MCP receives emoji guidance once with or without static visual instructions',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'tern-copilot-emoji-'))
 try{
  writeFileSync(join(dir,'win.png'),'')
  for(const visuals of ['0','1']){
   const env=cleanEnv({TERN_ORCH_CONNECTION:'launch',TERN_ORCH_VISUALS:visuals,TERN_EMOJI_PACK:dir,COPILOT_CUSTOM_INSTRUCTIONS_DIRS:undefined})
   configureVisuals(env,'copilot',shims)
   expect(env.TERN_ORCH_VISUAL_HINT).toBe('1')
   expect(!!env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS).toBe(visuals==='1')
   const result=await initializeMcp(env)
   expect(result.instructions).toBe('Custom chat emojis (use in prose when the vibe fits): :win:')
  }
 }finally{rmSync(dir,{recursive:true,force:true,maxRetries:5})}
})

test('only interactive Tern coordinators on the MCP route receive visual instructions',async()=>{
 for(const [hint,connection,worker,enabled] of [['1','launch','',true],['0','launch','',false],['1','','',false],['1','launch','child',false]] as const){
  const result=await initializeMcp(cleanEnv({TERN_ORCH_VISUALS:'1',TERN_ORCH_VISUAL_HINT:hint,TERN_ORCH_CONNECTION:connection,TERN_ORCH_WORKER_ID:worker}))
  expect(result.capabilities).toHaveProperty('tools')
  if(enabled)expect(result.instructions).toContain('var(--accent)')
  else expect(result).not.toHaveProperty('instructions')
 }
})

test('adapter shims bypass unrelated commands and provider login/version invocations',()=>{
 const codex=join('install','node_modules','@agentclientprotocol','codex-acp','dist','index.js')
 const claude=codex.replace('codex-acp','claude-agent-acp')
 expect(isVisualAdapter('codex',[codex])).toBe(true)
 expect(isVisualAdapter('claude',[claude])).toBe(true)
 expect(isVisualAdapter('claude',[claude,'--cli','--help'])).toBe(false)
 expect(isVisualAdapter('codex',[codex,'login'])).toBe(false)
 expect(isVisualAdapter('codex',['-e','process.exit(1)'])).toBe(false)
 expect(isVisualAdapter('codex',[claude])).toBe(false)
 expect(isVisualAdapter('agy',['acp','--sandbox'])).toBe(true)
 expect(isVisualAdapter('agy',['acp','--login'])).toBe(false)
 expect(isVisualAdapter('agy',['--help'])).toBe(false)
})

test('opt-out does not intercept provider executables, and native omp stays untouched',()=>{
 const original={PATH:process.env.PATH,COPILOT_CUSTOM_INSTRUCTIONS_DIRS:'existing',TERN_ORCH_VISUALS:'0',TERN_ORCH_STEERING_BRIDGE:'0',TERN_ORCH_AUTO_APPROVE_MCP:'0',TERN_ORCH_REMEMBER_MODE:'0'}
 for(const provider of ['codex','claude','agy','copilot','devin','zcode','custom']){
  const env:NodeJS.ProcessEnv={...original}
  configureVisuals(env,provider,shims)
  expect(env).toEqual({...original,TERN_ORCH_VISUAL_HINT:'0'})
 }
 const native={...original,TERN_ORCH_VISUALS:'1'}
 configureVisuals(native,'omp',shims)
 expect(native).toEqual({...original,TERN_ORCH_VISUALS:'1'})
})

test('native adapters still route through the gateway with visuals and steering disabled',()=>{
 for(const feature of ['TERN_ORCH_AUTO_APPROVE_MCP','TERN_ORCH_REMEMBER_MODE']){
  const env:NodeJS.ProcessEnv={PATH:process.env.PATH,TERN_ORCH_VISUALS:'0',TERN_ORCH_STEERING_BRIDGE:'0',TERN_ORCH_AUTO_APPROVE_MCP:'0',TERN_ORCH_REMEMBER_MODE:'0',[feature]:'1'}
  configureVisuals(env,'codex',shims)
  expect(env.TERN_ORCH_VISUAL_AGENT).toBe('codex')
  expect(env.TERN_ORCH_VISUAL_HINT).toBe('0')
 }
 const nativeDisabled:NodeJS.ProcessEnv={PATH:process.env.PATH,TERN_ORCH_VISUALS:'0',TERN_ORCH_AUTO_APPROVE_MCP:'0',TERN_ORCH_REMEMBER_MODE:'0'}
 configureVisuals(nativeDisabled,'codex',shims)
 expect(nativeDisabled.TERN_ORCH_VISUAL_AGENT).toBeUndefined()
})

const promptFixture=`require('node:readline').createInterface({input:process.stdin}).on('line',l=>{
 const {id,method,params}=JSON.parse(l)
 const result=method==='initialize'?{agentCapabilities:{sessionCapabilities:{systemPrompt:{}}}}:
  {sessionId:'fixture',instructions:params.systemPrompt,path:process.env.PATH}
 console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
})`

test('ACP bridges append emoji guidance when every other gateway feature is disabled',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'tern-bridge-emoji-'))
 try{
  const env=cleanEnv({TERN_ORCH_CONNECTION:'launch',TERN_ORCH_VISUALS:'0',TERN_ORCH_STEERING_BRIDGE:'0',
   TERN_ORCH_AUTO_APPROVE_MCP:'0',TERN_ORCH_REMEMBER_MODE:'0',TERN_EMOJI_PACK:dir})
  expect(gatewayEnabled(env,'codex')).toBe(false)
  const fixture=join(dir,'adapter.cjs')
  writeFileSync(fixture,promptFixture)
  writeFileSync(join(dir,'win.png'),'')
  expect(gatewayEnabled(env,'codex')).toBe(true)
  const custom={...env}
  configureVisuals(custom,'custom',shims)
  expect(custom.TERN_ORCH_VISUAL_HINT).toBe('1')
  for(const args of [['visual-bridge','codex'],['copilot-acp-bridge']]){
   const client=new AcpClient([process.execPath,resolve('src/cli.ts'),...args,'--',process.execPath,fixture],dir,env)
   try{
    await client.request('initialize',{protocolVersion:1})
    const result=await client.request('session/new',{cwd:dir,mcpServers:[]})
    expect(result.instructions?.content).toEqual([{type:'text',text:'Custom chat emojis (use in prose when the vibe fits): :win:'}])
   }finally{await client.stop()}
  }
 }finally{rmSync(dir,{recursive:true,force:true,maxRetries:5})}
},10000)

test('native launcher forwards Node normally but supplies visual guidance to the installed adapter path',async()=>{
 const temp=mkdtempSync(join(tmpdir(),'visual adapter '))
 const script=join(temp,'node_modules','@agentclientprotocol','codex-acp','dist','index.js')
 const env:NodeJS.ProcessEnv=cleanEnv({TERN_ORCH_CONNECTION:'visual-fixture',TERN_ORCH_VISUALS:'1'})
 const previous=process.env.TERN_ORCH_VISUALS
 try{
  process.env.TERN_ORCH_VISUALS='1'
  mkdirSync(dirname(script),{recursive:true})
  writeFileSync(script,promptFixture)
  configureVisuals(env,'codex',shims)
  const win=process.platform==='win32'
  const executable=join(shims,'visual-node',win?'node.cmd':'node')
  const cmd=(arg:string)=>win?['cmd.exe','/d','/c','call',executable,arg]:[executable,arg]
  const client=new AcpClient(cmd(script),temp,env as Record<string,string>)
  try{
   await client.request('initialize',{protocolVersion:1})
   const result=await client.request('session/new',{cwd:temp,mcpServers:[]})
   expect(result.sessionId).toBe('fixture')
   expect(result.instructions?.mode).toBe('append')
   expect(result.instructions?.content[0].text).toContain('var(--surface)')
   expect(result.path).toBe(env.TERN_ORCH_VISUAL_PATH)
  }finally{await client.stop()}
  const version=Bun.spawnSync({cmd:cmd('--version'),env,cwd:temp})
  expect(version.exitCode).toBe(0)
  expect(version.stdout.toString()).toMatch(/^v\d+\./)
 }finally{
  if(previous===undefined)delete process.env.TERN_ORCH_VISUALS;else process.env.TERN_ORCH_VISUALS=previous
  rmSync(temp,{recursive:true,force:true,maxRetries:5})
 }
},10000)

test('Copilot receives a single extra instruction directory and preserves existing ones',()=>{
 const before=process.env.TERN_ORCH_VISUALS
 try{
  process.env.TERN_ORCH_VISUALS='1'
  const env={COPILOT_CUSTOM_INSTRUCTIONS_DIRS:'first,second'}
  configureVisuals(env,'copilot',shims)
  configureVisuals(env,'copilot',shims)
  const dirs=env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS.split(',')
  expect(dirs.slice(0,2)).toEqual(['first','second'])
  expect(dirs).toHaveLength(3)
  expect(visualGuidance()).toContain('currentColor')
  expect(visualGuidance()).not.toContain('applyTo:')
  expect(Bun.file(join(dirs[2],'.github','instructions','tern.instructions.md')).size).toBeGreaterThan(0)
 }finally{if(before===undefined)delete process.env.TERN_ORCH_VISUALS;else process.env.TERN_ORCH_VISUALS=before}
})

test('configureVisuals falls back to visual hints when executable or shim is missing',()=>{
 const before=process.env.TERN_ORCH_VISUALS
 const temp=mkdtempSync(join(tmpdir(),'visual missing '))
 try{
  process.env.TERN_ORCH_VISUALS='1'
  const empty=join(temp,'empty'),bin=join(temp,'bin'),missingShims=join(temp,'missing-shims')
  mkdirSync(empty,{recursive:true})
  mkdirSync(bin,{recursive:true})
  mkdirSync(missingShims,{recursive:true})
  const suffix=process.platform==='win32'?'.exe':''
  for(const name of ['node','agy'])writeFileSync(join(bin,name+suffix),'',{mode:0o755})
  for(const agent of ['codex','agy'] as const){
   const env:NodeJS.ProcessEnv={PATH:empty,TERN_ORCH_VISUALS:'1'}
   configureVisuals(env,agent,shims)
   expect(env.TERN_ORCH_VISUAL_HINT).toBe('1')
   expect(env.TERN_ORCH_VISUAL_PATH).toBeUndefined()
   expect(env.PATH).toBe(empty)
  }
  for(const agent of ['codex','agy'] as const){
   const env:NodeJS.ProcessEnv={PATH:bin,TERN_ORCH_VISUALS:'1'}
   configureVisuals(env,agent,missingShims)
   expect(env.TERN_ORCH_VISUAL_HINT).toBe('1')
   expect(env.TERN_ORCH_VISUAL_PATH).toBeUndefined()
   expect(env.PATH).toBe(bin)
  }
 }finally{
  if(before===undefined)delete process.env.TERN_ORCH_VISUALS;else process.env.TERN_ORCH_VISUALS=before
  rmSync(temp,{recursive:true,force:true,maxRetries:5})
 }
})

test('Copilot instruction path matching tolerates whitespace and case without duplicating entries',()=>{
 const before=process.env.TERN_ORCH_VISUALS
 try{
  process.env.TERN_ORCH_VISUALS='1'
  const copilotRoot=resolve('skill','visuals')
  const variants=[`  ${copilotRoot}  `]
  if(process.platform==='win32')variants.push(join(dirname(dirname(copilotRoot)),'SKILL','visuals'))
  for(const existing of variants){
   const original=`first,${existing},second`
   const env={COPILOT_CUSTOM_INSTRUCTIONS_DIRS:original,TERN_ORCH_VISUALS:'1'}
   configureVisuals(env,'copilot',shims)
   expect(env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS).toBe(original)
  }
  const env={COPILOT_CUSTOM_INSTRUCTIONS_DIRS:copilotRoot,TERN_ORCH_VISUALS:'1'}
  configureVisuals(env,'copilot',shims)
  configureVisuals(env,'copilot',shims)
  expect(env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS.split(',')).toEqual([copilotRoot])
 }finally{if(before===undefined)delete process.env.TERN_ORCH_VISUALS;else process.env.TERN_ORCH_VISUALS=before}
})

test('install preserves fork-owned and body-mentioned tern-visuals skills',()=>{
 const temp=mkdtempSync(join(tmpdir(),'visual skills '))
 try{
  const cli=resolve('src','cli.ts')
  const source=readFileSync(resolve('skill','visuals','SKILL.md'),'utf8')
  const cases=[
   ['fork','---\nname: tern-visuals\nmetadata:\n  managed-by: tern-orchestration-fork\n---\n\nFork-owned skill\n',false],
   ['body','# User-owned skill\n\nExample metadata:\n\n  managed-by: tern-orchestration\n',false],
   ['owned','---\nname: tern-visuals\nmetadata:\n  managed-by: tern-orchestration\n---\n\nOld managed skill\n',true],
  ] as const
  for(const [name,content,managed] of cases){
   const home=join(temp,name)
   const file=join(home,'.agents','skills','tern-visuals','SKILL.md')
   mkdirSync(dirname(file),{recursive:true})
   writeFileSync(file,content)
   const result=Bun.spawnSync({
    cmd:[process.execPath,'run',cli,'install','--settings',join(home,'settings.json'),'--skip-link','--skip-shell-hook'],
    env:cleanEnv({HOME:home,USERPROFILE:home,TERN_ORCH_VISUALS:'1'}),stdout:'pipe',stderr:'pipe',
   })
   expect(result.exitCode).toBe(0)
   expect(readFileSync(file,'utf8')).toBe(managed?source:content)
  }
 }finally{rmSync(temp,{recursive:true,force:true,maxRetries:5})}
})
