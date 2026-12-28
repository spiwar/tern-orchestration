import {expect,test} from 'bun:test'
import {AcpGateway,type AcpMiddleware} from '../src/acp-gateway'
import {isOrchestrationMcpCall,isRemoteOrchestrationMcpCall,orchMcpAutoApproveMiddleware,orchestrationToolNames,selectLeastPrivilegedAllow} from '../src/orch-mcp-approve'
import {providerProfile} from '../src/provider-profiles'

const options=[{kind:'allow_always',optionId:'forever'},{kind:'allow_session',id:'session'},{kind:'allow_once',optionId:'once'}]
const autoApproveDenied=['list_hosts','remote_exec','remote_job','remote_transfer']
const request=(toolCall:object,sessionId='s')=>({jsonrpc:'2.0',method:'session/request_permission',id:7,params:{sessionId,toolCall,options}})
function harness(...middleware:AcpMiddleware[]){
 const agent:any[]=[],client:any[]=[]
 const gateway=new AcpGateway({middleware,sendToAgent:value=>agent.push(value),sendToClient:value=>client.push(value)})
 const send=(message:object)=>gateway.fromAgent(JSON.stringify(message))
 const update=(fields:object,sessionId='s')=>send({method:'session/update',params:{sessionId,update:{sessionUpdate:'tool_call',toolCallId:'a',...fields}}})
 return {agent,client,gateway,send,update}
}

test('all orchestration tools require an explicit orchestration identity across providers',()=>{
 for(const name of ['render_widget','annotate_chat'])expect(isOrchestrationMcpCall('tern-orchestration: '+name,{})).toBe(true)
 for(const name of orchestrationToolNames.filter(name=>!autoApproveDenied.includes(name))){
  for(const title of ['mcp__tern-orchestration__'+name,'mcp__tern_orchestration__'+name,'tern-orchestration: '+name,'tern-orchestration/'+name,'Calling '+name+' from tern-orchestration']){
   expect(isOrchestrationMcpCall(title,{},providerProfile('copilot'))).toBe(true)
   expect(isOrchestrationMcpCall('',{toolCall:{_meta:{claudeCode:{toolName:title}}}})).toBe(true)
  }
  expect(isOrchestrationMcpCall(name,{toolCall:{name}})).toBe(false)
 }
 expect(isOrchestrationMcpCall('tern-orchestration: other',{})).toBe(false)
 expect(isOrchestrationMcpCall('',{_meta:{mcp:{server_name:'TERN-ORCHESTRATION',tool_name:'future_tool'}}})).toBe(true)
 expect(isOrchestrationMcpCall('MCP Tool send_to_worker',{_meta:{mcp:{server_name:'tern-orchestration'}}})).toBe(true)
})

