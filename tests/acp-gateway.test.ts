import {expect,test} from 'bun:test'
import {PassThrough,Writable} from 'node:stream'
import {AcpGateway,AcpStateFacts,idKey,lineSplitter,optionalTransform,runAcpGateway,zcodeSteeringShield,type AcpFrame,type AcpMessage,type AcpMiddleware,type AcpMiddlewareContext} from '../src/acp-gateway'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {encodePng} from '../src/composer-media-drop'
import {embedManifest,extractManifest,mediaAttachmentMiddleware,type MediaManifest} from '../src/media-attachments'
import {foregroundJobs} from '../src/background-jobs'
import {imageBlob} from '../src/read-image-preview'
import {RELAY_MIN_BYTES} from '../src/image-relay'
import {interruptRemote} from '../src/remote-input'

const decode=(value:AcpMessage|AcpFrame)=>{
 try{return typeof value==='string'||Buffer.isBuffer(value)?JSON.parse(String(value)):value}catch{return {raw:String(value)}}
}
function harness(middleware:AcpMiddleware[]=[],onInterrupt?:(sessionId:string)=>void,onPrompt?:(text:string,sessionId:string)=>void,onSteering?:(sessionId:string,supported:boolean)=>void){
 const agent:AcpMessage[]=[],client:AcpMessage[]=[],raw:{agent:(AcpMessage|AcpFrame)[];client:(AcpMessage|AcpFrame)[]}={agent:[],client:[]}
 const gateway=new AcpGateway({
  middleware,onInterrupt,onPrompt,onSteering,
  sendToAgent:value=>{raw.agent.push(value);agent.push(decode(value))},
  sendToClient:value=>{raw.client.push(value);client.push(decode(value))},
 })
 return {
  gateway,agent,client,raw,facts:gateway.facts,
  fromClient:(message:AcpMessage)=>gateway.fromClient(JSON.stringify({jsonrpc:'2.0',...message})),
  fromAgent:(message:AcpMessage)=>gateway.fromAgent(JSON.stringify({jsonrpc:'2.0',...message})),
 }
}

test('numeric and string ids with the same text route to separate requests',async()=>{
 const h=harness()
 expect(idKey(1)).not.toBe(idKey('1'))
 await h.fromClient({id:1,method:'session/new',params:{cwd:'.'}})
 await h.fromClient({id:'1',method:'session/load',params:{sessionId:'loaded'}})
 expect(h.gateway.router.pending.toAgent.size).toBe(2)
 await h.fromAgent({id:'1',result:{}})
 expect(h.gateway.router.get('toAgent',1)?.method).toBe('session/new')
 await h.fromAgent({id:1,result:{sessionId:'fresh'}})
 expect(h.gateway.router.pending.toAgent.size).toBe(0)
 expect(h.client.map(message=>message.id)).toEqual(['1',1])
 expect(h.facts.session('loaded')?.sessionIdSource).toBe('requested')
 expect(h.facts.session('fresh')?.sessionIdSource).toBe('returned')
})

test('reverse agent requests never collide with or swallow client requests',async()=>{
 const h=harness()
 await h.fromClient({id:1,method:'session/prompt',params:{sessionId:'s',prompt:[]}})
 await h.fromAgent({id:1,method:'session/request_permission',params:{sessionId:'s'}})
 await h.fromAgent({id:'1',method:'elicitation/create',params:{sessionId:'s'}})
 expect(h.client.map(message=>message.method)).toEqual(['session/request_permission','elicitation/create'])
 await h.fromClient({id:1,result:{outcome:{outcome:'selected',optionId:'allow'}}})
 await h.fromClient({id:'1',result:{action:'accept'}})
 expect(h.agent.slice(1)).toEqual([
  {jsonrpc:'2.0',id:1,result:{outcome:{outcome:'selected',optionId:'allow'}}},
  {jsonrpc:'2.0',id:'1',result:{action:'accept'}},
 ])
 expect(h.gateway.router.get('toAgent',1)?.method).toBe('session/prompt')
 expect(h.gateway.router.pending.toClient.size).toBe(0)
 await h.fromAgent({id:1,result:{stopReason:'end_turn'}})
 expect(h.client.at(-1)).toEqual({jsonrpc:'2.0',id:1,result:{stopReason:'end_turn'}})
 expect(h.gateway.router.pending.toAgent.size).toBe(0)
})

test('internal requests use unique ids and consume their own responses in both directions',async()=>{
 const h=harness()
 const ids=new Set(Array.from({length:50},()=>h.gateway.router.allocateId()))
 expect(ids.size).toBe(50)
 const toAgent=h.gateway.request('toAgent','_probe',{x:1})
 const toClient=h.gateway.request('toClient','_ask')
 const agentId=h.agent[0].id,clientId=h.client[0].id
 expect(typeof agentId).toBe('string')
 expect(agentId).not.toBe(clientId)
 expect(h.client[0]).toEqual({jsonrpc:'2.0',id:clientId,method:'_ask'})
 await h.fromAgent({id:agentId,result:{ok:true}})
 await h.fromClient({id:clientId,result:{answer:42}})
 expect(await toAgent).toEqual({jsonrpc:'2.0',id:agentId,result:{ok:true}})
 expect(await toClient).toEqual({jsonrpc:'2.0',id:clientId,result:{answer:42}})
 expect(h.agent).toHaveLength(1)
 expect(h.client).toHaveLength(1)
})

test('timed-out internal requests cancel upstream and drop late responses',async()=>{
 const h=harness()
 const response=await h.gateway.request('toAgent','_slow',undefined,5)
 const id=h.agent[0].id
 expect(response.error.message).toContain('timed out')
 expect(h.agent[1]).toEqual({jsonrpc:'2.0',method:'$/cancel_request',params:{requestId:id}})
 await h.fromAgent({id,result:{late:true}})
 expect(h.client).toHaveLength(0)
})

test('close settles pending internal requests and immediately rejects subsequent requests',async()=>{
 const h=harness()
 const pending=h.gateway.request('toAgent','_never')
 h.gateway.close('bye')
 h.gateway.close('ignored')
 expect((await pending).error).toEqual({code:-32603,message:'bye'})
 expect(h.gateway.router.pending.toAgent.size).toBe(0)
 const after=await h.gateway.request('toAgent','_after')
 expect(after.error).toEqual({code:-32603,message:'bye'})
 expect(h.agent).toHaveLength(1)
})

test('cancellation marks only the matching direction and session and reaches onCancel',async()=>{
 const seen:unknown[][]=[]
 const h=harness([{onCancel:(_message,{cancelled})=>{seen.push((cancelled??[]).map(entry=>entry.id))}}])
 await h.fromClient({id:7,method:'session/prompt',params:{sessionId:'a',prompt:[]}})
 await h.fromClient({id:8,method:'session/prompt',params:{sessionId:'b',prompt:[]}})
 await h.fromAgent({id:7,method:'session/request_permission',params:{sessionId:'a'}})
 await h.fromClient({method:'$/cancel_request',params:{requestId:7}})
 expect(h.gateway.router.get('toAgent',7)?.cancelled).toBe(true)
 expect(h.gateway.router.get('toClient',7)?.cancelled).toBeUndefined()
 await h.fromClient({method:'session/cancel',params:{sessionId:'b'}})
 expect(h.gateway.router.get('toAgent',8)?.cancelled).toBe(true)
 await h.fromAgent({method:'$/cancelRequest',params:{id:7}})
 expect(h.gateway.router.get('toClient',7)?.cancelled).toBe(true)
 expect(seen).toEqual([[7],[8],[7]])
 expect(h.agent.at(-1)).toEqual({jsonrpc:'2.0',method:'session/cancel',params:{sessionId:'b'}})
 expect(h.client.at(-1)).toEqual({jsonrpc:'2.0',method:'$/cancelRequest',params:{id:7}})
})

