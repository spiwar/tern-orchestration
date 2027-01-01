import {afterEach,expect,test} from 'bun:test'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import extension,{wrappedReceiptBatch} from '../omp-extension/tern-orchestration'
import {Broker} from '../src/broker'
import {install,uninstall} from '../src/cli'
import {toolsFor} from '../src/mcp-server'
import {compactWake} from '../src/preamble'
import {TraySession} from '../src/tray-session'
import {apc,TspProxy} from '../src/tsp-proxy'

const directories:string[]=[]
const brokers:Broker[]=[]
const cleanups:(()=>void|Promise<void>)[]=[]
const environment=new Map<string,string|undefined>()

function tempDir(){
 const dir=mkdtempSync(join(tmpdir(),'orch-omp-'))
 directories.push(dir)
 return dir
}

function env(values:Record<string,string|undefined>){
 const full:Record<string,string|undefined>={
  TERN_ORCH_TSP_WRAPPED:undefined,TERN_ORCH_CONNECTION:undefined,TERN_ORCH_GENERATION:undefined,
  TERN_ORCH_WORKER_ID:undefined,TERN_ORCH_DISPATCH_ID:undefined,...values,
 }
 for(const [key,value] of Object.entries(full)){
  if(!environment.has(key))environment.set(key,process.env[key])
  if(value===undefined)delete process.env[key]
  else process.env[key]=value
 }
}

afterEach(async()=>{
 try{
  for(const cleanup of cleanups.splice(0).reverse())await cleanup()
 }finally{
  try{
   for(const broker of brokers.splice(0))await broker.stop()
  }finally{
   for(const dir of directories.splice(0))rmSync(dir,{recursive:true,force:true})
   for(const [key,value] of environment){
    if(value===undefined)delete process.env[key]
    else process.env[key]=value
   }
   environment.clear()
  }
 }
})

async function setup(){
 const dir=tempDir()
 const broker=new Broker({dataDir:dir,settingsPath:join(dir,'settings.json'),runtimeFactory:()=>({
  async start(){},async stop(){},
 })})
 brokers.push(broker)
 await broker.start()
 return {broker,dir}
}

async function eventually<T>(check:()=>T|undefined|false):Promise<T>{
 const deadline=Date.now()+2400
 do{
  const found=check()
  if(found!==undefined&&found!==false)return found
  await delay(10)
 }while(Date.now()<deadline)
 throw new Error('Timed out waiting for broker or extension state')
}

async function stream(broker:Broker,path:string){
 const controller=new AbortController()
 const response=await fetch(broker.url+path+'&token='+broker.token,{signal:controller.signal})
 expect(response.ok).toBe(true)
 const reader=response.body!.getReader()
 const decoder=new TextDecoder()
 let buffer=''
 async function close(){
  controller.abort()
  await reader.cancel().catch(()=>{})
 }
 cleanups.push(close)
 return {
  close,
  async next(){
   while(!buffer.includes('\n')){
    const {done,value}=await reader.read()
    if(done)throw new Error('Broker stream closed')
    buffer+=decoder.decode(value,{stream:true})
   }
   const newline=buffer.indexOf('\n')
   const event=JSON.parse(buffer.slice(0,newline))
   buffer=buffer.slice(newline+1)
   return event
  },
 }
}

function mockPi(cwd:string,sessionManager?:{getSessionFile():string|undefined;getSessionId():string},options?:Parameters<typeof extension>[1]){
 const handlers=new Map<string,Function>()
 const tools=new Map<string,any>()
 const renderers=new Map<string,Function>()
 const commands=new Map<string,Function>()
 const messages:{message:any;options:any}[]=[]
 const widgets:(string[]|undefined)[]=[]
 const widgetPlacements:string[]=[]
 const notices:string[]=[]
 const context={
  cwd,sessionManager,isIdle:()=>true,ui:{
   setWidget(id:string,lines:string[]|undefined,options:{placement:string}){
    expect(id).toBe('tern-orchestration'); widgets.push(lines);widgetPlacements.push(options.placement)
   },
   notify(message:string){notices.push(message)},
  },
 }
 const schema=(type:string)=> (options={})=>({type,...options})
 const pi={
  typebox:{Type:{
   Object:(properties:object,options:object)=>({type:'object',properties,...options}),
   String:schema('string'),Boolean:schema('boolean'),Integer:schema('integer'),Number:schema('number'),
   Array:(items:object,options:object)=>({type:'array',items,...options}),
   Literal:(value:string)=>({const:value}),Union:(anyOf:object[],options:object)=>({anyOf,...options}),
   Optional:(value:object)=>({...value,optional:true}),
  }},
  on:(name:string,handler:Function)=>handlers.set(name,handler),
  registerTool:(tool:any)=>tools.set(tool.name,tool),
  registerMessageRenderer:(name:string,renderer:Function)=>renderers.set(name,renderer),
  registerCommand:(name:string,command:{handler:Function})=>commands.set(name,command.handler),
  sendMessage:(message:any,options:any)=>messages.push({message,options}),
 }
 extension(pi,options)
 cleanups.push(()=>handlers.get('session_shutdown')?.({},context))
 return {
  handlers,tools,renderers,commands,messages,widgets,widgetPlacements,notices,context,
  start:()=>handlers.get('session_start')?.({},context),
  call:(name:string,args:object)=>tools.get(name).execute('call',args,undefined,undefined,context),
 }
}

test('omp stream snapshots, routes, cancels and falls back pane by pane',async()=>{
 const {broker}=await setup()
 const {worker_id}=await broker.delegate({task:'Review changes',name:'Review',agent:'codex',model:'test-model',effort:'low',pane:'omp-pane',window_key:'window'})
 broker.store.updateWorker(worker_id,{status:'done',summary:'Reviewed changes',toolCount:2,settledAt:Date.now()})
 const oldWake=broker.store.wake({pane:'omp-pane',windowKey:'window',kind:'wake_coordinator',text:'Earlier completion',workerId:worker_id})
 const otherWake=broker.store.wake({pane:'other',windowKey:'window',kind:'wake_coordinator',text:'Other pane'})
 const windowEvents:any[]=[]
 broker.winSubs.set('window',new Set([event=>windowEvents.push(event)]))
 const omp=await stream(broker,'/omp/stream?pane=omp-pane&windowKey=window')
 expect(await omp.next()).toMatchObject({type:'snapshot',workers:[{id:worker_id}],wakes:[{id:oldWake.id}]})
 expect(windowEvents).toEqual([{type:'cancel_wake',wake:{id:oldWake.id,pane:'omp-pane'}}])

 const window=await stream(broker,'/window/stream?windowKey=window')
 expect(await window.next()).toMatchObject({type:'snapshot',wakes:[{id:otherWake.id}]})
 broker.emitTray('omp-pane')
 expect(await omp.next()).toMatchObject({type:'update',workers:[{id:worker_id,status:'done'}]})
 const direct=broker.queueWake('omp-pane','wake_coordinator','Completion',worker_id)
 expect(await omp.next()).toMatchObject({
  type:'wake_coordinator',wake:{id:direct.id},
  worker:{name:'Review',agent:'codex',model:'test-model',effort:'low',status:'done',toolCount:2,summary:'Reviewed changes',elapsedMs:expect.any(Number)},
 })
 expect(windowEvents.some(event=>event.type==='wake_coordinator')).toBe(false)
 await fetch(broker.url+'/api/workers/'+worker_id+'/read',{headers:{authorization:'Bearer '+broker.token}})
 expect(await omp.next()).toMatchObject({type:'cancel_wake',wake:{id:oldWake.id,pane:'omp-pane'}})
 expect(await omp.next()).toMatchObject({type:'cancel_wake',wake:{id:direct.id,pane:'omp-pane'}})
 expect(broker.store.pendingWakesForPane('omp-pane')).toEqual([])

 await omp.close()
 await eventually(()=>!broker.ompSubs.get('omp-pane')?.size)
 const fallback=broker.queueWake('omp-pane','wake_coordinator','Window fallback',worker_id)
 expect(windowEvents.at(-1)).toEqual({type:'wake_coordinator',wake:fallback})
})

test('standalone omp consumes only the host emoji hint without changing the existing policy',()=>{
 const dir=tempDir(),path=join(dir,'broker.json')
 writeFileSync(path,JSON.stringify({url:'http://localhost',token:'test'}))
 writeFileSync(join(dir,'wave.png'),'')
 const hook=(value?:string)=>{
  env({TERN_ORCH_BROKER:path,TERN_PANE:'emoji-pane',TERN_EMOJI_PACK:dir,TERN_EMOJI_GUIDANCE:value})
  return mockPi(dir).handlers.get('before_agent_start')
 }
 expect(hook()).toBeUndefined()
 expect(hook('')).toBeUndefined()
 const hint='Host policy · 雪. Custom chat emojis: :wave: (hello, friend)'
 const systemPrompt=['base','other extension']
 expect(hook(hint)!({type:'before_agent_start',prompt:'Hello',systemPrompt})).toEqual({systemPrompt:[...systemPrompt,hint]})
 expect(systemPrompt).toEqual(['base','other extension'])
})

test('extension stays dormant without a pane or broker file',async()=>{
 const {dir}=await setup()
 const path=join(dir,'broker.json')
 env({TERN_ORCH_BROKER:path,TERN_PANE:undefined,TERN_WINDOW_PANE:undefined})
 expect(mockPi(dir).tools.size).toBe(0)
 env({TERN_ORCH_BROKER:undefined,TERN_PANE:'pane',LOCALAPPDATA:dir,HOME:dir})
 const dormant=mockPi(dir)
 expect(dormant.tools.size).toBe(0)
 expect(dormant.handlers.size).toBe(0)
})

test('native tools, receipts, wake acknowledgement, and widget work with a live broker',async()=>{
 const {broker,dir}=await setup()
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'native-pane',TERN_WINDOW_PANE:'unused-pane',TERN_WINDOW_KEY:'native-window',TERN_ORCH_TSP_WRAPPED:undefined})
 const mock=mockPi(dir)
 expect(mock.tools.size).toBe(15)
 for(const tool of mock.tools.values()){
  expect(tool.renderCall).toBeFunction()
  expect(tool.renderResult).toBeFunction()
 }
 expect([...mock.tools.keys()].sort()).toEqual(toolsFor('coordinator').map(tool=>tool.name).sort())
 expect([...mock.tools.values()].every(tool=>tool.loadMode==='essential')).toBe(true)
 mock.start()
 await eventually(()=>mock.widgets.length>0)
 expect(mock.widgets[0]).toBeUndefined()
 broker.store.createWorker({task:'other',pane:'other-pane',windowKey:'native-window',cwd:dir,status:'running'})
 const agents=await mock.call('list_agents',{agent:'codex'})
 expect(agents.details.workers).toEqual([])
 expect(agents.details.available_agents).toMatchObject([{id:'codex'}])

 const tool=mock.tools.get('delegate_task')
 expect(tool.parameters.properties.name.description).toBe(toolsFor('coordinator').find(tool=>tool.name==='delegate_task')!.inputSchema.properties.name.description)
 expect(tool.renderCall({task:'Review changes'}).render(100)).toEqual(['Worker · auto · default model · delegating'])
 expect(tool.parameters.properties).not.toHaveProperty('wait')
 expect(tool.parameters.properties).not.toHaveProperty('timeout_ms')
 expect(tool.parameters.properties).not.toHaveProperty('mode')
 expect(mock.tools.get('handoff_session').parameters.properties).not.toHaveProperty('mode')
 expect(tool.description).toMatch(/async.*external.*ACP/i)
 expect(tool.description).toMatch(/return.*immediate/i)
 expect(tool.description).toMatch(/prefer.*native subagents/i)
 expect(mock.tools.get('list_agents').description).toMatch(/external.*ACP/i)
 const delegated=await mock.call('delegate_task',{task:'Review changes',name:'Review',model:'test-model',pane:'ignored',cwd:'ignored',wait:true,timeout_ms:50,mode:'read-only'})
 expect(delegated.details).toMatchObject({status:'running',worker:{status:'running'}})
 expect(delegated.details.next).toContain('Completion will wake this chat automatically.')
 const {worker_id,dispatch_id}=delegated.details
 expect(broker.store.worker(worker_id)).toMatchObject({
  pane:'native-pane',windowKey:'native-window',cwd:dir,agent:'codex',model:'test-model',mode:'ask',
 })
 expect(tool.renderCall({name:'Review',agent:'codex',model:'test-model'},{},{}).render(100)).toEqual(['Review · codex · test-model · delegating'])
 expect(tool.renderResult(delegated,{},{}).render(100)).toEqual(['Review · codex · test-model · running'])
 await eventually(()=>mock.widgets.at(-1)?.[0]?.includes('running'))
 expect(mock.widgetPlacements.every(placement=>placement==='belowEditor')).toBe(true)

 mock.context.isIdle=()=>false
 const cancelled=broker.queueWake('native-pane','wake_coordinator','Should never display',worker_id)
 expect((await mock.call('read_worker',{worker_id})).details).toMatchObject({worker_id,status:'running'})
 await eventually(()=>!broker.store.pendingWakesForPane('native-pane').some(wake=>wake.id===cancelled.id))
 mock.context.isIdle=()=>true
 const widgetId='a_'+'1'.repeat(16)
 broker.store.saveWidget({id:widgetId,workerId:worker_id,dispatchId:dispatch_id,kind:'doc',title:'Notes',summary:'Key points',placement:'inline',pane:'native-pane',windowKey:'native-window',createdAt:Date.now()})
 broker.reportDone(worker_id,dispatch_id,{outcome:'done',subject:'Finished',summary:'Reviewed changes'})
 const [{message,options}]=await eventually(()=>mock.messages.length?mock.messages:undefined)
 expect(message.content).toContain('Reviewed changes')
 expect(message.content).toContain('\n[tern-orch-visual] ')
 expect(message.content).toContain(widgetId)
 expect(message.details.wake.text).toBe(message.content)
 expect(message.details.wake.dispatchId).toBe(dispatch_id)
 expect(message).toMatchObject({
  customType:'tern-orch-receipt',display:true,
  details:{worker:{name:'Review',status:'done',model:'test-model',toolCount:0}},
 })
 expect(options).toEqual({deliverAs:'aside'})
 const {id}=message.details.wake
 await eventually(()=>broker.store.db.query('SELECT status FROM wakes WHERE id=?').get(id)&&
  (broker.store.db.query('SELECT status FROM wakes WHERE id=?').get(id) as {status:string}).status==='delivered')
 expect(mock.messages).toHaveLength(1)
 const renderer=mock.renderers.get('tern-orch-receipt')!
 expect(renderer(message,{expanded:false},{}).render(100)).toEqual([
  expect.stringMatching(/^✓ Review finished · test-model · \ds · 0 tools — Reviewed changes$/),
 ])
 mock.commands.get('workers')?.('',mock.context)
 expect(mock.notices).toEqual(['Review · codex · test-model · done · 0 tools — Reviewed changes'])
 broker.dismissWorker(worker_id)
 await eventually(()=>mock.widgets.at(-1)===undefined)
})

