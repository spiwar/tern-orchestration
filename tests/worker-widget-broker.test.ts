import {afterEach,expect,test} from 'bun:test'
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'
import type {CoordinatorBinding,WidgetRecord,WorkerPin,WorkerRecord,WorkerView} from '../src/types'

let dir:string|undefined,broker:Broker|undefined
const readers:ReadableStreamDefaultReader<string>[]=[]

afterEach(async()=>{
 try{
  for(const reader of readers.splice(0))await reader.cancel().catch(()=>{})
 }finally{
  try{
   await broker?.stop()
  }finally{
   if(dir)rmSync(dir,{recursive:true,force:true})
   dir=undefined;broker=undefined
  }
 }
})

async function start(existing?:string){
 const dataDir=existing??(dir=mkdtempSync(join(tmpdir(),'orch-worker-widget-')))
 writeFileSync(join(dataDir,'settings.json'),JSON.stringify({agents:{custom:[{id:'handoff-test',command:process.execPath}]}}))
 broker=new Broker({dataDir,settingsPath:join(dataDir,'settings.json'),runtimeFactory:()=>({async start(){},async stop(){}})})
 return broker.start()
}

function attach(b:Broker,pane='owner',sessionId='Owner',provider='codex',windowKey=`win-${pane}`){
 return b.attachCoordinator({pane,windowKey,connection:`conn-${pane}`,provider,sessionId,cwd:dir})
}

function call(b:Broker,path:string,init:{token?:string;binding?:CoordinatorBinding;method?:string;body?:unknown;headers?:Record<string,string>}={}){
 const headers:Record<string,string>={
  ...(init.token?{authorization:`Bearer ${init.token}`}:{}),
  ...(init.binding?{'x-tern-pane':init.binding.pane,'x-tern-connection':init.binding.connection,'x-tern-generation':String(init.binding.generation)}:{}),
  ...(init.body!==undefined?{'content-type':'application/json'}:{}),
  ...(init.headers??{}),
 }
 return b.fetch(new Request(b.url+path,{method:init.method??(init.body===undefined?'GET':'POST'),headers,body:init.body===undefined?undefined:JSON.stringify(init.body)}))
}

function workerWithDispatch(b:Broker,owner?:CoordinatorBinding,fields:Partial<WorkerRecord>={}){
 const worker=b.store.createWorker({coordinatorId:owner?.id,pane:owner?.pane??'legacy',windowKey:owner?.windowKey??'legacy-win',cwd:dir!,task:'Widget work',status:'running',...fields})
 const token=crypto.randomUUID()
 const dispatch=b.store.createDispatch({workerId:worker.id,task:worker.task,token})
 return {worker,dispatch,token}
}

function create(b:Broker,token:string,workerId:string,dispatchId:string,input:object){
 return call(b,'/api/worker/widgets',{token,body:{...input,worker_id:workerId,dispatch_id:dispatchId}})
}

async function openStream(b:Broker,path:string,binding?:CoordinatorBinding){
 const response=await call(b,path,{token:b.token,binding})
 expect(response.status).toBe(200)
 const reader=response.body!.pipeThrough(new TextDecoderStream()).getReader()
 readers.push(reader)
 let buffer=''
 const next=async(predicate?:(event:any)=>boolean)=>{
  while(true){
   const end=buffer.indexOf('\n')
   if(end>=0){
    const event=JSON.parse(buffer.slice(0,end))
    buffer=buffer.slice(end+1)
    if(!predicate||predicate(event))return event
    continue
   }
   const {value,done}=await reader.read()
   if(done)throw new Error('stream ended before matching event')
   buffer+=value??''
  }
 }
 return {snapshot:await next(),next}
}

async function workerView(b:Broker,workerId:string,binding?:CoordinatorBinding){
 const response=await call(b,`/api/workers/${workerId}/view`,{token:b.token,binding})
 expect(response.status).toBe(200)
 return await response.json() as WorkerView
}

const doc={kind:'doc',title:'Draft',spec:{text:'Review'}}
const html={kind:'html',title:'Poll',html:'<button>Vote</button>'}

test('worker widgets stay inline and standalone widgets cannot be promoted or opened',async()=>{
 const b=await start()
 const {worker,dispatch,token}=workerWithDispatch(b)
 const response=await create(b,token,worker.id,dispatch.id,{...html,placement:'side'})
 expect(response.status).toBe(200)
 const receipt=await response.json()
 expect(receipt).toEqual({ok:true,widget_id:expect.stringMatching(/^a_[0-9a-f]{16}$/),kind:'html',title:'Poll',placement:'inline'})
 expect(receipt).not.toHaveProperty('url')
 expect(JSON.stringify(receipt)).not.toContain(token)
 const record=b.store.getWidget(receipt.widget_id)!
 expect(record).toMatchObject({workerId:worker.id,dispatchId:dispatch.id,placement:'inline',generation:0,pane:worker.pane,windowKey:worker.windowKey})
 expect(record.coordinatorId).toBeUndefined()
 expect(record.promoted).toBeUndefined()
 expect(record.actionToken).toMatch(/^[a-f0-9]{32}$/)
 const view=await workerView(b,worker.id)
 expect(view.widgets?.map(w=>w.id)).toEqual([receipt.widget_id])
 expect(view.widgets?.[0]).toMatchObject({workerId:worker.id,dispatchId:dispatch.id,placement:'inline',generation:0})
 for(const field of ['actionToken','htmlPath','brokerEpoch'])expect(view.widgets?.[0]).not.toHaveProperty(field)
 expect(JSON.stringify(view)).not.toContain(record.actionToken!)
 const grantUrl=view.widgets?.[0].url!
 expect(grantUrl).toStartWith(b.url+'/artifacts/'+receipt.widget_id+'?grant=')
 const grantPage=await (await fetch(grantUrl)).text()
 expect(grantPage).toContain('window.ternWidget')
 expect(grantPage).toContain(record.actionToken!)
 expect(grantPage).not.toContain(b.token)
 expect(await (await fetch(b.url+'/artifacts/'+receipt.widget_id)).text()).not.toContain('ternWidget')
 const owner=attach(b)
 for(const [path,init] of [
  ['/api/widgets',{body:{kind:'reference',widget_id:receipt.widget_id}}],
  [`/api/widgets/${receipt.widget_id}`,{}],
  [`/api/widgets/${receipt.widget_id}/open`,{body:{}}],
 ] as const)expect((await call(b,path,{token:b.token,binding:owner,...init})).status).toBe(403)
 expect((await call(b,`/api/widgets/${receipt.widget_id}`,{token:b.token})).status).toBe(403)
 b.finish(worker.id,dispatch.id,'done')
 const settled=await workerView(b,worker.id)
 expect(settled.widgets?.[0].url).toBe(b.url+'/artifacts/'+receipt.widget_id)
 expect(await (await fetch(settled.widgets?.[0].url!)).text()).not.toContain('ternWidget')
})