test('Codex steering and AGY overlapping prompts interrupt only a pending same-session prompt',async()=>{
 for(const method of ['_session/steering','session/prompt']){
  const interrupts:string[]=[]
  const h=harness([],id=>interrupts.push(id))
  const params={sessionId:'s',prompt:[{type:'text',text:'adjust the command'}]}
  await h.fromClient({id:1,method:'session/prompt',params})
  await h.fromClient({id:2,method,params:{...params,sessionId:'other'}})
  expect(interrupts).toEqual([])
  await h.fromClient({id:3,method,params})
  expect(interrupts).toEqual(['s'])
  await h.fromAgent({id:3,result:{}})
  await h.fromAgent({id:1,result:{stopReason:'end_turn'}})
  await h.fromClient({id:4,method,params})
  expect(interrupts).toEqual(['s'])
  expect(h.agent.map(m=>m.id)).toEqual([1,2,3,4])
 }
})

test('empty input, replay, notifications and synthetic wakes do not interrupt; user Stop interrupts once',async()=>{
 const interrupts:string[]=[]
 const h=harness([],id=>interrupts.push(id))
 const params={sessionId:'s',prompt:[{type:'text',text:'work'}]}
 await h.fromClient({id:1,method:'session/prompt',params})
 await h.fromClient({id:2,method:'session/resume',params:{sessionId:'s'}})
 await h.fromClient({id:3,method:'_session/steering',params})
 await h.fromAgent({id:2,result:{}})
 await h.fromClient({id:4,method:'session/prompt',params:{...params,_meta:{replay:true}}})
 await h.fromClient({method:'_session/steering',params})
 await h.fromAgent({method:'session/cancel',params:{sessionId:'s'}})
 const wakes=['','  ','[Overseer] adjust','Peer message msg_abc (thread thr_def, 1/6) from peer',
  'Worker w_ab12 done: built.','Worker w_ab12 asks: Continue?','[Remote job rj_ab12 done on host] exit 0.',
  'Follow-up instructions queued while you were working:\n\n1. [Overseer] adjust']
 for(const [id,text] of wakes.entries()){
  await h.fromClient({id:10+id,method:'session/prompt',params:{sessionId:'s',prompt:[{type:'text',text}]}})
 }
 expect(interrupts).toEqual([])
 await h.fromClient({id:20,method:'_session/steering',params:{sessionId:'s',prompt:[{type:'image',data:'AQ=='}]}})
 expect(interrupts).toEqual(['s'])
 await h.fromClient({method:'session/cancel',params:{sessionId:'s'}})
 await h.fromClient({method:'session/cancel',params:{sessionId:'s'}})
 expect(interrupts).toEqual(['s','s'])
})

test('remote interruption requires the current writable managed session and sends no prompt data',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'acp-interrupt-'))
 const env={TERN_ORCH_BROKER:join(dir,'broker.json'),TERN_WINDOW_PANE:'pane',TERN_ORCH_CONNECTION:'conn'}
 const binding={sessionId:'s',generation:7,provider:'codex',readOnly:false}
 const sent:{method:string;path:string;body:unknown;headers:Headers}[]=[]
 const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  const url=new URL(req.url)
  if(url.pathname==='/api/coordinators/current'&&url.searchParams.get('pane')==='pane'&&url.searchParams.get('connection')==='conn')return Response.json(binding)
  sent.push({method:req.method,path:url.pathname,body:await req.json(),headers:req.headers})
  return Response.json({ok:true})
 }})
 try{
  writeFileSync(env.TERN_ORCH_BROKER,JSON.stringify({url:server.url.origin,token:'coord-token'}))
  await interruptRemote('codex',{...env,TERN_ORCH_WORKER_ID:'worker'},'s')
  await interruptRemote('codex',{...env,TERN_ORCH_GENERATION:'6'},'s')
  await interruptRemote('agy',env,'s')
  await interruptRemote('codex',env,'other')
  binding.readOnly=true
  await interruptRemote('codex',env,'s')
  expect(sent).toEqual([])
  binding.readOnly=false
  binding.provider='Custom'
  await interruptRemote('custom',env,'s')
  expect(sent).toEqual([])
  binding.provider='github-copilot'
  await interruptRemote('copilot',env,'s')
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatchObject({method:'POST',path:'/api/remote/interrupt'})
  expect(sent[0].body).toEqual({sessionId:'s'})
  expect(Object.fromEntries(sent[0].headers)).toMatchObject({
   authorization:'Bearer coord-token','x-tern-pane':'pane','x-tern-connection':'conn','x-tern-generation':'7',
  })
  binding.provider='codex'
  await interruptRemote('codex',env,'s')
  expect(sent).toHaveLength(2)
 }finally{
  server.stop(true)
  rmSync(dir,{recursive:true,force:true})
 }
})

test('unchanged frames pass through byte-for-byte while replacements and drops apply in order',async()=>{
 const order:string[]=[]
 const h=harness([
  {onClientRequest:message=>{order.push('a');if(message.method==='drop')return null;if(message.method==='rename')return {...message,method:'renamed'}}},
  {onClientRequest:message=>{order.push('b');if(message.method==='renamed')return {...message,params:{tagged:true}}}},
 ])
 const frame=Buffer.from('{ "jsonrpc":"2.0", "id":1, "method":"keep", "params":{"text":"héllo 世界"} }')
 await h.gateway.fromClient(frame)
 expect(h.raw.agent[0]).toBe(frame)
 await h.fromClient({id:2,method:'drop'})
 await h.fromClient({id:3,method:'rename'})
 expect(h.agent).toHaveLength(2)
 expect(h.agent[1]).toEqual({jsonrpc:'2.0',id:3,method:'renamed',params:{tagged:true}})
 expect(order).toEqual(['a','b','a','a','b'])
 await h.gateway.fromClient('not json')
 expect(h.raw.agent.at(-1)).toBe('not json')
})

test('rejected optional transforms retry the original once with the same id',async()=>{
 const h=harness([{onClientRequest:message=>message.method==='session/new'?optionalTransform({...message,params:{...message.params,_meta:{systemPrompt:'x'}}}):undefined}])
 await h.fromClient({id:1,method:'session/new',params:{cwd:'.'}})
 expect(h.agent[0].params._meta).toEqual({systemPrompt:'x'})
 await h.fromAgent({id:1,error:{code:-32602,message:'unknown field'}})
 expect(h.client).toHaveLength(0)
 expect(h.agent[1]).toEqual({jsonrpc:'2.0',id:1,method:'session/new',params:{cwd:'.'}})
 await h.fromAgent({id:1,error:{code:-32602,message:'still bad'}})
 expect(h.agent).toHaveLength(2)
 expect(h.client).toEqual([{jsonrpc:'2.0',id:1,error:{code:-32602,message:'still bad'}}])
 await h.fromClient({id:2,method:'session/new',params:{cwd:'.'}})
 await h.fromAgent({id:2,error:{code:-32601,message:'nope'}})
 await h.fromAgent({id:2,result:{sessionId:'s2'}})
 expect(h.client.at(-1)).toEqual({jsonrpc:'2.0',id:2,result:{sessionId:'s2'}})
 expect(h.facts.session('s2')?.sessionIdSource).toBe('returned')
})

