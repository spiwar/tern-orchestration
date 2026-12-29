import {afterEach,expect,test} from 'bun:test'
import {createHash} from 'node:crypto'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {RemoteFiles} from '../src/remote-files'
import type {Peer} from '../src/remote-policy'
import {transferArgs,transferRemote} from '../src/remote-transfer'

const temps:string[]=[]
const files:RemoteFiles[]=[]
afterEach(()=>{
 for(const instance of files.splice(0))try{instance.close()}catch{}
 for(const dir of temps.splice(0))rmSync(dir,{recursive:true,force:true})
})

function git(cwd:string,args:string[]):string{
 const proc=Bun.spawnSync({cmd:['git','-C',cwd,...args],stdout:'pipe',stderr:'pipe',env:{...process.env,GIT_TERMINAL_PROMPT:'0'},windowsHide:true})
 if(proc.exitCode!==0)throw new Error(proc.stderr.toString()||`git ${args.join(' ')} failed`)
 return proc.stdout.toString().trim()
}

function initRepo(repo:string):string{
 mkdirSync(repo,{recursive:true})
 git(repo,['init','-q'])
 git(repo,['config','core.autocrlf','false'])
 writeFileSync(join(repo,'a.txt'),'one\n')
 writeFileSync(join(repo,'del.txt'),'gone\n')
 git(repo,['add','a.txt','del.txt'])
 git(repo,['-c','user.name=test','-c','user.email=test@example.com','-c','commit.gpgsign=false','commit','-q','-m','initial'])
 return git(repo,['rev-parse','HEAD'])
}

function setup(){
 const base=mkdtempSync(join(tmpdir(),'tern-remote-transfer-'))
 temps.push(base)
 const localRoot=join(base,'local'),remoteRoot=join(base,'remote')
 mkdirSync(localRoot)
 mkdirSync(remoteRoot)
 const localPeer:Peer={name:'box',roots:[localRoot]}
 const remotePeer:Peer={name:'box',roots:[remoteRoot]}
 const remote=new RemoteFiles(join(base,'remote-scratch'))
 files.push(remote)
 const call=(op:string,args:any)=>remote.handle(remotePeer,'owner-1',op,args)
 return{base,localRoot,remoteRoot,localPeer,remotePeer,remote,remoteFiles:remote,call}
}

function content(size:number):Buffer{
 const buffer=Buffer.allocUnsafe(size)
 for(let i=0;i<size;i++)buffer[i]=(i*31+7)%251
 return buffer
}

function sha256(data:Buffer):string{return createHash('sha256').update(data).digest('hex')}

function staging(dir:string):string[]{return readdirSync(dir).filter(name=>name.startsWith('.tern-transfer-'))}

test('round trips files in both directions across chunk boundaries',async()=>{
 const{localRoot,remoteRoot,localPeer,call}=setup()
 const upload=content(2*65536+7)
 const localSource=join(localRoot,'upload.bin')
 writeFileSync(localSource,upload)
 const remoteDest=join(remoteRoot,'upload.bin')
 const uploadProgress:[number,number][]=[]
 const uploaded=await transferRemote(localPeer,'owner-1',{source:{host:'local',path:localSource},destination:{host:'box',path:remoteDest}},call,(bytes,total)=>uploadProgress.push([bytes,total]))
 expect(uploaded).toMatchObject({host:'box',bytes:upload.length,sha256:sha256(upload),path:remoteDest,strategy:'file'})
 expect(uploaded.transfer_id).toMatch(/^[0-9a-f]{32}$/)
 expect(uploaded.revision).toBeUndefined()
 expect(uploaded.files).toBeUndefined()
 expect(readFileSync(remoteDest).equals(upload)).toBe(true)
 expect(uploadProgress).toEqual([[65536,upload.length],[2*65536,upload.length],[upload.length,upload.length]])

 const download=content(2*65536)
 const remoteSource=join(remoteRoot,'download.bin')
 writeFileSync(remoteSource,download)
 const localDest=join(localRoot,'download.bin')
 const downloadProgress:[number,number][]=[]
 const downloaded=await transferRemote(localPeer,'owner-1',{source:{host:'box',path:remoteSource},destination:{host:'local',path:localDest}},call,(bytes,total)=>downloadProgress.push([bytes,total]))
 expect(downloaded).toMatchObject({host:'box',bytes:download.length,sha256:sha256(download),path:remoteSource,strategy:'file'})
 expect(readFileSync(localDest).equals(download)).toBe(true)
 expect(downloadProgress).toEqual([[65536,download.length],[download.length,download.length]])
 expect(staging(remoteRoot)).toEqual([])
 expect(staging(localRoot)).toEqual([])
})

