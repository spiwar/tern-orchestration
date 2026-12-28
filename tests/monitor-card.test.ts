import {expect,spyOn,test} from 'bun:test'
import {MONITOR_CARD_ID,MONITOR_EDITOR_ID,isActiveMonitorDecision,latestMonitorDecision,monitorCardNode,pendingMonitorDecision,type MonitorCardNode} from '../src/monitor-card'
import {TraySession,type MonitorActionResult} from '../src/tray-session'
import {TspProxy,apc} from '../src/tsp-proxy'
import type {Decision,Snapshot} from '../src/monitor-types'
import type {CoordinatorBinding} from '../src/types'

function decision(overrides:Partial<Decision>={}):Decision{
 return {id:'d1',coordinatorId:'one',rule:'drift',message:'Latest advice',evidence:'tool Read src/app.ts',revision:1,generation:1,at:100,model:'rules',action:'pending',usage:{calls:1,tokens:200,cost:0.01,latencyMs:120},...overrides}
}
function snapshot(overrides:Partial<Snapshot>&{pendingCount?:number}={}):Snapshot{
 return {coordinatorId:'one',generation:1,pane:'1',provider:'omp',workers:[],state:'active',coverage:'native omp tool_call + ACP permission-only',config:{scope:'session',mode:'advise',cadence:'checkpoints',backend:'local',model:'rules'},usage:{calls:2,tokens:1240,cost:0.02,latencyMs:420},history:[decision()],...overrides}
}
function child(card:MonitorCardNode,role:string){
 return card.c?.find(node=>node.p?.role===role)
}
function clicks(card:MonitorCardNode,role:string){
 return child(card,role)?.c?.map(node=>node.p?.actions?.click)
}

test('monitor card expands the pending finding as plain text with compact summary and scoped actions',()=>{
 const older=decision({id:'d1',at:100,message:'Older advice'})
 const newer=decision({id:'d2',at:200,message:'Latest <iframe src="x"> advice',workerId:'w_1',dispatchId:'d_1',rule:'test-tampering'})
 const card=monitorCardNode(snapshot({history:[newer,older]}))
 expect(card.id).toBe(MONITOR_CARD_ID)
 expect(card.k).toBe('card')
 expect(card.p?.role).toBe('orch.monitor.card')
 expect(card.p?.head).toBe('Monitor · advise · Active · 2 pending')
 expect(card.p?.meta).toBe('rules · local · 2 calls · $0.02')
 expect(card.p?.collapsible).toBe(true)
 expect(card.p?.collapsed).toBe(false)
 expect(card.p?.hidden).toBe(false)
 expect(card.c?.[0]?.p?.role).toBe('orch.monitor.message')
 expect(child(card,'orch.monitor.message')?.k).toBe('text')
 expect(child(card,'orch.monitor.message')?.p?.text).toBe('Latest <iframe src="x"> advice')
 expect(child(card,'orch.monitor.coverage')?.p?.text).toBe('Coverage: native omp tool_call + ACP permission-only')
 expect(child(card,'orch.monitor.model')?.p?.text).toBe('Model: rules · local · checkpoints · session')
 expect(child(card,'orch.monitor.usage')?.p?.text).toBe('Usage: 2 calls · 1,240 tokens · $0.02 · 420ms')
 expect(child(card,'orch.monitor.rule')?.p?.text).toContain('test tampering')
 expect(child(card,'orch.monitor.rule')?.p?.text).toContain('w_1 · d_1')
 expect(child(card,'orch.monitor.evidence')?.p?.text).toBe('Evidence: tool Read src/app.ts')
 expect(clicks(card,'orch.monitor.actions')).toEqual(['monitor.edit='+encodeURIComponent('d2'),'monitor.dismiss='+encodeURIComponent('d2')])
 expect(clicks(card,'orch.monitor.controls')).toEqual(['monitor.pause','monitor.review'])
})

test('monitor card hides actions read-only or paused and disables review when paused',()=>{
 const readOnly=monitorCardNode(snapshot(),{readOnly:true})
 expect(readOnly.c?.some(node=>node.k==='button')).toBe(false)
 expect(child(readOnly,'orch.monitor.actions')).toBeUndefined()
 expect(child(readOnly,'orch.monitor.controls')).toBeUndefined()
 const paused=monitorCardNode(snapshot({state:'paused'}))
 expect(paused.p?.head).toBe('Monitor · advise · Paused')
 expect(paused.p?.tone).toBe('warning')
 expect(paused.p?.collapsed).toBe(true)
 expect(child(paused,'orch.monitor.actions')).toBeUndefined()
 expect(child(paused,'orch.monitor.message')?.p?.text).toBe('Latest advice')
 expect(clicks(paused,'orch.monitor.controls')).toEqual(['monitor.resume'])
 const expandedPaused=monitorCardNode(snapshot({state:'paused'}),{expanded:true})
 expect(clicks(expandedPaused,'orch.monitor.controls')).toEqual(['monitor.resume'])
})

