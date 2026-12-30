import {expect,test} from 'bun:test'
import {fleetJobs} from '../src/fleet-chrome'
import {fleetMentions} from '../src/fleet-mentions'
import type {BackgroundJob} from '../src/background-jobs'
import type {TrayWorkerSnapshot} from '../src/types'

const worker=(id:string,name:string,patch:Partial<TrayWorkerSnapshot>={}):TrayWorkerSnapshot=>({
 id,name,agent:'codex',status:'running',elapsedMs:0,toolCount:0,task:'task',filesModified:[],events:[],...patch,
})

const job=(patch:Partial<BackgroundJob>={}):BackgroundJob=>({
 id:'bg_1',sessionId:'s_1',kind:'terminal',label:'Tests',command:'bun test',cwd:process.cwd(),
 startedAt:100,output:'',status:'running',cancellable:false,...patch,
})

test('resolves explicit worker ids and unique worker names into display marks',()=>{
 const workers=[worker('w_1','Build',{status:'running'}),worker('w_2','Review',{status:'done'})]
 expect(fleetMentions('agent://w_1, agent://Review and agent://w_2 again.',workers,[])).toEqual({
  text:'Build, Review and Review again.',
  marks:[
   {t:'Build',href:'agent://w_1',status:'running'},
   {t:'Review',href:'agent://w_2',status:'done'},
  ],
 })
 expect(fleetMentions('See (agent://w_1).',workers,[])).toEqual({
  text:'See (Build).',
  marks:[{t:'Build',href:'agent://w_1',status:'running'}],
 })
})

test('does not turn bare worker or job names into chips',()=>{
 const workerWithJob=worker('w_1','Build',{jobs:[job({id:'bg_1',label:'Tests'})]})
 expect(fleetMentions('Build is running.',[workerWithJob],[])).toBeUndefined()
 expect(fleetMentions('Build and Tests are mentioned by name.',[workerWithJob],[job({id:'fg',label:'Deploy'})])).toBeUndefined()
 expect(fleetMentions('',[workerWithJob],[])).toBeUndefined()
})

test('returns undefined when explicit URIs do not resolve',()=>{
 const workers=[worker('w_1','Build')]
 expect(fleetMentions('agent://ghost and proc://missing',workers,[])).toBeUndefined()
 expect(fleetMentions('agent://w_1',[],[])).toBeUndefined()
})

test('leaves ambiguous names and duplicate ids unresolved',()=>{
 const workers=[worker('w_1','Build',{status:'running'}),worker('w_2','Build',{status:'done'})]
 expect(fleetMentions('agent://Build',workers,[])).toBeUndefined()
 expect(fleetMentions('agent://w_1',workers,[])).toEqual({
  text:'Build',
  marks:[{t:'Build',href:'agent://w_1',status:'running'}],
 })
 expect(fleetMentions('Build and agent://w_1',workers,[])).toEqual({
  text:'Build and @Build',
  marks:[{t:'@Build',href:'agent://w_1',status:'running'}],
 })
 expect(fleetMentions('agent://w_1',[worker('w_1','Build'),worker('w_1','Other')],[])).toBeUndefined()
})

test('keeps literal inline names separate from list and table chips',()=>{
 const workers=[worker('w_1','Build'),worker('w_2','Review',{status:'done'})]
 expect(fleetMentions('- agent://w_1 (`Build`, `high`, scan)\n\n| `agent://w_2` (`Review`) |',workers,[])).toEqual({
  text:'- @Build (`Build`, `high`, scan)\n\n| @Review (`Review`) |',
  marks:[
   {t:'@Build',href:'agent://w_1',status:'running'},
   {t:'@Review',href:'agent://w_2',status:'done'},
  ],
 })
})

