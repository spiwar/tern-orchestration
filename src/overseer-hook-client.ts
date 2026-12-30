import {readFileSync} from 'node:fs'
import {sanitizeEvidence,toolEvidence} from './overseer-evidence'
import type {Evidence} from './overseer-types'

type Json=Record<string,any>

interface HookConfig{
 url:string
 token:string
 endpoint:'/api/worker/overseer'|'/api/overseer/event'
 headers?:Record<string,string>
}

export interface OverseerHookRunOptions{
 env?:NodeJS.ProcessEnv
 stdin?:string
 timeoutMs?:number
}

export interface OverseerHookRunResult{
 exitCode:number
 stdout:string
 stderr:string
 decision?:'deny'|'allow'
 reason?:string
}

const isObject=(value:unknown):value is Json=>typeof value==='object'&&value!==null&&!Array.isArray(value)
const localUrl=/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/
const isOverseerText=(value:unknown)=>typeof value==='string'&&value.trimStart().toLowerCase().startsWith('[overseer]')

function readHookConfig(env:NodeJS.ProcessEnv):HookConfig|undefined{
 const configPath=env.TERN_ORCH_HOOK_CONFIG
 if(configPath){
  try{
   const parsed=JSON.parse(readFileSync(configPath,'utf8'))
   if(!isObject(parsed)||typeof parsed.url!=='string'||!localUrl.test(parsed.url))return
   if(typeof parsed.token!=='string'||!parsed.token)return
   if(parsed.endpoint!=='/api/worker/overseer'&&parsed.endpoint!=='/api/overseer/event')return
   const headers:Record<string,string>={}
   if(isObject(parsed.headers))for(const [key,value] of Object.entries(parsed.headers))if(typeof value==='string')headers[key]=value
   return{url:parsed.url,token:parsed.token,endpoint:parsed.endpoint,...(Object.keys(headers).length?{headers}:{})}
  }catch{return}
 }
 const brokerPath=env.TERN_ORCH_BROKER
 const pane=env.TERN_PANE||env.TERN_WINDOW_PANE
 const connection=env.TERN_ORCH_CONNECTION
 if(!brokerPath||!pane||!connection)return
 try{
  const parsed=JSON.parse(readFileSync(brokerPath,'utf8'))
  if(!isObject(parsed)||typeof parsed.url!=='string'||!localUrl.test(parsed.url))return
  if(typeof parsed.token!=='string'||!parsed.token)return
  return{
   url:parsed.url,
   token:parsed.token,
   endpoint:'/api/overseer/event',
   headers:{
    'x-tern-pane':pane,
    'x-tern-connection':connection,
    ...(env.TERN_ORCH_GENERATION!==undefined?{'x-tern-generation':env.TERN_ORCH_GENERATION}:{}),
   },
  }
 }catch{return}
}

function claudeEvidence(input:Json):Evidence|undefined{
 const toolInput=isObject(input.tool_input)?input.tool_input:{}
 if([input.tool_name,toolInput.command,toolInput.file_path,toolInput.path].some(isOverseerText))return
 const raw=toolEvidence(input,'permission') as Evidence|undefined
 if(!raw)return
 let safe:Evidence|undefined
 try{safe=sanitizeEvidence({...raw,kind:'permission',at:raw.at??Date.now()})}catch{return}
 if(!safe)return
 if([safe.text,safe.path,safe.tool].some(isOverseerText))return
 return safe
}

export async function runOverseerHook(provider:string,opts:OverseerHookRunOptions={}):Promise<OverseerHookRunResult>{
 const id=typeof provider==='string'?provider.trim().toLowerCase():''
 if(id!=='claude')return{exitCode:1,stdout:'',stderr:`[Overseer] pre-tool hook is not supported for provider ${id||'unknown'}\n`}
 let input:Json
 try{
  const parsed=JSON.parse(opts.stdin??'')
  if(!isObject(parsed))throw new Error('hook input is not an object')
  input=parsed
 }catch(error){
  return{exitCode:1,stdout:'',stderr:`[Overseer] pre-tool hook could not read input: ${error instanceof Error?error.message:'invalid JSON'}\n`}
 }
 if(typeof input.hook_event_name==='string'&&input.hook_event_name!=='PreToolUse')return{exitCode:0,stdout:'',stderr:''}
 const evidence=claudeEvidence(input)
 if(!evidence)return{exitCode:0,stdout:'',stderr:'',decision:'allow'}
 const env=opts.env??process.env
 const config=readHookConfig(env)
 if(!config)return{exitCode:1,stdout:'',stderr:'[Overseer] pre-tool hook is not configured for this session\n'}
 try{
  const response=await fetch(config.url+config.endpoint,{
   method:'POST',
   headers:{'content-type':'application/json',authorization:`Bearer ${config.token}`,...config.headers},
   body:JSON.stringify(evidence),
   signal:AbortSignal.timeout(opts.timeoutMs??3000),
   redirect:'error',
  })
  if(!response.ok){
   await response.body?.cancel().catch(()=>{})
   return{exitCode:1,stdout:'',stderr:`[Overseer] pre-tool hook failed: broker returned ${response.status}\n`}
  }
  const data=await response.json() as Json
  if(data?.block!==true)return{exitCode:0,stdout:'',stderr:'',decision:'allow'}
  const reason=typeof data.reason==='string'&&data.reason.trim()?data.reason.trim():'Blocked by Tern Overseer'
  return{
   exitCode:0,
   decision:'deny',
   reason,
   stdout:JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:reason}}),
   stderr:'',
  }
 }catch(error){
  return{exitCode:1,stdout:'',stderr:`[Overseer] pre-tool hook failed: ${error instanceof Error?error.message:String(error)}\n`}
 }
}

async function readStdin(){
 const chunks:Buffer[]=[]
 for await(const chunk of process.stdin)chunks.push(Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk))
 return Buffer.concat(chunks).toString('utf8')
}

if(import.meta.main){
 const args=process.argv.slice(2)
 let provider='claude'
 for(let i=0;i<args.length;i++){
  if(args[i]==='--provider'&&args[i+1])provider=args[++i]
  else if(args[i].startsWith('--provider='))provider=args[i].slice('--provider='.length)
 }
 const result=await runOverseerHook(provider,{stdin:await readStdin()})
 if(result.stdout)process.stdout.write(result.stdout)
 if(result.stderr)process.stderr.write(result.stderr)
 process.exitCode=result.exitCode
}
