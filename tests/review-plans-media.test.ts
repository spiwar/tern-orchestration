import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {PassThrough} from 'node:stream'
import {AcpStateFacts,runAcpGateway} from '../src/acp-gateway'
import {AcpWorkerRuntime} from '../src/acp-runtime'
import {Broker} from '../src/broker'
import {Store} from '../src/db'
import {PlanReview} from '../src/plan-review'
import {imageBlob,MAX_BLOB_BYTES} from '../src/read-image-preview'
import {ReviewNotes,type ReviewNode} from '../src/review-notes'
import {apc,TspProxy,workerChatBlocks} from '../src/tsp-proxy'
import type {TrayWorkerSnapshot,WorkerView} from '../src/types'
import {validateImages} from '../src/worker-images'

const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')
const blob=imageBlob(bytes,'image/png')!
const image={id:blob.id,name:'test.png',mime:blob.mime,data:bytes.toString('base64'),width:1,height:1}
const worker={id:'w',name:'Worker',agent:'codex',status:'running',elapsedMs:1,toolCount:1,task:'check',filesModified:[],events:[]} satisfies TrayWorkerSnapshot
function view():WorkerView{
 return {
  worker:{...worker,windowKey:'win',pane:'p',mode:'ask',dismissed:false,createdAt:1,updatedAt:2,cwd:process.cwd()},
  dispatches:[{id:'d',workerId:'w',task:'check',status:'running',createdAt:1,reported:false}],
  transcript:[],plan:[{content:'Read',status:'pending'}],
  tools:[{id:1,workerId:'w',dispatchId:'d',label:'Edit',state:'ok',t0:3,diffs:[
   {path:'a.ts',oldText:'same\nremove',newText:'same\nadd'},{path:'asset.png'},
  ]}],
 }
}
function flatten(nodes:ReviewNode[]):ReviewNode[]{return nodes.flatMap(n=>[n,...flatten(n.c??[])])}
const button=(node:ReviewNode,label:string)=>flatten([node]).find(n=>n.p?.text===label&&n.p?.actions)!
const event=(node:ReviewNode)=>({id:node.id,ev:'action',act:node.p!.actions.click})
const read=(id:string,target:string)=>({id,k:'tool',p:{title:'Read',status:'running',target}})
const finishRead=(id:string)=>['set',id,{status:'done'}]
const mount=['add','dock.composer','dock',null,{id:'dock.composer',k:'col',c:[{id:'dock.composer.line'},{id:'dock.composer.bar'}]}]
const main=(c:object[])=>['add','main','acp',null,{id:'main',k:'col',c}]
const frames=(values:string[])=>values.filter(s=>s.startsWith('\x1b_tsp;f;')).flatMap(s=>JSON.parse(s.slice(8,-2)).ops)
const host=(j:object)=>Buffer.from('\x1b]877;tsp;e;'+JSON.stringify({sf:'acp',...j})+'\x1b\\')
function proxySetup(supportsImages?:boolean,readOnly=false){
 const sent:any[]=[],out:string[]=[],current=view()
 const proxy=new TspProxy({workers:()=>[{...worker,supportsImages}],workerView:async()=>current,readOnly:()=>readOnly,
  action(){},sendWorker:(...args)=>sent.push(args),
  loadReadImage:async path=>path.endsWith('big.png')?{kind:'media',path,name:'big.png'}:{kind:'blob',...blob,cachedInBlobDir:false,path,name:'test.png'},
 },s=>out.push(s))
 let sequence=0
 const output=(...ops:any[])=>Buffer.from(proxy.output(Buffer.from(apc('f',{sf:'acp',s:++sequence,ops})))).toString()
 proxy.output(Buffer.from(apc('o',{id:'acp',role:'acp'})))
 const send=(e:object)=>proxy.input(host(e),true)
 return {proxy,out,output,sent,send,current}
}
test('ACP turns own independent galleries, deduplicate paths, keep media and never move child tools',async()=>{
 const {proxy,out,output}=proxySetup()
 output(main([
  {id:'p1',k:'col',p:{role:'omp.user'}},read('a','test.png'),read('b','./test.png'),read('c','big.png'),
  {id:'p2',k:'col',p:{chatPart:'prompt'}},read('d','test.png'),read('e','test.png')
 ]),mount)
 output(...['a','b','c','d','e'].map(finishRead))
 await Bun.sleep(0)
 const ops=frames(out),galleries=ops.filter(op=>op[0]==='add'&&op[4].p?.role==='omp.reads')
 expect(galleries).toHaveLength(2)
 expect(ops.filter(op=>op[0]==='move'&&!op[1].startsWith('orch.'))).toHaveLength(0)
 expect(galleries[0][4].c.map((n:any)=>n.p.role)).toEqual(['omp.reads.images','omp.reads.files'])
 expect(ops.filter(op=>op[0]==='add').flatMap(op=>flatten([op[4]])).filter(n=>n.k==='image')).toHaveLength(2)
 expect(out.join('')).toContain('"k":"media"')
 out.length=0
 await proxy.openWorkerChat('w')
 expect(frames(out)).toContainEqual(['set',galleries[0][1],{hidden:true}])
 proxy.exitWorkerChat()
 expect(frames(out)).toContainEqual(['set',galleries[0][1],{hidden:false}])
 const removed=output(['del','d'],['del','e'])
 expect(removed).toContain(JSON.stringify(['del',galleries[1][1]]))
 proxy.resetSession()
 expect(frames(out)).toContainEqual(['del',galleries[0][1]])
})
test('late child images by path or blob suppress proxy reads, deletion restores them and reset discards late loads',async()=>{
 const {out,output,proxy}=proxySetup()
 output(main([read('a','test.png'),{id:'own',k:'image',p:{path:'test.png'}}]))
 output(finishRead('a'))
 await Bun.sleep(0)
 expect(out.join('')).not.toContain('orch.read.img')
 expect(output(['del','own'])).toContain('orch.read.img.a')
 expect(output(['add','native','main',null,{id:'native',k:'image',p:{blob:blob.id}}])).toContain('["del","orch.read.img.a"]')
 output(main([{...read('native-owner','test.png'),c:[{id:'provider-image',k:'image',p:{blob:'provider-thumbnail'}}]}]))
 output(finishRead('native-owner'))
 await Bun.sleep(0)
 expect(out.join('')).not.toContain('orch.read.img.native-owner')
 const removed=output(['del','provider-image'])
 await Bun.sleep(0)
 expect(removed+out.join('')).toContain('orch.read.img.native-owner')
 output(main([read('b','late.png')]))
 output(finishRead('b'))
 proxy.resetSession()
 await Bun.sleep(0)
 expect(out.join('')).not.toContain('orch.read.img.b')
})

