import {expect,spyOn,test} from 'bun:test'
import {OVERSEER_CARD_ID,OVERSEER_EDITOR_ID,isActiveOverseerDecision,latestOverseerDecision,overseerCardNode,pendingOverseerDecision,type OverseerCardNode} from '../src/overseer-card'
import {TraySession,type OverseerActionResult} from '../src/tray-session'
import {TspProxy,apc} from '../src/tsp-proxy'
import type {Config,Decision,Snapshot} from '../src/overseer-types'
import type {CoordinatorBinding} from '../src/types'
import {acpConfig} from './helpers/overseer-fixtures'

function decision(overrides:Partial<Decision>={}):Decision{
 return {id:'d1',coordinatorId:'one',rule:'drift',message:'Latest advice',evidence:'tool Read src/app.ts',revision:1,generation:1,at:100,model:'overseer-model',action:'pending',usage:{calls:1,tokens:200,cost:0.01,latencyMs:120},...overrides}
}
function config(over:Record<string,unknown>={}):Config{
 return Object.assign(acpConfig({scope:'session',mode:'advise',cadence:'manual',agent:'omp'}),over)
}
function snapshot(overrides:Partial<Snapshot>&{pendingCount?:number}={}):Snapshot{
 return {coordinatorId:'one',generation:1,pane:'1',provider:'omp',workers:[],state:'active',config:config({cadence:'checkpoints',model:'overseer-model'}),usage:{calls:2,tokens:1240,cost:0.02,latencyMs:420},history:[decision()],...overrides}
}
function child(card:OverseerCardNode,role:string){
 return card.c?.find(node=>node.p?.role===role)
}
function clicks(card:OverseerCardNode,role:string){
 return child(card,role)?.c?.map(node=>node.p?.actions?.click)
}

test('overseer card expands the pending finding as plain text with compact summary and scoped actions',()=>{
 const older=decision({id:'d1',at:100,message:'Older advice'})
 const newer=decision({id:'d2',at:200,message:'Latest <iframe src="x"> advice',workerId:'w_1',dispatchId:'d_1',rule:'test-tampering'})
 const card=overseerCardNode(snapshot({history:[newer,older]}))
 expect(card.id).toBe(OVERSEER_CARD_ID)
 expect(card.k).toBe('card')
 expect(card.p?.role).toBe('orch.overseer.card')
 expect(card.p?.head).toBe('Overseer · Snitch · Active · 2 pending')
 expect(card.p?.meta).toBe('omp / overseer-model · 2 calls · $0.02')
 expect(card.p?.collapsible).toBe(true)
 expect(card.p?.collapsed).toBe(false)
 expect(card.p?.hidden).toBe(false)
 expect(card.c?.[0]?.p?.role).toBe('orch.overseer.message')
 expect(child(card,'orch.overseer.message')?.k).toBe('text')
 expect(child(card,'orch.overseer.message')?.p?.text).toBe('Latest <iframe src="x"> advice')
 expect(child(card,'orch.overseer.coverage')).toBeUndefined()
 expect(child(card,'orch.overseer.model')?.p?.text).toBe('Model: omp / overseer-model · checkpoints · session')
 expect(child(card,'orch.overseer.usage')?.p?.text).toBe('Usage: 2 calls · 1,240 tokens · $0.02 · 420ms')
 expect(child(card,'orch.overseer.rule')?.p?.text).toContain('test tampering')
 expect(child(card,'orch.overseer.rule')?.p?.text).toContain('w_1 · d_1')
 expect(child(card,'orch.overseer.evidence')?.p?.text).toBe('Evidence: tool Read src/app.ts')
 expect(clicks(card,'orch.overseer.actions')).toEqual(['overseer.edit='+encodeURIComponent('d2'),'overseer.dismiss='+encodeURIComponent('d2')])
 expect(clicks(card,'orch.overseer.controls')).toEqual(['overseer.pause','overseer.review'])
})

test('overseer card hides actions read-only or paused and disables review when paused',()=>{
 const readOnly=overseerCardNode(snapshot(),{readOnly:true})
 expect(readOnly.c?.some(node=>node.k==='button')).toBe(false)
 expect(child(readOnly,'orch.overseer.actions')).toBeUndefined()
 expect(child(readOnly,'orch.overseer.controls')).toBeUndefined()
 const paused=overseerCardNode(snapshot({state:'paused'}))
 expect(paused.p?.head).toBe('Overseer · Snitch · Paused')
 expect(paused.p?.tone).toBe('warning')
 expect(paused.p?.collapsed).toBe(true)
 expect(child(paused,'orch.overseer.actions')).toBeUndefined()
 expect(child(paused,'orch.overseer.message')?.p?.text).toBe('Latest advice')
 expect(clicks(paused,'orch.overseer.controls')).toEqual(['overseer.resume'])
 const expandedPaused=overseerCardNode(snapshot({state:'paused'}),{expanded:true})
 expect(clicks(expandedPaused,'orch.overseer.controls')).toEqual(['overseer.resume'])
})

