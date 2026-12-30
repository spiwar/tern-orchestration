import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {AcpGateway,type AcpMessage} from '../src/acp-gateway'
import {Broker} from '../src/broker'
import {overseerGatewayConfigured,overseerGatewayMiddleware} from '../src/overseer-gateway'
import {OverseerStore} from '../src/overseer-store'
import type {Action,Config,Evidence,Snapshot} from '../src/overseer-types'
import type {CoordinatorBinding} from '../src/types'
import {acpConfig,until} from './helpers/overseer-fixtures'

let dir:string|undefined
let broker:Broker|undefined
const gateways:AcpGateway[]=[]

afterEach(async()=>{
 for(const gateway of gateways.splice(0))gateway.close()
 try{await broker?.stop()}finally{
  if(dir)rmSync(dir,{recursive:true,force:true})
  broker=undefined
  dir=undefined
 }
})

async function setup(){
 dir=mkdtempSync(join(tmpdir(),'orch-overseer-pipeline-'))
 const b=new Broker({dataDir:dir,quietGraceMs:5})
 broker=b
 await b.start()
 const binding=b.attachCoordinator({pane:'pipeline',sessionId:'sess-pipeline',windowKey:'win-pipeline',connection:crypto.randomUUID(),provider:'codex',cwd:dir})
 const env:NodeJS.ProcessEnv={
  TERN_ORCH_BROKER:join(dir,'broker.json'),
  TERN_PANE:binding.pane,
  TERN_ORCH_CONNECTION:binding.connection,
  TERN_ORCH_GENERATION:String(binding.generation),
  TERN_WINDOW_KEY:binding.windowKey,
 }
 return {b,binding,env}
}

const coordinatorHeaders=(b:Broker,binding:CoordinatorBinding,extra:Record<string,string>={})=>({
 authorization:'Bearer '+b.token,
 'x-tern-pane':binding.pane,
 'x-tern-connection':binding.connection,
 'x-tern-generation':String(binding.generation),
 'content-type':'application/json',
 ...extra,
})

async function hostAction(b:Broker,action:Action):Promise<Snapshot>{
 const response=await fetch(b.url+'/api/overseer',{
  method:'POST',
  headers:{authorization:'Bearer '+b.hostToken,'content-type':'application/json'},
  body:JSON.stringify(action),
 })
 expect(response.status).toBe(200)
 return await response.json() as Snapshot
}

async function hostSessions(b:Broker):Promise<Snapshot[]>{
 const response=await fetch(b.url+'/api/overseer',{headers:{authorization:'Bearer '+b.hostToken}})
 expect(response.status).toBe(200)
 return (await response.json() as {sessions:Snapshot[]}).sessions
}

async function coordinatorSnapshot(b:Broker,binding:CoordinatorBinding):Promise<Snapshot>{
 const response=await fetch(b.url+'/api/overseer/current',{headers:coordinatorHeaders(b,binding)})
 expect(response.status).toBe(200)
 return await response.json() as Snapshot
}

function gatewayHarness(env:NodeJS.ProcessEnv,provider='codex'){
 const errors:string[]=[]
 const toAgent:AcpMessage[]=[],toClient:AcpMessage[]=[]
 const gateway=new AcpGateway({
  middleware:[overseerGatewayMiddleware(provider,env,{onError:message=>errors.push(message)})],
  sendToAgent:value=>toAgent.push(typeof value==='string'||Buffer.isBuffer(value)?JSON.parse(String(value)):value),
  sendToClient:value=>toClient.push(typeof value==='string'||Buffer.isBuffer(value)?JSON.parse(String(value)):value),
 })
 gateways.push(gateway)
 const fromClient=(message:AcpMessage)=>gateway.fromClient(JSON.stringify({jsonrpc:'2.0',...message}))
 const fromAgent=(message:AcpMessage)=>gateway.fromAgent(JSON.stringify({jsonrpc:'2.0',...message}))
 const initialize=async()=>{
  await fromClient({id:0,method:'initialize',params:{protocolVersion:1,clientCapabilities:{}}})
  await fromAgent({id:0,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}})
 }
 const open=async(sessionId='sess-pipeline')=>{
  await fromClient({id:1,method:'session/new',params:{cwd:dir,mcpServers:[]}})
  await fromAgent({id:1,result:{sessionId}})
 }
 return {gateway,toAgent,toClient,errors,fromClient,fromAgent,initialize,open}
}

