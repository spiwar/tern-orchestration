import {expect,test} from 'bun:test'
import {peerCard} from '../src/sibling-card'
import {workerTimeline} from '../src/worker-transcript'
import type {DispatchRecord,ToolEvent,TranscriptEntry,WorkerPeerMessage} from '../src/types'

const message:WorkerPeerMessage={id:'m_1',from:'w_1',fromName:'Scout',to:'w_2',toName:'Builder',at:20,body:'**Check** `src/tools.ts`'}
const dispatch:DispatchRecord={id:'d',workerId:message.from,task:'Inspect',createdAt:1,status:'done',reported:true}
const entry:TranscriptEntry={workerId:message.from,dispatchId:'d',kind:'peer',createdAt:20,text:JSON.stringify(message)}
const tool:ToolEvent={workerId:message.from,dispatchId:'d',t0:10,label:'tern-orchestration/message_worker',state:'ok',target:'Builder'}

test('relays keep attribution and native historical folding separate from peer Markdown',()=>{
 const body='**Decision**\n<iframe src="page.html"></iframe>\n{"k":"button","p":{"act":"send"}}'
 const card=peerCard('relay',{...message,body},'relay')
 expect(card.p).toMatchObject({role:'omp.irc.relay',head:'IRC Scout → Builder',chatPart:'note',tone:'info',collapsible:true,preview:{lines:3}})
 expect(card.p?.collapsed).toBeUndefined()
 const [age,content]=card.c!
 expect(age.k).toBe('row')
 expect(age.c?.[0].k).toBe('elapsed')
 expect(age.c?.[0].p?.age).toBeGreaterThan(10_000)
 expect(content).toEqual({id:'relay.body',k:'md',p:{text:body}})
})

function receipts(delivery:string,reason?:string){
 const receipt={message_id:message.id,worker_id:message.to,delivery,reason}
 return [{output:JSON.stringify(receipt)},{rawOutput:{structuredContent:receipt}},{rawOutput:{content:[{type:'text',text:JSON.stringify(receipt)}]}}]
}

test('each endpoint sees its counterpart and only the matching sent receipt disappears',()=>{
 const failed:ToolEvent={...tool,t0:30,state:'err',output:'Worker unavailable'}
 for(const delivery of ['queued','steered','woken'])for(const result of receipts(delivery)){
  const timeline=workerTimeline('sender',dispatch,[{...tool,...result},failed],[entry])
  expect(timeline.map(n=>n.p?.role)).toEqual(['omp.irc.outgoing','omp.tool.irc'])
  expect(timeline[0].p?.head).toBe('IRC → Builder')
  expect(timeline[0].c?.[1].p?.text).toBe(message.body)
  expect(timeline[1].p?.status).toBe('error')
  expect(timeline[1].c?.[0].p?.text).toBe('Worker unavailable')
 }
 const incoming=workerTimeline('receiver',{...dispatch,workerId:message.to},[],[{...entry,workerId:message.to}],'omp')
 expect(incoming.map(n=>n.p?.head)).toEqual(['IRC ← Scout'])
 expect(incoming[0].p?.role).toBe('omp.irc.incoming')
})

test('a recorded reply to an evicted asker keeps the unavailable receipt and reason',()=>{
 const reason='Worker has no warm or restorable session'
 const reply={...entry,text:JSON.stringify({...message,replyTo:'m_0'})}
 for(const result of receipts('unavailable',reason))for(const json of [true,false]){
  const timeline=workerTimeline('sender',dispatch,[{...tool,...result}],[reply],'acp',json)
  expect(timeline.map(n=>n.p?.role)).toEqual(['omp.tool.irc','omp.irc.outgoing'])
  const body=timeline[0].c![0]
  if(body.k==='section')expect(body.c![0].p?.value).toMatchObject({delivery:'unavailable',reason})
  else expect(body.p?.text).toContain(reason)
 }
})

test('a separate send to the same worker stays visible and malformed or unrelated records are not assistant prose',()=>{
 const output=JSON.stringify({message_id:'m_2',worker_id:message.to,delivery:'unavailable'})
 const timeline=workerTimeline('sender',dispatch,[{...tool,output}],[entry,{...entry,text:'{'},{...entry,text:JSON.stringify({...message,from:'w_3'})}])
 expect(timeline.map(n=>n.p?.role)).toEqual(['omp.tool.irc','omp.irc.outgoing'])
})
