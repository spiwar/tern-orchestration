import {expect,test} from 'bun:test'
import {apc,createTrayBridge,TspProxy,type TspEvents} from '../src/tsp-proxy'
import {widgetBodyNode,widgetInlineSupported,widgetNode,type WidgetKind,type WidgetSpec} from '../src/widget-nodes'

const base='orch.widget.demo'
const widget=(kind:WidgetKind,extra:Partial<WidgetSpec>={}):WidgetSpec=>({
 id:'demo',pane:'1',windowKey:'window',kind,title:'Preview',summary:'Recent data',placement:'auto',createdAt:1,...extra,
})
const url='http://127.0.0.1/artifacts/demo'
const html=widget('html',{url})
const doc=widget('doc',{id:'notes',spec:{text:'Notes 📝'}})
const capable=new Set(['web','doc'])
const limited=new Set(['md','text'])

test('HTML card has a clean header, full-width inline web when enabled and compact browser card on Windows auto',()=>{
 for(const [height,h] of [[undefined,360],[60,120],[250,250],[600,500]] as const){
  const card=widgetNode({...html,height},capable,true)
  expect(card).toMatchObject({id:base,k:'card',p:{role:'orch.widget'}})
  expect(card.c![0]).toMatchObject({k:'row',c:[
   {k:'text',p:{text:'Preview',grow:1}},
   {k:'button',p:{text:'Open beside',actions:{click:'widget.open=demo'}}},
  ]})
  expect(card.c![1]).toMatchObject({k:'text',p:{text:'Recent data',tone:'muted'}})
  expect(card.c![2]).toEqual({id:base+'.web',k:'web',p:{url,title:'Preview',w:'100%',h}})
 }
 expect(widgetBodyNode(html,undefined,true)?.k).toBe('web')
 expect(widgetBodyNode(html,undefined,false)).toBeUndefined()
 expect(widgetBodyNode({...html,placement:'inline'},undefined,false)).toEqual({id:base+'.web',k:'web',p:{url,title:'Preview',w:'100%',h:360}})
 expect(widgetInlineSupported('html',limited)).toBe(false)
 for(const card of [widgetNode(html,limited,true),widgetNode(html,capable,false),widgetNode({...html,placement:'side'},capable,true),widgetNode(widget('html'),capable,true)]){
  expect(card.c).toHaveLength(2)
  expect(card.c![0].c!.at(-1)).toMatchObject({k:'button',p:{text:'Open in Browser',actions:{click:'widget.open=demo'}}})
  expect(JSON.stringify(card)).not.toContain(url)
 }
})

test('documents honor editing settings, preserve comments and fall back to Markdown',()=>{
 const defaults={text:'Notes 📝',comment:true,edit:true,comments:[],label:'Preview'}
 expect(widgetBodyNode(doc)).toEqual({id:'orch.widget.notes.body',k:'doc',p:defaults})
 const spec={...doc.spec,edit:false,comment:false,comments:[{text:'Review'}]}
 expect(widgetNode({...doc,spec},capable).c![2]).toMatchObject({k:'doc',p:spec})
 const fallback=widgetNode({...doc,summary:undefined},limited)
 expect(fallback.c![0].c).toHaveLength(2)
 expect(fallback.c![0].c![1].p.text).toBe('Open beside')
 expect(fallback.c![1]).toEqual({id:'orch.widget.notes.body',k:'md',p:{text:defaults.text}})
 expect(widgetInlineSupported('doc',limited)).toBe(false)
})

test('native chart, table and media props pass through, stats take only items',()=>{
 for(const kind of ['heatmap','bars','spark','line','area','donut','scatter']){
  const spec=kind==='scatter'?{kind,points:[[1,2]],frontier:true}:{kind,values:[1,2]}
  expect(widgetNode(widget('chart',{spec})).c![2]).toEqual({id:base+'.body',k:'chart',p:spec})
 }
 for(const [kind,spec] of [['table',{cols:['Name'],rows:[['A']]}],['media',{path:'demo.mp4'}]] as const){
  expect(widgetNode(widget(kind,{spec})).c![2]).toEqual({id:base+'.body',k:kind,p:spec})
 }
 const items=[{label:'Total',value:'5'}]
 expect(widgetNode(widget('stats',{spec:{items,ignored:1}})).c![2]).toEqual({id:base+'.body',k:'stats',p:{items}})
 expect(widgetBodyNode(widget('stats'))?.p.items).toEqual([])
})

