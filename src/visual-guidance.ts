import {existsSync,readFileSync} from 'node:fs'
import {delimiter,join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {providerProfile} from './provider-profiles'
import {emojiGuidance,loadEmojiPack} from './emoji-pack'

const root=fileURLToPath(new URL('../',import.meta.url))
const copilotRoot=join(root,'skill','visuals')
const instructionFile=join(copilotRoot,'.github','instructions','tern.instructions.md')
let cachedGuidance:string|undefined

function visualInstructions(){
 if(cachedGuidance===undefined)try{cachedGuidance=readFileSync(instructionFile,'utf8').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/,'').trim()}
 catch{cachedGuidance=''}
 return cachedGuidance
}

function hasCopilotRoot(dirs:string){
 const same=(a:string,b:string)=>process.platform==='win32'?resolve(a).toLowerCase()===resolve(b).toLowerCase():resolve(a)===resolve(b)
 return dirs.split(',').some(path=>path.trim()&&same(path.trim(),copilotRoot))
}

export function visualGuidance(env:NodeJS.ProcessEnv=process.env){
 const visuals=env.TERN_ORCH_VISUALS==='0'?'':visualInstructions()
 if(!env.TERN_EMOJI_PACK)return visuals
 const emojis=emojiGuidance(loadEmojiPack(env.TERN_EMOJI_PACK))
 if(!emojis)return visuals
 if(!visuals||env.TERN_ORCH_VISUAL_HINT==='1'&&hasCopilotRoot(env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS??''))return emojis
 return visuals+'\n\n'+emojis
}

export function gatewayEnabled(env:NodeJS.ProcessEnv,agent?:string){
 const steering=(!agent||providerProfile(agent).steering==='none')&&env.TERN_ORCH_STEERING_BRIDGE!=='0'
 return env.TERN_ORCH_VISUALS!=='0'||steering
  ||env.TERN_ORCH_AUTO_APPROVE_MCP!=='0'||env.TERN_ORCH_REMEMBER_MODE!=='0'
  ||!!env.TERN_EMOJI_PACK&&!!loadEmojiPack(env.TERN_EMOJI_PACK)
}

export function configureVisuals(env:NodeJS.ProcessEnv,source:string|undefined,shimsDir:string){
 const agent=source?.toLowerCase()
 if(!agent||agent==='omp')return
 env.TERN_ORCH_VISUAL_HINT='0'
 if(!gatewayEnabled(env,agent))return
 if(agent==='copilot'){
  if(env.TERN_EMOJI_PACK&&loadEmojiPack(env.TERN_EMOJI_PACK))env.TERN_ORCH_VISUAL_HINT='1'
  if(env.TERN_ORCH_VISUALS==='0'||!visualInstructions())return
  const previous=env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS??''
  if(!copilotRoot.includes(',')&&!hasCopilotRoot(previous))
   env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS=previous?`${previous},${copilotRoot}`:copilotRoot
  return
 }
 if(agent!=='codex'&&agent!=='claude'&&agent!=='agy'){
  if(visualGuidance(env))env.TERN_ORCH_VISUAL_HINT='1'
  return
 }
 const pathKey=process.platform==='win32'?'Path':'PATH'
 const path=env[pathKey]??env.PATH??''
 const bin=agent==='agy'?'agy':'node'
 const dir=join(shimsDir,'visual-'+bin)
 const real=Bun.which(process.platform==='win32'?bin+'.exe':bin,{PATH:path})
 if(!real||!existsSync(join(dir,process.platform==='win32'?bin+'.cmd':bin))){
  if(visualGuidance(env))env.TERN_ORCH_VISUAL_HINT='1'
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
