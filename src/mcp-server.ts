import {readFileSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'
export interface McpEnv{TERN_ORCH_BROKER?:string;TERN_ORCH_WORKER_ID?:string;TERN_ORCH_DISPATCH_ID?:string;TERN_PANE?:string;TERN_WINDOW_PANE?:string;TERN_WINDOW_KEY?:string;[k:string]:any}
const workerTools=['report_done','ask_coordinator','report_progress']
const coordTools=['list_agents','delegate_task','send_to_worker','reply_to_worker','read_worker','answer_worker','stop_worker','wait_for_workers','handoff_session','read_handoff']
export function roleFor(env:McpEnv=process.env){return env.TERN_ORCH_WORKER_ID?'worker':'coordinator'}
function obj(properties:any={},required:string[]=[]){return{type:'object',properties,required,additionalProperties:false}}
const str=(description:string,extra:any={})=>({type:'string',description,...extra})
const bool=(description:string)=>({type:'boolean',description})
const num=(description:string)=>({type:'number',description})
export const schemas:Record<string,any>={
 report_done:obj({outcome:{type:'string',enum:['done','succeeded','failed','stopped'],description:'Terminal outcome for the active dispatch. succeeded is an alias for done.'},subject:str('Short outcome subject'),summary:str('Result summary in 3–5 sentences and at most 800 characters'),files_modified:{type:'array',items:{type:'string'},description:'Files modified'},report_path:str('Optional full report path'),dispatch_id:str('Current dispatch ID from the task prompt. Pass it explicitly for follow-ups.')},['outcome','subject','summary']),
 ask_coordinator:obj({question:str('Question that blocks this worker until the coordinator answers'),options:{type:'array',items:{type:'string'},description:'Optional answer choices'},dispatch_id:str('Optional dispatch id')},['question']),
 report_progress:obj({text:str('Brief progress update'),dispatch_id:str('Optional dispatch id')},['text']),
 list_agents:obj({refresh:bool('Probe ready ACP agents for their current models and efforts'),agent:str('Optional ACP agent ID to list or probe')}),
 delegate_task:obj({task:str('Task to delegate to a live worker agent'),name:str('Short readable worker name'),agent:str('Tern ACP agent ID. If omitted, use the unique ready agent matching the model, or default to codex.'),model:str('Model ID or name advertised by list_agents'),effort:str('Reasoning effort advertised by list_agents'),mode:{type:'string',enum:['full-access','auto','agent','read-only'],default:'full-access',description:'Defaults to full-access. Use auto or agent for interactive approvals, or read-only for strict workspace inspection.'},cwd:str('Working directory; defaults to the coordinator cwd'),isolation:{type:'string',enum:['current','worktree'],description:'Run in current directory or isolated git worktree'},pane:str('Tern pane'),wait:bool('Omit or leave false for asynchronous delegation. Set true only if the user explicitly asks to wait or the harness cannot end the turn for async wakes.'),timeout_ms:num('Maximum milliseconds to wait. Omit for asynchronous delegation.'),client_request_id:str('Idempotency key for safe retries')},['task']),
 send_to_worker:obj({worker_id:str('Worker id'),task:str('Follow-up task'),mode:{type:'string',enum:['queue','steer','interrupt'],default:'queue',description:'Queue coalesces follow-ups into the next turn. Steer delivers mid-turn when supported and queues otherwise. Interrupt cancels the current turn before delivery.'}},['worker_id','task']),
 reply_to_worker:obj({worker_id:str('Worker id'),question_id:str('Question id from the worker'),answer:str('Answer to deliver')},['question_id','answer']),
 read_worker:obj({worker_id:str('Worker id'),view:{type:'string',enum:['summary','transcript','tools'],default:'summary',description:'Worker summary, plain-text transcript, or tool history'},offset:{type:'integer',minimum:0,default:0,description:'Use next_offset for the next page. Counts UTF-16 code units in transcript view and rows in tools view.'}},['worker_id']),
 answer_worker:obj({question_id:str('Question id'),answer:str('Answer to deliver'),worker_id:str('Optional worker id')},['question_id','answer']),
 stop_worker:obj({worker_id:str('Worker id'),close:bool('Close the worker process entirely rather than only cancelling the active turn')},['worker_id']),
 wait_for_workers:obj({worker_ids:{type:'array',items:{type:'string'},description:'Worker IDs. Defaults to active and recent workers in this pane.'},mode:{type:'string',enum:['all','any'],default:'all',description:'Return when all targets settle, or when any target settles.'},timeout_ms:{type:'number',default:120000,description:'Milliseconds to wait, clamped to 100–300000.'}}),
 handoff_session:obj({agent:str('Target agent ID: codex, claude, copilot, agy, omp, or a custom Tern ACP agent'),model:str('Optional target model ID, e.g. gpt-6.2-sol'),effort:{type:'string',enum:['auto','minimal','low','medium','high','xhigh','max','off'],description:'Optional reasoning/thinking effort'},mode:{type:'string',enum:['full-access','auto','agent','read-only'],description:'Optional ACP permission mode for the target tab'},placement:{type:'string',enum:['tab','split'],default:'tab',description:'Open the target agent in a new Tern tab (default) or split'},brief:str('Optional concise departing notes (decisions made, open risks) to include ahead of transcript history'),next_step:str('Optional instruction for what the target agent should do next'),transfer_workers:bool('Move active and recent orchestration workers from this pane to the new tab tray (default true)')},['agent']),
 read_handoff:obj({handoff_id:str('Handoff ID from a [Tern Handoff ...] header'),offset:{type:'integer',minimum:0,default:0,description:'Use next_offset to read the next page of the saved full transcript'}},['handoff_id'])
}
const descriptions:Record<string,string>={
 list_agents:'List external Tern ACP agents, their readiness, discovered models and efforts, and worker sessions.',
 delegate_task:'Delegate asynchronously to an external Tern ACP agent and return immediately so the user can keep chatting. Completions wake this chat automatically. Prefer native subagents when available, unless the user asks for a specific external agent or provider, a model not offered natively, or Tern orchestration. Omit wait or leave it false unless the user asks to wait or your harness cannot end a turn for async wakes. Defaults to full-access, with auto or agent for interactive approvals and read-only for inspection.',
 read_worker:'Read a compact worker summary, a page of plain-text transcript, or a page of tool history.',
 wait_for_workers:'Wait for workers to settle and return compact summaries. Use only if the user explicitly asks you to wait or your harness cannot end a turn for async wakes.',
 handoff_session:'Hand off this session to another Tern agent/model in a new tab (or split) with a budgeted transcript, full saved transcript file, live git state, and optional transfer of active workers.',
 read_handoff:'Read pages of a saved full handoff transcript by handoff_id.'
}
export function toolsFor(role:string){const names=role==='worker'?workerTools:coordTools;return names.map(name=>({name,description:descriptions[name]??`tern-orchestration ${name}`,inputSchema:schemas[name]}))}
export function defaultBrokerPath(){return process.platform==='win32'?join(process.env.LOCALAPPDATA??join(homedir(),'AppData','Local'),'Tern','plugin-data','tern-orchestration','broker.json'):join(homedir(),'.local','share','tern','plugin-data','tern-orchestration','broker.json')}
export function brokerInfo(env:McpEnv=process.env){const p=env.TERN_ORCH_BROKER??defaultBrokerPath();if(!existsSync(p))throw new Error(`broker info not found at ${p}`);return JSON.parse(readFileSync(p,'utf8'))}
async function api(env:McpEnv,path:string,body:any={},method='POST'){
 const b=brokerInfo(env)
 const r=await fetch(b.url+path,{method,headers:{'content-type':'application/json',authorization:`Bearer ${b.token}`},body:method==='GET'?undefined:JSON.stringify(body)})
 if(!r.ok){
  const raw=await r.text()
  let message=raw
  try{const error=JSON.parse(raw)?.error;if(typeof error==='string')message=error}catch{}
  throw new Error(message)
 }
 return r.json()
}
export async function callTool(name:string,args:any,env:McpEnv=process.env){
 const role=roleFor(env),allowed=role==='worker'?workerTools:coordTools;if(!allowed.includes(name))throw new Error(`tool ${name} is not available in ${role} role`)
 if(role==='worker'){
  const worker_id=env.TERN_ORCH_WORKER_ID,dispatch_id=args.dispatch_id
  if(name==='report_done')return api(env,'/api/worker/report',{worker_id,dispatch_id,report:args})
  if(name==='report_progress')return api(env,'/api/worker/progress',{worker_id,dispatch_id,...args})
  return api(env,'/api/worker/ask',{worker_id,dispatch_id,...args})
 }
 if(name==='list_agents'){
  const query=new URLSearchParams()
  if(args.refresh===true)query.set('refresh','1')
  if(args.agent)query.set('agent',args.agent)
  return api(env,`/api/agents?${query}`,{},'GET')
 }
 if(name==='delegate_task'){const r:any=await api(env,'/api/delegate',{...args,pane:args.pane??env.TERN_PANE??env.TERN_WINDOW_PANE,window_key:env.TERN_WINDOW_KEY??'',cwd:args.cwd??process.cwd()});if(!r.result&&!r.error)r.next='Worker spawned as a live agent card in your Tern tray. End your turn so the user can keep chatting. Completion will wake this chat automatically.';return r}
 if(name==='send_to_worker')return api(env,`/api/workers/${args.worker_id}/followup`,args)
 if(name==='reply_to_worker')return api(env,`/api/workers/${args.worker_id??'x'}/reply`,args)
 if(name==='answer_worker')return api(env,`/api/workers/${args.worker_id??'x'}/reply`,{question_id:args.question_id,answer:args.answer})
 if(name==='read_worker'){
  const query=new URLSearchParams({view:args.view??'summary',offset:String(args.offset??0)})
  return api(env,`/api/workers/${args.worker_id}/read?${query}`,{},'GET')
 }
 if(name==='stop_worker')return api(env,`/api/workers/${args.worker_id}/stop`,{close:args.close})
 if(name==='wait_for_workers')return api(env,'/api/wait',{...args,pane:env.TERN_PANE??env.TERN_WINDOW_PANE,window_key:env.TERN_WINDOW_KEY})
 if(name==='handoff_session')return api(env,'/api/handoff',{...args,pane:env.TERN_PANE??env.TERN_WINDOW_PANE,window_key:env.TERN_WINDOW_KEY??'',cwd:process.cwd()})
 if(name==='read_handoff'){
  const query=new URLSearchParams({offset:String(args.offset??0)})
  return api(env,`/api/handoffs/${encodeURIComponent(args.handoff_id)}/read?${query}`,{},'GET')
 }
}
function result(x:any,compact=false){return{content:[{type:'text',text:typeof x==='string'?x:JSON.stringify(x,null,compact?0:2)}]}}
export async function serveMcp(env:McpEnv=process.env){
 async function respond(m:any){
  try{
   let res={}
   if(m.method==='initialize')res={protocolVersion:m.params?.protocolVersion??'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'tern-orchestration',version:'0.1.0'}}
   else if(m.method==='tools/list')res={tools:toolsFor(roleFor(env))}
   else if(m.method==='tools/call'){
    const {name,arguments:args}=m.params
    res=result(await callTool(name,args??{},env),name==='read_worker'||name==='list_agents'||name==='wait_for_workers'||name==='read_handoff')
   }
   process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:res})+'\n')
  }catch(e){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,error:{code:-32000,message:e instanceof Error?e.message:String(e)}})+'\n')}
 }
 let buf=''
 process.stdin.on('data',d=>{
  buf+=d.toString()
  let i
  while((i=buf.indexOf('\n'))>=0){
   const line=buf.slice(0,i).trim()
   buf=buf.slice(i+1)
   if(!line)continue
   let m:any
   try{m=JSON.parse(line)}catch{continue}
   if(m?.id!==undefined)void respond(m)
  }
 })
}
