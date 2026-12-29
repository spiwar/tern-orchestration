import {afterEach,expect,spyOn,test} from 'bun:test'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {Broker} from '../src/broker'
import {mapMode} from '../src/acp-runtime'
import {callTool,schemas,type McpEnv} from '../src/mcp-server'
import {compactWake} from '../src/preamble'
import {openWindowStream,settledWorker} from './helpers/settled-worker'
import {cleanEnv} from './helpers/clean-env'

let broker:Broker|undefined,dataDir:string|undefined
afterEach(async()=>{
 try{await broker?.stop()}finally{if(dataDir)rmSync(dataDir,{recursive:true,force:true});broker=undefined;dataDir=undefined}
})

async function setup(){
 dataDir=mkdtempSync(join(tmpdir(),'orch-ux-'))
 const prompts:string[]=[]
 broker=new Broker({
  dataDir,quietGraceMs:1,
  runtimeFactory:()=>({async start(_,prompt){prompts.push(prompt)},async stop(){}})
 })
 const b=await broker.start()
 const env:McpEnv={TERN_ORCH_BROKER:join(dataDir,'broker.json'),TERN_WINDOW_KEY:'coordinator',TERN_PANE:'test'}
 return {b,env,prompts}
}

test('asynchronous workers wake independently and reading one cancels its wake',async()=>{
 const {b,env}=await setup()
 env.TERN_PANE='here'
 const delegate=spyOn(b,'delegate')
 const first=await callTool('delegate_task',{task:'First',wait:true,timeout_ms:1000},env)
 const second=await callTool('delegate_task',{task:'Second'},env)
 expect(first.status).toBe('running')
 expect(second.status).toBe('running')
 expect(delegate.mock.calls[0][0]).not.toHaveProperty('wait')
 expect(delegate.mock.calls[0][0]).not.toHaveProperty('timeout_ms')
 b.reportDone(first.worker_id,first.dispatch_id,{outcome:'done',subject:'First',summary:'First complete'})
 const w=b.store.worker(second.worker_id)!
 b.error(w,b.store.dispatch(second.dispatch_id)!,'Second failed')
 expect(b.store.worker(second.worker_id)).toMatchObject({status:'failed',error:'Second failed'})
 const wake=b.store.pendingWakesForWorker(first.worker_id)[0]
 expect(wake.text).toContain('First complete')
 expect(b.store.pendingWakesForWorker(second.worker_id)[0].text).toContain('Second failed')
 await using window=await openWindowStream(b,'coordinator')
 expect(await callTool('read_worker',{worker_id:first.worker_id},env)).toMatchObject({status:'done',summary:'First complete'})
 expect(await window.drain()).toContainEqual({type:'cancel_wake',wake:{id:wake.id,pane:'here'}})
 expect(b.store.pendingWakes('coordinator').map(wake=>wake.workerId)).toEqual([second.worker_id])
 const followup=await b.sendToWorker(first.worker_id,'Follow-up')
 if(followup.delivery!=='started')throw new Error(JSON.stringify(followup))
 b.reportDone(first.worker_id,followup.dispatch_id,{outcome:'done',subject:'Follow-up',summary:'Follow-up complete'})
 expect(b.store.pendingWakesForWorker(first.worker_id)[0].text).toContain('Follow-up complete')
})