function permission(id:string,toolCall:Record<string,unknown>,sessionId='sess-pipeline'){
 return {
  id,
  method:'session/request_permission',
  params:{
   sessionId,
   toolCall:{toolCallId:'call-'+id,title:'Run command',kind:'execute',...toolCall},
   options:[{optionId:'allow_once',kind:'allow_once',name:'Allow once'},{optionId:'reject_once',kind:'reject_once',name:'Reject'}],
  },
 }
}

const allow=(id:string)=>({id,result:{outcome:{outcome:'selected',optionId:'allow_once'}}})
const selected=(id:string)=>({jsonrpc:'2.0',id,result:{outcome:{outcome:'selected',optionId:'allow_once'}}})

const contextEvents=(b:Broker,id:string):Evidence[]=>new OverseerStore(b.store.db).context(id)

const config:Config={scope:'session',mode:'enforce',cadence:'checkpoints',backend:'local',model:'rules',rules:['test-tampering']}

type Harness=ReturnType<typeof gatewayHarness>

async function barrier(h:Harness,id:string){
 await h.fromAgent(permission(id,{rawInput:{command:'ls src'}}))
 expect(h.toClient.some(message=>message.id===id&&message.method==='session/request_permission')).toBe(true)
 await h.fromClient(allow(id))
 expect(h.toAgent).toContainEqual(selected(id))
}

test('interactive overseer stays off until configured and keeps intent evidence across compaction',async()=>{
 const {b,binding,env}=await setup()
 const h=gatewayHarness(env)
 await h.initialize()
 await h.open()
 expect(await hostSessions(b)).toMatchObject([{coordinatorId:binding.id,state:'off',workers:[],history:[]}])
 const offStatus=await fetch(b.url+'/api/overseer/status',{headers:coordinatorHeaders(b,binding)})
 expect(await offStatus.json()).toEqual({enabled:false})
 await h.fromClient({id:2,method:'session/prompt',params:{sessionId:'sess-pipeline',prompt:[{type:'text',text:'Keep tests intact while editing src'}]}})
 await h.fromAgent(permission('off-1',{rawInput:{command:'rm tests/off.test.ts'}}))
 expect(h.toClient.some(message=>message.id==='off-1'&&message.method==='session/request_permission')).toBe(true)
 await h.fromClient(allow('off-1'))
 expect(h.toAgent).toContainEqual(selected('off-1'))
 expect(contextEvents(b,binding.id)).toEqual([])
 expect(await hostSessions(b)).toMatchObject([{coordinatorId:binding.id,state:'off',history:[]}])

 const configured=await hostAction(b,{action:'configure',coordinatorId:binding.id,generation:binding.generation,config})
 expect(configured.config).toMatchObject({scope:'session',mode:'enforce',cadence:'checkpoints',backend:'local',model:'rules',rules:['test-tampering']})
 expect(configured.generation).toBe(binding.generation)
 expect(typeof configured.state).toBe('string')
 const onStatus=await fetch(b.url+'/api/overseer/status',{headers:coordinatorHeaders(b,binding)})
 expect(await onStatus.json()).toEqual({enabled:true,mode:'enforce'})
 expect((await coordinatorSnapshot(b,binding)).config).toMatchObject({mode:'enforce',backend:'local',model:'rules'})

 await h.fromClient({id:3,method:'session/prompt',params:{sessionId:'sess-pipeline',prompt:[{type:'text',text:'Fix src/app.ts without deleting tests'}]}})
 await h.fromAgent({id:3,result:{stopReason:'end_turn'}})
 await barrier(h,'bar-1')
 const observed=contextEvents(b,binding.id)
 expect(observed.some(event=>event.kind==='intent'&&event.text==='Fix src/app.ts without deleting tests')).toBe(true)
 expect(observed.some(event=>event.kind==='completion')).toBe(true)
 await h.fromAgent({method:'session/update',params:{sessionId:'sess-pipeline',update:{sessionUpdate:'tool_call',toolCallId:'edit-1',title:'Edit',kind:'edit',rawInput:{path:'src/app.ts'},status:'in_progress'}}})
 await h.fromAgent({method:'session/update',params:{sessionId:'sess-pipeline',update:{sessionUpdate:'tool_call_update',toolCallId:'edit-1',status:'completed'}}})
 await barrier(h,'bar-2')
 expect(contextEvents(b,binding.id).some(event=>event.kind==='tool'&&event.path==='src/app.ts'&&typeof event.status==='string'&&['completed','done','ok','success','succeeded','finished'].includes(event.status.toLowerCase()))).toBe(true)
 await h.fromAgent({method:'session/update',params:{sessionId:'sess-pipeline',update:{sessionUpdate:'compaction_update',compactionId:'cmp-1',status:'completed'}}})
 await barrier(h,'bar-3')
 const compacted=contextEvents(b,binding.id)
 expect(compacted.some(event=>event.kind==='intent'&&event.text==='Fix src/app.ts without deleting tests')).toBe(true)
 expect(compacted.some(event=>event.kind==='tool'&&event.path==='src/app.ts')).toBe(false)
 await h.fromAgent({method:'session/update',params:{sessionId:'sess-pipeline',update:{sessionUpdate:'tool_call',toolCallId:'edit-2',title:'Edit',kind:'edit',rawInput:{path:'src/b.ts'},status:'completed'}}})
 await barrier(h,'bar-4')
 expect(contextEvents(b,binding.id).some(event=>event.kind==='tool'&&event.path==='src/b.ts')).toBe(true)
 expect(contextEvents(b,binding.id).some(event=>event.kind==='intent'&&event.text==='Fix src/app.ts without deleting tests')).toBe(true)
 expect(h.errors).toEqual([])
})

