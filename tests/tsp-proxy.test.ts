import {test,expect,vi,spyOn} from 'bun:test'
import {wrappedReceipt,wrappedReceiptBatch} from '../omp-extension/tern-orchestration'
import {markdownEmoji,withTemplate} from './helpers/emoji-template'
import {TspProxy,type TspEvents,acpArgvAgent,acpChildEnv,apc,createInjectionWriter,createTrayBridge,inlineAgentNode,nativeCommandModeLabel,parseOsc7Path,stripShimsFromPath,tapeNode,trayFrame,trayNode,workerChatBlocks} from '../src/tsp-proxy'
import {providerProfile} from '../src/provider-profiles'
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {tmpdir} from 'node:os'
import {basename,delimiter,join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {encodePng,pasteReply} from '../src/composer-media-drop'
import {imageBlob} from '../src/read-image-preview'
import {SessionIdentityTracker} from '../src/session-identity'
import {InspectorIdentity} from '../src/inspector-identity'
import {TraySession} from '../src/tray-session'
import type {CoordinatorBinding,NativeAgent,QuestionRecord,ToolEvent,TrayWorkerSnapshot,WorkerView,WorkerThumbnail} from '../src/types'
import {questionFields,WorkerQuestion} from '../src/worker-questions'
import {widgetNode,type WidgetSpec} from '../src/widget-nodes'
import {fleetJobs} from '../src/fleet-chrome'
import type {BackgroundJob} from '../src/background-jobs'
import type {AcpWakes} from '../src/acp-wakes'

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

const w=(id:string,status:TrayWorkerSnapshot['status']):TrayWorkerSnapshot=>({id,name:id,agent:'codex',status,elapsedMs:19700,toolCount:15,doing:'Grep shader',model:'gpt-5.4',effort:'xhigh',stats:'2%',task:'task',filesModified:[],events:[]})
function setup(workers=[w('b','running'),w('a','failed')],workerView?:(id:string)=>Promise<WorkerView|undefined>,toolDetail?:TspEvents['toolDetail']){
 const injected:string[]=[],actions:any[]=[],sent:any[]=[]
 const p=new TspProxy({workers:()=>workers,workerView,toolDetail,action:(a,v)=>actions.push([a,v]),sendWorker:(id,text,mode)=>sent.push([id,text,mode])},s=>{if(s.startsWith('\x1b_tsp;f;'))injected.push(s)},undefined,undefined,undefined)
 return{p,injected,actions,workers,sent}
}
const frameOps=(frame:string|Uint8Array)=>JSON.parse(Buffer.from(frame).toString().slice(8,-2)).ops as any[]
const acpOps=(proxy:TspProxy,s:number,ops:any[])=>frameOps(proxy.output(Buffer.from(apc('f',{sf:'acp',s,ops}))))

test('reports ACP mode changes from dock props, spans and descendant text',()=>{
 const modes:string[]=[]
 const p=new TspProxy({workers:()=>[],action(){},modeChanged:mode=>modes.push(mode)},()=>{},undefined,'codex')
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
 acpOps(p,8,[['set',label,{text:'Agent'}]])
 acpOps(p,9,[['set',label,{text:'workspace-write'}]])
 acpOps(p,10,[['set',label,{text:'agent'}]])
 acpOps(p,11,[['set',label,{text:'Agent (Full Access)'}]])
 acpOps(p,12,[['set',label,{text:'Read-only'}]])
 acpOps(p,13,[['set',label,{text:'Manual'}]])
 expect(modes).toEqual(['full-access','auto','read-only','ask','auto','ask','auto','ask','auto','full-access','read-only','ask'])
 expect(p.coordinatorMode).toBe('ask')
})

test('AGY mode changes reach the broker even when the configuration gear was mounted first',()=>{
 const modes:string[]=[]
 const p=new TspProxy({workers:()=>[],action(){},modeChanged:mode=>modes.push(mode)},()=>{},undefined,'agy')
 acpOps(p,1,[composerMount,
  ['add','config','dock.composer.bar',null,{id:'config',k:'row',p:{role:'omp.composer.mode'},c:[{id:'gear',k:'icon',p:{name:'gear'}}]}],
  ['add','mode','dock.composer.bar','config',{id:'mode',k:'row',p:{role:'omp.composer.mode'},c:[{id:'mode.name',k:'text',p:{text:'Default'}}]}],
 ])
 acpOps(p,2,[['set','mode.name',{text:'Auto'}]])
 expect(p.coordinatorModeLabel).toBe('Auto')
 expect(modes).toEqual(['ask','auto'])
 acpOps(p,3,[['del','mode']])
 expect(p.coordinatorMode).toBe('ask')
})

test('hidden and detached dock subtrees cannot supply permission labels',()=>{
 const p=new TspProxy({workers:()=>[],action(){}},()=>{},undefined,'codex')
 const role='omp.composer.mode'
 acpOps(p,1,[['add','dock','root',null,{id:'dock',k:'col',c:[
  {id:'group',k:'row',c:[{id:'high',k:'button',p:{role},c:[
   {id:'inner',k:'row',c:[{id:'high.text',k:'text',p:{text:'Full access'}}]},
  ]}]},
  {id:'low',k:'text',p:{role,text:'Read-only'}},
 ]}]])
 expect(p.coordinatorMode).toBe('full-access')
 acpOps(p,2,[['set','group',{hidden:true}]])
 expect(p.coordinatorMode).toBe('read-only')
 acpOps(p,3,[['set','group',{hidden:false}],['set','inner',{hidden:true}]])
 expect(p.coordinatorMode).toBe('ask')
 acpOps(p,4,[['set','inner',{hidden:false}]])
 expect(p.coordinatorMode).toBe('full-access')
 acpOps(p,5,[['move','group','layer',null]])
 expect(p.coordinatorMode).toBe('read-only')
 acpOps(p,6,[['add','group','dock',null,{id:'group',k:'row'}]])
 expect(p.coordinatorMode).toBe('read-only')
})

for(const [provider,full,auto,conservative,unknown] of [
 ['devin','Bypass Permissions','Smart',['Code','Ask'],'Bypass permissions off'],
 ['zcode','yolo','guarded',['edit','build'],'yolo (disabled)'],
] as const)test(`${provider} permissions follow composer modes without retaining removed or unknown modes`,()=>{
 const p=new TspProxy({workers:()=>[],action(){}},()=>{},undefined,provider)
 const mount=(label:string)=>['add','mode','dock.composer',null,{id:'mode',k:'text',p:{role:'omp.composer.mode',label}}]
 const patch=(text:string)=>['set','mode',{text}]
 acpOps(p,1,[composerMount,mount(full.toUpperCase())])
 expect(p.coordinatorMode).toBe('full-access')
 acpOps(p,2,[patch(unknown)])
 expect(p.coordinatorMode).toBe('ask')
 acpOps(p,3,[patch(auto)])
 expect(p.coordinatorMode).toBe('auto')
 acpOps(p,4,[patch('Plan')])
 expect(p.coordinatorMode).toBe('read-only')
 for(const [i,label] of conservative.entries()){
  acpOps(p,5+2*i,[patch(full)])
  expect(p.coordinatorMode).toBe('full-access')
  acpOps(p,6+2*i,[patch(label)])
  expect(p.coordinatorMode).toBe(i===0?'accept-edits':'ask')
 }
 acpOps(p,9,[patch(full)])
 acpOps(p,10,[['del','mode']])
 expect(p.coordinatorMode).toBe('ask')
})

test('an unrecognized ACP provider cannot elevate via arbitrary labels or other providers’ modes',()=>{
 const p=new TspProxy({workers:()=>[],action(){}},()=>{},undefined,'custom')
 acpOps(p,1,[composerMount,['add','mode','dock.composer',null,{id:'mode',k:'text',p:{role:'omp.composer.mode',text:'Full access'}}]])
 expect(p.coordinatorMode).toBe('full-access')
 for(const [i,text] of ['Not full access','Bypass Permissions','yolo','smart','guarded'].entries()){
  acpOps(p,i+2,[['set','mode',{text}]])
  expect(p.coordinatorMode).toBe('ask')
 }
})

test('ACP session switches retain an unchanged live mode pill until Tern updates or removes it',()=>{
 const modes:string[]=[]
 const identity=new SessionIdentityTracker('devin',()=>p.resetSession())
 const p=new TspProxy({workers:()=>[],action(){},modeChanged:mode=>modes.push(mode)},()=>{},identity,'devin')
 const session=(id:string)=>p.output(Buffer.from(`\x1b]1337;SetUserVar=tern_acp_session=${Buffer.from(`devin:${id}`).toString('base64')}\x07`))
 acpOps(p,1,[
  ['add','main','acp',null,{id:'main',k:'col',c:[{id:'replayed',k:'text',p:{role:'omp.assistant',text:'Replayed turn'}}]}],
  composerMount,
  ['add','mode','dock.composer',null,{id:'mode',k:'text',p:{role:'omp.composer.mode',text:'Smart'}}],
 ])
 expect(p.captureTranscript().map(turn=>turn.text)).toEqual(['Replayed turn'])
 session('first')
 expect(p.coordinatorMode).toBe('auto')
 expect(p.captureTranscript()).toEqual([])
 session('resumed-same-mode')
 acpOps(p,2,[['set','mode',{hidden:false}]])
 expect(p.coordinatorMode).toBe('auto')
 acpOps(p,3,[['set','mode',{text:'Bypass Permissions'}]])
 expect(p.coordinatorMode).toBe('full-access')
 acpOps(p,4,[['del','mode']])
 expect(p.coordinatorMode).toBe('ask')
 expect(modes).toEqual(['auto','full-access','ask'])
})

test('capture_transcript sends raw visible ACP mode labels across unchanged normalized modes and clears hidden, removed and reset labels',()=>{
 const requests:any[]=[]
 const p=new TspProxy({workers:()=>[],action(){}},()=>{},undefined,'codex')
 const bridge=createTrayBridge({pane:'pane',sourceAgent:'codex',proxy:()=>p,onWorkers(){},isReadOnly:()=>false,
  request:(path,body)=>{requests.push([path,body]);return undefined},
 })
 const capture=(requestId:string)=>{
  bridge.event({type:'capture_transcript',requestId})
  return requests.at(-1)![1]
 }
 acpOps(p,1,[composerMount,
  ['add','gear','dock.composer.bar',null,{id:'gear',k:'row',p:{role:'omp.composer.mode'},c:[{id:'gear.icon',k:'icon',p:{name:'gear'}}]}],
  ['add','mode','dock.composer.bar',null,{id:'mode',k:'text',p:{role:'omp.composer.mode',text:'Default'}}],
 ])
 expect(p.coordinatorMode).toBe('ask')
 expect(p.coordinatorModeLabel).toBe('Default')
 expect(capture('r1')).toMatchObject({request_id:'r1',source_agent:'codex',mode_label:'Default'})
 acpOps(p,2,[['set','mode',{text:'Ask'}]])
 expect(p.coordinatorMode).toBe('ask')
 expect(capture('r2')).toMatchObject({request_id:'r2',mode_label:'Ask'})
 acpOps(p,3,[['set','mode',{hidden:true}]])
 expect(capture('r3')).not.toHaveProperty('mode_label')
 acpOps(p,4,[['set','mode',{hidden:false}],['set','mode',{text:'Default'}]])
 expect(capture('r4')).toMatchObject({mode_label:'Default'})
 acpOps(p,5,[['del','mode']])
 expect(capture('r5')).not.toHaveProperty('mode_label')
 acpOps(p,6,[['add','mode','dock.composer.bar',null,{id:'mode',k:'text',p:{role:'omp.composer.mode',text:'Plan mode'}}]])
 expect(capture('r6')).toMatchObject({mode_label:'Plan mode'})
 p.output(Buffer.from(apc('x',{id:'acp'})))
 expect(capture('r7')).not.toHaveProperty('mode_label')
})

test('capture_transcript uses native explicit command restrictions and ignores native composer mode text',()=>{
 expect(nativeCommandModeLabel(['omp','--approval-mode=always-ask'])).toBe('always-ask')
 expect(nativeCommandModeLabel(['C:\\Tools\\omp.exe','--approval-mode','write'])).toBe('write')
 expect(nativeCommandModeLabel(['omp','--plan'])).toBe('plan')
 expect(nativeCommandModeLabel(['omp','--approval-mode=always-ask-cached'])).toBe('always-ask-cached')
 expect(nativeCommandModeLabel(['omp','--approval-mode=yolo'])).toBeUndefined()
 expect(nativeCommandModeLabel(['omp','--model','--plan'])).toBeUndefined()
 expect(nativeCommandModeLabel(['omp','--','--plan','--approval-mode=always-ask'])).toBeUndefined()
 expect(nativeCommandModeLabel(['omp','--approval-mode=write','--plan'])).toBe('plan')
 expect(nativeCommandModeLabel(['omp','--plan','--approval-mode=yolo'])).toBe('plan')
 expect(nativeCommandModeLabel(['omp','--approval-mode','--','--plan'])).toBeUndefined()
 expect(nativeCommandModeLabel(['omp','--model','--','--plan'])).toBeUndefined()
 expect(nativeCommandModeLabel(['tern','acp','omp','--approval-mode=always-ask'])).toBeUndefined()
 const requests:any[]=[]
 const restricted=new TspProxy({workers:()=>[],action(){}},()=>{},undefined,'omp',undefined,'write')
 const bridge=createTrayBridge({pane:'pane',sourceAgent:'omp',proxy:()=>restricted,onWorkers(){},isReadOnly:()=>false,
  request:(path,body)=>{requests.push([path,body]);return undefined},
 })
 ompOpen(restricted)
 ompOps(restricted,1,[...ompMount,['add','mode','dock.composer.bar',null,{id:'mode',k:'text',p:{role:'omp.composer.mode',text:'skips ask'}}]])
 bridge.event({type:'capture_transcript',requestId:'n1'})
 expect(requests.at(-1)![1]).toMatchObject({request_id:'n1',source_agent:'omp',mode_label:'write'})
 const plain=new TspProxy({workers:()=>[],action(){}},()=>{},undefined,'omp')
 const plainRequests:any[]=[]
 const plainBridge=createTrayBridge({pane:'pane',sourceAgent:'omp',proxy:()=>plain,onWorkers(){},isReadOnly:()=>false,
  request:(path,body)=>{plainRequests.push([path,body]);return undefined},
 })
 ompOpen(plain)
 ompOps(plain,1,[...ompMount,['add','mode','dock.composer.bar',null,{id:'mode',k:'text',p:{role:'omp.composer.mode',text:'skips ask'}}]])
 plainBridge.event({type:'capture_transcript',requestId:'n2'})
 expect(plainRequests.at(-1)![1]).not.toHaveProperty('mode_label')
 const restrictedCapture=spyOn(restricted,'captureTranscript')
 restrictedCapture.mockClear()
 bridge.event({type:'capture_transcript',requestId:'n3',modeOnly:true})
 expect(requests.at(-1)![1]).toEqual({request_id:'n3',mode_label:'write'})
 expect(restrictedCapture).not.toHaveBeenCalled()
 plainBridge.event({type:'capture_transcript',requestId:'n4',modeOnly:true})
 expect(plainRequests.at(-1)![1]).toEqual({request_id:'n4'})
})

test('tray cards omit activity sparkline charts so worker names stay readable',()=>{
 const running={...w('w_spark','running'),events:[{workerId:'w_spark',dispatchId:'d_1',t0:1000,kind:'tool',label:'Bash',state:'run' as const}]}
 const tray=trayNode([running])
 expect(JSON.stringify(tray)).not.toContain('omp.hud.spark')
 expect(JSON.stringify(tray)).not.toContain('"kind":"spark"')
})

test('tray peek splits omp.tray.ev.tool and omp.tray.ev.text and inline agents expose tool.age and hovercard',()=>{
 const longTask='Investigate '.repeat(15).trim()
 const running={...w('w_live','running'),task:longTask,doing:'Bash bun test',events:[{workerId:'w_live',dispatchId:'d_1',t0:Date.now()-2500,kind:'execute',label:'Bash',target:'bun test',state:'run' as const}]}
 const peek=trayNode([running],'w_live').c.find((n:any)=>n.p.role==='omp.tray.peek')!
 const ev=peek.c.find((n:any)=>n.p.role==='omp.tray.tail')!.c[0]
 expect(ev.c.map((n:any)=>({role:n.p.role,text:n.p.text}))).toEqual([
  {role:'omp.tray.ev.tool',text:'Bash'},
  {role:'omp.tray.ev.text',text:'bun test'},
 ])
 const agent=inlineAgentNode(running,5000,false).c![1]
 expect(agent.p?.tool).toMatchObject({name:'Bash',intent:'bun test'})
 expect(typeof agent.p?.tool?.age).toBe('number')
 expect(agent.p?.hovercard).toMatchObject({k:'md',p:{text:longTask}})
})

test('inspector gets the full assignment and last three operations even when a summary replaces the visible body',()=>{
 const task=`Review\n${'source '.repeat(30)}`
 const events=['Read','Edit','Grep','Bash'].map((label,i)=>({workerId:'w_tail',dispatchId:'d',label,target:`op ${i}`,t0:i,state:i===3?'err' as const:'ok' as const}))
 const worker={...w('w_tail','done'),task,events,summary:'Reviewed.'}
 const agent=inlineAgentNode(worker,undefined,false).c![1]
 expect(agent.c![0].p?.text).toBe(worker.summary)
 expect(agent.c!.find(n=>n.p?.role==='omp.task.assignment')?.p).toMatchObject({text:task,hidden:true})
 const tail=agent.c!.find(n=>n.p?.role==='omp.agent.tail')!
 expect(tail.p?.hidden).toBe(true)
 expect(tail.c!.map(n=>[n.p?.role,n.p?.state,...n.c!.filter(child=>child.k==='text').map(child=>child.p?.text)])).toEqual([
  ['omp.agent.ev','ok','Edit','op 1'],['omp.agent.ev','ok','Grep','op 2'],['omp.agent.ev','err','Bash','op 3']
 ])
})

test('ACP restores the latest native working spans after a temporary tool label',()=>{
 const {p}=setup([])
 const id='dock.activity.hud.working.label'
 const initial=acpOps(p,1,[
  ['add','dock.activity.hud.working','dock',null,{id:'dock.activity.hud.working',k:'row',p:{role:'omp.working'},c:[
   {id,k:'shimmer',p:{role:'omp.working.label',spans:[{t:'Working',s:'muted'}]}},
  ]}],
  ['add','t1','main',null,{id:'t1',k:'tool',p:{title:'Bash',intent:'Building',status:'running'}}],
 ])
 expect(initial).toContainEqual(['set',id,{spans:[{t:'Building',s:'muted'}]}])
 const spans=[{t:'Working',s:'strong'},{t:'…',s:'muted'}]
 expect(acpOps(p,2,[['set',id,{spans}]])).toContainEqual(['set',id,{spans:[{t:'Building',s:'strong'}]}])
 expect(acpOps(p,3,[['set','t1',{status:'done'}]])).toContainEqual(['set',id,{spans}])
})

const workingRow=['add','wrk','dock',null,{id:'wrk',k:'row',p:{role:'omp.working'},c:[
 {id:'wrk.label',k:'shimmer',p:{role:'omp.working.label',text:'Thinking'}}
]}]
const nativeJobs=(text:string)=>['add','jobs','dock',null,{id:'jobs',k:'col',p:{role:'omp.hud.jobs'},c:[
 {id:'job',k:'row',p:{role:'omp.hud.job'},c:[{id:'job.name',k:'text',p:{role:'omp.hud.job.name',text}}]}
]}]
const runningShell=(intent:string)=>['add','shell','main',null,{id:'shell',k:'tool',p:{title:'Bash',intent,status:'running'}}]

test('ACP restores the native working label when a matching job appears and keeps streaming progress',()=>{
 const {p}=setup([])
 const label='Render alternating side/stack Ode showcase'
 expect(acpOps(p,1,[workingRow,runningShell(label)])).toContainEqual(['set','wrk.label',{text:label}])
 const start=acpOps(p,2,[nativeJobs('  Render alternating\nside/stack  Ode showcase '),
  ['add','output','shell',null,{id:'output',k:'code',p:{text:'[1/4] Rendering'}}]])
 expect(start).toContainEqual(['set','wrk.label',{text:'Thinking'}])
 expect(start).toContainEqual(['add','orch.working.progress','wrk',null,expect.objectContaining({p:expect.objectContaining({value:0.25})})])
 const update=acpOps(p,3,[['text','output','append','\n[3/4] Rendering']])
 expect(update).toContainEqual(['set','orch.working.progress',expect.objectContaining({value:0.75})])
 expect(update.some(op=>op[1]==='wrk.label')).toBe(false)
 expect(acpOps(p,4,[['del','jobs']])).toContainEqual(['set','wrk.label',{text:label}])
})

test('ACP suppresses matching job names only while their row and strip are visible',()=>{
 const {p}=setup([])
 const label='Build the desktop release'
 const tool=['set','wrk.label',{text:label}],base=['set','wrk.label',{text:'Thinking'}]
 expect(acpOps(p,1,[workingRow,nativeJobs('Build the desktop'),runningShell(label)])).toContainEqual(tool)
 expect(acpOps(p,2,[['set','job.name',{spans:[{t:'Build the desktop…'}]}]])).toContainEqual(base)
 expect(acpOps(p,3,[['set','jobs',{hidden:true}]])).toContainEqual(tool)
 expect(acpOps(p,4,[['set','jobs',{hidden:false}]])).toContainEqual(base)
 expect(acpOps(p,5,[['set','job',{hidden:true}]])).toContainEqual(tool)
 expect(acpOps(p,6,[['set','job',{hidden:false}]])).toContainEqual(base)
 expect(acpOps(p,7,[['text','job.name','replace','Build the desktop tests']])).toContainEqual(tool)
})

test('ACP keeps native status for first-line and UTF-8 truncated job names',()=>{
 const prefix='x'.repeat(238)
 for(const [name,intent] of [['Run checks','Run checks\nthen report'],[prefix,prefix+'🚀 finish']]){
  const {p}=setup([])
  const ops=acpOps(p,1,[workingRow,nativeJobs(name),runningShell(intent)])
  expect(ops.some(op=>op[0]==='set'&&op[1]==='wrk.label')).toBe(false)
 }
 const {p}=setup([])
 expect(acpOps(p,1,[workingRow,nativeJobs(prefix),runningShell(prefix+' finish')]))
  .toContainEqual(['set','wrk.label',{text:'x'.repeat(79)+'…'}])
})

test('ACP falls through to worker status when the running tool is already in the jobs strip',()=>{
 const {p,workers}=setup([{...w('builder','running'),doing:'Compiling'}])
 const label='Run unit tests'
 const ops=acpOps(p,1,[workingRow,nativeJobs(label),runningShell(label)])
 expect(ops).toContainEqual(['set','wrk.label',{text:'Waiting for builder · Compiling'}])
 workers.push(w('tester','running'))
 expect(acpOps(p,2,[['set','job.name',{text:'Run unit...'}]])).toContainEqual(['set','wrk.label',{text:'Waiting for 2 workers'}])
})

test('ACP suppresses only foreground jobs actually named in the standalone strip',()=>{
 const jobs=Array.from({length:4},(_,i)=>({id:String(i),sessionId:'s',kind:'terminal' as const,label:'Job '+i,
  startedAt:100,output:'',status:'running' as const,cancellable:false}))
 const p=new TspProxy({workers:()=>[],jobs:()=>jobs,action(){}},()=>{})
 p.input(Buffer.from(apc('r',{r:'hello',features:['dock','jobs'],credits:100})))
 const initial=acpOps(p,1,[composerMount,workingRow,runningShell('Job 0')])
 expect(initial.some(op=>op[0]==='set'&&op[1]==='wrk.label')).toBe(false)
 expect(acpOps(p,2,[['set','shell',{intent:'Job 3'}]])).toContainEqual(['set','wrk.label',{text:'Job 3'}])
})

test('ACP live omp.working label follows active tools and running workers without touching native omp',()=>{
 const workers:TrayWorkerSnapshot[]=[]
 const injected:any[]=[]
 const p=new TspProxy({workers:()=>workers,action(){}},frame=>{if(frame.startsWith('\x1b_tsp;f;'))injected.push(...JSON.parse(frame.slice(8,-2)).ops)})
 const out=(ops:any[],s:number,sf='acp')=>JSON.parse(Buffer.from(p.output(Buffer.from(apc('f',{sf,s,ops})))).toString().slice(8,-2)).ops
 out([
  ['add','dock.activity','dock',null,{id:'dock.activity',k:'row',p:{role:'omp.hud.activity'},c:[
   {id:'dock.working',k:'row',p:{role:'omp.working'},c:[{id:'dock.working.label',k:'shimmer',p:{role:'omp.working.label',text:'Working'}}]},
  ]}],
  ['add','dock.composer','dock',null,{id:'dock.composer',k:'col',c:[{id:'dock.composer.line'}]}],
 ],1)
 injected.splice(0)
 const withTool=out([['add','t1','main',null,{id:'t1',k:'tool',p:{title:'Bash',intent:'Waiting for UE Extended link',status:'running'}}]],2)
 expect(withTool).toContainEqual(['set','dock.working.label',{text:'Waiting for UE Extended link'}])
 workers.push({...w('w_build','running'),name:'ue-build',doing:'Linking x64 Release'})
 const afterTool=out([['set','t1',{status:'done'}]],3)
 expect(afterTool).toContainEqual(['set','dock.working.label',{text:'Waiting for ue-build · Linking x64 Release'}])
 workers.length=0
 p.workersUpdated()
 expect(injected).toContainEqual(['set','dock.working.label',{text:'Working'}])
 const noLabel=new TspProxy({workers:()=>[],action(){}},()=>{})
 const out2=(ops:any[],s:number)=>JSON.parse(Buffer.from(noLabel.output(Buffer.from(apc('f',{sf:'acp',s,ops})))).toString().slice(8,-2)).ops
 out2([['add','dock.working','dock',null,{id:'dock.working',k:'row',p:{role:'omp.working'}}]],1)
 const added=out2([['add','t2','main',null,{id:'t2',k:'tool',p:{title:'Read',target:'src/app.ts',status:'running'}}]],2)
 expect(added).toContainEqual(['add','orch.working.sep','dock.working',null,expect.objectContaining({p:{role:'omp.working.sep',text:'·'}})])
 expect(added).toContainEqual(['add','orch.working.label','dock.working',null,expect.objectContaining({k:'shimmer',p:{role:'omp.working.label',text:'Read · src/app.ts'}})])
 const cleared=out2([['set','t2',{status:'done'}]],3)
 expect(cleared).toContainEqual(['del','orch.working.label'])
 expect(cleared).toContainEqual(['del','orch.working.sep'])
 const omp=new TspProxy({workers:()=>[],action(){}},()=>{})
 const ompOps=JSON.parse(Buffer.from(omp.output(Buffer.from(apc('f',{sf:'omp.session',s:1,ops:[
  ['add','dock.working','dock',null,{id:'dock.working',k:'row',p:{role:'omp.working'},c:[{id:'dock.working.label',k:'shimmer',p:{role:'omp.working.label',text:'Native'}}]}],
  ['add','t3','main',null,{id:'t3',k:'tool',p:{title:'Bash',intent:'Override',status:'running'}}],
 ]})))).toString().slice(8,-2)).ops
 expect(ompOps.some((op:any)=>op[0]==='set'&&op[1]==='dock.working.label')).toBe(false)
})

test('Codex requests extended context on new, typed and restored chats without overriding explicit settings',()=>{
 const launch=(args:string[],env:NodeJS.ProcessEnv={})=>acpChildEnv(env,resolve('shims'),process.platform,acpArgvAgent(['tern','acp',...args]))
 for(const args of [['codex'],['--typed=codex'],['--restore','codex:abc'],['--resume=codex:abc'],['--fork','codex:abc']]){
  expect(JSON.parse(launch(args).CODEX_CONFIG!)).toEqual({model_context_window:1_000_000})
 }
 const config={model_context_window:400_000,model_auto_compact_token_limit:300_000,service_tier:'priority'}
 const env={CODEX_CONFIG:JSON.stringify(config),TERN_ORCH_EFFORT:'high'}
 expect(JSON.parse(launch(['--restore','codex:abc'],env).CODEX_CONFIG!)).toEqual({...config,model_reasoning_effort:'high'})
 expect(launch(['claude'],env).CODEX_CONFIG).toBe(env.CODEX_CONFIG)
 expect(launch(['agy']).CODEX_CONFIG).toBeUndefined()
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
function wireTree(strict=false){
 const nodes=new Map<string,{parent:string;children:string[];props:Record<string,unknown>;k:unknown}>()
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
  if(strict)expect(nodes.has(node.id),node.id).toBe(false)
  nodes.set(node.id,{parent,children:[],props:{...node.p},k:node.k})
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
   if(op==='text'&&nodes.has(id)){
    const props=nodes.get(id)!.props
    props.text=parent==='append'?(props.text??'')+before:before
   }
   if(op==='splice'&&nodes.has(id)){
    const props=nodes.get(id)!.props,text=String(props.text??'')
    props.text=text.slice(0,parent)+node+text.slice(parent+before)
   }
  }
 }
 const doneRows=()=>[...nodes.values()].filter(n=>n.props.role==='omp.tray.done.item').map(n=>n.props.ref)
 const text=(id:string)=>{
  const value=nodes.get(id)?.props.text
  return typeof value==='string'?value:undefined
 }
 return {nodes,apply,doneRows,children:(id:string)=>nodes.get(id)?.children,props:(id:string)=>nodes.get(id)?.props,text}
}

test('native omp chunked frames discover the composer, tray and HUD on their own surface',()=>{
 const frames:string[]=[]
 const p=new TspProxy({workers:()=>[w('w_123','running')],action:()=>{}},frame=>frames.push(frame))
 ompOpen(p)
 const body=Buffer.from(JSON.stringify({sf:ompSurface,s:1,ops:ompMount}))
 const [first,last]=childChunks('f','native',body,body.length-50)
 expect(p.output(first)).toHaveLength(0)
 expect(frames).toEqual([])
 const mounted=tspFrameBody(Buffer.from(p.output(last)).toString())
 expect(mounted).toMatchObject({sf:ompSurface,s:1})
 expect(mounted.ops.slice(0,ompMount.length)).toEqual(ompMount)
 const ui=wireTree()
 ui.apply(mounted.ops)
 expect(ui.props('dock/3~1')).toMatchObject({hidden:false,quiet:false,peek:null,focus:null,batch:false,readonly:false})
 expect(ui.children('dock/3~1')).toEqual(['orch.tray.w_123'])
 expect(frames[0]).toContain(`"sf":"${ompSurface}","name":"orch-avatars"`)
 const ack=p.input(oscAck(1,ompSurface))
 expect(Buffer.from(ack)).toEqual(oscAck(1,ompSurface))
 const other=oscAck(2,'s:10')
 expect(Buffer.from(p.input(other))).toEqual(other)
 expect(p.input(oscAck(1,ompSurface))).toHaveLength(0)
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

const nativeCardNode=(id:string,status:string)=>({id,k:'col',p:{role:'omp.tray.card',ref:id,status}})

test('native omp publishes only live agents from the child tray and updates their details once per frame',()=>{
 const updates:NativeAgent[][]=[]
 const p=new TspProxy({workers:()=>[w('external','running')],action(){},nativeAgents:agents=>updates.push(agents)},()=>{})
 ompOpen(p)
 const tray='dock/3~1'
 const card=(ref:string,item:string,status:string,c:unknown[]=[])=>['add','tc.'+ref,tray,null,
  {id:'tc.'+ref,k:'col',p:{role:'omp.tray.card',ref,item,status},c}]
 const before=Date.now()
 ompOps(p,1,[...ompMount,card('Events','agent','running',[
  {id:'head',k:'row',p:{role:'omp.tray.head'},c:[
   {id:'name',k:'text',p:{role:'omp.tray.name',text:'Events'}},
   {id:'time',k:'elapsed',p:{role:'omp.tray.time',age:5000}},
   {id:'tools',k:'row',p:{role:'omp.tray.tools'},c:[{id:'n',k:'text',p:{spans:[{t:'/'},{t:'12'}]}}]},
  ]},
  {id:'doing',k:'text',p:{role:'omp.tray.doing',spans:[{t:'read'},{t:' · '},{t:'Events'}]}},
  {id:'meta',k:'row',p:{role:'omp.tray.meta'},c:[{id:'model',k:'text',p:{role:'omp.tray.model',text:'sonnet-5.5 · high'}}]},
 ]),card('Renderer','agent','queued'),card('build','job','running'),card('done','done','done'),card('old','agent','failed')])
 const startedAt=updates[0][0].startedAt!
 expect(startedAt).toBeGreaterThanOrEqual(before-5000)
 expect(startedAt).toBeLessThanOrEqual(Date.now()-5000)
 const events:NativeAgent={id:'Events',name:'Events',status:'running',doing:'read · Events',model:'sonnet-5.5',toolCount:12,startedAt}
 const renderer:NativeAgent={id:'Renderer',name:'Renderer',status:'queued'}
 expect(updates).toEqual([[events,renderer]])
 ompOps(p,2,[['focus','name'],['set',tray,{focus:2}],['set','time',{age:6000}],['text','name','replace','Events']])
 expect(updates).toHaveLength(1)
 ompOps(p,3,[['text','name','append',' UI'],['splice','model',0,10,'opus'],['set','n',{spans:[{t:'/13'}]}],['del','doing']])
 expect(updates[1]).toEqual([{id:'Events',name:'Events UI',status:'running',model:'opus',toolCount:13,startedAt},renderer])
 ompOps(p,4,[['set','tc.Events',{status:'done'}],['set','tc.Renderer',{status:'running'}]])
 expect(updates[2]).toEqual([{...renderer,status:'running'}])
 ompOps(p,5,[['del','tc.Renderer']])
 expect(updates.slice(3)).toEqual([[]])
})

test('native widget follows nested tray calls without including the outcome badge',()=>{
 const updates:NativeAgent[][]=[]
 const p=new TspProxy({workers:()=>[],action(){},nativeAgents:agents=>updates.push(agents)},()=>{})
 ompOpen(p)
 ompOps(p,1,[...ompMount,['add','phone','dock/3~1',null,{
  id:'phone',k:'col',p:{role:'omp.tray.card',item:'agent',ref:'UxPhone',status:'running'},c:[
   {id:'doing',k:'row',p:{role:'omp.tray.doing'},c:[
    {id:'call',k:'text',p:{role:'omp.tray.call',spans:[{t:'Bash',s:'strong'},{t:' cargo build'}]}},
    {id:'outcome',k:'text',p:{role:'omp.tray.outcome',text:'+42'}},
   ]},
  ],
 }]])
 ompOps(p,2,[['set','call',{spans:[{t:'Edit',s:'strong'},{t:' tray.tsx'}]}]])
 ompOps(p,3,[['del','call']])
 expect(updates.map(rows=>rows[0].doing)).toEqual(['Bash cargo build','Edit tray.tsx',undefined])
})
test('native agents clear on dock removal and surface close without reporting ACP provider cards',()=>{
 const updates:NativeAgent[][]=[]
 const p=new TspProxy({workers:()=>[],action(){},nativeAgents:agents=>updates.push(agents)},()=>{})
 const mount=[['add','dock','root',null,{id:'dock',k:'col',c:[{id:'tray',k:'col',p:{role:'omp.tray'},c:[
  {id:'tc.A',k:'col',p:{role:'omp.tray.card',item:'agent',ref:'A',status:'running'}},
 ]}]}]]
 acpOps(p,1,mount)
 expect(updates).toEqual([])
 ompOpen(p)
 ompOps(p,1,mount)
 ompOps(p,2,[['del','dock']])
 ompOps(p,3,mount)
 p.output(Buffer.from(apc('x',{id:ompSurface})))
 const live:NativeAgent[]=[{id:'A',name:'A',status:'running'}]
 expect(updates).toEqual([live,[],live,[]])
})
function ompTray(workers:TrayWorkerSnapshot[]){
 const {p,injected}=setup(workers),ui=wireTree()
 const flush=()=>{for(const frame of injected.splice(0))ui.apply(frameOps(frame))}
 let sequence=0
 const send=(ops:any[])=>{
  const rewritten=ompOps(p,++sequence,ops)
  ui.apply(rewritten);flush()
  return rewritten
 }
 ompOpen(p)
 return {p,workers,ui,send,flush,tray:'dock/3~1'}
}

test('native omp represents all 87 settled workers in 48 cards plus Done on every tray and dock remount with one credit',()=>{
 const {p,injected,workers}=setup(Array.from({length:85},(_,i)=>({...w(`w_${i}`,i<71?'done':'stopped'),name:'Task '+i,createdAt:i+1,activityAt:100-i})))
 const ui=wireTree(),tray='dock/3~1'
 const native=['native-a','native-b'].map(id=>nativeCardNode(id,'done'))
 const mount=['add',tray,'dock',ompComposer,{id:tray,k:'col',p:{role:'omp.tray',hidden:false,quiet:true},c:native}]
 const dock=[...ompMount.slice(1,3),mount,ompMount[4]]
 const expected=[...native.map(n=>[n.p.ref,n.p.status]),...workers.slice(-46).map(w=>[w.name,w.status])].sort()
 const present=(frame:string)=>{
  const {s,ops}=tspFrameBody(frame)
  ui.apply(ops)
  expect(ui.children('dock')).toContain(tray)
  expect(ui.props(tray)).toMatchObject({hidden:false,quiet:true})
  const cards=ui.children(tray)!.map(id=>ui.props(id)!).filter(card=>card.role==='omp.tray.card'&&!card.hidden)
  expect(cards.filter(card=>card.ref!=='done').map(card=>[card.ref,card.status]).sort()).toEqual(expected)
  expect(cards.filter(card=>card.ref==='done')).toMatchObject([{status:'done',count:39}])
  expect(cards.reduce((total,card)=>total+Number(card.count??1),0)).toBe(87)
  return s
 }
 p.input(Buffer.from(apc('r',{r:'hello',credits:1})))
 ompOpen(p)
 let sequence=0
 const send=(ops:any[])=>{
  const child=Buffer.from(p.output(Buffer.from(apc('f',{sf:ompSurface,s:++sequence,ops})))).toString()
  const s=present(child)
  workers[84].name=`Inherited ${sequence}`
  p.workersUpdated()
  expect(injected).toHaveLength(0)
  expect(Buffer.from(p.input(oscAck(s,ompSurface)))).toEqual(oscAck(sequence,ompSurface))
  while(injected.length)expect(p.input(oscAck(present(injected.shift()!),ompSurface))).toHaveLength(0)
  expect(ui.props('w_84.name')?.text).toBe(workers[84].name)
  return child
 }
 send([ompMount[0],...dock])
 for(const focus of [1,2]){
  expect(send([['set',tray,{focus}]])).not.toContain('orch.tray.w_')
  send([['del',tray],mount])
  send([['del','dock'],...dock])
 }
})

test('a blocked dock remount keeps replacement cards after the previous session teardown drains',()=>{
 const {p,injected,workers}=setup([w('w_shared','running')])
 const ui=wireTree(),tray='dock/3~1'
 p.input(Buffer.from(apc('r',{r:'hello',credits:1})))
 ompOpen(p)
 ui.apply(ompOps(p,1,ompMount))
 expect(ui.children(tray)).toEqual(['orch.tray.w_shared'])
 workers.splice(0)
 p.resetSession(false)
 workers.push({...w('w_shared','running'),name:'Replacement'},w('w_new','running'))
 p.workersUpdated()
 const remount=[['del','dock'],...ompMount.slice(1)]
 expect(p.output(Buffer.from(apc('f',{sf:ompSurface,s:2,ops:remount})))).toHaveLength(0)
 expect(injected).toEqual([])
 expect(p.input(oscAck(1,ompSurface))).toEqual(oscAck(1,ompSurface))
 while(injected.length){
  const {s,ops}=tspFrameBody(injected.shift()!)
  ui.apply(ops)
  p.input(oscAck(s,ompSurface))
 }
 expect(ui.children(tray)?.slice().sort()).toEqual(['orch.tray.w_new','orch.tray.w_shared'])
 expect(ui.props('w_shared.name')?.text).toBe('Replacement')
 expect(ui.props(tray)).toMatchObject({hidden:false,quiet:false})
})

test('native activity and same-frame replacement keep history grouped until quiet clears the Done peek',()=>{
 const {p,ui,tray,send,flush}=ompTray([w('w_old','stopped'),w('w_new','done')])
 send([...ompMount,['set',tray,{hidden:false,quiet:true}],['add','first',tray,null,nativeCardNode('first','done')]])
 const quiet=['orch.tray.w_new','orch.tray.w_old']
 expect(ui.children(tray)?.slice().sort()).toEqual(['first',...quiet])
 send([['set','first',{status:'running'}],['set',tray,{quiet:false}]])
 expect(ui.children(tray)).toEqual(['first','orch.tray.done'])
 send([['del','first'],['set',tray,{quiet:false}],['add','native',tray,null,nativeCardNode('native','running')]])
 expect(ui.props(tray)?.quiet).toBe(false)
 expect(ui.children(tray)).toEqual(['native','orch.tray.done'])
 expect(ui.props('orch.tray.done')).toMatchObject({ref:'done',status:'done',count:2})
 expect(p.input(ompAction('tray.peek=done'))).toHaveLength(0);flush()
 expect(ui.props(tray)?.peek).toBe('done')
 expect(ui.props('orch.tray.peek')?.ref).toBe('done')
 expect(ui.doneRows().sort()).toEqual(['Worker','Worker-2'])
 send([['set','native',{status:'done'}],['set',tray,{quiet:true}]])
 expect(ui.props(tray)).toMatchObject({quiet:true,peek:null})
 expect(ui.children(tray)?.slice().sort()).toEqual(['native',...quiet])
 expect(p.peekRef).toBeNull()
})

test('native omp shares tray visibility, card order, peek and focus with external workers',()=>{
 const {p,workers,ui,flush,send,tray:nativeTray}=ompTray([w(workerId,'running')])
 const nativeCard='dock/3~1/0',nativePeek='dock/3~1/peek',externalCard='orch.tray.'+workerId
 const externalPeek='orch.tray.peek'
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
  expect(ui.props(nativeTray)?.peek).toBe('Worker')
  expect(ui.props(nativePeek)?.hidden).toBe(true)
  expect(send([['set',nativePeek,{hidden:false}],['set',nativeTray,{peek:'native-ref'}]]))
   .toEqual([['set',nativePeek,{hidden:true}],['set',nativeTray,{peek:'Worker'}]])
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
 expect(ui.children(nativeTray)).toEqual([nativeCard,'orch.tray.b','orch.tray.x','orch.tray.done'])
 expect(ui.props('orch.tray.done')?.count).toBe(2)
 send([['del',nativeTray]])
 expect(ui.nodes.has('orch.tray')).toBe(true)
 send([ompMount[3]])
 expect(ui.nodes.has('orch.tray')).toBe(false)
 expect(ui.children(nativeTray)).toEqual(['orch.tray.b','orch.tray.x','orch.tray.done'])
 expect(ui.props('orch.tray.done')?.count).toBe(2)
})

test('merged tray keeps active workers between live and settled native cards through moves and status changes',()=>{
 const {p,workers,ui,tray,flush,send}=ompTray([w('a','running'),w('b','queued'),{...w('c','done'),waiting:true},w('d','failed'),w('e','done')])
 const active=['orch.tray.a','orch.tray.b','orch.tray.c']
 const settled=['orch.tray.d','orch.tray.done','peek']
 send([...ompMount.slice(0,3),['add',tray,'dock',ompComposer,{id:tray,k:'col',p:{role:'omp.tray',batch:true},c:[
  nativeCardNode('live','running'),nativeCardNode('banner','done'),{id:'peek',k:'col',p:{role:'omp.tray.peek'}}
 ]}]])
 expect(ui.children(tray)).toEqual(['live',...active,'banner',...settled])
 expect(ui.props(tray)).toMatchObject({batch:true,readonly:false})
 expect(ui.props('orch.tray.c')).toMatchObject({waiting:true})
 expect(ui.props('orch.tray.a')).toMatchObject({waiting:false})
 expect(ui.props('orch.tray.a')).not.toHaveProperty('switchModel')
 send([['add','other',tray,'banner',nativeCardNode('other','stopped')]])
 expect(ui.children(tray)).toEqual(['live',...active,'other','banner',...settled])
 send([['move','banner',tray,'other']])
 expect(ui.children(tray)).toEqual(['live',...active,'banner','other',...settled])
 send([['set','banner',{status:'queued'}]])
 expect(ui.children(tray)).toEqual(['live','banner',...active,'other',...settled])
 send([['set','other',{waiting:true}]])
 expect(ui.children(tray)).toEqual(['live','banner','other',...active,...settled])
 send([['set','other',{waiting:false}],['set','banner',{status:'done'}]])
 expect(ui.children(tray)).toEqual(['live',...active,'banner','other',...settled])
 send([['del','banner']])
 expect(ui.children(tray)).toEqual(['live',...active,'other',...settled])
 workers[2].waiting=false
 p.workersUpdated();flush()
 expect(ui.children(tray)).toEqual(['live','orch.tray.a','orch.tray.b','other',...settled])
 expect(ui.props('orch.tray.done')?.count).toBe(2)
 workers.splice(0,workers.length,w('a','running'))
 p.workersUpdated();flush()
 expect(ui.children(tray)).toEqual(['live','orch.tray.a','other','peek'])
 workers[0].status='done'
 p.workersUpdated();flush()
 expect(ui.children(tray)).toEqual(['live','other','orch.tray.done','peek'])
 expect(ui.props('orch.tray.done')).toMatchObject({ref:'done',count:1})
})

test('a native Done card takes over standalone Done and shares its peek with external workers',()=>{
 const workers=[w('w_one','done'),w('w_two','stopped'),{...w('w_live','running'),waiting:true}]
 const tray=trayNode(workers)
 expect(tray.p).toMatchObject({batch:true,readonly:false})
 expect(tray.c[0].p).toMatchObject({waiting:true})
 expect(tray.c[0].p).not.toHaveProperty('switchModel')
 expect(tray.c[1].p).toMatchObject({item:'done',ref:'done',count:2})
 expect(trayNode(workers,null,false,0,true).p).toMatchObject({batch:false,readonly:true})
 const {p,injected,actions}=setup(workers)
 const ui=wireTree()
 const flush=()=>{for(const frame of injected.splice(0))ui.apply(frameOps(frame))}
 const send=(s:number,ops:any[])=>{ui.apply(acpOps(p,s,ops));flush()}
 send(1,[composerMount])
 const event=(id:string,act:string)=>oscEvent({sf:'acp',ev:'action',id,act,value:'done'})
 expect(p.input(event('orch.tray','tray.peek'))).toHaveLength(0)
 expect(injected.at(-1)).toContain('omp.tray.done.item')
 expect(p.input(event('orch.tray','tray.dismiss'))).toHaveLength(0)
 expect(actions).toEqual([])
 flush()
 send(2,[['add','native','dock',null,{id:'native',k:'col',p:{role:'omp.tray'},c:[
  {id:'native.done',k:'col',p:{role:'omp.tray.card',item:'done',ref:'done',status:'done',count:3}}
 ]}]])
 expect(p.peekRef).toBeNull()
 expect(ui.children('native')).toEqual(['orch.tray.w_live','native.done'])
 expect(ui.props('native.done')?.count).toBe(5)
 expect(p.input(event('native','tray.peek'))).toEqual(event('native','tray.peek'))
 expect(p.input(event('native','tray.open'))).toHaveLength(0)
 const page=tspFrameBody(injected.pop()!)
 const items=page.ops[0][4].c[0].c
 expect(items.map((item:any)=>item.p.label)).toEqual(['w_one','w_two','Open native Done'])
 expect(p.input(oscEvent({sf:page.sf,ev:'select',id:'orch.done.list',item:items[2].id}))).toEqual(event('native','tray.open'))
 send(3,[['set','native',{peek:'done'}],['add','native.peek','native',null,{
  id:'native.peek',k:'col',p:{role:'omp.tray.peek',ref:'done'},c:[
   {id:'native.list',k:'col',p:{role:'omp.tray.done'},c:[{id:'native.item',k:'row',p:{role:'omp.tray.done.item',ref:'sub'}}]}
  ]
 }]])
 expect(ui.children('native')).toEqual(['orch.tray.w_live','native.done','native.peek'])
 expect(ui.children('native.peek')).toEqual(['native.list'])
 expect(ui.children('native.list')?.map(id=>ui.props(id)?.ref??ui.props(id)?.text)).toEqual(['sub','Worker','Worker-2','+2 earlier'])
 send(4,[['set','native.done',{count:4}]])
 expect(ui.props('native.done')?.count).toBe(6)
 expect(p.input(event('native','tray.open'))).toHaveLength(0)
 const reopened=tspFrameBody(injected.pop()!)
 workers.splice(0,2);p.workersUpdated();flush()
 expect(p.input(oscEvent({sf:reopened.sf,ev:'select',id:'orch.done.list',item:items[2].id}))).toEqual(event('native','tray.open'))
 expect(ui.props('native.done')?.count).toBe(4)
 expect(ui.children('native.peek')).toEqual(['native.list'])
 expect(ui.children('native.list')).toEqual(['native.item'])
 expect(p.input(event('native','tray.open'))).toEqual(event('native','tray.open'))
})

const doneItem=(i:number)=>({id:'item'+i,k:'row',p:{role:'omp.tray.done.item',ref:'sub'+i}})
function mountDone(count?:number){
 const fixture=ompTray([w('w_one','done'),w('w_two','stopped'),w('w_live','running')])
 const {tray,send}=fixture
 const items:object[]=Array.from({length:count??6},(_,i)=>doneItem(i))
 if(count===undefined)items.push({id:'more',k:'text',p:{role:'omp.tray.done.more',text:'+3 earlier'}})
 const heads=(id:string,role:string)=>count===undefined?[{id,k:'row',p:{role},c:[{id:id+'.name',k:'text',p:{role:'omp.tray.name',text:'9 done'}}]}]:[]
 send([...ompMount,['set',tray,{hidden:false,peek:'done'}],
  ['add','live',tray,null,nativeCardNode('live','running')],
  ['add','done',tray,null,{id:'done',k:'col',p:{role:'omp.tray.card',item:'done',ref:'done',status:'done',count},
   c:heads('card','omp.tray.head')}],
  ['add','peek',tray,null,{id:'peek',k:'col',p:{role:'omp.tray.peek',ref:'done',hidden:false},c:[
   ...heads('header','omp.tray.peek.head'),
   {id:'list',k:'col',p:{role:'omp.tray.done'},c:items}
  ]}]
 ])
 return fixture
}

test('a suppressed native Done peek regains external rows when the peeked worker joins Done',()=>{
 const {p,ui,tray,workers,flush}=mountDone(1)
 p.input(ompAction('tray.peek=w_live','orch.tray.w_live'));flush()
 expect(ui.props('peek')?.hidden).toBe(true)
 expect(ui.props(tray)?.peek).toBe('Worker-3')
 workers[2].status='done'
 p.workersUpdated();flush()
 expect(ui.props(tray)?.peek).toBe('done')
 expect(ui.props('peek')?.hidden).toBe(false)
 expect(ui.props('done')?.count).toBe(4)
 expect(ui.doneRows().sort()).toEqual(['Worker','Worker-2','Worker-3','sub0'])
})

test('legacy Done labels without a count preserve native history beyond the six visible rows',()=>{
 const {ui}=mountDone()
 expect(ui.props('done')?.count).toBe(11)
 expect(ui.props('card.name')?.text).toBe('11 done')
 expect(ui.props('header.name')?.text).toBe('11 done')
 expect(ui.props('more')?.text).toBe('+3 earlier')
 expect(ui.children('peek')).toEqual(['header','list'])
 expect(ui.children('list')?.map(id=>ui.props(id)?.ref??id)).toEqual(['sub0','sub1','sub2','sub3','sub4','sub5','Worker','Worker-2','more'])
})

test('native and external Done details share a 50-row limit without truncating the count',()=>{
 const {ui,send}=mountDone(49)
 expect(ui.props('done')?.count).toBe(51)
 const rows=ui.doneRows()
 expect(rows).toHaveLength(50)
 const external=['Worker','Worker-2']
 expect(rows.filter(ref=>external.includes(ref as string))).toHaveLength(1)
 send([['set','done',{count:50}],['add','item49','list',null,doneItem(49)]])
 expect(ui.props('done')?.count).toBe(52)
 expect(ui.doneRows()).toEqual(Array.from({length:50},(_,i)=>'sub'+i))
 expect(ui.props(ui.children('list')!.at(-1)!)?.text).toBe('+2 earlier')
})

test('shared Done follows native list replacement, appended rows and quiet transitions',()=>{
 const {p,ui,workers,send,flush,tray}=mountDone(1)
 const refs=()=>ui.children('list')?.map(id=>ui.props(id)?.ref)
 const [one,two,live]=['Worker','Worker-2','Worker-3']
 send([['del','list'],['add','list','peek',null,{id:'list',k:'col',p:{role:'omp.tray.done'},c:[doneItem(2)]}]])
 expect(refs()).toEqual(['sub2',one,two])
 send([['add','item3','list',null,doneItem(3)],['set','done',{count:2}]])
 expect(refs()).toEqual(['sub2','sub3',one,two])
 workers[2].status='done'
 p.workersUpdated();flush()
 send([['del','live'],['set',tray,{quiet:true}]])
 expect(refs()).toEqual(['sub2','sub3'])
 expect(ui.props('done')?.count).toBe(2)
 send([['add','live',tray,'done',nativeCardNode('live','running')],['set',tray,{quiet:false}]])
 expect(refs()).toEqual(['sub2','sub3',one,two,live])
 send([['del','list']])
 expect(ui.children('peek')).toEqual(['orch.tray.done.list'])
 send([['add','list','peek',null,{id:'list',k:'col',p:{role:'omp.tray.done'},c:[doneItem(4),doneItem(5)]}]])
 expect(ui.children('peek')).toEqual(['list'])
 expect(refs()).toEqual(['sub4','sub5',one,two,live])
})

test('worker screens insert shared Done rows before the native earlier marker',async()=>{
 const {p,injected}=setup([w('w_live','running'),w('w_one','done')],async id=>screenDetail(id))
 p.input(inlineHello)
 ompOpen(p)
 const tray='dock/3~1'
 ompOps(p,1,[...ompMount,['set',tray,{hidden:false,peek:'done'}],
  ['add','done',tray,null,{id:'done',k:'col',p:{role:'omp.tray.card',item:'done',ref:'done',status:'done',count:4}}],
  ['add','peek',tray,null,{id:'peek',k:'col',p:{role:'omp.tray.peek',ref:'done'},c:[
   {id:'list',k:'col',p:{role:'omp.tray.done'},c:[doneItem(0),{id:'more',k:'text',p:{role:'omp.tray.done.more',text:'+3 earlier'}}]}
  ]}]
 ])
 injected.length=0
 await p.openWorkerChat('w_live')
 const ui=wireTree()
 for(const frame of injected)if(tspFrameBody(frame).sf.startsWith('orch.worker.screen.'))ui.apply(frameOps(frame))
 expect(ui.children('peek')).toEqual(['list'])
 expect(ui.children('list')?.map(id=>ui.props(id)?.ref??ui.props(id)?.text)).toEqual(['sub0','Worker-2','+3 earlier'])
})

test.each(['stop','kill'])('tray.batch.%s partitions and deduplicates selections before single-worker routing',action=>{
 const {p,actions}=setup([w('w_a','running'),w('w_b','queued')])
 const act='tray.batch.'+action
 const event=(refs:string[])=>ompEvent({ev:'action',id:'dock/3~1',act,value:JSON.stringify(refs)})
 ompOpen(p)
 ompOps(p,1,[...ompMount,['set','dock/3~1',{batch:true}]])
 expect(p.input(event(['w_b','w_a','w_b']))).toHaveLength(0)
 expect(actions.splice(0)).toEqual([['tray.'+action,'w_b'],['tray.'+action,'w_a']])
 const native=event(['native-a','native-b'])
 expect(p.input(native)).toEqual(native)
 expect(actions).toEqual([])
 expect(p.input(event(['native-a','w_a','native-a','w_b','native-b','w_a']))).toEqual(native)
 expect(actions).toEqual([['tray.'+action,'w_a'],['tray.'+action,'w_b']])
})

test('batch parsing rejects malformed selections atomically and respects native and viewer permissions',()=>{
 let readOnly=false
 const actions:string[][]=[],ui=wireTree(),frames:string[]=[]
 const p=new TspProxy({workers:()=>[w('w_a','running')],action:(act,id)=>actions.push([act,id!]),readOnly:()=>readOnly},frame=>{
  if(frame.startsWith('\x1b_tsp;f;'))frames.push(frame)
 })
 const flush=()=>{for(const frame of frames.splice(0))ui.apply(frameOps(frame))}
 const event=(value:unknown,id='native')=>Buffer.from(apc('e',{sf:'acp',ev:'act',id,act:'tray.batch.kill',value}))
 ui.apply(acpOps(p,1,[composerMount]));flush()
 for(const value of ['[','null','{}','[]','["w_a",1]','["w_a",""]','["w_a",null]',undefined,['w_a']]){
  expect(p.input(event(value,'orch.tray'))).toHaveLength(0)
 }
 expect(actions).toEqual([])
 expect(p.input(event('["w_a"]','orch.tray'))).toHaveLength(0)
 expect(actions.splice(0)).toEqual([['tray.kill','w_a']])
 ui.apply(acpOps(p,2,[['add','native','dock',null,{id:'native',k:'col',p:{role:'omp.tray',batch:true,readonly:true}}]]));flush()
 expect(ui.props('native')).toMatchObject({readonly:false,batch:true})
 const mixed=event('["w_a","other"]')
 expect(p.input(mixed)).toHaveLength(0)
 expect(actions.splice(0)).toEqual([['tray.kill','w_a']])
 ui.apply(acpOps(p,3,[['set','native',{readonly:false,batch:false}]]));flush()
 expect(ui.props('native')).toMatchObject({readonly:false,batch:false})
 expect(p.input(mixed)).toHaveLength(0)
 ui.apply(acpOps(p,4,[['set','native',{batch:true}]]));flush()
 expect(ui.props('native')).toMatchObject({readonly:false,batch:true})
 readOnly=true
 p.workersUpdated();flush()
 expect(ui.props('native')).toMatchObject({readonly:true,batch:false})
 expect(p.input(mixed)).toHaveLength(0)
 expect(actions).toEqual([])
})

test('tray menu clicks distinguish projected workers from native cards sharing their raw IDs',()=>{
 const worker={...w('w_123','running'),name:'Review'}
 const {p,actions,injected}=setup([worker]),ui=wireTree(),tray='dock/3~1'
 ompOpen(p)
 ui.apply(ompOps(p,1,[...ompMount,['add','native',tray,null,nativeCardNode('native','running')],['set','native',{ref:worker.id}]]))
 const card=ui.props('orch.tray.'+worker.id)!
 const {menu}=card.actions as {menu:{id:string}[]}
 for(const item of menu){
  const native=ompAction(item.id.replace(String(card.ref),worker.id),tray)
  expect(p.input(native)).toEqual(native)
  expect(p.input(ompAction(item.id,tray))).toHaveLength(0)
 }
 expect(actions).toEqual([['tray.stop',worker.id],['tray.kill',worker.id]])
 expect(injected.join('')).toContain('orch.to.input.'+worker.id)
 ui.apply(ompOps(p,2,[['set',tray,{readonly:true}]]))
 ui.apply(injected.splice(0).flatMap(frameOps))
 expect(ui.props('orch.tray.'+worker.id)?.actions).toEqual({menu})
 actions.length=0
 for(const item of menu){
  expect(p.input(ompAction(item.id.replace(String(card.ref),worker.id),tray))).toHaveLength(0)
  expect(p.input(ompAction(item.id,tray))).toHaveLength(0)
 }
 expect(actions).toEqual([['tray.stop',worker.id],['tray.kill',worker.id]])
})

test('native omp worker and workplane actions pass through while external worker actions are local',()=>{
 const id='w_123'
 const {p,injected,actions,workers}=setup([w(id,'running')])
 ompOpen(p)
 ompOps(p,1,ompMount)
 for(const act of ['tray.open=subagent-1','tray.peek=subagent-1','tray.stop=subagent-1','tray.dismiss=subagent-1',
  'tray.kill=subagent-1','tray.thread=subagent-1','agent.steer=subagent-1','fleet.tape','fleet.open=subagent-1','tray.peek=']){
  const event=ompAction(act)
  expect(Buffer.from(p.input(event))).toEqual(event)
 }
 expect(actions).toEqual([])
 expect(p.input(ompAction('tray.peek='+id))).toHaveLength(0)
 expect(injected.at(-1)).toContain('orch.tray.peek.stop')
 expect(injected.at(-1)).not.toContain('orch.tray.peek.dismiss')
 expect(p.input(ompAction('tray.peek='))).toHaveLength(0)
 expect(p.input(ompAction('tray.stop='+id))).toHaveLength(0)
 expect(actions).toEqual([['tray.stop',id]])
 workers[0].status='stopped';p.workersUpdated()
 expect(p.input(ompAction('tray.peek='+id))).toHaveLength(0)
 expect(injected.at(-1)).toContain('orch.tray.peek.dismiss')
 expect(injected.at(-1)).not.toContain('orch.tray.peek.stop')
 expect(p.input(ompAction('tray.peek='))).toHaveLength(0)
 expect(p.input(ompAction('fleet.tape','orch.test'))).toHaveLength(0)
 expect(p.input(ompAction('fleet.tape=off'))).toHaveLength(0)
 expect(p.input(ompAction('tray.open='+id))).toHaveLength(0)
 expect(frameOps(injected.at(-1)!)).toContainEqual(['focus',`orch.worker.input.${id}`])
 p.output(Buffer.from(apc('o',{id:'s:10',mode:'screen',role:'omp.app.workplanes'})))
 const workplane=oscEvent({sf:'s:10',ev:'act',act:'tray.open=w_123',id:'main/1'})
 expect(Buffer.from(p.input(workplane))).toEqual(workplane)
 expect(Buffer.from(p.input(Buffer.from('q'))).toString()).toBe('q')
 p.output(Buffer.from(apc('x',{id:'s:10'})))
 expect(p.input(Buffer.from('worker draft'))).toHaveLength(0)
})

test('fleet composer joins live transcript agents to Inspector and replaces direct editor controls once',()=>{
 const workers=[w('w_123','running'),w('w_456','running')]
 const {p,ui,send,flush}=ompTray(workers)
 const editor=(id:string)=>['add',id,'dock',null,{id,k:'col',p:{role:'omp.editor'},c:[
  {id:id+'/to',k:'row',p:{role:'omp.composer.to'}},
  {id:id+'/line',k:'row',p:{role:'omp.composer.line'},c:[{id:id+'/line/input',k:'editor'}]},
  {id:id+'/bar',k:'row',p:{role:'omp.composer.bar'},c:[{id:id+'/bar/send',k:'kbd',p:{role:'omp.composer.send'}}]},
 ]}]
 send([...ompMount.slice(0,2),['add','dock/1','dock',null,{id:'dock/1',k:'col',p:{role:'omp.tray'}}],editor('dock/0')])
 p.workersUpdated();flush()
 for(const {id} of workers){
  const ref=ui.props('orch.tray.'+id)?.ref
  expect(ref).toBeTruthy()
  expect(ui.props('orch.agent.'+id)?.name).toBe(ref)
  expect(ui.children('main')?.filter(child=>child==='orch.agent.wrap.'+id)).toEqual(['orch.agent.wrap.'+id])
 }
 p.input(ompAction('tray.open='+ui.props('orch.tray.'+workers[0].id)?.ref,'dock/1'));flush()
 const opened=(id:string)=>{
  expect(ui.children(id)).toEqual([id+'/to','orch.composer.focus','orch.worker.line','orch.worker.bar','orch.worker.controls',id+'/line',id+'/bar'])
  for(const part of ['/to','/line','/bar'])expect(ui.props(id+part)?.hidden).toBe(true)
 }
 opened('dock/0')
 send([['del','dock/0']])
 expect(ui.nodes.has('orch.worker.line')).toBe(false)
 send([editor('dock/2')])
 opened('dock/2')
 send([ompMount[2]])
 expect(ui.props('dock/2/line')?.hidden).toBe(false)
 expect(ui.nodes.get('orch.worker.composer')?.parent).toBe(ompComposer)
 send([['del',ompComposer]])
 opened('dock/2')
 p.input(ompAction('orch.exit_worker','orch.composer.exit'));flush()
 expect(ui.children('dock/2')).toEqual(['dock/2/to','dock/2/line','dock/2/bar'])
 for(const part of ['/to','/line','/bar'])expect(ui.props('dock/2'+part)?.hidden).toBe(false)
})

test('native omp worker chat keeps edits, paste, undo, send and Escape local and restores its editor',()=>{
 const id='w_123'
 const {p,injected,sent,actions,workers}=setup([w(id,'running')])
 ompOpen(p)
 ompOps(p,1,[...ompMount,userPrompt('main/3','A human prompt')])
 expect(p.input(ompAction('tray.open='+id))).toHaveLength(0)
 const opened=frameOps(injected.at(-1)!)
 const composer=opened.find(op=>op[0]==='add'&&op[1]==='orch.worker.composer')!
 expect(composer.slice(2,4)).toEqual([ompComposer,null])
 expect(composer[4].p).toMatchObject({role:'omp.editor',composerPart:'composer',markdown:true})
 expect(composer[4].c[0].c[0].p.text).toBe('Worker')
 const input=composer[4].c[1].c[0].id
 for(const node of [ompEditor,ompLine,ompBar,'main/3'])expect(opened).toContainEqual(['set',node,{hidden:true}])
 expect(ompOps(p,2,[['focus',ompInput],['set',ompLine,{hidden:false}]])).toEqual([
  ['set',ompLine,{hidden:false}],['set',ompLine,{hidden:true}],
 ])
 expect(p.input(ompEvent({ev:'edit',id:ompInput,from:0,to:0,text:'stale',cursor:5}))).toHaveLength(0)
 expect(p.input(ompEvent({ev:'send',id:ompInput,text:'stale'}))).toHaveLength(0)
 expect(p.input(ompEvent({ev:'edit',id:input,from:0,to:0,text:'hello',cursor:5}))).toHaveLength(0)
 expect(p.input(Buffer.from('\x1b[200~ world\x1b[201~'))).toHaveLength(0)
 expect(p.input(ompEvent({ev:'undo',id:input}))).toHaveLength(0)
 expect(frameOps(injected.at(-1)!)).toEqual([['set',input,{text:'hello',cursor:5}]])
 expect(p.input(Buffer.from('\r'))).toHaveLength(0)
 expect(sent).toEqual([[id,'hello','steer']])
 expect(p.input(Buffer.from('\x1b'))).toHaveLength(0)
 expect(actions).toEqual([['tray.stop',id]])
 workers[0].status='done';p.workersUpdated()
 expect(p.input(Buffer.from('\x1b'))).toHaveLength(0)
 const exited=frameOps(injected.at(-1)!)
 expect(exited).toContainEqual(['del','orch.worker.composer'])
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

function toggleRow(p:TspProxy,injected:string[],id:string,sf='acp'){
 const receipt=id.startsWith('orch.receipt.')
 const act=receipt?'orch.receipt.toggle':'orch.row.toggle'
 const value=receipt?id:id.slice('orch.row.'.length)
 const start=injected.length
 expect(p.input(oscEvent({ev:'action',sf,id:id+'.head',act,value}))).toHaveLength(0)
 return injected.slice(start).flatMap(frameOps)
}

test('native omp retains Fold work and upgrades only delegation tools and marked receipts',()=>{
 const id='w_123'
 const {p,injected,workers}=setup([])
 const ui=wireTree()
 ompOpen(p)
 const nativeTool=['add','main/4','main',null,{id:'main/4',k:'tool',p:{
  name:'task',role:'omp.tool.task',collapsed:false,preview:{lines:10},
 }}]
 const mounted=ompOps(p,1,[...ompMount,nativeTool])
 expect(mounted).toContainEqual(nativeTool)
 ui.apply(mounted)
 const fold=['set','main/4',{collapsed:false,preview:{lines:2}}]
 expect(ompOps(p,2,[fold])).toEqual([fold])
 ui.apply([fold])
 workers.push({...w(id,'running'),summary:'Checked the result.'})
 p.workersUpdated()
 const inline='orch.agent.wrap.'+id
 ui.apply(injected.splice(0).flatMap(frameOps))
 expect(ui.children('main')).toEqual(['main/4',inline])
 const wake=`Worker ${id} done: Review complete. Checked the result.`
 const prompt=userPrompt('main/5',wake)
 const delegate=['add','main/6','main',null,{id:'main/6',k:'tool',p:{name:'delegate_task',role:'omp.tool.delegate_task'},c:[
  {id:'main/6/0',k:'rows',p:{lines:[`delegate_task worker_id=${id}`]}},
 ]}]
 const receipt=['add','main/7','main',null,{id:'main/7',k:'col',p:{role:'omp.custom'},c:[
  {id:'main/7/0',k:'rows',p:{lines:['[tern-orch-receipt] '+wake]}},
 ]}]
 const updated=ompOps(p,3,[prompt,delegate,ompReply('main/reply'),receipt,ompReply('main/after')])
 ui.apply(updated)
 ui.apply(injected.splice(0).flatMap(frameOps))
 expect(updated.some(op=>op[0]==='set'&&op[1]==='main/5')).toBe(false)
 expect(updated).toContainEqual(['set','main/6',{hidden:true}])
 expect(ui.children('main')).toEqual(['main/4','main/5','main/6',inline,'main/reply','orch.receipt.main/7.0','main/7','main/after'])
 expect(updated).toContainEqual(['set','main/7',{hidden:true}])
 const card=updated.find(op=>op[0]==='add'&&op[1]==='orch.receipt.main/7.0')?.[4]
 expect(card.p).toMatchObject({role:'omp.fleet.receipt',ref:id})
 expect(card.c[0].c[0].p).toMatchObject({role:'orch.avatar',icon:'provider:openai'})
 const opened=toggleRow(p,injected,card.id,ompSurface)
 expect(card.c[1].c[0].p.text).toBe('Review complete. Checked the result.')
 expect(opened).toContainEqual(['set',card.id+'.detail',{role:'orch.receipt.detail.open'}])
 expect(card.c[0].c.at(-1).c[0].p.actions.click).toBe('tray.open='+id)
 ui.apply(ompOps(p,4,[['del','main/6']]))
 ui.apply(injected.splice(0).flatMap(frameOps))
 expect(ui.children('main')).toEqual(['main/4','main/5','main/reply',inline,card.id,'main/7','main/after'])
})

function ompReply(id:string){
 return ['add',id,'main',null,{id,k:'md',p:{role:'omp.assistant',text:'Final reply'}}]
}

test('native omp keeps six eval workers before the final reply through settlement and the next turn',()=>{
 const {p,workers,ui,send,flush}=ompTray([])
 send([...ompMount,userPrompt('main/1','Review'),['add','main/2','main',null,{id:'main/2',k:'tool',p:{role:'omp.tool.eval'}}]])
 const ids=Array.from({length:6},(_,i)=>'w_'+String(i+1).repeat(16))
 workers.push(...ids.map(id=>w(id,'running')))
 p.workersUpdated();flush()
 const batch=['main/1','main/2',...ids.map(id=>'orch.agent.wrap.'+id)]
 expect(ui.children('main')).toEqual(batch)
 send([ompReply('main/3')])
 expect(ui.children('main')).toEqual([...batch,'main/3'])
 for(const worker of workers)worker.status='done'
 p.workersUpdated();flush()
 expect(ui.children('main')).toEqual([...batch,'main/3'])
 send([userPrompt('main/4','Next'),ompReply('main/5')])
 expect(ui.children('main')).toEqual([...batch,'main/3','main/4','main/5'])
})

test('native omp keeps delegation cards beside their shared fold after tool deletion and across turns',()=>{
 const first=workerId,second='w_fedcba9876543210',third='w_aaaaaaaaaaaaaaaa'
 const {p,workers,ui,send,flush}=ompTray([w(first,'running'),w(second,'running')])
 const add=(id:string,p:Record<string,unknown>,before:string|null=null)=>['add',id,'main',before,{id,k:'col',p}]
 const delegate=(id:string,worker:string)=>['add',id,'main',null,{
  id,k:'tool',p:{role:'omp.tool.delegate_task'},c:[{id:id+'/result',k:'rows',p:{lines:[`delegate_task worker_id=${worker}`]}}],
 }]
 const firstCard='orch.agent.wrap.'+first,secondCard='orch.agent.wrap.'+second
 send([...ompMount,add('main/0',{role:'omp.welcome.block'}),userPrompt('main/3','Find cats')])
 send([delegate('main/4',first),delegate('main/4b',second),ompReply('main/6')])
 expect(ui.children('main')).toEqual(['main/0','main/3','main/4',firstCard,'main/4b',secondCard,'main/6'])
 send([add('main/5',{title:'Worked for 1m 03s'},'main/4'),['move','main/4','main/5',null],['move','main/4b','main/5',null]])
 const folded=['main/0','main/3','main/5',firstCard,secondCard,'main/6']
 expect(ui.children('main')).toEqual(folded)
 expect(ui.nodes.get(firstCard)?.parent).toBe('main')
 send([['del','main/4'],['del','main/4b']])
 expect(ui.children('main')).toEqual(folded)
 send([userPrompt('main/7','Find dogs'),delegate('main/8',third),['del','main/8'],
  add('main/9',{title:'Worked for 5s'}),userPrompt('main/10','New turn')])
 workers.push(w(third,'done'));p.workersUpdated();flush()
 expect(ui.children('main')).toEqual([...folded,'main/7','main/9','orch.agent.wrap.'+third,'main/10'])
 send([['del','main/10'],['del','main/9'],['del','main/7']])
 p.workersUpdated();flush()
 const shortcut='orch.roster.agent.'+third
 expect(ui.children('main')?.filter(id=>id!==shortcut||!ui.props(id)?.hidden)).toEqual(folded)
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
 const style=JSON.parse(written[3].slice(8,-2))
 expect(style).toMatchObject({sf:'acp',name:'orch-avatars'})
 for(const selector of ['orch.agent.wrap','orch.avatar','orch.peer','orch.peer.out','orch.composer.model.icon','omp.welcome.logo','orch.row.open'])expect(style.css).toContain(selector)
 expect(style.css).toContain('inset 3px 0 0 var(--accent)')
 expect(style.css).toContain('inset 3px 0 0 var(--t3)')
 expect(style.css).toContain('padding-left: 24px')
 for(const ink of ['warn','ok','bad'])expect(style.css).toContain('color: var(--'+ink+'-ink)')
 expect(style.css).toContain('.sf-col > .sf-row[data-role="orch.line"], .sf-col > .sf-row[data-role="orch.line"].sf-act { align-self: stretch; width: 100%; }')
 expect(style.css).toContain('[data-role="omp.fleet.receipt"]:not(.sf-work-open) > [data-role="orch.receipt.detail"] { display: none; }')
 expect(style.css).toMatch(/sf-work-open.*orch\.receipt\.detail\.open.*omp\.fleet\.receipt\.line.*display: none/)
 expect(style.css).toMatch(/sf-agent\.open.*background: transparent; border: none; box-shadow: none/)
 expect(style.css).not.toContain('orch.g.')
 expect(style.css).not.toContain('.sf-work-ic::before')
 expect(style.css).toContain('.sf-col[data-role="omp.fleet.receipt"][data-status="asked"] [data-role="omp.fleet.receipt.verb"] { color: var(--warn-ink); }')
 expect(style.css).toContain('.sf-col[data-role="omp.fleet.receipt"][data-status="done"] [data-role="omp.fleet.receipt.verb"] { color: var(--ok-ink); }')
 expect(style.css).toContain('.sf-col[data-role="omp.fleet.receipt"][data-status="failed"] [data-role="omp.fleet.receipt.verb"] { color: var(--bad-ink); }')
 expect(style.css).toContain('.sf-col[data-role="omp.fleet.receipt"][data-status="stopped"] [data-role="omp.fleet.receipt.verb"] { color: var(--t3); }')
 expect(style.css).toContain('[data-role="orch.handoff.from"]')
 expect(style.css).toContain('[data-role="orch.handoff.arrow"]')
 expect(style.css).toMatch(/orch\.row\.open.*background: transparent; border: none; box-shadow: none/)
 expect(style.css).toMatch(/omp\.fleet\.receipt.*::after.*content: none/)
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

const chipsId='dock.composer.editor.chips'
function composerChip(n:number,blob?:string,kind='image'){
 const key='a'+n,id=chipsId+'.'+key
 return {id,k:'card',p:{key,role:'omp.composer.chip',kind,head:'#'+(n+1)},c:[
  {id:id+'.picture',k:'image',p:{key:'picture',blob,alt:'Image '+(n+1),w:2,h:2,actions:{click:'annotate'}}},
  {id:id+'.size',k:'text',p:{text:'2×2'}},
 ]}
}
function composerDraft(...chips:ReturnType<typeof composerChip>[]){
 const {p}=setup([])
 acpOps(p,1,[['add','dock','acp',null,{id:'dock',k:'col',c:[
  {id:'dock.composer',k:'col',p:{role:'omp.composer'},c:[
   {id:chipsId,k:'row',p:{role:'omp.composer.chips'},c:chips},
  ]},
 ]}]])
 return p
}
function capturedChip(p:TspProxy,index:number,value:number){
 const bytes=encodePng(new Uint8Array([value,0,0,255]),1,1)
 p.input(Buffer.from(pasteReply('image/png',bytes)))
 return composerChip(index,imageBlob(bytes,'image/png')!.id)
}
function imageTurn(count:number,id='main.e1'){
 return ['add',id,'main',null,{id,k:'card',p:{role:'omp.user',tone:'user'},c:[
  {id:id+'.tools',k:'row',p:{role:'omp.user.tools'}},
  {id:id+'.body',k:'md',p:{text:'Look at this'}},
  {id:id+'.images',k:'badge',p:{key:'images',text:count+' image'+(count===1?'':'s')}},
 ]}] as const
}
test('live ACP submit promotes the image badge in place using the outgoing chip blob',()=>{
 const p=composerDraft(),chip=capturedChip(p,0,12),turn=imageTurn(1)
 acpOps(p,2,[['add',chip.id,chipsId,null,chip]])
 p.input(Buffer.from('\r'))
 const clear=[['set',chipsId,{hidden:true}],['del',chip.id]]
 const [added,...rest]=acpOps(p,3,[turn,...clear])
 expect(rest).toEqual(clear)
 expect(added[4].c.slice(0,2)).toEqual(turn[4].c.slice(0,2))
 expect(added[4].c[2]).toEqual({
  id:'main.e1.images',k:'row',p:{key:'images',role:'omp.user.images',gap:'xs',wrap:true},
  c:[{id:'main.e1.images.i0',k:'image',p:{key:'i0',role:'omp.user.image',blob:chip.c[0].p.blob}}],
 })
 expect(JSON.stringify(added)).not.toContain('1 image')
})

test('picker-tap negotiates native media and stable image keys together on each hello',()=>{
 const {p}=setup([])
 for(const features of [['links'],['links','picker-tap'],undefined,['picker-tap'],['annotate','links']]){
  p.input(Buffer.from(apc('r',{r:'hello',features})))
  const native=features?.includes('picker-tap')??false
  expect(p['mediaDrop'].nativeMedia).toBe(native)
  expect(p['composerImages'].stableKeys).toBe(native)
 }
})

test('Tern 1.0.2 receives only native paths and one image attachment per mixed drop after prose',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'tern-drop-'))
 const writes:string[]=[]
 let started=Promise.withResolvers<void>()
 const p=new TspProxy({workers:()=>[],action(){},writeChild(data){writes.push(data);started.resolve()}},()=>{})
 try{
  const paths=['voice.wav','clip one.mp4','test image.png'].map(name=>join(dir,name))
  for(const path of paths)writeFileSync(path,encodePng(new Uint8Array(4),1,1))
  const [audio,video,image]=paths.map(path=>pathToFileURL(path).href)
  const hello=(features:string[])=>p.input(Buffer.from(apc('r',{r:'hello',features})))
  const paste=(text:string)=>Buffer.from('\x1b[200~'+text+'\x1b[201~')
  const clipboard=(text:string,mime='text/uri-list')=>Buffer.from(pasteReply(mime,Buffer.from(text),'drop'))
  hello(['annotate','links','picker-tap'])
  const plain=paths.slice(0,2).map(path=>"'"+path.replaceAll("'","'\\''")+"'").join(' ')
  const urls=[audio,image,video]
  for(const [bytes,expected] of [
   [paste(urls.join(' ')),paste(plain)],
   [clipboard(urls.join('\r\n')),clipboard(audio+'\r\n'+video)],
   [clipboard(urls.join(' '),'text/plain'),clipboard(plain,'text/plain')],
  ]){
   const split=bytes.indexOf('status=DONE')>0?bytes.lastIndexOf('\x1b]5522;'):10
   const prefix=Buffer.from('describe')
   expect(Buffer.concat([p.input(Buffer.concat([prefix,bytes.subarray(0,split)])),p.input(bytes.subarray(split))])).toEqual(Buffer.concat([prefix,expected]))
   await started.promise
   expect(writes).toHaveLength(1)
   expect(writes[0]).toContain(Buffer.from('image/png').toString('base64'))
   p['mediaDrop'].childRead(p['mediaDrop'].localRead)
   await Promise.resolve()
   expect(writes[1]).toBe(pasteReply('image/png',encodePng(new Uint8Array(4),1,1)))
   writes.length=0
   started=Promise.withResolvers<void>()
  }
  expect(p.input(paste(image))).toHaveLength(0)
  expect(Buffer.from(p.input(clipboard(image))).toString()).not.toContain('status=DATA')
  p.resetSession()
  hello(['annotate','links'])
  expect(p.input(paste(video))).toHaveLength(0)
  expect(Buffer.from(p.input(clipboard(audio))).toString()).not.toContain('status=DATA')
  p.resetSession()
  p.input(oscEvent({ev:'features',features:['links','picker-tap']}))
  const mixed=clipboard(image+'\r\n#'+'x'.repeat(3200)+'\r\n'+video)
  const second=mixed.lastIndexOf('status=DATA')
  expect(Buffer.concat([p.input(mixed.subarray(0,second)),p.input(mixed.subarray(second))])).toEqual(clipboard(video))
 }finally{
  p.resetSession()
  rmSync(dir,{recursive:true,force:true})
 }
})

test('clipboard replies precede interactive text and edits submitted with DONE in the same chunk',()=>{
 const paste=pasteReply('image/png',encodePng(new Uint8Array(4),1,1))
 const data=paste.indexOf('\x1b]5522;',1),done=paste.lastIndexOf('\x1b]5522;')
 const id='dock.composer.line.input',text='new text'
 const edit=oscEvent({ev:'edit',id,text,from:0,to:0,cursor:text.length})
 const send=oscEvent({ev:'send',id,text})
 for(const split of [0,data,done])for(const typed of ['new text\r',Buffer.concat([edit,send]).toString('latin1')]){
  const writes:string[]=[]
  const p=new TspProxy({workers:()=>[],action(){},writeChild:data=>writes.push(data)},()=>{})
  acpOps(p,1,[composerMount])
  const input=(chunk:string)=>Buffer.from(p.input(Buffer.from(chunk,'latin1'),true)).toString('latin1')
  const prefix=split?input(paste.slice(0,split)):''
  expect(prefix).toBe(split?paste.slice(0,data):'')
  const result=input(paste.slice(split,done)+typed+paste.slice(done)+'tail')
  expect(writes.join('')).toBe(split?paste.slice(data)+typed:'')
  expect(result).toBe(split?'tail':paste+typed+'tail')
  expect(p['mediaDrop'].pending).toBe(false)
 }
})

test('mixed drops hold Enter and TSP sends, not host replies, until the image read completes',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'tern-order-'))
 const image=join(dir,'image.png'),voice=join(dir,'voice.wav')
 const bytes=encodePng(new Uint8Array(4),1,1)
 const writes:string[]=[]
 let started=Promise.withResolvers<void>(),finished=Promise.withResolvers<void>()
 const p=new TspProxy({workers:()=>[],action(){},writeChild(data){
  writes.push(data)
  if(writes.length===1)started.resolve()
  if(data.endsWith('next'))finished.resolve()
 }},()=>{})
 try{
  writeFileSync(image,bytes)
  writeFileSync(voice,'voice')
  p.input(oscEvent({ev:'features',features:['picker-tap']}))
  const bracket=(text:string)=>Buffer.from('\x1b[200~'+text+'\x1b[201~')
  const clipboard=(text:string)=>Buffer.from(pasteReply('text/uri-list',Buffer.from(text),'drop'))
  const urls=[voice,image].map(path=>pathToFileURL(path).href)
  const mixed=bracket(urls.join(' ')),native=bracket("'"+voice.replaceAll("'","'\\''")+"'")
  const send=oscEvent({ev:'send',sf:'acp',id:'dock.composer.line.input',text:'describe'})
  const button={id:'dock.composer.bar.send',k:'kbd',p:{keys:['enter'],role:'omp.composer.send',actions:{click:'click'}}}
  const model={id:'dock.composer.bar.model',k:'row',p:{role:'omp.composer.model',actions:{click:'click'}}}
  acpOps(p,1,[composerMount,['add',button.id,'dock.composer.bar',null,button],['add',model.id,'dock.composer.bar',button.id,model]])
  const click=Buffer.from(apc('e',{ev:'action',sf:'acp',id:button.id,act:button.p.actions.click}))
  const selectModel=oscEvent({ev:'action',sf:'acp',id:model.id,act:model.p.actions.click})
  const reply=Buffer.from(apc('r',{r:'blobs',have:[]}))
  expect(p.input(Buffer.concat([native,send]))).toEqual(Buffer.concat([native,send]))
  const altEnter=Buffer.from('\x1b\r')
  for(const [drop,expected,submit,split=Math.ceil(submit.length/2)] of [
   [mixed,native,Buffer.from('\r')],
   [mixed,native,altEnter,altEnter.length],
   [mixed,native,altEnter],
   [mixed,native,Buffer.from('\x1b[13;5u')],
   [clipboard(urls.join('\r\n')),clipboard(urls[0]),send],
   [mixed,native,Buffer.from(apc('e',{ev:'action',sf:'acp',act:'submit'}))],
   [mixed,native,click],
  ] as const){
   expect(p.input(Buffer.concat([drop,submit.subarray(0,split)]),true)).toEqual(expected)
   await started.promise
   expect(p.input(Buffer.concat([submit.subarray(split),Buffer.from('next'),reply]),true)).toEqual(reply)
   expect(p.input(selectModel,true)).toEqual(selectModel)
   expect(p.input(Buffer.from('\x1b[?1;2c'),true)).toEqual(Buffer.from('\x1b[?1;2c'))
   expect(writes).toHaveLength(1)
   p.output(Buffer.from(p['mediaDrop'].localRead+'\x1b\\'))
   await finished.promise
   expect(writes.slice(1).join('')).toBe(pasteReply('image/png',bytes)+submit.toString('latin1')+'next')
   if(submit===altEnter)expect(writes.some(data=>data.includes('\x1b\r'))).toBe(true)
   writes.length=0
   started=Promise.withResolvers<void>()
   finished=Promise.withResolvers<void>()
  }
  expect(p.input(Buffer.concat([mixed,Buffer.from('\r')]),true)).toEqual(native)
  await started.promise
  vi.useFakeTimers()
  try{
   expect(p.input(Buffer.from('\x1b'),true)).toHaveLength(0)
   vi.advanceTimersByTime(30)
   expect(writes).toHaveLength(1)
  }finally{vi.useRealTimers()}
  expect(p.input(Buffer.from('next'),true)).toHaveLength(0)
  p.output(Buffer.from(p['mediaDrop'].localRead+'\x1b\\'))
  await finished.promise
  expect(writes.slice(1).join('')).toBe(pasteReply('image/png',bytes)+'\r\x1bnext')
  writes.length=0
  started=Promise.withResolvers<void>()
  const bridge=createTrayBridge({pane:'pane',sourceAgent:'codex',proxy:()=>p,onWorkers(){},request:()=>undefined,isReadOnly:()=>false})
  for(const cancel of [()=>p.resetSession(),()=>bridge.switchSession()]){
   expect(p.input(Buffer.concat([mixed,send,click,click.subarray(0,20)]),true)).toEqual(native)
   await started.promise
   cancel()
   expect(p.input(click.subarray(20),true)).toHaveLength(0)
   p.output(Buffer.from(p['mediaDrop'].localRead+'\x1b\\'))
   await Promise.resolve()
   expect(writes).toHaveLength(1)
   expect(p.input(Buffer.from('new\r'))).toEqual(Buffer.from('new\r'))
   writes.length=0
   started=Promise.withResolvers<void>()
  }
 }finally{
  p.resetSession()
  rmSync(dir,{recursive:true,force:true})
 }
})

test('fragmented alternate submits follow image reads and reset discards only the unfinished key',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'tern-key-order-'))
 const image=join(dir,'image.png'),bytes=encodePng(new Uint8Array(4),1,1)
 const paste=Buffer.from('\x1b[200~'+pathToFileURL(image).href+'\x1b[201~')
 const reply=Buffer.from('\x1b[?1;2c')
 try{
  writeFileSync(image,bytes)
  for(const key of ['\x1b\r','\x1bOM','\x1b[57414u','\x1b[13::13;5:1;13u','\x1b[113:81;5:1u']){
   const writes:string[]=[]
   const started=Promise.withResolvers<void>(),finished=Promise.withResolvers<void>()
   const p=new TspProxy({workers:()=>[],action(){},writeChild(data){
    writes.push(data)
    if(writes.length===1)started.resolve()
    if(data.endsWith('next'))finished.resolve()
   }},()=>{})
   try{
    expect(p.input(paste,true)).toHaveLength(0)
    await started.promise
    for(const ch of key)expect(p.input(Buffer.from(ch),true)).toHaveLength(0)
    expect(p.input(Buffer.from('next'),true)).toHaveLength(0)
    expect(p.input(reply,true)).toEqual(reply)
    p.output(Buffer.from(p['mediaDrop'].localRead+'\x1b\\'))
    await finished.promise
    expect(writes.slice(1).join('')).toBe(pasteReply('image/png',bytes)+key+'next')
    expect(p.input(paste,true)).toHaveLength(0)
    const split=Math.min(2,key.length-1)
    expect(p.input(Buffer.from(key.slice(0,split)),true)).toHaveLength(0)
    p.resetSession()
    for(const ch of key.slice(split,-1))expect(p.input(Buffer.from(ch),true)).toHaveLength(0)
    expect(p.input(Buffer.from(key.slice(-1)+'new\r'),true)).toEqual(Buffer.from('new\r'))
   }finally{p.resetSession()}
  }
 }finally{rmSync(dir,{recursive:true,force:true})}
})

test('live ACP thumbnails follow chip order and current blobs, ignoring other media previews',()=>{
 const p=composerDraft()
 const edited=capturedChip(p,0,1).c[0].p.blob,first=composerChip(0,'original'),video=composerChip(1,'poster','video'),last=capturedChip(p,2,2)
 acpOps(p,2,[['add',last.id,chipsId,null,last],['add',first.id,chipsId,last.id,first],['add',video.id,chipsId,last.id,video]])
 acpOps(p,3,[['set',first.c[0].id,{blob:edited}]])
 p.input(oscEvent({ev:'send',id:'dock.composer.line.input',text:'Look at this'}))
 const ops=acpOps(p,4,[['del',last.id],['del',video.id],['del',first.id],imageTurn(2)])
 const images=ops.at(-1)[4].c[2]
 expect(images.p.role).toBe('omp.user.images')
 expect(images.c.map((n:any)=>n.p.blob)).toEqual([edited,last.c[0].p.blob])
 expect(JSON.stringify(ops)).not.toContain('2 images')
})

test('ACP honors chip moves and only reuses blobs from the current draft',()=>{
 const p=composerDraft(),a=capturedChip(p,0,1),b=capturedChip(p,1,2)
 acpOps(p,2,[['add',a.id,chipsId,null,a],['add',b.id,chipsId,null,b],['move',b.id,chipsId,a.id]])
 p.input(Buffer.from('\r'))
 const [first]=acpOps(p,3,[imageTurn(2),['set',chipsId,{hidden:true}],['del',a.id],['del',b.id]])
 expect(first[4].c[2].c.map((n:any)=>n.p.blob)).toEqual([b.c[0].p.blob,a.c[0].p.blob])
 const fresh=capturedChip(p,0,3)
 acpOps(p,4,[['set',chipsId,{hidden:false}],['add',fresh.id,chipsId,null,fresh]])
 p.input(Buffer.from('\r'))
 const [second]=acpOps(p,5,[imageTurn(1,'main.e2'),['del',fresh.id]])
 expect(second[4].c[2].c.map((n:any)=>n.p.blob)).toEqual([fresh.c[0].p.blob])
 const unrelated=imageTurn(1,'main.e3')
 expect(acpOps(p,6,[unrelated,['set',chipsId,{hidden:true}]])[0]).toEqual(unrelated)
})

test('ACP retains the badge if the terminal lacks image support',()=>{
 const chip=composerChip(0,'one'),p=composerDraft(chip)
 p.input(Buffer.from(apc('r',{r:'hello',kinds:['row','badge','card','md'],credits:100})))
 const ops=[imageTurn(1),['del',chip.id]]
 expect(acpOps(p,2,ops)).toEqual(ops)
})

test('live ACP keeps native badges for ambiguous, incomplete and mismatched image submissions',()=>{
 const a=composerChip(0,'one'),b=composerChip(1,'two')
 const turn=imageTurn(1),clear=['set',chipsId,{hidden:true}]
 for(const [p,ops] of [
  [composerDraft(),[turn,clear]],
  [composerDraft(a,b),[turn,['del',a.id],['del',b.id]]],
  [composerDraft(a,b),[imageTurn(2),['del',a.id]]],
  [composerDraft(a),[imageTurn(2),clear]],
  [composerDraft(a),[turn,imageTurn(1,'main.e2'),clear]],
  [composerDraft(a),[turn]],
  [composerDraft(a),[turn,clear,['set',chipsId,{hidden:false}]]],
  [composerDraft(composerChip(0,'waveform','audio')),[turn,clear]],
  [composerDraft(a,composerChip(1)),[turn,clear]],
  [composerDraft(a),[['set',a.c[0].id,{blob:'unknown'}],turn,clear]],
 ] as const)expect(acpOps(p,2,[...ops])).toEqual([...ops])
})

test('replayed reads stay off disk through row updates until a live read starts',async()=>{
 const paths:string[]=[],frames:string[]=[]
 const p=new TspProxy({workers:()=>[],action(){},loadReadImage:async path=>{
  paths.push(path)
  return {kind:'svg',path,name:'my icon.svg',id:'local',mime:'image/svg+xml',bytes:new Uint8Array([1]),cachedInBlobDir:false}
 }},frame=>frames.push(frame))
 const title='Read `dir/my icon.svg`'
 acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col'}],['add','old','main',null,{id:'old',k:'tool',p:{title,status:'done'}}]])
 p.output(Buffer.from(apc('f',{sf:'acp',s:2,replay:true,ops:[
  ['add','history','main',null,{id:'history',k:'tool',p:{title,status:'done'}}],
 ]})))
 acpOps(p,3,[['set','old',{target:'dir/my icon.svg'}],['add','file','history',null,{id:'file',k:'text',p:{text:'dir/my icon.svg'}}]])
 expect(paths).toEqual([])
 acpOps(p,4,[['set','history',{status:'running'}]])
 await Bun.sleep(0)
 expect(paths).toEqual([resolve('dir/my icon.svg')])
 expect(frames.join('')).toContain('orch.read.img.history')
 const ops=acpOps(p,5,[['set','history',{status:'done'}],['add','native','history',null,
  {id:'native',k:'image',p:{role:'omp.reads.image',alt:'dir/my icon.svg',blob:'original'}}]])
 expect(ops).toContainEqual(['del','orch.read.img.history'])
 expect(paths).toHaveLength(1)
})

test('unmarked history stays offline until the session has live turn activity',()=>{
 for(const trigger of ['busy','running','pending','in_progress','enter']){
  const loads:string[]=[]
  const p=new TspProxy({workers:()=>[],action(){},loadReadImage:async path=>{loads.push(path);return undefined}},()=>{})
  const read=(id:string,status='done')=>['add',id,'main',null,{id,k:'tool',p:{title:'Read',target:id+'.png',status}}]
  acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col'}],composerMount])
  acpOps(p,2,[read('old')])
  acpOps(p,3,[read('history')])
  expect(loads).toEqual([])
  if(trigger==='enter')p.input(Buffer.from('run\r'))
  else if(trigger==='busy')acpOps(p,4,[['set','dock.composer',{busy:true}]])
  else{
   acpOps(p,4,[read('active',trigger)])
   acpOps(p,5,[['set','active',{status:'done'}]])
   expect(loads.splice(0)).toEqual([resolve('active.png')])
  }
  acpOps(p,6,[['set','old',{target:'changed.png'}],read('live')])
  expect(loads).toEqual([resolve('live.png')])
  p.resetSession()
  acpOps(p,7,[read('reopened')])
  expect(loads).toHaveLength(1)
 }
})

test('main replacement starts a fresh replay before the next ACP session marker arrives',()=>{
 for(const remove of [false,true]){
  const loads:string[]=[]
  const tracker=new SessionIdentityTracker('codex',()=>p.resetSession())
  const p=new TspProxy({workers:()=>[],action(){},loadReadImage:async path=>{loads.push(path);return undefined}},()=>{},tracker)
  const session=(id:string)=>p.output(Buffer.from('\x1b]1337;SetUserVar=tern_acp_session='+Buffer.from('codex:'+id).toString('base64')+'\x07'))
  const read=(id:string,status='done')=>({id,k:'tool',p:{title:'Read',target:id+'.png',status}})
  const main=(...c:object[])=>['add','main','acp',null,{id:'main',k:'col',c}]
  session('previous')
  acpOps(p,1,[main(),composerMount])
  p.input(Buffer.from('show previous\r'))
  acpOps(p,2,[['add','previous','main',null,read('previous')]])
  expect(loads.splice(0)).toEqual([resolve('previous.png')])
  p.input(Buffer.from('\x1b[574'),true)
  if(remove)acpOps(p,3,[['del','main']])
  acpOps(p,4,[main(read('historical'))])
  p.input(Buffer.from('14u'),true)
  acpOps(p,5,[['add','later','main',null,read('later')]])
  expect(loads).toEqual([])
  session('next')
  acpOps(p,6,[['add','current','main',null,read('current','running')]])
  expect(loads).toEqual([resolve('current.png')])
 }
})

test('a fresh welcome under persistent main prevents historical reads before the session marker',()=>{
 const loads:string[]=[]
 const tracker=new SessionIdentityTracker('codex',()=>p.resetSession())
 const p=new TspProxy({workers:()=>[],action(){},loadReadImage:async path=>{loads.push(path);return undefined}},()=>{},tracker)
 const session=(id:string)=>p.output(Buffer.from('\x1b]1337;SetUserVar=tern_acp_session='+Buffer.from('codex:'+id).toString('base64')+'\x07'))
 const welcome=(id:string)=>['add',id,'main',null,{id,k:'card',p:{role:'omp.welcome'}}]
 const read=(id:string)=>['add',id,'main',null,{id,k:'tool',p:{title:'Read',target:id+'.png',status:'done'}}]
 session('previous')
 acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col'}],welcome('old'),composerMount])
 p.input(Buffer.from('show previous\r'))
 acpOps(p,2,[read('previous')])
 expect(loads.splice(0)).toEqual([resolve('previous.png')])
 acpOps(p,3,[['del','old'],['del','previous'],welcome('fresh'),read('history')])
 acpOps(p,4,[read('later')])
 expect(loads).toEqual([])
 session('next')
 p.input(Buffer.from('show current\r'))
 acpOps(p,5,[read('current')])
 expect(loads).toEqual([resolve('current.png')])
})

test('fragmented and coalesced coordinator Enter sequences mark subsequent reads live without changing wire bytes',()=>{
 const enters=['\x1b[13u','\x1b[13;1u','\x1b[57414u','\x1bOM','\x1b[13;28;13;1;256;1_','\x1b[13;28;0;1;256;1_']
 const ignored=['\x1b[13;1:3u','\x1b[57414;9u','\x1b[13;28;13;0;256;1_','\x1b[49;2;33u']
 for(const key of [...enters,...ignored])for(const fragmented of [false,true]){
  const loads:string[]=[]
  const p=new TspProxy({workers:()=>[],action(){},loadReadImage:async path=>{loads.push(path);return undefined}},()=>{})
  acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col'}]])
  const wire='prompt'+key+'tail'
  const chunks=fragmented?[...wire]:[wire]
  expect(Buffer.concat(chunks.map(chunk=>p.input(Buffer.from(chunk),true))).toString()).toBe(wire)
  acpOps(p,2,[['add','read','main',null,{id:'read',k:'tool',p:{title:'Read',target:'preview.png',status:'done'}}]])
  expect(loads).toEqual(enters.includes(key)?[resolve('preview.png')]:[])
 }
})

test('a live submission can add a settled read without an intervening busy composer frame',()=>{
 const paths:string[]=[]
 const p=new TspProxy({workers:()=>[],action(){},loadReadImage:async path=>{paths.push(path);return undefined}},()=>{})
 const read=(id:string)=>['add',id,'main',null,{id,k:'tool',p:{role:'omp.tool.read',target:id+'.png',status:'done'}}]
 acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col'}],read('old'),['add','send','dock',null,{id:'send',k:'kbd',p:{role:'omp.composer.send'}}]])
 expect(paths).toEqual([])
 const prompt=oscEvent({ev:'send',id:'dock.composer.line.input',text:'Show the new image'})
 expect(Buffer.from(p.input(prompt))).toEqual(prompt)
 acpOps(p,2,[['set','old',{title:'Read old.png'}],read('new')])
 expect(paths).toEqual([resolve('new.png')])
})

test('historical badges require a submitted, captured image from this session to be promoted',()=>{
 for(const mode of ['replay','unsubmitted','uncaptured','reset']){
  const p=composerDraft(),chip=mode==='uncaptured'?composerChip(0,'unknown'):capturedChip(p,0,7)
  acpOps(p,2,[['add',chip.id,chipsId,null,chip]])
  if(mode!=='unsubmitted')p.input(Buffer.from('\r'))
  if(mode==='reset')p.resetSession()
  const ops=[imageTurn(1),['del',chip.id]]
  const frame=apc('f',{sf:'acp',s:3,...(mode==='replay'?{replay:true}:{}),ops})
  expect(frameOps(p.output(Buffer.from(frame)))).toEqual(ops)
 }
})

test('ACP replay thumbnails and partial image badges are left untouched',()=>{
 const p=composerDraft(composerChip(0,'outgoing'))
 const turn=imageTurn(1)
 const thumbs={id:'main.e1.thumbs',k:'row',p:{role:'omp.user.images'},c:[
  {id:'main.e1.thumbs.i0',k:'image',p:{role:'omp.user.image',blob:'replayed'}},
 ]}
 const replay={...turn[4],c:[...turn[4].c,thumbs]}
 const ops=[['add',replay.id,'main',null,replay],['del',chipsId]]
 expect(acpOps(p,2,ops)).toEqual(ops)
 const separate=[turn,['add',thumbs.id,turn[1],null,thumbs],['del',chipsId]]
 expect(acpOps(composerDraft(composerChip(0,'outgoing')),2,separate)).toEqual(separate)
})

test('image chips cannot carry over after a clear, session reset or surface close',()=>{
 const chip=composerChip(0,'stale')
 for(const reset of ['delete','hide','session','close']){
  const p=composerDraft(chip)
  if(reset==='delete')acpOps(p,2,[['del',chip.id]])
  if(reset==='hide'){
   acpOps(p,2,[['set',chipsId,{hidden:true}]])
   acpOps(p,3,[['set',chipsId,{hidden:false}]])
  }
  if(reset==='session')p.resetSession()
  if(reset==='close')p.output(Buffer.from(apc('x',{id:'acp'})))
  const turn=imageTurn(1)
  expect(acpOps(p,4,[turn,['set',chipsId,{hidden:true}]])[0]).toEqual(turn)
 }
})

const userPrompt=(id:string,text:string,p:Record<string,string>={role:'omp.user'})=>['add',id,'main',null,{
 id,k:'card',p,c:[
  {id:id+'.tools',k:'row',p:{role:'omp.user.tools'},c:[{id:id+'.dot',k:'text',p:{text:'·'}}]},
  {id:id+'.bubble',k:'card',c:[resultNode(id+'.text',text)]}
 ]
}]
function orchestrationTool(id:string,tool:string,args:object,result?:object,legacy=false){
 const target=legacy?'ServerName="tern-orchestration", ToolName="'+tool+'", Arguments='+JSON.stringify(args):JSON.stringify(args)
 const title=legacy?'call_mcp_tool':'mcp__tern-orchestration__'+tool
 return {id,k:'tool',p:{title,target},c:result?[{id:id+'.json',k:'json',p:{value:result}}]:[]}
}
function orchestrationView(workers:TrayWorkerSnapshot[]=[],toolDetail?:TspEvents['toolDetail']){
 const state=setup(workers,undefined,toolDetail),{p,injected}=state,ui=wireTree()
 let s=0
 const drain=()=>ui.apply(injected.splice(0).flatMap(frameOps))
 const send=(...ops:any[])=>{
  const forwarded=acpOps(p,++s,ops)
  ui.apply(forwarded)
  drain()
  return forwarded
 }
 const mount=(...c:any[])=>send(composerMount,['add','main','acp',null,{id:'main',k:'col',c}])
 const toggle=(id:string)=>{
  const head=ui.props(id+'.head')
  const act=id.startsWith('orch.receipt.')?'orch.receipt.toggle='+id:'orch.row.toggle='+id.slice('orch.row.'.length)
  expect(head?.actions).toEqual({click:act})
  toggleRow(p,injected,id)
  drain()
 }
 const text=(id:string)=>ui.props(id)?.text
 return {...state,ui,send,mount,toggle,text,drain}
}

function abbreviatedTool(id:string,tool:string,target:string,result?:object){
 const node=orchestrationTool(id,tool,{},result)
 node.p.target=target
 return node
}

function conciseTool(id:string,key:string,name:string,target:string){
 return {id,k:'tool',p:{name,role:'omp.tool.'+name,key,title:name,target,targetKind:'text',status:'done',frame:'inline',collapsible:true,collapsed:true}}
}
function ompView(workers:TrayWorkerSnapshot[]=[],toolDetail?:TspEvents['toolDetail']){
 const state=setup(workers,undefined,toolDetail),{p,injected}=state,ui=wireTree()
 ompOpen(p)
 let s=0
 const drain=()=>ui.apply(injected.splice(0).flatMap(frameOps))
 const send=(...ops:any[])=>{
  const forwarded=ompOps(p,++s,ops)
  ui.apply(forwarded)
  drain()
  return forwarded
 }
 const settle=async()=>{for(let i=0;i<5;i++)await Promise.resolve();drain()}
 const text=(id:string)=>ui.props(id)?.text
 const allText=(id:string)=>{
  let out=''
  const visit=(nodeId:string)=>{
   const node=ui.nodes.get(nodeId)
   if(!node)return
   const value=ui.props(nodeId)?.text
   if(typeof value==='string')out+=value+'\n'
   for(const child of node.children)visit(child)
  }
  visit(id)
  return out
 }
 const toggle=(id:string)=>{
  const start=injected.length
  const ops=toggleRow(p,injected,id,ompSurface)
  injected.length=start
  ui.apply(ops)
  return ops
 }
 return {...state,ui,send,settle,text,allText,toggle}
}

test('concise omp list_agents hydrates from tool detail and discloses counts and names via a split action',async()=>{
 const pending=Promise.withResolvers<Record<string,unknown>>()
 const queries:any[]=[]
 const {ui,send,settle,text,toggle}=ompView([],async query=>{queries.push(query);return pending.promise})
 const node=conciseTool('main.tool:list','call_list','list_agents','List available agents')
 send(...ompMount,['add',node.id,'main',null,node])
 expect(queries).toEqual([{tool:'omp',id:'call_list',name:'list_agents'}])
 expect(ui.props(node.id)?.hidden).not.toBe(true)
 pending.resolve({
  args:{agent:'codex'},
  result:{
   available_agents:[{id:'codex',name:'Codex',ready:true},{id:'claude',name:'Claude',ready:true},{id:'agy',name:'Antigravity',ready:false}],
   sessions:[{id:'c_2',name:'Other'}],
  },
 })
 await settle()
 expect(ui.props(node.id)?.hidden).toBe(true)
 const row=[...ui.nodes.keys()].find(id=>id.startsWith('orch.row.')&&ui.props(id+'.verb'))!
 expect(row).toBeDefined()
 expect(text(row+'.verb')).toBe('List agents')
 expect(ui.props(row+'.agent.0')).toBeUndefined()
 toggle(row)
 expect(text(row+'.meta')).toContain('2 ready')
 expect(text(row+'.meta')).toContain('1 peer session')
 expect(String(text(row+'.agent.0')).toLowerCase()).toBe('codex')
 expect(String(text(row+'.agent.1')).toLowerCase()).toBe('claude')
 expect(text(row+'.peer.0')).toBe('Peer: Other')
})

test('concise omp message_session renders the outgoing peer card immediately without a click',async()=>{
 const pending=Promise.withResolvers<Record<string,unknown>>()
 const queries:any[]=[]
 const {ui,send,settle,text}=ompView([],async query=>{queries.push(query);return pending.promise})
 const node=conciseTool('main.tool:msg','call_msg','message_session','Message Peer about status')
 send(...ompMount,['add',node.id,'main',null,node])
 expect(queries).toEqual([{tool:'omp',id:'call_msg',name:'message_session'}])
 pending.resolve({
  args:{to:'Peer',message:'Hello from coordinator'},
  result:{ok:true,to:{name:'Peer',provider:'omp',model:'gpt-5.4'},message_id:'msg_1'},
 })
 await settle()
 expect(ui.props(node.id)?.hidden).toBe(true)
 const peer=[...ui.nodes.keys()].find(id=>ui.props(id)?.role==='orch.peer.out')!
 expect(peer).toBeDefined()
 expect(text(peer+'.name')).toBe('Peer')
 expect(text(peer+'.body')).toBe('Hello from coordinator')
})

test('concise omp read_worker hydrates summary payloads without transcript or tools',async()=>{
 const queries:any[]=[]
 const {ui,send,settle,text,toggle}=ompView([w(workerId,'running')],async query=>{
  queries.push(query)
  return {args:{worker_id:workerId,view:'summary'},result:{worker_id:workerId,view:'summary',summary:'Reviewed the change.',total_chars:2100}}
 })
 const node=conciseTool('main.tool:read','call_read','read_worker','Read worker summary')
 send(...ompMount,['add',node.id,'main',null,node])
 await settle()
 expect(queries).toEqual([{tool:'omp',id:'call_read',name:'read_worker'}])
 expect(ui.props(node.id)?.hidden).toBe(true)
 const row=[...ui.nodes.keys()].find(id=>id.startsWith('orch.row.')&&ui.props(id+'.verb'))!
 expect(text(row+'.meta')).toBe('· summary')
 toggle(row)
 expect(text(row+'.body')).toBe('Reviewed the change.')
})

test('concise omp delegate_task hydrates its worker id and mounts the inline agent card',async()=>{
 const queries:any[]=[]
 const {ui,send,settle}=ompView([{...w(workerId,'running'),name:'Inspector'}],async query=>{
  queries.push(query)
  return {args:{name:'Inspector',agent:'codex',task:'Review the change'},result:{worker_id:workerId,name:'Inspector',agent:'codex',model:'gpt-5.4'}}
 })
 const node=conciseTool('main.tool:delegate','call_delegate','delegate_task','Delegate task to Inspector')
 send(...ompMount,['add',node.id,'main',null,node])
 await settle()
 expect(queries).toEqual([{tool:'omp',id:'call_delegate',name:'delegate_task'}])
 expect(ui.props(node.id)?.hidden).toBe(true)
 expect(ui.props('orch.agent.wrap.'+workerId)).toBeDefined()
})

const conciseFailureCases:[string,()=>Promise<Record<string,unknown>|undefined>][]=[
 ['missing',async():Promise<Record<string,unknown>|undefined>=>undefined],
 ['failed',async():Promise<Record<string,unknown>|undefined>=>{throw new Error('tool detail unavailable')}],
 ['without result',async():Promise<Record<string,unknown>|undefined>=>({args:{agent:'codex'}})],
]
for(const [name,lookup] of conciseFailureCases)test('concise omp list_agents keeps its native expandable row when tool detail is '+name,async()=>{
 const queries:any[]=[]
 const {ui,send,settle}=ompView([],async query=>{queries.push(query);return lookup()})
 const node=conciseTool('main.tool:missing','call_missing','list_agents','List available agents')
 send(...ompMount,['add',node.id,'main',null,node])
 await settle()
 expect(queries.some(query=>query.tool==='omp'&&query.id==='call_missing'&&query.name==='list_agents')).toBe(true)
 const native=ui.props(node.id)
 expect(native?.hidden).not.toBe(true)
 expect(native).toMatchObject({collapsible:true,collapsed:true})
 expect([...ui.nodes.keys()].some(id=>id.startsWith('orch.row.'))).toBe(false)
})

test('a late concise omp tool detail reply is ignored after the call key is replaced',async()=>{
 const old=Promise.withResolvers<Record<string,unknown>>(),fresh=Promise.withResolvers<Record<string,unknown>>()
 const queries:any[]=[]
 const {ui,send,settle,text}=ompView([],query=>{
  queries.push(query)
  const id='id' in query?query.id:undefined
  return id==='call_old'?old.promise:fresh.promise
 })
 const node=conciseTool('main.tool:peer','call_old','message_session','Message Peer')
 send(...ompMount,['add',node.id,'main',null,node])
 expect(queries.map(query=>query.id)).toEqual(['call_old'])
 send(['set',node.id,{key:'call_new'}])
 expect(queries.map(query=>query.id)).toEqual(['call_old','call_new'])
 fresh.resolve({args:{to:'FreshPeer',message:'Fresh message'},result:{ok:true,to:{name:'FreshPeer',provider:'omp'}}})
 await settle()
 expect([...ui.nodes.keys()].some(id=>ui.props(id)?.role==='orch.peer.out'&&text(id+'.body')==='Fresh message')).toBe(true)
 old.resolve({args:{to:'StalePeer',message:'Stale message'},result:{ok:true,to:{name:'StalePeer',provider:'omp'}}})
 await settle()
 expect([...ui.nodes.values()].some(node=>node.props.text==='Stale message')).toBe(false)
 expect([...ui.nodes.keys()].some(id=>ui.props(id)?.role==='orch.peer.out'&&text(id+'.body')==='Fresh message')).toBe(true)
})

const conciseToolCases:[string,Record<string,unknown>,Record<string,unknown>,string,string][]=[
 ['send_to_worker',{worker_id:workerId,task:'Finish the review'},{worker_id:workerId,delivery:'started'},'Send','Finish the review'],
 ['reply_to_worker',{question_id:'q_1',answer:'Run it'},{ok:true,status:'done',worker_id:workerId,answer:'Run it'},'Reply','Run it'],
 ['stop_worker',{worker_id:workerId},{status:'stopped',message:'Active task cancelled'},'Stop','Active task cancelled'],
 ['handoff_session',{agent:'codex',model:'gpt-5.4',brief:'Brief here',next_step:'Next here',placement:'split'},{turns_included:3,workers_transferred:['a']},'Hand off','Next here'],
 ['read_handoff',{handoff_id:'h_1',offset:0},{text:'History excerpt',total_chars:1200},'Read handoff','History excerpt'],
 ['annotate_chat',{quote:'Important line',badge:'Review',note:'Please check',tone:'warning'},{count:1,ids:['a_1']},'Annotate chat','Important line'],
]
for(const [tool,args,result,verb,expected] of conciseToolCases)test('concise omp '+tool+' hydrates through shared tool detail',async()=>{
 const queries:any[]=[]
 const {ui,send,settle,text,toggle,allText}=ompView([w(workerId,'running')],async query=>{
  queries.push(query)
  return {args,result}
 })
 const node=conciseTool('main.tool:'+tool,'call_'+tool,tool,tool+' intent')
 send(...ompMount,['add',node.id,'main',null,node])
 await settle()
 expect(queries).toEqual([{tool:'omp',id:'call_'+tool,name:tool}])
 expect(ui.props(node.id)?.hidden).toBe(true)
 const row=[...ui.nodes.keys()].find(id=>id.startsWith('orch.row.')&&ui.props(id+'.verb'))!
 expect(row).toBeDefined()
 expect(text(row+'.verb')).toBe(verb)
 toggle(row)
 expect(allText(row)).toContain(expected)
})

test('concise omp render_widget hydrates its heading and summary',async()=>{
 const queries:any[]=[]
 const {ui,send,settle,text}=ompView([],async query=>{
  queries.push(query)
  return {args:{kind:'chart',title:'Chart title',summary:'Chart summary'},result:{kind:'chart',title:'Chart title',summary:'Chart summary'}}
 })
 const node=conciseTool('main.tool:widget','call_widget','render_widget','Render a chart')
 send(...ompMount,['add',node.id,'main',null,node])
 await settle()
 expect(queries).toEqual([{tool:'omp',id:'call_widget',name:'render_widget'}])
 expect(ui.props(node.id)?.hidden).toBe(true)
 const row=[...ui.nodes.keys()].find(id=>id.startsWith('orch.row.')&&ui.props(id+'.verb'))!
 expect(text(row+'.verb')).toBe('Render chart')
 expect(text(row+'.target')).toBe('Chart title')
 expect(text(row+'.preview')).toBe('Chart summary')
})

test('the tray waits for the matching snapshot before fetching tool details by GET',async()=>{
 const {p}=setup([])
 const requests:string[]=[]
 const bridge=createTrayBridge({pane:'legacy + tray',proxy:()=>p,onWorkers(){},isReadOnly:()=>true,
  request:(path,body)=>{
   expect(body).toBeUndefined()
   requests.push(path)
   return Promise.resolve(Response.json({task:'A & B continued'}))
  },
 })
 const query={tool:'send_to_worker',worker_id:workerId,dispatch_id:'d_1',prefix:'A & B'} as const
 const stale=bridge.toolDetail(query)
 bridge.reset(true)
 const current=bridge.toolDetail(query)
 await Promise.resolve()
 expect(requests).toEqual([])
 bridge.event({type:'snapshot',workers:[]})
 expect(await stale).toBeUndefined()
 expect(await current).toEqual({task:'A & B continued'})
 expect(requests).toEqual(['/api/tool-detail?tool=send_to_worker&worker_id='+workerId+'&dispatch_id=d_1&prefix=A+%26+B&pane=legacy+%2B+tray'])
})

test('incoming out and outgoing 0 peer messages use disjoint IDs across the entire mounted tree',()=>{
 const {mount,ui,text,send}=orchestrationView()
 const ops=mount(userPrompt('out',peerWake('Incoming'))[4],orchestrationTool('0','message_session',{to:'Other',message:'Outgoing'}))
 const ids:string[]=[]
 function visit(node:any){
  ids.push(node.id)
  node.c?.forEach(visit)
 }
 for(const [op,,,,node] of ops)if(op==='add')visit(node)
 expect(new Set(ids).size).toBe(ids.length)
 expect(ui.props('orch.peer.in.out.0')?.role).toBe('orch.peer')
 expect(ui.props('orch.peer.out.0')?.role).toBe('orch.peer.out')
 expect(text('orch.peer.in.out.0.body')).toBe('Incoming')
 expect(text('orch.peer.out.0.body')).toBe('Outgoing')
 send(['del','0'])
 expect(ui.props('orch.peer.out.0')).toBeUndefined()
 expect(text('orch.peer.in.out.0.body')).toBe('Incoming')
})

test('reply_to_worker waits for status before fetching a complete answer',async()=>{
 const calls:object[]=[]
 const {p,mount,send,ui,drain,toggle,text}=orchestrationView([],async query=>{
  calls.push(query)
  return {answer:'Complete answer with more than 23 characters.'}
 })
 const node=abbreviatedTool('reply','reply_to_worker','answer="Complete answer with mo…", question_id="q_1"')
 mount({...node,p:{...node.p,status:'running'}})
 p.workersUpdated(false)
 await Promise.resolve()
 drain()
 expect(calls).toEqual([])
 expect(ui.props('orch.row.reply.chev')).toBeUndefined()
 send(['set','reply',{status:'done'}])
 await Promise.resolve()
 drain()
 toggle('orch.row.reply')
 expect(text('orch.row.reply.body')).toBe('Complete answer with more than 23 characters.')
 expect(calls).toEqual([{tool:'reply_to_worker',id:'q_1'}])
})

test('reply_to_worker ignores pending JSON and hydrates on confirmation without a tool status update',async()=>{
 let calls=0
 const {mount,send,drain,text,toggle}=orchestrationView([],async()=>{
  calls++
  return {answer:'Full answer from the broker.'}
 })
 const node=orchestrationTool('reply','reply_to_worker',{question_id:'q_1',answer:'Full…'},{status:'pending'})
 mount({...node,p:{...node.p,status:'running'}})
 await Promise.resolve()
 expect(calls).toBe(0)
 send(['set','reply.json',{value:{ok:true}}])
 await Promise.resolve()
 drain()
 expect(calls).toBe(1)
 toggle('orch.row.reply')
 expect(text('orch.row.reply.body')).toBe('Full answer from the broker.')
})

test('a failed detail request retries once for a changed receipt and ignores identical payloads',async()=>{
 let calls=0
 const {mount,send,drain,text,toggle}=orchestrationView([],async()=>++calls===1?undefined:{answer:'Updated answer.'})
 mount(orchestrationTool('reply','reply_to_worker',{question_id:'q_1',answer:'Updated…'},{ok:true}))
 await Promise.resolve()
 send(['set','reply.json',{value:{ok:true}}])
 expect(calls).toBe(1)
 send(['set','reply.json',{value:{ok:true,worker_id:workerId}}])
 await Promise.resolve()
 drain()
 expect(calls).toBe(2)
 toggle('orch.row.reply')
 expect(text('orch.row.reply.body')).toBe('Updated answer.')
})

for(const inFlight of [false,true])test('a pending detail miss retries once on settlement even if the miss is '+(inFlight?'late':'early'),async()=>{
 const pending=Promise.withResolvers<undefined>()
 let calls=0
 const {p,mount,send,drain,toggle,text}=orchestrationView([],()=>++calls===1?pending.promise:Promise.resolve({answer:'Ready now.'}))
 const node=orchestrationTool('reply','reply_to_worker',{question_id:'q_1',answer:'Ready…'},{ok:true})
 mount({...node,p:{...node.p,status:'running'}})
 expect(calls).toBe(1)
 if(!inFlight){pending.resolve(undefined);await pending.promise}
 p.workersUpdated(false)
 drain()
 expect(calls).toBe(1)
 send(['set','reply',{status:'done'}])
 if(inFlight){pending.resolve(undefined);await pending.promise}
 await Promise.resolve()
 drain()
 toggle('orch.row.reply')
 expect(text('orch.row.reply.body')).toBe('Ready now.')
 expect(calls).toBe(2)
})

test('an early miss retries when the same lookup ID arrives in the receipt',async()=>{
 let calls=0
 const {mount,send,drain,text}=orchestrationView([],async()=>++calls===1?undefined:{message:'Full peer message'})
 const node=orchestrationTool('peer','message_session',{message_id:'msg_1',message:'Full…'})
 mount({...node,p:{...node.p,status:'running'}})
 await Promise.resolve()
 send(['add','result','peer',null,{id:'result',k:'json',p:{value:{ok:true,message_id:'msg_1'}}}])
 await Promise.resolve()
 drain()
 expect(text('orch.peer.out.peer.body')).toBe('Full peer message')
 expect(calls).toBe(2)
})

for(const dispatch_id of [undefined,'d_adapter'])test('adapter_started hydrates by prefix '+(dispatch_id?'with':'without')+' a dispatch ID',async()=>{
 const queries:object[]=[]
 const prefix='Correct the active turn'
 const {mount,drain,toggle,text}=orchestrationView([],async query=>{
  queries.push(query)
  return {task:prefix+' with the new settings.'}
 })
 const receipt={worker_id:workerId,delivery:'adapter_started',...(dispatch_id?{dispatch_id}:{})}
 mount(abbreviatedTool('adapter','send_to_worker','worker_id="'+workerId+'", task="'+prefix+'…"',receipt))
 await Promise.resolve()
 drain()
 expect(queries).toEqual([{tool:'send_to_worker',...receipt,prefix}])
 toggle('orch.row.adapter')
 expect(text('orch.row.adapter.body')).toBe(prefix+' with the new settings.')
})

test('steer hydration uses a literal Windows path as the full lookup prefix',async()=>{
 const prefix='Check C:\\temp\\new files'
 const {mount,drain,toggle,text}=orchestrationView([],async query=>{
  if(query.tool==='send_to_worker'&&query.prefix===prefix)return {task:prefix+' before merging.'}
 })
 const receipt={worker_id:workerId,dispatch_id:'d_1',delivery:'steered'}
 mount(abbreviatedTool('steer','send_to_worker','task="'+prefix+'…", worker_id="'+workerId+'"',receipt))
 expect(text('orch.row.steer.preview')).toBe(prefix+'…')
 await Promise.resolve()
 drain()
 toggle('orch.row.steer')
 expect(text('orch.row.steer.body')).toBe(prefix+' before merging.')
})

for(const [wire,task] of [
 ['Read C:\\My App\\tools\\new files','Read C:\\My App\\tools\\new files before merging.'],
 ['Line 1\\nLine 2','Line 1\nLine 2\nLine 3'],
 ['Keep \\"quoted\\" text','Keep \\"quoted\\" text as written.'],
])test('steer hydration sends the exact wire prefix for '+wire,async()=>{
 const queries:object[]=[]
 const {mount,drain,toggle,text}=orchestrationView([],async query=>{
  queries.push(query)
  if(query.tool==='send_to_worker'&&query.prefix===wire)return {task}
 })
 const receipt={worker_id:workerId,dispatch_id:'d_1',delivery:'steered'}
 mount(abbreviatedTool('steer','send_to_worker','task="'+wire+'…", worker_id="'+workerId+'"',receipt))
 await Promise.resolve()
 drain()
 expect(queries).toEqual([{tool:'send_to_worker',...receipt,prefix:wire}])
 toggle('orch.row.steer')
 expect(text('orch.row.steer.body')).toBe(task)
})

test('structured stop failures keep the native tool and release a previously mounted row',()=>{
 const {mount,send,ui}=orchestrationView()
 const failure={ok:false,error:'Termination failed'}
 mount(orchestrationTool('error','stop_worker',{worker_id:workerId},failure),
  orchestrationTool('late','stop_worker',{worker_id:workerId},{status:'pending'}))
 expect(ui.props('error')?.hidden).not.toBe(true)
 expect(ui.props('orch.row.error')).toBeUndefined()
 expect(ui.props('late')?.hidden).toBe(true)
 const ops=send(['set','late.json',{value:failure}])
 expect(ops).toContainEqual(['del','orch.row.late'])
 expect(ops).toContainEqual(['set','late',{hidden:false}])
 expect(ui.props('late.json')?.value).toEqual(failure)
})

test('ACP stop and coordinator failures preserve the native error node and release existing rows',()=>{
 const {mount,ui,text,send,p}=orchestrationView()
 const stop=orchestrationTool('stop','stop_worker',{worker_id:workerId})
 const reason='The broker could not cancel this worker.'
 mount(
  {...stop,p:{...stop.p,status:'error'},c:[{id:'reason',k:'text',p:{role:'omp.tool.error',text:reason}}]},
  {...orchestrationTool('plain','stop_worker',{worker_id:workerId}),c:[resultNode('plainError',reason)]},
  orchestrationTool('late','stop_worker',{worker_id:workerId}),
  orchestrationTool('agents','list_agents',{}),
  orchestrationTool('peer','message_session',{message:'Check in.'}),
 )
 expect(text('reason')).toBe(reason)
 for(const id of ['stop','plain']){
  expect(ui.props(id)?.hidden).not.toBe(true)
  expect(ui.props('orch.row.'+id)).toBeUndefined()
 }
 expect(ui.props('late')?.hidden).toBe(true)
 send(['set','late',{status:'error'}],
  ['add','detail','agents',null,{id:'detail',k:'code',p:{role:'omp.tool.error',text:'Try again.'}}],
  ['add','denied','peer',null,{id:'denied',k:'ansi',p:{text:'Permission denied'}}])
 for(const id of ['late','agents','peer'])expect(ui.props(id)?.hidden).toBe(false)
 expect(ui.props('orch.row.late')).toBeUndefined()
 expect(ui.props('orch.row.agents')).toBeUndefined()
 expect(ui.props('orch.peer.out.peer')).toBeUndefined()
 expect(p.captureTranscript()[0].tools?.[0]).toMatchObject({state:'err',output:reason})
})

test('quoted peer footers with another message ID stay in the body before quoted worker wakes',()=>{
 const {mount,text,ui,p}=orchestrationView()
 const quoted=peerWake('Quoted example').replaceAll('msg_abc','msg_def')
 const body='Review this example:\n\n'+quoted+'\n\n---\n\nWorker w_abc failed: example.'
 const wake=peerWake(body)+'\n\n---\n\nWorker w_def done: Actual report.'
 mount(userPrompt('batch',wake)[4])
 expect(text('orch.peer.in.batch.0.body')).toBe(body)
 expect(text('orch.receipt.batch.1.line')).toBe('Actual report')
 expect(ui.props('orch.receipt.batch.2')).toBeUndefined()
 expect(p.captureTranscript()[0].text).toBe(wake)
})

test('only the actual exchange-limit footer terminates a peer message before a worker wake',()=>{
 const {mount,text}=orchestrationView()
 const separator='\n\n---\n\n'
 const body='The example says do not reply.'+separator+'Worker w_abc failed: example.'
 const finalPeer=peerWake(body,6).replace(/Reply with message_session.*$/,'Final message in this thread (exchange limit reached); do not reply.')
 mount(userPrompt('mixed',finalPeer+separator+'Worker w_abc stopped: Real stop.')[4])
 expect(text('orch.peer.in.mixed.0.body')).toBe(body)
 expect(text('orch.receipt.mixed.1.line')).toBe('Real stop')
})

test('peer quotations stay inside their message until its footer across mixed wake batches',()=>{
 const {mount,ui,text,p}=orchestrationView()
 const separator='\n\n---\n\n'
 const body='Quoted report'+separator+'Worker w_abc failed: example.'
 const next='Another quotation'+separator+'Worker w_abc asks: Ready?'
 const wake=peerWake(body)+separator+peerWake(next,2)+'\r\n\r\n---\r\n\r\nWorker w_abc done: Real report.'
 mount(userPrompt('batch',wake)[4],userPrompt('single',peerWake(body))[4])
 expect(text('orch.peer.in.batch.0.body')).toBe(body)
 expect(text('orch.peer.in.batch.1.body')).toBe(next)
 expect(text('orch.receipt.batch.2.line')).toBe('Real report')
 expect(text('orch.peer.in.single.0.body')).toBe(body)
 expect(ui.props('orch.receipt.single.1')).toBeUndefined()
 expect(ui.props('orch.receipt.batch.1')).toBeUndefined()
 expect(p.captureTranscript()[0].text).toBe(wake)
})

test('a complete earlier report keeps its body even if a later summary starts with its subject',()=>{
 const {mount,text,toggle}=orchestrationView([{...w(workerId,'done'),summary:'Review rejected the release.'}])
 const report='Review. Original task was approved.'
 mount(userPrompt('history','Worker '+workerId+' done: '+report)[4])
 toggle('orch.receipt.history.0')
 expect(text('orch.receipt.history.0.body')).toBe(report)
})

test('subject-only done wakes cannot inherit a later success unless their summary matches',()=>{
 const {mount,text,toggle}=orchestrationView([{...w(workerId,'done'),summary:'Later success. More details.'}])
 const wake=['Earlier','Later success'].map(subject=>'Worker '+workerId+' done: '+subject+'.').join('\n\n---\n\n')
 mount(userPrompt('batch',wake)[4])
 toggle('orch.receipt.batch.0')
 toggle('orch.receipt.batch.1')
 expect(text('orch.receipt.batch.0.body')).toBe('Earlier.')
 expect(text('orch.receipt.batch.1.body')).toBe('Later success. More details.')
})

test('short ACP arguments hydrate once per query and patch all five tools without replacing the original calls',async()=>{
 const prefix='01234567890123456789012'
 const short='"'+prefix+'…"'
 const calls:object[]=[]
 const message=prefix+' continued\n'+('more text '.repeat(48)).trim()
 const pins=[{quote:'First quote',badge:'Fix',note:'First note',tone:'error'},{quote:'Second quote',badge:'Read',note:'Second note'}]
 const {p,mount,send,toggle,drain,text,ui,injected}=orchestrationView([{...w(workerId,'running'),name:'Review'}],async query=>{
  calls.push(query)
  switch(query.tool){
   case 'message_session':return {message,to:{name:'Project',provider:'claude',model:'gpt-5.4'}}
   case 'send_to_worker':return {task:prefix+' continued task'}
   case 'reply_to_worker':return {answer:prefix+' continued answer',worker_id:workerId}
   case 'handoff_session':return {brief:prefix+' continued brief',next_step:'Next action',placement:'split',agent:'codex',model:'gpt-5.4'}
   case 'annotate_chat':return {pins}
  }
 })
 mount(
  abbreviatedTool('peer','message_session','message='+short+', to="Project"',{message_id:'msg_1'}),
  abbreviatedTool('send','send_to_worker','worker_id="'+workerId+'", mode="steer", task='+short),
  abbreviatedTool('reply','reply_to_worker','question_id="q_1", answer='+short,{ok:true}),
  abbreviatedTool('handoff','handoff_session','agent="codex", brief='+short+', …',{handoff_id:'h_1'}),
  abbreviatedTool('pins','annotate_chat','pins=[2 items]',{ids:['one','two'],count:2}),
 )
 expect(text('orch.peer.out.peer.body')).toBe(prefix+'…')
 expect(ui.props('orch.row.send.chev')).toBeUndefined()
 expect(ui.props('orch.row.pins.chev')).toBeUndefined()
 expect(calls).toHaveLength(4)
 const value={worker_id:workerId,dispatch_id:'d_1',delivery:'steered'}
 send(['add','result','send',null,{id:'result',k:'json',p:{value}}])
 expect(calls.at(-1)).toEqual({tool:'send_to_worker',...value,prefix})
 const transcript=p.captureTranscript()
 await Promise.resolve()
 expect(injected.flatMap(frameOps).some(([op,id])=>['add','del'].includes(op)&&['orch.row.send','orch.peer.out.peer','orch.row.pins'].includes(id))).toBe(false)
 drain()
 expect(text('orch.peer.out.peer.body')).toBe(message)
 expect(ui.props('orch.peer.out.peer.more')?.head).toBe('Full message')
 expect(ui.props('orch.peer.out.peer.av')?.icon).toBe('provider:anthropic')
 expect(text('orch.peer.out.peer.meta.text')).toBe('GPT-5.4')
 for(const key of ['send','reply','handoff','pins'])toggle('orch.row.'+key)
 expect(text('orch.row.send.body')).toBe(prefix+' continued task')
 expect(text('orch.row.reply.body')).toBe(prefix+' continued answer')
 expect(text('orch.row.reply.target')).toBe('Review')
 expect(text('orch.row.handoff.body')).toBe('Brief\n'+prefix+' continued brief\n\nNext step\nNext action')
 expect(text('orch.row.handoff.meta')).toBe('· split')
 expect(text('orch.row.handoff.target')).toBe('GPT-5.4')
 expect(text('orch.row.pins.pin.1.note')).toBe('“Second quote” Second note')
 expect(text('orch.row.pins.badge')).toBe('1 error')
 send(['set','result',{value}],['set','pins',{target:'pins=[2 items]'}])
 p.workersUpdated(false)
 drain()
 expect(calls).toHaveLength(5)
 expect(p.captureTranscript()).toEqual(transcript)
})

for(const mode of ['absent','offline','failed'])test('truncated single-line previews have no dead toggles when detail is '+mode,async()=>{
 let calls=0
 const {p,ui,mount,drain,text,send}=orchestrationView([],mode==='absent'?undefined:async()=>{
  calls++
  if(mode==='failed')throw new Error('Unavailable')
  return undefined
 })
 const short='"01234567890123456789012…"'
 mount(
  abbreviatedTool('send','send_to_worker','task='+short,{worker_id:workerId,message_id:'m_1'}),
  abbreviatedTool('reply','reply_to_worker','question_id="q_1", answer='+short,{ok:true}),
  abbreviatedTool('pins','annotate_chat','pins=[2 items]',{ids:['p1','p2']}),
  abbreviatedTool('handoff','handoff_session','agent="codex", next_step='+short,{handoff_id:'h_1'}),
 )
 await Promise.resolve()
 send(['set','reply',{target:'question_id="q_1", answer='+short}])
 p.workersUpdated(false)
 drain()
 expect(calls).toBe(mode==='absent'?0:4)
 expect(text('orch.row.send.preview')).toBe('01234567890123456789012…')
 expect(text('orch.row.pins.target')).toBe('2 review pins')
 for(const id of ['send','reply','pins','handoff']){
  expect(ui.props('orch.row.'+id+'.chev')).toBeUndefined()
  expect(ui.props('orch.row.'+id+'.head')?.actions).toBeUndefined()
 }
})

for(const change of ['gone','del','reset','corrected'])test('late details cannot patch an evicted or replaced tool after '+change,async()=>{
 const pending=Promise.withResolvers<Record<string,unknown>>()
 let calls=0
 const {p,mount,send,drain,text,injected}=orchestrationView([],async()=>++calls===1?pending.promise:{message:'New message'})
 const tool=abbreviatedTool('call','message_session','message="Old…"',{message_id:'msg_1'})
 mount(tool)
 if(change==='corrected')send(['set','call.json',{value:{message_id:'msg_2'}}])
 else{
  if(change==='reset')p.resetSession()
  if(change==='gone')p.input(oscEvent({ev:'gone',sf:'acp',ids:['call']}))
  if(change==='del')send(['del','call'])
  drain()
  send(['add','call','main',null,tool])
 }
 await Promise.resolve()
 drain()
 expect(calls).toBe(2)
 expect(text('orch.peer.out.call.body')).toBe('New message')
 pending.resolve({message:'Stale message'})
 await pending.promise
 await Promise.resolve()
 await Promise.resolve()
 expect(injected.join('')).not.toContain('Stale message')
 drain()
 expect(text('orch.peer.out.call.body')).toBe('New message')
})

test('encoded orchestration IDs isolate dotted keys and literal percent escapes through toggles and eviction',()=>{
 const {p,ui,mount,toggle,text,drain}=orchestrationView()
 const keys=['a','a.head','a%2Ehead']
 const ops=mount(
  ...keys.map(id=>orchestrationTool(id,'send_to_worker',{worker_id:workerId,task:'Task '+id})),
  ...keys.map(id=>orchestrationTool('out'+id,'message_session',{message:'Message '+id})),
  userPrompt('question.a%2E','Worker '+workerId+' asks: Ready?')[4],
  userPrompt('peer.a',peerWake('Body'))[4],
 )
 const ids:string[]=[]
 function visit(node:any){
  ids.push(node.id)
  node.c?.forEach(visit)
 }
 for(const [op,,,,node] of ops)if(op==='add')visit(node)
 expect(new Set(ids).size).toBe(ids.length)
 for(const [i,key] of ['a','a%2Ehead','a%252Ehead'].entries()){
  const row='orch.row.'+key
  toggle(row)
  expect(text(row+'.body')).toBe('Task '+keys[i])
  expect(text('orch.peer.out.out'+key+'.body')).toBe('Message '+keys[i])
 }
 toggle('orch.receipt.question%2Ea%252E.0')
 expect(text('orch.receipt.question%2Ea%252E.0.chev')).toBe('▾')
 expect(text('orch.peer.in.peer%2Ea.0.body')).toBe('Body')
 p.input(oscEvent({ev:'gone',sf:'acp',ids:['orch.row.a%2Ehead','orch.peer.out.outa%252Ehead']}))
 drain()
 expect(ui.props('a.head')?.hidden).toBe(false)
 expect(ui.props('outa%2Ehead')?.hidden).toBe(false)
 expect(ui.props('a')?.hidden).toBe(true)
})

test('native Fold can reveal receipt bodies and options before a standalone toggle without reading a later summary',()=>{
 const {mount,ui,text,toggle}=orchestrationView([{...w(workerId,'done'),summary:'Later success.'}])
 const wake=['failed: Error.','stopped: Cancelled.','failed. Lost connection.','done: Earlier. Other details.',
  'asks: Continue? Options: Yes!, , Maybe?, No.. Use reply_to_worker("q_1", answer).']
 mount(userPrompt('batch',wake.map(s=>'Worker '+workerId+' '+s).join('\n\n---\n\n'))[4])
 for(const [i,body] of ['Error.','Cancelled.','Lost connection.','Earlier. Other details.','Continue?'].entries()){
  const id='orch.receipt.batch.'+i
  expect(ui.props(id)?.role).toBe('omp.fleet.receipt')
  expect(ui.props(id+'.detail')?.role).toBe('orch.receipt.detail')
  expect(ui.props(id+'.detail')?.hidden).toBeUndefined()
  expect(text(id+'.body')).toBe(body)
  expect(text(id+'.line')).not.toBe('Later success.')
  toggle(id)
  expect(ui.props(id+'.detail')?.role).toBe('orch.receipt.detail.open')
  expect(text(id+'.body')).toBe(body)
 }
 expect(ui.children('orch.receipt.batch.4.options')?.map(text)).toEqual(['Yes!','Maybe?','No.'])
})

test('Markdown rules inside ACP peer messages and worker reports preserve both wake bodies',()=>{
 const {mount,text,ui,p}=orchestrationView()
 const body='First\n\n---\n\nSecond'
 const wake=peerWake(body)+'\r\n\r\n---\r\n\r\nWorker '+workerId+' failed: '+body
 mount(userPrompt('note',wake)[4])
 expect(ui.props('note')?.hidden).toBe(true)
 expect(text('orch.peer.in.note.0.body')).toBe(body)
 expect(text('orch.peer.in.note.0.meta.text')).not.toContain('1/6')
 expect(text('orch.receipt.note.1.body')).toBe(body)
 expect(p.captureTranscript()[0].text).toBe(wake)
})

for(const first of [true,false])test(`mixed ACP wakes keep Overseer ${first?'first':'between workers'} visible outside worker receipts`,()=>{
 const {ui,mount,toggle,text,p}=orchestrationView()
 const question=`Worker ${workerId} asks: Which path? Options: Left, Right. Use reply_to_worker("q_1", answer).`
 const notice='[Overseer] Check the result.\n\n---\n\nKeep the evidence.'
 const report='Worker w_cafe done: Checks passed.'
 const wake=[...(first?[notice,question]:[question,notice]),report].join('\n\n---\n\n')
 mount(userPrompt('mixed',wake)[4])
 const asked='orch.receipt.mixed.'+(first?1:0),done='orch.receipt.mixed.2'
 const advice='orch.receipt.mixed.overseer.'+(first?0:1)
 expect(ui.props(asked)).toMatchObject({status:'asked',ref:workerId,hidden:false})
 expect(ui.props(advice)).toMatchObject({role:'omp.user',hidden:false})
 expect(text(advice+'.body')).toBe(notice)
 expect(ui.props(done)).toMatchObject({status:'done',ref:'w_cafe',hidden:false})
 expect(text(done+'.body')).toBe('Checks passed.')
 toggle(asked)
 expect(text(asked+'.body')).toBe('Which path?')
 expect(ui.children(asked+'.options')?.map(text)).toEqual(['Left','Right'])
 expect(ui.props(done+'.detail')?.role).toBe('orch.receipt.detail')
 expect(p.captureTranscript().map(({role,text})=>({role,text}))).toEqual([{role:'user',text:wake}])
})

test('utility rows suppress redundant status, zero offsets and open previews while disclosing meaningful detail',()=>{
 const {mount,ui,text,toggle}=orchestrationView()
 const summary='Chart summary\nYearly totals'
 mount(
  orchestrationTool('read','read_worker',{worker_id:workerId}),
  orchestrationTool('zero','read_worker',{worker_id:workerId,view:'transcript',offset:0}),
  orchestrationTool('close','stop_worker',{worker_id:workerId,close:true},{status:'closed'}),
  orchestrationTool('stop','stop_worker',{worker_id:workerId},{status:'stopped',message:'Active task cancelled'}),
  orchestrationTool('chart','render_widget',{summary,kind:'chart'}),
  orchestrationTool('side','render_widget',{placement:'side',summary:'Open report'},{url:'https://example.org/report'}),
  orchestrationTool('handoff','handoff_session',{agent:'codex',brief:'Go'}),
 )
 const get=(key:string)=>text('orch.row.'+key)
 expect(get('read.meta')).toBe('· summary')
 expect(get('zero.meta')).toBe('· transcript')
 expect(get('close.preview')).toBe('Worker process')
 expect(get('close.badge')).toBe('Closed')
 expect(ui.props('orch.row.close.icon')).toMatchObject({role:'orch.ico',name:'x'})
 expect(ui.props('orch.row.stop.icon')).toMatchObject({role:'orch.ico',name:'stop'})
 expect(ui.props('orch.row.handoff.icon')).toMatchObject({role:'orch.ico',name:'swap'})
 expect(get('close.chev')).toBeUndefined()
 for(const key of ['stop','chart','side','handoff']){
  toggle('orch.row.'+key)
  expect(ui.props('orch.row.'+key+'.preview')).toBeUndefined()
 }
 expect(get('stop.body')).toBe('Active task cancelled')
 expect(get('chart.body')).toBe(summary)
 expect(get('side.body')).toBe('Open report\nhttps://example.org/report')
 expect(get('handoff.meta')).toBe('· new tab')
})

for(const json of [true,false])test('correcting list_agents replays existing '+(json?'JSON':'text')+' delegation and widget receipts',()=>{
 const {p,mount,send,ui}=orchestrationView([{...w(workerId,'done'),name:'Worker'}])
 const widget=testWidget('a_1122334455667788')
 const wrapper=(id:string,result:object)=>{
  const node=orchestrationTool(id,'list_agents',{},result,true)
  return json?node:{...node,c:[resultNode(id+'.out',JSON.stringify(result))]}
 }
 p.setWidgets([widget])
 mount(wrapper('job',{worker_id:workerId}),wrapper('render',{widget_id:widget.id}))
 expect(ui.props('orch.agent.wrap.'+workerId)).toBeUndefined()
 expect(ui.props('orch.widget.'+widget.id)).toBeUndefined()
 send(...['delegate_task','render_widget'].map((tool,i)=>['set',i?'render':'job',{target:orchestrationTool('x',tool,{},undefined,true).p.target}]))
 expect(ui.props('orch.agent.wrap.'+workerId)).toBeDefined()
 expect(ui.props('orch.widget.'+widget.id)).toBeDefined()
 expect(ui.props('orch.row.job')).toBeUndefined()
})

for(const legacy of [false,true])test('outgoing peer cards patch late receipts in place and preserve raw transcript '+(legacy?'wrapper':'direct'),()=>{
 const {p,ui,mount,send,text}=orchestrationView()
 const message=legacy?'**Check** the chart.\n'+'a'.repeat(421):'Short **message**'
 const args=legacy?{message,reply_to:'msg_1'}:{message,to:'coord'}
 const tool=orchestrationTool('msg','message_session',args,undefined,legacy)
 const id='orch.peer.out.msg'
 const turn={id:'reply',k:'col',p:{chatPart:'reply'},c:[tool]}
 mount(userPrompt('user','Send a note')[4],turn)
 expect(ui.children('reply')).toEqual([id,'msg'])
 expect(ui.props('msg')?.hidden).toBe(true)
 expect(ui.props(id)?.role).toBe('orch.peer.out')
 expect(text(id+'.verb')).toBe(legacy?'Replied to':'Sent to')
 expect(text(id+'.name')).toBe(legacy?'peer':'coord')
 expect(ui.props(id+'.meta')).toBeUndefined()
 expect(text(id+'.body')).toBe(message)
 if(legacy){
  expect(ui.props(id+'.more')).toMatchObject({head:'Full message',collapsed:true,collapsible:true})
  expect(text(id+'.preview')).toStartWith('Check the chart.')
 }else expect(ui.props(id+'.more')).toBeUndefined()
 const value={ok:true,to:{name:'PeerProject',provider:'claude',model:'gpt-5.4'},hop:2,max_hops:6,next:'Message queued for the peer session when it is idle.'}
 const ops=send(['add','result','msg',null,{id:'result',k:'json',p:{value}}])
 expect(ops.some(([op,key])=>key===id&&(op==='del'||op==='add'))).toBe(false)
 expect(text(id+'.name')).toBe('PeerProject')
 expect(ui.props(id+'.av')?.icon).toBe('provider:anthropic')
 expect(text(id+'.meta.text')).toBe('GPT-5.4 · queued')
 expect(ui.props(id+'.meta.icon')?.name).toBe('provider:openai')
 expect(p.captureTranscript()).toEqual([{role:'user',text:'Send a note',tools:undefined},{role:'assistant',text:'',tools:[
  {label:tool.p.title,target:tool.p.target,state:'ok',output:JSON.stringify(value)},
 ]}])
 send(['set','result',{value:{to:{name:'Destination'},delivery:'pending'}}])
 expect(text(id+'.meta.text')).toBe('queued')
 expect(ui.children('reply')).toEqual([id,'msg'])
 send(['del','result'])
 expect(ui.props(id+'.meta')).toBeUndefined()
 send(['set','msg',{status:'error'}])
 expect(ui.props(id)).toBeUndefined()
 expect(ui.props('msg')?.hidden).toBe(false)
})

test('peers without models omit the right side and keep the original wake',()=>{
 const {mount,ui,p}=orchestrationView()
 const wake=peerWake('Hello').replace(' · gpt-5.4','')
 mount(userPrompt('peer',wake)[4])
 expect(ui.children('orch.peer.in.peer.0.head')).toHaveLength(3)
 expect(ui.props('orch.peer.in.peer.0.meta')).toBeUndefined()
 expect(p.captureTranscript()[0].text).toBe(wake)
})

test('worker messages use live avatars, keep full text when toggled and patch streaming delivery',()=>{
 const {p,workers,ui,mount,send,toggle,text,drain}=orchestrationView()
 const task='Check this line.\n'+'Full message. '.repeat(20)+'End.'
 const modes=['steer','interrupt','queue']
 mount(...modes.map((mode,i)=>orchestrationTool('m'+i,'send_to_worker',{mode,worker_id:workerId,task},i?{worker_id:workerId,delivery:i===1?'interrupted':'queued'}:undefined,i===1)),
  orchestrationTool('reply','reply_to_worker',{worker_id:workerId,answer:task},{ok:true}))
 const ids=['m0','m1','m2','reply'].map(key=>'orch.row.'+key)
 expect(ids.map(id=>text(id+'.verb'))).toEqual(['Steer','Interrupt','Send','Reply'])
 expect(ids.map(id=>ui.props(id+'.icon')?.name)).toEqual(['forward','pause','send','message'])
 expect(ui.children(ids[0]+'.head')?.slice(0,4)).toEqual([ids[0]+'.icon',ids[0]+'.verb',ids[0]+'.av',ids[0]+'.target'])
 expect(ui.props(ids[1]+'.verb')?.role).toBe('orch.verb.interrupt')
 expect(ids.map(id=>text(id+'.badge'))).toEqual([undefined,'Interrupted','Queued','Replied'])
 expect(ui.props(ids[1]+'.badge')?.tone).toBe('warning')
 send(['add','out','m0',null,resultNode('out','{"worker_id":"'+workerId+'","delivery":"steer')])
 expect(ui.props(ids[0]+'.badge')).toBeUndefined()
 send(['text','out','append','ed"}'])
 expect(ui.props(ids[0]+'.badge')).toMatchObject({text:'Steered',tone:'success'})
 workers.push({...w(workerId,'running'),name:'Navigator',agent:'claude'})
 p.workersUpdated(false)
 drain()
 for(const id of ids){
  expect(ui.props(id+'.av')?.icon).toBe('provider:anthropic')
  expect(text(id+'.target')).toBe('Navigator')
  expect(text(id+'.preview')).not.toContain('\n')
  expect(text(id+'.chev')).toBe('▸')
  toggle(id)
  expect(ui.props(id)?.role).toBe('orch.row.open')
  expect(ui.props(id+'.preview')).toBeUndefined()
  expect(text(id+'.chev')).toBe('▾')
  expect(text(id+'.body')).toBe(task)
  toggle(id)
  expect(ui.props(id)?.role).toBe('orch.row')
  expect(ui.props(id+'.body')).toBeUndefined()
 }
 expect(p.captureTranscript()[0].tools).toHaveLength(4)
})

test('all worker wakes disclose the complete report or amber question and option badges',()=>{
 const {ui,mount,toggle,text,p}=orchestrationView()
 const summary='First sentence. Second sentence. Third sentence. Last detail.'
 const question='Which approach?\nChoose one.'
 const wake=['done','failed','stopped','asks'].map(state=>'Worker '+workerId+' '+state+': '+(state==='asks'
  ?question+' Options: Fast, Safe. Use reply_to_worker("q_1", answer).'
  :'Checked. '+summary+' Only call read_worker("'+workerId+'") if needed.')).join('\n\n---\n\n')
 mount(userPrompt('wake',wake)[4])
 for(const [i,verb] of ['finished','failed','stopped','asked'].entries()){
  const id='orch.receipt.wake.'+i
  expect(text(id+'.verb')).toBe(verb)
  expect(ui.props(id+'.verb')?.tone).toBe(['success','error','muted','warning'][i])
  expect(ui.props(id+'.glyph')).toBeUndefined()
  expect(ui.props(id+'.detail')?.role).toBe('orch.receipt.detail')
  expect(text(id+'.body')).toContain(i===3?question:summary)
  toggle(id)
  expect(text(id+'.chev')).toBe('▾')
  expect(ui.props(id+'.detail')?.role).toBe('orch.receipt.detail.open')
  expect(text(id+'.open')).toBe('Open')
  if(i===3){
   expect(ui.props(id)?.status).toBe('asked')
   expect(ui.props(id+'.av')?.status).toBeUndefined()
   expect(text(id+'.body')).toBe(question)
   expect(ui.children(id+'.options')?.map(text)).toEqual(['Fast','Safe'])
  }else expect(text(id+'.body')).toContain(summary)
  toggle(id)
  expect(text(id+'.chev')).toBe('▸')
 }
 expect(p.captureTranscript()[0].text).toBe(wake)
})

test('built-in providers omit duplicate harness labels and custom providers keep them',()=>{
 for(const agent of ['codex','openai','omp','claude','custom-adapter']){
  const node=inlineAgentNode({...w(workerId,'running'),agent,mode:'read-only',queuedCount:2},undefined,false).c![1]
  expect(node.p?.agent).toBe(agent==='custom-adapter'?agent:undefined)
  expect(node.p?.badges).toEqual([{text:'read-only'},{text:'2 queued',tone:'info'}])
 }
})

test('handoff and utility rows expose structured receipts and borderless details',()=>{
 const {ui,mount,toggle,text}=orchestrationView([{...w(workerId,'done'),name:'WorkerA'}])
 const pins=[{quote:'quote A',note:'note A',badge:'A',tone:'warning'},{quote:'quote B',note:'note B',badge:'B',tone:'warning'}]
 mount(
  orchestrationTool('handoff','handoff_session',{agent:'codex',model:'gpt-5.4',effort:'high',brief:'Brief here',next_step:'Next here',placement:'split'},{turns_included:14,workers_transferred:['a','b']},true),
  orchestrationTool('read','read_worker',{worker_id:workerId,view:'transcript',offset:20},{worker_id:workerId,text:'Read\nfull',total_chars:4200}),
  orchestrationTool('close','stop_worker',{worker_id:workerId,close:true},{ok:true}),
  orchestrationTool('list','list_agents',{agent:'codex'},{available_agents:[{id:'codex',ready:true},{id:'agy',ready:false}],sessions:[{name:'Other'}]}),
  orchestrationTool('history','read_handoff',{handoff_id:'h_1',offset:32},{text:'History excerpt',total_chars:12400}),
  orchestrationTool('widget','render_widget',{kind:'chart',title:'Activity',summary:'Recent usage',placement:'inline'}),
  orchestrationTool('side','render_widget',{kind:'html',title:'Side',placement:'side'}),
  orchestrationTool('notes','annotate_chat',{pins},{count:2},true),
  orchestrationTool('clear','annotate_chat',{action:'clear'}),
 )
 const get=(key:string)=>text('orch.row.'+key)
 expect(ui.children('orch.row.handoff.head')?.slice(0,4)).toEqual(['orch.row.handoff.icon','orch.row.handoff.verb','orch.row.handoff.av','orch.row.handoff.target'])
 expect(ui.props('orch.row.handoff.icon')).toMatchObject({role:'orch.ico',name:'swap'})
 expect(ui.props('orch.row.handoff.verb')).toMatchObject({role:'orch.verb.handoff',text:'Hand off'})
 expect(ui.children('orch.row.read.head')?.slice(0,4)).toEqual(['orch.row.read.icon','orch.row.read.verb','orch.row.read.av','orch.row.read.target'])
 expect(ui.props('orch.row.read.icon')).toMatchObject({role:'orch.ico',name:'file'})
 expect(ui.props('orch.row.list.icon')).toMatchObject({role:'orch.ico',name:'list'})
 expect(ui.props('orch.row.history.icon')).toMatchObject({role:'orch.ico',name:'file'})
 expect(ui.props('orch.row.notes.icon')).toMatchObject({role:'orch.ico',name:'edit'})
 expect(ui.props('orch.row.clear.icon')).toMatchObject({role:'orch.ico',name:'edit'})
 expect(get('handoff.verb')).toBe('Hand off')
 expect(get('handoff.target')).toBe('GPT-5.4')
 expect(get('handoff.preview')).toBe('Split · Next here')
 expect(get('handoff.badge')).toBe('14 turns · 2 workers')
 expect(get('read.target')).toBe('WorkerA')
 expect(get('read.meta')).toBe('· transcript · offset 20')
 expect(get('read.badge')).toBe('4.2k chars')
 expect(ui.props('orch.row.close.icon')).toMatchObject({role:'orch.ico',name:'x'})
 expect(get('close.glyph')).toBeUndefined()
 expect(get('close.badge')).toBe('Closed')
 expect(get('list.meta')).toBe('· 1 ready · 1 peer session')
 expect(get('history.target')).toBe('h_1')
 expect(get('history.badge')).toBe('12.4k chars')
 expect(get('widget.verb')).toBe('Render chart')
 expect(get('widget.preview')).toBe('Recent usage')
 expect(ui.children('orch.row.widget.head')).toEqual(['orch.row.widget.icon','orch.row.widget.verb','orch.row.widget.target','orch.row.widget.preview'])
 expect(ui.props('orch.row.widget.icon')).toMatchObject({role:'orch.ico',name:'sparkle'})
 expect(get('side.badge')).toBe('side')
 expect(get('notes.target')).toBe('2 review pins')
 expect(ui.props('orch.row.notes.badge')).toMatchObject({text:'2 warnings',tone:'warning'})
 expect(get('clear.verb')).toBe('Clear annotations')
 for(const key of ['handoff','read','list','history','notes']){
  const id='orch.row.'+key
  expect(ui.props(id)?.role).toBe('orch.row')
  toggle(id)
  expect(ui.props(id)?.role).toBe('orch.row.open')
  expect(ui.props(id+'.preview')).toBeUndefined()
 }
 expect(get('handoff.meta')).toBe('· split')
 expect(get('handoff.body')).toBe('Brief\nBrief here\n\nNext step\nNext here')
 expect(get('read.body')).toBe('Read\nfull')
 expect(ui.props('orch.row.read.open')?.actions).toEqual({click:'tray.open='+workerId})
 expect(ui.props('orch.row.list.agent.0')).toMatchObject({text:'codex',tone:'success'})
 expect(ui.props('orch.row.list.peer.0')).toMatchObject({text:'Peer: Other',tone:'accent'})
 expect(get('history.body')).toBe('History excerpt')
 expect(get('notes.pin.0.badge')).toBe('A')
 expect(get('notes.pin.1.note')).toBe('“quote B” note B')
})

for(const screen of [false,true])test('coordinator rows hide and restore across '+(screen?'native screens':'inline worker chat'),async()=>{
 const {p,injected,mount,toggle,ui}=orchestrationView([{...w(workerId,'running'),name:'Reviewer'}])
 if(screen)p.input(Buffer.from(apc('r',{r:'hello',features:['inline','tray','dock'],credits:100})))
 mount(orchestrationTool('msg','message_session',{to:'Peer',message:'Hello'}),
  orchestrationTool('send','send_to_worker',{worker_id:workerId,task:'Continue'}),
  userPrompt('wake','Worker '+workerId+' asks: Proceed?')[4])
 toggle('orch.row.send')
 const mainFrames=()=>ui.apply(injected.splice(0).filter(frame=>tspFrameBody(frame).sf==='acp').flatMap(frameOps))
 await p.openWorkerChat(workerId)
 mainFrames()
 const rows=['orch.row.send','orch.peer.out.msg','orch.receipt.wake.0']
 for(const id of rows)expect(ui.props(id)?.hidden).toBe(true)
 p.exitWorkerChat()
 mainFrames()
 for(const id of rows)expect(ui.props(id)?.hidden).toBe(false)
 expect(ui.props('orch.row.send')?.role).toBe('orch.row.open')
 for(const id of ['send','msg','wake'])expect(ui.props(id)?.hidden).toBe(true)
})

test('eviction releases synthetic rows and a lost result clears delivery without stale remounts',()=>{
 const {p,ui,mount,drain,text,toggle}=orchestrationView()
 mount(orchestrationTool('send','send_to_worker',{worker_id:workerId,task:'Check'},{worker_id:workerId,delivery:'steered'}),
  userPrompt('wake','Worker '+workerId+' asks: What now?')[4])
 const row='orch.row.send',receipt='orch.receipt.wake.0'
 toggle(receipt)
 expect(text(row+'.badge')).toBe('Steered')
 const evict=(...ids:string[])=>{
  ui.apply(ids.map(id=>['del',id]))
  p.input(oscEvent({ev:'gone',sf:'acp',ids}))
  p.workersUpdated(false)
  drain()
 }
 evict('send.json')
 expect(ui.props(row+'.badge')).toBeUndefined()
 evict(row,receipt)
 expect(ui.props('send')?.hidden).toBe(false)
 expect(ui.props('wake')?.hidden).toBe(false)
 expect(ui.props(row)).toBeUndefined()
 expect(ui.props(receipt)).toBeUndefined()
 expect(p.captureTranscript().map(turn=>turn.role)).toEqual(['assistant','user'])
})

test('raw input and late structured results survive transcript capture without changelog samples',()=>{
 const {mount,p,ui,text,send}=orchestrationView()
 const rawInput={arguments:{message:'Long message with\nall its contents',to:'Peer'}}
 const tool={id:'raw',k:'tool',p:{name:'mcp__tern-orchestration__message_session',rawInput},c:[
  {id:'sample',k:'json',p:{role:'omp.changelog',value:{to:{name:'Example'}}}},
 ]}
 mount(tool)
 expect(text('orch.peer.out.raw.body')).toBe(rawInput.arguments.message)
 expect(text('orch.peer.out.raw.name')).toBe('Peer')
 send(['add','live','raw',null,{id:'live',k:'json',p:{value:{to:{name:'Actual'}}}}])
 expect(ui.props('orch.peer.out.raw.name')?.text).toBe('Actual')
 expect(p.captureTranscript()[0].tools).toEqual([
  {label:tool.p.name,target:JSON.stringify(rawInput),state:'ok',output:'{"to":{"name":"Actual"}}'},
 ])
})

test('mounted rows follow moves and retire on changelog, del, gone and reset',()=>{
 const {p,mount,send,ui,drain}=orchestrationView()
 const msg=orchestrationTool('msg','message_session',{message:'Hi',to:'Peer'})
 const list=orchestrationTool('list','list_agents',{})
 const id='orch.peer.out.msg'
 mount({id:'source',k:'col',p:{role:'omp.assistant'},c:[msg]},list,
  {id:'news',k:'col',p:{role:'omp.changelog'},c:[orchestrationTool('sample','list_agents',{})]})
 expect(ui.props('orch.row.sample')).toBeUndefined()
 send(['move','msg','main','list'])
 expect(ui.children('main')?.slice(1,3)).toEqual([id,'msg'])
 send(['move','msg','source',null])
 expect(ui.children('source')).toEqual([id,'msg'])
 send(['set','source',{role:'omp.changelog'}])
 expect(ui.children('source')).toEqual(['msg'])
 expect(ui.props('msg')?.hidden).toBe(false)
 send(['set','source',{role:'omp.assistant'}])
 expect(ui.children('source')).toEqual([id,'msg'])
 send(['del','msg'])
 expect(ui.children('source')).toEqual([])
 p.input(oscEvent({ev:'gone',sf:'acp',ids:['list']}))
 p.workersUpdated(false)
 drain()
 expect(ui.props('orch.row.list')).toBeUndefined()
 send(['add','msg','main',null,msg])
 expect(ui.props(id)).toBeDefined()
 p.resetSession()
 drain()
 expect(ui.props(id)).toBeUndefined()
 expect(ui.props('msg')?.hidden).toBe(false)
 expect(p.captureTranscript()).toEqual([])
})

test('full reset without an identity tracker releases fresh ACP tool rows and hidden worker tools',()=>{
 const {p,mount,ui,drain}=orchestrationView([{...w(workerId,'running'),name:'Worker'}])
 const row='orch.row.stop',wrap='orch.agent.wrap.'+workerId
 mount(
  orchestrationTool('stop','stop_worker',{worker_id:workerId},{worker_id:workerId,status:'stopped'}),
  orchestrationTool('delegate','delegate_task',{name:'Worker',agent:'codex',task:'Review'},{worker_id:workerId}),
  userPrompt('question','Can you review this change?')[4],
 )
 expect(ui.props(row)?.role).toBe('orch.row')
 expect(ui.props('stop')?.hidden).toBe(true)
 expect(ui.props('delegate')?.hidden).toBe(true)
 expect(ui.props(wrap)?.role).toBe('orch.agent.wrap')
 p.resetSession()
 drain()
 expect(ui.props(row)).toBeUndefined()
 expect(ui.props(wrap)).toBeUndefined()
 expect(ui.props('stop')?.hidden).toBe(false)
 expect(ui.props('delegate')?.hidden).toBe(false)
 expect(ui.props('question')?.hidden).not.toBe(true)
 p.workersUpdated(false)
 drain()
 expect(ui.props(row)).toBeUndefined()
 expect(ui.props(wrap)).toBeUndefined()
 expect(ui.props('stop')?.hidden).toBe(false)
 expect(ui.props('delegate')?.hidden).toBe(false)
 expect(ui.props('question')?.hidden).not.toBe(true)
 expect(p.captureTranscript()).toEqual([])
})

test('ACP worker controls resolve question wakes and late worker snapshots on existing tools',()=>{
 const {p,workers,injected}=setup([])
 const ops=acpOps(p,1,[
  userPrompt('wake','Worker '+workerId+' asks: Ready? Use reply_to_worker("q_1", answer).'),
  ['add','reply','main',null,{id:'reply',k:'tool',p:{title:'Called reply_to_worker from tern-orchestration',target:'question_id="q_1", answer="Yes"'}}],
 ])
 expect(ops.find(op=>op[1]==='reply')?.[4].p).toMatchObject({title:'Reply to worker',target:'q_1 · Yes'})
 workers.push({...w(workerId,'running'),name:' InspectorNaming  '})
 p.workersUpdated(false)
 expect(injected.flatMap(frameOps)).toContainEqual(['set','reply',{target:'InspectorNaming · Yes'}])
 const [read,stop]=acpOps(p,2,[
  ['add','read','main',null,{id:'read',k:'tool',p:{title:'tern-orchestration: read_worker',target:'view="transcript", worker_id='+workerId+', offset=32'}}],
  ['add','stop','main',null,{id:'stop',k:'tool',p:{title:'tern-orchestration/stop_worker',target:'worker_id='+workerId+', close=true'}}],
 ])
 expect(read[4].p).toMatchObject({title:'Read worker',target:'InspectorNaming · transcript · offset 32'})
 expect(stop[4].p).toMatchObject({title:'Close worker',target:'InspectorNaming'})
})

test('ACP tool headings replace an opaque worker fallback when the real name arrives',()=>{
 const {p,workers,injected}=setup([w(workerId,'running')])
 const [read]=acpOps(p,1,[['add','read','main',null,{id:'read',k:'tool',p:{title:'tern-orchestration/read_worker',target:'worker_id='+workerId}}]])
 expect(read[4].p.target).toBe('codex worker · summary')
 p.workersUpdated(false)
 workers[0].name='InspectorNaming'
 p.workersUpdated(false)
 expect(injected.flatMap(frameOps).filter(op=>op[1]==='read')).toEqual([['set','read',{target:'InspectorNaming · summary'}]])
})

test('ACP send headings use structured delivery receipts and complete streamed JSON only',()=>{
 const {p}=setup([{...w(workerId,'running'),name:'InspectorNaming'}])
 const wrapper='Arguments={3 keys}, ServerName="tern-orchestration", ToolName="send_to_worker"'
 const [legacy,send]=acpOps(p,1,[
  ['add','legacy','main',null,{id:'legacy',k:'tool',p:{title:'call_mcp_tool',target:wrapper},c:[
   {id:'receipt',k:'json',p:{value:{worker_id:workerId,delivery:'queued',steer_fallback:true}}},
  ]}],
  ['add','send','main',null,{id:'send',k:'tool',p:{title:'tern-orchestration/send_to_worker',target:'worker_id='+workerId+', mode=steer, task="Verify"'}}],
 ])
 expect(legacy[4].p).toEqual({title:'Send to worker',target:'InspectorNaming',name:'mcp',meta:['tern-orchestration','Queued after steer fallback']})
 expect(send[4].p).toEqual({title:'Steer worker',target:'InspectorNaming · Verify',name:'mcp',meta:['tern-orchestration']})
 expect(acpOps(p,2,[['set','receipt',{value:{worker_id:workerId,delivery:'started'}}]])).toContainEqual(['set','legacy',{meta:['tern-orchestration','Started']}])
 expect(acpOps(p,3,[['add','out','send',null,resultNode('out','{"worker_id":"'+workerId+'","delivery":"steer')]])).toHaveLength(1)
 expect(acpOps(p,4,[['text','out','append','ed"}']])).toContainEqual(['set','send',{meta:['tern-orchestration','Steered']}])
 expect(acpOps(p,5,[['set','send',{meta:['cached']}]])).toContainEqual(['set','send',{meta:['cached','tern-orchestration','Steered']}])
 expect(acpOps(p,6,[['del','out']])).toContainEqual(['set','send',{meta:['cached','tern-orchestration']}])
})

test('a handoff prompt quoting a transferred delegate mounts only the handoff card',()=>{
 const {p,injected}=setup([{...w(workerId,'done'),activityAt:1}])
 const text=`[Tern Handoff h_abc | from=codex | to=claude | turns=1/1 | omitted=0 | workers=1]\ndelegate_task worker_id="${workerId}"`
 const prompt=userPrompt('handoff',text,{role:'omp.user',chatPart:'prompt'})
 const ops=acpOps(p,1,[prompt])
 p.workersUpdated()
 expect(ops).toContainEqual(['set','handoff',{hidden:true,chatPart:'notice'}])
 const added=[...ops,...injected.flatMap(frameOps)].filter(([op,id])=>op==='add'&&id.startsWith('orch.'))
 expect(added.map(op=>op[1])).toEqual(['orch.handoff.handoff'])
 const card=added[0][4],id=card.id
 expect(card).toMatchObject({k:'col',p:{role:'orch.row',chatPart:'prompt',hidden:false}})
 expect(card.c.map((n:any)=>n.id)).toEqual([id+'.head'])
 const head=card.c[0]
 expect(head).toMatchObject({k:'row',p:{role:'orch.line',actions:{click:'orch.handoff.toggle='+id}}})
 expect(head.c.map((n:any)=>n.id)).toEqual([id+'.icon',id+'.verb',id+'.from.av',id+'.from',id+'.arrow',id+'.to.av',id+'.to',id+'.right'])
 expect(head.c[0].p).toMatchObject({role:'orch.ico',name:'swap'})
 expect(head.c[1].p).toMatchObject({role:'orch.verb.handoff',text:'Handoff'})
 expect(head.c[2].p).toMatchObject({icon:'provider:openai',text:'Codex'})
 expect(head.c[3].p).toMatchObject({role:'orch.handoff.from',text:'Codex'})
 expect(head.c[4].p).toMatchObject({role:'orch.handoff.arrow',name:'arrow-right'})
 expect(head.c[5].p).toMatchObject({icon:'provider:anthropic',text:'Claude Code'})
 expect(head.c[6].p).toMatchObject({role:'orch.handoff.to',text:'Claude Code'})
 expect(head.c[7].c.map((n:any)=>n.id)).toEqual([id+'.meta',id+'.chev'])
 expect(head.c[7].c[0].p).toEqual({text:'1/1 turns · 1 worker'})
 expect(head.c[7].c[1].p).toMatchObject({role:'orch.chev',text:'▸'})
})

test('ACP wake observation keeps the strict omp.user/prompt criterion and unrelated rows never clear a pending send',()=>{
 const observed:string[]=[]
 const {p}=setup([])
 p.setAcpWakes({observed:(text:string)=>{observed.push(text)},tick(){}} as unknown as AcpWakes)
 const wake='Review the parser changes'
 p['acpUserSendPending']=true
 acpOps(p,1,[['add','plain','main',null,{id:'plain',k:'col',c:[{id:'plain.md',k:'md',p:{text:wake}}]}]])
 expect(observed).toEqual([])
 expect(p['acpUserSendPending']).toBe(true)
 acpOps(p,2,[['add','wrapped','main',null,{id:'wrapped',k:'col',c:[{id:'wrapped.bubble',k:'col',p:{role:'omp.user'},c:[{id:'wrapped.md',k:'md',p:{text:wake}}]}]}]])
 expect(observed).toEqual([])
 expect(p['acpUserSendPending']).toBe(true)
 acpOps(p,3,[userPrompt('classic',wake)])
 expect(observed).toEqual([wake])
 expect(p['acpUserSendPending']).toBe(false)
 p['acpUserSendPending']=true
 acpOps(p,4,[userPrompt('marked',wake,{chatPart:'prompt'})])
 expect(observed).toEqual([wake,wake])
 expect(p['acpUserSendPending']).toBe(false)
 acpOps(p,5,[['add','assistant','main',null,{id:'assistant',k:'col',p:{role:'omp.assistant'},c:[{id:'assistant.md',k:'md',p:{text:wake}}]}]])
 expect(observed).toEqual([wake,wake])
})

test('native omp handoff survives late tray binding, toggles open and follows its prompt through replacement, removal and replay',()=>{
 const {p,injected}=setup([]),ui=wireTree()
 const bridge=createTrayBridge({pane:'pane',sourceAgent:'omp',proxy:()=>p,onWorkers(){},request:()=>undefined,isReadOnly:()=>false})
 const flush=()=>ui.apply(injected.splice(0).flatMap(frameOps))
 const text='[Tern Handoff h_abc | from=codex | to=omp | turns=1/2 | omitted=1 | workers=2 | source_model=Gemini%20Neon | target_model=gpt-6.3-astra]\n\nDeparting brief:\nKeep the shader stable.\n\nNext step:\nContinue'
 const prompt=['add','p','main',null,{id:'p',k:'card',p:{role:'omp.user',tone:'user'},c:[
  {id:'p.tools',k:'row',p:{role:'omp.user.tools'},c:[{id:'p.tools/dot',k:'text',p:{text:'·'}}]},
  {id:'p.1',k:'md',p:{text}}
 ]}]
 ompOpen(p)
 ui.apply(ompOps(p,1,ompMount));flush()
 ui.apply(ompOps(p,2,[prompt]));flush()
 bridge.reset(true);flush()
 const card='orch.handoff.p'
 expect(ui.children('main')).toEqual([card,'p'])
 expect(ui.props('p')).toMatchObject({hidden:true,chatPart:'notice'})
 expect(ui.props(card)).toMatchObject({role:'orch.row',chatPart:'prompt',hidden:false})
 expect(ui.props(card+'.preview')?.text).toBe('Continue')
 expect(ui.props(card+'.from')?.text).toBe('Gemini Neon')
 expect(ui.props(card+'.to')?.text).toBe('GPT-6.3 Astra')
 expect(ui.props(card+'.meta')?.text).toBe('1/2 turns · 2 workers')
 expect(ui.props(card+'.head')?.actions).toEqual({click:'orch.handoff.toggle='+card})
 expect(ui.props(card+'.next')).toBeUndefined()
 expect(p.captureTranscript()).toMatchObject([{role:'user',text}])
 p.input(ompEvent({ev:'act',id:card+'.head',act:'orch.handoff.toggle='+card}));flush()
 expect(ui.props(card)).toMatchObject({role:'orch.row.open',chatPart:'prompt',hidden:false})
 expect(ui.props(card+'.head')?.actions).toEqual({click:'orch.handoff.toggle='+card})
 expect(ui.props(card+'.preview')).toBeUndefined()
 expect(ui.props(card+'.chev')?.text).toBe('▾')
 expect(ui.nodes.get(card+'.next')?.k).toBe('md')
 expect(ui.props(card+'.next')).toMatchObject({role:'orch.handoff.next',text:'Continue'})
 expect(ui.nodes.get(card+'.brief')?.k).toBe('md')
 expect(ui.props(card+'.brief')).toMatchObject({role:'orch.handoff.brief',text:'Keep the shader stable.'})
 expect(ui.children(card+'.chips')).toEqual([card+'.omitted',card+'.context'])
 expect(ui.props(card+'.omitted')?.text).toBe('1 turn omitted')
 expect(ui.props(card+'.context')).toMatchObject({role:'orch.handoff.context',head:'Handoff context',collapsible:true,collapsed:true})
 expect(ui.props(card+'.full')?.text).toBe(text)
 expect(ui.props('p')).toMatchObject({hidden:true,chatPart:'notice'})
 p.input(ompEvent({ev:'action',id:card+'.head',act:'orch.handoff.toggle',value:card}));flush()
 expect(ui.props(card)?.role).toBe('orch.row')
 expect(ui.props(card+'.preview')?.text).toBe('Continue')
 expect(ui.props(card+'.next')).toBeUndefined()
 expect(ui.props(card+'.chev')?.text).toBe('▸')
 ui.apply(ompOps(p,3,[['del','p'],prompt]))
 expect(ui.children('main')).toEqual([card,'p'])
 ui.apply(ompOps(p,4,[['del','p']]))
 expect(ui.children('main')).toEqual([])
 const payload=Buffer.from(JSON.stringify({sf:ompSurface,s:5,ops:[prompt]}))
 const [start,end]=childChunks('f','handoff',payload,payload.length-12)
 expect(p.output(start)).toHaveLength(0)
 bridge.reset(true)
 ui.apply(frameOps(p.output(end)));flush()
 expect(ui.children('main')).toEqual([card,'p'])
 expect(ui.props(card)?.hidden).toBe(false)
})

test('native omp incoming handoff keeps its single prompt mark and full context through phone resize, split toggles and live worker refresh',()=>{
 const {p,injected,ui,send,workers,actions,sent}=ompView([w('w_live','running')])
 const flush=()=>ui.apply(injected.splice(0).flatMap(frameOps))
 const text='[Tern Handoff h_abc | from=codex | to=omp | turns=2/3 | omitted=1 | workers=1 | source_model=Gemini%20Neon | target_model=gpt-6.3-astra]\n\nDeparting brief:\nKeep the shader stable.\n\nNext step:\nContinue'
 send(...ompMount,userPrompt('source',text,{role:'omp.user',chatPart:'prompt'}))
 const card='orch.handoff.source'
 const marks=()=>ui.children('main')?.filter(id=>{
  const props=ui.props(id)
  return typeof props?.chatPart==='string'?props.chatPart==='prompt':props?.role==='omp.user'
 })
 const splitToggle=()=>{
  expect(p.input(ompEvent({ev:'action',id:card+'.head',act:'orch.handoff.toggle',value:card}))).toHaveLength(0)
  flush()
 }
 const expectOpen=()=>{
  expect(ui.props(card)).toMatchObject({role:'orch.row.open',chatPart:'prompt',hidden:false})
  expect(ui.props(card+'.head')?.actions).toEqual({click:'orch.handoff.toggle='+card})
  expect(ui.props(card+'.preview')).toBeUndefined()
  expect(ui.props(card+'.chev')?.text).toBe('▾')
  expect(ui.nodes.get(card+'.next')?.k).toBe('md')
  expect(ui.props(card+'.next')).toMatchObject({role:'orch.handoff.next',text:'Continue'})
  expect(ui.props(card+'.brief')).toMatchObject({role:'orch.handoff.brief',text:'Keep the shader stable.'})
  expect(ui.children(card+'.chips')).toEqual([card+'.omitted',card+'.context'])
  expect(ui.props(card+'.omitted')?.text).toBe('1 turn omitted')
  expect(ui.props(card+'.context')).toMatchObject({role:'orch.handoff.context',head:'Handoff context',collapsible:true,collapsed:true})
  expect(ui.props(card+'.full')?.text).toBe(text)
  expect(ui.props('source')).toMatchObject({hidden:true,chatPart:'notice'})
  expect(marks()).toEqual([card])
  expect(ui.children('main')?.slice(0,2)).toEqual([card,'source'])
 }
 expect(ui.props('source')).toMatchObject({hidden:true,chatPart:'notice'})
 expect(ui.props(card)).toMatchObject({role:'orch.row',chatPart:'prompt',hidden:false})
 expect(ui.props(card+'.preview')?.text).toBe('Continue')
 splitToggle()
 expectOpen()
 const resize=ompEvent({ev:'resize',cols:42,rows:80})
 expect(Buffer.from(p.input(resize))).toEqual(resize)
 flush()
 expectOpen()
 workers[0].doing='Refreshed live task'
 p.workersUpdated()
 flush()
 expectOpen()
 const live='orch.agent.wrap.w_live'
 const children=ui.children('main')??[]
 expect(children.filter(id=>id===live)).toEqual([live])
 expect(children.slice(0,2)).toEqual([card,'source'])
 expect(children.indexOf(live)).toBe(2)
 splitToggle()
 expect(ui.props(card)).toMatchObject({role:'orch.row',chatPart:'prompt',hidden:false})
 expect(ui.props(card+'.preview')?.text).toBe('Continue')
 expect(ui.props(card+'.next')).toBeUndefined()
 expect(ui.props(card+'.brief')).toBeUndefined()
 expect(ui.props(card+'.context')).toBeUndefined()
 expect(ui.props(card+'.full')).toBeUndefined()
 expect(ui.props('source')).toMatchObject({hidden:true,chatPart:'notice'})
 expect(marks()).toEqual([card])
 workers[0].doing='Refreshed live task again'
 p.workersUpdated()
 flush()
 expect(ui.props(card)).toMatchObject({role:'orch.row',chatPart:'prompt',hidden:false})
 expect(ui.props(card+'.next')).toBeUndefined()
 expect(ui.props('source')).toMatchObject({hidden:true,chatPart:'notice'})
 expect(marks()).toEqual([card])
 splitToggle()
 expectOpen()
 expect(ui.children('main')?.filter(id=>id===live)).toEqual([live])
 expect(actions).toEqual([])
 expect(sent).toEqual([])
})

test('ACP compact handoff cards expand with split and combined toggle events while preserving prompt visibility',()=>{
 const {p,ui,drain,mount}=orchestrationView()
 const text='[Tern Handoff h_abc | from=agy | to=claude | turns=1/2 | omitted=1 | workers=1 | source_model=Gemini%20Neon | target_model=claude-opus-4-6]\n\nDeparting brief:\nShip the fix.\n\nNext step:\nReview the diff.'
 mount(userPrompt('hybrid',text,{role:'omp.user',chatPart:'prompt'})[4])
 const card='orch.handoff.hybrid'
 expect(ui.props('hybrid')).toMatchObject({hidden:true,chatPart:'notice'})
 expect(ui.props(card)).toMatchObject({role:'orch.row',chatPart:'prompt',hidden:false})
 expect(ui.props(card+'.from')?.text).toBe('Gemini Neon')
 expect(ui.props(card+'.to')?.text).toBe('Claude Opus 4.6')
 expect(ui.props(card+'.from.av')).toMatchObject({icon:'provider:google-antigravity'})
 expect(ui.props(card+'.to.av')).toMatchObject({icon:'provider:anthropic'})
 expect(ui.props(card+'.meta')?.text).toBe('1/2 turns · 1 worker')
 expect(ui.props(card+'.preview')?.text).toBe('Review the diff.')
 p.input(oscEvent({ev:'action',id:card+'.head',act:'orch.handoff.toggle',value:card}));drain()
 expect(ui.props(card)).toMatchObject({role:'orch.row.open',chatPart:'prompt',hidden:false})
 expect(ui.nodes.get(card+'.next')?.k).toBe('md')
 expect(ui.props(card+'.next')).toMatchObject({role:'orch.handoff.next',text:'Review the diff.'})
 expect(ui.nodes.get(card+'.brief')?.k).toBe('md')
 expect(ui.props(card+'.brief')).toMatchObject({role:'orch.handoff.brief',text:'Ship the fix.'})
 expect(ui.children(card+'.chips')).toEqual([card+'.omitted',card+'.context'])
 expect(ui.props(card+'.full')?.text).toBe(text)
 expect(ui.props('hybrid')).toMatchObject({hidden:true,chatPart:'notice'})
 p.input(oscEvent({ev:'action',id:card+'.head',act:'orch.handoff.toggle='+card}));drain()
 expect(ui.props(card)?.role).toBe('orch.row')
 expect(ui.props(card+'.preview')?.text).toBe('Review the diff.')
 expect(ui.props(card+'.next')).toBeUndefined()
 expect(ui.props('hybrid')).toMatchObject({hidden:true,chatPart:'notice'})
 p.input(oscEvent({ev:'act',id:card+'.head',act:'orch.handoff.toggle='+card}));drain()
 expect(ui.props(card)?.role).toBe('orch.row.open')
 expect(ui.props(card+'.full')?.text).toBe(text)
})

test('read-only ACP handoff cards still expand and collapse',()=>{
 const frames:string[]=[]
 const p=new TspProxy({workers:()=>[],action(){},readOnly:()=>true},s=>{if(s.startsWith('\x1b_tsp;f;'))frames.push(s)})
 const ui=wireTree()
 const text='[Tern Handoff h_abc | from=codex | to=omp | turns=1/1 | omitted=0 | workers=0]\n\nNext step:\nContinue'
 ui.apply(acpOps(p,1,[userPrompt('readonly',text,{role:'omp.user',chatPart:'prompt'})]))
 const card='orch.handoff.readonly'
 expect(ui.props(card)?.role).toBe('orch.row')
 p.input(oscEvent({ev:'action',id:card+'.head',act:'orch.handoff.toggle='+card}))
 ui.apply(frames.splice(0).flatMap(frameOps))
 expect(ui.props(card)?.role).toBe('orch.row.open')
 expect(ui.props(card+'.next')?.text).toBe('Continue')
 p.input(oscEvent({ev:'action',id:card+'.head',act:'orch.handoff.toggle',value:card}))
 ui.apply(frames.splice(0).flatMap(frameOps))
 expect(ui.props(card)?.role).toBe('orch.row')
})

test('spans-only edits replace and retire a native handoff after a tray reset',()=>{
 const {p,injected}=setup([]),ui=wireTree()
 const header='[Tern Handoff h_abc | from=codex | to=omp | turns=1/1 | omitted=0 | workers=0]\n\nNext step:\n'
 ompOpen(p)
 ui.apply(ompOps(p,1,[...ompMount,userPrompt('prompt',header+'Original')]))
 p.resetSession(true)
 ui.apply(injected.splice(0).flatMap(frameOps))
 const card='orch.handoff.prompt'
 expect(ui.props(card)).toMatchObject({role:'orch.row',chatPart:'prompt',hidden:false})
 expect(ui.props(card+'.preview')?.text).toBe('Original')
 p.input(ompEvent({ev:'act',id:card+'.head',act:'orch.handoff.toggle',value:card}))
 ui.apply(injected.splice(0).flatMap(frameOps))
 expect(ui.props(card+'.next')?.text).toBe('Original')
 ui.apply(ompOps(p,2,[['set','prompt.text',{spans:[{t:header},{t:'Updated'}]}]]))
 expect(ui.props(card+'.next')?.text).toBe('Updated')
 expect(ui.props('prompt')?.hidden).toBe(true)
 ui.apply(ompOps(p,3,[['set','prompt.text',{spans:[{t:'Ordinary '},{t:'prompt'}]}]]))
 expect(ui.children('main')).toEqual(['prompt'])
 expect(ui.props('prompt')).toMatchObject({hidden:false,role:'omp.user',chatPart:null})
 expect(p.captureTranscript()).toMatchObject([{role:'user',text:'Ordinary prompt'}])
})

test('incremental prompt classification moves one mark between the handoff and its source',()=>{
 const {p,injected}=setup([]),ui=wireTree()
 const text='[Tern Handoff h_abc | from=codex | to=omp | turns=1/1 | omitted=0 | workers=0]\n\nNext step:\nContinue'
 const marks=()=>ui.children('main')?.filter(id=>{
  const props=ui.props(id)
  return typeof props?.chatPart==='string'?props.chatPart==='prompt':props?.role==='omp.user'
 })
 ompOpen(p)
 ui.apply(ompOps(p,1,[...ompMount,userPrompt('source',text,{role:'omp.user',chatPart:'notice'})]))
 expect(marks()).toEqual([])
 ui.apply(ompOps(p,2,[['set','source',{role:null,chatPart:'prompt'}]]))
 expect(marks()).toEqual(['orch.handoff.source'])
 expect(p.captureTranscript()).toMatchObject([{role:'user',text}])
 const card='orch.handoff.source'
 p.input(ompEvent({ev:'action',id:card+'.head',act:'orch.handoff.toggle='+card}))
 ui.apply(injected.splice(0).flatMap(frameOps))
 expect(ui.props(card+'.next')?.text).toBe('Continue')
 ui.apply(ompOps(p,3,[['set','source',{chatPart:'prompt',hidden:false}],['text','source.text','append',' now']]))
 expect(marks()).toEqual([card])
 expect(ui.props(card+'.next')?.text).toBe('Continue now')
 expect(ui.props('source')?.hidden).toBe(true)
 ui.apply(ompOps(p,4,[['text','source.text','replace','Ordinary']]))
 expect(marks()).toEqual(['source'])
 expect(ui.props('source')).toMatchObject({chatPart:'prompt',hidden:false})
 ui.apply(ompOps(p,5,[['text','source.text','replace',text],['set','source',{role:'omp.user',chatPart:null}]]))
 expect(marks()).toEqual([card])
 ui.apply(ompOps(p,6,[['set','source',{chatPart:'notice'}]]))
 expect(marks()).toEqual([])
 expect(ui.children('main')).toEqual(['source'])
 expect(ui.props('source')).toMatchObject({chatPart:'notice',hidden:false})
})

test('retiring an ACP handoff on reset restores the original prompt and visibility',()=>{
 const {p,injected}=setup([]),ui=wireTree()
 const text='[Tern Handoff h_abc | from=omp | to=codex | turns=1/1 | omitted=0 | workers=0]\n\nNext step:\nContinue'
 ui.apply(acpOps(p,1,[userPrompt('source',text,{chatPart:'prompt'})]))
 expect(ui.props('source')).toMatchObject({hidden:true,chatPart:'notice'})
 expect(ui.props('orch.handoff.source')).toMatchObject({role:'orch.row',hidden:false,chatPart:'prompt'})
 expect(ui.props('orch.handoff.source.head')?.actions).toEqual({click:'orch.handoff.toggle=orch.handoff.source'})
 p.resetSession(true)
 ui.apply(injected.flatMap(frameOps))
 expect(ui.props('orch.handoff.source')).toBeUndefined()
 expect(ui.props('source')).toMatchObject({hidden:false,chatPart:'prompt'})
 expect(ui.props('source.text')?.text).toBe(text)
})

test('streamed delegate text in an unlabelled wake stays inside the receipt',()=>{
 const {p}=setup([w(workerId,'done')])
 const wake=userPrompt('wake',`Worker ${workerId} done: Reviewed.`,{})
 const ops=acpOps(p,1,[wake])
 expect(ops.some(op=>op[1]==='orch.receipt.wake.0')).toBe(true)
 const update=acpOps(p,2,[['text','wake.text','append',` delegate_task worker_id="${workerId}"`]])
 expect(update.some(op=>op[1]==='orch.agent.wrap.'+workerId)).toBe(false)
})

const peerWake=(body:string,hop=1)=>`Peer message msg_abc (thread thr_def, ${hop}/6) from Project (codex · gpt-5.4, ${process.cwd()}):\n\n${body}\n\nReply with message_session({ to: "coord", reply_to: "msg_abc", message: "..." }) only if a substantive answer is needed — do not send courtesy acknowledgments.`

test('ACP welcome lockups inject missing provider logos, normalize monochrome fills, and keep native omp untouched',()=>{
 const acpInjected:string[]=[]
 const acp=new TspProxy({workers:()=>[],action(){}},chunk=>acpInjected.push(Buffer.from(chunk).toString()),undefined,'devin')
 acp.output(Buffer.from(apc('o',{id:'acp'})))
 const welcome=(wordmark:string,withLogo=false)=>['add','main','acp',null,{id:'main',k:'col',c:[
  {id:'main.e0',k:'card',p:{role:'omp.welcome'},c:[
   {id:'main.e0.lockup',k:'row',p:{role:'omp.welcome.lockup'},c:[
    ...(withLogo?[{id:'main.e0.lockup.logo',k:'image',p:{role:'omp.welcome.logo',blob:'existing-blob',alt:wordmark,w:52,h:52}}]:[]),
    {id:'main.e0.lockup.mark',k:'col',p:{role:'omp.welcome.mark'},c:[
     {id:'main.e0.lockup.mark.wordmark',k:'text',p:{role:'omp.welcome.wordmark',spans:[{t:wordmark,s:'strong'}]}},
    ]},
   ]},
  ]},
 ]}]
 const devinOut=acp.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[welcome('Devin')]}))).toString()
 expect(devinOut).toContain('\x1b_tsp;b;mime=image/svg+xml;')
 const devinFrame=JSON.parse(devinOut.slice(devinOut.indexOf('\x1b_tsp;f;')+8,-2))
 expect(devinFrame.ops[0][4].c[0].c[0].c[0]).toMatchObject({id:'main.e0.lockup.logo',k:'image',p:{role:'omp.welcome.logo',alt:'Devin',w:52,h:52}})
 const zcodeOut=acp.output(Buffer.from(apc('f',{sf:'acp',s:2,ops:[welcome('ZCode')]}))).toString()
 const zcodeBlob=zcodeOut.match(/\x1b_tsp;b;mime=image\/svg\+xml;([A-Za-z0-9+/=]+)\x1b\\/)?.[1]
 expect(zcodeBlob).toBeTruthy()
 expect(Buffer.from(zcodeBlob!,'base64').toString('utf8')).toContain('fill="currentColor"')
 const agyOut=acp.output(Buffer.from(apc('f',{sf:'acp',s:3,ops:[welcome('Antigravity',true)]}))).toString()
 expect(agyOut).not.toContain('\x1b_tsp;b;mime=image/svg+xml;')
 const agyFrame=JSON.parse(agyOut.slice(agyOut.indexOf('\x1b_tsp;f;')+8,-2))
 expect(agyFrame.ops[0][4].c[0].c[0].c[0].p.blob).toBe('existing-blob')
 const ompInjected:string[]=[]
 const omp=new TspProxy({workers:()=>[],action(){}},chunk=>ompInjected.push(Buffer.from(chunk).toString()))
 omp.output(Buffer.from(apc('o',{id:'omp1',role:'omp.session'})))
 omp.output(Buffer.from(apc('f',{sf:'omp1',s:1,ops:[['add','dock.composer','dock',null,{id:'dock.composer',k:'col'}]]})))
 const ompSheet=ompInjected.find(frame=>frame.startsWith('\x1b_tsp;s;'))!
 expect(JSON.parse(ompSheet.slice(8,-2)).css).not.toContain('omp.welcome.logo')
})

test('ACP peer wakes replace the prompt with a provider card and clean Markdown',()=>{
 const {p}=setup()
 const body='Review **this**.\n\n[Source](src/index.ts)'
 const ops=acpOps(p,1,[userPrompt('peer',peerWake(body))])
 expect(ops).toContainEqual(['set','peer',{hidden:true}])
 const card=ops.find(op=>op[0]==='add'&&op[1]==='orch.peer.in.peer.0')!
 expect(card.slice(2,4)).toEqual(['main','peer'])
 expect(card[4]).toMatchObject({k:'col',p:{role:'orch.peer',gap:'sm',hidden:false},c:[
  {k:'row',p:{role:'orch.peer.head',gap:'sm'},c:[
   {k:'avatar',p:{role:'orch.avatar',icon:'provider:openai',status:'success',title:'Project'}},
   {p:{role:'orch.peer.name',text:'Project'}},
   {p:{role:'orch.peer.verb',text:'messaged'}},
   {k:'row',p:{role:'orch.peer.meta',gap:'xs'},c:[
    {k:'icon',p:{role:'orch.peer.model.icon',name:'provider:openai'}},
    {p:{role:'orch.peer.meta.text',text:'GPT-5.4'}},
   ]},
  ]},
  {k:'md',p:{text:body,cwd:process.cwd()}},
 ]})
})

const customReceipt=(lines:string[])=>['add','custom','main',null,{id:'custom',k:'col',p:{role:'omp.custom'},c:[
 {id:'custom.rows',k:'rows',p:{lines}},
]}]

for(const kind of ['peer','worker'])test('narrow omp rows preserve the full '+kind+' receipt and turn boundary',()=>{
 const {p,injected}=setup([w(workerId,'done')])
 ompOpen(p)
 const body=['  Review complete.','```ts','  const result = "検証 🧪"','','---','','```','x'.repeat(1300),'End.',''].join('\n')
 const text=kind==='peer'?peerWake(body).replaceAll('msg_abc','msg_0123456789abcdef')
  :`Worker ${workerId} done: ${body} Only call read_worker("${workerId}") for more details.`
 const lines=wrappedReceipt(text).render(46)
 const ops=ompOps(p,1,[...ompMount,customReceipt(lines)])
 expect(ops).toContainEqual(['set','custom',{hidden:true}])
 const id=kind==='peer'?'orch.peer.in.custom.0':'orch.receipt.custom.0'
 const card=ops.find(op=>op[0]==='add'&&op[1]===id)![4]
 if(kind==='peer')expect(card.c[2].c[0].p.text).toBe(body)
 else{
  expect(card.p.ref).toBe(workerId)
  expect(card.c[1].c[0].p.text).toBe(body)
  expect(toggleRow(p,injected,id,ompSurface)).toContainEqual(['set',id+'.detail',{role:'orch.receipt.detail.open'}])
 }
 expect(p.captureTranscript()).toMatchObject([{role:'assistant',text}])
 expect(p['ompTurnBoundary']('custom')).toBe(true)
 const padded=wrappedReceipt(text).render(24).map(line=>'  '+line+' \t')
 const resized=ompOps(p,2,[['set','custom.rows',{lines:padded}]])
 expect(resized).not.toContainEqual(['set','custom',{hidden:false}])
 expect(p.captureTranscript()[0].text).toBe(text)
 expect(p['ompTurnBoundary']('custom')).toBe(true)
})

test('invalid, truncated, and non-receipt encoded omp rows leave custom rows untouched',()=>{
 const {p}=setup()
 ompOpen(p)
 const lines=wrappedReceipt(peerWake('Check this')).render(16)
 ompOps(p,1,[...ompMount,customReceipt(lines)])
 const cases=[
  [lines[0],'','[/tern-orch-b64]'],
  [lines[0],lines.slice(1,-1).join('')+'!','[/tern-orch-b64]'],
  [lines[0],'A','[/tern-orch-b64]'],
  [lines[0],'_w','[/tern-orch-b64]'],
  lines.slice(0,-1),
  lines.slice(0,-2),
  [lines[0],Buffer.from('Hello','utf8').toString('base64url'),'[/tern-orch-b64]'],
 ]
 for(const [index,invalid] of cases.entries()){
  const ops=ompOps(p,index+2,[['set','custom.rows',{lines:invalid}]])
  if(!index)expect(ops).toContainEqual(['set','custom',{hidden:false}])
  expect(p['ompTurnBoundary']('custom')).toBe(false)
  expect(p.captureTranscript()[0].text).toBe(invalid.join('\n').trim())
 }
})

test('multiline worker questions quoting read_worker stay intact and legacy peers keep Markdown rules',()=>{
 const {p,injected}=setup([{...w(workerId,'running'),waiting:true}])
 ompOpen(p)
 const question='Should I run Use read_worker("w_other") first?\nSecond line still needed.'
 const ask=`Worker ${workerId} asks: ${question} Use reply_to_worker("q_1", answer).`
 const askOps=ompOps(p,1,[...ompMount,customReceipt(wrappedReceipt(ask).render(46))])
 const askCard=askOps.find(op=>op[0]==='add'&&op[1]==='orch.receipt.custom.0')![4]
 expect(askCard.c[1].c[0].p.text).toBe(question)
 expect(toggleRow(p,injected,askCard.id,ompSurface)).toContainEqual(['set',askCard.id+'.detail',{role:'orch.receipt.detail.open'}])
 const legacyBody='Section one\n\n---\n\nSection two'
 const legacyText=peerWake(legacyBody,2)
 const legacyOps=ompOps(p,2,[['set','custom.rows',{lines:('[tern-orch-receipt] '+legacyText).split('\n')}]])
 const peerCard=legacyOps.find(op=>op[0]==='add'&&op[1]==='orch.peer.in.custom.0')![4]
 expect(peerCard.c[1].p.text).toBe(legacyBody)
})

test('wrapped omp upgrades only marked legacy peer rows and strips the marker from transcript text',()=>{
 const {p}=setup()
 ompOpen(p)
 const text=peerWake('First line\n\nSecond line',2)
 const lines=('[tern-orch-receipt] '+text).split('\n')
 const receipt=customReceipt(lines)
 const ops=ompOps(p,1,[...ompMount,userPrompt('human',text),receipt])
 expect(ops).not.toContainEqual(['set','human',{hidden:true}])
 expect(ops).toContainEqual(['set','custom',{hidden:true}])
 const card=ops.find(op=>op[1]==='orch.peer.in.custom.0')![4]
 expect(card.c[0].c[2].p.text).toBe('replied')
 expect(card.c[0].c[3]).toMatchObject({k:'row',p:{role:'orch.peer.meta',gap:'xs'},c:[
  {k:'icon',p:{role:'orch.peer.model.icon',name:'provider:openai'}},
  {p:{role:'orch.peer.meta.text',text:'GPT-5.4'}},
 ]})
 expect(card.c[1].p.text).toBe('First line\n\nSecond line')
 expect(p.captureTranscript().at(-1)).toMatchObject({role:'assistant',text})
 expect(p['ompTurnBoundary']('custom')).toBe(true)
})

const b64ReceiptLines=(payload:string,width=46)=>{
 const encoded=Buffer.from(payload,'utf8').toString('base64url')
 const lines=['[tern-orch-b64]']
 for(let i=0;i<encoded.length;i+=width)lines.push(encoded.slice(i,i+width))
 lines.push('[/tern-orch-b64]')
 return lines
}

test('encoded omp receipt batches mount one independently expandable card per worker receipt',()=>{
 const other='w_fedcba9876543210'
 const {p,injected}=setup([w(workerId,'done'),w(other,'failed')])
 ompOpen(p)
 const texts=[`Worker ${workerId} done: Alpha receipt.`,`Worker ${other} failed: Beta receipt.`]
 const lines=wrappedReceiptBatch(texts).render(46)
 expect(lines[0]).toBe('[tern-orch-b64]')
 expect(lines.at(-1)).toBe('[/tern-orch-b64]')
 expect(Buffer.from(lines.slice(1,-1).join(''),'base64url').toString('utf8')).toBe(JSON.stringify(texts))
 const ops=ompOps(p,1,[...ompMount,customReceipt(lines)])
 expect(ops).toContainEqual(['set','custom',{hidden:true}])
 const first=ops.find(op=>op[0]==='add'&&op[1]==='orch.receipt.custom.0')![4]
 const second=ops.find(op=>op[0]==='add'&&op[1]==='orch.receipt.custom.1')![4]
 expect(first.p).toMatchObject({role:'omp.fleet.receipt',ref:workerId,status:'done'})
 expect(second.p).toMatchObject({role:'omp.fleet.receipt',ref:other,status:'failed'})
 expect(first.c[1].c[0].p.text).toBe('Alpha receipt.')
 expect(second.c[1].c[0].p.text).toBe('Beta receipt.')
 const opened=toggleRow(p,injected,'orch.receipt.custom.0',ompSurface)
 expect(opened).toContainEqual(['set','orch.receipt.custom.0.detail',{role:'orch.receipt.detail.open'}])
 expect(opened.some(op=>String(op[1]).startsWith('orch.receipt.custom.1'))).toBe(false)
 expect(p.captureTranscript()).toMatchObject([{role:'assistant',text:texts.join('\n\n---\n\n')}])
 expect(p['ompTurnBoundary']('custom')).toBe(true)
})

test('single-item encoded omp receipt batches decode like legacy encoded singles',()=>{
 const {p}=setup([w(workerId,'done')])
 ompOpen(p)
 const text=`Worker ${workerId} done: Solo receipt.`
 const ops=ompOps(p,1,[...ompMount,customReceipt(wrappedReceiptBatch([text]).render(46))])
 expect(ops).toContainEqual(['set','custom',{hidden:true}])
 const card=ops.find(op=>op[0]==='add'&&op[1]==='orch.receipt.custom.0')![4]
 expect(card.p).toMatchObject({ref:workerId,status:'done'})
 expect(card.c[1].c[0].p.text).toBe('Solo receipt.')
 expect(ops.some(op=>op[0]==='add'&&op[1]==='orch.receipt.custom.1')).toBe(false)
 expect(p.captureTranscript()[0].text).toBe(text)
})

test('encoded omp receipt batches never split separator text inside a receipt',()=>{
 const other='w_fedcba9876543210'
 const {p}=setup([w(workerId,'done'),w(other,'done')])
 ompOpen(p)
 const texts=[
  `Worker ${workerId} done: Part one\n\n---\n\nPart two stays inside.`,
  `Worker ${other} done: Sibling receipt.`,
 ]
 const ops=ompOps(p,1,[...ompMount,customReceipt(wrappedReceiptBatch(texts).render(46))])
 const first=ops.find(op=>op[0]==='add'&&op[1]==='orch.receipt.custom.0')![4]
 expect(first.c[1].c[0].p.text).toBe('Part one\n\n---\n\nPart two stays inside.')
 expect(ops.some(op=>op[0]==='add'&&op[1]==='orch.receipt.custom.1')).toBe(true)
 expect(ops.some(op=>op[0]==='add'&&op[1]==='orch.receipt.custom.2')).toBe(false)
 expect(p.captureTranscript()[0].text).toBe(texts.join('\n\n---\n\n'))
})

test('encoded omp receipt batches keep Unicode and fake embedded markers inside single cards',()=>{
 const other='w_fedcba9876543210'
 const {p}=setup([w(workerId,'done'),w(other,'done')])
 ompOpen(p)
 const texts=[
  `Worker ${workerId} done: 検証 🧪 complete.`,
  `Worker ${other} done: Fake [tern-orch-b64] header [/tern-orch-b64] and [tern-orch-receipt] marker inside.`,
 ]
 const ops=ompOps(p,1,[...ompMount,customReceipt(wrappedReceiptBatch(texts).render(32))])
 const first=ops.find(op=>op[0]==='add'&&op[1]==='orch.receipt.custom.0')![4]
 const second=ops.find(op=>op[0]==='add'&&op[1]==='orch.receipt.custom.1')![4]
 expect(first.c[1].c[0].p.text).toBe('検証 🧪 complete.')
 expect(second.c[1].c[0].p.text).toBe('Fake [tern-orch-b64] header [/tern-orch-b64] and [tern-orch-receipt] marker inside.')
 expect(ops.some(op=>op[0]==='add'&&op[1]==='orch.receipt.custom.2')).toBe(false)
 expect(p.captureTranscript()[0].text).toBe(texts.join('\n\n---\n\n'))
})

test('encoded omp receipt batches keep widget references on individual cards',()=>{
 const {p}=setup([w(workerId,'done')])
 ompOpen(p)
 const visual=JSON.stringify({widgets:[{id:'wg_1',title:'Review chart'}],annotations:2})
 const texts=[`Worker ${workerId} done: Reviewed.\n[tern-orch-visual] ${visual}`]
 const ops=ompOps(p,1,[...ompMount,customReceipt(wrappedReceiptBatch(texts).render(46))])
 const card=ops.find(op=>op[0]==='add'&&op[1]==='orch.receipt.custom.0')![4]
 expect(card.c[1].c[0].p.text).toBe('Reviewed.')
 const visuals=card.c[1].c.find((node:any)=>node.id==='orch.receipt.custom.0.visuals')
 expect(visuals.p.text).toContain('Review chart')
 expect(visuals.p.text).toContain('2 parent annotations')
})

test('encoded omp receipt batches register worker questions with their question ids',()=>{
 const other='w_fedcba9876543210'
 const {p}=setup([{...w(workerId,'running'),waiting:true},w(other,'done')])
 ompOpen(p)
 const ask=`Worker ${workerId} asks: Deploy now? Options: yes, no. Use reply_to_worker("q_7", answer).`
 const done=`Worker ${other} done: Sibling done.`
 const ops=ompOps(p,1,[...ompMount,customReceipt(wrappedReceiptBatch([ask,done]).render(46))])
 const card=ops.find(op=>op[0]==='add'&&op[1]==='orch.receipt.custom.0')![4]
 expect(card.p).toMatchObject({ref:workerId,status:'asked'})
 expect(card.c[1].c[0].p.text).toBe('Deploy now?')
 expect(card.c[1].c.some((node:any)=>node.id==='orch.receipt.custom.0.options')).toBe(true)
 expect(p['questionWorkers'].get('q_7')).toBe(workerId)
 expect(ops.some(op=>op[0]==='add'&&op[1]==='orch.receipt.custom.1')).toBe(true)
})

test('narrow padded omp receipt batch rows resize without losing cards or transcript text',()=>{
 const other='w_fedcba9876543210'
 const {p}=setup([w(workerId,'done'),w(other,'done')])
 ompOpen(p)
 const texts=[`Worker ${workerId} done: Alpha receipt.`,`Worker ${other} done: Beta receipt.`]
 ompOps(p,1,[...ompMount,customReceipt(wrappedReceiptBatch(texts).render(46))])
 const padded=wrappedReceiptBatch(texts).render(20).map(line=>'  '+line+' \t')
 const resized=ompOps(p,2,[['set','custom.rows',{lines:padded}]])
 expect(resized).not.toContainEqual(['set','custom',{hidden:false}])
 expect(resized.some(op=>op[0]==='add'&&String(op[1]).startsWith('orch.receipt.'))).toBe(false)
 expect(p.captureTranscript()[0].text).toBe(texts.join('\n\n---\n\n'))
 expect(p['ompTurnBoundary']('custom')).toBe(true)
})

test('mixed, empty, and malformed encoded omp receipt batches leave custom rows untouched',()=>{
 const valid=`Worker ${workerId} done: Ok.`
 const cases=[
  JSON.stringify([valid,'not a receipt']),
  JSON.stringify([valid,'[Remote job rj_abc done on host]']),
  JSON.stringify([peerWake('Check this')]),
  JSON.stringify([]),
  JSON.stringify([42]),
  JSON.stringify([[valid]]),
  JSON.stringify(valid),
  '["Worker '+workerId+' done: Ok."',
  'hello',
 ]
 for(const payload of cases){
  const {p}=setup([w(workerId,'done')])
  ompOpen(p)
  const lines=b64ReceiptLines(payload)
  const ops=ompOps(p,1,[...ompMount,customReceipt(lines)])
  expect(ops.some(op=>op[0]==='add'&&String(op[1]).startsWith('orch.receipt.'))).toBe(false)
  expect(ops).not.toContainEqual(['set','custom',{hidden:true}])
  expect(p['ompTurnBoundary']('custom')).toBe(false)
  expect(p.captureTranscript()[0].text).toBe(lines.join('\n').trim())
 }
})

for(const body of ['a'.repeat(421),Array(9).fill('line').join('\n'),'## **Long** `orch.peer` [notes](src/index.ts)\n'+'\n'.repeat(8)+'Body']){
 test('long peer messages collapse with a clean single-line preview ('+body.length+' characters)',()=>{
  const {p}=setup()
  const ops=acpOps(p,1,[userPrompt('long',peerWake(body))])
  const [,preview,full]=ops.find(op=>op[1]==='orch.peer.in.long.0')![4].c
  const expected=body.length>420?'a'.repeat(139)+'…':body.startsWith('##')?'Long orch.peer notes Body':body.replaceAll('\n',' ')
  expect(preview.p).toEqual({role:'orch.peer.preview',text:expected})
  expect(full).toMatchObject({k:'section',p:{head:'Full message',collapsible:true,collapsed:true},c:[{k:'md',p:{text:body}}]})
 })
}

test('coalesced worker and peer receipts mount in order only when all blocks are wakes',()=>{
 const {p,injected}=setup([w(workerId,'done')])
 const text='Worker '+workerId+' done: Reviewed.\r\n\r\n---\r\n\r\n'+peerWake('Thanks')
 const ops=acpOps(p,1,[composerMount,userPrompt('mix',text)])
 expect(ops).toContainEqual(['set','mix',{hidden:true}])
 const peer=ops.find(op=>op[1]==='orch.peer.in.mix.1')!
 expect(peer.slice(0,4)).toEqual(['add','orch.peer.in.mix.1','main','mix'])
 expect(peer[4].p.role).toBe('orch.peer')
 const worker=ops.find(op=>op[1]==='orch.receipt.mix.0')!
 expect(worker[3]).toBe(peer[1])
 expect(worker[4].p.role).toBe('omp.fleet.receipt')
 injected.length=0
 p.workersUpdated()
 expect(injected.flatMap(frameOps).some(op=>op[1].startsWith('orch.peer.'))).toBe(false)
 const update=acpOps(p,2,[['text','mix.text','append','\n\n---\n\nHuman text']])
 expect(update).toContainEqual(['set','mix',{hidden:false}])
 expect(update).toContainEqual(['del',worker[1]])
 expect(update).toContainEqual(['del',peer[1]])
})

test('a coordinator wake becomes a native receipt and Open preserves the hidden ACP prompt',()=>{
 const worker={...w(workerId,'done'),name:'BrokerWorkflow',summary:'Verified the stream.'}
 const {p,injected}=setup([worker])
 const receiptId='orch.receipt.wake.0'
 const wake=userPrompt('wake','Worker '+workerId+' done: Broker reviewed. Verified the stream. Use read_worker("'+workerId+'") for details.')
 const ops=acpOps(p,1,[composerMount,wake])
 expect(ops).toContainEqual(wake)
 expect(ops).toContainEqual(['set','wake',{hidden:true}])
 const ui=wireTree()
 ui.apply(ops)
 expect(ui.props(receiptId)).toEqual({role:'omp.fleet.receipt',ref:workerId,status:'done',hidden:false})
 expect(ui.props(receiptId+'.head')).toMatchObject({role:'orch.line',actions:{click:'orch.receipt.toggle='+receiptId}})
 expect(ui.props(receiptId+'.av')).toMatchObject({icon:'provider:openai',status:'success'})
 expect(ui.props(receiptId+'.name')).toMatchObject({role:'omp.fleet.receipt.name',text:'BrokerWorkflow'})
 expect(ui.props(receiptId+'.meta')?.text).toBe('GPT-5.4 · 19.7s · 15 tools')
 expect(ui.props(receiptId+'.line')?.text).toBe('Broker reviewed')
 expect(ui.props(receiptId+'.detail')?.role).toBe('orch.receipt.detail')
 ui.apply(toggleRow(p,injected,receiptId))
 expect(ui.props(receiptId+'.open')?.actions).toEqual({click:'tray.open='+workerId})
 expect(ui.props(receiptId+'.body')?.text).toBe('Verified the stream.')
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
  {role:'omp.fleet.receipt',ref:missing,status:'asked',hidden:true}
 ])
 const ui=wireTree()
 ui.apply(ops)
 expect(mounts.map(op=>ui.props(op[1]+'.line')?.text)).toEqual([
  'Saved excerpt.','Renderer exited','Cancelled by the coordinator.','Which renderer?'
 ])
 expect(mounts.map(op=>ui.props(op[1]+'.glyph'))).toEqual([undefined,undefined,undefined,undefined])
 expect(mounts.map(op=>ui.props(op[1]+'.verb')?.tone)).toEqual(['success','error','muted','warning'])
 expect(ui.props(base+'3.verb')).toMatchObject({text:'asked',tone:'warning'})
 p.exitWorkerChat()
 const restored=frameOps(injected.at(-1)!)
 for(const mount of mounts)expect(restored).toContainEqual(['set',mount[1],{hidden:false}])
 expect(restored).toContainEqual(['set','wake',{hidden:true}])
})

for(const kind of ['append','replace','add','set','spans'])test('wake text arriving via descendant '+kind+' replaces the prompt',()=>{
 const {p}=setup([])
 const text='Worker '+workerId+' done: Review complete.'
 const initial=userPrompt('wake',kind==='append'?text.slice(0,11):'',{chatPart:'prompt'})
 expect(acpOps(p,1,[initial])).toEqual([initial])
 const change=kind==='add'?['add','wake.new','wake.bubble',null,resultNode('wake.new',text)]
  :kind==='set'?['set','wake.text',{text}]
  :kind==='spans'?['set','wake.text',{spans:[{t:text}]}]
  :['text','wake.text',kind,kind==='append'?text.slice(11):text]
 const ops=acpOps(p,2,[change])
 expect(ops).toContainEqual(['set','wake',{hidden:true}])
 expect(ops.at(-1)?.[4].c[0].c.find((n:any)=>n.id.endsWith('.line')).p.text).toBe('Review complete')
 const second='Worker w_fedcba9876543210 finished dispatch d_2 without report_done. Verified.'
 const coalesced=acpOps(p,3,[['text',kind==='add'?'wake.new':'wake.text','append','\n\n---\n\n'+second]])
 expect(coalesced.filter(op=>op[0]==='add').map(op=>op[1])).toEqual(['orch.receipt.wake.1'])
 expect(coalesced.at(-1)?.[4].c[0].c.find((n:any)=>n.id.endsWith('.line')).p.text).toBe('Verified.')
 expect(acpOps(p,4,[['del','wake']])).toEqual([['del','wake'],['del','orch.receipt.wake.0'],['del','orch.receipt.wake.1']])
})

test('coalesced attachment briefs keep the whole prompt visible, including streamed additions',()=>{
 const {p}=setup([])
 const completion='Worker '+workerId+' done: Reviewed.'
 const transfer='Attached 1 workers: '+workerId+' is still running.'
 const separator='\n\n---\n\n'
 const prompt=userPrompt('mixed',completion+separator+transfer)
 expect(acpOps(p,1,[prompt])).toEqual([prompt])
 expect(acpOps(p,2,[userPrompt('stream',completion)])).toContainEqual(['set','stream',{hidden:true}])
 const updated=acpOps(p,3,[['text','stream.text','append',separator+transfer]])
 expect(updated).toContainEqual(['set','stream',{hidden:false}])
 expect(updated).toContainEqual(['del','orch.receipt.stream.0'])
})

const pixelWebp=Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==','base64')
function withEmojiProxy(check:(proxy:TspProxy,tag:string)=>void,image:Buffer=pixelWebp){
 const dir=mkdtempSync(join(tmpdir(),'tern-proxy-emoji-'))
 const previous=process.env.TERN_EMOJI_PACK
 try{
  const file=join(dir,'gigachad.webp')
  writeFileSync(file,image)
  process.env.TERN_EMOJI_PACK=dir
  check(withTemplate(dir,()=>setup([]).p),markdownEmoji(image,'webp'))
 }finally{
  if(previous===undefined)delete process.env.TERN_EMOJI_PACK
  else process.env.TERN_EMOJI_PACK=previous
  rmSync(dir,{recursive:true,force:true})
 }
}

const replayText=(initial:string,ops:any[],id:string)=>{
 let text=initial
 for(const op of ops){
  if(op[1]!==id)continue
  if(op[0]==='text'&&op[2]==='append')text+=op[3]
  else if(op[0]==='text'&&op[2]==='replace')text=op[3]
  else if(op[0]==='splice')text=text.slice(0,op[2])+op[4]+text.slice(op[2]+op[3])
  else if(op[0]==='set'&&op[2]&&'text'in op[2])text=typeof op[2].text==='string'?op[2].text:''
 }
 return text
}
const largeEmojiImage=()=>{
 const junk=Buffer.alloc(8+65_536,0xfb)
 junk.write('JUNK')
 junk.writeUInt32LE(junk.length-8,4)
 const image=Buffer.concat([pixelWebp,junk])
 image.writeUInt32LE(image.length-8,4)
 return image
}

test('ACP pages render as ordered sibling segments after streaming and preserve original handoff text',()=>withEmojiProxy((p,emoji)=>{
 const src='<iframe src="https://example.org/demo" title="Compare" height="800"></iframe>'
 const raw=`:gigachad:\n${src}\nAfter`
 const reply={id:'reply',k:'col',p:{role:'omp.assistant'},c:[{id:'body',k:'md',p:{text:raw,stream:true}}]}
 const first=acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col',c:[reply]}]])
 expect(JSON.stringify(first)).not.toContain('"k":"web"')
 const ui=wireTree()
 ui.apply(first)
 expect(ui.children('reply')).toEqual(['orch.page.body.md.0','orch.page.body.md.1','orch.page.body.md.2','body'])
 expect(ui.props('body')?.hidden).toBe(true)
 expect(ui.children('reply')!.every(id=>ui.props(id)?.stream===true)).toBe(true)
 expect(ui.props('orch.page.body.md.1')).toMatchObject({text:'[Compare](<https://example.org/demo>)'})
 const settled=acpOps(p,2,[['set','body',{stream:null}]])
 ui.apply(settled)
 expect(ui.children('reply')).toEqual(['orch.page.body.md.0','orch.page.body.web.1','orch.page.body.md.2','body'])
 expect(ui.props('orch.page.body.md.0')).toMatchObject({text:emoji+'\n'})
 expect(ui.props('orch.page.body.web.1')).toEqual({url:'https://example.org/demo',title:'Compare',h:800})
 expect(ui.props('orch.page.body.md.2')).toMatchObject({text:'\nAfter'})
 expect(ui.props('body')?.hidden).toBe(true)
 expect(p.captureTranscript()[0].text).toBe(raw)
 const edited=acpOps(p,3,[['text','body','append','!']])
 expect(edited).toContainEqual(['text','orch.page.body.md.2','append','!'])
 ui.apply(edited)
 expect(ui.props('orch.page.body.md.2')?.text).toBe('\nAfter!')
 const removed=acpOps(p,4,[['splice','body',raw.indexOf(src),src.length,'removed']])
 expect(removed).toContainEqual(['set','body',{hidden:false}])
 ui.apply(removed)
 expect(ui.children('reply')).toEqual(['body'])
 expect(ui.props('body')?.hidden).toBe(false)
 expect(p.captureTranscript()[0].text).toBe(raw.replace(src,'removed')+'!')
}))

test('workspace HTML previews resolve local files anywhere and respect code fences, sender and host capabilities',()=>{
 const dir=mkdtempSync(join(tmpdir(),'tern-pages-'))
 try{
  const root=join(dir,'work'),file=join(root,'my page.html'),outside=join(dir,'outside.htm')
  mkdirSync(root)
  writeFileSync(file,'<title>Local</title>')
  writeFileSync(outside,'<title>Outside</title>')
  const realFile=realpathSync(file),realOutside=realpathSync(outside)
  const local=`<iframe title='Local' src='my page.html'></iframe>`
  const parent=`<iframe title='Parent' src='../outside.htm?x=1#top'></iframe>`
  const remote='<iframe src="http://localhost:8080/" height="42"></iframe>'
  const text=['```html',remote,'```','~~~~',remote,'~~~','~~~~','    '+remote,
   '`'+remote+'`','<iframe src="javascript:alert(1)"></iframe>',
   '<iframe src="https://user:pass@example.org"></iframe>',local,parent,remote].join('\n')
  const mount=[['add','main','acp',null,{id:'main',k:'col',c:[
   {id:'user',k:'col',p:{role:'omp.user'},c:[resultNode('prompt',remote)]},
   {id:'reply',k:'col',p:{role:'omp.assistant'},c:[
    {id:'tool',k:'tool',c:[resultNode('output',remote)]},resultNode('answer',text),
   ]},
  ]}]]
  const {p}=setup([])
  p.currentCwd=root
  const ui=wireTree()
  ui.apply(acpOps(p,1,mount))
  expect(ui.children('reply')?.at(-1)).toBe('answer')
  expect(ui.props('answer')?.hidden).toBe(true)
  expect(ui.children('reply')!.map(id=>ui.props(id)).filter(props=>props?.url!==undefined).map(props=>({
   url:props!.url,title:props!.title,w:props!.w,h:props!.h,
  }))).toEqual([
   {url:pathToFileURL(realFile).href,title:'Local',w:undefined,h:undefined},
   {url:pathToFileURL(realOutside).href+'?x=1#top',title:'Parent',w:undefined,h:undefined},
   {url:'http://localhost:8080/',title:undefined,w:undefined,h:42},
  ])
  ui.apply(acpOps(p,2,[['move','answer','user',null]]))
  expect(ui.children('reply')).toEqual(['tool'])
  expect(ui.props('answer')?.hidden).toBe(false)
  const absolute=setup([]).p
  const absoluteOnly=[['add','main','acp',null,{id:'main',k:'col',c:[
   {id:'reply',k:'col',p:{role:'omp.assistant'},c:[resultNode('answer',`<iframe src="${file}"></iframe>`)]},
  ]}]]
  const absoluteUi=wireTree()
  absoluteUi.apply(acpOps(absolute,1,absoluteOnly))
  expect(absoluteUi.children('reply')!.map(id=>absoluteUi.props(id)).filter(props=>props?.url!==undefined).map(props=>({
   url:props!.url,title:props!.title,w:props!.w,h:props!.h,
  }))).toEqual([{url:pathToFileURL(realFile).href,title:undefined,w:undefined,h:undefined}])
  const limited=setup([]).p
  limited.input(Buffer.from(apc('r',{r:'hello',kinds:['md','col']})))
  const fallback=JSON.stringify(acpOps(limited,1,mount))
  expect(fallback).toContain('[Open preview](<http://localhost:8080/>)')
  expect(fallback).not.toContain('"k":"web"')
 }finally{rmSync(dir,{recursive:true,force:true})}
})

test('ACP iframe segments stay ordered through anchors, moves, hiding and cleanup',()=>{
 const {p}=setup([])
 const ui=wireTree()
 const src='<iframe src="https://example.org/demo" title="Compare"></iframe>'
 const raw='Before\n'+src+'\nAfter'
 const reply={id:'reply',k:'col',p:{role:'omp.assistant'},c:[resultNode('body',raw),resultNode('tail','tail')]}
 ui.apply(acpOps(p,1,[['add','reply','main',null,reply]]))
 expect(ui.children('reply')).toEqual(['orch.page.body.md.0','orch.page.body.web.1','orch.page.body.md.2','body','tail'])
 expect(ui.props('body')?.hidden).toBe(true)
 expect(ui.props('orch.page.body.md.0')).toMatchObject({text:'Before\n'})
 expect(ui.props('orch.page.body.md.2')).toMatchObject({text:'\nAfter'})
 const anchored=acpOps(p,2,[['add','first','reply','body',resultNode('first','First')]])
 expect(anchored).toContainEqual(['add','first','reply','orch.page.body.md.0',expect.anything()])
 ui.apply(anchored)
 expect(ui.children('reply')).toEqual(['first','orch.page.body.md.0','orch.page.body.web.1','orch.page.body.md.2','body','tail'])
 ui.apply(acpOps(p,3,[['add','other','main',null,{id:'other',k:'col',p:{role:'omp.assistant'},c:[]}]]))
 const moved=acpOps(p,4,[['move','body','other',null]])
 expect(moved).toContainEqual(['move','orch.page.body.md.0','other','orch.page.body.web.1'])
 ui.apply(moved)
 expect(ui.children('other')).toEqual(['orch.page.body.md.0','orch.page.body.web.1','orch.page.body.md.2','body'])
 const hidden=acpOps(p,5,[['set','body',{hidden:true}]])
 expect(hidden).toContainEqual(['del','orch.page.body.md.0'])
 ui.apply(hidden)
 expect(ui.children('other')).toEqual(['body'])
 expect(ui.props('body')?.hidden).toBe(true)
 const shown=acpOps(p,6,[['set','body',{hidden:false}]])
 expect(shown).toContainEqual(['set','body',{hidden:true}])
 ui.apply(shown)
 expect(ui.children('other')).toEqual(['orch.page.body.md.0','orch.page.body.web.1','orch.page.body.md.2','body'])
 expect(ui.props('body')?.hidden).toBe(true)
 const streaming=acpOps(p,7,[['set','body',{stream:true}]])
 expect(JSON.stringify(streaming)).not.toContain('"k":"web"')
 ui.apply(streaming)
 expect(ui.children('other')).toEqual(['orch.page.body.md.0','orch.page.body.md.1','orch.page.body.md.2','body'])
 expect(ui.props('orch.page.body.md.1')).toMatchObject({text:'[Compare](<https://example.org/demo>)',stream:true})
 ui.apply(acpOps(p,8,[['set','body',{stream:null}]]))
 expect(ui.children('other')).toEqual(['orch.page.body.md.0','orch.page.body.web.1','orch.page.body.md.2','body'])
 const gone=acpOps(p,9,[['del','body']])
 expect(gone).toEqual(expect.arrayContaining([['del','orch.page.body.md.0'],['del','orch.page.body.web.1'],['del','orch.page.body.md.2']]))
 ui.apply(gone)
 expect(ui.children('other')).toEqual([])
 expect(ui.nodes.has('orch.page.body.web.1')).toBe(false)
})

test('late hello without web downgrades settled pages to safe links and re-enables them',()=>{
 const {p,injected}=setup([])
 const ui=wireTree()
 const src='<iframe src="https://example.org/demo" title="Compare"></iframe>'
 const reply={id:'reply',k:'col',p:{role:'omp.assistant'},c:[resultNode('body','Before\n'+src+'\nAfter')]}
 ui.apply(acpOps(p,1,[['add','reply','main',null,reply]]))
 expect(ui.children('reply')).toEqual(['orch.page.body.md.0','orch.page.body.web.1','orch.page.body.md.2','body'])
 injected.length=0
 p.input(Buffer.from(apc('r',{r:'hello',kinds:['md','col']})))
 const fallbackFrames=injected.splice(0)
 const fallback=fallbackFrames.flatMap(frame=>frameOps(frame))
 expect(fallback).toContainEqual(['del','orch.page.body.web.1'])
 expect(fallback.some(op=>op[0]==='add'&&op[1]==='orch.page.body.md.1'&&op[4].p.text==='[Compare](<https://example.org/demo>)')).toBe(true)
 ui.apply(fallback)
 p.input(oscAck(tspFrameBody(fallbackFrames.at(-1)!).s))
 expect(ui.children('reply')).toEqual(['orch.page.body.md.0','orch.page.body.md.1','orch.page.body.md.2','body'])
 expect(ui.children('reply')!.map(id=>ui.props(id)).some(props=>props?.url!==undefined)).toBe(false)
 injected.length=0
 p.input(Buffer.from(apc('r',{r:'hello',kinds:['md','web','col']})))
 ui.apply(injected.flatMap(frame=>frameOps(frame)))
 expect(ui.children('reply')).toEqual(['orch.page.body.md.0','orch.page.body.web.1','orch.page.body.md.2','body'])
})

test('late hello without web downgrades an open worker page to a safe link and restores it after ACK',async()=>{
 const demoUrl='https://example.org/demo'
 const raw='Before\n<iframe src="https://example.org/demo" title="Compare"></iframe>\nAfter'
 const coordinatorRaw='Coordinator raw transcript remains untouched'
 const worker={...w('w_late','running'),name:'Late',worktreePath:'/work/tree'}
 const base=screenDetail('w_late')
 const detail:WorkerView={...base,worker:{...base.worker,name:worker.name,worktreePath:worker.worktreePath},
  dispatches:[{...base.dispatches[0],status:'done',reported:true,finishedAt:10}],
  transcript:[{id:1,workerId:'w_late',dispatchId:'d',kind:'message',text:raw,createdAt:2}]}
 const settle=async()=>{for(let i=0;i<5;i++)await Promise.resolve()}
 for(const features of [undefined,['inline','tray','dock']]){
  const frames:string[]=[]
  const p=new TspProxy({workers:()=>[worker],workerView:async()=>detail,action(){}},s=>{if(s.startsWith('\x1b_tsp;f;'))frames.push(s)})
  if(features)p.input(Buffer.from(apc('r',{r:'hello',features,credits:2})))
  acpOps(p,1,[composerMount,['add','main','acp',null,{id:'main',k:'col',c:[
   {id:'coord',k:'col',p:{role:'omp.assistant'},c:[resultNode('coord.body',coordinatorRaw)]},
  ]}]])
  frames.length=0
  await p.openWorkerChat(worker.id)
  const chatSurface=tspFrameBody(frames.at(-1)!).sf
  expect(chatSurface==='acp'||chatSurface.startsWith('orch.worker.screen.')).toBe(true)
  const ui=wireTree()
  const applyChat=()=>{
   const applied=frames.filter(frame=>tspFrameBody(frame).sf===chatSurface)
   frames.length=0
   for(const frame of applied)ui.apply(frameOps(frame))
   return applied.map(frame=>tspFrameBody(frame))
  }
  const pages=()=>[...ui.nodes.values()].filter(node=>node.props.url!==undefined)
  const opened=applyChat()
  expect(opened.length).toBeGreaterThan(0)
  expect(pages().map(node=>node.props)).toEqual([expect.objectContaining({url:demoUrl,title:'Compare'})])
  expect(p.captureTranscript().map(turn=>turn.text)).toEqual([coordinatorRaw])
  p.input(oscAck(opened.at(-1)!.s,chatSurface))
  frames.length=0
  p.input(Buffer.from(apc('r',{r:'hello',kinds:['md','col']})))
  await settle()
  const downgraded=applyChat()
  expect(downgraded.length).toBeGreaterThan(0)
  expect(pages()).toEqual([])
  expect([...ui.nodes.values()].map(node=>node.props.text)).toContain('[Compare](<https://example.org/demo>)')
  expect(p.captureTranscript().map(turn=>turn.text)).toEqual([coordinatorRaw])
  expect(detail.transcript[0].text).toBe(raw)
  p.input(oscAck(downgraded.at(-1)!.s,chatSurface))
  frames.length=0
  p.input(Buffer.from(apc('r',{r:'hello',kinds:['md','web','col']})))
  await settle()
  const restored=applyChat()
  expect(restored.length).toBeGreaterThan(0)
  expect(pages().map(node=>node.props)).toEqual([expect.objectContaining({url:demoUrl,title:'Compare'})])
  expect(p.captureTranscript().map(turn=>turn.text)).toEqual([coordinatorRaw])
 }
})

test('assistant prose gets fleet marks for workers and jobs, preserves base marks and updates live',()=>{
 const worker={...w('w_mention','running'),name:'Builder'}
 const job:BackgroundJob={id:'bg_1',sessionId:'s1',kind:'terminal',label:'Tests',startedAt:1,status:'running',output:'',cancellable:true}
 let workers:TrayWorkerSnapshot[]=[worker]
 let jobs:BackgroundJob[]=[job]
 const frames:string[]=[]
 const p=new TspProxy({workers:()=>workers,jobs:()=>jobs,action(){}},s=>{if(s.startsWith('\x1b_tsp;f;'))frames.push(s)})
 const ref=fleetJobs(workers,jobs)[0].ref
 const raw=`agent://w_mention is running while proc://${ref} waits. Native stays.`
 const baseMark={t:'Native',href:'agent://Native',status:'done'}
 const reply={id:'reply',k:'col',p:{role:'omp.assistant'},c:[{id:'body',k:'md',p:{text:raw,marks:[baseMark]}}]}
 const added=acpOps(p,1,[['add','reply','main',null,reply]])
 const bodyNode=added[0][4].c[0]
 expect(bodyNode.p.text).toBe('Builder is running while Tests waits. Native stays.')
 expect(bodyNode.p.marks).toEqual([baseMark,
  {t:'Builder',href:'agent://w_mention',status:'running'},
  {t:'Tests',href:'job://'+ref,status:'running'},
 ])
 expect(p.captureTranscript()[0].text).toBe(raw)
 worker.status='done'
 job.status='failed'
 frames.length=0
 p.workersUpdated()
 const live=frames.flatMap(frame=>frameOps(frame))
 const marksUpdate=live.find(op=>op[0]==='set'&&op[1]==='body')!
 expect(marksUpdate[2].marks).toEqual([baseMark,
  {t:'Builder',href:'agent://w_mention',status:'done'},
  {t:'Tests',href:'job://'+ref,status:'failed'},
 ])
 workers=[];jobs=[]
 frames.length=0
 p.workersUpdated()
 const cleared=frames.flatMap(frame=>frameOps(frame))
 expect(cleared).toContainEqual(['set','body',{marks:[baseMark]}])
 expect(cleared).toContainEqual(['text','body','replace',raw])
})

test('assistant page segments and streaming keep fleet marks on prose segments',()=>{
 const worker={...w('w_seg','running'),name:'Builder'}
 const p=new TspProxy({workers:()=>[worker],action(){}},()=>{})
 const src='<iframe src="https://example.org/demo" title="Demo"></iframe>'
 const raw=`agent://w_seg\n${src}\nAfter`
 const reply={id:'reply',k:'col',p:{role:'omp.assistant'},c:[{id:'body',k:'md',p:{text:raw,stream:true}}]}
 const ui=wireTree()
 ui.apply(acpOps(p,1,[['add','reply','main',null,reply]]))
 expect(ui.children('reply')).toEqual(['orch.page.body.md.0','orch.page.body.md.1','orch.page.body.md.2','body'])
 const mark={t:'Builder',href:'agent://w_seg',status:'running'}
 expect(ui.props('orch.page.body.md.0')?.marks).toEqual([mark])
 expect(ui.props('orch.page.body.md.1')?.marks).toBeUndefined()
 expect(ui.props('orch.page.body.md.2')?.marks).toBeUndefined()
 expect(ui.props('body')?.hidden).toBe(true)
 ui.apply(acpOps(p,2,[['set','body',{stream:null}]]))
 expect(ui.children('reply')).toEqual(['orch.page.body.md.0','orch.page.body.web.1','orch.page.body.md.2','body'])
 expect(ui.props('orch.page.body.web.1')?.marks).toBeUndefined()
 expect(ui.props('orch.page.body.md.0')?.marks).toEqual([mark])
 expect(ui.props('orch.page.body.md.2')?.marks).toBeUndefined()
 const open=spyOn(p,'openWorkerChat').mockImplementation(()=>undefined)
 expect(p.input(oscEvent({ev:'action',id:'orch.page.body.md.0',act:'fleet.thread',value:'w_seg'})).length).toBe(0)
 expect(open).toHaveBeenCalledWith('w_seg')
})

test('native omp prose marks are preserved without double-converting fleet mentions',()=>{
 const worker={...w('w_omp','running'),name:'Builder'}
 const p=new TspProxy({workers:()=>[worker],action(){}},()=>{})
 ompOpen(p)
 const raw='Builder is working'
 const native={t:'Builder',href:'agent://native-builder',status:'done'}
 const reply={id:'reply',k:'col',p:{chatPart:'reply'},c:[{id:'body',k:'md',p:{text:raw,marks:[native]}}]}
 const ops=ompOps(p,1,[...ompMount,['add','reply','main',null,reply]])
 const shown=ops.find(op=>op[1]==='reply')![4]
 expect(shown.c[0].p.text).toBe(raw)
 expect(shown.c[0].p.marks).toEqual([native])
})

test('fleet.thread clicks open local workers and jobs, block stale cross-targets and preserve native',()=>{
 const worker={...w('w_click','running'),name:'Builder'}
 const job:BackgroundJob={id:'bg_click',sessionId:'s1',kind:'terminal',label:'Tests',startedAt:1,status:'running',output:'',cancellable:true}
 let workers:TrayWorkerSnapshot[]=[worker]
 let jobs:BackgroundJob[]=[job]
 const frames:string[]=[]
 const p=new TspProxy({workers:()=>workers,jobs:()=>jobs,action(){}},s=>{if(s.startsWith('\x1b_tsp;f;'))frames.push(s)})
 const ref=fleetJobs(workers,jobs)[0].ref
 const raw=`- agent://w_click (\`Builder\`) and proc://${ref}`
 const reply={id:'reply',k:'col',p:{role:'omp.assistant'},c:[resultNode('body',raw)]}
 const ui=wireTree()
 ui.apply(acpOps(p,1,[['add','reply','main',null,reply]]))
 expect(ui.props('body')?.text).toBe('- @Builder (`Builder`) and Tests')
 expect(ui.props('body')?.marks).toEqual([
  {t:'@Builder',href:'agent://w_click',status:'running'},
  {t:'Tests',href:`job://${ref}`,status:'running'},
 ])
 const open=spyOn(p,'openWorkerChat').mockImplementation(()=>undefined)
 expect(p.input(oscEvent({ev:'action',id:'body',act:'fleet.thread',value:'w_click'})).length).toBe(0)
 expect(open).toHaveBeenCalledWith('w_click')
 open.mockClear()
 frames.length=0
 expect(p.input(oscEvent({ev:'action',id:'body',act:'fleet.thread='+ref})).length).toBe(0)
 expect(open).not.toHaveBeenCalled()
 expect(frames.flatMap(frame=>frameOps(frame))).toContainEqual(expect.arrayContaining(['add','orch.overlay.jobs','layer']))
 workers=[];jobs=[{...job,id:'w_click'}]
 frames.length=0
 expect(p.input(oscEvent({ev:'action',id:'body',act:'fleet.thread',value:'w_click'})).length).toBe(0)
 expect(open).not.toHaveBeenCalled()
 expect(frames).toEqual([])
 const omp=new TspProxy({workers:()=>[worker],jobs:()=>[],action(){}},()=>{})
 ompOpen(omp)
 const click=ompEvent({ev:'action',id:'native.body',act:'fleet.thread',value:'NativeAgent'})
 expect(omp.input(click)).toEqual(click)
})

test('fleet marks author only current targets for each visible segment and replacement',()=>{
 const workerA={...w('w_auth_a','running'),name:'Alpha'}
 const workerB={...w('w_auth_b','running'),name:'Beta'}
 const job:BackgroundJob={id:'bg_auth',sessionId:'s1',kind:'terminal',label:'Tests',startedAt:1,status:'running',output:'',cancellable:true}
 const workers=[workerA,workerB]
 const jobs=[job]
 const frames:string[]=[]
 const p=new TspProxy({workers:()=>workers,jobs:()=>jobs,action(){}},s=>{if(s.startsWith('\x1b_tsp;f;'))frames.push(s)})
 const ref=fleetJobs(workers,jobs)[0].ref
 const src='<iframe src="https://example.org/demo" title="Demo"></iframe>'
 const raw=`agent://w_auth_a\n${src}\nproc://${ref}`
 const reply={id:'reply',k:'col',p:{role:'omp.assistant'},c:[resultNode('body',raw)]}
 const ui=wireTree()
 ui.apply(acpOps(p,1,[['add','reply','main',null,reply]]))
 expect(ui.children('reply')).toEqual(['orch.page.body.md.0','orch.page.body.web.1','orch.page.body.md.2','body'])
 expect(ui.props('orch.page.body.md.0')?.marks).toEqual([{t:'Alpha',href:'agent://w_auth_a',status:'running'}])
 expect(ui.props('orch.page.body.md.1')?.marks).toBeUndefined()
 expect(ui.props('orch.page.body.md.2')?.marks).toEqual([{t:'Tests',href:'job://'+ref,status:'running'}])
 const open=spyOn(p,'openWorkerChat').mockImplementation(()=>undefined)
 expect(p.input(oscEvent({ev:'action',id:'orch.page.body.md.0',act:'fleet.thread',value:'w_auth_a'})).length).toBe(0)
 expect(open).toHaveBeenCalledWith('w_auth_a')
 open.mockClear()
 frames.length=0
 expect(p.input(oscEvent({ev:'action',id:'orch.page.body.md.0',act:'fleet.thread',value:ref})).length).toBe(0)
 expect(frames.flatMap(frame=>frameOps(frame)).some(op=>op[0]==='add'&&op[1]==='orch.overlay.jobs')).toBe(false)
 expect(p.input(oscEvent({ev:'action',id:'orch.page.body.md.2',act:'fleet.thread',value:'w_auth_a'})).length).toBe(0)
 expect(open).not.toHaveBeenCalled()
 frames.length=0
 expect(p.input(oscEvent({ev:'action',id:'orch.page.body.md.2',act:'fleet.thread',value:ref})).length).toBe(0)
 expect(frames.flatMap(frame=>frameOps(frame))).toContainEqual(expect.arrayContaining(['add','orch.overlay.jobs','layer']))
 acpOps(p,2,[['text','body','replace','agent://w_auth_b']])
 open.mockClear()
 frames.length=0
 expect(p.input(oscEvent({ev:'action',id:'body',act:'fleet.thread',value:'w_auth_a'})).length).toBe(0)
 expect(open).not.toHaveBeenCalled()
 expect(frames.flatMap(frame=>frameOps(frame)).some(op=>op[0]==='add'&&op[1]==='orch.overlay.jobs')).toBe(false)
 expect(p.input(oscEvent({ev:'action',id:'body',act:'fleet.thread',value:'w_auth_b'})).length).toBe(0)
 expect(open).toHaveBeenCalledWith('w_auth_b')
})

test('fleet.thread rejects unmarked nodes, non-canonical job ids and recycled worker or job ids',()=>{
 const worker={...w('w_recycled','running'),name:'Builder'}
 const job:BackgroundJob={id:'bg_recycled',sessionId:'s1',kind:'terminal',label:'Tests',startedAt:1,status:'running',output:'',cancellable:true}
 let workers=[worker]
 let jobs=[job]
 const frames:string[]=[]
 const p=new TspProxy({workers:()=>workers,jobs:()=>jobs,action(){}},s=>{if(s.startsWith('\x1b_tsp;f;'))frames.push(s)})
 const ref=fleetJobs(workers,jobs)[0].ref
 const reply={id:'reply',k:'col',p:{role:'omp.assistant'},c:[
  resultNode('plain','Nothing to open'),
  resultNode('body',`agent://w_recycled proc://${ref}`),
 ]}
 acpOps(p,1,[['add','reply','main',null,reply]])
 const open=spyOn(p,'openWorkerChat').mockImplementation(()=>undefined)
 expect(p.input(oscEvent({ev:'action',id:'plain',act:'fleet.thread',value:'w_recycled'})).length).toBe(0)
 expect(open).not.toHaveBeenCalled()
 frames.length=0
 expect(p.input(oscEvent({ev:'action',id:'body',act:'fleet.thread',value:job.id})).length).toBe(0)
 expect(frames).toEqual([])
 workers=[]
 jobs=[{...job,id:'w_recycled'}]
 expect(p.input(oscEvent({ev:'action',id:'body',act:'fleet.thread',value:'w_recycled'})).length).toBe(0)
 expect(open).not.toHaveBeenCalled()
 expect(frames).toEqual([])
 workers=[{...w('bg_recycled','running'),name:'Worker'}]
 jobs=[job]
 expect(p.input(oscEvent({ev:'action',id:'body',act:'fleet.thread',value:'bg_recycled'})).length).toBe(0)
 expect(open).not.toHaveBeenCalled()
 expect(frames).toEqual([])
 workers=[worker]
 jobs=[job]
 frames.length=0
 expect(p.input(oscEvent({ev:'action',id:'body',act:'fleet.thread',value:ref})).length).toBe(0)
 expect(frames.flatMap(frame=>frameOps(frame))).toContainEqual(expect.arrayContaining(['add','orch.overlay.jobs','layer']))
})

test('native omp prose keeps raw mentions and iframe text, preserves marks and forwards fleet.thread',()=>{
 const worker={...w('w_omp_uri','running'),name:'Builder'}
 const p=new TspProxy({workers:()=>[worker],action(){}},()=>{})
 ompOpen(p)
 const raw='agent://w_omp_uri\n<iframe src="https://example.org/demo" title="Demo"></iframe>'
 const native={t:'Builder',href:'agent://native-builder',status:'done'}
 const reply={id:'reply',k:'col',p:{chatPart:'reply'},c:[{id:'body',k:'md',p:{text:raw,marks:[native]}}]}
 const ops=ompOps(p,1,[...ompMount,['add','reply','main',null,reply]])
 const shown=ops.find(op=>op[1]==='reply')![4]
 expect(shown.c[0].p.text).toBe(raw)
 expect(shown.c[0].p.marks).toEqual([native])
 expect(JSON.stringify(ops)).not.toContain('"k":"web"')
 const click=ompEvent({ev:'action',id:'body',act:'fleet.thread',value:'w_omp_uri'})
 expect(p.input(click)).toEqual(click)
})

test('fleet marks refresh only URI candidates, resolve unknown targets later and clear deleted nodes',()=>{
 let workers:TrayWorkerSnapshot[]=[]
 let jobs:BackgroundJob[]=[]
 const frames:string[]=[]
 const p=new TspProxy({workers:()=>workers,jobs:()=>jobs,action(){}},s=>{if(s.startsWith('\x1b_tsp;f;'))frames.push(s)})
 const job:BackgroundJob={id:'bg_late',sessionId:'s1',kind:'terminal',label:'Tests',startedAt:1,status:'running',output:'',cancellable:true}
 const ref=fleetJobs([], [job])[0].ref
 const reply={id:'reply',k:'col',p:{role:'omp.assistant'},c:[
  resultNode('plain','Plain text'),
  resultNode('body','agent://w_late'),
  resultNode('jobbody',`proc://${ref}`),
 ]}
 acpOps(p,1,[['add','reply','main',null,reply]])
 workers=[{...w('w_late','running'),name:'Late'}]
 jobs=[job]
 frames.length=0
 p.workersUpdated()
 const ops=frames.flatMap(frame=>frameOps(frame))
 expect(ops).toContainEqual(['text','body','replace','Late'])
 expect(ops).toContainEqual(['set','body',{marks:[{t:'Late',href:'agent://w_late',status:'running'}]}])
 expect(ops).toContainEqual(['text','jobbody','replace','Tests'])
 expect(ops).toContainEqual(['set','jobbody',{marks:[{t:'Tests',href:'job://'+ref,status:'running'}]}])
 expect(ops.some(op=>op[1]==='plain')).toBe(false)
 acpOps(p,2,[['del','body'],['del','jobbody']])
 workers=[{...workers[0],status:'done'}]
 jobs=[]
 frames.length=0
 p.workersUpdated()
 const after=frames.flatMap(frame=>frameOps(frame))
 expect(after.some(op=>op[1]==='body'||op[1]==='jobbody'||op[1]==='plain')).toBe(false)
})

test('worker chat decoration expands emoji and pages in inline and screen chats with the worker worktreePath',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'tern-worker-visual-'))
 const previous=process.env.TERN_EMOJI_PACK
 try{
  writeFileSync(join(dir,'gigachad.webp'),pixelWebp)
  process.env.TERN_EMOJI_PACK=dir
  const tag=markdownEmoji(pixelWebp,'webp')
  const src='<iframe src="https://example.org/demo" title="Demo"></iframe>'
  const raw=`:gigachad:\n${src}\nAfter`
  const worker={...w('w_visual','running'),name:'Visual',worktreePath:'/work/tree'}
  const base=screenDetail('w_visual')
  const detail:WorkerView={...base,worker:{...base.worker,name:worker.name,worktreePath:worker.worktreePath},
   dispatches:[{...base.dispatches[0],status:'done',reported:true,finishedAt:10}],
   transcript:[{id:1,workerId:'w_visual',dispatchId:'d',kind:'message',text:raw,createdAt:2}]}
  const collect=(nodes:any[]):any[]=>nodes.flatMap(node=>[node,...collect(node.c??[])])
  const run=async(features?:string[])=>{
   const frames:string[]=[]
   const p=withTemplate(dir,()=>new TspProxy({workers:()=>[worker],workerView:async()=>detail,action(){}},s=>{if(s.startsWith('\x1b_tsp;f;'))frames.push(s)}))
   if(features)p.input(Buffer.from(apc('r',{r:'hello',features,credits:10})))
   acpOps(p,1,[composerMount,['add','main','acp',null,{id:'main',k:'col'}]])
   frames.length=0
   await p.openWorkerChat('w_visual')
   return frames.flatMap(frame=>frameOps(frame))
  }
  for(const features of [undefined,['inline','tray','dock']]){
   const ops=await run(features)
   const nodes=collect(ops.filter(op=>op[0]==='add'&&op[4]).map(op=>op[4]))
   expect(nodes.find(node=>node.k==='web')?.p).toEqual({url:'https://example.org/demo',title:'Demo'})
   expect(nodes.some(node=>node.k==='md'&&typeof node.p?.text==='string'&&node.p.text.includes(tag)&&node.p.cwd==='/work/tree')).toBe(true)
  }
 }finally{
  if(previous===undefined)delete process.env.TERN_EMOJI_PACK
  else process.env.TERN_EMOJI_PACK=previous
  rmSync(dir,{recursive:true,force:true})
 }
})

test('assistant Markdown streams and splices use raw UTF-16 offsets and keep handoffs raw',()=>withEmojiProxy((p,tag)=>{
 const reply={id:'reply',k:'col',p:{role:'omp.assistant'},c:[resultNode('body','💡 ')]}
 acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col',c:[reply]}]])
 const partial=['text','body','append',':giga']
 expect(acpOps(p,2,[partial])).toEqual([partial])
 const completed=acpOps(p,3,[['text','body','append','chad:']])
 expect(replayText('💡 :giga',completed,'body')).toBe('💡 '+tag)
 const raw='💡 :gigachad:'
 const edited=acpOps(p,4,[['text','body','append',' ok'],['splice','body',raw.length+1,2,'done']])
 expect(edited).toContainEqual(['text','body','append',' ok'])
 expect(replayText('💡 '+tag,edited,'body')).toBe('💡 '+tag+' done')
 expect(p.captureTranscript()).toMatchObject([{role:'assistant',text:raw+' done'}])
 const fixed=acpOps(p,5,[['splice','body',3,10,'fixed']])
 expect(replayText('💡 '+tag+' done',fixed,'body')).toBe('💡 fixed done')
 const set=acpOps(p,6,[['set','body',{text:':gigachad:',stream:true}]])
 expect(replayText('💡 fixed done',set,'body')).toBe(tag)
 const broken=acpOps(p,7,[['text','body','append','x']])
 expect(replayText(tag,broken,'body')).toBe(':gigachad:x')
 const restored=acpOps(p,8,[['text','body','replace',raw]])
 expect(replayText(':gigachad:x',restored,'body')).toBe('💡 '+tag)
 expect(p.captureTranscript()[0].text).toBe(raw)
}))

test('large assistant emoji preserve base64 padding across TSP chunks without exposing local paths or changing handoffs',()=>{
 const junk=Buffer.alloc(8+65_536,0xfb)
 junk.write('JUNK')
 junk.writeUInt32LE(junk.length-8,4)
 const image=Buffer.concat([pixelWebp,junk])
 image.writeUInt32LE(image.length-8,4)
 withEmojiProxy((p,tag)=>{
  const raw='ok :gigachad:'
  const node={id:'body',k:'md',p:{role:'omp.assistant',text:raw}}
  const frames=Buffer.from(p.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[['add','body','main',null,node]]})))).toString()
  const chunks=frames.split('\x1b\\').filter(Boolean)
  expect(chunks.length).toBeGreaterThan(1)
  expect(chunks.every(chunk=>Buffer.byteLength(chunk)+2<=65_536)).toBe(true)
  expect(frames).not.toContain('tern-proxy-emoji-')
  const shown=tspFrameBody(frames).ops[0][4].p.text
  expect(shown).toContain('==%22')
  expect(shown).toBe('ok '+tag)
  expect(p.captureTranscript()).toMatchObject([{role:'assistant',text:raw}])
 },image)
})

test('large emoji suffix appends forward without resending the expanded tag',()=>{
 withEmojiProxy((p,tag)=>{
  const raw='ok :gigachad:'
  const node={id:'body',k:'md',p:{role:'omp.assistant',text:raw}}
  const frames=Buffer.from(p.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[['add','body','main',null,node]]})))).toString()
  expect(tspFrameBody(frames).ops[0][4].p.text).toBe('ok '+tag)
  const first=['text','body','append','!']
  const second=['text','body','append','?']
  expect(acpOps(p,2,[first,second])).toEqual([first,second])
  expect(p.captureTranscript()[0].text).toBe(raw+'!?')
 },largeEmojiImage())
})

test('removing the last emoji restores raw text once and resumes incremental edits',()=>withEmojiProxy((p,tag)=>{
 const raw=':gigachad:'
 const node={...resultNode('body',raw),p:{role:'omp.assistant',text:raw}}
 const added=acpOps(p,1,[['add','body','main',null,node]])
 expect(added[0][4].p.text).toBe(tag)
 const append=['text','body','append','!']
 const restore=['text','body','replace',raw]
 const ops=acpOps(p,2,[
  ['set','body',{text:'',stream:true}],append,restore,
  ['text','body','replace','done'],append,restore,
  ['splice','body',0,raw.length,''],append,
 ])
 expect(replayText(tag,ops,'body')).toBe('!')
 expect(ops.filter(op=>op[0]==='text'&&op[2]==='append'&&op[3]==='!')).toHaveLength(3)
 expect(p.captureTranscript()[0].text).toBe('!')
}))

test('splices near surrogate pairs emit minimal displayed UTF-16 deltas',()=>{
 withEmojiProxy((p,tag)=>{
  const raw='💡 :gigachad: tail'
  const node={id:'body',k:'md',p:{role:'omp.assistant',text:raw}}
  const frames=Buffer.from(p.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[['add','body','main',null,node]]})))).toString()
  expect(tspFrameBody(frames).ops[0][4].p.text).toBe('💡 '+tag+' tail')
  const near=acpOps(p,2,[['splice','body',2,1,'-']])
  expect(JSON.stringify(near).length).toBeLessThan(tag.length)
  expect(replayText('💡 '+tag+' tail',near,'body')).toBe('💡-'+tag+' tail')
  const removed=acpOps(p,3,[['splice','body',3,10,'']])
  expect(replayText('💡-'+tag+' tail',removed,'body')).toBe('💡- tail')
  expect(p.captureTranscript()[0].text).toBe('💡- tail')
 },largeEmojiImage())
})

test('set text null clears assistant Markdown so appends and restores replay from empty',()=>withEmojiProxy((p,tag)=>{
 const raw=':gigachad:'
 const node={...resultNode('body',raw),p:{role:'omp.assistant',text:raw}}
 const added=acpOps(p,1,[['add','body','main',null,node]])
 expect(added[0][4].p.text).toBe(tag)
 const cleared=acpOps(p,2,[['set','body',{text:null}]])
 expect(replayText(tag,cleared,'body')).toBe('')
 const append=['text','body','append','x']
 expect(acpOps(p,3,[append])).toEqual([append])
 const restore=['text','body','replace',raw]
 const restored=acpOps(p,4,[restore])
 expect(replayText('x',restored,'body')).toBe(tag)
 expect(acpOps(p,5,[['text','body','append','!']])).toEqual([['text','body','append','!']])
 expect(p.captureTranscript()[0].text).toBe(raw+'!')
}))

test('assistant tool cards keep raw Markdown through edits, moves and title transitions',()=>withEmojiProxy((p,tag)=>{
 const raw=':gigachad:'
 const reply={id:'reply',k:'col',p:{role:'omp.assistant'},c:[
  {id:'call',k:'card',p:{title:'call_mcp_tool'},c:[resultNode('result',raw)]},
  {id:'candidate',k:'card',p:{title:'Read'},c:[resultNode('output',raw)]},
  {id:'group',k:'col',c:[resultNode('prose',raw)]},
 ]}
 const added=acpOps(p,1,[['add','reply','main',null,reply]])
 expect(added[0][4].c.map((child:any)=>child.c[0].p.text)).toEqual([raw,raw,tag])
 const edits=[['text','result','append',' ok'],['set','output',{text:raw+' '+raw}]]
 expect(acpOps(p,2,edits)).toEqual(edits)
 expect(acpOps(p,3,[['move','result','reply',null]])).toContainEqual(['text','result','replace',tag+' ok'])
 expect(acpOps(p,4,[['move','result','candidate',null]])).toContainEqual(['text','result','replace',raw+' ok'])
 expect(acpOps(p,5,[['set','group',{title:'call_mcp_tool'}]])).toContainEqual(['text','prose','replace',raw])
 expect(acpOps(p,6,[['set','group',{title:null}]])).toContainEqual(['text','prose','replace',tag])
 acpOps(p,7,[
  ['add','prompt','main',null,{id:'prompt',k:'col',p:{chatPart:'prompt'},c:[{id:'movedRead',k:'card',p:{title:'Read'},c:[resultNode('movedOut',raw)]}]}],
  ['move','movedRead','reply',null],
 ])
 expect(acpOps(p,8,[['text','movedOut','append','!']])).toEqual([['text','movedOut','append','!']])
}))

test('native emoji display leaves prompts, thoughts, news and tool subtrees alone',()=>withEmojiProxy((p,tag)=>{
 ompOpen(p)
 const raw='ok :gigachad:'
 const reply={id:'reply',k:'col',p:{chatPart:'reply'},c:[
  resultNode('body',raw),
  {id:'tool',k:'tool',p:{title:'Read'},c:[{id:'output',k:'col',c:[resultNode('result',raw)]}]},
  {id:'thought',k:'col',p:{role:'omp.thinking'},c:[resultNode('reason',raw)]},
  {id:'news',k:'col',p:{role:'omp.changelog'},c:[resultNode('story',raw)]},
  {id:'plain',k:'text',p:{text:raw}},
 ]}
 const added=ompOps(p,1,[...ompMount,userPrompt('user',raw),userPrompt('prompt',raw,{chatPart:'prompt'}),['add','reply','main',null,reply]])
 const shown=added.find(op=>op[1]==='reply')![4]
 expect(shown.c[0].p.text).toBe('ok '+tag)
 expect(shown.c.slice(1)).toEqual(reply.c.slice(1))
 expect(JSON.stringify(added).match(/!\[:gigachad:\]\(/g)).toHaveLength(1)
 const changes=['user.text','prompt.text','result','reason','story','plain'].map(id=>['text',id,'append',' '+raw])
 expect(ompOps(p,2,changes)).toEqual(changes)
 expect(p.captureTranscript().at(-1)).toMatchObject({role:'assistant',text:raw+'\n'+raw+' '+raw,tools:[{output:raw+' '+raw}]})
 expect(ompOps(p,3,[['move','body','tool',null]])).toContainEqual(['text','body','replace',raw])
 expect(ompOps(p,4,[['move','body','reply',null]])).toContainEqual(['text','body','replace','ok '+tag])
 expect(ompOps(p,5,[['set','reply',{chatPart:'prompt'}]])).toContainEqual(['text','body','replace',raw])
}))

test('without an emoji pack assistant Markdown operations pass through unchanged',()=>{
 const previous=process.env.TERN_EMOJI_PACK
 try{
  const ops=[
   ['add','body','main',null,{id:'body',k:'md',p:{role:'omp.assistant',text:':gigachad:'}}],
   ['set','body',{text:':giga'}],['text','body','append','chad:'],['splice','body',0,10,'done'],
  ]
  delete process.env.TERN_EMOJI_PACK
  expect(acpOps(setup([]).p,1,ops)).toEqual(ops)
  process.env.TERN_EMOJI_PACK=''
  expect(acpOps(setup([]).p,1,ops)).toEqual(ops)
 }finally{
  if(previous===undefined)delete process.env.TERN_EMOJI_PACK
  else process.env.TERN_EMOJI_PACK=previous
 }
})

test('UTF-16 splices followed by appends update transcripts, receipts, tools and mode pills',()=>{
 const {p}=setup([w(workerId,'done')])
 acpOps(p,1,[
  userPrompt('prompt','💡 check X later'),
  ['add','tool','main',null,delegation('tool',[resultNode('result','worker_id: ?')])],
  ['add','pill','dock',null,{id:'pill',k:'button',p:{role:'omp.composer.mode',spans:[{t:'Read-only'}]}}],
 ])
 const changes=[
  ['splice','prompt.text',9,1,'this'],['text','prompt.text','append','!'],
  ['splice','result',11,1,workerId.slice(0,9)],['text','result','append',workerId.slice(9)],
  ['splice','pill',0,9,'Full'],['text','pill','append',' access'],
 ]
 const ops=acpOps(p,2,changes)
 expect(ops.slice(0,changes.length)).toEqual(changes)
 expect(p.coordinatorMode).toBe('full-access')
 expect(p.captureTranscript().map(turn=>turn.text)).toEqual(['💡 check this later!',''])
 expect(p.captureTranscript()[1].tools?.[0].output).toBe('worker_id: '+workerId)
 expect(ops).toContainEqual(['set','tool',{hidden:true}])
 expect(ops.some(([op,id])=>op==='add'&&id==='orch.agent.wrap.'+workerId)).toBe(true)
 const wake='Worker '+workerId+' done: Finished.'
 expect(acpOps(p,3,[['splice','prompt.text',0,21,wake]])).toContainEqual(['set','prompt',{hidden:true}])
 expect(p.captureTranscript()[0].text).toBe(wake)
})

test('populated welcome and status blocks stay out of the omp handoff transcript',()=>{
 const {p}=setup([])
 ompOpen(p)
 ompOps(p,1,[...ompMount,
  ['add','welcome','main',null,{id:'welcome',k:'col',p:{role:'omp.welcome.block'},c:[resultNode('intro','Welcome to omp')]}],
  ['add','status','main',null,{id:'status',k:'col',p:{role:'omp.status-block',text:'Connected'}}],
  userPrompt('prompt','Hello'),
  ['add','reply','main',null,{id:'reply',k:'md',p:{role:'omp.assistant',text:'Hi'}}],
 ])
 expect(p.captureTranscript().map(({role,text})=>[role,text])).toEqual([['user','Hello'],['assistant','Hi']])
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
test('a matching tool from a previous dispatch cannot supply the current tray outcome',()=>{
 const worker={...w('review','running'),dispatchId:'followup',doing:'Edit parser',events:[
  {workerId:'review',dispatchId:'initial',label:'Edit parser',state:'err' as const,t0:1,t1:2},
 ]}
 const card=trayNode([worker]).c[0]
 const doing=card.c.find((node:any)=>node.p.role==='omp.tray.doing')
 expect(doing.c.map((node:any)=>node.p.role)).toEqual(['omp.tray.call'])
})
test('waiting tray cards keep a single worker name and show Question outside the header',()=>{
 const worker={...w(workerId,'running'),name:'Review'}
 const [card]=trayNode([{...worker,waiting:true}]).c
 const ui=wireTree()
 ui.apply([['add',card.id,'tray',null,card]])
 expect(card.p.waiting).toBe(true)
 expect([...ui.nodes.values()].filter(n=>n.props.role==='omp.tray.name').map(n=>n.props.text)).toEqual(['Review'])
 expect(card.c[0]).toEqual(trayNode([worker]).c[0].c[0])
 expect(ui.children(worker.id+'.doing')?.[0]).toBe(worker.id+'.waiting')
 expect(ui.props(worker.id+'.waiting')?.text).toBe('Question')
})

test('failed waiting cards show Question before the error on the visible failure line',()=>{
 const [card]=trayNode([{...w(workerId,'failed'),name:'Review',waiting:true,error:'Worker exited'}]).c
 const ui=wireTree()
 ui.apply([['add',card.id,'tray',null,card]])
 expect(ui.props(workerId+'.why')).toMatchObject({role:'omp.tray.why',text:'Question · Worker exited'})
 expect(ui.nodes.has(workerId+'.waiting')).toBe(false)
 expect([...ui.nodes.values()].filter(n=>n.props.role==='omp.tray.name').map(n=>n.props.text)).toEqual(['Review'])
})

test('tray cards expose native metadata, tool spans, and failed-worker actions',()=>{
 const running={...w('running','running'),name:'Tern\nIntegration',doing:'Read tsp-proxy.ts',stats:'8% · 2048 tok · $0.12',activityAt:1711111180000}
 const done={...w('w_done','done'),doing:undefined,summary:'Reviewed the code'}
 const failed={...w('failed','failed'),doing:'tern-orchestration: report_done',error:'Worker exited'}
 const [bad,active]=trayNode([running,failed]).c
 const [ok]=trayNode([done]).c
 for(const card of [active,ok]){
  expect(card.c.some((n:any)=>n.p.role==='omp.tray.acts')).toBe(false)
  const meta=card.c.find((n:any)=>n.p.role==='omp.tray.meta')
  expect(meta.c.map((n:any)=>n.p.text)).toEqual(['GPT-5.4 · xhigh',card===active?'8% · 2048 tok · $0.12':'2%'])
 }
 const role=(card:any,name:string)=>card.c.find((n:any)=>n.p.role===`omp.tray.${name}`)
 expect(role(bad,'why').p.text).toBe('Worker exited')
 expect(role(bad,'acts').c[0].p).toMatchObject({text:'Result',actions:{click:'tray.thread=failed'}})
 expect(role(role(bad,'doing'),'call').p.spans).toEqual([{t:'report_done',s:'strong'}])
 expect(role(role(active,'doing'),'call').p).toMatchObject({wrap:'none',spans:[{t:'Read',s:'strong'},{t:' tsp-proxy.ts'}]})
 expect(role(role(ok,'doing'),'call').p.spans).toEqual([{t:'Reviewed the code'}])
 expect(active.p.acted).toBe(running.activityAt)
 expect(active.p.actions.menu).toEqual([
  {id:'agent.steer='+active.p.ref,label:'Steer…',danger:false},
  {id:'tray.stop='+active.p.ref,label:'Stop turn',danger:false},
  {id:'tray.kill='+active.p.ref,label:'Kill',danger:true}
 ])
 expect(active.p.switchModel).toBeUndefined()
 for(const card of [ok,bad,trayNode([running],null,false,0,true).c[0]])expect(card.p.actions).toBeUndefined()
 expect(role(active,'head').c[1].p).toMatchObject({text:'Tern Integration',wrap:'none'})
 expect(role(active,'head').c[2]).toMatchObject({k:'elapsed',p:{role:'omp.tray.time',age:19700}})
 expect(role(ok,'head').c[2].p).toMatchObject({stopped:19700})
 expect(role(active,'head').c[3].c[1]).toEqual({id:'running.gear',k:'icon',p:{name:'gear'}})
})

test('tray outcomes follow the matching call without leaking earlier changes into another tool',()=>{
 const event={workerId:'worker',dispatchId:'d',label:'Edit',target:'app.ts',t0:1,state:'ok' as const,changes:{added:42,removed:12}}
 const worker={...w('worker','running'),doing:'Edit app.ts',events:[event]}
 const outcome=(worker:TrayWorkerSnapshot)=>trayNode([worker]).c[0].c.find((n:any)=>n.p.role==='omp.tray.doing').c.find((n:any)=>n.p.role==='omp.tray.outcome')
 expect(outcome(worker).p.spans.map((s:any)=>s.t.trim())).toEqual(['+42','−12'])
 expect(outcome({...worker,doing:'Edit other.ts'})).toBeUndefined()
 expect(outcome({...worker,events:[{...event,state:'err'}]}).p.spans).toEqual([{t:'failed',s:'error'}])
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
  const live=status==='running'||status==='queued'
  expect(peek.c[0].c.filter((child:any)=>child.k==='button').map((child:any)=>child.p.text)).toEqual(['Open',live?'Stop':'Dismiss','Close'])
 }
})

test('an unlabelled ACP turn can receive a delegate card in a later frame',()=>{
 const {p}=setup([w(workerId,'done')])
 acpOps(p,1,[['add','turn','main',null,{id:'turn',k:'col'}]])
 const tool=delegation('delegate',[resultNode('result',`worker_id="${workerId}"`)],'card')
 const ops=acpOps(p,2,[['add',tool.id,'turn',null,tool]])
 expect(ops.find(op=>op[1]==='orch.agent.wrap.'+workerId)?.slice(2,4)).toEqual(['turn',tool.id])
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
 expect(nativeAgent.p.agent).toBeUndefined()
 expect(nativeAgent).toMatchObject({id:agent,k:'agent',p:{name:trayNode([worker]).c[0].p.ref,status:'running',model:'GPT-5.4',thinking:'thinkingXhigh',
  badges:[{text:'read-only'}],stats:{tools:15,context:0.08,age:19700},tool:{name:'Grep',intent:'shader'},collapsible:true,collapsed:true,hidden:false}})
 expect(nativeAgent.p.stats.tokens).toBe(2048)
 expect(nativeAgent.p.task).toStartWith('Review TSP')
 expect(nativeAgent.p.task.length).toBeLessThanOrEqual(120)
 expect(nativeAgent.c[0].p).toMatchObject({role:'omp.task.assignment',text:worker.task})
 expect(nativeAgent.c[1].c[0].p.actions.click).toBe(`tray.open=${workerId}`)

 const originalUpdates=[['set',tool,{status:'done',hidden:false}],['text',result,'append','\nSuccess'],['settle',tool]]
 expect(acpOps(p,2,originalUpdates)).toEqual([originalUpdates[0],['set',tool,{hidden:true}],...originalUpdates.slice(1)])
 Object.assign(worker,{elapsedMs:41000,doing:'Read tsp-proxy.ts',contextPct:130,toolCount:18})
 p.workersUpdated()
 expect(frameOps(injected.at(-1)!)).toContainEqual(['set',agent,{stats:{tools:18,context:1,tokens:2048,age:19700},tool:{name:'Read',intent:'tsp-proxy.ts'}}])
 Object.assign(worker,{status:'done',elapsedMs:44900,summary:'Reviewed the worker runtime.',contextPct:undefined})
 p.workersUpdated()
 const settled=frameOps(injected.at(-1)!)
 expect(settled).toContainEqual(['set',agent,{status:'done',stats:{tools:18,tokens:2048,took:44900},tool:null}])
 expect(settled).toContainEqual(['set',`${agent}.body`,{text:'Reviewed the worker runtime.',role:null}])
 expect(settled).toContainEqual(['set',`${agent}.av`,{status:'success'}])
 Object.assign(worker,{agent:'claude'});p.workersUpdated()
 expect(frameOps(injected.at(-1)!)).not.toContainEqual(['set',agent,{agent:'claude'}])
 expect(frameOps(injected.at(-1)!)).toContainEqual(['set',`${agent}.av`,{icon:'provider:anthropic',seed:'claude'}])
 const turn='main.turn'
 expect(acpOps(p,3,[['add',turn,'main',null,{id:turn,k:'col'}],['move',tool,turn,null]])).toContainEqual(['move',wrap,turn,tool])
 expect(acpOps(p,4,[['del',tool]])).toEqual([['del',tool],['del',wrap]])
})

test('tray and inline clocks reset at run boundaries but not when usage changes',()=>{
 const worker={...w(workerId,'queued'),startedAt:1000}
 const {p,injected}=setup([worker])
 acpOps(p,1,[['add','delegate','main',null,delegation('delegate',[resultNode('result',`worker_id="${workerId}"`)])],
  ['add','dock.composer','dock',null,{id:'dock.composer'}]])
 const update=(change:Partial<TrayWorkerSnapshot>)=>{
  Object.assign(worker,change)
  p.workersUpdated()
  const ops=frameOps(injected.at(-1)!)
  const stats=ops.find(([op,id])=>op==='set'&&id==='orch.agent.'+workerId)?.[2].stats
  const time=ops.find(([op,id])=>op==='set'&&id===workerId+'.time')?.[2]
  return {stats,time}
 }
 const running=update({status:'running',startedAt:21000,elapsedMs:300})
 expect(running.stats.age).toBe(300)
 expect(running.time.startedAt).toBe(21000)
 expect(running.time.age).toBeGreaterThanOrEqual(300)
 const usage=update({elapsedMs:5000,contextPct:25,tokens:8000,cost:0.15})
 expect(usage.stats).toMatchObject({age:300,context:0.25,tokens:8000,cost:0.15})
 expect(usage.time).toBeUndefined()
 const next=update({startedAt:30000,elapsedMs:120})
 expect(next.stats.age).toBe(120)
 expect(next.time.startedAt).toBe(30000)
 expect(next.time.age).toBeGreaterThanOrEqual(120)
})

test('equal ages re-anchor only the clocks whose run or tool changed',()=>{
 let now=Date.now()
 const clock=spyOn(Date,'now').mockImplementation(()=>now)
 try{
  const worker={...w(workerId,'queued'),startedAt:Date.now(),elapsedMs:0}
  const {p,injected}=setup([worker])
  acpOps(p,1,[['add','delegate','main',null,delegation('delegate',[resultNode('result',`worker_id="${workerId}"`)])],composerMount])
  const update=()=>{
   worker.events=[{workerId,dispatchId:'d',label:'Grep',target:'shader',state:'run',t0:Date.now()-100}]
   p.workersUpdated()
   const ops=frameOps(injected.at(-1)!)
   return {agent:ops.filter(([op,id])=>op==='set'&&id==='orch.agent.'+workerId).map(op=>op[2]),
    time:ops.find(([op,id])=>op==='set'&&id===workerId+'.time')?.[2]}
  }
  now+=1000
  worker.status='running'
  const running=update()
  expect(running.agent).toMatchObject([{stats:null},{stats:{age:0},tool:{age:100}}])
  expect(running.time.age).toBe(0)
  now+=1000
  const tool=update()
  expect(tool.agent).toMatchObject([{tool:null},{tool:{age:100}}])
  expect(tool.agent[0]).not.toHaveProperty('stats')
  expect(tool.time).toBeUndefined()
  now+=1000
  worker.startedAt=Date.now()
  const restarted=update()
  expect(restarted.agent).toMatchObject([{stats:null,tool:null},{stats:{age:0},tool:{age:100}}])
  expect(restarted.time).toMatchObject({startedAt:worker.startedAt,age:0})
 }finally{clock.mockRestore()}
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
 expect(acpOps(p,2,[late])).toEqual([late])
 workers.push(w(workerId,'queued'));p.workersUpdated()
 const [hide,mount]=frameOps(injected.at(-1)!)
 expect(hide).toEqual(['set',tool,{hidden:true}])
 expect(mount.slice(0,4)).toEqual(['add',wrap,turn,tool])
 expect(mount[4].c[1].p).toMatchObject({status:'pending',stats:{age:19700}})
 const other=`${turn}.other`
 const unrelated=['add',other,turn,null,{id:other,k:'card',p:{title:'tern-orchestration: read_worker'},c:[resultNode(`${other}.out`,text)]}]
 expect(acpOps(p,3,[unrelated])).toEqual([unrelated])
})

for(const late of [false,true])test('a read_worker result cannot delegate before its target arrives '+(late?'in another frame':'in the same frame'),()=>{
 const {p,injected}=setup([{...w(workerId,'running'),name:'InspectorNaming'}])
 const result=resultNode('out',JSON.stringify({worker_id:workerId,summary:'Review delegate_task'}))
 const add=['add','read','main',null,{id:'read',k:'tool',p:{title:'call_mcp_tool'},c:[result]}]
 const identify=['set','read',{target:'ServerName="tern-orchestration", ToolName="read_worker", worker_id='+workerId}]
 const ops=late?[...acpOps(p,1,[add]),...acpOps(p,2,[identify])]:acpOps(p,1,[add,identify])
 expect(ops).toContainEqual(['set','read',expect.objectContaining({title:'Read worker',target:'InspectorNaming · summary'})])
 expect(ops).toContainEqual(['set','read',{hidden:true}])
 expect(ops).toContainEqual(['add','orch.row.read','main','read',expect.anything()])
 expect([...ops,...injected.flatMap(frameOps)].some(([,id])=>id==='orch.agent.wrap.'+workerId)).toBe(false)
})

test('a corrected MCP target releases the old delegation anchor and mounts the correct read row',()=>{
 const {p}=setup([w(workerId,'running')])
 const tool={id:'tool',k:'tool',p:{title:'call_mcp_tool'},c:[resultNode('out','worker_id='+workerId)]}
 expect(acpOps(p,1,[['add','tool','main',null,tool]])).toHaveLength(1)
 const initial=acpOps(p,2,[['set','tool',{target:delegation('tool').p.target}]])
 expect(initial).toContainEqual(['set','tool',{hidden:true}])
 expect(initial).toContainEqual(['add','orch.agent.wrap.'+workerId,'main','tool',expect.anything()])
 const corrected=acpOps(p,3,[['set','tool',{target:'ServerName="tern-orchestration", ToolName="read_worker", worker_id='+workerId}]])
 expect(corrected).toContainEqual(['del','orch.agent.wrap.'+workerId])
 expect(corrected).toContainEqual(['add','orch.row.tool','main','tool',expect.anything()])
 expect(corrected).toContainEqual(['set','tool',{hidden:true}])
})

test('a Read result mentioning delegate_task and an unknown worker stays visible',()=>{
 const {p,injected}=setup([])
 const read={id:'read',k:'tool',p:{title:'Read'},c:[resultNode('read.out','delegate_task w_0123456789abcdef')]}
 const ops=[['add','read','main',null,read]]
 expect(acpOps(p,1,ops)).toEqual([['add','read','main',null,{...read,p:{...read.p,name:'read',access:'read'}}]])
 p.workersUpdated()
 expect(injected).toEqual([])
})

test('ACP retains Tern native Fold work and tool previews while upgrading delegate_task',()=>{
 const {p}=setup([w(workerId,'running')])
 const read={id:'main.tool:read',k:'tool',p:{name:'read',role:'omp.tool.read',title:'Read',status:'done',collapsed:true,preview:'none',took:12,at:1000}}
 const bash={id:'main.tool:bash',k:'tool',p:{name:'bash',role:'omp.tool.bash',title:'Bash',status:'done',collapsed:true,preview:'children',took:50,at:1012}}
 const delegate=delegation('main.tool:del',[resultNode('main.tool:del.result',`{"worker_id":"${workerId}"}`)])
 const ops=acpOps(p,1,[
  ['add','main','acp',null,{id:'main',k:'col',c:[read,bash,delegate]}],
 ])
 expect(ops[0][4].c[0]).toEqual({...read,p:{...read.p,access:'read'}})
 expect(ops[0][4].c[1]).toEqual({...bash,p:{...bash.p,access:'execute'}})
 expect(ops).toContainEqual(['set','main.tool:del',{hidden:true}])
 expect(ops.some((op:any)=>op[0]==='add'&&op[1]===`orch.agent.wrap.${workerId}`)).toBe(true)
 const update=['set','main.tool:bash',{status:'done',preview:{lines:10},collapsed:false}]
 expect(acpOps(p,2,[update])).toEqual([update])
})

test('rewinding a turn removes its inline worker card in ACP and omp without resurrecting on broker updates',()=>{
 const acpWorkers=[w(workerId,'running')]
 const acpProxy=setup(acpWorkers)
 acpOps(acpProxy.p,1,[['add','main','acp',null,{id:'main',k:'col'}],composerMount])
 const del=delegation('main.tool:del',[resultNode('main.tool:del.result',`{"worker_id":"${workerId}"}`)])
 expect(acpOps(acpProxy.p,2,[['add',del.id,'main',null,del]])).toContainEqual(
  expect.arrayContaining(['add',`orch.agent.wrap.${workerId}`,'main',del.id]),
 )
 acpProxy.p.workersUpdated()
 const rewoundAcp=acpOps(acpProxy.p,3,[['del',del.id]])
 expect(rewoundAcp).toContainEqual(['del',`orch.agent.wrap.${workerId}`])
 expect(rewoundAcp.some((op:any)=>op[0]==='add'&&op[1]===`orch.agent.wrap.${workerId}`)).toBe(false)
 const acpInjectedBefore=acpProxy.injected.length
 acpProxy.p.workersUpdated()
 const acpAfter=acpProxy.injected.slice(acpInjectedBefore).flatMap(frameOps)
 expect(acpAfter.some((op:any)=>op[0]==='add'&&op[1]===`orch.agent.wrap.${workerId}`)).toBe(false)
 const del2=delegation('main.tool:del2',[resultNode('main.tool:del2.result',`{"worker_id":"${workerId}"}`)])
 expect(acpOps(acpProxy.p,4,[['add',del2.id,'main',null,del2]])).toContainEqual(
  expect.arrayContaining(['add',`orch.agent.wrap.${workerId}`,'main',del2.id]),
 )

 const ompWorkers=[w(workerId,'running')]
 const ompProxy=setup(ompWorkers)
 ompProxy.p.output(Buffer.from(apc('o',{id:'s1',mode:'inline',role:'omp.session'})))
 ompProxy.p.output(Buffer.from(apc('f',{sf:'s1',s:1,ops:[
  ['add','main','s1',null,{id:'main',k:'col',c:[
   {id:'u1',k:'card',p:{role:'omp.user'}},
   {id:'t1',k:'tool',p:{name:'delegate_task',role:'omp.tool.delegate_task',title:'delegate_task'},c:[
    {id:'t1.r',k:'text',p:{text:`delegate_task worker_id=${workerId}`}},
   ]},
  ]}],
  ['add','dock','s1',null,{id:'dock',k:'col',c:[{id:'omp.composer',k:'col',p:{role:'omp.composer'}}]}],
 ]})))
 ompProxy.p.workersUpdated()
 const folded=frameOps(ompProxy.p.output(Buffer.from(apc('f',{sf:'s1',s:2,ops:[['del','t1']]}))).toString())
 expect(folded.some((op:any)=>op[0]==='del'&&op[1]===`orch.agent.wrap.${workerId}`)).toBe(false)
 const rewoundOmp=frameOps(ompProxy.p.output(Buffer.from(apc('f',{sf:'s1',s:3,ops:[['del','u1']]}))).toString())
 expect(rewoundOmp).toContainEqual(['del',`orch.agent.wrap.${workerId}`])
 expect(rewoundOmp.some((op:any)=>op[0]==='add'&&op[1]===`orch.agent.wrap.${workerId}`)).toBe(false)
 const ompInjectedBefore=ompProxy.injected.length
 ompProxy.p.workersUpdated()
 const ompAfter=ompProxy.injected.slice(ompInjectedBefore).flatMap(frameOps)
 expect(ompAfter.some((op:any)=>op[0]==='add'&&op[1]===`orch.agent.wrap.${workerId}`)).toBe(false)
})

test('gone prunes evicted transcript subtrees, receipts and inline agents on the matching surface',()=>{
 const {p,injected}=setup([w(workerId,'running')])
 const tool=delegation('task',[resultNode('result','worker_id='+workerId)])
 acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col'}],composerMount,
  userPrompt('wake','Worker '+workerId+' done: Complete'),['add','task','main',null,tool],
  userPrompt('removed','Old'),userPrompt('kept','New')])
 p.workersUpdated()
 const ids=['wake','task','removed']
 const foreign=oscEvent({ev:'gone',sf:'other',ids})
 expect(Buffer.from(p.input(foreign))).toEqual(foreign)
 expect(p.captureTranscript()).toHaveLength(4)
 const gone=oscEvent({ev:'gone',sf:'acp',ids})
 expect(Buffer.from(p.input(gone))).toEqual(gone)
 expect(p.captureTranscript().map(t=>t.text)).toEqual(['New'])
 injected.length=0
 p.workersUpdated()
 p.openWorkerChat(workerId)
 p.exitWorkerChat()
 const ops=injected.flatMap(frameOps)
 expect(ops).toContainEqual(['set','kept',{hidden:false}])
 expect(ops.some(([,id])=>ids.includes(id)||id.startsWith('orch.receipt.')||id.startsWith('orch.agent.'))).toBe(false)
})

test('session reset forgets an OSC 7 directory and any unfinished directory change',()=>{
 const {p}=setup([])
 p.output(Buffer.from('\x1b]7;file:///C:/work/first\x07\x1b]7;file:///C:/work/par'))
 p.resetSession(false)
 expect(p.currentCwd).toBe(parseOsc7Path('file:///C:/work/first'))
 p.resetSession(true)
 expect(p.currentCwd).toBeUndefined()
 p.output(Buffer.from('tial\x07'))
 expect(p.currentCwd).toBeUndefined()
})

test('TspProxy tracks OSC 7 directory moves across chunks and acpArgvAgent detects resumed providers',()=>{
 expect(parseOsc7Path('file:///C:/Users/example/my%20repo','win32')).toBe('C:\\Users\\example\\my repo')
 expect(parseOsc7Path('file://WORKSTATION/D:/work/app','win32')).toBe('D:\\work\\app')
 expect(parseOsc7Path('file://fileserver/share/repo','win32')).toBe('\\\\fileserver\\share\\repo')
 expect(parseOsc7Path('file://host/home/user/my%20repo','linux')).toBe('/home/user/my repo')

 const {p}=setup([])
 const bel=Buffer.from('\x1b]7;file:///C:/Projects/first%20dir\x07')
 expect(p.output(bel.subarray(0,12)).toString()).toBe(bel.subarray(0,12).toString())
 expect(p.currentCwd).toBeUndefined()
 expect(p.output(bel.subarray(12)).toString()).toBe(bel.subarray(12).toString())
 expect(p.currentCwd).toBe(parseOsc7Path('file:///C:/Projects/first%20dir'))
 p.output(Buffer.from('\x1b]7;file://HOST/D:/Projects/moved\x1b\\'))
 expect(p.currentCwd).toBe(parseOsc7Path('file://HOST/D:/Projects/moved'))

 expect(acpArgvAgent(['tern','acp','--restore','copilot:abc'])).toBe('copilot')
 expect(acpArgvAgent(['tern','acp','--resume=claude:xyz'])).toBe('claude')
 expect(acpArgvAgent(['tern','acp','--fork','agy:123'])).toBe('agy')
 expect(acpArgvAgent(['tern','acp','--effort','high','codex'])).toBe('codex')
 expect(acpArgvAgent(['tern','acp','--typed=copilot','--resume','abc'])).toBe('copilot')
})
test('an ACP identity switch clears worker state and rejects late detail without losing TSP credits',async()=>{
 const worker=w(workerId,'running'),injected:string[]=[]
 const first=Promise.withResolvers<WorkerView>(),late=Promise.withResolvers<WorkerView>()
 const detail=(text:string):WorkerView=>({
  worker:{...worker,windowKey:'window',pane:'pane',cwd:'.',mode:'read-only',dismissed:false,createdAt:1,updatedAt:2},
  dispatches:[{id:'dispatch',workerId,task:'Task',status:'running',createdAt:1,reported:false}],
  tools:[],transcript:[{id:1,workerId,dispatchId:'dispatch',kind:'message',text,createdAt:2}],
 })
 let workers=[worker],request=first.promise
 const tracker=new SessionIdentityTracker('codex',()=>{workers=[];proxy.resetSession()})
 const proxy=new TspProxy({workers:()=>workers,workerView:()=>request,action(){}},s=>{if(s.startsWith('\x1b_tsp;f;'))injected.push(s)},tracker)
 proxy.output(Buffer.from(`\x1b]1337;SetUserVar=tern_acp_session=${Buffer.from('codex:old').toString('base64')}\x07`))
 workers=[worker]
 acpOps(proxy,1,[
  ['add','main','acp',null,{id:'main',k:'col',c:[{id:'old',k:'text',p:{text:'Old coordinator transcript'}}]}],
  composerMount,
  ['add','mode','dock.composer',null,{id:'mode',k:'text',p:{role:'omp.composer.mode',text:'Full access'}}],
 ])
 expect(proxy.captureTranscript().map(turn=>turn.text)).toEqual(['Old coordinator transcript'])
 expect(proxy.coordinatorMode).toBe('full-access')
 const opening=proxy.openWorkerChat(workerId)
 first.resolve(detail('old worker transcript'));await opening
 proxy.input(Buffer.from('old draft'))
 proxy.input(Buffer.from('\x1b[200~partial old paste'))
 request=late.promise
 proxy.workerDirty(workerId)

 const marker=Buffer.from(`\x1b]1337;SetUserVar=tern_acp_session=${Buffer.from('codex:next').toString('base64')}\x1b\\`)
 proxy.output(marker.subarray(0,-1))
 const rendered=Buffer.from(proxy.output(Buffer.concat([marker.subarray(-1),Buffer.from(apc('f',{
  sf:'acp',s:2,ops:[['add','new','main',null,{id:'new',k:'text',p:{role:'omp.assistant',text:'New coordinator transcript'}}]],
 }))]))).toString()
 const frames=rendered.match(/\x1b_tsp;f;[\s\S]*?\x1b\\/g)??[]
 const reset=frameOps(frames[0]!)
 expect(reset).toContainEqual(['del','orch.worker.line'])
 expect(reset).toContainEqual(['del','orch.tray'])
 expect(reset.some(([op,id])=>op==='del'&&id.startsWith('orch.chat.'))).toBe(true)
 expect(proxy.captureTranscript().map(turn=>turn.text)).toEqual(['New coordinator transcript'])
 expect(proxy.coordinatorMode).toBe('full-access')
 const firstAck=JSON.parse(frames[0]!.slice(8,-2)).s,secondAck=JSON.parse(frames[1]!.slice(8,-2)).s
 expect(mappedAck(proxy,firstAck)).toBe(1)
 expect(proxy.input(Buffer.from('old suffix\x1b[20'))).toHaveLength(0)
 const ack=oscAck(secondAck)
 expect(proxy.input(ack.subarray(0,1))).toHaveLength(0)
 expect(proxy.input(ack.subarray(1,-1))).toHaveLength(0)
 expect(Buffer.from(proxy.input(ack.subarray(-1)))).toEqual(oscAck(2))

 workers=[worker]
 request=Promise.resolve(detail('current worker transcript'))
 proxy.workersUpdated()
 const start=injected.length
 const reopened=proxy.openWorkerChat(workerId)
 expect(proxy.input(Buffer.from('1~fresh'))).toHaveLength(0)
 late.resolve(detail('late transcript from old binding'))
 await reopened
 const updates=injected.slice(start).flatMap(frameOps)
 expect(updates.find(([op,id])=>op==='add'&&id==='orch.worker.line')?.[4].c[0].p.text).toBe('')
 expect(updates).toContainEqual(['set',`orch.worker.input.${workerId}`,{text:'fresh',cursor:5}])
 expect(JSON.stringify(updates)).toContain('current worker transcript')
 expect(JSON.stringify(updates)).not.toMatch(/old draft|old paste|old suffix|late transcript/)
})

test('read-only viewers can inspect workers but cannot steer, stop, dismiss or send',async()=>{
 const worker=w(workerId,'running'),sent:unknown[]=[],actions:unknown[]=[],injected:string[]=[]
 const proxy=new TspProxy({
  workers:()=>[worker],readOnly:()=>true,
  workerView:async()=>({
   worker:{...worker,windowKey:'window',pane:'pane',cwd:'.',mode:'read-only',dismissed:false,createdAt:1,updatedAt:2},
   dispatches:[{id:'dispatch',workerId,task:'Task',status:'running',createdAt:1,reported:false}],
   tools:[],transcript:[{id:1,workerId,dispatchId:'dispatch',kind:'message',text:'Inspection is available.',createdAt:2}],
  }),
  sendWorker:(...args)=>sent.push(args),action:(...args)=>actions.push(args),
 },s=>{if(s.startsWith('\x1b_tsp;f;'))injected.push(s)})
 acpOps(proxy,1,[composerMount])
 proxy.dispatch(`tray.peek=${workerId}`,{})
 expect(injected.at(-1)).toContain('orch.tray.peek.open')
 expect(injected.at(-1)).not.toMatch(/orch\.tray\.peek\.(stop|dismiss)/)
 proxy.dispatch(`agent.steer=${workerId}`,{})
 expect(injected.at(-1)).not.toContain('orch.worker.input')
 await proxy.openWorkerChat(workerId)
 expect(injected.join('')).toContain('Inspection is available.')
 expect(injected.join('')).not.toMatch(/orch\.chat\.[^.]+\.(stop|dismiss)/)
 const opened=injected.flatMap(frameOps)
 expect(opened.find(([op,id])=>op==='add'&&id==='orch.worker.line')?.[4].c[0].p.readonly).toBe(true)
 const bar=opened.find(([op,id])=>op==='add'&&id==='orch.worker.bar')![4]
 expect(JSON.stringify(bar)).not.toMatch(/orch\.worker\.(send|stop)/)
 expect(opened.find(([op,id])=>op==='add'&&id==='orch.composer.focus')![4].c.at(-1).p.composerPart).toBe('exit')
 for(const act of [`tray.stop=${workerId}`,`tray.kill=${workerId}`,`tray.dismiss=${workerId}`,`orch.worker_send=${workerId}`,`orch.worker_interrupt=${workerId}`,`orch.worker_queue=${workerId}`,`orch.worker_steer=${workerId}`])
  expect(proxy.input(oscEvent({ev:'act',id:'orch.tray',act}))).toHaveLength(0)
 expect(proxy.input(oscEvent({ev:'send',id:`orch.worker.input.${workerId}`,text:'explicit follow-up'}))).toHaveLength(0)
 expect(proxy.input(Buffer.from('typed follow-up\r'))).toHaveLength(0)
 expect(proxy.input(Buffer.from('\x1b'))).toHaveLength(0)
 expect(injected.at(-1)).toContain('orch.worker.line')
 expect(proxy.input(Buffer.from('main input')).toString()).toBe('main input')
 expect(sent).toEqual([])
 expect(actions).toEqual([])
})

test('wrapped omp follows extension bindings, including one switched while its tray stream was down',async()=>{
 const route={pane:'omp-pane',windowKey:'window',connection:crypto.randomUUID(),provider:'omp'}
 const binding=(generation:number,readOnly=false):CoordinatorBinding=>({...route,id:`coord-${generation}`,generation,readOnly,sessionId:`/sessions/${generation}.jsonl`})
 let current=binding(1),sub:ReadableStreamDefaultController<Uint8Array>|undefined,attempts=0
 const snapshots=[1,2,3].map(()=>Promise.withResolvers<void>())
 const detached:unknown[]=[],opened:number[]=[],scope:unknown[]=[]
 const started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
 const encoder=new TextEncoder()
 const packet=(type:string)=>encoder.encode(JSON.stringify({type,binding:current,workers:[]})+'\n')
 const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  const url=new URL(req.url)
  if(url.pathname==='/api/coordinators/current')return Response.json(current)
  if(url.pathname==='/api/coordinators/attach'){++attempts;return new Response(null,{status:409})}
  if(url.pathname==='/api/coordinators/detach'){detached.push(await req.json());return Response.json({ok:true})}
  if(url.pathname==='/tray/stream'){
   if(url.searchParams.get('connection')!==route.connection||url.searchParams.get('generation')!==String(current.generation))
    return new Response(null,{status:409})
   opened.push(current.generation)
   return new Response(new ReadableStream({start(controller){sub=controller;controller.enqueue(packet('snapshot'))}}))
  }
  if(url.pathname==='/api/workers/shared/view'){
   const generation=req.headers.get('x-tern-generation')
   scope.push([req.headers.get('x-tern-pane'),req.headers.get('x-tern-connection'),generation])
   if(generation==='1'){started.resolve();await release.promise;return Response.json({text:'old owner'})}
   if(generation!=='2')return new Response(null,{status:409})
   return Response.json({text:'viewer detail'})
  }
  return new Response(null,{status:404})
 }})
 const tray=new TraySession(route,async()=>({url:server.url.origin,token:'fixture'}),()=>'.',()=>{},
  m=>{if(m.binding)snapshots[m.binding.generation-1]?.resolve()},()=>{})
 const deadline=Promise.withResolvers<never>()
 AbortSignal.timeout(3500).addEventListener('abort',()=>deadline.reject(new Error('tray handshake timed out')),{once:true})
 const wait=(p:Promise<void>)=>Promise.race([p,deadline.promise])
 try{
  tray.start()
  await wait(snapshots[0].promise)
  const old=tray.request('/api/workers/shared/view')
  await wait(started.promise)
  current=binding(2,true)
  sub!.enqueue(packet('update'))
  await wait(snapshots[1].promise)
  release.resolve()
  expect(await old).toBeUndefined()
  expect(tray.readOnly).toBe(true)
  expect(tray.request('/api/workers/shared/stop',{})).toBeUndefined()
  expect(await (await tray.request('/api/workers/shared/view'))?.json()).toEqual({text:'viewer detail'})
  expect(scope).toEqual([[route.pane,route.connection,'1'],[route.pane,route.connection,'2']])
  current=binding(3)
  sub!.close()
  await wait(snapshots[2].promise)
  expect(opened).toEqual([1,3])
  expect(attempts).toBe(0)
  expect(tray.readOnly).toBe(false)
  await tray.close(true)
  expect(detached).toEqual([{pane:route.pane,connection:route.connection,generation:3,retire:true}])
 }finally{
  release.resolve()
  await tray.close(true)
  server.stop(true)
 }
})

const inlineHello=Buffer.from(apc('r',{r:'hello',features:['inline','tray','dock'],credits:2}))
const screenDetail=(id:string):WorkerView=>({
 worker:{...w(id,'running'),windowKey:'window',pane:'pane',cwd:'.',mode:'read-only',dismissed:false,createdAt:1,updatedAt:2},
 dispatches:[{id:'d',workerId:id,task:`Task for ${id}`,status:'running',createdAt:1,reported:false}],
 tools:[],transcript:[{id:1,workerId:id,dispatchId:'d',kind:'message',text:`Reply from ${id}`,createdAt:2}],
})
type WorkerReadPreviewMode={surface:'acp'|'omp';screen:boolean}
const workerReadPreviewModes:WorkerReadPreviewMode[]=[
 {surface:'acp',screen:false},{surface:'acp',screen:true},{surface:'omp',screen:false},{surface:'omp',screen:true},
]
async function settleMicrotasks(){for(let i=0;i<32;i++)await Promise.resolve()}
function workerReadPreviewHarness(mode:WorkerReadPreviewMode,opts:{readOnly?:boolean;missing?:boolean}={}){
 const dir=mkdtempSync(join(tmpdir(),'tern-worker-read-'))
 const relative='shots/scan.png',abs=resolve(dir,relative)
 const bytes=encodePng(new Uint8Array([9,0,0,255,0,9,0,255]),2,1)
 const blob=imageBlob(bytes,'image/png')!
 const loads:string[]=[],opened:string[]=[],actions:unknown[]=[],frames:string[]=[]
 const state={fetches:0}
 let gate:Promise<void>|undefined
 const worker=(id:string)=>({...w(id,'running'),cwd:dir})
 const workers=[worker('a'),worker('b')]
 const read=(workerId:string,path=relative):ToolEvent=>({
  id:1,workerId,dispatchId:'d',label:'View Image',kind:'read',target:path,files:[path],locations:[{path}],
  content:[{type:'content',content:{type:'resource_link',name:path,uri:path}}],output:'original read output',state:'ok',t0:1,t1:2,
 })
 const tools:Record<string,ToolEvent[]>={a:[read('a')],b:[read('b','shots/other.png')]}
 const p=new TspProxy({
  workers:()=>workers,
  readOnly:opts.readOnly?()=>true:undefined,
  workerView:async id=>{state.fetches++;return {...screenDetail(id),worker:{...screenDetail(id).worker,cwd:dir},tools:tools[id]??[]}},
  loadReadImage:async path=>{
   loads.push(path)
   if(gate)await gate
   return opts.missing?undefined:{kind:'blob',...blob,path,name:basename(path),cachedInBlobDir:false}
  },
  openReadImage:path=>opened.push(path),
  action:(...args)=>actions.push(args),
 },frame=>frames.push(frame))
 const surface=mountReadSurface(mode,p,frames,(surfaceId,uiStart)=>{
  let sequence=0
  for(const frame of frames.slice(uiStart)){
   if(!frame.startsWith('\x1b_tsp;f;'))continue
   const body=JSON.parse(frame.slice(8,-2))
   if(body.sf===surfaceId&&Number.isSafeInteger(body.s))sequence=Math.max(sequence,body.s)
  }
  if(sequence)p.input(Buffer.from(oscAck(sequence,surfaceId)))
 })
 const {nodes}=surface
 const texts=()=>nodes().flatMap(node=>typeof node.props.text==='string'?[node.props.text]:[])
 const findClick=(prefix:string)=>{
  for(const node of nodes()){
   const actions=node.props.actions as {click?:unknown}|undefined
   if(typeof actions?.click==='string'&&actions.click.startsWith(prefix))return{id:node.id,act:actions.click}
  }
 }
 const defer=()=>{
  const pending=Promise.withResolvers<void>()
  gate=pending.promise
  return pending.resolve
 }
 return{p,dir,abs,blob,bytes,loads,opened,actions,frames,state,...surface,texts,findClick,split:surface.click,defer,close:()=>rmSync(dir,{recursive:true,force:true})}
}

function mountReadSurface(mode:WorkerReadPreviewMode,p:TspProxy,frames:string[],ack:(surfaceId:string,start:number)=>void){
 if(mode.screen)p.input(inlineHello)
 if(mode.surface==='acp')acpOps(p,1,[composerMount])
 else{
  ompOpen(p)
  ompOps(p,1,ompMount)
 }
 let uiStart=frames.length,surfaceId=mode.surface==='acp'?'acp':ompSurface
 const open=async(id='a')=>{
  uiStart=frames.length
  await p.openWorkerChat(id)
  if(mode.screen){
   const openedFrame=frames.slice(uiStart).find(frame=>frame.startsWith('\x1b_tsp;o;'))
   expect(openedFrame).toBeDefined()
   surfaceId=JSON.parse(openedFrame!.slice(8,-2)).id
   ack(surfaceId,uiStart)
  }
  return surfaceId
 }
 const ui=()=>{
  const tree=wireTree()
  for(const frame of frames.slice(uiStart))if(frame.startsWith('\x1b_tsp;f;'))tree.apply(frameOps(frame))
  return tree
 }
 const nodes=()=>[...ui().nodes.entries()].map(([id,node])=>({id,...node}))
 const click=(id:string,act:string,value?:string,sf=surfaceId)=>{
  if(mode.surface==='acp'&&!mode.screen)return p.input(Buffer.from(apc('e',{ev:'action',id,act,value,...(sf===surfaceId?{}:{sf})})))
  return p.input(Buffer.from(oscEvent({sf,ev:'action',id,act,value})))
 }
 const toggle=(id:string,collapsed:boolean)=>{
  if(mode.surface==='acp'&&!mode.screen)return p.input(Buffer.from(apc('e',{ev:'toggle',id,collapsed})))
  return p.input(Buffer.from(oscEvent({sf:surfaceId,ev:'toggle',id,collapsed})))
 }
 return{open,ui,nodes,click,toggle}
}

function expectReadGallery(h:Pick<ReturnType<typeof workerReadPreviewHarness>,'ui'>,paths:string[],hoverBlobs?:string[]){
 const tree=h.ui()
 const nodes=[...tree.nodes.entries()].map(([id,node])=>({id,...node}))
 const galleries=nodes.filter(node=>node.props.role==='omp.reads.images')
 expect(galleries).toHaveLength(1)
 const gallery=galleries[0]
 const siblings=tree.children(gallery.parent)!
 expect(siblings).toContain(gallery.id)
 expect(gallery.children).toEqual(paths.map((_,i)=>gallery.parent+'.readImage.'+i+'.pic'))
 expect(nodes.filter(node=>node.props.role==='omp.reads.image')).toHaveLength(paths.length)
 expect(nodes.filter(node=>nodeClick(node)?.startsWith('orch.read.open='))).toHaveLength(paths.length)
 expect(nodes.filter(node=>node.props.text==='original read output')).toHaveLength(paths.length)
 return paths.map((file,i)=>{
  const id=gallery.children[i]
  const image=tree.nodes.get(id)!
  expect(image.k).toBe('image')
  expect(nodeClick(image)).toBe('zoom')
  expect(image.props.hovercard).toMatchObject({p:{role:'omp.reads.peek'}})
  if(hoverBlobs)expect((image.props.hovercard as {c:{p:{blob:string}}[]}).c[0].p.blob).toBe(hoverBlobs[i])
  const sender=id.slice(0,-4)+'.path'
  const path=tree.nodes.get(sender)!
  expect(siblings.indexOf(sender)).toBeGreaterThan(siblings.indexOf(gallery.id))
  expect(path.props.hidden).not.toBe(true)
  const matches=(value:unknown)=>typeof value==='string'&&value.replaceAll('\\','/').endsWith('shots/'+basename(file))
  expect(path.props.text).toBe(file)
  expect(nodes.filter(node=>matches(node.props.text)||matches(node.props.head)).map(node=>node.id)).toEqual([sender])
  const action='orch.read.open='+id
  expect(nodeClick(path)).toBe(action)
  return {id,sender,action}
 })
}

for(const mode of workerReadPreviewModes)test(`worker ${mode.surface} ${mode.screen?'screen':'inline'} lazily previews Codex read images with blob, hovercard, zoom and path open`,async()=>{
 const h=workerReadPreviewHarness(mode)
 try{
  await h.open('a')
  expect(h.loads).toEqual([])
  expect(h.nodes().some(node=>node.props.role==='omp.reads.images')).toBe(false)
  expect(h.texts()).toContain('original read output')
  const show=h.findClick('orch.read.show=')
  expect(show).toBeDefined()
  expect(h.nodes().find(node=>node.id===show!.id)?.props.text).toMatch(/Show image/i)
  h.click(show!.id,show!.act)
  await settleMicrotasks()
  expect(h.loads).toEqual([h.abs])
  expect(h.state.fetches).toBe(1)
  expect(h.frames.some(frame=>frame.startsWith('\x1b_tsp;b;')&&frame.includes(Buffer.from(h.bytes).toString('base64')))).toBe(true)
  const images=h.nodes().filter(node=>node.props.role==='omp.reads.image')
  expect(images).toHaveLength(1)
  expect(h.nodes().some(node=>node.props.role==='omp.reads.images')).toBe(true)
  expect(images[0].props).toMatchObject({blob:h.blob.id,w:2,h:1})
  expect(images[0].props.hovercard).toMatchObject({p:{role:'omp.reads.peek'}})
  expect(JSON.stringify(images[0].props.hovercard)).toMatch(/scan\.png.*2[×x]1/)
  expect(h.texts()).toContain('scan.png · 2×1')
  const [link]=expectReadGallery(h,[h.abs])
  h.click(link.id,link.action)
  expect(h.opened).toEqual([])
  h.click(link.sender,link.action)
  expect(h.opened).toEqual([h.abs])
  expect(h.actions).toEqual([])
 }finally{h.close()}
})

test('worker read previews isolate stale workers, late async loads and exited targets',async()=>{
 for(const mode of workerReadPreviewModes){
  const h=workerReadPreviewHarness(mode)
  try{
   await h.open('a')
   const firstShow=h.findClick('orch.read.show=')!
   const releaseFirst=h.defer()
   h.click(firstShow.id,firstShow.act)
   expect(h.loads).toEqual([h.abs])
   h.p.exitWorkerChat()
   const afterExit=h.frames.length
   releaseFirst()
   await settleMicrotasks()
   expect(h.frames.slice(afterExit).filter(frame=>frame.startsWith('\x1b_tsp;f;'))).toEqual([])
   const loadsAfterExit=h.loads.length
   h.click(firstShow.id,firstShow.act)
   await settleMicrotasks()
   expect(h.loads).toHaveLength(loadsAfterExit)
   await h.open('a')
   const secondShow=h.findClick('orch.read.show=')!
   const releaseSecond=h.defer()
   h.click(secondShow.id,secondShow.act)
   expect(h.loads).toEqual([h.abs,h.abs])
   await h.open('b')
   const afterSwitch=h.frames.length
   releaseSecond()
   await settleMicrotasks()
   expect(h.frames.slice(afterSwitch).filter(frame=>frame.startsWith('\x1b_tsp;f;'))).toEqual([])
   expect(h.nodes().some(node=>node.props.role==='omp.reads.image'&&node.props.blob===h.blob.id)).toBe(false)
   const loadsAfterSwitch=h.loads.length
   h.click(secondShow.id,secondShow.act)
   await settleMicrotasks()
   expect(h.loads).toHaveLength(loadsAfterSwitch)
   h.click(secondShow.id,`orch.read.open=${secondShow.id}`)
   expect(h.opened).toEqual([])
   await h.open('a')
   const thirdShow=h.findClick('orch.read.show=')!
   h.click(thirdShow.id,thirdShow.act)
   await settleMicrotasks()
   const [loaded]=expectReadGallery(h,[h.abs])
   await h.open('b')
   h.click(loaded.sender,loaded.action)
   expect(h.opened).toEqual([])
   expect(h.actions).toEqual([])
  }finally{h.close()}
 }
})

test('worker read previews auto-load on native expand without loading on collapse',async()=>{
 for(const mode of workerReadPreviewModes){
  const h=workerReadPreviewHarness(mode)
  try{
   await h.open('a')
   const show=h.findClick('orch.read.show=')!
   const key=show.act.slice('orch.read.show='.length)
   expect(h.loads).toEqual([])
   h.toggle(key,true)
   await settleMicrotasks()
   expect(h.loads).toEqual([])
   expect(h.nodes().some(node=>node.props.role==='omp.reads.image')).toBe(false)
   h.toggle(key,false)
   await settleMicrotasks()
   expect(h.loads).toEqual([h.abs])
   expect(h.state.fetches).toBe(1)
   const images=h.nodes().filter(node=>node.props.role==='omp.reads.image')
   expect(images).toHaveLength(1)
   expect(images[0].props).toMatchObject({blob:h.blob.id,w:2,h:1})
   expectReadGallery(h,[h.abs])
  }finally{h.close()}
 }
})

test('worker read previews handle split show and open actions with fallback Show intact',async()=>{
 for(const mode of workerReadPreviewModes){
  const h=workerReadPreviewHarness(mode)
  try{
   await h.open('a')
   const show=h.findClick('orch.read.show=')!
   const key=show.act.slice('orch.read.show='.length)
   expect(show.act).toBe('orch.read.show='+key)
   h.split(show.id,'orch.read.show',key)
   await settleMicrotasks()
   expect(h.loads).toEqual([h.abs])
   const [link]=expectReadGallery(h,[h.abs])
   h.split(link.id,'orch.read.open',link.id)
   h.split(link.sender,'orch.read.open','orch.chat.w_missing.pic')
   expect(h.opened).toEqual([])
   h.split(link.sender,'orch.read.open',link.id)
   expect(h.opened).toEqual([h.abs])
   expect(h.actions).toEqual([])
  }finally{h.close()}
 }
})

test('worker read previews ignore wrong and stale toggle, split show and split open ids',async()=>{
 for(const mode of workerReadPreviewModes){
  const h=workerReadPreviewHarness(mode)
  try{
   await h.open('a')
   const show=h.findClick('orch.read.show=')!
   const key=show.act.slice('orch.read.show='.length)
   h.toggle('orch.chat.w_missing.tool.99',false)
   await settleMicrotasks()
   expect(h.loads).toEqual([])
   h.split(show.id,'orch.read.show','orch.chat.w_missing.tool.99')
   await settleMicrotasks()
   expect(h.loads).toEqual([])
   h.split('orch.chat.w_missing.pic','orch.read.open','orch.chat.w_missing.pic')
   expect(h.opened).toEqual([])
   h.toggle(key,false)
   await settleMicrotasks()
   expect(h.loads).toEqual([h.abs])
   const [link]=expectReadGallery(h,[h.abs])
   h.split('orch.chat.w_missing.pic','orch.read.open','orch.chat.w_missing.pic')
   h.split('orch.chat.w_missing.path','orch.read.open',link.id)
   expect(h.opened).toEqual([])
   await h.open('b')
   h.split(show.id,'orch.read.show',key)
   h.toggle(key,false)
   await settleMicrotasks()
   expect(h.loads).toEqual([h.abs])
   h.split(link.sender,'orch.read.open',link.id)
   expect(h.opened).toEqual([])
   expect(h.actions).toEqual([])
  }finally{h.close()}
 }
})

test('worker read previews retain the original fallback when image loading misses',async()=>{
 for(const mode of workerReadPreviewModes){
  const h=workerReadPreviewHarness(mode,{missing:true})
  try{
   await h.open('a')
   const show=h.findClick('orch.read.show=')!
   h.click(show.id,show.act)
   await settleMicrotasks()
   expect(h.loads).toEqual([h.abs])
   expect(h.nodes().some(node=>node.props.role==='omp.reads.images'||node.props.role==='omp.reads.image')).toBe(false)
   expect(h.texts()).toContain('original read output')
   expect(h.findClick('orch.read.open=')).toBeUndefined()
  }finally{h.close()}
 }
})

test('read-only viewers can show, toggle and split-open worker read images without mutations',async()=>{
 for(const mode of workerReadPreviewModes){
  const h=workerReadPreviewHarness(mode,{readOnly:true})
  try{
   const aSurface=await h.open('a')
   const show=h.findClick('orch.read.show=')!
   h.click(show.id,show.act)
   await settleMicrotasks()
   expect(h.loads).toEqual([h.abs])
   const [link]=expectReadGallery(h,[h.abs])
   h.click(link.sender,link.action)
   expect(h.opened).toEqual([h.abs])
   expect(h.actions).toEqual([])
   const bSurface=await h.open('b')
   const showB=h.findClick('orch.read.show=')!
   const keyB=showB.act.slice('orch.read.show='.length)
   const otherAbs=resolve(h.dir,'shots/other.png')
   h.toggle(keyB,false)
   await settleMicrotasks()
   expect(h.loads).toEqual([h.abs,otherAbs])
   const [linkB]=expectReadGallery(h,[otherAbs])
   expect(linkB.id).toStartWith(keyB)
   h.split(linkB.sender,'orch.read.open',linkB.id,aSurface!==bSurface?aSurface:'wrong-surface')
   h.split(link.sender,'orch.read.open',linkB.id)
   h.split(link.sender,linkB.action,linkB.id)
   h.split(linkB.sender,'orch.read.open',link.id)
   h.split(linkB.id,'orch.read.open',linkB.id)
   expect(h.opened).toEqual([h.abs])
   h.split(linkB.sender,'orch.read.open',linkB.id)
   expect(h.opened).toEqual([h.abs,otherAbs])
  expect(h.actions).toEqual([])
 }finally{h.close()}
}
})
async function settleThumbnails(){
 for(let i=0;i<8;i++){
  for(let j=0;j<8;j++)await Promise.resolve()
  const {promise,resolve}=Promise.withResolvers<void>()
  setImmediate(resolve)
  await promise
 }
}
async function waitForThumbnail(check:()=>boolean,attempts=100){
 for(let i=0;i<attempts;i++){
  if(check())return true
  await settleThumbnails()
 }
 return check()
}
function nodeClick(node:{props:Record<string,unknown>}){
 const actions=node.props.actions
 return actions&&typeof actions==='object'&&'click'in actions&&typeof actions.click==='string'?actions.click:undefined
}
function workerThumbnailHarness(mode:WorkerReadPreviewMode,opts:{readOnly?:boolean;legacy?:boolean;grouped?:boolean;missingOriginal?:boolean;wrongThumbnail?:boolean}={}){
 const dir=mkdtempSync(join(tmpdir(),'tern-worker-thumb-'))
 const firstRelative='shots/scan.png',firstAbs=resolve(dir,firstRelative)
 const secondRelative='shots/other.png',secondAbs=resolve(dir,secondRelative)
 const original=encodePng(new Uint8Array([9,0,0,255,0,9,0,255]),2,1)
 const secondOriginal=encodePng(new Uint8Array([0,9,0,255,0,0,9,255]),2,1)
 const thumbBytes=encodePng(new Uint8Array([7,0,0,255]),1,1)
 const secondThumbBytes=encodePng(new Uint8Array([0,7,0,255]),1,1)
 const thumbBlob=imageBlob(thumbBytes,'image/png')!
 const secondThumbBlob=imageBlob(secondThumbBytes,'image/png')!
 const originalBlobId=imageBlob(original,'image/png')!.id
 const secondOriginalBlobId=imageBlob(secondOriginal,'image/png')!.id
 const thumbnail:WorkerThumbnail={id:thumbBlob.id,mime:'image/png',width:2,height:1,sourceHash:createHash('sha256').update(original).digest('hex'),path:firstAbs}
 const secondThumbnail:WorkerThumbnail={id:secondThumbBlob.id,mime:'image/png',width:2,height:1,sourceHash:createHash('sha256').update(secondOriginal).digest('hex'),path:secondAbs}
 const thumbBytesById=new Map([[thumbnail.id,thumbBytes],[secondThumbnail.id,secondThumbBytes]])
 if(!opts.missingOriginal){
  mkdirSync(join(dir,'shots'),{recursive:true})
  writeFileSync(firstAbs,original)
  writeFileSync(secondAbs,secondOriginal)
 }
 const originalLoads:string[]=[],thumbLoads:{workerId:string;thumbnail:WorkerThumbnail}[]=[],opened:string[]=[],actions:unknown[]=[],frames:string[]=[]
 let gate:Promise<void>|undefined
 const worker=(id:string)=>({...w(id,'running'),cwd:dir})
 const workers=[worker('a'),worker('b')]
 const read=(workerId:string,path:string,id:number):ToolEvent=>({
  id,workerId,dispatchId:'d',label:'View Image',kind:'read',target:path,files:[path],locations:[{path}],
  content:[{type:'content',content:{type:'resource_link',name:path,uri:path}}],output:'original read output',state:'ok',t0:1,t1:2,
 })
 const buildTools=(withThumbnail:boolean,workerId:string):ToolEvent[]=>{
  if(workerId==='b'){
   const tool=read(workerId,secondRelative,1)
   if(withThumbnail)tool.thumbnail=secondThumbnail
   return [tool]
  }
  const first=read(workerId,firstRelative,1)
  if(withThumbnail)first.thumbnail=thumbnail
  if(!opts.grouped)return [first]
  const second=read(workerId,secondRelative,2)
  if(withThumbnail)second.thumbnail=secondThumbnail
  return [first,second]
 }
 const tools:Record<string,ToolEvent[]>={a:buildTools(!opts.legacy,'a'),b:buildTools(!opts.legacy,'b')}
 const p=new TspProxy({
  workers:()=>workers,
  readOnly:opts.readOnly?()=>true:undefined,
  workerView:async id=>({...screenDetail(id),worker:{...screenDetail(id).worker,cwd:dir},tools:tools[id]??[]}),
  loadReadImage:async path=>{originalLoads.push(path);return {kind:'blob',...imageBlob(path===secondAbs?secondOriginal:original,'image/png')!,path,name:basename(path),cachedInBlobDir:false}},
  loadThumbnail:async(workerId,item)=>{
   thumbLoads.push({workerId,thumbnail:item})
   if(gate&&workerId==='a')await gate
   return opts.wrongThumbnail?new Uint8Array([1,2,3]):thumbBytesById.get(item.id)
  },
  openReadImage:path=>opened.push(path),
  action:(...args)=>actions.push(args),
 },frame=>frames.push(frame))
 const ackedScreens=new Map<string,number>()
 const ack=()=>{
  if(!mode.screen)return
  const latest=new Map<string,number>()
  for(const frame of frames){
   if(!frame.startsWith('\x1b_tsp;f;'))continue
   const body=JSON.parse(frame.slice(8,-2))
   if(typeof body.sf==='string'&&body.sf.startsWith('orch.worker.screen.')&&Number.isSafeInteger(body.s))latest.set(body.sf,Math.max(latest.get(body.sf)??0,body.s))
  }
  for(const [sf,s] of latest){
   if(s<=(ackedScreens.get(sf)??0))continue
   ackedScreens.set(sf,s)
   p.input(Buffer.from(oscAck(s,sf)))
  }
 }
 const surface=mountReadSurface(mode,p,frames,ack)
 const defer=()=>{
  const pending=Promise.withResolvers<void>()
  gate=pending.promise
  return pending.resolve
 }
 const dirty=(id='a')=>p.workerDirty(id)
 const setThumbnails=(id='a')=>{tools[id]=buildTools(true,id)}
 const pushes=(bytes:Uint8Array)=>frames.filter(frame=>frame.startsWith('\x1b_tsp;b;')&&frame.includes(Buffer.from(bytes).toString('base64')))
 const imageBlobs=()=>{
  const blobs:string[]=[]
  for(const frame of frames){
   if(!frame.startsWith('\x1b_tsp;f;'))continue
   for(const op of frameOps(frame)){
    const root=op[0]==='add'?op[4]:op[0]==='set'?op[2]:undefined
    const walk=(node:any)=>{
     if(!node||typeof node!=='object')return
     if(node.p?.role==='omp.reads.image'&&typeof node.p.blob==='string')blobs.push(node.p.blob)
     if(Array.isArray(node.c))for(const child of node.c)walk(child)
    }
    walk(root)
   }
  }
  return blobs
 }
 return{p,dir,abs:firstAbs,secondAbs,original,secondOriginal,originalBlobId,secondOriginalBlobId,thumbnail,secondThumbnail,thumbBytes,secondThumbBytes,originalLoads,thumbLoads,opened,actions,frames,...surface,ack,defer,dirty,setThumbnails,pushes,imageBlobs,close:()=>rmSync(dir,{recursive:true,force:true})}
}
for(const mode of workerReadPreviewModes)test(`worker ${mode.surface} ${mode.screen?'screen':'inline'} shows cached read thumbnails automatically without toggles or original loads`,async()=>{
 const previous=process.env.TERN_BLOB_DIR
 delete process.env.TERN_BLOB_DIR
 const h=workerThumbnailHarness(mode)
 try{
  await h.open('a')
  await waitForThumbnail(()=>h.nodes().some(node=>node.props.role==='omp.reads.image'&&node.props.blob===h.originalBlobId))
  expect(h.originalLoads).toEqual([])
  expect(h.thumbLoads).toEqual([{workerId:'a',thumbnail:h.thumbnail}])
  expect(h.imageBlobs()[0]).toBe(h.thumbnail.id)
  const images=h.nodes().filter(node=>node.props.role==='omp.reads.image')
  expect(images).toHaveLength(1)
  expect(images[0].props.blob).toBe(h.originalBlobId)
  expect(h.nodes().some(node=>node.props.role==='omp.reads.images')).toBe(true)
  const links=expectReadGallery(h,[h.abs],[h.thumbnail.id])
  expect(h.pushes(h.thumbBytes)).toHaveLength(1)
  expect(h.pushes(h.original)).toHaveLength(1)
  const tool=h.nodes().find(node=>node.k==='tool'&&node.id.includes('.tool.'))!
  expect(tool.props.collapsed).toBe(true)
  h.dirty('a')
  h.dirty('a')
  await settleThumbnails()
  h.toggle(tool.id,false)
  await settleThumbnails()
  expect(h.pushes(h.thumbBytes)).toHaveLength(1)
  expect(h.pushes(h.original)).toHaveLength(1)
  expect(h.originalLoads).toEqual([])
  expect(h.thumbLoads).toHaveLength(1)
  expect(h.nodes().filter(node=>node.props.role==='omp.reads.image')).toHaveLength(1)
  expect(expectReadGallery(h,[h.abs],[h.thumbnail.id])).toEqual(links)
 }finally{h.close();if(previous===undefined)delete process.env.TERN_BLOB_DIR;else process.env.TERN_BLOB_DIR=previous}
})
for(const mode of workerReadPreviewModes)for(const grouped of [false,true])for(const shown of [false,true])test(`worker ${mode.surface} ${mode.screen?'screen':'inline'} ${grouped?'grouped':'single'} legacy reads ${shown?'expanded':'collapsed'} gain thumbnails on workerDirty without original loads`,async()=>{
 const previous=process.env.TERN_BLOB_DIR
 delete process.env.TERN_BLOB_DIR
 const h=workerThumbnailHarness(mode,{legacy:true,grouped})
 try{
  await h.open('a')
  await settleThumbnails()
  expect(h.originalLoads).toEqual([])
  expect(h.thumbLoads).toEqual([])
  if(shown){
   const show=h.nodes().find(node=>nodeClick(node)?.startsWith('orch.read.show='))!
   const showClick=nodeClick(show)
   expect(showClick).toBeDefined()
   h.click(show.id,showClick!)
   await waitForThumbnail(()=>h.originalLoads.length===(grouped?2:1))
   await settleThumbnails()
  }else expect(h.nodes().some(node=>node.props.role==='omp.reads.images')).toBe(false)
  h.ack()
  await settleThumbnails()
  h.ack()
  await settleThumbnails()
  const originalLoadsBefore=h.originalLoads.length
  expect(h.originalLoads).toEqual(shown?(grouped?[h.abs,h.secondAbs]:[h.abs]):[])
  const paths=grouped?[h.abs,h.secondAbs]:[h.abs]
  const legacy=shown?expectReadGallery(h,paths):[]
  for(const [index,link] of legacy.entries()){
   h.click(link.id,'orch.read.open',link.id)
   h.click(link.sender,'orch.read.open',link.id,'wrong-surface')
   if(grouped)h.click(link.sender,'orch.read.open',legacy[1-index].id)
   expect(h.opened).toEqual(paths.slice(0,index))
   h.click(link.sender,'orch.read.open',link.id)
  }
  expect(h.opened).toEqual(shown?paths:[])
  h.setThumbnails('a')
  h.dirty('a')
  const expectedThumbs=[h.thumbnail.id,h.secondThumbnail.id].slice(0,grouped?2:1)
  const expectedIds=[h.originalBlobId,h.secondOriginalBlobId].slice(0,grouped?2:1).sort()
  const readImages=()=>h.nodes().filter(node=>node.props.role==='omp.reads.image')
  for(let i=0;i<100;i++){
   h.ack()
   const images=readImages()
   if(images.length===expectedIds.length&&images.map(node=>String(node.props.blob)).sort().join()===expectedIds.join()&&
    expectedThumbs.every(id=>h.imageBlobs().includes(id)))break
   await settleThumbnails()
  }
  const images=readImages()
  expect(images.map(node=>node.props.blob).sort()).toEqual(expectedIds)
  expect(expectedThumbs.every(id=>h.imageBlobs().includes(id))).toBe(true)
  expect(h.originalLoads).toHaveLength(originalLoadsBefore)
  expect(h.thumbLoads).toHaveLength(grouped?2:1)
  const tool=h.nodes().find(node=>node.k==='tool'&&node.id.includes('.tool.'))!
  h.ack()
  await settleThumbnails()
  h.toggle(tool.id,false)
  await settleThumbnails()
  h.ack()
  await settleThumbnails()
  expect(h.originalLoads).toHaveLength(originalLoadsBefore)
  expect(h.thumbLoads).toHaveLength(grouped?2:1)
  expect(readImages().map(node=>node.props.blob).sort()).toEqual(expectedIds)
  const upgraded=expectReadGallery(h,paths,expectedThumbs)
  if(shown)expect(upgraded).toEqual(legacy)
  const expectedOpens=shown?[...paths]:[]
  for(const [index,link] of upgraded.entries()){
   h.click(link.id,link.action)
   h.click(link.id,'orch.read.open',link.id)
   h.click(link.sender,'orch.read.open',link.id,'wrong-surface')
   if(grouped)h.click(link.sender,'orch.read.open',upgraded[1-index].id)
   await settleThumbnails()
   expect(h.opened).toEqual(expectedOpens)
   h.click(link.sender,'orch.read.open',link.id)
   expectedOpens.push(paths[index])
   await waitForThumbnail(()=>h.opened.length>=expectedOpens.length)
   await settleThumbnails()
   expect(h.opened).toEqual(expectedOpens)
  }
  expect(h.actions).toEqual([])
  const before=h.frames.length
  h.dirty('a')
  h.dirty('a')
  await settleThumbnails()
  h.ack()
  await settleThumbnails()
  expect(h.frames.slice(before).filter(frame=>frame.startsWith('\x1b_tsp;b;'))).toEqual([])
 }finally{h.close();if(previous===undefined)delete process.env.TERN_BLOB_DIR;else process.env.TERN_BLOB_DIR=previous}
})
test('worker thumbnails stage into Tern blob cache once and are not retained after the cache reply',async()=>{
 const previous=process.env.TERN_BLOB_DIR
 const h=workerThumbnailHarness({surface:'acp',screen:false})
 const blobs=join(h.dir,'blobs')
 try{
  mkdirSync(blobs)
  process.env.TERN_BLOB_DIR=blobs
  await h.open('a')
  await waitForThumbnail(()=>h.nodes().some(node=>node.props.role==='omp.reads.image'&&node.props.blob===h.originalBlobId))
  const queries=()=>h.frames.filter(frame=>frame.startsWith('\x1b_tsp;q;')).map(frame=>JSON.parse(frame.slice('\x1b_tsp;q;'.length,-2)).ids[0])
  await waitForThumbnail(()=>queries().includes(h.thumbnail.id)&&queries().includes(h.originalBlobId))
  expect(readFileSync(join(blobs,h.thumbnail.id))).toEqual(Buffer.from(h.thumbBytes))
  expect(readFileSync(join(blobs,h.originalBlobId))).toEqual(Buffer.from(h.original))
  expect(h.pushes(h.thumbBytes)).toEqual([])
  expect(h.pushes(h.original)).toEqual([])
  expect(h.p['pendingWorkerBlobs'].size).toBe(2)
  for(const id of queries())h.p.input(Buffer.from(apc('r',{r:'blobs',have:[id]})))
  await settleThumbnails()
  expect(h.p['pendingWorkerBlobs'].size).toBe(0)
  expect(h.pushes(h.thumbBytes)).toEqual([])
  expect(h.pushes(h.original)).toEqual([])
  expect(h.originalLoads).toEqual([])
  h.dirty('a')
  await settleThumbnails()
  expect(h.pushes(h.thumbBytes)).toEqual([])
  expect(h.pushes(h.original)).toEqual([])
 }finally{h.close();if(previous===undefined)delete process.env.TERN_BLOB_DIR;else process.env.TERN_BLOB_DIR=previous}
})
test('staged worker originals replace corrupt cache entries and fall back to b only on a miss',async()=>{
 const previous=process.env.TERN_BLOB_DIR
 const h=workerThumbnailHarness({surface:'acp',screen:false})
 const blobs=join(h.dir,'blobs')
 try{
  mkdirSync(blobs)
  writeFileSync(join(blobs,h.originalBlobId),'corrupt')
  process.env.TERN_BLOB_DIR=blobs
  await h.open('a')
  await waitForThumbnail(()=>h.nodes().some(node=>node.props.role==='omp.reads.image'&&node.props.blob===h.originalBlobId))
  const queries=()=>h.frames.filter(frame=>frame.startsWith('\x1b_tsp;q;')).map(frame=>JSON.parse(frame.slice('\x1b_tsp;q;'.length,-2)).ids[0])
  await waitForThumbnail(()=>queries().includes(h.thumbnail.id)&&queries().includes(h.originalBlobId))
  expect(readFileSync(join(blobs,h.originalBlobId))).toEqual(Buffer.from(h.original))
  expect([...h.p['pendingWorkerBlobs'].values()].every(entry=>entry.bytes===undefined)).toBe(true)
  for(const id of queries())h.p.input(Buffer.from(apc('r',{r:'blobs',have:id===h.thumbnail.id?[id]:[]})))
  await waitForThumbnail(()=>h.pushes(h.original).length===1)
  expect(h.pushes(h.original)).toHaveLength(1)
  expect(h.pushes(h.thumbBytes)).toEqual([])
  expect(h.p['pendingWorkerBlobs'].size).toBe(0)
 }finally{h.close();if(previous===undefined)delete process.env.TERN_BLOB_DIR;else process.env.TERN_BLOB_DIR=previous}
})
test('worker thumbnail loads ignore stale worker switches and late workerDirty updates',async()=>{
 const previous=process.env.TERN_BLOB_DIR
 delete process.env.TERN_BLOB_DIR
 const h=workerThumbnailHarness({surface:'acp',screen:false})
 try{
  const release=h.defer()
  await h.open('a')
  expect(h.thumbLoads).toEqual([{workerId:'a',thumbnail:h.thumbnail}])
  await h.open('b')
  await waitForThumbnail(()=>h.nodes().some(node=>node.props.role==='omp.reads.image'&&node.props.blob===h.secondOriginalBlobId))
  await settleThumbnails()
  expect(h.originalLoads).toEqual([])
  expect(h.pushes(h.thumbBytes)).toEqual([])
  expect(h.pushes(h.original)).toEqual([])
  expect(h.imageBlobs()[0]).toBe(h.secondThumbnail.id)
  const settled=h.frames.length
  release()
  await settleThumbnails()
  expect(h.pushes(h.thumbBytes)).toEqual([])
  expect(h.frames.slice(settled).filter(frame=>frame.startsWith('\x1b_tsp;f;')||frame.startsWith('\x1b_tsp;b;'))).toEqual([])
  expect(h.nodes().filter(node=>node.props.role==='omp.reads.image').map(node=>node.props.blob)).toEqual([h.secondOriginalBlobId])
  h.dirty('a')
  await settleThumbnails()
  expect(h.frames.slice(settled).filter(frame=>frame.startsWith('\x1b_tsp;f;')||frame.startsWith('\x1b_tsp;b;'))).toEqual([])
  expect(h.originalLoads).toEqual([])
 }finally{h.close();if(previous===undefined)delete process.env.TERN_BLOB_DIR;else process.env.TERN_BLOB_DIR=previous}
})
test('worker thumbnails wait for image capability and load once it is negotiated',async()=>{
 const previous=process.env.TERN_BLOB_DIR
 delete process.env.TERN_BLOB_DIR
 const h=workerThumbnailHarness({surface:'acp',screen:false})
 try{
  h.p.input(Buffer.from(apc('r',{r:'hello',kinds:['md','col'],credits:100})))
  await h.open('a')
  await settleThumbnails()
  expect(h.thumbLoads).toEqual([])
  expect(h.originalLoads).toEqual([])
  expect(h.nodes().some(node=>node.props.role==='omp.reads.images'||node.props.role==='omp.reads.image')).toBe(false)
  h.p.input(Buffer.from(apc('r',{r:'hello',kinds:['md','col','image'],credits:100})))
  await waitForThumbnail(()=>h.nodes().some(node=>node.props.role==='omp.reads.image'&&node.props.blob===h.originalBlobId))
  expect(h.thumbLoads).toHaveLength(1)
  expect(h.originalLoads).toEqual([])
 }finally{h.close();if(previous===undefined)delete process.env.TERN_BLOB_DIR;else process.env.TERN_BLOB_DIR=previous}
})
for(const mode of workerReadPreviewModes)for(const grouped of [false,true])test(`worker ${mode.surface} ${mode.screen?'screen':'inline'} ${grouped?'grouped':'single'} read-only thumbnail opens preserve originals and toast unavailable ones`,async()=>{
 const previous=process.env.TERN_BLOB_DIR
 delete process.env.TERN_BLOB_DIR
 const ready=async(h:ReturnType<typeof workerThumbnailHarness>)=>{
  await h.open('a')
  const paths=grouped?[h.abs,h.secondAbs]:[h.abs]
  await waitForThumbnail(()=>{
   h.ack()
   return h.nodes().filter(node=>node.props.role==='omp.reads.image').length===paths.length
  })
  await settleThumbnails()
  h.ack()
  return expectReadGallery(h,paths,[h.thumbnail.id,h.secondThumbnail.id]).at(-1)!
 }
 try{
  const available=workerThumbnailHarness(mode,{readOnly:true,grouped})
  try{
   const link=await ready(available)
   const target=grouped?available.secondAbs:available.abs
   available.click(link.sender,link.action)
   await waitForThumbnail(()=>available.opened.length===1)
   expect(available.opened).toEqual([target])
   available.click(link.sender,'orch.read.open',link.id)
   available.p.exitWorkerChat()
   await settleThumbnails()
   expect(available.opened).toEqual([target])
   expect(available.actions).toEqual([])
   expect(available.originalLoads).toEqual([])
  }finally{available.close()}
  const missing=workerThumbnailHarness(mode,{readOnly:true,missingOriginal:true,grouped})
  try{
   const link=await ready(missing)
   missing.click(link.id,link.action)
   await settleThumbnails()
   expect(missing.nodes().some(node=>node.k==='toast')).toBe(false)
   if(grouped)missing.click(link.sender,'orch.read.open',link.id)
   else missing.click(link.sender,link.action)
   await waitForThumbnail(()=>missing.nodes().some(node=>node.k==='toast'))
   const toast=missing.nodes().find(node=>node.k==='toast')!
   expect(toast.props.text).toBe('Original image changed or unavailable')
   expect(toast.props.sub).toBe(basename(grouped?missing.secondAbs:missing.abs))
   expect(JSON.stringify(toast.props)).not.toContain(missing.dir)
   expect(missing.opened).toEqual([])
   expect(missing.actions).toEqual([])
   expect(missing.originalLoads).toEqual([])
  }finally{missing.close()}
 }finally{if(previous===undefined)delete process.env.TERN_BLOB_DIR;else process.env.TERN_BLOB_DIR=previous}
})
test('production worker thumbnail GET validates hash/mime and returns bounded bytes without paths',async()=>{
 const thumbBytes=encodePng(new Uint8Array([7,0,0,255]),1,1)
 const hash=createHash('sha256').update(thumbBytes).digest('hex')
 const calls:{path:string;body:unknown}[]=[]
 let response:Response|undefined
 const p=new TspProxy({workers:()=>[],action(){}},()=>{})
 const bridge=createTrayBridge({pane:'pane',sourceAgent:'codex',proxy:()=>p,onWorkers(){},isReadOnly:()=>false,
  request:(path:string,body:unknown)=>{calls.push({path,body});return Promise.resolve(response)}})
 const thumbnail:WorkerThumbnail={id:hash,mime:'image/png',width:800,height:600,sourceHash:'a'.repeat(64),path:'C:\\private\\original.png'}
 response=new Response(thumbBytes,{status:200})
 expect(await bridge.loadThumbnail('w_a b',thumbnail)).toEqual(thumbBytes)
 expect(calls).toEqual([{path:`/api/workers/${encodeURIComponent('w_a b')}/thumbnail?hash=${hash}`,body:undefined}])
 expect(calls[0].path).not.toContain('private')
 response=new Response(new Uint8Array(),{status:200})
 expect(await bridge.loadThumbnail('w',thumbnail)).toBeUndefined()
 response=new Response('missing',{status:404})
 expect(await bridge.loadThumbnail('w',thumbnail)).toBeUndefined()
 calls.length=0
 expect(await bridge.loadThumbnail('w',{...thumbnail,id:'not-a-hash'})).toBeUndefined()
 expect(await bridge.loadThumbnail('w',{...thumbnail,mime:'text/html'})).toBeUndefined()
 expect(calls).toEqual([])
})
test('worker thumbnail controller rejects bytes that do not match the hash',async()=>{
 const previous=process.env.TERN_BLOB_DIR
 delete process.env.TERN_BLOB_DIR
 const h=workerThumbnailHarness({surface:'acp',screen:false},{wrongThumbnail:true})
 try{
  await h.open('a')
  await waitForThumbnail(()=>h.thumbLoads.length>0,20)
  await settleThumbnails()
  expect(h.thumbLoads).toEqual([{workerId:'a',thumbnail:h.thumbnail}])
  expect(h.nodes().some(node=>node.props.role==='omp.reads.image'||node.props.role==='omp.reads.images')).toBe(false)
  expect(h.pushes(h.thumbBytes)).toEqual([])
  expect(h.originalLoads).toEqual([])
 }finally{h.close();if(previous===undefined)delete process.env.TERN_BLOB_DIR;else process.env.TERN_BLOB_DIR=previous}
})
for(const mode of workerReadPreviewModes.filter(mode=>mode.screen))test(`worker ${mode.surface} screen toast waits for pending credit and renders after ACK`,async()=>{
 const previous=process.env.TERN_BLOB_DIR
 delete process.env.TERN_BLOB_DIR
 const h=workerThumbnailHarness(mode,{missingOriginal:true})
 try{
  const surfaceId=await h.open('a')
  await waitForThumbnail(()=>h.nodes().some(node=>node.props.role==='omp.reads.image'),20)
  h.ack()
  await settleThumbnails()
  h.p.input(Buffer.from(apc('r',{r:'hello',features:['inline','tray','dock'],credits:1})))
  const [link]=expectReadGallery(h,[h.abs],[h.thumbnail.id])
  const before=h.frames.length
  h.p.input(Buffer.from(oscEvent({sf:surfaceId,ev:'edit',id:'orch.worker.input.a',text:'x',from:0,to:0,cursor:1})))
  expect(h.frames.length).toBe(before+1)
  const blocked=h.frames.length
  h.click(link.sender,link.action)
  await waitForThumbnail(()=>h.p['screenToastOps'].length>0,20)
  expect(h.frames.length).toBe(blocked)
  expect(h.nodes().some(node=>node.k==='toast')).toBe(false)
  h.ack()
  expect(h.frames.length).toBe(blocked+1)
  const toast=h.nodes().find(node=>node.k==='toast')!
  expect(toast.props).toMatchObject({text:'Original image changed or unavailable',sub:basename(h.abs)})
  expect(JSON.stringify(toast.props)).not.toContain(h.dir)
  expect(h.frames.at(-1)).toContain('orch.screen.toast.')
 }finally{h.close();if(previous===undefined)delete process.env.TERN_BLOB_DIR;else process.env.TERN_BLOB_DIR=previous}
})
test('worker views resolve existing question-only ACP answers without a wake',async()=>{
 const {p,injected}=setup([{...w(workerId,'running'),name:'InspectorNaming'}],async id=>({
  ...screenDetail(id),questions:[{id:'q_view',workerId:id,dispatchId:'d',question:'Ready?',status:'pending',createdAt:2}],
 }))
 const [tool]=acpOps(p,1,[['add','reply','main',null,{id:'reply',k:'tool',p:{
  title:'tern-orchestration/reply_to_worker',target:'question_id=q_view, answer="Ready"',
 }}]])
 expect(tool[4].p).toMatchObject({title:'Reply to worker',target:'q_view · Ready'})
 await p.openWorkerChat(workerId)
 expect(injected.flatMap(frameOps)).toContainEqual(['set','reply',{target:'InspectorNaming · Ready'}])
})

test('closing a fallback worker releases the keyboard and restores a kept surface before adoption',async()=>{
 for(const keep of [undefined,true,false]){
  const {p,injected}=setup([w('a','running')],async id=>screenDetail(id))
  acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col',c:[
   {id:'saved',k:'md',p:{text:'Coordinator turn',role:'omp.assistant'}},
   {id:'collapsed',k:'md',p:{hidden:true}},
  ]}],composerMount])
  await p.openWorkerChat('a')
  const rows=injected.flatMap(frameOps).filter(([op,id])=>op==='add'&&id.startsWith('orch.chat.'))
  expect(rows.length).toBeGreaterThan(0)
  expect(p.input(Buffer.from('\x1b[20'))).toHaveLength(0)
  const close=apc('x',{id:'acp',keep})
  const forwarded=Buffer.from(p.output(Buffer.from(close))).toString()
  expect(forwarded).toEndWith(close)
  expect(Buffer.from(p.input(Buffer.from('Main'))).toString()).toBe('Main')
  if(keep===false){expect(forwarded).toBe(close);continue}
  const restored=frameOps(forwarded.slice(0,-close.length))
  for(const [,id] of rows)expect(restored).toContainEqual(['del',id])
  expect(restored).toContainEqual(['del','orch.worker.line'])
  expect(restored).toContainEqual(['set','dock.composer.line',{hidden:false}])
  expect(restored).toContainEqual(['set','saved',{hidden:false}])
  expect(restored).toContainEqual(['set','collapsed',{hidden:true}])
  p.output(Buffer.from(apc('o',{id:'acp',adopt:true})))
  acpOps(p,2,[composerMount])
  expect(p.captureTranscript().map(turn=>turn.text)).toEqual(['Coordinator turn'])
  injected.length=0
  await p.openWorkerChat('a')
  expect(injected.join('')).toContain('Reply from a')
 }
})

test('two resets during a chunked child frame still remove worker rows and restore controls once',async()=>{
 const {p,injected}=setup([w('a','running')],async id=>screenDetail(id))
 acpOps(p,1,[composerMount,userPrompt('main.prompt','Coordinator')])
 await p.openWorkerChat('a')
 const rows=injected.flatMap(frameOps).filter(([op,id])=>op==='add'&&id.startsWith('orch.chat.'))
 expect(rows.length).toBeGreaterThan(0)
 const [first,last]=childChunks('f','reset',Buffer.from(JSON.stringify({sf:'acp',s:2,ops:[]})),9)
 injected.length=0
 expect(p.output(first)).toHaveLength(0)
 p.resetSession(false)
 p.resetSession()
 expect(injected).toHaveLength(0)
 p.output(last)
 const ops=injected.flatMap(frameOps)
 for(const [,id] of rows)expect(ops.filter(([op,row])=>op==='del'&&row===id)).toHaveLength(1)
 expect(ops).toContainEqual(['del','orch.worker.line'])
 expect(ops).toContainEqual(['set','main.prompt',{hidden:false}])
 expect(ops).toContainEqual(['set','dock.composer.line',{hidden:false}])
 expect(ops).toContainEqual(['focus','dock.composer.line.input'])
})

test('removing the viewed worker closes its screen and refreshes the coordinator tray',async()=>{
 const frames:string[]=[],workers=[w('a','done')]
 const p=new TspProxy({workers:()=>workers,action(){},workerView:async id=>screenDetail(id)},frame=>frames.push(frame))
 p.input(inlineHello)
 acpOps(p,1,[composerMount])
 await p.openWorkerChat('a')
 expect(mappedAck(p,2)).toBe(1)
 frames.length=0
 workers.length=0
 p.workersUpdated()
 expect(frames[0]).toStartWith('\x1b_tsp;x;')
 const tray=frameOps(frames[1]).find(([op,id])=>op==='add'&&id==='orch.tray')
 expect(tray[4].p.hidden).toBe(true)
 expect(tray[4].c).toEqual([])
})

test('a late session marker cannot leave replayed coordinator turns above a worker, even without inline screens',async()=>{
 for(const features of [['inline','dock'],['dock','tray'],[]]){
  const frames:string[]=[]
  const tracker=new SessionIdentityTracker('agy',()=>proxy.resetSession())
  const proxy=new TspProxy({workers:()=>[w('a','running')],workerView:async id=>screenDetail(id),action(){}},s=>frames.push(s),tracker)
  proxy.input(Buffer.from(apc('r',{r:'hello',features})))
  acpOps(proxy,1,[['add','main','acp',null,{id:'main',k:'col',c:[
   {id:'replay',k:'md',p:{text:'Wave 2 coordinator reply'}},
   {id:'collapsed',k:'md',p:{hidden:true,text:'Already hidden'}},
  ]}],userPrompt('old','Wave 2 user prompt'),composerMount])
  expect(mappedAck(proxy,proxy.outS)).toBe(1)
  proxy.output(Buffer.from(`\x1b]1337;SetUserVar=tern_acp_session=${Buffer.from('agy:resumed').toString('base64')}\x07`))
  acpOps(proxy,2,[userPrompt('latest','Wave 5 prompt')])
  expect(mappedAck(proxy,proxy.outS)).toBe(2)
  expect(proxy.captureTranscript().map(t=>t.text)).toEqual(['Wave 5 prompt'])
  frames.length=0
  await proxy.openWorkerChat('a')
  const ops=frames.filter(s=>s.startsWith('\x1b_tsp;f;')).flatMap(frameOps)
  expect(frames.join('')).toContain('Reply from a')
  expect(frames.join('')).not.toContain('Wave 2')
  if(features.length){
   const open=JSON.parse(frames[0].slice(8,-2))
   expect(open).toMatchObject({mode:'screen',inline:true,chat:true})
   expect(frames.slice(1).every(s=>JSON.parse(s.slice(8,-2)).sf===open.id)).toBe(true)
   expect(ops.some(op=>op[1]==='old'||op[1]==='replay'||op[1]==='latest')).toBe(false)
   expect(acpOps(proxy,3,[userPrompt('new','Coordinator still working')])).toEqual([userPrompt('new','Coordinator still working')])
   proxy.exitWorkerChat()
   expect(frames.at(-1)).toBe(apc('x',{id:open.id}))
  }else{
   for(const id of ['old','replay','latest'])expect(ops).toContainEqual(['set',id,{hidden:true}])
   expect(mappedAck(proxy,proxy.outS)).toBeUndefined()
   proxy.exitWorkerChat()
   const restore=frameOps(frames.at(-1)!)
   expect(restore).toContainEqual(['set','old',{hidden:false}])
   expect(restore).toContainEqual(['set','collapsed',{hidden:true}])
  }
 }
})

test('worker screen isolates acknowledgments, drafts, late events, coordinator wakes and worker switches',async()=>{
 const frames:string[]=[],sent:string[]=[]
 const p=new TspProxy({workers:()=>[w('a','running'),w('b','running')],workerView:async id=>screenDetail(id),
  sendWorker:(id,text)=>sent.push(`${id}:${text}`),action(){}},s=>frames.push(s))
 p.input(inlineHello)
 acpOps(p,1,[composerMount])
 frames.length=0
 await p.openWorkerChat('a')
 const sf=JSON.parse(frames[0].slice(8,-2)).id
 const send=(ev:object)=>p.input(oscEvent({sf,...ev}))
 const dock=frameOps(frames[2]).find(op=>op[1]==='dock')![4]
 const composer=dock.c.at(-1)
 expect(composer.p).toMatchObject({role:'omp.editor',composerPart:'composer',markdown:true,foldUnfocused:true})
 const input=composer.c[1].c[0]
 expect(input).toMatchObject({k:'editor',p:{sendable:false,readonly:false}})
 expect(send({ev:'edit',id:input.id,text:'check',from:0,to:0,cursor:5})).toHaveLength(0)
 expect(p.input(Buffer.from(' now'))).toHaveLength(0)
 expect(frames.join('')).not.toContain('check now')
 expect(p.input(oscAck(2,sf))).toHaveLength(0)
 expect(frameOps(frames.at(-1)!)).toContainEqual(['set',input.id,{text:'check now',cursor:9}])
 expect(mappedAck(p,1)).toBe(1)
 const text=`Worker ${workerId} done: Update`
 expect(Buffer.from(send({ev:'send',id:input.id,text}))).toEqual(oscEvent({sf:'acp',ev:'send',id:'dock.composer.line.input',text}))
 expect(p.input(oscEvent({sf:'acp',ev:'send',id:input.id,text:'wrong surface'}))).toHaveLength(0)
 const button=composer.c[2].c.at(-1)
 expect(send({ev:'action',act:button.p.actions.click,id:button.id})).toHaveLength(0)
 expect(sent).toEqual(['a:check now'])
 frames.length=0
 await p.openWorkerChat('b')
 expect(frames[0]).toBe(apc('x',{id:sf}))
 const next=JSON.parse(frames[1].slice(8,-2)).id
 expect(next).not.toBe(sf)
 expect(frames.join('')).toContain('Reply from b')
 expect(frames.join('')).not.toContain('Reply from a')
 expect(send({ev:'send',id:input.id,text:'late'})).toHaveLength(0)
 expect(p.input(oscEvent({sf:next,ev:'action',id:'orch.composer.exit',act:'orch.exit_worker'}))).toHaveLength(0)
 expect(frames.at(-1)).toBe(apc('x',{id:next}))
 expect(sent).toEqual(['a:check now'])
 expect(Buffer.from(p.input(Buffer.from('coordinator'))).toString()).toBe('coordinator')
})

test('gone releases a native screen and closes an evicted worker screen without reopening it',()=>{
 const {p,injected}=setup([w('a','running')])
 p.input(inlineHello)
 acpOps(p,1,[composerMount])
 p.output(Buffer.from(apc('o',{id:'native',mode:'screen'})))
 const native=oscEvent({ev:'gone',sf:'native'})
 expect(Buffer.from(p.input(native))).toEqual(native)
 p.openWorkerChat('a')
 const sf=tspFrameBody(injected.at(-1)!).sf
 expect(sf).toStartWith('orch.worker.screen.')
 injected.length=0
 expect(p.input(oscEvent({ev:'gone',sf}))).toHaveLength(0)
 p.workersUpdated()
 expect(injected).toEqual([])
 expect(Buffer.from(p.input(Buffer.from('main'))).toString()).toBe('main')
})

test('worker screens mirror native card order and route mixed batches back to the underlying tray',async()=>{
 const frames:string[]=[],actions:any[]=[]
 const p=new TspProxy({workers:()=>[w('w_a','running'),w('w_b','stopped')],workerView:async id=>screenDetail(id),action:(a,v)=>actions.push([a,v])},s=>frames.push(s))
 p.input(inlineHello)
 ompOpen(p)
 ompOps(p,1,[...ompMount,['set','dock/3~1',{batch:true}],
  ['add','settled','dock/3~1',null,{id:'settled',k:'col',p:{role:'omp.tray.card',item:'done',ref:'done',status:'done',count:3}}],
  ['add','native','dock/3~1','settled',{id:'native',k:'col',p:{role:'omp.tray.card',ref:'sub',status:'running'}}]])
 frames.length=0
 await p.openWorkerChat('w_a')
 const sf=JSON.parse(frames[0].slice(8,-2)).id
 const ui=wireTree()
 for(const frame of frames)if(frame.startsWith('\x1b_tsp;f;'))ui.apply(frameOps(frame))
 expect(ui.props('orch.tray')).toMatchObject({batch:true,readonly:false})
 expect(ui.children('orch.tray')).toEqual(['native','orch.tray.w_a','settled'])
 expect(ui.props('settled')?.count).toBe(4)
 const peek={ev:'action',id:'orch.tray',act:'tray.peek',value:'done'}
 expect(p.input(oscEvent({sf,...peek}))).toEqual(ompEvent({...peek,id:'dock/3~1'}))
 const batch={ev:'action',id:'orch.tray',act:'tray.batch.stop',value:'["sub","w_a"]'}
 expect(p.input(oscEvent({sf,...batch}))).toEqual(ompEvent({...batch,id:'dock/3~1',value:'["sub"]'}))
 expect(actions).toEqual([['tray.stop','w_a']])
})

test('native omp cards remain reachable from an external worker screen and session changes close it',async()=>{
 const frames:string[]=[]
 const p=new TspProxy({workers:()=>[w('a','running')],workerView:async id=>screenDetail(id),action(){}},s=>frames.push(s))
 p.input(inlineHello)
 ompOpen(p)
 ompOps(p,1,[...ompMount,['add','native','dock/3~1',null,{id:'native',k:'col',p:{role:'omp.tray.card',ref:'native-agent'}}]])
 frames.length=0
 await p.openWorkerChat('a')
 const sf=JSON.parse(frames[0].slice(8,-2)).id
 expect(frames.join('')).toContain('native-agent')
 const native={ev:'action',id:'orch.tray',act:'tray.open',value:'native-agent'}
 expect(Buffer.from(p.input(oscEvent({sf,...native})))).toEqual(oscEvent({sf:ompSurface,...native,id:'dock/3~1'}))
 expect(frames.at(-1)).toBe(apc('x',{id:sf}))
 frames.length=0
 await p.openWorkerChat('a')
 const second=JSON.parse(frames[0].slice(8,-2)).id
 p.resetSession()
 expect(frames).toContain(apc('x',{id:second}))
 expect(p.input(oscAck(2,second))).toHaveLength(0)
 expect(Buffer.from(p.input(Buffer.from('main'))).toString()).toBe('main')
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
 a.worker.cwd='C:\\workspace\\project'
 const{p,injected}=setup([{...w('a','done'),mode:'full-access',contextPct:3},w('b','done'),w(workerId,'done')],async id=>id==='a'?a:b)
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
  id:'orch.worker.input.a',k:'editor',p:{text:'',cursor:0,maxLines:18,readonly:false,sendable:false,placeholder:'Message a'}
 }]})
 const bar=opened.find(op=>op[0]==='add'&&op[1]==='orch.worker.bar')!
 expect(bar.slice(2,4)).toEqual(['dock.composer','dock.composer.line'])
 expect(focus[4].c[1].p.text).toContain('3% context')
 expect(focus[4].c[2].p).toMatchObject({text:'Back to Main',composerPart:'exit',actions:{click:'orch.exit_worker'}})
 expect(bar[4].p).toMatchObject({role:'omp.composer.bar',composerPart:'bar',responsive:true})
 const [model,extras,send]=bar[4].c
 expect(model.p.composerPart).toBe('model')
 expect(model.p.actions).toBeUndefined()
 expect(model.c).toMatchObject([{k:'icon',p:{name:'provider:openai'}},{p:{text:'GPT-5.4'}},{p:{text:'xhigh',composerPart:'effort'}}])
 expect(extras).toMatchObject({k:'status',p:{composerPart:'extras',grow:1},c:[{p:{text:'full-access',icon:'shield'}}]})
 expect(extras.c[0].p.actions).toBeUndefined()
 expect(opened.find(op=>op[0]==='add'&&op[1]==='orch.worker.cwd')?.[4].p).toMatchObject({text:'project',icon:'folder',title:a.worker.cwd})
 expect(send).toMatchObject({k:'kbd',p:{role:'omp.composer.send',keys:['enter'],actions:{click:'orch.worker_send=a'}}})
 expect(opened.indexOf(focus)).toBeLessThan(opened.indexOf(line))
 expect(opened.indexOf(line)).toBeLessThan(opened.indexOf(bar))
 expect(opened).toContainEqual(['focus','orch.worker.input.a'])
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
 expect(switched).toContainEqual(['focus','orch.worker.input.b'])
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

test('raw worker keys edit and submit locally in steer or queue mode',()=>{
 const{p,injected,workers,sent,actions}=setup([w('a','running'),w('b','done')])
 acpOps(p,1,[composerMount])
 p.openWorkerChat('a')
 const opened=frameOps(injected.at(-1)!)
 const line=opened.find(op=>op[1]==='orch.worker.line')![4]
 expect(line.c[0].p.placeholder).toBe('Message a')
 const bar=opened.find(op=>op[1]==='orch.worker.bar')![4]
 expect(bar.c.at(-2)).toMatchObject({k:'icon',p:{name:'stop',actions:{click:'tray.stop=a'}}})
 expect(bar.c.at(-1).p.actions.click).toBe('orch.worker_send=a')
 let input='orch.worker.input.a'
 const key=(bytes:string|Uint8Array,text?:string,cursor?:number)=>{
  expect(p.input(typeof bytes==='string'?Buffer.from(bytes):bytes)).toHaveLength(0)
  if(text!==undefined)expect(frameOps(injected.at(-1)!)).toContainEqual(['set',input,{text,cursor}])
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
 expect(sent).toEqual([['a','paste\n\n\n\nx🧪','steer']])
 key('  \r','  ',2)
 expect(sent).toHaveLength(1)
 key('\x15','',0)
 key('a draft','a draft',7)
 key('\x1b[99;5u')
 expect(actions).toEqual([['tray.stop','a']])
 p.openWorkerChat('b')
 input='orch.worker.input.b'
 key(' b draft ',' b draft ',9)
 p.openWorkerChat('a')
 input='orch.worker.input.a'
 const restored=frameOps(injected.at(-1)!).find(op=>op[0]==='add'&&op[1]==='orch.worker.line')!
 expect(restored[4].c[0].p).toMatchObject({text:'a draft',cursor:7})
 workers[0].status='done';p.workersUpdated()
 const updated=injected.flatMap(frameOps)
 expect(updated).toContainEqual(['del','orch.worker.stop'])
 expect(updated.find(op=>op[0]==='set'&&op[1]==='orch.worker.send')?.[2].actions.menu).toBeUndefined()
 key('\x03','',0)
 p.openWorkerChat('b')
 input='orch.worker.input.b'
 key('\x1b[13;28;13;1;0;1_\x1b[13;28;13;0;0;1_','',0)
 expect(sent.at(-1)).toEqual(['b','b draft','queue'])
 expect(sent).toHaveLength(2)
 key('ab\x1b[37;75;0;1;256;1_\x1b[13;28;13;1;16;1_','a\nb',2)
})

test('worker switches isolate delayed sends, menu actions and split paste; interruption is explicit',()=>{
 const {p,injected,sent}=setup([{...w('a','running'),agent:'agy'},{...w('b','running'),agent:'claude'},w('c','queued')])
 acpOps(p,1,[composerMount])
 const open=(id:string)=>{
  p.openWorkerChat(id)
  const ops=frameOps(injected.at(-1)!)
  return ops.find(op=>op[0]==='add'&&op[1]==='orch.worker.bar')![4].c.at(-1).p.actions
 }
 const a=open('a')
 expect(p.input(Buffer.from('first\r\x1b[200~unfinished'))).toHaveLength(0)
 const b=open('b')
 expect(p.input(Buffer.from(' paste\x1b[201~second'))).toHaveLength(0)
 for(const act of [a.click,a.menu[0].id])expect(p.input(oscEvent({ev:'action',id:'orch.worker.send',act}))).toHaveLength(0)
 expect(p.input(oscEvent({ev:'send',id:'orch.worker.input.a',text:'stale'}))).toHaveLength(0)
 expect(p.input(oscEvent({ev:'edit',id:'orch.worker.input.a',from:0,to:0,text:'late',cursor:4}))).toHaveLength(0)
 expect(p.input(Buffer.from('\rurgent'))).toHaveLength(0)
 expect(p.input(oscEvent({ev:'action',id:'orch.worker.send',act:b.menu[1].id}))).toHaveLength(0)
 open('c')
 expect(p.input(Buffer.from('third\r'))).toHaveLength(0)
 expect(sent).toEqual([['a','first','steer'],['b','second','steer'],['b','urgent','interrupt'],['c','third','queue']])
})

test('reset and exit discard fragmented local sends and keypad sequences without leaking their tails',()=>{
 for(const reset of [true,false])for(const [frame,split] of [
  [oscEvent({ev:'send',sf:'acp',id:'dock.composer.line.input',text:'private draft'}).toString(),2],
  ['\x1b[57414u',2],['\x1b\x1b[13u',1],['\x1b\x1b[13u',2],
 ] as const){
  const {p,sent,actions}=setup([w('a','running')])
  acpOps(p,1,[composerMount])
  p.openWorkerChat('a')
  const input=(s:string)=>Buffer.from(p.input(Buffer.from(s),true)).toString()
  expect(input(frame.slice(0,split))).toBe('')
  if(reset)p.resetSession()
  else p.exitWorkerChat()
  for(const ch of frame.slice(split))expect(input(ch)).toBe('')
  expect(input('coordinator\r')).toBe('coordinator\r')
  expect(sent).toEqual([])
  expect(actions).toEqual([])
 }
})

test('discarded worker escape and OSC continuations stay private beyond both timeouts',()=>{
 vi.useFakeTimers()
 try{
  for(const reset of [true,false])for(const [frame,split] of [
   [oscEvent({ev:'send',id:'dock.composer.line.input',text:'private draft'}).toString(),2],
   [oscEvent({ev:'send',id:'dock.composer.line.input',text:'private draft'}).toString().slice(0,-2)+'\x07',1],
   ['\x1b]0;private draft\x07',2],['\x1b]5522;type=read:status=DATA;YWJj\x1b\\',15],
   ['\x1b[57414u',1],['\x1bOM',1],['\x1b\x1b[13u',2],
  ] as const){
   const {p,sent,actions}=setup([w('a','running')])
   acpOps(p,1,[composerMount])
   p.openWorkerChat('a')
   const input=(s:string)=>Buffer.from(p.input(Buffer.from(s),true)).toString()
   expect(input(frame.slice(0,split))).toBe('')
   if(reset)p.resetSession()
   else p.exitWorkerChat()
   vi.advanceTimersByTime(2060)
   expect(input(frame.slice(split,-1))).toBe('')
   vi.advanceTimersByTime(2060)
   expect(input(frame.slice(-1)+'main\r')).toBe('main\r')
   expect(sent).toEqual([])
   expect(actions).toEqual([])
  }
 }finally{vi.useRealTimers()}
})

test('worker paste prefixes stay local through a switch, exit or reset until the end marker',()=>{
 const start='\x1b[200~'
 for(const split of [1,4])for(const target of ['worker','main','reset','close']){
  const {p,sent,actions}=setup([w('a','running'),w('b','running')])
  acpOps(p,1,[composerMount]);p.openWorkerChat('a')
  const input=(data:string)=>p.input(Buffer.from(data),true)
  expect(input(start.slice(0,split))).toHaveLength(0)
  if(target==='worker')p.openWorkerChat('b')
  else if(target==='main')p.exitWorkerChat()
  else if(target==='reset')p.resetSession()
  else p.output(Buffer.from(apc('x',{id:'acp'})))
  for(const ch of start.slice(split))expect(input(ch)).toHaveLength(0)
  expect(input('private\r\x03tail\x1b[20')).toHaveLength(0)
  expect(input('1~next\r')).toEqual(Buffer.from(target==='worker'?'':'next\r'))
  expect(sent).toEqual(target==='worker'?[['b','next','steer']]:[])
  expect(actions).toEqual([])
 }
})

test('a surface close preserves a split worker paste terminator after a session reset',()=>{
 const {p,sent,actions}=setup([w('a','running')])
 acpOps(p,1,[composerMount]);p.openWorkerChat('a')
 const input=(data:string)=>p.input(Buffer.from(data),true)
 expect(input('\x1b[20')).toHaveLength(0)
 p.resetSession()
 expect(input('0~private\x1b')).toHaveLength(0)
 p.output(Buffer.from(apc('x',{id:'acp'})))
 expect(input('[201~next')).toEqual(Buffer.from('next'))
 expect(sent).toEqual([])
 expect(actions).toEqual([])
})

test('a reset abandons an incomplete worker paste prefix on the first unrelated key',()=>{
 for(const prefix of ['\x1b[','\x1b[2','\x1b[20','\x1b[200']){
  const {p}=setup([w('a','running')])
  acpOps(p,1,[composerMount]);p.openWorkerChat('a')
  expect(p.input(Buffer.from(prefix),true)).toHaveLength(0)
  p.resetSession()
  const partial='\x1b[200'.slice(prefix.length)
  expect(p.input(Buffer.from(partial),true)).toHaveLength(0)
  expect(p.input(Buffer.from('Main\r'),true)).toEqual(Buffer.from(partial+'Main\r'))
 }
})

test('leaving a worker after ESC keeps OSC replies intact and discards an unfinished Alt+Enter',()=>{
 const {p,actions}=setup([w('a','running')])
 acpOps(p,1,[composerMount])
 const resize=oscEvent({ev:'resize',cols:100,rows:30}),next=Buffer.from('next\r')
 for(const [key,expected] of [[resize,Buffer.concat([resize,next])],[Buffer.from('\x1b\r'),next]]){
  p.openWorkerChat('a')
  expect(p.input(key.subarray(0,1),true)).toHaveLength(0)
  p.exitWorkerChat()
  expect(p.input(Buffer.concat([key.subarray(1),next]),true)).toEqual(expected)
 }
 expect(actions).toEqual([])
})

test('interrupted TSP OSC and APC frames drop before the next key and valid frame at every split',()=>{
 const unfinished=Buffer.from('\x1b]877;tsp;e;'+JSON.stringify({ev:'resize',cols:1,rows:2,label:'💡'}),'utf8')
 const arrow=Buffer.from('\x1b[D')
 const valid=[
  Buffer.from('\x1b]877;tsp;e;'+JSON.stringify({ev:'resize',cols:100,rows:30,label:'💡'})+'\x1b\\','utf8'),
  Buffer.from('\x1b]877;tsp;e;'+JSON.stringify({ev:'resize',cols:100,rows:30,label:'💡'})+'\x07','utf8'),
  Buffer.from(apc('e',{ev:'resize',cols:100,rows:30,label:'💡'}),'utf8'),
 ]
 for(const frame of valid)for(const middle of [arrow,Buffer.alloc(0)]){
  const combined=Buffer.concat([unfinished,middle,frame])
  for(let split=0;split<=combined.length;split++){
   const {p}=setup([w('a','running')])
   acpOps(p,1,[composerMount])
   p.openWorkerChat('a')
   expect(p.input(Buffer.from('ab'),true)).toHaveLength(0)
   const out=Buffer.concat([p.input(combined.subarray(0,split),true),p.input(combined.subarray(split),true)])
   expect(out.equals(frame)).toBe(true)
   expect(p['state']('a').editor).toEqual({text:'ab',cursor:middle.length?1:2})
  }
 }
})

test('interrupted TSP frames inside a discarded paste stay private until the paste ends',()=>{
 const validOsc=Buffer.from('\x1b]877;tsp;e;'+JSON.stringify({ev:'resize',cols:100,rows:30,label:'💡'})+'\x1b\\','utf8')
 const discarded=Buffer.concat([
  Buffer.from('\x1b]877;tsp;e;'+JSON.stringify({ev:'resize',cols:1,rows:2,label:'💡'}),'utf8'),
  Buffer.from('\x1b[D'),
  Buffer.from('\x1b]877;tsp;e;'+JSON.stringify({ev:'resize',cols:3,rows:4,label:'💡'})+'\x07','utf8'),
  Buffer.from('\x1b_tsp;e;'+JSON.stringify({ev:'resize',cols:5,rows:6}),'utf8'),
  Buffer.from('\x1b[A'),
  Buffer.from(apc('e',{ev:'resize',cols:7,rows:8})),
  Buffer.from('private💡','utf8'),
 ])
 for(let split=0;split<=discarded.length;split++){
  const {p,actions}=setup([w('a','running')])
  acpOps(p,1,[composerMount])
  p.openWorkerChat('a')
  expect(p.input(Buffer.from('\x1b[200~'),true)).toHaveLength(0)
  p.resetSession()
  const out=Buffer.concat([p.input(discarded.subarray(0,split),true),p.input(discarded.subarray(split),true)])
  expect(out).toHaveLength(0)
  expect(p['cols']).toBeUndefined()
  expect(p['rows']).toBeUndefined()
  expect(actions).toEqual([])
  const tail=Buffer.concat([Buffer.from('\x1b[201~next\r'),validOsc])
  expect(p.input(tail,true)).toEqual(Buffer.concat([Buffer.from('next\r'),validOsc]))
  expect(p['cols']).toBe(100)
  expect(p['rows']).toBe(30)
 }
})

test('main Escape flushes to the child, but not inside paste or after a surface close',()=>{
 const writes:string[]=[]
 const p=new TspProxy({workers:()=>[],action(){},writeChild:data=>writes.push(data)},()=>{})
 const input=(data:string)=>Buffer.from(p.input(Buffer.from(data),true)).toString()
 vi.useFakeTimers()
 try{
  expect(input('main\x1b')).toBe('main')
  vi.advanceTimersByTime(29)
  expect(writes).toEqual([])
  vi.advanceTimersByTime(1)
  expect(writes).toEqual(['\x1b'])
  const paste='\x1b[200~'+'x'.repeat(17000)+'\x1b]5522;literal\x1b'
  const first=input(paste)
  vi.advanceTimersByTime(2100)
  expect(first+input('[201~')).toBe(paste+'[201~')
  input('\x1b')
  p.output(Buffer.from(apc('x',{id:'acp'})))
  vi.advanceTimersByTime(30)
  expect(writes).toEqual(['\x1b'])
 }finally{vi.useRealTimers()}
})

test('session reset abandons an oversized unterminated clipboard packet even with a partial ST',()=>{
 for(const suffix of ['','\x1b']){
  const {p}=setup([])
  const packet='\x1b]5522;'+'X'.repeat(256*1024)+suffix
  expect(p.input(Buffer.from(packet),true)).toHaveLength(0)
  expect(p['oversizedClipboard']).toBe(true)
  p.resetSession()
  expect(Buffer.from(p.input(Buffer.from('\rnext\r'),true)).toString()).toBe('\rnext\r')
  expect(p['oversizedClipboard']).toBe(false)
 }
})

test('OSC 5522 wire cap includes BEL and both bytes of a fragmented ST',()=>{
 const limit=256*1024
 for(const terminator of ['\x07','\x1b\\'])for(const extra of [0,1])for(const fragmented of [false,true]){
  const {p}=setup([])
  const body='\x1b]5522;'.padEnd(limit+extra-terminator.length,'x')
  const wire=body+terminator
  const parts=fragmented?[body.slice(0,1024),body.slice(1024),...terminator]:[wire]
  const output=Buffer.concat([...parts,'next'].map(chunk=>p.input(Buffer.from(chunk),true)))
  expect(output.length).toBe((extra?0:limit)+4)
  expect(output.equals(Buffer.from((extra?'':wire)+'next'))).toBe(true)
 }
})

test('oversized OSC 5522 packets release fragments and drain through BEL or split ST',()=>{
 for(const fragmented of [false,true]){
  const p=new TspProxy({workers:()=>[],action(){},writeChild(){}},()=>{})
  const input=(s:string)=>Buffer.from(p.input(Buffer.from(s),true)).toString()
  const packet='\x1b]5522;type=read:status=DATA:mime=aW1hZ2UvcG5n;'
  input(packet+'YQ==\x07')
  expect(p['mediaDrop'].pending).toBe(true)
  const part='x'.repeat(64*1024)
  if(fragmented){
   input(packet+part)
   for(let i=0;i<5;i++)expect(input(part)).toBe('')
  }else expect(input(packet+part.repeat(5))).toBe('')
  expect(p['inputBuf']).toBe('')
  expect(p['inputFragments']).toHaveLength(0)
  expect(p['mediaDrop'].pending).toBe(false)
  expect(input('discard\r\x1b[57414u')).toBe('')
  if(fragmented)expect(input('\x1b')).toBe('')
  expect(input((fragmented?'\\':'\x07')+'fresh\r')).toBe('fresh\r')
 }
})

test('entering a worker between clipboard DATA and DONE releases the coordinator submit queue',async()=>{
 const writes:string[]=[]
 const p=new TspProxy({workers:()=>[w('a','running')],action(){},writeChild:data=>writes.push(data)},()=>{})
 acpOps(p,1,[composerMount])
 const paste=pasteReply('image/png',encodePng(new Uint8Array(4),1,1))
 const split=paste.lastIndexOf('\x1b]5522;')
 p.input(Buffer.from(paste.slice(0,split)),true)
 expect(p['mediaDrop'].pending).toBe(true)
 await p.openWorkerChat('a')
 expect(p.input(Buffer.from(paste.slice(split)),true)).toHaveLength(0)
 p.exitWorkerChat()
 expect(p['mediaDrop'].pending).toBe(false)
 expect(Buffer.from(p.input(Buffer.from('main\r'),true)).toString()).toBe('main\r')
 expect(writes.join('')).not.toContain('status=DATA')
})

test('clipboard idle restarts on fragments, preserves split ST and abandons only the broken packet',()=>{
 const writes:string[]=[]
 const p=new TspProxy({workers:()=>[],action(){},writeChild:data=>writes.push(data)},()=>{})
 const input=(data:string)=>Buffer.from(p.input(Buffer.from(data),true)).toString()
 const packet='\x1b]5522;'+'x'.repeat(2048)
 vi.useFakeTimers()
 try{
  expect(input(packet)).toBe('')
  vi.advanceTimersByTime(1999)
  expect(input('more')).toBe('')
  vi.advanceTimersByTime(1999)
  expect(input('\x1b')).toBe('')
  vi.advanceTimersByTime(1999)
  expect(input('\\tail')).toBe(packet+'more\x1b\\tail')
  expect(writes).toEqual([])
  input(packet)
  input('more')
  vi.advanceTimersByTime(2000)
  expect(input('child')).toBe('child')
  input(packet+'\x1b')
  vi.advanceTimersByTime(2000)
  expect(writes).toEqual(['\x1b'])
  for(const key of ['\r','\x03','\x7f','\x1b[27;2;13~',oscEvent({ev:'resize',cols:90,rows:24}).toString()]){
   input(packet)
   input('more')
   expect(input(key+'next')).toBe(key+'next')
  }
 }finally{vi.useRealTimers()}
})

test('reconnect, session switch and surface reset drain only the interrupted clipboard packet',()=>{
 const writes:string[]=[]
 const p=new TspProxy({workers:()=>[],action(){},writeChild:data=>writes.push(data)},()=>{})
 const bridge=createTrayBridge({pane:'pane',sourceAgent:'codex',proxy:()=>p,onWorkers(){},request:()=>undefined,isReadOnly:()=>false})
 const input=(data:string)=>Buffer.from(p.input(Buffer.from(data),true)).toString()
 const packet='\x1b]5522;type=read:status=DATA;'+'YWJj'.repeat(512)
 vi.useFakeTimers()
 try{
  for(const reset of [()=>bridge.reset(false),()=>bridge.switchSession(),()=>p.resetSession(),()=>p.output(Buffer.from(apc('x',{id:'acp'})))]){
   for(const split of [1,4,packet.length]){
    expect(input(packet.slice(0,split))).toBe('')
    reset()
    expect(input(packet.slice(split)+'bGF0ZQ==\x1b\\next')).toBe('next')
   }
   expect(input(packet)).toBe('')
   expect(input('more')).toBe('')
   reset()
   expect(input('tail\x1b')).toBe('')
   reset()
   expect(input('\\next')).toBe('next')
   expect(input(packet+'\x1b')).toBe('')
   reset()
   expect(input('\\next')).toBe('next')
   expect(input(packet)).toBe('')
   reset()
   expect(input('tail\x07next')).toBe('next')
   expect(input(packet)).toBe('')
   reset()
   expect(input('tail\rnext')).toBe('\rnext')
   expect(input(packet+'\x1b')).toBe('')
   vi.advanceTimersByTime(1999)
   reset()
   vi.advanceTimersByTime(1)
   expect(input('next')).toBe('next')
  }
  expect(writes).toEqual([])
 }finally{vi.useRealTimers()}
})

for(const supportsImages of [true,false])test('changing workers drains a split clipboard '+(supportsImages?'capture':'discard')+' before routing later keys',()=>{
 const {p,sent,actions}=setup([{...w('a','running'),supportsImages},w('b','running')])
 acpOps(p,1,[composerMount])
 const packet='\x1b]5522;type=read:status=DATA;YQ'
 p.openWorkerChat('a')
 expect(p.input(Buffer.from(packet),true)).toHaveLength(0)
 p.openWorkerChat('b')
 expect(p.input(Buffer.from('==\x1b\\second\r'),true)).toHaveLength(0)
 expect(sent).toEqual([['b','second','steer']])
 p.openWorkerChat('a')
 expect(p.input(Buffer.from(packet+'==\x1b'),true)).toHaveLength(0)
 p.exitWorkerChat()
 expect(p.input(Buffer.from('\\main'),true)).toEqual(Buffer.from('main'))
 expect(actions).toEqual([])
})

for(const supportsImages of [true,false])test('worker clipboard recovery while '+(supportsImages?'capturing':'draining')+' keeps keys local',()=>{
 const {p,actions,sent}=setup([{...w('a','running'),supportsImages}])
 acpOps(p,1,[composerMount]);p.openWorkerChat('a')
 const input=(data:string)=>expect(p.input(Buffer.from(data),true)).toHaveLength(0)
 const packet='\x1b]5522;'+'x'.repeat(2048)
 vi.useFakeTimers()
 try{
  input('first'+packet)
  input('more')
  input('\r')
  input(packet)
  vi.advanceTimersByTime(2000)
  input('second\r')
  input('third'+packet+'\x1b')
  input('[27;2;13~line\r')
  expect(sent).toEqual([['a','first','steer'],['a','second','steer'],['a','third\nline','steer']])
  input(packet+'\x1b')
  vi.advanceTimersByTime(1999)
  expect(actions).toEqual([])
  vi.advanceTimersByTime(1)
  expect(actions).toEqual([['tray.stop','a']])
  input(packet+'\x1b')
  p.exitWorkerChat()
  vi.advanceTimersByTime(2000)
  expect(actions).toEqual([['tray.stop','a']])
  expect(Buffer.from(p.input(Buffer.from('child'),true)).toString()).toBe('child')
 }finally{vi.useRealTimers()}
})

test('fragmented worker keypad, Meta and functional reports never leak, submit or interrupt on unsupported keys',()=>{
 const {p,actions,sent,workers}=setup([w('a','running')])
 acpOps(p,1,[composerMount])
 p.openWorkerChat('a')
 const feed=(keys:string)=>{
  for(const byte of Buffer.from(keys))expect(p.input(Uint8Array.of(byte),true)).toHaveLength(0)
 }
 const ignored=['\x1b[13;33u','\x1b[13;9u','\x1b[97;33u','\x1b[57414;33u','\x1b[57414;1:3u','\x1b[13;1:3u',
  '\x1b[27;3u','\x1b[27;3;27~','\x1b[27;1:3u','\x1b[57454u','\x1b\x1b[13u',...Array.from({length:8},(_,i)=>'\x1b['+(57376+i)+'u')].join('')
 vi.useFakeTimers()
 try{
  for(const status of ['running','done'] as const){
   workers[0].status=status
   p.workersUpdated()
   feed('\x1b\x1b')
   vi.advanceTimersByTime(31)
   feed(ignored)
   expect(actions).toEqual([])
   expect(sent).toEqual([])
   expect(p['activeWorkerId']).toBe('a')
  }
  feed('draft'+ignored+'xx\x1b[8u\x1b[127u\x1b[57414;2uend\x1b[27;1;57455~')
  expect(sent).toEqual([])
  feed('\x1bOMnext\x1b[57414u')
  expect(sent).toEqual([['a','draft\nend\ue06f','queue'],['a','next','queue']])
  expect(actions).toEqual([])
 }finally{vi.useRealTimers()}
})

test('Alt+Escape timeout keeps only literal introducers and drops partial parameters',()=>{
 const {p,sent,actions}=setup([w('a','running')])
 acpOps(p,1,[composerMount])
 p.openWorkerChat('a')
 vi.useFakeTimers()
 try{
  for(const tail of ['[','O','[1;5']){
   for(const ch of '\x1b\x1b'+tail)expect(p.input(Buffer.from(ch),true)).toHaveLength(0)
   vi.advanceTimersByTime(31)
  }
  p.input(Buffer.from('x\r'))
  expect(sent).toEqual([['a','[Ox','steer']])
  expect(actions).toEqual([])
 }finally{vi.useRealTimers()}
})

test('streamed worker Escape waits for fragmented OSC and Kitty keys and interrupts once after 30 ms',()=>{
 const {p,actions,sent}=setup([w('a','running')])
 acpOps(p,1,[composerMount]);p.openWorkerChat('a')
 const input=(data:Uint8Array)=>Buffer.from(p.input(data,true))
 const resize=oscEvent({ev:'resize',cols:100,rows:30})
 expect(input(resize.subarray(0,1))).toHaveLength(0)
 expect(input(resize.subarray(1))).toEqual(resize)
 for(const code of [122,90]){
  input(Buffer.from('keep'))
  input(Buffer.from(' remove\x1b'))
  input(Buffer.from('['+code+';5u\r'))
 }
 expect(sent).toEqual([['a','keep','steer'],['a','keep','steer']])
 expect(actions).toEqual([])
 vi.useFakeTimers()
 try{
  input(Buffer.from('\x1b'))
  vi.advanceTimersByTime(29)
  expect(actions).toEqual([])
  vi.advanceTimersByTime(1)
  expect(actions).toEqual([['tray.stop','a']])
  input(Buffer.from('\x1b'))
  p.resetSession()
  vi.advanceTimersByTime(30)
  expect(actions).toEqual([['tray.stop','a']])
 }finally{vi.useRealTimers()}
})

test('a split after ESC within the key deadline preserves both worker and main OSC 877 ACKs',async()=>{
 const {p,actions,injected,sent}=setup([w('a','running')],async id=>screenDetail(id))
 p.input(inlineHello)
 acpOps(p,1,[composerMount])
 await p.openWorkerChat('a')
 const sf=tspFrameBody(injected.at(-1)!).sf
 expect(sf).toStartWith('orch.worker.screen.')
 const input=(data:Uint8Array)=>Buffer.from(p.input(data,true))
 input(Buffer.from('draft'))
 const before=injected.length
 const ack=oscAck(2,sf)
 vi.useFakeTimers()
 try{
  expect(input(ack.subarray(0,1))).toHaveLength(0)
  vi.advanceTimersByTime(29)
  expect(input(ack.subarray(1))).toHaveLength(0)
  expect(actions).toEqual([])
  expect(injected).toHaveLength(before+1)
  expect(frameOps(injected.at(-1)!)).toContainEqual(['set','orch.worker.input.a',{text:'draft',cursor:5}])
  const mainAck=oscAck(2)
  expect(input(mainAck.subarray(0,1))).toHaveLength(0)
  vi.advanceTimersByTime(29)
  expect(input(mainAck.subarray(1))).toEqual(oscAck(1))
  vi.advanceTimersByTime(30)
 }finally{vi.useRealTimers()}
 input(Buffer.from('\x1b\\\r'))
 expect(actions).toEqual([])
 expect(sent).toEqual([['a','draft','steer']])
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
 expect(frameOps(injected.at(-1)!)).toEqual([['set','orch.worker.input.a',{text:'',cursor:0}]])
 expect(p.input(Buffer.from('\x1b[27uignored\r'))).toHaveLength(0)
 expect(frameOps(injected.at(-1)!)).toContainEqual(['focus','dock.composer.line.input'])
 expect(Buffer.from(p.input(Buffer.from('\x1b'))).toString()).toBe('\x1b')
})

test('native steer, editor edit and send events target the opened worker while system events still pass through',()=>{
 const{p,injected,sent}=setup([{...w('a','running'),name:'Audit'}])
 acpOps(p,1,[composerMount])
 const steer=oscEvent({ev:'action',id:'dock.agent',act:'agent.steer',item:'agent',value:'a'})
 expect(p.input(steer.subarray(0,5))).toHaveLength(0)
 expect(p.input(steer.subarray(5))).toHaveLength(0)
 const id='orch.worker.input.a'
 expect(frameOps(injected.at(-1)!)).toContainEqual(['focus',id])
 expect(p.input(oscEvent({ev:'edit',id,from:0,to:0,text:'a💡b',cursor:3}))).toHaveLength(0)
 expect(frameOps(injected.at(-1)!)).toEqual([['set',id,{text:'a💡b',cursor:3}]])
 const count=injected.length
 expect(p.input(oscEvent({ev:'edit',id,from:1,to:3,text:'stale',cursor:6,len:3}))).toHaveLength(0)
 expect(injected).toHaveLength(count+1)
 expect(frameOps(injected.at(-1)!)).toEqual([['set',id,{text:'a💡b',cursor:3}]])
 expect(p.input(oscEvent({ev:'edit',id,from:1,to:3,text:'x',cursor:2,len:4}))).toHaveLength(0)
 expect(frameOps(injected.at(-1)!)).toEqual([['set',id,{text:'axb',cursor:2}]])
 expect(p.input(oscEvent({ev:'send',id,text:' direct message '}))).toHaveLength(0)
 expect(frameOps(injected.at(-1)!)).toEqual([['set',id,{text:'',cursor:0}]])
 expect(p.input(oscEvent({ev:'edit',id,from:0,to:0,text:'clicked send',cursor:12}))).toHaveLength(0)
 expect(p.input(oscEvent({ev:'action',id:'orch.worker.send',act:'orch.worker_send=a'}))).toHaveLength(0)
 expect(sent).toEqual([['a','direct message','steer'],['a','clicked send','steer']])
 const system=Buffer.concat(['resize','hello','theme','visible','features'].map(ev=>oscEvent({ev,id,cols:80,rows:24})))
 expect(Buffer.from(p.input(system))).toEqual(system)
 const ack=Buffer.from('\x1b]877;tsp;r;{"r":"ack","sf":"acp","s":2}\x1b\\')
 expect(Buffer.from(p.input(ack)).toString()).toContain('"s":1')
})

test('ACP jobs share native dock.jobs and return to a standalone strip when the parent disappears',()=>{
 const jobs=Array.from({length:4},(_,i)=>({id:String(i),sessionId:'s',kind:'terminal' as const,label:'Job '+i,
  startedAt:100,output:'',status:'running' as const,cancellable:false}))
 const injected:string[]=[]
 const p=new TspProxy({workers:()=>[],jobs:()=>jobs,action(){}},s=>{if(s.startsWith('\x1b_tsp;f;'))injected.push(s)})
 const take=()=>injected.splice(0).flatMap(frameOps)
 p.input(Buffer.from(apc('r',{r:'hello',features:['dock','jobs'],credits:100})))
 acpOps(p,1,[['add','dock.activity','dock',null,{id:'dock.activity',k:'row',p:{role:'omp.hud.activity'}}],composerMount])
 const standalone=take().find(op=>op[0]==='add'&&op[1]==='orch.hud.jobs')
 const ids=standalone[4].c.map((row:any)=>row.id)
 expect(ids).toHaveLength(4)
 expect(ids[3]).toBe('orch.jobs.more')
 acpOps(p,2,[['add','dock.jobs','dock','dock.composer',{id:'dock.jobs',k:'col',p:{role:'omp.hud.jobs'},c:[
  {id:'dock.jobs.shell',k:'row',p:{role:'omp.hud.job'}},
 ]}]])
 const merged=take()
 expect(merged).toContainEqual(['del','orch.hud.jobs'])
 expect(merged.filter(op=>op[0]==='add'&&op[2]==='dock.jobs').map(op=>op[1]).reverse()).toEqual(ids)
 expect(merged.some(op=>op[4]?.p?.role==='omp.hud.jobs')).toBe(false)
 jobs.pop()
 p.workersUpdated()
 expect(take()).toContainEqual(['del','orch.jobs.more'])
 acpOps(p,3,[['del','dock.jobs']])
 const fallback=take()
 expect(fallback.some(op=>op[0]==='del'&&ids.includes(op[1]))).toBe(false)
 const restored=fallback.find(op=>op[1]==='orch.hud.jobs')
 expect(restored.slice(0,4)).toEqual(['add','orch.hud.jobs','dock','orch.tray'])
 expect(restored[4].c.map((row:any)=>row.id)).toEqual(ids.slice(0,3))
})

test('worker chat routes coordinator sends and restores focus to the native nested ACP editor',()=>{
 const {p,injected,sent}=setup([w(workerId,'done')])
 const line='dock.composer.editor.line',id=line+'.input'
 acpOps(p,1,[['add','dock.composer','dock',null,{id:'dock.composer',k:'col',p:{role:'omp.composer'},c:[
  {id:'dock.composer.editor',k:'col',p:{role:'omp.editor'},c:[
   {id:line,k:'row',p:{role:'omp.composer.line'},c:[{id,k:'editor'}]},
  ]},
 ]}]])
 p.openWorkerChat(workerId)
 for(const text of [peerWake('Review requested'),`Worker ${workerId} done: Update`,'[Tern Handoff h_abc | from=codex | to=claude | turns=1/1 | omitted=0 | workers=1]\nContinue']){
  expect(Buffer.from(p.input(oscEvent({ev:'send',id:'orch.worker.input.'+workerId,text})))).toEqual(oscEvent({ev:'send',id,text}))
 }
 expect(sent).toEqual([])
 p.exitWorkerChat()
 expect(injected.flatMap(frameOps)).toContainEqual(['focus',id])
})

test('split coordinator wakes survive discarding a worker frame during reset or exit',async()=>{
 const coordinator='dock.composer.line.input'
 const messages=[peerWake('Review requested'),'Worker '+workerId+' done: Updated',
  '[Tern Handoff h_abc | from=codex | to=claude | turns=1/1 | omitted=0 | workers=1]\nContinue']
 for(const reset of [true,false])for(const text of [...messages,'local draft']){
  const {p,injected,sent}=setup([w(workerId,'done')])
  if(!reset)p.input(inlineHello)
  acpOps(p,1,[composerMount])
  await p.openWorkerChat(workerId)
  const sf=reset?'acp':tspFrameBody(injected.at(-1)!).sf
  const event={sf,ev:'send',id:reset?coordinator:'orch.worker.input.'+workerId,text}
  const frame=oscEvent(event)
  expect(p.input(frame.subarray(0,16),true)).toHaveLength(0)
  if(reset)p.resetSession(false)
  else p.exitWorkerChat()
  expect(p['discardLocalInput']).toBe(true)
  const forwarded=Buffer.from(p.input(frame.subarray(16),true))
  expect(forwarded).toEqual(text==='local draft'?Buffer.alloc(0):oscEvent({...event,sf:'acp',id:coordinator}))
  expect(sent).toEqual([])
  expect(Buffer.from(p.input(Buffer.from('next'))).toString()).toBe('next')
 }
})

test('broker wakes reach main through an addressed draft and discarded paste while similar worker prose stays local',()=>{
 const {p,sent}=setup([w(workerId,'done')])
 acpOps(p,1,[composerMount])
 p.dispatch('agent.steer='+workerId,{})
 const id='dock.composer.line.input',ev='send',text='Worker w_bad done: finished'
 const wake=oscEvent({ev,id,text})
 expect(Buffer.from(p.input(oscEvent({ev,id:'orch.to.input.'+workerId,text})))).toEqual(wake)
 p.openWorkerChat(workerId)
 const prose='Worker w_bad done with my draft'
 expect(p.input(oscEvent({ev,id:'orch.worker.input.'+workerId,text:prose}))).toHaveLength(0)
 expect(sent).toEqual([[workerId,prose,'queue']])
 p.input(Buffer.from('\x1b[200~private'),true)
 p.exitWorkerChat()
 const other=oscEvent({ev,id,text:'private'})
 expect(p.input(Buffer.concat([Buffer.from('more'),other,wake.subarray(0,8)]),true)).toHaveLength(0)
 expect(Buffer.from(p.input(Buffer.concat([wake.subarray(8),Buffer.from('end\x1b[201~next')]),true))).toEqual(Buffer.concat([wake,Buffer.from('next')]))
 expect(sent).toHaveLength(1)
})

test('subjectless and fallback broker wakes bypass worker drafts and discarded bracketed pastes',()=>{
 const {p,sent}=setup([w(workerId,'done')])
 acpOps(p,1,[composerMount])
 p.openWorkerChat(workerId)
 const messages=['done.','failed. Lost connection.','stopped. Cancelled.','asks: Ready?',
  'finished dispatch d_123abc without report_done. Saved excerpt.'].map(s=>'Worker '+workerId+' '+s)
 const main=(text:string)=>oscEvent({ev:'send',id:'dock.composer.line.input',text})
 for(const text of messages){
  const event=oscEvent({ev:'send',id:'orch.worker.input.'+workerId,text})
  expect(Buffer.from(p.input(event))).toEqual(main(text))
 }
 p.input(Buffer.from('\x1b[200~hidden'),true)
 p.exitWorkerChat()
 for(const text of messages)expect(Buffer.from(p.input(main(text),true))).toEqual(main(text))
 for(const text of ['Worker w_bad done with my draft','Worker w_bad done.md','Worker w_bad finished dispatch d_123 yesterday',
  'Worker w_bad finished dispatch no_id without report_done.'])expect(p.input(main(text),true)).toHaveLength(0)
 expect(Buffer.from(p.input(Buffer.from('\x1b[201~next'),true)).toString()).toBe('next')
 expect(sent).toEqual([])
})

test('coordinator sends pass through while a worker chat is open',()=>{
 const{p,sent}=setup([w(workerId,'done')])
 acpOps(p,1,[composerMount]);p.openWorkerChat(workerId)
 const coordinator='dock.composer.line.input'
 const wake={ev:'send',id:`orch.worker.input.${workerId}`,text:`Worker ${workerId} done: Review complete; details attached.`}
 expect(Buffer.from(p.input(oscEvent(wake)))).toEqual(oscEvent({...wake,id:coordinator}))
 const peer={...wake,text:peerWake('Review requested')}
 expect(Buffer.from(p.input(oscEvent(peer)))).toEqual(oscEvent({...peer,id:coordinator}))
 const external=oscEvent({ev:'send',id:coordinator,text:'Continue the review.'})
 expect(Buffer.from(p.input(external))).toEqual(external)
 expect(sent).toEqual([])
 expect(p.input(Buffer.from(wake.text+'\r'))).toHaveLength(0)
 expect(sent).toEqual([[workerId,wake.text,'queue']])
})

test('a fragmented coordinator paste passes literal OSC 877 actions and ACKs through byte-for-byte',()=>{
 const {p,actions}=setup([w('a','running')])
 acpOps(p,1,[composerMount])
 const paste=Buffer.concat([Buffer.from('\x1b[200~💡'),oscEvent({ev:'action',act:'tray.stop=a'}),
  Buffer.from([0xff]),oscAck(2),Buffer.from('\x1b[201~')])
 const output=Buffer.concat([...paste].map(byte=>p.input(Uint8Array.of(byte),true)))
 expect(actions).toEqual([])
 expect(output).toEqual(paste)
 expect(mappedAck(p,2)).toBe(1)
})

test('a partial worker paste remains local if its worker closes before the terminator',()=>{
 const{p}=setup([w('a','running')])
 acpOps(p,1,[composerMount]);p.openWorkerChat('a')
 expect(p.input(Buffer.from('\x1b[200~partial worker draft'))).toHaveLength(0)
 p.exitWorkerChat()
 expect(p.input(Buffer.from(' remaining bytes\x1b[201~'))).toHaveLength(0)
 expect(Buffer.from(p.input(Buffer.from('Main'))).toString()).toBe('Main')
})

test('a session reset discards a split worker paste without consuming the following coordinator input',()=>{
 const{p}=setup([w('a','running')])
 acpOps(p,1,[composerMount]);p.openWorkerChat('a')
 expect(p.input(Buffer.from('\x1b[20'))).toHaveLength(0)
 p.resetSession()
 expect(p.input(Buffer.from('0~partial\x1b]877;tsp;e;incomplete\x1b[20'))).toHaveLength(0)
 expect(Buffer.from(p.input(Buffer.from('1~Main'))).toString()).toBe('Main')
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

test('partial resize events reuse only known positive integer dimensions',()=>{
 const sizes:number[][]=[]
 const p=new TspProxy({workers:()=>[],action(){},resize:(c,r)=>sizes.push([c,r])},()=>{})
 for(const dimensions of [{cols:80},{cols:0,rows:-1},{rows:2.5},{rows:24},{cols:120},{rows:32},{cols:'99',rows:null}]){
  const frame=oscEvent({ev:'resize',...dimensions})
  expect(Buffer.from(p.input(frame))).toEqual(frame)
 }
 expect(sizes).toEqual([[80,24],[120,24],[120,32]])
})

test('two unacknowledged child frames defer and coalesce main tray and HUD updates until a cumulative ACK',()=>{
 const {p,injected,workers}=setup([])
 p.input(Buffer.from(apc('r',{r:'hello',credits:2})))
 acpOps(p,10,[['add','main','acp',null,{id:'main',k:'col'}]])
 acpOps(p,12,[composerMount])
 workers.push(w('obsolete','done'))
 p.workersUpdated()
 workers.splice(0,1,w('latest','running'))
 p.workersUpdated()
 expect(p.outS).toBe(12)
 expect(injected).toHaveLength(0)
 expect(mappedAck(p,12)).toBe(12)
 expect(injected).toHaveLength(1)
 expect(tspFrameBody(injected[0])).toMatchObject({sf:'acp',s:13})
 expect(injected[0]).toContain('orch.tray.latest')
 expect(injected[0]).toContain('orch.hud.activity')
 expect(injected[0]).not.toContain('obsolete')
 expect(mappedAck(p,13)).toBeUndefined()
 expect(p.outToChildS.size).toBe(0)
})

test('a blocked child gets the next credit ahead of decorations and injection-only ACKs resume work',()=>{
 const {p,injected,workers}=setup([])
 p.input(Buffer.from(apc('r',{r:'hello'})))
 acpOps(p,1,[composerMount])
 expect(tspFrameBody(injected[0]).s).toBe(2)
 workers.push(w('latest','running'))
 p.workersUpdated()
 const child=apc('f',{sf:'acp',s:2,ops:[['set','dock.composer',{busy:true}]]})
 expect(p.output(Buffer.from(child))).toHaveLength(0)
 expect(p.outS).toBe(2)
 expect(mappedAck(p,1)).toBe(1)
 expect(injected).toHaveLength(2)
 expect(tspFrameBody(injected[1])).toMatchObject({s:3,ops:[['set','dock.composer',{busy:true}]]})
 expect(mappedAck(p,1)).toBeUndefined()
 expect(p.outS).toBe(3)
 expect(mappedAck(p,2)).toBeUndefined()
 expect(injected).toHaveLength(3)
 expect(injected[2]).toContain('orch.tray.latest')
 expect(p.outS).toBe(4)
 expect(mappedAck(p,4)).toBe(2)
})

test('one credit drains queued child frames in byte order before the latest decoration',()=>{
 const resumed:Buffer[]=[],injected:string[]=[]
 const p=new TspProxy({workers:()=>[],action(){},resumeOutput:bytes=>resumed.push(Buffer.from(bytes))},
  frame=>{if(frame.startsWith('\x1b_tsp;f;'))injected.push(frame)})
 p.input(Buffer.from(apc('r',{r:'hello',credits:1})))
 const frame=(s:number)=>Buffer.from(apc('f',{sf:'acp',s,ops:s===1?[composerMount]:[]}))
 const raw=Buffer.from([0x80,0xff])
 const split=childChunks('f','queued',Buffer.from(JSON.stringify({sf:'acp',s:2,ops:[]})),7)
 expect(Buffer.from(p.output(Buffer.concat([frame(1),...split,raw,frame(3)])))).toEqual(frame(1))
 expect(injected).toEqual([])
 expect(mappedAck(p,3)).toBeUndefined()
 expect(p.input(oscAck(1,'foreign'))).toEqual(oscAck(1,'foreign'))
 expect(resumed).toEqual([])
 expect(mappedAck(p,1)).toBe(1)
 expect(resumed).toEqual([Buffer.concat([frame(2),raw])])
 expect(mappedAck(p,2)).toBe(2)
 expect(resumed[1]).toEqual(frame(3))
 expect(injected).toEqual([])
 expect(mappedAck(p,3)).toBe(3)
 expect(injected).toHaveLength(1)
 expect(tspFrameBody(injected[0]).s).toBe(4)
 expect(injected[0]).toContain('orch.tray')
})

for(const reset of [false,true])test('a full credit window restores the coordinator before a kept close'+(reset?' after a reset':''),()=>{
 const resumed:Buffer[]=[]
 const p=new TspProxy({workers:()=>[w('a','running')],action(){},resumeOutput:bytes=>resumed.push(Buffer.from(bytes))},()=>{})
 p.input(Buffer.from(apc('r',{r:'hello',credits:1})))
 acpOps(p,1,[userPrompt('saved','Coordinator'),composerMount])
 p.openWorkerChat('a')
 expect(mappedAck(p,1)).toBe(1)
 if(reset)p.resetSession()
 const close=apc('x',{id:'acp'})
 expect(p.output(Buffer.from(close))).toHaveLength(0)
 expect(mappedAck(p,2)).toBeUndefined()
 const wire=resumed[0].toString()
 expect(wire).toEndWith(close)
 const restored=frameOps(wire.slice(0,-close.length))
 expect(restored).toContainEqual(['set','saved',{hidden:false}])
 expect(restored).toContainEqual(['del','orch.worker.line'])
 expect(p.input(Buffer.from('Main')).toString()).toBe('Main')
})

test('chunked completion frames consume fresh sequence numbers and unblock the two-credit child',()=>{
 const written:string[]=[],workers:TrayWorkerSnapshot[]=[]
 const p=new TspProxy({workers:()=>workers,action:()=>{}},frame=>writer.writeInjected(frame))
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
  ['add','read','main',null,{id:'read',k:'tool',p:{status:'done',collapsed:true,preview:'none'}}],
  ['set','dock.composer',{busy:false}],
 ]})),85)
 const initial=written.length
 output(first.subarray(0,4))
 p.refreshTray()
 expect(p.inApc).toBe(true)
 output(first.subarray(4))
 workers.push(w(workerId,'done'));p.workersUpdated()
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
 expect(completion.ops.find((op:any)=>op[1]==='read')?.[4].p).toEqual({status:'done',collapsed:true,preview:'none'})
 expect(completion.ops.find((op:any)=>op[1]==='final')?.[4].p.text).toBe('Finished 🧪 '+('value=1; '.repeat(160)))
 expect(p.outToChildS.get(3)).toBe(2)
 const injections=written.slice(initial+1).map(tspFrameBody)
 expect(injections.map(frame=>frame.s)).toEqual(injections.map((_,i)=>i+4))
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

for(const credits of [1,2])test(`same-inline-id adoption clears old credit mappings while keeping the document and monotonic output sequencing with ${credits} credit${credits===1?'':'s'}`,()=>{
 const {p}=setup([])
 p.input(Buffer.from(apc('r',{r:'hello',credits})))
 const initial=Buffer.from(p.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[
  ['add','main','acp',null,{id:'main',k:'col',c:[
   {id:'assistant',k:'col',p:{role:'omp.assistant'},c:[{id:'kept',k:'md',p:{text:'Kept turn'}}]},
  ]}],
  composerMount,
 ]})))).toString()
 const initialBody=tspFrameBody(initial)
 expect(initialBody.s).toBe(1)
 expect(initialBody.ops).toContainEqual(['add','main','acp',null,expect.objectContaining({id:'main'})])
 expect(p.outS).toBe(credits)
 expect(p.outToChildS.get(1)).toBe(1)
 const close=apc('x',{id:'acp',keep:true}),adopt=apc('o',{id:'acp',mode:'inline',role:'omp.session',adopt:true})
 expect(Buffer.from(p.output(Buffer.from(close))).toString()).toEndWith(close)
 expect(Buffer.from(p.output(Buffer.from(adopt))).toString()).toBe(adopt)
 expect(p.outToChildS.size).toBe(0)
 expect(mappedAck(p,1)).toBeUndefined()
 expect(mappedAck(p,2)).toBeUndefined()
 expect(p.outS).toBe(credits)
 const fresh=Buffer.from(p.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[['set','dock.composer',{busy:true}]]})))).toString()
 const assigned=tspFrameBody(fresh).s
 expect(assigned).toBe(credits+1)
 expect(p.outToChildS.size).toBe(1)
 expect(p.outToChildS.get(assigned)).toBe(1)
 expect(mappedAck(p,assigned)).toBe(1)
 expect(p.captureTranscript().map(turn=>turn.text)).toEqual(['Kept turn'])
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

test('an empty initial tray followed by transferred history only mounts live fallback workers',()=>{
 const {p,workers,injected}=setup([])
 acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col'}],composerMount])
 p.workersUpdated()
 workers.push({...w(workerId,'done'),activityAt:1},{...w('w_abcdef','done'),activityAt:2})
 p.workersUpdated()
 const mounts=()=>injected.flatMap(frameOps).filter(([op,id])=>op==='add'&&id.startsWith('orch.agent.wrap.'))
 expect(mounts()).toEqual([])
 workers.push(w('w_a1','running'))
 p.workersUpdated()
 expect(mounts().map(op=>op.slice(0,4))).toEqual([['add','orch.agent.wrap.w_a1','main',null]])
})

function ompWire(initial:TrayWorkerSnapshot[]=[]){
 const {p,injected,workers}=setup(initial)
 const ui=wireTree()
 const card='orch.agent.wrap.'+workerId
 const take=()=>{const ops=injected.splice(0).flatMap(frameOps);ui.apply(ops);return ops}
 const send=(s:number,ops:any[])=>{ui.apply(ompOps(p,s,ops));take()}
 const reply=(id:string,text:string)=>['add',id,'main',null,resultNode(id,text)]
 const gone=(id:string)=>{p.input(oscEvent({ev:'gone',sf:ompSurface,ids:[id]}));take()}
 const main=()=>ui.children('main')!
 ompOpen(p)
 return {p,workers,ui,card,take,send,reply,gone,main}
}

test('broker refresh never synthesizes a current-turn fallback for a settled worker with recent activity',()=>{
 const {p,workers,ui,card,take,send,reply}=ompWire()
 send(1,[...ompMount,userPrompt('u1','Older turn'),reply('r1','Older reply')])
 p.resetSession(false);take()
 workers.push({...w(workerId,'done'),name:'NeonParity',activityAt:Date.now()})
 p.workersUpdated()
 const refresh=take()
 expect(refresh.some(([op,id])=>op==='add'&&id===card)).toBe(false)
 expect(ui.nodes.has(card)).toBe(false)
 send(2,[userPrompt('u2','Newer turn'),reply('r2','Newer reply')])
 workers[0].name='NeonParity final'
 p.workersUpdated()
 const later=take()
 expect(later.some(([op,id])=>op==='add'&&id===card)).toBe(false)
 expect(ui.nodes.has(card)).toBe(false)
})

test('broker refresh does not resurrect an evicted fallback worker after its turn is gone',()=>{
 const {p,workers,ui,card,take,send,reply,gone,main}=ompWire([w(workerId,'running')])
 send(1,[...ompMount,userPrompt('u1','Old turn'),reply('r1','Old reply')])
 p.workersUpdated();take()
 expect(main()).toContain(card)
 send(2,[userPrompt('u2','Second turn'),reply('r2','Second reply')])
 expect(main().indexOf(card)).toBeLessThan(main().indexOf('u2'))
 gone('u1')
 expect(ui.nodes.has(card)).toBe(false)
 send(3,[userPrompt('u3','Third turn'),reply('r3','Third reply')])
 p.resetSession(false);take()
 workers[0]={...w(workerId,'done'),name:'NeonParity',activityAt:Date.now()}
 p.workersUpdated()
 const refresh=take()
 expect(refresh.some(([op,id])=>op==='add'&&id===card)).toBe(false)
 expect(ui.nodes.has(card)).toBe(false)
 send(4,[userPrompt('u4','Fourth turn'),reply('r4','Fourth reply')])
 workers[0].name='NeonParity final'
 p.workersUpdated()
 const later=take()
 expect(later.some(([op,id])=>op==='add'&&id===card)).toBe(false)
 expect(ui.nodes.has(card)).toBe(false)
})

test('broker refresh restores a settled delegate card at its older turn anchor',()=>{
 const {p,workers,ui,card,take,send,reply,main}=ompWire([w(workerId,'running')])
 const delegate=['add','t1','main',null,{id:'t1',k:'tool',p:{name:'delegate_task',role:'omp.tool.delegate_task'},c:[
  {id:'t1.r',k:'rows',p:{lines:[`delegate_task worker_id=${workerId}`]}},
 ]}]
 send(1,[...ompMount,userPrompt('u1','Older turn'),delegate,reply('r1','Older reply'),userPrompt('u2','Later turn'),reply('r2','Later reply')])
 const anchored=['u1','t1',card,'r1','u2','r2']
 expect(main()).toEqual(anchored)
 workers[0]={...w(workerId,'done'),name:'NeonParity',activityAt:Date.now()}
 p.workersUpdated();take()
 expect(main()).toEqual(anchored)
 p.resetSession(false);take()
 expect(ui.nodes.has(card)).toBe(false)
 p.workersUpdated();take()
 expect(main()).toEqual(anchored)
 send(2,[userPrompt('u3','Newest turn'),reply('r3','Newest reply')])
 workers[0].name='NeonParity final'
 p.workersUpdated();take()
 expect(main()).toEqual([...anchored,'u3','r3'])
})

test('a live fallback admitted then finished stays at its historical turn across broker refresh',()=>{
 const {p,workers,ui,card,take,send,reply,main}=ompWire([w(workerId,'running')])
 send(1,[...ompMount,userPrompt('u1','First turn'),reply('r1','First reply')])
 p.workersUpdated();take()
 expect(main().at(-1)).toBe(card)
 workers[0]={...w(workerId,'done'),name:'NeonParity',activityAt:Date.now()}
 p.workersUpdated()
 const finished=take()
 expect(finished.some(([op,id])=>['add','del','move'].includes(op)&&id===card)).toBe(false)
 expect(main().at(-1)).toBe(card)
 send(2,[userPrompt('u2','Second turn'),reply('r2','Second reply')])
 expect(main().indexOf(card)).toBeLessThan(main().indexOf('u2'))
 p.resetSession(false);take()
 expect(ui.nodes.has(card)).toBe(false)
 workers[0].name='NeonParity final'
 p.workersUpdated()
 const restored=take()
 expect(restored.some(op=>(op[0]==='add'||op[0]==='move')&&op[1]===card&&op[2]==='main'&&op[3]==='u2')).toBe(true)
 expect(main().indexOf(card)).toBeGreaterThan(main().indexOf('u1'))
 expect(main().indexOf(card)).toBeLessThan(main().indexOf('u2'))
 send(3,[userPrompt('u3','Third turn'),reply('r3','Third reply')])
 workers[0].activityAt=Date.now()
 p.workersUpdated()
 const later=take()
 expect(later.some(op=>['add','move'].includes(op[0])&&op[1]===card)).toBe(false)
 expect(main().indexOf(card)).toBeLessThan(main().indexOf('u2'))
})

test('Code Mode workers mount on main, move to a late delegate anchor, and follow worker chat visibility',()=>{
 const {p,injected,workers}=setup([{...w('history','done'),activityAt:1}])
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
 expect(acpOps(p,3,[anchor]).slice(1)).toEqual([['set',tool,{hidden:true}],['move',wrap,'main',tool]])
 expect(acpOps(p,4,[['del','main']])).toEqual([['del','main']])
 expect(acpOps(p,5,[main]).filter(op=>op[1]===wrap).map(op=>op.slice(0,4))).toEqual([['add',wrap,'main',null]])
})

test('ACP plan checklists mirror into the composer todo HUD, update in place and clear locally',()=>{
 for(const provider of ['agy','codex','claude','copilot','devin','zcode']){
  const injected:string[]=[]
  const p=new TspProxy({workers:()=>[],action(){}},s=>{if(s.startsWith('\x1b_tsp;f;'))injected.push(s)},undefined,provider)
  const phases=[{id:'plan',items:[
   {id:'one',content:'Inspect',status:'completed'},
   {id:'two',content:'Implement',status:'in_progress'},
   {id:'three',content:'Verify',status:'pending'},
  ]}]
  acpOps(p,1,[composerMount])
  injected.length=0
  acpOps(p,2,[['add','main','acp',null,{id:'main',k:'col',c:[{id:'plan',k:'checklist',p:{phases}}]}]])
  const mounted=injected.flatMap(frameOps).find(op=>op[0]==='add'&&op[1]==='orch.hud.activity')
  expect(mounted).toBeTruthy()
  const pill=mounted[4].c.find((node:any)=>node.id==='orch.hud.todo')
  expect(pill).toMatchObject({id:'orch.hud.todo',k:'checklist',p:{role:'omp.hud.todo',mode:'hud'}})
  expect(pill.p.phases[0].items.map((item:any)=>[item.text,item.status])).toEqual([['Inspect','done'],['Implement','active'],['Verify','pending']])
  expect(p.input(oscEvent({sf:'acp',ev:'activate',id:'orch.hud.todo',item:'hud'}))).toHaveLength(0)
  const updated=[{id:'plan',items:[{id:'two',content:'Implement',status:'completed'},{id:'three',content:'Verify',status:'in_progress'}]}]
  injected.length=0
  acpOps(p,3,[['set','plan',{phases:updated}]])
  const patch=injected.flatMap(frameOps).find(op=>op[0]==='set'&&op[1]==='orch.hud.todo')
  expect(patch?.[2].phases[0].items.map((item:any)=>[item.text,item.status])).toEqual([['Implement','done'],['Verify','active']])
  injected.length=0
  acpOps(p,4,[['set','plan',{phases:[]}]])
  const cleared=injected.flatMap(frameOps)
  expect(cleared).toContainEqual(['del','orch.hud.todo'])
  expect(cleared).toContainEqual(['del','orch.hud.activity'])
  acpOps(p,5,[['set','plan',{phases:updated}]])
  injected.length=0
  p.resetSession()
  const reset=injected.flatMap(frameOps)
  expect(reset).toContainEqual(['del','orch.hud.todo'])
  expect(reset).toContainEqual(['del','orch.hud.activity'])
 }
})

test('ACP todo tool subtrees mirror plan entries, TodoWrite JSON and markdown task lists',()=>{
 const cases=[
  ['plan',{name:'plan_update',role:'omp.tool.todo'},JSON.stringify({entries:[{content:'Inspect',status:'completed'},{content:'Implement',status:'in_progress'},{content:'Verify',status:'pending'}]})],
  ['todo',{name:'TodoWrite',role:'omp.tool.todo'},JSON.stringify({todos:[{content:'Inspect',status:'completed'},{content:'Implement',status:'in_progress'},{content:'Verify',status:'pending'}]})],
  ['markdown',{name:'todo_write',role:'omp.tool.todo'},'- [x] Inspect\n- [>] Implement\n- [ ] Verify'],
 ] as const
 for(const [,props,text] of cases){
  const {p,injected}=setup([])
  acpOps(p,1,[composerMount])
  injected.length=0
  acpOps(p,2,[['add','main','acp',null,{id:'main',k:'col',c:[
   {id:'todo.tool',k:'tool',p:props,c:[{id:'todo.text',k:'md',p:{text}}]},
  ]}]])
  const mounted=injected.flatMap(frameOps).find(op=>op[0]==='add'&&op[1]==='orch.hud.activity')
  const pill=mounted?.[4].c.find((node:any)=>node.id==='orch.hud.todo')
  expect(pill).toBeTruthy()
  expect(pill.p.phases[0].items.map((item:any)=>[item.text,item.status])).toEqual([['Inspect','done'],['Implement','active'],['Verify','pending']])
 }
})

test('native activity rows host the injected todo pill while native todo pills are never duplicated',()=>{
 const phases=[{id:'plan',items:[{id:'one',content:'Inspect',status:'in_progress'}]}]
 const checklist=['add','main','acp',null,{id:'main',k:'col',c:[{id:'plan',k:'checklist',p:{phases}}]}]
 {
  const {p,injected}=setup([])
  acpOps(p,1,[composerMount,['add','hud.activity','dock','dock.composer',{id:'hud.activity',k:'row',p:{role:'omp.hud.activity'}}]])
  injected.length=0
  acpOps(p,2,[checklist])
  const ops=injected.flatMap(frameOps)
  const add=ops.find(op=>op[0]==='add'&&op[1]==='orch.hud.todo')
  expect(add?.slice(1,4)).toEqual(['orch.hud.todo','hud.activity',null])
  expect(ops.some(op=>op[1]==='orch.hud.activity')).toBe(false)
 }
 {
  const {p,injected}=setup([])
  acpOps(p,1,[composerMount,
   ['add','hud.activity','dock','dock.composer',{id:'hud.activity',k:'row',p:{role:'omp.hud.activity'}}],
   ['add','child.todo','hud.activity',null,{id:'child.todo',k:'checklist',p:{role:'omp.hud.todo',mode:'hud',phases}}],
  ])
  injected.length=0
  acpOps(p,2,[checklist])
  expect(injected.flatMap(frameOps).some(op=>op[1]==='orch.hud.todo')).toBe(false)
 }
 {
  const frames:string[]=[]
  const p=new TspProxy({workers:()=>[],action(){}},s=>{if(s.startsWith('\x1b_tsp;f;'))frames.push(s)})
  ompOpen(p)
  ompOps(p,1,[...ompMount,['add','native.todo','dock/0/activity',null,{id:'native.todo',k:'checklist',p:{role:'omp.hud.todo',mode:'hud',phases}}]])
  frames.length=0
  ompOps(p,2,[['add','plan','main',null,{id:'plan',k:'checklist',p:{phases}}]])
  expect(frames.flatMap(frameOps).some(op=>op[1]==='orch.hud.todo')).toBe(false)
 }
})

test('inline worker chat mounts WorkerView plans in the activity todo HUD and removes cleared plans',async()=>{
 const initial=[{content:'Inspect',status:'completed' as const},{content:'Implement',status:'in_progress' as const},{content:'Verify',status:'pending' as const}]
 let view:WorkerView={...screenDetail('a'),plan:initial}
 const {p,injected}=setup([w('a','running')],async()=>view)
 acpOps(p,1,[composerMount])
 await p.openWorkerChat('a')
 const mounted=injected.flatMap(frameOps).find(op=>op[0]==='add'&&op[1]==='orch.worker.hud.todo')
 expect(mounted?.slice(1,4)).toEqual(['orch.worker.hud.todo','orch.hud.activity',null])
 expect(mounted?.[4]).toMatchObject({k:'checklist',p:{role:'omp.hud.todo',mode:'hud'}})
 expect(mounted?.[4].p.phases[0].items.map((item:any)=>[item.text,item.status])).toEqual([['Inspect','done'],['Implement','active'],['Verify','pending']])
 expect(p.input(oscEvent({ev:'activate',id:'orch.worker.hud.todo',item:'hud'}))).toHaveLength(0)
 injected.length=0
 view={...view,plan:[]}
 p.workerDirty('a')
 await Bun.sleep(0)
 expect(injected.flatMap(frameOps)).toContainEqual(['del','orch.worker.hud.todo'])
})

test('worker screens render and update WorkerView plans as native todo HUD pills',async()=>{
 const frames:string[]=[]
 const initial=[{content:'Inspect',status:'completed' as const},{content:'Implement',status:'in_progress' as const}]
 let view:WorkerView={...screenDetail('a'),plan:initial}
 const p=new TspProxy({workers:()=>[w('a','running')],workerView:async()=>view,action(){}},s=>frames.push(s))
 p.input(Buffer.from(apc('r',{r:'hello',features:['inline','dock'],credits:10})))
 acpOps(p,1,[composerMount])
 frames.length=0
 await p.openWorkerChat('a')
 const sf=JSON.parse(frames[0].slice(8,-2)).id
 const opened=frames.filter(s=>s.startsWith('\x1b_tsp;f;')).flatMap(frameOps)
 const mounted=opened.find(op=>op[0]==='add'&&op[1]==='orch.worker.hud.todo')
 expect(mounted?.slice(1,4)).toEqual(['orch.worker.hud.todo','orch.hud.activity',null])
 expect(mounted?.[4]).toMatchObject({k:'checklist',p:{role:'omp.hud.todo',mode:'hud'}})
 expect(mounted?.[4].p.phases[0].items.map((item:any)=>[item.text,item.status])).toEqual([['Inspect','done'],['Implement','active']])
 expect(p.input(oscEvent({sf,ev:'activate',id:'orch.worker.hud.todo',item:'hud'}))).toHaveLength(0)
 const updated=[{content:'Inspect',status:'completed' as const},{content:'Implement',status:'completed' as const},{content:'Verify',status:'in_progress' as const}]
 frames.length=0
 view={...view,plan:updated}
 p.workerDirty('a')
 await Bun.sleep(0)
 const patch=frames.filter(s=>s.startsWith('\x1b_tsp;f;')).flatMap(frameOps).find(op=>op[0]==='set'&&op[1]==='orch.worker.hud.todo')
 expect(patch?.[2].phases[0].items.map((item:any)=>[item.text,item.status])).toEqual([['Inspect','done'],['Implement','done'],['Verify','active']])
 frames.length=0
 view={...view,plan:[]}
 p.workerDirty('a')
 await Bun.sleep(0)
 expect(frames.filter(s=>s.startsWith('\x1b_tsp;f;')).flatMap(frameOps)).toContainEqual(['del','orch.worker.hud.todo'])
})

test('ACP tool heads split known verbs display-only without changing transcript capture',()=>{
 const {p}=setup([])
 const win=String.raw`C:\foo\bar.ts`
 const entries:[string,string,string,string,string][]=[
  ['read','Read src/broker.ts','Read','src/broker.ts','path'],
  ['read-file',`Read file ${win}`,'Read',win,'path'],
  ['edit','Edit src/a.ts','Edit','src/a.ts','path'],
  ['write','Write foo.ts','Write','foo.ts','path'],
  ['bash','Bash git status','Bash','git status','command'],
  ['ran','Ran rg foo','Ran','rg foo','command'],
  ['run','Run command git status','Run','git status','command'],
  ['grep','Grep needle','Grep','needle','pattern'],
  ['glob','Glob *.ts','Glob','*.ts','pattern'],
  ['search','Search for needle in haystack','Search','needle in haystack','query'],
  ['list','List files src','List','src','path'],
 ]
 const prose:[string,string][]=[
  ['calling','Calling report_done from tern-orchestration'],
  ['guardian','Guardian Review'],
  ['read-prose','Read the instructions carefully'],
 ]
 const add=(id:string,title:string,target?:string)=>['add',id,'main',null,{id,k:'tool',p:{title,target,status:'done'}}]
 const forwarded=acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col'}],
  ...entries.map(([id,title])=>add(id,title)),
  add('split','Edit','src/split.ts'),
  ['add','delegate','main',null,delegation('delegate')],
  ...prose.map(([id,title])=>add(id,title)),
 ])
 const props=(id:string)=>forwarded.find(op=>op[1]===id)?.[4].p
 for(const [id,,verb,target,kind] of entries)expect(props(id)).toMatchObject({title:verb,target,targetKind:kind})
 expect(props('split')).toMatchObject({title:'Edit',target:'src/split.ts',targetKind:'path'})
 expect(props('delegate')).toMatchObject({title:'Delegate task',name:'mcp',meta:['tern-orchestration']})
 for(const [id,title] of prose){
  expect(props(id).title).toBe(title)
  expect(props(id).target).toBeUndefined()
  expect(props(id).targetKind).toBeUndefined()
 }
 const splitSet=acpOps(p,2,[['set','read',{title:'Bash git status'}]])
 expect(splitSet).toEqual([['set','read',{title:'Bash',target:'git status',targetKind:'command',name:'bash',access:'execute',command:'git status',intent:'Git status'}]])
 expect(splitSet[0][2]).toMatchObject({title:'Bash',command:'git status',intent:'Git status'})
 const tools=p.captureTranscript().flatMap(turn=>turn.tools??[])
 expect(tools.find(tool=>tool.label==='Bash git status')).toMatchObject({target:undefined})
 expect(tools.find(tool=>tool.label==='Edit')).toMatchObject({target:'src/split.ts'})
})


test('the injected todo pill migrates between native and orchestration activity rows without duplication',()=>{
 const phases=[{id:'plan',items:[{id:'one',content:'Inspect',status:'in_progress'}]}]
 const {p,injected}=setup([])
 acpOps(p,1,[composerMount,['add','hud.activity','dock','dock.composer',{id:'hud.activity',k:'row',p:{role:'omp.hud.activity'}}]])
 acpOps(p,2,[['add','main','acp',null,{id:'main',k:'col',c:[{id:'plan',k:'checklist',p:{phases}}]}]])
 expect(injected.flatMap(frameOps).some(op=>op[0]==='add'&&op[1]==='orch.hud.todo'&&op[2]==='hud.activity')).toBe(true)
 injected.length=0
 acpOps(p,3,[['set','hud.activity',{role:null}]])
 const migrated=injected.flatMap(frameOps)
 expect(migrated).toContainEqual(['del','orch.hud.todo'])
 expect(migrated.some(op=>op[0]==='add'&&op[1]==='orch.hud.activity')).toBe(true)
 expect(migrated.some(op=>op[0]==='add'&&op[1]==='orch.hud.todo'&&op[2]==='orch.hud.activity')).toBe(true)
 expect(migrated.filter(op=>op[0]==='add'&&op[1]==='orch.hud.todo')).toHaveLength(1)
 injected.length=0
 acpOps(p,4,[['set','hud.activity',{role:'omp.hud.activity'}]])
 const restored=injected.flatMap(frameOps)
 expect(restored.some(op=>op[0]==='del'&&op[1]==='orch.hud.activity')).toBe(true)
 expect(restored.some(op=>op[0]==='add'&&op[1]==='orch.hud.todo'&&op[2]==='hud.activity')).toBe(true)
 expect(restored.filter(op=>op[0]==='add'&&op[1]==='orch.hud.todo')).toHaveLength(1)
})

test('deleting the source checklist or emptying every phase removes the main todo HUD',()=>{
 for(const removal of ['delete','empty'] as const){
  const {p,injected}=setup([])
  const phases=[{id:'plan',items:[{id:'one',content:'Inspect',status:'in_progress'}]}]
  acpOps(p,1,[composerMount])
  acpOps(p,2,[['add','main','acp',null,{id:'main',k:'col',c:[{id:'plan',k:'checklist',p:{phases}}]}]])
  const row=injected.flatMap(frameOps).find(op=>op[0]==='add'&&op[1]==='orch.hud.activity')
  expect(row?.[4].c?.some((node:any)=>node.id==='orch.hud.todo')).toBe(true)
  injected.length=0
  acpOps(p,3,[removal==='delete'?['del','plan']:['set','plan',{phases:[{id:'plan',items:[]}]}]])
  const ops=injected.flatMap(frameOps)
  expect(ops).toContainEqual(['del','orch.hud.todo'])
  expect(ops).toContainEqual(['del','orch.hud.activity'])
 }
})

test('worker chat steers on Enter for every provider and exposes queue as the explicit alternative',async()=>{
 const agents=['codex','openai','claude','anthropic','agy','antigravity','zcode','zcode-acp','copilot','github-copilot','devin','devin-acp','omp','custom-acp']
 const steering=new Set<string>()
 for(const agent of agents){
  steering.add(providerProfile(agent).steering)
  const worker:TrayWorkerSnapshot={...w(`w_${agent}`,'running'),agent,name:`${agent} worker`}
  const sent:Array<{id:string;task:string;mode:string}>=[]
  const injected:string[]=[]
  const p=new TspProxy({
   workers:()=>[worker],
   action(){},
   workerView:async()=>({worker:{...worker,windowKey:'win-1',pane:'pane-1',cwd:'.',mode:'ask',dismissed:false,createdAt:1,updatedAt:1},dispatches:[],tools:[],transcript:[],queuedMessages:[]}),
   sendWorker:async(id,task,mode)=>{sent.push({id,task,mode})},
  },s=>{if(s.startsWith('\x1b_tsp;f;'))injected.push(s)},undefined,'codex')
  acpOps(p,1,[composerMount,['add','main','acp',null,{id:'main',k:'col'}]])
  injected.length=0
  await p.openWorkerChat(worker.id)
  const ops=injected.flatMap(frameOps)
  const line=ops.find(op=>op[0]==='add'&&op[1]==='orch.worker.line')?.[4]
  const bar=ops.find(op=>op[0]==='add'&&op[1]==='orch.worker.bar')?.[4]
  const walk=(node:any,target:string):any=>{
   if(!node)return
   if(node.id===target)return node
   for(const child of node.c??[]){const hit=walk(child,target);if(hit)return hit}
  }
  const sendButton=walk(bar,'orch.worker.send')
  const input=walk(line,`orch.worker.input.${worker.id}`)
  expect(sendButton?.p.aria).toBe('Steer')
  expect(sendButton?.p.title).toBe('Steer (Enter)')
  expect(input?.p.placeholder).toBe(`Message ${worker.name}`)
  expect(sendButton?.p.actions.menu?.map((item:any)=>item.id)).toEqual([`orch.worker_queue=${worker.id}`,`orch.worker_interrupt=${worker.id}`])
  p.input(Buffer.from('check edge case\r'))
  expect(sent).toEqual([{id:worker.id,task:'check edge case',mode:'steer'}])
  p.input(Buffer.from('queued follow-up'))
  p.dispatch(`orch.worker_queue=${worker.id}`,{})
  await Promise.resolve()
  expect(sent).toEqual([{id:worker.id,task:'check edge case',mode:'steer'},{id:worker.id,task:'queued follow-up',mode:'queue'}])
 }
 expect(steering.size).toBeGreaterThan(1)
})

test('TspProxy tracks currentMode and re-posts /api/panes/:pane/mode across broker restart and read-only takeover',async()=>{
 const route={pane:'pane-mode',windowKey:'win-1',connection:crypto.randomUUID(),provider:'codex'}
 const encoder=new TextEncoder()
 let brokerNum=1,generation=1,readOnly=false
 let sub:ReadableStreamDefaultController<Uint8Array>|undefined
 let currentBinding=():CoordinatorBinding=>({...route,id:`coord-${brokerNum}`,generation,readOnly})
 const postedByBroker:Record<number,Array<{mode:string;generation:string|null}>>={1:[],2:[]}
 const snapshotResolvers=[1,2,3].map(()=>Promise.withResolvers<void>())
 let snapshotCount=0
 const startBroker=(id:number)=>Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  const url=new URL(req.url)
  if(url.pathname==='/api/coordinators/current')return Response.json(currentBinding())
  if(url.pathname==='/api/coordinators/attach')return Response.json(currentBinding())
  if(url.pathname==='/api/coordinators/detach')return Response.json({ok:true})
  if(url.pathname===`/api/panes/${encodeURIComponent(route.pane)}/mode`&&req.method==='POST'){
   const body=await req.json() as {mode:string}
   postedByBroker[id].push({mode:body.mode,generation:req.headers.get('x-tern-generation')})
   return Response.json({ok:true})
  }
  if(url.pathname==='/tray/stream'){
   return new Response(new ReadableStream({start(controller){
    sub=controller
    controller.enqueue(encoder.encode(JSON.stringify({type:'snapshot',binding:currentBinding(),workers:[]})+'\n'))
   }}))
  }
  return new Response(null,{status:404})
 }})
 let server=startBroker(1)
 let workers:TrayWorkerSnapshot[]=[]
 let proxy!:TspProxy
 let tray!:TraySession
 const bridge=createTrayBridge({
  pane:route.pane,sourceAgent:'codex',proxy:()=>proxy,
  onWorkers:next=>{workers=next},
  request:(path,body,write)=>tray.request(path,body,write),
  isReadOnly:()=>tray.readOnly,
 })
 proxy=new TspProxy({workers:()=>workers,readOnly:()=>tray.readOnly,action(){},modeChanged:bridge.modeChanged},()=>{},undefined,'codex')
 tray=new TraySession(route,async()=>({url:server.url.origin,token:`tok-${brokerNum}`}),()=>'.',bridge.reset,m=>{
  bridge.event(m)
  if(m.type==='snapshot')snapshotResolvers[snapshotCount++]?.resolve()
 },()=>{})
 const deadline=Promise.withResolvers<never>()
 AbortSignal.timeout(4000).addEventListener('abort',()=>deadline.reject(new Error('reconnect mode test timed out')),{once:true})
 const wait=(p:Promise<void>)=>Promise.race([p,deadline.promise])
 const waitForMode=async(id:number,count:number)=>{
  const stop=Date.now()+2000
  while(postedByBroker[id].length<count){
   if(Date.now()>stop)throw new Error(`Timed out waiting for broker ${id} mode post`)
   await Bun.sleep(10)
  }
 }
 try{
  tray.start()
  await wait(snapshotResolvers[0].promise)
  expect(proxy.currentMode).toBeUndefined()
  expect(postedByBroker[1]).toEqual([])

  acpOps(proxy,1,[composerMount,['add','mode','dock.composer.bar',null,{id:'mode',k:'seg',p:{role:'omp.composer.mode',text:'Full access'}}]])
  expect(proxy.currentMode).toBe('full-access')
  expect(proxy.coordinatorMode).toBe('full-access')
  await waitForMode(1,1)
  expect(postedByBroker[1]).toEqual([{mode:'full-access',generation:'1'}])

  sub!.close()
  server.stop(true)
  brokerNum=2;generation=1;readOnly=false
  server=startBroker(2)
  await wait(snapshotResolvers[1].promise)
  expect(proxy.currentMode).toBe('full-access')
  await waitForMode(2,1)
  expect(postedByBroker[2]).toEqual([{mode:'full-access',generation:'1'}])

  generation=2;readOnly=true
  sub!.close()
  await wait(snapshotResolvers[2].promise)
  expect(tray.readOnly).toBe(true)
  expect(postedByBroker[2]).toHaveLength(1)

  generation=3;readOnly=false
  sub!.enqueue(encoder.encode(JSON.stringify({type:'update',binding:currentBinding(),workers:[]})+'\n'))
  await waitForMode(2,2)
  expect(postedByBroker[2]).toEqual([{mode:'full-access',generation:'1'},{mode:'full-access',generation:'3'}])
 }finally{
  await tray.close(true)
  server.stop(true)
 }
})

test('acpChildEnv strips both orchestration and emoji shims from PATH and TERN_PATH_PREPEND and restores shimmed TERN_ACP',()=>{
 const orchShims='C:\\Plugins\\tern-orchestration\\shims'
 const emojiShims='C:\\Plugins\\tern-emojis\\shims'
 const emojiLauncher='C:\\Plugins\\tern-emojis\\src\\launch.ts'
 const realTern='C:\\Program Files\\Tern\\tern.com'
 const winChild=acpChildEnv({
  Path:`${emojiShims};${orchShims};C:\\Tools`,
  TERN_PATH_PREPEND:`${emojiShims};${orchShims};C:\\Other`,
  TERN_EMOJI_LAUNCHER:emojiLauncher,
  TERN_ACP:`${emojiShims}\\tern.cmd`,
  TERN_EMOJI_REAL_TERN:realTern,
 },orchShims,'win32','codex')
 expect(winChild.Path).toBe('C:\\Tools')
 expect(winChild.TERN_PATH_PREPEND).toBe('C:\\Other')
 expect(winChild.TERN_ACP).toBe(realTern)
 const orchShimmedAcp=acpChildEnv({
  PATH:`/plugins/tern-emojis/shims:/plugins/tern-orchestration/shims:/usr/bin`,
  TERN_PATH_PREPEND:`/plugins/tern-emojis/shims:/plugins/tern-orchestration/shims:/opt/bin`,
  TERN_EMOJI_LAUNCHER:'/plugins/tern-emojis/src/launch.ts',
  TERN_ACP:'/plugins/tern-orchestration/shims/tern',
  TERN_ORCH_REAL_TERN:'/usr/local/bin/tern',
 },'/plugins/tern-orchestration/shims','linux','agy')
 expect(orchShimmedAcp.PATH).toBe('/usr/bin')
 expect(orchShimmedAcp.TERN_PATH_PREPEND).toBe('/opt/bin')
 expect(orchShimmedAcp.TERN_ACP).toBe('/usr/local/bin/tern')
 const fallbackAcp=acpChildEnv({
  PATH:'/plugins/tern-emojis/shims:/usr/bin',
  TERN_EMOJI_LAUNCHER:'/plugins/tern-emojis/src/launch.ts',
  TERN_ACP:'/plugins/tern-emojis/shims/tern',
  TERN_ORCH_MCP_URL:'http://127.0.0.1:4111/mcp/stale',
  TERN_ORCH_MCP_TOKEN:'stale-token',
  TERN_ORCH_VISUAL_AGENT:'codex',
  TERN_ORCH_REAL_COPILOT:'/usr/bin/copilot',
 },'/plugins/tern-orchestration/shims','linux','agy')
 expect(fallbackAcp.TERN_ACP).toBe('tern')
 expect(fallbackAcp.TERN_ORCH_MCP_URL).toBeUndefined()
 expect(fallbackAcp.TERN_ORCH_MCP_TOKEN).toBeUndefined()
 expect(fallbackAcp.TERN_ORCH_VISUAL_AGENT).toBeUndefined()
 expect(fallbackAcp.TERN_ORCH_REAL_COPILOT).toBeUndefined()
})

test('acpChildEnv marks explicit ACP mode flags only before the argument separator and clears inherited flags',()=>{
 const flag=(...args:string[])=>acpChildEnv({TERN_ORCH_EXPLICIT_MODE:'1'},resolve('shims'),process.platform,'devin',['tern','acp','devin',...args]).TERN_ORCH_EXPLICIT_MODE
 expect(flag('--mode','smart')).toBe('1')
 expect(flag('--mode=ask','--','--foo')).toBe('1')
 expect(flag('--model','other','--','--mode','smart')).toBeUndefined()
 expect(flag()).toBeUndefined()
})

test('acpChildEnv delegates provider preparation and isolates explicit env from ambient CODEX_CONFIG',()=>{
 const previous=process.env.CODEX_CONFIG
 try{
  process.env.CODEX_CONFIG='{"service_tier":"ambient"}'
  const shims=resolve('shims')
  expect(JSON.parse(acpChildEnv({},shims,process.platform,'openai').CODEX_CONFIG!)).toEqual({model_context_window:1_000_000})
  expect(JSON.parse(acpChildEnv({CODEX_CONFIG:'{"service_tier":"explicit"}',TERN_ORCH_EFFORT:'high'},shims,process.platform,'codex').CODEX_CONFIG!)).toEqual({
   service_tier:'explicit',model_context_window:1_000_000,model_reasoning_effort:'high',
  })
  expect(acpChildEnv({},shims,process.platform,'claude').CODEX_CONFIG).toBeUndefined()
  const copilotEnv=acpChildEnv({PATH:process.env.PATH},shims,'linux','github-copilot')
  expect(copilotEnv.PATH?.startsWith(`${shims.replace(/\\/g,'/')}/copilot-acp`)||copilotEnv.PATH?.includes('copilot-acp')).toBe(true)
 }finally{
  if(previous===undefined)delete process.env.CODEX_CONFIG
  else process.env.CODEX_CONFIG=previous
 }
})

test('omp tape lane is col and span is row with real timestamps',()=>{
 const worker:TrayWorkerSnapshot={...w('w1','running'),events:[{workerId:'w1',dispatchId:'d',label:'Read',state:'ok',t0:100,t1:200,target:'a.ts',files:['a.ts']}]}
 const node=tapeNode([worker]),tape=node.c[0] as any,lane=tape.c[0]
 expect(tape.k).toBe('col');expect(tape.p.start).toBe(100)
 expect(lane.k).toBe('col');expect(lane.p.role).toBe('omp.tape.lane')
 expect(lane.c[0].k).toBe('row');expect(lane.c[0].p.role).toBe('omp.tape.span');expect(lane.c[0].p.t0).toBe(100);expect(lane.c[0].p.t1).toBe(200)
})

test('injection writer flushes immediately when child is idle and at child output boundaries',()=>{
 const written:string[]=[],p=new TspProxy({workers:()=>[],action:()=>{}},()=>{})
 const writer=createInjectionWriter(p,(s:string)=>written.push(s))
 writer.writeInjected('idle-frame');expect(written).toEqual(['idle-frame'])
 writer.beginChild();writer.writeInjected('busy-frame');expect(written).toHaveLength(1);expect(writer.pendingInjected).toHaveLength(1)
 writer.endChild();expect(written).toEqual(['idle-frame','busy-frame']);expect(writer.pendingInjected).toHaveLength(0)
 const partial=apc('f',{sf:'acp',s:1,ops:[['add','dock.composer','dock',null,{id:'dock.composer'}]]})
 p.output(Buffer.from(partial.slice(0,-1)))
 writer.writeInjected('unsafe-frame');expect(written).toHaveLength(2)
 p.output(Buffer.from(partial.slice(-1)))
 writer.flush();expect(written).toHaveLength(3)
})

test('ACP merges orchestration workers into Tern 0.9.55 native subagent omp.tray and passes through native subagent clicks',()=>{
 const {p,injected,actions}=setup([w(workerId,'running')])
 const nativeTray={id:'acp.tray',k:'row',p:{role:'omp.tray',hidden:false,quiet:false},c:[
  {id:'acp.sub1',k:'col',p:{role:'omp.tray.card',ref:'subagent-1',status:'running'}},
  {id:'acp.peek',k:'col',p:{role:'omp.tray.peek',ref:'subagent-1',hidden:false}},
 ]}
 acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col'}],['add','acp.tray','dock',null,nativeTray],composerMount])
 const mountOps=injected.flatMap(frameOps)
 expect(mountOps.some(([op,id])=>op==='add'&&id==='orch.tray')).toBe(false)
 expect(mountOps.some(([op,id,parent])=>op==='add'&&id==='orch.tray.'+workerId&&parent==='acp.tray')).toBe(true)

 const hideOut=p.output(Buffer.from(apc('f',{sf:'acp',s:2,ops:[['set','acp.tray',{hidden:true,quiet:true}]]})))
 const setTray=frameOps(hideOut).find(([op,id])=>op==='set'&&id==='acp.tray')
 expect(setTray?.[2]).toMatchObject({hidden:false,quiet:false})

 const nativeOpen=Buffer.from(`\x1b_tsp;e;${JSON.stringify({sf:'acp',ev:'action',id:'acp.sub1',act:'tray.open=subagent-1'})}\x1b\\`)
 expect(p.input(nativeOpen)).toEqual(nativeOpen)
 expect(actions).toEqual([])

 const orchPeek=Buffer.from(`\x1b_tsp;e;${JSON.stringify({sf:'acp',ev:'action',id:'orch.tray.'+workerId,act:'tray.peek='+workerId})}\x1b\\`)
 expect(p.input(orchPeek)).toHaveLength(0)
 expect(injected.at(-1)).toContain('"acp.peek"')
 expect(frameOps(injected.at(-1)!).some(([op,id,props])=>op==='set'&&id==='acp.peek'&&props.hidden===true)).toBe(true)

 const nativePeek=Buffer.from(`\x1b_tsp;e;${JSON.stringify({sf:'acp',ev:'action',id:'acp.sub1',act:'tray.peek=subagent-1'})}\x1b\\`)
 expect(p.input(nativePeek)).toEqual(nativePeek)
 expect(frameOps(injected.at(-1)!).some(([op,id,props])=>op==='set'&&id==='acp.peek'&&props.hidden===false)).toBe(true)

 const nativeClose=Buffer.from(`\x1b_tsp;e;${JSON.stringify({sf:'acp',ev:'action',id:'acp.peek.close',act:'tray.peek='})}\x1b\\`)
 expect(p.input(nativeClose)).toEqual(nativeClose)
})

const providerCard=(id:string,status:string,ref=id,waiting=false)=>({
 id,k:'col',p:{role:'omp.tray.card',item:'agent',look:false,ref,status,waiting},
 c:[{id:id+'.name',k:'text',p:{role:'omp.tray.name',text:ref}}]
})
const providerMount=(cards:unknown[])=>[
 ['add','acp.tray','dock',null,{id:'acp.tray',k:'col',p:{role:'omp.tray',readonly:true,hub:true,quiet:false},c:cards}],composerMount
]
const providerName='Review = α / #2'

test('ACP forwards a quiet agent named done but drops a removed Done row open',()=>{
 const {p}=setup([])
 acpOps(p,1,[...providerMount([providerCard('review','done','done')]),['set','acp.tray',{quiet:true}]])
 const open=oscEvent({sf:'acp',ev:'action',id:'acp.tray',act:'tray.open',item:'agent',value:'done'})
 expect(Buffer.from(p.input(open))).toEqual(open)
 acpOps(p,2,[['del','review']])
 expect(p.input(oscEvent({sf:'acp',ev:'action',id:'acp.tray',act:'tray.open',value:'orch.acp.review'}))).toHaveLength(0)
})

test('ACP preserves native Open targets with the same prefix as grouped provider rows',()=>{
 const {p}=setup([])
 const ref='orch.acp.review'
 const named='orch.acp.'+providerName
 acpOps(p,1,providerMount([
  providerCard('review','running','Review'),providerCard('native','running',ref),
  providerCard('orch.acp.other','running'),providerCard('named','running',named)
 ]))
 for(const [id,value] of [['acp.tray',ref],['native',ref],['orch.acp.other','orch.acp.other']]){
  const open=oscEvent({sf:'acp',ev:'action',id,act:'tray.open',value})
  expect(Buffer.from(p.input(open))).toEqual(open)
 }
 const click=oscEvent({sf:'acp',ev:'action',id:'named',act:'tray.open='+named})
 expect(Buffer.from(p.input(click))).toEqual(click)
})

test('ACP assigns distinct keyboard targets when an agent name collides with a grouped row',()=>{
 const {p,injected}=setup([]),ui=wireTree()
 const ref='orch.acp.review'
 const open=(value:string)=>oscEvent({sf:'acp',ev:'action',id:'acp.tray',act:'tray.open',value})
 ui.apply(acpOps(p,1,providerMount([providerCard('native','running',ref),providerCard('review','done',providerName)])))
 expect(p.input(oscEvent({sf:'acp',ev:'action',id:'acp.tray',act:'tray.peek',value:'done'}))).toHaveLength(0)
 ui.apply(injected.splice(0).flatMap(frameOps))
 const [grouped]=ui.doneRows()
 expect(grouped).toBeString()
 expect(grouped).not.toBe(ref)
 expect(JSON.parse(Buffer.from(p.input(open(String(grouped)))).toString().slice(12,-2)).value).toBe(providerName)
 expect(Buffer.from(p.input(open(ref)))).toEqual(open(ref))
 expect(p.input(open(String(grouped)))).toHaveLength(0)
})

test('ACP alone groups finished agents, opens the original transcript and restores cards when quiet',()=>{
 const {p,injected}=setup([]),ui=wireTree()
 const flush=()=>ui.apply(injected.splice(0).flatMap(frameOps))
 ui.apply(acpOps(p,1,providerMount([
  providerCard('error','failed'),providerCard('ask','done','Question',true),providerCard('review','stopped',providerName)
 ])));flush()
 for(const id of ['error','ask']){
  expect(ui.props(id)?.role).toBe('omp.tray.card')
  expect(ui.props(id)?.hidden).not.toBe(true)
 }
 expect(ui.props('review')).toMatchObject({role:null,hidden:true})
 expect(ui.props('orch.tray.done')?.count).toBe(1)
 expect(p.input(oscEvent({sf:'acp',ev:'action',id:'acp.tray',act:'tray.peek',value:'done'}))).toHaveLength(0);flush()
 const [id,row]=[...ui.nodes].find(([,n])=>n.props.role==='omp.tray.done.item')!
 const {actions}=row.props
 if(!actions||typeof actions!=='object'||!('click' in actions))throw new Error('Missing Done row click action')
 const open=p.input(oscEvent({sf:'acp',ev:'action',id,act:actions.click}))
 expect(JSON.parse(Buffer.from(open).toString().slice(12,-2))).toMatchObject({sf:'acp',id:'acp.tray',act:'tray.open',value:providerName})
 flush()
 ui.apply(acpOps(p,2,[['set','error',{status:'done'}],['set','ask',{waiting:false}],['set','acp.tray',{quiet:true}]]));flush()
 expect(ui.props('orch.tray.done')).toBeUndefined()
 expect(ui.props('review')).toMatchObject({role:'omp.tray.card',ref:providerName,status:'stopped'})
 expect(ui.props('review')?.hidden).not.toBe(true)
})

test('ACP and orchestration share one active Done group and the newest 48 quiet slots',()=>{
 const {p,workers,injected}=setup([{...w('w_old','done'),createdAt:1},{...w('w_new','running'),createdAt:Date.now()+60000}])
 const ui=wireTree(),flush=()=>ui.apply(injected.splice(0).flatMap(frameOps))
 const cards=Array.from({length:48},(_,i)=>providerCard('sub'+i,'done'))
 ui.apply(acpOps(p,1,[...providerMount(cards),['set','acp.tray',{quiet:true}]]));flush()
 const refs=()=>ui.children('acp.tray')?.filter(id=>ui.props(id)?.role==='omp.tray.card').map(id=>ui.props(id)?.ref).sort()
 expect(refs()).toEqual(['Worker-2','done'])
 expect(ui.props('orch.tray.done')?.count).toBe(49)
 workers[1].status='done'
 p.workersUpdated();flush()
 expect(refs()).toEqual(['Worker-2','done',...cards.slice(1).map(c=>c.p.ref)].sort())
 expect(ui.props('orch.tray.done')?.count).toBe(2)
})

test('short-pane Done opens a worker by keyboard and consumes stale list input and credits',()=>{
 const frames:string[]=[]
 const workers=[w('live','running'),{...w('first','done'),createdAt:2},{...w('second','stopped'),createdAt:1}]
 const p=new TspProxy({workers:()=>workers,action(){}},frame=>frames.push(frame))
 p.input(inlineHello)
 ompOpen(p)
 ompOps(p,1,ompMount)
 frames.length=0
 expect(p.input(ompAction('tray.open=done'))).toHaveLength(0)
 const page=tspFrameBody(frames.at(-1)!)
 expect(frames[0]).toBe(apc('o',{id:page.sf,mode:'screen',title:'Done',font:'sans'}))
 expect(p.peekRef).toBeNull()
 const list=page.ops[0][4].c[0]
 expect(list.c.map((item:any)=>item.p.label)).toEqual(['first','second'])
 expect(p.input(oscAck(1,page.sf))).toHaveLength(0)
 expect(p.input(Buffer.from('\x1b'),true)).toHaveLength(0)
 expect(p.input(Buffer.from('[B'),true)).toHaveLength(0)
 expect(tspFrameBody(frames.at(-1)!).ops).toContainEqual(['reveal',list.c[1].id,'nearest'])
 workers[0].status='done'
 p.workersUpdated()
 expect(p.input(Buffer.from('\r'))).toHaveLength(0)
 expect(frames).toContain(apc('x',{id:page.sf}))
 expect(frames.join('')).toContain('orch.worker.input.second')
 expect(p.input(oscEvent({ev:'activate',sf:page.sf,id:list.id,item:list.c[0].id}))).toHaveLength(0)
 expect(frames.join('')).not.toContain('orch.worker.input.first')
})

test('Done opens a quiet ACP card but rejects a resumed or replaced card',()=>{
 for(const change of ['quiet','resumed','replaced']){
  const {p,workers}=setup([w('live','running')])
  const card=providerCard('review','done',providerName)
  acpOps(p,1,providerMount([card]))
  const open=(value:string)=>oscEvent({sf:'acp',ev:'action',id:'acp.tray',act:'tray.open',value})
  expect(p.input(open('done'))).toHaveLength(0)
  workers[0].status='done'
  p.workersUpdated()
  if(change==='resumed')acpOps(p,2,[['set','review',{status:'running'}]])
  if(change==='replaced')acpOps(p,2,[['del','review'],['add','review','acp.tray',null,card]])
  const result=p.input(Buffer.from('\r'))
  if(change==='quiet')expect(result).toEqual(open(providerName))
  else expect(result).toHaveLength(0)
 }
})

test('Done rejects a reused external worker id',()=>{
 const {p,workers,injected}=setup([w('live','running'),{...w('review','done'),createdAt:1}])
 ompOpen(p)
 ompOps(p,1,ompMount)
 expect(p.input(ompAction('tray.open=done'))).toHaveLength(0)
 workers[1]={...w('review','done'),createdAt:2}
 p.workersUpdated()
 expect(p.input(Buffer.from('\r'))).toHaveLength(0)
 expect(injected.join('')).not.toContain('orch.worker.input.review')
})

test('Done ignores a replaced provider and stale activations; Escape and gone return input to main',()=>{
 const {p,injected}=setup([])
 acpOps(p,1,providerMount([providerCard('live','running'),providerCard('review','done',providerName)]))
 const open=oscEvent({sf:'acp',ev:'action',id:'acp.tray',act:'tray.open',value:'done'})
 expect(p.input(open)).toHaveLength(0)
 const page=tspFrameBody(injected.at(-1)!)
 const list=page.ops[0][4].c[0]
 const select=oscEvent({sf:page.sf,ev:'activate',id:list.id,item:list.c[0].id})
 acpOps(p,2,[['del','review'],['add','review','acp.tray',null,providerCard('review','stopped','New')]])
 expect(p.input(select)).toHaveLength(0)
 expect(p.input(open)).toHaveLength(0)
 expect(p.input(select)).toHaveLength(0)
 vi.useFakeTimers()
 try{
  expect(p.input(Buffer.from('\x1b]5522;partial'),true)).toHaveLength(0)
  vi.advanceTimersByTime(2000)
  expect(p.input(Buffer.from('ignored'),true)).toHaveLength(0)
  expect(p.input(Buffer.from('\x1b'),true)).toHaveLength(0)
  vi.advanceTimersByTime(30)
 }finally{vi.useRealTimers()}
 expect(Buffer.from(p.input(Buffer.from('main'))).toString()).toBe('main')
 expect(p.input(open)).toHaveLength(0)
 expect(p.input(Buffer.from('\x1b'))).toHaveLength(0)
 expect(Buffer.from(p.input(Buffer.from('main'))).toString()).toBe('main')
 expect(p.input(open)).toHaveLength(0)
 const next=tspFrameBody(injected.at(-1)!)
 expect(p.input(oscEvent({ev:'gone',sf:next.sf}))).toHaveLength(0)
 expect(Buffer.from(p.input(Buffer.from('main'))).toString()).toBe('main')
 expect(p.input(open)).toHaveLength(0)
 const current=tspFrameBody(injected.at(-1)!)
 expect(p.input(oscEvent({sf:current.sf,ev:'select',id:list.id,item:list.c[0].id}))).toEqual(oscEvent({sf:'acp',ev:'action',id:'acp.tray',act:'tray.open',value:'New'}))
})

test('worker screen omits grouped ACP cards and keyboard Open returns to the provider transcript',async()=>{
 const frames:string[]=[]
 const p=new TspProxy({workers:()=>[w(workerId,'running')],workerView:async id=>screenDetail(id),action(){}},s=>frames.push(s))
 p.input(inlineHello)
 acpOps(p,1,providerMount([providerCard('review','done',providerName)]))
 frames.length=0
 await p.openWorkerChat(workerId)
 const sf=JSON.parse(frames[0].slice(8,-2)).id,ui=wireTree()
 const flush=()=>{for(const frame of frames.splice(0))if(frame.startsWith('\x1b_tsp;f;'))ui.apply(frameOps(frame))}
 flush()
 expect(ui.children('orch.tray')).toEqual(['orch.tray.'+workerId,'orch.tray.done'])
 p.input(oscAck(2,sf))
 const open={ev:'action',id:'orch.tray',act:'tray.open',value:'done'}
 expect(p.input(oscEvent({sf,...open}))).toHaveLength(0)
 expect(frames).toContain(apc('x',{id:sf}))
 const page=tspFrameBody(frames.at(-1)!)
 expect(page.ops[0][4].c[0].c[0].p.label).toBe(providerName)
 expect(p.input(oscEvent({sf:page.sf,ev:'action',id:'orch.done.back',act:'orch.done.close'}))).toHaveLength(0)
 expect(frames).toContain(apc('x',{id:page.sf}))
 const resumed=tspFrameBody(frames.at(-1)!)
 expect(resumed.sf).toStartWith('orch.worker.screen.')
 expect(JSON.stringify(resumed.ops)).toContain('Reply from '+workerId)
 expect(p.input(oscEvent({sf:resumed.sf,...open}))).toHaveLength(0)
 const next=tspFrameBody(frames.at(-1)!)
 expect(p.input(Buffer.from('\r'))).toEqual(oscEvent({sf:'acp',ev:'action',id:'acp.tray',act:'tray.open',value:providerName}))
 expect(frames).toContain(apc('x',{id:next.sf}))
 expect(Buffer.from(p.input(Buffer.from('main'))).toString()).toBe('main')
})

test('tray.dismiss_all dismisses all settled orchestration workers and forwards to native omp.tray on ACP and omp',()=>{
 const doneW=w('w_done','done'),failedW=w('w_fail','failed'),stoppedW=w('w_stop','stopped')
 const runningW=w('w_run','running'),waitingW={...w('w_wait','done'),waiting:true}
 const {p,actions}=setup([doneW,failedW,stoppedW,runningW,waitingW])
 const nativeTray={id:'acp.tray',k:'row',p:{role:'omp.tray',hidden:false,quiet:false},c:[]}
 acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col'}],['add','acp.tray','dock',null,nativeTray],composerMount])

 const dismissAll=Buffer.from(`\x1b_tsp;e;${JSON.stringify({sf:'acp',ev:'action',id:'acp.tray',act:'tray.dismiss_all'})}\x1b\\`)
 expect(p.input(dismissAll)).toEqual(dismissAll)
 expect(actions).toEqual([
  ['tray.dismiss','w_done'],
  ['tray.dismiss','w_fail'],
  ['tray.dismiss','w_stop'],
 ])

 const ompActions:string[][]=[]
 const omp=new TspProxy({workers:()=>[doneW,runningW],action:(a,v)=>ompActions.push([a,v??''])},()=>{})
 omp.output(Buffer.from(apc('o',{id:'omp1',role:'omp.session'})))
 omp.output(Buffer.from(apc('f',{sf:'omp1',s:1,ops:[['add','main','omp1',null,{id:'main',k:'col'}],['add','tray','dock',null,{id:'tray',k:'col',p:{role:'omp.tray'}}],composerMount]})))
 const ompDismiss=Buffer.from(`\x1b_tsp;e;${JSON.stringify({sf:'omp1',ev:'action',id:'tray',act:'tray.dismiss_all'})}\x1b\\`)
 expect(omp.input(ompDismiss)).toEqual(ompDismiss)
 expect(ompActions).toEqual([['tray.dismiss','w_done']])

 const standaloneActions:string[][]=[]
 const standalone=new TspProxy({workers:()=>[doneW,runningW],action:(a,v)=>standaloneActions.push([a,v??''])},()=>{})
 acpOps(standalone,1,[['add','main','acp',null,{id:'main',k:'col'}],composerMount])
 const standaloneDismiss=Buffer.from(`\x1b_tsp;e;${JSON.stringify({sf:'acp',ev:'action',id:'orch.tray',act:'tray.dismiss_all'})}\x1b\\`)
 expect(standalone.input(standaloneDismiss)).toHaveLength(0)
 expect(standaloneActions).toEqual([['tray.dismiss','w_done']])
})

test('worker replies use one native hover footer with elapsed time, provider usage or snapshot stats and the executed model',()=>{
 const detail=screenDetail('w_reply')
 const footers=()=>workerChatBlocks(detail).filter(n=>n.p?.role==='omp.assistant').flatMap(n=>n.c?.filter(c=>c.p?.role==='omp.turn.usage')??[])
 Object.assign(detail.worker,{status:'done',settledAt:2301,tokens:512,executedModel:'openai/gpt-5.5'})
 detail.dispatches[0].status='done'
 detail.transcript.push({...detail.transcript[0],id:2,text:'Final reply',createdAt:100})
 expect(footers()).toHaveLength(1)
 expect(footers()[0].c).toMatchObject([
  {k:'elapsed',p:{role:'omp.turn.time',stopped:2300}},
  {k:'text',p:{role:'omp.turn.tokens',text:'512 tokens'}},
  {k:'text',p:{role:'omp.turn.model',text:'GPT-5.5'}}
 ])
 detail.dispatches[0].usage={inputTokens:25,outputTokens:20,cost:0,currency:'USD'}
 expect(footers()[0].c?.slice(1).map(n=>n.p?.text)).toEqual(['25 in · 20 out','0 USD','GPT-5.5'])
 detail.dispatches[0].finishedAt=2301
 detail.dispatches.push({id:'second',workerId:'w_reply',task:'Next',createdAt:3000,finishedAt:3300,status:'done',reported:false})
 detail.worker.output='Follow-up reply'
 const [first,second]=footers()
 expect(first.c?.slice(1).map(n=>n.p?.text)).toEqual(['25 in · 20 out','0 USD'])
 expect(second.c?.slice(1).map(n=>n.p?.text)).toEqual(['512 tokens','GPT-5.5'])
})

test('a completed worker closes trailing tools with one footer-only reply before its report',()=>{
 const detail=screenDetail('w_tools')
 detail.tools.push({workerId:'w_tools',dispatchId:'d',label:'Run',state:'ok',t0:3,t1:4})
 expect(workerChatBlocks(detail).at(-1)?.k).toBe('tool')
 Object.assign(detail.worker,{status:'done',settledAt:5,summary:'Checked'})
 detail.dispatches[0].status='done'
 for(const surface of ['acp','omp'] as const){
  const [message,tool,closing,report]=workerChatBlocks(detail,false,surface).slice(2)
  expect(message.c?.map(n=>n.k)).toEqual(['md'])
  expect(tool.k).toBe('tool')
  expect(closing.p).toMatchObject({role:'omp.assistant',chatPart:'reply'})
  expect(closing.c?.map(n=>n.p?.role)).toEqual(['omp.turn.usage'])
  expect(report.k).toBe('card')
 }
 detail.worker.settledAt=undefined
 detail.worker.model=undefined
 expect(workerChatBlocks(detail).at(-2)?.c).toMatchObject([{p:{role:'omp.turn.usage'},c:[]}])
 detail.worker.settledAt=5
 detail.transcript.push({...detail.transcript[0],id:2,text:'Finished',createdAt:5})
 const blocks=workerChatBlocks(detail)
 expect(blocks.at(-2)?.c?.map(n=>n.k)).toEqual(['md','row'])
})

test('worker replies omit the footer while streaming or when no timing, usage or model is available',()=>{
 const detail=screenDetail('w_reply')
 const footer=()=>workerChatBlocks(detail).flatMap(n=>n.c??[]).find(n=>n.p?.role==='omp.turn.usage')
 expect(footer()).toBeUndefined()
 detail.worker.status='done'
 detail.worker.model=undefined
 detail.dispatches[0].status='done'
 expect(footer()).toBeUndefined()
 detail.worker.contextPct=23
 expect(footer()?.c?.map(n=>n.p?.text)).toEqual(['23% context'])
})

test('workerChatBlocks passes worker worktreePath or cwd onto md nodes for Tern 0.9.58 path resolution',()=>{
 const base=w('w_cwd','done')
 const blocks=workerChatBlocks({
  worker:{...base,windowKey:'w',pane:'1',cwd:'/repo',worktreePath:'/repo/.worktrees/wt1',mode:'auto',dismissed:false,createdAt:1,updatedAt:2,summary:'Done'},
  dispatches:[{id:'d1',workerId:'w_cwd',task:'Check src/a.ts',status:'done',createdAt:1,finishedAt:2,reported:true}],
  tools:[],
  transcript:[{id:1,workerId:'w_cwd',dispatchId:'d1',kind:'message',text:'See `src/a.ts:12`',createdAt:2}],
  queuedMessages:[{id:'q1',workerId:'w_cwd',task:'Follow up',status:'queued',createdAt:3}],
 })
 const mdNodes:any[]=[]
 const walk=(nodes:any[])=>{for(const n of nodes){if(n.k==='md')mdNodes.push(n);if(n.c)walk(n.c)}}
 walk(blocks)
 expect(mdNodes.length).toBeGreaterThanOrEqual(4)
 for(const n of mdNodes)expect(n.p.cwd).toBe('/repo/.worktrees/wt1')
})

test('ACP composer model pill icon survives resetSession(true) between initial mount and model load',()=>{
 const {p}=setup([])
 const mountOps=acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col'}],['add','dock.composer','dock',null,{
  id:'dock.composer',k:'col',p:{role:'omp.composer'},c:[
   {id:'dock.composer.editor.bar',k:'row',p:{role:'omp.composer.bar'},c:[
    {id:'dock.composer.editor.bar.model',k:'row',p:{role:'omp.composer.model'},c:[
     {id:'dock.composer.editor.bar.model.icon',k:'icon',p:{name:'model',key:'icon'}},
     {id:'dock.composer.editor.bar.model.name',k:'text',p:{text:'Antigravity',key:'name'}},
     {id:'dock.composer.editor.bar.model.chev',k:'icon',p:{name:'chev',key:'chev'}},
    ]},
   ]},
  ],
 }]])
 const mountedPill=mountOps[1]?.[4]?.c?.[0]?.c?.[0]
 expect(mountedPill.c.map((child:any)=>child.id)).toEqual([
  'dock.composer.editor.bar.model.icon',
  'dock.composer.editor.bar.model.orch-icon',
  'dock.composer.editor.bar.model.name',
  'dock.composer.editor.bar.model.chev',
 ])
 expect(mountedPill.c[1].p).toEqual({role:'orch.composer.model.icon',name:'provider:google-antigravity',hidden:false})

 p.resetSession(true)

 const ops=acpOps(p,2,[
  ['del','dock.composer.editor.bar.model.icon'],
  ['text','dock.composer.editor.bar.model.name','replace','Gemini 4 Hydrogen'],
  ['add','dock.composer.editor.bar.model.effort','dock.composer.editor.bar.model','dock.composer.editor.bar.model.name',{
   id:'dock.composer.editor.bar.model.effort',k:'effort',p:{role:'omp.composer.model.effort',level:'high'},
  }],
 ])
 const effortAdd=ops.find(([op,id])=>op==='add'&&id==='dock.composer.editor.bar.model.effort')
 expect(effortAdd?.[3]).toBe('dock.composer.editor.bar.model.orch-icon')
 const iconSet=ops.find(([op,id])=>op==='set'&&id==='dock.composer.editor.bar.model.orch-icon')
 expect(iconSet?.[2]).toEqual({role:'orch.composer.model.icon',name:'provider:gemini',hidden:false})
})

test('reports coordinator model changes on ACP and native omp surfaces while ignoring placeholders, effort and worker pills',()=>{
 const acpModels:string[]=[]
 const acpProxy=new TspProxy({workers:()=>[],action(){},modelChanged:model=>acpModels.push(model)},()=>{},undefined,'devin')
 acpOps(acpProxy,1,[['add','dock','root',null,{id:'dock',k:'col',c:[
  {id:'dock.composer',k:'col',p:{role:'omp.composer'},c:[
   {id:'dock.composer.bar',k:'row',p:{role:'omp.composer.bar'},c:[
    {id:'dock.composer.bar.model',k:'row',p:{role:'omp.composer.model',title:'Model'},c:[
     {id:'m.effort',k:'effort',p:{role:'omp.composer.model.effort',text:'high'}},
     {id:'m.name',k:'text',p:{text:'Loading'}},
     {id:'m.chev',k:'icon',p:{name:'chev'}},
    ]},
   ]},
  ]},
 ]}]])
 expect(acpModels).toEqual([])
 expect(acpProxy.coordinatorModel).toBeUndefined()

 acpOps(acpProxy,2,[['text','m.name','replace','Model']])
 acpOps(acpProxy,3,[['text','m.name','replace','Default']])
 expect(acpModels).toEqual([])

 acpOps(acpProxy,4,[['text','m.name','replace','Gemini 4 Neon']])
 acpOps(acpProxy,5,[['text','m.name','replace','Gemini 4 Neon']])
 acpOps(acpProxy,6,[['set','m.name',{spans:[{t:'Claude '},{t:'Opus 5.5'}]}]])
 expect(acpModels).toEqual(['Gemini 4 Neon','Claude Opus 5.5'])
 expect(acpProxy.coordinatorModel).toBe('Claude Opus 5.5')

 acpProxy.syncModel()
 expect(acpModels).toEqual(['Gemini 4 Neon','Claude Opus 5.5','Claude Opus 5.5'])

 const ompModels:string[]=[]
 const ompProxy=new TspProxy({workers:()=>[],action(){},modelChanged:model=>ompModels.push(model)},()=>{},undefined,'omp')
 ompProxy.output(Buffer.from(apc('o',{id:'native',role:'omp.session'})))
 frameOps(ompProxy.output(Buffer.from(apc('f',{sf:'native',s:1,ops:[['add','dock','root',null,{id:'dock',k:'col',c:[
  {id:'dock.composer',k:'col',p:{role:'omp.composer'},c:[
   {id:'dock.composer.bar',k:'row',p:{role:'omp.composer.bar'},c:[
    {id:'orch.worker.model',k:'row',p:{role:'omp.composer.model'},c:[{id:'owm.name',k:'text',p:{text:'Claude Haiku 4'}}]},
    {id:'omp.model',k:'row',p:{role:'omp.composer.model',title:'Model'},c:[
     {id:'omp.model.icon',k:'icon',p:{name:'model'}},
     {id:'omp.model.name',k:'text',p:{text:'GPT-6.3 Astra'}},
     {id:'omp.model.effort',k:'text',p:{role:'omp.composer.effort',text:'xhigh'}},
    ]},
   ]},
  ]},
 ]}]]}))))
 expect(ompModels).toEqual(['GPT-6.3 Astra'])
 expect(ompProxy.coordinatorModel).toBe('GPT-6.3 Astra')

 frameOps(ompProxy.output(Buffer.from(apc('f',{sf:'native',s:2,ops:[['set','omp.model.name',{text:'GLM-5.4'}]]}))))
 expect(ompModels).toEqual(['GPT-6.3 Astra','GLM-5.4'])
 expect(ompProxy.coordinatorModel).toBe('GLM-5.4')
})

const testWidget=(id:string,extra:Partial<WidgetSpec>={}):WidgetSpec=>({
 id,pane:'1',windowKey:'win',kind:'html',title:'Theme Mockup',summary:'Interactive preview',
 placement:'auto',url:`http://127.0.0.1/artifacts/${id}`,createdAt:1,...extra,
})

test('worker control previews mentioning other tools leave real delegation and widget anchors intact',()=>{
 const {p,injected}=setup([{...w(workerId,'running'),name:'InspectorNaming'}])
 const widget=testWidget('a_1111222233334444')
 const send={id:'send',k:'tool',p:{title:'call_mcp_tool',target:'ServerName="tern-orchestration", ToolName="send_to_worker", worker_id='+workerId+', task="Check delegate_task and render_widget '+widget.id+'"'}}
 const ops=acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col',c:[
  send,delegation('delegate',[resultNode('result','worker_id='+workerId)]),
  {id:'render',k:'tool',p:{title:'call_mcp_tool',target:'ServerName="tern-orchestration", ToolName="render_widget"'},c:[resultNode('out','widget_id='+widget.id)]},
  resultNode('tail','Done'),
 ]}]])
 expect(ops).toContainEqual(['set','send',{hidden:true}])
 expect(ops).toContainEqual(['set','delegate',{hidden:true}])
 expect(ops).toContainEqual(['add','orch.agent.wrap.'+workerId,'main','delegate',expect.anything()])
 p.setWidgets([widget])
 expect(injected.flatMap(frameOps)).toContainEqual(['add','orch.widget.'+widget.id,'main','tail',widgetNode(widget)])
})

test('a late changelog role disqualifies cached delegation and widget anchors',()=>{
 const {p,workers,injected}=setup([])
 const widget=testWidget('a_1111222233334444')
 acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col',c:[
  {id:'news',k:'col',c:[
   delegation('task',[resultNode('result',`worker_id: ${workerId}`)]),
   {id:'widget',k:'tool',p:{name:'render_widget'},c:[resultNode('out',`widget_id: ${widget.id}`)]},
  ]},
 ]}]])
 p.setWidgets([widget])
 expect(injected.flatMap(frameOps)).toContainEqual(['add','orch.widget.'+widget.id,'news',null,widgetNode(widget)])
 const updates=acpOps(p,2,[['set','news',{role:'omp.changelog'}]])
 expect(updates).toContainEqual(['del','orch.widget.'+widget.id])
 workers.push(w(workerId,'running'))
 injected.length=0
 p.workersUpdated(false)
 p.setWidgets([widget])
 expect(injected.flatMap(frameOps).some(([op,id])=>op==='add'&&(id==='orch.agent.wrap.'+workerId||id==='orch.widget.'+widget.id))).toBe(false)
 const restored=acpOps(p,3,[['set','news',{role:null}]])
 expect(restored).toContainEqual(['set','task',{hidden:true}])
 expect(injected.flatMap(frameOps)).toContainEqual(['add','orch.widget.'+widget.id,'news',null,widgetNode(widget)])
})
test('reclassifying a changelog uses updated tool results but excludes nested prompts',()=>{
 const {p,injected}=setup([w(workerId,'running')])
 const widget=testWidget('a_1111222233334444')
 p.setWidgets([widget])
 acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col',c:[
  {id:'news',k:'col',p:{role:'omp.changelog'},c:[
   {id:'prompt',k:'card',p:{chatPart:'prompt'},c:[delegation('quoted',[resultNode('quote',`worker_id: ${workerId}`)])]},
   delegation('task',[resultNode('result','worker_id: ')]),
   {id:'widget',k:'tool',p:{name:'render_widget'},c:[resultNode('out','pending')]},
  ]},
 ]}]])
 const pending=acpOps(p,2,[['text','result','append',workerId],['text','out','replace',`widget_id: ${widget.id}`]])
 expect(pending).not.toContainEqual(['set','task',{hidden:true}])
 expect(injected.flatMap(frameOps).some(([,id])=>id==='orch.widget.'+widget.id)).toBe(false)
 const restored=acpOps(p,3,[['set','news',{role:'omp.assistant'}]])
 expect(restored).toContainEqual(['set','task',{hidden:true}])
 expect(restored).not.toContainEqual(['set','quoted',{hidden:true}])
 expect(injected.flatMap(frameOps)).toContainEqual(['add','orch.widget.'+widget.id,'news',null,widgetNode(widget)])
})
test('clearing changelog roles binds existing results to enclosing delegation and widget tools',()=>{
 const {p,injected}=setup([w(workerId,'running')])
 const widget=testWidget('a_1111222233334444')
 p.setWidgets([widget])
 const pending=acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col',c:[
  delegation('task',[{id:'task.news',k:'col',p:{role:'omp.changelog'},c:[
   resultNode('result',`worker_id: ${workerId}`),
   {id:'prompt',k:'card',p:{chatPart:'prompt'},c:[resultNode('quote','worker_id: w_aaaaaaaaaaaaaaaa')]},
  ]}]),
  {id:'widget',k:'tool',p:{name:'render_widget'},c:[
   {id:'widget.news',k:'col',p:{role:'omp.changelog'},c:[
    resultNode('out',`widget_id: ${widget.id}`),
    {id:'nested',k:'col',p:{role:'omp.changelog'},c:[resultNode('other','widget_id: a_9999888877776666')]},
   ]},
  ]},
 ]}]])
 expect(pending).not.toContainEqual(['set','task',{hidden:true}])
 expect(injected.flatMap(frameOps).some(([,id])=>id==='orch.widget.'+widget.id)).toBe(false)
 const restored=acpOps(p,2,[['set','task.news',{role:null}],['set','widget.news',{role:null}]])
 expect(restored).toContainEqual(['set','task',{hidden:true}])
 expect(injected.flatMap(frameOps)).toContainEqual(['add','orch.widget.'+widget.id,'main',null,widgetNode(widget)])
})
test('side badge disappears when an inline widget arrives and the widget precedes the next row',()=>{
 const widget=testWidget('a_1122334455667788',{placement:'side'})
 const {mount,ui,p,drain}=orchestrationView()
 mount(orchestrationTool('render','render_widget',{kind:'html',title:widget.title,placement:'side'},{widget_id:widget.id}),
  orchestrationTool('list','list_agents',{}))
 expect(ui.props('orch.row.render.badge')?.text).toBe('side')
 p.mountWidget(widget)
 drain()
 expect(ui.props('orch.row.render.badge')).toBeUndefined()
 expect(ui.children('main')).toEqual(['orch.row.render','render','orch.widget.'+widget.id,'orch.row.list','list'])
 expect([...ui.nodes.values()].filter(node=>node.props.text==='Open in Browser')).toHaveLength(1)
})

test('render_widget anchors live and resumed snapshot widgets after their tool calls and skips unanchored history',()=>{
 const anchoredId='a_1111222233334444'
 const staleId='a_9999888877776666'
 const anchored=testWidget(anchoredId)
 const stale=testWidget(staleId,{title:'Old Mockup'})

 const {p:resumed,injected:resumedInjected}=setup([])
 resumed.setWidgets([stale,anchored])
 acpOps(resumed,1,[['add','main','acp',null,{id:'main',k:'col',c:[
  {id:'turn1',k:'col',c:[
   {id:'t1',k:'tool',p:{title:'mcp__tern-orchestration__render_widget'},c:[
    resultNode('t1.out',JSON.stringify({ok:true,widget_id:anchoredId,url:anchored.url})),
   ]},
   {id:'reply1',k:'md',p:{text:'Here is the mockup.'}},
  ]},
  {id:'turn2',k:'col',c:[
   {id:'u2',k:'card',p:{role:'omp.user'},c:[{id:'u2.t',k:'text',p:{text:`render_widget widget_id="${staleId}"`}}]},
   {id:'r2',k:'md',p:{text:'Follow-up reply.'}},
  ]},
 ]}]])
 const resumedOps=resumedInjected.flatMap(frameOps)
 expect(resumedOps).toEqual([
  ['add',`orch.widget.${anchoredId}`,'turn1','reply1',widgetNode(anchored)],
 ])
 expect(resumedOps.some(([,id])=>id===`orch.widget.${staleId}`)).toBe(false)

 const {p:live,injected:liveInjected}=setup([])
 acpOps(live,1,[['add','main','acp',null,{id:'main',k:'col',c:[
  {id:'turn1',k:'col',c:[
   {id:'t1',k:'tool',p:{title:'call_mcp_tool',target:'ServerName="tern-orchestration", ToolName="render_widget"'},c:[
    resultNode('t1.out',`{"ok":true,"widget_id":"${anchoredId}"}`),
   ]},
   {id:'reply1',k:'md',p:{text:'Rendered.'}},
  ]},
 ]}]])
 live.mountWidget(anchored)
 const updated=liveInjected.flatMap(frameOps)
 expect(updated).toContainEqual(['set','orch.row.t1.verb',{text:'Render html'}])
 expect(updated.find(([,id])=>id==='orch.row.t1.preview')?.[4].p.text).toBe(anchored.summary)
 expect(updated.find(([,id])=>id==='orch.row.t1.target')?.[4].p.text).toBe(anchored.title)
 expect(liveInjected.flatMap(frameOps).filter(([,id])=>id.startsWith('orch.widget.'))).toEqual([
  ['add',`orch.widget.${anchoredId}`,'turn1','reply1',widgetNode(anchored)],
 ])

 const {p:omp,injected:ompInjected}=setup([])
 omp.output(Buffer.from(apc('o',{id:'omp-1',role:'omp.session'})))
 omp.output(Buffer.from(apc('f',{sf:'omp-1',s:1,ops:[['add','main','omp-1',null,{id:'main',k:'col',c:[
  {id:'t1',k:'tool',p:{name:'render_widget',role:'omp.tool.render_widget',title:'Render widget'},c:[
   {id:'t1.r',k:'rows',p:{lines:[`{"ok":true,"widget_id":"${anchoredId}"}`]}},
  ]},
  {id:'r1',k:'md',p:{text:'After widget'}},
 ]}]]})))
 omp.setWidgets([stale,anchored])
 expect(ompInjected.flatMap(frameOps).filter(([,id])=>id.startsWith('orch.widget.'))).toEqual([
  ['add',`orch.widget.${anchoredId}`,'main','r1',widgetNode(anchored)],
 ])
})

test('live-mounted widget moves into place when tool output arrives late and tracks tool moves without redundant churn',()=>{
 const widgetId='a_aaaabbbbccccdddd'
 const widget=testWidget(widgetId)
 const {p,injected}=setup([])
 acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col',c:[
  {id:'turn1',k:'col',c:[
   {id:'t1',k:'tool',p:{title:'Called render_widget from tern-orchestration'},c:[resultNode('t1.out','{"ok":true,"widget_id":"a_aaaa')]},
   {id:'reply1',k:'md',p:{text:'Working...'}},
  ]},
 ]}]])
 p.mountWidget(widget)
 expect(injected.flatMap(frameOps)).toEqual([
  ['add',`orch.widget.${widgetId}`,'main',null,widgetNode(widget)],
 ])

 acpOps(p,2,[['text','t1.out','append','bbbbccccdddd"}']])
 expect(injected.flatMap(frameOps).at(-1)).toEqual(['move',`orch.widget.${widgetId}`,'turn1','reply1'])

 const beforeIdle=injected.length
 acpOps(p,3,[['add','turn2','main',null,{id:'turn2',k:'col',c:[{id:'r2',k:'md',p:{text:'Next turn'}}]}]])
 expect(injected.length).toBe(beforeIdle)

 acpOps(p,4,[
  ['add','fold1','turn1','reply1',{id:'fold1',k:'section',c:[]}],
  ['move','t1','fold1',null],
 ])
 expect(injected.flatMap(frameOps).at(-1)).toEqual(['move',`orch.widget.${widgetId}`,'fold1',null])
})

test('live mountWidget works immediately without a tool anchor and survives reconnect snapshots without mounting stale widgets',()=>{
 const liveId='a_1234567890abcdef'
 const staleId='a_fedcba0987654321'
 const liveWidget=testWidget(liveId,{kind:'doc',spec:{text:'Live doc'}})
 const staleWidget=testWidget(staleId,{title:'Stale'})
 const {p,injected}=setup([])
 p.output(Buffer.from(apc('o',{id:'omp-live',role:'omp.session'})))
 p.output(Buffer.from(apc('f',{sf:'omp-live',s:1,ops:[['add','main','omp-live',null,{id:'main',k:'col',c:[
  {id:'u1',k:'card',p:{role:'omp.user'}},
 ]}]]})))
 p.mountWidget(liveWidget)
 expect(injected.flatMap(frameOps)).toEqual([
  ['add',`orch.widget.${liveId}`,'main',null,widgetNode(liveWidget)],
 ])

 const countBeforeReconnect=injected.length
 p.resetSession(false)
 p.setWidgets([staleWidget,liveWidget])
 const reconnectOps=injected.slice(countBeforeReconnect).flatMap(frameOps)
 expect(reconnectOps.some(([,id])=>id===`orch.widget.${staleId}`)).toBe(false)
 expect(reconnectOps.some(([op,id])=>op==='del'&&id===`orch.widget.${liveId}`)).toBe(false)
 expect(reconnectOps.some(([op,id])=>op==='add'&&id===`orch.widget.${liveId}`)).toBe(false)
})

test('removing or rewinding an anchor tool removes its widget cleanly without resurrecting on snapshot updates',()=>{
 const id1='a_0011223344556677'
 const id2='a_8899aabbccddeeff'
 const w1=testWidget(id1)
 const w2=testWidget(id2)
 const {p,injected}=setup([])
 acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col',c:[
  {id:'t1',k:'tool',p:{title:'tern-orchestration: render_widget'},c:[resultNode('t1.out',`widget_id=${id1}`)]},
  {id:'r1',k:'md',p:{text:'One'}},
  {id:'turn2',k:'col',c:[
   {id:'t2',k:'tool',p:{title:'Render widget'},c:[resultNode('t2.out',`widget_id=${id2}`)]},
  ]},
 ]}]])
 p.mountWidget(w1)
 p.mountWidget(w2)
 expect(injected.flatMap(frameOps).filter(([,id])=>id.startsWith('orch.widget.'))).toEqual([
  ['add',`orch.widget.${id1}`,'main','r1',widgetNode(w1)],
  ['add',`orch.widget.${id2}`,'turn2',null,widgetNode(w2)],
 ])

 const delTool=acpOps(p,2,[['del','t1']])
 expect(delTool).toContainEqual(['del',`orch.widget.${id1}`])
 const delTurn=acpOps(p,3,[['del','turn2']])
 expect(delTurn.some(([op,id])=>op==='del'&&id===`orch.widget.${id2}`)).toBe(false)

 const beforeSnapshot=injected.length
 p.setWidgets([w1,w2])
 expect(injected.slice(beforeSnapshot)).toEqual([])

 acpOps(p,4,[['add','t1b','main','r1',{id:'t1b',k:'tool',p:{title:'Render widget'},c:[resultNode('t1b.out',`widget_id=${id1}`)]}]])
 expect(injected.slice(beforeSnapshot).flatMap(frameOps)).toEqual([
  ['add',`orch.widget.${id1}`,'main','r1',widgetNode(w1)],
 ])
})

test('worker-chat hide and restore preserve anchored widgets and mount deferred anchored widgets in place',async()=>{
 const id1='a_1010101010101010'
 const id2='a_2020202020202020'
 const w1=testWidget(id1)
 const w2=testWidget(id2,{kind:'doc',spec:{text:'Second'}})
 for(const features of [[],['dock']]){
  const {p,injected}=setup([w(workerId,'running')])
  p.input(Buffer.from(apc('r',{r:'hello',kinds:['doc','web'],credits:32,features})))
  acpOps(p,1,[
   ['add','main','acp',null,{id:'main',k:'col',c:[
    {id:'turn1',k:'col',c:[
     {id:'t1',k:'tool',p:{title:'Called render_widget from tern-orchestration'},c:[resultNode('t1.out',`{"widget_id":"${id1}"}`)]},
     {id:'reply1',k:'md',p:{text:'First'}},
    ]},
    {id:'turn2',k:'col',c:[
     {id:'t2',k:'tool',p:{title:'Called render_widget from tern-orchestration'},c:[resultNode('t2.out',`{"widget_id":"${id2}"}`)]},
     {id:'reply2',k:'md',p:{text:'Second'}},
    ]},
   ]}],
   composerMount,
  ])
  p.mountWidget(w1)
  await p.openWorkerChat(workerId)
  p.mountWidget(w2)
  const whileHidden=injected.flatMap(frameOps)
  expect(whileHidden).toContainEqual(['set',`orch.widget.${id1}`,{hidden:true}])
  expect(whileHidden.some(([,id])=>id===`orch.widget.${id2}`)).toBe(false)

  p.exitWorkerChat()
  const allOps=injected.flatMap(frameOps)
  expect(allOps).toContainEqual(['set',`orch.widget.${id1}`,{hidden:false}])
  expect(allOps.filter(([op,id])=>op==='add'&&id===`orch.widget.${id1}`)).toEqual([
   ['add',`orch.widget.${id1}`,'turn1','reply1',widgetNode(w1)],
  ])
  expect(allOps).toContainEqual(['add',`orch.widget.${id2}`,'turn2','reply2',widgetNode(w2)])
  expect(allOps.some(([op,id])=>op==='move'&&id===`orch.widget.${id1}`)).toBe(false)
 }
})

test('Inspector uses clean names and only suffixes duplicate external refs',()=>{
 const identity=new InspectorIdentity()
 const a={...w('w_a','running'),name:'Review'}
 const b={...a,id:'w_b'}
 expect(identity.assign(a)).toBe('Review')
 expect(identity.assign(b)).toBe('Review-2')
 expect(identity.assign(a)).toBe('Review')
 expect(identity.worker('Review-2')).toBe(b.id)
})

test('Inspector trims long names without splitting a surrogate pair',()=>{
 const identity=new InspectorIdentity()
 const prefix='A'.repeat(47)
 expect(identity.assign({...w('w_a','running'),name:prefix+'💡'})).toBe(prefix)
 expect(identity.assign({...w('w_b','running'),name:prefix+'BC'})).toBe(prefix+'B')
})

test.each(['before','after'])('Inspector protects native names reserved %s assigning the external worker',order=>{
 const identity=new InspectorIdentity()
 const worker={...w(workerId,'running'),name:'Build'}
 if(order==='after')expect(identity.assign(worker)).toBe('Build')
 expect(identity.reserve('Build>child')).toBe(order==='after')
 expect(identity.worker('Build')).toBeUndefined()
 expect(identity.assign(worker)).toBe('Build-2')
 expect(identity.worker('Build-2')).toBe(worker.id)
})

test('Inspector keeps flat distinct worker refs through reordered snapshots, native collisions, peek and Done',()=>{
 const a={...w('w_123456789001','running'),name:'Audit.UI > A=B'}
 const b={...w('w_123456789002','running'),name:a.name}
 const workers=[a,b,{...w('w_123456789003','running'),name:'done'},w(workerId,'running')]
 const {p,ui,send,flush,tray}=ompTray(workers)
 const refs=()=>workers.map(worker=>ui.props('orch.tray.'+worker.id)?.ref as string)
 send(ompMount)
 p.workersUpdated();flush()
 const original=refs()
 expect(new Set(original).size).toBe(workers.length)
 for(const [i,ref] of original.entries()){
  expect(ref).not.toMatch(/[.>=]|^w_|^done$/)
  expect(ref).not.toContain(workers[i].id)
  expect(ui.props('orch.agent.'+workers[i].id)?.name).toBe(ref)
 }
 expect(original).toEqual(['Audit UI A B','Audit UI A B-2','done-2','Worker'])
 expect(ui.props(a.id+'.name')?.text).toBe(a.name)
 expect(ui.props(workerId+'.name')?.text).not.toBe(workerId)
 workers.reverse();p.workersUpdated();flush()
 expect(refs()).toEqual([...original].reverse())
 send([['add','owned',tray,null,nativeCardNode('owned','running')],['set','owned',{ref:original[0]}],
  ['add','nested','main',null,{id:'nested',k:'agent',p:{name:original[1]+'>child'}}]])
 const ref=ui.props('orch.tray.'+a.id)?.ref
 expect(refs().slice(-2).sort()).toEqual(['Audit UI A B-3','Audit UI A B-4'])
 for(const worker of [a,b]){
  const card=ui.props('orch.tray.'+worker.id)!
  expect(ui.props('orch.agent.'+worker.id)?.name).toBe(card.ref)
  expect(card.actions).toMatchObject({menu:['agent.steer','tray.stop','tray.kill'].map(action=>({id:action+'='+card.ref}))})
 }
 const action=(act:string,value:unknown)=>ompEvent({ev:'action',id:tray,act,value})
 const native=action('tray.open',original[0])
 expect(p.input(native)).toEqual(native)
 expect(p.input(action('tray.peek',ref))).toHaveLength(0);flush()
 expect(ui.props(tray)?.peek).toBe(ref)
 expect(ui.props('orch.tray.peek')?.ref).toBe(ref)
 expect(p.peekRef).toBe(a.id)
 a.status='done';p.workersUpdated();flush()
 expect(p.input(action('tray.peek','done'))).toHaveLength(0);flush()
 expect(ui.doneRows()).toEqual([ref])
 expect(p.input(action('tray.open',ref))).toHaveLength(0);flush()
 expect(ui.nodes.has('orch.worker.input.'+a.id)).toBe(true)
})

test('a dismissed inline worker yields its Workplane name to a later native agent',()=>{
 const {p,ui,workers,send,flush}=ompTray([{...w(workerId,'running'),name:'Review'}])
 const inline='orch.agent.'+workerId
 send(ompMount)
 p.workersUpdated();flush()
 expect(ui.props(inline)?.name).toBe('Review')
 workers.length=0
 p.workersUpdated();flush()
 expect(ui.props('orch.tray.'+workerId)).toBeUndefined()
 expect(ui.props(inline)?.name).toBe('Review')
 send([['add','native','main',null,{id:'native',k:'agent',p:{name:'Review'}}]])
 expect(ui.props('native')?.name).toBe('Review')
 expect(ui.props(inline)?.name).toBe('Review-2')
})

test.each(['dock','screen'])('phone Kill targets the duplicate worker shown by the %s composer',async mode=>{
 const first={...w('w_first','running'),name:'Review'}
 const second={...first,id:'w_second'}
 const {p,injected,actions}=setup([first,second])
 if(mode==='screen')p.input(inlineHello)
 ompOpen(p)
 const ui=wireTree(),tray='dock/3~1'
 ui.apply(ompOps(p,1,ompMount))
 expect(ui.props('orch.tray.'+first.id)?.ref).toBe('Review')
 expect(ui.props('orch.tray.'+second.id)?.ref).toBe('Review-2')
 injected.length=0
 await p.openWorkerChat(second.id)
 const frames=injected.map(tspFrameBody)
 for(const frame of frames)ui.apply(frame.ops)
 const agent=ui.props('orch.composer.agent')!
 expect(agent.role).toBe('omp.composer.agent')
 const sf=frames[0].sf
 if(mode==='screen')expect(sf).toStartWith('orch.worker.screen.')
 else expect(sf).toBe(ompSurface)
 expect(p.input(oscEvent({sf,ev:'action',id:mode==='screen'?'orch.tray':tray,act:'tray.kill',value:agent.text}))).toHaveLength(0)
 expect(actions).toEqual([['tray.kill',second.id]])
 expect(agent.text).toBe('Review-2')
 expect(ui.props('orch.worker.input.'+second.id)?.placeholder).toBe('Message Review-2')
})

test('Workplane focus targets the native editor, opens current aliases and ignores removed workers',()=>{
 const {p,workers,ui,send,flush,tray}=ompTray([w(workerId,'running')])
 send([...ompMount,['set',tray,{batch:true}]])
 const ref=ui.props('orch.tray.'+workerId)?.ref as string
 const focus=ompEvent({ev:'action',id:ompEditor,act:'focus:'+ref})
 const other=ompEvent({ev:'action',id:ompInput,act:'focus:'+ref})
 expect(p.input(other)).toEqual(other)
 expect(p.input(focus)).toHaveLength(0);flush()
 expect(ui.nodes.has('orch.worker.input.'+workerId)).toBe(true)
 const native=ompEvent({ev:'action',id:ompEditor,act:'focus:Native.Child'})
 expect(p.input(native)).toEqual(native);flush()
 expect(ui.nodes.has('orch.worker.input.'+workerId)).toBe(false)
 workers.length=0;p.workersUpdated();flush()
 expect(p.input(focus)).toHaveLength(0);flush()
 expect(ui.nodes.has('orch.worker.input.'+workerId)).toBe(false)
 const batch={ev:'action',id:tray,act:'tray.batch.stop'}
 expect(p.input(ompEvent({...batch,value:JSON.stringify([ref,'Native'])}))).toEqual(ompEvent({...batch,value:'["Native"]'}))
})

test('ACP Workplane focuses an external worker on the nested editor without stealing provider names',()=>{
 const {p,injected}=setup([{...w(workerId,'running'),name:'Review'}]),ui=wireTree()
 const id='dock.composer.editor'
 ui.apply(acpOps(p,1,[...providerMount([providerCard('native','running','Review')]),
  ['add',id,'dock.composer',null,{id,k:'col',p:{role:'omp.editor',composerPart:'composer'}}]]))
 ui.apply(injected.splice(0).flatMap(frameOps))
 const ref=ui.props('orch.tray.'+workerId)?.ref
 const native=oscEvent({sf:'acp',ev:'action',id,act:'focus:Review'})
 expect(p.input(native)).toEqual(native)
 expect(p.input(oscEvent({sf:'acp',ev:'action',id,act:'focus:'+ref}))).toHaveLength(0)
 expect(injected.join('')).toContain('orch.worker.input.'+workerId)
})

test('Inspector actions route aliases without treating native worker-shaped refs or draft addresses as commands',()=>{
 const live={...w('w_123456789001','running'),name:'Review'}
 const failed={...w('w_123456789002','failed'),name:'Review',retryDispatchId:'failed-turn'}
 const actions:string[][]=[],sent:string[]=[],frames:string[]=[]
 const p=new TspProxy({workers:()=>[live,failed],action:(act,id)=>actions.push([act,id!]),
  sendWorker:id=>sent.push(id),retryWorker:async(id,dispatch)=>{actions.push([id,dispatch]);return true}},frame=>frames.push(frame))
 ompOpen(p)
 const tray='dock/3~1',ui=wireTree()
 ui.apply(ompOps(p,1,[...ompMount,['set',tray,{batch:true}],['add','native',tray,null,nativeCardNode('native','running')],['set','native',{ref:live.id}]]))
 const ref=ui.props('orch.tray.'+live.id)?.ref as string
 const failure=ui.props('orch.tray.'+failed.id)?.ref as string
 const action=(act:string,value:string)=>ompEvent({ev:'action',id:tray,act,value})
 const native=action('tray.stop',live.id)
 expect(p.input(native)).toEqual(native)
 expect(p.input(action('tray.stop',ref))).toHaveLength(0)
 const batch=(refs:string[])=>action('tray.batch.kill',JSON.stringify(refs))
 expect(p.input(batch([ref,live.id,failure,failed.id]))).toEqual(batch([live.id]))
 expect(actions.splice(0)).toEqual([['tray.stop',live.id],['tray.kill',live.id],['tray.kill',failed.id]])
 expect(p.input(action('tray.model',ref))).toHaveLength(0)
 expect(p.input(action('tray.retry',failure))).toHaveLength(0)
 expect(actions).toEqual([])
 p.dispatch('orch.retry.confirm='+failed.id,{})
 expect(actions).toEqual([[failed.id,'failed-turn']])
 expect(p.input(ompAction('tray.thread='+failure))).toHaveLength(0)
 expect(frames.join('')).toContain('orch.worker.input.'+failed.id)
 frames.length=0
 expect(p.input(action('agent.steer',ref))).toHaveLength(0)
 expect(frames.join('')).toContain('orch.to.input.'+live.id)
 expect(sent).toEqual([])
})

test('worker screen routes Inspector aliases locally and forwards only native batch selections',async()=>{
 const worker={...w(workerId,'running'),name:'Build'}
 const actions:string[][]=[],frames:string[]=[]
 const p=new TspProxy({workers:()=>[worker],workerView:async id=>screenDetail(id),action:(act,id)=>actions.push([act,id!])},frame=>frames.push(frame))
 p.input(inlineHello);ompOpen(p)
 const tray='dock/3~1',ui=wireTree()
 ui.apply(ompOps(p,1,[...ompMount,['set',tray,{batch:true}],['add','native',tray,null,nativeCardNode('native','running')]]))
 const ref=ui.props('orch.tray.'+workerId)?.ref
 frames.length=0
 await p.openWorkerChat(workerId)
 const sf=JSON.parse(frames[0].slice(8,-2)).id
 const event={ev:'action',id:'orch.tray',act:'tray.batch.stop'}
 expect(p.input(oscEvent({sf,...event,value:JSON.stringify([ref,'native'])}))).toEqual(ompEvent({...event,id:tray,value:'["native"]'}))
 expect(p.input(oscEvent({sf,ev:'act',id:tray,act:'tray.stop',item:'agent',value:ref}))).toHaveLength(0)
 expect(actions).toEqual([['tray.stop',workerId],['tray.stop',workerId]])
 const focus={ev:'action',id:'orch.worker.composer',act:'focus:native'}
 expect(p.input(oscEvent({sf,...focus}))).toEqual(ompEvent({...focus,id:ompEditor}))
})

function inspector(workers:TrayWorkerSnapshot[],readOnly=false){
 const injected:string[]=[],actions:string[][]=[],sent:string[]=[],ui=wireTree(true)
 const lease={readOnly}
 const p=new TspProxy({workers:()=>workers,readOnly:()=>lease.readOnly,action:(act,id)=>actions.push([act,id!]),
  sendWorker:id=>sent.push(id),retryWorker:async(id,dispatch)=>{actions.push([id,dispatch]);return true}},
  frame=>{if(frame.startsWith('\x1b_tsp;f;'))injected.push(frame)})
 const flush=()=>ui.apply(injected.splice(0).flatMap(frameOps))
 const mount=(s:number,ops:any[])=>{ui.apply(acpOps(p,s,ops));flush()}
 const input=(event:object,sf='acp')=>{
  const result=p.input(oscEvent({sf,...event}))
  flush()
  return result
 }
 return {p,ui,actions,sent,injected,lease,mount,flush,input}
}

test('ACP receipts offer Stop and Retry only while the coordinator holds the lease',()=>{
 const failed='w_fedcba9876543210'
 const {p,injected,ui,mount,lease,flush}=inspector([w(workerId,'running'),{...w(failed,'failed'),retryDispatchId:'d'}])
 mount(1,[...providerMount([]),userPrompt('wake',`Worker ${workerId} asks: Ready?\n\n---\n\nWorker ${failed} failed: Test failed.`)])
 const live='orch.receipt.wake.0',retry='orch.receipt.wake.1'
 for(const id of [live,retry])ui.apply(toggleRow(p,injected,id))
 injected.length=0
 expect(ui.children(live+'.acts')).toContain(live+'.stop')
 expect(ui.children(retry+'.acts')).toContain(retry+'.retry')
 lease.readOnly=true
 mount(2,[['set','acp.tray',{readonly:false}]])
 expect(ui.children(live+'.acts')).toEqual([live+'.open',live+'.chev'])
 expect(ui.children(retry+'.acts')).toEqual([retry+'.open',retry+'.chev'])
 lease.readOnly=false
 p.workersUpdated();flush()
 expect(ui.children(live+'.acts')).toContain(live+'.stop')
 expect(ui.children(retry+'.acts')).toContain(retry+'.retry')
})

test('readonly ACP Inspector permits worker inspection but not steering or mutation after displacement',()=>{
 const worker={...w(workerId,'running'),name:'Audit'}
 const {p,injected,sent,actions,ui,mount,flush}=inspector([worker,w('failed','failed')],true)
 mount(1,providerMount([providerCard('native','running','Audit')]))
 expect(ui.props('acp.tray')).toMatchObject({readonly:true,batch:false})
 expect(ui.props('orch.tray.'+workerId)?.actions).toBeFalsy()
 const value=ui.props('orch.tray.'+workerId)?.ref
 const event=(act:string)=>oscEvent({sf:'acp',ev:'action',id:'acp.tray',act,value})
 expect(p.input(event('tray.peek'))).toHaveLength(0);flush()
 expect(ui.props('orch.tray.peek.open')).toBeDefined()
 for(const action of ['stop','address','dismiss','retry'])expect(ui.props('orch.tray.peek.'+action)).toBeUndefined()
 for(const act of ['agent.steer','tray.retry','tray.stop','tray.kill','tray.dismiss','tray.dismiss_all','tray.model']){
  expect(p.input(event(act))).toHaveLength(0)
  expect(p.input(event(act+'=Audit'))).toHaveLength(0)
  p.dispatch(act+'='+worker.id,{})
 }
 expect(actions).toEqual([])
 expect(sent).toEqual([])
 expect(injected.join('')).not.toContain('orch.to.input.')
 expect(p.input(event('tray.open'))).toHaveLength(0)
 expect(injected.join('')).toContain('orch.worker.input.'+workerId)
})

test('ACP read-only native cards coexist with writable external menus, peeks, tape and batches',()=>{
 const live={...w(workerId,'running'),name:'Audit'}
 const failed={...w('w_failed','failed'),name:'Fix',retryDispatchId:'retry-turn'}
 const workers=[live,failed,w('Settled','done')]
 const {p,ui,mount,actions,sent,flush,input}=inspector(workers)
 const tray='acp.tray'
 mount(1,providerMount([providerCard('sub','running','Audit')]))
 const event=(act:string,value?:string)=>({ev:'action',id:tray,act,value})
 const local=(act:string,value?:string)=>expect(input(event(act,value))).toHaveLength(0)
 const ref=String(ui.props('orch.tray.'+live.id)!.ref)
 expect(ref).toBe('Audit-2')
 expect(ui.props(tray)).toMatchObject({readonly:false,batch:true,hub:true})
 mount(2,[['set',tray,{readonly:true,batch:false}]])
 expect(ui.props(tray)).toMatchObject({readonly:false,batch:true})
 for(const act of ['tray.stop','tray.kill','tray.dismiss','tray.retry','agent.steer']){
  local(act,'Audit')
  local(act+'=Audit')
  p.dispatch(act+'=Audit',{})
 }
 expect(actions).toEqual([])
 expect(ui.props('orch.retry')).toBeUndefined()
 expect(ui.props('orch.to.input.'+live.id)).toBeUndefined()
 local('tray.peek',ref)
 expect(ui.props('orch.tray.peek.stop')?.text).toBe('Stop')
 expect(ui.props('orch.tray.peek.address')?.text).toBe('Address')
 local('tray.peek','Fix')
 expect(ui.props('orch.tray.peek.dismiss')?.text).toBe('Dismiss')
 expect(ui.props('orch.tray.peek.retry')?.text).toBe('Retry')
 for(const act of ['tray.peek','tray.open']){
  const native=event(act,'Audit')
  expect(input(native)).toEqual(oscEvent({sf:'acp',...native}))
 }
 expect(ui.props('orch.tray.peek')).toBeUndefined()
 local('tray.stop',ref)
 local('tray.kill='+ref)
 local('tray.dismiss','Fix')
 local('tray.dismiss_all')
 local('tray.batch.stop',JSON.stringify([ref,'Audit',ref]))
 local('tray.batch.kill='+JSON.stringify(['Audit',ref]))
 expect(actions.splice(0)).toEqual([
  ['tray.stop',live.id],['tray.kill',live.id],['tray.dismiss',failed.id],
  ['tray.dismiss',failed.id],['tray.dismiss','Settled'],['tray.stop',live.id],['tray.kill',live.id]
 ])
 local('fleet.tape')
 expect(ui.props('orch.overlay.tape')).toBeDefined()
 local('fleet.tape','off')
 local('tray.retry','Fix')
 expect(ui.props('orch.retry')).toBeDefined()
 p.dispatch('orch.retry.confirm='+failed.id,{})
 expect(actions.splice(0)).toEqual([[failed.id,'retry-turn']])
 local('agent.steer',ref)
 expect(ui.props('orch.to.input.'+live.id)).toBeDefined()
 expect(sent).toEqual([])
 workers.length=0
 p.workersUpdated();flush()
 expect(ui.props(tray)).toMatchObject({readonly:true,batch:false,hub:true})
 expect(ui.children(tray)).toEqual(['sub'])
 local('tray.stop','Audit')
 local('tray.dismiss_all')
 expect(actions).toEqual([])
 const hub=event('agents.open')
 expect(input(hub)).toEqual(oscEvent({sf:'acp',...hub}))
})

const roster='orch.roster'
const layerMount=['add','layer','root',null,{id:'layer',k:'col'}]
const mainMount=['add','main','root',null,{id:'main',k:'col'}]
const openAgents=(id:string)=>({ev:'action',id,act:'agents.open'})
const rosterAct=(act:string)=>({ev:'action',id:roster,act})
const rosterSelect=(item:string,ev='select')=>({ev,id:roster,item})
const rosterActions=(ui:ReturnType<typeof wireTree>)=>(ui.props(roster)!.actions as {label:string}[]).map(a=>a.label)

test('phone hold and ACP Agents include grouped workers and open the selected native or external transcript',()=>{
 const live={...w(workerId,'running'),name:'Review',task:'Inspect the build'}
 const failed={...w('w_failed','failed'),name:'Repair',elapsedMs:185000}
 const done={...w('w_done','done'),name:'Finish',elapsedMs:3720000,summary:'All clear'}
 const workers=[live,failed,done]
 const {p,ui,mount,actions,input,flush}=inspector(workers)
 const native={...providerCard('child','running','Review'),c:[
  {id:'head',k:'row',p:{role:'omp.tray.head'},c:[
   {id:'name',k:'text',p:{role:'omp.tray.name',text:'Review'}},
   {id:'clock',k:'elapsed',p:{role:'omp.tray.time',age:4000}},
   {id:'tools',k:'row',p:{role:'omp.tray.tools'},c:[{id:'count',k:'text',p:{text:'/9'}}]}
  ]},{id:'doing',k:'text',p:{role:'omp.tray.doing',text:'Check docs'}}
 ]}
 mount(1,[mainMount,layerMount,...providerMount([native,providerCard('past','done','Past')])])
 expect(ui.props('orch.tray.'+done.id)).toBeUndefined()
 expect(ui.props('orch.roster.agent.'+done.id)).toMatchObject({name:'Finish',hidden:true,status:'done'})
 expect(ui.props('orch.roster.native.past')).toMatchObject({name:'Past',hidden:true,status:'done'})
 expect(ui.nodes.get('orch.roster.agent.'+done.id)?.parent).toBe('main')
 const open=openAgents('acp.tray')
 expect(input(open)).toHaveLength(0)
 expect(input(open)).toHaveLength(0)
 expect(ui.children('layer')).toEqual([roster])
 expect(ui.props(roster)).toMatchObject({title:'Agents',tap:'select',layout:'tree',selected:'worker:'+live.id,total:5,
  tab:'agents',tabs:[{id:'agents',label:'Agents'},{id:'activity',label:'Activity'}],
  order:['native:acp:child:Review','native:acp:past:Past','worker:'+live.id,'worker:'+failed.id,'worker:'+done.id],
  items:[
   {id:'native:acp:child:Review',label:'Review',detail:'Check docs',facts:{tools:9,time:'4s'}},
   {id:'native:acp:past:Past',badges:[{text:'Done',tone:'success'}]},
   {id:'worker:'+live.id,label:'Review-2',detail:live.task,badges:[{text:'Running',tone:'accent'}],facts:{tools:15,time:'19s'}},
   {id:'worker:'+failed.id,label:'Repair',badges:[{text:'Failed',tone:'error'}],facts:{tools:15,time:'3m 05s'}},
   {id:'worker:'+done.id,label:'Finish',badges:[{text:'Done',tone:'success'}],facts:{tools:15,time:'1h 02m'}}
  ]})
 expect(rosterActions(ui)).toEqual(['Open transcript','Stop','Close'])
 input(rosterAct('stop:worker:'+live.id))
 input(rosterSelect('worker:'+failed.id))
 expect(rosterActions(ui)).toEqual(['Open transcript','Dismiss','Close'])
 input(rosterAct('stop:worker:'+failed.id))
 input(rosterAct('dismiss:worker:'+failed.id))
 input(rosterSelect('worker:'+done.id))
 expect(ui.props(roster+'.preview')?.text).toContain(done.summary)
 input(rosterAct('dismiss:worker:'+done.id))
 input(rosterSelect('native:acp:child:Review'))
 expect(rosterActions(ui)).toEqual(['Open transcript','Close'])
 input(rosterAct('stop'))
 input(rosterAct('dismiss'))
 expect(actions).toEqual([['tray.stop',live.id],['tray.dismiss',failed.id],['tray.dismiss',done.id]])
 expect(input(rosterAct('open:native:acp:child:Review'))).toEqual(oscEvent({sf:'acp',ev:'action',id:'acp.tray',act:'tray.open',value:'Review'}))
 expect(ui.children('layer')).toEqual([])
 input(open)
 expect(input(rosterSelect('native:acp:past:Past','activate'))).toEqual(oscEvent({sf:'acp',ev:'action',id:'acp.tray',act:'tray.open',value:'Past'}))
 input(open)
 expect(input(rosterSelect('worker:'+done.id,'activate'))).toHaveLength(0)
 expect(ui.props('orch.worker.input.'+done.id)).toBeDefined()
 expect(ui.children('layer')).toEqual([])
 p.exitWorkerChat();flush()
 input(open)
 input(rosterAct('close'))
 expect(ui.children('layer')).toEqual([])
})

test('standalone phone Agents follows lease changes, keyboard navigation and session teardown',()=>{
 const workers=[w('Live','running'),w('Done','done')]
 const {p,ui,mount,actions,input,flush,lease}=inspector(workers)
 mount(1,[mainMount,layerMount,composerMount])
 const open=openAgents('orch.tray')
 expect(ui.props('orch.tray')).toMatchObject({hub:true,readonly:false})
 input(open)
 expect(ui.props(roster)?.order).toEqual(['worker:Live','worker:Done'])
 lease.readOnly=true
 p.workersUpdated();flush()
 expect(rosterActions(ui)).toEqual(['Open transcript','Close'])
 input(rosterAct('stop:worker:Live'))
 expect(p.input(Buffer.from('\x1b[B'))).toHaveLength(0);flush()
 expect(ui.props(roster)?.selected).toBe('worker:Done')
 input(rosterAct('dismiss:worker:Done'))
 expect(actions).toEqual([])
 expect(p.input(Buffer.from('\x1b'))).toHaveLength(0);flush()
 expect(ui.children('layer')).toEqual([])
 expect(p.input(Buffer.from('hello'))).toEqual(Buffer.from('hello'))
 input(open)
 input(rosterAct('open:worker:Live'))
 expect(ui.props('orch.worker.input.Live')?.readonly).toBe(true)
 p.input(oscAck(p.outS));flush()
 p.exitWorkerChat();flush()
 lease.readOnly=false
 input(open)
 input(rosterSelect('worker:Done'))
 workers.pop()
 p.workersUpdated();flush()
 expect(ui.props(roster)?.selected).toBeNull()
 input(rosterAct('dismiss'))
 expect(actions).toEqual([])
 for(const transcript of [false,true]){
  input(open)
  p.resetSession(transcript);flush()
  expect(ui.children('layer')).toEqual([])
  expect(input(rosterAct('stop'))).toHaveLength(0)
  expect(actions).toEqual([])
  p.workersUpdated();flush()
 }
 input(open)
 workers.length=0
 p.workersUpdated();flush()
 expect(ui.children('layer')).toEqual([])
 expect(ui.props('orch.tray')?.hub).toBe(false)
})

test('omp tray and HUD Agents include native tray and transcript agents and preserve the native hub',()=>{
 const {p,ui,input,flush}=inspector([w('Live','running'),w('Done','done')])
 const tray='dock/3~1',seg='agents.segment'
 ompOpen(p)
 ui.apply(ompOps(p,1,[...ompMount,layerMount,['set',tray,{hub:true}],
  ['add','child',tray,null,providerCard('child','running','Native')],
  ['add',seg,'dock/0',null,{id:seg,k:'row',p:{role:'omp.hud.seg',actions:{click:'agents.open'}}}],
  ['add','task','main',null,{id:'task',k:'agent',p:{name:'Native>Nested',task:'Audit',status:'done',stats:{tools:3,took:62000}}}]
 ]));flush()
 const send=(event:object)=>input(event,ompSurface)
 expect(send(openAgents(seg))).toHaveLength(0)
 expect(ui.props(roster)?.order).toEqual(['native:Native','native:Native.Nested','worker:Live','worker:Done'])
 expect((ui.props(roster)?.items as object[])[1]).toMatchObject({depth:1,detail:'Audit',facts:{tools:3,time:'1m 02s'}})
 expect(send(rosterAct('native'))).toEqual(ompEvent(openAgents(seg)))
 expect(send(openAgents(tray))).toHaveLength(0)
 send(rosterSelect('native:Native'))
 expect(send(rosterAct('kill'))).toEqual(ompEvent({ev:'action',id:tray,act:'tray.kill',value:'Native'}))
 expect(ui.children('layer')).toEqual([])
 send(openAgents(tray))
 expect(send(rosterSelect('native:Native.Nested','activate'))).toEqual(ompEvent({ev:'action',id:ompEditor,act:'focus:Native.Nested'}))
 send(openAgents(tray))
 expect(send(rosterSelect('native:Native','activate'))).toEqual(ompEvent({ev:'action',id:tray,act:'tray.open',value:'Native'}))
 send(openAgents(tray))
 send(rosterSelect('worker:Live'))
 expect(p.input(Buffer.from('\r'))).toHaveLength(0);flush()
 expect(ui.props('orch.worker.input.Live')).toBeDefined()
 expect(ui.children('layer')).toEqual([])
})

test('worker screen Agent Hub handles the phone’s pending Kill and forwards native Open on the parent surface',async()=>{
 const {p,injected,actions}=setup([w('Build','running'),w('Review','done')],async id=>screenDetail(id))
 p.input(inlineHello)
 acpOps(p,1,[mainMount,layerMount,...providerMount([providerCard('native','running','Child')])])
 await p.openWorkerChat('Build')
 const sf=tspFrameBody(injected.at(-1)!).sf
 expect(sf).toStartWith('orch.worker.screen.')
 const ui=wireTree(true)
 const flush=()=>{
  while(injected.length){
   const frame=tspFrameBody(injected.shift()!)
   if(frame.sf!==sf)continue
   ui.apply(frame.ops)
   p.input(oscAck(frame.s,sf))
  }
 }
 const send=(event:object)=>{
  const bytes=p.input(oscEvent({sf,...event}))
  flush()
  return bytes
 }
 flush()
 expect(ui.props('orch.tray')).toMatchObject({hub:true,batch:true,readonly:false})
 expect(ui.props('orch.roster.agent.Review')?.name).toBe('Review')
 const open=openAgents('orch.tray')
 send(open)
 expect(ui.props(roster)).toMatchObject({order:['native:acp:native:Child','worker:Build','worker:Review'],tab:'agents',
  tabs:[{id:'agents'},{id:'activity'}]})
 send({...rosterAct('tab'),value:'activity'})
 expect(ui.children('layer')).toEqual(['orch.overlay.tape'])
 send({ev:'action',id:'orch.tape',act:'fleet.tape',value:'off'})
 send(open)
 send(rosterSelect('missing'))
 send(rosterAct('kill'))
 send(rosterSelect('Child'))
 send(rosterAct('kill'))
 expect(actions).toEqual([])
 send(rosterAct('close'))
 send(open)
 send(rosterSelect('Build'))
 send(rosterAct('kill'))
 expect(actions).toEqual([['tray.kill','Build']])
 expect(ui.children('layer')).toEqual([])
 send(open)
 send(rosterSelect('native:acp:native:Child'))
 expect(send(rosterAct('open:native:acp:native:Child'))).toEqual(oscEvent({sf:'acp',ev:'action',id:'acp.tray',act:'tray.open',value:'Child'}))
 expect(ui.children('layer')).toEqual([])
 expect(send(rosterAct('kill'))).toHaveLength(0)
 expect(actions).toEqual([['tray.kill','Build']])
})

test('a delayed Escape closes only the active Agents picker and surface teardown drops stale events',()=>{
 const {p,mount,ui,flush,input,actions}=inspector([w('Live','running')])
 mount(1,[mainMount,layerMount,composerMount])
 const open=openAgents('orch.tray')
 input(open)
 vi.useFakeTimers()
 try{
  expect(p.input(Buffer.from('\x1b'),true)).toHaveLength(0)
  vi.advanceTimersByTime(31);flush()
  expect(ui.children('layer')).toEqual([])
 }finally{vi.useRealTimers()}
 input(open)
 const out=Buffer.from(p.output(Buffer.from(apc('x',{id:'acp',keep:true})))).toString()
 expect(out).toContain(JSON.stringify(['del',roster]))
 ompOpen(p)
 expect(input(rosterAct('stop'),ompSurface)).toHaveLength(0)
 expect(actions).toEqual([])
})

test.each(['running','done'] as const)('removing the selected %s worker never retargets its actions or keys to the next worker',status=>{
 const workers=[w('Alpha',status),w('Beta',status)]
 const {p,ui,mount,input,flush,actions}=inspector(workers)
 const verb=status==='running'?'stop':'dismiss'
 mount(1,[mainMount,layerMount,composerMount])
 input(openAgents('orch.tray'))
 input(rosterSelect('worker:Alpha'))
 const bar=(ui.props(roster)?.actions as {id:string}[]).map(action=>action.id)
 expect(bar).toEqual(['open:worker:Alpha',verb+':worker:Alpha','close'])
 workers.shift()
 p.workersUpdated();flush()
 expect(ui.props(roster)).toMatchObject({order:['worker:Beta'],selected:null})
 expect(rosterActions(ui)).toEqual(['Close'])
 input(rosterSelect('worker:Alpha'))
 input(rosterSelect('worker:Alpha','activate'))
 for(const act of [bar[0],bar[1],verb,'open','kill'])expect(input(rosterAct(act))).toHaveLength(0)
 for(const key of ['x','\r'])expect(p.input(Buffer.from(key))).toHaveLength(0)
 flush()
 expect(actions).toEqual([])
 expect(ui.props('orch.worker.input.Beta')).toBeUndefined()
 expect(ui.props(roster)?.selected).toBeNull()
 input(rosterSelect('worker:Beta'))
 input(rosterSelect('worker:Alpha'))
 input(rosterAct(bar[1]))
 input(rosterAct(bar[0]))
 input(rosterAct('kill'))
 expect(actions).toEqual([])
 expect(ui.props(roster)?.selected).toBe('worker:Beta')
 expect(p.input(Buffer.from('x'))).toHaveLength(0)
 expect(actions).toEqual([['tray.'+verb,'Beta']])
})

test.each(['acp','omp'])('%s native overlays take the keyboard from the mixed Agents picker',surface=>{
 const {p,ui,actions,flush,input}=inspector([w('Alpha','running')])
 const omp=surface==='omp',sf=omp?ompSurface:'acp'
 if(omp)ompOpen(p)
 const mount=(s:number,ops:any[])=>{ui.apply((omp?ompOps:acpOps)(p,s,ops));flush()}
 mount(1,omp?[...ompMount,layerMount]:[mainMount,layerMount,composerMount])
 const open=()=>input(openAgents(omp?'dock/3~1':'orch.tray'),sf)
 open()
 expect(ui.children('layer')).toEqual([roster])
 const id='child.picker'
 mount(2,[['add',id,'layer',null,{id,k:'picker',p:{title:'Model'}}],['focus',id]])
 expect(ui.children('layer')).toEqual([id])
 open()
 expect(ui.props(roster)).toBeUndefined()
 for(const key of ['x','\r','\x1b','typed text'])expect(p.input(Buffer.from(key))).toEqual(Buffer.from(key))
 expect(input(rosterAct('stop:worker:Alpha'),sf)).toHaveLength(0)
 expect(actions).toEqual([])
 mount(3,[['del',id]])
 open()
 expect(ui.children('layer')).toEqual([roster])
 const dialog={id:'dialog',k:'col',p:{role:'omp.dock.dialog'},c:[{id:'answer',k:'editor'}]}
 const focus=['focus','answer']
 const result=(omp?ompOps:acpOps)(p,4,[['add','dialog',omp?ompComposer:'dock.composer',null,dialog],focus])
 expect(result).toContainEqual(focus)
 ui.apply(result);flush()
 expect(ui.children('layer')).toEqual([])
 expect(p.input(Buffer.from('x\r\x1b'))).toEqual(Buffer.from('x\r\x1b'))
 expect(actions).toEqual([])
})

test('main Agent Hub consumes Tern phone pending Kill for the viewed worker and protects ACP native agents',async()=>{
 const {p,ui,mount,actions,input,lease,flush}=inspector([w('Alpha','running'),{...w('w_b','running'),name:'Beta'}])
 mount(1,[mainMount,layerMount,...providerMount([providerCard('child','running','Native')])])
 const open=openAgents('acp.tray')
 input(open)
 expect(ui.props(roster)).toMatchObject({noun:'agents',tab:'agents',tabs:[{id:'agents'},{id:'activity'}]})
 for(const name of ['Native','missing','Beta']){
  input(rosterSelect(name))
  expect(input(rosterAct('kill'))).toHaveLength(0)
 }
 expect(actions).toEqual([])
 input(rosterAct('close'))
 await p.openWorkerChat('w_b');flush()
 input(open)
 input(rosterSelect('Beta'))
 expect(ui.props(roster)?.selected).toBe('worker:w_b')
 expect(input(rosterAct('kill'))).toHaveLength(0)
 expect(actions.splice(0)).toEqual([['tray.kill','w_b']])
 expect(ui.children('layer')).toEqual([])
 input(open)
 input(rosterSelect('worker:Alpha'))
 lease.readOnly=true
 input(rosterAct('kill'))
 expect(actions).toEqual([])
})

test('a native namesake arriving after selection cannot take over an external transcript action',()=>{
 const {ui,mount,input}=inspector([{...w('w_a','running'),name:'Audit'}])
 mount(1,[mainMount,layerMount,composerMount])
 input(openAgents('orch.tray'))
 const original=(ui.props(roster)?.actions as {id:string}[])[0].id
 expect(original).toBe('open:worker:w_a')
 mount(2,[providerMount([providerCard('child','running','Audit')])[0]])
 expect(ui.props(roster)).toMatchObject({selected:'worker:w_a',items:[
  {id:'native:acp:child:Audit',label:'Audit'},{id:'worker:w_a',label:'Audit-2'}
 ]})
 expect(input(rosterAct('open:native:acp:child:Audit'))).toHaveLength(0)
 expect(ui.props(roster)?.selected).toBe('worker:w_a')
 expect(input(rosterAct(original))).toHaveLength(0)
 expect(ui.props('orch.worker.input.w_a')).toBeDefined()
 expect(ui.children('layer')).toEqual([])
})

test('focus:Main returns to the omp session even with a worker named Main',()=>{
 const {p,ui,flush,input}=inspector([{...w('w_a','running'),name:'Main'}])
 ompOpen(p)
 ui.apply(ompOps(p,1,ompMount));flush()
 const focus=(id:string,ref:string)=>({ev:'action',id,act:'focus:'+ref})
 const back=focus(ompEditor,'Main')
 expect(ui.props('orch.tray.w_a')?.ref).toBe('Main-2')
 expect(input(back,ompSurface)).toEqual(ompEvent(back))
 expect(ui.props('orch.worker.input.w_a')).toBeUndefined()
 expect(input(focus(ompEditor,'Main-2'),ompSurface)).toHaveLength(0)
 expect(ui.props('orch.worker.input.w_a')).toBeDefined()
 expect(input(focus('orch.worker.composer','Main'),ompSurface)).toEqual(ompEvent(back))
 expect(ui.props('orch.worker.input.w_a')).toBeUndefined()
 input(focus(ompEditor,'Main-2'),ompSurface)
 const exit=focus('n.focus.exit','Main')
 expect(input(exit,ompSurface)).toEqual(ompEvent(exit))
 expect(ui.props('orch.worker.input.w_a')).toBeUndefined()
 p.resetSession();p.workersUpdated();flush()
 expect(ui.props('orch.tray.w_a')?.ref).toBe('Main-2')
 expect(input(back,ompSurface)).toEqual(ompEvent(back))
})

test('read-only omp keeps native transcripts accessible without forwarding the mutable native hub',()=>{
 const workers=[w('Live','running')]
 const {p,ui,input,flush,lease,actions}=inspector(workers)
 const tray='dock/3~1',open=openAgents(tray)
 ompOpen(p)
 ui.apply(ompOps(p,1,[...ompMount,layerMount,['set',tray,{hub:true}],
  ['add','child',tray,null,providerCard('child','running','Native')]]));flush()
 const send=(event:object)=>input(event,ompSurface)
 send(open)
 expect(rosterActions(ui)).toContain('Native agents')
 lease.readOnly=true
 expect(send(rosterAct('native'))).toHaveLength(0)
 p.workersUpdated();flush()
 expect(rosterActions(ui)).toEqual(['Open transcript','Close'])
 send(rosterSelect('native:Native'))
 expect(send(rosterAct('kill'))).toHaveLength(0)
 expect(send(rosterAct('open:native:Native'))).toEqual(ompEvent({ev:'action',id:tray,act:'tray.open',value:'Native'}))
 workers.length=0
 p.workersUpdated();flush()
 expect(send(open)).toHaveLength(0)
 expect(rosterActions(ui)).toEqual(['Open transcript','Close'])
 expect(send(rosterAct('native'))).toHaveLength(0)
 expect(actions).toEqual([])
 p.input(oscAck(p.outS,ompSurface));flush()
 send(rosterAct('close'))
 lease.readOnly=false
 expect(send(open)).toEqual(ompEvent(open))
})

function phoneAgentView(viewed:string,workers:TrayWorkerSnapshot[],readOnly=false,agentProps:Record<string,unknown>={}){
 const inspectorView=inspector(workers,readOnly)
 const {p,ui,flush,input}=inspectorView
 const parent=viewed==='LedgerScan'?[{id:'n.focus.crumb:CreditAudit',k:'text',
  p:{role:'omp.composer.crumb',text:'CreditAudit',actions:{click:'focus:CreditAudit'}}}]:[]
 const focus={id:'n.focus',k:'row',p:{role:'omp.composer.focus'},c:[
  ...parent,
  {id:'n.focus.agent',k:'text',p:{role:'omp.composer.agent',text:viewed,...agentProps}},
  {id:'n.focus.exit',k:'row',p:{role:'omp.composer.exit',actions:{click:'focus:Main'}}}
 ]}
 const editor={id:'n',k:'col',p:{role:'omp.editor'},c:[focus,
  {id:'n.line',k:'row',p:{role:'omp.composer.line'},c:[{id:'n.input',k:'editor'}]},
  {id:'n.bar',k:'row',p:{role:'omp.composer.bar'}}
 ]}
 const segment={id:'hud.running.agents',k:'row',p:{role:'omp.hud.seg',actions:{click:'agents.open'}}}
 ompOpen(p)
 ui.apply(ompOps(p,1,[...ompMount.slice(0,2),layerMount,
  ['add','hud','dock',null,{id:'hud',k:'row',p:{role:'omp.hud'},c:[segment]}],
  ['add','g','dock',null,{id:'g',k:'col',c:[editor]}]
 ]));flush()
 const send=(event:object)=>input(event,ompSurface)
 return {...inspectorView,send,open:()=>send(openAgents(segment.id))}
}

test.each([['inside','CreditAudit'],['nested','LedgerScan']])('phone-agents-%s reserves the viewed native agent for pending Kill',(_,name)=>{
 const worker={...w('w_a','running'),name}
 const {p,ui,send,open,actions,flush}=phoneAgentView(name,[worker])
 expect(ui.props('orch.tray.w_a')?.ref).toBe(name+'-2')
 expect(open()).toHaveLength(0)
 send(rosterSelect(name))
 expect(ui.props(roster)?.selected).toBe('native:'+name)
 expect(send(rosterAct('kill'))).toHaveLength(0)
 expect(actions).toEqual([])
 send(rosterAct('close'))
 p.resetSession();p.workersUpdated();flush()
 expect(ui.props('orch.tray.w_a')?.ref).toBe(name+'-2')
 open()
 send(rosterSelect(name))
 send(rosterAct('kill'))
 expect(actions).toEqual([])
 send(rosterSelect(name+'-2'))
 send(rosterAct('kill'))
 expect(actions).toEqual([])
 send(rosterSelect('worker:'+worker.id))
 send(rosterAct('kill'))
 expect(actions).toEqual([['tray.kill',worker.id]])
})

test('a late native composer name invalidates a pending worker Kill across text and span updates',()=>{
 const workers=['Audit','AuditLog','Build','Review'].map((name,i)=>({...w('w_'+i,'running'),name}))
 const {p,ui,flush,send,open,actions}=phoneAgentView('Other',workers)
 open()
 send(rosterSelect('worker:w_0'))
 const id='n.focus.agent'
 const patches=[['text',id,'replace','Audit'],['text',id,'append','Log'],['splice',id,0,8,'Build'],['set',id,{spans:[{t:'Review'}]}]]
 for(const [i,op] of patches.entries()){
  ui.apply(ompOps(p,i+2,[op]));flush()
  const worker=workers[i]
  expect(ui.props('orch.tray.'+worker.id)?.ref).toBe(worker.name+'-2')
  send(rosterAct('kill'))
  send(rosterSelect('native:'+worker.name))
  expect(ui.props(roster)?.selected).toBe('native:'+worker.name)
  send(rosterAct('kill'))
  expect(actions).toEqual([])
 }
})

test('replacing a native ACP card with the same label invalidates its selection, Open button and activation',()=>{
 const {p,ui,mount,input}=inspector([w('Live','running')])
 mount(1,[mainMount,layerMount,...providerMount([providerCard('first','running','Review')])])
 input(openAgents('acp.tray'))
 const first='native:acp:first:Review',second='native:acp:second:Review'
 input(rosterSelect(first))
 const staleOpen=(ui.props(roster)?.actions as {id:string}[])[0].id
 expect(staleOpen).toBe('open:'+first)
 mount(2,[['del','first'],['add','second','acp.tray',null,providerCard('second','running','Review')]])
 expect(ui.props(roster)).toMatchObject({selected:null,order:[second,'worker:Live']})
 expect(input(rosterSelect(first))).toHaveLength(0)
 expect(input(rosterAct(staleOpen))).toHaveLength(0)
 expect(input(rosterSelect(first,'activate'))).toHaveLength(0)
 expect(p.input(Buffer.from('\r'))).toHaveLength(0)
 input(rosterSelect(second))
 expect(input(rosterAct(staleOpen))).toHaveLength(0)
 expect(input(rosterAct('open:'+second))).toEqual(oscEvent({sf:'acp',ev:'action',id:'acp.tray',act:'tray.open',value:'Review'}))
})

test('read-only nested omp Agents navigates the current agent, parent and main session without a tray or task rows',()=>{
 const {p,ui,open,send,actions,flush}=phoneAgentView('LedgerScan',[],true)
 for(const [name,id] of [['LedgerScan','n'],['CreditAudit','n.focus.crumb:CreditAudit'],['Main','n.focus.exit']]){
  expect(open()).toHaveLength(0)
  expect(ui.children('layer')).toEqual([roster])
  expect(ui.props(roster)).toMatchObject({noun:'agents',tab:'agents',tabs:[{id:'agents'},{id:'activity'}]})
  expect(ui.props(roster)?.order).toEqual(['native:CreditAudit','native:LedgerScan','native:Main'])
  send(rosterSelect('native:'+name))
  p.input(oscAck(p.outS,ompSurface));flush()
  expect(rosterActions(ui)).toEqual(['Open transcript','Close'])
  for(const act of ['kill','revive','stop','dismiss','stop:native:'+name,'dismiss:native:'+name,'native'])expect(send(rosterAct(act))).toHaveLength(0)
  expect(p.input(Buffer.from('x'))).toHaveLength(0)
  expect(send(rosterAct('open:native:'+name))).toEqual(ompEvent({ev:'action',id,act:'focus:'+name}))
  expect(ui.children('layer')).toEqual([])
 }
 ui.apply(ompOps(p,2,[['del','n.focus']]));flush()
 expect(open()).toHaveLength(0)
 expect(ui.props(roster)).toMatchObject({total:0,order:[],empty:'No subagents yet'})
 expect(rosterActions(ui)).toEqual(['Close'])
 send(rosterAct('close'))
 expect(ui.children('layer')).toEqual([roster])
 p.input(oscAck(p.outS,ompSurface));flush()
 expect(ui.children('layer')).toEqual([])
 expect(actions).toEqual([])
})

test.each([['inside','CreditAudit'],['nested','LedgerScan']])('phone-agents-%s uses the visible spans for native pending Kill even with stale text',(_,name)=>{
 const worker={...w('w_a','running'),name}
 const spans=[name.slice(0,3),{text:'ignored',t:name.slice(3)},null,{t:1},['ignored']]
 const {p,ui,open,send,flush,actions}=phoneAgentView(name,[worker],false,{text:'Stale',spans})
 const agent='n.focus.agent'
 expect(ui.props('orch.tray.w_a')?.ref).toBe(name+'-2')
 const verify=()=>{
  open()
  expect(ui.props(roster)?.items).toContainEqual(expect.objectContaining({id:'native:'+name,label:name}))
  expect(ui.props(roster)?.order).not.toContain('native:Stale')
  send(rosterSelect(name))
  expect(ui.props(roster)?.selected).toBe('native:'+name)
  expect(send(rosterAct('kill'))).toHaveLength(0)
  expect(actions).toEqual([])
  send(rosterAct('close'))
 }
 verify()
 ui.apply(ompOps(p,2,[['set',agent,{text:'Other'}],['text',agent,'append','Agent'],['splice',agent,0,5,'Next']]));flush()
 verify()
 ui.apply(ompOps(p,3,[['set',agent,{spans:[]}]]));flush()
 open()
 expect(ui.props(roster)?.order).not.toContain('native:'+name)
 expect(ui.props(roster)?.order).not.toContain('native:NextAgent')
 send(rosterAct('close'))
 ui.apply(ompOps(p,4,[['set',agent,{spans:null}]]));flush()
 open()
 expect(ui.props(roster)?.order).toContain('native:NextAgent')
})

test.each(['before open','before select','before kill'])('an external phone Kill cannot cross to a native card arriving %s',async when=>{
 const {p,ui,input,flush,actions}=inspector([{...w('w_a','running'),name:'Audit'}])
 const tray='dock/3~1'
 ompOpen(p)
 ui.apply(ompOps(p,1,[...ompMount,layerMount,['set',tray,{hub:true}]]));flush()
 await p.openWorkerChat('w_a');flush()
 const captured=String(ui.props('orch.composer.agent')?.text)
 expect(captured).toBe('Audit')
 const send=(event:object)=>input(event,ompSurface)
 const arrive=()=>{
  ui.apply(ompOps(p,2,[['add','late',tray,null,providerCard('late','running',captured)]]));flush()
  expect(ui.props('orch.tray.w_a')?.ref).toBe('Audit-2')
 }
 if(when==='before open')arrive()
 send(openAgents(tray))
 if(when==='before select')arrive()
 send(rosterSelect(captured))
 if(when==='before kill')arrive()
 expect(send(rosterAct('kill'))).toHaveLength(0)
 expect(actions).toEqual([])
 expect(ui.props('orch.worker.input.w_a')).toBeDefined()
 expect(ui.props(roster)?.selected).toBe('worker:w_a')
 send(rosterAct('close'))
 send(openAgents(tray))
 send(rosterSelect('Audit-2'))
 expect(send(rosterAct('kill'))).toHaveLength(0)
 expect(actions).toEqual([['tray.kill','w_a']])
})

test('a worker screen binds a pending phone Kill to its rendered worker across native tray updates',async()=>{
 const {p,injected,actions}=setup([{...w('w_a','running'),name:'Audit'}],async id=>screenDetail(id))
 p.input(inlineHello)
 ompOpen(p)
 const tray='dock/3~1'
 ompOps(p,1,[...ompMount,layerMount,['set',tray,{hub:true}]])
 await p.openWorkerChat('w_a')
 const sf=tspFrameBody(injected.at(-1)!).sf
 expect(sf).toStartWith('orch.worker.screen.')
 const send=(event:object)=>p.input(oscEvent({sf,...event}))
 p.input(oscAck(2,sf))
 send(openAgents('orch.tray'))
 const opened=tspFrameBody(injected.at(-1)!)
 expect(opened.sf).toBe(sf)
 expect(opened.ops.some(([op,id]:string[])=>op==='add'&&id===roster)).toBe(true)
 p.input(oscAck(opened.s,sf))
 ompOps(p,2,[['add','late',tray,null,providerCard('late','running','Audit')]])
 expect(injected.join('')).toContain('Audit-2')
 send(rosterSelect('Audit'))
 expect(send(rosterAct('kill'))).toHaveLength(0)
 expect(actions).toEqual([])
})

test('a native pending Kill never falls back to an external alias when the viewed native agent changes',()=>{
 const {p,ui,open,send,flush,actions}=phoneAgentView('Audit',[{...w('w_a','running'),name:'Audit'}])
 const tray='dock/3~1'
 ui.apply(ompOps(p,2,[['add',tray,'dock','g',{id:tray,k:'col',p:{role:'omp.tray',hub:true},c:[providerCard('first','running','Audit')]}]]));flush()
 open()
 ui.apply(ompOps(p,3,[['del','first'],['add','second',tray,null,providerCard('second','running','Audit')]]));flush()
 send(rosterSelect('Audit'))
 expect(send(rosterAct('kill'))).toHaveLength(0)
 expect(actions).toEqual([])
 send(rosterAct('close'))
 open()
 send(rosterSelect('Audit'))
 expect(send(rosterAct('kill'))).toEqual(ompEvent({ev:'action',id:tray,act:'tray.kill',value:'Audit'}))
 expect(actions).toEqual([])
})

test('pending Kill rejects names that are also picker row IDs in the other domain',async()=>{
 const {p,ui,flush,open,send,actions}=phoneAgentView('worker:w_a',[{...w('w_a','running'),name:'native:Audit'}])
 const tray='dock/3~1'
 ui.apply(ompOps(p,2,[['add',tray,'dock','g',{id:tray,k:'col',p:{role:'omp.tray',hub:true},c:[
  providerCard('a','running','Audit'),providerCard('b','running','worker:w_a')
 ]}]]));flush()
 open()
 send(rosterSelect('worker:w_a'))
 expect(send(rosterAct('kill'))).toHaveLength(0)
 expect(actions).toEqual([])
 send(rosterAct('close'))
 await p.openWorkerChat('w_a');flush()
 expect(ui.props('orch.composer.agent')?.text).toBe('native:Audit')
 open()
 send(rosterSelect('native:Audit'))
 expect(send(rosterAct('kill'))).toHaveLength(0)
 expect(actions).toEqual([])
})

function nativeHubPicker(tab:'activity'|'agents'='agents'){
 const item='CreditAudit'
 const activity=tab==='activity'
 return {id:'0',k:'picker',p:{title:'Agents',icon:'users',size:'lg',
  tabs:[{id:'agents',label:'Agents'},{id:'activity',label:'Activity'}],tab,noun:activity?'events':'agents',selected:item,
  items:[{id:item,label:item,dot:'pending'}],order:[item],actions:[
   {id:'open',label:'Open transcript',keys:['enter'],primary:true},
   ...activity?[{id:'follow',label:'Follow',keys:['space']},{id:'agents',label:'All agents',keys:['s']}]:
    [{id:'revive',label:'Revive',keys:['r']},{id:'kill',label:'Kill',keys:['x'],danger:true},{id:'view',label:'By parent',keys:['t']}],
   {id:'filter',label:'Filter',keys:['/']},{id:'close',label:'Close',keys:['esc'],end:true}
  ]}}
}

function boundPhoneTray(replace:boolean,native:boolean){
 const route={pane:'pane',windowKey:'window',connection:crypto.randomUUID(),provider:'omp'}
 const original={...w('w_original','running'),name:native?'CreditAudit':'Build'}
 const current=replace?{...original,id:'w_replacement'}:original
 let binding:CoordinatorBinding={...route,id:'first',sessionId:'one',generation:1,readOnly:true}
 let stream!:ReadableStreamDefaultController<Uint8Array>
 const ready=Array.from({length:3},()=>Promise.withResolvers<void>())
 const publish=(type:string,worker?:TrayWorkerSnapshot)=>stream.enqueue(new TextEncoder().encode(JSON.stringify({type,binding,workers:worker?[worker]:[]})+'\n'))
 const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(req){
  switch(new URL(req.url).pathname){
   case '/api/coordinators/current':return Response.json(binding)
   case '/api/coordinators/detach':return Response.json({ok:true})
   case '/tray/stream':return new Response(new ReadableStream<Uint8Array>({start(controller){
    stream=controller
    publish('snapshot',original)
   }}))
   default:return new Response(null,{status:404})
  }
 }})
 const actions:string[][]=[],resets:boolean[]=[],ui=wireTree(true),focus:string[]=[],frames:{s:number;ops:any[]}[]=[]
 let workers:TrayWorkerSnapshot[]=[]
 let tray!:TraySession
 const p=new TspProxy({workers:()=>workers,readOnly:()=>tray.readOnly,action:(act,id)=>actions.push([act,id!])},
  frame=>{
   if(!frame.startsWith('\x1b_tsp;f;'))return
   const {s,ops}=tspFrameBody(frame)
   frames.push({s,ops})
   ui.apply(ops)
   for(const [op,id] of ops)if(op==='focus')focus.push(id)
  },undefined,'omp')
 const bridge=createTrayBridge({pane:route.pane,sourceAgent:route.provider,proxy:()=>p,
  onWorkers:next=>{workers=next},isReadOnly:()=>tray.readOnly,request:(path,body,write)=>tray.request(path,body,write)})
 tray=new TraySession(route,async()=>({url:server.url.origin,token:'fixture'}),()=>'.',
  transcript=>{resets.push(transcript);bridge.reset(transcript)},message=>{
   bridge.event(message)
   if(message.binding)ready[message.binding.generation-1].resolve()
  },error=>ready[binding.generation-1].reject(error))
 const send=(event:object)=>expect(p.input(ompEvent(event))).toHaveLength(0)
 const open=()=>send(openAgents('dock/3~1'))
 const ack=(s=p.outS)=>p.input(oscAck(s,ompSurface))
 const settle=()=>{
  for(let i=0;i<8;i++){
   const before=p.outS
   ack()
   if(p.outS===before)return
  }
  throw new Error('Frame credits did not settle')
 }
 const start=async()=>{
  ompOpen(p)
  ui.apply(ompOps(p,1,[...ompMount,layerMount]))
  ack()
  tray.start()
  await ready[0].promise
  expect(tray.readOnly).toBe(true)
  ack()
  await p.openWorkerChat(original.id)
  ack()
  expect(ui.props('orch.composer.agent')?.text).toBe(original.name)
 }
 const rebind=async()=>{
  binding={...binding,generation:binding.generation+1,readOnly:false,...(replace?{id:'second',sessionId:'two'}:{})}
  publish('update',native?undefined:current)
  await ready[binding.generation-1].promise
  expect(tray.readOnly).toBe(false)
 }
 const close=async()=>{
  await tray.close(true)
  server.stop(true)
 }
 return {p,ui,actions,resets,focus,frames,current,name:original.name,send,open,ack,settle,start,rebind,close}
}

test.each(['browse only','lease','replacement session','repeated','activity lease','activity replacement','activity native'])('phone hub drains read-only Kill and accepts the first fresh confirmation after rebind (%s)',async change=>{
 const activity=change.startsWith('activity')
 const native=change==='activity native'
 const replace=change.includes('replacement')||native
 const {p,ui,actions,resets,focus,current,name,send,open,ack,start,rebind,close}=boundPhoneTray(replace,native)
 try{
  await start()
  if(activity)ui.apply(ompOps(p,2,[['add','0','layer',null,nativeHubPicker('activity')]]))
  open()
  if(activity)expect(ui.children('layer')).toEqual(['0',roster])
  const props=ui.props(roster)!
  expect(props).toMatchObject({noun:'agents',tab:'agents',tabs:[{id:'agents',label:'Agents'},{id:'activity',label:'Activity'}]})
  expect((props.items as {dot?:string}[]).every(item=>item.dot===undefined)).toBe(true)
  expect(rosterActions(ui)).toEqual(['Open transcript','Close'])
  if(change==='browse only')send(rosterAct('close'))
  else{
   send(rosterSelect(name))
   send(rosterAct('kill'))
  }
  expect(actions).toEqual([])
  ack()
  await rebind()
  expect(resets).toEqual([replace])
  expect(ui.props(roster)).toBeUndefined()
  if(activity){
   expect(ui.children('layer')).toEqual(['0'])
   expect(focus.at(-1)).toBe('0')
   ui.apply(ompOps(p,3,[['del','0']]))
  }
  if(native){
   const event=ompEvent(openAgents('dock/3~1'))
   expect(p.input(event)).toEqual(event)
   ui.apply(ompOps(p,4,[['add','0','layer',null,nativeHubPicker()]]))
   expect(ui.children('layer')).toEqual(['0'])
   expect(actions).toEqual([])
   return
  }
  await p.openWorkerChat(current.id)
  expect(ui.props('orch.composer.agent')?.text).toBe(name)
  open()
  expect(ui.props(roster)?.noun).toBe('agents')
  if(change==='repeated'){
   await rebind()
   expect(resets).toEqual([false,false])
   await p.openWorkerChat(current.id)
   open()
   expect(ui.props(roster)?.noun).toBe('agents')
  }
  expect(actions).toEqual([])
  send(rosterSelect(name))
  send(rosterAct('kill'))
  expect(actions).toEqual([['tray.kill',current.id]])
 }finally{await close()}
})

for(const target of ['original','replacement','native']){
 test.each(['queued','in flight','reopen before send','reopen before ACK','in flight reopen','second reset','blocked child','cumulative ACK'])('two frame credits protect '+target+' from stale Kill (%s)',async timing=>{
  const native=target==='native',inFlight=timing.startsWith('in flight')
  const {p,ui,frames,actions,current,name,send,open,ack,settle,start,rebind,close}=boundPhoneTray(target!=='original',native)
  const stale=()=>{
   send(rosterSelect(name))
   send(rosterAct('kill'))
   send(rosterSelect('worker:'+current.id))
   send(rosterAct('kill'))
   send(rosterAct('native'))
   expect(actions).toEqual([])
  }
  try{
   p.input(Buffer.from(apc('r',{r:'hello',credits:2})))
   await start()
   settle()
   frames.length=0
   ui.apply(ompOps(p,100,[]))
   if(!inFlight)ui.apply(ompOps(p,101,[]))
   open()
   expect(p.outS).toBe(101)
   expect(ui.nodes.has(roster)).toBe(inFlight)
   if(timing==='blocked child')expect(p.output(Buffer.from(apc('f',{sf:ompSurface,s:102,ops:[]})))).toHaveLength(0)
   await rebind()
   expect(p.outS).toBe(101)
   if(timing==='second reset')await rebind()
   if(timing==='reopen before send')open()
   stale()
   expect(ack(100)).toEqual(oscAck(100,ompSurface))
   expect(p.outS).toBe(102)
   const drains=frames.filter(frame=>frame.ops.some(([op,id])=>op==='add'&&id===roster))
   expect(drains).toHaveLength(1)
   const drain=drains[0]
   expect(drain.s).toBe(inFlight?101:102)
   const picker=drain.ops.find(([op,id])=>op==='add'&&id===roster)[4]
   expect(picker.p).toMatchObject({noun:'agents',tab:'agents',tabs:[{id:'agents'},{id:'activity'}]})
   expect(picker.p.actions.map((action:{id:string})=>action.id)).not.toContain('native')
   expect(frames.flatMap(frame=>frame.ops)).not.toContainEqual(['del',roster])
   expect(ui.props(roster)?.items).toEqual([])
   expect(ack(100)).toHaveLength(0)
   expect(p.input(oscAck(drain.s,'other'))).toEqual(oscAck(drain.s,'other'))
   if(timing==='reopen before ACK'||timing==='in flight reopen')open()
   stale()
   if(!inFlight){
    expect(ack(101)).toEqual(oscAck(101,ompSurface))
    expect(ui.nodes.has(roster)).toBe(true)
    stale()
   }
   if(timing==='blocked child')expect(ack(drain.s)).toEqual(oscAck(102,ompSurface))
   else if(timing==='cumulative ACK'){
    expect(p.outS).toBeGreaterThan(drain.s)
    expect(ack()).toHaveLength(0)
   }else expect(ack(drain.s)).toHaveLength(0)
   settle()
   expect(ui.nodes.has(roster)).toBe(timing.includes('reopen'))
   expect(actions).toEqual([])
   if(native){
    const event=ompEvent(openAgents('dock/3~1'))
    expect(p.input(event)).toEqual(event)
    ui.apply(ompOps(p,150,[['add','0','layer',null,nativeHubPicker()]]))
    const select=ompEvent({id:'0',ev:'select',item:name})
    expect(p.input(select)).toEqual(select)
   }else{
    await p.openWorkerChat(current.id)
    settle()
    open()
    expect(ui.props(roster)?.noun).toBe('agents')
    expect(actions).toEqual([])
    send(rosterSelect(name))
    send(rosterAct('kill'))
    expect(actions).toEqual([['tray.kill',current.id]])
   }
  }finally{await close()}
 })
}

test.each(['original','replacement'])('cumulative ACK after a second binding reset retains the drain until draw (%s)',async target=>{
 const {p,ui,frames,actions,resets,current,name,send,open,ack,start,rebind,close}=boundPhoneTray(target==='replacement',false)
 try{
  p.input(Buffer.from(apc('r',{r:'hello',credits:2})))
  await start()
  frames.length=0
  ui.apply(ompOps(p,100,[]))
  ui.apply(ompOps(p,101,[]))
  open()
  await rebind()
  expect(ack(100)).toEqual(oscAck(100,ompSurface))
  expect(frames.map(f=>f.s)).toEqual([102])
  expect(ui.children('layer')).toEqual([roster])
  await rebind()
  expect(resets).toEqual([target==='replacement',false])
  expect(ack(101)).toEqual(oscAck(101,ompSurface))
  expect(frames.map(f=>f.s)).toEqual([102,103])
  expect(frames.flatMap(f=>f.ops)).not.toContainEqual(['del',roster])
  expect(ui.props(roster)).toMatchObject({tab:'agents',tabs:[{id:'agents'},{id:'activity'}]})
  expect(ack(103)).toHaveLength(0)
  expect(frames[2]).toMatchObject({s:104})
  expect(frames[2].ops).toContainEqual(['del',roster])
  expect(ui.children('layer')).toEqual([])
  send(rosterSelect(name))
  send(rosterAct('kill'))
  ack()
  await p.openWorkerChat(current.id)
  ack()
  open()
  expect(actions).toEqual([])
  send(rosterSelect(name))
  send(rosterAct('kill'))
  expect(actions).toEqual([['tray.kill',current.id]])
 }finally{await close()}
})

for(const target of ['original','replacement','native']){
 test.each(['hidden ACK first','hidden rebind first','shown before ACK'])('hidden pane keeps the drain for '+target+' until draw (%s)',async timing=>{
  const native=target==='native'
  const {p,ui,frames,actions,current,name,send,open,ack,start,rebind,close}=boundPhoneTray(target!=='original',native)
  const visible=(value:unknown,sf=ompSurface)=>{
   const event=oscEvent({ev:'visible',sf,visible:value})
   expect(p.input(event)).toEqual(event)
  }
  try{
   p.input(Buffer.from(apc('r',{r:'hello',credits:2})))
   await start()
   visible(false)
   frames.length=0
   open()
   const drain=p.outS
   expect(ui.props(roster)).toMatchObject({tab:'agents',tabs:[{id:'agents'},{id:'activity'}]})
   if(timing==='hidden ACK first')ack(drain)
   await rebind()
   if(timing==='hidden rebind first')ack(drain)
   if(timing!=='shown before ACK')ack()
   visible(true,'unrelated')
   visible('true')
   expect(ui.children('layer')).toEqual([roster])
   expect(frames.flatMap(frame=>frame.ops)).not.toContainEqual(['del',roster])
   send(rosterSelect(name))
   send(rosterAct('kill'))
   expect(actions).toEqual([])
   visible(true)
   if(timing==='shown before ACK'){
    expect(ui.children('layer')).toEqual([roster])
    ack(drain)
   }
   ack()
   expect(ui.children('layer')).toEqual([])
   expect(frames.flatMap(frame=>frame.ops).filter(([op,id])=>op==='del'&&id===roster)).toHaveLength(1)
   send(rosterSelect(name))
   send(rosterAct('kill'))
   expect(actions).toEqual([])
   if(native){
    const event=ompEvent(openAgents('dock/3~1'))
    expect(p.input(event)).toEqual(event)
    const picker=nativeHubPicker()
    ui.apply(ompOps(p,100,[['add',picker.id,'layer',null,picker]]))
    for(const event of [{ev:'select',item:name},{ev:'action',act:'kill'}]){
     const frame=ompEvent({id:picker.id,...event})
     expect(p.input(frame)).toEqual(frame)
    }
   }else{
    await p.openWorkerChat(current.id)
    ack()
    open()
    expect(actions).toEqual([])
    send(rosterSelect(name))
    send(rosterAct('kill'))
    expect(actions).toEqual([['tray.kill',current.id]])
   }
  }finally{await close()}
 })
}

for(const target of ['original','replacement','native']){
 test.each(['same chunk','same chunk after reset','separate chunks','separate before reset','fragmented','interleaved reset',
  'queued cleanup','queued reset','shown before replacement ACK'])('local hide ACK before visibility protects '+target+' (%s)',async timing=>{
  const native=target==='native'
  const {p,ui,frames,actions,current,name,send,open,ack,settle,start,rebind,close}=boundPhoneTray(target!=='original',native)
  const hide=ompEvent({ev:'visible',visible:false}),show=ompEvent({ev:'visible',visible:true})
  const queued=timing.startsWith('queued')
  const interleaved=timing==='interleaved reset'||timing==='queued reset'
  const beforeReset=timing==='same chunk'||timing==='separate before reset'
  const earlyShow=timing==='shown before replacement ACK'
  const sheet=Buffer.from(apc('s',{sf:ompSurface,name:'fixture',css:''}))
  try{
   p.input(Buffer.from(apc('r',{r:'hello',credits:2})))
   await start()
   settle()
   frames.length=0
   open()
   const first=p.outS
   expect(ui.children('layer')).toEqual([roster])
   if(!interleaved&&!beforeReset)await rebind()
   if(queued)expect(p.output(sheet.subarray(0,-1))).toHaveLength(0)
   if(timing.startsWith('same chunk')||timing==='fragmented'){
    const batch=Buffer.concat([oscAck(first,ompSurface),hide])
    const output=timing==='fragmented'?Buffer.concat([...batch].map(byte=>p.input(Uint8Array.of(byte),true))):p.input(batch)
    expect(output).toEqual(hide)
   }else{
    expect(ack(first)).toHaveLength(0)
    if(interleaved)await rebind()
    expect(ui.nodes.has(roster)).toBe(queued||beforeReset)
    expect(p.input(hide)).toEqual(hide)
   }
   if(beforeReset)await rebind()
   if(queued)expect(p.output(sheet.subarray(-1))).toEqual(sheet)
   if(earlyShow&&!ui.nodes.has(roster))ack()
   if(!earlyShow)settle()
   const ops=frames.flatMap(frame=>frame.ops)
   const replaced=!queued&&!beforeReset
   expect(ops.filter(([op,id])=>op==='add'&&id===roster)).toHaveLength(replaced?2:1)
   expect(ops.filter(([op,id])=>op==='del'&&id===roster)).toHaveLength(replaced?1:0)
   expect(ui.children('layer')).toEqual([roster])
   expect(ui.props(roster)).toMatchObject({tab:'agents',tabs:[{id:'agents'},{id:'activity'}],items:[]})
   send(rosterSelect(name))
   send(rosterAct('kill'))
   expect(actions).toEqual([])
   expect(p.input(show)).toEqual(show)
   if(earlyShow)expect(ui.children('layer')).toEqual([roster])
   else expect(ui.children('layer')).toEqual([])
   settle()
   expect(ui.children('layer')).toEqual([])
   send(rosterSelect(name))
   send(rosterAct('kill'))
   expect(actions).toEqual([])
   if(native){
    const request=ompEvent(openAgents('dock/3~1'))
    expect(p.input(request)).toEqual(request)
    const picker=nativeHubPicker()
    ui.apply(ompOps(p,100,[['add',picker.id,'layer',null,picker]]))
    for(const event of [{ev:'select',item:name},{ev:'action',act:'kill'}]){
     const frame=ompEvent({id:picker.id,...event})
     expect(p.input(frame)).toEqual(frame)
    }
   }else{
    await p.openWorkerChat(current.id)
    settle()
    open()
    expect(actions).toEqual([])
    send(rosterSelect(name))
    send(rosterAct('kill'))
    expect(actions).toEqual([['tray.kill',current.id]])
   }
  }finally{await close()}
 })
}

test('a consumed read-only draw does not rearm on a later hide',async()=>{
 const {p,ui,frames,actions,current,name,send,open,ack,settle,start,rebind,close}=boundPhoneTray(true,false)
 try{
  p.input(Buffer.from(apc('r',{r:'hello',credits:2})))
  await start()
  settle()
  open()
  ack()
  send(rosterSelect(name))
  send(rosterAct('kill'))
  await rebind()
  settle()
  expect(ui.children('layer')).toEqual([])
  frames.length=0
  for(const visible of [false,true]){
   const event=ompEvent({ev:'visible',visible})
   expect(p.input(event)).toEqual(event)
   settle()
   expect(ui.children('layer')).toEqual([])
  }
  expect(frames.flatMap(frame=>frame.ops).some(([,id])=>id===roster)).toBe(false)
  await p.openWorkerChat(current.id)
  settle()
  open()
  send(rosterSelect(name))
  send(rosterAct('kill'))
  expect(actions).toEqual([['tray.kill',current.id]])
 }finally{await close()}
})

test.each(['separate','batched','fragmented','fresh open','fresh navigation','browse only'])('native hub superseding a drain guards draw events following ACK (%s)',async mode=>{
 const {p,ui,frames,actions,name,open,ack,start,rebind,close}=boundPhoneTray(true,true)
 const picker=nativeHubPicker()
 const select=ompEvent({id:picker.id,ev:'select',item:name})
 const kill=ompEvent({id:picker.id,ev:'action',act:'kill'})
 const view=ompEvent({id:picker.id,ev:'action',act:'view'})
 const rendered=oscAck(103,ompSurface)
 try{
  p.input(Buffer.from(apc('r',{r:'hello',credits:2})))
  await start()
  frames.length=0
  ui.apply(ompOps(p,100,[]))
  ui.apply(ompOps(p,101,[]))
  open()
  await rebind()
  ack(100)
  expect(frames[0].s).toBe(102)
  expect(ui.children('layer')).toEqual([roster])
  const ops=[['add',picker.id,'layer',null,picker]]
  expect(p.output(Buffer.from(apc('f',{sf:ompSurface,s:103,ops})))).toHaveLength(0)
  expect(ack(101)).toEqual(oscAck(101,ompSurface))
  expect(frames[1].s).toBe(103)
  expect(ui.children('layer')).toEqual([roster,picker.id])
  if(mode==='fresh open'){
   expect(p.input(rendered)).toEqual(rendered)
   open()
  }else if(mode==='fresh navigation'){
   expect(p.input(rendered)).toEqual(rendered)
   const down=Buffer.from('\x1b[B')
   expect(p.input(down)).toEqual(down)
  }else if(mode==='browse only'){
   expect(p.input(rendered)).toEqual(rendered)
   const firstClick=ompEvent({id:picker.id,ev:'select',item:'Other'})
   expect(p.input(firstClick)).toEqual(firstClick)
   const activate=ompEvent({id:picker.id,ev:'activate',item:'Other'})
   expect(p.input(activate)).toEqual(activate)
  }else if(mode==='separate'){
   expect(p.input(rendered)).toEqual(rendered)
   expect(p.input(select)).toEqual(select)
   expect(p.input(kill)).toHaveLength(0)
  }else{
   const batch=Buffer.concat([rendered,view,select,kill])
   const output=mode==='batched'?p.input(batch):Buffer.concat([...batch].map(byte=>p.input(Uint8Array.of(byte),true)))
   expect(output).toEqual(Buffer.concat([rendered,view,select]))
  }
  expect(ui.children('layer')).toEqual([picker.id])
  expect(actions).toEqual([])
  expect(p.input(select)).toEqual(select)
  expect(p.input(kill)).toEqual(kill)
 }finally{await close()}
})

for(const target of ['original','replacement','native']){
 test.each(['browse only','draw first','fragmented draw first'])('showing a hidden pane retires the drain once for '+target+' (%s)',async timing=>{
  const native=target==='native'
  const {p,ui,frames,actions,current,name,open,settle,start,rebind,close}=boundPhoneTray(target!=='original',native)
  const hide=ompEvent({ev:'visible',visible:false}),show=ompEvent({ev:'visible',visible:true})
  const picker=nativeHubPicker()
  const id=native?picker.id:roster
  const select=ompEvent({id,ev:'select',item:name})
  const kill=ompEvent({id,ev:'action',act:'kill'})
  try{
   p.input(Buffer.from(apc('r',{r:'hello',credits:2})))
   await start()
   settle()
   expect(p.input(hide)).toEqual(hide)
   open()
   settle()
   await rebind()
   settle()
   if(native){
    ui.apply(ompOps(p,100,[['add',id,'layer',null,picker]]))
    settle()
   }
   const remaining=native?[id]:[]
   expect(ui.children('layer')).toEqual([roster,...remaining])
   const batch=timing==='browse only'?show:Buffer.concat([select,kill,show])
   const output=timing==='fragmented draw first'?Buffer.concat([...batch].map(byte=>p.input(Uint8Array.of(byte),true))):p.input(batch)
   expect(output).toEqual(show)
   settle()
   expect(actions).toEqual([])
   expect(ui.children('layer')).toEqual(remaining)
   frames.length=0
   for(const event of [hide,show]){
    expect(p.input(event)).toEqual(event)
    settle()
    expect(ui.children('layer')).toEqual(remaining)
   }
   expect(frames.flatMap(frame=>frame.ops).some(([,node])=>node===roster)).toBe(false)
   if(native)expect(p.input(kill)).toEqual(kill)
   else{
    await p.openWorkerChat(current.id)
    settle()
    open()
    expect(p.input(Buffer.concat([select,kill]))).toHaveLength(0)
    expect(actions).toEqual([['tray.kill',current.id]])
   }
  }finally{await close()}
 })
}

test.each(['browse only','draw first','draw first then select','show first','fragmented show first'])('native Kill after a hidden draw respects event order (%s)',async timing=>{
 const {p,ui,name,send,open,ack,start,rebind,close}=boundPhoneTray(true,true)
 const picker=nativeHubPicker()
 const select=ompEvent({id:picker.id,ev:'select',item:name})
 const kill=ompEvent({id:picker.id,ev:'action',act:'kill'})
 const hide=ompEvent({ev:'visible',visible:false}),show=ompEvent({ev:'visible',visible:true})
 try{
  p.input(Buffer.from(apc('r',{r:'hello',credits:2})))
  await start()
  expect(p.input(hide)).toEqual(hide)
  open()
  ack()
  await rebind()
  ack()
  ui.apply(ompOps(p,100,[['add',picker.id,'layer',null,picker]]))
  ack()
  expect(ui.children('layer')).toEqual([roster,picker.id])
  if(timing.startsWith('draw first')){
   send({id:picker.id,ev:'select',item:name})
   send({id:picker.id,ev:'action',act:'kill'})
  }
  if(timing.endsWith('show first')){
   const batch=Buffer.concat([show,select,kill])
   const output=timing==='show first'?p.input(batch):Buffer.concat([...batch].map(byte=>p.input(Uint8Array.of(byte),true)))
   expect(output).toEqual(Buffer.concat([show,select]))
  }else expect(p.input(show)).toEqual(show)
  expect(ui.children('layer')).toEqual([picker.id])
  if(timing==='draw first then select')expect(p.input(select)).toEqual(select)
  expect(p.input(kill)).toEqual(kill)
  expect(p.input(select)).toEqual(select)
  expect(p.input(kill)).toEqual(kill)
 }finally{await close()}
})

for(const [fixture,name] of [['inside','CreditAudit'],['nested','LedgerScan']]){
 test.each(['redraw ACK','cumulative ACK','before redraw ACK','before redraw'])('phone-agents-'+fixture+' native selection protects Kill until the child redraw is acknowledged (%s)',timing=>{
  const workers:TrayWorkerSnapshot[]=[]
  const {p,ui,lease,open,flush,actions}=phoneAgentView(name,workers,true)
  const picker=nativeHubPicker()
  picker.p.items.push({id:'SeqAudit',label:'SeqAudit',dot:'pending'})
  picker.p.order.push('SeqAudit')
  const fragmented=(frame:Buffer)=>Buffer.concat([...frame].map(byte=>p.input(Uint8Array.of(byte),true)))
  const select=ompEvent({id:picker.id,ev:'select',item:'SeqAudit'})
  const kill=ompEvent({id:picker.id,ev:'action',act:'kill'})
  const hide=ompEvent({ev:'visible',visible:false}),show=ompEvent({ev:'visible',visible:true})
  expect(p.input(hide)).toEqual(hide)
  open()
  p.input(oscAck(p.outS,ompSurface));flush()
  lease.readOnly=false
  ui.apply(ompOps(p,50,[['add',picker.id,'layer',null,picker]]));flush()
  p.input(oscAck(p.outS,ompSurface));flush()
  expect(p.input(show)).toEqual(show);flush()
  expect(ui.children('layer')).toEqual([picker.id])
  const cleanup=p.outS
  ui.apply(ompOps(p,51,[['set',picker.id,{title:'Agents'}]]));flush()
  const previous=p.outS
  expect(fragmented(select)).toEqual(select)
  expect(p.input(oscAck(cleanup,ompSurface))).toHaveLength(0)
  expect(p.input(oscAck(previous,ompSurface))).toEqual(oscAck(51,ompSurface))
  workers.push(w('Other','running'))
  p.workersUpdated();flush()
  expect(p.outS).toBeGreaterThan(previous)
  expect(p.input(oscAck(p.outS,ompSurface))).toHaveLength(0)
  if(timing==='before redraw'){
   expect(fragmented(kill)).toHaveLength(0)
   return
  }
  ui.apply(ompOps(p,52,[['set',picker.id,{selected:'SeqAudit'}]]));flush()
  const redraw=p.outS
  expect(redraw).toBeGreaterThan(52)
  expect(ui.props(picker.id)?.selected).toBe('SeqAudit')
  expect(p.input(oscAck(redraw,'other'))).toEqual(oscAck(redraw,'other'))
  if(timing==='before redraw ACK'){
   expect(fragmented(kill)).toHaveLength(0)
   return
  }
  ui.apply(ompOps(p,53,[]));flush()
  const cumulative=timing==='cumulative ACK'
  expect(p.input(oscAck(cumulative?p.outS:redraw,ompSurface))).toEqual(oscAck(cumulative?53:52,ompSurface))
  expect(p.input(kill)).toEqual(kill)
  expect(actions).toEqual([])
 })
}

test.each(['activity','hidden node','removed','no hub tabs','earlier ACK','switched to agents'])('the acknowledged picker frame determines eligibility for pending Kill (%s)',mode=>{
 const {p,ui,input,flush,lease}=inspector([],true)
 const picker=nativeHubPicker(mode==='switched to agents'?'activity':'agents')
 const mount=(s:number,ops:any[])=>{ui.apply(ompOps(p,s,ops));flush()}
 ompOpen(p)
 mount(1,[...ompMount,layerMount])
 input(openAgents('dock/3~1'),ompSurface)
 mount(50,[['add',picker.id,'layer',null,picker]])
 const patch=mode==='hidden node'?{hidden:true}:mode==='no hub tabs'?{tabs:null}:{tab:mode==='switched to agents'?'agents':'activity'}
 mount(51,[mode==='removed'?['del',picker.id]:['set',picker.id,patch]])
 lease.readOnly=false
 p.input(oscAck(mode==='earlier ACK'?50:51,ompSurface));flush()
 const select=ompEvent({ev:'select',id:picker.id,item:picker.p.selected})
 const kill=ompEvent({ev:'action',id:picker.id,act:'kill'})
 expect(p.input(select)).toEqual(select)
 if(mode==='earlier ACK'||mode==='switched to agents'||mode==='hidden node')expect(p.input(kill)).toHaveLength(0)
 else expect(p.input(kill)).toEqual(kill)
})

test.each(['open','close'])('surface %s restores initial visibility for the next drain',mode=>{
 const {p,ui,flush,input}=inspector([w('Build','running')],true)
 ompOpen(p)
 p.input(ompEvent({ev:'visible',visible:false}))
 if(mode==='open')ompOpen(p)
 else{
  p.output(Buffer.from(apc('x',{id:ompSurface,keep:false})))
  p.output(Buffer.from(apc('o',{id:ompSurface,role:'omp.session',mode:'inline',adopt:true})))
 }
 ui.apply(ompOps(p,1,[...ompMount,layerMount]));flush()
 input(openAgents('dock/3~1'),ompSurface)
 input(rosterAct('close'),ompSurface)
 expect(ui.children('layer')).toEqual([roster])
 p.input(oscAck(p.outS,ompSurface));flush()
 expect(ui.children('layer')).toEqual([])
})

test.each(['visible','hidden'])('a replaced layer requires a new drain frame before the previous ACK can release the picker (%s)',visibility=>{
 const {p,ui,input,flush,lease,actions}=inspector([w('Build','running')],true)
 ompOpen(p)
 ui.apply(ompOps(p,1,[...ompMount,layerMount]));flush()
 const send=(event:object)=>input(event,ompSurface)
 if(visibility==='hidden')send({ev:'visible',visible:false})
 send(openAgents('dock/3~1'))
 const first=p.outS
 if(visibility==='hidden'){p.input(oscAck(first,ompSurface));flush()}
 ui.apply(ompOps(p,50,[['del','layer']]));flush()
 expect(ui.nodes.has(roster)).toBe(false)
 ui.apply(ompOps(p,51,[layerMount]));flush()
 expect(ui.props(roster)).toMatchObject({tab:'agents',items:[]})
 lease.readOnly=false
 if(visibility==='hidden')send({ev:'visible',visible:true})
 p.input(oscAck(first,ompSurface));flush()
 expect(ui.children('layer')).toEqual([roster])
 p.input(oscAck(51,ompSurface));flush()
 expect(ui.children('layer')).toEqual([])
 send(rosterSelect('Build'))
 send(rosterAct('kill'))
 expect(actions).toEqual([])
})

test('post-ACK picker selection navigates without authorizing the draw-generated Kill',()=>{
 const {p,ui,input,flush,lease,actions}=inspector([w('Build','running'),w('Audit','running')],true)
 ompOpen(p)
 ui.apply(ompOps(p,1,[...ompMount,layerMount]));flush()
 const send=(event:object)=>input(event,ompSurface)
 send(openAgents('dock/3~1'))
 lease.readOnly=false
 p.input(oscAck(p.outS,ompSurface));flush()
 send(rosterSelect('worker:Audit'))
 expect(ui.props(roster)?.selected).toBe('worker:Audit')
 send(rosterAct('kill'))
 expect(actions).toEqual([])
 send(rosterSelect('worker:Audit'))
 send(rosterAct('kill'))
 expect(actions).toEqual([['tray.kill','Audit']])
})

test.each(['open','close'])('surface %s clears unacknowledged phone drain state',async mode=>{
 const {p,actions,lease,ui,flush,input}=inspector([w('Build','running')],true)
 p.input(Buffer.from(apc('r',{r:'hello',credits:2})))
 ompOpen(p)
 ui.apply(ompOps(p,1,[...ompMount,layerMount]));flush()
 p.input(oscAck(p.outS,ompSurface))
 input(openAgents('dock/3~1'),ompSurface)
 const stale=p.outS
 expect(ui.props(roster)?.noun).toBe('agents')
 if(mode==='open')ompOpen(p)
 else{
  p.output(Buffer.from(apc('x',{id:ompSurface,keep:false})))
  p.output(Buffer.from(apc('o',{id:ompSurface,role:'omp.session',mode:'inline',adopt:true})))
 }
 lease.readOnly=false
 p.input(Buffer.from(apc('r',{r:'hello',credits:8})))
 ompOps(p,10,[...ompMount,layerMount])
 await p.openWorkerChat('Build')
 p.input(ompEvent(openAgents('dock/3~1')))
 p.input(ompEvent(rosterSelect('Build')))
 p.input(ompEvent(rosterAct('kill')))
 expect(actions).toEqual([['tray.kill','Build']])
 expect(p.input(oscAck(stale,ompSurface))).toHaveLength(0)
})

test('layer replacement after a drained read-only Kill does not suppress the next confirmation',async()=>{
 const {p,ui,open,send,actions,lease,flush}=phoneAgentView('CreditAudit',[w('Build','running')],true)
 await p.openWorkerChat('Build');flush()
 open()
 expect(ui.props(roster)).toMatchObject({noun:'agents',tab:'agents',tabs:[{id:'agents'},{id:'activity'}]})
 send(rosterSelect('Build'))
 send(rosterAct('kill'))
 expect(actions).toEqual([])
 p.input(oscAck(p.outS,ompSurface));flush()
 ui.apply(ompOps(p,2,[['del','layer'],layerMount]));flush()
 lease.readOnly=false
 open()
 send(rosterSelect('Build'))
 send(rosterAct('kill'))
 expect(actions).toEqual([['tray.kill','Build']])
})

test('read-only omp drains pending Kill before the native Agent Hub opens and filters native mutations',()=>{
 const {p,ui,input,actions,lease,flush}=inspector([],true)
 const tray='dock/3~1',picker=nativeHubPicker()
 const {id,p:{selected:item,tabs}}=picker
 const mount=(s:number,ops:any[])=>{ui.apply(ompOps(p,s,ops));flush()}
 const send=(event:object)=>input(event,ompSurface)
 ompOpen(p)
 mount(1,[...ompMount,layerMount,['set',tray,{hub:true}],['add','child',tray,null,providerCard('child','running',item)]])
 expect(send(openAgents(tray))).toHaveLength(0)
 expect(ui.props(roster)).toMatchObject({noun:'agents',tab:'agents',tabs})
 expect(send(rosterSelect(item))).toHaveLength(0)
 expect(send(rosterAct('kill'))).toHaveLength(0)
 expect(rosterActions(ui)).toEqual(['Open transcript','Close'])
 p.input(oscAck(p.outS,ompSurface));flush()
 mount(2,[['add',id,'layer',null,picker]])
 expect(ui.children('layer')).toEqual([id])
 const select={ev:'select',id,item}
 expect(send(select)).toHaveLength(0)
 for(const target of [id,tray,'child']){
  for(const act of ['kill','revive','stop','dismiss','tray.kill','tray.stop','tray.dismiss','tray.dismiss_all',
   'tray.retry','agent.steer','tray.batch.stop','tray.batch.kill']){
   const value=act.startsWith('tray.batch.')?JSON.stringify([item]):item
   expect(send({ev:'action',id:target,act,value})).toHaveLength(0)
   expect(send({ev:'act',id:target,action:act+'='+value})).toHaveLength(0)
  }
 }
 expect(actions).toEqual([])
 for(const event of [{ev:'activate',id,item},{ev:'action',id,act:'close'},{ev:'action',id:tray,act:'tray.open',value:item}]){
  expect(send(event)).toEqual(ompEvent(event))
 }
 mount(3,[['set',id,{tab:'activity',noun:'events'}]])
 expect(send(select)).toHaveLength(0)
 expect(send({ev:'action',id,act:'kill'})).toHaveLength(0)
 mount(4,[['set',id,{tabs:null,noun:'models'}]])
 expect(send(select)).toEqual(ompEvent(select))
 mount(5,[['set',id,{tabs,tab:'agents',noun:'agents'}]])
 expect(send(select)).toHaveLength(0)
 lease.readOnly=false
 expect(send(select)).toEqual(ompEvent(select))
 const kill={ev:'action',id,act:'kill'}
 expect(send(kill)).toEqual(ompEvent(kill))
})

test('read-only Agents covers Activity until Escape or a newer native overlay takes focus',()=>{
 const {p,ui,actions,input,flush,injected}=inspector([w('Alpha','running'),w('Beta','running')],true)
 const mount=(s:number,ops:any[])=>{ui.apply(ompOps(p,s,ops));flush()}
 const open=()=>input(openAgents('dock/3~1'),ompSurface)
 const keys=(data:string)=>Buffer.from(p.input(Buffer.from(data))).toString()
 ompOpen(p)
 mount(1,[...ompMount,layerMount,['add','0','layer',null,nativeHubPicker('activity')]])
 expect(keys('s')).toBe('s')
 open()
 expect(ui.children('layer')).toEqual(['0',roster])
 expect(ui.props(roster)?.tab).toBe('agents')
 mount(2,[['set','0',{selected:'next'}],['focus','0']])
 expect(keys('xr\x1b[B')).toBe('');flush()
 expect(ui.props(roster)?.selected).toBe('worker:Beta')
 expect(keys('\x1b')).toBe('')
 expect(injected.flatMap(frameOps)).not.toContainEqual(['del',roster])
 p.input(oscAck(p.outS,ompSurface))
 expect(injected.flatMap(frameOps)).toContainEqual(['focus','0'])
 flush()
 expect(ui.children('layer')).toEqual(['0'])
 expect(keys('s\x1b[A\r\x1b')).toBe('s\x1b[A\r\x1b')
 open()
 mount(3,[['add','model','layer','0',{id:'model',k:'picker',p:{title:'Models'}}]])
 expect(ui.children('layer')).toEqual(['model','0',roster])
 expect(keys('s')).toBe('')
 mount(4,[['move','model','layer',null],['focus','model']])
 expect(ui.children('layer')).toEqual(['0',roster,'model'])
 p.input(oscAck(p.outS,ompSurface));flush()
 expect(ui.children('layer')).toEqual(['0','model'])
 expect(keys('xr\r\x1b')).toBe('xr\r\x1b')
 mount(5,[['del','model']])
 open()
 mount(6,[['add','help','layer',null,{id:'help',k:'overlay'}]])
 p.input(oscAck(p.outS,ompSurface));flush()
 expect(ui.children('layer')).toEqual(['0','help'])
 expect(keys('xr\r\x1b')).toBe('xr\r\x1b')
 expect(actions).toEqual([])
})

test('read-only native Agent Hub drops raw, Kitty and Win32 mutating keys, including every split point',()=>{
 const {p,ui,flush,actions,lease}=inspector([],true)
 const mount=(s:number,ops:any[])=>{ui.apply(ompOps(p,s,ops));flush()}
 const input=(data:string,streaming=false)=>Buffer.from(p.input(Buffer.from(data),streaming)).toString()
 const blocked=['x','X','r','R','\x1b[120u','\x1b[114;1u','\x1b[88;2u','\x1b[82u',
  '\x1b[120:88;2:2;88u','\x1b[114:82:114;1:3u','\x1b[0;;120u','\x1b[27;2;114~',
  '\x1b[88;45;120;1;0;1_','\x1b[82;19;114;1;0;1_','\x1b[88;45;88;1;16;1_',
  '\x1b[82;19;0;1;0;1_','\x1b[0;0;88;1;0;1_','\x1b[82;19;114;0;0;1_']
 const safe=['\x1b[A','\x1b[B','\x1b[C','\x1b[D','\x1b[Z','\t','\r','\x1b[13u','\x1b[27u',
  '\x1b[38;72;0;1;256;1_','\x1b[13;28;13;1;0;1_','\x1b[27;1;27;1;0;1_','\x1b[114;61;0;1;0;1_','t','/','s',' ','\x1b[1;2R']
 ompOpen(p)
 mount(1,[...ompMount,layerMount])
 expect(input('xXrR')).toBe('xXrR')
 mount(2,[['add','0','layer',null,nativeHubPicker()]])
 for(const key of [...blocked,...safe]){
  const result=blocked.includes(key)?'':key
  expect(input(key)).toBe(result)
  for(let i=1;i<key.length;i++)expect(input(key.slice(0,i),true)+input(key.slice(i),true)).toBe(result)
  expect([...key].map(c=>input(c,true)).join('')).toBe(result)
 }
 expect(input('\x1b')).toBe('\x1b')
 expect(input('xR\x1b[Axr\x1b[114ut\x1b[88;45;120;1;0;1_R/\t\r')).toBe('\x1b[At/\t\r')
 const ack=ompEvent({ev:'action',id:'0',act:'filter'})
 expect(p.input(ack)).toEqual(ack)
 mount(3,[['set','0',{actions:[{id:'stop',keys:['z']},{id:'dismiss',keys:['d']}]}]])
 expect(input('ZzdD\x1b[122u\x1b[68;32;100;1;0;1_')).toBe('')
 mount(4,[['set','0',{hidden:true}]])
 expect(input('xR')).toBe('xR')
 mount(5,[['set','0',{hidden:false}]])
 expect(input('xR')).toBe('')
 lease.readOnly=false
 for(const key of blocked)expect(input(key)).toBe(key)
 lease.readOnly=true
 mount(6,[['del','0']])
 expect(input('xXrR')).toBe('xXrR')
 expect(actions).toEqual([])
})

test('read-only omp opens a draining hub with zero rows and no mounted tray or composer',()=>{
 const {p,ui,input,flush}=inspector([],true)
 ompOpen(p)
 ui.apply(ompOps(p,1,[...ompMount.slice(0,2),layerMount]));flush()
 const send=(event:object)=>input(event,ompSurface)
 expect(send(openAgents('hud.running.agents'))).toHaveLength(0)
 expect(ui.props(roster)).toMatchObject({noun:'agents',tab:'agents',tabs:[{id:'agents'},{id:'activity'}],total:0})
 expect(rosterActions(ui)).toEqual(['Close'])
 expect(send(rosterSelect('CreditAudit'))).toHaveLength(0)
 expect(send(rosterAct('kill'))).toHaveLength(0)
 send(rosterAct('close'))
 expect(ui.children('layer')).toEqual([roster])
 p.input(oscAck(p.outS,ompSurface));flush()
 expect(ui.children('layer')).toEqual([])
})

test.each(['replacement','close and adopt','replacement before collision'])('surface %s expires old aliases while stylesheets preserve them',mode=>{
 const {p,actions}=setup([{...w('w_a','running'),name:'Audit'}])
 const tray='dock/3~1'
 const native=[
  ['add','agent',ompEditor,null,{id:'agent',k:'text',p:{role:'omp.composer.agent',text:'Audit'}}],
  ['add','card',tray,null,providerCard('card','running','Audit')]
 ]
 const kill=()=>{
  expect(p.input(ompEvent(openAgents(tray)))).toHaveLength(0)
  expect(p.input(ompEvent(rosterSelect('Audit')))).toHaveLength(0)
  return p.input(ompEvent(rosterAct('kill')))
 }
 ompOpen(p)
 ompOps(p,1,[...ompMount,layerMount])
 if(mode!=='replacement before collision'){
  ompOps(p,2,native)
  p.output(Buffer.from(apc('s',{sf:ompSurface,name:'custom',css:'.sf-text { color: inherit; }'})))
  expect(kill()).toHaveLength(0)
  p.input(ompEvent(rosterAct('close')))
 }
 if(mode!=='close and adopt')ompOpen(p)
 else{
  p.output(Buffer.from(apc('x',{id:ompSurface,keep:true})))
  p.output(Buffer.from(apc('o',{id:ompSurface,mode:'inline',role:'omp.session',adopt:true})))
 }
 ompOps(p,3,[...ompMount,layerMount,...native])
 expect(kill()).toEqual(ompEvent({ev:'action',id:tray,act:'tray.kill',value:'Audit'}))
 expect(actions).toEqual([])
})

const autoGraphTable=[
 '| Scene | Before (FPS) | After (FPS) |',
 '| --- | --- | --- |',
 '| Rain | 30 | 45 |',
 '| Sun | 42 | 55 |',
 '| Night | 37 | 41 |',
 '| Snow | 50 | 61 |',
 '| Fog | 21 | 60 |',
 '| Beach | 36 | 50 |',
].join('\n')
const autoGraphOtherTable=[
 '| Day | Users |',
 '| --- | --- |',
 '| 2026-01-01 | 100 |',
 '| 2026-01-02 | 220 |',
 '| 2026-01-03 | 115 |',
 '| 2026-01-04 | 190 |',
 '| 2026-01-05 | 230 |',
 '| 2026-01-06 | 280 |',
 '| 2026-01-07 | 450 |',
].join('\n')
const autoGraphChartSpec={kind:'bars',labels:['Rain','Sun','Night','Snow','Fog','Beach'],series:[
 {label:'Before (FPS)',values:[30,42,37,50,21,36]},
 {label:'After (FPS)',values:[45,55,41,61,60,50]},
]}
const autoGraphOtherSpec={kind:'bars',labels:['X','Y','Z'],series:[{values:[9,8,7]}]}
const autoGraphWidget=(id:string,spec:Record<string,any>=autoGraphChartSpec):WidgetSpec=>testWidget(id,{kind:'chart',title:'FPS by scene',summary:'Before and after FPS',placement:'inline',spec})
const autoGraphTool=(id:string,result?:string)=>({id,k:'tool',p:{title:'call_mcp_tool',target:'ServerName="tern-orchestration", ToolName="render_widget"'},c:[resultNode(id+'.out',result??'pending')]})
const svgCount=(text:string|undefined)=>(text??'').split('```svg').length-1

test('ACP coordinator tables chart after emoji and mentions while preserving raw handoffs, marks and links',()=>{
 const {p}=setup([{...w(workerId,'running'),name:'Builder'}])
 const ui=wireTree()
 const baseMark={t:'docs',href:'https://example.org/docs',status:'done'}
 const raw=`agent://${workerId} see [docs](https://example.org/docs).\n\n${autoGraphTable}\n\nAfter table.`
 const reply={id:'reply',k:'col',p:{role:'omp.assistant'},c:[{id:'body',k:'md',p:{text:raw,marks:[baseMark]}}]}
 ui.apply(acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col',c:[reply]}]]))
 const shown=ui.text('body')
 expect(shown).toContain('Builder')
 expect(shown).toContain('[docs](https://example.org/docs)')
 expect(shown).toContain(autoGraphTable)
 expect(svgCount(shown)).toBe(1)
 expect(shown!.indexOf(autoGraphTable)).toBeLessThan(shown!.indexOf('```svg'))
 expect(shown!.indexOf('```svg')).toBeLessThan(shown!.indexOf('After table.'))
 expect(ui.props('body')?.marks).toEqual(expect.arrayContaining([baseMark,{t:'Builder',href:`agent://${workerId}`,status:'running'}]))
 expect(p.captureTranscript()[0].text).toBe(raw)
 const appended=acpOps(p,2,[['text','body','append','\nMore']])
 ui.apply(appended)
 expect(svgCount(ui.text('body'))).toBe(1)
 expect(ui.text('body')).toContain('\nMore')
 expect(p.captureTranscript()[0].text).toBe(raw+'\nMore')
 const at=(raw+'\nMore').indexOf('30')
 ui.apply(acpOps(p,3,[['splice','body',at,2,'31']]))
 expect(ui.text('body')).toContain('| Rain | 31 | 45 |')
 expect(svgCount(ui.text('body'))).toBe(1)
 expect(p.captureTranscript()[0].text).toBe((raw+'\nMore').replace('| Rain | 30 |','| Rain | 31 |'))
})

test('streaming tables chart on settle and drop stale charts when streaming resumes or text is replaced',()=>{
 const {p}=setup([])
 const ui=wireTree()
 const reply={id:'reply',k:'col',p:{role:'omp.assistant'},c:[{id:'body',k:'md',p:{text:autoGraphTable,stream:true}}]}
 ui.apply(acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col',c:[reply]}]]))
 expect(ui.text('body')).toBe(autoGraphTable)
 expect(svgCount(ui.text('body'))).toBe(0)
 ui.apply(acpOps(p,2,[['set','body',{stream:null}]]))
 expect(svgCount(ui.text('body'))).toBe(1)
 expect(ui.text('body')).toContain(autoGraphTable)
 ui.apply(acpOps(p,3,[['set','body',{stream:true}]]))
 expect(ui.text('body')).toBe(autoGraphTable)
 expect(svgCount(ui.text('body'))).toBe(0)
 ui.apply(acpOps(p,4,[['set','body',{stream:null}]]))
 expect(svgCount(ui.text('body'))).toBe(1)
 const replaced=autoGraphOtherTable+'\n\nTail'
 ui.apply(acpOps(p,5,[['text','body','replace',replaced]]))
 const shown=ui.text('body')
 expect(shown).toContain(autoGraphOtherTable)
 expect(shown).not.toContain(replaced)
 expect(svgCount(shown)).toBe(1)
 expect(shown!.indexOf(autoGraphOtherTable)).toBeLessThan(shown!.indexOf('```svg'))
 expect(shown!.indexOf('```svg')).toBeLessThan(shown!.indexOf('Tail'))
 expect(shown).not.toContain('Rain')
 expect(p.captureTranscript()[0].text).toBe(replaced)
})

test('role changes, tool titles and moves recompute or remove generated charts without touching raw text',()=>{
 const {p}=setup([])
 const ui=wireTree()
 const reply={id:'reply',k:'col',p:{role:'omp.assistant'},c:[resultNode('body',autoGraphTable),resultNode('tail','tail')]}
 ui.apply(acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col',c:[reply]}]]))
 expect(svgCount(ui.text('body'))).toBe(1)
 ui.apply(acpOps(p,2,[['set','body',{title:'call_mcp_tool'}]]))
 expect(ui.text('body')).toBe(autoGraphTable)
 ui.apply(acpOps(p,3,[['set','body',{title:null}]]))
 expect(svgCount(ui.text('body'))).toBe(1)
 ui.apply(acpOps(p,4,[['set','reply',{role:'omp.thinking'}]]))
 expect(ui.text('body')).toBe(autoGraphTable)
 ui.apply(acpOps(p,5,[['set','reply',{role:'omp.assistant'}]]))
 expect(svgCount(ui.text('body'))).toBe(1)
 ui.apply(acpOps(p,6,[['add','other','main',null,{id:'other',k:'col',c:[]}]]))
 ui.apply(acpOps(p,7,[['move','body','other',null]]))
 expect(ui.text('body')).toBe(autoGraphTable)
 ui.apply(acpOps(p,8,[['move','body','reply','tail']]))
 expect(svgCount(ui.text('body'))).toBe(1)
 expect(p.captureTranscript().map(turn=>turn.text).join('\n')).toContain(autoGraphTable)
})

test('native omp, user prompts, thoughts and tool subtrees never receive AutoGraph charts',()=>{
 const {p}=setup([])
 const ui=wireTree()
 const reply={id:'reply',k:'col',p:{role:'omp.assistant'},c:[
  resultNode('body',autoGraphTable),
  {id:'prompt',k:'card',p:{role:'omp.user',tone:'user'},c:[
   {id:'prompt.tools',k:'row',p:{role:'omp.user.tools'}},
   resultNode('user',autoGraphTable),
  ]},
  {id:'thought',k:'col',p:{role:'omp.thinking'},c:[resultNode('reason',autoGraphTable)]},
  {id:'tool',k:'tool',p:{title:'Read'},c:[resultNode('output',autoGraphTable)]},
 ]}
 ui.apply(acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col',c:[reply]}]]))
 expect(svgCount(ui.text('body'))).toBe(1)
 for(const id of ['user','reason','output'])expect(ui.text(id)).toBe(autoGraphTable)
 const native=setup([]),nativeUi=wireTree()
 ompOpen(native.p)
 nativeUi.apply(ompOps(native.p,1,[...ompMount,['add','main',ompSurface,null,{id:'main',k:'col',c:[{id:'reply',k:'col',p:{chatPart:'reply'},c:[resultNode('body',autoGraphTable)]}]}]]))
 expect(nativeUi.text('body')).toBe(autoGraphTable)
 const ompAgent=new TspProxy({workers:()=>[],action(){}},()=>{},undefined,'omp')
 const ompUi=wireTree()
 ompUi.apply(acpOps(ompAgent,1,[['add','main','acp',null,{id:'main',k:'col',c:[{id:'reply',k:'col',p:{role:'omp.assistant'},c:[resultNode('body',autoGraphTable)]}]}]]))
 expect(ompUi.text('body')).toBe(autoGraphTable)
})

test('explicit matching inline chart widgets suppress duplicate table charts including late mounts and unrelated charts stay charted',()=>{
 const widgetId='a_1111222233334444',otherId='a_2222333344445555'
 const widget=autoGraphWidget(widgetId),other=autoGraphWidget(otherId,autoGraphOtherSpec)
 const {p,injected}=setup([])
 const ui=wireTree()
 const reply={id:'reply',k:'col',p:{role:'omp.assistant'},c:[
  autoGraphTool('render',`widget_id=${widgetId}`),
  autoGraphTool('renderOther',`widget_id=${otherId}`),
  resultNode('body',autoGraphTable+'\n\n'+autoGraphOtherTable),
 ]}
 ui.apply(acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col',c:[reply]}]]))
 expect(svgCount(ui.text('body'))).toBe(2)
 p.mountWidget(other)
 const afterOther=injected.splice(0).flatMap(frameOps)
 expect(afterOther.some(([op,id])=>op==='text'&&id==='body')).toBe(false)
 ui.apply(afterOther)
 expect(svgCount(ui.text('body'))).toBe(2)
 p.mountWidget(widget)
 const late=injected.splice(0).flatMap(frameOps)
 expect(late.some(([op,id,parent])=>op==='text'&&id==='body'&&parent==='replace')).toBe(true)
 ui.apply(late)
 const text=ui.text('body')
 expect(text).toContain(autoGraphTable)
 expect(text).toContain(autoGraphOtherTable)
 expect(svgCount(text)).toBe(1)
 expect(text!.indexOf('```svg')).toBeGreaterThan(text!.indexOf(autoGraphOtherTable))
 expect(p.captureTranscript()[0].text).toBe(autoGraphTable+'\n\n'+autoGraphOtherTable)
 p.setWidgets([])
 ui.apply(injected.splice(0).flatMap(frameOps))
 expect(svgCount(ui.text('body'))).toBe(2)
})

test('a late anchored widget removes its duplicate chart and widgets from another turn or data do not suppress tables',()=>{
 const widgetId='a_3333444455556666',otherTurnId='a_4444555566667777'
 const widget=autoGraphWidget(widgetId),otherTurn=autoGraphWidget(otherTurnId)
 const {p,injected}=setup([])
 const ui=wireTree()
 const reply={id:'reply',k:'col',p:{role:'omp.assistant'},c:[
  autoGraphTool('render'),
  resultNode('body',autoGraphTable),
 ]}
 const otherReply={id:'otherReply',k:'col',p:{role:'omp.assistant'},c:[
  autoGraphTool('renderOther',`widget_id=${otherTurnId}`),
  resultNode('otherBody','Note'),
 ]}
 const userPromptCard={id:'user',k:'card',p:{role:'omp.user',tone:'user'},c:[
  {id:'user.tools',k:'row',p:{role:'omp.user.tools'}},
  resultNode('userText','Compare scenes'),
 ]}
 ui.apply(acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col',c:[reply,userPromptCard,otherReply]}]]))
 expect(svgCount(ui.text('body'))).toBe(1)
 p.mountWidget(otherTurn)
 ui.apply(injected.splice(0).flatMap(frameOps))
 expect(svgCount(ui.text('body'))).toBe(1)
 p.mountWidget(widget)
 ui.apply(injected.splice(0).flatMap(frameOps))
 expect(svgCount(ui.text('body'))).toBe(1)
 ui.apply(acpOps(p,2,[['text','render.out','replace',`widget_id=${widgetId}`]]))
 ui.apply(injected.splice(0).flatMap(frameOps))
 expect(svgCount(ui.text('body'))).toBe(0)
 expect(ui.text('body')).toBe(autoGraphTable)
})

test('explicit chart widgets follow widgetNode inline support across auto, side and side-only cards',()=>{
 for(const [placement,kinds,expected] of [
  ['auto',undefined,0],
  ['side',undefined,0],
  ['side',['md','col'],1],
 ] as const){
  const widgetId='a_5555666677778888'
  const widget=autoGraphWidget(widgetId)
  widget.placement=placement
  const {p,injected}=setup([])
  if(kinds)p.input(Buffer.from(apc('r',{r:'hello',kinds:[...kinds],credits:32})))
  const ui=wireTree()
  const reply={id:'reply',k:'col',p:{role:'omp.assistant'},c:[
   autoGraphTool('render',`widget_id=${widgetId}`),
   resultNode('body',autoGraphTable),
  ]}
  ui.apply(acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col',c:[reply]}]]))
  expect(svgCount(ui.text('body'))).toBe(1)
  p.mountWidget(widget)
  ui.apply(injected.splice(0).flatMap(frameOps))
  expect(svgCount(ui.text('body'))).toBe(expected)
  if(expected)expect(ui.text('body')).not.toBe(autoGraphTable)
  else expect(ui.text('body')).toBe(autoGraphTable)
 }
})

test('replayed and moved turns recompute explicit chart suppression without stale text',()=>{
 const widgetId='a_6666777788889999'
 const widget=autoGraphWidget(widgetId)
 const {p,injected}=setup([])
 const ui=wireTree()
 p.mountWidget(widget)
 const reply=()=>({id:'reply',k:'col',p:{role:'omp.assistant'},c:[
  resultNode('body',autoGraphTable),
  autoGraphTool('render',`widget_id=${widgetId}`),
 ]})
 ui.apply(acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col',c:[reply()]}]]))
 ui.apply(injected.splice(0).flatMap(frameOps))
 expect(ui.text('body')).toBe(autoGraphTable)
 ui.apply(acpOps(p,2,[['add','main','acp',null,{id:'main',k:'col',c:[reply()]}]]))
 ui.apply(injected.splice(0).flatMap(frameOps))
 expect(ui.text('body')).toBe(autoGraphTable)
 expect(svgCount(ui.text('body'))).toBe(0)
 expect(p.captureTranscript()[0].text).toBe(autoGraphTable)
 ui.apply(acpOps(p,3,[
  ['add','prompt','main',null,{id:'prompt',k:'card',p:{role:'omp.user',tone:'user'},c:[
   {id:'prompt.tools',k:'row',p:{role:'omp.user.tools'}},
   resultNode('prompt.text','Compare'),
  ]}],
  ['add','other','main',null,{id:'other',k:'col',p:{role:'omp.assistant'},c:[]}],
 ]))
 ui.apply(acpOps(p,4,[['move','render','other',null]]))
 ui.apply(injected.splice(0).flatMap(frameOps))
 expect(svgCount(ui.text('body'))).toBe(1)
 ui.apply(acpOps(p,5,[['move','render','reply','body']]))
 ui.apply(injected.splice(0).flatMap(frameOps))
 expect(ui.text('body')).toBe(autoGraphTable)
 expect(svgCount(ui.text('body'))).toBe(0)
})

test('AutoGraph opt-out leaves tables raw and toggling restores generated charts',()=>{
 const previous=process.env.TERN_ORCH_AUTOGRAPH
 try{
  process.env.TERN_ORCH_AUTOGRAPH='0'
  const {p,injected}=setup([])
  const ui=wireTree()
  const reply={id:'reply',k:'col',p:{role:'omp.assistant'},c:[resultNode('body',autoGraphTable),resultNode('tail','tail')]}
  ui.apply(acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col',c:[reply]}]]))
  ui.apply(injected.splice(0).flatMap(frameOps))
  expect(ui.text('body')).toBe(autoGraphTable)
  expect(p.captureTranscript()[0].text).toBe(autoGraphTable+'\ntail')
  delete process.env.TERN_ORCH_AUTOGRAPH
  ui.apply(acpOps(p,2,[['set','tail',{text:'tail!'}]]))
  ui.apply(injected.splice(0).flatMap(frameOps))
  expect(svgCount(ui.text('body'))).toBe(1)
  process.env.TERN_ORCH_AUTOGRAPH='0'
  ui.apply(acpOps(p,3,[['set','tail',{text:'tail?'}]]))
  ui.apply(injected.splice(0).flatMap(frameOps))
  expect(ui.text('body')).toBe(autoGraphTable)
 }finally{
  if(previous===undefined)delete process.env.TERN_ORCH_AUTOGRAPH
  else process.env.TERN_ORCH_AUTOGRAPH=previous
 }
})

test('replayed ACP transcripts decorate settled tables once and keep inline pages ordered after charts',()=>withEmojiProxy((p,tag)=>{
 const ui=wireTree()
 const src='<iframe src="https://example.org/demo" title="Compare"></iframe>'
 const raw=`:gigachad:\n\n${autoGraphTable}\n\n${src}\n\nAfter`
 const reply={id:'reply',k:'col',p:{role:'omp.assistant'},c:[resultNode('body',raw)]}
 ui.apply(acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col',c:[reply]}]]))
 expect(ui.children('reply')).toEqual(['orch.page.body.md.0','orch.page.body.web.1','orch.page.body.md.2','body'])
 const before=ui.text('orch.page.body.md.0')
 expect(before).toContain(tag)
 expect(before).toContain(autoGraphTable)
 expect(svgCount(before)).toBe(1)
 expect(ui.props('orch.page.body.web.1')).toMatchObject({url:'https://example.org/demo',title:'Compare'})
 expect(ui.props('orch.page.body.md.2')).toMatchObject({text:'\n\nAfter'})
 expect(p.captureTranscript()[0].text).toBe(raw)
 const replay={id:'main',k:'col',c:[{id:'reply',k:'col',p:{role:'omp.assistant'},c:[resultNode('body',raw)]}]}
 ui.apply(acpOps(p,2,[['add','main','acp',null,replay]]))
 expect(svgCount(ui.text('orch.page.body.md.0'))).toBe(1)
 expect(p.captureTranscript()[0].text).toBe(raw)
}))

const wakeComposerEditor='dock.composer.editor.line.input'
const mountComposerInput=(text='')=>['add','dock.composer','dock',null,{id:'dock.composer',k:'col',c:[
 {id:'dock.composer.editor',k:'col',p:{role:'omp.editor',composerPart:'composer'},c:[
  {id:'dock.composer.editor.chips',k:'row',p:{role:'omp.composer.chips',composerPart:'attachments',hidden:true}},
  {id:'dock.composer.editor.line',k:'row',p:{role:'omp.composer.line',composerPart:'fold-row'},c:[
   {id:wakeComposerEditor,k:'editor',p:{sendable:true,readonly:false,text}},
  ]},
  {id:'dock.composer.editor.bar',k:'row',p:{role:'omp.composer.bar',composerPart:'bar'}},
 ]},
]}]

const wakeComposerMount=mountComposerInput()

test('ACP keywords decorate only the composer and preserve native ranges, selection, ghost and send bytes',()=>{
 const {p}=setup([]),ui=wireTree(),id=wakeComposerEditor
 const text='ref megacook orchestrate swarm zerg',base={from:0,to:3,s:'muted'}
 const draft={text,cursor:12,anchor:4,ghost:' next',decor:[base]}
 ui.apply(acpOps(p,1,[wakeComposerMount,['add','search','main',null,{id:'search',k:'editor',p:draft}],['set',id,draft]]))
 expect(ui.props('search')).toEqual(draft)
 const highlights=[
  {from:4,to:12,s:'warning',fx:'shimmer'},{from:13,to:24,s:'accent',fx:'shimmer'},
  {from:25,to:30,s:'success',fx:'shimmer'},{from:31,to:35,s:'error',fx:'shimmer'},
 ]
 expect(ui.props(id)).toMatchObject({...draft,sendable:true,decor:[base,...highlights]})
 const native={from:25,to:30,s:'info'}
 ui.apply(acpOps(p,2,[['set',id,{decor:[base,native]}]]))
 const decor=ui.props(id)!.decor as {from:number}[]
 expect([...decor].sort((a,b)=>a.from-b.from)).toEqual([base,highlights[0],highlights[1],native,highlights[3]])
 const send=oscEvent({sf:'acp',ev:'send',id,text})
 expect(Buffer.from(p.input(send))).toEqual(send)
})

test('ACP composer highlights follow append, splice, deletion and remount without stale ranges',()=>{
 const {p}=setup([]),ui=wireTree(),id=wakeComposerEditor
 ui.apply(acpOps(p,1,[mountComposerInput('sw')]))
 ui.apply(acpOps(p,2,[['text',id,'append','arm']]))
 expect(ui.props(id)).toMatchObject({text:'swarm',decor:[{from:0,to:5,s:'success',fx:'shimmer'}]})
 ui.apply(acpOps(p,3,[['splice',id,0,5,'zerg']]))
 expect(ui.props(id)).toMatchObject({text:'zerg',decor:[{from:0,to:4,s:'error',fx:'shimmer'}]})
 ui.apply(acpOps(p,4,[['splice',id,3,1,'']]))
 expect(ui.text(id)).toBe('zer')
 expect(ui.props(id)!.decor??[]).toEqual([])
 ui.apply(acpOps(p,5,[['set',id,{text:'swarm',decor:[{from:0,to:5,s:'muted'}]}]]))
 ui.apply(acpOps(p,6,[['del','dock.composer'],mountComposerInput('swarm')]))
 expect(ui.props(id)).toMatchObject({text:'swarm',decor:[{from:0,to:5,s:'success',fx:'shimmer'}]})
})

test('native omp composer keywords keep only native decorations',()=>{
 const {p}=setup([]),ui=wireTree()
 ompOpen(p)
 const draft={text:'orchestrate megacook swarm zerg',decor:[{from:0,to:11,s:'accent',fx:'shimmer'}]}
 ui.apply(ompOps(p,1,[...ompMount,['set',ompInput,draft]]))
 expect(ui.props(ompInput)).toMatchObject(draft)
})

test('managed ACP wakes send through the real composer and acknowledge only a live new prompt',async()=>{
 const writes:string[]=[],calls:{path:string;body:unknown}[]=[]
 const sent=Promise.withResolvers<void>()
 const p=new TspProxy({workers:()=>[],action(){},writeChild:data=>{writes.push(data);sent.resolve()}},()=>{})
 acpOps(p,1,[wakeComposerMount])
 const binding:CoordinatorBinding={id:'c1',provider:'codex',sessionId:'s1',pane:'pane',windowKey:'win',connection:'conn',generation:1,readOnly:false}
 const wake={id:'w1',pane:'pane',coordinatorId:'c1',generation:1,text:'Wake 日本語 🚀'}
 const bridge=createTrayBridge({
  pane:'pane',sourceAgent:'codex',proxy:()=>p,onWorkers(){},isReadOnly:()=>false,
  request:(path:string,body:unknown)=>{
   calls.push({path,body})
   if(path==='/api/coordinators/wake-check')return Promise.resolve(Response.json({pending:[wake.id]}))
   if(path==='/window/event')return Promise.resolve(Response.json({ok:true}))
   return Promise.resolve(Response.json({ok:true}))
  },
 })
 bridge.event({type:'snapshot',binding,workers:[],wakes:[wake]})
 await sent.promise
 expect(calls[0]).toEqual({path:'/api/coordinators/wake-check',body:{wake_ids:[wake.id]}})
 expect(writes).toHaveLength(1)
 expect(Buffer.from(writes[0],'latin1').toString('utf8')).toBe('\x1b]877;tsp;e;'+JSON.stringify({ev:'send',sf:'acp',id:wakeComposerEditor,text:wake.text})+'\x1b\\')
 p.output(Buffer.from(apc('f',{sf:'acp',s:2,replay:true,ops:[userPrompt('p1',wake.text)]})))
 expect(calls.some(call=>call.path==='/window/event')).toBe(false)
 acpOps(p,3,[userPrompt('p2',wake.text)])
 expect(calls.at(-1)).toEqual({
  path:'/window/event',
  body:{kind:'wake_delivered',windowKey:'win',ev:{pane:'pane',coordinatorId:'c1',generation:1,wake_ids:[wake.id]}},
 })
})

test('ACP wake readiness follows the real composer and idle state without window visibility',()=>{
 let readOnly=false
 const p=new TspProxy({workers:()=>[],action(){},readOnly:()=>readOnly,writeChild(){}},()=>{})
 const disconnected=new TspProxy({workers:()=>[],action(){}},()=>{})
 acpOps(disconnected,1,[wakeComposerMount])
 expect(disconnected.acpWakeReady()).toBe(false)
 acpOps(p,1,[wakeComposerMount])
 expect(p.acpWakeReady()).toBe(true)
 p['paneVisible']=false
 expect(p.acpWakeReady()).toBe(true)
 acpOps(p,2,[['set',wakeComposerEditor,{text:'draft'}]])
 expect(p.acpWakeReady()).toBe(false)
 acpOps(p,3,[['set',wakeComposerEditor,{text:''}]])
 expect(p.acpWakeReady()).toBe(true)
 for(const patch of [{sendable:false},{readonly:true},{disabled:true},{hidden:true}]){
  acpOps(p,4,[['set',wakeComposerEditor,patch]])
  expect(p.acpWakeReady()).toBe(false)
  acpOps(p,5,[['set',wakeComposerEditor,{sendable:true,readonly:false,disabled:false,hidden:false}]])
  expect(p.acpWakeReady()).toBe(true)
 }
 acpOps(p,6,[['add','chip','dock.composer.editor.chips',null,{id:'chip',k:'card',p:{role:'omp.composer.chip'}}]])
 expect(p.acpWakeReady()).toBe(false)
 acpOps(p,7,[['del','chip']])
 expect(p.acpWakeReady()).toBe(true)
 for(const [id,parent,node] of [
  ['work','dock.composer',{id:'work',k:'row',p:{role:'omp.working'}}],
  ['queue','dock',{id:'queue',k:'col',p:{role:'omp.queue'}}],
  ['dialog','dock.composer',{id:'dialog',k:'col',p:{role:'omp.dock.dialog'}}],
 ] as const){
  acpOps(p,8,[['add',id,parent,null,node]])
  expect(p.acpWakeReady()).toBe(false)
  acpOps(p,9,[['del',id]])
  expect(p.acpWakeReady()).toBe(true)
 }
 acpOps(p,10,[['set','dock.composer',{busy:true}]])
 expect(p.acpWakeReady()).toBe(false)
 acpOps(p,11,[['set','dock.composer',{busy:false}]])
 expect(p.acpWakeReady()).toBe(true)
 acpOps(p,12,[['add','over','layer',null,{id:'over',k:'card',p:{role:'omp.permission'}}]])
 expect(p.acpWakeReady()).toBe(false)
 acpOps(p,13,[['del','over']])
 expect(p.acpWakeReady()).toBe(true)
 const mediaDrop=p['mediaDrop'] as unknown as {running?:boolean}
 const composerImages=p['composerImages']
 mediaDrop.running=true
 expect(p.acpWakeReady()).toBe(false)
 mediaDrop.running=false
 expect(p.acpWakeReady()).toBe(true)
 composerImages.capture('type=read:status=DATA:mime='+Buffer.from('image/png').toString('base64')+';AAAA')
 expect(composerImages.busy).toBe(true)
 expect(p.acpWakeReady()).toBe(false)
 composerImages.capture('type=read:status=OK')
 expect(composerImages.busy).toBe(false)
 expect(p.acpWakeReady()).toBe(true)
 p['nativeScreens'].add('native')
 expect(p.acpWakeReady()).toBe(false)
 p['nativeScreens'].delete('native')
 expect(p.acpWakeReady()).toBe(true)
 readOnly=true
 expect(p.acpWakeReady()).toBe(false)
 readOnly=false
 expect(p.acpWakeReady()).toBe(true)
})

for(const marker of ['omp.working','omp.composer.stop','dock.composer','dock.composer.editor',wakeComposerEditor]){
 test(`busy ACP ${marker} requires negotiated steering and an urgent wake`,()=>{
  const writes:string[]=[]
  const p=new TspProxy({workers:()=>[],action(){},writeChild:data=>writes.push(data)},()=>{})
  const busy=marker.startsWith('omp.')?['add','busy','dock',null,{id:'busy',k:'row',p:{role:marker}}]:['set',marker,{busy:true}]
  acpOps(p,1,[wakeComposerMount,busy])
  expect(p.acpWakeReady(true)).toBe(false)
  expect(()=>p.sendAcpWake('Unsupported',true)).toThrow('not ready')
  p.setAcpSteering(true)
  expect(p.acpWakeReady()).toBe(false)
  expect(()=>p.sendAcpWake('Not urgent')).toThrow('not ready')
  expect(p.acpWakeReady(true)).toBe(true)
  p.sendAcpWake('Question',true)
  p.setAcpSteering(false)
  expect(()=>p.sendAcpWake('Revoked',true)).toThrow('not ready')
  expect(writes).toEqual([oscEvent({ev:'send',sf:'acp',id:wakeComposerEditor,text:'Question'}).toString('latin1')])
 })
}

test('steering cannot bypass ACP drafts, attachments, overlays, queues, manual sends or viewer state',()=>{
 let readOnly=false
 const writes:string[]=[]
 const p=new TspProxy({workers:()=>[],action(){},readOnly:()=>readOnly,writeChild:data=>writes.push(data)},()=>{})
 let s=0
 const send=(...ops:any[])=>acpOps(p,++s,ops)
 send(wakeComposerMount,workingRow)
 p.setAcpSteering(true)
 const blocked=()=>{
  expect(p.acpWakeReady(true)).toBe(false)
  expect(()=>p.sendAcpWake('Question',true)).toThrow('not ready')
 }
 for(const patch of [{text:'draft'},{readonly:true},{disabled:true},{sendable:false},{hidden:true}]){
  send(['set',wakeComposerEditor,patch])
  blocked()
  send(['set',wakeComposerEditor,{text:'',readonly:false,disabled:false,sendable:true,hidden:false}])
  expect(p.acpWakeReady(true)).toBe(true)
 }
 send(['set','dock.composer.editor.line',{hidden:true}])
 blocked()
 send(['set','dock.composer.editor.line',{hidden:false}])
 for(const [parent,role] of [['dock.composer.editor.chips','omp.composer.chip'],['dock','omp.queue'],['dock.composer','omp.dock.dialog'],['layer','omp.permission']]){
  send(['add','guard',parent,null,{id:'guard',k:'card',p:{role}}])
  blocked()
  send(['del','guard'])
  expect(p.acpWakeReady(true)).toBe(true)
 }
 readOnly=true
 blocked()
 readOnly=false
 p.input(oscEvent({ev:'send',sf:'acp',id:wakeComposerEditor,text:'Manual'}))
 blocked()
 send(userPrompt('manual','Manual'))
 expect(p.acpWakeReady(true)).toBe(true)
 p.resetSession()
 blocked()
 expect(writes).toEqual([])
})

test('managed ACP submits urgent batches through Tern only after steering is negotiated',async()=>{
 const sent=Promise.withResolvers<string>()
 const p=new TspProxy({workers:()=>[],action(){},writeChild:data=>sent.resolve(data)},()=>{})
 acpOps(p,1,[wakeComposerMount,workingRow])
 const binding:CoordinatorBinding={id:'c1',provider:'codex',sessionId:'s1',pane:'pane',windowKey:'win',connection:'conn',generation:1,readOnly:false}
 const base={pane:'pane',coordinatorId:'c1',generation:1,workerId}
 const question={...base,id:'ask',questionId:'q_1',text:`Worker ${workerId} asks: Ready?`}
 const receipt={...base,id:'done',text:`Worker ${workerId} done: Checked.`}
 const calls:{path:string;body:any}[]=[]
 const bridge=createTrayBridge({
  pane:'pane',sourceAgent:'codex',proxy:()=>p,onWorkers(){},isReadOnly:()=>false,
  request:(path,body)=>{
   calls.push({path,body})
   return Promise.resolve(Response.json(path==='/api/coordinators/wake-check'?{pending:['ask','done']}:{ok:true}))
  },
 })
 bridge.event({type:'snapshot',binding,workers:[],wakes:[receipt,question]})
 expect(calls).toEqual([])
 p.setAcpSteering(true)
 const text=question.text+'\n\n---\n\n'+receipt.text
 expect(await sent.promise).toBe(oscEvent({ev:'send',sf:'acp',id:wakeComposerEditor,text}).toString('latin1'))
 acpOps(p,2,[userPrompt('part',question.text)])
 expect(calls.some(c=>c.path==='/window/event')).toBe(false)
 acpOps(p,3,[userPrompt('batch',text)])
 expect(calls.at(-1)).toMatchObject({path:'/window/event',body:{ev:{wake_ids:['ask','done']}}})
})

test('ACP wakes stay ready while inspecting plugin workers and close cleanly with the surface',async()=>{
 for(const withViewer of [true,false]){
  const writes:string[]=[]
  const p=new TspProxy({workers:()=>[w('a','running')],action(){},workerView:withViewer?(async id=>screenDetail(id)):undefined,writeChild:data=>writes.push(data)},()=>{})
  p.input(inlineHello)
  acpOps(p,1,[wakeComposerMount])
  expect(p.acpWakeReady()).toBe(true)
  await p.openWorkerChat('a')
  expect(p['screen']?.id).toStartWith('orch.worker.screen.')
  expect(p['viewingWorkerId']).toBeNull()
  expect(p['workerRequest']?.id).toBe('a')
  expect(p.acpWakeReady()).toBe(true)
  p.sendAcpWake('Wake during inspection')
  expect(Buffer.from(writes[0],'latin1').toString('utf8')).toBe('\x1b]877;tsp;e;'+JSON.stringify({ev:'send',sf:'acp',id:wakeComposerEditor,text:'Wake during inspection'})+'\x1b\\')
  p.input(oscEvent({ev:'gone',sf:'acp',ids:['acp']}))
  expect(p['screen']).toBeUndefined()
  expect(p['workerRequest']).toBeUndefined()
  expect(p.acpWakeReady()).toBe(true)
  p.sendAcpWake('Wake after close')
  expect(writes).toHaveLength(2)
  expect(Buffer.from(writes[1],'latin1').toString('utf8')).toBe('\x1b]877;tsp;e;'+JSON.stringify({ev:'send',sf:'acp',id:wakeComposerEditor,text:'Wake after close'})+'\x1b\\')
 }
})

test('trimmed and canceled ACP wake batches do not leave the composer locked',async()=>{
 const writes:string[]=[]
 const p=new TspProxy({workers:()=>[],action(){},writeChild:data=>writes.push(data)},()=>{})
 acpOps(p,1,[wakeComposerMount])
 const binding:CoordinatorBinding={id:'c1',provider:'codex',sessionId:'s1',pane:'pane',windowKey:'win',connection:'conn',generation:1,readOnly:false}
 const first={id:'w1',pane:'pane',coordinatorId:'c1',generation:1,text:'  First wake  '}
 const second={id:'w2',pane:'pane',coordinatorId:'c1',generation:1,text:'Second wake'}
 const third={id:'w3',pane:'pane',coordinatorId:'c1',generation:1,text:'Third wake'}
 const bridge=createTrayBridge({
  pane:'pane',sourceAgent:'codex',proxy:()=>p,onWorkers(){},isReadOnly:()=>false,
  request:(path:string,body:any)=>Promise.resolve(Response.json(path==='/api/coordinators/wake-check'?{pending:body.wake_ids}:{ok:true})),
 })
 const flush=async()=>{for(let i=0;i<10;i++)await Promise.resolve()}
 bridge.event({type:'snapshot',binding,workers:[],wakes:[first]})
 bridge.tick()
 await flush()
 expect(writes).toHaveLength(1)
 acpOps(p,2,[userPrompt('p1','First wake')])
 await flush()
 bridge.event({type:'wake_coordinator',binding,wake:second})
 bridge.tick()
 await flush()
 expect(writes).toHaveLength(2)
 bridge.event({type:'cancel_wake',wake:{id:'w2',pane:'pane',coordinatorId:'c1',generation:1}})
 bridge.event({type:'wake_coordinator',binding,wake:third})
 bridge.tick()
 await flush()
 expect(writes).toHaveLength(3)
 expect(writes.map(frame=>Buffer.from(frame,'latin1').toString('utf8'))).toEqual([
  '\x1b]877;tsp;e;'+JSON.stringify({ev:'send',sf:'acp',id:wakeComposerEditor,text:first.text})+'\x1b\\',
  '\x1b]877;tsp;e;'+JSON.stringify({ev:'send',sf:'acp',id:wakeComposerEditor,text:second.text})+'\x1b\\',
  '\x1b]877;tsp;e;'+JSON.stringify({ev:'send',sf:'acp',id:wakeComposerEditor,text:third.text})+'\x1b\\',
 ])
})

test('local slash commands do not leave a pending ACP send blocking wakes',()=>{
 const p=new TspProxy({workers:()=>[],action(){},writeChild(){}},()=>{})
 acpOps(p,1,[wakeComposerMount])
 acpOps(p,2,[['set',wakeComposerEditor,{text:'/help'}]])
 p.input(Buffer.from('\r'))
 acpOps(p,3,[['set',wakeComposerEditor,{text:''}]])
 expect(p.acpWakeReady()).toBe(true)
 acpOps(p,4,[['set',wakeComposerEditor,{text:'/model gpt-5'}]])
 p.input(Buffer.from('\r'))
 acpOps(p,5,[['set',wakeComposerEditor,{text:''}]])
 expect(p.acpWakeReady()).toBe(true)
 p.input(oscEvent({sf:'acp',ev:'send',id:wakeComposerEditor,text:'/help'}))
 expect(p.acpWakeReady()).toBe(true)
 acpOps(p,6,[['set',wakeComposerEditor,{text:'/compact'}]])
 p.input(Buffer.from('\r'))
 acpOps(p,7,[['set',wakeComposerEditor,{text:''}]])
 expect(p.acpWakeReady()).toBe(false)
 acpOps(p,8,[userPrompt('p1','/compact')])
 expect(p.acpWakeReady()).toBe(true)
})

test('native tool keys are assigned only on native omp surfaces on add and set',()=>{
 const tool=(key:string)=>conciseTool('t',key,'render_widget','{}')
 const acp=new TspProxy({workers:()=>[],action(){}},()=>{})
 acpOps(acp,1,[['add','main','acp',null,{id:'main',k:'col'}],['add','t','main',null,tool('call_1')]])
 expect(acp['toolCandidates'].get('t')?.coordinator?.nativeKey).toBeUndefined()
 const omp=new TspProxy({workers:()=>[],action(){}},()=>{},undefined,'omp')
 ompOpen(omp)
 ompOps(omp,1,[...ompMount,['add','t','main',null,tool('call_1')]])
 expect(omp['toolCandidates'].get('t')?.coordinator?.nativeKey).toBe('call_1')
 ompOps(omp,2,[['set','t',{key:'call_2'}]])
 expect(omp['toolCandidates'].get('t')?.coordinator?.nativeKey).toBe('call_2')
 ompOps(omp,3,[['set','t',{key:null}]])
 expect(omp['toolCandidates'].get('t')?.coordinator?.nativeKey).toBeUndefined()
})

test('ACP wakes wait for a manual send to reach the child before admission',async()=>{
 const writes:string[]=[],calls:string[]=[]
 const p=new TspProxy({workers:()=>[],action(){},writeChild:data=>writes.push(data)},()=>{})
 acpOps(p,1,[wakeComposerMount])
 const binding:CoordinatorBinding={id:'c1',provider:'codex',sessionId:'s1',pane:'pane',windowKey:'win',connection:'conn',generation:1,readOnly:false}
 const wake={id:'w1',pane:'pane',coordinatorId:'c1',generation:1,text:'Queued after manual prompt'}
 const bridge=createTrayBridge({
  pane:'pane',sourceAgent:'codex',proxy:()=>p,onWorkers(){},isReadOnly:()=>false,
  request:(path:string)=>{
   calls.push(path)
   return Promise.resolve(Response.json(path==='/api/coordinators/wake-check'?{pending:[wake.id]}:{ok:true}))
  },
 })
 const flush=async()=>{for(let i=0;i<10;i++)await Promise.resolve()}
 p.input(Buffer.from('\r'))
 expect(p.acpWakeReady()).toBe(false)
 bridge.event({type:'snapshot',binding,workers:[],wakes:[wake]})
 bridge.tick()
 await flush()
 expect(calls).toEqual([])
 expect(writes).toEqual([])
 acpOps(p,2,[['set','dock.composer',{busy:true}]])
 expect(p.acpWakeReady()).toBe(false)
 acpOps(p,3,[['set','dock.composer',{busy:false}]])
 expect(p.acpWakeReady()).toBe(true)
 bridge.tick()
 await flush()
 expect(calls).toEqual(['/api/coordinators/wake-check'])
 expect(writes).toHaveLength(1)
})

test('a second ACP wake batch waits for the first live prompt receipt',async()=>{
 const writes:string[]=[],calls:{path:string;body:any}[]=[]
 const p=new TspProxy({workers:()=>[],action(){},writeChild:data=>writes.push(data)},()=>{})
 acpOps(p,1,[wakeComposerMount])
 const binding:CoordinatorBinding={id:'c1',provider:'codex',sessionId:'s1',pane:'pane',windowKey:'win',connection:'conn',generation:1,readOnly:false}
 const first={id:'w1',pane:'pane',coordinatorId:'c1',generation:1,text:'First wake'}
 const second={id:'w2',pane:'pane',coordinatorId:'c1',generation:1,text:'Second wake'}
 const bridge=createTrayBridge({
  pane:'pane',sourceAgent:'codex',proxy:()=>p,onWorkers(){},isReadOnly:()=>false,
  request:(path:string,body:any)=>{
   calls.push({path,body})
   return Promise.resolve(Response.json(path==='/api/coordinators/wake-check'?{pending:body.wake_ids}:{ok:true}))
  },
 })
 const flush=async()=>{for(let i=0;i<10;i++)await Promise.resolve()}
 bridge.event({type:'snapshot',binding,workers:[],wakes:[first]})
 bridge.tick()
 await flush()
 expect(writes).toHaveLength(1)
 expect(calls).toEqual([{path:'/api/coordinators/wake-check',body:{wake_ids:['w1']}}])
 bridge.event({type:'wake_coordinator',binding,wake:second})
 bridge.tick()
 await flush()
 expect(writes).toHaveLength(1)
 expect(calls).toHaveLength(1)
 p.output(Buffer.from(apc('f',{sf:'acp',s:2,replay:true,ops:[userPrompt('p1',first.text)]})))
 bridge.tick()
 await flush()
 expect(writes).toHaveLength(1)
 acpOps(p,3,[userPrompt('p2',first.text)])
 await flush()
 expect(writes).toHaveLength(2)
 expect(calls.filter(call=>call.path==='/api/coordinators/wake-check').map(call=>call.body)).toEqual([
  {wake_ids:['w1']},{wake_ids:['w2']},
 ])
})

test('createTrayBridge wires wakes lazily once the proxy exists',()=>{
 let p:TspProxy|undefined
 const bridge=createTrayBridge({pane:'pane',sourceAgent:'codex',proxy:()=>p as TspProxy,onWorkers(){},request:()=>undefined,isReadOnly:()=>false})
 const missing=createTrayBridge({pane:'pane',sourceAgent:'codex',proxy:()=>undefined as unknown as TspProxy,onWorkers(){},request:()=>undefined,isReadOnly:()=>false})
 expect(()=>missing.tick()).not.toThrow()
 p=new TspProxy({workers:()=>[],action(){},writeChild(){}},()=>{})
 acpOps(p,1,[wakeComposerMount])
 bridge.tick()
 expect(p['acpWakes']).toBeDefined()
})

test('native omp and unmanaged bridges do not opt into ACP tray wakes',()=>{
 for(const sourceAgent of ['omp',undefined]){
  const calls:string[]=[],writes:string[]=[]
  const p=new TspProxy({workers:()=>[],action(){},writeChild:data=>writes.push(data)},()=>{},undefined,sourceAgent)
  acpOps(p,1,[wakeComposerMount])
  const bridge=createTrayBridge({
   pane:'pane',sourceAgent,proxy:()=>p,onWorkers(){},isReadOnly:()=>false,
   request:path=>{calls.push(path);return Promise.resolve(Response.json({pending:['w1'],ok:true}))},
  })
  const binding:CoordinatorBinding={id:'c1',provider:sourceAgent??'codex',sessionId:'s1',pane:'pane',windowKey:'win',connection:'conn',generation:1,readOnly:false}
  bridge.event({type:'snapshot',binding,workers:[],wakes:[{id:'w1',pane:'pane',coordinatorId:'c1',generation:1,text:'wake'}]})
  bridge.tick()
  expect(calls).toEqual([])
  expect(writes).toEqual([])
 }
})

function receiptWire(initial:TrayWorkerSnapshot[]=[],provider='agy',useBridge=false){
 const injected:string[]=[],returned:string[]=[],workers=[...initial]
 let proxy:TspProxy
 let onIdentity=()=>proxy.resetSession()
 const tracker=new SessionIdentityTracker(provider,()=>onIdentity())
 proxy=new TspProxy({workers:()=>workers,action(){}},s=>{if(s.startsWith('\x1b_tsp;f;'))injected.push(s)},tracker,provider)
 const bridge=useBridge?createTrayBridge({
  pane:'pane',sourceAgent:provider,proxy:()=>proxy,
  onWorkers:next=>{workers.splice(0,workers.length,...next)},
  request:()=>undefined,isReadOnly:()=>false,
 }):undefined
 if(bridge){const current=bridge;onIdentity=()=>{current.switchSession();current.reset(true)}}
 const ui=wireTree()
 const capture=(bytes:Buffer)=>{
  const rendered=Buffer.from(proxy.output(bytes)).toString('utf8')
  for(const match of rendered.matchAll(/\x1b_tsp;f;[\s\S]*?\x1b\\/g))returned.push(match[0])
 }
 const take=()=>{
  const ops=[...returned.splice(0),...injected.splice(0)].flatMap(frameOps)
  ui.apply(ops)
  return ops
 }
 const marker=(id:string)=>capture(Buffer.from('\x1b]1337;SetUserVar=tern_acp_session='+Buffer.from(provider+':'+id).toString('base64')+'\x07'))
 const send=(s:number,ops:any[])=>capture(Buffer.from(apc('f',{sf:'acp',s,ops})))
 const replay=(s:number,ops:any[])=>capture(Buffer.from(apc('f',{sf:'acp',s,replay:true,ops})))
 return {proxy,workers,ui,take,marker,send,replay,bridge}
}
const replayedPromptNode=(id:string,text:string)=>({
 id,k:'card',p:{role:'omp.user',tone:'user'},c:[
  {id:id+'.tools',k:'row',p:{role:'omp.user.tools'},c:[
   {id:id+'.time',k:'elapsed',p:{role:'omp.user.tools.time',age:5000}},
   {id:id+'.dot',k:'text',p:{text:'·'}},
  ]},
  {id:id+'.bubble',k:'card',c:[resultNode(id+'.text',text)]},
 ],
})
const assistantQuoteNode=(id:string,text:string)=>({id,k:'col',p:{role:'omp.assistant'},c:[resultNode(id+'.body',text)]})
const replayMain=(...c:any[])=>({id:'main',k:'col',c})

for(const mode of ['first','replacement','welcome'] as const)test(`ACP replay ${mode} preserves worker receipts through the session marker and refreshes metadata`,()=>{
 const {proxy,ui,take,marker,send,replay,workers}=receiptWire([{...w(workerId,'done'),name:'OldWorker',summary:'Replayed report.'}])
 const text='Worker '+workerId+' done: Replayed report.'
 if(mode==='first'){
  replay(1,[composerMount,['add','main','acp',null,replayMain(replayedPromptNode('wake',text),assistantQuoteNode('quote',text))]])
 }else{
  marker('previous');take()
  send(1,[composerMount,['add','main','acp',null,replayMain(assistantQuoteNode('oldQuote','Old coordinator turn'))]])
  take()
  if(mode==='replacement'){
   replay(2,[['del','main'],['add','main','acp',null,replayMain(replayedPromptNode('wake',text),assistantQuoteNode('quote',text))]])
  }else{
   replay(2,[
    ['del','oldQuote'],
    ['add','fresh','main',null,{id:'fresh',k:'card',p:{role:'omp.welcome'}}],
    ['add','wake','main',null,replayedPromptNode('wake',text)],
    ['add','quote','main',null,assistantQuoteNode('quote',text)],
   ])
  }
 }
 const replayOps=take()
 expect(replayOps).toContainEqual(['set','wake',{hidden:true}])
 expect(ui.props('wake')?.hidden).toBe(true)
 expect(ui.props('orch.receipt.wake.0')).toMatchObject({role:'omp.fleet.receipt',ref:workerId})
 expect(ui.text('orch.receipt.wake.0.name')).toBe('OldWorker')
 expect(ui.text('orch.receipt.wake.0.line')).toBe('Replayed report')
 expect(ui.props('quote')?.hidden).not.toBe(true)
 expect(ui.text('quote.body')).toBe(text)
 expect([...ui.nodes.keys()].filter(id=>id.startsWith('orch.receipt.quote'))).toEqual([])
 expect(proxy.captureTranscript().filter(turn=>turn.role==='user').map(turn=>turn.text)).toEqual([text])
 marker('resumed');const markerOps=take()
 expect(markerOps).not.toContainEqual(['del','orch.receipt.wake.0'])
 expect(ui.nodes.has('orch.receipt.wake.0')).toBe(true)
 expect(ui.props('wake')?.hidden).toBe(true)
 expect(ui.text('orch.receipt.wake.0.line')).toBe('Replayed report')
 expect(ui.text('quote.body')).toBe(text)
 expect(proxy.captureTranscript().filter(turn=>turn.role==='user').map(turn=>turn.text)).toEqual([text])
 workers[0]={...workers[0],name:'LateReplayWorker',summary:'Replayed report.'}
 proxy.workersUpdated();take()
 expect(ui.text('orch.receipt.wake.0.name')).toBe('LateReplayWorker')
 expect(ui.props('orch.receipt.wake.0')).toMatchObject({status:'done'})
 expect(ui.props('orch.receipt.wake.0.meta')?.text).toContain('GPT-5.4')
})

test('ACP replay after the marker mounts once and a duplicate same-session marker keeps the receipt',()=>{
 const worker={...w(workerId,'done'),name:'SameWorker',summary:'Replayed report.'}
 const {proxy,ui,take,marker,replay}=receiptWire([worker])
 marker('same');take()
 const text='Worker '+workerId+' done: Replayed report.'
 replay(1,[composerMount,['add','main','acp',null,replayMain(replayedPromptNode('wake',text))]])
 take()
 expect(ui.props('wake')?.hidden).toBe(true)
 expect(ui.props('orch.receipt.wake.0')).toMatchObject({role:'omp.fleet.receipt',ref:workerId})
 expect(ui.text('orch.receipt.wake.0.name')).toBe('SameWorker')
 expect(proxy.captureTranscript().filter(turn=>turn.role==='user').map(turn=>turn.text)).toEqual([text])
 marker('same')
 expect(take()).toEqual([])
 expect(ui.nodes.has('orch.receipt.wake.0')).toBe(true)
 expect(ui.props('wake')?.hidden).toBe(true)
 expect(proxy.captureTranscript().filter(turn=>turn.role==='user').map(turn=>turn.text)).toEqual([text])
})

test('a real ACP session switch drops stale receipts and worker controls before B replay',()=>{
 const workerAId='w_aaaaaaaaaaaaaaaa',workerBId='w_bbbbbbbbbbbbbbbb'
 const workers=[
  {...w(workerAId,'done'),name:'AWorker',summary:'A report.'},
  {...w(workerBId,'done'),name:'BWorker',summary:'B report.'},
 ]
 const {proxy,ui,take,marker,send,replay}=receiptWire(workers)
 marker('A');take()
 send(1,[composerMount,['add','main','acp',null,replayMain(replayedPromptNode('a','Worker '+workerAId+' done: A report.'))]])
 take()
 send(2,[
  ['add','stopA','main',null,{id:'stopA',k:'tool',p:{title:'mcp__tern-orchestration__stop_worker',target:'worker_id="'+workerAId+'"',status:'done'},c:[
   {id:'stopA.result',k:'json',p:{value:{worker_id:workerAId,status:'stopped'}}},
  ]}],
  ['add','delegateA','main',null,delegation('delegateA',[resultNode('delegateA.result',JSON.stringify({worker_id:workerAId}))])],
 ])
 take()
 expect(ui.nodes.has('orch.receipt.a.0')).toBe(true)
 expect(ui.nodes.has('orch.row.stopA')).toBe(true)
 expect(ui.nodes.has('orch.agent.wrap.'+workerAId)).toBe(true)
 marker('B')
 const switchOps=take()
 expect(switchOps).toContainEqual(['del','orch.receipt.a.0'])
 expect(switchOps).toContainEqual(['del','orch.row.stopA'])
 expect(switchOps).toContainEqual(['del','orch.agent.wrap.'+workerAId])
 expect(ui.nodes.has('orch.receipt.a.0')).toBe(false)
 expect(ui.nodes.has('orch.row.stopA')).toBe(false)
 expect(ui.nodes.has('orch.agent.wrap.'+workerAId)).toBe(false)
 expect(ui.props('stopA')?.hidden).toBe(false)
 expect(ui.props('delegateA')?.hidden).toBe(false)
 const textB='Worker '+workerBId+' done: B report.'
 replay(3,[['del','main'],['add','main','acp',null,replayMain(replayedPromptNode('b',textB))]])
 take()
 expect(ui.nodes.has('orch.receipt.a.0')).toBe(false)
 expect(ui.nodes.has('orch.row.stopA')).toBe(false)
 expect(ui.nodes.has('orch.agent.wrap.'+workerAId)).toBe(false)
 expect(ui.nodes.has('a')).toBe(false)
 expect(ui.props('b')?.hidden).toBe(true)
 expect(ui.props('orch.receipt.b.0')).toMatchObject({role:'omp.fleet.receipt',ref:workerBId})
 expect(ui.text('orch.receipt.b.0.name')).toBe('BWorker')
 expect(proxy.captureTranscript().filter(turn=>turn.role==='user').map(turn=>turn.text)).toEqual([textB])
})

test('a replayed worker receipt never acknowledges a pending ACP wake',async()=>{
 const writes:string[]=[],calls:{path:string;body:unknown}[]=[]
 const worker={...w(workerId,'done'),name:'ReplayWorker',summary:'Replayed report.'}
 const proxy=new TspProxy({workers:()=>[worker],action(){},writeChild:data=>writes.push(data)},()=>{})
 acpOps(proxy,1,[wakeComposerMount])
 const binding:CoordinatorBinding={id:'c1',provider:'agy',sessionId:'s1',pane:'pane',windowKey:'win',connection:'conn',generation:1,readOnly:false}
 const text='Worker '+workerId+' done: Replayed report.'
 const wake={id:'w1',pane:'pane',coordinatorId:'c1',generation:1,text}
 const bridge=createTrayBridge({
  pane:'pane',sourceAgent:'agy',proxy:()=>proxy,onWorkers(){},isReadOnly:()=>false,
  request:(path:string,body:unknown)=>{
   calls.push({path,body})
   if(path==='/api/coordinators/wake-check')return Promise.resolve(Response.json({pending:[wake.id]}))
   return Promise.resolve(Response.json({ok:true}))
  },
 })
 const flush=async()=>{for(let i=0;i<10;i++)await Promise.resolve()}
 bridge.event({type:'snapshot',binding,workers:[worker],wakes:[wake]})
 bridge.tick()
 await flush()
 expect(calls.map(call=>call.path)).toEqual(['/api/coordinators/wake-check'])
 expect(writes).toHaveLength(1)
 proxy.output(Buffer.from(apc('f',{sf:'acp',s:2,replay:true,ops:[userPrompt('wake',text)]})))
 bridge.tick()
 await flush()
 expect(calls.filter(call=>call.path==='/window/event')).toEqual([])
 expect(calls.map(call=>call.path)).toEqual(['/api/coordinators/wake-check'])
})

test('AGY Tern server aliases render custom stop controls and hide the original MCP tool',()=>{
 const worker={...w(workerId,'running'),name:'AliasWorker'}
 const {send,ui,text}=orchestrationView([worker])
 send(['add','main','acp',null,{id:'main',k:'col'}])
 const mcpStop={
  id:'mcpStop',k:'tool',
  p:{title:'mcp__tern-orchestration_eb856b31__stop_worker',name:'mcp__tern-orchestration_eb856b31__stop_worker',role:'omp.tool.mcp__tern-orchestration_eb856b31__stop_worker',
   key:'call_stop_alias',collapsible:true,collapsed:true,target:`worker_id="${workerId}"`,targetKind:'text',status:'done',frame:'card'},
  c:[{id:'mcpStop.result',k:'json',p:{value:{worker_id:workerId,status:'stopped',message:'Active task cancelled'}}}],
 }
 send(['add','mcpStop','main',null,mcpStop])
 expect(ui.props('mcpStop')?.hidden).toBe(true)
 const row='orch.row.mcpStop'
 expect(ui.props(row)?.role).toBe('orch.row')
 expect(text(row+'.verb')).toBe('Stop')
 expect(text(row+'.target')).toBe('AliasWorker')
 expect(text(row+'.preview')).toBe('Active task cancelled')
 expect(text(row+'.badge')).toBe('Stopped')
 expect(ui.props(row+'.icon')).toMatchObject({role:'orch.ico',name:'stop'})
 expect(text(row+'.glyph')).toBeUndefined()
 const slashStop={
  id:'slashStop',k:'tool',
  p:{title:'tern-orchestration_5e690d87/stop_worker',name:'mcp__tern-orchestration_5e690d87__stop_worker',role:'omp.tool.mcp__tern-orchestration_5e690d87__stop_worker',
   key:'call_slash_stop',collapsible:true,collapsed:true,target:`worker_id="${workerId}", close=true`,targetKind:'text',status:'done',frame:'card'},
  c:[{id:'slashStop.result',k:'json',p:{value:{worker_id:workerId,status:'closed'}}}],
 }
 send(['add','slashStop','main',null,slashStop])
 expect(ui.props('slashStop')?.hidden).toBe(true)
 const slashRow='orch.row.slashStop'
 expect(ui.props(slashRow)?.role).toBe('orch.row')
 expect(text(slashRow+'.verb')).toBe('Close')
 expect(text(slashRow+'.target')).toBe('AliasWorker')
 expect(text(slashRow+'.preview')).toBe('Worker process')
 expect(text(slashRow+'.badge')).toBe('Closed')
 expect(ui.props(slashRow+'.icon')).toMatchObject({role:'orch.ico',name:'x'})
})

for(const [title,name,role] of [
 ['mcp__tern-orchestration_eb856b31__delegate_task','mcp__tern-orchestration_eb856b31__delegate_task','omp.tool.mcp__tern-orchestration_eb856b31__delegate_task'],
 ['tern-orchestration_5e690d87/delegate_task','mcp__tern-orchestration_5e690d87__delegate_task','omp.tool.mcp__tern-orchestration_5e690d87__delegate_task'],
] as const)test(`AGY Tern alias ${title} delegates once at its tool anchor`,()=>{
 const worker={...w(workerId,'running'),name:'AliasWorker'}
 const {send,ui}=orchestrationView([worker])
 send(['add','main','acp',null,{id:'main',k:'col'}])
 const delegate={
  id:'delegate',k:'tool',
  p:{title,name,role,key:'call_delegate_alias',collapsible:true,collapsed:true,
   target:'name="AliasWorker", agent="codex", task="Review the change"',targetKind:'text',status:'done',frame:'card'},
  c:[{id:'delegate.result',k:'json',p:{value:{worker_id:workerId,name:'AliasWorker',agent:'codex'}}}],
 }
 send(['add','delegate','main',null,delegate])
 const wrap='orch.agent.wrap.'+workerId
 expect(ui.props('delegate')?.hidden).toBe(true)
 expect(ui.children('main')).toEqual([wrap,'delegate'])
 expect(ui.nodes.get(wrap)?.parent).toBe('main')
 expect(ui.props(wrap)?.role).toBe('orch.agent.wrap')
 expect(ui.props('orch.agent.'+workerId)).toBeDefined()
})

test('unrelated Tern-like aliases are not claimed as worker controls or delegations',()=>{
 const worker={...w(workerId,'running'),name:'AliasWorker'}
 const otherWorkerId='w_cccccccccccccccc'
 const {send,ui}=orchestrationView([worker])
 send(['add','main','acp',null,{id:'main',k:'col'}])
 const foreignStop={
  id:'foreignStop',k:'tool',
  p:{title:'mcp__other-orchestration_eb856b31__stop_worker',target:`worker_id="${workerId}"`,status:'done'},
  c:[{id:'foreignStop.result',k:'json',p:{value:{worker_id:workerId,status:'stopped'}}}],
 }
 const foreignDelegate={
  id:'foreignDelegate',k:'tool',
  p:{title:'tern-orchestration_eb856b31f/delegate_task',target:'name="AliasWorker", agent="codex", task="Not ours"',targetKind:'text',status:'done'},
  c:[{id:'foreignDelegate.result',k:'json',p:{value:{worker_id:otherWorkerId}}}],
 }
 send(['add','foreignStop','main',null,foreignStop],['add','foreignDelegate','main',null,foreignDelegate])
 expect(ui.props('foreignStop')?.hidden).not.toBe(true)
 expect(ui.props('foreignDelegate')?.hidden).not.toBe(true)
 expect(ui.props('orch.row.foreignStop')).toBeUndefined()
 expect(ui.nodes.has('orch.agent.wrap.'+otherWorkerId)).toBe(false)
 expect(ui.children('main')).toEqual(['foreignStop','foreignDelegate'])
})

for(const [kind,label] of [['receipt','a worker receipt'],['question','an ordinary user question']] as const)test(`real AGY replay keeps aliased stop and delegate rows across the session marker and clears stale rows on switch with ${label}`,()=>{
 const stopWorkerId=workerId,delegateWorkerId='w_fedcba9876543210'
 const stopWorker={...w(stopWorkerId,'done'),name:'AliasWorker',summary:'Replayed report.'}
 const delegateWorker={...w(delegateWorkerId,'running'),name:'DelegatedWorker'}
 const {workers,ui,take,marker,replay,bridge}=receiptWire([stopWorker,delegateWorker],'agy',true)
 const stopTool='mcpStop',delegateTool='delegate',wrap='orch.agent.wrap.'+delegateWorkerId
 const mcpStop={
  id:stopTool,k:'tool',
  p:{title:'mcp__tern-orchestration_eb856b31__stop_worker',name:'mcp__tern-orchestration_eb856b31__stop_worker',role:'omp.tool.mcp__tern-orchestration_eb856b31__stop_worker',
   key:'call_stop_alias',collapsible:true,collapsed:true,target:`worker_id="${stopWorkerId}"`,targetKind:'text',status:'done',frame:'card'},
  c:[{id:stopTool+'.result',k:'json',p:{value:{worker_id:stopWorkerId,status:'stopped',message:'Active task cancelled'}}}],
 }
 const delegate={
  id:delegateTool,k:'tool',
  p:{title:'mcp__tern-orchestration_eb856b31__delegate_task',name:'mcp__tern-orchestration_eb856b31__delegate_task',role:'omp.tool.mcp__tern-orchestration_eb856b31__delegate_task',
   key:'call_delegate_alias',collapsible:true,collapsed:true,
   target:'name="DelegatedWorker", agent="codex", task="Review the change"',targetKind:'text',status:'done',frame:'card'},
  c:[{id:delegateTool+'.result',k:'json',p:{value:{worker_id:delegateWorkerId,name:'DelegatedWorker',agent:'codex'}}}],
 }
 const text=kind==='receipt'?'Worker '+stopWorkerId+' done: Replayed report.':'Can you review the next change?'
 replay(1,[composerMount,['add','main','acp',null,replayMain(replayedPromptNode('wake',text),mcpStop,delegate)]])
 take()
 const main=ui.children('main')!
 const stopRow='orch.row.'+stopTool
 if(kind==='receipt'){
  expect(ui.props('orch.receipt.wake.0')).toMatchObject({role:'omp.fleet.receipt',ref:stopWorkerId})
  expect(ui.props('wake')?.hidden).toBe(true)
 }else{
  expect(ui.nodes.has('orch.receipt.wake.0')).toBe(false)
  expect(ui.props('wake')?.hidden).not.toBe(true)
 }
 expect(ui.props(stopRow)?.role).toBe('orch.row')
 expect(ui.text(stopRow+'.verb')).toBe('Stop')
 expect(ui.props(stopRow+'.icon')).toMatchObject({role:'orch.ico',name:'stop'})
 expect(ui.props(stopTool)?.hidden).toBe(true)
 expect(ui.props(delegateTool)?.hidden).toBe(true)
 expect(main.filter(id=>id===wrap)).toEqual([wrap])
 expect(main.indexOf(wrap)).toBe(main.indexOf(delegateTool)-1)
 expect(main.indexOf(wrap)).toBeGreaterThan(main.indexOf('wake'))
 marker('resumed')
 take()
 expect(workers).toEqual([])
 expect(ui.nodes.has(stopRow)).toBe(true)
 expect(ui.props(stopRow)?.role).toBe('orch.row')
 expect(ui.text(stopRow+'.verb')).toBe('Stop')
 expect(ui.props(stopRow+'.icon')).toMatchObject({role:'orch.ico',name:'stop'})
 expect(ui.props(stopTool)?.hidden).toBe(true)
 expect(ui.props(delegateTool)?.hidden).toBe(true)
 expect(main.filter(id=>id===wrap)).toEqual([wrap])
 expect(main.indexOf(wrap)).toBe(main.indexOf(delegateTool)-1)
 expect(ui.props(wrap)?.role).toBe('orch.agent.wrap')
 if(kind==='receipt'){
  expect(ui.nodes.has('orch.receipt.wake.0')).toBe(true)
  expect(ui.props('wake')?.hidden).toBe(true)
 }else{
  expect(ui.nodes.has('orch.receipt.wake.0')).toBe(false)
  expect(ui.props('wake')?.hidden).not.toBe(true)
 }
 bridge!.event({type:'snapshot',workers:[{...stopWorker,name:'AliasWorker final'},delegateWorker]})
 take()
 expect(ui.nodes.has(stopRow)).toBe(true)
 expect(ui.text(stopRow+'.verb')).toBe('Stop')
 expect(ui.props(stopRow+'.icon')).toMatchObject({role:'orch.ico',name:'stop'})
 expect(ui.text(stopRow+'.target')).toBe('AliasWorker final')
 expect(ui.text(stopRow+'.preview')).toBe('Active task cancelled')
 expect(ui.text(stopRow+'.badge')).toBe('Stopped')
 expect(ui.props(stopTool)?.hidden).toBe(true)
 expect(ui.props(delegateTool)?.hidden).toBe(true)
 expect(ui.nodes.has('orch.row.'+delegateTool)).toBe(false)
 expect(main.filter(id=>id.startsWith('orch.agent.wrap.'))).toEqual([wrap])
 expect(main.filter(id=>id===wrap)).toEqual([wrap])
 expect(main.indexOf(wrap)).toBe(main.indexOf(delegateTool)-1)
 expect(ui.nodes.get(wrap)?.parent).toBe('main')
 expect(ui.props(wrap)?.role).toBe('orch.agent.wrap')
 expect(ui.props('orch.agent.'+delegateWorkerId)).toBeDefined()
 if(kind==='receipt')expect(ui.text('orch.receipt.wake.0.name')).toBe('AliasWorker final')
 else expect(ui.nodes.has('orch.receipt.wake.0')).toBe(false)
 marker('other')
 const switchOps=take()
 expect(switchOps).toContainEqual(['del',stopRow])
 expect(switchOps).toContainEqual(['del',wrap])
 if(kind==='receipt')expect(switchOps).toContainEqual(['del','orch.receipt.wake.0'])
 expect(ui.nodes.has(stopRow)).toBe(false)
 expect(ui.nodes.has(wrap)).toBe(false)
 if(kind==='receipt')expect(ui.nodes.has('orch.receipt.wake.0')).toBe(false)
 expect(main.some(id=>id.startsWith('orch.row.')||id.startsWith('orch.agent.wrap.')||id.startsWith('orch.receipt.'))).toBe(false)
})

const formSchema={required:['strategy'],properties:{
 strategy:{type:'string',title:'Strategy',oneOf:[{const:'fast',title:'Fast'},{const:'safe',title:'Safe'}]},
 note:{type:'string',title:'Note'}
}}
const formQuestion=(id:string,workerId:string):QuestionRecord=>({
 id,workerId,dispatchId:'d',question:'Pick a strategy',status:'pending',createdAt:2,
 fields:questionFields(formSchema)
})
const roleChildren=(ui:ReturnType<typeof wireTree>,id:string,role:string)=>(ui.children(id)??[]).filter(child=>ui.props(child)?.role===role)
const formView=(id:string,questions:QuestionRecord[]):WorkerView=>({...screenDetail(id),questions})
const inlineDockMount=[
 ['add','main','acp',null,{id:'main',k:'col'}],
 ['add','dock','acp',null,{id:'dock',k:'col'}],
 ['add','dock.composer','dock',null,{id:'dock.composer',k:'col',p:{role:'omp.composer'},c:[
  {id:'dock.composer.editor',k:'col',p:{role:'omp.editor'},c:[
   {id:'dock.composer.editor.line',k:'row',p:{role:'omp.composer.line'},c:[{id:'dock.composer.editor.line.input',k:'editor'}]},
  ]},
 ]}],
]

test('dedicated worker screen mounts structured forms as a dock dialog without duplicating them in main',async()=>{
 const {p,injected}=setup([w('a','running')],async id=>formView(id,[formQuestion('q1',id)]))
 p.input(inlineHello)
 acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col'}],composerMount])
 await p.openWorkerChat('a')
 const ui=wireTree()
 for(const frame of injected)if(frame.startsWith('\x1b_tsp;f;'))ui.apply(frameOps(frame))
 const dialogs=roleChildren(ui,'dock','omp.dock.dialog')
 expect(dialogs).toHaveLength(1)
 const cards=roleChildren(ui,dialogs[0],'omp.ask.card')
 expect(cards).toHaveLength(1)
 const actions=roleChildren(ui,cards[0],'omp.actions')
 expect(actions).toHaveLength(1)
 const footerTexts=(ui.children(actions[0])??[]).map(id=>ui.props(id)?.text).filter(Boolean)
 expect(footerTexts).toContain('Submit')
 expect(footerTexts).toContain('Decline')
 expect(footerTexts).toContain('Cancel')
 expect(roleChildren(ui,'main','omp.ask.card')).toHaveLength(0)
})

test('inline worker composer with a real dock mounts structured forms as a same-parent dock dialog',async()=>{
 const {p,injected}=setup([w('a','running')],async id=>formView(id,[formQuestion('q1',id)]))
 const ui=wireTree()
 ui.apply(acpOps(p,1,inlineDockMount))
 await p.openWorkerChat('a')
 for(const frame of injected)if(frame.startsWith('\x1b_tsp;f;'))ui.apply(frameOps(frame))
 const dockChildren=ui.children('dock')??[]
 const composers=dockChildren.filter(id=>ui.props(id)?.role==='omp.composer'||id==='dock.composer')
 expect(composers.length).toBeGreaterThan(0)
 const dialogs=roleChildren(ui,'dock','omp.dock.dialog')
 expect(dialogs).toHaveLength(1)
 const cards=roleChildren(ui,dialogs[0],'omp.ask.card')
 expect(cards).toHaveLength(1)
 const actions=roleChildren(ui,cards[0],'omp.actions')
 expect(actions).toHaveLength(1)
 const footerTexts=(ui.children(actions[0])??[]).map(id=>ui.props(id)?.text).filter(Boolean)
 expect(footerTexts).toContain('Submit')
 expect(footerTexts).toContain('Decline')
 expect(footerTexts).toContain('Cancel')
 expect(roleChildren(ui,'main','omp.ask.card')).toHaveLength(0)
})

test('workerChatBlocks falls back to inline forms only when no forms map is provided',()=>{
 const view=formView('a',[formQuestion('q1','a')])
 const withForms=workerChatBlocks(view,false,'acp',true,new Map([['q1',new WorkerQuestion(view.questions![0])]]))
 expect(withForms.some(n=>n.p?.role==='omp.ask.card')).toBe(false)
 const withoutForms=workerChatBlocks(view,false,'acp',true)
 expect(withoutForms.some(n=>n.p?.role==='omp.ask.card')).toBe(true)
})

test('read-only worker screens render the actions footer without mutation actions',async()=>{
 const injected:string[]=[]
 const p=new TspProxy({workers:()=>[w('a','running')],readOnly:()=>true,action(){},
  workerView:async id=>formView(id,[formQuestion('q1',id)])},s=>{if(s.startsWith('\x1b_tsp;f;'))injected.push(s)})
 p.input(inlineHello)
 acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col'}],composerMount])
 await p.openWorkerChat('a')
 const ui=wireTree()
 for(const frame of injected)if(frame.startsWith('\x1b_tsp;f;'))ui.apply(frameOps(frame))
 const dialogs=roleChildren(ui,'dock','omp.dock.dialog')
 expect(dialogs).toHaveLength(1)
 const cards=roleChildren(ui,dialogs[0],'omp.ask.card')
 expect(cards).toHaveLength(1)
 const footers=roleChildren(ui,cards[0],'omp.actions')
 expect(footers).toHaveLength(1)
 const footerButtons=(ui.children(footers[0])??[]).map(id=>ui.props(id)!).filter(p=>p.role==='omp.btn')
 expect(footerButtons.length).toBeGreaterThan(0)
 expect(footerButtons.every(p=>p.disabled===true||p.actions===undefined)).toBe(true)
 const descendantButtons=(id:string):string[]=>{
  const node=ui.nodes.get(id)
  if(!node)return []
  return [...(node.k==='button'?[id]:[]),...(node.children??[]).flatMap(descendantButtons)]
 }
 const buttons=descendantButtons(dialogs[0]).map(id=>ui.props(id)!)
 expect(buttons.length).toBeGreaterThan(0)
 expect(buttons.every(n=>n.disabled===true||n.actions===undefined)).toBe(true)
})

test('answered structured forms are cleaned up from the dock dialog on refresh',async()=>{
 const question=formQuestion('q1','a')
 let view=formView('a',[question])
 const {p,injected}=setup([w('a','running')],async()=>view)
 p.input(inlineHello)
 acpOps(p,1,[['add','main','acp',null,{id:'main',k:'col'}],composerMount])
 await p.openWorkerChat('a')
 let ui=wireTree()
 for(const frame of injected)if(frame.startsWith('\x1b_tsp;f;'))ui.apply(frameOps(frame))
 expect(roleChildren(ui,'dock','omp.dock.dialog')).toHaveLength(1)
 view=formView('a',[{...question,status:'answered'}])
 injected.length=0
 p.workersUpdated()
 await settleMicrotasks()
 ui=wireTree()
 for(const frame of injected)if(frame.startsWith('\x1b_tsp;f;'))ui.apply(frameOps(frame))
 expect(roleChildren(ui,'dock','omp.dock.dialog')).toHaveLength(0)
 expect(roleChildren(ui,'main','omp.ask.card')).toHaveLength(0)
})