test('MCP accepts another request in the same input chunk during a catalog refresh',async()=>{
 const {b,env}=await setup()
 const {worker_id}=await callTool('delegate_task',{task:'Running'},env)
 const refresh=Promise.withResolvers<void>()
 spyOn(b,'warmCatalog').mockReturnValue(refresh.promise)
 const cli=fileURLToPath(new URL('../src/cli.ts',import.meta.url))
 const child=Bun.spawn({cmd:[process.execPath,cli,'mcp'],env:cleanEnv(env),stdin:'pipe',stdout:'pipe',stderr:'inherit'})
 const timeout=setTimeout(()=>child.kill(),3000)
 try{
  const calls=[['list_agents',{refresh:true}],['stop_worker',{worker_id}]]
  child.stdin.write(calls.map(([name,args],index)=>JSON.stringify({jsonrpc:'2.0',id:index,method:'tools/call',params:{name,arguments:args}})+'\n').join(''))
  const replies=new Map<number,unknown>()
  let buffer=''
  for await(const chunk of child.stdout.pipeThrough(new TextDecoderStream())){
   buffer+=chunk
   let newline:number
   while((newline=buffer.indexOf('\n'))>=0){
    const response=JSON.parse(buffer.slice(0,newline))
    buffer=buffer.slice(newline+1)
    expect(response.error).toBeUndefined()
    expect(response.result?.content?.[0]?.text).toBeString()
    replies.set(response.id,JSON.parse(response.result.content[0].text))
    if(response.id===1)refresh.resolve()
   }
   if(replies.size===calls.length)break
  }
  expect([...replies.keys()]).toEqual([1,0])
  expect(replies.get(0)).toMatchObject({workers:[{id:worker_id,status:'stopped'}]})
  expect(replies.get(1)).toEqual({ok:true})
 }finally{clearTimeout(timeout);refresh.resolve();child.kill();await child.exited}
})

test('compact wakes keep a 900-character summary and truncate only at a word boundary',()=>{
 const wake={workerId:'w_0123456789abcdef',outcome:'done',subject:'Review complete',dispatchId:'d_1'}
 const prefix='Worker w_0123456789abcdef done: Review complete. '
 const hint=compactWake(wake).slice(prefix.length-1)
 expect(hint).toContain(`read_worker("${wake.workerId}")`)
 expect(hint).toContain(`send_to_worker("${wake.workerId}"`)
 const first='word '.repeat(179)
 const full=first+'clean'
 expect(full).toHaveLength(900)
 expect(compactWake({...wake,summary:'\n'+full+' \n'})).toBe(prefix+full+hint)
 expect(compactWake({...wake,summary:first+'anotherword follows'})).toBe(prefix+first.trimEnd()+'…'+hint)
 expect(compactWake({...wake,summary:'x'.repeat(901)})).toBe(prefix+'…'+hint)
})

test('delegate_task inherits live mode, with internal mode and environment overrides',async()=>{
 const {b,env}=await setup()
 const previous=process.env.TERN_ORCH_WORKER_MODE
 const pane='mode/pane',task='Inspect permissions'
 const post=(path:string,body:unknown)=>b.fetch(new Request(b.url+path,{
  method:'POST',headers:{authorization:`Bearer ${b.token}`},body:JSON.stringify(body),
 }))
 const mode=(result:{worker_id:string})=>b.store.worker(result.worker_id)?.mode
 try{
  delete process.env.TERN_ORCH_WORKER_MODE
  expect(mode(await callTool('delegate_task',{task,pane},env))).toBe('ask')
  expect(mapMode()).toBe('workspace-write')
  expect(schemas.delegate_task.properties).not.toHaveProperty('mode')
  expect((await post('/api/panes/mode%2Fpane/mode',{mode:'auto'})).status).toBe(200)
  expect((await post('/api/panes/mode%2Fpane/mode',{mode:'invalid'})).status).toBe(400)
  expect(mode(await callTool('delegate_task',{task,pane,mode:'full-access'},env))).toBe('auto')
  expect(mode(await b.delegate({task,pane,mode:'agent'}))).toBe('ask')
  process.env.TERN_ORCH_WORKER_MODE='read-only'
  expect(mode(await b.delegate({task,pane,mode:'full-access'}))).toBe('read-only')
  process.env.TERN_ORCH_WORKER_MODE='agent-full-access'
  expect(mode(await b.delegate({task,pane}))).toBe('auto')
  await post('/window/event',{kind:'pane_closed',ev:{pane}})
  expect(mode(await b.delegate({task,pane}))).toBe('ask')
 }finally{
  if(previous===undefined)delete process.env.TERN_ORCH_WORKER_MODE
  else process.env.TERN_ORCH_WORKER_MODE=previous
 }
})

