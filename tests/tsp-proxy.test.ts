import {test,expect} from 'bun:test'
import {TspProxy,acpChildEnv,apc,createInjectionWriter,readFoldWorkSetting,stripShimsFromPath,trayFrame,trayNode} from '../src/tsp-proxy'
import {defaultSettingsPath,ternSettingsPath} from '../src/cli'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {delimiter,join} from 'node:path'
import type {TrayWorkerSnapshot,WorkerView} from '../src/types'

test('stripShimsFromPath removes Windows shim entries while preserving the remaining PATH',()=>{
 const before='C:\\Program Files (x86)\\Agent Tools\\bin'
 const after='C:/Repo/Shims Extra;D:\\Tools\\;C:/Windows/System32'
 expect(stripShimsFromPath(`${before};C:\\REPO/shims\\;"c:/repo/SHIMS/";C:/Repo/plugin/../shims;${after}`,'c:/repo/shims','win32')).toBe(`${before};${after}`)
 expect(stripShimsFromPath(undefined,'c:/repo/shims','win32')).toBeUndefined()
})

test('stripShimsFromPath is case-sensitive and preserves empty entries on POSIX',()=>{
 expect(stripShimsFromPath('/repo/shims/::/repo/SHIMS:/usr/bin','/repo/shims','linux')).toBe(':/repo/SHIMS:/usr/bin')
})

test.skipIf(process.platform!=='win32')('Windows ACP child resolves the adapter’s native Claude and filters shell shims',()=>{
 const local=mkdtempSync(join(tmpdir(),'tern-acp-env-'))
 try{
  const shims=join(local,'shims')
  const bundled=join(local,'Tern','agents','claude','node_modules','@anthropic-ai',`claude-agent-sdk-win32-${process.arch}`)
  mkdirSync(bundled,{recursive:true})
  writeFileSync(join(bundled,'claude.exe'),'')
  const child=acpChildEnv({
   Path:`${shims};C:\\Programs`,TERN_PATH_PREPEND:`${shims};C:\\Other`,LOCALAPPDATA:local,
   CLAUDE_CODE_EXECUTABLE:join(shims,'claude.cmd'),TERN_WINDOW_PANE:'42',TERN_PANE_SOCKET:'pane-socket',
   TERN_WINDOW_SOCKET:'window-socket',TERN_ORCH_BROKER:'broker.json',
  },shims)
  expect(child.Path).toBe(`${bundled};C:\\Programs`)
  expect(child.PATH).toBeUndefined()
  expect(child.TERN_PATH_PREPEND).toBe('C:\\Other')
  expect(child.TERN_PANE).toBe('42')
  expect(child.TERN_PANE_SOCKET).toBe('pane-socket')
  expect(child.TERN_WINDOW_SOCKET).toBeUndefined()
  expect(child.TERN_ORCH_BROKER).toBe('broker.json')
 }finally{rmSync(local,{recursive:true,force:true})}
})

const w=(id:string,status:TrayWorkerSnapshot['status']):TrayWorkerSnapshot=>({id,name:id,agent:'codex',status,elapsedMs:19700,toolCount:15,doing:'Grep shader',model:'gpt-6.2-sol',effort:'xhigh',stats:'2%',task:'task',filesModified:[],events:[]})
function setup(workers=[w('b','running'),w('a','failed')],workerView?:(id:string)=>Promise<WorkerView|undefined>,foldTools?:()=>boolean){
 const injected:string[]=[],actions:any[]=[],sent:any[]=[]
 const p=new TspProxy({workers:()=>workers,workerView,foldTools,action:(a,v)=>actions.push([a,v]),sendWorker:(id,text,mode)=>sent.push([id,text,mode])},s=>{if(s.startsWith('\x1b_tsp;f;'))injected.push(s)})
 return{p,injected,actions,workers,sent}
}
const frameOps=(frame:string|Uint8Array)=>JSON.parse(Buffer.from(frame).toString().slice(8,-2)).ops as any[]
const acpOps=(proxy:TspProxy,s:number,ops:any[])=>frameOps(proxy.output(Buffer.from(apc('f',{sf:'acp',s,ops}))))

test('reports ACP mode changes from dock props, spans and descendant text',()=>{
 const modes:string[]=[]
 const p=new TspProxy({workers:()=>[],action(){},modeChanged:mode=>modes.push(mode)},()=>{})
 const pill='mode',label='mode.label'
 acpOps(p,1,[['add','dock','root',null,{id:'dock',k:'col',c:[
  {id:pill,k:'button',p:{role:'omp.composer.mode'},c:[{id:label,k:'text',p:{text:'Full access'}}]},
 ]}]])
 acpOps(p,2,[['text',label,'replace','Auto review']])
 acpOps(p,3,[['set',label,{label:'Plan mode'}]])
 acpOps(p,4,[['set',label,{spans:[{t:'Ask for '},{t:'approval'}]}]])
 acpOps(p,5,[['set',label,{text:'Default'}]])
 acpOps(p,6,[['text',label,'replace','Auto']])
 acpOps(p,7,[['text',label,'replace','Workspace write']])
 acpOps(p,8,[['set',label,{text:'Bypass permissions'}]])
 acpOps(p,9,[['set',label,{text:'Read-only'}]])
 acpOps(p,10,[['set',label,{text:'Manual'}]])
 expect(modes).toEqual(['full-access','auto','read-only','ask','auto','full-access','read-only','ask'])
 expect(p.coordinatorMode).toBe('ask')
})

test('only Copilot ACP receives the isolated Copilot shim directory',()=>{
 const previous=process.env.TERN_COPILOT_BIN
 process.env.TERN_COPILOT_BIN=process.execPath
 try{
  const shims=join(process.cwd(),'shims'),bridge=join(shims,'copilot-acp')
  const env={PATH:[shims,bridge,process.cwd()].join(delimiter),TERN_PATH_PREPEND:[shims,bridge].join(delimiter)}
  const copilot=acpChildEnv(env,shims,process.platform,'copilot')
  expect(copilot.Path??copilot.PATH).toBe([bridge,process.cwd()].join(delimiter))
  expect(copilot.TERN_ORCH_REAL_COPILOT).toBe(process.execPath)
  expect(copilot.TERN_ORCH_COPILOT_PATH).toBe(process.cwd())
  expect(copilot.TERN_PATH_PREPEND).toBe('')
  const claude=acpChildEnv(env,shims,process.platform,'claude')
  expect(claude.Path??claude.PATH).toBe(process.cwd())
  expect(claude.TERN_ORCH_REAL_COPILOT).toBeUndefined()
 }finally{
  if(previous===undefined)delete process.env.TERN_COPILOT_BIN
  else process.env.TERN_COPILOT_BIN=previous
 }
})
const oscEvent=(event:object)=>Buffer.from('\x1b]877;tsp;e;'+JSON.stringify(event)+'\x1b\\')
const oscAck=(s:number,sf='acp')=>oscEvent({ev:'ack',sf,s})
const mappedAck=(p:TspProxy,s:number)=>{
 const mapped=Buffer.from(p.input(oscAck(s))).toString()
 return mapped?JSON.parse(mapped.slice(12,-2)).s:undefined
}
const childChunks=(verb:string,id:string,body:Buffer,split:number)=>[
 Buffer.concat([Buffer.from(`\x1b_tsp;${verb};c=${id};m=1;`),body.subarray(0,split),Buffer.from('\x1b\\')]),
 Buffer.concat([Buffer.from(`\x1b_tsp;${verb};c=${id};`),body.subarray(split),Buffer.from('\x1b\\')]),
] as const
const tspFrameBody=(frames:string)=>JSON.parse(frames.split('\x1b\\').filter(Boolean)
 .map(frame=>frame.replace(/^\x1b_tsp;f;(?:c=[^;]+;(?:m=1;)?)?/,'')).join(''))
const composerMount=['add','dock.composer','dock',null,{id:'dock.composer',c:[{id:'dock.composer.line'},{id:'dock.composer.bar'}]}]
const workerId='w_0123456789abcdef'
const delegation=(id:string,c:any[]=[],k='tool')=>({id,k,p:{title:'call_mcp_tool',target:'ServerName="tern-orchestration", ToolName="delegate_task"'},c})
const resultNode=(id:string,text:string)=>({id,k:'md',p:{text}})
const ompSurface='s:9'
const ompComposer='dock/composer',ompEditor=ompComposer+'/0',ompLine=ompEditor+'/line',ompBar=ompEditor+'/bar',ompInput=ompLine+'/input'
const ompMount=[
 ['add','main',ompSurface,null,{id:'main',k:'col'}],
 ['add','dock',ompSurface,null,{id:'dock',k:'col'}],
 ['add',ompComposer,'dock',null,{id:ompComposer,k:'col',c:[
  {id:ompEditor,k:'col',p:{role:'omp.editor'},c:[
   {id:ompLine,k:'row',p:{role:'omp.composer.line'},c:[{id:ompInput,k:'editor',p:{sendable:false}}]},
   {id:ompBar,k:'row',p:{role:'omp.composer.bar'}},
   {id:ompEditor+'/chips',k:'row',p:{role:'omp.composer.chips',hidden:true}},
  ]},
 ]}],
 ['add','dock/3~1','dock',ompComposer,{id:'dock/3~1',k:'col',p:{role:'omp.tray',hidden:true}}],
 ['add','dock/0','dock','dock/3~1',{id:'dock/0',k:'row',p:{role:'omp.hud'},c:[
  {id:'dock/0/activity',k:'row',p:{role:'omp.hud.activity'}},
 ]}],
]
const ompOpen=(p:TspProxy)=>p.output(Buffer.from(apc('o',{id:ompSurface,mode:'inline',title:'omp',role:'omp.session'})))
const ompOps=(p:TspProxy,s:number,ops:any[])=>frameOps(p.output(Buffer.from(apc('f',{sf:ompSurface,s,ops}))))
const ompEvent=(event:object)=>oscEvent({sf:ompSurface,...event})
const ompAction=(act:string,id='dock/3~1')=>ompEvent({ev:'act',id,act})
function wireTree(){
 const nodes=new Map<string,{parent:string;children:string[];props:Record<string,unknown>}>()
 const detach=(id:string)=>{
  const siblings=nodes.get(nodes.get(id)?.parent??'')?.children
  if(siblings?.includes(id))siblings.splice(siblings.indexOf(id),1)
 }
 const place=(id:string,parent:string,before:string|null)=>{
  const siblings=nodes.get(parent)?.children
  if(!siblings)return
  if(before!==null)expect(siblings).toContain(before)
  siblings.splice(before===null?siblings.length:siblings.indexOf(before),0,id)
 }
 const add=(node:any,parent:string,before:string|null)=>{
  nodes.set(node.id,{parent,children:[],props:{...node.p}})
  place(node.id,parent,before)
  for(const child of node.c??[])add(child,node.id,null)
 }
 const remove=(id:string)=>{
  for(const child of [...(nodes.get(id)?.children??[])])remove(child)
  detach(id);nodes.delete(id)
 }
 const apply=(ops:any[])=>{
  for(const [op,id,parent,before,node] of ops){
   if(op==='add')add(node,parent,before??null)
   if(op==='del')remove(id)
   if(op==='move'){detach(id);place(id,parent,before??null);nodes.get(id)!.parent=parent}
   if(op==='set'&&nodes.has(id))Object.assign(nodes.get(id)!.props,parent)
  }
 }
 return {nodes,apply,children:(id:string)=>nodes.get(id)?.children,props:(id:string)=>nodes.get(id)?.props}
}