test('worker widget route requires an active worker capability and validates input',async()=>{
 const b=await start()
 const owner=attach(b)
 const worker=b.store.createWorker({coordinatorId:owner.id,pane:owner.pane,windowKey:owner.windowKey,cwd:dir!,task:'Active',status:'running'})
 const staleToken=crypto.randomUUID(),activeToken=crypto.randomUUID()
 const stale=b.store.createDispatch({workerId:worker.id,task:'Old',token:staleToken})
 const active=b.store.createDispatch({workerId:worker.id,task:'Current',token:activeToken})
 const other=workerWithDispatch(b,owner)
 expect((await create(b,activeToken,worker.id,active.id,doc)).status).toBe(200)
 expect((await create(b,staleToken,worker.id,stale.id,doc)).status).toBe(403)
 expect((await create(b,activeToken,worker.id,stale.id,doc)).status).toBe(403)
 expect((await create(b,activeToken,other.worker.id,active.id,doc)).status).toBe(403)
 expect((await call(b,'/api/worker/widgets',{token:b.token,binding:owner,body:{...doc,worker_id:worker.id,dispatch_id:active.id}})).status).toBe(403)
 expect((await call(b,'/api/worker/widgets',{token:b.hostToken,body:{...doc,worker_id:worker.id,dispatch_id:active.id}})).status).toBe(403)
 expect((await call(b,'/api/worker/widgets',{body:{...doc,worker_id:worker.id,dispatch_id:active.id}})).status).toBe(401)
 expect((await call(b,'/api/worker/widgets',{token:activeToken,method:'GET'})).status).toBe(405)
 expect((await call(b,'/api/worker/widgets',{token:activeToken,body:doc})).status).toBe(403)
 expect((await call(b,'/api/widgets',{token:activeToken,binding:owner,body:{kind:'reference',widget_id:'a_0123456789abcdef'}})).status).toBe(403)
 expect((await call(b,'/api/widgets/a_0123456789abcdef',{token:activeToken})).status).toBe(403)
 for(const input of [
  {kind:'reference',widget_id:'a_0123456789abcdef'},
  {kind:'web',title:'Bad'},
  {kind:'doc',title:''},
  {kind:'view',title:'View',spec:{k:'col',c:[{k:'web'}]}},
 ])expect((await create(b,activeToken,worker.id,active.id,input)).status).toBe(400)
 expect(b.store.workerWidgets(worker.id)).toHaveLength(1)
 b.finish(worker.id,active.id,'done')
 expect((await create(b,activeToken,worker.id,active.id,doc)).status).toBe(403)
 expect(b.store.workerWidgets(worker.id)).toHaveLength(1)
 const followToken=crypto.randomUUID()
 const follow=b.store.createDispatch({workerId:worker.id,task:'Follow-up',token:followToken})
 expect((await create(b,followToken,worker.id,follow.id,{...doc,title:'Follow-up'})).status).toBe(200)
 const view=await workerView(b,worker.id,owner)
 expect(view.widgets?.map(w=>w.title)).toEqual(['Draft','Follow-up'])
 expect(view.widgets?.map(w=>w.dispatchId)).toEqual([active.id,follow.id])
})