test('requires explicit overwrite and never replaces directories',async()=>{
 const{localRoot,remoteRoot,localPeer,call}=setup()
 const localSource=join(localRoot,'source.bin')
 const remoteDest=join(remoteRoot,'target.bin')
 writeFileSync(localSource,'first')
 writeFileSync(remoteDest,'old')
 const args={source:{host:'local',path:localSource},destination:{host:'box',path:remoteDest}}
 await expect(transferRemote(localPeer,'owner-1',args,call,()=>{})).rejects.toThrow(/destination exists/)
 expect(readFileSync(remoteDest,'utf8')).toBe('old')
 writeFileSync(localSource,'second')
 const replaced=await transferRemote(localPeer,'owner-1',{...args,overwrite:true},call,()=>{})
 expect(replaced.bytes).toBe(6)
 expect(readFileSync(remoteDest,'utf8')).toBe('second')

 const directory=join(remoteRoot,'dir')
 mkdirSync(directory)
 await expect(transferRemote(localPeer,'owner-1',{...args,destination:{host:'box',path:directory},overwrite:true},call,()=>{})).rejects.toThrow(/directory|destination/)
 expect(existsSync(directory)).toBe(true)

 const localDirectory=join(localRoot,'local-dir')
 mkdirSync(localDirectory)
 await expect(transferRemote(localPeer,'owner-1',{source:{host:'box',path:remoteDest},destination:{host:'local',path:localDirectory}},call,()=>{})).rejects.toThrow(/directory|destination/)
 expect(existsSync(localDirectory)).toBe(true)
 expect(staging(remoteRoot)).toEqual([])
 expect(staging(localRoot)).toEqual([])
})

test('rejects tampered chunks and preserves existing destinations',async()=>{
 const{localRoot,remoteRoot,localPeer,call}=setup()
 const localSource=join(localRoot,'source.bin')
 const remoteDest=join(remoteRoot,'target.bin')
 writeFileSync(localSource,content(70000))
 writeFileSync(remoteDest,'keep')
 const tamperUpload=(op:string,args:any)=>{
  if(op==='file.upload.chunk'&&args.offset===0){
   const raw=Buffer.from(args.data,'base64')
   raw[0]^=0xff
   return call(op,{...args,data:raw.toString('base64')})
  }
  return call(op,args)
 }
 await expect(transferRemote(localPeer,'owner-1',{source:{host:'local',path:localSource},destination:{host:'box',path:remoteDest},overwrite:true},tamperUpload,()=>{})).rejects.toThrow(/digest mismatch|integrity mismatch/)
 expect(readFileSync(remoteDest,'utf8')).toBe('keep')
 expect(staging(remoteRoot)).toEqual([])

 const remoteSource=join(remoteRoot,'remote-source.bin')
 const localDest=join(localRoot,'local-target.bin')
 writeFileSync(remoteSource,content(70000))
 writeFileSync(localDest,'local-keep')
 const tamperDownload=async(op:string,args:any)=>{
  const result=await call(op,args)
  if(op==='file.download.chunk'&&args.offset===0&&typeof result?.data==='string'){
   const raw=Buffer.from(result.data,'base64')
   raw[raw.length-1]^=0xff
   return{...result,data:raw.toString('base64')}
  }
  return result
 }
 await expect(transferRemote(localPeer,'owner-1',{source:{host:'box',path:remoteSource},destination:{host:'local',path:localDest},overwrite:true},tamperDownload,()=>{})).rejects.toThrow(/digest mismatch|integrity mismatch/)
 expect(readFileSync(localDest,'utf8')).toBe('local-keep')
 expect(staging(localRoot)).toEqual([])
 expect(staging(remoteRoot)).toEqual([])
})

