import {chmodSync,copyFileSync,existsSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import type {Subprocess} from 'bun'

export type RemoteHelperHost={address:string;name?:string}
export type RemoteHelper={hosts:RemoteHelperHost[];exited:Promise<unknown>;close:()=>Promise<void>}

const bridgeUrlEnv='TERN_ORCH_BRIDGE_URL'
const bridgeSecretEnv='TERN_ORCH_BRIDGE_SECRET'
const startupTimeoutMs=20_000
const ctlTimeoutMs=15_000
const hostsTimeoutMs=10_000
const quitTimeoutMs=2_000
const exitAfterQuitMs=2_000
const killWaitMs=1_000
const controlChars=/[\x00-\x1f\x7f]/
const pluginManifest='schema = 1\nid = "tern-orchestration"\nname = "Tern Orchestration"\nversion = "0.1.0"\ndescription = "Remote orchestration bridge"\nwindow = "window.luau"\n'

function baseChildEnv():Record<string,string>{
 const env:Record<string,string>={}
 for(const [key,value] of Object.entries(process.env))if(typeof value==='string')env[key]=value
 delete env[bridgeUrlEnv]
 delete env[bridgeSecretEnv]
 return env
}

function serveChildEnv(base:Record<string,string>,bridgeUrl:string,secret:string):Record<string,string>{
 const env:Record<string,string>={...base,[bridgeUrlEnv]:bridgeUrl,[bridgeSecretEnv]:secret}
 if(process.platform==='win32')env.STENCIL_GPU_API='gl'
 return env
}

function resolveExe(exe:string):string{
 if(process.platform!=='win32'||!/\.com$/i.test(exe))return exe
 const sibling=exe.replace(/\.com$/i,'.exe')
 return existsSync(sibling)?sibling:exe
}

function validateBrokerUrl(brokerUrl:string):string{
 let url:URL
 try{url=new URL(brokerUrl)}catch{throw new Error('invalid broker URL')}
 if(url.protocol!=='http:'&&url.protocol!=='https:')throw new Error('invalid broker URL')
 if(url.username||url.password||url.search||url.hash||(url.pathname!=='/'&&url.pathname!==''))throw new Error('invalid broker URL')
 const host=url.hostname.toLowerCase()
 if(host!=='127.0.0.1'&&host!=='localhost'&&host!=='::1'&&host!=='[::1]')throw new Error('broker URL must be loopback')
 return brokerUrl
}

async function runShort(exe:string,args:string[],env:Record<string,string>,cwd:string,timeoutMs:number,signal:AbortSignal|undefined):Promise<{code:number;stdout:string}>{
 if(signal?.aborted)throw new Error('aborted')
 const proc=Bun.spawn({cmd:[exe,...args],env,cwd,stdin:'ignore',stdout:'pipe',stderr:'ignore',windowsHide:true,signal,timeout:timeoutMs})
 try{
  const [code,stdout]=await Promise.all([proc.exited,new Response(proc.stdout).text()])
  if(signal?.aborted)throw new Error('aborted')
  return{code,stdout}
 }catch(error){
  if(signal?.aborted)throw new Error('aborted')
  throw error
 }
}

async function runCtl(exe:string,cwd:string,socketArg:string,words:string[],env:Record<string,string>,label:string,signal:AbortSignal|undefined,timeoutMs=ctlTimeoutMs):Promise<void>{
 const result=await runShort(exe,['ctl','--control',socketArg,...words],env,cwd,timeoutMs,signal)
 const line=result.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1)??''
 let parsed:unknown
 try{parsed=JSON.parse(line)}catch{parsed=undefined}
 const ok=!!parsed&&typeof parsed==='object'&&!Array.isArray(parsed)&&(parsed as Record<string,unknown>).ok===true
 if(result.code===0&&ok)return
 const detail=parsed&&typeof parsed==='object'&&!Array.isArray(parsed)&&typeof (parsed as Record<string,unknown>).error==='string'
  ?String((parsed as Record<string,unknown>).error).slice(0,300)
  :`exit ${result.code}`
 throw new Error(`tern ctl ${label} failed: ${detail}`)
}

function parseHosts(stdout:string):RemoteHelperHost[]{
 const hosts:RemoteHelperHost[]=[]
 const byAddress=new Map<string,RemoteHelperHost>()
 for(const raw of stdout.split(/\r?\n/)){
  const rawLine=raw.replace(/\r$/,'')
  const line=rawLine.trim()
  if(!line||line.startsWith('#'))continue
  const tab=rawLine.indexOf('\t')
  const address=(tab>=0?rawLine.slice(0,tab):rawLine).trim()
  if(!address||/\s/.test(address)||controlChars.test(address))continue
  let name=''
  if(tab>=0){
   name=rawLine.slice(tab+1).trim()
   if(!name||controlChars.test(name))continue
  }
  const existing=byAddress.get(address)
  if(existing){
   if(!existing.name&&name)existing.name=name
   continue
  }
  const host:RemoteHelperHost=name?{address,name}:{address}
  byAddress.set(address,host)
  hosts.push(host)
 }
 return hosts
}

