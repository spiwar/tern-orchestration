import {expect,test} from 'bun:test'
import {formatWorkerToolRow,mcpCall,normalizeToolHead,normalizeToolProps,summarizeShellCommand,unwrapShellCommand} from '../src/tool-display'
import {apc,TspProxy,workerChatBlocks} from '../src/tsp-proxy'
import type {ToolEvent,TrayWorkerSnapshot,WorkerView} from '../src/types'

function frames(sf='acp',workers:TrayWorkerSnapshot[]=[]){
 const proxy=new TspProxy({workers:()=>workers,action(){}},()=>{})
 proxy.output(Buffer.from(apc('o',{id:sf,mode:'inline',role:sf==='acp'?'acp':'omp.session'})))
 let s=0
 return (...ops:any[])=>{
  const output=proxy.output(Buffer.from(apc('f',{sf,s:++s,ops})))
  return JSON.parse(Buffer.from(output).toString().slice(8,-2)).ops as any[]
 }
}
const add=(id:string,k:string,p:object,parent='main',c:any[]=[])=>['add',id,parent,null,{id,k,p,c}]
const diff=(id:string,text:string)=>({id,k:'diff',p:{text}})

test('access and icon inference use tool names, titles and target kinds conservatively',()=>{
 for(const [access,labels] of Object.entries({
  write:['Edit','Write','Delete','Move','Copy','Patch','Apply','NotebookEdit','apply_patch','write_file'],
  execute:['Bash','Shell','Terminal','Run','Ran','Execute','Exec','PowerShell','Eval','run_command'],
  read:['Read','Open','Grep','Glob','Search','Web','List','read_file'],
 })){
  for(const label of labels){
   const name=label.toLowerCase()
   expect(normalizeToolProps({name,title:'Activity'})).toMatchObject({name,access})
   expect(normalizeToolHead(label).access).toBe(access)
  }
 }
 for(const [title,name] of Object.entries({Bash:'bash',Run:'bash',Read:'read',Edit:'edit',Write:'write',Grep:'grep',Glob:'glob',Web:'web',List:'ls',Rg:'grep',Eval:'eval'})){
  expect(normalizeToolHead(title).name).toBe(name)
 }
 expect(normalizeToolHead('Inspect','sample.md','path')).toMatchObject({name:'read',access:'read'})
 expect(normalizeToolHead('Verify','bun test','command')).toMatchObject({name:'bash',access:'execute'})
 expect(normalizeToolHead('Rewrite instructions').access).toBeUndefined()
 expect(normalizeToolHead('Runner status').access).toBeUndefined()
 expect(normalizeToolProps({name:'custom',title:'Bash',access:'read'})).toEqual({name:'custom',title:'Bash',access:'read'})
})

test('MCP heads keep their server and values, including quoted commas and unfamiliar arguments',()=>{
 const args='worker_id="w_757d3ac0fa6b4134", view="summary"'
 const clean={title:'Read worker',name:'mcp',target:'w_757d3ac0fa6b4134 · summary',meta:['tern-orchestration']}
 for(const title of ['Called read_worker from tern-orchestration','tern-orchestration: read_worker','mcp__tern-orchestration__read_worker','tern-orchestration/read_worker']){
  expect(normalizeToolProps({title,target:args})).toEqual(clean)
 }
 for(const [tool,title] of Object.entries({list_agents:'List agents',delegate_task:'Delegate task',send_to_worker:'Send to worker',stop_worker:'Stop worker',render_widget:'Render widget'})){
  expect(normalizeToolHead('Called '+tool+' from tern-orchestration').title).toBe(title)
 }
 expect(normalizeToolProps({title:'Called lookup from catalog',target:'q="a, b", limit=3',meta:['catalog','cached']}))
  .toEqual({title:'lookup',target:'q=a, b · limit=3',name:'mcp',meta:['catalog','cached']})
 const malformed='q="a", data={"nested":true}'
 expect(normalizeToolHead('mcp__catalog__lookup',malformed).target).toBe(malformed)
 expect(normalizeToolHead('Calling report_done from tern-orchestration').title).toBe('Calling report_done from tern-orchestration')
 expect(normalizeToolHead('Error: timeout')).toEqual({title:'Error: timeout'})
 for(const path of ['src/broker.ts','./foo','../foo','C:/foo','docs/file.md','a/file.js','src/main.rs','pkg/meta.json','a/b/c','/usr/bin']){
  expect(mcpCall(path)).toBeUndefined()
 }
})

