import {mkdirSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import type {WidgetKind,WidgetPlacement,WidgetRecord} from './types'

export const WIDGET_KINDS=['html','chart','table','stats','carousel','doc','media','view'] as const
export const ARTIFACT_CSP="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'self'; frame-ancestors 'self' http://127.0.0.1:* http://localhost:*; base-uri 'none'; form-action 'none'"

export function isSafeArtifactId(id:string):boolean{
 return typeof id==='string'&&/^a_[0-9a-f]{16}$/.test(id)
}

const theme=`<style>
:root{color-scheme: light dark;--bg:#f6f7fb;--surface:#ffffff;--surface-2:#eef1f7;--fg:#171a24;--muted:#60697b;--border:rgba(15,23,42,.10);--border-strong:rgba(15,23,42,.18);--accent:#345bce;--accent-soft:rgba(52,91,206,.11);--accent-fg:#ffffff;--success:#087950;--warning:#9b5700;--error:#bb303e;--c1:#345bce;--c2:#087e71;--c3:#b86000;--c4:#8450be;--c5:#c43562;--c6:#157492;--radius:12px;--shadow:0 1px 2px rgba(15,23,42,.05),0 8px 24px rgba(15,23,42,.04)}
@media(prefers-color-scheme:dark){:root{--bg:#111318;--surface:#181b22;--surface-2:#202531;--fg:#eef1f7;--muted:#9aa4b8;--border:rgba(255,255,255,.09);--border-strong:rgba(255,255,255,.17);--accent:#7c9cff;--accent-soft:rgba(124,156,255,.15);--accent-fg:#0d111a;--success:#5fd9a4;--warning:#ffbe6a;--error:#ff8791;--c1:#7c9cff;--c2:#4fd4bd;--c3:#ffb260;--c4:#c4a1ff;--c5:#ff8eb3;--c6:#6fd2ef;--shadow:0 1px 2px rgba(0,0,0,.35),0 10px 30px rgba(0,0,0,.22)}}
*,*::before,*::after{box-sizing:border-box}
html{scrollbar-gutter:stable;font:14px/1.5 "Geist","Inter",system-ui,-apple-system,sans-serif;-webkit-font-smoothing:antialiased}
body{margin:0;min-height:100vh;align-items:flex-start;padding:18px 20px;background:var(--bg);color:var(--fg);overflow-wrap:anywhere}
h1,h2,h3,p{margin:0}
pre,code,kbd,samp,.mono{font-family:ui-monospace,"Cascadia Code",Consolas,monospace}
output,.num,.kpi-value{font-variant-numeric:tabular-nums}
img,svg,canvas,video{max-width:100%}
button,input,select,textarea{font:inherit;color:inherit;accent-color:var(--accent)}
button{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:7px 13px;border-radius:8px;border:1px solid var(--border-strong);background:var(--surface-2);color:var(--fg);font-size:13px;font-weight:500;cursor:pointer;transition:background .15s,border-color .15s,transform .1s}
button:hover{background:var(--accent-soft);border-color:var(--accent)}
button:active{transform:translateY(1px)}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-fg)}
button.primary:hover{filter:brightness(1.08)}
select,input[type="text"],input[type="number"],textarea{padding:7px 10px;border-radius:8px;border:1px solid var(--border-strong);background:var(--surface-2);color:var(--fg)}
input[type="range"]{-webkit-appearance:none;appearance:none;width:100%;height:20px;background:transparent;cursor:pointer}
input[type="range"]::-webkit-slider-runnable-track{height:4px;border-radius:999px;background:var(--border-strong)}
input[type="range"]::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:15px;height:15px;margin-top:-5.5px;border-radius:50%;background:var(--accent);border:2px solid var(--surface);box-shadow:0 0 0 1px var(--accent),0 2px 6px rgba(0,0,0,.35);transition:transform .12s,box-shadow .12s}
input[type="range"]:hover::-webkit-slider-thumb{transform:scale(1.12);box-shadow:0 0 0 4px var(--accent-soft)}
input[type="range"]::-moz-range-track{height:4px;border-radius:999px;background:var(--border-strong)}
input[type="range"]::-moz-range-thumb{width:15px;height:15px;border-radius:50%;background:var(--accent);border:2px solid var(--surface);box-shadow:0 0 0 1px var(--accent)}
.shell{max-width:960px;margin:0 auto;display:grid;gap:14px}
.header{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;flex-wrap:wrap}
.header h1{font-size:18px;font-weight:600;letter-spacing:-.02em}
.subtitle,.muted{color:var(--muted);font-size:12.5px}
.card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:16px 18px;box-shadow:var(--shadow)}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:10px}
.kpi{background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:12px 14px;display:grid;gap:3px}
.kpi-label{font-size:11.5px;color:var(--muted);letter-spacing:.01em}
.kpi-value{font-size:21px;font-weight:650;letter-spacing:-.02em;line-height:1.2}
.kpi-sub{font-size:11.5px;color:var(--muted)}
.controls{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:14px 20px}
.control{display:grid;gap:6px}
.control label{display:flex;justify-content:space-between;align-items:baseline;gap:10px;font-size:12.5px;color:var(--muted)}
.control output{color:var(--fg);font-weight:600}
.pills{display:flex;flex-wrap:wrap;gap:6px}
.pill{padding:5px 11px;border-radius:999px;font-size:12px;background:var(--surface-2);border:1px solid var(--border);color:var(--muted)}
.pill.active{background:var(--accent-soft);border-color:var(--accent);color:var(--fg)}
.tooltip{position:fixed;pointer-events:none;z-index:20;padding:8px 10px;border-radius:8px;background:var(--surface-2);border:1px solid var(--border-strong);box-shadow:var(--shadow);font-size:12px;line-height:1.4;opacity:0;transition:opacity .12s}
.tooltip.show{opacity:1}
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
const CHART_KINDS=new Set(['heatmap','bars','spark','line','area','donut','scatter'])
function normalizeChartSpec(spec:Record<string,any>):Record<string,any>{
 const out:Record<string,any>={...spec}
 let kind=typeof out.kind==='string'?out.kind.trim().toLowerCase():''
 if(kind==='bar')kind='bars'
 if(!kind){
  if(Array.isArray(out.points))kind='scatter'
  else if(Array.isArray(out.cells))kind='heatmap'
  else if(Array.isArray(out.segments))kind='donut'
  else if(Array.isArray(out.bars)||Array.isArray(out.values)||Array.isArray(out.series))kind='bars'
 }
 if(!CHART_KINDS.has(kind))throw new Error('chart kind must be one of heatmap, bars, spark, line, area, donut, scatter')
 out.kind=kind
 if(kind==='scatter'){
  if(!Array.isArray(out.points)&&Array.isArray(out.data)){out.points=out.data;delete out.data}
  if(!Array.isArray(out.points)||!out.points.length)throw new Error('chart kind "scatter" requires a non-empty "points" array')
 }else if(kind==='heatmap'){
  if(!Array.isArray(out.cells)||!out.cells.length)throw new Error('chart kind "heatmap" requires a non-empty "cells" array')
 }else{
  if(!Array.isArray(out.series)){
   for(const alias of ['bars','values','segments','data']){
    if(Array.isArray(out[alias])){out.series=out[alias];delete out[alias];break}
   }
  }
  if(!Array.isArray(out.series)||!out.series.length)throw new Error(`chart kind "${kind}" requires a non-empty "series" array`)
 }
 return out
}
function validSpec(kind:WidgetKind,spec:Record<string,any>){
 switch(kind){
  case 'chart':return true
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
 let parsedSpec=spec
 if(typeof parsedSpec==='string'){
  try{parsedSpec=JSON.parse(parsedSpec)}catch{throw new Error(`invalid ${kind} spec JSON`)}
 }
 if(!parsedSpec||typeof parsedSpec!=='object'||![Object.prototype,null].includes(Object.getPrototypeOf(parsedSpec)))throw new Error(`invalid ${kind} spec`)
 const normalized=kind==='chart'?normalizeChartSpec(parsedSpec):parsedSpec
 if(!validSpec(kind,normalized))throw new Error(`invalid ${kind} spec`)
 if(Buffer.byteLength(JSON.stringify(normalized))>256*1024)throw new Error('spec exceeds 256 KB')
 return {...common,spec:normalized}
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