test('native omp chunked frames discover the composer, tray and HUD on their own surface',()=>{
 const frames:string[]=[]
 const p=new TspProxy({workers:()=>[w('w_123','running')],action:()=>{}},frame=>frames.push(frame))
 ompOpen(p)
 const body=Buffer.from(JSON.stringify({sf:ompSurface,s:1,ops:ompMount}))
 const [first,last]=childChunks('f','native',body,body.length-50)
 expect(p.output(first)).toHaveLength(0)
 expect(frames).toEqual([])
 expect(tspFrameBody(Buffer.from(p.output(last)).toString())).toMatchObject({sf:ompSurface,s:1,ops:ompMount})
 expect(frames[0]).toContain(`"sf":"${ompSurface}","name":"orch-avatars"`)
 expect(tspFrameBody(frames[1])).toMatchObject({sf:ompSurface,s:2})
 expect(frameOps(frames[1])[0]).toEqual(['set','dock/3~1',{hidden:false,quiet:false,peek:null,focus:null}])
 expect(frameOps(frames[1])[1].slice(0,4)).toEqual(['add','orch.tray.w_123','dock/3~1',null])
 const ack=p.input(oscAck(2,ompSurface))
 expect(Buffer.from(ack)).toEqual(oscAck(1,ompSurface))
 const other=oscAck(2,'s:10')
 expect(Buffer.from(p.input(other))).toEqual(other)
 expect(p.input(oscAck(2,ompSurface))).toHaveLength(0)
 ompOps(p,2,[['set','dock/0/activity',{role:null}]])
 expect(frameOps(frames.at(-1)!)[0].slice(0,4)).toEqual(['add','orch.hud.activity','dock','dock/3~1'])
 ompOps(p,3,[['set','dock/0/activity',{role:'omp.hud.activity'}]])
 expect(frameOps(frames.at(-1)!)).toEqual([['del','orch.hud.activity']])
 const separate=apc('f',{sf:'s:10',s:1,ops:[['del','dock']]})
 expect(Buffer.from(p.output(Buffer.from(separate))).toString()).toBe(separate)
 ompOps(p,4,[
  ['add','replacement','dock',null,{id:'replacement',k:'col'}],
  ['set','replacement',{role:'omp.composer'}],
  ['del','dock/3~1'],
 ])
 expect(frameOps(frames.at(-1)!).find(op=>op[0]==='add')?.slice(0,4)).toEqual(['add','orch.tray','dock','replacement'])
})

test('native omp shares tray visibility, card order, peek and focus with external workers',()=>{
 const {p,injected,workers}=setup([w(workerId,'running')])
 const ui=wireTree()
 const flush=()=>{for(const frame of injected.splice(0))ui.apply(frameOps(frame))}
 let sequence=0
 const send=(ops:any[])=>{const rewritten=ompOps(p,++sequence,ops);ui.apply(rewritten);flush();return rewritten}
 const nativeTray='dock/3~1',nativeCard='dock/3~1/0',nativePeek='dock/3~1/peek',externalCard='orch.tray.'+workerId
 const externalPeek='orch.tray.peek'
 ompOpen(p)
 send([...ompMount,
  ['set',nativeTray,{hidden:false,quiet:true,main:true,focus:17,peek:'native-ref',hub:true}],
  ['add',nativeCard,nativeTray,null,{id:nativeCard,k:'col',p:{role:'omp.tray.card',ref:'native-ref'}}],
  ['add',nativePeek,nativeTray,null,{id:nativePeek,k:'col',p:{role:'omp.tray.peek',hidden:false}}],
 ])
 expect(ui.children(nativeTray)).toEqual([nativeCard,externalCard,nativePeek])
 expect(ui.nodes.has('orch.tray')).toBe(false)
 expect(ui.nodes.has('orch.hud.activity')).toBe(false)
 expect(ui.props(nativeTray)).toMatchObject({hidden:false,quiet:false,main:true,focus:17,peek:'native-ref',hub:true})
 expect(send([['set',nativeTray,{hidden:true,quiet:true}]]))
  .toContainEqual(['set',nativeTray,{hidden:false,quiet:false}])
 for(const action of ['tray.peek','tray.open']){
  expect(p.input(ompAction('tray.peek='+workerId,externalCard))).toHaveLength(0);flush()
  expect(ui.children(nativeTray)).toEqual([nativeCard,externalCard,externalPeek,nativePeek])
  expect(ui.props(nativeTray)?.peek).toBe(workerId)
  expect(ui.props(nativePeek)?.hidden).toBe(true)
  expect(send([['set',nativePeek,{hidden:false}],['set',nativeTray,{peek:'native-ref'}]]))
   .toEqual([['set',nativePeek,{hidden:true}],['set',nativeTray,{peek:workerId}]])
  const nativeAction=ompAction(action+'=native-ref',nativeCard)
  expect(Buffer.from(p.input(nativeAction))).toEqual(nativeAction);flush()
  expect(p.peekRef).toBeNull()
  expect(ui.children(nativeTray)).toEqual([nativeCard,externalCard,nativePeek])
  expect(ui.props(nativePeek)?.hidden).toBe(false)
  expect(ui.props(nativeTray)?.peek).toBe('native-ref')
 }
 expect(p.input(ompAction('tray.open='+workerId,externalCard))).toHaveLength(0);flush()
 expect(ui.props(nativeTray)?.focus).toBe(18)
 send([['set',nativeTray,{focus:20}]])
 expect(ui.props(nativeTray)?.focus).toBe(20)
 p.exitWorkerChat();flush()
 send([['del','dock'],...ompMount.slice(1)])
 expect(ui.children(nativeTray)).toEqual([externalCard])
 expect(ui.props(nativeTray)?.hidden).toBe(false)
 expect(ui.nodes.has('orch.tray')).toBe(false)
 workers.splice(0);p.workersUpdated();flush()
 expect(ui.props(nativeTray)?.hidden).toBe(true)
 send([['set',nativeTray,{hidden:null,quiet:true,focus:23}],
  ['add',nativeCard,nativeTray,null,{id:nativeCard,k:'col',p:{role:'omp.tray.card'}}]])
 expect(ui.children(nativeTray)).toEqual([nativeCard])
 expect(ui.props(nativeTray)).toMatchObject({hidden:false,quiet:true,focus:23})
 workers.push(w('a','running'),w('b','done'));p.workersUpdated();flush()
 workers[0].status='stopped';workers[1].status='running'
 workers.push(w('x','failed'),w('y','done'));p.workersUpdated();flush()
 expect(ui.children(nativeTray)).toEqual([nativeCard,'orch.tray.x','orch.tray.b','orch.tray.y','orch.tray.a'])
 send([['del',nativeTray]])
 expect(ui.nodes.has('orch.tray')).toBe(true)
 send([ompMount[3]])
 expect(ui.nodes.has('orch.tray')).toBe(false)
 expect(ui.children(nativeTray)).toEqual(['orch.tray.x','orch.tray.b','orch.tray.y','orch.tray.a'])
})

test('native omp worker and workplane actions pass through while external worker actions are local',()=>{
 const id='w_123'
 const {p,injected,actions}=setup([w(id,'running')])
 ompOpen(p)
 ompOps(p,1,ompMount)
 for(const act of ['tray.open=subagent-1','tray.peek=subagent-1','tray.stop=subagent-1','tray.dismiss=subagent-1',
  'tray.kill=subagent-1','tray.thread=subagent-1','agent.steer=subagent-1','fleet.tape','fleet.open=subagent-1','tray.peek=']){
  const event=ompAction(act)
  expect(Buffer.from(p.input(event))).toEqual(event)
 }
 expect(actions).toEqual([])
 expect(p.input(ompAction('tray.peek='+id))).toHaveLength(0)
 expect(injected.at(-1)).toContain('orch.tray.peek.dismiss')
 expect(p.input(ompAction('tray.peek='))).toHaveLength(0)
 expect(p.input(ompAction('tray.stop='+id))).toHaveLength(0)
 expect(actions).toEqual([['tray.stop',id]])
 expect(p.input(ompAction('fleet.tape','orch.test'))).toHaveLength(0)
 expect(p.input(ompAction('fleet.tape=off'))).toHaveLength(0)
 expect(p.input(ompAction('tray.open='+id))).toHaveLength(0)
 expect(frameOps(injected.at(-1)!)).toContainEqual(['focus','orch.worker.input'])
 p.output(Buffer.from(apc('o',{id:'s:10',mode:'screen',role:'omp.app.workplanes'})))
 const workplane=oscEvent({sf:'s:10',ev:'act',act:'tray.open=w_123',id:'main/1'})
 expect(Buffer.from(p.input(workplane))).toEqual(workplane)
 expect(Buffer.from(p.input(Buffer.from('q'))).toString()).toBe('q')
 p.output(Buffer.from(apc('x',{id:'s:10'})))
 expect(p.input(Buffer.from('worker draft'))).toHaveLength(0)
})