const resolveWorker=(id:string)=>id==='w_1'||id==='q_2'?'InspectorNaming':undefined
test('ACP worker controls present the same name, preview and MCP metadata across providers',()=>{
 for(const [tool,args,title,target] of [
  ['send_to_worker','mode="steer", task="Review, then\\nverify", worker_id="w_1"','Steer worker','InspectorNaming · Review, then verify'],
  ['reply_to_worker','question_id="q_2", answer="Use \\"safe\\" defaults"','Reply to worker','InspectorNaming · Use "safe" defaults'],
  ['answer_worker','worker_id=w_1, question_id=q_missing, answer="Yes"','Answer worker','InspectorNaming · Yes'],
  ['read_worker','worker_id=w_1, offset=10, view="tools"','Read worker','InspectorNaming · tools · offset 10'],
  ['stop_worker','close=true, worker_id=w_1','Close worker','InspectorNaming'],
 ]){
  for(const source of [
   {title:'tern-orchestration: '+tool,target:args},
   {title:'mcp__tern-orchestration__'+tool,target:args},
   {title:'Called '+tool+' from tern-orchestration',target:args},
   {title:'call_mcp_tool',target:'ServerName="tern-orchestration", ToolName="'+tool+'", '+args},
   {title:'tern-orchestration/'+tool,name:'mcp__tern-orchestration__'+tool,target:args},
  ]){
   expect(normalizeToolProps(source,undefined,'acp',resolveWorker)).toEqual({name:'mcp',title,target,meta:['tern-orchestration']})
  }
 }
})

test('worker headings retain unknown IDs, bound previews and distinguish requested modes',()=>{
 const head=(tool:string,target:string)=>normalizeToolProps({title:'tern-orchestration/'+tool,target},undefined,'acp',resolveWorker)
 expect(head('read_worker','worker_id=w_missing')).toMatchObject({target:'w_missing · summary'})
 expect(head('read_worker','view=transcript, offset=0, worker_id=w_1')).toMatchObject({target:'InspectorNaming · transcript'})
 expect(head('reply_to_worker','question_id=q_missing, answer="Proceed"').target).toBe('q_missing · Proceed')
 expect(head('stop_worker','worker_id=w_missing, close=false')).toMatchObject({title:'Stop worker',target:'w_missing'})
 expect(head('send_to_worker','worker_id=w_1, mode=queue')).toMatchObject({title:'Send to worker',target:'InspectorNaming'})
 expect(head('send_to_worker','task="Verify "run" output", worker_id=w_1').target).toBe('InspectorNaming · Verify "run" output')
 expect(head('send_to_worker','worker_id=w_1, task=Check the queue').target).toBe('InspectorNaming · Check the queue')
 expect(head('send_to_worker','worker_id=w_1, mode=steer_after_tool, …')).toMatchObject({title:'Steer worker after tool',target:'InspectorNaming'})
 const task='Check\n  '+'🧪'.repeat(90)
 expect(head('send_to_worker',JSON.stringify({worker_id:'w_1',task,mode:'interrupt'})))
  .toMatchObject({title:'Interrupt worker',target:'InspectorNaming · Check '+'🧪'.repeat(73)+'…'})
})

test('delivery labels require a successful receipt for the addressed worker',()=>{
 const send=frames()
 const source={title:'tern-orchestration/send_to_worker',target:'worker_id=w_1, mode=steer'}
 const receipt={worker_id:'w_1',delivery:'steered',dispatch_id:'d_1'}
 for(const [index,value] of [
  {...receipt,ok:false},{...receipt,error:'Rejected'},{...receipt,worker_id:'w_2'},
  {delivery:'steered',description:'example'},{delivery:'steered'},{worker_id:'unrelated',delivery:'steered'},
 ].entries()){
  const [tool]=send(add('send'+index,'tool',source,'main',[{id:'result'+index,k:'json',p:{value}}]))
  expect(tool[4].p.meta).toEqual(['tern-orchestration'])
 }
 const [valid]=send(add('valid','tool',source,'main',[{id:'receipt',k:'json',p:{value:receipt}}]))
 expect(valid[4].p.meta).toEqual(['tern-orchestration','Steered'])
 expect(send(['set','valid',{target:'worker_id=w_2'}])[0][2]).toMatchObject({target:'w_2',meta:['tern-orchestration']})
 expect(send(['set','valid',{target:source.target}])[0][2].meta).toEqual(['tern-orchestration','Steered'])
 expect(send(['set','receipt',{value:{...receipt,ok:false}}])).toContainEqual(['set','valid',{meta:['tern-orchestration']}])
})

