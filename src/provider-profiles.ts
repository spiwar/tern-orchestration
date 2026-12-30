import {modeName} from './agent-catalog'
import {normalizePermissionMode,type NormalizedPermissionMode} from './types'

export type SteeringDialect='acp-steering'|'session-prompt'|'none'
export type BackgroundDialect='codex'|'claude'|'agy'|'standard'
export type ModeCandidates=Readonly<Record<NormalizedPermissionMode,readonly string[]>>
export interface ProviderProfile{
 readonly id:string
 readonly name:string
 readonly aliases:readonly string[]
 readonly icon:string
 readonly efforts:readonly string[]
 readonly modeCandidates:ModeCandidates
 readonly strictOptions:boolean
 readonly steering:SteeringDialect
 readonly asyncTasks:boolean
 readonly textOnlyModes:readonly NormalizedPermissionMode[]
 readonly backgroundDialect:BackgroundDialect
 readonly orchestrationToolMatcher?:RegExp
 readonly handoffModes:Readonly<Record<string,NormalizedPermissionMode>>
 prepareArgs?(args:readonly string[],o:{mode?:NormalizedPermissionMode}):string[]
 prepareEnv?(env:NodeJS.ProcessEnv,o:{effort?:string;baseEnv?:NodeJS.ProcessEnv}):void
}

export function codexConfig(raw?:string,effort?:string){
 const config=raw?JSON.parse(raw):{}
 if(!config||typeof config!=='object'||Array.isArray(config))throw new Error('CODEX_CONFIG must be a JSON object')
 // Codex clamps the requested window to the active model's max_context_window.
 config.model_context_window??=1_000_000
 if(effort)config.model_reasoning_effort=effort
 return JSON.stringify(config)
}

function modes(full:string[],auto:string[],ask:string[],readOnly:string[],acceptEdits=ask):ModeCandidates{
 return {'full-access':full,auto,'accept-edits':acceptEdits,ask,'read-only':readOnly}
}
export function modeIdKey(value:string){
 return modeName(value.trim()).replace(/[\s_-]+/g,'').toLowerCase()
}
const vibeHandoff={ask:'ask',acceptedits:'accept-edits',smartapprove:'auto',smartapproval:'auto',
 autoapprove:'full-access',fullaccess:'full-access',readonly:'read-only'} as const
const genericModes=modes(
 ['full-access','auto-approve','bypassPermissions','agent-full-access','approveAll','yolo','bypass','unrestricted'],
 ['auto','smart-approve','smart-approval','smart','guarded'],
 ['ask','default','agent'],['read-only','plan'],['accept-edits'],
)
const vibeModes=modes(['auto-approve'],['smart-approve'],['ask'],['read-only'],['accept-edits'])
const assistedHandoff={fullaccess:'full-access',readonly:'read-only',plan:'read-only',planmode:'read-only',readonlymode:'read-only',
 auto:'auto',autoreview:'auto',assisted:'auto',acceptedits:'auto',workspacewrite:'auto',smart:'auto',smartapproval:'auto'} as const
const ompApprovalModes:Readonly<Record<NormalizedPermissionMode,string>>={
 'full-access':'yolo',auto:'yolo','accept-edits':'write',ask:'always-ask','read-only':'always-ask',
}

export const defaultProfile:ProviderProfile={
 id:'',name:'',aliases:[],icon:'user',efforts:['xhigh','high','medium','low'],
 modeCandidates:genericModes,
 strictOptions:false,steering:'none',asyncTasks:false,textOnlyModes:[],backgroundDialect:'standard',
 handoffModes:{...vibeHandoff,auto:'auto',plan:'read-only',default:'ask',agent:'ask'},
}
const define=(profile:Pick<ProviderProfile,'id'|'name'|'icon'>&Partial<ProviderProfile>):ProviderProfile=>({...defaultProfile,...profile})