test('monitor card edits in place without sending until the user submits',()=>{
 const card=monitorCardNode(snapshot(),{editing:'d1',draft:'Edited advice',cursor:6})
 const editor=card.c?.find(node=>node.id===MONITOR_EDITOR_ID)
 expect(editor).toMatchObject({k:'editor',p:{role:'orch.monitor.editor',text:'Edited advice',cursor:6,sendable:false}})
 expect(clicks(card,'orch.monitor.actions')).toEqual(['monitor.send','monitor.cancel'])
 expect(card.c?.some(node=>String(node.p?.actions?.click??'').startsWith('monitor.edit='))).toBe(false)
 const prefilled=monitorCardNode(snapshot(),{editing:'d1'})
 expect(prefilled.c?.find(node=>node.id===MONITOR_EDITOR_ID)?.p?.text).toBe('Latest advice')
 const sending=monitorCardNode(snapshot(),{editing:'d1',draft:'Edited advice',cursor:6,sending:true,error:'stale monitor generation'})
 expect(sending.c?.find(node=>node.id===MONITOR_EDITOR_ID)?.p).toMatchObject({text:'Edited advice',readonly:true})
 expect(clicks(sending,'orch.monitor.actions')).toEqual(['monitor.send'])
 expect(child(sending,'orch.monitor.actions')?.c?.[0]?.p?.text).toBe('Sending…')
 expect(child(sending,'orch.monitor.actionError')?.p?.text).toBe('stale monitor generation')
 expect(sending.p?.collapsed).toBe(false)
})

test('monitor card shows partial usage and real delivery receipts',()=>{
 const partial=monitorCardNode(snapshot({usage:{calls:2,tokens:1240,cost:0.02,latencyMs:420,costUnknown:true,tokensUnknown:true}}))
 expect(child(partial,'orch.monitor.usage')?.p?.text).toBe('Usage: 2 calls · 1,240 tokens (partial) · $0.02 (partial) · 420ms')
 expect(partial.p?.meta).toBe('rules · local · 2 calls · $0.02 (partial)')
 const unknown=monitorCardNode(snapshot({usage:{calls:1,tokens:0,cost:null,latencyMs:10,costUnknown:true}}))
 expect(child(unknown,'orch.monitor.usage')?.p?.text).toBe('Usage: 1 call · 0 tokens · cost unknown · 10ms')
 const delivered=monitorCardNode(snapshot({history:[decision({action:'queued'})],delivery:'queued'}))
 expect(delivered.p?.collapsed).toBe(false)
 expect(child(delivered,'orch.monitor.receipt')?.p?.text).toBe('Delivery: queued')
 expect(child(delivered,'orch.monitor.receipt')?.p?.tone).toBe('success')
 const unavailable=monitorCardNode(snapshot({history:[decision({action:'unavailable'})]}),{receipt:'unavailable'})
 expect(unavailable.p?.tone).toBe('error')
 expect(child(unavailable,'orch.monitor.receipt')?.p?.text).toBe('Delivery: unavailable')
 expect(child(unavailable,'orch.monitor.receipt')?.p?.tone).toBe('error')
})

test('monitor card keeps an active editing decision ahead of newer findings without losing the draft',()=>{
 const older=decision({id:'d1',at:100,message:'Older advice'})
 const newer=decision({id:'d2',at:200,message:'Newer advice'})
 const card=monitorCardNode(snapshot({history:[newer,older]}),{editing:'d1',draft:'My unsent draft',cursor:8})
 expect(child(card,'orch.monitor.message')?.p?.text).toBe('Older advice')
 expect(card.c?.find(node=>node.id===MONITOR_EDITOR_ID)?.p).toMatchObject({text:'My unsent draft',cursor:8})
 expect(clicks(card,'orch.monitor.actions')).toEqual(['monitor.send','monitor.cancel'])
 expect(card.c?.some(node=>String(node.p?.actions?.click??'').startsWith('monitor.edit='))).toBe(false)
 const stale=monitorCardNode(snapshot({history:[newer,older]}),{editing:'missing',draft:'My unsent draft'})
 expect(child(stale,'orch.monitor.message')?.p?.text).toBe('Newer advice')
 expect(clicks(stale,'orch.monitor.actions')).toEqual(['monitor.edit='+encodeURIComponent('d2'),'monitor.dismiss='+encodeURIComponent('d2')])
 const paged=monitorCardNode(snapshot({history:[newer],pendingCount:2}),{editing:'d1',editingPaged:true,draft:'My unsent draft',cursor:8})
 expect(paged.c?.find(node=>node.id===MONITOR_EDITOR_ID)?.p).toMatchObject({text:'My unsent draft',cursor:8})
 expect(clicks(paged,'orch.monitor.actions')).toEqual(['monitor.send','monitor.cancel'])
 expect(paged.p?.head).toBe('Monitor · advise · Active · 2 pending')
 expect(child(paged,'orch.monitor.pendingMore')?.p?.text).toBe('1 more pending in history')
 expect(child(paged,'orch.monitor.editing')).toBeDefined()
})

test('monitor card reports all pending findings from snapshot count or visible history',()=>{
 const older=decision({id:'d1',at:100})
 const newer=decision({id:'d2',at:200})
 const visible=monitorCardNode(snapshot({history:[newer,older]}))
 expect(visible.p?.head).toBe('Monitor · advise · Active · 2 pending')
 const reported=monitorCardNode(snapshot({history:[newer,older],pendingCount:5}))
 expect(reported.p?.head).toBe('Monitor · advise · Active · 5 pending')
 expect(child(reported,'orch.monitor.pendingMore')?.p?.text).toBe('3 more pending in history')
 const one=monitorCardNode(snapshot({history:[newer],pendingCount:1}))
 expect(one.p?.head).toBe('Monitor · advise · Active · 1 pending')
 expect(child(one,'orch.monitor.pendingMore')).toBeUndefined()
 const none=monitorCardNode(snapshot({history:[decision({action:'queued'})],pendingCount:0}))
 expect(none.p?.head).toBe('Monitor · advise · Active')
 const paged=monitorCardNode(snapshot({history:[decision({action:'queued'})],pendingCount:2}))
 expect(paged.p?.head).toBe('Monitor · advise · Active · 2 pending')
 expect(child(paged,'orch.monitor.pendingMore')?.p?.text).toBe('2 more pending in history')
 expect(paged.p?.collapsed).toBe(false)
 expect(child(paged,'orch.monitor.actions')).toBeUndefined()
})

