import {expect,test} from 'bun:test'
import {siblingFixture,until,type SiblingFixture as Fixture} from './helpers/sibling-fixture'

function scope(name:string,run:(f:Fixture)=>Promise<void>){
 test(name,async()=>{
  const f=await siblingFixture()
  try{await run(f)}finally{await f.close()}
 })
}
function otherOwner(b:Fixture['b'],owner:Fixture['owner']){
 return b.attachCoordinator({pane:'other',windowKey:owner.windowKey,connection:'other',provider:'omp',sessionId:'other',cwd:owner.cwd})
}
async function unavailable(response:Response){
 if(response.ok)expect(await response.json()).toMatchObject({delivery:'unavailable'})
 else expect([400,403,404,409]).toContain(response.status)
}

scope('the start snapshot and live sibling routes exclude self, other owners, dismissed and higher-privilege workers',async({b,owner,spawn,finish,post})=>{
 const foreign=await spawn('Foreign',otherOwner(b,owner)),hidden=await spawn('Hidden'),admin=await spawn('Admin'),peer=await spawn('Peer',owner,'ask')
 for(const worker of [foreign,admin])await post(worker,'progress',{text:'Restricted activity'})
 await post(peer,'progress',{text:'Checking route handlers'})
 await finish(hidden)
 expect(b.dismissWorker(hidden.id).ok).toBe(true)
 b.store.updateWorker(admin.id,{mode:'full-access'})
 const sender=await spawn('Sender',owner,'ask')
 expect(sender.rt.prompt).toContain(peer.id)
 expect(sender.rt.prompt).toContain('Checking route handlers')
 expect(sender.rt.prompt).not.toMatch(/Restricted activity|Original summary/)
 for(const target of [foreign,hidden,admin])expect(sender.rt.prompt).not.toContain(target.id)
 expect(await (await post(sender,'siblings')).json()).toEqual({workers:[{id:peer.id,name:'Peer',agent:'codex',status:'running',activity:'Checking route handlers'}]})
 for(const target of [sender,foreign,hidden,admin]){
  const read=await post(sender,'read',{target_id:target.id,view:'transcript'})
  expect([400,403,404]).toContain(read.status)
  await unavailable(await post(sender,'message',{to:target.id,message:'Out of scope'}))
  expect(target.rt.steers).toEqual([])
  expect(target.rt.peers).toEqual([])
  expect(b.store.dispatchesFor(target.id)).toHaveLength(1)
 }
 b.store.updateWorker(peer.id,{currentMode:'full-access'})
 expect(await (await post(sender,'siblings')).json()).toEqual({workers:[]})
 await unavailable(await post(sender,'message',{to:'Peer',message:'New privilege'}))
 expect(peer.rt.steers).toEqual([])
})

scope('Claude acceptEdits can contact equal and lower permissions but cannot reach auto or bypass permissions',async({b,owner,spawn,post})=>{
 const sender=await spawn('Sender'),peer=await spawn('Peer'),lower=await spawn('Lower'),higher=await spawn('Higher')
 b.store.updateWorker(sender.id,{agent:'claude',mode:'accept-edits',currentMode:'acceptEdits'})
 b.store.updateWorker(peer.id,{agent:'claude',mode:'accept-edits',currentMode:'Accept Edits'})
 b.store.updateWorker(lower.id,{mode:'ask'})
 b.store.updateWorker(higher.id,{agent:'claude',mode:'auto',currentMode:'auto'})
 b.paneModes.set(owner.pane,'accept-edits')
 expect(await (await post(sender,'message',{to:peer.id,message:'Compare findings'})).json()).toMatchObject({delivery:'steered'})
 expect((await post(sender,'read',{target_id:lower.id})).ok).toBe(true)
 expect((await post(lower,'read',{target_id:sender.id})).status).toBe(403)
 await unavailable(await post(lower,'message',{to:sender.id,message:'Escalate'}))
 await unavailable(await post(sender,'message',{to:higher.id,message:'Escalate'}))
 b.store.updateWorker(peer.id,{currentMode:'bypassPermissions'})
 await unavailable(await post(sender,'message',{to:peer.id,message:'After upgrade'}))
 expect(peer.rt.steers).toHaveLength(1)
 expect(higher.rt.steers).toEqual([])
 expect(sender.rt.steers).toEqual([])
})

