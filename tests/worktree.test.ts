import {afterEach,expect,test} from 'bun:test'
import {existsSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createWorktree,inspectWorktree,releaseWorktree,removeWorktree,worktreeDiffSummary} from '../src/worktree'

const dirs:string[]=[]
afterEach(()=>{
 for(const dir of dirs.splice(0).reverse())rmSync(dir,{recursive:true,force:true})
})
function tempDir(){
 const dir=mkdtempSync(join(tmpdir(),'orch-worktree-test-'))
 dirs.push(dir)
 return dir
}
function remember(dir:string){
 dirs.push(dir)
 return dir
}
async function git(cwd:string,args:string[]){
 const p=Bun.spawn({cmd:['git','-C',cwd,...args],stdout:'pipe',stderr:'pipe'})
 const [code,stdout,stderr]=await Promise.all([p.exited,new Response(p.stdout).text(),new Response(p.stderr).text()])
 if(code!==0)throw new Error(`git ${args.join(' ')} failed: ${stderr||stdout}`)
 return stdout.trim()
}
async function commit(cwd:string,message:string){
 await git(cwd,['add','.'])
 await git(cwd,['commit','-m',message])
 return git(cwd,['rev-parse','HEAD'])
}
async function repository(){
 const repo=tempDir()
 await git(repo,['init','-b','main'])
 await git(repo,['config','user.name','Test User'])
 await git(repo,['config','user.email','test@example.invalid'])
 writeFileSync(join(repo,'tracked.txt'),'one\n')
 const head=await commit(repo,'initial')
 return {repo,head}
}
async function worktree(repo:string,name='worker'){
 return remember(await createWorktree(repo,name))
}

test('createWorktree remains backwards compatible and inspectWorktree reports a clean branch',async()=>{
 const {repo,head}=await repository()
 const path=await worktree(repo,'compatible')
 expect(await inspectWorktree(path,'main')).toMatchObject({
  exists:true,path,branch:'tern-orch-compatible',head,baseRef:'main',dirty:false,
  modifiedCount:0,untrackedCount:0,aheadCount:0,behindCount:0,
 })
 await removeWorktree(repo,path)
 expect(existsSync(path)).toBe(false)
},10000)

test('createWorktree accepts a branch and base ref',async()=>{
 const {repo,head}=await repository()
 writeFileSync(join(repo,'second.txt'),'two\n')
 const second=await commit(repo,'second')
 const path=remember(await createWorktree(repo,'custom',{branch:'feature/custom',baseRef:head}))
 expect(await inspectWorktree(path,head)).toMatchObject({exists:true,branch:'feature/custom',head,behindCount:0,aheadCount:0})
 expect(head).not.toBe(second)
 await removeWorktree(repo,path)
},10000)

test('inspectWorktree counts dirty files plus ahead and behind commits',async()=>{
 const {repo}=await repository()
 const path=await worktree(repo,'counts')
 writeFileSync(join(path,'tracked.txt'),'changed\n')
 writeFileSync(join(path,'untracked.txt'),'new\n')
 expect(await inspectWorktree(path,'main')).toMatchObject({dirty:true,modifiedCount:1,untrackedCount:1,aheadCount:0,behindCount:0})
 await git(path,['add','tracked.txt'])
 await git(path,['commit','-m','worktree change'])
 writeFileSync(join(repo,'main.txt'),'main\n')
 await commit(repo,'main advance')
 expect(await inspectWorktree(path,'main')).toMatchObject({dirty:true,modifiedCount:0,untrackedCount:1,aheadCount:1,behindCount:1})
},10000)

test('createWorktree rejects an existing branch',async()=>{
 const {repo}=await repository()
 await git(repo,['branch','tern-orch-taken'])
 await expect(createWorktree(repo,'taken')).rejects.toThrow()
},10000)

test('releaseWorktree resolves the main repo and HEAD base when given the worktree itself',async()=>{
 const {repo}=await repository()
 const path=await worktree(repo,'self')
 writeFileSync(join(path,'feature.txt'),'feature\n')
 await commit(path,'feature')
 const refused=await releaseWorktree(path,path,{deleteBranch:true})
 expect(refused.ok).toBe(false)
 if(!refused.ok)expect(refused).toMatchObject({reason:'unmerged',status:{aheadCount:1}})
 await git(repo,['merge','--no-edit','tern-orch-self'])
 expect(await releaseWorktree(path,path,{deleteBranch:true})).toEqual({ok:true,branchDeleted:true})
 expect(existsSync(path)).toBe(false)
 expect(await git(repo,['branch','--list','tern-orch-self'])).toBe('')
},10000)

