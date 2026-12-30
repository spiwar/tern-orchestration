import {expect,test} from 'bun:test'
import {apc,TspProxy,type TspEvents} from '../src/tsp-proxy'

type ProxyNode={id:string;k:string;p?:Record<string,unknown>;c?:ProxyNode[]}
type ProxyOp=[string,string,unknown?,unknown?,ProxyNode?]

function view(sf='acp',toolDetail?:TspEvents['toolDetail']){
 const injected:string[]=[]
 const proxy=new TspProxy({workers:()=>[],action(){},toolDetail},frame=>{if(frame.startsWith('\x1b_tsp;f;'))injected.push(frame)})
 proxy.output(Buffer.from(apc('o',{id:sf,mode:'inline',role:sf==='acp'?'acp':'omp.session'})))
 const nodes=new Map<string,Record<string,unknown>>()
 const attach=(node:ProxyNode)=>{
  nodes.set(node.id,{...node.p})
  node.c?.forEach(attach)
 }
 const apply=(ops:ProxyOp[])=>{
  for(const [op,id,parent,before,node] of ops){
   if(op==='add'&&node&&typeof parent==='string')attach(node)
   else if(op==='del')nodes.delete(id)
   else if(op==='set'&&nodes.has(id)&&parent&&typeof parent==='object')Object.assign(nodes.get(id)!,parent)
   else if(op==='text'&&nodes.has(id)){
    const props=nodes.get(id)!
    props.text=parent==='append'?(typeof props.text==='string'?props.text:'')+String(before):before
   }
  }
 }
 const drain=()=>apply(injected.splice(0).flatMap(frame=>{
  const parsed=JSON.parse(Buffer.from(frame).toString().slice(8,-2))
  return (Array.isArray(parsed.ops)?parsed.ops:[]) as ProxyOp[]
 }))
 let sequence=0
 const send=(...ops:unknown[])=>{
  const forwarded:ProxyOp[]=JSON.parse(Buffer.from(proxy.output(Buffer.from(apc('f',{sf,s:++sequence,ops})))).toString().slice(8,-2)).ops
  apply(forwarded)
  drain()
  return forwarded
 }
 const settle=async()=>{for(let i=0;i<5;i++)await Promise.resolve();drain()}
 const toggle=(id:string)=>{
  const receipt=id.startsWith('orch.receipt.')
  const event={ev:'action',sf,id:id+'.head',act:receipt?'orch.receipt.toggle':'orch.row.toggle',value:receipt?id:id.slice('orch.row.'.length)}
  proxy.input(Buffer.from('\x1b]877;tsp;e;'+JSON.stringify(event)+'\x1b\\'))
  drain()
 }
 const props=(id:string)=>nodes.get(id)
 const text=(id:string)=>typeof props(id)?.text==='string'?props(id)!.text as string:undefined
 const ids=()=>[...nodes.keys()]
 return {proxy,send,settle,toggle,props,text,ids}
}

const jobId='rj_'+'a'.repeat(32)
const failedId='rj_'+'b'.repeat(32)
const tool=(id:string,name:string,target:string,result?:object,status='done')=>['add',id,'main',null,{
 id,k:'tool',p:{name:'mcp__tern-orchestration__'+name,key:'tool:call_'+name,role:'omp.tool.mcp__tern-orchestration__'+name,
  title:'tern-orchestration/'+name,status,frame:'card',collapsible:true,target,targetKind:'text',collapsed:true},
 c:result?[{id:id+'.result',k:'json',p:{value:result}}]:[],
}]
const concise=(id:string,key:string,name:string,target:string)=>({
 id,k:'tool',p:{name,role:'omp.tool.'+name,key,title:name,target,targetKind:'text',status:'done',frame:'inline',collapsible:true,collapsed:true},
})

