import {expect,test} from 'bun:test'
import type {Broker} from '../src/broker'
import {reviewContext,transcriptReader} from '../src/overseer-context'
import type {Evidence} from '../src/overseer-types'
import type {HandoffTurn} from '../src/types'
import {acpConfig,attach,overseerFixtures,spawnWorker} from './helpers/overseer-fixtures'

const {setup}=overseerFixtures()

type TextPage={text:string;offset:number;next_offset:number;has_more:boolean;total_chars:number;target:string;view:string;name?:string}

function stubTurns(broker:Broker,turns:()=>HandoffTurn[]|Promise<HandoffTurn[]>){
 broker.overseerTurns=async()=>await turns()
}

async function readAll(read:(input:{target:string;view?:'transcript'|'tools';offset?:number;dispatchId?:string})=>Promise<unknown>,input:{target:string;view?:'transcript'|'tools';dispatchId?:string}){
 let offset=0,pages=0,text=''
 for(;;){
  const page=await read({...input,offset}) as TextPage
  pages++
  text+=page.text
  offset=page.next_offset
  if(!page.has_more)break
  expect(pages).toBeLessThan(50)
 }
 return {text,pages}
}

test('reviewContext enriches lightweight tool events from the tool ledger',async()=>{
 const {broker,dir}=await setup()
 const binding=attach(broker,'pane','win','sess',dir)
 const {workerId,dispatchId}=await spawnWorker(broker,binding,dir,'inspect parser')
 broker.tool(workerId,{dispatchId,toolCallId:'call-1',label:'Run tests',state:'ok',t0:1,t1:2,target:'bun test src/a.test.ts',files:['src/a.test.ts'],exitCode:0})
 broker.tool(workerId,{dispatchId,toolCallId:'call-2',label:'Run tests',state:'err',t0:3,t1:4,target:'bun test src/b.test.ts',exitCode:1,output:'FAIL src/b.test.ts\nassertion error'})
 const events:Evidence[]=[
  {kind:'tool',tool:'bash',key:'call-1',workerId,dispatchId},
  {kind:'tool',tool:'bash',key:'call-2',workerId,dispatchId,status:'pending'},
 ]
 const out=reviewContext(broker,binding,acpConfig({scope:'fleet'}),events)
 const first=out.find(event=>event.key==='call-1')!
 const second=out.find(event=>event.key==='call-2')!
 expect(first.text).toBe('bun test src/a.test.ts')
 expect(first.status).toBe('completed')
 expect(first.path).toBe('src/a.test.ts')
 expect(first.exitCode).toBe(0)
 expect(first.output).toBeUndefined()
 expect(second.text).toBe('bun test src/b.test.ts')
 expect(second.status).toBe('failed')
 expect(second.exitCode).toBe(1)
 expect(second.output).toContain('assertion error')
 const assignment=out.find(event=>event.kind==='assignment'&&event.workerId===workerId)
 expect(assignment?.text).toContain('inspect parser')
})

