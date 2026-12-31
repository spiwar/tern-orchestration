import {expect,test} from 'bun:test'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {AcpStateFacts} from '../src/acp-gateway'
import {AcpWorkerRuntime,type RuntimeHooks} from '../src/acp-runtime'
import {foregroundJobs,jobPublisher,outputLimit,type BackgroundJob} from '../src/background-jobs'
import {Broker} from '../src/broker'
import {activity,doneGroup,donePageOps,doneRef,fleetJobs,tapeNode,workerActions} from '../src/fleet-chrome'
import {TspProxy,apc,trayNode,type TspEvents} from '../src/tsp-proxy'
import type {TrayWorkerSnapshot,WorkerRecord} from '../src/types'

const worker=(id='w_123',status:TrayWorkerSnapshot['status']='running'):TrayWorkerSnapshot=>({
 id,name:'Build',task:'Build app',agent:'codex',elapsedMs:50,toolCount:1,doing:'Compile',filesModified:[],status,
 events:[{id:41,workerId:id,dispatchId:'d1',state:'run',label:'Shell',kind:'execute',target:'bun test',t0:100}]
})
const job=(patch:Partial<BackgroundJob>={}):BackgroundJob=>({
 id:'terminal',sessionId:'s',kind:'terminal',label:'Tests',command:'bun test',cwd:process.cwd(),
 startedAt:100,output:'first',status:'running',cancellable:false,...patch
})
const mount=['add','dock.composer','dock',null,{id:'dock.composer',k:'col',c:[{id:'dock.composer.line'},{id:'dock.composer.bar'}]}]
const event=(data:object)=>Buffer.from('\x1b]877;tsp;e;'+JSON.stringify(data)+'\x1b\\')
function setup(workers=[worker()],extra:Partial<TspEvents>={}){
 const frames:any[]=[],actions:string[]=[]
 const p=new TspProxy({workers:()=>workers,action:name=>actions.push(name),...extra},frame=>{
  if(frame.startsWith('\x1b_tsp;f;'))frames.push(JSON.parse(frame.slice(8,-2)))
 })
 const child=(ops:any[],s=1)=>JSON.parse(Buffer.from(p.output(Buffer.from(apc('f',{sf:'acp',s,ops})))).toString().slice(8,-2)).ops
 const ops=()=>frames.splice(0).flatMap(f=>f.ops)
 child([mount])
 ops()
 const act=(act:string,id='orch.tray')=>p.input(event({ev:'action',id,act}))
 return {workers,p,ops,act,child,actions,frames}
}

test('Tape keeps the same spans when paused and live, coalesces updates at the frame limit and closes on Esc',()=>{
 const {p,frames,ops,act,workers}=setup()
 act('fleet.tape=on')
 const initial=frames.at(-1)
 expect(initial.ops[0][4].c[0].p.follow).toBe(true)
 ops()
 act('fleet.tape.follow=off','orch.tape')
 expect(ops()).toContainEqual(['set','orch.tape',expect.objectContaining({follow:false})])
 Object.assign(workers[0].events[0],{state:'err',exitCode:1,t1:200})
 p.workersUpdated()
 const paused=ops()
 expect(paused).toContainEqual(['set','orch.tape.w_123.41',expect.objectContaining({state:'err',exitCode:1,t1:200})])
 expect(paused.some(op=>op[0]==='del'&&op[1].startsWith('orch.tape')||op[2]?.follow===true)).toBe(false)
 act('fleet.tape.follow=on','orch.tape')
 expect(ops()).toContainEqual(['set','orch.tape',expect.objectContaining({follow:true})])
 workers[0].events.push({...workers[0].events[0],id:42,state:'run',t0:210,t1:undefined,exitCode:undefined})
 p.workersUpdated()
 expect(ops().some(op=>op[0]==='add'&&op[1]==='orch.tape.w_123.42')).toBe(true)
 p.input(Buffer.from(apc('r',{r:'hello',credits:1,features:[]})))
 Object.assign(workers[0].events[1],{t1:220,exitCode:0,state:'ok'})
 p.workersUpdated()
 p.tickTape()
 expect(ops()).toEqual([])
 p.input(event({ev:'ack',sf:'acp',s:p.outS}))
 const latest=ops()
 expect(latest).toContainEqual(['set','orch.tape.w_123.42',expect.objectContaining({t1:220,exitCode:0,state:'ok'})])
 expect(latest.some(op=>op[1]==='orch.tape'&&op[2].now>=initial.ops[0][4].c[0].p.now)).toBe(true)
 p.input(event({ev:'ack',sf:'acp',s:p.outS}))
 act('fleet.tape=off','orch.tape')
 expect(ops()).toContainEqual(['del','orch.overlay.tape'])
 p.tickTape()
 expect(ops()).toEqual([])
})

