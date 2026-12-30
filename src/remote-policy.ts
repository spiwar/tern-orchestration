import type {Database} from 'bun:sqlite'
import {spawnSync} from 'node:child_process'
import {createHash,randomBytes} from 'node:crypto'
import {lstatSync,mkdirSync,readFileSync,realpathSync,statSync} from 'node:fs'
import {basename,dirname,isAbsolute,join,parse,relative,resolve,sep} from 'node:path'
import type {CoordinatorBinding} from './types'

export type Job={job_id:string,host:string,argv:string[],cwd:string,state:'connecting'|'awaiting_approval'|'dispatching'|'running'|'done'|'failed'|'cancelled'|'timed_out'|'unknown',startedAt:number,endedAt?:number,exitCode?:number,stdout?:string,stderr?:string,error?:string,timeout_ms?:number}
export type Host={id:number,name:string,state:string,kind:string,rtt_ms?:number,compatible?:boolean,error?:string,info?:any,enabled?:boolean,workspace?:string,receiver_id?:string}
export type Peer={name:string,roots:string[]}
export type Payload={owner:string,op:string,args:any,project:string,receiver_id?:string}
export type Decision='once'|'session'|'project'|'deny'
export type Checkout={project:string,path:string}
export type Hello={version:2,receiver_id:string,enabled:boolean,workspace?:string,delivery_root?:string,info?:any}

const controlPattern=/[\x00-\x1f\x7f]/
const projectPattern=/^[0-9a-f]{32}$/
const toolchainPattern=/^[A-Za-z0-9][A-Za-z0-9._+-]*$/
const isWindows=process.platform==='win32'

function isMissing(error:unknown):error is {code:'ENOENT'}{return typeof error==='object'&&!!error&&'code' in error&&error.code==='ENOENT'}
function isLocalAbsolute(input:string){
 if(!input||input.includes('\0'))return false
 return isWindows?/^[A-Za-z]:[\\/]/.test(input):isAbsolute(input)
}
function pathKey(input:string){return isWindows?input.toLowerCase():input}
function samePath(left:string,right:string){return pathKey(left)===pathKey(right)}

export function argvArg(value:unknown):string[]{
 if(!Array.isArray(value)||value.length===0)throw new Error('invalid argv')
 const argv:string[]=[]
 for(const arg of value){
  if(typeof arg!=='string'||arg.includes('\0'))throw new Error('invalid argv')
  argv.push(arg)
 }
 if(!argv[0])throw new Error('invalid argv')
 return argv
}

export function reservedEnvironmentKey(key:string):boolean{
 const name=key.toUpperCase()
 return name.startsWith('TERN_ORCH_')||name.startsWith('TERN_EMOJI_')||name==='TERN_PANE'||name==='TERN_WINDOW_PANE'||name==='TERN_WINDOW_KEY'
}

export function envArg(value:unknown):Record<string,string>|undefined{
 if(value===undefined)return undefined
 if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('invalid env')
 const prototype=Object.getPrototypeOf(value)
 if(prototype!==null&&prototype!==Object.prototype)throw new Error('invalid env')
 const env:Record<string,string>=Object.create(null)
 const seen=new Set<string>()
 for(const key of Object.keys(value).sort()){
  const item=(value as Record<string,unknown>)[key]
  const name=isWindows?key.toUpperCase():key
  if(!key||/[=\0]/.test(key)||reservedEnvironmentKey(key)||seen.has(name)||typeof item!=='string'||item.includes('\0'))throw new Error('invalid env')
  seen.add(name)
  env[key]=item
 }
 return seen.size?env:undefined
}

export function envDigest(env:Record<string,string>|undefined):string|null{
 const canonical=envArg(env)
 return canonical?createHash('sha256').update(JSON.stringify(canonical)).digest('hex'):null
}

export function toolchainsArg(value:unknown):string[]|undefined{
 if(value===undefined)return undefined
 if(!Array.isArray(value))throw new Error('invalid toolchains')
 const seen=new Set<string>(),names:string[]=[]
 for(const item of value){
  if(typeof item!=='string'||!toolchainPattern.test(item))throw new Error('invalid toolchains')
  if(!seen.has(item)){seen.add(item);names.push(item)}
 }
 return names
}

export function validHost(value:unknown):string{
 if(typeof value!=='string'||!value||value.trim()!==value||controlPattern.test(value))throw new Error('invalid host')
 const lower=value.toLowerCase()
 if(lower==='local'||lower==='@current')throw new Error('invalid host')
 return value
}