test('overseer card edits in place without sending until the user submits',()=>{
 const card=overseerCardNode(snapshot(),{editing:'d1',draft:'Edited advice',cursor:6})
 const editor=card.c?.find(node=>node.id===OVERSEER_EDITOR_ID)
 expect(editor).toMatchObject({k:'editor',p:{role:'orch.overseer.editor',text:'Edited advice',cursor:6,sendable:false}})
 expect(clicks(card,'orch.overseer.actions')).toEqual(['overseer.send','overseer.cancel'])
 expect(card.c?.some(node=>String(node.p?.actions?.click??'').startsWith('overseer.edit='))).toBe(false)
 const prefilled=overseerCardNode(snapshot(),{editing:'d1'})
 expect(prefilled.c?.find(node=>node.id===OVERSEER_EDITOR_ID)?.p?.text).toBe('Latest advice')
 const sending=overseerCardNode(snapshot(),{editing:'d1',draft:'Edited advice',cursor:6,sending:true,error:'stale overseer generation'})
 expect(sending.c?.find(node=>node.id===OVERSEER_EDITOR_ID)?.p).toMatchObject({text:'Edited advice',readonly:true})
 expect(clicks(sending,'orch.overseer.actions')).toEqual(['overseer.send'])
 expect(child(sending,'orch.overseer.actions')?.c?.[0]?.p?.text).toBe('Sending…')
 expect(child(sending,'orch.overseer.actionError')?.p?.text).toBe('stale overseer generation')
 expect(sending.p?.collapsed).toBe(false)
})

test('overseer card shows partial usage and real delivery receipts',()=>{
 const partial=overseerCardNode(snapshot({usage:{calls:2,tokens:1240,cost:0.02,latencyMs:420,costUnknown:true,tokensUnknown:true}}))
 expect(child(partial,'orch.overseer.usage')?.p?.text).toBe('Usage: 2 calls · 1,240 tokens (partial) · $0.02 (partial) · 420ms')
 expect(partial.p?.meta).toBe('omp / overseer-model · 2 calls · $0.02 (partial)')
 const unknown=overseerCardNode(snapshot({usage:{calls:1,tokens:0,cost:null,latencyMs:10,costUnknown:true}}))
 expect(child(unknown,'orch.overseer.usage')?.p?.text).toBe('Usage: 1 call · 0 tokens · cost unknown · 10ms')
 const delivered=overseerCardNode(snapshot({history:[decision({action:'queued'})],delivery:'queued'}))
 expect(delivered.p?.collapsed).toBe(false)
 expect(child(delivered,'orch.overseer.receipt')?.p?.text).toBe('Delivery: queued')
 expect(child(delivered,'orch.overseer.receipt')?.p?.tone).toBe('info')
 const unavailable=overseerCardNode(snapshot({history:[decision({action:'unavailable'})]}),{receipt:'unavailable'})
 expect(unavailable.p?.tone).toBe('error')
 expect(child(unavailable,'orch.overseer.receipt')?.p?.text).toBe('Delivery: unavailable')
 expect(child(unavailable,'orch.overseer.receipt')?.p?.tone).toBe('error')
})

test('Autopilot distinguishes correction delivery from verified recovery and escalation',()=>{
 const steerConfig=config({mode:'steer',cadence:'checkpoints',model:'reviewer',effort:'high'})
 const cardFor=(action:string)=>overseerCardNode(snapshot({config:steerConfig,history:[decision({action})]}))
 const queued=cardFor('queued')
 expect(queued.p?.head).toBe('Overseer · Autopilot · Active · Correction queued')
 expect(queued.p?.tone).toBe('info')
 expect(child(queued,'orch.overseer.model')?.p?.text).toBe('Model: omp / reviewer · high · checkpoints · session')
 const delivered=overseerCardNode(snapshot({config:steerConfig,history:[decision({action:'injected'})],delivery:'injected'}))
 expect(delivered.p?.head).toBe('Overseer · Autopilot · Active · Correction delivered')
 expect(child(delivered,'orch.overseer.receipt')?.p).toMatchObject({text:'Delivery: delivered',tone:'info'})
 const recovered=cardFor('recovered')
 expect(recovered.p).toMatchObject({head:'Overseer · Autopilot · Active · Recovery verified',tone:'success'})
 const escalated=overseerCardNode(snapshot({config:steerConfig,history:[decision({action:'escalated'})]}))
 expect(escalated.p).toMatchObject({head:'Overseer · Autopilot · Active · Escalated',tone:'warning',collapsed:false})
 expect(child(escalated,'orch.overseer.actions')).toBeUndefined()
})

