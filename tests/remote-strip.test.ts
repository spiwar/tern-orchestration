import {expect,test} from 'bun:test'
import type {BackgroundJob} from '../src/background-jobs'
import {fleetJobs,tapeNode} from '../src/fleet-chrome'
import {fleetMentions} from '../src/fleet-mentions'
import {TraySession} from '../src/tray-session'
import {TspProxy,apc,createTrayBridge,type TspEvents} from '../src/tsp-proxy'
import type {CoordinatorBinding} from '../src/types'

const job=(patch:Partial<BackgroundJob>={}):BackgroundJob=>({
 id:'bg_1',sessionId:'s_1',kind:'terminal',label:'Tests',command:'bun test',cwd:process.cwd(),
 startedAt:100,output:'',status:'running',cancellable:false,...patch,
})
const rj=(n:string)=>'rj_'+n.repeat(32)
const osc=(data:object)=>Buffer.from('\x1b]877;tsp;e;'+JSON.stringify(data)+'\x1b\\')
const frameOps=(raw:string)=>{
 const out:any[]=[]
 for(const match of raw.matchAll(/\x1b_tsp;f;([^\x1b]+)\x1b\\/g))out.push(...JSON.parse(match[1]).ops)
 return out
}
function setup(extra:Partial<TspEvents>={}){
 const frames:any[][]=[]
 const p=new TspProxy({workers:()=>[],action(){},...extra},frame=>{
  if(frame.startsWith('\x1b_tsp;f;'))frames.push(frameOps(frame))
 })
 const ops=()=>frames.splice(0).flatMap(batch=>batch)
 const act=(act:string,id='orch.tray')=>p.input(osc({ev:'action',id,act}))
 const features=(...features:string[])=>p.input(osc({ev:'features',features}))
 const raw=Buffer.from(p.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[
  ['add','dock.composer','dock',null,{id:'dock.composer',k:'col',c:[{id:'dock.composer.line'},{id:'dock.composer.bar'}]}],
 ]})))).toString()
 frames.push(frameOps(raw))
 return {p,ops,act,features}
}

test('remote jobs are addressable by proc://rj_ ids and fall back to the id when labels collide or are unsafe',()=>{
 const id=rj('a')
 const remote=job({id,sessionId:'coord',kind:'remote',label:'Remote build · win-box',output:'',cancellable:true})
 const fleet=fleetJobs([],[remote])
 const ref=fleet[0].ref
 expect(fleetMentions(`proc://${id} and proc://${ref}`,[],fleet)).toEqual({
  text:'Remote build · win-box and Remote build · win-box',
  marks:[{t:'Remote build · win-box',href:`job://${ref}`,status:'running'}],
 })
 const unsafe=job({id,sessionId:'coord',kind:'remote',label:'**Remote**',output:'',cancellable:true})
 const unsafeFleet=fleetJobs([],[unsafe])
 expect(fleetMentions(`proc://${id}`,[],unsafeFleet)).toEqual({
  text:`proc://${id}`,
  marks:[{t:`proc://${id}`,href:`job://${unsafeFleet[0].ref}`,status:'running'}],
 })
 const native=job({id,sessionId:'s',kind:'terminal',label:'Native',status:'running'})
 const mixed=fleetJobs([],[native,remote])
 expect(fleetMentions(`proc://${id}`,[],mixed)).toBeUndefined()
 const remoteRef=mixed.find(entry=>entry.kind==='remote')!.ref
 expect(fleetMentions(`proc://${remoteRef}`,[],mixed)?.marks).toEqual([{t:'Remote build · win-box',href:`job://${remoteRef}`,status:'running'}])
})