test('remote native tools expose strict schemas, action cards, expanded output, and wake receipts',async()=>{
 const {broker,dir}=await setup()
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'remote-pane',TERN_WINDOW_KEY:'remote-window',TERN_ORCH_TSP_WRAPPED:undefined})
 const mock=mockPi(dir)
 const remote=['list_hosts','remote_exec','remote_job','remote_transfer']
 const mcp=toolsFor('coordinator')
 for(const name of remote){
  const tool=mock.tools.get(name),schema=mcp.find(item=>item.name===name)!
  expect(tool.description).toBe(schema.description)
  expect(tool.description).not.toMatch(/configured|remote\.json/i)
  expect(Object.keys(tool.parameters.properties).sort()).toEqual(Object.keys(schema.inputSchema.properties).sort())
  expect(tool.parameters.additionalProperties).toBe(false)
 }
 const transferTool=mock.tools.get('remote_transfer')
 const {source,destination}=transferTool.parameters.properties
 expect(source.additionalProperties).toBe(false)
 expect(destination.additionalProperties).toBe(false)
 expect(source.properties).not.toHaveProperty('folder')
 const folder=destination.properties.folder
 const mcpFolder=mcp.find(item=>item.name==='remote_transfer')!.inputSchema.properties.destination.properties.folder
 expect(folder).toMatchObject({optional:true,description:mcpFolder.description})
 expect(folder.anyOf.map((option:{const:string})=>option.const)).toEqual(mcpFolder.enum)

 const list=mock.tools.get('list_hosts')
 expect(compactLine(list.renderCall({details:true,toolchains:['git','bun']}))).toBe('List hosts · details · git, bun')
 expect(compactLine(list.renderCall({}))).toBe('List hosts')
 const hosts={hosts:[
  {id:1,name:'win',state:'running',kind:'windows',rtt_ms:12,compatible:true,enabled:true,workspace:'/srv/workspace',receiver_id:'r_secret',info:{os:'Windows',env:{SECRET:'leak'},toolchains:['git']}},
  {id:2,name:'mac',state:'offline',kind:'darwin',enabled:false,receiver_id:'r_hidden',error:'unreachable'},
 ]}
 expect(compactLine(list.renderResult({details:hosts}))).toBe('List hosts · 2 hosts · win running, mac offline')
 expect(compactLine(list.renderResult({details:{hosts:[]}}))).toBe('List hosts · no hosts')
 expect(compactLine(list.renderResult({details:{ok:false,error:'Access denied'}}))).toBe('List hosts · Access denied')
 const expandedHosts=list.renderResult({details:hosts},{expanded:true})
 expect(expandedHosts.isTranscriptBlockCompact()).toBe(false)
 const hostLines:string[]=expandedHosts.render(200)
 expect(hostLines).toHaveLength(2)
 expect(hostLines[0]).toContain('win · running · windows · 12ms · enabled')
 expect(hostLines[0]).toContain('workspace: /srv/workspace')
 expect(hostLines[0]).toContain('toolchains')
 expect(hostLines[0]).not.toContain('r_secret')
 expect(hostLines[0]).not.toContain('SECRET')
 expect(hostLines[1]).toContain('mac · offline · darwin · disabled')
 expect(hostLines[1]).toContain('error: unreachable')
 expect(hostLines[1]).not.toContain('r_hidden')

 const exec=mock.tools.get('remote_exec')
 expect(exec.parameters.properties.env).toMatchObject({type:'object',optional:true,additionalProperties:{type:'string'}})
 expect(compactLine(exec.renderCall({host:'win',argv:['git','status'],cwd:'C:/repo',background:true}))).toBe('Run on win · git status · background')
 const job={job_id:'rj_'+'a'.repeat(32),host:'win',argv:['git','status'],cwd:'C:/repo',state:'done',startedAt:1000,endedAt:2500,exitCode:0,stdout:'ok\n',stderr:''}
 expect(compactLine(exec.renderResult({details:job}))).toBe('Run on win · done · exit 0 · ok')
 expect(compactLine(exec.renderResult({details:{ok:false,error:'not allowed'}}))).toBe('Run on host · not allowed')
 const longJob={...job,stdout:Array.from({length:30},(_,i)=>'line '+i).join('\n')}
 const execLines:string[]=exec.renderResult({details:longJob},{expanded:true}).render(200)
 expect(execLines.some(line=>line.includes('argv: git status'))).toBe(true)
 expect(execLines.some(line=>line.includes('cwd: C:/repo'))).toBe(true)
 expect(execLines.some(line=>line.includes('exit 0'))).toBe(true)
 expect(execLines.some(line=>line.includes('line 29'))).toBe(true)
 const hugeJob={...job,stdout:'x'.repeat(16*1024+100)}
 const hugeLines:string[]=exec.renderResult({details:hugeJob},{expanded:true}).render(200)
 expect(hugeLines.at(-1)).toContain('use remote_job({action:"output"}) for more')

 const jobTool=mock.tools.get('remote_job')
 expect(jobTool.parameters.properties.action.anyOf).toContainEqual({const:'wait'})
 expect(compactLine(jobTool.renderCall({action:'wait',job_id:job.job_id}))).toBe('Wait for '+job.job_id)
 expect(compactLine(jobTool.renderCall({action:'list'}))).toBe('List jobs')
 expect(compactLine(jobTool.renderCall({action:'status',job_id:job.job_id}))).toBe('Status '+job.job_id)
 expect(compactLine(jobTool.renderCall({action:'output',job_id:job.job_id,stream:'stderr',offset:20}))).toBe('Output '+job.job_id+' · stderr · offset 20')
 expect(compactLine(jobTool.renderCall({action:'cancel',job_id:job.job_id}))).toBe('Cancel '+job.job_id)
 expect(compactLine(jobTool.renderResult({details:{jobs:[job,{...job,job_id:'rj_'+'b'.repeat(32),host:'mac',state:'running'}]}}))).toBe('List jobs · 2 jobs · win done, mac running')
 expect(compactLine(jobTool.renderResult({details:job}))).toBe('Job '+job.job_id+' · win · done · exit 0')
 for(const state of ['connecting','awaiting_approval','dispatching','running','unknown']){
  const details={job_id:job.job_id,host:job.host,state}
  for(const tool of [exec,jobTool]){
   const line=compactLine(tool.renderResult({details}))
   expect(line).toContain(state.replace('_',' '))
   if(state==='unknown')expect(line).toContain('disconnected')
   if(state!=='running'&&state!=='unknown')expect(line).toContain(job.job_id)
  }
 }
 const output={job_id:job.job_id,host:'win',stream:'stdout',offset:0,next_offset:4096,has_more:true,text:'line1\nline2'}
 expect(compactLine(jobTool.renderResult({details:output}))).toBe('Output '+job.job_id+' · win · stdout · more available · line1 line2')
 const outputLines:string[]=jobTool.renderResult({details:output},{expanded:true}).render(200)
 expect(outputLines.some(line=>line.includes('offset 0..4096'))).toBe(true)
 expect(outputLines.some(line=>line.includes('line2'))).toBe(true)
 expect(outputLines.at(-1)).toContain('offset:4096')
 const paged={job_id:job.job_id,host:'win',stream:'stdout',offset:0,next_offset:16*1024,has_more:true,truncated:true,dropped_bytes:2048,text:Array.from({length:60},(_,i)=>'page '+i).join('\n')}
 expect(compactLine(jobTool.renderResult({details:paged}))).toContain('more available · truncated · 2 KB')
 const pagedLines:string[]=jobTool.renderResult({details:paged},{expanded:true}).render(200)
 expect(pagedLines.some(line=>line.includes('offset 0..16384'))).toBe(true)
 expect(pagedLines.some(line=>line.includes('page 59'))).toBe(true)
 expect(pagedLines.some(line=>line.includes('truncated: true · dropped_bytes: 2048'))).toBe(true)
 expect(pagedLines.at(-1)).toContain('offset:16384')
 expect(compactLine(jobTool.renderResult({details:{ok:false,error:'denied'}}))).toBe('Remote job · denied')

 expect(compactLine(transferTool.renderCall({source:{host:'local',path:'/repo/a'},destination:{host:'win',folder:'downloads',path:'b'}}))).toBe('Transfer · local:/repo/a → win:downloads/b · file')
 expect(compactLine(transferTool.renderResult({details:{host:'win',strategy:'file',path:'D:/Incoming/b'}}))).toBe('Transfer to win · file · D:/Incoming/b')
 expect(compactLine(transferTool.renderCall({source:{host:'win',path:'C:/work/b'},destination:{host:'local',path:'/repo/a'}}))).toBe('Transfer · win:C:/work/b → local:/repo/a · file')
 expect(compactLine(transferTool.renderCall({source:{host:'local',path:'C:/repo'},destination:{host:'win',path:'C:/dest'},strategy:'revision'}))).toBe('Transfer · local:C:/repo → win:C:/dest · revision')
 const transferred={host:'win',transfer_id:'t_1',bytes:2048,sha256:'abc123',path:'C:/dest',strategy:'revision',revision:'main',files:2}
 expect(compactLine(transferTool.renderResult({details:transferred}))).toBe('Transfer to win · revision · 2 KB · 2 files · C:/dest')
 const transferLines:string[]=transferTool.renderResult({details:transferred},{expanded:true}).render(200)
 expect(transferLines.some(line=>line.includes('transfer: t_1'))).toBe(true)
 expect(transferLines.some(line=>line.includes('sha256: abc123'))).toBe(true)
 expect(transferLines.some(line=>line.includes('files: 2'))).toBe(true)
 expect(compactLine(transferTool.renderResult({details:{...transferred,files:['a.ts','b.ts']}}))).toBe('Transfer to win · revision · 2 KB · 2 files · C:/dest')

 const wakeText='[Remote job '+job.job_id+' done on win] exit 0 · 3 files changed'
 const receipt=mock.renderers.get('tern-orch-receipt')!
 expect(compactLine(receipt({content:wakeText,details:{wake:{id:'w1',kind:'wake_coordinator',text:wakeText}}},{expanded:false},{}))).toBe('✓ Remote job '+job.job_id+' · done · win — exit 0 · 3 files changed')
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'remote-pane',TERN_WINDOW_KEY:'remote-window',TERN_ORCH_TSP_WRAPPED:'1'})
 const wrapped=mockPi(dir).renderers.get('tern-orch-receipt')!
 expectWrappedReceipt(wrapped({content:wakeText,details:{wake:{id:'w1',kind:'wake_coordinator',text:wakeText}}},{expanded:false},{}).render(100),wakeText,100)

 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'remote-pane',TERN_WINDOW_KEY:'remote-window',TERN_ORCH_TSP_WRAPPED:undefined})
 mock.start()
 await eventually(()=>broker.ompSubs.get('remote-pane')?.size||undefined)
 const consumed=broker.queueWake('remote-pane','wake_coordinator','[Remote job already observed]')
 broker.resolveWake(consumed,'delivered')
 const queued=broker.queueWake('remote-pane','wake_coordinator',wakeText)
 const {message,options}=await eventually(()=>mock.messages[0])
 expect(message.content).toBe(wakeText)
 expect(message.details.wake).toMatchObject({id:queued.id,text:wakeText})
 expect(options).toEqual({triggerTurn:true,deliverAs:'followUp'})
 await eventually(()=>{
  const row=broker.store.db.query('SELECT status FROM wakes WHERE id=?').get(queued.id) as {status:string}|undefined
  return row?.status==='delivered'
 })
})

test('native auto execution gets a background receipt from brokers that ignore the auto header',async()=>{
 const {broker,dir}=await setup()
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'background'})
 const mock=mockPi(dir)
 const exec=mock.tools.get('remote_exec')
 const args={host:'build',argv:['git','status'],cwd:'/repo'}
 const job={job_id:'rj_'+'c'.repeat(32),host:args.host,state:'connecting'}
 const requests:unknown[]=[]
 broker.fetch=async req=>{
  requests.push(await req.json())
  return Response.json(job)
 }
 expect(exec.parameters.properties.background.optional).toBe(true)
 expect(exec.parameters.properties.background.default).toBeUndefined()
 expect(compactLine(exec.renderCall(args))).not.toContain('background')
 const result=await mock.call('remote_exec',args)
 expect(requests).toEqual([{...args,background:true}])
 expect(JSON.parse(result.content[0].text)).toMatchObject(job)
 expect(compactLine(exec.renderResult(result))).toContain(job.job_id)
})

async function nativeExec(){
 const {broker,dir}=await setup()
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'auto'})
 const session=(id:string)=>({getSessionFile:()=>undefined,getSessionId:()=>id})
 const mock=mockPi(dir,session('current'))
 const args={host:'build',argv:['git','status'],cwd:'/repo',timeout_ms:30_000,client_request_id:'status'}
 const job={job_id:'rj_'+'f'.repeat(32),host:args.host,state:'running'}
 const controller=Reflect.get(broker,'remoteController')
 const input=async(source:string,text:string,ctx=mock.context)=>{
  const response=await mock.handlers.get('input')!({type:'input',source,text},ctx)
  expect(response?.action??'continue').toBe('continue')
 }
 return {mock,session,args,job,controller,input,broker}
}

test('native auto execution returns fast results inline and keeps explicit background and foreground distinct',async()=>{
 const {mock,args,job,controller}=await nativeExec()
 const done={...job,state:'done',exitCode:0,stdout:'clean\n',stderr:''}
 const calls:unknown[]=[]
 Reflect.set(controller,'tool',async(_binding:unknown,name:string,payload:{background:boolean},_signal:unknown,_progress:unknown,auto=false)=>{
  calls.push({name,payload,auto})
  return auto||!payload.background?done:job
 })
 mock.start()
 const result=await mock.call('remote_exec',args)
 expect(result.details).toEqual(done)
 expect(JSON.parse(result.content[0].text)).toEqual(done)
 expect((await mock.call('remote_exec',{...args,background:true})).details).toEqual(job)
 expect((await mock.call('remote_exec',{...args,background:false})).details).toEqual(done)
 expect(calls).toEqual([
  {name:'remote_exec',payload:{...args,background:true},auto:true},
  {name:'remote_exec',payload:{...args,background:true},auto:false},
  {name:'remote_exec',payload:{...args,background:false},auto:false},
 ])
})

test('native prompt admission clears consumed input but preserves subsequent steering before a tool',async()=>{
 const {mock,session,args,job,controller,input}=await nativeExec()
 const calls:unknown[]=[]
 Reflect.set(controller,'tool',async(_binding:unknown,name:string,_payload:unknown,_signal:unknown,_progress:unknown,auto=false)=>{
  calls.push({name,auto})
  return job
 })
 mock.start()
 const ctx={...mock.context,hasPendingMessages:()=>true}
 const start=mock.handlers.get('before_agent_start')!
 await input('interactive','Run the command')
 await start({reason:'prompt',prompt:'Run the command'},mock.context)
 await mock.handlers.get('input')!({source:'interactive',text:'Later',streamingBehavior:'followUp'},ctx)
 const exec=()=>mock.tools.get('remote_exec').execute('run',args,undefined,undefined,ctx)
 const wait=()=>mock.tools.get('remote_job').execute('wait',{action:'wait',job_id:job.job_id},undefined,undefined,ctx)
 expect((await exec()).details).toEqual(job)
 expect((await wait()).details).toEqual(job)
 await input('rpc','Change course',ctx)
 await start({reason:'prompt',prompt:'Other'},{...ctx,sessionManager:session('other')})
 await start({reason:'prompt',prompt:'Child'},{...ctx,agent:{kind:'sub'}})
 expect((await exec()).details).toEqual(job)
 expect((await wait()).details.wait_interrupted).toBe(true)
 expect(calls).toEqual([{name:'remote_exec',auto:true},{name:'remote_job',auto:false},{name:'remote_exec',auto:false}])
})

test('native auto latches steering until observer readiness without an update callback',async()=>{
 const {mock,args,job,controller,input,broker}=await nativeExec()
 const receive=Promise.withResolvers<void>(),deliver=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
 cleanups.push(()=>{deliver.resolve();release.resolve()})
 const fetch=broker.fetch.bind(broker)
 const requests:(string|null)[]=[]
 broker.fetch=async(req,server)=>{
  if(new URL(req.url).pathname==='/api/remote/remote_exec'){
   requests.push(req.headers.get('accept'))
   receive.resolve()
   await deliver.promise
  }
  return fetch(req,server)
 }
 let ready=false
 const interrupts:boolean[]=[]
 Reflect.set(controller,'tool',async(_binding:unknown,_name:string,_payload:unknown,_signal:unknown,progress:(stage:string,host:string)=>void)=>{
  ready=true
  progress('connecting',job.host)
  progress('waiting',job.host)
  await release.promise
  return job
 })
 Reflect.set(controller,'interrupt',()=>{
  interrupts.push(ready)
  if(ready)release.resolve()
 })
 mock.start()
 const pending=mock.call('remote_exec',args)
 await receive.promise
 await input('interactive','What is running?')
 deliver.resolve()
 expect((await pending).details).toEqual(job)
 expect(requests).toEqual(['application/x-ndjson'])
 expect(interrupts).toEqual([true])
})

