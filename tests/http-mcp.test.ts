import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {createInterface} from 'node:readline'
import {PassThrough} from 'node:stream'
import {AcpWorkerRuntime} from '../src/acp-runtime'
import {foregroundJobs,jobPublisher,type BackgroundJob} from '../src/background-jobs'
import {Broker,type RuntimeFactory} from '../src/broker'
import {runCopilotAcpBridge} from '../src/copilot-acp-bridge'
import {runVisualBridge} from '../src/visual-bridge'
import {mcpEntry} from '../src/cli'
import {handleMcpHttp} from '../src/mcp-server'
import {configureVisuals,isVisualAdapter,visualGuidance} from '../src/visual-guidance'

let dir:string|undefined,broker:Broker|undefined
afterEach(async()=>{
 try{await broker?.stop()}finally{
  if(dir)rmSync(dir,{recursive:true,force:true})
  dir=undefined
  broker=undefined
 }
})
async function start(runtimeFactory:RuntimeFactory=()=>({async start(){},async stop(){}})){
 dir??=mkdtempSync(join(tmpdir(),'orch-http-mcp-'))
 broker=new Broker({dataDir:dir,quietGraceMs:30000,runtimeFactory})
 return broker.start()
}
const bearer=(token:string)=>({authorization:'Bearer '+token})
const rpc=(method:string,params:object={},id:number|string=1)=>({jsonrpc:'2.0',id,method,params})
const call=(name:string,args:object={})=>rpc('tools/call',{name,arguments:args})
const initialized={jsonrpc:'2.0',method:'notifications/initialized'}
const post=(url:string,headers:Record<string,string>,body:unknown)=>fetch(url,{
 method:'POST',headers:{'content-type':'application/json',...headers},body:typeof body==='string'?body:JSON.stringify(body),
})
function client(url:string,headers:Record<string,string>){
 return async(message:object)=>{
  const r=await post(url,headers,message)
  expect(r.status).toBe(200)
  expect(r.headers.get('content-type')).toContain('application/json')
  const reply=await r.json()
  expect(reply).toMatchObject({jsonrpc:'2.0',id:1})
  return reply.result
 }
}
const data=(result:any)=>{
 if(result.isError)throw new Error(result.content?.[0]?.text??'MCP tool error')
 return JSON.parse(result.content[0].text)
}

test.each(['current','legacy'])('HTTP remote_exec sends one request per mode to a %s broker',async mode=>{
 const args={host:'win',argv:['check'],cwd:'/work',timeout_ms:10000}
 const receipt={job_id:'rj_'+'a'.repeat(32),state:'connecting'}
 const completed={...receipt,state:'failed',exitCode:2,stdout:'out',stderr:'err'}
 const requests:unknown[]=[]
 const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  const body=await req.json(),auto=req.headers.get('x-tern-remote-auto')
  requests.push({body,auto})
  return Response.json(!body.background||mode==='current'&&auto==='1'?completed:receipt)
 }})
 try{
  const env={mcpBroker:{url:server.url.origin,token:'test',signal:new AbortController().signal}}
  for(const [input,expected] of [[args,mode==='current'?completed:receipt],[{...args,background:true},receipt],[{...args,background:false},completed]] as const){
   const response=await handleMcpHttp(JSON.stringify(call('remote_exec',input)),env)
   expect(data((await response.json()).result)).toEqual(expected)
  }
  expect(requests).toEqual([
   {body:{...args,background:true},auto:'1'},
   {body:{...args,background:true},auto:null},
   {body:{...args,background:false},auto:null},
  ])
 }finally{await server.stop(true)}
})

test.each(['auto','foreground'])('HTTP %s remote progress needs both SSE and a token, and accepts a legacy JSON broker without retry',async mode=>{
 const requests:{stream:boolean;args:unknown;auto:string|null}[]=[]
 const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  const stream=req.headers.get('accept')==='application/x-ndjson'
  requests.push({stream,args:await req.json(),auto:req.headers.get('x-tern-remote-auto')})
  if(!stream||requests.length===2)return Response.json({status:'legacy'})
  return new Response('{"progress":"executing","host":"win"}\n{"result":{"status":"completed"}}\n',{headers:{'content-type':'application/x-ndjson; charset=utf-8'}})
 }})
 try{
  const env={mcpBroker:{url:server.url.origin,token:'test',signal:new AbortController().signal}}
  const args={host:'win',argv:['echo','ok'],cwd:'/work',env:{MODE:'test'},background:mode==='auto'?undefined:false}
  const payload=JSON.stringify(rpc('tools/call',{name:'remote_exec',arguments:args,_meta:{progressToken:'run'}}))
  const accept='application/json, text/event-stream'
  async function events(){
   const response=await handleMcpHttp(payload,env,accept)
   expect(response.headers.get('content-type')).toContain('text/event-stream')
   return (await response.text()).trim().split('\n\n').map(event=>JSON.parse(event.slice('data: '.length)))
  }
  const messages=await events()
  expect(messages).toHaveLength(2)
  expect(messages[0]).toEqual({jsonrpc:'2.0',method:'notifications/progress',params:{progressToken:'run',progress:1,message:'executing: win'}})
  expect(messages[1].id).toBe(1)
  expect(data(messages[1].result)).toEqual({status:'completed'})
  const legacy=await events()
  expect(legacy).toHaveLength(1)
  expect(data(legacy[0].result)).toEqual({status:'legacy'})
  for(const response of [
   await handleMcpHttp(payload,env),
   await handleMcpHttp(payload,env,'application/json, text/event-stream;q=0'),
   await handleMcpHttp(JSON.stringify(call('remote_exec',args)),env,accept),
  ]){
   expect(response.headers.get('content-type')).toContain('application/json')
   expect(data((await response.json()).result)).toEqual({status:'legacy'})
  }
  expect(requests).toEqual([true,true,false,false,false].map(stream=>({stream,args:{...args,background:mode==='auto'},auto:mode==='auto'?'1':null})))
 }finally{await server.stop(true)}
})

