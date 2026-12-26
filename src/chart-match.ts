type Row=readonly (readonly {text:string}[])[]

type ParsedTable={
 rows:number
 texts:string[][]
 numbers:(number|undefined)[][]
 numericColumns:number[]
 nonNumericColumns:number[]
}

type ChartShape=
 | {kind:'points';series:number[][];labels:(string|undefined)[]|undefined}
 | {kind:'heatmap';cells:number[][];labels:(string|undefined)[]|undefined}

const NUMBER=/^[$€£]?([+-]?(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)(?:\s*(?:%|[a-zA-Zµμ°][a-zA-Zµμ°\/\s]*))?$/i
const SERIES_KEYS=['bars','values','segments','data']

function parseNumber(text:string){
 const cleaned=text.replace(/\*\*|__|`/g,'').trim()
 const match=cleaned.match(NUMBER)
 if(!match)return
 const value=Number(match[1]!.replace(/,/g,''))
 return Number.isFinite(value)?value:undefined
}

function chartNumber(value:unknown){
 if(typeof value==='number')return Number.isFinite(value)?value:undefined
 if(typeof value==='string')return parseNumber(value)
 return undefined
}

function labelText(value:unknown){
 if(typeof value==='string')return value
 if(typeof value==='number'&&Number.isFinite(value))return String(value)
 return undefined
}

function readLabels(value:unknown){
 if(!Array.isArray(value)||!value.length)return undefined
 const labels:string[]=[]
 for(const item of value){
  const text=labelText(item)
  if(text===undefined)return null
  labels.push(text)
 }
 return labels
}

function valueItem(item:unknown){
 if(Array.isArray(item)||item===null||item===undefined)return
 if(typeof item==='object'){
  const record=item as Record<string,unknown>
  if(!('value'in record))return
  const value=chartNumber(record.value)
  if(value===undefined)return
  const label=labelText(record.label)
  return label===undefined?{value}:{value,label}
 }
 if(typeof item!=='number'&&typeof item!=='string')return
 const value=chartNumber(item)
 return value===undefined?undefined:{value}
}

function valueList(items:unknown[]){
 const values:number[]=[]
 const labels:(string|undefined)[]=[]
 let anyLabel=false
 for(const item of items){
  const parsed=valueItem(item)
  if(!parsed)return
  values.push(parsed.value)
  labels.push(parsed.label)
  if(parsed.label!==undefined)anyLabel=true
 }
 return {values,labels:anyLabel?labels:undefined}
}

function seriesShape(spec:Record<string,unknown>):ChartShape|undefined{
 let list:unknown[]|undefined
 if(Array.isArray(spec.series))list=spec.series
 else for(const key of SERIES_KEYS)if(Array.isArray(spec[key])){list=spec[key];break}
 if(!list?.length)return
 const scalars:{value:number;label?:string}[]=[]
 const seriesList:{values:number[];labels:(string|undefined)[]|undefined}[]=[]
 for(const item of list){
  if(Array.isArray(item)){
   const parsed=valueList(item)
   if(!parsed)return
   seriesList.push(parsed)
   continue
  }
  if(item&&typeof item==='object'&&Array.isArray((item as Record<string,unknown>).values)){
   const parsed=valueList((item as Record<string,unknown>).values as unknown[])
   if(!parsed)return
   seriesList.push(parsed)
   continue
  }
  const scalar=valueItem(item)
  if(!scalar)return
  scalars.push(scalar)
 }
 if(scalars.length&&seriesList.length)return
 const shared=readLabels(spec.labels)
 if(shared===null)return
 if(seriesList.length){
  let labels:(string|undefined)[]|undefined=shared
  if(!labels){
  const fallback=seriesList.find(series=>series.labels)?.labels
  if(fallback&&seriesList.every(series=>series.labels&&series.labels.length===fallback.length&&series.labels.every((label,index)=>label===fallback[index])))labels=fallback
  }
  return {kind:'points',series:seriesList.map(series=>series.values),labels}
 }
 if(!scalars.length)return
 let labels:(string|undefined)[]|undefined=shared
 if(!labels){
  const pointLabels=scalars.map(scalar=>scalar.label)
  if(pointLabels.some(label=>label!==undefined))labels=pointLabels
 }
 return {kind:'points',series:[scalars.map(scalar=>scalar.value)],labels}
}

function scatterShape(spec:Record<string,unknown>):ChartShape|undefined{
 const points=Array.isArray(spec.points)?spec.points:Array.isArray(spec.data)?spec.data:undefined
 if(!points?.length)return
 const xs:number[]=[]
 const ys:number[]=[]
 const labels:(string|undefined)[]=[]
 let anyLabel=false
 for(const point of points){
  let x:number|undefined,y:number|undefined,label:string|undefined
  if(Array.isArray(point)){
   x=chartNumber(point[0])
   y=chartNumber(point[1])
  }else if(point&&typeof point==='object'){
   const record=point as Record<string,unknown>
   x=chartNumber(record.x)
   y=chartNumber(record.y)
   label=labelText(record.label)
  }else return
  if(x===undefined||y===undefined)return
  xs.push(x)
  ys.push(y)
  labels.push(label)
  if(label!==undefined)anyLabel=true
 }
 return {kind:'points',series:[xs,ys],labels:anyLabel?labels:undefined}
}

function heatmapShape(spec:Record<string,unknown>):ChartShape|undefined{
 if(!Array.isArray(spec.cells)||!spec.cells.length)return
 const cells:number[][]=[]
 for(const row of spec.cells){
  if(!Array.isArray(row))return
  const values:number[]=[]
  for(const cell of row){
   const value=chartNumber(cell)
   if(value===undefined)return
   values.push(value)
  }
  cells.push(values)
 }
 const labels=readLabels(spec.labels)
 if(labels===null)return
 return {kind:'heatmap',cells,labels}
}

function chartShape(spec:Record<string,unknown>):ChartShape|undefined{
 let kind=typeof spec.kind==='string'?spec.kind.trim().toLowerCase():''
 if(kind==='bar')kind='bars'
 if(!kind){
  if(Array.isArray(spec.points))kind='scatter'
  else if(Array.isArray(spec.cells))kind='heatmap'
  else if(Array.isArray(spec.segments))kind='donut'
  else if(Array.isArray(spec.bars)||Array.isArray(spec.values)||Array.isArray(spec.series))kind='bars'
 }
 if(kind==='scatter')return scatterShape(spec)
 if(kind==='heatmap')return heatmapShape(spec)
 if(kind==='bars'||kind==='spark'||kind==='line'||kind==='area'||kind==='donut')return seriesShape(spec)
 return
}

function parseTable(rows:Row):ParsedTable|undefined{
 if(!Array.isArray(rows)||!rows.length)return
 let width=0
 for(const row of rows){
  if(!Array.isArray(row))return
  if(row.length>width)width=row.length
 }
 if(!width)return
 const texts=rows.map(row=>Array.from({length:width},(_,column)=>{
  const cell=row[column]
  return cell&&typeof cell.text==='string'?cell.text:''
 }))
 const numbers=texts.map(row=>row.map(parseNumber))
 const numericColumns:number[]=[]
 const nonNumericColumns:number[]=[]
 for(let column=0;column<width;column++){
  let numeric=true
  for(let row=0;row<rows.length;row++)if(numbers[row]![column]===undefined){numeric=false;break}
  if(numeric)numericColumns.push(column)
  else nonNumericColumns.push(column)
 }
 return {rows:rows.length,texts,numbers,numericColumns,nonNumericColumns}
}

function labelsMatch(table:ParsedTable,labelColumn:number,labels:(string|undefined)[]){
 for(let row=0;row<table.rows;row++){
  const expected=labels[row]
  if(expected===undefined)continue
  if(expected.trim().toLowerCase()!==table.texts[row]![labelColumn]!.trim().toLowerCase())return false
  }
 return true
}

function matchPoints(table:ParsedTable,shape:{series:number[][];labels:(string|undefined)[]|undefined}){
 const labels=shape.labels
 const anyLabels=labels?.some(label=>label!==undefined)??false
 if(anyLabels&&labels!.length!==table.rows)return false
 const tryMapping=(labelColumn:number|undefined)=>{
  if(anyLabels&&(labelColumn===undefined||!labelsMatch(table,labelColumn,labels!)))return false
  const dataColumns=table.numericColumns.filter(column=>column!==labelColumn)
  if(dataColumns.length!==shape.series.length)return false
  for(let series=0;series<shape.series.length;series++){
   const values=shape.series[series]!
   if(values.length!==table.rows)return false
   for(let row=0;row<table.rows;row++)if(table.numbers[row]![dataColumns[series]!]!==values[row])return false
  }
  return true
 }
 if(anyLabels){
  for(const column of table.nonNumericColumns)if(tryMapping(column))return true
  for(const column of table.numericColumns)if(tryMapping(column))return true
  return false
 }
 return tryMapping(undefined)
}

function matchHeatmap(table:ParsedTable,shape:{cells:number[][];labels:(string|undefined)[]|undefined}){
 const labels=shape.labels
 const anyLabels=labels?.some(label=>label!==undefined)??false
 if(anyLabels&&labels!.length!==table.rows)return false
 const tryMapping=(labelColumn:number|undefined)=>{
  if(anyLabels&&(labelColumn===undefined||!labelsMatch(table,labelColumn,labels!)))return false
  const dataColumns=table.numericColumns.filter(column=>column!==labelColumn)
  if(!dataColumns.length||shape.cells.length!==table.rows)return false
  for(let row=0;row<shape.cells.length;row++){
   const values=shape.cells[row]!
   if(values.length!==dataColumns.length)return false
   for(let column=0;column<values.length;column++)if(table.numbers[row]![dataColumns[column]!]!==values[column])return false
  }
  return true
 }
 if(anyLabels){
  for(const column of table.nonNumericColumns)if(tryMapping(column))return true
  for(const column of table.numericColumns)if(tryMapping(column))return true
  return false
 }
 return tryMapping(undefined)
}

export function matchesChart(rows:Row,spec:Record<string,unknown>):boolean{
 if(!spec||typeof spec!=='object'||Array.isArray(spec))return false
 const table=parseTable(rows)
 if(!table||!table.numericColumns.length)return false
 const shape=chartShape(spec)
 if(!shape)return false
 if(shape.kind==='heatmap')return matchHeatmap(table,shape)
 return matchPoints(table,shape)
}