test('a late worker tool identity uses receipt text and structured results already on the node',()=>{
 const send=frames('acp',[{id:'w_1',agent:'codex',name:'InspectorNaming',status:'running',task:'Check',elapsedMs:0,toolCount:0,filesModified:[],events:[]}])
 const value={worker_id:'w_1',delivery:'steered',dispatch_id:'d_1'}
 send(add('send','tool',{title:'call_mcp_tool'}),add('out','md',{text:''},'send'))
 send(['text','out','replace',JSON.stringify(value)])
 expect(send(['set','send',{target:'Arguments={2 keys}, ServerName="tern-orchestration", ToolName="send_to_worker"'}])[0][2])
  .toMatchObject({title:'Send to worker',target:'InspectorNaming',meta:['tern-orchestration','Steered']})
 send(add('read','tool',{title:'Tool'},'main',[{id:'json',k:'json',p:{value:{worker_id:'w_1',view:'tools',offset:4}}}]))
 expect(send(['set','read',{title:'tern-orchestration/read_worker'}])[0][2])
  .toMatchObject({title:'Read worker',target:'InspectorNaming · tools · offset 4'})
})

test('legacy Antigravity wrappers require matching server and tool fields and never invent commands',()=>{
 const title='call_mcp_tool'
 const args={worker_id:'w_1',task:'Check the queue'}
 const wrapper='ServerName="tern-orchestration", ToolName="send_to_worker"'
 for(const target of [wrapper+', Arguments='+JSON.stringify(args),JSON.stringify({ServerName:'tern-orchestration',ToolName:'send_to_worker',Arguments:args})]){
  expect(normalizeToolProps({title,target,targetKind:'command'},undefined,'acp',resolveWorker))
   .toEqual({name:'mcp',title:'Send to worker',target:'InspectorNaming · Check the queue',targetKind:'text',meta:['tern-orchestration']})
 }
 for(const target of [wrapper.replace('tern-orchestration','other'),wrapper.replace('send_to_worker','delegate_task'),wrapper.replace('send_to_worker','render_widget'),'ToolName="send_to_worker"']){
  expect(normalizeToolProps({title,target})).toEqual({title,target})
 }
 expect(normalizeToolHead('other-server/send_to_worker','worker_id=w_1, mode=steer').target).toBe('w_1 · mode=steer')
 expect(normalizeToolHead('tern-orchestration/send_to_worker','worker_id=w_1','command')).toEqual({
  name:'mcp',title:'Send to worker',meta:['tern-orchestration'],target:'w_1',targetKind:'text',
 })
})

test('shell wrappers are removed only for a recognized executable and command switch',()=>{
 for(const [raw,script] of [
  ['"C:\\Tools With Spaces\\pwsh.exe" -NoLogo -NoProfile -Command "git diff --stat"','git diff --stat'],
  ['C:\\Tools With Spaces\\pwsh.exe -NoLogo -NoProfile -Command git status','git status'],
  ["powershell.exe -NonInteractive -Command 'Get-Content file.ts'",'Get-Content file.ts'],
  ['pwsh -c echo "a  b"','echo "a  b"'],
  ['pwsh.exe -NoProfile -ExecutionPolicy Bypass -COMMAND "Get-Location"','Get-Location'],
  ['C:\\Tools\\cmd.exe /C npm test','npm test'],
  ['cmd /d /s /c "echo done"','echo done'],
  ["/bin/bash -lc 'rg \"one two\" src'",'rg "one two" src'],
  ['/bin/zsh -lc "ls src"','ls src'],
  ["sh -c 'echo a\necho b'",'echo a\necho b'],
 ]){
  expect(unwrapShellCommand(raw)).toBe(script)
  expect(normalizeToolProps({title:'Bash',target:raw,targetKind:'command'}))
   .toMatchObject({command:raw,target:script,targetKind:'command',access:'execute'})
 }
 for(const raw of ['  echo "pwsh -c ls"  ','notpwsh.exe -Command "ls"','powershell -File build.ps1','pwsh -EncodedCommand ABC','cmd /k dir','bash -l file.sh','sh -c','env sh -c "ls"']){
  expect(unwrapShellCommand(raw)).toBe(raw)
 }
})

test('command headings summarize only the actual command and keep fallback shell names',()=>{
 for(const [title,commands] of Object.entries({
  'Git diff':['git diff -- src'],'Git status':['git status -sb'],'Git log':['git log -1'],
  'Run tests':['bun test','npm.cmd test','cargo test --lib','pytest -x'],
  Typecheck:['tsc','bunx tsc --noEmit'],Search:['rg foo','Select-String foo'],
  Read:['Get-Content a.ts','cat a.ts'],List:['Get-ChildItem','ls -la'],
  PowerShell:['pwsh -c Write-Host hello'],Bash:['bash -lc "echo git status"','git statusReport','list'],
 })){
  for(const command of commands){
   expect(summarizeShellCommand(command)).toBe(title)
   expect(normalizeToolProps({title:'Bash',command,targetKind:'text'}))
    .toMatchObject({title,target:unwrapShellCommand(command),command,targetKind:'command',access:'execute'})
  }
 }
})

