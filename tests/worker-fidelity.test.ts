import {afterEach,expect,test} from 'bun:test'
import {createHash} from 'node:crypto'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {AcpWorkerRuntime} from '../src/acp-runtime'
import {Broker} from '../src/broker'
import {Store} from '../src/db'
import {workerChatBlocks} from '../src/tsp-proxy'
import type {ToolEvent,TranscriptEntry,WorkerThumbnail} from '../src/types'
import {workerDiff} from '../src/worker-diff'
import {providerUsage} from '../src/worker-output'
import {loadReadImagePreview,type LoadedReadImage} from '../src/read-image-preview'
import {WorkerReadPreviews} from '../src/worker-read-previews'
import {workerReview} from '../src/worker-review'

let broker:Broker|undefined
afterEach(async()=>{await broker?.stop();broker=undefined})

function setup(store=new Store()){
 const b=broker=new Broker({dataDir:tmpdir()},store)
 const worker=store.createWorker({status:'running',pane:'p',task:'Review',cwd:process.cwd()})
 const dispatch=store.createDispatch({task:worker.task,workerId:worker.id})
 const ids={workerId:worker.id,dispatchId:dispatch.id}
 const runtime=new AcpWorkerRuntime(worker,b,{brokerJsonPath:'',cliPath:'',bunExe:process.execPath})
 runtime.currentDispatch=dispatch.id
 runtime.sessionId='session'
 const send=(sessionUpdate:string,fields:Record<string,unknown>)=>runtime['notification']({params:{sessionId:'session',update:{sessionUpdate,...fields}}})
 const view=()=>b.workerView(worker.id)!
 const blocks=()=>workerChatBlocks(view())
 const tool=(id:number,label='Read',params:Partial<ToolEvent>={}):ToolEvent=>({
  ...ids,id,label,t0:id*10,t1:id*10+5,state:'ok',target:id+'.ts',output:'value '+id,...params,
 })
 const entry=(kind:TranscriptEntry['kind'],createdAt:number,text='text'):TranscriptEntry=>({...ids,kind,createdAt,text})
 return {store,b,send,view,blocks,worker,dispatch,tool,entry,ids}
}

type Block=ReturnType<typeof workerChatBlocks>[number]
function flatten(nodes:Block[]):Block[]{return nodes.flatMap(n=>[n,...flatten(n.c??[])])}
function expectReadGallery(tool:Block,entries:number[]){
 const [gallery,...below]=tool.c!
 expect(gallery).toMatchObject({k:'row',p:{role:'omp.reads.images',wrap:true}})
 const images=gallery.c!
 expect(images).toHaveLength(entries.length)
 expect(flatten(below).filter(n=>n.k==='image')).toHaveLength(0)
 for(const [i,image] of images.entries()){
  const base=tool.id+'.readImage.'+entries[i]
  expect(image).toMatchObject({id:base+'.pic',k:'image',p:{actions:{click:'zoom'}}})
  const path=image.p?.path
  expect(path).toBeTruthy()
  expect(below[i]).toMatchObject({id:base+'.path',k:'text',p:{text:path,actions:{click:'orch.read.open='+image.id}}})
  expect(below[i].p?.hidden).not.toBe(true)
  expect(flatten(below).filter(n=>n.p?.text===path||n.p?.head===path)).toHaveLength(1)
 }
 return images
}
function readActions(nodes:Block[]):string[]{
 const actions:string[]=[]
 for(const node of flatten(nodes)){
  const p=node.p??{}
  for(const value of [p.action,p.click,p.onClick,p.actions?.click]){
   if(typeof value==='string'&&/^orch\.read\.(?:show|open)=/.test(value))actions.push(value)
  }
 }
 return actions
}
async function settle(turns=4){for(let i=0;i<turns;i++)await Promise.resolve()}

test.each(['cancelled','canceled','interrupted','stopped','aborted'])('%s without exit freezes a running tool',status=>{
 const {send,view,blocks}=setup()
 const toolCallId='shell',t0=Date.now()-100
 send('tool_call',{toolCallId,title:'Run',kind:'execute',t0,rawOutput:'abc'})
 const live=blocks().find(n=>n.k==='tool')!
 expect(live.p?.age).toBeGreaterThanOrEqual(100)
 expect(live.p?.took).toBeUndefined()
 expect(live.c?.[0]).toMatchObject({k:'ansi',p:{text:'abc',follow:true,preview:{lines:8}}})
 send('tool_call_update',{toolCallId,status})
 const [event]=view().tools
 expect(event.state).toBe('cancelled')
 expect(event.t1).toBeGreaterThan(t0)
 expect(event.exitCode).toBeUndefined()
 send('tool_call_update',{toolCallId,outputDelta:' end'})
 const done=blocks().find(n=>n.k==='tool')!
 expect(done.p).toMatchObject({status:'cancelled',tone:'warning',took:event.t1!-t0})
 expect(done.p?.age).toBeUndefined()
 expect(done.c?.[0].p).toMatchObject({text:'abc end',follow:false})
})

test('ACP snapshots replace, explicit deltas append, and truncation retains the last error across SQLite updates',()=>{
 const {send,view,blocks,store,worker}=setup()
 const toolCallId='run'
 send('tool_call',{toolCallId,title:'Shell',rawOutput:'head'})
 for(let i=0;i<2;i++)send('tool_call_update',{toolCallId,rawOutput:'head\nline'})
 for(let i=0;i<2;i++)send('tool_call_update',{toolCallId,outputDelta:'!'})
 expect(view().tools[0].output).toBe('head\nline!!')
 const body='head\n'+'😀'.repeat(6000)+'\nlast error'
 for(let i=0;i<2;i++)send('tool_call_update',{toolCallId,rawOutput:{stdout:body}})
 send('tool_call_update',{toolCallId,delta:' on line 4'})
 send('tool_call_update',{toolCallId,status:'completed',rawOutput:{exitCode:1}})
 expect(view().tools).toHaveLength(1)
 const [event]=view().tools
 expect(event).toMatchObject({truncated:true,totalChars:body.length+10,state:'err',exitCode:1})
 expect(event.output!.length).toBeLessThanOrEqual(8000)
 expect(event.output).toStartWith('head\n')
 expect(event.output).toEndWith('last error on line 4')
 expect(event.output).not.toContain('\uFFFD')
 expect(event.output?.split('output truncated')).toHaveLength(2)
 expect(event.rawOutput).toBeUndefined()
 expect(store.tools(worker.id)[0].output).toEndWith('last error on line 4')
 expect(blocks().find(n=>n.k==='tool')?.p).toMatchObject({exit:1,status:'error'})
 send('tool_call',{toolCallId:'ok',title:'Run',rawOutput:{stdout:'ok',exit_code:0}})
 expect(view().tools[1]).toMatchObject({state:'ok',exitCode:0,t1:expect.any(Number)})
})

test('separate Myers hunks preserve line offsets after an insertion and have three lines of context',()=>{
 const before=Array.from({length:25},(_,i)=>String(i+1))
 const after=[...before]
 after[19]='new';after.splice(4,0,'extra')
 const patch=workerDiff({path:'sample',oldText:before.join('\r\n'),newText:after.join('\n')})
 expect(patch).toMatchObject({added:2,removed:1,truncated:false,hunks:[
  {oldStart:2,newStart:2,lines:[' 2',' 3',' 4','+extra',' 5',' 6',' 7']},
  {oldStart:17,newStart:18,lines:[' 17',' 18',' 19','-20','+new',' 21',' 22',' 23']},
 ]})
 expect(patch).not.toHaveProperty('mode')
})

test('empty, unchanged, add, delete and repeated lines',()=>{
 const diff=(oldText:string,newText:string)=>workerDiff({path:'sample',oldText,newText})
 expect(diff('','').hunks).toEqual([])
 expect(diff('a\r\nb\r\n','a\nb\n').hunks).toEqual([])
 expect(diff('','one\ntwo\n')).toMatchObject({added:2,removed:0,hunks:[{oldStart:1,newStart:1,lines:['+one','+two']}]})
 expect(diff('one\ntwo\n','')).toMatchObject({added:0,removed:2,hunks:[{lines:['-one','-two']}]})
 expect(diff('a\nb\na\nb','b\na\nb\na')).toMatchObject({added:1,removed:1})
})

