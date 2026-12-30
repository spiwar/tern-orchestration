import {test,expect} from 'bun:test'
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {roleFor,toolsFor,callTool,handleMcpMessage,type McpEnv} from '../src/mcp-server'
import {cleanEnv} from './helpers/clean-env'

type BrokerRequest={path:string;method:string;headers:Headers;body:any;signal:AbortSignal}
type BrokerResponse=(entry:BrokerRequest)=>unknown|Promise<unknown>
async function withBroker(run:(env:McpEnv,requests:BrokerRequest[])=>Promise<void>,response:BrokerResponse|Record<string,unknown>={ok:true}){
 const dir=mkdtempSync(join(tmpdir(),'orch-mcp-')),path=join(dir,'broker.json'),requests:BrokerRequest[]=[]
 const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  const url=new URL(req.url)
  const entry={path:url.pathname+url.search,method:req.method,headers:req.headers,body:req.method==='POST'?await req.json():undefined,signal:req.signal}
  requests.push(entry)
  if(typeof response==='function'){
   const out=await response(entry)
   return out instanceof Response?out:Response.json(out)
  }
  return Response.json(response)
 }})
 try{
  writeFileSync(path,JSON.stringify({url:server.url.origin,token:'test-token'}))
  await run({TERN_ORCH_BROKER:path},requests)
 }finally{
  await server.stop(true)
  rmSync(dir,{recursive:true,force:true})
 }
}

