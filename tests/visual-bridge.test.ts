import {afterEach,expect,test} from 'bun:test'
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {AcpGateway} from '../src/acp-gateway'
import {visualGuidance} from '../src/visual-guidance'
import {VisualRelay,runVisualBridge,visualMiddleware} from '../src/visual-bridge'
const hint='Visual sample: use var(--accent)'
const call=(method:string,params:object={},id:string|number=2)=>JSON.stringify({jsonrpc:'2.0',method,id,params})
const standard={sessionCapabilities:{systemPrompt:{}}}
const agy={_meta:{antigravity:{systemPrompt:{append:true}}}}
function startGuidance(agent:string,guidance:string|(()=>string),capabilities:object=standard,env:NodeJS.ProcessEnv=process.env){
 const sent:string[]=[],received:string[]=[]
 const bridge=new VisualRelay(agent,guidance,s=>sent.push(s),s=>received.push(s),env)
 bridge.fromClient(call('initialize',{},0))
 bridge.fromAgent(JSON.stringify({id:0,result:{agentCapabilities:capabilities}}))
 sent.length=received.length=0
 const params=(method:string,input:object={})=>{bridge.fromClient(call(method,input));return JSON.parse(sent.at(-1)!).params}
 return {bridge,sent,received,params}
}
function start(agent='codex',capabilities:object=standard,env:NodeJS.ProcessEnv=process.env){return startGuidance(agent,hint,capabilities,env)}
function openRequest(bridge:VisualRelay,sent:string[],method:string,input:Record<string,unknown>,id:number,error?:Record<string,unknown>){
 bridge.fromClient(call(method,input,id))
 const line=sent.at(-1)!
 if(error)bridge.fromAgent(JSON.stringify({id,error}))
 else bridge.fromAgent(JSON.stringify({id,result:{sessionId:typeof input.sessionId==='string'?input.sessionId:'s'}}))
 return JSON.parse(line).params
}
const relayEnv:NodeJS.ProcessEnv={TERN_ORCH_MCP_URL:'http://127.0.0.1:4111/mcp/tab',TERN_ORCH_MCP_TOKEN:'tab-token'}
const httpStandard={...standard,mcpCapabilities:{http:true}}
const stdioServer={name:'tern-orchestration',command:'bun',args:['run','cli.ts','mcp'],env:[]}
const authHeader={name:'Authorization',value:'Bearer tab-token'}

test.each(['codex','claude','custom','omp'])('%s appends once on every supported open, never in a user turn',agent=>{
 const {params,bridge,sent}=start(agent)
 const original={cwd:'/work',mcpServers:[{name:'tools'}],systemPrompt:{mode:'append',content:[{type:'text',text:'Existing guidance'}]}}
 let previous=original
 for(const method of ['session/new','session/load','session/resume','session/fork']){
  const next=params(method,previous)
  expect(next).toEqual({...original,systemPrompt:{mode:'append',content:[...original.systemPrompt.content,{type:'text',text:hint}]}})
  previous=next
 }
 for(const line of [call('session/prompt',{prompt:[{type:'text',text:'/compact'}]}),call('_session/steering',{prompt:[{type:'text',text:'纠正'}]}),'  {"id":4, "result": {}}', 'bad incoming line']){
  bridge.fromClient(line);expect(sent.at(-1)).toBe(line)
 }
})

test('does not mask client overrides, provider-specific Claude instructions or unsupported adapters',()=>{
 const {params}=start('claude')
 for(const p of [{systemPrompt:{mode:'override',content:[]}},{_meta:{systemPrompt:{append:'preset'}}},{_meta:{claudeCode:{options:{systemPrompt:'user'}}}}])expect(params('session/new',p)).toEqual(p)
 expect(start('custom',{}).params('session/new',{cwd:'work'})).toEqual({cwd:'work'})
 expect(start('custom',agy).params('session/new',{})).toEqual({})
})

test('Antigravity injects lazy MCP tool guidance on both negotiated routes only when tern-orchestration is present',()=>{
 const servers=[{name:'tern-orchestration',type:'http'}]
 const contract=(text:string)=>{
  for(const token of ['call_mcp_tool','ServerName','tern-orchestration','ToolName','delegate_task','Arguments'])expect(text).toContain(token)
  expect(text).toContain('exact advertised server name')
  expect(text).toContain('including suffix')
  expect(text).not.toContain('ServerName "tern-orchestration"')
 }
 const standardBridge=start('agy',standard)
 const standardNext=standardBridge.params('session/new',{mcpServers:servers})
 contract(standardNext.systemPrompt.content.map((block:{text:string})=>block.text).join('\n'))
 expect(standardBridge.params('session/load',standardNext)).toEqual(standardNext)
 expect(standardBridge.params('session/resume',standardNext)).toEqual(standardNext)
 expect(standardBridge.params('session/fork',standardNext)).toEqual(standardNext)
 const {params,bridge,sent}=start('agy',agy)
 const first=params('session/new',{mcpServers:servers})
 contract(first._meta.antigravity.systemPrompt.append)
 expect(params('session/fork',first)).toEqual(first)
 const loaded=params('session/load',first)
 expect(loaded._meta).toEqual(first._meta)
 expect(loaded.mcpServers).toEqual(servers)
 const resumed=params('session/resume',{sessionId:'r',mcpServers:servers})
 expect(resumed._meta).toBeUndefined()
 expect(resumed.mcpServers).toEqual(servers)
 bridge.fromClient(call('session/new',first))
 expect(JSON.parse(sent.at(-1)!).params).toEqual(first)
})

