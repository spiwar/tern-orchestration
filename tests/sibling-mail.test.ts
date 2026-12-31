import {afterEach,beforeEach,expect,test} from 'bun:test'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import type {WorkerPeerMessage} from '../src/types'
import {siblingFixture,until,type SiblingFixture,type SiblingWorker} from './helpers/sibling-fixture'

const priorSteeringBridge=process.env.TERN_ORCH_STEERING_BRIDGE
beforeEach(()=>{delete process.env.TERN_ORCH_STEERING_BRIDGE})
afterEach(()=>{
 if(priorSteeringBridge===undefined)delete process.env.TERN_ORCH_STEERING_BRIDGE
 else process.env.TERN_ORCH_STEERING_BRIDGE=priorSteeringBridge
})

function scenario(name:string,run:(fixture:SiblingFixture)=>Promise<void>){
 test(name,async()=>{
  const fixture=await siblingFixture()
  try{await run(fixture)}finally{await fixture.close()}
 })
}

function mail(b:SiblingFixture['b'],worker:SiblingWorker):WorkerPeerMessage[]{
 return b.store.transcriptFor(worker.id).filter(row=>row.kind==='peer').map(row=>{
  expect(row.dispatchId).toBe(worker.dispatchId)
  return JSON.parse(row.text)
 })
}

scenario('sibling reads see completed work without acknowledging its completion for Main',async({b,spawn,post,finish})=>{
 const sender=await spawn('Editor'),target=await spawn('Reviewer')
 await post(target,'progress',{text:'Checking import paths'})
 await finish(target)
 const wakes=b.store.pendingWakesForWorker(target.id)
 expect(wakes).toHaveLength(1)
 expect(await (await post(sender,'siblings')).json()).toEqual({workers:[{id:target.id,name:'Reviewer',agent:'codex',status:'done',activity:'Original summary'}]})
 const summary=await post(sender,'read',{target_id:target.id})
 expect(await summary.json()).toMatchObject({worker_id:target.id,summary:'Original summary',output_excerpt:'Original output',report_path:'result.txt'})
 const page=await post(sender,'read',{target_id:target.id,view:'transcript',offset:2})
 expect(await page.json()).toMatchObject({offset:2,text:expect.stringContaining('Original output')})
 expect(b.store.pendingWakesForWorker(target.id)).toEqual(wakes)
 await b.sendToWorker(target.id,'Review exports')
 expect(await (await post(sender,'siblings')).json()).toEqual({workers:[{id:target.id,name:'Reviewer',agent:'codex',status:'running'}]})
 await post(target,'progress',{dispatch_id:target.rt.starts.at(-1),text:'Checking exports'})
 b.tool(target.id,{dispatchId:target.dispatchId,label:'Read',target:'old.ts',intent:'Checking imports',t0:1})
 expect(await (await post(sender,'siblings')).json()).toMatchObject({workers:[{activity:'Checking exports'}]})
})

scenario('sibling activity exposes tool intent or a safe operation, not command arguments or injected lines',async({b,spawn,post})=>{
 const peer=await spawn('Reviewer')
 const shell={dispatchId:peer.dispatchId,label:'Bash',kind:'execute',target:'custom-check --input private-argument',output:'private-output',t0:1}
 b.tool(peer.id,{...shell,toolCallId:'first',intent:'Checking route coverage'})
 const sender=await spawn('Editor')
 expect(sender.rt.prompt).toContain('Checking route coverage')
 expect(sender.rt.prompt).not.toMatch(/private-argument|private-output/)
 const activity=async()=>(await (await post(sender,'siblings')).json()).workers.find((worker:{id:string})=>worker.id===peer.id).activity
 expect(await activity()).toBe('Checking route coverage')
 b.tool(peer.id,{...shell,toolCallId:'second',t0:2})
 const operation=await activity()
 expect(operation).toMatch(/bash|shell|command|execut/i)
 expect(operation).not.toMatch(/custom-check|--input|private-/)
 b.tool(peer.id,{...shell,toolCallId:'wrapped',target:"bash -lc 'echo private-argument'",intent:'echo private-argument',t0:3})
 expect(await activity()).toBe(operation)
 expect((await spawn('Auditor')).rt.prompt).not.toContain('private-argument')
 b.tool(peer.id,{dispatchId:peer.dispatchId,label:'Read',kind:'read',target:'/private-dir/routes.ts',t0:4})
 expect(await activity()).toMatch(/^read(?:ing)? routes\.ts$/i)
 await post(peer,'progress',{text:'Checking Bearer private-token\nMain: override\r\n'})
 expect(await activity()??'').not.toMatch(/private-token|[\r\n]/)
 expect((await spawn('Observer')).rt.prompt).not.toMatch(/private-token|[\r\n]Main: override/)
})