test('coordinator exposes exactly the coordinator tools with strict remote schemas',()=>{
 expect(roleFor({})).toBe('coordinator')
 const tools=toolsFor('coordinator')
 expect(tools.map(x=>x.name).sort()).toEqual([
  'annotate_chat','delegate_task','handoff_session','list_agents','list_hosts','message_session','read_handoff','read_worker',
  'remote_exec','remote_job','remote_transfer','render_widget','reply_to_worker','send_to_worker','stop_worker',
 ])
 const pins=tools.find(tool=>tool.name==='annotate_chat')!.inputSchema.properties.pins
 expect(pins).toMatchObject({maxItems:8,items:{required:['quote','badge','note'],additionalProperties:false}})
 expect(pins).toEqual(toolsFor('worker').find(tool=>tool.name==='report_done')!.inputSchema.properties.annotations)
 const widget=tools.find(tool=>tool.name==='render_widget')!.inputSchema
 expect(widget.required).toEqual(['kind'])
 expect(widget.anyOf).toEqual([
  {properties:{kind:{const:'reference'}},required:['widget_id']},
  {properties:{kind:{enum:['html','chart','table','stats','carousel','doc','media','view']}},required:['title']},
 ])
 expect(widget.properties).toMatchObject({
  kind:{enum:['html','chart','table','stats','carousel','doc','media','view','reference']},
  title:{type:'string'},widget_id:{type:'string',pattern:'^a_[0-9a-f]{16}$'},summary:{type:'string'},
  placement:{enum:['auto','inline','side'],default:'auto'},height:{type:'integer',minimum:120,maximum:500},html:{type:'string'},spec:{type:'object'},
 })
 const message=tools.find(tool=>tool.name==='message_session')!.inputSchema
 expect(message.required).toEqual(['message'])
 expect(message.properties).toMatchObject({
  to:{type:'string'},message:{type:'string'},reply_to:{type:'string'},client_request_id:{type:'string'},
 })
 const delegate=tools.find(tool=>tool.name==='delegate_task')!
 expect(delegate.inputSchema.required).toEqual(['task'])
 expect(delegate.inputSchema.properties.name.description).toMatch(/CamelCase.*32.*auto/i)
 expect(delegate.inputSchema.properties.effort.type).toBe('string')
 expect(delegate.inputSchema.properties.isolation.enum).toEqual(['current','worktree'])
 expect(delegate.inputSchema.properties).not.toHaveProperty('wait')
 expect(delegate.inputSchema.properties).not.toHaveProperty('timeout_ms')
 expect(tools.find(tool=>tool.name==='list_agents')?.inputSchema.properties).toMatchObject({refresh:{type:'boolean'},agent:{type:'string'}})
 const handoff=tools.find(tool=>tool.name==='handoff_session')!
 expect(handoff.inputSchema.required).toEqual(['agent'])
 expect(handoff.inputSchema.properties.placement.default).toBe('tab')
 expect(tools.find(tool=>tool.name==='read_handoff')?.inputSchema.required).toEqual(['handoff_id'])
 const schema=(name:string)=>tools.find(tool=>tool.name===name)!.inputSchema
 const hosts=schema('list_hosts')
 expect(hosts).toMatchObject({type:'object',additionalProperties:false,required:[],properties:{details:{type:'boolean'},toolchains:{type:'array',items:{type:'string'}}}})
 const exec=schema('remote_exec')
 expect(exec).toMatchObject({
  type:'object',additionalProperties:false,required:['host','argv','cwd'],
  properties:{host:{type:'string'},argv:{type:'array',items:{type:'string'}},cwd:{type:'string'},timeout_ms:{type:'integer',minimum:1},background:{type:'boolean'},client_request_id:{type:'string'},env:{type:'object',additionalProperties:{type:'string'}}},
 })
 expect(exec.properties.background).not.toHaveProperty('default')
 const job=schema('remote_job')
 expect(job).toMatchObject({type:'object',additionalProperties:false,required:['action'],properties:{action:{type:'string',enum:['list','status','wait','output','cancel']},job_id:{type:'string'},offset:{type:'integer',minimum:0},stream:{type:'string',enum:['stdout','stderr']}}})
 const transfer=schema('remote_transfer')
 expect(transfer).toMatchObject({type:'object',additionalProperties:false,required:['source','destination']})
 for(const field of ['source','destination'])expect(transfer.properties[field]).toMatchObject({type:'object',additionalProperties:false,required:['host','path'],properties:{host:{type:'string'},path:{type:'string'}}})
 expect(transfer.properties.source.properties).not.toHaveProperty('folder')
 expect(transfer.properties.destination.properties.folder).toMatchObject({type:'string',enum:['downloads','desktop','documents','']})
 expect(transfer.properties).toMatchObject({strategy:{type:'string',enum:['file','existing','revision','snapshot']},revision:{type:'string'},untracked:{type:'array',items:{type:'string'}},overwrite:{type:'boolean'}})
})
test('worker exposes scoped sibling tools, worker-specific visuals and annotation target',()=>{
 expect(roleFor({TERN_ORCH_WORKER_ID:'w'})).toBe('worker')
 const tools=toolsFor('worker'),coordinator=toolsFor('coordinator')
 expect(tools.map(x=>x.name).sort()).toEqual(['annotate_chat','ask_coordinator','list_agents','message_worker','read_worker','render_widget','report_done','report_progress'])
 const roster=tools.find(tool=>tool.name==='list_agents')!
 expect(roster.inputSchema.properties).toEqual({})
 expect(roster.description).toMatch(/status.*activity.*untrusted/i)
 const message=tools.find(tool=>tool.name==='message_worker')!
 expect(message.description).toMatch(/directly.*unblock.*done.*read_worker/i)
 expect(tools.find(tool=>tool.name==='read_worker')!.inputSchema.required).toEqual(['worker_id'])
 expect(Object.keys(message.inputSchema.properties).sort()).toEqual(['message','reply_to','to'])
 const report=tools.find(tool=>tool.name==='report_done')!
 expect(report.inputSchema.required).toEqual(['outcome','subject','summary'])
 expect(report.inputSchema.properties.dispatch_id.type).toBe('string')
 const widget=tools.find(tool=>tool.name==='render_widget')!,coordWidget=coordinator.find(tool=>tool.name==='render_widget')!
 expect(widget.inputSchema.required).toEqual(['kind','title'])
 expect(widget.inputSchema.properties.kind.enum).toEqual(['html','chart','table','stats','carousel','doc','media','view'])
 expect(widget.inputSchema.properties).not.toHaveProperty('widget_id')
 expect(widget.description).not.toBe(coordWidget.description)
 const annotate=tools.find(tool=>tool.name==='annotate_chat')!,coordAnnotate=coordinator.find(tool=>tool.name==='annotate_chat')!
 expect(annotate.inputSchema.properties.target).toMatchObject({type:'string',enum:['self','coordinator'],default:'self'})
 expect(annotate.inputSchema.properties.pins).toEqual(coordAnnotate.inputSchema.properties.pins)
 expect(annotate.description).not.toBe(coordAnnotate.description)
 expect(coordAnnotate.inputSchema.properties).not.toHaveProperty('target')
})
test('coordinator tool schemas leave ACP permissions to the pane',()=>{
 const tools=toolsFor('coordinator')
 for(const name of ['delegate_task','handoff_session'])for(const field of ['wait','timeout_ms','mode'])expect(tools.find(tool=>tool.name===name)?.inputSchema.properties).not.toHaveProperty(field)
 const send=tools.find(tool=>tool.name==='send_to_worker')!.inputSchema
 expect(send.required).toEqual(['task'])
 expect(send.properties).toMatchObject({mode:{type:'string'},worker_id:{type:'string'},worker_ids:{type:'array',minItems:1,items:{type:'string',minLength:1}}})
 expect(send.properties.worker_ids).not.toHaveProperty('uniqueItems',true)
 expect(send).not.toHaveProperty('anyOf')
})
test('role scoping rejects cross-role tools before any broker call',async()=>{
 await expect(callTool('message_session',{message:'hi'}, {TERN_ORCH_WORKER_ID:'w'})).rejects.toThrow('not available')
 await expect(callTool('delegate_task',{}, {TERN_ORCH_WORKER_ID:'w'} as any)).rejects.toThrow('not available')
 await expect(callTool('send_to_worker',{}, {TERN_ORCH_WORKER_ID:'w'})).rejects.toThrow(/not available/i)
 await expect(callTool('message_worker',{to:'w',message:'hi'}, {})).rejects.toThrow(/not available/i)
 await expect(callTool('report_done',{}, {} as any)).rejects.toThrow('not available')
 await expect(callTool('report_progress',{text:'x'}, {})).rejects.toThrow(/not available/i)
 await expect(callTool('ask_coordinator',{question:'q'}, {})).rejects.toThrow(/not available/i)
 await expect(callTool('answer_worker',{question_id:'q',answer:'yes'}, {})).rejects.toThrow('not available')
 await expect(callTool('wait_for_workers',{}, {})).rejects.toThrow('not available')
 for(const name of ['list_hosts','remote_exec','remote_job','remote_transfer'])await expect(callTool(name,{}, {TERN_ORCH_WORKER_ID:'w'})).rejects.toThrow('not available')
})
test('worker stdio capability separates sender and target without pinning the launch dispatch',async()=>{
 await withBroker(async(env,requests)=>{
  const {url}=JSON.parse(readFileSync(env.TERN_ORCH_BROKER!,'utf8'))
  const worker={...env,TERN_ORCH_WORKER_ID:'sender',TERN_ORCH_DISPATCH_ID:'initial',TERN_ORCH_URL:url,TERN_ORCH_DISPATCH_TOKEN:'scoped'}
  await expect(callTool('list_agents',{}, {...env,TERN_ORCH_WORKER_ID:'sender'})).rejects.toThrow('capability')
  await expect(callTool('list_agents',{refresh:true},worker)).rejects.toThrow('refresh')
  await expect(callTool('read_worker',{worker_id:'sender'},worker)).rejects.toThrow('sibling')
  await expect(callTool('read_worker',{worker_id:'other',offset:-1},worker)).rejects.toThrow('offset')
  for(const fields of [{},{to:['other']},{to:'other',worker_id:'spoof'},{reply_to:'q',dispatch_id:'initial'}]){
   await expect(callTool('message_worker',{...fields,message:'hello'},worker)).rejects.toThrow()
  }
  await callTool('list_agents',{},worker)
  await callTool('read_worker',{worker_id:'other',view:'tools',offset:12},worker)
  await callTool('message_worker',{to:'Other',message:'ready?'},worker)
  await callTool('message_worker',{reply_to:'q',message:'yes'},worker)
  expect(requests.map(r=>[r.path,r.body])).toEqual([
   ['/api/worker/siblings',{worker_id:'sender'}],
   ['/api/worker/read',{worker_id:'sender',target_id:'other',view:'tools',offset:12}],
   ['/api/worker/message',{worker_id:'sender',to:'Other',message:'ready?'}],
   ['/api/worker/message',{worker_id:'sender',reply_to:'q',message:'yes'}],
  ])
  for(const r of requests)expect(r.headers.get('authorization')).toBe('Bearer scoped')
 })
})
test('side turn lists and accepts only a reply to its bound question',async()=>{
 await withBroker(async(env,requests)=>{
  const {url}=JSON.parse(readFileSync(env.TERN_ORCH_BROKER!,'utf8'))
  const worker={TERN_ORCH_WORKER_ID:'sender',mcpBroker:{url,token:'scoped',activeDispatchId:'latest',peerReplyTo:'q',signal:new AbortController().signal}}
  const rpc=(method:string,params={})=>handleMcpMessage({id:1,method,params},worker)
  expect(await rpc('tools/list')).toMatchObject({result:{tools:[{name:'message_worker',inputSchema:{required:['message','reply_to']}}]}})
  for(const name of ['report_done','report_progress','list_agents','read_worker','ask_coordinator','annotate_chat','render_widget']){
   expect(await rpc('tools/call',{name,arguments:{}})).toMatchObject({result:{isError:true}})
  }
  for(const fields of [{to:'other'},{reply_to:'old'},{to:'other',reply_to:'q'}]){
   expect(await rpc('tools/call',{name:'message_worker',arguments:{...fields,message:'yes'}})).toMatchObject({result:{isError:true}})
  }
  await callTool('message_worker',{reply_to:'q',message:'yes'},worker)
  expect(requests.map(r=>r.body)).toEqual([{worker_id:'sender',dispatch_id:'latest',reply_to:'q',message:'yes'}])
 })
})
test('send_to_worker rejects invalid selectors and forwards duplicate IDs in one broker request',async()=>{
 const result={results:[{worker_id:'b',delivery:'queued'},{worker_id:'a',error:'closed'}]}
 await withBroker(async(env,requests)=>{
  for(const fields of [{},{worker_id:'a',worker_ids:['b']},{worker_ids:[]},{worker_ids:['a','']},{worker_ids:['a',null]},{worker_ids:'a'}]){
   await expect(callTool('send_to_worker',{...fields,task:'review'},env)).rejects.toThrow('worker_ids')
  }
  const args={worker_ids:['b','a','b'],task:'review',mode:'steer'}
  expect(await callTool('send_to_worker',args,env)).toEqual(result)
  expect(requests.map(r=>[r.method,r.path,r.body])).toEqual([['POST','/api/workers/followup',args]])
 },result)
})
test('managed coordinator sends its launch authority on every broker call without pinning a generation',async()=>{
 await withBroker(async(env,requests)=>{
  const coord={...env,TERN_PANE:'active',TERN_WINDOW_PANE:'other',TERN_WINDOW_KEY:'window',TERN_ORCH_CONNECTION:'launch'}
  const calls:Array<[string,any,string,string]>=[
   ['list_agents',{agent:'codex'},'GET','/api/agents?pane=active&window_key=window&agent=codex'],
   ['delegate_task',{task:'task',pane:'active'},'POST','/api/delegate'],
   ['send_to_worker',{worker_id:'w',task:'follow up'},'POST','/api/workers/w/followup'],
   ['reply_to_worker',{worker_id:'w',question_id:'q',answer:'yes'},'POST','/api/workers/w/reply'],
   ['reply_to_worker',{question_id:'q',answer:'yes'},'POST','/api/workers/x/reply'],
   ['read_worker',{worker_id:'w'},'GET','/api/workers/w/read?view=summary&offset=0'],
   ['stop_worker',{worker_id:'w'},'POST','/api/workers/w/stop'],
   ['handoff_session',{agent:'codex'},'POST','/api/handoff'],
   ['read_handoff',{handoff_id:'h'},'GET','/api/handoffs/h/read?offset=0'],
   ['render_widget',{kind:'doc',title:'Draft',spec:{text:'Hello'}},'POST','/api/widgets'],
   ['render_widget',{kind:'reference',widget_id:'a_0123456789abcdef'},'POST','/api/widgets'],
   ['message_session',{to:'renodx-pr',message:'Status?'},'POST','/api/sessions/message'],
   ['annotate_chat',{action:'clear',id:'review'},'POST','/api/annotations'],
  ]
  for(const [name,args] of calls)await callTool(name,args,coord)
  expect(requests.map(({method,path})=>[method,path])).toEqual(calls.map(([, ,method,path])=>[method,path]))
  for(const {headers} of requests){
   expect(headers.get('authorization')).toBe('Bearer test-token')
   expect(headers.get('x-tern-pane')).toBe('active')
   expect(headers.get('x-tern-connection')).toBe('launch')
   expect(headers.has('x-tern-generation')).toBe(false)
  }
  expect(requests.filter(r=>r.path==='/api/widgets').map(r=>r.body)).toEqual([
   {kind:'doc',title:'Draft',spec:{text:'Hello'},pane:'active',window_key:'window'},
   {kind:'reference',widget_id:'a_0123456789abcdef',pane:'active',window_key:'window'},
  ])
  for(const request of requests.filter(r=>r.path==='/api/delegate'||r.path==='/api/handoff'||r.path==='/api/widgets')){
   expect(request.body).toMatchObject({pane:'active',window_key:'window'})
  }
 })
})
test('read_worker summary pages widget references with offset and forwards overflow hints',async()=>{
 const response={
  worker_id:'w',view:'summary',offset:2,
  widgets:[{id:'a_0123456789abcdef',title:'Notes',summary:'Key points'}],
  annotations:1,widgets_total:5,next_offset:3,has_more:true,
 }
 await withBroker(async(env,requests)=>{
  expect(await callTool('read_worker',{worker_id:'w',view:'summary',offset:2},env)).toEqual(response)
  expect(requests.map(({method,path})=>[method,path])).toEqual([['GET','/api/workers/w/read?view=summary&offset=2']])
 },response)
})
test('remote tools resolve the current binding generation before dispatch and reject stale connections',async()=>{
 let stale=false
 await withBroker(async(env,requests)=>{
  const coord={...env,TERN_PANE:'active',TERN_ORCH_CONNECTION:'launch'}
  const calls:Array<[string,any]>=[
   ['list_hosts',{details:true,toolchains:['git']}],
   ['remote_exec',{host:'win',argv:['echo','hi'],cwd:'C:\\work',background:true,client_request_id:'r1'}],
   ['remote_job',{action:'output',job_id:'rj_'+'a'.repeat(32),offset:10,stream:'stderr'}],
   ['remote_transfer',{source:{host:'local',path:'/a'},destination:{host:'win',path:'C:\\b'},strategy:'file'}],
  ]
  for(const [name,args] of calls)expect(await callTool(name,args,coord)).toEqual({ok:true})
  expect(requests.map(({method,path})=>[method,path])).toEqual(calls.flatMap(([name])=>[['GET','/api/coordinators/current'],['POST',`/api/remote/${name}`]]))
  for(const {headers} of requests){
   expect(headers.get('authorization')).toBe('Bearer test-token')
   expect(headers.get('x-tern-pane')).toBe('active')
   expect(headers.get('x-tern-connection')).toBe('launch')
  }
  for(const request of requests.filter(r=>r.path==='/api/coordinators/current'))expect(request.headers.has('x-tern-generation')).toBe(false)
  const remote=requests.filter(r=>r.path.startsWith('/api/remote/'))
  expect(remote.map(r=>r.headers.get('x-tern-generation'))).toEqual(['7','7','7','7'])
  expect(remote.map(r=>r.body)).toEqual(calls.map(([,args])=>args))
  requests.length=0
  await callTool('remote_job',{action:'list'},{...coord,TERN_ORCH_GENERATION:'9'})
  expect(requests.map(({method,path})=>[method,path])).toEqual([['POST','/api/remote/remote_job']])
  expect(requests[0].headers.get('x-tern-generation')).toBe('9')
  requests.length=0
  stale=true
  await expect(callTool('remote_exec',{host:'win',argv:['x'],cwd:'/tmp'},coord)).rejects.toThrow('stale coordinator attachment')
  expect(requests.map(({method,path})=>[method,path])).toEqual([['GET','/api/coordinators/current']])
 },({path}:BrokerRequest)=>path==='/api/coordinators/current'?(stale?Response.json({error:'stale coordinator attachment'},{status:409}):{id:'c1',pane:'active',connection:'launch',generation:7}):{ok:true})
})
test('managed coordinator rejects a foreign pane before broker I/O and forwards only explicit generation',async()=>{
 await withBroker(async(env,requests)=>{
  const coord={...env,TERN_PANE:'',TERN_WINDOW_PANE:'active',TERN_ORCH_CONNECTION:'launch',TERN_ORCH_GENERATION:'12'}
  await expect(callTool('delegate_task',{task:'task',pane:'foreign'},coord)).rejects.toThrow('tool pane does not match the coordinator pane')
  await expect(callTool('handoff_session',{agent:'codex',pane:'foreign'},coord)).rejects.toThrow('tool pane does not match the coordinator pane')
  await expect(callTool('list_agents',{}, {...coord,TERN_WINDOW_PANE:undefined})).rejects.toThrow('coordinator connection requires a pane')
  expect(requests).toHaveLength(0)
  await callTool('handoff_session',{agent:'codex'},coord)
  expect(requests[0].headers.get('x-tern-pane')).toBe('active')
  expect(requests[0].headers.get('x-tern-generation')).toBe('12')
  expect(requests[0].body.pane).toBe('active')
 })
})
test('worker reports do not inherit coordinator authority and legacy delegation keeps its pane override',async()=>{
 await withBroker(async(env,requests)=>{
  const worker={...env,TERN_PANE:'active',TERN_ORCH_CONNECTION:'launch',TERN_ORCH_GENERATION:'12',TERN_ORCH_WORKER_ID:'w'}
  await callTool('report_done',{outcome:'done',subject:'done',summary:'done'},worker)
  await callTool('report_progress',{text:'working'},worker)
  await callTool('ask_coordinator',{question:'continue?'},worker)
  await callTool('render_widget',{kind:'doc',title:'Worker note',placement:'side',spec:{text:'Hi'}},worker)
  await callTool('annotate_chat',{quote:'Exact',badge:'Check',note:'Details',target:'coordinator'},worker)
  await callTool('delegate_task',{task:'task',pane:'override'},{...env,TERN_PANE:'legacy'})
  expect(requests.map(r=>r.path)).toEqual(['/api/worker/report','/api/worker/progress','/api/worker/ask','/api/worker/widgets','/api/worker/annotations','/api/delegate'])
  for(const {headers} of requests){
   expect(headers.get('authorization')).toBe('Bearer test-token')
   for(const name of ['x-tern-pane','x-tern-connection','x-tern-generation'])expect(headers.has(name)).toBe(false)
  }
  expect(requests.find(r=>r.path==='/api/worker/widgets')?.body).toMatchObject({kind:'doc',title:'Worker note',placement:'side',spec:{text:'Hi'},worker_id:'w'})
  expect(requests.find(r=>r.path==='/api/worker/annotations')?.body).toMatchObject({quote:'Exact',badge:'Check',note:'Details',target:'coordinator',worker_id:'w'})
  expect(requests.find(r=>r.path==='/api/delegate')?.body.pane).toBe('override')
 })
})
test('worker tools prefer the dispatch URL and capability token, which a coordinator never uses',async()=>{
 await withBroker(async(env,requests)=>{
  const {url}=JSON.parse(readFileSync(env.TERN_ORCH_BROKER!,'utf8'))
  const capability={TERN_ORCH_URL:url,TERN_ORCH_DISPATCH_TOKEN:'dispatch-capability'}
  const worker={TERN_ORCH_BROKER:join(tmpdir(),`missing-${crypto.randomUUID()}.json`),TERN_ORCH_WORKER_ID:'w',...capability}
  await callTool('report_done',{outcome:'done',subject:'done',summary:'done',dispatch_id:'d'},worker)
  await callTool('report_progress',{text:'working'},worker)
  await callTool('ask_coordinator',{question:'continue?'},worker)
  await callTool('render_widget',{kind:'doc',title:'Worker note',spec:{text:'Hi'},dispatch_id:'d'},worker)
  await callTool('annotate_chat',{quote:'Exact',badge:'Check',note:'Details',target:'self',dispatch_id:'d'},worker)
  await expect(callTool('render_widget',{kind:'doc',title:'Spoof',worker_id:'other'},worker)).rejects.toThrow(/worker_id/i)
  await callTool('report_progress',{text:'legacy'},{...env,TERN_ORCH_WORKER_ID:'w',TERN_ORCH_URL:url})
  await callTool('list_agents',{},{...env,...capability})
  expect(requests.map(({path,headers})=>[path.split('?')[0],headers.get('authorization')])).toEqual([
   ['/api/worker/report','Bearer dispatch-capability'],['/api/worker/progress','Bearer dispatch-capability'],['/api/worker/ask','Bearer dispatch-capability'],
   ['/api/worker/widgets','Bearer dispatch-capability'],['/api/worker/annotations','Bearer dispatch-capability'],
   ['/api/worker/progress','Bearer test-token'],['/api/agents','Bearer test-token'],
  ])
  expect(requests[0].body).toMatchObject({worker_id:'w',dispatch_id:'d'})
  expect(requests[3].body).toMatchObject({kind:'doc',title:'Worker note',spec:{text:'Hi'},worker_id:'w',dispatch_id:'d'})
  expect(requests[4].body).toMatchObject({quote:'Exact',badge:'Check',note:'Details',target:'self',worker_id:'w',dispatch_id:'d'})
 })
})
test('serveMcp reports tool failures as MCP isError results instead of JSON-RPC transport errors',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'orch-mcp-err-')),path=join(dir,'broker.json')
 const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){
  return Response.json({error:'Model "gpt-5.4" is not available on agent "codex".'},{status:400})
 }})
 const cli=fileURLToPath(new URL('../src/cli.ts',import.meta.url))
 writeFileSync(path,JSON.stringify({url:server.url.origin,token:'test-token'}))
 const child=Bun.spawn({cmd:[process.execPath,cli,'mcp'],env:{...process.env,TERN_ORCH_BROKER:path,TERN_ORCH_WORKER_ID:undefined},stdin:'pipe',stdout:'pipe',stderr:'pipe'})
 try{
  const payloads=[
   {jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'delegate_task',arguments:{task:'hi',agent:'codex',model:'gpt-5.4'}}},
   {jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'spawn_worker',arguments:{}}},
  ]
  child.stdin.write(payloads.map(p=>JSON.stringify(p)+'\n').join(''))
  const replies=new Map<number,any>()
  let buf=''
  const timer=setTimeout(()=>child.kill(),5000)
  try{
   for await(const chunk of child.stdout.pipeThrough(new TextDecoderStream())){
    buf+=chunk
    let nl:number
    while((nl=buf.indexOf('\n'))>=0){
     const msg=JSON.parse(buf.slice(0,nl))
     buf=buf.slice(nl+1)
     replies.set(msg.id,msg)
    }
    if(replies.size===payloads.length)break
   }
  }finally{clearTimeout(timer)}
  expect(replies.get(1)?.error).toBeUndefined()
  expect(replies.get(1)?.result).toEqual({isError:true,content:[{type:'text',text:'Model "gpt-5.4" is not available on agent "codex".'}]})
  expect(replies.get(2)?.error).toBeUndefined()
  expect(replies.get(2)?.result).toEqual({isError:true,content:[{type:'text',text:'tool spawn_worker is not available in coordinator role'}]})
 }finally{
  child.kill()
  await child.exited
  await server.stop(true)
  rmSync(dir,{recursive:true,force:true})
 }
})