test('monitor card keeps no-pending status to one row and only offers actions for pending decisions',()=>{
 const queued=monitorCardNode(snapshot({history:[decision({action:'queued'})]}))
 expect(queued.p?.collapsed).toBe(true)
 expect(queued.p?.collapsible).toBe(true)
 expect(queued.c?.some(node=>node.p?.role==='orch.monitor.actions')).toBe(false)
 expect(child(queued,'orch.monitor.history')?.p?.text).toContain('queued')
 expect(child(queued,'orch.monitor.message')?.p?.text).toBe('Latest advice')
 const observed=monitorCardNode(snapshot({history:[decision({action:'observed'})]}))
 expect(observed.p?.collapsed).toBe(true)
 expect(observed.c?.some(node=>node.p?.role==='orch.monitor.actions')).toBe(false)
 const dismissed=monitorCardNode(snapshot({history:[decision({action:'dismissed'})]}))
 expect(dismissed.c?.some(node=>node.p?.role==='orch.monitor.actions')).toBe(false)
 expect(isActiveMonitorDecision(decision({action:'pending'}))).toBe(true)
 expect(isActiveMonitorDecision(decision({action:'queued'}))).toBe(false)
 expect(isActiveMonitorDecision(decision({action:'observed'}))).toBe(false)
 expect(isActiveMonitorDecision(decision({action:'dismissed'}))).toBe(false)
 expect(pendingMonitorDecision({history:[decision({action:'queued'}),decision({id:'p2',action:'pending',at:50})]})?.id).toBe('p2')
 const empty=monitorCardNode(snapshot({config:undefined,history:[],usage:{calls:0,tokens:0,cost:null,latencyMs:0}}))
 expect(empty.p?.collapsed).toBe(true)
 expect(child(empty,'orch.monitor.empty')?.p?.text).toBe('No findings yet.')
 expect(child(empty,'orch.monitor.model')?.p?.text).toBe('Model: rules')
 expect(child(empty,'orch.monitor.usage')?.p?.text).toBe('Usage: 0 calls · 0 tokens · cost n/a · 0ms')
 const failed=monitorCardNode(snapshot({state:'error',error:'budget exceeded'}))
 expect(failed.p?.collapsed).toBe(false)
 expect(failed.p?.tone).toBe('error')
 expect(child(failed,'orch.monitor.error')?.p?.text).toBe('budget exceeded')
 expect(latestMonitorDecision({history:[decision({id:'a',at:20}),decision({id:'b',at:10})]})?.id).toBe('a')
})

function tick(){
 const {promise,resolve}=Promise.withResolvers<void>()
 setImmediate(resolve)
 return promise
}
function opsOfFrame(frame:string|Uint8Array){
 return JSON.parse(Buffer.from(frame).toString().slice(8,-2)).ops as unknown[][]
}
function indexNode(nodes:Map<string,any>,node:any){
 if(!node||typeof node!=='object')return
 if(typeof node.id==='string')nodes.set(node.id,node)
 if(Array.isArray(node.c))for(const child of node.c)indexNode(nodes,child)
}
function removeNode(nodes:Map<string,any>,id:string){
 const node=nodes.get(id)
 if(!node)return
 nodes.delete(id)
 if(Array.isArray(node.c))for(const child of node.c)if(typeof child?.id==='string')removeNode(nodes,child.id)
}
function syncNodes(nodes:Map<string,any>,injected:string[],start:number){
 let index=start
 for(;index<injected.length;index++){
  for(const op of opsOfFrame(injected[index])){
   const kind=op[0],id=String(op[1]??'')
   if(kind==='add')indexNode(nodes,op[4])
   else if(kind==='del')removeNode(nodes,id)
   else if(kind==='set'){
    const node=nodes.get(id)
    if(node)node.p={...(node.p??{}),...(op[2] as Record<string,any>)}
   }else if(kind==='text'&&op[2]==='append'){
    const node=nodes.get(id)
    if(node&&typeof node.p?.text==='string')node.p.text+=String(op[3]??'')
   }
  }
 }
 return index
}
async function until(condition:()=>boolean){
 const deadline=Date.now()+3000
 while(!condition()){
  if(Date.now()>deadline)throw new Error('monitor condition timed out')
  await tick()
 }
}