test.each(['ask','read-only'] as const)('Devin %s delivers a text result without requiring a mutating MCP tool',async mode=>{
 const {b,prompts}=await setup()
 const {worker_id,dispatch_id}=await b.delegate({agent:'devin',mode,task:'Inspect current behavior'})
 expect(prompts[0]).not.toContain('report_done')
 const worker=b.store.worker(worker_id)!,dispatch=b.store.dispatch(dispatch_id)!
 const answer=mode==='ask'?'Checked the project.':'FAILED: additional access required.'
 b.promptDone(worker,dispatch,answer,'end_turn')
 const result=await settledWorker(b,dispatch_id)
 expect(result.status).toBe(mode==='ask'?'done':'failed')
 expect(result.summary).toBe(answer)
 const wakes=b.store.pendingWakesForWorker(worker_id)
 expect(wakes).toHaveLength(1)
 expect(wakes[0].text).toContain(answer)
 expect(wakes[0].text).not.toContain('without report_done')
})

test('interactive ACP permission wakes show the tool and resolve with real option IDs',async()=>{
 const {b,env}=await setup()
 await b.fetch(new Request(b.url+'/api/panes/permissions/mode',{method:'POST',headers:{authorization:`Bearer ${b.token}`},body:JSON.stringify({mode:'auto'})}))
 const {worker_id,dispatch_id}=await callTool('delegate_task',{task:'Fix a file',pane:'permissions'},env)
 const worker=b.store.worker(worker_id)!,dispatch=b.store.dispatch(dispatch_id)!
 const request={
  method:'session/request_permission',
  params:{
   toolCall:{title:'Write configuration',rawInput:{command:['bun','run','configure']}},
   options:[
    {optionId:'acp-no',name:'Reject once',kind:'reject_once'},
    {optionId:'acp-yes',name:'Approve once',kind:'allow_once'},
    {id:'acp-always',name:'Approve always',kind:'allow_always'}
   ]
  }
 }
 for(const [answer,tool,response] of [
  ['acp-always','reply_to_worker',{outcome:{outcome:'selected',optionId:'acp-always'}}],
  ['allow','reply_to_worker',{outcome:{outcome:'selected',optionId:'acp-yes'}}],
  ['deny','reply_to_worker',{outcome:{outcome:'cancelled'}}],
  ['acp-no','reply_to_worker',{outcome:{outcome:'cancelled'}}]
 ] as const){
  const pending=b.permission(worker,dispatch,request)
  const wake=b.store.pendingWakes('coordinator').at(-1)!
  expect(wake.text).toContain('Write configuration\n["bun","run","configure"]')
  expect(wake.text).not.toContain('(bun run configure)')
  expect(wake.text).toContain('Reject once [acp-no]')
  expect(wake.text).toContain('Approve once [acp-yes]')
  expect(wake.text).toContain('Approve always [acp-always]')
  expect(wake.text).not.toContain(request.method)
  const question_id=wake.text.match(/reply_to_worker\("(q_[^"]+)"/)?.[1]
  expect(question_id).toBeDefined()
  await callTool(tool,{worker_id,question_id,answer},env)
  expect(await pending).toEqual(response)
 }
})

test('permission headings use shell intent when the title is a raw script wrapped differently from the command',async()=>{
 const {b,env}=await setup()
 const {worker_id,dispatch_id}=await callTool('delegate_task',{task:'Run a wrapped script',pane:'permissions'},env)
 const worker=b.store.worker(worker_id)!,dispatch=b.store.dispatch(dispatch_id)!
 const script='$gitdir="/repo/.git"\ngit --git-dir=$gitdir status --short'
 const command=`bash -c '${script}'`
 const request={
  method:'session/request_permission',
  params:{
   toolCall:{title:script,rawInput:{command}},
   options:[{optionId:'allow',name:'Allow',kind:'allow_once'},{optionId:'deny',name:'Deny',kind:'reject_once'}]
  }
 }
 const pending=b.permission(worker,dispatch,request)
 const [question]=b.store.pendingQuestionsForWorker(worker.id)
 const heading=question.question.split('\n',1)[0]
 expect(heading).toBe('Permission requested: Git status')
 expect(question.question.slice(heading.length+1)).toBe(command)
 expect(b.replyToWorker(question.id,'allow')).toEqual({ok:true})
 expect(await pending).toEqual({outcome:{outcome:'selected',optionId:'allow'}})
})

