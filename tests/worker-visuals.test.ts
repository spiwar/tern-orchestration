import {afterEach,expect,test} from 'bun:test'
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {loadEmojiPack} from '../src/emoji-pack'
import {markdownEmoji,withTemplate} from './helpers/emoji-template'
import {updateView,type ViewNode} from '../src/fleet-chrome'
import {workerChatBlocks} from '../src/tsp-proxy'
import type {QueuedWorkerMessage,TranscriptEntry,ToolEvent,WorkerView} from '../src/types'
import type {WidgetSpec} from '../src/widget-nodes'
import {decorateWorkerReplies} from '../src/worker-visuals'

const dirs:string[]=[]
function tempDir(){
 const dir=mkdtempSync(join(tmpdir(),'tern-worker-visuals-'))
 dirs.push(dir)
 return dir
}
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})

function workerView(patch:{worker?:Partial<WorkerView['worker']>;dispatches?:WorkerView['dispatches'];transcript?:TranscriptEntry[];tools?:ToolEvent[];queuedMessages?:QueuedWorkerMessage[]}={}):WorkerView{
 const id='w_visual'
 const worker:WorkerView['worker']={id,name:'Visual',agent:'codex',status:'done',windowKey:'w',pane:'p',cwd:'/repo',worktreePath:'/repo/.worktrees/wt1',mode:'auto',dismissed:false,createdAt:1,updatedAt:2,settledAt:3,toolCount:0,filesModified:[],task:'Task'}
 return {
  worker:{...worker,...patch.worker},
  dispatches:patch.dispatches??[{id:'d1',workerId:id,task:'Task',status:'done',createdAt:1,finishedAt:2,reported:false}],
  tools:patch.tools??[],
  transcript:patch.transcript??[],
  queuedMessages:patch.queuedMessages,
 }
}
function entry(kind:TranscriptEntry['kind'],text:string,id=1,extra:Partial<TranscriptEntry>={}):TranscriptEntry{
 return {id,workerId:'w_visual',dispatchId:'d1',kind,text,createdAt:id,...extra}
}
function all(nodes:ViewNode[]):ViewNode[]{
 return nodes.flatMap(node=>[node,...all(node.c??[])])
}
test('streaming worker replies use the launcher template before settlement',()=>{
 const dir=tempDir(),bytes=Buffer.from('89504e470d0a1a0a','hex')
 writeFileSync(join(dir,'gigachad.png'),bytes)
 const pack=withTemplate(dir,()=>loadEmojiPack(dir))
 for(const stream of [true,false]){
  const child={id:'body',k:'md',p:{stream,text:'ok :gigachad:'}}
  decorateWorkerReplies([{id:'reply',k:'col',p:{role:'omp.assistant'},c:[child]}],dir,true,pack)
  expect(child.p.text).toBe('ok '+markdownEmoji(bytes,'png'))
 }
})