test('cleans staging on both sides when aborted or interrupted',async()=>{
 const{localRoot,remoteRoot,localPeer,call}=setup()
 const localSource=join(localRoot,'source.bin')
 const remoteDest=join(remoteRoot,'target.bin')
 writeFileSync(localSource,content(140000))

 const controller=new AbortController()
 await expect(transferRemote(localPeer,'owner-1',{source:{host:'local',path:localSource},destination:{host:'box',path:remoteDest}},call,bytes=>{if(bytes>0)controller.abort()},controller.signal)).rejects.toThrow(/aborted/)
 expect(existsSync(remoteDest)).toBe(false)
 expect(staging(remoteRoot)).toEqual([])
 expect(readdirSync(localRoot)).toEqual(['source.bin'])

 const remoteSource=join(remoteRoot,'remote.bin')
 const localDest=join(localRoot,'downloaded.bin')
 writeFileSync(remoteSource,content(140000))
 const downloadController=new AbortController()
 await expect(transferRemote(localPeer,'owner-1',{source:{host:'box',path:remoteSource},destination:{host:'local',path:localDest}},call,bytes=>{if(bytes>0)downloadController.abort()},downloadController.signal)).rejects.toThrow(/aborted/)
 expect(existsSync(localDest)).toBe(false)
 expect(readdirSync(localRoot)).toEqual(['source.bin'])
 expect(staging(localRoot)).toEqual([])
 expect(staging(remoteRoot)).toEqual([])

 let chunks=0
 const failing=async(op:string,args:any)=>{
  if(op==='file.upload.chunk'){
   chunks+=1
   if(chunks===2)throw new Error('connection lost')
  }
  return call(op,args)
 }
 await expect(transferRemote(localPeer,'owner-1',{source:{host:'local',path:localSource},destination:{host:'box',path:remoteDest}},failing,()=>{})).rejects.toThrow(/connection lost/)
 expect(existsSync(remoteDest)).toBe(false)
 expect(staging(remoteRoot)).toEqual([])
 expect(readdirSync(localRoot)).toEqual(['source.bin'])
})

test('aborts remote begin when its response is lost in both directions',async()=>{
 const{localRoot,remoteRoot,localPeer,call}=setup()
 for(const direction of ['upload','download']){
  const upload=direction==='upload'
  const local={host:'local',path:join(localRoot,upload?'source.bin':'downloaded.bin')}
  const remote={host:'box',path:join(remoteRoot,upload?'target.bin':'remote.bin')}
  const source=upload?local:remote
  const destination=upload?remote:local
  const data=content(upload?70000:4096)
  writeFileSync(source.path,data)
  const begin=`file.${direction}.begin`,abort=`file.${direction}.abort`
  const aborts:string[]=[]
  let transfer_id=''
  const lostBegin=async(op:string,args:any)=>{
   if(op===begin){
    transfer_id=args.transfer_id
    await call(op,args)
    throw new Error('begin response lost')
   }
   if(op===abort)aborts.push(op)
   return call(op,args)
  }
  await expect(transferRemote(localPeer,'owner-1',{source,destination},lostBegin,()=>{})).rejects.toThrow(/begin response lost/)
  expect(aborts).toEqual([abort])
  expect(existsSync(destination.path)).toBe(false)
  expect(readdirSync(localRoot)).toEqual(['source.bin'])
  expect(staging(localRoot)).toEqual([])
  expect(staging(remoteRoot)).toEqual([])
  const args={direction,transfer_id,path:remote.path}
  await call(begin,upload?{...args,total:data.length,sha256:sha256(data)}:args)
  await call(abort,{direction,transfer_id})
  expect(staging(remoteRoot)).toEqual([])
 }
})

