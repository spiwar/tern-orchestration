import {existsSync,readFileSync} from 'node:fs'
import {delimiter,join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {providerProfile} from './provider-profiles'

const root=fileURLToPath(new URL('../',import.meta.url))
const copilotRoot=join(root,'skill','visuals')
const instructionFile=join(copilotRoot,'.github','instructions','tern.instructions.md')
let cachedGuidance:string|undefined

export function visualGuidance(){
 if(process.env.TERN_ORCH_VISUALS==='0')return ''
 if(cachedGuidance!==undefined)return cachedGuidance
 try{cachedGuidance=readFileSync(instructionFile,'utf8').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/,'').trim()}
 catch{cachedGuidance=''}
 return cachedGuidance
}

export function gatewayEnabled(env:NodeJS.ProcessEnv,agent?:string){
 const steering=(!agent||providerProfile(agent).steering==='none')&&env.TERN_ORCH_STEERING_BRIDGE!=='0'
 return env.TERN_ORCH_VISUALS!=='0'||steering
  ||env.TERN_ORCH_AUTO_APPROVE_MCP!=='0'||env.TERN_ORCH_REMEMBER_MODE!=='0'
}

export function configureVisuals(env:NodeJS.ProcessEnv,source:string|undefined,shimsDir:string){
 const agent=source?.toLowerCase()
 if(!agent||agent==='omp')return
 env.TERN_ORCH_VISUAL_HINT='0'
 if(!gatewayEnabled(env,agent))return
 const visuals=env.TERN_ORCH_VISUALS!=='0'&&!!visualGuidance()
 if(agent==='copilot'){
  if(!visuals)return
  const previous=env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS??''
  const same=(a:string,b:string)=>process.platform==='win32'?resolve(a).toLowerCase()===resolve(b).toLowerCase():resolve(a)===resolve(b)
  if(!copilotRoot.includes(',')&&!previous.split(',').some(path=>path.trim()&&same(path.trim(),copilotRoot)))
   env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS=previous?`${previous},${copilotRoot}`:copilotRoot
  return
 }
 if(agent!=='codex'&&agent!=='claude'&&agent!=='agy'){
  if(visuals)env.TERN_ORCH_VISUAL_HINT='1'
  return
 }
 const pathKey=process.platform==='win32'?'Path':'PATH'
 const path=env[pathKey]??env.PATH??''
 const bin=agent==='agy'?'agy':'node'
 const dir=join(shimsDir,'visual-'+bin)
 const real=Bun.which(process.platform==='win32'?bin+'.exe':bin,{PATH:path})
 if(!real||!existsSync(join(dir,process.platform==='win32'?bin+'.cmd':bin))){
  if(visuals)env.TERN_ORCH_VISUAL_HINT='1'
  return
 }
 env.TERN_ORCH_VISUAL_PATH=path
 env.TERN_ORCH_VISUAL_EXE=real
 env.TERN_ORCH_VISUAL_AGENT=agent
 env.TERN_ORCH_BUN=process.execPath
 env.TERN_ORCH_CLI=join(root,'src','cli.ts')
 if(process.platform==='win32')delete env.PATH
 env[pathKey]=dir+delimiter+path
}

export function isVisualAdapter(agent:string,args:readonly string[]){
 if(agent==='agy')return args[0]==='acp'&&!args.includes('--login')
 const script=args[0]?.replaceAll('\\','/')
 const pkg=agent==='codex'?'codex-acp':agent==='claude'?'claude-agent-acp':undefined
 return !!pkg&&!!script?.endsWith(`/@agentclientprotocol/${pkg}/dist/index.js`)&&args.length===1
}