test('releaseWorktree refuses a dirty worktree unless forced and can delete its branch',async()=>{
 const {repo}=await repository()
 const path=await worktree(repo,'dirty')
 writeFileSync(join(path,'tracked.txt'),'dirty\n')
 const dirty=await releaseWorktree(repo,path,{baseRef:'main'})
 expect(dirty.ok).toBe(false)
 if(!dirty.ok)expect(dirty).toMatchObject({reason:'dirty',status:{dirty:true,modifiedCount:1}})
 expect(existsSync(path)).toBe(true)
 const released=await releaseWorktree(repo,path,{baseRef:'main',force:true,deleteBranch:true})
 expect(released).toEqual({ok:true,branchDeleted:true})
 expect(existsSync(path)).toBe(false)
 expect(await git(repo,['branch','--list','tern-orch-dirty'])).toBe('')
},10000)

test('releaseWorktree refuses an unmerged branch unless forced',async()=>{
 const {repo}=await repository()
 const path=await worktree(repo,'unmerged')
 writeFileSync(join(path,'feature.txt'),'feature\n')
 await commit(path,'feature')
 const refused=await releaseWorktree(repo,path,{baseRef:'main',deleteBranch:true})
 expect(refused.ok).toBe(false)
 if(!refused.ok)expect(refused).toMatchObject({reason:'unmerged',status:{aheadCount:1}})
 expect(existsSync(path)).toBe(true)
 expect(await git(repo,['branch','--list','tern-orch-unmerged'])).not.toBe('')
 const released=await releaseWorktree(repo,path,{baseRef:'main',force:true,deleteBranch:true})
 expect(released).toEqual({ok:true,branchDeleted:true})
 expect(await git(repo,['branch','--list','tern-orch-unmerged'])).toBe('')
},10000)

test('releaseWorktree removes a clean merged worktree and deletes its branch without force',async()=>{
 const {repo}=await repository()
 const path=await worktree(repo,'merged')
 writeFileSync(join(path,'feature.txt'),'feature\n')
 await commit(path,'feature')
 await git(repo,['merge','--no-edit','tern-orch-merged'])
 const released=await releaseWorktree(repo,path,{baseRef:'main',deleteBranch:true})
 expect(released).toEqual({ok:true,branchDeleted:true})
 expect(existsSync(path)).toBe(false)
 expect(await git(repo,['branch','--list','tern-orch-merged'])).toBe('')
},10000)

test('releaseWorktree reports missing paths',async()=>{
 const {repo}=await repository()
 const missing=join(tempDir(),'absent')
 const result=await releaseWorktree(repo,missing,{baseRef:'main'})
 expect(result.ok).toBe(false)
 if(!result.ok)expect(result).toMatchObject({reason:'missing',status:{exists:false,path:missing}})
},10000)

test('removeWorktree keeps legacy force-removal behavior for dirty worktrees',async()=>{
 const {repo}=await repository()
 const path=await worktree(repo,'legacy')
 writeFileSync(join(path,'tracked.txt'),'dirty\n')
 mkdirSync(join(path,'nested'))
 writeFileSync(join(path,'nested','untracked.txt'),'dirty\n')
 await removeWorktree(repo,path)
 expect(existsSync(path)).toBe(false)
},10000)

test('worktreeDiffSummary uses HEAD for uncommitted changes and baseRef for committed work',async()=>{
 const {repo}=await repository()
 const path=await worktree(repo,'diff')
 writeFileSync(join(path,'tracked.txt'),'changed\n')
 writeFileSync(join(path,'added.txt'),'added\n')
 await git(path,['add','added.txt'])
 const uncommitted=await worktreeDiffSummary(path)
 expect(uncommitted.files).toEqual(['added.txt','tracked.txt'])
 expect(uncommitted.stat).toContain('added.txt')
 expect(uncommitted.stat).toContain('tracked.txt')
 await commit(path,'feature diff')
 expect(await worktreeDiffSummary(path)).toEqual({files:[],stat:''})
 const committed=await worktreeDiffSummary(path,'main')
 expect(committed.files).toEqual(['added.txt','tracked.txt'])
 expect(committed.stat).toContain('2 files changed')
},10000)

test('worktreeDiffSummary bounds changed file lists',async()=>{
 const {repo}=await repository()
 const path=await worktree(repo,'bounded')
 const many=join(path,'many')
 mkdirSync(many)
 for(let i=0;i<205;i++)writeFileSync(join(many,`f${String(i).padStart(3,'0')}.txt`),`${i}\n`)
 await git(path,['add','many'])
 const summary=await worktreeDiffSummary(path)
 expect(summary.files).toHaveLength(200)
 expect(summary.files[0]).toBe('many/f000.txt')
},10000)