test('does not replace destinations when aborted during the final chunk or remote finish',async()=>{
 const{localRoot,remoteRoot,localPeer,call}=setup()
 const localSource=join(localRoot,'source.bin')
 const remoteDest=join(remoteRoot,'target.bin')
 const upload=content(140000)
 writeFileSync(localSource,upload)
 writeFileSync(remoteDest,'keep')
 const uploadController=new AbortController()
 const abortFinalUploadChunk=async(op:string,args:any)=>{
  const result=await call(op,args)
  if(op==='file.upload.chunk'&&result?.offset===upload.length)uploadController.abort()
  return result
 }
 await expect(transferRemote(localPeer,'owner-1',{source:{host:'local',path:localSource},destination:{host:'box',path:remoteDest},overwrite:true},abortFinalUploadChunk,()=>{},uploadController.signal)).rejects.toThrow(/aborted/)
 expect(readFileSync(remoteDest,'utf8')).toBe('keep')
 expect(staging(remoteRoot)).toEqual([])
 expect(readdirSync(localRoot)).toEqual(['source.bin'])

 const remoteSource=join(remoteRoot,'remote.bin')
 const localDest=join(localRoot,'local-target.bin')
 const download=content(140000)
 writeFileSync(remoteSource,download)
 writeFileSync(localDest,'local-keep')
 const downloadController=new AbortController()
 const abortRemoteFinish=async(op:string,args:any)=>{
  const result=await call(op,args)
  if(op==='file.download.finish')downloadController.abort()
  return result
 }
 await expect(transferRemote(localPeer,'owner-1',{source:{host:'box',path:remoteSource},destination:{host:'local',path:localDest},overwrite:true},abortRemoteFinish,()=>{},downloadController.signal)).rejects.toThrow(/aborted/)
 expect(readFileSync(localDest,'utf8')).toBe('local-keep')
 expect(readFileSync(remoteSource).equals(download)).toBe(true)
 expect(staging(localRoot)).toEqual([])
 expect(staging(remoteRoot)).toEqual([])
})

test('verifies existing checkouts and rejects stale revision mismatches',async()=>{
 const{localRoot,remoteRoot,localPeer,call}=setup()
 const repo=join(localRoot,'repo')
 const head=initRepo(repo)
 const remoteCheckout=join(remoteRoot,'checkout')
 git(remoteRoot,['clone','-q',repo,remoteCheckout])

 const existing=await transferRemote(localPeer,'owner-1',{source:{host:'local',path:repo},destination:{host:'box',path:remoteCheckout},strategy:'existing'},call,()=>{})
 expect(existing).toMatchObject({host:'box',bytes:0,sha256:'',path:remoteCheckout,strategy:'existing',revision:head,files:2})
 expect(existing.transfer_id).toMatch(/^[0-9a-f]{32}$/)

 writeFileSync(join(repo,'a.txt'),'three\n')
 git(repo,['add','a.txt'])
 git(repo,['-c','user.name=test','-c','user.email=test@example.com','-c','commit.gpgsign=false','commit','-q','-m','second'])
 git(remoteCheckout,['fetch','-q',repo,'HEAD'])
 await expect(transferRemote(localPeer,'owner-1',{source:{host:'local',path:repo},destination:{host:'box',path:remoteCheckout},strategy:'existing'},call,()=>{})).rejects.toThrow(/revision mismatch/)
 expect(staging(remoteRoot)).toEqual([])
})