const osc=(s:string)=>'\x1b]5522;type=read:status='+s+'\x07'
const paste=osc('OK')+osc('DATA:mime='+Buffer.from(image.mime).toString('base64')+';'+image.data)+osc('DONE')
test.each([true,false,undefined])('image paste and image-only submit require explicit worker support %p',async supported=>{
 const {proxy,out,sent,output}=proxySetup(supported)
 output(main([]),mount)
 await proxy.openWorkerChat('w')
 for(const piece of [paste.slice(0,2),paste.slice(2,37),paste.slice(37)])expect(proxy.input(Buffer.from(piece),true)).toHaveLength(0)
 proxy.input(Buffer.from('\r'))
 if(supported){
  expect(out.join('')).toContain('omp.composer.chips')
  expect(sent).toEqual([['w','','queue',[{...image,name:'Image 1'}]]])
  proxy.input(Buffer.from('\r'))
  expect(sent).toHaveLength(1)
 }else{
  expect(sent).toHaveLength(0)
  expect(out.join('')).not.toContain(image.data)
  if(supported===false)expect(out.join('')).toContain('Images unsupported')
 }
})
test('worker image removal, partial transfers and read-only input cannot send hidden attachments',async()=>{
 const {proxy,output,out,send,sent}=proxySetup(true)
 output(main([]),mount)
 await proxy.openWorkerChat('w')
 proxy.input(Buffer.from(paste))
 const chip=frames(out).find(op=>op[4]?.p?.role==='omp.composer.chips')[4].c[0]
 send(event(chip))
 proxy.input(Buffer.from(paste.slice(0,-osc('DONE').length)))
 proxy.exitWorkerChat()
 await proxy.openWorkerChat('w')
 proxy.input(Buffer.from(osc('DONE')+'\r'))
 expect(sent).toEqual([])
 const ro=proxySetup(true,true)
 ro.output(main([]),mount)
 await ro.proxy.openWorkerChat('w')
 ro.proxy.input(Buffer.from(paste+'\r'))
 expect(ro.out.join('')).not.toContain('omp.composer.chips')
 expect(ro.sent).toEqual([])
})