test('optional transforms do not retry cancelled, turn, or non-rejection failures',async()=>{
 const h=harness([{onClientRequest:message=>optionalTransform({...message,params:{...message.params,extra:true}},error=>error.code!==-32000)}])
 await h.fromClient({id:1,method:'session/prompt',params:{sessionId:'s',prompt:[]}})
 await h.fromAgent({id:1,error:{code:-32602,message:'bad'}})
 await h.fromClient({id:2,method:'session/new',params:{}})
 await h.fromAgent({id:2,error:{code:-32000,message:'auth'}})
 await h.fromClient({id:3,method:'session/load',params:{sessionId:'s'}})
 await h.fromClient({method:'$/cancel_request',params:{requestId:3}})
 await h.fromAgent({id:3,error:{code:-32602,message:'bad'}})
 await h.fromClient({id:4,method:'session/new',params:{}})
 await h.fromAgent({id:4,error:{code:-32800,message:'cancelled'}})
 expect(h.agent.filter(message=>message.id!==undefined)).toHaveLength(4)
 expect(h.client.map(message=>message.id)).toEqual([1,2,3,4])
})

test('initialize results can be rewritten for the client while facts keep the raw agent truth',async()=>{
 const contexts:unknown[]=[]
 const h=harness([
  {onInitializeResult:result=>({...result,agentCapabilities:{...result.agentCapabilities,loadSession:false}})},
  {onAgentResponse:(message,{request})=>{contexts.push(request?.method)}},
 ])
 await h.fromClient({id:0,method:'initialize',params:{protocolVersion:1}})
 await h.fromAgent({id:0,result:{agentCapabilities:{loadSession:true}}})
 expect(h.client[0].result.agentCapabilities.loadSession).toBe(false)
 expect(h.facts.capabilities.loadSession).toBe(true)
 expect(contexts).toEqual(['initialize'])
})

test('notification hooks replace or drop and failing hooks fail safe',async()=>{
 const h=harness([
  {
   onAgentNotification:message=>{
    if(message.params.update.sessionUpdate==='drop')return false
    if(message.params.update.sessionUpdate==='boom')throw new Error('hook failed')
    return {...message,params:{...message.params,tagged:true}}
   },
   onClientRequest:message=>{if(message.method==='explode')throw new Error('request hook failed')},
  },
 ])
 const notify=(sessionUpdate:string)=>h.fromAgent({method:'session/update',params:{sessionId:'s',update:{sessionUpdate}}})
 await notify('drop')
 await notify('keep')
 await notify('boom')
 expect(h.client.map(message=>[message.params.update.sessionUpdate,message.params.tagged])).toEqual([['keep',true],['boom',undefined]])
 await h.fromClient({id:9,method:'explode'})
 expect(h.agent).toHaveLength(0)
 expect(h.client.at(-1)).toEqual({jsonrpc:'2.0',id:9,error:{code:-32603,message:'request hook failed'}})
})

test('capability facts are truthful about advertised, denied, and unknown support',async()=>{
 const facts=new AcpStateFacts()
 facts.observeInitialize({
  agentCapabilities:{loadSession:false,sessionCapabilities:{fork:{},systemPrompt:true},_meta:{antigravity:{systemPrompt:true},steering:{methods:['_session/steering']}}},
 })
 expect(facts.capabilities).toEqual({systemPrompt:true,antigravitySystemPrompt:true,steering:true,midTurnPrompts:undefined,loadSession:false,forkSession:true})
 facts.observeInitialize({agentCapabilities:{}})
 expect(Object.values(facts.capabilities).every(value=>value===undefined)).toBe(true)
})

test('session ids are only committed from verified responses',async()=>{
 const h=harness()
 await h.fromClient({id:1,method:'session/new',params:{}})
 await h.fromAgent({id:1,result:{}})
 await h.fromClient({id:2,method:'session/fork',params:{sessionId:'source'}})
 await h.fromAgent({id:2,result:{sessionId:'forked'}})
 await h.fromClient({id:3,method:'session/load',params:{sessionId:'failed'}})
 await h.fromAgent({id:3,error:{code:-32000,message:'missing'}})
 await h.fromClient({id:4,method:'session/resume',params:{sessionId:'asked'}})
 await h.fromAgent({id:4,result:{sessionId:'actual'}})
 await h.fromClient({id:5,method:'session/load',params:{sessionId:'empty'}})
 await h.fromAgent({id:5,result:{}})
 expect(Object.keys(h.facts.snapshot().sessions).sort()).toEqual(['actual','empty','forked'])
 expect(h.facts.session('actual')?.sessionIdSource).toBe('returned')
 expect(h.facts.session('empty')).toEqual({sessionId:'empty',sessionIdSource:'requested',permissions:{},plan:[]})
})

test('mode and permission facts stay raw and separate',async()=>{
 const h=harness()
 await h.fromClient({id:1,method:'session/new',params:{}})
 await h.fromAgent({id:1,result:{
  sessionId:'s',
  modes:{currentModeId:'plan',availableModes:[{id:'plan'},{id:'full-access'}]},
  configOptions:[{id:'mode',category:'mode',currentValue:'full-access'},{id:'allow_all',type:'select',currentValue:'off'}],
 }})
 expect(h.facts.session('s')).toMatchObject({currentModeId:'plan',permissions:{allow_all:'off'}})
 await h.fromClient({id:2,method:'session/set_mode',params:{sessionId:'s',modeId:'full-access'}})
 await h.fromAgent({id:2,result:{}})
 expect(h.facts.session('s')?.currentModeId).toBe('plan')
 await h.fromAgent({method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'current_mode_update',currentModeId:'code'}}})
 await h.fromAgent({method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'config_option_update',configOptions:[{id:'approval',category:'permissions',currentValue:'auto'}]}}})
 await h.fromClient({id:3,method:'session/set_config_option',params:{sessionId:'s',configId:'allow_all',value:'on'}})
 await h.fromAgent({id:3,result:{configOptions:[{id:'allow_all',currentValue:'on'}]}})
 expect(h.facts.session('s')).toMatchObject({currentModeId:'code',permissions:{allow_all:'on',approval:'auto'}})
})

test('plan state is normalized per session and unknown sessions are ignored',async()=>{
 const h=harness()
 await h.fromClient({id:1,method:'session/new',params:{}})
 await h.fromAgent({id:1,result:{sessionId:'s'}})
 await h.fromAgent({method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'plan',entries:[
  {content:'one',status:'completed',priority:'high'},{content:'bad',status:'unknown'},{status:'pending'},{content:'two',status:'in_progress'},
 ]}}})
 await h.fromAgent({method:'session/update',params:{sessionId:'ghost',update:{sessionUpdate:'plan',entries:[{content:'x',status:'pending'}]}}})
 expect(h.facts.session('s')?.plan).toEqual([{content:'one',status:'completed',priority:'high'},{content:'two',status:'in_progress'}])
 expect(h.facts.session('ghost')).toBeUndefined()
 const snapshot=h.facts.snapshot()
 snapshot.sessions.s.plan.length=0
 expect(h.facts.session('s')?.plan).toHaveLength(2)
})