test('broker advertises HTTP MCP in broker.json and health',async()=>{
 const b=await start()
 expect(JSON.parse(readFileSync(join(dir!,'broker.json'),'utf8'))).toMatchObject({url:b.url,mcpHttp:true})
 const health=await fetch(b.url+'/health',{headers:bearer(b.token)})
 expect(await health.json()).toMatchObject({ok:true,mcpHttp:true})
})

test('HTTP MCP accepts only bearer credentials and returns JSON-RPC responses or empty notifications',async()=>{
 const b=await start(),url=b.url+'/mcp',auth=bearer(b.token)
 for(const method of ['GET','DELETE']){
  const r=await fetch(url,{method})
  expect(r.status).toBe(405)
  expect(r.headers.get('allow')).toBe('POST')
 }
 for(const headers of [{},bearer('bad'),bearer(b.hostToken)]){
  expect((await post(url,headers,rpc('ping'))).status).toBe(401)
 }
 expect((await post(url+'?token='+b.token,{},rpc('ping'))).status).toBe(401)
 expect((await post(url,{...auth,origin:'https://example.org'},rpc('ping'))).status).toBe(403)
 const bad=await post(url,auth,'{')
 expect(bad.status).toBe(400)
 expect(await bad.json()).toMatchObject({jsonrpc:'2.0',id:null,error:{code:-32700}})
 const mixed=await post(url,auth,[initialized,rpc('ping',{},0),rpc('unknown',{},'q')])
 expect(await mixed.json()).toMatchObject([{id:0,result:{}},{id:'q',error:{code:-32601}}])
 expect((await post(url,auth,[initialized])).status).toBe(202)
})

async function withTab(run:(env:NodeJS.ProcessEnv,url:string,auth:Record<string,string>,b:Broker)=>Promise<void>){
 const b=await start()
 const env:NodeJS.ProcessEnv={TERN_ORCH_BROKER:join(dir!,'broker.json'),TERN_ORCH_CONNECTION:'tab',TERN_ORCH_VISUAL_HINT:'1'}
 const relay=foregroundJobs(env,()=>{})
 try{await run(env,env.TERN_ORCH_MCP_URL!,bearer(env.TERN_ORCH_MCP_TOKEN!),b)}
 finally{await relay.close()}
}

test('disabling the MCP relay clears inherited credentials and preserves job publishing',async()=>{
 const env:NodeJS.ProcessEnv={...relayEnv}
 let refreshes=0
 const jobs=foregroundJobs(env,()=>refreshes++,{mcpRelay:false})
 try{
  expect(env).not.toHaveProperty('TERN_ORCH_MCP_URL')
  expect(env).not.toHaveProperty('TERN_ORCH_MCP_TOKEN')
  const {origin}=new URL(env.TERN_ORCH_JOB_SINK!)
  for(const path of ['/mcp',new URL(relayEnv.TERN_ORCH_MCP_URL).pathname]){
   expect((await post(origin+path,bearer(relayEnv.TERN_ORCH_MCP_TOKEN),rpc('ping'))).status).toBe(404)
  }
  const job:BackgroundJob={id:'job',sessionId:'s',kind:'terminal',label:'build',startedAt:1,status:'running',output:'',cancellable:false}
  jobs.select('s')
  const publish=jobPublisher(env.TERN_ORCH_JOB_SINK)!
  await publish('s',[job])
  expect(refreshes).toBe(1)
  expect(jobs.jobs()).toEqual([job])
 }finally{await jobs.close()}
})

test('relay validates Host and Origin independently against its bound loopback port',()=>withTab(async(_,url,auth)=>{
 const {port}=new URL(url)
 const status=async(headers:Record<string,string>)=>(await post(url,{...auth,...headers},rpc('ping'))).status
 const foreign='outside.example:'+port
 expect(await status({host:foreign,origin:'http://'+foreign})).toBe(403)
 expect(await status({host:foreign})).toBe(403)
 expect(await status({host:'localhost:0'})).toBe(403)
 for(const origin of ['http://'+foreign,'http://localhost:0','https://localhost:'+port,'null']){
  expect(await status({origin})).toBe(403)
 }
 for(const alias of ['127.0.0.1','localhost','[::1]']){
  expect(await status({host:alias+':'+port})).toBe(200)
  expect(await status({origin:'http://'+alias+':'+port})).toBe(200)
 }
}))

test('HTTP initialization uses tab guidance even with different broker visuals and emoji settings',()=>withTab(async(env,url,auth)=>{
 const previous={TERN_EMOJI_GUIDANCE:process.env.TERN_EMOJI_GUIDANCE,TERN_ORCH_VISUALS:process.env.TERN_ORCH_VISUALS}
 const initialize=()=>client(url,auth)(rpc('initialize'))
 try{
  process.env.TERN_EMOJI_GUIDANCE='Broker only: :brokerwave:'
  process.env.TERN_ORCH_VISUALS='1'
  env.TERN_ORCH_VISUALS='0'
  delete env.TERN_EMOJI_GUIDANCE
  expect(await initialize()).not.toHaveProperty('instructions')
  env.TERN_EMOJI_GUIDANCE='Tab % 雪. Custom chat emojis: :tabwave: (hello, world)'
  const emojiOnly=(await initialize()).instructions
  expect(emojiOnly).toBe(env.TERN_EMOJI_GUIDANCE)
  expect(emojiOnly).not.toContain('var(--accent)')
  env.TERN_ORCH_VISUALS='1'
  env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS=join(process.cwd(),'skill','visuals')
  expect((await initialize()).instructions).toBe(emojiOnly)
  process.env.TERN_ORCH_VISUALS='0'
  delete env.TERN_ORCH_VISUALS
  delete env.TERN_EMOJI_GUIDANCE
  const defaults=(await initialize()).instructions
  expect(defaults).toContain('var(--accent)')
  expect(defaults).not.toContain(':brokerwave:')
  env.TERN_ORCH_VISUAL_HINT='0'
  expect(await initialize()).not.toHaveProperty('instructions')
 }finally{
  for(const [key,value] of Object.entries(previous)){
   if(value===undefined)delete process.env[key]
   else process.env[key]=value
  }
 }
}))

