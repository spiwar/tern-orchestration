import type {Database} from 'bun:sqlite'
import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto'
import {lstatSync,readFileSync,realpathSync,statSync} from 'node:fs'
import {basename,dirname,isAbsolute,join,parse,relative,sep} from 'node:path'

export type Job={job_id:string,host:string,argv:string[],cwd:string,state:'running'|'done'|'failed'|'cancelled'|'timed_out'|'unknown',startedAt:number,endedAt?:number,exitCode?:number,stdout?:string,stderr?:string,error?:string,timeout_ms?:number}
export type Host={id:number,name:string,state:string,kind:string,rtt_ms?:number,compatible?:boolean,error?:string,info?:any}
export type Peer={name:string,key:string,mode:'ask'|'trusted',roots:string[],operations:string[],commands:string[][]}
export type Payload={owner:string,op:string,args:any,approved:boolean}

const operationScopes:Record<string,string>={exec:'exec',status:'exec',output:'exec',cancel:'cancel',upload:'upload',download:'download',info:'info',hello:'info'}
const mutations:Record<string,true>={exec:true,cancel:true,upload:true,download:true}
const knownOperations:Record<string,true>={exec:true,cancel:true,upload:true,download:true,info:true}
const keyPattern=/^[0-9a-fA-F]{64}$/
const noncePattern=/^[0-9a-f]{32}$/i
const sigPattern=/^[0-9a-f]{64}$/i
const protocol=1
const maxSkew=60_000
const replayRetention=10*60_000
const cleanupInterval=60_000
const controlPattern=/[\x00-\x1f\x7f]/
const isWindows=process.platform==='win32'

const isName=(value:unknown):value is string=>typeof value==='string'&&value.length>0&&value.trim()===value&&!controlPattern.test(value)
function isMissing(error:unknown):error is {code:'ENOENT'}{return typeof error==='object'&&!!error&&'code' in error&&error.code==='ENOENT'}
function isLocalAbsolute(input:string){
 if(!input||input.includes('\0'))return false
 return isWindows?/^[A-Za-z]:[\\/]/.test(input):isAbsolute(input)
}

function readConfig(data:unknown):{name:string,peers:Peer[]}{
 if(!data||typeof data!=='object'||Array.isArray(data))throw new Error('invalid remote config')
 const record=data as Record<string,unknown>,name=record.name
 if(!isName(name))throw new Error('invalid remote name')
 if(!Array.isArray(record.peers))throw new Error('invalid remote peers')
 const names=new Set<string>(),keys=new Set<string>(),peers:Peer[]=[]
 for(const entry of record.peers as unknown[]){
  if(!entry||typeof entry!=='object'||Array.isArray(entry))throw new Error('invalid peer')
  const {name:peerName,key,mode}=entry as Record<string,unknown>
  if(!isName(peerName)||peerName===name||names.has(peerName))throw new Error('invalid peer name')
  if(typeof key!=='string'||!keyPattern.test(key))throw new Error('invalid peer key')
  const lower=key.toLowerCase()
  if(keys.has(lower))throw new Error('duplicate peer key')
  if(mode!=='ask'&&mode!=='trusted')throw new Error('invalid peer mode')
  const roots=(entry as Record<string,unknown>).roots,operations=(entry as Record<string,unknown>).operations,commands=(entry as Record<string,unknown>).commands
  if(!Array.isArray(roots)||!roots.every((root:unknown)=>typeof root==='string'&&isLocalAbsolute(root)))throw new Error('invalid peer roots')
  if(!Array.isArray(operations)||!operations.every((op:unknown)=>typeof op==='string'&&Object.hasOwn(knownOperations,op)))throw new Error('invalid peer operations')
  if(!Array.isArray(commands)||!commands.every((command:unknown)=>Array.isArray(command)&&command.length>0&&typeof command[0]==='string'&&command[0].length>0&&command.every((arg:unknown)=>typeof arg==='string')))throw new Error('invalid peer commands')
  names.add(peerName)
  keys.add(lower)
  peers.push({name:peerName,key,mode,roots:[...(roots as string[])],operations:[...(operations as string[])],commands:(commands as string[][]).map(command=>[...command])})
 }
 return {name,peers}
}

