import {afterEach,expect,test} from 'bun:test'
import {mkdirSync,mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {isAbsolute,join,resolve} from 'node:path'
import type {RuntimeHooks} from '../src/acp-runtime'
import {ARTIFACT_CSP} from '../src/artifacts'
import {Broker} from '../src/broker'
import type {ViewNode} from '../src/fleet-chrome'
import {apc,TspProxy,workerChatBlocks} from '../src/tsp-proxy'
import type {CoordinatorBinding,DispatchRecord,TrayWorkerSnapshot,WorkerRecord,WorkerView} from '../src/types'
import type {WidgetSpec} from '../src/widget-nodes'
import {settledWorker} from './helpers/settled-worker'

type Capture={token:string;hooks:RuntimeHooks;worker:WorkerRecord;dispatch?:DispatchRecord}
type WidgetReceipt={ok:boolean;widget_id:string;kind:string;title:string;placement:string}
type McpResult={isError?:boolean;content?:{text?:string}[]}

const dirs:string[]=[]
const brokers:Broker[]=[]
afterEach(async()=>{
 try{
  for(const broker of brokers.splice(0).reverse())await broker.stop()
 }finally{
  for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})
 }
})

const workerId='w_surface'
const worker=(id=workerId):TrayWorkerSnapshot=>({
 id,name:'Surface',agent:'codex',status:'done',elapsedMs:1,toolCount:0,filesModified:[],events:[],task:'Task',
})
const workerRecord=():WorkerView['worker']=>({
 id:workerId,name:'Surface',agent:'codex',status:'done',windowKey:'w',pane:'p',cwd:'/repo',mode:'auto',dismissed:false,
 createdAt:1,updatedAt:2,settledAt:3,toolCount:0,filesModified:[],task:'Task',
})
const dispatch=(id:string)=>({id,workerId,task:'Task',status:'done' as const,createdAt:1,finishedAt:2,reported:false})
const widget=(id:string,dispatchId='d1',extra:Partial<WidgetSpec>={}):WidgetSpec=>({
 id,pane:'p',windowKey:'w',kind:'chart',title:'Chart '+id,summary:'sum',placement:'side',
 spec:{kind:'bars',series:[{label:'a',value:1}]},createdAt:1,workerId,dispatchId,...extra,
})
const view=(widgets:WidgetSpec[]=[]):WorkerView=>({
 worker:workerRecord(),
 dispatches:[dispatch('d1'),dispatch('d2')],
 tools:[],
 transcript:[{id:1,workerId,dispatchId:'d1',kind:'message',text:'Reply',createdAt:2}],
 widgets,
})
const workerRoot=(id:string,owner=workerId)=>`orch.wchat.widget.${owner}.${id}`
const flatten=(nodes:ViewNode[]):ViewNode[]=>nodes.flatMap(node=>[node,...flatten(node.c??[])])
const osc=(ev:object)=>Buffer.from('\x1b]877;tsp;e;'+JSON.stringify(ev)+'\x07')
const frameOps=(frame:string):unknown[][]=>{
 const parsed:unknown=JSON.parse(frame.slice(8,-2))
 if(!parsed||typeof parsed!=='object'||!('ops'in parsed))return []
 return Array.isArray(parsed.ops)?parsed.ops.filter(Array.isArray):[]
}
const allNodeIds=(ops:unknown[][]):string[]=>{
 const ids:string[]=[]
 const walk=(node:unknown)=>{
  if(!node||typeof node!=='object')return
  if('id'in node&&typeof node.id==='string')ids.push(node.id)
  if('c'in node&&Array.isArray(node.c))for(const child of node.c)walk(child)
 }
 for(const op of ops)if(op[0]==='add')walk(op[4])
 return ids
}
const settle=async()=>{for(let i=0;i<32;i++)await Promise.resolve()}

