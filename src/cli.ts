#!/usr/bin/env bun
import {createBroker} from './broker'
import {serveMcp} from './mcp-server'
import {runTspWrap} from './tsp-proxy'
import {runCopilotAcpBridge} from './copilot-acp-bridge'
import {defaultSettingsPath,resolveAgent} from './agent-registry'
import {syncShellHook,removeShellHook,type ShellHookOptions} from './shell-hook'
import {existsSync,mkdirSync,copyFileSync,readFileSync,writeFileSync,renameSync,rmSync} from 'node:fs'
import {join,dirname} from 'node:path'
import {homedir} from 'node:os'
import {fileURLToPath} from 'node:url'
const root=dirname(dirname(fileURLToPath(import.meta.url)))
const args=process.argv.slice(2),cmd=args[0]
function opt(name:string,def=''){const i=args.indexOf('--'+name);return i>=0?args[i+1]:def}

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
export function mcpEntry(bunExe:string,cliPath:string){return{name:'tern-orchestration',enabled:true,transport:'stdio',command:bunExe,args:['run',cliPath,'mcp'],env:{TERN_PANE:'${TERN_PANE}',TERN_WINDOW_KEY:'${TERN_WINDOW_KEY}',TERN_ORCH_BROKER:'${TERN_ORCH_BROKER}'}}}
export function ternExe(){if(process.platform==='win32'){const p=join(process.env.LOCALAPPDATA??join(homedir(),'AppData','Local'),'Programs','Tern','tern.com');if(existsSync(p))return p}return 'tern'}
async function runTern(args:string[]){const p=Bun.spawn({cmd:[ternExe(),...args],stdout:'pipe',stderr:'pipe'});const rc=await p.exited;const stderr=await new Response(p.stderr).text();if(rc!==0)throw new Error(`tern ${args.join(' ')} failed (${rc}): ${stderr}`);return{rc,stderr}}
function skillRoots(){const home=homedir();return [join(home,'.agents'),join(home,'.gemini','config')]}
function skillDir(base:string){return join(base,'skills','tern-orchestration')}
function defaultOmpDir(){return process.env.PI_CODING_AGENT_DIR||join(homedir(),'.omp','agent')}
function ompExtensionPath(ompDir:string){return join(ompDir,'extensions','tern-orchestration.ts')}
export async function install(settingsPath=defaultSettingsPath(),skipLink=false,skipSkill=false,ompDir=defaultOmpDir(),shellHookOptions?:ShellHookOptions){
 const settings=readSettings(settingsPath),cliPath=join(root,'src','cli.ts'),bunExe=findBun()
 if(!existsSync(settingsPath+'.tern-orch.bak')&&existsSync(settingsPath))copyFileSync(settingsPath,settingsPath+'.tern-orch.bak')
 upsertMcp(settings,mcpEntry(bunExe,cliPath));if(Array.isArray(settings.plugins_disabled))settings.plugins_disabled=settings.plugins_disabled.filter((x:string)=>x!=='tern-orchestration')
 atomicWrite(settingsPath,JSON.stringify(settings,null,2))
 if(!skipSkill){
  const [agents,gemini]=skillRoots()
  for(const base of existsSync(gemini)?[agents,gemini]:[agents]){
   const dir=skillDir(base)
   mkdirSync(dir,{recursive:true})
   copyFileSync(join(root,'skill','SKILL.md'),join(dir,'SKILL.md'))
  }
 }
 if(existsSync(ompDir)){
  const path=ompExtensionPath(ompDir)
  mkdirSync(dirname(path),{recursive:true})
  copyFileSync(join(root,'omp-extension','tern-orchestration.ts'),path)
 }
 syncShellHook(shellHookOptions)
 if(!skipLink)await runTern(['plugin','link',join(root,'plugin')])
 return{settingsPath,installed:true}
}
export async function uninstall(settingsPath=defaultSettingsPath(),skipLink=false,skipSkill=false,ompDir=defaultOmpDir(),shellHookOptions?:ShellHookOptions){
 const settings=readSettings(settingsPath)
 if(Array.isArray(settings?.agents?.mcp))settings.agents.mcp=settings.agents.mcp.filter((x:any)=>x.name!=='tern-orchestration')
 else if(settings?.agents?.mcp)delete settings.agents.mcp['tern-orchestration']
 atomicWrite(settingsPath,JSON.stringify(settings,null,2))
 if(!skipLink)await runTern(['plugin','unlink','tern-orchestration'])
 if(!skipSkill){
  for(const base of skillRoots())rmSync(skillDir(base),{recursive:true,force:true})
 }
 rmSync(ompExtensionPath(ompDir),{force:true})
 removeShellHook(shellHookOptions)
 return{settingsPath,installed:false}
}