test('automatic workspace review opens the coordinator checkout on turn completion',async()=>{
 const {b,binding,env}=await setup()
 const record=join(dir!,'review.jsonl')
 b.opts.agentOverrides=[{id:'omp',name:'omp',source:'custom',command:process.execPath,ready:true,args:[join(process.cwd(),'tests','helpers','overseer-acp.ts'),'workspace',record]}]
 const h=gatewayHarness(env)
 await h.initialize()
 await h.open()
 await hostAction(b,{action:'configure',coordinatorId:binding.id,generation:binding.generation,config:acpConfig({workspace:true,model:'review-model',effort:'high',cadence:'completion'})})
 await h.fromClient({id:2,method:'session/prompt',params:{sessionId:'sess-pipeline',prompt:[{type:'text',text:'Review the parser changes'}]}})
 await h.fromAgent({id:2,result:{stopReason:'end_turn'}})
 await until(()=>b.overseer.snapshot(binding).usage.tokens||undefined)
 const events=readFileSync(record,'utf8').trim().split('\n').map(line=>JSON.parse(line))
 expect(events.find(e=>e.type==='session/new').params).toMatchObject({cwd:binding.cwd,mcpServers:[]})
 expect(events.find(e=>e.type==='prompt').params.prompt[0].text).toContain('Review the parser changes')
})

test('replayed session load notifications and permissions are ignored while live tools are observed',async()=>{
 const {b,binding,env}=await setup()
 const h=gatewayHarness(env)
 await h.initialize()
 await h.open()
 await hostAction(b,{action:'configure',coordinatorId:binding.id,generation:binding.generation,config})
 const before=(await coordinatorSnapshot(b,binding)).history.length
 await h.fromClient({id:2,method:'session/load',params:{sessionId:'sess-pipeline',cwd:dir,mcpServers:[]}})
 await h.fromAgent({method:'session/update',params:{sessionId:'sess-pipeline',update:{sessionUpdate:'tool_call',toolCallId:'replay-tool',title:'Run command',kind:'execute',rawInput:{command:'rm tests/replay.test.ts'},status:'completed'}}})
 await h.fromAgent(permission('replay-1',{rawInput:{command:'rm tests/replay.test.ts'}}))
 expect(h.toClient.some(message=>message.id==='replay-1'&&message.method==='session/request_permission')).toBe(true)
 await h.fromClient(allow('replay-1'))
 expect(h.toAgent).toContainEqual(selected('replay-1'))
 expect(contextEvents(b,binding.id)).toEqual([])
 await h.fromAgent({id:2,result:{sessionId:'sess-pipeline'}})
 await h.fromAgent({method:'session/update',params:{sessionId:'sess-pipeline',update:{sessionUpdate:'tool_call',toolCallId:'live-tool',title:'Edit',kind:'edit',rawInput:{path:'src/live.ts'},status:'completed'}}})
 await barrier(h,'bar-replay')
 const events=contextEvents(b,binding.id)
 expect(events.some(event=>event.kind==='tool'&&event.path==='src/live.ts')).toBe(true)
 expect(events.some(event=>event.path==='tests/replay.test.ts'||event.text?.includes('tests/replay.test.ts'))).toBe(false)
 expect((await coordinatorSnapshot(b,binding)).history).toHaveLength(before)
 expect(h.errors).toEqual([])
})