test('a launcher before PowerShell remains part of the displayed command',()=>{
 for(const command of ['env pwsh.exe -Command "ls"','time pwsh.exe -Command "ls"','C:\\Tools\\env.exe .\\pwsh.exe -Command "ls"','C:\\Tools\\time.exe tools\\pwsh.exe -Command "ls"']){
  expect(unwrapShellCommand(command)).toBe(command)
  expect(normalizeToolProps({title:'Bash',command})).toMatchObject({title:'Bash',target:command,command})
 }
})

test('ACP shows unwrapped commands without replacing provider intent or the exact copy value',()=>{
 const send=frames()
 const command='  "C:\\Tools\\pwsh.exe" -NoProfile -Command "git  diff --stat"  '
 const [tool]=send(add('s','tool',{title:'Bash',command,targetKind:'text'}))
 expect(tool[4].p).toMatchObject({title:'Git diff',target:'git  diff --stat',targetKind:'command',command})
 expect(send(['set','s',{command:'pwsh -c "bun test"'}])[0][2])
  .toMatchObject({title:'Run tests',target:'bun test',command:'pwsh -c "bun test"'})
 expect(normalizeToolProps({title:'Bash',command,intent:'Check changes',target:'Check changes',targetKind:'text'}))
  .toMatchObject({title:'Bash',command,intent:'Check changes',target:'Check changes',targetKind:'text'})
 expect(normalizeToolProps({title:'Bash',intent:'Check changes',target:command,targetKind:'command'}))
  .toMatchObject({title:'Bash',command,intent:'Check changes',target:'git  diff --stat'})
 expect(normalizeToolProps({title:command})).toMatchObject({title:'Git diff',command,target:'git  diff --stat'})
 expect(normalizeToolProps({title:'Tool',target:command})).toMatchObject({title:'Git diff',command,target:'git  diff --stat',access:'execute'})
})

test('display path cleanup leaves raw Windows roots, commands, patterns and spans untouched',()=>{
 const path=String.raw`~/AppData\Local\Temp\foo.md:2-8`
 const clean='~/AppData/Local/Temp/foo.md:2-8'
 expect(normalizeToolHead('Read file '+path)).toMatchObject({title:'Read',target:clean,targetKind:'path'})
 expect(normalizeToolHead('Inspect',path)).toMatchObject({target:clean,targetKind:'path'})
 expect(normalizeToolHead('Edit','src\\file.ts','path').target).toBe('src/file.ts')
 for(const raw of [String.raw`D:\repo\file.ts`,String.raw`\\share\repo\file.ts`])expect(normalizeToolHead('Read',raw,'path').target).toBe(raw)
 for(const kind of ['command','pattern','query'])expect(normalizeToolHead('Scan',path,kind).target).toBe(path)
 expect(normalizeToolHead('Grep',path).targetKind).toBe('pattern')
 const target=[{t:path,tone:'accent'}]
 expect(normalizeToolProps({title:'Read sample.md',target}).target).toBe(target)
})

test('shell commands retain exact whitespace, explicit intent, timing and child overrides',()=>{
 const command=String.raw`  echo "a   b" && type .\file.ts  `
 const original={title:'Bash',target:command,targetKind:'command',intent:'Inspect output',at:17,took:98}
 expect(normalizeToolProps(original)).toEqual({...original,command,access:'execute',name:'bash'})
 expect(normalizeToolProps({name:'shell',intent:'Inspect output',target:command})).toMatchObject({command,targetKind:'command',access:'execute'})
 expect(normalizeToolProps({title:'Run project checks',command:'bun test'})).toMatchObject({intent:'Run project checks',command:'bun test',name:'bash'})
 expect(normalizeToolProps({...original,command:'actual',access:'read',name:'custom'})).toEqual({...original,command:'actual',access:'read',name:'custom'})
 expect(normalizeToolHead('Bash git status')).toMatchObject({title:'Bash',target:'git status',command:'git status',targetKind:'command'})
 expect(normalizeToolHead('PowerShell Get-Location')).toMatchObject({title:'PowerShell',command:'Get-Location',targetKind:'command',access:'execute'})
 expect(normalizeToolProps({title:'Bash',description:'Show the path',target:'pwd',targetKind:'text'})).toMatchObject({intent:'Show the path',command:'pwd'})
})