test('reference promotes worker widgets in place and viewers receive redacted grants',async()=>{
 const b=await start()
 const owner=attach(b)
 const viewer=attach(b,'viewer','Owner','codex','win-viewer')
 expect(viewer.readOnly).toBe(true)
 const other=attach(b,'other','Other','codex','win-other')
 const {worker,dispatch,token}=workerWithDispatch(b,owner)
 const ownCoordinatorWidget=b.createWidget({...doc,title:'Own'},owner).widget_id
 const ownerLive=await openStream(b,'/tray/stream',owner)
 const [htmlReceipt,docReceipt]=await Promise.all([
  create(b,token,worker.id,dispatch.id,{...html,placement:'side'}).then(response=>response.json()),
  create(b,token,worker.id,dispatch.id,doc).then(response=>response.json()),
 ])
 expect(await ownerLive.next()).toEqual({type:'worker_dirty',workerId:worker.id})
 expect(b.store.pendingWakesForCoordinator(owner.id)).toEqual([])
 expect(b.store.widgetsFor({coordinatorId:owner.id},20,true).map(w=>w.id)).toEqual([ownCoordinatorWidget])
 const viewerLive=await openStream(b,'/tray/stream',viewer)
 const otherEvents:any[]=[]
 b.traySubs.set(other.pane,new Set([(event:any)=>otherEvents.push(event)]))
 const win:any[]=[]
 b.winSubs.set(owner.windowKey,new Set([(event:any)=>win.push(event)]))
 const reference=(payload:Record<string,unknown>,binding?:CoordinatorBinding)=>call(b,'/api/widgets',{token:b.token,binding,body:{kind:'reference',...payload}})
 const storedBefore=b.store.getWidget(docReceipt.widget_id)!
 const first=await reference({widget_id:docReceipt.widget_id,title:'Ignored',summary:'Ignored',spec:{text:'Forged'},pane:'other',window_key:'other'},owner)
 expect(first.status).toBe(200)
 expect(await first.json()).toEqual({ok:true,widget_id:docReceipt.widget_id,kind:'doc',title:'Draft',placement:'inline'})
 const promotedDoc=b.store.getWidget(docReceipt.widget_id)!
 expect(promotedDoc).toMatchObject({promoted:true,placement:'inline',workerId:worker.id,dispatchId:dispatch.id,spec:{text:'Review'}})
 expect(promotedDoc.createdAt).toBe(storedBefore.createdAt)
 const docEvent=await ownerLive.next(e=>e.type==='render_widget')
 expect(docEvent).toMatchObject({type:'render_widget',widget:{id:docReceipt.widget_id,workerId:worker.id,dispatchId:dispatch.id,kind:'doc',title:'Draft',placement:'inline',promoted:true,coordinatorId:owner.id,pane:owner.pane,windowKey:owner.windowKey,spec:{text:'Review'}}})
 for(const field of ['actionToken','htmlPath','brokerEpoch'])expect(docEvent.widget).not.toHaveProperty(field)
 const viewerDoc=await viewerLive.next(e=>e.type==='render_widget')
 expect(viewerDoc).toMatchObject({type:'render_widget',widget:{id:docReceipt.widget_id,workerId:worker.id,dispatchId:dispatch.id,kind:'doc',title:'Draft',placement:'inline',promoted:true,pane:viewer.pane,windowKey:viewer.windowKey}})
 expect(win).toEqual([])
 expect((await reference({widget_id:docReceipt.widget_id},owner)).status).toBe(200)
 expect(b.store.workerWidgets(worker.id).filter(w=>w.id===docReceipt.widget_id)).toHaveLength(1)
 const htmlInline=await reference({widget_id:htmlReceipt.widget_id},owner)
 expect(await htmlInline.json()).toEqual({ok:true,widget_id:htmlReceipt.widget_id,kind:'html',title:'Poll',placement:'inline',url:b.url+'/artifacts/'+htmlReceipt.widget_id})
 const ownerInline=await ownerLive.next(e=>e.type==='render_widget')
 expect(ownerInline).toMatchObject({type:'render_widget',widget:{id:htmlReceipt.widget_id,kind:'html',promoted:true,placement:'inline',pane:owner.pane,windowKey:owner.windowKey}})
 expect(String(ownerInline.widget.url)).toContain(`/artifacts/${htmlReceipt.widget_id}?grant=`)
 const viewerInline=await viewerLive.next(e=>e.type==='render_widget')
 expect(viewerInline).toMatchObject({type:'render_widget',widget:{id:htmlReceipt.widget_id,kind:'html',promoted:true,placement:'inline',pane:viewer.pane,windowKey:viewer.windowKey}})
 expect(viewerInline.widget.url).toBe(b.url+'/artifacts/'+htmlReceipt.widget_id)
 expect(win).toEqual([])
 expect((await reference({widget_id:htmlReceipt.widget_id,placement:'side'},owner)).status).toBe(200)
 const ownerSide=await ownerLive.next(e=>e.type==='render_widget')
 expect(ownerSide).toMatchObject({type:'render_widget',widget:{id:htmlReceipt.widget_id,kind:'html',placement:'side',promoted:true}})
 expect(String(ownerSide.widget.url)).toContain('?grant=')
 const viewerSide=await viewerLive.next(e=>e.type==='render_widget')
 expect(viewerSide).toMatchObject({type:'render_widget',widget:{id:htmlReceipt.widget_id,placement:'side'}})
 expect(viewerSide.widget.url).toBe(b.url+'/artifacts/'+htmlReceipt.widget_id)
 expect(win).toEqual([{type:'open_widget',widget:expect.objectContaining({id:htmlReceipt.widget_id,kind:'html',placement:'side'}),node:undefined}])
 expect(String(win[0].widget.url)).toContain('?grant=')
 expect((await reference({widget_id:htmlReceipt.widget_id,placement:'side'},owner)).status).toBe(200)
 expect((await reference({widget_id:htmlReceipt.widget_id,placement:'inline'},owner)).status).toBe(200)
 expect(await ownerLive.next(e=>e.type==='render_widget')).toMatchObject({type:'render_widget',widget:{id:htmlReceipt.widget_id,placement:'inline'}})
 await viewerLive.next(e=>e.type==='render_widget')
 expect(win).toHaveLength(1)
 expect(b.store.getWidget(htmlReceipt.widget_id)).toMatchObject({promoted:true,placement:'inline',workerId:worker.id})
 const htmlRecord=b.store.getWidget(htmlReceipt.widget_id)!
 const viewerReadResponse=await call(b,`/api/widgets/${htmlReceipt.widget_id}`,{token:b.token,binding:viewer})
 expect(viewerReadResponse.status).toBe(200)
 const viewerRead=await viewerReadResponse.json()
 expect(viewerRead).toMatchObject({id:htmlReceipt.widget_id,workerId:worker.id,dispatchId:dispatch.id,promoted:true,placement:'inline'})
 expect(viewerRead.url).toBe(b.url+'/artifacts/'+htmlReceipt.widget_id)
 for(const field of ['actionToken','htmlPath','brokerEpoch'])expect(viewerRead).not.toHaveProperty(field)
 const ownerWorker=await workerView(b,worker.id,owner)
 expect(ownerWorker.widgets?.map(w=>w.id)).toEqual([htmlReceipt.widget_id,docReceipt.widget_id])
 expect(ownerWorker.widgets?.every(w=>w.placement==='inline')).toBe(true)
 expect(JSON.stringify(ownerWorker)).not.toContain(htmlRecord.actionToken!)
 const viewerWorker=await workerView(b,worker.id,viewer)
 expect(viewerWorker.widgets?.find(w=>w.id===htmlReceipt.widget_id)?.url).toBe(b.url+'/artifacts/'+htmlReceipt.widget_id)
 const viewerSnapshot=(await openStream(b,'/tray/stream',viewer)).snapshot
 expect(viewerSnapshot.widgets.find((w:WidgetRecord)=>w.id===htmlReceipt.widget_id).url).toBe(b.url+'/artifacts/'+htmlReceipt.widget_id)
 const ownerSnapshot=(await openStream(b,'/tray/stream',owner)).snapshot
 const ownerSnapshotWidget=ownerSnapshot.widgets.find((w:WidgetRecord)=>w.id===htmlReceipt.widget_id)
 expect(ownerSnapshotWidget.url).toContain('?grant=')
 expect(JSON.stringify(ownerSnapshotWidget)).not.toContain(htmlRecord.actionToken!)
 expect(JSON.stringify(viewerSnapshot)).not.toContain(htmlRecord.actionToken!)
 expect(JSON.stringify(viewerSnapshot)).not.toContain(htmlRecord.htmlPath!)
 expect(JSON.stringify(viewerSnapshot)).not.toContain(b.token)
 const viewerArtifact=await (await fetch(viewerRead.url)).text()
 expect(viewerArtifact).not.toContain('ternWidget')
 expect(viewerArtifact).not.toContain(htmlRecord.actionToken!)
 const ownerGrant=new URL(ownerSnapshotWidget.url).searchParams.get('grant')!
 expect(ownerGrant).toMatch(/^[a-f0-9]{64}$/)
 expect(ownerGrant).not.toBe(htmlRecord.actionToken)
 const ownerPage=await (await fetch(ownerSnapshotWidget.url)).text()
 expect(ownerPage).toContain('window.ternWidget')
 expect(ownerPage).toContain(htmlRecord.actionToken!)
 expect(ownerPage).not.toContain(b.token)
 const tampered=await (await fetch(ownerSnapshotWidget.url.slice(0,-1)+(ownerGrant.endsWith('0')?'1':'0'))).text()
 expect(tampered).not.toContain('ternWidget')
 expect(tampered).not.toContain(htmlRecord.actionToken!)
 expect((await call(b,`/api/widgets/${docReceipt.widget_id}`,{token:b.token,binding:owner})).status).toBe(200)
 expect((await call(b,`/api/widgets/${docReceipt.widget_id}`,{token:b.token,binding:viewer})).status).toBe(200)
 expect((await call(b,`/api/widgets/${docReceipt.widget_id}/open`,{token:b.token,binding:viewer,body:{}})).status).toBe(403)
 expect((await call(b,`/api/widgets/${docReceipt.widget_id}`,{token:b.token,binding:other})).status).toBe(403)
 expect((await call(b,`/api/widgets/${docReceipt.widget_id}`,{token:b.token})).status).toBe(403)
 expect((await call(b,`/api/widgets/${docReceipt.widget_id}`,{token:b.hostToken})).status).toBe(403)
 expect((await call(b,`/api/widgets/${docReceipt.widget_id}/open`,{token:b.token,binding:other,body:{}})).status).toBe(403)
 expect((await call(b,`/api/widgets/${docReceipt.widget_id}/open`,{token:b.token,binding:owner,body:{}})).status).toBe(200)
 for(const [payload,binding,status] of [
  [{widget_id:'a_0000000000000000'},owner,404],
  [{widget_id:'bad'},owner,400],
  [{widget_id:docReceipt.widget_id,placement:'top'},owner,400],
  [{widget_id:ownCoordinatorWidget},owner,400],
  [{widget_id:docReceipt.widget_id},other,403],
  [{widget_id:docReceipt.widget_id},viewer,403],
  [{widget_id:docReceipt.widget_id},undefined,403],
 ] as const)expect((await reference(payload,binding)).status).toBe(status)
 expect(otherEvents).toEqual([])
 expect(b.store.widgetsFor({coordinatorId:other.id},20,true)).toEqual([])
})