test('native omp worker chat keeps edits, paste, undo, send and Escape local and restores its editor',()=>{
 const id='w_123'
 const {p,injected,sent,actions,workers}=setup([w(id,'running')])
 ompOpen(p)
 ompOps(p,1,[...ompMount,userPrompt('main/3','A human prompt')])
 expect(p.input(ompAction('tray.open='+id))).toHaveLength(0)
 const opened=frameOps(injected.at(-1)!)
 expect(opened.find(op=>op[0]==='add'&&op[1]==='orch.worker.line')?.slice(2,4)).toEqual([ompComposer,null])
 for(const node of [ompEditor,ompLine,ompBar,'main/3'])expect(opened).toContainEqual(['set',node,{hidden:true}])
 expect(ompOps(p,2,[['focus',ompInput],['set',ompLine,{hidden:false}]])).toEqual([
  ['set',ompLine,{hidden:false}],['set',ompLine,{hidden:true}],
 ])
 expect(p.input(ompEvent({ev:'edit',id:ompInput,from:0,to:0,text:'stale',cursor:5}))).toHaveLength(0)
 expect(p.input(ompEvent({ev:'send',id:ompInput,text:'stale'}))).toHaveLength(0)
 expect(p.input(ompEvent({ev:'edit',id:'orch.worker.input',from:0,to:0,text:'hello',cursor:5}))).toHaveLength(0)
 expect(p.input(Buffer.from('\x1b[200~ world\x1b[201~'))).toHaveLength(0)
 expect(p.input(ompEvent({ev:'undo',id:'orch.worker.input'}))).toHaveLength(0)
 expect(frameOps(injected.at(-1)!)).toEqual([['set','orch.worker.input',{text:'hello',cursor:5}]])
 expect(p.input(Buffer.from('\r'))).toHaveLength(0)
 expect(sent).toEqual([[id,'hello','interrupt']])
 expect(p.input(Buffer.from('\x1b'))).toHaveLength(0)
 expect(actions).toEqual([['tray.stop',id]])
 workers[0].status='done';p.workersUpdated()
 expect(p.input(Buffer.from('\x1b'))).toHaveLength(0)
 const exited=frameOps(injected.at(-1)!)
 expect(exited).toContainEqual(['set','main/3',{hidden:false}])
 expect(exited).toContainEqual(['set',ompLine,{hidden:false}])
 expect(exited.some(op=>op[1]===ompEditor+'/chips')).toBe(false)
 expect(exited).toContainEqual(['focus',ompInput])
 expect(p.input(ompAction('tray.open='+id))).toHaveLength(0)
 expect(p.input(ompAction('orch.exit_worker','orch.composer.main'))).toHaveLength(0)
 expect(frameOps(injected.at(-1)!)).toContainEqual(['focus',ompInput])
 const nativeEdit=ompEvent({ev:'edit',id:ompInput,from:0,to:0,text:'main',cursor:4})
 expect(Buffer.from(p.input(nativeEdit))).toEqual(nativeEdit)
})

test('native omp retains Fold work and upgrades only delegation tools and marked receipts',()=>{
 const id='w_123'
 const {p,injected,workers}=setup([],undefined,()=>true)
 ompOpen(p)
 const nativeTool=['add','main/4','main',null,{id:'main/4',k:'tool',p:{
  name:'task',role:'omp.tool.task',collapsed:false,preview:{lines:10},
 }}]
 expect(ompOps(p,1,[...ompMount,nativeTool])).toContainEqual(nativeTool)
 const fold=['set','main/4',{collapsed:false,preview:{lines:2}}]
 expect(ompOps(p,2,[fold])).toEqual([fold])
 const before=injected.length
 p.setFoldTools(false);p.setFoldTools(true)
 expect(injected).toHaveLength(before)
 workers.push({...w(id,'running'),summary:'Checked the result.'})
 p.workersUpdated()
 const inline='orch.agent.wrap.'+id
 expect(frameOps(injected.at(-1)!).find(op=>op[0]==='add'&&op[1]===inline)?.slice(0,4)).toEqual(['add',inline,'main',null])
 const wake=`Worker ${id} done: Review complete. Checked the result.`
 const prompt=userPrompt('main/5',wake)
 const delegate=['add','main/6','main',null,{id:'main/6',k:'tool',p:{name:'delegate_task',role:'omp.tool.delegate_task'},c:[
  {id:'main/6/0',k:'rows',p:{lines:[`delegate_task worker_id=${id}`]}},
 ]}]
 const receipt=['add','main/7','main',null,{id:'main/7',k:'col',p:{role:'omp.custom'},c:[
  {id:'main/7/0',k:'rows',p:{lines:['[tern-orch-receipt] '+wake]}},
 ]}]
 const updated=ompOps(p,3,[prompt,delegate,receipt])
 expect(updated.some(op=>op[0]==='set'&&op[1]==='main/5')).toBe(false)
 expect(updated).toContainEqual(['set','main/6',{hidden:true}])
 expect(updated).toContainEqual(['move',inline,'main','orch.receipt.main/7.0'])
 expect(updated).toContainEqual(['set','main/7',{hidden:true}])
 const card=updated.find(op=>op[0]==='add'&&op[1]==='orch.receipt.main/7.0')?.[4]
 expect(card.p).toMatchObject({role:'omp.fleet.receipt',ref:id})
 expect(card.c[0].c[0].p).toMatchObject({role:'orch.avatar',icon:'provider:openai'})
 expect(card.c[1].p.text).toBe('Checked the result.')
 expect(card.c[2].c[0].p.actions.click).toBe('tray.open='+id)
})

test('native omp keeps delegation cards after their turns when tools move into folds or disappear',()=>{
 const first=workerId,second='w_fedcba9876543210'
 const {p,injected,workers}=setup([w(first,'running')])
 const ui=wireTree()
 const flush=()=>{for(const frame of injected.splice(0))ui.apply(frameOps(frame))}
 const send=(s:number,ops:any[])=>{ui.apply(ompOps(p,s,ops));flush()}
 const add=(id:string,p:Record<string,unknown>,before:string|null=null)=>['add',id,'main',before,{id,k:'col',p}]
 const delegate=(id:string,worker:string)=>['add',id,'main',null,{
  id,k:'tool',p:{role:'omp.tool.delegate_task'},c:[{id:id+'/result',k:'rows',p:{lines:[`delegate_task worker_id=${worker}`]}}],
 }]
 const firstCard='orch.agent.wrap.'+first,secondCard='orch.agent.wrap.'+second
 ompOpen(p)
 send(1,[...ompMount,add('main/0',{role:'omp.welcome.block'}),userPrompt('main/3','Find cats')])
 send(2,[delegate('main/4',first)])
 expect(ui.children('main')).toEqual(['main/0','main/3','main/4',firstCard])
 send(3,[add('main/5',{title:'Worked for 1m 03s'},'main/4'),['move','main/4','main/5',null]])
 expect(ui.children('main')).toEqual(['main/0','main/3','main/5',firstCard])
 expect(ui.nodes.get(firstCard)?.parent).toBe('main')
 send(4,[['del','main/4'],add('main/6',{role:'omp.assistant'})])
 expect(ui.children('main')).toEqual(['main/0','main/3','main/5','main/6',firstCard])
 send(5,[userPrompt('main/7','Find dogs'),delegate('main/8',second),['del','main/8'],
  add('main/9',{title:'Worked for 5s'}),userPrompt('main/10','New turn')])
 workers.push(w(second,'done'));p.workersUpdated();flush()
 expect(ui.children('main')).toEqual(['main/0','main/3','main/5','main/6',firstCard,'main/7','main/9',secondCard,'main/10'])
})

test('tray insertion before dock.composer with urgent-first ordering',()=>{
 const{p,injected}=setup();const frame=apc('f',{sf:'acp',s:41,ops:[['add','dock.composer','dock',null,{id:'dock.composer'}]]})
 const out=p.output(Buffer.from(frame));expect(Buffer.from(out).toString()).toBe(frame)
 expect(injected).toHaveLength(1);expect(injected[0]).toContain('"s":42');expect(injected[0]).toContain('["add","orch.tray","dock","dock.composer"')
 expect(frameOps(injected[0])[1]).toEqual(['add','orch.hud.activity','dock','orch.tray',{
  id:'orch.hud.activity',k:'row',p:{role:'omp.hud.activity'},c:[]
 }])
 expect(injected[0].indexOf('orch.tray.a')).toBeLessThan(injected[0].indexOf('orch.tray.b'))
})
test('avatar stylesheet follows the first composer frame and is scoped to each ACP surface',()=>{
 const written:string[]=[]
 const p=new TspProxy({workers:()=>[w('a','running')],action:()=>{}},frame=>writer.writeInjected(frame))
 const writer=createInjectionWriter(p,frame=>written.push(frame))
 const output=(chunk:string)=>{
  writer.beginChild()
  const child=p.output(Buffer.from(chunk)).toString()
  if(child)written.push(child)
  writer.endChild()
 }
 const open=apc('o',{id:'acp'}),first=apc('f',{sf:'acp',s:1,ops:[]})
 output(open)
 output(first)
 expect(written).toEqual([open,first])
 const composer=apc('f',{sf:'acp',s:2,ops:[composerMount]})
 output(composer.slice(0,-1))
 p.refreshTray()
 expect(written).toEqual([open,first])
 output(composer.slice(-1))
 expect(written[2]).toBe(composer)
 expect(written[3]).toStartWith('\x1b_tsp;s;')
 expect(JSON.parse(written[3].slice(8,-2))).toEqual({sf:'acp',name:'orch-avatars',css:
  '[data-role="orch.agent.wrap"] { align-items: flex-start; gap: 8px; }\n'+
  '[data-role="orch.agent.wrap"] > .sf-avatar { margin-top: 4px; flex-shrink: 0; }\n'+
  '[data-role="orch.agent.wrap"] > .sf-agent { flex: 1; min-width: 0; }\n'+
  '[data-role="orch.agent.wrap"] .sf-agent-g { display: none; }\n'+
  '[data-role="orch.avatar"].logo .av-face { background: transparent; border: none; box-shadow: none; padding: 0; }\n'+
  '[data-role="orch.avatar"].logo .av-face svg, [data-role="orch.avatar"].logo .av-face .ico { width: 100%; height: 100%; }'
 })
 expect(JSON.parse(written[4].slice(8,-2)).s).toBe(3)
 const styles=()=>written.filter(frame=>frame.startsWith('\x1b_tsp;s;'))
 output(apc('f',{sf:'acp',s:3,ops:[['add','main','acp',null,{id:'main',k:'col'}]]}))
 p.refreshTray()
 expect(styles()).toHaveLength(1)
 output(apc('x',{id:'acp'}))
 output(apc('o',{id:'acp',adopt:true}))
 output(composer)
 expect(styles()).toHaveLength(1)
 output(open)
 expect(styles()).toHaveLength(1)
 output(composer)
 expect(styles()).toEqual([written[3],written[3]])
})
test('quiet and hidden tray transitions are represented',()=>{
 expect(trayNode([]).p.hidden).toBe(true)
 expect(trayNode([w('x','done')]).p.quiet).toBe(true)
 expect(trayNode([w('x','running')]).p.quiet).toBe(false)
})
test('the tray activity row remains mounted until the worker list is empty',()=>{
 const {p,injected,workers}=setup([])
 const activity='orch.hud.activity'
 acpOps(p,1,[composerMount])
 expect(frameOps(injected[0]).some(op=>op[1]===activity)).toBe(false)
 workers.push(w('x','running'))
 p.workersUpdated()
 expect(frameOps(injected.at(-1)!)).toContainEqual(['add',activity,'dock','orch.tray',{
  id:activity,k:'row',p:{role:'omp.hud.activity'},c:[]
 }])
 workers[0].status='done'
 p.workersUpdated()
 const settled=frameOps(injected.at(-1)!)
 expect(settled).toContainEqual(['set','orch.tray',{quiet:true}])
 expect(settled.some(op=>op[1]===activity)).toBe(false)
 workers.length=0
 p.workersUpdated()
 const empty=frameOps(injected.at(-1)!)
 expect(empty).toContainEqual(['del',activity])
 expect(empty.find(op=>op[0]==='add'&&op[1]==='orch.tray')?.[4].p.hidden).toBe(true)
})