test('permission paths remain untruncated when they are the only detail',async()=>{
 const {b,env}=await setup()
 const {worker_id,dispatch_id}=await callTool('delegate_task',{task:'Inspect a long path',pane:'permissions'},env)
 const worker=b.store.worker(worker_id)!,dispatch=b.store.dispatch(dispatch_id)!
 const title='Inspect '+ 't'.repeat(320)
 const path='/very/long/'+ 'p'.repeat(320)+'/file.ts'
 const request={
  method:'session/request_permission',
  params:{
   toolCall:{title,locations:[{path}],rawInput:{}},
   options:[{optionId:'allow',name:'Allow',kind:'allow_once'}]
  }
 }
 const pending=b.permission(worker,dispatch,request)
 const [question]=b.store.pendingQuestionsForWorker(worker.id)
 expect(question.question).toBe(`Permission requested: ${title}\n${path}`)
 expect(b.replyToWorker(question.id,'allow')).toEqual({ok:true})
 expect(await pending).toEqual({outcome:{outcome:'selected',optionId:'allow'}})
})

test('list_agents bounds UTF-8 pages and scopes both active and settled workers to their coordinator',async()=>{
 const {b,env}=await setup()
 const models=Array.from({length:125},(_,i)=>({id:`model-${i}`,name:'模型'.repeat(15)}))
 b.catalog({agentId:'codex',models,efforts:['high'],modes:[],capabilities:{},updatedAt:1})
 const owned=Array.from({length:32},(_,i)=>b.store.createWorker({
  pane:'test',windowKey:'coordinator',cwd:'.',status:i===0?'done':'running',task:'mine',summary:'測試'.repeat(80),
 }))
 b.store.createWorker({pane:'test',windowKey:'elsewhere',cwd:'.',status:'running',task:'other window'})
 b.store.createWorker({pane:'other',windowKey:'coordinator',cwd:'.',status:'done',task:'other pane'})
 const rows:string[]=[],ids:string[]=[]
 let offset=0
 for(;;){
  const page=await callTool('list_agents',{agent:'codex',offset},env)
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(6500)
  for(const a of page.available_agents)for(const m of a.models)rows.push(m.id)
  for(const w of page.workers)ids.push(w.id)
  if(page.next_offset===undefined)break
  expect(page.next_offset).toBeGreaterThan(offset)
  offset=page.next_offset
 }
 expect(rows).toEqual(models.map(m=>m.id))
 expect(ids.sort()).toEqual(owned.map(w=>w.id).sort())
})

test('a large provider catalog cannot push a second quota provider off the overview or lose paged choices',async()=>{
 const {b,env}=await setup()
 const settingsPath=b.opts.settingsPath=join(dataDir!,'settings.json')
 writeFileSync(settingsPath,JSON.stringify({agents:{custom:['devin','zcode'].map(id=>({id,command:process.execPath}))}}))
 const devin=Array.from({length:175},(_,i)=>({id:`fusion-${i}`,name:`Fusion model ${i} with thinking`}))
 const zcode=[{id:'account:plan\\GLM-5.4',name:'GLM-5.4'},{id:'account:plan\\GLM-5.3-Flash',name:'GLM-5.3-Flash'}]
 for(const [agentId,models] of [['devin',devin],['zcode',zcode]] as const){
  b.catalog({agentId,models,efforts:['high','max'],modes:[],capabilities:{},updatedAt:1})
 }
 const found:Record<string,string[]>={devin:[],zcode:[]}
 let offset=0
 for(;;){
  const page:ReturnType<Broker['listAgents']>=await callTool('list_agents',{offset},env)
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(6500)
  if(!offset)expect(page.available_agents.find(a=>a.id==='zcode')?.models).toEqual(zcode)
  for(const a of page.available_agents)if(found[a.id]&&a.models)found[a.id].push(...a.models.map(m=>m.id))
  if(page.next_offset===undefined)break
  expect(page.next_offset).toBeGreaterThan(offset)
  offset=page.next_offset
 }
 expect(found.devin).toEqual(devin.map(m=>m.id))
 expect(found.zcode).toEqual(zcode.map(m=>m.id))
 const task=await callTool('delegate_task',{agent:'zcode',model:'GLM-5.4',task:'Use this provider'},env)
 expect(b.store.worker(task.worker_id)).toMatchObject({agent:'zcode',model:zcode[0].id})
})