test('native auto only interrupts live observers once when calls overlap',async()=>{
 const {mock,args,job,controller,input}=await nativeExec()
 const release=Promise.withResolvers<void>()
 cleanups.push(()=>release.resolve())
 let calls=0,interrupts=0
 Reflect.set(controller,'tool',async(_binding:unknown,_name:string,_payload:unknown,_signal:unknown,progress:(stage:string,host:string)=>void)=>{
  progress('connecting',job.host)
  if(++calls>1)await release.promise
  return job
 })
 Reflect.set(controller,'interrupt',()=>{interrupts++;release.resolve()})
 mock.start()
 expect((await mock.call('remote_exec',args)).details).toEqual(job)
 await input('interactive','Next command')
 await mock.handlers.get('before_agent_start')!({reason:'prompt',prompt:'Next command'},mock.context)
 const ready=Promise.withResolvers<void>()
 let updates=0
 const pending=['first','second'].map(id=>mock.tools.get('remote_exec').execute(id,{...args,client_request_id:id},undefined,()=>{
  if(++updates===2)ready.resolve()
 },mock.context))
 await ready.promise
 expect(interrupts).toBe(0)
 await input('interactive','Show progress')
 await Promise.all(pending)
 expect(interrupts).toBe(1)
 expect(calls).toBe(3)
})

for(const queued of [true,false])test(`native auto launches once without observing input queued ${queued?'before':'during'} authorization`,async()=>{
 const {mock,args,job,controller,input}=await nativeExec()
 const calls:unknown[]=[]
 Reflect.set(controller,'tool',async(_binding:unknown,name:string,payload:unknown,_signal:unknown,_progress:unknown,auto=false)=>{
  calls.push({name,payload,auto})
  return job
 })
 mock.start()
 const ctx={...mock.context,hasPendingMessages:()=>queued}
 if(queued)await input('interactive','Change course',ctx)
 const pending=mock.tools.get('remote_exec').execute('run',args,undefined,undefined,ctx)
 if(!queued)await input('rpc','Change course',ctx)
 expect((await pending).details).toEqual(job)
 expect(calls).toEqual([{name:'remote_exec',payload:{...args,background:true},auto:false}])
})

for(const interrupt of [false,true])test(`native auto ${interrupt?'releases on same-session human input':'ignores unrelated and synthetic input'} without cancelling or relaunching`,async()=>{
 const {mock,session,args,job,controller,input}=await nativeExec()
 const calls:unknown[]=[],interrupts:unknown[]=[]
 const release=Promise.withResolvers<void>()
 cleanups.push(()=>release.resolve())
 let observer:AbortSignal|undefined
 Reflect.set(controller,'tool',async(binding:{sessionId:string},name:string,payload:unknown,signal:AbortSignal,progress:(stage:string,host:string)=>void,auto=false)=>{
  calls.push({sessionId:binding.sessionId,name,payload,auto})
  observer=signal
  progress('waiting',job.host)
  await release.promise
  return job
 })
 Reflect.set(controller,'interrupt',(binding:{sessionId:string})=>{
  interrupts.push(binding.sessionId)
  release.resolve()
 })
 mock.start()
 const ready=Promise.withResolvers<void>()
 const external=new AbortController()
 const pending=mock.tools.get('remote_exec').execute('run',args,external.signal,()=>ready.resolve(),mock.context)
 await ready.promise
 if(interrupt){
  await input('interactive','What is running?')
 }else{
  await input('interactive','Other session',{...mock.context,sessionManager:session('other')})
  await input('extension','Synthetic message')
  await input('rpc','  /workers')
  await input('interactive','  ')
  release.resolve()
 }
 const result=await pending
 expect(result.details).toEqual(job)
 expect(JSON.parse(result.content[0].text)).toEqual(job)
 expect(interrupts).toEqual(interrupt?['current']:[])
 expect(calls).toEqual([{sessionId:'current',name:'remote_exec',payload:{...args,background:true},auto:true}])
 expect(observer?.aborted).toBe(false)
 expect(external.signal.aborted).toBe(false)
})

test('explicit foreground remote execution streams safe progress and returns both output streams and exit code',async()=>{
 const {broker,dir}=await setup()
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'progress'})
 const mock=mockPi(dir)
 const exec=mock.tools.get('remote_exec')
 const args={host:'build',argv:['git','status'],cwd:'/repo',background:false,env:{LANG:'C',LABEL:'a\nb'}}
 expect(compactLine(exec.renderCall(args))).not.toContain('background')
 const job={job_id:'rj_'+'a'.repeat(32),host:'build',state:'done',exitCode:7,stdout:'partial\n',stderr:'warning\n'}
 const requests:unknown[]=[]
 broker.fetch=async req=>{
  requests.push({accept:req.headers.get('accept'),auto:req.headers.get('x-tern-remote-auto'),args:await req.json()})
  const frames=['connecting','awaiting_approval','executing','waiting'].map(progress=>
   JSON.stringify({progress,host:'build\n\u001b\u202e'}))
  return new Response([...frames,JSON.stringify({result:job})].join('\n'),{
   headers:{'content-type':'application/x-ndjson; charset=utf-8'},
  })
 }
 const updates:string[]=[]
 const result=await exec.execute('run',args,undefined,(partial:any)=>{
  updates.push(compactLine(exec.renderResult(partial,{isPartial:true})))
 },mock.context)
 expect(requests).toEqual([{accept:'application/x-ndjson',auto:null,args}])
 expect(updates).toEqual(['Connecting to build','Awaiting approval on build','Dispatching command to build','Waiting for job on build'])
 expect(result.details).toEqual(job)
 expect(JSON.parse(result.content[0].text)).toEqual(job)
 expect(compactLine(exec.renderResult(result))).toContain('exit 7')
})

test('native remote wait accepts JSON fallback, surfaces stream errors and aborts without sending cancel',async()=>{
 const {broker,dir}=await setup()
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'wait'})
 const mock=mockPi(dir)
 const tool=mock.tools.get('remote_job')
 const args={action:'wait',job_id:'rj_'+'b'.repeat(32)}
 const job={job_id:args.job_id,host:'build',state:'unknown'}
 const requests:unknown[]=[]
 broker.fetch=async req=>{
  requests.push(await req.json())
  if(requests.length===1)return Response.json(job)
  const body=requests.length===2?'{"error":"job missing"}\n':
   '{"progress":"waiting","host":"build"}\n'+JSON.stringify({result:job})+'\n'
  return new Response(body,{headers:{'content-type':'application/x-ndjson'}})
 }
 const controller=new AbortController()
 const wait=()=>tool.execute('wait',args,controller.signal,()=>controller.abort(new Error('stop waiting')),mock.context)
 expect((await wait()).details).toEqual(job)
 await expect(wait()).rejects.toThrow('job missing')
 await expect(wait()).rejects.toThrow('stop waiting')
 expect(requests).toEqual([args,args,args])
})

test('native remote wait yields to already queued human input before opening an observer',async()=>{
 const {broker,dir}=await setup()
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'queued'})
 const mock=mockPi(dir)
 const ctx={...mock.context,hasPendingMessages:()=>true}
 const args={action:'wait',job_id:'rj_'+'e'.repeat(32)}
 const requests:unknown[]=[]
 broker.fetch=async req=>{
  requests.push(await req.json())
  return Response.json({job_id:args.job_id,state:'done'})
 }
 await mock.handlers.get('input')!({type:'input',source:'interactive',text:'Please change course'},ctx)
 const result=await mock.tools.get('remote_job').execute('wait',args,undefined,undefined,ctx)
 expect(result.details).toMatchObject({job_id:args.job_id,wait_interrupted:true})
 expect(requests).toEqual([])
})

test('only human input in the waiting session interrupts the observer without consuming input or cancelling the job',async()=>{
 const {broker,dir}=await setup()
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'interrupt'})
 const session=(id:string)=>({getSessionFile:()=>undefined,getSessionId:()=>id})
 const mock=mockPi(dir,session('current'))
 mock.start()
 const tool=mock.tools.get('remote_job')
 const args={action:'wait',job_id:'rj_'+'d'.repeat(32)}
 const job={job_id:args.job_id,host:'build',state:'done',exitCode:0}
 const requests:unknown[]=[]
 const input=async(source:string,text:string,ctx=mock.context)=>{
  const response=await mock.handlers.get('input')!({type:'input',source,text},ctx)
  expect(response?.action??'continue').toBe('continue')
 }
 for(const source of [undefined,'interactive','rpc']){
  const release=Promise.withResolvers<void>()
  cleanups.push(()=>release.resolve())
  let observer:AbortSignal|undefined
  Reflect.set(Reflect.get(broker,'remoteController'),'tool',async(_binding:unknown,name:string,payload:unknown,signal:AbortSignal,progress:(stage:string,host:string)=>void)=>{
   requests.push({name,payload})
   observer=signal
   progress('waiting',job.host)
   await release.promise
   return job
  })
  const external=new AbortController()
  const ready=Promise.withResolvers<void>()
  const pending=tool.execute('wait',args,external.signal,()=>ready.resolve(),mock.context)
  await ready.promise
  if(!source){
   await input('interactive','another conversation',{...mock.context,sessionManager:session('other')})
   await input('extension','synthetic message')
   await input('rpc','  /workers')
   await input('interactive','  ')
   release.resolve()
   expect((await pending).details).toEqual(job)
  }else{
   await input(source,'What has finished so far?')
   const result=await pending
   expect(JSON.parse(result.content[0].text)).toMatchObject({job_id:args.job_id,wait_interrupted:true})
   expect(result.details).not.toHaveProperty('state')
   const line=compactLine(tool.renderResult(result))
   expect(line).toMatch(/interrupt/i)
   expect(line).toContain(args.job_id)
   await eventually(()=>observer?.aborted)
   release.resolve()
  }
  expect(external.signal.aborted).toBe(false)
 }
 expect(requests).toEqual(Array(3).fill({name:'remote_job',payload:args}))
})

async function workerTools(sessionId?:string){
 const {broker,dir}=await setup()
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'native-pane',TERN_WINDOW_KEY:'native-window'})
 const mock=mockPi(dir,sessionId?{getSessionFile:()=>undefined,getSessionId:()=>sessionId}:undefined)
 mock.start()
 await eventually(()=>mock.widgets.length>0)
 const delegated=await mock.call('delegate_task',{task:'Review changes',name:'Review'})
 const {worker_id,dispatch_id}=delegated.details
 await eventually(()=>mock.widgets.at(-1)?.[0]?.startsWith('Review · '))
 return {broker,mock,worker_id,dispatch_id,delegated}
}

test('native delegate includes coordination only in the parallel worker receipt',async()=>{
 const {mock,delegated}=await workerTools('native-parallel')
 const first=JSON.parse(delegated.content[0].text)
 expect(first).not.toHaveProperty('coordination')
 const result=await mock.call('delegate_task',{task:'Check coverage',name:'Coverage'})
 const second=JSON.parse(result.content[0].text)
 expect(second).toMatchObject({
  worker_id:result.details.worker_id,dispatch_id:result.details.dispatch_id,worker:{name:'Coverage',status:'running'},
  next:first.next,coordination:expect.stringMatching(/^2 workers run together.*send_to_worker.*never to announce edits.*list_agents/),
 })
 expect(result.content).toHaveLength(1)
 await eventually(()=>mock.widgets.at(-1)?.some(line=>line.includes('Coverage')))
 expect(mock.messages).toEqual([])
 expect(mock.notices).toEqual([])
})

function compactLine(component:any){
 expect(component.isTranscriptBlockCompact()).toBe(true)
 const lines=component.render(140)
 expect(lines).toHaveLength(1)
 expect(lines[0]).not.toMatch(/[\r\n]/)
 return lines[0]
}

test('send_to_worker distinguishes the requested mode from the actual delivery',async()=>{
 const {mock,worker_id}=await workerTools()
 const send=mock.tools.get('send_to_worker')
 const task='Check\n  the diff'
 for(const mode of ['queue','steer','interrupt']){
  expect(compactLine(send.renderCall({worker_id,mode,task}))).toBe(`Send to Review · ${mode} · Check the diff`)
 }
 await expect(mock.call('send_to_worker',{worker_id,mode:'steer_after_tool',task})).rejects.toThrow('invalid follow-up mode')
 const queued=await mock.call('send_to_worker',{worker_id,mode:'steer',task})
 expect(compactLine(send.renderResult(queued))).toBe('Review · queued · steer fallback')
 expect(compactLine(send.renderResult({content:queued.content}))).toBe('Review · queued · steer fallback')
 for(const delivery of ['steered','started','queued','waiting_for_tool','interrupted','adapter_started']){
  expect(compactLine(send.renderResult({details:{worker_id,delivery}}))).toBe(`Review · ${delivery}`)
 }
 expect(compactLine(send.renderCall({worker_id:'w_unknown',task:'x'.repeat(120)}))).toBe('Send to w_unknown · '+'x'.repeat(79)+'…')
 expect(compactLine(send.renderCall())).toBe('Send to Worker')
 expect(compactLine(send.renderResult({details:{worker:{name:'Tests'},delivery:'started'}}))).toBe('Tests · started')
 expect(compactLine(send.renderResult({details:{error:'follow-up cancelled'}}))).toBe('Worker · follow-up cancelled')
})

test('send_to_worker rejects ambiguous or invalid recipients and renders one batch with individual outcomes',async()=>{
 const {broker,mock,worker_id}=await workerTools('native-batch')
 const owner=broker.coordinators.current('native-pane')!
 expect(owner).toMatchObject({sessionId:'native-batch',readOnly:false})
 expect(broker.store.worker(worker_id)?.coordinatorId).toBe(owner.id)
 const send=mock.tools.get('send_to_worker'),task='Check the diff'
 expect(send.parameters.properties.worker_ids.minItems).toBe(1)
 expect(send.parameters.properties.worker_ids).not.toHaveProperty('uniqueItems')
 for(const selectors of [{},{worker_id,worker_ids:[worker_id]},{worker_ids:[]},{worker_ids:[worker_id,' ']},{worker_ids:worker_id}]){
  await expect(mock.call('send_to_worker',{...selectors,task})).rejects.toThrow(/worker_id/)
 }
 await expect(mock.call('send_to_worker',{worker_ids:[worker_id],task,mode:'steer_after_tool'})).rejects.toThrow('invalid follow-up mode')
 const repeated={worker_ids:[worker_id,worker_id],task,mode:'queue'}
 expect(compactLine(send.renderCall(repeated))).toBe('Send to 1 worker · queue · Check the diff')
 const batch=await mock.call('send_to_worker',repeated)
 expect(batch.details.results).toMatchObject([{worker_id,delivery:'queued'}])
 expect(broker.store.queuedWorkerMessages(worker_id).map(message=>message.task)).toEqual([task])
 const worker_ids=[worker_id,'w_other',worker_id]
 expect(compactLine(send.renderCall({worker_ids,task,mode:'steer'}))).toBe('Send to 2 workers · steer · Check the diff')
 const details={results:[{worker_id,delivery:'queued',steer_fallback:true},{worker_id:'w_other',error:'Session closed'}]}
 for(const result of [{details},{content:[{text:JSON.stringify(details)}]}]){
  expect(send.renderResult(result).render(100)).toEqual(['Review · queued · steer fallback','w_other · error: Session closed'])
 }
})

for(const [tool,call,result] of [
 ['reply_to_worker','Reply to','Replied to'],
])test(`${tool} resolves question wakes without exposing question IDs`,async()=>{
 const {broker,mock,worker_id,dispatch_id}=await workerTools()
 const reply=mock.tools.get(tool)
 const answer='Use\n the default'
 expect(compactLine(reply.renderCall({worker_id,answer}))).toBe(call+' Review · Use the default')
 expect(compactLine(reply.renderCall({question_id:'q_unknown',answer}))).toBe(call+' Worker · Use the default')
 expect(compactLine(reply.renderCall({worker_id:'w_unknown',question_id:'q_unknown'}))).toBe(call+' w_unknown')
 const pending=broker.askCoordinator(worker_id,dispatch_id,'Which option?',undefined,'question')
 const question_id=await eventually(()=>mock.messages[0]?.message.details.wake.questionId)
 expect(mock.messages[0].options).toEqual({deliverAs:'aside'})
 expect(compactLine(mock.renderers.get('tern-orch-receipt')!(mock.messages[0].message))).toMatch(/^\? Review asked · codex · \ds · 0 tools — Which option\?$/)
 expect(compactLine(reply.renderCall({question_id,answer}))).toBe(call+' Review · Use the default')
 const confirmation=await mock.call(tool,{question_id,answer})
 expect(await pending).toBe(answer)
 expect(JSON.parse(confirmation.content[0].text)).toEqual({ok:true})
 expect(compactLine(reply.renderResult(confirmation))).toBe(result+' Review')
 expect(compactLine(reply.renderCall({question_id,answer}))).toBe(call+' Review · Use the default')
 expect(compactLine(reply.renderResult({details:{ok:true}}))).toBe(result+' Worker')
 expect(compactLine(reply.renderResult({details:{worker_id,status:'accepted',answer}}))).toBe(result+' Review · accepted · Use the default')
 expect(compactLine(reply.renderResult({details:{worker_id,ok:false,error:'invalid answer'}}))).toBe('Review · invalid answer')
})