const userPrompt=(id:string,text:string,p:Record<string,string>={role:'omp.user'})=>['add',id,'main',null,{
 id,k:'card',p,c:[
  {id:id+'.tools',k:'row',p:{role:'omp.user.tools'},c:[{id:id+'.dot',k:'text',p:{text:'·'}}]},
  {id:id+'.bubble',k:'card',c:[resultNode(id+'.text',text)]}
 ]
}]
test('a coordinator wake becomes a native receipt and Open preserves the hidden ACP prompt',()=>{
 const worker={...w(workerId,'done'),name:'BrokerWorkflow',summary:'Verified the stream.'}
 const {p,injected}=setup([worker])
 const receiptId='orch.receipt.wake.0'
 const wake=userPrompt('wake','Worker '+workerId+' done: Broker reviewed. Verified the stream. Use read_worker("'+workerId+'") for details.')
 const ops=acpOps(p,1,[composerMount,wake])
 expect(ops).toContainEqual(wake)
 expect(ops).toContainEqual(['set','wake',{hidden:true}])
 expect(ops).toContainEqual(['add',receiptId,'main','wake',{
  id:receiptId,k:'col',p:{role:'omp.fleet.receipt',ref:workerId,status:'done',hidden:false},c:[
   {id:receiptId+'.head',k:'row',p:{role:'omp.fleet.receipt.head'},c:[
    {id:receiptId+'.av',k:'avatar',p:{role:'orch.avatar',icon:'provider:openai',text:'BrokerWorkflow',seed:'codex',size:'xs',status:'success',title:'BrokerWorkflow'}},
    {id:receiptId+'.name',k:'text',p:{role:'omp.fleet.receipt.name',text:'BrokerWorkflow'}},
    {id:receiptId+'.verb',k:'text',p:{role:'omp.fleet.receipt.verb',text:'finished'}},
    {id:receiptId+'.meta',k:'text',p:{role:'omp.fleet.receipt.meta',text:'gpt-6.2-sol · 19.7s · 15 tools'}},
   ]},
   {id:receiptId+'.line',k:'text',p:{role:'omp.fleet.receipt.line',text:'Broker reviewed'}},
   {id:receiptId+'.acts',k:'row',p:{role:'omp.fleet.receipt.acts'},c:[
    {id:receiptId+'.open',k:'button',p:{text:'Open',actions:{click:'tray.open='+workerId}}}
   ]},
  ]
 }])
 const showWake=['set','wake',{hidden:false}]
 expect(acpOps(p,2,[showWake])).toEqual([showWake,['set','wake',{hidden:true}]])
 expect(p.input(oscEvent({ev:'action',id:receiptId+'.open',act:'tray.open='+workerId})).length).toBe(0)
 expect(frameOps(injected.at(-1)!)).toContainEqual(['set',receiptId,{hidden:true}])
 p.exitWorkerChat()
 const restored=frameOps(injected.at(-1)!)
 expect(restored).toContainEqual(['set',receiptId,{hidden:false}])
 expect(restored).toContainEqual(['set','wake',{hidden:true}])
})

test('coalesced wakes mount in order with fallback metadata and stay hidden in the worker view',()=>{
 const {p,injected}=setup([{...w(workerId,'done'),summary:'Reviewed the renderer.'}])
 const missing='w_fedcba9876543210'
 acpOps(p,1,[composerMount])
 void p.openWorkerChat(workerId)
 const text=[
  'Worker '+workerId+' finished dispatch d_1 without report_done. Saved excerpt.',
  'Worker '+missing+' failed: Renderer exited. Full error details.',
  'Worker '+missing+' stopped. Cancelled by the coordinator.',
  'Worker '+missing+' asks: Which renderer? Use reply_to_worker("q_1", answer).'
 ].join('\n\n---\n\n')
 const ops=acpOps(p,2,[userPrompt('wake',text)])
 const base='orch.receipt.wake.'
 const mounts=ops.filter(op=>op[0]==='add'&&op[1].startsWith(base)).reverse()
 expect(mounts.map(op=>op.slice(1,4))).toEqual([
  [base+'0','main',base+'1'],[base+'1','main',base+'2'],[base+'2','main',base+'3'],[base+'3','main','wake']
 ])
 expect(mounts.map(op=>op[4].p)).toEqual([
  {role:'omp.fleet.receipt',ref:workerId,status:'done',hidden:true},
  {role:'omp.fleet.receipt',ref:missing,status:'failed',hidden:true},
  {role:'omp.fleet.receipt',ref:missing,status:'stopped',hidden:true},
  {role:'omp.fleet.receipt',ref:missing,status:'done',hidden:true}
 ])
 expect(mounts.map(op=>op[4].c[1].p.text)).toEqual([
  'Reviewed the renderer.','Renderer exited','Cancelled by the coordinator.','Which renderer?'
 ])
 expect(mounts.slice(1).map(op=>op[4].c[0].c.map((node:any)=>node.p.text))).toEqual([
  ['▲',missing,'failed'],['■',missing,'stopped'],['✓',missing,'asked']
 ])
 p.exitWorkerChat()
 const restored=frameOps(injected.at(-1)!)
 for(const mount of mounts)expect(restored).toContainEqual(['set',mount[1],{hidden:false}])
 expect(restored).toContainEqual(['set','wake',{hidden:true}])
})

for(const kind of ['append','replace','add','set'])test('wake text arriving via descendant '+kind+' replaces the prompt',()=>{
 const {p}=setup([])
 const text='Worker '+workerId+' done: Review complete.'
 const initial=userPrompt('wake',kind==='append'?text.slice(0,11):'',{chatPart:'prompt'})
 expect(acpOps(p,1,[initial])).toEqual([initial])
 const change=kind==='add'?['add','wake.new','wake.bubble',null,resultNode('wake.new',text)]
  :kind==='set'?['set','wake.text',{text}]
  :['text','wake.text',kind,kind==='append'?text.slice(11):text]
 const ops=acpOps(p,2,[change])
 expect(ops).toContainEqual(['set','wake',{hidden:true}])
 expect(ops.at(-1)?.[4].c[1].p.text).toBe('Review complete')
 const second='Worker w_fedcba9876543210 finished dispatch d_2 without report_done. Verified.'
 const coalesced=acpOps(p,3,[['text',kind==='add'?'wake.new':'wake.text','append','\n\n---\n\n'+second]])
 expect(coalesced.filter(op=>op[0]==='add').map(op=>op[1])).toEqual(['orch.receipt.wake.1'])
 expect(coalesced.at(-1)?.[4].c[1].p.text).toBe('Verified.')
 expect(acpOps(p,4,[['del','wake']])).toEqual([['del','wake'],['del','orch.receipt.wake.0'],['del','orch.receipt.wake.1']])
})

test('normal human prompts and quoted wake reports keep their original bubbles',()=>{
 const {p}=setup([])
 const normal=userPrompt('human','Check whether Worker '+workerId+' finished.')
 const quote=userPrompt('quote','Explain this receipt:\n\n---\n\nWorker '+workerId+' done: Reviewed.')
 const assistant=['add','reply','main',null,{id:'reply',k:'md',p:{role:'omp.assistant',text:'Worker '+workerId+' done.'}}]
 expect(acpOps(p,1,[normal,quote,assistant])).toEqual([normal,quote,assistant])
 const unlabelled=['add','plain','main',null,resultNode('plain','Worker '+workerId+' done: Reviewed.')]
 expect(acpOps(p,2,[unlabelled])).toContainEqual(['set','plain',{hidden:true}])
})
test('tray cards expose native metadata, tool spans, and failed-worker actions',()=>{
 const running={...w('running','running'),name:'Tern\nIntegration',doing:'Read tsp-proxy.ts',stats:'8%'}
 const done={...w('done','done'),doing:undefined,summary:'Reviewed the code'}
 const failed={...w('failed','failed'),doing:'tern-orchestration: report_done',error:'Worker exited'}
 const [bad,active,ok]=trayNode([running,done,failed]).c
 for(const card of [active,ok]){
  expect(card.c.some((n:any)=>n.p.role==='omp.tray.acts')).toBe(false)
  const meta=card.c.find((n:any)=>n.p.role==='omp.tray.meta')
  expect(meta.c.map((n:any)=>n.p.text)).toEqual(['gpt-6.2-sol · xhigh',card===active?'8%':'2%'])
 }
 const role=(card:any,name:string)=>card.c.find((n:any)=>n.p.role===`omp.tray.${name}`)
 expect(role(bad,'why').p.text).toBe('Worker exited')
 expect(role(bad,'acts').c[0].p).toMatchObject({text:'Result',actions:{click:'tray.thread=failed'}})
 expect(role(bad,'doing').p.spans).toEqual([{t:'report_done',s:'strong'}])
 expect(role(active,'doing').p).toMatchObject({wrap:'none',spans:[{t:'Read ',s:'strong'},{t:'tsp-proxy.ts'}]})
 expect(role(active,'head').c[1].p).toMatchObject({text:'Tern Integration',wrap:'none'})
 expect(role(active,'head').c[2]).toMatchObject({k:'elapsed',p:{role:'omp.tray.time',age:19700}})
 expect(role(ok,'head').c[2].p).toMatchObject({stopped:19700})
 expect(role(active,'head').c[3].c[1]).toEqual({id:'running.gear',k:'icon',p:{name:'gear'}})
})

test('tray and peek avatars show the provider icon and status for every worker state',()=>{
 for(const [status,agent,icon,tone] of [
  ['queued','codex','provider:openai','pending'],
  ['running','claude','provider:anthropic','pending'],
  ['done','copilot','provider:github-copilot','success'],
  ['failed','agy','provider:google-antigravity','error'],
  ['stopped','cursor','provider:cursor','warning']
 ] as const){
  const [card,peek]=trayNode([{...w('worker',status),agent}],'worker').c
  expect(card.p.status).toBe(status)
  expect(card.c[0].c[0]).toMatchObject({id:'worker.av',k:'avatar',p:{icon,size:'xs',status:tone}})
  expect(peek.c[0].c[0]).toMatchObject({id:'orch.tray.peek.av',k:'avatar',p:{icon,size:'sm',status:tone}})
 }
})

