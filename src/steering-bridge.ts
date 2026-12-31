import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {supportsTernSteering,type AcpId,type AcpMiddleware,type AcpMiddlewareContext} from './acp-gateway'
import {ternSettingsPath} from './agent-registry'
import {gatewayEnabled} from './visual-guidance'

const defaultCliPath=fileURLToPath(new URL('./cli.ts',import.meta.url))

export interface SteeringBridgeOptions{
 cancelGraceMs?:number
 batchSettleMs?:number
}

export function restoreTernConfigDir(env:NodeJS.ProcessEnv=process.env){
 if(env.TERN_ORCH_REAL_CONFIG_DIR!==undefined){
  env.TERN_CONFIG_DIR=env.TERN_ORCH_REAL_CONFIG_DIR
  delete env.TERN_ORCH_REAL_CONFIG_DIR
 }else if(env.TERN_ORCH_CLEAR_CONFIG_DIR==='1'){
  delete env.TERN_CONFIG_DIR
  delete env.TERN_ORCH_CLEAR_CONFIG_DIR
 }
}

export function configureCustomSteeringBridge(
 env:NodeJS.ProcessEnv,
 source:string|undefined,
 opts:{settingsPath?:string;bunExe?:string;cliPath?:string}={}
):(()=>void)|undefined{
 const agent=source?.trim().toLowerCase()
 if(!agent||agent==='omp'||!gatewayEnabled(env,agent))return
 const settingsPath=opts.settingsPath??ternSettingsPath(env)
 let parsed:any
 try{parsed=JSON.parse(readFileSync(settingsPath,'utf8').replace(/^\uFEFF/,''))}catch{return}
 const custom=parsed?.agents?.custom
 if(!Array.isArray(custom))return
 const index=custom.findIndex((entry:any)=>
  entry&&typeof entry==='object'&&entry.enabled!==false
  &&typeof entry.id==='string'&&entry.id.trim().toLowerCase()===agent
  &&typeof entry.command==='string'&&entry.command.trim()
 )
 if(index<0)return
 const entry=custom[index]
 const args=Array.isArray(entry.args)?entry.args.filter((arg:unknown)=>typeof arg==='string'):[]
 if(args.includes('visual-bridge')||args.includes('steering-bridge'))return
 const bunExe=opts.bunExe??env.TERN_ORCH_BUN??process.execPath
 const cliPath=opts.cliPath??env.TERN_ORCH_CLI??defaultCliPath
 const dir=mkdtempSync(join(tmpdir(),'tern-orch-cfg-'))
 const nextCustom=custom.slice()
 nextCustom[index]={...entry,command:bunExe,args:['run',cliPath,'visual-bridge',agent,'--',entry.command,...args]}
 try{
  writeFileSync(join(dir,'settings.json'),JSON.stringify({...parsed,agents:{...parsed.agents,custom:nextCustom}},null,2))
 }catch{
  rmSync(dir,{recursive:true,force:true})
  return
 }
 if(env.TERN_CONFIG_DIR!==undefined){
  env.TERN_ORCH_REAL_CONFIG_DIR=env.TERN_CONFIG_DIR
  delete env.TERN_ORCH_CLEAR_CONFIG_DIR
 }else{
  env.TERN_ORCH_CLEAR_CONFIG_DIR='1'
  delete env.TERN_ORCH_REAL_CONFIG_DIR
 }
 env.TERN_CONFIG_DIR=dir
 let cleaned=false
 return ()=>{
  if(cleaned)return
  cleaned=true
  try{rmSync(dir,{recursive:true,force:true})}catch{}
 }
}

interface Turn{
 id:AcpId
 activeTools:Set<string>
 bridgeCancelled:boolean
 steers:AcpId[]
 phase:'running'|'cancelling'|'settling'|'stopped'|'timedOut'
 graceTimer?:ReturnType<typeof setTimeout>
 settleTimer?:ReturnType<typeof setTimeout>
}

const terminal=new Set(['completed','failed','cancelled','canceled','error'])
const active=new Set(['pending','in_progress','running'])
type Outcome='promptRequired'|'injected'|'failed'

function reply(context:AcpMiddlewareContext,id:AcpId,outcome:Outcome){
 context.sendToClient({jsonrpc:'2.0',id,result:{outcome}})
}

function clearTimers(turn:Turn){
 clearTimeout(turn.graceTimer)
 clearTimeout(turn.settleTimer)
 turn.settleTimer=undefined
}

function settle(context:AcpMiddlewareContext,turn:Turn,outcome:Outcome){
 clearTimers(turn)
 for(const id of turn.steers.splice(0))reply(context,id,outcome)
}

