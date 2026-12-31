import {afterEach,expect,test} from 'bun:test'
import {once} from 'node:events'
import {join} from 'node:path'
import {AcpWorkerRuntime} from '../src/acp-runtime'
import type {AgentCatalogEntry,DispatchRecord,ToolUpdate,WorkerRecord} from '../src/types'

let runtime:AcpWorkerRuntime
afterEach(async()=>{await runtime?.stop()})
function setup(agent='omp',scenario='warm'){
 const events:string[]=[],tools:Omit<ToolUpdate,'workerId'>[]=[]
 const worker={id:'worker',agent,cwd:process.cwd(),mode:'full-access'} as WorkerRecord
 const rt=runtime=new AcpWorkerRuntime(worker,{
  jobsChanged:()=>events.push(`background:${rt.hasBackgroundWork}`),
  tool:(_,event)=>{events.push('tool');tools.push(event)},
  output:(_,id,kind,text)=>events.push(`${id}:${kind}:${text}`),usage:()=>events.push('usage'),
  sessionReady:(_,patch)=>events.push(patch.currentMode?`mode:${patch.currentMode}`:'session'),catalog:()=>events.push('catalog'),error:(_,d,error)=>events.push(`${d.id}:error:${error}`),
  promptDone:(_,d,text)=>events.push(`${d.id}:done:${text}`),
  permission:async()=>{events.push('permission');return {}},askCoordinator:async()=>{events.push('ask');return 'accept'},
  overseerEvent:()=>{events.push('overseer')},
 },{command:[process.execPath,join(import.meta.dir,'helpers','peer-acp.ts'),scenario],brokerJsonPath:'',cliPath:'',bunExe:process.execPath,
  catalog:{capabilities:{loadSession:true}} as AgentCatalogEntry})
 const start=(id:string)=>rt.start({id} as DispatchRecord,id)
 const peer=(text:string,controller=new AbortController())=>rt.peerTurn(text,controller.signal)
 return {rt,start,peer,events,tools}
}
async function waitForEvent(rt:AcpWorkerRuntime,events:string[],event:string){
 while(!events.includes(event))await once(rt.client!,'notification')
}

test('peer answer uses only the final segment and leaves assignment hooks and output intact',async()=>{
 const {rt,start,peer,events}=setup()
 await expect(peer('cold')).rejects.toThrow('warm idle')
 await start('first')
 events.length=0
 const controller=new AbortController()
 expect(await peer('mixed',controller)).toBe('Final answer')
 expect(await peer('no answer')).toBe('')
 expect(events).toEqual([])
 expect(rt.output).toBe('first')
 expect(rt.currentDispatch).toBe('first')
 const followup=start('hold')
 controller.abort()
 await rt.client!.request('test/finish')
 await followup
 expect(events).toEqual(['hold:message:pending','usage','hold:done:pending'])
 expect(await rt.client!.request('test/log')).toMatchObject({cancels:0,prompts:['first','mixed','no answer','hold']})
})

test('full access and MCP auto-approval do not grant side-turn requests',async()=>{
 const {rt,start,peer,events}=setup()
 await start('first')
 events.length=0
 expect(await peer('requests')).toBe('Done')
 expect(events).toEqual([])
 expect((await rt.client!.request('test/log')).denied).toEqual({
  'session/request_permission':{outcome:{outcome:'cancelled'}},'elicitation/create':{action:'cancel'},
  'terminal/create':-32601,'fs/write_text_file':-32601,report_done:-32601,
 })
})

test.each(['hold','reject cancel'])('abort drains cancelled peer output before releasing the session for real work (%s)',async prompt=>{
 const {rt,start,peer,events}=setup()
 await start('first')
 events.length=0
 const client=rt.client!
 const controller=new AbortController(),pending=peer(prompt,controller)
 await expect(peer('overlap')).rejects.toThrow('warm idle')
 expect(await rt.peerSteer('injected')).toBe(false)
 controller.abort(new Error('withdrawn'))
 // Bun's rejects matcher can block the child's cancellation response.
 const [result]=await Promise.allSettled([pending])
 expect(result).toEqual({status:'rejected',reason:controller.signal.reason})
 await start('next')
 expect(rt.client).toBe(client)
 expect(events).toEqual(['next:message:next','usage','next:done:next'])
 expect(await client.request('test/log')).toMatchObject({cancels:1,prompts:['first',prompt,'next']})
})

