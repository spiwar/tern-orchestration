import {expect,test} from 'bun:test'
import type {BackgroundJob} from '../src/background-jobs'
import {fleetJobs} from '../src/fleet-chrome'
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

test('tray snapshots and updates replace remote jobs on ACP and omp without disturbing native jobs',()=>{
 for(const sourceAgent of ['codex','omp'] as const){
  const id=rj('3')
  const remote=job({id,sessionId:'coord',kind:'remote',label:'Remote deploy · box',command:'deploy',output:'50%',status:'running',cancellable:true})
  const transfer=job({id:'rt_'+'b'.repeat(32),sessionId:'coord',kind:'remote',label:'box: /tmp/out',command:'transfer',output:'10/20 bytes',status:'running',cancellable:false})
  const native=job({id:'t1',sessionId:'s',kind:'terminal',label:'Native task',output:'x',status:'running'})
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
    ['add','dock.composer','dock',null,{id:'dock.composer',k:'col',c:[{id:'dock.composer.line'},{id:'dock.composer.bar'}]}],
   ]})))).toString())
  }
  p.input(osc(sourceAgent==='omp'?{sf:'s:9',ev:'features',features:['dock','jobs']}:{ev:'features',features:['dock','jobs']}))
  bridge.event({type:'snapshot',workers:[],remoteJobs:[remote,transfer]})
  const initial=ops()
  expect(initial.some(op=>op[1]==='orch.hud.jobs')).toBe(true)
  const visible=JSON.stringify(initial)
  expect(visible).toContain('Remote deploy · box')
  expect(visible).toContain('box: /tmp/out')
  if(sourceAgent==='codex')expect(visible).toContain('Native task')
  bridge.event({type:'update',remoteJobs:[{...remote,status:'done',endedAt:200,cancellable:false,output:'done'}]})
  const settled=JSON.stringify(ops())
  expect(settled).not.toContain('Remote deploy · box')
  expect(settled).not.toContain('box: /tmp/out')
  bridge.event({type:'snapshot',workers:[]})
  expect(remoteJobs).toEqual([])
  expect(JSON.stringify(ops())).not.toContain('Remote deploy · box')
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
