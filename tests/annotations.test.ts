import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {sanitizeAnnotations} from '../src/annotations'
import {Broker} from '../src/broker'
import {callTool} from '../src/mcp-server'
import type {CoordinatorBinding} from '../src/types'

const pin={quote:'the passage',badge:'Review',note:'Check the claim'}
let broker:Broker
let dir:string
afterEach(async()=>{
 if(!dir)return
 await broker?.stop()
 rmSync(dir,{recursive:true,force:true})
 dir=''
})

function headers(binding:CoordinatorBinding){
 return {'x-tern-widget':'1','x-tern-pane':binding.pane,'x-tern-generation':String(binding.generation)}
}
async function setup(){
 dir=mkdtempSync(join(tmpdir(),'orch-pins-'))
 const tokens=new Map<string,string>()
 broker=new Broker({dataDir:dir,runtimeFactory:(worker,_,opts)=>{
  tokens.set(worker.id,opts.dispatchToken!)
  return {async start(){},async stop(){}}
 }})
 await broker.start()
 const source=broker.attachCoordinator({pane:'1',connection:'a',windowKey:'window',provider:'codex',sessionId:'chat',cwd:dir})
 const peer=broker.attachCoordinator({pane:'2',connection:'b',windowKey:'other',provider:'claude',sessionId:'peer'})
 const viewer=broker.attachCoordinator({pane:'3',connection:'c',windowKey:'other',provider:'codex',sessionId:'chat'})
 const env={TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_PANE:source.pane,TERN_ORCH_CONNECTION:source.connection}
 const post=(path:string,input:unknown,h:Record<string,string>=headers(source),token:string=broker.hostToken)=>fetch(broker.url+'/api/'+path,{
  method:'POST',headers:{authorization:'Bearer '+token,...h},body:JSON.stringify(input),
 })
 return {source,peer,viewer,env,post,tokens}
}

test('pins trim strings, limit Unicode characters, reject invalid values and generate safe unique ids',()=>{
 const max={id:'a'.repeat(64),quote:'🧭'.repeat(400),badge:'b'.repeat(32),note:'n'.repeat(600),tone:'success',look:'highlight'} as const
 expect(sanitizeAnnotations([max])).toEqual([max])
 const pins=sanitizeAnnotations(Array(8).fill({quote:' the passage ',badge:' Review ',note:' Check the claim\n'}))
 expect(new Set(pins.map(p=>p.id)).size).toBe(8)
 expect(pins[0]).toMatchObject({...pin,tone:'warning',look:'underline'})
 for(const invalid of [null,{},[],[null],[pin,pin,null],Array(9).fill(pin),[max,max]])expect(()=>sanitizeAnnotations(invalid)).toThrow()
 for(const fields of [{quote:' '},{quote:3},{badge:''},{note:null},{id:''},{id:'bad id'},{id:'x'.repeat(65)},
  {tone:null},{tone:'neutral'},{look:'bold'},{quote:max.quote+'x'},{badge:max.badge+'x'},{note:max.note+'x'},{ranges:[]}])
  expect(()=>sanitizeAnnotations([{...pin,...fields}])).toThrow()
})

test('window routes require the host, widget, live pane and current controller generation',async()=>{
 const {post,source,viewer,peer}=await setup()
 const h=headers(source)
 for(const route of ['window/delegate','window/message']){
  const input={task:'review',to:peer.id,message:'hello'}
  expect((await post(route,input,h,'wrong')).status).toBe(401)
  expect((await post(route,input,h,broker.token)).status).toBe(403)
  expect((await post(route,input,{...h,'x-tern-connection':source.connection})).status).toBe(403)
  expect((await post(route,input,headers(viewer))).status).toBe(403)
  for(const field of Object.keys(h))expect([403,409]).toContain((await post(route,input,{...h,[field]:''})).status)
  expect((await post(route,input,{...h,'x-tern-generation':'0'})).status).toBe(409)
  expect((await post(route,input,{...h,'x-tern-pane':'4'})).status).toBe(409)
  expect((await post(route,{...input,window_key:'other'})).status).toBe(409)
 }
 expect(broker.store.workersForCoordinator(source.id,true)).toHaveLength(0)
 expect(broker.store.pendingWakesForCoordinator(peer.id)).toHaveLength(0)
})