test('Claude warm reply ignores nested tool output and reuses the assignment session',async()=>{
 const {rt,start,peer,events}=setup('claude')
 await start('first')
 expect(rt.supportsPeerRestore).toBe(true)
 events.length=0
 expect(await peer('claude')).toBe('Root answer')
 expect(events).toEqual([])
 expect(await rt.client!.request('test/log')).toMatchObject({openings:['session/new'],prompts:['first','claude']})
})

test('peer transport loss marks the warm runtime disconnected',async()=>{
 const {rt,start,peer}=setup()
 await start('first')
 expect(rt.peerDisconnected).toBe(false)
 const [result]=await Promise.allSettled([peer('disconnect')])
 expect(result.status).toBe('rejected')
 expect(rt.peerDisconnected).toBe(true)
})

test('background notifications expose settled tasks and child-only transitions once',async()=>{
 const {rt,start,peer,events}=setup()
 await start('first')
 events.length=0
 const update=(sessionId:string,update:object)=>rt.client!.request('test/update',{sessionId,update})
 await update('warm',{sessionUpdate:'async_task_spawned',asyncTaskId:'task'})
 await update('warm',{sessionUpdate:'async_task_completed',asyncTaskId:'task'})
 await update('warm',{sessionUpdate:'subagent_spawned',subagentSessionId:'child'})
 await expect(peer('busy')).rejects.toThrow('warm idle')
 await update('child',{sessionUpdate:'state_update',state:'idle'})
 expect(events).toEqual(['background:true','background:false','background:true','background:false'])
 expect(await peer('ready')).toBe('ready')
})

test('warm replies publish root modes and track child and async work independently',async()=>{
 const {rt,start,peer,events}=setup()
 await start('first')
 events.length=0
 expect(await peer('session changes')).toBe('Root answer')
 expect(events).toEqual(['catalog','mode:plan','mode:ask','background:true','background:false','background:true','background:true'])
 expect(rt.output).toBe('first')
 expect(rt.jobs).toMatchObject([{id:'task',status:'running'}])
 await rt.client!.request('test/update',{sessionId:'warm',update:{sessionUpdate:'async_task_completed',asyncTaskId:'task'}})
 await expect(peer('busy')).rejects.toThrow('warm idle')
 await rt.client!.request('test/update',{sessionId:'child',update:{sessionUpdate:'state_update',state:'idle'}})
 expect(await peer('ready')).toBe('ready')
})

test('isolated replies do not publish session changes or retain peer jobs',async()=>{
 const {rt,events}=setup()
 rt.worker.acpSessionId='saved'
 expect(await rt.restorePeerTurn('session changes',new AbortController().signal)).toBe('Root answer')
 expect(rt.jobs).toEqual([])
 expect(rt.hasBackgroundWork).toBe(false)
 expect(events).toEqual([])
})

test('cold reply rejects live restored child work without replaying historical activity or firing hooks',async()=>{
 const {rt,events,peer}=setup('omp','restored child')
 rt.worker.acpSessionId='saved'
 const [result]=await Promise.allSettled([rt.restorePeerTurn('busy',new AbortController().signal)])
 expect(result.status).toBe('rejected')
 expect(rt.hasBackgroundWork).toBe(true)
 expect(await rt.client!.request('test/log')).toMatchObject({prompts:[]})
 await rt.client!.request('test/update',{sessionId:'child',update:{sessionUpdate:'state_update',state:'idle'}})
 expect(await peer('ready')).toBe('ready')
 expect(events).toEqual([])
})

test('cold reply needs a saved session before spawning',async()=>{
 const {rt}=setup()
 await expect(rt.restorePeerTurn('answer',new AbortController().signal)).rejects.toThrow('saved session')
 expect(rt.client).toBeUndefined()
})