test('tsp proxy mounts the monitor card in chat and only sends after explicit edit submit',()=>{
 const actions:Array<[string,{id?:string;text?:string}|undefined]>=[],injected:string[]=[]
 const p=new TspProxy({workers:()=>[],action(){},monitorAction:(action,input)=>{actions.push([action,input]);return true}},frame=>{
  if(frame.startsWith('\x1b_tsp;f;'))injected.push(frame)
 })
 const frameOps=(frame:string|Uint8Array)=>JSON.parse(Buffer.from(frame).toString().slice(8,-2)).ops as unknown[][]
 const acpOps=(s:number,ops:unknown[])=>frameOps(p.output(Buffer.from(apc('f',{sf:'acp',s,ops}))))
 acpOps(1,[['add','main','acp',null,{id:'main',k:'col'}]])
 p.setMonitor(snapshot())
 const added=injected.flatMap(frameOps).find(op=>op[0]==='add'&&op[1]===MONITOR_CARD_ID)
 expect(added?.slice(0,4)).toEqual(['add',MONITOR_CARD_ID,'main',null])
 expect(actions).toEqual([])
 const click=(id:string,act:string)=>p.input(Buffer.from(apc('e',{sf:'acp',ev:'action',id,act})))
 click('orch.monitor.card.edit','monitor.edit=d1')
 expect(actions).toEqual([])
 expect(injected.at(-1)).toContain(MONITOR_EDITOR_ID)
 p.input(Buffer.from(apc('e',{sf:'acp',ev:'edit',id:MONITOR_EDITOR_ID,from:0,to:13,text:'Edited advice',cursor:13,len:13})))
 expect(actions).toEqual([])
 click('orch.monitor.card.send','monitor.send')
 expect(actions).toEqual([['send',{id:'d1',text:'Edited advice'}]])
 p.setMonitor(snapshot({history:[decision({action:'queued'})]}))
 click('orch.monitor.card.edit','monitor.edit=d1')
 expect(actions).toHaveLength(1)
 click('orch.monitor.card.dismiss','monitor.dismiss=missing')
 expect(actions).toHaveLength(1)
})

test('tray session refreshes monitor only on scoped tray notifications and validates owned actions',async()=>{
 const route={pane:'1',windowKey:'window',connection:'launch',provider:'omp'}
 let binding:CoordinatorBinding={...route,id:'one',sessionId:'first',generation:1,readOnly:false}
 let status:{enabled:boolean;mode?:string}={enabled:true,mode:'advise'}
 let current=snapshot()
 const actions:unknown[]=[]
 let currentReads=0,statusReads=0
 let stream!:ReadableStreamDefaultController<Uint8Array>
 const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  const {pathname}=new URL(req.url)
  if(pathname==='/api/coordinators/current')return Response.json(binding)
  if(pathname==='/api/coordinators/detach')return Response.json({ok:true})
  if(pathname==='/api/monitor/status'){statusReads++;return Response.json(status)}
  if(pathname==='/api/monitor/current'){currentReads++;return Response.json(current)}
  if(pathname==='/api/monitor/action'){
   actions.push(await req.json())
   return Response.json(current)
  }
  if(pathname!=='/tray/stream')return new Response(null,{status:404})
  return new Response(new ReadableStream<Uint8Array>({start(controller){
   stream=controller
   controller.enqueue(new TextEncoder().encode(JSON.stringify({type:'snapshot',binding,workers:[]})+'\n'))
  }}))
 }})
 const monitor:Array<Snapshot|null>=[]
 const tray=new TraySession(route,async()=>({url:server.url.origin,token:'fixture'}),()=>'.',()=>{},message=>{
  if(message.type==='monitor'&&(message.monitor===null||typeof message.monitor==='object'))monitor.push(message.monitor)
 },()=>{},800)
 const push=(message:unknown)=>stream.enqueue(new TextEncoder().encode(JSON.stringify(message)+'\n'))
 try{
  tray.start()
  await until(()=>monitor.length>0&&monitor.at(-1)!==null)
  expect(monitor.at(-1)).toMatchObject({coordinatorId:'one',generation:1,state:'active'})
  expect(currentReads).toBeGreaterThan(0)
  const workerStatus=statusReads,workerCurrent=currentReads
  push({type:'update'})
  push({type:'update',monitor:true})
  await until(()=>statusReads>workerStatus&&currentReads>workerCurrent)
  expect(statusReads).toBe(workerStatus+1)
  expect(currentReads).toBe(workerCurrent+1)
  expect(tray.monitorAction('dismiss',{id:'missing'})).toBe(false)
  expect(tray.monitorAction('send',{id:'d1',text:'   '})).toBe(false)
  expect(actions).toEqual([])
  expect(await tray.monitorAction('dismiss',{id:'d1'})).toMatchObject({ok:true})
  await until(()=>actions.length===1)
  expect(actions[0]).toEqual({action:'dismiss',coordinatorId:'one',generation:1,id:'d1'})
  expect(await tray.monitorAction('send',{id:'d1',text:'edited advice'})).toMatchObject({ok:true})
  await until(()=>actions.length===2)
  expect(actions[1]).toEqual({action:'send',coordinatorId:'one',generation:1,id:'d1',text:'edited advice'})
  current={...current,history:[decision({action:'queued'})]}
  push({type:'update',monitor:true})
  await until(()=>monitor.at(-1)?.history[0]?.action==='queued')
  expect(tray.monitorAction('send',{id:'d1',text:'again'})).toBe(false)
  expect(tray.monitorAction('dismiss',{id:'d1'})).toBe(false)
  expect(actions).toHaveLength(2)
  current={...current,history:[decision()],usage:{calls:3,tokens:1500,cost:0.03,latencyMs:500}}
  push({type:'update',monitor:true})
  await until(()=>monitor.at(-1)?.usage.calls===3)
  status={enabled:false}
  push({type:'update',monitor:true})
  await until(()=>monitor.at(-1)===null)
  const readsAfterDisable=currentReads
  const statusBefore=statusReads
  push({type:'update'})
  push({type:'update',monitor:true})
  await until(()=>statusReads>statusBefore)
  await tick()
  expect(statusReads).toBe(statusBefore+1)
  expect(currentReads).toBe(readsAfterDisable)
  status={enabled:false,mode:'advise'}
  current={...current,state:'paused'}
  push({type:'update',monitor:true})
  await until(()=>monitor.at(-1)?.state==='paused')
  expect(tray.monitorAction('review')).toBe(false)
  expect(await tray.monitorAction('resume')).toMatchObject({ok:true})
  await until(()=>actions.length===3)
  expect(actions[2]).toEqual({action:'resume',coordinatorId:'one',generation:1})
  status={enabled:true,mode:'advise'}
  binding={...binding,generation:2}
  current={...current,generation:2,state:'active'}
  push({type:'snapshot',binding,workers:[]})
  await until(()=>monitor.at(-1)?.generation===2)
  expect(monitor.some(item=>item===null)).toBe(true)
  binding={...binding,readOnly:true}
  push({type:'snapshot',binding,workers:[]})
  await until(()=>monitor.at(-1)?.generation===2&&tray.readOnly)
  expect(tray.monitorAction('pause')).toBe(false)
 }finally{
  try{await tray.close(false)}finally{try{stream?.close()}catch{};await server.stop(true)}
 }
})