test('worker chat decorates only direct assistant prose and the latest fallback while preserving transcript and worktree cwd',()=>{
 const dir=tempDir(),bytes=Buffer.from('89504e470d0a1a0a','hex')
 writeFileSync(join(dir,'gigachad.png'),bytes)
 const pack=withTemplate(dir,()=>loadEmojiPack(dir)),tag=markdownEmoji(bytes,'png'),worktree='/repo/.worktrees/wt1'
 const rawMessage=`:gigachad:\n<iframe src="https://example.org/demo" title="Compare" height="800"></iframe>\nAfter`
 const rawThought=`:gigachad:\n<iframe src="https://example.org/thought"></iframe>`
 const rawTask=`:gigachad:\n<iframe src="https://example.org/task"></iframe>`
 const rawReport=`:gigachad:\n<iframe src="https://example.org/report"></iframe>`
 const rawQueued=`:gigachad:\n<iframe src="https://example.org/queued"></iframe>`
 const rawTool=`:gigachad:\n<iframe src="https://example.org/tool"></iframe>`
 const transcript=[
  entry('message',rawMessage,1),
  entry('thought',rawThought,2),
  entry('system','Permission requested: <iframe src="https://example.org/system"></iframe> :gigachad:',3),
  entry('report',rawReport,4,{report:{files_modified:['a.ts'],report_path:'report.md'}}),
 ]
 const view=workerView({
  dispatches:[{id:'d1',workerId:'w_visual',task:rawTask,status:'done',createdAt:1,finishedAt:2,reported:true}],
  transcript,
  tools:[{workerId:'w_visual',dispatchId:'d1',id:1,label:'Run',kind:'execute',state:'ok',t0:2,t1:3,target:'cmd',output:rawTool}],
  queuedMessages:[{id:'q1',workerId:'w_visual',task:rawQueued,status:'queued',createdAt:3}],
 })
 const blocks=workerChatBlocks(view),root='orch.chat.w_visual.d1'
 decorateWorkerReplies(blocks,worktree,true,pack)
 const nodes=all(blocks),byId=new Map(nodes.map(node=>[node.id,node]))
 const message=byId.get(root+'.entry.1')!
 expect(message.c?.some(node=>node.k==='web'&&node.p?.url==='https://example.org/demo'&&node.p?.h===800)).toBe(true)
 expect(message.c?.some(node=>node.k==='col')).toBe(false)
 expect(message.c?.filter(node=>node.k==='md').map(node=>node.p?.text).join('')).toContain(tag)
 expect(message.c?.filter(node=>node.k==='md').every(node=>node.p?.cwd===worktree)).toBe(true)
 expect(byId.get(root+'.entry.2.text')?.p?.text).toBe(rawThought)
 expect(byId.get(root+'.task')?.p?.text).toBe(rawTask)
 expect(byId.get(root+'.summary')?.p?.text).toBe(rawReport)
 expect(byId.get('orch.chat.w_visual.queued.q1.text')?.p?.text).toBe(rawQueued)
 expect(nodes.find(node=>node.p?.text===rawTool)).toBeDefined()
 expect(nodes.some(node=>node.k==='web'&&node.p?.url?.includes('/thought'))).toBe(false)
 expect(nodes.some(node=>node.k==='web'&&node.p?.url?.includes('/task'))).toBe(false)
 expect(nodes.some(node=>node.k==='web'&&node.p?.url?.includes('/report'))).toBe(false)
 expect(nodes.some(node=>node.k==='web'&&node.p?.url?.includes('/queued'))).toBe(false)
 expect(nodes.some(node=>node.k==='web'&&node.p?.url?.includes('/tool'))).toBe(false)
 expect(transcript.map(item=>item.text)).toEqual([rawMessage,rawThought,'Permission requested: <iframe src="https://example.org/system"></iframe> :gigachad:',rawReport])
})

test('latest fallback output gets emoji and inline pages when a dispatch has no message entry',()=>{
 const dir=tempDir(),bytes=Buffer.from('89504e470d0a1a0a','hex')
 writeFileSync(join(dir,'gigachad.png'),bytes)
 const pack=withTemplate(dir,()=>loadEmojiPack(dir)),tag=markdownEmoji(bytes,'png'),worktree='/repo/.worktrees/wt1'
 const raw=`:gigachad:\n<iframe src="https://example.org/fallback" title="Fallback"></iframe>\nDone`
 const blocks=workerChatBlocks(workerView({worker:{output:raw}}))
 decorateWorkerReplies(blocks,worktree,true,pack)
 const reply=blocks.find(node=>node.id==='orch.chat.w_visual.d1.reply')!
 expect(reply.c?.some(node=>node.k==='web'&&node.p?.url==='https://example.org/fallback')).toBe(true)
 expect(reply.c?.filter(node=>node.k==='md').map(node=>node.p?.text).join('')).toContain(tag)
 expect(reply.c?.filter(node=>node.k==='md').every(node=>node.p?.cwd===worktree)).toBe(true)
})