test('coordinator card exposes only finding text to the advice editor, never private chat',()=>{
 const session={...snapshot(),messages:[{role:'user',text:'Private question'},{role:'assistant',text:'Private reply'}]}
 const {injected,click,calls}=mountOverseer(session)
 click('orch.overseer.card.edit','overseer.edit=d1')
 click('orch.overseer.card.send','overseer.send')
 expect(injected.join('')).not.toContain('Private')
 expect(calls).toEqual([['send',{id:'d1',text:'Latest advice'}]])
})

test('overseer card keeps an active editing decision ahead of newer findings without losing the draft',()=>{
 const older=decision({id:'d1',at:100,message:'Older advice'})
 const newer=decision({id:'d2',at:200,message:'Newer advice'})
 const card=overseerCardNode(snapshot({history:[newer,older]}),{editing:'d1',draft:'My unsent draft',cursor:8})
 expect(child(card,'orch.overseer.message')?.p?.text).toBe('Older advice')
 expect(card.c?.find(node=>node.id===OVERSEER_EDITOR_ID)?.p).toMatchObject({text:'My unsent draft',cursor:8})
 expect(clicks(card,'orch.overseer.actions')).toEqual(['overseer.send','overseer.cancel'])
 expect(card.c?.some(node=>String(node.p?.actions?.click??'').startsWith('overseer.edit='))).toBe(false)
 const stale=overseerCardNode(snapshot({history:[newer,older]}),{editing:'missing',draft:'My unsent draft'})
 expect(child(stale,'orch.overseer.message')?.p?.text).toBe('Newer advice')
 expect(clicks(stale,'orch.overseer.actions')).toEqual(['overseer.edit='+encodeURIComponent('d2'),'overseer.dismiss='+encodeURIComponent('d2')])
 const paged=overseerCardNode(snapshot({history:[newer],pendingCount:2}),{editing:'d1',editingPaged:true,draft:'My unsent draft',cursor:8})
 expect(paged.c?.find(node=>node.id===OVERSEER_EDITOR_ID)?.p).toMatchObject({text:'My unsent draft',cursor:8})
 expect(clicks(paged,'orch.overseer.actions')).toEqual(['overseer.send','overseer.cancel'])
 expect(paged.p?.head).toBe('Overseer · Snitch · Active · 2 pending')
 expect(child(paged,'orch.overseer.pendingMore')?.p?.text).toBe('1 more pending in history')
 expect(child(paged,'orch.overseer.editing')).toBeDefined()
})

test('overseer card reports all pending findings from snapshot count or visible history',()=>{
 const older=decision({id:'d1',at:100})
 const newer=decision({id:'d2',at:200})
 const visible=overseerCardNode(snapshot({history:[newer,older]}))
 expect(visible.p?.head).toBe('Overseer · Snitch · Active · 2 pending')
 const reported=overseerCardNode(snapshot({history:[newer,older],pendingCount:5}))
 expect(reported.p?.head).toBe('Overseer · Snitch · Active · 5 pending')
 expect(child(reported,'orch.overseer.pendingMore')?.p?.text).toBe('3 more pending in history')
 const one=overseerCardNode(snapshot({history:[newer],pendingCount:1}))
 expect(one.p?.head).toBe('Overseer · Snitch · Active · 1 pending')
 expect(child(one,'orch.overseer.pendingMore')).toBeUndefined()
 const none=overseerCardNode(snapshot({history:[decision({action:'queued'})],pendingCount:0}))
 expect(none.p?.head).toBe('Overseer · Snitch · Active · Correction queued')
 const paged=overseerCardNode(snapshot({history:[decision({action:'queued'})],pendingCount:2}))
 expect(paged.p?.head).toBe('Overseer · Snitch · Active · Correction queued · 2 pending')
 expect(child(paged,'orch.overseer.pendingMore')?.p?.text).toBe('2 more pending in history')
 expect(paged.p?.collapsed).toBe(false)
 expect(child(paged,'orch.overseer.actions')).toBeUndefined()
})

