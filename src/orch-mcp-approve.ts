import type {AcpMessage,AcpMiddleware} from './acp-gateway'
import {toolsFor} from './mcp-server'
import {providerProfile,type ProviderProfile} from './provider-profiles'

export const orchestrationToolNames=[...new Set(['coordinator','worker'].flatMap(role=>toolsFor(role).map(tool=>tool.name)))]
const knownTools=new Set(orchestrationToolNames)
const mcpName=/^mcp__tern[-_]orchestration__(\w+)$/i
const qualifiedName=/^([\w.-]+)[:/]\s*([\w.-]+)$/
const calling=/^Calling ([\w.-]+) from ([\w.-]+)$/i
const primitive=/^(?:execute|edit|delete|move|read|search|fetch)$/i
const serverKeys=['ServerName','serverName','server_name','server']
const toolKeys=['ToolName','toolName','tool_name','tool','name']
const inputPairs:[string,string][]=[['ServerName','ToolName'],['serverName','toolName'],['server_name','tool_name'],['server','tool']]

function inputWrapper(input:any):{server:string;tool:string}|undefined{
 if(!input||typeof input!=='object')return
 for(const [serverKey,toolKey] of inputPairs){
  if(typeof input[serverKey]==='string'&&typeof input[toolKey]==='string')return {server:input[serverKey],tool:input[toolKey]}
 }
}

export function isOrchestrationMcpCall(title:string,params:any,profile?:ProviderProfile,cachedToolCall?:any):boolean{
 const call=params?.toolCall
 const metaSources=[call,cachedToolCall,params]
 const identities=metaSources.flatMap(source=>[source,source?._meta,source?._meta?.mcp,source?._meta?.claudeCode]).filter(Boolean)
 const wrappers=[call?.rawInput,cachedToolCall?.rawInput].map(inputWrapper).filter(Boolean) as {server:string;tool:string}[]
 const servers=[...identities.flatMap(source=>serverKeys.map(key=>source[key])).filter(value=>typeof value==='string'),...wrappers.map(wrapper=>wrapper.server)]
 if(servers.some(server=>!/^tern-orchestration$/i.test(server)))return false
 if(!servers.length&&metaSources.some(source=>primitive.test(source?.kind)))return false
 const names=[...identities.flatMap(source=>toolKeys.map(key=>source[key])),...wrappers.map(wrapper=>wrapper.tool)]
 const labels=[title,call?.title,cachedToolCall?.title,params?.title,...names].filter(value=>typeof value==='string').map(value=>value.trim())
 let matched=servers.length>0
 for(const label of labels){
  const mcp=mcpName.exec(label)
  if(!mcp&&/^mcp__/i.test(label))return false
  const qualified=qualifiedName.exec(label),copilot=calling.exec(label)
  const server=qualified?.[1]??copilot?.[2]
  if(server&&server.toLowerCase()!=='tern-orchestration')return false
  const tool=mcp?.[1]??qualified?.[2]??copilot?.[1]
  if(tool&&knownTools.has(tool.toLowerCase())||profile?.orchestrationToolMatcher?.test(label))matched=true
 }
 return matched
}

export function selectLeastPrivilegedAllow(params:any):string|undefined{
 if(!Array.isArray(params?.options))return
 for(const kind of ['allow_once','allow_session','allow_always']){
  for(const option of params.options){
   const id=option?.optionId??option?.id
   if(typeof id==='string'&&id&&(option.kind??id)===kind)return id
  }
 }
}

const identityKeys=['title','kind',...serverKeys,...toolKeys]
function mergeIdentity(target:AcpMessage,source:AcpMessage,level:'call'|'input'|'meta'|'fields'='call'){
 for(const field of identityKeys)if(typeof source[field]==='string')target[field]=source[field]
 if(level==='call'&&source.rawInput)mergeIdentity(target.rawInput??={},source.rawInput,'input')
 if((level==='call'||level==='input')&&source._meta)mergeIdentity(target._meta??={},source._meta,'meta')
 if(level==='meta')for(const key of ['mcp','claudeCode'])if(source[key])mergeIdentity(target[key]??={},source[key],'fields')
}
export class RecentToolCalls{
 private readonly calls=new Map<string,AcpMessage>()
 private key(sessionId:string,toolCallId:string){return JSON.stringify([sessionId,toolCallId])}
 observe(sessionId:string,update:AcpMessage){
  if(!update?.toolCallId||!['tool_call','tool_call_update'].includes(update.sessionUpdate))return
  const key=this.key(sessionId,update.toolCallId)
  const call=update.sessionUpdate==='tool_call_update'?this.calls.get(key)??{}:{}
  this.calls.delete(key)
  if(/^(completed|failed|cancelled|canceled|error)$/.test(update.status))return
  mergeIdentity(call,update)
  this.calls.set(key,call)
  if(this.calls.size>256)this.calls.delete(this.calls.keys().next().value!)
 }
 get(sessionId:string,toolCallId:string){return this.calls.get(this.key(sessionId,toolCallId))}
 clear(){this.calls.clear()}
}

export function orchMcpAutoApproveMiddleware(agent:string,opts?:{enabled?:boolean}):AcpMiddleware{
 if(opts?.enabled===false||process.env.TERN_ORCH_AUTO_APPROVE_MCP==='0')return {}
 const profile=providerProfile(agent)
 const recent=new RecentToolCalls()
 return {
  onAgentNotification({method,params}){
   if(method==='session/update'&&params?.sessionId)recent.observe(params.sessionId,params.update)
  },
  onAgentRequest({method,id,params},context){
   if(method!=='session/request_permission')return
   const call=params?.toolCall
   const cached=recent.get(params?.sessionId,call?.toolCallId??params?.toolCallId)
   if(!isOrchestrationMcpCall(call?.title??'',params,profile,cached))return
   const optionId=selectLeastPrivilegedAllow(params)
   if(!optionId)return
   context.sendToAgent({jsonrpc:'2.0',id,result:{outcome:{outcome:'selected',optionId}}})
   return null
  },
  onClose(){recent.clear()},
 }
}
