import {test,expect} from 'bun:test'
import {TspProxy,apc,type TspEvents} from '../src/tsp-proxy'
import {resolveWorkerPins,unmatchedWorkerPinNodes,type ResolvedWorkerPin} from '../src/worker-pins'
import type {TrayWorkerSnapshot,WorkerView,WorkerPin} from '../src/types'
import type {ViewNode} from '../src/fleet-chrome'

const pin=(over:Partial<WorkerPin>={}):WorkerPin=>({
 id:'pin_w1_1',quote:'alpha',badge:'Review',note:'Check this',tone:'warning',look:'underline',
 workerId:'w1',dispatchId:'d1',target:'self',workerName:'Worker 1',...over,
})
const snapshot=(id:string,status:TrayWorkerSnapshot['status']='running'):TrayWorkerSnapshot=>({
 id,name:id,agent:'codex',status,elapsedMs:1,toolCount:0,task:'task',filesModified:[],events:[],
})
const workerView=(id:string,annotations:WorkerPin[]=[]):WorkerView=>({
 worker:{...snapshot(id),windowKey:'window',pane:'pane',cwd:'.',mode:'read-only',dismissed:false,createdAt:1,updatedAt:2},
 dispatches:[{id:'d1',workerId:id,task:'Task',status:'running',createdAt:1,reported:false}],
 tools:[],transcript:[{id:1,workerId:id,dispatchId:'d1',kind:'message',text:`Reply alpha from ${id}`,createdAt:2}],
 annotations,
})
const composerMount=['add','dock.composer','dock',null,{id:'dock.composer',c:[{id:'dock.composer.line'},{id:'dock.composer.bar'}]}]
type FrameOp=[string,string,unknown?,unknown?,ViewNode?]
type PinCall=[workerId:string,dispatchId:string,surface:string,pins:ResolvedWorkerPin[],closed?:boolean]
const frameOps=(frame:string|Uint8Array)=>JSON.parse(Buffer.from(frame).toString().slice(8,-2)).ops as FrameOp[]
const acpOps=(proxy:TspProxy,s:number,ops:unknown[])=>frameOps(proxy.output(Buffer.from(apc('f',{sf:'acp',s,ops}))))
function makeProxy(over:Partial<TspEvents>={},onFrame=(_frame:string)=>{}){
 const sent:PinCall[]=[]
 const p=new TspProxy({
  workers:()=>[snapshot('w1')],
  workerView:async id=>workerView(id,[pin()]),
  action(){},
  ...over,
  workerPins:(workerId,dispatchId,surface,pins,closed)=>{
   sent.push([workerId,dispatchId,surface,pins,closed])
   over.workerPins?.(workerId,dispatchId,surface,pins,closed)
  },
 } as TspEvents,onFrame)
 return {p,sent}
}

test('resolves worker pin quotes against decorated display nodes with UTF-8 byte ranges',()=>{
 const blocks:ViewNode[]=[
  {id:'orch.chat.w1.status',k:'col',p:{role:'omp.status-block'},c:[{id:'orch.chat.w1.name',k:'text',p:{text:'alpha status'}}]},
  {id:'orch.chat.w1.d',k:'col',c:[
   {id:'old',k:'md',p:{text:'alpha beta'}},
   {id:'new',k:'code',p:{text:'héllo alpha'}},
  ]},
 ]
 const {resolved,unmatched}=resolveWorkerPins(blocks,[pin()],'screen-1')
 expect(unmatched).toEqual([])
 expect(resolved).toEqual([{
  id:'pin_w1_1',badge:'Review',note:'Check this',title:'Check this',tone:'warning',look:'underline',surface:'screen-1',
  ranges:[{node:'new',from:Buffer.byteLength('héllo '),to:Buffer.byteLength('héllo alpha'),of:'drawn'}],
 }])
 const hidden=resolveWorkerPins(blocks,[pin({id:'pin_hidden',quote:'status'})],'screen-1')
 expect(hidden).toEqual({resolved:[],unmatched:[expect.objectContaining({id:'pin_hidden'})]})
})

test('matches markdown sources across CRLF and ignores coordinator-targeted pins',()=>{
 const blocks:ViewNode[]=[{id:'md1',k:'md',p:{text:'one\r\ntwo'}}]
 const {resolved,unmatched}=resolveWorkerPins(blocks,[
  pin({id:'pin_crlf',quote:'one\ntwo'}),
  pin({id:'pin_parent',quote:'one',target:'coordinator'}),
 ],'surface-2')
 expect(unmatched).toEqual([])
 expect(resolved).toEqual([{
  id:'pin_crlf',badge:'Review',note:'Check this',title:'Check this',tone:'warning',look:'underline',surface:'surface-2',
  ranges:[{node:'md1',from:0,to:8,of:'source'}],
 }])
})

test('unmatched worker pins render as display-only cards with stable unique ids',()=>{
 const nodes=unmatchedWorkerPinNodes('w1',[pin({id:'pin_missing',quote:'missing quote',note:'Still useful'})])
 expect(nodes).toHaveLength(1)
 const root=nodes[0]
 expect(root.id).toBe('orch.pins.w1')
 const card=root.c![0]
 expect(card.id).toBe('orch.pins.w1.pin_missing')
 expect(card.p?.role).toBe('orch.worker-pin')
 expect(JSON.stringify(card)).toContain('missing quote')
 expect(JSON.stringify(card)).toContain('Still useful')
 expect(JSON.stringify(card)).not.toContain('actions')
})