test('read_worker renders summary, transcript and tools without dumping page contents',async()=>{
 const {broker,mock,worker_id}=await workerTools()
 const read=mock.tools.get('read_worker')
 expect(compactLine(read.renderCall({worker_id,offset:0}))).toBe('Read Review · summary')
 expect(compactLine(read.renderResult(await mock.call('read_worker',{worker_id})))).toBe('Review · summary · running · 0 tools')
 for(const view of ['transcript','tools']){
  expect(compactLine(read.renderCall({worker_id,view,offset:20}))).toBe(`Read Review · ${view} · offset 20`)
 }
 expect(compactLine(read.renderCall({worker_id:'w_unknown'}))).toBe('Read w_unknown · summary')
 const summary={name:'Saved',worker:{id:'w_unknown'},status:'done',tool_count:1,summary:'All\n clear'}
 expect(compactLine(read.renderResult({details:summary}))).toBe('Saved · summary · done · 1 tool · All clear')
 const transcript={worker_id,view:'transcript',text:'page text',total_chars:7000,has_more:true}
 expect(compactLine(read.renderResult({details:transcript}))).toBe('Review · transcript · 7000 chars · more available')
 const tools={worker_id:'w_unknown',view:'tools',tools:[{name:'shell'}],total:3,has_more:false}
 expect(compactLine(read.renderResult({details:tools}))).toBe('w_unknown · tools · 3 tools')
 const seen:string[]=[]
 const original=broker.fetch.bind(broker)
 broker.fetch=async(req,server)=>{
  const url=new URL(req.url)
  if(url.pathname.endsWith('/read'))seen.push(url.search)
  return original(req,server)
 }
 await mock.call('read_worker',{worker_id,view:'summary',offset:2})
 expect(seen).toEqual(['?view=summary&offset=2'])
})

test('stop_worker keeps stop and close distinct even when the broker returns only ok',async()=>{
 const {mock,worker_id}=await workerTools()
 const stop=mock.tools.get('stop_worker')
 expect(compactLine(stop.renderCall({worker_id:'w_unknown'}))).toBe('Stop w_unknown')
 expect(compactLine(stop.renderCall({worker_id}))).toBe('Stop Review')
 expect(compactLine(stop.renderCall({worker_id,close:true}))).toBe('Close Review')
 const stopped=await mock.call('stop_worker',{worker_id})
 const closed=await mock.call('stop_worker',{worker_id,close:true})
 expect(closed.content).toEqual(stopped.content)
 expect(JSON.parse(closed.content[0].text)).toEqual({ok:true})
 expect(compactLine(stop.renderResult(closed))).toBe('Review · closed')
 expect(compactLine(stop.renderResult(stopped))).toBe('Review · stopped')
 expect(compactLine(stop.renderResult({details:{worker_id,close:true,status:'stopped'}}))).toBe('Review · stopped')
 expect(compactLine(stop.renderResult({details:{ok:false}}))).toBe('Worker · failed')
})

for(const wrapped of [false,true])test((wrapped?'wrapped':'native')+' coordinator renderers keep broker JSON intact through execution and replay',async()=>{
 const {broker,dir}=await setup()
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'preview',TERN_ORCH_TSP_WRAPPED:wrapped?'1':undefined})
 const mock=mockPi(dir)
 const model='openai/gpt-6-3-astra-xhigh'
 const cases=[
  {
   name:'message_session',label:'Message session',args:{to:'Project',message:'Check\n  the result',reply_to:'msg_abc'},
   details:{ok:true,to:{name:'Project',model},message_id:'msg_def',thread_id:'thr_a',hop:2,max_hops:6,next:'instructions'},
   call:'Replied to Project · Check the result',result:'Replied to Project · GPT-6.3 Astra · queued',
  },
  {
   name:'handoff_session',label:'Hand off',args:{agent:'codex',model,placement:'split',brief:'Continue\nreview'},
   details:{handoff_id:'h_abc',agent:'codex',model,placement:'split',turns_included:7,total_turns:12,workers_transferred:['w_a','w_b']},
   call:'Hand off GPT-6.3 Astra · split · Continue review',result:'Hand off GPT-6.3 Astra · 7 turns · 2 workers · split',
  },
  {
   name:'read_handoff',label:'Read handoff',args:{handoff_id:'h_abc',offset:120},
   details:{handoff_id:'h_abc',text:'private transcript',total_chars:5400,has_more:true,next_offset:138},
   call:'Read handoff h_abc · offset 120',result:'Read handoff h_abc · 5400 chars · more available',
  },
  {
   name:'list_agents',label:'List agents',args:{agent:'codex',refresh:true},
   details:{available_agents:[{name:'Codex',ready:true,models:[{id:model}]},{id:'omp',ready:true},{name:'Unavailable',ready:false}],
    sessions:[{name:'Project'},{name:'Notes'}],workers:[{name:'Review'}]},
   call:'List agents · codex · refresh',result:'List agents · 2 ready · 2 peer sessions · Codex, omp',
  },
  {
   name:'render_widget',label:'Render widget',args:{kind:'chart',title:'Results',summary:'Latest\n totals',placement:'side',spec:'{"kind":"bars"}'},
   details:{ok:true,kind:'chart',title:'Results',placement:'side',widget_id:'a_123456789abcdef0'},
   call:'Render chart · Results · Latest totals',result:'Render chart · Results · side'+(wrapped?' · widget_id=a_123456789abcdef0':''),
  },
  {
   name:'annotate_chat',label:'Annotate chat',args:{pins:[{badge:'Risk',quote:'Quoted text',note:'Details'},{badge:'Fix',quote:'Text',note:'Note'}]},
   details:{ok:true,count:2,ids:['a','b']},
   call:'Annotate chat · 2 pins · Risk, Fix',result:'Annotate chat · 2 pins',
  },
 ]
 for(const {name,label,args,details,call,result} of cases){
  broker.fetch=async()=>Response.json(details)
  const tool=mock.tools.get(name)
  expect(compactLine(tool.renderCall(args))).toBe(call)
  const response=await mock.call(name,args)
  expect(compactLine(tool.renderResult(response))).toBe(result)
  expect(compactLine(tool.renderResult({content:response.content}))).toBe(result)
  expect(response.content).toEqual([{type:'text',text:JSON.stringify(details)}])
  expect(compactLine(tool.renderResult({details:{ok:false,error:'Access\ndenied'}}))).toBe(label+' · Access denied')
  expect(compactLine(tool.renderResult({content:[{text:'{"error":"missing"}'}]}))).toBe(label+' · missing')
  expect(compactLine(tool.renderResult({isError:true,content:[{text:'Unavailable'}]}))).toBe(label+' · Unavailable')
  expect(compactLine(tool.renderResult({isError:true,details,content:response.content}))).toBe(label+' · failed')
  expect(compactLine(tool.renderResult({content:[{text:'{"partial"'}]}))).toBe(label+' · failed')
 }
})

test('wrapped render_widget replay anchors the saved widget at its omp tool without changing the model JSON',async()=>{
 const {broker,dir}=await setup()
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'preview',TERN_ORCH_TSP_WRAPPED:'1'})
 const wrapped=mockPi(dir)
 const title='Notes'.repeat(30)
 const response=await wrapped.call('render_widget',{kind:'doc',title,placement:'inline',spec:'{"text":"Review"}'})
 const id=response.details.widget_id
 const summary='Render doc · '+title.slice(0,79)+'…'
 const replay={content:response.content}
 const lines=wrapped.tools.get('render_widget').renderResult(replay).render(140)
 expect(lines).toEqual([summary+' · widget_id='+id])
 env({TERN_ORCH_TSP_WRAPPED:undefined})
 expect(compactLine(mockPi(dir).tools.get('render_widget').renderResult(replay))).toBe(summary)
 expect(response.content).toEqual([{type:'text',text:JSON.stringify({ok:true,widget_id:id,kind:'doc',title,placement:'inline'})}])

 const ops:unknown[][]=[]
 const proxy=new TspProxy({workers:()=>[],action(){}},frame=>{
  if(frame.startsWith('\x1b_tsp;f;'))ops.push(...JSON.parse(frame.slice(8,-2)).ops)
 })
 proxy.output(Buffer.from(apc('o',{id:'omp-1',role:'omp.session'})))
 proxy.output(Buffer.from(apc('f',{sf:'omp-1',s:1,ops:[['add','main','omp-1',null,{id:'main',k:'col',c:[
  {id:'tool',k:'tool',p:{name:'render_widget',role:'omp.tool.render_widget'},c:[{id:'result',k:'rows',p:{lines}}]},
  {id:'reply',k:'md',p:{text:'After widget'}},
 ]}]]})))
 proxy.setWidgets([broker.store.getWidget(id)!])
 expect(ops.map(op=>op.slice(0,4))).toContainEqual(['add','orch.widget.'+id,'main','reply'])
})

test('list_agents skips malformed catalog and session entries in saved results',async()=>{
 const {dir}=await setup()
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'preview'})
 const tool=mockPi(dir).tools.get('list_agents')
 const replay=(details:object)=>compactLine(tool.renderResult({content:[{type:'text',text:JSON.stringify(details)}]}))
 expect(replay({available_agents:{ready:true},sessions:'invalid'})).toBe('List agents · 0 ready')
 expect(replay({available_agents:'partial',sessions:{length:4}})).toBe('List agents · 0 ready')
 expect(replay({available_agents:[null,false,42,'invalid',{}, {ready:true,name:'Codex'}],
  sessions:[null,'invalid',{name:'Project'}]})).toBe('List agents · 1 ready · 1 peer session · Codex')
 expect(replay({available_agents:null,sessions:null})).toBe('List agents · 0 ready')
})

test('compact coordinator previews handle defaults and avoid showing IDs, instructions and inline placement',async()=>{
 const {dir}=await setup()
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'preview'})
 const {tools}=mockPi(dir)
 const call=(name:string,args:object)=>compactLine(tools.get(name).renderCall(args))
 const result=(name:string,details:object)=>compactLine(tools.get(name).renderResult({details}))
 expect(call('message_session',{to:'Project',message:'x'.repeat(200)})).toBe('Sent to Project · '+'x'.repeat(79)+'…')
 expect(call('message_session',{reply_to:'msg_abc',message:'Ready'})).toBe('Replied to peer · Ready')
 expect(result('message_session',{to:{name:'Project'},hop:1,max_hops:6})).toBe('Sent to Project · queued')
 expect(result('message_session',{reply_to:'msg_abc',to:{name:'Notes',model:'anthropic/claude-opus-5-5-medium'}})).toBe('Replied to Notes · Claude Opus 5.5 · queued')
 expect(call('handoff_session',{agent:'omp',next_step:'Test'})).toBe('Hand off omp · tab · Test')
 expect(result('handoff_session',{target_agent:'omp',total_turns:1,workers_transferred:[]})).toBe('Hand off omp · 1 turn · tab')
 expect(result('handoff_session',{agent:'codex',turns_included:0,workers_transferred:['w_abc']})).toBe('Hand off codex · 0 turns · 1 worker · tab')
 expect(call('read_handoff',{handoff_id:'h_a',offset:0})).toBe('Read handoff h_a')
 expect(result('read_handoff',{handoff_id:'h_a',total_chars:0})).toBe('Read handoff h_a · 0 chars')
 expect(call('list_agents',{})).toBe('List agents')
 expect(result('list_agents',{available_agents:[],sessions:[]})).toBe('List agents · 0 ready')
 expect(result('list_agents',{available_agents:[{ready:true,name:'Codex'}],sessions:[{}]})).toBe('List agents · 1 ready · 1 peer session · Codex')
 expect(call('render_widget',{kind:'html',title:'Demo',html:'<p>Content</p>',placement:'inline'})).toBe('Render html · Demo')
 for(const placement of [undefined,'inline','auto','side']){
  expect(result('render_widget',{kind:'doc',title:'Notes',placement,inline:placement==='side'})).toBe('Render doc · Notes')
 }
 expect(call('annotate_chat',{badge:'Check',quote:'Private',note:'Private'})).toBe('Annotate chat · 1 pin · Check')
 expect(call('annotate_chat',{})).toBe('Annotate chat')
 expect(call('annotate_chat',{pins:[{badge:'Risk'},null]})).toBe('Annotate chat · 2 pins · Risk')
 expect(result('annotate_chat',{count:2,badges:['Risk','Fix']})).toBe('Annotate chat · 2 pins · Risk, Fix')
 expect(call('annotate_chat',{action:'clear'})).toBe('Clear annotations · all')
 expect(call('annotate_chat',{action:'clear',id:'pin_abc'})).toBe('Clear annotations · 1 pin')
 expect(result('annotate_chat',{ok:true,cleared:'all'})).toBe('Clear annotations · all')
 expect(result('annotate_chat',{ok:true,cleared:'pin_abc'})).toBe('Clear annotations · 1 pin')
})

test('annotate_chat adds and clears pins for the active omp session',async()=>{
 const {broker,dir}=await setup()
 const pane='review-pane'
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:pane,TERN_WINDOW_KEY:'window'})
 const mock=mockPi(dir,{getSessionFile:()=>undefined,getSessionId:()=>'session'})
 const {properties}=mock.tools.get('annotate_chat').parameters
 expect(properties.pins).toMatchObject({minItems:1,maxItems:8,optional:true,items:{additionalProperties:false}})
 expect(properties.quote.optional).toBe(true)
 expect(properties.pins.items.properties.quote.optional).toBeUndefined()
 mock.start()
 await eventually(()=>broker.ompSubs.get(pane)?.size)
 const events:unknown[]=[]
 broker.winSubs.set('window',new Set([event=>events.push(event)]))
 const pin={quote:'review',badge:'Check',note:'Confirm',id:'check'}
 expect((await mock.call('annotate_chat',{pins:[pin]})).details).toEqual({ok:true,count:1,ids:['check']})
 expect((await mock.call('annotate_chat',{action:'clear',id:'check'})).details).toEqual({ok:true,cleared:'check'})
 expect(events).toContainEqual({type:'annotations',pane,windowKey:'window',pins:[{...pin,tone:'warning',look:'underline'}]})
 expect(events).toContainEqual({type:'annotations_clear',pane,windowKey:'window',id:'check'})
})

