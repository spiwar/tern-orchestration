import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'
import {compactWake} from '../src/preamble'
import {TspProxy,apc} from '../src/tsp-proxy'
import type {TrayWorkerSnapshot,WorkerPin,WorkerRecord} from '../src/types'
import {openWindowStream,settledWorker} from './helpers/settled-worker'

type WireNode={id:string;p?:{text?:string};c?:WireNode[]}
type WireOp=[string,...unknown[]]
function frameOps(frame:string|Uint8Array){
 const parsed=JSON.parse(Buffer.from(frame).toString().slice(8,-2)) as {ops:WireOp[]}
 return parsed.ops
}

let broker:Broker|undefined,dataDir:string|undefined
afterEach(async()=>{
 try{await broker?.stop()}finally{if(dataDir)rmSync(dataDir,{recursive:true,force:true});broker=undefined;dataDir=undefined}
})

async function setup(){
 dataDir=mkdtempSync(join(tmpdir(),'orch-visual-receipts-'))
 broker=new Broker({dataDir,quietGraceMs:5,runtimeFactory:()=>({async start(){},async stop(){}})})
 return broker.start()
}
async function restart(){
 await broker?.stop()
 broker=new Broker({dataDir:dataDir!,quietGraceMs:5,runtimeFactory:()=>({async start(){},async stop(){}})})
 return broker.start()
}

const visualMarker='\n[tern-orch-visual] '
function visualMeta(text:string):unknown{
 const at=text.lastIndexOf(visualMarker)
 return at<0?undefined:JSON.parse(text.slice(at+visualMarker.length))
}
function widget(b:Broker,worker:WorkerRecord,dispatchId:string,id:string,title:string,summary?:string){
 b.store.saveWidget({
  id,pane:worker.pane,windowKey:worker.windowKey,kind:'chart',title,summary,placement:'side',
  spec:{kind:'bars',series:[1],secret:'DO-NOT-LEAK'},createdAt:Date.now(),workerId:worker.id,dispatchId,
 })
}
function pin(worker:WorkerRecord,dispatchId:string,id:string,target:WorkerPin['target']):WorkerPin{
 return{id,workerId:worker.id,dispatchId,workerName:worker.name,target,quote:'quote',badge:'badge',note:'note',tone:'warning',look:'underline'}
}

test('report_done appends per-dispatch widget and parent annotation metadata to the single wake and read_worker',async()=>{
 const b=await setup()
 const first=await b.delegate({task:'Build visual',pane:'p',window_key:'win'})
 const worker=b.store.worker(first.worker_id)!
 widget(b,worker,first.dispatch_id,'a_first','Trend "Q1"','Up\nand right')
 widget(b,worker,first.dispatch_id,'a_second','Summaryless')
 b.store.saveWorkerPins([
  pin(worker,first.dispatch_id,first.worker_id+':coordinator:one','coordinator'),
  pin(worker,first.dispatch_id,first.worker_id+':coordinator:two','coordinator'),
  pin(worker,first.dispatch_id,first.worker_id+':self:three','self'),
  pin(worker,'d_other',first.worker_id+':coordinator:other','coordinator'),
 ])
 b.reportDone(first.worker_id,first.dispatch_id,{outcome:'done',subject:'Visual',summary:'Reviewed visuals.'})

 const wakes=b.store.pendingWakesForWorker(first.worker_id)
 expect(wakes).toHaveLength(1)
 const summary=compactWake({workerId:first.worker_id,outcome:'done',subject:'Visual',summary:'Reviewed visuals.',dispatchId:first.dispatch_id})
 expect(wakes[0].text).toContain(summary)
 expect(visualMeta(wakes[0].text)).toEqual({
  widgets:[
   {id:'a_first',title:'Trend "Q1"',summary:'Up\nand right'},
   {id:'a_second',title:'Summaryless'},
  ],
  annotations:2,
 })
 expect(wakes[0].text).not.toContain('DO-NOT-LEAK')
 expect(wakes[0].text.split('\n').filter(line=>line.startsWith('[tern-orch-visual] '))).toHaveLength(1)

 expect(b.readWorker(first.worker_id)).toMatchObject({
  widgets:[
   {id:'a_first',title:'Trend "Q1"',summary:'Up\nand right'},
   {id:'a_second',title:'Summaryless'},
  ],
  annotations:2,
 })

 const follow=await b.sendToWorker(first.worker_id,'Follow up')
 if(follow.delivery!=='started')throw new Error('Expected follow-up to start')
 b.reportDone(first.worker_id,follow.dispatch_id,{outcome:'done',subject:'Follow-up',summary:'No visuals.'})
 const nextWake=b.store.pendingWakesForWorker(first.worker_id).at(-1)!
 expect(nextWake.text).not.toContain('[tern-orch-visual]')
 expect(visualMeta(nextWake.text)).toBeUndefined()
 expect(b.readWorker(first.worker_id)).toMatchObject({widgets:[],annotations:0})
})