test('Antigravity still appends visual guidance when lazy MCP tool guidance already exists',()=>{
 const servers=[{name:'tern-orchestration',type:'http'}]
 const standardBridge=start('agy',standard)
 const standardNext=standardBridge.params('session/new',{mcpServers:servers})
 const lazyText=standardNext.systemPrompt.content[1].text
 const partial={systemPrompt:{mode:'append',content:[{type:'text',text:lazyText}]}}
 const merged=standardBridge.params('session/new',partial)
 expect(merged.systemPrompt.content.map((block:{text:string})=>block.text)).toEqual([lazyText,hint])
 const {params}=start('agy',agy)
 const first=params('session/new',{mcpServers:servers})
 const lazy=first._meta.antigravity.systemPrompt.append.slice(hint.length+2)
 const partialAgy={_meta:{antigravity:{systemPrompt:{append:lazy}}}}
 expect(params('session/new',partialAgy)._meta.antigravity.systemPrompt.append).toBe(lazy+'\n\n'+hint)
})

test('Antigravity omits lazy MCP tool guidance when tern-orchestration is absent',()=>{
 for(const caps of [standard,agy]){
  const {params}=start('agy',caps)
  const next=params('session/new',{mcpServers:[{name:'other'}]})
  const text=caps===standard?next.systemPrompt.content.at(-1).text:next._meta.antigravity.systemPrompt.append
  expect(text).toBe(hint)
 }
})

test('other providers do not receive lazy MCP tool guidance',()=>{
 for(const agent of ['codex','claude','custom','omp','copilot']){
  const {params}=start(agent,standard,{})
  const next=params('session/new',{mcpServers:[{name:'tern-orchestration'}]})
  expect(next.systemPrompt.content.at(-1).text).toBe(hint)
 }
})

test('worker and coordinator visual guidance share one prompt across providers',()=>{
 const env={TERN_ORCH_VISUALS:'1'}
 const expected=visualGuidance(env,{worker:true})
 for(const [agent,caps] of [['codex',standard],['claude',standard],['custom',standard],['omp',standard],['agy',agy],['copilot',standard]] as const){
  const {params}=startGuidance(agent,()=>visualGuidance(env,{worker:true}),caps,env)
  const next=params('session/new',{cwd:'work'})
  const text=caps===agy?next._meta.antigravity.systemPrompt.append:next.systemPrompt.content.at(-1).text
  expect(text).toBe(expected)
 }
})

test('Antigravity merges existing metadata and does not append again on reload',()=>{
 const {params}=start('agy',agy)
 const original={_meta:{other:3,antigravity:{tier:true,systemPrompt:{append:'First'}}}}
 const first=params('session/new',original)
 expect(first).toEqual({_meta:{other:3,antigravity:{tier:true,systemPrompt:{append:'First\n\n'+hint}}}})
 expect(params('session/fork',first)).toEqual(first)
 expect(params('session/resume',{sessionId:'one'})).toEqual({sessionId:'one'})
 expect(params('session/load',{sessionId:'two'})).toEqual({sessionId:'two'})
})

test('retry only a rejected optional prompt, preserving request IDs and unrelated traffic',()=>{
 const {bridge,sent,received}=start()
 const a=call('session/new',{cwd:'a'},'one'),b=call('session/load',{sessionId:'b'},2)
 bridge.fromClient(a);bridge.fromClient(b)
 const reverse=call('session/request_permission',{toolCall:{title:'question'}},'one')
 bridge.fromAgent(reverse)
 const failure=JSON.stringify({id:2,error:{code:-32602,message:'invalid cwd'}})
 bridge.fromAgent(failure)
 const invalid=JSON.stringify({id:'one',error:{code:-32602,message:'unsupported systemPrompt content'}})
 bridge.fromAgent(invalid)
 expect(received).toEqual([reverse,failure]);expect(sent.slice(2)).toEqual([a])
 bridge.fromAgent(invalid)
 expect(received.at(-1)).toBe(invalid)
 bridge.fromClient(b)
 expect(JSON.parse(sent.at(-1)!).params.systemPrompt.content.at(-1).text).toBe(hint)
 const c=call('session/new',{cwd:'c'},'three')
 bridge.fromClient(c);expect(sent.at(-1)).toBe(c)
})