test('overseer card keeps no-pending status to one row and only offers actions for pending decisions',()=>{
 const queued=overseerCardNode(snapshot({history:[decision({action:'queued'})]}))
 expect(queued.p?.collapsed).toBe(true)
 expect(queued.p?.collapsible).toBe(true)
 expect(queued.c?.some(node=>node.p?.role==='orch.overseer.actions')).toBe(false)
 expect(child(queued,'orch.overseer.history')?.p?.text).toContain('queued')
 expect(child(queued,'orch.overseer.message')?.p?.text).toBe('Latest advice')
 const observed=overseerCardNode(snapshot({history:[decision({action:'observed'})]}))
 expect(observed.p?.collapsed).toBe(true)
 expect(observed.c?.some(node=>node.p?.role==='orch.overseer.actions')).toBe(false)
 const dismissed=overseerCardNode(snapshot({history:[decision({action:'dismissed'})]}))
 expect(dismissed.c?.some(node=>node.p?.role==='orch.overseer.actions')).toBe(false)
 expect(isActiveOverseerDecision(decision({action:'pending'}))).toBe(true)
 expect(isActiveOverseerDecision(decision({action:'queued'}))).toBe(false)
 expect(isActiveOverseerDecision(decision({action:'observed'}))).toBe(false)
 expect(isActiveOverseerDecision(decision({action:'dismissed'}))).toBe(false)
 expect(pendingOverseerDecision({history:[decision({action:'queued'}),decision({id:'p2',action:'pending',at:50})]})?.id).toBe('p2')
 const empty=overseerCardNode(snapshot({config:undefined,history:[],usage:{calls:0,tokens:0,cost:null,latencyMs:0}}))
 expect(empty.p?.collapsed).toBe(true)
 expect(child(empty,'orch.overseer.empty')?.p?.text).toBe('No findings yet.')
 expect(child(empty,'orch.overseer.model')).toBeUndefined()
 expect(child(empty,'orch.overseer.usage')?.p?.text).toBe('Usage: 0 calls · 0 tokens · cost n/a · 0ms')
 const failed=overseerCardNode(snapshot({state:'error',error:'budget exceeded'}))
 expect(failed.p?.collapsed).toBe(false)
 expect(failed.p?.tone).toBe('error')
 expect(child(failed,'orch.overseer.error')?.p?.text).toBe('budget exceeded')
 expect(latestOverseerDecision({history:[decision({id:'a',at:20}),decision({id:'b',at:10})]})?.id).toBe('a')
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
  if(Date.now()>deadline)throw new Error('overseer condition timed out')
  await tick()
 }
}

function mountOverseer(initial=snapshot(),respond?:()=>Promise<OverseerActionResult>){
 const calls:Array<[string,{id?:string;text?:string}|undefined]>=[],injected:string[]=[]
 const p=new TspProxy({workers:()=>[],action(){},overseerAction(action,input){
  calls.push([action,input])
  return respond?respond():true
 }},frame=>{
  if(frame.startsWith('\x1b_tsp;f;'))injected.push(frame)
 })
 const nodes=new Map<string,any>()
 let applied=0
 const sync=()=>{applied=syncNodes(nodes,injected,applied)}
 const click=(id:string,act:string)=>p.input(Buffer.from(apc('e',{sf:'acp',ev:'action',id,act})))
 const edit=(text:string,len:number)=>p.input(Buffer.from(apc('e',{sf:'acp',ev:'edit',id:OVERSEER_EDITOR_ID,from:0,to:len,text,cursor:text.length,len})))
 const ops=[['add','main','acp',null,{id:'main',k:'col'}]]
 opsOfFrame(p.output(Buffer.from(apc('f',{sf:'acp',s:1,ops}))))
 p.setOverseer(initial)
 return {p,calls,injected,nodes,sync,click,edit}
}

function mountPendingSend(){
 let settle!:(value:OverseerActionResult)=>void
 const proxy=mountOverseer(snapshot(),()=>{
  const {promise,resolve}=Promise.withResolvers<OverseerActionResult>()
  settle=resolve
  return promise
 })
 proxy.click('orch.overseer.card.edit','overseer.edit=d1')
 proxy.edit('Edited advice',13)
 return {...proxy,settle:(result:OverseerActionResult)=>settle(result)}
}

test('tsp proxy mounts the overseer card in chat and only sends after explicit edit submit',()=>{
 const {p,calls:actions,injected,click,edit}=mountOverseer()
 const added=injected.flatMap(opsOfFrame).find(op=>op[0]==='add'&&op[1]===OVERSEER_CARD_ID)
 expect(added?.slice(0,4)).toEqual(['add',OVERSEER_CARD_ID,'main',null])
 expect(actions).toEqual([])
 click('orch.overseer.card.edit','overseer.edit=d1')
 expect(actions).toEqual([])
 expect(injected.at(-1)).toContain(OVERSEER_EDITOR_ID)
 edit('Edited advice',13)
 expect(actions).toEqual([])
 click('orch.overseer.card.send','overseer.send')
 expect(actions).toEqual([['send',{id:'d1',text:'Edited advice'}]])
 p.setOverseer(snapshot({history:[decision({action:'queued'})]}))
 click('orch.overseer.card.edit','overseer.edit=d1')
 expect(actions).toHaveLength(1)
 click('orch.overseer.card.dismiss','overseer.dismiss=missing')
 expect(actions).toHaveLength(1)
})