test('explicit worker path attachment replaces the path draft only after loading the image',async()=>{
 const {proxy,out,output,send,sent}=proxySetup(true)
 dir=mkdtempSync(join(tmpdir(),'attach-path-'))
 const path=join(dir,'sample image.png')
 writeFileSync(path,bytes)
 output(main([]),mount)
 await proxy.openWorkerChat('w')
 proxy.input(Buffer.from(path))
 const focus=frames(out).find(op=>op[1]==='orch.composer.focus')[4]
 send(event(button(focus,'Attach image path')))
 await waitFor(()=>out.join('').includes('omp.composer.chips'))
 proxy.input(Buffer.from('Describe\r'))
 expect(sent).toEqual([['w','Describe','queue',[{...image,name:'sample image.png'}]]])
})

test('invalid metadata, invalid payload and aggregate image overflow are rejected',()=>{
 expect(()=>validateImages([{...image,width:2}])).toThrow()
 expect(()=>validateImages([{...image,data:'!'}])).toThrow()
 expect(()=>validateImages([image],[{...image,data:'A'.repeat(4*Math.ceil(MAX_BLOB_BYTES/3))}])).toThrow()
})

test('review anchors distinguish old, new and whole file, invalidating only changed files',()=>{
 const current=view(),review=new ReviewNotes('d',current)
 const select=(text:string)=>review.event(event(button(review.render(false),text)),false)
 const note=(text:string)=>{review.editor.set(text);select('Add note')}
 select('old 2  -remove')
 note('Keep this')
 select('new 2  +add')
 note('Rework')
 select('asset.png')
 note('Compress')
 expect(review.notes.map(n=>n.anchor)).toEqual([
  {dispatchId:'d',path:'a.ts',hunkIndex:0,side:'old',line:2},
  {dispatchId:'d',path:'a.ts',hunkIndex:0,side:'new',line:2},
  {dispatchId:'d',path:'asset.png',hunkIndex:-1,side:'file',line:0}
 ])
 expect(select('Insert notes into draft')).toContain('a.ts:2 (old, hunk 1): Keep this')
 current.tools[0].diffs![0].oldText='other'
 review.sync(current)
 expect(review.notes.map(n=>n.text)).toEqual(['Compress'])
 expect(review.format()).not.toContain('Keep this')
 expect(button(review.render(true),'Add note')).toBeUndefined()
 expect(review.event(event(button(review.render(false),'Insert notes into draft')),true)).toBeUndefined()
})
test('proxy review inserts notes into the existing draft, without sending or forwarding editor events',async()=>{
 const {proxy,send,output,sent,out}=proxySetup()
 output(main([]),mount)
 await proxy.openWorkerChat('w')
 proxy.input(Buffer.from('Existing'))
 send({id:'orch.chat.w.d.review',ev:'action',act:'orch.review_diff=d'})
 const overlay=frames(out).find(op=>op[4]?.p?.role==='omp.review')[4]
 const editor=flatten([overlay]).find(node=>node.p?.role==='omp.review.composer')!
 send(event(button(overlay,'old 2  -remove')))
 expect(send({id:editor.id,ev:'edit',text:'Keep it',from:0,to:0,cursor:7})).toHaveLength(0)
 send(event(button(overlay,'Add note')))
 const insert=frames(out).find(op=>op[4]?.p?.text==='Insert notes into draft')[4]
 send(event(insert))
 expect(sent).toEqual([])
 expect(frames(out).some(op=>op[1]==='orch.worker.input.w'&&op[2]?.text?.startsWith('Existing\n\nReview notes for dispatch d')&&op[2]?.text?.includes('old, hunk 1): Keep it'))).toBe(true)
})