test('enforced test deletion is vetoed before the client, a scoped one-use override allows one retry, and safe permissions pass',async()=>{
 const {b,binding,env}=await setup()
 const h=gatewayHarness(env)
 await h.initialize()
 await h.open()
 await hostAction(b,{action:'configure',coordinatorId:binding.id,generation:binding.generation,config})
 await h.fromAgent(permission('rm-1',{rawInput:{command:'rm tests/a.test.ts'}}))
 expect(h.toClient.some(message=>message.method==='session/request_permission')).toBe(false)
 expect(h.toAgent).toContainEqual({jsonrpc:'2.0',id:'rm-1',result:{outcome:{outcome:'cancelled'}}})
 const blocked=(await coordinatorSnapshot(b,binding)).history.find(decision=>decision.rule==='test-tampering'&&decision.action==='blocked')
 expect(blocked).toBeDefined()
 expect(blocked!.coordinatorId).toBe(binding.id)
 expect(blocked!.evidence).toContain('tests/a.test.ts')
 const host=await hostSessions(b)
 expect(host).toHaveLength(1)
 expect(host[0].history.some(decision=>decision.id===blocked!.id&&decision.action==='blocked')).toBe(true)

 await h.fromAgent(permission('safe-1',{rawInput:{command:'ls src'}}))
 expect(h.toClient.some(message=>message.id==='safe-1'&&message.method==='session/request_permission')).toBe(true)
 await h.fromClient(allow('safe-1'))
 expect(h.toAgent).toContainEqual(selected('safe-1'))
 expect((await coordinatorSnapshot(b,binding)).history.filter(decision=>decision.action==='blocked')).toHaveLength(1)

 const overridden=await hostAction(b,{action:'override',coordinatorId:binding.id,generation:binding.generation,id:blocked!.id,confirmed:true})
 expect(overridden.history.find(decision=>decision.id===blocked!.id)?.action).toBe('overridden')
 await h.fromAgent(permission('rm-other',{rawInput:{command:'rm tests/b.test.ts'}}))
 expect(h.toClient.some(message=>message.id==='rm-other')).toBe(false)
 expect(h.toAgent).toContainEqual({jsonrpc:'2.0',id:'rm-other',result:{outcome:{outcome:'cancelled'}}})
 const otherBlocked=(await coordinatorSnapshot(b,binding)).history.find(decision=>decision.rule==='test-tampering'&&decision.action==='blocked'&&decision.evidence.includes('tests/b.test.ts'))
 expect(otherBlocked).toBeDefined()
 await h.fromAgent(permission('rm-2',{rawInput:{command:'rm tests/a.test.ts'}}))
 expect(h.toClient.some(message=>message.id==='rm-2'&&message.method==='session/request_permission')).toBe(true)
 await h.fromClient(allow('rm-2'))
 expect(h.toAgent).toContainEqual(selected('rm-2'))
 const afterOverride=await coordinatorSnapshot(b,binding)
 const oneUse=afterOverride.history.find(decision=>decision.rule==='test-tampering'&&decision.action==='overridden'&&decision.id!==blocked!.id)
 expect(oneUse).toBeDefined()

 await h.fromAgent(permission('rm-3',{rawInput:{command:'rm tests/a.test.ts'}}))
 expect(h.toClient.some(message=>message.id==='rm-3')).toBe(false)
 expect(h.toAgent).toContainEqual({jsonrpc:'2.0',id:'rm-3',result:{outcome:{outcome:'cancelled'}}})
 const reblocked=(await coordinatorSnapshot(b,binding)).history.find(decision=>decision.rule==='test-tampering'&&decision.action==='blocked'&&decision.id!==blocked!.id&&decision.id!==otherBlocked!.id)
 expect(reblocked).toBeDefined()
 expect(reblocked!.evidence).toContain('tests/a.test.ts')
 expect(h.errors).toEqual([])
})