test('Tape uses readable labels and command lines and keeps MCP calls out of terminal spans',()=>{
 const w=worker()
 const command='"C:\\Tools\\pwsh.exe" -NoLogo -Command "git log -1"'
 const first=w.events[0]
 w.events=[{...first,label:command,target:command},{...first,id:42,label:'tern-orchestration/report_done',target:'dispatch_id="d1"'}]
 w.jobs=[job({command,label:command})]
 const [agent,background]=tapeNode([w]).c[0].c
 expect(agent.c[0].p.label).toBe('Git log')
 expect(agent.c[0].c[0].p.label).toBe('git log -1')
 expect(agent.c[1].p.label).toBe('Report done')
 expect(agent.c[1].c).toEqual([])
 expect(background.c[0].p.label).toBe('Git log')
 expect(background.c[0].c[0].p.label).toBe('git log -1')
 expect(w.events[0].target).toBe(command)
})

test('Tape uses evidence for typed targets, command exits, tool kind, job ownership and cadence',()=>{
 const w=worker()
 w.events.push({...w.events[0],id:42,kind:'edit',files:['src/a.ts'],t0:101})
 w.jobs=[job({endedAt:150,status:'failed',exitCode:3})]
 const jobs=fleetJobs([w],[job()])
 expect(jobs[0].ref).not.toBe(jobs[1].ref)
 const [agent,lane]=tapeNode([w]).c[0].c
 expect(agent.p.actions.menu.map((x:any)=>x.label)).toEqual(['Open','Stop'])
 expect(agent.c[0].p).toMatchObject({kind:'execute',target:{kind:'agent',value:w.id}})
 expect(agent.c[1].p.target).toEqual({kind:'file',value:'src/a.ts'})
 expect(lane.p).toMatchObject({kind:'job',status:'failed'})
 expect(lane.c[0].p.target).toEqual({kind:'job',value:lane.p.ref})
 expect(lane.c[0].c[0].p).toMatchObject({role:'omp.tape.cmd',label:'bun test',state:'err',exitCode:3})
 expect(activity(w)).toMatchObject([{p:{kind:'spark',title:'Recent tool starts per 10 seconds'}},{k:'elapsed',p:{startedAt:101}}])
 expect(activity({...w,events:[]})).toEqual([])
})

test('Gateway and worker track scoped background jobs, discard replay, bound output and omit subagents',async()=>{
 const facts=new AcpStateFacts()
 const open=(method:string)=>facts.observeResponse({method,id:1,cancelled:false,message:{},sessionId:'s'},{result:{sessionId:'s'}})
 open('session/new')
 const changes:string[]=[]
 const rt=new AcpWorkerRuntime({id:'w',agent:'codex'} as WorkerRecord,{jobsChanged:(id:string)=>changes.push(id),tool(){}} as unknown as RuntimeHooks,{brokerJsonPath:'',cliPath:'',bunExe:process.execPath})
 rt.sessionId='s'
 const feed=(update:object)=>{
  const msg={method:'session/update',params:{sessionId:'s',update}}
  facts.observeNotification(msg)
  rt['notification'](msg)
 }
 feed({sessionUpdate:'terminal_update',terminalId:'t',cwd:process.cwd(),command:'check',startedAt:10})
 expect(rt.jobs).toHaveLength(0)
 feed({sessionUpdate:'state_update',background:[{type:'terminal',terminalId:'t'},{type:'subagent',sessionId:'child'},{type:'tool_call',toolCallId:'t',title:'Setup'}]})
 feed({sessionUpdate:'terminal_output_chunk',terminalId:'t',data:Buffer.from('x'.repeat(outputLimit)+'tail').toString('base64')})
 feed({sessionUpdate:'terminal_update',terminalId:'t',exitStatus:{exitCode:0},endedAt:20})
 feed({sessionUpdate:'async_task_spawned',asyncTaskId:'task',title:'Index'})
 feed({sessionUpdate:'async_task_state_update',asyncTaskId:'task',state:'paused'})
 feed({sessionUpdate:'tool_call_update',toolCallId:'t',status:'failed'})
 for(const jobs of [rt.jobs,facts.session('s')!.jobs!]){
  expect(jobs).toHaveLength(3)
  expect(jobs[0]).toMatchObject({kind:'terminal',id:'t',command:'check',cwd:process.cwd(),startedAt:10,endedAt:20,exitCode:0,status:'done',cancellable:false})
  expect(jobs[0].output).toHaveLength(outputLimit)
  expect(jobs[0].output.endsWith('tail')).toBe(true)
  expect(jobs[1]).toMatchObject({kind:'tool_call',status:'failed',label:'Setup'})
  expect(jobs[2]).toMatchObject({kind:'async_task',status:'paused',label:'Index'})
 }
 expect(changes.length).toBeGreaterThan(0)
 facts.observeRequest({method:'session/load',params:{sessionId:'s'}})
 facts.observeNotification({method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'async_task_spawned',asyncTaskId:'old'}}})
 open('session/load')
 expect(facts.session('s')?.jobs).toBeUndefined()
})

