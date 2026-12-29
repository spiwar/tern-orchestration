import {afterEach,describe,expect,test} from 'bun:test'
import {existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate as yieldEventLoop} from 'node:timers/promises'
import {finalizeSource,prepareSource,verifyCheckout} from '../src/remote-source'
import type {Peer} from '../src/remote-policy'

const temps:string[]=[]
afterEach(()=>{
 for(const dir of temps.splice(0)) rmSync(dir,{recursive:true,force:true})
})

function makeRoot():{root:string;tmp:string}{
 const tmp=mkdtempSync(join(tmpdir(),'tern-remote-source-'))
 temps.push(tmp)
 const root=join(tmp,'root')
 mkdirSync(root)
 return {root,tmp}
}

function git(cwd:string,args:string[]):string{
 const proc=Bun.spawnSync({cmd:['git','-C',cwd,...args],stdout:'pipe',stderr:'pipe',env:{...process.env,GIT_TERMINAL_PROMPT:'0'},windowsHide:true})
 if(proc.exitCode!==0) throw new Error(proc.stderr.toString()||`git ${args.join(' ')} failed`)
 return proc.stdout.toString().trim()
}

function initRepo(repo:string):void{
 mkdirSync(repo,{recursive:true})
 git(repo,['init','-q'])
 git(repo,['config','core.autocrlf','false'])
}

function commit(repo:string,message:string):string{
 git(repo,['add','-A'])
 git(repo,['-c','user.name=test','-c','user.email=test@example.com','-c','commit.gpgsign=false','commit','-q','-m',message])
 return git(repo,['rev-parse','HEAD'])
}

function peerFor(root:string):Peer{
 return {name:'local',roots:[root]}
}

function installHooks(repo:string):void{
 const hooks=join(repo,'.git','hooks')
 const script='#!/bin/sh\necho ran > hook-ran\n'
 for(const name of ['post-checkout','post-merge','pre-commit','post-commit','post-index-change','pre-auto-gc']){
  writeFileSync(join(hooks,name),script)
 }
}

function header(name:string,size:number,type:string,link:string):Buffer{
 const block=Buffer.alloc(512)
 block.write(name,0,100,'utf8')
 block.write('0000644\0',100,8,'latin1')
 block.write('0000000\0',108,8,'latin1')
 block.write('0000000\0',116,8,'latin1')
 block.write(size.toString(8).padStart(11,'0')+'\0',124,12,'latin1')
 block.write('00000000000\0',136,12,'latin1')
 block.write('        ',148,8,'latin1')
 block.write(type,156,1,'latin1')
 if(link) block.write(link,157,100,'utf8')
 block.write('ustar\0',257,6,'latin1')
 block.write('00',263,2,'latin1')
 let sum=0
 for(let i=0;i<512;i++) sum+=block[i]!
 block.write(sum.toString(8).padStart(6,'0')+'\0 ',148,8,'latin1')
 return block
}

function archive(entries:{name:string;content?:string;type?:string;link?:string}[]):Buffer{
 const parts:Buffer[]=[]
 for(const entry of entries){
  const type=entry.type??'0'
  const data=Buffer.from(entry.content??'','utf8')
  parts.push(header(entry.name,type==='0'?data.length:0,type,entry.link??''))
  if(type==='0'&&data.length){
   parts.push(data)
   parts.push(Buffer.alloc((512-data.length%512)%512))
  }
 }
 parts.push(Buffer.alloc(1024))
 return Buffer.concat(parts)
}

