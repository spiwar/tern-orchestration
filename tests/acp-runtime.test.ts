import {afterEach,test,expect,spyOn} from 'bun:test'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os';import {join} from 'node:path'
import {Broker} from '../src/broker'
import {AcpWorkerRuntime,mapMode} from '../src/acp-runtime'
import {callTool} from '../src/mcp-server'
import {settledWorker} from './helpers/settled-worker'

const mock=join(process.cwd(),'tests','helpers','mock-worker-acp.ts')
function factory(){return (w:any,h:any,o:any)=>new AcpWorkerRuntime(w,h,{...o,command:[process.execPath,mock]}) as any}
let dir:string|undefined,broker:Broker|undefined
const priorBehavior=process.env.MOCK_WORKER_BEHAVIOR
afterEach(async()=>{
 try{await broker?.stop()}finally{
  if(dir)rmSync(dir,{recursive:true,force:true})
  broker=undefined;dir=undefined
  if(priorBehavior===undefined)delete process.env.MOCK_WORKER_BEHAVIOR
  else process.env.MOCK_WORKER_BEHAVIOR=priorBehavior
 }
})
async function setup(behavior='report'){
 process.env.MOCK_WORKER_BEHAVIOR=behavior
 dir=mkdtempSync(join(tmpdir(),'orch-rt-'))
 broker=new Broker({dataDir:dir,quietGraceMs:20,runtimeFactory:factory()})
 return broker.start()
}
async function waitFor<T>(read:()=>T|undefined){
 const deadline=Date.now()+2000
 do{
  const value=read()
  if(value!==undefined&&value!==null)return value
  await Bun.sleep(10)
 }while(Date.now()<deadline)
 throw new Error('Timed out waiting for mock ACP')
}
test('codex runtime delegates to mock ACP, records tools/usage/report/wake',async()=>{
 const b=await setup('report')
 const r=await b.delegate({task:'do it',pane:'p',window_key:'p',model:'gpt-5.4',effort:'xhigh',mode:'full-access'})
 const w=await settledWorker(b,r.dispatch_id)
 expect(w.status).toBe('done');expect(w.summary).toContain('Finished prompt');expect(w.filesModified).toContain('src/a.ts');expect(w.toolCount).toBe(1);expect(w.tokens).toBe(3200);expect(w.contextPct).toBe(2);expect(w.executedModel).toBe('mock-model');expect(w.executedEffort).toBe('high')
 expect(w.currentDoing).toBe('Grep rg normal src/a.ts')
 const tool=b.store.tools(w.id)[0]
 expect(tool).toMatchObject({label:'Grep',target:'rg normal src/a.ts',state:'ok',files:['src/a.ts']})
 expect(tool.output).toStartWith('match\n');expect(tool.output).toHaveLength(2000)
 expect(b.store.pendingWakes('p')).toHaveLength(1)
},10000)
test('Codex workers keep inherited configuration when setting context and reasoning effort',async()=>{
 const b=await setup()
 const previous={CODEX_CONFIG:process.env.CODEX_CONFIG,MOCK_WORKER_RECEIPT:process.env.MOCK_WORKER_RECEIPT}
 const receipt=join(dir!,'worker.jsonl')
 try{
  process.env.MOCK_WORKER_RECEIPT=receipt
  process.env.CODEX_CONFIG=JSON.stringify({service_tier:'priority',model_reasoning_effort:'low'})
  for(const effort of [undefined,'high']){
   const r=await b.delegate({agent:'codex',task:'check settings',pane:'p',effort})
   expect((await settledWorker(b,r.dispatch_id)).status).toBe('done')
  }
  const sessions=readFileSync(receipt,'utf8').trim().split('\n').map(line=>JSON.parse(line)).filter(call=>call.method==='session/new')
  expect(sessions.map(call=>JSON.parse(call.codexConfig))).toEqual(['low','high'].map(model_reasoning_effort=>({
   model_context_window:1_000_000,service_tier:'priority',model_reasoning_effort,
  })))
 }finally{
  for(const [key,value] of Object.entries(previous)){
   if(value===undefined)delete process.env[key]
   else process.env[key]=value
  }
 }
})

