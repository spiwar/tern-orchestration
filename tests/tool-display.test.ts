import {expect,test} from 'bun:test'
import {normalizeToolHead,normalizeToolProps} from '../src/tool-display'
import {apc,TspProxy,workerChatBlocks} from '../src/tsp-proxy'
import type {ToolEvent,WorkerView} from '../src/types'

function frames(sf='acp'){
 const proxy=new TspProxy({workers:()=>[],action(){}},()=>{})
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
 for(const title of ['Called read_worker from tern-orchestration','tern-orchestration: read_worker','mcp__tern-orchestration__read_worker']){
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
 expect(send(['set','a',{title:'Bash',target:'bun test'}])).toEqual([['set','a',{title:'Bash',target:'bun test',name:'bash',access:'execute',targetKind:'command',command:'bun test',meta:['two']}]])
 expect(send(['set','a',{access:'read',command:'bun test --watch',intent:'Check changes'}])[0][2]).toEqual({access:'read',command:'bun test --watch',intent:'Check changes'})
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