export const providerProfiles:readonly ProviderProfile[]=[
 define({id:'codex',name:'Codex',aliases:['openai'],icon:'provider:openai',efforts:['xhigh','high','medium','low','minimal'],
  modeCandidates:modes(['agent-full-access','full-access','bypassPermissions','approveAll'],['agent','auto'],['workspace-write','agent','default'],['read-only','plan']),
  steering:'acp-steering',asyncTasks:true,backgroundDialect:'codex',
  handoffModes:{...assistedHandoff,agent:'auto',workspacewrite:'ask',agentfullaccess:'full-access','agent(fullaccess)':'full-access'},
  prepareEnv(env,{effort,baseEnv}){env.CODEX_CONFIG=codexConfig(env.CODEX_CONFIG??baseEnv?.CODEX_CONFIG,effort)},
 }),
 define({id:'claude',name:'Claude Code',aliases:['anthropic'],icon:'provider:anthropic',
  modeCandidates:modes(['bypassPermissions','full-access','agent-full-access','approveAll'],['auto','acceptEdits','default'],['default'],['plan','read-only'],['acceptEdits','default']),
  steering:'acp-steering',asyncTasks:true,backgroundDialect:'claude',
  handoffModes:{...assistedHandoff,bypass:'full-access',bypasspermissions:'full-access'},
 }),
 define({id:'copilot',name:'GitHub Copilot',aliases:['github-copilot'],icon:'provider:github-copilot',
  modeCandidates:modes(['agent'],['agent'],['agent'],['plan']),
  handoffModes:{...assistedHandoff,allowall:'full-access',autopilot:'full-access'},
 }),
 define({id:'agy',name:'Antigravity',aliases:['antigravity'],icon:'provider:google-antigravity',
  modeCandidates:modes(['auto','full-access','default'],['auto','accept-edits','default'],['default'],['plan','read-only']),
  steering:'session-prompt',backgroundDialect:'agy',handoffModes:assistedHandoff,
 }),
 define({id:'vibe',name:'Mistral Vibe',aliases:['mistral','vibe-acp','mistral vibe'],icon:'provider:mistral',
  modeCandidates:vibeModes,handoffModes:vibeHandoff,
 }),
 define({id:'devin',name:'Devin',aliases:['devin-acp'],icon:'provider:devin',
  modeCandidates:modes(['bypass'],['smart'],['ask'],['plan'],['accept-edits']),
  strictOptions:true,textOnlyModes:['ask','read-only'],
  orchestrationToolMatcher:/^Calling (?:report_done|report_progress|ask_coordinator|list_agents|read_worker|message_worker) from tern-orchestration$/i,
  handoffModes:{bypasspermissions:'full-access',bypass:'full-access',smart:'auto',smartapproval:'auto',code:'accept-edits',acceptedits:'accept-edits',plan:'read-only'},
 }),
 define({id:'zcode',name:'ZCode',aliases:['zcode-acp'],icon:'provider:zai',
  modeCandidates:modes(['yolo'],['guarded'],['build'],['plan'],['edit']),
  strictOptions:true,steering:'acp-steering',handoffModes:{yolo:'full-access',guarded:'auto',edit:'accept-edits',plan:'read-only'},
 }),
 define({id:'omp',name:'omp',icon:'app-omp',efforts:['auto','xhigh','high','medium','low','minimal','max','off','persistent'],
  modeCandidates:modes(['default'],['default'],['default'],['plan']),
  steering:'acp-steering',
  handoffModes:{...assistedHandoff,yolo:'full-access',write:'accept-edits',alwaysask:'ask',alwaysaskcached:'ask'},
  prepareArgs(args,{mode}){
   const approval=ompApprovalModes[mode??'ask']
   return args.some(arg=>arg==='--approval-mode'||arg.startsWith('--approval-mode='))?[...args]:[...args,`--approval-mode=${approval}`]
  },
 }),
]
const byId=new Map(providerProfiles.flatMap(profile=>[profile.id,...profile.aliases].map(id=>[id,profile] as const)))

export function isGenericProvider(agentId:string|undefined){
 return !byId.has(agentId?.trim().toLowerCase()??'')
}
export function providerProfile(agentId?:string):ProviderProfile{
 const id=agentId?.trim().toLowerCase()??''
 const known=byId.get(id)
 if(known)return known
 const slug=id.replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')
 return {...defaultProfile,id,name:agentId?.trim()||'agent',icon:slug?`provider:${slug}`:defaultProfile.icon}
}
export function modeCandidates(agentId:string|undefined,mode:unknown){
 return providerProfile(agentId).modeCandidates[normalizePermissionMode(mode)??'ask']
}
export function matchingModeIds(agentId:string|undefined,mode:unknown,available:readonly string[]):string[]{
 const matches:string[]=[]
 for(const candidate of modeCandidates(agentId,mode)){
  const key=modeIdKey(candidate)
  for(const id of available)if(modeIdKey(id)===key&&!matches.includes(id))matches.push(id)
 }
 return matches
}
export function isTextOnlyMode(agentId:string|undefined,mode:unknown){
 const normalized=normalizePermissionMode(mode)
 return !!normalized&&providerProfile(agentId).textOnlyModes.includes(normalized)
}
export function handoffMode(agentId:string|undefined,label:string):NormalizedPermissionMode{
 const key=modeIdKey(label),modes=providerProfile(agentId).handoffModes
 return Object.hasOwn(modes,key)?modes[key]:'ask'
}
const launchOrdinaryLabels:Readonly<Record<string,Readonly<Record<string,true>>>>={
 codex:{bypasspermissions:true,approveall:true},
 claude:{agentfullaccess:true,approveall:true},
 copilot:{agent:true},
}
export function handoffLaunchMode(source:string,target:string,mode:NormalizedPermissionMode|undefined,label?:string):NormalizedPermissionMode|undefined{
 const sourceProfile=providerProfile(source),targetProfile=providerProfile(target)
 const sourceNative=sourceProfile.id==='omp',targetNative=targetProfile.id==='omp'
 if(sourceNative===targetNative)return mode??'ask'
 const raw=label?.trim()
 if(!sourceNative){
  if(!raw)return mode==='full-access'||mode==='auto'?undefined:mode??'ask'
  const key=modeIdKey(raw)
  if(key==='acceptedits')return 'accept-edits'
  if(key==='workspacewrite')return 'ask'
  if(key==='plan'||key==='planmode'||key==='readonly'||key==='readonlymode')return 'read-only'
  if((sourceProfile.id==='agy'||sourceProfile.id==='claude')&&key==='default')return undefined
  if(sourceProfile.id==='zcode'&&key==='build')return undefined
  if(Object.hasOwn(launchOrdinaryLabels[sourceProfile.id]??{},key))return undefined
  const mapped=handoffMode(sourceProfile.id,raw)
  return mapped==='full-access'||mapped==='auto'?undefined:mapped
 }
 if(raw){
  const clean=raw.replace(/^--approval-mode=/i,'')
  const key=clean.replace(/[\s-]+/g,'').toLowerCase()
  if(key==='normal'||key==='default')return 'auto'
  if(key==='acceptedits')return 'accept-edits'
  if(key==='ask'||key==='askforapproval'||key==='workspacewrite')return 'ask'
  if(Object.hasOwn(providerProfile('omp').handoffModes,key)){
   const mapped=handoffMode('omp',clean)
   return mapped==='full-access'||mapped==='auto'?'auto':mapped
  }
 }
 return mode==='full-access'||mode==='auto'||mode===undefined?'auto':mode
}
