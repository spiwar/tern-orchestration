import {expect,test} from 'bun:test'
import {siblingFixture,until,type SiblingFixture,type SiblingWorker} from './helpers/sibling-fixture'

function revival(name:string,run:(f:SiblingFixture,sender:SiblingWorker,peer:SiblingWorker)=>Promise<void>,idleRuntimeMs=0){
 test(name,async()=>{
  const f=await siblingFixture(idleRuntimeMs)
  try{
   const sender=await f.spawn('Sender'),peer=await f.spawn('Peer')
   await run(f,sender,peer)
  }finally{
   try{await until(()=>f.runtimes.every(r=>!f.b.siblings.busy(r.worker.id)))}finally{await f.close()}
  }
 })
}

revival('interrupt after forced peer disconnect resumes the assignment with saved context',async({b,owner,post,finish,runtimes},sender,peer)=>{
 await finish(peer)
 peer.rt.onPeer=(_,signal)=>{
  const {promise,reject}=Promise.withResolvers<string>()
  signal.addEventListener('abort',()=>{
   peer.rt.peerDisconnected=true
   reject(signal.reason)
  },{once:true})
  return promise
 }
 expect(await (await post(sender,'message',{to:peer.id,message:'Side question'})).json()).toMatchObject({delivery:'woken'})
 expect(await b.sendToWorker(peer.id,'Coordinator task','interrupt',owner)).toMatchObject({delivery:'queued'})
 await until(()=>runtimes.length===3)
 const next=runtimes[2]
 expect(next.worker.id).toBe(peer.id)
 expect(next.worker.acpSessionId).toBe(peer.rt.sessionId)
 expect(next.options.priorContext).toContain('Review Peer')
 expect(next.options.priorContext).toContain('Original summary')
 expect(next.prompt).toContain('Coordinator task')
 expect(sender.rt.steers).toEqual([])
},60_000)

revival('idle stop preserves background work and blocks peer mail until the next dispatch',async({b,owner,post,finish,runtimes},sender,peer)=>{
 await finish(peer)
 peer.rt.hasBackgroundWork=true
 await b.stopWorker(peer.id,{close:false})
 expect(peer.rt.stopped).toBe(false)
 expect(b.runtimes.get(peer.id)).toBe(peer.rt)
 expect(b.store.worker(peer.id)?.status).toBe('done')
 peer.rt.hasBackgroundWork=false
 b.jobsChanged(peer.id)
 expect(await (await post(sender,'message',{to:peer.id,message:'Still there?'})).json()).toMatchObject({delivery:'unavailable'})
 expect(peer.rt.peers).toEqual([])
 expect(await b.sendToWorker(peer.id,'Resume','queue',owner)).toMatchObject({delivery:'started'})
 expect(runtimes).toHaveLength(2)
 expect(await (await post(sender,'message',{to:peer.id,message:'Now?'})).json()).toMatchObject({delivery:'steered'})
},60_000)

revival('idle eviction restores only the original session for one isolated answer',async({b,post,finish,runtimes},sender,peer)=>{
 await finish(peer)
 expect(peer.rt.stopped).toBe(true)
 expect(b.canRestoreSibling(peer.id)).toBe(true)
 const before=b.readWorker(peer.id,0,'summary',false),wakes=b.store.pendingWakesForWorker(peer.id)
 const question=await (await post(sender,'message',{to:peer.id,message:'Which branch?'})).json()
 expect(question.delivery).toBe('woken')
 await until(()=>sender.rt.steers.length>0&&!b.siblings.busy(peer.id))
 expect(runtimes).toHaveLength(3)
 const cold=runtimes[2]
 expect(cold.worker.id).toBe(peer.id)
 expect(cold.worker.acpSessionId).toBe(peer.rt.sessionId)
 expect(cold.options.dispatchToken).toBeUndefined()
 expect(cold.options.brokerJsonPath).toBeFalsy()
 expect(cold.options.brokerUrl).toBeUndefined()
 expect(cold.options.priorContext).toBeUndefined()
 expect(cold.starts).toEqual([])
 expect(cold.peers).toEqual([expect.stringContaining('Which branch?')])
 expect(cold.peers[0]).not.toContain('message_worker')
 expect(cold.stopped).toBe(true)
 expect(sender.rt.steers).toEqual([expect.stringContaining('Restored answer')])
 expect(sender.rt.steers[0]).toContain(question.message_id)
 expect(b.readWorker(peer.id,0,'summary',false)).toEqual(before)
 expect(b.store.pendingWakesForWorker(peer.id)).toEqual(wakes)
 expect(b.store.dispatchesFor(peer.id)).toMatchObject([{id:peer.dispatchId,status:'done'}])
 expect(b.canRestoreSibling(peer.id)).toBe(true)
 b.sessionReady(peer.id,{acpSessionId:crypto.randomUUID()})
 expect(b.canRestoreSibling(peer.id)).toBe(false)
 expect(await (await post(sender,'message',{to:peer.id,message:'Another question'})).json()).toMatchObject({delivery:'unavailable'})
 expect(runtimes).toHaveLength(3)
})