test('list_agents omits redundant Codex effort variants only on the overview',async()=>{
 const {b,env}=await setup()
 const models=[{id:'gpt'},{id:'gpt[high]'},{id:'other[high]'}]
 b.catalog({agentId:'codex',models,efforts:['high'],modes:[],capabilities:{},updatedAt:1})
 const page=await callTool('list_agents',{},env)
 expect(page.available_agents.find((a:any)=>a.id==='codex').models).toEqual([models[0],models[2]])
 expect((await callTool('list_agents',{agent:'codex'},env)).available_agents[0].models).toEqual(models)
})

test('list_agents times out on a stalled response without blocking subsequent requests',async()=>{
 const {b,env}=await setup()
 const release=Promise.withResolvers<Response>()
 let stalled=false
 const proxy=Bun.serve({
  hostname:'127.0.0.1',port:0,
  fetch(req){
   if(stalled)return b.fetch(req)
   stalled=true
   return release.promise
  },
 })
 try{
  const path=join(dataDir!,'stall.json')
  writeFileSync(path,JSON.stringify({url:proxy.url.origin,token:b.token}))
  const client={...env,TERN_ORCH_BROKER:path}
  await expect(callTool('list_agents',{},client)).rejects.toThrow(/list_agents: broker timed out/)
  expect(stalled).toBe(true)
  expect((await callTool('list_agents',{},client)).available_agents).toContainEqual(expect.objectContaining({id:'codex'}))
 }finally{
  release.resolve(Response.json({}))
  await proxy.stop(true)
 }
},8000)

test('slow stream consumers keep only the latest pending snapshot and never lose wakes',async()=>{
 const {b}=await setup()
 const reader=b.stream(b.winSubs,'win',()=>({type:'snapshot'})).body!.getReader()
 try{
  for(let i=0;i<50;i++)b.emitMap(b.winSubs,'win',{type:'status_snapshot',i})
  b.emitMap(b.winSubs,'win',{type:'wake_coordinator',wake:{id:'w'}})
  const messages=[]
  for(let i=0;i<3;i++)messages.push(JSON.parse(new TextDecoder().decode((await reader.read()).value)))
  expect(messages).toContainEqual({type:'wake_coordinator',wake:{id:'w'}})
  expect(messages).toContainEqual({type:'status_snapshot',i:49})
 }finally{await reader.cancel()}
})

test('list_agents returns compact agent metadata and the newest ten visible settled workers',async()=>{
 const {b,env}=await setup()
 const summary='Finished the inspection. '.repeat(20)
 const details={
  pane:'test',cwd:'.',task:'Full task details\n'.repeat(500),output:'Raw worker output\n'.repeat(500),
  filesModified:['report.md'],summary,mode:'read-only' as const,toolCount:5,
  model:'requested-model',effort:'high',executedModel:'actual-model',executedEffort:'medium',
 }
 const settled=Array.from({length:12},(_,i)=>b.store.createWorker({
  ...details,status:i===11?'failed':'done',createdAt:i,startedAt:i+10,settledAt:i+20,
 }))
 const dismissed=b.store.createWorker({...details,status:'stopped',dismissed:true,createdAt:40,settledAt:50})
 const queued=b.store.createWorker({task:'Waiting',pane:'test',cwd:'.',status:'queued',createdAt:1,model:'queued-model',effort:'low'})
 const running=b.store.createWorker({task:'Working',pane:'test',cwd:'.',status:'running',createdAt:60})
 const headers={authorization:`Bearer ${b.token}`}
 env.TERN_WINDOW_KEY=''
 const response=await fetch(`${b.url}/api/agents`,{headers})
 expect(response.status).toBe(200)
 const result=await response.json() as {available_agents:unknown[];workers:{id:string}[]}
 expect(await callTool('list_agents',{},env)).toEqual({...result,workers:result.workers.map(w=>
  w.id===running.id||w.id===queued.id?{...w,elapsed_ms:expect.any(Number)}:w
 )})
 expect(result.available_agents).toContainEqual({id:'codex',name:'Codex',source:'builtin',ready:expect.any(Boolean)})
 expect(result.workers.map(w=>w.id)).toEqual([running.id,...settled.slice(2).reverse().map(w=>w.id),queued.id])
 const newest={
  id:settled[11].id,name:settled[11].name,agent:'codex',status:'failed',mode:'read-only',
  model:'actual-model',effort:'medium',tool_count:5,elapsed_ms:10,summary:summary.slice(0,160),
 }
 expect(result.workers[1]).toEqual(newest)
 expect(result.workers.at(-1)).toMatchObject({model:'queued-model',effort:'low'})
 const status=await (await fetch(`${b.url}/status`,{headers})).json() as {workers:unknown[]}
 expect(status.workers).toContainEqual(expect.objectContaining({id:dismissed.id,output:details.output,task:details.task}))
})