test('transfers revision and snapshot trees and protects existing destinations',async()=>{
 const{localRoot,remoteRoot,localPeer,call}=setup()
 const repo=join(localRoot,'repo')
 const head=initRepo(repo)

 const revisionDest=join(remoteRoot,'revision')
 const revisionProgress:[number,number][]=[]
 const revision=await transferRemote(localPeer,'owner-1',{source:{host:'local',path:repo},destination:{host:'box',path:revisionDest},strategy:'revision'},call,(bytes,total)=>revisionProgress.push([bytes,total]))
 expect(revision).toMatchObject({host:'box',path:revisionDest,strategy:'revision',revision:head,files:2})
 expect(revision.bytes).toBeGreaterThan(0)
 expect(revision.sha256).toMatch(/^[0-9a-f]{64}$/)
 expect(readFileSync(join(revisionDest,'a.txt'),'utf8')).toBe('one\n')
 expect(readFileSync(join(revisionDest,'del.txt'),'utf8')).toBe('gone\n')
 expect(revisionProgress.at(-1)).toEqual([revision.bytes,revision.bytes])

 writeFileSync(join(repo,'a.txt'),'two\n')
 rmSync(join(repo,'del.txt'))
 writeFileSync(join(repo,'b.txt'),'bee\n')
 writeFileSync(join(repo,'c.txt'),'see\n')
 const snapshotDest=join(remoteRoot,'snapshot')
 const snapshot=await transferRemote(localPeer,'owner-1',{source:{host:'local',path:repo},destination:{host:'box',path:snapshotDest},strategy:'snapshot',untracked:['b.txt']},call,()=>{})
 expect(snapshot).toMatchObject({host:'box',path:snapshotDest,strategy:'snapshot',revision:head,files:2})
 expect(readFileSync(join(snapshotDest,'a.txt'),'utf8')).toBe('two\n')
 expect(readFileSync(join(snapshotDest,'b.txt'),'utf8')).toBe('bee\n')
 expect(existsSync(join(snapshotDest,'del.txt'))).toBe(false)
 expect(existsSync(join(snapshotDest,'c.txt'))).toBe(false)
 expect(staging(remoteRoot)).toEqual([])

 await expect(transferRemote(localPeer,'owner-1',{source:{host:'local',path:repo},destination:{host:'box',path:revisionDest},strategy:'revision',overwrite:true},call,()=>{})).rejects.toThrow(/directory|destination exists/)
 expect(readFileSync(join(revisionDest,'a.txt'),'utf8')).toBe('one\n')
})

test('only file transfers treat an empty revision as omitted',()=>{
 const {localRoot,remoteRoot}=setup()
 const args={source:{host:'local',path:join(localRoot,'a')},destination:{host:'box',path:join(remoteRoot,'a')}}
 expect(transferArgs({...args,revision:''}).clean).toEqual(args)
 for(const strategy of ['existing','revision','snapshot']){
  expect(()=>transferArgs({...args,strategy,revision:''})).toThrow('invalid revision')
 }
 expect(()=>transferArgs({...args,strategy:'file',revision:42})).toThrow('invalid revision')
})

test('accepts folder aliases only for single-file uploads and omits empty options',async()=>{
 const {localRoot,remoteRoot,localPeer,call}=setup()
 const source={host:'local',path:join(localRoot,'report.txt')}
 const destination={host:'box',path:join(remoteRoot,'report.txt')}
 expect(transferArgs({source,destination:{...destination,folder:''},revision:''}).clean).toEqual({source,destination})
 for(const folder of ['downloads','desktop','documents']){
  const target={host:'box',folder,path:'report 1.txt'}
  expect(transferArgs({source,destination:target,revision:''}).clean).toEqual({source,destination:target})
  for(const strategy of ['existing','revision','snapshot']){
   expect(()=>transferArgs({source,destination:target,strategy})).toThrow(/folder/)
  }
  await expect(transferRemote(localPeer,'owner-1',{source,destination:target},call,()=>{})).rejects.toThrow(/unresolved destination folder/)
 }
 expect(()=>transferArgs({source:destination,destination:{host:'local',folder:'downloads',path:'report.txt'}})).toThrow(/folder/)
 expect(()=>transferArgs({source:{...source,folder:'desktop'},destination})).toThrow(/unexpected field/)
 for(const folder of ['other',' ',null,false,1]){
  expect(()=>transferArgs({source,destination:{host:'box',folder,path:'report.txt'}})).toThrow()
 }
 for(const path of ['','.','..','sub/file','sub\\file','C:file','file:stream','a\nb','a\x7fb','a\0b']){
  expect(()=>transferArgs({source,destination:{host:'box',folder:'desktop',path},strategy:'file'})).toThrow(/destination.path/)
 }
})