test('remote jobs show host, progress and output, and cancellation is scoped, guarded and visibly rejected',async()=>{
 const id=rj('1')
 const remote=job({id,sessionId:'coord',kind:'remote',label:'Remote build · win-box',command:'bun test',cwd:'C:\\remote',output:'[2/4] building',status:'running',cancellable:true})
 let jobs=[remote],readOnly=false
 const cancelled:string[]=[]
 const pending=Promise.withResolvers<{ok:boolean;error?:string}|void>()
 const {p,ops,act,features}=setup({
  jobs:()=>jobs,readOnly:()=>readOnly,canCancelJob:entry=>entry.kind==='remote',
  cancelJob:entry=>{cancelled.push(entry.id);return pending.promise},
 })
 features('dock','jobs')
 const strip=ops().find(op=>op[1]==='orch.hud.jobs')![4]
 expect(strip.p.role).toBe('omp.hud.jobs')
 const row=strip.c[0]
 expect(JSON.stringify(row)).toContain('Remote build · win-box')
 expect(row.c.find((node:any)=>node.p.role==='omp.hud.job.tail').p.text).toBe('2/4 · 50% · building')
 const ref=row.p.ref
 act('tray.open='+ref)
 const overlay=JSON.stringify(ops())
 expect(overlay).toContain('Remote build · win-box')
 expect(overlay).toContain('bun test')
 expect(overlay).toContain('Cancel job')
 const cancel=overlay.match(/orch\.jobs\.cancel=job-[\w-]+/)![0]
 act(cancel)
 expect(cancelled).toEqual([id])
 expect(JSON.stringify(ops())).toContain('Cancelling…')
 pending.resolve({ok:false,error:'Remote approval denied'})
 await pending.promise
 expect(JSON.stringify(ops())).toContain('Remote approval denied')
 act('orch.jobs.cancel='+id)
 expect(cancelled).toEqual([id])
 jobs=[{...remote,status:'done',endedAt:200,cancellable:false,output:'done'}]
 p.workersUpdated()
 ops()
 act(cancel)
 expect(cancelled).toEqual([id])
 jobs=[job({id:'native',kind:'terminal',label:'Native build',cancellable:true})]
 p.workersUpdated()
 ops()
 act('tray.open='+fleetJobs([],jobs)[0].ref)
 expect(JSON.stringify(ops())).not.toContain('Cancel job')
 jobs=[]
 readOnly=true
 p.workersUpdated()
 ops()
 jobs=[{...remote,id:rj('2'),label:'Remote build 2 · win-box'}]
 p.workersUpdated()
 ops()
 act('tray.open='+fleetJobs([],jobs)[0].ref)
 expect(JSON.stringify(ops())).not.toContain('Cancel job')
})

test('pending remote commands stay cancellable in history without a running strip or timer',()=>{
 const id=rj('5')
 const remote=job({id,kind:'remote',status:'paused',cancellable:true})
 let jobs:BackgroundJob[]=[]
 const cancelled:string[]=[]
 const {p,ops,act,features}=setup({jobs:()=>jobs,cancelJob:j=>{cancelled.push(j.id)}})
 const bridge=createTrayBridge({
  pane:'pane',sourceAgent:'codex',proxy:()=>p,onWorkers(){},onRemoteJobs:next=>{jobs=next},
  request:()=>undefined,isReadOnly:()=>false,
 })
 features('dock','jobs')
 const ref=fleetJobs([],[remote])[0].ref
 for(const [remoteStage,label] of [['connecting','Connecting'],['awaiting_approval','Awaiting approval'],['dispatching','Dispatching']] as const){
  bridge.event({type:remoteStage==='connecting'?'snapshot':'update',workers:[],remoteJobs:[{...remote,remoteStage}]})
  expect(ops().some(op=>op[1]==='orch.hud.jobs')).toBe(false)
  const fleet=fleetJobs([],jobs)
  expect(fleetMentions('proc://'+id,[],fleet)?.marks).toEqual([{t:remote.label,href:'job://'+ref,status:remoteStage}])
  const lane=tapeNode([],fleet).c[0].c[0]
  expect(lane.p).toMatchObject({ref,status:remoteStage,meta:expect.stringContaining(label)})
  expect(lane.c).toEqual([])
  act('tray.open='+ref)
  const body=ops().find(op=>op[0]==='add'&&op[1]==='orch.overlay.jobs')![4].c[0]
  expect(body.c[0].c.find((n:any)=>n.k==='tabs').p.items[0].badge).toBe(label)
  const controls=body.c[1].c.find((n:any)=>n.p.role==='omp.jobs.controls').c
  expect(controls.find((n:any)=>n.p.role==='omp.jobs.status').p.text).toBe(label)
  expect(controls.some((n:any)=>n.k==='elapsed')).toBe(false)
  if(remoteStage==='awaiting_approval'){
   act(controls.find((n:any)=>n.p.text==='Cancel job').p.actions.click)
   expect(cancelled).toEqual([id])
  }
  if(remoteStage!=='dispatching')act('orch.jobs.close')
 }
 bridge.event({type:'update',remoteJobs:[]})
 expect(ops()).toContainEqual(['del','orch.overlay.jobs'])
 act('orch.jobs.cancel='+ref)
 expect(cancelled).toEqual([id])
})