test('tray session uses a review-sized deadline only for manual reviews',async()=>{
 const route={pane:'1',windowKey:'window',connection:'launch',provider:'omp'}
 const binding:CoordinatorBinding={...route,id:'one',sessionId:'first',generation:1,readOnly:false}
 const current=snapshot()
 let pendingAction:((response:Response)=>void)|undefined
 let stream!:ReadableStreamDefaultController<Uint8Array>
 const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  const {pathname}=new URL(req.url)
  if(pathname==='/api/coordinators/current')return Response.json(binding)
  if(pathname==='/api/coordinators/detach')return Response.json({ok:true})
  if(pathname==='/api/monitor/status')return Response.json({enabled:true,mode:'advise'})
  if(pathname==='/api/monitor/current')return Response.json(current)
  if(pathname==='/api/monitor/action'){
   const {promise,resolve}=Promise.withResolvers<Response>();pendingAction=resolve;return await promise
  }
  if(pathname!=='/tray/stream')return new Response(null,{status:404})
  return new Response(new ReadableStream<Uint8Array>({start(controller){
   stream=controller
   controller.enqueue(new TextEncoder().encode(JSON.stringify({type:'snapshot',binding,workers:[]})+'\n'))
  }}))
 }})
 const monitor:Array<Snapshot|null>=[]
 const timeouts:number[]=[]
 const timeout=AbortSignal.timeout.bind(AbortSignal)
 const spy=spyOn(AbortSignal,'timeout').mockImplementation((ms?:number)=>{if(typeof ms==='number'){timeouts.push(ms);return timeout(ms)}return timeout(0)})
 const tray=new TraySession(route,async()=>({url:server.url.origin,token:'fixture'}),()=>'.',()=>{},message=>{
  if(message.type==='monitor'&&(message.monitor===null||typeof message.monitor==='object'))monitor.push(message.monitor)
 },()=>{},800)
 try{
  tray.start()
  await until(()=>monitor.length>0&&monitor.at(-1)!==null)
  timeouts.length=0
  const review=tray.monitorAction('review')
  await until(()=>!!pendingAction)
  expect(timeouts).toContain(130000)
  pendingAction!(Response.json(snapshot()))
  expect(await review).toMatchObject({ok:true})
  pendingAction=undefined
  timeouts.length=0
  const dismiss=tray.monitorAction('dismiss',{id:'d1'})
  await until(()=>!!pendingAction)
  expect(timeouts).toContain(6000)
  expect(timeouts).not.toContain(130000)
  pendingAction!(Response.json(snapshot({history:[decision({action:'dismissed'})]})))
  expect(await dismiss).toMatchObject({ok:true})
 }finally{
  spy.mockRestore()
  try{await tray.close(false)}finally{try{stream?.close()}catch{};await server.stop(true)}
 }
})

test('inline monitor sends wait for the action response and keep the draft on rejection',async()=>{
 const calls:Array<[string,{id?:string;text?:string}|undefined]>=[],injected:string[]=[]
 let settle!: (value:MonitorActionResult)=>void
 const p=new TspProxy({workers:()=>[],action(){},monitorAction:(action,input)=>{calls.push([action,input]);const {promise,resolve}=Promise.withResolvers<MonitorActionResult>();settle=resolve;return promise}},frame=>{
  if(frame.startsWith('\x1b_tsp;f;'))injected.push(frame)
 })
 const acpOps=(s:number,ops:unknown[])=>opsOfFrame(p.output(Buffer.from(apc('f',{sf:'acp',s,ops}))))
 const nodes=new Map<string,any>()
 let applied=0
 const sync=()=>{applied=syncNodes(nodes,injected,applied)}
 acpOps(1,[['add','main','acp',null,{id:'main',k:'col'}]])
 p.setMonitor(snapshot())
 const click=(id:string,act:string)=>p.input(Buffer.from(apc('e',{sf:'acp',ev:'action',id,act})))
 click('orch.monitor.card.edit','monitor.edit=d1')
 p.input(Buffer.from(apc('e',{sf:'acp',ev:'edit',id:MONITOR_EDITOR_ID,from:0,to:13,text:'Edited advice',cursor:13,len:13})))
 sync()
 expect(nodes.get(MONITOR_EDITOR_ID)?.p?.text).toBe('Edited advice')
 click('orch.monitor.card.send','monitor.send')
 sync()
 expect(calls).toEqual([['send',{id:'d1',text:'Edited advice'}]])
 expect(nodes.get(MONITOR_EDITOR_ID)?.p).toMatchObject({text:'Edited advice',readonly:true})
 expect(nodes.get('orch.monitor.card.send')?.p?.text).toBe('Sending…')
 expect(nodes.has('orch.monitor.card.cancel')).toBe(false)
 click('orch.monitor.card.send','monitor.send')
 click('orch.monitor.card.cancel','monitor.cancel')
 expect(calls).toHaveLength(1)
 p.setMonitor(snapshot({usage:{calls:3,tokens:1300,cost:0.03,latencyMs:500}}))
 sync()
 expect(nodes.get(MONITOR_EDITOR_ID)?.p?.text).toBe('Edited advice')
 expect(nodes.get(MONITOR_EDITOR_ID)?.p?.readonly).toBe(true)
 settle({ok:false,error:'stale monitor generation'})
 await tick();await tick()
 sync()
 expect(nodes.get(MONITOR_EDITOR_ID)?.p?.text).toBe('Edited advice')
 expect(nodes.get(MONITOR_EDITOR_ID)?.p?.readonly).not.toBe(true)
 expect(nodes.get('orch.monitor.card.send')?.p?.text).toBe('Send')
 expect(nodes.get('orch.monitor.card.actionError')?.p?.text).toBe('stale monitor generation')
 click('orch.monitor.card.send','monitor.send')
 expect(calls).toHaveLength(2)
 expect(calls[1]).toEqual(['send',{id:'d1',text:'Edited advice'}])
 settle({ok:true,delivery:'queued',snapshot:snapshot({history:[decision({action:'queued'})]})})
 await tick();await tick()
 sync()
 expect(nodes.has(MONITOR_EDITOR_ID)).toBe(false)
 expect(nodes.get('orch.monitor.card.receipt')?.p?.text).toBe('Delivery: queued')
})