test('reviewContext drops cross-scope, unowned, dismissed, stale and overseer-authored events and enables active fleet workers mid-task',async()=>{
 const {broker,dir}=await setup()
 const binding=attach(broker,'pane','win','sess',dir)
 const other=attach(broker,'other-pane','other-win','other-sess',dir)
 const mine=await spawnWorker(broker,binding,dir,'mine')
 const theirs=await spawnWorker(broker,other,dir,'their task')
 const sibling=await spawnWorker(broker,binding,dir,'sibling')
 const toolEvent=(target:{workerId:string;dispatchId:string},key:string):Evidence=>({kind:'tool',tool:'bash',key,workerId:target.workerId,dispatchId:target.dispatchId})
 let out=reviewContext(broker,binding,acpConfig({scope:'fleet'}),[toolEvent(mine,'a'),toolEvent(theirs,'b'),toolEvent(sibling,'c')])
 expect(out.some(event=>event.key==='a')).toBe(true)
 expect(out.some(event=>event.key==='b')).toBe(false)
 expect(out.some(event=>event.key==='c')).toBe(true)
 out=reviewContext(broker,binding,acpConfig({scope:'worker',workerId:mine.workerId}),[toolEvent(mine,'a'),toolEvent(sibling,'c')])
 expect(out.some(event=>event.key==='a')).toBe(true)
 expect(out.some(event=>event.key==='c')).toBe(false)
 out=reviewContext(broker,binding,acpConfig({scope:'session'}),[toolEvent(mine,'a'),{kind:'intent',text:'keep API stable'}])
 expect(out.some(event=>event.key==='a')).toBe(false)
 expect(out.some(event=>event.kind==='intent')).toBe(true)
 out=reviewContext(broker,binding,acpConfig({scope:'fleet'}),[{...toolEvent(mine,'a'),text:'[Overseer] private thread'}])
 expect(out.some(event=>event.key==='a')).toBe(false)
 broker.store.updateWorker(sibling.workerId,{dismissed:true})
 out=reviewContext(broker,binding,acpConfig({scope:'fleet'}),[toolEvent(sibling,'c')])
 expect(out.some(event=>event.key==='c')).toBe(false)
 const later=broker.store.createDispatch({workerId:mine.workerId,task:'second task',status:'running',createdAt:Date.now()+1000,assignment:'the real assignment'})
 out=reviewContext(broker,binding,acpConfig({scope:'fleet'}),[toolEvent(mine,'a'),{...toolEvent(mine,'d'),dispatchId:later.id}])
 expect(out.some(event=>event.key==='a')).toBe(false)
 expect(out.some(event=>event.key==='d')).toBe(true)
 const context=out.find(event=>event.kind==='assignment'&&event.dispatchId===later.id)
 expect(context?.text).toContain('the real assignment')
 const active=await spawnWorker(broker,binding,dir,'active task')
 broker.store.updateWorker(active.workerId,{status:'running'})
 const fleet=reviewContext(broker,binding,acpConfig({scope:'fleet'}),[])
 const activeContext=fleet.find(event=>event.kind==='assignment'&&event.workerId===active.workerId)
 expect(activeContext?.text).toContain('active task')
 const session=reviewContext(broker,binding,acpConfig({scope:'session'}),[])
 expect(session.some(event=>event.workerId===active.workerId)).toBe(false)
 expect(reviewContext(broker,{...binding,generation:binding.generation+1},acpConfig({scope:'fleet'}),[toolEvent(mine,'a')])).toEqual([])
 expect(reviewContext(broker,{...binding,connection:'stale-connection'},acpConfig({scope:'fleet'}),[toolEvent(mine,'a')])).toEqual([])
})

test('reviewContext includes worker names, report paths and modified files even mid-task without duplicating outcomes',async()=>{
 const {broker,dir}=await setup()
 const binding=attach(broker,'pane','win','sess',dir)
 const {workerId,dispatchId}=await spawnWorker(broker,binding,dir,'initial task')
 const worker=broker.store.worker(workerId)!
 broker.store.updateWorker(workerId,{status:'done',summary:'Parser updated',reportPath:'reports/parser.md',filesModified:['src/parser.ts','src/lexer.ts']})
 broker.store.finishDispatch(dispatchId,'done')
 const out=reviewContext(broker,binding,acpConfig({scope:'worker',workerId}),[{kind:'tool',tool:'edit',key:'k1',workerId,dispatchId}])
 const assignment=out.find(event=>event.kind==='assignment')
 expect(assignment?.text).toBe(`${worker.name}: initial task`)
 const completion=out.find(event=>event.kind==='completion')
 expect(completion?.path).toBe('reports/parser.md')
 expect(completion?.text).toContain('Parser updated')
 expect(completion?.text).toContain('modified: src/parser.ts, src/lexer.ts')
 const withOutcome=reviewContext(broker,binding,acpConfig({scope:'worker',workerId}),[
  {kind:'tool',tool:'edit',key:'k1',workerId,dispatchId},
  {kind:'completion',workerId,dispatchId,text:'Parser updated',status:'done'},
 ])
 expect(withOutcome.filter(event=>event.kind==='completion'&&event.workerId===workerId)).toHaveLength(1)
 const mid=await spawnWorker(broker,binding,dir,'mid task')
 const midWorker=broker.store.worker(mid.workerId)!
 const midOut=reviewContext(broker,binding,acpConfig({scope:'worker',workerId:mid.workerId}),[])
 const midAssignment=midOut.find(event=>event.kind==='assignment')
 expect(midAssignment?.text).toBe(`${midWorker.name}: mid task`)
 expect(midAssignment?.status).toBe(midWorker.status)
 expect(midOut.some(event=>event.kind==='completion')).toBe(false)
})