test('Only Claude workers publish detached terminal streams, leaving foreground jobs to the native dock',()=>{
 const facts=new AcpStateFacts()
 facts.observeResponse({method:'session/new',id:1,cancelled:false,message:{},sessionId:'s'},{result:{sessionId:'s'}})
 const runtimes=['claude','codex'].map(agent=>{
  const rt=new AcpWorkerRuntime({id:agent,agent} as WorkerRecord,{tool(){}} as unknown as RuntimeHooks,{brokerJsonPath:'',cliPath:'',bunExe:process.execPath})
  rt.sessionId='s'
  return rt
 })
 const feed=(toolCallId:string,fields:object,sessionUpdate='tool_call_update')=>{
  const msg={method:'session/update',params:{sessionId:'s',update:{sessionUpdate,toolCallId,...fields}}}
  facts.observeNotification(msg)
  for(const rt of runtimes)rt['notification'](msg)
 }
 for(const id of ['foreground','failed','other','detached']){
  feed(id,{name:id==='other'?'Read':'Bash',kind:'execute',status:'in_progress',_meta:{terminal_output:{data:'before'}}},'tool_call')
 }
 feed('foreground',{_meta:{terminal_exit:{}}})
 feed('foreground',{status:'completed'})
 feed('failed',{status:'failed'})
 feed('other',{status:'completed'})
 expect(runtimes[0].jobs).toEqual([])
 feed('detached',{status:'completed',rawOutput:{exit_code:0,stdout:'launch result'}})
 expect(runtimes[0].jobs).toMatchObject([{id:'detached',status:'running',output:'before'}])
 feed('detached',{_meta:{terminal_output:{data:'x'.repeat(outputLimit)+'tail'}}})
 expect(runtimes[0].jobs[0].output).toBe('x'.repeat(outputLimit-4)+'tail')
 expect(runtimes[1].jobs).toEqual([])
 expect(facts.session('s')?.jobs).toBeUndefined()
})

test('Foreground jobs flow across the gateway boundary only for the selected ACP session',async()=>{
 const env:NodeJS.ProcessEnv={}
 let refresh=0
 const receiver=foregroundJobs(env,()=>refresh++)
 try{
  receiver.select('s')
  const publish=jobPublisher(env.TERN_ORCH_JOB_SINK)!
  await publish('other',[job()])
  expect(receiver.jobs()).toEqual([])
  await publish('s',[job()])
  expect(refresh).toBe(1)
  expect(receiver.jobs()).toEqual([job()])
  receiver.select('new')
  expect(receiver.jobs()).toEqual([])
 }finally{await receiver.close()}
})