test('fallback completion and native omp wake carry metadata, and read_worker keeps it after restart',async()=>{
 const b=await setup()
 const binding=b.attachCoordinator({pane:'omp-pane',windowKey:'win',connection:'conn-1',provider:'omp',sessionId:'session'})
 const response=await b.fetch(new Request(`${b.url}/omp/stream?${new URLSearchParams({pane:binding.pane,windowKey:binding.windowKey})}`,{
  headers:{authorization:`Bearer ${b.token}`,'x-tern-pane':binding.pane,'x-tern-connection':binding.connection,'x-tern-generation':String(binding.generation)},
 }))
 const reader=response.body!.pipeThrough(new TextDecoderStream()).getReader()
 let buffer=''
 const nextEvent=async():Promise<{type:string;wake?:{text:string}}>=>{
  for(;;){
   const newline=buffer.indexOf('\n')
   if(newline>=0){
    const line=buffer.slice(0,newline)
    buffer=buffer.slice(newline+1)
    if(line)return JSON.parse(line) as {type:string;wake?:{text:string}}
    continue
   }
   const {done,value}=await reader.read()
   if(done)throw new Error('omp stream ended')
   buffer+=value
  }
 }
 expect((await nextEvent()).type).toBe('snapshot')

 const first=await b.delegate({task:'Fallback visual',pane:binding.pane,window_key:binding.windowKey},binding)
 const worker=b.store.worker(first.worker_id)!
 widget(b,worker,first.dispatch_id,'a_fallback','Fallback chart','Last known state')
 b.store.saveWorkerPins([pin(worker,first.dispatch_id,first.worker_id+':coordinator:one','coordinator')])
 const output='Working through details. '+'detail '.repeat(100)+'\nFinal conclusion.'
 b.promptDone(worker,b.store.dispatch(first.dispatch_id)!,output)
 await settledWorker(b,first.dispatch_id)
 let event=await nextEvent()
 while(event.type!=='wake_coordinator')event=await nextEvent()
 const wake=event.wake!
 expect(wake.text).toStartWith(`Worker ${first.worker_id} finished dispatch ${first.dispatch_id} without report_done. `)
 expect(wake.text).toContain('Final conclusion.')
 expect(visualMeta(wake.text)).toEqual({
  widgets:[{id:'a_fallback',title:'Fallback chart',summary:'Last known state'}],
  annotations:1,
 })
 expect(b.store.pendingWakesForCoordinator(binding.id)).toHaveLength(1)
 await reader.cancel()

 const reopened=await restart()
 expect(reopened.readWorker(first.worker_id)).toMatchObject({
  widgets:[{id:'a_fallback',title:'Fallback chart',summary:'Last known state'}],
  annotations:1,
 })
})

test('legacy window fallback wake still carries metadata without a coordinator',async()=>{
 const b=await setup()
 const stream=await openWindowStream(b,'legacy-win')
 const receipt=await b.delegate({task:'Window fallback',pane:'legacy-pane',window_key:'legacy-win'})
 const worker=b.store.worker(receipt.worker_id)!
 widget(b,worker,receipt.dispatch_id,'a_window','Window chart')
 b.promptDone(worker,b.store.dispatch(receipt.dispatch_id)!,'Final window conclusion.')
 await settledWorker(b,receipt.dispatch_id)
 const events=await stream.drain() as {type:string;wake?:{text:string}}[]
 const wake=events.find(event=>event.type==='wake_coordinator')
 expect(wake?.wake?.text).toContain('Final window conclusion.')
 expect(visualMeta(wake!.wake!.text)).toEqual({widgets:[{id:'a_window',title:'Window chart'}],annotations:0})
})