test('transcriptReader pages coordinator reads with read_worker byte conventions, full tool summaries, private thread exclusion and async revalidation',async()=>{
 const {broker,dir}=await setup()
 const binding=attach(broker,'pane','win','sess',dir)
 const turns:HandoffTurn[]=[]
 for(let index=0;index<40;index++)turns.push({role:index%2?'assistant':'user',text:`turn ${index} ${'x'.repeat(180)}`})
 turns.push({role:'assistant',text:'[Overseer] private reviewer thread'})
 stubTurns(broker,()=>turns)
 const read=transcriptReader(broker,binding,acpConfig({scope:'session'}))
 const expected=turns.filter(turn=>!turn.text.trimStart().startsWith('[Overseer]')).map(turn=>'['+turn.role+'] '+turn.text.trim()).join('\n')
 const transcript=await readAll(read,{target:'coordinator'})
 expect(transcript.pages).toBeGreaterThan(1)
 expect(transcript.text).toBe(expected)
 expect(transcript.text).not.toContain('[Overseer]')
 const first=await read({target:'coordinator'}) as TextPage
 expect(first.next_offset).toBe(first.text.length)
 expect(first.total_chars).toBe(expected.length)
 expect(first.text.length).toBeLessThanOrEqual(5500)
 const longTarget=`target ${'z'.repeat(300)}`
 const longOutput=`summary output ${'o'.repeat(3000)}`
 stubTurns(broker,()=>[{role:'assistant',text:'ran',tools:Array.from({length:100},(_,index)=>({label:`Tool ${index} ${'y'.repeat(120)}`,state:'ok' as const,target:index===0?longTarget:`target ${index} ${'z'.repeat(120)}`,output:index===0?longOutput:`out ${index} ${'o'.repeat(200)}`}))}])
 const tools=await readAll(read,{target:'coordinator',view:'tools'})
 expect(tools.pages).toBeGreaterThan(1)
 expect(tools.text).toContain(longTarget)
 expect(tools.text).toContain(longOutput)
 expect(tools.text).toContain(`Tool 0 ${'y'.repeat(120)}`)
 expect(tools.text.split('[assistant] ').length-1).toBe(100)
 const workerScope=transcriptReader(broker,binding,acpConfig({scope:'worker',workerId:'w_missing'}))
 await expect(workerScope({target:'coordinator'})).rejects.toThrow(/outside the overseer scope/)
 await expect(read({target:'coordinator',offset:-1})).rejects.toThrow(/invalid transcript offset/)
 await expect(read({target:'coordinator',view:'nope' as 'transcript'})).rejects.toThrow(/invalid transcript view/)
 await expect(read({target:'coordinator',dispatchId:'d_x'})).rejects.toThrow(/dispatch filter requires a worker target/)
 stubTurns(broker,()=>{attach(broker,'pane','win','sess-new',dir);return turns})
 await expect(read({target:'coordinator'})).rejects.toThrow(/stale overseer generation/)
})