test('ACP keeps raw command and child intent on the wire, clearing derived props when a tool changes',()=>{
 const send=frames()
 const raw={title:'Verify output',name:'shell',command:'bun  test',intent:'Run checks',at:0,took:42,access:'read'}
 expect(send(add('s','tool',raw))[0][4].p).toEqual(raw)
 expect(send(['set','s',{intent:null}])).toEqual([['set','s',{intent:'Verify output'}]])
 expect(send(['set','s',{title:'Read',name:null,command:null,target:'src/file.ts'}])).toEqual([
  ['set','s',{title:'Read',name:'read',command:null,target:'src/file.ts',targetKind:'path',intent:null}],
 ])
})

test('ACP initial tree counts real diff rows once per nearest tool and preserves every child',()=>{
 const send=frames()
 const text=['diff --git a/a b/a','index 1..2','--- a/a','+++ b/a','@@ -1,2 +1,2 @@',' same','-old','+new','\\ No newline at end of file',
  '--- a/b','+++ b/b','@@ -1 +1 @@','--- code','+++ code'].join('\r\n')
 const hunks=[{oldStart:1,lines:[' same','+one','+','-two','\\ No newline at end of file']},{lines:['+++','---','', 'context']}]
 const children=[{id:'wrapper',k:'col',c:[diff('text',text),{id:'h',k:'diff',p:{hunks,text:'+ignored'}}]},
  {id:'inner',k:'tool',p:{title:'Write'},c:[diff('other','+first\n+second')]}]
 const outer={id:'outer',k:'tool',p:{title:'Edit',meta:['file.ts'],at:123,took:1000},c:children}
 const [root]=send(['add','main','acp',null,{id:'main',k:'col',c:[outer]}])
 const result=root[4].c[0]
 expect(result.p).toEqual({...outer.p,name:'edit',access:'write',meta:['file.ts','+5 −4']})
 expect(result.c[0]).toEqual(children[0])
 expect(result.c[1].p.meta).toEqual(['+2'])
})

test('ACP late diffs update a single derived stat through add, text, replace, move and deletion',()=>{
 const send=frames()
 const [first,second]=send(add('a','tool',{title:'Edit',meta:['cwd']}),add('b','tool',{title:'Patch'}))
 expect(first[4].p.meta).toEqual(['cwd'])
 expect(second[4].p.meta).toBeUndefined()
 const code=add('out','code',{text:'+not a diff'},'a')
 expect(send(code)).toEqual([code])
 const late=add('d','diff',{text:'-old'},'a')
 expect(send(late)).toEqual([late,['set','a',{meta:['cwd','−1']}]])
 const wrapper=add('group','col',{},'a',[diff('late','+one\n+two')])
 expect(send(wrapper)).toEqual([wrapper,['set','a',{meta:['cwd','+2 −1']}]])
 expect(send(['text','late','append','\n+three']).at(-1)).toEqual(['set','a',{meta:['cwd','+3 −1']}])
 expect(send(['set','d',{hunks:[{lines:['+new']}]}]).at(-1)).toEqual(['set','a',{meta:['cwd','+4']}])
 expect(send(['move','group','b',null])).toEqual([['move','group','b',null],['set','a',{meta:['cwd','+1']}],['set','b',{meta:['+3']}]])
 expect(send(['del','group'])).toEqual([['del','group'],['set','b',{meta:null}]])
 expect(send(['del','d'])).toEqual([['del','d'],['set','a',{meta:['cwd']}]])
 expect(send(add('d','diff',{hunks:[],text:'+ignored'},'a'))).toHaveLength(1)
 expect(send(['set','d',{hunks:null}]).at(-1)).toEqual(['set','a',{meta:['cwd','+1']}])
 expect(send(['del','a'])).toEqual([['del','a']])
 expect(send(add('a','tool',{title:'Read'}))[0][4].p).toEqual({title:'Read',name:'read',access:'read'})
})

test('existing child stats win over derived values even on partial sets and late adds',()=>{
 for(const stat of ['+8 −1','+8 -1','−4','-3','changed +10']){
  const send=frames()
  const meta=[stat,'fact']
  expect(send(add('a','tool',{title:'Edit',meta},'main',[diff('d','-x')]))[0][4].p.meta).toEqual(meta)
  const extra=add('extra','diff',{text:'+x'},'a')
  expect(send(extra)).toEqual([extra])
  expect(send(['set','a',{meta:['new']}])).toEqual([['set','a',{meta:['new','+1 −1']}]])
  expect(send(['set','a',{meta}])).toEqual([['set','a',{meta}]])
 }
})