test('worker screen sync sends native surface ranges and clears on worker switch and exit',async()=>{
 const {p,sent}=makeProxy({
  workers:()=>[snapshot('w1'),snapshot('w2')],
  workerView:async id=>workerView(id,[pin({id:`pin_${id}`,workerId:id,dispatchId:'d1',quote:'alpha'})]),
 })
 p.input(Buffer.from(apc('r',{r:'hello',features:['inline','tray','dock'],credits:2})))
 acpOps(p,1,[composerMount])
 await p.openWorkerChat('w1')
 expect(sent).toHaveLength(1)
 const [workerId,dispatchId,surface,pins]=sent[0]
 expect([workerId,dispatchId,pins[0].id,pins[0].surface]).toEqual(['w1','d1','pin_w1',surface])
 expect(surface).toStartWith('orch.worker.screen.')
 expect(pins[0].ranges).toEqual([{node:'orch.chat.w1.d1.entry.1.text',from:6,to:11,of:'source'}])
 await p.openWorkerChat('w2')
 expect(sent[1]).toEqual(['w1','d1',surface,[],undefined])
 expect(sent).toHaveLength(3)
 const second=sent[2]
 expect(second[0]).toBe('w2')
 expect(second[2]).toStartWith('orch.worker.screen.')
 expect(second[2]).not.toBe(surface)
 expect(second[3][0].ranges[0].node).toContain('orch.chat.w2')
 p.exitWorkerChat()
 expect(sent.at(-1)).toEqual([second[0],second[1],second[2],[],true])
 p.exitWorkerChat()
 expect(sent).toHaveLength(4)
})

test('inline worker chat syncs pins onto the coordinator surface and clears on exit',async()=>{
 const {p,sent}=makeProxy()
 p.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[['add','main','acp',null,{id:'main',k:'col',c:[]}],composerMount]})))
 await p.openWorkerChat('w1')
 expect(sent).toHaveLength(1)
 expect(sent[0].slice(0,3)).toEqual(['w1','d1','acp'])
 expect(sent[0][3][0].ranges[0].node).toBe('orch.chat.w1.d1.entry.1.text')
 p.exitWorkerChat()
 expect(sent.at(-1)).toEqual(['w1','d1','acp',[],true])
 p.exitWorkerChat()
 expect(sent).toHaveLength(2)
})

test('zero-pin worker chat exit sends one closed clear after coordinator restore',async()=>{
 const order:string[]=[]
 const {p,sent}=makeProxy({
  workerView:async id=>workerView(id,[]),
  workerPins:(_,_dispatch,_surface,_pins,closed)=>{if(closed)order.push('closed')},
 },frame=>{if(frame.startsWith('\x1b_tsp;f;'))order.push('write')})
 p.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[['add','main','acp',null,{id:'main',k:'col',c:[]}],composerMount]})))
 await p.openWorkerChat('w1')
 expect(sent).toHaveLength(1)
 expect(sent[0][3]).toEqual([])
 expect(sent[0][4]).toBeUndefined()
 order.length=0
 p.exitWorkerChat()
 expect(order).toEqual(['write','closed'])
 expect(sent).toHaveLength(2)
 expect(sent[1]).toEqual(['w1','d1','acp',[],true])
 p.exitWorkerChat()
 expect(sent).toHaveLength(2)
 expect(order).toEqual(['write','closed'])
})

test('read-only viewers emit no worker pin events including closed clears',async()=>{
 const {p,sent}=makeProxy({readOnly:()=>true})
 p.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[['add','main','acp',null,{id:'main',k:'col',c:[]}],composerMount]})))
 await p.openWorkerChat('w1')
 p.exitWorkerChat()
 expect(sent).toEqual([])
})

test('unmatched worker pins remain visible as display-only cards after native sync',async()=>{
 const frames:string[]=[]
 const {p,sent}=makeProxy({workerView:async id=>workerView(id,[pin({id:'pin_missing',quote:'missing quote',note:'Still useful'})])},frame=>frames.push(frame))
 p.input(Buffer.from(apc('r',{r:'hello',features:['inline','tray','dock'],credits:2})))
 acpOps(p,1,[composerMount])
 await p.openWorkerChat('w1')
 expect(sent).toEqual([['w1','d1',expect.stringMatching(/^orch\.worker\.screen\./),[],undefined]])
 const added=frames.flatMap(frame=>{
  try{return frame.startsWith('\x1b_tsp;f;')?frameOps(frame):[]}catch{return[]}
 }).find(([op,id])=>op==='add'&&id==='orch.pins.w1')
 expect(added).toBeDefined()
 const card=added![4]?.c?.find(child=>child.id==='orch.pins.w1.pin_missing')
 expect(card?.p?.role).toBe('orch.worker-pin')
 expect(JSON.stringify(card)).toContain('missing quote')
 expect(JSON.stringify(card)).not.toContain('actions')
})