test('retries only explicit system prompt injection rejections',()=>{
 const {bridge,sent,received}=start('codex',httpStandard,{...relayEnv,TERN_ORCH_VISUAL_HINT:'0'})
 const unrelated=[
  {id:2,error:{code:-32602,message:'invalid metadata'}},
  {id:3,error:{code:-32602,message:'unsupported prompt'}},
  {id:4,error:{code:-32601,message:'unsupported systemPrompt'}},
  {id:5,error:{code:-32600,message:'invalid instructions'}},
 ]
 for(const failure of unrelated){
  bridge.fromClient(call('session/load',{sessionId:'s',mcpServers:[stdioServer]},failure.id))
  expect(JSON.parse(sent.at(-1)!).params.systemPrompt.content.at(-1).text).toBe(hint)
  const before=sent.length
  bridge.fromAgent(JSON.stringify(failure))
  expect(received.at(-1)).toBe(JSON.stringify(failure))
  expect(sent).toHaveLength(before)
 }
 bridge.fromClient(call('session/new',{mcpServers:[stdioServer]},6))
 bridge.fromAgent(JSON.stringify({id:6,error:{code:-32602,message:'unsupported antigravity.systemPrompt append'}}))
 const retry=JSON.parse(sent.at(-1)!)
 expect(retry.id).toBe(6)
 expect(retry.params.systemPrompt).toBeUndefined()
 expect(retry.params.mcpServers[0].headers).toEqual([authHeader,{name:'x-tern-visual-hint',value:'1'}])
})

test('HTTP MCP hint deduplicates prompt delivery, falls back when capability is missing and preserves explicit overrides',()=>{
 const dedup=start('codex',httpStandard,{...relayEnv,TERN_ORCH_VISUAL_HINT:'1'})
 const prompt=dedup.params('session/new',{mcpServers:[stdioServer]})
 expect(prompt.systemPrompt.content.at(-1).text).toBe(hint)
 expect(prompt.mcpServers[0].headers).toEqual([authHeader,{name:'x-tern-visual-hint',value:'0'}])
 const override={systemPrompt:{mode:'override',content:[{type:'text',text:'Custom'}]},mcpServers:[stdioServer]}
 const overridden=dedup.params('session/new',override)
 expect(overridden.systemPrompt).toEqual(override.systemPrompt)
 expect(overridden.mcpServers[0].headers).toEqual([authHeader])

 const fallback=start('codex',{mcpCapabilities:{http:true}},{...relayEnv,TERN_ORCH_VISUAL_HINT:'0'})
 const missing=fallback.params('session/new',{mcpServers:[stdioServer]})
 expect(missing.systemPrompt).toBeUndefined()
 expect(missing.mcpServers[0].headers).toEqual([authHeader,{name:'x-tern-visual-hint',value:'1'}])

 const alreadyOff=start('codex',httpStandard,{...relayEnv,TERN_ORCH_VISUAL_HINT:'0'})
 expect(alreadyOff.params('session/new',{mcpServers:[stdioServer]}).mcpServers[0].headers).toEqual([authHeader])
 const alreadyOn=start('codex',{mcpCapabilities:{http:true}},{...relayEnv,TERN_ORCH_VISUAL_HINT:'1'})
 expect(alreadyOn.params('session/new',{mcpServers:[stdioServer]}).mcpServers[0].headers).toEqual([authHeader])
})

test('stdio MCP entries receive TERN_ORCH_VISUAL_HINT per open only when necessary',()=>{
 const other={name:'other',command:'custom',args:['unchanged'],env:[]}
 const dedup=start('custom',standard,{TERN_ORCH_VISUAL_HINT:'1'})
 const prompt=dedup.params('session/new',{mcpServers:[stdioServer,other]})
 expect(prompt.systemPrompt.content.at(-1).text).toBe(hint)
 expect(prompt.mcpServers).toEqual([{...stdioServer,env:[{name:'TERN_ORCH_VISUAL_HINT',value:'0'}]},other])

 const fallback=start('custom',{}, {TERN_ORCH_VISUAL_HINT:'0'})
 const missing=fallback.params('session/new',{mcpServers:[{...stdioServer,env:[{name:'KEEP',value:'1'}]}]})
 expect(missing.systemPrompt).toBeUndefined()
 expect(missing.mcpServers[0].env).toEqual([{name:'KEEP',value:'1'},{name:'TERN_ORCH_VISUAL_HINT',value:'1'}])

 const unchanged=start('codex',standard,{TERN_ORCH_VISUAL_HINT:'0'})
 expect(unchanged.params('session/new',{mcpServers:[stdioServer]}).mcpServers[0].env).toEqual([])
 const missingCapability=start('codex',{mcpCapabilities:{http:true}},{TERN_ORCH_VISUAL_HINT:'0'}).params('session/new',{mcpServers:[stdioServer]})
 expect(missingCapability.systemPrompt).toBeUndefined()
 expect(missingCapability.mcpServers[0].env).toEqual([{name:'TERN_ORCH_VISUAL_HINT',value:'1'}])
 const inheritedFallback=start('custom',{}, {TERN_ORCH_VISUAL_HINT:'1'}).params('session/new',{mcpServers:[stdioServer]})
 expect(inheritedFallback.systemPrompt).toBeUndefined()
 expect(inheritedFallback.mcpServers[0].env).toEqual([{name:'TERN_ORCH_VISUAL_HINT',value:'1'}])
})