async function readHosts(exe:string,env:Record<string,string>,cwd:string,signal:AbortSignal|undefined):Promise<RemoteHelperHost[]>{
 const result=await runShort(exe,['remote','hosts'],env,cwd,hostsTimeoutMs,signal)
 if(result.code!==0)throw new Error(`tern remote hosts failed (${result.code})`)
 return parseHosts(result.stdout)
}

async function waitForSocket(socketPath:string,proc:Subprocess,exited:Promise<unknown>,timeoutMs:number,signal:AbortSignal):Promise<void>{
 const deadline=Date.now()+timeoutMs
 let done=false
 const exitWatcher=exited.then(()=>{done=true},()=>{done=true})
 for(;;){
  if(signal.aborted)throw new Error('aborted')
  if(existsSync(socketPath))return
  if(done||proc.exitCode!==null)throw new Error(`tern serve exited before the control socket was ready${proc.exitCode!==null?` (${proc.exitCode})`:''}`)
  if(Date.now()>=deadline)throw new Error('tern serve control socket timed out')
  await Promise.race([Bun.sleep(20),exitWatcher])
 }
}

export async function startRemoteHelper(exe:string,brokerUrl:string,secret:string,signal:AbortSignal):Promise<RemoteHelper>{
 const bridgeUrl=validateBrokerUrl(brokerUrl)
 if(signal.aborted)throw new Error('aborted')
 const serveExe=resolveExe(exe)
 const baseEnv=baseChildEnv()
 let root='',socketPath='',socketArg='',serveProc:Subprocess|undefined
 let exited:Promise<unknown>=Promise.resolve(undefined)
 let closePromise:Promise<void>|undefined
 let abortListener:(()=>void)|undefined
 const cleanupDir=()=>{
  if(!root)return
  try{rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:50})}catch{}
 }
 const waitExited=(ms:number)=>{
  const result=Promise.withResolvers<boolean>()
  const timer=setTimeout(()=>result.resolve(false),ms)
  timer.unref()
  exited.then(()=>{clearTimeout(timer);result.resolve(true)},()=>{clearTimeout(timer);result.resolve(true)})
  return result.promise
 }
 const shutdown=async()=>{
  if(abortListener){
   signal.removeEventListener('abort',abortListener)
   abortListener=undefined
  }
  if(serveProc&&serveProc.exitCode===null){
   try{await runCtl(exe,root,socketArg,['quit'],baseEnv,'quit',undefined,quitTimeoutMs)}catch{}
   if(!await waitExited(exitAfterQuitMs)){
    try{serveProc.kill()}catch{}
    await waitExited(killWaitMs)
   }
  }
  cleanupDir()
 }
 const close=()=>closePromise??=shutdown()
 try{
  root=mkdtempSync(join(tmpdir(),'t-'))
  try{chmodSync(root,0o700)}catch{}
  const outDir=join(root,'o'),pluginDir=join(root,'p')
  mkdirSync(outDir,{recursive:true,mode:0o700})
  mkdirSync(pluginDir,{recursive:true,mode:0o700})
  const source=fileURLToPath(new URL('../plugin/remote-bridge.luau',import.meta.url))
  copyFileSync(source,join(pluginDir,'window.luau'))
  try{chmodSync(join(pluginDir,'window.luau'),0o600)}catch{}
  writeFileSync(join(pluginDir,'plugin.toml'),pluginManifest,{encoding:'utf8',mode:0o600})
  try{chmodSync(join(pluginDir,'plugin.toml'),0o600)}catch{}
  socketPath=join(root,'s')
  socketArg=Buffer.byteLength(socketPath,'utf8')<=100?socketPath:'s'
  const serveEnv=serveChildEnv(baseEnv,bridgeUrl,secret)
  serveProc=Bun.spawn({cmd:[serveExe,'serve','--control',socketArg,'--out',outDir],env:serveEnv,cwd:root,stdin:'ignore',stdout:'ignore',stderr:'ignore',windowsHide:true})
  exited=serveProc.exited
  void exited.catch(()=>{})
  await waitForSocket(socketPath,serveProc,exited,startupTimeoutMs,signal)
  const pluginArg=JSON.stringify(pluginDir.replace(/\\/g,'/'))
  await runCtl(exe,root,socketArg,['plugins','load',pluginArg],baseEnv,'plugin load',signal)
  await runCtl(exe,root,socketArg,['plugins','run','plugin.tern-orchestration.bridge'],baseEnv,'plugin run',signal)
  const hosts=await readHosts(exe,baseEnv,root,signal)
  if(signal.aborted)throw new Error('aborted')
  abortListener=()=>{void close().catch(()=>{})}
  signal.addEventListener('abort',abortListener,{once:true})
  return{hosts,exited,close}
 }catch(error){
  await close().catch(()=>{})
  throw error
 }
}