test('read_worker returns a bounded summary and paginates plain transcript text',async()=>{
 const {b,env}=await setup()
 const {worker_id,dispatch_id}=await callTool('delegate_task',{name:'Inspect',task:'Inspect',model:'requested-model',effort:'high'},env)
 const text='Start here.\n'+'Result "quoted" 🧪.\n'.repeat(800)+'Final conclusion.'
 b.output(worker_id,dispatch_id,'thought','Checking the inputs.')
 const split=text.indexOf('\n',220)+1
 b.output(worker_id,dispatch_id,'message',text.slice(0,split))
 b.output(worker_id,dispatch_id,'message',text.slice(split))
 b.sessionReady(worker_id,{executedModel:'actual-model',executedEffort:'medium'})
 b.usage(worker_id,{tokens:4200,contextPct:4})
 b.tool(worker_id,{dispatchId:dispatch_id,label:'Read',state:'ok',target:'src/broker.ts',t0:Date.now()})
 b.reportDone(worker_id,dispatch_id,{outcome:'done',subject:'Inspected',summary:'Confirmed the result.',report_path:'report.md',files_modified:['report.md']})
 b.promptDone(b.store.worker(worker_id)!,b.store.dispatch(dispatch_id)!,text)

 const result=await callTool('read_worker',{worker_id},env)
 expect(result).toMatchObject({
  worker_id,name:'Inspect',status:'done',model:'actual-model',effort:'medium',mode:'ask',
  tool_count:1,tokens:4200,context_pct:4,summary:'Confirmed the result.',report_path:'report.md',
  files_modified:['report.md'],error:null,recent_tools:[{label:'Read',state:'ok',target:'src/broker.ts'}],
  total_output_chars:text.length,has_more_output:true
 })
 expect(result.elapsed_ms).toBeGreaterThanOrEqual(0)
 expect(result).not.toHaveProperty('chunk')
 expect(result.output_excerpt).toEndWith('Final conclusion.')
 expect(result.output_excerpt.length).toBeLessThanOrEqual(2000)
 expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(6500)

 let offset=0,transcript=''
 for(;;){
  const page=await callTool('read_worker',{worker_id,view:'transcript',offset},env)
  expect(page).toMatchObject({worker_id,view:'transcript',offset})
  expect(page.text.length).toBeLessThanOrEqual(5500)
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(6500)
  expect(page.next_offset).toBeGreaterThan(offset)
  transcript+=page.text
  offset=page.next_offset
  if(!page.has_more){
   expect(page.total_chars).toBe(offset)
   break
  }
 }
 expect(transcript).toBe('[thought] Checking the inputs.\n[message] '+text+'\n[report] Confirmed the result.')
})