test('inline monitor keeps an active draft when a newer finding arrives',()=>{
 const calls:Array<[string,{id?:string;text?:string}|undefined]>=[],injected:string[]=[]
 const p=new TspProxy({workers:()=>[],action(){},monitorAction:(action,input)=>{calls.push([action,input]);return true}},frame=>{
  if(frame.startsWith('\x1b_tsp;f;'))injected.push(frame)
 })
 const acpOps=(s:number,ops:unknown[])=>opsOfFrame(p.output(Buffer.from(apc('f',{sf:'acp',s,ops}))))
 const nodes=new Map<string,any>()
 let applied=0
 const sync=()=>{applied=syncNodes(nodes,injected,applied)}
 acpOps(1,[['add','main','acp',null,{id:'main',k:'col'}]])
 const older=decision({id:'d1',at:100,message:'Older advice'})
 const newer=decision({id:'d2',at:200,message:'Newer advice'})
 p.setMonitor(snapshot({history:[older]}))
 const click=(id:string,act:string)=>p.input(Buffer.from(apc('e',{sf:'acp',ev:'action',id,act})))
 click('orch.monitor.card.edit','monitor.edit=d1')
 p.input(Buffer.from(apc('e',{sf:'acp',ev:'edit',id:MONITOR_EDITOR_ID,from:0,to:12,text:'My unsent draft',cursor:15,len:12})))
 p.setMonitor(snapshot({history:[newer,older]}))
 sync()
 expect(nodes.get('orch.monitor.card.message')?.p?.text).toBe('Older advice')
 expect(nodes.get(MONITOR_EDITOR_ID)?.p?.text).toBe('My unsent draft')
 expect(nodes.has('orch.monitor.card.edit')).toBe(false)
 click('orch.monitor.card.edit','monitor.edit=d2')
 sync()
 expect(nodes.get(MONITOR_EDITOR_ID)?.p?.text).toBe('My unsent draft')
 click('orch.monitor.card.send','monitor.send')
 expect(calls).toEqual([['send',{id:'d1',text:'My unsent draft'}]])
})

test('inline monitor keeps a paged-out draft and lets the broker reject a stale send',async()=>{
 const calls:Array<[string,{id?:string;text?:string}|undefined]>=[],injected:string[]=[]
 const p=new TspProxy({workers:()=>[],action(){},monitorAction:async(action,input):Promise<MonitorActionResult>=>{calls.push([action,input]);return {ok:false,error:'monitor decision is not actionable'}}},frame=>{
  if(frame.startsWith('\x1b_tsp;f;'))injected.push(frame)
 })
 const acpOps=(s:number,ops:unknown[])=>opsOfFrame(p.output(Buffer.from(apc('f',{sf:'acp',s,ops}))))
 const nodes=new Map<string,any>()
 let applied=0
 const sync=()=>{applied=syncNodes(nodes,injected,applied)}
 acpOps(1,[['add','main','acp',null,{id:'main',k:'col'}]])
 const older=decision({id:'d1',at:100,message:'Older advice'})
 const newer=decision({id:'d2',at:200,message:'Newer advice'})
 p.setMonitor(snapshot({history:[older]}))
 const click=(id:string,act:string)=>p.input(Buffer.from(apc('e',{sf:'acp',ev:'action',id,act})))
 click('orch.monitor.card.edit','monitor.edit=d1')
 p.input(Buffer.from(apc('e',{sf:'acp',ev:'edit',id:MONITOR_EDITOR_ID,from:0,to:12,text:'My unsent draft',cursor:15,len:12})))
 p.setMonitor(snapshot({history:[newer],pendingCount:2}))
 sync()
 expect(nodes.get(MONITOR_EDITOR_ID)?.p?.text).toBe('My unsent draft')
 click('orch.monitor.card.send','monitor.send')
 await tick();await tick()
 sync()
 expect(calls).toEqual([['send',{id:'d1',text:'My unsent draft'}]])
 expect(nodes.get(MONITOR_EDITOR_ID)?.p?.text).toBe('My unsent draft')
 expect(nodes.get(MONITOR_EDITOR_ID)?.p?.readonly).not.toBe(true)
 expect(nodes.get('orch.monitor.card.actionError')?.p?.text).toBe('monitor decision is not actionable')
})