const loneSurrogate=/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
type SummaryPage={widgets:{id:string;title:string;summary?:string}[];annotations:number;widgets_total:number;next_offset:number;has_more:boolean;has_more_output?:boolean}
function isSummaryPage(value:unknown):value is SummaryPage{
 if(!value||typeof value!=='object')return false
 if(!('widgets' in value)||!Array.isArray(value.widgets))return false
 if(!('annotations' in value)||typeof value.annotations!=='number')return false
 if(!('widgets_total' in value)||typeof value.widgets_total!=='number')return false
 if(!('next_offset' in value)||typeof value.next_offset!=='number')return false
 return 'has_more' in value&&typeof value.has_more==='boolean'
}
function summaryPage(b:Broker,workerId:string,offset=0){
 const page=b.readWorker(workerId,offset,'summary',false)
 if(!isSummaryPage(page))throw new Error('Expected a summary page')
 return page
}

test('queued follow-ups carry suppressed widget references and parent annotations into the next completion and read summary',async()=>{
 const b=await setup()
 const first=await b.delegate({task:'Build visuals',pane:'p',window_key:'win'})
 const worker=b.store.worker(first.worker_id)!
 const firstWidgets=[
  {id:'a_first',title:'First chart',summary:'First summary'},
  {id:'a_second',title:'Second chart'},
 ]
 widget(b,worker,first.dispatch_id,'a_first','First chart','First summary')
 widget(b,worker,first.dispatch_id,'a_second','Second chart')
 b.store.saveWorkerPins([pin(worker,first.dispatch_id,first.worker_id+':coordinator:one','coordinator')])
 expect(await b.sendToWorker(first.worker_id,'Queued follow-up','queue')).toMatchObject({delivery:'queued'})
 expect(b.reportDone(first.worker_id,first.dispatch_id,{outcome:'done',subject:'First',summary:'First done.'})).toEqual({ok:true,dispatch_id:first.dispatch_id})
 expect(b.store.pendingWakesForWorker(first.worker_id)).toHaveLength(0)
 let follow=b.store.latestDispatchFor(first.worker_id)!
 for(let i=0;i<20&&follow.id===first.dispatch_id;i++){
  await Promise.resolve()
  follow=b.store.latestDispatchFor(first.worker_id)!
 }
 expect(follow.id).not.toBe(first.dispatch_id)
 expect(b.readWorker(first.worker_id,0,'summary',false)).toMatchObject({widgets:firstWidgets,annotations:1,widgets_total:2,next_offset:2,has_more:false})
 widget(b,worker,follow.id,'a_third','Follow chart','Follow summary')
 b.store.saveWorkerPins([pin(worker,follow.id,follow.id+':coordinator:two','coordinator')])
 b.reportDone(first.worker_id,follow.id,{outcome:'done',subject:'Follow',summary:'Follow done.'})
 const wake=b.store.pendingWakesForWorker(first.worker_id).at(-1)!
 const allWidgets=[...firstWidgets,{id:'a_third',title:'Follow chart',summary:'Follow summary'}]
 expect(visualMeta(wake.text)).toEqual({widgets:allWidgets,annotations:2})
 const finalSummary={widgets:allWidgets,annotations:2,widgets_total:3,next_offset:3,has_more:false}
 expect(b.readWorker(first.worker_id,0,'summary',false)).toMatchObject(finalSummary)

 const reopened=await restart()
 expect(reopened.readWorker(first.worker_id,0,'summary',false)).toMatchObject(finalSummary)

 const unrelated=await reopened.sendToWorker(first.worker_id,'Unrelated follow-up')
 if(unrelated.delivery!=='started')throw new Error('Expected unrelated follow-up to start')
 reopened.reportDone(first.worker_id,unrelated.dispatch_id,{outcome:'done',subject:'Other',summary:'Other done.'})
 const unrelatedWake=reopened.store.pendingWakesForWorker(first.worker_id).at(-1)!
 expect(visualMeta(unrelatedWake.text)).toBeUndefined()
 expect(reopened.readWorker(first.worker_id,0,'summary',false)).toMatchObject({
  widgets:[],annotations:0,widgets_total:0,next_offset:0,has_more:false,
 })
})

