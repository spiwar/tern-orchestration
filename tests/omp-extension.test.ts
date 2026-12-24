import {afterEach,expect,test} from 'bun:test'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import extension from '../omp-extension/tern-orchestration'
import {Broker} from '../src/broker'
import {install,uninstall} from '../src/cli'
import {toolsFor} from '../src/mcp-server'
import {TraySession} from '../src/tray-session'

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

test('standalone omp extension appends one emoji paragraph to the existing policy array only for a usable pack',()=>{
 const dir=tempDir(),pack=tempDir()
 const path=join(dir,'broker.json')
 writeFileSync(path,JSON.stringify({url:'http://localhost',token:'test'}))
 const hook=(value?:string)=>{
  env({TERN_ORCH_BROKER:path,TERN_PANE:'emoji-pane',TERN_EMOJI_PACK:value})
  return mockPi(dir).handlers.get('before_agent_start')
 }
 expect(hook()).toBeUndefined()
 expect(hook('')).toBeUndefined()
 const outside=join(dir,'outside')
 mkdirSync(outside)
 writeFileSync(join(outside,'escape.png'),'')
 symlinkSync(outside,join(pack,'redirect'),process.platform==='win32'?'junction':'dir')
 writeFileSync(join(pack,'emojis.json'),JSON.stringify({
  gigachad:{file:'winner.webp',meaning:'confident\nwin'},missing:{file:'missing.png'},escape:{file:'../no.png'},
  linked:{file:'redirect/escape.png'},
 }))
 expect(hook(pack)).toBeUndefined()
 writeFileSync(join(pack,'winner.webp'),'')
 writeFileSync(join(pack,'Wave.gif'),'')
 const systemPrompt=['base','other extension']
 const result=hook(pack)!({type:'before_agent_start',prompt:'Hello',systemPrompt})
 expect(result).toEqual({systemPrompt:['base','other extension','Custom chat emojis (use sparingly in prose when the vibe fits): :gigachad: (confident win), :wave:']})
 expect(systemPrompt).toEqual(['base','other extension'])
 expect(hook()).toBeUndefined()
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
 expect(mock.tools.size).toBe(12)
 expect([...mock.tools.keys()]).toEqual(toolsFor('coordinator').map(tool=>tool.name))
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
 expect(tool.description).toContain('Delegate asynchronously to an external Tern ACP agent')
 expect(tool.description).toContain('return immediately so the user can keep chatting')
 expect(tool.description).toContain('Prefer native subagents when available')
 expect(mock.tools.get('list_agents').description).toContain('external Tern ACP agents')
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
 broker.reportDone(worker_id,dispatch_id,{outcome:'done',subject:'Finished',summary:'Reviewed changes'})
 const [{message,options}]=await eventually(()=>mock.messages.length?mock.messages:undefined)
 expect(message.content).toContain('Reviewed changes')
 expect(message).toMatchObject({
  customType:'tern-orch-receipt',display:true,
  details:{worker:{name:'Review',status:'done',model:'test-model',toolCount:0}},
 })
 expect(options).toEqual({triggerTurn:true,deliverAs:'followUp'})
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

async function workerTools(){
 const {broker,dir}=await setup()
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'native-pane',TERN_WINDOW_KEY:'native-window'})
 const mock=mockPi(dir)
 mock.start()
 await eventually(()=>mock.widgets.length>0)
 const {worker_id,dispatch_id}=(await mock.call('delegate_task',{task:'Review changes',name:'Review'})).details
 await eventually(()=>mock.widgets.at(-1)?.[0]?.startsWith('Review · '))
 return {broker,mock,worker_id,dispatch_id}
}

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
 for(const mode of ['queue','steer','steer_after_tool','interrupt']){
  expect(compactLine(send.renderCall({worker_id,mode,task}))).toBe(`Send to Review · ${mode} · Check the diff`)
 }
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