test('inline monitor send ignores a response after the binding switches',async()=>{
 const calls:Array<[string,{id?:string;text?:string}|undefined]>=[],injected:string[]=[]
 let settle!: (value:MonitorActionResult)=>void
 const p=new TspProxy({workers:()=>[],action(){},monitorAction:(action,input)=>{calls.push([action,input]);const {promise,resolve}=Promise.withResolvers<MonitorActionResult>();settle=resolve;return promise}},frame=>{
  if(frame.startsWith('\x1b_tsp;f;'))injected.push(frame)
 })
 const acpOps=(s:number,ops:unknown[])=>opsOfFrame(p.output(Buffer.from(apc('f',{sf:'acp',s,ops}))))
 const nodes=new Map<string,any>()
 let applied=0
 const sync=()=>{applied=syncNodes(nodes,injected,applied)}
 acpOps(1,[['add','main','acp',null,{id:'main',k:'col'}]])
 p.setMonitor(snapshot())
 const click=(id:string,act:string)=>p.input(Buffer.from(apc('e',{sf:'acp',ev:'action',id,act})))
 click('orch.monitor.card.edit','monitor.edit=d1')
 p.input(Buffer.from(apc('e',{sf:'acp',ev:'edit',id:MONITOR_EDITOR_ID,from:0,to:13,text:'Edited advice',cursor:13,len:13})))
 click('orch.monitor.card.send','monitor.send')
 sync()
 expect(nodes.get(MONITOR_EDITOR_ID)?.p?.text).toBe('Edited advice')
 expect(calls).toHaveLength(1)
 p.setMonitor(snapshot({coordinatorId:'two',generation:2,history:[decision({id:'d2',coordinatorId:'two',generation:2,message:'New advice'})]}))
 sync()
 expect(nodes.has(MONITOR_EDITOR_ID)).toBe(false)
 settle({ok:true,delivery:'queued',snapshot:snapshot({history:[decision({action:'queued'})]})})
 await tick();await tick()
 sync()
 expect(nodes.has('orch.monitor.card.receipt')).toBe(false)
 expect(nodes.has('orch.monitor.card.actionError')).toBe(false)
 expect(nodes.get('orch.monitor.card.message')?.p?.text).toBe('New advice')
 click('orch.monitor.card.edit','monitor.edit=d2')
 sync()
 expect(nodes.get(MONITOR_EDITOR_ID)?.p?.text).toBe('New advice')
})

test('tray session monitor actions await real responses, dedupe sends and ignore stale binding updates',async()=>{
 const route={pane:'1',windowKey:'window',connection:'launch',provider:'omp'}
 let binding:CoordinatorBinding={...route,id:'one',sessionId:'first',generation:1,readOnly:false}
 let current=snapshot()
 let status:{enabled:boolean;mode?:string}={enabled:true,mode:'advise'}
 const actions:unknown[]=[]
 let currentReads=0,statusReads=0,currentCompleted=0
 let holdCurrent=false
 let pendingCurrent:((response:Response)=>void)|undefined
 let pendingAction:((response:Response)=>void)|undefined
 let actionMode:'defer'|'reject'='defer'
 let stream!:ReadableStreamDefaultController<Uint8Array>
 const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  const {pathname}=new URL(req.url)
  if(pathname==='/api/coordinators/current')return Response.json(binding)
  if(pathname==='/api/coordinators/detach')return Response.json({ok:true})
  if(pathname==='/api/monitor/status'){statusReads++;return Response.json(status)}
  if(pathname==='/api/monitor/current'){
   currentReads++
   if(holdCurrent){const {promise,resolve}=Promise.withResolvers<Response>();pendingCurrent=response=>{currentCompleted++;resolve(response)};return await promise}
   return Response.json(current)
  }
  if(pathname==='/api/monitor/action'){
   actions.push(await req.json())
   if(actionMode==='reject')return Response.json({error:'stale monitor generation'},{status:409})
   const {promise,resolve}=Promise.withResolvers<Response>();pendingAction=resolve;return await promise
  }
  if(pathname!=='/tray/stream')return new Response(null,{status:404})
  return new Response(new ReadableStream<Uint8Array>({start(controller){
   stream=controller
   controller.enqueue(new TextEncoder().encode(JSON.stringify({type:'snapshot',binding,workers:[]})+'\n'))
  }}))
 }})
 const monitor:Array<Snapshot|null>=[]
 const tray=new TraySession(route,async()=>({url:server.url.origin,token:'fixture'}),()=>'.',()=>{},message=>{
  if(message.type==='monitor'&&(message.monitor===null||typeof message.monitor==='object'))monitor.push(message.monitor)
 },()=>{},800)
 const push=(message:unknown)=>stream.enqueue(new TextEncoder().encode(JSON.stringify(message)+'\n'))
 try{
  tray.start()
  await until(()=>monitor.length>0&&monitor.at(-1)!==null)
  const first=tray.monitorAction('send',{id:'d1',text:'edited advice'})
  const second=tray.monitorAction('send',{id:'d1',text:'edited advice'})
  expect(first).toBeInstanceOf(Promise)
  expect(second).toBe(first)
  await until(()=>!!pendingAction&&actions.length===1)
  expect(actions[0]).toEqual({action:'send',coordinatorId:'one',generation:1,id:'d1',text:'edited advice'})
  expect(monitor.at(-1)?.history[0]?.action).toBe('pending')
  pendingAction!(Response.json({...snapshot({history:[decision({action:'queued'})]}),delivery:'queued'}))
  expect(await first).toMatchObject({ok:true,delivery:'queued'})
  await until(()=>monitor.at(-1)?.history[0]?.action==='queued')
  current=snapshot()
  push({type:'update',monitor:true})
  await until(()=>monitor.at(-1)?.history[0]?.action==='pending')
  holdCurrent=true
  const readsBefore=currentReads
  push({type:'update',monitor:true})
  await until(()=>currentReads>readsBefore&&!!pendingCurrent)
  pendingAction=undefined
  const racing=tray.monitorAction('send',{id:'d1',text:'racing advice'})
  await until(()=>!!pendingAction&&actions.length===2)
  pendingAction!(Response.json({...snapshot({history:[decision({action:'queued'})]}),delivery:'queued'}))
  expect(await racing).toMatchObject({ok:true,delivery:'queued'})
  await until(()=>monitor.at(-1)?.history[0]?.action==='queued')
  const completed=currentCompleted
  pendingCurrent!(Response.json(snapshot()))
  await until(()=>currentCompleted>completed)
  await tick();await tick()
  expect(monitor.at(-1)?.history[0]?.action).toBe('queued')
  holdCurrent=false
  current=snapshot()
  push({type:'update',monitor:true})
  await until(()=>monitor.at(-1)?.history[0]?.action==='pending')
  actionMode='reject'
  expect(await tray.monitorAction('send',{id:'d1',text:'rejected advice'})).toEqual({ok:false,error:'stale monitor generation',stale:true})
  expect(monitor.at(-1)?.history[0]?.action).toBe('pending')
  actionMode='defer'
  pendingAction=undefined
  const stale=tray.monitorAction('send',{id:'d1',text:'old binding advice'})
  await until(()=>!!pendingAction&&actions.length===4)
  binding={...binding,generation:2}
  current=snapshot({generation:2})
  push({type:'snapshot',binding,workers:[]})
  await until(()=>monitor.at(-1)?.generation===2)
  const before=monitor.length
  pendingAction!(Response.json({...snapshot({history:[decision({action:'queued'})]}),delivery:'queued'}))
  expect(await stale).toMatchObject({ok:false,stale:true})
  await tick();await tick()
  expect(monitor.length).toBe(before)
  expect(monitor.at(-1)?.generation).toBe(2)
 }finally{
  try{await tray.close(false)}finally{try{stream?.close()}catch{};await server.stop(true)}
 }
})