test('Jobs strip requires jobs and dock, withdraws when empty and the viewer freezes only its log',()=>{
 let jobs=[job()]
 const {p,ops,act,actions}=setup([],{jobs:()=>jobs})
 const features=(...features:string[])=>p.input(event({ev:'features',features}))
 features('jobs')
 expect(ops()).toEqual([])
 features('dock','jobs')
 const strip=ops().find(op=>op[1]==='orch.hud.jobs')![4]
 expect(strip.p.role).toBe('omp.hud.jobs')
 act(strip.c[0].p.actions.click)
 const viewer=JSON.stringify(ops())
 for(const part of ['omp.overlay.jobs','omp.jobs.bar','omp.jobs.tabs','omp.jobs.detail','bun test','first','omp.jobs.cwd'])expect(viewer).toContain(part)
 expect(viewer).not.toContain('Cancel job')
 act('orch.jobs.cancel='+strip.c[0].p.ref)
 expect(actions).toEqual([])
 act('orch.jobs.follow')
 ops()
 jobs=[job({output:'last',status:'done',exitCode:0,endedAt:200})]
 p.workersUpdated()
 const settled=ops()
 expect(settled).toContainEqual(['del','orch.hud.jobs'])
 expect(JSON.stringify(settled)).toContain('exit 0')
 expect(JSON.stringify(settled)).not.toContain('last')
 act('orch.jobs.follow')
 expect(JSON.stringify(ops())).toContain('last')
 jobs=[job()]
 p.workersUpdated()
 ops()
 features('dock')
 expect(ops()).toContainEqual(['del','orch.hud.jobs'])
})

test('unknown remote jobs stay in Jobs and Tape without a running or stopped timer',()=>{
 for(const endedAt of [undefined,200]){
  const remote=job({kind:'remote',id:'rj_'+'a'.repeat(32),label:'Remote build',status:'paused',endedAt})
  const native=job({status:'paused'})
  const jobs=[remote,native]
  const [entry,queued]=fleetJobs([],jobs)
  const {p,ops,act}=setup([],{jobs:()=>jobs})
  p.input(event({ev:'features',features:['dock','jobs']}))
  const strip=ops().find(op=>op[0]==='add'&&op[1]==='orch.hud.jobs')![4]
  expect(strip.c.map((row:any)=>row.p.ref)).toEqual([queued.ref])
  act('tray.open='+entry.ref)
  const body=ops().find(op=>op[0]==='add'&&op[1]==='orch.overlay.jobs')![4].c[0]
  const tabs=body.c[0].c.find((n:any)=>n.p.role==='omp.jobs.tabs')
  expect(tabs.p.items.find((item:any)=>item.id===entry.ref)).toMatchObject({label:remote.label,badge:'Unknown'})
  const controls=body.c[1].c.find((n:any)=>n.p.role==='omp.jobs.controls')
  expect(controls.c.find((n:any)=>n.p.role==='omp.jobs.status').p.text).toBe('Unknown')
  expect(controls.c.some((n:any)=>n.k==='elapsed')).toBe(false)
  const lanes=tapeNode([],[entry,queued]).c[0].c
  expect(lanes[0].p).toMatchObject({ref:entry.ref,status:'unknown',actions:{click:'tray.open='+entry.ref}})
  expect(lanes[0].p.meta).toContain('Unknown')
  expect(lanes[0].c).toEqual([])
  expect(lanes[1].c[0].p.state).toBe('run')
 }
})

test('Only an active, specifically cancellable job with a handler can be cancelled',()=>{
 const cancelled:string[]=[]
 let readOnly=false
 const second=job({id:'second',label:'cargo test',command:'cargo test',output:'second output',cancellable:true})
 const {ops,act,p}=setup([],{jobs:()=>[job({cancellable:true}),second],cancelJob:j=>{cancelled.push(j.id)},readOnly:()=>readOnly})
 act('tray.open=terminal')
 const view=JSON.stringify(ops())
 expect(view).toContain('Cancel job')
 const overlay=ops()
 expect(overlay).toEqual([])
 const secondRef=fleetJobs([],[job({cancellable:true}),second])[1].ref
 p.input(event({ev:'select',id:'orch.jobs.tabs',item:secondRef}))
 expect(JSON.stringify(ops())).toContain('second output')
 p.input(event({ev:'action',id:'orch.jobs.tabs',act:'close-tab',value:secondRef}))
 const cancel=view.match(/orch.jobs.cancel=job-[\w-]+/)![0]
 act(cancel)
 readOnly=true
 p.workersUpdated()
 act(cancel)
 p.input(event({ev:'action',id:'orch.jobs.tabs',act:'close-tab',value:secondRef}))
 expect(cancelled).toEqual(['second'])
})