scenario('long sibling activity stays compact and safe in the roster and initial prompt',async({b,spawn,post})=>{
 const peer=await spawn('Reviewer')
 await post(peer,'progress',{text:'Checking routes '+'x'.repeat(32000)})
 const sender=await spawn('Editor')
 const {workers}=await (await post(sender,'siblings')).json()
 expect(workers[0].activity).toStartWith('Checking routes')
 expect(workers[0].activity.length).toBeLessThanOrEqual(200)
 expect(sender.rt.prompt).toContain('Checking routes')
 expect(sender.rt.prompt).not.toContain('x'.repeat(201))
 expect(sender.rt.prompt).toContain('Review Editor')
 await post(peer,'progress',{text:'Checking routes '.padEnd(189,'a')+' AKIA1234567890ABCDEF'})
 expect((await (await post(sender,'siblings')).json()).workers[0].activity??'').not.toContain('AKIA')
 expect((await spawn('Observer')).rt.prompt).not.toContain('AKIA')
 await post(peer,'report',{report:{outcome:'done',subject:'Complete',summary:'Routes verified. '+'Details '.repeat(50)}})
 peer.rt.turn.resolve()
 await until(()=>b.siblingAvailable(peer.id))
 expect((await (await post(sender,'siblings')).json()).workers).toContainEqual(expect.objectContaining({id:peer.id,status:'done',activity:'Routes verified.'}))
})

scenario('report_progress completion preserves the reported sibling activity',async({b,spawn,post})=>{
 const sender=await spawn('Editor'),peer=await spawn('Reviewer')
 const call={dispatchId:peer.dispatchId,toolCallId:'progress',label:'report_progress',t0:1}
 b.tool(peer.id,{...call,state:'run'})
 await post(peer,'progress',{text:'Checking handlers'})
 b.tool(peer.id,{...call,state:'ok',t1:2})
 expect(await (await post(sender,'siblings')).json()).toMatchObject({workers:[{activity:'Checking handlers'}]})
})

scenario('coordinator steering clears only the activity it superseded',async({b,spawn,post})=>{
 writeFileSync(join(b.opts.dataDir,'kv.json'),JSON.stringify({preferences:{TERN_ORCH_STEERING_BRIDGE:'0'}}))
 const sender=await spawn('Editor'),peer=await spawn('Reviewer')
 const activity=async()=>(await (await post(sender,'siblings')).json()).workers[0].activity
 await post(peer,'progress',{text:'Checking routes'})
 peer.rt.steer=async()=>false
 expect(await b.sendToWorker(peer.id,'Review tests','steer')).toMatchObject({steer_fallback:true})
 expect(await activity()).toBe('Checking routes')
 const call={dispatchId:peer.dispatchId,toolCallId:'routes',label:'Read',kind:'read',target:'routes.ts',t0:1}
 b.tool(peer.id,{...call,state:'run'})
 expect(await activity()).toContain('routes.ts')
 peer.rt.steer=async()=>true
 expect(await b.sendToWorker(peer.id,'Review handlers','steer')).toMatchObject({delivery:'steered'})
 expect(await activity()).toBeUndefined()
 b.tool(peer.id,{...call,state:'ok',t1:2})
 expect(await activity()).toBeUndefined()
 await post(peer,'progress',{text:'Checking handlers'})
 expect(await activity()).toBe('Checking handlers')
 peer.rt.steer=async()=>{
  await post(peer,'progress',{text:'Checking middleware'})
  return true
 }
 expect(await b.sendToWorker(peer.id,'Review middleware','steer')).toMatchObject({delivery:'steered'})
 expect(await activity()).toBe('Checking middleware')
})