test('transcriptReader serves only agent-visible messages and complete tool rows across dispatches without loss, with scope enforcement and no wake consumption',async()=>{
 const {broker,dir}=await setup()
 const binding=attach(broker,'pane','win','sess',dir)
 const other=attach(broker,'other-pane','other-win','other-sess',dir)
 const mine=await spawnWorker(broker,binding,dir,'first task')
 const theirs=await spawnWorker(broker,other,dir,'their task')
 const second=broker.store.createDispatch({workerId:mine.workerId,task:'second task',status:'done',createdAt:Date.now()+1000})
 for(let index=0;index<60;index++)broker.store.transcript({workerId:mine.workerId,dispatchId:mine.dispatchId,kind:index%2?'message':'thought',text:index%2?`entry ${index} ${'w'.repeat(180)}`:`internal reasoning ${index} ${'r'.repeat(180)}`,createdAt:index+1})
 broker.store.transcript({workerId:mine.workerId,dispatchId:second.id,kind:'message',text:'second dispatch entry',createdAt:100})
 broker.store.transcript({workerId:mine.workerId,dispatchId:mine.dispatchId,kind:'system',text:'[Overseer] correction',createdAt:101})
 broker.tool(mine.workerId,{dispatchId:mine.dispatchId,toolCallId:'t1',label:'Read',state:'ok',t0:1,t1:2,target:'src/a.ts',exitCode:0})
 broker.tool(mine.workerId,{dispatchId:second.id,toolCallId:'t2',label:'Run',state:'err',t0:3,t1:4,target:'bun test',exitCode:1,output:'boom'})
 const longCommand=`bun test ${'--flag '.repeat(40)}src/a.test.ts`
 const longOutput=`FAIL ${'o'.repeat(3000)}`
 broker.tool(mine.workerId,{dispatchId:mine.dispatchId,toolCallId:'long-1',label:'Run long command',state:'err',t0:5,t1:6,target:longCommand,exitCode:1,output:longOutput})
 for(let index=0;index<60;index++)broker.tool(mine.workerId,{dispatchId:mine.dispatchId,toolCallId:`bulk-${index}`,label:`Bulk ${index} ${'y'.repeat(120)}`,state:'ok',t0:10+index,t1:11+index,target:`src/file${index}.ts ${'z'.repeat(120)}`,exitCode:0})
 broker.store.wake({windowKey:binding.windowKey,pane:binding.pane,kind:'completion',text:'worker done',workerId:mine.workerId})
 const read=transcriptReader(broker,binding,acpConfig({scope:'fleet'}))
 const expectedLines:string[]=[]
 for(let index=1;index<60;index+=2)expectedLines.push(`[message ${mine.dispatchId}] entry ${index} ${'w'.repeat(180)}`)
 expectedLines.push(`[message ${second.id}] second dispatch entry`)
 const expected=expectedLines.join('\n')
 const transcript=await readAll(read,{target:mine.workerId})
 expect(transcript.pages).toBeGreaterThan(1)
 expect(transcript.text).toBe(expected)
 expect(transcript.text).not.toContain('internal reasoning')
 expect(transcript.text).not.toContain('[Overseer]')
 const first=await read({target:mine.workerId}) as TextPage
 expect(first.name).toBe(broker.store.worker(mine.workerId)!.name)
 expect(first.total_chars).toBe(expected.length)
 const filtered=await read({target:mine.workerId,dispatchId:second.id}) as TextPage
 expect(filtered.text).toBe(`[message ${second.id}] second dispatch entry`)
 expect(filtered.has_more).toBe(false)
 const tools=await readAll(read,{target:mine.workerId,view:'tools'})
 expect(tools.pages).toBeGreaterThan(1)
 expect(tools.text).toContain(longCommand)
 expect(tools.text).toContain(longOutput)
 expect(tools.text).toContain('call=t2')
 expect(tools.text).toContain('state=err')
 expect(tools.text).toContain('exitCode=1')
 expect(tools.text).toContain(`Bulk 0 ${'y'.repeat(120)}`)
 expect(tools.text.indexOf('call=bulk-59')).toBeLessThan(tools.text.indexOf('call=long-1'))
 expect(tools.text.indexOf('call=long-1')).toBeLessThan(tools.text.indexOf('call=t1'))
 const filteredTools=await read({target:mine.workerId,view:'tools',dispatchId:second.id}) as TextPage
 expect(filteredTools.text).toContain('call=t2')
 expect(filteredTools.text).not.toContain('call=bulk-0')
 expect(filteredTools.has_more).toBe(false)
 const previousTools=await readAll(read,{target:mine.workerId,view:'tools',dispatchId:mine.dispatchId})
 expect(previousTools.pages).toBeGreaterThan(1)
 expect(previousTools.text).toContain(longCommand)
 expect(previousTools.text).toContain(longOutput)
 expect(previousTools.text.indexOf('call=bulk-59')).toBeLessThan(previousTools.text.indexOf('call=long-1'))
 expect(broker.store.pendingWakesForWorker(mine.workerId).map(wake=>wake.status)).toEqual(['pending'])
 await expect(read({target:theirs.workerId})).rejects.toThrow(/does not belong to this coordinator/)
 await expect(read({target:'w_missing'})).rejects.toThrow(/does not belong to this coordinator/)
 await expect(read({target:mine.workerId,dispatchId:theirs.dispatchId})).rejects.toThrow(/does not belong to this worker/)
 const workerScope=transcriptReader(broker,binding,acpConfig({scope:'worker',workerId:theirs.workerId}))
 await expect(workerScope({target:mine.workerId})).rejects.toThrow(/outside the overseer scope/)
 const sessionScope=transcriptReader(broker,binding,acpConfig({scope:'session'}))
 await expect(sessionScope({target:mine.workerId})).rejects.toThrow(/outside the overseer scope/)
})