describe('remote source',()=>{
 test('pins revision archives and verifies existing checkout',async()=>{
  const {root,tmp}=makeRoot()
  const repo=join(root,'repo')
  initRepo(repo)
  writeFileSync(join(repo,'a.txt'),'one')
  writeFileSync(join(repo,'b.txt'),'two')
  const rev1=commit(repo,'one')
  writeFileSync(join(repo,'a.txt'),'two')
  const rev2=commit(repo,'two')
  installHooks(repo)
  const peer=peerFor(root)
  await expect(verifyCheckout(peer,repo,rev1)).rejects.toThrow()
  expect(await verifyCheckout(peer,repo,rev2)).toEqual({revision:rev2,files:2})
  writeFileSync(join(repo,'a.txt'),'dirty')
  const prepared=await prepareSource(peer,{path:repo,strategy:'revision',revision:rev1})
  try{
   expect(prepared.revision).toBe(rev1)
   expect(prepared.files).toBe(2)
   const dest=join(tmp,'revision-dest')
   await finalizeSource(prepared.path,dest)
   expect(readFileSync(join(dest,'a.txt'),'utf8')).toBe('one')
   expect(readFileSync(join(dest,'b.txt'),'utf8')).toBe('two')
   expect(existsSync(join(repo,'hook-ran'))).toBe(false)
  }finally{
   prepared.cleanup()
  }
  expect(existsSync(prepared.path)).toBe(false)
  await expect(verifyCheckout(peer,repo,rev2)).rejects.toThrow(/uncommitted|untracked/)
  writeFileSync(join(repo,'a.txt'),'two')
  writeFileSync(join(repo,'untracked.txt'),'u')
  await expect(verifyCheckout(peer,repo,rev2)).rejects.toThrow(/uncommitted|untracked/)
  rmSync(join(repo,'untracked.txt'))
  expect(await verifyCheckout(peer,repo,rev2)).toEqual({revision:rev2,files:2})
  expect(existsSync(join(repo,'hook-ran'))).toBe(false)
  const outside=join(tmp,'outside')
  initRepo(outside)
  writeFileSync(join(outside,'x.txt'),'x')
  commit(outside,'outside')
  await expect(verifyCheckout(peer,outside,'HEAD')).rejects.toThrow()
  await expect(prepareSource(peer,{path:outside,strategy:'revision'})).rejects.toThrow()
 })

 test('archives literal tree bytes despite export attributes and preserves modes and long paths',async()=>{
  const {root,tmp}=makeRoot()
  const repo=join(root,'repo')
  initRepo(repo)
  writeFileSync(join(repo,'.gitattributes'),'export-ignored.txt export-ignore\nignored-dir export-ignore\nsubst.txt export-subst\n')
  writeFileSync(join(repo,'export-ignored.txt'),'must remain')
  mkdirSync(join(repo,'ignored-dir'))
  writeFileSync(join(repo,'ignored-dir','kept.txt'),'kept')
  writeFileSync(join(repo,'subst.txt'),'$Format:%H$')
  writeFileSync(join(repo,'run.sh'),'#!/bin/sh\n')
  const first='a'.repeat(60)
  const second='b'.repeat(60)
  mkdirSync(join(repo,first,second),{recursive:true})
  writeFileSync(join(repo,first,second,'deep.txt'),'deep')
  git(repo,['add','-A'])
  git(repo,['update-index','--chmod=+x','run.sh'])
  git(repo,['-c','user.name=test','-c','user.email=test@example.com','-c','commit.gpgsign=false','commit','-q','-m','attributes and paths'])
  const head=git(repo,['rev-parse','HEAD'])
  mkdirSync(join(repo,'.git','info'),{recursive:true})
  writeFileSync(join(repo,'.git','info','attributes'),'* export-ignore\n* export-subst\n')
  const peer=peerFor(root)
  const prepared=await prepareSource(peer,{path:repo,strategy:'revision',revision:'HEAD'})
  try{
   expect(prepared.revision).toBe(head)
   expect(prepared.files).toBe(6)
   const dest=join(tmp,'literal-dest')
   await finalizeSource(prepared.path,dest)
   expect(readFileSync(join(dest,'.gitattributes'),'utf8')).toContain('export-ignore')
   expect(readFileSync(join(dest,'export-ignored.txt'),'utf8')).toBe('must remain')
   expect(readFileSync(join(dest,'ignored-dir','kept.txt'),'utf8')).toBe('kept')
   expect(readFileSync(join(dest,'subst.txt'),'utf8')).toBe('$Format:%H$')
   expect(readFileSync(join(dest,first,second,'deep.txt'),'utf8')).toBe('deep')
   if(process.platform!=='win32') expect(statSync(join(dest,'run.sh')).mode&0o111).not.toBe(0)
  }finally{
   prepared.cleanup()
  }
 })

 test('archives literal bytes despite eol and ident attributes',async()=>{
  const {root,tmp}=makeRoot()
  const repo=join(root,'repo')
  initRepo(repo)
  writeFileSync(join(repo,'.gitattributes'),'* eol=crlf\n* ident\n')
  writeFileSync(join(repo,'lf.txt'),'one\ntwo\n')
  writeFileSync(join(repo,'ident.txt'),'$Id$\n')
  const head=commit(repo,'literal attributes')
  const peer=peerFor(root)
  const prepared=await prepareSource(peer,{path:repo,strategy:'revision',revision:'HEAD'})
  try{
   expect(prepared.revision).toBe(head)
   expect(prepared.files).toBe(3)
   const dest=join(tmp,'literal-attributes-dest')
   await finalizeSource(prepared.path,dest)
   expect(readFileSync(join(dest,'lf.txt'))).toEqual(Buffer.from('one\ntwo\n'))
   expect(readFileSync(join(dest,'ident.txt'),'utf8')).toBe('$Id$\n')
  }finally{
   prepared.cleanup()
  }
 })

 test('rejects symlink entries in archived revisions',async()=>{
  const {root}=makeRoot()
  const repo=join(root,'repo')
  initRepo(repo)
  writeFileSync(join(repo,'target.txt'),'target')
  commit(repo,'base')
  const blob=git(repo,['hash-object','-w','target.txt'])
  git(repo,['update-index','--add','--cacheinfo','120000',blob,'link'])
  git(repo,['-c','user.name=test','-c','user.email=test@example.com','-c','commit.gpgsign=false','commit','-q','-m','symlink'])
  const peer=peerFor(root)
  await expect(prepareSource(peer,{path:repo,strategy:'revision',revision:'HEAD'})).rejects.toThrow(/symlink/)
 })

 test('snapshots tracked changes and selected untracked without touching index',async()=>{
  const {root,tmp}=makeRoot()
  const repo=join(root,'repo')
  initRepo(repo)
  mkdirSync(join(repo,'dir'))
  writeFileSync(join(repo,'keep.txt'),'keep')
  writeFileSync(join(repo,'change.txt'),'old')
  writeFileSync(join(repo,'remove.txt'),'gone')
  writeFileSync(join(repo,'dir','nested.txt'),'nested')
  writeFileSync(join(repo,'.gitattributes'),'ignored-by-export.txt export-ignore\nsubst.txt export-subst\n')
  writeFileSync(join(repo,'ignored-by-export.txt'),'must remain')
  writeFileSync(join(repo,'subst.txt'),'$Format:%H$')
  const head=commit(repo,'base')
  writeFileSync(join(repo,'change.txt'),'new')
  rmSync(join(repo,'remove.txt'))
  writeFileSync(join(repo,'selected.txt'),'selected')
  writeFileSync(join(repo,'unselected.txt'),'unselected')
  installHooks(repo)
  const peer=peerFor(root)
  const prepared=await prepareSource(peer,{path:repo,strategy:'snapshot',untracked:['selected.txt']})
  try{
   expect(prepared.revision).toBe(head)
   expect(prepared.files).toBe(7)
   const dest=join(tmp,'snapshot-dest')
   await finalizeSource(prepared.path,dest)
   expect(readFileSync(join(dest,'keep.txt'),'utf8')).toBe('keep')
   expect(readFileSync(join(dest,'change.txt'),'utf8')).toBe('new')
   expect(readFileSync(join(dest,'dir','nested.txt'),'utf8')).toBe('nested')
   expect(readFileSync(join(dest,'selected.txt'),'utf8')).toBe('selected')
   expect(readFileSync(join(dest,'ignored-by-export.txt'),'utf8')).toBe('must remain')
   expect(readFileSync(join(dest,'subst.txt'),'utf8')).toBe('$Format:%H$')
   expect(existsSync(join(dest,'remove.txt'))).toBe(false)
   expect(existsSync(join(dest,'unselected.txt'))).toBe(false)
   expect(existsSync(join(repo,'hook-ran'))).toBe(false)
  }finally{
   prepared.cleanup()
  }
  expect(git(repo,['diff','--cached','--name-only'])).toBe('')
  await expect(prepareSource(peer,{path:repo,strategy:'snapshot',untracked:['../escape.txt']})).rejects.toThrow()
  rmSync(join(repo,'.git','hooks'),{recursive:true,force:true})
  git(repo,['update-index','--add','--cacheinfo','160000',head,'submodule'])
  git(repo,['-c','user.name=test','-c','user.email=test@example.com','-c','commit.gpgsign=false','commit','-q','-m','gitlink'])
  await expect(prepareSource(peer,{path:repo,strategy:'revision',revision:'HEAD'})).rejects.toThrow(/submodule|gitlink/)
 })

 test('snapshots staged additions and renames without touching index',async()=>{
  const {root,tmp}=makeRoot()
  const repo=join(root,'repo')
  initRepo(repo)
  writeFileSync(join(repo,'keep.txt'),'keep')
  writeFileSync(join(repo,'old.txt'),'old')
  writeFileSync(join(repo,'remove.txt'),'remove')
  const head=commit(repo,'base')
  writeFileSync(join(repo,'added.txt'),'added')
  git(repo,['add','added.txt'])
  git(repo,['mv','old.txt','new.txt'])
  writeFileSync(join(repo,'remove.txt'),'changed')
  writeFileSync(join(repo,'untracked.txt'),'u')
  const indexBefore=readFileSync(join(repo,'.git','index'))
  installHooks(repo)
  const peer=peerFor(root)
  const prepared=await prepareSource(peer,{path:repo,strategy:'snapshot'})
  try{
   expect(prepared.revision).toBe(head)
   expect(prepared.files).toBe(4)
   const dest=join(tmp,'snapshot-dest')
   await finalizeSource(prepared.path,dest)
   expect(readFileSync(join(dest,'keep.txt'),'utf8')).toBe('keep')
   expect(readFileSync(join(dest,'added.txt'),'utf8')).toBe('added')
   expect(readFileSync(join(dest,'new.txt'),'utf8')).toBe('old')
   expect(existsSync(join(dest,'old.txt'))).toBe(false)
   expect(readFileSync(join(dest,'remove.txt'),'utf8')).toBe('changed')
   expect(existsSync(join(dest,'untracked.txt'))).toBe(false)
   expect(existsSync(join(repo,'hook-ran'))).toBe(false)
  }finally{
   prepared.cleanup()
  }
  expect(readFileSync(join(repo,'.git','index'))).toEqual(indexBefore)
 })

 test('verifyCheckout rejects dirty or mismatched submodules',async()=>{
  const {root}=makeRoot()
  const sub=join(root,'sub')
  initRepo(sub)
  writeFileSync(join(sub,'a.txt'),'one')
  const subRev1=commit(sub,'one')
  writeFileSync(join(sub,'a.txt'),'two')
  const subRev2=commit(sub,'two')
  const repo=join(root,'repo')
  initRepo(repo)
  writeFileSync(join(repo,'root.txt'),'root')
  git(repo,['clone','-q',sub,join(repo,'sub')])
  const head=commit(repo,'with submodule')
  const peer=peerFor(root)
  expect(await verifyCheckout(peer,repo,head)).toEqual({revision:head,files:1})
  writeFileSync(join(repo,'sub','a.txt'),'dirty')
  await expect(verifyCheckout(peer,repo,head)).rejects.toThrow(/uncommitted|untracked/)
  writeFileSync(join(repo,'sub','a.txt'),'two')
  git(join(repo,'sub'),['checkout','-q',subRev1])
  await expect(verifyCheckout(peer,repo,head)).rejects.toThrow(/uncommitted|untracked/)
  expect(subRev2).not.toBe(subRev1)
 })

 test('rejects literal backslash untracked selections on POSIX',async()=>{
  if(process.platform==='win32') return
  const {root}=makeRoot()
  const repo=join(root,'repo')
  initRepo(repo)
  mkdirSync(join(repo,'a'))
  writeFileSync(join(repo,'a','b'),'slash')
  commit(repo,'base')
  writeFileSync(join(repo,'a\\b'),'literal')
  const peer=peerFor(root)
  await expect(prepareSource(peer,{path:repo,strategy:'snapshot',untracked:['a\\b']})).rejects.toThrow(/Unsafe archive path/)
 })

 test('finalizes atomically and preserves concurrent destination content',async()=>{
  const {root,tmp}=makeRoot()
  const entries=Array.from({length:300},(_,i)=>({name:`f${i}.txt`,content:'x'.repeat(1024)}))
  const large=join(tmp,'large.tar')
  writeFileSync(large,archive(entries))
  const dest=join(root,'dest')
  const pending=finalizeSource(large,dest)
  let conflicted=false
  for(let i=0;i<10000;i++){
   const staging=readdirSync(root).find(name=>name.startsWith('.tern-staging-'))
   if(staging){
    mkdirSync(dest)
    writeFileSync(join(dest,'unrelated.txt'),'keep')
    conflicted=true
    break
   }
   if(existsSync(dest)) break
   await yieldEventLoop()
  }
  expect(conflicted).toBe(true)
  await expect(pending).rejects.toThrow(/Destination already exists/)
  expect(readFileSync(join(dest,'unrelated.txt'),'utf8')).toBe('keep')
  expect(existsSync(join(dest,'f0.txt'))).toBe(false)
  expect(readdirSync(root).filter(name=>name.startsWith('.tern-staging-'))).toEqual([])

  const valid=join(tmp,'valid.tar')
  writeFileSync(valid,archive([{name:'ok.txt',content:'ok'}]))
  const results=await Promise.allSettled([finalizeSource(valid,join(root,'race')),finalizeSource(valid,join(root,'race'))])
  expect(results.map(result=>result.status).sort()).toEqual(['fulfilled','rejected'])
  expect(readFileSync(join(root,'race','ok.txt'),'utf8')).toBe('ok')
  expect(readdirSync(root).filter(name=>name.startsWith('.tern-staging-'))).toEqual([])
 })

 test('cleans staging without touching unrelated content on extraction failure',async()=>{
  const {root,tmp}=makeRoot()
  const full=archive([{name:'first.txt',content:'first'},{name:'second.txt',content:'data'}])
  const broken=join(tmp,'broken.tar')
  writeFileSync(broken,full.subarray(0,1024+512+2))
  const dest=join(root,'failed')
  writeFileSync(join(root,'unrelated.txt'),'keep')
  await expect(finalizeSource(broken,dest)).rejects.toThrow()
  expect(existsSync(dest)).toBe(false)
  expect(readFileSync(join(root,'unrelated.txt'),'utf8')).toBe('keep')
  expect(readdirSync(root).filter(name=>name.startsWith('.tern-staging-'))).toEqual([])
 })

 test('extracts to a 240-byte destination basename without leaving scratch',async()=>{
  const {root,tmp}=makeRoot()
  const valid=join(tmp,'valid.tar')
  writeFileSync(valid,archive([{name:'ok.txt',content:'ok'}]))
  const dest=join(root,'a'.repeat(240))
  await finalizeSource(valid,dest)
  expect(readFileSync(join(dest,'ok.txt'),'utf8')).toBe('ok')
  expect(readdirSync(root).filter(name=>name.startsWith('.tern-staging-'))).toEqual([])
 })

 test('rejects unsafe archive entries and existing destinations',async()=>{
  const {root,tmp}=makeRoot()
  const cases:{name:string;entry:{name:string;content?:string;type?:string;link?:string}}[]=[
   {name:'traversal',entry:{name:'../escape.txt',content:'x'}},
   {name:'absolute',entry:{name:'/abs.txt',content:'x'}},
   {name:'symlink',entry:{name:'link',type:'2',link:'target'}},
   {name:'hardlink',entry:{name:'hard',type:'1',link:'target'}},
   {name:'device',entry:{name:'dev',type:'3'}}
  ]
  for(const item of cases){
   const file=join(tmp,`${item.name}.tar`)
   writeFileSync(file,archive([item.entry]))
   const dest=join(root,`dest-${item.name}`)
   await expect(finalizeSource(file,dest)).rejects.toThrow()
   expect(existsSync(join(tmp,'escape.txt'))).toBe(false)
   expect(existsSync(dest)).toBe(false)
  }
  const valid=join(tmp,'valid.tar')
  writeFileSync(valid,archive([{name:'ok.txt',content:'ok'}]))
  const occupied=join(root,'occupied')
  mkdirSync(occupied)
  writeFileSync(join(occupied,'existing.txt'),'keep')
  await expect(finalizeSource(valid,occupied)).rejects.toThrow()
  expect(readFileSync(join(occupied,'existing.txt'),'utf8')).toBe('keep')
 })
})