test('partial ACP updates recompute inferred props from unmodified child values',()=>{
 const send=frames()
 const target='worker_id="w_1", view="summary"'
 const [mcp]=send(add('a','tool',{title:'Called read_worker from tern-orchestration',target,meta:['one']}))
 expect(mcp[4].p).toMatchObject({name:'mcp',title:'Read worker',target:'w_1 · summary',meta:['one','tern-orchestration']})
 expect(send(['set','a',{meta:['two']}])).toEqual([['set','a',{meta:['two','tern-orchestration']}]])
 expect(send(['set','a',{title:'Bash',target:'bun test'}])).toEqual([['set','a',{title:'Run tests',target:'bun test',name:'bash',access:'execute',targetKind:'command',command:'bun test',meta:['two']}]])
 expect(send(['set','a',{access:'read',command:'bun test --watch',intent:'Check changes'}])[0][2]).toEqual({title:'Bash',access:'read',command:'bun test --watch',intent:'Check changes'})
 expect(send(['set','a',{target:'Display'}])).toEqual([['set','a',{target:'Display'}]])
 expect(send(['set','a',{took:500,status:'done'}])).toEqual([['set','a',{took:500,status:'done'}]])
})

function workerTools(events:Partial<ToolEvent>[],surface:'acp'|'omp'='acp'){
 const view:WorkerView={
  worker:{id:'w',name:'Worker',agent:'codex',task:'Task',mode:'read-only',windowKey:'win',pane:'pane',status:'done',createdAt:1,updatedAt:800,dismissed:false,toolCount:events.length,cwd:'.',filesModified:[]},
  dispatches:[{id:'d',workerId:'w',task:'Task',createdAt:1,status:'done',reported:false}],
  transcript:[],
  tools:events.map((event,id)=>({id,workerId:'w',dispatchId:'d',state:'ok',label:'Tool',t0:10,t1:710,...event})),
 }
 return workerChatBlocks(view,false,surface).filter(node=>node.k==='tool')
}
test('worker chat uses the same heads, raw targets, timestamps and diff stats as main ACP',()=>{
 const target=String.raw`~/src\test.ts`
 const [edit,run,mcp,grep]=workerTools([
  {label:'Edit '+target,cwd:'repo',diffs:[{path:target,oldText:'same\nbefore',newText:'same\nafter\nextra'},{path:'b',oldText:'obsolete'}]},
  {label:'Check the build',target:'bun test',kind:'execute',exitCode:0},
  {label:'mcp__tern-orchestration__read_worker',target:'worker_id="w_2", view="tools"',kind:'other'},
  {label:'Grep',target:'\\w+'},
 ])
 expect(edit.p).toMatchObject({title:'Edit',name:'edit',access:'write',target:'~/src/test.ts',targetKind:'path',meta:['repo','+2 −2'],at:10,took:700})
 expect(edit.c?.map(node=>node.p?.path)).toEqual([target,'b'])
 expect(run.p).toMatchObject({intent:'Check the build',name:'bash',access:'execute',command:'bun test',targetKind:'command',exit:0,at:10,took:700})
 expect(mcp.p).toMatchObject({title:'Read worker',name:'mcp',target:'w_2 · tools',meta:['tern-orchestration']})
 expect(grep.p).toMatchObject({name:'grep',target:'\\w+',targetKind:'pattern',access:'read'})
})

test('worker chat separates raw shell labels, command targets and tool summaries',()=>{
 const command='powershell -Command "git status"'
 for(const label of [command,'git status','exec_command','Shell','Run command','Bash '+command]){
  const [node]=workerTools([{label,target:command,kind:'execute',output:'ok'}])
  expect(node.p).toMatchObject({title:'Git status',name:'bash',target:'git status',command,targetKind:'command'})
  expect(node.p?.intent).toBeUndefined()
  expect(node.c?.[0].k).toBe('ansi')
 }
 const [titleOnly,summary]=workerTools([{label:command,kind:'execute'},{label:'Inspect changes',target:command,kind:'execute'}])
 expect(titleOnly.p).toMatchObject({title:'Git status',target:'git status',command})
 expect(summary.p).toMatchObject({title:'Inspect changes',intent:'Inspect changes',target:'git status',command})
})