const widgetInputs=[
 {kind:'html',title:'HTML panel',html:'<!doctype html><html><body><p id="ok">hello sandbox</p></body></html>',height:640,placement:'side'},
 {kind:'chart',title:'Chart panel',spec:{kind:'bars',labels:['A','B'],series:[{label:'Count',values:[1,2]}]}},
 {kind:'table',title:'Table panel',spec:{cols:['Name','Count'],rows:[['A','1'],['B','2']]}},
 {kind:'stats',title:'Stats panel',spec:{items:[{label:'Total',value:'3'}]}},
 {kind:'carousel',title:'Carousel panel',spec:{slides:[{k:'text',p:{text:'One'}},{k:'media',p:{path:'slide.png'}}]}},
 {kind:'doc',title:'Doc panel',spec:{text:'Notes for the coordinator',edit:false}},
 {kind:'media',title:'Media panel',spec:{path:'demo.mp4'}},
 {kind:'view',title:'View panel',spec:{k:'col',c:[{k:'text',p:{text:'Hello'}},{k:'media',p:{path:'nested.png'}}]}},
] as const
const fullKinds=new Set(['md','text','web','chart','table','stats','carousel','doc','media','view','col','row','card','button'])

async function start(){
 const dir=mkdtempSync(join(tmpdir(),'orch-worker-surface-'))
 dirs.push(dir)
 const captures=new Map<string,Capture>()
 const broker=new Broker({
  dataDir:dir,settingsPath:join(dir,'settings.json'),quietGraceMs:5,
  runtimeFactory:(worker,hooks,opts)=>{
   const capture:Capture={token:opts.dispatchToken!,hooks,worker}
   captures.set(worker.id,capture)
   return {
    async start(dispatch:DispatchRecord){
     capture.dispatch=dispatch
    },
    async stop(){},
   }
  },
 })
 brokers.push(broker)
 await broker.start()
 const binding=broker.attachCoordinator({pane:'pane',windowKey:'win',connection:crypto.randomUUID(),provider:'codex',sessionId:'session',cwd:dir})
 return {broker,dir,binding,captures}
}
async function workerView(b:Broker,binding:CoordinatorBinding,id:string){
 const response=await b.fetch(new Request(b.url+`/api/workers/${encodeURIComponent(id)}/view`,{
  headers:{authorization:'Bearer '+b.token,'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation)},
 }))
 expect(response.status).toBe(200)
 return await response.json() as WorkerView
}
async function workerTool(b:Broker,workerId:string,token:string,dispatchId:string,name:string,args:object={}){
 const response=await fetch(b.url+'/mcp',{
  method:'POST',
  headers:{'content-type':'application/json',authorization:'Bearer '+token,'x-tern-worker-id':workerId,'x-tern-dispatch-id':dispatchId},
  body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}),
 })
 expect(response.status).toBe(200)
 const payload=await response.json() as {result:McpResult}
 const result=payload.result
 if(result.isError)throw new Error(result.content?.[0]?.text??`${name} failed`)
 return JSON.parse(result.content?.[0]?.text??'') as WidgetReceipt
}

test('worker chat inserts same-dispatch inline widgets before the footer with isolated ids',()=>{
 const html=widget('a_1111222233334444','d1',{kind:'html',url:'http://127.0.0.1/artifacts/a_1111222233334444'})
 const chart=widget('a_2222333344445555','d1')
 const second=widget('a_3333444455556666','d2',{kind:'doc',spec:{text:'Second'}})
 const foreign=widget('a_4444555566667777','d1',{workerId:'w_other'})
 const blocks=workerChatBlocks(view([html,chart,second,foreign]),false,'acp',true,undefined,undefined,new Set(['web','chart','doc','md']))
 const nodes=flatten(blocks),ids=new Set(nodes.map(node=>node.id))
 const htmlRoot=workerRoot(html.id),chartRoot=workerRoot(chart.id),secondRoot=workerRoot(second.id)
 expect(ids.has(htmlRoot)).toBe(true)
 expect(ids.has(htmlRoot+'.web')).toBe(true)
 expect(ids.has(chartRoot+'.body')).toBe(true)
 expect(ids.has(secondRoot+'.body')).toBe(true)
 expect(ids.has(workerRoot(foreign.id,'w_other'))).toBe(false)
 expect(nodes.some(node=>node.id.startsWith('orch.widget.'))).toBe(false)
 const d1Turn=blocks.findIndex(node=>node.id===`orch.chat.${workerId}.d1.turn`)
 expect(d1Turn).toBeGreaterThan(-1)
 expect(blocks.findIndex(node=>node.id===htmlRoot)).toBeLessThan(d1Turn)
 expect(blocks.findIndex(node=>node.id===chartRoot)).toBeLessThan(d1Turn)
 expect(blocks.findIndex(node=>node.id===secondRoot)).toBeGreaterThan(d1Turn)
})