test('distinguishes shared short ids and avoids literal tagged names',()=>{
 const workers=[worker('w_1234aaaa','Build'),worker('w_5678aaaa','Build',{status:'done'})]
 expect(fleetMentions('agent://w_1234aaaa and agent://w_5678aaaa',workers,[])).toEqual({
  text:'@Build (4aaaa) and @Build (8aaaa)',
  marks:[
   {t:'@Build (4aaaa)',href:'agent://w_1234aaaa',status:'running'},
   {t:'@Build (8aaaa)',href:'agent://w_5678aaaa',status:'done'},
  ],
 })
 expect(fleetMentions('`@Build` and agent://w_1234aaaa',workers,[])).toEqual({
  text:'`@Build` and @Build (aaaa)',
  marks:[{t:'@Build (aaaa)',href:'agent://w_1234aaaa',status:'running'}],
 })
})

test('distinguishes same-named workers and labels with substring collisions',()=>{
 const sameName=[worker('w_1','Build',{status:'running'}),worker('w_2','Build',{status:'done'})]
 expect(fleetMentions('agent://w_1 and agent://w_2',sameName,[])).toEqual({
  text:'@Build (1) and @Build (2)',
  marks:[
   {t:'@Build (1)',href:'agent://w_1',status:'running'},
   {t:'@Build (2)',href:'agent://w_2',status:'done'},
  ],
 })
 const substring=[worker('w_1','Build'),worker('w_2','PreBuild')]
 expect(fleetMentions('agent://w_1 and agent://w_2',substring,[])).toEqual({
  text:'@Build and PreBuild',
  marks:[
   {t:'@Build',href:'agent://w_1',status:'running'},
   {t:'PreBuild',href:'agent://w_2',status:'running'},
  ],
 })
 expect(fleetMentions('Buildable and agent://w_1.',[worker('w_1','Build')],[])).toEqual({
  text:'Buildable and @Build.',
  marks:[{t:'@Build',href:'agent://w_1',status:'running'}],
 })
 expect(fleetMentions('Buildable and [x](agent://w_1) and agent://w_1',[worker('w_1','Build')],[])).toEqual({
  text:'Buildable and [x](agent://w_1) and @Build',
  marks:[{t:'@Build',href:'agent://w_1',status:'running'}],
 })
})

test('keeps snake_case labels and rejects underscore emphasis',()=>{
 const workers=[worker('w_1','code_review',{status:'running'})]
 expect(fleetMentions('agent://w_1',workers,[])).toEqual({
  text:'code_review',
  marks:[{t:'code_review',href:'agent://w_1',status:'running'}],
 })
 expect(fleetMentions('code_review passed and agent://w_1',workers,[])).toEqual({
  text:'code_review passed and @code_review',
  marks:[{t:'@code_review',href:'agent://w_1',status:'running'}],
 })
 const workerWithJob=worker('w_2','Build',{jobs:[job({id:'bg_1',label:'run_tests_1',status:'done'})]})
 const fleet=fleetJobs([workerWithJob],[])
 const ref=fleet[0].ref
 expect(fleetMentions(`proc://${ref}`,[workerWithJob],fleet)).toEqual({
  text:'run_tests_1',
  marks:[{t:'run_tests_1',href:`job://${ref}`,status:'done'}],
 })
 for(const name of ['_Build','Build_','Build__Tests']){
  expect(fleetMentions('agent://w_1',[worker('w_1',name)],[])).toEqual({
   text:'agent://w_1',
   marks:[{t:'agent://w_1',href:'agent://w_1',status:'running'}],
  })
 }
})

test('ignores fenced code when checking label collisions',()=>{
 const workers=[worker('w_1','Build',{status:'running'})]
 expect(fleetMentions('```\nBuild\n```\nagent://w_1 and agent://w_1',workers,[])).toEqual({
  text:'```\nBuild\n```\nBuild and Build',
  marks:[{t:'Build',href:'agent://w_1',status:'running'}],
 })
 expect(fleetMentions('agent://w_1\n~~~\nBuild\n~~~',workers,[])).toEqual({
  text:'Build\n~~~\nBuild\n~~~',
  marks:[{t:'Build',href:'agent://w_1',status:'running'}],
 })
 expect(fleetMentions('`Build` and agent://w_1',workers,[])).toEqual({
  text:'`Build` and @Build',
  marks:[{t:'@Build',href:'agent://w_1',status:'running'}],
 })
})

