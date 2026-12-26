import {randomUUID} from 'node:crypto'
import {readFileSync,readdirSync,realpathSync,statSync} from 'node:fs'
import {homedir} from 'node:os'
import {extname,isAbsolute,join,relative,sep,win32} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'

interface BrokerInfo {url:string; token:string}
interface Binding {id:string; pane:string; windowKey:string; connection:string; provider:string; sessionId?:string; generation:number; readOnly:boolean}
interface Access {broker:BrokerInfo; binding?:Binding}
interface Registration extends Access {binding:Binding}
type Request=(path:string,payload?:unknown,signal?:AbortSignal)=>Promise<any>
interface Worker {
 id?:string
 name:string
 agent:string
 model?:string
 effort?:string
 status:string
 elapsedMs:number
 activityAt?:number
 toolCount:number
 summary?:string
 error?:string
}
interface Wake {id:string; kind:string; text:string; workerId?:string; questionId?:string; coordinatorId?:string; generation?:number}
interface Receipt {wake:Wake; worker?:Worker}
type StreamEvent=
 | {type:'snapshot'; workers:Worker[]; wakes:Wake[]; binding?:Binding}
 | {type:'update'; workers:Worker[]; binding?:Binding}
 | ({type:'wake_coordinator'}&Receipt)
 | {type:'cancel_wake'; wake:Pick<Wake,'id'|'coordinatorId'|'generation'>}
 | {type:'ping'}
interface Context {
 agent?:{kind:'main'|'sub'}
 cwd?:string
 model?:{id?:string; name?:string}
 sessionManager?:{
  getSessionFile():string|undefined
  getSessionId():string
 }
 isIdle():boolean
 ui:{
  setWidget(id:string,lines:string[]|undefined,options:{placement:'belowEditor'}):void
  notify(message:string,level:'info'):void
 }
}

const extensionId='tern-orchestration'
const receiptType='tern-orch-receipt'
const defaultBrokerPath=()=>process.platform==='win32'
 ?join(process.env.LOCALAPPDATA??join(homedir(),'AppData','Local'),'Tern','plugin-data',extensionId,'broker.json')
 :join(homedir(),'.local','share','tern','plugin-data',extensionId,'broker.json')

function readBroker(path:string):BrokerInfo|undefined{
 try{
  const broker=JSON.parse(readFileSync(path,'utf8'))
  if(typeof broker?.url==='string'&&broker.url&&typeof broker.token==='string'&&broker.token)return broker
 }catch{}
}

function oneLine(text:string,limit=140){
 const line=text.replace(/\s+/g,' ').replace(/\p{Cc}/gu,'').trim()
 const characters=Array.from(line)
 return characters.length>limit?characters.slice(0,limit-1).join('')+'…':line
}

function emojiGuidance(dir=process.env.TERN_EMOJI_PACK){
 if(!dir||!isAbsolute(dir))return
 try{
  const root=realpathSync.native(dir)
  const image=/\.(?:webp|png|svg|jpe?g|gif)$/i
  const entries=new Map<string,string>(),claimed=new Set<string>()
  function local(file:string){
   if(win32.isAbsolute(file)||file.includes(':')||file.split(/[\\/]/).includes('..'))return
   try{
    const path=realpathSync.native(join(root,file)),key=relative(root,path)
    if(sep==='/'&&path.includes('\\'))return
    if(key&&key!=='..'&&!key.startsWith('..'+sep)&&!isAbsolute(key)&&statSync(path).isFile())return path
   }catch{}
  }
  function add(name:string,file:unknown,meaning?:unknown,fallback=false){
   if(entries.size>=32||entries.has(name)||!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(name)||typeof file!=='string'||!image.test(file))return
   const path=local(file)
   if(!path||!image.test(path)||fallback&&claimed.has(path))return
   const hint=typeof meaning==='string'?oneLine(meaning,80):''
   entries.set(name,':'+name+':'+(hint?' ('+hint+')':''))
   claimed.add(path)
  }
  const manifest=local('emojis.json')
  if(manifest)try{
   const data=JSON.parse(readFileSync(manifest,'utf8'))
   if(data&&typeof data==='object'&&!Array.isArray(data))for(const name of Object.keys(data))add(name,data[name]?.file,data[name]?.meaning)
  }catch{}
  for(const file of readdirSync(root).sort())if(image.test(file))add(file.slice(0,-extname(file).length).toLowerCase(),file,undefined,true)
  if(entries.size)return 'Custom chat emojis (use in prose when the vibe fits): '+[...entries.values()].join(', ')
 }catch{}
}

function component(text:string,limit=140){
 const lines=[oneLine(text,limit)]
 return {render:()=>lines,invalidate(){},isTranscriptBlockCompact:()=>true}
}

export function wrappedReceipt(content:string){
 const payload=Buffer.from(content,'utf8').toString('base64url')
 return {
  render(width:number){
   const size=Math.max(16,Math.floor(Number.isFinite(width)&&width>0?width:80))
   const lines=['[tern-orch-b64]']
   for(let i=0;i<payload.length;i+=size)lines.push(payload.slice(i,i+size))
   lines.push('[/tern-orch-b64]')
   return lines
  },
  invalidate(){},
  isTranscriptBlockCompact:()=>true,
 }
}

function workerLabel(worker:Pick<Worker,'name'|'agent'|'model'|'status'>){
 return [worker.name,worker.agent,worker.model??'default model',worker.status].join(' · ')
}

function toolCount(count:number){return count===1?'1 tool':count+' tools'}

function toolLine(...parts:(string|undefined)[]){
 return component(parts.filter(Boolean).join(' · '))
}

function preview(text?:string){
 return typeof text==='string'?oneLine(text,80):undefined
}