test('worker MCP publishes all eight widget kinds and worker chat renders assets with unsupported-kind fallbacks',async()=>{
 const {broker:b,dir,binding,captures}=await start()
 mkdirSync(join(dir,'worker-root'),{recursive:true})
 const workerCwd=realpathSync(join(dir,'worker-root'))
 const {worker_id,dispatch_id}=await b.delegate({task:'Create all widgets',cwd:workerCwd},binding)
 const token=captures.get(worker_id)!.token
 const receipts:Record<string,WidgetReceipt>={}
 for(const input of widgetInputs){
  const receipt=await workerTool(b,worker_id,token,dispatch_id,'render_widget',input)
  expect(receipt).toMatchObject({ok:true,kind:input.kind,title:input.title,placement:'inline'})
  expect(receipt.widget_id).toMatch(/^a_[0-9a-f]{16}$/)
  expect(Object.keys(receipt).sort()).toEqual(['kind','ok','placement','title','widget_id'])
  receipts[input.kind]=receipt
 }
 const active=await workerView(b,binding,worker_id)
 expect(active.worker.status).toBe('running')
 expect(active.widgets).toMatchObject(widgetInputs.map(input=>({id:receipts[input.kind].widget_id,kind:input.kind,title:input.title,placement:'inline'})))
 for(const widget of active.widgets??[]){
  expect(widget).not.toHaveProperty('actionToken')
  expect(widget).not.toHaveProperty('htmlPath')
  expect(widget).not.toHaveProperty('brokerEpoch')
 }
 expect(JSON.stringify(active.widgets)).not.toContain(token)
 expect(JSON.stringify(active.widgets)).not.toContain(b.token)
 const htmlWidget=active.widgets!.find(widget=>widget.kind==='html')!
 const artifactBase=`${b.url}/artifacts/${htmlWidget.id}`
 expect(htmlWidget.url?.startsWith(`${artifactBase}?grant=`)).toBe(true)
 const grant=new URL(htmlWidget.url!).searchParams.get('grant')!
 expect(grant).toMatch(/^[0-9a-f]{64}$/)
 expect(grant).not.toBe(token)
 const artifact=await fetch(htmlWidget.url!)
 expect(artifact.status).toBe(200)
 expect(artifact.headers.get('content-security-policy')).toBe(ARTIFACT_CSP)
 const artifactBody=await artifact.text()
 expect(artifactBody).toContain('hello sandbox')
 expect(artifactBody).toContain('window.ternWidget')
 expect(artifactBody).not.toContain(token)
 expect(artifactBody).not.toContain(b.token)
 expect(artifactBody).not.toContain(b.hostToken)
 const inert=await fetch(artifactBase)
 expect(inert.status).toBe(200)
 expect(inert.headers.get('content-security-policy')).toBe(ARTIFACT_CSP)
 const inertBody=await inert.text()
 expect(inertBody).toContain('hello sandbox')
 expect(inertBody).not.toContain('window.ternWidget')
 expect(inertBody).not.toContain('x-tern-widget-token')
 expect(inertBody).not.toContain(grant)
 expect(inertBody).not.toContain(token)
 expect(inertBody).not.toContain(b.token)
 expect(inertBody).not.toContain(b.hostToken)
 expect(active.worker.cwd).toBe(workerCwd)
 const mediaWidget=active.widgets!.find(widget=>widget.kind==='media')!
 expect(mediaWidget.spec).toEqual({path:resolve(workerCwd,'demo.mp4')})
 const carouselWidget=active.widgets!.find(widget=>widget.kind==='carousel')!
 expect(carouselWidget.spec?.slides?.[1]).toEqual({k:'media',p:{path:resolve(workerCwd,'slide.png')}})
 const viewWidget=active.widgets!.find(widget=>widget.kind==='view')!
 expect(viewWidget.spec?.c?.[1]).toEqual({k:'media',p:{path:resolve(workerCwd,'nested.png')}})

 const blocks=workerChatBlocks(active,false,'acp',true,undefined,undefined,fullKinds)
 const nodes=flatten(blocks)
 const byId=new Map(nodes.map(node=>[node.id,node]))
 const rootFor=(kind:string)=>workerRoot(receipts[kind].widget_id,worker_id)
 for(const input of widgetInputs){
  const card=byId.get(rootFor(input.kind))
  expect(card).toMatchObject({k:'card',p:{role:'orch.widget'}})
 }
 expect(nodes.some(node=>node.id.startsWith('orch.widget.'))).toBe(false)
 expect(nodes.find(node=>node.id===rootFor('html')+'.web')?.p).toMatchObject({url:htmlWidget.url,h:500})
 expect(nodes.find(node=>node.id===rootFor('chart')+'.body')).toMatchObject({k:'chart',p:widgetInputs[1].spec})
 expect(nodes.find(node=>node.id===rootFor('table')+'.body')).toMatchObject({k:'table',p:widgetInputs[2].spec})
 expect(nodes.find(node=>node.id===rootFor('stats')+'.body')).toMatchObject({k:'stats',p:{items:widgetInputs[3].spec.items}})
 expect(nodes.find(node=>node.id===rootFor('carousel')+'.body')).toMatchObject({k:'carousel',p:{variant:'peek',index:0}})
 expect(nodes.find(node=>node.id===rootFor('carousel')+'.slide.0')?.p?.text).toBe('One')
 const slideMedia=nodes.find(node=>node.id===rootFor('carousel')+'.slide.1')!
 expect(slideMedia.k).toBe('media')
 expect(isAbsolute(slideMedia.p?.path as string)).toBe(true)
 expect(resolve(slideMedia.p?.path as string)).toBe(resolve(workerCwd,'slide.png'))
 expect(nodes.find(node=>node.id===rootFor('doc')+'.body')).toMatchObject({k:'doc',p:{text:'Notes for the coordinator',edit:false,label:'Doc panel'}})
 const mediaNode=nodes.find(node=>node.id===rootFor('media')+'.body')!
 expect(mediaNode.k).toBe('media')
 expect(isAbsolute(mediaNode.p?.path as string)).toBe(true)
 expect(resolve(mediaNode.p?.path as string)).toBe(resolve(workerCwd,'demo.mp4'))
 expect(nodes.find(node=>node.id===rootFor('view')+'.v')).toMatchObject({k:'col'})
 expect(nodes.find(node=>node.id===rootFor('view')+'.v.0')?.p?.text).toBe('Hello')
 const nestedMedia=nodes.find(node=>node.id===rootFor('view')+'.v.1')!
 expect(nestedMedia.k).toBe('media')
 expect(isAbsolute(nestedMedia.p?.path as string)).toBe(true)
 expect(resolve(nestedMedia.p?.path as string)).toBe(resolve(workerCwd,'nested.png'))

 const limited=new Set(['md','text','media'])
 const fallbackById=new Map(flatten(workerChatBlocks(active,false,'acp',true,undefined,undefined,limited)).map(node=>[node.id,node]))
 const htmlCard=fallbackById.get(rootFor('html'))!
 expect(flatten([htmlCard]).some(node=>node.k==='web')).toBe(false)
 expect(flatten([htmlCard]).some(node=>node.k==='button'&&node.p?.text==='Open in Browser')).toBe(true)
 const chartCard=fallbackById.get(rootFor('chart'))!
 expect(flatten([chartCard]).some(node=>node.k==='chart')).toBe(false)
 expect(flatten([chartCard]).some(node=>node.k==='button'&&node.p?.text==='Open beside')).toBe(true)
 const mediaCard=fallbackById.get(rootFor('media'))!
 const fallbackMedia=flatten([mediaCard]).find(node=>node.k==='media')!
 expect(isAbsolute(fallbackMedia.p?.path as string)).toBe(true)
 expect(resolve(fallbackMedia.p?.path as string)).toBe(resolve(workerCwd,'demo.mp4'))
 const docCard=fallbackById.get(rootFor('doc'))!
 expect(flatten([docCard]).some(node=>node.k==='md'&&node.p?.text==='Notes for the coordinator')).toBe(true)

 const capture=captures.get(worker_id)!
 capture.hooks.promptDone(b.store.worker(worker_id)!,b.store.dispatch(dispatch_id)!,'All widgets ready')
 expect((await settledWorker(b,dispatch_id)).status).toBe('done')
 const settled=await workerView(b,binding,worker_id)
 expect(settled.worker.status).toBe('done')
 expect(settled.worker.output).toBe('All widgets ready')
 expect(settled.widgets?.map(widget=>widget.id)).toEqual(active.widgets!.map(widget=>widget.id))
 expect(settled.widgets?.map(widget=>widget.kind)).toEqual(active.widgets!.map(widget=>widget.kind))

 const denied=await fetch(b.url+'/mcp',{
  method:'POST',
  headers:{'content-type':'application/json',authorization:'Bearer '+token,'x-tern-worker-id':worker_id,'x-tern-dispatch-id':dispatch_id},
  body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'render_widget',arguments:{kind:'doc',title:'Late',spec:{text:'Too late'}}}}),
 })
 expect([401,403]).toContain(denied.status)
 const afterDenied=await workerView(b,binding,worker_id)
 expect(afterDenied.widgets?.map(widget=>widget.id)).toEqual(active.widgets!.map(widget=>widget.id))
})