test('delegate subtree becomes a live native agent while ACP retains the original tool',()=>{
 const worker={...w(workerId,'running'),name:'WorkerRuntime',mode:'read-only',contextPct:8,tokens:2048,task:`Review\n${'TSP '.repeat(36)}`}
 const {p,injected}=setup([worker])
 const tool='main.e3.t1',result=`${tool}.result`,agent=`orch.agent.${workerId}`,wrap=`orch.agent.wrap.${workerId}`
 const rendered=acpOps(p,1,[['add',tool,'main',null,delegation(tool,[resultNode(result,`{"worker_id":"${workerId}"}`)])],
  ['add','dock.composer','dock',null,{id:'dock.composer'}]])
 expect(rendered).toContainEqual(['set',tool,{hidden:true}])
 expect(rendered.some(([op,id])=>op==='del'&&id===tool)).toBe(false)
 const mount=rendered.find(([op,id])=>op==='add'&&id===wrap)
 expect(mount.slice(2,4)).toEqual(['main',tool])
 expect(mount[4]).toMatchObject({id:wrap,k:'row',p:{role:'orch.agent.wrap',align:'start',gap:'xs',hidden:false}})
 const [avatar,nativeAgent]=mount[4].c
 expect(avatar).toEqual({id:`${agent}.av`,k:'avatar',p:{role:'orch.avatar',icon:'provider:openai',text:'WorkerRuntime',seed:'codex',size:'sm',status:'pending',title:'WorkerRuntime'}})
 expect(nativeAgent).toMatchObject({id:agent,k:'agent',p:{name:'WorkerRuntime',agent:'codex',status:'running',model:'gpt-6.2-sol',thinking:'thinkingXhigh',
  badges:[{text:'read-only'},{text:'background'}],stats:{tools:15,context:0.08,age:19700},tool:{name:'Grep',intent:'shader'},collapsible:true,collapsed:true,hidden:false}})
 expect(nativeAgent.p.stats.tokens).toBeUndefined()
 expect(nativeAgent.p.task).toStartWith('Review TSP')
 expect(nativeAgent.p.task.length).toBeLessThanOrEqual(120)
 expect(nativeAgent.c[0].p.text).toBe(worker.task)
 expect(nativeAgent.c[1].c[0].p.actions.click).toBe(`tray.open=${workerId}`)

 const originalUpdates=[['set',tool,{status:'done',hidden:false}],['text',result,'append','\nSuccess'],['settle',tool]]
 expect(acpOps(p,2,originalUpdates)).toEqual([originalUpdates[0],['set',tool,{hidden:true}],...originalUpdates.slice(1)])
 Object.assign(worker,{elapsedMs:41000,doing:'Read tsp-proxy.ts',contextPct:130,toolCount:18})
 p.workersUpdated()
 expect(frameOps(injected.at(-1)!)).toContainEqual(['set',agent,{stats:{tools:18,context:1,age:19700},tool:{name:'Read',intent:'tsp-proxy.ts'}}])
 Object.assign(worker,{status:'done',elapsedMs:44900,summary:'Reviewed the worker runtime.',contextPct:undefined})
 p.workersUpdated()
 const settled=frameOps(injected.at(-1)!)
 expect(settled).toContainEqual(['set',agent,{status:'done',stats:{tools:18,tokens:2048,took:44900},tool:null}])
 expect(settled).toContainEqual(['set',`${agent}.body`,{text:'Reviewed the worker runtime.'}])
 expect(settled).toContainEqual(['set',`${agent}.av`,{status:'success'}])
 Object.assign(worker,{agent:'claude'});p.workersUpdated()
 expect(frameOps(injected.at(-1)!)).toContainEqual(['set',agent,{agent:'claude'}])
 expect(frameOps(injected.at(-1)!)).toContainEqual(['set',`${agent}.av`,{icon:'provider:anthropic',seed:'claude'}])
 const turn='main.turn'
 expect(acpOps(p,3,[['add',turn,'main',null,{id:turn,k:'col'}],['move',tool,turn,null]])).toContainEqual(['move',wrap,turn,tool])
 expect(acpOps(p,4,[['del',tool]])).toEqual([['del',tool],['del',wrap]])
})

for(const kind of ['append','replace','add','set'])test(`delegate worker id arriving via descendant ${kind} mounts the inline agent`,()=>{
 const {p,injected,workers}=setup([])
 const turn='main.turn',tool=`${turn}.tool`,result=`${tool}.result`,wrap=`orch.agent.wrap.${workerId}`
 const initial=kind==='append'?'worker_id: "w_0123':''
 const original=[['add',turn,'main',null,{id:turn,k:'col',c:[delegation(tool,kind==='add'?[]:[resultNode(result,initial)],'card')]}]]
 expect(acpOps(p,1,original)).toEqual(original)
 const text=`worker_id: "${workerId}"`
 const late=kind==='add'?['add',`${tool}.detail`,tool,null,{id:`${tool}.detail`,k:'card',c:[resultNode(result,text)]}]
  :kind==='set'?['set',result,{text}]:['text',result,kind,kind==='append'?'456789abcdef"':text]
 expect(acpOps(p,2,[late])).toEqual([late,['set',tool,{hidden:true}]])
 workers.push(w(workerId,'queued'));p.workersUpdated()
 const [mount]=frameOps(injected.at(-1)!)
 expect(mount.slice(0,4)).toEqual(['add',wrap,turn,tool])
 expect(mount[4].c[1].p).toMatchObject({status:'pending',stats:{age:19700}})
 const other=`${turn}.other`
 const unrelated=['add',other,turn,null,{id:other,k:'card',p:{title:'tern-orchestration: read_worker'},c:[resultNode(`${other}.out`,text)]}]
 expect(acpOps(p,3,[unrelated])).toEqual([unrelated])
})

function withFoldToolsOverride(value:string|undefined,run:()=>void){
 const previous=process.env.TERN_ORCH_FOLD_TOOLS
 if(value===undefined)delete process.env.TERN_ORCH_FOLD_TOOLS
 else process.env.TERN_ORCH_FOLD_TOOLS=value
 try{run()}finally{
  if(previous===undefined)delete process.env.TERN_ORCH_FOLD_TOOLS
  else process.env.TERN_ORCH_FOLD_TOOLS=previous
 }
}

test('Fold work resolves the current Tern setting, legacy fallback and default',()=>{
 const config=mkdtempSync(join(tmpdir(),'tern-fold-work-'))
 const settings=ternSettingsPath({TERN_CONFIG_DIR:config})
 try{
  expect(ternSettingsPath({})).toBe(defaultSettingsPath())
  expect(settings).toBe(join(config,'settings.json'))
  expect(readFoldWorkSetting(settings)).toBe(true)
  const cases:[unknown,boolean][]=[
   [{surface_fold_work:false,surface_fold:true},false],
   [{surface_fold_work:true,surface_fold:false},true],
   [{surface_fold:false},false],
   [{surface_fold_work:'true',surface_fold:false},false],
   [{},true],
   [null,true],
  ]
  for(const [content,enabled] of cases){
   writeFileSync(settings,JSON.stringify(content))
   expect(readFoldWorkSetting(settings)).toBe(enabled)
  }
  writeFileSync(settings,'{')
  expect(readFoldWorkSetting(settings)).toBe(true)
 }finally{rmSync(config,{recursive:true,force:true})}
})

test('ACP tools fold and open on error or approval without rewriting other updates',()=>{
 withFoldToolsOverride(undefined,()=>{
  const {p}=setup([],undefined,()=>true)
  const tool=(id:string,props:object)=>({id,k:'tool',p:props})
  const read=tool('read',{title:'Read',status:'running',collapsed:false,preview:['Showing lines 1-150']})
  const mcp=tool('mcp',{title:'call_mcp_tool',status:'running',preview:['Output stored at file:///result.json']})
  const error=tool('error',{status:'error',collapsed:false,preview:['Read failed']})
  const ask=tool('ask',{status:'ask',preview:['Permission needed']})
  const folded=tool('folded',{status:'done',collapsed:true,preview:['More lines']})
  const orch=tool('orch.chat.test.tool',{status:'running'})
  const overlay=tool('overlay.tool',{status:'running'})
  const nodeWithoutProps={id:'read.bare',k:'tool'}
  const main={id:'main',k:'col',c:[{id:'turn',k:'col',c:[read,error,ask,folded,orch,nodeWithoutProps]}]}
  const ops=acpOps(p,1,[
   ['add','main','acp',null,main],['add',mcp.id,'turn',null,mcp],['add',overlay.id,'layer',null,overlay]
  ])
  expect(ops[0][4].c[0].c).toEqual([
   {...read,p:{title:'Read',status:'running',collapsible:true,collapsed:true}},error,ask,
   {...folded,p:{status:'done',collapsible:true,collapsed:true}},orch,
   {...nodeWithoutProps,p:{collapsible:true,collapsed:true}}
  ])
  expect(ops[1][4]).toEqual({...mcp,p:{title:'call_mcp_tool',status:'running',collapsible:true,collapsed:true}})
  expect(ops[2][4]).toEqual(overlay)
  const done=['set',read.id,{status:'done'}]
  const statusText=['set',mcp.id,{target:'result.json'}]
  const text=['text',read.id,'append','output']
  expect(acpOps(p,2,[done,statusText,text])).toEqual([done,statusText,text])
  expect(acpOps(p,3,[
   ['set',read.id,{status:'error'}],['set',mcp.id,{status:'ask',collapsed:true}],
   ['set',orch.id,{status:'error'}],['set',overlay.id,{status:'ask'}]
  ])).toEqual([
   ['set',read.id,{status:'error',collapsed:false}],['set',mcp.id,{status:'ask',collapsed:false}],
   ['set',orch.id,{status:'error'}],['set',overlay.id,{status:'ask'}]
  ])
  expect(acpOps(p,4,[['set',read.id,{status:'error',title:'Could not read'}]])).toEqual([
   ['set',read.id,{status:'error',title:'Could not read'}]
  ])
  expect(acpOps(p,5,[
   ['set',folded.id,{preview:['More lines'],collapsed:true}],
   ['set',folded.id,{preview:['Still more lines'],collapsed:false}],
   ['set',mcp.id,{preview:['Permission needed'],collapsed:false}],
   ['set',mcp.id,{status:'done',preview:['Result'],collapsed:false}],
  ])).toEqual([
   ['set',folded.id,{preview:null,collapsed:true}],
   ['set',folded.id,{preview:null,collapsed:true}],
   ['set',mcp.id,{preview:['Permission needed'],collapsed:false}],
   ['set',mcp.id,{status:'done',preview:null,collapsed:true}],
  ])
 })
})