test('Addressed drafts stay on Main until accepted and receipts distinguish queued and steered',async()=>{
 for(const delivery of ['queued','steered']){
  const pending=Promise.withResolvers<any>(),sent:unknown[][]=[]
  const {p,act,ops,workers}=setup([worker()],{sendWorker:(...args)=>{sent.push(args);return pending.promise}})
  act('agent.steer=w_123')
  const bar=JSON.stringify(ops())
  expect(bar).toContain('omp.composer.to')
  expect(bar).toContain('Compile')
  expect(bar).not.toContain('orch.worker.composer')
  p.input(event({ev:'edit',id:'orch.to.input.w_123',from:0,to:0,cursor:5,text:'focus'}))
  act('orch.to.send=w_123')
  act('orch.to.send=w_123')
  expect(sent).toEqual([['w_123','focus','steer']])
  expect(JSON.stringify(ops())).not.toContain('omp.fleet.sent')
  pending.resolve({worker_id:workers[0].id,delivery})
  await Bun.sleep(0)
  const result=ops()
  expect(result).toContainEqual(['del','orch.to'])
  expect(JSON.stringify(result)).toContain('omp.fleet.sent')
  expect(JSON.stringify(result)).toContain(delivery)
  act('tray.open=w_123')
  expect(JSON.stringify(ops())).toContain('orch.worker.input.w_123')
 }
})

test('Running fleet text steers regardless of provider and clears on boundary or interrupt outcomes',async()=>{
 for(const [agent,status,delivery,mode] of [
  ['copilot','running','waiting_for_tool','steer'],
  ['devin','running','interrupted','steer'],
  ['codex','done','queued','queue'],
 ] as const){
  const sent:unknown[][]=[]
  const {p,act,ops}=setup([{...worker('w_123',status),agent}],{sendWorker:(...args)=>{sent.push(args);return Promise.resolve({worker_id:'w_123',delivery})}})
  act('agent.steer=w_123')
  p.input(event({ev:'edit',id:'orch.to.input.w_123',from:0,to:0,cursor:5,text:'focus'}))
  act('orch.to.send=w_123')
  await Bun.sleep(0)
  expect(sent).toEqual([['w_123','focus',mode]])
  const result=ops()
  expect(result).toContainEqual(['del','orch.to'])
  expect(JSON.stringify(result)).toContain('omp.fleet.sent')
  expect(JSON.stringify(result)).toContain(delivery)
 }
})

test('Addressing clears on session reset, removal, read-only transition and manual Clear, ignoring late acceptance',async()=>{
 for(const reason of ['session','worker','readOnly','clear','ownership']){
  let readOnly=false
  const pending=Promise.withResolvers<any>()
  const {p,ops,act,workers}=setup([worker()],{readOnly:()=>readOnly,sendWorker:()=>pending.promise})
  act('agent.steer=w_123')
  p.input(Buffer.from('message\r'))
  ops()
  if(reason==='session'||reason==='ownership')p.resetSession(reason==='session')
  if(reason==='worker')workers.pop()
  if(reason==='readOnly')readOnly=true
  if(reason==='clear')act('composer.to.clear','orch.to.clear')
  p.workersUpdated()
  expect(ops()).toContainEqual(['del','orch.to'])
  pending.resolve({worker_id:'w_123',delivery:'queued'})
  await Bun.sleep(0)
  expect(JSON.stringify(ops())).not.toContain('omp.fleet.sent')
 }
})

test('Address rejection keeps the draft and never emits a delivery receipt',async()=>{
 const {act,p,ops}=setup([worker()],{sendWorker:async()=>({error:'unknown worker'})})
 act('agent.steer=w_123')
 p.input(Buffer.from('draft\r'))
 await Bun.sleep(0)
 const output=JSON.stringify(ops())
 expect(output).toContain('draft')
 expect(output).toContain('Delivery unconfirmed')
 expect(output).not.toContain('omp.fleet.sent')
})

test('Tray shows oldest failures, newest live workers and pending questions before newest-first Done actions',()=>{
 const tray=trayNode([
  {...worker('later','failed'),createdAt:6},{...worker('old'),createdAt:3},
  {...worker('new','queued'),createdAt:4},{...worker('first','failed'),createdAt:2},
  {...worker('stop','stopped'),waiting:true},{...worker('answer','done'),waiting:true},
  {...worker('a','done'),createdAt:1},{...worker('c','done'),createdAt:3},{...worker('b','stopped'),createdAt:2}
 ],doneRef)
 expect(tray.c.slice(0,-1).map(c=>c.id)).toEqual(['first','later','new','old','answer','stop',doneRef].map(id=>'orch.tray.'+id))
 expect(tray.c.at(-2).p).toMatchObject({item:'done',count:3})
 const list=tray.c.at(-1).c[1]
 expect(list.p.role).toBe('omp.tray.done')
 expect(list.c.map((c:any)=>c.p.actions.click)).toEqual(['tray.open=c','tray.open=b','tray.open=a'])
})