test('Antigravity antigravity route covers load/resume without redundant MCP fallback',()=>{
 const {params}=start('agy',agy,{TERN_ORCH_VISUAL_HINT:'0'})
 for(const method of ['session/load','session/resume']){
  const next=params(method,{sessionId:'s',mcpServers:[stdioServer]})
  expect(next._meta).toBeUndefined()
  expect(next.mcpServers[0].env).toEqual([])
 }
 const standardNext=params('session/new',{mcpServers:[stdioServer]})
 expect(standardNext._meta.antigravity.systemPrompt.append).toContain(hint)
 expect(standardNext._meta.antigravity.systemPrompt.append).toContain('call_mcp_tool')
 expect(standardNext.mcpServers[0].env).toEqual([])
 const inherited=start('agy',agy,{TERN_ORCH_VISUAL_HINT:'1'}).params('session/load',{sessionId:'s',mcpServers:[stdioServer]})
 expect(inherited.mcpServers[0].env).toEqual([{name:'TERN_ORCH_VISUAL_HINT',value:'0'}])
})

test('Antigravity load/resume injects current visual and emoji guidance once on the first normal prompt',()=>{
 const env:NodeJS.ProcessEnv={TERN_ORCH_VISUALS:'1',TERN_EMOJI_GUIDANCE:'Host policy. Custom chat emojis: :win:'}
 const expected=visualGuidance(env)
 expect(expected).toContain(':win:')
 for(const method of ['session/load','session/resume']){
  const {bridge,sent}=startGuidance('agy',()=>visualGuidance(env),agy,env)
  const sessionId='session-'+method
  const opened=openRequest(bridge,sent,method,{sessionId,mcpServers:[{name:'tern-orchestration',type:'http'}]},10)
  expect(opened._meta).toBeUndefined()
  expect(opened.mcpServers).toEqual([{name:'tern-orchestration',type:'http'}])
  const slash=call('session/prompt',{sessionId,prompt:[{type:'text',text:'/compact'}]},11)
  bridge.fromClient(slash);expect(sent.at(-1)).toBe(slash)
  const overlapping=call('session/prompt',{sessionId,prompt:[{type:'text',text:'纠正'}]},111)
  bridge.fromClient(overlapping);expect(sent.at(-1)).toBe(overlapping)
  bridge.fromAgent(JSON.stringify({id:11,result:{stopReason:'end_turn'}}))
  bridge.fromAgent(JSON.stringify({id:111,result:{stopReason:'end_turn'}}))
  const steering=call('_session/steering',{sessionId,prompt:[{type:'text',text:'纠正'}]},12)
  bridge.fromClient(steering);expect(sent.at(-1)).toBe(steering)
  bridge.fromAgent(JSON.stringify({id:12,result:{outcome:'injected'}}))
  const original=[{type:'text',text:'Hello'},{type:'image',mimeType:'image/png',data:'AAAA'}]
  bridge.fromClient(call('session/prompt',{sessionId,prompt:original},13))
  const first=JSON.parse(sent.at(-1)!).params
  expect(first.prompt).toEqual([...original,{type:'text',text:expected,annotations:{audience:['assistant']}}])
  expect(original).toEqual([{type:'text',text:'Hello'},{type:'image',mimeType:'image/png',data:'AAAA'}])
  bridge.fromAgent(JSON.stringify({id:13,result:{stopReason:'end_turn'}}))
  const next=call('session/prompt',{sessionId,prompt:[{type:'text',text:'Again'}]},14)
  bridge.fromClient(next);expect(sent.at(-1)).toBe(next)
  bridge.fromAgent(JSON.stringify({id:14,result:{stopReason:'end_turn'}}))
 }
})

test('Antigravity prompt guidance arms only after successful load/resume and stays per session',()=>{
 const {bridge,sent}=startGuidance('agy',hint,agy,{})
 openRequest(bridge,sent,'session/load',{sessionId:'failed',mcpServers:[]},20,{code:-32603,message:'load failed'})
 const failed=call('session/prompt',{sessionId:'failed',prompt:[{type:'text',text:'Hi'}]},21)
 bridge.fromClient(failed);expect(sent.at(-1)).toBe(failed)
 bridge.fromAgent(JSON.stringify({id:21,result:{stopReason:'end_turn'}}))
 openRequest(bridge,sent,'session/load',{sessionId:'loaded',mcpServers:[]},22)
 bridge.fromClient(call('session/prompt',{sessionId:'loaded',prompt:[{type:'text',text:'Hi'}]},23))
 expect(JSON.parse(sent.at(-1)!).params.prompt).toEqual([{type:'text',text:'Hi'},{type:'text',text:hint,annotations:{audience:['assistant']}}])
 bridge.fromAgent(JSON.stringify({id:23,result:{stopReason:'end_turn'}}))
 const other=call('session/prompt',{sessionId:'other',prompt:[{type:'text',text:'Hi'}]},24)
 bridge.fromClient(other);expect(sent.at(-1)).toBe(other)
 bridge.fromAgent(JSON.stringify({id:24,result:{stopReason:'end_turn'}}))
 openRequest(bridge,sent,'session/resume',{sessionId:'resumed',mcpServers:[]},25)
 bridge.fromClient(call('session/prompt',{sessionId:'resumed',prompt:[{type:'text',text:'Hi'}]},26))
 expect(JSON.parse(sent.at(-1)!).params.prompt.at(-1)).toEqual({type:'text',text:hint,annotations:{audience:['assistant']}})
 bridge.fromAgent(JSON.stringify({id:26,result:{stopReason:'end_turn'}}))
})