test('settled remote tool cards show the pending command stage rather than tool completion',()=>{
 const {p,ops}=setup()
 let sequence=1
 for(const [stage,label] of [['connecting','connecting'],['awaiting_approval','awaiting approval'],['dispatching','dispatching']]){
  const tool=stage==='connecting'?'remote_exec':'remote_job'
  const name='mcp__tern-orchestration__'+tool
  const target=JSON.stringify(tool==='remote_exec'?{host:'box',argv:['build'],background:true}:{job_id:rj('6'),action:'status'})
  const node={id:stage,k:'tool',p:{name,role:'omp.tool.'+name,title:'tern-orchestration/'+tool,status:'done',frame:'card',target,targetKind:'text',collapsible:true,collapsed:true},
   c:[{id:stage+'.result',k:'json',p:{value:{host:'box',job_id:rj('6'),state:stage}}}]}
  const raw=Buffer.from(p.output(Buffer.from(apc('f',{sf:'acp',s:++sequence,ops:[['add',stage,'main',null,node]]})))).toString()
  const row=[...frameOps(raw),...ops()].find(op=>op[1]==='orch.row.'+stage&&op[0]==='add')![4]
  const right=row.c[0].c.find((n:any)=>n.p.role==='orch.right')
  expect(right.c.find((n:any)=>n.k==='badge').p.text).toBe(label)
 }
})

test('failed, cancelled and timed-out remote jobs withdraw the active strip',()=>{
 const running=['Build','Deploy','Check'].map((label,i)=>job({id:rj(String(i)),kind:'remote',label}))
 let jobs=running
 const {p,ops,features}=setup({jobs:()=>jobs})
 features('dock','jobs')
 const strip=ops().find(op=>op[0]==='add'&&op[1]==='orch.hud.jobs')![4]
 expect(strip.c.map((row:any)=>row.p.ref)).toEqual(fleetJobs([],running).map(j=>j.ref))
 jobs=[
  {...running[0],status:'failed',exitCode:1,endedAt:200},
  {...running[1],status:'stopped',endedAt:210},
  {...running[2],status:'failed',output:'Timed out',endedAt:220},
 ]
 p.workersUpdated()
 expect(ops()).toContainEqual(['del',strip.id])
})

test('tray snapshots and updates replace remote jobs on ACP and omp without disturbing native jobs',()=>{
 for(const sourceAgent of ['codex','omp'] as const){
  const id=rj('3')
  const remote=job({id,sessionId:'coord',kind:'remote',label:'Remote deploy · box',command:'deploy',output:'50%',status:'running',cancellable:true})
  const transfer=job({id:'rt_'+'b'.repeat(32),sessionId:'coord',kind:'remote',label:'box: /tmp/out',command:'transfer',output:'10/20 bytes',status:'running',cancellable:false})
  const native=job({id:'t1',sessionId:'s',kind:'terminal',label:'Native task',output:'x',status:'paused'})
  let remoteJobs:BackgroundJob[]=[]
  const frames:any[][]=[]
  const take=(raw:string)=>{frames.push(frameOps(raw))}
  const p=new TspProxy({workers:()=>[],jobs:()=>[...(sourceAgent==='codex'?[native]:[]),...remoteJobs],action(){}},take,undefined,sourceAgent)
  const bridge=createTrayBridge({
   pane:'pane',sourceAgent,proxy:()=>p,onWorkers(){},onRemoteJobs:next=>{remoteJobs=next},
   request:()=>undefined,isReadOnly:()=>false,
  })
  const ops=()=>frames.splice(0).flatMap(batch=>batch)
  if(sourceAgent==='omp'){
   take(Buffer.from(p.output(Buffer.from(apc('o',{id:'s:9',mode:'inline',title:'omp',role:'omp.session'})))).toString())
   take(Buffer.from(p.output(Buffer.from(apc('f',{sf:'s:9',s:1,ops:[
    ['add','main','s:9',null,{id:'main',k:'col'}],
    ['add','dock','s:9',null,{id:'dock',k:'col'}],
    ['add','dock/composer','dock',null,{id:'dock/composer',k:'col',c:[
     {id:'dock/composer/editor',k:'col',p:{role:'omp.editor'},c:[
      {id:'dock/composer/line',k:'row',p:{role:'omp.composer.line'},c:[{id:'dock/composer/line/input',k:'editor',p:{sendable:false}}]},
      {id:'dock/composer/bar',k:'row',p:{role:'omp.composer.bar'}},
     ]},
    ]}],
    ['add','dock/tray','dock','dock/composer',{id:'dock/tray',k:'col',p:{role:'omp.tray',hidden:true}}],
   ]})))).toString())
  }else{
   take(Buffer.from(p.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[
    ['add','dock.jobs','dock',null,{id:'dock.jobs',k:'col',p:{role:'omp.hud.jobs'},c:[{id:'dock.jobs.shell',k:'row',p:{role:'omp.hud.job'}}]}],
    ['add','dock.composer','dock',null,{id:'dock.composer',k:'col',c:[{id:'dock.composer.line'},{id:'dock.composer.bar'}]}],
   ]})))).toString())
  }
  p.input(osc(sourceAgent==='omp'?{sf:'s:9',ev:'features',features:['dock','jobs']}:{ev:'features',features:['dock','jobs']}))
  bridge.event({type:'snapshot',workers:[],remoteJobs:[remote,transfer]})
  const initial=ops()
  const merged=sourceAgent==='codex'
  const rows=merged?initial.filter(op=>op[0]==='add'&&op[2]==='dock.jobs').map(op=>op[4])
   :initial.find(op=>op[0]==='add'&&op[1]==='orch.hud.jobs')![4].c
  const [deploy,upload,queued]=fleetJobs([],[remote,transfer,native]).map(j=>rows.find((row:any)=>row.p.ref===j.ref))
  expect(JSON.stringify(deploy)).toContain(remote.label)
  expect(JSON.stringify(upload)).toContain(transfer.label)
  if(merged)expect(JSON.stringify(queued)).toContain(native.label)
  bridge.event({type:'update',remoteJobs:[{...remote,status:'paused',cancellable:false},transfer]})
  const unknown=ops()
  expect(unknown).toContainEqual(['del',deploy.id])
  expect(unknown).not.toContainEqual(['del',upload.id])
  bridge.event({type:'update',remoteJobs:[remote,transfer]})
  const resumed=ops()
  expect(resumed.find(op=>op[0]==='add'&&op[1]===deploy.id)?.[2]).toBe(merged?'dock.jobs':'orch.hud.jobs')
  bridge.event({type:'update',remoteJobs:[{...remote,status:'done',endedAt:200,cancellable:false,output:'done'}]})
  const settled=ops()
  if(merged){
   expect(settled).toContainEqual(['del',deploy.id])
   expect(settled).toContainEqual(['del',upload.id])
   const retained=['dock.jobs','dock.jobs.shell',queued.id]
   expect([...unknown,...resumed,...settled].filter(op=>op[0]==='del'&&retained.includes(op[1]))).toEqual([])
  }else expect(settled).toContainEqual(['del','orch.hud.jobs'])
  bridge.event({type:'snapshot',workers:[]})
  expect(remoteJobs).toEqual([])
 }
})