test('ownership transfer moves promoted widgets and live streams to the new coordinator and survives restart',async()=>{
 const b=await start()
 const source=attach(b,'source','Source')
 const target=attach(b,'target','Target')
 const {worker,dispatch,token}=workerWithDispatch(b,source)
 const promoted=await (await create(b,token,worker.id,dispatch.id,{kind:'chart',title:'Shared',spec:{kind:'bars',series:[{label:'A',value:2}]}})).json()
 const pending=await (await create(b,token,worker.id,dispatch.id,{kind:'doc',title:'Pending',spec:{text:'Promote later'}})).json()
 b.finish(worker.id,dispatch.id,'done')
 const reference=(payload:Record<string,unknown>,binding?:CoordinatorBinding)=>call(b,'/api/widgets',{token:b.token,binding,body:{kind:'reference',...payload}})
 expect((await reference({widget_id:promoted.widget_id},source)).status).toBe(200)
 const sourceLive=await openStream(b,'/tray/stream',source)
 const targetLive=await openStream(b,'/tray/stream',target)
 expect(sourceLive.snapshot.widgets.map((w:WidgetRecord)=>w.id)).toContain(promoted.widget_id)
 expect(targetLive.snapshot.widgets.map((w:WidgetRecord)=>w.id)).not.toContain(promoted.widget_id)
 expect(b.transferOwnership(source.id,target.id,false,[worker.id])).toContain(worker.id)
 expect(b.store.worker(worker.id)?.coordinatorId).toBe(target.id)
 const sourceRefresh=await sourceLive.next(e=>e.type==='update'&&Array.isArray(e.widgets))
 expect(sourceRefresh.widgets.map((w:WidgetRecord)=>w.id)).not.toContain(promoted.widget_id)
 const targetRefresh=await targetLive.next(e=>e.type==='update'&&Array.isArray(e.widgets))
 expect(targetRefresh.widgets.map((w:WidgetRecord)=>w.id)).toContain(promoted.widget_id)
 expect((await call(b,`/api/widgets/${promoted.widget_id}`,{token:b.token,binding:target})).status).toBe(200)
 expect((await call(b,`/api/widgets/${promoted.widget_id}`,{token:b.token,binding:source})).status).toBe(403)
 expect((await call(b,`/api/widgets/${promoted.widget_id}/open`,{token:b.token,binding:source,body:{}})).status).toBe(403)
 expect((await reference({widget_id:pending.widget_id},source)).status).toBe(403)
 expect(b.store.getWidget(pending.widget_id)?.promoted).toBeUndefined()
 expect((await reference({widget_id:pending.widget_id,placement:'auto'},target)).status).toBe(200)
 expect((await reference({widget_id:promoted.widget_id,placement:'inline'},target)).status).toBe(200)
 expect(b.store.getWidget(promoted.widget_id)).toMatchObject({promoted:true,placement:'inline',workerId:worker.id,dispatchId:dispatch.id})
 expect((await call(b,`/api/workers/${worker.id}/view`,{token:b.token,binding:source})).status).toBe(403)
 const targetView=await workerView(b,worker.id,target)
 expect(targetView.widgets?.map(w=>w.id)).toEqual([promoted.widget_id,pending.widget_id])
 expect(targetView.widgets?.every(w=>w.placement==='inline'&&w.workerId===worker.id&&w.dispatchId===dispatch.id)).toBe(true)
 const targetTray=(await openStream(b,'/tray/stream',target)).snapshot
 expect(targetTray.widgets.map((w:WidgetRecord)=>w.id).sort()).toEqual([promoted.widget_id,pending.widget_id].sort())
 expect(targetTray.widgets[0]).not.toHaveProperty('actionToken')
 const sourceTray=(await openStream(b,'/tray/stream',source)).snapshot
 expect(sourceTray.widgets).toEqual([])
 expect((await call(b,`/api/widgets/${pending.widget_id}`,{token:b.token,binding:source})).status).toBe(403)
 await b.stop();broker=undefined
 const next=await start(dir!)
 const rebound=next.attachCoordinator({pane:'target',windowKey:'win-target',connection:'conn-target',provider:'codex',sessionId:'Target',cwd:dir})
 expect(rebound.id).toBe(target.id)
 const restored=(await openStream(next,'/tray/stream',rebound)).snapshot
 expect(restored.widgets.map((w:WidgetRecord)=>w.id).sort()).toEqual([promoted.widget_id,pending.widget_id].sort())
 expect(restored.widgets[0]).not.toHaveProperty('actionToken')
 expect((await call(next,`/api/widgets/${promoted.widget_id}`,{token:next.token,binding:rebound})).status).toBe(200)
 const restoredView=await workerView(next,worker.id,rebound)
 expect(restoredView.widgets?.map(w=>w.id)).toEqual([promoted.widget_id,pending.widget_id])
})