test('never emits unsafe Markdown from user-controlled labels',()=>{
 const workerWithJob=worker('w_1','**Build**',{status:'running',jobs:[job({id:'bg_1',label:'[click](https://evil.example)',status:'failed'})]})
 const fleet=fleetJobs([workerWithJob],[])
 const ref=fleet[0].ref
 expect(fleetMentions(`agent://w_1 and proc://${ref}`,[workerWithJob],fleet)).toEqual({
  text:`agent://w_1 and proc://${ref}`,
  marks:[
   {t:'agent://w_1',href:'agent://w_1',status:'running'},
   {t:`proc://${ref}`,href:`job://${ref}`,status:'failed'},
  ],
 })
})

test('permits exact inline-code URIs and skips other code spans and fences',()=>{
 const workers=[worker('w_1','Build',{status:'running'})]
 expect(fleetMentions('`agent://w_1`, ``agent://w_1`` and `see agent://w_1`',workers,[])).toEqual({
  text:'Build, Build and `see agent://w_1`',
  marks:[{t:'Build',href:'agent://w_1',status:'running'}],
 })
 expect(fleetMentions('```\nagent://w_1\n```\nagent://w_1',workers,[])).toEqual({
  text:'```\nagent://w_1\n```\nBuild',
  marks:[{t:'Build',href:'agent://w_1',status:'running'}],
 })
 expect(fleetMentions('~~~\n`agent://w_1`\n~~~',workers,[])).toBeUndefined()
})

test('skips mentions inside Markdown links, images, inline HTML and comments',()=>{
 const workers=[worker('w_1','Build')]
 const text='[agent://w_1](https://example.com) ![pic](img.png) <span data-x="agent://w_1">agent://w_1</span> <!-- agent://w_1 --> <agent://w_1> [`agent://w_1`](https://example.com)'
 expect(fleetMentions(text,workers,[])).toBeUndefined()
 expect(fleetMentions('[Build](https://example.com) and Build.',workers,[])).toBeUndefined()
 expect(fleetMentions('[Build](https://example.com) and agent://w_1.',workers,[])).toEqual({
  text:'[Build](https://example.com) and @Build.',
  marks:[{t:'@Build',href:'agent://w_1',status:'running'}],
 })
})

test('ignores URIs embedded in paths, words, URLs and queries',()=>{
 const workers=[worker('w_1','Build')]
 for(const text of [
  'https://example.com/agent://w_1',
  'https://agent://w_1',
  'src/agent://w_1',
  'xagent://w_1',
  'agent://w_1/extra',
  'agent://w_1.ts',
  'agent://w_1?x=1',
  '`src/Build.ts`',
  './Build',
  'Build/file',
 ]){
  expect(fleetMentions(text,workers,[])).toBeUndefined()
 }
})

test('resolves proc refs and unique job ids with canonical job hrefs',()=>{
 const workerWithJobs=worker('w_1','Build',{jobs:[
  job({id:'bg_run',label:'Job running',status:'running'}),
  job({id:'bg_pause',label:'Job paused',status:'paused'}),
  job({id:'bg_fail',label:'Job failed',status:'failed'}),
  job({id:'bg_stop',label:'Job stopped',status:'stopped'}),
  job({id:'bg_hide',label:'Job unlisted',status:'unlisted'}),
 ]})
 const foreground=job({id:'bg_done',sessionId:'s_fg',label:'Job done',status:'done'})
 const remote=job({kind:'remote',id:'rj_'+'b'.repeat(32),label:'Remote build',status:'paused'})
 const fleet=fleetJobs([workerWithJobs],[foreground,remote])
 const ref=(id:string)=>fleet.find(entry=>entry.id===id)!.ref
 const text=[
  `proc://${ref('bg_run')}`,
  `proc://${ref('bg_pause')}`,
  `proc://${ref('bg_fail')}`,
  `proc://${ref('bg_stop')}`,
  `proc://${ref('bg_hide')}`,
  `proc://${ref('bg_done')}`,
  `proc://${remote.id}`,
  'proc://bg_run',
 ].join(' ')
 const expected={
  text:'Job running Job paused Job failed Job stopped Job unlisted Job done Remote build Job running',
  marks:[
   {t:'Job running',href:`job://${ref('bg_run')}`,status:'running'},
   {t:'Job paused',href:`job://${ref('bg_pause')}`,status:'running'},
   {t:'Job failed',href:`job://${ref('bg_fail')}`,status:'failed'},
   {t:'Job stopped',href:`job://${ref('bg_stop')}`,status:'stopped'},
   {t:'Job unlisted',href:`job://${ref('bg_hide')}`,status:'stopped'},
   {t:'Job done',href:`job://${ref('bg_done')}`,status:'done'},
   {t:'Remote build',href:`job://${ref(remote.id)}`,status:'unknown'},
  ],
 }
 expect(fleetMentions(text,[workerWithJobs],fleet)).toEqual(expected)
 expect(fleetMentions(text,[workerWithJobs],[foreground,remote])).toEqual(expected)
})