test('passive plans only generate drafts, edits and inline comments survive refresh and cancellation',()=>{
 const current=view(),local=new PlanReview(current)
 expect(button(local.render(false),'Approve')).toBeUndefined()
 expect(local.event({act:local.id+'.approve'},false)).toBeUndefined()
 expect(local.event(event(button(local.render(false),'Send revision feedback to draft')),false)).toContain('revise')
 current.planRequest={document:'# Goal\nDo this',questionId:'q',dispatchId:'d'}
 const plan=new PlanReview(current)
 const approve=event(button(plan.render(false),'Approve'))
 expect(plan.event(approve,true)).toBeUndefined()
 expect(plan.event(approve,false)).toEqual({questionId:'q',dispatchId:'d',decision:'approve'})
 expect(flatten([plan.render(false)]).find(n=>n.k==='doc')?.p).toMatchObject({edit:true,comment:true})
 const doc=plan.id+'.doc'
 plan.event({id:doc,ev:'change',value:{text:'# Goal\nDo that'}},false)
 plan.event({id:doc,ev:'comment',value:{id:'c',from:7,to:14,text:'Explain why'}},false)
 plan.event({id:plan.id+'.feedback',ev:'edit',from:0,to:0,text:'Add tests'},false)
 const revision=event(button(plan.render(false),'Request Revision'))
 expect(plan.event(approve,false)).toBeUndefined()
 expect(plan.event(revision,false)).toMatchObject({questionId:'q',decision:'revise',feedback:plan.feedback()})
 expect(plan.feedback()).toContain('“Do that” — Explain why')
 expect(plan.feedback()).toContain('Add tests')
 plan.event({id:doc,ev:'uncomment',value:{id:'c'}},false)
 expect(plan.feedback()).not.toContain('Explain why')
 current.planRequest.document='Other'
 plan.sync(current)
 expect(plan.stale).toBe(true)
 expect(plan.feedback()).toContain('Do that')
 expect(plan.event(revision,false)).toBeUndefined()
 const cancelled=new PlanReview(current)
 delete current.planRequest
 cancelled.sync(current)
 expect(cancelled.event({act:cancelled.id+'.approve'},false)).toBeUndefined()
})

test('worker screen routes doc, TOC and inline comments only into a local draft for passive plans',async()=>{
 const {proxy,out,send,output,sent}=proxySetup()
 proxy.input(Buffer.from(apc('r',{r:'hello',features:['inline','dock'],credits:12})))
 output(main([]),mount)
 await proxy.openWorkerChat('w')
 const sf=JSON.parse(out.find(s=>s.startsWith('\x1b_tsp;o;'))!.slice(8,-2)).id
 send({sf,id:'orch.chat.w.reviewPlan',ev:'action',act:'orch.review_plan'})
 const overlay=frames(out).find(op=>op[4]?.p?.role==='omp.plan')[4]
 const doc=flatten([overlay]).find(n=>n.k==='doc')!
 expect(button(overlay,'Approve')).toBeUndefined()
 const toc=flatten([overlay]).find(n=>n.p?.role==='omp.plan.toc')!
 send({sf,ev:'activate',id:toc.id,item:toc.c![0].id})
 expect(frames(out)).toContainEqual(['set',doc.id,{jump:0}])
 send({sf,ev:'change',id:doc.id,value:'# Changed'})
 send({sf,ev:'comment',id:doc.id,value:{id:'test',text:'Add cases'}})
 send({sf,...event(button(overlay,'Send revision feedback to draft'))})
 const update=frames(out).reverse().find(op=>op[0]==='set'&&op[1]==='orch.worker.input.w')
 expect(update[2].text).toContain('Add cases')
 expect(update[2].text).toContain('# Changed')
 expect(sent).toEqual([])
})

test('read-only proxy permits inspection without mutating notes, plan, or composer',async()=>{
 const {proxy,out,send,output,sent}=proxySetup(false,true)
 output(main([]),mount)
 await proxy.openWorkerChat('w')
 send({id:'orch.chat.w.d.review',ev:'action',act:'orch.review_diff=d'})
 const overlay=frames(out).find(op=>op[4]?.p?.role==='omp.review')[4]
 expect(flatten([overlay]).some(n=>n.k==='editor')).toBe(false)
 send(event(button(overlay,'Back to worker')))
 send({id:'orch.chat.w.reviewPlan',ev:'action',act:'orch.review_plan'})
 const plan=frames(out).find(op=>op[4]?.p?.role==='omp.plan')[4]
 expect(flatten([plan]).find(n=>n.k==='doc')?.p).toMatchObject({edit:false,comment:false})
 expect(button(plan,'Send revision feedback to draft')).toBeUndefined()
 expect(sent).toEqual([])
})

