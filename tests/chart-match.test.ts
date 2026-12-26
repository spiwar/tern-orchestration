import {expect,test} from 'bun:test'
import {matchesChart} from '../src/chart-match'

const table=(rows:(string|number)[][])=>rows.map(row=>row.map(text=>({text:String(text)})))
const labels=['Rain','Sun','Night','Snow','Fog','Beach']
const before=[30,42,37,50,21,36]
const after=[45,55,41,61,60,50]
const scenes=table(labels.map((label,index)=>[label,before[index]!,after[index]!]))
const single=table([['Rain','30'],['Sun','42'],['Night','37']])
const matrix=table([[1,2],[3,4],[5,6]])

test('matches ordered multi-series chart labels and columns',()=>{
 expect(matchesChart(scenes,{kind:'bars',labels,series:[{label:'Before (FPS)',values:before},{label:'After (FPS)',values:after}]})).toBe(true)
 expect(matchesChart(scenes,{kind:'line',labels,series:[{values:before},{values:after}]})).toBe(true)
 expect(matchesChart(scenes,{kind:'area',labels,series:[{values:before},{values:after}]})).toBe(true)
})

test('rejects swapped values, series order, row order and row labels',()=>{
 const base={kind:'bars',labels,series:[{values:before},{values:after}]}
 expect(matchesChart(scenes,{...base,series:[{values:before},{values:[55,45,41,61,60,50]}]})).toBe(false)
 expect(matchesChart(scenes,{...base,series:[{values:after},{values:before}]})).toBe(false)
 expect(matchesChart(scenes,{...base,labels:[...labels].reverse()})).toBe(false)
 expect(matchesChart(scenes,{...base,labels:['Rain','Sun','Night','Snow','Fog']})).toBe(false)
 const swapped=table(labels.map((label,index)=>[label,after[index]!,before[index]!]))
 expect(matchesChart(swapped,base)).toBe(false)
 const reordered=table(labels.map((label,index)=>[label,index===0?before[1]:index===1?before[0]:before[index],after[index]]))
 expect(matchesChart(reordered,base)).toBe(false)
})

test('matches scalar and single-series shapes including object values and aliases',()=>{
 const rows=table([['Rain','30'],['Sun','42'],['Night','37']])
 const names=['Rain','Sun','Night'],values=[30,42,37]
 expect(matchesChart(rows,{kind:'bars',labels:names,series:values})).toBe(true)
 expect(matchesChart(rows,{kind:'spark',labels:names,series:values.map((value,index)=>({value,label:names[index]}))})).toBe(true)
 expect(matchesChart(rows,{kind:'line',labels:names,series:[{values}]})).toBe(true)
 expect(matchesChart(rows,{labels:names,values:values.map((value,index)=>({value,label:names[index]}))})).toBe(true)
 expect(matchesChart(rows,{kind:'donut',labels:names,segments:values})).toBe(true)
 expect(matchesChart(rows,{kind:'bars',series:values})).toBe(true)
 expect(matchesChart(rows,{kind:'bars',series:[...values].reverse()})).toBe(false)
 expect(matchesChart(rows,{kind:'bars',labels:['Rain','Sun','Fog'],series:values})).toBe(false)
})

test('matches object labels and rejects mismatched object labels',()=>{
 const rows=table([['Rain','30'],['Sun','42'],['Night','37']])
 const series=[{label:'Rain',value:30},{label:'Sun',value:42},{label:'Night',value:37}]
 expect(matchesChart(rows,{kind:'donut',series})).toBe(true)
 expect(matchesChart(rows,{kind:'donut',series:[{label:'Rain',value:30},{label:'Sun',value:42},{label:'Snow',value:37}]})).toBe(false)
})

test('requires chart labels to match a table label column including numeric labels',()=>{
 const years=table([[2024,10,20],[2025,30,40]])
 expect(matchesChart(years,{kind:'line',labels:[2024,2025],series:[{values:[10,30]},{values:[20,40]}]})).toBe(true)
 expect(matchesChart(years,{kind:'line',labels:['2024','2025'],series:[{values:[10,30]},{values:[20,40]}]})).toBe(true)
 expect(matchesChart(years,{kind:'line',labels:[2025,2024],series:[{values:[10,30]},{values:[20,40]}]})).toBe(false)
 const labelled=table([['Rain',10,20],['Sun',30,40]])
 expect(matchesChart(labelled,{kind:'line',labels:['2024','2025'],series:[{values:[10,30]},{values:[20,40]}]})).toBe(false)
})

test('matches all-numeric tables and rejects mismatched label-free series',()=>{
 expect(matchesChart(matrix,{kind:'line',series:[{values:[1,3,5]},{values:[2,4,6]}]})).toBe(true)
 expect(matchesChart(matrix,{kind:'line',series:[{values:[1,3,5]},{values:[6,4,2]}]})).toBe(false)
 expect(matchesChart(matrix,{kind:'bars',series:[1,3,5]})).toBe(false)
})