test('does not resolve ambiguous job ids or wrong schemes',()=>{
 const workerWithJobs=worker('w_1','Build',{jobs:[
  job({id:'bg_same',sessionId:'s_a',label:'A'}),
  job({id:'bg_same',sessionId:'s_b',label:'B'}),
 ]})
 const fleet=fleetJobs([workerWithJobs],[])
 const ref=fleet[0].ref
 expect(fleetMentions('proc://bg_same',[workerWithJobs],fleet)).toBeUndefined()
 expect(fleetMentions(`job://${ref}`,[workerWithJobs],fleet)).toBeUndefined()
 expect(fleetMentions(`agent://${ref}`,[workerWithJobs],fleet)).toBeUndefined()
 expect(fleetMentions(`proc://${ref}`,[workerWithJobs],fleet)).toEqual({
  text:'A',
  marks:[{t:'A',href:`job://${ref}`,status:'running'}],
 })
})

test('keeps a worker name and falls back a conflicting job label to its unique URI',()=>{
 const workerWithJob=worker('w_1','Tests',{status:'running',jobs:[job({id:'bg_1',label:'Tests',status:'failed'})]})
 const fleet=fleetJobs([workerWithJob],[])
 const ref=fleet[0].ref
 expect(fleetMentions(`agent://w_1 and proc://${ref}`,[workerWithJob],fleet)).toEqual({
  text:`Tests and proc://${ref}`,
  marks:[
   {t:'Tests',href:'agent://w_1',status:'running'},
   {t:`proc://${ref}`,href:`job://${ref}`,status:'failed'},
  ],
 })
})

test('falls back a job label when the label appears elsewhere in prose',()=>{
 const workerWithJob=worker('w_1','Build',{jobs:[job({id:'bg_1',label:'Tests',status:'running'})]})
 const fleet=fleetJobs([workerWithJob],[])
 const ref=fleet[0].ref
 expect(fleetMentions(`Tests passed and proc://${ref}`,[workerWithJob],fleet)).toEqual({
  text:`Tests passed and proc://${ref}`,
  marks:[{t:`proc://${ref}`,href:`job://${ref}`,status:'running'}],
 })
 const short=worker('w_2','Build',{jobs:[job({id:'bg_2',label:'Test',status:'running'})]})
 const shortFleet=fleetJobs([short],[])
 const shortRef=shortFleet[0].ref
 expect(fleetMentions(`Tests passed and proc://${shortRef}`,[short],shortFleet)).toEqual({
  text:`Tests passed and proc://${shortRef}`,
  marks:[{t:`proc://${shortRef}`,href:`job://${shortRef}`,status:'running'}],
 })
})

test('deduplicates repeated mentions of the same target',()=>{
 const workers=[worker('w_1','Build')]
 expect(fleetMentions('agent://w_1 and agent://w_1',workers,[])).toEqual({
  text:'Build and Build',
  marks:[{t:'Build',href:'agent://w_1',status:'running'}],
 })
})

