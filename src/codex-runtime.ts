import {AcpClient} from './acp-client'
import {resolveAgent} from './agent-registry'
import type {DispatchRecord,PermissionMode,ToolUpdate,WorkerRecord} from './types'
import {now} from './types'

export interface RuntimeHooks{
 tool(workerId:string,e:Omit<ToolUpdate,'workerId'>):void
 output(workerId:string,dispatchId:string,kind:'message'|'thought',text:string):void
 usage(workerId:string,u:{tokens?:number;contextPct?:number}):void
 sessionReady?(workerId:string,x:{acpSessionId?:string;executedModel?:string;executedEffort?:string}):void
 promptDone(worker:WorkerRecord,dispatch:DispatchRecord,output:string):void
 error(worker:WorkerRecord,dispatch:DispatchRecord,error:string):void
 permission(worker:WorkerRecord,dispatch:DispatchRecord,request:any):Promise<any>
}
export interface RuntimeStartOptions{brokerJsonPath:string;cliPath:string;bunExe:string;settingsPath?:string;codexAcpPath?:string;command?:string[]}
function fullAccess(mode:PermissionMode){return mode==='full-access'||mode==='agent-full-access'}
function modeCandidates(mode:PermissionMode,agent:string){
 if(fullAccess(mode)){
  if(agent==='codex')return ['agent-full-access','full-access','bypassPermissions','approveAll']
  if(agent==='claude')return ['bypassPermissions','full-access','agent-full-access','approveAll']
  return ['full-access','bypassPermissions','agent-full-access','approveAll']
 }
 if(mode==='read-only')return agent==='claude'?['plan','read-only']:['read-only','plan']
 if(agent==='codex')return ['agent','auto']
 return mode==='auto'?['auto','agent','default']:['agent','default','auto']
}
export function mapMode(mode:PermissionMode='full-access',agent='codex'){return modeCandidates(mode,agent.toLowerCase())[0]}

export function permissionOptions(request:any){
 const options: {id:string;name?:string;kind?:string}[]=[]
 for(const option of request.params?.options??[]){
  const id=option.optionId??option.id
  if(typeof id==='string'&&id)options.push({id,name:option.name,kind:option.kind})
 }
 return options
}
export function isAllowOption(option:ReturnType<typeof permissionOptions>[number]){
 return ['allow_once','allow_session','allow_always'].includes(option.kind??option.id)
}
export function permissionResult(optionId?:string){
 return optionId?{outcome:{outcome:'selected',optionId}}:{outcome:{outcome:'cancelled'}}
}

function isOrchestrationTool(title:string,params:any){
 const toolCall=params?.toolCall
 const input=toolCall?.rawInput
 const server=toolCall?.serverName??params?.serverName??input?.serverName??input?.server
 const tool=toolCall?.toolName??toolCall?.name??params?.toolName??input?.toolName??input?.tool
 if(typeof server==='string')return /^tern-orchestration$/i.test(server)
 const orchestrationTool=/^(?:(?:tern-orchestration:\s*|mcp__tern[-_]orchestration__)?(?:report_done|ask_coordinator|report_progress)|tern-orchestration)$/i
 if(typeof tool==='string'&&/^mcp__/i.test(tool))return orchestrationTool.test(tool)
 return orchestrationTool.test(title.trim()) || (typeof tool==='string'&&orchestrationTool.test(tool))
}

function outputText(value:any):string{
 if(value==null)return ''
 if(typeof value==='string')return value
 if(Array.isArray(value))return value.map(outputText).filter(Boolean).join('\n')
 if(typeof value.text==='string')return value.text
 if(value.content!=null)return outputText(value.content)
 if(typeof value.stdout==='string'||typeof value.stderr==='string')return [value.stdout,value.stderr].filter(Boolean).join('\n')
 return JSON.stringify(value)
}