test('A question, failure, live worker or active native tray groups even one finished worker',()=>{
 const finished=worker('finished','stopped')
 for(const active of [{...worker('ask','done'),waiting:true},worker('bad','failed'),worker('queued','queued'),worker('live')]){
  const group=doneGroup([finished,active],null)
  expect(group.individual).toEqual([active])
  expect(group.card?.c[0].c[0].p.text).toBe('1 done')
  expect(group.detail).toBeUndefined()
 }
 expect(doneGroup([finished],null,0).card?.c[0].c[0].p.text).toBe('1 done')
})

test('Quiet cards use the newest available slots before grouping earlier done and stopped workers',()=>{
 const workers=Array.from({length:49},(_,i)=>({...worker('w'+i,i===48?'stopped':'done'),createdAt:i,name:'Task '+i})).reverse()
 const atLimit=doneGroup(workers.slice(0,48),doneRef)
 expect(atLimit.individual).toHaveLength(48)
 expect(atLimit.card).toBeUndefined()
 expect(atLimit.detail).toBeUndefined()
 const over=doneGroup(workers,doneRef)
 expect(over.card?.c[0].c[0].p.text).toBe('1 more done')
 expect(over.detail?.c[1].c[0].p.ref).toBe('w0')
 const shared=doneGroup(workers,null,2)
 expect(shared.individual.map(w=>w.id)).toEqual(['w47','w48'])
 expect(shared.card?.c[1].p.text).toBe('Task 46, Task 45, Task 44 +44')
})

test('Provider cards share quiet slots and the newest 50 Done rows with workers',()=>{
 const workers=Array.from({length:50},(_,i)=>({...worker('w'+i,'done'),createdAt:i}))
 const providers=['First','Last'].map(name=>({id:'orch.acp.'+name,name,status:'stopped' as const,createdAt:48.5,summary:'Finished',model:'Example'}))
 const quiet=doneGroup(workers,null,2,providers)
 expect(quiet.individual.map(w=>w.id)).toEqual(['w49'])
 expect(quiet.groupedProviders).toEqual(new Set(['orch.acp.First']))
 const mixed=doneGroup([worker(),...workers],doneRef,48,providers)
 const rows=mixed.detail!.c[1].c
 expect(rows.slice(0,4).map((r:any)=>r.p.ref)).toEqual(['w49','orch.acp.Last','orch.acp.First','w48'])
 expect(rows[2].c.slice(2).map((n:any)=>n.p.text)).toEqual(['Finished','Example'])
 expect(rows[2].p.actions.click).toBe('tray.open=orch.acp.First')
 expect(rows[49].p.actions.click).toBe('tray.open=w2')
 expect(rows[50].p.text).toBe('+2 earlier')
})

test('Done page keeps older rows beyond the peek limit and exposes a dock exit',()=>{
 const finished=Array.from({length:51},(_,i)=>({...worker('w'+i,'done'),createdAt:i,name:'Task '+i}))
 const {settled}=doneGroup([worker(),...finished],null)
 const ops=donePageOps('page',settled.map(w=>({label:w.name})))
 const list=ops[0][4].c[0]
 expect(list.k).toBe('list')
 expect(list.p.selected).toBe(list.c[0].id)
 expect(list.c[0].p.label).toBe('Task 50')
 expect(list.c[50].p.label).toBe('Task 0')
 expect(ops[1][4].c[0].p).toMatchObject({composerPart:'exit',actions:{click:'orch.done.close'}})
})