test('promoted widgets restore after restart while unpromoted widgets stay promotable',async()=>{
 const b=await start()
 const owner=attach(b)
 const {worker,dispatch,token}=workerWithDispatch(b,owner)
 const kept=await (await create(b,token,worker.id,dispatch.id,{kind:'chart',title:'Kept',spec:{kind:'bars',series:[{label:'A',value:1}]}})).json()
 const later=await (await create(b,token,worker.id,dispatch.id,{kind:'doc',title:'Later',spec:{text:'Keep for now'}})).json()
 b.finish(worker.id,dispatch.id,'done')
 const reference=(payload:Record<string,unknown>,binding?:CoordinatorBinding)=>call(b,'/api/widgets',{token:b.token,binding,body:{kind:'reference',...payload}})
 expect((await reference({widget_id:kept.widget_id},owner)).status).toBe(200)
 expect(b.store.getWidget(kept.widget_id)?.promoted).toBe(true)
 expect(b.store.getWidget(later.widget_id)?.promoted).toBeUndefined()
 await b.stop();broker=undefined
 const next=await start(dir!)
 const rebound=attach(next)
 expect(rebound.id).toBe(owner.id)
 expect(next.store.getWidget(kept.widget_id)).toMatchObject({id:kept.widget_id,workerId:worker.id,dispatchId:dispatch.id,kind:'chart',title:'Kept',promoted:true,placement:'inline'})
 expect(next.store.getWidget(kept.widget_id)?.spec).toEqual({kind:'bars',series:[{label:'A',value:1}]})
 expect(next.store.getWidget(later.widget_id)).toMatchObject({id:later.widget_id,promoted:undefined})
 expect(next.store.workerWidgets(worker.id).map(w=>w.id)).toEqual([kept.widget_id,later.widget_id])
 const snapshot=(await openStream(next,'/tray/stream',rebound)).snapshot
 expect(snapshot.widgets.map((w:WidgetRecord)=>w.id)).toEqual([kept.widget_id])
 expect(snapshot.widgets[0]).toMatchObject({id:kept.widget_id,kind:'chart',title:'Kept',spec:{kind:'bars',series:[{label:'A',value:1}]}})
 for(const field of ['actionToken','htmlPath','brokerEpoch'])expect(snapshot.widgets[0]).not.toHaveProperty(field)
 expect((await call(next,`/api/widgets/${kept.widget_id}`,{token:next.token,binding:rebound})).status).toBe(200)
 const view=await workerView(next,worker.id,rebound)
 expect(view.widgets?.map(w=>w.id)).toEqual([kept.widget_id,later.widget_id])
 const referenceNext=(payload:Record<string,unknown>,binding?:CoordinatorBinding)=>call(next,'/api/widgets',{token:next.token,binding,body:{kind:'reference',...payload}})
 expect((await referenceNext({widget_id:later.widget_id},rebound)).status).toBe(200)
 expect(next.store.getWidget(later.widget_id)?.promoted).toBe(true)
 expect((await referenceNext({widget_id:kept.widget_id},rebound)).status).toBe(200)
 expect(next.store.workerWidgets(worker.id)).toHaveLength(2)
 const summary=await (await call(next,`/api/workers/${worker.id}/read?mark=false`,{token:next.token,binding:rebound})).json()
 expect(summary.widgets.map((w:{id:string})=>w.id)).toEqual([kept.widget_id,later.widget_id])
})