test('render_widget exposes the coordinator schema and creates widgets for the active omp session',async()=>{
 const {broker,dir}=await setup()
 const pane='widget-pane'
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:pane,TERN_WINDOW_KEY:'window'})
 const mock=mockPi(dir,{getSessionFile:()=>undefined,getSessionId:()=>'session'})
 const {properties,additionalProperties,anyOf}=mock.tools.get('render_widget').parameters
 expect(additionalProperties).toBe(false)
 expect(Object.keys(properties).sort()).toEqual(['height','html','kind','placement','spec','summary','title','widget_id'])
 expect(properties.widget_id).toMatchObject({optional:true,type:'string',pattern:'^a_[0-9a-f]{16}$'})
 expect(properties.height).toMatchObject({type:'integer',minimum:120,maximum:500})
 expect(anyOf).toEqual([
  {properties:{kind:{const:'reference'}},required:['widget_id']},
  {properties:{kind:{enum:['html','chart','table','stats','carousel','doc','media','view']}},required:['title']},
 ])
 mock.start()
 await eventually(()=>broker.ompSubs.get(pane)?.size)
 const widget={kind:'doc',title:'Notes',summary:'Edit notes',spec:{text:'Hello'},placement:'inline'}
 const {details}=await mock.call('render_widget',{...widget,pane:'ignored',window_key:'ignored'})
 expect(details).toMatchObject({ok:true,kind:'doc',placement:'inline'})
 expect(details.widget_id).toBeString()
 expect(broker.store.getWidget(details.widget_id)).toMatchObject({
  ...widget,pane,windowKey:'window',coordinatorId:broker.coordinators.current(pane)!.id,
 })
 const html=await mock.call('render_widget',{kind:'html',title:'Demo',height:240,html:'<p>Demo</p>'})
 expect(html.details.url).toBe(broker.url+'/artifacts/'+html.details.widget_id)
 expect(broker.store.getWidget(html.details.widget_id)).toMatchObject({height:240,placement:'auto'})
 const renderer=mock.tools.get('render_widget')
 const delegated=await mock.call('delegate_task',{task:'Visual',name:'Visual'})
 const workerWidgetId='a_'+'4'.repeat(16)
 broker.store.saveWidget({id:workerWidgetId,workerId:delegated.details.worker_id,dispatchId:delegated.details.dispatch_id,kind:'doc',title:'Notes',summary:'Key points',placement:'inline',pane,windowKey:'window',createdAt:Date.now()})
 const referenced=await mock.call('render_widget',{kind:'reference',widget_id:workerWidgetId})
 expect(referenced.details).toMatchObject({ok:true,widget_id:workerWidgetId,kind:'doc',title:'Notes',placement:'inline'})
 expect(broker.store.getWidget(workerWidgetId)).toMatchObject({kind:'doc',title:'Notes',summary:'Key points'})
 expect(compactLine(renderer.renderCall({kind:'reference',widget_id:workerWidgetId}))).toBe('Render reference')
 expect(compactLine(renderer.renderResult(referenced))).toBe('Render doc · Notes')
 const promoted=await mock.call('render_widget',{kind:'reference',widget_id:workerWidgetId,placement:'side',title:'ignored',summary:'ignored'})
 expect(promoted.details).toMatchObject({ok:true,widget_id:workerWidgetId,kind:'doc',title:'Notes',placement:'side'})
 expect(compactLine(renderer.renderResult(promoted))).toBe('Render doc · Notes · side')
})

function expectWrappedReceipt(lines:string[],content:string,width:number){
 expect(lines[0]).toBe('[tern-orch-b64]')
 expect(lines.at(-1)).toBe('[/tern-orch-b64]')
 expect(lines.every(line=>line.length<=width)).toBe(true)
 expect(lines.slice(1,-1).join('')).toBe(Buffer.from(content,'utf8').toString('base64url'))
}

function expectWrappedBatch(lines:string[],texts:string[],width:number){
 expect(lines[0]).toBe('[tern-orch-b64]')
 expect(lines.at(-1)).toBe('[/tern-orch-b64]')
 expect(lines.every(line=>line.length<=width)).toBe(true)
 expect(lines.slice(1,-1).join('')).toBe(Buffer.from(JSON.stringify(texts),'utf8').toString('base64url'))
}

test('wrapped omp sends direct wakes and exposes worker controls without a widget',async()=>{
 const {broker,dir}=await setup()
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'pane',TERN_WINDOW_KEY:'window',TERN_ORCH_TSP_WRAPPED:'1'})
 const mock=mockPi(dir)
 mock.start()
 await eventually(()=>broker.ompSubs.get('pane')?.size||undefined)
 const delegated=await mock.call('delegate_task',{task:'Review',model:'test-model'})
 const {worker_id,dispatch_id}=delegated.details
 expect(mock.tools.size).toBe(15)
 expect(mock.tools.get('delegate_task').renderResult(delegated).render(100)).toEqual([`delegate_task worker_id=${worker_id}`])
 const widgetId='a_'+'2'.repeat(16)
 broker.store.saveWidget({id:widgetId,workerId:worker_id,dispatchId:dispatch_id,kind:'doc',title:'Notes',summary:'Key points',placement:'inline',pane:'pane',windowKey:'window',createdAt:Date.now()})
 broker.reportDone(worker_id,dispatch_id,{outcome:'done',subject:'Reviewed',summary:'Review complete'})
 const {message,options}=await eventually(()=>mock.messages[0])
 expect(message.customType).toBe('tern-orch-receipt')
 expect(message.content).toStartWith(`Worker ${worker_id} done`)
 expect(message.content).toContain('Review complete')
 expect(message.content).toContain('\n[tern-orch-visual] ')
 expect(message.content).toContain(widgetId)
 expect(options).toEqual({deliverAs:'aside'})
 expectWrappedReceipt(mock.renderers.get('tern-orch-receipt')!(message).render(100),message.content,100)
 mock.commands.get('workers')?.('',mock.context)
 expect(mock.notices[0]).toContain('Review complete')
 expect(compactLine(mock.tools.get('stop_worker').renderCall({worker_id}))).toBe('Stop '+delegated.details.worker.name)
 mock.handlers.get('session_shutdown')?.()
 expect(mock.widgets).toEqual([])
})

for(const trayFirst of [true,false])test(`wrapped omp without a session manager shares the provisional binding when ${trayFirst?'tray':'extension'} starts first`,async()=>{
 const {broker,dir}=await setup()
 const pane='provisional',connection='shared-launch',windowKey='window'
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:pane,TERN_WINDOW_KEY:windowKey,TERN_ORCH_TSP_WRAPPED:'1',TERN_ORCH_CONNECTION:connection})
 let trayWorkers:string[]|undefined
 const tray=new TraySession({pane,connection,windowKey,provider:'omp'},async()=>({url:broker.url,token:broker.token}),
  ()=>dir,()=>{trayWorkers=undefined},event=>{
   if(event.workers)trayWorkers=event.workers.map(worker=>worker.id)
  },()=>{})
 cleanups.push(()=>tray.close(false))
 if(trayFirst){
  tray.start()
  await eventually(()=>trayWorkers)
 }
 const original=broker.coordinators.current(pane)
 const mock=mockPi(dir)
 mock.start()
 const {worker_id,dispatch_id}=(await mock.call('delegate_task',{task:'Review'})).details
 const binding=broker.coordinators.current(pane)!
 expect(binding).toMatchObject({connection,provider:'omp',readOnly:false})
 expect(binding.sessionId).toBeUndefined()
 if(trayFirst)expect(original).toEqual(binding)
 else tray.start()
 await eventually(()=>trayWorkers?.includes(worker_id))
 expect(broker.coordinators.current(pane)).toEqual(binding)
 expect(broker.store.worker(worker_id)?.coordinatorId).toBe(binding.id)
 await eventually(()=>broker.ompSubs.get(pane)?.size)
 broker.reportDone(worker_id,dispatch_id,{outcome:'done',subject:'Reviewed',summary:'Review complete'})
 const {message}=await eventually(()=>mock.messages[0])
 expect(message.details.wake).toMatchObject({coordinatorId:binding.id,generation:binding.generation,workerId:worker_id})
 await eventually(()=>broker.store.pendingWakesForCoordinator(binding.id).length===0)
 expect(mock.messages).toHaveLength(1)
})

test('attachment briefs keep their text even when accompanied by a running worker',async()=>{
 const {dir}=await setup()
 const content='Attached 2 workers:\n- w_123 (running, Review): Check the change\n- w_456 (queued, Tests): Check tests'
 const worker={name:'Review',agent:'codex',status:'running',elapsedMs:1000,toolCount:0}
 const details={wake:{text:content,workerId:'w_123'},worker}
 for(const wrapped of [undefined,'1']){
  env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'pane',TERN_ORCH_TSP_WRAPPED:wrapped})
  const render=mockPi(dir).renderers.get('tern-orch-receipt')!
  expect(render({content,details}).render(120)).toEqual([content.replaceAll('\n',' ')])
  const question='Worker w_123 asks: Which branch? Use reply_to_worker("q", answer).'
  const receipt=render({content:question,details:{worker,wake:{text:question,workerId:'w_123'}}})
  if(wrapped)expectWrappedReceipt(receipt.render(120),question,120)
  else expect(receipt.render(120)[0]).toContain('Review asked · codex · 1s · 0 tools — Which branch?')
 }
})

test('omp stream reconnects on connect and heartbeat timeouts and resets the idle deadline on ping',async()=>{
 const {broker,dir}=await setup()
 const pane='timeout'
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:pane,TERN_WINDOW_KEY:'window',TERN_ORCH_TSP_WRAPPED:undefined})
 const stalled=Promise.withResolvers<void>()
 cleanups.push(()=>stalled.resolve())
 const route=broker.fetch.bind(broker)
 let connections=0
 broker.fetch=async(req,server)=>{
  if(new URL(req.url).pathname==='/omp/stream'&&++connections===1){
   await stalled.promise
   return new Response(null,{status:503})
  }
  return route(req,server)
 }
 const connectTimeoutMs=50,heartbeatTimeoutMs=250
 const mock=mockPi(dir,{getSessionFile:()=>undefined,getSessionId:()=>'session'},{connectTimeoutMs,heartbeatTimeoutMs})
 mock.start()
 await eventually(()=>connections===1)
 await delay(connectTimeoutMs+25)
 await expect(mock.call('list_agents',{})).rejects.toThrow('reconnecting')
 stalled.resolve()
 await eventually(()=>connections===2&&mock.widgets.length>0)
 for(let i=0;i<4;i++){
  await delay(heartbeatTimeoutMs/3)
  broker.emitMap(broker.ompSubs,pane,{type:'ping'})
 }
 expect(connections).toBe(2)
 expect(broker.ompSubs.get(pane)?.size).toBe(1)
 const {worker_id}=(await mock.call('delegate_task',{task:'Review'})).details
 const binding=broker.coordinators.current(pane)!
 await eventually(()=>!broker.ompSubs.get(pane)?.size)
 await expect(mock.call('list_agents',{})).rejects.toThrow('reconnecting')
 const wake=broker.queueWake(pane,'wake_coordinator','Recovered',worker_id)
 await eventually(()=>connections===3&&broker.ompSubs.get(pane)?.size===1)
 const {message}=await eventually(()=>mock.messages[0])
 expect(message.details.wake).toMatchObject({id:wake.id,coordinatorId:binding.id,generation:binding.generation})
 await eventually(()=>broker.store.pendingWakesForCoordinator(binding.id).length===0)
})

test('extension replays snapshot wakes once and disconnects on shutdown',async()=>{
 const {broker,dir}=await setup()
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:undefined,TERN_WINDOW_PANE:'pane',TERN_WINDOW_KEY:undefined})
 const text='Pending completion\n[tern-orch-visual] '+JSON.stringify({widgets:[{id:'a_123456789abcdef0',title:'Notes',summary:'Key points'}],annotations:1})
 const wake=broker.store.wake({pane:'pane',windowKey:'',kind:'wake_coordinator',text})
 const mock=mockPi(dir)
 mock.start()
 await eventually(()=>mock.messages.length===1&&broker.store.pendingWakesForPane('pane').length===0)
 expect(mock.messages[0].message.content).toBe(text)
 expect(mock.messages[0].message.details.wake.id).toBe(wake.id)
 expect(mock.messages[0].message.details.wake.text).toBe(text)
 broker.store.db.run("UPDATE wakes SET status='pending' WHERE id=?",[wake.id])
 mock.start()
 await eventually(()=>broker.store.pendingWakesForPane('pane').length===0)
 expect(mock.messages).toHaveLength(1)
 mock.handlers.get('session_shutdown')?.()
 await eventually(()=>!broker.ompSubs.get('pane')?.size)
 expect(mock.widgets.at(-1)).toBeUndefined()
})

test('native session switches isolate tools and queued receipts',async()=>{
 const {broker,dir}=await setup()
 const pane='switch-pane',firstFile=join(dir,'first.jsonl'),forkFile=join(dir,'fork.jsonl')
 let file:string|undefined=firstFile
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:pane,TERN_WINDOW_KEY:'window',TERN_ORCH_TSP_WRAPPED:undefined,TERN_ORCH_CONNECTION:'inherited'})
 const mock=mockPi(dir,{getSessionFile:()=>file,getSessionId:()=>'in-memory-session'})
 mock.start()
 const first=(await mock.call('delegate_task',{name:'First',task:'Review first'})).details.worker_id
 const original=broker.coordinators.current(pane)!
 expect(original).toMatchObject({provider:'omp',sessionId:firstFile,readOnly:false})
 expect(original.connection).not.toBe('inherited')
 expect(broker.store.worker(first)?.coordinatorId).toBe(original.id)
 await eventually(()=>mock.widgets.at(-1)?.[0]?.startsWith('First ·'))

 const release=Promise.withResolvers<void>()
 cleanups.push(()=>release.resolve())
 const handle=broker.sessions.handle.bind(broker.sessions)
 let validating=false
 broker.sessions.handle=async(req,path)=>{
  const response=await handle(req,path)
  if(!validating&&(path==='/api/coordinators/validate'||path==='/api/coordinators/wake-check')){
   validating=true
   await release.promise
  }
  return response
 }
 const pending=broker.queueWake(pane,'wake_coordinator','Only for the first conversation',first)
 await eventually(()=>validating)
 file=undefined
 mock.handlers.get('session_switch')?.({reason:'new'},mock.context)
 expect(mock.widgets.at(-1)).toBeUndefined()
 expect((await mock.call('list_agents',{})).details.workers).toEqual([])
 const current=broker.coordinators.current(pane)!
 expect(current).toMatchObject({sessionId:'in-memory-session',connection:original.connection})
 expect(current.id).not.toBe(original.id)
 release.resolve()
 await expect(mock.call('read_worker',{worker_id:first})).rejects.toThrow()

 const second=(await mock.call('delegate_task',{name:'Second',task:'Review second'})).details.worker_id
 const fresh=broker.queueWake(pane,'wake_coordinator','Only for the second conversation',second)
 const receipt=await eventually(()=>mock.messages[0])
 expect(receipt.message.details.wake).toMatchObject({id:fresh.id,coordinatorId:current.id,generation:current.generation})
 expect(broker.store.pendingWakesForCoordinator(original.id)).toMatchObject([{id:pending.id}])

 file=forkFile
 mock.handlers.get('session_fork')?.({},mock.context)
 expect((await mock.call('list_agents',{})).details.workers).toEqual([])
 expect(broker.coordinators.current(pane)).toMatchObject({sessionId:forkFile,connection:original.connection})
 await mock.handlers.get('session_shutdown')?.({},mock.context)
 expect(broker.coordinators.current(pane)).toBeUndefined()
})