test('huge replacements, additions and individual lines have bounded previews',()=>{
 const huge='x\n'.repeat(50000)
 const patch=workerDiff({path:'big',oldText:huge,newText:'y\n'.repeat(50000)})
 expect(patch).toMatchObject({added:50000,removed:50000,approximate:true,truncated:true})
 expect(patch.hunks[0].lines.length).toBeLessThanOrEqual(1200)
 expect(workerDiff({path:'big',newText:huge})).toMatchObject({added:50000,truncated:true})
 expect(workerDiff({path:'big',newText:'a'.repeat(200000)}).truncated).toBe(true)
})

test('omp worker change totals include lines beyond the diff preview',()=>{
 const {view,tool}=setup()
 const tools=[tool(1,'Write',{kind:'write',diffs:[{path:'1.ts',newText:'line\n'.repeat(1500)}]})]
 const write=workerChatBlocks({...view(),tools},false,'omp').find(n=>n.k==='tool')!
 expect(write.p).toMatchObject({at:10,took:5,access:'write',meta:['+1500']})
 expect(write.c?.find(n=>n.k==='diff')?.p?.truncated).toBe(true)
})

test('tray edits retain compact counts across replacement, additional files and completion',()=>{
 const {b,send,view}=setup()
 const event=()=>b.traySnapshot('p')[0].events[0]
 const toolCallId='edit'
 send('tool_call',{toolCallId,kind:'edit',title:'Edit',content:[{type:'diff',path:'first',oldText:'a',newText:'b'}]})
 expect(event().changes).toEqual({added:1,removed:1})
 send('tool_call_update',{toolCallId,content:[{type:'diff',path:'first',oldText:'a',newText:'a\nb\nc'}]})
 expect(event().changes).toEqual({added:2,removed:0})
 send('tool_call_update',{toolCallId,content:[{type:'diff',path:'second',oldText:'z',newText:''}]})
 expect(event().changes).toEqual({added:2,removed:1})
 send('tool_call_update',{toolCallId,content:[{type:'diff',path:'first',oldText:'a\nb',newText:'c'}]})
 send('tool_call_update',{toolCallId,status:'completed',rawOutput:'private output'})
 expect(event()).toMatchObject({state:'ok',changes:{added:1,removed:3}})
 expect(view().tools[0].diffs).toEqual([{path:'first',oldText:'a\nb',newText:'c'},{path:'second',oldText:'z',newText:''}])
 expect(view().tools[0]).not.toHaveProperty('fileCounts')
 expect(event()).not.toHaveProperty('fileCounts')
 expect(event().diffs).toBeUndefined()
 expect(event().output).toBeUndefined()
 expect(event().rawOutput).toBeUndefined()
})

test('multiple files, replay and edit badges survive partial updates',()=>{
 const {send,blocks}=setup()
 const toolCallId='edit'
 send('tool_call',{toolCallId,kind:'edit',title:'Edit',content:[{type:'diff',path:'first',oldText:'x',newText:'y'}]})
 for(let i=0;i<2;i++)send('tool_call_update',{toolCallId,status:'completed',content:[{type:'diff',path:'second',newText:'z'}]})
 const tool=blocks().find(n=>n.k==='tool')!
 expect(tool.c?.map(n=>n.p?.path)).toEqual(['first','second'])
 expect(tool.c?.every(n=>n.k==='diff'&&!('mode' in n.p!))).toBe(true)
 expect(tool.p?.badges.map((badge:{text:string})=>badge.text)).toEqual(['+1','-1','+1'])
})

test('only adjacent successful reads form expandable groups inside a dispatch',()=>{
 const {view,tool,entry,dispatch}=setup()
 const tools=[tool(1),tool(2),tool(3),tool(4,'Read',{state:'err'}),tool(5),tool(6,'Grep'),tool(7),tool(8),tool(9,'Read',{dispatchId:'other'})]
 const transcript=[entry('message',25),entry('system',75,'Permission requested')]
 const blocks=workerChatBlocks({...view(),dispatches:[dispatch,{...dispatch,id:'other'}],tools,transcript})
 const frames=blocks.filter(n=>n.k==='tool')
 expect(frames).toHaveLength(8)
 expect(frames.filter(n=>n.p?.role==='omp.tool.read')).toHaveLength(1)
 expect(frames[0].c).toMatchObject([
  {k:'section',p:{head:'1.ts',collapsible:true,collapsed:true},c:[{k:'code',p:{numbers:true,path:'1.ts',start:1,text:'value 1'}}]},
  {k:'section',p:{head:'2.ts',collapsible:true,collapsed:true}},
 ])
 expect(frames[2].p?.status).toBe('error')
})

test('real runtime, broker, and SQLite reopen retain typed reads, search, web sources, and structured MCP output',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'worker-fidelity-'))
 try{
  const file=join(dir,'store.db')
  const {b,send,view,worker}=setup(new Store(file))
  send('tool_call',{toolCallId:'r',title:'Read',locations:[{path:'a.ts',line:9,endLine:11}]})
  send('tool_call_update',{toolCallId:'r',status:'completed',content:[{type:'content',content:{type:'text',text:'source'}}]})
  send('tool_call',{toolCallId:'g',title:'Grep',status:'completed',rawOutput:{matches:[
   {path:'a.ts',line:9,text:'nine'},{path:'b.ts',line:4,text:'four'},{path:'a.ts',line:1,text:'one'},
  ]}})
  send('tool_call',{toolCallId:'w',title:'WebSearch',status:'completed',rawOutput:{results:[
   {title:'Safe',url:'https://example.org/a',snippet:'Source'},
   {title:'Bad',url:'javascript:alert(1)'},{url:'file:///tmp'},{url:'https://user:pass@example.org'},{title:'Missing'},
  ]}})
  send('tool_call',{toolCallId:'m',title:'mcp__demo',status:'completed',rawOutput:{structuredContent:{count:0}}})
  const saved=view()
  await b.stop()
  broker=undefined
  const reopened=new Store(file)
  try{
   const tools=reopened.toolsForView(worker.id)
   expect(tools[0].locations).toEqual([{path:'a.ts',line:9,endLine:11}])
   const nodes=flatten(workerChatBlocks({...saved,tools}))
   expect(nodes.filter(n=>n.k==='code').map(n=>n.p)).toMatchObject([
    {path:'a.ts',start:9,numbers:true,text:'source'},
    {path:'a.ts',start:1,nums:[1,9],text:'one\nnine'},
    {path:'b.ts',start:4,nums:[4],text:'four'},
   ])
   expect(nodes.filter(n=>n.p?.role==='omp.tool.search.file')).toHaveLength(2)
   expect(nodes.filter(n=>n.p?.role==='omp.tool.source').map(n=>n.p?.href)).toEqual(['https://example.org/a'])
   expect(nodes.find(n=>n.k==='json')?.p?.value).toEqual({count:0})
   expect(nodes.find(n=>n.c?.some(c=>c.k==='json'))?.p?.collapsible).toBe(true)
   expect(flatten(workerChatBlocks(saved,false,'acp',false)).some(n=>n.k==='json')).toBe(false)
  }finally{reopened.close()}
 }finally{
  try{await broker?.stop()}finally{rmSync(dir,{recursive:true,force:true})}
 }
})

test('fallbacks preserve text for missing links, empty results, binary files and malformed JSON',()=>{
 const {view,tool}=setup()
 const tools=[tool(1,'WebSearch',{rawOutput:{sources:[{title:'no link'}]}}),tool(2,'Grep',{rawOutput:{matches:[]}}),
  tool(3,'Read',{rawOutput:{binary:true},output:'binary file'}),tool(4,'MCP',{output:'{not JSON'})]
 const bodies=workerChatBlocks({...view(),tools}).filter(n=>n.k==='tool').map(n=>n.c?.[0])
 expect(bodies.map(n=>n?.p?.text)).toEqual(['value 1','No matches','binary file','{not JSON'])
 expect(bodies[2]?.p?.numbers).toBeUndefined()
})

test('a thought or permission between two reads at the same millisecond remains a boundary on replay',()=>{
 const {store,blocks,tool,entry}=setup()
 const read=tool(1,'Read',{t0:100})
 store.addTool(read)
 store.transcript(entry('thought',100,'first'))
 store.addTool(read)
 store.transcript(entry('system',100,'Permission requested'))
 store.addTool(read)
 const nodes=blocks()
 expect(nodes.filter(n=>n.k==='tool')).toHaveLength(3)
 expect(flatten(nodes).find(n=>n.p?.role==='omp.thinking')?.p?.took).toBe(0)
 expect(flatten(nodes).some(n=>n.k==='spinner')).toBe(false)
})

