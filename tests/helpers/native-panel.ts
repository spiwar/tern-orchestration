import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo=fileURLToPath(new URL('../../',import.meta.url))

export async function smokePanel(root:string,tern:string){
 const panel=join(root,'panel')
 const pkg=join(panel,'package')
 const shots=join(panel,'shots')
 const scenario=join(panel,'workers.txt')
 mkdirSync(join(pkg,'plugin','icons'),{recursive:true})
 try{
  cpSync(join(repo,'plugin','icons'),join(pkg,'plugin','icons'),{recursive:true})
  for(const file of ['plugin.toml','plugin/host.luau','plugin/window.luau']){
   copyFileSync(join(repo,file),join(pkg,file))
  }
  writeFileSync(scenario,`size 1080 760 1
plugins run plugin.tern-orchestration.open_panel
plugins expect "Workers"
plugins expect "to broker"
expect-node ".sf-tab.on[data-tab='all']"
click ".sf-tab[data-tab='history']"
expect-node ".sf-tab.on[data-tab='history']"
click ".sf-tab[data-tab='monitor']"
expect-node ".sf-tab.on[data-tab='monitor']"
plugins expect "Session and fleet supervision"
plugins expect "Monitor: Orchestration broker is not running"
shot monitor
`)
  execFileSync(tern,['plugin','test',pkg,scenario,'--out',shots],{
   cwd:panel,
   env:{
    ...process.env,
    ...(process.platform==='win32'?{STENCIL_GPU_API:'gl'}:{}),
    TERN_ORCH_BUN:process.execPath,
    TERN_ORCH_DATA:join(panel,'data'),
    PI_CODING_AGENT_DIR:join(panel,'omp'),
   },
   stdio:'inherit',
  })
  for(const file of ['monitor.png','monitor-dark.png']){
   const shot=join(shots,'workers',file)
   const image=statSync(shot)
   if(!image.isFile()||!image.size)throw new Error(`Missing Monitor screenshot: ${shot}`)
  }
 }finally{
  rmSync(pkg,{recursive:true,force:true})
 }
}
