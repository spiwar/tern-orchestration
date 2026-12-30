import {existsSync,mkdirSync,mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,join,parse,resolve} from 'node:path'
import {smokeBridge} from './helpers/native-bridge'
import {smokePanel} from './helpers/native-panel'

const [target,...extra]=process.argv.slice(2)
if(extra.length||(target!==undefined&&target!=='panel'&&target!=='bridge'))throw new Error('Usage: bun run tests/smoke-tern-live.ts [panel|bridge]')

const windows=process.platform==='win32'
const installed=windows&&process.env.LOCALAPPDATA?join(process.env.LOCALAPPDATA,'Programs','Tern','tern.com'):undefined
const executable=process.env.TERN_EXE||(installed&&existsSync(installed)?installed:Bun.which(windows?'tern.com':'tern'))
if(!executable)throw new Error('Set TERN_EXE to the native Tern CLI')
const tern=realpathSync(windows?resolve(executable).replace(/\.exe$/i,'.com'):executable)
if(windows&&!tern.toLowerCase().endsWith('.com'))throw new Error('Expected the native tern.com CLI')

const cwd=process.cwd()
const shots=process.env.TERN_SMOKE_SHOTS?resolve(process.env.TERN_SMOKE_SHOTS):undefined
const root=mkdtempSync(join(resolve(tmpdir()),'tern-smoke-'))
try{
 const id=basename(root)
 const home=join(root,'home'),temp=join(root,'tmp'),run=join(root,'run')
 const agent=join(home,'.omp','agent'),config=join(root,'config')
 const paths={
  HOME:home,APPDATA:join(home,'AppData','Roaming'),LOCALAPPDATA:join(home,'AppData','Local'),
  TMPDIR:temp,TMP:temp,TEMP:temp,ZDOTDIR:home,
  XDG_RUNTIME_DIR:run,XDG_CONFIG_HOME:join(home,'.config'),XDG_DATA_HOME:join(home,'.local','share'),
  XDG_STATE_HOME:join(home,'.local','state'),XDG_CACHE_HOME:join(home,'.cache'),
  TERN_CONFIG_DIR:config,TERN_ORCH_DATA:join(config,'plugin-data','tern-orchestration'),TERN_BLOB_DIR:join(root,'blobs'),
  OMP_HOME:join(home,'.omp'),PI_CODING_AGENT_DIR:agent,OMP_AGENT_DIR:agent,
  AGENTS_HOME:join(home,'.agents'),SKILLS_DIR:join(home,'.agents','skills'),
  CODEX_HOME:join(home,'.codex'),CLAUDE_CONFIG_DIR:join(home,'.claude')
 }
 for(const dir of new Set(Object.values(paths)))mkdirSync(dir,{recursive:true,mode:0o700})
 const inherit=new Set([
  'PATH','LANG','LC_ALL',
  ...(windows?['PATHEXT','SYSTEMROOT','WINDIR','COMSPEC','SYSTEMDRIVE']:
   ['STENCIL_GPU','STENCIL_GPU_SPLIT','STENCIL_GL','STENCIL_GPU_API','LIBGL_ALWAYS_SOFTWARE'])
 ])
 for(const key of Object.keys(process.env)){
  if(!inherit.has(windows?key.toUpperCase():key))delete process.env[key]
 }
 Object.assign(process.env,paths,{
  USER:id,USERNAME:id,LOGNAME:id,PWD:root,TERN_EXE:tern,
  // Tern 1.0.7 hangs with a redirected Windows USERPROFILE; leaving it unset also skips sync_skill.
  ...(!windows?{SHELL:'/bin/sh',USERPROFILE:home}:{}),
  TERN_DAEMON_SOCKET:windows?`\\\\.\\pipe\\${id}`:join(run,'daemon.sock')
 })
 if(windows){
  const drive=parse(home).root.slice(0,-1)
  Object.assign(process.env,{HOMEDRIVE:drive,HOMEPATH:home.slice(drive.length)})
 }
 process.chdir(root)
 if(target!=='bridge'){
  console.log('Tern smoke: starting isolated panel test')
  await smokePanel(root,tern,paths.TERN_ORCH_DATA,shots)
  console.log('Tern smoke: panel passed')
 }
 if(target!=='panel'){
  console.log('Tern smoke: starting isolated loopback bridge')
  await smokeBridge(root,tern)
  console.log('Tern smoke: bridge passed')
 }
}finally{
 process.chdir(cwd)
 rmSync(root,{recursive:true,force:true,maxRetries:5})
}