test('moving an omp pane keeps its pending receipt and uses the destination on reconnect and fork',async()=>{
 const {broker,dir}=await setup()
 const pane='moved',connection='same-launch'
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:pane,TERN_WINDOW_KEY:'first',TERN_ORCH_TSP_WRAPPED:'1',TERN_ORCH_CONNECTION:connection})
 let file=join(dir,'original.jsonl')
 const mock=mockPi(dir,{getSessionFile:()=>file,getSessionId:()=>'unused'})
 mock.start()
 await eventually(()=>broker.ompSubs.get(pane)?.size)
 const original=broker.coordinators.current(pane)!
 const {worker_id,dispatch_id}=(await mock.call('delegate_task',{task:'Inspect'})).details
 broker.reportDone(worker_id,dispatch_id,{outcome:'done',subject:'Done',summary:'Ready'})
 const response=await broker.fetch(new Request('http://localhost/window/event',{
  method:'POST',headers:{authorization:`Bearer ${broker.hostToken}`,'content-type':'application/json'},
  body:JSON.stringify({kind:'pane_adopted',windowKey:'second',ev:{
   pane,coordinatorId:original.id,generation:original.generation,previousWindowKey:original.windowKey,
  }}),
 }))
 expect(response.ok).toBe(true)
 const connected=Promise.withResolvers<void>()
 const tray=new TraySession({pane,connection,windowKey:'first',provider:'omp'},async()=>({url:broker.url,token:broker.token}),
  ()=>dir,()=>{},event=>{if(event.binding?.windowKey==='second')connected.resolve()},connected.reject)
 cleanups.push(()=>tray.close(false))
 tray.start()
 await connected.promise
 const receipt=await eventually(()=>mock.messages[0])
 expect(receipt.message.details.wake.coordinatorId).toBe(original.id)
 await eventually(()=>broker.store.pendingWakesForCoordinator(original.id).length===0)
 file=join(dir,'fork.jsonl')
 mock.handlers.get('session_fork')!({},mock.context)
 await eventually(()=>broker.coordinators.current(pane)?.sessionId===file)
 expect(broker.coordinators.current(pane)?.windowKey).toBe('second')
 expect(mock.messages).toHaveLength(1)
})
test('native subagents sharing a wrapped pane cannot replace the parent coordinator',async()=>{
 const {broker,dir}=await setup()
 const pane='parent'
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:pane,TERN_ORCH_TSP_WRAPPED:'1',TERN_ORCH_CONNECTION:'shared'})
 const main=mockPi(dir,{getSessionFile:()=>join(dir,'main.jsonl'),getSessionId:()=>'main'})
 main.handlers.get('session_start')!({},{...main.context,agent:{kind:'main'}})
 await eventually(()=>broker.ompSubs.get(pane)?.size)
 const binding=broker.coordinators.current(pane)!
 for(const depth of [0,1,2]){
  const child=mockPi(dir,{getSessionFile:()=>join(dir,`child-${depth}.jsonl`),getSessionId:()=>'child'})
  Object.assign(child.context,{agent:{kind:'sub',depth}})
  for(const event of ['session_start','session_switch','session_fork'])child.handlers.get(event)!({},child.context)
  child.handlers.get('model_select')!({model:{id:'child-model'}},child.context)
  await expect(child.call('delegate_task',{task:'child'})).rejects.toThrow('main omp session')
  await child.handlers.get('session_shutdown')!({},child.context)
 }
 const {worker_id}=(await main.call('delegate_task',{task:'parent'})).details
 expect(broker.coordinators.current(pane)).toMatchObject({id:binding.id,generation:binding.generation})
 expect(broker.store.worker(worker_id)?.coordinatorId).toBe(binding.id)
 expect(broker.store.db.query("SELECT count(*) AS n FROM coordinators WHERE provider='omp'").get()).toEqual({n:1})
})
test('managed wrapped receipts stay outside compact tool groups and acknowledge replay without another turn',async()=>{
 const {broker,dir}=await setup()
 const pane='wrapped-managed',connection='shared-launch'
 const file=join(dir,'session.jsonl')
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:pane,TERN_WINDOW_KEY:'window',TERN_ORCH_TSP_WRAPPED:'1',TERN_ORCH_CONNECTION:connection})
 const mock=mockPi(dir,{getSessionFile:()=>file,getSessionId:()=>'unused'})
 mock.start()
 await eventually(()=>broker.ompSubs.get(pane)?.size||undefined)
 const binding=broker.coordinators.current(pane)!
 expect(binding).toMatchObject({connection,sessionId:file})
 const {worker_id,dispatch_id}=(await mock.call('delegate_task',{task:'Review',model:'test-model'})).details
 broker.reportDone(worker_id,dispatch_id,{outcome:'done',subject:'Reviewed',summary:'Review complete'})
 const {message,options}=await eventually(()=>mock.messages[0])
 expect(message.details.wake).toMatchObject({coordinatorId:binding.id,generation:binding.generation})
 expect(options).toEqual({deliverAs:'aside'})
 const rendered=mock.renderers.get('tern-orch-receipt')!(message)
 expect(rendered.isTranscriptBlockCompact?.()).not.toBe(true)
 expectWrappedReceipt(rendered.render(100),message.content,100)
 await eventually(()=>broker.store.pendingWakesForCoordinator(binding.id).length===0)

 const {wake,worker}=message.details
 broker.store.db.run("UPDATE wakes SET status='pending' WHERE id=?",[wake.id])
 broker.emitMap(broker.ompSubs,pane,{type:'wake_coordinator',wake,worker})
 await eventually(()=>broker.store.pendingWakesForCoordinator(binding.id).length===0)
 expect(mock.messages).toHaveLength(1)
})

test('render_widget uses strict-mode-safe JSON string spec and accepts native charts',async()=>{
 const {broker,dir}=await setup()
 const pane='widget-pane'
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:pane,TERN_WINDOW_KEY:'window',TERN_ORCH_TSP_WRAPPED:undefined})
 const mock=mockPi(dir)
 mock.start()
 const tool=mock.tools.get('render_widget')!
 expect(tool.parameters.properties.spec.type).toBe('string')
 const spec=JSON.stringify({kind:'scatter',points:[{label:'A',x:1,y:2}]})
 const {details}=await mock.call('render_widget',{kind:'chart',title:'Fossil record',placement:'inline',spec})
 expect(details).toMatchObject({ok:true,kind:'chart',title:'Fossil record',placement:'inline'})
 expect(broker.store.getWidget(details.widget_id)?.spec).toEqual({kind:'scatter',points:[{label:'A',x:1,y:2}]})
})

test('narrow wrapped omp receipts preserve full peer and worker text while standalone receipts stay readable',async()=>{
 const {dir}=await setup()
 const header='Peer message msg_0123456789abcdef (thread thr_def, 1/6) from Project (codex):'
 const reply='Reply with message_session({ to: "coord", reply_to: "msg_0123456789abcdef", message: "..." }) only if a substantive answer is needed — do not send courtesy acknowledgments.'
 const final='Final message in this thread (exchange limit reached); do not reply.'
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'pane',TERN_ORCH_TSP_WRAPPED:'1'})
 const wrapped=mockPi(dir).renderers.get('tern-orch-receipt')!
 const body=['```ts','  const check = "検証 🧪"','```','A'.repeat(1300),'**End**'].join('\r\n')
 const peer=[header,body,reply].join('\r\n\r\n')
 const wake='Worker w_0123456789abcdef done: '+body
 const peerReceipt=wrapped({content:peer}),workerReceipt=wrapped({content:wake})
 env({TERN_ORCH_TSP_WRAPPED:undefined})
 const native=mockPi(dir).renderers.get('tern-orch-receipt')!
 for(const width of [46,24,16]){
  expectWrappedReceipt(peerReceipt.render(width),peer,width)
  expectWrappedReceipt(workerReceipt.render(width),wake,width)
  const line=body.replace(/\s+/g,' ')
  expect(native({content:peer}).render(width)).toEqual([Array.from('Project messaged — '+line).slice(0,1199).join('')+'…'])
  expect(native({content:wake}).render(width)).toEqual([Array.from(wake.replace(/\s+/g,' ')).slice(0,139).join('')+'…'])
 }
 for(const footer of [reply,final]){
  expect(native({content:[header,'Hello',footer].join('\r\n\r\n')}).render(100)).toEqual(['Project messaged — Hello'])
 }
 const example='Reply with message_session({ message: "test" }) in this example.'
 expect(compactLine(native({content:[header,example,reply].join('\n\n')}))).toBe('Project messaged — '+example)
 const response=header.replace('1/6','6/6').replace('codex)','codex · openai/gpt-5-4, '+dir+')')
 expect(compactLine(native({content:[response,'Use 1/6 of the budget.',final].join('\n\n')}))).toBe('Project replied · GPT-5.4 — Use 1/6 of the budget.')
})

test('standalone questions keep the complete question and options with or without worker metadata',async()=>{
 const {dir}=await setup()
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'pane'})
 const native=mockPi(dir).renderers.get('tern-orch-receipt')!
 const question='Should we use '+('the existing plan '.repeat(14))+'or change it?\nOptions: Keep, Change.'
 const content='Worker w_abc asks: '+question+' Use reply_to_worker("q_123", answer).'
 const details={wake:{text:content,workerId:'w_abc'},worker:{name:'Review',status:'done',summary:'Prior summary'}}
 const body=question.replace('\n',' ')
 expect(compactLine(native({content,details}))).toBe('? Review asked — '+body)
 expect(compactLine(native({content}))).toBe('? w_abc asked — '+body)
 expect(compactLine(native({content:'Worker w_abc asks: Use reply_to_worker(example) here?'}))).toBe('? w_abc asked — Use reply_to_worker(example) here?')
 env({TERN_ORCH_TSP_WRAPPED:'1'})
 const wrapped=mockPi(dir).renderers.get('tern-orch-receipt')!
 expectWrappedReceipt(wrapped({content,details}).render(24),content,24)
})

test('message_session sends and receives peer messages in native omp sessions',async()=>{
 const {broker,dir}=await setup()
 const ompCwd=join(dir,'magica-pianist')
 const acpCwd=join(dir,'renodx-pr')
 mkdirSync(ompCwd,{recursive:true})
 mkdirSync(acpCwd,{recursive:true})
 const acp=broker.attachCoordinator({pane:'acp-pane',windowKey:'acp-win',connection:'acp-conn',provider:'codex',sessionId:'acp-sess',cwd:acpCwd,model:'gpt-5.4'})
 broker.paneModes.set(acp.pane,'auto')
 broker.coordinators.setMode(acp.id,'auto')
 const windowEvents:any[]=[]
 broker.winSubs.set('acp-win',new Set([event=>windowEvents.push(event)]))

 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'omp-pane',TERN_WINDOW_KEY:'omp-win',TERN_ORCH_TSP_WRAPPED:undefined})
 const sessionManager={getSessionFile:()=>join(dir,'omp-session.jsonl'),getSessionId:()=>'omp-session'}
 const mock=mockPi(ompCwd,sessionManager)
 mock.start()
 await eventually(()=>broker.coordinators.current('omp-pane')&&broker.ompSubs.get('omp-pane')?.size||undefined)
 const ompBinding=broker.coordinators.current('omp-pane')!

 const sent=await mock.call('message_session',{to:'renodx-pr',message:'Need shader constants'})
 expect(sent.details).toMatchObject({ok:true,hop:1,to:{id:acp.id,name:'renodx-pr',provider:'codex'}})
 const acpWake=windowEvents.find(event=>event.type==='wake_coordinator')
 expect(acpWake?.wake?.text).toContain('Need shader constants')

 const replyRes=await fetch(`${broker.url}/api/sessions/message`,{
  method:'POST',
  headers:{
   authorization:`Bearer ${broker.token}`,
   'content-type':'application/json',
   'x-tern-pane':acp.pane,
   'x-tern-connection':acp.connection,
  },
  body:JSON.stringify({reply_to:sent.details.message_id,message:'Use kShaderV2'}),
 })
 expect(replyRes.status).toBe(200)
 const received=await eventually(()=>mock.messages[0])
 expect(received.message.content).toContain('Use kShaderV2')
 expect(received.options).toEqual({triggerTurn:true,deliverAs:'followUp'})
 const rendered=mock.renderers.get('tern-orch-receipt')!(received.message,{expanded:false},{}).render(100)
 expect(rendered).toEqual(['renodx-pr replied · GPT-5.4 — Use kShaderV2'])
 await eventually(()=>broker.store.pendingWakesForCoordinator(ompBinding.id).length===0)
})

test('install and uninstall manage the companion in the selected omp directory',async()=>{
 const dir=tempDir()
 const settings=join(dir,'settings.json')
 const ompDir=join(dir,'omp')
 const extensionPath=join(ompDir,'extensions','tern-orchestration.ts')
 const profile=join(dir,'profile.ps1')
 const shellHookOptions={profilePaths:[profile]}
 await install(settings,true,true,ompDir,shellHookOptions)
 expect(existsSync(ompDir)).toBe(false)
 expect(readFileSync(profile,'utf8')).toContain('function global:omp')
 mkdirSync(ompDir)
 await install(settings,true,true,ompDir,shellHookOptions)
 expect(readFileSync(extensionPath,'utf8')).toBe(readFileSync(new URL('../omp-extension/tern-orchestration.ts',import.meta.url),'utf8'))
 await uninstall(settings,true,true,ompDir,shellHookOptions)
 expect(existsSync(extensionPath)).toBe(false)
 expect(existsSync(profile)).toBe(false)
 expect(existsSync(ompDir)).toBe(true)
})

test('wrapped omp publishes filtered details for live registrations and survives failures and old brokers',async()=>{
 const {broker,dir}=await setup()
 const pane='detail-pane',connection='detail-conn',file=join(dir,'session.jsonl'),peerCwd=join(dir,'project')
 mkdirSync(peerCwd,{recursive:true})
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:pane,TERN_WINDOW_KEY:'window',TERN_ORCH_TSP_WRAPPED:'1',TERN_ORCH_CONNECTION:connection})
 const mock=mockPi(dir,{getSessionFile:()=>file,getSessionId:()=>'session'})
 mock.start()
 await eventually(()=>broker.ompSubs.get(pane)?.size||undefined)
 const binding=broker.coordinators.current(pane)!
 const peer=broker.attachCoordinator({pane:'detail-peer',sessionId:'peer',windowKey:'window',connection:crypto.randomUUID(),provider:'claude',cwd:peerCwd,model:'peer-model'})
 const run=(name:string,id:string,args:object)=>mock.tools.get(name).execute(id,args,undefined,undefined,mock.context)
 const detail=async(id:string,name:string)=>{
  const response=await broker.fetch(new Request(broker.url+'/api/tool-detail?'+new URLSearchParams({tool:'omp',id,name}),{
   headers:{authorization:'Bearer '+broker.token,'x-tern-pane':pane,'x-tern-connection':connection,'x-tern-generation':String(binding.generation)},
  }))
  return response.status===200?await response.json():undefined
 }
 const delegated=await run('delegate_task','call-delegate',{task:'Review',model:'test-model'})
 const {worker_id,dispatch_id}=delegated.details
 expect(await detail('call-delegate','delegate_task')).toMatchObject({args:{task:'Review',model:'test-model'},result:{worker_id,worker:{status:'running'}}})
 expect(await detail('call-delegate','list_agents')).toBeUndefined()
 await run('list_agents','call-list',{})
 const listed=await detail('call-list','list_agents')
 expect(listed.args).toEqual({})
 expect(listed.result.available_agents).toContainEqual(expect.objectContaining({id:'codex',ready:true}))
 expect(listed.result.sessions).toContainEqual({id:peer.id,name:'project',provider:'claude',model:'peer-model'})
 expect(listed.result.workers).toContainEqual(expect.objectContaining({id:worker_id,status:'running'}))
 const sent=await run('message_session','call-message',{to:'project',message:'Need details'})
 expect(await detail('call-message','message_session')).toMatchObject({args:{message:'Need details'},result:{message_id:sent.details.message_id,to:{name:'project',provider:'claude',model:'peer-model'}}})
 expect((await detail('call-message','message_session')).result.to).not.toHaveProperty('cwd')
 const widget=await run('render_widget','call-widget',{kind:'html',title:'Demo',html:'<p>Secret</p>',spec:'{"secret":1}'})
 expect(await detail('call-widget','render_widget')).toMatchObject({args:{kind:'html',title:'Demo'},result:{widget_id:widget.details.widget_id}})
 expect((await detail('call-widget','render_widget')).args).not.toHaveProperty('html')
 expect((await detail('call-widget','render_widget')).args).not.toHaveProperty('spec')
 const question=broker.store.question({workerId:worker_id,dispatchId:dispatch_id,question:'Which option?',kind:'question'})
 expect(await run('reply_to_worker','call-reply',{worker_id,question_id:question.id,answer:'Use A'})).toMatchObject({details:{ok:true}})
 expect(await detail('call-reply','reply_to_worker')).toEqual({args:{worker_id,question_id:question.id,answer:'Use A'},result:{ok:true}})
 const queued=await run('send_to_worker','call-send',{worker_id,task:'Follow up',mode:'queue'})
 expect(await detail('call-send','send_to_worker')).toMatchObject({args:{worker_id,task:'Follow up',mode:'queue'},result:{worker_id,message_id:queued.details.message_id,delivery:'queued'}})
 const second=await run('delegate_task','call-second',{name:'Checks',task:'Check changes'})
 const worker_ids=[second.details.worker_id,worker_id],args={worker_ids,task:'Check both',mode:'queue'}
 const batch=await run('send_to_worker','call-batch',args)
 expect(batch.details.results).toMatchObject(worker_ids.map(worker_id=>({worker_id,delivery:'queued'})))
 expect(JSON.parse(batch.content[0].text)).toEqual(batch.details)
 expect(await detail('call-batch','send_to_worker')).toMatchObject({args,result:{results:worker_ids.map(worker_id=>({worker_id,delivery:'queued'}))}})
 await run('read_worker','call-read',{worker_id,view:'summary'})
 const read=await detail('call-read','read_worker')
 expect(read.args).toEqual({worker_id,view:'summary'})
 expect(read.result).toMatchObject({worker_id,status:'running',summary:null})
 for(const key of ['text','output_excerpt','report_path'])expect(read.result).not.toHaveProperty(key)
 expect(await run('stop_worker','call-stop',{worker_id})).toMatchObject({details:{ok:true}})
 expect(await detail('call-stop','stop_worker')).toEqual({args:{worker_id},result:{ok:true}})
 await expect(run('stop_worker','call-fail',{worker_id:'w_missing'})).rejects.toThrow('unknown worker')
 expect(await detail('call-fail','stop_worker')).toBeUndefined()
 await expect(run('message_session','call-throw',{to:'missing',message:'Hello'})).rejects.toThrow()
 expect(await detail('call-throw','message_session')).toBeUndefined()
 const original=broker.fetch.bind(broker)
 broker.fetch=async(req,server)=>new URL(req.url).pathname==='/api/tool-detail'&&req.method==='POST'?new Response('{"error":"not found"}',{status:404}):original(req,server)
 const old=await run('list_agents','call-old',{})
 expect(old.details.available_agents.length).toBeGreaterThan(0)
 expect(await detail('call-old','list_agents')).toBeUndefined()
 broker.fetch=original
 await run('list_agents','call-retry',{})
 expect(await detail('call-retry','list_agents')).toMatchObject({args:{}})
})