test('worker HTML grants bind to the current writable owner and revoke across transfer, reconnect and restart',async()=>{
 const b=await start()
 const owner=attach(b)
 const target=attach(b,'target','Target')
 const {worker,dispatch,token}=workerWithDispatch(b,owner)
 const receipt=await (await create(b,token,worker.id,dispatch.id,html)).json()
 const record=b.store.getWidget(receipt.widget_id)!
 const ownerView=await workerView(b,worker.id,owner)
 const ownerUrl=ownerView.widgets![0].url!
 const ownerGrant=new URL(ownerUrl).searchParams.get('grant')!
 expect(ownerGrant).toMatch(/^[a-f0-9]{64}$/)
 expect(ownerGrant).not.toBe(record.actionToken)
 const ownerPage=await (await fetch(ownerUrl)).text()
 expect(ownerPage).toContain('window.ternWidget')
 expect(ownerPage).toContain(record.actionToken!)
 const tampered=await (await fetch(ownerUrl.slice(0,-1)+(ownerGrant.endsWith('0')?'1':'0'))).text()
 expect(tampered).not.toContain('ternWidget')
 expect(tampered).not.toContain(record.actionToken!)
 const full=await (await create(b,token,worker.id,dispatch.id,{kind:'html',title:'Full',html:'<!doctype html><html><head><script>window.workerFirst="yes"</script></head><body>Full</body></html>'})).json()
 const fullView=await workerView(b,worker.id,owner)
 const fullWidget=fullView.widgets!.find(w=>w.id===full.widget_id)!
 const fullPage=await (await fetch(fullWidget.url!)).text()
 expect(fullPage.indexOf('window.ternWidget')).toBeGreaterThan(-1)
 expect(fullPage.indexOf('window.ternWidget')).toBeLessThan(fullPage.indexOf('window.workerFirst'))
 const fullInert=await (await fetch(b.url+'/artifacts/'+full.widget_id)).text()
 expect(fullInert).not.toContain('ternWidget')
 expect(fullInert).toContain('window.workerFirst')
 b.transferOwnership(owner.id,target.id,false,[worker.id])
 expect(await (await fetch(ownerUrl)).text()).not.toContain('ternWidget')
 expect(await (await fetch(ownerUrl)).text()).not.toContain(record.actionToken!)
 expect((await call(b,`/api/workers/${worker.id}/view`,{token:b.token,binding:owner})).status).toBe(403)
 const targetView=await workerView(b,worker.id,target)
 const targetUrl=targetView.widgets!.find(w=>w.id===receipt.widget_id)!.url!
 expect(targetUrl).toBe(b.url+'/artifacts/'+receipt.widget_id)
 expect(await (await fetch(targetUrl)).text()).not.toContain('ternWidget')
 expect(await (await fetch(targetUrl)).text()).not.toContain(record.actionToken!)
 const targetLive=await openStream(b,'/tray/stream',target)
 expect((await call(b,'/api/widgets',{token:b.token,binding:target,body:{kind:'reference',widget_id:receipt.widget_id}})).status).toBe(200)
 const promotedEvent=await targetLive.next(e=>e.type==='render_widget')
 expect(promotedEvent.widget.url).toBe(b.url+'/artifacts/'+receipt.widget_id)
 expect(await (await fetch(promotedEvent.widget.url)).text()).not.toContain('ternWidget')
 b.sessions.detach(target)
 const reconnected=b.attachCoordinator({provider:'codex',sessionId:'Target',connection:'reconnect',pane:target.pane,windowKey:target.windowKey,cwd:dir})
 expect(reconnected.id).toBe(target.id)
 expect(reconnected.generation).toBeGreaterThan(target.generation)
 expect(await (await fetch(targetUrl)).text()).not.toContain('ternWidget')
 const reconnectedUrl=(await workerView(b,worker.id,reconnected)).widgets!.find(w=>w.id===receipt.widget_id)!.url!
 expect(reconnectedUrl).toBe(b.url+'/artifacts/'+receipt.widget_id)
 expect(await (await fetch(reconnectedUrl)).text()).not.toContain('ternWidget')
 await b.stop();broker=undefined
 const next=await start(dir!)
 const rebound=next.attachCoordinator({provider:'codex',sessionId:'Target',connection:'rebound',pane:target.pane,windowKey:target.windowKey,cwd:dir})
 expect(rebound.id).toBe(target.id)
 const resumedUrl=(await workerView(next,worker.id,rebound)).widgets!.find(w=>w.id===receipt.widget_id)!.url!
 expect(resumedUrl).toBe(next.url+'/artifacts/'+receipt.widget_id)
 expect(await (await fetch(resumedUrl)).text()).not.toContain('ternWidget')
 const resumedSnapshot=(await openStream(next,'/tray/stream',rebound)).snapshot
 const resumedWidget=resumedSnapshot.widgets.find((w:WidgetRecord)=>w.id===receipt.widget_id)
 expect(resumedWidget.url).toBe(next.url+'/artifacts/'+receipt.widget_id)
 expect(await (await fetch(resumedWidget.url)).text()).not.toContain('ternWidget')
})