test('remote tools and unknown server-only calls never auto-approve across cached, sparse, case and provider qualified identities',()=>{
 const variants=(name:string)=>[name,name.toUpperCase(),name.replace(/(^|_)([a-z])/g,(_,prefix,letter)=>prefix+letter.toUpperCase())]
 for(const name of autoApproveDenied)for(const tool of variants(name)){
  for(const title of ['mcp__tern-orchestration__'+tool,'mcp__tern_orchestration__'+tool,'tern-orchestration: '+tool,'tern-orchestration/'+tool,'Calling '+tool+' from tern-orchestration','MCP Tool '+tool]){
   for(const profile of [undefined,providerProfile('copilot'),providerProfile('devin')])expect(isOrchestrationMcpCall(title,{},profile)).toBe(false)
   expect(isOrchestrationMcpCall('',{toolCall:{_meta:{claudeCode:{toolName:title}}}})).toBe(false)
   expect(isOrchestrationMcpCall('',{toolCall:{_meta:{mcp:{server_name:'tern-orchestration',tool_name:tool}}}})).toBe(false)
   expect(isOrchestrationMcpCall(title,{_meta:{mcp:{server_name:'TERN-ORCHESTRATION'}}})).toBe(false)
   expect(isOrchestrationMcpCall('',{toolCall:{rawInput:{ServerName:'tern-orchestration',ToolName:tool}}})).toBe(false)
   expect(isOrchestrationMcpCall('',{toolCall:{toolCallId:'a'}},providerProfile('copilot'),{title:'tern-orchestration: '+tool})).toBe(false)
   expect(isOrchestrationMcpCall('',{toolCall:{toolCallId:'a'}},providerProfile('copilot'),{rawInput:{ServerName:'tern-orchestration',ToolName:tool}})).toBe(false)
   expect(isOrchestrationMcpCall('',{toolCall:{toolCallId:'a'},_meta:{mcp:{server_name:'tern-orchestration'}}},providerProfile('copilot'),{toolName:tool})).toBe(false)
  }
 }
 expect(isOrchestrationMcpCall('',{_meta:{mcp:{server_name:'tern-orchestration'}}})).toBe(false)
 expect(isOrchestrationMcpCall('tern-orchestration: future_tool',{_meta:{mcp:{server_name:'tern-orchestration'}}})).toBe(false)
 expect(isOrchestrationMcpCall('send_to_worker',{_meta:{mcp:{server_name:'tern-orchestration'}}})).toBe(true)
 for(const name of autoApproveDenied)for(const tool of variants(name)){
  expect(isRemoteOrchestrationMcpCall('mcp__tern-orchestration__'+tool,{})).toBe(true)
  expect(isRemoteOrchestrationMcpCall('',{toolCall:{rawInput:{ServerName:'tern-orchestration',ToolName:tool}}})).toBe(true)
  expect(isRemoteOrchestrationMcpCall('',{toolCall:{toolCallId:'a'}},{rawInput:{ServerName:'tern-orchestration',ToolName:tool}})).toBe(true)
  expect(isRemoteOrchestrationMcpCall(tool,{_meta:{mcp:{server_name:'tern-orchestration'}}})).toBe(true)
 }
 expect(isRemoteOrchestrationMcpCall('github: remote_exec',{})).toBe(false)
 expect(isRemoteOrchestrationMcpCall('',{toolCall:{rawInput:{ServerName:'github',ToolName:'remote_exec'}}})).toBe(false)
 expect(isRemoteOrchestrationMcpCall('tern-orchestration: send_to_worker',{})).toBe(false)
})

test('remote tool permissions remain pending in the auto-approval middleware',async()=>{
 const h=harness(orchMcpAutoApproveMiddleware('copilot'))
 await h.update({rawInput:{ServerName:'tern-orchestration',ToolName:'REMOTE_EXEC'}})
 h.client.length=0
 h.agent.length=0
 const sparse=request({toolCallId:'a'})
 await h.send(sparse)
 expect(h.agent).toEqual([])
 expect(h.client).toEqual([JSON.stringify(sparse)])
 const explicit={...request({title:'mcp__tern-orchestration__list_hosts'}),id:8}
 await h.send(explicit)
 expect(h.agent).toEqual([])
 expect(h.client.at(-1)).toBe(JSON.stringify(explicit))
 h.gateway.close()
})

test('Agy permissions reply only to the agent and use the least privileged option',async()=>{
 const h=harness(orchMcpAutoApproveMiddleware('agy'))
 await h.send(request({title:'MCP Tool send_to_worker',kind:'execute',rawInput:{ServerName:'tern-orchestration',ToolName:'send_to_worker',Arguments:{}}}))
 expect(h.agent).toEqual([{jsonrpc:'2.0',id:7,result:{outcome:{outcome:'selected',optionId:'once'}}}])
 expect(h.client).toEqual([])
 expect(h.gateway.router.pending.toClient.size).toBe(0)
 expect(selectLeastPrivilegedAllow({options:options.slice(0,2)})).toBe('session')
 expect(selectLeastPrivilegedAllow({options:[options[0]]})).toBe('forever')
 expect(selectLeastPrivilegedAllow({options:[{id:'allow_session'},{optionId:'allow_once'}]})).toBe('allow_once')
 expect(selectLeastPrivilegedAllow({options:[{kind:'reject_once',id:'allow_once'},null]})).toBeUndefined()
 const denied=request({serverName:'tern-orchestration'})
 denied.params.options=[]
 await h.send(denied)
 expect(h.client).toEqual([JSON.stringify(denied)])
})