export function config(dir:string):{name:string,peers:Peer[]}{
 let raw:string
 try{raw=readFileSync(join(dir,'remote.json'),'utf8')}catch(error){
  if(isMissing(error))return {name:'',peers:[]}
  throw new Error('remote config unreadable')
 }
 let data:unknown
 try{data=JSON.parse(raw)}catch{throw new Error('invalid remote config')}
 return readConfig(data)
}

export function peerFor(dir:string,name:string):Peer{
 const peer=config(dir).peers.find(item=>item.name===name)
 if(!peer)throw new Error('unknown peer')
 return peer
}

export function allowed(peer:Peer,operation:string,approved:boolean,argv?:string[]):void{
 const scope=Object.hasOwn(operationScopes,operation)?operationScopes[operation]:undefined
 if(!scope)throw new Error('unsupported remote operation')
 if(peer.mode!=='ask'&&peer.mode!=='trusted')throw new Error('invalid peer mode')
 if(!Array.isArray(peer.operations)||!peer.operations.includes(scope))throw new Error('operation not allowed')
 if(operation==='exec'&&(!Array.isArray(argv)||argv.length===0||!argv.every(arg=>typeof arg==='string')))throw new Error('invalid command')
 if(peer.mode==='ask'){
  if(Object.hasOwn(mutations,operation)&&approved!==true)throw new Error('approval required')
  return
 }
 if(operation==='exec'){
  const args=argv as string[]
  const commands=Array.isArray(peer.commands)?peer.commands:[]
  if(!commands.some(command=>command.length===args.length&&command.every((arg,index)=>arg===args[index])))throw new Error('command not allowed')
 }
}