test('ACP remote_exec renders host, state, expandable output and failure details',()=>{
 const v=view('acp')
 const target='host="alpha", argv=["bun","test"], cwd="C:/repo"'
 v.send(tool('run','remote_exec',target,undefined,'running'))
 expect(v.props('orch.row.run')?.role).toBe('orch.row')
 expect(v.text('orch.row.run.verb')).toBe('Run')
 expect(v.text('orch.row.run.target')).toBe('alpha')
 expect(v.text('orch.row.run.badge')).toBe('running')
 expect(v.text('orch.row.run.meta')).toBeUndefined()
 expect(v.text('orch.row.run.preview')).toBe('bun test')
 expect(v.text('orch.row.run.chev')).toBeUndefined()

 v.send(['add','run.result','run',null,{id:'run.result',k:'json',p:{value:{
  job_id:jobId,host:'alpha',argv:['bun','test'],cwd:'C:/repo',state:'done',startedAt:1,endedAt:2,exitCode:0,stdout:'all tests passed\nsecond line',
 }}}])
 v.send(['set','run',{status:'done',frame:'card',collapsible:true,collapsed:true}])
 expect(v.text('orch.row.run.badge')).toBe('done')
 expect(v.text('orch.row.run.meta')).toBe('· exit 0')
 expect(v.text('orch.row.run.preview')).toBe('all tests passed second line')
 expect(v.text('orch.row.run.chev')).toBe('▸')
 v.toggle('orch.row.run')
 expect(v.props('orch.row.run')?.role).toBe('orch.row.open')
 expect(v.text('orch.row.run.body')).toBe('job: '+jobId+'\ncwd: C:/repo\n$ bun test\nall tests passed\nsecond line')
 expect(v.text('orch.row.run.chev')).toBe('▾')

 v.send(tool('bad','remote_exec','host="beta", argv=["git","push"]',{
  job_id:failedId,host:'beta',argv:['git','push'],cwd:'/srv',state:'failed',exitCode:2,stderr:'rejected',error:'command failed',
 }))
 expect(v.text('orch.row.bad.badge')).toBe('failed')
 expect(v.props('orch.row.bad.badge')?.tone).toBe('error')
 expect(v.text('orch.row.bad.preview')).toBe('rejected error: command failed')
 v.toggle('orch.row.bad')
 expect(v.text('orch.row.bad.body')).toBe('job: '+failedId+'\ncwd: /srv\n$ git push\nrejected\nerror: command failed')
})