test('streaming emits safe links, final embeds once, and stable ids keep incremental diffs append-only',()=>{
 const raw='Before\n<iframe src="https://example.org/demo" title="Compare" height="800"></iframe>\nAfter'
 const make=(text:string,stream:boolean):ViewNode[]=>[{
  id:'reply',k:'col',p:{role:'omp.assistant',chatPart:'reply'},
  c:[{id:'msg',k:'md',p:{text,cwd:'/worktree',...(stream?{stream:true}:{})}}],
 }]
 const streaming=make(raw,true)
 decorateWorkerReplies(streaming,'/worktree',true,undefined)
 const live=streaming[0].c!
 expect(live.some(node=>node.k==='web')).toBe(false)
 expect(live.some(node=>node.k==='md'&&node.p?.text.includes('https://example.org/demo'))).toBe(true)
 expect(live.every(node=>node.p?.stream===true)).toBe(true)
 const old=structuredClone(streaming)
 const final=make(raw,false)
 decorateWorkerReplies(final,'/worktree',true,undefined)
 const settled=final[0].c!
 const web=settled.find(node=>node.k==='web')!
 expect(web.p).toEqual({url:'https://example.org/demo',title:'Compare',h:800})
 const ids=settled.map(node=>node.id)
 expect(ids).toHaveLength(3)
 expect(ids[0].startsWith('msg.')&&ids[2].startsWith('msg.')).toBe(true)
 expect(settled.filter(node=>node.k==='md').every(node=>!node.p?.stream&&node.p?.cwd==='/worktree')).toBe(true)
 const ops:unknown[][]=[]
 updateView(ops,old[0],final[0])
 expect(ops).toContainEqual(['add',web.id,'reply',ids[2],web])
 expect(ops.some(op=>op[0]==='del'&&(op[1]===ids[0]||op[1]===ids[2]))).toBe(false)
 const repeated=structuredClone(final)
 decorateWorkerReplies(repeated,'/worktree',true,undefined)
 expect(repeated[0].c?.map(node=>node.id)).toEqual(ids)
 const appended=make(raw+' tail',false)
 decorateWorkerReplies(appended,'/worktree',true,undefined)
 const diff:unknown[][]=[]
 updateView(diff,structuredClone(final[0]),appended[0])
 expect(diff).toContainEqual(['text',ids[2],'append',' tail'])
})

test('web=false and TERN_ORCH_EMBEDS=0 fall back to escaped markdown links instead of live web nodes',()=>{
 const raw='<iframe src="https://example.org/demo" title="Compare"></iframe>'
 const blocks=():ViewNode[]=>[{id:'reply',k:'col',p:{role:'omp.assistant',chatPart:'reply'},c:[{id:'msg',k:'md',p:{text:raw}}]}]
 const previous=process.env.TERN_ORCH_EMBEDS
 try{
  delete process.env.TERN_ORCH_EMBEDS
  const unsupported=blocks()
  decorateWorkerReplies(unsupported,'/worktree',false,undefined)
  expect(unsupported[0].c?.some(node=>node.k==='web')).toBe(false)
  expect(unsupported[0].c?.map(node=>node.p?.text??'').join('')).toContain('https://example.org/demo')
  expect(unsupported[0].c?.map(node=>node.p?.text??'').join('')).not.toContain('<iframe')
  process.env.TERN_ORCH_EMBEDS='0'
  const optedOut=blocks()
  decorateWorkerReplies(optedOut,'/worktree',true,undefined)
  expect(optedOut[0].c?.some(node=>node.k==='web')).toBe(false)
  expect(optedOut[0].c?.map(node=>node.p?.text??'').join('')).toContain('https://example.org/demo')
  expect(optedOut[0].c?.map(node=>node.p?.text??'').join('')).not.toContain('<iframe')
 }finally{
  if(previous===undefined)delete process.env.TERN_ORCH_EMBEDS
  else process.env.TERN_ORCH_EMBEDS=previous
 }
})

test('worker worktree resolves local pages anywhere and missing cwd keeps absolute pages',()=>{
 const root=tempDir(),work=join(root,'work'),page=join(work,'page.html'),outside=join(root,'outside.htm')
 mkdirSync(work)
 writeFileSync(page,'<title>Local</title>')
 writeFileSync(outside,'<title>Outside</title>')
 const realPage=realpathSync(page),realOutside=realpathSync(outside)
 const raw='<iframe src="page.html" title="Local" height="360"></iframe>\n<iframe src="../outside.htm" title="Outside"></iframe>'
 const blocks=workerChatBlocks(workerView({
  worker:{cwd:root,worktreePath:work},
  transcript:[entry('message',raw,1)],
  dispatches:[{id:'d1',workerId:'w_visual',task:'Task',status:'done',createdAt:1,finishedAt:2,reported:false}],
 }))
 decorateWorkerReplies(blocks,work,true,undefined)
 const nodes=all(blocks)
 const webs=nodes.filter(node=>node.k==='web')
 expect(webs.map(node=>node.p)).toEqual([
  {url:pathToFileURL(realPage).href,title:'Local',h:360},
  {url:pathToFileURL(realOutside).href,title:'Outside'},
 ])
 expect(nodes.filter(node=>node.k==='md'&&node.id.startsWith('orch.chat.w_visual.d1.entry.1.text.')).every(node=>node.p?.cwd===work)).toBe(true)

 const remote='https://example.org/remote'
 const missing:ViewNode[]=[{id:'reply',k:'col',p:{role:'omp.assistant',chatPart:'reply'},c:[{
  id:'msg',k:'md',p:{text:`<iframe src="${remote}"></iframe>\n<iframe src="page.html"></iframe>\n<iframe src="${pathToFileURL(realPage).href}"></iframe>`},
 }]}]
 decorateWorkerReplies(missing,undefined,true,undefined)
 const missingWebs=all(missing).filter(node=>node.k==='web')
 expect(missingWebs.map(node=>node.p)).toEqual([{url:remote},{url:pathToFileURL(realPage).href}])
 expect(all(missing).filter(node=>node.k==='md').every(node=>node.p?.cwd===undefined)).toBe(true)
 expect(all(missing).map(node=>node.p?.text??'').join('')).toContain('page.html')
})

