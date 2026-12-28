import {expect,spyOn,test} from 'bun:test'
import {apc,TspProxy} from '../src/tsp-proxy'
import {fleetJobs,type ViewNode} from '../src/fleet-chrome'
import {markWorkerProse,refreshWorkerProse,workerMarkHrefs} from '../src/worker-marks'
import type {BackgroundJob} from '../src/background-jobs'
import type {TrayWorkerSnapshot,WorkerView} from '../src/types'

const worker=(id:string,name:string,patch:Partial<TrayWorkerSnapshot>={}):TrayWorkerSnapshot=>({
 id,name,agent:'codex',status:'running',elapsedMs:0,toolCount:0,task:'task',filesModified:[],events:[],...patch,
})

const job=(patch:Partial<BackgroundJob>={}):BackgroundJob=>({
 id:'bg_own',sessionId:'s_own',kind:'terminal',label:'Tests',command:'bun test',cwd:process.cwd(),
 startedAt:100,output:'',status:'running',cancellable:false,...patch,
})

const frameOps=(frame:string):unknown[][]=>{
 const parsed:unknown=JSON.parse(frame.slice(8,-2))
 if(!parsed||typeof parsed!=='object'||!('ops'in parsed))return []
 return Array.isArray(parsed.ops)?parsed.ops.filter(Array.isArray):[]
}
const oscEvent=(event:object)=>Buffer.from('\x1b]877;tsp;e;'+JSON.stringify(event)+'\x1b\\')
const composerMount=['add','dock.composer','dock',null,{id:'dock.composer',c:[{id:'dock.composer.line'},{id:'dock.composer.bar'}]}]
const acpOps=(proxy:TspProxy,s:number,ops:unknown[])=>frameOps(Buffer.from(proxy.output(Buffer.from(apc('f',{sf:'acp',s,ops})))).toString())

function isViewNode(value:unknown):value is ViewNode{
 return !!value&&typeof value==='object'&&'id'in value&&'k'in value&&typeof value.id==='string'&&typeof value.k==='string'
}

function addedNodes(ops:unknown[][]){
 const nodes:ViewNode[]=[]
 const visit=(node:ViewNode)=>{
  nodes.push(node)
  for(const child of node.c??[])visit(child)
 }
 for(const op of ops)if(Array.isArray(op)&&op[0]==='add'&&isViewNode(op[4]))visit(op[4])
 return nodes
}

function detailFor(id:string,text:string):WorkerView{
 return {
  worker:{...worker(id,id),windowKey:'window',pane:'p',cwd:'.',mode:'read-only',dismissed:false,createdAt:1,updatedAt:2},
  dispatches:[{id:'d',workerId:id,task:`Task ${id}`,status:'running',createdAt:1,reported:false}],
  tools:[],
  transcript:[{id:1,workerId:id,dispatchId:'d',kind:'message',text,createdAt:2}],
 }
}

async function openMarkChat(screen:boolean,raw:string,workers:()=>TrayWorkerSnapshot[]){
 const frames:string[]=[]
 const p=new TspProxy({workers,workerView:async()=>detailFor('w_own',raw),action(){}},frame=>frames.push(frame))
 if(screen)p.input(Buffer.from(apc('r',{r:'hello',features:['inline','tray','dock'],credits:10})))
 acpOps(p,1,[composerMount])
 frames.length=0
 await p.openWorkerChat('w_own')
 const openFrame=screen?frames.find(frame=>frame.startsWith('\x1b_tsp;o;')):undefined
 let sf:string|undefined
 if(openFrame){
  const parsed=JSON.parse(openFrame.slice(8,-2)) as {id?:string}
  sf=parsed.id
 }
 const ops=()=>screen?frames.flatMap(frame=>{
  if(!frame.startsWith('\x1b_tsp;f;'))return []
  const parsed=JSON.parse(frame.slice(8,-2)) as {sf?:string}
  return parsed.sf===sf?frameOps(frame):[]
 }):frames.flatMap(frameOps)
 return {p,frames,ops,sf}
}

