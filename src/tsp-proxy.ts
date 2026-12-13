import type {HandoffToolSummary,HandoffTurn,NormalizedPermissionMode,PlanStep,ToolDiff,TrayWorkerSnapshot,WorkerStatus,WorkerView} from './types'
import {createSocket} from 'node:dgram'
import {appendFileSync,existsSync} from 'node:fs'
import {basename,dirname,join,posix,resolve,win32} from 'node:path'
import {homedir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {resolveAgent} from './agent-registry'
import {handoffMode,providerProfile} from './provider-profiles'
import {handoffNextStep,parseHandoffHeader,type ParsedHandoffHeader} from './handoff'
import {defaultBrokerPath} from './mcp-server'
import {SessionIdentityTracker} from './session-identity'
import {TraySession} from './tray-session'
import {workspaceDirectory} from './workspace'
import {configureVisuals} from './visual-guidance'
import {widgetNode,type WidgetSpec} from './widget-nodes'
import {extractReadImagePath,loadReadImagePreview,tspBlob,type ImageBlob,type LoadedReadImage} from './read-image-preview'
import {CLIPBOARD_OSC,ComposerImageBridge} from './composer-image-bridge'
import {startFastWinStdin} from './win-stdin'

const ST='\x1b\\'
const INPUT_OSC='\x1b]877;tsp;',INPUT_APC='\x1b_tsp;'
const DA1='\x1b[c'
const chunkParameter=/^([a-z0-9_-]+)=([\x21-\x3a\x3c-\x7e]+);/i
const PASTE_START='\x1b[200~',PASTE_END='\x1b[201~'
const win32Navigation:Record<number,string>={35:'\x1b[F',36:'\x1b[H',37:'\x1b[D',39:'\x1b[C',46:'\x1b[3~'}
function workerKeyText(key:string){
 const win32=key.match(/^\x1b\[(\d+);\d+;(\d+);([01]);(\d+);\d+_$/)
 const kitty=key.match(/^\x1b\[(\d+)(?:;(\d+))?u$/)
 if(!win32&&!kitty)return key
 if(win32?.[3]==='0')return ''
 const code=Number(win32?.[2]??kitty?.[1])
 const mod=win32?Number(win32[4]):Number(kitty?.[2]??1)-1
 const controlled=win32?!!(mod&12):!!(mod&4)
 const modified=win32?!!(mod&31):!!(mod&7)
 const textModifiers=win32?!(mod&15):!(mod&6)
 if(code===13||win32?.[1]==='13')return modified?'\n':'\r'
 if(controlled&&(code===99||code===67))return '\x03'
 if(controlled&&(code===117||code===85))return '\x15'
 if(controlled&&(code===122||code===90))return '\x1a'
 if(win32&&!code)return win32Navigation[Number(win32[1])]??''
 if(code&&code<=0x10ffff&&(textModifiers||code<32))return String.fromCodePoint(code)
 return ''
}
export function apc(verb:string,body:any){return `\x1b_tsp;${verb};${JSON.stringify(body)}${ST}`}
export function trayFrame(s:number,ops:any[],sf='acp'){return tspOutput('f',{sf,s,ops},`orch${s}`,65_536)}
function tspOutput(verb:string,message:object,id:string,limit:number){
 const json=JSON.stringify(message),header=`${INPUT_APC}${verb};`
 if(Buffer.byteLength(json)+header.length+ST.length<=limit)return `${header}${json}${ST}`
 // TSP treats a parameter-shaped prefix at the start of every chunk as a header.
 const body=Buffer.from(json.replaceAll('=','\\u003d'))
 const prefix=`${header}c=${id};`
 const capacity=limit-prefix.length-ST.length-4
 let frames='',start=0
 while(start<body.length){
  let end=Math.min(start+capacity,body.length)
  while((body[end]&0xc0)===0x80)end--
  frames+=`${prefix}${end<body.length?'m=1;':''}${body.toString('utf8',start,end)}${ST}`
  start=end
 }
 return frames
}
const rank:Record<WorkerStatus,number>={failed:0,running:1,queued:1,done:2,stopped:3}
const avatarStatus={queued:'pending',running:'pending',done:'success',failed:'error',stopped:'warning'} satisfies Record<WorkerStatus,string>
const avatarCss=`[data-role="orch.agent.wrap"] { align-items: flex-start; gap: 8px; }
[data-role="orch.agent.wrap"] > .sf-avatar { margin-top: 4px; flex-shrink: 0; }
[data-role="orch.agent.wrap"] > .sf-agent { flex: 1; min-width: 0; }
[data-role="orch.agent.wrap"] .sf-agent-g { display: none; }
[data-role="orch.avatar"].logo .av-face { background: transparent; border: none; box-shadow: none; padding: 0; }
[data-role="orch.avatar"].logo .av-face svg, [data-role="orch.avatar"].logo .av-face .ico { width: 100%; height: 100%; }`
function providerAvatar(id:string,agent:string,name:string,status:WorkerStatus,size:'xs'|'sm'|'md'='xs'):ViewNode{
 return{id,k:'avatar',p:{role:'orch.avatar',icon:providerProfile(agent).icon,text:name,seed:agent,size,status:avatarStatus[status],title:name}}
}
function txt(id:string,role:string,text:string,extra:any={}){return{id,k:'text',p:{role,text,...extra}}}
function row(id:string,role:string,c:any[],p:any={}){return{id,k:'row',p:{role,...p},c}}
function col(id:string,role:string,c:any[],p:any={}){return{id,k:'col',p:{role,...p},c}}
function btn(id:string,text:string,click:string){return{id,k:'button',p:{text,actions:{click}}}}
function modelLine(w:TrayWorkerSnapshot){return[w.model,w.effort].filter(Boolean).join(' · ')}
function oneLine(text:string){return text.replace(/\s+/g,' ').trim()}
function receiptNode(id:string,match:RegExpMatchArray,worker:TrayWorkerSnapshot|undefined,hidden:boolean,showSummary=false):ViewNode{
 const [,workerId,outcome,body]=match
 const status=outcome==='failed'||outcome==='stopped'?outcome:'done'
 const verb=outcome==='asks'?'asked':status==='done'?'finished':status
 const glyph={done:'✓',failed:'▲',stopped:'■'}[status]
 const meta=worker?[worker.model,`${(worker.elapsedMs/1000).toFixed(1)}s`,`${worker.toolCount} ${worker.toolCount===1?'tool':'tools'}`].filter(Boolean).join(' · '):''
 const details=body.split(/\s+(?:Only call read_worker|Use (?:read_worker|reply_to_worker))\(/,1)[0]
 const subject=details.match(/^:\s*(.+?)(?:\.(?:\s|$)|$)/s)?.[1]
 const parsedLine=details.replace(/^ dispatch \S+ without report_done\.\s*|^[.:]\s*/,'')
 return col(id,'omp.fleet.receipt',[
  row(id+'.head','omp.fleet.receipt.head',[
   worker?providerAvatar(id+'.av',worker.agent,worker.name,status):txt(id+'.glyph','omp.fleet.receipt.glyph',glyph),
   txt(id+'.name','omp.fleet.receipt.name',worker?.name??workerId),
   txt(id+'.verb','omp.fleet.receipt.verb',verb),
   ...(meta?[txt(id+'.meta','omp.fleet.receipt.meta',meta)]:[]),
  ]),
  txt(id+'.line','omp.fleet.receipt.line',oneLine(outcome==='asks'?parsedLine:(showSummary&&worker?.summary)||subject||worker?.summary||parsedLine)),
  row(id+'.acts','omp.fleet.receipt.acts',[btn(id+'.open','Open','tray.open='+workerId)]),
 ],{ref:workerId,status,hidden})
}
function handoffCardNode(id:string,header:ParsedHandoffHeader,fullText:string,hidden:boolean):ViewNode{
 const nextStep=handoffNextStep(fullText)
 const meta=[
  `${header.included}/${header.total} turns`,
  header.omitted?`${header.omitted} omitted`:undefined,
  header.workers?`${header.workers} ${header.workers===1?'worker':'workers'}`:undefined,
 ].filter(Boolean).join(' · ')
 const body:ViewNode[]=[]
 if(nextStep)body.push(md(`${id}.next`,nextStep))
 body.push({id:`${id}.context`,k:'section',p:{head:'Handoff context',collapsible:true,collapsed:true},c:[md(`${id}.full`,fullText)]})
 return{id,k:'card',p:{head:`Handed off from ${header.from} · ${meta}`,tone:'user',hidden},c:body}
}
function splitToolVerb(text:string){
 const [verb,...words]=oneLine(text).replace(/^tern-orchestration:\s*/i,'').split(' ')
 return{verb,rest:words.join(' ')}
}
function isLive(status:WorkerStatus){return status==='running'||status==='queued'}
function trayTime(id:string,w:TrayWorkerSnapshot){
 return{id,k:'elapsed',p:{role:'omp.tray.time',format:'short',...(isLive(w.status)?{age:w.elapsedMs}:{stopped:w.elapsedMs})}}
}
const trayName=(id:string,name:string)=>txt(id,'omp.tray.name',oneLine(name),{wrap:'none'})
function eventRows(w:TrayWorkerSnapshot){return w.events.slice(-8).map((e,i)=>row(`orch.tray.peek.ev.${w.id}.${i}`,'omp.tray.ev',[txt(`orch.tray.peek.ev.${w.id}.${i}.label`,'',`${e.label}${e.target?' '+e.target:''}`)],{state:e.state}))}
function peekNode(w:TrayWorkerSnapshot,readOnly:boolean){
 return col('orch.tray.peek','omp.tray.peek',[
  row('orch.tray.peek.head','omp.tray.peek.head',[
   providerAvatar('orch.tray.peek.av',w.agent,w.name,w.status,'sm'),trayName('orch.tray.peek.name',w.name),
   txt('orch.tray.peek.meta','omp.tray.peek.meta',modelLine(w)),trayTime('orch.tray.peek.time',w),
   btn('orch.tray.peek.open','Open',`tray.open=${w.id}`),
   ...(readOnly?[]:[isLive(w.status)?btn('orch.tray.peek.stop','Stop',`tray.stop=${w.id}`):btn('orch.tray.peek.dismiss','Dismiss',`tray.dismiss=${w.id}`)]),
   btn('orch.tray.peek.close','Close','tray.peek=')
  ]),
  txt('orch.tray.peek.task','omp.tray.peek.task',w.task),
  col('orch.tray.peek.tail','omp.tray.tail',eventRows(w)),
  txt('orch.tray.peek.out','omp.tray.out',w.summary??w.output??'')
 ],{ref:w.id})
}
function card(w:TrayWorkerSnapshot){
 const head:ViewNode[]=[providerAvatar(`${w.id}.av`,w.agent,w.name,w.status),trayName(`${w.id}.name`,w.name),trayTime(`${w.id}.time`,w)]
 if(w.toolCount)head.push(row(`${w.id}.tools`,'omp.tray.tools',[txt(`${w.id}.tc`,'',`/${w.toolCount}`),{id:`${w.id}.gear`,k:'icon',p:{name:'gear'}}]))
 const {verb,rest}=splitToolVerb(w.doing??'')
 const spans=verb?[{t:rest?`${verb} `:verb,s:'strong'},...(rest?[{t:rest}]:[])]:undefined
 const c=[row(`${w.id}.head`,'omp.tray.head',head),txt(`${w.id}.doing`,'omp.tray.doing',oneLine(w.summary??w.task),{spans,wrap:'none'}),row(`${w.id}.meta`,'omp.tray.meta',[txt(`${w.id}.model`,'omp.tray.model',modelLine(w)),txt(`${w.id}.stats`,'omp.tray.stats',w.stats??'')])]
 if(w.status==='failed')c.push(txt(`${w.id}.why`,'omp.tray.why',w.error??'failed'),row(`${w.id}.acts`,'omp.tray.acts',[btn(`${w.id}.result`,'Result',`tray.thread=${w.id}`)]))
 return{id:`orch.tray.${w.id}`,k:'col',p:{role:'omp.tray.card',item:'agent',ref:w.id,status:w.status,look:true},c}
}
export function trayNode(workers:TrayWorkerSnapshot[],peekRef:string|null=null,viewingWorker=false,focus=0,readOnly=false){
 const ws=[...workers].sort((a,b)=>rank[a.status]-rank[b.status]||a.id.localeCompare(b.id))
 const node=col('orch.tray','omp.tray',ws.map(card),{quiet:!viewingWorker&&!ws.some(w=>['queued','running','failed'].includes(w.status)),hidden:ws.length===0,peek:peekRef??undefined,focus})
 const peek=peekRef?ws.find(w=>w.id===peekRef):undefined
 if(peek)node.c.push(peekNode(peek,readOnly))
 return node
}
function textNode(id:string,k:'md'|'code',text:string){return{id,k,p:{text}}}
function md(id:string,text:string){return textNode(id,'md',text)}
type ChecklistStatus='pending'|'active'|'done'|'dropped'|'blocked'
type ChecklistItem={id:string;text:string;status:ChecklistStatus;note?:string}
type ChecklistPhase={id:string;title?:string;items:ChecklistItem[]}
const checklistStatuses:Record<string,ChecklistStatus>={pending:'pending',in_progress:'active',inprogress:'active',active:'active',running:'active',completed:'done',complete:'done',done:'done',dropped:'dropped',cancelled:'dropped',canceled:'dropped',blocked:'blocked',failed:'blocked',error:'blocked'}
function checklistStatus(status:unknown){
 return typeof status==='string'?checklistStatuses[status.toLowerCase().replace(/[\s-]+/g,'_')]??'pending':'pending'
}
function checklistItem(item:unknown,phaseIndex:number,itemIndex:number):ChecklistItem|undefined{
 const source=typeof item==='string'?{text:item}:item&&typeof item==='object'?item as Record<string,any>:undefined
 if(!source)return
 const text=[source.text,source.content,source.subject,source.task,source.title].find(value=>typeof value==='string'&&value.trim())
 if(typeof text!=='string')return
 const note=typeof source.note==='string'&&source.note.trim()?source.note:undefined
 return{id:typeof source.id==='string'&&source.id?source.id:`p${phaseIndex}.i${itemIndex}`,text:text.trim(),status:checklistStatus(source.status),...(note?{note}:{})}
}
function normalizeChecklistPhases(value:unknown):ChecklistPhase[]|undefined{
 if(!Array.isArray(value))return
 const phases:ChecklistPhase[]=[]
 for(const [phaseIndex,entry] of value.entries()){
  const phase=entry&&typeof entry==='object'?entry as Record<string,any>:{}
  const items=(Array.isArray(phase.items)?phase.items:[]).flatMap((item,itemIndex)=>{
   const normalized=checklistItem(item,phaseIndex,itemIndex)
   return normalized?[normalized]:[]
  })
  phases.push({id:typeof phase.id==='string'&&phase.id?phase.id:`phase-${phaseIndex}`,
   ...(typeof phase.title==='string'&&phase.title?{title:phase.title}:{}),items})
 }
 return phases
}
function normalizeChecklistItems(items:unknown,phaseId:string){
 if(!Array.isArray(items))return
 return normalizeChecklistPhases([{id:phaseId,items}])
}
function phasesHaveItems(phases:ChecklistPhase[]|undefined){
 return !!phases?.some(phase=>phase.items.length>0)
}
function phasesFromTodoValue(value:any,depth=0):ChecklistPhase[]|undefined{
 if(typeof value==='string')return depth?parseTodoText(value):undefined
 if(!value||typeof value!=='object'||depth>4)return
 if(Array.isArray(value))return normalizeChecklistItems(value,'todos')
 if(Array.isArray(value.phases))return normalizeChecklistPhases(value.phases)
 if(Array.isArray(value.todos))return normalizeChecklistItems(value.todos,'todos')
 if(Array.isArray(value.entries))return normalizeChecklistItems(value.entries,'plan')
 for(const key of ['phases','todos','entries','plan','rawInput','input','arguments','update','params']){
  const nested=phasesFromTodoValue(value[key],depth+1)
  if(nested)return nested
 }
}
function parseTodoText(text:string){
 const trimmed=text.trim()
 if(!trimmed)return
 const candidates=[trimmed]
 const first=trimmed.indexOf('{'),last=trimmed.lastIndexOf('}')
 if(first>=0&&last>first)candidates.push(trimmed.slice(first,last+1))
 for(const candidate of candidates){
  try{
   const phases=phasesFromTodoValue(JSON.parse(candidate))
   if(phases)return phases
  }catch{}
 }
 const items=[]
 for(const line of text.split(/\r?\n/)){
  const match=line.match(/^\s*(?:[-*+]|\d+[.)])\s+\[([ xX>!~-])\]\s+(.+?)\s*$/)
  if(match)items.push({text:match[2],status:match[1].toLowerCase()==='x'?'done':match[1]==='>'?'active':match[1]==='!'?'blocked':match[1]==='-'||match[1]==='~'?'dropped':'pending'})
 }
 if(items.length)return normalizeChecklistItems(items,'todos')
}
function planChecklistPhases(plan:PlanStep[]|undefined,prefix:string):ChecklistPhase[]|undefined{
 if(!plan?.length)return
 return [{id:'plan',items:plan.map((step,index)=>({
  id:`${prefix}.plan.${index}`,text:step.content,
  status:step.status==='in_progress'?'active':step.status==='completed'?'done':'pending',
 }))}]
}
function checklistHudNode(id:string,phases:ChecklistPhase[]):ViewNode{
 return{id,k:'checklist',p:{role:'omp.hud.todo',mode:'hud',phases}}
}
function workerHudNode(plan:PlanStep[]|undefined):ViewNode|undefined{
 const phases=planChecklistPhases(plan,'orch.worker.hud.todo')
 return phasesHaveItems(phases)?checklistHudNode('orch.worker.hud.todo',phases!):undefined
}
type ToolHead={title?:string;target?:string;targetKind?:string}
const commandToolVerbs=new Set(['bash','ran','run','shell','terminal','execute','exec'])
const patternToolVerbs=new Set(['grep','glob','rg','find'])
const queryToolVerbs=new Set(['search','query','web search'])
const pathToolVerbs=new Set(['read','edit','write','open','delete','move','copy','list','ls','notebook'])
function pathLikeTarget(target:string){
 return /^(?:[A-Za-z]:[\\/]|\\\\|\/|~[\\/]|\.{1,2}[\\/]|(?:[\w. -]+[\\/])+)/.test(target)
  ||/^[^\s]+\.[A-Za-z0-9]{1,12}(?::\d+(?:-\d+)?)?$/.test(target)
}
function inferToolTargetKind(verb:string|undefined,target:string){
 const name=(verb??'').toLowerCase().split(/\s+/,1)[0]
 if(commandToolVerbs.has(name))return 'command'
 if(patternToolVerbs.has(name))return 'pattern'
 if(queryToolVerbs.has(name))return 'query'
 if(pathToolVerbs.has(name)||pathLikeTarget(target))return 'path'
 return 'text'
}
const toolVerbPattern=/^(Read|Edit|Write|Open|Delete|Move|Copy|Bash|Ran|Run|Shell|Terminal|Execute|Grep|Glob|Rg|Search|List|LS)\s+(.+)$/
const toolVerbFillers:Record<string,RegExp>={Read:/^(?:file|at)(?:\s+|$)/,Edit:/^file(?:\s+|$)/,Write:/^(?:file|to)(?:\s+|$)/,Run:/^command(?:\s+|$)/,Execute:/^command(?:\s+|$)/,Search:/^for(?:\s+|$)/,List:/^(?:files|directory|dir)(?:\s+|$)/}
export function normalizeToolHead(title?:string,target?:string,kind?:string):ToolHead{
 const inferred=(verb:string|undefined,argument:string)=>{
  const targetKind=inferToolTargetKind(verb,argument)
  return targetKind==='text'?undefined:targetKind
 }
 if(target?.trim())return{title,target,targetKind:kind??inferred(title,target)}
 if(!title)return{title,target,targetKind:kind}
 const match=title.match(toolVerbPattern)
 if(!match)return{title,target,targetKind:kind}
 const [,verb,rest]=match
 let argument=rest.trim()
 argument=argument.replace(toolVerbFillers[verb]??/^$/,'').trim()
 if(!argument)return{title,target,targetKind:kind}
 if(pathToolVerbs.has(verb.toLowerCase())&&!pathLikeTarget(argument)&&/\s/.test(argument))return{title,target,targetKind:kind}
 return{title:verb,target:argument,targetKind:kind??inferred(verb,argument)}
}
const agentStatus:Record<WorkerStatus,string>={queued:'pending',running:'running',done:'done',failed:'failed',stopped:'aborted'}
const thinking:Record<string,string>={xhigh:'thinkingXhigh',high:'thinkingHigh',medium:'thinkingMedium',low:'thinkingLow',minimal:'thinkingMinimal'}
export function inlineAgentNode(w:TrayWorkerSnapshot,age:number|undefined,hidden:boolean):ViewNode{
 const id=`orch.agent.${w.id}`,task=oneLine(w.task)
 const {verb,rest}=splitToolVerb(w.doing??'')
 const nativeAgent:ViewNode={id,k:'agent',p:{
  name:w.name,agent:w.agent||'codex',badges:[...(w.mode?[{text:w.mode}]:[]),{text:'background'},...(w.queuedCount?[{text:`${w.queuedCount} queued`,tone:'info'}]:[])],
  task:task.length<=120?task:`${task.slice(0,119).replace(/[\uD800-\uDBFF]$/,'')}…`,
  status:agentStatus[w.status],model:w.model,thinking:w.effort?thinking[w.effort]:undefined,
  stats:{
   done:w.status==='running'?w.planDone:undefined,
   tools:w.toolCount>0?w.toolCount:undefined,
   context:w.contextPct!=null?Math.min(1,Math.max(0,w.contextPct/100)):undefined,
   tokens:w.contextPct==null?w.tokens:undefined,
   ...(isLive(w.status)?{age:age??w.elapsedMs}:{took:w.elapsedMs})
  },
  tool:w.status==='running'&&verb?{name:verb,intent:rest}:undefined,
  collapsible:true,collapsed:true,hidden:false
 },c:[md(`${id}.body`,w.summary&&w.status!=='running'?w.summary:w.task),
  row(`${id}.acts`,'omp.agent.acts',[btn(`${id}.open`,'Open chat',`tray.open=${w.id}`)])]}
 return row(`orch.agent.wrap.${w.id}`,'orch.agent.wrap',[
  providerAvatar(`${id}.av`,w.agent,w.name,w.status,'sm'),nativeAgent
 ],{align:'start',gap:'xs',hidden})
}
type WorkerDraft={text:string;cursor:number}
const workerInputId=(id:string)=>`orch.worker.input.${id}`
function followupMode(w:TrayWorkerSnapshot){
 return w.status==='running'&&providerProfile(w.agent).steering!=='none'?'steer':'queue'
}
function workerName(w:Pick<TrayWorkerSnapshot,'name'|'agent'>){
 const name=oneLine(w.name)
 return !name||/^w_[a-f0-9]+$/i.test(name)?`${w.agent} worker`:name
}
function workerComposer(w:TrayWorkerSnapshot,draft:WorkerDraft,readOnly:boolean,cwd?:string):ViewNode{
 const name=workerName(w),live=isLive(w.status),steer=followupMode(w)==='steer'
 const send=steer?'Steer (queue if unavailable)':live?'Queue follow-up':'Send'
 const menu=live?[{id:`orch.worker_interrupt=${w.id}`,label:'Interrupt and send',icon:'stop',danger:true}]:undefined
 const usage=w.contextPct!=null?`${Math.round(w.contextPct)}% context`:w.tokens!=null?`${w.tokens.toLocaleString()} tokens`:w.stats
 const model=[w.agent,modelLine(w)].filter(Boolean).join(' · ')
 return col('orch.worker.composer','omp.editor',[
  row('orch.composer.focus','omp.composer.focus',[
   txt('orch.composer.agent','omp.composer.agent',name,{wrap:'none'}),
   txt('orch.worker.status','',[w.status,usage].filter(Boolean).join(' · '),{tone:'muted',wrap:'none',grow:1}),
   {id:'orch.composer.exit',k:'button',p:{text:'Back to Main',icon:'back',size:'sm',variant:'quiet',role:'omp.composer.exit',composerPart:'exit',actions:{click:'orch.exit_worker'}}}
  ],{align:'center',gap:'sm'}),
  row('orch.worker.line','omp.composer.line',[{id:workerInputId(w.id),k:'editor',p:{
   ...draft,key:'input',maxLines:18,readonly:readOnly,sendable:false,
   placeholder:readOnly?'Read-only worker view':`${live&&!steer?'Queue a message for':'Message'} ${name}`
  }}],{align:'start',gap:'sm',key:'line',composerPart:'fold-row'}),
  row('orch.worker.bar','omp.composer.bar',[
   row('orch.worker.model','omp.composer.model',[
    {id:'orch.worker.model.icon',k:'icon',p:{key:'icon',name:providerProfile(w.agent).icon}},
    txt('orch.worker.model.name','',w.model||w.agent,{key:'name',wrap:'none'}),
    ...(w.effort?[txt('orch.worker.effort','omp.composer.effort',w.effort,{tone:'muted',wrap:'none',composerPart:'effort'})]:[])
   ],{align:'center',gap:'xs',key:'model',composerPart:'model',title:model}),
   {id:'orch.worker.extras',k:'status',p:{grow:1,key:'extras',role:'omp.composer.extras',composerPart:'extras',transparent:true},c:[
    ...(w.mode?[{id:'orch.worker.mode',k:'seg',p:{role:'omp.composer.mode',icon:'shield',text:w.mode,priority:1}}]:[]),
    ...(cwd?[{id:'orch.worker.cwd',k:'seg',p:{icon:'folder',text:win32.basename(cwd)||cwd,title:cwd,min:{w:'6ch'}}}]:[])
   ]},
   ...(!readOnly&&live?[{id:'orch.worker.stop',k:'icon',p:{role:'omp.composer.stop',name:'stop',title:'Stop (Esc)',aria:'Stop worker',actions:{click:`tray.stop=${w.id}`}}}]:[]),
   ...(readOnly?[]:[{id:'orch.worker.send',k:'kbd',p:{keys:['enter'],key:'send',role:'omp.composer.send',title:`${send} (Enter)`,aria:send,
    actions:{click:`orch.worker_send=${w.id}`,menu}}}])
  ],{align:'center',gap:'sm',key:'bar',composerPart:'bar',responsive:true})
 ],{key:'composer',composerPart:'composer',markdown:true,foldUnfocused:true})
}
function toolDiffNode(id:string,diff:ToolDiff):ViewNode{
 const lines=(text:string|undefined)=>text?text.replace(/\r\n/g,'\n').replace(/\n$/,'').split('\n'):[]
 const old=lines(diff.oldText),next=lines(diff.newText)
 let first=0,last=0
 while(first<old.length&&first<next.length&&old[first]===next[first])first++
 while(last<old.length-first&&last<next.length-first&&old[old.length-1-last]===next[next.length-1-last])last++
 const start=Math.max(0,first-3)
 const patch=[...old.slice(start,first).map(line=>' '+line),...old.slice(first,old.length-last).map(line=>'-'+line),
  ...next.slice(first,next.length-last).map(line=>'+'+line),...old.slice(old.length-last,old.length-last+3).map(line=>' '+line)]
 return {id,k:'diff',p:{path:diff.path,title:diff.path,hunks:first===old.length&&first===next.length?[]:[{oldStart:start+1,newStart:start+1,lines:patch}]}}
}
export function workerChatBlocks({worker:w,dispatches,tools,transcript,plan=w.plan,queuedMessages}:WorkerView,readOnly=false):ViewNode[]{
 const id=`orch.chat.${w.id}`,running=w.status==='running'||w.status==='queued'
 const age=Math.max(0,(w.settledAt??Date.now())-(w.startedAt??w.createdAt))
 const badgeTone={queued:'pending',running:'info',done:'success',failed:'error',stopped:'warning'}[w.status]
 const blocks:ViewNode[]=[col(`${id}.status`,'omp.status-block',[
  row(`${id}.head`,'',[
   providerAvatar(`${id}.av`,w.agent,workerName(w),w.status,'sm'),
   txt(`${id}.name`,'',workerName(w),{tone:'accent'}),
   {id:`${id}.badge`,k:'badge',p:{text:w.status,tone:badgeTone}},
   btn(`${id}.back`,'Back to Main','orch.exit_worker'),
   ...(readOnly?[]:[running?btn(`${id}.stop`,'Stop',`tray.stop=${w.id}`):btn(`${id}.dismiss`,'Dismiss',`tray.dismiss=${w.id}`)])
  ],{gap:'sm'}),
  txt(`${id}.meta`,'',[w.executedModel??w.model,w.executedEffort??w.effort,w.currentMode??w.mode].filter(Boolean).join(' · '),{tone:'muted'}),
  row(`${id}.stats`,'',[
   {id:`${id}.elapsed`,k:'elapsed',p:running?{age}:{stopped:age}},
   txt(`${id}.usage`,'',[`${w.toolCount} ${w.toolCount===1?'tool':'tools'}`,
    w.tokens!=null?`${w.tokens.toLocaleString()} tokens`:undefined,
    w.contextPct!=null?`${Math.round(w.contextPct)}% context`:undefined].filter(Boolean).join(' · '),{tone:'muted'})
  ],{gap:'sm'})
 ],{gap:'xs'})]
 if(plan?.length){
  const phases=planChecklistPhases(plan,id)!
  blocks.push({id:`${id}.plan`,k:'checklist',p:{phases:[{...phases[0],collapsed:false}]}})
 }
 for(const [index,d] of dispatches.entries()){
  const root=`${id}.${d.id}`
  blocks.push(col(`${root}.prompt`,'omp.user',[
   {id:`${root}.bubble`,k:'card',p:{head:d.followUpOf?'Follow-up':'Dispatched Task',tone:'user'},c:[md(`${root}.task`,d.task)]}
  ],{chatPart:'prompt'}))
  const entries=transcript.filter(e=>e.dispatchId===d.id)
  const timeline:{time:number;node:ViewNode;thought?:ViewNode}[]=[]
  for(const e of tools.filter(e=>e.dispatchId===d.id)){
   const key=`${root}.tool.${e.id}`
   const children:ViewNode[]=e.output?[textNode(`${key}.output`,'code',e.output)]:[]
   for(const [index,diff] of (e.diffs??[]).entries())children.push(toolDiffNode(`${key}.diff.${index}`,diff))
   const head=normalizeToolHead(e.label||'Tool',e.target&&!e.label.includes(e.target)?e.target:undefined)
   timeline.push({time:e.t0,node:{id:key,k:'tool',p:{title:head.title??'Tool',name:e.kind,meta:e.cwd?[e.cwd]:undefined,exit:e.exitCode,
    target:head.target,targetKind:head.targetKind,
    status:e.state==='run'?'running':e.state==='err'?'error':'done',collapsible:true,collapsed:true,took:Math.max(0,(e.t1??e.t0)-e.t0)},
    c:children}})
  }
  for(const [i,e] of entries.entries()){
   const key=`${root}.entry.${e.id??i}`
   if(e.kind==='thought'){
    const thought={id:`${key}.thought`,k:'section',p:{role:'omp.thinking',chatPart:'thought',head:'Thought',collapsible:true,collapsed:true,took:0},c:[md(`${key}.text`,e.text)]}
    timeline.push({time:e.createdAt,node:col(key,'omp.assistant',[thought],{chatPart:'reply'}),thought})
   }else if(e.kind==='message')timeline.push({time:e.createdAt,node:col(key,'omp.assistant',[md(`${key}.text`,e.text)],{chatPart:'reply'})})
   else if(e.kind!=='report')timeline.push({time:e.createdAt,node:md(key,e.text)})
  }
  timeline.sort((a,b)=>a.time-b.time)
  for(const [i,{time,node,thought}] of timeline.entries()){
   if(thought?.p)thought.p.took=Math.max(0,(timeline[i+1]?.time??d.finishedAt??time)-time)
   blocks.push(node)
  }
  const latest=index===dispatches.length-1
  if(latest&&w.output&&!entries.some(e=>e.kind==='message'))blocks.push(col(`${root}.reply`,'omp.assistant',[md(`${root}.output`,w.output)],{chatPart:'reply'}))
  const report=entries.filter(e=>e.kind==='report').at(-1)
  if(d.reported||report||(latest&&!running&&w.summary)){
   const files=report?.report?.files_modified??(latest?w.filesModified:[])
   const path=report?.report?.report_path??(latest?w.reportPath:undefined)
   const body=[md(`${root}.summary`,report?.text??(latest?w.summary??'':''))]
   if(files.length)body.push(textNode(`${root}.files`,'code',['Files modified',...files].join('\n')))
   if(path)body.push(textNode(`${root}.reportPath`,'code',`Report file\n${path}`))
   blocks.push({id:`${root}.report`,k:'card',p:{head:`Report · ${d.status}`,tone:d.status==='done'?'success':'error'},c:body})
  }
  if(latest&&running&&!entries.some(e=>e.kind==='message'||e.kind==='thought'))blocks.push({id:`${root}.working`,k:'shimmer',p:{text:'Working…'}})
 }
 if(w.error)blocks.push(txt(`${id}.error`,'',w.error,{tone:'error'}))
 for(const message of queuedMessages??[]){
  const key=`${id}.queued.${message.id}`
  blocks.push({id:key,k:'card',p:{head:'Queued follow-up',tone:'info'},c:[md(`${key}.text`,message.task)]})
 }
 return blocks
}
type ViewNode={id:string;k:string;p?:Record<string,any>;c?:ViewNode[]}
function updateView(ops:any[],before:ViewNode,after:ViewNode){
 const props:Record<string,any>={}
 const oldProps=before.p??{},newProps=after.p??{}
 if(after.k==='elapsed'&&newProps.role==='omp.tray.time'&&oldProps.age!=null&&newProps.age!=null)newProps.age=oldProps.age
 for(const key of new Set([...Object.keys(oldProps),...Object.keys(newProps)])){
  if(JSON.stringify(oldProps[key])===JSON.stringify(newProps[key]))continue
  if(key==='text'&&after.k==='md'&&typeof oldProps.text==='string'&&newProps.text?.startsWith(oldProps.text)){
   ops.push(['text',after.id,'append',newProps.text.slice(oldProps.text.length)])
  }else props[key]=newProps[key]??null
 }
 if(Object.keys(props).length)ops.push(['set',after.id,props])
 updateChildren(ops,after.id,before.c??[],after.c??[])
}
function updateChildren(ops:any[],parentId:string,before:ViewNode[],children:ViewNode[],anchor:string|null=null,reorder=false){
 const oldChildren=new Map(before.map(node=>[node.id,node])),ids=new Set(children.map(node=>node.id))
 for(const id of oldChildren.keys())if(!ids.has(id))ops.push(['del',id])
 for(let i=children.length-1;i>=0;i--){
  const node=children[i],old=oldChildren.get(node.id)
  if(old){
   if(reorder)ops.push(['move',node.id,parentId,anchor])
   updateView(ops,old,node)
  }
  else ops.push(['add',node.id,parentId,anchor,node])
  anchor=node.id
 }
}
export function tapeNode(workers:TrayWorkerSnapshot[]){
 const times=workers.flatMap(w=>w.events.flatMap(e=>[e.t0,e.t1])).filter((x):x is number=>!!x)
 const start=times.length?Math.min(...times):Date.now(),nowMs=Date.now()
 return{id:'orch.overlay.tape',k:'overlay',p:{role:'omp.overlay.tape',size:'full',modal:true},c:[col('orch.tape','omp.tape',workers.map(w=>({id:`orch.tape.${w.id}`,k:'col',p:{role:'omp.tape.lane',ref:w.id,name:w.name,kind:'agent',status:w.status,meta:modelLine(w)},c:w.events.map((e,i)=>({id:`orch.tape.${w.id}.${e.id??i}`,k:'row',p:{role:'omp.tape.span',t0:e.t0,t1:e.t1,state:e.state,label:e.label}}))})),{start,now:nowMs,follow:true})]}
}
type SendMode='interrupt'|'queue'|'steer'
export interface TspEvents{
 workers():TrayWorkerSnapshot[]
 readOnly?():boolean
 workerView?(id:string):Promise<WorkerView|undefined>
 sendWorker?(id:string,text:string,mode:SendMode):void
 widgetOpen?(id:string):void
 widgetEvent?(id:string,event:string,data:any):void
 action(act:string,value?:string):void
 resize?(cols:number,rows:number):void
 traceAction?(action:string,id:string):void
 modeChanged?(mode:NormalizedPermissionMode):void
 resumeOutput?(bytes:Uint8Array):void
 loadReadImage?(path:string):Promise<LoadedReadImage|undefined>
}
function actionTarget(act:string,j:any){
 const [name,value]=act.split('=')
 const ref=value??(name==='agent.steer'?j.value:undefined)??j.ref??j.item??j.value??j.id??''
 return {name,value,ref:String(ref).replace(/^orch\.tray\./,'')}
}
type ToolCandidate={id:string;parentId:string;kind:string;text:string;textId?:string;delegate?:boolean;workerId?:string;hidden?:boolean}
type InlineAgent={toolNodeId:string|null;parentId:string;mounted?:ViewNode;ompTurnId?:string;before?:string|null;tail?:string}
type ReadPreviewEntry={toolId:string;parentId:string;path:string;loaded?:LoadedReadImage;mounted?:ViewNode;loading:boolean}
type WakePrompt={texts:Map<string,string>;receipts:ViewNode[];hidden:boolean}
type TrackedNode={id:string;parentId:string;k:string;role?:string;chatPart?:string;title?:string;target?:string;targetKind?:string;name?:string;status?:string;text:string;children:string[]}
type DockProps={role?:string|null;hidden?:boolean|null;quiet?:boolean|null;main?:boolean|null;peek?:string|null;focus?:number|null;hub?:boolean|null;text?:string|null;label?:string|null;spans?:unknown}
type DockNode={parent:string;k:string;props:DockProps}
type WorkerScreen={
 id:string;workerId:string;sequence:number;acked:number
 composer:ViewNode;tray:ViewNode;chat:ViewNode[];peek:string|null;dirty:boolean;draftDirty:boolean;todo?:ViewNode
 tape:boolean;showTape:boolean
}
const workerScreenPrefix='orch.worker.screen.'
const wakePattern=/^Worker (w_[a-f0-9]+) (done|failed|stopped|finished|asks)\b([\s\S]*)$/
const ompReceiptMarker='[tern-orch-receipt] '
function nodeContent(props:Record<string,unknown>){
 if(typeof props.text==='string')return props.text
 if(Array.isArray(props.lines))return props.lines.filter(line=>typeof line==='string').join('\n')
 return ''
}
function spanText(span:unknown):string{
 if(typeof span==='string')return span
 if(Array.isArray(span))return span.map(spanText).join('')
 if(span&&typeof span==='object'&&'text'in span)return spanText(span.text)
 if(span&&typeof span==='object'&&'t'in span)return spanText(span.t)
 return ''
}
export class TspProxy{
 inApc=false;composerSeen=false;outS=0;outToChildS=new Map<number,number>();trayActive=false;dirty=false;peekRef:string|null=null
 surfaceId='acp'
 surfaceKind:'acp'|'omp'='acp'
 currentMode?:NormalizedPermissionMode
 get coordinatorMode(){return this.currentMode}
 private outBuf:Buffer<ArrayBufferLike>=Buffer.alloc(0)
 private activeChunk?:{id:string;verb:string;frames:Buffer[];bodies:Buffer[];sessionEnded?:boolean}
 private apcLimit=65_536
 private cols?:number
 private rows?:number
 private pendingTeardownOps:any[][]=[]
 private pendingInjectedOps:any[][]=[]
 private rawOutput?:Buffer[]
 private mainSeen?:boolean
 private startedAt=Date.now()
 private fallbackWorkers=new Set<string>()
 private rewoundWorkers=new Set<string>()
 private previousWorkers?:Set<string>
 currentCwd?:string
 private osc7Pending=''
 private mainChildIds=new Set<string>()
 private hiddenMainIds=new Set<string>()
 private nodeParent=new Map<string,string>()
 private mainNodes=new Map<string,TrackedNode>()
 private toolCandidates=new Map<string,ToolCandidate>()
 private inlineAgents=new Map<string,InlineAgent>()
 private helloKinds?:Set<string>
 private widgets=new Map<string,WidgetSpec>()
 private mountedWidgets=new Set<string>()
 private widgetsHidden=false
 private readPreviews=new Map<string,ReadPreviewEntry>()
 private readPreviewsHidden=false
 private readPreviewGen=0
 private sentBlobs=new Set<string>()
 private pendingControlFrames:string[]=[]
 private pendingBlobQueryIds:string[]=[]
 private composerImages=new ComposerImageBridge((blob,cached)=>{
  this.publishBlob(blob,cached)
  this.flushDecorations()
 },ops=>this.injectOps(ops))
 private wakePrompts=new Map<string,WakePrompt>()
 private userToolRows=new Set<string>()
 private composerControls=new Map<string,boolean>()
 private dockNodes=new Map<string,DockNode>()
 private composerId:string|undefined
 private composerLineId:string|undefined
 private composerBarId:string|undefined
 private composerInputId:string|undefined
 private nativeHudActivityId:string|undefined
 private nativeHudTodoId:string|undefined
 private hudTodoNodes:ViewNode[]=[]
 private hudTodoParent:string|undefined
 private mainTodoSource:string|undefined
 private mainTodoPhases:ChecklistPhase[]|undefined
 private workerHudPlan:PlanStep[]|undefined
 private toolDisplayHeads=new Map<string,ToolHead>()
 private nativeTrayId:string|undefined
 private nativePeekId:string|undefined
 private suppressedNativePeekId:string|undefined
 private nativeTrayOrderDirty=false
 private hudMounted=false
 private trayAnchor:string|null=null
 private nativeScreens=new Set<string>()
 private supportsWorkerScreen=false
 private credits?:number
 private outstandingMain=new Set<number>()
 private blockedChild?:{verb:string;message:any;frames:Buffer[];sessionEnded:boolean}
 private get mainFull(){return this.credits!==undefined&&this.outstandingMain.size>=this.credits}
 private screenSerial=0
 private screen?:WorkerScreen
 private get activeWorkerId(){return this.screen?.workerId??this.viewingWorkerId}
 private trayFocus=0
 private tray?:ViewNode
 private avatarStylesInstalled=false
 private tapeOpen=false
 private viewingWorkerId:string|null=null
 private workerChat:ViewNode[]=[]
 private workerViewIds:string[]=[]
 private workerComposer?:ViewNode
 private workerDrafts=new Map<string,WorkerDraft>()
 private workerUndo=new Map<string,WorkerDraft[]>()
 private workerRequest?:{id:string;fetching:boolean;dirty:boolean;cwd?:string}
 private pendingView?:WorkerView
 private pendingExit=false
 private inputDecoder=new TextDecoder('utf-8',{ignoreBOM:true})
 private inputBuf=''
 private inputFragments:string[]=[]
 private coordinatorPaste=false
 private localInputPending=false
 private discardLocalInput=false
 private discardPasteEnd:number|undefined
 private fetchedAt:number|undefined
 private attachedSession=false
 constructor(private events:TspEvents,private writeInjected:(s:string)=>void,private identity?:SessionIdentityTracker,private sourceAgent?:string){}
 output(chunk:Uint8Array):Uint8Array{
  this.outBuf=this.outBuf.length?Buffer.concat([this.outBuf,chunk]):Buffer.from(chunk)
  const output=this.drainChildOutput()
  this.flushDecorations()
  return output
 }
 private drainChildOutput(){
  const out:Buffer[]=[]
  const plain=(bytes:Buffer)=>{
   if(bytes.length){
    this.trackOsc7(bytes)
    out.push(bytes.includes(DA1)?Buffer.from(bytes.toString('latin1').replaceAll(DA1,''),'latin1'):bytes)
    if(this.identity){
     this.rawOutput=out
     try{this.identity.feed(bytes)}finally{this.rawOutput=undefined}
    }
   }
  }
  if(this.blockedChild&&!this.mainFull){
   const {verb,message,frames,sessionEnded}=this.blockedChild
   this.blockedChild=undefined
   this.forwardChildFrame(verb,message,frames,sessionEnded,out)
  }
  while(!this.blockedChild){
   const at=this.outBuf.indexOf(INPUT_APC)
   const local=this.surfaceKind==='acp'?this.composerImages.localRead:undefined
   const read=local&&at!==0?this.outBuf.subarray(0,at<0?undefined:at).indexOf(local):-1
   if(read>=0){
    plain(this.outBuf.subarray(0,read))
    this.outBuf=this.outBuf.subarray(read)
    const end=this.outBuf.indexOf(ST),bel=this.outBuf.indexOf(7)
    if(end<0&&bel<0)break
    this.outBuf=this.outBuf.subarray(bel>=0&&(end<0||bel<end)?bel+1:end+2)
    continue
   }
   if(at<0){
    const esc=this.outBuf.lastIndexOf(27)
    const tail=esc<0?'':this.outBuf.toString('latin1',esc)
    const end=tail&&(INPUT_APC.startsWith(tail)||DA1.startsWith(tail)||local?.startsWith(tail))?esc:this.outBuf.length
    plain(this.outBuf.subarray(0,end))
    this.outBuf=this.outBuf.subarray(end)
    break
   }
   if(at>0){plain(this.outBuf.subarray(0,at));this.outBuf=this.outBuf.subarray(at)}
   const end=this.outBuf.indexOf(ST,INPUT_APC.length)
   if(end<0)break
   const frame=this.outBuf.subarray(0,end+2);this.outBuf=this.outBuf.subarray(end+2)
   this.identity?.feed(frame)
   this.rewriteOutputFrame(frame,out)
  }
  this.inApc=!!this.activeChunk||!this.blockedChild&&this.outBuf.length>0
  return Buffer.concat(out)
 }
 private flushDecorations(){
  if(this.inApc)return
  for(const frame of this.pendingControlFrames.splice(0))this.writeInjected(frame)
  if(!this.mainFull&&(this.pendingTeardownOps.length||this.pendingInjectedOps.length)){
   this.injectOps([...this.pendingTeardownOps.splice(0),...this.pendingInjectedOps.splice(0)].flat())
  }
  if(this.composerSeen&&!this.avatarStylesInstalled){
   this.avatarStylesInstalled=true
   this.writeInjected(tspOutput('s',{sf:this.surfaceId,name:'orch-avatars',css:avatarCss},'orch-avatars',this.apcLimit))
  }
  this.flushWorkerChat()
  this.flushWidgets()
  this.flushReadPreviews()
  this.flushTray()
 }
 private nextOutS(childS?:number){
  if(childS!==undefined&&childS>this.outS)this.outS=childS
  else this.outS++
  this.outstandingMain.add(this.outS)
  return this.outS
 }
 private rewriteOutputFrame(frame:Buffer,out:Buffer[]){
  const semi=frame.indexOf(59,INPUT_APC.length)
  if(semi<0){out.push(frame);return}
  const verb=frame.toString('ascii',INPUT_APC.length,semi)
  let offset=semi+1,id:string|undefined,more=false
  const body=frame.toString('latin1',offset,frame.length-2)
  for(let rest=body,parameter; (parameter=rest.match(chunkParameter)); rest=rest.slice(parameter[0].length)){
   offset+=parameter[0].length
   if(parameter[1]==='c')id=parameter[2]
   if(parameter[1]==='m')more=parameter[2]==='1'
  }
  if(this.activeChunk&&(this.activeChunk.id!==id||this.activeChunk.verb!==verb)){
   out.push(...this.activeChunk.frames);this.activeChunk=undefined
  }
  let frames=[frame],payload=frame.subarray(offset,-2),sessionEnded=false
  if(id!==undefined){
   const chunk=this.activeChunk??={id,verb,frames:[],bodies:[]}
   chunk.frames.push(frame);chunk.bodies.push(payload)
   if(more)return
   this.activeChunk=undefined
   frames=chunk.frames;payload=Buffer.concat(chunk.bodies);sessionEnded=!!chunk.sessionEnded
  }
  if(verb!=='f'&&verb!=='o'&&verb!=='x'){out.push(...frames);return}
  let message
  try{message=JSON.parse(payload.toString('utf8'))}catch{out.push(...frames);return}
  this.forwardChildFrame(verb,message,frames,sessionEnded,out)
 }
 private forwardChildFrame(verb:string,j:any,frames:Buffer[],sessionEnded:boolean,out:Buffer[]){
  try{
   const restores=verb==='x'&&j.id===this.surfaceId&&j.keep!==false&&(!!this.viewingWorkerId||this.pendingTeardownOps.length>0)
   const mainFrame=verb==='f'&&j.sf===this.surfaceId&&Number.isSafeInteger(j.s)&&Array.isArray(j.ops)
   if(this.mainFull&&(mainFrame||restores)){
    this.blockedChild={verb,message:j,frames,sessionEnded}
    return
   }
   if(verb!=='f'){
    const kind=j.id==='acp'?'acp':j.role==='omp.session'&&typeof j.id==='string'&&j.id?'omp':undefined
    if(verb==='o'&&kind&&j.mode!=='screen'){
     if(this.screen){this.screen=undefined;void this.refreshWorkerChat()}
     if(!j.adopt||this.surfaceId!==j.id){
      this.composerImages.reset()
      this.surfaceId=j.id;this.surfaceKind=kind
      this.avatarStylesInstalled=false;this.mainSeen=false
      this.outToChildS.clear();this.outstandingMain.clear()
      this.pendingInjectedOps.length=0;this.pendingTeardownOps.length=0
      this.wakePrompts.clear();this.forgetMainTree('main',[],new Set())
      this.mainChildIds.clear();this.hiddenMainIds.clear();this.rewoundWorkers.clear()
      this.nativeScreens.clear();this.peekRef=null;this.tapeOpen=false
      this.resetDock()
      this.setCoordinatorMode()
     }else if(this.mainChildIds.size||this.mountedWidgets.size)this.mainSeen=true
    }else if(verb==='x'&&j.id===this.surfaceId){
     this.composerImages.reset()
     if(this.screen)out.push(Buffer.from(apc('x',{id:this.screen.id})))
     this.screen=undefined
     this.workerRequest=undefined;this.pendingView=undefined;this.pendingExit=false
     if(restores){
      const ops=this.pendingTeardownOps.splice(0).flat()
      if(this.viewingWorkerId)ops.push(...this.restoreCoordinator())
      this.injectOps(ops,out)
     }else{
      this.viewingWorkerId=null;this.workerChat=[];this.workerViewIds=[]
     }
     if(this.localInputPending||this.discardLocalInput||this.discardPasteEnd!==undefined){
      this.inputBuf='';this.inputFragments=[];this.inputDecoder.decode()
     }
     this.discardLocalInput=false;this.localInputPending=false;this.discardPasteEnd=undefined
     this.pendingInjectedOps.length=0;this.pendingTeardownOps.length=0
     this.resetDock();this.mainSeen=false
     this.setCoordinatorMode()
    }else if(verb==='o'&&j.mode==='screen'){
     this.nativeScreens.clear()
     this.nativeScreens.add(j.id)
     this.screen=undefined
    }else if(verb==='x'&&this.nativeScreens.delete(j.id)&&this.workerRequest)void this.refreshWorkerChat()
    out.push(...frames);return
   }
   if(!mainFrame){out.push(...frames);return}
   const childS=j.s as number
   const assigned=this.nextOutS(childS)
   j.s=assigned
   this.outToChildS.set(assigned,childS)
   if(!sessionEnded)this.trackChildOps(j.ops)
   out.push(Buffer.from(tspOutput('f',j,`orch${assigned}`,this.apcLimit)))
  }catch{out.push(...frames)}
 }
 private enclosingTool(id:string){
  let card:ToolCandidate|undefined
  for(let node:string|undefined=id;node&&node!=='main';node=this.nodeParent.get(node)){
   const tool=this.toolCandidates.get(node)
   if(tool?.kind==='tool'||tool?.delegate)return tool
   card??=tool
  }
  return card
 }
 private trackToolText(id:string,text:string,mode?:'append'|'replace'){
  const tool=this.enclosingTool(id)
  if(!tool||tool.hidden)return
  const input=mode==='append'&&tool.textId===id?tool.text+text:text
  if(mode){tool.text=input.slice(-128);tool.textId=id}
  if(this.surfaceKind==='acp')tool.delegate||=/\bdelegate_task\b/.test(input)
  const worker=input.match(/\bworker_id["\\]*\s*[:=]\s*["\\\s]*(w_[a-f0-9]+)\b/)?.[1]
  tool.workerId=worker??tool.workerId??input.match(/\bw_[a-f0-9]{16}\b/)?.[0]
 }
 private trackToolProps(id:string,{text,...props}:Record<string,unknown>){
  if(Object.keys(props).length)this.trackToolText(id,JSON.stringify(props))
  if(typeof text==='string')this.trackToolText(id,text,'replace')
 }
 private underMain(id:string){
  for(let parent:string|undefined=id;parent;parent=this.nodeParent.get(parent))if(parent==='main')return true
  return false
 }
 private wakeRoot(id:string){
  for(let node:string|undefined=id;node&&node!=='main';node=this.nodeParent.get(node)){
   if(this.userToolRows.has(node))return
   if(this.wakePrompts.has(node))return node
  }
 }
 private trackWakeText(id:string,text:string|null,changed:Set<string>,append=false){
  const root=this.wakeRoot(id)
  if(!root)return
  const {texts}=this.wakePrompts.get(root)!
  if(text===null){if(!texts.delete(id))return}
  else texts.set(id,append?(texts.get(id)??'')+text:text)
  changed.add(root)
 }
 private wakeReceiptOps(ops:any[],changed:Set<string>){
  for(const root of changed){
   const prompt=this.wakePrompts.get(root)
   if(!prompt)continue
   let fullText=[...prompt.texts.values()].join('').trim()
   const handoff=parseHandoffHeader(fullText)
   const marked=fullText.startsWith(ompReceiptMarker)&&this.mainNodes.get(root)?.role==='omp.custom'
   if(marked)fullText=fullText.slice(ompReceiptMarker.length)
   const blocks=fullText.split(/\r?\n\r?\n---\r?\n\r?\n/)
   const wakes=handoff||(this.surfaceKind==='omp'&&!marked)?[]:blocks.filter(block=>block.trim()).map(block=>block.match(wakePattern))
   const receipts=handoff
    ?[handoffCardNode('orch.handoff.'+root,handoff,fullText,!!this.viewingWorkerId)]
    :wakes.every(wake=>wake!==null)?wakes.map((wake,i)=>receiptNode(
     'orch.receipt.'+root+'.'+i,wake,this.events.workers().find(w=>w.id===wake[1]),!!this.viewingWorkerId,this.surfaceKind==='omp'
    )):[]
   if(receipts.length){
    if(!prompt.receipts.length)ops.push(['set',root,{hidden:true}])
    this.hiddenMainIds.add(root)
   }else if(prompt.receipts.length){
    if(!prompt.hidden)this.hiddenMainIds.delete(root)
    ops.push(['set',root,{hidden:prompt.hidden||!!this.viewingWorkerId}])
   }
   updateChildren(ops,'main',prompt.receipts,receipts,root)
   prompt.receipts=receipts
  }
 }
 private orderMainChild(id:string,before?:string){
  this.mainChildIds.delete(id)
  if(!before||!this.mainChildIds.has(before)){this.mainChildIds.add(id);return}
  const ordered=new Set<string>()
  for(const sibling of this.mainChildIds){
   if(sibling===before)ordered.add(id)
   ordered.add(sibling)
  }
  this.mainChildIds=ordered
 }
 private linkChild(parentId:string,childId:string,before?:string){
  const parent=this.mainNodes.get(parentId)
  if(!parent||parent.children.includes(childId))return
  const index=before?parent.children.indexOf(before):-1
  if(index<0)parent.children.push(childId)
  else parent.children.splice(index,0,childId)
 }
 private unlinkChild(parentId:string,childId:string){
  const parent=this.mainNodes.get(parentId)
  if(!parent)return
  const i=parent.children.indexOf(childId)
  if(i>=0)parent.children.splice(i,1)
 }
 private nodeText(id:string,skipTools=true):string{
  const node=this.mainNodes.get(id)
  if(!node||node.role==='omp.thinking'||node.chatPart==='thought'||node.role==='omp.user.tools')return ''
  if(skipTools&&node.k==='tool')return ''
  const parts:string[]=[]
  if(node.text)parts.push(node.text)
  for(const child of node.children){
   const t=this.nodeText(child,skipTools)
   if(t)parts.push(t)
  }
  return parts.join('\n')
 }
 private collectTools(id:string,out:HandoffToolSummary[]){
  const node=this.mainNodes.get(id)
  if(!node||node.role==='omp.thinking'||node.chatPart==='thought')return
  if(node.k==='tool'){
   const output=node.children.map(c=>this.nodeText(c,false)).filter(Boolean).join('\n').trim()
   const state:HandoffToolSummary['state']=node.status==='error'||node.status==='failed'||node.status==='err'?'err':node.status==='running'||node.status==='run'?'run':'ok'
   out.push({label:node.title||'tool',state,target:node.target,output:output||undefined})
   return
  }
  for(const child of node.children)this.collectTools(child,out)
 }
 captureTranscript():HandoffTurn[]{
  const turns:HandoffTurn[]=[]
  for(const rootId of this.mainChildIds){
   const root=this.mainNodes.get(rootId)
   if(!root||root.role==='omp.thinking'||root.role==='omp.welcome.block'||root.role==='omp.status-block'||(root.chatPart&&!['prompt','reply'].includes(root.chatPart)))continue
   const isUser=root.role==='omp.user'||root.chatPart==='prompt'||(this.surfaceKind==='acp'&&this.wakePrompts.has(rootId)&&root.role!=='omp.assistant'&&root.k!=='tool')
   const raw=this.nodeText(rootId,true).trim()
   const text=root.role==='omp.custom'&&raw.startsWith(ompReceiptMarker)?raw.slice(ompReceiptMarker.length):raw
   const tools:HandoffToolSummary[]=[]
   if(!isUser)this.collectTools(rootId,tools)
   if(!text&&!tools.length)continue
   const role:'user'|'assistant'=isUser?'user':'assistant'
   const prev=turns.at(-1)
   if(role==='assistant'&&prev?.role==='assistant'){
    if(text)prev.text=[prev.text,text].filter(Boolean).join('\n\n')
    if(tools.length)prev.tools=[...(prev.tools??[]),...tools]
   }else turns.push({role,text,tools:tools.length?tools:undefined})
  }
  return turns
 }
 private trackMainTree(node:ViewNode,parentId:string,changedWakes:Set<string>,before?:string){
  if(node.id.startsWith('orch.')||(parentId!=='main'&&!this.nodeParent.has(parentId)))return
  this.nodeParent.set(node.id,parentId)
  const p=node.p??{}
  this.mainNodes.set(node.id,{
   id:node.id,parentId,k:node.k,
   role:typeof p.role==='string'?p.role:undefined,
   chatPart:typeof p.chatPart==='string'?p.chatPart:undefined,
   title:typeof p.title==='string'?p.title:undefined,
   target:typeof p.target==='string'?p.target:undefined,
   targetKind:typeof p.targetKind==='string'?p.targetKind:undefined,
   name:typeof p.name==='string'?p.name:undefined,
   status:typeof p.status==='string'?p.status:undefined,
   text:nodeContent(p),
   children:[],
  })
  this.linkChild(parentId,node.id,before)
  if(node.p?.role==='omp.user.tools')this.userToolRows.add(node.id)
  const content=nodeContent(p)
  if(content)this.trackWakeText(node.id,content,changedWakes)
  if(node.k==='tool'||node.k==='card'||node.p?.role?.startsWith?.('omp.tool.')||node.p?.title==='call_mcp_tool'){
   this.toolCandidates.set(node.id,{id:node.id,parentId,kind:node.k,text:'',
    delegate:p.name==='delegate_task'||p.role==='omp.tool.delegate_task'||p.title==='delegate_task'})
  }
  if(node.p)this.trackToolProps(node.id,node.p)
  this.observeMainTodoNode(node)
  this.observeReadImageTool(node.id)
  for(const child of node.c??[])this.trackMainTree(child,node.id,changedWakes)
 }
 private forgetMainTree(id:string,ops:any[],changedWakes:Set<string>,evicted=false){
  if(id==='main'){this.workerChat=[];this.workerViewIds=[];this.mountedWidgets.clear()}
  const removed=new Set<string>([id])
  for(const node of this.nodeParent.keys()){
   for(let parent=this.nodeParent.get(node);parent;parent=this.nodeParent.get(parent)){
    if(removed.has(parent)){removed.add(node);break}
   }
  }
  const topParent=this.nodeParent.get(id)
  if(topParent)this.unlinkChild(topParent,id)
  if(!evicted&&this.surfaceKind==='omp'&&id!=='main'){
   for(const node of removed){
    const tool=this.toolCandidates.get(node)
    if(tool?.delegate&&tool.workerId&&!tool.hidden)this.rememberOmpAgent(tool,tool.workerId)
   }
  }
  for(const [workerId,agent] of this.inlineAgents){
   const turnRemoved=this.surfaceKind==='omp'&&!!agent.ompTurnId&&removed.has(agent.ompTurnId)
   if(!turnRemoved&&!removed.has(agent.parentId)&&(!agent.toolNodeId||!removed.has(agent.toolNodeId))&&agent.mounted?.id!==id)continue
   if(!evicted&&this.surfaceKind==='omp'&&id!=='main'&&!turnRemoved){agent.toolNodeId=null;continue}
   if(agent.mounted&&!removed.has(agent.parentId)&&agent.mounted.id!==id)ops.push(['del',agent.mounted.id])
   this.inlineAgents.delete(workerId)
   if(id!=='main'){this.fallbackWorkers.delete(workerId);this.rewoundWorkers.add(workerId)}
  }
  for(const node of removed){
   const prompt=this.wakePrompts.get(node)
   if(prompt){
    for(const receipt of prompt.receipts)ops.push(['del',receipt.id])
    this.wakePrompts.delete(node)
   }else this.trackWakeText(node,null,changedWakes)
  }
  if(this.mainTodoSource&&removed.has(this.mainTodoSource)){
   this.mainTodoSource=undefined;this.mainTodoPhases=undefined;this.dirty=true
  }
  for(const node of removed){
   const preview=this.readPreviews.get(node)
   if(preview){
    if(preview.mounted&&!removed.has(preview.parentId)&&preview.mounted.id!==id)ops.push(['del',preview.mounted.id])
    this.readPreviews.delete(node)
   }
   this.nodeParent.delete(node);this.mainNodes.delete(node);this.toolCandidates.delete(node);this.userToolRows.delete(node);this.toolDisplayHeads.delete(node)
  }
 }
 private ompTurnBoundary(id:string){
  const node=this.mainNodes.get(id)
  return node?.role==='omp.user'||node?.chatPart==='prompt'
   ||node?.role==='omp.custom'&&[...(this.wakePrompts.get(id)?.texts.values()??[])].join('').startsWith(ompReceiptMarker)
 }
 private ompTurnAt(id?:string){
  const roots=[...this.mainChildIds]
  if(!id)return roots.reverse().find(root=>this.ompTurnBoundary(root))
  while(this.nodeParent.has(id)&&this.nodeParent.get(id)!=='main')id=this.nodeParent.get(id)!
  const index=roots.indexOf(id)
  return roots.slice(0,index+1).reverse().find(root=>this.ompTurnBoundary(root))
 }
 private rememberOmpAgent(tool:ToolCandidate,workerId:string){
  const agent=this.inlineAgents.get(workerId)
  if(agent?.toolNodeId)return
  const ompTurnId=this.ompTurnAt(tool.id)
  if(agent){agent.toolNodeId=tool.id;agent.ompTurnId=ompTurnId}
  else this.inlineAgents.set(workerId,{toolNodeId:tool.id,parentId:'main',ompTurnId})
 }
 private inlineAgentOps(workers=this.events.workers()){
  const ops:any[]=[],byId=new Map(workers.map(w=>[w.id,w]))
  for(const tool of this.toolCandidates.values()){
   const workerId=tool.workerId
   if(tool.hidden||!tool.delegate||!workerId)continue
   if(this.surfaceKind==='omp')this.rememberOmpAgent(tool,workerId)
   if(!byId.has(workerId))continue
   tool.hidden=true
   this.rewoundWorkers.delete(workerId)
   if(tool.parentId==='main')this.hiddenMainIds.add(tool.id)
   ops.push(['set',tool.id,{hidden:true}])
   const agent=this.inlineAgents.get(workerId)
   if(!agent)this.inlineAgents.set(workerId,{toolNodeId:tool.id,parentId:tool.parentId})
   else if(agent.toolNodeId===null){
    agent.toolNodeId=tool.id;agent.parentId=tool.parentId
    if(agent.mounted)ops.push(['move',agent.mounted.id,tool.parentId,tool.id])
   }
  }
  if(this.mainSeen&&this.composerSeen)for(const worker of workers){
   if(this.fallbackWorkers.has(worker.id)&&!this.inlineAgents.has(worker.id)){
    this.inlineAgents.set(worker.id,{toolNodeId:null,parentId:'main',ompTurnId:this.surfaceKind==='omp'?this.ompTurnAt():undefined})
   }
  }
  const agents=[...this.inlineAgents]
  const omp=this.surfaceKind==='omp'
  const roots=omp?[...this.mainChildIds]:[]
  const turnStarts=roots.flatMap((root,index)=>this.ompTurnBoundary(root)?[index]:[])
  const nextCard=new Map<string|undefined,string>()
  if(omp)agents.reverse()
  for(const [id,agent] of agents){
   const worker=byId.get(id),mounted=agent.mounted,hidden=!!this.viewingWorkerId
   const node=worker?inlineAgentNode(worker,mounted?.c?.[1]?.p?.stats?.age,hidden):mounted&&{...mounted,p:{...mounted.p,hidden}}
   if(!node)continue
   let before=agent.toolNodeId
   if(omp){
    const turn=agent.ompTurnId
    const start=turn?roots.indexOf(turn):-1
    const next=turnStarts.find(index=>index>(start<0?(turnStarts[0]??-1):start))??-1
    const boundary=roots[next]
    const tail=roots.at(next<0?-1:next-1)
    before=nextCard.get(turn)??this.wakePrompts.get(boundary)?.receipts[0]?.id??boundary??null
    if(mounted&&(before!==agent.before||tail!==agent.tail))ops.push(['move',node.id,'main',before])
    agent.before=before;agent.tail=tail
    nextCard.set(turn,node.id)
   }
   if(mounted)updateView(ops,mounted,node)
   else ops.push(['add',node.id,agent.parentId,before,node])
   agent.mounted=node
  }
  return ops
 }
 syncMode(){
  if(this.currentMode)this.events.modeChanged?.(this.currentMode)
 }
 private setCoordinatorMode(mode:NormalizedPermissionMode='ask'){
  if(this.surfaceKind!=='acp'||providerProfile(this.sourceAgent).id==='omp'){this.currentMode=undefined;return}
  if(mode===this.currentMode)return
  this.currentMode=mode
  this.events.modeChanged?.(mode)
 }
 private resetDock(){
  this.dockNodes.clear();this.composerControls.clear()
  this.composerId=undefined;this.composerLineId=undefined;this.composerBarId=undefined;this.composerInputId=undefined
  this.nativeHudActivityId=undefined;this.nativeHudTodoId=undefined;this.nativeTrayId=undefined;this.nativePeekId=undefined;this.suppressedNativePeekId=undefined
  this.hudTodoNodes=[];this.hudTodoParent=undefined
  this.composerSeen=false;this.trayActive=false;this.tray=undefined;this.trayAnchor=null
  this.nativeTrayOrderDirty=false
  this.hudMounted=false;this.workerComposer=undefined
 }
 private trackDockTree(node:ViewNode,parent:string){
  if(node.id.startsWith('orch.'))return
  if(node.id!=='dock'){
   if(parent!=='dock'&&!this.dockNodes.has(parent))return
   this.dockNodes.set(node.id,{parent,k:node.k,props:{...node.p}})
   if(this.surfaceKind==='acp')this.composerImages.addedNode(node)
   if(parent===this.nativeTrayId)this.nativeTrayOrderDirty=true
   if(this.surfaceKind==='omp'&&this.peekRef&&this.dockNodes.get(parent)?.props.role==='omp.tray'&&node.p?.role==='omp.tray.peek'){
    node.p={...node.p,hidden:true}
   }
  }
  for(const child of node.c??[])this.trackDockTree(child,node.id)
 }
 private forgetDockTree(id:string){
  if(this.nativeTrayId&&this.dockNodes.get(id)?.parent===this.nativeTrayId)this.nativeTrayOrderDirty=true
  if(!this.dockNodes.delete(id))return
  if(id===this.tray?.id){this.tray=undefined;this.dirty=true}
  if(id===this.suppressedNativePeekId)this.suppressedNativePeekId=undefined
  if(id===this.composerId)this.workerComposer=undefined
  if(id===this.hudTodoParent){this.hudTodoNodes=[];this.hudTodoParent=undefined}
  for(const [child,node] of this.dockNodes)if(node.parent===id)this.forgetDockTree(child)
 }
 private discoverDock(hide:Set<string>,ops:any[]){
  const nodes=[...this.dockNodes]
  const findRole=(role:string)=>nodes.find(([,node])=>node.props.role===role)?.[0]
  const composer=findRole('omp.composer')??(this.dockNodes.has('dock.composer')?'dock.composer':undefined)
   ??nodes.find(([,node])=>node.props.role==='omp.editor'&&this.dockNodes.get(node.parent)?.parent==='dock')?.[1].parent
  if(composer!==this.composerId){
   this.composerId=composer;this.composerSeen=!!composer;this.dirty=true
  }
  const hud=findRole('omp.hud.activity')
  const hudTodo=findRole('omp.hud.todo')
  const tray=this.surfaceKind==='omp'?nodes.find(([,node])=>node.parent==='dock'&&node.props.role==='omp.tray')?.[0]:undefined
  const peek=tray?nodes.find(([,node])=>node.parent===tray&&node.props.role==='omp.tray.peek')?.[0]:undefined
  if(hud!==this.nativeHudActivityId||hudTodo!==this.nativeHudTodoId||tray!==this.nativeTrayId||peek!==this.nativePeekId||this.nativeTrayOrderDirty){
   this.nativeHudActivityId=hud;this.nativeHudTodoId=hudTodo;this.nativeTrayId=tray;this.nativePeekId=peek;this.dirty=true
  }
  const inside=(id:string,root:string|undefined,visible=false)=>{
   if(!root)return false
   for(let node=this.dockNodes.get(id);node&&(!visible||!node.props.hidden);node=this.dockNodes.get(node.parent)){
    if(node.parent===root)return true
   }
   return false
  }
  if(this.surfaceKind==='acp'){
   this.composerImages.sync(nodes,ops)
   const pill=nodes.find(([id,node])=>node.props.role==='omp.composer.mode'&&inside(id,'dock',true))?.[0]
   let label=''
   if(pill)for(const [id,{props}] of nodes)if(id===pill||inside(id,pill,true)){
    const text=props.text??(spanText(props.spans)||props.label)
    if(text)label+=(label?' ':'')+text
   }
   this.setCoordinatorMode(handoffMode(this.sourceAgent,label))
  }
  const control=(role:string,acp:string)=>nodes.find(([id,node])=>(id===acp||node.props.role===role)&&inside(id,composer))?.[0]
  this.composerLineId=control('omp.composer.line','dock.composer.line')
  this.composerBarId=control('omp.composer.bar','dock.composer.bar')
  const editor=(root:string|undefined)=>nodes.find(([id,node])=>node.k==='editor'&&inside(id,root))?.[0]
  this.composerInputId=this.surfaceKind==='acp'?'dock.composer.line.input':editor(this.composerLineId)??editor(composer)
  const controls=new Map<string,boolean>()
  for(const [id,node] of nodes){
   if(composer&&(node.parent===composer||id===this.composerLineId||id===this.composerBarId)){
    controls.set(id,!!node.props.hidden)
    if(!this.composerControls.has(id))hide.add(id)
   }
  }
  this.composerControls=controls
 }
 private setMainTodo(source:string,phases:ChecklistPhase[]){
  if(this.surfaceKind!=='acp')return
  if(!phasesHaveItems(phases)){
   if(this.mainTodoPhases)this.dirty=true
   this.mainTodoPhases=undefined;this.mainTodoSource=undefined
   return
  }
  if(JSON.stringify(this.mainTodoPhases)!==JSON.stringify(phases)||this.mainTodoSource!==source){
   this.mainTodoPhases=phases;this.mainTodoSource=source;this.dirty=true
  }
 }
 private todoToolProps(props:Record<string,any>|undefined){
  if(!props)return false
  if(typeof props.role==='string'&&/^omp\.tool\.(?:todo|plan)/.test(props.role))return true
  return [props.name,props.kind,props.title].some(value=>typeof value==='string'&&/^(?:todo|todos|todowrite|todo_write|update_todo|plan|plan_update|update_plan)$/i.test(value))
 }
 private insideTodoTool(id:string){
  for(let parent=this.nodeParent.get(id);parent&&parent!=='main';parent=this.nodeParent.get(parent)){
   const tracked=this.mainNodes.get(parent)
   if(tracked?.k==='tool'&&this.todoToolProps(tracked))return true
  }
  return false
 }
 private observeMainTodoNode(node:ViewNode){
  if(this.surfaceKind!=='acp')return
  let phases:ChecklistPhase[]|undefined
  if(node.k==='checklist'&&node.p&&'phases'in node.p)phases=normalizeChecklistPhases(node.p.phases)
  if(phases===undefined&&this.todoToolProps(node.p))phases=phasesFromTodoValue(node.p)??parseTodoText(nodeContent(node.p??{}))
  if(phases===undefined&&this.insideTodoTool(node.id))phases=parseTodoText(nodeContent(node.p??{}))
  if(phases!==undefined)this.setMainTodo(node.id,phases)
 }
 private observeMainTodoProps(id:string,props:Record<string,any>){
  if(this.surfaceKind!=='acp')return
  const tracked=this.mainNodes.get(id)
  if(!tracked)return
  let phases:ChecklistPhase[]|undefined
  if(tracked.k==='checklist'&&'phases'in props)phases=normalizeChecklistPhases(props.phases)
  if(phases===undefined&&(this.todoToolProps({...tracked,...props})||this.insideTodoTool(id)))phases=phasesFromTodoValue(props)??parseTodoText(nodeContent(props))
  if(phases!==undefined)this.setMainTodo(id,phases)
 }
 private observeMainTodoText(id:string){
  if(this.surfaceKind!=='acp')return
  const tracked=this.mainNodes.get(id)
  if(!tracked||!(this.todoToolProps(tracked)||this.insideTodoTool(id)))return
  const phases=parseTodoText(tracked.text)
  if(phases!==undefined)this.setMainTodo(id,phases)
 }
 private dockTodoNodes(){
  if(this.viewingWorkerId){
   const node=workerHudNode(this.workerHudPlan)
   return node?[node]:[]
  }
  if(this.surfaceKind!=='acp'||this.nativeHudTodoId||!phasesHaveItems(this.mainTodoPhases))return[]
  return[checklistHudNode('orch.hud.todo',this.mainTodoPhases!)]
 }
 private syncDockTodoNodes(ops:any[],parent=this.nativeHudActivityId??(this.hudMounted?'orch.hud.activity':undefined)){
  const desired=this.dockTodoNodes()
  if(parent&&this.hudTodoParent&&this.hudTodoParent!==parent){
   const oldExists=this.hudTodoParent==='orch.hud.activity'?this.hudMounted:this.dockNodes.has(this.hudTodoParent)
   if(oldExists)for(const old of this.hudTodoNodes)ops.push(['del',old.id])
   this.hudTodoNodes=[];this.hudTodoParent=undefined
  }
  if(!parent){
   if(!desired.length){this.hudTodoNodes=[];this.hudTodoParent=undefined}
   return
  }
  updateChildren(ops,parent,this.hudTodoNodes,desired)
  this.hudTodoNodes=desired
  this.hudTodoParent=desired.length?parent:undefined
 }
 private normalizeAddedToolTree(node:ViewNode){
  if(node.k==='tool'&&node.p){
   const originalTitle=typeof node.p.title==='string'?node.p.title:undefined
   const originalTarget=typeof node.p.target==='string'?node.p.target:undefined
   const originalKind=typeof node.p.targetKind==='string'?node.p.targetKind:undefined
   const next=normalizeToolHead(originalTitle,originalTarget,originalKind)
   this.toolDisplayHeads.set(node.id,next)
   const patch:Record<string,string>={}
   if(next.title!==originalTitle&&next.title!==undefined)patch.title=next.title
   if(next.target!==originalTarget&&next.target!==undefined)patch.target=next.target
   if(next.targetKind!==originalKind&&next.targetKind!==undefined)patch.targetKind=next.targetKind
   if(Object.keys(patch).length)node.p={...node.p,...patch}
  }
  for(const child of node.c??[])this.normalizeAddedToolTree(child)
 }
 private normalizeToolSetDisplay(id:string,props:Record<string,any>){
  const tracked=this.mainNodes.get(id)
  if(tracked?.k!=='tool')return
  const current=this.toolDisplayHeads.get(id)??normalizeToolHead(tracked.title,tracked.target,tracked.targetKind)
  const next=normalizeToolHead(tracked.title,tracked.target,tracked.targetKind)
  if('title'in props||next.title!==current.title)props.title=next.title??null
  if('target'in props||next.target!==current.target)props.target=next.target??null
  if('targetKind'in props||next.targetKind!==current.targetKind)props.targetKind=next.targetKind??null
  this.toolDisplayHeads.set(id,next)
 }
 private effectiveWorkerPlan(view:WorkerView|undefined){
  return view?.plan??view?.worker.plan
 }
 private syncWorkerScreenTodo(ops:any[],screen:WorkerScreen,view:WorkerView|undefined){
  const node=workerHudNode(this.effectiveWorkerPlan(view))
  if(node&&screen.todo)updateView(ops,screen.todo,node)
  else if(node)ops.push(['add',node.id,'orch.hud.activity',null,node])
  else if(screen.todo)ops.push(['del',screen.todo.id])
  screen.todo=node
 }
 private trackChildOps(ops:any[]){
  const hide=new Set<string>(),changedWakes=new Set<string>()
  const add=(id:string,node:ViewNode|undefined,before?:string)=>{
   if(id.startsWith('orch.'))return
   this.orderMainChild(id,before)
   const hidden=!!node?.p?.hidden
   if(hidden)this.hiddenMainIds.add(id)
   else this.hiddenMainIds.delete(id)
   const {role,chatPart}=node?.p??{}
   if(role==='omp.user'||chatPart==='prompt'||(this.surfaceKind==='omp'?role==='omp.custom':role!=='omp.assistant'&&!chatPart&&node?.k!=='tool')){
    this.wakePrompts.set(id,{texts:new Map(),receipts:[],hidden})
   }
   hide.add(id)
  }
  for(const operation of ops.splice(0)){
   const [op,id,parent,value,node]=operation
   if(this.screen&&this.surfaceKind==='omp'&&(id==='dock'||parent==='dock'||this.dockNodes.has(id)||this.dockNodes.has(parent)))this.screen.dirty=true
   if(op==='focus'&&this.viewingWorkerId&&(this.dockNodes.has(id)||this.underMain(id)))continue
   ops.push(operation)
   if(op==='add'){
    if(id==='main'){
     this.wakePrompts.clear();changedWakes.clear()
     this.forgetMainTree('main',ops,changedWakes)
     this.mainChildIds.clear();this.hiddenMainIds.clear()
     this.mainSeen=true
     for(const child of node?.c??[]){add(child.id,child);this.trackMainTree(child,'main',changedWakes)}
     if(this.viewingWorkerId)this.workerDirty(this.viewingWorkerId)
    }else if(parent==='main')add(id,node,value)
    if(node)this.trackMainTree(node,parent,changedWakes,value)
    if(id==='dock')this.resetDock()
    if(node)this.trackDockTree(node,parent)
   }else if(op==='del'){
    if(id==='main'){this.wakePrompts.clear();changedWakes.clear()}
    if(id==='main'||this.nodeParent.has(id))this.forgetMainTree(id,ops,changedWakes)
    this.mainChildIds.delete(id);this.hiddenMainIds.delete(id);hide.delete(id)
    if(id==='main'){this.mainSeen=false;this.mainChildIds.clear();this.hiddenMainIds.clear();hide.clear()}
    if(id==='dock')this.resetDock()
    else this.forgetDockTree(id)
   }else if(op==='move'){
    const dockNode=this.dockNodes.get(id)
    if(dockNode){
     if(dockNode.parent===this.nativeTrayId||parent===this.nativeTrayId)this.nativeTrayOrderDirty=true
     if(parent==='dock'||this.dockNodes.has(parent))dockNode.parent=parent
     else this.forgetDockTree(id)
    }
    const candidate=this.toolCandidates.get(id)
    if(this.nodeParent.has(id)){
     const prevParent=this.nodeParent.get(id)
     if(prevParent)this.unlinkChild(prevParent,id)
     this.nodeParent.set(id,parent)
     const tracked=this.mainNodes.get(id)
     if(tracked)tracked.parentId=parent
     this.linkChild(parent,id,value)
     const preview=this.readPreviews.get(id)
     if(preview?.mounted){
      preview.parentId=parent
      ops.push(['move',preview.mounted.id,parent,this.nextMainSibling(parent,id)])
     }
    }
    if(candidate){
     candidate.parentId=parent
     const agent=candidate.workerId&&this.inlineAgents.get(candidate.workerId)
     if(this.surfaceKind==='acp'&&agent&&agent.toolNodeId===id){
      agent.parentId=parent
      if(agent.mounted)ops.push(['move',agent.mounted.id,parent,id])
     }
    }
    if(parent==='main'&&!this.mainChildIds.has(id)){
     add(id,undefined,value)
     const text=this.nodeText(id)
     if(text)this.trackWakeText(id,text,changedWakes)
    }
    else if(parent!=='main'&&this.mainChildIds.delete(id)){
     const prompt=this.wakePrompts.get(id)
     if(prompt)for(const receipt of prompt.receipts)ops.push(['del',receipt.id])
     if(this.viewingWorkerId||prompt?.receipts.length)ops.push(['set',id,{hidden:prompt?.hidden??this.hiddenMainIds.has(id)}])
     this.wakePrompts.delete(id)
     this.hiddenMainIds.delete(id);hide.delete(id)
    }else if(parent==='main'){
     this.orderMainChild(id,value)
     for(const receipt of this.wakePrompts.get(id)?.receipts??[])ops.push(['move',receipt.id,'main',id])
    }
   }else if(op==='set'&&this.mainChildIds.has(id)&&parent&&'hidden'in parent){
    const prompt=this.wakePrompts.get(id)
    if(prompt)prompt.hidden=!!parent.hidden
    if(parent.hidden||prompt?.receipts.length)this.hiddenMainIds.add(id)
    else this.hiddenMainIds.delete(id)
    hide.add(id)
   }
   if(op==='set'&&parent){
    const dockNode=this.dockNodes.get(id)
    if(dockNode){
     if('text'in parent||'spans'in parent||'label'in parent){
      if(!('text'in parent))delete dockNode.props.text
      if(!('spans'in parent))delete dockNode.props.spans
      if(!('label'in parent))delete dockNode.props.label
     }
     Object.assign(dockNode.props,parent)
     if('hidden'in parent&&this.composerControls.has(id))hide.add(id)
     if(this.surfaceKind==='omp'&&dockNode.parent==='dock'&&dockNode.props.role==='omp.tray'){
      const merged=this.mergedTrayProps(dockNode.props,this.events.workers())
      for(const key of Object.keys(merged))if(key in parent)parent[key]=merged[key as keyof typeof merged]
      this.dirty=true
     }else if(dockNode.props.role==='omp.tray.peek'&&this.dockNodes.get(dockNode.parent)?.props.role==='omp.tray'){
      if(this.peekRef&&'hidden'in parent)parent.hidden=true
      this.dirty=true
     }
    }
    const tracked=this.mainNodes.get(id)
    if(tracked){
     if('text'in parent||'lines'in parent)tracked.text=nodeContent(parent)
     if('title'in parent)tracked.title=typeof parent.title==='string'?parent.title:undefined
     if('target'in parent)tracked.target=typeof parent.target==='string'?parent.target:undefined
     if('targetKind'in parent)tracked.targetKind=typeof parent.targetKind==='string'?parent.targetKind:undefined
     if('name'in parent)tracked.name=typeof parent.name==='string'?parent.name:undefined
     if(typeof parent.status==='string')tracked.status=parent.status
     if(typeof parent.role==='string')tracked.role=parent.role
     if(typeof parent.chatPart==='string')tracked.chatPart=parent.chatPart
     this.observeMainTodoProps(id,parent)
     if(tracked.k==='tool'&&('title'in parent||'target'in parent||'name'in parent))this.observeReadImageTool(id)
    }
    const candidate=this.toolCandidates.get(id)
    if(candidate&&this.surfaceKind==='omp'){
     candidate.delegate||=parent.name==='delegate_task'||parent.role==='omp.tool.delegate_task'||parent.title==='delegate_task'
    }
    this.trackToolProps(id,parent)
    if('text'in parent||'lines'in parent)this.trackWakeText(id,nodeContent(parent)||null,changedWakes)
    if(candidate?.hidden&&'hidden'in parent)ops.push(['set',id,{hidden:true}])
   }else if(op==='text'&&typeof value==='string'){
    const dockNode=this.dockNodes.get(id)
    if(dockNode)dockNode.props.text=parent==='append'?(dockNode.props.text??(spanText(dockNode.props.spans)||dockNode.props.label||''))+value:value
    const tracked=this.mainNodes.get(id)
    if(tracked){
     tracked.text=parent==='append'?tracked.text+value:value
     this.observeMainTodoText(id)
    }
    this.trackToolText(id,value,parent==='append'?'append':'replace')
    this.trackWakeText(id,value,changedWakes,parent==='append')
   }else if(op==='splice'&&Number.isSafeInteger(parent)&&parent>=0&&Number.isSafeInteger(value)&&value>=0&&typeof node==='string'){
    const splice=(text:string)=>text.slice(0,parent)+node+text.slice(parent+value)
    const dock=this.dockNodes.get(id)?.props
    if(dock)dock.text=splice(dock.text??(spanText(dock.spans)||dock.label||''))
    const tracked=this.mainNodes.get(id)
    if(tracked){
     tracked.text=splice(tracked.text)
     this.observeMainTodoText(id)
     this.trackToolText(id,tracked.text,'replace')
     this.trackWakeText(id,tracked.text,changedWakes)
    }
   }
   if(this.surfaceKind==='acp'){
    if(op==='add'&&node)this.normalizeAddedToolTree(node)
    else if(op==='set'&&parent&&this.mainNodes.get(id)?.k==='tool'&&['title','target','targetKind'].some(key=>key in parent))this.normalizeToolSetDisplay(id,parent)
   }
   if(this.mainChildIds.has(id)&&this.toolCandidates.get(id)?.hidden)this.hiddenMainIds.add(id)
  }
  this.discoverDock(hide,ops)
  for(const id of hide)if(this.viewingWorkerId||this.wakePrompts.get(id)?.receipts.length)ops.push(['set',id,{hidden:true}])
  this.wakeReceiptOps(ops,changedWakes)
  ops.push(...this.inlineAgentOps())
 }
 private receiptVisibilityOps(hidden:boolean){
  const ops:any[]=[]
  for(const {receipts} of this.wakePrompts.values())for(const receipt of receipts){
   receipt.p!.hidden=hidden
   ops.push(['set',receipt.id,{hidden}])
  }
  return ops
 }
 mountWidget(widget:WidgetSpec){
  if(this.widgets.has(widget.id))return
  this.widgets.set(widget.id,widget)
  this.flushWidgets()
 }
 setWidgets(widgets:WidgetSpec[]){
  this.widgets=new Map(widgets.map(widget=>[widget.id,widget]))
  this.flushWidgets()
 }
 private widgetOps(){
  const ops:any[]=[],hidden=!!this.activeWorkerId
  for(const id of this.mountedWidgets){
   if(!this.widgets.has(id)){
    ops.push(['del','orch.widget.'+id])
    this.mountedWidgets.delete(id)
   }else if(this.widgetsHidden!==hidden)ops.push(['set','orch.widget.'+id,{hidden}])
  }
  this.widgetsHidden=hidden
  if(this.mainSeen&&!hidden)for(const [id,widget] of this.widgets){
   if(this.mountedWidgets.has(id))continue
   const node=widgetNode(widget,this.helloKinds)
   ops.push(['add',node.id,'main',null,node])
   this.mountedWidgets.add(id)
  }
  return ops
 }
 private flushWidgets(){
  if(this.mainSeen&&!this.mainFull&&!this.inApc)this.injectOps(this.widgetOps())
 }
 private nextMainSibling(parentId:string,nodeId:string):string|null{
  const list=parentId==='main'?[...this.mainChildIds]:(this.mainNodes.get(parentId)?.children??[])
  const idx=list.indexOf(nodeId)
  return idx>=0&&idx+1<list.length?list[idx+1]:null
 }
 private readPreviewNode(toolId:string,loaded:LoadedReadImage,hidden:boolean):ViewNode|undefined{
  const id=`orch.read.img.${toolId}`
  if(loaded.kind==='blob'){
   if(this.helloKinds&&!this.helloKinds.has('image'))return undefined
   const hovercard={
    k:'col',
    p:{role:'omp.reads.peek'},
    c:[
     {k:'image',p:{blob:loaded.id,w:loaded.width,h:loaded.height,alt:loaded.name}},
     {k:'text',p:{text:`${loaded.name} · ${loaded.width}×${loaded.height}`,truncate:'middle'}},
    ],
   }
   return row(id,'omp.reads.images',[{
    id:`${id}.pic`,
    k:'image',
    p:{role:'omp.reads.image',blob:loaded.id,w:loaded.width,h:loaded.height,alt:loaded.name,title:loaded.path,path:loaded.path,hovercard},
    c:[{id:`${id}.name`,k:'text',p:{text:loaded.name,truncate:'middle'}}],
   }],{wrap:true,...(hidden?{hidden:true}:{})})
  }
  if(this.helloKinds&&!this.helloKinds.has('media'))return undefined
  return row(id,'omp.reads.images',[{
   id:`${id}.media`,
   k:'media',
   p:{role:'orch.read.media',path:loaded.path,max:{w:'36ch',h:'12lines'}},
  }],{wrap:true,...(hidden?{hidden:true}:{})})
 }
 private observeReadImageTool(id:string){
  if(this.surfaceKind!=='acp')return
  const tracked=this.mainNodes.get(id)
  if(tracked?.k!=='tool')return
  const path=extractReadImagePath(tracked,this.currentCwd)
  if(!path)return
  const prev=this.readPreviews.get(id)
  if(prev?.path===path)return
  const entry:ReadPreviewEntry={toolId:id,parentId:tracked.parentId,path,loading:true}
  if(prev?.mounted)entry.mounted=prev.mounted
  this.readPreviews.set(id,entry)
  const gen=this.readPreviewGen
  void (this.events.loadReadImage??loadReadImagePreview)(path).then(loaded=>{
   if(gen!==this.readPreviewGen||this.readPreviews.get(id)!==entry||!this.mainNodes.has(id))return
   entry.loading=false
   if(!loaded)return
   entry.loaded=loaded
   if(loaded.kind==='blob')this.publishBlob(loaded,loaded.cachedInBlobDir)
   this.flushDecorations()
  }).catch(()=>{})
 }
 private publishBlob({id,bytes,mime}:ImageBlob,cached:boolean){
  if(this.sentBlobs.has(id)||this.pendingBlobQueryIds.includes(id))return
  if(cached){
   this.pendingBlobQueryIds.push(id)
   this.pendingControlFrames.push(apc('q',{q:'blobs',ids:[id]}))
  }else{
   this.sentBlobs.add(id)
   this.pendingControlFrames.push(tspBlob(bytes,mime,this.apcLimit))
  }
 }
 private liveBlob(id:string){
  const image=this.composerImages.blob(id)
  if(image)return image
  for(const {loaded} of this.readPreviews.values())if(loaded?.kind==='blob'&&loaded.id===id)return loaded
 }
 private readPreviewOps(){
  const ops:any[]=[],hidden=!!this.viewingWorkerId
  for(const [toolId,entry] of this.readPreviews){
   const tracked=this.mainNodes.get(toolId)
   if(!tracked){
    if(entry.mounted)ops.push(['del',entry.mounted.id])
    this.readPreviews.delete(toolId)
    continue
   }
   if(!entry.loaded)continue
   const node=this.readPreviewNode(toolId,entry.loaded,hidden)
   if(!node)continue
   if(entry.mounted){
    if(entry.mounted.c?.[0]?.p?.blob!==node.c?.[0]?.p?.blob||entry.mounted.c?.[0]?.p?.path!==node.c?.[0]?.p?.path){
     updateView(ops,entry.mounted,node)
     entry.mounted=node
    }else if(this.readPreviewsHidden!==hidden){
     ops.push(['set',entry.mounted.id,{hidden}])
    }
    continue
   }
   entry.parentId=tracked.parentId
   ops.push(['add',node.id,tracked.parentId,this.nextMainSibling(tracked.parentId,toolId),node])
   entry.mounted=node
  }
  this.readPreviewsHidden=hidden
  return ops
 }
 private flushReadPreviews(){
  if(this.mainSeen&&!this.mainFull&&!this.inApc)this.injectOps(this.readPreviewOps())
 }
 private injectOps(ops:any[],out=this.activeChunk?undefined:this.rawOutput){
  if(!ops.length)return
  if(this.mainFull||(this.inApc||this.activeChunk)&&!out)this.pendingInjectedOps.push(ops)
  else{
   const s=this.nextOutS()
   const frame=tspOutput('f',{sf:this.surfaceId,s,ops},`orch${s}`,this.apcLimit)
   if(out)out.push(Buffer.from(frame))
   else this.writeInjected(frame)
  }
 }
 resetSession(transcript=true){
  if(transcript&&this.activeChunk)this.activeChunk.sessionEnded=true
  if(transcript&&this.blockedChild)this.blockedChild.sessionEnded=true
  this.closeWorkerScreen()
  this.workerRequest=undefined;this.pendingView=undefined;this.pendingExit=false;this.workerHudPlan=undefined
  this.workerDrafts.clear();this.workerUndo.clear()
  this.inputDecoder.decode()
  this.discardLocalInput=this.localInputPending
  this.pendingInjectedOps.length=0
  const ops:any[]=[]
  this.clearWorkerChat(ops)
  if(this.workerComposer){
   this.removeWorkerComposer(ops)
   for(const [id,hidden] of this.composerControls)ops.push(['set',id,{hidden}])
   if(this.composerInputId&&!this.nativeScreens.size)ops.push(['focus',this.composerInputId])
  }
  if(this.viewingWorkerId){
   for(const id of this.mainChildIds)ops.push(['set',id,{hidden:this.hiddenMainIds.has(id)}])
   if(!transcript)ops.push(...this.receiptVisibilityOps(false))
  }
  this.viewingWorkerId=null;this.workerComposer=undefined
  if(transcript){
   this.composerImages.reset(ops)
   this.widgets.clear()
   this.readPreviewGen++
   for(const preview of this.readPreviews.values())if(preview.mounted)ops.push(['del',preview.mounted.id])
   this.readPreviews.clear()
   this.pendingControlFrames.length=0
   this.sentBlobs.clear()
   this.pendingBlobQueryIds.length=0
  }
  ops.push(...this.widgetOps(),...this.readPreviewOps())
  if(this.tapeOpen)ops.push(['del','orch.overlay.tape'])
  this.tapeOpen=false;this.peekRef=null;this.trayFocus=0
  this.previousWorkers=undefined;this.fetchedAt=undefined
  this.fallbackWorkers.clear();this.rewoundWorkers.clear()
  for(const agent of this.inlineAgents.values()){
   if(agent.mounted)ops.push(['del',agent.mounted.id])
   agent.mounted=undefined
  }
  if(transcript){
   this.currentCwd=undefined;this.osc7Pending=''
   for(const {receipts} of this.wakePrompts.values())for(const receipt of receipts)ops.push(['del',receipt.id])
   this.wakePrompts.clear();this.inlineAgents.clear();this.toolCandidates.clear();this.userToolRows.clear();this.toolDisplayHeads.clear()
   this.mainTodoSource=undefined;this.mainTodoPhases=undefined
   // Tern can replay main before emitting the session marker. Only document ops retire its mounted roots.
   this.nodeParent.clear();this.mainNodes.clear()
   if(this.attachedSession||!this.identity){
    for(const [id,node] of this.dockNodes){
     for(let parent:string|undefined=id;parent;parent=this.dockNodes.get(parent)?.parent){
      if(this.dockNodes.get(parent)?.props.role!=='omp.composer.mode')continue
      delete node.props.label;delete node.props.text;delete node.props.spans
      break
     }
    }
    this.setCoordinatorMode()
   }
   this.attachedSession=true
  }
  if(this.composerSeen||this.nativeTrayId)ops.push(...this.trayOps([]))
  if(!ops.length)return
  if(this.mainFull||this.activeChunk||this.inApc&&!this.rawOutput)this.pendingTeardownOps.push(ops)
  else this.injectOps(ops)
 }
 workersUpdated(paneKnown=true){
  const workers=this.events.workers()
  if(paneKnown){
   const present=new Set(workers.map(w=>w.id))
   if(this.peekRef&&!present.has(this.peekRef))this.peekRef=null
   for(const id of this.fallbackWorkers)if(!present.has(id))this.fallbackWorkers.delete(id)
   for(const id of this.rewoundWorkers)if(!present.has(id))this.rewoundWorkers.delete(id)
   for(const worker of workers){
    if(!this.rewoundWorkers.has(worker.id)&&(isLive(worker.status)||(worker.activityAt??0)>=this.startedAt||(this.previousWorkers&&!this.previousWorkers.has(worker.id))))this.fallbackWorkers.add(worker.id)
   }
   this.previousWorkers=present
  }
  this.fetchedAt=Date.now()
  const requested=this.workerRequest?.id
  if(this.screen){
   this.screen.dirty=true
   if(this.screen.peek&&!workers.some(w=>w.id===this.screen!.peek))this.screen.peek=null
  }
  if(requested&&!workers.some(w=>w.id===requested)){this.exitWorkerChat();this.refreshTray()}
  else{this.flushWorkerChat();this.refreshTray();if(requested)void this.refreshWorkerChat()}
 }
 refreshTray(){this.dirty=true;this.flushTray()}
 private flushTray(){
  const dockReady=this.composerSeen||!!this.nativeTrayId
  if(this.inApc||this.mainFull||(!this.dirty&&(!dockReady||this.trayActive)))return
  this.dirty=false
  const ops=this.inlineAgentOps()
  if(this.surfaceKind==='omp')this.wakeReceiptOps(ops,new Set([...this.wakePrompts].filter(([,prompt])=>
   prompt.receipts.some(receipt=>receipt.c?.[0]?.c?.[0]?.k==='text')
  ).map(([id])=>id)))
  if(dockReady){this.trayActive=true;ops.push(...this.trayOps())}
  this.injectOps(ops)
 }
 private mergedTrayProps(native:DockProps,workers:TrayWorkerSnapshot[]){
  return {
   hidden:!!native.hidden&&workers.length===0,
   quiet:!this.viewingWorkerId&&!!native.quiet&&!workers.some(w=>['queued','running','failed'].includes(w.status)),
   peek:this.peekRef??native.peek??null,
   focus:this.trayFocus>0?Math.max(native.focus??0,this.trayFocus):native.focus??null,
  }
 }
 private trayOps(snapshot=this.events.workers()){
  const elapsedSinceSnapshot=this.fetchedAt===undefined?0:Math.max(0,Date.now()-this.fetchedAt)
  const workers=snapshot.map(w=>isLive(w.status)?{...w,elapsedMs:w.elapsedMs+elapsedSinceSnapshot}:w)
  const tray=trayNode(workers,this.peekRef,!!this.viewingWorkerId,this.trayFocus,this.events.readOnly?.())
  const ops:any[]=[]
  const previous=this.tray
  const nativeId=this.nativeTrayId
  const native=nativeId?this.dockNodes.get(nativeId):undefined
  tray.id=nativeId??tray.id
  const anchor=native?this.nativePeekId??null:this.composerId??null
  const activityId='orch.hud.activity'
  const dockTodos=this.dockTodoNodes()
  const showHud=(workers.length>0||dockTodos.length>0)&&!this.nativeHudActivityId
  const sameTray=previous?.id===tray.id?previous:undefined
  const oldChildren=sameTray?.c??[]
  const cardIds=(node:ViewNode[])=>node.filter(child=>child.id!=='orch.tray.peek').map(child=>child.id).join()
  const cardsChanged=cardIds(oldChildren)!==cardIds(tray.c)
  if(previous&&!sameTray){
   if(previous.id!=='orch.tray'){
    for(const child of previous.c??[])ops.push(['del',child.id])
    const source=this.dockNodes.get(previous.id)?.props
    if(source)ops.push(['set',previous.id,{hidden:source.hidden??null,quiet:source.quiet??null,peek:source.peek??null,focus:source.focus??null}])
   }else ops.push(['del',previous.id])
  }
  if(nativeId&&native){
   const merged=this.mergedTrayProps(native.props,workers)
   tray.p=merged
   const previousProps=sameTray?.p??{}
   const changed=Object.fromEntries(Object.entries(merged).filter(([key,value])=>previousProps[key]!==value))
   if(Object.keys(changed).length)ops.push(['set',nativeId,changed])
   updateChildren(ops,nativeId,oldChildren,tray.c,anchor,cardsChanged||this.nativeTrayOrderDirty||anchor!==this.trayAnchor)
  }else if(sameTray&&!cardsChanged){
   updateView(ops,sameTray,tray)
   if(anchor!==this.trayAnchor)ops.push(['move',tray.id,'dock',anchor])
  }else{
   if(sameTray)ops.push(['del',tray.id])
   ops.push(['add',tray.id,'dock',anchor,tray])
  }
  const suppressed=this.peekRef?this.nativePeekId:undefined
  if(suppressed!==this.suppressedNativePeekId){
   const old=this.suppressedNativePeekId
   if(old&&this.dockNodes.has(old))ops.push(['set',old,{hidden:!!this.dockNodes.get(old)?.props.hidden}])
   if(suppressed)ops.push(['set',suppressed,{hidden:true}])
   this.suppressedNativePeekId=suppressed
  }
  if(showHud){
   if(!this.hudMounted){
    const carry=dockTodos.length&&!this.hudTodoParent?dockTodos:[]
    ops.push(['add',activityId,'dock',tray.id,row(activityId,'omp.hud.activity',carry)])
    if(carry.length){this.hudTodoNodes=carry;this.hudTodoParent=activityId}
   }else if(!sameTray||(!native&&cardsChanged)||anchor!==this.trayAnchor)ops.push(['move',activityId,'dock',tray.id])
  }else if(this.hudMounted){
   if(this.hudTodoParent===activityId){
    for(const todo of this.hudTodoNodes)ops.push(['del',todo.id])
    this.hudTodoNodes=[];this.hudTodoParent=undefined
   }
   ops.push(['del',activityId])
  }
  this.tray=tray;this.trayAnchor=anchor;this.hudMounted=showHud
  this.syncDockTodoNodes(ops,this.nativeHudActivityId??(showHud?activityId:undefined))
  this.nativeTrayOrderDirty=false
  return ops
 }
 openWorkerChat(id:string){
  if(!this.events.workers().some(w=>w.id===id))return
  if(this.workerRequest?.id!==id){
   if(this.localInputPending)this.discardLocalInput=true
   this.workerRequest={id,fetching:false,dirty:false}
   this.pendingView=undefined;this.workerHudPlan=undefined
  }
  this.pendingExit=false
  this.flushWorkerChat()
  return this.refreshWorkerChat()
 }
 workerDirty(id:string){if(this.workerRequest?.id===id)void this.refreshWorkerChat()}
 private async refreshWorkerChat(){
  const request=this.workerRequest
  if(!request||!this.events.workerView)return
  if(request.fetching){request.dirty=true;return}
  request.fetching=true
  try{
   const view=await this.events.workerView(request.id)
   if(view?.worker.id===request.id&&this.workerRequest===request){
    if(this.screen&&request.cwd!==view.worker.cwd)this.screen.dirty=true
    request.cwd=view.worker.cwd
    this.pendingView=view
    this.flushWorkerChat()
   }
  }finally{
   request.fetching=false
   if(request.dirty&&this.workerRequest===request){request.dirty=false;void this.refreshWorkerChat()}
  }
 }
 exitWorkerChat(){
  this.workerRequest=undefined
  this.pendingView=undefined
  this.workerHudPlan=undefined
  this.pendingExit=true
  this.flushWorkerChat()
 }
 private clearWorkerChat(ops:any[]){
  for(const id of this.workerViewIds)ops.push(['del',id])
  this.workerViewIds=[];this.workerChat=[]
 }
 private closeWorkerScreen(){
  if(!this.screen)return
  const frame=apc('x',{id:this.screen.id})
  this.screen=undefined
  if(this.rawOutput&&!this.activeChunk)this.rawOutput.push(Buffer.from(frame))
  else this.writeInjected(frame)
 }
 private screenTray(peek:string|null){
  const tray=trayNode(this.events.workers(),peek,true,0,this.events.readOnly?.())
  const native=this.nativeTrayId
  if(!native)return tray
  const children=new Map<string,string[]>()
  for(const [id,{parent}] of this.dockNodes){
   const list=children.get(parent)
   if(list)list.push(id)
   else children.set(parent,[id])
  }
  const copy=(id:string):ViewNode=>{
   const {k,props}=this.dockNodes.get(id)!
   return {id,k,p:{...props},c:children.get(id)?.map(copy)}
  }
  const cards=children.get(native)??[]
  tray.c.unshift(...cards.filter(id=>this.dockNodes.get(id)?.props.role==='omp.tray.card').map(copy))
  if(!peek&&this.nativePeekId){
   tray.p.peek=this.dockNodes.get(native)?.props.peek??undefined
   tray.c.push(copy(this.nativePeekId))
  }
  return tray
 }
 private renderWorkerScreen(worker:TrayWorkerSnapshot){
  let screen=this.screen
  if(screen&&screen.workerId!==worker.id){this.closeWorkerScreen();screen=undefined}
  if(screen&&(screen.sequence-screen.acked>=(this.credits??2)||
   (!screen.dirty&&!screen.draftDirty&&screen.tape===screen.showTape&&!this.pendingView)))return
  const ops:any[]=[],readOnly=this.events.readOnly?.()??false
  if(!screen){
   if(this.peekRef){this.peekRef=null;this.dirty=true}
   if(this.tapeOpen){this.tapeOpen=false;this.injectOps([['del','orch.overlay.tape']])}
   const id=workerScreenPrefix+(++this.screenSerial)
   const composer=workerComposer(worker,this.draft(worker.id),readOnly,this.workerRequest?.cwd)
   const tray=this.screenTray(null)
   const todo=workerHudNode(this.effectiveWorkerPlan(this.pendingView))
   screen=this.screen={id,workerId:worker.id,sequence:0,acked:0,composer,tray,chat:[],peek:null,tape:false,showTape:false,dirty:false,draftDirty:false,todo}
   this.flushWidgets()
   this.writeInjected(apc('o',{id,mode:'screen',inline:true,title:workerName(worker),role:'omp.session',chat:true,font:'sans'}))
   const css=avatarCss+'\n[data-role="omp.composer.bar"] > .sf-place, [data-role="omp.composer.bar"] > .sf-caption { display: none; }'
   this.writeInjected(tspOutput('s',{sf:id,name:'orch-avatars',css},'orchscreen',this.apcLimit))
   ops.push(['add','main',id,null,col('main','',[])],
    ['add','dock',id,null,col('dock','',[row('orch.hud.activity','omp.hud.activity',todo?[todo]:[]),tray,composer])],
    ['add','layer',id,null,col('layer','',[])],['focus',workerInputId(worker.id)])
  }else if(screen.dirty){
   const composer=workerComposer(worker,this.draft(worker.id),readOnly,this.workerRequest?.cwd)
   updateView(ops,screen.composer,composer)
   screen.composer=composer
   const tray=this.screenTray(screen.peek)
   const cards=(node:ViewNode)=>node.c!.filter(child=>child.p?.role==='omp.tray.card').map(child=>child.id).join()
   if(cards(tray)!==cards(screen.tray)){
    ops.push(['del',tray.id],['add',tray.id,'dock',composer.id,tray])
   }else updateView(ops,screen.tray,tray)
   screen.tray=tray
   screen.dirty=false
  }
  if(screen.draftDirty){
   const draft=this.draft(worker.id)
   Object.assign(screen.composer.c![1].c![0].p!,draft)
   ops.push(['set',workerInputId(worker.id),draft])
  }
  screen.draftDirty=false
  if(screen.showTape!==screen.tape){
   screen.tape=screen.showTape
   ops.push(screen.tape?['add','orch.overlay.tape','layer',null,tapeNode(this.events.workers())]:['del','orch.overlay.tape'])
  }
  if(this.pendingView){
   this.syncWorkerScreenTodo(ops,screen,this.pendingView)
   const blocks=workerChatBlocks(this.pendingView,readOnly)
   updateChildren(ops,'main',screen.chat,blocks)
   screen.chat=blocks
   this.pendingView=undefined
  }
  if(ops.length)this.writeInjected(tspOutput('f',{sf:screen.id,s:++screen.sequence,ops},`worker${screen.sequence}`,this.apcLimit))
 }
 private removeWorkerComposer(ops:any[]){
  if(!this.workerComposer)return
  for(const node of this.composerRoots(this.workerComposer))ops.push(['del',node.id])
  this.workerComposer=undefined
 }
 private composerRoots(composer:ViewNode){
  return this.surfaceKind==='omp'&&this.dockNodes.get(this.composerId!)?.props.role!=='omp.editor'?[composer]:composer.c!
 }
 private restoreCoordinator(){
  this.viewingWorkerId=null;this.peekRef=null
  const ops:any[]=[]
  this.clearWorkerChat(ops)
  this.removeWorkerComposer(ops)
  for(const id of this.mainChildIds)ops.push(['set',id,{hidden:this.hiddenMainIds.has(id)}])
  for(const [id,hidden] of this.composerControls)ops.push(['set',id,{hidden}])
  ops.push(...this.receiptVisibilityOps(false),...this.widgetOps(),...this.readPreviewOps(),...this.inlineAgentOps(),...this.trayOps())
  if(this.composerInputId)ops.push(['focus',this.composerInputId])
  return ops
 }
 private flushWorkerChat(){
  if(this.inApc)return
  if(this.pendingExit&&this.screen){this.closeWorkerScreen();this.pendingExit=false;this.flushWidgets()}
  if(!this.composerId||this.nativeScreens.size)return
  if(this.supportsWorkerScreen&&!this.viewingWorkerId&&this.workerRequest){
   const worker=this.events.workers().find(w=>w.id===this.workerRequest!.id)
   if(worker)this.renderWorkerScreen(worker)
   return
  }
  if(this.mainFull)return
  if(this.pendingExit){
   this.pendingExit=false
   if(this.viewingWorkerId){
    this.injectOps(this.restoreCoordinator())
    this.dirty=false
   }
  }
  if(!this.workerRequest)return
  const worker=this.events.workers().find(w=>w.id===this.workerRequest?.id)
  if(!worker)return
  const ops:any[]=[],composer=workerComposer(worker,this.draft(worker.id),this.events.readOnly?.()??false,this.workerRequest.cwd)
  if(this.viewingWorkerId!==worker.id||!this.workerComposer){
   if(this.workerComposer){
    this.clearWorkerChat(ops)
    this.removeWorkerComposer(ops)
   }
   else{
    for(const id of [...this.mainChildIds,...this.composerControls.keys()])ops.push(['set',id,{hidden:true}])
    ops.push(...this.receiptVisibilityOps(true))
   }
   const nativeFocus=this.nativeTrayId?this.dockNodes.get(this.nativeTrayId)?.props.focus:undefined
   this.viewingWorkerId=worker.id;this.peekRef=null;this.trayFocus=Math.max(this.trayFocus,nativeFocus??0)+1
   if(this.tapeOpen){ops.push(['del','orch.overlay.tape']);this.tapeOpen=false}
   const line=this.composerLineId
   const anchor=line&&this.dockNodes.get(line)?.parent===this.composerId?line:null
   for(const node of this.composerRoots(composer))ops.push(['add',node.id,this.composerId,anchor,node])
   ops.push(...this.widgetOps(),...this.readPreviewOps(),...this.inlineAgentOps(),...this.trayOps(),['focus',workerInputId(worker.id)])
   this.dirty=false
  }else if(this.workerComposer)updateView(ops,this.workerComposer,composer)
  this.workerComposer=composer
  if(this.pendingView&&this.mainSeen!==false){
   this.workerHudPlan=this.effectiveWorkerPlan(this.pendingView)
   const blocks=workerChatBlocks(this.pendingView,this.events.readOnly?.())
   updateChildren(ops,'main',this.workerChat,blocks)
   this.workerChat=blocks
   this.workerViewIds=blocks.map(node=>node.id)
   this.pendingView=undefined
  }
  this.syncDockTodoNodes(ops)
  this.injectOps(ops)
 }
 private draft(id:string):WorkerDraft{return this.workerDrafts.get(id)??{text:'',cursor:0}}
 private setWorkerDraft(text:string,cursor:number,recordUndo=true){
  const id=this.activeWorkerId
  if(!id)return
  const draft={text,cursor}
  const previous=this.draft(id)
  if(recordUndo&&text!==previous.text){
   const history=this.workerUndo.get(id)??[]
   history.push(previous)
   if(history.length>100)history.shift()
   this.workerUndo.set(id,history)
  }
  this.workerDrafts.set(id,draft)
  if(this.screen){this.screen.draftDirty=true;this.flushWorkerChat();return}
  const editor=this.workerComposer?.c?.[1]?.c?.[0]
  if(editor)editor.p={...editor.p,...draft}
  this.injectOps([['set',workerInputId(id),draft]])
 }
 private undoWorkerDraft(){
  if(!this.activeWorkerId)return
  const previous=this.workerUndo.get(this.activeWorkerId)?.pop()
  if(previous)this.setWorkerDraft(previous.text,previous.cursor,false)
 }
 private editWorkerDraft(from:number,to:number,insert:string,cursor=from+insert.length){
  const {text}=this.draft(this.activeWorkerId!)
  const next=text.slice(0,from)+insert+text.slice(to)
  this.setWorkerDraft(next,Math.max(0,Math.min(cursor,next.length)))
 }
 private submitWorkerMessage(message:string,interrupt=false){
  const id=this.activeWorkerId,task=message.trim()
  if(!id||id!==this.workerRequest?.id||!task||this.events.readOnly?.()||!this.events.sendWorker)return
  const worker=this.events.workers().find(w=>w.id===id)
  if(!worker)return
  this.workerUndo.delete(id)
  this.setWorkerDraft('',0,false)
  this.events.sendWorker(id,task,interrupt&&isLive(worker.status)?'interrupt':followupMode(worker))
 }
 private workerKey(key:string){
  const id=this.activeWorkerId
  if(!id||this.workerRequest?.id!==id)return
  key=workerKeyText(key)
  if(this.events.readOnly?.()){
   if(key==='\x1b'||key==='\x03')this.exitWorkerChat()
   return
  }
  const {text,cursor}=this.draft(id)
  const left=()=>Math.max(0,cursor-((text.codePointAt(cursor-2)??0)>0xffff?2:1))
  const right=()=>Math.min(text.length,cursor+((text.codePointAt(cursor)??0)>0xffff?2:1))
  switch(key){
   case '\r':this.submitWorkerMessage(text);break
   case '\x1b':
   case '\x03':{
    const status=this.events.workers().find(w=>w.id===id)?.status
    if(status&&isLive(status))this.events.action('tray.stop',id)
    else if(text||key==='\x03')this.setWorkerDraft('',0)
    else this.exitWorkerChat()
    break
   }
   case '\x15':this.setWorkerDraft('',0);break
   case '\x1a':this.undoWorkerDraft();break
   case '\x7f':
   case '\x08':this.editWorkerDraft(left(),cursor,'');break
   case '\x1b[3~':this.editWorkerDraft(cursor,right(),'');break
   case '\x1b[D':this.setWorkerDraft(text,left());break
   case '\x1b[C':this.setWorkerDraft(text,right());break
   case '\x1b[H':
   case '\x1bOH':
   case '\x1b[1~':this.setWorkerDraft(text,0);break
   case '\x1b[F':
   case '\x1bOF':
   case '\x1b[4~':this.setWorkerDraft(text,text.length);break
   default:if(key&&(key==='\n'||!/[\x00-\x1f\x7f]/.test(key)))this.editWorkerDraft(cursor,cursor,key)
  }
 }
 input(chunk:Uint8Array,streaming=false):Uint8Array{
  const incoming=Buffer.from(chunk).toString('latin1')
  if(this.surfaceKind==='acp'&&this.inputBuf.length>=1024&&
   (this.inputBuf.startsWith(INPUT_OSC)||this.inputBuf.startsWith(INPUT_APC)||this.inputBuf.startsWith(CLIPBOARD_OSC))&&
   !incoming.includes('\x07')&&!incoming.includes('\x1b')&&!incoming.includes('\\')){
   this.inputFragments.push(incoming)
   return Buffer.alloc(0)
  }
  const s=this.inputBuf+(this.inputFragments.length?this.inputFragments.splice(0).join(''):'')+incoming
  const workerInput=()=>!this.nativeScreens.size&&!!(this.viewingWorkerId||this.workerRequest)
  let out='',i=0,local=this.localInputPending||workerInput()
  while(i<s.length){
   const rest=s.slice(i),osc=rest.startsWith(INPUT_OSC),pasteEnd=this.discardPasteEnd
   if(this.coordinatorPaste){
    const end=rest.indexOf(PASTE_END)
    if(end<0){
     const esc=rest.lastIndexOf('\x1b')
     const size=esc>=0&&PASTE_END.startsWith(rest.slice(esc))?esc:rest.length
     out+=rest.slice(0,size);i+=size
     break
    }
    out+=rest.slice(0,end+PASTE_END.length)
    i+=end+PASTE_END.length
    this.coordinatorPaste=false
    local=workerInput()
   }else if(streaming&&rest==='\x1b')break
   else if(!local&&pasteEnd===undefined&&rest.startsWith(PASTE_START)){
    this.coordinatorPaste=true
    out+=PASTE_START;i+=PASTE_START.length
   }else if(!local&&rest.length>1&&PASTE_START.startsWith(rest)&&pasteEnd===undefined)break
   else if(this.surfaceKind==='acp'&&rest.startsWith(CLIPBOARD_OSC)){
    const body=rest.slice(CLIPBOARD_OSC.length)
    const end=body.search(/\x07|\x1b\\/)
    if(end<0)break
    const length=CLIPBOARD_OSC.length+end+(body[end]==='\x07'?1:2)
    if(!local&&pasteEnd===undefined){
     this.composerImages.capture(body.slice(0,end))
     out+=rest.slice(0,length)
    }
    i+=length
   }else if(osc||rest.startsWith(INPUT_APC)){
    const end=rest.indexOf(ST,2),bel=osc?rest.indexOf('\x07',2):-1
    const finish=end>=0&&(bel<0||end<bel)?end:bel
    if(pasteEnd!==undefined){
     const esc=rest.indexOf('\x1b',2)
     if(esc>=0&&esc+1<rest.length&&(finish<0||esc<finish)){
      this.discardPasteEnd=0
      i+=esc
      continue
     }
    }
    if(finish<0)break
    const length=finish+(finish===end?2:1)
    const frame=this.rewriteAckFrame(Buffer.from(rest.slice(0,length),'latin1').toString('utf8'),osc)
    if(frame){
     const handled=this.handleInputFrame(frame,osc)
     if(handled!==true)out+=Buffer.from(handled||frame).toString('latin1')
    }
    if(pasteEnd===undefined){
     this.discardLocalInput=false
     local||=workerInput()
    }
    i+=length
   }else if((rest.length>1||pasteEnd!==undefined)&&(INPUT_OSC.startsWith(rest)||INPUT_APC.startsWith(rest)||this.surfaceKind==='acp'&&CLIPBOARD_OSC.startsWith(rest)))break
   else if(pasteEnd!==undefined){
    if(s[i]===PASTE_END[pasteEnd]){
     i++
     if(pasteEnd+1===PASTE_END.length){
      this.discardPasteEnd=undefined
      this.discardLocalInput=false
      local=workerInput()
     }else this.discardPasteEnd=pasteEnd+1
    }else if(s[i]==='\x1b'){
     this.discardPasteEnd=1
     i++
    }else{
     this.discardPasteEnd=0
     const next=s.indexOf('\x1b',i+1)
     i=next<0?s.length:next
    }
   }else if(!local){
    const next=s.indexOf('\x1b',i+1),end=next<0?s.length:next
    out+=s.slice(i,end);i=end
   }else if(rest.startsWith(PASTE_START)){
    if(this.discardLocalInput){
     this.discardPasteEnd=0
     i+=PASTE_START.length
     continue
    }
    const end=rest.indexOf(PASTE_END,PASTE_START.length)
    if(end<0)break
    const id=this.activeWorkerId
    if(id&&this.workerRequest?.id===id&&!this.events.readOnly?.()){
     const {cursor}=this.draft(id)
     this.editWorkerDraft(cursor,cursor,Buffer.from(rest.slice(PASTE_START.length,end),'latin1').toString('utf8'))
    }
    i+=end+PASTE_END.length
    this.discardLocalInput=false
   }else{
    if(rest.startsWith(ST)){i+=ST.length;continue}
    const key=rest.match(/^(?:\x1b\[[0-?]*[ -/]*[@-~]|\x1bO[@-~]|[^\x00-\x1f\x7f]+)/)?.[0]
    if(!key&&/^\x1b(?:\[[0-?]*[ -/]*|O)$/.test(rest))break
    if(!key&&rest[0]==='\x1b'&&rest.length>1){i++;continue}
    if(!this.discardLocalInput)this.workerKey(this.inputDecoder.decode(Buffer.from(key??rest[0],'latin1'),{stream:true}))
    this.discardLocalInput=false
    i+=key?.length??1
   }
  }
  this.inputBuf=s.slice(i)
  this.localInputPending=local&&!this.coordinatorPaste&&!!this.inputBuf
  if(!this.localInputPending)this.discardLocalInput=false
  return Buffer.from(out,'latin1')
 }
 private rewriteAckFrame(frame:string,osc:boolean){
  const other=this.discardPasteEnd===undefined?frame:''
  try{
   const start=(osc?INPUT_OSC:INPUT_APC).length
   const verb=frame.slice(start,start+2)
   if(verb!=='e;'&&verb!=='r;')return other
   const prefix=frame.slice(0,start+2),suffix=frame.endsWith(ST)?ST:'\x07'
   const j=JSON.parse(frame.slice(prefix.length,-suffix.length))
   if(other&&j.r==='hello'){
    if(Array.isArray(j.kinds))this.helloKinds=new Set(j.kinds)
    this.composerImages.enabled=!this.helloKinds||this.helloKinds.has('image')
    this.composerImages.annotate=false
    if(Number.isSafeInteger(j.apc)&&j.apc>=128)this.apcLimit=Math.min(j.apc,65_536)
    this.credits=Number.isSafeInteger(j.credits)&&j.credits>0?j.credits:2
   }
   if(other&&j.r==='blobs'&&this.pendingBlobQueryIds.length){
    const id=this.pendingBlobQueryIds.shift()!
    const pending=this.liveBlob(id)
    if(pending){
     this.sentBlobs.add(id)
     if(!Array.isArray(j.have)||!j.have.includes(id))this.pendingControlFrames.push(tspBlob(pending.bytes,pending.mime,this.apcLimit))
    }
    if(this.pendingControlFrames.length)this.flushDecorations()
    return ''
   }
   if(other&&(j.r==='hello'||j.ev==='features')&&Array.isArray(j.features)){
    this.composerImages.annotate=j.features.includes('annotate')
    // A dock-capable Tern can show the screen as a page even when it doesn't advertise inline placement.
    this.supportsWorkerScreen=j.features.includes('dock')||j.features.includes('inline')
    if(!this.supportsWorkerScreen&&this.screen){
     this.closeWorkerScreen()
     this.flushWorkerChat()
     void this.refreshWorkerChat()
    }
   }
   if(typeof j.sf==='string'&&j.sf.startsWith(workerScreenPrefix)){
    if(!this.screen||j.sf!==this.screen.id)return ''
    if(j.ev==='ack'||j.r==='ack'){
     if(Number.isSafeInteger(j.s)&&j.s>this.screen.acked&&j.s<=this.screen.sequence){
      this.screen.acked=j.s
      this.flushWorkerChat()
     }
     return ''
    }
    if(verb!=='e;')return ''
   }
   if(j.ev!=='ack'&&j.r!=='ack')return other
   if(j.sf!==undefined&&j.sf!==this.surfaceId)return frame
   if(!Number.isSafeInteger(j.s)||!this.outstandingMain.has(j.s))return ''
   for(const s of this.outstandingMain){
    if(s>j.s)break
    this.outstandingMain.delete(s)
   }
   let mapped:number|undefined
   for(const [outS,childS] of this.outToChildS){
    if(outS>j.s)break
    this.outToChildS.delete(outS)
    mapped=childS
   }
   if(this.blockedChild&&!this.mainFull){
    const bytes=this.drainChildOutput()
    if(this.events.resumeOutput)this.events.resumeOutput(bytes)
    else this.writeInjected(bytes.toString('utf8'))
   }
   this.flushDecorations()
   if(mapped===undefined)return ''
   j.s=mapped
   return prefix+JSON.stringify(j)+suffix
  }catch{return other}
 }
 private handleGone(j:any){
  const sf=j.sf??j.id
  if(this.screen&&sf===this.screen.id){
   this.screen=undefined
   this.exitWorkerChat()
   this.flushWidgets()
   return true
  }
  if(this.nativeScreens.delete(sf)){
   this.flushWorkerChat()
   if(this.workerRequest)void this.refreshWorkerChat()
   return false
  }
  if(j.sf!==undefined&&j.sf!==this.surfaceId)return false
  const ids=new Set<string>(Array.isArray(j.ids)?j.ids:[j.id])
  const ops:any[]=[],changedWakes=new Set<string>()
  for(const id of ids){
   if(typeof id!=='string')continue
   if(id==='main')this.widgets.clear()
   if(id.startsWith('orch.widget.')){
    const widgetId=id.slice('orch.widget.'.length)
    this.mountedWidgets.delete(widgetId)
    this.widgets.delete(widgetId)
   }
   if(id==='main'||this.nodeParent.has(id)||id.startsWith('orch.agent.wrap.'))this.forgetMainTree(id,ops,changedWakes,true)
   this.mainChildIds.delete(id);this.hiddenMainIds.delete(id)
   if(id==='main'){this.mainSeen=false;this.mainChildIds.clear();this.hiddenMainIds.clear();this.wakePrompts.clear()}
  }
  this.wakeReceiptOps(ops,changedWakes)
  this.injectOps(ops.filter(([,id])=>!ids.has(id)))
  this.flushTray()
  return false
 }
 private handleInputFrame(frame:string,osc:boolean){
  try{
   const prefix=(osc?INPUT_OSC:INPUT_APC)+'e;'
   if(!frame.startsWith(prefix))return false
   const suffix=osc&&frame.endsWith('\x07')?'\x07':ST
   const j=JSON.parse(frame.slice(prefix.length,-suffix.length))
   const screen=this.screen&&j.sf===this.screen.id?this.screen:undefined
   if(j.ev==='gone')return this.handleGone(j)
   if(j.ev==='resize'){
    const cols=Number.isSafeInteger(j.cols)&&j.cols>0,rows=Number.isSafeInteger(j.rows)&&j.rows>0
    if(cols)this.cols=j.cols
    if(rows)this.rows=j.rows
    if((cols||rows)&&this.cols&&this.rows)this.events.resize?.(this.cols,this.rows)
    return !!screen
   }
   if(!screen&&j.sf!==undefined&&j.sf!==this.surfaceId)return false
   if(screen&&!['edit','undo','send','action','act'].includes(j.ev))return true
   if(['ack','hello','theme','visible','features'].includes(j.ev))return false
   if(this.discardLocalInput)return true
   const act=String(j.act??j.action??''),id=String(j.id??'')
   if(this.surfaceKind==='acp'){
    const result=this.composerImages.event(id,j.ev,act,j.value,!!this.activeWorkerId||!!this.workerRequest)
    if(result!==undefined)return result
   }
   if(id.startsWith('orch.widget.')){
    const widgetId=id.slice('orch.widget.'.length).split('.')[0]
    if(screen||this.activeWorkerId||!this.mountedWidgets.has(widgetId)||!this.widgets.has(widgetId))return true
    if(act==='widget.open'||act.startsWith('widget.open=')){
     if((act==='widget.open'?j.value:act.slice('widget.open='.length))===widgetId)this.events.widgetOpen?.(widgetId)
    }else if(!this.events.readOnly?.()&&['change','comment','uncomment','action','submit','select'].includes(j.ev)){
     this.events.widgetEvent?.(widgetId,j.ev,j)
    }
    return true
   }
   if((id==='orch.hud.todo'||id==='orch.worker.hud.todo')&&['activate','action','act'].includes(j.ev))return true
   const active=this.activeWorkerId
   if(this.screen&&!screen&&(id.startsWith('orch.worker.')||id.startsWith('orch.composer.')||act.startsWith('orch.worker_')))return true
   if(screen&&(j.ev==='action'||j.ev==='act')){
    const {name,ref}=actionTarget(act,j)
    if(this.nativeTrayId&&(this.dockNodes.has(id)||id==='orch.tray'&&name.startsWith('tray.')&&
     (ref?!this.events.workers().some(w=>w.id===ref):!screen.peek))){
     if(id==='orch.tray')j.id=this.nativeTrayId
     if(name==='tray.open'||name==='tray.thread'||name==='agent.steer')this.exitWorkerChat()
     else if(screen.peek){screen.peek=null;screen.dirty=true;this.flushWorkerChat()}
     j.sf=this.surfaceId
     return prefix+JSON.stringify(j)+suffix
    }
    this.dispatch(act,j)
    return true
   }
   const workerField=id.startsWith('orch.worker.'),currentField=active&&id===workerInputId(active)&&this.workerRequest?.id===active
   if(j.ev==='send'){
    if(this.composerInputId&&(id===this.composerInputId||currentField)&&typeof j.text==='string'&&(
     (this.surfaceKind==='acp'&&wakePattern.test(j.text))||parseHandoffHeader(j.text)
    )){
     if(!screen&&j.id===this.composerInputId)return false
     if(screen)j.sf=this.surfaceId
     j.id=this.composerInputId
     return prefix+JSON.stringify(j)+suffix
    }
    if(!workerField)return !!screen||this.surfaceKind==='omp'&&!!this.viewingWorkerId
    if(currentField&&typeof j.text==='string')this.submitWorkerMessage(j.text)
    return true
   }
   if(['edit','undo'].includes(j.ev)&&(active||workerField)){
    if(active&&currentField&&!this.events.readOnly?.()){
     if(j.ev==='undo')this.undoWorkerDraft()
     else if(typeof j.text==='string'&&Number.isInteger(j.from)&&Number.isInteger(j.to)&&Number.isInteger(j.cursor)){
      const {text,cursor}=this.draft(active)
      if(typeof j.len==='number'&&j.len!==text.length)this.setWorkerDraft(text,cursor,false)
      else if(j.from>=0&&j.from<=j.to&&j.to<=text.length)this.editWorkerDraft(j.from,j.to,j.text,j.cursor)
     }
    }
    return true
   }
   if(this.surfaceKind==='omp'){
    const {name,value,ref}=actionTarget(act,j)
    const ours=id.startsWith('orch.')||name.startsWith('orch.')
    const worker=ref===this.viewingWorkerId||ref===this.peekRef||this.events.workers().some(w=>w.id===ref)
    if(ref&&!worker&&(name==='tray.peek'||name==='tray.open')&&!ours){
     if(this.peekRef!==null){this.peekRef=null;this.refreshTray()}
     return false
    }
    if(name==='tray.peek'){
     if(ref?!worker:this.peekRef===null)return false
    }else if(name==='fleet.tape'){
     if(!ours&&!(this.tapeOpen&&(value??j.value)==='off'))return false
    }else if(/^(tray\.(open|thread|stop|kill|dismiss)|agent\.steer)$/.test(name)){
     if(!worker&&!ref.startsWith('w_'))return false
    }else if(!ours){
     return !!this.viewingWorkerId&&name==='submit'&&this.dockNodes.has(id)
    }
   }
   if(/^(?:(?:orch|tray|fleet)\.|agent\.steer(?:=|$))/.test(act)||id.startsWith('orch.')){this.dispatch(act,j);return true}
  }catch{}
  return false
 }
 private trackOsc7(bytes:Buffer){
  const prefix='\x1b]7;'
  const text=this.osc7Pending+bytes.toString('utf8')
  this.osc7Pending=''
  let pos=0
  for(;;){
   const at=text.indexOf(prefix,pos)
   if(at<0){
    const esc=text.lastIndexOf('\x1b')
    if(esc>=pos&&prefix.startsWith(text.slice(esc)))this.osc7Pending=text.slice(esc)
    return
   }
   const bodyStart=at+prefix.length
   const bel=text.indexOf('\x07',bodyStart),st=text.indexOf(ST,bodyStart)
   const end=bel>=0&&(st<0||bel<st)?bel:st
   if(end<0){
    const rest=text.slice(at)
    if(rest.length<=4096)this.osc7Pending=rest
    return
   }
   const path=parseOsc7Path(text.slice(bodyStart,end))
   if(path)this.currentCwd=path.includes('%')?workspaceDirectory(path)??path:path
   pos=end+(end===st?2:1)
  }
 }
 dispatch(act:string,j:any){
  const{name,value:val,ref:id}=actionTarget(act,j)
  if(this.events.readOnly?.()&&/^(tray\.(stop|kill|dismiss)|agent\.steer|orch\.worker_(send|interrupt))$/.test(name))return
  if(name)this.events.traceAction?.(name,id)
  if(name==='tray.peek'&&this.screen){
   this.screen.peek=id||null;this.screen.dirty=true;this.flushWorkerChat()
  }else if(name==='tray.peek'){this.peekRef=id||null;this.refreshTray()}
  else if(name==='tray.open'||name==='tray.thread'||name==='agent.steer')void this.openWorkerChat(id)
  else if(name==='orch.exit_worker')this.exitWorkerChat()
  else if(name==='orch.worker_send'||name==='orch.worker_interrupt'){
   if(val&&val===this.activeWorkerId)this.submitWorkerMessage(this.draft(val).text,name==='orch.worker_interrupt')
  }
  else if(name==='fleet.tape'){
   const open=(val??j.value)!=='off'
   if(this.screen){this.screen.showTape=open;this.flushWorkerChat();return}
   if(!open&&!this.tapeOpen)return
   const ops:any[]=this.tapeOpen?[['del','orch.overlay.tape']]:[]
   this.tapeOpen=open
   if(open)ops.push(['add','orch.overlay.tape','layer',null,tapeNode(this.events.workers())])
   this.injectOps(ops)
  }
  else this.events.action(name,id)
 }
}
export function createInjectionWriter(proxy:TspProxy,write:(s:string)=>void){
 const pendingInjected:string[]=[];let writingChild=false
 const flush=()=>{if(!writingChild&&!proxy.inApc)while(pendingInjected.length)write(pendingInjected.shift()!)}
 return{pendingInjected,writeInjected(s:string){pendingInjected.push(s);flush()},beginChild(){writingChild=true},endChild(){writingChild=false;flush()},flush}
}
export function stripShimsFromPath(envPath:string|undefined,shimsDir:string,platform=process.platform):string|undefined{
 const windows=platform==='win32',separator=windows?';':':'
 const normalize=(path:string)=>windows
  ?win32.normalize(path.replace(/^"(.*)"$/,'$1')).replace(/\\+$/,'').toLowerCase()
  :posix.normalize(path).replace(/\/+$/,'')
 const shims=normalize(shimsDir)
 return envPath?.split(separator).filter(entry=>normalize(entry)!==shims).join(separator)
}
export function acpChildEnv(env:NodeJS.ProcessEnv,shimsDir:string,platform=process.platform,sourceAgent?:string):NodeJS.ProcessEnv{
 const child:NodeJS.ProcessEnv={...env,TERM_PROGRAM:env.TERM_PROGRAM??'tern',TERN_ORCH_TSP_WRAPPED:'1'}
 const profile=sourceAgent?providerProfile(sourceAgent):undefined
 profile?.prepareEnv?.(child,{effort:env.TERN_ORCH_EFFORT})
 const pane=env.TERN_PANE||env.TERN_WINDOW_PANE
 if(pane)child.TERN_PANE=pane
 for(const key of ['TERN_WINDOW_PANE','TERN_WINDOW_SOCKET','TERN_PROMPT_FILE'])delete child[key]
 const windows=platform==='win32',pathApi=windows?win32:posix,separator=windows?';':':'
 const copilotShim=pathApi.join(shimsDir,'copilot-acp')
 const preparePath=(path:string|undefined)=>stripShimsFromPath(stripShimsFromPath(path,shimsDir,platform),copilotShim,platform)
 child.TERN_PATH_PREPEND=preparePath(env.TERN_PATH_PREPEND)
 const copilotPath=(path:string|undefined)=>{
  if(profile?.id!=='copilot')return path
  const command=resolveAgent('copilot',{path}).command
  child.TERN_ORCH_REAL_COPILOT=command
  child.TERN_ORCH_COPILOT_PATH=path??''
  return [copilotShim,path].filter(Boolean).join(separator)
 }
 if(platform!=='win32'){
  child.PATH=copilotPath(preparePath(env.PATH))
  return child
 }
 const pathKeys=Object.keys(env).filter(key=>key.toUpperCase()==='PATH')
 const path=preparePath(env[pathKeys.sort()[0]])
 for(const key of pathKeys)delete child[key]
 const claude=[
  env.LOCALAPPDATA&&win32.join(env.LOCALAPPDATA,'Tern','agents','claude','node_modules','@anthropic-ai',`claude-agent-sdk-win32-${process.arch}`,'claude.exe'),
  env.CLAUDE_CODE_EXECUTABLE,
  path&&Bun.which('claude.exe',{PATH:path}),
  env.APPDATA&&win32.join(env.APPDATA,'npm','node_modules','@anthropic-ai','claude-code','bin','claude.exe'),
  env.USERPROFILE&&win32.join(env.USERPROFILE,'.local','bin','claude.exe'),
 ].find(file=>file&&win32.basename(file).toLowerCase()==='claude.exe'&&existsSync(file))
 child.Path=copilotPath(claude?[win32.dirname(claude),path].filter(Boolean).join(';'):path)
 return child
}
export function parseOsc7Path(uri:string,platform=process.platform):string|undefined{
 let url:URL
 try{url=new URL(uri.trim())}catch{return}
 if(url.protocol!=='file:')return
 let pathname:string
 try{pathname=decodeURIComponent(url.pathname)}catch{return}
 if(platform==='win32'){
  if(/^\/[A-Za-z]:(?:\/|$)/.test(pathname))return win32.normalize(pathname.slice(1))
  if(url.hostname&&url.hostname.toLowerCase()!=='localhost')return win32.normalize(`\\\\${url.hostname}${pathname}`)
  return pathname?win32.normalize(pathname):undefined
 }
 return pathname||undefined
}
export function acpArgvAgent(argv:string[]){
 if(/^(omp|omp\.exe|omp\.cmd)$/i.test(argv[0]?.split(/[/\\]/).at(-1)??''))return 'omp'
 const i=argv.indexOf('acp')
 if(i<0)return
 let session:string|undefined
 for(let j=i+1;j<argv.length;j++){
  const arg=argv[j]
  const typed=arg.match(/^--typed=(.+)$/)
  if(typed)return typed[1]
  const inlineSession=arg.match(/^--(?:resume|restore|fork)=(.+)$/)
  if(inlineSession){session=inlineSession[1];continue}
  if(['--resume','--restore','--fork'].includes(arg)){session=argv[++j]??session;continue}
  if(['--model','--mode','--prompt','--add-dir','--handoff','--effort','--orch-effort'].includes(arg)){j++;continue}
  if(!arg.startsWith('-'))return arg
 }
 return session?.split(':')[0]||undefined
}
export function createTrayBridge(o:{
 pane:string;sourceAgent?:string;proxy:()=>TspProxy;
 onWorkers:(workers:TrayWorkerSnapshot[])=>void;
 request:(path:string,body:any,write?:boolean)=>Promise<any>|undefined;
 setMode?:(mode:NormalizedPermissionMode)=>void;
 isReadOnly:()=>boolean;
}){
 const isOmp=o.sourceAgent?providerProfile(o.sourceAgent).id==='omp':false
 let syncedWritable=false,switching=false
 return {
  switchSession(){switching=true},
  modeChanged(mode:NormalizedPermissionMode){
   if(o.setMode)o.setMode(mode)
   else if(o.pane)void o.request(`/api/panes/${encodeURIComponent(o.pane)}/mode`,{mode},true)
  },
  reset(transcript:boolean){
   syncedWritable=false
   o.onWorkers([])
   const resetTranscript=transcript&&(isOmp||switching)
   switching=false
   o.proxy().resetSession(resetTranscript)
  },
  event(m:any){
   const proxy=o.proxy()
   if(m.type==='snapshot'&&Array.isArray(m.widgets))proxy.setWidgets(m.widgets)
   if(m.type==='render_widget'&&m.widget)proxy.mountWidget(m.widget)
   if(m.workers){o.onWorkers(m.workers);proxy.workersUpdated(!!o.pane)}
   if(!o.isReadOnly()&&(m.type==='snapshot'||!syncedWritable)){
    syncedWritable=true
    if(!o.setMode)proxy.syncMode()
   }
   if(m.type==='worker_dirty'&&m.workerId)proxy.workerDirty(m.workerId)
   if(m.type==='inspect_worker'&&m.workerId)void proxy.openWorkerChat(m.workerId)
   if(m.type==='capture_transcript'&&m.requestId&&!o.isReadOnly())
    void o.request(`/api/panes/${encodeURIComponent(o.pane)}/transcript`,{request_id:m.requestId,turns:proxy.captureTranscript(),cwd:proxy.currentCwd??process.cwd(),source_agent:o.sourceAgent})
  },
 }
}
export async function runTspWrap(argv:string[]){
 const sourceAgent=acpArgvAgent(argv)
 const isOmp=sourceAgent?providerProfile(sourceAgent).id==='omp':false
 const debug=(x:any)=>{if(process.env.TERN_ORCH_DEBUG)try{appendFileSync(process.env.TERN_ORCH_DEBUG,JSON.stringify({t:Date.now(),...x})+'\n')}catch{}}
 debug({event:'start',argv,env:{pane:process.env.TERN_PANE,windowPane:process.env.TERN_WINDOW_PANE,broker:process.env.TERN_ORCH_BROKER,py:process.env.TERN_ORCH_PYTHON},stdin:{isTTY:(process.stdin as any).isTTY,hasRaw:typeof (process.stdin as any).setRawMode}})
 const stdinRaw=process.stdin as any
 let onInput:((c:Uint8Array)=>void)|undefined
 const earlyInput:Uint8Array[]=[]
 const fastStdin=startFastWinStdin(chunk=>{
  if(onInput)onInput(chunk)
  else earlyInput.push(chunk)
 })
 if(!fastStdin){
  if(stdinRaw.isTTY&&typeof stdinRaw.setRawMode==='function')stdinRaw.setRawMode(true)
  if(typeof stdinRaw.resume==='function')stdinRaw.resume()
 }
 const restoreRaw=()=>{
  if(fastStdin){fastStdin.stop();return}
  try{if(stdinRaw.isTTY&&typeof stdinRaw.setRawMode==='function')stdinRaw.setRawMode(false)}catch{}
 }
 process.once('exit',restoreRaw)
 const helper=fileURLToPath(new URL(process.platform==='win32'?'./conpty-helper.py':'./pty-helper.py',import.meta.url))
 const py=process.env.TERN_ORCH_PYTHON??(process.platform==='win32'?'python':'python3')
 const pane=process.env.TERN_PANE||process.env.TERN_WINDOW_PANE||''
 const connection=crypto.randomUUID()
 const shimsDir=resolve(dirname(fileURLToPath(import.meta.url)),'..','shims')
 const childEnv=acpChildEnv(process.env,shimsDir,process.platform,sourceAgent)
 configureVisuals(childEnv,sourceAgent,shimsDir)
 childEnv.TERN_ORCH_CONNECTION=connection
 if(isOmp&&!/[/\\]/.test(argv[0])){
  const exe=process.platform==='win32'?'omp.exe':'omp'
  const bundled=process.platform==='win32'&&childEnv.LOCALAPPDATA&&join(childEnv.LOCALAPPDATA,'Tern','omp','bin',exe)
  const program=Bun.which(exe,{PATH:childEnv.Path??childEnv.PATH??''})
   ??[bundled,join(homedir(),'.bun','bin',exe)].find(path=>path&&existsSync(path))
  if(program)argv=[program,...argv.slice(1)]
 }
 const cmd=[py,helper,'--resize-port','0',...argv]
 debug({event:'spawn',cmd,transport:basename(helper)})
 const p=Bun.spawn({cmd,stdin:'pipe',stdout:'pipe',stderr:'pipe',env:childEnv,windowsHide:true})
 let resizePort=0;(async()=>{const r=(p.stderr as ReadableStream<Uint8Array>).getReader();const dec=new TextDecoder();let s='';for(;;){const x=await r.read();if(x.done)break;s+=dec.decode(x.value);const m=s.match(/TERN_ORCH_RESIZE_PORT=(\d+)/);if(m)resizePort=Number(m[1]);if(/error|traceback|winerror/i.test(s))debug({event:'stderr',text:s.slice(-4000)})}})().catch(e=>debug({event:'stderr-error',error:String(e)}))
 const udp=createSocket('udp4')
 const sendResize=(cols:number,rows:number)=>{if(resizePort)udp.send(`${cols},${rows}\n`,resizePort,'127.0.0.1')}
 let workers:TrayWorkerSnapshot[]=[]
 const bridge=createTrayBridge({
  pane,sourceAgent,proxy:()=>proxy,
  onWorkers:next=>{workers=next},
  request:(path,body,write)=>tray.request(path,body,write),
  setMode:mode=>tray.setMode(mode),
  isReadOnly:()=>tray.readOnly,
 })
 const events:TspEvents={
  workers:()=>workers,readOnly:()=>tray.readOnly,
  widgetOpen:id=>{void tray.request('/api/widgets/'+encodeURIComponent(id)+'/open',{},true)},
  widgetEvent:(id,event,data)=>{
   if(!tray.readOnly)void tray.request('/api/widgets/'+encodeURIComponent(id)+'/event',{event,data},true)
  },
  resumeOutput:bytes=>process.stdout.write(bytes),
  workerView:async id=>{
   const result=await tray.request(`/api/workers/${encodeURIComponent(id)}/view`)
   if(result)try{return await result.json() as WorkerView}catch{}
  },
  sendWorker:async(id,task,mode)=>{
   if(await tray.request(`/api/workers/${encodeURIComponent(id)}/followup`,{task,mode}))proxy.workerDirty(id)
  },
  action:(action,id)=>{
   if(!id||!workers.some(worker=>worker.id===id))return
   const base=`/api/workers/${encodeURIComponent(id)}`
   if(action==='tray.stop'||action==='tray.kill')void tray.request(base+'/stop',{close:action==='tray.kill'})
   else if(action==='tray.dismiss')void tray.request(base+'/dismiss',{})
  },
  resize:sendResize,traceAction:(act,id)=>debug({event:'tray-action',act,id}),
  modeChanged:bridge.modeChanged,
 }
 const identity=sourceAgent&&!isOmp?new SessionIdentityTracker(sourceAgent,id=>{bridge.switchSession();tray.switchTo(id)}):undefined
 const proxy=new TspProxy(events,s=>writer.writeInjected(s),identity,sourceAgent?.toLowerCase())
 const writer=createInjectionWriter(proxy,s=>process.stdout.write(Buffer.from(s)))
 const tray=new TraySession({pane,connection,windowKey:process.env.TERN_WINDOW_KEY??'',provider:sourceAgent?.toLowerCase()},
  ()=>Bun.file(process.env.TERN_ORCH_BROKER??defaultBrokerPath()).json(),
  ()=>proxy.currentCwd??process.cwd(),
  bridge.reset,bridge.event,
  error=>debug({event:'broker-loop-error',error:String(error)}))
 const interrupt=()=>{restoreRaw();void tray.close(p.exitCode!==null).finally(()=>process.exit(130))}
 process.once('SIGINT',interrupt)
 tray.start()
 const output=(async()=>{for await(const c of p.stdout){writer.beginChild();const out=proxy.output(c);const os=out.toString();if(os.includes('_tsp;'))debug({event:'child-tsp',kinds:['_tsp;q','_tsp;o','_tsp;f','_tsp;s'].filter(x=>os.includes(x)),bytes:c.length});process.stdout.write(out);writer.endChild()}})()
 const forwardInput=(c:Uint8Array)=>{
  const inp=proxy.input(new Uint8Array(c),true);const is=inp.toString()
  if(is.includes('877')||is.includes('_tsp;'))debug({event:'host-input',bytes:inp.length,hello:is.includes('hello')})
  p.stdin.write(inp)
 }
 onInput=forwardInput
 if(fastStdin){for(const chunk of earlyInput.splice(0))forwardInput(chunk)}
 else process.stdin.on('data',forwardInput)
 try{
  const [code]=await Promise.all([p.exited,output])
  process.exitCode=code
 }finally{
  if(!fastStdin){
   process.stdin.off('data',forwardInput)
   process.stdin.pause()
  }
  udp.close()
  restoreRaw()
  process.off('exit',restoreRaw)
  process.off('SIGINT',interrupt)
  await tray.close(p.exitCode!==null)
 }
}