test('passes worker statuses through to Tern',()=>{
 for(const status of ['queued','running','done','failed','stopped'] as const){
  expect(fleetMentions('agent://w_1',[worker('w_1','Build',{status})],[])?.marks[0].status).toBe(status)
 }
})

test('resolves fully encoded fleet jobs once and keeps owner/id collisions distinct',()=>{
 const workerWithJob=worker('w_1','Build',{jobs:[job({id:'bg_same',sessionId:'s_1',label:'Worker job',status:'running'})]})
 const foreground=job({id:'bg_same',sessionId:'s_1',label:'Foreground job',status:'failed'})
 const fleet=fleetJobs([workerWithJob],[foreground])
 const workerRef=fleet.find(entry=>entry.owner==='w_1')!.ref
 const foregroundRef=fleet.find(entry=>!entry.owner)!.ref
 const text=`proc://${workerRef} proc://${foregroundRef} proc://bg_same`
 const expected={
  text:'Worker job Foreground job proc://bg_same',
  marks:[
   {t:'Worker job',href:`job://${workerRef}`,status:'running'},
   {t:'Foreground job',href:`job://${foregroundRef}`,status:'failed'},
  ],
 }
 expect(fleetMentions(text,[workerWithJob],fleet)).toEqual(expected)
 expect(fleetMentions(text,[workerWithJob],[foreground])).toEqual(expected)
})

test('resolves a unique proc job id even when a worker shares its name',()=>{
 const w=worker('w_1','Build',{status:'running'})
 const fg=job({id:'Build',label:'Deploy',status:'failed'})
 const fleet=fleetJobs([w],[fg])
 const ref=fleet[0].ref
 const text=`agent://Build and proc://Build and proc://${ref}`
 const expected={
  text:'Build and Deploy and Deploy',
  marks:[
   {t:'Build',href:'agent://w_1',status:'running'},
   {t:'Deploy',href:`job://${ref}`,status:'failed'},
  ],
 }
 expect(fleetMentions(text,[w],fleet)).toEqual(expected)
 expect(fleetMentions(text,[w],[fg])).toEqual(expected)
})

test('does not treat duplicate jobs as unambiguous',()=>{
 const dup=job({id:'bg_dup',label:'Dup'})
 expect(fleetMentions('proc://bg_dup',[],[dup,dup])).toBeUndefined()
 const fleet=fleetJobs([],[dup])
 const ref=fleet[0].ref
 expect(fleetMentions(`proc://bg_dup and proc://${ref}`,[],[dup,dup])).toEqual({
  text:`proc://bg_dup and Dup`,
  marks:[{t:'Dup',href:`job://${ref}`,status:'running'}],
 })
 expect(fleetMentions(`proc://bg_dup and proc://${ref}`,[],[...fleet,fleet[0]])).toEqual({
  text:`proc://bg_dup and Dup`,
  marks:[{t:'Dup',href:`job://${ref}`,status:'running'}],
 })
 const dupWorker=worker('w_1','Build',{jobs:[job({id:'bg_dup'}),job({id:'bg_dup'})]})
 expect(fleetMentions('proc://bg_dup',[dupWorker],[])).toBeUndefined()
})

test('does not mutate sources',()=>{
 const workerWithJob=worker('w_1','Build',{status:'running',jobs:[job({id:'bg_1',label:'Tests'})]})
 const workers=[workerWithJob]
 const jobs=[job({id:'fg',label:'Deploy',status:'failed'})]
 const before=JSON.stringify({workers,jobs})
 const fleet=fleetJobs(workers,jobs)
 const ref=fleet.find(entry=>entry.id==='fg')!.ref
 const text=`agent://w_1 and proc://${ref}`
 const result=fleetMentions(text,workers,jobs)
 expect(result).toEqual({
  text:'Build and Deploy',
  marks:[
   {t:'Build',href:'agent://w_1',status:'running'},
   {t:'Deploy',href:`job://${ref}`,status:'failed'},
  ],
 })
 expect(JSON.stringify({workers,jobs})).toBe(before)
})
