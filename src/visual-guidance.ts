import {existsSync,readFileSync,statSync} from 'node:fs'
import {delimiter,join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {providerProfile} from './provider-profiles'
import {emojiGuidance,loadEmojiPack} from './emoji-pack'

const root=fileURLToPath(new URL('../',import.meta.url))
const copilotRoot=join(root,'skill','visuals')
const instructionFile=join(copilotRoot,'.github','instructions','tern.instructions.md')
let cachedGuidance:{text:string;mtimeMs:number;size:number}|undefined

function visualInstructions(){
 let stat:{mtimeMs:number;size:number}|undefined
 try{const info=statSync(instructionFile);stat={mtimeMs:info.mtimeMs,size:info.size}}catch{}
 if(cachedGuidance&&cachedGuidance.mtimeMs===(stat?.mtimeMs??-1)&&cachedGuidance.size===(stat?.size??-1))return cachedGuidance.text
 let text=''
 if(stat)try{text=readFileSync(instructionFile,'utf8').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/,'').replace(/\r\n?/g,'\n').trim()}catch{}
 cachedGuidance={text,mtimeMs:stat?.mtimeMs??-1,size:stat?.size??-1}
 return text
}

function stripCoordinator(text:string){
 const lines=text.split(/\r?\n/)
 const cut=lines.findIndex(line=>/^In ACP coordinator\b/.test(line))
 return (cut===-1?lines:lines.slice(0,cut)).join('\n').trimEnd()
}

function hasCopilotRoot(dirs:string){
 const same=(a:string,b:string)=>process.platform==='win32'?resolve(a).toLowerCase()===resolve(b).toLowerCase():resolve(a)===resolve(b)
 return dirs.split(',').some(path=>path.trim()&&same(path.trim(),copilotRoot))
}

function stripCopilotRoot(env:NodeJS.ProcessEnv){
 const previous=env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS
 if(previous===undefined||!hasCopilotRoot(previous))return
 const same=(a:string,b:string)=>process.platform==='win32'?resolve(a).toLowerCase()===resolve(b).toLowerCase():resolve(a)===resolve(b)
 const kept=previous.split(',').filter(part=>part.trim()&&!same(part.trim(),copilotRoot))
 if(kept.length)env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS=kept.join(',')
 else delete env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS
}

export function visualGuidance(env:NodeJS.ProcessEnv=process.env,opts?:{worker?:boolean}){
 const source=env.TERN_ORCH_VISUALS==='0'?'':visualInstructions()
 const visuals=opts?.worker?stripCoordinator(source):source
 if(!env.TERN_EMOJI_PACK)return visuals
 const emojis=emojiGuidance(loadEmojiPack(env.TERN_EMOJI_PACK))
 if(!emojis)return visuals
 if(!visuals||!opts?.worker&&env.TERN_ORCH_VISUAL_HINT==='1'&&hasCopilotRoot(env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS??''))return emojis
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
 const copilot=agent==='copilot'
 const instructions=copilot?visualInstructions():''
 if(copilot&&(env.TERN_ORCH_VISUALS==='0'||!instructions))stripCopilotRoot(env)
 if(!gatewayEnabled(env,agent))return
 if(copilot){
  if(env.TERN_EMOJI_PACK&&loadEmojiPack(env.TERN_EMOJI_PACK))env.TERN_ORCH_VISUAL_HINT='1'
  if(env.TERN_ORCH_VISUALS==='0'||!instructions)return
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

const nonAdapterFlags:Record<string,true>={'--login':true,'--version':true,'-v':true,'-V':true,'--help':true,'-h':true,'--cli':true}
const nonAdapterCommands:Record<string,true>={login:true,logout:true,auth:true,cli:true,version:true,help:true,mcp:true,config:true,doctor:true,status:true,update:true,install:true,uninstall:true,'setup-token':true,exec:true,e:true,'app-server':true,apply:true,review:true,cloud:true,sandbox:true,debug:true,features:true,init:true,completion:true,completions:true}

export function isVisualAdapter(agent:string,args:readonly string[]){
 const extra=args.slice(1)
 if(extra.some((arg,index)=>Object.hasOwn(nonAdapterFlags,arg.toLowerCase())||index===0&&Object.hasOwn(nonAdapterCommands,arg.toLowerCase())))return false
 if(agent==='agy')return args[0]==='acp'
 const script=args[0]?.replaceAll('\\','/')
 const pkg=agent==='codex'?'codex-acp':agent==='claude'?'claude-agent-acp':undefined
 return !!pkg&&!!script?.endsWith(`/@agentclientprotocol/${pkg}/dist/index.js`)
}