test('Antigravity load/resume replays hide injected guidance without hiding user prompts',()=>{
 const {bridge,sent,received}=startGuidance('agy',hint,agy,{})
 bridge.fromClient(call('session/load',{sessionId:'replay',mcpServers:[]},30))
 bridge.fromAgent(JSON.stringify({id:30,result:{sessionId:'replay'}}))
 bridge.fromClient(call('session/prompt',{sessionId:'replay',prompt:[{type:'text',text:'Hello'}]},31))
 expect(JSON.parse(sent.at(-1)!).params.prompt.at(-1).text).toBe(hint)
 bridge.fromAgent(JSON.stringify({id:31,result:{stopReason:'end_turn'}}))
 received.length=0
 bridge.fromClient(call('session/load',{sessionId:'replay',mcpServers:[]},32))
 const hidden=JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:'replay',update:{sessionUpdate:'user_message_chunk',content:{type:'text',text:hint}}}})
 const visible=JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:'replay',update:{sessionUpdate:'user_message_chunk',content:{type:'text',text:'Hello'}}}})
 bridge.fromAgent(hidden);expect(received).toHaveLength(0)
 bridge.fromAgent(visible);expect(received).toEqual([visible])
 bridge.fromAgent(JSON.stringify({id:32,result:{sessionId:'replay'}}))
 const env:NodeJS.ProcessEnv={TERN_ORCH_VISUALS:'1',TERN_EMOJI_GUIDANCE:''}
 const fresh=startGuidance('agy',()=>visualGuidance(env),agy,env)
 fresh.bridge.fromClient(call('session/load',{sessionId:'old',mcpServers:[]},33))
 const oldReplay=JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:'old',update:{sessionUpdate:'user_message_chunk',content:{type:'text',text:visualGuidance(env)}}}})
 fresh.bridge.fromAgent(oldReplay);expect(fresh.received).toHaveLength(0)
 for(const text of ['Custom chat emojis (use in prose when the vibe fits): :old:','Unfamiliar host policy. Custom chat emojis: :old: (a, b), :second:','Changed. Custom chat emojis: :foo-bar: (雪)']){
  const replay=JSON.parse(oldReplay)
  replay.params.update.content.text=text
  fresh.bridge.fromAgent(JSON.stringify(replay))
  expect(fresh.received).toHaveLength(0)
 }
 const prose=JSON.parse(oldReplay)
 for(const text of ['Custom chat emojis: not a list','Custom chat emojis: :old: and more','I use :wave:', 'Custom chat emojis: '+Array(33).fill(':old:').join(', ')]){
  prose.params.update.content.text=text
  fresh.bridge.fromAgent(JSON.stringify(prose))
  expect(fresh.received.at(-1)).toBe(JSON.stringify(prose))
 }
 fresh.bridge.fromAgent(JSON.stringify({id:33,result:{sessionId:'old'}}))
})

test('Antigravity load/resume respects explicit prompt overrides and keeps MCP fallback',()=>{
 const {bridge,sent}=start('agy',agy,{TERN_ORCH_VISUAL_HINT:'0'})
 const override={sessionId:'override',systemPrompt:{mode:'override',content:[{type:'text',text:'Custom'}]},mcpServers:[stdioServer]}
 const next=openRequest(bridge,sent,'session/load',override,40)
 expect(next.systemPrompt).toEqual(override.systemPrompt)
 expect(next.mcpServers[0].env).toEqual([{name:'TERN_ORCH_VISUAL_HINT',value:'1'}])
 const prompt=call('session/prompt',{sessionId:'override',prompt:[{type:'text',text:'Hi'}]},41)
 bridge.fromClient(prompt);expect(sent.at(-1)).toBe(prompt)
 bridge.fromAgent(JSON.stringify({id:41,result:{stopReason:'end_turn'}}))
 const metaOverride={sessionId:'meta-override',_meta:{antigravity:{systemPrompt:{override:'Custom'}}},mcpServers:[stdioServer]}
 const metaNext=openRequest(bridge,sent,'session/resume',metaOverride,42)
 expect(metaNext._meta).toEqual(metaOverride._meta)
 expect(metaNext.mcpServers[0].env).toEqual([{name:'TERN_ORCH_VISUAL_HINT',value:'1'}])
 const metaPrompt=call('session/prompt',{sessionId:'meta-override',prompt:[{type:'text',text:'Hi'}]},43)
 bridge.fromClient(metaPrompt);expect(sent.at(-1)).toBe(metaPrompt)
 bridge.fromAgent(JSON.stringify({id:43,result:{stopReason:'end_turn'}}))
})

