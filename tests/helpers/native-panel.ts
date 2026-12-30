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
   throw new Error(`Tern plugin test failed at ${name}${step} (${details})`)
  }
  if(exportDir)mkdirSync(exportDir,{recursive:true})
  for(const file of files){
   const shot=join(shots,name,file)
   const image=statSync(shot,{throwIfNoEntry:false})
   if(!image?.isFile()||!image.size)throw new Error(`Missing Overseer screenshot: ${file}`)
   if(exportDir)copyFileSync(shot,join(exportDir,file))
  }
 }
 mkdirSync(join(pkg,'plugin','icons'),{recursive:true})
 try{
  cpSync(join(repo,'plugin','icons'),join(pkg,'plugin','icons'),{recursive:true})
  for(const file of ['plugin.toml','plugin/host.luau','plugin/window.luau','plugin/overseer-view.luau']){
   copyFileSync(join(repo,file),join(pkg,file))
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
plugins expect "Session and fleet supervision"
shot overseer
plugins expect "Overseer: Orchestration broker is not running"
`,['overseer'])
  cpSync(join(repo,'src'),join(pkg,'src'),{recursive:true})
  const host=join(pkg,'plugin','host.luau')
  writeFileSync(host,`do
 local data = string.lower(string.gsub(tern.plugin.data, "\\\\", "/")) .. "/"
 assert(string.find(data, "/${basename(root).toLowerCase()}/", 1, true), "Plugin data outside smoke profile")
 local path = tern.plugin.data .. "/broker.json"
 local descriptor = tern.fs.read(${JSON.stringify(join(dataDir,'broker.json'))}, 65536)
 if not tern.fs.exists(path) then tern.fs.write(path, descriptor) end
 assert(tern.fs.read(path, 65536) == descriptor, "Unexpected plugin broker")
end
${readFileSync(host,'utf8')}`)
  await smokeOverseer(root,dataDir,run)
 }finally{
  rmSync(pkg,{recursive:true,force:true})
 }
}