test('transfer refresh keeps coordinator widgets beyond the tray snapshot limit',async()=>{
 const b=await start()
 const source=attach(b,'source','Source')
 const target=attach(b,'target','Target')
 const {worker,dispatch,token}=workerWithDispatch(b,source)
 const moved=await (await create(b,token,worker.id,dispatch.id,{kind:'chart',title:'Moved',spec:{kind:'bars',series:[{label:'A',value:1}]}})).json()
 expect((await call(b,'/api/widgets',{token:b.token,binding:source,body:{kind:'reference',widget_id:moved.widget_id}})).status).toBe(200)
 const targetLive=await openStream(b,'/tray/stream',target)
 const coordinatorIds:string[]=[]
 for(let i=0;i<25;i++){
  const response=await call(b,'/api/widgets',{token:b.token,binding:target,body:{kind:'doc',title:`Coordinator ${i}`,spec:{text:`doc ${i}`}}})
  expect(response.status).toBe(200)
  const created=await response.json()
  coordinatorIds.push(created.widget_id)
  expect(await targetLive.next(e=>e.type==='render_widget')).toMatchObject({type:'render_widget',widget:{id:created.widget_id}})
 }
 expect(targetLive.snapshot.widgets.map((w:WidgetRecord)=>w.id)).not.toContain(moved.widget_id)
 expect(b.transferOwnership(source.id,target.id,false,[worker.id])).toContain(worker.id)
 const refresh=await targetLive.next(e=>e.type==='update'&&Array.isArray(e.widgets))
 const ids=refresh.widgets.map((w:WidgetRecord)=>w.id)
 expect(ids).toContain(moved.widget_id)
 for(const id of coordinatorIds)expect(ids).toContain(id)
})

