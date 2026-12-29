import {test,expect,vi,spyOn} from 'bun:test'
import {TspProxy,apc,createTrayBridge} from '../src/tsp-proxy'
import type {Decision} from '../src/remote-policy'
import type {RemoteApproval} from '../src/remote-wire'

type TestNode={id?:string;k?:string;p?:Record<string,unknown>;c?:TestNode[]}

const ompSurface='s:9'
const ompMount=[
 ['add','main',ompSurface,null,{id:'main',k:'col'}],
 ['add','dock',ompSurface,null,{id:'dock',k:'col'}],
 ['add','dock/composer','dock',null,{id:'dock/composer',k:'col',c:[
  {id:'dock/composer/0',k:'col',p:{role:'omp.editor'},c:[
   {id:'dock/composer/0/line',k:'row',p:{role:'omp.composer.line'},c:[{id:'dock/composer/0/line/input',k:'editor',p:{sendable:false}}]},
   {id:'dock/composer/0/bar',k:'row',p:{role:'omp.composer.bar'}},
  ]},
 ]}],
]
const acpMount=[
 ['add','main','acp',null,{id:'main',k:'col'}],
 ['add','dock','acp',null,{id:'dock',k:'col'}],
 ['add','dock/composer','dock',null,{id:'dock/composer',k:'col',c:[
  {id:'dock/composer/0',k:'col',p:{role:'omp.editor'},c:[
   {id:'dock/composer/0/line',k:'row',p:{role:'omp.composer.line'},c:[{id:'dock/composer/0/line/input',k:'editor',p:{sendable:false}}]},
   {id:'dock/composer/0/bar',k:'row',p:{role:'omp.composer.bar'}},
  ]},
 ]}],
]
const oscEvent=(event:object)=>Buffer.from('\x1b]877;tsp;e;'+JSON.stringify(event)+'\x1b\\')
const tick=async()=>{await Promise.resolve();await Promise.resolve()}
const request=(n:number)=>n.toString(16).padStart(32,'0')
const approval=(requestId:string,overrides:Partial<RemoteApproval>={}):RemoteApproval=>({
 requestId,host:'laptop',projectRoot:'/work/project',provider:'codex',detail:'Run rm -rf build',onceOnly:false,expiresAt:Date.now()+60_000,...overrides,
})

function frameOps(frame:string|Uint8Array):unknown[][]{
 const parsed:unknown=JSON.parse(Buffer.from(frame).toString().slice(8,-2))
 if(!parsed||typeof parsed!=='object'||!('ops' in parsed)||!Array.isArray(parsed.ops))return []
 return parsed.ops.filter(Array.isArray)
}
function isNode(value:unknown):value is TestNode{
 return !!value&&typeof value==='object'&&!Array.isArray(value)
}
function indexNode(nodes:Map<string,TestNode>,node:unknown){
 if(!isNode(node))return
 if(typeof node.id==='string')nodes.set(node.id,node)
 if(Array.isArray(node.c))for(const child of node.c)indexNode(nodes,child)
}
function removeNode(nodes:Map<string,TestNode>,id:string){
 const node=nodes.get(id)
 if(!node)return
 nodes.delete(id)
 if(Array.isArray(node.c))for(const child of node.c)if(typeof child?.id==='string')removeNode(nodes,child.id)
}
function applyOps(nodes:Map<string,TestNode>,ops:unknown[][]){
 for(const op of ops){
  const kind=op[0],id=String(op[1]??'')
  if(kind==='add')indexNode(nodes,op[4])
  else if(kind==='del'){
   if(id==='main')nodes.clear()
   else removeNode(nodes,id)
  }
  else if(kind==='set'){
   const node=nodes.get(id),patch=op[2]
   if(node&&patch&&typeof patch==='object'&&!Array.isArray(patch)){
    const next:Record<string,unknown>={...(node.p??{})}
    for(const [key,value] of Object.entries(patch))next[key]=value
    node.p=next
   }
  }else if(kind==='text'&&op[2]==='append'){
   const node=nodes.get(id)
   if(node?.p&&typeof node.p.text==='string')node.p.text+=String(op[3]??'')
  }
 }
}
function collectIds(node:unknown,ids:string[]=[]){
 if(!isNode(node))return ids
 if(typeof node.id==='string')ids.push(node.id)
 if(Array.isArray(node.c))for(const child of node.c)collectIds(child,ids)
 return ids
}