let dir:string|undefined,broker:Broker|undefined
afterEach(async()=>{
 try{await broker?.stop()}finally{
  if(dir)rmSync(dir,{recursive:true,force:true,maxRetries:4})
  dir=undefined;broker=undefined
 }
})
async function waitFor(read:()=>unknown){
 for(let i=0;i<300;i++){if(read())return;await Bun.sleep(10)}
 throw new Error('ACP fixture timed out')
}
const permission={method:'session/request_permission',id:91,params:{
 sessionId:'s',toolCall:{toolCallId:'call',title:'ExitPlanMode',rawInput:{plan:'# Goal\nDo this'}},
 options:[{kind:'allow_once',optionId:'yes',name:'Approve'},{kind:'reject_once',optionId:'no',name:'Revise'}]
}}
async function start(imageSupport=true){
 dir=mkdtempSync(join(tmpdir(),'review-media-'))
 const receipt=join(dir,'receipt.jsonl')
 const script=`
 import {appendFileSync} from 'node:fs'
 import {createInterface} from 'node:readline'
 const send=message=>console.log(JSON.stringify({jsonrpc:'2.0',...message}))
 let first
 for await(const line of createInterface({input:process.stdin})){
  const m=JSON.parse(line)
  appendFileSync(${JSON.stringify(receipt)},line+'\\n')
  if(m.method==='initialize')send({id:m.id,result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:${imageSupport}}}}})
  else if(m.method==='session/new')send({id:m.id,result:{sessionId:'s'}})
  else if(m.method==='session/prompt'&&!first){
   first=m.id
   send(${JSON.stringify(permission)})
  }else if(m.id===91)send({id:first,result:{stopReason:'end_turn'}})
  else send({id:m.id,result:{stopReason:'end_turn'}})
 }`
 broker=new Broker({dataDir:dir,quietGraceMs:10,runtimeFactory:(w,h,o)=>new AcpWorkerRuntime(w,h,{...o,command:[process.execPath,'-e',script]})})
 const b=await broker.start()
 const {worker_id:id}=await b.delegate({task:'Start',pane:'p',cwd:dir})
 await waitFor(()=>b.workerView(id)?.planRequest)
 const messages=()=>readFileSync(receipt,'utf8').trim().split('\n').map(line=>JSON.parse(line))
 const prompts=()=>messages().filter(m=>m.method==='session/prompt')
 const post=(action:string,body:object)=>fetch(b.url+'/api/workers/'+id+'/'+action,{
  method:'POST',headers:{authorization:'Bearer '+b.token,'content-type':'application/json'},body:JSON.stringify(body)
 })
 return {b,id,prompts,messages,post,request:b.workerView(id)!.planRequest!}
}

test('real ACP initialization, queue claim, image-only prompt and sent thumbnail replay deliver each image once',async()=>{
 const {b,id,prompts,post,request,messages}=await start()
 expect(b.workerView(id)?.worker.supportsImages).toBe(true)
 expect(b.traySnapshot('p')[0].supportsImages).toBe(true)
 expect(await (await post('followup',{images:[image],mode:'steer'})).json()).toMatchObject({delivery:'queued'})
 expect(b.store.queuedWorkerMessages(id)[0]).toMatchObject({task:'',images:[image]})
 expect(prompts()).toHaveLength(1)
 expect((await post('plan',{...request,dispatchId:'wrong',decision:'approve'})).status).toBe(409)
 expect((await post('plan',{...request,decision:'approve'})).ok).toBe(true)
 expect((await post('plan',{...request,decision:'approve'})).status).toBe(409)
 await waitFor(()=>prompts().length===2&&b.store.worker(id)?.status==='done')
 expect(messages().find(m=>m.id===91).result.outcome.optionId).toBe('yes')
 expect(prompts()[1].params.prompt.filter((x:any)=>x.type==='image')).toEqual([{type:'image',mimeType:image.mime,data:image.data}])
 expect(prompts()[1].params.prompt[0].text).not.toContain(image.data)
 const replay=b.workerView(id)!
 expect(replay.dispatches.at(-1)?.images).toEqual([image])
 expect(b.store.claimQueuedWorkerMessages(id,'never')).toEqual([])
 const reopened=new Store(join(b.opts.dataDir,'orch.sqlite'))
 try{
  expect(reopened.worker(id)?.supportsImages).toBe(true)
  expect(reopened.dispatchImages(replay.dispatches.at(-1)!.id)).toEqual([image])
  expect(reopened.queuedWorkerMessages(id)).toEqual([])
 }finally{reopened.close()}
 expect(flatten(workerChatBlocks(replay)).find(n=>n.p?.role==='omp.user.images')?.c?.[0].p?.blob).toBe(blob.id)
 expect(JSON.stringify(workerChatBlocks(replay))).not.toContain(image.data)
 expect((await post('followup',{task:'Next'})).ok).toBe(true)
 await waitFor(()=>prompts().length===3)
 expect(prompts()[2].params.prompt.some((x:any)=>x.type==='image')).toBe(false)
},10000)
test('queued text and images coalesce into one prompt in order, and immediate image sends do not replay prior images',async()=>{
 const {b,id,post,prompts,request}=await start()
 for(const task of ['first','second'])expect((await post('followup',{task,images:[{...image,id:task}]})).ok).toBe(true)
 await post('plan',{...request,decision:'approve'})
 await waitFor(()=>prompts().length===2&&b.store.worker(id)?.status==='done')
 const blocks=prompts()[1].params.prompt
 expect(blocks[0].text).toContain('1. first')
 expect(blocks[0].text).toContain('2. second')
 expect(blocks.map((x:any)=>x.type)).toEqual(['text','image','image'])
 expect((await post('followup',{images:[image]})).ok).toBe(true)
 await waitFor(()=>prompts().length===3)
 expect(prompts()[2].params.prompt.map((x:any)=>x.type)).toEqual(['text','image'])
 expect(b.store.queuedWorkerMessages(id)).toEqual([])
},10000)