test('mode mapping and follow-up reuses live runtime/session',async()=>{
 expect(mapMode('full-access')).toBe('agent-full-access');expect(mapMode('auto')).toBe('agent');expect(mapMode('read-only')).toBe('read-only')
 expect(mapMode('agent')).toBe('workspace-write')
 expect(mapMode('agent-full-access','claude')).toBe('bypassPermissions')
 expect(mapMode('read-only','agy')).toBe('plan')
 const b=await setup('report')
 const r=await b.delegate({task:'first',pane:'p'})
 await settledWorker(b,r.dispatch_id)
 const rt=b.runtimes.get(r.worker_id)!;expect(rt.sessionId).toBe('sess-1')
 const f=await b.sendToWorker(r.worker_id,'second')
 expect(f.reused_session).toBe(true)
 const follow=await waitFor(()=>b.store.dispatchesFor(r.worker_id).find(d=>d.followUpOf===r.dispatch_id))
 await settledWorker(b,follow.id)
 expect(b.runtimes.get(r.worker_id)).toBe(rt)
 expect(b.store.dispatchesFor(r.worker_id)).toHaveLength(2)
},10000)

test('read-only runtime approves titleless report_done permission and sends only the completion wake',async()=>{
 const b=await setup('report-permission')
 const r=await b.delegate({task:'Report completion',pane:'p',window_key:'win',mode:'read-only'})
 expect(await settledWorker(b,r.dispatch_id)).toMatchObject({status:'done',summary:'Finished prompt 1.'})
 expect(b.store.db.query('SELECT * FROM questions').all()).toHaveLength(0)
 expect(b.store.pendingWakes('win')).toMatchObject([{kind:'wake_coordinator',text:expect.stringContaining('Finished prompt 1.')}])
})

test('read-only runtime recovers the title of a workspace permission for the coordinator',async()=>{
 const b=await setup('write-permission')
 const r=await b.delegate({task:'Check a file write',pane:'p',window_key:'win',mode:'read-only'})
 const questions=b.store.db.query<{id:string;question:string},[]>("SELECT id, question FROM questions WHERE status = 'pending'")
 const question=await waitFor(()=>questions.get()??undefined)
 expect(question.question).toBe('Permission requested: Write foo.txt')
 expect(b.store.pendingWakes('win')[0]?.text).toContain(question.question)
 b.replyToWorker(question.id,'deny')
 expect(await waitFor(()=>b.store.worker(r.worker_id)?.output)).toContain('Permission cancelled.')
})

test.each([['hold','stopped',0],['report-hold','done',1]] as const)('closing an ACP worker with behavior %s preserves the %s outcome',async(behavior,status,wakes)=>{
 const b=await setup(behavior)
 const error=spyOn(b,'error')
 const {worker_id,dispatch_id}=await b.delegate({task:'Keep the ACP prompt open',pane:'p',window_key:'win'})
 await waitFor(()=>{
  const w=b.store.worker(worker_id)
  return w?.toolCount&&(status==='stopped'||w.status==='done')?w:undefined
 })
 expect(await callTool('stop_worker',{worker_id,close:true},{TERN_ORCH_BROKER:join(b.opts.dataDir,'broker.json')})).toEqual({ok:true})
 expect(await waitFor(()=>error.mock.calls[0]?.[2])).toContain('acp process exited')
 expect(b.store.worker(worker_id)?.status).toBe(status)
 expect(b.store.worker(worker_id)?.error).toBeUndefined()
 expect(b.store.dispatch(dispatch_id)?.status).toBe(status)
 expect(b.runtimes.has(worker_id)).toBe(false)
 expect(b.store.pendingWakes('win')).toHaveLength(wakes)
 expect(b.store.pendingWakes('win').some(wake=>wake.text.includes('acp process exited'))).toBe(false)
})