test('structured content, location-only search, and updated snapshots render the latest provider data',()=>{
 const {send,blocks,view}=setup()
 send('tool_call',{title:'Read',toolCallId:'r',rawInput:{file_path:'one.ts',offset:3},rawOutput:{content:'line',startLine:5},status:'completed'})
 send('tool_call',{title:'Grep',toolCallId:'g',locations:[{path:'test.ts',line:8}],content:[{type:'content',content:{type:'text',text:'hit'}}],status:'completed'})
 send('tool_call',{title:'MCP',toolCallId:'m',content:[{type:'content',content:{type:'text',text:'{"nested":[1,2]}'}}],status:'completed'})
 send('tool_call',{title:'Execute',toolCallId:'x',rawOutput:'x'.repeat(12000)})
 send('tool_call_update',{toolCallId:'x',rawOutput:'short',status:'completed'})
 const nodes=flatten(blocks())
 expect(nodes.find(n=>n.k==='code'&&n.p?.path==='one.ts')?.p).toMatchObject({start:5,text:'line'})
 expect(nodes.find(n=>n.k==='code'&&n.p?.path==='test.ts')?.p).toMatchObject({nums:[8],text:'hit'})
 expect(nodes.find(n=>n.k==='json')?.p?.value).toEqual({nested:[1,2]})
 expect(view().tools[3].output).toBe('short')
 expect(view().tools[3].truncated).toBeUndefined()
})

test('only the live worker reply streams until another event, report or finish',()=>{
 const {view,tool,entry,dispatch}=setup()
 const data={...view(),tools:[tool(2)],transcript:[entry('message',10,'Earlier'),entry('message',30,'Latest')]}
 for(const surface of ['acp','omp'] as const){
  const replies=(snapshot:typeof data)=>workerChatBlocks(snapshot,false,surface)
   .filter(n=>n.p?.chatPart==='reply').flatMap(n=>n.c?.filter(c=>c.k==='md')??[])
  const [earlier,latest]=replies(data)
  expect(earlier.p?.stream).toBeUndefined()
  expect(latest.p).toMatchObject({text:'Latest',stream:true,cwd:data.worker.cwd})
  for(const patch of [{tools:[...data.tools,tool(4)]},{dispatches:[{...dispatch,reported:true}]},
   {dispatches:[{...dispatch,status:'done' as const,finishedAt:40}]}]){
   const settled=replies({...data,...patch})[1]
   expect(settled.id).toBe(latest.id)
   expect(settled.p?.stream).toBeUndefined()
  }
 }
})

test('live thoughts freeze at the next tool, message, report or interrupted finish and retain identity',()=>{
 const {view,tool,entry,dispatch}=setup()
 const data={...view(),transcript:[entry('thought',10)]}
 const live=flatten(workerChatBlocks(data))
 const thought=live.find(n=>n.k==='section'&&n.p?.chatPart==='thought')!
 expect(thought.p).toMatchObject({role:'omp.thinking.live',collapsible:true,collapsed:false,head:thought.c?.[0].id})
 expect(thought.p?.took).toBeUndefined()
 expect(thought.c).toMatchObject([
  {k:'row',c:[{k:'spinner'},{k:'text',p:{spans:[{t:'Thinking…'}]}},{k:'elapsed',p:{format:'short'}}]},
  {k:'md',p:{stream:true}},
 ])
 for(const patch of [{tools:[tool(2)]},{transcript:[...data.transcript,entry('message',20)]},
  {transcript:[...data.transcript,entry('report',20)]},{dispatches:[{...dispatch,status:'stopped' as const,finishedAt:20}]}]){
  const nodes=flatten(workerChatBlocks({...data,...patch}))
  expect(nodes.find(n=>n.id===thought.id)?.p).toMatchObject({role:'omp.thinking',collapsed:true,took:10})
  expect(nodes.some(n=>n.k==='spinner')).toBe(false)
 }
})

test('compaction snapshots and chunks group by ID without losing whitespace or long summaries',()=>{
 const {send,blocks}=setup()
 const long='detail '.repeat(125)
 send('compaction_update',{compactionId:'one',status:'in_progress'})
 send('compaction_summary_chunk',{compactionId:'one',content:{text:long}})
 send('compaction_summary_chunk',{compactionId:'one',text:'end'})
 send('compaction_update',{compactionId:'one',status:'completed',summary:long+'end'})
 send('compaction_update',{compactionId:'two',summary:'next'})
 const groups=blocks().filter(n=>n.p?.role==='omp.compaction')
 expect(groups.map(n=>n.c?.[0].p?.text)).toEqual([long+'end','next'])
 expect(groups.every(n=>n.p?.collapsible&&n.p?.collapsed)).toBe(true)
})

test('tray refresh separates context occupancy, provider totals and known USD costs',async()=>{
 const {b,send,view}=setup()
 const tray=()=>b.traySnapshot('p')[0]
 const refreshed=Promise.withResolvers<void>()
 b.traySubs.set('p',new Set([event=>{if(event.type==='update')refreshed.resolve()}]))
 expect(tray().contextPct).toBeUndefined()
 send('usage_update',{used:400,size:500})
 await refreshed.promise
 expect(tray().contextPct).toBe(80)
 expect(tray().stats).toBe('80%')
 expect(tray().tokens).toBeUndefined()
 expect(tray().cost).toBeUndefined()
 send('usage_update',{usage:{total_tokens:0},cost:{amount:0,currency:'USD'}})
 expect(tray()).toMatchObject({contextPct:80,tokens:0,cost:0})
 send('usage_update',{totalTokens:1234,cost:{amount:1.25,currency:'usd'}})
 send('usage_update',{used:0,size:500})
 expect(tray()).toMatchObject({tokens:1234,contextPct:0,cost:1.25})
 expect(tray().stats).toBe('0% · 1234 tok · $1.25')
 send('usage_update',{cost:2})
 expect(tray().cost).toBeUndefined()
 send('usage_update',{cost:{amount:3,currency:'EUR'}})
 send('usage_update',{cost:{currency:'USD'}})
 expect(tray().cost).toBeUndefined()
 expect(view().dispatches[0].usage).toMatchObject({cost:3,currency:'EUR',tokens:1234})
})

test('a follow-up keeps failed edits in history without carrying over their activity',()=>{
 const {b,store,worker,dispatch,view}=setup()
 const tray=()=>b.traySnapshot('p')[0]
 const edit={dispatchId:dispatch.id,toolCallId:'edit',label:'Edit',target:'first',state:'err' as const,t0:10,t1:20,diffs:[{path:'first',newText:'a'}]}
 b.tool(worker.id,edit)
 expect(tray().doing).toBe('Edit first')
 store.finishDispatch(dispatch.id,'failed')
 const next=b['claimFollowUp'](worker.id,'Try again')!
 expect(tray().dispatchId).toBe(next.id)
 expect(tray().doing).toBeUndefined()
 expect(tray().events[0]).toMatchObject({dispatchId:dispatch.id,state:'err',changes:{added:1,removed:0}})
 b.tool(worker.id,{dispatchId:next.id,label:'Read',t0:30})
 b.tool(worker.id,{...edit,output:'late failure'})
 expect(tray().doing).toBe('Read')
 expect(view().tools[0].output).toBe('late failure')
})

test('follow-ups project only their own totals and cost, even after late prior usage',()=>{
 const {b,send,store,worker,dispatch,view}=setup()
 const tray=()=>b.traySnapshot('p')[0]
 send('usage_update',{totalTokens:42,cost:{amount:1,currency:'USD'}})
 store.finishDispatch(dispatch.id,'done')
 expect(tray()).toMatchObject({tokens:42,cost:1})
 const next=store.createDispatch({workerId:worker.id,task:'More',followUpOf:dispatch.id})
 expect(tray().tokens).toBeUndefined()
 expect(tray().cost).toBeUndefined()
 expect(tray().activityAt).toBe(next.createdAt)
 b.usage(worker.id,{tokens:9},next.id)
 send('usage_update',{totalTokens:45})
 expect(tray().tokens).toBe(9)
 expect(tray().cost).toBeUndefined()
 expect(view().dispatches[0].usage).toMatchObject({tokens:45,cost:1})
})

