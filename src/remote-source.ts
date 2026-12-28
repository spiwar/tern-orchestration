import {copyFileSync,createReadStream,lstatSync,mkdirSync,mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {chmod,lstat,mkdir,open,realpath,rename,rm} from 'node:fs/promises'
import type {FileHandle} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path'
import type {FileSink} from 'bun'
import type {Peer} from './remote-policy'
import {safePath} from './remote-policy'

export type PreparedSource={path:string;revision:string;files:number;cleanup:()=>void}

type TarEntry={path:string;type:'file'|'dir';mode:number;size:number}

const BLOCK=512
const isWindows=process.platform==='win32'

function gitEnv(extra?:Record<string,string>):Record<string,string>{
 const env:Record<string,string>={}
 for(const [key,value] of Object.entries(process.env)){
  if(value===undefined) continue
  if(key==='GIT_DIR'||key==='GIT_WORK_TREE'||key==='GIT_INDEX_FILE'||key==='GIT_COMMON_DIR'||key==='GIT_OBJECT_DIRECTORY'||key==='GIT_ALTERNATE_OBJECT_DIRECTORIES'||key==='GIT_NAMESPACE'||key==='GIT_PREFIX') continue
  env[key]=value
 }
 env.GIT_TERMINAL_PROMPT='0'
 if(extra) Object.assign(env,extra)
 return env
}

function gitCmd(repo:string,args:string[],hooks?:string):string[]{
 const cmd=['git','--no-optional-locks','--literal-pathspecs','-C',repo,'-c','core.fsmonitor=false','-c','submodule.recurse=false']
 if(hooks) cmd.push('-c',`core.hooksPath=${hooks.replace(/\\/g,'/')}`)
 cmd.push(...args)
 return cmd
}

async function gitCapture(repo:string,args:string[],hooks?:string,extraEnv?:Record<string,string>):Promise<{code:number;stdout:string;stderr:string}>{
 const proc=Bun.spawn({cmd:gitCmd(repo,args,hooks),stdout:'pipe',stderr:'pipe',env:gitEnv(extraEnv),windowsHide:true})
 const [stdout,stderr]=await Promise.all([new Response(proc.stdout).text(),new Response(proc.stderr).text()])
 const code=await proc.exited
 return {code,stdout,stderr}
}

async function gitOk(repo:string,args:string[],what:string,hooks?:string,extraEnv?:Record<string,string>):Promise<string>{
 const result=await gitCapture(repo,args,hooks,extraEnv)
 if(result.code!==0) throw new Error(`git ${what} failed: ${(result.stderr||result.stdout).trim()||`exit ${result.code}`}`)
 return result.stdout
}

function samePath(a:string,b:string):boolean{
 const left=realpathSync(a)
 const right=realpathSync(b)
 return process.platform==='win32'?left.toLowerCase()===right.toLowerCase():left===right
}

async function verifyRepoRoot(repo:string,hooks?:string):Promise<void>{
 const inside=await gitCapture(repo,['rev-parse','--is-inside-work-tree'],hooks)
 if(inside.code!==0||inside.stdout.trim()!=='true') throw new Error('Source is not a git checkout')
 const top=await gitCapture(repo,['rev-parse','--show-toplevel'],hooks)
 if(top.code!==0) throw new Error('Source is not a git checkout')
 if(!samePath(repo,top.stdout.trim())) throw new Error('Source must be the git checkout root')
}

async function resolveCommit(repo:string,revision:string,hooks?:string):Promise<string>{
 const ref=typeof revision==='string'?revision.trim():''
 if(!ref||ref.includes('\0')||ref.startsWith('-')) throw new Error('Invalid revision')
 const result=await gitCapture(repo,['rev-parse','--verify','--end-of-options',`${ref}^{commit}`],hooks)
 if(result.code!==0) throw new Error(`Cannot resolve revision: ${(result.stderr||result.stdout).trim()}`)
 const sha=result.stdout.trim()
 if(!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) throw new Error('Invalid revision')
 return sha
}

function validateEntryPath(raw:string):string[]{
 if(!raw||raw.includes('\0')||raw.includes('\\')) throw new Error('Unsafe archive path')
 if(raw.startsWith('/')||/^[A-Za-z]:/.test(raw)) throw new Error('Unsafe archive path')
 const parts=raw.split('/')
 while(parts.length&&parts[parts.length-1]==='') parts.pop()
 if(!parts.length) throw new Error('Unsafe archive path')
 for(const part of parts){
  if(!part||part==='.'||part==='..') throw new Error('Unsafe archive path')
  if(part.toLowerCase()==='.git') throw new Error('Unsafe archive path')
  if(/[\x00-\x1f\x7f]/.test(part)) throw new Error('Unsafe archive path')
  if(isWindows){
   if(/[<>:"|?*]/.test(part)||/[. ]$/.test(part)) throw new Error('Unsafe archive path')
   if(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(part)) throw new Error('Unsafe archive path')
  }
 }
 return parts
}

function normalizeUntracked(path:string):string{
 const parts=validateEntryPath(isWindows?path.replace(/\\/g,'/'):path)
 return parts.join('/')
}

function validateUntrackedPaths(repo:string,paths:string[]):void{
 for(const path of paths){
  const parts=path.split('/')
  let current=repo
  for(let i=0;i<parts.length;i++){
   current=join(current,parts[i]!)
   let stat
   try{stat=lstatSync(current)}catch{throw new Error(`Untracked path not found: ${path}`)}
   if(stat.isSymbolicLink()) throw new Error(`Untracked path must not use symlinks: ${path}`)
   if(i<parts.length-1&&!stat.isDirectory()) throw new Error(`Untracked path is not a file or directory: ${path}`)
   if(i===parts.length-1&&!stat.isFile()&&!stat.isDirectory()) throw new Error(`Untracked path is not a regular file or directory: ${path}`)
  }
 }
}

function parseNumber(field:Buffer):number{
 if((field[0]!&0x80)!==0){
  let value=BigInt(field[0]!&0x7f)
  for(let i=1;i<field.length;i++) value=(value<<8n)|BigInt(field[i]!)
  if((field[0]!&0x40)!==0) value-=1n<<BigInt(field.length*8-1)
  if(value<0n||value>BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Invalid archive number')
  return Number(value)
 }
 const text=field.toString('latin1').replace(/\0.*$/,'').trim()
 if(!text) return 0
 if(!/^[0-7]+$/.test(text)) throw new Error('Invalid archive number')
 const value=parseInt(text,8)
 if(!Number.isSafeInteger(value)) throw new Error('Invalid archive number')
 return value
}

function textField(field:Buffer):string{
 const end=field.indexOf(0)
 return field.subarray(0,end<0?field.length:end).toString('utf8')
}

function stripNul(text:string):string{
 const end=text.indexOf('\0')
 return end<0?text:text.slice(0,end)
}

function parsePax(data:Buffer):Record<string,string>{
 const out:Record<string,string>={}
 let pos=0
 while(pos<data.length){
  const space=data.indexOf(0x20,pos)
  if(space<0) throw new Error('Invalid archive metadata')
  const lengthText=data.subarray(pos,space).toString('latin1')
  if(!/^[0-9]+$/.test(lengthText)) throw new Error('Invalid archive metadata')
  const length=Number(lengthText)
  if(!Number.isSafeInteger(length)||length<=space-pos+1||pos+length>data.length) throw new Error('Invalid archive metadata')
  if(data[pos+length-1]!==0x0a) throw new Error('Invalid archive metadata')
  const record=data.subarray(space+1,pos+length-1).toString('utf8')
  const eq=record.indexOf('=')
  if(eq<=0) throw new Error('Invalid archive metadata')
  out[record.slice(0,eq)]=record.slice(eq+1)
  pos+=length
 }
 return out
}

function verifyChecksum(header:Buffer):void{
 const text=header.subarray(148,156).toString('latin1').replace(/\0.*$/,'').trim()
 if(!/^[0-7]+$/.test(text)) throw new Error('Invalid archive header')
 const stored=parseInt(text,8)
 let sum=0
 for(let i=0;i<BLOCK;i++) sum+=(i>=148&&i<156)?32:header[i]!
 if(sum!==stored) throw new Error('Invalid archive checksum')
}

function padding(size:number):number{
 const rest=size%BLOCK
 return rest?BLOCK-rest:0
}

class ByteReader{
 private chunks:Buffer[]=[]
 private offset=0
 private total=0
 private iter:AsyncIterator<Uint8Array>
 private ended=false

 constructor(source:string|AsyncIterable<Uint8Array>){
  const iterable:AsyncIterable<Uint8Array>=typeof source==='string'?createReadStream(source):source
  this.iter=iterable[Symbol.asyncIterator]()
 }

 private async pump():Promise<boolean>{
  if(this.ended) return false
  const next=await this.iter.next()
  if(next.done){this.ended=true;return false}
  const chunk=Buffer.isBuffer(next.value)?next.value:Buffer.from(next.value)
  if(chunk.length){this.chunks.push(chunk);this.total+=chunk.length}
  return true
 }

 async readLine():Promise<string>{
  const parts:Buffer[]=[]
  for(;;){
   if(this.total===0){
    if(!await this.pump()) throw new Error('Unexpected end of archive')
   }
   const head=this.chunks[0]!
   const newline=head.indexOf(0x0a,this.offset)
   if(newline>=0){
    parts.push(head.subarray(this.offset,newline))
    const consumed=newline-this.offset+1
    this.offset+=consumed
    this.total-=consumed
    if(this.offset===head.length){this.chunks.shift();this.offset=0}
    return Buffer.concat(parts).toString('latin1')
   }
   parts.push(head.subarray(this.offset))
   this.total-=head.length-this.offset
   this.chunks.shift()
   this.offset=0
  }
 }

 async readExact(size:number):Promise<Buffer>{
  if(size===0) return Buffer.alloc(0)
  while(this.total<size){
   if(!await this.pump()) throw new Error('Unexpected end of archive')
  }
  const out=Buffer.allocUnsafe(size)
  let written=0
  while(written<size){
   const head=this.chunks[0]!
   const take=Math.min(head.length-this.offset,size-written)
   head.copy(out,written,this.offset,this.offset+take)
   written+=take
   this.offset+=take
   this.total-=take
   if(this.offset===head.length){this.chunks.shift();this.offset=0}
  }
  return out
 }

 async *stream(size:number):AsyncGenerator<Buffer>{
  let left=size
  while(left>0){
   if(this.total===0){
    if(!await this.pump()) throw new Error('Unexpected end of archive')
    continue
   }
   const head=this.chunks[0]!
   const take=Math.min(head.length-this.offset,left)
   yield head.subarray(this.offset,this.offset+take)
   this.offset+=take
   this.total-=take
   left-=take
   if(this.offset===head.length){this.chunks.shift();this.offset=0}
  }
 }

 async skip(size:number):Promise<void>{
  let left=size
  while(left>0){
   if(this.total===0){
    if(!await this.pump()) throw new Error('Unexpected end of archive')
    continue
   }
   const head=this.chunks[0]!
   const take=Math.min(head.length-this.offset,left)
   this.offset+=take
   this.total-=take
   left-=take
   if(this.offset===head.length){this.chunks.shift();this.offset=0}
  }
 }

 async close():Promise<void>{
  try{await this.iter.return?.()}catch{}
 }
}

class TarReader{
 private pending:Record<string,string>={}
 private longName?:string

 constructor(private reader:ByteReader){}

 async next():Promise<TarEntry|null>{
  for(;;){
   const header=await this.reader.readExact(BLOCK)
   if(header.every(byte=>byte===0)) return null
   verifyChecksum(header)
   const type=String.fromCharCode(header[156]!)
   const size=parseNumber(header.subarray(124,136))
   const name=textField(header.subarray(0,100))
   const magic=header.subarray(257,263).toString('latin1')
   const prefix=magic.startsWith('ustar')?textField(header.subarray(345,500)):''
   const mode=parseNumber(header.subarray(100,108))
   if(type==='x'||type==='g'||type==='L'||type==='K'){
    if(size>16*1024*1024) throw new Error('Archive metadata too large')
    const data=await this.reader.readExact(size)
    await this.reader.skip(padding(size))
    if(type==='x') this.pending={...this.pending,...parsePax(data)}
    else if(type==='g') parsePax(data)
    else if(type==='L') this.longName=stripNul(data.toString('utf8'))
    continue
   }
   const meta=this.pending
   this.pending={}
   const rawPath=meta.path??this.longName??(prefix?`${prefix}/${name}`:name)
   this.longName=undefined
   let entrySize=size
   if(meta.size!==undefined){
    if(!/^[0-9]+$/.test(meta.size)) throw new Error('Invalid archive metadata')
    entrySize=Number(meta.size)
    if(!Number.isSafeInteger(entrySize)) throw new Error('Invalid archive metadata')
   }
   if(type==='0'||type==='\0') return {path:validateEntryPath(rawPath).join('/'),type:'file',mode,size:entrySize}
   if(type==='5'){
    if(entrySize!==0) throw new Error('Invalid archive directory')
    return {path:validateEntryPath(rawPath).join('/'),type:'dir',mode,size:0}
   }
   throw new Error(`Unsupported archive entry type: ${type}`)
  }
 }

 async *data(entry:TarEntry):AsyncGenerator<Buffer>{
  if(entry.size>0) yield* this.reader.stream(entry.size)
  await this.reader.skip(padding(entry.size))
 }

 async skipEntry(entry:TarEntry):Promise<void>{
  await this.reader.skip(entry.size+padding(entry.size))
 }
}

function paxRecord(key:string,value:string):Buffer{
 const rest=Buffer.from(` ${key}=${value}\n`,'utf8')
 for(let digits=1;;digits++){
  const total=digits+rest.length
  if(String(total).length===digits) return Buffer.concat([Buffer.from(String(total),'latin1'),rest])
 }
}

function tarHeader(name:Buffer,size:number,mode:number,type:string):Buffer{
 const block=Buffer.alloc(BLOCK)
 name.copy(block,0,0,Math.min(name.length,100))
 block.write(mode.toString(8).padStart(7,'0')+'\0',100,8,'latin1')
 block.write('0000000\0',108,8,'latin1')
 block.write('0000000\0',116,8,'latin1')
 block.write(size.toString(8).padStart(11,'0')+'\0',124,12,'latin1')
 block.write('00000000000\0',136,12,'latin1')
 block.write('        ',148,8,'latin1')
 block.write(type,156,1,'latin1')
 block.write('ustar\0',257,6,'latin1')
 block.write('00',263,2,'latin1')
 let sum=0
 for(let i=0;i<BLOCK;i++) sum+=block[i]!
 block.write(sum.toString(8).padStart(6,'0')+'\0 ',148,8,'latin1')
 return block
}

async function writeTarHeader(handle:FileHandle,name:Buffer,size:number,mode:number,type:string):Promise<void>{
 await writeAll(handle,tarHeader(name,size,mode,type))
}

async function writePadding(handle:FileHandle,size:number):Promise<void>{
 const pad=padding(size)
 if(pad) await writeAll(handle,Buffer.alloc(pad))
}

async function *treeEntries(repo:string,tree:string,hooks?:string):AsyncGenerator<{mode:string;type:string;oid:string;path:string}>{
 const proc=Bun.spawn({cmd:gitCmd(repo,['ls-tree','-r','-z',tree],hooks),stdout:'pipe',stderr:'pipe',env:gitEnv(),windowsHide:true})
 const stderrPromise=new Response(proc.stderr).text().catch(()=> '')
 let pending=Buffer.alloc(0)
 try{
  for await(const chunk of proc.stdout){
   const buf=pending.length?Buffer.concat([pending,Buffer.from(chunk)]):Buffer.from(chunk)
   let start=0
   for(;;){
    const nul=buf.indexOf(0,start)
    if(nul<0){pending=buf.subarray(start);break}
    const record=buf.subarray(start,nul)
    const tab=record.indexOf(9)
    if(tab<0) throw new Error('Unexpected git ls-tree output')
    const fields=record.subarray(0,tab).toString('latin1').split(' ')
    if(fields.length!==3) throw new Error('Unexpected git ls-tree output')
    yield {mode:fields[0]!,type:fields[1]!,oid:fields[2]!,path:record.subarray(tab+1).toString('utf8')}
    start=nul+1
   }
  }
  if(pending.length) throw new Error('Unexpected git ls-tree output')
  const stderr=await stderrPromise
  const code=await proc.exited
  if(code!==0) throw new Error(`git ls-tree failed: ${stderr.trim()||`exit ${code}`}`)
 }catch(error){
  try{proc.kill()}catch{}
  throw error
 }finally{
  try{proc.kill()}catch{}
 }
}

async function writeArchive(repo:string,tree:string,archive:string,hooks?:string):Promise<number>{
 const out=await open(archive,'wx',0o600)
 const cat=Bun.spawn({cmd:gitCmd(repo,['cat-file','--batch'],hooks),stdin:'pipe',stdout:'pipe',stderr:'pipe',env:gitEnv(),windowsHide:true})
 const input=cat.stdin as FileSink
 const reader=new ByteReader(cat.stdout)
 const stderrPromise=new Response(cat.stderr).text().catch(()=> '')
 let files=0
 let finished=false
 try{
  for await(const entry of treeEntries(repo,tree,hooks)){
   if(entry.mode==='160000'||entry.type==='commit') throw new Error(`Unsupported git entry (submodule/gitlink): ${entry.path}`)
   if(entry.mode==='120000') throw new Error(`Unsupported git entry (symlink): ${entry.path}`)
   if(entry.type!=='blob'||(entry.mode!=='100644'&&entry.mode!=='100755')) throw new Error(`Unsupported git entry (${entry.mode} ${entry.type}): ${entry.path}`)
   const path=validateEntryPath(entry.path).join('/')
   const written=input.write(`${entry.oid}\n`)
   if(typeof written!=='number') await written
   await input.flush()
   const header=await reader.readLine()
   const fields=header.split(' ')
   if(fields.length!==3||fields[1]!=='blob') throw new Error(`Unsupported git object: ${path}`)
   const size=Number(fields[2])
   if(!Number.isSafeInteger(size)||size<0) throw new Error(`Invalid git object size: ${path}`)
   const mode=entry.mode==='100755'?0o755:0o644
   const pathBytes=Buffer.from(path,'utf8')
   const maxOctal=0o77777777777
   const pax:Buffer[]=[]
   if(pathBytes.length>100) pax.push(paxRecord('path',path))
   if(size>maxOctal) pax.push(paxRecord('size',String(size)))
   if(pax.length){
    const data=Buffer.concat(pax)
    await writeTarHeader(out,Buffer.from('PaxHeaders.0/entry','utf8'),data.length,0o644,'x')
    await writeAll(out,data)
    await writePadding(out,data.length)
   }
   await writeTarHeader(out,pathBytes.length<=100?pathBytes:Buffer.from('pax-entry','utf8'),size<=maxOctal?size:0,mode,'0')
   for await(const chunk of reader.stream(size)) await writeAll(out,chunk)
   await writePadding(out,size)
   const newline=await reader.readExact(1)
   if(newline[0]!==0x0a) throw new Error(`Unexpected git cat-file output for ${path}`)
   files++
  }
  await input.end()
  finished=true
  const stderr=await stderrPromise
  const code=await cat.exited
  if(code!==0) throw new Error(`git cat-file failed: ${stderr.trim()||`exit ${code}`}`)
  await writeAll(out,Buffer.alloc(BLOCK*2))
  return files
 }catch(error){
  if(!finished){
   try{cat.kill()}catch{}
   try{await input.end()}catch{}
  }
  throw error
 }finally{
  await reader.close().catch(()=>{})
  await out.close().catch(()=>{})
 }
}

async function countTreeFiles(repo:string,sha:string,hooks?:string):Promise<number>{
 const proc=Bun.spawn({cmd:gitCmd(repo,['ls-tree','-r','-z',sha],hooks),stdout:'pipe',stderr:'pipe',env:gitEnv(),windowsHide:true})
 let count=0
 let pending=Buffer.alloc(0)
 const read=async()=>{
  for await(const chunk of proc.stdout){
   const buf=pending.length?Buffer.concat([pending,Buffer.from(chunk)]):Buffer.from(chunk)
   let start=0
   for(;;){
    const nul=buf.indexOf(0,start)
    if(nul<0){pending=buf.subarray(start);break}
    const record=buf.subarray(start,nul)
    const first=record.indexOf(32)
    const second=first<0?-1:record.indexOf(32,first+1)
    if(first<0||second<0) throw new Error('Unexpected git ls-tree output')
    if(record.subarray(first+1,second).toString('latin1')==='blob') count++
    start=nul+1
   }
  }
 }
 try{
  const [stderr]=await Promise.all([new Response(proc.stderr).text(),read()])
  const code=await proc.exited
  if(code!==0) throw new Error(`git ls-tree failed: ${stderr.trim()||`exit ${code}`}`)
 }catch(error){
  proc.kill()
  throw error
 }
 return count
}

async function ensureParents(root:string,rel:string,kinds:Map<string,'file'|'dir'>):Promise<void>{
 const parts=rel.split('/')
 let current=''
 for(let i=0;i<parts.length-1;i++){
  const part=parts[i]!
  current=current?`${current}/${part}`:part
  const kind=kinds.get(current)
  if(kind==='file') throw new Error('Archive path conflict')
  if(!kind){
   await mkdir(join(root,...current.split('/')))
   kinds.set(current,'dir')
  }
 }
}

async function writeAll(handle:FileHandle,chunk:Buffer):Promise<void>{
 let offset=0
 while(offset<chunk.length){
  const {bytesWritten}=await handle.write(chunk,offset,chunk.length-offset)
  if(bytesWritten<=0) throw new Error('Failed to write archive file')
  offset+=bytesWritten
 }
}

export async function prepareSource(peer:Peer,args:any):Promise<PreparedSource>{
 if(!args||typeof args!=='object') throw new Error('Invalid source arguments')
 const rawPath=typeof args.path==='string'?args.path:args.source&&typeof args.source.path==='string'?args.source.path:undefined
 if(!rawPath) throw new Error('Source path is required')
 const strategy=args.strategy??args.source?.strategy
 if(strategy!=='revision'&&strategy!=='snapshot') throw new Error('Unsupported source strategy')
 const rawRevision=args.revision??args.source?.revision
 if(rawRevision!==undefined&&typeof rawRevision!=='string') throw new Error('Invalid revision')
 const rawUntracked=args.untracked??args.source?.untracked
 if(rawUntracked!==undefined&&(!Array.isArray(rawUntracked)||rawUntracked.some((item:any)=>typeof item!=='string'))) throw new Error('Invalid untracked paths')
 const repo=safePath(peer,rawPath,false)
 const tempDir=mkdtempSync(join(tmpdir(),'tern-orch-source-'))
 const cleanup=()=>{rmSync(tempDir,{recursive:true,force:true})}
 try{
  const hooks=join(tempDir,'hooks')
  mkdirSync(hooks)
  await verifyRepoRoot(repo,hooks)
  const archive=join(tempDir,'source.tar')
  let revision:string
  let tree:string
  if(strategy==='revision'){
   revision=await resolveCommit(repo,rawRevision||'HEAD',hooks)
   tree=revision
  }else{
   const untracked:string[]=(rawUntracked??[]).map((item:string)=>normalizeUntracked(item))
   revision=await resolveCommit(repo,'HEAD',hooks)
   const index=join(tempDir,'index')
   const env={GIT_INDEX_FILE:index}
   const realIndex=resolve(repo,(await gitOk(repo,['rev-parse','--git-path','index'],'resolve index',hooks)).trim())
   try{copyFileSync(realIndex,index)}catch(error){
    const code=error&&typeof error==='object'&&'code' in error?error.code:undefined
    if(code!=='ENOENT') throw error
    await gitOk(repo,['read-tree',revision],'read-tree',hooks,env)
   }
   await gitOk(repo,['add','-u','--','.'],'add tracked changes',hooks,env)
   if(untracked.length){
    validateUntrackedPaths(repo,untracked)
    await gitOk(repo,['add','--',...untracked],'add untracked files',hooks,env)
   }
   tree=(await gitOk(repo,['write-tree'],'write-tree',hooks,env)).trim()
   if(!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(tree)) throw new Error('Invalid snapshot tree')
  }
  const files=await writeArchive(repo,tree,archive,hooks)
  return {path:archive,revision,files,cleanup}
 }catch(error){
  cleanup()
  throw error
 }
}

const finalizeLocks=new Map<string,Promise<void>>()

function withFinalizeLock<T>(key:string,fn:()=>Promise<T>):Promise<T>{
 const previous=finalizeLocks.get(key)??Promise.resolve()
 const run=previous.catch(()=>{}).then(fn)
 const tail:Promise<void>=run.then(():void=>{},():void=>{})
 finalizeLocks.set(key,tail)
 tail.finally(()=>{if(finalizeLocks.get(key)===tail) finalizeLocks.delete(key)})
 return run
}

async function assertDestinationAbsent(dest:string):Promise<void>{
 try{await lstat(dest)}catch(error){
  const code=error&&typeof error==='object'&&'code' in error?error.code:undefined
  if(code==='ENOENT') return
  throw error
 }
 throw new Error('Destination already exists')
}

export async function finalizeSource(archive:string,destination:string):Promise<void>{
 const dest=resolve(destination)
 const lockKey=isWindows?dest.toLowerCase():dest
 return withFinalizeLock(lockKey,async()=>{
  const archiveStat=await lstat(archive)
  if(!archiveStat.isFile()) throw new Error('Archive must be a regular file')
  await assertDestinationAbsent(dest)
  const staging=mkdtempSync(join(dirname(dest),'.tern-staging-'))
  const kinds=new Map<string,'file'|'dir'>()
  let reader:ByteReader|undefined
  try{
   reader=new ByteReader(archive)
   const tar=new TarReader(reader)
   const root=await realpath(staging)
   for(;;){
    const entry=await tar.next()
    if(!entry) break
    const target=join(root,...entry.path.split('/'))
    const rel=relative(root,target)
    if(!rel||rel==='..'||rel.startsWith(`..${sep}`)||isAbsolute(rel)) throw new Error('Unsafe archive path')
    if(entry.type==='dir'){
     const kind=kinds.get(entry.path)
     if(kind==='file') throw new Error('Archive path conflict')
     await ensureParents(root,entry.path,kinds)
     if(!kind){
      await mkdir(target)
      kinds.set(entry.path,'dir')
     }
     await tar.skipEntry(entry)
    }else{
     if(kinds.has(entry.path)) throw new Error('Archive path conflict')
     await ensureParents(root,entry.path,kinds)
     const mode=entry.mode&0o111?0o755:0o644
     const handle=await open(target,'wx',mode)
     try{
      for await(const chunk of tar.data(entry)) await writeAll(handle,chunk)
     }finally{
      await handle.close()
     }
     await chmod(target,mode)
     kinds.set(entry.path,'file')
    }
   }
   await assertDestinationAbsent(dest)
   await rename(staging,dest)
  }catch(error){
   await reader?.close().catch(()=>{})
   await rm(staging,{recursive:true,force:true}).catch(()=>{})
   throw error
  }finally{
   await reader?.close().catch(()=>{})
  }
 })
}

export async function verifyCheckout(peer:Peer,path:string,revision:string):Promise<{revision:string;files:number}>{
 const repo=safePath(peer,path,false)
 const hooks=mkdtempSync(join(tmpdir(),'tern-orch-verify-'))
 try{
  await verifyRepoRoot(repo,hooks)
  const wanted=await resolveCommit(repo,typeof revision==='string'&&revision?revision:'HEAD',hooks)
  const head=await resolveCommit(repo,'HEAD',hooks)
  if(wanted!==head) throw new Error('Checkout revision mismatch')
  const status=await gitCapture(repo,['status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=none'],hooks)
  if(status.code!==0) throw new Error(`git status failed: ${(status.stderr||status.stdout).trim()||`exit ${status.code}`}`)
  if(status.stdout.length) throw new Error('Checkout has uncommitted or untracked changes; commit or clean the checkout, or use revision/snapshot transfer')
  const files=await countTreeFiles(repo,head,hooks)
  return {revision:head,files}
 }finally{
  rmSync(hooks,{recursive:true,force:true})
 }
}