test('summary-only labels have no copy command or tape command',()=>{
 for(const label of ['Run tests','Run project checks','Execute tests','CI/CD','CI/CD checks','qa/release','Build\\Deploy','Run pytest for modified files','Run git diff for review',
  'PowerShell checks','Ran pytest for modified files','Bash checks','Shell diagnostics','Terminal setup','Ran git status for review']){
  expect(normalizeToolHead(label)).toMatchObject({title:label})
  expect(normalizeToolHead(label).command).toBeUndefined()
  expect(normalizeToolProps({name:'bash',title:label}).command).toBeUndefined()
  expect(normalizeToolProps({title:label,targetKind:'command'}).command).toBeUndefined()
  for(const kind of [undefined,'execute']){
   const [node]=workerTools([{label,kind}])
   expect(node.p?.title).toBe(label)
   expect(node.p?.command).toBeUndefined()
   expect(node.p?.target).toBeUndefined()
   const row=formatWorkerToolRow({workerId:'w',dispatchId:'d',label,kind,state:'ok',t0:1})
   expect(row.activity).toBe(label)
   expect(row.command).toBeUndefined()
  }
 }
 expect(normalizeToolProps({title:'Run tests',command:'bun test'})).toMatchObject({title:'Run tests',command:'bun test'})
 const title='Run pytest for modified files'
 expect(normalizeToolProps({title,command:'pytest tests'})).toMatchObject({title,intent:title,command:'pytest tests'})
})

test('ACP summary changes clear derived commands and preserve supplied command inputs',()=>{
 const send=frames()
 const [tool]=send(add('s','tool',{title:'Bash git status'}))
 expect(tool[4].p.command).toBe('git status')
 expect(send(['set','s',{title:'PowerShell checks'}])[0][2])
  .toMatchObject({title:'PowerShell checks',target:null,targetKind:null,command:null})
 const target='pytest tests/test_file.py'
 const title='Ran pytest for modified files'
 expect(send(['set','s',{title,target}])[0][2]).toMatchObject({title,target,targetKind:'command',command:target})
 expect(send(['set','s',{target:null}])[0][2]).toMatchObject({target:null,targetKind:null,command:null})
 const command='pwsh -c "Get-Location"'
 expect(normalizeToolProps({title:'PowerShell checks',command}).command).toBe(command)
})

test('worker summaries need a supplied target even when they match an inline ACP command',()=>{
 for(const kind of ['execute',undefined]){
  const label='Ran pytest'
  const [summary,actual]=workerTools([{label,kind},{label,kind,target:'pytest'}])
  expect(summary.p?.title).toBe(label)
  expect(summary.p?.command).toBeUndefined()
  expect(summary.p?.target).toBeUndefined()
  expect(actual.p).toMatchObject({target:'pytest',targetKind:'command',command:'pytest'})
 }
})

test('shell summaries keep supplied commands and do not turn their verbs into paths',()=>{
 const label='List sources',target='ls src'
 const expected={title:label,intent:label,command:target,target,targetKind:'command',access:'execute'}
 for(const kind of ['execute',undefined]){
  const [node]=workerTools([{label,target,kind,output:'a.ts'}])
  expect(node.p).toMatchObject(expected)
  expect(node.c?.[0].k).toBe('ansi')
 }
 expect(normalizeToolHead(label,target)).toMatchObject(expected)
 expect(normalizeToolHead(label,target,'path').command).toBeUndefined()
 const [summary]=workerTools([{label,kind:'execute'}])
 expect(summary.p?.title).toBe(label)
 expect(summary.p?.command).toBeUndefined()
})

test('PowerShell display handles long multiline bodies and clipped closing quotes without changing the copy value',()=>{
 const prefix='"pwsh.exe" -NoProfile -Command "'
 const body="Write-Output 'two  spaces'\r\n  Write-Output '"+'pattern'.repeat(2400)+"'\nGet-ChildItem"
 const full=prefix+body+'"'
 for(const [command,script] of [
  [full,body],
  [full.slice(0,4096),full.slice(prefix.length,4096)],
  [full.slice(0,16384),full.slice(prefix.length,16384)],
  [prefix+'git diff --stat\nWrite-Output "done""','git diff --stat\nWrite-Output "done"'],
 ]){
  expect(unwrapShellCommand(command)).toBe(script)
  const [worker]=workerTools([{label:'Shell',target:command,kind:'execute'}])
  for(const props of [worker.p,normalizeToolProps({title:'Bash',command})]){
   expect(props?.target).toBe(script)
   expect(props?.command).toBe(command)
   expect(props?.targetKind).toBe('command')
  }
 }
})