test('carousel slides and custom view descendants have deterministic local ids and safe node kinds',()=>{
 const slide={id:'dock',k:'text',p:{text:'A'}}
 const slides=[slide,{k:'text',p:{text:'B'}}]
 const carousel=widgetNode(widget('carousel',{spec:{slides}})).c![2]
 expect(carousel).toMatchObject({id:base+'.body',k:'carousel',p:{variant:'peek',index:0}})
 expect(carousel.c!.map(node=>node.id)).toEqual([base+'.slide.0',base+'.slide.1'])
 expect(slide.id).toBe('dock')
 const spec={k:'col',c:[slide,null,{k:'row',c:[{k:'button',p:{actions:{click:'run'}}}]},{k:'web'},{k:'invalid'}]}
 const view=widgetNode(widget('view',{spec})).c![2]
 expect(view).toEqual({id:base+'.v',k:'col',p:{},c:[
  {...slide,id:base+'.v.0'},
  {id:base+'.v.2',k:'row',p:{},c:[{id:base+'.v.2.0',k:'button',p:{actions:{click:'run'}}}]},
 ]})
 expect(widgetBodyNode(widget('view',{spec}),new Set(['col','text']))?.c).toHaveLength(1)
})

const osc=(ev:object)=>Buffer.from('\x1b]877;tsp;e;'+JSON.stringify(ev)+'\x07')
const hello=(kinds:string[],extra:object={})=>Buffer.from(apc('r',{r:'hello',kinds,credits:32,...extra}))
function setup(events:Partial<TspEvents>={}){
 const injected:string[]=[]
 const proxy=new TspProxy({workers:()=>[],action(){},...events},frame=>{
  if(frame.startsWith('\x1b_tsp;f;'))injected.push(frame)
 })
 const ops=()=>injected.flatMap(frame=>JSON.parse(frame.slice(8,-2)).ops as any[][])
 function main(sf='acp',composer=false){
  if(sf!=='acp')proxy.output(Buffer.from(apc('o',{id:sf,role:'omp.session'})))
  const ops:any[]=[['add','main',sf,null,{id:'main',k:'col'}]]
  if(composer)ops.push(['add','dock.composer','dock',null,{id:'dock.composer',c:[{id:'dock.composer.line'},{id:'dock.composer.bar'}]}])
  proxy.output(Buffer.from(apc('f',{sf,s:1,ops})))
 }
 return {proxy,main,injected,ops}
}

test('snapshot replay waits for main, respects hello kinds, deduplicates live widgets and prunes removed ids',()=>{
 for(const sf of ['acp','omp-session']){
  const {proxy,main,ops,injected}=setup()
  const bridge=createTrayBridge({proxy:()=>proxy,pane:'1',onWorkers(){},request:()=>undefined,isReadOnly:()=>false})
  bridge.event({type:'snapshot',widgets:[html]})
  proxy.input(hello(['md']))
  expect(injected).toHaveLength(0)
  main(sf)
  bridge.event({type:'render_widget',widget:html})
  bridge.event({type:'render_widget',widget:doc})
  bridge.event({type:'snapshot',widgets:[html,doc]})
  expect(ops()).toEqual([
   ['add',base,'main',null,widgetNode(html,limited)],
   ['add','orch.widget.notes','main',null,widgetNode(doc,limited)],
  ])
  expect(injected.every(frame=>JSON.parse(frame.slice(8,-2)).sf===sf)).toBe(true)
  bridge.event({type:'snapshot',widgets:[doc]})
  expect(ops().at(-1)).toEqual(['del',base])
  proxy.input(osc({ev:'gone',sf,ids:['orch.widget.notes']}))
  proxy.resetSession(true)
  expect(ops()).toHaveLength(3)
 }
})