test('ACP list_hosts, remote_job and remote_transfer cards expose host, status and details',()=>{
 const v=view('acp')
 v.send(tool('hosts','list_hosts',JSON.stringify({details:true,toolchains:['bun']}),{hosts:[
  {id:1,name:'alpha',state:'connected',kind:'local',rtt_ms:12,compatible:true,info:{os:'Windows',toolchains:{bun:'C:/bun.exe'}}},
  {id:2,name:'beta',state:'offline',kind:'remote',error:'timed out'},
  {id:3,name:'gamma',state:'connected',kind:'remote',rtt_ms:5,compatible:true,enabled:true,workspace:'/var/tern/workspaces/abc',receiver_id:'r_secret',info:{os:'Linux',env:{TOKEN:'leak'}}},
  {id:4,name:'delta',state:'connected',kind:'remote',compatible:true,enabled:false,receiver_id:'r_hidden'},
 ]}))
 expect(v.text('orch.row.hosts.verb')).toBe('Hosts')
 expect(v.text('orch.row.hosts.meta')).toBe('· 4 hosts · toolchains: bun')
 expect(v.text('orch.row.hosts.preview')).toBe('beta · timed out')
 v.toggle('orch.row.hosts')
 expect(v.text('orch.row.hosts.host.0')).toBe('alpha · connected')
 expect(v.props('orch.row.hosts.host.0')?.tone).toBe('success')
 expect(v.props('orch.row.hosts.host.1')?.tone).toBe('error')
 expect(v.text('orch.row.hosts.body')).toContain('beta · offline · remote · timed out')
 expect(v.text('orch.row.hosts.body')).toContain('os: Windows')
 expect(v.text('orch.row.hosts.body')).toContain('toolchains: {"bun":"C:/bun.exe"}')
 expect(v.text('orch.row.hosts.body')).toContain('gamma · connected · remote · 5 ms · enabled · workspace: /var/tern/workspaces/abc · os: Linux')
 expect(v.text('orch.row.hosts.body')).toContain('delta · connected · remote · disabled')
 expect(v.text('orch.row.hosts.body')).not.toContain('r_secret')
 expect(v.text('orch.row.hosts.body')).not.toContain('r_hidden')
 expect(v.text('orch.row.hosts.body')).not.toContain('TOKEN')

 v.send(tool('jobs','remote_job',JSON.stringify({action:'list'}),{jobs:[
  {job_id:jobId,host:'alpha',state:'running',argv:['sleep','10']},
  {job_id:failedId,host:'beta',state:'done',exitCode:0,argv:['git','status']},
 ]}))
 expect(v.text('orch.row.jobs.verb')).toBe('Jobs')
 expect(v.text('orch.row.jobs.meta')).toBe('· 2 jobs · 1 running')
 expect(v.text('orch.row.jobs.preview')).toBe('alpha · running, beta · done')
 v.toggle('orch.row.jobs')
 expect(v.text('orch.row.jobs.job.0')).toBe('alpha · running')
 expect(v.text('orch.row.jobs.job.1')).toBe('beta · done')
 expect(v.text('orch.row.jobs.body')).toContain(failedId+' · beta · done · exit 0 · git status')

 v.send(tool('wait','remote_job',JSON.stringify({action:'wait',job_id:jobId}),{job_id:jobId,host:'alpha',state:'done',exitCode:0,stdout:'complete'}))
 expect(v.text('orch.row.wait.verb')).toBe('Wait')
 expect(v.text('orch.row.wait.preview')).toBe('complete')

 v.send(tool('out','remote_job',JSON.stringify({action:'output',job_id:jobId,stream:'stderr',offset:0}),{
  job_id:jobId,host:'alpha',stream:'stderr',offset:0,next_offset:4096,has_more:true,text:'line one\nline two',
 }))
 expect(v.text('orch.row.out.verb')).toBe('Output')
 expect(v.text('orch.row.out.target')).toBe('alpha')
 expect(v.text('orch.row.out.badge')).toBe('more · 4096')
 expect(v.text('orch.row.out.meta')).toBe('· stderr · offset 0')
 expect(v.text('orch.row.out.preview')).toBe('line one line two')
 v.toggle('orch.row.out')
 expect(v.text('orch.row.out.body')).toBe('job: '+jobId+'\nline one\nline two')
 const page=Array.from({length:40},(_,i)=>'row '+i).join('\n')
 v.send(tool('page','remote_job',JSON.stringify({action:'output',job_id:jobId,offset:0}),{
  job_id:jobId,host:'alpha',stream:'stdout',offset:0,next_offset:16*1024,has_more:true,text:page,truncated:true,dropped_bytes:2048,
 }))
 expect(v.text('orch.row.page.badge')).toBe('more · 16384 · truncated · 2.0 KB')
 expect(Array.from(v.text('orch.row.page.preview')!).length).toBe(140)
 expect(v.text('orch.row.page.preview')!.endsWith('…')).toBe(true)
 v.toggle('orch.row.page')
 expect(v.text('orch.row.page.body')).toBe('job: '+jobId+'\n'+page)
 v.send(tool('short','remote_job',JSON.stringify({action:'output',job_id:jobId,offset:0}),{
  job_id:jobId,host:'alpha',stream:'stdout',offset:0,next_offset:6,has_more:false,text:'line\nx',
 }))
 expect(v.text('orch.row.short.badge')).toBe('6 B')

 v.send(tool('send','remote_transfer',JSON.stringify({
  source:{host:'local',path:'C:/repo'},destination:{host:'alpha',path:'/srv/app'},strategy:'snapshot',revision:'abc123456789',
 }),{host:'alpha',transfer_id:'tr_1',bytes:2048,sha256:'deadbeef',path:'/srv/app',strategy:'snapshot',revision:'abc123456789',files:2}))
 expect(v.text('orch.row.send.verb')).toBe('Transfer')
 expect(v.text('orch.row.send.target')).toBe('local → alpha')
 expect(v.text('orch.row.send.badge')).toBe('done')
 expect(v.props('orch.row.send.badge')?.tone).toBe('success')
 expect(v.text('orch.row.send.meta')).toBe('· snapshot · 2.0 KB · 2 files')
 expect(v.text('orch.row.send.preview')).toBeUndefined()
 v.toggle('orch.row.send')
 expect(v.text('orch.row.send.body')).toContain('transfer: tr_1')
 expect(v.text('orch.row.send.body')).toContain('from local C:/repo')
 expect(v.text('orch.row.send.body')).toContain('to alpha /srv/app')
 expect(v.text('orch.row.send.body')).toContain('revision: abc123456789')
 expect(v.text('orch.row.send.body')).toContain('sha256: deadbeef')
 expect(v.text('orch.row.send.body')).toContain('files: 2')
})

