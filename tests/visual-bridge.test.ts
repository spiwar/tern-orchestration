import {afterEach,expect,test} from 'bun:test'
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {AcpGateway} from '../src/acp-gateway'
import {VisualRelay,runVisualBridge,visualMiddleware} from '../src/visual-bridge'
const hint='Visual sample: use var(--accent)'
const call=(method:string,params:object={},id:string|number=2)=>JSON.stringify({jsonrpc:'2.0',method,id,params})
const standard={sessionCapabilities:{systemPrompt:{}}}
const agy={_meta:{antigravity:{systemPrompt:{append:true}}}}
function start(agent='codex',capabilities:object=standard){
 const sent:string[]=[],received:string[]=[]
 const bridge=new VisualRelay(agent,hint,s=>sent.push(s),s=>received.push(s))
 bridge.fromClient(call('initialize',{},0))
 bridge.fromAgent(JSON.stringify({id:0,result:{agentCapabilities:capabilities}}))
 sent.length=received.length=0
 const params=(method:string,input:object={})=>{bridge.fromClient(call(method,input));return JSON.parse(sent.at(-1)!).params}
 return {bridge,sent,received,params}
}

test.each(['codex','claude','custom'])('%s appends once on every supported open, never in a user turn',agent=>{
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
 }
 const standardBridge=start('agy',standard)
 const standardNext=standardBridge.params('session/new',{mcpServers:servers})
 contract(standardNext.systemPrompt.content.map((block:{text:string})=>block.text).join('\n'))
 expect(standardBridge.params('session/load',standardNext)).toEqual(standardNext)
 expect(standardBridge.params('session/resume',standardNext)).toEqual(standardNext)
 const {params,bridge,sent}=start('agy',agy)
 const first=params('session/new',{mcpServers:servers})
 contract(first._meta.antigravity.systemPrompt.append)
 expect(params('session/fork',first)).toEqual(first)
 expect(params('session/load',first)).toEqual(first)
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
 for(const agent of ['codex','claude','custom']){
  const {params}=start(agent,standard)
  const next=params('session/new',{mcpServers:[{name:'tern-orchestration'}]})
  expect(next.systemPrompt.content.at(-1).text).toBe(hint)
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
 bridge.fromClient(b);expect(sent.at(-1)).toBe(b)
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