test('tray clock follows run start and activity includes tools finishing outside the visible tail',()=>{
 const {b,store,worker,ids}=setup()
 const tray=()=>b.traySnapshot('p')[0]
 store.updateWorker(worker.id,{status:'queued',createdAt:10})
 expect(tray()).toMatchObject({startedAt:10,activityAt:10})
 store.updateWorker(worker.id,{status:'running',startedAt:20})
 expect(tray()).toMatchObject({startedAt:20,activityAt:20})
 const first={...ids,toolCallId:'first',label:'Read',t0:30}
 store.upsertTool(first)
 for(let t0=31;t0<=38;t0++)store.upsertTool({...first,t0,toolCallId:String(t0)})
 expect(tray().activityAt).toBe(38)
 store.upsertTool({...first,state:'ok',t1:40})
 expect(tray().activityAt).toBe(40)
 store.updateWorker(worker.id,{status:'done',settledAt:50})
 expect(tray()).toMatchObject({startedAt:20,activityAt:50,elapsedMs:30})
})

test('zero context is preserved and only provider counts and costs enter their own settled dispatch',()=>{
 const {send,store,dispatch,view,worker,blocks}=setup()
 send('usage_update',{used:0,size:100,contextPct:99})
 expect(view().worker.contextPct).toBe(0)
 expect(providerUsage({used:400,size:500}).tokens).toBeUndefined()
 expect(view().dispatches[0].usage).toBeUndefined()
 store.finishDispatch(dispatch.id,'done')
 const assistantFooters=()=>blocks().filter(n=>n.p?.role==='omp.assistant').flatMap(n=>(n.c??[]).filter(c=>c.p?.role==='omp.turn.usage'))
 expect(blocks().some(n=>n.p?.role==='omp.turn.usage')).toBe(false)
 const first=assistantFooters()[0]!
 expect(first.c).toHaveLength(1)
 expect(first.c?.[0].p?.stopped).toBe(view().dispatches[0].finishedAt!-dispatch.createdAt)
 const next=store.createDispatch({workerId:worker.id,task:'More'})
 const runtime=new AcpWorkerRuntime(worker,broker!,{brokerJsonPath:'',cliPath:'',bunExe:process.execPath})
 runtime.currentDispatch=next.id
 runtime['notification']({params:{update:{sessionUpdate:'usage_update',input_tokens:0,outputTokens:8,totalTokens:8}}})
 runtime['notification']({params:{update:{sessionUpdate:'usage_update',cost:{amount:0,currency:'USD'}}}})
 store.finishDispatch(next.id,'stopped')
 expect(view().dispatches[1].usage).toEqual({inputTokens:0,outputTokens:8,tokens:8,cost:0,currency:'USD'})
 const footers=assistantFooters()
 expect(footers).toHaveLength(2)
 expect(footers[0].c).toHaveLength(1)
 expect(footers[1].c?.slice(1).map(n=>n.p?.text)).toEqual(['0 in · 8 out · 8 tokens','0 USD'])
 expect(flatten(blocks()).some(n=>n.p?.role==='omp.assistant.abort'&&n.p?.text==='Interrupted')).toBe(true)
})

test('auto-compact metadata caps the context size at a positive integer threshold and preserves every other usage shape',()=>{
 const {send,view}=setup()
 const meta=(enabled:unknown,threshold:unknown)=>({claudeCode:{autoCompact:{enabled,threshold}}})
 const pct=(value:any)=>providerUsage(value).contextPct
 expect(pct({used:400,size:1000,_meta:meta(true,500)})).toBe(80)
 expect(pct({used:400,size:1000,_meta:meta(true,2000)})).toBe(40)
 expect(pct({used:400,size:1000,_meta:meta(false,500)})).toBe(40)
 expect(pct({used:400,size:1000,_meta:meta(true,0)})).toBe(40)
 expect(pct({used:400,size:1000,_meta:meta(true,-500)})).toBe(40)
 expect(pct({used:400,size:1000,_meta:meta(true,500.5)})).toBe(40)
 expect(pct({used:400,size:1000,_meta:meta(true,'500')})).toBe(40)
 expect(pct({used:400,size:1000,_meta:meta(1,500)})).toBe(40)
 expect(pct({used:400,size:1000,_meta:{claudeCode:{}}})).toBe(40)
 expect(pct({used:400,size:1000})).toBe(40)
 expect(pct({used:0,size:1000,_meta:meta(true,500)})).toBe(0)
 expect(pct({used:400,_meta:meta(true,500)})).toBeUndefined()
 expect(pct({used:400,contextPct:7,_meta:meta(true,500)})).toBe(7)
 expect(pct({used:400,size:1000,contextPct:7,_meta:meta(true,500)})).toBe(80)
 expect(pct({usage:{used:400,size:1000},_meta:meta(true,500)})).toBe(80)
 expect(providerUsage({used:400,size:1000,_meta:meta(true,500),cost:{amount:1.25,currency:'USD'}})).toMatchObject({contextPct:80,cost:1.25,currency:'USD'})
 send('usage_update',{used:400,size:1000,_meta:meta(true,500)})
 expect(view().worker.contextPct).toBe(80)
 send('usage_update',{used:400,size:1000})
 expect(view().worker.contextPct).toBe(40)
})

test('non-compaction system entries render as plain text so PowerShell variables and paths never parse as LaTeX',()=>{
 const {view,entry}=setup()
 const prompt=`Permission requested: $w='src/app'; $e='C:\\Tools\\enhancer'; $g='F:\\Games\\App\\Bin' ("C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command '$w="src/app"')`
 const transcript=[entry('system',10,prompt),entry('system',20,'Context compaction: kept **summary**')]
 const nodes=workerChatBlocks({...view(),transcript})
 const permission=nodes.find(n=>n.p?.text===prompt)
 expect(permission).toMatchObject({k:'text',p:{text:prompt}})
 expect(nodes.find(n=>n.p?.role==='omp.compaction')?.c?.[0]).toMatchObject({k:'md',p:{text:expect.stringContaining('kept **summary**')}})
})

test('multiline permission system entries render expandable plain sections with exact evidence',()=>{
 const {view,entry}=setup()
 const detail=`$w='src/app'; $e='C:\\Tools\\enhancer'\n("C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command '$w="src/app"')`
 const heading='Permission requested: Run command'
 const requester='Subagent Reviewer asks for approval: Write file'
 const legacy='Permission requested: legacy one-line PowerShell $w'
 const unrelated=`Worker note\n${detail}`
 const transcript=[
  entry('system',10,`${heading}\n${detail}`),
  entry('system',20,`${requester}\n${detail}`),
  entry('system',30,legacy),
  entry('system',40,unrelated),
 ]
 const nodes=workerChatBlocks({...view(),transcript})
 const sections=nodes.filter(n=>n.k==='section')
 expect(sections).toHaveLength(2)
 expect(sections[0]).toMatchObject({p:{head:heading,collapsible:true,collapsed:true},c:[{k:'code',p:{text:detail}}]})
 expect(sections[1]).toMatchObject({p:{head:requester,collapsible:true,collapsed:true},c:[{k:'code',p:{text:detail}}]})
 expect(flatten(sections).some(n=>n.k==='md')).toBe(false)
 expect(flatten(nodes).find(n=>n.p?.text===legacy)).toMatchObject({k:'text',p:{text:legacy}})
 expect(flatten(nodes).find(n=>n.p?.text===unrelated)).toMatchObject({k:'text',p:{text:unrelated}})
})

test('without previews read images keep their original code body and grouping',()=>{
 const {view,tool}=setup()
 const single=workerChatBlocks({...view(),tools:[tool(1,'view_image',{target:'shot.png'})]}).find(n=>n.k==='tool')!
 expect(single.c?.[0]).toMatchObject({k:'code',p:{text:'value 1',path:'shot.png',start:1,numbers:true}})
 const grouped=workerChatBlocks({...view(),tools:[tool(2,'Read',{target:'a.ts'}),tool(3,'view_image',{target:'shot.png'})]})
  .find(n=>n.p?.role==='omp.tool.read')!
 expect(grouped.c?.map(n=>n.p?.head)).toEqual(['a.ts','shot.png'])
})