function harness(kind:'acp'|'omp'){
 const calls:Array<[string,Decision]>=[],outcomes:Array<ReturnType<typeof Promise.withResolvers<boolean>>>=[],injected:string[]=[]
 const readOnly={value:false}
 const p=new TspProxy({
  workers:()=>[],action(){},readOnly:()=>readOnly.value,
  remoteDecision:(requestId,decision)=>{
   calls.push([requestId,decision])
   const outcome=Promise.withResolvers<boolean>()
   outcomes.push(outcome)
   return outcome.promise
  },
 },frame=>{if(frame.startsWith('\x1b_tsp;f;'))injected.push(frame)})
 const nodes=new Map<string,TestNode>()
 let applied=0,sequence=1
 const sync=()=>{
  for(;applied<injected.length;applied++)applyOps(nodes,frameOps(injected[applied]))
 }
 const output=(frame:Buffer)=>{
  const out=Buffer.from(p.output(frame))
  const text=out.toString('latin1')
  if(text.startsWith('\x1b_tsp;x;'))nodes.clear()
  else if(text.startsWith('\x1b_tsp;f;'))for(const part of text.split('\x1b_tsp;f;').slice(1))applyOps(nodes,frameOps('\x1b_tsp;f;'+part))
  return out
 }
 const sf=kind==='acp'?'acp':ompSurface
 if(kind==='omp'){
  output(Buffer.from(apc('o',{id:ompSurface,mode:'inline',title:'omp',role:'omp.session'})))
  output(Buffer.from(apc('f',{sf:ompSurface,s:sequence,ops:ompMount})))
 }else{
  output(Buffer.from(apc('f',{sf:'acp',s:sequence,ops:acpMount})))
 }
 const reopen=()=>{
  if(kind==='omp'){
   output(Buffer.from(apc('o',{id:ompSurface,mode:'inline',title:'omp',role:'omp.session'})))
   sequence++
   output(Buffer.from(apc('f',{sf:ompSurface,s:sequence,ops:ompMount})))
  }else{
   sequence++
   output(Buffer.from(apc('f',{sf:'acp',s:sequence,ops:acpMount})))
  }
  sync()
 }
 const mainOps=(ops:unknown[][])=>{
  sequence++
  const out=output(Buffer.from(apc('f',{sf,s:sequence,ops})))
  sync()
  return frameOps(out)
 }
 const send=(event:Record<string,unknown>)=>{
  const payload={sf,ev:'action',...event}
  const frame=kind==='acp'?Buffer.from(apc('e',payload)):oscEvent(payload)
  const out=p.input(frame)
  sync()
  return out
 }
 const click=(id:string,act:string,value?:string)=>send({id,act,...(value!==undefined?{value}:{})})
 return {p,injected,nodes,readOnly,sf,output,sync,reopen,mainOps,send,click,calls,outcomes}
}

