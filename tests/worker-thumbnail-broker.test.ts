import {afterEach,expect,spyOn,test} from 'bun:test'
import {createHash} from 'node:crypto'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker,type RuntimeLike} from '../src/broker'
import {encodePng} from '../src/composer-media-drop'
import {Store} from '../src/db'
import type {CoordinatorBinding,ToolEvent,WorkerView} from '../src/types'
import {originalImageAvailable} from '../src/worker-thumbnail'

const dirs:string[]=[]
const brokers:Broker[]=[]
type ThumbnailInternals={thumbnailQueue:unknown[];thumbnailRunning:number}
const tick=async()=>{
 const {promise,resolve}=Promise.withResolvers<void>()
 setImmediate(resolve)
 await promise
}

function tmpDir(){
 const dir=mkdtempSync(join(tmpdir(),'orch-thumb-br-'))
 dirs.push(dir)
 return dir
}

afterEach(async()=>{
 for(const broker of brokers.splice(0).reverse())await broker.stop().catch(()=>{})
 for(const dir of dirs.splice(0).reverse())rmSync(dir,{recursive:true,force:true})
})

function pngBytes(width:number,height:number,color=[220,40,80]){
 const rgba=new Uint8Array(width*height*4)
 for(let i=0;i<rgba.length;i+=4)rgba.set([color[0],color[1],color[2],255],i)
 return encodePng(rgba,width,height)
}

const runtimeFactory=():RuntimeLike=>({async start(){},async stop(){}})

async function setup(){
 const dir=tmpDir()
 const broker=new Broker({dataDir:join(dir,'data'),quietGraceMs:5,runtimeFactory})
 brokers.push(broker)
 await broker.start()
 return {dir,broker}
}

async function until<T>(read:()=>T|undefined){
 for(const deadline=Date.now()+4000;Date.now()<deadline;await tick()){
  const value=read()
  if(value!=null)return value
 }
 throw new Error('Timed out waiting for broker state')
}

async function thumbnailsIdle(broker:Broker){
 const internals=broker as unknown as ThumbnailInternals
 await until(()=>internals.thumbnailRunning===0&&internals.thumbnailQueue.length===0?true:undefined)
}

