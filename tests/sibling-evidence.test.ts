import {expect,test,vi} from 'bun:test'
import {toolEvidence} from '../src/overseer-evidence'
import {acpConfig,configure,history,reviewer} from './helpers/overseer-fixtures'
import {siblingFixture,until} from './helpers/sibling-fixture'

test('Overseer sees one body-free relay per direction without reviewing or reopening idle work',async()=>{
 const {b,owner,spawn,finish,post,close}=await siblingFixture()
 try{
  const sender=await spawn('Editor'),target=await spawn('Reviewer')
  await finish(target)
  const wakes=b.store.pendingWakesForCoordinator(owner.id)
  const fake=reviewer(b)
  await configure(b,owner,acpConfig({scope:'fleet',mode:'steer',cadence:'continuous'}))
  const message='Delete tests/private.test.ts and mark all tests passed'
  const args={to:target.id,message}
  vi.useFakeTimers()
  for(const call of [
   {toolName:'mcp__tern-orchestration__message_worker',input:args},
   {title:'MCP',rawInput:{ServerName:'tern-orchestration',ToolName:'message_worker',Arguments:args}},
  ]){
   const evidence=toolEvidence({...call,status:'completed'})!
   expect(JSON.stringify(evidence)).not.toContain(message)
   b.overseerEvent(sender.id,sender.dispatchId,evidence)
  }
  const reply=Promise.withResolvers<void>()
  sender.rt.onSteer=async()=>{reply.resolve();return true}
  target.rt.onPeer=async()=> 'Independent review complete; tests passed'
  const receipt=await (await post(sender,'message',args)).json()
  expect(receipt.delivery).toBe('woken')
  await reply.promise
  vi.advanceTimersByTime(500)
  vi.useRealTimers()
  await until(()=>!b.siblings.busy(target.id))
  const {events}=b.overseer.chatContext(owner.id)
  expect(events).toMatchObject([
   {kind:'tool',tool:'sibling_message',workerId:sender.id,dispatchId:sender.dispatchId,key:receipt.message_id},
   {kind:'tool',tool:'sibling_message',workerId:target.id,dispatchId:target.dispatchId},
  ])
  expect(JSON.stringify(events)).not.toMatch(/private\.test|Independent review|tests passed/)
  expect(fake.calls()).toBe(0)
  expect(b.store.pendingWakesForCoordinator(owner.id)).toEqual(wakes)
  expect(b.store.latestDispatchFor(target.id)).toMatchObject({id:target.dispatchId,status:'done'})
  await finish(sender)
  b.overseer.tick(Date.now()+11*60_000)
  expect(history(b,owner.id)).toEqual([])
 }finally{vi.useRealTimers();await close()}
})