test('handoff transfers widgets and parent pins onto existing streams and revokes the source',async()=>{
 const b=await start()
 const source=attach(b,'source','Source','agy','origin')
 const {worker,dispatch,token}=workerWithDispatch(b,source)
 const widget=await (await create(b,token,worker.id,dispatch.id,{kind:'chart',title:'Handoff chart',spec:{kind:'bars',series:[{label:'A',value:5}]}})).json()
 const parentPin={quote:'Handoff passage',badge:'Review',note:'Check'}
 const pinResponse=await call(b,'/api/worker/annotations',{token,body:{worker_id:worker.id,dispatch_id:dispatch.id,target:'coordinator',id:'parent-one',...parentPin}})
 expect(pinResponse.status).toBe(200)
 b.finish(worker.id,dispatch.id,'done')
 expect((await call(b,'/api/widgets',{token:b.token,binding:source,body:{kind:'reference',widget_id:widget.widget_id}})).status).toBe(200)
 const sourceLive=await openStream(b,'/tray/stream',source)
 expect(sourceLive.snapshot.widgets.map((w:WidgetRecord)=>w.id)).toContain(widget.widget_id)
 const sourceWindow=await openStream(b,'/window/stream?windowKey=origin')
 const pending=b.handoffSession({agent:'handoff-test',cwd:dir,transcript:[{role:'user',text:'Continue'}]},source)
 const launch=await sourceWindow.next(e=>e.type==='launch_handoff')
 const target=attach(b,'target','Target','handoff-test','destination')
 const targetLive=await openStream(b,'/tray/stream',target)
 expect(targetLive.snapshot.widgets.map((w:WidgetRecord)=>w.id)).not.toContain(widget.widget_id)
 const targetWindow=await openStream(b,'/window/stream?windowKey=destination')
 const answer=await call(b,`/api/handoffs/${launch.handoff.id}/launched`,{token:b.token,body:{request_id:launch.requestId,ok:true,target_pane:target.pane,window_key:target.windowKey}})
 expect(answer.status).toBe(200)
 const receipt=await pending
 expect(receipt.workers_transferred).toContain(worker.id)
 expect(b.store.worker(worker.id)?.coordinatorId).toBe(target.id)
 const sourceRefresh=await sourceLive.next(e=>e.type==='update'&&Array.isArray(e.widgets))
 expect(sourceRefresh.widgets.map((w:WidgetRecord)=>w.id)).not.toContain(widget.widget_id)
 const targetRefresh=await targetLive.next(e=>e.type==='update'&&Array.isArray(e.widgets))
 expect(targetRefresh.widgets.map((w:WidgetRecord)=>w.id)).toContain(widget.widget_id)
 const pinId=`wpin:coordinator:${worker.id}:parent-one`
 expect(await sourceWindow.next(e=>e.type==='annotations_clear')).toMatchObject({type:'annotations_clear',pane:source.pane,windowKey:source.windowKey,id:pinId})
 expect(await targetWindow.next(e=>e.type==='annotations')).toMatchObject({type:'annotations',pane:target.pane,windowKey:target.windowKey,workerId:worker.id,
  pins:[{id:pinId,...parentPin,tone:'warning',look:'underline'}]})
 expect((await call(b,'/api/widgets',{token:b.token,binding:target,body:{kind:'reference',widget_id:widget.widget_id}})).status).toBe(200)
 expect((await call(b,`/api/widgets/${widget.widget_id}`,{token:b.token,binding:target})).status).toBe(200)
 expect((await call(b,`/api/widgets/${widget.widget_id}`,{token:b.token,binding:source})).status).toBe(403)
 expect((await call(b,`/api/widgets/${widget.widget_id}/open`,{token:b.token,binding:source,body:{}})).status).toBe(403)
 expect((await call(b,'/api/widgets',{token:b.token,binding:source,body:{kind:'reference',widget_id:widget.widget_id}})).status).toBe(403)
 expect((await call(b,`/api/workers/${worker.id}/view`,{token:b.token,binding:source})).status).toBe(403)
 const targetView=await workerView(b,worker.id,target)
 expect(targetView.widgets?.map(w=>w.id)).toEqual([widget.widget_id])
 const targetTray=(await openStream(b,'/tray/stream',target)).snapshot
 expect(targetTray.widgets.map((w:WidgetRecord)=>w.id)).toContain(widget.widget_id)
 const sourceTray=(await openStream(b,'/tray/stream',source)).snapshot
 expect(sourceTray.widgets.map((w:WidgetRecord)=>w.id)).not.toContain(widget.widget_id)
})

test('history pruning removes unpromoted widgets, pins and artifact files while promoted widgets survive reopen',async()=>{
 const b=await start()
 const owner=attach(b)
 const {worker,dispatch,token}=workerWithDispatch(b,owner)
 const dropped=await (await create(b,token,worker.id,dispatch.id,{kind:'html',title:'Dropped',html:'<p>old</p>'})).json()
 const kept=await (await create(b,token,worker.id,dispatch.id,{kind:'doc',title:'Kept',spec:{text:'Keep'}})).json()
 const artifact=join(dir!,'artifacts',dropped.widget_id+'.html')
 expect(existsSync(artifact)).toBeTrue()
 b.finish(worker.id,dispatch.id,'done')
 expect((await call(b,'/api/widgets',{token:b.token,binding:owner,body:{kind:'reference',widget_id:kept.widget_id}})).status).toBe(200)
 const pin=(target:WorkerPin['target'],id:string):WorkerPin=>({id,workerId:worker.id,dispatchId:dispatch.id,workerName:worker.name,target,quote:'q',badge:'b',note:'n',tone:'warning',look:'underline'})
 b.store.saveWorkerPins([pin('self',`wpin:self:${worker.id}:one`),pin('coordinator',`wpin:coordinator:${worker.id}:one`)])
 expect(b.store.workerWidgets(worker.id).map(w=>w.id)).toEqual([dropped.widget_id,kept.widget_id])
 const base=Date.now()+60_000
 for(let i=0;i<45;i++)b.store.createWorker({coordinatorId:owner.id,pane:owner.pane,windowKey:owner.windowKey,cwd:dir!,task:`Filler ${i}`,status:'done',settledAt:base+i})
 await b.stop();broker=undefined
 const next=await start(dir!)
 const rebound=attach(next)
 expect(next.store.getWidget(dropped.widget_id)).toBeUndefined()
 expect(existsSync(artifact)).toBeFalse()
 expect(next.store.getWidget(kept.widget_id)).toMatchObject({id:kept.widget_id,promoted:true,kind:'doc',title:'Kept'})
 expect(next.store.workerWidgets(worker.id).map(w=>w.id)).toEqual([kept.widget_id])
 expect(next.store.workerPins(worker.id,'self')).toEqual([])
 expect(next.store.workerPins(worker.id,'coordinator')).toEqual([])
 expect((await call(next,`/api/widgets/${kept.widget_id}`,{token:next.token,binding:rebound})).status).toBe(200)
 expect((await call(next,`/api/widgets/${dropped.widget_id}`,{token:next.token,binding:rebound})).status).toBe(404)
 const snapshot=(await openStream(next,'/tray/stream',rebound)).snapshot
 expect(snapshot.widgets.map((w:WidgetRecord)=>w.id)).toEqual([kept.widget_id])
 const summary=await (await call(next,`/api/workers/${worker.id}/read?mark=false`,{token:next.token,binding:rebound})).json()
 expect(summary.widgets.map((w:{id:string})=>w.id)).toEqual([kept.widget_id])
})