function overseerTray(handlers:{
 status?:()=>Response
 current:()=>Response|Promise<Response>
 action:(req:Request)=>Response|Promise<Response>
}){
 const route={pane:'1',windowKey:'window',connection:'launch',provider:'omp'}
 let binding:CoordinatorBinding={...route,id:'one',sessionId:'first',generation:1,readOnly:false}
 let stream!:ReadableStreamDefaultController<Uint8Array>
 const push=(message:unknown)=>stream.enqueue(new TextEncoder().encode(JSON.stringify(message)+'\n'))
 function rebind(change:Partial<CoordinatorBinding>){
  binding={...binding,...change}
  push({type:'snapshot',binding,workers:[]})
 }
 const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  const {pathname}=new URL(req.url)
  if(pathname==='/api/coordinators/current')return Response.json(binding)
  if(pathname==='/api/coordinators/detach')return Response.json({ok:true})
  if(pathname==='/api/overseer/status')return handlers.status?.()??Response.json({enabled:true,mode:'advise'})
  if(pathname==='/api/overseer/current')return handlers.current()
  if(pathname==='/api/overseer/action')return handlers.action(req)
  if(pathname!=='/tray/stream')return new Response(null,{status:404})
  return new Response(new ReadableStream<Uint8Array>({start(controller){
   stream=controller
   push({type:'snapshot',binding,workers:[]})
  }}))
 }})
 const overseer:Array<Snapshot|null>=[]
 const tray=new TraySession(route,async()=>({url:server.url.origin,token:'fixture'}),()=>'.',()=>{},message=>{
  if(message.type==='overseer'&&(message.overseer===null||typeof message.overseer==='object'))overseer.push(message.overseer)
 },()=>{},800)
 async function start(){
  tray.start()
  await until(()=>overseer.length>0&&overseer.at(-1)!==null)
 }
 async function close(){
  try{await tray.close(false)}finally{try{stream?.close()}catch{};await server.stop(true)}
 }
 return {tray,overseer,push,rebind,start,close}
}

test('tray session refreshes overseer only on scoped tray notifications and validates owned actions',async()=>{
 let status:{enabled:boolean;mode?:string}={enabled:true,mode:'advise'}
 let current=snapshot()
 const actions:unknown[]=[]
 let currentReads=0,statusReads=0
 const {tray,overseer,push,rebind,start,close}=overseerTray({
  status(){statusReads++;return Response.json(status)},
  current(){currentReads++;return Response.json(current)},
  async action(req){
   actions.push(await req.json())
   return Response.json(current)
  }
 })
 try{
  await start()
  expect(overseer.at(-1)).toMatchObject({coordinatorId:'one',generation:1,state:'active'})
  expect(currentReads).toBeGreaterThan(0)
  const workerStatus=statusReads,workerCurrent=currentReads
  push({type:'update'})
  push({type:'update',overseer:true})
  await until(()=>statusReads>workerStatus&&currentReads>workerCurrent)
  expect(statusReads).toBe(workerStatus+1)
  expect(currentReads).toBe(workerCurrent+1)
  expect(tray.overseerAction('dismiss',{id:'missing'})).toBe(false)
  expect(tray.overseerAction('send',{id:'d1',text:'   '})).toBe(false)
  expect(actions).toEqual([])
  expect(await tray.overseerAction('dismiss',{id:'d1'})).toMatchObject({ok:true})
  await until(()=>actions.length===1)
  expect(actions[0]).toEqual({action:'dismiss',coordinatorId:'one',generation:1,id:'d1'})
  expect(await tray.overseerAction('send',{id:'d1',text:'edited advice'})).toMatchObject({ok:true})
  await until(()=>actions.length===2)
  expect(actions[1]).toEqual({action:'send',coordinatorId:'one',generation:1,id:'d1',text:'edited advice'})
  current={...current,history:[decision({action:'queued'})]}
  push({type:'update',overseer:true})
  await until(()=>overseer.at(-1)?.history[0]?.action==='queued')
  expect(tray.overseerAction('send',{id:'d1',text:'again'})).toBe(false)
  expect(tray.overseerAction('dismiss',{id:'d1'})).toBe(false)
  expect(actions).toHaveLength(2)
  current={...current,history:[decision()],usage:{calls:3,tokens:1500,cost:0.03,latencyMs:500}}
  push({type:'update',overseer:true})
  await until(()=>overseer.at(-1)?.usage.calls===3)
  status={enabled:false}
  push({type:'update',overseer:true})
  await until(()=>overseer.at(-1)===null)
  const readsAfterDisable=currentReads
  const statusBefore=statusReads
  push({type:'update'})
  push({type:'update',overseer:true})
  await until(()=>statusReads>statusBefore)
  await tick()
  expect(statusReads).toBe(statusBefore+1)
  expect(currentReads).toBe(readsAfterDisable)
  status={enabled:false,mode:'advise'}
  current={...current,state:'paused'}
  push({type:'update',overseer:true})
  await until(()=>overseer.at(-1)?.state==='paused')
  expect(tray.overseerAction('review')).toBe(false)
  expect(await tray.overseerAction('resume')).toMatchObject({ok:true})
  await until(()=>actions.length===3)
  expect(actions[2]).toEqual({action:'resume',coordinatorId:'one',generation:1})
  status={enabled:true,mode:'advise'}
  current={...current,generation:2,state:'active'}
  rebind({generation:2})
  await until(()=>overseer.at(-1)?.generation===2)
  expect(overseer.some(item=>item===null)).toBe(true)
  rebind({readOnly:true})
  await until(()=>overseer.at(-1)?.generation===2&&tray.readOnly)
  expect(tray.overseerAction('pause')).toBe(false)
 }finally{
  await close()
 }
})