test('updates replayed during session/load apply before the authoritative load result',async()=>{
 const h=harness()
 await h.fromClient({id:1,method:'session/load',params:{sessionId:'old'}})
 await h.fromAgent({method:'session/update',params:{sessionId:'old',update:{sessionUpdate:'current_mode_update',currentModeId:'ask'}}})
 await h.fromAgent({method:'session/update',params:{sessionId:'old',update:{sessionUpdate:'plan',entries:[{content:'history',status:'completed'}]}}})
 expect(h.facts.session('old')).toBeUndefined()
 await h.fromAgent({id:1,result:{modes:{currentModeId:'code'}}})
 expect(h.facts.session('old')).toMatchObject({currentModeId:'code',plan:[{content:'history',status:'completed'}]})
 expect(h.client).toHaveLength(3)
})

test('zcode steering shield turns queued steering into an accepted outcome only',async()=>{
 const h=harness([zcodeSteeringShield()])
 await h.fromClient({id:1,method:'_session/steering',params:{sessionId:'s'}})
 await h.fromAgent({id:1,result:{outcome:'queued',_meta:{steering:{position:1}}}})
 expect(h.client[0].result).toEqual({outcome:'injected',_meta:{steering:{position:1,originalOutcome:'queued'}}})
 await h.fromClient({id:2,method:'_session/steering',params:{sessionId:'s'}})
 await h.fromAgent({id:2,result:{outcome:'injected'}})
 await h.fromClient({id:3,method:'session/prompt',params:{sessionId:'s'}})
 await h.fromAgent({id:3,result:{outcome:'queued'}})
 expect(h.client.slice(1).map(message=>message.result.outcome)).toEqual(['injected','queued'])
 expect(Buffer.isBuffer(h.raw.client[2])||typeof h.raw.client[2]==='string').toBe(true)
})

test('lineSplitter reassembles split UTF-8 lines, strips CRLF and skips blank lines',()=>{
 const lines:string[]=[]
 const splitter=lineSplitter(line=>lines.push(line.toString('utf8')))
 const bytes=Buffer.from('{"t":"世界"}\r\n\r\n\n{"t":"é"}\npartial\r')
 for(const byte of bytes)splitter.push(Buffer.from([byte]))
 expect(lines).toEqual(['{"t":"世界"}','{"t":"é"}'])
 splitter.flush()
 expect(lines.at(-1)).toBe('partial')
})