test('reviewContext delta skips context reinjection and never relabels stale outcomes onto active followups',async()=>{
 const {broker,dir}=await setup()
 const binding=attach(broker,'pane','win','sess',dir)
 const first=await spawnWorker(broker,binding,dir,'first task')
 broker.store.finishDispatch(first.dispatchId,'done')
 broker.store.updateWorker(first.workerId,{status:'done',summary:'First done',reportPath:'reports/first.md',filesModified:['src/first.ts']})
 const actual:Evidence={kind:'completion',workerId:first.workerId,dispatchId:first.dispatchId}
 const cold=reviewContext(broker,binding,acpConfig({scope:'worker',workerId:first.workerId}),[actual])
 const completions=cold.filter(event=>event.kind==='completion'&&event.workerId===first.workerId)
 expect(completions).toHaveLength(1)
 expect(completions[0].path).toBe('reports/first.md')
 expect(completions[0].text).toContain('First done')
 expect(completions[0].text).toContain('modified: src/first.ts')
 const followup=broker.store.createDispatch({workerId:first.workerId,task:'followup task',status:'running',createdAt:Date.now()+1000})
 broker.store.updateWorker(first.workerId,{status:'running'})
 const warm=reviewContext(broker,binding,acpConfig({scope:'worker',workerId:first.workerId}),[])
 expect(warm.some(event=>event.kind==='completion')).toBe(false)
 const assignment=warm.find(event=>event.kind==='assignment'&&event.dispatchId===followup.id)
 expect(assignment?.text).toContain('followup task')
 const delta=reviewContext(broker,binding,acpConfig({scope:'fleet'}),[],true)
 expect(delta.some(event=>event.kind==='assignment')).toBe(false)
 expect(delta.some(event=>event.kind==='completion')).toBe(false)
 const coldFleet=reviewContext(broker,binding,acpConfig({scope:'fleet'}),[])
 expect(coldFleet.some(event=>event.kind==='assignment'&&event.workerId===first.workerId)).toBe(true)
 broker.tool(first.workerId,{dispatchId:followup.id,toolCallId:'d1',label:'Run',state:'err',t0:1,t1:2,target:'bun test',exitCode:1,output:'boom'})
 const deltaEvents=reviewContext(broker,binding,acpConfig({scope:'fleet'}),[{kind:'tool',tool:'bash',key:'d1',workerId:first.workerId,dispatchId:followup.id}],true)
 const enrichedTool=deltaEvents.find(event=>event.key==='d1')!
 expect(enrichedTool.status).toBe('failed')
 expect(enrichedTool.exitCode).toBe(1)
 expect(enrichedTool.output).toBe('boom')
 expect(deltaEvents.some(event=>event.kind==='assignment'||event.kind==='completion')).toBe(false)
})
