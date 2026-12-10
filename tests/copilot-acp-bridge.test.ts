import {expect,test} from 'bun:test'
import {fileURLToPath} from 'node:url'
import {AcpClient} from '../src/acp-client'
import {transformCopilotNotification,transformCopilotResponse,translateCopilotModeRequest} from '../src/copilot-acp-bridge'

const agent='https://agentclientprotocol.com/protocol/session-modes#agent'
const plan='https://agentclientprotocol.com/protocol/session-modes#plan'
const autopilot='https://agentclientprotocol.com/protocol/session-modes#autopilot'
const realModes=[{id:agent,name:'Agent'},{id:plan,name:'Plan'},{id:autopilot,name:'Autopilot'}]
const model={id:'model',category:'model',currentValue:'original',options:[{value:'original'}]}
const permission=(value:string)=>({id:'allow_all',category:'permissions',currentValue:value,options:['off','auto','on'].map(value=>({value}))})
const config=(value='off')=>({
 modes:{currentModeId:agent,availableModes:realModes},
 configOptions:[{id:'mode',category:'mode',currentValue:agent,options:realModes.map(({id,name})=>({value:id,name}))},model,permission(value)],
})
const choices=[{id:'copilot:ask',name:'Ask for approval'},{id:'copilot:auto',name:'Auto'},{id:'copilot:full-access',name:'Full access'}]
const notification=(update:object)=>({jsonrpc:'2.0',method:'session/update',params:{sessionId:'test-session',update}})

test('session/new and session/load expose the same three approval choices and preserve the model option',()=>{
 for(const [response,id] of [[{sessionId:'test-session',...config()},'copilot:ask'],[config('auto'),'copilot:auto'],[config('on'),'copilot:full-access']] as const){
  const {result}=transformCopilotResponse(response)
  expect(result.modes).toMatchObject({currentModeId:id,availableModes:choices})
  expect(result.modes.availableModes).toHaveLength(3)
  expect(result.configOptions).toEqual([
   expect.objectContaining({id:'mode',currentValue:id,options:choices.map(({id,name})=>({value:id,name}))}),model,
  ])
 }
})

test('ACP notifications merge partial options and report the unified approval choice',()=>{
 const {state}=transformCopilotResponse(config())
 const result=transformCopilotNotification(notification({sessionUpdate:'config_option_update',configOptions:[{id:'allow_all',currentValue:'auto'}]}),state)
 expect(result.message.params.update.configOptions[0]).toMatchObject({id:'mode',currentValue:'copilot:auto'})
 expect(result.message.params.update.configOptions[1]).toEqual(model)
 const mode=transformCopilotNotification(notification({sessionUpdate:'current_mode_update',currentModeId:agent}),result.state)
 expect(mode.message.params.update.currentModeId).toBe('copilot:auto')
 const chunk=notification({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'A message'}})
 expect(transformCopilotNotification(chunk,state).message).toBe(chunk)
})

test('unsupported Copilot sessions and ordinary requests pass through untouched',()=>{
 const response=config()
 for(const options of [response.configOptions.slice(0,-1),[...response.configOptions.slice(0,-1),{...permission('off'),options:[{value:'off'},{value:'on'}]}]]){
  const raw={...response,configOptions:options}
  const {state,result}=transformCopilotResponse(raw)
  expect(result).toBe(raw)
  const update=notification({sessionUpdate:'current_mode_update',currentModeId:plan})
  expect(transformCopilotNotification(update,state).message).toBe(update)
  expect(translateCopilotModeRequest({method:'session/set_mode',params:{sessionId:'test-session',modeId:'copilot:ask'}},state)).toBeUndefined()
 }
 const {state}=transformCopilotResponse(response)
 expect(translateCopilotModeRequest({method:'session/set_config_option',params:{sessionId:'test-session',configId:'model',value:'other'}},state)).toBeUndefined()
})

test.each([['copilot:ask','off'],['copilot:auto','auto'],['copilot:full-access','on']])('%s keeps Agent mode and selects %s', (value,permission)=>{
 const sessionId='test-session',response=config()
 for(const message of [
  {method:'session/set_mode',params:{sessionId,modeId:value}},
  {method:'session/set_config_option',params:{sessionId,configId:'mode',value}},
 ]){
  expect(translateCopilotModeRequest(message,transformCopilotResponse(response).state)).toEqual([
   {method:'session/set_config_option',params:{sessionId,configId:'mode',value:agent}},
   {method:'session/set_config_option',params:{sessionId,configId:'allow_all',value:permission}},
  ])
  expect(translateCopilotModeRequest(message,transformCopilotResponse({...response,configOptions:response.configOptions.slice(1)}).state)?.[0])
   .toEqual({method:'session/set_mode',params:{sessionId,modeId:agent}})
 }
})

test('stdio bridge preserves request IDs and serializes ACP mode selections',async()=>{
 const fixture=fileURLToPath(new URL('./helpers/copilot-bridge-acp.ts',import.meta.url))
 const client=new AcpClient([process.execPath,'run','src/cli.ts','copilot-acp-bridge','--',process.execPath,fixture],process.cwd())
 const updates:any[]=[]
 client.on('notification',message=>updates.push(message.params.update))
 try{
  const sessionId='test-session'
  const opened=await client.request('session/new')
  expect(opened.modes.currentModeId).toBe('copilot:ask')
  const auto=client.request('session/set_config_option',{sessionId,configId:'mode',value:'copilot:auto'})
  const full=client.request('session/set_mode',{sessionId,modeId:'copilot:full-access'})
  expect((await auto).configOptions[0].currentValue).toBe('copilot:auto')
  expect((await full).configOptions.map((option:{id:string})=>option.id)).toEqual(['mode'])
  expect(updates.filter(update=>update.sessionUpdate==='current_mode_update').map(update=>update.currentModeId)).toEqual(['copilot:auto','copilot:full-access'])
  expect(updates.filter(update=>update.sessionUpdate==='config_option_update').map(update=>update.configOptions[0].currentValue)).toEqual(['copilot:auto','copilot:full-access'])
  const loaded=await client.request('session/load',{sessionId})
  expect(loaded.modes.currentModeId).toBe('copilot:full-access')
  expect((await client.request('test/calls')).values).toEqual([agent,'auto',agent,'on'])
 }finally{
  const sink=client.proc.stdin
  if(sink&&typeof sink!=='number')await sink.end()
  await client.proc.exited
 }
},8000)