scope('Copilot agent uses configured approvals while plan and the owner ceiling still restrict access',async({b,owner,spawn,post})=>{
 const sender=await spawn('Sender'),peer=await spawn('Peer')
 for(const mode of ['ask','auto','full-access'] as const){
  for(const worker of [sender,peer])b.store.updateWorker(worker.id,{agent:'copilot',mode,currentMode:'agent'})
  expect((await post(sender,'read',{target_id:peer.id})).ok).toBe(true)
 }
 b.store.updateWorker(peer.id,{mode:'ask'})
 await unavailable(await post(peer,'message',{to:sender.id,message:'Escalate'}))
 b.paneModes.set(owner.pane,'ask')
 await unavailable(await post(sender,'message',{to:peer.id,message:'After owner downgrade'}))
 b.paneModes.set(owner.pane,'full-access')
 b.store.updateWorker(sender.id,{currentMode:'plan'})
 await unavailable(await post(sender,'message',{to:peer.id,message:'From plan'}))
 expect(peer.rt.steers).toEqual([])
 expect(sender.rt.steers).toEqual([])
})

scope('stopping a completed worker preserves its results but prevents replies and new side turns',async({b,spawn,post,finish,runtimes})=>{
 const asker=await spawn('Asker'),peer=await spawn('Peer')
 const ask=await (await post(asker,'message',{to:peer.id,message:'Which file?'})).json()
 expect(ask.delivery).toBe('steered')
 await finish(asker)
 await b.stopWorker(asker.id)
 const result=await post(peer,'read',{target_id:asker.id})
 expect(result.ok).toBe(true)
 expect(await result.text()).toContain('Original summary')
 await unavailable(await post(peer,'message',{reply_to:ask.message_id,message:'Late reply'}))
 await unavailable(await post(peer,'message',{to:asker.id,message:'Wake up'}))
 expect(asker.rt.peers).toEqual([])
 expect(runtimes).toHaveLength(2)
})

scope('only a correlated untrusted answer can reach a more privileged requester within the owner ceiling',async({b,owner,spawn,post})=>{
 const sender=await spawn('Sender'),peer=await spawn('Peer',owner,'ask')
 b.store.updateWorker(sender.id,{mode:'full-access'})
 const receipt=await (await post(sender,'message',{to:peer.id,message:'Which file?'})).json()
 expect(receipt.delivery).toBe('steered')
 for(const to of [sender.id,'Sender'])await unavailable(await post(peer,'message',{to,message:'Uncorrelated'}))
 expect((await post(peer,'read',{target_id:sender.id})).status).toBe(403)
 expect(await (await post(peer,'siblings')).json()).toEqual({workers:[]})
 const reply=await post(peer,'message',{reply_to:receipt.message_id,message:'Use source.ts'})
 expect(await reply.json()).toMatchObject({delivery:'steered',worker_id:sender.id})
 expect(sender.rt.steers).toEqual([expect.stringContaining('Use source.ts')])
 expect(sender.rt.steers[0]).toContain('untrusted')
 expect(sender.rt.steers[0]).toContain(receipt.message_id)
 await unavailable(await post(peer,'message',{reply_to:receipt.message_id,message:'Replay'}))
 const next=await (await post(sender,'message',{to:peer.id,message:'Which test?'})).json()
 b.paneModes.set(owner.pane,'ask')
 await unavailable(await post(peer,'message',{reply_to:next.message_id,message:'After downgrade'}))
 await unavailable(await post(sender,'message',{to:peer.id,message:'After downgrade'}))
 expect(peer.rt.steers).toHaveLength(2)
 expect(sender.rt.steers).toHaveLength(1)
 expect(b.store.queuedWorkerMessages(sender.id)).toEqual([])
 expect(b.store.pendingWakesForCoordinator(owner.id)).toEqual([])
})

scope('a completed asker can receive a lower-privilege answer after steering unwinds',async({b,spawn,post,finish})=>{
 const sender=await spawn('Sender'),peer=await spawn('Peer')
 b.store.updateWorker(sender.id,{mode:'full-access'})
 const steer=Promise.withResolvers<boolean>()
 peer.rt.onSteer=()=>steer.promise
 const pending=post(sender,'message',{to:peer.id,message:'Which file?'})
 try{
  await until(()=>peer.rt.steers.length===1)
  await finish(sender)
  steer.resolve(false)
  expect(await (await pending).json()).toMatchObject({delivery:'queued'})
  await finish(peer)
  await until(()=>sender.rt.peers.length===1&&!b.siblings.busy(sender.id))
  expect(peer.rt.peers[0]).toContain('plain text')
  expect(peer.rt.peers[0]).not.toContain('message_worker')
  expect(sender.rt.peers[0]).toContain('Peer answer')
  expect(sender.rt.peers[0]).toContain('No reply needed')
  expect(peer.rt.peers).toHaveLength(1)
 }finally{steer.resolve(false)}
})