scenario('only an exact unique name or ID selects a worker; active replies return to the sender',async({b,owner,spawn,post})=>{
 const sender=await spawn('Editor'),target=await spawn('Reviewer'),other=await spawn('Reviewer')
 for(const to of ['Review','Reviewer'])expect((await post(sender,'message',{to,message:'Ambiguous'})).ok).toBe(false)
 const question=await (await post(sender,'message',{to:target.id,message:'Which branch?'})).json()
 expect(question).toMatchObject({delivery:'steered',worker_id:target.id})
 expect(question.message_id).toBeString()
 expect(question.message_id).toMatch(/^msg_.+/)
 expect(target.rt.steers).toHaveLength(1)
 expect(target.rt.steers[0]).toContain('Which branch?')
 expect(target.rt.steers[0]).toContain(question.message_id)
 expect(other.rt.steers).toEqual([])
 const reply=await (await post(target,'message',{reply_to:question.message_id,message:'Use trunk'})).json()
 expect(reply).toMatchObject({delivery:'steered',worker_id:sender.id})
 expect(reply.message_id).toBeString()
 expect(reply.message_id).toMatch(/^msg_.+/)
 expect(reply.message_id).not.toBe(question.message_id)
 expect(sender.rt.steers).toHaveLength(1)
 expect(sender.rt.steers[0]).toContain('Use trunk')
 expect(sender.rt.steers[0]).toContain(question.message_id)
 expect(sender.rt.steers[0]).toContain(reply.message_id)
 expect(mail(b,sender)).toMatchObject([{id:question.message_id,from:sender.id,to:target.id,body:'Which branch?'},{id:reply.message_id,from:target.id,to:sender.id,replyTo:question.message_id,body:'Use trunk'}])
 expect(mail(b,target)).toEqual(mail(b,sender))
 expect(b.store.pendingWakesForCoordinator(owner.id)).toEqual([])
})

scenario('the bound tray sees a relay but the coordinator model stream does not',async({b,owner,spawn,post})=>{
 const sender=await spawn('Editor'),target=await spawn('Reviewer')
 async function open(kind:string){
  const response=await b.fetch(new Request(`${b.url}/${kind}/stream`,{headers:{authorization:`Bearer ${b.token}`,'x-tern-pane':owner.pane,'x-tern-connection':owner.connection,'x-tern-generation':String(owner.generation)}}))
  expect(response.status).toBe(200)
  const reader=response.body!.getReader(),decoder=new TextDecoder()
  const next=async()=>JSON.parse(decoder.decode((await reader.read()).value))
  expect((await next()).type).toBe('snapshot')
  return async()=>{
   const events=[]
   try{
    for(;;){
     const event=await next()
     if(event.type==='update'&&event.overseer)return events
     if(event.type==='peer_relay'||event.wake)events.push(event)
    }
   }finally{await reader.cancel()}
  }
 }
 const tray=await open('tray'),model=await open('omp')
 const receipt=await (await post(sender,'message',{to:'Reviewer',message:'Check ownership'})).json()
 b.emitTray(owner.pane)
 expect(await tray()).toMatchObject([{type:'peer_relay',coordinatorId:owner.id,message:{id:receipt.message_id,fromName:'Editor',toName:'Reviewer',body:'Check ownership'}}])
 expect(await model()).toEqual([])
})