async function main(){
 if(cmd==='broker'){const dataDir=opt('data-dir',join(process.env.TERN_ORCH_DATA??join(process.cwd(),'.data')));const b=await createBroker({dataDir,settingsPath:opt('settings',defaultSettingsPath()),port:Number(opt('port','0'))});void b.warmCatalog();console.log(JSON.stringify({url:b.url,token:b.token,dataDir}));await new Promise(()=>{})}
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
  const effortIndex=options.indexOf('--orch-effort'),agentIndex=options.indexOf('--orch-agent')
  const effort=effortIndex>=0?options[effortIndex+1]:undefined
  if(effort){
   process.env.TERN_ORCH_EFFORT=effort
   if(agentIndex>=0&&options[agentIndex+1]?.toLowerCase()==='codex'){
    let config:Record<string,unknown>={}
    try{
     const existing=JSON.parse(process.env.CODEX_CONFIG??'{}')
     if(existing&&typeof existing==='object'&&!Array.isArray(existing))config=existing
    }catch{}
    process.env.CODEX_CONFIG=JSON.stringify({...config,model_reasoning_effort:effort})
   }
  }
  await runTspWrap(command)
 }
 else if(cmd==='copilot-acp-bridge'){
  if(args[1]!=='--'||!args[2])throw new Error('Usage: copilot-acp-bridge -- <real-copilot> [args]')
  process.exitCode=await runCopilotAcpBridge(args.slice(2))
 }
 else if(cmd==='mcp')await serveMcp()
 else if(cmd==='agent-cli'){
  const agent=resolveAgent(args[1])
  if(agent.source!=='custom')throw new Error(`The ${agent.id} CLI executable was not found on PATH`)
  process.exitCode=await Bun.spawn([agent.command,...args.slice(2)],{stdin:'inherit',stdout:'inherit',stderr:'inherit',env:{...process.env,...agent.env,TERN_ORCH_TSP_WRAPPED:'1'}}).exited
 }
 else if(cmd==='install'||cmd==='uninstall'){
  const operation=cmd==='install'?install:uninstall
  const shellHookOptions=args.includes('--skip-shell-hook')?{profilePaths:[]}:undefined
  console.log(JSON.stringify(await operation(opt('settings',defaultSettingsPath()),args.includes('--skip-link'),args.includes('--skip-skill'),opt('omp-dir',defaultOmpDir()),shellHookOptions)))
 }
 else if(cmd==='sync-shell-hook')syncShellHook()
 else if(cmd==='remove-shell-hook')removeShellHook()
 else if(cmd==='status'||cmd==='doctor'){const broker=process.env.TERN_ORCH_BROKER;console.log(JSON.stringify({ok:true,broker:broker&&existsSync(broker)?JSON.parse(readFileSync(broker,'utf8')):null,bun:Bun.version,platform:process.platform}))}
 else if(['list','delegate','send','read','reply','stop','handoff','read-handoff'].includes(cmd)){
  const {callTool}=await import('./mcp-server');const map:any={list:'list_agents',delegate:'delegate_task',send:'send_to_worker',read:'read_worker',reply:'reply_to_worker',stop:'stop_worker',handoff:'handoff_session','read-handoff':'read_handoff'};const payload=args[1]?JSON.parse(args[1]):{};console.log(JSON.stringify(await callTool(map[cmd],payload),null,2))
 }else console.error('usage: cli.ts broker|tsp-wrap -- <cmd>|copilot-acp-bridge -- <real-copilot>|mcp|install|uninstall|sync-shell-hook|remove-shell-hook|status|doctor|list|delegate|send|read|reply|stop|handoff|read-handoff')
}
if(import.meta.main)await main()