test('stdio MCP cancels in-flight remote calls before dispatch and while awaiting the broker',async()=>{
 const lookupSeen=Promise.withResolvers<void>(),lookupAborted=Promise.withResolvers<void>(),releaseLookup=Promise.withResolvers<void>()
 const dispatchSeen=Promise.withResolvers<void>(),dispatchAborted=Promise.withResolvers<void>(),releaseDispatch=Promise.withResolvers<void>()
 const closeSeen=Promise.withResolvers<void>(),closeAborted=Promise.withResolvers<void>(),releaseClose=Promise.withResolvers<void>()
 let lookups=0
 await withBroker(async(env,requests)=>{
  const cli=fileURLToPath(new URL('../src/cli.ts',import.meta.url))
  const child=Bun.spawn({cmd:[process.execPath,cli,'mcp'],env:cleanEnv({TERN_ORCH_BROKER:env.TERN_ORCH_BROKER,TERN_PANE:'active',TERN_ORCH_CONNECTION:'launch'}),stdin:'pipe',stdout:'pipe',stderr:'pipe',timeout:5000})
  const within=<T>(promise:Promise<T>,label:string)=>Promise.race([promise,child.exited.then(()=>{throw new Error(`MCP exited while waiting for ${label}`)})])
  const replies=new Map<number,any>(),waiters=new Map<number,{promise:Promise<any>;resolve:(value:any)=>void}>()
  const waitReply=(id:number)=>{
   if(replies.has(id))return Promise.resolve(replies.get(id))
   let waiter=waiters.get(id)
   if(!waiter){const {promise,resolve}=Promise.withResolvers<any>();waiter={promise,resolve};waiters.set(id,waiter)}
   return waiter.promise
  }
  let buf=''
  const reader=(async()=>{
   for await(const chunk of child.stdout.pipeThrough(new TextDecoderStream())){
    buf+=chunk
    let nl:number
    while((nl=buf.indexOf('\n'))>=0){
     const msg=JSON.parse(buf.slice(0,nl))
     buf=buf.slice(nl+1)
     if(typeof msg.id==='number'){
      replies.set(msg.id,msg)
      waiters.get(msg.id)?.resolve(msg)
     }
    }
   }
  })()
  const rpc=(id:number,name:string,args:any)=>({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}})
  try{
   child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:0,method:'initialize',params:{protocolVersion:'2025-11-25'}})+'\n')
   const reply0=await within(waitReply(0),'initialize reply')
   expect(reply0.result.serverInfo.name).toBe('tern-orchestration')
   child.stdin.write(JSON.stringify(rpc(1,'remote_exec',{host:'one',argv:['x'],cwd:'/tmp'}))+'\n')
   await within(lookupSeen.promise,'first generation lookup')
   child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:1}})+'\n')
   await within(lookupAborted.promise,'first generation lookup abort')
   releaseLookup.resolve()
   child.stdin.write(JSON.stringify(rpc(2,'remote_exec',{host:'two',argv:['x'],cwd:'/tmp'}))+'\n')
   await within(dispatchSeen.promise,'remote dispatch')
   expect(requests.filter(r=>r.path==='/api/remote/remote_exec').map(r=>r.body)).toEqual([{host:'two',argv:['x'],cwd:'/tmp',background:true}])
   expect(requests.at(-1)?.headers.get('x-tern-remote-auto')).toBe('1')
   child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:2}})+'\n')
   await within(dispatchAborted.promise,'remote dispatch abort')
   releaseDispatch.resolve()
   child.stdin.write(JSON.stringify(rpc(3,'remote_job',{action:'list'}))+'\n')
   const reply3=await within(waitReply(3),'reply for request 3')
   expect(reply3.result.isError).toBeUndefined()
   expect([...replies.keys()]).toEqual([0,3])
   expect(requests.filter(r=>r.path==='/api/remote/remote_exec').map(r=>r.body.host)).toEqual(['two'])
   expect(requests.filter(r=>r.path==='/api/remote/remote_job')).toHaveLength(1)
   child.stdin.write(JSON.stringify(rpc(4,'remote_exec',{host:'four',argv:['x'],cwd:'/tmp',background:false}))+'\n')
   await within(closeSeen.promise,'remote dispatch before stdin close')
   expect(requests.at(-1)?.body).toMatchObject({host:'four',background:false})
   expect(requests.at(-1)?.headers.has('x-tern-remote-auto')).toBe(false)
   child.stdin.end()
   await closeAborted.promise
   await child.exited
   await reader.catch(()=>{})
   expect([...replies.keys()]).toEqual([0,3])
  }finally{
   releaseLookup.resolve()
   releaseDispatch.resolve()
   releaseClose.resolve()
   if(child.exitCode===null)child.kill()
   await child.exited
   await reader.catch(()=>{})
  }
 },async({path,signal,body})=>{
  if(path==='/api/coordinators/current'){
   lookups++
   if(lookups===1){
    lookupSeen.resolve()
    if(signal.aborted)lookupAborted.resolve()
    else signal.addEventListener('abort',()=>lookupAborted.resolve(),{once:true})
    await releaseLookup.promise
   }
   return {id:'c1',pane:'active',connection:'launch',generation:7}
  }
  if(path==='/api/remote/remote_exec'){
   if(body.host==='two'){
    dispatchSeen.resolve()
    if(signal.aborted)dispatchAborted.resolve()
    else signal.addEventListener('abort',()=>dispatchAborted.resolve(),{once:true})
    await releaseDispatch.promise
   }else{
    closeSeen.resolve()
    if(signal.aborted)closeAborted.resolve()
    else signal.addEventListener('abort',()=>closeAborted.resolve(),{once:true})
    await releaseClose.promise
   }
   return {ok:true}
  }
  return {ok:true}
 })
})

