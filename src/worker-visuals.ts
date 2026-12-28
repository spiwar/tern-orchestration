import type {ViewNode} from './fleet-chrome'
import type {TrayWorkerSnapshot} from './types'
import {widgetBodyNode,type WidgetSpec} from './widget-nodes'
import {expandEmojiMarkdown,type EmojiPack} from './emoji-pack'
import {graphProse} from './graph-prose'
import {inlinePages} from './inline-pages'
import {markWorkerProse} from './worker-marks'

type WorkerVisualOptions={
 workerId:string
 workers:readonly TrayWorkerSnapshot[]
 widgets?:readonly WidgetSpec[]
 kinds?:ReadonlySet<string>
}

function dispatchId(nodeId:string,workerId:string){
 const prefix=`orch.chat.${workerId}.`
 if(!nodeId.startsWith(prefix))return
 const rest=nodeId.slice(prefix.length)
 const dot=rest.indexOf('.')
 return dot===-1?rest:rest.slice(0,dot)
}

function visibleCharts(nodeId:string,options:WorkerVisualOptions|undefined){
 const widgets=options?.widgets
 if(!options||!widgets?.length)return []
 const dispatch=dispatchId(nodeId,options.workerId)
 if(!dispatch)return []
 const charts:Record<string,any>[]=[]
 for(const widget of widgets){
  if(widget.workerId!==options.workerId||widget.dispatchId!==dispatch||widget.kind!=='chart')continue
  if(!widget.spec||typeof widget.spec!=='object')continue
  const body=widgetBodyNode(widget,options.kinds)
  if(body?.k!=='chart'||!body.p)continue
  charts.push(body.p)
 }
 return charts
}

function mark(node:ViewNode,options:WorkerVisualOptions|undefined){
 if(options?.workers)markWorkerProse(node,options.workerId,options.workers)
}

function decorated(node:ViewNode,cwd:string|undefined,web:boolean,pack:EmojiPack|undefined,options:WorkerVisualOptions|undefined):ViewNode[]{
 const raw=node.p?.text
 if(typeof raw!=='string')return [node]
 const stream=node.p?.stream===true
 const expanded=pack?expandEmojiMarkdown(raw,pack):raw
 const text=expanded.includes('|')?graphProse(expanded,stream,visibleCharts(node.id,options)):expanded
 const own=typeof node.p?.cwd==='string'&&node.p.cwd?node.p.cwd:undefined
 const fallback=typeof cwd==='string'&&cwd?cwd:undefined
 const root=own??fallback
 if(/<iframe/i.test(text)){
  const page=inlinePages(node.id,text,root??'',web,{stream})
  if(page?.c?.length){
   return page.c.map(child=>{
    if(child.k!=='md')return child
    const p:Record<string,any>={...node.p,...child.p,...(root?{cwd:root}:{})}
    if(stream)p.stream=true
    const next={...child,p}
    mark(next,options)
    return next
   })
  }
 }
 const p=node.p!
 if(p.text!==text||root&&p.cwd!==root){
  p.text=text
  if(root&&p.cwd!==root)p.cwd=root
 }
 mark(node,options)
 return [node]
}

function decorateChildren(nodes:ViewNode[],cwd:string|undefined,web:boolean,pack:EmojiPack|undefined,options:WorkerVisualOptions|undefined){
 for(let i=0;i<nodes.length;i++){
  const node=nodes[i]
  if(!node)continue
  if(node.p?.role==='omp.assistant'&&(!node.p?.chatPart||node.p.chatPart==='reply')){
   if(!node.c)continue
   let children:ViewNode[]|undefined
   for(let i=0;i<node.c.length;i++){
    const child=node.c[i]
    if(child.k==='md'&&typeof child.p?.text==='string'){
     const next=decorated(child,cwd,web,pack,options)
     if(next.length!==1||next[0]!==child){
      children??=node.c.slice(0,i)
      children.push(...next)
     }else children?.push(child)
    }else children?.push(child)
   }
   if(children)node.c=children
   continue
  }
  if(node.c)decorateChildren(node.c,cwd,web,pack,options)
 }
}

export function decorateWorkerReplies(blocks:ViewNode[],cwd:string|undefined,web:boolean,pack:EmojiPack|undefined,options?:WorkerVisualOptions):void{
 decorateChildren(blocks,cwd,web,pack,options)
}
