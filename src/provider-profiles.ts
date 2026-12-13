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
const genericHandoff={fullaccess:'full-access',readonly:'read-only'} as const
const assistedHandoff={...genericHandoff,plan:'read-only',planmode:'read-only',readonlymode:'read-only',
 auto:'auto',autoreview:'auto',assisted:'auto',acceptedits:'auto',workspacewrite:'auto'} as const

export const defaultProfile:ProviderProfile={
 id:'',name:'',aliases:[],icon:'user',efforts:['xhigh','high','medium','low'],
 modeCandidates:modes(['full-access','bypassPermissions','agent-full-access','approveAll','auto'],['auto','agent','default'],['default','agent'],['read-only','plan']),
 strictOptions:false,steering:'none',asyncTasks:false,textOnlyModes:[],backgroundDialect:'standard',handoffModes:genericHandoff,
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
  modeCandidates:modes(['bypassPermissions','full-access','agent-full-access','approveAll'],['auto','acceptEdits','default'],['default'],['plan','read-only']),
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
 define({id:'devin',name:'Devin',aliases:['devin-acp'],icon:'provider:devin',
  modeCandidates:modes(['bypass'],['smart'],['ask'],['plan'],['accept-edits']),
  strictOptions:true,textOnlyModes:['ask','read-only'],
  orchestrationToolMatcher:/^Calling (?:report_done|report_progress|ask_coordinator) from tern-orchestration$/i,
  handoffModes:{bypasspermissions:'full-access',bypass:'full-access',smart:'auto',code:'accept-edits',acceptedits:'accept-edits',plan:'read-only'},
 }),
 define({id:'zcode',name:'ZCode',aliases:['zcode-acp'],icon:'provider:zai',
  modeCandidates:modes(['yolo'],['guarded'],['build'],['plan'],['edit']),
  strictOptions:true,steering:'acp-steering',handoffModes:{yolo:'full-access',guarded:'auto',edit:'accept-edits',plan:'read-only'},
 }),
 define({id:'omp',name:'omp',icon:'app-omp',efforts:['auto','xhigh','high','medium','low','minimal','max','off']}),
]
const byId=new Map(providerProfiles.flatMap(profile=>[profile.id,...profile.aliases].map(id=>[id,profile] as const)))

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
export function isTextOnlyMode(agentId:string|undefined,mode:unknown){
 const normalized=normalizePermissionMode(mode)
 return !!normalized&&providerProfile(agentId).textOnlyModes.includes(normalized)
}
export function handoffMode(agentId:string|undefined,label:string):NormalizedPermissionMode{
 const key=label.replace(/[\s-]+/g,'').toLowerCase(),modes=providerProfile(agentId).handoffModes
 return Object.hasOwn(modes,key)?modes[key]:'ask'
}