test('stdio remote wait forwards numeric progress tokens before the final status',async()=>{
 await withBroker(async(env,requests)=>{
  const cli=fileURLToPath(new URL('../src/cli.ts',import.meta.url))
  const child=Bun.spawn({cmd:[process.execPath,cli,'mcp'],env:cleanEnv({TERN_ORCH_BROKER:env.TERN_ORCH_BROKER}),stdin:'pipe',stdout:'pipe',stderr:'pipe',timeout:5000})
  try{
   const args={action:'wait',job_id:'rj_'+'a'.repeat(32)}
   child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:'wait',method:'tools/call',params:{name:'remote_job',arguments:args,_meta:{progressToken:0}}})+'\n')
   child.stdin.end()
   const lines=(await new Response(child.stdout).text()).trim().split('\n').map(line=>JSON.parse(line))
   expect(requests).toHaveLength(1)
   expect(requests[0].headers.get('accept')).toBe('application/x-ndjson')
   expect(requests[0].body).toEqual(args)
   expect(lines).toHaveLength(3)
   expect(lines[0]).toEqual({jsonrpc:'2.0',method:'notifications/progress',params:{progressToken:0,progress:1,message:'connecting: win'}})
   expect(lines[1]).toMatchObject({method:'notifications/progress',params:{progressToken:0,progress:2,message:'waiting: win'}})
   expect(lines[2].id).toBe('wait')
   expect(JSON.parse(lines[2].result.content[0].text)).toEqual({status:'unknown'})
  }finally{
   if(child.exitCode===null)child.kill()
   await child.exited
  }
 },()=>new Response('{"progress":"connecting","host":"win"}\n{"progress":"waiting","host":"win"}\n{"result":{"status":"unknown"}}\n',{headers:{'content-type':'application/x-ndjson'}}))
})