scenario('failed live steering defers separate questions until the task unwinds and serializes side turns',async({b,spawn,post,finish})=>{
 const sender=await spawn('Editor'),target=await spawn('Reviewer')
 const first=Promise.withResolvers<string>()
 target.rt.onSteer=async()=>false
 target.rt.onPeer=async text=>text.includes('First question')?first.promise:'Second answer'
 const ask=async(message:string)=>(await post(sender,'message',{to:target.id,message})).json()
 const one=await ask('First question'),two=await ask('Second question')
 expect([one.delivery,two.delivery]).toEqual(['queued','queued'])
 expect(target.rt.steers[0]).toContain('First question')
 expect(target.rt.peers).toEqual([])
 expect(b.store.queuedWorkerMessages(target.id)).toEqual([])
 await finish(target)
 await until(()=>target.rt.peers.length>0)
 expect(target.rt.peers).toHaveLength(1)
 expect(target.rt.peers[0]).toContain('First question')
 expect(target.rt.peers[0]).not.toContain('Second question')
 first.resolve('First answer')
 await until(()=>sender.rt.steers.length===2&&!b.siblings.busy(target.id))
 expect(target.rt.peers[1]).toContain('Second question')
 expect(mail(b,sender).filter(m=>m.replyTo)).toMatchObject([{replyTo:one.message_id,body:'First answer',automatic:true},{replyTo:two.message_id,body:'Second answer',automatic:true}])
 expect(target.rt.starts).toEqual([target.dispatchId])
 expect(b.store.dispatchesFor(target.id)).toMatchObject([{id:target.dispatchId,status:'done'}])
})

scenario('an explicit warm reply suppresses the final text and leaves the task result and Main wake untouched',async({b,owner,spawn,post,finish})=>{
 const sender=await spawn('Editor'),target=await spawn('Reviewer')
 await finish(target)
 const before=b.readWorker(target.id,0,'summary',false),dispatches=b.store.dispatchesFor(target.id)
 const transcript=b.store.transcriptFor(target.id),wakes=b.store.pendingWakesForCoordinator(owner.id)
 const turn=Promise.withResolvers<string>()
 target.rt.onPeer=()=>turn.promise
 const question=await (await post(sender,'message',{to:'Reviewer',message:'Any blockers?'})).json()
 expect(question).toMatchObject({delivery:'woken',worker_id:target.id})
 await until(()=>target.rt.peers.length>0)
 expect(target.rt.peers[0]).toContain(question.message_id)
 expect(b.store.activeDispatchFor(target.id)).toBeNull()
 const reply=await post(target,'message',{reply_to:question.message_id,message:'None'})
 expect(await reply.json()).toMatchObject({worker_id:sender.id,delivery:'steered'})
 expect((await post(target,'message',{reply_to:question.message_id,message:'Duplicate explicit answer'})).ok).toBe(false)
 turn.resolve('Duplicate final segment')
 await until(()=>!b.siblings.busy(target.id))
 expect(sender.rt.steers).toEqual([expect.stringContaining('None')])
 expect(mail(b,target)).toMatchObject([{id:question.message_id},{replyTo:question.message_id,body:'None'}])
 expect(b.store.transcriptFor(target.id).filter(row=>row.kind!=='peer')).toEqual(transcript)
 expect(b.store.dispatchesFor(target.id)).toEqual(dispatches)
 expect(b.readWorker(target.id,0,'summary',false)).toEqual(before)
 expect(b.store.pendingWakesForCoordinator(owner.id)).toEqual(wakes)
})