test('direct reply prose is decorated while thoughts, users, tools, reports and other chat parts stay literal',()=>{
 const raw='<iframe src="https://example.org/direct"></iframe>'
 const untouched=(id:string,role:string,chatPart?:string):ViewNode=>({
  id,k:'md',p:{text:`:gigachad:\n<iframe src="https://example.org/${id}"></iframe>`,...(role?{role}:{}),...(chatPart?{chatPart}:{})},
 })
 const blocks:ViewNode[]=[
  {id:'reply',k:'col',p:{role:'omp.assistant',chatPart:'reply'},c:[
   {id:'reply.md',k:'md',p:{text:raw}},
   {id:'reply.thought',k:'section',p:{role:'omp.thinking',chatPart:'thought'},c:[untouched('nested-thought','omp.thinking','thought')]},
   {id:'reply.footer',k:'row',p:{role:'omp.turn.usage'},c:[]},
  ]},
  {id:'latest',k:'col',p:{role:'omp.assistant',chatPart:'reply'},c:[{id:'latest.md',k:'md',p:{text:'<iframe src="https://example.org/latest"></iframe>'}}]},
  {id:'user',k:'col',p:{role:'omp.user',chatPart:'prompt'},c:[{id:'user.card',k:'card',c:[untouched('user','omp.user','prompt')]}]},
  {id:'tool',k:'tool',p:{role:'omp.tool.read'},c:[untouched('tool','omp.tool.read')]},
  {id:'report',k:'card',p:{head:'Report'},c:[untouched('report','')]},
  {id:'other',k:'col',p:{role:'omp.assistant',chatPart:'thought'},c:[untouched('other','omp.assistant','thought')]},
 ]
 decorateWorkerReplies(blocks,'/worktree',true,undefined)
 const nodes=all(blocks),byId=new Map(nodes.map(node=>[node.id,node]))
 const reply=byId.get('reply')!
 expect(reply.c?.some(node=>node.k==='web'&&node.p?.url==='https://example.org/direct')).toBe(true)
 expect(reply.c?.at(-1)).toMatchObject({id:'reply.footer',k:'row'})
 expect(byId.get('latest')?.c?.some(node=>node.k==='web'&&node.p?.url==='https://example.org/latest')).toBe(true)
 expect(byId.get('nested-thought')?.p?.text).toContain(':gigachad:')
 expect(byId.get('user')?.p?.text).toContain(':gigachad:')
 expect(byId.get('tool')?.p?.text).toContain(':gigachad:')
 expect(byId.get('report')?.p?.text).toContain(':gigachad:')
 expect(byId.get('other')?.p?.text).toContain(':gigachad:')
 expect(nodes.filter(node=>node.k==='web').map(node=>node.p?.url)).toEqual(['https://example.org/direct','https://example.org/latest'])
})
const chartTable=[
 '| Scene | Before (FPS) | After (FPS) |',
 '|---|---|---|',
 '| Rain | 30 | 45 |',
 '| Sun | 42 | 55 |',
 '| Night | 37 | 41 |',
 '| Snow | 50 | 61 |',
 '| Fog | 21 | 60 |',
 '| Beach | 36 | 50 |',
].join('\n')
const chartSpec={kind:'bars',labels:['Rain','Sun','Night','Snow','Fog','Beach'],series:[{values:[30,42,37,50,21,36]},{values:[45,55,41,61,60,50]}]}
function chartWidget(extra:Partial<WidgetSpec>={}):WidgetSpec{
 return {id:'chart-1',pane:'p',windowKey:'w',kind:'chart',title:'FPS',placement:'inline',spec:chartSpec,createdAt:1,workerId:'w_visual',dispatchId:'d1',...extra}
}
test('worker autograph skips only matching visible chart widgets from the same dispatch',()=>{
 const raw=`Performance:\n\n${chartTable}\n`
 const make=():ViewNode[]=>[{id:'orch.chat.w_visual.d1.entry.1',k:'col',p:{role:'omp.assistant',chatPart:'reply'},c:[{id:'orch.chat.w_visual.d1.entry.1.text',k:'md',p:{text:raw,cwd:'/worktree'}}]}]
 const decorate=(widgets?:WidgetSpec[],kinds?:ReadonlySet<string>)=>{
  const blocks=make()
  decorateWorkerReplies(blocks,'/worktree',true,undefined,{workerId:'w_visual',workers:[],widgets,kinds})
  return {blocks,text:all(blocks).filter(node=>node.k==='md').map(node=>node.p?.text??'').join('')}
 }
 const plain=decorate()
 expect(plain.text).toContain('```svg\n')
 expect(plain.text).toContain(chartTable)
 expect(plain.blocks[0].c![0].p?.text).not.toBe(raw)
 const repeated=make()
 decorateWorkerReplies(repeated,'/worktree',true,undefined,{workerId:'w_visual',workers:[],widgets:[],kinds:new Set(['chart'])})
 const once=repeated[0].c![0].p!.text
 decorateWorkerReplies(repeated,'/worktree',true,undefined,{workerId:'w_visual',workers:[],widgets:[],kinds:new Set(['chart'])})
 expect(repeated[0].c![0].p!.text).toBe(once)
 expect(once).toContain('```svg\n')
 const deduped=decorate([chartWidget()],new Set(['chart']))
 expect(deduped.text).toBe(raw)
 expect(decorate([chartWidget({dispatchId:'d2'})],new Set(['chart'])).text).toContain('```svg\n')
 expect(decorate([chartWidget({workerId:'w_other'})],new Set(['chart'])).text).toContain('```svg\n')
 expect(decorate([chartWidget({spec:{...chartSpec,series:[{values:[45,55,41,61,60,50]},{values:[30,42,37,50,21,36]}]}})],new Set(['chart'])).text).toContain('```svg\n')
 expect(decorate([chartWidget()],new Set(['md'])).text).toContain('```svg\n')
 const transcript=[entry('message',raw,1)]
 const integratedView=workerView({transcript,worker:{output:raw}})
 const integrated=workerChatBlocks(integratedView)
 decorateWorkerReplies(integrated,'/worktree',true,undefined,{workerId:'w_visual',workers:[],widgets:[chartWidget()],kinds:new Set(['chart'])})
 expect([transcript[0].text,integratedView.worker.output]).toEqual([raw,raw])
 expect(all(integrated).filter(node=>node.k==='md').every(node=>!node.p?.text?.includes('```svg'))).toBe(true)
})