test('initialize negotiates a supported version for subsequent HTTP requests',async()=>{
 const b=await start(),url=b.url+'/mcp',auth=bearer(b.token)
 const requested='2099-01-01'
 const {protocolVersion}=await client(url,auth)(rpc('initialize',{protocolVersion:requested}))
 expect(protocolVersion).toBe('2025-11-25')
 const ping=(version:string)=>post(url,{...auth,'MCP-Protocol-Version':version},rpc('ping'))
 expect((await ping(protocolVersion)).status).toBe(200)
 expect((await ping(requested)).status).toBe(400)
})

test('broker and relay reject malformed and unsupported MCP protocol versions',()=>withTab(async(_,url,auth,b)=>{
 for(const [endpoint,credentials] of [[b.url+'/mcp',bearer(b.token)],[url,auth]] as const){
  const ping=async(version:string)=>(await post(endpoint,{...credentials,'MCP-Protocol-Version':version},rpc('ping'))).status
  for(const version of ['invalid','2099-01-01','2025-03-26, 2025-06-18'])expect(await ping(version)).toBe(400)
  for(const version of ['2025-03-26','2025-06-18','2025-11-25'])expect(await ping(version)).toBe(200)
 }
}))

test('JSON-RPC responses receive empty acknowledgments and are omitted from batch replies',async()=>{
 const b=await start(),url=b.url+'/mcp',auth=bearer(b.token)
 const responses=[{jsonrpc:'2.0',id:1,result:null},{jsonrpc:'2.0',id:2,error:{code:-32601,message:'Missing'}}]
 for(const body of [...responses,responses]){
  const r=await post(url,auth,body)
  expect(r.status).toBe(202)
  expect(await r.text()).toBe('')
 }
 const mixed=await post(url,auth,[...responses,rpc('ping',{},3)])
 expect(await mixed.json()).toEqual([{jsonrpc:'2.0',id:3,result:{}}])
})