test('ACP transfer cards show the requested folder until the receiver resolves it',()=>{
 const v=view('acp')
 const target=JSON.stringify({
  source:{host:'local',path:'/build/app.zip'},destination:{host:'alpha',folder:'downloads',path:'release.zip'},
 })
 v.send(tool('upload','remote_transfer',target,undefined,'running'))
 v.toggle('orch.row.upload')
 expect(v.text('orch.row.upload.body')).toContain('to alpha downloads/release.zip')
 v.send(['add','upload.result','upload',null,{id:'upload.result',k:'json',p:{value:{
  host:'alpha',transfer_id:'tr_2',path:'D:\\Incoming\\release.zip',
 }}}])
 v.send(['set','upload',{status:'done'}])
 expect(v.text('orch.row.upload.body')).toContain('from local /build/app.zip\nto alpha D:\\Incoming\\release.zip')
})

test('wrapped native interrupted wait does not report a command outcome',async()=>{
 const note='User input interrupted the wait. The remote job was not cancelled.'
 const v=view('omp',async()=>({
  args:{action:'wait',job_id:jobId},
  result:{job_id:jobId,wait_interrupted:true,note},
 }))
 v.send(['add','main','omp',null,{id:'main',k:'col'}])
 v.send(['add','main.tool:wait','main',null,concise('main.tool:wait','call_wait','remote_job','remote_job intent')])
 await v.settle()
 const row=v.ids().find(id=>id.startsWith('orch.row.')&&v.text(id+'.verb')==='Wait')!
 expect(v.text(row+'.target')).toBe(jobId)
 expect(v.props(row+'.badge')).toMatchObject({text:'interrupted',tone:'warning'})
 expect(v.text(row+'.preview')).toContain('not cancelled')
 v.toggle(row)
 expect(v.text(row+'.body')).toBe(note)
})

test('wrapped native remote tools hydrate through omp tool detail',async()=>{
 const queries:unknown[]=[]
 const v=view('omp',async query=>{
  queries.push(query)
  if(query.tool==='omp'&&query.name==='remote_exec')return {
   args:{host:'alpha',argv:['git','status'],cwd:'/repo'},
   result:{job_id:jobId,host:'alpha',argv:['git','status'],cwd:'/repo',state:'done',exitCode:0,stdout:'clean'},
  }
  if(query.tool==='omp'&&query.name==='remote_job')return {
   args:{action:'output',job_id:jobId,stream:'stdout',offset:0},
   result:{job_id:jobId,host:'alpha',stream:'stdout',offset:0,next_offset:2,has_more:true,text:'ok',truncated:true,dropped_bytes:2048},
  }
  if(query.tool==='omp'&&query.name==='remote_transfer')return {
   args:{source:{host:'alpha',path:'/srv/log.txt'},destination:{host:'local',path:'C:/repo/debug.txt'}},
   result:{host:'alpha',transfer_id:'tr_3',path:'/srv/log.txt'},
  }
  if(query.tool==='omp'&&query.name==='list_hosts')return {
   args:{details:true},
   result:{hosts:[{id:1,name:'alpha',state:'connected',kind:'remote',compatible:true,enabled:true,workspace:'/srv/workspace',receiver_id:'r_secret',info:{os:'Linux',env:{SECRET:'leak'}}}]},
  }
  return undefined
 })
 v.send(['add','main','omp',null,{id:'main',k:'col'}])
 v.send(['add','main.tool:exec','main',null,concise('main.tool:exec','call_exec','remote_exec','remote_exec intent')])
 await v.settle()
 expect(queries).toEqual([{tool:'omp',id:'call_exec',name:'remote_exec'}])
 expect(v.props('main.tool:exec')?.hidden).toBe(true)
 const row=v.ids().find(id=>id.startsWith('orch.row.')&&v.text(id+'.verb')==='Run')!
 expect(row).toBeDefined()
 expect(v.text(row+'.target')).toBe('alpha')
 expect(v.text(row+'.badge')).toBe('done')
 v.toggle(row)
 expect(v.text(row+'.body')).toBe('job: '+jobId+'\ncwd: /repo\n$ git status\nclean')

 v.send(['add','main.tool:job','main',null,concise('main.tool:job','call_job','remote_job','remote_job intent')])
 await v.settle()
 expect(queries.at(-1)).toEqual({tool:'omp',id:'call_job',name:'remote_job'})
 const jobRow=v.ids().find(id=>id.startsWith('orch.row.')&&v.text(id+'.verb')==='Output')!
 expect(jobRow).toBeDefined()
 expect(v.text(jobRow+'.badge')).toBe('more · 2 · truncated · 2.0 KB')
 v.toggle(jobRow)
 expect(v.text(jobRow+'.body')).toBe('job: '+jobId+'\nok')
 v.send(['add','main.tool:hosts','main',null,concise('main.tool:hosts','call_hosts','list_hosts','list_hosts intent')])
 await v.settle()
 expect(queries.at(-1)).toEqual({tool:'omp',id:'call_hosts',name:'list_hosts'})
 const hostRow=v.ids().find(id=>id.startsWith('orch.row.')&&v.text(id+'.verb')==='Hosts')!
 expect(hostRow).toBeDefined()
 v.toggle(hostRow)
 expect(v.text(hostRow+'.body')).toContain('enabled · workspace: /srv/workspace')
 expect(v.text(hostRow+'.body')).not.toContain('r_secret')
 expect(v.text(hostRow+'.body')).not.toContain('SECRET')
 v.send(['add','main.tool:download','main',null,concise('main.tool:download','call_download','remote_transfer','remote_transfer intent')])
 await v.settle()
 const download=v.ids().find(id=>id.startsWith('orch.row.')&&v.text(id+'.verb')==='Transfer')!
 expect(v.text(download+'.target')).toBe('alpha → local')
 v.toggle(download)
 expect(v.text(download+'.body')).toContain('from alpha /srv/log.txt\nto local C:/repo/debug.txt')
})