test('fallback output streams until the dispatch settles and then embeds once',()=>{
 const raw='Before\n<iframe src="https://example.org/fallback"></iframe>\nAfter'
 const liveView=workerView({
  worker:{status:'running',output:raw},
  dispatches:[{id:'d1',workerId:'w_visual',task:'Task',status:'running',createdAt:1,reported:false}],
 })
 const live=workerChatBlocks(liveView)
 const liveReply=live.find(node=>node.id==='orch.chat.w_visual.d1.reply')!
 expect(liveReply.c!.find(node=>node.k==='md')?.p?.stream).toBe(true)
 decorateWorkerReplies(live,'/worktree',true,undefined,{workerId:'w_visual',workers:[]})
 expect(all(live).some(node=>node.k==='web')).toBe(false)
 expect(all(live).map(node=>node.p?.text??'').join('')).toContain('https://example.org/fallback')
 const finalView=workerView({worker:{output:raw}})
 const final=workerChatBlocks(finalView)
 const finalReply=final.find(node=>node.id==='orch.chat.w_visual.d1.reply')!
 expect(finalReply.c!.find(node=>node.k==='md')?.p?.stream).toBeUndefined()
 decorateWorkerReplies(final,'/worktree',true,undefined,{workerId:'w_visual',workers:[]})
 expect(all(final).filter(node=>node.k==='web').map(node=>node.p?.url)).toEqual(['https://example.org/fallback'])
 expect([liveView.worker.output,finalView.worker.output]).toEqual([raw,raw])
})