test('MCP delegate advises once when a second worker is active under the same coordinator',async()=>{
 const b=await start()
 const binding=b.attachCoordinator({pane:'p',windowKey:'win',connection:'conn',provider:'codex',sessionId:'s'})
 const send=client(b.url+'/mcp',{...bearer(b.token),'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation)})
 const delegate=async(task:string)=>data(await send(call('delegate_task',{task,client_request_id:task})))
 const done=await delegate('Research')
 expect(done).not.toHaveProperty('coordination')
 b.reportDone(done.worker_id,done.dispatch_id,{outcome:'done',subject:'Finished',summary:'Research complete'})
 await b.delegate({task:'Foreign'},b.attachCoordinator({pane:'other',windowKey:'win',connection:'other',provider:'codex',sessionId:'other'}))
 const first=await delegate('Implement')
 expect(first).not.toHaveProperty('coordination')
 const second=await delegate('Review')
 expect(second.coordination).toMatch(/^2 workers run together.*send_to_worker.*never to announce edits.*list_agents/)
 expect(second.next).toBe(first.next)
 expect(second.next).toContain('Completion will wake this chat automatically.')
 expect(await delegate('Review')).toEqual({
  worker_id:second.worker_id,dispatch_id:second.dispatch_id,status:'running',idempotent_replay:true,next:first.next,
 })
})

test('worker and coordinator MCP tools are scoped to the authenticated role and active worker',async()=>{
 const tokens=new Map<string,string>()
 const b=await start((w,_,opts)=>{
  tokens.set(w.id,opts.dispatchToken!)
  const runtime={async start(){},async stop(){}}
  return w.name==='Second'?{...runtime,async peerTurn(){return 'Check source.ts'}}:runtime
 })
 const binding=b.attachCoordinator({pane:'p',windowKey:'win',connection:'conn',provider:'codex',sessionId:'s'})
 const first=await b.delegate({task:'First'},binding),second=await b.delegate({task:'Second',name:'Second'},binding)
 const foreign=await b.delegate({task:'Foreign'},b.attachCoordinator({pane:'other',windowKey:'win',connection:'other',provider:'codex',sessionId:'other'}))
 const url=b.url+'/mcp',token=tokens.get(first.worker_id)!
 const worker={...bearer(token),'x-tern-worker-id':first.worker_id}
 const coord={...bearer(b.token),'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation)}
 for(const headers of [coord,worker]){
  const send=client(url,headers)
  const result=await send(rpc('initialize',{protocolVersion:'2025-03-26'}))
  expect(result).toMatchObject({protocolVersion:'2025-03-26',serverInfo:{name:'tern-orchestration'},capabilities:{tools:{}}})
  const ack=await post(url,headers,initialized)
  expect(ack.status).toBe(202)
  expect(await ack.text()).toBe('')
  expect(await send(rpc('ping'))).toEqual({})
  const tools=(await send(rpc('tools/list'))).tools.map((tool:any)=>tool.name)
  if(headers===coord){
   expect(tools).not.toContain('answer_worker')
   expect(tools).toContain('list_agents')
   expect(tools.slice(-4)).toEqual(['list_hosts','remote_exec','remote_job','remote_transfer'])
   const invalid=await send(call('remote_exec',{host:'win',argv:['x'],cwd:'/tmp',background:null}))
   expect(invalid.isError).toBe(true)
   expect(invalid.content[0].text).toContain('invalid background')
   expect(data(await send(call('list_agents')))).toHaveProperty('workers')
   expect((await send(call('report_done'))).isError).toBe(true)
   expect(data(await send(call('render_widget',{kind:'doc',title:'Shared',spec:{text:'Hello'}})))).toMatchObject({ok:true,kind:'doc',title:'Shared'})
  }else{
   expect(tools).toEqual(['report_done','ask_coordinator','report_progress','render_widget','annotate_chat','list_agents','read_worker','message_worker'])
   expect((await send(call('delegate_task',{task:'Forbidden'}))).isError).toBe(true)
   expect(data(await send(call('list_agents')))).toEqual({workers:[{id:second.worker_id,name:'Second',agent:b.store.worker(second.worker_id)!.agent,status:'running'}]})
   expect(data(await send(call('read_worker',{worker_id:second.worker_id})))).toMatchObject({worker_id:second.worker_id,name:'Second'})
   for(const id of [first.worker_id,foreign.worker_id,'missing']){
    expect((await send(call('read_worker',{worker_id:id}))).isError).toBe(true)
    expect((await send(call('message_worker',{to:id,message:'Forbidden'}))).isError).toBe(true)
   }
   expect(data(await send(call('message_worker',{to:'Second',message:'Which files?'})))).toMatchObject({worker_id:second.worker_id,delivery:'queued'})
   const fromSecond=client(url,{...bearer(tokens.get(second.worker_id)!),'x-tern-worker-id':second.worker_id})
   const unsupported=data(await fromSecond(call('message_worker',{to:first.worker_id,message:'Can you review?'})))
   expect(unsupported).toMatchObject({worker_id:first.worker_id,delivery:'unavailable',reason:'Worker does not support side turns'})
   expect((await send(call('remote_exec',{host:'win',argv:['x'],cwd:'/tmp'}))).isError).toBe(true)
  }
 }
 const send=client(url,worker)
 for(const headers of [bearer(token),{...worker,'x-tern-worker-id':second.worker_id},{...worker,'x-tern-dispatch-id':second.dispatch_id}]){
  expect((await post(url,headers,rpc('tools/list'))).status).toBe(403)
 }
 for(const spoof of [{worker_id:second.worker_id},{dispatch_id:second.dispatch_id}]){
  expect((await send(call('report_progress',{...spoof,text:'Wrong worker'}))).isError).toBe(true)
  expect((await send(call('message_worker',{...spoof,to:'Second',message:'Wrong worker'}))).isError).toBe(true)
  expect((await send(call('render_widget',{...spoof,kind:'doc',title:'Wrong',spec:{text:'x'}}))).isError).toBe(true)
  expect((await send(call('annotate_chat',{...spoof,quote:'Q',badge:'B',note:'N'}))).isError).toBe(true)
 }
 expect(data(await send(call('report_progress',{text:'Working'})))).toEqual({ok:true,dispatch_id:first.dispatch_id})
 const widget=data(await send(call('render_widget',{kind:'doc',title:'Worker note',placement:'side',spec:{text:'Hi'}})))
 expect(widget).toEqual({ok:true,widget_id:expect.stringMatching(/^a_[0-9a-f]{16}$/),kind:'doc',title:'Worker note',placement:'inline'})
 expect(data(await send(call('annotate_chat',{quote:'Worker output',badge:'Check',note:'Review',target:'self'})))).toMatchObject({ok:true})
 const ask=send(call('ask_coordinator',{question:'Ready?',dispatch_id:first.dispatch_id}))
 for(let i=0;i<200&&!b.store.hasPendingQuestion(first.worker_id);i++)await Bun.sleep(10)
 const [question]=b.store.pendingQuestionsForWorker(first.worker_id)
 b.replyToWorker(question.id,'yes')
 expect(data(await ask)).toEqual({answer:'yes'})
 expect(data(await send(call('report_done',{outcome:'done',subject:'Complete',summary:'Finished'})))).toEqual({ok:true,dispatch_id:first.dispatch_id})
 expect((await post(url,worker,rpc('tools/list'))).status).toBe(401)
 expect((await post(url,worker,call('message_worker',{to:'Second',message:'Late'}))).status).toBe(401)
 expect((await post(url,worker,call('render_widget',{kind:'doc',title:'Late',spec:{text:'x'}}))).status).toBe(401)
 expect((await post(url,worker,call('annotate_chat',{quote:'Q',badge:'B',note:'N'}))).status).toBe(401)
 expect(b.store.worker(second.worker_id)?.status).toBe('running')
})

test('coordinator MCP reference promotes an active worker widget without duplicating it',async()=>{
 const tokens=new Map<string,string>()
 const b=await start((w,_,opts)=>{
  tokens.set(w.id,opts.dispatchToken!)
  return {async start(){},async stop(){}}
 })
 const binding=b.attachCoordinator({pane:'p',windowKey:'win',connection:'conn',provider:'codex',sessionId:'s'})
 const first=await b.delegate({task:'Visual'},binding)
 const url=b.url+'/mcp',worker={...bearer(tokens.get(first.worker_id)!),'x-tern-worker-id':first.worker_id}
 const coord={...bearer(b.token),'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation)}
 const receipt=data(await client(url,worker)(call('render_widget',{kind:'doc',title:'Worker note',spec:{text:'Review'}})))
 expect(receipt).toEqual({ok:true,widget_id:expect.stringMatching(/^a_[0-9a-f]{16}$/),kind:'doc',title:'Worker note',placement:'inline'})
 const send=client(url,coord)
 expect(data(await send(call('render_widget',{kind:'reference',widget_id:receipt.widget_id})))).toEqual({ok:true,widget_id:receipt.widget_id,kind:'doc',title:'Worker note',placement:'inline'})
 expect(data(await send(call('render_widget',{kind:'reference',widget_id:receipt.widget_id,placement:'side'})))).toEqual({ok:true,widget_id:receipt.widget_id,kind:'doc',title:'Worker note',placement:'side'})
 expect(b.store.getWidget(receipt.widget_id)).toMatchObject({promoted:true,placement:'side',workerId:first.worker_id,dispatchId:first.dispatch_id})
 expect((await send(call('render_widget',{kind:'reference',widget_id:'a_0000000000000000'}))).isError).toBe(true)
})

test.each(['legacy','stale'])('tab relay serves MCP via REST for a %s broker advertisement',async mode=>{
 dir=mkdtempSync(join(tmpdir(),'orch-http-legacy-'))
 const token=crypto.randomUUID(),requests:string[]=[]
 const legacy=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  const url=new URL(req.url)
  requests.push(url.pathname)
  if(req.headers.get('authorization')!=='Bearer '+token)return new Response(null,{status:401})
  if(url.pathname==='/api/agents'&&req.method==='GET')return Response.json({
   pane:url.searchParams.get('pane'),window:url.searchParams.get('window_key'),
   boundPane:req.headers.get('x-tern-pane'),connection:req.headers.get('x-tern-connection'),generation:req.headers.get('x-tern-generation'),
  })
  if(url.pathname==='/api/delegate'&&req.method==='POST'){
   const body=await req.json() as {cwd?:string;task?:string}
   return Response.json({worker_id:'w_1111111111111111',cwd:body.cwd,task:body.task})
  }
  if(url.pathname==='/api/handoff'&&req.method==='POST'){
   const body=await req.json() as {cwd?:string;agent?:string}
   return Response.json({handoff_id:'h_1111111111111111',cwd:body.cwd,agent:body.agent})
  }
  return new Response('Not Found',{status:404})
 }})
 const env:NodeJS.ProcessEnv={TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_WINDOW_PANE:'p1',TERN_WINDOW_KEY:'win',
  TERN_ORCH_CONNECTION:'tab',TERN_ORCH_GENERATION:'7',TERN_EMOJI_GUIDANCE:'Host hint: :legacywave:',TERN_ORCH_VISUALS:'0',TERN_ORCH_VISUAL_HINT:'1'}
 let relay:ReturnType<typeof foregroundJobs>|undefined
 try{
  let trackedCwd=dir
  writeFileSync(env.TERN_ORCH_BROKER!,JSON.stringify({url:legacy.url.origin,token,...(mode==='stale'?{mcpHttp:true}:{})}))
  relay=foregroundJobs(env,()=>{},{cwd:()=>trackedCwd})
  const url=env.TERN_ORCH_MCP_URL!,auth=bearer(env.TERN_ORCH_MCP_TOKEN!),send=client(url,auth)
  expect((await post(url,{},rpc('ping'))).status).toBe(401)
  expect((await post(url,{...auth,origin:'https://example.org'},rpc('ping'))).status).toBe(403)
  expect((await post(url,{...auth,'mcp-protocol-version':'invalid'},rpc('ping'))).status).toBe(400)
  expect(requests).toEqual([])
  const init=await send(rpc('initialize',{protocolVersion:'2025-06-18'}))
  expect(init.protocolVersion).toBe('2025-06-18')
  expect(init.instructions).toContain(':legacywave:')
  expect(init.instructions).not.toContain('var(--accent)')
  expect(requests).toEqual(mode==='stale'?['/mcp']:[])
  const ack=await post(url,auth,initialized)
  expect(ack.status).toBe(202)
  expect(await ack.text()).toBe('')
  expect(await send(rpc('ping'))).toEqual({})
  expect((await send(rpc('tools/list'))).tools.map((tool:any)=>tool.name).slice(-4)).toEqual(['list_hosts','remote_exec','remote_job','remote_transfer'])
  const bad=await post(url,auth,'{')
  expect(bad.status).toBe(400)
  expect(await bad.json()).toMatchObject({error:{code:-32700}})
  expect(await (await post(url,auth,[initialized,rpc('ping')])).json()).toEqual([{jsonrpc:'2.0',id:1,result:{}}])
  expect(data(await send(call('list_agents')))).toEqual({pane:'p1',window:'win',boundPane:'p1',connection:'tab',generation:'7'})
  expect(trackedCwd).not.toBe(process.cwd())
  expect(data(await send(call('delegate_task',{task:'Check cwd'})))).toMatchObject({worker_id:'w_1111111111111111',cwd:trackedCwd,task:'Check cwd'})
  trackedCwd=join(dir,'nested')
  expect(data(await send(call('handoff_session',{agent:'codex'})))).toMatchObject({handoff_id:'h_1111111111111111',cwd:trackedCwd,agent:'codex'})
  expect(requests.filter(path=>path!=='/mcp')).toEqual(['/api/agents','/api/delegate','/api/handoff'])
  if(mode==='legacy')expect(requests).toEqual(['/api/agents','/api/delegate','/api/handoff'])
 }finally{
  await relay?.close()
  await legacy.stop(true)
 }
})

test('a tab relay authenticates locally and follows a restarted broker with a new token and port',async()=>{
 const first=await start()
 const binding={pane:'pane-1',windowKey:'window',connection:'tab-1',sessionId:'session',provider:'codex',cwd:dir}
 const env:NodeJS.ProcessEnv={TERN_ORCH_BROKER:join(dir!,'broker.json'),TERN_WINDOW_PANE:binding.pane,
  TERN_WINDOW_KEY:binding.windowKey,TERN_ORCH_CONNECTION:binding.connection,TERN_ORCH_VISUAL_HINT:'1'}
 const relay=foregroundJobs(env,()=>{})
 try{
  const url=env.TERN_ORCH_MCP_URL!,auth=bearer(env.TERN_ORCH_MCP_TOKEN!),send=client(url,auth)
  expect((await post(url,{},rpc('ping'))).status).toBe(401)
  expect((await post(url,bearer(first.token),rpc('ping'))).status).toBe(401)
  expect((await fetch(url)).status).toBe(405)
  expect((await post(url,auth,initialized)).status).toBe(202)
  expect((await post(url,auth,'[')).status).toBe(400)
  const ready=first.attachCoordinator(binding)
  expect((await send(rpc('initialize'))).instructions).toBeTruthy()
  env.TERN_ORCH_GENERATION=String(ready.generation+1)
  expect((await send(call('list_agents'))).isError).toBe(true)
  env.TERN_ORCH_GENERATION=String(ready.generation)
  expect(data(await send(call('list_agents')))).toHaveProperty('workers')
  await first.stop()
  const down=await post(url,auth,rpc('ping'))
  expect(down.status).toBe(503)
  expect(await down.json()).toMatchObject({id:1,error:{code:-32000}})
  const second=await start()
  expect(second.url).not.toBe(first.url)
  expect(second.token).not.toBe(first.token)
  delete env.TERN_ORCH_GENERATION
  const attached=second.attachCoordinator(binding)
  const receipt=data(await send(call('delegate_task',{task:'After restart'})))
  expect(second.store.worker(receipt.worker_id)).toMatchObject({pane:binding.pane,windowKey:binding.windowKey,coordinatorId:attached.id,cwd:dir})
 }finally{await relay.close()}
})

function adapter(http?:boolean){
 return [process.execPath,'-e',`
  import {createInterface} from 'node:readline'
  const agentCapabilities=${JSON.stringify({loadSession:true,mcpCapabilities:http===undefined?undefined:{http}})}
  const opens=[],prompts=[]
  const relay=[process.env.TERN_ORCH_MCP_URL,process.env.TERN_ORCH_MCP_TOKEN]
  for await(const line of createInterface({input:process.stdin})){
   const {id,method,params}=JSON.parse(line)
   let result={}
   if(method==='initialize')result={protocolVersion:1,agentCapabilities}
   if(['session/new','session/load','session/resume','session/fork'].includes(method)){
    opens.push({method,params})
    result={sessionId:'s1',servers:params.mcpServers,modes:{currentModeId:'ask',availableModes:[{id:'ask'}]}}
   }
   if(method==='session/prompt'){prompts.push(params.sessionId);result={stopReason:'end_turn'}}
   if(method==='test/state')result={opens,prompts,relay}
   if(id!==undefined)console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
  }
 `]
}

const relayEnv={TERN_ORCH_MCP_URL:'http://127.0.0.1:4111/mcp/tab',TERN_ORCH_MCP_TOKEN:'tab-token'}
test('HTTP relay honors validated per-open visual hints over launch env without re-enabling disabled visuals',()=>withTab(async(env,url,auth)=>{
 const init=async(hint?:string)=>{
  const headers=hint===undefined?auth:{...auth,'x-tern-visual-hint':hint}
  const response=await post(url,headers,rpc('initialize'))
  expect(response.status).toBe(200)
  return (await response.json()).result
 }
 env.TERN_ORCH_VISUAL_HINT='0'
 expect(await init()).not.toHaveProperty('instructions')
 expect(await init('true')).not.toHaveProperty('instructions')
 expect((await init('1')).instructions).toContain('var(--accent)')
 env.TERN_ORCH_VISUAL_HINT='1'
 expect(await init('0')).not.toHaveProperty('instructions')
 expect((await init('2')).instructions).toContain('var(--accent)')
 expect((await init('01')).instructions).toContain('var(--accent)')
 env.TERN_ORCH_VISUALS='0'
 env.TERN_ORCH_VISUAL_HINT='0'
 env.TERN_EMOJI_GUIDANCE='Host hint: :hintwave:'
 const emojiOnly=(await init('1')).instructions
 expect(emojiOnly).toContain(':hintwave:')
 expect(emojiOnly).not.toContain('var(--accent)')
 delete env.TERN_EMOJI_GUIDANCE
 expect(await init('1')).not.toHaveProperty('instructions')
}))

test('stdio MCP entries preserve launch placeholders for visuals, emoji and Copilot dirs',()=>{
 const entry=mcpEntry(process.execPath,join(process.cwd(),'src','cli.ts'))
 expect(entry.env).toEqual({
  TERN_PANE:'${TERN_PANE}',TERN_WINDOW_KEY:'${TERN_WINDOW_KEY}',TERN_ORCH_BROKER:'${TERN_ORCH_BROKER}',
  TERN_ORCH_CONNECTION:'${TERN_ORCH_CONNECTION}',TERN_ORCH_VISUAL_HINT:'${TERN_ORCH_VISUAL_HINT}',
  TERN_ORCH_VISUALS:'${TERN_ORCH_VISUALS}',TERN_EMOJI_GUIDANCE:'${TERN_EMOJI_GUIDANCE}',
  COPILOT_CUSTOM_INSTRUCTIONS_DIRS:'${COPILOT_CUSTOM_INSTRUCTIONS_DIRS}',
 })
 const window=readFileSync(join(process.cwd(),'plugin','window.luau'),'utf8')
 for(const name of ['TERN_ORCH_VISUALS','TERN_EMOJI_GUIDANCE','COPILOT_CUSTOM_INSTRUCTIONS_DIRS'])
  expect(window).toContain(name+' = "${'+name+'}"')
})

test('cached visual instructions refresh when the instruction file changes',()=>{
 const file=join(process.cwd(),'skill','visuals','.github','instructions','tern.instructions.md')
 const original=readFileSync(file,'utf8')
 const marker='Cache refresh marker '+Date.now()
 try{
  const before=visualGuidance({TERN_ORCH_VISUALS:'1'})
  expect(before).toContain('var(--accent)')
  writeFileSync(file,original+'\n'+marker+'\n')
  const updated=visualGuidance({TERN_ORCH_VISUALS:'1'})
  expect(updated).toContain(marker)
  expect(updated).not.toBe(before)
  writeFileSync(file,original)
  expect(visualGuidance({TERN_ORCH_VISUALS:'1'})).toBe(before)
 }finally{writeFileSync(file,original)}
})

test('Copilot opt-out strips only the owned instruction directory and keeps user dirs',()=>{
 const root=resolve('skill','visuals')
 const before=process.env.TERN_ORCH_VISUALS
 try{
  process.env.TERN_ORCH_VISUALS='1'
  for(const [original,expected] of [
   [`first,${root},second`,'first,second'],
   [`first,  ${root}  ,second`,'first,second'],
   [root,undefined],
   ['existing','existing'],
  ] as const){
   const env:NodeJS.ProcessEnv={COPILOT_CUSTOM_INSTRUCTIONS_DIRS:original,TERN_ORCH_VISUALS:'0'}
   configureVisuals(env,'copilot',join(process.cwd(),'shims'))
   expect(env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS).toBe(expected)
  }
  const enabled:NodeJS.ProcessEnv={COPILOT_CUSTOM_INSTRUCTIONS_DIRS:'first',TERN_ORCH_VISUALS:'1'}
  configureVisuals(enabled,'copilot',join(process.cwd(),'shims'))
  expect(enabled.COPILOT_CUSTOM_INSTRUCTIONS_DIRS).toBe('first,'+root)
  enabled.TERN_ORCH_VISUALS='0'
  configureVisuals(enabled,'copilot',join(process.cwd(),'shims'))
  expect(enabled.COPILOT_CUSTOM_INSTRUCTIONS_DIRS).toBe('first')
 }finally{
  if(before===undefined)delete process.env.TERN_ORCH_VISUALS
  else process.env.TERN_ORCH_VISUALS=before
 }
})

test('visual adapter detection accepts legitimate extra args and rejects login/version invocations',()=>{
 const codex=join('install','node_modules','@agentclientprotocol','codex-acp','dist','index.js')
 const claude=codex.replace('codex-acp','claude-agent-acp')
 expect(isVisualAdapter('codex',[codex,'--client-name','Tern'])).toBe(true)
 expect(isVisualAdapter('claude',[claude,'--hide-claude-auth'])).toBe(true)
 expect(isVisualAdapter('codex',[codex,'--version'])).toBe(false)
 expect(isVisualAdapter('codex',[codex,'version'])).toBe(false)
 expect(isVisualAdapter('codex',[codex,'login'])).toBe(false)
 expect(isVisualAdapter('claude',[claude,'--cli','auth','login'])).toBe(false)
 expect(isVisualAdapter('claude',[claude,'--cli','--help'])).toBe(false)
 expect(isVisualAdapter('agy',['acp','--sandbox','--log-file','x'])).toBe(true)
 expect(isVisualAdapter('agy',['acp','--version'])).toBe(false)
 expect(isVisualAdapter('agy',['acp','--login'])).toBe(false)
})

test('direct visual bridge passthrough strips relay credentials',()=>{
 const inspect='console.log(JSON.stringify([process.env.TERN_ORCH_MCP_URL,process.env.TERN_ORCH_MCP_TOKEN]))'
 const child=Bun.spawnSync([process.execPath,join(process.cwd(),'src','cli.ts'),'visual-bridge','devin','--',process.execPath,'-e',inspect],{
  env:{...process.env,...relayEnv,TERN_ORCH_CONNECTION:undefined},stdout:'pipe',stderr:'pipe',windowsHide:true,
 })
 expect(child.exitCode).toBe(0)
 expect(JSON.parse(child.stdout.toString())).toEqual([null,null])
})

async function workerSession(agent:string,http?:boolean,load=false,legacy=false){
 const b=await start((worker,hooks,opts)=>new AcpWorkerRuntime(
  load?{...worker,acpSessionId:'s1'}:worker,hooks,{...opts,...(legacy?{mcpHttp:undefined}:{}),command:adapter(http)},
 ))
 const previous={TERN_ORCH_MCP_URL:process.env.TERN_ORCH_MCP_URL,TERN_ORCH_MCP_TOKEN:process.env.TERN_ORCH_MCP_TOKEN}
 Object.assign(process.env,relayEnv)
 try{
  const receipt=await b.delegate({task:'Run',agent,mode:'ask'})
  const runtime=b.runtimes.get(receipt.worker_id) as AcpWorkerRuntime
  const state=async()=>{
   for(let i=0;i<300&&runtime.executing;i++)await Bun.sleep(10)
   expect(runtime.executing).toBe(false)
   expect(b.store.worker(receipt.worker_id)?.error).toBeFalsy()
   return runtime.client!.request('test/state')
  }
  const {opens,prompts,relay}=await state()
  expect(relay).toEqual([null,null])
  expect(opens).toHaveLength(1)
  expect(opens[0].method).toBe(load?'session/load':'session/new')
  expect(prompts).toEqual(['s1'])
  expect(opens[0].params.mcpServers).toHaveLength(1)
  return {b,receipt,state,server:opens[0].params.mcpServers[0]}
 }finally{
  for(const [key,value] of Object.entries(previous)){
   if(value===undefined)delete process.env[key]
   else process.env[key]=value
  }
 }
}

test.each(['new','load'])('headless HTTP session/%s keeps its scoped token across follow-up dispatches',async method=>{
 const {b,receipt,state,server}=await workerSession('codex',true,method==='load')
 const {worker_id,dispatch_id}=receipt
 expect(server).toEqual({type:'http',name:'tern-orchestration',url:b.url+'/mcp',headers:[
  {name:'Authorization',value:expect.stringMatching(/^Bearer .+/)},
  {name:'x-tern-worker-id',value:worker_id},{name:'x-tern-dispatch-id',value:dispatch_id},
 ]})
 const send=client(server.url,Object.fromEntries(server.headers.map(({name,value}:any)=>[name,value])))
 const report={outcome:'done',subject:'Complete',summary:'Finished'}
 expect(data(await send(call('report_done',{...report,dispatch_id})))).toEqual({ok:true,dispatch_id})
 const next=await b.sendToWorker(worker_id,'Again')
 if(next.delivery!=='started')throw new Error('Follow-up did not start')
 expect(next.dispatch_id).not.toBe(dispatch_id)
 const {opens,prompts}=await state()
 expect(opens).toHaveLength(1)
 expect(prompts).toEqual(['s1','s1'])
 expect((await send(call('report_done',{...report,dispatch_id}))).isError).toBe(true)
 expect(data(await send(call('report_progress',{text:'Again',dispatch_id:next.dispatch_id})))).toEqual({ok:true,dispatch_id:next.dispatch_id})
 expect(data(await send(call('report_done',{...report,dispatch_id:next.dispatch_id})))).toEqual({ok:true,dispatch_id:next.dispatch_id})
})

for(const [agent,http,legacy] of [['devin',true],['codex',false],['codex',undefined],['codex',true,true]] as const){
 test(`headless ${agent} with http=${http}${legacy?' on a legacy broker':''} retains the stdio launch`,async()=>{
  const {b,receipt,server}=await workerSession(agent,http,false,legacy)
  expect(server).toEqual({name:'tern-orchestration',command:process.execPath,args:['run',join(process.cwd(),'src','cli.ts'),'mcp'],env:[
   {name:'TERN_ORCH_URL',value:b.url},{name:'TERN_ORCH_DISPATCH_TOKEN',value:expect.any(String)},
   {name:'TERN_ORCH_WORKER_ID',value:receipt.worker_id},{name:'TERN_ORCH_DISPATCH_ID',value:receipt.dispatch_id},
  ]})
 })
}

for(const [agent,http,missing] of [
 ['codex',true],['copilot',true],['devin',true],['copilot',false],['codex',undefined],
 ['codex',true,'TERN_ORCH_MCP_URL'],['copilot',true,'TERN_ORCH_MCP_TOKEN'],
] as const){
 test(`interactive ${agent} with http=${http}${missing?' without '+missing:''} negotiates only the orchestration entry`,async()=>{
  const stdio={name:'tern-orchestration',command:'bun',args:['run','cli.ts','mcp'],env:[]}
  const other={name:'other',command:'custom',args:['unchanged'],env:[]}
  const otherHttp={type:'http',name:'other-http',url:'https://third-party.example/mcp',headers:[{name:'X-Other',value:'keep'}]}
  const useHttp=http&&agent!=='devin'&&!missing
  const run=async(visuals:'0'|'1')=>{
   const input=new PassThrough(),output=new PassThrough()
   const lines=createInterface({input:output})[Symbol.asyncIterator]()
   const env:NodeJS.ProcessEnv={...process.env,...relayEnv,TERN_ORCH_BROKER:'',TERN_ORCH_REMEMBER_MODE:'0',
    TERN_EMOJI_GUIDANCE:undefined,COPILOT_CUSTOM_INSTRUCTIONS_DIRS:undefined,TERN_ORCH_CONNECTION:undefined,
    TERN_ORCH_VISUALS:visuals,TERN_ORCH_VISUAL_HINT:'0'}
   if(missing)env[missing]=undefined
   const opts={env,input,output}
   const running=agent==='copilot'?runCopilotAcpBridge(adapter(http),opts):runVisualBridge(agent,adapter(http),opts)
   let id=0
   const request=async(method:string,params:object={})=>{
    input.write(JSON.stringify(rpc(method,params,++id))+'\n')
    const reply=JSON.parse((await lines.next()).value!)
    expect(reply.id).toBe(id)
    return reply.result
   }
   try{
    const enabled=visuals==='1'
    const expectedStdio=enabled?{...stdio,env:[{name:'TERN_ORCH_VISUAL_HINT',value:'1'}]}:stdio
    const expectedHttp={type:'http',name:stdio.name,url:relayEnv.TERN_ORCH_MCP_URL,
     headers:[{name:'Authorization',value:'Bearer '+relayEnv.TERN_ORCH_MCP_TOKEN},...(enabled?[{name:'x-tern-visual-hint',value:'1'}]:[])]}
    const expected=useHttp?expectedHttp:expectedStdio
    await request('initialize')
    expect((await request('test/state')).relay).toEqual([null,null])
    for(const method of ['session/new','session/load','session/resume','session/fork']){
     const reply=await request(method,{sessionId:'s1',mcpServers:[other,stdio,otherHttp]})
     expect(reply.servers).toEqual([other,expected,otherHttp])
    }
    expect((await request('session/new',{mcpServers:[other,expected,otherHttp]})).servers).toEqual([other,expected,otherHttp])
    if(useHttp)expect((await request('session/new',{mcpServers:[stdio,other,stdio]})).servers).toEqual([expected,other])
    expect((await request('session/new',{mcpServers:[other]})).servers).toEqual([other])
   }finally{
    input.end()
    expect(await running).toBe(0)
    output.end()
   }
  }
  await run('1')
  await run('0')
 })
}