test('Retry requires confirmation and current dispatch, receipts and Tape respect read-only',async()=>{
 const w={...worker('w_123','failed'),retryDispatchId:'d'}
 let readOnly=false
 const attempts:string[]=[]
 const {act,child,ops,p}=setup([w],{readOnly:()=>readOnly,retryWorker:async(id,d)=>{attempts.push(id+d);return true}})
 const wake=child([['add','wake','main',null,{id:'wake',k:'col',p:{role:'omp.user'},c:[
  {id:'wake.body',k:'text',p:{text:'Worker w_123 failed: Build failed. Use read_worker("w_123") for details.'}}
 ]}]],2)
 expect(JSON.stringify(wake)).toContain('omp.fleet.receipt')
 expect(JSON.stringify(wake)).toContain('tray.retry=w_123')
 expect(workerActions('r',worker(),false).map(a=>a.p!.text)).toEqual(['Open','Stop'])
 expect(workerActions('r',w,true).map(a=>a.p!.text)).toEqual(['Open'])
 expect(JSON.stringify(tapeNode([w]))).toContain('tray.retry=w_123')
 act('tray.retry=w_123')
 expect(attempts).toEqual([])
 act('orch.retry.confirm=w_123')
 act('orch.retry.confirm=w_123')
 await Bun.sleep(0)
 expect(attempts).toEqual(['w_123d'])
 ops()
 readOnly=true
 p.workersUpdated()
 act('tray.retry=w_123')
 act('orch.retry.confirm=w_123')
 expect(attempts).toHaveLength(1)
 readOnly=false
 w.retryDispatchId=''
 act('tray.retry=w_123')
 expect(JSON.stringify(ops())).toContain('Retry unavailable')
})

test('Broker retry is controller scoped and replays the latest immutable task exactly once',async()=>{
 const dataDir=mkdtempSync(join(tmpdir(),'fleet-retry-'))
 let broker:Broker|undefined
 try{
  const tasks:string[]=[]
  broker=new Broker({dataDir,runtimeFactory:()=>({async start(d){tasks.push(d.task)},async stop(){}})})
  const b=await broker.start()
  const attach=(pane:string)=>b.attachCoordinator({pane,connection:pane,provider:'codex',sessionId:'s',cwd:dataDir,windowKey:'win'})
  const controller=attach('first'),viewer=attach('second')
  const {worker_id,dispatch_id}=await b.delegate({task:'Build once',cwd:dataDir},controller)
  b.reportDone(worker_id,dispatch_id,{outcome:'failed',subject:'Failed',summary:'Error'})
  await Bun.sleep(0)
  expect(b.traySnapshot('first',controller.id)[0].retryDispatchId).toBe(dispatch_id)
  const retry=(binding:typeof viewer,dispatch=dispatch_id)=>fetch(b.url+'/api/workers/'+worker_id+'/retry',{
   method:'POST',headers:{authorization:'Bearer '+b.token,'x-tern-pane':binding.pane,'x-tern-connection':binding.connection!,'x-tern-generation':String(binding.generation)},
   body:JSON.stringify({dispatch_id:dispatch})
  })
  expect((await retry(viewer)).status).toBe(403)
  expect((await retry(controller,'stale')).status).toBe(409)
  const results=await Promise.all([retry(controller),retry(controller)])
  const data=await Promise.all(results.map(r=>r.json() as Promise<any>))
  expect(data.filter(r=>r.idempotent_replay)).toHaveLength(1)
  expect(data[0].dispatch_id).toBe(data[1].dispatch_id)
  expect(tasks).toEqual(['Build once','Build once'])
 }finally{try{await broker?.stop()}finally{rmSync(dataDir,{recursive:true,force:true})}}
})

test('Worker defaults respect the controller generation, advertised choices, explicit routing and reset',async()=>{
 const dataDir=mkdtempSync(join(tmpdir(),'fleet-defaults-'))
 let broker:Broker|undefined
 try{
  const settingsPath=join(dataDir,'settings.json')
  writeFileSync(settingsPath,JSON.stringify({agents:{custom:[{id:'build-agent',command:process.execPath}]}}))
  broker=new Broker({dataDir,settingsPath,runtimeFactory:()=>({async start(){},async stop(){}})})
  const b=await broker.start()
  const owner=b.attachCoordinator({pane:'pane',connection:'conn',provider:'codex',sessionId:'s',cwd:dataDir,windowKey:'win'})
  b.catalog({agentId:'build-agent',models:[{id:'small',name:'Small'}],efforts:['medium'],modes:[],capabilities:{},updatedAt:1})
  const defaults={agent:'build-agent',model:'small',effort:'medium'}
  const set=(selection:object,generation=owner.generation)=>fetch(b.url+'/api/worker-defaults',{
   method:'POST',headers:{authorization:'Bearer '+b.hostToken,'x-tern-widget':'1','x-tern-pane':'pane','x-tern-generation':String(generation)},
   body:JSON.stringify({pane:'pane',window_key:'win',...selection})
  })
  expect((await set(defaults,owner.generation+1)).status).toBe(409)
  expect((await set({...defaults,model:'unavailable'})).status).toBe(400)
  expect((await set({...defaults,effort:'unknown'})).status).toBe(400)
  expect((await set(defaults)).ok).toBe(true)
  const run=async(agent?:string)=>b.store.worker((await b.delegate({agent,task:'Build',cwd:dataDir},owner)).worker_id)!
  expect(await run()).toMatchObject(defaults)
  expect((await run('codex')).agent).toBe('codex')
  expect((await set({})).ok).toBe(true)
  expect((await run()).agent).toBe('codex')
 }finally{try{await broker?.stop()}finally{rmSync(dataDir,{recursive:true,force:true})}}
})