function unsafeSegment(segment:string):boolean{
 if(!segment||segment==='.'||segment==='..'||controlPattern.test(segment))return true
 if(isWindows){
  if(/[<>:"|?*]/.test(segment)||/[. ]$/.test(segment))return true
  if(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(segment))return true
 }
 return false
}

function checkInput(input:unknown):string{
 if(typeof input!=='string'||!isLocalAbsolute(input))throw new Error('unsafe path')
 const parsed=parse(input),root=parsed.root,rest=input.slice(root.length)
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

function canonical(from:string,to:string,ts:number,nonce:string,re:string,body:string){
 return [String(protocol),from,to,String(ts),nonce,re,body].join('\n')
}

function mac(key:string,data:string){
 return createHmac('sha256',Buffer.from(key,'hex')).update(data).digest()
}

function checkPayload(value:unknown):Payload{
 if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('invalid payload')
 const {owner,op,approved,args}=value as Record<string,unknown>
 if(typeof owner!=='string'||!owner)throw new Error('invalid payload')
 if(typeof op!=='string'||!op)throw new Error('invalid payload')
 if(typeof approved!=='boolean')throw new Error('invalid payload')
 if(args===undefined)throw new Error('invalid payload')
 return {owner,op,args,approved}
}

function parsePayload(body:string):Payload{
 let value:unknown
 try{value=JSON.parse(body)}catch{throw new Error('invalid payload')}
 return checkPayload(value)
}

type Envelope={v:number,from:string,to:string,ts:number,nonce:string,re:string,body:string,sig:string}

function parseEnvelope(value:unknown,response:boolean):Envelope{
 if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('invalid envelope')
 const {v,from,to,ts,nonce,re,body,sig}=value as Record<string,unknown>
 if(v!==protocol||!isName(from)||!isName(to)||typeof ts!=='number'||!Number.isFinite(ts)||typeof nonce!=='string'||!noncePattern.test(nonce)||typeof body!=='string'||typeof sig!=='string'||!sigPattern.test(sig))throw new Error('invalid envelope')
 let replyTo=''
 if(response){
  if(typeof re!=='string'||!noncePattern.test(re))throw new Error('invalid envelope')
  replyTo=re
 }else if(re!==undefined)throw new Error('invalid envelope')
 return {v:protocol,from,to,ts,nonce,re:replyTo,body,sig}
}

function verifyMac(peer:Peer,envelope:Envelope){
 const expected=mac(peer.key,canonical(envelope.from,envelope.to,envelope.ts,envelope.nonce,envelope.re,envelope.body))
 const actual=Buffer.from(envelope.sig,'hex')
 if(actual.length!==expected.length||!timingSafeEqual(actual,expected))throw new Error('invalid signature')
}

export class RemoteAuth{
 private ready=false
 private lastCleanup=0

 constructor(private readonly dir:string,private readonly db:Database){}

 private consume(nonce:string,ts:number){
  if(!this.ready){
   this.db.exec('CREATE TABLE IF NOT EXISTS remote_auth_nonces (nonce TEXT PRIMARY KEY, ts INTEGER NOT NULL)')
   this.db.exec('CREATE INDEX IF NOT EXISTS remote_auth_nonces_ts ON remote_auth_nonces(ts)')
   this.ready=true
  }
  const now=Date.now()
  if(now-this.lastCleanup>=cleanupInterval){
   this.lastCleanup=now
   this.db.query('DELETE FROM remote_auth_nonces WHERE ts < ?').run(now-replayRetention)
  }
  try{this.db.query('INSERT INTO remote_auth_nonces (nonce, ts) VALUES (?, ?)').run(nonce,ts)}catch{throw new Error('replayed message')}
 }

 seal(host:string,payload:Payload):any{
  if(!isName(host))throw new Error('invalid host')
  let body:string|undefined
  try{body=JSON.stringify(checkPayload(payload))}catch{throw new Error('invalid payload')}
  if(typeof body!=='string')throw new Error('invalid payload')
  const cfg=config(this.dir)
  if(!cfg.name)throw new Error('remote disabled')
  const peer=cfg.peers.find(item=>item.name===host)
  if(!peer)throw new Error('unknown peer')
  const ts=Date.now(),nonce=randomBytes(16).toString('hex')
  const sig=mac(peer.key,canonical(cfg.name,host,ts,nonce,'',body)).toString('hex')
  return {v:protocol,from:cfg.name,to:host,ts,nonce,body,sig}
 }

 open(envelope:any):{peer:Peer,payload:Payload}{
  const cfg=config(this.dir)
  if(!cfg.name)throw new Error('remote disabled')
  const parsed=parseEnvelope(envelope,false)
  if(parsed.to!==cfg.name)throw new Error('wrong target')
  const peer=cfg.peers.find(item=>item.name===parsed.from)
  if(!peer)throw new Error('unknown peer')
  verifyMac(peer,parsed)
  if(Math.abs(Date.now()-parsed.ts)>maxSkew)throw new Error('expired message')
  const payload=parsePayload(parsed.body)
  this.consume(parsed.nonce,parsed.ts)
  return {peer,payload}
 }

 reply(envelope:any,value:any):any{
  const cfg=config(this.dir)
  if(!cfg.name)throw new Error('remote disabled')
  const parsed=parseEnvelope(envelope,false)
  if(parsed.to!==cfg.name)throw new Error('wrong target')
  const peer=cfg.peers.find(item=>item.name===parsed.from)
  if(!peer)throw new Error('unknown peer')
  verifyMac(peer,parsed)
  let body:string|undefined
  try{body=JSON.stringify(value??null)}catch{throw new Error('invalid response')}
  if(typeof body!=='string')throw new Error('invalid response')
  const ts=Date.now(),nonce=randomBytes(16).toString('hex')
  const sig=mac(peer.key,canonical(cfg.name,parsed.from,ts,nonce,parsed.nonce,body)).toString('hex')
  return {v:protocol,from:cfg.name,to:parsed.from,ts,nonce,re:parsed.nonce,body,sig}
 }

 verify(envelope:any,response:any):any{
  const cfg=config(this.dir)
  if(!cfg.name)throw new Error('remote disabled')
  const request=parseEnvelope(envelope,false)
  if(request.from!==cfg.name)throw new Error('wrong request')
  const parsed=parseEnvelope(response,true)
  if(parsed.to!==cfg.name||parsed.from!==request.to||parsed.re!==request.nonce)throw new Error('wrong response')
  const peer=cfg.peers.find(item=>item.name===parsed.from)
  if(!peer)throw new Error('unknown peer')
  verifyMac(peer,request)
  verifyMac(peer,parsed)
  if(Math.abs(Date.now()-parsed.ts)>maxSkew)throw new Error('expired response')
  let value:unknown
  try{value=JSON.parse(parsed.body)}catch{throw new Error('invalid response')}
  this.consume(parsed.nonce,parsed.ts)
  return value
 }
}
