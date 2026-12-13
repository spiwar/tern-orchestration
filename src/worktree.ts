import {existsSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'

export interface WorktreeStatus{
 exists:boolean
 path:string
 branch?:string
 head?:string
 baseRef?:string
 dirty:boolean
 modifiedCount:number
 untrackedCount:number
 aheadCount:number
 behindCount:number
}

export type ReleaseWorktreeResult={ok:true;branchDeleted:boolean}|{ok:false;reason:'dirty'|'unmerged'|'missing'|'error';status:WorktreeStatus;error?:string}

type GitResult={code:number;ok:boolean;stdout:string;stderr:string}

async function git(cwd:string,args:string[]):Promise<GitResult>{
 try{
  const p=Bun.spawn({cmd:['git','-C',cwd,...args],stdout:'pipe',stderr:'pipe',windowsHide:true})
  const [code,stdout,stderr]=await Promise.all([p.exited,new Response(p.stdout).text(),new Response(p.stderr).text()])
  return {code,ok:code===0,stdout:stdout.trimEnd(),stderr:stderr.trim()}
 }catch(error){
  return {code:-1,ok:false,stdout:'',stderr:String(error)}
 }
}
const failure=(result:GitResult,command:string)=>result.stderr||result.stdout.trim()||`git ${command} exited with ${result.code}`

async function mainRepo(dir:string,fallback:string){
 const common=await git(dir,['rev-parse','--path-format=absolute','--git-common-dir'])
 return common.ok&&/[\\/]\.git$/.test(common.stdout)?dirname(common.stdout):fallback
}

export async function createWorktree(repo:string,name:string,opts:{baseRef?:string;branch?:string}={}){
 const dir=mkdtempSync(join(tmpdir(),`tern-orch-${name}-`))
 const result=await git(repo,['worktree','add','-b',opts.branch??`tern-orch-${name}`,dir,...(opts.baseRef?[opts.baseRef]:[])])
 if(result.ok)return dir
 rmSync(dir,{recursive:true,force:true})
 throw new Error(failure(result,'worktree add'))
}

export async function removeWorktree(repo:string,dir:string){
 await git(await mainRepo(dir,repo),['worktree','remove','--force',dir])
}

export async function inspectWorktree(path:string,baseRef?:string):Promise<WorktreeStatus>{
 const status:WorktreeStatus={exists:false,path,baseRef,dirty:false,modifiedCount:0,untrackedCount:0,aheadCount:0,behindCount:0}
 if(!existsSync(path)||(await git(path,['rev-parse','--is-inside-work-tree'])).stdout!=='true')return status
 const [branch,head,porcelain,upstream]=await Promise.all([
  git(path,['symbolic-ref','--short','-q','HEAD']),
  git(path,['rev-parse','--verify','-q','HEAD']),
  git(path,['status','--porcelain=v1','--untracked-files=all']),
  baseRef?undefined:git(path,['rev-parse','--abbrev-ref','--symbolic-full-name','@{upstream}']),
 ])
 status.exists=true
 if(branch.ok&&branch.stdout)status.branch=branch.stdout
 if(head.ok)status.head=head.stdout
 if(porcelain.ok){
  const entries=porcelain.stdout.split(/\r?\n/).filter(Boolean)
  status.untrackedCount=entries.filter(line=>line.startsWith('??')).length
  status.modifiedCount=entries.length-status.untrackedCount
  status.dirty=entries.length>0
 }
 status.baseRef=baseRef??(upstream?.ok&&upstream.stdout||undefined)
 const counts=status.baseRef&&(await git(path,['rev-list','--left-right','--count',`${status.baseRef}...HEAD`])).stdout.match(/^(\d+)\s+(\d+)$/)
 if(counts){
  status.behindCount=Number(counts[1])
  status.aheadCount=Number(counts[2])
 }
 return status
}

export async function releaseWorktree(repoDir:string,path:string,opts:{force?:boolean;deleteBranch?:boolean;baseRef?:string}={}):Promise<ReleaseWorktreeResult>{
 let status=await inspectWorktree(path,opts.baseRef)
 if(!status.exists)return {ok:false,reason:'missing',status}
 const main=await mainRepo(path,repoDir)
 if(!opts.force){
  if(status.dirty)return {ok:false,reason:'dirty',status}
  if(!status.baseRef){
   const head=await git(main,['rev-parse','--verify','-q','HEAD'])
   if(!head.ok)return {ok:false,reason:'error',status,error:'could not determine a base ref for merge validation'}
   status=await inspectWorktree(path,head.stdout)
  }
  if(status.head){
   const merged=await git(path,['merge-base','--is-ancestor','HEAD',status.baseRef!])
   if(merged.code===1)return {ok:false,reason:'unmerged',status}
   if(!merged.ok)return {ok:false,reason:'error',status,error:failure(merged,'merge-base')}
  }
 }
 const removed=await git(main,['worktree','remove',...(opts.force?['--force']:[]),path])
 if(!removed.ok)return {ok:false,reason:'error',status,error:failure(removed,'worktree remove')}
 if(!opts.deleteBranch||!status.branch)return {ok:true,branchDeleted:false}
 const deleted=await git(main,['branch','-D',status.branch])
 return deleted.ok?{ok:true,branchDeleted:true}:{ok:false,reason:'error',status,error:failure(deleted,'branch -D')}
}

export async function worktreeDiffSummary(path:string,baseRef='HEAD'):Promise<{files:string[];stat:string}>{
 const [names,stat]=await Promise.all([
  git(path,['diff','--name-only','-z',baseRef,'--']),
  git(path,['diff','--stat',baseRef,'--']),
 ])
 if(!names.ok)throw new Error(failure(names,'diff --name-only'))
 if(!stat.ok)throw new Error(failure(stat,'diff --stat'))
 return {files:names.stdout.split('\0').filter(Boolean).slice(0,200),stat:stat.stdout.slice(0,16_000)}
}