test('ACP folding uses the callback unless the environment overrides it',()=>{
 const cases:[string|undefined,boolean,boolean][]=[
  [undefined,false,false],['invalid',true,true],['0',true,false],['1',false,true],
 ]
 for(const [override,setting,enabled] of cases)withFoldToolsOverride(override,()=>{
  const {p,injected}=setup([],undefined,()=>setting)
  const add=['add','tool','main',null,{id:'tool',k:'tool',p:{title:'Read',collapsed:false,preview:['Showing lines 1-150']}}]
  const update=['set','tool',{status:'done',preview:['More lines'],collapsed:false}]
  const ask=['set','tool',{status:'ask'}]
  const foldedAdd=['add','tool','main',null,{id:'tool',k:'tool',p:{title:'Read',collapsible:true,collapsed:true}}]
  const foldedUpdate=['set','tool',{status:'done',preview:null,collapsed:true}]
  expect(acpOps(p,1,[add,update])).toEqual(enabled?[foldedAdd,foldedUpdate]:[add,update])
  if(override==='0'||override==='1'){
   p.setFoldTools(!enabled)
   expect(injected).toHaveLength(0)
  }
  expect(acpOps(p,2,[ask])).toEqual([enabled?['set','tool',{status:'ask',collapsed:false}]:ask])
 })
})

test('live Fold work changes update visible tools and their previews in one frame',()=>{
 withFoldToolsOverride(undefined,()=>{
  const {p,injected}=setup([w(workerId,'running')],undefined,()=>true)
  const add=(id:string,parent:string,props:object)=>['add',id,parent,null,{id,k:'tool',p:props}]
  const delegate=delegation('delegate',[resultNode('delegate.result',`{"worker_id":"${workerId}"}`)])
  const initial=acpOps(p,1,[
   ['add','turn','main',null,{id:'turn',k:'col'}],
   add('read','turn',{preview:['Initial']}),add('bare','turn',{}),
   add('error','turn',{status:'error',preview:['Failed']}),add('ask','turn',{status:'ask',preview:['Approval']}),
   add('hidden','turn',{preview:['Hidden']}),add('overlay','layer',{preview:['Overlay']}),
   ['add','delegate','main',null,delegate],
  ])
  expect(initial).toContainEqual(['set','delegate',{hidden:true}])
  expect(acpOps(p,2,[['set','read',{preview:['Latest folded output']}],['set','hidden',{hidden:true}]])).toContainEqual(['set','read',{preview:null}])
  p.setFoldTools(false)
  expect(injected).toHaveLength(1)
  expect(frameOps(injected[0])).toEqual([
   ['set','read',{collapsed:false,preview:['Latest folded output']}],['set','bare',{collapsed:false}],
  ])
  p.setFoldTools(false)
  expect(injected).toHaveLength(1)
  const update=['set','read',{preview:['Latest unfolded output']}]
  expect(acpOps(p,3,[update])).toEqual([update])
  p.setFoldTools(true)
  expect(injected).toHaveLength(2)
  expect(frameOps(injected[1])).toEqual([
   ['set','read',{collapsible:true,collapsed:true,preview:null}],['set','bare',{collapsible:true,collapsed:true}],
  ])
  p.setFoldTools(false)
  expect(frameOps(injected[2])).toContainEqual(['set','read',{collapsed:false,preview:['Latest unfolded output']}])
 })
})

test('a Fold work toggle crossing a split ACP frame uses the completed update and a later sequence',()=>{
 withFoldToolsOverride(undefined,()=>{
  const {p,injected}=setup([],undefined,()=>true)
  acpOps(p,1,[['add','read','main',null,{id:'read',k:'tool',p:{preview:['Initial']}}]])
  const frame=apc('f',{sf:'acp',s:2,ops:[['set','read',{preview:['Latest']}]]})
  p.output(Buffer.from(frame.slice(0,-2)))
  p.setFoldTools(false)
  expect(injected).toHaveLength(0)
  expect(frameOps(p.output(Buffer.from(frame.slice(-2))))).toEqual([['set','read',{preview:null}]])
  expect(injected).toEqual([trayFrame(3,[['set','read',{collapsed:false,preview:['Latest']}]])])
 })
})
test('OSC877 orch actions intercepted and non-orch passthrough preserved',()=>{
 const{p,injected,actions}=setup([w('w1','running')])
 const osc=(x:any)=>`\x1b]877;tsp;e;${JSON.stringify(x)}\x1b\\`
 const input=Buffer.concat([Buffer.from('abc'),Buffer.from(osc({ev:'action',id:'orch.tray.w1',act:'tray.stop=w1'})),Buffer.from(osc({ev:'action',id:'dock.composer',act:'click'}))])
 const out=p.input(input).toString();expect(out).toContain('abc');expect(out).toContain('dock.composer');expect(out).not.toContain('tray.stop')
 expect(actions).toEqual([['tray.stop','w1']])
})
test('peek, dismiss, kill and tape handling',()=>{
 const{p,injected,actions}=setup([w('w1','running')])
 const osc=(x:any)=>`\x1b]877;tsp;e;${JSON.stringify(x)}\x1b\\`
 p.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[['add','dock.composer','dock',null,{id:'dock.composer'}]]})));injected.length=0
 p.input(Buffer.from(osc({ev:'action',id:'orch.tray.w1',act:'tray.peek'})))
 expect(injected.at(-1)).toContain('omp.tray.peek');expect(injected.at(-1)).not.toContain('orch.overlay.worker')
 p.input(Buffer.from(osc({ev:'action',id:'orch.tray.w1',act:'tray.kill=w1'})))
 p.input(Buffer.from(osc({ev:'action',id:'orch.tray.w1',act:'tray.dismiss=w1'})))
 p.input(Buffer.from(osc({ev:'action',id:'orch.tape',act:'fleet.tape=on'})))
 expect(actions).toContainEqual(['tray.kill','w1']);expect(actions).toContainEqual(['tray.dismiss','w1']);expect(injected.at(-1)).toContain('omp.tape')
})

test('worker chat mounts in main, streams in place, switches workers and restores MAIN',async()=>{
 const detail=(id:string):WorkerView=>({
  worker:{...w(id,'done'),windowKey:'window',pane:'p',cwd:'.',mode:'full-access',dismissed:false,createdAt:1,updatedAt:20,settledAt:20,summary:'Reviewed the result.',reportPath:'review.md',filesModified:['src/a.ts'],tokens:1200,contextPct:3},
  dispatches:[{id:'d',workerId:id,task:`Review ${id}`,status:'done',createdAt:2,reported:true}],
  tools:[{id:1,workerId:id,dispatchId:'d',label:'Read',target:'src/a.ts',t0:5,t1:6,state:'ok',output:'const x = 1'}],
  transcript:[{id:1,workerId:id,dispatchId:'d',kind:'thought',text:'Check inputs.',createdAt:3},
   {id:2,workerId:id,dispatchId:'d',kind:'message',text:'**Verified** the result.',createdAt:6}]
 })
 const a=detail('a'),b=detail('b'),wrap=`orch.agent.wrap.${workerId}`
 const{p,injected}=setup([w('a','done'),w('b','done'),w(workerId,'done')],async id=>id==='a'?a:b)
 const event=(act:string,value?:string,id='orch.tray')=>p.input(Buffer.from(apc('e',{ev:'action',id,act,value})))
 const frame=(s:number,ops:any[])=>apc('f',{sf:'acp',s,ops})
 const ops=(s:string)=>JSON.parse(s.slice(8,-2)).ops as any[]
 p.output(Buffer.from(frame(1,[
  ['add','main','acp',null,{id:'main',k:'col',c:[{id:'intro',k:'text',p:{text:'MAIN'}}]}],
  ['add','main.reply','main',null,{id:'main.reply',k:'text',p:{text:'Agy'}}],
  ['add','main.hidden','main',null,{id:'main.hidden',k:'text',p:{hidden:true}}],
  ['add','main.delegate','main',null,delegation('main.delegate',[resultNode('main.delegate.result',`worker_id: ${workerId}`)])],
  composerMount
 ])))
 event('tray.peek','a')
 event('fleet.tape','on')
 injected.length=0
 expect(event('tray.open','a')).toHaveLength(0)
 await Bun.sleep(0)
 expect(injected).toHaveLength(2)
 const opened=injected.flatMap(ops)
 expect(opened.some(op=>op[1]==='orch.worker.view')).toBe(false)
 expect(opened).not.toContainEqual(['del','orch.composer.focus'])
 for(const id of ['intro','main.reply','main.hidden'])expect(opened).toContainEqual(['set',id,{hidden:true}])
 expect(opened).toContainEqual(['set',wrap,{hidden:true}])
 expect(opened).toContainEqual(['del','orch.overlay.tape'])
 const mounted=opened.filter(([op,id])=>op==='add'&&id.startsWith('orch.chat.')).reverse()
 const nodes=mounted.map(op=>op[4])
 expect(nodes.map(n=>[n.k,n.p.role])).toEqual([['col','omp.status-block'],['col','omp.user'],['col','omp.assistant'],['tool',undefined],['col','omp.assistant'],['card',undefined]])
 expect(mounted.map(op=>op.slice(2,4))).toEqual(nodes.map((_,i)=>['main',nodes[i+1]?.id??null]))
 expect(nodes[0].c[0].c[0]).toMatchObject({id:'orch.chat.a.av',k:'avatar',p:{role:'orch.avatar',icon:'provider:openai',size:'sm',status:'success'}})
 expect(nodes[1].c[0].c[0].p.text).toBe('Review a')
 expect(nodes[2].p.chatPart).toBe('reply')
 expect(nodes[2].c).toMatchObject([{k:'section',p:{role:'omp.thinking',chatPart:'thought',took:2,collapsible:true,collapsed:true}}])
 expect(nodes[3].p).toMatchObject({collapsible:true,collapsed:true,took:1})
 expect(nodes[3].c[0].p.text).toBe('const x = 1')
 expect(nodes[4].c[0].p.text).toBe('**Verified** the result.')
 expect(nodes[4].p.chatPart).toBe('reply')
 expect(nodes[5].p.head).toBe('Report · done')
 expect(JSON.stringify(nodes[5])).toContain('review.md')
 const focus=opened.find(op=>op[0]==='add'&&op[1]==='orch.composer.focus')!
 expect(focus.slice(2,4)).toEqual(['dock.composer','dock.composer.line'])
 expect(focus[4].c[0].p.text).toBe('a')
 expect(opened).toContainEqual(['set','dock.composer.line',{hidden:true}])
 expect(opened).toContainEqual(['set','dock.composer.bar',{hidden:true}])
 const line=opened.find(op=>op[0]==='add'&&op[1]==='orch.worker.line')!
 expect(line.slice(2,4)).toEqual(['dock.composer','dock.composer.line'])
 expect(line[4]).toMatchObject({k:'row',p:{role:'omp.composer.line',composerPart:'fold-row'},c:[{
  id:'orch.worker.input',k:'editor',p:{text:'',cursor:0,maxLines:8,readonly:false,sendable:false,placeholder:'Message a (same session) · Enter send · Esc Main'}
 }]})
 const bar=opened.find(op=>op[0]==='add'&&op[1]==='orch.worker.bar')!
 expect(bar.slice(2,4)).toEqual(['dock.composer','dock.composer.line'])
 expect(bar[4].p).toMatchObject({role:'omp.composer.bar',composerPart:'bar'})
 expect(bar[4].c.map((node:any)=>node.p.text)).toEqual(['a · gpt-6.2-sol · xhigh · done','Send','Main'])
 expect(opened.indexOf(focus)).toBeLessThan(opened.indexOf(line))
 expect(opened.indexOf(line)).toBeLessThan(opened.indexOf(bar))
 expect(opened).toContainEqual(['focus','orch.worker.input'])
 expect(opened.find(op=>op[0]==='set'&&op[1]==='orch.tray')?.[2]).toMatchObject({quiet:false,focus:1,peek:null})

 const next=p.output(Buffer.from(frame(2,[['add','late','main',null,{id:'late',k:'text',p:{text:'Background'}}],['del','main.reply']]))).toString()
 expect(ops(next)).toContainEqual(['set','late',{hidden:true}])
 a.transcript[1].text+=' Live chunk.'
 p.workerDirty('a')
 await Bun.sleep(0)
 expect(ops(injected.at(-1)!)).toEqual([['text','orch.chat.a.d.entry.2.text','append',' Live chunk.']])
 a.tools.splice(0,1,{...a.tools[0],id:2,output:undefined})
 p.workerDirty('a')
 await Bun.sleep(0)
 const refreshed=ops(injected.at(-1)!)
 expect(refreshed).toContainEqual(['del','orch.chat.a.d.tool.1'])
 expect(refreshed.find(([op,id])=>op==='add'&&id==='orch.chat.a.d.tool.2')?.slice(2,4)).toEqual(['main','orch.chat.a.d.entry.2'])
 expect(refreshed.find(([op,id])=>op==='add'&&id==='orch.chat.a.d.tool.2')?.[4].p).toMatchObject({collapsible:true,collapsed:true})
 injected.length=0
 event('tray.thread','b')
 await Bun.sleep(0)
 const switched=injected.flatMap(ops)
 expect(switched.filter(([op,id])=>op==='del'&&id.startsWith('orch.chat.')).map(op=>op[1])).toEqual(
  nodes.map(node=>node.id==='orch.chat.a.d.tool.1'?'orch.chat.a.d.tool.2':node.id)
 )
 expect(switched.some(op=>op[0]==='set'&&op[1]==='intro')).toBe(false)
 expect(switched.find(op=>op[0]==='add'&&op[1]==='orch.composer.focus')?.[4].c[0].p.text).toBe('b')
 expect(switched).toContainEqual(['focus','orch.worker.input'])
 event('orch.exit_worker',undefined,'orch.composer.exit')
 const exited=ops(injected.at(-1)!)
 const bIds=switched.filter(([op,id])=>op==='add'&&id.startsWith('orch.chat.b.')).map(op=>op[1]).reverse()
 expect(exited.filter(([op,id])=>op==='del'&&id.startsWith('orch.chat.')).map(op=>op[1])).toEqual(bIds)
 expect(exited.some(([op,id])=>op==='set'&&id.startsWith('orch.chat.'))).toBe(false)
 expect(exited).toContainEqual(['del','orch.composer.focus'])
 expect(exited).toContainEqual(['del','orch.worker.line'])
 expect(exited).toContainEqual(['del','orch.worker.bar'])
 expect(exited).toContainEqual(['set','dock.composer.line',{hidden:false}])
 expect(exited).toContainEqual(['set','dock.composer.bar',{hidden:false}])
 expect(exited).toContainEqual(['focus','dock.composer.line.input'])
 expect(exited).toContainEqual(['set','intro',{hidden:false}])
 expect(exited).toContainEqual(['set','late',{hidden:false}])
 expect(exited).toContainEqual(['set','main.hidden',{hidden:true}])
 expect(exited).toContainEqual(['set','main.delegate',{hidden:true}])
 expect(exited).toContainEqual(['set',wrap,{hidden:false}])
 expect(exited.some(op=>op[1]==='main.reply')).toBe(false)
 expect(Buffer.from(p.input(Buffer.from('MAIN prompt\r'))).toString()).toBe('MAIN prompt\r')
})

