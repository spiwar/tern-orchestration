import {describe,expect,test} from 'bun:test'
import {basename,join} from 'node:path'
import {pathToFileURL} from 'node:url'
import type {LoadedReadImage,StagedBlob} from '../src/read-image-preview'
import type {ToolEvent} from '../src/types'
import {WorkerReadPreviews} from '../src/worker-read-previews'

type Node={id:string;k:string;p?:Record<string,any>;c?:Node[]}
type Entry={tool:ToolEvent;fallback:Node[]}
type Picture=
 |{kind:'blob';id:string;mime:string;bytes:Uint8Array;width:number;height:number;name:string;path:string;cachedInBlobDir:boolean}
 |{kind:'svg';id:string;mime:string;bytes:Uint8Array;name:string;path:string;cachedInBlobDir:boolean}

function tool(overrides:Partial<ToolEvent>={}):ToolEvent{
 return {workerId:'w',dispatchId:'d',label:'Read',state:'ok',t0:1,t1:2,...overrides}
}

function png(path:string,width=16,height=9,cached=false):Picture{
 return {kind:'blob',id:'blob-'+basename(path),mime:'image/png',bytes:new Uint8Array([1,2,3]),width,height,name:basename(path),path,cachedInBlobDir:cached}
}

function svg(path:string):Picture{
 return {kind:'svg',id:'svg-'+basename(path),mime:'image/svg+xml',bytes:new TextEncoder().encode('<svg/>'),name:basename(path),path,cachedInBlobDir:false}
}

function harness(load:(path:string)=>Promise<LoadedReadImage|undefined>){
 const calls={
  loads:[] as string[],
  publishes:[] as {image:StagedBlob;cached:boolean}[],
  refreshes:0,
  opens:[] as string[],
 }
 const waiters:Array<{count:number;resolve:()=>void}>=[]
 const previews=new WorkerReadPreviews({
  load:async path=>{calls.loads.push(path);return load(path)},
  publish:(image,cached)=>calls.publishes.push({image,cached}),
  refresh:()=>{
   calls.refreshes++
   for(let i=waiters.length-1;i>=0;i--){
    if(calls.refreshes<waiters[i].count)continue
    waiters[i].resolve()
    waiters.splice(i,1)
   }
  },
  open:path=>calls.opens.push(path),
 })
 const waitForRefresh=(count:number)=>{
  if(calls.refreshes>=count)return Promise.resolve()
  const {promise,resolve}=Promise.withResolvers<void>()
  waiters.push({count,resolve})
  return promise
 }
 return {previews,calls,waitForRefresh}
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
  expect(shown).toHaveLength(1)
  const row=shown[0],image=row.c![0]
  expect(row).toMatchObject({id:key+'.readImages',k:'row',p:{role:'omp.reads.images'}})
  expect(image.id).toBe(key+'.readImage.0.pic')
  expect(image.p).toMatchObject({role:'omp.reads.image',blob:loaded.id,w:16,h:9,alt:'shot.png',path,title:path})
  expect(image.p?.hovercard?.p?.role).toBe('omp.reads.peek')
  expect(image.c?.[0].p?.text).toBe('shot.png · 16×9')
  expect(image.p?.actions?.click).toBe('orch.read.open='+image.id)
  expect(previews.handle(image.p!.actions.click)).toBe(true)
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
  expect(body.slice(1).map(node=>node.id)).toEqual(['notes','missing','bad','clip','remote','unc'])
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
  expect(groupC).toHaveLength(1)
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
})