test('unsupported workers reject attachments and a pending revision selects reject once and queues feedback',async()=>{
 const {b,id,prompts,post,request,messages}=await start(false)
 expect(b.workerView(id)?.worker.supportsImages).toBe(false)
 expect((await post('followup',{images:[image]})).ok).toBe(false)
 expect(b.store.hasPendingWorkerMessages(id)).toBe(false)
 expect((await post('plan',{...request,decision:'revise',feedback:'Add a benchmark'})).ok).toBe(true)
 await waitFor(()=>prompts().length===2)
 expect(messages().find(m=>m.id===91).result.outcome.optionId).toBe('no')
 expect(prompts()[1].params.prompt[0].text).toContain('Add a benchmark')
},10000)
test('cancelling a worker invalidates its pending plan capability',async()=>{
 const {b,id,post,request}=await start()
 await b.stopWorker(id)
 expect(b.workerView(id)?.planRequest).toBeUndefined()
 expect((await post('plan',{...request,decision:'approve'})).status).toBe(409)
},10000)

test('gateway records successful explicit forks only and publishes provider-scoped lineage to the broker',async()=>{
 dir=mkdtempSync(join(tmpdir(),'provider-fork-'))
 broker=new Broker({dataDir:dir})
 const b=await broker.start(),facts=new AcpStateFacts()
 const request={method:'session/fork',id:1,message:{params:{sessionId:'source'}}}
 facts.observeResponse(request,{error:{code:-1}})
 facts.observeResponse({...request,cancelled:true},{result:{sessionId:'cancelled'}})
 facts.observeResponse({...request,message:{params:{}}},{result:{sessionId:'orphan'}})
 facts.observeResponse(request,{result:{sessionId:'source'}})
 facts.observeResponse({...request,method:'session/load'},{result:{sessionId:'load'}})
 expect(facts.lineage).toEqual([])
 const input=new PassThrough(),output=new PassThrough()
 input.end(JSON.stringify({jsonrpc:'2.0',method:'session/fork',id:7,params:{sessionId:'parent'}})+'\n')
 const script="process.stdin.on('data',()=>console.log(JSON.stringify({jsonrpc:'2.0',id:7,result:{sessionId:'child'}})))"
 expect(await runAcpGateway([process.execPath,'-e',script],{input,output,provider:'codex',facts,env:{...process.env,TERN_ORCH_BROKER:join(dir,'broker.json')}})).toBe(0)
 expect(facts.snapshot().lineage).toEqual([{parentSessionId:'parent',childSessionId:'child'}])
 const query=(session:string,provider='codex',token:string=b.hostToken)=>fetch(b.url+'/api/sessions/lineage?provider='+provider+'&sessionId='+session,{headers:{authorization:'Bearer '+token}})
 for(const session of ['parent','child'])expect(await (await query(session)).json()).toEqual({provider:'codex',edges:facts.lineage})
 expect(await (await query('child','other')).json()).toMatchObject({edges:[]})
 expect((await query('parent','codex',b.token)).status).toBe(403)
},10000)