test('raw worker keys edit and submit locally in interrupt or queue mode',()=>{
 const{p,injected,workers,sent,actions}=setup([w('a','running'),w('b','done')])
 acpOps(p,1,[composerMount])
 p.openWorkerChat('a')
 const opened=frameOps(injected.at(-1)!)
 const line=opened.find(op=>op[1]==='orch.worker.line')![4]
 expect(line.c[0].p.placeholder).toBe('Message a (interrupts turn) · Enter send · Esc stop')
 const bar=opened.find(op=>op[1]==='orch.worker.bar')![4]
 expect(bar.c.map((node:any)=>node.p.actions?.click)).toEqual([undefined,'orch.worker_send','tray.stop=a','orch.exit_worker'])
 const key=(bytes:string|Uint8Array,text?:string,cursor?:number)=>{
  expect(p.input(typeof bytes==='string'?Buffer.from(bytes):bytes)).toHaveLength(0)
  if(text!==undefined)expect(frameOps(injected.at(-1)!)).toContainEqual(['set','orch.worker.input',{text,cursor}])
 }
 key('ab','ab',2)
 key('\x1b[D','ab',1)
 key('\x1b[C','ab',2)
 key('\x7f','a',1)
 key('\x1b[13;2u','a\n',2)
 key('\x1b[200~paste')
 key('\n💡\x1b[201~','a\npaste\n💡',10)
 key('\x1b[127u','a\npaste\n',8)
 key('\x1b[1~','a\npaste\n',0)
 key('\x1b[3')
 key('~','\npaste\n',0)
 key('\x1b[4~','\npaste\n',7)
 key('\x1b[13;3u\x1b[13;5u\n','\npaste\n\n\n\n',10)
 key('\x1b[120u','\npaste\n\n\n\nx',11)
 const symbol=Buffer.from('🧪')
 key(symbol.subarray(0,2))
 key(symbol.subarray(2),'\npaste\n\n\n\nx🧪',13)
 key('\x1b[13;1u','',0)
 expect(sent).toEqual([['a','paste\n\n\n\nx🧪','interrupt']])
 key('  \r','  ',2)
 expect(sent).toHaveLength(1)
 key('\x15','',0)
 key('a draft','a draft',7)
 key('\x1b[99;5u')
 expect(actions).toEqual([['tray.stop','a']])
 p.openWorkerChat('b')
 key(' b draft ',' b draft ',9)
 p.openWorkerChat('a')
 const restored=frameOps(injected.at(-1)!).find(op=>op[0]==='add'&&op[1]==='orch.worker.line')!
 expect(restored[4].c[0].p).toMatchObject({text:'a draft',cursor:7})
 workers[0].status='done';p.workersUpdated()
 const updated=injected.flatMap(frameOps)
 expect(updated).toContainEqual(['del','orch.worker.stop'])
 expect(updated).toContainEqual(['set','orch.worker.input',{placeholder:'Message a (same session) · Enter send · Esc Main'}])
 key('\x03','',0)
 p.openWorkerChat('b')
 key('\x1b[13;28;13;1;0;1_\x1b[13;28;13;0;0;1_','',0)
 expect(sent.at(-1)).toEqual(['b','b draft','queue'])
 expect(sent).toHaveLength(2)
 key('ab\x1b[37;75;0;1;256;1_\x1b[13;28;13;1;16;1_','a\nb',2)
})

test('Escape interrupts active workers, clears a settled draft, then returns to Main without leaking raw bytes',()=>{
 const{p,injected,workers,actions}=setup([w('a','queued')])
 acpOps(p,1,[composerMount]);p.openWorkerChat('a')
 expect(p.input(Buffer.from('\x1b'))).toHaveLength(0)
 expect(actions).toEqual([['tray.stop','a']])
 workers[0].status='running';p.workersUpdated()
 expect(p.input(Buffer.from('\x1b[27u'))).toHaveLength(0)
 expect(actions).toEqual([['tray.stop','a'],['tray.stop','a']])
 workers[0].status='done';p.workersUpdated()
 expect(p.input(Buffer.from('draft\x1b[27;1u'))).toHaveLength(0)
 expect(frameOps(injected.at(-1)!)).toEqual([['set','orch.worker.input',{text:'',cursor:0}]])
 expect(p.input(Buffer.from('\x1b[27uignored\r'))).toHaveLength(0)
 expect(frameOps(injected.at(-1)!)).toContainEqual(['focus','dock.composer.line.input'])
 expect(Buffer.from(p.input(Buffer.from('\x1b'))).toString()).toBe('\x1b')
})

test('native steer, editor edit and send events target the opened worker while system events still pass through',()=>{
 const{p,injected,sent}=setup([w('a','running')])
 acpOps(p,1,[composerMount])
 const steer=oscEvent({ev:'action',id:'dock.agent',act:'agent.steer',item:'agent',value:'a'})
 expect(p.input(steer.subarray(0,5))).toHaveLength(0)
 expect(p.input(steer.subarray(5))).toHaveLength(0)
 expect(frameOps(injected.at(-1)!)).toContainEqual(['focus','orch.worker.input'])
 const id='orch.worker.input'
 expect(p.input(oscEvent({ev:'edit',id,from:0,to:0,text:'a💡b',cursor:3}))).toHaveLength(0)
 expect(frameOps(injected.at(-1)!)).toEqual([['set',id,{text:'a💡b',cursor:3}]])
 expect(p.input(oscEvent({ev:'edit',id,from:1,to:3,text:'x',cursor:2}))).toHaveLength(0)
 expect(frameOps(injected.at(-1)!)).toEqual([['set',id,{text:'axb',cursor:2}]])
 expect(p.input(oscEvent({ev:'send',id,text:' direct message '}))).toHaveLength(0)
 expect(frameOps(injected.at(-1)!)).toEqual([['set',id,{text:'',cursor:0}]])
 expect(p.input(oscEvent({ev:'edit',id,from:0,to:0,text:'clicked send',cursor:12}))).toHaveLength(0)
 expect(p.input(oscEvent({ev:'action',id:'orch.worker.send',act:'orch.worker_send'}))).toHaveLength(0)
 expect(sent).toEqual([['a','direct message','interrupt'],['a','clicked send','interrupt']])
 const system=Buffer.concat(['resize','hello','theme','visible','features'].map(ev=>oscEvent({ev,id,cols:80,rows:24})))
 expect(Buffer.from(p.input(system))).toEqual(system)
 const ack=Buffer.from('\x1b]877;tsp;r;{"r":"ack","sf":"acp","s":2}\x1b\\')
 expect(Buffer.from(p.input(ack)).toString()).toContain('"s":1')
})

