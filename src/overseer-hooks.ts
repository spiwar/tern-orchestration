import {chmodSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

export interface HookLaunchOptions{
 kind:'coordinator'|'worker'
 env?:NodeJS.ProcessEnv
 cliPath?:string
 bunExe?:string
 brokerPath?:string
 brokerUrl?:string
 dispatchToken?:string
 workerId?:string
 dispatchId?:string
 configDir?:string
 timeoutSeconds?:number
 enabled?:boolean
}

export interface CoverageOptions{
 confirmed?:boolean
 degraded?:boolean
}

export interface HookLaunch{
 installed:boolean
 confirmed:boolean
 provider:string
 coverage:string
 note?:string
 env:Record<string,string>
 applySessionParams?:(method:string,params:Record<string,any>)=>Record<string,any>
 cleanup:()=>void
}

type Json=Record<string,any>

const sessionMethods:Record<string,true>={'session/new':true,'session/load':true,'session/fork':true,'session/resume':true}

const isObject=(value:unknown):value is Json=>typeof value==='object'&&value!==null&&!Array.isArray(value)

export function coverage(provider:string,opts:CoverageOptions={}):string{
 const id=typeof provider==='string'?provider.trim().toLowerCase():''
 if(id==='omp')return 'native pre-tool veto'
 if(id==='claude'){
  if(opts.degraded)return 'degraded: permission-only guaranteed until relaunch; pre-tool veto hook not active for in-flight session'
  if(opts.confirmed)return 'permission-only guaranteed; verified active pre-tool veto hook'
  return 'permission-only guaranteed; pre-tool veto hook unverified (requires confirmed active hook)'
 }
 if(id==='codex')return 'permission-only (Codex hooks require persisted trust)'
 if(id==='agy'||id==='antigravity')return 'permission-only (AGY hooks are user/workspace config only)'
 return 'permission-only (ACP notifications are not vetoes)'
}

function hasOwnHook(entries:unknown[],clientPath:string,provider:string){
 for(const group of entries){
  if(!isObject(group)||!Array.isArray(group.hooks))continue
  for(const hook of group.hooks){
   if(!isObject(hook)||hook.type!=='command')continue
   const args=Array.isArray(hook.args)?hook.args:undefined
   if(args&&args.includes(clientPath)&&args.includes('--provider')&&args.includes(provider))return true
   if(typeof hook.command==='string'&&hook.command.includes(clientPath)&&hook.command.includes(`--provider ${provider}`))return true
  }
 }
 return false
}

function applyClaudeSessionParams(method:string,params:Record<string,any>,entry:Json,clientPath:string):Record<string,any>{
 if(!sessionMethods[method]||!isObject(params))return params
 const meta=isObject(params._meta)?{...params._meta}:{}
 const claude=isObject(meta.claudeCode)?{...meta.claudeCode}:{}
 const options=isObject(claude.options)?{...claude.options}:{}
 if(options.settings!==undefined&&!isObject(options.settings))return params
 const settings=isObject(options.settings)?{...options.settings}:{}
 const hooks=isObject(settings.hooks)?{...settings.hooks}:{}
 const pre=Array.isArray(hooks.PreToolUse)?hooks.PreToolUse:[]
 if(hasOwnHook(pre,clientPath,'claude'))return params
 settings.hooks={...hooks,PreToolUse:[...pre,entry]}
 options.settings=settings
 claude.options=options
 meta.claudeCode=claude
 return {...params,_meta:meta}
}

export function launchHooks(provider:string,opts:HookLaunchOptions):HookLaunch{
 const id=typeof provider==='string'?provider.trim().toLowerCase():''
 const coverageText=coverage(id)
 const skipped=(note:string):HookLaunch=>({installed:false,confirmed:false,provider:id,coverage:coverageText,note,env:{},cleanup:()=>{}})
 if(opts.enabled===false)return skipped('overseer disabled')
 if(id==='omp')return skipped('native omp extension handles pre-tool veto; no launcher hook')
 if(id==='codex')return skipped('Codex hooks require persisted trust; not installed per launch')
 if(id==='agy'||id==='antigravity')return skipped('AGY --settings rejects hooks; PreToolUse hooks are user/workspace config only')
 if(id!=='claude')return skipped('no verified per-launch pre-tool hook for this provider; ACP permission-only')
 const env=opts.env??process.env
 const hookEnv:Record<string,string>={}
 let cleanup=()=>{}
 if(opts.kind==='worker'){
  const url=typeof opts.brokerUrl==='string'?opts.brokerUrl.trim():''
  const token=typeof opts.dispatchToken==='string'?opts.dispatchToken.trim():''
  if(!/^https?:\/\/[^\s]+$/i.test(url))return skipped('worker overseer hook unavailable: broker URL missing')
  if(!token)return skipped('worker overseer hook unavailable: dispatch token missing')
  let dir:string|undefined
  try{
   dir=mkdtempSync(join(opts.configDir??tmpdir(),'tern-overseer-hook-'))
   try{chmodSync(dir,0o700)}catch{}
   const configPath=join(dir,'hook.json')
   writeFileSync(configPath,JSON.stringify({
    version:1,
    url,
    token,
    endpoint:'/api/worker/overseer',
    ...(opts.workerId?{workerId:opts.workerId}:{}),
    ...(opts.dispatchId?{dispatchId:opts.dispatchId}:{}),
   }),{encoding:'utf8',mode:0o600})
   try{chmodSync(configPath,0o600)}catch{}
   hookEnv.TERN_ORCH_HOOK_CONFIG=configPath
   const root=dir
   cleanup=()=>{try{rmSync(root,{recursive:true,force:true})}catch{}}
  }catch{
   if(dir)try{rmSync(dir,{recursive:true,force:true})}catch{}
   return skipped('worker overseer hook unavailable: could not write hook config')
  }
 }else{
  const brokerPath=opts.brokerPath??env.TERN_ORCH_BROKER
  const pane=env.TERN_PANE||env.TERN_WINDOW_PANE
  const connection=env.TERN_ORCH_CONNECTION
  if(!brokerPath||!pane||!connection)return skipped('coordinator overseer hook unavailable: broker/binding environment missing')
  if(opts.brokerPath)hookEnv.TERN_ORCH_BROKER=opts.brokerPath
 }
 const bunExe=opts.bunExe??env.TERN_ORCH_BUN??process.execPath
 const clientPath=fileURLToPath(new URL('./overseer-hook-client.ts',import.meta.url))
 const timeoutSeconds=opts.timeoutSeconds!==undefined&&Number.isFinite(opts.timeoutSeconds)&&opts.timeoutSeconds>0?opts.timeoutSeconds:10
 const entry={matcher:'*',hooks:[{type:'command',command:bunExe,args:['run',clientPath,'--provider','claude'],timeout:timeoutSeconds}]}
 return{
  installed:true,
  confirmed:false,
  provider:id,
  coverage:coverageText,
  env:hookEnv,
  applySessionParams:(method,params)=>applyClaudeSessionParams(method,params,entry,clientPath),
  cleanup,
 }
}
