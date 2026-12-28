import {expect,test} from 'bun:test'
import {mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {validateWidgetInput,validateWorkerWidgetInput} from '../src/artifacts'
import type {WorkerRecord} from '../src/types'

const root=resolve('/workspace/worker-a')
const sibling=resolve('/workspace/worker-b')
const worker={id:'w1',cwd:root,worktreePath:root} as WorkerRecord
const escapeFile=resolve(root,'..','secret.png')
const widgetId='a_0123456789abcdef'
const obj=(value:unknown)=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{}
const arr=(value:unknown)=>Array.isArray(value)?value:[]

test('media paths, revisions and nested escapes stay inside the worker root',()=>{
 const own=validateWorkerWidgetInput({kind:'media',title:'M',spec:{path:'assets/chart.png',rev:'HEAD~1'}},worker)
 expect(own.spec).toEqual({path:join(root,'assets','chart.png'),rev:'HEAD~1'})
 const absolute=join(root,'assets','chart.png')
 expect(validateWorkerWidgetInput({kind:'media',title:'M',spec:{path:absolute}},worker).spec).toEqual({path:absolute})
 const worktree={...worker,cwd:sibling,worktreePath:root} as WorkerRecord
 expect(validateWorkerWidgetInput({kind:'media',title:'M',spec:{path:'assets/a.png'}},worktree).spec).toEqual({path:join(root,'assets','a.png')})
 for(const path of [escapeFile,join(sibling,'secret.png'),resolve('/etc/passwd'),'../secret.png','~/.ssh/id_rsa','file:///etc/passwd','//server/share/x','https://example.com/a.png']){
  expect(()=>validateWorkerWidgetInput({kind:'media',title:'M',spec:{path}},worker)).toThrow()
 }
 for(const rev of ['HEAD:../../secret','--upload-pack=x','main..other','HEAD\n','HEAD\\main']){
  expect(()=>validateWorkerWidgetInput({kind:'media',title:'M',spec:{path:'assets/a.png',rev}},worker)).toThrow()
 }
 const nestedViews=[
  {k:'col',c:[{k:'card',p:{},c:[{k:'media',p:{path:escapeFile}}]}]},
  {k:'col',c:[{k:'carousel',p:{},c:[{k:'media',p:{path:escapeFile}}]}]},
  {k:'col',c:[{k:'media',p:{path:join(sibling,'secret.png')}}]},
 ]
 for(const spec of nestedViews)expect(()=>validateWorkerWidgetInput({kind:'view',title:'V',spec},worker)).toThrow()
 expect(()=>validateWorkerWidgetInput({kind:'carousel',title:'C',spec:{slides:[{k:'media',p:{path:escapeFile}}]}},worker)).toThrow()
 const nested=validateWorkerWidgetInput({kind:'view',title:'V',spec:{k:'col',c:[{k:'media',p:{path:'assets/a.png'}}]}},worker)
 expect(obj(arr(obj(nested.spec).c)[0]).p).toEqual({path:join(root,'assets','a.png')})
 const hover=validateWorkerWidgetInput({kind:'view',title:'V',spec:{k:'text',p:{text:'Hi',hovercard:{k:'media',p:{path:escapeFile}}}}},worker)
 expect(obj(hover.spec).p).toEqual({text:'Hi'})
})

test('media symlinks escaping the worker root are rejected',()=>{
 const dir=mkdtempSync(join(tmpdir(),'tern-worker-sec-'))
 let outside:string|undefined
 try{
  outside=mkdtempSync(join(tmpdir(),'tern-worker-out-'))
  const workspace=join(dir,'worker'),secret=join(outside,'secret.png')
  mkdirSync(workspace)
  writeFileSync(secret,'secret')
  try{symlinkSync(secret,join(workspace,'link.png'),'file')}catch{return}
  const w={id:'w',cwd:workspace,worktreePath:workspace} as WorkerRecord
  expect(()=>validateWorkerWidgetInput({kind:'media',title:'M',spec:{path:'link.png'}},w)).toThrow()
  expect(validateWorkerWidgetInput({kind:'media',title:'M',spec:{path:'own.png'}},w).spec).toEqual({path:join(realpathSync(workspace),'own.png')})
 }finally{
  rmSync(dir,{recursive:true,force:true})
  if(outside)rmSync(outside,{recursive:true,force:true})
 }
})

test('markdown cwd and run are constrained and callbacks stay intact',()=>{
 const md=(cwd?:string,extra:Record<string,unknown>={})=>validateWorkerWidgetInput({kind:'view',title:'V',spec:{k:'col',c:[{k:'md',p:{text:'![a](assets/chart.png)',...(cwd!==undefined?{cwd}:{}),run:true,links:['tern-tern-orchestration'],...extra}}]}},worker)
 const node=obj(arr(obj(md().spec).c)[0])
 expect(node.p).toMatchObject({cwd:root,run:false})
 expect(obj(node.p).links).toEqual(['tern-tern-orchestration'])
 expect(obj(arr(obj(md('src').spec).c)[0]).p).toMatchObject({cwd:join(root,'src'),run:false})
 for(const cwd of ['../other',escapeFile,resolve('/etc')])expect(()=>md(cwd)).toThrow()
 const marks=validateWorkerWidgetInput({kind:'view',title:'V',spec:{k:'md',p:{cwd:'src',marks:[{t:'route',href:'tern-tern-orchestration:workers/abc/row/stop'},{t:'own',href:'assets/chart.png'}]}}},worker)
 expect(obj(marks.spec).p).toMatchObject({cwd:join(root,'src'),run:false,marks:[{t:'route'},{t:'own',href:join(root,'src','assets','chart.png')}]})
})

test('operational props are stripped while widget callbacks are preserved',()=>{
 const actions={click:'orch.worker_send=w1',dblclick:'approve',menu:['tray.stop=w1','retry',{id:'widget.open='+widgetId,label:'Open'},{id:'approve',label:'OK'}]}
 const spec={k:'col',c:[
  {k:'button',p:{text:'Stop',actions,drag:'tray.stop=w1',drop:'orch.exit_worker',composerPart:'composer',chatPart:'reply'}},
  {k:'card',p:{actions:{click:'agents.open',outside:'approve'},hovercard:{k:'text',p:{text:'nested'}}},c:[{k:'text',p:{text:'Hi'}}]},
 ]}
 const out=validateWorkerWidgetInput({kind:'view',title:'V',spec},worker)
 const button=obj(obj(arr(obj(out.spec).c)[0]).p)
 expect(button.actions).toEqual(actions)
 expect(button.drag).toBe('tray.stop=w1')
 expect(button.drop).toBe('orch.exit_worker')
 expect(button.composerPart).toBeUndefined()
 expect(button.chatPart).toBeUndefined()
 expect(obj(arr(obj(out.spec).c)[1]).p).toEqual({actions:{click:'agents.open',outside:'approve'}})
 const tableSpec={cols:[{id:'name',head:'Name'}],rows:[
  {id:'stop',menu:['tray.stop=w1','retry'],cells:{name:{button:{text:'Stop',act:'orch.worker_send=w1'}}}},
  {id:'ok',cells:{name:{button:{text:'OK',act:'approve'}}}},
 ],bar:[{act:'orch.exit_worker',text:'X'},{act:'approve',text:'OK'}]}
 const table=validateWorkerWidgetInput({kind:'table',title:'T',spec:tableSpec},worker)
 expect(table.spec).toEqual(tableSpec)
})

test('arbitrary nested k data in chart and table is not treated as a view node',()=>{
 const chartSpec={kind:'bars',series:[{label:'A',value:1,k:'media',path:escapeFile}],actions:{click:'approve'}}
 expect(validateWorkerWidgetInput({kind:'chart',title:'C',spec:chartSpec},worker).spec).toEqual(chartSpec)
 const tableSpec={cols:['A'],rows:[[{k:'media',p:{path:escapeFile}}]],extra:{k:'media',p:{path:escapeFile}}}
 expect(validateWorkerWidgetInput({kind:'table',title:'T',spec:tableSpec},worker).spec).toEqual(tableSpec)
})

test('forged routes and file links are stripped without changing worker-owned links',()=>{
 const internal='tern-tern-orchestration:workers/abc/row/stop'
 const out=validateWorkerWidgetInput({kind:'view',title:'V',spec:{k:'col',c:[
  {k:'text',p:{spans:[
   {t:'route',href:internal},
   {t:'secret',href:escapeFile},
   {t:'own',href:'assets/chart.png'},
   {t:'web',href:'https://example.com'},
   {t:'fleet',href:'agent://sibling'},
  ],cite:[{title:'src',href:internal},{title:'ok',href:'https://example.com'}]}},
  {k:'md',p:{text:'# Plan',href:internal,url:'file:///etc/passwd',src:escapeFile}},
 ]}},worker)
 const p0=obj(arr(obj(out.spec).c)[0]).p
 expect(obj(p0).spans).toEqual([
  {t:'route'},
  {t:'secret'},
  {t:'own',href:join(root,'assets','chart.png')},
  {t:'web',href:'https://example.com'},
  {t:'fleet'},
 ])
 expect(obj(p0).cite).toEqual([{title:'src'},{title:'ok',href:'https://example.com'}])
 expect(obj(arr(obj(out.spec).c)[1]).p).toEqual({text:'# Plan',cwd:root,run:false})
 const doc=validateWorkerWidgetInput({kind:'doc',title:'D',spec:{text:'# Plan',href:internal,edit:true,comment:true}},worker)
 expect(doc.spec).toEqual({text:'# Plan',edit:true,comment:true})
 const chart=validateWorkerWidgetInput({kind:'chart',title:'C',spec:{kind:'bars',series:[{label:'A',value:1}],href:internal,actions:{click:'approve'}}},worker)
 expect(chart.spec).toEqual({kind:'bars',series:[{label:'A',value:1}],actions:{click:'approve'}})
 const coordView=validateWidgetInput({kind:'view',title:'V',spec:{k:'button',p:{text:'Stop',actions:{click:'orch.worker_send=w1'},href:internal}}})
 expect(coordView.spec).toEqual({k:'button',p:{text:'Stop',actions:{click:'orch.worker_send=w1'},href:internal}})
})