test('visual metadata overflow exposes a wake pointer and paginates non-ASCII widget references within budget',async()=>{
 const b=await setup()
 const first=await b.delegate({task:'Many visuals',pane:'p',window_key:'win'})
 const worker=b.store.worker(first.worker_id)!
 const ids=['a_long_0','a_long_1','a_huge','a_long_2','a_long_3','a_long_4','a_long_5','a_long_6']
 const hugeTitle='图'.repeat(200),hugeSummary='摘'.repeat(420)+'🧪'.repeat(40)
 for(const [i,id] of ids.entries()){
  const huge=id==='a_huge'
  widget(b,worker,first.dispatch_id,id,
   huge?hugeTitle:`图表${i} 📊 ${'趋势标题'.repeat(12)}`,
   huge?hugeSummary:`摘要🧪 "quoted" \\ ${'关键数据说明'.repeat(20)}\nline`)
 }
 b.output(worker.id,first.dispatch_id,'message','x'.repeat(9000))
 b.reportDone(first.worker_id,first.dispatch_id,{outcome:'done',subject:'Visuals',summary:'All visuals ready.'})
 const wake=b.store.pendingWakesForWorker(first.worker_id).at(-1)!
 const meta=visualMeta(wake.text) as {widgets:{id:string;title:string;summary?:string}[];annotations:number;widgets_total:number;next_offset:number;has_more:boolean}
 expect(meta.annotations).toBe(0)
 expect(meta.widgets_total).toBe(ids.length)
 expect(meta.widgets.length).toBeLessThan(ids.length)
 expect(meta.next_offset).toBeGreaterThan(0)
 expect(meta.has_more).toBe(true)
 expect(Buffer.byteLength(JSON.stringify(meta))).toBeLessThanOrEqual(2000)
 const firstRead=summaryPage(b,worker.id)
 expect(meta.widgets).toEqual(firstRead.widgets)

 const collected:{id:string;title:string;summary?:string}[]=[]
 let offset=0,pages=0,terminalOffset=0
 for(let guard=0;guard<ids.length+2;guard++){
  const page=summaryPage(b,worker.id,offset)
  expect(page.has_more_output).toBe(true)
  expect(page.widgets_total).toBe(ids.length)
  expect(page.annotations).toBe(0)
  expect(page.widgets.length).toBeGreaterThan(0)
  pages++
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(6500)
  expect(Buffer.byteLength(JSON.stringify({
   widgets:page.widgets,annotations:page.annotations,widgets_total:page.widgets_total,next_offset:page.next_offset,has_more:page.has_more,
  }))).toBeLessThanOrEqual(2000)
  for(const ref of page.widgets){
   expect(loneSurrogate.test(ref.title)).toBe(false)
   if(ref.summary)expect(loneSurrogate.test(ref.summary)).toBe(false)
  }
  collected.push(...page.widgets)
  if(!page.has_more){terminalOffset=page.next_offset;break}
  expect(page.next_offset).toBeGreaterThan(offset)
  offset=page.next_offset
 }
 expect(pages).toBeGreaterThan(1)
 expect(collected.map(ref=>ref.id)).toEqual(ids)
 expect(terminalOffset).toBe(ids.length)
 expect(b.readWorker(worker.id,terminalOffset,'summary',false)).toMatchObject({
  widgets:[],next_offset:ids.length,has_more:false,has_more_output:true,
 })
 const huge=collected.find(ref=>ref.id==='a_huge')!
 expect(huge.title).toBe(hugeTitle)
 expect(huge.summary).toBeDefined()
 expect(huge.summary!.length).toBeLessThan(hugeSummary.length)
 expect(hugeSummary.startsWith(huge.summary!)).toBe(true)
})

