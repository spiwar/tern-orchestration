import {spawn} from 'node:child_process'
import {closeSync,mkdirSync,openSync,readFileSync,renameSync,rmSync,statSync,writeFileSync,writeSync} from 'node:fs'
import {join} from 'node:path'

export type BrokerLock={pid:number;epoch:string;url:string;startedAt:number}
export type BrokerHealth={ok:true;url:string;pid:number;epoch:string;mcpHttp?:boolean;activeWorkers:number;pendingQuestions:number}
export class BrokerAlreadyRunningError extends Error{
 constructor(readonly incumbent:Partial<BrokerLock>){
  super(`tern-orchestration broker is already running${incumbent.pid?` (pid ${incumbent.pid})`:''}`)
  this.name='BrokerAlreadyRunningError'
 }
}
const lockFile=(dataDir:string)=>join(dataDir,'orch.lock')
const brokerFile=(dataDir:string)=>join(dataDir,'broker.json')
const abandonedLockMs=5000
function readJson(path:string){try{return JSON.parse(readFileSync(path,'utf8'))}catch{}}
export function writeJsonAtomic(path:string,value:unknown){
 const temp=`${path}.${process.pid}-${crypto.randomUUID()}.tmp`
 writeFileSync(temp,JSON.stringify(value,null,2),{mode:0o600})
 renameSync(temp,path)
}
function processGone(pid:unknown){
 if(typeof pid!=='number'||!Number.isSafeInteger(pid)||pid<=0)return false
 try{process.kill(pid,0);return false}catch(error){return (error as NodeJS.ErrnoException).code==='ESRCH'}
}
async function connectionRefused(url:unknown){
 if(typeof url!=='string'||!URL.canParse(url))return true
 try{await fetch(new URL('/health',url),{signal:AbortSignal.timeout(1000)});return false}
 catch(error){
  const {code,cause}=error as {code?:unknown;cause?:{code?:unknown}}
  return [code,cause?.code].some(value=>value==='ConnectionRefused'||value==='ECONNREFUSED')
 }
}
export async function acquireBrokerLock(dataDir:string,lock:BrokerLock){
 const path=lockFile(dataDir)
 for(let attempt=0;attempt<3;attempt++){
  try{
   const fd=openSync(path,'wx')
   try{writeSync(fd,JSON.stringify(lock))}finally{closeSync(fd)}
   return
  }catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error}
  let seen:string,modified:number
  try{seen=readFileSync(path,'utf8');modified=statSync(path).mtimeMs}catch{continue}
  let held:Partial<BrokerLock>={}
  try{held=JSON.parse(seen)??{}}catch{}
  const advertised=readJson(brokerFile(dataDir))??{}
  const incumbent={...held,pid:held.pid??advertised.pid,url:held.url??advertised.url}
  const abandoned=incumbent.pid===undefined&&Date.now()-modified>abandonedLockMs
  if(!(processGone(incumbent.pid)||abandoned)||!await connectionRefused(incumbent.url))throw new BrokerAlreadyRunningError(incumbent)
  try{if(readFileSync(path,'utf8')===seen)rmSync(path)}catch{}
 }
 throw new BrokerAlreadyRunningError({})
}
export function releaseBrokerLock(dataDir:string,epoch:string){
 const path=lockFile(dataDir)
 if(readJson(path)?.epoch===epoch)rmSync(path,{force:true})
}
export async function brokerHealth(dataDir:string):Promise<BrokerHealth|undefined>{
 const info=readJson(brokerFile(dataDir))
 if(typeof info?.url!=='string'||!URL.canParse(info.url))return
 try{
  const response=await fetch(new URL('/health',info.url),{headers:{authorization:`Bearer ${info.hostToken??info.token}`},signal:AbortSignal.timeout(1000)})
  const health=await response.json()
  if(response.ok&&health?.ok===true)return{...health,url:info.url}
 }catch{}
}
export async function ensureBroker({dataDir,cliPath,bunExe=process.execPath,settingsPath}:{dataDir:string;cliPath:string;bunExe?:string;settingsPath?:string}){
 const existing=await brokerHealth(dataDir)
 if(existing)return{status:'existing' as const,...existing}
 mkdirSync(dataDir,{recursive:true,mode:0o700})
 const log=openSync(join(dataDir,'broker.log'),'a')
 let failure:Error|undefined
 try{
  const child=spawn(bunExe,['run',cliPath,'broker','--data-dir',dataDir,...settingsPath?['--settings',settingsPath]:[]],{detached:true,stdio:['ignore',log,log],windowsHide:true})
  child.once('error',error=>{failure=error})
  child.unref()
 }finally{closeSync(log)}
 for(const deadline=Date.now()+5000;Date.now()<deadline;){
  await Bun.sleep(100)
  if(failure)throw failure
  const health=await brokerHealth(dataDir)
  if(health)return{status:'started' as const,...health}
 }
 throw new Error(`broker did not become healthy within 5 s; see ${join(dataDir,'broker.log')}`)
}
export async function stopBroker(dataDir:string){
 const info=readJson(brokerFile(dataDir))
 if(typeof info?.url!=='string'||!URL.canParse(info.url)||typeof info.hostToken!=='string')return{ok:false,error:'broker is not running'}
 const response=await fetch(new URL('/api/broker/shutdown',info.url),{method:'POST',headers:{authorization:`Bearer ${info.hostToken}`},signal:AbortSignal.timeout(3000)}).catch(()=>undefined)
 if(!response)return{ok:false,error:'broker is not reachable'}
 const result=await response.json().catch(()=>({}))
 if(!response.ok)return{ok:false,error:result.error??`broker shutdown failed (${response.status})`}
 for(const deadline=Date.now()+5000;Date.now()<deadline&&readJson(lockFile(dataDir))?.epoch===result.epoch;)await Bun.sleep(50)
 return{ok:true,pid:result.pid,epoch:result.epoch,released:readJson(lockFile(dataDir))?.epoch!==result.epoch}
}