test('tray remote cancellation uses the current binding, rejects read-only sessions and surfaces broker errors',async()=>{
 const id=rj('4')
 let binding:CoordinatorBinding={id:'c1',pane:'pane',windowKey:'win',connection:'conn',provider:'omp',sessionId:'s',generation:3,readOnly:false}
 const calls:{headers:Record<string,string>;data:any}[]=[]
 let status=403,body:any={error:'Remote approval denied'}
 let stream!:ReadableStreamDefaultController<Uint8Array>
 const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  const url=new URL(req.url)
  if(url.pathname==='/api/coordinators/current')return Response.json(binding)
  if(url.pathname==='/api/coordinators/detach')return Response.json({ok:true})
  if(url.pathname==='/api/remote/remote_job'){
   calls.push({headers:Object.fromEntries(req.headers),data:await req.json()})
   return Response.json(body,{status})
  }
  if(url.pathname!=='/tray/stream')return new Response(null,{status:404})
  return new Response(new ReadableStream<Uint8Array>({start(controller){
   stream=controller
   controller.enqueue(new TextEncoder().encode(JSON.stringify({type:'snapshot',binding,workers:[]})+'\n'))
  }}))
 }})
 const ready=Promise.withResolvers<void>(),readonly=Promise.withResolvers<void>()
 let tray!:TraySession
 tray=new TraySession({pane:'pane',windowKey:'win',connection:'conn',provider:'omp'},async()=>({url:server.url.origin,token:'tok'}),()=>'.',()=>{},message=>{
  if(message.type==='snapshot')ready.resolve()
  if(message.type==='update')readonly.resolve()
 },()=>{},100)
 tray.start()
 try{
  await ready.promise
  expect(await tray.remoteJob('not-a-job')).toEqual({ok:false,error:'Invalid remote job'})
  expect(await tray.remoteJob(id)).toEqual({ok:false,error:'Remote approval denied'})
  expect(calls).toHaveLength(1)
  expect(calls[0].headers.authorization).toBe('Bearer tok')
  expect(calls[0].headers['x-tern-pane']).toBe('pane')
  expect(calls[0].headers['x-tern-connection']).toBe('conn')
  expect(calls[0].headers['x-tern-generation']).toBe('3')
  expect(calls[0].data).toEqual({action:'cancel',job_id:id})
  status=200
  body={job_id:id,host:'box',state:'cancelled'}
  expect(await tray.remoteJob(id)).toMatchObject({ok:true})
  binding={...binding,readOnly:true}
  stream.enqueue(new TextEncoder().encode(JSON.stringify({type:'update',binding,workers:[]})+'\n'))
  await readonly.promise
  expect(await tray.remoteJob(id)).toEqual({ok:false,error:'Read-only session'})
  expect(calls).toHaveLength(2)
 }finally{
  try{await tray.close(false)}finally{await server.stop(true)}
 }
})