test('coordinator sends pass through while a worker chat is open',()=>{
 const{p,sent}=setup([w(workerId,'done')])
 acpOps(p,1,[composerMount]);p.openWorkerChat(workerId)
 const coordinator='dock.composer.line.input'
 const wake={ev:'send',id:'orch.worker.input',text:`Worker ${workerId} done: Review complete; details attached.`}
 expect(Buffer.from(p.input(oscEvent(wake)))).toEqual(oscEvent({...wake,id:coordinator}))
 const external=oscEvent({ev:'send',id:coordinator,text:'Continue the review.'})
 expect(Buffer.from(p.input(external))).toEqual(external)
 expect(sent).toEqual([])
})

test('a partial worker paste remains local if its worker closes before the terminator',()=>{
 const{p}=setup([w('a','running')])
 acpOps(p,1,[composerMount]);p.openWorkerChat('a')
 expect(p.input(Buffer.from('\x1b[200~partial worker draft'))).toHaveLength(0)
 p.exitWorkerChat()
 expect(p.input(Buffer.from(' remaining bytes\x1b[201~'))).toHaveLength(0)
 expect(Buffer.from(p.input(Buffer.from('Main'))).toString()).toBe('Main')
})

test('long worker transcript frames stay atomic across TSP chunks',()=>{
 const ops=[['text','orch.reply','append','A=1; 🧪 '.repeat(30_000)]]
 const chunks=trayFrame(7,ops).split('\x1b\\').filter(Boolean)
 expect(chunks.length).toBeGreaterThan(1)
 expect(chunks.every(chunk=>Buffer.byteLength(chunk)<65_536)).toBe(true)
 expect(chunks.slice(0,-1).every(chunk=>chunk.startsWith('\x1b_tsp;f;c=orch7;m=1;'))).toBe(true)
 const body=chunks.map(chunk=>chunk.replace(/^\x1b_tsp;f;c=orch7;(m=1;)?/,'')).join('')
 expect(JSON.parse(body)).toEqual({sf:'acp',s:7,ops})
})
test('resize events are observed and still forwarded',()=>{
 let resize:any;const p=new TspProxy({workers:()=>[],action:()=>{},resize:(c,r)=>resize=[c,r]},()=>{})
 const osc=`\x1b]877;tsp;e;${JSON.stringify({ev:'resize',cols:120,rows:32})}\x1b\\`
 const out=p.input(Buffer.from(osc)).toString();expect(resize).toEqual([120,32]);expect(out).toBe(osc)
})

test('monotonic child and injected sequence rewriting maps acknowledgements back to child credits',()=>{
 const{p,injected}=setup()
 const composer=apc('f',{sf:'acp',s:10,ops:[['add','dock.composer','dock',null,{id:'dock.composer'}]]})
 const out1=p.output(Buffer.from(composer)).toString()
 expect(out1).toContain('"s":10')
 expect(injected[0]).toContain('"s":11')
 const childNext=apc('f',{sf:'acp',s:11,ops:[['add','x','dock',null,{id:'x'}]]})
 const out2=p.output(Buffer.from(childNext)).toString()
 expect(out2).toContain('"s":12')
 expect(mappedAck(p,11)).toBe(10)
 expect(mappedAck(p,12)).toBe(11)
 expect(mappedAck(p,12)).toBeUndefined()
 expect(p.outToChildS.size).toBe(0)
})

test('chunked completion frames consume fresh sequence numbers and unblock the two-credit child',()=>{
 const written:string[]=[],workers:TrayWorkerSnapshot[]=[]
 const p=new TspProxy({workers:()=>workers,action:()=>{},foldTools:()=>true},frame=>writer.writeInjected(frame))
 const writer=createInjectionWriter(p,frame=>written.push(frame))
 const output=(bytes:Uint8Array)=>{
  writer.beginChild()
  const result=Buffer.from(p.output(bytes)).toString()
  if(result)written.push(result)
  writer.endChild()
 }
 p.input(Buffer.from('\x1b]877;tsp;r;{"r":"hello","apc":512}\x1b\\'))
 const main=['add','main','acp',null,{id:'main',k:'col'}]
 output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[main,composerMount]})))
 expect(written.map(frame=>frame.slice(6,7))).toEqual(['f','s','f'])
 expect(mappedAck(p,2)).toBe(1)
 const [first,last]=childChunks('f','finish',Buffer.from(JSON.stringify({sf:'acp',s:2,ops:[
  ['add','final','main',null,{id:'final',k:'md',p:{text:'Finished 🧪 '+('value=1; '.repeat(160))}}],
  ['add','read','main',null,{id:'read',k:'tool',p:{status:'done'}}],
  ['set','dock.composer',{busy:false}],
 ]})),85)
 const initial=written.length
 output(first.subarray(0,4))
 p.refreshTray()
 expect(p.inApc).toBe(true)
 output(first.subarray(4))
 workers.push(w(workerId,'done'));p.workersUpdated()
 p.setFoldTools(false)
 p.openWorkerChat(workerId)
 p.dispatch('fleet.tape',{})
 expect(written).toHaveLength(initial)
 expect(p.outToChildS.size).toBe(0)
 output(last)
 const completion=tspFrameBody(written[initial])
 expect(written[initial]).toStartWith('\x1b_tsp;f;c=orch3;m=1;')
 expect(written[initial].split('\x1b\\').filter(Boolean).every(chunk=>Buffer.byteLength(chunk)+2<=512)).toBe(true)
 expect(completion.s).toBe(3)
 expect(completion.ops).toContainEqual(['set','dock.composer',{busy:false}])
 expect(completion.ops.find((op:any)=>op[1]==='read')?.[4].p.collapsed).toBe(true)
 expect(completion.ops.find((op:any)=>op[1]==='final')?.[4].p.text).toBe('Finished 🧪 '+('value=1; '.repeat(160)))
 expect(p.outToChildS.get(3)).toBe(2)
 const injections=written.slice(initial+1).map(tspFrameBody)
 expect(injections.map(frame=>frame.s)).toEqual(injections.map((_,i)=>i+4))
 expect(injections.flatMap(frame=>frame.ops)).toContainEqual(['set','read',{collapsed:false}])
 expect(mappedAck(p,injections.at(-1)!.s)).toBe(2)
 expect(p.outToChildS.size).toBe(0)
})

test('chunked non-ACP messages are preserved and UTF-8 can cross chunk bodies',()=>{
 const {p}=setup([])
 const ops=[['add','unicode','main',null,{id:'unicode',k:'text',p:{text:'🧪'}}]]
 const body=Buffer.from(JSON.stringify({sf:'acp',s:8,ops}))
 const [first,last]=childChunks('f','utf8',body,body.indexOf('🧪')+1)
 expect(p.output(first)).toHaveLength(0)
 expect(frameOps(p.output(last))).toEqual(ops)
 for(const [verb,data] of [['f',{sf:'foreign',s:1,ops:[]}],['s',{sf:'acp',name:'foreign',css:'a { color: red; }'}],['o',{id:'acp'}],['x',{id:'acp'}]] as const){
  const parts=childChunks(verb,verb,Buffer.from(JSON.stringify(data)),7)
  expect(p.output(parts[0])).toHaveLength(0)
  expect(p.inApc).toBe(true)
  expect(p.output(parts[1])).toEqual(Buffer.concat(parts))
  expect(p.inApc).toBe(false)
 }
 const foreign=oscAck(8,'foreign')
 expect(p.input(foreign)).toEqual(foreign)
})

test('cumulative credits map across more than 256 mixed output frames and free acknowledged mappings',()=>{
 const {p,injected}=setup([])
 let previousOut=0
 for(let s=1;s<=320;s++){
  const ops=[['set','dock.composer',{text:`turn ${s}`}]],body=Buffer.from(JSON.stringify({sf:'acp',s,ops}))
  let result:Uint8Array
  if(s%2){
   const [first,last]=childChunks('f',`id${s}`,body,12)
   expect(p.output(first)).toHaveLength(0)
   result=p.output(last)
  }else result=p.output(Buffer.from(apc('f',{sf:'acp',s,ops})))
  const assigned=tspFrameBody(Buffer.from(result).toString()).s
  expect(assigned).toBeGreaterThan(previousOut)
  expect(p.outToChildS.get(assigned)).toBe(s)
  p.dispatch('fleet.tape',{})
  previousOut=tspFrameBody(injected.at(-1)!).s
 }
 expect(p.outToChildS.size).toBe(320)
 const childEntries=[...p.outToChildS]
 for(let index=0;index<childEntries.length;index+=2){
  const [assigned,s]=childEntries[index+1]
  expect(mappedAck(p,assigned+1)).toBe(s)
  expect(mappedAck(p,assigned)).toBeUndefined()
 }
 expect(p.outToChildS.size).toBe(0)
})

test('Code Mode workers mount on main, move to a late delegate anchor, and follow worker chat visibility',()=>{
 const {p,injected,workers}=setup([{...w('history','done'),activityAt:1}],undefined,()=>false)
 const main=['add','main','acp',null,{id:'main',k:'col'}]
 const wrap=`orch.agent.wrap.${workerId}`,tool='main.delegate'
 p.workersUpdated()
 acpOps(p,1,[composerMount])
 workers.push(w(workerId,'queued'));p.workersUpdated()
 expect(injected.flatMap(frameOps).some(op=>op[1]===wrap)).toBe(false)
 const first=acpOps(p,2,[main])
 const mount=first.find(op=>op[1]===wrap)!
 expect(mount.slice(0,4)).toEqual(['add',wrap,'main',null])
 expect(mount[4].c[1]).toMatchObject({k:'agent',p:{status:'pending'}})
 expect(first.some(op=>op[1]==='orch.agent.wrap.history')).toBe(false)
 p.openWorkerChat(workerId)
 expect(frameOps(injected.at(-1)!)).toContainEqual(['set',wrap,{hidden:true}])
 p.exitWorkerChat()
 expect(frameOps(injected.at(-1)!)).toContainEqual(['set',wrap,{hidden:false}])
 const anchor=['add',tool,'main',null,delegation(tool,[resultNode(`${tool}.result`,`worker_id: ${workerId}`)])]
 expect(acpOps(p,3,[anchor])).toEqual([anchor,['set',tool,{hidden:true}],['move',wrap,'main',tool]])
 expect(acpOps(p,4,[['del','main']])).toEqual([['del','main']])
 expect(acpOps(p,5,[main]).filter(op=>op[1]===wrap).map(op=>op.slice(0,4))).toEqual([['add',wrap,'main',null]])
})