function modelLabel(model?:string,effort?:string){
 if(typeof model!=='string')return
 const words=model.replace(/^.*[/\\]/,'').trim().replace(/(?<=\d)[-_](?=\d)/g,'.').split(/[-_\s]+/)
 while(words.length>1){
  const last=words.at(-1)!.toLowerCase()
  if(last!==effort?.toLowerCase()&&!/^(low|medium|high|xhigh|max|minimal|auto|off)$/.test(last))break
  words.pop()
 }
 return words.map(word=>/^(gpt|swe|glm)$/i.test(word)?word.toUpperCase():word.charAt(0).toUpperCase()+word.slice(1))
  .join(' ').replace(/\b(GPT|SWE|GLM) (?=\d)/g,'$1-')
}

function quantity(count:number|undefined,noun:string){
 if(count!=null)return count+' '+noun+(count===1?'':'s')
}

function peerLine(content:string){
 const text=content.replace(/\r?\n\r?\n(?:Reply with message_session\(\{[^\r\n]*\}\) only if a substantive answer is needed — do not send courtesy acknowledgments|Final message in this thread \(exchange limit reached\); do not reply)\.\s*$/,'')
 const header=text.match(/^Peer message msg_[\w-]+ \(thread thr_[\w-]+, (\d+)\/\d+\) from (.+?) \([^(),\r\n]+?(?: · (.+?))?(?:, .+)?\):\s*/)
 if(!header)return text.replace(/^(Peer message msg_[\w-]+) \(thread thr_[\w-]+, \d+\/\d+\)/,'$1')
 const [,hop,sender,model]=header
 const label=[sender+(Number(hop)>1?' replied':' messaged'),modelLabel(model)].filter(Boolean).join(' · ')
 return label+' — '+text.slice(header[0].length)
}

function elapsed(ms:number){
 const seconds=Math.max(0,Math.round(ms/1000))
 if(seconds<60)return seconds+'s'
 return Math.floor(seconds/60)+'m '+seconds%60+'s'
}

function workerReceipt(content:string,worker?:Worker){
 const metadata=worker?[worker.model??worker.agent,worker.elapsedMs!=null?elapsed(worker.elapsedMs):undefined,
  worker.toolCount!=null?toolCount(worker.toolCount):undefined].filter(Boolean).join(' · '):''
 const asked=content.match(/^Worker (w_[\w-]+) asks:\s*/)
 if(asked){
  const question=content.slice(asked[0].length).replace(/\s+Use reply_to_worker\("[\w-]+",\s*answer\)\.?\s*$/,'')
  const label=['? '+(worker?.name||asked[1])+' asked',metadata].filter(Boolean).join(' · ')
  return component(label+' — '+question,Infinity)
 }
 if(!worker)return component(content)
 const failed=worker.status==='failed'||worker.status==='stopped'
 const icon=failed?'▲':'✓'
 const status=failed?worker.status:'finished'
 const summary=worker.summary??worker.error
 return component(icon+' '+worker.name+' '+status+' · '+metadata+(summary?' — '+summary:''))
}

function currentWorkers(workers:Worker[]){
 const active=workers.filter(worker=>worker.status==='running'||worker.status==='queued')
 const recent=workers.filter(worker=>worker.status!=='running'&&worker.status!=='queued')
  .sort((a,b)=>(b.activityAt??0)-(a.activityAt??0)).slice(0,10)
 return [...active,...recent]
}

function query(values:Record<string,string>){return new URLSearchParams(values).toString()}

function sessionIdentity(ctx:Context){
 const file=ctx.sessionManager?.getSessionFile()
 return file&&isAbsolute(file)?file:ctx.sessionManager?.getSessionId()||undefined
}

function contextModel(ctx?:Context){
 const raw=ctx?.model?.name??ctx?.model?.id
 return typeof raw==='string'?raw.trim()||undefined:undefined
}


async function untilAborted<T>(pending:Promise<T>,signal:AbortSignal){
 signal.throwIfAborted()
 const {promise,reject}=Promise.withResolvers<never>()
 const abort=()=>reject(signal.reason)
 signal.addEventListener('abort',abort,{once:true})
 try{return await Promise.race([pending,promise])}
 finally{signal.removeEventListener('abort',abort)}
}

type StreamOptions={connectTimeoutMs?:number;heartbeatTimeoutMs?:number}

