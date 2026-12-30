import {afterEach,beforeEach,expect,test} from 'bun:test'
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {Broker} from '../src/broker'
import {settledWorker} from './helpers/settled-worker'

const brokers:Broker[]=[]
const previous=new Map<string,string|undefined>()
beforeEach(()=>{
 for(const key of ['TERN_ORCH_WORKER_MODE','TERN_ORCH_AUTO_APPROVE_MCP','TERN_ORCH_VISUALS','TERN_EMOJI_GUIDANCE']){
  previous.set(key,process.env[key])
  delete process.env[key]
 }
})
afterEach(async()=>{
 for(const [key,value] of previous){
  if(value===undefined)delete process.env[key]
  else process.env[key]=value
 }
 await Promise.all(brokers.splice(0).map(async broker=>{
  try{await broker.stop()}finally{rmSync(broker.opts.dataDir,{recursive:true,force:true})}
 }))
})

async function machine(){
 const dataDir=mkdtempSync(join(tmpdir(),'orch-worker-prefs-'))
 const receipt=join(dataDir,'acp.jsonl'),kv=join(dataDir,'kv.json')
 const broker=new Broker({dataDir,settingsPath:join(dataDir,'settings.json'),agentOverrides:[{
  id:'fixture',name:'Fixture',source:'custom',ready:true,command:process.execPath,args:[resolve('tests/helpers/mock-worker-acp.ts')],
  env:{MOCK_WORKER_BEHAVIOR:'report-permission',MOCK_WORKER_RECEIPT:receipt,MOCK_WORKER_ASK_MODE:'1'},
 }]})
 brokers.push(broker)
 await broker.start()
 function save(preferences:unknown){writeFileSync(kv,JSON.stringify({preferences}))}
 async function delegate(){
  let asked=false
  broker.winSubs.set('fixture',new Set([event=>{
   if(event.type!=='wake_coordinator'||!event.wake.questionId)return
   asked=true
   broker.replyToWorker(event.wake.questionId,'approve')
  }]))
  const {dispatch_id}=await broker.delegate({agent:'fixture',task:'Report completion',window_key:'fixture',pane:'fixture'})
  const worker=await settledWorker(broker,dispatch_id)
  expect(worker).toMatchObject({status:'done',summary:'Finished prompt 1.'})
  const messages=readFileSync(receipt,'utf8')
  expect(messages).not.toContain('not-for-workers')
  const calls=messages.trim().split('\n').reverse().map(line=>JSON.parse(line))
  if(worker.mode==='ask')expect(calls.slice(0,calls.findIndex(call=>call.method==='session/new'))).toContainEqual(
   expect.objectContaining({method:'session/set_mode',params:{sessionId:'sess-1',modeId:'ask'}})
  )
  const prompt=calls.find(call=>call.method==='session/prompt').params.prompt[0].text
  return {mode:worker.mode,asked,visuals:prompt.includes('::::tabs')}
 }
 return {kv,save,delegate}
}

const restricted={TERN_ORCH_WORKER_MODE:'read-only',TERN_ORCH_AUTO_APPROVE_MCP:'0',TERN_ORCH_VISUALS:'0',CODEX_CONFIG:'not-for-workers'}

test('the next delegation reads only its own machine’s current preferences',async()=>{
 const local=await machine(),other=await machine()
 local.save(restricted)
 expect(await local.delegate()).toEqual({mode:'read-only',asked:true,visuals:false})
 expect(await other.delegate()).toEqual({mode:'ask',asked:false,visuals:true})
 local.save({TERN_ORCH_WORKER_MODE:'ask',TERN_ORCH_AUTO_APPROVE_MCP:'1',TERN_ORCH_VISUALS:'1'})
 expect(await local.delegate()).toEqual({mode:'ask',asked:false,visuals:true})
})

test('explicit worker environment takes precedence over saved permission and guidance settings',async()=>{
 process.env.TERN_ORCH_WORKER_MODE='read-only'
 process.env.TERN_ORCH_AUTO_APPROVE_MCP='0'
 process.env.TERN_ORCH_VISUALS='0'
 const local=await machine()
 local.save({TERN_ORCH_WORKER_MODE:'full-access',TERN_ORCH_AUTO_APPROVE_MCP:'1',TERN_ORCH_VISUALS:'1'})
 expect(await local.delegate()).toEqual({mode:'read-only',asked:true,visuals:false})
})

test('invalid mode aliases cannot elevate access and invalid MCP settings require approval',async()=>{
 const local=await machine()
 local.save({TERN_ORCH_WORKER_MODE:'agent-full-access',TERN_ORCH_AUTO_APPROVE_MCP:true,TERN_ORCH_VISUALS:0})
 expect(await local.delegate()).toEqual({mode:'ask',asked:true,visuals:true})
 local.save([])
 expect((await local.delegate()).asked).toBe(true)
 writeFileSync(local.kv,'{')
 expect((await local.delegate()).asked).toBe(true)
 local.save({})
 expect((await local.delegate()).asked).toBe(false)
})