test('widget injection waits for credit and chunks UTF-8 without corrupting data or action names',()=>{
 const {proxy,main,injected}=setup()
 proxy.input(hello(['doc'],{credits:1,apc:256}))
 main()
 const large={...doc,spec:{text:'語📝='.repeat(200)}}
 proxy.mountWidget(large)
 proxy.mountWidget(large)
 expect(injected).toHaveLength(0)
 proxy.input(osc({ev:'ack',sf:'acp',s:1}))
 expect(injected).toHaveLength(1)
 const frames=injected[0].split('\x1b\\').filter(Boolean)
 expect(frames.length).toBeGreaterThan(1)
 expect(frames.every(frame=>Buffer.byteLength(frame)+2<=256)).toBe(true)
 const payload=frames.map(frame=>frame.replace(/^\x1b_tsp;f;c=orch\d+;(?:m=1;)?/,'')).join('')
 expect(JSON.parse(payload)).toEqual({sf:'acp',s:2,ops:[['add','orch.widget.notes','main',null,widgetNode(large)]]})
 proxy.resetSession(true)
 expect(injected).toHaveLength(1)
 proxy.input(osc({ev:'ack',sf:'acp',s:2}))
 expect(JSON.parse(injected[1].slice(8,-2)).ops).toEqual([['del','orch.widget.notes']])
})

test('reset discards unmounted widgets and waits for complete child APCs before rendering new widgets',()=>{
 const {proxy,main,injected,ops}=setup()
 proxy.mountWidget(doc)
 proxy.resetSession(true)
 main()
 const frame=Buffer.from(apc('f',{sf:'acp',s:2,ops:[]}))
 proxy.output(frame.subarray(0,12))
 proxy.mountWidget(html)
 expect(injected).toHaveLength(0)
 proxy.output(frame.subarray(12))
 expect(ops()).toEqual([['add',base,'main',null,widgetNode(html)]])
})

test('worker chats and separate worker screens hide widgets, restore them once and defer new widgets',async()=>{
 for(const features of [[],['dock']]){
  const {proxy,main,ops}=setup({workers:()=>[{
   id:'a',name:'A',agent:'codex',task:'Review',status:'running',elapsedMs:1,toolCount:0,filesModified:[],events:[],
  }]})
  proxy.input(hello(['doc','web'],{features}))
  main('acp',true)
  proxy.mountWidget(html)
  await proxy.openWorkerChat('a')
  proxy.mountWidget(doc)
  expect(ops()).toContainEqual(['set',base,{hidden:true}])
  expect(ops().some(([,id])=>id==='orch.widget.notes')).toBe(false)
  proxy.exitWorkerChat()
  expect(ops()).toContainEqual(['set',base,{hidden:false}])
  expect(ops()).toContainEqual(['add','orch.widget.notes','main',null,widgetNode(doc)])
  expect(ops().filter(([op,id])=>op==='add'&&id===base)).toHaveLength(1)
  proxy.resetSession(true)
  expect(ops()).toContainEqual(['del',base])
  expect(ops()).toContainEqual(['del','orch.widget.notes'])
 }
})

test('OSC 877 routes split and combined open actions, isolates widget events and blocks read-only edits',()=>{
 const opened:string[]=[],events:any[]=[]
 let readOnly=false
 const {proxy,main}=setup({readOnly:()=>readOnly,widgetOpen:id=>opened.push(id),widgetEvent:(...args)=>events.push(args)})
 main()
 proxy.mountWidget(doc)
 const id='orch.widget.notes.body'
 for(const act of ['widget.open=notes','widget.open','widget.open=another']){
  expect(proxy.input(osc({ev:'action',id:'orch.widget.notes.open',act,value:'notes'}))).toHaveLength(0)
 }
 expect(opened).toEqual(['notes','notes'])
 for(const ev of ['change','comment','uncomment','action','submit','select']){
  const data={ev,id,act:'save',value:'新しい 📝'}
  const frame=osc(data)
  const split=frame.indexOf('📝')+1
  expect(proxy.input(frame.subarray(0,split))).toHaveLength(0)
  expect(proxy.input(frame.subarray(split))).toHaveLength(0)
  expect(events.at(-1)).toEqual(['notes',ev,data])
 }
 readOnly=true
 expect(proxy.input(osc({ev:'change',id,text:'Ignored'}))).toHaveLength(0)
 readOnly=false
 proxy.input(osc({ev:'gone',sf:'acp',ids:['orch.widget.notes']}))
 expect(proxy.input(osc({ev:'comment',id}))).toHaveLength(0)
 expect(events).toHaveLength(6)
})