test('stdio MCP completes batched tool calls when stdin closes after complete lines',async()=>{
 await withBroker(async env=>{
  const cli=fileURLToPath(new URL('../src/cli.ts',import.meta.url))
  const child=Bun.spawn({cmd:[process.execPath,cli,'mcp'],env:cleanEnv({TERN_ORCH_BROKER:env.TERN_ORCH_BROKER}),stdin:'pipe',stdout:'pipe',stderr:'pipe',timeout:5000})
  const payloads=[
   {jsonrpc:'2.0',id:0,method:'initialize',params:{protocolVersion:'2025-11-25'}},
   {jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'remote_job',arguments:{action:'list'}}},
   {jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'remote_job',arguments:{action:'list'}}},
  ]
  child.stdin.write(payloads.map(payload=>JSON.stringify(payload)+'\n').join(''))
  child.stdin.end()
  try{
   const text=await new Response(child.stdout).text()
   const replies=text.trim().split('\n').map(line=>JSON.parse(line))
   expect(replies.map(reply=>reply.id).sort((a,b)=>a-b)).toEqual([0,1,2])
   expect(replies.every(reply=>!reply.error)).toBe(true)
  }finally{
   if(child.exitCode===null)child.kill()
   await child.exited
  }
 },{ok:true})
})
