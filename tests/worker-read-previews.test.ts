import {describe,expect,test} from 'bun:test'
import {createHash} from 'node:crypto'
import {mkdirSync,mkdtempSync,rmSync,unlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {encodePng} from '../src/composer-media-drop'
import type {LoadedReadImage,StagedBlob} from '../src/read-image-preview'
import type {ToolEvent,WorkerThumbnail} from '../src/types'
import {WorkerReadPreviews} from '../src/worker-read-previews'

type Node={id:string;k:string;p?:Record<string,any>;c?:Node[]}
type Entry={tool:ToolEvent;fallback:Node[]}
type Picture=
 |{kind:'blob';id:string;mime:string;bytes:Uint8Array;width:number;height:number;name:string;path:string;cachedInBlobDir:boolean}
 |{kind:'svg';id:string;mime:string;bytes:Uint8Array;name:string;path:string;cachedInBlobDir:boolean}

function pathActions(body:Node[]){
 const images=body[0].c!
 return images.map((image,index)=>{
  expect(image).toMatchObject({k:'image',p:{actions:{click:'zoom'}}})
  const path=body[index+1]
  expect(path).toMatchObject({
   id:image.id.replace(/\.pic$/,'.path'),k:'text',
   p:{text:image.p!.path,actions:{click:'orch.read.open='+image.id}},
  })
  return path.p!.actions.click
 })
}

function tool(overrides:Partial<ToolEvent>={}):ToolEvent{
 return {workerId:'w',dispatchId:'d',label:'Read',state:'ok',t0:1,t1:2,...overrides}
}

function png(path:string,width=16,height=9,cached=false):Picture{
 return {kind:'blob',id:'blob-'+basename(path),mime:'image/png',bytes:new Uint8Array([1,2,3]),width,height,name:basename(path),path,cachedInBlobDir:cached}
}

function svg(path:string):Picture{
 return {kind:'svg',id:'svg-'+basename(path),mime:'image/svg+xml',bytes:new TextEncoder().encode('<svg/>'),name:basename(path),path,cachedInBlobDir:false}
}

const sha256=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex')

function thumbnail(path:string,bytes:Uint8Array,sourceHash:string,width=640,height=480):WorkerThumbnail{
 return {id:sha256(bytes),mime:'image/webp',width,height,sourceHash,path}
}

function imageRead(metadata:WorkerThumbnail,overrides:Partial<ToolEvent>={}):ToolEvent{
 const name=basename(metadata.path)
 return tool({kind:'read',label:'View Image '+name,target:name,thumbnail:metadata,...overrides})
}

const settle=async()=>{for(let i=0;i<8;i++)await Promise.resolve()}

const flushIo=async()=>{
 for(let i=0;i<4;i++){
  const {promise,resolve}=Promise.withResolvers<void>()
  setImmediate(resolve)
  await promise
  await settle()
 }
}

type ExtraOptions={
 loadThumbnail?:(workerId:string,thumbnail:WorkerThumbnail)=>Promise<Uint8Array|undefined>
 loadOriginal?:(thumbnail:WorkerThumbnail,signal?:AbortSignal)=>Promise<StagedBlob|undefined>
 defaultOriginal?:boolean
 publish?:(image:StagedBlob,cached:boolean)=>void
 unavailable?:(path:string)=>void
 stage?:(image:StagedBlob)=>Promise<boolean>
}

function harness(load:(path:string)=>Promise<LoadedReadImage|undefined>,extra:ExtraOptions={}){
 const calls={
  loads:[] as string[],
  thumbnailLoads:[] as {workerId:string;thumbnail:WorkerThumbnail}[],
  originalLoads:[] as {thumbnail:WorkerThumbnail;signal?:AbortSignal}[],
  stages:[] as StagedBlob[],
  publishes:[] as {image:StagedBlob;cached:boolean}[],
  refreshes:0,
  opens:[] as string[],
  unavailable:[] as string[],
 }
 const waiters:Array<{ready:()=>boolean;resolve:()=>void}>=[]
 const check=()=>{
  for(let i=waiters.length-1;i>=0;i--){
   if(!waiters[i].ready())continue
   waiters[i].resolve()
   waiters.splice(i,1)
  }
 }
 const previews=new WorkerReadPreviews({
  load:async path=>{calls.loads.push(path);return load(path)},
   ...(extra.loadThumbnail?{loadThumbnail:async(workerId,t)=>{
   calls.thumbnailLoads.push({workerId,thumbnail:t})
   return extra.loadThumbnail!(workerId,t)
  }}:{}),
  ...(extra.loadOriginal?{loadOriginal:async(t,signal)=>{
   calls.originalLoads.push({thumbnail:t,signal})
   return extra.loadOriginal!(t,signal)
  }}:extra.defaultOriginal?{}:{loadOriginal:async()=>undefined}),
  stage:async image=>{
   calls.stages.push(image)
   return extra.stage?extra.stage(image):false
  },
   publish:(image,cached)=>{
   calls.publishes.push({image,cached})
   extra.publish?.(image,cached)
   check()
  },
  refresh:()=>{
   calls.refreshes++
   check()
  },
  open:path=>{
   calls.opens.push(path)
   check()
  },
  unavailable:path=>{
   calls.unavailable.push(path)
   extra.unavailable?.(path)
   check()
  },
 })
 const waitFor=(ready:()=>boolean)=>{
  if(ready())return Promise.resolve()
  const {promise,resolve}=Promise.withResolvers<void>()
  waiters.push({ready,resolve})
  return promise
 }
 const waitForRefresh=(count:number)=>waitFor(()=>calls.refreshes>=count)
 return {previews,calls,waitFor,waitForRefresh}
}

describe('WorkerReadPreviews',()=>{
 test('lazy Codex View Image read shows a button, loads on demand, and opens the registered image',async()=>{
  const cwd=join(process.cwd(),'work'),path=join(cwd,'shots','shot.png')
  const key='orch.chat.w.d.tool.1'
  const fallback:Node[]=[{id:key+'.file.1',k:'section',p:{head:'shot.png'},c:[]}]
  const read=tool({kind:'read',label:'View Image shots/shot.png',target:'shots/shot.png',
   files:['shots/shot.png'],locations:[{path:'shots/shot.png'}],
   content:[{type:'content',content:{type:'resource_link',uri:'shots/shot.png',name:'shots/shot.png'}}]})
  const loaded=png(path)
  const {previews,calls,waitForRefresh}=harness(()=>Promise.resolve(loaded))
  previews.begin('w')
  const initial=previews.render(key,[{tool:read,fallback}],cwd)!
  expect(initial.map(node=>node.id)).toEqual([key+'.readShow',fallback[0].id])
  expect(initial[0]).toMatchObject({k:'button',p:{text:'Show image',actions:{click:'orch.read.show='+key}}})
  expect(calls.loads).toEqual([])
  expect(previews.handle('orch.read.show=other')).toBe(false)
  expect(previews.handle('orch.read.open='+path)).toBe(false)
  expect(previews.handle('orch.read.toggle='+key)).toBe(false)
  expect(previews.handle('orch.read.show='+key)).toBe(true)
  expect(calls.loads).toEqual([path])
  expect(calls.refreshes).toBe(1)
  await waitForRefresh(2)
  expect(calls.publishes).toHaveLength(1)
  expect(calls.publishes[0].cached).toBe(false)
  expect(calls.publishes[0].image).toMatchObject({id:loaded.id,mime:'image/png'})
  expect(calls.publishes[0].image.bytes).toEqual(loaded.bytes)
  previews.begin('w')
  const shown=previews.render(key,[{tool:read,fallback}],cwd)!
  expect(shown).toHaveLength(2)
  const row=shown[0],image=row.c![0]
  expect(row).toMatchObject({id:key+'.readImages',k:'row',p:{role:'omp.reads.images'}})
  expect(image.id).toBe(key+'.readImage.0.pic')
  expect(image.p).toMatchObject({role:'omp.reads.image',blob:loaded.id,w:16,h:9,alt:'shot.png',path,title:path})
  expect(image.p?.hovercard?.p?.role).toBe('omp.reads.peek')
  expect(image.c?.[0].p?.text).toBe('shot.png · 16×9')
  expect(previews.handle(image.p!.actions.click)).toBe(false)
  expect(calls.opens).toEqual([])
  expect(previews.handle(pathActions(shown)[0])).toBe(true)
  expect(calls.opens).toEqual([path])
  expect(previews.handle('orch.read.open='+path)).toBe(false)
  expect(previews.handle('orch.read.open='+image.id+'=x')).toBe(false)
 })

 test('mixed reads keep non-image, missing, invalid and unsupported fallbacks after the gallery',async()=>{
  const cwd=join(process.cwd(),'work')
  const shot=join(cwd,'shot.png'),icon=join(cwd,'icon.svg'),missing=join(cwd,'missing.png'),bad=join(cwd,'bad.png')
  const key='orch.chat.w.d.tool.2'
  const fallback=(id:string):Node=>({id,k:'text',p:{text:id}})
  const entries:Entry[]=[
   {tool:tool({kind:'read',label:'Read',target:'notes.txt'}),fallback:[fallback('notes')]},
   {tool:tool({kind:'read',label:'Read',target:'shot.png'}),fallback:[fallback('shot')]},
   {tool:tool({kind:'read',label:'Read',target:'missing.png'}),fallback:[fallback('missing')]},
   {tool:tool({kind:'read',label:'View Image icon.svg',files:[icon]}),fallback:[fallback('icon')]},
   {tool:tool({kind:'read',label:'Read',target:'bad.png'}),fallback:[fallback('bad')]},
   {tool:tool({kind:'read',label:'Read',target:'clip.mp4'}),fallback:[fallback('clip')]},
   {tool:tool({kind:'read',label:'Read',target:'https://example.org/shot.png'}),fallback:[fallback('remote')]},
   {tool:tool({kind:'read',label:'Read',target:'\\\\server\\share\\shot.png'}),fallback:[fallback('unc')]},
  ]
  const {previews,calls,waitForRefresh}=harness(async path=>{
   if(path===missing)return undefined
   if(path===bad)throw new Error('invalid image')
   return path===shot?png(shot):{...svg(icon),cachedInBlobDir:true}
  })
  previews.begin('w')
  const initial=previews.render(key,entries,cwd)!
  expect(initial[0].p?.text).toBe('Show images')
  expect(initial.slice(1).map(node=>node.id)).toEqual(['notes','shot','missing','icon','bad','clip','remote','unc'])
  expect(calls.loads).toEqual([])
  expect(previews.handle('orch.read.show='+key)).toBe(true)
  await waitForRefresh(5)
  expect(calls.loads).toEqual([shot,missing,icon,bad])
  expect(calls.publishes.map(publish=>publish.image.mime)).toEqual(['image/png','image/svg+xml'])
  expect(calls.publishes.map(publish=>publish.cached)).toEqual([false,true])
  const body=previews.render(key,entries,cwd)!
  expect(body[0].p?.role).toBe('omp.reads.images')
  expect(body[0].c?.map(node=>node.p?.path)).toEqual([shot,icon])
  expect(body[0].c?.map(node=>node.c?.[0].p?.text)).toEqual(['shot.png · 16×9','icon.svg'])
  expect(pathActions(body)).toHaveLength(2)
  expect(body.slice(3).map(node=>node.id)).toEqual(['notes','shot','missing','icon','bad','clip','remote','unc'])
 })

 test('loads lazily and sequentially, deduplicating paths per worker across groups',async()=>{
  const cwd=join(process.cwd(),'work'),a=join(cwd,'a.png'),b=join(cwd,'b.png')
  const first=Promise.withResolvers<LoadedReadImage|undefined>(),second=Promise.withResolvers<LoadedReadImage|undefined>()
  const {previews,calls,waitForRefresh}=harness(path=>path===a?first.promise:second.promise)
  const read=(target:string)=>tool({kind:'read',label:'Read',target})
  const keyA='orch.chat.w.d.tool.10',keyB='orch.chat.w.d.tool.11',keyC='orch.chat.w.d.tool.12'
  previews.begin('w')
  previews.render(keyA,[{tool:read('a.png'),fallback:[]},{tool:read('b.png'),fallback:[]}],cwd)
  previews.render(keyB,[{tool:read('a.png'),fallback:[]}],cwd)
  previews.render(keyC,[{tool:read('a.png'),fallback:[]},{tool:read('a.png'),fallback:[]}],cwd)
  expect(calls.loads).toEqual([])
  expect(previews.handle('orch.read.show='+keyA)).toBe(true)
  expect(calls.loads).toEqual([a])
  expect(previews.handle('orch.read.show='+keyB)).toBe(true)
  expect(previews.handle('orch.read.show='+keyC)).toBe(true)
  expect(calls.loads).toEqual([a])
  first.resolve(png(a))
  await waitForRefresh(4)
  expect(calls.loads).toEqual([a,b])
  expect(calls.publishes).toHaveLength(1)
  previews.begin('w')
  const groupA=previews.render(keyA,[{tool:read('a.png'),fallback:[]},{tool:read('b.png'),fallback:[]}],cwd)!
  expect(groupA[0].c?.map(node=>node.p?.path)).toEqual([a])
  const groupB=previews.render(keyB,[{tool:read('a.png'),fallback:[]}],cwd)!
  expect(groupB[0].c?.map(node=>node.p?.path)).toEqual([a])
  const groupC=previews.render(keyC,[
   {tool:read('a.png'),fallback:[{id:'dup-a',k:'text'}]},
   {tool:read('a.png'),fallback:[{id:'dup-b',k:'text'}]},
  ],cwd)!
  expect(groupC).toHaveLength(2)
  expect(groupC[0].c?.map(node=>node.p?.path)).toEqual([a])
  expect(calls.loads).toEqual([a,b])
  second.resolve(png(b))
  await waitForRefresh(5)
  expect(calls.loads).toEqual([a,b])
  expect(calls.publishes).toHaveLength(2)
  previews.begin('w')
  const all=previews.render(keyA,[{tool:read('a.png'),fallback:[]},{tool:read('b.png'),fallback:[]}],cwd)!
  expect(all[0].c?.map(node=>node.id)).toEqual([keyA+'.readImage.0.pic',keyA+'.readImage.1.pic'])
  expect(all[0].c?.map(node=>node.p?.path)).toEqual([a,b])
 })

 test('stale worker or reset loads are ignored and registrations clear each render',async()=>{
  const cwd=join(process.cwd(),'work'),path=join(cwd,'a.png')
  const pending=Promise.withResolvers<LoadedReadImage|undefined>()
  const {previews,calls}=harness(()=>pending.promise)
  const read=tool({kind:'read',label:'Read',target:path})
  const key='orch.chat.w.d.tool.20'
  previews.begin('w')
  previews.render(key,[{tool:read,fallback:[{id:'fb',k:'text'}]}],cwd)
  expect(previews.handle('orch.read.show='+key)).toBe(true)
  expect(calls.loads).toEqual([path])
  const refreshes=calls.refreshes
  previews.reset()
  pending.resolve(png(path))
  await pending.promise
  await Promise.resolve()
  expect(calls.publishes).toHaveLength(0)
  expect(calls.refreshes).toBe(refreshes)
  expect(calls.opens).toEqual([])
  expect(previews.handle('orch.read.show='+key)).toBe(false)
  previews.begin('w')
  previews.render(key,[{tool:read,fallback:[]}],cwd)
  previews.begin('w')
  expect(previews.handle('orch.read.show='+key)).toBe(false)

  const next=Promise.withResolvers<LoadedReadImage|undefined>()
  const other=harness(()=>next.promise)
  const otherKey='orch.chat.w.d.tool.21'
  other.previews.begin('w')
  other.previews.render(otherKey,[{tool:read,fallback:[]}],cwd)
  expect(other.previews.handle('orch.read.show='+otherKey)).toBe(true)
  other.previews.begin('other')
  next.resolve(png(path))
  await next.promise
  await Promise.resolve()
  expect(other.calls.publishes).toHaveLength(0)
  expect(other.calls.refreshes).toBe(1)
  expect(other.previews.handle('orch.read.show='+otherKey)).toBe(false)
  other.previews.begin('w')
  const reset=other.previews.render(otherKey,[{tool:read,fallback:[]}],cwd)!
  expect(reset[0].p?.text).toBe('Show image')
 })

 test('recognizes only local image read paths, resolving against the worker cwd and file URLs',async()=>{
  const cwd=join(process.cwd(),'work')
  const cases:Array<{name:string;tool:ToolEvent;expected?:string}>=[
   {name:'content resource link',tool:tool({kind:'read',label:'View Image',content:[
    {type:'content',content:{type:'resource_link',uri:'shots/linked.png',name:'shots/linked.png'}},
   ]}),expected:join(cwd,'shots','linked.png')},
   {name:'label path',tool:tool({kind:'read',label:'View Image shots/label.png'}),expected:join(cwd,'shots','label.png')},
   {name:'local file URL',tool:tool({kind:'read',label:'View Image',target:pathToFileURL(join(cwd,'url.png')).href}),expected:join(cwd,'url.png')},
   {name:'remote URL',tool:tool({kind:'read',label:'Read',target:'https://example.org/a.png'})},
   {name:'file URL with host',tool:tool({kind:'read',label:'Read',target:'file://server/share/a.png'})},
   {name:'UNC path',tool:tool({kind:'read',label:'Read',target:'\\\\server\\share\\a.png'})},
   {name:'slash UNC path',tool:tool({kind:'read',label:'Read',target:'//server/share/a.png'})},
   {name:'media path',tool:tool({kind:'read',label:'Read',target:'clip.mp4'})},
   {name:'text path',tool:tool({kind:'read',label:'Read',target:'notes.txt'})},
   {name:'execute tool',tool:tool({kind:'execute',label:'Read',target:'a.png'})},
   {name:'failed read',tool:tool({kind:'read',label:'Read',target:'a.png',state:'err'})},
   {name:'remote resource link does not fall back to its name',tool:tool({kind:'read',label:'Read',content:[
    {type:'content',content:{type:'resource_link',uri:'https://example.org/a.png',name:'a.png'}},
   ]})},
  ]
  for(const item of cases){
   const {previews,calls,waitForRefresh}=harness(async path=>png(path))
   previews.begin('w')
   const key='orch.chat.w.d.tool.30'
   const body=previews.render(key,[{tool:item.tool,fallback:[{id:'fb',k:'text'}]}],cwd)
   if(!item.expected){
    expect(body,item.name).toBeUndefined()
    expect(calls.loads,item.name).toEqual([])
    continue
   }
   expect(body?.[0].p?.actions?.click,item.name).toBe('orch.read.show='+key)
   expect(previews.handle('orch.read.show='+key),item.name).toBe(true)
   await waitForRefresh(2)
   expect(calls.loads,item.name).toEqual([item.expected])
   expect(previews.render(key,[{tool:item.tool,fallback:[]}],cwd)?.[0]?.c?.[0]?.p?.path,item.name).toBe(item.expected)
  }
 })

 test('auto-loads verified thumbnails once and replaces a path-only fallback with a clickable path',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'worker-read-previews-'))
  try{
   const cwd=join(dir,'work'),original=join(cwd,'shot.png')
   const bytes=new Uint8Array([9,8,7,6])
   const metadata=thumbnail(original,bytes,'a'.repeat(64),640,480)
   const key='orch.chat.w.d.tool.40'
   const fallback:Node[]=[{id:key+'.detail',k:'text',p:{text:'shot.png'}}]
   const read=tool({kind:'read',label:'View Image shots/shot.png',target:'shots/shot.png',thumbnail:metadata})
   const {previews,calls,waitFor}=harness(async()=>{throw new Error('original read during auto load')},{loadThumbnail:async(workerId,t)=>{
    expect(workerId).toBe('w')
    expect(t).toEqual(metadata)
    return bytes
   },stage:async()=>true})
   previews.begin('w')
   const initial=previews.render(key,[{tool:read,fallback}],cwd)!
   expect(calls.loads).toEqual([])
   expect(calls.thumbnailLoads).toHaveLength(1)
   expect(initial.map(node=>node.id)).toEqual([fallback[0].id])
   await waitFor(()=>calls.publishes.length===1&&calls.refreshes>=1)
   expect(calls.stages).toEqual([{id:metadata.id,mime:'image/webp',bytes}])
   expect(calls.publishes[0]).toEqual({image:{id:metadata.id,mime:'image/webp',bytes},cached:true})
   previews.begin('w')
   const body=previews.render(key,[{tool:read,fallback}],cwd)!
   expect(body[0]).toMatchObject({id:key+'.readImages',k:'row',p:{role:'omp.reads.images',wrap:true}})
   const image=body[0].c![0]
   expect(image.id).toBe(key+'.readImage.0.pic')
   expect(image.p).toMatchObject({role:'omp.reads.image',blob:metadata.id,w:640,h:480,alt:'shot.png (preview only)',path:original,title:original})
   expect(image.c?.[0].p?.text).toBe('shot.png · 640×480 · preview only')
   expect(image.p?.hovercard).toMatchObject({k:'col',p:{role:'omp.reads.peek'}})
   expect(image.p?.hovercard?.c?.[0].p).toMatchObject({blob:metadata.id,w:640,h:480,alt:'shot.png (preview only)'})
   expect(image.p?.hovercard?.c?.[1].p?.text).toBe('shot.png · 640×480 · preview only')
   expect(pathActions(body)).toHaveLength(1)
   expect(calls.loads).toEqual([])
   expect(calls.thumbnailLoads).toHaveLength(1)
   const refreshes=calls.refreshes
   previews.begin('w')
   expect(previews.render(key,[{tool:read,fallback}],cwd)).toHaveLength(2)
   expect(calls.thumbnailLoads).toHaveLength(1)
   expect(calls.publishes).toHaveLength(1)
   expect(calls.refreshes).toBe(refreshes)
  }finally{rmSync(dir,{recursive:true,force:true})}
 })

 test('auto thumbnails publish uncached when staging is unavailable and reject bad hashes without retry',async()=>{
  const cwd=join(process.cwd(),'work'),original=join(cwd,'shot.png')
  const goodBytes=new Uint8Array([1,1,1]),badBytes=new Uint8Array([2,2,2])
  const good=thumbnail(original,goodBytes,'b'.repeat(64),320,200)
  const bad=thumbnail(original,badBytes,'c'.repeat(64),320,200)
  const key='orch.chat.w.d.tool.41'
  const fallback=(id:string):Node=>({id,k:'text',p:{text:id}})
  const goodRead=tool({kind:'read',label:'View Image shot.png',target:'shot.png',thumbnail:good})
  const badRead=tool({kind:'read',label:'View Image shot.png',target:'shot.png',thumbnail:bad})
  const {previews,calls,waitFor}=harness(()=>Promise.resolve(undefined),{loadThumbnail:async(workerId,t)=>{
   if(t.id===good.id)return goodBytes
   return new Uint8Array([3,3,3])
  }})
  previews.begin('w')
  const initial=previews.render(key,[
   {tool:goodRead,fallback:[fallback('good')]},
   {tool:badRead,fallback:[fallback('bad')]},
  ],cwd)!
  expect(initial.map(node=>node.id)).toEqual(['good','bad'])
  await waitFor(()=>calls.publishes.length===1&&calls.refreshes>=1)
  expect(calls.publishes[0]).toEqual({image:{id:good.id,mime:'image/webp',bytes:goodBytes},cached:false})
  previews.begin('w')
  const body=previews.render(key,[
   {tool:goodRead,fallback:[fallback('good')]},
   {tool:badRead,fallback:[fallback('bad')]},
  ],cwd)!
  expect(body[0].c?.map(node=>node.p?.blob)).toEqual([good.id])
  expect(body.slice(2).map(node=>node.id)).toEqual(['good','bad'])
  expect(calls.thumbnailLoads).toHaveLength(2)
  expect(calls.publishes).toHaveLength(1)
 })

 test('thumbnail metadata without loadThumbnail keeps legacy lazy Show and loads no original until asked',async()=>{
  const cwd=join(process.cwd(),'work'),path=join(cwd,'shots','shot.png')
  const key='orch.chat.w.d.tool.42'
  const metadata=thumbnail(path,new Uint8Array([5,5,5]),'d'.repeat(64),800,600)
  const read=tool({kind:'read',label:'View Image shots/shot.png',target:'shots/shot.png',thumbnail:metadata})
  const loaded=png(path,32,18)
  const {previews,calls,waitForRefresh}=harness(()=>Promise.resolve(loaded))
  previews.begin('w')
  const initial=previews.render(key,[{tool:read,fallback:[{id:'fb',k:'text'}]}],cwd)!
  expect(initial[0]).toMatchObject({id:key+'.readShow',k:'button',p:{text:'Show image'}})
  expect(calls.loads).toEqual([])
  expect(calls.thumbnailLoads).toEqual([])
  expect(previews.handle('orch.read.show='+key)).toBe(true)
  await waitForRefresh(2)
  expect(calls.loads).toEqual([path])
  expect(calls.publishes).toHaveLength(1)
  previews.begin('w')
  const body=previews.render(key,[{tool:read,fallback:[]}],cwd)!
  expect(body[0].c?.[0].p).toMatchObject({path,w:32,h:18})
  expect(body[0].c?.[0].c?.[0].p?.text).toBe('shot.png · 32×18')
 })

 test('grouped reads replace file rows once, keeping diagnostics and unresolved rows',async()=>{
  const cwd=join(process.cwd(),'work'),key='orch.chat.w.d.tool.42'
  const path=join(cwd,'shots','a.png'),bytes=new Uint8Array([1,2,3])
  const read=imageRead(thumbnail(path,bytes,sha256(bytes)),{target:'shots/a.png'})
  const output:Node={id:'details',k:'code',p:{text:'Color profile missing',path}}
  const pending:Node={id:'pending',k:'section',p:{role:'omp.tool.file',head:'b.png'},c:[]}
  const entries:Entry[]=[
   {tool:read,fallback:[{id:'first',k:'section',p:{role:'omp.tool.file',head:'shots/a.png'},c:[
    {id:'caption',k:'code',p:{text:'shots/a.png\n'}},output,
   ]}]},
   {tool:read,fallback:[{id:'repeat',k:'section',p:{role:'omp.tool.file',head:path},c:[]}]},
   {tool:tool({kind:'read',target:'b.png'}),fallback:[pending]},
  ]
  const {previews,calls,waitFor}=harness(async()=>undefined,{loadThumbnail:async()=>bytes})
  previews.begin('w')
  previews.render(key,entries,cwd)
  await waitFor(()=>calls.refreshes>0)
  const body=previews.render(key,entries,cwd)!
  expect(pathActions(body)).toEqual(['orch.read.open='+key+'.readImage.0.pic'])
  expect(body[1].p?.text).toBe(path)
  expect(body[2].id).toBe(key+'.readShow')
  expect(body.slice(3)).toEqual([output,pending])
  expect(calls.loads).toEqual([])
 })

 test('mixed thumbnail and legacy reads auto-show thumbnails and keep Show for legacy entries',async()=>{
  const cwd=join(process.cwd(),'work'),shot=join(cwd,'shot.png'),other=join(cwd,'other.png')
  const thumbBytes=new Uint8Array([4,4,4])
  const metadata=thumbnail(shot,thumbBytes,'e'.repeat(64),640,360)
  const key='orch.chat.w.d.tool.43'
  const thumbRead=tool({kind:'read',label:'View Image shot.png',target:'shot.png',thumbnail:metadata})
  const legacyRead=tool({kind:'read',label:'View Image other.png',target:'other.png'})
  const fallback=(id:string):Node=>({id,k:'text',p:{text:id}})
  const entries:Entry[]=[
   {tool:thumbRead,fallback:[fallback('thumb')]},
   {tool:legacyRead,fallback:[fallback('legacy')]},
  ]
  const {previews,calls,waitFor}=harness(async path=>path===other?png(other,24,12):undefined,{loadThumbnail:async()=>thumbBytes})
  previews.begin('w')
  const initial=previews.render(key,entries,cwd)!
  expect(initial[0].p?.text).toBe('Show image')
  expect(initial.slice(1).map(node=>node.id)).toEqual(['thumb','legacy'])
  expect(calls.loads).toEqual([])
  expect(calls.thumbnailLoads).toHaveLength(1)
  await waitFor(()=>calls.publishes.length===1&&calls.refreshes>=1)
  previews.begin('w')
  const auto=previews.render(key,entries,cwd)!
  expect(auto[0].p?.role).toBe('omp.reads.images')
  expect(auto[0].c?.map(node=>node.p?.blob)).toEqual([metadata.id])
  expect(pathActions(auto)).toHaveLength(1)
  expect(auto[2]).toMatchObject({id:key+'.readShow',k:'button',p:{text:'Show image'}})
  expect(auto.slice(3).map(node=>node.id)).toEqual(['thumb','legacy'])
  expect(previews.handle('orch.read.show='+key)).toBe(true)
  await waitFor(()=>calls.publishes.length===2)
  expect(calls.loads).toEqual([other])
  previews.begin('w')
  const expanded=previews.render(key,entries,cwd)!
  expect(expanded[0].c?.map(node=>node.p?.path)).toEqual([shot,other])
  expect(pathActions(expanded)).toHaveLength(2)
  expect(expanded.slice(3).map(node=>node.id)).toEqual(['thumb','legacy'])
 })

 test('deduplicates thumbnail loads by hash while keeping versions and distinct original targets',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'worker-read-previews-'))
  try{
   const cwd=join(dir,'work'),a=join(cwd,'a.png'),b=join(cwd,'b.png')
   mkdirSync(cwd,{recursive:true})
   const originalBytes=new Uint8Array([10,20,30])
   writeFileSync(a,originalBytes)
   writeFileSync(b,originalBytes)
   const sourceHash=sha256(originalBytes)
   const sharedThumb=new Uint8Array([4,5,6]),shared=thumbnail(a,sharedThumb,sourceHash,100,50)
   const versionThumb=new Uint8Array([7,8,9]),version=thumbnail(a,versionThumb,sha256(new Uint8Array([11,22,33])),100,50)
   const sharedAtB={...shared,path:b}
   const key='orch.chat.w.d.tool.50'
   const read=(path:string,meta:WorkerThumbnail)=>tool({kind:'read',label:'Read',target:path,thumbnail:meta})
   const entries:Entry[]=[
    {tool:read('a.png',shared),fallback:[{id:'fb-a',k:'text'}]},
    {tool:read('a.png',version),fallback:[{id:'fb-v2',k:'text'}]},
    {tool:read('b.png',sharedAtB),fallback:[{id:'fb-b',k:'text'}]},
    {tool:read('a.png',shared),fallback:[{id:'fb-repeat',k:'text'}]},
   ]
   const {previews,calls,waitFor}=harness(()=>Promise.resolve(undefined),{loadThumbnail:async(workerId,t)=>{
    if(t.id===shared.id)return sharedThumb
    if(t.id===version.id)return versionThumb
    return undefined
   }})
   previews.begin('w')
   previews.render(key,entries,cwd)
   expect(calls.thumbnailLoads.map(call=>call.thumbnail.id).sort()).toEqual([shared.id,version.id].sort())
   await waitFor(()=>calls.publishes.length===2&&calls.refreshes>=1)
   expect(calls.publishes.map(publish=>publish.image.id).sort()).toEqual([shared.id,version.id].sort())
   previews.begin('w')
   const body=previews.render(key,entries,cwd)!
   const row=body.find(node=>node.id===key+'.readImages')!
   expect(row.c?.map(node=>node.p?.path)).toEqual([a,a,b])
   expect(row.c?.map(node=>node.p?.blob)).toEqual([shared.id,version.id,shared.id])
   expect(body).toHaveLength(4)
   const actions=pathActions(body)
   expect(calls.thumbnailLoads).toHaveLength(2)
   expect(previews.handle(actions[0])).toBe(true)
   expect(previews.handle(actions[2])).toBe(true)
   await waitFor(()=>calls.opens.length===2)
   expect([...calls.opens].sort()).toEqual([a,b].sort())
   expect(calls.unavailable).toEqual([])
  }finally{rmSync(dir,{recursive:true,force:true})}
 })

 test('missing or invalid thumbnail bytes keep fallback, publish nothing, and do not retry',async()=>{
  const cwd=join(process.cwd(),'work'),path=join(cwd,'shot.png')
  const missing=thumbnail(path,new Uint8Array([6,6,6]),'f'.repeat(64),320,200)
  const invalid=thumbnail(path,new Uint8Array([5,5,5]),'0'.repeat(64),320,200)
  const key='orch.chat.w.d.tool.70'
  const fallback:Node[]=[
   {id:key+'.missing',k:'text',p:{text:'shot.png'}},
   {id:key+'.invalid',k:'text',p:{text:'shot.png'}},
  ]
  const entries:Entry[]=[
   {tool:tool({kind:'read',label:'View Image shot.png',target:'shot.png',thumbnail:missing}),fallback:[fallback[0]]},
   {tool:tool({kind:'read',label:'View Image shot.png',target:'shot.png',thumbnail:invalid}),fallback:[fallback[1]]},
  ]
  const {previews,calls,waitFor}=harness(()=>Promise.resolve(undefined),{loadThumbnail:async(workerId,t)=>{
   return t.id===missing.id?undefined:new Uint8Array([1])
  }})
  previews.begin('w')
  const initial=previews.render(key,entries,cwd)!
  expect(initial).toEqual(fallback)
  await waitFor(()=>calls.refreshes>=1)
  expect(calls.publishes).toEqual([])
  await settle()
  const refreshes=calls.refreshes
  previews.begin('w')
  const body=previews.render(key,entries,cwd)!
  expect(body).toEqual(fallback)
  expect(previews.handle('orch.read.show='+key)).toBe(false)
  expect(calls.thumbnailLoads).toHaveLength(2)
  expect(calls.publishes).toEqual([])
  expect(calls.refreshes).toBe(refreshes)
 })

 test('stale worker or reset ignores thumbnail loads and async original availability checks',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'worker-read-previews-'))
  try{
   const cwd=join(dir,'work'),original=join(cwd,'shot.png')
   mkdirSync(cwd,{recursive:true})
   const originalBytes=new Uint8Array([1,2,3])
   writeFileSync(original,originalBytes)
   const thumbBytes=new Uint8Array([6,6,6])
   const metadata=thumbnail(original,thumbBytes,sha256(originalBytes),320,200)
   const key='orch.chat.w.d.tool.80'
   const read=tool({kind:'read',label:'View Image shot.png',target:'shot.png',thumbnail:metadata})
   const pending=Promise.withResolvers<Uint8Array|undefined>()
   const {previews,calls}=harness(()=>Promise.resolve(undefined),{loadThumbnail:()=>pending.promise})
   previews.begin('w')
   previews.render(key,[{tool:read,fallback:[{id:'fb',k:'text'}]}],cwd)
   expect(calls.thumbnailLoads).toHaveLength(1)
   previews.reset()
   pending.resolve(thumbBytes)
   await pending.promise
   await settle()
   expect(calls.publishes).toEqual([])
   expect(calls.refreshes).toBe(0)

   const loaded=harness(()=>Promise.resolve(undefined),{loadThumbnail:async()=>thumbBytes})
   loaded.previews.begin('w')
   loaded.previews.render(key,[{tool:read,fallback:[]}],cwd)
   await loaded.waitFor(()=>loaded.calls.publishes.length===1&&loaded.calls.refreshes>=1)
   loaded.previews.begin('w')
   const body=loaded.previews.render(key,[{tool:read,fallback:[]}],cwd)!
   expect(loaded.previews.handle(pathActions(body)[0])).toBe(true)
   loaded.previews.reset()
   await flushIo()
   expect(loaded.calls.opens).toEqual([])
   expect(loaded.calls.unavailable).toEqual([])

   const changed=harness(()=>Promise.resolve(undefined),{loadThumbnail:async()=>thumbBytes})
   changed.previews.begin('w')
   changed.previews.render(key,[{tool:read,fallback:[]}],cwd)
   await changed.waitFor(()=>changed.calls.publishes.length===1&&changed.calls.refreshes>=1)
   changed.previews.begin('w')
   const shown=changed.previews.render(key,[{tool:read,fallback:[]}],cwd)!
   expect(changed.previews.handle(pathActions(shown)[0])).toBe(true)
   changed.previews.begin('w')
   changed.previews.render(key,[{tool:tool({kind:'read',label:'View Image shot.png',target:'shot.png',thumbnail:{...metadata,sourceHash:'f'.repeat(64)}}),fallback:[]}],cwd)
   await flushIo()
   expect(changed.calls.opens).toEqual([])
   expect(changed.calls.unavailable).toEqual([])
  }finally{rmSync(dir,{recursive:true,force:true})}
 })

 test('opens thumbnail originals only after availability check and notifies unavailable for changed or missing files',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'worker-read-previews-'))
  try{
   const cwd=join(dir,'work'),original=join(cwd,'shot.png')
   mkdirSync(cwd,{recursive:true})
   const originalBytes=new Uint8Array([1,2,3,4])
   writeFileSync(original,originalBytes)
   const thumbBytes=new Uint8Array([8,8,8])
   const metadata=thumbnail(original,thumbBytes,sha256(originalBytes),320,200)
   const key='orch.chat.w.d.tool.60'
   const read=tool({kind:'read',label:'View Image shot.png',target:'shot.png',thumbnail:metadata})
   const {previews,calls,waitFor}=harness(()=>Promise.resolve(undefined),{loadThumbnail:async()=>thumbBytes})
   previews.begin('w')
   previews.render(key,[{tool:read,fallback:[]}],cwd)
   await waitFor(()=>calls.publishes.length===1&&calls.refreshes>=1)
   previews.begin('w')
   const body=previews.render(key,[{tool:read,fallback:[]}],cwd)!
   const [open]=pathActions(body)
   expect(previews.handle(open)).toBe(true)
   await waitFor(()=>calls.opens.length===1)
   expect(calls.opens).toEqual([original])
   expect(calls.unavailable).toEqual([])
   writeFileSync(original,new Uint8Array([9,9,9]))
   expect(previews.handle(open)).toBe(true)
   await waitFor(()=>calls.unavailable.length===1)
   expect(calls.opens).toEqual([original])
   expect(calls.unavailable).toEqual([original])
   unlinkSync(original)
   expect(previews.handle(open)).toBe(true)
   await waitFor(()=>calls.unavailable.length===2)
   expect(calls.opens).toEqual([original])
   expect(calls.unavailable).toEqual([original,original])
  }finally{rmSync(dir,{recursive:true,force:true})}
 })

 test('batches refreshes for 68 thumbnail reads with many repeated hashes',async()=>{
  const cwd=join(process.cwd(),'work')
  const key='orch.chat.w.d.tool.51'
  const uniqueBytes=Array.from({length:17},(_,i)=>new Uint8Array([i+1,2,3]))
  const bytesById=new Map<string,Uint8Array>()
  const paths=Array.from({length:68},(_,i)=>join(cwd,'shots','shot-'+i+'.png'))
  const entries:Entry[]=paths.map((path,i)=>{
   const index=i%uniqueBytes.length,bytes=uniqueBytes[index]
   bytesById.set(sha256(bytes),bytes)
   const meta=thumbnail(path,bytes,sha256(new TextEncoder().encode('source-'+index)),320,200)
   return {tool:tool({kind:'read',label:'Read',target:path,thumbnail:meta}),fallback:[{id:'fb-'+i,k:'text',p:{text:'fb-'+i}}]}
  })
  const {previews,calls,waitFor}=harness(()=>Promise.resolve(undefined),{loadThumbnail:async(workerId,t)=>{
   expect(workerId).toBe('w')
   return bytesById.get(t.id)
  }})
  previews.begin('w')
  const initial=previews.render(key,entries,cwd)!
  expect(initial.map(node=>node.id)).toEqual(paths.map((_,i)=>'fb-'+i))
  expect(calls.thumbnailLoads.length).toBeGreaterThan(0)
  expect(calls.thumbnailLoads.length).toBeLessThanOrEqual(4)
  await waitFor(()=>calls.publishes.length===17)
  await settle()
  expect(calls.thumbnailLoads).toHaveLength(17)
  expect(new Set(calls.thumbnailLoads.map(call=>call.thumbnail.id)).size).toBe(17)
  expect(calls.stages).toHaveLength(17)
  expect(calls.publishes).toHaveLength(17)
  expect(calls.refreshes).toBeGreaterThan(0)
  expect(calls.refreshes).toBeLessThan(10)
  previews.begin('w')
  const body=previews.render(key,entries,cwd)!
  const row=body[0]
  expect(row).toMatchObject({id:key+'.readImages',k:'row',p:{role:'omp.reads.images',wrap:true}})
  expect(row.c).toHaveLength(68)
  expect(row.c?.map(node=>node.p?.path)).toEqual(paths)
  expect(pathActions(body)).toHaveLength(paths.length)
  expect(body.slice(1+paths.length).map(node=>node.id)).toEqual(paths.map((_,i)=>'fb-'+i))
  expect(calls.thumbnailLoads).toHaveLength(17)
  expect(calls.publishes).toHaveLength(17)
 })

 test('switching workers ignores pending thumbnail completions',async()=>{
  const cwd=join(process.cwd(),'work'),path=join(cwd,'shot.png')
  const bytes=new Uint8Array([7,7,7])
  const metadata=thumbnail(path,bytes,'9'.repeat(64),320,200)
  const pending=Promise.withResolvers<Uint8Array|undefined>()
  let loads=0
  const {previews,calls,waitFor}=harness(()=>Promise.resolve(undefined),{loadThumbnail:()=>{
   loads++
   return loads===1?pending.promise:Promise.resolve(bytes)
  }})
  const key='orch.chat.w.d.tool.81'
  const read=tool({kind:'read',label:'View Image shot.png',target:'shot.png',thumbnail:metadata})
  const entries:Entry[]=[{tool:read,fallback:[{id:'fb',k:'text'}]}]
  previews.begin('w')
  previews.render(key,entries,cwd)
  expect(calls.thumbnailLoads).toHaveLength(1)
  previews.begin('other')
  pending.resolve(bytes)
  await pending.promise
  await settle()
  expect(calls.publishes).toEqual([])
  expect(calls.refreshes).toBe(0)
  previews.begin('w')
  const initial=previews.render(key,entries,cwd)!
  expect(initial.map(node=>node.id)).toEqual(['fb'])
  expect(calls.thumbnailLoads).toHaveLength(2)
  await waitFor(()=>calls.publishes.length===1)
  await settle()
  previews.begin('w')
  const ready=previews.render(key,entries,cwd)!
  expect(ready[0].c?.map(node=>node.p?.blob)).toEqual([metadata.id])
 })

 test('upgrades ready thumbnails to exact originals with thumbnail hover, staged publish-before-swap, and hash-safe clicks',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'worker-read-previews-'))
  try{
   const cwd=join(dir,'work'),original=join(cwd,'shot.png')
   mkdirSync(cwd,{recursive:true})
   const originalBytes=new Uint8Array([10,20,30,40])
   writeFileSync(original,originalBytes)
   const originalId=sha256(originalBytes)
   const thumbBytes=new Uint8Array([5,6,7])
   const metadata=thumbnail(original,thumbBytes,originalId,640,480)
   const key='orch.chat.w.d.tool.90'
   const read=imageRead(metadata)
   let previewsRef:WorkerReadPreviews|undefined
   const duringPublish:string[]=[]
   const {previews,calls,waitFor}=harness(()=>Promise.resolve(undefined),{
    loadThumbnail:async()=>thumbBytes,
    loadOriginal:async(thumbnail,signal)=>{
     expect(thumbnail).toEqual(metadata)
     expect(signal).toBeInstanceOf(AbortSignal)
     return {id:originalId,mime:'image/png',bytes:originalBytes}
    },
    stage:async image=>image.id===originalId,
    publish:image=>{
     if(image.id!==originalId)return
     const body=previewsRef!.render(key,[{tool:read,fallback:[]}],cwd)
     duringPublish.push(body?.[0]?.c?.[0]?.p?.blob)
    },
   })
   previewsRef=previews
   previews.begin('w')
   previews.render(key,[{tool:read,fallback:[{id:'fb',k:'text'}]}],cwd)
   await waitFor(()=>calls.publishes.length===2&&calls.refreshes>=2)
   expect(calls.originalLoads).toHaveLength(1)
   expect(calls.stages).toEqual([
    {id:metadata.id,mime:'image/webp',bytes:thumbBytes},
    {id:originalId,mime:'image/png',bytes:originalBytes},
   ])
   expect(calls.publishes).toEqual([
    {image:{id:metadata.id,mime:'image/webp',bytes:thumbBytes},cached:false},
    {image:{id:originalId,mime:'image/png',bytes:originalBytes},cached:true},
   ])
   expect(duringPublish).toEqual([metadata.id])
   previews.begin('w')
   const body=previews.render(key,[{tool:read,fallback:[]}],cwd)!
   const image=body[0].c![0]
   expect(image.p).toMatchObject({blob:originalId,w:640,h:480,alt:'shot.png',path:original,title:original})
   expect(image.p?.hovercard?.c?.[0].p).toMatchObject({blob:metadata.id,w:640,h:480,alt:'shot.png'})
   expect(image.p?.hovercard?.c?.[1].p?.text).toBe('shot.png · 640×480')
   expect(image.c?.[0].p?.text).toBe('shot.png · 640×480')
   expect(JSON.stringify(body)).not.toContain('preview only')
   expect(previews.handle(pathActions(body)[0])).toBe(true)
   await waitFor(()=>calls.opens.length===1)
   expect(calls.opens).toEqual([original])
   previews.begin('w')
   previews.render(key,[{tool:read,fallback:[]}],cwd)
   expect(calls.originalLoads).toHaveLength(1)
   expect(calls.publishes).toHaveLength(2)
  }finally{rmSync(dir,{recursive:true,force:true})}
 })

 test('labels thumbnails preview only while originals are pending or unavailable and does not label exact SVG thumbnails',async()=>{
  const cwd=join(process.cwd(),'work'),path=join(cwd,'shot.png')
  const thumbBytes=new Uint8Array([1,2,3])
  const metadata=thumbnail(path,thumbBytes,'a'.repeat(64),640,480)
  const pending=Promise.withResolvers<StagedBlob|undefined>()
  const key='orch.chat.w.d.tool.91'
  const read=imageRead(metadata)
  const {previews,calls,waitFor}=harness(()=>Promise.resolve(undefined),{
   loadThumbnail:async()=>thumbBytes,
   loadOriginal:()=>pending.promise,
  })
  previews.begin('w')
  previews.render(key,[{tool:read,fallback:[{id:'fb',k:'text'}]}],cwd)
  await waitFor(()=>calls.publishes.length===1&&calls.refreshes>=1)
  previews.begin('w')
  let body=previews.render(key,[{tool:read,fallback:[]}],cwd)!
  let image=body[0].c![0]
  expect(image.p).toMatchObject({blob:metadata.id,w:640,h:480,alt:'shot.png (preview only)'})
  expect(image.p?.hovercard?.c?.[0].p).toMatchObject({blob:metadata.id,alt:'shot.png (preview only)'})
  expect(image.p?.hovercard?.c?.[1].p?.text).toBe('shot.png · 640×480 · preview only')
  expect(image.c?.[0].p?.text).toBe('shot.png · 640×480 · preview only')
  pending.resolve(undefined)
  await flushIo()
  expect(calls.publishes).toHaveLength(1)
  previews.begin('w')
  body=previews.render(key,[{tool:read,fallback:[]}],cwd)!
  image=body[0].c![0]
  expect(image.p).toMatchObject({alt:'shot.png (preview only)'})
  expect(image.c?.[0].p?.text).toBe('shot.png · 640×480 · preview only')
  expect(calls.originalLoads).toHaveLength(1)

  const svgBytes=new TextEncoder().encode('<svg/>')
  const svgHash=sha256(svgBytes)
  const svgMetadata={id:svgHash,mime:'image/svg+xml',width:100,height:50,sourceHash:svgHash,path:join(cwd,'icon.svg')}
  const svgRead=imageRead(svgMetadata)
  const svgHarness=harness(()=>Promise.resolve(undefined),{loadThumbnail:async()=>svgBytes})
  svgHarness.previews.begin('w')
  svgHarness.previews.render(key,[{tool:svgRead,fallback:[{id:'fb',k:'text'}]}],cwd)
  await svgHarness.waitFor(()=>svgHarness.calls.publishes.length===1&&svgHarness.calls.refreshes>=1)
  svgHarness.previews.begin('w')
  const svgBody=svgHarness.previews.render(key,[{tool:svgRead,fallback:[]}],cwd)!
  const svgImage=svgBody[0].c![0]
  expect(svgImage.p).toMatchObject({blob:svgHash,w:100,h:50,alt:'icon.svg'})
  expect(svgImage.c?.[0].p?.text).toBe('icon.svg · 100×50')
  expect(svgHarness.calls.originalLoads).toEqual([])
  expect(svgHarness.calls.publishes).toHaveLength(1)
 })

 test('deduplicates original upgrades by sourceHash instead of thumbnail id across distinct paths and originals',async()=>{
  const cwd=join(process.cwd(),'work')
  const a=join(cwd,'a.png'),b=join(cwd,'b.png'),c=join(cwd,'c.png'),d=join(cwd,'d.png')
  const originalOne=new Uint8Array([1,2,3]),originalTwo=new Uint8Array([4,5,6])
  const sourceOne=sha256(originalOne),sourceTwo=sha256(originalTwo)
  const thumbA=new Uint8Array([7,8]),thumbB=new Uint8Array([9,10])
  const metaA=thumbnail(a,thumbA,sourceOne,100,50)
  const metaB=thumbnail(b,thumbB,sourceOne,100,50)
  const metaC=thumbnail(c,thumbA,sourceTwo,200,100)
  const metaD=thumbnail(d,thumbA,sourceOne,100,50)
  const key='orch.chat.w.d.tool.92'
  const entries:Entry[]=[
   {tool:imageRead(metaA),fallback:[]},
   {tool:imageRead(metaB),fallback:[]},
   {tool:imageRead(metaC),fallback:[]},
   {tool:imageRead(metaD),fallback:[]},
  ]
  const bytesById=new Map([[metaA.id,thumbA],[metaB.id,thumbB]])
  const {previews,calls,waitFor}=harness(()=>Promise.resolve(undefined),{
   loadThumbnail:async(workerId,t)=>bytesById.get(t.id),
   loadOriginal:async thumbnail=>thumbnail.sourceHash===sourceOne
    ?{id:sourceOne,mime:'image/png',bytes:originalOne}
    :{id:sourceTwo,mime:'image/png',bytes:originalTwo},
  })
  previews.begin('w')
  previews.render(key,entries,cwd)
  await waitFor(()=>calls.publishes.length===4&&calls.refreshes>=1)
  expect(calls.originalLoads.map(call=>call.thumbnail.sourceHash).sort()).toEqual([sourceOne,sourceTwo].sort())
  previews.begin('w')
  const body=previews.render(key,entries,cwd)!
  const row=body[0]
  expect(row.c?.map(node=>node.p?.path)).toEqual([a,b,c,d])
  expect(row.c?.map(node=>node.p?.blob)).toEqual([sourceOne,sourceOne,sourceTwo,sourceOne])
  expect(row.c?.map(node=>node.p?.hovercard?.c?.[0].p?.blob)).toEqual([metaA.id,metaB.id,metaA.id,metaA.id])
  expect(JSON.stringify(body)).not.toContain('preview only')
  expect(calls.originalLoads).toHaveLength(2)
  expect(calls.publishes).toHaveLength(4)
 })

 test('bounds original upgrade concurrency while upgrading every ready thumbnail',async()=>{
  const cwd=join(process.cwd(),'work')
  const count=20
  const entries:Entry[]=[]
  const bytesByHash=new Map<string,Uint8Array>()
  const bytesById=new Map<string,Uint8Array>()
  for(let i=0;i<count;i++){
   const bytes=new Uint8Array([i+1,7,9,11])
   const sourceHash=sha256(bytes)
   const thumbBytes=new Uint8Array([i+1,50,60])
   const meta=thumbnail(join(cwd,'shots','shot-'+i+'.png'),thumbBytes,sourceHash,320,200)
   bytesByHash.set(sourceHash,bytes)
   bytesById.set(meta.id,thumbBytes)
   entries.push({tool:imageRead(meta),fallback:[{id:'fb-'+i,k:'text'}]})
  }
  const key='orch.chat.w.d.tool.93'
  const pending:Array<{hash:string;resolve:(blob:StagedBlob|undefined)=>void}>=[]
  let active=0,maxActive=0
  const {previews,calls,waitFor}=harness(()=>Promise.resolve(undefined),{
   loadThumbnail:async(workerId,t)=>bytesById.get(t.id),
   loadOriginal:thumbnail=>{
    active++
    maxActive=Math.max(maxActive,active)
    const {promise,resolve}=Promise.withResolvers<StagedBlob|undefined>()
    pending.push({hash:thumbnail.sourceHash,resolve:blob=>{active--;resolve(blob)}})
    return promise
   },
  })
  previews.begin('w')
  previews.render(key,entries,cwd)
  await waitFor(()=>pending.length===2)
  expect(maxActive).toBe(2)
  for(let done=0;done<count;done++){
   if(!pending.length)await waitFor(()=>pending.length>0)
   const item=pending.shift()!
   const bytes=bytesByHash.get(item.hash)!
   item.resolve({id:item.hash,mime:'image/png',bytes})
   await flushIo()
   expect(maxActive).toBeLessThanOrEqual(2)
  }
  await waitFor(()=>calls.publishes.length===count*2)
  expect(maxActive).toBe(2)
  expect(calls.originalLoads).toHaveLength(count)
  expect(calls.thumbnailLoads).toHaveLength(count)
  expect(calls.stages).toHaveLength(count*2)
  expect(calls.publishes).toHaveLength(count*2)
 })

 test('aborts and ignores original upgrades for stale groups, reset, and worker switches',async()=>{
  const cwd=join(process.cwd(),'work'),path=join(cwd,'shot.png')
  const thumbBytes=new Uint8Array([3,3,3])
  const metadata=thumbnail(path,thumbBytes,'b'.repeat(64),320,200)
  const originalBytes=new Uint8Array([4,5,6])
  const blob={id:sha256(originalBytes),mime:'image/png',bytes:originalBytes}
  const pending:Array<{resolve:(blob:StagedBlob|undefined)=>void;signal?:AbortSignal}>=[]
  const {previews,calls,waitFor}=harness(()=>Promise.resolve(undefined),{
   loadThumbnail:async()=>thumbBytes,
   loadOriginal:(thumbnail,signal)=>{
    const {promise,resolve}=Promise.withResolvers<StagedBlob|undefined>()
    pending.push({resolve,signal})
    return promise
   },
  })
  const key='orch.chat.w.d.tool.94'
  const read=imageRead(metadata)
  previews.begin('w')
  previews.render(key,[{tool:read,fallback:[]}],cwd)
  await waitFor(()=>pending.length===1)
  expect(pending[0].signal?.aborted).toBe(false)
  previews.render(key,[],cwd)
  expect(pending[0].signal?.aborted).toBe(true)
  const publishesAfterStale=calls.publishes.length
  const refreshesAfterStale=calls.refreshes
  pending[0].resolve(blob)
  await flushIo()
  expect(calls.publishes).toHaveLength(publishesAfterStale)
  expect(calls.refreshes).toBe(refreshesAfterStale)

  previews.render(key,[{tool:read,fallback:[]}],cwd)
  await waitFor(()=>pending.length===2)
  previews.reset()
  expect(pending[1].signal?.aborted).toBe(true)
  const publishesAfterReset=calls.publishes.length
  const refreshesAfterReset=calls.refreshes
  pending[1].resolve(blob)
  await flushIo()
  expect(calls.publishes).toHaveLength(publishesAfterReset)
  expect(calls.refreshes).toBe(refreshesAfterReset)

  previews.begin('w')
  previews.render(key,[{tool:read,fallback:[]}],cwd)
  await waitFor(()=>pending.length===3)
  previews.begin('other')
  expect(pending[2].signal?.aborted).toBe(true)
  const publishesAfterSwitch=calls.publishes.length
  const refreshesAfterSwitch=calls.refreshes
  pending[2].resolve(blob)
  await flushIo()
  expect(calls.publishes).toHaveLength(publishesAfterSwitch)
  expect(calls.refreshes).toBe(refreshesAfterSwitch)
 })

 test('rejects original upgrades whose bytes do not match the blob id',async()=>{
  const cwd=join(process.cwd(),'work'),path=join(cwd,'shot.png')
  const thumbBytes=new Uint8Array([2,2,2])
  const metadata=thumbnail(path,thumbBytes,'c'.repeat(64),320,200)
  const originalBytes=new Uint8Array([1,2,3]),wrongBytes=new Uint8Array([4,5,6])
  const key='orch.chat.w.d.tool.95'
  const read=imageRead(metadata)
  const {previews,calls,waitFor}=harness(()=>Promise.resolve(undefined),{
   loadThumbnail:async()=>thumbBytes,
   loadOriginal:async()=>({id:sha256(originalBytes),mime:'image/png',bytes:wrongBytes}),
  })
  previews.begin('w')
  previews.render(key,[{tool:read,fallback:[]}],cwd)
  await waitFor(()=>calls.publishes.length===1&&calls.refreshes>=1)
  await flushIo()
  expect(calls.publishes).toHaveLength(1)
  expect(calls.stages).toHaveLength(1)
  expect(calls.originalLoads).toHaveLength(1)
  previews.begin('w')
  const body=previews.render(key,[{tool:read,fallback:[]}],cwd)!
  expect(body[0].c?.[0].p).toMatchObject({blob:metadata.id,alt:'shot.png (preview only)'})
  previews.begin('w')
  previews.render(key,[{tool:read,fallback:[]}],cwd)
  await flushIo()
  expect(calls.originalLoads).toHaveLength(1)
 })

 test('preserves actual original concurrency across rapid worker switches',async()=>{
  const cwd=join(process.cwd(),'work')
  const count=4
  const entries:Entry[]=[]
  const bytesByHash=new Map<string,Uint8Array>()
  const bytesById=new Map<string,Uint8Array>()
  const hashes:string[]=[]
  for(let i=0;i<count;i++){
   const bytes=new Uint8Array([20+i,7,9])
   const hash=sha256(bytes)
   const thumbBytes=new Uint8Array([40+i,50])
   const meta=thumbnail(join(cwd,'shots','shot-'+i+'.png'),thumbBytes,hash,320,200)
   hashes.push(hash)
   bytesByHash.set(hash,bytes)
   bytesById.set(meta.id,thumbBytes)
   entries.push({tool:imageRead(meta),fallback:[]})
  }
  const key='orch.chat.w.d.tool.96'
  let currentWorker='a'
  const pending:Array<{worker:string;hash:string;done:boolean;resolve:(blob:StagedBlob|undefined)=>void}>=[]
  let active=0,maxActive=0
  const {previews,calls}=harness(()=>Promise.resolve(undefined),{
   loadThumbnail:async(workerId,t)=>bytesById.get(t.id),
   loadOriginal:thumbnail=>{
    active++
    maxActive=Math.max(maxActive,active)
    const {promise,resolve}=Promise.withResolvers<StagedBlob|undefined>()
    pending.push({worker:currentWorker,hash:thumbnail.sourceHash,done:false,resolve:blob=>{active--;resolve(blob)}})
    return promise
   },
  })
  const show=async(worker:string)=>{
   currentWorker=worker
   previews.begin(worker)
   previews.render(key,entries,cwd)
   await flushIo()
  }
  await show('a')
  expect(pending).toHaveLength(2)
  await show('b')
  expect(pending).toHaveLength(2)
  expect(pending.every(item=>item.worker==='a')).toBe(true)
  await show('c')
  expect(pending).toHaveLength(2)
  expect(pending.every(item=>item.worker==='a')).toBe(true)
  expect(maxActive).toBe(2)
  for(const item of pending){
   item.done=true
   item.resolve({id:item.hash,mime:'image/png',bytes:bytesByHash.get(item.hash)!})
  }
  await flushIo()
  expect(pending.filter(item=>!item.done)).toHaveLength(2)
  expect(pending.filter(item=>!item.done).every(item=>item.worker==='c')).toBe(true)
  expect(pending.filter(item=>item.worker==='b')).toEqual([])
  for(let round=0;round<2;round++){
   const live=pending.filter(item=>!item.done)
   expect(live).toHaveLength(2)
   expect(live.every(item=>item.worker==='c')).toBe(true)
   for(const item of live){
    item.done=true
    item.resolve({id:item.hash,mime:'image/png',bytes:bytesByHash.get(item.hash)!})
   }
   await flushIo()
  }
  expect(pending.filter(item=>!item.done)).toHaveLength(0)
  expect(maxActive).toBe(2)
  expect(active).toBe(0)
  const originalPublishes=calls.publishes.filter(publish=>publish.image.mime==='image/png')
  expect(originalPublishes).toHaveLength(4)
  expect(new Set(originalPublishes.map(publish=>publish.image.id))).toEqual(new Set(hashes))
  expect(calls.originalLoads).toHaveLength(6)
 })

 test('defaults original upgrades to verified loadWorkerOriginal reads',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'worker-read-previews-'))
  try{
   const cwd=join(dir,'work'),original=join(cwd,'shot.png')
   mkdirSync(cwd,{recursive:true})
   const originalBytes=new Uint8Array(encodePng(new Uint8Array(4*3*4).fill(180),4,3))
   writeFileSync(original,originalBytes)
   const sourceHash=sha256(originalBytes)
   const thumbBytes=new Uint8Array([8,8,8])
   const metadata=thumbnail(original,thumbBytes,sourceHash,4,3)
   const key='orch.chat.w.d.tool.97'
   const read=imageRead(metadata)
   const {previews,calls,waitFor}=harness(()=>Promise.resolve(undefined),{loadThumbnail:async()=>thumbBytes,defaultOriginal:true})
   previews.begin('w')
   previews.render(key,[{tool:read,fallback:[]}],cwd)
   await waitFor(()=>calls.publishes.length===2&&calls.refreshes>=2)
   expect(calls.publishes[1]).toEqual({image:{id:sourceHash,mime:'image/png',bytes:originalBytes},cached:false})
   previews.begin('w')
   const body=previews.render(key,[{tool:read,fallback:[]}],cwd)!
   expect(body[0].c?.[0].p).toMatchObject({blob:sourceHash,alt:'shot.png'})
  }finally{rmSync(dir,{recursive:true,force:true})}
 })
})