test('wrapped omp filters every coordinator detail shape without leaking secrets or raw payloads',async()=>{
 const {broker,dir}=await setup()
 const pane='filter-pane',connection='filter-conn',file=join(dir,'session.jsonl')
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:pane,TERN_WINDOW_KEY:'window',TERN_ORCH_TSP_WRAPPED:'1',TERN_ORCH_CONNECTION:connection})
 const mock=mockPi(dir,{getSessionFile:()=>file,getSessionId:()=>'session'})
 mock.start()
 await eventually(()=>broker.ompSubs.get(pane)?.size||undefined)
 const original=broker.fetch.bind(broker),posts:any[]=[]
 let current:any
 broker.fetch=async(req,server)=>{
  const url=new URL(req.url)
  if(url.pathname==='/api/tool-detail'&&req.method==='POST'){posts.push(await req.json());return Response.json({ok:true})}
  return current?Response.json(current):original(req,server)
 }
 const cases:[string,object,object][]=[
  ['list_agents',{agent:'codex'},{available_agents:[{id:'codex',name:'Codex',ready:true,models:[{id:'m'}]},{id:'off',ready:false}],sessions:[{id:'c',name:'Project',provider:'codex',cwd:'C:/secret'}],workers:[{id:'w',name:'W',status:'done',secret:'leak'}],secret:'leak'}],
  ['delegate_task',{task:'Review',client_request_id:'key'},{worker_id:'w',dispatch_id:'d',worker:{name:'W',status:'done',secret:'leak'},next:'x',secret:'leak'}],
  ['send_to_worker',{worker_id:'w',task:'Follow up',mode:'queue'},{worker_id:'w',message_id:'m',delivery:'queued',reused_session:true,next:'x',secret:'leak'}],
  ['send_to_worker',{worker_ids:['w','x'],task:'Follow up'},{results:[{worker_id:'w',delivery:'queued',secret:'leak'},{worker_id:'x',error:'Session closed',secret:'leak'}]}],
  ['reply_to_worker',{worker_id:'w',question_id:'q',answer:'A'},{ok:true,answer:'A',secret:'leak'}],
  ['read_worker',{worker_id:'w',view:'summary'},{worker_id:'w',view:'summary',status:'done',summary:'ok',widgets:[{id:'a_123456789abcdef0',title:'Notes',summary:'Key points',spec:{secret:'leak'}},null,'invalid'],annotations:2,widgets_total:5,next_offset:1,total_chars:40,has_more:true,text:'raw',tools:[{}],output_excerpt:'raw',report_path:'C:/secret',secret:'leak'}],
  ['stop_worker',{worker_id:'w'},{ok:true,status:'stopped',message:'Stopped',secret:'leak'}],
  ['handoff_session',{agent:'codex',brief:'Continue',next_step:'Check'},{handoff_id:'h',agent:'codex',brief:'Continue',transcript_path:'C:/secret',secret:'leak'}],
  ['read_handoff',{handoff_id:'h'},{handoff_id:'h',total_chars:50,has_more:true,text:'raw',transcript_path:'C:/secret',secret:'leak'}],
  ['render_widget',{kind:'html',title:'T',html:'<p>Secret</p>',spec:'{"secret":1}'},{ok:true,widget_id:'a_1',kind:'html',title:'T',url:'http://secret',secret:'leak'}],
  ['message_session',{to:'Project',message:'Need details',client_request_id:'key'},{ok:true,message_id:'m',to:{id:'c',name:'Project',provider:'codex',cwd:'C:/secret'},next:'x',secret:'leak'}],
  ['annotate_chat',{action:'add',pins:[{id:'p',quote:'Q',badge:'B',note:'N',secret:'leak'}]},{ok:true,count:1,ids:['p'],secret:'leak'}],
  ['list_hosts',{details:true,toolchains:['git']},{hosts:[{id:1,name:'alpha',state:'connected',kind:'remote',compatible:true,enabled:true,workspace:'/srv/workspace',receiver_id:'r_secret',info:{os:'linux',env:{SECRET:'leak'},toolchains:{git:'/usr/bin/git'}}},{id:2,name:'beta',state:'offline',kind:'remote',error:'down',secret:'leak'}],secret:'leak'}],
  ['remote_exec',{host:'alpha',argv:['git','status'],cwd:'/repo'},{job_id:'rj_'+'a'.repeat(32),host:'alpha',argv:['git','status'],cwd:'/repo',state:'done',exitCode:0,stdout:'x'.repeat(16*1024),stderr:'',secret:'leak'}],
  ['remote_job',{action:'output',job_id:'rj_'+'a'.repeat(32),stream:'stdout',offset:0},{job_id:'rj_'+'a'.repeat(32),host:'alpha',stream:'stdout',offset:0,next_offset:16*1024,has_more:true,text:'y'.repeat(16*1024),truncated:true,dropped_bytes:2048,secret:'leak'}],
 ]
 for(const [name,args,raw] of cases){
  current=raw
  try{await mock.tools.get(name).execute('call-'+name,args,undefined,undefined,mock.context)}finally{current=undefined}
 }
 expect(posts).toHaveLength(cases.length)
 for(const post of posts){
  expect(post).toMatchObject({tool:'omp',id:'call-'+post.name,name:post.name})
  expect(JSON.stringify(post)).not.toContain('secret')
  expect(JSON.stringify(post)).not.toContain('leak')
 }
 const byName=Object.fromEntries(posts.map(post=>[post.name,post]))
 expect(byName.list_agents.result).toEqual({available_agents:[{id:'codex',name:'Codex',ready:true}],sessions:[{id:'c',name:'Project',provider:'codex'}],workers:[{id:'w',name:'W',status:'done'}]})
 expect(byName.delegate_task.result).toEqual({worker_id:'w',dispatch_id:'d',worker:{name:'W',status:'done'}})
 expect(byName.send_to_worker.result).toEqual({results:[{worker_id:'w',delivery:'queued'},{worker_id:'x',error:'Session closed'}]})
 expect(byName.message_session).toMatchObject({args:{message:'Need details'},result:{to:{name:'Project',provider:'codex'}}})
 expect(byName.render_widget.args).toEqual({kind:'html',title:'T'})
 expect(byName.render_widget.result).toEqual({ok:true,widget_id:'a_1',kind:'html',title:'T'})
 expect(byName.read_worker.result).toMatchObject({summary:'ok',widgets:[{id:'a_123456789abcdef0',title:'Notes',summary:'Key points'}],annotations:2,widgets_total:5,next_offset:1,total_chars:40,has_more:true})
 expect(byName.stop_worker.result).toEqual({ok:true,status:'stopped',message:'Stopped'})
 expect(byName.list_hosts.result).toEqual({hosts:[{id:1,name:'alpha',state:'connected',kind:'remote',compatible:true,enabled:true,workspace:'/srv/workspace',info:{os:'linux',toolchains:{git:'/usr/bin/git'}}},{id:2,name:'beta',state:'offline',kind:'remote',error:'down'}]})
 expect(byName.remote_exec.result).toMatchObject({stdout:'x'.repeat(16*1024)})
 expect(byName.remote_job.result).toMatchObject({text:'y'.repeat(16*1024),next_offset:16*1024,has_more:true,truncated:true,dropped_bytes:2048})
 const refResult={ok:true,widget_id:'a_'+'3'.repeat(16),kind:'doc',title:'Notes'}
 current=refResult
 try{await mock.tools.get('render_widget').execute('call-ref',{kind:'reference',widget_id:refResult.widget_id},undefined,undefined,mock.context)}finally{current=undefined}
 expect(posts).toHaveLength(cases.length+1)
 expect(posts.at(-1)).toMatchObject({tool:'omp',id:'call-ref',name:'render_widget',args:{kind:'reference',widget_id:refResult.widget_id},result:refResult})
 for(const [name,keys] of [['handoff_session',['transcript_path']],['read_handoff',['text','transcript_path']],['render_widget',['html','spec']],['message_session',['client_request_id']],['read_worker',['text','tools','output_excerpt','report_path']]] as const)
  for(const key of keys){expect(byName[name].args).not.toHaveProperty(key);expect(byName[name].result).not.toHaveProperty(key)}
})

test('wrapped omp does not publish without live registration or when unwrapped',async()=>{
 const {broker,dir}=await setup()
 const path=join(dir,'broker.json'),original=broker.fetch.bind(broker)
 let posts=0
 broker.fetch=async(req,server)=>{
  if(new URL(req.url).pathname==='/api/tool-detail'&&req.method==='POST'){posts++;return Response.json({ok:true})}
  return original(req,server)
 }
 env({TERN_ORCH_BROKER:path,TERN_PANE:'no-registration',TERN_WINDOW_KEY:'window',TERN_ORCH_TSP_WRAPPED:'1',TERN_ORCH_CONNECTION:undefined})
 const unregistered=mockPi(dir)
 const listed=await unregistered.tools.get('list_agents').execute('no-registration',{},undefined,undefined,unregistered.context)
 expect(Array.isArray(listed.details.available_agents)).toBe(true)
 expect(posts).toBe(0)
 broker.fetch=original
 env({TERN_ORCH_BROKER:path,TERN_PANE:'native-details',TERN_WINDOW_KEY:'window',TERN_ORCH_TSP_WRAPPED:undefined,TERN_ORCH_CONNECTION:'native-conn'})
 const native=mockPi(dir,{getSessionFile:()=>join(dir,'native.jsonl'),getSessionId:()=>'native'})
 native.start()
 await eventually(()=>broker.ompSubs.get('native-details')?.size||undefined)
 const binding=broker.coordinators.current('native-details')!
 const delegated=await native.tools.get('delegate_task').execute('native-call',{task:'Review'},undefined,undefined,native.context)
 expect(delegated.details.worker_id).toBeString()
 const response=await broker.fetch(new Request(broker.url+'/api/tool-detail?'+new URLSearchParams({tool:'omp',id:'native-call',name:'delegate_task'}),{
  headers:{authorization:'Bearer '+broker.token,'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation)},
 }))
 expect(response.status).toBe(404)
})

test('worker completion bursts coalesce into one idle aside batch across seventeen workers',async()=>{
 const {broker,dir}=await setup()
 const pane='burst-pane',file=join(dir,'burst.jsonl')
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:pane,TERN_WINDOW_KEY:'window',TERN_ORCH_TSP_WRAPPED:undefined})
 const mock=mockPi(dir,{getSessionFile:()=>file,getSessionId:()=>'burst'})
 mock.start()
 await eventually(()=>broker.ompSubs.get(pane)?.size||undefined)
 const binding=broker.coordinators.current(pane)!
 const pairs:[string,string][]=[]
 for(let index=0;index<17;index++){
  const {worker_id,dispatch_id}=(await mock.call('delegate_task',{task:'Task '+index,name:'Worker '+index})).details
  pairs.push([worker_id,dispatch_id])
 }
 const expected:string[]=[]
 const complete=(worker_id:string,dispatch_id:string,subject:string)=>{
  expect(broker.reportDone(worker_id,dispatch_id,{outcome:'done',subject,summary:'Summary '+subject}).ok).toBe(true)
  expected.push(compactWake({workerId:worker_id,outcome:'done',subject,summary:'Summary '+subject,dispatchId:dispatch_id}))
 }
 for(let index=0;index<17;index++)complete(pairs[index][0],pairs[index][1],'First '+index)
 for(let index=0;index<17;index++){
  const dispatch=broker.store.createDispatch({workerId:pairs[index][0],task:'Follow up '+index})
  complete(pairs[index][0],dispatch.id,'Second '+index)
 }
 const third=broker.store.createDispatch({workerId:pairs[0][0],task:'Third pass'})
 complete(pairs[0][0],third.id,'Third 0')
 expect(expected).toHaveLength(35)
 const {message,options}=await eventually(()=>mock.messages[0])
 expect(options).toEqual({deliverAs:'aside'})
 expect(message.customType).toBe('tern-orch-receipt')
 expect(message.content).toBe(expected.join('\n\n---\n\n'))
 expect(message.details.receipts.map((receipt:{wake:{text:string}})=>receipt.wake.text)).toEqual(expected)
 expect(new Set(message.details.receipts.map((receipt:{wake:{workerId?:string}})=>receipt.wake.workerId)).size).toBe(17)
 expect(mock.messages).toHaveLength(1)
 await eventually(()=>broker.store.pendingWakesForCoordinator(binding.id).length===0)
 const delivered=broker.store.db.query("SELECT count(*) AS n FROM wakes WHERE coordinatorId=? AND status='delivered'").get(binding.id) as {n:number}
 expect(delivered.n).toBe(35)
})

test('busy coordinators receive worker completion asides promptly without waiting for idle',async()=>{
 const {broker,dir}=await setup()
 const pane='busy-pane',file=join(dir,'busy.jsonl')
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:pane,TERN_WINDOW_KEY:'window',TERN_ORCH_TSP_WRAPPED:undefined})
 const mock=mockPi(dir,{getSessionFile:()=>file,getSessionId:()=>'busy'})
 mock.start()
 await eventually(()=>broker.ompSubs.get(pane)?.size||undefined)
 const binding=broker.coordinators.current(pane)!
 const pairs:[string,string][]=[]
 for(let index=0;index<4;index++){
  const {worker_id,dispatch_id}=(await mock.call('delegate_task',{task:'Task '+index,name:'Busy '+index})).details
  pairs.push([worker_id,dispatch_id])
 }
 const expected:string[]=[]
 const complete=(worker_id:string,dispatch_id:string,subject:string)=>{
  expect(broker.reportDone(worker_id,dispatch_id,{outcome:'done',subject,summary:'Summary '+subject}).ok).toBe(true)
  expected.push(compactWake({workerId:worker_id,outcome:'done',subject,summary:'Summary '+subject,dispatchId:dispatch_id}))
 }
 const flattened=()=>mock.messages.flatMap(({message})=>{
  const details=message.details
  return details&&Array.isArray(details.receipts)?details.receipts.map((receipt:{wake:{text:string}})=>receipt.wake.text):[details.wake.text]
 })
 mock.context.isIdle=()=>false
 for(let index=0;index<4;index++)complete(pairs[index][0],pairs[index][1],'Busy '+index)
 const deadline=Date.now()+900
 while(flattened().length<4&&Date.now()<deadline)await delay(10)
 expect(flattened()).toEqual(expected)
 for(const {options} of mock.messages)expect(options).toEqual({deliverAs:'aside'})
 const follow=await mock.call('send_to_worker',{worker_id:pairs[0][0],task:'Follow up',mode:'queue'})
 expect(follow.details.delivery).toBe('started')
 complete(pairs[0][0],follow.details.dispatch_id,'Follow')
 await eventually(()=>flattened().length===5||undefined)
 expect(flattened()).toEqual(expected)
 for(const {options} of mock.messages)expect(options).toEqual({deliverAs:'aside'})
 await eventually(()=>broker.store.pendingWakesForCoordinator(binding.id).length===0)
})