test('tray session uses a review-sized deadline only for manual reviews',async()=>{
 const current=snapshot()
 let pendingAction:((response:Response)=>void)|undefined
 const {tray,start,close}=overseerTray({
  current:()=>Response.json(current),
  action(){
   const {promise,resolve}=Promise.withResolvers<Response>()
   pendingAction=resolve
   return promise
  }
 })
 const timeouts:number[]=[]
 const timeout=AbortSignal.timeout.bind(AbortSignal)
 const spy=spyOn(AbortSignal,'timeout').mockImplementation((ms?:number)=>{if(typeof ms==='number'){timeouts.push(ms);return timeout(ms)}return timeout(0)})
 try{
  await start()
  timeouts.length=0
  const review=tray.overseerAction('review')
  await until(()=>!!pendingAction)
  expect(timeouts).toContain(130000)
  pendingAction!(Response.json(snapshot()))
  expect(await review).toMatchObject({ok:true})
  pendingAction=undefined
  timeouts.length=0
  const dismiss=tray.overseerAction('dismiss',{id:'d1'})
  await until(()=>!!pendingAction)
  expect(timeouts).toContain(6000)
  expect(timeouts).not.toContain(130000)
  pendingAction!(Response.json(snapshot({history:[decision({action:'dismissed'})]})))
  expect(await dismiss).toMatchObject({ok:true})
 }finally{
  spy.mockRestore()
  await close()
 }
})

test('inline overseer sends wait for the action response and keep the draft on rejection',async()=>{
 const {p,calls,nodes,sync,click,settle}=mountPendingSend()
 sync()
 expect(nodes.get(OVERSEER_EDITOR_ID)?.p?.text).toBe('Edited advice')
 click('orch.overseer.card.send','overseer.send')
 sync()
 expect(calls).toEqual([['send',{id:'d1',text:'Edited advice'}]])
 expect(nodes.get(OVERSEER_EDITOR_ID)?.p).toMatchObject({text:'Edited advice',readonly:true})
 expect(nodes.get('orch.overseer.card.send')?.p?.text).toBe('Sending…')
 expect(nodes.has('orch.overseer.card.cancel')).toBe(false)
 click('orch.overseer.card.send','overseer.send')
 click('orch.overseer.card.cancel','overseer.cancel')
 expect(calls).toHaveLength(1)
 p.setOverseer(snapshot({usage:{calls:3,tokens:1300,cost:0.03,latencyMs:500}}))
 sync()
 expect(nodes.get(OVERSEER_EDITOR_ID)?.p?.text).toBe('Edited advice')
 expect(nodes.get(OVERSEER_EDITOR_ID)?.p?.readonly).toBe(true)
 settle({ok:false,error:'stale overseer generation'})
 await tick();await tick()
 sync()
 expect(nodes.get(OVERSEER_EDITOR_ID)?.p?.text).toBe('Edited advice')
 expect(nodes.get(OVERSEER_EDITOR_ID)?.p?.readonly).not.toBe(true)
 expect(nodes.get('orch.overseer.card.send')?.p?.text).toBe('Send')
 expect(nodes.get('orch.overseer.card.actionError')?.p?.text).toBe('stale overseer generation')
 click('orch.overseer.card.send','overseer.send')
 expect(calls).toHaveLength(2)
 expect(calls[1]).toEqual(['send',{id:'d1',text:'Edited advice'}])
 settle({ok:true,delivery:'queued',snapshot:snapshot({history:[decision({action:'queued'})]})})
 await tick();await tick()
 sync()
 expect(nodes.has(OVERSEER_EDITOR_ID)).toBe(false)
 expect(nodes.get('orch.overseer.card.receipt')?.p?.text).toBe('Delivery: queued')
})