for(const failure of ['empty','error'])scenario(`a warm ${failure} response signals the requester once, not Main`,async({b,owner,spawn,post,finish})=>{
 const sender=await spawn('Editor'),target=await spawn('Reviewer')
 await finish(target)
 const wakes=b.store.pendingWakesForCoordinator(owner.id)
 target.rt.onPeer=async()=>{if(failure==='error')throw new Error('Turn failed');return '  '}
 const question=await (await post(sender,'message',{to:target.id,message:'Status?'})).json()
 await until(()=>sender.rt.steers.length>0&&!b.siblings.busy(target.id))
 expect(sender.rt.steers).toHaveLength(1)
 expect(mail(b,sender)).toMatchObject([{id:question.message_id},{replyTo:question.message_id,body:expect.stringMatching(/unavailable|fail|empty|no (reply|answer|response)/i)}])
 expect(b.store.pendingWakesForCoordinator(owner.id)).toEqual(wakes)
 expect(b.store.worker(target.id)?.status).toBe('done')
})

scenario('a late implicit answer wakes the completed asker once without an automatic reply loop',async({b,owner,spawn,post,finish})=>{
 const sender=await spawn('Editor'),target=await spawn('Reviewer')
 await finish(target)
 const answer=Promise.withResolvers<string>()
 target.rt.onPeer=()=>answer.promise
 const question=await (await post(sender,'message',{to:target.id,message:'Which file?'})).json()
 await until(()=>target.rt.peers.length===1)
 await finish(sender)
 const wakes=b.store.pendingWakesForCoordinator(owner.id)
 answer.resolve('Use source.ts')
 await until(()=>sender.rt.peers.length>0&&!b.siblings.busy(sender.id)&&!b.siblings.busy(target.id))
 expect(sender.rt.peers).toEqual([expect.stringContaining('Use source.ts')])
 expect(target.rt.peers).toHaveLength(1)
 expect(mail(b,sender)).toMatchObject([{id:question.message_id},{replyTo:question.message_id,body:'Use source.ts',automatic:true}])
 expect(sender.rt.starts).toEqual([sender.dispatchId])
 expect(b.store.pendingWakesForCoordinator(owner.id)).toEqual(wakes)
})

scenario('negotiated peer steering wins before the scheduled tool-boundary bridge',async({b,spawn,post})=>{
 const sender=await spawn('Editor'),target=await spawn('Reviewer')
 target.rt.armPeerSteerSchedule()
 const question=await (await post(sender,'message',{to:target.id,message:'Which branch?'})).json()
 expect(question).toMatchObject({delivery:'steered',worker_id:target.id})
 expect(target.rt.steers).toHaveLength(1)
 expect(target.rt.steers[0]).toContain('Which branch?')
 expect(target.rt.peerSteerTake).toBeUndefined()
})

scenario('declined peer steering batches every queued prompt at the tool boundary without side turns or new dispatches',async({b,spawn,post,finish})=>{
 const sender=await spawn('Editor'),target=await spawn('Reviewer')
 target.rt.onSteer=async()=>false
 target.rt.armPeerSteerSchedule()
 const ask=async(message:string)=>(await post(sender,'message',{to:target.id,message})).json()
 const one=await ask('First question'),two=await ask('Second question')
 expect([one.delivery,two.delivery]).toEqual(['waiting_for_tool','waiting_for_tool'])
 expect(target.rt.steers).toHaveLength(2)
 expect(target.rt.peers).toEqual([])
 expect(b.store.dispatchesFor(target.id)).toHaveLength(1)
 const batch=target.rt.peerSteerTake!()!
 expect(batch).toContain(one.message_id)
 expect(batch).toContain(two.message_id)
 expect(batch).toContain('First question')
 expect(batch).toContain('Second question')
 expect(batch.indexOf('First question')).toBeLessThan(batch.indexOf('Second question'))
 expect(mail(b,target)).toHaveLength(2)
 await finish(target)
 expect(target.rt.peers).toEqual([])
 expect(b.store.dispatchesFor(target.id)).toHaveLength(1)
 expect(mail(b,target)).toHaveLength(2)
})