function harness(screen:boolean,initial:WidgetSpec[]){
 const frames:string[]=[],opened:string[]=[],events:unknown[][]=[],actions:unknown[][]=[]
 const state={readOnly:false,view:view(initial)}
 const proxy=new TspProxy({
  workers:()=>[worker()],
  readOnly:()=>state.readOnly,
  workerView:async()=>state.view,
  widgetOpen:id=>opened.push(id),
  widgetEvent:(...args)=>events.push(args),
  action:(...args)=>actions.push(args),
 },frame=>frames.push(frame))
 const hello=(kinds:string[]|undefined,features:string[]|undefined)=>proxy.input(Buffer.from(apc('r',{r:'hello',credits:32,...(kinds?{kinds}:{}),...(features?{features}:{})})))
 const mount=()=>{proxy.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[
  ['add','main','acp',null,{id:'main',k:'col'}],
  ['add','dock.composer','dock',null,{id:'dock.composer',c:[{id:'dock.composer.line'},{id:'dock.composer.bar'}]}],
 ]})))}
 const surface=()=>{
  if(!screen)return 'acp'
  const frame=frames.find(frame=>frame.startsWith('\x1b_tsp;o;'))
  if(!frame)return
  const parsed=JSON.parse(frame.slice(8,-2)) as {id?:string}
  return parsed.id
 }
 return {proxy,frames,opened,events,actions,state,hello,mount,surface}
}