test('single view_image previews lazily through WorkerReadPreviews with the worktree cwd and keeps the original tool body as fallback',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'worker-fidelity-'))
 try{
  const {store,view,worker,tool}=setup()
  store.updateWorker(worker.id,{worktreePath:dir})
  const loads:string[]=[]
  const published:{id:string;cached:boolean}[]=[]
  const previews=new WorkerReadPreviews({
   load:async path=>{
    loads.push(path)
    if(!path.endsWith('preview.png'))return undefined
    const image:LoadedReadImage={id:'blob-preview',mime:'image/png',bytes:new Uint8Array([1,2,3]),kind:'blob',width:320,height:240,
     name:'preview.png',path,cachedInBlobDir:true}
    return image
   },
   publish:(image,cached)=>published.push({id:image.id,cached}),
   stage:async()=>false,
   refresh:()=>{},
   open:()=>{},
  })
  const snapshot={...view(),tools:[tool(1,'view_image',{target:'shots/preview.png'})]}
  const original=workerChatBlocks(snapshot).find(n=>n.k==='tool')!.c
  const render=()=>{previews.begin(worker.id);return workerChatBlocks(snapshot,false,'acp',true,undefined,previews)}
  const initial=render()
  expect(loads).toEqual([])
  const initialTool=initial.find(n=>n.k==='tool')!
  expect(initialTool.c?.[0]).toMatchObject({k:'button',p:{text:'Show image'}})
  expect(initialTool.c?.[0].p?.actions?.click).toMatch(/^orch\.read\.show=/)
  expect(initialTool.c?.slice(1)).toEqual(original)
  const show=readActions(initial).find(action=>action.startsWith('orch.read.show='))!
  expect(show).toBeDefined()
  expect(previews.handle(show)).toBe(true)
  await settle()
  const shown=render()
  const [image]=expectReadGallery(shown.find(n=>n.k==='tool')!,[0])
  expect(image.p).toMatchObject({role:'omp.reads.image',blob:'blob-preview',w:320,h:240,alt:'preview.png',title:join(dir,'shots','preview.png'),path:join(dir,'shots','preview.png')})
  expect(loads).toEqual([join(dir,'shots','preview.png')])
  expect(published).toEqual([{id:'blob-preview',cached:true}])

  const missing=new WorkerReadPreviews({
   load:async()=>undefined,
   publish:()=>{},
   stage:async()=>false,
   refresh:()=>{},
   open:()=>{},
  })
  const missingSnapshot={...view(),tools:[tool(2,'view_image',{target:'shots/missing.png'})]}
  const missingOriginal=workerChatBlocks(missingSnapshot).find(n=>n.k==='tool')!.c
  const missingRender=()=>{missing.begin(worker.id);return workerChatBlocks(missingSnapshot,false,'acp',true,undefined,missing)}
  const missingInitial=missingRender()
  expect(missingInitial.find(n=>n.k==='tool')?.c?.slice(1)).toEqual(missingOriginal)
  const missingShow=readActions(missingInitial).find(action=>action.startsWith('orch.read.show='))!
  expect(missingShow).toBeDefined()
  expect(missing.handle(missingShow)).toBe(true)
  await settle()
  expect(missingRender().find(n=>n.k==='tool')?.c).toEqual(missingOriginal)
  expect(flatten(missingRender()).some(n=>n.k==='image')).toBe(false)
 }finally{
  rmSync(dir,{recursive:true,force:true})
 }
})

test('mixed read groups preview images while preserving non-image fallback sections in order',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'worker-fidelity-'))
 try{
  const {store,view,worker,tool}=setup()
  store.updateWorker(worker.id,{worktreePath:dir})
  const previews=new WorkerReadPreviews({
   load:async path=>path.endsWith('preview.png')
    ?{id:'blob-mixed',mime:'image/png',bytes:new Uint8Array([4,5]),kind:'blob',width:64,height:32,name:'preview.png',path,cachedInBlobDir:false}
    :undefined,
   publish:()=>{},
   stage:async()=>false,
   refresh:()=>{},
   open:()=>{},
  })
  const tools=[
   tool(1,'Read',{target:'notes.txt'}),
   tool(2,'View Image',{target:'shots/preview.png'}),
   tool(3,'Read',{target:'b.ts'}),
  ]
  const snapshot={...view(),tools}
  const render=()=>{previews.begin(worker.id);return workerChatBlocks(snapshot,false,'acp',true,undefined,previews)}
  const original=workerChatBlocks(snapshot).find(n=>n.p?.role==='omp.tool.read')!.c!
  const initial=render()
  const initialGroup=initial.find(n=>n.p?.role==='omp.tool.read')!
  expect(initialGroup.c?.[0]).toMatchObject({k:'button',p:{text:'Show image'}})
  expect(initialGroup.c?.[0].p?.actions?.click).toMatch(/^orch\.read\.show=/)
  expect(initialGroup.c?.slice(1)).toEqual(original)
  const show=readActions(initial).find(action=>action.startsWith('orch.read.show='))!
  expect(show).toBeDefined()
  expect(previews.handle(show)).toBe(true)
  await settle()
  const group=render().find(n=>n.p?.role==='omp.tool.read')!
  const [image]=expectReadGallery(group,[1])
  const sections=group.c?.filter(n=>n.k==='section'&&n.p?.role==='omp.tool.file')??[]
  expect(sections.map(n=>n.p?.head)).toEqual(['notes.txt','b.ts'])
  expect(sections[0].c?.[0]).toMatchObject({k:'code',p:{text:'value 1',path:'notes.txt',start:1,numbers:true}})
  expect(sections[1].c?.[0]).toMatchObject({k:'code',p:{text:'value 3',path:'b.ts',start:1,numbers:true}})
  expect(sections).toEqual([original[0],original[2]])
  expect(group.c).toContainEqual(original[1].c![0])
  expect(image.p).toMatchObject({role:'omp.reads.image',blob:'blob-mixed',title:join(dir,'shots','preview.png'),path:join(dir,'shots','preview.png')})
 }finally{
  rmSync(dir,{recursive:true,force:true})
 }
})

test('mixed tall, wide and oversized reads preview originals without transcoding and keep text fallbacks',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'worker-fidelity-'))
 try{
  const {store,view,worker,tool}=setup()
  store.updateWorker(worker.id,{worktreePath:dir})
  const png=(width:number,height:number)=>{
   const buf=Buffer.alloc(33)
   Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).copy(buf,0)
   buf.writeUInt32BE(13,8);buf.write('IHDR',12,'ascii')
   buf.writeUInt32BE(width,16);buf.writeUInt32BE(height,20)
   return new Uint8Array(buf)
  }
  const files={
   'tall.png':png(1440,8000),
   'wide.png':png(5000,1000),
   'max.png':png(4097,100),
   'oversized.png':png(16385,100),
  }
  for(const [name,bytes] of Object.entries(files))writeFileSync(join(dir,name),bytes)
  let transcodes=0,loaded=0
  const {promise:allLoaded,resolve:resolveLoaded}=Promise.withResolvers<void>()
  const load=async(path:string)=>{
   const image=await loadReadImagePreview(path,dir,async()=>{transcodes++;return undefined})
   if(++loaded===4)resolveLoaded()
   return image
  }
  const previews=new WorkerReadPreviews({
   load,
   publish:()=>{},
   stage:async()=>false,
   refresh:()=>{},
   open:()=>{},
  })
  const tools=[
   tool(1,'Read',{target:'notes.txt'}),
   tool(2,'View Image',{target:'tall.png'}),
   tool(3,'Read',{target:'wide.png'}),
   tool(4,'Read',{target:'max.png'}),
   tool(5,'Read',{target:'oversized.png'}),
  ]
  const snapshot={...view(),tools}
  const render=()=>{previews.begin(worker.id);return workerChatBlocks(snapshot,false,'acp',true,undefined,previews)}
  const initial=render()
  const show=readActions(initial).find(action=>action.startsWith('orch.read.show='))!
  expect(show).toBeDefined()
  expect(previews.handle(show)).toBe(true)
  await allLoaded
  await settle()
  const shown=render()
  const group=shown.find(n=>n.p?.role==='omp.tool.read')!
  const images=expectReadGallery(group,[1,2,3])
  expect(images.map(n=>[n.p?.alt,n.p?.w,n.p?.h])).toEqual([
   ['tall.png',1440,8000],
   ['wide.png',5000,1000],
   ['max.png',4097,100],
  ])
  expect(images.every(n=>typeof n.p?.blob==='string'&&n.p.blob.length===64)).toBe(true)
  expect(transcodes).toBe(1)
  const sections=group.c?.filter(n=>n.k==='section'&&n.p?.role==='omp.tool.file')??[]
  expect(sections.map(n=>n.p?.head)).toEqual(['notes.txt','oversized.png'])
 }finally{
  rmSync(dir,{recursive:true,force:true})
 }
})