export function steeringBridgeMiddleware(agent:string,{cancelGraceMs=5000,batchSettleMs=75}:SteeringBridgeOptions={}):AcpMiddleware{
 if(agent.trim().toLowerCase()==='omp')return {}
 const fallback=process.env.TERN_ORCH_STEERING_BRIDGE!=='0'
 const turns=new Map<string,Turn>()
 let enabled=false

 function cancelAtBoundary(context:AcpMiddlewareContext,sessionId:string,turn:Turn){
  if(turn.phase!=='running'||turn.activeTools.size||!turn.steers.length)return
  clearTimers(turn)
  turn.bridgeCancelled=true
  turn.phase='cancelling'
  turn.graceTimer=setTimeout(()=>{
   if(turn.phase!=='cancelling'||turns.get(sessionId)!==turn)return
   turn.phase='timedOut'
   settle(context,turn,'failed')
  },cancelGraceMs)
  context.sendToAgent({jsonrpc:'2.0',method:'session/cancel',params:{sessionId}})
 }

 return {
  onInitializeResult(result){
   enabled=false
   if(supportsTernSteering(result))return
   const caps=result.agentCapabilities
   const native=caps?._meta?.steering?.supported===true||caps?.steering===true||caps?.steering?.supported===true
   enabled=fallback&&!native
   if(native||enabled)return {...result,_meta:{...result._meta,steering:{...result._meta?.steering,supported:true}}}
  },
  onClientRequest({id,method,params},context){
   const sessionId=params?.sessionId
   if(!enabled||typeof sessionId!=='string'||!sessionId)return
   const turn=turns.get(sessionId)
   if(method==='session/prompt'){
    if(turn)settle(context,turn,'failed')
    turns.set(sessionId,{id,activeTools:new Set(),bridgeCancelled:false,steers:[],phase:'running'})
    return
   }
   if(method!=='_session/steering')return
   if(!turn)reply(context,id,'promptRequired')
   else if(turn.phase==='stopped')reply(context,id,'injected')
   else if(turn.phase==='timedOut')reply(context,id,'failed')
   else{
    turn.steers.push(id)
    if(!turn.settleTimer)cancelAtBoundary(context,sessionId,turn)
   }
   return null
  },
  onAgentNotification({method,params},context){
   if(!enabled||method!=='session/update')return
   const turn=turns.get(params?.sessionId),update=params?.update
   if(turn?.phase!=='running'||!update)return
   const {sessionUpdate,toolCallId,status,rawOutput}=update
   if(turn.settleTimer&&(sessionUpdate==='agent_message_chunk'||sessionUpdate==='agent_thought_chunk')){
    return cancelAtBoundary(context,params.sessionId,turn)
   }
   if(sessionUpdate!=='tool_call'&&sessionUpdate!=='tool_call_update')return
   if(typeof toolCallId!=='string'||!toolCallId)return
   if(terminal.has(status)||Number.isInteger(rawOutput?.exitCode)||Number.isInteger(rawOutput?.exit_code)){
    if(!turn.activeTools.delete(toolCallId)||turn.activeTools.size||!turn.steers.length)return
    if(batchSettleMs>0)turn.settleTimer=setTimeout(()=>cancelAtBoundary(context,params.sessionId,turn),batchSettleMs)
    else cancelAtBoundary(context,params.sessionId,turn)
   }else if(active.has(status)||sessionUpdate==='tool_call'&&status==null){
    if(turn.settleTimer)clearTimers(turn)
    turn.activeTools.add(toolCallId)
   }
  },
  onCancel({method,params},context){
   if(!enabled||context.cancelDirection!=='toAgent'||method!=='session/cancel')return
   const turn=turns.get(params?.sessionId)
   if(!turn)return
   const alreadyCancelled=turn.phase==='cancelling'||turn.phase==='stopped'
   turn.bridgeCancelled=false
   turn.phase='stopped'
   // Tern 0.9.53 replays failed steering and JSON-RPC errors as fresh prompts even after Esc.
   settle(context,turn,'injected')
   if(alreadyCancelled)return null
  },
  onAgentResponse(message,{request}){
   if(!enabled||request?.method!=='session/prompt'||!request.sessionId)return
   const turn=turns.get(request.sessionId)
   if(!turn||turn.id!==request.id)return
   clearTimers(turn)
   if(turn.phase==='stopped')return
   turn.phase='settling'
   if(!turn.bridgeCancelled)return
   if(message.result?.stopReason==='cancelled'||message.result?.stopReason==='canceled'){
    return {...message,result:{...message.result,stopReason:'end_turn'}}
   }
   if(message.error?.code===-32800)return {jsonrpc:'2.0',id:message.id,result:{stopReason:'end_turn'}}
  },
  onAgentResponseForwarded({id,method,sessionId},context){
   if(!enabled||method!=='session/prompt'||!sessionId)return
   const turn=turns.get(sessionId)
   if(!turn||turn.id!==id)return
   turns.delete(sessionId)
   settle(context,turn,'promptRequired')
  },
  onClose(){
   enabled=false
   for(const turn of turns.values())clearTimers(turn)
   turns.clear()
  },
 }
}