for(const screen of [false,true])test(`worker widget input is routed before actions in ${screen?'screen':'inline'} view and guarded after unmount`,async()=>{
 const html=widget('a_1111222233334444','d1',{kind:'html',url:'http://127.0.0.1/artifacts/a_1111222233334444',promoted:true})
 const h=harness(screen,[html])
 h.hello(['md','web','chart'],screen?['inline','tray','dock']:undefined)
 h.mount()
 h.proxy.setWidgets([html])
 await h.proxy.openWorkerChat(workerId)
 await settle()
 const surfaceId=h.surface()
 expect(surfaceId).toBeDefined()
 const surface=surfaceId!
 const rendered=h.frames.flatMap(frame=>{
  if(!frame.startsWith('\x1b_tsp;f;'))return []
  const body=JSON.parse(frame.slice(8,-2)) as {sf?:string}
  return body.sf===surface||body.sf==='acp'?frameOps(frame):[]
 })
 const renderedIds=new Set(allNodeIds(rendered))
 const root=workerRoot(html.id)
 expect(renderedIds.has('orch.widget.'+html.id)).toBe(true)
 expect(renderedIds.has(root)).toBe(true)
 expect(renderedIds.has(root+'.web')).toBe(true)
 const beforeEvents=h.events.length
 h.proxy.input(osc({ev:'change',sf:surface,id:root+'.web',act:'tray.stop=w_evil',value:'edited'}))
 expect(h.actions).toEqual([])
 expect(h.events).toHaveLength(beforeEvents+1)
 const changed=h.events.at(-1)!
 expect(changed.slice(0,2)).toEqual([html.id,'change'])
 expect(changed[2]&&typeof changed[2]==='object'&&'act'in changed[2]?changed[2].act:undefined).toBe('tray.stop=w_evil')
 h.proxy.input(osc({ev:'activate',sf:surface,id:root+'.body',item:'tab'}))
 expect(h.events.at(-1)?.slice(0,2)).toEqual([html.id,'activate'])
 h.proxy.input(osc({ev:'act',sf:surface,id:root+'.body',act:'save',value:'draft'}))
 expect(h.events.at(-1)?.slice(0,2)).toEqual([html.id,'action'])
 h.proxy.input(osc({ev:'action',sf:surface,id:root+'.open',act:'widget.open='+html.id}))
 expect(h.opened).toEqual([html.id])
 h.proxy.input(osc({ev:'action',sf:surface,id:root+'.open',act:'widget.open=a_ffffffffffffffff'}))
 expect(h.opened).toEqual([html.id])
 const count=h.events.length
 h.proxy.input(osc({ev:'change',sf:surface,id:`orch.wchat.widget.w_other.${html.id}.web`}))
 h.proxy.input(osc({ev:'change',sf:surface,id:workerRoot('a_ffffffffffffffff')}))
 expect(h.events).toHaveLength(count)
 h.state.readOnly=true
 h.proxy.input(osc({ev:'change',sf:surface,id:root+'.web',text:'blocked'}))
 expect(h.events).toHaveLength(count)
 h.proxy.input(osc({ev:'action',sf:surface,id:root+'.open',act:'widget.open='+html.id}))
 expect(h.opened).toEqual([html.id,html.id])
 h.state.readOnly=false
 h.proxy.input(osc({ev:'gone',ids:[root]}))
 h.proxy.input(osc({ev:'change',sf:surface,id:root+'.web',text:'stale'}))
 expect(h.events).toHaveLength(count)
 h.state.view=view([])
 h.proxy.workerDirty(workerId)
 await settle()
 h.proxy.input(osc({ev:'change',sf:surface,id:root+'.web',text:'removed'}))
 expect(h.events).toHaveLength(count)
 h.proxy.input(osc({ev:'action',sf:'acp',id:'orch.widget.'+html.id+'.open',act:'widget.open='+html.id}))
 expect(h.opened).toEqual([html.id,html.id])
 h.proxy.exitWorkerChat()
 await settle()
 h.proxy.input(osc({ev:'action',sf:'acp',id:'orch.widget.'+html.id+'.open',act:'widget.open='+html.id}))
 expect(h.opened).toEqual([html.id,html.id,html.id])
})