test('matches scatter points in order with optional labels and data alias',()=>{
 const rows=table([['A',1,2],['B',3,4]])
 const points=[{label:'A',x:1,y:2},{label:'B',x:3,y:4}]
 expect(matchesChart(rows,{kind:'scatter',points})).toBe(true)
 expect(matchesChart(rows,{points})).toBe(true)
 expect(matchesChart(rows,{kind:'scatter',points:[[1,2],[3,4]]})).toBe(true)
 expect(matchesChart(rows,{kind:'scatter',points:[{x:1,y:2},{x:3,y:4}]})).toBe(true)
 expect(matchesChart(rows,{kind:'scatter',data:points})).toBe(true)
 expect(matchesChart(rows,{kind:'scatter',points:[{label:'A',x:1,y:2},{label:'B',x:4,y:3}]})).toBe(false)
 expect(matchesChart(rows,{kind:'scatter',points:[{label:'B',x:1,y:2},{label:'A',x:3,y:4}]})).toBe(false)
})

test('requires partial scatter labels to agree where present',()=>{
 const rows=table([['A',1,2],['B',3,4]])
 expect(matchesChart(rows,{kind:'scatter',points:[{label:'A',x:1,y:2},{x:3,y:4}]})).toBe(true)
 expect(matchesChart(rows,{kind:'scatter',points:[{label:'C',x:1,y:2},{x:3,y:4}]})).toBe(false)
 const unlabelled=table([[1,2],[3,4]])
 expect(matchesChart(unlabelled,{kind:'scatter',points:[{label:'A',x:1,y:2},{label:'B',x:3,y:4}]})).toBe(false)
})

test('matches heatmap matrices in row-major order with exact shape and labels',()=>{
 const rows=table([['R1',0.1,0.2,0.3],['R2',0.4,0.5,0.6]])
 expect(matchesChart(rows,{kind:'heatmap',cells:[[0.1,0.2,0.3],[0.4,0.5,0.6]]})).toBe(true)
 expect(matchesChart(rows,{cells:[[0.1,0.2,0.3],[0.4,0.5,0.6]]})).toBe(true)
 expect(matchesChart(rows,{kind:'heatmap',labels:['R1','R2'],cells:[[0.1,0.2,0.3],[0.4,0.5,0.6]]})).toBe(true)
 expect(matchesChart(rows,{kind:'heatmap',labels:['R2','R1'],cells:[[0.1,0.2,0.3],[0.4,0.5,0.6]]})).toBe(false)
 expect(matchesChart(rows,{kind:'heatmap',cells:[[0.1,0.2,0.3],[0.4,0.6,0.5]]})).toBe(false)
 expect(matchesChart(rows,{kind:'heatmap',cells:[[0.1,0.4],[0.2,0.5],[0.3,0.6]]})).toBe(false)
 expect(matchesChart(rows,{kind:'heatmap',cells:[0.1,0.2,0.3]})).toBe(false)
})

test('parses formatted table cells exactly without numeric tolerance',()=>{
 const rows=table([['Rain','**30**','$1,234.50'],['Sun','`42`','45%'],['Night','37 FPS','60']])
 expect(matchesChart(rows,{kind:'bars',labels:['rain ','SUN','Night'],series:[{values:[30,42,37]},{values:[1234.5,45,60]}]})).toBe(true)
 expect(matchesChart(rows,{kind:'bars',series:[{values:[30,42,37]},{values:[1234.5001,45,60]}]})).toBe(false)
})

test('requires matching series counts and lengths',()=>{
 expect(matchesChart(single,{kind:'bars',series:[{values:[30,42,37]},{values:[1,2,3]}]})).toBe(false)
 expect(matchesChart(single,{kind:'bars',series:[{values:[30,42]}]})).toBe(false)
 expect(matchesChart(single,{kind:'bars',labels:['Rain','Sun'],series:[30,42]})).toBe(false)
})

test('does not suppress invalid, empty or unsupported charts',()=>{
 expect(matchesChart([],{kind:'bars',series:[]})).toBe(false)
 expect(matchesChart(table([['Rain','30'],['Sun','42']]),{kind:'bars'})).toBe(false)
 expect(matchesChart(table([['Rain','30'],['Sun','42']]),{kind:'pie',series:[30,42]})).toBe(false)
 expect(matchesChart(table([['Rain','30'],['Sun','42']]),{kind:'bars',labels:['Rain','Sun'],series:[30,'nope']})).toBe(false)
 expect(matchesChart(table([['Rain','N/A'],['Sun','42']]),{kind:'bars',series:[42]})).toBe(false)
 expect(matchesChart(table([['Rain','30'],['Sun','42']]),null as unknown as Record<string,unknown>)).toBe(false)
})

test('matches large tables and long series without a cap',()=>{
 const count=1000
 const rows=table(Array.from({length:count},(_,index)=>[`Row ${index}`,index,index*2]))
 const names=Array.from({length:count},(_,index)=>`Row ${index}`)
 const first=Array.from({length:count},(_,index)=>index)
 const second=Array.from({length:count},(_,index)=>index*2)
 expect(matchesChart(rows,{kind:'line',labels:names,series:[{values:first},{values:second}]})).toBe(true)
})