test('tray activity and read_worker summarize commands before applying display limits',async()=>{
 const {b,env}=await setup()
 const {worker_id,dispatch_id}=await callTool('delegate_task',{task:'Check changes'},env)
 const command='"C:\\Tools\\pwsh.exe" -NoProfile -NoLogo -NonInteractive -Command "git diff --stat"'
 const event={dispatchId:dispatch_id,kind:'execute',state:'run' as const,t0:Date.now(),label:command,target:command}
 b.tool(worker_id,event)
 expect(b.traySnapshot('test')[0].doing).toBe('Git diff --stat')
 expect(b.store.tools(worker_id,1)[0]).toMatchObject({label:command,target:command})
 const row={label:'Git diff',target:'git diff --stat',state:'run'}
 expect((await callTool('read_worker',{worker_id},env)).recent_tools).toEqual([row])
 expect((await callTool('read_worker',{worker_id,view:'tools'},env)).tools).toEqual([row])
 b.tool(worker_id,{...event,label:'Check project',target:'cmd /s /c "bun test"'})
 expect(b.traySnapshot('test')[0].doing).toBe('Check project bun test')
 b.tool(worker_id,{...event,label:'tern-orchestration/read_worker',target:'worker_id="w_2", view="tools"'})
 expect(b.traySnapshot('test')[0].doing).toBe('Read worker w_2 · tools')
})

test('read_worker tool pages contain concise rows and advance by row offset',async()=>{
 const {b,env}=await setup()
 const {worker_id,dispatch_id}=await callTool('delegate_task',{task:'Review history'},env)
 for(let i=0;i<60;i++){
  b.tool(worker_id,{dispatchId:dispatch_id,label:'Read '+i,state:'ok',target:'src/'+String(i)+'\\📄'.repeat(100),t0:Date.now()})
 }
 const first=await callTool('read_worker',{worker_id,view:'tools'},env)
 expect(first).toMatchObject({worker_id,view:'tools',offset:0,has_more:true,total:60})
 expect(first.tools[0].label).toBe('Read 59')
 expect(first.next_offset).toBe(first.tools.length)
 expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(6500)
 const next=await callTool('read_worker',{worker_id,view:'tools',offset:first.next_offset},env)
 expect(next.tools[0].label).toBe('Read '+(59-first.next_offset))
 expect(Buffer.byteLength(JSON.stringify(next))).toBeLessThanOrEqual(6500)
})

test('fallback wake and tray summary use the conclusion and reading cancels the wake',async()=>{
 const {b,env}=await setup()
 const {worker_id,dispatch_id}=await callTool('delegate_task',{task:'Review structure',pane:'test'},env)
 const conclusion='The broker owns orchestration and the runtime runs ACP.'
 const text="I'll inspect the workspace's top-level structure.\n"+'Intermediate observation. '.repeat(100)+'\n'+conclusion
 b.promptDone(b.store.worker(worker_id)!,b.store.dispatch(dispatch_id)!,text)
 await settledWorker(b,dispatch_id)
 const wake=b.store.pendingWakes('coordinator')[0]
 expect(wake.text).toContain(conclusion)
 expect(wake.text).not.toContain("I'll inspect")
 expect(b.traySnapshot('test')[0].summary).toEndWith(conclusion)
 expect(b.traySnapshot('test')[0].summary).not.toContain("I'll inspect")

 await using window=await openWindowStream(b,'coordinator')
 await callTool('read_worker',{worker_id},env)
 expect(b.store.pendingWakes('coordinator')).toHaveLength(0)
 expect(await window.drain()).toContainEqual({type:'cancel_wake',wake:{id:wake.id,pane:'test'}})
})