test('foreign servers, arguments and non-MCP primitives never qualify by title',()=>{
 const title='tern-orchestration: report_done'
 for(const kind of ['execute','edit','read','move','delete','search','fetch']){
  expect(isOrchestrationMcpCall(title,{toolCall:{kind,rawInput:{command:title}}})).toBe(false)
  expect(isOrchestrationMcpCall(title,{},undefined,{kind})).toBe(false)
 }
 for(const toolCall of [{serverName:'github'},{rawInput:{server:'github',tool:'report_done'}},{rawInput:{ServerName:'github',ToolName:'report_done'}},{_meta:{mcp:{ServerName:'other'}}},{name:'mcp__github__report_done'}])
  expect(isOrchestrationMcpCall(title,{toolCall},undefined,{server:'tern-orchestration'})).toBe(false)
 expect(isOrchestrationMcpCall('Bash',{toolCall:{kind:'execute',rawInput:{command:'rm -rf /',server:'tern-orchestration'}}})).toBe(false)
 expect(isOrchestrationMcpCall('tern-orchestration: delegate_task',{toolCall:{rawInput:{name:'ui/fix',task:'fix bug'}}})).toBe(true)
 expect(isOrchestrationMcpCall('Bash',{toolCall:{rawInput:{command:title,Arguments:{ServerName:'tern-orchestration'}}}})).toBe(false)
 expect(isOrchestrationMcpCall('echo '+title,{})).toBe(false)
 for(const foreign of ['Calling report_done from github','github: report_done','github/report_done']){
  expect(isOrchestrationMcpCall(foreign,{toolCall:{rawInput:{name:'mcp__tern-orchestration__report_done'}}})).toBe(false)
 }
 expect(isOrchestrationMcpCall(title+'; echo next',{})).toBe(false)
})

test('sparse permissions correlate per session, survive partial updates and expire on completion or eviction',async()=>{
 const h=harness(orchMcpAutoApproveMiddleware('agy'))
 const sparse=request({toolCallId:'a'})
 for(const status of ['completed','failed','cancelled']){
  await h.update({rawInput:{ServerName:'tern-orchestration',ToolName:'send_to_worker'}})
  await h.update({sessionUpdate:'tool_call_update',status:'in_progress',rawInput:{Arguments:{}}})
  await h.send(request({toolCallId:'a'},'other'))
  expect(h.client.at(-1)).toBe(JSON.stringify(request({toolCallId:'a'},'other')))
  await h.send(sparse)
  expect(h.agent.pop()?.result.outcome.optionId).toBe('once')
  await h.update({sessionUpdate:'tool_call_update',status})
  await h.send(sparse)
  expect(h.client.at(-1)).toBe(JSON.stringify(sparse))
 }
 await h.update({title:'tern-orchestration: delegate_task'})
 for(let i=0;i<256;i++)await h.update({toolCallId:String(i)})
 await h.send(sparse)
 expect(h.agent).toEqual([])
 h.gateway.close()
})

test('MCP approval respects both opt-outs',async()=>{
 const before=process.env.TERN_ORCH_AUTO_APPROVE_MCP
 try{
  const disabled=orchMcpAutoApproveMiddleware('claude',{enabled:false})
  process.env.TERN_ORCH_AUTO_APPROVE_MCP='0'
  const h=harness(disabled,orchMcpAutoApproveMiddleware('claude'))
  const message=request({name:'mcp__tern-orchestration__render_widget'})
  await h.send(message)
  expect(h.client).toEqual([JSON.stringify(message)])
  expect(h.agent).toEqual([])
 }finally{
  if(before===undefined)delete process.env.TERN_ORCH_AUTO_APPROVE_MCP
  else process.env.TERN_ORCH_AUTO_APPROVE_MCP=before
 }
})

test('agent request hooks drop, transform and fail open with original bytes and correct pending IDs',async()=>{
 for(const asyncHook of [true,false]){
  const raw=Buffer.from('  '+JSON.stringify(request({})))
  for(const result of [null,false] as const){
   const h=harness({onAgentRequest:()=>asyncHook?Promise.resolve(result):result})
   await h.gateway.fromAgent(raw)
   expect(h.client).toEqual([])
   expect(h.gateway.router.pending.toClient.size).toBe(0)
  }
  const replacement={...request({}),id:'changed'}
  const transform:AcpMiddleware={onAgentRequest:()=>asyncHook?Promise.resolve(replacement):replacement}
  const h=harness(transform)
  await h.gateway.fromAgent(raw)
  expect(h.client).toEqual([replacement])
  expect(h.gateway.router.get('toClient','changed')?.message).toEqual(replacement)
  expect(h.gateway.router.get('toClient',7)).toBeUndefined()
  const fail=()=>{throw Error('hook failed')}
  const failed=harness(transform,{onAgentRequest:asyncHook?async()=>fail():fail})
  await failed.gateway.fromAgent(raw)
  expect(failed.client[0]).toBe(raw)
  expect(failed.gateway.router.get('toClient',7)?.message).toEqual(request({}))
  expect(failed.gateway.router.pending.toClient.size).toBe(1)
 }
})
