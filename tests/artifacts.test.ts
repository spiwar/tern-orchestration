import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,readdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {ARTIFACT_CSP,WIDGET_KINDS,buildCanvasNode,isSafeArtifactId,readHtmlArtifact,saveHtmlArtifact,validateWidgetInput,wrapHtmlArtifact} from '../src/artifacts'
import {Broker} from '../src/broker'
import {widgetNode} from '../src/widget-nodes'
import type {CoordinatorBinding,WidgetKind} from '../src/types'

let dir:string|undefined,broker:Broker|undefined
const readers:ReadableStreamDefaultReader<Uint8Array>[]=[]
afterEach(async()=>{
 try{
  for(const reader of readers.splice(0))await reader.cancel()
 }finally{
  await broker?.stop()
  if(dir)rmSync(dir,{recursive:true,force:true})
  dir=undefined;broker=undefined
 }
})
async function setup(){
 dir??=mkdtempSync(join(tmpdir(),'tern-widget-'))
 broker=new Broker({dataDir:dir})
 return broker.start()
}
function request(b:Broker,path:string,headers:Record<string,string>,payload?:any){
 return b.fetch(new Request(b.url+path,{headers,method:payload===undefined?'GET':'POST',body:JSON.stringify(payload)}))
}
function auth(b:Broker,binding?:CoordinatorBinding){
 return {authorization:'Bearer '+b.token,...(binding?{'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation)}:{})}
}
async function subscribe(b:Broker,path:string,binding?:CoordinatorBinding){
 const response=await request(b,path,auth(b,binding))
 expect(response.status).toBe(200)
 const reader=response.body!.getReader()
 readers.push(reader)
 return async()=>JSON.parse(new TextDecoder().decode((await reader.read()).value))
}
function attach(b:Broker,pane='p',sessionId='s',windowKey='win'){
 return b.attachCoordinator({provider:'codex',sessionId,connection:'connection-'+pane,pane,windowKey})
}
const html={kind:'html',title:'Poll',html:'<button>Vote</button>'}
const doc={kind:'doc',title:'Draft',spec:{text:'Review'}}
const widgetId='a_0123456789abcdef'
const native:Record<Exclude<WidgetKind,'html'>,Record<string,any>>={
 chart:{kind:'bars',series:[{label:'A',value:1},{label:'B',value:2}]},table:{cols:['A'],rows:[[1]]},stats:{items:[{label:'Total',value:1}]},
 carousel:{slides:[{k:'text',p:{text:'Slide'}}]},doc:doc.spec,media:{path:'image.png'},view:{k:'col',c:[{k:'text',p:{text:'Text'}}]},
}

test('fragments get theme tokens, escaped titles and a scoped POST bridge before agent scripts',async()=>{
 const actionUrl='http://127.0.0.1:1234/api/widgets/'+widgetId+'/event'
 const wrapped=wrapHtmlArtifact('<script>run()</script>',{widgetId,title:'A & </title>',actionUrl,actionToken:'token'})
 expect(wrapped).toStartWith('<!doctype html><html><head>')
 expect(wrapped).toContain('<title>A &amp; &lt;/title&gt;</title>')
 expect(wrapped).toContain('color-scheme: light dark')
 expect(wrapped).toContain('prefers-color-scheme:dark')
 expect(wrapped).not.toMatch(/html\{[^}]*background:/)
 expect(wrapped).toContain('body{margin:0;min-height:100vh;align-items:flex-start;padding:18px 20px;background:var(--bg);color:var(--fg);overflow-wrap:anywhere}')
 for(const key of ['bg','surface','fg','muted','border','accent','success','warning','error','c1','c2','c3','c4','c5','c6'])expect(wrapped).toContain('--'+key+':')
 expect(wrapped).toEndWith('<body><script>run()</script></body></html>')
 const bridge=wrapped.match(/<script>([\s\S]*?)<\/script>/)![1]
 const window:any={}
 const location=new URL('http://127.0.0.1:1234/artifacts/'+widgetId)
 const run=new Function('window','location','fetch',bridge)
 run(window,location,(url:string,init:RequestInit)=>new Request(url,init))
 expect(window.ternWidget.id).toBe(widgetId)
 const result:Request=window.ternWidget.send('vote',{count:2})
 expect(result.url).toBe(actionUrl)
 expect(result.method).toBe('POST')
 expect(result.headers.get('x-tern-widget-token')).toBe('token')
 expect(await result.json()).toEqual({event:'vote',data:{count:2}})
 location.port='1235'
 expect(window.ternWidget.send('vote',{}).url).toBe(actionUrl.replace(':1234',':1235'))
})

test('full documents retain head, body attributes and agent styles without nested roots or redundant titles',()=>{
 const full='<!DOCTYPE html><html lang="en"><head><title>Mine</title><style>body{margin:5px}</style></head><body class="demo">Hi</body></html>'
 const wrapped=wrapHtmlArtifact(full,{widgetId,title:'Fallback'})
 for(const tag of ['!doctype','html','head','body','title'])expect(wrapped.match(new RegExp('<'+tag+'\\b','gi'))).toHaveLength(1)
 expect(wrapped).toContain('<html lang="en">')
 expect(wrapped).toContain('<title>Mine</title>')
 expect(wrapped).toContain('<body class="demo">Hi</body>')
 expect(wrapped.indexOf('--accent')).toBeLessThan(wrapped.indexOf('margin:5px'))
 expect(wrapped).not.toContain('window.ternWidget')
 expect(wrapHtmlArtifact('<html><body>Hi</body></html>',{widgetId,title:'Title'})).toContain('</head><body>Hi</body>')
})

test('artifact reads and atomic writes only use exact lowercase IDs',async()=>{
 const b=await setup()
 for(const id of ['../','../'+widgetId,'a_short','a_UPPER','a_0123456789ABCDEf',widgetId+'0',widgetId+'.html',widgetId+'\\bad',widgetId+'\n']){
  expect(isSafeArtifactId(id)).toBeFalse()
  expect(()=>saveHtmlArtifact(dir!,id,'bad')).toThrow()
  expect(readHtmlArtifact(dir!,id)).toBeUndefined()
  expect((await request(b,'/artifacts/'+encodeURIComponent(id),{})).ok).toBeFalse()
 }
 expect(readHtmlArtifact(dir!,widgetId)).toBeUndefined()
 expect(saveHtmlArtifact(dir!,widgetId,'first')).toBe(join(dir!,'artifacts',widgetId+'.html'))
 saveHtmlArtifact(dir!,widgetId,'second')
 expect(readHtmlArtifact(dir!,widgetId)).toBe('second')
 expect(readdirSync(join(dir!,'artifacts'))).toEqual([widgetId+'.html'])
})

test.each([
 {kind:'bars'},{kind:'bars',stacked:true},{kind:'bars',yLog:true},{kind:'line',yLog:true},{kind:'area',yLog:true},
])('native charts preserve category labels, series and axis options for %j',options=>{
 const spec={...options,labels:['Mon','Tue'],series:[{label:'Web',values:[80,95]},{label:'Mobile',values:[45,60]}]}
 const fields=validateWidgetInput({kind:'chart',title:'Requests',spec:structuredClone(spec)})
 expect(fields.spec).toEqual(spec)
 const widget={...fields,id:widgetId,pane:'p',windowKey:'win',createdAt:1}
 expect(widgetNode(widget).c?.find(child=>child.k==='chart')?.p).toEqual(spec)
 expect(buildCanvasNode(widget).p).toEqual(spec)
})

test('all native kinds validate, preserve specs and produce canvas nodes',()=>{
 for(const kind of WIDGET_KINDS){
  if(kind==='html')continue
  const spec=native[kind],fields=validateWidgetInput({kind,spec,title:'Title'})
  expect(fields).toMatchObject({kind,spec,placement:'auto'})
  const node=buildCanvasNode({...fields,id:widgetId,pane:'p',windowKey:'win',createdAt:1})
  expect(node).toMatchObject({id:widgetId,k:kind==='view'?'col':kind})
  if(kind==='carousel'||kind==='view')expect(node.c[0]).toMatchObject({k:'text',id:widgetId+'.0'})
  else expect(node.p).toMatchObject(spec)
  for(const invalid of [undefined,[],{},'text',new Date()])expect(()=>validateWidgetInput({kind,title:'Title',spec:invalid})).toThrow()
 }
 expect(validateWidgetInput({kind:'chart',title:'A',spec:{kind:'bar',values:[1,2]}}).spec).toEqual({kind:'bars',series:[1,2]})
 expect(validateWidgetInput({kind:'chart',title:'A',spec:{kind:'bars',bars:[{label:'Earth',value:1}]}}).spec).toEqual({kind:'bars',series:[{label:'Earth',value:1}]})
 expect(validateWidgetInput({kind:'chart',title:'A',spec:{segments:[1,2]}}).spec).toEqual({kind:'donut',series:[1,2]})
 expect(validateWidgetInput({kind:'chart',title:'A',spec:{points:[{x:1,y:2}]}}).spec).toEqual({kind:'scatter',points:[{x:1,y:2}]})
 expect(validateWidgetInput({kind:'chart',title:'A',spec:{cells:[[0.5]]}}).spec).toEqual({kind:'heatmap',cells:[[0.5]]})
 expect(validateWidgetInput({kind:'chart',title:'A',spec:JSON.stringify({kind:'scatter',points:[{x:1,y:2}]})}).spec).toEqual({kind:'scatter',points:[{x:1,y:2}]})
 expect(validateWidgetInput({kind:'doc',title:'A',spec:JSON.stringify({text:'# Plan'})}).spec).toEqual({text:'# Plan'})
 for(const empty of [{kind:'bars'},{kind:'bars',series:[]},{kind:'scatter',points:[]},{kind:'heatmap',cells:[]},{kind:'unknown',series:[1]},'{}','[]','{bad json']){
  expect(()=>validateWidgetInput({kind:'chart',title:'A',spec:empty})).toThrow()
 }
})

test('validation clamps heights, enforces byte limits and rejects malformed payloads',()=>{
 expect(validateWidgetInput(html)).toMatchObject({height:360,placement:'auto'})
 expect(validateWidgetInput({...html,height:0}).height).toBe(120)
 expect(validateWidgetInput({...html,height:700}).height).toBe(500)
 expect(validateWidgetInput({...html,html:'a'.repeat(512*1024)}).kind).toBe('html')
 for(const patch of [{kind:'web'},{title:'  '},{title:'x'.repeat(201)},{summary:'x'.repeat(501)},{summary:5},{height:'300'},{placement:'top'},{html:' '},{html:1},{html:'é'.repeat(256*1024+1)}]){
  expect(()=>validateWidgetInput({...html,...patch})).toThrow()
 }
 for(const [kind,spec] of Object.entries({chart:{values:'a'},table:{cols:[]},stats:{items:3},doc:{text:1},media:{path:''},carousel:{slides:{}},view:{k:5}})){
  expect(()=>validateWidgetInput({kind,spec,title:'Title'})).toThrow()
 }
 expect(()=>validateWidgetInput({...doc,spec:{text:'é'.repeat(128*1024)}})).toThrow()
 expect(()=>validateWidgetInput({kind:'view',title:'View',spec:{k:'col',c:[{k:'web'}]}})).toThrow()
 expect(()=>validateWidgetInput({kind:'carousel',title:'Slides',spec:{slides:[null]}})).toThrow()
})

test('inline artifacts load without broker auth under strict CSP and reconnect without exposing private fields',async()=>{
 const b=await setup(),owner=attach(b),headers=auth(b,owner)
 const tray=await subscribe(b,'/tray/stream',owner),win=await subscribe(b,'/window/stream?windowKey=win')
 expect(await tray()).toMatchObject({type:'snapshot',widgets:[]})
 await win()
 const receipt=await (await request(b,'/api/widgets',headers,{...html,placement:'inline',height:600})).json()
 const id=receipt.widget_id,path='/api/widgets/'+id
 expect(isSafeArtifactId(id)).toBeTrue()
 expect(receipt).toEqual({ok:true,widget_id:id,kind:'html',title:'Poll',placement:'inline',url:b.url+'/artifacts/'+id})
 const saved=b.store.getWidget(id)!
 expect(saved.actionToken).toMatch(/^[a-f0-9]{32}$/)
 const artifact=await fetch(receipt.url)
 expect(artifact.status).toBe(200)
 expect(artifact.headers.get('content-type')).toBe('text/html; charset=utf-8')
 expect(artifact.headers.get('content-security-policy')).toBe(ARTIFACT_CSP)
 expect(ARTIFACT_CSP).toBe("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'self'; frame-ancestors 'self' http://127.0.0.1:* http://localhost:*; base-uri 'none'; form-action 'none'")
 expect(artifact.headers.get('x-content-type-options')).toBe('nosniff')
 expect(artifact.headers.get('cache-control')).toBe('no-store')
 const page=await artifact.text()
 expect(page).toContain(b.url+path+'/event')
 expect(page).toContain(saved.actionToken!)
 expect(page).not.toContain(b.token)
 const record=await (await request(b,path,headers)).json()
 expect(record).toMatchObject({id,coordinatorId:owner.id,height:500,url:receipt.url})
 expect(await tray()).toEqual({type:'render_widget',widget:record})
 expect(await (await request(b,path+'/open',headers,{})).json()).toEqual({ok:true})
 expect(await win()).toEqual({type:'open_widget',widget:record})
 const reconnect=await subscribe(b,'/tray/stream',owner)
 expect((await reconnect()).widgets).toEqual([record])
 expect(record).not.toHaveProperty('actionToken')
 expect(record).not.toHaveProperty('htmlPath')
 expect(JSON.stringify([receipt,record])).not.toContain(saved.actionToken!)
})

test('side widgets render and open on the owner window, reopen on demand and stay out of snapshots',async()=>{
 const b=await setup(),owner=attach(b),headers=auth(b,owner)
 const tray=await subscribe(b,'/tray/stream',owner),win=await subscribe(b,'/window/stream?windowKey=win')
 await tray();await win()
 const receipt=await (await request(b,'/api/widgets',headers,{...doc,placement:'side',window_key:'other'})).json()
 const id=receipt.widget_id
 const render=await tray(),open=await win()
 expect(render).toMatchObject({type:'render_widget',widget:{...doc,id,windowKey:'win'}})
 expect(render.widget).not.toHaveProperty('actionToken')
 expect(open).toMatchObject({type:'open_widget',widget:render.widget,node:{k:'doc',p:{text:'Review'}}})
 expect((await request(b,'/api/widgets/'+id+'/open',headers,{})).ok).toBeTrue()
 expect(await win()).toEqual(open)
 const reconnect=await subscribe(b,'/tray/stream',owner)
 expect((await reconnect()).widgets).toEqual([])
})

test('events require widget capability or owning coordinator and route compact wakes',async()=>{
 const b=await setup(),owner=attach(b),other=attach(b,'other','other')
 const win=await subscribe(b,'/window/stream?windowKey=win')
 await win()
 const id=b.createWidget({...html,placement:'inline'},owner).widget_id,token=b.store.getWidget(id)!.actionToken!
 const path='/api/widgets/'+id+'/event',vote={event:'vote',data:{count:3}}
 const another=b.createWidget({...html,placement:'inline'},other).widget_id
 const rejected:Record<string,string>[]=[{},{'x-tern-widget-token':'wrong'},{'x-tern-widget-token':b.store.getWidget(another)!.actionToken!},auth(b,other),auth(b),{authorization:'Bearer '+b.hostToken}]
 for(const headers of rejected){
  expect((await request(b,path,headers,vote)).ok).toBeFalse()
 }
 expect((await request(b,path+'?token='+b.token,{},vote)).ok).toBeFalse()
 expect((await request(b,path,auth(b,owner),{event:' '})).status).toBe(400)
 expect(b.store.pendingWakesForCoordinator(owner.id)).toHaveLength(0)
 expect((await request(b,path,{'x-tern-widget-token':token},vote)).ok).toBeTrue()
 expect(await win()).toMatchObject({type:'wake_coordinator',wake:{coordinatorId:owner.id,pane:owner.pane,generation:owner.generation,text:`[Widget "Poll" (${id})] vote: {"count":3}`}})
 expect((await request(b,path+'?token='+token,{},vote)).ok).toBeTrue()
 expect((await request(b,path,auth(b,owner),{event:'edit',data:token+'\n'+'😀'.repeat(1000)})).ok).toBeTrue()
 const wakes=b.store.pendingWakesForCoordinator(owner.id)
 expect(wakes).toHaveLength(3)
 expect(wakes[2].text.length).toBeLessThan(900)
 expect(wakes[2].text).toEndWith('…')
 expect(wakes[2].text).not.toContain('�')
 expect(wakes[2].text).not.toContain(token)
 expect(b.store.pendingWakesForCoordinator(other.id)).toHaveLength(0)
})

test('native canvas feedback allows only host window action callbacks or normal widget authorities',async()=>{
 const b=await setup(),owner=attach(b),id=b.createWidget(doc,owner).widget_id
 const path='/api/widgets/'+id+'/event',host={authorization:'Bearer '+b.hostToken}
 expect((await request(b,path,{...auth(b,owner),...host},{event:'action'})).status).toBe(403)
 expect((await request(b,path,host,{event:'change'})).status).toBe(403)
 expect((await request(b,path,host,{event:'action',data:{value:'yes'}})).ok).toBeTrue()
 expect(b.store.pendingWakesForCoordinator(owner.id)[0].text).toContain('action: {"value":"yes"}')
})

test('feedback follows an omp session to its new pane and rejects the stale binding',async()=>{
 const b=await setup()
 const original=b.attachCoordinator({provider:'omp',sessionId:'s',connection:'one',pane:'first',windowKey:'old'})
 const id=b.createWidget(doc,original).widget_id,path='/api/widgets/'+id+'/event'
 b.sessions.detach(original)
 const current=b.attachCoordinator({provider:'omp',sessionId:'s',connection:'two',pane:'second',windowKey:'new'})
 const omp=await subscribe(b,'/omp/stream',current)
 await omp()
 expect((await request(b,path,auth(b,original),{event:'edit'})).status).toBe(409)
 expect((await request(b,path,auth(b,current),{event:'edit',data:'updated'})).ok).toBeTrue()
 expect(await omp()).toMatchObject({type:'wake_coordinator',wake:{coordinatorId:original.id,generation:current.generation,pane:'second',windowKey:'new'}})
})

test('read-only viewers, foreign bindings and unbound callers cannot mutate managed widgets',async()=>{
 const b=await setup(),owner=attach(b),viewer=attach(b,'viewer'),other=attach(b,'other','other')
 const id=b.createWidget(doc,owner).widget_id,path='/api/widgets/'+id
 expect(viewer.readOnly).toBeTrue()
 for(const headers of [auth(b,viewer),auth(b,other),auth(b),{}]){
  expect((await request(b,path+'/open',headers,{})).ok).toBeFalse()
  expect((await request(b,path+'/event',headers,{event:'action'})).ok).toBeFalse()
 }
 for(const headers of [auth(b,other),auth(b),{}])expect((await request(b,path,headers)).ok).toBeFalse()
 expect((await request(b,'/api/widgets',auth(b,viewer),doc)).status).toBe(403)
 expect((await request(b,'/api/widgets',auth(b),{...doc,pane:owner.pane})).status).toBe(403)
 expect((await request(b,'/api/widgets',{},doc)).status).toBe(401)
 expect((await request(b,'/api/widgets',auth(b,owner),{...doc,spec:{}})).status).toBe(400)
 const foreign=await subscribe(b,'/tray/stream',other)
 expect((await foreign()).widgets).toEqual([])
})

test('persistent snapshots follow session ownership and keep the newest 20 non-side widgets',async()=>{
 const b=await setup(),owner=attach(b)
 const ids=Array.from({length:23},(_,i)=>b.createWidget({...doc,title:String(i)},owner).widget_id)
 b.createWidget({...doc,placement:'side'},owner)
 const legacy=b.createWidget({...doc,pane:'legacy',window_key:'legacy-window'})
 expect(b.store.widgetsFor({pane:'p'})).toEqual([])
 expect(b.store.widgetsFor({pane:'legacy'}).map(w=>w.id)).toEqual([legacy.widget_id])
 await b.stop()
 const resumed=await setup(),current=attach(resumed,'new','s','new-window')
 const tray=await subscribe(resumed,'/tray/stream',current)
 const {widgets}=await tray()
 expect(widgets.map((w:any)=>w.id)).toEqual(ids.slice(-20))
 expect(widgets[0]).toMatchObject({pane:'new',windowKey:'new-window',spec:doc.spec})
 const path='/api/widgets/'+legacy.widget_id
 expect((await request(resumed,path+'?pane=other',auth(resumed))).status).toBe(403)
 expect((await request(resumed,path+'?pane=legacy',auth(resumed))).ok).toBeTrue()
 const elsewhere:any[]=[]
 resumed.winSubs.set('elsewhere',new Set([event=>elsewhere.push(event)]))
 expect((await request(resumed,path+'/event',auth(resumed),{pane:'legacy',event:'select'})).ok).toBeTrue()
 expect(elsewhere).toEqual([])
 expect(resumed.store.pendingWakes('legacy-window')[0].pane).toBe('legacy')
})