const agentScript=(body:string)=>[process.execPath,'-e',body]
function collect(){
 const stream=new PassThrough(),chunks:Buffer[]=[]
 stream.on('data',chunk=>chunks.push(chunk))
 return {stream,text:()=>Buffer.concat(chunks).toString('utf8'),lines:()=>Buffer.concat(chunks).toString('utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line))}
}

test('runAcpGateway rejects empty and missing commands',async()=>{
 await expect(runAcpGateway([])).rejects.toThrow('requires an agent command')
 const input=new PassThrough()
 await expect(runAcpGateway(['tern-orch-missing-agent-binary'],{input,output:new PassThrough(),stderr:new PassThrough()})).rejects.toThrow()
})

test('runAcpGateway pipes real stdio with middleware, UTF-8 framing, stderr and EOF shutdown',async()=>{
 const script="const rl=require('node:readline').createInterface({input:process.stdin});const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');process.stderr.write('agent-stderr\\n');rl.on('line',line=>{const m=JSON.parse(line);if(m.method==='initialize')send({jsonrpc:'2.0',id:m.id,result:{agentCapabilities:{loadSession:true,_meta:{steering:true}}}});else if(m.method==='_session/steering')send({jsonrpc:'2.0',id:m.id,result:{outcome:'queued'}});else send({jsonrpc:'2.0',id:m.id,result:{echo:m.params.text}})});rl.on('close',()=>{process.exitCode=7})"
 const input=new PassThrough(),output=collect(),stderr=collect(),facts=new AcpStateFacts()
 const run=runAcpGateway(agentScript(script),{input,output:output.stream,stderr:stderr.stream,facts,middleware:[zcodeSteeringShield()]})
 const frames=Buffer.from([
  {jsonrpc:'2.0',id:0,method:'initialize',params:{}},
  {jsonrpc:'2.0',id:'0',method:'_session/steering',params:{sessionId:'s'}},
  {jsonrpc:'2.0',id:2,method:'echo',params:{text:'héllo 世界'}},
 ].map(message=>JSON.stringify(message)+'\n').join(''))
 const cut=frames.indexOf(Buffer.from('世'))+1
 input.write(frames.subarray(0,cut))
 await Bun.sleep(20)
 input.end(frames.subarray(cut))
 expect(await run).toBe(7)
 expect(output.lines()).toEqual([
  {jsonrpc:'2.0',id:0,result:{agentCapabilities:{loadSession:true,_meta:{steering:true}}}},
  {jsonrpc:'2.0',id:'0',result:{outcome:'injected',_meta:{steering:{originalOutcome:'queued'}}}},
  {jsonrpc:'2.0',id:2,result:{echo:'héllo 世界'}},
 ])
 expect(stderr.text()).toContain('agent-stderr')
 expect(facts.capabilities).toMatchObject({loadSession:true,steering:true})
},15000)

test('runAcpGateway drains all agent output through a slow client after the agent exits',async()=>{
 const script="let s='';for(let i=0;i<300;i++)s+=JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'agent_message_chunk',n:i}}})+'\\n';process.stdout.write(s,()=>process.exit(0))"
 const received:Buffer[]=[]
 const output=new Writable({highWaterMark:64,write(chunk,_encoding,callback){received.push(chunk);setTimeout(callback,1)}})
 const code=await runAcpGateway(agentScript(script),{input:new PassThrough(),output,stderr:new PassThrough(),drainIdleMs:20})
 const lines=Buffer.concat(received).toString('utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line).params.update.n)
 expect(code).toBe(0)
 expect(lines).toEqual(Array.from({length:300},(_,index)=>index))
},20000)

test('runAcpGateway stops waiting on an orphaned stdout pipe within its drain bound',async()=>{
 const script="const {spawn}=require('node:child_process');spawn(process.execPath,['-e','setTimeout(()=>{},3000)'],{stdio:['ignore','inherit','ignore'],detached:true}).unref();process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'done'}}})+'\\n',()=>process.exit(3))"
 const output=collect(),started=Date.now()
 const code=await runAcpGateway(agentScript(script),{input:new PassThrough(),output:output.stream,stderr:new PassThrough(),drainIdleMs:100,drainMaxMs:1000})
 expect(code).toBe(3)
 expect(Date.now()-started).toBeLessThan(2800)
 expect(output.lines()[0].params.update.sessionUpdate).toBe('done')
},15000)

test('runAcpGateway kills an agent and its descendant process tree when stdin EOF is ignored',async()=>{
 const script="const {spawn}=require('node:child_process');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'test/pid',params:{pid:child.pid}})+'\\n');setInterval(()=>{},1000)"
 const input=new PassThrough(),output=collect(),started=Date.now()
 let childPid:number|undefined
 const gotPid=new Promise<number>(resolve=>{
  output.stream.on('data',()=>{
   const line=output.lines().find(message=>message.method==='test/pid')
   if(line){childPid=line.params.pid;resolve(childPid!)}
  })
 })
 const run=runAcpGateway(agentScript(script),{input,output:output.stream,stderr:new PassThrough(),stdinEofKillMs:100})
 try{
  const pid=await gotPid
  input.end()
  expect(await run).not.toBe(0)
  expect(Date.now()-started).toBeLessThan(process.platform==='win32'?10000:5000)
  const alive=()=>{try{process.kill(pid,0);return true}catch{return false}}
  for(let i=0;i<20&&alive();i++)await Bun.sleep(25)
  expect(alive()).toBe(false)
 }finally{
  if(childPid)try{process.kill(childPid,'SIGKILL')}catch{}
 }
},15000)

function mediaCarrier(manifest:MediaManifest){
 return {type:'image',mimeType:'image/png',data:embedManifest(encodePng(new Uint8Array(16).fill(9),2,2),'image/png',manifest)!.toString('base64')}
}
function wavBytes(){
 const data=Buffer.alloc(800),head=Buffer.alloc(44)
 head.write('RIFF',0);head.writeUInt32LE(36+data.length,4);head.write('WAVE',8);head.write('fmt ',12)
 head.writeUInt32LE(16,16);head.writeUInt16LE(1,20);head.writeUInt16LE(1,22);head.writeUInt32LE(8000,24);head.writeUInt32LE(16000,28);head.writeUInt16LE(2,32);head.writeUInt16LE(16,34)
 head.write('data',36);head.writeUInt32LE(data.length,40)
 return Buffer.concat([head,data])
}

for(const audio of [true,false])test(`media carriers resolve to stripped images, hidden notices and ${audio?'native audio':'audio notices'}`,async()=>{
 const dir=mkdtempSync(join(tmpdir(),'tern-media-gateway-'))
 try{
  const wav=join(dir,'tone one.wav'),png=join(dir,'shot.png'),mp4=join(dir,'clip.mp4')
  writeFileSync(wav,wavBytes())
  const h=harness([mediaAttachmentMiddleware()])
  await h.fromClient({id:0,method:'initialize',params:{protocolVersion:1}})
  await h.fromAgent({id:0,result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true,audio,embeddedContext:true}}}})
  const image=mediaCarrier({v:1,kind:'image',path:png,name:'shot.png',width:2,height:2})
  const video=mediaCarrier({v:1,kind:'video',path:mp4,name:'clip.mp4',mime:'video/mp4',durationSec:4,width:640,height:360,fps:10,videoCodec:'h264',audioCodec:'aac',size:2048})
  const sound=mediaCarrier({v:1,kind:'audio',path:wav,name:'tone one.wav',mime:'audio/wav',durationSec:0.05,audioCodec:'pcm_s16le',sampleRate:8000,channels:1,size:844})
  const plain={type:'image',mimeType:'image/png',data:encodePng(new Uint8Array(4),1,1).toString('base64')}
  await h.fromClient({id:1,method:'session/prompt',params:{sessionId:'s',prompt:[{type:'text',text:'look'},image,sound,video,plain]}})
  const prompt=h.agent.at(-1)!.params.prompt
  expect(prompt.map((b:any)=>b.type)).toEqual(['text','image','text',...(audio?['audio','text']:['text']),'image','text','image'])
  expect(Buffer.from(prompt[1].data,'base64').equals(encodePng(new Uint8Array(16).fill(9),2,2))).toBe(true)
  expect(prompt[2].text).toContain('`[Image #1]`')
  expect(prompt[2].text).toContain('Source path: `'+png+'`')
  const notice=prompt[audio?4:3].text
  expect(notice).toContain('`[Audio #1]`')
  expect(notice).toContain('Details: tone one.wav (0s, pcm_s16le, 8 kHz, mono, 844 B)')
  expect(notice.includes('does not accept audio input')).toBe(!audio)
  if(audio)expect(prompt[3]).toEqual({type:'audio',mimeType:'audio/wav',data:wavBytes().toString('base64')})
  const sheet=prompt.at(-3),videoNotice=prompt.at(-2).text
  expect(extractManifest(Buffer.from(sheet.data,'base64'),'image/png')).toBeUndefined()
  expect(videoNotice).toContain('`[Video #1]`')
  expect(videoNotice).toContain('- Resolution: 640x360')
  expect(videoNotice).toContain('contact-sheet preview')
  expect(prompt.at(-1)).toEqual(plain)
  await h.fromClient({id:2,method:'_session/steering',params:{sessionId:'s',prompt:[video]}})
  expect(h.agent.at(-1)!.params.prompt.map((b:any)=>b.type)).toEqual(['image','text'])
  const untouched=JSON.stringify({jsonrpc:'2.0',id:3,method:'session/prompt',params:{sessionId:'s',prompt:[plain]}})
  await h.gateway.fromClient(untouched)
  expect(h.raw.agent.at(-1)).toBe(untouched)
 }finally{rmSync(dir,{recursive:true,force:true})}
})

test('audio carriers whose file vanished fall back to the notice even on audio-capable agents',async()=>{
 const h=harness([mediaAttachmentMiddleware()])
 await h.fromClient({id:0,method:'initialize',params:{}})
 await h.fromAgent({id:0,result:{agentCapabilities:{promptCapabilities:{audio:true}}}})
 await h.fromClient({id:1,method:'session/prompt',params:{sessionId:'s',prompt:[mediaCarrier({v:1,kind:'audio',path:join(tmpdir(),'tern-missing-'+crypto.randomUUID()+'.mp3'),name:'gone.mp3'})]}})
 expect(h.agent.at(-1)!.params.prompt).toEqual([{type:'text',text:expect.stringContaining('does not accept audio input')}])
})

test('audio carriers never inline files without an audio or video extension',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'tern-media-gateway-'))
 try{
  const secret=join(dir,'secret.txt')
  writeFileSync(secret,'token')
  const h=harness([mediaAttachmentMiddleware()])
  await h.fromClient({id:0,method:'initialize',params:{}})
  await h.fromAgent({id:0,result:{agentCapabilities:{promptCapabilities:{audio:true}}}})
  await h.fromClient({id:1,method:'session/prompt',params:{sessionId:'s',prompt:[mediaCarrier({v:1,kind:'audio',path:secret,name:'secret.txt',mime:'audio/wav'})]}})
  expect(h.agent.at(-1)!.params.prompt).toEqual([{type:'text',text:expect.stringContaining('does not accept audio input')}])
 }finally{rmSync(dir,{recursive:true,force:true})}
})

function noisePng(width=160,height=160,seed=1){
 const rgba=new Uint8Array(width*height*4)
 let state=seed>>>0
 for(let i=0;i<rgba.length;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;rgba[i]=state>>>24}
 return encodePng(rgba,width,height)
}
const imageBlock=(blob:{mime:string;bytes:Uint8Array})=>({type:'image',mimeType:blob.mime,data:Buffer.from(blob.bytes).toString('base64')})
async function initializedRelay(sink:string|undefined,capabilities:object={promptCapabilities:{image:true}}){
 const h=harness([mediaAttachmentMiddleware(sink)])
 await h.fromClient({id:0,method:'initialize',params:{protocolVersion:1}})
 await h.fromAgent({id:0,result:{protocolVersion:1,agentCapabilities:capabilities}})
 return h
}

