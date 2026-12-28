export type WidgetKind='html'|'chart'|'table'|'stats'|'carousel'|'doc'|'media'|'view'
export type WidgetPlacement='inline'|'side'|'auto'
export interface WidgetSpec {
 id:string
 coordinatorId?:string
 workerId?:string
 dispatchId?:string
 promoted?:boolean
 generation?:number
 pane:string
 windowKey:string
 kind:WidgetKind
 title:string
 summary?:string
 placement:WidgetPlacement
 height?:number
 url?:string
 spec?:Record<string,any>
 createdAt:number
}

type WidgetNode={id:string;k:string;p:Record<string,any>;c?:WidgetNode[]}

export function widgetInlineSupported(kind:WidgetKind,supportedKinds?:ReadonlySet<string>){
 return !supportedKinds||kind==='view'||supportedKinds.has(kind==='html'?'web':kind)
}

const viewKinds=new Set([
 'col','row','card','section','rule','spacer','split','scroll','empty','text','md','doc','code','diff','math',
 'kv','stats','table','tree','json','badge','kbd','icon','avatar','avatars','media','carousel','list','item',
 'tabs','menu','menubar','nav','breadcrumb','pager','spinner','shimmer','skeleton','elapsed','rate','progress',
 'meter','chart','button','buttons','select','switch','slider','calendar','date','field','checklist',
])

function viewBuilder(supportedKinds?:ReadonlySet<string>){
 let count=0
 function build(value:any,id:string,depth=0):WidgetNode|undefined{
  if(!value||depth>=32||count>=2000||!viewKinds.has(value.k)||supportedKinds&&!supportedKinds.has(value.k))return
  count++
  const p=value.p&&typeof value.p==='object'&&!Array.isArray(value.p)?{...value.p}:{}
  delete p.hovercard
  delete p.__proto__
  delete p.constructor
  delete p.prototype
  const node:WidgetNode={id,k:value.k,p}
  if(Array.isArray(value.c)){
   node.c=[]
   for(const [index,child] of value.c.entries()){
    const next=build(child,id+'.'+index,depth+1)
    if(next)node.c.push(next)
   }
  }
  return node
 }
 return build
}

export function widgetBodyNode(widget:WidgetSpec,supportedKinds?:ReadonlySet<string>,inlineWeb=process.platform!=='win32'):WidgetNode|undefined{
 const base='orch.widget.'+widget.id,id=base+'.body'
 const {kind,spec={},title}=widget
 const supported=widgetInlineSupported(kind,supportedKinds)
 if(kind==='doc'){
  const text=spec.text??''
  return supported?{id,k:'doc',p:{text,edit:spec.edit??true,comment:spec.comment??true,comments:spec.comments??[],label:title}}
   :{id,k:'md',p:{text}}
 }
 if(!supported)return
 switch(kind){
  case 'html':
   if(widget.url&&(widget.placement==='inline'||(widget.placement==='auto'&&inlineWeb)))return {id:base+'.web',k:'web',p:{
    url:widget.url,title,w:'100%',h:Math.max(120,Math.min(500,widget.height??360)),
   }}
   return
  case 'chart':case 'table':case 'media':return {id,k:kind,p:{...spec}}
  case 'stats':return {id,k:kind,p:{items:spec.items??[]}}
  case 'carousel':{
   const build=viewBuilder(supportedKinds)
   const slides:WidgetNode[]=[]
   if(Array.isArray(spec.slides))for(const [index,slide] of spec.slides.entries()){
    const node=build(slide,base+'.slide.'+index)
    if(node)slides.push(node)
   }
   return {id,k:kind,p:{variant:spec.variant??'peek',index:spec.index??0,loop:spec.loop},c:slides}
  }
  case 'view':return viewBuilder(supportedKinds)(spec,base+'.v')
 }
}

export function widgetNode(widget:WidgetSpec,supportedKinds?:ReadonlySet<string>,inlineWeb=process.platform!=='win32'):WidgetNode{
 const id='orch.widget.'+widget.id
 const body=widgetBodyNode(widget,supportedKinds,inlineWeb)
 const label=widget.kind==='html'&&!body?'Open in Browser':'Open beside'
 const header:WidgetNode={id:id+'.head',k:'row',p:{gap:'sm',grow:1},c:[
  {id:id+'.title',k:'text',p:{text:widget.title,truncate:'end',grow:1}},
  {id:id+'.open',k:'button',p:{text:label,size:'sm',shrink:0,actions:{click:'widget.open='+widget.id}}},
 ]}
 const children:WidgetNode[]=[header]
 if(widget.summary)children.push({id:id+'.summary',k:'text',p:{text:widget.summary,tone:'muted',title:widget.summary}})
 if(body)children.push(body)
 return {id,k:'card',p:{role:'orch.widget',head:header.id},c:children}
}
