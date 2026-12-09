import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'
export async function createWorktree(repo:string,name:string){
 const dir=mkdtempSync(join(tmpdir(),`tern-orch-${name}-`))
 const p=Bun.spawn({cmd:['git','-C',repo,'worktree','add','-b',`tern-orch-${name}`,dir],stdout:'pipe',stderr:'pipe'})
 const rc=await p.exited
 if(rc!==0)throw new Error(await new Response(p.stderr).text())
 return dir
}
export async function removeWorktree(repo:string,dir:string){
 const gp=Bun.spawn({cmd:['git','-C',dir,'rev-parse','--git-common-dir'],stdout:'pipe',stderr:'ignore'})
 const common=(await new Response(gp.stdout).text()).trim();await gp.exited
 const main=common.endsWith('.git')?dirname(common):repo
 const p=Bun.spawn({cmd:['git','-C',main,'worktree','remove','--force',dir],stdout:'ignore',stderr:'ignore'})
 await p.exited
}