test('validates shared transfer arguments without arbitrary limits or local OS assumptions for remote paths',()=>{
 const{localRoot}=setup()
 const source=join(localRoot,'source.bin')
 const remote=process.platform==='win32'?'/remote/target.bin':'C:\\remote\\target.bin'
 const untracked=Array.from({length:1001},(_,index)=>`file-${index}.txt`)
 const revision='a'.repeat(300)
 const parsed=transferArgs({source:{host:'local',path:source},destination:{host:'box',path:remote},strategy:'snapshot',untracked,revision})
 expect(parsed).toMatchObject({remoteHost:'box',direction:'upload',remotePath:remote,strategy:'snapshot',revision,untracked,overwrite:false})
 expect(parsed.clean).toMatchObject({strategy:'snapshot',revision,untracked})
 expect(()=>transferArgs({source:{host:'local',path:source},destination:{host:'box',path:remote},approved:true})).toThrow(/unexpected field/)
 const hidden={source:{host:'local',path:source},destination:{host:'box',path:remote}}
 Object.defineProperty(hidden,'hidden',{value:true})
 expect(()=>transferArgs(hidden)).toThrow(/unexpected field/)
 expect(()=>transferArgs({source:{host:'local',path:source,extra:true},destination:{host:'box',path:remote}})).toThrow(/unexpected field/)
})

test('leaves relative remote path rejection to the remote endpoint',async()=>{
 const{localRoot,remoteRoot,localPeer,call}=setup()
 const source=join(localRoot,'source.bin')
 writeFileSync(source,'payload')
 await expect(transferRemote(localPeer,'owner-1',{source:{host:'local',path:source},destination:{host:'box',path:'relative.bin'}},call,()=>{})).rejects.toThrow(/unsafe path/)
 expect(readdirSync(localRoot)).toEqual(['source.bin'])
 expect(staging(remoteRoot)).toEqual([])
})

test('rejects invalid host selection and arguments before any remote call',async()=>{
 const{localRoot,localPeer}=setup()
 const source=join(localRoot,'source.bin')
 let calls=0
 const call=async()=>{calls+=1;throw new Error('unexpected call')}
 const cases:any[]=[
  {source:{host:'local',path:source},destination:{host:'local',path:join(localRoot,'b')}},
  {source:{host:'box',path:source},destination:{host:'box',path:join(localRoot,'b')}},
  {source:{host:'local',path:source},destination:{host:'other',path:join(localRoot,'b')}},
  {source:{host:'local',path:'relative.bin'},destination:{host:'box',path:join(localRoot,'b')}},
  {source:{host:'box',path:source},destination:{host:'local',path:join(localRoot,'b')},strategy:'revision'},
  {source:{host:'local',path:source},destination:{host:'box',path:join(localRoot,'b')},strategy:'bogus'},
  {source:{host:'local',path:source},destination:{host:'box',path:join(localRoot,'b')},overwrite:'yes'},
 ]
 for(const args of cases)await expect(transferRemote(localPeer,'owner-1',args,call,()=>{})).rejects.toThrow()
 expect(calls).toBe(0)
})