test('markWorkerProse resolves visible workers and only own jobs with live statuses',()=>{
 const own=worker('w_own','Builder',{status:'running',jobs:[job({id:'bg_own',label:'Tests',status:'running'})]})
 const other=worker('w_other','Reviewer',{status:'done',jobs:[job({id:'bg_other',sessionId:'s_other',label:'Deploy',status:'failed'})]})
 const workers=[own,other]
 const before=JSON.stringify(workers)
 const ownRef=fleetJobs([own],[])[0].ref
 const otherRef=fleetJobs([other],[])[0].ref
 const foregroundRef=fleetJobs([],[job({id:'bg_fg',sessionId:'s_fg',label:'Foreground',status:'done'})])[0].ref
 const base={t:'Native',href:'agent://Native',status:'done'}
 const node:ViewNode={id:'body',k:'md',p:{text:`agent://w_own agent://w_other proc://${ownRef} proc://${otherRef} proc://${foregroundRef} agent://ghost`,marks:[base]}}
 markWorkerProse(node,'w_own',workers)
 expect(node.p?.text).toBe(`Builder Reviewer Tests proc://${otherRef} proc://${foregroundRef} agent://ghost`)
 expect(node.p?.marks).toEqual([
  base,
  {t:'Builder',href:'agent://w_own',status:'running'},
  {t:'Reviewer',href:'agent://w_other',status:'done'},
  {t:'Tests',href:`job://${ownRef}`,status:'running'},
 ])
 expect([...(workerMarkHrefs(node)??[])]).toEqual(['agent://w_own','agent://w_other',`job://${ownRef}`])
 expect(JSON.stringify(workers)).toBe(before)
 const updated={...own,status:'done' as const,jobs:[{...own.jobs![0],status:'failed' as const}]}
 markWorkerProse(node,'w_own',[updated,other])
 expect(node.p?.text).toBe(`Builder Reviewer Tests proc://${otherRef} proc://${foregroundRef} agent://ghost`)
 expect(node.p?.marks).toEqual([
  base,
  {t:'Builder',href:'agent://w_own',status:'done'},
  {t:'Reviewer',href:'agent://w_other',status:'done'},
  {t:'Tests',href:`job://${ownRef}`,status:'failed'},
 ])
})

test('refreshWorkerProse resolves late targets and restores raw text when targets disappear',()=>{
 const own=worker('w_own','Builder',{status:'running'})
 const node:ViewNode={id:'body',k:'md',p:{text:'agent://w_late and proc://late_ref'}}
 markWorkerProse(node,'w_own',[own])
 expect(node.p?.marks).toBeUndefined()
 expect(refreshWorkerProse(node,'w_own',[own,worker('w_late','Late',{status:'done'})])).toBe(true)
 expect(node.p?.text).toBe('Late and proc://late_ref')
 expect(node.p?.marks).toEqual([{t:'Late',href:'agent://w_late',status:'done'}])
 expect(refreshWorkerProse(node,'w_own',[own])).toBe(true)
 expect(node.p?.text).toBe('agent://w_late and proc://late_ref')
 expect(node.p?.marks).toBeUndefined()
 expect(refreshWorkerProse(node,'w_own',[own])).toBe(false)
})