test('report_done accepts succeeded and the follow-up preamble names the current dispatch',async()=>{
 const {b,env,prompts}=await setup()
 const {worker_id,dispatch_id}=await b.delegate({task:'Inspect',mode:'read-only',window_key:env.TERN_WINDOW_KEY})
 const workerEnv={...env,TERN_ORCH_WORKER_ID:worker_id,TERN_ORCH_DISPATCH_ID:dispatch_id}
 const report={outcome:'succeeded',subject:'Complete',summary:'Inspection complete.'}
 expect(schemas.report_done.properties.outcome.enum).toContain('succeeded')
 expect(await callTool('report_done',{...report,dispatch_id},workerEnv)).toEqual({ok:true,dispatch_id})
 expect(b.store.dispatch(dispatch_id)?.status).toBe('done')
 expect(b.store.worker(worker_id)?.status).toBe('done')
 expect(b.store.pendingWakes('coordinator')[0].text).toContain('done: Complete')

 const followup=await callTool('send_to_worker',{worker_id,task:'Review findings'},env)
 expect(prompts.at(-1)).toContain('report_done')
 expect(prompts.at(-1)).toMatch(/read[- ]only/i)
 expect(prompts.at(-1)).toContain('dispatch_id: "'+followup.dispatch_id+'"')
 expect(await callTool('report_done',{...report,dispatch_id:followup.dispatch_id},workerEnv)).toEqual({ok:true,dispatch_id:followup.dispatch_id})
})

test('worker view retains tool metadata and returns chronological dispatches, tools and merged chunks',async()=>{
 const {b}=await setup()
 const w=b.store.createWorker({task:'Investigate',pane:'test',cwd:'.'})
 const followUp=b.store.createDispatch({id:'follow',workerId:w.id,task:'Verify',createdAt:20,followUpOf:'first'})
 const first=b.store.createDispatch({id:'first',workerId:w.id,task:w.task,createdAt:1})
 b.tool(w.id,{dispatchId:followUp.id,toolCallId:'tool-1',label:'Check',state:'ok',t0:24})
 b.tool(w.id,{dispatchId:first.id,toolCallId:'tool-1',label:'Get-Content',target:'workspace-overview.txt',state:'run',t0:5})
 b.tool(w.id,{dispatchId:first.id,toolCallId:'tool-1',label:'',target:'',state:'ok',t0:9,output:'Overview'})
 expect(b.traySnapshot(w.pane)[0].doing).toBe('Check')
 expect(b.store.worker(w.id)?.toolCount).toBe(2)
 for(const [dispatchId,kind,text,createdAt] of [
  [followUp.id,'message','Verified.',25],
  [first.id,'message','I will ',2],[first.id,'message','inspect.',3],
  [first.id,'message','Result.',7],[first.id,'thought','Read ',8],[first.id,'thought','inputs.',9],
  [first.id,'report','Findings.',10]
 ] as const)b.store.transcript({workerId:w.id,dispatchId,kind,text,createdAt})
 const response=await fetch(`${b.url}/api/workers/${w.id}/view`,{headers:{authorization:`Bearer ${b.token}`}})
 expect(response.status).toBe(200)
 const view=await response.json() as import('../src/types').WorkerView
 expect(view.worker.id).toBe(w.id)
 expect(view.dispatches.map(d=>d.id)).toEqual(['first','follow'])
 expect(view.tools).toMatchObject([{t0:5,label:'Get-Content',target:'workspace-overview.txt',state:'ok',output:'Overview'},{t0:24,label:'Check'}])
 expect(view.transcript.map(e=>[e.dispatchId,e.kind,e.text,e.createdAt])).toEqual([
  ['first','message','I will inspect.',2],['first','message','Result.',7],['first','thought','Read inputs.',8],
  ['first','report','Findings.',10],['follow','message','Verified.',25]
 ])
})

test('tray stream coalesces transcript chunk notifications by worker',async()=>{
 const {b}=await setup()
 const {worker_id,dispatch_id}=await b.delegate({task:'Stream output',pane:'p'})
 const response=await b.fetch(new Request(`${b.url}/tray/stream?pane=p`,{headers:{authorization:`Bearer ${b.token}`}}))
 const reader=response.body!.getReader()
 const next=async()=>JSON.parse(new TextDecoder().decode((await reader.read()).value))
 try{
  expect((await next()).type).toBe('snapshot')
  b.output(worker_id,dispatch_id,'thought','Look')
  b.output(worker_id,dispatch_id,'thought','ing')
  b.output(worker_id,dispatch_id,'message','Done')
  expect(await next()).toEqual({type:'worker_dirty',workerId:worker_id})
  expect(b.workerView(worker_id)?.transcript.map(e=>e.text)).toEqual(['Looking','Done'])
 }finally{await reader.cancel()}
})