test('promoted worker widgets forward activate and other worker events while coordinator widgets stay limited and guards hold',()=>{
 const events:unknown[][]=[]
 let readOnly=false
 const {proxy,main}=setup({readOnly:()=>readOnly,widgetEvent:(...args)=>events.push(args)})
 main()
 const promoted={...doc,id:'a_0123456789abcdef',workerId:'w_a',dispatchId:'d1',promoted:true}
 proxy.mountWidget(promoted)
 proxy.mountWidget(doc)
 const promotedId='orch.widget.'+promoted.id+'.body'
 proxy.input(osc({ev:'activate',id:'orch.widget.notes.body',item:'tab'}))
 expect(events).toEqual([])
 const activate={ev:'activate',id:promotedId,item:'tab'}
 proxy.input(osc(activate))
 expect(events.at(-1)).toEqual([promoted.id,'activate',activate])
 const action={ev:'act',id:promotedId,act:'save',value:'draft'}
 proxy.input(osc(action))
 expect(events.at(-1)).toEqual([promoted.id,'action',action])
 readOnly=true
 proxy.input(osc({ev:'activate',id:promotedId,item:'blocked'}))
 expect(events).toHaveLength(2)
 readOnly=false
 proxy.setWidgets([doc])
 proxy.input(osc({ev:'activate',id:promotedId,item:'stale'}))
 expect(events).toHaveLength(2)
 const other={...doc,id:'a_ffffffffffffffff',workerId:'w_b',dispatchId:'d2',promoted:true}
 proxy.mountWidget(other)
 const otherId='orch.widget.'+other.id+'.body'
 proxy.input(osc({ev:'activate',id:otherId,item:'mounted'}))
 expect(events.at(-1)?.slice(0,2)).toEqual([other.id,'activate'])
 proxy.input(osc({ev:'gone',sf:'acp',ids:['orch.widget.'+other.id]}))
 proxy.input(osc({ev:'activate',id:otherId,item:'gone'}))
 expect(events).toHaveLength(3)
})

test('promoted widget placement updates replace stale children and tray update snapshots refresh specs',()=>{
 const {proxy,main,ops}=setup()
 const bridge=createTrayBridge({proxy:()=>proxy,pane:'1',onWorkers(){},request:()=>undefined,isReadOnly:()=>false})
 const kinds=['web','doc']
 proxy.input(hello(kinds))
 main()
 const side={...html,placement:'side' as const}
 proxy.mountWidget(side)
 expect(ops()).toEqual([['add',base,'main',null,widgetNode(side)]])
 const inline={...html,placement:'inline' as const}
 const beforeInline=ops().length
 proxy.mountWidget(inline)
 const inlineOps=ops().slice(beforeInline)
 expect(inlineOps).toContainEqual(['add',base+'.web',base,null,widgetBodyNode(inline)])
 expect(inlineOps.some(([op,id])=>(op==='add'||op==='del')&&id===base)).toBe(false)
 const beforeSide=ops().length
 bridge.event({type:'update',widgets:[side]})
 const sideOps=ops().slice(beforeSide)
 expect(sideOps).toContainEqual(['del',base+'.web'])
 expect(sideOps.some(([op,id])=>op==='add'&&id===base+'.web')).toBe(false)
 expect(sideOps.some(([op,id])=>op==='del'&&id===base)).toBe(false)
 const beforeRestore=ops().length
 bridge.event({type:'update',widgets:[inline]})
 const restoreOps=ops().slice(beforeRestore)
 expect(restoreOps).toContainEqual(['add',base+'.web',base,null,widgetBodyNode(inline)])
 expect(restoreOps.some(([op,id])=>op==='add'&&id===base)).toBe(false)
 expect(ops().filter(([op,id])=>op==='add'&&id===base)).toHaveLength(1)
})
