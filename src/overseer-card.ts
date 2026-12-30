import type {ViewNode} from './fleet-chrome'
import type {Decision, Snapshot, Usage} from './overseer-types'

export type OverseerCardNode=ViewNode
export type OverseerCardOptions={readOnly?:boolean;editing?:string;editingPaged?:boolean;draft?:string;cursor?:number;hidden?:boolean;expanded?:boolean;sending?:boolean;error?:string;receipt?:string}
export const OVERSEER_CARD_ID='orch.overseer.card'
export const OVERSEER_EDITOR_ID=OVERSEER_CARD_ID+'.editor'

function text(id:string,role:string,value:string,extra:Record<string,any>={}):OverseerCardNode{
 return {id,k:'text',p:{role,text:value,...extra}}
}
function row(id:string,role:string,c:OverseerCardNode[],extra:Record<string,any>={}):OverseerCardNode{
 return {id,k:'row',p:{role,...extra},c}
}
function button(id:string,label:string,click:string):OverseerCardNode{
 return {id,k:'button',p:{text:label,actions:{click}}}
}
function oneLine(value:unknown){
 return typeof value==='string'?value.replace(/\s+/g,' ').trim():''
}
function plainText(value:unknown,limit=600){
 const text=typeof value==='string'?value.replace(/\r\n?/g,'\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g,''):''
 return clip(text.trim(),limit)
}
function clip(value:string,limit:number){
 return value.length<=limit?value:value.slice(0,Math.max(0,limit-1)).replace(/[\uD800-\uDBFF]$/,'')+'…'
}
function stateLabel(value:string){
 const state=oneLine(value).toLowerCase()
 if(!state)return 'Active'
 if(state==='on'||state==='enabled'||state==='running'||state==='active')return 'Active'
 if(state==='paused'||state==='pause')return 'Paused'
 if(state==='error'||state==='failed')return 'Error'
 return state.charAt(0).toUpperCase()+state.slice(1)
}
export function overseerPaused(snapshot:Pick<Snapshot,'state'>){
 return /^paus/i.test(oneLine(snapshot.state))
}
export function isActiveOverseerDecision(decision:Decision|undefined){
 return !!decision&&typeof decision.id==='string'&&!!decision.id&&decision.action==='pending'
}
export function latestOverseerDecision(snapshot:Pick<Snapshot,'history'>&{generation?:number},pendingOnly=false){
 let latest:Decision|undefined,latestAt=-Infinity
 for(const decision of snapshot.history??[]){
  if(!decision||typeof decision.id!=='string'||!decision.id)continue
  if(typeof snapshot.generation==='number'&&decision.generation!==snapshot.generation)continue
  if(pendingOnly&&decision.action!=='pending')continue
  const at=typeof decision.at==='number'&&Number.isFinite(decision.at)?decision.at:0
  if(!latest||at>latestAt){latest=decision;latestAt=at}
 }
 return latest
}
export function pendingOverseerDecision(snapshot:Pick<Snapshot,'history'>&{generation?:number}){
 return latestOverseerDecision(snapshot,true)
}
function overseerDecisionById(snapshot:Pick<Snapshot,'history'>&{generation?:number},id:string){
 for(const decision of snapshot.history??[]){
  if(!decision||decision.id!==id)continue
  if(typeof snapshot.generation==='number'&&decision.generation!==snapshot.generation)continue
  return decision
 }
}
function visiblePendingCount(snapshot:Pick<Snapshot,'history'>&{generation?:number}){
 let count=0
 for(const decision of snapshot.history??[]){
  if(!decision||typeof decision.id!=='string'||!decision.id)continue
  if(typeof snapshot.generation==='number'&&decision.generation!==snapshot.generation)continue
  if(decision.action==='pending')count++
 }
 return count
}
function pendingCount(snapshot:Snapshot){
 const visible=visiblePendingCount(snapshot)
 const reported=snapshot.pendingCount
 if(typeof reported==='number'&&Number.isFinite(reported))return Math.max(visible,Math.max(0,Math.floor(reported)))
 return visible
}
const modeLabels={steer:'Autopilot',advise:'Snitch',enforce:'Autopilot + guards',observe:'Observe (passive)'}
function modelLabel(snapshot:Snapshot){
 const config=snapshot.config
 if(!config)return
 if(config.backend==='local')return 'Local rules'
 return [[config.agent,config.model].filter(Boolean).join(' / '),config.effort].filter(Boolean).join(' · ')
}
function settingsLabel(snapshot:Snapshot){
 const config=snapshot.config
 if(!config)return
 return [config.cadence,config.scope].filter(Boolean).join(' · ')
}
function costLabel(cost:number|null|undefined,unknown=false){
 return typeof cost==='number'&&Number.isFinite(cost)
  ?`$${cost.toFixed(cost!==0&&Math.abs(cost)<0.01?4:2)}${unknown?' (partial)':''}`
  :unknown?'cost unknown':'cost n/a'
}
function usageLabel(usage:Usage|undefined){
 if(!usage)return 'No usage reported'
 const calls=`${usage.calls} ${usage.calls===1?'call':'calls'}`
 const tokens=`${usage.tokens.toLocaleString('en-US')} ${usage.tokens===1?'token':'tokens'}${usage.tokensUnknown?' (partial)':''}`
 const latency=`${Math.round(Number.isFinite(usage.latencyMs)?usage.latencyMs:0)}ms`
 return [calls,tokens,costLabel(usage.cost,usage.costUnknown),latency].join(' · ')
}
function summaryMeta(snapshot:Snapshot){
 const usage=snapshot.usage
 return clip([modelLabel(snapshot),`${usage?.calls??0} ${usage?.calls===1?'call':'calls'}`,costLabel(usage?.cost,usage?.costUnknown)].filter(Boolean).join(' · '),56)
}
function ruleLabel(rule:string){
 return oneLine(rule).replaceAll('-',' ')||'finding'
}
function outcomeLabel(action:string){
 switch(action){
  case 'queued':return 'Correction queued'
  case 'injected':
  case 'delivered':return 'Correction delivered'
  case 'recovered':return 'Recovery verified'
  case 'escalated':return 'Escalated'
 }
}
function decisionMeta(decision:Decision){
 const reference=[decision.workerId,decision.dispatchId].filter(Boolean).join(' · ')
 const action=outcomeLabel(decision.action)??oneLine(decision.action)
 return [action,ruleLabel(decision.rule),reference].filter(Boolean).join(' · ')
}
export function overseerCardNode(snapshot:Snapshot,options:OverseerCardOptions={}):OverseerCardNode{
 const id=OVERSEER_CARD_ID
 const paused=overseerPaused(snapshot)
 const state=stateLabel(snapshot.state)
 const mode=snapshot.config&&modeLabels[snapshot.config.mode]
 const editingId=typeof options.editing==='string'&&options.editing?options.editing:undefined
 const editing=editingId?overseerDecisionById(snapshot,editingId):undefined
 const editingPaged=options.editingPaged===true&&!!editingId&&!editing
 const pending=isActiveOverseerDecision(editing)?editing:(editingPaged?undefined:pendingOverseerDecision(snapshot))
 const latest=latestOverseerDecision(snapshot)
 const actionable=!!pending&&!paused
 const visiblePending=visiblePendingCount(snapshot)
 const totalPending=pendingCount(snapshot)
 const pendingNotice=totalPending>visiblePending?`${totalPending-visiblePending} more pending in history`:undefined
 const showPending=!paused&&totalPending>0
 const actionError=plainText(options.error,300)
 const delivery=oneLine(options.receipt??snapshot.delivery)
 const outcome=latest&&outcomeLabel(latest.action)
 const escalated=latest?.action==='escalated'
 const expanded=options.expanded===true||!!snapshot.error||!!actionError||!!delivery||showPending||escalated
 const head=['Overseer',mode,state,outcome,showPending?`${totalPending} pending`:undefined].filter(Boolean).join(' · ')
 const tone=snapshot.error||actionError||delivery==='unavailable'?'error':paused||showPending||escalated?'warning':latest?.action==='recovered'?'success':'info'
 const children:OverseerCardNode[]=[]
 if(snapshot.error)children.push(text(id+'.error','orch.overseer.error',plainText(snapshot.error,400),{tone:'error'}))
 if(actionError)children.push(text(id+'.actionError','orch.overseer.actionError',actionError,{tone:'error',wrap:'word'}))
 if(delivery)children.push(text(id+'.receipt','orch.overseer.receipt','Delivery: '+(delivery==='injected'?'delivered':delivery),{tone:delivery==='unavailable'?'error':delivery==='interrupted'?'warning':'info'}))
 if(pendingNotice)children.push(text(id+'.pendingMore','orch.overseer.pendingMore',pendingNotice,{tone:'muted'}))
 if(pending){
  children.push(text(id+'.message','orch.overseer.message',plainText(pending.message),{wrap:'word'}))
  children.push(text(id+'.rule','orch.overseer.rule',decisionMeta(pending),{tone:'muted'}))
  children.push(text(id+'.evidence','orch.overseer.evidence','Evidence: '+(oneLine(pending.evidence)?clip(oneLine(pending.evidence),300):'none'),{tone:'muted'}))
  if(actionable&&!options.readOnly){
   if(options.editing===pending.id){
    const draft=typeof options.draft==='string'?options.draft:pending.message??''
    const cursor=typeof options.cursor==='number'?Math.max(0,Math.min(options.cursor,draft.length)):draft.length
    const sending=options.sending===true
    children.push({id:OVERSEER_EDITOR_ID,k:'editor',p:{role:'orch.overseer.editor',placeholder:'Edit advice before sending',text:draft,cursor,maxLines:6,sendable:false,...(sending?{readonly:true}:{})}})
    const actions=[button(id+'.send',sending?'Sending…':'Send','overseer.send')]
    if(!sending)actions.push(button(id+'.cancel','Cancel','overseer.cancel'))
    children.push(row(id+'.edit.actions','orch.overseer.actions',actions,{gap:'sm',wrap:true}))
   }else{
    children.push(row(id+'.actions','orch.overseer.actions',[
     button(id+'.edit','Edit & send','overseer.edit='+encodeURIComponent(pending.id)),
     button(id+'.dismiss','Dismiss','overseer.dismiss='+encodeURIComponent(pending.id))
    ],{gap:'sm',wrap:true}))
   }
  }
 }else{
  if(latest){
   children.push(text(id+'.history','orch.overseer.history',decisionMeta(latest),{tone:'muted'}))
   children.push(text(id+'.message','orch.overseer.message',plainText(latest.message),{tone:'muted',wrap:'word'}))
   children.push(text(id+'.evidence','orch.overseer.evidence','Evidence: '+(oneLine(latest.evidence)?clip(oneLine(latest.evidence),300):'none'),{tone:'muted'}))
  }else children.push(text(id+'.empty','orch.overseer.empty','No findings yet.',{tone:'muted'}))
 }
 if(editingPaged&&!options.readOnly){
  const draft=typeof options.draft==='string'?options.draft:''
  const cursor=typeof options.cursor==='number'?Math.max(0,Math.min(options.cursor,draft.length)):draft.length
  const sending=options.sending===true
  children.push(text(id+'.editing','orch.overseer.editing','Editing a pending finding outside the current history page',{tone:'muted'}))
  children.push({id:OVERSEER_EDITOR_ID,k:'editor',p:{role:'orch.overseer.editor',placeholder:'Edit advice before sending',text:draft,cursor,maxLines:6,sendable:false,...(sending?{readonly:true}:{})}})
  const actions=[button(id+'.send',sending?'Sending…':'Send','overseer.send')]
  if(!sending)actions.push(button(id+'.cancel','Cancel','overseer.cancel'))
  children.push(row(id+'.edit.actions','orch.overseer.actions',actions,{gap:'sm',wrap:true}))
 }
 children.push(text(id+'.coverage','orch.overseer.coverage','Coverage: '+(oneLine(snapshot.coverage)||'No coverage reported'),{tone:'muted'}))
 const model=modelLabel(snapshot)
 if(model)children.push(text(id+'.model','orch.overseer.model',['Model: '+model,settingsLabel(snapshot)].filter(Boolean).join(' · '),{tone:'muted'}))
 children.push(text(id+'.usage','orch.overseer.usage','Usage: '+usageLabel(snapshot.usage),{tone:'muted'}))
 if(!options.readOnly){
  const controls:OverseerCardNode[]=[button(id+'.pause',paused?'Resume':'Pause',paused?'overseer.resume':'overseer.pause')]
  if(!paused)controls.push(button(id+'.review','Review now','overseer.review'))
  children.push(row(id+'.controls','orch.overseer.controls',controls,{gap:'sm',wrap:true}))
 }
 return {id,k:'card',p:{role:'orch.overseer.card',head,meta:summaryMeta(snapshot),tone,collapsible:true,collapsed:!expanded,hidden:!!options.hidden},c:children}
}