test('inline overseer keeps an active draft when a newer finding arrives',()=>{
 const older=decision({id:'d1',at:100,message:'Older advice'})
 const newer=decision({id:'d2',at:200,message:'Newer advice'})
 const {p,calls,nodes,sync,click,edit}=mountOverseer(snapshot({history:[older]}))
 click('orch.overseer.card.edit','overseer.edit=d1')
 edit('My unsent draft',12)
 p.setOverseer(snapshot({history:[newer,older]}))
 sync()
 expect(nodes.get('orch.overseer.card.message')?.p?.text).toBe('Older advice')
 expect(nodes.get(OVERSEER_EDITOR_ID)?.p?.text).toBe('My unsent draft')
 expect(nodes.has('orch.overseer.card.edit')).toBe(false)
 click('orch.overseer.card.edit','overseer.edit=d2')
 sync()
 expect(nodes.get(OVERSEER_EDITOR_ID)?.p?.text).toBe('My unsent draft')
 click('orch.overseer.card.send','overseer.send')
 expect(calls).toEqual([['send',{id:'d1',text:'My unsent draft'}]])
})

test('inline overseer keeps a paged-out draft and lets the broker reject a stale send',async()=>{
 const older=decision({id:'d1',at:100,message:'Older advice'})
 const newer=decision({id:'d2',at:200,message:'Newer advice'})
 const {p,calls,nodes,sync,click,edit}=mountOverseer(snapshot({history:[older]}),async()=>({ok:false,error:'overseer decision is not actionable'}))
 click('orch.overseer.card.edit','overseer.edit=d1')
 edit('My unsent draft',12)
 p.setOverseer(snapshot({history:[newer],pendingCount:2}))
 sync()
 expect(nodes.get(OVERSEER_EDITOR_ID)?.p?.text).toBe('My unsent draft')
 click('orch.overseer.card.send','overseer.send')
 await tick();await tick()
 sync()
 expect(calls).toEqual([['send',{id:'d1',text:'My unsent draft'}]])
 expect(nodes.get(OVERSEER_EDITOR_ID)?.p?.text).toBe('My unsent draft')
 expect(nodes.get(OVERSEER_EDITOR_ID)?.p?.readonly).not.toBe(true)
 expect(nodes.get('orch.overseer.card.actionError')?.p?.text).toBe('overseer decision is not actionable')
})

test('inline overseer send ignores a response after the binding switches',async()=>{
 const {p,calls,nodes,sync,click,settle}=mountPendingSend()
 click('orch.overseer.card.send','overseer.send')
 sync()
 expect(nodes.get(OVERSEER_EDITOR_ID)?.p?.text).toBe('Edited advice')
 expect(calls).toHaveLength(1)
 p.setOverseer(snapshot({coordinatorId:'two',generation:2,history:[decision({id:'d2',coordinatorId:'two',generation:2,message:'New advice'})]}))
 sync()
 expect(nodes.has(OVERSEER_EDITOR_ID)).toBe(false)
 settle({ok:true,delivery:'queued',snapshot:snapshot({history:[decision({action:'queued'})]})})
 await tick();await tick()
 sync()
 expect(nodes.has('orch.overseer.card.receipt')).toBe(false)
 expect(nodes.has('orch.overseer.card.actionError')).toBe(false)
 expect(nodes.get('orch.overseer.card.message')?.p?.text).toBe('New advice')
 click('orch.overseer.card.edit','overseer.edit=d2')
 sync()
 expect(nodes.get(OVERSEER_EDITOR_ID)?.p?.text).toBe('New advice')
})