test('relay carriers restore raw and manifest images on session/prompt and _session/steering',async()=>{
 const env:NodeJS.ProcessEnv={}
 const fg=foregroundJobs(env,()=>{})
 try{
  fg.select('session')
  const relay=fg.images
  relay.select('session')
  const h=await initializedRelay(env.TERN_ORCH_JOB_SINK!)
  const raw=imageBlob(noisePng(160,160,1),'image/png')!
  const rawCarrier=relay.pack(raw)
  expect(rawCarrier).not.toBe(raw)
  expect(rawCarrier.bytes.byteLength).toBeLessThan(raw.bytes.byteLength)
  const manifest:MediaManifest={v:1,kind:'image',path:join(tmpdir(),'tern-gone-'+crypto.randomUUID()+'.png'),name:'gone.png',width:160,height:160}
  const stripped=noisePng(160,160,2)
  const manifestBlob=imageBlob(embedManifest(stripped,'image/png',manifest)!,'image/png')!
  const manifestCarrier=relay.pack(manifestBlob)
  expect(manifestCarrier).not.toBe(manifestBlob)
  const rawCarrierBlock=imageBlock(rawCarrier)
  await h.fromClient({id:1,method:'session/prompt',params:{sessionId:'session',prompt:[{type:'text',text:'look'},rawCarrierBlock]}})
  const submitted=h.agent.at(-1)!.params.prompt
  expect(submitted[1]).toEqual(imageBlock(raw))
  expect(submitted[1].data).not.toBe(rawCarrierBlock.data)
  await h.fromClient({id:2,method:'_session/steering',params:{sessionId:'session',prompt:[imageBlock(manifestCarrier)]}})
  const steered=h.agent.at(-1)!.params.prompt
  expect(steered[0]).toEqual({type:'image',mimeType:'image/png',data:Buffer.from(stripped).toString('base64')})
  expect(steered[1].text).toContain('`[Image #1]`')
  expect(steered[1].text).toContain(manifest.path)
  await h.fromClient({id:3,method:'_session/steering',params:{sessionId:'session',prompt:[rawCarrierBlock]}})
  expect(h.agent.at(-1)!.params.prompt).toEqual([imageBlock(raw)])
  await h.fromClient({id:4,method:'session/prompt',params:{sessionId:'session',prompt:[imageBlock(manifestCarrier)]}})
  const submittedManifest=h.agent.at(-1)!.params.prompt
  expect(submittedManifest[0]).toEqual({type:'image',mimeType:'image/png',data:Buffer.from(stripped).toString('base64')})
  expect(submittedManifest[1].text).toContain(manifest.path)
 }finally{await fg.close()}
},15000)

test('unresolved relay carriers reject with a JSON-RPC error and never reach the agent',async()=>{
 const env:NodeJS.ProcessEnv={}
 const fg=foregroundJobs(env,()=>{})
 try{
  fg.select('session')
  const relay=fg.images
  const h=await initializedRelay(env.TERN_ORCH_JOB_SINK!)
  const carrier=relay.pack(imageBlob(noisePng(160,160,3),'image/png')!)
  expect(carrier.bytes.byteLength).toBeLessThan(RELAY_MIN_BYTES)
  await h.fromClient({id:7,method:'session/prompt',params:{sessionId:'other',prompt:[imageBlock(carrier)]}})
  expect(h.agent.filter(message=>message.id===7)).toHaveLength(0)
  expect(h.client.at(-1)).toMatchObject({jsonrpc:'2.0',id:7,error:{code:-32603,message:'Image relay unavailable: 404'}})
 }finally{await fg.close()}
},15000)

test('advertised image limits reject oversized and excess actual images before the agent sees them',async()=>{
 const h=await initializedRelay(undefined,{_meta:{imageCapability:{maxBytes:100,maxImagesPerTurn:2}}})
 const tiny={type:'image',mimeType:'image/png',data:encodePng(new Uint8Array(4),1,1).toString('base64')}
 const big={type:'image',mimeType:'image/png',data:Buffer.alloc(101).toString('base64')}
 await h.fromClient({id:1,method:'session/prompt',params:{sessionId:'s',prompt:[big]}})
 expect(h.client.at(-1)).toMatchObject({id:1,error:{code:-32603,message:expect.stringContaining('100-byte limit')}})
 expect(h.agent.filter(message=>message.id===1)).toHaveLength(0)
 await h.fromClient({id:2,method:'session/prompt',params:{sessionId:'s',prompt:[tiny,tiny,tiny]}})
 expect(h.client.at(-1)).toMatchObject({id:2,error:{code:-32603,message:expect.stringContaining('2-image limit')}})
 expect(h.agent.filter(message=>message.id===2)).toHaveLength(0)
 const manifest:MediaManifest={v:1,kind:'image',path:join(tmpdir(),'tern-limit.png'),name:'limit.png',width:1,height:1}
 const manifestImage={type:'image',mimeType:'image/png',data:embedManifest(encodePng(new Uint8Array(4),1,1),'image/png',manifest)!.toString('base64')}
 expect(Buffer.byteLength(manifestImage.data,'base64')).toBeGreaterThan(100)
 await h.fromClient({id:3,method:'session/prompt',params:{sessionId:'s',prompt:[manifestImage]}})
 expect(h.agent.at(-1)!.id).toBe(3)
 expect(h.agent.at(-1)!.params.prompt[0]).toEqual(tiny)
 await h.fromClient({id:4,method:'session/prompt',params:{sessionId:'s',prompt:[tiny,tiny]}})
 expect(h.agent.filter(message=>message.id===4)).toHaveLength(1)
})

test('non-relay prompts stay synchronous and untouched frames pass through',()=>{
 const middleware=mediaAttachmentMiddleware()
 const message={jsonrpc:'2.0',id:1,method:'session/prompt',params:{sessionId:'s',prompt:[{type:'image',mimeType:'image/png',data:'AAAA'}]}}
 expect(middleware.onClientRequest?.(message,{} as unknown as AcpMiddlewareContext)).toBeUndefined()
})

test('steering support follows only the initialize result forwarded to Tern',async()=>{
 const supported={_meta:{steering:{supported:true}}}
 const seen:[string,boolean][]=[]
 const h=harness([{
  onInitializeResult:async result=>result.bridge?supported:undefined,
  onAgentResponse:async message=>message.id===3?{...message,result:{}}:undefined,
 }],undefined,undefined,(id,value)=>seen.push([id,value]))
 const initialize=async(id:number,result:object)=>{
  await h.fromClient({id,method:'initialize'})
  await h.fromAgent({id,result})
  await h.fromClient({id:'new',method:'session/new'})
  await h.fromAgent({id:'new',result:{sessionId:String(id)}})
 }
 await initialize(1,{agentCapabilities:{...supported,steering:true,midTurnPrompts:true}})
 expect(h.facts.capabilities.steering).toBe(true)
 await initialize(2,{bridge:true})
 expect(h.facts.capabilities.steering).toBeUndefined()
 await initialize(3,supported)
 await initialize(4,{agentInfo:{name:'Antigravity ACP Server'}})
 await initialize(5,{agentInfo:{name:'agy'},_meta:{steering:{supported:'true'}}})
 await initialize(6,supported)
 expect(seen).toEqual([['1',false],['2',true],['3',false],['4',true],['5',false],['6',true]])
})