function bindingHeaders(binding:CoordinatorBinding,token:string){
 return {authorization:'Bearer '+token,'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation)}
}

function toolEvent(broker:Broker,workerId:string,toolId:number){
 return broker.workerView(workerId)?.tools.find(tool=>tool.id===toolId)
}

test('broker captures one thumbnail after a partial read merges to ok and serves it to viewers',async()=>{
 const {dir,broker}=await setup()
 const shots=join(dir,'worktree','shots')
 mkdirSync(shots,{recursive:true})
 const original=join(shots,'banner.png')
 const originalBytes=pngBytes(64,48)
 writeFileSync(original,originalBytes)
 const owner=broker.attachCoordinator({pane:'owner',sessionId:'chat',windowKey:'win',connection:crypto.randomUUID(),provider:'codex',cwd:dir})
 const viewer=broker.attachCoordinator({pane:'viewer',sessionId:'chat',windowKey:'win',connection:crypto.randomUUID(),provider:'codex',cwd:dir})
 const peer=broker.attachCoordinator({pane:'peer',sessionId:'other',windowKey:'win',connection:crypto.randomUUID(),provider:'codex',cwd:dir})
 expect(viewer.readOnly).toBe(true)
 const worker=broker.store.createWorker({task:'Inspect banner',coordinatorId:owner.id,pane:owner.pane,cwd:join(dir,'cwd'),worktreePath:join(dir,'worktree')})
 const dispatch=broker.store.createDispatch({workerId:worker.id,task:worker.task})
 const dirty=spyOn(broker as unknown as {workerDirty(workerId:string):void},'workerDirty')
 broker.tool(worker.id,{dispatchId:dispatch.id,toolCallId:'read-1',label:'Read',state:'run',t0:1,target:'shots/banner.png'})
 const running=broker.store.toolsForView(worker.id)
 expect(running).toHaveLength(1)
 expect(running[0].thumbnail).toBeUndefined()
 const toolId=running[0].id!
 broker.tool(worker.id,{dispatchId:dispatch.id,toolCallId:'read-1',label:'Read',state:'ok',t0:1,t1:2,target:'shots/banner.png'})
 const dirtyBeforeCapture=dirty.mock.calls.length
 const thumbnail=await until(()=>toolEvent(broker,worker.id,toolId)?.thumbnail)
 expect(thumbnail).toEqual({
  id:expect.stringMatching(/^[0-9a-f]{64}$/),
  mime:'image/webp',
  width:64,
  height:48,
  sourceHash:createHash('sha256').update(originalBytes).digest('hex'),
  path:original,
 })
 await until(()=>dirty.mock.calls.length>dirtyBeforeCapture&&dirty.mock.calls.at(-1)?.[0]===worker.id?true:undefined)
 const url=`${broker.url}/api/workers/${worker.id}/thumbnail?hash=${thumbnail.id}`
 for(const binding of [owner,viewer]){
  const response=await fetch(url,{headers:bindingHeaders(binding,broker.token)})
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toBe('application/octet-stream')
  expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  const bytes=new Uint8Array(await response.arrayBuffer())
  expect(bytes.length).toBeGreaterThan(0)
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(thumbnail.id)
 }
 expect((await fetch(url,{headers:{authorization:'Bearer '+broker.token}})).status).toBe(403)
 expect((await fetch(url,{headers:bindingHeaders(peer,broker.token)})).status).toBe(403)
 expect((await fetch(`${broker.url}/api/workers/${worker.id}/thumbnail?hash=${'0'.repeat(64)}`,{headers:bindingHeaders(viewer,broker.token)})).status).toBe(404)
 expect((await fetch(`${broker.url}/api/workers/${worker.id}/thumbnail?hash=bad`,{headers:bindingHeaders(viewer,broker.token)})).status).toBe(400)
 expect((await fetch(`${broker.url}/api/workers/${worker.id}/thumbnail`,{headers:bindingHeaders(viewer,broker.token)})).status).toBe(400)
 expect((await fetch(`${broker.url}/api/workers/${worker.id}/thumbnail?hash=${thumbnail.id}`,{method:'POST',headers:bindingHeaders(viewer,broker.token)})).status).toBe(405)
 expect((await fetch(`${broker.url}/api/workers/missing/thumbnail?hash=${thumbnail.id}`,{headers:bindingHeaders(viewer,broker.token)})).status).toBe(404)
 const viewResponse=await fetch(`${broker.url}/api/workers/${worker.id}/view`,{headers:bindingHeaders(viewer,broker.token)})
 expect(viewResponse.ok).toBe(true)
 const view=await viewResponse.json() as WorkerView
 expect(view.tools.find(tool=>tool.id===toolId)?.thumbnail).toEqual(thumbnail)
 rmSync(original)
 expect(await originalImageAvailable(thumbnail)).toBe(false)
 expect((await fetch(url,{headers:bindingHeaders(viewer,broker.token)})).status).toBe(200)
 expect(toolEvent(broker,worker.id,toolId)?.thumbnail).toEqual(thumbnail)
})

test('re-reading an overwritten image at the same path keeps both thumbnails',async()=>{
 const {dir,broker}=await setup()
 const shots=join(dir,'shots')
 mkdirSync(shots,{recursive:true})
 const original=join(shots,'banner.png')
 const firstBytes=pngBytes(48,32,[220,40,80])
 writeFileSync(original,firstBytes)
 const owner=broker.attachCoordinator({pane:'owner',sessionId:'same-path-chat',windowKey:'win',connection:crypto.randomUUID(),provider:'codex',cwd:dir})
 const worker=broker.store.createWorker({task:'Same path reads',coordinatorId:owner.id,pane:owner.pane,cwd:dir})
 const dispatch=broker.store.createDispatch({workerId:worker.id,task:worker.task})
 broker.tool(worker.id,{dispatchId:dispatch.id,toolCallId:'read-1',label:'Read',state:'ok',t0:1,t1:2,target:'shots/banner.png'})
 const firstId=broker.store.toolsForView(worker.id)[0].id!
 const first=await until(()=>toolEvent(broker,worker.id,firstId)?.thumbnail)
 const secondBytes=pngBytes(48,32,[30,180,220])
 writeFileSync(original,secondBytes)
 broker.tool(worker.id,{dispatchId:dispatch.id,toolCallId:'read-2',label:'Read',state:'ok',t0:3,t1:4,target:'shots/banner.png'})
 const tools=broker.store.toolsForView(worker.id)
 expect(tools.map(tool=>tool.toolCallId)).toEqual(['read-1','read-2'])
 const secondId=tools.find(tool=>tool.toolCallId==='read-2')!.id!
 const second=await until(()=>toolEvent(broker,worker.id,secondId)?.thumbnail)
 expect(second.id).not.toBe(first.id)
 expect(second.sourceHash).toBe(createHash('sha256').update(secondBytes).digest('hex'))
 expect(second.sourceHash).not.toBe(first.sourceHash)
 expect(second.path).toBe(original)
 expect(await originalImageAvailable(first)).toBe(false)
 expect(await originalImageAvailable(second)).toBe(true)
 broker.tool(worker.id,{dispatchId:dispatch.id,toolCallId:'read-1',label:'Read',state:'ok',t0:1,t1:5,target:'shots/banner.png'})
 broker.tool(worker.id,{dispatchId:dispatch.id,toolCallId:'read-2',label:'Read',state:'ok',t0:3,t1:6,target:'shots/banner.png'})
 await thumbnailsIdle(broker)
 const view=broker.store.toolsForView(worker.id)
 expect(view.find(tool=>tool.id===firstId)?.thumbnail).toEqual(first)
 expect(view.find(tool=>tool.id===secondId)?.thumbnail).toEqual(second)
 for(const thumbnail of [first,second]){
  const response=await fetch(`${broker.url}/api/workers/${worker.id}/thumbnail?hash=${thumbnail.id}`,{headers:bindingHeaders(owner,broker.token)})
  expect(response.status).toBe(200)
  expect(createHash('sha256').update(new Uint8Array(await response.arrayBuffer())).digest('hex')).toBe(thumbnail.id)
 }
})

test('thumbnail metadata and bytes survive broker restart and refresh',async()=>{
 const {dir,broker}=await setup()
 const shots=join(dir,'shots')
 mkdirSync(shots,{recursive:true})
 const original=join(shots,'shot.png')
 writeFileSync(original,pngBytes(40,30))
 const owner=broker.attachCoordinator({pane:'owner',sessionId:'restart-chat',windowKey:'win',connection:crypto.randomUUID(),provider:'codex',cwd:dir})
 const worker=broker.store.createWorker({task:'Restart worker',coordinatorId:owner.id,pane:owner.pane,cwd:dir})
 const dispatch=broker.store.createDispatch({workerId:worker.id,task:worker.task})
 broker.tool(worker.id,{dispatchId:dispatch.id,toolCallId:'read-1',label:'Read',state:'ok',t0:1,t1:2,target:'shots/shot.png'})
 const toolId=broker.store.toolsForView(worker.id)[0].id!
 const thumbnail=await until(()=>toolEvent(broker,worker.id,toolId)?.thumbnail)
 const first=await fetch(`${broker.url}/api/workers/${worker.id}/thumbnail?hash=${thumbnail.id}`,{headers:bindingHeaders(owner,broker.token)})
 expect(first.status).toBe(200)
 const bytes=new Uint8Array(await first.arrayBuffer())
 await broker.stop()
 const reopened=new Broker({dataDir:broker.opts.dataDir,quietGraceMs:5,runtimeFactory})
 brokers.push(reopened)
 await reopened.start()
 const rebind=reopened.attachCoordinator({pane:owner.pane,sessionId:owner.sessionId,windowKey:owner.windowKey,connection:crypto.randomUUID(),provider:owner.provider,cwd:owner.cwd})
 expect(rebind.id).toBe(owner.id)
 const viewResponse=await fetch(`${reopened.url}/api/workers/${worker.id}/view`,{headers:bindingHeaders(rebind,reopened.token)})
 expect(viewResponse.ok).toBe(true)
 const view=await viewResponse.json() as WorkerView
 expect(view.tools.find(tool=>tool.id===toolId)?.thumbnail).toEqual(thumbnail)
 const second=await fetch(`${reopened.url}/api/workers/${worker.id}/thumbnail?hash=${thumbnail.id}`,{headers:bindingHeaders(rebind,reopened.token)})
 expect(second.status).toBe(200)
 expect(new Uint8Array(await second.arrayBuffer())).toEqual(bytes)
})

test('non-image, missing and removed events never keep a thumbnail or break the broker',async()=>{
 const {dir,broker}=await setup()
 const shots=join(dir,'shots')
 mkdirSync(shots,{recursive:true})
 writeFileSync(join(shots,'image.png'),pngBytes(32,32))
 writeFileSync(join(dir,'notes.txt'),'plain text')
 const worker=broker.store.createWorker({task:'Mixed reads',pane:'legacy',cwd:dir})
 const dispatch=broker.store.createDispatch({workerId:worker.id,task:worker.task})
 broker.tool(worker.id,{dispatchId:dispatch.id,toolCallId:'text',label:'Read',state:'ok',t0:1,t1:2,target:'notes.txt'})
 broker.tool(worker.id,{dispatchId:dispatch.id,toolCallId:'missing',label:'Read',state:'ok',t0:3,t1:4,target:'shots/missing.png'})
 broker.tool(worker.id,{dispatchId:dispatch.id,toolCallId:'error',label:'Read',state:'err',t0:5,t1:6,target:'shots/image.png'})
 const beforeRemoval=broker.store.toolsForView(worker.id)
 broker.tool(worker.id,{dispatchId:dispatch.id,toolCallId:'removed',label:'Read',state:'ok',t0:7,t1:8,target:'shots/image.png'})
 const removed=broker.store.toolsForView(worker.id).find(tool=>tool.toolCallId==='removed')!
 broker.store.db.run('DELETE FROM tool_events WHERE id=?',[removed.id!])
 await thumbnailsIdle(broker)
 const view=broker.workerView(worker.id)!
 expect(view.tools.map(tool=>tool.toolCallId)).toEqual(['text','missing','error'])
 expect(view.tools.every(tool=>tool.thumbnail===undefined)).toBe(true)
 for(const tool of beforeRemoval)expect(broker.store.hasToolThumbnail(tool.id!)).toBe(false)
 expect(broker.store.hasToolThumbnail(removed.id!)).toBe(false)
})

test('pending thumbnail jobs stop cleanly when the broker closes',async()=>{
 const {dir,broker}=await setup()
 const shots=join(dir,'shots')
 mkdirSync(shots,{recursive:true})
 for(let i=0;i<8;i++)writeFileSync(join(shots,`image-${i}.png`),pngBytes(120,90))
 const worker=broker.store.createWorker({task:'Many images',pane:'legacy',cwd:dir})
 const dispatch=broker.store.createDispatch({workerId:worker.id,task:worker.task})
 for(let i=0;i<8;i++)broker.tool(worker.id,{dispatchId:dispatch.id,toolCallId:'read-'+i,label:'Read',state:'ok',t0:i+1,t1:i+2,target:`shots/image-${i}.png`})
 await broker.stop()
 await thumbnailsIdle(broker)
 const reopened=new Store(join(broker.opts.dataDir,'orch.sqlite'))
 try{
  expect(reopened.worker(worker.id)?.id).toBe(worker.id)
  const events:ToolEvent[]=reopened.toolsForView(worker.id)
  expect(events.every(event=>event.thumbnail===undefined)).toBe(true)
 }finally{reopened.close()}
})

test('a stopped broker does not write thumbnails from stale queued jobs',async()=>{
 const {dir,broker}=await setup()
 const shots=join(dir,'shots')
 mkdirSync(shots,{recursive:true})
 for(let i=0;i<6;i++)writeFileSync(join(shots,`image-${i}.png`),pngBytes(200,150))
 const worker=broker.store.createWorker({task:'Stopped images',pane:'legacy',cwd:dir})
 const dispatch=broker.store.createDispatch({workerId:worker.id,task:worker.task})
 broker.tool(worker.id,{dispatchId:dispatch.id,toolCallId:'first',label:'Read',state:'ok',t0:1,t1:2,target:'shots/image-0.png'})
 const pending=broker.stop()
 for(let i=1;i<6;i++)broker.tool(worker.id,{dispatchId:dispatch.id,toolCallId:'late-'+i,label:'Read',state:'ok',t0:i+2,t1:i+3,target:`shots/image-${i}.png`})
 await pending
 await thumbnailsIdle(broker)
 const reopened=new Store(join(broker.opts.dataDir,'orch.sqlite'))
 try{
  const events:ToolEvent[]=reopened.toolsForView(worker.id)
  expect(events.map(event=>event.toolCallId)).toEqual(['first'])
  expect(events.every(event=>event.thumbnail===undefined)).toBe(true)
 }finally{reopened.close()}
})