test('tray session overseer actions await real responses, dedupe sends and ignore stale binding updates',async()=>{
 let current=snapshot()
 const actions:unknown[]=[]
 let currentReads=0,currentCompleted=0
 let holdCurrent=false
 let pendingCurrent:((response:Response)=>void)|undefined
 let pendingAction:((response:Response)=>void)|undefined
 let actionMode:'defer'|'reject'='defer'
 const {tray,overseer,push,rebind,start,close}=overseerTray({
  current(){
   currentReads++
   if(!holdCurrent)return Response.json(current)
   const {promise,resolve}=Promise.withResolvers<Response>()
   pendingCurrent=response=>{currentCompleted++;resolve(response)}
   return promise
  },
  async action(req){
   actions.push(await req.json())
   if(actionMode==='reject')return Response.json({error:'stale overseer generation'},{status:409})
   const {promise,resolve}=Promise.withResolvers<Response>()
   pendingAction=resolve
   return promise
  }
 })
 try{
  await start()
  const first=tray.overseerAction('send',{id:'d1',text:'edited advice'})
  const second=tray.overseerAction('send',{id:'d1',text:'edited advice'})
  expect(first).toBeInstanceOf(Promise)
  expect(second).toBe(first)
  await until(()=>!!pendingAction&&actions.length===1)
  expect(actions[0]).toEqual({action:'send',coordinatorId:'one',generation:1,id:'d1',text:'edited advice'})
  expect(overseer.at(-1)?.history[0]?.action).toBe('pending')
  pendingAction!(Response.json({...snapshot({history:[decision({action:'queued'})]}),delivery:'queued'}))
  expect(await first).toMatchObject({ok:true,delivery:'queued'})
  await until(()=>overseer.at(-1)?.history[0]?.action==='queued')
  current=snapshot()
  push({type:'update',overseer:true})
  await until(()=>overseer.at(-1)?.history[0]?.action==='pending')
  holdCurrent=true
  const readsBefore=currentReads
  push({type:'update',overseer:true})
  await until(()=>currentReads>readsBefore&&!!pendingCurrent)
  pendingAction=undefined
  const racing=tray.overseerAction('send',{id:'d1',text:'racing advice'})
  await until(()=>!!pendingAction&&actions.length===2)
  pendingAction!(Response.json({...snapshot({history:[decision({action:'queued'})]}),delivery:'queued'}))
  expect(await racing).toMatchObject({ok:true,delivery:'queued'})
  await until(()=>overseer.at(-1)?.history[0]?.action==='queued')
  const completed=currentCompleted
  pendingCurrent!(Response.json(snapshot()))
  await until(()=>currentCompleted>completed)
  await tick();await tick()
  expect(overseer.at(-1)?.history[0]?.action).toBe('queued')
  holdCurrent=false
  current=snapshot()
  push({type:'update',overseer:true})
  await until(()=>overseer.at(-1)?.history[0]?.action==='pending')
  actionMode='reject'
  expect(await tray.overseerAction('send',{id:'d1',text:'rejected advice'})).toEqual({ok:false,error:'stale overseer generation',stale:true})
  expect(overseer.at(-1)?.history[0]?.action).toBe('pending')
  actionMode='defer'
  pendingAction=undefined
  const stale=tray.overseerAction('send',{id:'d1',text:'old binding advice'})
  await until(()=>!!pendingAction&&actions.length===4)
  current=snapshot({generation:2})
  rebind({generation:2})
  await until(()=>overseer.at(-1)?.generation===2)
  const before=overseer.length
  pendingAction!(Response.json({...snapshot({history:[decision({action:'queued'})]}),delivery:'queued'}))
  expect(await stale).toMatchObject({ok:false,stale:true})
  await tick();await tick()
  expect(overseer.length).toBe(before)
  expect(overseer.at(-1)?.generation).toBe(2)
 }finally{
  await close()
 }
})

test('tray session forwards retained off-page sends to the broker and surfaces broker rejection',async()=>{
 const current=snapshot({history:[decision({id:'d2',at:200,message:'Newer advice'})],pendingCount:2})
 const actions:unknown[]=[]
 let accept=false
 const {tray,overseer,start,close}=overseerTray({
  current:()=>Response.json(current),
  async action(req){
   actions.push(await req.json())
   if(!accept)return Response.json({error:'overseer decision is not actionable'},{status:400})
   return Response.json({...snapshot({history:[decision({action:'queued'})]}),delivery:'queued'})
  }
 })
 try{
  await start()
  expect(tray.overseerAction('dismiss',{id:'d1'})).toBe(false)
  expect(tray.overseerAction('send',{id:'d1',text:'   '})).toBe(false)
  expect(tray.overseerAction('send',{id:'',text:'Retained draft'})).toBe(false)
  expect(actions).toEqual([])
  expect(await tray.overseerAction('send',{id:'d1',text:'Retained draft'})).toEqual({ok:false,error:'overseer decision is not actionable'})
  expect(actions).toEqual([{action:'send',coordinatorId:'one',generation:1,id:'d1',text:'Retained draft'}])
  expect(overseer.at(-1)?.history.map(item=>item.id)).toEqual(['d2'])
  accept=true
  expect(await tray.overseerAction('send',{id:'d1',text:'Retained draft'})).toMatchObject({ok:true,delivery:'queued'})
  await until(()=>actions.length===2)
  expect(actions[1]).toEqual({action:'send',coordinatorId:'one',generation:1,id:'d1',text:'Retained draft'})
  await until(()=>overseer.at(-1)?.history[0]?.action==='queued')
 }finally{
  await close()
 }
})