test('only successful forwarded opens publish steering for the opened session',async()=>{
 const seen:[string,boolean][]=[]
 const h=harness([{onAgentResponse:message=>message.id===7?null:undefined}],undefined,undefined,(id,value)=>seen.push([id,value]))
 await h.fromClient({id:0,method:'initialize'})
 await h.fromAgent({id:0,result:{_meta:{steering:{supported:true}}}})
 for(const [id,method] of ['new','load','resume','fork','load','new','resume','load','fork'].entries()){
  await h.fromClient({id,method:'session/'+method,params:{sessionId:'requested'+id}})
 }
 await h.fromAgent({id:'0',result:{sessionId:'wrong'}})
 await h.fromAgent({id:3,result:{sessionId:'child'}})
 await h.fromAgent({id:0,result:{sessionId:'created'}})
 await h.fromAgent({id:1,result:{}})
 await h.fromAgent({id:2,result:{sessionId:'resumed'}})
 await h.fromAgent({id:4,error:{code:-32603,message:'failed'}})
 await h.fromAgent({id:5,result:{}})
 await h.fromClient({method:'$/cancel_request',params:{requestId:6}})
 await h.fromAgent({id:6,result:{}})
 await h.fromAgent({id:7,result:{}})
 await h.fromAgent({id:8,result:{}})
 expect(seen).toEqual([['child',true],['created',true],['requested1',true],['resumed',true]])
})

test('native steering confirms the original wake only after the matching accepted response reaches Tern',async()=>{
 const seen:[string,string,unknown][]=[]
 const h=harness([{
  onClientRequest:message=>({...message,params:{...message.params,prompt:'rewritten'}}),
  onAgentResponse:message=>message.id===9?null:undefined,
 }],undefined,(text,sessionId)=>seen.push([text,sessionId,h.client.at(-1)?.id]))
 const steer=(id:number|string,prompt:string,sessionId='s',replay=false)=>h.fromClient({id,method:'_session/steering',params:{sessionId,prompt:[{type:'text',text:prompt}],replay}})
 const question='Worker w_ab12 asks: Continue?',review='[Overseer] adjust'
 await steer(1,question)
 await steer('1',review,'other')
 expect(seen).toEqual([])
 await h.fromAgent({id:'1',result:{outcome:'startedNewTurn'}})
 await h.fromAgent({id:1,result:{outcome:'injected'}})
 await h.fromAgent({id:1,result:{outcome:'injected'}})
 expect(seen).toEqual([[review,'other','1'],[question,'s',1]])
 for(const outcome of ['queued','failed','rejected','promptRequired','cancelled',undefined]){
  await steer(2,question)
  await h.fromAgent({id:2,result:{outcome}})
 }
 await steer(3,question)
 await h.fromAgent({id:3,error:{code:-32603,message:'failed'}})
 await steer(4,question)
 await h.fromClient({method:'session/cancel',params:{sessionId:'s'}})
 await h.fromAgent({id:4,result:{outcome:'injected'}})
 await steer(5,'user follow-up')
 await steer(6,question,'s',true)
 await steer(9,question)
 for(const id of [5,6,9])await h.fromAgent({id,result:{outcome:'injected'}})
 expect(seen).toHaveLength(2)
 await h.fromClient({id:10,method:'session/prompt',params:{sessionId:'s',prompt:question}})
 expect(seen.at(-1)?.slice(0,2)).toEqual([question,'s'])
 expect(seen).toHaveLength(3)
})

test('ZCode queued steering is confirmed when the shield forwards injected',async()=>{
 const seen:string[]=[]
 const h=harness([zcodeSteeringShield()],undefined,text=>seen.push(text))
 const prompt='Worker w_ab12 asks: Continue?'
 await h.fromClient({id:1,method:'_session/steering',params:{sessionId:'s',prompt}})
 expect(seen).toEqual([])
 await h.fromAgent({id:1,result:{outcome:'queued'}})
 expect(h.client.at(-1)?.result.outcome).toBe('injected')
 expect(seen).toEqual([prompt])
})

test('gateway confirms only original wake prompt text through onPrompt after routing to the agent',async()=>{
 const seen:[string,string][]=[],routedAt:number[]=[]
 const h=harness([],undefined,(text,sessionId)=>{seen.push([text,sessionId]);routedAt.push(h.agent.length)})
 const batch='Worker w_ab12 done: built.\n\n---\n\n[Overseer] adjust'
 await h.fromClient({id:1,method:'session/prompt',params:{sessionId:'s',prompt:[{type:'text',text:batch}]}})
 await h.fromClient({id:2,method:'session/prompt',params:{sessionId:'s',prompt:'Peer message msg_abc from peer'}})
 await h.fromClient({id:3,method:'session/prompt',params:{sessionId:'s',prompt:[{type:'text',text:'Worker w_ab12 done: built.'},{type:'text',text:'[Overseer] adjust'}]}})
 expect(seen).toEqual([[batch,'s'],['Peer message msg_abc from peer','s'],['Worker w_ab12 done: built.\n[Overseer] adjust','s']])
 expect(routedAt).toEqual([1,2,3])
 await h.fromClient({id:4,method:'session/prompt',params:{sessionId:'s',prompt:[{type:'text',text:'hello world'}]}})
 await h.fromClient({id:5,method:'session/prompt',params:{sessionId:'s',prompt:[{type:'text',text:'Worker w_ab12 done: built.'},{type:'text',text:'user follow-up'}]}})
 await h.fromClient({id:6,method:'session/prompt',params:{sessionId:'s',prompt:[{type:'text',text:'  '}]}})
 await h.fromClient({id:7,method:'session/prompt',params:{prompt:[{type:'text',text:batch}]}})
 await h.fromClient({id:8,method:'_session/steering',params:{sessionId:'s',prompt:[{type:'text',text:batch}]}})
 await h.fromClient({id:9,method:'session/prompt',params:{sessionId:'s',prompt:[{type:'text',text:batch}],_meta:{replay:true}}})
 await h.fromClient({id:10,method:'session/prompt',replay:true,params:{sessionId:'s',prompt:[{type:'text',text:batch}]}})
 await h.fromClient({id:11,method:'session/load',params:{sessionId:'s'}})
 expect(seen).toHaveLength(3)
 const rewritten=harness([{onClientRequest:message=>message.method==='session/prompt'?{...message,params:{...message.params,prompt:[{type:'text',text:'rewritten user text'}]}}:undefined}],undefined,(text,sessionId)=>seen.push([text,sessionId]))
 await rewritten.fromClient({id:1,method:'session/prompt',params:{sessionId:'s',prompt:[{type:'text',text:batch}]}})
 expect(seen.at(-1)).toEqual([batch,'s'])
 expect(rewritten.agent.at(-1)!.params.prompt).toEqual([{type:'text',text:'rewritten user text'}])
 const disguised=harness([{onClientRequest:message=>message.method==='session/prompt'?{...message,params:{...message.params,prompt:[{type:'text',text:batch}]}}:undefined}],undefined,(text,sessionId)=>seen.push([text,sessionId]))
 await disguised.fromClient({id:1,method:'session/prompt',params:{sessionId:'s',prompt:[{type:'text',text:'hello world'}]}})
 expect(seen).toHaveLength(4)
 const dropped=harness([{onClientRequest:()=>null}],undefined,(text,sessionId)=>seen.push([text,sessionId]))
 await dropped.fromClient({id:1,method:'session/prompt',params:{sessionId:'s',prompt:[{type:'text',text:batch}]}})
 expect(seen).toHaveLength(4)
 expect(dropped.agent).toHaveLength(0)
})

