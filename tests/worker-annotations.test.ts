import {afterEach,expect,test,vi} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'
import type {AnnotationInput} from '../src/annotations'
import type {CoordinatorBinding,WorkerPin} from '../src/types'

const pin:Pick<Required<AnnotationInput>,'quote'|'badge'|'note'>={quote:'the passage',badge:'Review',note:'Check the claim'}
let broker:Broker
let dir:string
afterEach(async()=>{
 if(!dir)return
 await broker?.stop()
 rmSync(dir,{recursive:true,force:true})
 dir=''
})

function trayHeaders(binding:CoordinatorBinding){
 return {'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation)}
}

async function setup(){
 dir=mkdtempSync(join(tmpdir(),'orch-worker-pins-'))
 const tokens=new Map<string,string>()
 broker=new Broker({dataDir:dir,runtimeFactory:(worker,_,opts)=>{
  tokens.set(worker.id,opts.dispatchToken!)
  return {async start(){},async stop(){}}
 }})
 await broker.start()
 const source=broker.attachCoordinator({pane:'1',connection:'a',windowKey:'window',provider:'codex',sessionId:'chat',cwd:dir})
 const peer=broker.attachCoordinator({pane:'2',connection:'b',windowKey:'peer',provider:'claude',sessionId:'peer'})
 const viewer=broker.attachCoordinator({pane:'3',connection:'c',windowKey:'other',provider:'codex',sessionId:'chat'})
 const post=(path:string,input:unknown,h:Record<string,string>={},token:string=broker.hostToken)=>fetch(broker.url+'/api/'+path,{
  method:'POST',headers:{authorization:'Bearer '+token,...h},body:JSON.stringify(input),
 })
 return {source,peer,viewer,post,tokens}
}

async function setupWorker(){
 const ctx=await setup()
 const {worker_id,dispatch_id}=await broker.delegate({task:'audit',name:'Audit'},ctx.source)
 return {...ctx,worker_id,dispatch_id,token:ctx.tokens.get(worker_id)!}
}

async function snapshot(windowKey:string){
 const response=await fetch(broker.url+'/window/stream?windowKey='+encodeURIComponent(windowKey),{
  headers:{authorization:'Bearer '+broker.hostToken},signal:AbortSignal.timeout(3000),
 })
 const reader=response.body!.pipeThrough(new TextDecoderStream()).getReader()
 try{
  let buffer=''
  while(!buffer.includes('\n')){
   const {value,done}=await reader.read()
   if(done)throw new Error('missing window snapshot')
   buffer+=value
  }
  return JSON.parse(buffer.slice(0,buffer.indexOf('\n')))
 }finally{await reader.cancel()}
}

test('worker annotations default to namespaced self pins with validation, own-only updates and clears',async()=>{
 const {source,post,worker_id,dispatch_id,token}=await setupWorker()
 const annotate=(input:Record<string,unknown>,overrideToken=token)=>post('worker/annotations',{worker_id,dispatch_id,...input},{},overrideToken)
 expect((await post('worker/annotations',{worker_id,dispatch_id,...pin},{},broker.hostToken)).status).toBe(403)
 expect((await post('worker/annotations',{worker_id,dispatch_id,...pin},{},broker.token)).status).toBe(403)
 expect((await annotate({...pin,worker_id:'other'})).status).toBe(403)
 expect((await annotate({...pin,dispatch_id:'other'})).status).toBe(403)
 expect((await annotate({...pin,target:'other'})).status).toBe(400)
 expect((await annotate({quote:' ',badge:pin.badge,note:pin.note})).status).toBe(400)
 expect((await annotate({action:'clear',id:'',quote:pin.quote})).status).toBe(400)
 const dirty:any[]=[]
 broker.traySubs.set(source.pane,new Set([event=>dirty.push(event)]))
 vi.useFakeTimers()
 let first:any
 try{
  first=await (await annotate({id:'one',...pin})).json()
  vi.advanceTimersByTime(200)
 }finally{vi.useRealTimers()}
 expect(first).toEqual({ok:true,count:1,ids:[`wpin:self:${worker_id}:one`]})
 expect(dirty.some(event=>event.type==='worker_dirty'&&event.workerId===worker_id)).toBe(true)
 const stored:WorkerPin={id:`wpin:self:${worker_id}:one`,workerId:worker_id,dispatchId:dispatch_id,target:'self',workerName:'Audit',...pin,tone:'warning',look:'underline'}
 expect(broker.store.workerPins(worker_id,'self')).toEqual([stored])
 expect(broker.workerView(worker_id)?.annotations).toEqual([stored])
 expect((await (await annotate({id:'one',...pin,note:'Updated'})).json()).ids).toEqual([stored.id])
 expect(broker.store.workerPins(worker_id,'self')).toEqual([{...stored,note:'Updated'}])
 expect(await (await annotate({id:'two',...pin})).json()).toEqual({ok:true,count:1,ids:[`wpin:self:${worker_id}:two`]})
 expect(broker.store.workerPins(worker_id,'self')).toHaveLength(2)
 expect(await (await annotate({action:'clear',id:'one'})).json()).toEqual({ok:true,cleared:`wpin:self:${worker_id}:one`})
 expect(broker.store.workerPins(worker_id,'self').map(item=>item.id)).toEqual([`wpin:self:${worker_id}:two`])
 expect(await (await annotate({action:'clear',id:`wpin:self:${worker_id}:two`})).json()).toEqual({ok:true,cleared:`wpin:self:${worker_id}:two`})
 expect(broker.store.workerPins(worker_id,'self')).toEqual([])
 expect(await (await annotate({id:'three',...pin})).json()).toEqual({ok:true,count:1,ids:[`wpin:self:${worker_id}:three`]})
 expect(await (await annotate({action:'clear'})).json()).toEqual({ok:true,cleared:'all'})
 expect(broker.store.workerPins(worker_id,'self')).toEqual([])
})

test('worker coordinator-target pins deliver live, restore on snapshot and clear only their own ids',async()=>{
 const {source,post,worker_id,dispatch_id,token}=await setupWorker()
 const events:any[]=[]
 broker.winSubs.set(source.windowKey,new Set([event=>events.push(event)]))
 const annotate=(input:Record<string,unknown>)=>post('worker/annotations',{worker_id,dispatch_id,target:'coordinator',...input},{},token)
 const pinId=`wpin:coordinator:${worker_id}:one`
 expect(await (await annotate({id:'one',...pin})).json()).toEqual({ok:true,count:1,ids:[pinId]})
 expect(events).toEqual([{type:'annotations',pane:source.pane,windowKey:source.windowKey,workerId:worker_id,workerName:'Audit',
  pins:[{id:pinId,...pin,tone:'warning',look:'underline'}]}])
 events.length=0
 await annotate({id:'one',...pin,note:'Updated'})
 expect(events.map(event=>event.type)).toEqual(['annotations_clear','annotations'])
 expect(events[0]).toEqual({type:'annotations_clear',pane:source.pane,windowKey:source.windowKey,id:pinId})
 events.length=0
 await annotate({id:'two',...pin})
 events.length=0
 expect(await (await annotate({action:'clear'})).json()).toEqual({ok:true,cleared:'all'})
 expect(events).toHaveLength(2)
 expect(events.map(event=>event.id).sort()).toEqual([pinId,`wpin:coordinator:${worker_id}:two`].sort())
 expect(events.every(event=>event.type==='annotations_clear'&&event.pane===source.pane&&event.windowKey===source.windowKey)).toBe(true)
 await annotate({id:'one',...pin})
 expect((await snapshot(source.windowKey)).workerAnnotations).toEqual([{pane:source.pane,windowKey:source.windowKey,workerId:worker_id,workerName:'Audit',
  pins:[{id:pinId,...pin,tone:'warning',look:'underline'}]}])
 expect(broker.store.workerPins(worker_id,'self')).toEqual([])
})

test('worker parent annotations and dismissal reach every attached same-coordinator viewer',async()=>{
 const {source,peer,viewer,post,worker_id,dispatch_id,token}=await setupWorker()
 const sourceEvents:any[]=[],viewerEvents:any[]=[],peerEvents:any[]=[]
 broker.winSubs.set(source.windowKey,new Set([event=>sourceEvents.push(event)]))
 broker.winSubs.set(viewer.windowKey,new Set([event=>viewerEvents.push(event)]))
 broker.winSubs.set(peer.windowKey,new Set([event=>peerEvents.push(event)]))
 const annotate=(input:Record<string,unknown>)=>post('worker/annotations',{worker_id,dispatch_id,target:'coordinator',...input},{},token)
 const pinId=`wpin:coordinator:${worker_id}:one`
 expect(await (await annotate({id:'one',...pin})).json()).toEqual({ok:true,count:1,ids:[pinId]})
 const payload={id:pinId,...pin,tone:'warning',look:'underline'}
 expect(sourceEvents).toEqual([{type:'annotations',pane:source.pane,windowKey:source.windowKey,workerId:worker_id,workerName:'Audit',pins:[payload]}])
 expect(viewerEvents).toEqual([{type:'annotations',pane:viewer.pane,windowKey:viewer.windowKey,workerId:worker_id,workerName:'Audit',pins:[payload]}])
 expect(peerEvents).toEqual([])
 expect((await snapshot(viewer.windowKey)).workerAnnotations).toEqual([{pane:viewer.pane,windowKey:viewer.windowKey,workerId:worker_id,workerName:'Audit',pins:[payload]}])
 sourceEvents.length=0;viewerEvents.length=0
 await annotate({id:'one',...pin,note:'Updated'})
 expect(sourceEvents.map(event=>event.type)).toEqual(['annotations_clear','annotations'])
 expect(viewerEvents).toEqual([
  {type:'annotations_clear',pane:viewer.pane,windowKey:viewer.windowKey,id:pinId},
  {type:'annotations',pane:viewer.pane,windowKey:viewer.windowKey,workerId:worker_id,workerName:'Audit',pins:[{...payload,note:'Updated'}]},
 ])
 sourceEvents.length=0;viewerEvents.length=0
 expect(await (await annotate({action:'clear',id:'one'})).json()).toEqual({ok:true,cleared:pinId})
 expect(sourceEvents).toEqual([{type:'annotations_clear',pane:source.pane,windowKey:source.windowKey,id:pinId}])
 expect(viewerEvents).toEqual([{type:'annotations_clear',pane:viewer.pane,windowKey:viewer.windowKey,id:pinId}])
 await annotate({id:'two',...pin})
 sourceEvents.length=0;viewerEvents.length=0
 broker.finish(worker_id,dispatch_id,'done')
 expect((await post(`workers/${worker_id}/dismiss`,{},trayHeaders(source),broker.token)).status).toBe(200)
 const dismissedId=`wpin:coordinator:${worker_id}:two`
 expect(sourceEvents).toContainEqual({type:'annotations_clear',pane:source.pane,windowKey:source.windowKey,id:dismissedId})
 expect(viewerEvents).toContainEqual({type:'annotations_clear',pane:viewer.pane,windowKey:viewer.windowKey,id:dismissedId})
 expect(peerEvents.every(event=>event.type==='status_snapshot')).toBe(true)
 for(const event of peerEvents){
  expect(event).not.toHaveProperty('workerAnnotations')
  expect(event).not.toHaveProperty('workerPins')
 }
 const serialized=JSON.stringify(peerEvents)
 expect(serialized).not.toContain('wpin:')
 expect(serialized).not.toContain(pin.quote)
 expect(serialized).not.toContain(pin.note)
})

test('worker pin views validate coordinator binding, ownership, dispatch and stored pin ids',async()=>{
 const {source,peer,post,worker_id,dispatch_id,token}=await setupWorker()
 await post('worker/annotations',{worker_id,dispatch_id,id:'one',...pin},{},token)
 const pinId=`wpin:self:${worker_id}:one`
 const ranges=[{node:'n1',from:1,to:4,of:'source'}]
 const view={worker_id,dispatch_id,surface:'chat',pins:[{id:pinId,ranges}]}
 const tray=trayHeaders(source)
 expect((await post('worker-pins/view',view,tray,broker.hostToken)).status).toBe(403)
 expect((await post('worker-pins/view',view,tray,token)).status).toBe(403)
 expect((await post('worker-pins/view',view,trayHeaders(peer),broker.token)).status).toBe(403)
 expect((await post('worker-pins/view',view,{...tray,'x-tern-generation':'999'},broker.token)).status).toBe(409)
 expect((await post('worker-pins/view',{...view,dispatch_id:'other'},tray,broker.token)).status).toBe(409)
 expect((await post('worker-pins/view',{...view,pins:null},tray,broker.token)).status).toBe(400)
 expect((await post('worker-pins/view',{...view,pins:[{id:pinId,ranges:[{node:'n1',from:2,to:1,of:'source'}]}]},tray,broker.token)).status).toBe(400)
 expect((await post('worker-pins/view',{...view,pins:[{id:pinId,ranges:[{node:'',from:0,to:1,of:'source'}]}]},tray,broker.token)).status).toBe(400)
 const events:any[]=[]
 broker.winSubs.set(source.windowKey,new Set([event=>events.push(event)]))
 expect(await (await post('worker-pins/view',view,tray,broker.token)).json()).toEqual({ok:true,count:1})
 const payload={
  pane:source.pane,windowKey:source.windowKey,workerId:worker_id,workerName:'Audit',dispatchId:dispatch_id,surface:'chat',
  pins:[{id:pinId,badge:pin.badge,note:pin.note,tone:'warning',look:'underline',surface:'chat',ranges}],
 }
 expect(events).toEqual([{type:'worker_pins',...payload}])
 expect((await snapshot(source.windowKey)).workerPins).toEqual([payload])
 events.length=0
 expect((await post('worker-pins/view',{...view,pins:[],closed:false},tray,broker.token)).status).toBe(400)
 expect((await post('worker-pins/view',{...view,closed:true},tray,broker.token)).status).toBe(400)
 expect(await (await post('worker-pins/view',{...view,pins:[],closed:true},tray,broker.token)).json()).toEqual({ok:true,count:0})
 expect(events).toEqual([{type:'worker_pins',pane:source.pane,windowKey:source.windowKey,workerId:worker_id,workerName:'Audit',dispatchId:dispatch_id,surface:'chat',pins:[],closed:true}])
 expect((await snapshot(source.windowKey)).workerPins).toEqual([])
 events.length=0
 await post('worker-pins/view',view,tray,broker.token)
 expect((await snapshot(source.windowKey)).workerPins).toEqual([payload])
 events.length=0
 expect(await (await post('worker-pins/view',{...view,pins:[{id:'wpin:self:other:one',ranges}]},tray,broker.token)).json()).toEqual({ok:true,count:0})
 expect(events).toEqual([{type:'worker_pins',pane:source.pane,windowKey:source.windowKey,workerId:worker_id,workerName:'Audit',dispatchId:dispatch_id,surface:'chat',pins:[]}])
 expect((await snapshot(source.windowKey)).workerPins).toEqual([])
 await post('worker-pins/view',view,tray,broker.token)
 events.length=0
 await post('worker/annotations',{worker_id,dispatch_id,id:'one',...pin},{},token)
 expect(events).toEqual([])
 expect((await snapshot(source.windowKey)).workerPins).toEqual([payload])
 await post('worker/annotations',{worker_id,dispatch_id,id:'two',...pin},{},token)
 expect(events).toEqual([])
 expect((await snapshot(source.windowKey)).workerPins).toEqual([payload])
 const pinTwo=`wpin:self:${worker_id}:two`
 await post('worker-pins/view',{...view,pins:[{id:pinId,ranges},{id:pinTwo,ranges}]},tray,broker.token)
 expect(events.at(-1)?.pins.map((item:{id:string})=>item.id)).toEqual([pinId,pinTwo])
 events.length=0
 expect(await (await post('worker/annotations',{worker_id,dispatch_id,action:'clear',id:'one'},{},token)).json()).toEqual({ok:true,cleared:pinId})
 expect(events).toEqual([{type:'worker_pins_clear',pane:source.pane,windowKey:source.windowKey,workerId:worker_id,id:pinId}])
 expect((await snapshot(source.windowKey)).workerPins[0].pins.map((item:{id:string})=>item.id)).toEqual([pinTwo])
 events.length=0
 expect(await (await post('worker/annotations',{worker_id,dispatch_id,action:'clear'},{},token)).json()).toEqual({ok:true,cleared:'all'})
 expect(events).toEqual([{type:'worker_pins_clear',pane:source.pane,windowKey:source.windowKey,workerId:worker_id,id:pinTwo}])
 expect((await snapshot(source.windowKey)).workerPins).toEqual([])
})

test('ownership transfer clears old views and restores persisted pins for the new owner',async()=>{
 const {source,peer,post,worker_id,dispatch_id,token}=await setupWorker()
 await post('worker/annotations',{worker_id,dispatch_id,id:'self-one',...pin},{},token)
 await post('worker/annotations',{worker_id,dispatch_id,target:'coordinator',id:'parent-one',...pin},{},token)
 const pinId=`wpin:self:${worker_id}:self-one`
 const view={worker_id,dispatch_id,surface:'chat',pins:[{id:pinId,ranges:[{node:'n1',from:0,to:4,of:'source'}]}]}
 await post('worker-pins/view',view,trayHeaders(source),broker.token)
 const oldEvents:any[]=[],newEvents:any[]=[]
 broker.winSubs.set(source.windowKey,new Set([event=>oldEvents.push(event)]))
 broker.winSubs.set(peer.windowKey,new Set([event=>newEvents.push(event)]))
 broker.transferOwnership(source.id,peer.id,false)
 expect(oldEvents).toContainEqual({type:'worker_pins',pane:source.pane,windowKey:source.windowKey,workerId:worker_id,workerName:'Audit',dispatchId:dispatch_id,surface:'chat',pins:[]})
 expect(oldEvents).toContainEqual({type:'annotations_clear',pane:source.pane,windowKey:source.windowKey,id:`wpin:coordinator:${worker_id}:parent-one`})
 expect(newEvents).toContainEqual({type:'annotations',pane:peer.pane,windowKey:peer.windowKey,workerId:worker_id,workerName:'Audit',
  pins:[{id:`wpin:coordinator:${worker_id}:parent-one`,...pin,tone:'warning',look:'underline'}]})
 expect((await snapshot(peer.windowKey)).workerAnnotations).toEqual([{pane:peer.pane,windowKey:peer.windowKey,workerId:worker_id,workerName:'Audit',
  pins:[{id:`wpin:coordinator:${worker_id}:parent-one`,...pin,tone:'warning',look:'underline'}]}])
 expect((await post('worker-pins/view',view,trayHeaders(peer),broker.token)).status).toBe(200)
 expect((await post('worker-pins/view',view,trayHeaders(source),broker.token)).status).toBe(403)
 expect(broker.workerView(worker_id)?.annotations?.[0]?.id).toBe(pinId)
})

test('report_done annotations stay unchanged and worker pin views clear on dismissal',async()=>{
 const {source,post,worker_id,dispatch_id,token}=await setupWorker()
 await post('worker/annotations',{worker_id,dispatch_id,id:'self-one',...pin},{},token)
 const pinId=`wpin:self:${worker_id}:self-one`
 const ranges=[{node:'n1',from:0,to:4,of:'source'}]
 const view={worker_id,dispatch_id,surface:'chat',pins:[{id:pinId,ranges}]}
 await post('worker-pins/view',view,trayHeaders(source),broker.token)
 const events:any[]=[]
 broker.winSubs.set(source.windowKey,new Set([event=>events.push(event)]))
 expect(await (await post('worker/report',{worker_id,dispatch_id,report:{outcome:'done',subject:'Audit',summary:'Reviewed',
  annotations:[{...pin,id:'audit'}]}},{},token)).json()).toEqual({ok:true,dispatch_id})
 expect(events.filter(event=>event.type==='annotations')).toEqual([{type:'annotations',pane:source.pane,windowKey:source.windowKey,workerId:worker_id,workerName:'Audit',
  pins:[{...pin,id:'audit',tone:'warning',look:'underline'}]}])
 expect(events.filter(event=>event.type==='worker_pins'||event.type==='worker_pins_clear')).toEqual([])
 expect((await snapshot(source.windowKey)).workerPins).toEqual([{pane:source.pane,windowKey:source.windowKey,workerId:worker_id,workerName:'Audit',dispatchId:dispatch_id,surface:'chat',
  pins:[{id:pinId,badge:pin.badge,note:pin.note,tone:'warning',look:'underline',surface:'chat',ranges}]}])
 expect(broker.store.workerPins(worker_id,'coordinator')).toEqual([])
 expect(broker.store.workerPins(worker_id,'self').map(item=>item.id)).toEqual([pinId])
 events.length=0
 expect((await post(`workers/${worker_id}/dismiss`,{},trayHeaders(source),broker.token)).status).toBe(200)
 expect(events.filter(event=>event.type==='worker_pins')).toEqual([{type:'worker_pins',pane:source.pane,windowKey:source.windowKey,workerId:worker_id,workerName:'Audit',dispatchId:dispatch_id,surface:'chat',pins:[]}])
 expect((await snapshot(source.windowKey)).workerPins).toEqual([])
 expect((await post('worker-pins/view',{...view,pins:[]},trayHeaders(source),broker.token)).status).toBe(404)
})