test('window actions delegate in the controlled cwd and deliver a peer message with navigable receipt',async()=>{
 const {post,source,peer}=await setup()
 const input={task:'Review\n\n> passage',agent:'claude',model:'model',effort:'high',name:'Reviewer'}
 const receipt=await (await post('window/delegate',{...input,cwd:'ignored',isolation:'worktree',mode:'auto'})).json()
 expect(receipt).toMatchObject({name:input.name,model:input.model,agent:input.agent})
 expect(broker.store.activeDispatchFor(receipt.worker_id)?.id).toBe(receipt.dispatch_id)
 expect(broker.store.worker(receipt.worker_id)).toMatchObject({...input,coordinatorId:source.id,cwd:dir,pane:source.pane,windowKey:source.windowKey})
 const result=await (await post('window/message',{to:peer.id,message:input.task})).json()
 expect(result).toMatchObject({to_name:peer.provider,to_pane:peer.pane,to_coordinator_id:peer.id})
 expect(broker.store.peerMessage(result.message_id)).toMatchObject({threadId:result.thread_id,body:input.task,fromCoordinatorId:source.id,toCoordinatorId:peer.id})
 expect(broker.store.pendingWakesForCoordinator(peer.id)[0].text).toContain(input.task)
})

test('annotate_chat routes single, batch and clear only to the controlling window',async()=>{
 const {post,env,viewer}=await setup()
 const annotate=(input:object)=>callTool('annotate_chat',input,env)
 const events:unknown[]=[],other:unknown[]=[]
 broker.winSubs.set('window',new Set([event=>events.push(event)]))
 broker.winSubs.set('other',new Set([event=>other.push(event)]))
 expect((await post('annotations',pin)).status).toBe(403)
 expect((await post('annotations',pin,{},broker.token)).status).toBe(403)
 await expect(callTool('annotate_chat',pin,{...env,TERN_PANE:viewer.pane,TERN_ORCH_CONNECTION:viewer.connection})).rejects.toThrow(/read.only/i)
 await expect(callTool('annotate_chat',pin,{...env,TERN_ORCH_GENERATION:'999'})).rejects.toThrow(/stale/i)
 for(const bad of [{action:'unknown'}, {action:'clear',id:''},{action:'clear',pins:[pin]},{pins:[pin],...pin},{pins:[]}])
  await expect(annotate(bad)).rejects.toThrow()
 const first=await annotate(pin)
 expect(first).toMatchObject({ok:true,count:1})
 const pins=[{...pin,id:'one',tone:'info',look:'highlight'},{...pin,id:'two',tone:'error',look:'underline'}]
 expect(await annotate({action:'add',pins})).toEqual({ok:true,count:2,ids:['one','two']})
 expect(await annotate({action:'clear',id:'one'})).toEqual({ok:true,cleared:'one'})
 expect(await annotate({action:'clear'})).toEqual({ok:true,cleared:'all'})
 const target={pane:'1',windowKey:'window'}
 expect(events).toEqual([
  {...target,type:'annotations',pins:[{...pin,id:first.ids[0],look:'underline',tone:'warning'}]},
  {...target,type:'annotations',pins},
  {...target,type:'annotations_clear',id:'one'},
  {...target,type:'annotations_clear',id:undefined},
 ])
 expect(other).toEqual([])
})

test('report_done validates before settlement and publishes once on the transferred owner window stream',async()=>{
 const {source,peer,tokens,post}=await setup()
 const {worker_id,dispatch_id}=await broker.delegate({task:'audit',name:'Audit'},source)
 const token=tokens.get(worker_id)!
 const env={TERN_ORCH_URL:broker.url,TERN_ORCH_DISPATCH_TOKEN:token,TERN_ORCH_WORKER_ID:worker_id}
 const report=(annotations:unknown)=>callTool('report_done',{dispatch_id,outcome:'done',subject:'Audit',summary:'Reviewed',annotations},env)
 expect((await post('annotations',pin,{},token)).status).toBe(403)
 await expect(report([pin,{...pin,note:' '}])).rejects.toThrow('note')
 expect(broker.store.activeDispatchFor(worker_id)?.id).toBe(dispatch_id)
 broker.transferOwnership(source.id,peer.id,false)
 const original:unknown[]=[]
 broker.winSubs.set(source.windowKey,new Set([event=>{if(event.type==='annotations')original.push(event)}]))
 const response=await fetch(broker.url+'/window/stream?windowKey=other',{headers:{authorization:'Bearer '+broker.hostToken},signal:AbortSignal.timeout(3000)})
 const reader=response.body!.pipeThrough(new TextDecoderStream()).getReader()
 try{
  expect(await report([{...pin,id:'audit',note:'  Check the claim '}])).toEqual({ok:true,dispatch_id})
  let buffer=''
  while(!buffer.includes('"type":"annotations"')||!buffer.endsWith('\n')){
   const {value,done}=await reader.read()
   if(done)throw new Error('missing annotations')
   buffer+=value
  }
  const event=buffer.trim().split('\n').map(line=>JSON.parse(line)).find(x=>x.type==='annotations')
  expect(event).toEqual({type:'annotations',workerId:worker_id,workerName:'Audit',pane:peer.pane,windowKey:peer.windowKey,
   pins:[{...pin,id:'audit',tone:'warning',look:'underline'}]})
  await expect(report([pin])).rejects.toThrow()
  expect(original).toEqual([])
 }finally{await reader.cancel()}
})
