import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'
import {mapMode} from '../src/codex-runtime'
import {callTool,schemas,type McpEnv} from '../src/mcp-server'
import {compactWake} from '../src/preamble'

let broker:Broker|undefined
afterEach(async()=>{
 await broker?.stop()
 broker=undefined
})

async function setup(){
 const dataDir=mkdtempSync(join(tmpdir(),'orch-ux-'))
 const prompts:string[]=[]
 const b=broker=await new Broker({
  dataDir,quietGraceMs:1,
  runtimeFactory:()=>({async start(_,prompt){prompts.push(prompt)},async stop(){}})
 }).start()
 const env:McpEnv={TERN_ORCH_BROKER:join(dataDir,'broker.json'),TERN_WINDOW_KEY:'coordinator'}
 return {b,env,prompts}
}

test('compact wakes keep a 900-character summary and truncate only at a word boundary',()=>{
 const wake={workerId:'w_0123456789abcdef',outcome:'done',subject:'Review complete',dispatchId:'d_1'}
 const prefix='Worker w_0123456789abcdef done: Review complete. '
 const hint=' Only call read_worker("w_0123456789abcdef") if you need full output or tool logs beyond this summary, or send_to_worker("w_0123456789abcdef", ...) for a same-session follow-up.'
 const first='word '.repeat(179)
 const full=first+'clean'
 expect(full).toHaveLength(900)
 expect(compactWake({...wake,summary:'\n'+full+' \n'})).toBe(prefix+full+hint)
 expect(compactWake({...wake,summary:first+'anotherword follows'})).toBe(prefix+first.trimEnd()+'…'+hint)
 expect(compactWake({...wake,summary:'x'.repeat(901)})).toBe(prefix+'…'+hint)
})

test('delegate_task defaults to full access and preserves explicit modes',async()=>{
 const {b,env}=await setup()
 const result=await callTool('delegate_task',{task:'Implement the fix'},env)
 expect(b.store.worker(result.worker_id)?.mode).toBe('full-access')
 expect(mapMode()).toBe('agent-full-access')
 expect(schemas.delegate_task.properties.mode.default).toBe('full-access')
 for(const mode of ['auto','agent','read-only'] as const){
  const result=await callTool('delegate_task',{task:'Inspect permissions',mode},env)
  expect(b.store.worker(result.worker_id)?.mode).toBe(mode)
 }
})

test('interactive ACP permission wakes show the tool and resolve with real option IDs',async()=>{
 const {b,env}=await setup()
 const {worker_id,dispatch_id}=await callTool('delegate_task',{task:'Fix a file',mode:'auto'},env)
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
  ['deny','answer_worker',{outcome:{outcome:'cancelled'}}],
  ['acp-no','reply_to_worker',{outcome:{outcome:'cancelled'}}]
 ] as const){
  const pending=b.permission(worker,dispatch,request)
  const wake=b.store.pendingWakes('coordinator').at(-1)!
  expect(wake.text).toContain('Write configuration (bun run configure)')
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
 const {worker_id,dispatch_id}=await callTool('delegate_task',{task:'Inspect',model:'requested-model',effort:'high'},env)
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
  worker_id,name:'Inspect',status:'done',model:'actual-model',effort:'medium',mode:'full-access',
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
 const finished=b.waitFinish(dispatch_id)
 b.promptDone(b.store.worker(worker_id)!,b.store.dispatch(dispatch_id)!,text)
 await finished
 const wake=b.store.pendingWakes('coordinator')[0]
 expect(wake.text).toContain(conclusion)
 expect(wake.text).not.toContain("I'll inspect")
 expect(b.traySnapshot('test')[0].summary).toEndWith(conclusion)
 expect(b.traySnapshot('test')[0].summary).not.toContain("I'll inspect")

 const events:unknown[]=[]
 b.winSubs.set('coordinator',new Set([event=>events.push(event)]))
 await callTool('read_worker',{worker_id},env)
 expect(b.store.pendingWakes('coordinator')).toHaveLength(0)
 expect(events).toContainEqual({type:'cancel_wake',wake:{id:wake.id,pane:'test'}})
})

test('report_done accepts succeeded and the follow-up preamble names the current dispatch',async()=>{
 const {b,env,prompts}=await setup()
 const {worker_id,dispatch_id}=await callTool('delegate_task',{task:'Inspect',mode:'read-only'},env)
 const workerEnv={...env,TERN_ORCH_WORKER_ID:worker_id,TERN_ORCH_DISPATCH_ID:dispatch_id}
 const report={outcome:'succeeded',subject:'Complete',summary:'Inspection complete.'}
 expect(schemas.report_done.properties.outcome.enum).toContain('succeeded')
 expect(await callTool('report_done',{...report,dispatch_id},workerEnv)).toEqual({ok:true,dispatch_id})
 expect(b.store.dispatch(dispatch_id)?.status).toBe('done')
 expect(b.store.worker(worker_id)?.status).toBe('done')
 expect(b.store.pendingWakes('coordinator')[0].text).toContain('done: Complete')

 const followup=await callTool('send_to_worker',{worker_id,task:'Review findings'},env)
 expect(prompts.at(-1)).toContain('ALWAYS call report_done')
 expect(prompts.at(-1)).toContain('including read-only analysis and research')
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
 expect(b.traySnapshot(w.pane)[0].doing).toBe('Get-Content workspace-overview.txt')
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