test('shell, failed and running image reads never preview or group as successful reads',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'worker-fidelity-'))
 try{
  const {store,view,worker,tool}=setup()
  store.updateWorker(worker.id,{worktreePath:dir})
  const loads:string[]=[]
  const previews=new WorkerReadPreviews({
   load:async path=>{loads.push(path);return undefined},
   publish:()=>{},
   stage:async()=>false,
   refresh:()=>{},
   open:()=>{},
  })
  const render=(tools:ToolEvent[])=>{previews.begin(worker.id);return workerChatBlocks({...view(),tools},false,'acp',true,undefined,previews)}
  const shell=render([tool(1,'view_image',{kind:'execute',exitCode:0,target:'shots/preview.png',output:'noise'})])
 expect(shell.find(n=>n.k==='tool')?.p?.status).toBe('done')
 expect(flatten(shell).some(n=>n.k==='image')).toBe(false)
 expect(shell.find(n=>n.k==='tool')?.c?.map(n=>n.k)).toEqual(['code','ansi'])
  const broken=render([
   tool(2,'view_image',{state:'err',target:'shots/preview.png'}),
   tool(3,'view_image',{state:'run',target:'shots/preview.png'}),
  ])
  expect(broken.some(n=>n.p?.role==='omp.tool.read')).toBe(false)
  expect(flatten(broken).some(n=>n.k==='image')).toBe(false)
  expect(loads).toEqual([])
  const missing=render([tool(4,'view_image',{target:'shots/preview.png'})])
  const show=readActions(missing).find(action=>action.startsWith('orch.read.show='))!
  expect(show).toBeDefined()
  expect(previews.handle(show)).toBe(true)
  await settle()
  const body=render([tool(4,'view_image',{target:'shots/preview.png'})]).find(n=>n.k==='tool')!.c![0]
  expect(body).toMatchObject({k:'code',p:{text:'value 4',path:'shots/preview.png',start:1,numbers:true}})
  expect(loads).toEqual([join(dir,'shots','preview.png')])
 }finally{
  rmSync(dir,{recursive:true,force:true})
 }
})

function thumbnailFixture(dir:string,surface:'acp'|'omp',loaders:{
 load?:(path:string)=>LoadedReadImage|undefined
 loadThumbnail?:(item:WorkerThumbnail)=>Uint8Array|undefined
}={}){
 const {store,view,worker,tool}=setup()
 store.updateWorker(worker.id,{worktreePath:dir})
 const loads:string[]=[],thumbLoads:{workerId:string;id:string}[]=[]
 const previews=new WorkerReadPreviews({
  load:async path=>{loads.push(path);return loaders.load?.(path)},
  loadThumbnail:async(workerId,item)=>{
   thumbLoads.push({workerId,id:item.id})
   return loaders.loadThumbnail?.(item)
  },
  publish:()=>{},
  stage:async()=>false,
  refresh:()=>{},
  open:()=>{},
 })
 const imageTool=(id:number,rel:string,text?:string,overrides:Partial<ToolEvent>={})=>{
  const link={type:'resource_link',name:rel,uri:rel}
  return tool(id,'View Image '+rel,{
   kind:'read',target:rel,files:[rel],locations:[{path:rel}],
   content:[
    {type:'content',content:link},
    ...(text?[{type:'content',content:{type:'text',text}}]:[]),
   ],
   output:JSON.stringify(link)+(text?'\n'+text:''),
   ...overrides,
  })
 }
 const render=(tools:ToolEvent[])=>{
  previews.begin(worker.id)
  return workerChatBlocks({...view(),tools},false,surface,true,undefined,previews)
 }
 return {worker,tool,loads,thumbLoads,previews,imageTool,render,flush:()=>settle(16)}
}

function thumbnailTest(name:string,run:(dir:string,surface:'acp'|'omp')=>Promise<void>){
 test.each(['acp','omp'] as const)(name,async surface=>{
  const dir=mkdtempSync(join(tmpdir(),'worker-fidelity-'))
  try{await run(dir,surface)}finally{rmSync(dir,{recursive:true,force:true})}
 })
}

thumbnailTest('%s auto-loads single and grouped thumbnail reads with original dimensions and sanitized details',async(dir,surface)=>{
  const bytes=new Map<string,Uint8Array>()
  const {worker,tool,loads,thumbLoads,imageTool,render,flush}=thumbnailFixture(dir,surface,{
   loadThumbnail:item=>bytes.get(item.id),
  })
  const thumb=(rel:string,width:number,height:number,raw:Uint8Array):WorkerThumbnail=>{
   const id=createHash('sha256').update(raw).digest('hex')
   bytes.set(id,raw)
   return {id,mime:'image/png',width,height,sourceHash:'source-'+id.slice(0,12),path:join(dir,...rel.split('/'))}
  }
  const single=thumb('shots/single.png',1600,900,new Uint8Array([1,2,3]))
  const grouped=thumb('shots/grouped.png',640,480,new Uint8Array([4,5,6]))
  const singleTool=imageTool(1,'shots/single.png','detail 1',{thumbnail:single})
  const pending=render([singleTool])
  expect(JSON.stringify(pending)).not.toContain('resource_link')
  expect(flatten(pending).some(n=>n.k==='code'&&n.p?.text==='detail 1'&&n.p?.path==='shots/single.png')).toBe(true)
  await flush()
  const singleReady=render([singleTool])
  const singleNode=singleReady.find(n=>n.k==='tool')!
  expect(singleNode.p).toMatchObject({status:'done',took:5,collapsed:true})
  expect(singleNode.p?.preview).toBeUndefined()
  const [singleImage]=expectReadGallery(singleNode,[0])
  expect(singleImage.p?.hovercard.c[0].p.blob).toBe(single.id)
  expect(singleImage.p).toMatchObject({role:'omp.reads.image',blob:single.id,w:1600,h:900,alt:'single.png (preview only)',title:single.path,path:single.path})
  expect(singleImage.c?.[0].p?.text).toBe('single.png · 1600×900 · preview only')
  expect(flatten(singleReady).filter(n=>n.k==='image')).toHaveLength(1)
  expect(flatten(singleReady).some(n=>n.k==='code'&&n.p?.text==='detail 1'&&n.p?.path==='shots/single.png')).toBe(true)
  expect(JSON.stringify(singleReady)).not.toContain('resource_link')
  expect(loads).toEqual([])
  expect(thumbLoads).toContainEqual({workerId:worker.id,id:single.id})

  thumbLoads.length=0
  const groupTools=[
   tool(2,'Read',{target:'notes.txt',output:'notes body'}),
   imageTool(3,'shots/grouped.png','detail 3',{thumbnail:grouped}),
   tool(4,'Read',{target:'b.ts',output:'b body'}),
  ]
  render(groupTools)
  await flush()
  const groupedReady=render(groupTools)
  const group=groupedReady.find(n=>n.p?.role==='omp.tool.read')!
  expect(group.p).toMatchObject({status:'done',collapsed:true})
  expect(group.p?.preview).toBeUndefined()
  const [groupImage]=expectReadGallery(group,[1])
  expect(groupImage.p?.hovercard.c[0].p.blob).toBe(grouped.id)
  expect(groupImage.p).toMatchObject({role:'omp.reads.image',blob:grouped.id,w:640,h:480,alt:'grouped.png (preview only)',title:grouped.path,path:grouped.path})
  expect(groupImage.c?.[0].p?.text).toBe('grouped.png · 640×480 · preview only')
  const sections=group.c?.filter(n=>n.k==='section'&&n.p?.role==='omp.tool.file')??[]
  expect(sections.map(n=>n.p?.head)).toEqual(['notes.txt','b.ts'])
  expect(flatten(group.c??[]).filter(n=>n.k==='image')).toHaveLength(1)
  const texts=flatten(group.c??[]).map(n=>n.p?.text).filter((value):value is string=>typeof value==='string').join('\n')
  expect(texts).toContain('notes body')
  expect(texts).toContain('b body')
  expect(texts).toContain('detail 3')
  expect(JSON.stringify(group)).not.toContain('resource_link')
  expect(loads).toEqual([])
})

