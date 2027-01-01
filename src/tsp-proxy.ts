import {FleetChrome,btn,col,doneGroup,donePageOps,doneRef,fleetJobs,isLive,modelLine,oneLine,row,txt,updateChildren,updateView,workerActions,type FleetJob,type ProviderDone,type ViewNode} from './fleet-chrome'
import {foregroundJobs,isActiveJob,jobDisplayStatus,outputLimit,type BackgroundJob} from './background-jobs'
import {InspectorIdentity} from './inspector-identity'
import {jobWidgetNode,parseJobProgress} from './job-progress'
export {tapeNode} from './fleet-chrome'
import {WorkerReview,type PlanDecision} from './plan-review'
import {ReviewEditor} from './review-notes'
import {OVERSEER_CARD_ID,OVERSEER_EDITOR_ID,isActiveOverseerDecision,overseerCardNode,overseerPaused} from './overseer-card'
import {remoteApprovalCard} from './remote-approval-card'
import type {Decision} from './remote-policy'
import type {RemoteApproval} from './remote-wire'
import type {Snapshot} from './overseer-types'
import {asBlob,thumbnails,WorkerImages} from './worker-images'
import type {FollowUpMode,HandoffToolSummary,HandoffTurn,NativeAgent,NormalizedPermissionMode,PlanStep,TrayWorkerSnapshot,WorkerImage,WorkerPeerMessage,WorkerStatus,WorkerView,WorkerThumbnail} from './types'
import {isDeepStrictEqual} from 'node:util'
import {usageFooter,workerTimeline} from './worker-transcript'
import {createSocket} from 'node:dgram'
import {createHash} from 'node:crypto'
import {appendFileSync,existsSync} from 'node:fs'
import {readFile} from 'node:fs/promises'
import {basename,dirname,join,posix,resolve,win32} from 'node:path'
import {homedir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {resolveAgent} from './agent-registry'
import {handoffMode,isGenericProvider,matchingModeIds,modeIdKey,providerProfile,providerProfiles} from './provider-profiles'
import {modes as copilotModes} from './copilot-modes'
import {handoffNextStep,parseHandoffHeader,type ParsedHandoffHeader} from './handoff'
import {defaultBrokerPath} from './mcp-server'
import {SessionIdentityTracker} from './session-identity'
import {TraySession,type OverseerActionResult} from './tray-session'
import {AcpWakes} from './acp-wakes'
import {workspaceDirectory} from './workspace'
import {configureVisuals} from './visual-guidance'
import {expandEmojiMarkdown,loadEmojiPack,type EmojiPack} from './emoji-pack'
import {inlinePages} from './inline-pages'
import {graphProse} from './graph-prose'
import {fleetMentions} from './fleet-mentions'
import {decorateWorkerReplies} from './worker-visuals'
import {refreshWorkerProse,workerMarkHrefs} from './worker-marks'
import {resolveWorkerPins,unmatchedWorkerPinNodes,type ResolvedWorkerPin} from './worker-pins'
import {configureCustomSteeringBridge} from './steering-bridge'
import {widgetNode,type WidgetSpec} from './widget-nodes'
import {formatWorkerToolRow} from './tool-display'
import {MAX_BLOB_BYTES,ReadGallery,extractReadMediaPaths,loadReadImagePreview,tspBlob,type LoadedReadImage,type StagedBlob} from './read-image-preview'
import {WorkerReadPreviews} from './worker-read-previews'
import {ternExe} from './cli'
import {CLIPBOARD_OSC,ComposerImageBridge} from './composer-image-bridge'
import {ComposerMediaDrop} from './composer-media-drop'
import type {ImageRelay} from './image-relay'
import {WorkerComposer,workerKeyText,type ComposerEvents} from './worker-composer'
import {WorkerQuestion} from './worker-questions'
import {startFastWinStdin} from './win-stdin'
import {acpToolIdentity,deliveryLabel,incompleteArgument,isRemoteTool,ToolDisplay,toolDetailQuery,type CoordinatorCall,type ToolDetailQuery} from './tool-display'
export type {ToolDetailQuery} from './tool-display'
import {parsePeerMessageWake,type ParsedPeerMessage} from './peer-messaging'
import {peerCard as siblingCard} from './sibling-card'
import {createModelDecorationState,decorateModelPickerOps,formatModelLabel,modelProviderIcon,resetModelDecorationState} from './model-icons'
import {decorateWelcomeLockups} from './welcome-logo'
import {composerKeywords} from './composer-keywords'
import {composerEffectsCss} from './composer-effects'
export {normalizeToolHead} from './tool-display'

const ST='\x1b\\'
const INPUT_OSC='\x1b]877;tsp;',INPUT_APC='\x1b_tsp;'
const DA1='\x1b[c'
const chunkParameter=/^([a-z0-9_-]+)=([\x21-\x3a\x3c-\x7e]+);/i
const PASTE_START='\x1b[200~',PASTE_END='\x1b[201~'
const MEDIA_PASTE_PROBE=16384
const MAX_CLIPBOARD_PACKET=256*1024
const activeToolStatus=(status:unknown)=>status==='running'||status==='pending'||status==='in_progress'
type Props=Record<string,any>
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
const quietLimit=48
const remoteDecisions:Record<string,true>={deny:true,once:true,session:true,project:true}
const avatarStatus={queued:'pending',running:'pending',done:'success',failed:'error',stopped:'warning'} satisfies Record<WorkerStatus,string>
const avatarCss=`[data-role="orch.agent.wrap"] { align-items: flex-start; gap: 8px; }
[data-role="orch.agent.wrap"] > .sf-avatar { margin-top: 4px; flex-shrink: 0; }
[data-role="orch.agent.wrap"] > .sf-agent { flex: 1; min-width: 0; }
[data-role="orch.agent.wrap"] .sf-agent-g { display: none; }
[data-role="orch.agent.wrap"] > .sf-agent, [data-role="orch.agent.wrap"] > .sf-agent.open, [data-role="orch.agent.wrap"] .sf-agent > :is(.sf-agent-row, .sf-agent-kids) { background: transparent; border: none; box-shadow: none; }
[data-role="orch.agent.wrap"] > .sf-agent.open { margin: 0; padding: 0; }
[data-role="orch.agent.wrap"] .sf-agent.open > .sf-agent-row { margin: 0; padding-left: 0; }
[data-role="orch.agent.wrap"] .sf-agent > .sf-agent-kids { margin-left: 0; padding-left: 24px; }
.sf-col[data-role="orch.peer"] { gap: 6px; padding: 9px 13px; margin: 4px 0; border-radius: 10px; background: var(--accent-tint); box-shadow: inset 3px 0 0 var(--accent), inset 0 0 0 1px var(--accent-border); }
.sf-row[data-role="orch.peer.head"] { align-items: center; gap: 8px; min-width: 0; }
[data-role="orch.peer.head"] > .sf-avatar { flex-shrink: 0; }
[data-role="orch.peer.name"] { font: 600 13px/18px var(--sans); color: var(--t1); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
[data-role="orch.peer.verb"] { font: 12.5px/18px var(--sans); color: var(--sf-c-accent); white-space: nowrap; }
.sf-row[data-role="orch.peer.meta"] { margin-left: auto; align-items: center; gap: 5px; color: var(--t3); flex-shrink: 0; }
[data-role="orch.peer.meta.text"] { font: 11.5px/16px var(--sans); color: var(--t3); white-space: nowrap; }
.sf-icon[data-role="orch.peer.model.icon"] { width: 14px; height: 14px; color: var(--t2); flex-shrink: 0; }
.sf-icon[data-role="orch.peer.model.icon"] .ico { width: 13px; height: 13px; }
[data-role="orch.peer.preview"] { font: 13px/19px var(--sans); color: var(--t2); }
.sf-col[data-role="orch.peer.out"] { gap: 6px; padding: 9px 13px; margin: 4px 0; border-radius: 10px; background: var(--bg-2); box-shadow: inset 3px 0 0 var(--t3), inset 0 0 0 1px var(--l2); }
.sf-col:is([data-role="orch.peer"], [data-role="orch.peer.out"]):has(> .sf-section:not(.collapsed)) > [data-role="orch.peer.preview"] { display: none; }
.sf-col:is([data-role="orch.row"], [data-role="orch.row.open"]), .sf-col[data-role="omp.fleet.receipt"]:has(> [data-role="orch.line"]) { flex-direction: column; align-items: stretch; gap: 4px; padding: 3px 0; min-width: 0; background: transparent; border: none; box-shadow: none; }
.sf-col[data-role="omp.fleet.receipt"]:has(> [data-role="orch.line"])::after { content: none; }
.sf-col > .sf-row[data-role="orch.line"], .sf-col > .sf-row[data-role="orch.line"].sf-act { align-self: stretch; width: 100%; }
.sf-col[data-role="omp.fleet.receipt"]:not(.sf-work-open) > [data-role="orch.receipt.detail"] { display: none; }
.sf-col[data-role="omp.fleet.receipt"]:not(.sf-work-open):has(> [data-role="orch.receipt.detail"]) [data-role="orch.right"] > :not([data-role="orch.chev"]) { display: none; }
.sf-col[data-role="omp.fleet.receipt"]:is(.sf-work-open, :has(> [data-role="orch.receipt.detail.open"])) [data-role="omp.fleet.receipt.line"], .sf-col[data-role="omp.fleet.receipt"].sf-work-open [data-role="orch.chev"] { display: none; }
.sf-col[data-role="omp.fleet.receipt"].sf-work-open > [data-role="orch.line"] { pointer-events: none; }
.sf-col[data-role="omp.fleet.receipt"].sf-work-open [data-role="orch.right"] { pointer-events: auto; }
.sf-row[data-role="orch.line"], .sf-row[data-role="orch.right"] { align-items: center; gap: 6px; min-width: 0; }
.sf-row[data-role="orch.right"] { margin-left: auto; flex-shrink: 0; }
.sf-row[data-role="orch.line"] > .sf-avatar { flex-shrink: 0; }
[data-role="orch.line"] > .sf-text { font: 600 12.5px/18px var(--sans); color: var(--t2); white-space: nowrap; flex: none; }
[data-role="orch.line"] > [data-role="orch.verb"] { color: var(--sf-c-accent); }
[data-role="orch.line"] > [data-role="orch.verb.stop"] { color: var(--bad-ink); }
[data-role="orch.line"] > [data-role="orch.verb.interrupt"] { color: var(--warn-ink); }
[data-role="orch.line"] > [data-role="orch.verb.handoff"] { color: var(--data-7); }
[data-role="orch.line"] > :is([data-role="orch.target"], [data-role="omp.fleet.receipt.name"]) { color: var(--t1); flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
[data-role="orch.line"] > :is([data-role="orch.preview"], [data-role="omp.fleet.receipt.line"]) { font-weight: 400; color: var(--t2); overflow: hidden; text-overflow: ellipsis; flex: 1 1 0; min-width: 0; }
[data-role="orch.line"] > :is([data-role="orch.mono"], [data-role="omp.fleet.receipt.meta"]) { font: 11.5px/18px var(--mono); color: var(--t4); }
.sf-text[data-role="orch.chev"] { font: 12px/18px var(--sans); color: var(--t4); }
.sf-text[data-role="orch.body"], [data-role="orch.pin"] .sf-text { font: 12.5px/18px var(--sans); color: var(--t2); white-space: pre-wrap; overflow-wrap: anywhere; min-width: 0; }
[data-role="orch.body"], .sf-row[data-role="orch.chips"], .sf-col[data-role="orch.pins"] { padding-left: 24px; }
.sf-row[data-role="orch.chips"] { gap: 6px; flex-wrap: wrap; align-items: center; }
.sf-row[data-role="orch.pin"] { gap: 6px; align-items: baseline; }
.sf-icon[data-role="orch.ico"], .sf-icon[data-role="orch.ico"] .ico { width: 14px; height: 14px; color: var(--t3); flex: none; }
.sf-col[data-role="omp.fleet.receipt"][data-status="asked"] [data-role="omp.fleet.receipt.verb"] { color: var(--warn-ink); }
.sf-col[data-role="omp.fleet.receipt"][data-status="done"] [data-role="omp.fleet.receipt.verb"] { color: var(--ok-ink); }
.sf-col[data-role="omp.fleet.receipt"][data-status="failed"] [data-role="omp.fleet.receipt.verb"] { color: var(--bad-ink); }
.sf-col[data-role="omp.fleet.receipt"][data-status="stopped"] [data-role="omp.fleet.receipt.verb"] { color: var(--t3); }
[data-role="orch.avatar"].logo .av-face { background: transparent; border: none; box-shadow: none; padding: 0; }
[data-role="orch.avatar"].logo .av-face svg, [data-role="orch.avatar"].logo .av-face .ico { width: 100%; height: 100%; }
[data-role="omp.composer.model"] > .sf-icon[data-role="orch.composer.model.icon"] { color: var(--t1); flex-shrink: 0; }
[data-role="omp.composer.model"] > .sf-icon[data-role="orch.composer.model.icon"]:first-child { color: var(--t1); }
[data-role="omp.composer.model"]:has(> .sf-icon[data-role="orch.composer.model.icon"]:not([hidden]):not(.sf-hidden)) > .sf-icon:not([data-role="orch.composer.model.icon"]):not(:last-child) { display: none; }
[data-role="omp.composer.model"] > :is(.sf-effort, .sf-deco.sf-effort):not(.sf-cut) + .sf-icon[data-role="orch.composer.model.icon"]:not([hidden]):not(.sf-hidden) { display: inline-grid !important; }`
const acpWelcomeCss=`[data-role="omp.welcome"] [data-role="omp.welcome.logo"] { color: var(--t1); }
[data-role="omp.welcome"] [data-role="omp.welcome.logo"]::after { display: none !important; opacity: 0 !important; }
[data-role="omp.welcome"] [data-role="omp.welcome.logo"] .sf-img-svg { opacity: 1 !important; }`
const handoffCss=`[data-role="orch.handoff.from"], [data-role="orch.handoff.to"] { color: var(--t1); }
.sf-icon[data-role="orch.handoff.arrow"] { width: 14px; height: 14px; color: var(--t3); flex: none; margin: 0 2px; }
.sf-icon[data-role="orch.handoff.arrow"] .ico { width: 14px; height: 14px; }
.sf-row[data-role="orch.line"]:has(> [data-role="orch.handoff.from"]) { flex-wrap: wrap; column-gap: 8px; row-gap: 2px; }
.sf-row[data-role="orch.line"]:has(> [data-role="orch.handoff.from"]) > [data-role="orch.preview"] { flex-basis: 64px; }
[data-role="orch.row.open"] > :is([data-role="orch.handoff.next"], [data-role="orch.handoff.brief"]) { margin: 0; padding-left: 24px; font: 13px/19px var(--sans); color: var(--t2); }
[data-role="orch.row.open"] > [data-role="orch.handoff.brief"] { margin-top: -2px; }
.sf-row[data-role="orch.chips"] > .sf-section[data-role="orch.handoff.context"] { flex: 0 0 auto; padding: 1px 8px; border-radius: 999px; background: var(--bg-2); box-shadow: inset 0 0 0 1px var(--l2); font: 12px/18px var(--sans); color: var(--t2); }
.sf-row[data-role="orch.chips"] > .sf-section[data-role="orch.handoff.context"]:not(.collapsed) { flex-basis: 100%; padding: 0; background: transparent; box-shadow: none; }
.sf-col[data-chat-part="prompt"]:is([data-role="orch.row"], [data-role="orch.row.open"]) > .sf-row[data-role="orch.line"]:has(> [data-role="orch.handoff.from"]) { pointer-events: auto; }
.sf-col[data-chat-part="prompt"]:is([data-role="orch.row"], [data-role="orch.row.open"]) > .sf-row[data-role="orch.chips"]:has(> .sf-section[data-role="orch.handoff.context"]) { pointer-events: auto; }
.sf-col[data-chat-part="prompt"]:is([data-role="orch.row"], [data-role="orch.row.open"]) > .sf-row[data-role="orch.chips"] > .sf-section[data-role="orch.handoff.context"] { pointer-events: auto; }`
function providerAvatar(id:string,agent:string,name:string,status?:WorkerStatus,size:'xs'|'sm'|'md'='xs'):ViewNode{
 return{id,k:'avatar',p:{role:'orch.avatar',icon:providerProfile(agent).icon,text:name,seed:agent,size,status:status?avatarStatus[status]:undefined,title:name}}
}
function badge(id:string,text:string,tone?:string):ViewNode{
 return {id,k:'badge',p:{text,tone}}
}
function safeKey(key:string){
 return key.replaceAll('%','%25').replaceAll('.','%2E')
}
function originalKey(key:string){
 return key.replaceAll('%2E','.').replaceAll('%25','%')
}
function disclosure(id:string,open:boolean){
 return txt(id+'.chev','orch.chev',open?'▾':'▸')
}
const visualReceiptPrefix='\n[tern-orch-visual] '
type VisualReceiptMeta={widgets:{id:string;title:string;summary?:string}[];annotations:number;widgets_total?:number;next_offset?:number;has_more?:boolean}
function parseVisualReceipt(text:string):{body:string;visual?:VisualReceiptMeta}{
 const at=text.lastIndexOf(visualReceiptPrefix)
 if(at<0)return{body:text}
 let raw:unknown
 try{raw=JSON.parse(text.slice(at+visualReceiptPrefix.length))}catch{return{body:text}}
 if(!raw||typeof raw!=='object'||Array.isArray(raw))return{body:text}
 const value=raw as Record<string,unknown>
 const rawWidgets=value.widgets
 if(!Array.isArray(rawWidgets))return{body:text}
 const widgets:VisualReceiptMeta['widgets']=[]
 for(const widget of rawWidgets){
  if(!widget||typeof widget!=='object'||Array.isArray(widget))continue
  const fields=widget as Record<string,unknown>
  if(typeof fields.id!=='string'||typeof fields.title!=='string')continue
  widgets.push({id:fields.id,title:fields.title,...(typeof fields.summary==='string'&&fields.summary?{summary:fields.summary}:{})})
 }
 const annotations=typeof value.annotations==='number'&&Number.isInteger(value.annotations)&&value.annotations>0?value.annotations:0
 const widgetsTotal=typeof value.widgets_total==='number'&&Number.isInteger(value.widgets_total)&&value.widgets_total>=0?value.widgets_total:undefined
 const nextOffset=typeof value.next_offset==='number'&&Number.isInteger(value.next_offset)&&value.next_offset>=0?value.next_offset:undefined
 const hasMore=value.has_more===true
 return{body:text.slice(0,at),...(widgets.length||annotations||hasMore?{visual:{
  widgets,annotations,
  ...(widgetsTotal!==undefined?{widgets_total:widgetsTotal}:{}),
  ...(nextOffset!==undefined?{next_offset:nextOffset}:{}),
  ...(hasMore?{has_more:true}:{}),
 }}:{})}
}
function receiptNode(id:string,match:RegExpMatchArray,worker:TrayWorkerSnapshot|undefined,hidden:boolean,open:boolean,readOnly:boolean):ViewNode{
 const [,workerId,outcome,rawBody]=match
 const {body,visual}=parseVisualReceipt(rawBody)
 const status=outcome==='asks'?'asked':outcome==='failed'||outcome==='stopped'?outcome:'done'
 const verb=status==='done'?'finished':status
 const tone={asked:'warning',done:'success',failed:'error',stopped:'muted'}[status]
 const meta=worker?[formatModelLabel(worker.model,worker.effort)||worker.model,`${(worker.elapsedMs/1000).toFixed(1)}s`,`${worker.toolCount} ${worker.toolCount===1?'tool':'tools'}`].filter(Boolean).join(' · '):''
 const details=body.replace(/\s(?:Only call read_worker\("w_[a-f0-9]+"\)[^\r\n]*|Use read_worker\("w_[a-f0-9]+"\)[^\r\n]*|Use reply_to_worker\("q_[\w-]+",\s*answer\)\.?)\s*$/,'')
 const parsed=details.replace(/^(?: dispatch \S+ without report_done\.|[.:]) ?/,'')
 const options=status==='asked'?parsed.match(/\s+Options:\s*(.*)$/s):undefined
 const choices=options?.[1].trim().replace(/\.$/,'').split(',').map(value=>value.trim()).filter(Boolean)??[]
 const subject=details.match(/^:\s*(.+?)(?:\.(?:\s|$)|$)/s)?.[1]
 const summary=status==='done'&&worker?.status==='done'?worker.summary?.trim():undefined
 const subjectOnly=subject&&(parsed===subject||parsed===subject+'.')
 const useSummary=summary&&(!parsed||subjectOnly&&oneLine(summary).startsWith(oneLine(subject))||oneLine(parsed).endsWith(oneLine(summary)))
 const full=status==='asked'?parsed.slice(0,options?.index):useSummary?summary:parsed
 const line=status==='asked'?full:subject||full
 const actions=worker?workerActions(id,worker,readOnly):[btn(id+'.open','Open','tray.open='+workerId)]
 const visualLines=visual?[
  ...visual.widgets.map(widget=>widget.title+(widget.summary?' — '+widget.summary:'')),
  ...(visual.annotations?[countLabel(visual.annotations,'parent annotation')]:[]),
  ...(visual.has_more&&visual.next_offset!==undefined?[`${visual.widgets_total!==undefined?Math.max(0,visual.widgets_total-visual.widgets.length):'More'} more widgets — read_worker("${workerId}", view="summary", offset=${visual.next_offset})`]:[]),
 ]:[]
 return col(id,'omp.fleet.receipt',[
  row(id+'.head','orch.line',[
   providerAvatar(id+'.av',worker?.agent??'',worker?.name??workerId,status==='asked'?undefined:status),
   txt(id+'.name','omp.fleet.receipt.name',worker?.name??workerId),
   txt(id+'.verb','omp.fleet.receipt.verb',verb,{tone}),
   ...(meta?[txt(id+'.meta','omp.fleet.receipt.meta',meta)]:[]),
   txt(id+'.line','omp.fleet.receipt.line',oneLine(line)),
   row(id+'.acts','orch.right',[...actions,disclosure(id,open)]),
  ],{actions:{click:'orch.receipt.toggle='+id}}),
  col(id+'.detail',open?'orch.receipt.detail.open':'orch.receipt.detail',[
   txt(id+'.body','orch.body',full),
   ...(visualLines.length?[txt(id+'.visuals','orch.body',visualLines.join('\n'))]:[]),
   ...(choices.length?[row(id+'.options','orch.chips',choices.map((option,i)=>badge(id+'.option.'+i,option)),{wrap:true})]:[]),
  ]),
 ],{ref:workerId,status,hidden})
}
function peerPreviewText(body:string){
 const plain=oneLine(body
  .replace(/```[^\n]*\n?/g,' ')
  .replace(/!\[([^\]]*)\]\([^)]*\)/g,'$1')
  .replace(/\[([^\]]+)\]\([^)]*\)/g,'$1')
  .replace(/(^|\n)\s{0,3}(?:#{1,6}\s+|>\s*)/g,'$1')
  .replace(/[`*_~]+/g,''))
 const chars=Array.from(plain)
 return chars.length>140?chars.slice(0,139).join('')+'…':plain
}
function peerMessageCardNode(id:string,msg:ParsedPeerMessage,hidden:boolean):ViewNode{
 return peerCard(id,msg.senderName,msg.provider,msg.model,msg.hop>1?'replied':'messaged',msg.body,hidden,false,msg.cwd)
}
function peerCard(id:string,name:string,provider:string,model:string|undefined,verb:string,message:string,hidden:boolean,outgoing:boolean,cwd?:string,queued=false){
 const meta=[formatModelLabel(model)||model,queued?'queued':''].filter(Boolean).join(' · ')
 const modelIcon=model?modelProviderIcon(model):undefined
 const metaNode=row(id+'.meta','orch.peer.meta',[
  ...(modelIcon?[{id:id+'.meta.icon',k:'icon',p:{role:'orch.peer.model.icon',name:modelIcon}}]:[]),
  txt(id+'.meta.text','orch.peer.meta.text',meta),
 ],{gap:'xs'})
 const labels=[txt(id+'.name','orch.peer.name',name),txt(id+'.verb','orch.peer.verb',verb)]
 const head=row(id+'.head','orch.peer.head',[
  providerAvatar(id+'.av',provider,name,outgoing?undefined:'done'),
  ...(outgoing?labels.reverse():labels),
  ...(meta?[metaNode]:[]),
 ],{gap:'sm'})
 const body=md(id+'.body',message,cwd)
 const role=outgoing?'orch.peer.out':'orch.peer'
 if(message.length<=420&&message.split(/\r?\n/).length<=8)return col(id,role,[head,body],{gap:'sm',hidden})
 return col(id,role,[
  head,txt(id+'.preview','orch.peer.preview',peerPreviewText(message)),
  {id:id+'.more',k:'section',p:{head:'Full message',collapsible:true,collapsed:true},c:[body]},
 ],{gap:'sm',hidden})
}
function stringField(value:unknown){
 return typeof value==='string'?value.trim():''
}
function countLabel(n:number,label:string){
 return n+' '+label+(n===1?'':'s')
}
function charLabel(length:number){
 return length>=1000?(length/1000).toFixed(1)+'k chars':countLabel(length,'char')
}
function rawField(value:unknown){
 return typeof value==='string'?value:''
}
function arrayArg(value:unknown){
 return Array.isArray(value)?value.filter((item):item is string=>typeof item==='string'):undefined
}
function commandText(argv:unknown){
 const parts=arrayArg(argv)
 return parts?parts.map(part=>/[\s"'`]/.test(part)?JSON.stringify(part):part).join(' '):rawField(argv).trim()
}
function byteLabel(bytes:number){
 return bytes>=1024*1024?(bytes/(1024*1024)).toFixed(1)+' MB':bytes>=1024?(bytes/1024).toFixed(1)+' KB':bytes+' B'
}
function boundedPreview(text:string,limit=140){
 const line=oneLine(text)
 const characters=Array.from(line)
 return characters.length>limit?characters.slice(0,limit-1).join('')+'…':line
}
function remoteState(value:unknown,settled?:boolean,result?:Props){
 const state=stringField(value)
 if(state)return state
 const exit=result?.exitCode
 if(result?.error||result?.ok===false||typeof exit==='number'&&Number.isFinite(exit)&&exit!==0)return 'failed'
 return settled?'done':'running'
}
function remoteStateTone(state:string){
 if(state==='done')return 'success'
 if(state==='failed'||state==='timed_out')return 'error'
 if(state==='cancelled'||state==='canceled')return 'muted'
 if(state==='running'||state==='connecting'||state==='dispatching')return 'accent'
 return 'warning'
}
function remoteStateLabel(state:string){
 if(state==='awaiting_approval')return 'awaiting approval'
 return state==='timed_out'?'timeout':state==='canceled'?'cancelled':state
}
function hostText(host:Props){
 const id=host.id!=null?String(host.id):''
 return stringField(host.name)||(id?'host '+id:'host')
}
 function hostStateTone(host:Props){
  const state=stringField(host.state).toLowerCase()
  if(host.error||(stringField(host.kind)!=='local'&&host.compatible===false)||['error','failed','offline','disconnected','unavailable'].includes(state))return 'error'
  if(['connected','ready','online','attached','ok','done'].includes(state))return 'success'
  if(['connecting','pending','asking','unknown'].includes(state))return 'warning'
  return 'accent'
 }
 function hostInfoText(host:Props){
  const info=host.info&&typeof host.info==='object'&&!Array.isArray(host.info)?host.info as Record<string,unknown>:undefined
  if(!info)return ''
  return Object.entries(info)
   .filter(([key])=>!/^(?:env|environment|receiver_id)$/i.test(key))
   .map(([key,value])=>key+': '+(typeof value==='string'?value:JSON.stringify(value))).join(' · ')
 }
function jobOutput(job:Props){
 const stdout=rawField(job.stdout),stderr=rawField(job.stderr),error=stringField(job.error)
 const parts:string[]=[]
 if(stdout.trim())parts.push(stdout.trimEnd())
 if(stderr.trim())parts.push((stdout.trim()?'stderr:\n':'')+stderr.trimEnd())
 if(error&&!stderr.includes(error))parts.push('error: '+error)
 return parts.join('\n')
}
type RowWorker={id:string;name:string;agent:string}
type RowState={call:CoordinatorCall;worker?:RowWorker;widget?:WidgetSpec;hidden:boolean;open:boolean;native?:boolean}
function coordinatorNode(key:string,{call,worker,widget,hidden,open:expanded,native}:RowState):ViewNode|undefined{
 if(call.failed)return
 const {tool,args,result,settled}=call
 const r=result??{}
 const remote=isRemoteTool(tool)
 if(!remote&&(r.ok===false||r.error&&!(tool==='read_worker'&&r.status)))return
 if(tool==='message_session'){
  const message=stringField(args.message)
  if(!message)return
  const queued=r.queued===true||r.pending===true||['queued','pending'].includes(r.delivery??r.status)||/^Message (?:queued|pending)\b/i.test(stringField(r.next))
  const to=r.to&&typeof r.to==='object'?r.to as Record<string,unknown>:undefined
  return peerCard('orch.peer.out.'+key,stringField(typeof r.to==='string'?r.to:to?.name)||stringField(args.to)||'peer',stringField(to?.provider)||'omp',
   stringField(to?.model),args.reply_to?'Replied to':'Sent to',message,hidden,true,undefined,queued)
 }
 const id='orch.row.'+key
 const leading:ViewNode[]=[],details:ViewNode[]=[],right:ViewNode[]=[]
 let avatarNode:ViewNode|undefined
 const icon=(name:string)=>leading.push({id:id+'.icon',k:'icon',p:{role:'orch.ico',name}})
 const avatar=(agent:string,name:string)=>{avatarNode=providerAvatar(id+'.av',agent,name)}
 const label=(text:string,tone?:string)=>right.push(badge(id+'.badge',text,tone))
 const body=(text:string)=>{if(text)details.push(txt(id+'.body','orch.body',text))}
 let verb='',target='',meta='',preview=''
 const read=(excerpt:string)=>{
  preview=excerpt
  body(excerpt)
  if(Number.isSafeInteger(r.total_chars))label(charLabel(r.total_chars))
  else if(stringField(r.status))label(r.status)
  else if(excerpt)label(charLabel(excerpt.length))
 }
 switch(tool){
  case 'send_to_worker':case 'reply_to_worker':case 'read_worker':case 'stop_worker':{
   const results:Props[]|undefined=tool==='send_to_worker'&&Array.isArray(r.results)?r.results:undefined
   const targets=tool==='send_to_worker'&&Array.isArray(args.worker_ids)?args.worker_ids:undefined
   const count=results?.length??targets?.length
   target=count?countLabel(count,'worker'):worker?.name||stringField(r.name)||stringField(args.worker_id)||stringField(r.worker_id)||stringField(args.question_id)
   if(!target)return
   if(!count)avatar(worker?.agent||stringField(r.agent),target)
   if(tool==='read_worker'){
    icon('file')
    const view=stringField(args.view)||stringField(r.view)||'summary'
    verb='Read'
    const offset=Number(args.offset??r.offset)
    meta=view+(Number.isSafeInteger(offset)&&offset>0?' · offset '+offset:'')
    const tools=Array.isArray(r.tools)?r.tools.map(item=>typeof item==='string'?item:JSON.stringify(item)).join('\n'):''
    read(stringField(r.summary)||stringField(r.text)||stringField(r.output_excerpt)||stringField(r.excerpt)||tools||stringField(r.error))
    const ref=worker?.id||stringField(args.worker_id)||stringField(r.worker_id)
    if(ref&&details.length&&expanded)right.push(btn(id+'.open','Open','tray.open='+ref))
   }else if(tool==='stop_worker'){
    const close=args.close===true||args.close==='true'
    icon(close?'x':'stop')
    verb=close?'Close':'Stop'
    const detail=stringField(r.message)
    if(detail&&!/^(?:stopped|closed)\.?$/i.test(detail))body(detail)
    preview=details.length?detail:close?'Worker process':'Active turn'
    if(settled||r.ok||['stopped','closed'].includes(r.status))label(close?'Closed':'Stopped')
   }else{
    preview=stringField(tool==='send_to_worker'?args.task:args.answer)
    if(!incompleteArgument(preview)||/[\r\n]/.test(preview))body(preview)
    if(tool==='send_to_worker'){
     icon(args.mode==='steer'?'forward':args.mode==='interrupt'?'pause':'send')
     verb=args.mode==='steer'?'Steer':args.mode==='interrupt'?'Interrupt':'Send'
     if(count){
      let failed=0
      for(let i=0;i<count;i++){
       const result=results?.[i],error=stringField(result?.error)
       if(error)failed++
       if(!expanded&&details.length)continue
       const ref=stringField(result?.worker_id??targets?.[i])
       const outcome=error||deliveryLabel(result)||stringField(result?.delivery)
       details.push(txt(id+'.worker.'+i,'orch.body',outcome?ref+' · '+outcome:ref,error?{tone:'error'}:{}))
      }
      if(failed)label(failed+' failed','error')
     }else{
      const delivery=/^w_[\w-]+$/.test(stringField(r.worker_id))?deliveryLabel(r):undefined
      if(delivery)label(delivery.startsWith('Queued')?'Queued':delivery,delivery==='Steered'?'success':delivery==='Interrupted'?'warning':undefined)
     }
    }else{
     icon('message')
     verb='Reply'
     if(settled||r.ok)label('Replied')
    }
   }
   break
  }
  case 'handoff_session':{
   const agent=stringField(args.agent)||stringField(r.target_agent)||stringField(r.agent)
   target=formatModelLabel(r.model||args.model,r.effort||args.effort)||agent
   if(!target)return
   avatar(agent,target)
   icon('swap')
   verb='Hand off'
   const brief=stringField(args.brief),next=stringField(args.next_step)
   const placement=(r.placement??args.placement)==='split'?'Split':'New tab'
   preview=[placement,next||brief].filter(Boolean).join(' · ')
   if(brief&&next||!incompleteArgument(next||brief)||/[\r\n]/.test(next||brief)){
    body([brief&&'Brief\n'+brief,next&&'Next step\n'+next].filter(Boolean).join('\n\n'))
    if(expanded)meta=placement.toLowerCase()
   }
   const turns=r.turns_included??r.turns??r.total_turns
   const workers=Array.isArray(r.workers_transferred)?r.workers_transferred.length:r.workers_transferred??r.workers
   if(Number.isSafeInteger(turns))label([countLabel(turns,'turn'),Number.isSafeInteger(workers)&&countLabel(workers,'worker')].filter(Boolean).join(' · '))
   break
  }
  case 'list_agents':{
   icon('list')
   verb='List agents'
   target=stringField(args.agent)
   const agents=Array.isArray(r.available_agents)?r.available_agents:undefined
   const peers=Array.isArray(r.sessions)?r.sessions:[]
   const workers=Array.isArray(r.workers)?r.workers:[]
   if(!agents&&!Array.isArray(r.sessions)&&!workers.length){
    if(native)return
    break
   }
   const ready=(agents??[]).filter(agent=>typeof agent==='string'?!!agent.trim():!!agent&&typeof agent==='object'&&agent.ready!==false&&!!stringField(agent.name||agent.id))
   meta=[ready.length+' ready',countLabel(peers.length,'peer session'),workers.length?countLabel(workers.length,'worker'):undefined].filter(Boolean).join(' · ')
   const chips=[
    ...ready.map((agent,i)=>badge(id+'.agent.'+i,stringField(agent.name||agent.id||agent),'success')),
    ...peers.map((peer,i)=>badge(id+'.peer.'+i,'Peer: '+stringField(peer?.name||peer?.id||peer),'accent')),
    ...workers.map((worker,i)=>badge(id+'.worker.'+i,'Worker: '+stringField(worker?.name||worker?.id||worker?.agent||worker),
     worker?.status==='failed'?'error':worker?.status==='running'?'accent':undefined)),
   ]
   if(native&&!chips.length)return
   if(chips.length)details.push(row(id+'.chips','orch.chips',chips,{wrap:true}))
   break
  }
  case 'read_handoff':
   icon('file')
   verb='Read handoff'
   target=stringField(args.handoff_id)||stringField(r.handoff_id)
   if(native&&!target)return
   meta='offset '+(args.offset??r.offset??0)
   read(stringField(r.text)||stringField(r.excerpt))
   if(native&&!details.length)return
   break
  case 'render_widget':{
   icon('sparkle')
   verb='Render '+(widget?.kind||stringField(r.kind)||stringField(args.kind)||'widget')
   target=widget?.title||stringField(r.title)||stringField(args.title)
   preview=widget?.summary||stringField(args.summary)||stringField(r.summary)
   const side=(r.placement??args.placement)==='side'&&!widget
   if(side)label('side')
   const url=side?stringField(r.url):''
   if(url||/[\r\n]/.test(preview)||!incompleteArgument(preview)&&(side||preview.length>80))body([preview,url].filter(Boolean).join('\n'))
   if(native&&!target&&!preview&&!widget)return
   break
  }
  case 'annotate_chat':{
   icon('edit')
   if(args.action==='clear'||r.cleared){
    verb='Clear annotations'
    target=stringField(args.id)
    break
   }
   verb='Annotate chat'
   const pins:Record<string,any>[]=Array.isArray(args.pins)?args.pins.filter(pin=>pin&&typeof pin==='object'):args.quote?[args]:[]
   const count=pins.length||r.count||Number(/^\[(\d+) items\]$/.exec(stringField(args.pins))?.[1])
   if(count)target=countLabel(count,'review pin')
   for(const tone of ['error','warning','info','success']){
    const n=pins.filter(pin=>pin.tone===tone).length
    if(n){label(countLabel(n,tone),tone);break}
   }
   if(pins.length)details.push(col(id+'.pins','orch.pins',pins.map((pin,i)=>{
    const key=id+'.pin.'+i
    return row(key,'orch.pin',[
     badge(key+'.badge',stringField(pin.badge)||'Review',stringField(pin.tone)||'accent'),
     txt(key+'.note','orch.note','“'+stringField(pin.quote)+'” '+stringField(pin.note)),
    ])
   })))
   if(native&&!target&&!details.length)return
   break
  }
  case 'list_hosts':{
   icon('list')
   verb='Hosts'
   const hosts=Array.isArray(r.hosts)?r.hosts.filter((host):host is Props=>!!host&&typeof host==='object'):undefined
   const toolchains=arrayArg(args.toolchains)
   if(!hosts){
    const error=stringField(r.error)
    if(error){label('failed','error');preview=boundedPreview(error);body(error)}
    else if(toolchains?.length)meta='toolchains: '+toolchains.join(', ')
    if(native&&!error)return
    break
   }
   meta=[countLabel(hosts.length,'host'),toolchains?.length?'toolchains: '+toolchains.join(', '):undefined].filter(Boolean).join(' · ')
   if(!hosts.length){preview='No hosts';break}
   const lines=hosts.map(host=>[
    hostText(host),stringField(host.state)||'unknown',stringField(host.kind),
    Number.isFinite(host.rtt_ms)?host.rtt_ms+' ms':undefined,
    host.enabled===true?'enabled':host.enabled===false?'disabled':undefined,
    stringField(host.kind)!=='local'&&host.compatible===false?'incompatible':undefined,
    stringField(host.workspace)?'workspace: '+stringField(host.workspace):undefined,
    stringField(host.error),
    hostInfoText(host),
   ].filter(Boolean).join(' · '))
   const issue=hosts.find(host=>hostStateTone(host)==='error')
   preview=issue?boundedPreview([hostText(issue),stringField(issue.error)||stringField(issue.state)].filter(Boolean).join(' · ')):boundedPreview(hosts.map(hostText).join(', '))
   body(lines.join('\n'))
   details.push(row(id+'.hosts','orch.chips',hosts.map((host,i)=>badge(id+'.host.'+i,
    hostText(host)+' · '+(stringField(host.state)||'unknown'),hostStateTone(host))),{wrap:true}))
   break
  }
  case 'remote_exec':{
   icon('terminal')
   verb='Run'
   const host=stringField(r.host)||stringField(args.host)||'remote'
   target=host
   const state=remoteState(r.state??args.state,settled,r)
   label(remoteStateLabel(state),remoteStateTone(state))
   const jobId=stringField(r.job_id)||stringField(args.job_id)
   const exit=Number.isFinite(r.exitCode)?r.exitCode:undefined
   meta=exit!==undefined?'exit '+exit:''
   const cwd=stringField(r.cwd)||stringField(args.cwd)
   const command=commandText(r.argv??args.argv)
   const output=jobOutput(r)
   const fallback=stringField(r.error)||(exit!==undefined?'exit '+exit:remoteStateLabel(state))
   preview=output?boundedPreview(output):boundedPreview(command||fallback)
   if(output||settled)body([
    jobId?'job: '+jobId:undefined,cwd?'cwd: '+cwd:undefined,
    command?'$ '+command:undefined,output||fallback,
   ].filter(Boolean).join('\n'))
   break
  }
  case 'remote_job':{
   const action=stringField(args.action)||(Array.isArray(r.jobs)?'list':r.text!==undefined||r.next_offset!==undefined||r.has_more!==undefined?'output':'status')
   icon(action==='output'?'file':'terminal')
   if(action==='list'){
    verb='Jobs'
    const jobs=Array.isArray(r.jobs)?r.jobs.filter((job):job is Props=>!!job&&typeof job==='object'):undefined
    if(!jobs){
     const error=stringField(r.error)
     if(error){label('failed','error');preview=boundedPreview(error);body(error)}
     if(native&&!error)return
     break
    }
    const running=jobs.filter(job=>remoteState(job.state,true,job)==='running').length
    meta=[countLabel(jobs.length,'job'),running?running+' running':undefined].filter(Boolean).join(' · ')
    if(!jobs.length){preview='No jobs';break}
    preview=boundedPreview(jobs.map(job=>[stringField(job.host)||'host',remoteStateLabel(remoteState(job.state,true,job))].join(' · ')).join(', '))
    body(jobs.map(job=>{
     const state=remoteState(job.state,true,job)
     return [stringField(job.job_id),stringField(job.host),remoteStateLabel(state),
      Number.isFinite(job.exitCode)?'exit '+job.exitCode:undefined,commandText(job.argv)].filter(Boolean).join(' · ')
    }).join('\n'))
    details.push(row(id+'.jobs','orch.chips',jobs.map((job,i)=>{
     const state=remoteState(job.state,true,job)
     return badge(id+'.job.'+i,[stringField(job.host)||'host',remoteStateLabel(state)].join(' · '),remoteStateTone(state))
    }),{wrap:true}))
    break
   }
   if(action==='output'){
    verb='Output'
    const host=stringField(r.host)||stringField(args.host)||'remote'
    target=host
    const stream=stringField(r.stream)||stringField(args.stream)
    const offset=Number.isFinite(r.offset)?r.offset:Number.isFinite(args.offset)?args.offset:undefined
    const nextOffset=Number.isFinite(r.next_offset)?r.next_offset:undefined
    const jobId=stringField(r.job_id)||stringField(args.job_id)
    meta=[stream,offset!==undefined?'offset '+offset:undefined].filter(Boolean).join(' · ')
    const text=rawField(r.text),error=stringField(r.error)
    if(!text&&error){label('failed','error');preview=boundedPreview(error);body([jobId?'job: '+jobId:undefined,error].filter(Boolean).join('\n'));break}
    const dropped=Number.isFinite(r.dropped_bytes)&&r.dropped_bytes>0?r.dropped_bytes:undefined
    const truncated=r.truncated===true||dropped!==undefined
    preview=boundedPreview(text)||'No output'
    if(text||jobId)body([jobId?'job: '+jobId:undefined,text?text.trimEnd():undefined].filter(Boolean).join('\n'))
    if(r.has_more===true||truncated)label([
     r.has_more===true?(nextOffset!==undefined?'more · '+nextOffset:'more'):undefined,
     truncated?(dropped!==undefined?'truncated · '+byteLabel(dropped):'truncated'):undefined,
    ].filter(Boolean).join(' · '),'accent')
    else if(text)label(byteLabel(Buffer.byteLength(text)))
    break
   }
   const jobId=stringField(r.job_id)||stringField(args.job_id)
   if(r.wait_interrupted===true){
    verb='Wait'
    target=jobId
    label('interrupted','warning')
    preview='Remote job not cancelled'
    body(stringField(r.note)||preview)
    break
   }
   verb=action==='cancel'?'Cancel':action==='wait'?'Wait':'Status'
   target=stringField(r.host)||stringField(args.host)||'remote'
   const state=remoteState(r.state??args.state,settled,r)
   label(remoteStateLabel(state),remoteStateTone(state))
   const exit=Number.isFinite(r.exitCode)?r.exitCode:undefined
   meta=exit!==undefined?'exit '+exit:''
   const cwd=stringField(r.cwd)||stringField(args.cwd)
   const command=commandText(r.argv??args.argv)
   const output=jobOutput(r)
   const fallback=stringField(r.error)||(exit!==undefined?'exit '+exit:remoteStateLabel(state))
   preview=output?boundedPreview(output):boundedPreview(command||fallback)
   if(output||settled)body([
    jobId?'job: '+jobId:undefined,cwd?'cwd: '+cwd:undefined,
    command?'$ '+command:undefined,output||fallback,
   ].filter(Boolean).join('\n'))
   break
  }
  case 'remote_transfer':{
   icon('swap')
   verb='Transfer'
   const source=args.source&&typeof args.source==='object'?args.source as Props:undefined
   const destination=args.destination&&typeof args.destination==='object'?args.destination as Props:undefined
   const srcHost=stringField(source?.host),dstHost=stringField(destination?.host)
   target=[srcHost||(source?'local':undefined),dstHost||(destination?'local':undefined)].filter(Boolean).join(' → ')||stringField(r.host)||'remote'
   const strategy=stringField(r.strategy)||stringField(args.strategy)
   const revision=stringField(r.revision)||stringField(args.revision)
   const transferId=stringField(r.transfer_id)
   const bytes=Number.isFinite(r.bytes)?r.bytes:undefined
   const files=Array.isArray(r.files)?r.files.length:Number.isFinite(r.files)?r.files:undefined
   meta=[strategy,bytes!==undefined?byteLabel(bytes):undefined,files!==undefined?countLabel(files,'file'):undefined].filter(Boolean).join(' · ')
   const failed=r.ok===false||!!stringField(r.error)
   const state=failed?'failed':transferId||settled?'done':'running'
   label(remoteStateLabel(state),remoteStateTone(state))
   const srcPath=stringField(source?.path),requestedPath=stringField(destination?.path)
   const folder=stringField(destination?.folder),remotePath=stringField(r.path)
   const dstPath=folder?remotePath||folder+'/'+requestedPath:requestedPath||remotePath
   preview=failed?boundedPreview(stringField(r.error)):''
   const lines=[
    transferId?'transfer: '+transferId:undefined,
    source?['from',srcHost,srcPath].filter(Boolean).join(' '):undefined,
    destination||r.path?['to',dstHost,dstPath].filter(Boolean).join(' '):undefined,
    strategy?'strategy: '+strategy:undefined,revision?'revision: '+revision:undefined,
    bytes!==undefined?'bytes: '+bytes:undefined,
    stringField(r.sha256)?'sha256: '+stringField(r.sha256):undefined,
    files!==undefined?'files: '+files:undefined,
    stringField(r.error)?'error: '+stringField(r.error):undefined,
   ].filter(Boolean)
   if(lines.length)body(lines.join('\n'))
   if(native&&!details.length&&!preview)return
   break
  }
  default:return
 }
 if(native){
  if(tool==='read_worker'&&!details.length)return
  if(!details.length&&!preview&&!(target&&(meta||right.length)))return
 }
 const open=expanded&&details.length>0
 if(details.length)right.push(disclosure(id,open))
 const verbRole=tool==='stop_worker'?'orch.verb.stop'
  :tool==='handoff_session'?'orch.verb.handoff'
  :tool==='send_to_worker'&&args.mode==='interrupt'?'orch.verb.interrupt':'orch.verb'
 const head=row(id+'.head','orch.line',[
  ...leading,txt(id+'.verb',verbRole,verb),
  ...(avatarNode?[avatarNode]:[]),
  ...(target?[txt(id+'.target','orch.target',target)]:[]),
  ...(meta?[txt(id+'.meta','orch.mono','· '+meta)]:[]),
  ...(!open&&preview?[txt(id+'.preview','orch.preview',oneLine(preview))]:[]),
  ...(right.length?[row(id+'.right','orch.right',right)]:[]),
 ],details.length?{actions:{click:'orch.row.toggle='+key}}:{})
 return col(id,open?'orch.row.open':'orch.row',[head,...(open?details:[])],{hidden})
}
function handoffBrief(text:string){
 const history=text.indexOf('\n\nConversation history')
 const scope=history>=0?text.slice(0,history):text
 const marker='\n\nDeparting brief:\n'
 const start=scope.indexOf(marker)
 if(start<0)return
 const rest=scope.slice(start+marker.length)
 const end=rest.search(/\r?\n\r?\n(?:Workspace git state:|Orchestration workers(?: \(|:)|Next step:\r?\n)/)
 return (end<0?rest:rest.slice(0,end)).trim()||undefined
}
function handoffModel(agent:string,model?:string){
 const formatted=typeof model==='string'?formatModelLabel(model)||model.trim():''
 return formatted||providerProfile(agent).name||agent||'agent'
}
function handoffCardNode(id:string,header:ParsedHandoffHeader,fullText:string,hidden:boolean,open:boolean):ViewNode{
 const nextStep=handoffNextStep(fullText)
 const brief=handoffBrief(fullText)
 const source=handoffModel(header.from,header.sourceModel)
 const target=handoffModel(header.to,header.targetModel)
 const meta=[`${header.included}/${header.total} turns`,header.workers?countLabel(header.workers,'worker'):undefined].filter(Boolean).join(' · ')
 const head=row(`${id}.head`,'orch.line',[
  {id:`${id}.icon`,k:'icon',p:{role:'orch.ico',name:'swap'}},
  txt(`${id}.verb`,'orch.verb.handoff','Handoff'),
  providerAvatar(`${id}.from.av`,header.from,source),
  txt(`${id}.from`,'orch.handoff.from',source),
  {id:`${id}.arrow`,k:'icon',p:{role:'orch.handoff.arrow',name:'arrow-right'}},
  providerAvatar(`${id}.to.av`,header.to,target),
  txt(`${id}.to`,'orch.handoff.to',target),
  ...(!open&&nextStep?[txt(`${id}.preview`,'orch.preview',oneLine(nextStep))]:[]),
  row(`${id}.right`,'orch.right',[
   badge(`${id}.meta`,meta),
   disclosure(id,open),
  ]),
 ],{actions:{click:`orch.handoff.toggle=${id}`}})
 const body:ViewNode[]=[]
 if(open){
  if(nextStep)body.push({id:`${id}.next`,k:'md',p:{role:'orch.handoff.next',text:nextStep}})
  if(brief)body.push({id:`${id}.brief`,k:'md',p:{role:'orch.handoff.brief',text:brief}})
  const chips:ViewNode[]=[]
  if(header.omitted>0)chips.push(badge(`${id}.omitted`,`${countLabel(header.omitted,'turn')} omitted`))
  chips.push({id:`${id}.context`,k:'section',p:{role:'orch.handoff.context',head:'Handoff context',collapsible:true,collapsed:true},c:[md(`${id}.full`,fullText)]})
  body.push(row(`${id}.chips`,'orch.chips',chips,{wrap:true}))
 }
 return col(id,open?'orch.row.open':'orch.row',[head,...body],{chatPart:'prompt',hidden})
}
function splitToolVerb(text:string){
 const [verb,...words]=oneLine(text).replace(/^tern-orchestration:\s*/i,'').split(' ')
 return{verb,rest:words.join(' ')}
}
function trayTime(id:string,w:TrayWorkerSnapshot){
 return{id,k:'elapsed',p:{role:'omp.tray.time',format:'short',...(isLive(w.status)?{age:w.elapsedMs,startedAt:w.startedAt??(w.status==='queued'?w.createdAt??null:undefined),queued:w.status==='queued'||undefined}:{stopped:w.elapsedMs})}}
}
const trayName=(id:string,name:string)=>txt(id,'omp.tray.name',oneLine(name),{wrap:'none'})
function eventRows(w:TrayWorkerSnapshot){
 return w.events.slice(-8).map((e,i)=>row(`orch.tray.peek.ev.${w.id}.${i}`,'omp.tray.ev',[
  txt(`orch.tray.peek.ev.${w.id}.${i}.tool`,'omp.tray.ev.tool',e.label,{wrap:'none'}),
  ...(e.target?[txt(`orch.tray.peek.ev.${w.id}.${i}.text`,'omp.tray.ev.text',oneLine(e.target),{wrap:'none'})]:[]),
 ],{state:e.state}))
}
function peekNode(w:TrayWorkerSnapshot,ref:string,readOnly:boolean){
 let activeJob=w.jobs?.find(isActiveJob)
 if(!activeJob&&w.jobs){
  for(let i=w.jobs.length-1;i>=0;i--){
   const job=w.jobs[i]
   if(job.kind!=='remote'){activeJob=job;break}
  }
 }
 const progress=parseJobProgress(activeJob?.output??'')??parseJobProgress(w.output??'')
 return col('orch.tray.peek','omp.tray.peek',[
  row('orch.tray.peek.head','omp.tray.peek.head',[
   providerAvatar('orch.tray.peek.av',w.agent,w.name,w.status,'sm'),trayName('orch.tray.peek.name',w.name),
   txt('orch.tray.peek.meta','omp.tray.peek.meta',modelLine(w),{wrap:'none'}),trayTime('orch.tray.peek.time',w),
   btn('orch.tray.peek.open','Open',`tray.open=${w.id}`),
   ...(readOnly?[]:[isLive(w.status)?btn('orch.tray.peek.stop','Stop',`tray.stop=${w.id}`):btn('orch.tray.peek.dismiss','Dismiss',`tray.dismiss=${w.id}`)]),
   btn('orch.tray.peek.close','Close','tray.peek=')
  ]),
  ...(!readOnly?[row('orch.tray.peek.actions','omp.tray.acts',[
   btn('orch.tray.peek.address','Address','agent.steer='+w.id),
   ...(w.retryDispatchId?[btn('orch.tray.peek.retry','Retry','tray.retry='+w.id)]:[])
  ])]:[]),
  ...(progress?[jobWidgetNode('orch.tray.peek.widget',activeJob?.label??w.name,progress)]:[]),
  txt('orch.tray.peek.task','omp.tray.peek.task',w.task),
  col('orch.tray.peek.tail','omp.tray.tail',eventRows(w)),
  txt('orch.tray.peek.out','omp.tray.out',w.summary??w.output??'')
 ],{ref})
}
function currentTool(w:TrayWorkerSnapshot){
 if(!w.doing)return
 for(let i=w.events.length-1;i>=0;i--){
  const e=w.events[i]
  if(w.dispatchId&&e.dispatchId!==w.dispatchId)continue
  if(w.doing===e.label||e.target&&w.doing===`${e.label} ${e.target}`||w.doing===formatWorkerToolRow(e).activity)return e
 }
}
function trayDoing(w:TrayWorkerSnapshot){
 const {verb,rest}=splitToolVerb(w.doing??'')
 const spans=verb?[{t:verb,s:'strong'},...(rest?[{t:` ${rest}`}]:[])]:[{t:oneLine(w.summary??w.task)}]
 const call={id:w.id+'.call',k:'text',p:{role:'omp.tray.call',spans,wrap:'none',truncate:'end',grow:1,shrink:1}}
 const event=currentTool(w)
 const outcome:{t:string;s:string}[]=[]
 if(event?.state==='err')outcome.push({t:'failed',s:'error'})
 else if(event?.changes){
  const {added,removed}=event.changes
  if(added)outcome.push({t:`+${added}`,s:'success'})
  if(removed)outcome.push({t:`${added?' ':''}−${removed}`,s:'error'})
 }
 const activity:ViewNode[]=[]
 if(w.waiting&&w.status!=='failed')activity.push(txt(w.id+'.waiting','orch.tray.question','Question',{wrap:'none',tone:'warning'}))
 activity.push(call)
 if(outcome.length)activity.push({id:w.id+'.outcome',k:'text',p:{role:'omp.tray.outcome',spans:outcome,wrap:'none'}})
 return row(w.id+'.doing','omp.tray.doing',activity,{gap:'sm',align:'center'})
}
function card(w:TrayWorkerSnapshot,ref:string,readOnly:boolean){
 const head:ViewNode[]=[providerAvatar(`${w.id}.av`,w.agent,w.name,w.status),trayName(`${w.id}.name`,w.name),trayTime(`${w.id}.time`,w)]
 if(w.toolCount)head.push(row(`${w.id}.tools`,'omp.tray.tools',[txt(`${w.id}.tc`,'',`/${w.toolCount}`),{id:`${w.id}.gear`,k:'icon',p:{name:'gear'}}]))
 const actions=!readOnly&&isLive(w.status)?{menu:[
  {id:`agent.steer=${ref}`,label:'Steer…',danger:false},
  {id:`tray.stop=${ref}`,label:'Stop turn',danger:false},
  {id:`tray.kill=${ref}`,label:'Kill',danger:true}
 ]}:undefined
 const c:ViewNode[]=[row(`${w.id}.head`,'omp.tray.head',head),trayDoing(w),row(`${w.id}.meta`,'omp.tray.meta',[txt(`${w.id}.model`,'omp.tray.model',modelLine(w),{wrap:'none'}),txt(`${w.id}.stats`,'omp.tray.stats',w.stats??'',{wrap:'none'})])]
 if(w.status==='failed'){
  const error=w.error??'failed'
  c.push(txt(`${w.id}.why`,'omp.tray.why',w.waiting?`Question · ${error}`:error))
  c.push(row(`${w.id}.acts`,'omp.tray.acts',[btn(`${w.id}.result`,'Result',`tray.thread=${w.id}`),...(!readOnly&&w.retryDispatchId?[btn(w.id+'.retry','Retry','tray.retry='+w.id)]:[])]))
 }
 return{id:`orch.tray.${w.id}`,k:'col',p:{role:'omp.tray.card',item:'agent',ref,status:w.status,waiting:!!w.waiting,look:true,acted:w.activityAt,actions},c}
}
function activeCard(props:{status?:string|null;waiting?:boolean|null}){
 return !!props.waiting||props.status==='running'||props.status==='queued'||props.status==='waiting'
}
function quietWorkers(workers:TrayWorkerSnapshot[]){
 return !workers.some(w=>activeCard(w)||w.status==='failed')
}
function activeCardCount(children:ViewNode[]){
 return children.filter(child=>child.p?.role==='omp.tray.card'&&activeCard(child.p)).length
}
function trayAccess(readOnly=false,batch=true){
 return {batch:batch&&!readOnly,readonly:readOnly}
}
export function trayNode(workers:TrayWorkerSnapshot[],peekRef:string|null=null,viewingWorker=false,focus=0,readOnly=false,quietSlots=quietLimit){
 return projectedTray(workers,peekRef,viewingWorker,focus,readOnly,quietSlots).tray
}
function inspectorIdentity(){
 const identity=new InspectorIdentity()
 identity.reserve('Main')
 return identity
}
function projectedTray(workers:TrayWorkerSnapshot[],peekRef:string|null,viewingWorker:boolean,focus:number,readOnly:boolean,quietSlots:number,providers?:ProviderDone[],identity=inspectorIdentity()){
 for(const worker of workers)identity.assign(worker)
 if(peekRef)peekRef=identity.worker(peekRef)??peekRef
 const group=doneGroup(workers.some(w=>opaqueWorkerName.test(w.name))?workers.map(displayWorker):workers,peekRef,quietSlots,providers)
 const peek=peekRef?group.individual.find(w=>w.id===peekRef):undefined
 const node=col('orch.tray','omp.tray',[...group.individual.map(w=>card(w,identity.ref(w.id),readOnly)),...(group.card?[group.card]:[])],{...trayAccess(readOnly),hub:workers.length>0,quiet:!viewingWorker&&quietWorkers(group.individual),hidden:!group.individual.length&&!group.card,peek:group.detail?doneRef:undefined,focus})
 if(group.detail)node.c.push(group.detail)
 if(peek){
  const ref=identity.ref(peek.id)
  node.p.peek=ref
  node.c.push(peekNode(peek,ref,readOnly))
 }
 const list=group.detail?.c.find((child:ViewNode)=>child.p?.role==='omp.tray.done')
 for(const row of list?.c??[])if(row.p?.ref)row.p.ref=identity.ref(row.p.ref)
 return {tray:node,groupedProviders:group.groupedProviders,list,peek:group.detail?doneRef:peek?.id}
}
function textNode(id:string,k:'md'|'code',text:string,cwd?:string){return{id,k,p:{text,...(k==='md'&&cwd?{cwd}:{})}}}
function md(id:string,text:string,cwd?:string){return textNode(id,'md',text,cwd)}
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
const agentStatus:Record<WorkerStatus,string>={queued:'pending',running:'running',done:'done',failed:'failed',stopped:'aborted'}
const thinking:Record<string,string>={xhigh:'thinkingXhigh',high:'thinkingHigh',medium:'thinkingMedium',low:'thinkingLow',minimal:'thinkingMinimal'}
function inlineTail(id:string,events:TrayWorkerSnapshot['events']){
 return col(`${id}.tail`,'omp.agent.tail',events.slice(-3).map((e,i)=>{
  const key=`${id}.ev.${i}`
  return row(key,'omp.agent.ev',[
   txt(key+'.tool','omp.agent.ev.tool',e.label),
   ...(e.target?[txt(key+'.target','omp.agent.ev.text',oneLine(e.target))]:[])
  ],{state:e.state})
 }),{hidden:true})
}
export function inlineAgentNode(w:TrayWorkerSnapshot,previous:number|ViewNode|undefined,hidden:boolean):ViewNode{
 const id=`orch.agent.${w.id}`,task=oneLine(w.task)
 const mounted=typeof previous==='number'?undefined:previous?.p
 const sameRun=mounted?.status===agentStatus[w.status]&&mounted?.stats?.startedAt===w.startedAt
 const age=typeof previous==='number'?previous:sameRun?mounted?.stats?.age:undefined
 const {verb,rest}=splitToolVerb(w.doing??'')
 const event=w.status==='running'?currentTool(w):undefined
 const toolStart=event?.state==='run'&&event.t1==null&&Number.isFinite(event.t0)?event.t0:undefined
 const toolAge=toolStart==null?undefined:sameRun&&mounted?.tool?.startedAt===toolStart?mounted.tool.age:Math.max(0,Date.now()-toolStart)
 const summary=w.status!=='running'&&w.summary
 const body=md(`${id}.body`,summary||w.task)
 const assignment=summary?md(`${id}.assignment`,w.task):body
 Object.assign(assignment.p,{role:'omp.task.assignment',...(summary?{hidden:true}:{})})
 const nativeAgent:ViewNode={id,k:'agent',p:{
  name:w.name,...(!providerProfiles.includes(providerProfile(w.agent))&&w.agent?{agent:w.agent}:{}),badges:[...(w.mode?[{text:w.mode}]:[]),...(w.queuedCount?[{text:`${w.queuedCount} queued`,tone:'info'}]:[])],
  task:task.length<=120?task:`${task.slice(0,119).replace(/[\uD800-\uDBFF]$/,'')}…`,
  ...(task.length>120?{hovercard:md(`${id}.hover`,w.task)}:{}),
  status:agentStatus[w.status],model:formatModelLabel(w.model,w.effort)||w.model,thinking:w.effort?thinking[w.effort]:undefined,
  stats:{
   done:w.status==='running'?w.planDone:undefined,
   tools:w.toolCount>0?w.toolCount:undefined,
   context:w.contextPct!=null?Math.min(1,Math.max(0,w.contextPct/100)):undefined,
   tokens:w.tokens,cost:w.cost,
   ...(isLive(w.status)?{age:age??w.elapsedMs,startedAt:w.startedAt}:{took:w.elapsedMs})
  },
  tool:w.status==='running'&&verb?{name:verb,intent:rest,...(toolAge!=null?{age:toolAge,startedAt:toolStart}:{})}:undefined,
  collapsible:true,collapsed:true,hidden:false
 },c:[body,row(`${id}.acts`,'omp.agent.acts',[btn(`${id}.open`,'Open chat',`tray.open=${w.id}`)]),
  ...(summary?[assignment]:[]),...(w.events.length?[inlineTail(id,w.events)]:[])]}
 return row(`orch.agent.wrap.${w.id}`,'orch.agent.wrap',[
  providerAvatar(`${id}.av`,w.agent,w.name,w.status,'sm'),nativeAgent
 ],{align:'start',gap:'xs',hidden})
}
const workerInputId=(id:string)=>`orch.worker.input.${id}`
function followupMode(w:TrayWorkerSnapshot){
 return w.status==='running'?'steer':'queue'
}
const opaqueWorkerName=/^w_[a-f0-9]{8,}$/i
function displayWorker(w:TrayWorkerSnapshot){
 return opaqueWorkerName.test(w.name)?{...w,name:workerName(w)}:w
}
function workerName(w:Pick<TrayWorkerSnapshot,'name'|'agent'>){
 const name=oneLine(w.name)
 return !name||/^w_[a-f0-9]+$/i.test(name)?`${w.agent} worker`:name
}
function workerComposer(w:TrayWorkerSnapshot,ref:string,state:WorkerComposer,readOnly:boolean,media:WorkerImages,cwd?:string):ViewNode{
 const images=media.drafts.get(w.id)
 const live=isLive(w.status),steer=!images?.length&&followupMode(w)==='steer'
 const hint=readOnly?'':w.supportsImages===true?media.notice||'Paste image':w.supportsImages===false?'Images unsupported':''
 const send=steer?'Steer':live?'Queue follow-up':'Send'
 const menu=live?[
  {id:`orch.worker_${steer?'queue':'steer'}=${w.id}`,label:steer?'Queue follow-up':'Steer'},
  {id:`orch.worker_interrupt=${w.id}`,label:'Interrupt and send',icon:'stop',danger:true}
 ]:undefined
 const status=live&&w.pendingSteer?.state==='waiting_for_tool'?`Waiting for ${w.pendingSteer.tool||'tool'}…`:w.status
 const usage=w.contextPct!=null?`${Math.round(w.contextPct)}% context`:w.tokens!=null?`${w.tokens.toLocaleString()} tokens`:w.stats
 const model=[w.agent,modelLine(w)].filter(Boolean).join(' · ')
 return col('orch.worker.composer','omp.editor',[
  row('orch.composer.focus','omp.composer.focus',[
   txt('orch.composer.agent','omp.composer.agent',ref,{wrap:'none'}),
   txt('orch.worker.status','',[status,usage,hint].filter(Boolean).join(' · '),{tone:'muted',wrap:'none',grow:1}),
   {id:'orch.composer.exit',k:'button',p:{text:'Back to Main',icon:'back',size:'sm',variant:'quiet',role:'omp.composer.exit',composerPart:'exit',actions:{click:'orch.exit_worker'}}},
   ...(!readOnly&&w.supportsImages===true?[
    {id:'orch.worker.attach.'+w.id,k:'button',p:{text:'Attach image path',title:'Enter an image path in the composer, then click to attach',size:'sm',variant:'quiet',actions:{click:'orch.attach_image='+w.id}}},
    ...thumbnails('orch.worker.images.'+w.id,images,true),
   ]:[])
  ],{align:'center',gap:'sm'}),
  row('orch.worker.line','omp.composer.line',[{id:workerInputId(w.id),k:'editor',p:{
   ...state.editor,key:'input',maxLines:18,readonly:readOnly,sendable:false,
   placeholder:readOnly?'Read-only worker view':`${live&&!steer?'Queue a message for':'Message'} ${ref}`
  }}],{align:'start',gap:'sm',key:'line',composerPart:'fold-row'}),
  row('orch.worker.bar','omp.composer.bar',[
   row('orch.worker.model','omp.composer.model',[
    {id:'orch.worker.model.icon',k:'icon',p:{key:'icon',role:'orch.composer.model.icon',name:modelProviderIcon(w.model??'')??providerProfile(w.agent).icon}},
    txt('orch.worker.model.name','',formatModelLabel(w.model,w.effort)||w.model||w.agent,{key:'name',wrap:'none'}),
    ...(w.effort?[txt('orch.worker.effort','omp.composer.effort',w.effort,{tone:'muted',wrap:'none',composerPart:'effort'})]:[])
   ],{align:'center',gap:'xs',key:'model',composerPart:'model',title:model}),
   {id:'orch.worker.extras',k:'status',p:{grow:1,key:'extras',role:'omp.composer.extras',composerPart:'extras',transparent:true},c:[
    ...(w.mode?[{id:'orch.worker.mode',k:'seg',p:{role:'omp.composer.mode',icon:'shield',text:w.mode,priority:1}}]:[]),
    ...(cwd?[{id:'orch.worker.cwd',k:'seg',p:{icon:'folder',text:win32.basename(cwd)||cwd,title:cwd,min:{w:'6ch'}}}]:[])
   ]},
   ...(!readOnly&&live?[{id:'orch.worker.stop',k:'icon',p:{role:'omp.composer.stop',name:'stop',title:'Stop (Esc)',aria:'Stop worker',actions:{click:`tray.stop=${w.id}`}}}]:[]),
   ...(readOnly?[]:[{id:'orch.worker.send',k:'kbd',p:{keys:['enter'],key:'send',role:'omp.composer.send',title:`${send} (Enter)`,aria:send,
    actions:{click:`orch.worker_send=${w.id}`,menu}}}])
  ],{align:'center',gap:'sm',key:'bar',composerPart:'bar',responsive:true}),
  state.controls(readOnly)
 ],{key:'composer',composerPart:'composer',markdown:true,foldUnfocused:true})
}
const workerWidgetPrefix='orch.wchat.widget.'
const workerWidgetEvents=['change','comment','uncomment','action','submit','select','activate']
function parseWorkerWidgetId(id:string){
 if(!id.startsWith(workerWidgetPrefix))return
 const parts=id.slice(workerWidgetPrefix.length).split('.')
 if(parts.length<2||!parts[0]||!parts[1])return
 return {workerId:originalKey(parts[0]),widgetId:originalKey(parts[1]),root:workerWidgetPrefix+parts[0]+'.'+parts[1]}
}
function workerWidgetNode(widget:WidgetSpec,workerId:string,kinds?:ReadonlySet<string>):ViewNode{
 const from='orch.widget.'+widget.id,to=workerWidgetPrefix+safeKey(workerId)+'.'+safeKey(widget.id)
 const map=(id:string)=>id===from?to:id.startsWith(from+'.')?to+id.slice(from.length):id
 const remap=(node:ViewNode):ViewNode=>{
  node.id=map(node.id)
  if(node.p&&typeof node.p.head==='string')node.p.head=map(node.p.head)
  for(const child of node.c??[])remap(child)
  return node
 }
 return remap(widgetNode({...widget,placement:'inline'},kinds))
}
function replyFooter(root:string,turn:WorkerView['dispatches'][number],worker?:WorkerView['worker']){
 if(turn.finishedAt==null&&turn.status==='running')return
 const footer=usageFooter(root,turn)
 const parts=footer.c!
 if(turn.finishedAt==null||!Number.isFinite(turn.finishedAt-turn.createdAt)||turn.finishedAt<turn.createdAt){
  parts.shift()
  delete footer.p!.took
 }
 if(worker){
  const usage=turn.usage
  if(usage?.tokens==null&&usage?.inputTokens==null&&usage?.outputTokens==null){
   const stats=worker.tokens!=null?`${worker.tokens.toLocaleString()} tokens`:worker.contextPct!=null?`${Math.round(worker.contextPct)}% context`:undefined
   if(stats)parts.push(txt(footer.id+'.tokens','omp.turn.tokens',stats))
  }
  const model=formatModelLabel(worker.executedModel??worker.model,worker.executedEffort??worker.effort)
  if(model)parts.push(txt(footer.id+'.model','omp.turn.model',model))
 }
 return footer
}
export function workerChatBlocks({worker:w,dispatches,tools,transcript,plan=w.plan,planRequest,queuedMessages,questions,widgets}:WorkerView,readOnly=false,surface:'acp'|'omp'='acp',json=true,forms?:Map<string,WorkerQuestion>,previews?:WorkerReadPreviews,kinds?:ReadonlySet<string>):ViewNode[]{
 const id=`orch.chat.${w.id}`,running=w.status==='running'||w.status==='queued',cwd=w.worktreePath||w.cwd||undefined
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
  txt(`${id}.meta`,'',[formatModelLabel(w.executedModel??w.model,w.executedEffort??w.effort)||(w.executedModel??w.model),w.executedEffort??w.effort,w.currentMode??w.mode].filter(Boolean).join(' · '),{tone:'muted'}),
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
 if(plan?.length||planRequest)blocks.push(btn(id+'.reviewPlan','Review plan','orch.review_plan'))
 for(const [index,d] of dispatches.entries()){
  const root=`${id}.${d.id}`
  blocks.push(col(`${root}.prompt`,'omp.user',[
   ...thumbnails(root+'.images',d.images),
   {id:`${root}.bubble`,k:'card',p:{head:d.followUpOf?'Follow-up':'Dispatched Task',tone:'user'},c:[md(`${root}.task`,d.task,cwd)]}
  ],{chatPart:'prompt'}))
  if(tools.some(t=>t.dispatchId===d.id&&t.diffs?.length))blocks.push(btn(root+'.review','Review & Annotate','orch.review_diff='+d.id))
  const entries=transcript.filter(e=>e.dispatchId===d.id)
  const latest=index===dispatches.length-1
  const turn=d.finishedAt==null&&latest&&!running?{...d,finishedAt:w.settledAt}:d
  const timeline=turn.finishedAt==null&&latest&&!running?{...turn,finishedAt:w.updatedAt}:turn
  const turnStart=blocks.length
  blocks.push(...workerTimeline(root,timeline,tools.filter(e=>e.dispatchId===d.id),entries,surface,json,cwd,previews))
  const hasMessage=entries.some(e=>e.kind==='message')
  if(latest&&w.output&&!hasMessage){
   const output:ViewNode=md(`${root}.output`,w.output,cwd)
   if(running&&!d.reported)output.p!.stream=true
   blocks.push(col(`${root}.reply`,'omp.assistant',[output],{chatPart:'reply'}))
  }
  for(const widget of widgets??[])if(widget.dispatchId===d.id&&(!widget.workerId||widget.workerId===w.id))blocks.push(workerWidgetNode(widget,w.id,kinds))
  const report=entries.filter(e=>e.kind==='report').at(-1)
  const last=blocks.length>turnStart?blocks.at(-1):undefined
  const footer=replyFooter(root,turn,latest&&(hasMessage||w.output)?w:undefined)
  const abort=d.status==='stopped'?txt(`${root}.abort`,'omp.assistant.abort','Interrupted',{tone:'muted'}):undefined
  const trailing:ViewNode[]=abort?[abort]:[]
  if(footer&&(footer.c?.length||last?.k==='tool'))trailing.push(footer)
  if(trailing.length){
   if(last?.p?.role==='omp.assistant')(last.c??=[]).push(...trailing)
   else blocks.push(col(`${root}.turn`,'omp.assistant',trailing,{chatPart:'reply'}))
  }
  const hasReport=d.reported||report||(latest&&!running&&w.summary)
  if(hasReport){
   const files=report?.report?.files_modified??(latest?w.filesModified:[])
   const path=report?.report?.report_path??(latest?w.reportPath:undefined)
   const body:ViewNode[]=[md(`${root}.summary`,report?.text??(latest?w.summary??'':''),cwd)]
   if(files.length)body.push(textNode(`${root}.files`,'code',['Files modified',...files].join('\n')))
   if(path)body.push(textNode(`${root}.reportPath`,'code',`Report file\n${path}`))
   blocks.push({id:`${root}.report`,k:'card',p:{head:`Report · ${d.status}`,tone:d.status==='done'?'success':'error'},c:body})
  }
  if(latest&&running&&!entries.some(e=>e.kind==='message'||e.kind==='thought'))blocks.push({id:`${root}.working`,k:'shimmer',p:{text:'Working…'}})
 }
 if(w.error)blocks.push(txt(`${id}.error`,'',w.error,{tone:'error'}))
 for(const q of questions??[]){
  if(q.status!=='pending'||!q.fields?.length||q.workerId!==w.id)continue
  if(forms)continue
  blocks.push(new WorkerQuestion(q).render(readOnly))
 }
 for(const message of queuedMessages??[]){
  const key=`${id}.queued.${message.id}`
  blocks.push({id:key,k:'card',p:{head:'Queued follow-up',tone:'info'},c:[...thumbnails(key+'.images',message.images),md(`${key}.text`,message.task,cwd)]})
 }
 return blocks
}
export interface TspEvents extends ComposerEvents{
 workers():TrayWorkerSnapshot[]
 readOnly?():boolean
 workerView?(id:string):Promise<WorkerView|undefined>
 toolDetail?(query:ToolDetailQuery):Promise<Record<string,unknown>|undefined>
 sendWorker?(id:string,text:string,mode:FollowUpMode,images?:WorkerImage[]):unknown
 submitPlan?(id:string,input:PlanDecision):Promise<boolean>
 jobs?():BackgroundJob[]
 cancelJob?(job:FleetJob):void|Promise<{ok:boolean;error?:string}|void>
 canCancelJob?(job:FleetJob):boolean
 retryWorker?(id:string,dispatch:string):Promise<boolean>
 widgetOpen?(id:string):void
 widgetEvent?(id:string,event:string,data:any):void
 workerPins?(workerId:string,dispatchId:string,surface:string,pins:ResolvedWorkerPin[],closed?:boolean):void
 action(act:string,value?:string):void
 resize?(cols:number,rows:number):void
 traceAction?(action:string,id:string):void
 modeChanged?(mode:NormalizedPermissionMode):void
 modelChanged?(model:string):void
 nativeAgents?(agents:NativeAgent[]):void
 overseerAction?(action:'pause'|'resume'|'review'|'dismiss'|'send',input?:{id?:string;text?:string}):boolean|void|Promise<boolean|void|OverseerActionResult>
 remoteDecision?(requestId:string,decision:Decision):Promise<boolean>
 resumeOutput?(bytes:Uint8Array):void
 loadReadImage?(path:string):Promise<LoadedReadImage|undefined>
 loadThumbnail?(workerId:string,thumbnail:WorkerThumbnail):Promise<Uint8Array|undefined>
 openReadImage?(path:string):void
 writeChild?(data:string):void
}
function actionTarget(act:string,j:any){
 const split=act.indexOf('=')
 const name=split<0?act:act.slice(0,split),value=split<0?undefined:act.slice(split+1)
 const ref=value??j.ref??(j.item==='agent'||j.item==='job'||j.item==='done'?j.value:undefined)??j.item??j.value
 return {name,value,ref:ref==null?String(j.id??'').replace(/^orch\.tray\./,''):String(ref)}
}
const trayMutation=/^(tray\.(stop|kill|dismiss|dismiss_all|retry)|agent\.steer)$/
function batchRefs(encoded:unknown){
 if(typeof encoded!=='string')return
 try{
  const refs:unknown=JSON.parse(encoded)
  if(Array.isArray(refs)&&refs.every(ref=>typeof ref==='string'&&ref.trim().length>0))return new Set<string>(refs)
 }catch{}
}
type MountedRow=RowState&{node:ViewNode;parentId:string}
type OverseerEdit={decisionId:string;editor:ReviewEditor;sending?:boolean;error?:string;token:number}
type ParsedOverseerAction={ok:true;delivery?:string;snapshot?:Snapshot}|{ok:false;error:string}
function parseOverseerAction(value:unknown):ParsedOverseerAction{
 if(value===false)return {ok:false,error:'Overseer action rejected'}
 if(value===true||value===undefined||value===null)return {ok:true}
 if(typeof value==='object'){
  const result=value as {ok?:unknown;error?:unknown;delivery?:unknown;snapshot?:Snapshot}
  if(result.ok===false)return {ok:false,error:typeof result.error==='string'&&result.error.trim()?result.error.trim():'Overseer action rejected'}
  if(result.ok===true)return {ok:true,delivery:typeof result.delivery==='string'?result.delivery:undefined,snapshot:result.snapshot}
 }
 return {ok:true}
}
function overseerReceipt(snapshot:Snapshot|undefined,id:string){
 if(!snapshot)return
 const direct=snapshot.delivery
 if(direct==='queued'||direct==='injected'||direct==='interrupted'||direct==='unavailable')return direct
 const action=(snapshot.history??[]).find(item=>item?.id===id&&item.coordinatorId===snapshot.coordinatorId&&item.generation===snapshot.generation)?.action
 return action==='queued'||action==='injected'||action==='interrupted'||action==='unavailable'?action:undefined
}
function overseerError(error:unknown){
 return error instanceof Error&&error.message?error.message:String(error||'Overseer action failed')
}
type DetailRequest={settled:boolean;result?:CoordinatorCall['result'];pending:boolean;value?:Record<string,unknown>}
function retryDetail(request:DetailRequest,call:CoordinatorCall){
 return !request.pending&&!request.value&&((!!call.settled&&!request.settled)||(!!call.result&&!isDeepStrictEqual(call.result,request.result)))
}
type ToolCandidate={id:string;parentId:string;kind:string;text:string;textId?:string;workerControl?:boolean;delegate?:boolean;workerId?:string;renderWidget?:boolean;widgetId?:string;hidden?:boolean
 coordinator?:CoordinatorCall;receipt?:CoordinatorCall;row?:MountedRow;open?:boolean;rawHidden?:boolean;evicted?:boolean
 details?:Map<string,DetailRequest>;acpReplay?:boolean
}
type InlineAgent={toolNodeId:string|null;parentId:string;mounted?:ViewNode;ompTurnId?:string;ompAnchor?:string|null;before?:string|null;after?:string}
type MountedWidget={toolNodeId:string|null;parentId:string;before:string|null;widget?:WidgetSpec}
function isRenderWidgetProps(p:Record<string,unknown>){
 return p.name==='render_widget'||p.role==='omp.tool.render_widget'||p.title==='render_widget'||p.title==='Render widget'
}

type WakePrompt={texts:Map<string,string>;receipts:ViewNode[];hidden:boolean;expanded?:Set<string>;ompReceipt?:boolean}
type TrackedNode={value?:unknown;rawInput?:unknown;command?:string;blob?:string;path?:string;alt?:string;href?:string;spans?:unknown;key?:string;collapsible?:boolean;collapsed?:boolean;id:string;parentId:string;k:string;role?:string;chatPart?:string;title?:string;intent?:string;target?:string;targetKind?:string;name?:string;status?:string;task?:string;stats?:{tools?:number;age?:number;took?:number};replayedRead?:boolean;tone?:string;text:string;children:string[];acpPromptText?:string}
const providerPrefix='orch.acp.'
type DockDecor=readonly {from:number;to:number}[]
type DockProps={busy?:boolean;role?:string|null;composerPart?:string|null;actions?:{click?:string};item?:string;createdAt?:number;age?:number;stopped?:number;kind?:string;blob?:string;hidden?:boolean|null;quiet?:boolean|null;main?:boolean|null;peek?:string|null;focus?:number|null;hub?:boolean|null;text?:string|null;decor?:DockDecor|null;label?:string|null;spans?:unknown;status?:string|null;waiting?:boolean|null;ref?:string;readonly?:boolean;disabled?:boolean;sendable?:boolean;batch?:boolean;count?:number;aria?:string}
function agentPlainText(props:DockProps){
 if(Array.isArray(props.spans))return props.spans.map(span=>typeof span==='string'?span:typeof span?.t==='string'?span.t:'').join('')
 return typeof props.text==='string'?props.text:''
}
function dockText(props:DockProps){
 if(props.role==='omp.composer.agent')return typeof props.text==='string'?props.text:''
 return props.text??(spanText(props.spans)||props.label||'')
}
function composerAgentRef(props:DockProps){
 if(props.role==='omp.composer.agent')return agentPlainText(props).replaceAll('>','.')
 if(props.role==='omp.composer.crumb'||props.role==='omp.composer.exit'){
  const click=props.actions?.click
  if(typeof click==='string'&&click.startsWith('focus:'))return click.slice(6)
 }
}
function focusComposer(props?:DockProps){
 return props?.composerPart!=null?props.composerPart==='composer':props?.role?.startsWith('omp.editor')
}
const groupedCard={role:null,hidden:true}
type DoneOverlay={props:Map<string,DockProps>;list?:ViewNode[];parent?:string;before?:string}
type DockNode={parent:string;k:string;props:DockProps;children:string[];observedAt?:number}
type RosterRow={id:string;ref:string;label:string;detail:string;status:string;tools?:number;ms?:number;worker?:TrayWorkerSnapshot;card?:string;focusNode?:string}
type KillTarget=Pick<RosterRow,'id'|'ref'|'card'>
type AgentSheet={selected?:string|null;hub?:string;picker?:ViewNode;shortcuts?:ViewNode[];viewed?:KillTarget&{name:string};killTarget?:KillTarget}
function hasActivityTab(tabs:unknown){
 return Array.isArray(tabs)&&tabs.some(tab=>tab?.id==='activity')
}
function hubMutationKeys(actions:unknown){
 const keys=new Set(['x','r'])
 if(Array.isArray(actions))for(const action of actions){
  if(!/^(kill|revive|stop|dismiss)$/.test(action?.id)||!Array.isArray(action.keys))continue
  for(const key of action.keys)if(typeof key==='string'&&/^[a-z]$/i.test(key))keys.add(key.toLowerCase())
 }
 return keys
}
function overlayLayer(id:string,node?:ViewNode){
 return {id,visible:!node?.p?.hidden,picker:node?.k==='picker',hub:hasActivityTab(node?.p?.tabs),
  activity:node?.p?.tab==='activity',mutations:hubMutationKeys(node?.p?.actions)}
}
function readOnlyHubKeys(input:string,mutations:Set<string>){
 const sequence=input.match(/^\x1b(?:\[[0-?]*[ -/]*[@-~]|O[@-~])/)?.[0]??''
 const text=input.slice(sequence.length).replace(/[a-z]/gi,c=>mutations.has(c.toLowerCase())?'':c)
 if(!sequence)return text
 const encoded=sequence.match(/^\x1b\[([\d:;]+)([u_~])$/)
 if(!encoded)return sequence+text
 const [first,,third='']=encoded[1].split(';')
 const blocked=(code:string)=>Number(code)<128&&mutations.has(String.fromCharCode(Number(code)).toLowerCase())
 if(encoded[2]==='u'&&(first.split(':').some(blocked)||third.split(':').some(blocked)))return text
 if(encoded[2]==='_'&&(blocked(third)||Number(first)<=90&&blocked(first)))return text
 if(encoded[2]==='~'&&first==='27'&&blocked(third))return text
 return sequence+text
}
function sameKillTarget(target:KillTarget|undefined,row:KillTarget){
 return target?.id===row.id&&target.ref===row.ref&&target.card===row.card
}
const rosterId='orch.roster'
const rosterHeader={title:'Agents',icon:'users',noun:'agents',layout:'tree',size:'lg',state:'ready',focus:'list',tap:'select',
 tab:'agents',tabs:[{id:'agents',label:'Agents'},{id:'activity',label:'Activity'}]}
const rosterClose={id:'close',keys:['esc'],label:'Close',end:true}
function emptyRoster():ViewNode{
 return {id:rosterId,k:'picker',p:{...rosterHeader,items:[],order:[],total:0,actions:[rosterClose]}}
}
const workerRowId=(id:string)=>'worker:'+id
function rosterItem({id,ref,label,detail,status,tools,ms=0,worker}:RosterRow){
 const [text,tone]=status==='failed'||status==='error'?['Failed','error']
  :status==='viewing'?['Viewing','accent']:status==='parent'?['Parent','muted']
  :status==='done'||status==='idle'?['Done','success']
  :['stopped','cancelled','aborted'].includes(status)?['Cancelled','warning']:['Running','accent']
 const seconds=Math.floor(ms/1000),minutes=Math.floor(seconds/60)
 const pad=(n:number)=>String(n%60).padStart(2,'0')
 const time=minutes>=60?Math.floor(minutes/60)+'h '+pad(minutes)+'m':minutes?minutes+'m '+pad(seconds)+'s':seconds+'s'
 return {id,label,detail,depth:worker?0:ref.split('.').length-1,badges:[{text,tone}],facts:tools===undefined?undefined:{tools,time}}
}
type WorkerScreen={
 id:string;workerId:string;sequence:number;acked:number
 composer:ViewNode;ask?:ViewNode;tray:ViewNode;chat:ViewNode[];peek:string|null;dirty:boolean;draftDirty:boolean;todo?:ViewNode
 fleet:FleetChrome;agents:AgentSheet
}
const workerScreenPrefix='orch.worker.screen.'
const relayPrefix='orch.irc.relay.'
const donePagePrefix='orch.done.screen.'
type DoneEntry={ref:string;label:string;detail?:string;source?:DockNode;item?:string;createdAt?:number}
type DonePage={id:string;entries:DoneEntry[];index:number;drawn:number;sequence:number;acked:number}
const receiptPattern=/^Worker (w_[a-f0-9]+) ((?:done|failed|stopped)(?=[:.](?:\s|$))|asks(?=:(?:\s|$))|finished(?= dispatch d_[a-f0-9]+ without report_done\.(?:\s|$)))([\s\S]*)$/
const remoteReceiptPattern=/^\[Remote job (rj_[a-f0-9]+) ([a-z_]+) on ([^\]\r\n]+)\](?:\s*([\s\S]*))?$/
function remoteReceiptNode(id:string,match:RegExpMatchArray,hidden:boolean,open:boolean):ViewNode{
 const [,jobId,rawState,host,rawRest='']=match
 const state=rawState.toLowerCase()
 const status=state==='done'?'done':state==='failed'||state==='timed_out'?'failed':state==='cancelled'||state==='canceled'?'stopped':'asked'
 const tone=status==='done'?'success':status==='failed'?'error':status==='stopped'?'muted':'warning'
 const label=remoteStateLabel(state)
 const rest=rawRest.trim()
 const exit=rest.match(/^exit\s+(-?\d+|none)\b/i)?.[1]
 const line=exit!==undefined?(exit.toLowerCase()==='none'?'exit none':'exit '+exit):label
 const details=['job: '+jobId,rest].filter(Boolean).join('\n')
 return col(id,'omp.fleet.receipt',[
  row(id+'.head','orch.line',[
   {id:id+'.icon',k:'icon',p:{role:'orch.ico',name:'terminal'}},
   txt(id+'.name','omp.fleet.receipt.name',host),
   txt(id+'.verb','omp.fleet.receipt.verb',label,{tone}),
   txt(id+'.line','omp.fleet.receipt.line',oneLine(line)),
   row(id+'.acts','orch.right',[disclosure(id,open)]),
  ],{actions:{click:'orch.receipt.toggle='+id}}),
  col(id+'.detail',open?'orch.receipt.detail.open':'orch.receipt.detail',[
   txt(id+'.body','orch.body',details),
  ]),
 ],{ref:jobId,status,hidden})
}
function peerFooterStart(block:string){
 const footer=/\r?\n\r?\n(?:Reply with message_session\(\{[^\r\n]*?\breply_to:\s*"(msg_[a-f0-9]+)"[^\r\n]*\}\) only if a substantive answer is needed — do not send courtesy acknowledgments\.|Final message in this thread \(exchange limit reached\); do not reply\.)$/.exec(block)
 if(footer&&(!footer[1]||block.startsWith('Peer message '+footer[1]+' ')))return footer.index
}
function wakeBlocks(text:string,acp:boolean){
 const blocks:string[]=[]
 let start=0
 for(const match of text.matchAll(/\r?\n\r?\n---\r?\n\r?\n/g)){
  const end=match.index!,next=end+match[0].length
  const peer=text.startsWith('Peer message msg_',start)
  if(peer&&peerFooterStart(text.slice(start,end))===undefined)continue
  if(!(acp&&text.startsWith('[Overseer]',next))&&!receiptPattern.test(text.slice(next))&&!remoteReceiptPattern.test(text.slice(next))&&!/^Peer message msg_[a-f0-9]+ /.test(text.slice(next))){
   if(peer)return []
   continue
  }
  blocks.push(text.slice(start,end))
  start=next
 }
 blocks.push(text.slice(start))
 return blocks
}
const ompReceiptMarker='[tern-orch-receipt] '
const ompEncodedMarker='[tern-orch-b64]'
const ompEncodedEnd='[/tern-orch-b64]'
const ompReceiptDelimiter='\n\n---\n\n'
function decodeReceiptBatch(text:string){
 if(!text.startsWith('['))return
 let parsed:unknown
 try{parsed=JSON.parse(text)}catch{return}
 if(!Array.isArray(parsed)||!parsed.length)return
 const texts:string[]=[]
 for(const item of parsed){
  if(typeof item!=='string'||!receiptPattern.test(item))return
  texts.push(item)
 }
 return texts
}
function decodeOmpReceipt(raw:string){
 if(raw.startsWith(ompReceiptMarker))return {texts:[raw.slice(ompReceiptMarker.length)],encoded:false}
 if(remoteReceiptPattern.test(raw))return {texts:[raw],encoded:false}
 if(!raw.startsWith(ompEncodedMarker)||!raw.endsWith(ompEncodedEnd))return
 const payload=raw.slice(ompEncodedMarker.length,-ompEncodedEnd.length).replace(/\s+/g,'')
 if(!payload||!/^[A-Za-z0-9_-]+$/.test(payload))return
 const text=Buffer.from(payload,'base64url').toString('utf8')
 if(Buffer.from(text,'utf8').toString('base64url')!==payload)return
 const batch=decodeReceiptBatch(text)
 if(batch)return {texts:batch,encoded:true}
 if(!receiptPattern.test(text)&&!remoteReceiptPattern.test(text)&&!parsePeerMessageWake(text))return
 return {texts:[text],encoded:true}
}
function nodeContent(props:Record<string,unknown>){
 if(typeof props.text==='string')return props.text
 if(Array.isArray(props.lines))return props.lines.filter(line=>typeof line==='string').join('\n')
 if(props.spans!==undefined)return spanText(props.spans)
 return ''
}
function spanText(span:unknown):string{
 if(typeof span==='string')return span
 if(Array.isArray(span))return span.map(spanText).join('')
 if(span&&typeof span==='object'&&'text'in span)return spanText(span.text)
 if(span&&typeof span==='object'&&'t'in span)return spanText(span.t)
 return ''
}
const placeholderModels=new Set(['model','default','loading','loading…','loading...','select model','choose model','no model'])
function isIgnoredModelChild(k:string|undefined,props:Record<string,any>|undefined){
 const role=props?.role
 return k==='icon'||k==='effort'||k==='deco'||role==='orch.composer.model.icon'||role==='omp.composer.effort'||role==='omp.composer.model.effort'||props?.composerPart==='effort'
}
type MentionMark={t:string;href:string;status:string}
type MentionResult={text:string;marks:MentionMark[]}
type MarkdownState={
 expanded?:boolean
 streaming?:boolean
 hidden?:boolean
 segments?:ViewNode[]
 baseMarks?:unknown
 appliedMarks?:unknown
 appliedText?:string
 authoredIds:string[]
 cwd?:string
 props?:Record<string,unknown>
}
class MarkdownDisplay{
 private states=new WeakMap<TrackedNode,MarkdownState>()
 private authored=new Map<string,Set<string>>()
 private candidates=new Map<string,TrackedNode>()
 private pages=new Map<string,TrackedNode>()
 private tables=new Map<string,TrackedNode>()
 private candidateEpoch=0
 constructor(private pack:EmojiPack|undefined,private nodes:ReadonlyMap<string,TrackedNode>,private tools:ReadonlyMap<string,ToolCandidate>,private preview:(id:string,text:string,stream:boolean)=>ViewNode|undefined,private mentions:(text:string)=>MentionResult|undefined,private coordinator:()=>boolean,private explicitCharts:(node:TrackedNode)=>readonly Record<string,any>[]){}

 private state(node:TrackedNode){
  let state=this.states.get(node)
  if(!state){state={authoredIds:[]};this.states.set(node,state)}
  return state
 }

 get hasCandidates(){return this.candidates.size>0}
 get hasTables(){return this.tables.size>0}
 get candidateKey(){return this.candidateEpoch}

 private trackCandidate(node:TrackedNode){
  const existing=this.candidates.get(node.id)
  if(this.coordinator()&&node.k==='md'&&(node.text.includes('agent://')||node.text.includes('proc://'))){
   if(existing!==node){this.candidates.set(node.id,node);this.candidateEpoch++}
  }else if(existing!==undefined){this.candidates.delete(node.id);this.candidateEpoch++}
 }

 private trackPage(node:TrackedNode){
  const existing=this.pages.get(node.id)
  if(this.coordinator()&&node.k==='md'&&node.parentId!=='main'&&/<iframe/i.test(node.text)&&this.assistantProse(node)){
   if(existing!==node)this.pages.set(node.id,node)
  }else if(existing!==undefined)this.pages.delete(node.id)
 }

 private trackTable(node:TrackedNode){
  const existing=this.tables.get(node.id)
  if(this.coordinator()&&node.k==='md'&&node.text.includes('|')&&/^ {0,3}\|?[ \t]*:?-+:?[ \t]*\|/m.test(node.text)){
   if(existing!==node)this.tables.set(node.id,node)
  }else if(existing!==undefined)this.tables.delete(node.id)
 }

 anchor(id:string){
  const node=this.nodes.get(id)
  return node&&this.states.get(node)?.segments?.[0]?.id
 }

 authoredHrefs(id:string){return this.authored.get(id)}

 forget(id:string,ops:any[][],emit=true){
  const node=this.nodes.get(id)
  const state=node?this.states.get(node):undefined
  if(state){
   if(emit)for(const segment of state.segments??[])ops.push(['del',segment.id])
   for(const key of state.authoredIds)this.authored.delete(key)
   this.authored.delete(id)
   this.states.delete(node!)
  }else this.authored.delete(id)
  if(this.candidates.delete(id))this.candidateEpoch++
  this.pages.delete(id)
  this.tables.delete(id)
 }

 reset(){
  this.authored.clear()
  if(this.candidates.size)this.candidateEpoch++
  this.candidates.clear()
  this.pages.clear()
  this.tables.clear()
  this.states=new WeakMap()
 }

 private assistantProse(node:TrackedNode){
  let reply=false
  for(let cur:TrackedNode|undefined=node;cur;cur=this.nodes.get(cur.parentId)){
   const {k,role,chatPart}=cur
   if(k==='tool'||role==='omp.user'||role==='omp.changelog'||role?.startsWith('omp.tool.'))return false
   if(k==='card'&&role!=='omp.assistant'&&chatPart!=='reply')return false
   const tool=this.tools.get(cur.id)
   if(tool?.kind==='card'||tool?.delegate||tool?.renderWidget||cur.title==='call_mcp_tool'||cur.name==='call_mcp_tool')return false
   if(role?.startsWith('omp.thinking')||chatPart&&chatPart!=='reply')return false
   if(role==='omp.assistant'||chatPart==='reply')reply=true
  }
  return reply
 }

 private baseMarkList(base:unknown){
  if(Array.isArray(base))return base
  if(typeof base==='string'&&base)return [{t:base}]
  return []
 }

 private sameMark(item:unknown,mark:MentionMark){
  if(typeof item==='string')return item===mark.t
  if(!item||typeof item!=='object')return false
  const record=item as Record<string,unknown>
  return record.t===mark.t||record.href===mark.href
 }

 private mergeMarks(base:unknown,marks:readonly MentionMark[]){
  if(!marks.length)return base
  const merged=[...this.baseMarkList(base)]
  for(const mark of marks){
   if(merged.some(existing=>this.sameMark(existing,mark)))continue
   merged.push(mark)
  }
  return merged
 }

 private addedFleetMarks(base:unknown,marks:readonly MentionMark[]){
  const existing=this.baseMarkList(base)
  return marks.filter(mark=>!existing.some(item=>this.sameMark(item,mark)))
 }

 private segmentMarks(base:unknown,fleet:readonly MentionMark[],text:string){
  const existing=this.baseMarkList(base)
  if(!fleet.length)return existing.length?base:undefined
  const applicable=fleet.filter(mark=>text.includes(mark.t))
  if(!applicable.length)return existing.length?base:undefined
  return this.mergeMarks(base,applicable)
 }

 private baseProps(props:Record<string,unknown>){
  const result:Record<string,unknown>={}
  for(const [key,value] of Object.entries(props))if(key!=='text'&&key!=='marks'&&key!=='stream'&&key!=='hidden')result[key]=value
  return result
 }

 private updateProps(state:MarkdownState,patch:Record<string,unknown>){
  if(!state.props)return
  for(const [key,value] of Object.entries(patch)){
   if(key==='text'||key==='marks'||key==='stream'||key==='hidden')continue
   if(value===null||value===undefined)delete state.props[key]
   else state.props[key]=value
  }
 }

 private syncAuthored(state:MarkdownState,current:Map<string,readonly string[]>){
  for(const id of state.authoredIds)if(!current.has(id))this.authored.delete(id)
  for(const [id,hrefs] of current){
   if(!hrefs.length){this.authored.delete(id);continue}
   this.authored.set(id,new Set(hrefs))
  }
  state.authoredIds=[...current.keys()]
 }

 private updateSegments(node:TrackedNode,state:MarkdownState,next:ViewNode[]|undefined,ops:any[][],moved:boolean){
  const previous=state.segments
  if(!next?.length){
   if(previous){
    for(const segment of previous)ops.push(['del',segment.id])
    state.segments=undefined
    if(!state.hidden)ops.push(['set',node.id,{hidden:false}])
   }
   return
  }
  const old=new Map((previous??[]).map(segment=>[segment.id,segment]))
  const oldOrder=(previous??[]).map(segment=>segment.id)
  const nextIds=next.map(segment=>segment.id)
  if(!previous)ops.push(['set',node.id,{hidden:true}])
  for(const segment of previous??[])if(!nextIds.includes(segment.id))ops.push(['del',segment.id])
  const sameOrder=oldOrder.length===nextIds.length&&oldOrder.every((id,index)=>id===nextIds[index])
  let anchor=node.id
  for(let index=next.length-1;index>=0;index--){
   const segment=next[index],prior=old.get(segment.id)
   if(prior){
    const oldIndex=oldOrder.indexOf(segment.id)
    const oldNext=oldOrder[oldIndex+1]??node.id
    if(moved||!sameOrder&&oldNext!==anchor)ops.push(['move',segment.id,node.parentId,anchor])
    updateView(ops,prior,segment)
   }else ops.push(['add',segment.id,node.parentId,anchor,segment])
   anchor=segment.id
  }
  state.segments=next
 }

 private render(node:TrackedNode,edited:boolean,ops:any[][],options?:{moved?:boolean;patch?:Record<string,any>;outgoing?:ViewNode;expectedText?:string}){
  const state=this.state(node)
  const hidden=!!state.hidden
  const streaming=!!state.streaming
  const prose=this.assistantProse(node)
  const coordinator=this.coordinator()
  const emoji=prose&&this.pack?expandEmojiMarkdown(node.text,this.pack):node.text
  let text=emoji
  let fleet:readonly MentionMark[]=[]
  if(prose&&coordinator&&(emoji.includes('agent://')||emoji.includes('proc://'))){
   const result=this.mentions(emoji)
   if(result){text=result.text;fleet=result.marks}
  }
  if(prose&&coordinator&&!hidden&&text.includes('|'))text=graphProse(text,streaming,this.explicitCharts(node))
  const base=state.baseMarks
  const merged=this.mergeMarks(base,fleet)
  const added=this.addedFleetMarks(base,fleet)
  const candidate=prose&&coordinator&&!hidden&&node.parentId!=='main'&&/<iframe/i.test(node.text)
  const preview=candidate?this.preview('orch.page.'+node.id,text,streaming):undefined
  const nextSegments=preview?.c?.length?preview.c:undefined
  if(nextSegments){
   for(const segment of nextSegments){
    if(segment.k!=='md')continue
    const p={...(state.props??{}),...(segment.p??{})}
    if(state.streaming)p.stream=true
    if(merged!==undefined){
     const marks=this.segmentMarks(base,fleet,segment.p?.text??'')
     if(marks!==undefined)p.marks=Array.isArray(marks)?[...marks]:marks
    }
    if(state.cwd!==undefined&&p.cwd===undefined)p.cwd=state.cwd
    segment.p=p
   }
  }
  this.updateSegments(node,state,nextSegments,ops,!!options?.moved)
  const authored=new Map<string,readonly string[]>()
  if(prose&&coordinator){
   if(nextSegments){
    for(const segment of nextSegments){
     if(segment.k!=='md')continue
     const segmentText=segment.p?.text??''
     authored.set(segment.id,added.filter(mark=>segmentText.includes(mark.t)).map(mark=>mark.href))
    }
   }else if(!hidden)authored.set(node.id,added.map(mark=>mark.href))
  }
  this.syncAuthored(state,authored)
  if(options?.outgoing){
   if(merged!==undefined)options.outgoing.p!.marks=Array.isArray(merged)?[...merged]:merged
   state.appliedMarks=merged
  }else if(nextSegments){
   if(options?.patch&&'marks'in options.patch)state.appliedMarks=options.patch.marks
  }else{
   const patch=options?.patch
   const same=JSON.stringify(state.appliedMarks)===JSON.stringify(merged)
   if(patch){
    if(!same||'marks'in patch)patch.marks=merged===undefined?null:merged
   }else if(!same)ops.push(['set',node.id,{marks:merged===undefined?null:merged}])
   state.appliedMarks=merged
  }
  const displayed=text
  if(options?.outgoing){
   state.expanded=displayed!==node.text
   state.appliedText=displayed
   return displayed!==node.text?displayed:undefined
  }
  const previousApplied=state.appliedText
  if(displayed===node.text){
   const wasExpanded=!!state.expanded
   state.expanded=false
   state.appliedText=displayed
   if(wasExpanded)return node.text
   if(options?.expectedText!==undefined&&options.expectedText!==displayed)return displayed
   return
  }
  if(!edited&&state.expanded&&previousApplied===displayed){state.appliedText=displayed;return}
  state.expanded=true
  state.appliedText=displayed
  return displayed
 }

 added(node:ViewNode,ops:any[][]){
  if(node.k!=='md'||typeof node.p?.text!=='string')return
  const tracked=this.nodes.get(node.id)
  if(!tracked)return
  const state=this.state(tracked)
  state.streaming=!!node.p.stream
  state.hidden=!!node.p.hidden
  if('marks'in node.p)state.baseMarks=node.p.marks
  if(typeof node.p.cwd==='string')state.cwd=node.p.cwd
  state.props=this.baseProps(node.p)
  const text=this.render(tracked,true,ops,{outgoing:node})
  node.p.text=text??tracked.text
  this.trackCandidate(tracked)
  this.trackPage(tracked)
  this.trackTable(tracked)
 }

 private refreshNode(node:TrackedNode,ops:any[][],moved=false){
  if(node.k!=='md')return
  const state=this.state(node)
  const text=this.render(node,false,ops,{moved,expectedText:state.appliedText??node.text})
  if(text!==undefined)ops.push(['text',node.id,'replace',text])
 }

 private refresh(id:string,ops:any[][],moved=false){
  const node=this.nodes.get(id)
  if(!node)return
  this.refreshNode(node,ops,moved)
  for(const child of node.children)this.refresh(child,ops)
 }

 refreshAll(ops:any[][]){
  for(const node of [...this.candidates.values()]){
   if(this.nodes.get(node.id)!==node)continue
   this.refreshNode(node,ops)
  }
 }

 refreshPages(ops:any[][]){
  for(const node of [...this.pages.values()]){
   if(this.nodes.get(node.id)!==node)continue
   this.refreshNode(node,ops)
  }
 }

 refreshTables(ops:any[][]){
  for(const node of [...this.tables.values()]){
   if(this.nodes.get(node.id)!==node)continue
   this.refreshNode(node,ops)
  }
 }

 update(operation:any[],ops:any[][]){
  const [op,id,patch,fourth,fifth]=operation
  if(op==='move'){
   const moved=this.nodes.get(id)
   if(moved)this.trackTable(moved)
   return this.refresh(id,ops,true)
  }
  if(op!=='set'&&op!=='text'&&op!=='splice')return
  const node=this.nodes.get(id)
  if(!node)return
  this.trackCandidate(node)
  this.trackPage(node)
  this.trackTable(node)
  const state=this.state(node)
  if(op==='set'&&patch&&node.k==='md'){
   if('stream'in patch)patch.stream?state.streaming=true:state.streaming=false
   if('hidden'in patch){
    if(patch.hidden)state.hidden=true
    else{
     state.hidden=false
     if(state.segments)patch.hidden=true
    }
   }
   if('marks'in patch){
    state.baseMarks=patch.marks
    if(typeof patch.text!=='string')state.appliedMarks=patch.marks
   }
   if('cwd'in patch)state.cwd=typeof patch.cwd==='string'?patch.cwd:undefined
   this.updateProps(state,patch)
  }
  if(op==='set'&&patch&&('role'in patch||'chatPart'in patch||'title'in patch||'name'in patch||'target'in patch||'marks'in patch||'cwd'in patch||node.k==='md'&&('stream'in patch||'hidden'in patch))){
   if(typeof patch.text!=='string')return this.refresh(id,ops)
   for(const child of node.children)this.refresh(child,ops)
  }
  if(op==='set'&&patch&&typeof patch.text!=='string'&&('text'in patch||'lines'in patch||'spans'in patch)){
   state.appliedText=node.text
   state.expanded=false
  }
  if(node.k!=='md'||op==='set'&&typeof patch?.text!=='string')return
  if(op==='set'){
   const text=this.render(node,true,ops,{patch,expectedText:patch.text})
   if(text!==undefined)patch.text=text
   return
  }
  const applied=state.appliedText
  const previous=applied??node.text
  const expectedText=op==='text'
   ?patch==='append'?previous+fourth:fourth
   :previous.slice(0,patch)+fifth+previous.slice(patch+fourth)
  const text=this.render(node,true,ops,{expectedText})
  if(text===undefined)return
  if(applied===undefined){
   operation.splice(0,operation.length,'text',id,'replace',text)
   return
  }
  if(op==='text'&&patch==='append'&&expectedText===text)return
  const oldLen=applied.length,newLen=text.length,max=oldLen<newLen?oldLen:newLen
  let p=0,s=0
  while(p<max&&applied.charCodeAt(p)===text.charCodeAt(p))p++
  while(p>0&&p<oldLen&&applied.charCodeAt(p-1)>=0xd800&&applied.charCodeAt(p-1)<=0xdbff&&applied.charCodeAt(p)>=0xdc00&&applied.charCodeAt(p)<=0xdfff)p--
  while(p>0&&p<newLen&&text.charCodeAt(p-1)>=0xd800&&text.charCodeAt(p-1)<=0xdbff&&text.charCodeAt(p)>=0xdc00&&text.charCodeAt(p)<=0xdfff)p--
  while(s<max-p&&applied.charCodeAt(oldLen-1-s)===text.charCodeAt(newLen-1-s))s++
  while(s>0&&s<oldLen&&applied.charCodeAt(oldLen-s-1)>=0xd800&&applied.charCodeAt(oldLen-s-1)<=0xdbff&&applied.charCodeAt(oldLen-s)>=0xdc00&&applied.charCodeAt(oldLen-s)<=0xdfff)s--
  while(s>0&&s<newLen&&text.charCodeAt(newLen-s-1)>=0xd800&&text.charCodeAt(newLen-s-1)<=0xdbff&&text.charCodeAt(newLen-s)>=0xdc00&&text.charCodeAt(newLen-s)<=0xdfff)s--
  const del=oldLen-p-s,mid=text.slice(p,newLen-s)
  if(del===0&&p===oldLen){
   if(mid.length<newLen)operation.splice(0,operation.length,'text',id,'append',mid)
   else operation.splice(0,operation.length,'text',id,'replace',text)
  }else if(mid.length+String(p).length+String(del).length<newLen)operation.splice(0,operation.length,'splice',id,p,del,mid)
  else operation.splice(0,operation.length,'text',id,'replace',text)
 }
}

const localSlashCommands:Record<string,true>={agent:true,model:true,mode:true,config:true,sessions:true,new:true,fork:true,rewind:true,agents:true,copy:true,log:true,logout:true,help:true,quit:true,exit:true}
function localSlashCommand(text:string){
 const trimmed=text.trim()
 if(!trimmed.startsWith('/'))return false
 const name=trimmed.slice(1).split(/\s/,1)[0]
 return localSlashCommands[name]===true
}
type PendingWorkerBlob={id:string;mime:string;bytes?:Uint8Array;staged?:boolean;reading?:boolean}
export class TspProxy{
 inApc=false;composerSeen=false;outS=0;outToChildS=new Map<number,number>();trayActive=false;dirty=false;peekRef:string|null=null
 surfaceId='acp'
 surfaceKind:'acp'|'omp'='acp'
 currentMode?:NormalizedPermissionMode
 private liveMode?:string
 currentModel?:string
 get coordinatorMode(){return this.currentMode}
 get coordinatorModel(){return this.currentModel}
 get coordinatorModeLabel():string|undefined{
  if(this.surfaceKind==='acp'){
   const acp=this.liveMode??this.dockModeLabel(true)
   if(acp)return acp
  }
  if(providerProfile(this.sourceAgent).id==='omp')return this.nativeModeLabel?.trim()||undefined
 }
 private outBuf:Buffer<ArrayBufferLike>=Buffer.alloc(0)
 private activeChunk?:{id:string;verb:string;frames:Buffer[];bodies:Buffer[];sessionEnded?:boolean}
 private apcLimit=65_536
 private cols?:number
 private rows?:number
 private pendingTeardownOps:any[][]=[]
 private pendingInjectedOps:any[][]=[]
 private rawOutput?:Buffer[]
 private mainSeen?:boolean
 private mountedIrc=new Set<string>()
 private liveIrc=new Map<string,{message:WorkerPeerMessage;timer:NodeJS.Timeout}>()
 private startedAt=Date.now()
 private fallbackWorkers=new Set<string>()
 private rewoundWorkers=new Set<string>()
 currentCwd?:string
 private osc7Pending=''
 private mainChildIds=new Set<string>()
 private hiddenMainIds=new Set<string>()
 private nodeParent=new Map<string,string>()
 private mainNodes=new Map<string,TrackedNode>()
 private markdownDisplay:MarkdownDisplay
 private readonly emojiPack:EmojiPack|undefined
 private markSignature?:string
 private modelUi=createModelDecorationState()
 private toolCandidates=new Map<string,ToolCandidate>()
 private inlineAgents=new Map<string,InlineAgent>()
 private identity=inspectorIdentity()
 private displacedAliases=new Set<string>()
 private resetInspectorIdentity(){
  this.identity=inspectorIdentity()
  this.displacedAliases.clear()
 }
 private reserveIdentity(name:string|null|undefined){
  if(typeof name!=='string'||!this.identity.reserve(name))return
  this.displacedAliases.add(name.split(/[.>]/,1)[0])
  this.dirty=this.nativeTrayOrderDirty=true
  if(this.screen)this.screen.dirty=true
 }
 private reserveDockIdentity(props:DockProps){
  this.reserveIdentity(props.ref)
  this.reserveIdentity(props.role==='omp.tray.name'?nodeContent(props):composerAgentRef(props))
 }
 private helloKinds?:Set<string>
 private widgets=new Map<string,WidgetSpec>()
 private graphKey=''
 private chartRevisions=new WeakMap<Record<string,any>,number>()
 private nextChartRevision=1
 private liveWidgets=new Set<string>()
 private mountedWidgets=new Map<string,MountedWidget>()
 private widgetsHidden=false
 private readPreviews=new ReadGallery()
 private pendingWorkerBlobs=new Map<string,PendingWorkerBlob>()
 private workerBlobGeneration=0
 private sentBlobs=new Set<string>()
 private pendingControlFrames:Array<string|{id:string;send?:string;worker?:boolean}>=[]
 private blobQueries:Array<'child'|'stale'|{id:string;worker?:boolean}>=[]
 private workerReadPreviews:WorkerReadPreviews
 private workerReadExpanded=new Set<string>()
 private workerReadKeys=new Set<string>()
 private workerReadShows=new Map<string,string>()
 private workerReadOpens=new Map<string,string>()
 private composerImages=new ComposerImageBridge((blob,cached)=>{
  this.publishBlob(blob,cached)
  this.flushDecorations()
 },ops=>this.injectOps(ops))
 private layerMounted=false
 private syncComposerPreview(){
  this.composerImages.previewEnabled=!this.helloKinds||this.helloKinds.has('overlay')
  this.composerImages.layerAvailable=this.layerMounted
 }
 private dismissPreview(ops?:any[]){
  if(this.composerImages.previewOpen)this.composerImages.dismissPreview(ops)
 }
 mediaGateway=false
 private relay?:ImageRelay
 private relayIds=new Map<string,{id:string;width:number;height:number}>()
 get imageRelay(){return this.relay}
 set imageRelay(relay:ImageRelay|undefined){
  if(this.relay===relay)return
  this.relay=relay
  this.composerImages.relay=relay
  this.relayIds.clear()
 }
 private childWrites:string[]=[]
 private appendToInput?:(data:string)=>boolean
 private mediaToastId?:string
 private screenToastId?:string
 private screenToastOps:any[][]=[]
 private mediaToastSerial=0
 private nonImagePreviews=new WeakSet<StagedBlob>()
 private mediaDrop=new ComposerMediaDrop({
  writeChild:data=>this.writeChild(data),
  capture:body=>this.composerImages.capture(body),
  pack:image=>this.relay?.pack(image)??image,
  expect:(image,media,wireMime)=>{
   if(media&&media.kind!=='image')this.nonImagePreviews.add(image)
   this.composerImages.expect(image,media,wireMime)
  },
  toast:(text,sub)=>this.mediaToast(text,sub),
  gateway:()=>this.mediaGateway,
  cwd:()=>this.currentCwd,
 })
 private wakePrompts=new Map<string,WakePrompt>()
 private composerControls=new Map<string,boolean>()
 private dockNodes=new Map<string,DockNode>()
 private dockChildOrder:string[]=[]
 private composerChipOrder:string[]=[]
 private acpWakes?:AcpWakes
 private acpSteering=false
 private acpUserSendPending=false
 private acpDocumentPending=false
 private acpDocumentAwaitingBind=false
 private acpDocumentFreshMain=false
 private acpReceiptMetadataPending=false
 private liveTurnSeen=false
 private mainKeyPrefix=''
 private submittedImages?:Map<string,string>
 private composerId:string|undefined
 private composerLineId:string|undefined
 private composerBarId:string|undefined
 private composerInputId:string|undefined
 private composerDecor?:{id:string;node:DockNode;text:string;extra:DockDecor}
 private nativeHudActivityId:string|undefined
 private nativeHudJobsId:string|undefined
 private nativeHudTodoId:string|undefined
 private nativeWorkingId:string|undefined
 private nativeWorkingLabelId:string|undefined
 private workingBaseText:string|undefined
 private workingBaseSpans?:{t:string;s?:string}[]
 private workingApplied:string|undefined
 private workingInjected=false
 private workingProgressApplied:string|undefined
 private hudTodoNodes:ViewNode[]=[]
 private hudTodoParent:string|undefined
 private mainTodoSource:string|undefined
 private mainTodoPhases:ChecklistPhase[]|undefined
 private workerHudPlan:PlanStep[]|undefined
 private questionWorkers=new Map<string,string>()
 private toolDisplayHeads=new ToolDisplay(this.mainNodes,ref=>{
  const id=this.questionWorkers.get(ref)??ref
  const worker=this.events.workers().find(w=>w.id===id)
  if(!worker)return
  const name=workerName(worker)
  return name===worker.agent+' worker'||name===worker.id?{fallback:name}:name
 })
 private nativeTrayId:string|undefined
 private lastNativeAgents:NativeAgent[]|undefined=[]
 private nativePeekId:string|undefined
 private doneOverlay?:DoneOverlay
 private providerRows=new WeakMap<ViewNode,Map<string,string>>()
 private suppressedNativePeekId:string|undefined
 private nativeTrayOrderDirty=false
 private lastProviderAt=0
 private overseer?:Snapshot
 private overseerEdit?:OverseerEdit
 private overseerNotice?:{kind:'receipt'|'error';text:string;coordinatorId:string;generation:number}
 private overseerSendToken=0
 private overseerActionToken=0
 private overseerMounted?:ViewNode
 private overseerAnchor:string|null=null
 private remoteApproval?:RemoteApproval
 private remoteApprovalMounted?:ViewNode
 private remoteApprovalAnchor:string|null=null
 private remoteApprovalTimer?:NodeJS.Timeout
 private remoteApprovalPending?:{requestId:string;decision:Decision}
 private hudMounted=false
 private trayAnchor:string|null=null
 private nativeScreens=new Set<string>()
 private layers:ReturnType<typeof overlayLayer>[]=[]
 private nativeDialog=false
 private get topLayer(){
  for(let i=this.layers.length-1;i>=0;i--)if(this.layers[i].visible)return this.layers[i]
 }
 private removeLayer(id:string){
  const index=this.layers.findIndex(layer=>layer.id===id)
  if(index>=0)return this.layers.splice(index,1)[0]
 }
 private get nativeOverlay(){
  const top=this.topLayer
  return top?top.id!==rosterId:this.nativeDialog
 }
 private restoreInputFocus(ops:any[],worker?:string|null){
  if(this.nativeScreens.size)return
  const focus=this.topLayer?.id??(this.nativeDialog?undefined:worker?workerInputId(worker):this.composerInputId)
  if(focus)ops.push(['focus',focus])
 }
 private supportsWorkerScreen=false
 private credits?:number
 private outstandingMain=new Set<number>()
 private blockedChild?:{verb:string;message:any;frames:Buffer[];sessionEnded:boolean}
 private get mainFull(){return this.credits!==undefined&&this.outstandingMain.size>=this.credits}
 private screenSerial=0
 private screen?:WorkerScreen
 private agents:AgentSheet={}
 private paneVisible=true
 private rosterDrain?:{
  sequence?:number;ackedHidden?:boolean;frameHubs:Map<number,Set<string>>;waitingForLayer?:boolean
  hiddenSelection?:string;killConsumed?:boolean
 }
 private rosterDraw?:{
  hubs:Set<string>;ackSequence?:number;selected?:{id:string;forwardedAfter?:number};waitingForLayer?:boolean
  retirement?:{op:string[];picker:ViewNode;index:number}
 }
 private get drainQueued(){return !!this.rosterDrain&&!this.rosterDrain.waitingForLayer&&this.rosterDrain.sequence===undefined}
 private rosterReadOnly(state:AgentSheet){
  return !!this.events.readOnly?.()||state===this.agents&&!!this.rosterDrain
 }
 private donePage?:DonePage
 private get activeWorkerId(){return this.screen?.workerId??this.viewingWorkerId}
 private get activeRoster(){
  const state=this.screen?.agents??this.agents
  return state.selected!==undefined?state:undefined
 }
 private trayFocus=0
 private tray?:ViewNode
 private avatarStylesInstalled=false
 private welcomeBlobs=new Set<string>()
 private fleet:FleetChrome
 tickTape(){
  if(this.fleet.tapeOpen)this.refreshTray()
  if(this.screen?.fleet.tapeOpen){this.screen.dirty=true;this.flushWorkerChat()}
 }
 setAcpWakes(wakes:AcpWakes|undefined){this.acpWakes=wakes}
 setAcpSteering(supported:boolean){
  this.acpSteering=supported
  if(supported)this.acpWakes?.tick()
 }
 acpWakeReady(urgent=false){
  if(this.surfaceKind!=='acp'||this.events.readOnly?.()||!this.events.writeChild)return false
  if(this.acpUserSendPending)return false
  if(this.topLayer||this.nativeDialog||this.nativeScreens.size)return false
  if(!this.composerSeen||!this.composerId||!this.composerInputId||!this.dockVisible(this.composerInputId))return false
  const editor=this.dockNodes.get(this.composerInputId)
  if(!editor||editor.k!=='editor'||editor.props.sendable!==true||editor.props.readonly===true||editor.props.disabled===true)return false
  if(typeof editor.props.text==='string'&&editor.props.text.length)return false
  if(this.mediaDrop.pending||this.composerChipOrder.length||this.composerImages.previewOpen||this.composerImages.busy)return false
  const steer=urgent&&this.acpSteering&&!this.remoteApproval
  if(!steer&&this.nativeWorkingId)return false
  for(const [id,node] of this.dockNodes){
   const role=node.props.role
   if(role==='omp.composer.chips'&&this.dockVisible(id)&&node.children.length)return false
   if(role==='omp.queue'||role==='omp.dock.dialog'&&this.dockVisible(id))return false
   if(steer)continue
   if(role==='omp.working'||role==='omp.composer.stop')return false
   if(node.props.busy===true&&(id===this.composerId||id===this.composerInputId||node.props.composerPart==='composer'||role==='omp.editor'||role==='omp.composer'))return false
  }
  return true
 }
 sendAcpWake(text:string,urgent=false){
  if(!this.acpWakeReady(urgent))throw new Error('ACP wake composer is not ready')
  const frame='\x1b]877;tsp;e;'+JSON.stringify({ev:'send',sf:this.surfaceId,id:this.composerInputId,text})+ST
  this.events.writeChild!(Buffer.from(frame,'utf8').toString('latin1'))
 }
 private observeAcpPrompts(changed:Set<string>,replay:boolean){
  if(this.surfaceKind!=='acp'||replay)return
  for(const root of changed){
   if(!this.mainChildIds.has(root))continue
   const node=this.mainNodes.get(root)
   if(!node||node.role==='omp.changelog'||node.role==='omp.thinking'||node.chatPart==='thought')continue
   if(node.role!=='omp.user'&&node.chatPart!=='prompt')continue
   const text=this.nodeText(root,true)
   if(!text)continue
   this.acpUserSendPending=false
   if(node.acpPromptText===text)continue
   node.acpPromptText=text
   this.acpWakes?.observed(text)
  }
 }
 private viewingWorkerId:string|null=null
 private workerChat:ViewNode[]=[]
 private workerViewIds:string[]=[]
 private workerComposer?:ViewNode
 private workerAsk?:ViewNode
 private composers=new Map<string,WorkerComposer>()
 private review=new WorkerReview(()=>{
  if(this.screen)this.screen.dirty=true
  this.flushWorkerChat()
 },feedback=>{
  const id=this.activeWorkerId
  if(!id||id!==this.workerRequest?.id||this.events.readOnly?.())return
  const state=this.state(id),{text}=state.editor
  state.edit(text.length,text.length,(text?'\n\n':'')+feedback)
  this.renderDraft(id)
 },(id,input)=>this.events.submitPlan?.(id,input)??Promise.resolve(false))
 private workerImages=new WorkerImages()
 private workerRequest?:{id:string;fetching:boolean;dirty:boolean;cwd?:string;view?:WorkerView}
 private workerPinsSent?:{workerId:string;dispatchId:string;surface:string;key:string}
 private workerPinsOpen=false
 private drainingClipboard=false
 private discardClipboard=false
 private oversizedClipboard=false
 private clipboardFragments=0
 private inputTimer?:NodeJS.Timeout
 private pendingView?:WorkerView
 private pendingExit=false
 private inputDecoder=new TextDecoder('utf-8',{ignoreBOM:true})
 private inputBuf=''
 private inputFragments:string[]=[]
 private coordinatorPaste:false|'live'|'queued'=false
 private discardMediaFrame=false
 private localInputPending=false
 private discardLocalInput=false
 private discardPasteStart=0
 private discardPasteEnd:number|undefined
 private fetchedAt:number|undefined
 constructor(private events:TspEvents,private writeInjected:(s:string)=>void,private sessionIdentity?:SessionIdentityTracker,private sourceAgent?:string,emojiPack=loadEmojiPack(),private nativeModeLabel?:string){
  this.emojiPack=emojiPack?.size?emojiPack:undefined
  this.fleet=new FleetChrome(events,()=>this.refreshTray())
  this.markdownDisplay=new MarkdownDisplay(this.emojiPack,this.mainNodes,this.toolCandidates,
   (id,text,stream)=>inlinePages(id,text,this.currentCwd??process.cwd(),this.helloKinds?.has('web')??true,{stream}),
   text=>{
    if(!text.includes('agent://')&&!text.includes('proc://'))return
    const workers=this.events.workers()
    return fleetMentions(text,workers,fleetJobs(workers,this.events.jobs?.()))
  },
  ()=>this.surfaceKind!=='omp'&&providerProfile(this.sourceAgent).id!=='omp',
  node=>this.explicitChartSpecs(node.id))
  const loadThumbnail=this.events.loadThumbnail
  this.workerReadPreviews=new WorkerReadPreviews({
   load:path=>(this.events.loadReadImage??loadReadImagePreview)(path),
   ...(loadThumbnail?{loadThumbnail:(workerId,thumbnail)=>loadThumbnail(workerId,thumbnail)}:{}),
   unavailable:path=>this.mediaToast('Original image changed or unavailable',basename(path)),
   publish:(image,cached)=>{
    const active=this.activeWorkerId
    if(!active||this.workerRequest?.id!==active)return
    this.publishBlob(image,cached,true)
   },
   refresh:()=>this.refreshWorkerReadPreviews(),
   open:path=>this.events.openReadImage?.(path),
  })
 }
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
    if(this.sessionIdentity){
     this.rawOutput=out
     try{this.sessionIdentity.feed(bytes)}finally{this.rawOutput=undefined}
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
   const locals=this.surfaceKind==='acp'?[this.composerImages.localRead,this.mediaDrop.localRead]:[]
   let read=-1,local=''
   if(at!==0)for(const prefix of locals){
    const index=this.outBuf.subarray(0,at<0?undefined:at).indexOf(prefix)
    if(index>=0&&(read<0||index<read)){read=index;local=prefix}
   }
   if(read>=0){
    plain(this.outBuf.subarray(0,read))
    this.outBuf=this.outBuf.subarray(read)
    const end=this.outBuf.indexOf(ST),bel=this.outBuf.indexOf(7)
    if(end<0&&bel<0)break
    const length=bel>=0&&(end<0||bel<end)?bel+1:end+2
    if(local===this.mediaDrop.localRead)this.mediaDrop.childRead(this.outBuf.toString('latin1',0,length))
    this.outBuf=this.outBuf.subarray(length)
    continue
   }
   if(at<0){
    const esc=this.outBuf.lastIndexOf(27)
    const tail=esc<0?'':this.outBuf.toString('latin1',esc)
    const end=tail&&(INPUT_APC.startsWith(tail)||DA1.startsWith(tail)||locals.some(prefix=>prefix.startsWith(tail)))?esc:this.outBuf.length
    plain(this.outBuf.subarray(0,end))
    this.outBuf=this.outBuf.subarray(end)
    break
   }
   if(at>0){plain(this.outBuf.subarray(0,at));this.outBuf=this.outBuf.subarray(at)}
   const end=this.outBuf.indexOf(ST,INPUT_APC.length)
   if(end<0)break
   const frame=this.outBuf.subarray(0,end+2);this.outBuf=this.outBuf.subarray(end+2)
   this.sessionIdentity?.feed(frame)
   this.rewriteOutputFrame(frame,out)
  }
  this.inApc=!!this.activeChunk||!this.blockedChild&&this.outBuf.length>0
  return Buffer.concat(out)
 }
 private flushDecorations(){
  if(this.inApc)return
  for(const frame of this.pendingControlFrames.splice(0)){
   if(typeof frame==='string')this.writeInjected(frame)
   else if(frame.send!==undefined)this.writeInjected(frame.send)
   else{
    this.blobQueries.push(frame.worker?{id:frame.id,worker:true}:{id:frame.id})
    this.writeInjected(apc('q',{q:'blobs',ids:[frame.id]}))
   }
  }
  if(!this.mainFull&&(this.pendingTeardownOps.length||this.pendingInjectedOps.length)){
   this.injectOps([...this.pendingTeardownOps.splice(0),...this.pendingInjectedOps.splice(0)].flat())
  }
  if(this.composerSeen&&!this.avatarStylesInstalled){
   this.avatarStylesInstalled=true
   const css=this.surfaceKind==='acp'?`${avatarCss}\n${handoffCss}\n${acpWelcomeCss}\n${composerEffectsCss}`:`${avatarCss}\n${handoffCss}`
   this.writeInjected(tspOutput('s',{sf:this.surfaceId,name:'orch-avatars',css},'orch-avatars',this.apcLimit))
  }
  this.flushWorkerChat()
  this.flushWidgets()
  this.flushReadPreviews()
  this.flushOverseer()
  this.flushRemoteApproval()
  this.flushRelays()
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
  if(verb!=='f'&&verb!=='o'&&verb!=='x'&&verb!=='q'){out.push(...frames);return}
  let message
  try{message=JSON.parse(payload.toString('utf8'))}catch{out.push(...frames);return}
  if(verb==='q'){
   if(message?.q==='blobs')this.blobQueries.push('child')
   out.push(...frames)
   return
  }
  this.forwardChildFrame(verb,message,frames,sessionEnded,out)
 }
 private forwardChildFrame(verb:string,j:any,frames:Buffer[],sessionEnded:boolean,out:Buffer[]){
  try{
   const restores=verb==='x'&&j.id===this.surfaceId&&j.keep!==false&&(!!this.viewingWorkerId||!!this.agents.picker||!!this.agents.shortcuts?.length||this.pendingTeardownOps.length>0||this.mountedIrc.size>0)
   const mainFrame=verb==='f'&&j.sf===this.surfaceId&&Number.isSafeInteger(j.s)&&Array.isArray(j.ops)
   if(this.mainFull&&(mainFrame||restores)){
    this.blockedChild={verb,message:j,frames,sessionEnded}
    return
   }
   if(verb!=='f'){
    const kind=j.id==='acp'?'acp':j.role==='omp.session'&&typeof j.id==='string'&&j.id?'omp':undefined
    if(verb==='o'&&kind&&j.mode!=='screen'){
     const surfaceChanged=!j.adopt||this.surfaceId!==j.id
     if(surfaceChanged)this.donePage=undefined
     if(surfaceChanged)this.clearWorkerPins()
     if(this.screen){this.screen=undefined;void this.refreshWorkerChat()}
     if(surfaceChanged){
      if(this.mainSeen!==undefined)this.clearIrc()
      this.overseerMounted=undefined;this.overseerAnchor=null
      this.remoteApprovalMounted=undefined;this.remoteApprovalAnchor=null
      this.clearRemoteApproval(false)
      this.cancelSessionInput()
      this.dismissPreview()
      this.layerMounted=false
      this.syncComposerPreview()
      this.resetBlobs()
      this.composerImages.reset();this.resetMediaDrop()
      this.review.reset();this.review.unmount();this.workerImages.reset()
      this.surfaceId=j.id;this.surfaceKind=kind
      this.acpUserSendPending=false
      this.acpDocumentPending=false;this.acpDocumentAwaitingBind=false;this.acpDocumentFreshMain=false;this.acpReceiptMetadataPending=false
      this.avatarStylesInstalled=false;this.mainSeen=false;this.welcomeBlobs.clear()
      this.outToChildS.clear();this.outstandingMain.clear()
      this.pendingInjectedOps.length=0;this.pendingTeardownOps.length=0
      this.questionWorkers.clear()
      this.wakePrompts.clear();this.forgetMainTree('main',[],new Set())
      this.mainChildIds.clear();this.hiddenMainIds.clear();this.rewoundWorkers.clear()
      this.nativeScreens.clear();this.peekRef=null;this.fleet.reset([])
      this.layers=[]
      this.layerMounted=false
      this.syncComposerPreview()
      this.resetInspectorIdentity()
      this.paneVisible=true
      this.rosterDrain=undefined
      this.rosterDraw=undefined
      this.agents={}
      this.resetDock()
      this.publishNativeAgents()
      this.setCoordinatorMode()
     }else{
      this.outToChildS.clear();this.outstandingMain.clear()
      this.remoteApprovalMounted=undefined;this.remoteApprovalAnchor=null
      this.clearRemoteApproval(false)
      if(this.mainChildIds.size||this.mountedWidgets.size||this.mountedIrc.size)this.mainSeen=true
     }
    }else if(verb==='x'&&j.id===this.surfaceId){
     if(!restores)this.clearIrc()
     this.overseerMounted=undefined;this.overseerAnchor=null
     this.remoteApprovalMounted=undefined;this.remoteApprovalAnchor=null
     this.clearRemoteApproval(false)
     const draining=this.rosterDrain?.sequence!==undefined
     this.acpUserSendPending=false
     this.paneVisible=true
     this.rosterDrain=undefined
     this.rosterDraw=undefined
     this.cancelSessionInput()
     this.dismissPreview()
     this.layerMounted=false
     this.syncComposerPreview()
     if(this.donePage)out.push(Buffer.from(apc('x',{id:this.donePage.id})))
     this.donePage=undefined
     this.resetBlobs()
     this.review.reset();this.review.unmount();this.workerImages.reset()
     this.composerImages.reset();this.resetMediaDrop()
     if(this.screen)out.push(Buffer.from(apc('x',{id:this.screen.id})))
     this.screen=undefined
     this.syncWorkerPinDispatch()
     this.workerRequest=undefined;this.pendingView=undefined;this.pendingExit=false
     const hadWorkerPins=this.workerPinsOpen
     if(restores){
      const ops=this.pendingTeardownOps.splice(0).flat()
      this.clearIrc(ops)
      if(this.agents.picker&&!draining)ops.push(['del',rosterId])
      this.agents={shortcuts:this.agents.shortcuts}
      if(this.viewingWorkerId)ops.push(...this.restoreCoordinator())
      for(const node of this.agents.shortcuts??[])ops.push(['del',node.id])
      this.injectOps(ops,out)
     }else{
      this.viewingWorkerId=null;this.workerChat=[];this.workerViewIds=[]
     }
     if(hadWorkerPins)this.notifyWorkerPinsClosed()
     if(this.localInputPending||this.discardLocalInput||this.discardPasteEnd!==undefined){
      this.inputDecoder.decode()
      if(this.discardPasteEnd===undefined&&!PASTE_START.startsWith(this.inputBuf)&&!this.inputBuf.startsWith(PASTE_START)){
       if(!this.discardClipboard){this.inputBuf='';this.inputFragments=[]}
       this.localInputPending=false
      }
      this.discardLocalInput=this.localInputPending
     }
     this.pendingInjectedOps.length=0;this.pendingTeardownOps.length=0
     this.agents={}
     this.resetInspectorIdentity()
     this.layers=[]
     this.layerMounted=false
     this.syncComposerPreview()
     this.fleet.reset([]);this.resetDock();this.mainSeen=false
     this.publishNativeAgents()
     this.setCoordinatorMode()
    }else if(verb==='o'&&j.mode==='screen'){
     this.donePage=undefined
     this.nativeScreens.clear()
     this.nativeScreens.add(j.id)
     if(this.screen)this.clearWorkerPins()
     this.screen=undefined
     this.resetWorkerReadPreviews()
    }else if(verb==='x'&&this.nativeScreens.delete(j.id)&&this.workerRequest)void this.refreshWorkerChat()
    out.push(...frames);this.acpWakes?.tick();return
   }
   if(!mainFrame){out.push(...frames);return}
   const childS=j.s as number
   const assigned=this.nextOutS(childS)
   j.s=assigned
   this.outToChildS.set(assigned,childS)
   if(!sessionEnded){
    this.rewriteRelayOps(j.ops)
    const changedWakes=this.trackChildOps(j.ops,j.replay===true)
    this.observeAcpPrompts(changedWakes,j.replay===true)
    if(this.surfaceKind==='acp'){
     decorateModelPickerOps(j.ops,this.modelUi)
     if(this.modelUi.pill?.text)this.setCoordinatorModel(this.modelUi.pill.text)
     for(const blob of decorateWelcomeLockups(j.ops,this.sourceAgent,this.welcomeBlobs,this.apcLimit))out.push(Buffer.from(blob))
    }
    if(this.pendingTeardownOps.length)j.ops=this.pendingTeardownOps.splice(0).flat().concat(j.ops)
   }
   this.prepareRosterFrame(assigned,j.ops)
   out.push(Buffer.from(tspOutput('f',j,`orch${assigned}`,this.apcLimit)))
   if(!sessionEnded)this.acpWakes?.tick()
  }catch{out.push(...frames)}
 }
 private excludesToolDetection(id:string,tracking=false){
  let news=false
  for(let node:string|undefined=id;node&&node!=='main';node=this.nodeParent.get(node)){
   const tracked=this.mainNodes.get(node)
   if(tracked?.role==='omp.changelog'){
    if(!tracking)return true
    news=true
   }
   if(tracked?.role==='omp.user'||tracked?.chatPart==='prompt'||!news&&this.wakePrompts.has(node))return true
  }
  return false
 }
 private enclosingTool(id:string){
  if(!this.toolCandidates.size||this.excludesToolDetection(id,true))return
  let card:ToolCandidate|undefined
  for(let node:string|undefined=id;node&&node!=='main';node=this.nodeParent.get(node)){
   const tool=this.toolCandidates.get(node)
   if(tool?.kind==='tool'||tool?.delegate||tool?.renderWidget)return tool
   card??=tool
   if(this.mainNodes.get(node)?.role==='omp.changelog')break
  }
  return card
 }
 private trackToolText(id:string,text:string,mode?:'append'|'replace'){
  const tool=this.enclosingTool(id)
  if(!tool||tool.hidden||tool.workerControl||tool.coordinator&&!tool.delegate&&!tool.renderWidget)return
  const input=mode==='append'&&tool.textId===id?tool.text+text:text
  if(mode){tool.text=input.slice(-128);tool.textId=id}
  if(this.surfaceKind==='acp'){
   tool.renderWidget||=/(?:^|[\W_])render_widget\b/.test(input)
  }
  const worker=input.match(/\bworker_id["\\]*\s*[:=]\s*["\\\s]*(w_[a-f0-9]+)\b/)?.[1]
  tool.workerId=worker??tool.workerId??input.match(/\bw_[a-f0-9]{16}\b/)?.[0]
  const widget=input.match(/\bwidget_id["\\]*\s*[:=]\s*["\\\s]*(a_[a-f0-9]+)\b/)?.[1]
  tool.widgetId=widget??tool.widgetId??input.match(/\ba_[a-f0-9]{16}\b/)?.[0]
 }
 private replayToolResult(node:TrackedNode){
  if(node.role==='omp.changelog'||node.role==='omp.user'||node.chatPart==='prompt')return
  if(node.k==='json'&&node.value!==undefined)this.trackToolText(node.id,JSON.stringify(node.value))
  if(node.text)this.trackToolText(node.id,node.text,'replace')
  for(const id of node.children){
   const child=this.mainNodes.get(id)
   if(child)this.replayToolResult(child)
  }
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
   const role=this.mainNodes.get(node)?.role
   if(role==='omp.user.tools'||role==='omp.changelog')return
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
 private wakeCandidate(role:unknown,chatPart:unknown,kind?:string){
  if(role==='omp.changelog')return false
  if(typeof role==='string'&&(role==='omp.assistant'||role.startsWith('omp.assistant.')))return false
  if(this.surfaceKind==='omp'&&role==='omp.custom')return true
  if(typeof chatPart==='string')return chatPart==='prompt'
  return role==='omp.user'||this.surfaceKind!=='omp'&&role!=='omp.assistant'&&kind!=='tool'
 }
 private markAcpDocumentFresh(kind:'main'|'welcome'){
  if(this.surfaceKind!=='acp')return
  if(kind==='welcome'&&this.acpDocumentFreshMain){this.acpDocumentFreshMain=false;return}
  if(kind==='main')this.acpDocumentFreshMain=true
  if(this.acpDocumentPending)return
  if(this.acpDocumentAwaitingBind){this.acpDocumentAwaitingBind=false;return}
  this.acpDocumentPending=true
 }
 private settleAcpDocument(){
  if(this.surfaceKind!=='acp')return
  if(this.acpDocumentPending)for(const tool of this.toolCandidates.values())if(tool.acpReplay)tool.acpReplay=false
  this.acpDocumentPending=false
  this.acpDocumentAwaitingBind=false
  this.acpDocumentFreshMain=false
 }
 private preservedAcpReceiptRoots(){
  if(this.surfaceKind!=='acp'||!this.acpDocumentPending)return
  const roots=new Set<string>()
  for(const [root,prompt] of this.wakePrompts){
   if(!prompt.receipts.length||!this.mainChildIds.has(root)||this.nodeParent.get(root)!=='main')continue
   const source=this.mainNodes.get(root)
   if(!source||(typeof source.role==='string'&&source.role.startsWith('omp.assistant'))||source.chatPart==='reply'||source.chatPart==='thought'||source.k==='tool')continue
   if(source.role==='omp.changelog'||source.role==='omp.user.tools'||source.role==='omp.welcome.block'||source.role==='omp.status-block')continue
   if(!this.wakeCandidate(source.role,source.chatPart,source.k))continue
   if(!prompt.receipts.every(node=>node.id.startsWith('orch.receipt.')||node.id.startsWith('orch.peer.in.')||node.id.startsWith('orch.handoff.')))continue
   roots.add(root)
  }
  return roots.size?roots:undefined
 }
 private dismissToolWake(root:string,id:string){
  const turn=this.mainNodes.get(root)
  const toolTurn=root===id||turn?.k==='col'&&!turn.role
  if(toolTurn&&turn?.role!=='omp.user'&&turn?.chatPart!=='prompt'&&!this.wakePrompts.get(root)?.texts.size)this.wakePrompts.delete(root)
 }
 private rebuildWake(root:string,changed:Set<string>){
  const prompt=this.wakePrompts.get(root)
  if(!prompt)return
  prompt.texts.clear()
  const collect=(id:string)=>{
   const node=this.mainNodes.get(id)
   if(!node||node.role==='omp.changelog'||node.role==='omp.user.tools')return
   if(this.surfaceKind==='acp'&&!prompt.texts.size&&!prompt.receipts.length){
    const tool=this.toolCandidates.get(id)
    if(tool&&(tool.kind==='tool'||tool.delegate||tool.renderWidget))this.dismissToolWake(root,id)
   }
   if(node.text)prompt.texts.set(id,node.text)
   for(const child of node.children)collect(child)
  }
  collect(root)
  changed.add(root)
 }
 private restoreWake(root:string,prompt:WakePrompt,hidden:boolean){
  return ['set',root,prompt.receipts[0]?.p?.chatPart==='prompt'
   ?{hidden,chatPart:this.mainNodes.get(root)?.chatPart??null}:{hidden}]
 }
 private wakeReceiptOps(ops:any[],changed:Set<string>){
  for(const root of changed){
   const prompt=this.wakePrompts.get(root)
   if(!prompt)continue
   const source=this.mainNodes.get(root)
   const eligible=this.wakeCandidate(source?.role,source?.chatPart,source?.k)
   const raw=eligible?[...prompt.texts.values()].join('').trim():''
   const handoff=parseHandoffHeader(raw)
   const receipt=source?.role==='omp.custom'?decodeOmpReceipt(raw):undefined
   prompt.ompReceipt=!!receipt
   const fullText=receipt?receipt.texts.join(ompReceiptDelimiter):raw
   const receipts:ViewNode[]=[]
   const hidden=!!this.activeWorkerId
   if(handoff){const id='orch.handoff.'+root;receipts.push(handoffCardNode(id,handoff,fullText,hidden,!!prompt.expanded?.has(id)))}
   else if(this.surfaceKind!=='omp'||receipt){
    const acp=this.surfaceKind==='acp'
    const blocks=receipt?.encoded?receipt.texts:wakeBlocks(fullText,acp)
    for(const [i,block] of blocks.entries()){
     if(acp&&blocks.length>1&&block.startsWith('[Overseer]')){
      const id='orch.receipt.'+safeKey(root)+'.overseer.'+i
      receipts.push({id,k:'card',p:{role:'omp.user',tone:'user',hidden},c:[md(id+'.body',block)]})
      continue
     }
     const wake=block.match(receiptPattern)
     if(wake){
      if(/\r?\n\r?\n---\r?\n\r?\nAttached \d+ workers?:/.test(block)){receipts.length=0;break}
      const question=wake[2]==='asks'&&wake[3].match(/ Use reply_to_worker\("(q_[\w-]+)", answer\)\.\s*$/)
      if(question)this.questionWorkers.set(question[1],wake[1])
      const worker=this.events.workers().find(w=>w.id===wake[1])
      const id='orch.receipt.'+safeKey(root)+'.'+i
      receipts.push(receiptNode(id,wake,worker,hidden,!!prompt.expanded?.has(id),!!this.events.readOnly?.()))
      continue
     }
     const remote=block.match(remoteReceiptPattern)
     if(remote){
      const id='orch.receipt.'+safeKey(root)+'.'+i
      receipts.push(remoteReceiptNode(id,remote,hidden,!!prompt.expanded?.has(id)))
      continue
     }
     const peer=parsePeerMessageWake(block)
     if(!peer){receipts.length=0;break}
     peer.body=block.slice(0,peerFooterStart(block)).replace(/^[^\r\n]+\r?\n\r?\n/,'')
     receipts.push(peerMessageCardNode('orch.peer.in.'+safeKey(root)+'.'+i,peer,hidden))
    }
   }
   if(receipts.length){
    if(handoff)ops.push(['set',root,{hidden:true,chatPart:'notice'}])
    else if(!prompt.receipts.length||prompt.receipts[0]?.p?.chatPart==='prompt')ops.push(this.restoreWake(root,prompt,true))
    this.hiddenMainIds.add(root)
   }else if(prompt.receipts.length){
    if(!prompt.hidden)this.hiddenMainIds.delete(root)
    ops.push(this.restoreWake(root,prompt,prompt.hidden||hidden))
   }
   updateChildren(ops,'main',prompt.receipts,receipts,root)
   prompt.receipts=receipts
   if(!eligible)this.wakePrompts.delete(root)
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
  if(!node||node.role==='omp.changelog'||node.role==='omp.thinking'||node.chatPart==='thought'||node.role==='omp.user.tools')return ''
  if(skipTools&&node.k==='tool')return ''
  if(!skipTools&&node.k==='json'&&node.value!==undefined)return typeof node.value==='string'?node.value:JSON.stringify(node.value)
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
  if(!node||node.role==='omp.changelog'||node.role==='omp.thinking'||node.chatPart==='thought')return
  if(node.k==='tool'){
   const output=node.children.map(c=>this.nodeText(c,false)).filter(Boolean).join('\n').trim()
   const state:HandoffToolSummary['state']=node.status==='error'||node.status==='failed'||node.status==='err'?'err':node.status==='running'||node.status==='run'?'run':'ok'
   const target=node.target??(node.rawInput?JSON.stringify(node.rawInput):undefined)
   out.push({label:node.title||node.name||'tool',state,target,output:output||undefined})
   return
  }
  for(const child of node.children)this.collectTools(child,out)
 }
 captureTranscript():HandoffTurn[]{
  const turns:HandoffTurn[]=[]
  for(const rootId of this.mainChildIds){
   const root=this.mainNodes.get(rootId)
   if(!root||root.role==='omp.changelog'||root.role==='omp.thinking'||root.role==='omp.welcome.block'||root.role==='omp.status-block'||(root.chatPart&&!['prompt','reply'].includes(root.chatPart)))continue
   const isUser=root.role==='omp.user'||root.chatPart==='prompt'||(this.surfaceKind==='acp'&&this.wakePrompts.has(rootId)&&root.role!=='omp.assistant'&&root.k!=='tool')
   const raw=this.nodeText(rootId,true).trim()
   const decoded=root.role==='omp.custom'?decodeOmpReceipt(raw):undefined
   const text=decoded?decoded.texts.join(ompReceiptDelimiter):raw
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
 private trackMainTree(node:ViewNode,parentId:string,changedWakes:Set<string>,changedReads:Set<string>,ops:any[][],before?:string){
  if(node.id.startsWith('orch.')||(parentId!=='main'&&!this.nodeParent.has(parentId)))return
  this.readPreviews.invalidate()
  this.nodeParent.set(node.id,parentId)
  const p=node.p??{}
  if(node.k==='agent')this.reserveIdentity(p.name)
  this.mainNodes.set(node.id,{
   id:node.id,parentId,k:node.k,blob:p.blob,path:p.path,alt:p.alt,
   value:node.k==='json'?p.value:undefined,rawInput:p.rawInput,command:p.command,
   href:typeof p.href==='string'?p.href:undefined,
   role:typeof p.role==='string'?p.role:undefined,
   chatPart:typeof p.chatPart==='string'?p.chatPart:undefined,
   title:typeof p.title==='string'?p.title:undefined,
   intent:typeof p.intent==='string'?p.intent:undefined,
   target:typeof p.target==='string'?p.target:undefined,
   targetKind:typeof p.targetKind==='string'?p.targetKind:undefined,
   name:typeof p.name==='string'?p.name:undefined,
   key:typeof p.key==='string'&&p.key?p.key:undefined,
   collapsible:p.collapsible===true?true:undefined,
   collapsed:typeof p.collapsed==='boolean'?p.collapsed:undefined,
   ...(node.k==='agent'?{task:typeof p.task==='string'?p.task:undefined,stats:p.stats}:{}),
   status:typeof p.status==='string'?p.status:undefined,
   tone:p.tone,
   spans:p.spans,
   text:nodeContent(p),
   children:[],
  })
  this.linkChild(parentId,node.id,before)
  const {delegate,workerControl,coordinator}=acpToolIdentity(p)
  if(this.surfaceKind==='omp'&&coordinator&&!coordinator.nativeKey&&typeof p.key==='string'&&p.key)coordinator.nativeKey=p.key
  const renderWidget=coordinator?.tool==='render_widget'||isRenderWidgetProps(p)
  const tool=node.k==='tool'||p.role?.startsWith?.('omp.tool.')||p.title==='call_mcp_tool'||delegate||renderWidget
  if(tool&&this.surfaceKind==='acp'){
   const root=this.wakeRoot(node.id)
   if(root)this.dismissToolWake(root,node.id)
  }
  const content=nodeContent(p)
  if(content)this.trackWakeText(node.id,content,changedWakes)
  if((node.k==='card'||tool)&&!this.excludesToolDetection(node.id,true)){
   this.toolCandidates.set(node.id,{id:node.id,parentId,kind:node.k,text:'',delegate,renderWidget,workerControl,coordinator,rawHidden:!!p.hidden,...(this.surfaceKind==='acp'&&this.acpDocumentPending?{acpReplay:true}:{})})
  }
  if(node.p)this.trackToolProps(node.id,node.p)
  this.observeMainTodoNode(node)
  this.markdownDisplay.added(node,ops)
  if(node.k==='tool'&&this.surfaceKind==='acp')changedReads.add(node.id)
  for(const child of node.c??[])this.trackMainTree(child,node.id,changedWakes,changedReads,ops)
 }
 private forgetMainTree(id:string,ops:any[],changedWakes:Set<string>,evicted=false){
  if(id==='main'){
   this.resetTurnActivity()
   this.workerChat=[];this.workerViewIds=[];this.mountedWidgets.clear()
   this.graphKey=''
  }
  const removed=new Set<string>([id])
  for(const node of this.nodeParent.keys()){
   for(let parent=this.nodeParent.get(node);parent;parent=this.nodeParent.get(parent)){
    if(removed.has(parent)){removed.add(node);break}
   }
  }
  for(const node of removed){
   if(node===id)this.markdownDisplay.forget(node,ops,id!=='main')
   else this.markdownDisplay.forget(node,ops,false)
  }
  const topParent=this.nodeParent.get(id)
  if(topParent){
   this.unlinkChild(topParent,id)
   const tool=this.toolCandidates.get(topParent)
   if(tool)tool.receipt=undefined
  }
  if(!evicted&&this.surfaceKind==='omp'&&id!=='main'){
   for(const node of removed){
    const tool=this.toolCandidates.get(node)
    if(tool?.delegate&&tool.workerId&&!tool.hidden&&!this.excludesToolDetection(node))this.rememberOmpAgent(tool,tool.workerId)
   }
  }
  for(const [widgetId,mounted] of this.mountedWidgets){
   if(!removed.has(mounted.parentId)&&(!mounted.toolNodeId||!removed.has(mounted.toolNodeId)))continue
   if(!removed.has(mounted.parentId))ops.push(['del','orch.widget.'+widgetId])
   this.mountedWidgets.delete(widgetId)
   if(id!=='main')this.liveWidgets.delete(widgetId)
  }
  for(const [workerId,agent] of this.inlineAgents){
   const turnRemoved=this.surfaceKind==='omp'&&!!agent.ompTurnId&&removed.has(agent.ompTurnId)
   const removedTool=agent.toolNodeId&&removed.has(agent.toolNodeId)?agent.toolNodeId:null
   if(removedTool&&this.surfaceKind==='omp')agent.ompAnchor=this.ompRoot(removedTool)
   const anchorRemoved=!!agent.ompAnchor&&removed.has(agent.ompAnchor)
   if(!turnRemoved&&!anchorRemoved&&!removed.has(agent.parentId)&&!removedTool&&agent.mounted?.id!==id)continue
   if(!evicted&&this.surfaceKind==='omp'&&id!=='main'&&!turnRemoved){
    if(removedTool)agent.toolNodeId=null
    if(anchorRemoved)agent.ompAnchor=undefined
    continue
   }
   if(agent.mounted&&!removed.has(agent.parentId)&&agent.mounted.id!==id)ops.push(['del',agent.mounted.id])
   this.inlineAgents.delete(workerId)
   if(id!=='main'){this.fallbackWorkers.delete(workerId);this.rewoundWorkers.add(workerId)}
  }
  for(const node of removed){
   const candidate=this.toolCandidates.get(node)
   if(candidate?.row)this.releaseRow(candidate,ops,removed)
   const prompt=this.wakePrompts.get(node)
   if(prompt){
    for(const receipt of prompt.receipts)ops.push(['del',receipt.id])
    this.wakePrompts.delete(node)
   }else this.trackWakeText(node,null,changedWakes)
  }
  if(this.mainTodoSource&&removed.has(this.mainTodoSource)){
   this.mainTodoSource=undefined;this.mainTodoPhases=undefined;this.dirty=true
  }
  this.readPreviews.forget(removed)
  for(const node of removed){
   this.nodeParent.delete(node);this.mainNodes.delete(node);this.toolCandidates.delete(node);this.toolDisplayHeads.delete(node)
  }
 }
 private ompTurnBoundary(id:string){
  const node=this.mainNodes.get(id)
  if(node?.role==='omp.changelog')return false
  return node?.chatPart==='prompt'||node?.chatPart===undefined&&node?.role==='omp.user'
   ||node?.role==='omp.custom'&&!!this.wakePrompts.get(id)?.ompReceipt
 }
 private ompRoot(id:string){
  while(this.nodeParent.has(id)&&this.nodeParent.get(id)!=='main')id=this.nodeParent.get(id)!
  return id
 }
 private ompTurnAt(root?:string){
  let turn:string|undefined
  for(const id of this.mainChildIds){
   if(this.ompTurnBoundary(id))turn=id
   if(id===root)break
  }
  return turn
 }
 private rememberOmpAgent(tool:ToolCandidate,workerId:string){
  const agent=this.inlineAgents.get(workerId)
  if(agent?.toolNodeId)return
  const ompAnchor=this.ompRoot(tool.id)
  this.inlineAgents.set(workerId,{...agent,toolNodeId:tool.id,parentId:'main',ompAnchor,ompTurnId:this.ompTurnAt(ompAnchor)})
 }
 private ompAgentSlot(agent:InlineAgent,roots:string[],turnStarts:number[]){
  if(agent.toolNodeId)agent.ompAnchor=this.ompRoot(agent.toolNodeId)
  if(agent.ompAnchor===null)return 0
  const start=agent.ompTurnId?roots.indexOf(agent.ompTurnId):-1
  const end=turnStarts.find(index=>index>start)??roots.length
  const anchor=agent.ompAnchor?roots.indexOf(agent.ompAnchor):-1
  return anchor>=Math.max(0,start)&&anchor<end?anchor+1:end
 }
 private ompWireAnchor(id?:string){
  if(!id)return null
  return this.wakePrompts.get(id)?.receipts[0]?.id??this.toolCandidates.get(id)?.row?.node.id??this.markdownDisplay.anchor(id)??id
 }
 private releaseRow(tool:ToolCandidate,ops:any[],removed?:Set<string>){
  const mounted=tool.row
  if(!mounted)return
  if(!removed?.has(mounted.parentId))ops.push(['del',mounted.node.id])
  tool.row=undefined
  if(removed?.has(tool.id))return
  if(!tool.rawHidden&&!tool.hidden){
   this.hiddenMainIds.delete(tool.id)
   if(!this.viewingWorkerId||tool.parentId!=='main')ops.push(['set',tool.id,{hidden:false}])
  }
 }
 private applyNativeIdentity(tool:ToolCandidate,call:CoordinatorCall){
  if(!call.nativeKey)return
  const worker=stringField(call.result?.worker_id)||stringField(call.args.worker_id)
  if(tool.delegate&&/^w_[\w-]+$/.test(worker))tool.workerId=worker
  const widget=stringField(call.result?.widget_id)||stringField(call.args.widget_id)
  if(tool.renderWidget&&/^a_[\w-]+$/.test(widget))tool.widgetId=widget
 }
 private coordinatorHasBody({tool,args,result}:CoordinatorCall){
  if(result&&Object.keys(result).length)return true
  switch(tool){
   case 'message_session':return !incompleteArgument(args.message)
   case 'send_to_worker':return !incompleteArgument(args.task)
   case 'reply_to_worker':return !incompleteArgument(args.answer)
   case 'read_worker':case 'stop_worker':return !!stringField(args.worker_id)
   case 'handoff_session':return !!(stringField(args.agent)||stringField(args.brief)||stringField(args.next_step))
   case 'list_agents':return !!(stringField(args.agent)||args.refresh===true)
   case 'read_handoff':return !!stringField(args.handoff_id)
   case 'render_widget':return !!(stringField(args.kind)||stringField(args.title)||stringField(args.summary))
   case 'annotate_chat':return args.action==='clear'||Array.isArray(args.pins)||!!stringField(args.quote)
   case 'list_hosts':return Array.isArray(result?.hosts)||!!stringField(args.toolchains)||args.details===true
   case 'remote_exec':return !!(stringField(args.host)||stringField(args.job_id)||Array.isArray(args.argv)||stringField(result?.job_id))
   case 'remote_job':return !!(stringField(args.action)||stringField(args.job_id)||Array.isArray(result?.jobs)||result?.text!==undefined)
   case 'remote_transfer':return !!(args.source&&typeof args.source==='object'||args.destination&&typeof args.destination==='object'||stringField(result?.transfer_id))
  }
  return false
 }
 private coordinatorCall(tool:ToolCandidate,identity:CoordinatorCall){
  const call=this.toolDisplayHeads.coordinator(tool.id,identity)
  const query=this.events.toolDetail&&toolDetailQuery(call)
  if(!query)return call
  const cache=tool.details??=new Map<string,DetailRequest>()
  const key=JSON.stringify(query)
  const request=cache.get(key)
  if(!request||retryDetail(request,call)){
   const next={pending:true,settled:!!call.settled,result:call.result}
   cache.set(key,next)
   void this.loadToolDetail(tool,query,key,next)
   return call
  }
  const detail=request.value
  if(!detail)return call
  if(query.tool==='omp'){
   const next={...call,args:{...(detail.args as Record<string,unknown>)},result:{...(detail.result as Record<string,unknown>)},authoritative:true}
   this.applyNativeIdentity(tool,next)
   return next
  }
  const args={...call.args}
  for(const [field,value] of Object.entries(detail)){
   if(field==='pins'&&Array.isArray(value)||typeof value==='string'&&incompleteArgument(args[field]))args[field]=value
  }
  const result=query.tool==='message_session'&&detail.to&&typeof detail.to==='object'
   ?{...call.result,to:{...detail.to,...call.result?.to}}:call.result
  return {...call,args,result}
 }
 private async loadToolDetail(tool:ToolCandidate,query:ToolDetailQuery,key:string,request:DetailRequest){
  let detail
  try{detail=await this.events.toolDetail?.(query)}catch{}
  if(tool.evicted||tool.details?.get(key)!==request||this.toolCandidates.get(tool.id)!==tool)return
  if(query.tool==='omp'&&(tool.coordinator?.nativeKey!==query.id||tool.coordinator.tool!==query.name)){
   if(tool.details?.get(key)===request)tool.details.delete(key)
   return
  }
  request.pending=false
  if(query.tool==='omp'){
   const record=detail&&typeof detail==='object'&&!Array.isArray(detail)?detail as Record<string,unknown>:undefined
   const args=record?.args,result=record?.result
   detail=args&&typeof args==='object'&&!Array.isArray(args)&&result&&typeof result==='object'&&!Array.isArray(result)?{args,result} as Record<string,unknown>:undefined
   request.value=detail
   if(!detail){
    if(tool.details?.get(key)===request)tool.details.delete(key)
    return
   }
   tool.receipt=undefined
   const ops=this.inlineAgentOps()
   ops.push(...this.widgetOps())
   this.injectOps(ops)
   return
  }
  if(query.tool==='reply_to_worker'&&!stringField(detail?.answer))detail=undefined
  request.value=detail
  if(!tool.receipt||JSON.stringify(toolDetailQuery(tool.receipt))!==key)return
  if(!detail&&!retryDetail(request,tool.receipt))return
  tool.receipt=undefined
  const ops:any[]=[]
  this.coordinatorRows(ops)
  this.injectOps(ops)
 }
 private coordinatorRows(ops:any[],workers=new Map(this.events.workers().map(w=>[w.id,w]))){
  for(const tool of this.toolCandidates.values()){
   const {id,parentId,coordinator,row:mounted}=tool
   if(!mounted&&(!coordinator||tool.delegate||tool.kind!=='tool'))continue
   if(!this.mainNodes.has(id)||!coordinator||tool.delegate||tool.evicted||this.excludesToolDetection(id)||!this.underMain(id)){
    this.releaseRow(tool,ops)
    continue
   }
   const call=tool.receipt??=this.coordinatorCall(tool,coordinator)
   if(tool.coordinator?.nativeKey)this.applyNativeIdentity(tool,call)
   const tracked=this.mainNodes.get(id)
   const native=!!call.nativeKey||tracked?.collapsible===true||typeof tracked?.collapsed==='boolean'
   if(native&&!call.authoritative&&(call.nativeKey||!this.coordinatorHasBody(call))){
    this.releaseRow(tool,ops)
    continue
   }
   const ref=call.args.worker_id??this.questionWorkers.get(call.args.question_id)??call.result?.worker_id
   const current=workers.get(ref)
   const worker=current?{id:current.id,agent:current.agent,name:workerName(current)}:mounted?.worker?.id===ref?mounted?.worker:undefined
   const widget=tool.widgetId?this.widgets.get(tool.widgetId):undefined
   const hidden=!!this.activeWorkerId||!!tool.rawHidden,open=!!tool.open
   if(mounted&&mounted.call===call&&mounted.widget===widget&&mounted.hidden===hidden&&mounted.open===open&&mounted.native===native&&isDeepStrictEqual(worker,mounted.worker))continue
   const state={call,worker,widget,hidden,open,native}
   const node=coordinatorNode(safeKey(id),state)
   if(!node){
    this.releaseRow(tool,ops)
    continue
   }
   if(mounted&&mounted.node.id===node.id)updateView(ops,mounted.node,node)
   else{
    if(mounted)ops.push(['del',mounted.node.id])
    if(parentId==='main')this.hiddenMainIds.add(id)
    if(!mounted)ops.push(['set',id,{hidden:true}])
    ops.push(['add',node.id,parentId,id,node])
   }
   tool.row={node,parentId,...state}
  }
 }
 private toggleInline(act:string){
  const ops:any[]=[]
  if(act.startsWith('orch.row.toggle=')){
   const tool=this.toolCandidates.get(originalKey(act.slice('orch.row.toggle='.length)))
   if(tool?.row?.node.c?.[0].p?.actions?.click===act){
    tool.open=!tool.open
    this.coordinatorRows(ops)
   }
  }else if(act.startsWith('orch.handoff.toggle=')){
   const id=act.slice('orch.handoff.toggle='.length)
   for(const [root,prompt] of this.wakePrompts){
    if(!prompt.receipts.some(node=>node.id===id))continue
    const expanded=prompt.expanded??=new Set()
    if(!expanded.delete(id))expanded.add(id)
    this.wakeReceiptOps(ops,new Set([root]))
    break
   }
  }else{
   const id=act.slice('orch.receipt.toggle='.length)
   const root=originalKey(id.slice('orch.receipt.'.length,id.lastIndexOf('.')))
   const prompt=this.wakePrompts.get(root)
   if(prompt?.receipts.some(node=>node.id===id)){
    const expanded=prompt.expanded??=new Set()
    if(!expanded.delete(id))expanded.add(id)
    this.wakeReceiptOps(ops,new Set([root]))
   }
  }
  this.injectOps(ops)
 }
 private inlineAgentOps(workers=this.events.workers()){
  const ops:any[]=[],byId=new Map(workers.map(w=>[w.id,w]))
  this.coordinatorRows(ops,byId)
  for(const tool of this.toolCandidates.values()){
   const coordinator=tool.coordinator
   if(!coordinator||tool.evicted||this.excludesToolDetection(tool.id)||!tool.delegate&&!coordinator.nativeKey)continue
   const call=tool.receipt??=this.coordinatorCall(tool,coordinator)
   if(coordinator.nativeKey)this.applyNativeIdentity(tool,call)
  }
  for(const tool of this.toolCandidates.values()){
   const workerId=tool.workerId
   if(!tool.delegate||!workerId||this.excludesToolDetection(tool.id))continue
   if(tool.coordinator&&(tool.receipt??=this.toolDisplayHeads.coordinator(tool.id,tool.coordinator)).failed){
    if(tool.hidden)this.releaseDelegation(tool,ops)
    continue
   }
   if(tool.hidden)continue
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
  const omp=this.surfaceKind==='omp'
  const roots=omp?[...this.mainChildIds]:[]
  if(this.mainSeen&&this.composerSeen)for(const worker of workers){
   if(isLive(worker.status)&&this.fallbackWorkers.has(worker.id)&&!this.inlineAgents.has(worker.id)){
    this.inlineAgents.set(worker.id,{toolNodeId:null,parentId:'main',...(omp?{ompTurnId:this.ompTurnAt(),ompAnchor:roots.at(-1)??null}:{})})
   }
  }
  const agents=[...this.inlineAgents]
  const turnStarts=roots.flatMap((root,index)=>this.ompTurnBoundary(root)?[index]:[])
  const nextCard=new Map<number,{id:string;moved:boolean}>()
  if(omp)agents.reverse()
  for(const [id,agent] of agents){
   const worker=byId.get(id),mounted=agent.mounted,hidden=!!this.activeWorkerId
   const node=worker?inlineAgentNode(displayWorker(worker),mounted?.c?.[1],hidden):mounted&&{...mounted,p:{...mounted.p,hidden}}
   if(!node)continue
   const inline=node.c![1]
   const name=this.identity.assign(worker??{id,name:inline.p!.name})
   if(inline.p!.name!==name){
    node.c=node.c!.slice()
    node.c[1]={...inline,p:{...inline.p,name}}
   }
   let before=agent.toolNodeId
   if(omp){
    const slot=this.ompAgentSlot(agent,roots,turnStarts)
    const after=roots[slot-1],card=nextCard.get(slot)
    before=card?.id??this.ompWireAnchor(roots[slot])
    const moved=!mounted||before!==agent.before||after!==agent.after||!!card?.moved
    if(mounted&&moved)ops.push(['move',node.id,'main',before])
    agent.before=before;agent.after=after
    nextCard.set(slot,{id:node.id,moved})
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
 syncModel(){
  if(this.currentModel)this.events.modelChanged?.(this.currentModel)
 }
 setLiveMode(mode:string|undefined){
  const provider=providerProfile(this.sourceAgent).id
  if(provider==='copilot')mode=copilotModes.find(item=>item.id===mode)?.name??mode
  if(mode&&isGenericProvider(provider)&&matchingModeIds(provider,'auto',[mode]).length)mode='auto'
  this.liveMode=mode
  this.setCoordinatorMode()
 }
 private setCoordinatorMode(mode:NormalizedPermissionMode='ask'){
  if(this.surfaceKind!=='acp'||providerProfile(this.sourceAgent).id==='omp'){this.currentMode=undefined;return}
  if(this.liveMode)mode=modeIdKey(this.liveMode)==='acceptedits'?'accept-edits':handoffMode(this.sourceAgent,this.liveMode)
  if(mode===this.currentMode)return
  this.currentMode=mode
  this.events.modeChanged?.(mode)
 }
 private setCoordinatorModel(raw:string|undefined){
  const model=raw?oneLine(raw):''
  if(!model||placeholderModels.has(model.toLowerCase()))return
  if(model===this.currentModel)return
  this.currentModel=model
  this.events.modelChanged?.(model)
 }
 private dockInside(id:string,root:string|undefined,visible=false){
  if(!root)return false
  for(let node=this.dockNodes.get(id);node&&(!visible||!node.props.hidden);node=this.dockNodes.get(node.parent)){
   if(node.parent===root)return true
  }
  return false
 }
 private dockPillLabel(pill:string,nodes:[string,DockNode][]){
  let label=''
  for(const [id,{props}] of nodes)if(id===pill||this.dockInside(id,pill,true)){
   const text=props.text??(spanText(props.spans)||props.label)
   if(text)label+=(label?' ':'')+text
  }
  return label
 }
 private dockModeLabel(requireText=false){
  const nodes=[...this.dockNodes]
  for(const [pill,node] of nodes){
   if(node.props.role!=='omp.composer.mode'||!this.dockInside(pill,'dock',true))continue
   if(node.children.length===1&&this.dockNodes.get(node.children[0])?.k==='icon')continue
   const label=this.dockPillLabel(pill,nodes)
   if(label||!requireText)return label
  }
 }
 private dockOrder(parent?:string){
  if(parent==='dock')return this.dockChildOrder
  if(parent&&this.dockNodes.get(parent)?.props.role==='omp.composer.chips')return this.composerChipOrder
  if(parent)return this.dockNodes.get(parent)?.children
 }
 private orderDockChild(id:string,parent?:string,before?:string){
  const old=this.dockOrder(this.dockNodes.get(id)?.parent)
  if(old){
   const index=old.indexOf(id)
   if(index>=0)old.splice(index,1)
  }
  const order=this.dockOrder(parent)
  if(!order)return
  const index=before?order.indexOf(before):-1
  if(index<0)order.push(id)
  else order.splice(index,0,id)
 }
 private nextDockSibling(id:string){
  const index=this.dockChildOrder.indexOf(id)
  return index>=0?this.dockChildOrder[index+1]:undefined
 }
 private resetDock(){
  this.nativeDialog=false
  resetModelDecorationState(this.modelUi)
  this.fleet.forgetDock()
  this.dockNodes.clear();this.dockChildOrder=[];this.composerChipOrder=[];this.composerControls.clear()
  this.composerId=undefined;this.composerLineId=undefined;this.composerBarId=undefined;this.composerInputId=undefined
  this.composerDecor=undefined
  this.nativeHudActivityId=undefined;this.nativeHudJobsId=undefined;this.nativeHudTodoId=undefined;this.nativeTrayId=undefined;this.nativePeekId=undefined;this.suppressedNativePeekId=undefined
  this.nativeWorkingId=undefined;this.nativeWorkingLabelId=undefined;this.setWorkingBase();this.workingInjected=false;this.workingProgressApplied=undefined
  this.hudTodoNodes=[];this.hudTodoParent=undefined
  this.composerSeen=false;this.trayActive=false;this.tray=undefined;this.trayAnchor=null
  this.acpUserSendPending=false
  this.nativeTrayOrderDirty=false
  this.doneOverlay=undefined
  this.hudMounted=false;this.workerComposer=undefined
 }
 private observeComposerActivity(id:string,props:DockProps,role=props.role){
   if(role==='omp.working'||props.busy===true&&(id==='dock.composer'||id==='dock.composer.line.input'||id===this.composerId||id===this.composerInputId||
   props.composerPart==='composer'||role==='omp.composer'||role==='omp.editor')){
   this.liveTurnSeen=true
   this.acpUserSendPending=false
   this.settleAcpDocument()
  }
 }
 private trackDockTree(node:ViewNode,parent:string,replay:boolean,before?:string){
  if(node.id.startsWith('orch.')&&!(this.surfaceKind==='acp'&&node.id.startsWith(providerPrefix)))return
  if(node.id!=='dock'){
   if(parent!=='dock'&&!this.dockNodes.has(parent))return
   this.orderDockChild(node.id,parent,before)
   const dock:DockNode={parent,k:node.k,props:{...node.p},children:[]}
   if(!replay)this.observeComposerActivity(node.id,dock.props)
   if(this.surfaceKind==='acp'&&dock.props.role==='omp.tray.card'){
    dock.observedAt=this.lastProviderAt=Math.max(Date.now(),this.lastProviderAt+0.001)
   }
   this.reserveDockIdentity(dock.props)
   this.dockNodes.set(node.id,dock)
   if(this.surfaceKind==='acp')this.composerImages.addedNode(node)
   if(parent===this.nativeTrayId)this.nativeTrayOrderDirty=true
  }
  for(const child of node.c??[])this.trackDockTree(child,node.id,replay)
 }
 private forgetDockTree(id:string){
  if(this.nativeTrayId&&this.dockNodes.get(id)?.parent===this.nativeTrayId)this.nativeTrayOrderDirty=true
  this.orderDockChild(id)
  if(this.dockNodes.get(id)?.props.role==='omp.composer.chips')this.composerChipOrder=[]
  if(!this.dockNodes.delete(id))return
  if(id===this.tray?.id){this.tray=undefined;this.dirty=true}
  if(id===this.suppressedNativePeekId)this.suppressedNativePeekId=undefined
  if(this.doneOverlay?.parent===id)this.doneOverlay.list=undefined
  this.doneOverlay?.props.delete(id)
  if(id===this.composerId)this.workerComposer=undefined
  if(id===this.nativeHudJobsId){this.nativeHudJobsId=undefined;this.fleet.forgetJobs();this.dirty=true}
  if(id===this.hudTodoParent){this.hudTodoNodes=[];this.hudTodoParent=undefined}
  if(id===this.nativeWorkingId){this.nativeWorkingId=undefined;this.workingInjected=false;this.workingApplied=undefined}
  if(id===this.nativeWorkingLabelId){this.nativeWorkingLabelId=undefined;this.setWorkingBase()}
  for(const [child,node] of this.dockNodes)if(node.parent===id)this.forgetDockTree(child)
 }
 private syncComposerDecor(id:string|undefined,ops:any[]){
  const node=id?this.dockNodes.get(id):undefined
  const previous=this.composerDecor
  if(previous&&previous.node!==node){
   if(previous.extra.length&&this.dockNodes.get(previous.id)===previous.node)ops.push(['set',previous.id,{decor:previous.node.props.decor??[]}])
   this.composerDecor=undefined
  }
  if(!id||node?.k!=='editor')return
  const text=node.props.text??''
  if(this.composerDecor?.text===text)return
  const base=node.props.decor??[]
  const extra=composerKeywords(text,base)
  const applied=this.composerDecor?.extra
  if(applied?!isDeepStrictEqual(applied,extra):extra.length){
   const decor=!extra.length?base:base.length?[...base,...extra]:extra
   ops.push(['set',id,{decor}])
  }
  this.composerDecor={id,node,text,extra}
 }
 private discoverDock(hide:Set<string>,ops:any[]){
  const nodes=[...this.dockNodes]
  const findRole=(role:string)=>nodes.find(([,node])=>node.props.role===role)?.[0]
  this.nativeDialog=this.dockVisible(findRole('omp.dock.dialog'))
  const composer=findRole('omp.composer')??(this.dockNodes.has('dock.composer')?'dock.composer':undefined)
   ??nodes.find(([,node])=>node.props.role==='omp.editor'&&this.dockNodes.get(node.parent)?.parent==='dock')?.[1].parent
   ??nodes.find(([,node])=>node.props.role==='omp.editor'&&node.parent==='dock')?.[0]
  if(composer!==this.composerId){
   if(this.workerComposer){
    this.removeWorkerComposer(ops)
    for(const [id,hidden] of this.composerControls)if(this.dockNodes.has(id))ops.push(['set',id,{hidden}])
   }
   this.composerId=composer;this.composerSeen=!!composer;this.dirty=true
  }
  const hud=findRole('omp.hud.activity')
  const jobs=nodes.find(([,node])=>node.parent==='dock'&&node.props.role==='omp.hud.jobs')?.[0]
  if(jobs!==this.nativeHudJobsId){this.nativeHudJobsId=jobs;this.dirty=true}
  const hudTodo=findRole('omp.hud.todo')
  const tray=nodes.find(([,node])=>node.parent==='dock'&&node.props.role==='omp.tray')?.[0]
  const peek=tray?this.dockNodes.get(tray)?.children.find(id=>this.dockNodes.get(id)?.props.role==='omp.tray.peek'):undefined
  if(hud!==this.nativeHudActivityId||hudTodo!==this.nativeHudTodoId||tray!==this.nativeTrayId||peek!==this.nativePeekId||this.nativeTrayOrderDirty){
   this.nativeHudActivityId=hud;this.nativeHudTodoId=hudTodo;this.nativeTrayId=tray;this.nativePeekId=peek;this.dirty=true
  }
  const inside=(id:string,root:string|undefined,visible=false)=>this.dockInside(id,root,visible)
  if(this.surfaceKind==='acp'){
   const working=findRole('omp.working')
   const workingLabel=working?nodes.find(([id,node])=>node.props.role==='omp.working.label'&&inside(id,working))?.[0]:undefined
   if(working!==this.nativeWorkingId){
    this.nativeWorkingId=working
    this.workingInjected=false
    this.workingApplied=undefined
   }
   if(workingLabel!==this.nativeWorkingLabelId){
    this.nativeWorkingLabelId=workingLabel
    this.setWorkingBase(workingLabel?this.dockNodes.get(workingLabel)?.props:undefined)
   }
   this.composerImages.sync(nodes,ops)
   if(!this.liveMode)this.setCoordinatorMode(handoffMode(this.sourceAgent,this.dockModeLabel()??''))
  }
  const modelPill=nodes.find(([id,node])=>id!=='orch.worker.model'&&node.props.role==='omp.composer.model'&&inside(id,'dock',true))?.[0]
  if(modelPill){
   const parts:string[]=[]
   for(const [id,{k,props}] of nodes){
    if(id!==modelPill&&!inside(id,modelPill,true))continue
    if(isIgnoredModelChild(k,props))continue
    let skip=false
    if(id!==modelPill){
     for(let cur=this.dockNodes.get(id);cur&&cur.parent!==modelPill;cur=this.dockNodes.get(cur.parent)){
      if(isIgnoredModelChild(cur.k,cur.props)){skip=true;break}
     }
    }
    if(skip)continue
    const text=props.text??(spanText(props.spans)||props.label)
    if(text)parts.push(text)
   }
   this.setCoordinatorModel(parts.join(' '))
  }
  const control=(role:string,acp:string)=>nodes.find(([id,node])=>(id===acp||node.props.role===role)&&inside(id,composer))?.[0]
  this.composerLineId=control('omp.composer.line','dock.composer.line')
  this.composerBarId=control('omp.composer.bar','dock.composer.bar')
  const editor=(root:string|undefined)=>nodes.find(([id,node])=>node.k==='editor'&&inside(id,root))?.[0]
  const input=editor(this.composerLineId)??editor(composer)
  this.composerInputId=input??(this.surfaceKind==='acp'?'dock.composer.line.input':undefined)
  if(this.surfaceKind==='acp')this.syncComposerDecor(input??composer,ops)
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
 private resetTurnActivity(){
  this.liveTurnSeen=false
  this.mainKeyPrefix=''
  this.submittedImages=undefined
 }
 private observeMainKeys(keys:string){
  const input=keys.startsWith('\x1b')?keys:this.mainKeyPrefix+keys
  this.mainKeyPrefix=''
  if(/(?:^|[^\x1b])[\r\n]/.test(input))return this.submittedPrompt()
  if(!input.startsWith('\x1b'))return
  if(input.length<=128&&/^\x1b(?:\[[\d:;]*|O)?$/.test(input)){
   this.mainKeyPrefix=input
   return
  }
  const sequence=input.match(/^\x1b(?:\[[\d:;]+[u_~]|OM)/)?.[0]
  if(sequence&&workerKeyText(sequence)==='\r')this.submittedPrompt()
 }
 private submittedPrompt(text?:string){
   if(this.surfaceKind!=='acp')return
  const submitted=text??this.dockNodes.get(this.composerInputId??'')?.props.text
  if(typeof submitted==='string'&&localSlashCommand(submitted))return
  this.acpUserSendPending=true
  this.liveTurnSeen=true
  this.submittedImages=undefined
  if(!this.composerChipOrder.length)return
  for(const [id,node] of this.dockNodes){
   const blob=node.props.blob
   if(node.k==='image'&&blob&&this.composerChipOrder.includes(node.parent)&&this.composerImages.blob(blob)){
    (this.submittedImages??=new Map()).set(id,blob)
   }
  }
 }
 private promoteUserImages(ops:any[]){
  const submitted=this.submittedImages
  if(!submitted)return
  if(!this.composerChipOrder.length||this.surfaceKind!=='acp'||this.helloKinds&&!this.helloKinds.has('image'))return
  const turns=ops.filter(([op,,parent,,node])=>op==='add'&&parent==='main'&&node?.p?.role==='omp.user')
  if(turns.length)this.submittedImages=undefined
  if(turns.length!==1)return
  const card:ViewNode=turns[0][4]
  if(card.k!=='card'||!card.c||card.c.some(n=>n.p?.role==='omp.user.images'||n.k==='image'))return
  const badges=card.c.filter(n=>n.k==='badge'&&(n.p?.key==='images'||n.id===card.id+'.images'))
  if(badges.length!==1)return
  const badge=badges[0]
  const count=Number(/^([1-9]\d*) images?$/.exec(badge.p?.text)?.[1])
  if(!count)return
  const chips=this.dockNodes.get(this.composerChipOrder[0])?.parent
  if(!chips||this.dockNodes.get(chips)?.props.role!=='omp.composer.chips'||!this.dockVisible(chips))return
  const pictures=new Map<string,string|undefined>()
  for(const id of this.composerChipOrder){
   const chip=this.dockNodes.get(id)
   if(!chip||chip.parent!==chips)return
   if(chip.k==='card'&&chip.props.role==='omp.composer.chip'&&chip.props.kind==='image')pictures.set(id,undefined)
  }
  if(pictures.size<count)return
  for(const [id,node] of this.dockNodes){
   if(node.k!=='image'||!pictures.has(node.parent))continue
   const blob=node.props.blob
   if(pictures.get(node.parent)||!this.dockVisible(id)||!blob||submitted.get(id)!==blob)return
   pictures.set(node.parent,blob)
  }
  const deleted=new Set<string>()
  let cleared=false
  for(const [op,id,parent] of ops){
   if((id==='main'||id==='dock')&&(op==='add'||op==='del'))return
   if((op==='add'||op==='move')&&(parent===card.id||parent===chips||pictures.has(parent)))return
   if(op==='set'&&(pictures.has(id)||pictures.has(this.dockNodes.get(id)?.parent??'')))return
   if(op==='del')deleted.add(id)
   if(id===chips&&op==='set'&&parent&&'hidden'in parent)cleared=parent.hidden===true
  }
  const images:ViewNode[]=[]
  for(const [id,blob] of pictures){
   if(!blob)return
   const preview=this.composerImages.blob(blob)
   if(preview&&this.nonImagePreviews.has(preview))continue
   if(!cleared&&!deleted.has(chips)&&!deleted.has(id))return
   const key='i'+images.length
   images.push({id:badge.id+'.'+key,k:'image',p:{key,role:'omp.user.image',blob}})
  }
  if(images.length===count)card.c[card.c.indexOf(badge)]=row(badge.id,'omp.user.images',images,{key:badge.p?.key,gap:'xs',wrap:true})
 }
 private trackChildOps(ops:any[],replay:boolean){
   if(this.surfaceKind==='acp'){
    const mainOp=ops.some(([op,id])=>(op==='add'||op==='del')&&id==='main')
    const welcomeOp=ops.some(([op,,parent,,node])=>op==='add'&&parent==='main'&&node?.p?.role==='omp.welcome')
    if(mainOp)this.markAcpDocumentFresh('main')
    if(welcomeOp){this.markAcpDocumentFresh('welcome');this.resetTurnActivity()}
    if(mainOp&&ops.length>1||!mainOp&&!welcomeOp)this.acpDocumentFreshMain=false
   }
  if(!replay)this.promoteUserImages(ops)
  let traySets:{node:DockNode;patch:Record<string,unknown>}[]|undefined
  const hide=new Set<string>(),changedWakes=new Set<string>(),changedReads=new Set<string>()
  const markRead=(id?:string)=>{
   if(this.surfaceKind!=='acp')return
   for(let node=id&&this.mainNodes.get(id);node;node=this.mainNodes.get(node.parentId)){
    if(node.k==='tool'){changedReads.add(node.id);break}
   }
  }
  const add=(id:string,node:ViewNode|undefined,before?:string)=>{
   if(id.startsWith('orch.'))return
   this.orderMainChild(id,before)
   const hidden=!!node?.p?.hidden
   if(hidden)this.hiddenMainIds.add(id)
   else this.hiddenMainIds.delete(id)
   const tracked=node?undefined:this.mainNodes.get(id)
   const {role,chatPart}=node?.p??tracked??{}
   if(this.wakeCandidate(role,chatPart,node?.k??tracked?.k)){
    this.wakePrompts.set(id,{texts:new Map(),receipts:[],hidden})
   }
   hide.add(id)
  }
  const hadDialog=this.nativeDialog
  let providerContentChanged=false
  const nativeTray=this.surfaceKind==='omp'&&this.events.nativeAgents?this.nativeTrayId:undefined
  let agentsChanged=false
  for(const operation of ops.splice(0)){
   const [op,id,parent,value,node]=operation
   if(op==='del'||op==='add'){
    if(id==='main'){this.agents.shortcuts=undefined;this.dirty=true}
    if(id==='layer'){
     this.layerMounted=op==='add'
     this.dismissPreview(ops)
     this.syncComposerPreview()
     if(this.rosterDraw){
      this.rosterDraw.retirement=undefined
      this.rosterDraw.waitingForLayer=op==='del'
     }
     if(this.rosterDrain){
      this.rosterDrain.sequence=undefined
      this.rosterDrain.ackedHidden=false
      this.rosterDrain.frameHubs.clear()
      this.rosterDrain.waitingForLayer=op==='del'
     }
     this.agents={shortcuts:this.agents.shortcuts}
     this.layers=(node?.c??[]).map((child:ViewNode)=>overlayLayer(child.id,child))
    }
   }
   if((op==='add'||op==='move')&&parent==='layer'){
    this.layerMounted=true
    if(id!=='orch.composer.chipPreview')this.dismissPreview(ops)
    this.syncComposerPreview()
    const previous=this.removeLayer(id)
    const layer=op==='move'&&previous?previous:overlayLayer(id,node)
    const before=value?this.layers.findIndex(other=>other.id===value):-1
    this.layers.splice(before<0?this.layers.length:before,0,layer)
   }else if(op==='del'||op==='move')this.removeLayer(id)
   else if(op==='set'&&parent&&('hidden'in parent||'tabs'in parent||'tab'in parent||'actions'in parent)){
    const layer=this.layers.find(layer=>layer.id===id)
    if((id==='layer'||layer)&&parent.hidden===false)this.dismissPreview(ops)
    if(layer&&'hidden'in parent)layer.visible=!parent.hidden
    if(layer&&'tabs'in parent)layer.hub=hasActivityTab(parent.tabs)
    if(layer&&'tab'in parent)layer.activity=parent.tab==='activity'
    if(layer&&'actions'in parent)layer.mutations=hubMutationKeys(parent.actions)
   }
   if(this.agents.selected!==undefined){
    if(this.dockNodes.has(id)||this.dockNodes.has(parent)||node?.k==='agent'||this.mainNodes.get(id)?.k==='agent')this.dirty=true
   }
   const previousParent=op==='del'||op==='move'?this.nodeParent.get(id):undefined
   for(const ref of [previousParent,op==='add'||op==='move'?parent:this.nodeParent.get(id)]){
    const owner=ref&&this.toolCandidates.get(ref)
    if(owner?.coordinator)owner.receipt=undefined
   }
   if(nativeTray&&!agentsChanged){
    if(op==='add'||op==='del'||op==='move'){
     agentsChanged=id==='dock'||this.inNativeTray(id,nativeTray)||op!=='del'&&this.inNativeTray(parent,nativeTray)
    }else if(op==='text'||op==='splice'||op==='set'&&parent&&
     ('role'in parent||'item'in parent||'ref'in parent||'status'in parent||'text'in parent||'spans'in parent||
      'age'in parent&&this.dockNodes.get(id)?.props.age===undefined)){
     agentsChanged=this.inNativeTray(id,nativeTray)
    }
   }
   if(this.doneOverlay){
    const role=op==='add'?node?.p?.role:this.dockNodes.get(id)?.props.role
    if(this.surfaceKind==='acp'&&(role==='omp.tray.name'||role==='omp.tray.doing'||role==='omp.tray.model'))providerContentChanged=true
    if(this.doneOverlay.props.has(id)||role==='omp.tray.peek'||
     op==='set'&&'role'in parent&&(role?.startsWith('omp.tray.done')||parent.role?.startsWith('omp.tray.done'))||
     (op==='add'||op==='del'||op==='move')&&role?.startsWith('omp.tray.'))this.nativeTrayOrderDirty=true
   }
   if(this.screen&&(this.nativeTrayId||node?.p?.role==='omp.tray')&&(id==='dock'||parent==='dock'||this.dockNodes.has(id)||this.dockNodes.has(parent)))this.screen.dirty=true
   if(op==='focus'&&(this.viewingWorkerId||this.agents.selected!==undefined)){
    if(this.topLayer?.id===rosterId&&this.layers.some(layer=>layer.id===id))continue
    if(this.viewingWorkerId&&this.underMain(id))continue
    let field=this.dockNodes.get(id)
    if(field){
     while(field&&field.props.role!=='omp.dock.dialog')field=this.dockNodes.get(field.parent)
     if(!field)continue
    }
   }
   const anchor=(op==='move'||op==='add')&&value?this.toolCandidates.get(value)?.row:undefined
   if(anchor&&anchor.parentId===parent)operation[3]=anchor.node.id
   else if((op==='move'||op==='add')&&value)operation[3]=this.markdownDisplay.anchor(value)??value
   ops.push(operation)
   if(op==='add'){
    if(id==='main'){
     if(this.mainSeen)this.clearIrc()
     this.wakePrompts.clear();changedWakes.clear()
     this.forgetMainTree('main',ops,changedWakes)
     this.mainChildIds.clear();this.hiddenMainIds.clear()
     this.overseerMounted=undefined;this.overseerAnchor=null
     this.remoteApprovalMounted=undefined;this.remoteApprovalAnchor=null
     this.mainSeen=true
     for(const child of node?.c??[]){add(child.id,child);this.trackMainTree(child,'main',changedWakes,changedReads,ops)}
     if(this.viewingWorkerId)this.workerDirty(this.viewingWorkerId)
    }else if(parent==='main')add(id,node,value)
    if(node)this.trackMainTree(node,parent,changedWakes,changedReads,ops,value)
    if(value&&parent!=='main'){
     const root=this.wakeRoot(parent)
     if(root)this.rebuildWake(root,changedWakes)
    }
    markRead(parent)
    if(id==='dock')this.resetDock()
    if(node)this.trackDockTree(node,parent,replay,value)
   }else if(op==='del'){
    markRead(previousParent)
    if(id==='main'){this.clearIrc();this.wakePrompts.clear();changedWakes.clear()}
    if(id==='main'||this.nodeParent.has(id))this.forgetMainTree(id,ops,changedWakes)
    this.mainChildIds.delete(id);this.hiddenMainIds.delete(id);hide.delete(id)
    if(id==='main'){this.mainSeen=false;this.mainChildIds.clear();this.hiddenMainIds.clear();hide.clear();this.overseerMounted=undefined;this.overseerAnchor=null;this.remoteApprovalMounted=undefined;this.remoteApprovalAnchor=null}
    if(id==='dock')this.resetDock()
    else this.forgetDockTree(id)
   }else if(op==='move'){
    const oldWake=this.wakeRoot(id)
    if(this.surfaceKind==='omp'&&previousParent==='main'){
     for(const agent of this.inlineAgents.values())if(agent.after===id)agent.before=undefined
    }
    markRead(previousParent)
    markRead(parent)
    const dockNode=this.dockNodes.get(id)
    if(dockNode){
     if(dockNode.parent===this.nativeTrayId||parent===this.nativeTrayId)this.nativeTrayOrderDirty=true
     this.orderDockChild(id,parent,value)
     if(parent==='dock'){dockNode.parent=parent;this.dirty=true}
     else if(this.dockNodes.has(parent))dockNode.parent=parent
     else{
      if(this.composerDecor&&(this.composerDecor.id===id||this.dockInside(this.composerDecor.id,id)))this.syncComposerDecor(undefined,ops)
      this.forgetDockTree(id)
     }
    }
    const candidate=this.toolCandidates.get(id)
    if(this.nodeParent.has(id)){
     this.readPreviews.invalidate()
     const prevParent=this.nodeParent.get(id)
     if(prevParent)this.unlinkChild(prevParent,id)
     this.nodeParent.set(id,parent)
     const tracked=this.mainNodes.get(id)
     if(tracked)tracked.parentId=parent
     this.linkChild(parent,id,value)

    }
    if(candidate){
     candidate.parentId=parent
     if(candidate.row){
      ops.push(['move',candidate.row.node.id,parent,id])
      candidate.row.parentId=parent
      if(parent==='main')this.hiddenMainIds.add(id)
     }
     const agent=candidate.workerId&&this.inlineAgents.get(candidate.workerId)
     if(this.surfaceKind==='acp'&&agent&&agent.toolNodeId===id){
      agent.parentId=parent
      if(agent.mounted)ops.push(['move',agent.mounted.id,parent,id])
     }
    }
    if(parent==='main'&&!this.mainChildIds.has(id)){
     add(id,undefined,value)
     this.rebuildWake(id,changedWakes)
    }
    else if(parent!=='main'&&this.mainChildIds.delete(id)){
     const prompt=this.wakePrompts.get(id)
     if(prompt)for(const receipt of prompt.receipts)ops.push(['del',receipt.id])
     if(prompt?.receipts.length)ops.push(this.restoreWake(id,prompt,prompt.hidden))
     else if(this.viewingWorkerId)ops.push(['set',id,{hidden:this.hiddenMainIds.has(id)}])
     this.wakePrompts.delete(id)
     this.hiddenMainIds.delete(id);hide.delete(id)
    }else if(parent==='main'){
     this.orderMainChild(id,value)
     for(const receipt of this.wakePrompts.get(id)?.receipts??[])ops.push(['move',receipt.id,'main',id])
    }
    if(oldWake&&oldWake!==id)this.rebuildWake(oldWake,changedWakes)
    const newWake=this.wakeRoot(id)
    if(newWake&&newWake!==id&&newWake!==oldWake)this.rebuildWake(newWake,changedWakes)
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
     if((parent.role??dockNode.props.role)!=='omp.composer.agent'&&('text'in parent||'spans'in parent||'label'in parent)){
      if(!('text'in parent))delete dockNode.props.text
      if(!('spans'in parent))delete dockNode.props.spans
      if(!('label'in parent))delete dockNode.props.label
      if(id===this.nativeWorkingLabelId)this.setWorkingBase(parent)
     }
     if(dockNode.parent===this.nativeTrayId&&['role','status','waiting','ref','count','item','createdAt'].some(key=>key in parent&&parent[key]!==dockNode.props[key as keyof DockProps]))this.nativeTrayOrderDirty=true
     if(this.composerDecor?.node===dockNode&&'decor'in parent)this.composerDecor=undefined
     Object.assign(dockNode.props,parent)
     if(!replay&&('role'in parent||'busy'in parent))this.observeComposerActivity(id,parent,dockNode.props.role)
     this.reserveDockIdentity(dockNode.props)
     if(this.doneOverlay?.props.get(id)===groupedCard){
      if('role'in parent)parent.role=null
      if('hidden'in parent)parent.hidden=true
     }
     if(dockNode.props.role==='omp.composer.chips'&&parent.hidden===true)this.composerChipOrder=[]
     if('hidden'in parent&&this.composerControls.has(id))hide.add(id)
     if(dockNode.parent==='dock'&&dockNode.props.role==='omp.tray'){
      if('peek'in parent&&this.nativePeekId&&(parent.peek===doneRef||this.doneOverlay?.parent))this.nativeTrayOrderDirty=true
      ;(traySets??=[]).push({node:dockNode,patch:parent})
      this.dirty=true
     }else if(dockNode.props.role==='omp.tray.peek'&&this.dockNodes.get(dockNode.parent)?.props.role==='omp.tray'){
      if(this.peekRef&&'hidden'in parent)parent.hidden=true
      this.dirty=true
     }
    }
    const tracked=this.mainNodes.get(id)
    if(tracked){
     if(tracked.k==='json'&&'value'in parent)tracked.value=parent.value
     if('rawInput'in parent)tracked.rawInput=parent.rawInput
     if('command'in parent)tracked.command=parent.command
     if('text'in parent||'lines'in parent||'spans'in parent){
      tracked.text=nodeContent(parent)
      this.trackWakeText(id,tracked.text||null,changedWakes)
     }
     if('spans'in parent)tracked.spans=parent.spans
     if(tracked.k==='image'||tracked.k==='media'||'status'in parent||'role'in parent||'chatPart'in parent)this.readPreviews.invalidate()
     if('blob'in parent)tracked.blob=parent.blob
     if('path'in parent)tracked.path=parent.path
     if('alt'in parent)tracked.alt=parent.alt
     if('href'in parent)tracked.href=typeof parent.href==='string'?parent.href:undefined
     if('title'in parent)tracked.title=typeof parent.title==='string'?parent.title:undefined
     if('intent'in parent)tracked.intent=typeof parent.intent==='string'?parent.intent:undefined
    if('target' in parent)tracked.target=typeof parent.target==='string'?parent.target:undefined
    if('targetKind' in parent)tracked.targetKind=typeof parent.targetKind==='string'?parent.targetKind:undefined
    if('name' in parent)tracked.name=typeof parent.name==='string'?parent.name:undefined
    if('key' in parent)tracked.key=typeof parent.key==='string'&&parent.key?parent.key:undefined
    if('collapsible' in parent)tracked.collapsible=parent.collapsible===true?true:undefined
    if('collapsed' in parent)tracked.collapsed=typeof parent.collapsed==='boolean'?parent.collapsed:undefined
     if(tracked.k==='agent'&&'task'in parent)tracked.task=typeof parent.task==='string'?parent.task:undefined
     if(tracked.k==='agent'&&'stats'in parent)tracked.stats=parent.stats
     if(tracked.k==='agent'&&'name'in parent)this.reserveIdentity(tracked.name)
     if('status'in parent){
      if(!replay&&tracked.k==='tool'&&activeToolStatus(tracked.status)){this.liveTurnSeen=true;this.settleAcpDocument()}
      tracked.status=typeof parent.status==='string'?parent.status:undefined
      if(tracked.k==='tool')markRead(id)
     }
     if('tone'in parent)tracked.tone=parent.tone
     const changelogChanged='role'in parent&&(tracked.role==='omp.changelog')!==(parent.role==='omp.changelog')
     if('role'in parent)tracked.role=typeof parent.role==='string'?parent.role:undefined
     if(changelogChanged&&tracked.role==='omp.changelog')this.removeNewsAnchors(id,ops)
     if('chatPart'in parent)tracked.chatPart=typeof parent.chatPart==='string'?parent.chatPart:undefined
     if(('role'in parent||'chatPart'in parent)&&this.mainChildIds.has(id)){
      if(this.wakePrompts.has(id))changedWakes.add(id)
      else if(this.wakeCandidate(tracked.role,tracked.chatPart,tracked.k)){
       this.wakePrompts.set(id,{texts:new Map(),receipts:[],hidden:this.hiddenMainIds.has(id)})
       this.rebuildWake(id,changedWakes)
      }
     }else if(changelogChanged){
      const root=this.wakeRoot(tracked.parentId)
      if(root)this.rebuildWake(root,changedWakes)
      if(tracked.role!=='omp.changelog'&&this.enclosingTool(tracked.parentId))this.replayToolResult(tracked)
     }
     this.observeMainTodoProps(id,parent)
     if('title'in parent||'target'in parent||'name'in parent||'href'in parent||'path'in parent||'text'in parent||'lines'in parent||'spans'in parent||'role'in parent)markRead(id)
    }
    const candidate=this.toolCandidates.get(id)
    if(candidate){
     if('hidden'in parent)candidate.rawHidden=!!parent.hidden
     if('status' in parent||'tone' in parent)candidate.receipt=undefined
     if(tracked&&('title' in parent||'target' in parent||'name' in parent||'role' in parent||'rawInput' in parent||'targetKind' in parent||'command' in parent||'key' in parent)){
      const previous=candidate.coordinator?.tool
      Object.assign(candidate,acpToolIdentity(tracked))
      if(this.surfaceKind==='omp'&&candidate.coordinator&&!candidate.coordinator.nativeKey&&tracked.key)candidate.coordinator.nativeKey=tracked.key
      candidate.receipt=undefined
      if('key' in parent)candidate.details=undefined
      if(candidate.hidden&&!candidate.delegate)this.releaseDelegation(candidate,ops)
      if(previous!==candidate.coordinator?.tool){
       candidate.open=false
       candidate.renderWidget=candidate.coordinator?.tool==='render_widget'||isRenderWidgetProps(tracked)
       if(candidate.delegate||candidate.renderWidget)this.replayToolResult(tracked)
      }
     }
     candidate.renderWidget||=isRenderWidgetProps(parent)
    }
    this.trackToolProps(id,parent)
    if((candidate?.hidden||candidate?.row)&&'hidden'in parent)ops.push(['set',id,{hidden:true}])
   }else if(op==='text'&&typeof value==='string'){
    const dockNode=this.dockNodes.get(id)
    if(dockNode)dockNode.props.text=parent==='append'?dockText(dockNode.props)+value:value
    if(dockNode)this.reserveDockIdentity(dockNode.props)
    const tracked=this.mainNodes.get(id)
    if(tracked){
     tracked.text=parent==='append'?tracked.text+value:value
     markRead(id)
     this.observeMainTodoText(id)
    }
    this.trackToolText(id,value,parent==='append'?'append':'replace')
    this.trackWakeText(id,value,changedWakes,parent==='append')
   }else if(op==='splice'&&Number.isSafeInteger(parent)&&parent>=0&&Number.isSafeInteger(value)&&value>=0&&typeof node==='string'){
    const splice=(text:string)=>text.slice(0,parent)+node+text.slice(parent+value)
    const dock=this.dockNodes.get(id)?.props
    if(dock){
     const previous=dockText(dock)
     if(dock.role!=='omp.composer.agent'||parent+value<=previous.length)dock.text=splice(previous)
    }
    if(dock)this.reserveDockIdentity(dock)
    const tracked=this.mainNodes.get(id)
    if(tracked){
     tracked.text=splice(tracked.text)
     markRead(id)
     this.observeMainTodoText(id)
     this.trackToolText(id,tracked.text,'replace')
     this.trackWakeText(id,tracked.text,changedWakes)
    }
   }
   if(this.surfaceKind==='acp')this.toolDisplayHeads.normalize(operation,ops,previousParent)
   this.markdownDisplay.update(operation,ops)
   if(this.mainChildIds.has(id)&&(this.toolCandidates.get(id)?.hidden||this.toolCandidates.get(id)?.row))this.hiddenMainIds.add(id)
  }
  this.discoverDock(hide,ops)
  if(this.agents.picker&&(this.nativeOverlay||this.nativeDialog&&!hadDialog))this.retireRoster(ops)
  if(!this.composerChipOrder.length)this.submittedImages=undefined
  if(changedReads.size){
   let names:Map<string,Set<string>>|undefined
   for(const id of changedReads)this.observeReadImageTool(id,replay,()=>{
    names??=this.readPreviews.nativeNames(this.mainChildIds,this.mainNodes,this.currentCwd,changedReads)
    return names.get(id)
   })
  }
  if(this.surfaceKind==='omp'&&this.events.nativeAgents&&(agentsChanged||nativeTray!==this.nativeTrayId))this.publishNativeAgents()
  for(const id of hide)if(this.viewingWorkerId||this.wakePrompts.get(id)?.receipts.length)ops.push(['set',id,{hidden:true}])
  this.wakeReceiptOps(ops,changedWakes)
  if(changedWakes.size)this.toolDisplayHeads.refreshWorkers(ops)
  ops.push(...this.inlineAgentOps(),...this.readPreviewOps(),...this.overseerOps(),...this.remoteApprovalOps())
  this.syncWorkingLabel(ops)
  if(!this.nativeTrayId)return changedWakes
  const native=this.dockNodes.get(this.nativeTrayId)!
  const reconcile=providerContentChanged||(this.tray?.id!==this.nativeTrayId||this.nativeTrayOrderDirty)&&(
   (this.surfaceKind==='omp'||this.tray||this.credits!==undefined)&&this.events.workers().length||
   this.surfaceKind==='acp'&&(this.doneOverlay||native.children.some(id=>this.dockNodes.get(id)?.props.item==='agent'))
  )
  if(reconcile)this.appendTrayOps(ops,true)
  if(traySets){
   const workers=this.events.workers()
   const merged=reconcile?this.tray!.p!:this.mergedTrayProps(native.props,workers,this.nativeCards(native).quiet&&quietWorkers(workers))
   for(const {node,patch} of traySets)if(node===native){
    for(const [key,value] of Object.entries(merged))if(key in patch)patch[key]=value
   }
  }
  return changedWakes
 }
 private dockVisible(id:string|undefined){
  for(let cur=id;cur&&cur!=='dock';){
   const node=this.dockNodes.get(cur)
   if(!node||node.props.hidden)return false
   cur=node.parent
  }
  return !!id
 }
 private jobLabelVisible(text:string,label:string){
  const jobs=this.nativeHudJobsId
  const foreground=this.fleet.jobsEnabled&&(this.composerSeen||this.nativeTrayId)?this.events.jobs?.():undefined
  if(!jobs&&!foreground?.length)return false
  const firstLine=text.trim().split(/\r?\n/,1)[0]
  const nativeName=oneLine(Buffer.byteLength(firstLine)<=240?firstLine:
   new TextDecoder().decode(Buffer.from(firstLine).subarray(0,240),{stream:true}))
  const matches=(raw:string)=>{
   const name=oneLine(raw)
   if(!name)return false
   if(name===label||name===nativeName)return true
   const prefix=name.replace(/(?:…|\.\.\.)$/,'').trimEnd()
   return !!prefix&&prefix!==name&&label.startsWith(prefix)
  }
  if(jobs){
   const visibleName=(id:string):boolean=>{
    const node=this.dockNodes.get(id)
    if(!node||node.props.hidden)return false
    if(node.props.role==='omp.hud.job.name')return matches(nodeContent(node.props)||node.props.label||'')
    return node.children.some(visibleName)
   }
   if(!this.dockVisible(jobs))return false
   if(visibleName(jobs))return true
  }
  return foreground?.filter(isActiveJob).slice(0,3).some(job=>matches(job.label))??false
 }
 private activeWorkingLabel(){
  if(this.surfaceKind!=='acp'||this.viewingWorkerId)return
  const runningWorkers=this.events.workers().filter(w=>w.status==='running')
  let activeTool:TrackedNode|undefined
  for(const node of this.mainNodes.values()){
   if(node.k!=='tool'||(node.status!=='running'&&node.status!=='pending'))continue
   if(runningWorkers.length&&this.toolCandidates.get(node.id)?.delegate&&!this.excludesToolDetection(node.id))continue
   activeTool=node
  }
  const clip=(text:string)=>text.length<=80?text:`${text.slice(0,79).replace(/[\uD800-\uDBFF]$/,'')}…`
  if(activeTool){
   const text=activeTool.intent||[activeTool.title,activeTool.target].filter(Boolean).join(' · ')||activeTool.name||''
   const label=oneLine(text)
   if(label&&!this.jobLabelVisible(text,label))return clip(label)
  }
  if(runningWorkers.length===1){
   const w=runningWorkers[0],doing=w.doing?oneLine(w.doing):''
   return clip(`Waiting for ${w.name}${doing?' · '+doing:''}`)
  }
  if(runningWorkers.length>1)return `Waiting for ${runningWorkers.length} workers`
 }
 private subtreeText(id:string){
  const parts:string[]=[],stack=[id],seen=new Set<string>()
  while(stack.length){
   const cur=stack.pop()!
   if(seen.has(cur))continue
   seen.add(cur)
   const node=this.mainNodes.get(cur)
   if(!node)continue
   if(node.text)parts.push(node.text)
   for(let i=node.children.length-1;i>=0;i--)stack.push(node.children[i])
  }
  return parts.join('\n')
 }
 private activeWorkingProgress(){
  if(this.surfaceKind!=='acp'||this.viewingWorkerId)return
  if(this.helloKinds&&!this.helloKinds.has('progress'))return
  const runningWorkers=this.events.workers().filter(w=>w.status==='running')
  let activeTool:TrackedNode|undefined
  for(const node of this.mainNodes.values()){
   if(node.k!=='tool'||(node.status!=='running'&&node.status!=='pending'))continue
   if(runningWorkers.length&&this.toolCandidates.get(node.id)?.delegate&&!this.excludesToolDetection(node.id))continue
   activeTool=node
  }
  if(activeTool){
   const progress=parseJobProgress(this.subtreeText(activeTool.id))
   if(progress)return progress
  }
  for(const job of this.events.jobs?.()??[]){
   if(!isActiveJob(job))continue
   const progress=parseJobProgress(job.output)
   if(progress)return progress
  }
  if(runningWorkers.length===1){
   const w=runningWorkers[0]
   const job=w.jobs?.find(isActiveJob)
   return parseJobProgress(job?.output??'')??parseJobProgress(w.output??'')
  }
 }
 private syncWorkingProgress(ops:any[],visible:boolean){
  const progress=visible&&this.nativeWorkingId&&this.dockNodes.has(this.nativeWorkingId)?this.activeWorkingProgress():undefined
  if(progress&&this.nativeWorkingId){
   const props={value:progress.fraction,label:progress.label,tone:progress.tone}
   const key=`${progress.percent}:${progress.label}:${progress.tone}`
   if(!this.workingProgressApplied){
    ops.push(['add','orch.working.progress',this.nativeWorkingId,null,{id:'orch.working.progress',k:'progress',p:props}])
    this.workingProgressApplied=key
   }else if(key!==this.workingProgressApplied){
    ops.push(['set','orch.working.progress',props])
    this.workingProgressApplied=key
   }
  }else if(this.workingProgressApplied){
   ops.push(['del','orch.working.progress'])
   this.workingProgressApplied=undefined
  }
 }
 private setWorkingBase(props?:DockProps){
  this.workingApplied=undefined
  this.workingBaseText=props?.text??(spanText(props?.spans)||props?.label||undefined)
  this.workingBaseSpans=Array.isArray(props?.spans)?props.spans:undefined
 }
 private syncWorkingLabel(ops:any[]){
  if(this.surfaceKind!=='acp')return
  const visible=this.dockVisible(this.nativeWorkingId)
  const label=visible?this.activeWorkingLabel():undefined
  if(this.nativeWorkingLabelId&&this.dockNodes.has(this.nativeWorkingLabelId)){
   if(this.workingInjected){
    ops.push(['del','orch.working.label'],['del','orch.working.sep'])
    this.workingInjected=false
   }
   const spans=this.workingBaseSpans
   if(label){
    if(label!==this.workingApplied){
     ops.push(['set',this.nativeWorkingLabelId,spans?{spans:[{t:label,s:spans[0]?.s??'muted'}]}:{text:label}])
     this.workingApplied=label
    }
   }else if(this.workingApplied!==undefined){
    ops.push(['set',this.nativeWorkingLabelId,spans?{spans}:{text:this.workingBaseText??'Working'}])
    this.workingApplied=undefined
   }
   this.syncWorkingProgress(ops,visible)
   return
  }
  if(!this.nativeWorkingId||!this.dockNodes.has(this.nativeWorkingId)){
   this.workingInjected=false
   this.workingApplied=undefined
   this.workingProgressApplied=undefined
   return
  }
  if(label){
   if(!this.workingInjected){
    ops.push(
     ['add','orch.working.sep',this.nativeWorkingId,null,txt('orch.working.sep','omp.working.sep','·')],
     ['add','orch.working.label',this.nativeWorkingId,null,{id:'orch.working.label',k:'shimmer',p:{role:'omp.working.label',text:label}}],
    )
    this.workingInjected=true
    this.workingApplied=label
   }else if(label!==this.workingApplied){
    ops.push(['set','orch.working.label',{text:label}])
    this.workingApplied=label
   }
  }else if(this.workingInjected){
   ops.push(['del','orch.working.label'],['del','orch.working.sep'])
   this.workingInjected=false
   this.workingApplied=undefined
  }
  this.syncWorkingProgress(ops,visible)
 }
 relaySibling(message:WorkerPeerMessage){
  const id=relayPrefix+safeKey(message.id)
  if(this.liveIrc.has(id)||this.mountedIrc.has(id))return
  const delay=10_000-Math.max(0,Date.now()-message.at)
  if(delay<=0)return
  if(this.liveIrc.size===4)this.forgetIrc(this.liveIrc.keys().next().value!)
  const timer=setTimeout(()=>{
   this.liveIrc.delete(id)
   this.flushRelays()
  },delay)
  timer.unref?.()
  this.liveIrc.set(id,{message,timer})
  this.flushRelays()
 }
 private forgetIrc(id:string){
  const entry=this.liveIrc.get(id)
  if(!entry)return
  clearTimeout(entry.timer)
  this.liveIrc.delete(id)
 }
 private clearIrc(ops?:any[]){
  if(ops)for(const id of this.mountedIrc)ops.push(['del',id])
  this.mountedIrc.clear()
  for(const {timer} of this.liveIrc.values())clearTimeout(timer)
  this.liveIrc.clear()
 }
 private flushRelays(){
  if((!this.liveIrc.size&&!this.mountedIrc.size)||!this.mainSeen||this.inApc||this.mainFull)return
  const now=Date.now(),ops:any[]=[]
  for(const [id,{message}] of this.liveIrc)if(now-message.at>=10_000)this.forgetIrc(id)
  for(const id of this.mountedIrc)if(!this.liveIrc.has(id)){
   ops.push(['del',id])
   this.mountedIrc.delete(id)
  }
  for(const [id,{message}] of this.liveIrc){
   if(this.mountedIrc.has(id))continue
   const card=siblingCard(id,message,'relay')
   if(this.activeWorkerId)card.p!.hidden=true
   ops.push(['add',id,'main',null,card])
   this.mountedIrc.add(id)
  }
  if(ops.length)this.injectOps(ops)
 }
 private receiptVisibilityOps(hidden:boolean){
  const ops:any[]=[]
  for(const id of this.mountedIrc)ops.push(['set',id,{hidden}])
  for(const {receipts} of this.wakePrompts.values())for(const receipt of receipts){
   receipt.p!.hidden=hidden
   ops.push(['set',receipt.id,{hidden}])
  }
  return ops
 }
 mountWidget(widget:WidgetSpec){
  const previous=this.widgets.get(widget.id),live=this.liveWidgets.has(widget.id)
  this.liveWidgets.add(widget.id)
  if(previous&&live&&isDeepStrictEqual(previous,widget))return
  this.widgets.set(widget.id,widget)
  this.refreshWidgetRows()
 }
 setWidgets(widgets:WidgetSpec[]){
  this.widgets=new Map(widgets.map(widget=>[widget.id,widget]))
  for(const id of this.liveWidgets)if(!this.widgets.has(id))this.liveWidgets.delete(id)
  this.refreshWidgetRows()
 }
 private workerWidgetFor(workerId:string,widgetId:string,root:string){
  const active=this.screen?this.screen.workerId:this.viewingWorkerId
  if(!workerId||active!==workerId||this.workerRequest?.id!==workerId)return
  const view=this.pendingView??this.workerRequest.view
  const widget=view?.widgets?.find(widget=>widget.id===widgetId&&(widget.workerId??workerId)===workerId)
  if(!widget)return
  const blocks=this.screen?this.screen.chat:this.workerChat
  const rendered=(nodes:ViewNode[]):boolean=>nodes.some(node=>node.id===root||!!node.c&&rendered(node.c))
  return rendered(blocks)?widget:undefined
 }
 private unmountWorkerWidget(root:string){
  if(this.screen?.chat.some(node=>node.id===root))this.screen.chat=this.screen.chat.filter(node=>node.id!==root)
  if(this.workerChat.some(node=>node.id===root))this.workerChat=this.workerChat.filter(node=>node.id!==root)
  this.workerViewIds=this.workerViewIds.filter(id=>id!==root)
 }
 private handleWidgetInput(j:any,screen?:WorkerScreen){
  const id=typeof j.id==='string'?j.id:'',worker=parseWorkerWidgetId(id)
  if(!worker&&!id.startsWith('orch.widget.'))return false
  if(this.discardLocalInput)return true
  const act=String(j.act??j.action??''),ev=j.ev==='act'?'action':j.ev
  if(worker){
   if(!this.workerWidgetFor(worker.workerId,worker.widgetId,worker.root))return true
   if(act==='widget.open'||act.startsWith('widget.open=')){
    if((act==='widget.open'?j.value:act.slice('widget.open='.length))===worker.widgetId)this.events.widgetOpen?.(worker.widgetId)
   }else if(!this.events.readOnly?.()&&workerWidgetEvents.includes(ev)){
    this.events.widgetEvent?.(worker.widgetId,ev,j)
   }
   return true
  }
  const widgetId=id.slice('orch.widget.'.length).split('.')[0]
  const widget=this.widgets.get(widgetId)
  if(screen||this.activeWorkerId||!this.mountedWidgets.has(widgetId)||!widget)return true
  if(act==='widget.open'||act.startsWith('widget.open=')){
   if((act==='widget.open'?j.value:act.slice('widget.open='.length))===widgetId)this.events.widgetOpen?.(widgetId)
  }else if(!this.events.readOnly?.()&&(widget.workerId?workerWidgetEvents:['change','comment','uncomment','action','submit','select']).includes(ev)){
   this.events.widgetEvent?.(widgetId,ev,j)
  }
  return true
 }
 private turnScope(id:string){
  let root=id
  while(this.nodeParent.has(root)&&this.nodeParent.get(root)!=='main')root=this.nodeParent.get(root)!
  if(!this.nodeParent.has(root))return
  let boundary=''
  for(const child of this.mainChildIds){
   if(child===root)break
   const node=this.mainNodes.get(child)
   if(node&&(node.role==='omp.user'||node.chatPart==='prompt'||this.wakePrompts.has(child)&&node.role!=='omp.assistant'))boundary=child
  }
  return boundary
 }
 private chartWidgetSpecs(){
  let charts:Map<string,Record<string,any>>|undefined
  for(const [id,widget] of this.widgets){
   if(widget.kind!=='chart'||!widget.spec||typeof widget.spec!=='object')continue
   if(!widgetNode(widget,this.helloKinds).c?.some(child=>child.k==='chart'))continue
   ;(charts??=new Map()).set(id,widget.spec)
  }
  return charts
 }
 private explicitChartSpecs(nodeId:string){
  const charts=this.chartWidgetSpecs()
  if(!charts)return []
  const scope=this.turnScope(nodeId)
  if(scope===undefined)return []
  const specs:Record<string,any>[]=[],seen=new Set<string>()
  for(const tool of this.toolCandidates.values()){
   if(!tool.renderWidget||!tool.widgetId||tool.workerControl||seen.has(tool.widgetId)||!this.mainNodes.has(tool.id)||this.excludesToolDetection(tool.id))continue
   const spec=charts.get(tool.widgetId)
   if(!spec||this.turnScope(tool.id)!==scope)continue
   seen.add(tool.widgetId)
   specs.push(spec)
  }
  return specs
 }
 private refreshGraphTables(ops:any[][]){
  const eligible=this.chartWidgetSpecs()
  const revisionFor=(spec:Record<string,any>)=>{
   let revision=this.chartRevisions.get(spec)
   if(revision===undefined){revision=this.nextChartRevision++;this.chartRevisions.set(spec,revision)}
   return revision
  }
  const charts:[string,number,string|null,string][]=[]
  if(eligible)for(const [id,mounted] of this.mountedWidgets){
   if(!mounted.toolNodeId)continue
   const spec=eligible.get(id)
   if(!spec)continue
   charts.push([id,revisionFor(spec),mounted.toolNodeId,this.turnScope(mounted.toolNodeId)??''])
  }
  charts.sort((left,right)=>left[0]<right[0]?-1:left[0]>right[0]?1:0)
  const explicit:[string,number,string,string][]=[]
  if(eligible)for(const tool of this.toolCandidates.values()){
   if(!tool.renderWidget||!tool.widgetId||tool.workerControl||!this.mainNodes.has(tool.id)||this.excludesToolDetection(tool.id))continue
   const spec=eligible.get(tool.widgetId)
   if(!spec)continue
   explicit.push([tool.widgetId,revisionFor(spec),tool.id,this.turnScope(tool.id)??''])
  }
  explicit.sort((left,right)=>left[0]<right[0]?-1:left[0]>right[0]?1:left[2]<right[2]?-1:left[2]>right[2]?1:0)
  const key=JSON.stringify([process.env.TERN_ORCH_AUTOGRAPH??'',charts,explicit])
  if(key===this.graphKey)return
  const initial=!this.graphKey
  this.graphKey=key
  if(initial&&!charts.length&&!explicit.length)return
  if(this.markdownDisplay.hasTables)this.markdownDisplay.refreshTables(ops)
 }
 private refreshWidgetRows(){
  const ops:any[]=[]
  this.coordinatorRows(ops)
  this.injectOps(ops)
  this.flushWidgets()
 }
 private releaseDelegation(tool:ToolCandidate,ops:any[]){
  const {id,workerId}=tool
  if(workerId){
   const agent=this.inlineAgents.get(workerId)
   if(agent?.toolNodeId===id){
    if(agent.mounted)ops.push(['del',agent.mounted.id])
    this.inlineAgents.delete(workerId)
   }
  }
  if(tool.hidden){
   tool.hidden=false
   if(!tool.rawHidden){
    this.hiddenMainIds.delete(id)
    if(!this.viewingWorkerId||!this.mainChildIds.has(id))ops.push(['set',id,{hidden:false}])
   }
  }
 }
 private removeNewsAnchors(id:string,ops:any[]){
  const tool=this.toolCandidates.get(id)
  if(tool){
   this.releaseDelegation(tool,ops)
   if(tool.widgetId&&this.mountedWidgets.get(tool.widgetId)?.toolNodeId===id){
    ops.push(['del','orch.widget.'+tool.widgetId])
    this.mountedWidgets.delete(tool.widgetId)
   }
  }
  for(const child of this.mainNodes.get(id)?.children??[])this.removeNewsAnchors(child,ops)
 }
 private widgetAnchorFor(widgetId:string,preferredToolId?:string|null):MountedWidget|undefined{
  const match=(tool:ToolCandidate|undefined):MountedWidget|undefined=>{
   if(!tool||!tool.renderWidget||tool.workerControl||tool.widgetId!==widgetId||!this.mainNodes.has(tool.id)||this.excludesToolDetection(tool.id))return
   const parentId=tool.parentId
   const siblings=parentId==='main'?[...this.mainChildIds]:this.mainNodes.get(parentId)?.children??[]
   const index=siblings.indexOf(tool.id)
   if(index<0)return
   const next=siblings[index+1]
   return {toolNodeId:tool.id,parentId,before:this.toolCandidates.get(next)?.row?.node.id??next??null}
  }
  if(preferredToolId){
   const kept=match(this.toolCandidates.get(preferredToolId))
   if(kept)return kept
  }
  for(const tool of this.toolCandidates.values()){
   const matched=match(tool)
   if(matched)return matched
  }
 }
 private widgetOps(){
  const ops:any[]=[],hidden=!!this.activeWorkerId
  for(const id of [...this.mountedWidgets.keys()]){
   if(!this.widgets.has(id)){
    ops.push(['del','orch.widget.'+id])
    this.mountedWidgets.delete(id)
    this.liveWidgets.delete(id)
   }else if(this.widgetsHidden!==hidden)ops.push(['set','orch.widget.'+id,{hidden}])
  }
  this.widgetsHidden=hidden
  if(this.mainSeen&&!hidden)for(const [id,widget] of this.widgets){
   const mounted=this.mountedWidgets.get(id)
   const anchor=this.widgetAnchorFor(id,mounted?.toolNodeId)
   if(mounted){
    const previous=mounted.widget
    if(previous&&!isDeepStrictEqual(previous,widget)){
     updateView(ops,widgetNode(previous,this.helloKinds),widgetNode(widget,this.helloKinds))
    }
    mounted.widget=widget
    if(anchor&&(mounted.toolNodeId!==anchor.toolNodeId||mounted.parentId!==anchor.parentId||mounted.before!==anchor.before)){
     ops.push(['move','orch.widget.'+id,anchor.parentId,anchor.before])
     this.mountedWidgets.set(id,{...anchor,widget})
    }
    continue
   }
   if(!anchor&&!this.liveWidgets.has(id)&&!widget.promoted)continue
   const target:MountedWidget={...(anchor??{toolNodeId:null,parentId:'main',before:null}),widget}
   const node=widgetNode(widget,this.helloKinds)
   ops.push(['add',node.id,target.parentId,target.before,node])
   this.mountedWidgets.set(id,target)
  }
  this.refreshGraphTables(ops)
  return ops
 }
 private flushWidgets(){
  if(this.mainSeen&&!this.mainFull&&!this.inApc)this.injectOps(this.widgetOps())
 }

 private observeReadImageTool(id:string,replay:boolean,nativeNames:()=>Set<string>|undefined){
  if(this.surfaceKind!=='acp')return
  const tracked=this.mainNodes.get(id)
  if(tracked?.k!=='tool')return
  if(replay)tracked.replayedRead=true
  else if(activeToolStatus(tracked.status)){
   this.liveTurnSeen=true
   tracked.replayedRead=false
  }else tracked.replayedRead??=!this.liveTurnSeen&&!!tracked.status
  const paths=tracked.replayedRead?[]:extractReadMediaPaths(tracked,this.currentCwd,this.mainNodes,nativeNames,key=>this.readPreviews.hasPath(id,key))
  this.readPreviews.observe(id,paths,this.events.loadReadImage??loadReadImagePreview,loaded=>{
   if(loaded&&(loaded.kind==='blob'||loaded.kind==='svg'))this.publishBlob(loaded,loaded.cachedInBlobDir)
   this.flushDecorations()
  })
 }
 private writeChild(data:string){
  if(!this.events.writeChild)return
  if(this.coordinatorPaste==='live')this.childWrites.push(data)
  else if(!this.appendToInput?.(data))this.events.writeChild(data)
 }
 private mediaToast(text:string,sub?:string){
  if(!this.composerSeen||this.helloKinds&&!this.helloKinds.has('toast'))return
  if(this.screen){
   const ops:any[]=this.screenToastId?[['del',this.screenToastId]]:[]
   const id=this.screenToastId='orch.screen.toast.'+(++this.mediaToastSerial)
   ops.push(['add',id,'dock',null,{id,k:'toast',p:{text,...(sub?{sub}:{}),tone:'warning'}}])
   this.screenToastOps.push(...ops)
   this.screen.dirty=true
   this.flushWorkerChat()
   return
  }
  const ops:any[]=this.mediaToastId?[['del',this.mediaToastId]]:[]
  const id=this.mediaToastId='orch.media.toast.'+(++this.mediaToastSerial)
  ops.push(['add',id,'dock',null,{id,k:'toast',p:{text,...(sub?{sub}:{}),tone:'warning'}}])
  this.injectOps(ops)
 }
 resetMediaDrop(){
  this.discardPendingClipboard()
  if(this.mediaDrop.pending&&this.inputBuf&&!this.localInputPending&&!this.drainingClipboard)this.discardMediaFrame=true
  this.mediaDrop.reset()
  this.childWrites.length=0
  this.mediaToastId=undefined
 }
 private retireBlobQueries(all:boolean){
  for(const [i,query] of this.blobQueries.entries()){
   if(typeof query!=='string'&&(all||!this.liveBlob(query.id)))this.blobQueries[i]='stale'
  }
  if(all)this.pendingControlFrames.length=0
  else this.pendingControlFrames=this.pendingControlFrames.filter(frame=>typeof frame==='string'||frame.send!==undefined||this.liveBlob(frame.id))
 }
 private resetWorkerReadPreviews(){
  this.workerBlobGeneration++
  this.workerReadPreviews.reset()
  this.workerReadExpanded.clear()
  this.workerReadKeys.clear()
  this.workerReadShows.clear()
  this.workerReadOpens.clear()
  this.pendingWorkerBlobs.clear()
  const dropped:string[]=[]
  this.pendingControlFrames=this.pendingControlFrames.filter(frame=>{
   if(typeof frame==='string'||!frame.worker)return true
   if(frame.send!==undefined)dropped.push(frame.id)
   return false
  })
  for(const id of dropped)this.sentBlobs.delete(id)
  this.retireBlobQueries(false)
  for(const query of this.blobQueries)if(typeof query!=='string'&&query.worker&&this.liveBlob(query.id))delete query.worker
  for(const frame of this.pendingControlFrames)if(typeof frame!=='string'&&frame.send===undefined&&frame.worker&&this.liveBlob(frame.id))delete frame.worker
 }
 private refreshWorkerReadPreviews(){
  const request=this.workerRequest,active=this.activeWorkerId
  if(!request?.view||!active||request.id!==active)return
  if(this.screen&&this.screen.workerId!==active)return
  if(this.donePage||this.nativeScreens.size)return
  this.pendingView=request.view
  if(this.screen)this.screen.dirty=true
  this.flushWorkerChat()
  if(this.pendingControlFrames.length)this.flushDecorations()
 }
 private workerReadPreviewsFor(workerId:string){
  if(this.helloKinds&&!this.helloKinds.has('image'))return undefined
  this.workerReadPreviews.begin(workerId)
  return this.workerReadPreviews
 }
 private workerReadSurface(j:any,screen?:WorkerScreen){
  const mounted=this.screen
  if(mounted){
   const onScreen=screen??(j.sf===mounted.id?mounted:undefined)
   if(onScreen!==mounted||mounted.workerId!==this.workerRequest?.id)return false
  }else{
   if(!this.viewingWorkerId||this.viewingWorkerId!==this.workerRequest?.id||!this.workerComposer)return false
   if(j.sf!==undefined&&j.sf!==this.surfaceId)return false
  }
  return !this.donePage&&!this.nativeScreens.size
 }
 private handleWorkerReadAction(act:string,j:any,screen?:WorkerScreen){
  const name=act.split('=',1)[0]
  if(name!=='orch.read.show'&&name!=='orch.read.open')return false
  if(!this.workerReadSurface(j,screen))return true
  const value=act.length>name.length?act.slice(name.length+1):typeof j.value==='string'?j.value:''
  if(!value)return true
  const mounted=name==='orch.read.show'?this.workerReadShows:this.workerReadOpens
  if(mounted.get(String(j.id??''))!==value)return true
  const normalized=name+'='+value
  if(name==='orch.read.show')this.workerReadExpanded.add(value)
  if(!this.workerReadPreviews.handle(normalized)){
   if(name==='orch.read.show')this.workerReadExpanded.delete(value)
   return true
  }
  return true
 }
 private handleWorkerReadToggle(j:any,screen?:WorkerScreen){
  if(typeof j.id!=='string'||!j.id||typeof j.collapsed!=='boolean')return false
  if(!this.workerReadSurface(j,screen))return false
  if(j.collapsed){
   if(this.workerReadExpanded.delete(j.id))return true
   return this.workerReadKeys.has(j.id)
  }
  this.workerReadExpanded.add(j.id)
  if(!this.workerReadPreviews.handle('orch.read.show='+j.id)&&!this.workerReadKeys.has(j.id)){
   this.workerReadExpanded.delete(j.id)
   return false
  }
  return true
 }
 private syncWorkerReadBlocks(blocks:ViewNode[]){
  const keys=new Set<string>(),shows=new Map<string,string>(),opens=new Map<string,string>()
  const walk=(nodes:ViewNode[])=>{
   for(const node of nodes){
    const click=node.p?.actions?.click
    if(typeof click==='string'){
     if(click.startsWith('orch.read.show='))shows.set(node.id,click.slice('orch.read.show='.length))
     else if(click.startsWith('orch.read.open='))opens.set(node.id,click.slice('orch.read.open='.length))
    }
    const c=node.c
    if(c){
     if(this.workerReadExpanded.has(node.id)||c.some(child=>child.id===node.id+'.readShow'||child.id===node.id+'.readImages')){
      keys.add(node.id)
      if(this.workerReadExpanded.has(node.id)&&node.p?.collapsible)node.p.collapsed=false
     }
     walk(c)
    }
   }
  }
  walk(blocks)
  this.workerReadKeys=keys
  this.workerReadShows=shows
  this.workerReadOpens=opens
 }
 private resetBlobs(){
  this.resetTurnActivity()
  this.workerBlobGeneration++
  this.pendingWorkerBlobs.clear()
  this.retireBlobQueries(true)
  this.sentBlobs.clear()
  this.workerReadPreviews.reset()
  this.workerReadExpanded.clear()
  this.workerReadKeys.clear()
  this.workerReadShows.clear()
  this.workerReadOpens.clear()
  return this.readPreviews.reset()
 }
 private markBlobSent(id:string){
  this.sentBlobs.add(id)
  this.pendingWorkerBlobs.delete(id)
  this.readPreviews.releaseBlob(id)
 }
 private publishBlob({id,bytes,mime}:StagedBlob,cached:boolean,worker=false){
  if(this.sentBlobs.has(id)){
   if(worker)this.pendingWorkerBlobs.delete(id)
   return this.readPreviews.releaseBlob(id)
  }
  if(worker&&this.pendingWorkerBlobs.get(id)?.reading)return
  const matches=(query:string|{id:string})=>typeof query!=='string'&&query.id===id
  const existing=this.blobQueries.find(matches)??this.pendingControlFrames.find(matches)
  if(existing){
   if(typeof existing!=='string'&&!worker)delete existing.worker
   if(worker)this.pendingWorkerBlobs.set(id,cached?{id,mime,staged:true}:{id,mime,bytes})
   return
  }
  if(cached){
   if(worker)this.pendingWorkerBlobs.set(id,{id,mime,staged:true})
   this.pendingControlFrames.push(worker?{id,worker:true}:{id})
  }else if(worker){
   this.pendingControlFrames.push({id,send:tspBlob(bytes,mime,this.apcLimit),worker:true})
   this.markBlobSent(id)
  }else{
   this.pendingControlFrames.push(tspBlob(bytes,mime,this.apcLimit))
   this.markBlobSent(id)
  }
 }
 private relayTarget(blob:string){
  const original=this.relay?.original(blob)
  if(!original)return this.relayIds.get(blob)
  this.relayIds.set(blob,{id:original.id,width:original.width,height:original.height})
  return original
 }
 private rewriteRelayNode(node:any){
  const p=node?.p
  if(!p||typeof p.blob!=='string')return
  const target=this.relayTarget(p.blob)
  if(!target)return
  p.blob=target.id;p.w=target.width;p.h=target.height
 }
 private rewriteRelayTree(node:any){
  this.rewriteRelayNode(node)
  if(Array.isArray(node?.c))for(const child of node.c)this.rewriteRelayTree(child)
 }
 private rewriteRelayOps(ops:any[]){
  if(this.surfaceKind!=='acp'||!this.relay&&!this.relayIds.size)return
  for(const operation of ops){
   const [op,,patch,,node]=operation
   if((op==='add'||op==='move')&&node)this.rewriteRelayTree(node)
   else if(op==='set'&&patch&&typeof patch.blob==='string'){
    const target=this.relayTarget(patch.blob)
    if(target){patch.blob=target.id;patch.w=target.width;patch.h=target.height}
   }
  }
 }
 private readStagedWorkerBlob(id:string,pending:PendingWorkerBlob){
  const blobDir=process.env.TERN_BLOB_DIR
  if(!blobDir||pending.reading)return
  if(!/^[a-f0-9]{64}$/.test(id)){
   this.pendingWorkerBlobs.delete(id)
   return
  }
  pending.reading=true
  const generation=this.workerBlobGeneration,active=this.activeWorkerId
  void readFile(join(blobDir,id)).then(bytes=>{
   if(generation!==this.workerBlobGeneration||this.pendingWorkerBlobs.get(id)!==pending)return
   if(!bytes.byteLength||bytes.byteLength>MAX_BLOB_BYTES||createHash('sha256').update(bytes).digest('hex')!==id){
    this.pendingWorkerBlobs.delete(id)
    return
   }
   if(this.activeWorkerId!==active){
    this.pendingWorkerBlobs.delete(id)
    return
   }
   this.pendingControlFrames.push({id,send:tspBlob(bytes,pending.mime,this.apcLimit),worker:true})
   this.markBlobSent(id)
   this.flushDecorations()
  },()=>{
   if(generation===this.workerBlobGeneration&&this.pendingWorkerBlobs.get(id)===pending)this.pendingWorkerBlobs.delete(id)
  })
 }
 private liveBlob(id:string){
  const original=this.relay?.original(id)??this.relay?.originalById(id)
  if(original){
   if(id!==original.id)this.relayIds.set(id,{id:original.id,width:original.width,height:original.height})
   return original
  }
  if(this.relayIds.has(id))return
  const image=this.composerImages.blob(id)
  if(image)return image
  const preview=this.readPreviews.blob(id)
  if(preview)return preview
  return this.pendingWorkerBlobs.get(id)
 }
 private readPreviewOps(){
  return this.readPreviews.sync(this.mainChildIds,this.mainNodes,this.currentCwd,!!this.viewingWorkerId,
   this.helloKinds,updateView)
 }
 private flushReadPreviews(){
  if(this.mainSeen&&!this.mainFull&&!this.inApc)this.injectOps(this.readPreviewOps())
 }
 private retireRoster(ops:any[],queued=false){
  const {picker,shortcuts}=this.agents
  this.agents={shortcuts}
  if(picker&&!queued){
   if(this.rosterDrain?.sequence!==undefined){
    this.agents.picker=emptyRoster()
    updateView(ops,picker,this.agents.picker)
    return
   }
   const op=['del',rosterId]
   if(this.rosterDraw?.ackSequence!==undefined)this.rosterDraw.retirement={op,picker,index:this.layers.findIndex(layer=>layer.id===rosterId)}
   ops.push(op)
  }
  this.removeLayer(rosterId)
 }
 private drawableHubs(){
  return new Set(this.layers.filter(layer=>layer.picker&&layer.hub&&!layer.activity).map(layer=>layer.id))
 }
 private prepareRosterFrame(sequence:number,ops:any[]){
  if(this.rosterDraw?.retirement&&ops.includes(this.rosterDraw.retirement.op))this.rosterDraw.retirement=undefined
  const drain=this.rosterDrain
  if(!drain||drain.waitingForLayer)return
  if(drain.sequence===undefined){
   if(this.agents.picker){
    if(!ops.some(([op,id])=>id===rosterId&&(op==='add'||op==='set')))return
   }else{
    const picker=emptyRoster()
    ops.push(['add',rosterId,'layer',null,picker])
    this.agents.picker=picker
    this.layers.push(overlayLayer(rosterId,picker))
   }
   drain.sequence=sequence
  }
  drain.frameHubs.set(sequence,this.drawableHubs())
 }
 private acknowledgeRosterFrame(sequence:number){
  const drain=this.rosterDrain
  if(drain?.sequence===undefined||sequence<drain.sequence)return
  if(!this.paneVisible){
   drain.ackedHidden=true
   for(const s of drain.frameHubs.keys())if(s<=sequence)drain.frameHubs.delete(s)
   return
  }
  this.finishRosterDraw(drain.frameHubs.get(sequence)??this.drawableHubs())
 }
 private finishRosterDraw(hubs:Set<string>){
  const drain=this.rosterDrain
  if(drain?.sequence===undefined)return
  this.rosterDrain=undefined
  if(drain.ackedHidden&&this.agents.selected===undefined)hubs.delete(rosterId)
  this.rosterDraw=drain.killConsumed||!hubs.size?undefined:{hubs,ackSequence:drain.ackedHidden?undefined:drain.sequence}
  if(this.agents.picker&&this.agents.selected===undefined){
   const restore=this.topLayer?.id===rosterId
   const ops:any[]=[]
   this.retireRoster(ops)
   if(restore)this.restoreInputFocus(ops,this.viewingWorkerId)
   this.pendingTeardownOps.push(ops)
  }else if(this.agents.picker)this.dirty=true
 }
 private hideRosterDraw(){
  const draw=this.rosterDraw
  if(!draw)return
  this.rosterDraw=undefined
  if(draw.ackSequence===undefined)return
  if(draw.retirement){
   const {op,picker,index}=draw.retirement
   for(const queue of [this.pendingTeardownOps,this.pendingInjectedOps]){
    for(const group of queue){
     const at=group.indexOf(op)
     if(at>=0)group.splice(at,1)
    }
   }
   const empty=emptyRoster(),ops:any[]=[]
   updateView(ops,picker,empty)
   if(ops.length)this.pendingTeardownOps.push(ops)
   this.agents.picker=empty
   this.layers.splice(index<0?this.layers.length:index,0,overlayLayer(rosterId,empty))
  }
  this.rosterDrain={frameHubs:new Map(),waitingForLayer:draw.waitingForLayer}
  if(this.agents.picker){
   this.rosterDrain.sequence=draw.ackSequence
   this.rosterDrain.ackedHidden=true
  }else this.injectOps([])
 }
 private consumeRosterDraw(event:{id:string;ev:string;act?:string;action?:string}){
  const action=event.ev==='action'||event.ev==='act'?event.act??event.action:undefined
  const drain=this.rosterDrain
  if(!this.paneVisible&&drain?.sequence!==undefined){
   if(event.ev==='select'&&this.drawableHubs().has(event.id))drain.hiddenSelection=event.id
   if(action==='kill'&&drain.hiddenSelection!==undefined&&drain.hiddenSelection===event.id){
    drain.killConsumed=true
    return true
   }
  }
  const draw=this.rosterDraw
  if(!draw)return false
  if(action==='view'&&draw.hubs.has(event.id))return false
  if(event.ev==='select'&&!draw.selected&&draw.hubs.has(event.id)){
   const local=event.id===rosterId||this.rosterReadOnly(this.agents)
   draw.selected={id:event.id,forwardedAfter:local?undefined:this.outS}
   return local
  }
  if(!action&&!['select','activate','edit','send','submit'].includes(event.ev))return false
  this.rosterDraw=undefined
  return action==='kill'&&(draw.selected?draw.selected.id===event.id:draw.ackSequence!==undefined&&draw.hubs.has(event.id))
 }
 private injectOps(ops:any[],out=this.activeChunk?undefined:this.rawOutput){
  if(this.composerImages.previewOpen&&ops.some(([op,id,parent])=>(op==='add'||op==='move')&&parent==='layer'&&id!=='orch.composer.chipPreview')){
   const close:any[]=[]
   this.composerImages.dismissPreview(close)
   if(close.length)ops=[...close,...ops]
  }
  if(!ops.length&&!(this.drainQueued&&!this.agents.picker&&this.agents.selected===undefined))return
  if(this.mainFull||(this.inApc||this.activeChunk)&&!out)this.pendingInjectedOps.push(ops)
  else{
   const s=this.nextOutS()
   this.prepareRosterFrame(s,ops)
   const frame=tspOutput('f',{sf:this.surfaceId,s,ops},`orch${s}`,this.apcLimit)
   if(out)out.push(Buffer.from(frame))
   else this.writeInjected(frame)
  }
 }
 private resetTranscriptNodes(ops:any[],restore:boolean,preserved?:Set<string>,keep?:ReadonlySet<string>){
  const retained=new Set<string>()
  if(keep)for(const id of keep)if(this.mainNodes.has(id))retained.add(id)
  for(const [root,prompt] of this.wakePrompts){
   if(this.surfaceKind==='omp'&&prompt.receipts[0]?.p?.chatPart==='prompt'){
    retained.add(root)
    continue
   }
   if(preserved?.has(root)){
    retained.add(root)
    continue
   }
   for(const receipt of prompt.receipts)ops.push(['del',receipt.id])
   if(prompt.receipts.length){
    if(!prompt.hidden)this.hiddenMainIds.delete(root)
    ops.push(this.restoreWake(root,prompt,prompt.hidden))
   }
   this.wakePrompts.delete(root)
  }
  if(restore)ops.push(...this.receiptVisibilityOps(false))
  if(!retained.size){
   this.nodeParent.clear();this.mainNodes.clear()
   this.markdownDisplay.reset()
   this.graphKey=''
   this.markSignature=undefined
   return
  }
  for(const id of retained)for(const child of this.mainNodes.get(id)?.children??[])retained.add(child)
  for(const id of this.nodeParent.keys())if(!retained.has(id)){
   this.markdownDisplay.forget(id,[],false)
   this.nodeParent.delete(id);this.mainNodes.delete(id);this.toolDisplayHeads.delete(id)
  }
 }
 close(){this.clearIrc();this.clearWorkerPins();this.clearRemoteApprovalTimer();this.remoteApprovalPending=undefined;this.composerImages.close()}
 resetSession(transcript=true){
  this.cancelSessionInput()
  const remoteApprovalCardId=this.remoteApprovalMounted?.id
  this.remoteApprovalMounted=undefined;this.remoteApprovalAnchor=null
  this.clearRemoteApproval(false)
  this.acpUserSendPending=false
  this.composerChipOrder=[]
  const preservedRoots=transcript?this.preservedAcpReceiptRoots():undefined
  const freshDocument=this.surfaceKind==='acp'&&!!this.sessionIdentity&&this.acpDocumentPending
  const replayTools=freshDocument?[...this.toolCandidates.values()].filter(tool=>tool.acpReplay&&!tool.evicted&&this.underMain(tool.id)):[]
  const replayAdoption=this.surfaceKind==='acp'&&(!!preservedRoots||!!replayTools.length)
  const replayToolIds=new Set(replayTools.map(tool=>tool.id))
  const replayAgents=new Map(replayAdoption?[...this.inlineAgents].filter(([,agent])=>!!agent.toolNodeId&&replayToolIds.has(agent.toolNodeId)):[])
  if(this.surfaceKind==='acp'&&transcript){
   this.acpSteering=false
   this.acpDocumentAwaitingBind=!this.acpDocumentPending
   this.acpDocumentPending=false
   this.acpDocumentFreshMain=false
  }
  if(transcript&&this.lastNativeAgents?.length)this.lastNativeAgents=undefined
  if(transcript&&this.surfaceKind!=='omp'){
   if(this.activeChunk)this.activeChunk.sessionEnded=true
   if(this.blockedChild)this.blockedChild.sessionEnded=true
  }
  this.closeDonePage(false)
  this.closeWorkerScreen()
  this.clearWorkerPins()
  this.review.reset()
  this.workerRequest=undefined;this.pendingView=undefined;this.pendingExit=false;this.workerHudPlan=undefined
  this.resetWorkerReadPreviews()
  for(const composer of this.composers.values())composer.dispose()
  this.composers.clear()
  this.workerImages=new WorkerImages()
  this.inputDecoder.decode()
  this.discardLocalInput=this.localInputPending
  const queuedPicker=this.pendingInjectedOps.some(group=>group.some(([op,id])=>op==='add'&&id===rosterId))
  this.pendingInjectedOps.length=0
  const ops:any[]=[]
  if(this.overseerMounted){ops.push(['del',OVERSEER_CARD_ID]);this.overseerMounted=undefined;this.overseerAnchor=null}
  this.overseer=undefined;this.overseerEdit=undefined;this.overseerNotice=undefined;this.overseerSendToken++;this.overseerActionToken++
  if(remoteApprovalCardId)ops.push(['del',remoteApprovalCardId])
  this.clearIrc(ops)
  this.dismissPreview(ops)
  this.retireRoster(ops,queuedPicker)
  for(const node of this.agents.shortcuts??[])ops.push(['del',node.id])
  this.agents.shortcuts=undefined
  this.clearWorkerChat(ops)
  this.review.draw(ops,true,updateView,'')
  if(this.workerComposer){
   this.removeWorkerComposer(ops)
   for(const [id,hidden] of this.composerControls)ops.push(['set',id,{hidden}])
   this.restoreInputFocus(ops)
  }
  const restoreReceipts=!!this.viewingWorkerId
  if(this.viewingWorkerId){
   for(const id of this.mainChildIds)ops.push(['set',id,{hidden:this.hiddenMainIds.has(id)}])
   if(!transcript)ops.push(...this.receiptVisibilityOps(false))
  }
  this.viewingWorkerId=null;this.workerComposer=undefined
  if(transcript){
   for(const tool of this.toolCandidates.values()){
    if(replayToolIds.has(tool.id))continue
    this.releaseRow(tool,ops)
    if(tool.delegate&&tool.hidden)this.releaseDelegation(tool,ops)
   }
  }else this.coordinatorRows(ops)
  for(const tool of this.toolCandidates.values()){
   tool.details=undefined
   tool.receipt=undefined
   if(replayToolIds.has(tool.id))tool.acpReplay=false
  }
  if(transcript){
   this.composerImages.reset(ops);this.resetMediaDrop()
   this.widgets.clear()
   this.liveWidgets.clear()
   ops.push(...this.resetBlobs())
  }
  ops.push(...this.widgetOps(),...this.readPreviewOps())
  this.fleet.reset(ops,transcript)
  this.peekRef=null;this.trayFocus=0
  this.fetchedAt=undefined
  if(transcript){this.fallbackWorkers.clear();this.rewoundWorkers.clear()}
  for(const [workerId,agent] of this.inlineAgents){
   if(replayAgents.has(workerId))continue
   if(agent.mounted)ops.push(['del',agent.mounted.id])
   agent.mounted=undefined
  }
  if(transcript){
   this.currentCwd=undefined;this.osc7Pending=''
   if(replayAdoption){
    for(const tool of [...this.toolCandidates.values()])if(!replayToolIds.has(tool.id)){this.toolCandidates.delete(tool.id);this.toolDisplayHeads.delete(tool.id)}
    for(const workerId of [...this.inlineAgents.keys()])if(!replayAgents.has(workerId))this.inlineAgents.delete(workerId)
   }else{
    this.inlineAgents.clear();this.toolCandidates.clear();this.toolDisplayHeads.clear()
   }
   if(preservedRoots?.size){
    const kept=new Map<string,string>()
    for(const root of preservedRoots)for(const text of this.wakePrompts.get(root)?.texts.values()??[])
     for(const match of text.matchAll(/Use reply_to_worker\("(q_[\w-]+)", answer\)\./g)){
      const worker=this.questionWorkers.get(match[1])
      if(worker)kept.set(match[1],worker)
     }
    this.questionWorkers.clear()
    for(const [question,worker] of kept)this.questionWorkers.set(question,worker)
   }else this.questionWorkers.clear()
   this.mainTodoSource=undefined;this.mainTodoPhases=undefined
   // Tern can replay main before emitting the session marker. Only document ops retire its mounted roots.
   let keep:Set<string>|undefined
   if(replayToolIds.size){
    keep=new Set()
    for(const id of replayToolIds)for(let cur:string|undefined=id;cur&&cur!=='main';cur=this.nodeParent.get(cur))keep.add(cur)
   }
   this.resetTranscriptNodes(ops,restoreReceipts,preservedRoots,keep)
   if(this.surfaceKind==='acp')this.acpReceiptMetadataPending=!!preservedRoots?.size
   this.resetInspectorIdentity()
   for(const node of this.mainNodes.values())if(node.k==='agent')this.reserveIdentity(node.name)
   for(const {props} of this.dockNodes.values())this.reserveDockIdentity(props)
  }
  if(this.composerSeen||this.nativeTrayId)ops.push(...this.trayOps([]))
  if(!ops.length&&!this.drainQueued)return
  if(this.mainFull||this.activeChunk||this.inApc&&!this.rawOutput)this.pendingTeardownOps.push(ops)
  else this.injectOps(ops)
 }
 workersUpdated(paneKnown=true){
  const workers=this.events.workers()
  this.fleet.validate()
  this.acpReceiptMetadataPending=false
  if(paneKnown){
   const present=new Set(workers.map(w=>w.id))
   if((this.peekRef===doneRef||this.screen?.peek===doneRef)&&(this.doneOverlay||workers.some(w=>!w.waiting&&(w.status==='done'||w.status==='stopped'))))present.add(doneRef)
   if(this.peekRef&&!present.has(this.peekRef))this.peekRef=null
   if(this.screen?.peek&&!present.has(this.screen.peek))this.screen.peek=null
   for(const id of this.fallbackWorkers)if(!present.has(id))this.fallbackWorkers.delete(id)
   for(const id of this.rewoundWorkers)if(!present.has(id))this.rewoundWorkers.delete(id)
   for(const worker of workers){
    if(!this.rewoundWorkers.has(worker.id)&&isLive(worker.status))this.fallbackWorkers.add(worker.id)
   }
  }
  this.fetchedAt=Date.now()
  const requested=this.workerRequest?.id
  if(this.screen)this.screen.dirty=true
  if(requested&&!workers.some(w=>w.id===requested)){this.exitWorkerChat();this.refreshTray()}
  else{this.flushWorkerChat();this.refreshTray();if(requested)void this.refreshWorkerChat()}
 }
 refreshTray(){this.dirty=true;this.flushTray()}
 private flushTray(){
  const dockReady=this.composerSeen||!!this.nativeTrayId
  if(this.inApc||this.mainFull||(!this.dirty&&(!dockReady||this.trayActive)))return
  const ops=this.inlineAgentOps()
  this.appendTrayOps(ops,dockReady)
  this.injectOps(ops)
 }
 private markKey(){
  const workers=this.events.workers()
  const jobs=this.events.jobs?.()??[]
  return JSON.stringify([
   workers.map(worker=>[worker.id,worker.name,worker.status,(worker.jobs??[]).map(job=>[job.id,job.sessionId,job.kind,job.label,jobDisplayStatus(job)])]),
   jobs.map(job=>[job.id,job.sessionId,job.kind,job.label,jobDisplayStatus(job),(job as BackgroundJob&{ref?:string}).ref]),
  ])
 }
 private refreshMarks(ops:any[][]){
  if(!this.markdownDisplay.hasCandidates){this.markSignature=undefined;return}
  const key=this.markdownDisplay.candidateKey+'\0'+this.markKey()
  if(key===this.markSignature)return
  this.markSignature=key
  this.markdownDisplay.refreshAll(ops)
 }
 private refreshWebCapability(){
  const ops:any[][]=[]
  this.markdownDisplay.refreshPages(ops)
  if(ops.length)this.injectOps(ops)
  const view=this.workerRequest?.view
  if(view){
   this.pendingView=view
   this.flushWorkerChat()
  }else if(this.workerRequest)void this.refreshWorkerChat()
 }
 setOverseer(snapshot?:Snapshot|null){
  if(!snapshot||snapshot.state==='off'){
   this.overseer=undefined;this.overseerEdit=undefined;this.overseerNotice=undefined;this.overseerSendToken++;this.overseerActionToken++
   this.flushOverseer();return
  }
  const previous=this.overseer
  if(previous&&(previous.coordinatorId!==snapshot.coordinatorId||previous.generation!==snapshot.generation)){
   this.overseerEdit=undefined
   this.overseerNotice=undefined
   this.overseerSendToken++
   this.overseerActionToken++
  }
  this.overseer=snapshot
  if(this.overseerNotice&&(this.overseerNotice.coordinatorId!==snapshot.coordinatorId||this.overseerNotice.generation!==snapshot.generation))this.overseerNotice=undefined
  if(this.overseerEdit&&!this.overseerEdit.sending){
   const decision=this.overseerDecision(this.overseerEdit.decisionId)
   if((decision&&!isActiveOverseerDecision(decision))||overseerPaused(snapshot)){
    if(this.overseerEdit.error)this.overseerNotice={kind:'error',text:this.overseerEdit.error,coordinatorId:snapshot.coordinatorId,generation:snapshot.generation}
    this.overseerEdit=undefined
    this.overseerSendToken++
   }
  }
  this.flushOverseer()
 }
 private clearOverseerEdit(){
  this.overseerEdit=undefined
  this.overseerSendToken++
 }
 private setOverseerActionError(message:string){
  const snapshot=this.overseer
  if(snapshot)this.overseerNotice={kind:'error',text:message,coordinatorId:snapshot.coordinatorId,generation:snapshot.generation}
 }
 private overseerDecision(id:string){
  const snapshot=this.overseer
  if(!snapshot||typeof id!=='string'||!id)return
  return (snapshot.history??[]).find(decision=>decision?.id===id&&decision.coordinatorId===snapshot.coordinatorId&&decision.generation===snapshot.generation)
 }
 private overseerActionDecision(id:string){
  const snapshot=this.overseer
  if(!snapshot||this.events.readOnly?.()||overseerPaused(snapshot))return
  const decision=this.overseerDecision(id)
  return decision&&isActiveOverseerDecision(decision)?decision:undefined
 }
 private overseerEditTarget(id:string){
  const snapshot=this.overseer
  if(!snapshot||this.events.readOnly?.()||overseerPaused(snapshot)||typeof id!=='string'||!id)return
  const decision=this.overseerDecision(id)
  if(decision)return isActiveOverseerDecision(decision)?decision.id:undefined
  return id
 }
 private overseerCard(){
  if(!this.overseer||this.overseer.state==='off')return
  const edit=this.overseerEdit,notice=this.overseerNotice
  return overseerCardNode(this.overseer,{
   readOnly:!!this.events.readOnly?.(),editing:edit?.decisionId,editingPaged:!!edit&&!this.overseerDecision(edit.decisionId),draft:edit?.editor.text,cursor:edit?.editor.cursor,
   sending:edit?.sending===true,
   error:edit?.error??(notice?.kind==='error'?notice.text:undefined),
   receipt:notice?.kind==='receipt'?notice.text:undefined,
   hidden:!!this.activeWorkerId||!!this.screen,
  })
 }
 private overseerOps(){
  const ops:any[]=[]
  if(!this.mainSeen&&!this.composerSeen)return ops
  const desired=this.overseerCard()
  if(!desired){
   if(this.overseerMounted){ops.push(['del',OVERSEER_CARD_ID]);this.overseerMounted=undefined;this.overseerAnchor=null}
   return ops
  }
  const mounted=this.overseerMounted
  if(mounted&&mounted.id===desired.id){
   updateView(ops,mounted,desired)
   this.overseerMounted=desired
   const last=[...this.mainChildIds].at(-1)??null
   if(this.overseerAnchor!==last){ops.push(['move',OVERSEER_CARD_ID,'main',null]);this.overseerAnchor=last}
  }else{
   if(mounted)ops.push(['del',OVERSEER_CARD_ID])
   ops.push(['add',OVERSEER_CARD_ID,'main',null,desired])
   this.overseerMounted=desired
   this.overseerAnchor=[...this.mainChildIds].at(-1)??null
  }
  return ops
 }
 private flushOverseer(){
  if((!this.mainSeen&&!this.composerSeen)||this.mainFull)return
  const ops=this.overseerOps()
  if(ops.length)this.injectOps(ops)
 }
 private sendOverseerEdit(){
  const edit=this.overseerEdit
  if(!edit||edit.sending||this.events.readOnly?.())return
  const decisionId=this.overseerEditTarget(edit.decisionId)
  if(!decisionId){this.clearOverseerEdit();this.flushOverseer();return}
  const text=edit.editor.text.trim()
  if(!text){edit.error='Advice text is required';this.flushOverseer();return}
  const callback=this.events.overseerAction
  if(!callback){edit.error='Overseer action unavailable';this.flushOverseer();return}
  const snapshot=this.overseer
  if(!snapshot)return
  const coordinatorId=snapshot.coordinatorId,generation=snapshot.generation
  const token=++this.overseerSendToken
  this.overseerActionToken++
  edit.token=token
  edit.sending=true
  edit.error=undefined
  this.overseerNotice=undefined
  this.flushOverseer()
  let outcome:unknown
  try{outcome=callback('send',{id:decisionId,text})}
  catch(error){this.finishOverseerSend(edit,token,coordinatorId,generation,{ok:false,error:overseerError(error)});return}
  if(outcome&&typeof (outcome as PromiseLike<unknown>).then==='function'){
   void Promise.resolve(outcome).then(
    result=>this.finishOverseerSend(edit,token,coordinatorId,generation,result),
    error=>this.finishOverseerSend(edit,token,coordinatorId,generation,{ok:false,error:overseerError(error)}),
   )
  }else this.finishOverseerSend(edit,token,coordinatorId,generation,outcome)
 }
 private finishOverseerSend(edit:OverseerEdit,token:number,coordinatorId:string,generation:number,value:unknown){
  if(this.overseerEdit!==edit||edit.token!==token)return
  const current=this.overseer
  if(!current||current.coordinatorId!==coordinatorId||current.generation!==generation)return
  const result=parseOverseerAction(value)
  if(result.ok){
   const snapshot=result.snapshot
   if(snapshot)this.setOverseer(snapshot)
   if(this.overseerEdit===edit&&edit.token===token){
    const receipt=result.delivery??overseerReceipt(snapshot,edit.decisionId)
    this.overseerEdit=undefined
    this.overseerSendToken++
    this.overseerNotice=receipt?{kind:'receipt',text:receipt,coordinatorId,generation}:undefined
   }
   this.flushOverseer()
   return
  }
  const message=result.error
  if(this.overseerEditTarget(edit.decisionId)){
   edit.sending=false
   edit.error=message
  }else{
   this.overseerEdit=undefined
   this.overseerSendToken++
   this.overseerNotice={kind:'error',text:message,coordinatorId,generation}
  }
  this.flushOverseer()
 }
 private runOverseerAction(action:'pause'|'resume'|'review'|'dismiss',input?:{id?:string}){
  const snapshot=this.overseer
  if(!snapshot||this.events.readOnly?.())return
  if(action==='review'&&overseerPaused(snapshot))return
  const callback=this.events.overseerAction
  const coordinatorId=snapshot.coordinatorId,generation=snapshot.generation
  const token=++this.overseerActionToken
  this.overseerNotice=undefined
  if(!callback){this.setOverseerActionError('Overseer action unavailable');this.flushOverseer();return}
  let outcome:unknown
  try{outcome=callback(action,input)}
  catch(error){this.finishOverseerAction(action,token,input?.id,coordinatorId,generation,{ok:false,error:overseerError(error)});return}
  if(outcome&&typeof (outcome as PromiseLike<unknown>).then==='function'){
   void Promise.resolve(outcome).then(
    result=>this.finishOverseerAction(action,token,input?.id,coordinatorId,generation,result),
    error=>this.finishOverseerAction(action,token,input?.id,coordinatorId,generation,{ok:false,error:overseerError(error)}),
   )
  }else this.finishOverseerAction(action,token,input?.id,coordinatorId,generation,outcome)
 }
 private finishOverseerAction(action:'pause'|'resume'|'review'|'dismiss',token:number,decisionId:string|undefined,coordinatorId:string,generation:number,value:unknown){
  if(token!==this.overseerActionToken)return
  const current=this.overseer
  if(!current||current.coordinatorId!==coordinatorId||current.generation!==generation)return
  const result=parseOverseerAction(value)
  if(result.ok){
   if(result.snapshot)this.setOverseer(result.snapshot)
   if(action==='dismiss'&&decisionId&&this.overseerEdit?.decisionId===decisionId&&!this.overseerEdit.sending)this.clearOverseerEdit()
   if(action==='pause'&&this.overseerEdit&&!this.overseerEdit.sending)this.clearOverseerEdit()
   this.overseerNotice=undefined
   this.flushOverseer()
   return
  }
  const message=result.error
  if(decisionId&&this.overseerEdit&&this.overseerEdit.decisionId===decisionId&&!this.overseerEdit.sending)this.overseerEdit.error=message
  else this.setOverseerActionError(message)
  this.flushOverseer()
 }
 private handleOverseerInput(j:any){
  const id=typeof j?.id==='string'?j.id:''
  const act=String(j?.act??j?.action??'')
  const owned=id===OVERSEER_CARD_ID||id.startsWith(OVERSEER_CARD_ID+'.')||act.startsWith('overseer.')
  if(!owned)return false
  if(this.screen||this.viewingWorkerId)return true
  if(j.ev==='edit'||j.ev==='change'||j.ev==='undo'||j.ev==='redo'||j.ev==='key'){
   const edit=this.overseerEdit
   if(!edit||edit.sending||this.events.readOnly?.())return true
   if(j.ev==='edit'||j.ev==='change')edit.editor.edit(j)
   else if(j.ev==='key'&&typeof j.key==='string')edit.editor.key(j.key)
   this.flushOverseer()
   return true
  }
  if(j.ev==='send'){
   if(id===OVERSEER_EDITOR_ID||id.startsWith(OVERSEER_EDITOR_ID+'.'))this.sendOverseerEdit()
   return true
  }
  if(j.ev!=='action'&&j.ev!=='act')return true
  const split=act.indexOf('=')
  const name=split<0?act:act.slice(0,split)
  const raw=split<0?(typeof j.value==='string'?j.value:''):act.slice(split+1)
  if(name==='overseer.edit'){
   if(this.overseerEdit)return true
   let decisionId:string
   try{decisionId=decodeURIComponent(raw)}catch{return true}
   const decision=this.overseerActionDecision(decisionId)
   if(!decision)return true
   const text=decision.message??''
   const editor=new ReviewEditor()
   editor.set(text,text.length)
   this.overseerNotice=undefined
   this.overseerEdit={decisionId:decision.id,editor,token:++this.overseerSendToken}
   this.flushOverseer()
   return true
  }
  if(name==='overseer.dismiss'){
   let decisionId:string
   try{decisionId=decodeURIComponent(raw)}catch{return true}
   const decision=this.overseerActionDecision(decisionId)
   if(!decision)return true
   if(this.overseerEdit?.sending&&this.overseerEdit.decisionId===decision.id)return true
   this.runOverseerAction('dismiss',{id:decision.id})
   return true
  }
  if(name==='overseer.send'){this.sendOverseerEdit();return true}
  if(name==='overseer.cancel'){
   if(this.overseerEdit?.sending)return true
   this.clearOverseerEdit()
   this.flushOverseer()
   return true
  }
  if(name==='overseer.pause'||name==='overseer.resume'||name==='overseer.review'){
   if(!this.overseer||this.events.readOnly?.())return true
   if(name==='overseer.review'&&overseerPaused(this.overseer))return true
   this.runOverseerAction(name==='overseer.pause'?'pause':name==='overseer.resume'?'resume':'review')
   return true
  }
  return true
 }
 setRemoteApproval(value:RemoteApproval|null){
  const next=value&&typeof value==='object'&&typeof value.requestId==='string'&&value.requestId&&typeof value.expiresAt==='number'&&Number.isFinite(value.expiresAt)?value:null
  if(!next||next.expiresAt<=Date.now()){this.clearRemoteApproval(true);return}
  const previous=this.remoteApproval
  if(previous?.requestId===next.requestId)return
  this.remoteApprovalPending=undefined
  this.remoteApproval=next
  this.scheduleRemoteApproval()
  this.flushRemoteApproval()
 }
 private clearRemoteApprovalTimer(){
  if(!this.remoteApprovalTimer)return
  clearTimeout(this.remoteApprovalTimer)
  this.remoteApprovalTimer=undefined
 }
 private clearRemoteApproval(flush:boolean){
  this.clearRemoteApprovalTimer()
  this.remoteApproval=undefined
  this.remoteApprovalPending=undefined
  if(flush)this.flushRemoteApproval()
 }
 private scheduleRemoteApproval(){
  this.clearRemoteApprovalTimer()
  const value=this.remoteApproval
  if(!value)return
  const delay=value.expiresAt-Date.now()
  if(delay<=0){this.clearRemoteApproval(true);return}
  const timer=setTimeout(()=>{
   if(this.remoteApprovalTimer!==timer)return
   this.remoteApprovalTimer=undefined
   const current=this.remoteApproval
   if(!current)return
   if(current.expiresAt<=Date.now())this.clearRemoteApproval(true)
   else this.scheduleRemoteApproval()
  },Math.min(delay,2_147_483_647))
  timer.unref?.()
  this.remoteApprovalTimer=timer
 }
 private remoteApprovalOps(){
  const ops:any[]=[]
  const approval=this.remoteApproval
  const mounted=this.remoteApprovalMounted
  if(!approval||this.activeWorkerId||this.screen){
   if(mounted){ops.push(['del',mounted.id]);this.remoteApprovalMounted=undefined;this.remoteApprovalAnchor=null}
   return ops
  }
  if(!this.mainSeen)return ops
  const root='orch.remote.approval.'+approval.requestId
  if(mounted&&mounted.id===root){
   const last=[...this.mainChildIds].at(-1)??null
   if(this.remoteApprovalAnchor!==last){ops.push(['move',root,'main',null]);this.remoteApprovalAnchor=last}
   return ops
  }
  if(mounted)ops.push(['del',mounted.id])
  const desired=remoteApprovalCard(approval)
  ops.push(['add',desired.id,'main',null,desired])
  this.remoteApprovalMounted=desired
  this.remoteApprovalAnchor=[...this.mainChildIds].at(-1)??null
  return ops
 }
 private flushRemoteApproval(){
  if(this.mainFull)return
  const ops=this.remoteApprovalOps()
  if(ops.length)this.injectOps(ops)
 }
 private finishRemoteDecision(pending:{requestId:string;decision:Decision},ok:boolean){
  if(this.remoteApprovalPending!==pending)return
  this.remoteApprovalPending=undefined
  const approval=this.remoteApproval
  if(approval?.requestId!==pending.requestId)return
  if(approval.expiresAt<=Date.now()){this.clearRemoteApproval(true);return}
  if(ok){this.clearRemoteApproval(true);return}
  this.mediaToast('Approval failed','Try again')
 }
 private handleRemoteApprovalInput(j:Record<string,unknown>){
  const id=typeof j?.id==='string'?j.id:''
  const act=String(j?.act??j?.action??'')
  const split=act.indexOf('=')
  const name=split<0?act:act.slice(0,split)
  const inline=split<0?undefined:act.slice(split+1)
  const remoteId=id.startsWith('orch.remote.approval.')
  const remoteAction=name==='orch.remote.decide'
  if(!remoteId&&!remoteAction)return false
  if(j.ev==='gone')return false
  if(j.ev!=='action'&&j.ev!=='act'&&j.ev!=='click')return remoteId||remoteAction
  const approval=this.remoteApproval
  if(!approval)return true
  if(j.sf!==this.surfaceId)return true
  if(this.activeWorkerId||this.screen||this.donePage)return true
  if(!this.remoteApprovalMounted||this.remoteApprovalMounted.id!=='orch.remote.approval.'+approval.requestId)return true
  if(!remoteAction)return true
  const value=typeof j.value==='string'?j.value:undefined
  const decision=inline!==undefined?inline:value
  if(!decision||!Object.hasOwn(remoteDecisions,decision))return true
  if(inline!==undefined&&value!==undefined&&value!==inline)return true
  if(approval.onceOnly&&decision!=='once'&&decision!=='deny')return true
  if(approval.expiresAt<=Date.now()){this.setRemoteApproval(null);return true}
  if(id!=='orch.remote.approval.'+approval.requestId+'.'+decision)return true
  if(this.events.readOnly?.()||this.remoteApprovalPending)return true
  const callback=this.events.remoteDecision
  if(!callback)return true
  const pending={requestId:approval.requestId,decision:decision as Decision}
  this.remoteApprovalPending=pending
  let outcome:Promise<boolean>
  try{outcome=Promise.resolve(callback(pending.requestId,pending.decision))}
  catch{this.finishRemoteDecision(pending,false);return true}
  void outcome.then(ok=>this.finishRemoteDecision(pending,ok===true),()=>this.finishRemoteDecision(pending,false))
  return true
 }
 private appendTrayOps(ops:any[],dockReady:boolean){
  this.dirty=false
  this.refreshMarks(ops)
  this.toolDisplayHeads.refreshWorkers(ops)
  if(!this.acpReceiptMetadataPending)this.wakeReceiptOps(ops,new Set([...this.wakePrompts].filter(([,prompt])=>
   prompt.receipts.some(receipt=>receipt.p?.role==='omp.fleet.receipt')
  ).map(([id])=>id)))
  if(dockReady){this.trayActive=true;ops.push(...this.trayOps())}
  else{
   this.fleet.render(ops)
   if(this.agents.selected!==undefined||this.agents.picker)this.syncAgentSheet(ops,this.events.workers())
  }
 }
 private get nativeTray(){
  return this.nativeTrayId?this.dockNodes.get(this.nativeTrayId):undefined
 }
 private trayPermissions(native?:DockProps){
  return trayAccess(!!this.events.readOnly?.(),!native||!!native.readonly||!!native.batch)
 }
 private inNativeTray(id:string,tray:string){
  if(id===tray)return true
  const target=this.dockNodes.get(id)
  for(let node=target;node;node=this.dockNodes.get(node.parent)){
   if(node.parent===tray)return node===target||node.props.item==='agent'
  }
  return false
 }
 private trayText(id:string,role:string,container?:string){
  const child=this.trayPart(id,role,container)
  if(child)return nodeContent(this.dockNodes.get(child)!.props)
 }
 private trayTools(id:string){
  const tools=this.trayPart(id,'omp.tray.tools','omp.tray.head')
  const count=tools&&this.dockNodes.get(tools)!.children.find(child=>this.dockNodes.get(child)?.k==='text')
  const match=count&&nodeContent(this.dockNodes.get(count)!.props).match(/\d+/)
  return match?Number(match[0]):undefined
 }
 private rosterRows(workers:TrayWorkerSnapshot[]){
  const rows=new Map<string,RosterRow>()
  for(const card of this.nativeTray?.children??[]){
   const {role,item,ref,status}=this.dockNodes.get(card)!.props
   if(role!=='omp.tray.card'||!ref||(item?item!=='agent':ref===doneRef))continue
   const time=this.trayPart(card,'omp.tray.time','omp.tray.head')
   const clock=time?this.dockNodes.get(time)?.props:undefined
   const id=this.surfaceKind==='acp'?'native:acp:'+encodeURIComponent(card)+':'+encodeURIComponent(ref):'native:'+ref
   rows.set(id,{id,ref,card,label:this.trayText(card,'omp.tray.name','omp.tray.head')||ref,
    detail:this.trayText(card,'omp.tray.call','omp.tray.doing')||this.trayText(card,'omp.tray.doing')||'',
    status:status??'running',tools:this.trayTools(card)??0,ms:clock?.stopped??clock?.age??0})
  }
  if(this.surfaceKind==='omp')for(const node of this.mainNodes.values()){
   if(node.k!=='agent'||!node.name)continue
   const ref=node.name.replaceAll('>','.'),id='native:'+ref
   const row=rows.get(id)
   if(row?.card){if(node.task)row.detail=node.task}
   else rows.set(id,{id,ref,label:node.name,status:node.status??'pending',detail:node.task??'',
    tools:node.stats?.tools??0,ms:node.stats?.took??node.stats?.age??0})
  }
  if(this.surfaceKind==='omp')for(const [node,{props}] of this.dockNodes){
   const ref=composerAgentRef(props)
   if(!ref||!this.dockVisible(node))continue
   const id='native:'+ref
   if(rows.has(id))continue
   const viewing=props.role==='omp.composer.agent'
   rows.set(id,{id,ref,label:agentPlainText(props)||ref,detail:'',status:viewing?'viewing':'parent',
    focusNode:viewing?undefined:node})
  }
  for(const worker of workers){
   const id=workerRowId(worker.id),ref=this.identity.assign(worker)
   rows.set(id,{id,ref,label:ref,detail:worker.task,status:worker.status,tools:worker.toolCount,ms:worker.elapsedMs,worker})
  }
  return rows
 }
 private viewedAgent(rows:Map<string,RosterRow>,screen?:WorkerScreen){
  const worker=screen?.workerId??this.viewingWorkerId
  if(worker){
   const row=rows.get(workerRowId(worker))
   if(row)return {id:row.id,ref:row.ref,name:row.ref}
   return
  }
  for(const {props} of this.dockNodes.values()){
   if(props.role!=='omp.composer.agent')continue
   const name=agentPlainText(props)
   if(!name||this.displacedAliases.has(name))return
   const row=rows.get('native:'+name.replaceAll('>','.'))
   if(row)return {id:row.id,ref:row.ref,card:row.card,name}
   return
  }
 }
 private syncPhoneRoster(ops:any[],state:AgentSheet,workers:TrayWorkerSnapshot[],tray:ViewNode){
  const shortcuts:ViewNode[]=[]
  const screen=state!==this.agents
  if((screen||this.mainSeen)&&workers.length){
   const visible=new Set(tray.c?.filter(n=>n.p?.item==='agent').map(n=>n.p!.ref))
   for(const w of workers){
    const name=this.identity.ref(w.id)
    if(visible.has(name)||!screen&&this.inlineAgents.get(w.id)?.mounted)continue
    shortcuts.push({id:'orch.roster.agent.'+w.id,k:'agent',p:{hidden:true,name,status:agentStatus[w.status],task:oneLine(w.task)}})
   }
   if(this.surfaceKind==='acp')for(const [id,props] of this.doneOverlay?.props??[]){
    if(props!==groupedCard)continue
    const card=this.dockNodes.get(id)?.props
    if(card?.ref&&!visible.has(card.ref))shortcuts.push({id:'orch.roster.native.'+id,k:'agent',
     p:{hidden:true,name:card.ref,status:card.status,task:this.trayText(id,'omp.tray.doing')}})
   }
  }
  if(state.shortcuts?.length||shortcuts.length)updateChildren(ops,'main',state.shortcuts??[],shortcuts)
  state.shortcuts=shortcuts
 }
 private syncAgentSheet(ops:any[],workers:TrayWorkerSnapshot[],tray?:ViewNode,screen?:WorkerScreen){
  const state=screen?.agents??this.agents
  if(tray)this.syncPhoneRoster(ops,state,workers,tray)
  if(!screen&&this.rosterDrain?.waitingForLayer)return
  const readOnly=this.rosterReadOnly(state)
  const rows=state.selected===undefined?undefined:this.rosterRows(workers)
  if(!rows||!rows.size&&!readOnly&&state.selected!==null){
   state.selected=undefined
   state.viewed=undefined
   state.killTarget=undefined
   if(state.picker){
    if(screen){
     ops.push(['del',rosterId],['focus',workerInputId(screen.workerId)])
     state.picker=undefined
    }else{
     this.retireRoster(ops)
     if(!this.agents.picker)this.restoreInputFocus(ops,this.viewingWorkerId)
    }
   }
   return
  }
  if(readOnly){
   state.viewed=undefined
   state.killTarget=undefined
  }
  const selected=state.selected?rows.get(state.selected):undefined
  if(!selected){state.selected=null;state.killTarget=undefined}
  const items=[...rows.values()].map(rosterItem)
  const actions:Record<string,unknown>[]=[]
  if(selected)actions.push({id:'open:'+selected.id,keys:['enter'],label:'Open transcript',primary:true})
  if(selected?.worker&&!readOnly){
   const live=isLive(selected.worker.status)
   actions.push({id:(live?'stop:':'dismiss:')+selected.id,keys:['x'],label:live?'Stop':'Dismiss'})
  }
  if(state.hub&&!readOnly)actions.push({id:'native',label:'Native agents'})
  actions.push(rosterClose)
  const w=selected?.worker
  const preview=[selected?.label,selected?.detail,w?.summary||w?.output].filter(Boolean).join('\n\n')
  const picker:ViewNode={id:rosterId,k:'picker',p:{
   ...rosterHeader,
   items,order:[...rows.keys()],selected:selected?.id,total:items.length,actions,
   columns:[{format:'num',id:'tools'},{format:'elapsed',id:'time'}],empty:'No subagents yet',
  },c:[md(rosterId+'.preview',preview)]}
  if(state.picker){
   updateView(ops,state.picker,picker)
   if(!screen&&this.drainQueued)ops.push(['set',rosterId,{tab:'agents'}])
  }else{
   ops.push(['add',rosterId,'layer',null,picker],['focus',rosterId])
   if(!screen)this.layers.push(overlayLayer(rosterId,picker))
  }
  state.picker=picker
 }
 private rosterKey(state:AgentSheet,key:string){
  if(key==='\x1b'||key==='\x03')return this.rosterAction(state,'close')
  if(key==='\r'||key==='x'){
   const action=state.picker?.p?.actions.find((a:{keys?:string[]})=>a.keys?.includes(key==='\r'?'enter':'x'))
   if(action)return this.rosterAction(state,action.id)
  }
  if(key==='\x1b[A'||key==='\x1b[B'){
   const ids:string[]=state.picker?.p?.order??[]
   const next=state.selected?ids[ids.indexOf(state.selected)+(key==='\x1b[A'?-1:1)]:ids.at(key==='\x1b[A'?-1:0)
   if(next)return this.rosterAction(state,'navigate',next)
  }
  return ''
 }
 private refreshRoster(state:AgentSheet){
  if(this.screen&&state===this.screen.agents){this.screen.dirty=true;this.flushWorkerChat()}
  else this.refreshTray()
 }
 private rosterAction(state:AgentSheet,act:string,item?:string){
  if(state.selected===undefined)return ''
  const close=()=>{
   state.selected=undefined
   state.killTarget=undefined
   this.refreshRoster(state)
  }
  if(act==='close'){close();return ''}
  if(act==='tab'&&item==='activity'&&state.picker?.p?.tab==='agents'){
   close()
   const fleet=this.screen?.fleet??this.fleet
   fleet.action('fleet.tape','','on')
   return ''
  }
  const rows=this.rosterRows(this.events.workers())
  if(act==='select'||act==='navigate'){
   const viewed=state.viewed
   state.viewed=undefined
   const pending=act==='select'&&viewed&&viewed.name===item
   const row=pending?rows.get(viewed.id):item?rows.get(item):undefined
   state.killTarget=undefined
   if(pending&&(!row||!sameKillTarget(viewed,row)||rows.has(viewed.name)))return ''
   if(act==='select'&&row&&!this.rosterReadOnly(state)){
    const ambiguous=row.worker?this.identity.native(row.id):this.identity.worker(row.id)||this.displacedAliases.has(row.id)
    if(!ambiguous)state.killTarget={id:row.id,ref:row.ref,card:row.card}
   }
   if(row){state.selected=row.id;this.refreshRoster(state)}
   return ''
  }
  const readOnly=this.rosterReadOnly(state)
  if(act==='native'&&state.hub&&!readOnly){
   close()
   return this.nativeAgentAction(state.hub,'agents.open')
  }
  const row=rows.get((act==='activate'?item:state.selected)??'')
  if(!row)return ''
  if(act==='open:'+row.id||act==='activate'){
   close()
   if(row.worker){void this.openWorkerChat(row.worker.id);return ''}
   if(row.card){
    const card=this.dockNodes.get(row.card)
    if(!card||card.parent!==this.nativeTrayId||card.props.ref!==row.ref)return ''
    return this.nativeAgentAction(this.nativeTrayId,'tray.open',row.ref)
   }
   if(row.focusNode)return this.nativeAgentAction(row.focusNode,'focus:'+row.ref)
   const composer=[...this.dockNodes].find(([,node])=>focusComposer(node.props))
   return this.nativeAgentAction(composer?.[0],'focus:'+row.ref)
  }
  if(readOnly)return ''
  if(act==='kill'&&sameKillTarget(state.killTarget,row)&&state.picker){
   if(row.worker){
    close()
    this.events.action('tray.kill',row.worker.id)
   }else if(this.surfaceKind==='omp'&&row.card&&this.nativeTray&&!this.nativeTray.props.readonly){
    close()
    return this.nativeAgentAction(this.nativeTrayId,'tray.kill',row.ref)
   }
  }else if(row.worker){
   const action=isLive(row.worker.status)?'stop':'dismiss'
   if(act===action+':'+row.id)this.events.action('tray.'+action,row.worker.id)
  }
  return ''
 }
 private nativeAgentAction(id:string|undefined,act:string,value?:string){
  if(!id||!this.dockNodes.has(id))return ''
  if(this.workerRequest)this.exitWorkerChat()
  return INPUT_OSC+'e;'+JSON.stringify({sf:this.surfaceId,ev:'action',id,act,value})+ST
 }
 private publishNativeAgents(){
  if(!this.events.nativeAgents)return
  const agents:NativeAgent[]=[]
  const tray=this.nativeTrayId&&this.dockNodes.get(this.nativeTrayId)
  if(tray)for(const id of tray.children){
   const card=this.dockNodes.get(id)!
   const {role,item,ref,status}=card.props
   if(role!=='omp.tray.card'||item!=='agent'||!ref||(status!=='running'&&status!=='queued'))continue
   const agent:NativeAgent={id:ref,name:this.trayText(id,'omp.tray.name','omp.tray.head')||ref,status}
   const model=this.trayText(id,'omp.tray.model','omp.tray.meta')?.split(' · ',1)[0]
   const doing=this.trayText(id,'omp.tray.call','omp.tray.doing')||this.trayText(id,'omp.tray.doing')
   if(model)agent.model=model
   if(doing)agent.doing=doing
   const time=this.trayPart(id,'omp.tray.time','omp.tray.head')
   const age=time?this.dockNodes.get(time)!.props.age:undefined
   if(typeof age==='number'&&age>=0)agent.startedAt=card.observedAt??=Date.now()-age
   const count=this.trayTools(id)
   if(count!==undefined)agent.toolCount=count
   agents.push(agent)
  }
  if(isDeepStrictEqual(agents,this.lastNativeAgents))return
  this.lastNativeAgents=agents
  this.events.nativeAgents(agents)
 }
 private nativeCards(tray?:DockNode,providers?:ProviderDone[]){
  const cards:string[]=[]
  let split=-1,done:string|undefined,quiet=true,slots=quietLimit
  for(const id of tray?.children??[]){
   const node=this.dockNodes.get(id)!,props=node.props
   if(props.role!=='omp.tray.card')continue
   const active=activeCard(props)
   const provider=this.surfaceKind==='acp'&&props.item==='agent'&&props.ref
   if(active||props.status==='failed')quiet=false
   if(!provider&&props.ref===doneRef)done=id
   else if(!active&&(props.status==='done'||props.status==='stopped')){
    if(!provider)slots--
    else if(providers){
     providers.push({id,name:this.trayText(id,'omp.tray.name','omp.tray.head')||provider,status:props.status,
      createdAt:props.createdAt??node.observedAt??(node.observedAt=Date.now()),
      summary:this.trayText(id,'omp.tray.doing'),model:this.trayText(id,'omp.tray.model','omp.tray.meta')})
    }
   }
   if(split<0&&(done===id||props.status&&!active))split=cards.length
   cards.push(id)
  }
  return {cards,split:split<0?cards.length:split,done,quiet,slots:quiet?Math.max(0,slots):0}
 }
 private trayPart(root:string,role:string,container?:string){
  const children=this.dockNodes.get(root)!.children
  const head=container&&children.find(id=>this.dockNodes.get(id)?.props.role===container)
  return (head?this.dockNodes.get(head)!.children:children).find(id=>this.dockNodes.get(id)?.props.role===role)
 }
 private trayLayout(workers:TrayWorkerSnapshot[],peek:string|null,screen:boolean){
  const native=this.nativeTrayId?this.dockNodes.get(this.nativeTrayId):undefined
  const providers:ProviderDone[]=[]
  const {cards,split,done,quiet,slots}=this.nativeCards(native,providers)
  const providerIds=new Map<string,string>()
  if(providers.length){
   const reserved=new Set(cards.flatMap(id=>[id,this.dockNodes.get(id)!.props.ref]))
   for(const provider of providers){
    let ref=providerPrefix+encodeURIComponent(provider.id)
    while(reserved.has(ref))ref+='~'
    reserved.add(ref)
    providerIds.set(ref,provider.id)
    provider.id=ref
   }
  }
  const access=this.trayPermissions(native?.props)
  if(done&&peek===doneRef)peek=null
  const nativePeek=this.nativePeekId&&this.dockNodes.get(this.nativePeekId)
  const nativeDone=done&&nativePeek&&!nativePeek.props.hidden&&
   (native?.props.peek===undefined||native.props.peek===doneRef)&&(nativePeek.props.ref??native?.props.peek)===doneRef
  const focus=screen?0:this.trayFocus
  const project=(ref:string|null)=>projectedTray(workers,ref,false,focus,access.readonly,slots,providers,this.identity)
  let projection=project(peek??(nativeDone?doneRef:null))
  const shared=nativeDone&&(!peek||!projection.tray.p.peek)
  if(shared&&peek)projection=project(doneRef)
  const {tray,groupedProviders,list}=projection
  const allQuiet=quiet&&tray.p.quiet
  tray.p.quiet=allQuiet&&!screen&&!this.viewingWorkerId
  let overlay:DoneOverlay|undefined
  if(native){
   Object.assign(tray.p,access)
   tray.c.sort((a:ViewNode,b:ViewNode)=>Number(activeCard(b.p!))-Number(activeCard(a.p!)))
   const index=done?tray.c.findIndex((child:ViewNode)=>child.p?.ref===doneRef&&child.p.role==='omp.tray.card'):-1
   if(done&&index>=0){
    const [group]=tray.c.splice(index,1)
    const source=this.dockNodes.get(done)!
    const label=this.trayPart(done,'omp.tray.name','omp.tray.head')
    const peekLabel=shared&&this.nativePeekId?this.trayPart(this.nativePeekId,'omp.tray.name','omp.tray.peek.head'):undefined
    let rows=0,more:string|undefined
    const nativeList=shared?nativePeek.children.find(id=>this.dockNodes.get(id)?.props.role==='omp.tray.done'):undefined
    if(shared){
     for(const id of nativeList?this.dockNodes.get(nativeList)!.children:[]){
      const role=this.dockNodes.get(id)?.props.role
      if(role==='omp.tray.done.item')rows++
      else if(role==='omp.tray.done.more')more=id
     }
    }
    const labelCount=(text?:string)=>text?.match(/^(\d+) (?:more )?done\b/i)?.[1]
    const nativeCount=source.props.count??Number(
     labelCount(label?nodeContent(this.dockNodes.get(label)!.props):undefined)??labelCount(source.props.aria)??
     labelCount(peekLabel?nodeContent(this.dockNodes.get(peekLabel)!.props):undefined)??
     Math.max(1,rows+Number(more?this.dockNodes.get(more)?.props.text?.match(/^\+(\d+) earlier/)?.[1]??0:0))
    )
    const count=nativeCount+group.p.count
    const name=count+(allQuiet&&slots<quietLimit?' more done':' done')
    overlay={props:new Map([[done,{count,aria:name}]])}
    if(label)overlay.props.set(label,{text:name})
    if(peekLabel)overlay.props.set(peekLabel,{text:name})
    if(shared){
     overlay.parent=nativeList??this.nativePeekId
     overlay.before=more
     tray.c.pop()
     const visible=Math.min(group.p.count,Math.max(0,50-rows))
     list.c.length=visible
     const earlier=Math.max(0,count-rows-visible)
     if(more)overlay.props.set(more,{text:`+${earlier} earlier`})
     else if(earlier>0)list.c.push(txt('orch.tray.done.more','omp.tray.done.more',`+${earlier} earlier`))
     if(list.c.length)overlay.list=nativeList?list.c:[list]
    }
   }
  }
  if(groupedProviders.size){
   overlay??={props:new Map()}
   for(const ref of groupedProviders)overlay.props.set(providerIds.get(ref)!,groupedCard)
   if(list){
    const rows=new Map<string,string>()
    for(const row of list.c??[]){
     const ref=row.p?.ref
     if(groupedProviders.has(ref))rows.set(ref,providerIds.get(ref)!)
    }
    this.providerRows.set(tray,rows)
   }
   let visible=split
   for(let i=split;i<cards.length;i++){
    const id=cards[i]
    if(overlay.props.get(id)!==groupedCard)cards[visible++]=id
   }
   cards.length=visible
  }
  return {tray,native,cards,split,overlay,peek:shared?null:projection.peek??null}
 }
 private syncDoneOverlay(ops:any[],next?:DoneOverlay){
  const old=this.doneOverlay
  if(!old&&!next)return
  for(const [id,props] of old?.props??[]){
   const source=this.dockNodes.get(id)?.props
   if(source&&!next?.props.has(id))ops.push(['set',id,Object.fromEntries(Object.keys(props).map(key=>[key,source[key as keyof DockProps]??null]))])
  }
  for(const [id,props] of next?.props??[]){
   const previous=old?.props.get(id)
   if(previous===props)continue
   if(this.nativeTrayOrderDirty||JSON.stringify(props)!==JSON.stringify(previous))ops.push(['set',id,props])
  }
  const previous=next?.list&&old?.parent===next.parent?old?.list:undefined
  if(old?.list&&!previous)for(const child of old.list)ops.push(['del',child.id])
  if(next?.list){
   const reorder=this.nativeTrayOrderDirty||next.list.some((child,i)=>child.id!==previous?.[i]?.id)
   updateChildren(ops,next.parent!,previous??[],next.list,next.before,reorder)
  }
  this.doneOverlay=next
 }
 private mergedTrayProps(native:DockProps,workers:TrayWorkerSnapshot[],quiet:boolean){
  return {
   ...(!workers.length&&!this.events.readOnly?.()
    ?{readonly:native.readonly??null,batch:native.batch??null}:this.trayPermissions(native)),
   hub:workers.length?true:native.hub??null,
   hidden:!!native.hidden&&workers.length===0,
   quiet:!this.viewingWorkerId&&quiet,
   peek:this.peekRef?this.identity.ref(this.peekRef):native.peek??null,
   focus:this.trayFocus>0?Math.max(native.focus??0,this.trayFocus):native.focus??null,
  }
 }
 private trayOps(snapshot=this.events.workers()){
  const elapsedSinceSnapshot=this.fetchedAt===undefined?0:Math.max(0,Date.now()-this.fetchedAt)
  const workers=snapshot.map(w=>isLive(w.status)?{...w,elapsedMs:w.elapsedMs+elapsedSinceSnapshot}:w)
  const {tray,native,cards,split,overlay,peek}=this.trayLayout(workers,this.peekRef,false)
  this.peekRef=peek
  const ops:any[]=[]
  const previous=this.tray
  const nativeId=this.nativeTrayId
  tray.id=nativeId??tray.id
  const anchor=native?this.nativePeekId??null:this.composerId??null
  const activityId='orch.hud.activity'
  const dockTodos=this.dockTodoNodes()
  const hasActiveJobs=this.fleet.jobsEnabled&&!this.viewingWorkerId&&(!!this.events.jobs?.().some(isActiveJob)||workers.some(w=>w.jobs?.some(isActiveJob)))
  const showHud=(workers.length>0||dockTodos.length>0||hasActiveJobs)&&!this.nativeHudActivityId
  const sameTray=previous?.id===tray.id?previous:undefined
  const oldChildren=sameTray?.c??[]
  const cardIds=(node:ViewNode[])=>node.filter(child=>child.id!=='orch.tray.peek').map(child=>child.id).join()
  const cardsChanged=cardIds(oldChildren)!==cardIds(tray.c)
  if(previous&&!sameTray){
   if(previous.id!=='orch.tray'){
    for(const child of previous.c??[])ops.push(['del',child.id])
    const source=this.dockNodes.get(previous.id)?.props
    if(source)ops.push(['set',previous.id,{hidden:source.hidden??null,quiet:source.quiet??null,peek:source.peek??null,focus:source.focus??null,batch:source.batch??null,readonly:source.readonly??null,hub:source.hub??null}])
   }else ops.push(['del',previous.id])
  }
  if(!overlay?.list)this.syncDoneOverlay(ops,overlay)
  if(nativeId&&native){
   const merged=this.mergedTrayProps(native.props,workers,tray.p.quiet)
   tray.p=merged
   const previousProps=sameTray?.p??{}
   const changed=Object.fromEntries(Object.entries(merged).filter(([key,value])=>previousProps[key]!==value))
   if(Object.keys(changed).length)ops.push(['set',nativeId,changed])
   const live=activeCardCount(tray.c)
   const reorder=cardsChanged||this.nativeTrayOrderDirty||anchor!==this.trayAnchor||live!==activeCardCount(oldChildren)
   updateChildren(ops,nativeId,oldChildren,tray.c,anchor,reorder,split<cards.length?{index:live-1,before:cards[split]}:undefined)
  }else if(sameTray&&!cardsChanged){
   updateView(ops,sameTray,tray)
   if(anchor!==this.trayAnchor)ops.push(['move',tray.id,'dock',anchor])
  }else{
   if(sameTray)ops.push(['del',tray.id])
   ops.push(['add',tray.id,'dock',anchor,tray])
  }
  if(overlay?.list)this.syncDoneOverlay(ops,overlay)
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
  const nextAfterHud=this.nativeHudActivityId?this.nextDockSibling(this.nativeHudActivityId):undefined
  const jobsAnchor=this.nativeHudActivityId?(nextAfterHud===anchor||nextAfterHud===undefined?tray.id:nextAfterHud):tray.id
  this.fleet.render(ops,{anchor:this.composerId??tray.id,input:this.composerInputId,tray:tray.id,jobsAnchor,jobsParent:this.nativeHudJobsId,hidden:!!this.viewingWorkerId})
  this.syncAgentSheet(ops,workers,tray)
  this.syncWorkingLabel(ops)
  return ops
 }
 openWorkerChat(id:string){
  if(!this.events.workers().some(w=>w.id===id))return
  this.dismissPreview()
  if(this.agents.selected!==undefined)this.rosterAction(this.agents,'close')
  if(this.screen&&this.screen.agents.selected!==undefined)this.rosterAction(this.screen.agents,'close')
  this.closeDonePage(false)
  if(this.fleet.address||this.fleet.tapeOpen){
   this.fleet.address=undefined
   this.fleet.tapeOpen=false
   this.fleet.follow=true
   if(this.supportsWorkerScreen||!this.composerId)this.refreshTray()
  }
  if(this.workerRequest?.id!==id){
   this.clearWorkerPins()
   this.cancelClipboardTransfer()
   if(this.surfaceKind==='acp'&&this.events.writeChild&&this.inputBuf.startsWith(CLIPBOARD_OSC))this.discardPendingClipboard()
   this.leaveWorkerInput()
   if(this.workerRequest)this.composers.get(this.workerRequest.id)?.flush()
   this.review.reset()
   this.resetWorkerReadPreviews()
   this.workerRequest={id,fetching:false,dirty:false}
   const state=this.state(id)
   if(!this.events.readOnly?.())void state.restore()
   this.pendingView=undefined;this.workerHudPlan=undefined
  }
  this.pendingExit=false
  this.flushWorkerChat()
  return this.refreshWorkerChat()
 }
 workerDirty(id:string){if(this.workerRequest?.id===id)void this.refreshWorkerChat()}
 private sendWorkerPins(workerId:string,dispatchId:string,surface:string,pins:ResolvedWorkerPin[],closed=false){
  if(this.events.readOnly?.())return
  this.events.workerPins?.(workerId,dispatchId,surface,pins,closed?true:undefined)
 }
 private clearWorkerPins(){
  const sent=this.workerPinsSent
  this.workerPinsSent=undefined
  this.workerPinsOpen=false
  if(sent&&sent.key!=='[]')this.sendWorkerPins(sent.workerId,sent.dispatchId,sent.surface,[])
 }
 private syncWorkerPinDispatch(){
  if(!this.workerPinsSent||!this.workerRequest?.view)return
  const dispatchId=this.workerRequest.view.dispatches.at(-1)?.id
  if(dispatchId)this.workerPinsSent.dispatchId=dispatchId
 }
 private notifyWorkerPinsClosed(){
  if(!this.workerPinsOpen)return
  this.workerPinsOpen=false
  const sent=this.workerPinsSent
  this.workerPinsSent=undefined
  if(sent)this.sendWorkerPins(sent.workerId,sent.dispatchId,sent.surface,[],true)
 }
 private syncWorkerPins(view:WorkerView,blocks:ViewNode[],surface:string){
  const workerId=view.worker.id
  const pins=(view.annotations??[]).filter(pin=>pin.workerId===workerId&&pin.target==='self')
  const {resolved,unmatched}=resolveWorkerPins(blocks,pins,surface)
  blocks.push(...unmatchedWorkerPinNodes(workerId,unmatched))
  const dispatchId=view.dispatches.at(-1)?.id??pins.at(-1)?.dispatchId??''
  const key=JSON.stringify(resolved)
  this.workerPinsOpen=true
  const sent=this.workerPinsSent
  if(sent&&sent.workerId===workerId&&sent.dispatchId===dispatchId&&sent.surface===surface&&sent.key===key)return
  if(sent&&sent.key!=='[]'&&(sent.workerId!==workerId||sent.dispatchId!==dispatchId||sent.surface!==surface))
   this.sendWorkerPins(sent.workerId,sent.dispatchId,sent.surface,[])
  this.workerPinsSent={workerId,dispatchId,surface,key}
  this.sendWorkerPins(workerId,dispatchId,surface,resolved)
 }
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
    request.view=view
    for(const question of view.questions??[])this.questionWorkers.set(question.id,question.workerId)
    if(view.questions?.length)this.dirty=true
    this.state(request.id).sync(view)
    this.review.sync(view)
    for(const entry of [...view.dispatches,...view.queuedMessages??[]]){
     for(const image of entry.images??[])this.publishBlob(asBlob(image),false)
    }
    if(this.screen)this.screen.dirty=true
    this.pendingView=view
    this.flushDecorations()
   }
  }finally{
   request.fetching=false
   if(request.dirty&&this.workerRequest===request){request.dirty=false;void this.refreshWorkerChat()}
  }
 }
 private leaveWorkerInput(){
  if((this.localInputPending||this.drainingClipboard)&&!this.discardPendingClipboard())this.discardLocalInput=true
 }
 exitWorkerChat(){
  this.dismissPreview()
  if(this.agents.selected!==undefined)this.rosterAction(this.agents,'close')
  this.leaveWorkerInput()
  if(this.workerRequest)this.composers.get(this.workerRequest.id)?.flush()
  this.review.reset()
  this.resetWorkerReadPreviews()
  this.workerImages.reset()
  this.syncWorkerPinDispatch()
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
 private doneEntries(){
  const native=this.nativeTrayId?this.dockNodes.get(this.nativeTrayId):undefined
  const providers:ProviderDone[]=[]
  const {slots,done}=this.nativeCards(native,providers)
  const {settled}=doneGroup(this.events.workers(),null,slots,providers)
  const entries:DoneEntry[]=settled.map(w=>{
   const source='task' in w?undefined:this.dockNodes.get(w.id)
   return {ref:source?.props.ref??w.id,label:'task' in w?displayWorker(w).name:w.name,detail:w.summary||('task' in w?w.task:w.model),source,
    item:source?.props.item,createdAt:source?source.props.createdAt:w.createdAt}
  })
  if(done&&entries.length){
   const source=this.dockNodes.get(done)!
   entries.push({ref:doneRef,label:'Open native Done',source,item:source.props.item,createdAt:source.props.createdAt})
  }
  return entries
 }
 private openDonePage(){
  if(this.donePage)return true
  if(this.nativeScreens.size)return false
  const entries=this.doneEntries()
  if(!entries.length)return false
  this.dismissPreview()
  this.closeWorkerScreen()
  this.clearWorkerPins()
  if(this.peekRef){this.peekRef=null;this.refreshTray()}
  const id=donePagePrefix+(++this.screenSerial)
  this.donePage={id,entries,index:0,drawn:0,sequence:1,acked:0}
  this.writeInjected(apc('o',{id,mode:'screen',title:'Done',font:'sans'}))
  this.writeInjected(tspOutput('f',{sf:id,s:1,ops:donePageOps(id,entries)},'orchdone',this.apcLimit))
  return true
 }
 private closeDonePage(restore=true,gone=false){
  if(!this.donePage)return
  const {id}=this.donePage
  this.donePage=undefined
  if(!gone){
   const frame=apc('x',{id})
   if(this.rawOutput&&!this.activeChunk)this.rawOutput.push(Buffer.from(frame))
   else this.writeInjected(frame)
  }
  if(restore){
   if(!this.viewingWorkerId)this.pendingView=this.workerRequest?.view
   this.flushWorkerChat()
  }
 }
 private drawDoneSelection(page:DonePage){
  if(page.drawn===page.index||page.sequence-page.acked>=(this.credits??2))return
  page.drawn=page.index
  const selected='orch.done.'+page.index
  const ops=[['set','orch.done.list',{selected}],['reveal',selected,'nearest']]
  this.writeInjected(tspOutput('f',{sf:page.id,s:++page.sequence,ops},'orchdone',this.apcLimit))
 }
 private currentDoneTarget({ref,source,item,createdAt}:DoneEntry){
  if(!source)return this.events.workers().some(w=>w.id===ref&&w.createdAt===createdAt&&!w.waiting&&(w.status==='done'||w.status==='stopped'))
  const {props}=source
  return props.role==='omp.tray.card'&&props.ref===ref&&props.item===item&&props.createdAt===createdAt&&
   !activeCard(props)&&(props.status==='done'||props.status==='stopped'||(item!=='agent'&&props.status==null))&&
   this.nativeTrayId&&this.dockNodes.get(this.nativeTrayId)?.children.some(id=>this.dockNodes.get(id)===source)
 }
 private chooseDone(page:DonePage,index:number){
  const entry=page.entries[index]
  if(!entry)return ''
  const {ref,source}=entry
  if(!this.currentDoneTarget(entry)){
   this.closeDonePage()
   return ''
  }
  this.closeDonePage(false)
  if(!source){
   if(this.workerRequest?.id===ref)this.pendingView=this.workerRequest.view
   void this.openWorkerChat(ref)
   return ''
  }
  return this.nativeAgentAction(this.nativeTrayId,'tray.open',ref)
 }
 private doneKey(page:DonePage,key:string){
  if(key==='\r')return this.chooseDone(page,page.index)
  if(key==='\x1b'||key==='\x03')this.closeDonePage()
  else if(key==='\x1b[A'||key==='\x1b[B'){
   page.index=Math.min(page.entries.length-1,Math.max(0,page.index+(key==='\x1b[A'?-1:1)))
   this.drawDoneSelection(page)
  }
  return ''
 }
 private closeWorkerScreen(){
  if(!this.screen)return
  this.screenToastId=undefined
  this.screenToastOps.length=0
  this.resetWorkerReadPreviews()
  this.dismissPreview()
  this.review.unmount()
  const frame=apc('x',{id:this.screen.id})
  this.screen=undefined
  this.injectOps([...this.receiptVisibilityOps(false),...this.inlineAgentOps(),...this.remoteApprovalOps()])
  if(this.rawOutput&&!this.activeChunk)this.rawOutput.push(Buffer.from(frame))
  else this.writeInjected(frame)
 }
 private screenTray(peek:string|null){
  const layout=this.trayLayout(this.events.workers(),peek,true)
  const {tray,native,cards,split,overlay}=layout
  if(this.screen)this.screen.peek=layout.peek
  if(!native)return tray
  const copy=(id:string):ViewNode=>{
   const {k,props,children}=this.dockNodes.get(id)!
   const c=children.map(copy)
   if(id===overlay?.parent&&overlay.list)c.splice(overlay.before?children.indexOf(overlay.before):c.length,0,...overlay.list)
   return {id,k,p:{...props,...overlay?.props.get(id)},c:c.length?c:undefined}
  }
  tray.c.splice(activeCardCount(tray.c),0,...cards.slice(split).map(copy))
  tray.c.unshift(...cards.slice(0,split).map(copy))
  if(!layout.peek&&this.nativePeekId){
   tray.p.peek=native.props.peek??undefined
   tray.c.push(copy(this.nativePeekId))
  }
  return tray
 }
 private buildWorkerComposer(worker:TrayWorkerSnapshot,readOnly:boolean){
  return workerComposer(worker,this.identity.assign(worker),this.state(worker.id),readOnly,this.workerImages,this.workerRequest?.cwd)
 }
 private renderWorkerScreen(worker:TrayWorkerSnapshot){
  let screen=this.screen
  if(screen&&screen.workerId!==worker.id){this.closeWorkerScreen();this.clearWorkerPins();screen=undefined}
  if(screen&&(screen.sequence-screen.acked>=(this.credits??2)||
   (!screen.dirty&&!screen.draftDirty&&!this.pendingView)))return
  const ops:any[]=[],readOnly=this.events.readOnly?.()??false
  const fresh=!screen
  if(!screen){
   if(this.peekRef){this.peekRef=null;this.dirty=true}
   this.review.unmount()
   const id=workerScreenPrefix+(++this.screenSerial)
   const composer=this.buildWorkerComposer(worker,readOnly)
   const ask=this.state(worker.id).askDialog(readOnly)
   const tray=this.screenTray(null)
   const todo=workerHudNode(this.effectiveWorkerPlan(this.pendingView))
   screen=this.screen={id,workerId:worker.id,sequence:0,acked:0,composer,ask,tray,chat:[],peek:null,agents:{},fleet:new FleetChrome(this.events,()=>{if(this.screen){this.screen.dirty=true;this.flushWorkerChat()}}),dirty:false,draftDirty:false,todo}
   this.injectOps([...this.receiptVisibilityOps(true),...this.inlineAgentOps()])
   this.flushWidgets()
   this.writeInjected(apc('o',{id,mode:'screen',inline:true,title:workerName(worker),role:'omp.session',chat:true,font:'sans'}))
   const css=avatarCss+'\n[data-role="omp.composer.bar"] > .sf-place, [data-role="omp.composer.bar"] > .sf-caption { display: none; }'
   this.writeInjected(tspOutput('s',{sf:id,name:'orch-avatars',css},'orchscreen',this.apcLimit))
   const dockChildren:ViewNode[]=[row('orch.hud.activity','omp.hud.activity',todo?[todo]:[]),tray]
   if(ask)dockChildren.push(ask)
   dockChildren.push(composer)
   ops.push(['add','main',id,null,col('main','',[])],
    ['add','dock',id,null,col('dock','',dockChildren)],
    ['add','layer',id,null,col('layer','',[])],['focus',workerInputId(worker.id)])
  }else if(screen.dirty){
   const composer=this.buildWorkerComposer(worker,readOnly)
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
   const state=this.state(worker.id),draft=state.editor
   this.updateControls(ops,screen.composer,state)
   Object.assign(screen.composer.c![1].c![0].p!,draft)
   ops.push(['set',workerInputId(worker.id),draft])
  }
  screen.draftDirty=false
  screen.fleet.render(ops)
  if(this.pendingView){
   const view=this.pendingView
   this.syncWorkerScreenTodo(ops,screen,view)
   const previews=this.workerReadPreviewsFor(worker.id)
   const blocks=workerChatBlocks(view,readOnly,this.surfaceKind,this.helloKinds?.has('json'),this.state(worker.id).forms,previews,this.helloKinds)
   this.syncWorkerReadBlocks(blocks)
   decorateWorkerReplies(blocks,view.worker.worktreePath||view.worker.cwd,this.helloKinds?.has('web')??true,this.emojiPack,{
    workerId:worker.id,
    workers:this.events.workers(),
    widgets:view.widgets,
    kinds:this.helloKinds,
   })
   this.syncWorkerPins(view,blocks,screen.id)
   updateChildren(ops,'main',screen.chat,blocks)
   screen.chat=blocks
   this.pendingView=undefined
  }
  if(!fresh)this.syncScreenAsk(ops,screen,worker,readOnly)
  this.refreshWorkerMarkOps(ops,screen.chat,screen.workerId)
  this.review.draw(ops,readOnly,updateView,workerInputId(worker.id))
  this.syncAgentSheet(ops,this.events.workers(),screen.tray,screen)
  if(this.screenToastOps.length)ops.push(...this.screenToastOps.splice(0))
  if(ops.length)this.writeInjected(tspOutput('f',{sf:screen.id,s:++screen.sequence,ops},`worker${screen.sequence}`,this.apcLimit))
 }
 private removeWorkerComposer(ops:any[]){
  if(!this.workerComposer)return
  for(const node of this.composerRoots(this.workerComposer))ops.push(['del',node.id])
  this.workerComposer=undefined
 }
 private removeWorkerAsk(ops:any[]){
  if(!this.workerAsk)return
  ops.push(['del',this.workerAsk.id])
  this.workerAsk=undefined
 }
 private syncScreenAsk(ops:any[],screen:WorkerScreen,worker:TrayWorkerSnapshot,readOnly:boolean){
  const ask=this.state(worker.id).askDialog(readOnly)
  if(screen.ask&&ask&&screen.ask.id===ask.id){updateView(ops,screen.ask,ask);screen.ask=ask;return}
  if(screen.ask){ops.push(['del',screen.ask.id]);screen.ask=undefined}
  if(ask){ops.push(['add',ask.id,'dock',screen.composer.id,ask]);screen.ask=ask}
 }
 private composerRoots(composer:ViewNode){
  return this.surfaceKind==='omp'&&this.dockNodes.get(this.composerId!)?.props.role!=='omp.editor'?[composer]:composer.c!
 }
 private restoreCoordinator(){
  this.review.reset()
  this.viewingWorkerId=null;this.peekRef=null
  const ops:any[]=[]
  this.clearWorkerChat(ops)
  this.review.draw(ops,true,updateView,'')
  this.removeWorkerComposer(ops)
  this.removeWorkerAsk(ops)
  for(const id of this.mainChildIds)ops.push(['set',id,{hidden:this.hiddenMainIds.has(id)}])
  for(const [id,hidden] of this.composerControls)ops.push(['set',id,{hidden}])
  ops.push(...this.receiptVisibilityOps(false),...this.widgetOps(),...this.readPreviewOps(),...this.inlineAgentOps(),...this.overseerOps(),...this.remoteApprovalOps(),...this.trayOps())
  this.restoreInputFocus(ops)
  return ops
 }
 private flushWorkerChat(){
  if(this.inApc)return
  if(this.pendingExit&&this.screen){this.closeWorkerScreen();this.pendingExit=false;this.flushWidgets();this.notifyWorkerPinsClosed()}
  if(!this.composerId||this.nativeScreens.size||this.donePage)return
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
    this.notifyWorkerPinsClosed()
   }
  }
  if(!this.workerRequest)return
  const worker=this.events.workers().find(w=>w.id===this.workerRequest?.id)
  if(!worker)return
  const ops:any[]=[],readOnly=this.events.readOnly?.()??false
  const composer=this.buildWorkerComposer(worker,readOnly)
  const ask=this.state(worker.id).askDialog(readOnly)
  const askParent=this.composerId?this.dockNodes.get(this.composerId)?.parent??'dock':'dock'
  if(this.viewingWorkerId!==worker.id||!this.workerComposer){
   if(this.workerComposer){
    this.clearWorkerChat(ops)
    this.removeWorkerComposer(ops)
    this.removeWorkerAsk(ops)
   }
   else{
    for(const id of [...this.mainChildIds,...this.composerControls.keys()])ops.push(['set',id,{hidden:true}])
    ops.push(...this.receiptVisibilityOps(true))
   }
   const nativeFocus=this.nativeTrayId?this.dockNodes.get(this.nativeTrayId)?.props.focus:undefined
   this.viewingWorkerId=worker.id;this.peekRef=null;this.trayFocus=Math.max(this.trayFocus,nativeFocus??0)+1
   const line=this.composerLineId
   const anchor=line&&this.dockNodes.get(line)?.parent===this.composerId?line:null
   if(ask)ops.push(['add',ask.id,askParent,this.composerId!,ask])
   for(const node of this.composerRoots(composer))ops.push(['add',node.id,this.composerId,anchor,node])
   ops.push(...this.widgetOps(),...this.readPreviewOps(),...this.inlineAgentOps(),...this.overseerOps(),...this.remoteApprovalOps(),...this.trayOps(),['focus',workerInputId(worker.id)])
   this.dirty=false
   this.workerAsk=ask
  }else if(this.workerComposer){
   updateView(ops,this.workerComposer,composer)
   if(this.workerAsk&&ask&&this.workerAsk.id===ask.id){updateView(ops,this.workerAsk,ask);this.workerAsk=ask}
   else{
    if(this.workerAsk){ops.push(['del',this.workerAsk.id]);this.workerAsk=undefined}
    if(ask){ops.push(['add',ask.id,askParent,this.composerId!,ask]);this.workerAsk=ask}
   }
  }
  this.workerComposer=composer
  if(this.pendingView&&this.mainSeen!==false){
   const view=this.pendingView
   this.workerHudPlan=this.effectiveWorkerPlan(view)
   const previews=this.workerReadPreviewsFor(worker.id)
   const blocks=workerChatBlocks(view,readOnly,this.surfaceKind,this.helloKinds?.has('json'),this.state(worker.id).forms,previews,this.helloKinds)
   this.syncWorkerReadBlocks(blocks)
   decorateWorkerReplies(blocks,view.worker.worktreePath||view.worker.cwd,this.helloKinds?.has('web')??true,this.emojiPack,{
    workerId:worker.id,
    workers:this.events.workers(),
    widgets:view.widgets,
    kinds:this.helloKinds,
   })
   this.syncWorkerPins(view,blocks,this.surfaceId)
   updateChildren(ops,'main',this.workerChat,blocks)
   this.workerChat=blocks
   this.workerViewIds=blocks.map(node=>node.id)
   this.pendingView=undefined
  }
  this.refreshWorkerMarkOps(ops,this.workerChat,worker.id)
  this.review.draw(ops,this.events.readOnly?.()??false,updateView,workerInputId(worker.id))
  this.syncDockTodoNodes(ops)
  this.injectOps(ops)
 }
 async flushWorkerDrafts(){
  await Promise.all([...this.composers.values()].map(state=>state.flush()))
 }
 private state(id:string){
  let state=this.composers.get(id)
  if(!state){
   for(const [key,previous] of this.composers){
    if(this.composers.size<64)break
    if(previous.busy)continue
    previous.dispose()
    this.composers.delete(key)
   }
   state=new WorkerComposer(id,this.events,()=>this.renderDraft(id),()=>this.workerDirty(id))
  }
  this.composers.delete(id)
  this.composers.set(id,state)
  return state
 }
 private updateControls(ops:any[],composer:ViewNode,state:WorkerComposer){
  const next=state.controls(this.events.readOnly?.()??false)
  updateView(ops,composer.c![3],next)
  composer.c![3]=next
 }
 private renderDraft(id:string){
  if(this.workerRequest?.id!==id||this.activeWorkerId!==id)return
  const state=this.state(id),view=this.workerRequest.view
  if(view?.questions?.length)this.pendingView=view
  if(this.screen){this.screen.draftDirty=true;this.flushWorkerChat();return}
  if(!this.workerComposer)return
  const draft=state.editor,ops:any[]=[]
  this.updateControls(ops,this.workerComposer,state)
  Object.assign(this.workerComposer.c![1].c![0].p!,draft)
  ops.push(['set',workerInputId(id),draft])
  this.injectOps(ops)
  if(this.pendingView)this.flushWorkerChat()
 }
 private submitWorkerMessage(message:string,requested?:'interrupt'|'queue'|'steer'){
  const id=this.activeWorkerId
  const images=id&&this.workerImages.drafts.get(id)||undefined
  if(this.review.open||!id||id!==this.workerRequest?.id||this.events.readOnly?.()||!this.events.sendWorker)return
  const worker=this.events.workers().find(w=>w.id===id)
  if(!worker||images?.length&&worker.supportsImages!==true)return
  const state=this.state(id)
  const mode=requested&&isLive(worker.status)?requested:images?.length?'queue':followupMode(worker)
  if(!images?.length){
   void state.send(message,task=>this.events.sendWorker!(id,task,mode))
   return
  }
  const task=(message===state.editor.text?state.text:message).trim()
  const media=this.workerImages
  media.drafts.delete(id)
  media.notice=''
  if(state.editor.text)state.edit(0,state.editor.text.length,'')
  this.refreshWorkerImages()
  const failed=()=>{
   if(media!==this.workerImages)return
   media.drafts.set(id,[...images,...media.drafts.get(id)??[]])
   if(this.activeWorkerId===id){
    media.notice='Delivery unconfirmed. Check before retrying.'
    if(!state.editor.text&&message){state.edit(0,0,message);this.renderDraft(id)}
    this.refreshWorkerImages()
   }
  }
  void Promise.resolve(this.events.sendWorker(id,task,mode,images)).then((res:any)=>{
   if(res===false||res?.error||(res&&typeof res==='object'&&!res.delivery))failed()
  },failed)
 }
 private refreshWorkerImages(){
  if(this.screen)this.screen.dirty=true
  this.flushDecorations()
 }
 private workerKey(key:string){
  const address=this.fleet.address
  const id=address?.id??this.activeWorkerId
  if(!id||!address&&this.workerRequest?.id!==id)return
  key=workerKeyText(key)
  if(!key)return
  if(address){
   if(key==='\r'){void this.fleet.send();return}
   if(key==='\x1b'||key==='\x03'){this.fleet.action('composer.to.clear','',null);return}
   if(this.events.readOnly?.())return
   const {text,cursor}=address.draft
   const left=Math.max(0,cursor-((text.codePointAt(cursor-2)??0)>0xffff?2:1))
   const right=Math.min(text.length,cursor+((text.codePointAt(cursor)??0)>0xffff?2:1))
   if(key==='\x15')this.fleet.edit(0,text.length,'',0)
   else if(key==='\x1a')this.fleet.undo()
   else if(key==='\x7f'||key==='\x08')this.fleet.edit(left,cursor,'')
   else if(key==='\x1b[3~')this.fleet.edit(cursor,right,'')
   else if(key==='\x1b[D')this.fleet.edit(0,text.length,text,left)
   else if(key==='\x1b[C')this.fleet.edit(0,text.length,text,right)
   else if(key==='\x1b[H'||key==='\x1bOH'||key==='\x1b[1~')this.fleet.edit(0,text.length,text,0)
   else if(key==='\x1b[F'||key==='\x1bOF'||key==='\x1b[4~')this.fleet.edit(0,text.length,text,text.length)
   else if(key==='\n'||!/[\x00-\x1f\x7f]/.test(key))this.fleet.edit(cursor,cursor,key)
   return
  }
  if(this.review.key(key,!!this.events.readOnly?.()))return
  if(this.events.readOnly?.()){
   if(key==='\x1b'||key==='\x03')this.exitWorkerChat()
   return
  }
  const state=this.state(id),action=state.decodedKey(key),{text}=state.editor
  if(action==='send')return this.submitWorkerMessage(text)
  if(action==='escape'){
   const status=this.events.workers().find(w=>w.id===id)?.status
   if(status&&isLive(status))return this.events.action('tray.stop',id)
   if(!text&&key!=='\x03')return this.exitWorkerChat()
   state.edit(0,text.length,'')
  }
  this.renderDraft(id)
 }
 private cancelClipboardTransfer(){
  this.mediaDrop.cancelClipboard()
  if(!this.events.writeChild)this.composerImages.capture('type=read:status=ERROR')
  this.workerImages.reset()
 }
 private rejectClipboardPacket(){
  this.cancelClipboardTransfer()
  this.inputBuf=''
  this.inputFragments.length=0
  this.clipboardFragments=0
  this.oversizedClipboard=this.drainingClipboard=true
  this.mediaToast('Clipboard packet exceeds 256 KiB')
 }
 private discardPendingClipboard(){
  if(this.coordinatorPaste||this.discardPasteEnd!==undefined)return false
  if(this.drainingClipboard||this.inputBuf.startsWith(CLIPBOARD_OSC)){
   this.drainingClipboard=true
   this.inputBuf=this.inputBuf.endsWith('\x1b')?'\x1b':''
   this.inputFragments.length=0
   this.clipboardFragments=0
  }else if(!this.inputBuf||!CLIPBOARD_OSC.startsWith(this.inputBuf))return false
  this.discardClipboard=true
  if(this.localInputPending||this.drainingClipboard&&this.activeWorkerId)this.localInputPending=this.discardLocalInput=true
  else this.localInputPending=this.discardLocalInput=false
  if(!this.inputTimer&&!this.oversizedClipboard)this.scheduleInputTimeout(this.inputBuf!=='\x1b'||this.drainingClipboard)
  return true
 }
 private cancelSessionInput(){
  if(this.oversizedClipboard)return this.cancelPendingInput()
  if(this.discardPendingClipboard())return
  if(this.localInputPending&&this.inputBuf.startsWith('\x1b\x1b')){
   this.discardLocalInput=true
   return
  }
  if(this.localInputPending&&this.discardPasteEnd===undefined&&PASTE_START.startsWith(this.inputBuf)){
   this.discardPasteStart=this.inputBuf.length
   this.inputBuf=''
   this.localInputPending=this.discardLocalInput=false
  }
  this.cancelPendingInput()
 }
 cancelPendingInput(){
  if(!this.inputTimer&&!this.oversizedClipboard)return
  clearTimeout(this.inputTimer)
  this.inputTimer=undefined
  this.oversizedClipboard=false
  this.inputBuf=''
  this.inputFragments.length=0
  this.clipboardFragments=0
  this.localInputPending=this.discardLocalInput=this.drainingClipboard=this.discardClipboard=this.discardMediaFrame=false
 }
 private scheduleInputTimeout(clipboard:boolean){
  const request=this.workerRequest,address=this.fleet.address,page=this.donePage,roster=this.activeRoster
  this.inputTimer=setTimeout(()=>{
   if(this.discardLocalInput){
    this.inputTimer=undefined
    return
   }
   const escape=this.inputBuf.endsWith('\x1b')&&!this.inputBuf.endsWith('\x1b\x1b')&&!this.inputFragments.length
   const literal=/^\x1b\x1b[\[O]$/.test(this.inputBuf)?this.inputBuf[2]:''
   const local=this.localInputPending||this.drainingClipboard
   const discard=this.discardPasteEnd!==undefined||this.discardMediaFrame||this.discardClipboard
   this.cancelPendingInput()
   if(literal&&local&&!discard&&!page&&!roster&&request===this.workerRequest&&address===this.fleet.address)this.workerKey(literal)
   if(escape&&!discard){
    if(this.composerImages.previewOpen){this.dismissPreview();return}
    if(!local){
     const key=this.mediaDrop.keys('\x1b')
     if(key)this.events.writeChild?.(key)
    }else if(page===this.donePage){
     if(roster){if(roster===this.activeRoster)this.rosterAction(roster,'close')}
     else if(page)this.closeDonePage()
     else if(request===this.workerRequest&&address===this.fleet.address)this.workerKey('\x1b')
    }
   }
  },clipboard?2000:30)
 }
 input(chunk:Uint8Array,streaming=false):Uint8Array{
  try{return this.routeInput(chunk,streaming)}
  finally{this.appendToInput=undefined}
 }
 private routeInput(chunk:Uint8Array,streaming:boolean):Uint8Array{
  if(this.inputTimer){clearTimeout(this.inputTimer);this.inputTimer=undefined}
  let incoming=Buffer.from(chunk).toString('latin1')
  if(this.discardPasteStart){
   const suffix=PASTE_START.slice(this.discardPasteStart)
   incoming=this.inputBuf+incoming
   if(incoming.startsWith(suffix)){
    this.discardPasteEnd=0
    incoming=incoming.slice(suffix.length)
   }else if(suffix.startsWith(incoming)){
    this.inputBuf=incoming
    return Buffer.alloc(0)
   }else{
    const pending=PASTE_START.slice(0,this.discardPasteStart)+incoming
    if(/^\x1b\[[0-9:;]*(?:[u_~ABCDFH]|$)/.test(pending)){
     incoming=pending
     this.localInputPending=this.discardLocalInput=true
    }
   }
   this.inputBuf=''
   this.discardPasteStart=0
  }
  if(this.discardClipboard&&!this.drainingClipboard){
   const prefix=this.inputBuf+incoming.slice(0,INPUT_OSC.length)
   if(!prefix.startsWith(CLIPBOARD_OSC)&&!CLIPBOARD_OSC.startsWith(prefix)){
    this.discardClipboard=false
    if(this.discardLocalInput&&prefix.startsWith('\x1b]')&&!prefix.startsWith(INPUT_OSC)&&!INPUT_OSC.startsWith(prefix)){
     incoming=(this.inputBuf+incoming).slice(2)
     this.inputBuf=''
     this.drainingClipboard=true
    }else if(!this.discardMediaFrame&&!prefix.startsWith(INPUT_OSC)&&!INPUT_OSC.startsWith(prefix)&&
     !prefix.startsWith(INPUT_APC)&&!INPUT_APC.startsWith(prefix)&&
     !(this.discardLocalInput&&/^\x1b(?:\x1b|\[|O|\r|\n)/.test(prefix))){
     this.inputBuf=''
     this.localInputPending=this.discardLocalInput=false
    }
   }
  }
  if(this.discardMediaFrame&&this.inputBuf==='\x1b'&&incoming&&
   !'\r\n\x11[]_'.includes(incoming[0])&&incoming!=='O'&&!incoming.startsWith('OM')){
   this.inputBuf=''
   this.discardMediaFrame=false
  }
  if(this.inputBuf.length>=1024&&!this.inputBuf.endsWith('\x1b')&&!/[\x00-\x1f\x7f]/.test(incoming)){
   const clipboard=this.inputBuf.startsWith(CLIPBOARD_OSC)
   if(clipboard||this.surfaceKind==='acp'&&(this.inputBuf.startsWith(INPUT_OSC)||this.inputBuf.startsWith(INPUT_APC))){
    if(clipboard){
     this.clipboardFragments+=incoming.length
     if(this.inputBuf.length+this.clipboardFragments>=MAX_CLIPBOARD_PACKET){
      this.rejectClipboardPacket()
      return Buffer.alloc(0)
     }
    }
    this.inputFragments.push(incoming)
    if(clipboard)this.scheduleInputTimeout(true)
    return Buffer.alloc(0)
   }
  }
  const s=this.inputBuf+(this.inputFragments.length?this.inputFragments.splice(0).join(''):'')+incoming
  this.clipboardFragments=0
  const workerInput=()=>!this.nativeScreens.size&&!!(this.screen||this.donePage||this.activeRoster||
   !this.nativeOverlay&&(this.viewingWorkerId||this.workerRequest||this.fleet.address))
  const mainClipboard=this.inputBuf.length>0&&!this.localInputPending&&(CLIPBOARD_OSC.startsWith(s)||s.startsWith(CLIPBOARD_OSC))
  this.inputBuf=''
  let out='',i=0,local=!mainClipboard&&(this.localInputPending||workerInput())
  this.appendToInput=data=>{
   if(!out)return false
   out+=data
   return true
  }
  while(i<s.length){
   const rest=s.slice(i),osc=rest.startsWith(INPUT_OSC),pasteEnd=this.discardPasteEnd
   if(i)this.discardMediaFrame=false
   if(this.coordinatorPaste){
    const end=rest.indexOf(PASTE_END)
    if(end<0){
     const esc=rest.lastIndexOf('\x1b')
     const size=esc>=0&&PASTE_END.startsWith(rest.slice(esc))?esc:rest.length
     out+=this.mediaDrop.ordered(rest.slice(0,size));i+=size
     break
    }
    out+=this.mediaDrop.ordered(rest.slice(0,end+PASTE_END.length))
    i+=end+PASTE_END.length
    this.coordinatorPaste=false
    if(this.childWrites.length)out+=this.childWrites.splice(0).join('')
    local=workerInput()
   }else if(streaming&&rest==='\x1b')break
   else if(!this.drainingClipboard&&!local&&pasteEnd===undefined&&rest.startsWith(PASTE_START)){
    if(this.surfaceKind==='acp'&&this.events.writeChild){
     const end=rest.indexOf(PASTE_END,PASTE_START.length)
     if(end<0&&rest.length<MEDIA_PASTE_PROBE)break
     if(end>=0){
      const wasPending=this.mediaDrop.pending
      const replacement=this.mediaDrop.paste(Buffer.from(rest.slice(PASTE_START.length,end),'latin1').toString('utf8'))
      if(replacement!==undefined){
       if(replacement){
        const paste=PASTE_START+Buffer.from(replacement).toString('latin1')+PASTE_END
        out+=wasPending?this.mediaDrop.ordered(paste):paste
       }
       i+=end+PASTE_END.length
       continue
      }
     }
    }
    const start=this.mediaDrop.ordered(PASTE_START)
    this.coordinatorPaste=start?'live':'queued'
    out+=start;i+=PASTE_START.length
   }else if(!this.drainingClipboard&&!local&&rest.length>1&&PASTE_START.startsWith(rest)&&pasteEnd===undefined)break
   else if(this.drainingClipboard||rest.startsWith(CLIPBOARD_OSC)){
    const worker=this.activeWorkerId
    const start=this.drainingClipboard?0:CLIPBOARD_OSC.length
    if(this.discardClipboard)this.drainingClipboard=true
    else if(!this.drainingClipboard&&(local||pasteEnd!==undefined)){
     this.drainingClipboard=pasteEnd!==undefined||!!this.donePage||!!this.activeRoster||this.review.open||!!this.fleet.address||!worker||this.workerRequest?.id!==worker||
      this.discardLocalInput||!!this.events.readOnly?.()||!this.events.workers().find(w=>w.id===worker)?.supportsImages
     if(this.drainingClipboard&&worker&&!this.donePage&&!this.discardLocalInput)this.state(worker).unsupportedPaste()
    }
    const body=rest.slice(start)
    let end=body.search(/[\x00-\x1f\x7f]/)
    const wireSize=end<0?rest.length+1:start+end+(body[end]==='\x1b'?ST.length:1)
    if(!this.drainingClipboard&&wireSize>MAX_CLIPBOARD_PACKET)this.rejectClipboardPacket()
    if(this.oversizedClipboard){
     end=body.search(/\x07|\x1b\\/)
     if(end<0){
      i=s.length-(body.endsWith('\x1b')?1:0)
      break
     }
     this.oversizedClipboard=false
    }
    if(end<0||end===body.length-1&&body[end]==='\x1b'){
     if(this.drainingClipboard)i=s.length-(end<0?0:1)
     break
    }
    const terminator=body[end]==='\x07'?1:body.startsWith(ST,end)?2:0
    const length=start+end+terminator
    if(terminator&&!this.drainingClipboard){
     if(local&&worker){
      if(this.workerImages.capture(worker,body.slice(0,end),blob=>this.publishBlob(blob,false)))this.refreshWorkerImages()
     }else{
      if(this.surfaceKind==='acp'&&!this.events.writeChild)this.composerImages.capture(body.slice(0,end))
      const frame=rest.slice(0,length)
      const reply=this.surfaceKind==='acp'&&this.events.writeChild?this.mediaDrop.host5522(body.slice(0,end),frame):frame
      out+=reply
     }
    }
    const orphanEscape=!length&&this.discardLocalInput&&body[0]==='\x1b'&&!'\x1b[]O_'.includes(body[1])
    i+=orphanEscape?1:length
    this.drainingClipboard=this.discardClipboard=false
    this.discardLocalInput=false
    local=workerInput()
   }else if(osc||rest.startsWith(INPUT_APC)){
    let esc=-1,bel=-1
    for(let j=2;j<rest.length;j++){
     const c=rest.charCodeAt(j)
     if(c===0x1b){esc=j;break}
     if(osc&&c===0x07){bel=j;break}
    }
    const finish=bel>=0?bel:esc>=0&&rest.charCodeAt(esc+1)===0x5c?esc:-1
    if(pasteEnd!==undefined&&esc>=0&&esc+1<rest.length&&(finish<0||esc<finish)){
     this.discardPasteEnd=0
     i+=esc
     continue
    }
    if(finish<0){
     if(esc>=0&&esc+1<rest.length){
      i+=esc
      continue
     }
     break
    }
    const length=finish+(finish===esc?2:1)
    const roster=this.activeRoster
    const frame=this.rewriteAckFrame(Buffer.from(rest.slice(0,length),'latin1').toString('utf8'),osc)
    if(frame){
     const handled=this.handleInputFrame(frame,osc)
     if(handled!==true)out+=Buffer.from(handled||frame).toString('latin1')
    }
    if(pasteEnd===undefined){
     if(this.discardLocalInput||!local||roster&&!this.activeRoster)local=workerInput()
     this.discardLocalInput=false
    }
    i+=length
   }else if((rest.length>1||pasteEnd!==undefined)&&(INPUT_OSC.startsWith(rest)||INPUT_APC.startsWith(rest)||CLIPBOARD_OSC.startsWith(rest)))break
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
    const top=this.topLayer
    const guard=top?.picker&&top.hub&&!this.nativeScreens.size&&this.rosterReadOnly(this.agents)
    if((guard||streaming&&(this.mediaDrop.pending||this.discardMediaFrame))&&/^\x1b(?:\[[0-9:;?>=]*|O)$/.test(rest))break
    const next=s.indexOf('\x1b',i+1),end=next<0?s.length:next
    const keys=guard?readOnlyHubKeys(s.slice(i,end),top.mutations):s.slice(i,end)
    if(this.composerImages.previewOpen&&/^(?:\x1b|\x1b\[27(?:;[0-9:]*)?u)$/.test(keys)){this.dismissPreview();i=end;continue}
    if(keys&&!this.nativeScreens.size)this.rosterDraw=undefined
    if(!this.discardMediaFrame&&!this.nativeScreens.size)this.observeMainKeys(keys)
    const data=this.mediaDrop.pending&&!this.discardMediaFrame&&!keys.startsWith('\x1b')
     ?this.mediaDrop.ordered(keys):this.mediaDrop.keys(keys,this.discardMediaFrame)
    out+=data
    i=end
   }else if(rest.startsWith(PASTE_START)){
    if(this.discardLocalInput||this.donePage||this.activeRoster){
     this.discardPasteEnd=0
     i+=PASTE_START.length
     continue
    }
    const end=rest.indexOf(PASTE_END,PASTE_START.length)
    if(end<0)break
    const id=this.activeWorkerId
    if(this.fleet.address){
     const {cursor}=this.fleet.address.draft
     this.fleet.edit(cursor,cursor,Buffer.from(rest.slice(PASTE_START.length,end),'latin1').toString('utf8'))
    }else if(id&&this.workerRequest?.id===id&&!this.events.readOnly?.()){
     const state=this.state(id),{cursor}=state.editor
     const pasted=Buffer.from(rest.slice(PASTE_START.length,end),'latin1').toString('utf8')
     if(!this.review.key(pasted,false)){
      state.edit(cursor,cursor,pasted,undefined,true)
      this.renderDraft(id)
     }
    }
    i+=end+PASTE_END.length
    this.discardLocalInput=false
   }else{
    if(rest.startsWith(ST)){i+=ST.length;continue}
    if(streaming&&rest==='\x1b\x1b'||/^\x1b\x1b?(?:\[[0-?]*[ -/]*|O)$/.test(rest))break
    const key=rest.match(/^(?:\x1b\x1b?(?:\[[0-?]*[ -/]*[@-~]|O[@-~])|\x1b[bf\x7f\x08\r\n\x1b]|[^\x00-\x1f\x7f]+)/)?.[0]
    if(!key&&rest[0]==='\x1b'&&rest.length>1){i++;continue}
    if(!this.discardLocalInput){
     const roster=this.activeRoster
     if(!this.screen&&!this.donePage)this.rosterDraw=undefined
     if(roster||this.donePage){
      const text=workerKeyText(key??rest[0])
      const frame=roster?this.rosterKey(roster,text):this.doneKey(this.donePage!,text)
      if(frame)out+=Buffer.from(frame).toString('latin1')
      if(roster&&!this.activeRoster)local=workerInput()
     }else this.workerKey(this.inputDecoder.decode(Buffer.from(key??rest[0],'latin1'),{stream:true}))
    }else local=workerInput()
    this.discardLocalInput=false
    i+=key?.length??1
   }
  }
  this.inputBuf=this.oversizedClipboard&&i<s.length?'\x1b':s.slice(i)
  this.localInputPending=local&&!this.coordinatorPaste&&!!this.inputBuf
  if(!this.localInputPending&&!this.drainingClipboard)this.discardLocalInput=false
  if(i)this.discardMediaFrame=false
  if(this.oversizedClipboard)return Buffer.from(out,'latin1')
  if(this.drainingClipboard||this.inputBuf.startsWith(CLIPBOARD_OSC)||this.discardClipboard&&this.inputBuf!=='\x1b')this.scheduleInputTimeout(true)
  else if(streaming&&(this.inputBuf==='\x1b'||this.inputBuf.startsWith('\x1b\x1b'))&&!this.coordinatorPaste&&this.discardPasteEnd===undefined)this.scheduleInputTimeout(false)
  return Buffer.from(out,'latin1')
 }
 private coordinatorSend(j:any){
  return j.ev==='send'&&this.composerInputId&&(j.sf===undefined||j.sf===this.surfaceId||
   typeof j.sf==='string'&&j.sf.startsWith(workerScreenPrefix))&&
   (j.id===this.composerInputId||typeof j.id==='string'&&/^orch\.(?:worker|to)\.input\./.test(j.id))&&
   typeof j.text==='string'&&(receiptPattern.test(j.text)||remoteReceiptPattern.test(j.text)||parsePeerMessageWake(j.text)||parseHandoffHeader(j.text))
 }
 private rewriteAckFrame(frame:string,osc:boolean){
  const other=this.discardPasteEnd===undefined?frame:''
  try{
   const start=(osc?INPUT_OSC:INPUT_APC).length
   const verb=frame.slice(start,start+2)
   if(verb!=='e;'&&verb!=='r;')return other
   const prefix=frame.slice(0,start+2),suffix=frame.endsWith(ST)?ST:'\x07'
   const j=JSON.parse(frame.slice(prefix.length,-suffix.length))
   if(!other&&verb==='e;'&&this.coordinatorSend(j))return frame
   if(other&&j.r==='hello'){
    this.mediaDrop.nativeMedia=this.composerImages.stableKeys=false
    if(Array.isArray(j.kinds)){
     const web=this.helloKinds?.has('web')??true
     const image=!this.helloKinds||this.helloKinds.has('image')
     this.helloKinds=new Set(j.kinds)
     this.readPreviews.invalidate()
     const images=this.helloKinds.has('image')
     if(image&&!images)this.resetWorkerReadPreviews()
     if(this.helloKinds.has('web')!==web)this.refreshWebCapability()
     else if(images!==image)this.refreshWorkerReadPreviews()
    }
    this.composerImages.enabled=!this.helloKinds||this.helloKinds.has('image')
    this.syncComposerPreview()
    this.composerImages.annotate=false
    if(Number.isSafeInteger(j.apc)&&j.apc>=128)this.apcLimit=Math.min(j.apc,65_536)
    this.credits=Number.isSafeInteger(j.credits)&&j.credits>0?j.credits:2
   }
   if(other&&j.r==='blobs'){
    const query=this.blobQueries.shift()
    if(query===undefined||query==='child')return other
    if(query==='stale')return ''
    const {id,worker}=query
    const pending=this.liveBlob(id)
    if(pending){
     if(!Array.isArray(j.have)||!j.have.includes(id)){
      if('bytes'in pending&&pending.bytes){
       const frame=tspBlob(pending.bytes,pending.mime,this.apcLimit)
       this.pendingControlFrames.push(worker===true&&!this.readPreviews.blob(id)?{id,send:frame,worker:true}:frame)
       this.markBlobSent(id)
      }else if(worker===true&&'staged'in pending&&pending.staged){
       this.readStagedWorkerBlob(id,pending)
      }else this.markBlobSent(id)
     }else this.markBlobSent(id)
    }
    if(this.pendingControlFrames.length)this.flushDecorations()
    return ''
   }
   if(other&&j.r==='hello'&&!Array.isArray(j.features)&&this.fleet.jobsEnabled){
    this.fleet.jobsEnabled=false
    this.refreshTray()
   }
   if(other&&(j.r==='hello'||j.ev==='features')&&Array.isArray(j.features)){
    if(j.features.includes('picker-tap'))this.mediaDrop.nativeMedia=this.composerImages.stableKeys=true
    const jobs=j.features.includes('jobs')&&j.features.includes('dock')
    if(jobs!==this.fleet.jobsEnabled){this.fleet.jobsEnabled=jobs;this.refreshTray()}
    this.composerImages.annotate=j.features.includes('annotate')
    // A dock-capable Tern can show the screen as a page even when it doesn't advertise inline placement.
    this.supportsWorkerScreen=j.features.includes('dock')||j.features.includes('inline')
    if(!this.supportsWorkerScreen&&this.screen){
     this.closeWorkerScreen()
     this.flushWorkerChat()
     void this.refreshWorkerChat()
    }
   }
   if(typeof j.sf==='string'&&j.sf.startsWith(donePagePrefix)){
    const page=this.donePage
    if(!page||page.id!==j.sf)return ''
    if(j.ev==='ack'||j.r==='ack'){
     if(Number.isSafeInteger(j.s)&&j.s>page.acked&&j.s<=page.sequence){
      page.acked=j.s
      this.drawDoneSelection(page)
     }
     return ''
    }
    return verb==='e;'?other:''
   }
   if(typeof j.sf==='string'&&j.sf.startsWith(workerScreenPrefix)){
    if(!this.screen||j.sf!==this.screen.id)return verb==='e;'&&j.ev==='send'?other:''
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
   this.acknowledgeRosterFrame(j.s)
   for(const s of this.outstandingMain){
    if(s>j.s)break
    this.outstandingMain.delete(s)
   }
   let mapped:number|undefined
   const forwardedAfter=this.rosterDraw?.selected?.forwardedAfter
   for(const [outS,childS] of this.outToChildS){
    if(outS>j.s)break
    if(forwardedAfter!==undefined&&outS>forwardedAfter)this.rosterDraw=undefined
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
   this.review.unmount()
   this.screenToastId=undefined
   this.screenToastOps.length=0
   this.screen=undefined
   this.exitWorkerChat()
   this.injectOps([...this.receiptVisibilityOps(false),...this.inlineAgentOps(),...this.overseerOps(),...this.remoteApprovalOps()])
   this.flushWidgets()
   this.notifyWorkerPinsClosed()
   return true
  }
  if(sf===this.surfaceId){
   this.clearWorkerPins()
   this.screen=undefined
   this.donePage=undefined
   this.workerRequest=undefined
   this.viewingWorkerId=null
   this.nativeScreens.clear()
   this.remoteApprovalMounted=undefined;this.remoteApprovalAnchor=null
   this.clearRemoteApproval(false)
  }
  if(this.nativeScreens.delete(sf)){
   this.flushWorkerChat()
   if(this.workerRequest)void this.refreshWorkerChat()
   return false
  }
  if(j.sf!==undefined&&j.sf!==this.surfaceId)return false
  const ids=new Set<string>(Array.isArray(j.ids)?j.ids:[j.id??j.sf])
  if(ids.has('orch.composer.chipPreview'))this.dismissPreview()
  if(ids.has('layer')||ids.has(this.surfaceId)){
   this.layers=[]
   this.layerMounted=false
   this.dismissPreview()
   this.syncComposerPreview()
  }else this.layers=this.layers.filter(layer=>!ids.has(layer.id))
  if(ids.has(rosterId)||ids.has('layer')||ids.has(this.surfaceId)){
   this.agents.selected=undefined
   this.agents.picker=undefined
  }
  if(ids.has('main')||ids.has(this.surfaceId)){
   this.agents.shortcuts=undefined
   this.clearIrc()
   this.mainSeen=false
  }
  const ops:any[]=[],changedWakes=new Set<string>()
  if(!ids.has('main'))for(const [root,prompt] of this.wakePrompts){
   if(ids.has(root)||!prompt.receipts.some(node=>ids.has(node.id)))continue
   for(const node of prompt.receipts)if(!ids.has(node.id))ops.push(['del',node.id])
   if(!prompt.hidden)this.hiddenMainIds.delete(root)
   ops.push(this.restoreWake(root,prompt,prompt.hidden||!!this.viewingWorkerId))
   prompt.receipts=[]
   prompt.expanded=undefined
  }
  for(const id of ids){
   if(typeof id!=='string')continue
   if(this.remoteApprovalMounted&&id===this.remoteApprovalMounted.id){this.remoteApprovalMounted=undefined;this.remoteApprovalAnchor=null}
   const workerWidget=parseWorkerWidgetId(id)
   if(workerWidget)this.unmountWorkerWidget(workerWidget.root)
   if(id==='main'){this.widgets.clear();this.liveWidgets.clear()}
   if(id.startsWith('orch.row.')||id.startsWith('orch.peer.out.')){
    const tool=this.toolCandidates.get(originalKey(id.replace(/^orch\.(?:row|peer\.out)\./,'')))
    if(tool?.row?.node.id===id){
     tool.evicted=true
     if(!ids.has(tool.id))this.releaseRow(tool,ops)
    }
   }
   if(id.startsWith('orch.widget.')){
    const widgetId=id.slice('orch.widget.'.length)
    this.mountedWidgets.delete(widgetId)
    this.widgets.delete(widgetId)
    this.liveWidgets.delete(widgetId)
   }
   if(id==='main'||this.nodeParent.has(id)||id.startsWith('orch.agent.wrap.'))this.forgetMainTree(id,ops,changedWakes,true)
   this.mainChildIds.delete(id);this.hiddenMainIds.delete(id)
   if(id==='main'){this.mainSeen=false;this.mainChildIds.clear();this.hiddenMainIds.clear();this.wakePrompts.clear();this.remoteApprovalMounted=undefined;this.remoteApprovalAnchor=null}
  }
  if(ids.has(this.surfaceId))this.resetBlobs()
  else this.retireBlobQueries(false)
  this.wakeReceiptOps(ops,changedWakes)
  this.coordinatorRows(ops)
  ops.push(...this.readPreviewOps())
  this.injectOps(ops.filter(([,id])=>!ids.has(id)))
  this.flushTray()
  this.flushRemoteApproval()
  return false
 }
 private routeBatch(action:'tray.stop'|'tray.kill',encoded:unknown){
  const native=this.nativeTray?.props
  if(this.events.readOnly?.()||!native?.readonly&&native?.batch===false)return
  const refs=batchRefs(encoded)
  if(!refs)return
  const workers=new Set(this.events.workers().map(w=>w.id))
  const remaining:string[]=[],selected=new Set<string>()
  for(const ref of refs){
   const alias=this.identity.worker(ref)
   const id=alias??ref
   if(!this.identity.native(ref)&&workers.has(id))selected.add(id)
   else if(!alias&&ref!==doneRef)remaining.push(ref)
  }
  for(const id of selected)this.events.action(action,id)
  if(remaining.length&&!native?.readonly&&(this.nativeTrayId||this.surfaceKind==='omp'))return JSON.stringify(remaining)
 }
 private handleInputFrame(frame:string,osc:boolean){
  try{
   const prefix=(osc?INPUT_OSC:INPUT_APC)+'e;'
   if(!frame.startsWith(prefix))return false
   const suffix=osc&&frame.endsWith('\x07')?'\x07':ST
   const j=JSON.parse(frame.slice(prefix.length,-suffix.length))
   const screen=this.screen&&j.sf===this.screen.id?this.screen:undefined
   const workerSurface=typeof j.sf==='string'&&j.sf.startsWith(workerScreenPrefix)
   if(this.coordinatorSend(j)){
    this.liveTurnSeen=true
    this.settleAcpDocument()
    if(!workerSurface&&j.id===this.composerInputId){this.acpUserSendPending=true;return false}
    if(workerSurface)j.sf=this.surfaceId
    j.id=this.composerInputId
    return prefix+JSON.stringify(j)+suffix
   }
   if(workerSurface&&!screen)return true
   if(this.handleRemoteApprovalInput(j))return true
   const page=this.donePage
   if(page&&page.id===(j.sf??j.id)&&j.ev!=='resize'){
    if(j.ev==='gone')this.closeDonePage(true,true)
    else if((j.ev==='action'||j.ev==='act')&&(j.act??j.action)==='orch.done.close')this.closeDonePage()
    else if((j.ev==='select'||j.ev==='activate')&&j.id==='orch.done.list'&&typeof j.item==='string'&&/^orch\.done\.\d+$/.test(j.item)){
     return this.chooseDone(page,Number(j.item.slice('orch.done.'.length)))||true
    }
    return true
   }
   if(typeof j.id==='string'&&j.id.startsWith(relayPrefix)){
    if(j.ev==='gone'&&(j.sf===undefined||j.sf===this.surfaceId)){
     this.mountedIrc.delete(j.id)
     this.forgetIrc(j.id)
    }
    return true
   }
   if(j.ev==='gone'){
    if(Array.isArray(j.ids)&&j.ids.some((id:unknown)=>typeof id==='string'&&id.startsWith(relayPrefix))){
     j.ids=j.ids.filter((id:unknown)=>{
      if(typeof id!=='string'||!id.startsWith(relayPrefix))return true
      if(j.sf===undefined||j.sf===this.surfaceId){
       this.mountedIrc.delete(id)
       this.forgetIrc(id)
      }
      return false
     })
     if(!j.ids.length)return true
     return this.handleGone(j)||prefix+JSON.stringify(j)+suffix
    }
    return this.handleGone(j)
   }
   if(j.ev==='resize'){
    const cols=Number.isSafeInteger(j.cols)&&j.cols>0,rows=Number.isSafeInteger(j.rows)&&j.rows>0
    if(cols)this.cols=j.cols
    if(rows)this.rows=j.rows
    if((cols||rows)&&this.cols&&this.rows)this.events.resize?.(this.cols,this.rows)
    return !!screen||!!page&&page.id===j.sf
   }
   if(!screen&&j.sf!==undefined&&j.sf!==this.surfaceId)return false
   if(!screen&&j.ev==='visible'&&typeof j.visible==='boolean'){
    this.paneVisible=j.visible
    if(!this.paneVisible)this.hideRosterDraw()
    else if(this.rosterDrain?.ackedHidden){
     this.finishRosterDraw(this.drawableHubs())
     this.flushDecorations()
    }
    return false
   }
   if(this.handleWidgetInput(j,screen))return true
   if(!screen&&this.handleOverseerInput(j))return true
   const state=screen?.agents??this.agents
   if(!screen&&this.consumeRosterDraw(j)){
    if(j.id===rosterId&&j.ev==='select'&&!this.discardLocalInput&&typeof j.item==='string')this.rosterAction(state,'navigate',j.item)
    return true
   }
   if(j.id===rosterId){
    if(this.discardLocalInput||state.selected===undefined)return true
    if(!['select','activate','action','act'].includes(j.ev))return true
    if(j.ev==='activate'||j.ev==='select')return this.rosterAction(state,j.ev,typeof j.item==='string'?j.item:undefined)||true
    const act=j.act??j.action
    return this.rosterAction(state,act,act==='tab'?j.value:undefined)||true
   }
   const worker=this.activeWorkerId
   if(worker&&worker===this.workerRequest?.id&&(!this.screen||screen)&&!this.discardLocalInput&&
    this.review.event(worker,j,!!this.events.readOnly?.()))return true
   if(j.ev==='toggle'){
    if(this.handleWorkerReadToggle(j,screen))return true
    if(typeof j.id==='string'&&j.id.startsWith('orch.chat.'))return true
   }
   if(screen&&!['edit','undo','redo','send','action','act','select'].includes(j.ev))return true
   if(['ack','hello','theme','visible','features'].includes(j.ev))return false
   if(this.discardLocalInput)return true
   const act=String(j.act??j.action??''),id=String(j.id??'')
   if(this.surfaceKind==='omp'&&this.rosterReadOnly(state)){
    const layer=this.layers.find(layer=>layer.id===id)
    const hub=layer?.picker&&layer.hub
    if(hub&&j.ev==='select')return true
    if(/^(kill|revive|stop|dismiss|dismiss_all)(?:[=:]|$)/.test(act)&&
     (hub||id==='orch.tray'||this.nativeTrayId&&this.inNativeTray(id,this.nativeTrayId)))return true
   }
   if(act==='orch.row.toggle'||act==='orch.receipt.toggle'||act==='orch.handoff.toggle'||act.startsWith('orch.row.toggle=')||act.startsWith('orch.receipt.toggle=')||act.startsWith('orch.handoff.toggle=')){
    if(!screen&&!worker&&(j.ev==='action'||j.ev==='act')){
     if(act.includes('='))this.toggleInline(act)
     else if(typeof j.value==='string'&&j.value)this.toggleInline(act+'='+j.value)
    }
    return true
   }
   if(id==='orch.jobs.tabs'){
    const fleet=screen?.fleet??this.fleet
    if(j.ev==='select'&&typeof j.item==='string')fleet.action('tray.open',j.item,j.item)
    else if((j.ev==='action'||j.ev==='act')&&act==='close-tab'&&typeof j.value==='string')fleet.action('orch.jobs.cancel',j.value,'tab')
    return true
   }
   if(screen&&j.ev==='select')return true
   if(this.surfaceKind==='acp'){
    const result=this.composerImages.event(id,j.ev,act,j.value,!!this.activeWorkerId||!!this.workerRequest)
    if(result!==undefined)return result
   }
   if(id.startsWith('orch.to.input.')){
    const a=this.fleet.address
    if(!a||id!=='orch.to.input.'+a.id||this.events.readOnly?.())return true
    if(j.ev==='send')void this.fleet.send(j.text)
    if(j.ev==='undo')this.fleet.undo()
    if(j.ev==='edit'&&typeof j.text==='string'&&[j.from,j.to,j.cursor].every(Number.isInteger)){
     if(typeof j.len==='number'&&j.len!==a.draft.text.length)this.injectOps([['set',id,a.draft]])
     else this.fleet.edit(j.from,j.to,j.text,j.cursor)
    }
    return true
   }
   if(act==='composer.to.clear'&&this.fleet.address){this.dispatch(act,j);return true}
   if((id==='orch.hud.todo'||id==='orch.worker.hud.todo')&&['activate','action','act'].includes(j.ev))return true
   const active=this.activeWorkerId
   if(this.screen&&!screen&&(id.startsWith('orch.worker.')||id.startsWith('orch.composer.')||act.startsWith('orch.worker_')))return true
   if(j.ev==='action'||j.ev==='act'){
    if(this.handleWorkerReadAction(act,j,screen))return true
    if(act==='agents.open'){
     if(!screen&&this.events.readOnly?.())this.rosterDrain??={frameHubs:new Map()}
     const readOnly=this.rosterReadOnly(state)
     if(!screen&&this.nativeOverlay&&!readOnly)return true
     const workers=this.events.workers()
     if(!workers.length&&!readOnly){
      if(state.selected!==undefined)this.rosterAction(state,'close')
      return !!screen||id==='orch.tray'
     }
     const hub=screen?this.nativeTrayId:id
     state.hub=this.surfaceKind==='omp'&&hub&&(this.nativeTray?.props.hub||this.dockNodes.get(hub)?.props.role==='omp.hud.seg')?hub:undefined
     const first=workers.find(w=>isLive(w.status))??workers[0]
     const rows=this.rosterRows(workers)
     if(state.selected===undefined)state.selected=first?workerRowId(first.id):rows.keys().next().value??null
     state.viewed=readOnly?undefined:this.viewedAgent(rows,screen)
     state.killTarget=undefined
     this.refreshRoster(state)
     return true
    }
    if(act.startsWith('focus:')&&j.item==null){
     const main=act==='focus:Main'
     const local=id===(screen?.composer??this.workerComposer)?.id||main&&(!!screen||id.startsWith('orch.'))
     if(!main&&!local&&!focusComposer(this.dockNodes.get(id)?.props))return !!screen||id.startsWith('orch.')
     const target=!main&&j.value==null&&this.identity.worker(act.slice(6))
     if(target){void this.openWorkerChat(target);return true}
     if(local){
      const composer=[...this.dockNodes].find(([,node])=>focusComposer(node.props))
      if(!composer){
       if(main&&this.workerRequest)this.exitWorkerChat()
       return true
      }
      j.id=composer[0]
      j.sf=this.surfaceId
     }
     if(this.workerRequest)this.exitWorkerChat()
     return local?prefix+JSON.stringify(j)+suffix:false
    }
    const name=act.split('=',1)[0]
    if(name==='fleet.thread'){
     const value=act===name?j.value:act.slice(name.length+1)
     return this.fleetThread(id,value,screen)
    }
    if(name==='tray.batch.stop'||name==='tray.batch.kill'){
     const value=this.routeBatch(name==='tray.batch.kill'?'tray.kill':'tray.stop',act===name?j.value:act.slice(name.length+1))
     if(!value)return true
     if(screen){
      if(!this.nativeTrayId)return true
      j.sf=this.surfaceId
      if(id==='orch.tray')j.id=this.nativeTrayId
     }
     if(act===name)j.value=value
     else if(j.act!=null)j.act=name+'='+value
     else j.action=name+'='+value
     return prefix+JSON.stringify(j)+suffix
    }
    if(name.startsWith('tray.batch.')&&(this.events.readOnly?.()||this.nativeTray?.props.readonly))return true
    if(trayMutation.test(name)){
     if(this.events.readOnly?.())return true
     if(this.nativeTray?.props.readonly){
      this.dispatch(act,j)
      return true
     }
    }
    if(/^(tray\.(open|thread|peek|stop|kill|dismiss|retry|model)|agent\.steer)$/.test(name)){
     const {ref}=actionTarget(act,j)
     if(this.identity.worker(ref)){
      this.dispatch(act,j)
      return true
     }
    }
    if(name==='tray.open'&&this.surfaceKind==='acp'){
     const ref=act===name?actionTarget(act,j).ref:act.slice(name.length+1)
     if(ref.startsWith(providerPrefix)){
      const tray=screen?.tray??this.tray
      const source=tray&&this.providerRows.get(tray)?.get(ref)
      const card=source?this.dockNodes.get(source):undefined
      if(this.nativeTrayId&&card?.parent===this.nativeTrayId&&card.props.item==='agent'&&card.props.ref){
       if(this.workerRequest)this.exitWorkerChat()
       if(this.peekRef){this.peekRef=null;this.refreshTray()}
       j.sf=this.surfaceId
       j.id=this.nativeTrayId
       if(j.act!=null)j.act=name
       else j.action=name
       j.value=card.props.ref
       delete j.ref
       return prefix+JSON.stringify(j)+suffix
      }
      const native=this.nativeTrayId&&this.dockNodes.get(this.nativeTrayId)
      if(!native||!native.children.some(child=>child===ref||this.dockNodes.get(child)?.props.ref===ref))return true
     }
    }
    if(name.startsWith('tray.')&&actionTarget(act,j).ref===doneRef&&name!=='tray.dismiss_all'){
     const native=this.nativeTrayId&&this.dockNodes.get(this.nativeTrayId)
     if(name==='tray.open'&&this.openDonePage())return true
     if(!native||!this.nativeCards(native).done){
      if(name==='tray.open'&&(!native||!native.children.some(child=>this.dockNodes.get(child)?.props.ref===doneRef)))return true
      if(!native||(screen?.tray??this.tray)?.c?.some(child=>child.id==='orch.tray.done')){
       this.dispatch(act,j)
       return true
      }
     }else if(name==='tray.open'||name==='tray.peek'){
      if(screen){
       if(screen.peek){screen.peek=null;screen.dirty=true;this.flushWorkerChat()}
       j.sf=this.surfaceId
      }else if(this.peekRef){this.peekRef=null;this.refreshTray()}
      if(id==='orch.tray'||id==='orch.tray.done')j.id=this.nativeTrayId
      if(name==='tray.open'&&this.workerRequest)this.exitWorkerChat()
      return prefix+JSON.stringify(j)+suffix
     }
    }
   }
   if(screen&&(j.ev==='action'||j.ev==='act')){
    const {name,ref}=actionTarget(act,j)
    if(name==='tray.dismiss_all'){
     this.dismissAllSettled(screen)
     if(this.nativeTrayId){
      if(id==='orch.tray')j.id=this.nativeTrayId
      j.sf=this.surfaceId
      return prefix+JSON.stringify(j)+suffix
     }
     return true
    }
    if(this.nativeTrayId&&(this.dockNodes.has(id)||id==='orch.tray'&&(name.startsWith('tray.')||name==='agent.steer')&&
     (ref?this.identity.native(ref)||!this.events.workers().some(w=>w.id===ref):!screen.peek))){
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
   if(!screen&&!workerField&&this.surfaceKind==='acp'){
    const sendClick=act==='click'&&(id==='dock.composer.bar.send'||this.dockNodes.get(id)?.props.role==='omp.composer.send')
    const submit=j.ev==='send'||(j.ev==='action'||j.ev==='act')&&(act==='submit'||sendClick)
    if(submit&&!this.discardMediaFrame)this.submittedPrompt(typeof j.text==='string'?j.text:undefined)
    if((this.mediaDrop.pending||this.discardMediaFrame)&&(submit||j.ev==='edit'||j.ev==='undo'||j.ev==='redo')){
     if(this.discardMediaFrame||!this.mediaDrop.ordered(Buffer.from(frame).toString('latin1'),submit))return true
    }
   }
   if(j.ev==='send'){
    if(!workerField)return !!screen||this.surfaceKind==='omp'&&!!this.viewingWorkerId
    if(currentField&&typeof j.text==='string')this.submitWorkerMessage(j.text)
    return true
   }
   if(['edit','undo','redo'].includes(j.ev)&&(active||workerField)){
    if(!active||active!==this.workerRequest?.id||this.events.readOnly?.())return true
    const state=this.state(active)
    if(id.startsWith('orch.worker.question.')){
     if(j.ev==='edit'&&state.forms.get(id.split('.')[3])?.edit(j))this.renderDraft(active)
    }else if(currentField){
     if(j.ev!=='edit')state.key(j.ev==='undo'?'\x1a':'\x19')
     else if(typeof j.text==='string'&&Number.isInteger(j.from)&&Number.isInteger(j.to)&&Number.isInteger(j.cursor)){
      if(typeof j.len!=='number'||j.len===state.editor.text.length)state.edit(j.from,j.to,j.text,j.cursor,true)
     }
     this.renderDraft(active)
    }
    return true
   }
   if(this.surfaceKind==='omp'||this.nativeTrayId){
    const {name,value,ref}=actionTarget(act,j)
    const ours=id.startsWith('orch.')&&!this.dockNodes.has(id)||name.startsWith('orch.')
    if(name==='tray.dismiss_all'){
     this.dismissAllSettled()
     return !this.nativeTrayId&&this.surfaceKind!=='omp'
    }
    const worker=(ours||!this.identity.native(ref))&&(ref===this.viewingWorkerId||ref===this.peekRef||this.events.workers().some(w=>w.id===ref))
    const job=this.fleet.hasJob(ref)
    if(ref&&!worker&&!job&&(name==='tray.peek'||name==='tray.open')&&!ours){
     if(this.peekRef!==null){this.peekRef=null;this.refreshTray()}
     return false
    }
    if(name==='tray.peek'){
     if(ref?!worker:this.peekRef===null)return false
    }else if(name==='fleet.tape'){
     if(this.surfaceKind==='omp'&&!ours&&!(this.fleet.tapeOpen&&(value??j.value)==='off'))return false
    }else if(/^(tray\.(open|thread|stop|kill|dismiss|retry)|agent\.steer)$/.test(name)){
     if(!ours&&!worker&&!job)return false
    }else if(!ours&&this.surfaceKind==='omp'){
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
 private dismissAllSettled(screen?:WorkerScreen){
  if(this.events.readOnly?.())return
  const settled=this.events.workers().filter(w=>!w.waiting&&(w.status==='done'||w.status==='stopped'||w.status==='failed'))
  const dismissed=new Set(settled.map(w=>w.id))
  for(const w of settled)this.events.action('tray.dismiss',w.id)
  if(screen){
   if(screen.peek&&(screen.peek===doneRef||dismissed.has(screen.peek))){screen.peek=null;screen.dirty=true;this.flushWorkerChat()}
  }else if(this.peekRef&&(this.peekRef===doneRef||dismissed.has(this.peekRef))){
   this.peekRef=null;this.refreshTray()
  }
 }
 private refreshWorkerMarkOps(ops:unknown[][],nodes:readonly ViewNode[],workerId:string){
  const workers=this.events.workers()
  const visit=(node:ViewNode)=>{
   if(node.k==='md'&&node.p){
    const beforeText=node.p.text
    const beforeMarks=JSON.stringify(node.p.marks??null)
    if(refreshWorkerProse(node,workerId,workers)){
     if(JSON.stringify(node.p.marks??null)!==beforeMarks)ops.push(['set',node.id,{marks:node.p.marks===undefined?null:node.p.marks}])
     if(node.p.text!==beforeText)ops.push(['text',node.id,'replace',node.p.text])
    }
   }
   if(node.c)for(const child of node.c)visit(child)
  }
  for(const node of nodes)visit(node)
 }
 private fleetThread(id:string,value:unknown,screen?:WorkerScreen){
  const target=typeof value==='string'?value.trim():''
  if(!target)return true
  const chat=screen?this.screen===screen&&this.workerRequest?.id===screen.workerId?screen.chat:undefined:
   !this.screen&&this.viewingWorkerId&&this.viewingWorkerId===this.workerRequest?.id?this.workerChat:undefined
  if(chat){
   let node:ViewNode|undefined
   const pending=[...chat]
   while(pending.length){
    const current=pending.pop()!
    if(current.id===id){node=current;break}
    if(current.c)pending.push(...current.c)
   }
   const hrefs=node?workerMarkHrefs(node):undefined
   if(hrefs?.has('agent://'+target)){
    const worker=this.events.workers().find(worker=>worker.id===target)
    if(worker){void this.openWorkerChat(worker.id);return true}
   }
   if(hrefs?.has('job://'+target)){
    const workerId=this.activeWorkerId
    const worker=workerId?this.events.workers().find(worker=>worker.id===workerId):undefined
    const job=worker?fleetJobs([worker],[]).find(job=>job.ref===target):undefined
    if(job&&(screen?.fleet??this.fleet).action('tray.open',job.ref,job.ref))return true
   }
   return true
  }
  const authored=this.markdownDisplay.authoredHrefs(id)
  if(!authored&&!id.startsWith('orch.page.')&&!id.startsWith('orch.chat.')&&(this.surfaceKind==='omp'||providerProfile(this.sourceAgent).id==='omp'))return false
  if(!authored)return true
  const agentHref='agent://'+target,jobHref='job://'+target
  if(authored.has(agentHref)){
   const worker=this.events.workers().find(worker=>worker.id===target)
   if(worker){void this.openWorkerChat(worker.id);return true}
  }
  if(authored.has(jobHref)){
   const jobs=fleetJobs(this.events.workers(),this.events.jobs?.())
   const job=jobs.find(job=>job.ref===target)
   if(job&&(screen?.fleet??this.fleet).action('tray.open',job.ref,job.ref))return true
  }
  return true
 }
 dispatch(act:string,j:any){
  if(this.handleWorkerReadAction(act,j,this.screen&&j.sf===this.screen.id?this.screen:undefined))return
  const{name,value:val,ref}=actionTarget(act,j)
  const target=name.startsWith('tray.')||name==='agent.steer'?this.identity.worker(ref):undefined
  const id=target??ref
  if(name==='tray.model'||target&&!this.events.workers().some(w=>w.id===target))return
  if(trayMutation.test(name)){
   if(this.events.readOnly?.())return
   if(this.nativeTray?.props.readonly&&name!=='tray.dismiss_all'&&!target){
    const local=j.id?.startsWith('orch.')&&j.id!=='orch.tray'&&!this.dockNodes.has(j.id)
    if(!local&&this.identity.native(ref)||!this.events.workers().some(w=>w.id===ref))return
   }
  }
  if(this.events.readOnly?.()&&/^orch\.worker_(send|interrupt|queue|steer)$/.test(name))return
  if(name==='tray.dismiss_all'){this.dismissAllSettled(this.screen);return}
  if(name==='orch.attach_image'){
   const request=this.workerRequest
   if(!request||request.id!==id||j.id!=='orch.worker.attach.'+id)return
   const state=this.state(id),text=state.editor.text
   const active=()=>this.activeWorkerId===id&&request===this.workerRequest&&state.editor.text===text&&
    !this.review.open&&!this.events.readOnly?.()&&this.events.workers().find(w=>w.id===id)?.supportsImages===true
   if(active())void this.workerImages.fromPath(id,text,request.cwd??this.currentCwd,active,blob=>this.publishBlob(blob,false)).then(added=>{
    if(!active())return
    if(added){state.edit(0,state.editor.text.length,'');this.renderDraft(id)}
    this.refreshWorkerImages()
   })
   return
  }
  if(name==='orch.remove_image'){
   const worker=this.activeWorkerId
   if(worker&&!this.events.readOnly?.()&&this.workerRequest?.id===worker&&j.id?.startsWith('orch.worker.images.'+worker+'.')){
    this.workerImages.drafts.set(worker,(this.workerImages.drafts.get(worker)??[]).filter(i=>i.id!==val))
    this.refreshWorkerImages()
   }
   return
  }
  const sendMode=name==='orch.worker_interrupt'?'interrupt':name==='orch.worker_queue'?'queue':name==='orch.worker_steer'?'steer':undefined
  if(name.startsWith('orch.worker_')&&name!=='orch.worker_send'&&!sendMode){
   const active=this.activeWorkerId
   if(active&&active===this.workerRequest?.id&&val&&!this.events.readOnly?.())this.state(active).action(name,val)
   return
  }
  if(name)this.events.traceAction?.(name,id)
  const nativeAgent=!target&&name==='agent.steer'&&j.item==='agent'&&!val&&j.id?.startsWith('dock.')&&!j.id.includes('tray')
  if(name==='agent.steer'&&!nativeAgent){
   if(this.workerRequest)this.exitWorkerChat()
   this.peekRef=null
   this.fleet.action(name,id,val??j.value)
   return
  }
  if(name!=='agent.steer'&&(this.screen?.fleet??this.fleet).action(name,id,val??j.value))return
  if(id===doneRef){
   if(name==='tray.open'){this.openDonePage();return}
   if(name!=='tray.peek')return
  }
  if(name==='tray.peek'&&this.screen){
   this.screen.peek=id||null;this.screen.dirty=true;this.flushWorkerChat()
  }else if(name==='tray.peek'){this.peekRef=id||null;this.refreshTray()}
  else if(name==='tray.open'||name==='tray.thread'||name==='agent.steer')void this.openWorkerChat(id)
  else if(name==='orch.exit_worker')this.exitWorkerChat()
  else if(name==='orch.worker_send'||sendMode){
   if(val&&val===this.activeWorkerId)this.submitWorkerMessage(this.state(val).editor.text,sendMode)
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
export function acpChildEnv(env:NodeJS.ProcessEnv,shimsDir:string,platform=process.platform,sourceAgent?:string,argv:string[]=[]):NodeJS.ProcessEnv{
 const child:NodeJS.ProcessEnv={...env,TERM_PROGRAM:env.TERM_PROGRAM??'tern',TERN_ORCH_TSP_WRAPPED:'1'}
 const args=argv.slice(0,argv.includes('--')?argv.indexOf('--'):argv.length)
 if(args.includes('acp')&&args.some(arg=>arg==='--mode'||arg.startsWith('--mode=')))child.TERN_ORCH_EXPLICIT_MODE='1'
 else delete child.TERN_ORCH_EXPLICIT_MODE
 const profile=sourceAgent?providerProfile(sourceAgent):undefined
 profile?.prepareEnv?.(child,{effort:env.TERN_ORCH_EFFORT})
 const pane=env.TERN_PANE||env.TERN_WINDOW_PANE
 if(pane)child.TERN_PANE=pane
 for(const key of ['TERN_WINDOW_PANE','TERN_WINDOW_SOCKET','TERN_PROMPT_FILE','TERN_ORCH_MCP_URL','TERN_ORCH_MCP_TOKEN','TERN_ORCH_VISUAL_AGENT','TERN_ORCH_REAL_COPILOT'])delete child[key]
 const windows=platform==='win32',pathApi=windows?win32:posix,separator=windows?';':':'
 const normalize=(path:string)=>windows
  ?win32.normalize(path.replace(/^"(.*)"$/,'$1')).replace(/\\+$/,'').toLowerCase()
  :posix.normalize(path).replace(/\/+$/,'')
 const copilotShim=pathApi.join(shimsDir,'copilot-acp')
 const emojiLauncher=env.TERN_EMOJI_LAUNCHER?.trim()
 const emojiShims=emojiLauncher&&pathApi.isAbsolute(emojiLauncher)?pathApi.join(pathApi.dirname(pathApi.dirname(emojiLauncher)),'shims'):undefined
 const shimDirs=[shimsDir,copilotShim,...(emojiShims?[emojiShims]:[])]
 const preparePath=(path:string|undefined)=>shimDirs.reduce((current,dir)=>stripShimsFromPath(current,dir,platform),path)
 child.TERN_PATH_PREPEND=preparePath(env.TERN_PATH_PREPEND)
 const isShim=(file:string|undefined)=>!!file&&shimDirs.some(dir=>normalize(pathApi.dirname(file))===normalize(dir))
 if(isShim(child.TERN_ACP)){
  const real=[env.TERN_ORCH_REAL_TERN,env.TERN_EMOJI_REAL_TERN,env.TERN_EXE].find(file=>file&&!isShim(file))
  child.TERN_ACP=real||'tern'
 }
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
function remoteJobsFrom(value:unknown):BackgroundJob[]|undefined{
 if(!Array.isArray(value))return
 const jobs:BackgroundJob[]=[],seen=new Set<string>()
 for(const raw of value){
  if(!raw||typeof raw!=='object')continue
  if(!('kind' in raw)||raw.kind!=='remote'||!('id' in raw)||typeof raw.id!=='string'||!/^(?:rj_[0-9a-f]{32}|rt_[0-9a-f]+(?:_\d+)?)$/.test(raw.id))continue
  if(!('sessionId' in raw)||typeof raw.sessionId!=='string'||!raw.sessionId||!('label' in raw)||typeof raw.label!=='string'||!raw.label.trim()||!('output' in raw)||typeof raw.output!=='string')continue
  if(!('startedAt' in raw)||typeof raw.startedAt!=='number'||!Number.isFinite(raw.startedAt)||!('status' in raw))continue
  const status=raw.status
  if(status!=='running'&&status!=='paused'&&status!=='done'&&status!=='failed'&&status!=='stopped'&&status!=='unlisted')continue
  const unsettled=status==='running'||status==='paused'
  const stage=status==='paused'&&raw.id.startsWith('rj_')&&'remoteStage' in raw?raw.remoteStage:undefined
  const endedAt=!unsettled&&'endedAt' in raw&&typeof raw.endedAt==='number'&&Number.isFinite(raw.endedAt)?raw.endedAt:undefined
  const key='remote\0'+raw.id
  if(seen.has(key))continue
  seen.add(key)
  const command='command' in raw&&typeof raw.command==='string'&&raw.command?raw.command.slice(0,2048):undefined
  const cwd='cwd' in raw&&typeof raw.cwd==='string'&&raw.cwd?raw.cwd:undefined
  const exitCode='exitCode' in raw&&typeof raw.exitCode==='number'&&Number.isInteger(raw.exitCode)?raw.exitCode:undefined
  const cancellable='cancellable' in raw&&raw.cancellable===true
  jobs.push({
   id:raw.id,sessionId:raw.sessionId,kind:'remote',label:raw.label.trim().slice(0,200),
   ...(command?{command}:{}),...(cwd?{cwd}:{}),startedAt:raw.startedAt,
   ...(endedAt!=null?{endedAt}:{}),...(exitCode!=null?{exitCode}:{}),
   ...(stage==='connecting'||stage==='awaiting_approval'||stage==='dispatching'?{remoteStage:stage}:{}),
   status,output:raw.output.slice(-outputLimit),cancellable:unsettled&&cancellable,
  })
 }
 return jobs
}
export function createTrayBridge(o:{
 pane:string;sourceAgent?:string;proxy:()=>TspProxy;
 onWorkers:(workers:TrayWorkerSnapshot[])=>void;
 onRemoteJobs?:(jobs:BackgroundJob[])=>void;
 request:(path:string,body:any,write?:boolean)=>Promise<any>|undefined;
 setMode?:(mode:NormalizedPermissionMode)=>void;
 setModel?:(model:string)=>void;
 isReadOnly:()=>boolean;
}){
 const isOmp=o.sourceAgent?providerProfile(o.sourceAgent).id==='omp':false
 const managedAcp=!!(o.pane&&o.sourceAgent&&!isOmp)
 let syncedWritable=false,switching=false,remoteKey=''
 let snapshot=Promise.withResolvers<boolean>()
 let attached:TspProxy|undefined
 const wakes=managedAcp?new AcpWakes({
  request:(path,body)=>o.request(path,body),
  ready:urgent=>!switching&&!o.isReadOnly()&&!!attached?.acpWakeReady(urgent),
  send:(text,urgent)=>attached?.sendAcpWake(text,urgent),
 }):undefined
 const attach=()=>{
  if(!wakes)return
  const proxy=o.proxy()
  if(!proxy)return
  if(attached===proxy)return
  if(attached)attached.setAcpWakes(undefined)
  attached=proxy
  proxy.setAcpWakes(wakes)
 }
 const loadThumbnail=async(workerId:string,thumbnail:WorkerThumbnail)=>{
  if(!workerId||typeof thumbnail?.id!=='string'||!/^[0-9a-f]{64}$/.test(thumbnail.id))return
  if(typeof thumbnail.mime!=='string'||!/^image\/[a-z0-9.+-]+$/i.test(thumbnail.mime))return
  const response=await o.request(`/api/workers/${encodeURIComponent(workerId)}/thumbnail?hash=${thumbnail.id}`,undefined)
  if(!response?.ok)return
  let bytes:Uint8Array
  try{bytes=new Uint8Array(await response.arrayBuffer())}catch{return}
  if(!bytes.byteLength||bytes.byteLength>MAX_BLOB_BYTES)return
  return bytes
 }
 return {
  tick(){attach();wakes?.tick()},
  observed(text:string,sessionId?:string){attach();wakes?.observed(text,sessionId);wakes?.tick()},
  async toolDetail(query:ToolDetailQuery){
   const ready=snapshot
   if(!await ready.promise||ready!==snapshot)return
   const params=new URLSearchParams(query)
   if(o.pane)params.set('pane',o.pane)
   const response=await o.request('/api/tool-detail?'+params,undefined)
   if(response?.ok)return await response.json() as Record<string,unknown>
  },
  loadThumbnail,
  switchSession(){switching=true;attach();o.proxy().resetMediaDrop()},
  modeChanged(mode:NormalizedPermissionMode){
   if(o.setMode)o.setMode(mode)
   else if(o.pane)void o.request(`/api/panes/${encodeURIComponent(o.pane)}/mode`,{mode},true)
  },
  modelChanged(model:string){
   if(o.setModel)o.setModel(model)
   else if(o.pane)void o.request(`/api/panes/${encodeURIComponent(o.pane)}/model`,{model},true)
  },
  reset(transcript:boolean){
   attach()
   snapshot.resolve(false)
   snapshot=Promise.withResolvers<boolean>()
   syncedWritable=false
   wakes?.reset(transcript)
   o.onWorkers([])
   remoteKey=''
   o.onRemoteJobs?.([])
   const resetTranscript=transcript&&(isOmp||switching)
   switching=false
   o.proxy().resetSession(resetTranscript)
  },
  event(m:any){
   if(m.type==='peer_relay'){
    if(!switching&&m.message)o.proxy().relaySibling(m.message)
    return
   }
   attach()
   wakes?.event(m)
   const proxy=o.proxy()
   if(m.type==='overseer'){proxy.setOverseer(m.overseer??undefined);return}
   if(m.type==='snapshot'||m.type==='update'&&'remoteApproval' in m)proxy.setRemoteApproval(m.remoteApproval??null)
   if(m.type==='snapshot')snapshot.resolve(true)
   if((m.type==='snapshot'||m.type==='update')&&Array.isArray(m.widgets))proxy.setWidgets(m.widgets)
   if(m.type==='render_widget'&&m.widget)proxy.mountWidget(m.widget)
   let jobsChanged=false
   if(m.type==='snapshot'||m.type==='update'){
    const next=Array.isArray(m.remoteJobs)?remoteJobsFrom(m.remoteJobs):m.type==='snapshot'?[]:undefined
    if(next){
     const key=JSON.stringify(next)
     if(key!==remoteKey&&(remoteKey!==''||next.length>0)){remoteKey=key;o.onRemoteJobs?.(next);jobsChanged=true}
    }
   }
   if(m.workers){o.onWorkers(m.workers);jobsChanged=true}
   if(jobsChanged)proxy.workersUpdated(!!o.pane)
   if(!o.isReadOnly()&&(m.type==='snapshot'||!syncedWritable)){
    syncedWritable=true
    if(!o.setMode)proxy.syncMode()
    if(!o.setModel)proxy.syncModel()
   }
   if(m.type==='worker_dirty'&&m.workerId)proxy.workerDirty(m.workerId)
   if(m.type==='inspect_worker'&&m.workerId)void proxy.openWorkerChat(m.workerId)
   if(m.type==='capture_transcript'&&m.requestId&&!o.isReadOnly()){
    const modeLabel=proxy.coordinatorModeLabel
    const body=m.modeOnly
     ?{request_id:m.requestId,...(modeLabel?{mode_label:modeLabel}:{})}
     :{request_id:m.requestId,turns:proxy.captureTranscript(),cwd:proxy.currentCwd??process.cwd(),source_agent:o.sourceAgent,...(modeLabel?{mode_label:modeLabel}:{})}
    void o.request(`/api/panes/${encodeURIComponent(o.pane)}/transcript`,body)
   }
   wakes?.tick()
  },
 }
}
export function nativeCommandModeLabel(argv:string[]){
 const program=(argv[0]?.split(/[/\\]/).at(-1)??'').toLowerCase().replace(/\.(?:exe|cmd|bat|com|ps1)$/,'')
 if(program!=='omp')return
 const valueFlags=new Set('--model --smol --slow --preset --goal --prewalk-into --plan-yolo-into --provider --api-key --system-prompt --system-prompt-template --append-system-prompt --agent-name --profile --cwd --config --add-dir --resume -r --restore --fork --session-dir --session-id --models --tools --thinking --service-tier --hook --extension -e --skills --skill --only-mcp --spinner-interval --max-fps --motion --prepaint --max-time --warn-cost --max-cost --plugin-dir --effort --mode'.split(' '))
 let plan=false,approval:string|undefined
 for(let k=1;k<argv.length;k++){
  const arg=argv[k]
  if(arg==='--')break
  if(arg==='--plan'){plan=true;continue}
  if(valueFlags.has(arg)){
   if(argv[k+1]==='--')break
   k++
   continue
  }
  let value:string|undefined
  if(arg.startsWith('--approval-mode='))value=arg.slice('--approval-mode='.length)
  else if(arg==='--approval-mode'){
   if(argv[k+1]===undefined||argv[k+1]==='--')break
   value=argv[++k]
  }
  if(value==='always-ask'||value==='always-ask-cached'||value==='write')approval=value
  else if(value==='yolo')approval=undefined
 }
 return plan?'plan':approval
}
export async function runTspWrap(argv:string[]){
 const sourceAgent=acpArgvAgent(argv)
 const isOmp=sourceAgent?providerProfile(sourceAgent).id==='omp':false
 const nativeModeLabel=isOmp?nativeCommandModeLabel(argv):undefined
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
 const childEnv=acpChildEnv(process.env,shimsDir,process.platform,sourceAgent,argv)
 configureVisuals(childEnv,sourceAgent,shimsDir)
 const cleanupCustomBridge=configureCustomSteeringBridge(childEnv,sourceAgent)
 if(cleanupCustomBridge)process.once('exit',cleanupCustomBridge)
 childEnv.TERN_ORCH_CONNECTION=connection
 const mcpRelay=!!(childEnv.TERN_ORCH_VISUAL_AGENT||childEnv.TERN_ORCH_REAL_COPILOT||cleanupCustomBridge)&&providerProfile(sourceAgent??'').id!=='devin'
 const foreground=sourceAgent&&!isOmp?foregroundJobs(childEnv,()=>proxy.refreshTray(),{
  mcpRelay,cwd:()=>proxy.currentCwd,
  onMode:mode=>proxy.setLiveMode(mode),
  onSteering:supported=>proxy.setAcpSteering(supported),
  onPrompt:(text,sessionId)=>bridge.observed(text,sessionId),
 }):undefined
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
 let workers:TrayWorkerSnapshot[]=[],remoteJobs:BackgroundJob[]=[]
 const jobs=()=>{
  const active=foreground?.jobs()??[]
  return remoteJobs.length?[...active,...remoteJobs]:active
 }
 const bridge=createTrayBridge({
  pane,sourceAgent,proxy:()=>proxy,
  onWorkers:next=>{workers=next},
  onRemoteJobs:next=>{remoteJobs=next},
  request:(path,body,write)=>tray.request(path,body,write),
  setMode:mode=>tray.setMode(mode),
  setModel:model=>tray.setModel(model),
  isReadOnly:()=>tray.readOnly,
 })
 const events:TspEvents={
  workers:()=>workers,readOnly:()=>tray.readOnly,
  toolDetail:bridge.toolDetail,
  widgetOpen:id=>{void tray.request('/api/widgets/'+encodeURIComponent(id)+'/open',{},true)},
  widgetEvent:(id,event,data)=>{
   if(!tray.readOnly)void tray.request('/api/widgets/'+encodeURIComponent(id)+'/event',{event,data},true)
  },
  workerPins:(workerId,dispatchId,surface,pins,closed)=>{
   void tray.request('/api/worker-pins/view',{worker_id:workerId,dispatch_id:dispatchId,surface,pins,...(closed?{closed:true}:{})},true)
  },
   resumeOutput:bytes=>process.stdout.write(bytes),
   loadThumbnail:bridge.loadThumbnail,
   openReadImage:path=>{
    const absolute=resolve(path)
    void (async()=>{
     try{
      const proc=Bun.spawn({cmd:[ternExe(),'open','--split','right',absolute],env:process.env,stdin:'ignore',stdout:'ignore',stderr:'pipe',windowsHide:true})
      const [code,stderr]=await Promise.all([proc.exited,proc.stderr?new Response(proc.stderr).text():Promise.resolve('')])
      if(code!==0)debug({event:'open-read-image-error',path:absolute,code,stderr:stderr.slice(-1000)})
     }catch(error){debug({event:'open-read-image-error',path:absolute,error:String(error)})}
    })()
   },
   workerView:async id=>{
    const result=await tray.request(`/api/workers/${encodeURIComponent(id)}/view`)
    if(result)try{return await result.json() as WorkerView}catch{}
   },
  jobs,
  cancelJob:async job=>{
   if(job.kind!=='remote')return {ok:false,error:'Only remote jobs can be cancelled'}
   const current=remoteJobs.find(item=>item.id===job.id)
   if(!current||fleetJobs([],[current])[0]?.ref!==job.ref||!current.cancellable||current.endedAt!=null)return {ok:false,error:'Remote job is no longer active'}
   const result=await tray.remoteJob(current.id)
   return result.ok?{ok:true}:{ok:false,error:result.error}
  },
  canCancelJob:job=>job.kind==='remote'&&remoteJobs.some(item=>fleetJobs([],[item])[0]?.ref===job.ref&&item.cancellable&&item.endedAt==null),
  retryWorker:async(id,dispatch_id)=>!!await tray.request('/api/workers/'+encodeURIComponent(id)+'/retry',{dispatch_id},true),
  submitPlan:async(id,input)=>{
   const response=await tray.request(`/api/workers/${encodeURIComponent(id)}/plan`,input)
   proxy.workerDirty(id)
   return !!response
  },
  sendWorker:async(id,task,mode,images)=>{
   const response=await tray.request('/api/workers/'+encodeURIComponent(id)+'/followup',{task,mode,images})
   if(response){proxy.workerDirty(id);return response.json().catch(()=>undefined)}
  },
  takeQueued:async(id,msg)=>(await tray.request('/api/workers/'+encodeURIComponent(id)+'/queue/'+encodeURIComponent(msg)+'/take',{}))?.json(),
  replyWorker:async(id,question_id,answer)=>!!(await tray.request('/api/workers/'+encodeURIComponent(id)+'/reply',{question_id,answer}))?.ok,
  ...(process.env.TERN_ORCH_WORKER_DRAFTS==='1'?{
   loadDraft:async(id:string)=>((await (await tray.request('/api/workers/'+encodeURIComponent(id)+'/draft',undefined,true))?.json()) as {text:string}|undefined)?.text,
   saveDraft:async(id:string,text:string)=>!!(await tray.request('/api/workers/'+encodeURIComponent(id)+'/draft',{text:text.length>65536?'':text},true))?.ok
  }:{}),
   action:(action,id)=>{
    if(!id||!workers.some(worker=>worker.id===id))return
    const base=`/api/workers/${encodeURIComponent(id)}`
    if(action==='tray.stop'||action==='tray.kill')void tray.request(base+'/stop',{close:action==='tray.kill'})
    else if(action==='tray.dismiss')void tray.request(base+'/dismiss',{})
   },
   overseerAction:(action,input)=>tray.overseerAction(action,input),
  remoteDecision:(requestId,decision)=>tray.remoteDecision(requestId,decision),
  resize:sendResize,traceAction:(act,id)=>debug({event:'tray-action',act,id}),
  modeChanged:bridge.modeChanged,
  modelChanged:bridge.modelChanged,
  nativeAgents:agents=>tray.setNativeAgents(agents),
  writeChild:data=>{p.stdin.write(Buffer.from(data,'latin1'))},
 }
 const identity=sourceAgent&&!isOmp?new SessionIdentityTracker(sourceAgent,id=>{bridge.switchSession();tray.switchTo(id);foreground?.select(id)}):undefined
 const proxy=new TspProxy(events,s=>writer.writeInjected(s),identity,sourceAgent?.toLowerCase(),undefined,nativeModeLabel)
 proxy.mediaGateway=!!sourceAgent&&!isOmp&&(providerProfile(sourceAgent).id==='copilot'||!!childEnv.TERN_ORCH_VISUAL_AGENT||!!cleanupCustomBridge)
 if(proxy.mediaGateway)proxy.imageRelay=foreground?.images
 const ticker=setInterval(()=>{proxy.tickTape();bridge.tick()},1000).unref()
 const writer=createInjectionWriter(proxy,s=>process.stdout.write(Buffer.from(s)))
 const tray=new TraySession({pane,connection,windowKey:process.env.TERN_WINDOW_KEY??'',provider:sourceAgent?.toLowerCase()},
  ()=>Bun.file(process.env.TERN_ORCH_BROKER??defaultBrokerPath()).json(),
  ()=>proxy.currentCwd??process.cwd(),
  bridge.reset,bridge.event,
  error=>debug({event:'broker-loop-error',error:String(error)}))
 const closeTray=async()=>{await proxy.flushWorkerDrafts();await tray.close(p.exitCode!==null)}
 const stopInput=()=>{
  process.stdin.off('data',forwardInput)
  proxy.cancelPendingInput()
  restoreRaw()
 }
 const interrupt=()=>{stopInput();void closeTray().finally(()=>process.exit(130))}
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
  stopInput()
  if(!fastStdin)process.stdin.pause()
  clearInterval(ticker)
  proxy.close()
  void foreground?.close()
  udp.close()
  cleanupCustomBridge?.()
  if(cleanupCustomBridge)process.off('exit',cleanupCustomBridge)
  process.off('exit',restoreRaw)
  process.off('SIGINT',interrupt)
  await closeTray()
 }
}
