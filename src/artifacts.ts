import {mkdirSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import type {WidgetKind,WidgetPlacement,WidgetRecord} from './types'

export const WIDGET_KINDS=['html','chart','table','stats','carousel','doc','media','view'] as const
export const ARTIFACT_CSP="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'self'; frame-ancestors 'self' http://127.0.0.1:* http://localhost:*; base-uri 'none'; form-action 'none'"

export function isSafeArtifactId(id:string):boolean{
 return typeof id==='string'&&/^a_[0-9a-f]{16}$/.test(id)
}

const theme=`<style>
:root{color-scheme: light dark;--bg:#ffffff;--surface:#f4f5f8;--fg:#20232b;--muted:#60697b;--border:#dcdfe6;--accent:#345bce;--success:#087950;--warning:#9b5700;--error:#bb303e;--c1:#345bce;--c2:#087e71;--c3:#b86000;--c4:#8450be;--c5:#c43562;--c6:#157492}
@media(prefers-color-scheme:dark){:root{--bg:#17191f;--surface:#232731;--fg:#eef0f5;--muted:#adb6c9;--border:#3a404e;--accent:#90afff;--success:#64d9a8;--warning:#ffbe6a;--error:#ff8791;--c1:#90afff;--c2:#53d4bd;--c3:#ffb260;--c4:#c4a1ff;--c5:#ff8eb3;--c6:#6fd2ef}}
*,*::before,*::after{box-sizing:border-box}
html{scrollbar-gutter:stable;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,sans-serif}
body{margin:0;overflow-wrap:anywhere}
pre,code,kbd,samp{font-family:ui-monospace,Consolas,monospace}
img,svg,canvas,video{max-width:100%}
button,input,select,textarea{font:inherit;accent-color:var(--accent)}
</style>`

function scriptValue(value:string){return JSON.stringify(value).replaceAll('<','\\u003c')}
export function wrapHtmlArtifact(html:string,{title,widgetId,actionUrl,actionToken}:{title:string;widgetId:string;actionUrl?:string;actionToken?:string}):string{
 const bridge=actionUrl&&actionToken?`<script>window.ternWidget = {id:${scriptValue(widgetId)},send(event,data){
 const url=new URL(${scriptValue(actionUrl)},location.href)
 if(url.hostname==="127.0.0.1"&&location.hostname===url.hostname)url.port=location.port
 return fetch(url.href,{method:"POST",headers:{"content-type":"application/json","x-tern-widget-token":${scriptValue(actionToken)}},body:JSON.stringify({event,data})})
}}</script>`:''
 const escaped=title.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
 const tags=new Set<string>()
 const source=html.replace(/^\s*<!doctype\s+html\b[^>]*>/i,'')
 new HTMLRewriter().on('html,head,body,head title,meta[name="viewport"],meta[charset]',{element(e){
  tags.add(e.tagName==='meta'?e.hasAttribute('charset')?'charset':'viewport':e.tagName)
 }}).transform(source)
 const assets=[
  tags.has('charset')?'':'<meta charset="utf-8">',
  tags.has('viewport')?'':'<meta name="viewport" content="width=device-width, initial-scale=1">',
  tags.has('title')?'':`<title>${escaped}</title>`,theme,bridge,
 ].join('')
 const head=`<head>${assets}</head>`
 if(!tags.has('html')&&!tags.has('head')&&!tags.has('body'))return `<!doctype html><html>${head}<body>${source}</body></html>`
 const doc=tags.has('html')?source:`<html>${source}</html>`
 const target=tags.has('head')?'head':'html'
 let inserted=false
 return '<!doctype html>'+new HTMLRewriter().on(target,{element(e){
  if(!inserted)e.prepend(target==='head'?assets:head,{html:true})
  inserted=true
 }}).transform(doc)
}

type WidgetInput={kind:WidgetKind;title:string;summary?:string;placement:WidgetPlacement;height?:number;html?:string;spec?:Record<string,any>}
const nonempty=(value:unknown)=>typeof value==='string'&&!!value.trim()
const viewKinds=new Set([
 'col','row','card','section','rule','spacer','split','scroll','empty','text','md','doc','code','diff','math',
 'kv','stats','table','tree','json','badge','kbd','icon','avatar','avatars','media','carousel','list','item',
 'tabs','menu','menubar','nav','breadcrumb','pager','spinner','shimmer','skeleton','elapsed','rate','progress',
 'meter','chart','button','buttons','select','switch','slider','calendar','date','field','checklist',
])
function validTree(root:any){
 let count=0
 function visit(node:any,depth:number):boolean{
  if(!node||!viewKinds.has(node.k)||depth>=32||++count>2000)return false
  return node.c===undefined||(Array.isArray(node.c)&&node.c.every((child:any)=>visit(child,depth+1)))
 }
 return visit(root,0)
}
function validSpec(kind:WidgetKind,spec:Record<string,any>){
 switch(kind){
  case 'chart':return nonempty(spec.kind)||['series','values','points','segments','cells'].some(key=>Array.isArray(spec[key]))
  case 'table':return Array.isArray(spec.cols)&&Array.isArray(spec.rows)
  case 'stats':return Array.isArray(spec.items)
  case 'doc':return typeof spec.text==='string'
  case 'media':return nonempty(spec.path)
  case 'carousel':return Array.isArray(spec.slides)&&validTree({k:kind,c:spec.slides})
  case 'view':return validTree(spec)
 }
}
export function validateWidgetInput(input:any):WidgetInput{
 if(!WIDGET_KINDS.includes(input?.kind))throw new Error('invalid widget kind')
 const {kind,title,summary,placement='auto',height=360,html,spec}=input
 if(!nonempty(title)||title.length>200)throw new Error('widget title must be 1–200 characters')
 if(summary!==undefined&&(typeof summary!=='string'||summary.length>500))throw new Error('invalid widget summary (maximum 500 characters)')
 if(!['auto','inline','side'].includes(placement))throw new Error('invalid widget placement')
 if(!Number.isFinite(height))throw new Error('invalid widget height')
 const common={kind,title:title.trim(),summary,placement}
 if(kind==='html'){
  if(!nonempty(html))throw new Error('html is required')
  if(Buffer.byteLength(html)>512*1024)throw new Error('html exceeds 512 KB')
  return {...common,height:Math.max(120,Math.min(500,Math.round(height))),html}
 }
 if(!spec||typeof spec!=='object'||![Object.prototype,null].includes(Object.getPrototypeOf(spec))||!validSpec(kind,spec))throw new Error(`invalid ${kind} spec`)
 if(Buffer.byteLength(JSON.stringify(spec))>256*1024)throw new Error('spec exceeds 256 KB')
 return {...common,spec}
}

export function saveHtmlArtifact(dataDir:string,id:string,wrappedHtml:string):string{
 if(!isSafeArtifactId(id))throw new Error('invalid artifact id')
 const dir=join(dataDir,'artifacts'),path=join(dir,id+'.html'),temp=path+'.'+crypto.randomUUID()+'.tmp'
 mkdirSync(dir,{recursive:true})
 try{
  writeFileSync(temp,wrappedHtml,{flag:'wx',mode:0o600})
  renameSync(temp,path)
 }finally{rmSync(temp,{force:true})}
 return path
}
export function readHtmlArtifact(dataDir:string,id:string):string|undefined{
 if(!isSafeArtifactId(id))return
 try{return readFileSync(join(dataDir,'artifacts',id+'.html'),'utf8')}catch{return}
}
export function buildCanvasNode(widget:WidgetRecord):any{
 const {id,kind,spec={},title}=widget
 if(kind==='doc')return {id,k:kind,p:{edit:true,comment:true,comments:[],label:title,...spec}}
 if(kind==='view'||kind==='carousel'){
  function node(value:any,key:string):any{
   const p=value.p&&typeof value.p==='object'&&!Array.isArray(value.p)?{...value.p}:{}
   delete p.hovercard
   delete p.__proto__
   delete p.constructor
   delete p.prototype
   const c=value.c?.map((child:any,i:number)=>node(child,key+'.'+i))
   return {id:key,k:value.k,p,c}
  }
  if(kind==='view')return node(spec,id)
  const {slides,...props}=spec
  return node({k:kind,p:{variant:'peek',index:0,...props},c:slides},id)
 }
 return {id,k:kind,p:spec}
}