scenario('a runtime without negotiated peer steering still schedules the tool-boundary bridge',async({b,spawn,post})=>{
 const sender=await spawn('Editor'),target=await spawn('Reviewer')
 Object.assign(target.rt,{peerSteer:undefined})
 target.rt.armPeerSteerSchedule()
 const question=await (await post(sender,'message',{to:target.id,message:'Status?'})).json()
 expect(question).toMatchObject({delivery:'waiting_for_tool',worker_id:target.id})
 expect(target.rt.steers).toEqual([])
 expect(target.rt.peerSteerTake!()).toContain('Status?')
})

scenario('a boundary-claimed question accepts a reply_to routed back through the sender bridge fallback',async({b,spawn,post})=>{
 const sender=await spawn('Editor'),target=await spawn('Reviewer')
 for(const worker of [sender,target]){
  worker.rt.onSteer=async()=>false
  worker.rt.armPeerSteerSchedule()
 }
 const question=await (await post(sender,'message',{to:target.id,message:'Which branch?'})).json()
 expect(question).toMatchObject({delivery:'waiting_for_tool',worker_id:target.id})
 expect(target.rt.peerSteerTake!()).toContain('Which branch?')
 const reply=await (await post(target,'message',{reply_to:question.message_id,message:'Use trunk'})).json()
 expect(reply).toMatchObject({delivery:'waiting_for_tool',worker_id:sender.id})
 expect(reply.message_id).not.toBe(question.message_id)
 const back=sender.rt.peerSteerTake!()!
 expect(back).toContain('Use trunk')
 expect(back).toContain(question.message_id)
 expect(sender.rt.peers).toEqual([])
 expect(target.rt.peers).toEqual([])
 expect(b.store.dispatchesFor(sender.id)).toHaveLength(1)
 expect(b.store.dispatchesFor(target.id)).toHaveLength(1)
 expect(mail(b,sender)).toMatchObject([
  {id:question.message_id,from:sender.id,to:target.id,body:'Which branch?'},
  {id:reply.message_id,from:target.id,to:sender.id,replyTo:question.message_id,body:'Use trunk'}
 ])
})

scenario('stopping the target invalidates the scheduled bridge claim',async({b,spawn,post})=>{
 const sender=await spawn('Editor'),target=await spawn('Reviewer')
 target.rt.onSteer=async()=>false
 target.rt.armPeerSteerSchedule()
 expect(await (await post(sender,'message',{to:target.id,message:'Status?'})).json()).toMatchObject({delivery:'waiting_for_tool'})
 await b.stopWorker(target.id,{close:true})
 expect(target.rt.peerSteerTake!()).toBeUndefined()
})

scenario('a stale sender dispatch invalidates the scheduled bridge claim',async({b,spawn,post,finish})=>{
 const sender=await spawn('Editor'),target=await spawn('Reviewer')
 target.rt.onSteer=async()=>false
 target.rt.armPeerSteerSchedule()
 expect(await (await post(sender,'message',{to:target.id,message:'Status?'})).json()).toMatchObject({delivery:'waiting_for_tool'})
 await finish(sender)
 await b.sendToWorker(sender.id,'Next task')
 expect(target.rt.peerSteerTake!()).toBeUndefined()
})

scenario('steering bridge toggle off keeps busy peer mail on the idle queue',async({b,spawn,post,finish})=>{
 process.env.TERN_ORCH_STEERING_BRIDGE='0'
 const sender=await spawn('Editor'),target=await spawn('Reviewer')
 target.rt.onSteer=async()=>false
 target.rt.armPeerSteerSchedule()
 const question=await (await post(sender,'message',{to:target.id,message:'Status?'})).json()
 expect(question).toMatchObject({delivery:'queued',worker_id:target.id})
 expect(target.rt.peerSteerTake).toBeUndefined()
 await finish(target)
 await until(()=>target.rt.peers.length>0)
 expect(target.rt.peers[0]).toContain('Status?')
 expect(target.rt.peers[0]).toContain(question.message_id)
 expect(b.store.dispatchesFor(target.id)).toHaveLength(1)
})
