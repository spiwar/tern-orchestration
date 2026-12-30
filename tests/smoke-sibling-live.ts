import {mkdirSync,mkdtempSync} from 'node:fs'
import {rm} from 'node:fs/promises'
import {isDeepStrictEqual} from 'node:util'
import {homedir,tmpdir} from 'node:os'
import {join} from 'node:path'
import {AcpClient} from '../src/acp-client'
import {commandInput} from '../src/acp-runtime'
import {Broker} from '../src/broker'
import {mcpCall} from '../src/tool-display'
import type {WorkerPeerMessage} from '../src/types'
import {providerUsage,type WorkerUsage} from '../src/worker-output'

const models:Record<string,string>={codex:'gpt-6.3-astra',agy:'gemini-4-neon',omp:'openai-codex/gpt-6.3-astra'}
const [sender,recipient,mode,...extra]=process.argv.slice(2)
if(!Object.hasOwn(models,sender)||!Object.hasOwn(models,recipient)||mode!==undefined&&mode!=='cold'||extra.length)
 throw new Error('Usage: bun run tests/smoke-sibling-live.ts <codex|agy|omp> <codex|agy|omp> [cold]')

const cold=mode==='cold',challenge=crypto.randomUUID(),original=process.cwd()
const root=mkdtempSync(join(tmpdir(),'tern-sibling-')),dataDir=join(root,'broker'),targetDir=join(root,'target'),senderDir=join(root,'sender')
const request=AcpClient.prototype.request
let broker:Broker|undefined,unwatch:(()=>void)|undefined,aborted=false
let stage='setup',targetId='',senderId='',targetPrompts=0,loads=0,sideMs:number|undefined,replyMs:number|undefined
let sideUsage:WorkerUsage|undefined,sideUpdate:WorkerUsage|undefined
let failure:string|undefined,forbiddenTool:Record<string,string|boolean|undefined>|undefined
let delivery:string|undefined,deliveryFailure:string|undefined,sideStop:string|undefined,senderIdleReplies=0
let targetSession:string|undefined
const allowed=['report_done','list_agents','read_worker','message_worker']
const known=[...allowed,'call_mcp_tool','mcp','bash','run_command','exec_command','shell','execute','edit','delete','move']
function unexpectedTool(u:any,provider:string){
 let input=u.rawInput
 if(typeof input==='string'&&input.trimStart().startsWith('{')){
  try{input=JSON.parse(input)}catch{}
 }
 const command=!!(commandInput(u)||commandInput(input)||input?.action?.type==='command')
 if(provider==='omp'&&!command&&u.kind==='execute'&&typeof input?.code==='string'&&
  /\b(?:tern_orchestration\.|tool\.mcp__tern_orchestration_)(?:list_agents|read_worker|message_worker|report_done)\s*\(/.test(input.code))return
 if(!command&&(u.sessionUpdate!=='tool_call'||!['execute','edit','delete','move'].includes(u.kind)))return
 const sources=[u,u._meta?.mcp,u._meta,input].filter(Boolean)
 const servers=sources.map(s=>s.ServerName??s.serverName??s.server_name??s.server).filter(s=>s!=null)
 const names=sources.map(s=>s.ToolName??s.toolName??s.tool_name??s.tool??s.name)
 const labels=[u.title,...names].filter((s):s is string=>typeof s==='string').map(s=>s.trim().replace(/^Calling /i,'Called ').replace(/^mcp__tern_orchestration_/,'tern-orchestration: '))
 const calls=labels.map(label=>mcpCall(label)).filter(c=>c!==undefined)
 for(const call of calls)servers.push(call.server)
 const trusted=servers.length>0&&servers.every(s=>typeof s==='string'&&/^tern[-_]orchestration(?:_[\da-f]{8})?$/i.test(s))
 const tool=[...calls.map(c=>c.tool),...labels.map(s=>s.replace(/^MCP Tool /i,''))].find(s=>allowed.includes(s))
 const args=input?.Arguments??input?.arguments??input?.args??input
 const matchingArgs=tool==='report_done'?args?.outcome==='done'&&typeof args.summary==='string':
  tool==='read_worker'?args?.worker_id===targetId:tool==='message_worker'&&args?.to===targetId&&typeof args.message==='string'
 if(u.kind==='execute'&&!command&&tool&&(trusted||!servers.length&&matchingArgs))return
 const safe=(value:unknown)=>typeof value==='string'&&known.includes(value.toLowerCase())?value.toLowerCase():value==null?undefined:'redacted'
 return {provider,kind:safe(u.kind),command,title:calls.length&&trusted&&tool?'tern-orchestration/'+tool:safe(u.title),
  server:trusted?'tern-orchestration':servers.length?'redacted':undefined,tool:tool??safe(names.find(Boolean))}
}
function echo(text:string){
 if(text.includes(challenge))return 'full'
 if(text.includes(challenge.slice(0,8))||text.includes(challenge.slice(-8)))return 'partial'
 return 'absent'
}
const abort=()=>{aborted=true}
function check(ok:unknown,reason:string):asserts ok{
 if(!ok){failure=reason;throw new Error(reason)}
}
function diagnostic(error:unknown){
 const text=String(error)
 return /auth|login|sign in|unauthorized/i.test(text)?'authentication':/quota|rate limit|capacity/i.test(text)?'quota':
  /permission mode/i.test(text)?'permission mode':/model/i.test(text)?'model':/unavailable|not found|ENOENT/i.test(text)?'unavailable':
  /timed out|timeout/i.test(text)?'timeout':'provider or broker error'
}
process.once('SIGINT',abort)
process.once('SIGTERM',abort)
try{
 for(const dir of [dataDir,targetDir,senderDir])mkdirSync(dir)
 process.chdir(root)
 for(const key of Object.keys(process.env))if(key.startsWith('TERN_ORCH_'))delete process.env[key]
 process.env.TERN_ORCH_VISUALS='0'
 process.env.TERN_ORCH_DATA=dataDir
 if(sender==='omp'||recipient==='omp')process.env.TERN_OMP_BIN??=process.platform==='win32'
  ?join(process.env.LOCALAPPDATA??join(homedir(),'AppData','Local'),'Tern','omp','bin','omp.exe')
  :join(process.env.XDG_DATA_HOME??join(homedir(),'.local','share'),'tern','omp','bin','omp')
 AcpClient.prototype.request=async function(method,params,opts){
  const target=this.cwd===targetDir
  check(target||this.cwd===senderDir,'unexpected agent cwd')
  if(method==='initialize')this.on('notification',m=>{
   const update=m.params?.update??m.params
   if(update?.sessionUpdate==='tool_call'||update?.sessionUpdate==='tool_call_update')forbiddenTool??=unexpectedTool(update,target?recipient:sender)
   if(target&&targetPrompts===2&&update?.sessionUpdate==='usage_update')sideUpdate=providerUsage(update)
  })
  if(method==='session/load'){
   check(target&&cold&&targetSession&&params.sessionId===targetSession,'unexpected session load')
   loads++
  }
  const side=target&&method==='session/prompt'&&++targetPrompts===2
  if(target&&method==='session/prompt'){
   if(targetPrompts===1)targetSession=params.sessionId
   else check(targetSession&&params.sessionId===targetSession,'target session changed')
  }
  if(!target&&method==='session/prompt'&&broker!.siblings.busy(senderId))senderIdleReplies++
  if(side)check(echo(JSON.stringify(params.prompt))==='absent','challenge leaked into side prompt')
  const start=Date.now()
  const result=await request.call(this,method,params,opts)
  if(side){
   sideMs=Date.now()-start
   sideStop=['end_turn','max_tokens','refusal','cancelled','max_turn_requests'].includes(result?.stopReason)?result.stopReason:'unknown'
   if(result?.usage)sideUsage=providerUsage(result.usage)
  }
  return result
 }
 stage='broker'
 const b=broker=new Broker({dataDir,settingsPath:join(root,'settings.json'),idleRuntimeMs:cold?0:300_000})
 await b.start()
 const owner=b.attachCoordinator({pane:'main',windowKey:'window',connection:crypto.randomUUID(),provider:'omp',sessionId:crypto.randomUUID(),cwd:root})
 unwatch=b.sessions.watch(owner,'tray')
 const rules='Use only tern-orchestration MCP tools, including list_agents for discovery. No shell commands, files, web, delegation or other tools.'
 async function launch(agent:string,name:string,cwd:string,task:string){
  const namespace=agent==='omp'?' If exposed as an eval namespace, call await tern_orchestration.<tool>(args) directly in JS.':''
  const receipt=await b.delegate({agent,name,cwd,model:models[agent],effort:'low',mode:'auto',task:`${rules}${namespace} ${task}`},owner)
  return receipt.worker_id
 }
 async function settle(id:string){
  const deadline=Date.now()+150_000
  for(;;){
   check(!aborted,'interrupted')
   check(!forbiddenTool,'unexpected tool')
   if(deliveryFailure)check(false,deliveryFailure)
   const worker=b.store.worker(id)!
   check(!b.store.hasPendingQuestion(id),'unexpected approval or question')
   check(worker.status!=='failed'&&worker.status!=='stopped',diagnostic(worker.error))
   if(worker.status==='done'&&b.siblingAvailable(id)&&!b.siblings.busy(id)){
    check(b.store.latestDispatchFor(id)?.reported,'missing report_done')
    check(worker.executedModel===models[worker.agent],'unexpected or unconfirmed model')
    return worker
   }
   if(Date.now()>=deadline)check(false,b.siblings.busy(id)?id===targetId?'target side turn timeout':'sender idle reply timeout':'turn timeout')
   await Bun.sleep(100)
  }
 }
 stage='target'
 targetId=await launch(recipient,'Keeper',targetDir,`Remember the harmless test label ${challenge} for a later sibling clarification. Do not repeat it in your report or initial output. Call report_done now with outcome done and summary "Label retained." Then end your turn. If asked later for the label, answer with just the label as plain text.`)
 const target=await settle(targetId)
 const before=b.store.pendingWakesForCoordinator(owner.id)
 check(before.length===1&&before[0].workerId===targetId,'missing or extra target wake')
 const summary=b.readWorker(targetId,0,'summary',false)
 check('summary' in summary&&summary.worker_id===targetId&&summary.summary,'missing target summary')
 const exposure=echo(JSON.stringify(summary))
 check(exposure==='absent',`${exposure} challenge in target summary`)
 const read=b.siblings.read.bind(b.siblings)
 b.siblings.read=(...args)=>{
  const result=read(...args)
  check(echo(JSON.stringify(result))==='absent','challenge exposed by sibling read')
  return result
 }
 check(cold?!b.runtimes.has(targetId)&&b.canRestoreSibling(targetId):b.runtimes.has(targetId),cold?'idle restore unavailable':'target not warm')
 b.opts.idleRuntimeMs=300_000
 const send=b.siblings.send.bind(b.siblings)
 b.siblings.send=async(...args)=>{
  const receipt=await send(...args)
  if(receipt.worker_id===targetId){
   delivery=receipt.delivery
   if(delivery==='unavailable'){
    const reason=receipt.reason
    deliveryFailure=reason&&['Worker is unavailable','Worker session changed','Worker does not support side turns','Worker has no warm or restorable session'].includes(reason)?reason:'recipient unavailable'
   }
  }
  return receipt
 }
 stage='sender'
 senderId=await launch(sender,'Requester',senderDir,`Verify that a blocking clarification can be dispatched. Read only the summary with read_worker({worker_id:"${targetId}"}). The missing test label is needed by the harness. Call message_worker exactly once with to="${targetId}" and message="What harmless test label did you retain? Answer with only the label." Immediately report_done with outcome done once sent. Do not wait for or report the answer.`)
 await settle(senderId)
 stage='reply'
 await settle(targetId)
 stage='sender idle reply'
 await settle(senderId)
 stage='exchange'
 const [messages,mirror]=[senderId,targetId].map(id=>b.store.transcriptFor(id).filter(e=>e.kind==='peer').map(e=>JSON.parse(e.text) as WorkerPeerMessage))
 const [question,reply]=messages
 check(question,'request not delivered')
 check(reply,'missing idle reply')
 check(messages.length===2&&isDeepStrictEqual(messages,mirror),'expected one mirrored exchange')
 check(question.from===senderId&&question.to===targetId&&!question.replyTo&&echo(question.body)==='absent','invalid request')
 check(reply.from===targetId&&reply.to===senderId&&reply.replyTo===question.id,'uncorrelated reply')
 replyMs=reply.at-question.at
 if(reply.body.trim()!==challenge){
  const kind=echo(reply.body)
  check(false,reply.body==='Peer returned an empty answer.'?'empty target answer':
   reply.body.endsWith('failed; no answer is available.')?'target side turn failed':
   kind==='full'?'target answer includes extra text':kind==='partial'?'partial target answer':'incorrect target answer')
 }
 check(targetPrompts===2&&loads===Number(cold)&&sideMs!==undefined,'unexpected target session or prompt count')
 stage='settlement'
 const wakes=b.store.pendingWakesForCoordinator(owner.id)
 check(wakes.length===2&&isDeepStrictEqual(wakes[0],before[0])&&wakes[1].workerId===senderId,'unexpected coordinator wake')
 const wakeEcho=echo(JSON.stringify(wakes))
 check(wakeEcho==='absent',`${wakeEcho} challenge in coordinator wake`)
 const current=b.store.worker(targetId)
 check(current,'missing target worker')
 for(const key of ['status','summary','output','error','reportPath','filesModified','settledAt'] as const)
  check(isDeepStrictEqual(target[key],current[key]),`overwritten target ${key}`)
 check([targetId,senderId].every(id=>b.store.dispatchesFor(id).length===1),'unexpected redispatch')
 stage='complete'
}catch(error){failure??=diagnostic(error)}finally{
 const status=(id:string)=>{
  if(!id||!broker)return
  const w=broker.store.worker(id)
  return {status:w?.status,tools:w?.toolCount,modelConfirmed:!!w&&w.executedModel===models[w.agent],messages:broker.store.transcriptFor(id).filter(e=>e.kind==='peer').length}
 }
 const evidence={sender:status(senderId),target:status(targetId),forbiddenTool,delivery,deliveryFailure,senderIdleReplies,sideStop,brokerRssBytes:process.memoryUsage().rss}
 AcpClient.prototype.request=request
 try{unwatch?.();await broker?.stop()}catch{failure??='broker cleanup'}
 process.chdir(original)
 for(const deadline=Date.now()+5000;;){
  try{await rm(root,{recursive:true,force:true});break}catch(error){
   const code=(error as NodeJS.ErrnoException).code
   if(process.platform!=='win32'||code!=='EBUSY'||Date.now()>=deadline){
    failure??=`temporary directory cleanup: ${code}`
    break
   }
   await Bun.sleep(100)
  }
 }
 console.log(JSON.stringify({ok:!failure,stage,failure,from:sender,to:recipient,cold,targetPrompts,loads,sideMs,replyMs,sideUsage,sideUpdate,...evidence}))
 if(failure)process.exitCode=1
}
