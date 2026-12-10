import {readFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'

interface BrokerInfo {url:string; token:string}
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
interface Wake {id:string; kind:string; text:string; workerId?:string}
interface Receipt {wake:Wake; worker?:Worker}
type StreamEvent=
 | {type:'snapshot'; workers:Worker[]; wakes:Wake[]}
 | {type:'update'; workers:Worker[]}
 | ({type:'wake_coordinator'}&Receipt)
 | {type:'cancel_wake'; wake:{id:string}}
 | {type:'ping'}
interface Context {
 cwd?:string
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

function component(text:string,limit=140){
 const line=oneLine(text,limit)
 return {render:()=>[line],invalidate(){},isTranscriptBlockCompact:()=>true}
}

function workerLabel(worker:Pick<Worker,'name'|'agent'|'model'|'status'>){
 return [worker.name,worker.agent,worker.model??'default model',worker.status].join(' · ')
}

function toolCount(count:number){return count===1?'1 tool':count+' tools'}

function elapsed(ms:number){
 const seconds=Math.max(0,Math.round(ms/1000))
 if(seconds<60)return seconds+'s'
 return Math.floor(seconds/60)+'m '+seconds%60+'s'
}

function receiptLine(message:{content:string;details?:Receipt}){
 const {wake,worker}=message.details??{}
 if(!wake||!worker)return oneLine(message.content)
 const questionPrefix='Worker '+wake.workerId+' asks: '
 const asked=wake.text.startsWith(questionPrefix)
 const failed=worker.status==='failed'||worker.status==='stopped'
 const icon=asked?'●':failed?'▲':'✓'
 const status=asked?'asked':failed?worker.status:'finished'
 const summary=asked?wake.text.slice(questionPrefix.length).split(' Use reply_to_worker(')[0]:worker.summary??worker.error
 const metadata=[worker.model??worker.agent,elapsed(worker.elapsedMs),toolCount(worker.toolCount)].join(' · ')
 return icon+' '+worker.name+' '+status+' · '+metadata+(summary?' — '+summary:'')
}

function currentWorkers(workers:Worker[]){
 const active=workers.filter(worker=>worker.status==='running'||worker.status==='queued')
 const recent=workers.filter(worker=>worker.status!=='running'&&worker.status!=='queued')
  .sort((a,b)=>(b.activityAt??0)-(a.activityAt??0)).slice(0,10)
 return [...active,...recent]
}

function query(values:Record<string,string>){return new URLSearchParams(values).toString()}

export default function (pi:any){
 const pane=process.env.TERN_PANE||process.env.TERN_WINDOW_PANE
 if(!pane)return
 const windowKey=process.env.TERN_WINDOW_KEY||''
 const brokerPath=process.env.TERN_ORCH_BROKER||defaultBrokerPath()
 if(!readBroker(brokerPath))return
 const wrapped=process.env.TERN_ORCH_TSP_WRAPPED==='1'

 async function api(path:string,payload?:unknown,signal?:AbortSignal){
  const broker=readBroker(brokerPath)
  if(!broker)throw new Error('Tern orchestration broker is unavailable')
  const response=await fetch(broker.url+path,{
   method:payload===undefined?'GET':'POST',
   headers:{authorization:'Bearer '+broker.token,'content-type':'application/json'},
   body:payload===undefined?undefined:JSON.stringify(payload),signal,
  })
  const raw=await response.text()
  if(!response.ok){
   let error:string|undefined
   try{error=JSON.parse(raw)?.error}catch{}
   throw new Error(error||raw||'Broker HTTP '+response.status)
  }
  return JSON.parse(raw)
 }

 const {Type}=pi.typebox
 const text=(description:string)=>Type.String({description})
 const optional=Type.Optional
 const choice=(values:string[],description:string)=>Type.Union(values.map(value=>Type.Literal(value)),{description})
 const object=(properties:Record<string,unknown>)=>Type.Object(properties,{additionalProperties:false})
 const mode=()=>choice(['full-access','auto','agent','read-only'],'Worker permission mode. Defaults to full-access.')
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
 type Execute=(args:Record<string,any>,ctx:Context,signal?:AbortSignal)=>Promise<any>
 function register(name:string,label:string,description:string,parameters:unknown,execute:Execute,renderers={}){
  pi.registerTool({
   name,label,description,parameters,loadMode:'essential',...renderers,
   async execute(_id:string,args:Record<string,any>,signal:AbortSignal|undefined,_onUpdate:unknown,ctx:Context){
    const details=await execute(args,ctx,signal)
    return {content:[{type:'text',text:JSON.stringify(details)}],details}
   },
  })
 }

 register('list_agents','List agents',"List external Tern ACP agents, readiness, models, and reasoning efforts for delegate_task. Not needed for omp's built-in task subagents.",object({
  refresh:optional(Type.Boolean({description:'Probe ready ACP agents for their current catalog.'})),
  agent:optional(text('ACP agent ID to list or probe')),
 }), (args,_ctx,signal)=>{
  const params=new URLSearchParams()
  if(args.refresh===true)params.set('refresh','1')
  if(args.agent)params.set('agent',args.agent)
  return api('/api/agents?'+params,undefined,signal)
 })

 register('delegate_task','Delegate task',"Delegate asynchronously to an external Tern ACP agent (agy / Antigravity / Hydrogen / Neon, Codex CLI, Claude Code, Copilot CLI, or custom ACP) and return immediately so the user can keep chatting. Completions wake this chat automatically. Prefer omp's built-in task tool for normal omp subagents, including models omp runs natively like gpt-6.2-sol, unless the user specifically asks for an external ACP agent, harness, or Tern orchestration.",object({
  task,name:optional(text('Short worker name')),agent:optional(text('Tern ACP agent ID')),
  model:optional(text('Model advertised by list_agents')),effort:optional(text('Reasoning effort advertised by list_agents')),
  mode:optional(mode()),
  isolation:optional(choice(['current','worktree'],'Run in the current directory or an isolated git worktree.')),
  client_request_id:optional(text('Idempotency key for safe retries')),
 }), async(args,ctx,signal)=>{
  const result=await api('/api/delegate?worker=1',{...args,...scope,cwd:ctx.cwd||process.cwd(),wait:false},signal)
  if(!result.result&&!result.error)result.next='End your turn so the user can keep chatting. Completion will wake this chat automatically.'
  return result
 },{
  renderCall:(args:Record<string,any>={})=>component(workerLabel({
   name:oneLine(args.name??args.task??'Worker',24),agent:args.agent??'auto',model:args.model,status:'delegating',
  })),
  renderResult:(result:{details?:{worker_id?:string;worker?:Worker};content?:{text?:string}[]})=>{
   const {worker_id,worker}=result.details??{}
   if(wrapped&&worker_id)return component(`delegate_task worker_id=${worker_id}`)
   return component(worker?workerLabel(worker):result.content?.[0]?.text??'Delegating worker')
  },
 })

 register('send_to_worker','Send to worker','Send a follow-up task to an existing worker.',object({
  worker_id:workerId,task,mode:optional(choice(['queue','steer','interrupt'],'Queue a follow-up, steer mid-turn, or interrupt first.')),
 }), (args,_ctx,signal)=>api(target(args,'followup'),args,signal))

 const reply:Execute=(args,_ctx,signal)=>api(target(args,'reply'),args,signal)
 register('reply_to_worker','Reply to worker','Answer a question from a worker.',object(question),reply)

 register('read_worker','Read worker','Read the summary, transcript, or tool history of a worker.',object({
  worker_id:workerId,view:optional(choice(['summary','transcript','tools'],'Worker output to read.')),offset,
 }), (args,_ctx,signal)=>api(target(args,'read')+'?'+query({
  view:args.view??'summary',offset:String(args.offset??0),
 }),undefined,signal))

 register('answer_worker','Answer worker','Answer a question from a worker.',object(question),reply)

 register('stop_worker','Stop worker','Cancel the active turn or close the worker process.',object({
  worker_id:workerId,close:optional(Type.Boolean({description:'Close the worker process.'})),
 }), (args,_ctx,signal)=>api(target(args,'stop'),{close:args.close},signal))

 register('wait_for_workers','Wait for workers','Wait for workers in this pane and return their compact summaries. Use only if the user explicitly asks you to wait.',object({
  worker_ids:optional(Type.Array(workerId,{description:'Defaults to active and recent workers in this pane.'})),
  mode:optional(choice(['all','any'],'Return when all workers or any worker settles.')),
  timeout_ms:optional(Type.Number({description:'Milliseconds to wait, clamped to 100–300000.'})),
 }), (args,_ctx,signal)=>api('/api/wait',{...args,...scope},signal))

 register('handoff_session','Hand off session','Open a new Tern agent session with this chat’s context and optionally transfer workers.',object({
  agent:text('Target Tern agent, including omp'),
  model:optional(text('Target model ID')),effort:optional(text('Target reasoning effort')),mode:optional(mode()),
  placement:optional(choice(['tab','split'],'Open the target in a tab or split.')),
  brief:optional(text('Concise notes to include before the transcript')),next_step:optional(text('What the target should do next')),
  transfer_workers:optional(Type.Boolean({description:'Move active and recent workers to the new pane. Defaults to true.'})),
 }), (args,ctx,signal)=>api('/api/handoff',{...args,...scope,cwd:ctx.cwd||process.cwd(),source_agent:'omp'},signal))

 register('read_handoff','Read handoff','Read a page of a saved handoff transcript.',object({
  handoff_id:text('Handoff ID from the Tern Handoff header'),offset,
 }), (args,_ctx,signal)=>api('/api/handoffs/'+encodeURIComponent(args.handoff_id)+'/read?'+query({
  offset:String(args.offset??0),
 }),undefined,signal))

 const delivered=new Set<string>()
 let workers:Worker[]=[]
 let stopSession:(()=>void)|undefined

 pi.registerMessageRenderer(receiptType,(message:{content:string;details?:Receipt})=>{
  if(wrapped&&/^Worker w_[a-f0-9]+ /.test(message.content))return component('[tern-orch-receipt] '+message.content,1200)
  return component(receiptLine(message))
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

 pi.on('session_start',(_event:unknown,ctx:Context)=>{
  stopSession?.()
  const controller=new AbortController()
  const {signal}=controller
  const pending=new Map<string,Receipt>()
  const unacknowledged=new Set<string>()
  let flushTimer:ReturnType<typeof setTimeout>|undefined

  function setWorkers(list:Worker[]){
   workers=list
   if(wrapped)return
   const lines=currentWorkers(workers).map(worker=>oneLine(workerLabel(worker)+' · '+toolCount(worker.toolCount)))
   ctx.ui.setWidget(extensionId,lines.length?lines:undefined,{placement:'belowEditor'})
  }

  function acknowledge(id:string){
   unacknowledged.add(id)
   void api('/window/event',{kind:'wake_delivered',ev:{wake_ids:[id],pane}},signal)
    .then(()=>unacknowledged.delete(id)).catch(()=>{})
  }

  function scheduleFlush(){
   if(signal.aborted||flushTimer||!pending.size)return
   flushTimer=setTimeout(()=>{
    flushTimer=undefined
    if(!signal.aborted&&ctx.isIdle()){
     const next=pending.entries().next().value
     if(next){
      const [id,receipt]=next
      pi.sendMessage({customType:receiptType,content:receipt.wake.text,display:true,details:receipt},{
       triggerTurn:true,deliverAs:'followUp',
      })
      pending.delete(id)
      delivered.add(id)
      acknowledge(id)
     }
    }
    scheduleFlush()
   },100)
  }

  function queue(receipt:Receipt){
   const {id}=receipt.wake
   if(delivered.has(id)){acknowledge(id);return}
   pending.set(id,receipt)
   scheduleFlush()
  }

  function handle(event:StreamEvent){
   if(event.type==='snapshot'||event.type==='update')setWorkers(event.workers)
   if(event.type==='snapshot'){
    for(const wake of event.wakes){
     if(wake.kind==='wake_coordinator')queue({wake,worker:workers.find(worker=>worker.id===wake.workerId)})
    }
   }else if(event.type==='wake_coordinator'){
    queue({wake:event.wake,worker:event.worker})
   }else if(event.type==='cancel_wake'){
    pending.delete(event.wake.id)
   }else if(event.type==='ping'){
    for(const id of unacknowledged)acknowledge(id)
   }
  }

  async function connect(){
   let backoff=200
   while(!signal.aborted){
    try{
     const broker=readBroker(brokerPath)
     if(!broker)throw new Error('Tern orchestration broker is unavailable')
     const response=await fetch(broker.url+'/omp/stream?'+query({pane:pane!,windowKey,token:broker.token}),{signal})
     if(!response.ok||!response.body)throw new Error('Broker stream HTTP '+response.status)
     const reader=response.body.getReader()
     const decoder=new TextDecoder()
     let buffer=''
     try{
      while(!signal.aborted){
       const {done,value}=await reader.read()
       if(done||signal.aborted)break
       const lines=(buffer+decoder.decode(value,{stream:true})).split('\n')
       buffer=lines.pop()??''
       for(const line of lines){
        if(!line)continue
        handle(JSON.parse(line) as StreamEvent)
        backoff=200
       }
      }
     }finally{
      await reader.cancel().catch(()=>{})
      reader.releaseLock()
     }
    }catch{}
    pending.clear()
    if(signal.aborted)return
    await delay(backoff,undefined,{signal,ref:false}).catch(()=>{})
    backoff=Math.min(backoff*2,5000)
   }
  }

  stopSession=()=>{
   controller.abort()
   clearTimeout(flushTimer)
   pending.clear()
   setWorkers([])
  }
  void connect()
 })
 pi.on('session_shutdown',()=>{
  stopSession?.()
  stopSession=undefined
 })
}