export default function (pi:any,{connectTimeoutMs=4000,heartbeatTimeoutMs=30_000}:StreamOptions={}){
 const pane=process.env.TERN_PANE||process.env.TERN_WINDOW_PANE||''
 if(!pane||process.env.TERN_ORCH_WORKER_ID)return
 const windowKey=process.env.TERN_WINDOW_KEY||''
 const brokerPath=process.env.TERN_ORCH_BROKER||defaultBrokerPath()
 if(!readBroker(brokerPath))return
 const wrapped=process.env.TERN_ORCH_TSP_WRAPPED==='1'
 const wrappedConnection=wrapped&&process.env.TERN_ORCH_CONNECTION
 const connection=wrappedConnection||randomUUID()
 const currentPath='/api/coordinators/current?'+query({pane,connection})
 let registration:Registration|undefined
 let registrationLane=Promise.resolve()
 let lastReportedModel:string|undefined
 let active:{
  ctx:Context
  sessionId?:string
  signal:AbortSignal
  authorize(signal:AbortSignal):Promise<Registration|undefined>
  stop():void
 }|undefined

 function serializeRegistration<T>(operation:()=>Promise<T>){
  const next=registrationLane.then(operation)
  registrationLane=next.then(()=>{},()=>{})
  return next
 }

 function send(broker:BrokerInfo,path:string,payload?:unknown,signal?:AbortSignal,access?:Access){
  const headers:Record<string,string>={authorization:'Bearer '+broker.token,'content-type':'application/json'}
  if(access){
   headers['x-tern-pane']=pane
   headers['x-tern-connection']=connection
   if(access.binding)headers['x-tern-generation']=String(access.binding.generation)
  }
  return fetch(broker.url+path,{
   method:payload===undefined?'GET':'POST',headers,
   body:payload===undefined?undefined:JSON.stringify(payload),signal,
  })
 }

 async function json(response:Response){
  const raw=await response.text()
  if(!response.ok){
   let error:string|undefined
   try{error=JSON.parse(raw)?.error}catch{}
   throw new Error(error||raw||'Broker HTTP '+response.status)
  }
  return JSON.parse(raw)
 }

 async function api(path:string,payload?:unknown,signal?:AbortSignal,access?:Access){
  const broker=access?.broker??readBroker(brokerPath)
  if(!broker)throw new Error('Tern orchestration broker is unavailable')
  return json(await send(broker,path,payload,signal,access))
 }

 function matches(binding:Binding|undefined,sessionId:string|undefined):binding is Binding{
  return !!binding&&binding.provider==='omp'&&binding.pane===pane&&binding.connection===connection&&binding.sessionId===sessionId
 }

 const {Type}=pi.typebox
 const text=(description:string)=>Type.String({description})
 const optional=Type.Optional
 const choice=(values:string[],description:string)=>Type.Union(values.map(value=>Type.Literal(value)),{description})
 const object=(properties:Record<string,unknown>)=>Type.Object(properties,{additionalProperties:false})
 const workerId=text('Worker ID')
 const task=text('Task for the worker')
 const question={
  question_id:text('Question ID from the worker'),
  answer:text('Answer to deliver'),
  worker_id:optional(workerId),
 }
 const offset=optional(Type.Integer({minimum:0,description:'Use next_offset to read the next page.'}))
 const target=(args:Record<string,any>,action:string)=>'/api/workers/'+encodeURIComponent(args.worker_id??'x')+'/'+action
 const scope={pane,window_key:windowKey}
 let workers:Worker[]=[]
 const questionWorkers=new Map<string,{id:string;name?:string}>()
 type Fields=Record<string,any>
 type ToolResult={details?:Fields;content?:{text?:string}[];isError?:boolean}
 type Renderer=(fields:Fields)=>ReturnType<typeof component>
 type WorkerRenderer=(name:string,fields:Fields)=>ReturnType<typeof component>
 function resultFields({details,content}:ToolResult){
  if(details)return details
  const text=content?.[0]?.text
  if(text?.trimStart().startsWith('{'))try{return JSON.parse(text) as Fields}catch{}
 }

 function detailObject(value:unknown):Fields|undefined{
  return value&&typeof value==='object'&&!Array.isArray(value)?value as Fields:undefined
 }

 function detailPick(value:unknown,keys:string[]){
  const source=detailObject(value),picked:Fields={}
  if(source)for(const key of keys)if(Object.hasOwn(source,key)&&source[key]!==undefined)picked[key]=source[key]
  return picked
 }

 function toolDetailPayload(name:string,args:Fields,result:Fields){
  switch(name){
   case 'list_agents':{
    const payload:Fields={
     available_agents:catalogRows(result.available_agents).filter(agent=>agent.ready===true).map(agent=>detailPick(agent,['id','name','ready'])),
     workers:catalogRows(result.workers).map(worker=>detailPick(worker,['id','name','agent','model','effort','status','tool_count','elapsed_ms','summary'])),
    }
    if(Array.isArray(result.sessions))payload.sessions=catalogRows(result.sessions).map(session=>detailPick(session,['id','name','provider','model']))
    if(result.next_offset!==undefined)payload.next_offset=result.next_offset
    return {args:detailPick(args,['refresh','agent','offset']),result:payload}
   }
   case 'delegate_task':{
    const worker=detailObject(result.worker)
    return {args:detailPick(args,['task','name','agent','model','effort','isolation']),
     result:{...detailPick(result,['worker_id','dispatch_id']),...(worker?{worker:detailPick(worker,['name','agent','model','effort','status','elapsedMs','toolCount','summary','error'])}:{})}}
   }
   case 'send_to_worker':
    return {args:detailPick(args,['worker_id','task','mode']),result:detailPick(result,['worker_id','dispatch_id','message_id','delivery','status','steer_fallback','queued_count','waiting_tool'])}
   case 'reply_to_worker':case 'answer_worker':
    return {args:detailPick(args,['worker_id','question_id','answer']),result:detailPick(result,['ok','worker_id','question_id','status','answer'])}
   case 'read_worker':
    return {args:detailPick(args,['worker_id','view','offset']),result:detailPick(result,['worker_id','view','offset','status','tool_count','total','total_chars','has_more','next_offset','summary','error','name','agent','model','effort','elapsed_ms'])}
   case 'stop_worker':
    return {args:detailPick(args,['worker_id','close']),result:detailPick(result,['ok','worker_id','status','close','message'])}
   case 'handoff_session':
    return {args:detailPick(args,['agent','model','effort','placement','brief','next_step','transfer_workers']),result:detailPick(result,['handoff_id','launched','agent','target_agent','model','effort','placement','turns_included','turns_omitted','total_turns','workers_transferred'])}
   case 'read_handoff':
    return {args:detailPick(args,['handoff_id','offset']),result:detailPick(result,['handoff_id','source_agent','target_agent','offset','total_chars','next_offset','has_more'])}
   case 'render_widget':
    return {args:detailPick(args,['kind','title','summary','placement','height']),result:detailPick(result,['ok','widget_id','kind','title','placement'])}
   case 'message_session':{
    const to=detailObject(result.to),payload=detailPick(result,['ok','message_id','thread_id','hop','max_hops'])
    if(to)payload.to=detailPick(to,['name','provider','model'])
    return {args:detailPick(args,['to','message','reply_to']),result:payload}
   }
   case 'annotate_chat':{
    const payload=detailPick(args,['action','quote','badge','note','id','tone','look'])
    if(Array.isArray(args.pins))payload.pins=args.pins.map(pin=>detailPick(pin,['id','quote','badge','note','tone','look']))
    return {args:payload,result:detailPick(result,['ok','count','ids','cleared'])}
   }
  }
  return {args:detailPick(args,[]),result:detailPick(result,[])}
 }

 async function publishToolDetail(id:string,name:string,args:Fields,details:unknown,access:Registration|undefined,cancellation?:AbortSignal){
  if(!wrapped||!access)return
  const raw=detailObject(details)
  if(!raw||raw.ok===false||raw.error)return
  if(access.binding.readOnly||!access.binding.sessionId)return
  try{
   const timeout=AbortSignal.timeout(1000)
   const signal=cancellation?AbortSignal.any([cancellation,timeout]):timeout
   const response=await send(access.broker,'/api/tool-detail',{tool:'omp',id,name,...toolDetailPayload(name,args,raw)},signal,access)
   await response.body?.cancel().catch(()=>{})
  }catch{}
 }

 function toolRenderers(label:string,call:Renderer,result:Renderer){
  return {
   renderCall:(args:Fields={})=>call(args),
   renderResult:(response:ToolResult)=>{
    const d=resultFields(response)
    if(!d||response.isError||d.ok===false||d.error){
     const text=response.content?.[0]?.text?.trim()
     const reason=preview(d?.error)||(!text?.startsWith('{')&&!text?.startsWith('[')&&preview(text))
     return toolLine(label,reason||'failed')
    }
    return result(d)
   },
  }
 }

 function workerName({worker_id,question_id,worker,name}:Fields):string{
  const source=worker??(worker_id?undefined:questionWorkers.get(question_id))
  const id=worker_id||source?.id
  return name||source?.name||(id&&workers.find(w=>w.id===id)?.name)||id||'Worker'
 }

 function confirmation(args:Fields,details:Fields){
  return {name:workerName(args),close:args.close,...details}
 }

 function workerRenderers(call:WorkerRenderer,result:WorkerRenderer){
  return {
   renderCall:(args:Fields={})=>call(workerName(args),args),
   renderResult:(response:ToolResult)=>{
    const details=resultFields(response)
    if(!details)return component(response.content?.[0]?.text??'Worker · failed')
    const name=workerName(details)
    if(response.isError||details.ok===false||details.error&&!details.status)return toolLine(name,details.error??'failed')
    return result(name,details)
   },
  }
 }

 type Execute=(args:Record<string,any>,ctx:Context,request:Request,signal?:AbortSignal)=>Promise<any>
 function register(name:string,label:string,description:string,parameters:unknown,execute:Execute,renderers={},describe?:(args:Fields,details:Fields)=>Fields){
  pi.registerTool({
   name,label,description,parameters,loadMode:'essential',...renderers,
   async execute(id:string,args:Record<string,any>,signal:AbortSignal|undefined,_onUpdate:unknown,ctx:Context){
    if(ctx.agent?.kind==='sub')throw new Error('Tern orchestration requires the main omp session')
    const session=active
    if((ctx.sessionManager||wrappedConnection)&&!session)throw new Error('Tern orchestration session is not active')
    if(ctx.sessionManager&&session?.sessionId!==sessionIdentity(ctx))throw new Error('Tern orchestration session changed')
    const cancellation=session?(signal?AbortSignal.any([signal,session.signal]):session.signal):signal
    cancellation?.throwIfAborted()
    const access=await session?.authorize(cancellation!)
    cancellation?.throwIfAborted()
    if(ctx.sessionManager&&session?.sessionId!==sessionIdentity(ctx))throw new Error('Tern orchestration session changed')
    const details=await execute(args,ctx,(path,payload,signal)=>api(path,payload,signal,access),cancellation)
    cancellation?.throwIfAborted()
    if(wrapped)await publishToolDetail(id,name,args,details,access,cancellation)
    cancellation?.throwIfAborted()
    return {content:[{type:'text',text:JSON.stringify(details)}],details:describe?describe(args,details):details}
   },
  })
 }

 function catalogRows(value:unknown):Fields[]{
  return Array.isArray(value)?value.filter(row=>row&&typeof row==='object'&&!Array.isArray(row)):[]
 }

 register('list_agents','List agents','List external Tern ACP agents, models, efforts, this conversation’s workers, and other live peer sessions. Filter by agent for its full catalog. Continue with next_offset. If catalog_status is refreshing, read again without refresh. Not needed for native subagents.',object({
  refresh:optional(Type.Boolean({description:'Probe ready ACP agents for their current catalog.'})),
  agent:optional(text('ACP agent ID to list or probe, including model variants')),offset,
 }), async(args,_ctx,request,signal)=>{
  const params=new URLSearchParams(scope)
  if(args.refresh===true)params.set('refresh','1')
  if(args.agent)params.set('agent',args.agent)
  if(args.offset!==undefined)params.set('offset',String(args.offset))
  const deadline=AbortSignal.timeout(args.refresh===true?7000:3000)
  const started=performance.now()
  try{
   return await request('/api/agents?'+params,undefined,signal?AbortSignal.any([signal,deadline]):deadline)
  }catch(error){
   if(deadline.aborted)throw new Error(`list_agents: broker timed out after ${Math.round(performance.now()-started)}ms`)
   throw error
  }
 },toolRenderers('List agents',
  args=>toolLine('List agents',args.agent,args.refresh?'refresh':undefined),
  d=>{
   const ready=catalogRows(d.available_agents).filter(agent=>agent.ready)
   const sessions=catalogRows(d.sessions).length
   const names=ready.map(agent=>agent.name||agent.id).filter(name=>typeof name==='string'&&name).join(', ')
   return toolLine('List agents',ready.length+' ready',sessions?quantity(sessions,'peer session'):undefined,preview(names))
  },
 ))

 register('delegate_task','Delegate task','Delegate asynchronously to an external Tern ACP agent and return immediately so the user can keep chatting. Completions wake this chat automatically. Prefer native subagents when available, unless the user asks for a specific external agent or provider, a model not offered natively, or Tern orchestration.',object({
  task,name:optional(text('Short CamelCase worker name (<=32 characters). Auto-generated if omitted.')),agent:optional(text('Tern ACP agent ID')),
  model:optional(text('Model advertised by list_agents')),effort:optional(text('Reasoning effort advertised by list_agents')),
  isolation:optional(choice(['current','worktree'],'Run in the current directory or an isolated git worktree.')),
  client_request_id:optional(text('Idempotency key for safe retries')),
 }), async(args,ctx,request,signal)=>{
  const {task,name,agent,model,effort,isolation,client_request_id}=args
  const result=await request('/api/delegate?worker=1',{task,name,agent,model,effort,isolation,client_request_id,...scope,cwd:ctx.cwd||process.cwd()},signal)
  return {...result,next:'End your turn so the user can keep chatting. Completion will wake this chat automatically.'}
 },{
  renderCall:(args:Record<string,any>={})=>component(workerLabel({
   name:oneLine(args.name??'Worker',48),agent:args.agent??'auto',model:args.model,status:'delegating',
  })),
  renderResult:(result:{details?:{worker_id?:string;worker?:Worker};content?:{text?:string}[]})=>{
   const {worker_id,worker}=result.details??{}
   if(wrapped&&worker_id)return component(`delegate_task worker_id=${worker_id}`)
   return component(worker?workerLabel(worker):result.content?.[0]?.text??'Delegating worker')
  },
 })

 register('send_to_worker','Send to worker','Continue or iterate on an existing worker in any state (running, done, or closed), reusing its session and context instead of spawning a new worker. Prefer this for follow-ups, review fixes, or debug iterations on the same files or topic.',object({
  worker_id:workerId,task,mode:optional(choice(['queue','steer','steer_after_tool','interrupt'],'Queue a follow-up, steer mid-turn, steer after running tools finish, or interrupt immediately.')),
 }), (args,_ctx,request,signal)=>request(target(args,'followup'),args,signal),workerRenderers(
  (name,args)=>toolLine('Send to '+name,args.mode,preview(args.task)),
  (name,d)=>toolLine(name,d.delivery??d.status,d.steer_fallback?'steer fallback':undefined),
 ))

 const reply:Execute=(args,_ctx,request,signal)=>request(target(args,'reply'),args,signal)
 const replyRenderers=(call:string,result:string)=>workerRenderers(
  (name,args)=>toolLine(call+' '+name,preview(args.answer)),
  (name,d)=>toolLine(result+' '+name,d.status,preview(d.answer)),
 )
 register('reply_to_worker','Reply to worker','Answer a question from a worker.',object(question),reply,replyRenderers('Reply to','Replied to'),confirmation)

 register('read_worker','Read worker','Read the summary, transcript, or tool history of a worker.',object({
  worker_id:workerId,view:optional(choice(['summary','transcript','tools'],'Worker output to read.')),offset,
 }), (args,_ctx,request,signal)=>request(target(args,'read')+'?'+query({
  view:args.view??'summary',offset:String(args.offset??0),
 }),undefined,signal),workerRenderers(
  (name,args)=>toolLine('Read '+name,args.view??'summary',args.offset>0?'offset '+args.offset:undefined),
  (name,d)=>{
   const count=d.tool_count??(d.view==='tools'?d.total??d.tools?.length:undefined)
   return toolLine(name,d.view??'summary',d.status,count!=null?toolCount(count):undefined,
    d.total_chars!=null?d.total_chars+' chars':undefined,d.has_more?'more available':undefined,preview(d.summary??d.error))
  },
 ))

 register('answer_worker','Answer worker','Answer a question from a worker.',object(question),reply,replyRenderers('Answer','Answered'),confirmation)

 register('stop_worker','Stop worker','Cancel the active turn or close the worker process.',object({
  worker_id:workerId,close:optional(Type.Boolean({description:'Close the worker process.'})),
 }), (args,_ctx,request,signal)=>request(target(args,'stop'),{close:args.close},signal),workerRenderers(
  (name,args)=>toolLine((args.close?'Close ':'Stop ')+name),
  (name,d)=>toolLine(name,d.status??(d.close?'closed':'stopped')),
 ),confirmation)

 function handoffTitle(d:Fields){
  const target=modelLabel(d.model,d.effort)||d.target_agent||d.agent
  return target?'Hand off ⇄ '+target:'Hand off'
 }

 register('handoff_session','Hand off session','Open a new Tern agent session with this chat’s context and optionally transfer workers.',object({
  agent:text('Target Tern agent, including omp'),
  model:optional(text('Target model ID')),effort:optional(text('Target reasoning effort')),
  placement:optional(choice(['tab','split'],'Open the target in a tab or split.')),
  brief:optional(text('Concise notes to include before the transcript')),next_step:optional(text('What the target should do next')),
  transfer_workers:optional(Type.Boolean({description:'Move active and recent workers to the new pane. Defaults to true.'})),
 }), (args,ctx,request,signal)=>request('/api/handoff',{...args,mode:undefined,...scope,cwd:ctx.cwd||process.cwd(),source_agent:'omp'},signal),toolRenderers('Hand off',
  args=>toolLine(handoffTitle(args),args.placement??'tab',preview(args.next_step||args.brief)),
  d=>{
   const workers=Array.isArray(d.workers_transferred)?d.workers_transferred.length:d.workers_transferred
   return toolLine(handoffTitle(d),quantity(d.turns_included??d.total_turns??d.turns,'turn'),
    workers?quantity(workers,'worker'):undefined,d.placement??'tab')
  },
 ))

 const readTitle=(d:Fields)=>d.handoff_id?'Read handoff '+d.handoff_id:'Read handoff'
 register('read_handoff','Read handoff','Read a page of a saved handoff transcript.',object({
  handoff_id:text('Handoff ID from the Tern Handoff header'),offset,
 }), (args,_ctx,request,signal)=>request('/api/handoffs/'+encodeURIComponent(args.handoff_id)+'/read?'+query({
  offset:String(args.offset??0),
 }),undefined,signal),toolRenderers('Read handoff',
  args=>toolLine(readTitle(args),args.offset>0?'offset '+args.offset:undefined),
  d=>toolLine(readTitle(d),quantity(d.total_chars??d.text?.length,'char'),d.has_more?'more available':undefined),
 ))

 register('render_widget','Render widget','Render a native Tern widget (chart, table, stats, doc, media, carousel, view) or an interactive HTML widget. Prefer inline Markdown images and fenced SVG for static visuals; use kind="html" only when interactivity, animation, or browser-only rendering is needed. Supply JSON-encoded spec for native widgets or self-contained html for interactive HTML.',object({
  kind:choice(['html','chart','table','stats','carousel','doc','media','view'],'Widget kind'),
  title:Type.String({description:'Short widget title',minLength:1,maxLength:200}),
  summary:optional(Type.String({description:'Brief text alternative',maxLength:500})),
  placement:optional(Type.Union(['auto','inline','side'].map(value=>Type.Literal(value)),{default:'auto'})),
  height:optional(Type.Integer({minimum:120,maximum:500,description:'Inline HTML height in pixels (default 360).'})),
  html:optional(text('Self-contained HTML/CSS/JS. Use window.ternWidget.send(event, data) for feedback.')),
  spec:optional(Type.String({description:'JSON-encoded spec object for native widgets: chart {"kind":"bars"|"spark"|"line"|"area"|"donut" with "series", "scatter" with "points", "heatmap" with "cells"}, table {"cols","rows"}, stats {"items"}, carousel {"slides"}, doc {"text"}, media {"path"}, or TSP view {"k","p","c"}.'})),
 }), (args,_ctx,request,signal)=>request('/api/widgets',{...args,...scope},signal),toolRenderers('Render widget',
  args=>toolLine('Render '+(args.kind||'widget'),preview(args.title),preview(args.summary)),
  d=>toolLine('Render '+(d.kind||'widget'),preview(d.title),d.placement==='side'&&!d.inline?'side':undefined,
   wrapped&&d.widget_id?'widget_id='+d.widget_id:undefined),
 ))

 function messageTitle(d:Fields){
  const target=typeof d.to==='string'?d.to:d.to?.name
  return (d.reply_to||d.hop>1?'Replied to ':'Sent to ')+(target||'peer')
 }

 register('message_session','Message session','Send an asynchronous message or reply to another live Tern orchestrator session (listed in list_agents sessions). Delivers when the target tab is idle; replies wake this chat automatically.',object({
  to:optional(text('Target peer session coordinator_id, folder name (e.g. renodx-pr), or cwd from list_agents sessions. Optional when reply_to is set.')),
  message:text('Concise question, answer, or context to send to the peer session'),
  reply_to:optional(text('Optional peer message ID (msg_...) you are replying to')),
  client_request_id:optional(text('Optional idempotency key for safe retries')),
 }), (args,_ctx,request,signal)=>request('/api/sessions/message',args,signal),toolRenderers('Message session',
  args=>toolLine(messageTitle(args),preview(args.message)),
  d=>toolLine(messageTitle(d),modelLabel(d.to?.model),'queued'),
 ))

 function annotationLine(d:Fields){
  if(d.action==='clear'||d.cleared!=null){
   const target=d.cleared??d.id??'all'
   return toolLine('Clear annotations',target==='all'?'all':'1 pin')
  }
  const pins:Fields[]=Array.isArray(d.pins)?d.pins:d.badge||d.quote?[d]:[]
  const badges=Array.isArray(d.badges)?d.badges:pins.map(pin=>pin?.badge)
  const count=d.count??d.ids?.length??(pins.length||badges.length||undefined)
  return toolLine('Annotate chat',quantity(count,'pin'),preview(badges.filter(Boolean).join(', ')))
 }

 const pinFields={
  quote:Type.String({description:'Exact passage in the chat',minLength:1,maxLength:400}),
  badge:Type.String({description:'Short visible label',minLength:1,maxLength:32}),
  note:Type.String({description:'Review note shown on click',minLength:1,maxLength:600}),
  id:optional(Type.String({description:'Pin ID to add, update or clear',pattern:'^[A-Za-z0-9_.:-]{1,64}$',minLength:1,maxLength:64})),
  tone:optional(choice(['error','warning','info','success','accent'],'Badge tone, defaults to warning')),
  look:optional(choice(['underline','highlight'],'Passage style, defaults to underline')),
 }
 register('annotate_chat','Annotate chat','Add review pins to this chat using quote, badge and note or a pins array. Use action clear with an id to remove one pin or omit id to clear all.',object({
  action:optional(choice(['add','clear'],'Add or clear pins')),
  pins:optional(Type.Array(object(pinFields),{minItems:1,maxItems:8})),
  ...pinFields,quote:optional(pinFields.quote),badge:optional(pinFields.badge),note:optional(pinFields.note),
 }), (args,_ctx,request,signal)=>request('/api/annotations',args,signal),toolRenderers('Annotate chat',annotationLine,annotationLine))

 const delivered=new Set<string>()

 pi.registerMessageRenderer(receiptType,(message:{content:string;details?:Receipt})=>{
  const {content}=message
  if(wrapped&&/^(?:Worker w_[a-f0-9]+ |Peer message msg_[a-f0-9]+ )/.test(content)){
   return wrappedReceipt(content)
  }
  if(!wrapped&&content.startsWith('Peer message msg_')){
   return component(peerLine(content),1200)
  }
  if(!content.startsWith('Worker w_'))return component(content,1200)
  return workerReceipt(content,message.details?.worker)
 })
 pi.registerCommand('workers',{
  description:'Show current Tern workers',
  handler(_args:string,ctx:Context){
   const lines=currentWorkers(workers).map(worker=>oneLine(
    workerLabel(worker)+' · '+toolCount(worker.toolCount)+(worker.summary?' — '+worker.summary:''),
   ))
   ctx.ui.notify(lines.join('\n')||'No Tern workers in this pane.','info')
  },
 })

 function reportModel(model:string|undefined,ctx?:Context){
  if(ctx?.agent?.kind==='sub')return
  const next=(model??contextModel(ctx))?.trim()||undefined
  if(!next||next===lastReportedModel)return
  if(active&&ctx?.sessionManager&&active.ctx.sessionManager!==ctx.sessionManager)return
  const access=registration
  if(access?.binding.readOnly)return
  const broker=access?.broker??readBroker(brokerPath)
  if(!broker)return
  lastReportedModel=next
  void api('/api/panes/'+encodeURIComponent(pane)+'/model',{model:next},AbortSignal.timeout(1500),access).catch(()=>{
   if(lastReportedModel===next)lastReportedModel=undefined
  })
 }

 function startSession(_event:unknown,ctx:Context){
  if(ctx.agent?.kind==='sub')return
  const managed=!!ctx.sessionManager||!!wrappedConnection
  const sessionId=sessionIdentity(ctx)
  if(managed&&active&&active.ctx.sessionManager===ctx.sessionManager&&active.sessionId===sessionId)return
  active?.stop()
  lastReportedModel=undefined
  const controller=new AbortController()
  const {signal}=controller
  const pending=new Map<string,Receipt>()
  const unacknowledged=new Map<string,Wake>()
  let access:Registration|undefined
  let attempt:Promise<Registration>|undefined
  let flushTimer:ReturnType<typeof setTimeout>|undefined

  function currentSession(){
   return !signal.aborted&&(!managed||sessionIdentity(ctx)===sessionId)
  }

  function registerWith(broker:BrokerInfo){
   return serializeRegistration(async()=>{
    if(!currentSession())throw new Error('Tern orchestration session changed')
    const deadline=AbortSignal.timeout(1500)
    const response=await send(broker,currentPath,undefined,deadline,{broker})
    let binding:Binding|undefined=response.status===404?undefined:await json(response)
    if(response.status===404)await response.body?.cancel()
    const model=contextModel(ctx)
    const currentWindow=binding?.windowKey??scope.window_key
    if(!matches(binding,sessionId)){
     if(!currentSession())throw new Error('Tern orchestration session changed')
     binding=await api('/api/coordinators/attach',{
      pane,windowKey:currentWindow,connection,provider:'omp',sessionId,cwd:ctx.cwd??process.cwd(),
      ...(model?{model}:{}),
      provisionalOnly:!!wrappedConnection&&!sessionId,
     },deadline,{broker})
     if(model&&!binding?.readOnly)lastReportedModel=model
    }
    if(!matches(binding,sessionId))throw new Error('Broker returned a different Tern orchestration session')
    scope.window_key=binding.windowKey
    registration={broker,binding}
    if(model&&!binding.readOnly&&lastReportedModel!==model)reportModel(model,ctx)
    return registration
   })
  }

  function setWorkers(list:Worker[]){
   workers=list
   if(wrapped)return
   const lines=currentWorkers(workers).map(worker=>oneLine(workerLabel(worker)+' · '+toolCount(worker.toolCount)))
   ctx.ui.setWidget(extensionId,lines.length?lines:undefined,{placement:'belowEditor'})
  }

  function canReceive(wake:Pick<Wake,'coordinatorId'|'generation'>){
   if(!currentSession())return false
   const binding=access?.binding
   return managed?!!binding&&!binding.readOnly&&wake.coordinatorId===binding.id&&wake.generation===binding.generation:
    wake.coordinatorId===undefined&&wake.generation===undefined
  }

  function acknowledge(wake:Wake){
   if(!canReceive(wake))return
   const {id,coordinatorId,generation}=wake
   unacknowledged.set(id,wake)
   const deadline=AbortSignal.any([signal,AbortSignal.timeout(1500)])
   void api('/window/event',{kind:'wake_delivered',ev:{wake_ids:[id],pane,coordinatorId,generation}},deadline,access)
    .then(result=>{if(result.ok&&unacknowledged.get(id)===wake)unacknowledged.delete(id)}).catch(()=>{})
  }

  async function flush(){
   if(!currentSession()||!ctx.isIdle())return
   const receipt=pending.values().next().value
   if(!receipt)return
   const {wake}=receipt
   const {id,coordinatorId,generation}=wake
   if(!canReceive(wake)){pending.delete(id);return}
   const source=access
   if(source){
    const deadline=AbortSignal.any([signal,AbortSignal.timeout(1500)])
    const valid=await api('/api/coordinators/validate',{pane,coordinatorId,generation},deadline,source)
    if(pending.get(id)!==receipt||access!==source||!currentSession())return
    if(!valid.ok){pending.delete(id);return}
    if(!ctx.isIdle())return
   }
   pi.sendMessage({customType:receiptType,content:wake.text,display:true,details:receipt},{
    triggerTurn:true,deliverAs:'followUp',
   })
   pending.delete(id)
   delivered.add((coordinatorId??'')+':'+id)
   acknowledge(wake)
  }

  function scheduleFlush(){
   if(!currentSession()||flushTimer||!pending.size)return
   flushTimer=setTimeout(()=>{
    void flush().catch(()=>{}).finally(()=>{
     flushTimer=undefined
     scheduleFlush()
    })
   },100)
  }

  function queue(receipt:Receipt){
   const {id,coordinatorId,questionId,workerId}=receipt.wake
   if(!canReceive(receipt.wake))return
   if(questionId&&workerId)questionWorkers.set(questionId,{id:workerId,name:receipt.worker?.name})
   if(delivered.has((coordinatorId??'')+':'+id)){acknowledge(receipt.wake);return}
   if(!pending.has(id))pending.set(id,receipt)
   scheduleFlush()
  }

  function handle(event:StreamEvent,broker:BrokerInfo){
   if(event.type==='snapshot'||event.type==='update'){
    if(managed){
     const binding=event.binding
     if(!matches(binding,sessionId))throw new Error('Broker stream changed Tern orchestration sessions')
     const previous=access?.binding
     const changed=!previous||binding.generation!==previous.generation||binding.id!==previous.id||binding.readOnly!==previous.readOnly
     if(changed){
      pending.clear()
      unacknowledged.clear()
     }
     if(changed||binding.windowKey!==previous.windowKey){
      scope.window_key=binding.windowKey
      access=registration={broker,binding}
     }
    }
    setWorkers(event.workers)
   }
   if(event.type==='snapshot'){
    for(const wake of event.wakes){
     if(wake.kind==='wake_coordinator')queue({wake,worker:workers.find(worker=>worker.id===wake.workerId)})
    }
   }else if(event.type==='wake_coordinator'){
    queue({wake:event.wake,worker:event.worker})
   }else if(event.type==='cancel_wake'){
    const {id,coordinatorId,generation}=event.wake
    if((coordinatorId!==undefined||generation!==undefined)&&!canReceive(event.wake))return
    pending.delete(id)
    unacknowledged.delete(id)
   }else if(event.type==='ping'){
    for(const wake of unacknowledged.values())acknowledge(wake)
   }
  }

  async function connect(){
   let backoff=200
   while(currentSession()){
    const stream=new AbortController()
    const streamSignal=AbortSignal.any([signal,stream.signal])
    let timeout:ReturnType<typeof setTimeout>|undefined
    try{
     const broker=readBroker(brokerPath)
     if(!broker)throw new Error('Tern orchestration broker is unavailable')
     if(managed){
      attempt=registerWith(broker)
      access=await attempt
      attempt=undefined
      if(!currentSession())return
     }
     const params={pane,windowKey:access?.binding.windowKey??windowKey,token:broker.token,...(access?{connection,generation:String(access.binding.generation)}:{})}
     timeout=setTimeout(()=>stream.abort(),connectTimeoutMs).unref()
     const response=await untilAborted(send(broker,'/omp/stream?'+query(params),undefined,streamSignal,access),streamSignal)
     if(!response.ok||!response.body)throw new Error('Broker stream HTTP '+response.status)
     const reader=response.body.getReader()
     const decoder=new TextDecoder()
     let buffer=''
     try{
      while(currentSession()&&!streamSignal.aborted){
       clearTimeout(timeout)
       timeout=setTimeout(()=>stream.abort(),heartbeatTimeoutMs).unref()
       const {done,value}=await untilAborted(reader.read(),streamSignal)
       if(done||streamSignal.aborted||!currentSession())break
       const lines=(buffer+decoder.decode(value,{stream:true})).split('\n')
       buffer=lines.pop()??''
       for(const line of lines){
        if(!line)continue
        handle(JSON.parse(line) as StreamEvent,broker)
        backoff=200
       }
      }
     }finally{
      void reader.cancel().catch(()=>{})
      reader.releaseLock()
     }
    }catch{}finally{
     clearTimeout(timeout)
     if(stream.signal.aborted&&registration===access)registration=undefined
     stream.abort()
     attempt=undefined
     access=undefined
     pending.clear()
     unacknowledged.clear()
    }
    if(!currentSession())return
    if(managed&&workers.length)setWorkers([])
    await delay(backoff,undefined,{signal,ref:false}).catch(()=>{})
    backoff=Math.min(backoff*2,5000)
   }
  }

  active={
   ctx,sessionId,signal,
   async authorize(cancellation){
    if(!managed)return
    if(!currentSession())throw new Error('Tern orchestration session changed')
    if(access)return access
    if(attempt)return untilAborted(attempt,cancellation)
    throw new Error('Tern orchestration session is reconnecting')
   },
   stop(){
    controller.abort()
    clearTimeout(flushTimer)
    questionWorkers.clear()
    pending.clear()
    unacknowledged.clear()
    setWorkers([])
   },
  }
  void connect()
 }
 const emojis=emojiGuidance()
 if(emojis)pi.on('before_agent_start',({systemPrompt}:{systemPrompt:string[]})=>({systemPrompt:[...systemPrompt,emojis]}))
 pi.on('session_start',startSession)
 pi.on('session_switch',startSession)
 pi.on('session_fork',startSession)
 pi.on('model_select',(event:{model?:{id?:string;name?:string}}|undefined,ctx?:Context)=>{
  reportModel(event?.model?.name??event?.model?.id,ctx)
 })
 pi.on('session_shutdown',(_event:unknown,ctx?:Context)=>{
  if(ctx?.agent?.kind==='sub'||!active||ctx?.sessionManager&&active.ctx.sessionManager!==ctx.sessionManager)return
  lastReportedModel=undefined
  active.stop()
  active=undefined
  return serializeRegistration(async()=>{
   if(active||!registration)return
   const access=registration
   registration=undefined
   const {generation}=access.binding
   await api('/api/coordinators/detach',{pane,connection,generation},AbortSignal.timeout(400),access).catch(()=>{})
  })
 })
}