test('Switching recipients isolates drafts and native tray actions with item and value use the worker id',()=>{
 const {p,ops}=setup([worker(),worker('w_456')],{sendWorker:()=>{throw new Error('unexpected send')}})
 const address=(value:string)=>p.input(event({ev:'action',id:'orch.tray',act:'agent.steer',item:'agent',value}))
 address('w_123')
 p.input(Buffer.from('private draft'))
 ops()
 address('w_456')
 const switched=ops()
 expect(switched).toContainEqual(['focus','orch.to.input.w_456'])
 expect(JSON.stringify(switched)).not.toContain('private draft')
 p.input(event({ev:'action',id:'orch.tray',act:'tray.open',item:'agent',value:'w_456'}))
 const opened=ops()
 expect(opened).toContainEqual(['del','orch.to'])
 expect(JSON.stringify(opened)).toContain('orch.worker.input.w_456')
})

test('Jobs strip uses Tern native tree roles and anchors directly after omp.hud.activity',()=>{
 const jobs=[
  job({id:'j1',label:'Building UE Extended x64 Release',output:''}),
  job({id:'j2',label:'Queued lint',status:'paused',output:'waiting'}),
  job({id:'j3',label:'Index',output:'ok'}),
  job({id:'j4',label:'Extra',output:''}),
 ]
 const {p,ops,child}=setup([],{jobs:()=>jobs})
 child([
  ['add','dock.activity','dock','dock.composer',{id:'dock.activity',k:'row',p:{role:'omp.hud.activity'}}],
  ['add','dock.queue','dock','dock.composer',{id:'dock.queue',k:'col',p:{role:'omp.queue'}}],
 ],2)
 ops()
 p.input(event({ev:'features',features:['dock','jobs']}))
 const add=ops().find(op=>op[0]==='add'&&op[1]==='orch.hud.jobs')!
 expect(add[3]).toBe('dock.queue')
 const strip=add[4]
 expect(strip.c).toHaveLength(4)
 expect(strip.c[0].c.map((n:any)=>n.p.role)).toEqual(['omp.hud.job.hook','omp.hud.job.dot','omp.hud.job.name','omp.hud.job.time'])
 expect(strip.c[1].c.map((n:any)=>n.p.role)).toEqual(['omp.hud.job.hook','omp.hud.job.dot.queued','omp.hud.job.name','omp.hud.job.tail','omp.hud.job.time'])
 expect(strip.c[3].p.role).toBe('omp.hud.job.more')
 expect(strip.c[3].c[0].p.role).toBe('omp.hud.job.hook')
 expect(strip.c[3].c[1].p.text).toBe('+1 more')
 expect(JSON.stringify(strip)).not.toContain('"Open"')
 const sub={...worker('w_sub','running'),jobs:[job({id:'sub-j1',label:'Worker shell'})]}
 const subOnly=setup([sub])
 subOnly.p.input(event({ev:'features',features:['dock','jobs']}))
 expect(subOnly.ops().some(op=>op[1]==='orch.hud.jobs')).toBe(false)
})

test('Quiet cards and Done peek use activity for legacy snapshots and preserve ties and zero creation times',()=>{
 const settled=Array.from({length:51},(_,i)=>({...worker('w'+i,'done'),activityAt:Math.min(i,49)}))
 settled.push({...worker('epoch','done'),createdAt:0,activityAt:100})
 const quiet=doneGroup(settled,null)
 expect(quiet.individual.map(w=>w.id)).toEqual(settled.slice(3,-1).map(w=>w.id))
 const rows=doneGroup([worker(),...settled],doneRef).detail!.c[1].c
 expect(rows.slice(0,-1).map((n:any)=>n.p.ref)).toEqual(['w49','w50',...Array.from({length:48},(_,i)=>'w'+(48-i))])
 expect(rows.at(-1).p).toEqual({role:'omp.tray.done.more',text:'+2 earlier'})
})