test('worker questions bypass the idle completion window with priority and answer inline',async()=>{
 const {broker,dir}=await setup()
 const pane='priority-pane',file=join(dir,'priority.jsonl')
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:pane,TERN_WINDOW_KEY:'window',TERN_ORCH_TSP_WRAPPED:undefined})
 const mock=mockPi(dir,{getSessionFile:()=>file,getSessionId:()=>'priority'})
 mock.start()
 await eventually(()=>broker.ompSubs.get(pane)?.size||undefined)
 const binding=broker.coordinators.current(pane)!
 const ask=(await mock.call('delegate_task',{task:'Review',name:'Review'})).details
 const first=(await mock.call('delegate_task',{task:'First',name:'First'})).details
 const second=(await mock.call('delegate_task',{task:'Second',name:'Second'})).details
 const expected:string[]=[]
 const complete=(details:{worker_id:string;dispatch_id:string},subject:string)=>{
  expect(broker.reportDone(details.worker_id,details.dispatch_id,{outcome:'done',subject,summary:'Summary '+subject}).ok).toBe(true)
  expected.push(compactWake({workerId:details.worker_id,outcome:'done',subject,summary:'Summary '+subject,dispatchId:details.dispatch_id}))
 }
 const started=Date.now()
 complete(first,'First')
 complete(second,'Second')
 const pending=broker.askCoordinator(ask.worker_id,ask.dispatch_id,'Which option?',undefined,'question')
 const questionId=await eventually(()=>mock.messages[0]?.message.details?.wake?.questionId)
 expect(Date.now()-started).toBeLessThan(900)
 expect(mock.messages[0].options).toEqual({deliverAs:'aside'})
 expect(mock.messages[0].message.content).toStartWith(`Worker ${ask.worker_id} asks: Which option?`)
 expect(mock.messages[0].message.details.wake.workerId).toBe(ask.worker_id)
 const confirmation=await mock.call('reply_to_worker',{question_id:questionId,answer:'Use A'})
 expect(confirmation.details).toMatchObject({ok:true})
 expect(await pending).toBe('Use A')
 const rest=await eventually(()=>mock.messages.length>1?mock.messages.slice(1):undefined)
 const flattened=rest.flatMap(({message,options})=>{
  expect(options).toEqual({deliverAs:'aside'})
  const details=message.details
  return details&&Array.isArray(details.receipts)?details.receipts.map((receipt:{wake:{text:string}})=>receipt.wake.text):[details.wake.text]
 })
 expect(flattened).toEqual(expected)
 await eventually(()=>broker.store.pendingWakesForCoordinator(binding.id).length===0)
 mock.context.isIdle=()=>false
 const busy=(await mock.call('delegate_task',{task:'Busy',name:'Busy'})).details
 broker.askCoordinator(busy.worker_id,busy.dispatch_id,'Busy question?',undefined,'question')
 const busyMessage=await eventually(()=>mock.messages.find(({message})=>message.content.includes('Busy question?')))
 expect(busyMessage.options).toEqual({deliverAs:'aside'})
 expect(busyMessage.message.details.wake.questionId).toBeString()
})

test('read_worker cancels a completion still inside the idle batch window',async()=>{
 const {broker,dir}=await setup()
 const pane='cancel-pane',file=join(dir,'cancel.jsonl')
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:pane,TERN_WINDOW_KEY:'window',TERN_ORCH_TSP_WRAPPED:undefined})
 const mock=mockPi(dir,{getSessionFile:()=>file,getSessionId:()=>'cancel'})
 mock.start()
 await eventually(()=>broker.ompSubs.get(pane)?.size||undefined)
 const binding=broker.coordinators.current(pane)!
 const held=(await mock.call('delegate_task',{task:'Held',name:'Held'})).details
 const kept=(await mock.call('delegate_task',{task:'Kept',name:'Kept'})).details
 const expected:string[]=[]
 const complete=(details:{worker_id:string;dispatch_id:string},subject:string)=>{
  expect(broker.reportDone(details.worker_id,details.dispatch_id,{outcome:'done',subject,summary:'Summary '+subject}).ok).toBe(true)
  expected.push(compactWake({workerId:details.worker_id,outcome:'done',subject,summary:'Summary '+subject,dispatchId:details.dispatch_id}))
 }
 complete(held,'Held')
 complete(kept,'Kept')
 await mock.call('read_worker',{worker_id:held.worker_id})
 const {message,options}=await eventually(()=>mock.messages[0])
 expect(options).toEqual({deliverAs:'aside'})
 expect(message.content).toBe(expected[1])
 expect(message.details.wake.workerId).toBe(kept.worker_id)
 expect(mock.messages).toHaveLength(1)
 const statusOf=(workerId:string)=>(broker.store.db.query('SELECT status FROM wakes WHERE workerId=?').get(workerId) as {status:string}).status
 expect(statusOf(held.worker_id)).toBe('delivered')
 expect(statusOf(kept.worker_id)).toBe('delivered')
 await eventually(()=>broker.store.pendingWakesForCoordinator(binding.id).length===0)
})

test('worker wakes submit only broker-consented pending ids through wake-check',async()=>{
 const {broker,dir}=await setup()
 const pane='consent-pane',file=join(dir,'consent.jsonl')
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:pane,TERN_WINDOW_KEY:'window',TERN_ORCH_TSP_WRAPPED:undefined})
 const route=broker.fetch.bind(broker)
 let wakeChecks=0
 broker.fetch=async(req,server)=>{
  if(new URL(req.url).pathname==='/api/coordinators/wake-check')wakeChecks++
  return route(req,server)
 }
 const mock=mockPi(dir,{getSessionFile:()=>file,getSessionId:()=>'consent'})
 mock.start()
 await eventually(()=>broker.ompSubs.get(pane)?.size||undefined)
 const binding=broker.coordinators.current(pane)!
 const dropped=(await mock.call('delegate_task',{task:'Dropped',name:'Dropped'})).details
 const kept=(await mock.call('delegate_task',{task:'Kept',name:'Kept'})).details
 const expected:string[]=[]
 const complete=(details:{worker_id:string;dispatch_id:string},subject:string)=>{
  expect(broker.reportDone(details.worker_id,details.dispatch_id,{outcome:'done',subject,summary:'Summary '+subject}).ok).toBe(true)
  expected.push(compactWake({workerId:details.worker_id,outcome:'done',subject,summary:'Summary '+subject,dispatchId:details.dispatch_id}))
 }
 complete(dropped,'Dropped')
 const droppedWake=(broker.store.db.query('SELECT id FROM wakes WHERE workerId=?').get(dropped.worker_id) as {id:string}).id
 broker.store.db.run("UPDATE wakes SET status='delivered' WHERE id=?",[droppedWake])
 complete(kept,'Kept')
 const {message,options}=await eventually(()=>mock.messages[0])
 expect(options).toEqual({deliverAs:'aside'})
 expect(message.content).toBe(expected[1])
 expect(message.details.wake.workerId).toBe(kept.worker_id)
 expect(mock.messages).toHaveLength(1)
 expect(wakeChecks).toBeGreaterThan(0)
 await eventually(()=>broker.store.pendingWakesForCoordinator(binding.id).length===0)
})

test('replayed batch completions acknowledge without duplicate submissions',async()=>{
 const {broker,dir}=await setup()
 const pane='replay-pane',file=join(dir,'replay.jsonl')
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:pane,TERN_WINDOW_KEY:'window',TERN_ORCH_TSP_WRAPPED:undefined})
 const mock=mockPi(dir,{getSessionFile:()=>file,getSessionId:()=>'replay'})
 mock.start()
 await eventually(()=>broker.ompSubs.get(pane)?.size||undefined)
 const binding=broker.coordinators.current(pane)!
 const first=(await mock.call('delegate_task',{task:'First',name:'First'})).details
 const second=(await mock.call('delegate_task',{task:'Second',name:'Second'})).details
 for(const details of [first,second])expect(broker.reportDone(details.worker_id,details.dispatch_id,{outcome:'done',subject:'Done',summary:'Summary'}).ok).toBe(true)
 const {message,options}=await eventually(()=>mock.messages[0])
 expect(options).toEqual({deliverAs:'aside'})
 const receipts=message.details.receipts as {wake:{id:string};worker:unknown}[]
 expect(receipts).toHaveLength(2)
 await eventually(()=>broker.store.pendingWakesForCoordinator(binding.id).length===0)
 for(const receipt of receipts){
  broker.store.db.run("UPDATE wakes SET status='pending' WHERE id=?",[receipt.wake.id])
  broker.emitMap(broker.ompSubs,pane,{type:'wake_coordinator',wake:receipt.wake,worker:receipt.worker})
 }
 await eventually(()=>broker.store.pendingWakesForCoordinator(binding.id).length===0)
 expect(mock.messages).toHaveLength(1)
})

test('a session switch during the batch window leaves completions pending for the old coordinator',async()=>{
 const {broker,dir}=await setup()
 const pane='switch-window-pane',firstFile=join(dir,'first.jsonl'),secondFile=join(dir,'second.jsonl')
 let file=firstFile
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:pane,TERN_WINDOW_KEY:'window',TERN_ORCH_TSP_WRAPPED:undefined})
 const mock=mockPi(dir,{getSessionFile:()=>file,getSessionId:()=>'switch'})
 mock.start()
 await eventually(()=>broker.ompSubs.get(pane)?.size||undefined)
 const original=broker.coordinators.current(pane)!
 const delegated=(await mock.call('delegate_task',{task:'Review',name:'Review'})).details
 expect(broker.reportDone(delegated.worker_id,delegated.dispatch_id,{outcome:'done',subject:'Held',summary:'Summary held'}).ok).toBe(true)
 const expected=compactWake({workerId:delegated.worker_id,outcome:'done',subject:'Held',summary:'Summary held',dispatchId:delegated.dispatch_id})
 file=secondFile
 mock.handlers.get('session_switch')?.({reason:'new'},mock.context)
 const current=await eventually(()=>{
  const binding=broker.coordinators.current(pane)
  return binding&&binding.id!==original.id?binding:undefined
 })
 await delay(1200)
 expect(mock.messages).toHaveLength(0)
 expect(broker.store.pendingWakesForCoordinator(original.id).map(wake=>wake.text)).toEqual([expected])
 await eventually(()=>broker.ompSubs.get(pane)?.size||undefined)
 const fresh=(await mock.call('delegate_task',{task:'Fresh',name:'Fresh'})).details
 expect(broker.reportDone(fresh.worker_id,fresh.dispatch_id,{outcome:'done',subject:'Fresh',summary:'Summary fresh'}).ok).toBe(true)
 const {message,options}=await eventually(()=>mock.messages[0])
 expect(options).toEqual({deliverAs:'aside'})
 expect(message.content).toBe(compactWake({workerId:fresh.worker_id,outcome:'done',subject:'Fresh',summary:'Summary fresh',dispatchId:fresh.dispatch_id}))
 expect(message.details.wake.coordinatorId).toBe(current.id)
 await eventually(()=>broker.store.pendingWakesForCoordinator(current.id).length===0)
})

test('failed delivery acknowledgements retry only unacknowledged wake ids on ping',async()=>{
 const {broker,dir}=await setup()
 const pane='ack-pane',file=join(dir,'ack.jsonl')
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:pane,TERN_WINDOW_KEY:'window',TERN_ORCH_TSP_WRAPPED:undefined})
 const route=broker.fetch.bind(broker)
 let failAcks=true,ackPosts=0
 broker.fetch=async(req,server)=>{
  const url=new URL(req.url)
  if(url.pathname==='/window/event'&&req.method==='POST'){
   ackPosts++
   if(failAcks)return Response.json({ok:false})
  }
  return route(req,server)
 }
 const mock=mockPi(dir,{getSessionFile:()=>file,getSessionId:()=>'ack'})
 mock.start()
 await eventually(()=>broker.ompSubs.get(pane)?.size||undefined)
 const binding=broker.coordinators.current(pane)!
 const first=(await mock.call('delegate_task',{task:'First',name:'First'})).details
 const second=(await mock.call('delegate_task',{task:'Second',name:'Second'})).details
 for(const details of [first,second])expect(broker.reportDone(details.worker_id,details.dispatch_id,{outcome:'done',subject:'Done',summary:'Summary'}).ok).toBe(true)
 const {message}=await eventually(()=>mock.messages[0])
 expect(message.details.receipts).toHaveLength(2)
 await delay(300)
 expect(broker.store.pendingWakesForCoordinator(binding.id)).toHaveLength(2)
 expect(mock.messages).toHaveLength(1)
 failAcks=false
 const before=ackPosts
 broker.emitMap(broker.ompSubs,pane,{type:'ping'})
 await eventually(()=>broker.store.pendingWakesForCoordinator(binding.id).length===0)
 expect(ackPosts).toBeGreaterThan(before)
 expect(mock.messages).toHaveLength(1)
 const fresh=(await mock.call('delegate_task',{task:'Fresh',name:'Fresh'})).details
 expect(broker.reportDone(fresh.worker_id,fresh.dispatch_id,{outcome:'done',subject:'Fresh',summary:'Summary fresh'}).ok).toBe(true)
 await eventually(()=>mock.messages.length===2||undefined)
 await eventually(()=>broker.store.pendingWakesForCoordinator(binding.id).length===0)
 const settled=ackPosts
 broker.emitMap(broker.ompSubs,pane,{type:'ping'})
 await delay(300)
 expect(ackPosts).toBe(settled)
})

test('batch receipts render one compact line per receipt standalone and wrapped base64url framing',async()=>{
 const {dir}=await setup()
 const workerId=(char:string)=>'w_'+char.repeat(16)
 const texts=[
  compactWake({workerId:workerId('a'),outcome:'done',subject:'First',summary:'Summary one',dispatchId:'d_'+'1'.repeat(16)}),
  compactWake({workerId:workerId('b'),outcome:'failed',subject:'Second',summary:'Summary two',dispatchId:'d_'+'2'.repeat(16)}),
 ]
 const receipts=texts.map((text,index)=>({
  wake:{id:'wake_'+index,kind:'wake_coordinator',text,workerId:workerId(index===0?'a':'b'),dispatchId:'d_'+String(index+1).repeat(16),coordinatorId:'c_1',generation:1},
  worker:{name:'Worker '+index,agent:'codex',model:'test-model',status:index===0?'done':'failed',toolCount:index,elapsedMs:1000*(index+1),summary:index===0?'Summary one':'Summary two'},
 }))
 const message={content:texts.join('\n\n---\n\n'),details:{receipts}}
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'pane',TERN_ORCH_TSP_WRAPPED:undefined})
 const standalone=mockPi(dir).renderers.get('tern-orch-receipt')!
 expect(standalone(message).render(140)).toEqual([
  '✓ Worker 0 finished · test-model · 1s · 0 tools — Summary one',
  '▲ Worker 1 failed · test-model · 2s · 1 tool — Summary two',
 ])
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'pane',TERN_ORCH_TSP_WRAPPED:'1'})
 const wrapped=mockPi(dir).renderers.get('tern-orch-receipt')!
 const batch=wrapped(message)
 expect(batch.isTranscriptBlockCompact?.()).not.toBe(true)
 for(const width of [140,46,24])expectWrappedBatch(batch.render(width),texts,width)
 expectWrappedBatch(wrappedReceiptBatch(texts).render(46),texts,46)
 const embedded=texts.join('\n\n---\n\n')
 const single={content:embedded,details:{wake:{id:'wake_x',kind:'wake_coordinator',text:embedded,workerId:workerId('a')},worker:receipts[0].worker}}
 for(const width of [140,46])expectWrappedReceipt(wrapped(single).render(width),embedded,width)
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'pane',TERN_ORCH_TSP_WRAPPED:undefined})
 const native=mockPi(dir).renderers.get('tern-orch-receipt')!
 expect(native(single).render(140)).toHaveLength(1)
})