thumbnailTest('%s keeps sanitized thumbnail fallback when bytes are unavailable and preserves failed and running reads',async(dir,surface)=>{
  const {tool,loads,thumbLoads,imageTool,render,flush}=thumbnailFixture(dir,surface)
  const missing:WorkerThumbnail={id:createHash('sha256').update(new Uint8Array([7,8,9])).digest('hex'),mime:'image/png',width:800,height:600,sourceHash:'missing-source',path:join(dir,'shots','missing.png')}
  const read=(id:number,rel:string,overrides:Partial<ToolEvent>={})=>imageTool(id,rel,'fallback '+id,{thumbnail:missing,...overrides})
  const single=read(1,'shots/missing.png')
  render([single])
  await flush()
  const singleOut=render([single])
  const singleNode=singleOut.find(n=>n.k==='tool')!
  expect(singleNode.p).toMatchObject({status:'done',took:5})
  expect(flatten(singleNode.c??[]).some(n=>n.k==='code'&&n.p?.text==='fallback 1'&&n.p?.path==='shots/missing.png')).toBe(true)
  expect(flatten(singleOut).some(n=>n.k==='image')).toBe(false)
  expect(JSON.stringify(singleOut)).not.toContain('resource_link')
  render([single])
  await flush()
  render([single])
  expect(thumbLoads).toHaveLength(1)

  const groupTools=[
   tool(2,'Read',{target:'notes.txt',output:'notes body'}),
   read(3,'shots/missing.png'),
   tool(4,'Read',{target:'b.ts',output:'b body'}),
  ]
  render(groupTools)
  await flush()
  const grouped=render(groupTools)
  const group=grouped.find(n=>n.p?.role==='omp.tool.read')!
  const sections=group.c?.filter(n=>n.k==='section'&&n.p?.role==='omp.tool.file')??[]
  expect(sections.map(n=>n.p?.head)).toEqual(['notes.txt','shots/missing.png','b.ts'])
  expect(flatten(group.c??[]).some(n=>n.k==='image')).toBe(false)
  expect(JSON.stringify(group)).not.toContain('resource_link')
  expect(flatten(group.c??[]).some(n=>n.k==='code'&&n.p?.text==='fallback 3')).toBe(true)

  const bare=imageTool(7,'shots/bare.png',undefined,{thumbnail:missing})
  const bareOut=render([bare])
  expect(flatten(bareOut).map(n=>n.p?.text).filter((value):value is string=>typeof value==='string')).toContain('shots/bare.png')
  expect(flatten(bareOut).some(n=>n.k==='image')).toBe(false)
  expect(JSON.stringify(bareOut)).not.toContain('resource_link')

  const before=thumbLoads.length
  const failed=read(5,'shots/failed.png',{state:'err',output:'read failed',content:[{type:'content',content:{type:'text',text:'read failed'}}]})
  const running=read(6,'shots/running.png',{state:'run',t1:undefined,output:'reading'})
  const broken=render([failed,running])
  await flush()
  expect(thumbLoads).toHaveLength(before)
  expect(loads).toEqual([])
  expect(flatten(broken).some(n=>n.k==='image')).toBe(false)
  const failedNode=broken.find(n=>n.id.endsWith('.tool.5'))!
  expect(failedNode.p).toMatchObject({status:'error',took:5})
  expect(failedNode.c?.[0]).toMatchObject({k:'code',p:{text:'read failed'}})
  const runningNode=broken.find(n=>n.id.endsWith('.tool.6'))!
  expect(runningNode.p).toMatchObject({status:'running',preview:'children'})
  expect(runningNode.p?.took).toBeUndefined()
  expect(runningNode.p?.age).toBeGreaterThanOrEqual(0)
  expect(JSON.stringify(broken)).not.toContain('resource_link')
})

thumbnailTest('%s keeps thumbnail-free reads on the lazy Show path when loadThumbnail is available',async(dir,surface)=>{
  const {loads,thumbLoads,previews,imageTool,render,flush}=thumbnailFixture(dir,surface,{
   load:path=>path.endsWith('legacy.png')
    ?{id:'blob-legacy',mime:'image/png',bytes:new Uint8Array([1]),kind:'blob',width:320,height:240,name:'legacy.png',path,cachedInBlobDir:false}
    :undefined,
  })
  const legacy=imageTool(1,'shots/legacy.png',undefined,{output:'legacy text'})
  const initial=render([legacy])
  const initialTool=initial.find(n=>n.k==='tool')!
  expect(initialTool.c?.[0]).toMatchObject({k:'button',p:{text:'Show image'}})
  expect(initialTool.c?.[0].p?.actions?.click).toMatch(/^orch\.read\.show=/)
  expect(flatten(initial).some(n=>n.k==='image')).toBe(false)
  expect(thumbLoads).toHaveLength(0)
  expect(loads).toEqual([])
  const show=readActions(initial).find(action=>action.startsWith('orch.read.show='))!
  expect(previews.handle(show)).toBe(true)
  await flush()
  const shown=render([legacy])
  const [image]=expectReadGallery(shown.find(n=>n.k==='tool')!,[0])
  expect(flatten(shown).some(n=>n.p?.text==='legacy text')).toBe(true)
  expect(image.p).toMatchObject({role:'omp.reads.image',blob:'blob-legacy',w:320,h:240,title:join(dir,'shots','legacy.png'),path:join(dir,'shots','legacy.png')})
  expect(loads).toEqual([join(dir,'shots','legacy.png')])
  expect(thumbLoads).toHaveLength(0)
})

test('workerReview only reads guardian reviews and preserves explicit and legacy fields without proximity state',()=>{
 const base={workerId:'w',dispatchId:'d',label:'Guardian Review',state:'ok' as const,t0:1,t1:2}
 const lines='Status: Approved\nAction: agent curl x\nRisk: low\nAuthorization: user approved\nRationale: ok'
 const legacy={...base,toolCallId:'guardian_assessment:rev_01',kind:'think',
  rawOutput:{reviewId:'rev_01',review:{status:'approved',riskLevel:'low',rationale:'ok'}},
  content:[{type:'content',content:{type:'text',text:lines}}],output:lines}
 expect(workerReview(legacy)).toEqual({action:'agent curl x',status:'approved',risk:'low',authorization:'user approved',rationale:'ok'})
 expect(workerReview({...base,label:'Guardian Review',output:lines})).toEqual({action:'agent curl x',status:'approved',risk:'low',authorization:'user approved',rationale:'ok'})
 expect(workerReview({...base,toolCallId:'guardian_assessment:rev_02',rawInput:{action:{type:'command',command:['curl','x']}},output:lines} as ToolEvent)).toEqual({action:'curl x',status:'approved',risk:'low',authorization:'user approved',rationale:'ok'})
 expect(workerReview({...base,label:'Read',output:lines})).toBeUndefined()
 expect(workerReview({...base,label:'Guardian Review',output:'prefix Status: Approved\nnote'})).toBeUndefined()
 expect(workerReview({...base,toolCallId:'guardian_assessment:rev_03',rawOutput:{review:{status:'approved'}}})).toEqual({status:'approved'})
 expect(workerReview({...base,toolCallId:'guardian_assessment:rev_04',output:'unstructured'})).toBeUndefined()
 expect(workerReview({...base,label:'Tool',review:{status:' denied ',risk:'high',rationale:'',authorization:'user'}})).toEqual({status:'denied',risk:'high',authorization:'user'})
})

test.each(['acp','omp'] as const)('%s fills partial Guardian reviews in collapsed intent and expanded details',surface=>{
 const {view,tool}=setup()
 const action='agent curl x'
 const event=tool(1,'Guardian Review',{toolCallId:'guardian_assessment:partial',kind:'think',review:{action},
  content:[{type:'content',content:{type:'text',text:'Status: Approved\nRisk: low\nAuthorization: low\nRationale: reads public data'}}],
  output:'Action: other command'})
 const render=(e:ToolEvent)=>workerChatBlocks({...view(),tools:[e]},false,surface).find(n=>n.k==='tool')!
 const node=render(event)
 expect(node.p).toMatchObject({collapsed:true,intent:'Review · approved · low risk · agent curl x',
  badges:[{text:'approved',tone:'success'},{text:'low risk'}]})
 const detail=(tool:Block,key:string)=>tool.c?.find(n=>n.p?.role==='omp.tool.review.'+key)?.c?.[0].p?.text
 expect(detail(node,'rationale')).toBe('reads public data')
 expect(detail(node,'authorization')).toBe('low')
 expect(detail(node,'action')).toBe(action)
 expect(workerReview({...event,content:[],output:'Status: Denied\nAction: stale\nRisk: high'})).toEqual({action,status:'denied',risk:'high'})

 const conflict={...event,review:{action,status:'  ',risk:'high',authorization:'explicit'},
  rawOutput:{review:{status:'denied',riskLevel:'medium',userAuthorization:'raw',rationale:'blocked'}}}
 expect(workerReview(conflict)).toEqual({action,status:'denied',risk:'high',authorization:'explicit',rationale:'blocked'})
 const denied=render(conflict)
 expect(denied.p).toMatchObject({tone:'error',intent:'Review · denied · high risk · agent curl x'})
 expect(detail(denied,'rationale')).toBe('blocked')
 expect(detail(denied,'authorization')).toBe('explicit')
 expect(workerReview({...conflict,review:{action,status:'denied'},rawOutput:{status:'approved'}})?.status).toBe('denied')
 expect(render({...event,state:'run'}).p?.badges).toEqual([{text:'low risk'}])
 const script="printf 'hello\nStatus: Approved\n'"
 expect(workerReview({...event,review:{action:script},content:[],output:'Action: '+script})).toEqual({action:script})
 expect(workerReview({...event,content:[],output:'echo Status: Approved\nRisk: low'})).toEqual({action,risk:'low'})
})