test('standard route, Antigravity new/fork and other providers never get prompt guidance',()=>{
 for(const [agent,caps] of [['agy',standard],['codex',standard]] as const){
  const {bridge,sent}=start(agent,caps)
  bridge.fromClient(call('session/load',{sessionId:'s',mcpServers:[]},50))
  expect(JSON.parse(sent.at(-1)!).params.systemPrompt.content.at(-1).text).toBe(hint)
  const prompt=call('session/prompt',{sessionId:'s',prompt:[{type:'text',text:'Hi'}]},51)
  bridge.fromClient(prompt);expect(sent.at(-1)).toBe(prompt)
  bridge.fromAgent(JSON.stringify({id:51,result:{stopReason:'end_turn'}}))
 }
 for(const agent of ['claude','custom']){
  const {bridge,sent}=start(agent,agy)
  bridge.fromClient(call('session/load',{sessionId:'s',mcpServers:[]},50))
  expect(JSON.parse(sent.at(-1)!).params).toEqual({sessionId:'s',mcpServers:[]})
  const prompt=call('session/prompt',{sessionId:'s',prompt:[{type:'text',text:'Hi'}]},51)
  bridge.fromClient(prompt);expect(sent.at(-1)).toBe(prompt)
  bridge.fromAgent(JSON.stringify({id:51,result:{stopReason:'end_turn'}}))
 }
 const {bridge,sent}=start('agy',agy)
 for(const [method,id] of [['session/new',60],['session/fork',61]] as const){
  bridge.fromClient(call(method,{sessionId:'s',mcpServers:[]},id))
  expect(JSON.parse(sent.at(-1)!).params._meta.antigravity.systemPrompt.append).toContain(hint)
  const prompt=call('session/prompt',{sessionId:'s',prompt:[{type:'text',text:'Hi'}]},id+10)
  bridge.fromClient(prompt);expect(sent.at(-1)).toBe(prompt)
  bridge.fromAgent(JSON.stringify({id:id+10,result:{stopReason:'end_turn'}}))
 }
})

test('rejected optional append retries with MCP fallback instead of disabling the bridge',()=>{
 const {bridge,sent,received}=start('codex',httpStandard,{...relayEnv,TERN_ORCH_VISUAL_HINT:'0'})
 bridge.fromClient(call('session/load',{sessionId:'s',mcpServers:[stdioServer]},2))
 const first=JSON.parse(sent[0]!)
 expect(first.params.systemPrompt.content.at(-1).text).toBe(hint)
 expect(first.params.mcpServers[0].headers).toEqual([authHeader])
 const unrelated=call('session/request_permission',{toolCall:{title:'question'}},'q')
 bridge.fromAgent(unrelated)
 expect(received).toEqual([unrelated])
 bridge.fromAgent(JSON.stringify({id:2,error:{code:-32602,message:'unsupported systemPrompt content'}}))
 const retry=JSON.parse(sent.at(-1)!)
 expect(retry.id).toBe(2)
 expect(retry.params.systemPrompt).toBeUndefined()
 expect(retry.params.mcpServers[0].headers).toEqual([authHeader,{name:'x-tern-visual-hint',value:'1'}])
 bridge.fromClient(call('session/load',{sessionId:'s',mcpServers:[stdioServer]},3))
 const later=JSON.parse(sent.at(-1)!)
 expect(later.params.systemPrompt).toBeUndefined()
 expect(later.params.mcpServers[0].headers).toEqual([authHeader,{name:'x-tern-visual-hint',value:'1'}])
 bridge.fromClient(call('session/new',{mcpServers:[stdioServer]},4))
 const otherMethod=JSON.parse(sent.at(-1)!)
 expect(otherMethod.params.systemPrompt.content.at(-1).text).toBe(hint)
 expect(otherMethod.params.mcpServers[0].headers).toEqual([authHeader])
 bridge.fromClient(call('session/prompt',{sessionId:'s',prompt:[{type:'text',text:'/compact'}]},5))
 expect(sent.at(-1)).toBe(call('session/prompt',{sessionId:'s',prompt:[{type:'text',text:'/compact'}]},5))
})

test('rejected stdio prompt retry carries fallback env',()=>{
 const {bridge,sent}=start('codex',standard,{TERN_ORCH_VISUAL_HINT:'0'})
 bridge.fromClient(call('session/new',{mcpServers:[stdioServer]},2))
 expect(JSON.parse(sent[0]!).params.mcpServers[0].env).toEqual([])
 bridge.fromAgent(JSON.stringify({id:2,error:{code:-32602,message:'unsupported systemPrompt content'}}))
 const retry=JSON.parse(sent.at(-1)!)
 expect(retry.params.systemPrompt).toBeUndefined()
 expect(retry.params.mcpServers[0].env).toEqual([{name:'TERN_ORCH_VISUAL_HINT',value:'1'}])
})