test('cold reply loads only the saved session with worker settings and no assignment hooks or MCP',async()=>{
 const {rt,events}=setup('claude')
 Object.assign(rt.worker,{acpSessionId:'saved',model:'original'})
 expect(rt.supportsPeerRestore).toBe(false)
 expect(await rt.restorePeerTurn('answer',new AbortController().signal)).toBe('answer')
 expect(rt.supportsPeerRestore).toBe(true)
 expect(events).toEqual([])
 expect(rt.output).toBe('')
 expect(await rt.client!.request('test/log')).toMatchObject({
  openings:['session/load'],load:{sessionId:'saved',cwd:process.cwd(),mcpServers:[]},prompts:['answer'],
  model:'original',mode:'bypassPermissions',denied:{opening:{outcome:{outcome:'cancelled'}}},
 })
})

test.each(['missing','invalid','failed','mismatch'])('cold %s never falls back to session/new or prompts',async scenario=>{
 const {rt,events}=setup('omp',scenario)
 rt.worker.acpSessionId='saved'
 const [result]=await Promise.allSettled([rt.restorePeerTurn('answer',new AbortController().signal)])
 expect(result.status).toBe('rejected')
 const capable=scenario==='failed'||scenario==='mismatch'
 expect(rt.supportsPeerRestore).toBe(capable)
 expect(await rt.client!.request('test/log')).toMatchObject({openings:capable?['session/load']:[],prompts:[]})
 expect(events).toEqual([])
})

test('aborting a blocked session/load stops the isolated client',async()=>{
 const {rt,events}=setup('omp','hold')
 rt.worker.acpSessionId='saved'
 const controller=new AbortController()
 const pending=rt.restorePeerTurn('answer',controller.signal)
 const client=rt.client!
 await once(client,'notification')
 controller.abort(new Error('withdrawn'))
 const [result]=await Promise.allSettled([pending])
 expect(result).toEqual({status:'rejected',reason:controller.signal.reason})
 expect(client.closed).toBe(true)
 expect(client.proc.running).toBe(false)
 expect(events).toEqual([])
})

test.each(['omp','agy'])('%s active mail never creates another session prompt',async agent=>{
 const {rt,start,peer,tools}=setup(agent)
 await start('mail')
 expect(tools[0]).toMatchObject({label:'message_worker',target:'solver'})
 const task=start('hold')
 await expect(peer('overlap')).rejects.toThrow('warm idle')
 expect(await rt.peerSteer('injected')).toBe(agent==='omp')
 expect(await rt.peerSteer('queued')).toBe(agent==='omp')
 expect(await rt.peerSteer('promptRequired')).toBe(false)
 expect(await rt.peerSteer('startedNewTurn')).toBe(agent==='omp')
 await rt.client!.request('test/finish')
 await task
 expect((await rt.client!.request('test/log')).prompts).toEqual(['mail','hold'])
})

test('vibe peer steer cancels the held prompt and resumes with peer text before the assignment finishes',async()=>{
 const {rt,start,events}=setup('vibe','vibe')
 await start('first')
 events.length=0
 const task=start('steer')
 await waitForEvent(rt,events,'steer:message:held')
 expect(rt.schedulePeerSteer(()=>'peer note')).toBe(true)
 await task
 const log=await rt.client!.request('test/log')
 const resumed=events.findIndex(e=>e.startsWith('steer:message:peer note')),done=events.findIndex(e=>e.startsWith('steer:done:'))
 expect(log.cancels).toBe(1)
 expect(log.openings).toEqual(['session/new'])
 expect(log.prompts.length).toBe(3)
 expect(log.prompts.slice(0,2)).toEqual(['first','steer'])
 expect(log.prompts[2].startsWith('peer note')).toBe(true)
 expect(resumed).toBeGreaterThanOrEqual(0)
 expect(done).toBeGreaterThan(resumed)
 expect(events.filter(e=>e.startsWith('steer:done:'))).toHaveLength(1)
})