export class AcpWorkerRuntime{
 client?:AcpClient; sessionId?:string; output=''; executing=false
 private toolTitles=new Map<string,string>()
 private lastToolTitle=''
 constructor(public worker:WorkerRecord,private hooks:RuntimeHooks,private opts:RuntimeStartOptions){}
 async start(dispatch:DispatchRecord,prompt:string){
  this.currentDispatch=dispatch.id
  this.toolTitles.clear()
  this.lastToolTitle=''
  this.executing=true; this.output=''
  try{
   if(!this.client)await this.open()
   const pr=await this.client!.request('session/prompt',{sessionId:this.sessionId,prompt:[{type:'text',text:prompt}]})
   if(pr?.usage)this.hooks.usage(this.worker.id,{tokens:pr.usage.totalTokens??pr.usage.total_tokens,contextPct:pr.usage.contextPct})
   this.hooks.promptDone({...this.worker,acpSessionId:this.sessionId},dispatch,this.output)
  }catch(e){if(!this.sessionId){await this.client?.stop();this.client=undefined}this.hooks.error({...this.worker,acpSessionId:this.sessionId},dispatch,e instanceof Error?e.message:String(e))}
  this.executing=false
 }
 private async open(){
  const agent=(this.worker.agent||'codex').toLowerCase()
  const override=this.opts.command??(agent==='codex'&&this.opts.codexAcpPath
   ?[Bun.which('node')??process.execPath,this.opts.codexAcpPath]:undefined)
  const spec=override?undefined:resolveAgent(agent,{settingsPath:this.opts.settingsPath})
  const cmd=spec?[spec.command,...spec.args]:override!
  const env:Record<string,string>={
   ...spec?.env,
   TERN_ORCH_BROKER:this.opts.brokerJsonPath,
   TERN_ORCH_WORKER_ID:this.worker.id,
   TERN_ORCH_DISPATCH_ID:this.currentDispatch,
   TERN_ORCH_TSP_WRAPPED:'1',
  }
  if(agent==='codex'&&this.worker.effort)env.CODEX_CONFIG=JSON.stringify({model_reasoning_effort:this.worker.effort})
  this.client=new AcpClient(cmd,this.worker.cwd,env)
  this.client.on('notification',m=>this.notification(m))
  this.client.on('request',m=>this.request(m))
  await this.client.request('initialize',{protocolVersion:1,clientCapabilities:{},clientInfo:{name:'tern-orchestration',version:'0.1.0'}})
  const mcp={name:'tern-orchestration',command:this.opts.bunExe,args:['run',this.opts.cliPath,'mcp'],env:[{name:'TERN_ORCH_BROKER',value:this.opts.brokerJsonPath},{name:'TERN_ORCH_WORKER_ID',value:this.worker.id},{name:'TERN_ORCH_DISPATCH_ID',value:this.currentDispatch||''}]}
  const res=await this.client.request('session/new',{cwd:this.worker.cwd,mcpServers:[mcp]})
  this.sessionId=res.sessionId??res.id
  if(!this.sessionId)throw new Error(`ACP agent ${agent} did not return a session ID`)
  const configValue=(opts:any,id:string)=>(opts??[]).find?.((x:any)=>x.id===id)?.currentValue??(opts??[]).find?.((x:any)=>x.id===id)?.value
  let executedModel=res.models?.currentModelId??res.currentModelId??configValue(res.configOptions,'model'),executedEffort=configValue(res.configOptions,'reasoning_effort')
  try{if(this.worker.model){const r=await this.client.request('session/set_model',{sessionId:this.sessionId,modelId:this.worker.model});executedModel=r?.models?.currentModelId??r?.currentModelId??r?.modelId??executedModel}}catch{}
  try{if(this.worker.model){const r=await this.client.request('session/set_config_option',{sessionId:this.sessionId,configId:'model',value:this.worker.model});executedModel=configValue(r?.configOptions,'model')??executedModel}}catch{}
  try{if(this.worker.effort){const r=await this.client.request('session/set_config_option',{sessionId:this.sessionId,configId:'reasoning_effort',value:this.worker.effort});executedEffort=configValue(r?.configOptions,'reasoning_effort')??executedEffort}}catch{}
  this.hooks.sessionReady?.(this.worker.id,{acpSessionId:this.sessionId,executedModel,executedEffort})
  const available=res.modes?.availableModes?.map((mode:{id:string})=>mode.id) as string[]|undefined
  for(const modeId of modeCandidates(this.worker.mode,agent)){
   if(available&&!available.includes(modeId))continue
   try{await this.client.request('session/set_mode',{sessionId:this.sessionId,modeId});break}catch{}
  }
 }
 private notification(m:any){
  const u=m.params?.update??m.params??{}
  const typ=u.sessionUpdate??u.type??u.update??u.kind
  if(typ==='agent_message_chunk'||typ==='agent_thought_chunk'){
   const text=typeof u.content==='string'?u.content:(u.content?.text??u.text??''); if(typ==='agent_message_chunk')this.output+=text; if(text)this.hooks.output(this.worker.id,u.dispatchId??this.currentDispatch,typ==='agent_message_chunk'?'message':'thought',text)
  }else if(typ==='tool_call'||typ==='tool_call_update'){
   const title=[u.title,u.name,u.tool].find((value):value is string=>typeof value==='string'&&value.trim()!=='')
   if(title){
    if(u.toolCallId)this.toolTitles.set(u.toolCallId,title)
    this.lastToolTitle=title
   }
   const path=u.rawInput?.file_path??u.rawInput?.path??u.path
   const source=u.rawInput?.command??u.rawInput?.cmd??path??u.locations?.[0]?.path??u.target
   const target=(Array.isArray(source)?source.join(' '):typeof source==='string'?source:'').replace(/\s+/g,' ').trim().slice(0,180)
   const output=(outputText(u.rawOutput)||outputText(u.content)).slice(0,2000).replace(/[\uD800-\uDBFF]$/,'')
   const state=u.status==='failed'?'err':u.status==='completed'?'ok':u.status||typ==='tool_call'?'run':undefined
   this.hooks.tool(this.worker.id,{dispatchId:this.currentDispatch,toolCallId:u.toolCallId,
    label:title??(typ==='tool_call_update'?'':'tool'),state,t0:u.t0??now(),
    t1:u.t1??(state==='ok'||state==='err'?now():undefined),target:target||undefined,
    files:u.locations?.map((l:any)=>l.path).filter(Boolean)??u.files??(path?[path]:undefined),output:output||undefined})
  }else if(typ==='usage_update')this.hooks.usage(this.worker.id,{tokens:u.used??u.tokens??u.total_tokens,contextPct:u.size&&u.used?u.used/u.size*100:(u.contextPct??u.context_percent)})
 }
 currentDispatch=''
 private async request(m:any){
  if(m.method==='session/request_permission'){
   const toolCall=m.params?.toolCall
   const toolCallId=toolCall?.toolCallId??m.params?.toolCallId
   const correlatedTitle=toolCall?.title||(toolCallId?this.toolTitles.get(toolCallId):undefined)
   const title=correlatedTitle??this.lastToolTitle
   const result=fullAccess(this.worker.mode)||isOrchestrationTool(correlatedTitle??'',m.params)
    ?permissionResult(permissionOptions(m).find(isAllowOption)?.id)
    :await this.hooks.permission(this.worker,{id:this.currentDispatch}as DispatchRecord,
     !toolCall?.title&&title?{...m,params:{...m.params,toolCall:{...toolCall,title}}}:m)
   await this.client!.respond(m.id,result)
  }else await this.client!.respond(m.id,{})
 }
 async cancel(){if(this.sessionId)this.client?.send({jsonrpc:'2.0',method:'session/cancel',params:{sessionId:this.sessionId}})}
 async stop(){await this.cancel();await this.client?.stop()}
}

export class CodexRuntime extends AcpWorkerRuntime{}
