#!/usr/bin/env bun
import {defaultSettingsPath, resolveAgent, resolveClaudeCli} from './agent-registry'
import type {ShellHookOptions} from './shell-hook'
import {existsSync,mkdirSync,copyFileSync,readFileSync,writeFileSync,renameSync,rmSync,readdirSync} from 'node:fs'
import {join,dirname} from 'node:path'
import {homedir} from 'node:os'
import {fileURLToPath} from 'node:url'
const root=dirname(dirname(fileURLToPath(import.meta.url)))
const args=process.argv.slice(2),cmd=args[0]
function opt(name:string,def=''){const i=args.indexOf('--'+name);return i>=0?args[i+1]:def}
function dataDirOpt(){return opt('data-dir',join(process.env.TERN_ORCH_DATA??join(process.cwd(),'.data')))}

export {defaultSettingsPath,ternSettingsPath} from './agent-registry'
function findBun(){if(process.env.TERN_ORCH_BUN)return process.env.TERN_ORCH_BUN;if(process.platform==='win32'){const p=join(process.env.APPDATA??join(homedir(),'AppData','Roaming'),'npm','node_modules','bun','bin','bun.exe');if(existsSync(p))return p}return 'bun'}
export function readSettings(path:string){return existsSync(path)?JSON.parse(readFileSync(path,'utf8')):{}}
function atomicWrite(path:string,text:string){mkdirSync(dirname(path),{recursive:true});const tmp=path+'.tmp-'+process.pid;writeFileSync(tmp,text);renameSync(tmp,path)}
function upsertMcp(settings:any,entry:any){
 settings.agents??={};settings.agents.mcp??=[]
 if(Array.isArray(settings.agents.mcp)){settings.agents.mcp=settings.agents.mcp.filter((x:any)=>x.name!=='tern-orchestration');settings.agents.mcp.push(entry)}
 else settings.agents.mcp['tern-orchestration']=entry
 return settings
}
export function mcpEntry(bunExe:string,cliPath:string){
 return{name:'tern-orchestration',enabled:true,transport:'stdio',command:bunExe,args:['run',cliPath,'mcp'],env:{
  TERN_PANE:'${TERN_PANE}',
  TERN_WINDOW_KEY:'${TERN_WINDOW_KEY}',
  TERN_ORCH_BROKER:'${TERN_ORCH_BROKER}',
  TERN_ORCH_CONNECTION:'${TERN_ORCH_CONNECTION}',
  TERN_ORCH_VISUAL_HINT:'${TERN_ORCH_VISUAL_HINT}',
  TERN_ORCH_VISUALS:'${TERN_ORCH_VISUALS}',
  TERN_EMOJI_GUIDANCE:'${TERN_EMOJI_GUIDANCE}',
  COPILOT_CUSTOM_INSTRUCTIONS_DIRS:'${COPILOT_CUSTOM_INSTRUCTIONS_DIRS}',
 }}
}
export function ternExe(){if(process.platform==='win32'){const p=join(process.env.LOCALAPPDATA??join(homedir(),'AppData','Local'),'Programs','Tern','tern.com');if(existsSync(p))return p}return 'tern'}
async function runTern(args:string[]){const p=Bun.spawn({cmd:[ternExe(),...args],stdout:'pipe',stderr:'pipe',windowsHide:true});const rc=await p.exited;const stderr=await new Response(p.stderr).text();if(rc!==0)throw new Error(`tern ${args.join(' ')} failed (${rc}): ${stderr}`);return{rc,stderr}}
function skillRoots(){const home=homedir();return [join(home,'.agents'),join(home,'.gemini','config')]}
const skills=[['tern-orchestration','skill'],['tern-visuals','skill/visuals']] as const
function ownedSkill(name:string,file:string){
 if(name==='tern-orchestration'||!existsSync(file))return true
 const frontmatter=readFileSync(file,'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---/)
 return !!frontmatter&&/^  managed-by: tern-orchestration\r?$/m.test(frontmatter[1])
}
function copyReferences(sourceDir:string,dir:string){
 const references=join(sourceDir,'references')
 if(!existsSync(references))return
 const target=join(dir,'references')
 for(const entry of readdirSync(references,{withFileTypes:true})){
  if(!entry.isFile())continue
  mkdirSync(target,{recursive:true})
  copyFileSync(join(references,entry.name),join(target,entry.name))
 }
}
function defaultOmpDir(){return process.env.PI_CODING_AGENT_DIR||join(homedir(),'.omp','agent')}
function ompExtensionPath(ompDir:string){return join(ompDir,'extensions','tern-orchestration.ts')}
export async function install(settingsPath=defaultSettingsPath(),skipLink=false,skipSkill=false,ompDir=defaultOmpDir(),shellHookOptions?:ShellHookOptions){
 const settings=readSettings(settingsPath),cliPath=join(root,'src','cli.ts'),bunExe=findBun()
 if(!existsSync(settingsPath+'.tern-orch.bak')&&existsSync(settingsPath))copyFileSync(settingsPath,settingsPath+'.tern-orch.bak')
 upsertMcp(settings,mcpEntry(bunExe,cliPath));if(Array.isArray(settings.plugins_disabled))settings.plugins_disabled=settings.plugins_disabled.filter((x:string)=>x!=='tern-orchestration')
 atomicWrite(settingsPath,JSON.stringify(settings,null,2))
 if(!skipSkill){
  const [agents,gemini]=skillRoots()
  for(const base of existsSync(gemini)?[agents,gemini]:[agents])for(const [name,source] of skills){
   const dir=join(base,'skills',name),file=join(dir,'SKILL.md')
   if(!ownedSkill(name,file))continue
   if(name==='tern-visuals'&&process.env.TERN_ORCH_VISUALS==='0'){rmSync(file,{force:true});continue}
   mkdirSync(dir,{recursive:true})
   copyFileSync(join(root,source,'SKILL.md'),file)
   copyReferences(join(root,source),dir)
  }
 }
 if(existsSync(ompDir)){
  const path=ompExtensionPath(ompDir)
  mkdirSync(dirname(path),{recursive:true})
  copyFileSync(join(root,'omp-extension','tern-orchestration.ts'),path)
 }
 const {syncShellHook}=await import('./shell-hook')
 syncShellHook(shellHookOptions)
 if(!skipLink)await runTern(['plugin','link',root])
 return{settingsPath,installed:true}
}
export async function uninstall(settingsPath=defaultSettingsPath(),skipLink=false,skipSkill=false,ompDir=defaultOmpDir(),shellHookOptions?:ShellHookOptions){
 const settings=readSettings(settingsPath)
 if(Array.isArray(settings?.agents?.mcp))settings.agents.mcp=settings.agents.mcp.filter((x:any)=>x.name!=='tern-orchestration')
 else if(settings?.agents?.mcp)delete settings.agents.mcp['tern-orchestration']
 atomicWrite(settingsPath,JSON.stringify(settings,null,2))
 if(!skipLink)await runTern(['plugin','unlink','tern-orchestration'])
 if(!skipSkill){
  for(const base of skillRoots())for(const [name] of skills){
   const dir=join(base,'skills',name),file=join(dir,'SKILL.md')
   if(name==='tern-orchestration')rmSync(dir,{recursive:true,force:true})
   else if(ownedSkill(name,file))rmSync(file,{force:true})
  }
 }
 rmSync(ompExtensionPath(ompDir),{force:true})
 const {removeShellHook}=await import('./shell-hook')
 removeShellHook(shellHookOptions)
 return{settingsPath,installed:false}
}


async function main(){
 if(cmd==='broker'){
  const {createBroker}=await import('./broker')
  const {BrokerAlreadyRunningError}=await import('./broker-lock')
  const dataDir=dataDirOpt()
  try{
   const b=await createBroker({dataDir,settingsPath:opt('settings',defaultSettingsPath()),port:Number(opt('port','0')),remoteTern:ternExe(),onShutdown:()=>process.exit(0)})
   void b.warmCatalog()
   console.log(JSON.stringify({url:b.url,pid:process.pid,epoch:b.epoch,dataDir}))
   await new Promise(()=>{})
  }catch(error){
   if(!(error instanceof BrokerAlreadyRunningError))throw error
   console.error(JSON.stringify({ok:false,error:error.message,incumbent:error.incumbent}))
   process.exitCode=1
  }
 }
 else if(cmd==='ensure-broker'){
  const {ensureBroker}=await import('./broker-lock')
  console.log(JSON.stringify(await ensureBroker({dataDir:dataDirOpt(),cliPath:fileURLToPath(import.meta.url),settingsPath:opt('settings')||undefined})))
 }
 else if(cmd==='broker-stop'){
  const {stopBroker}=await import('./broker-lock')
  console.log(JSON.stringify(await stopBroker(dataDirOpt())))
 }
 else if(cmd==='tsp-wrap'){
  const i=args.indexOf('--')
  const options=args.slice(1,i)
  const command=args.slice(i+1)
  if(options.includes('--omp-args')){
   const ompArgs:unknown=JSON.parse(process.env.TERN_ORCH_OMP_ARGS??'null')
   delete process.env.TERN_ORCH_OMP_ARGS
   if(!Array.isArray(ompArgs)||!ompArgs.every(arg=>typeof arg==='string'))throw new Error('Expected a list of omp arguments')
   command.push(...ompArgs)
   if(options.includes('--omp-forward')){
    process.exitCode=await Bun.spawn(command,{stdin:'inherit',stdout:'inherit',stderr:'inherit'}).exited
    return
   }
  }
  const effortIndex=options.indexOf('--orch-effort')
  const effort=effortIndex>=0?options[effortIndex+1]:undefined
  if(effort)process.env.TERN_ORCH_EFFORT=effort
  const {runTspWrap}=await import('./tsp-proxy')
  await runTspWrap(command)
 }
 else if(cmd==='visual-launch'||cmd==='visual-bridge'){
  const automatic=cmd==='visual-launch'
  const agent=automatic?process.env.TERN_ORCH_VISUAL_AGENT:args[1]
  const i=automatic?1:2
  if(!agent||args[i]!=='--'||!args[i+1])throw new Error('Usage: cli.ts visual-bridge <agent> -- <command> [args]')
  const command=args.slice(i+1)
  if(automatic&&process.env.TERN_ORCH_VISUAL_PATH){
   const path=process.env.TERN_ORCH_VISUAL_PATH
   if(process.platform==='win32')delete process.env.Path
   process.env.PATH=path
  }
  delete process.env.TERN_ORCH_VISUAL_AGENT
  delete process.env.TERN_ORCH_VISUAL_PATH
  delete process.env.TERN_ORCH_VISUAL_EXE
  const {restoreTernConfigDir}=await import('./steering-bridge')
  const {gatewayEnabled,isVisualAdapter}=await import('./visual-guidance')
  restoreTernConfigDir()
  if(!process.env.TERN_ORCH_CONNECTION||!gatewayEnabled(process.env,agent)||automatic&&!isVisualAdapter(agent,command.slice(1))){
   if(agent.toLowerCase()==='copilot'&&process.env.TERN_ORCH_COPILOT_BRIDGED!=='1'&&command.slice(1).includes('--acp')){
    const {runCopilotAcpBridge}=await import('./copilot-acp-bridge')
    process.exitCode=await runCopilotAcpBridge(command,{visuals:false})
   }else{
    const {TERN_ORCH_MCP_URL,TERN_ORCH_MCP_TOKEN,...env}=process.env
    process.exitCode=await Bun.spawn(command,{stdin:'inherit',stdout:'inherit',stderr:'inherit',env}).exited
   }
  }else{
   const {runVisualBridge}=await import('./visual-bridge')
   process.exitCode=await runVisualBridge(agent,command)
  }
 }
 else if(cmd==='copilot-acp-bridge'){
  if(args[1]!=='--'||!args[2])throw new Error('Usage: copilot-acp-bridge -- <real-copilot> [args]')
  const visuals=process.env.TERN_ORCH_VISUALS!=='0'&&(!!process.env.TERN_ORCH_CONNECTION||process.env.TERN_ORCH_VISUALS==='1')
  const {runCopilotAcpBridge}=await import('./copilot-acp-bridge')
  process.exitCode=await runCopilotAcpBridge(args.slice(2),{visuals})
 }
 else if(cmd==='mcp'){
  const {serveMcp}=await import('./mcp-server')
  await serveMcp()
 }
 else if(cmd==='agent-cli'){
  const rest=args.slice(2),auth=rest[0]?.toLowerCase()==='auth'&&(rest[1]?.toLowerCase()==='login'||rest[1]?.toLowerCase()==='status')
  let command:string[],env:Record<string,string|undefined>=process.env
  if(args[1]?.toLowerCase()==='claude'&&auth){
   const cli=resolveClaudeCli()
   if(!cli)throw new Error('Claude CLI executable not found for auth. Add Claude Code to PATH, set CLAUDE_CODE_EXECUTABLE, or install the Tern Claude adapter with its bundled SDK binary.')
   command=[cli,...rest]
  }else{
   const agent=resolveAgent(args[1])
   if(agent.source!=='custom')throw new Error(`The ${agent.id} CLI executable was not found on PATH`)
   command=[agent.command,...agent.args,...rest]
   env={...process.env,...agent.env,TERN_ORCH_TSP_WRAPPED:'1'}
  }
  process.exitCode=await Bun.spawn(command,{stdin:'inherit',stdout:'inherit',stderr:'inherit',env}).exited
 }
 else if(cmd==='install'||cmd==='uninstall'){
  const operation=cmd==='install'?install:uninstall
  const shellHookOptions=args.includes('--skip-shell-hook')?{profilePaths:[]}:undefined
  console.log(JSON.stringify(await operation(opt('settings',defaultSettingsPath()),args.includes('--skip-link'),args.includes('--skip-skill'),opt('omp-dir',defaultOmpDir()),shellHookOptions)))
 }
 else if(cmd==='sync-shell-hook'){
  const {syncShellHook}=await import('./shell-hook')
  syncShellHook()
 }
 else if(cmd==='remove-shell-hook'){
  const {removeShellHook}=await import('./shell-hook')
  removeShellHook()
 }
 else if(cmd==='status'||cmd==='doctor'){const broker=process.env.TERN_ORCH_BROKER;console.log(JSON.stringify({ok:true,broker:broker&&existsSync(broker)?{...JSON.parse(readFileSync(broker,'utf8')),hostToken:undefined,token:undefined}:null,bun:Bun.version,platform:process.platform}))}
 else if(['list','delegate','send','read','reply','stop','handoff','read-handoff'].includes(cmd)){
  const {callTool}=await import('./mcp-server');const map:any={list:'list_agents',delegate:'delegate_task',send:'send_to_worker',read:'read_worker',reply:'reply_to_worker',stop:'stop_worker',handoff:'handoff_session','read-handoff':'read_handoff'};const payload=args[1]?JSON.parse(args[1]):{};console.log(JSON.stringify(await callTool(map[cmd],payload),null,2))
 }else console.error('usage: cli.ts broker|ensure-broker|broker-stop|tsp-wrap -- <cmd>|copilot-acp-bridge -- <real-copilot>|mcp|install|uninstall|sync-shell-hook|remove-shell-hook|status|doctor|list|delegate|send|read|reply|stop|handoff|read-handoff')
}
if(import.meta.main)await main()