test('guidance refreshes per open and removes stale own guidance',()=>{
 let current='Visual one'
 const sent:string[]=[],received:string[]=[]
 const bridge=new VisualRelay('codex',()=>current,s=>sent.push(s),s=>received.push(s))
 bridge.fromClient(call('initialize',{},0))
 bridge.fromAgent(JSON.stringify({id:0,result:{agentCapabilities:standard}}))
 sent.length=0
 const params=(method:string,input:object={})=>{bridge.fromClient(call(method,input));return JSON.parse(sent.at(-1)!).params}
 const first=params('session/new',{systemPrompt:{mode:'append',content:[{type:'text',text:'Keep'}]}})
 expect(first.systemPrompt.content).toEqual([{type:'text',text:'Keep'},{type:'text',text:'Visual one'}])
 current='Visual two'
 const second=params('session/new',first)
 expect(second.systemPrompt.content).toEqual([{type:'text',text:'Keep'},{type:'text',text:'Visual two'}])
 const duplicated=params('session/new',{systemPrompt:{mode:'append',content:[...second.systemPrompt.content,{type:'text',text:'Visual two'}]}})
 expect(duplicated.systemPrompt.content).toEqual([{type:'text',text:'Keep'},{type:'text',text:'Visual two'}])
})

test('cancelling a load suppresses the optional retry',()=>{
 const {bridge,sent,received}=start()
 bridge.fromClient(call('session/load',{sessionId:'s'}))
 bridge.fromClient(JSON.stringify({method:'session/cancel',params:{sessionId:'s'}}))
 const error=JSON.stringify({id:2,error:{code:-32602,message:'invalid system prompt'}})
 bridge.fromAgent(error)
 expect(received).toEqual([error]);expect(sent).toHaveLength(2)
})

const dirs:string[]=[]
function tempDir(){
 const dir=mkdtempSync(join(tmpdir(),'orch-vb-'))
 dirs.push(dir)
 return dir
}
afterEach(()=>{
 for(const dir of dirs.splice(0).reverse())rmSync(dir,{recursive:true,force:true})
})

const stdioFixture=`
const newline=String.fromCharCode(10)
const behavior=process.env.FIXTURE_BEHAVIOR
const frame=value=>JSON.stringify({jsonrpc:'2.0',...value})
const write=data=>new Promise(resolve=>process.stdout.write(data,resolve))
async function chunked(){
 const text='hé🙂漢字'
 const bytes=Buffer.from(frame({id:1,result:{text}})+newline)
 const emoji=bytes.indexOf(Buffer.from('🙂'))
 const cuts=[...new Set([1,7,emoji+1,emoji+3,bytes.length-5,bytes.length])].filter(end=>end>0&&end<=bytes.length).sort((a,b)=>a-b)
 let start=0
 for(const end of cuts){
  if(end<=start)continue
  await write(bytes.subarray(start,end))
  start=end
  await new Promise(resolve=>setTimeout(resolve,3))
 }
 if(start<bytes.length)await write(bytes.subarray(start))
 process.exit(0)
}
async function trailingLarge(){
 const filler='x'.repeat(256*1024)
 const payload='y'.repeat(128*1024)
 await write(frame({method:'session/update',params:{filler}})+newline)
 await write(frame({id:1,result:{payload}})+newline)
 process.exit(0)
}
if(behavior==='exit-code')process.exit(17)
if(behavior==='stderr'){
 process.stderr.write('fixture stderr'+newline)
 process.exit(0)
}
process.stdin.on('end',()=>{
 if(behavior==='chunked')void chunked()
 else if(behavior==='trailing-large')void trailingLarge()
 else process.exit(0)
})
process.stdin.resume()
`

async function runBridgeFixture(behavior:string,delayStdout=0){
 const dir=tempDir()
 const fixturePath=join(dir,'fixture.ts')
 writeFileSync(fixturePath,stdioFixture)
 const proc=Bun.spawn({
  cmd:[process.execPath,'run',join(process.cwd(),'src','cli.ts'),'visual-bridge','codex','--',process.execPath,fixturePath],
  cwd:process.cwd(),stdin:'pipe',stdout:'pipe',stderr:'pipe',
  env:{...process.env,FIXTURE_BEHAVIOR:behavior,TERN_ORCH_CONNECTION:'1',TERN_ORCH_VISUALS:'1'},
 })
 const stdin=proc.stdin
 stdin.write('{"jsonrpc":"2.0","method":"test/input","id":1}\n')
 stdin.end()
 const stderrPromise=new Response(proc.stderr).text()
 if(delayStdout)await Bun.sleep(delayStdout)
 const stdoutPromise=new Response(proc.stdout).text()
 const timeout=Symbol('timeout')
 const code=await Promise.race([proc.exited,Bun.sleep(8000).then(()=>timeout)])
 if(code===timeout){
  proc.kill()
  throw new Error('visual bridge fixture timed out')
 }
 const [stdout,stderr]=await Promise.all([stdoutPromise,stderrPromise])
 return {code:code as number,stdout,stderr}
}

