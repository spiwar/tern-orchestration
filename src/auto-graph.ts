import type * as AutoGraphVendorModule from './vendor/omp-autograph.js'

type AutoGraphVendor = typeof AutoGraphVendorModule

export type AutoGraphSkip=(rows:readonly (readonly {text:string}[])[])=>boolean

const DELIMITER_ROW=/^ {0,3}\|?[ \t]*:?-+:?[ \t]*\|/m
const OPEN_SVG_FENCE=/^ {0,3}(`{3,}|~{3,})[ \t]*svg[ \t]*(?:\r\n|\n|$)/i

let vendor:AutoGraphVendor|undefined

function loadVendor(){
 if(!vendor)vendor=require('./vendor/omp-autograph.js') as AutoGraphVendor
 return vendor
}

function normalizeSource(source:string):{text:string;offsets:number[]|undefined}{
 if(!source.includes('\r')&&!source.includes('\t'))return {text:source,offsets:undefined}
 const parts:string[]=[]
 const offsets=[0]
 for(let i=0;i<source.length;i++){
  const ch=source[i]!
  if(ch==='\r'){
   if(source[i+1]==='\n')i++
   parts.push('\n')
   offsets.push(i+1)
  }else if(ch==='\t'){
   parts.push('    ')
   offsets.push(i+1,i+1,i+1,i+1)
  }else{
   parts.push(ch)
   offsets.push(i+1)
  }
 }
 return {text:parts.join(''),offsets}
}

function definitionsPrefixLength(segments:readonly AutoGraphVendorModule.ChartSegment[],source:string){
 if(segments.length<=1)return 0
 const first=segments[0]
 if(first?.kind!=='markdown')return 0
 const text=first.text
 const boundary=text.indexOf('\n\n')
 if(boundary<=0)return 0
 const prefixLength=boundary+2
 const rest=text.slice(prefixLength)
 return rest.length<=source.length&&source.startsWith(rest)?prefixLength:0
}

function chartAnchors(segments:readonly AutoGraphVendorModule.ChartSegment[],source:string,prefixLength:number){
 let cursor=0
 const anchors:{at:number;table:AutoGraphVendorModule.ChartTable}[]=[]
 for(const segment of segments){
  if(segment.kind==='markdown'){
   const text=prefixLength?segment.text.slice(prefixLength):segment.text
   if(!source.startsWith(text,cursor))return undefined
   cursor+=text.length
  }else{
   if(!source.endsWith(segment.table.raw,cursor))return undefined
   anchors.push({at:cursor,table:segment.table})
  }
 }
 return anchors
}

function normalizeSvg(svg:string){
 return svg
  .replace(/\r\n?/g,'\n')
  .split('\n')
  .map(line=>line.trimEnd())
  .join('\n')
  .trim()
}

function adjacentSvgFence(markdown:string,at:number){
 let index=at
 while(index<markdown.length&&/\s/.test(markdown[index]!))index++
 const open=OPEN_SVG_FENCE.exec(markdown.slice(index))
 if(!open)return undefined
 const marker=open[1]!
 const bodyStart=index+open[0].length
 const close=new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \\t]*$`)
 let cursor=bodyStart
 while(cursor<=markdown.length){
  const lineEnd=markdown.indexOf('\n',cursor)
  const end=lineEnd===-1?markdown.length:lineEnd
  const line=markdown.slice(cursor,end).replace(/\r$/,'')
  if(close.test(line))return markdown.slice(bodyStart,cursor)
  if(lineEnd===-1)return undefined
  cursor=lineEnd+1
 }
 return undefined
}

/**
 * Append a theme-aware ```svg chart fence right after each settled top-level
 * table whose numbers chart. Returns `markdown` unchanged when disabled
 * (`TERN_ORCH_AUTOGRAPH=0`), when no table charts, or when the identical chart
 * is already authored next to the table. Existing prose, tables, fences and
 * line endings are spliced verbatim; trailing streaming tables stay tables.
 * `skip` receives each chartable table's rows and suppresses its chart only
 * when it returns true.
 */
export function autoGraph(markdown:string,streaming:boolean,skip?:AutoGraphSkip):string{
 if(!markdown.includes('|')||!DELIMITER_ROW.test(markdown))return markdown
 if(process.env.TERN_ORCH_AUTOGRAPH?.trim()==='0')return markdown
 const api=loadVendor()
 if(!api.hasChartTable(markdown))return markdown
 const segments=api.splitTableCharts(markdown,streaming)
 if(!segments.some(segment=>segment.kind==='chart'))return markdown
 const source=normalizeSource(markdown)
 const prefixLength=streaming?0:definitionsPrefixLength(segments,source.text)
 const anchors=chartAnchors(segments,source.text,prefixLength)
 if(!anchors||!anchors.length)return markdown
 const eol=markdown.includes('\r\n')?'\r\n':'\n'
 const offsets=source.offsets
 const insertions:{at:number;text:string}[]=[]
 for(const anchor of anchors){
  if(skip?.(anchor.table.rows)===true)continue
  const svg=api.lookupTableChart(anchor.table)
  if(typeof svg!=='string'||!svg)continue
  const at=offsets?offsets[anchor.at]!:anchor.at
  const existing=adjacentSvgFence(markdown,at)
  if(existing!==undefined&&normalizeSvg(existing)===normalizeSvg(svg))continue
  const fence=api.chartFence(svg).replace(/\r?\n/g,eol)
  const lead=at>0&&markdown[at-1]!=='\n'?eol:''
  insertions.push({at,text:lead+fence+eol})
 }
 if(!insertions.length)return markdown
 let output=''
 let last=0
 for(const insertion of insertions){
  output+=markdown.slice(last,insertion.at)+insertion.text
  last=insertion.at
 }
 return output+markdown.slice(last)
}