test('vibe peer steer waits for parallel tools before cancelling the held prompt',async()=>{
 const {rt,start,events}=setup('vibe','vibe')
 await start('first')
 events.length=0
 const task=start('steer tools')
 await waitForEvent(rt,events,'steer tools:message:held')
 expect(rt.schedulePeerSteer(()=>'peer note')).toBe(true)
 const complete=(toolCallId:string)=>rt.client!.request('test/update',{sessionId:'warm',update:{sessionUpdate:'tool_call_update',toolCallId,status:'completed'}})
 await complete('alpha')
 expect((await rt.client!.request('test/log')).cancels).toBe(0)
 await complete('beta')
 await task
 const log=await rt.client!.request('test/log')
 expect(log.cancels).toBe(1)
 expect(log.prompts.length).toBe(3)
 expect(log.prompts.slice(0,2)).toEqual(['first','steer tools'])
 expect(log.prompts[2].startsWith('peer note')).toBe(true)
 expect(events.filter(e=>e.startsWith('steer tools:done:'))).toHaveLength(1)
})

test('vibe peer steer withdrawn with undefined never cancels the held prompt',async()=>{
 const {rt,start,events}=setup('vibe','vibe')
 await start('first')
 events.length=0
 const task=start('steer tools')
 await waitForEvent(rt,events,'steer tools:message:held')
 rt.schedulePeerSteer(()=>undefined)
 const complete=(toolCallId:string)=>rt.client!.request('test/update',{sessionId:'warm',update:{sessionUpdate:'tool_call_update',toolCallId,status:'completed'}})
 await complete('alpha')
 await complete('beta')
 await rt.client!.request('test/finish')
 await task
 expect(events.filter(e=>e.startsWith('steer tools:done:'))).toHaveLength(1)
 expect(await rt.client!.request('test/log')).toMatchObject({cancels:0,prompts:['first','steer tools']})
})

test('vibe peer steer loses to an explicit user stop',async()=>{
 const {rt,start,events}=setup('vibe','vibe')
 await start('first')
 events.length=0
 const task=start('steer tools')
 await waitForEvent(rt,events,'steer tools:message:held')
 expect(rt.schedulePeerSteer(()=>'peer note')).toBe(true)
 await rt.cancel()
 await task
 expect(await rt.client!.request('test/log')).toMatchObject({cancels:1,prompts:['first','steer tools']})
})

test('vibe claimed peer steer continues when the cancelled prompt rejects with -32800',async()=>{
 const {rt,start,events}=setup('vibe','vibe')
 await start('first')
 events.length=0
 const task=start('reject cancel')
 await waitForEvent(rt,events,'reject cancel:message:pending')
 expect(rt.schedulePeerSteer(()=>'peer note')).toBe(true)
 await task
 const log=await rt.client!.request('test/log')
 expect(log.cancels).toBe(1)
 expect(log.prompts.length).toBe(3)
 expect(log.prompts.slice(0,2)).toEqual(['first','reject cancel'])
 expect(log.prompts[2].startsWith('peer note')).toBe(true)
 expect(events.filter(e=>e.startsWith('reject cancel:done:'))).toHaveLength(1)
 expect(events.filter(e=>e.startsWith('reject cancel:error:'))).toHaveLength(0)
})

test('vibe claimed peer steer propagates an unrelated cancel failure without resuming',async()=>{
 const {rt,start,events}=setup('vibe','vibe')
 await start('first')
 events.length=0
 const task=start('fail cancel')
 await waitForEvent(rt,events,'fail cancel:message:held')
 expect(rt.schedulePeerSteer(()=>'peer note')).toBe(true)
 await task
 const log=await rt.client!.request('test/log')
 expect(log.cancels).toBe(1)
 expect(log.prompts).toEqual(['first','fail cancel'])
 expect(events.filter(e=>e.startsWith('fail cancel:error:'))).toHaveLength(1)
 expect(events.filter(e=>e.startsWith('fail cancel:done:'))).toHaveLength(0)
})