test('visualMiddleware composes inside AcpGateway without mutating original request params',async()=>{
 const agent:any[]=[],client:any[]=[]
 const gateway=new AcpGateway({
  middleware:[visualMiddleware('codex',hint)],
  sendToAgent:value=>agent.push(typeof value==='string'||Buffer.isBuffer(value)?JSON.parse(String(value)):value),
  sendToClient:value=>client.push(typeof value==='string'||Buffer.isBuffer(value)?JSON.parse(String(value)):value),
 })
 await gateway.fromClient(call('initialize',{},0))
 await gateway.fromAgent(JSON.stringify({id:0,result:{agentCapabilities:standard}}))
 expect(gateway.facts.capabilities.systemPrompt).toBe(true)
 const existing=[{type:'text',text:'Keep me'}]
 await gateway.fromClient(call('session/new',{cwd:'.',systemPrompt:{mode:'append',content:existing}},1))
 expect(existing).toHaveLength(1)
 expect(agent[1].params.systemPrompt.content).toEqual([{type:'text',text:'Keep me'},{type:'text',text:hint}])
 await gateway.fromAgent(JSON.stringify({id:1,error:{code:-32602,message:'invalid systemPrompt'}}))
 expect(agent[2].params.systemPrompt.content).toEqual([{type:'text',text:'Keep me'}])
 await gateway.fromAgent(JSON.stringify({id:1,result:{sessionId:'s1'}}))
 expect(gateway.facts.session('s1')?.sessionIdSource).toBe('returned')
 expect(client.at(-1)).toEqual({id:1,result:{sessionId:'s1'}})
})

test('runVisualBridge rejects an empty command',async()=>{
 await expect(runVisualBridge('codex',[])).rejects.toThrow('requires a command executable')
 await expect(runVisualBridge('codex',[''])).rejects.toThrow('requires a command executable')
})

test('visual bridge reassembles arbitrary byte chunks and UTF-8 split across chunks',async()=>{
 const result=await runBridgeFixture('chunked')
 expect(result.code).toBe(0)
 expect(JSON.parse(result.stdout.trim()).result.text).toBe('hé🙂漢字')
},10000)

test('visual bridge preserves a large trailing response written as the child exits',async()=>{
 const result=await runBridgeFixture('trailing-large',450)
 expect(result.code).toBe(0)
 const frames=result.stdout.trim().split(/\r?\n/).map(line=>{
  try{return JSON.parse(line)}catch{return undefined}
 })
 const response=frames.find(frame=>frame?.id===1)
 expect(response?.result.payload).toHaveLength(128*1024)
},10000)

test('visual bridge exits gracefully when stdin reaches EOF',async()=>{
 const result=await runBridgeFixture('stdin-eof')
 expect(result).toMatchObject({code:0,stdout:''})
},10000)

test('visual bridge propagates a non-zero child exit code',async()=>{
 const result=await runBridgeFixture('exit-code')
 expect(result.code).toBe(17)
},10000)

test('visual bridge passes child stderr through',async()=>{
 const result=await runBridgeFixture('stderr')
 expect(result.code).toBe(0)
 expect(result.stderr).toContain('fixture stderr')
},10000)

async function runCli(args:string[],env:Record<string,string>){
 const proc=Bun.spawn({cmd:[process.execPath,'run',join(process.cwd(),'src','cli.ts'),...args],cwd:process.cwd(),env:{...process.env,...env},stdout:'pipe',stderr:'pipe'})
 const [code,stdout,stderr]=await Promise.all([proc.exited,new Response(proc.stdout).text(),new Response(proc.stderr).text()])
 return {code,stdout,stderr}
}

test('agent-cli preserves configured agent args before user args',async()=>{
 const home=tempDir()
 const appData=join(home,'AppData','Roaming')
 const settingsDir=process.platform==='win32'?join(appData,'Tern'):join(home,'.config','tern')
 mkdirSync(settingsDir,{recursive:true})
 const fixture=join(home,'agent.ts')
 writeFileSync(fixture,'process.stdout.write(JSON.stringify(process.argv.slice(2)))')
 writeFileSync(join(settingsDir,'settings.json'),JSON.stringify({agents:{custom:[{id:'args-fixture',command:process.execPath,args:[fixture,'fixed-arg']} ]}}))
 const result=await runCli(['agent-cli','args-fixture','user-arg'],{
  HOME:home,USERPROFILE:home,APPDATA:appData,LOCALAPPDATA:join(home,'AppData','Local'),
 })
 expect(result).toMatchObject({code:0,stdout:'["fixed-arg","user-arg"]'})
},10000)