test('coordinator receipt strips metadata from the body and displays widgets and parent annotations',()=>{
 const workerId='w_0123456789abcdef'
 const snapshot:TrayWorkerSnapshot={id:workerId,name:'VisualWorker',agent:'codex',status:'done',elapsedMs:1200,toolCount:2,task:'task',filesModified:[],events:[],summary:'Reviewed visuals.'}
 const proxy=new TspProxy({workers:()=>[snapshot],action(){}},()=>{},undefined,undefined,undefined)
 const text=compactWake({workerId,outcome:'done',subject:'Visual',summary:'Reviewed visuals.',dispatchId:'d_1'})+visualMarker+JSON.stringify({
  widgets:[{id:'a_1',title:'Trend',summary:'Up and right'},{id:'a_2',title:'Stats'}],
  annotations:2,
 })
 const composerMount=['add','dock.composer','dock',null,{id:'dock.composer',c:[{id:'dock.composer.line'},{id:'dock.composer.bar'}]}]
 const prompt=['add','wake','main',null,{
  id:'wake',k:'card',p:{role:'omp.user'},c:[
   {id:'wake.tools',k:'row',p:{role:'omp.user.tools'},c:[{id:'wake.dot',k:'text',p:{text:'·'}}]},
   {id:'wake.bubble',k:'card',c:[{id:'wake.text',k:'md',p:{text}}]},
  ],
 }]
 const ops=frameOps(proxy.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[composerMount,prompt]}))))
 const receipt=ops.find(op=>op[0]==='add'&&op[1]==='orch.receipt.wake.0')![4] as WireNode
 const detail=receipt.c!.find(node=>node.id==='orch.receipt.wake.0.detail')!
 expect(detail.c!.find(node=>node.id==='orch.receipt.wake.0.body')!.p!.text).toBe('Reviewed visuals.')
 expect(detail.c!.find(node=>node.id==='orch.receipt.wake.0.visuals')!.p!.text).toBe('Trend — Up and right\nStats\n2 parent annotations')

 const receiptDetail=(sf:number,id:string,text:string)=>{
  const ops=frameOps(proxy.output(Buffer.from(apc('f',{sf:'acp',s:sf,ops:[
   ['add',id,'main',null,{id,k:'card',p:{role:'omp.user'},c:[
    {id:id+'.tools',k:'row',p:{role:'omp.user.tools'},c:[{id:id+'.dot',k:'text',p:{text:'·'}}]},
    {id:id+'.text',k:'md',p:{text}},
   ]}],
  ]}))))
  const card=ops.find(op=>op[0]==='add'&&op[1]==='orch.receipt.'+id+'.0')![4] as WireNode
  return card.c!.find(item=>item.id==='orch.receipt.'+id+'.0.detail')!
 }
 const malformed=compactWake({workerId,outcome:'done',subject:'Visual',summary:'Reviewed visuals.',dispatchId:'d_2'})+'\n[tern-orch-visual] {broken'
 const secondDetail=receiptDetail(2,'wake2',malformed)
 expect(secondDetail.c!.some(item=>item.id==='orch.receipt.wake2.0.visuals')).toBe(false)
 expect(secondDetail.c!.find(item=>item.id==='orch.receipt.wake2.0.body')!.p!.text).toContain('Reviewed visuals.')

 const overflow=compactWake({workerId,outcome:'done',subject:'Visual',summary:'Reviewed visuals.',dispatchId:'d_3'})+visualMarker+JSON.stringify({
  widgets:[{id:'a_1',title:'Trend'}],
  annotations:0,widgets_total:5,next_offset:1,has_more:true,
 })
 const thirdDetail=receiptDetail(3,'wake3',overflow)
 expect(thirdDetail.c!.find(item=>item.id==='orch.receipt.wake3.0.visuals')!.p!.text).toBe(
  'Trend\n4 more widgets — read_worker("w_0123456789abcdef", view="summary", offset=1)',
 )
})