test('tray session forwards retained off-page sends to the broker and surfaces broker rejection',async()=>{
 const route={pane:'1',windowKey:'window',connection:'launch',provider:'omp'}
 const binding:CoordinatorBinding={...route,id:'one',sessionId:'first',generation:1,readOnly:false}
 let current=snapshot({history:[decision({id:'d2',at:200,message:'Newer advice'})],pendingCount:2})
 const actions:unknown[]=[]
 let accept=false
 let stream!:ReadableStreamDefaultController<Uint8Array>
 const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  const {pathname}=new URL(req.url)
  if(pathname==='/api/coordinators/current')return Response.json(binding)
  if(pathname==='/api/coordinators/detach')return Response.json({ok:true})
  if(pathname==='/api/monitor/status')return Response.json({enabled:true,mode:'advise'})
  if(pathname==='/api/monitor/current')return Response.json(current)
  if(pathname==='/api/monitor/action'){
   actions.push(await req.json())
   if(!accept)return Response.json({error:'monitor decision is not actionable'},{status:400})
   return Response.json({...snapshot({history:[decision({action:'queued'})]}),delivery:'queued'})
  }
  if(pathname!=='/tray/stream')return new Response(null,{status:404})
  return new Response(new ReadableStream<Uint8Array>({start(controller){
   stream=controller
   controller.enqueue(new TextEncoder().encode(JSON.stringify({type:'snapshot',binding,workers:[]})+'\n'))
  }}))
 }})
 const monitor:Array<Snapshot|null>=[]
 const tray=new TraySession(route,async()=>({url:server.url.origin,token:'fixture'}),()=>'.',()=>{},message=>{
  if(message.type==='monitor'&&(message.monitor===null||typeof message.monitor==='object'))monitor.push(message.monitor)
 },()=>{},800)
 try{
  tray.start()
  await until(()=>monitor.length>0&&monitor.at(-1)!==null)
  expect(tray.monitorAction('dismiss',{id:'d1'})).toBe(false)
  expect(tray.monitorAction('send',{id:'d1',text:'   '})).toBe(false)
  expect(tray.monitorAction('send',{id:'',text:'Retained draft'})).toBe(false)
  expect(actions).toEqual([])
  expect(await tray.monitorAction('send',{id:'d1',text:'Retained draft'})).toEqual({ok:false,error:'monitor decision is not actionable'})
  expect(actions).toEqual([{action:'send',coordinatorId:'one',generation:1,id:'d1',text:'Retained draft'}])
  expect(monitor.at(-1)?.history.map(item=>item.id)).toEqual(['d2'])
  accept=true
  expect(await tray.monitorAction('send',{id:'d1',text:'Retained draft'})).toMatchObject({ok:true,delivery:'queued'})
  await until(()=>actions.length===2)
  expect(actions[1]).toEqual({action:'send',coordinatorId:'one',generation:1,id:'d1',text:'Retained draft'})
  await until(()=>monitor.at(-1)?.history[0]?.action==='queued')
 }finally{
  try{await tray.close(false)}finally{try{stream?.close()}catch{};await server.stop(true)}
 }
})