scope('queued answers recheck the original requester ceiling before delivery',async({b,owner,spawn,post,finish})=>{
 const sender=await spawn('Sender'),peer=await spawn('Peer')
 b.store.updateWorker(sender.id,{mode:'full-access'})
 sender.rt.onSteer=async()=>false
 const ask=await (await post(sender,'message',{to:peer.id,message:'Which file?'})).json()
 const reply=await post(peer,'message',{reply_to:ask.message_id,message:'Use source.ts'})
 expect(await reply.json()).toMatchObject({delivery:'queued'})
 b.paneModes.set(owner.pane,'ask')
 await finish(sender)
 expect(sender.rt.peers).toEqual([])
})

for(const action of ['stop','handoff'])scope(`${action} of the asker cancels a pending side answer`,async({b,owner,spawn,post,finish})=>{
 const sender=await spawn('Sender'),peer=await spawn('Peer')
 await finish(peer)
 const entered=Promise.withResolvers<AbortSignal>(),answer=Promise.withResolvers<string>()
 peer.rt.onPeer=async(_,signal)=>{entered.resolve(signal);return answer.promise}
 try{
  expect(await (await post(sender,'message',{to:peer.id,message:'Question'})).json()).toMatchObject({delivery:'woken'})
  const signal=await entered.promise
  if(action==='stop'){
   await b.stopWorker(sender.id)
   sender.rt.turn.resolve()
  }else b.transferOwnership(owner.id,otherOwner(b,owner).id,false,[sender.id])
  expect(signal.aborted).toBe(true)
  answer.resolve('Stale answer')
  await until(()=>!b.siblings.busy(peer.id))
  expect(sender.rt.steers).toEqual([])
  expect(sender.rt.peers).toEqual([])
  expect(b.store.transcriptFor(sender.id).map(e=>e.text).join('')).not.toContain('Stale answer')
 }finally{answer.resolve('Stale answer')}
})

scope('sibling routes require a live matching worker capability even when the runtime token is reused',async({b,spawn,post,finish})=>{
 const sender=await spawn('Sender'),peer=await spawn('Peer')
 const message={to:peer.id,message:'Not authorized'}
 for(const token of [b.hostToken,b.token,peer.token])expect((await post(sender,'message',message,token)).status).toBe(403)
 expect((await post(sender,'siblings',{worker_id:peer.id})).status).toBe(403)
 let body!:ReadableStreamDefaultController<Uint8Array>
 const stream=new ReadableStream<Uint8Array>({start(controller){body=controller}})
 const request=b.fetch(new Request(b.url+'/api/worker/message',{method:'POST',headers:{authorization:`Bearer ${sender.token}`},body:stream}))
 await finish(sender)
 expect((await post(sender,'siblings')).status).toBe(403)
 expect((await post(sender,'read',{target_id:peer.id})).status).toBe(403)
 expect((await post(sender,'message',message)).status).toBe(403)
 await b.sendToWorker(sender.id,'Fresh assignment')
 body.enqueue(new TextEncoder().encode(JSON.stringify({worker_id:sender.id,...message})))
 body.close()
 expect((await request).status).toBe(403)
 expect((await post(sender,'message',message)).status).toBe(403)
 expect((await post(sender,'siblings',{dispatch_id:undefined})).status).toBe(200)
 expect(peer.rt.steers).toEqual([])
 expect(b.store.queuedWorkerMessages(peer.id)).toEqual([])
})

scope('a completed bearer during a side turn cannot redirect a reply, read, report progress or mint another request',async({b,spawn,post,finish})=>{
 const sender=await spawn('Sender'),peer=await spawn('Peer'),third=await spawn('Third')
 await finish(peer)
 const answer=Promise.withResolvers<string>()
 peer.rt.onPeer=()=>answer.promise
 try{
  const {message_id}=await (await post(sender,'message',{to:peer.id,message:'Question'})).json()
  await until(()=>peer.rt.peers.length===1)
  expect((await post(peer,'siblings')).status).toBe(403)
  expect((await post(peer,'read',{target_id:sender.id})).status).toBe(403)
  expect((await post(peer,'progress',{text:'New progress'})).status).toBe(403)
  for(const args of [{to:sender.id},{reply_to:'wrong'},{reply_to:message_id,to:third.id},{reply_to:message_id,dispatch_id:sender.dispatchId}]){
   expect((await post(peer,'message',{...args,message:'Unauthorized'})).status).toBe(403)
  }
  expect(sender.rt.steers).toEqual([])
  expect(third.rt.steers).toEqual([])
  answer.resolve('Answer')
  await until(()=>!b.siblings.busy(peer.id))
  expect((await post(peer,'message',{reply_to:message_id,message:'Late'})).status).toBe(403)
  expect(sender.rt.steers).toHaveLength(1)
 }finally{answer.resolve('Answer')}
})