revival('unsupported, stopped, closed, dismissed and failed sessions cannot be revived',async({b,post,spawn,finish,runtimes},sender,unsupported)=>{
 unsupported.rt.supportsPeerRestore=false
 await finish(unsupported)
 const stopped=await spawn('Stopped'),closed=await spawn('Closed'),hidden=await spawn('Hidden'),failed=await spawn('Failed')
 await finish(stopped)
 await b.stopWorker(stopped.id)
 await finish(closed)
 await b.stopWorker(closed.id,{close:true})
 await finish(hidden)
 expect(b.dismissWorker(hidden.id).ok).toBe(true)
 await finish(failed,'failed')
 for(const worker of [unsupported,stopped,closed,hidden,failed]){
  expect(worker.rt.stopped).toBe(true)
  expect(b.canRestoreSibling(worker.id)).toBe(false)
  const response=await post(sender,'message',{to:worker.id,message:'Still there?'})
  if(worker===hidden)expect(response.status).toBe(403)
  else expect(await response.json()).toMatchObject({delivery:'unavailable'})
 }
 expect(runtimes).toHaveLength(6)
})

revival('failed restore sends one correlated failure to the asker without starting a replacement task',async({b,owner,finish,restore,post,runtimes},sender,peer)=>{
 await finish(peer)
 const wakes=b.store.pendingWakesForCoordinator(owner.id)
 restore.answer=async()=>{throw new Error('Private adapter diagnostic')}
 const question=await (await post(sender,'message',{to:peer.id,message:'Which branch?'})).json()
 await until(()=>sender.rt.steers.length>0&&!b.siblings.busy(peer.id))
 expect(sender.rt.steers).toEqual([expect.stringMatching(/unavailable|fail|could not|unable/i)])
 expect(sender.rt.steers[0]).toContain(question.message_id)
 expect(sender.rt.steers[0]).not.toContain('Private adapter diagnostic')
 expect(runtimes[2].stopped).toBe(true)
 expect(b.store.dispatchesFor(peer.id)).toMatchObject([{id:peer.dispatchId,status:'done'}])
 expect(b.store.pendingWakesForCoordinator(owner.id)).toEqual(wakes)
})

revival('a late reply reaches the evicted asker once and does not start a reply loop',async({b,owner,post,finish,runtimes},sender,peer)=>{
 const question=await (await post(sender,'message',{to:peer.id,message:'Which branch?'})).json()
 await finish(sender)
 expect(sender.rt.stopped).toBe(true)
 const wakes=b.store.pendingWakesForCoordinator(owner.id)
 const reply=await post(peer,'message',{reply_to:question.message_id,message:'Use trunk'})
 expect(await reply.json()).toMatchObject({worker_id:sender.id,delivery:'woken'})
 await until(()=>!b.siblings.busy(sender.id))
 expect(runtimes[2].worker.acpSessionId).toBe(sender.rt.sessionId)
 expect(runtimes[2].peers).toEqual([expect.stringContaining('Use trunk')])
 expect(runtimes[2].stopped).toBe(true)
 expect(peer.rt.steers).toEqual([expect.stringContaining('Which branch?')])
 expect(b.store.pendingWakesForCoordinator(owner.id)).toEqual(wakes)
})

for(const action of ['queue','handoff','stop'])revival(`${action} during restore takes priority over pending peer mail`,async({b,owner,finish,post,restore,runtimes},sender,peer)=>{
 await finish(peer)
 const answer=Promise.withResolvers<string>()
 let signal:AbortSignal|undefined
 restore.answer=async(_,abort)=>{signal=abort;return answer.promise}
 try{
  await post(sender,'message',{to:peer.id,message:'First question'})
  await until(()=>!!signal)
  expect(await (await post(sender,'message',{to:peer.id,message:'Second question'})).json()).toMatchObject({delivery:'queued'})
  if(action==='queue')expect(await b.sendToWorker(peer.id,'Coordinator task','queue',owner)).toMatchObject({delivery:'queued'})
  else if(action==='stop')await b.stopWorker(peer.id)
  else{
   const next=b.attachCoordinator({pane:'other',windowKey:owner.windowKey,connection:'other',provider:'omp',sessionId:'other',cwd:owner.cwd})
   expect(b.transferOwnership(owner.id,next.id,false,[peer.id])).toEqual([peer.id])
  }
  expect(signal!.aborted).toBe(action!=='queue')
 }finally{answer.resolve('First answer')}
 await until(()=>!b.siblings.busy(peer.id))
 expect(runtimes[2].stopped).toBe(true)
 expect(runtimes[2].peers).toEqual([expect.stringContaining('First question')])
 if(action==='queue'){
  expect(runtimes).toHaveLength(4)
  expect(runtimes[3].prompt).toContain('Coordinator task')
  expect(runtimes[3].prompt).not.toContain('Second question')
  expect(b.store.dispatchesFor(peer.id).slice(1).map(d=>d.task)).toEqual(['Coordinator task'])
 }else{
  expect(runtimes).toHaveLength(3)
  expect(sender.rt.steers.join('')).not.toContain('First answer')
  expect(b.store.dispatchesFor(peer.id)).toHaveLength(1)
 }
})