for(const kind of ['acp','omp'] as const){
 test(`remote approval card mounts and dispatches with real ${kind} frames and no workers`,async()=>{
  const h=harness(kind)
  try{
   const r1=request(1),root='orch.remote.approval.'+r1
   h.p.setRemoteApproval(approval(r1))
   h.sync()
   const card=h.nodes.get(root)
   expect(card?.p?.role).toBe('orch.remote.approval')
   expect(h.nodes.has(root+'.deny')).toBe(true)
   expect(h.nodes.has(root+'.once')).toBe(true)
   expect(h.nodes.has(root+'.session')).toBe(true)
   expect(h.nodes.has(root+'.project')).toBe(true)
   const addFrame=h.injected.find(frame=>frameOps(frame).some(op=>op[0]==='add'&&op[1]===root))
   const addOp=addFrame?frameOps(addFrame).find(op=>op[0]==='add'&&op[1]===root):undefined
   expect(addOp?.slice(0,4)).toEqual(['add',root,'main',null])
   const ids=collectIds(addOp?.[4])
   expect(new Set(ids).size).toBe(ids.length)
   expect(h.mainOps([['add','msg','main',null,{id:'msg',k:'md',p:{text:'hello'}}]])).toContainEqual(['move',root,'main',null])
   expect(h.click(root+'.once','orch.remote.decide=once')).toHaveLength(0)
   expect(h.calls).toEqual([[r1,'once']])
   expect(h.click(root+'.session','orch.remote.decide','session')).toHaveLength(0)
   expect(h.click(root+'.deny','orch.remote.decide=deny')).toHaveLength(0)
   expect(h.calls).toHaveLength(1)
   h.outcomes.at(-1)!.resolve(true)
   await tick()
   h.sync()
   expect(h.nodes.has(root)).toBe(false)
   expect(h.click(root+'.once','orch.remote.decide=once')).toHaveLength(0)
   expect(h.calls).toHaveLength(1)

   const r2=request(2),root2='orch.remote.approval.'+r2
   h.p.setRemoteApproval(approval(r2,{detail:'Run echo ok\nline2'}))
   h.sync()
   expect(h.nodes.has(root)).toBe(false)
   expect(h.nodes.get(root2)?.p?.role).toBe('orch.remote.approval')
   for(const [id,act,value] of [
    [root2,'orch.remote.decide=once'],
    [root2+'.once','orch.remote.decide=deny'],
    [root2+'.deny','orch.remote.decide','once'],
    [root2+'.once','orch.remote.decide=once','deny'],
    [root2+'.once','orch.remote.decide=always'],
    [root+'.once','orch.remote.decide=once'],
   ] as Array<[string,string,string?]>)expect(h.click(id,act,value)).toHaveLength(0)
   expect(h.send({id:root2+'.once',act:'orch.remote.decide=once',sf:'other'})).toHaveLength(0)
   expect(h.calls).toHaveLength(1)
   expect(h.click(root2+'.session','orch.remote.decide','session')).toHaveLength(0)
   expect(h.calls.at(-1)).toEqual([r2,'session'])
   h.outcomes.at(-1)!.resolve(false)
   await tick()
   h.sync()
   expect(h.nodes.has(root2)).toBe(true)
   expect(h.click(root2+'.deny','orch.remote.decide=deny')).toHaveLength(0)
   expect(h.calls.at(-1)).toEqual([r2,'deny'])
   h.outcomes.at(-1)!.resolve(true)
   await tick()
   h.sync()
   expect(h.nodes.has(root2)).toBe(false)

   const r3=request(3),root3='orch.remote.approval.'+r3
   h.p.setRemoteApproval(approval(r3,{onceOnly:true}))
   h.sync()
   expect(h.nodes.has(root3+'.session')).toBe(false)
   expect(h.nodes.has(root3+'.project')).toBe(false)
   expect(h.click(root3+'.session','orch.remote.decide=session')).toHaveLength(0)
   expect(h.click(root3+'.project','orch.remote.decide=project')).toHaveLength(0)
   expect(h.calls).toHaveLength(3)
   h.readOnly.value=true
   expect(h.click(root3+'.once','orch.remote.decide=once')).toHaveLength(0)
   expect(h.calls).toHaveLength(3)
   h.readOnly.value=false
   expect(h.click(root3+'.once','orch.remote.decide=once')).toHaveLength(0)
   expect(h.calls.at(-1)).toEqual([r3,'once'])
   h.outcomes.at(-1)!.resolve(true)
   await tick()
   h.sync()
   expect(h.nodes.has(root3)).toBe(false)

   const r4=request(4),root4='orch.remote.approval.'+r4
   h.p.setRemoteApproval(approval(r4))
   h.sync()
   expect(h.nodes.has(root4)).toBe(true)
   h.mainOps([['del','main']])
   expect(h.nodes.has(root4)).toBe(false)
   h.mainOps([['add','main',h.sf,null,{id:'main',k:'col'}]])
   expect(h.nodes.has(root4)).toBe(true)
   h.p.setRemoteApproval(null)
   h.sync()
   expect(h.nodes.has(root4)).toBe(false)
   expect(h.click(root4+'.once','orch.remote.decide=once')).toHaveLength(0)

   vi.useFakeTimers()
   try{
    const base=Date.now(),r5=request(5),root5='orch.remote.approval.'+r5
    h.p.setRemoteApproval(approval(r5,{expiresAt:base+40}))
    h.sync()
    expect(h.nodes.has(root5)).toBe(true)
    const now=spyOn(Date,'now').mockReturnValue(base+41)
    try{
     vi.advanceTimersByTime(41)
     h.sync()
    }finally{now.mockRestore()}
    expect(h.nodes.has(root5)).toBe(false)
    expect(h.click(root5+'.once','orch.remote.decide=once')).toHaveLength(0)
   }finally{vi.useRealTimers()}

   const r6=request(6),root6='orch.remote.approval.'+r6
   h.p.setRemoteApproval(approval(r6))
   h.sync()
   expect(h.nodes.has(root6)).toBe(true)
   h.output(Buffer.from(apc('x',{id:h.sf})))
   h.sync()
   expect(h.nodes.has(root6)).toBe(false)
   expect(h.click(root6+'.once','orch.remote.decide=once')).toHaveLength(0)

   const r7=request(7),root7='orch.remote.approval.'+r7
   h.reopen()
   h.p.setRemoteApproval(approval(r7))
   h.sync()
   expect(h.nodes.has(root7)).toBe(true)
   h.p.resetSession(true)
   h.sync()
   expect(h.nodes.has(root7)).toBe(false)
  }finally{h.p.close()}
 })

 test(`remote approval failure keeps choices and retries with ${kind}`,async()=>{
  const h=harness(kind)
  try{
   const r=request(20),root='orch.remote.approval.'+r
   h.p.setRemoteApproval(approval(r))
   h.sync()
   expect(h.click(root+'.once','orch.remote.decide=once')).toHaveLength(0)
   h.outcomes.at(-1)!.reject(new Error('offline'))
   await tick()
   h.sync()
   expect(h.nodes.has(root)).toBe(true)
   const toast=[...h.nodes.values()].find(node=>node.k==='toast')
   expect(toast?.p?.text).toMatch(/fail/i)
   expect(toast?.p?.tone).toBe('warning')
   expect(h.click(root+'.deny','orch.remote.decide=deny')).toHaveLength(0)
   expect(h.calls.at(-1)).toEqual([r,'deny'])
   h.outcomes.at(-1)!.resolve(false)
   await tick()
   h.sync()
   expect(h.nodes.has(root)).toBe(true)
   expect(h.click(root+'.once','orch.remote.decide=once')).toHaveLength(0)
   expect(h.calls.at(-1)).toEqual([r,'once'])
   h.outcomes.at(-1)!.resolve(true)
   await tick()
   h.sync()
   expect(h.nodes.has(root)).toBe(false)

   const r2=request(21),root2='orch.remote.approval.'+r2
   h.p.setRemoteApproval(approval(r2))
   h.sync()
   expect(h.click(root2+'.once','orch.remote.decide=once')).toHaveLength(0)
   const stale=h.outcomes.at(-1)!,toastIds=[...h.nodes.keys()].filter(id=>id.includes('.toast.'))
   h.p.setRemoteApproval(approval(request(22)))
   h.sync()
   stale.resolve(false)
   await tick()
   h.sync()
   expect(h.nodes.has(root2)).toBe(false)
   expect([...h.nodes.keys()].filter(id=>id.includes('.toast.'))).toEqual(toastIds)
  }finally{h.p.close()}
 })
}

test('tray bridge forwards snapshot and update remote approval state',()=>{
 const injected:string[]=[]
 const p=new TspProxy({workers:()=>[],action(){}},frame=>{if(frame.startsWith('\x1b_tsp;f;'))injected.push(frame)})
 try{
  p.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[['add','main','acp',null,{id:'main',k:'col'}]]})))
  const bridge=createTrayBridge({pane:'pane',sourceAgent:'codex',proxy:()=>p,onWorkers(){},isReadOnly:()=>false,request:()=>undefined})
  const r=request(8),root='orch.remote.approval.'+r
  bridge.event({type:'snapshot',workers:[],remoteApproval:approval(r)})
  expect(injected.flatMap(frameOps)).toContainEqual(['add',root,'main',null,expect.objectContaining({id:root})])
  bridge.event({type:'update',remoteApproval:null})
  expect(injected.flatMap(frameOps)).toContainEqual(['del',root])
  bridge.event({type:'update',remoteApproval:approval(r)})
  expect(injected.flatMap(frameOps)).toContainEqual(['add',root,'main',null,expect.objectContaining({id:root})])
  bridge.reset(true)
  expect(injected.flatMap(frameOps)).toContainEqual(['del',root])
 }finally{p.close()}
})