test('remote completion wakes render as expandable job receipts in ACP and wrapped omp',()=>{
 const v=view('acp')
 const wake=`[Remote job ${jobId} done on alpha] exit 0. Use remote_job status/output to read results.`
 v.send(['add','wake','main',null,{id:'wake',k:'card',p:{role:'omp.user',text:wake}}])
 const id='orch.receipt.wake.0'
 expect(v.props(id)?.role).toBe('omp.fleet.receipt')
 expect(v.props(id)?.status).toBe('done')
 expect(v.text(id+'.name')).toBe('alpha')
 expect(v.text(id+'.verb')).toBe('done')
 expect(v.props(id+'.verb')?.tone).toBe('success')
 expect(v.text(id+'.meta')).toBeUndefined()
 expect(v.text(id+'.line')).toBe('exit 0')
 expect(v.props(id+'.detail')?.role).toBe('orch.receipt.detail')
 expect(v.props(id+'.head')?.actions).toEqual({click:'orch.receipt.toggle='+id})
 v.toggle(id)
 expect(v.props(id+'.detail')?.role).toBe('orch.receipt.detail.open')
 expect(v.text(id+'.body')).toBe('job: '+jobId+'\nexit 0. Use remote_job status/output to read results.')

 const failed=`[Remote job ${failedId} timed_out on beta] exit none. Use remote_job status/output to read results.`
 v.send(['add','timeout','main',null,{id:'timeout',k:'card',p:{role:'omp.user',text:failed}}])
 const timeout='orch.receipt.timeout.0'
 expect(v.props(timeout)?.status).toBe('failed')
 expect(v.text(timeout+'.verb')).toBe('timeout')
 expect(v.props(timeout+'.verb')?.tone).toBe('error')
 expect(v.text(timeout+'.line')).toBe('exit none')

 const omp=view('omp')
 const b64=Buffer.from(wake,'utf8').toString('base64url')
 const encoded='[tern-orch-b64]\n'+b64.match(/.{1,40}/g)!.join('\n')+'\n[/tern-orch-b64]'
 omp.send(['add','main','omp',null,{id:'main',k:'col'}])
 omp.send(['add','custom','main',null,{id:'custom',k:'col',p:{role:'omp.custom'},c:[
  {id:'custom.0',k:'rows',p:{lines:[encoded]}},
 ]}])
 const wrapped='orch.receipt.custom.0'
 expect(omp.props(wrapped)?.role).toBe('omp.fleet.receipt')
 expect(omp.text(wrapped+'.name')).toBe('alpha')
 expect(omp.text(wrapped+'.meta')).toBeUndefined()
 expect(omp.text(wrapped+'.line')).toBe('exit 0')
})