test('foreground steering handles either selection order and resets on unmatched switches',async()=>{
 const env:NodeJS.ProcessEnv={},seen:boolean[]=[]
 const fg=foregroundJobs(env,()=>{},{mcpRelay:false,onSteering:value=>seen.push(value)})
 const post=(sessionId:string,supported:unknown)=>fetch(env.TERN_ORCH_JOB_SINK+'/steering',{method:'POST',body:JSON.stringify({sessionId,supported})})
 try{
  expect((await post('first',true)).status).toBe(204)
  expect(seen).toEqual([])
  fg.select('first')
  fg.select('first')
  expect(seen).toEqual([true])
  await post('second',true)
  await post('first',false)
  expect(seen).toEqual([true,false])
  fg.select()
  fg.select('second')
  fg.select('third')
  expect(seen).toEqual([true,false,false,true,false])
  expect((await post('third','true')).status).toBe(400)
  expect((await post('',true)).status).toBe(400)
  await post('third',true)
  fg.select('second')
  expect(seen).toEqual([true,false,false,true,false,true,false])
 }finally{await fg.close()}
})

test('foregroundJobs /prompt confirms nonempty text only for the selected session without cross-session caching',async()=>{
 const env:NodeJS.ProcessEnv={}
 const seen:[string,string][]=[]
 const fg=foregroundJobs(env,()=>{},{mcpRelay:false,onPrompt:(text,sessionId)=>seen.push([text,sessionId])})
 try{
  const sink=env.TERN_ORCH_JOB_SINK!
  const post=(body:unknown,path='')=>fetch(sink+path,{method:'POST',body:JSON.stringify(body)})
  fg.select('s')
  expect((await post({sessionId:'s',text:'Worker w_ab12 done: built.'},'/prompt')).status).toBe(204)
  expect(seen).toEqual([['Worker w_ab12 done: built.','s']])
  expect((await post({sessionId:'other',text:'[Overseer] adjust'},'/prompt')).status).toBe(204)
  expect(seen).toHaveLength(1)
  fg.select('other')
  await post({sessionId:'s',text:'[Overseer] adjust'},'/prompt')
  expect(seen).toHaveLength(1)
  await post({sessionId:'other',text:'[Overseer] adjust'},'/prompt')
  expect(seen).toEqual([['Worker w_ab12 done: built.','s'],['[Overseer] adjust','other']])
  for(const body of [{sessionId:'other',text:''},{sessionId:'other',text:'  '},{sessionId:'other'},{text:'x'},{sessionId:'',text:'x'}])
   expect((await post(body,'/prompt')).status).toBe(400)
  expect(seen).toHaveLength(2)
  expect((await fetch(sink+'/prompt')).status).toBe(404)
  expect((await post({sessionId:'other',text:'x'})).status).toBe(400)
 }finally{await fg.close()}
})

test('runAcpGateway confirms real wake prompts through the foregroundJobs loopback',async()=>{
 const env:NodeJS.ProcessEnv={}
 const seen:[string,string][]=[]
 const first=Promise.withResolvers<void>(),second=Promise.withResolvers<void>(),steering=Promise.withResolvers<void>()
 const fg=foregroundJobs(env,()=>{},{mcpRelay:false,onSteering:supported=>{if(supported)steering.resolve()},onPrompt:(text,sessionId)=>{seen.push([text,sessionId]);if(seen.length===1)first.resolve();else if(seen.length===2)second.resolve()}})
 const input=new PassThrough(),output=collect(),stderr=collect()
 let run:Promise<number>|undefined,ended=false
 const endInput=()=>{if(!ended){ended=true;input.end()}}
 const bound=<T>(promise:Promise<T>,ms:number,label:string)=>Promise.race([promise,new Promise<T>((_,reject)=>{const timer=setTimeout(()=>reject(new Error(label)),ms);timer.unref?.()})])
 try{
  fg.select('s')
  const script="const rl=require('node:readline').createInterface({input:process.stdin});const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');rl.on('line',line=>{const m=JSON.parse(line);if(m.method==='session/new')send({jsonrpc:'2.0',id:m.id,result:{sessionId:'s'}});else send({jsonrpc:'2.0',id:m.id,result:{stopReason:'end_turn'}})})"
  const childEnv:NodeJS.ProcessEnv={...process.env,TERN_ORCH_JOB_SINK:env.TERN_ORCH_JOB_SINK}
  for(const key of ['TERN_ORCH_BROKER','TERN_ORCH_CONNECTION','TERN_PANE','TERN_WINDOW_PANE','TERN_ORCH_WORKER_ID'])delete childEnv[key]
  run=runAcpGateway(agentScript(script),{input,output:output.stream,stderr:stderr.stream,env:childEnv,middleware:[{onInitializeResult:()=>({_meta:{steering:{supported:true}}})}]})
  const batch='Worker w_ab12 done: built.\n\n---\n\nWorker w_ab12 asks: Continue?'
  const write=(message:AcpMessage)=>input.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n')
  write({id:0,method:'initialize',params:{}})
  write({id:1,method:'session/new',params:{}})
  await bound(steering.promise,5000,'steering publication timed out')
  write({id:2,method:'session/prompt',params:{sessionId:'s',prompt:[{type:'text',text:batch}]}})
  await bound(first.promise,5000,'prompt confirmation timed out')
  expect(seen).toEqual([[batch,'s']])
  write({id:3,method:'session/prompt',params:{sessionId:'s',prompt:[{type:'text',text:'hello world'}]}})
  write({id:4,method:'session/prompt',params:{sessionId:'other',prompt:[{type:'text',text:batch}]}})
  write({id:5,method:'session/prompt',params:{sessionId:'s',prompt:[{type:'text',text:'[Overseer] adjust'}]}})
  await bound(second.promise,5000,'prompt confirmation timed out')
  expect(seen).toEqual([[batch,'s'],['[Overseer] adjust','s']])
  endInput()
  expect(await bound(run!,10000,'gateway run timed out')).toBe(0)
  const lines=output.lines()
  for(const id of [2,3,4,5])expect(lines.some(message=>message.id===id)).toBe(true)
  expect(lines.find(message=>message.id===2)?.result).toEqual({stopReason:'end_turn'})
  expect(seen).toEqual([[batch,'s'],['[Overseer] adjust','s']])
 }finally{
  endInput()
  if(run)await Promise.race([run.catch(()=>{}),new Promise(resolve=>{const timer=setTimeout(resolve,8000);timer.unref?.()})])
  await fg.close()
 }
},30000)
