import {execFileSync} from 'node:child_process'
import {existsSync,mkdirSync,mkdtempSync,realpathSync,rmSync,statSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,join,parse,resolve} from 'node:path'
import {peerCard as siblingCard} from '../src/sibling-card'

const windows=process.platform==='win32'
const installed=windows&&process.env.LOCALAPPDATA?join(process.env.LOCALAPPDATA,'Programs','Tern','tern.com'):undefined
const executable=process.env.TERN_EXE||(installed&&existsSync(installed)?installed:Bun.which(windows?'tern.com':'tern'))
if(!executable)throw new Error('Set TERN_EXE to the native Tern CLI')
const tern=realpathSync(windows?resolve(executable).replace(/\.exe$/i,'.com'):executable)
if(windows&&!tern.toLowerCase().endsWith('.com'))throw new Error('Expected the native tern.com CLI')
if(!process.env.TERN_SMOKE_SHOTS)throw new Error('Set TERN_SMOKE_SHOTS to the screenshot directory')
const shots=resolve(process.env.TERN_SMOKE_SHOTS)
mkdirSync(shots,{recursive:true})
const root=mkdtempSync(join(resolve(tmpdir()),'tern-sibling-'))
try{
 const pkg=join(root,'relay-preview'),home=join(root,'home'),temp=join(root,'tmp'),run=join(root,'run')
 const paths={
  HOME:home,APPDATA:join(home,'AppData','Roaming'),LOCALAPPDATA:join(home,'AppData','Local'),
  TMPDIR:temp,TMP:temp,TEMP:temp,XDG_RUNTIME_DIR:run,XDG_CONFIG_HOME:join(home,'.config'),
  XDG_DATA_HOME:join(home,'.local','share'),XDG_STATE_HOME:join(home,'.local','state'),XDG_CACHE_HOME:join(home,'.cache'),
  TERN_CONFIG_DIR:join(root,'config'),TERN_BLOB_DIR:join(root,'blobs'),
 }
 for(const dir of new Set([pkg,...Object.values(paths)]))mkdirSync(dir,{recursive:true,mode:0o700})
 const id=basename(root),drive=parse(home).root.slice(0,-1)
 const env:NodeJS.ProcessEnv={...paths,USER:id,USERNAME:id,LOGNAME:id,PWD:root,
  ...(windows?{HOMEDRIVE:drive,HOMEPATH:home.slice(drive.length),STENCIL_GPU_API:'gl',TERN_DAEMON_SOCKET:`\\\\.\\pipe\\${id}`}:
   {SHELL:'/bin/sh',USERPROFILE:home,TERN_DAEMON_SOCKET:join(run,'daemon.sock')})}
 for(const key of ['PATH','LANG','LC_ALL','PATHEXT','SYSTEMROOT','WINDIR','COMSPEC','SYSTEMDRIVE','LIBGL_ALWAYS_SOFTWARE']){
  if(process.env[key])env[key]=process.env[key]
 }
 writeFileSync(join(pkg,'plugin.toml'),`schema = 1
id = "relay-preview"
name = "Relay Preview"
version = "0.1.0"
host = "host.luau"
window = "window.luau"

[[blocks]]
id = "sample"
title = "Sibling messages"
`)
 writeFileSync(join(pkg,'window.luau'),`tern.command({id="open", title="Open messages", run=function(cx)
 cx:new_block("relay-preview.sample", {}, "tab")
end})`)
 const messages=[
  {from:'bench',fromName:'BenchRun',to:'parser',toName:'Parser',body:'**Cold start** is down to `18 ms`. Can I drop the old baseline?'},
  {from:'parser',fromName:'Parser',to:'review',toName:'Review',body:'Does the new reader preserve the final newline?\n\nPlease check `parseLine` before I merge.'},
  {from:'parser',fromName:'Parser',to:'bench',toName:'BenchRun',body:'Keep both runs for comparison.\n\n- Warm: `4 ms`\n- Cold: `18 ms`\n- Report the median of five runs.'},
 ]
 for(const view of ['main','worker']){
  const at=Date.now()
  const cards=messages.map((message,index)=>{
   const id=`m_${index}`
   return siblingCard(id,{...message,id,at},view==='main'?'relay':message.from==='parser'?'outgoing':'incoming')
  })
  writeFileSync(join(pkg,'host.luau'),`local u = tern.ui
local function nodes(items)
 for i, item in ipairs(items) do
  item.p.key = item.id
  items[i] = u.node(item.k, item.p, item.c and nodes(item.c))
 end
 return items
end
local main = u.col(nodes(tern.json.decode(${JSON.stringify(JSON.stringify(cards))})))
tern.block.define("sample", {
 font = "sans",
 init = function() return {} end,
 view = function() return {main=main} end,
})`)
  const name=`sibling-${view}`,scenario=join(root,`${name}.txt`)
  writeFileSync(scenario,`size 740 720 1
plugins run plugin.relay-preview.open
${cards.map(card=>`expect-node ".sf-card[data-role='${card.p?.role}'] .sf-md[data-id$='${card.id}.body']"`).join('\n')}
shot wide-fresh
size 360 820 1
shot narrow-fresh
wait 4200
shot narrow-folded
size 740 720 1
shot wide-folded
`)
  execFileSync(tern,['plugin','test',pkg,scenario,'--out',shots],{cwd:root,env,timeout:90_000,stdio:'inherit'})
  for(const width of ['wide','narrow'])for(const state of ['fresh','folded'])for(const theme of ['','-dark']){
   const file=join(shots,name,`${width}-${state}${theme}.png`)
   if(!statSync(file).size)throw new Error(`Empty screenshot: ${file}`)
  }
 }
}finally{
 rmSync(root,{recursive:true,force:true,maxRetries:5})
}