for(const [tool,call,result] of [
 ['reply_to_worker','Reply to','Replied to'],['answer_worker','Answer','Answered'],
])test(`${tool} resolves question wakes without exposing question IDs`,async()=>{
 const {broker,mock,worker_id,dispatch_id}=await workerTools()
 const reply=mock.tools.get(tool)
 const answer='Use\n the default'
 expect(compactLine(reply.renderCall({worker_id,answer}))).toBe(call+' Review · Use the default')
 expect(compactLine(reply.renderCall({question_id:'q_unknown',answer}))).toBe(call+' Worker · Use the default')
 expect(compactLine(reply.renderCall({worker_id:'w_unknown',question_id:'q_unknown'}))).toBe(call+' w_unknown')
 const pending=broker.askCoordinator(worker_id,dispatch_id,'Which option?',undefined,'question')
 const question_id=await eventually(()=>mock.messages[0]?.message.details.wake.questionId)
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
 const {mock,worker_id}=await workerTools()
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
 const {properties,additionalProperties}=mock.tools.get('render_widget').parameters
 expect(additionalProperties).toBe(false)
 expect(Object.keys(properties)).toEqual(['kind','title','summary','placement','height','html','spec'])
 expect(Object.keys(properties).filter(key=>!properties[key].optional)).toEqual(['kind','title'])
 expect(properties.kind.anyOf.map((item:any)=>item.const)).toEqual(['html','chart','table','stats','carousel','doc','media','view'])
 expect(properties.height).toMatchObject({type:'integer',minimum:120,maximum:500})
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
})

function expectWrappedReceipt(lines:string[],content:string,width:number){
 expect(lines[0]).toBe('[tern-orch-b64]')
 expect(lines.at(-1)).toBe('[/tern-orch-b64]')
 expect(lines.every(line=>line.length<=width)).toBe(true)
 expect(lines.slice(1,-1).join('')).toBe(Buffer.from(content,'utf8').toString('base64url'))
}

test('wrapped omp sends direct wakes and exposes worker controls without a widget',async()=>{
 const {broker,dir}=await setup()
 env({TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:'pane',TERN_WINDOW_KEY:'window',TERN_ORCH_TSP_WRAPPED:'1'})
 const mock=mockPi(dir)
 mock.start()
 await eventually(()=>broker.ompSubs.get('pane')?.size||undefined)
 const delegated=await mock.call('delegate_task',{task:'Review',model:'test-model'})
 const {worker_id,dispatch_id}=delegated.details
 expect(mock.tools.size).toBe(12)
 expect(mock.tools.get('delegate_task').renderResult(delegated).render(100)).toEqual([`delegate_task worker_id=${worker_id}`])
 broker.reportDone(worker_id,dispatch_id,{outcome:'done',subject:'Reviewed',summary:'Review complete'})
 const {message,options}=await eventually(()=>mock.messages[0])
 expect(message.customType).toBe('tern-orch-receipt')
 expect(message.content).toStartWith(`Worker ${worker_id} done`)
 expect(message.content).toContain('Review complete')
 expect(options).toEqual({triggerTurn:true,deliverAs:'followUp'})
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
 const wake=broker.store.wake({pane:'pane',windowKey:'',kind:'wake_coordinator',text:'Pending completion'})
 const mock=mockPi(dir)
 mock.start()
 await eventually(()=>mock.messages.length===1&&broker.store.pendingWakesForPane('pane').length===0)
 expect(mock.messages[0].message.details.wake.id).toBe(wake.id)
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
  if(!validating&&path==='/api/coordinators/validate'){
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
 mock.context.isIdle=()=>false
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
 mock.context.isIdle=()=>true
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
test('managed wrapped receipts remain compact and acknowledge replay without another turn',async()=>{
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
 expect(options).toEqual({triggerTurn:true,deliverAs:'followUp'})
 const rendered=mock.renderers.get('tern-orch-receipt')!(message)
 expect(rendered.isTranscriptBlockCompact()).toBe(true)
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
  expect(native({content:peer}).render(width)).toEqual([Array.from(header+' '+line).slice(0,1199).join('')+'…'])
  expect(native({content:wake}).render(width)).toEqual([Array.from(wake.replace(/\s+/g,' ')).slice(0,139).join('')+'…'])
 }
 for(const footer of [reply,final]){
  expect(native({content:[header,'Hello',footer].join('\r\n\r\n')}).render(100)).toEqual([header+' Hello'])
 }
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
 expect(rendered[0]).toContain('Use kShaderV2')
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