test('worker inline chat marks own jobs and rejects forged or cross-owner clicks',async()=>{
 const own=worker('w_own','Builder',{status:'running',jobs:[job({id:'bg_own',label:'Tests',status:'running'})]})
 const other=worker('w_other','Reviewer',{status:'done',jobs:[job({id:'bg_other',sessionId:'s_other',label:'Deploy',status:'failed'})]})
 let workers=[own,other]
 const ownRef=fleetJobs([own],[])[0].ref
 const otherRef=fleetJobs([other],[])[0].ref
 const raw=`agent://w_own agent://w_other proc://${ownRef} proc://${otherRef} agent://ghost`
 const {p,frames,ops}=await openMarkChat(false,raw,()=>workers)
 const md=addedNodes(ops()).find(node=>node.k==='md'&&String(node.p?.text??'').includes('Builder'))!
 expect(md.p?.text).toBe(`Builder Reviewer Tests proc://${otherRef} agent://ghost`)
 expect(md.p?.marks).toEqual([
  {t:'Builder',href:'agent://w_own',status:'running'},
  {t:'Reviewer',href:'agent://w_other',status:'done'},
  {t:'Tests',href:`job://${ownRef}`,status:'running'},
 ])
 const open=spyOn(p,'openWorkerChat').mockImplementation(()=>undefined)
 const click=(value:string,id=md.id)=>{
  frames.length=0
  expect(p.input(oscEvent({sf:'acp',ev:'action',id,act:'fleet.thread',value})).length).toBe(0)
  return ops()
 }
 expect(click(ownRef)).toContainEqual(expect.arrayContaining(['add','orch.overlay.jobs','layer']))
 expect(click(otherRef).some(op=>op[0]==='add'&&op[1]==='orch.overlay.jobs')).toBe(false)
 expect(open).not.toHaveBeenCalled()
 expect(click('bg_own').some(op=>op[0]==='add'&&op[1]==='orch.overlay.jobs')).toBe(false)
 expect(open).not.toHaveBeenCalled()
 click('w_other')
 expect(open).toHaveBeenCalledWith('w_other')
 open.mockClear()
 expect(click(ownRef,'orch.chat.w_own.missing').some(op=>op[0]==='add'&&op[1]==='orch.overlay.jobs')).toBe(false)
 expect(open).not.toHaveBeenCalled()
 workers=[{...own,status:'done',jobs:[{...own.jobs![0],status:'failed'}]},other]
 frames.length=0
 p.workersUpdated()
 expect(ops()).toContainEqual(['set',md.id,{marks:[
  {t:'Builder',href:'agent://w_own',status:'done'},
  {t:'Reviewer',href:'agent://w_other',status:'done'},
  {t:'Tests',href:`job://${ownRef}`,status:'failed'},
 ]}])
 workers=[{...own,status:'done',jobs:[]},other]
 frames.length=0
 p.workersUpdated()
 const removed=ops()
 expect(removed).toContainEqual(['set',md.id,{marks:[
  {t:'Builder',href:'agent://w_own',status:'done'},
  {t:'Reviewer',href:'agent://w_other',status:'done'},
 ]}])
 expect(removed).toContainEqual(['text',md.id,'replace',`Builder Reviewer proc://${ownRef} proc://${otherRef} agent://ghost`])
})

test('worker screen marks and refreshes statuses while restricting job clicks to its owner',async()=>{
 const own=worker('w_own','Builder',{status:'running',jobs:[job({id:'bg_own',label:'Tests',status:'running'})]})
 const other=worker('w_other','Reviewer',{status:'done',jobs:[job({id:'bg_other',sessionId:'s_other',label:'Deploy',status:'failed'})]})
 let workers=[own,other]
 const ownRef=fleetJobs([own],[])[0].ref
 const otherRef=fleetJobs([other],[])[0].ref
 const raw=`agent://w_own proc://${ownRef} proc://${otherRef}`
 const {p,frames,ops,sf}=await openMarkChat(true,raw,()=>workers)
 const md=addedNodes(ops()).find(node=>node.k==='md'&&String(node.p?.text??'').includes('Builder'))!
 expect(md.p?.text).toBe(`Builder Tests proc://${otherRef}`)
 expect(md.p?.marks).toEqual([
  {t:'Builder',href:'agent://w_own',status:'running'},
  {t:'Tests',href:`job://${ownRef}`,status:'running'},
 ])
 const click=(value:string)=>{
  frames.length=0
  expect(p.input(oscEvent({sf,ev:'action',id:md.id,act:'fleet.thread',value})).length).toBe(0)
  return ops()
 }
 expect(click(ownRef)).toContainEqual(expect.arrayContaining(['add','orch.overlay.jobs','layer']))
 expect(click(otherRef).some(op=>op[0]==='add'&&op[1]==='orch.overlay.jobs')).toBe(false)
 workers=[{...own,status:'done',jobs:[{...own.jobs![0],status:'failed'}]},other]
 frames.length=0
 p.workersUpdated()
 expect(ops()).toContainEqual(['set',md.id,{marks:[
  {t:'Builder',href:'agent://w_own',status:'done'},
  {t:'Tests',href:`job://${ownRef}`,status:'failed'},
 ]}])
})