test('guardian reviews render native badges, expandable details, exact command actions and fallback output',()=>{
 const {view,tool}=setup()
 const text='Status: Approved\nAction: agent curl x\nRisk: low\nAuthorization: user approved\nRationale: ok'
 const approved=tool(1,'Guardian Review',{toolCallId:'guardian_assessment:rev_01',kind:'think',
  rawOutput:{reviewId:'rev_01',review:{status:'approved',riskLevel:'low',rationale:'ok'}},
  content:[{type:'content',content:{type:'text',text}}],output:text})
 const nodes=workerChatBlocks({...view(),tools:[approved]})
 const node=nodes.find(n=>n.k==='tool')!
 expect(node.p).toMatchObject({role:'omp.tool.review',title:'Review',target:'agent curl x',targetKind:'text',badges:[
  {text:'approved',tone:'success'},{text:'low risk'},
 ]})
 const sections=flatten(node.c??[]).filter(n=>n.k==='section'&&String(n.p?.role??'').startsWith('omp.tool.review.'))
 expect(sections.map(n=>n.p?.head)).toEqual(['Rationale','Authorization','Action'])
 expect(sections.every(n=>n.p?.collapsible&&n.p?.collapsed)).toBe(true)
 expect(flatten(node.c??[]).some(n=>n.k==='md'&&n.p?.text==='ok')).toBe(true)
 expect(flatten(node.c??[]).some(n=>n.p?.text==='user approved')).toBe(true)
 expect(flatten(node.c??[]).some(n=>n.k==='code'&&n.p?.text===text)).toBe(true)

 const commandEvent={...tool(2,'Guardian Review',{toolCallId:'guardian_assessment:rev_02',kind:'think',state:'err',
  rawOutput:{review:{status:'denied',riskLevel:'high',rationale:'blocked'}},
  output:'Status: Denied\nAction: agent curl x\nRisk: high\nRationale: blocked'}),rawInput:{action:{type:'command',command:'curl  x'}}} as unknown as ToolEvent
 const [commandNode]=workerChatBlocks({...view(),tools:[commandEvent]}).filter(n=>n.k==='tool')
 expect(commandNode.p).toMatchObject({role:'omp.tool.review',title:'Review',target:'curl  x',targetKind:'command',command:'curl  x',lang:'bash',tone:'error',badges:[
  {text:'denied',tone:'error'},{text:'high risk',tone:'error'},
 ]})

 const running=tool(3,'Guardian Review',{toolCallId:'guardian_assessment:rev_03',kind:'think',state:'run',t1:undefined,
  rawOutput:{review:{status:'approved',riskLevel:'low'}},output:'Status: Approved\nRisk: low'})
 const [runningNode]=workerChatBlocks({...view(),tools:[running]}).filter(n=>n.k==='tool')
 expect(runningNode.p?.badges).toEqual([{text:'low risk'}])

 const unknown=tool(4,'Guardian Review',{toolCallId:'guardian_assessment:rev_04',kind:'think',
  rawOutput:{review:{status:'pending',riskLevel:'extreme'}},output:'Status: Pending\nRisk: extreme'})
 const [unknownNode]=workerChatBlocks({...view(),tools:[unknown]}).filter(n=>n.k==='tool')
 expect(unknownNode.p?.badges).toBeUndefined()

 const plain=tool(5,'Guardian Review',{toolCallId:'guardian_assessment:rev_05',kind:'think',output:'unstructured note'})
 const [plainNode]=workerChatBlocks({...view(),tools:[plain]}).filter(n=>n.k==='tool')
 expect(plainNode.p?.role).toBeUndefined()
 expect(plainNode.p?.title).toBe('Guardian Review')
 expect(flatten(plainNode.c??[]).some(n=>n.k==='code'&&n.p?.text==='unstructured note')).toBe(true)

 const read=tool(6,'Read',{target:'notes.txt',output:text,content:[{type:'content',content:{type:'text',text}}]})
 const [readNode]=workerChatBlocks({...view(),tools:[read]}).filter(n=>n.k==='tool')
 expect(readNode.p?.role).toBeUndefined()
 expect(readNode.p?.badges).toBeUndefined()
 expect(flatten(readNode.c??[]).some(n=>n.k==='code'&&n.p?.text===text)).toBe(true)
})

test('read groups use shortest distinguishing names, dedup head names, cap at three and keep rows',()=>{
 const {view,tool}=setup()
 const group=(tools:ToolEvent[])=>workerChatBlocks({...view(),tools}).find(n=>n.p?.role==='omp.tool.read')!
 const distinguish=group([
  tool(1,'Read',{target:'src/index.ts'}),
  tool(2,'Read',{target:'test/index.ts'}),
  tool(3,'Read',{target:'src/other.ts'}),
 ])
 expect(distinguish.p?.target).toBe('src/index.ts, test/index.ts, other.ts')
 expect(distinguish.c?.map(n=>n.p?.head)).toEqual(['src/index.ts','test/index.ts','src/other.ts'])

 const duplicate=group([
  tool(1,'Read',{target:'src/a.ts'}),
  tool(2,'Read',{target:'src/a.ts'}),
  tool(3,'Read',{target:'src/b.ts'}),
 ])
 expect(duplicate.p?.target).toBe('a.ts, b.ts')
 expect(duplicate.c?.filter(n=>n.k==='section'&&n.p?.role==='omp.tool.file')).toHaveLength(3)

 const many=group(['a.ts','b.ts','c.ts','d.ts','e.ts'].map((target,i)=>tool(i+1,'Read',{target:'src/'+target})))
 expect(many.p?.target).toBe('a.ts, b.ts, c.ts, 2 more files')
 expect(many.c?.filter(n=>n.k==='section'&&n.p?.role==='omp.tool.file')).toHaveLength(5)
})

test('shell bodies expand the exact captured command with syntax, ANSI output, timing, exit and truncation',()=>{
 const {view,tool}=setup()
 const output='\x1b[31mfailed\x1b[0m'
 const [shell]=workerChatBlocks({...view(),tools:[
  tool(1,'Inspect changes',{kind:'execute',target:'bun  test',output,exitCode:1,state:'err'}),
 ]}).filter(n=>n.k==='tool')
 expect(shell.p).toMatchObject({intent:'Inspect changes',command:'bun  test',targetKind:'command',exit:1,status:'error',took:5})
 expect(shell.c).toMatchObject([
  {k:'code',p:{text:'bun  test',lang:'bash',role:'omp.tool.bash.command',preview:{lines:6}}},
  {k:'ansi',p:{text:output,follow:false,role:'omp.tool.bash.output',preview:{lines:8}}},
 ])
 const [powershell]=workerChatBlocks({...view(),tools:[
  tool(2,'Shell',{kind:'execute',target:'powershell -Command "Get-ChildItem"',output:'ok'}),
 ]}).filter(n=>n.k==='tool')
 expect(powershell.p).toMatchObject({command:'powershell -Command "Get-ChildItem"',target:'Get-ChildItem',targetKind:'command'})
 expect(powershell.c?.[0]).toMatchObject({k:'code',p:{text:'powershell -Command "Get-ChildItem"',lang:'powershell'}})
 const [truncated]=workerChatBlocks({...view(),tools:[
  tool(3,'Bash',{kind:'execute',target:'echo '+ 'x'.repeat(20),output:'done',commandTruncated:true}),
 ]}).filter(n=>n.k==='tool')
 expect(truncated.p).toMatchObject({commandTruncated:true})
 expect(truncated.p?.badges).toContainEqual({text:'Command truncated',tone:'warning'})
 expect(truncated.c?.[0]).toMatchObject({k:'code',p:{truncated:true}})
 const [running]=workerChatBlocks({...view(),tools:[
  tool(4,'Bash',{kind:'execute',target:'bun test',state:'run',t1:undefined,output:'live'}),
 ]}).filter(n=>n.k==='tool')
 expect(running.p?.took).toBeUndefined()
 expect(running.p?.age).toBeGreaterThanOrEqual(0)
 expect(running.c?.[1]).toMatchObject({k:'ansi',p:{follow:true}})
})