function unsafeSegment(segment:string):boolean{
 if(!segment||segment==='.'||segment==='..'||controlPattern.test(segment))return true
 if(isWindows){
  if(/[<>:"|?*]/.test(segment)||/[. ]$/.test(segment))return true
  if(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(segment))return true
 }
 return false
}

function checkInput(input:unknown,root?:string):string{
 if(typeof input!=='string'||!isLocalAbsolute(input))throw new Error('unsafe path')
 root??=parse(input).root
 const rest=input.slice(root.length)
 if(isWindows){
  if(rest.includes(':'))throw new Error('unsafe path')
  for(const segment of rest.split(/[\\/]+/))if(segment&&unsafeSegment(segment))throw new Error('unsafe path')
 }else for(const segment of rest.split('/'))if(segment&&unsafeSegment(segment))throw new Error('unsafe path')
 return root
}

function within(root:string,target:string):boolean{
 const rel=relative(root,target)
 if(rel===''||(rel!=='..'&&!rel.startsWith('..'+sep)&&!isAbsolute(rel)))return true
 if(isWindows){
  const folded=relative(root.toLowerCase(),target.toLowerCase())
  return folded===''||(folded!=='..'&&!folded.startsWith('..'+sep)&&!isAbsolute(folded))
 }
 return false
}

export function safePath(peer:Peer,input:string,create=false):string{
 const root=checkInput(input)
 if(!peer||!Array.isArray(peer.roots)||peer.roots.length===0)throw new Error('no allowed roots')
 let target:string
 try{target=realpathSync.native(input)}catch(error){
  if(!isMissing(error)||!create)throw new Error('path not allowed')
  let exists=false
  try{lstatSync(input);exists=true}catch(inner){if(!isMissing(inner))throw new Error('path not allowed')}
  if(exists)throw new Error('path not allowed')
  const trailing=isWindows?/[\\/]$/.test(input):input.endsWith('/')
  if(trailing||input===root)throw new Error('path not allowed')
  const parentInput=dirname(input),final=basename(input)
  if(!final||unsafeSegment(final))throw new Error('unsafe path')
  let parent:string
  try{parent=realpathSync.native(parentInput)}catch{throw new Error('path not allowed')}
  let directory=false
  try{directory=statSync(parent).isDirectory()}catch{throw new Error('path not allowed')}
  if(!directory)throw new Error('path not allowed')
  target=join(parent,final)
 }
 for(const rawRoot of peer.roots){
  if(typeof rawRoot!=='string'||!isLocalAbsolute(rawRoot))continue
  let canonicalRoot:string
  try{canonicalRoot=realpathSync.native(rawRoot)}catch{continue}
  if(within(canonicalRoot,target))return target
 }
 throw new Error('path not allowed')
}

function canonicalRoot(value:unknown):string{
 if(typeof value!=='string'||!value||value.includes('\0')||!isAbsolute(value))throw new Error('invalid project root')
 let canonical:string
 try{canonical=realpathSync.native(value)}catch{throw new Error('invalid project root')}
 let stat
 try{stat=statSync(canonical)}catch{throw new Error('invalid project root')}
 if(!stat.isDirectory())throw new Error('invalid project root')
 return canonical
}

function isGitCheckout(path:string):boolean{
 const env:Record<string,string>={}
 for(const [key,value] of Object.entries(process.env)){
  if(value===undefined||key==='GIT_DIR'||key==='GIT_WORK_TREE'||key==='GIT_INDEX_FILE'||key==='GIT_COMMON_DIR'||key==='GIT_OBJECT_DIRECTORY'||key==='GIT_ALTERNATE_OBJECT_DIRECTORIES'||key==='GIT_NAMESPACE'||key==='GIT_PREFIX')continue
  env[key]=value
 }
 env.GIT_TERMINAL_PROMPT='0'
 const result=spawnSync('git',['--no-optional-locks','--literal-pathspecs','-C',path,'-c','core.fsmonitor=false','-c','submodule.recurse=false','rev-parse','--is-inside-work-tree','--show-toplevel'],{encoding:'utf8',env,windowsHide:true,timeout:5000})
 if(result.error||result.status!==0||typeof result.stdout!=='string')return false
 const lines=result.stdout.trimEnd().split(/\r?\n/)
 if(lines.length<2||lines[0]?.trim()!=='true')return false
 return samePath(path,resolve(lines[1]!.trim()))
}

function checkCheckoutMetadata(canonical:string):void{
 const dotgit=join(canonical,'.git')
 let gitStat
 try{gitStat=lstatSync(dotgit)}catch{throw new Error('not a git checkout')}
 if(gitStat.isSymbolicLink())throw new Error('unsafe checkout path')
 let gitDir:string
 if(gitStat.isDirectory()){
  let real:string
  try{real=realpathSync.native(dotgit)}catch{throw new Error('not a git checkout')}
  if(!samePath(real,dotgit))throw new Error('unsafe checkout path')
  gitDir=dotgit
 }else if(gitStat.isFile()){
  let content:string
  try{content=readFileSync(dotgit,'utf8')}catch{throw new Error('not a git checkout')}
  const match=/^gitdir:\s*(.+?)\s*$/m.exec(content)
  if(!match||!match[1]||match[1].includes('\0'))throw new Error('not a git checkout')
  const target=isAbsolute(match[1])?resolve(match[1]):resolve(canonical,match[1])
  let targetStat
  try{targetStat=lstatSync(target)}catch{throw new Error('not a git checkout')}
  if(targetStat.isSymbolicLink())throw new Error('unsafe checkout path')
  if(!targetStat.isDirectory())throw new Error('not a git checkout')
  let real:string
  try{real=realpathSync.native(target)}catch{throw new Error('not a git checkout')}
  if(!samePath(real,target))throw new Error('unsafe checkout path')
  gitDir=real
 }else throw new Error('not a git checkout')
 let headStat
 try{headStat=lstatSync(join(gitDir,'HEAD'))}catch{throw new Error('not a git checkout')}
 if(headStat.isSymbolicLink())throw new Error('unsafe checkout path')
 if(!headStat.isFile())throw new Error('not a git checkout')
}

function checkoutRoot(value:unknown,verifyGit=false):string{
 if(typeof value!=='string'||!value||controlPattern.test(value)||!isLocalAbsolute(value))throw new Error('invalid checkout path')
 const parsed=parse(value)
 if(value.length>parsed.root.length&&/[\\/]$/.test(value))throw new Error('invalid checkout path')
 checkInput(value,parsed.root)
 const normalized=resolve(value)
 let canonical:string,stat
 try{canonical=realpathSync.native(normalized)}catch{throw new Error('checkout unavailable')}
 try{stat=statSync(canonical)}catch{throw new Error('checkout unavailable')}
 if(!stat.isDirectory())throw new Error('checkout unavailable')
 if(!samePath(normalized,canonical))throw new Error('unsafe checkout path')
 checkCheckoutMetadata(canonical)
 if(verifyGit&&!isGitCheckout(canonical))throw new Error('not a git checkout')
 return canonical
}

export class RemotePolicy{
 private readonly sessions=new Set<string>()
 private ready=false
 private revocationEpoch=0

 constructor(private readonly dir:string,private readonly db:Database){}

 private ensure(){
  if(this.ready)return
  this.db.exec('CREATE TABLE IF NOT EXISTS remote_policy_settings (id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL, receiver_id TEXT NOT NULL)')
  this.db.exec('CREATE TABLE IF NOT EXISTS remote_projects (root_key TEXT PRIMARY KEY, root TEXT NOT NULL, project TEXT NOT NULL UNIQUE)')
  this.db.exec('CREATE TABLE IF NOT EXISTS remote_checkouts (project TEXT PRIMARY KEY, path TEXT NOT NULL)')
  const grantColumns=this.db.query<{name:string},[]>('PRAGMA table_info(remote_grants)').all()
  if(grantColumns.some(column=>column.name==='provider'))this.db.exec('DROP TABLE remote_grants')
  this.db.exec('CREATE TABLE IF NOT EXISTS remote_grants (project TEXT NOT NULL, host TEXT NOT NULL, receiver_id TEXT NOT NULL, PRIMARY KEY (project, host, receiver_id))')
  this.db.exec('DROP TABLE IF EXISTS remote_auth_nonces')
  this.ready=true
 }

 settings():{enabled:boolean,receiver_id:string}{
  this.ensure()
  type Row={enabled:number,receiver_id:string}
  const read=()=>this.db.query<Row,[]>("SELECT enabled,receiver_id FROM remote_policy_settings WHERE id=1").get()
  let row=read()
  if(!row){
   this.db.query('INSERT OR IGNORE INTO remote_policy_settings(id,enabled,receiver_id) VALUES(1,0,?)').run(randomBytes(16).toString('hex'))
   row=read()
  }
  if(!row)throw new Error('remote policy unavailable')
  return {enabled:row.enabled===1,receiver_id:row.receiver_id}
 }

 enable(enabled:boolean):void{
  if(typeof enabled!=='boolean')throw new Error('invalid enabled')
  const current=this.settings()
  if(enabled){
   if(!current.enabled)this.db.query('UPDATE remote_policy_settings SET enabled=1 WHERE id=1').run()
   return
  }
  this.db.query('UPDATE remote_policy_settings SET enabled=0,receiver_id=? WHERE id=1').run(randomBytes(16).toString('hex'))
 }

 epoch():number{
  return this.revocationEpoch
 }

 revoke():void{
  this.settings()
  this.revocationEpoch++
  this.db.query('DELETE FROM remote_grants').run()
  this.sessions.clear()
 }

 checkouts():Checkout[]{
  this.ensure()
  return this.db.query<Checkout,[]>('SELECT project,path FROM remote_checkouts ORDER BY project').all().map(row=>({project:row.project,path:row.path}))
 }

 private mappedCheckout(project:string):string|undefined{
  this.ensure()
  return this.db.query<{path:string},[string]>('SELECT path FROM remote_checkouts WHERE project=?').get(project)?.path
 }

 private managedWorkspace(project:string,create:boolean):string{
  let dataDir:string
  try{dataDir=realpathSync.native(this.dir)}catch(error){
   if(!isMissing(error))throw new Error('workspace unavailable')
   if(create)throw new Error('workspace unavailable')
   return join(resolve(this.dir),'workspaces',project)
  }
  let dataStat
  try{dataStat=statSync(dataDir)}catch{throw new Error('workspace unavailable')}
  if(!dataStat.isDirectory())throw new Error('workspace unavailable')
  const base=join(dataDir,'workspaces'),target=join(base,project)
  this.workspaceDirectory(base,create)
  this.workspaceDirectory(target,create)
  return target
 }

 private checkoutProject(value:unknown):string{
  if(typeof value!=='string'||!value||controlPattern.test(value))throw new Error('invalid project')
  if(projectPattern.test(value))return value
  if(!isLocalAbsolute(value))throw new Error('invalid project')
  const parsed=parse(value)
  if(value.length>parsed.root.length&&/[\\/]$/.test(value))throw new Error('invalid project')
  checkInput(value,parsed.root)
  const normalized=resolve(value)
  let dataDir:string
  try{dataDir=realpathSync.native(this.dir)}catch{dataDir=resolve(this.dir)}
  if(!samePath(dirname(normalized),join(dataDir,'workspaces')))throw new Error('invalid project')
  const id=basename(normalized)
  if(!projectPattern.test(id))throw new Error('invalid project')
  let expected:string
  try{expected=this.managedWorkspace(id,false)}catch{throw new Error('invalid project')}
  if(!samePath(expected,normalized))throw new Error('invalid project')
  return id
 }

 private rotateMapping(change:()=>void):void{
  this.settings()
  this.db.transaction(()=>{
   change()
   this.db.query('UPDATE remote_policy_settings SET receiver_id=? WHERE id=1').run(randomBytes(16).toString('hex'))
  })()
 }

 checkout(projectInput:unknown,pathInput:unknown):void{
  const project=this.checkoutProject(projectInput)
  if(typeof pathInput!=='string'||controlPattern.test(pathInput))throw new Error('invalid checkout path')
  if(pathInput===''){
   if(this.mappedCheckout(project)===undefined)return
   this.rotateMapping(()=>{this.db.query('DELETE FROM remote_checkouts WHERE project=?').run(project)})
   return
  }
  const path=checkoutRoot(pathInput,true)
  const existing=this.mappedCheckout(project)
  if(existing!==undefined&&samePath(existing,path))return
  this.rotateMapping(()=>{
   this.db.query('INSERT INTO remote_checkouts(project,path) VALUES(?,?) ON CONFLICT(project) DO UPDATE SET path=excluded.path').run(project,path)
  })
 }

 private projectFor(canonical:string):{root:string,id:string}{
  this.ensure()
  const rootKey=pathKey(canonical)
  const read=()=>this.db.query<{project:string},[string]>('SELECT project FROM remote_projects WHERE root_key=?').get(rootKey)
  const existing=read()
  if(existing)return {root:canonical,id:existing.project}
  this.db.query('INSERT OR IGNORE INTO remote_projects(root_key,root,project) VALUES(?,?,?)').run(rootKey,canonical,randomBytes(16).toString('hex'))
  const row=read()
  if(!row)throw new Error('project unavailable')
  return {root:canonical,id:row.project}
 }

 project(binding:CoordinatorBinding):{root:string,id:string}{
  if(!binding||typeof binding!=='object'||typeof binding.cwd!=='string')throw new Error('invalid project root')
  return this.projectFor(canonicalRoot(binding.cwd))
 }

 private workspaceDirectory(path:string,create:boolean):void{
  let stat
  try{stat=lstatSync(path)}catch(error){
   if(!isMissing(error))throw new Error('workspace unavailable')
   if(!create)return
   try{mkdirSync(path)}catch{throw new Error('workspace unavailable')}
   try{stat=lstatSync(path)}catch{throw new Error('workspace unavailable')}
  }
  if(stat.isSymbolicLink()||!stat.isDirectory())throw new Error('unsafe workspace')
  let canonical:string
  try{canonical=realpathSync.native(path)}catch{throw new Error('unsafe workspace')}
  if(!samePath(canonical,path))throw new Error('unsafe workspace')
 }

 workspace(project:string,create:boolean):string{
  if(typeof project!=='string'||!projectPattern.test(project))throw new Error('invalid project')
  if(typeof create!=='boolean')throw new Error('invalid workspace request')
  if(create&&!this.settings().enabled)throw new Error('remote disabled')
  const mapped=this.mappedCheckout(project)
  if(mapped!==undefined)return checkoutRoot(mapped,false)
  return this.managedWorkspace(project,create)
 }

 private sessionKey(binding:CoordinatorBinding|undefined,rootKey:string,host:string,receiverId:string):string|undefined{
  if(!binding||typeof binding.id!=='string'||!binding.id||typeof binding.connection!=='string'||!binding.connection||!Number.isSafeInteger(binding.generation))return undefined
  const provider=typeof binding.provider==='string'?binding.provider:''
  const pane=typeof binding.pane==='string'?binding.pane:''
  const windowKey=typeof binding.windowKey==='string'?binding.windowKey:''
  return [binding.id,provider,pane,windowKey,binding.connection,String(binding.generation),rootKey,host,receiverId].join('\0')
 }

 granted(binding:CoordinatorBinding,root:string,host:string,receiverId:string):boolean{
  if(!binding||typeof host!=='string'||typeof receiverId!=='string'||!receiverId)return false
  let canonical:string,hostName:string
  try{canonical=canonicalRoot(root);hostName=validHost(host)}catch{return false}
  const rootKey=pathKey(canonical)
  const key=this.sessionKey(binding,rootKey,hostName,receiverId)
  if(key&&this.sessions.has(key))return true
  if(typeof binding.provider!=='string'||!binding.provider||controlPattern.test(binding.provider))return false
  this.ensure()
  const project=this.db.query<{project:string},[string]>('SELECT project FROM remote_projects WHERE root_key=?').get(rootKey)
  if(!project)return false
  const row=this.db.query<{ok:number},[string,string,string]>('SELECT 1 AS ok FROM remote_grants WHERE project=? AND host=? AND receiver_id=?').get(project.project,hostName,receiverId)
  return !!row
 }

 grant(binding:CoordinatorBinding,root:string,host:string,receiverId:string,decision:Decision):void{
  if(decision!=='once'&&decision!=='session'&&decision!=='project'&&decision!=='deny')throw new Error('invalid decision')
  if(decision==='once'||decision==='deny')return
  const canonical=canonicalRoot(root)
  const hostName=validHost(host)
  if(typeof receiverId!=='string'||!receiverId||receiverId.trim()!==receiverId||controlPattern.test(receiverId))throw new Error('invalid receiver id')
  const rootKey=pathKey(canonical)
  if(decision==='session'){
   const key=this.sessionKey(binding,rootKey,hostName,receiverId)
   if(!key)throw new Error('invalid coordinator binding')
   this.sessions.add(key)
   return
  }
  if(!binding||typeof binding.provider!=='string'||!binding.provider||controlPattern.test(binding.provider))throw new Error('invalid coordinator binding')
  const project=this.projectFor(canonical)
  this.db.query('INSERT OR IGNORE INTO remote_grants(project,host,receiver_id) VALUES(?,?,?)').run(project.id,hostName,receiverId)
 }
}
