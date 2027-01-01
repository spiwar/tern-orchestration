import { execFile } from 'node:child_process'
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { smokeOverseer } from './overseer-native'

const repo=fileURLToPath(new URL('../../',import.meta.url))

export async function smokePanel(root:string,tern:string,dataDir:string,exportDir?:string){
 const panel=join(root,'panel')
 const pkg=join(panel,'package')
 const shots=join(panel,'shots')
 async function run(name:string,script:string,captures:string[]){
  const scenario=join(panel,`${name}.txt`)
  writeFileSync(scenario,script)
  const files=captures.flatMap(name=>[`${name}.png`,`${name}-dark.png`])
  try{
   await promisify(execFile)(tern,['plugin','test',pkg,scenario,'--out',shots],{
    cwd:panel,
    timeout:90_000,
    env:{
     ...process.env,
     ...(process.platform==='win32'?{STENCIL_GPU_API:'gl'}:{}),
     TERN_ORCH_BUN:process.execPath,
     TERN_ORCH_DATA:dataDir,
    },
   })
  }catch(error){
   const destination=exportDir??mkdtempSync(join(dirname(root),'tern-smoke-shots-'))
   mkdirSync(destination,{recursive:true})
   const saved=[]
   for(const file of files){
    const shot=join(shots,name,file)
    if(await Bun.file(shot).exists()){
     copyFileSync(shot,join(destination,file))
     saved.push(file)
    }
   }
   const output=error instanceof Error?[error.message,'stderr' in error?error.stderr:'','stdout' in error?error.stdout:''].join('\n'):''
   const line=output.match(/\.txt:(\d+)/)?.[1]
   const step=line?`:${line} ${script.split('\n')[Number(line)-1]}`:''
   const details=saved.length?`shots: ${basename(destination)}/${saved.join(', ')}`:'no screenshots captured'
   const cause=output.match(/` failed: ([^\r\n]*)/)?.[1]
   if(exportDir)console.error(output.split('\n').filter(line=>/plugin|failed:|error|WARN/.test(line)&&!line.includes('token=')).slice(-10).join('\n'))
   throw new Error(`Tern plugin test failed at ${name}${step} (${details})${cause?`: ${cause}`:''}`)
  }
  if(exportDir)mkdirSync(exportDir,{recursive:true})
  for(const file of files){
   const shot=join(shots,name,file)
   const image=statSync(shot,{throwIfNoEntry:false})
   if(!image?.isFile()||!image.size)throw new Error(`Missing panel screenshot: ${file}`)
   if(exportDir)copyFileSync(shot,join(exportDir,file))
  }
 }
 mkdirSync(join(pkg,'plugin','icons'),{recursive:true})
 try{
  cpSync(join(repo,'plugin','icons'),join(pkg,'plugin','icons'),{recursive:true})
  for(const file of ['plugin.toml','plugin/workers.css','plugin/overseer-view.luau','plugin/preferences.luau','plugin/settings-view.luau']){
   copyFileSync(join(repo,file),join(pkg,file))
  }
  const guard=`do
 local data = string.lower(string.gsub(tern.plugin.data, "\\\\", "/")) .. "/"
 assert(string.find(data, "/${basename(root).toLowerCase()}/", 1, true), "Plugin data outside smoke profile")
end
`
  for(const file of ['plugin/host.luau','plugin/window.luau']){
   writeFileSync(join(pkg,file),guard+readFileSync(join(repo,file),'utf8'))
  }
  await run('workers',`size 1080 760 1
plugins run plugin.tern-orchestration.open_panel
plugins expect "Workers"
plugins expect "to broker"
expect-node ".sf-tab.on[data-tab='all']"
click ".sf-tab[data-tab='history']"
expect-node ".sf-tab.on[data-tab='history']"
click ".sf-tab[data-tab='overseer']"
expect-node ".sf-tab.on[data-tab='overseer']"
plugins expect "Orchestration broker is not running"
shot overseer
size 442 850 1
click ".sf-tab[data-tab='settings']"
expect-node ".sf-tab.on[data-tab='settings']"
expect-node ".sf-switch.on[data-id$='settings-remember']"
shot settings
size 360 850 1
shot settings-narrow
size 442 1200 1
click ".sf-button[data-id$='settings-advanced']"
plugins expect "Executable paths"
expect-node ".sf-button[data-id$='settings-back']"
size 442 850 1
shot advanced
size 360 850 1
shot advanced-narrow
click ".sf-button[data-id$='settings-back']"
expect-node ".sf-switch.on[data-id$='settings-remember']"
click ".sf-switch[data-id$='settings-remember']"
expect-node ".sf-button[data-id$='settings-reset-remember']"
close
plugins run plugin.tern-orchestration.open_panel
expect-node ".sf-tab.on[data-tab='all']"
click ".sf-tab[data-tab='settings']"
expect-node ".sf-switch[data-id$='settings-remember']:not(.on)"
expect-node ".sf-button[data-id$='settings-reset-remember']"
click ".sf-button[data-id$='settings-reset-remember']"
expect-node ".sf-switch.on[data-id$='settings-remember']"
size 442 1200 1
click ".sf-button[data-id$='settings-overseer']"
expect-node ".sf-tab.on[data-tab='overseer']"
plugins expect "Orchestration broker is not running"
click ".sf-tab[data-tab='all']"
plugins expect "to broker"
`,['overseer','settings','settings-narrow','advanced','advanced-narrow'])
  cpSync(join(repo,'omp-extension'),join(pkg,'omp-extension'),{recursive:true})
  cpSync(join(repo,'src'),join(pkg,'src'),{recursive:true})
  const host=join(pkg,'plugin','host.luau')
  writeFileSync(host,`${guard}do
 local path = tern.plugin.data .. "/broker.json"
 local descriptor = tern.fs.read(${JSON.stringify(join(dataDir,'broker.json'))}, 65536)
 local function verify()
  assert(tern.fs.read(path, 65536) == descriptor, "Unexpected plugin broker")
 end
 if tern.fs.exists(path) then
  verify()
 else
  local ok, pending = pcall(tern.fs.write, path, descriptor)
  if not ok then error(pending, 0) end
  if pending == nil then verify()
  else pending:next(function(_, err)
   assert(not err, "Broker seed failed: " .. tostring(err))
   verify()
  end) end
 end
end
${readFileSync(join(repo,'plugin/host.luau'),'utf8')}`)
  await smokeOverseer(root,dataDir,run)
 }finally{
  rmSync(pkg,{recursive:true,force:true})
 }
}