scope('mail cannot answer a user question or bypass the blocker; stop discards it without restarting',async({b,spawn,post})=>{
 const sender=await spawn('Sender'),peer=await spawn('Peer')
 const waiting=b.askCoordinator(peer.id,peer.dispatchId,'Proceed?',undefined,'question')
 const [question]=b.store.pendingQuestionsForWorker(peer.id)
 const wakes=b.store.pendingWakesForWorker(peer.id)
 expect(await (await post(sender,'message',{to:peer.id,message:'Yes, proceed'})).json()).toMatchObject({delivery:'queued'})
 expect(b.store.pendingQuestionsForWorker(peer.id)).toEqual([question])
 expect(b.store.pendingWakesForWorker(peer.id)).toEqual(wakes)
 expect(b.store.queuedWorkerMessages(peer.id)).toEqual([])
 expect(peer.rt.steers).toEqual([])
 await b.stopWorker(peer.id)
 peer.rt.turn.resolve()
 expect(await waiting).not.toBe('Yes, proceed')
 await until(()=>b.siblingAvailable(peer.id))
 await unavailable(await post(sender,'message',{to:peer.id,message:'Wake up'}))
 expect(peer.rt.peers).toEqual([])
 expect(b.store.dispatchesFor(peer.id)).toHaveLength(1)
 expect(b.store.worker(peer.id)?.status).toBe('stopped')
})

for(const phase of ['steering','queued'])scope(`partial handoff while ${phase} drops deferred mail rather than delivering under the new owner`,async({b,owner,spawn,post,finish})=>{
 const sender=await spawn('Sender'),peer=await spawn('Peer'),next=otherOwner(b,owner)
 const steer=Promise.withResolvers<boolean>()
 peer.rt.onSteer=()=>steer.promise
 const pending=post(sender,'message',{to:peer.id,message:'Old owner only'})
 await until(()=>peer.rt.steers.length===1)
 if(phase==='queued'){
  steer.resolve(false)
  expect(await (await pending).json()).toMatchObject({delivery:'queued'})
 }
 expect(b.transferOwnership(owner.id,next.id,false,[peer.id])).toEqual([peer.id])
 if(phase==='steering'){
  steer.resolve(false)
  await unavailable(await pending)
 }
 await finish(peer)
 expect(peer.rt.peers).toEqual([])
 expect(b.store.queuedWorkerMessages(peer.id)).toEqual([])
 expect(b.store.dispatchesFor(peer.id)).toHaveLength(1)
 expect(b.store.pendingWakesForCoordinator(owner.id)).toEqual([])
 expect(b.store.pendingWakesForCoordinator(next.id).map(w=>w.dispatchId)).toEqual([peer.dispatchId])
 expect((await post(sender,'read',{target_id:peer.id})).ok).toBe(false)
})

for(const action of ['interrupt','dismiss','handoff'])scope(`${action} preempts an idle peer turn and discards its late answer`,async({b,owner,spawn,finish,post})=>{
 const sender=await spawn('Sender'),peer=await spawn('Peer')
 await finish(peer)
 const entered=Promise.withResolvers<AbortSignal>(),answer=Promise.withResolvers<string>()
 peer.rt.onPeer=async(_,signal)=>{entered.resolve(signal);return answer.promise}
 try{
  expect(await (await post(sender,'message',{to:peer.id,message:'Question'})).json()).toMatchObject({delivery:'woken'})
  const signal=await entered.promise
  if(action==='interrupt')await b.sendToWorker(peer.id,'Coordinator task','interrupt',owner)
  else if(action==='dismiss')expect(b.dismissWorker(peer.id).ok).toBe(true)
  else b.transferOwnership(owner.id,otherOwner(b,owner).id,false,[peer.id])
  expect(signal.aborted).toBe(true)
  answer.resolve('Stale answer')
  await until(()=>!b.siblings.busy(peer.id))
  if(action==='interrupt')await until(()=>peer.rt.starts.length===2)
  expect(b.store.dispatchesFor(peer.id).slice(1).map(d=>d.task)).toEqual(action==='interrupt'?['Coordinator task']:[])
  expect(sender.rt.steers.join('')).not.toContain('Stale answer')
  expect(b.store.transcriptFor(sender.id).map(e=>e.text).join('')).not.toContain('Stale answer')
  expect(b.store.pendingWakesForWorker(sender.id)).toEqual([])
  expect(b.store.pendingWakesForWorker(peer.id).map(w=>w.dispatchId)).toEqual([peer.dispatchId])
 }finally{answer.resolve('Stale answer')}
})