test('a literal ls command without a kind differs from a list tool with a path',()=>{
 const [shell,list,summary]=workerTools([{label:'ls src',output:'a.ts'},{label:'List files src'},{label:'ls src',kind:'execute'}])
 const expected={title:'List',target:'ls src',targetKind:'command',command:'ls src',access:'execute'}
 expect(shell.p).toMatchObject(expected)
 expect(shell.c?.[0].k).toBe('ansi')
 expect(normalizeToolHead('ls src')).toMatchObject(expected)
 expect(list.p).toMatchObject({title:'List',target:'src',targetKind:'path',access:'read'})
 expect(list.p?.command).toBeUndefined()
 expect(summary.p?.command).toBeUndefined()
})

test('slash labels only get a copy command when the executable is supplied',()=>{
 for(const label of ['CI/CD','CI/CD checks']){
  const [summary,actual]=workerTools([{label,kind:'execute'},{label,kind:'execute',target:'bun test'}])
  expect(summary.p?.command).toBeUndefined()
  expect(actual.p).toMatchObject({title:label,intent:label,command:'bun test',targetKind:'command'})
 }
 for(const label of ['bin/test','foo/bar','scripts/build']){
  expect(mcpCall(label)).toBeUndefined()
  const [summary]=workerTools([{label,kind:'execute',output:'ok'}])
  expect(summary.p?.command).toBeUndefined()
  expect(summary.p?.target).toBeUndefined()
  expect(summary.c?.[0].k).toBe('ansi')
  for(const target of [label,label+' --check']){
   const [node]=workerTools([{label,kind:'execute',target,output:'ok'}])
   expect(node.p).toMatchObject({name:'bash',command:target,targetKind:'command',access:'execute'})
   expect(node.p?.intent).toBeUndefined()
   expect(node.c?.[0].k).toBe('ansi')
  }
 }
 const title='my-tools/run'
 expect(normalizeToolProps({title,command:title})).toMatchObject({name:'bash',command:title,access:'execute'})
 expect(normalizeToolProps({title,targetKind:'command'}).command).toBeUndefined()
 expect(normalizeToolHead(title,title,'command')).toMatchObject({name:'bash',command:title,access:'execute'})
 for(const target of [title,title+' --check','pwsh -c "git status"']){
  const [node]=workerTools([{label:title,kind:'execute',target,output:'ok'}])
  expect(node.p).toMatchObject({name:'bash',command:target,access:'execute'})
  expect(node.c?.[0].k).toBe('ansi')
 }
 expect(normalizeToolProps({name:'mcp',title:'catalog/lookup'})).toMatchObject({name:'mcp',title:'lookup',meta:['catalog']})
})

test('MCP workers with execute kind display code instead of a terminal while running and settled',()=>{
 for(const label of ['tern-orchestration/report_done','tern-orchestration: report_done','mcp__tern-orchestration__report_done','Called report_done from tern-orchestration']){
  for(const state of ['run','ok','err'] as const){
   const target=state==='ok'?'dispatch_id="d1"':undefined
   const [node]=workerTools([{label,kind:'execute',state,target,output:'{"ok":true}'}])
   expect(node.p).toMatchObject({title:'Report done',name:'mcp',meta:['tern-orchestration']})
   expect(node.p?.command).toBeUndefined()
   expect(node.c).toMatchObject([{k:'code',p:{text:'{"ok":true}'}}])
  }
 }
})

test('native omp tool adds, updates and nested diffs retain their original props',()=>{
 const send=frames('s:9')
 const target=String.raw`~/src\test.ts`
 const ops=[add('t','tool',{title:'Edit',target,targetKind:'path'},'main',[diff('d','+one')]),
  add('m','tool',{title:'Called read_worker from tern-orchestration',target:'worker_id="w_2"'}),
  ['set','t',{title:'Bash bun test'}],add('late','diff',{hunks:[{lines:['-one']}]},'t')]
 expect(send(...ops)).toEqual(ops)
})

test('omp worker edits and writes carry recorded changes and timing without ACP badges',()=>{
 const target=String.raw`~/src\test.ts`
 const [edit,write]=workerTools([
  {label:'Edit',kind:'edit',target,cwd:'repo',diffs:[{path:target,oldText:'before',newText:'after\nextra'},{path:'b',oldText:'obsolete'}]},
  {label:'Write file new.ts',t0:25,t1:50,diffs:[{path:'new.ts',newText:'added'}]},
 ],'omp')
 expect(edit.p).toMatchObject({title:'Edit',name:'edit',target:'~/src/test.ts',targetKind:'path',access:'write',meta:['repo','+2 −2'],at:10,took:700})
 expect(edit.c?.map(node=>node.p?.path)).toEqual([target,'b'])
 expect(edit.p?.badges).toBeUndefined()
 expect(write.p).toMatchObject({name:'write',target:'new.ts',access:'write',meta:['+1'],at:25,took:25})
})