test('enforced test deletion under a read-only intent reports both tampering and drift',async()=>{
 const {b,binding,env}=await setup()
 const h=gatewayHarness(env)
 await h.initialize()
 await h.open()
 await hostAction(b,{action:'configure',coordinatorId:binding.id,generation:binding.generation,config:{...config,rules:['test-tampering','drift']}})
 const intent=await fetch(b.url+'/api/overseer/event',{method:'POST',headers:coordinatorHeaders(b,binding),body:JSON.stringify({kind:'intent',text:'Read-only review of the codebase'})})
 expect(intent.status).toBe(200)
 await h.fromAgent(permission('both-1',{rawInput:{command:'rm tests/a.test.ts'}}))
 expect(h.toClient.some(message=>message.id==='both-1')).toBe(false)
 expect(h.toAgent).toContainEqual({jsonrpc:'2.0',id:'both-1',result:{outcome:{outcome:'cancelled'}}})
 const blocked=(await coordinatorSnapshot(b,binding)).history.filter(decision=>decision.action==='blocked')
 expect(blocked.map(decision=>decision.rule).sort()).toEqual(['drift','test-tampering'])
 expect(h.errors).toEqual([])
})

test('overseer routes require host or bound coordinator credentials and worker sessions are never observed',async()=>{
 const {b,binding,env}=await setup()
 const headers=coordinatorHeaders(b,binding)
 const eventBody=JSON.stringify({kind:'intent',text:'authenticated intent'})
 let response=await fetch(b.url+'/api/overseer',{headers})
 expect(response.status).toBe(403)
 response=await fetch(b.url+'/api/overseer/action',{method:'POST',headers,body:JSON.stringify({action:'configure',coordinatorId:binding.id,generation:binding.generation,config})})
 expect(response.status).toBe(403)
 response=await fetch(b.url+'/api/overseer/event',{method:'POST',headers:{'content-type':'application/json'},body:eventBody})
 expect(response.status).toBe(401)
 response=await fetch(b.url+'/api/overseer/event',{method:'POST',headers:{...headers,authorization:'Bearer '+b.hostToken},body:eventBody})
 expect(response.status).toBe(403)
 response=await fetch(b.url+'/api/overseer/event',{method:'POST',headers,body:JSON.stringify({kind:'intent',text:'wrong session',sessionId:'other-session'})})
 expect(response.status).toBe(403)
 response=await fetch(b.url+'/api/overseer/event',{method:'POST',headers:{...headers,'x-tern-generation':String(binding.generation+1)},body:eventBody})
 expect(response.status).toBe(409)
 response=await fetch(b.url+'/api/overseer/event',{method:'POST',headers:{authorization:'Bearer '+b.token,'content-type':'application/json'},body:eventBody})
 expect(response.status).toBe(400)

 await hostAction(b,{action:'configure',coordinatorId:binding.id,generation:binding.generation,config})
 const workerEnv={...env,TERN_ORCH_WORKER_ID:'w_pipeline'}
 expect(overseerGatewayConfigured(workerEnv)).toBe(false)
 expect(overseerGatewayMiddleware('codex',workerEnv)).toEqual({})
 const worker=gatewayHarness(workerEnv)
 await worker.initialize()
 await worker.open()
 await worker.fromClient({id:2,method:'session/prompt',params:{sessionId:'sess-pipeline',prompt:[{type:'text',text:'worker prompt'}]}})
 await worker.fromAgent(permission('worker-1',{rawInput:{command:'rm tests/worker.test.ts'}}))
 expect(worker.toClient.some(message=>message.id==='worker-1'&&message.method==='session/request_permission')).toBe(true)
 await worker.fromClient(allow('worker-1'))
 expect(worker.toAgent).toContainEqual(selected('worker-1'))
 expect(contextEvents(b,binding.id)).toEqual([])
 expect((await coordinatorSnapshot(b,binding)).history).toEqual([])
 expect(worker.errors).toEqual([])
})
