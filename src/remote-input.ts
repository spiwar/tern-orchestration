import {readBrokerFile,resolveOverseerBinding} from './overseer-gateway'
import {providerProfile} from './provider-profiles'

const synthetic=/^(?:\[overseer\]|\[remote job rj_|\[tern handoff h_|peer message msg_|worker w_[a-f0-9]+ (?:done|failed|stopped|asks|finished)\b|follow-up instructions queued while you were working:)/i
const nonempty=(value:unknown):value is string=>typeof value==='string'&&!!value.trim()

function userBlock(value:unknown){
 const block=value as Record<string,unknown>|null
 if(typeof value==='string'||block?.type==='text'){
  const text=typeof value==='string'?value:block?.text
  return nonempty(text)&&!synthetic.test(text.trimStart())
 }
 switch(block?.type){
  case 'image':case 'audio':return nonempty(block.data)
  case 'resource_link':return nonempty(block.uri)
  case 'resource':return !!block.resource&&typeof block.resource==='object'&&'uri' in block.resource&&nonempty(block.resource.uri)
  default:return false
 }
}

export function isUserPrompt(prompt:unknown){
 return Array.isArray(prompt)?prompt.some(userBlock):userBlock(prompt)
}

export async function interruptRemote(provider:string,env:NodeJS.ProcessEnv,sessionId:string){
 const broker=readBrokerFile(env.TERN_ORCH_BROKER!)
 if(!broker)return
 const binding=await resolveOverseerBinding(env,{broker})
 if(!binding||binding.readOnly||binding.sessionId!==sessionId)return
 if(binding.provider!==provider&&providerProfile(binding.provider)!==providerProfile(provider))return
 if(env.TERN_ORCH_GENERATION!==undefined&&env.TERN_ORCH_GENERATION!==binding.generation)return
 try{
  const response=await fetch(broker.url+'/api/remote/interrupt',{
   method:'POST',redirect:'error',signal:AbortSignal.timeout(500),
   headers:{
    authorization:`Bearer ${broker.token}`,'content-type':'application/json',
    'x-tern-pane':env.TERN_PANE||env.TERN_WINDOW_PANE!,
    'x-tern-connection':env.TERN_ORCH_CONNECTION!,
    'x-tern-generation':binding.generation,
   },
   body:JSON.stringify({sessionId}),
  })
  await response.body?.cancel()
 }catch{}
}
