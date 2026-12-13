import type {PlanRequest,WorkerView} from './types'
import {ReviewNotes,ReviewEditor,reviewButton,reviewItem,reviewList,reviewText,type ReviewNode} from './review-notes'

export type PlanDecision={questionId:string;dispatchId:string;decision:'approve'|'revise';feedback?:string}
export function planPermission(request:any){
 const tool=request.params?.toolCall
 const document=tool?.rawInput?.plan
 if(request.method!=='session/request_permission'||typeof document!=='string'||!document.trim()||
  !/^(exitplanmode|approveplan|requestplanapproval|reviewplan|submitplan)$/i.test(String(tool.toolName??tool.name??tool.title).replace(/[ _-]/g,'')))return
 const options=request.params?.options
 if(!Array.isArray(options))return
 const allow=options.filter(option=>option.kind==='allow_once')
 const reject=options.filter(option=>option.kind==='reject_once')
 if(allow.length!==1||reject.length!==1)return
 const approve=allow[0].optionId,revise=reject[0].optionId
 if(typeof approve!=='string'||typeof revise!=='string'||!approve||!revise||approve===revise)return
 return {document,approve,revise}
}

export function planSource(view:WorkerView){
 const last=view.dispatches.at(-1),request=view.planRequest
 if(request&&last?.status==='running'&&last.id===request.dispatchId&&view.worker.status==='running')return {document:request.document,request}
 const steps=view.plan??view.worker.plan
 return {document:steps?.length?'# Worker plan\n\n'+steps.map(step=>'- ['+(step.status==='completed'?'x':' ')+'] '+step.content).join('\n'):''}
}

type Comment={id:string;text:string;quote?:string;from?:number;to?:number}
export class PlanReview{
 readonly id='orch.plan.'+crypto.randomUUID()
 readonly editor=new ReviewEditor()
 private original:string
 private request?:PlanRequest
 private revision:string
 private jump?:number
 comments:Comment[]=[]
 document:string
 stale=false
 submitting=false
 constructor(view:WorkerView){
  const source=planSource(view)
  this.original=this.document=source.document
  this.request=source.request&&{...source.request}
  this.revision=this.version(view)
 }
 private version(view:WorkerView){
  return JSON.stringify([view.dispatches.at(-1)?.id,planSource(view),view.plan??view.worker.plan])
 }
 sync(view:WorkerView){
  if(this.version(view)===this.revision)return
  if(!this.request&&!this.dirty&&!this.stale&&!view.planRequest){
   this.original=this.document=planSource(view).document
   this.revision=this.version(view)
   this.jump=undefined
  }else this.stale=true
 }
 private get dirty(){return this.document!==this.original||!!this.comments.length||!!this.editor.text.trim()}
 feedback(){
  return ['Please revise the plan.',this.editor.text.trim(),
   ...this.comments.map(c=>'- '+(c.quote?'“'+c.quote+'” — ':'')+c.text),
   this.document!==this.original?'Proposed plan:\n'+this.document:''].filter(Boolean).join('\n\n')
 }
 event(event:any,readOnly:boolean):PlanDecision|string|undefined{
  const id=this.id,action=event.act??event.action
  if(typeof action==='string'&&action.startsWith(id+'.jump=')){
   this.jump=Number(action.split('=')[1])
   return
  }
  if(readOnly||this.submitting)return
  if(event.id===id+'.feedback')this.editor.edit(event)
  if(event.id===id+'.doc'){
   const value=event.value??event
   const comment=value.comment??event.comment??value
   const text=typeof value==='string'?value:value.text??value.markdown
   if(event.ev==='change'&&typeof text==='string')this.document=text
   if(event.ev==='comment'){
    const body=typeof comment==='string'?comment:comment.text??comment.body
    if(typeof body!=='string'||!body.trim())return
    const {from,to}=typeof comment==='string'?event:comment
    const key=String(comment.commentId??value.commentId??(comment.id!==event.id?comment.id:undefined)??crypto.randomUUID())
    const quote=comment.quote??comment.selection??(Number.isInteger(from)&&Number.isInteger(to)?this.document.slice(from,to):undefined)
    const entry={id:key,text:body,from,to,quote}
    this.comments=[...this.comments.filter(c=>c.id!==key),entry]
   }
   if(event.ev==='uncomment'){
    const key=typeof value==='string'?value:comment.commentId??value.commentId??comment.id
    this.comments=this.comments.filter(c=>c.id!==String(key))
   }
  }
  if(action===id+'.draft')return this.feedback()
  if(!this.request||this.stale)return
  const {questionId,dispatchId}=this.request
  if(action===id+'.approve'&&!this.dirty)return {questionId,dispatchId,decision:'approve'}
  if(action===id+'.revise')return {questionId,dispatchId,decision:'revise',feedback:this.feedback()}
 }
 render(readOnly:boolean):ReviewNode{
  const id=this.id,editable=!readOnly&&!this.submitting
  const headings=[...this.document.matchAll(/^#{1,6}[ \t]+(.+)$/gm)].map((m,i)=>reviewItem(id+'.heading'+i,m[1],id+'.jump='+i,this.jump===i))
  return {id,k:'overlay',p:{role:'omp.plan',size:'full',modal:true},c:[
   reviewButton(id+'.back','Back to worker',id+'.close'),
   reviewText(id+'.state',this.stale?'Plan changed or request closed. Your edits are local. Reopen to review the latest plan.':
    this.request?'Review the requested plan. Changes require revision.':'Local plan review'),
   {id:id+'.split',k:'row',p:{grow:1},c:[
    reviewList(id+'.toc','omp.plan.toc',headings),
    {id:id+'.doc',k:'doc',p:{role:'omp.plan.doc',text:this.document,edit:editable,comment:editable,comments:this.comments,jump:this.jump,grow:3}},
   ]},
   ...editable?[
    this.editor.render(id+'.feedback','omp.plan.feedback','Revision feedback'),
    reviewButton(id+'.draft','Send revision feedback to draft',id+'.draft'),
    ...this.request&&!this.stale?[
     ...this.dirty?[]:[reviewButton(id+'.approve','Approve',id+'.approve')],
     reviewButton(id+'.revise','Request Revision',id+'.revise')
    ]:[]
   ]:[],
  ]}
 }
}

export class WorkerReview{
 private view?:WorkerView
 private mounted?:ReviewNode
 private review?:PlanReview|ReviewNotes
 constructor(private refresh:()=>void,private insert:(text:string)=>void,private submit?:(id:string,input:PlanDecision)=>Promise<boolean>){}
 sync(view:WorkerView){
  this.view=view
  this.review?.sync(view)
 }
 get open(){return !!this.review}
 reset(){
  this.view=undefined
  this.review=undefined
 }
 draw(ops:any[],readOnly:boolean,update:(ops:any[],before:ReviewNode,after:ReviewNode)=>void,focus:string){
  const next=this.review?.render(readOnly)
  if(this.mounted&&this.mounted.id!==next?.id){
   ops.push(['del',this.mounted.id])
   if(focus)ops.push(['focus',focus])
   this.mounted=undefined
  }
  if(next){
   if(this.mounted)update(ops,this.mounted,next)
   else ops.push(['add',next.id,'layer',null,next])
  }
  this.mounted=next
 }
 unmount(){this.mounted=undefined}
 key(key:string,readOnly:boolean){
  if(!this.review)return false
  if(key==='\x1b')this.review=undefined
  else if(!readOnly&&!(this.review instanceof PlanReview&&this.review.submitting))this.review.editor.key(key)
  this.refresh()
  return true
 }
 event(worker:string,event:any,readOnly:boolean){
  const view=this.view
  if(!view||worker!==view.worker.id)return false
  const current=this.review
  const owned=typeof event.id==='string'&&/^orch\.(plan|review)\./.test(event.id)
  const activation=['action','act','activate'].includes(event.ev)
  let action=activation?event.act??event.action:''
  if(owned&&current&&this.mounted?.id===current.id&&activation){
   const find=(node:ReviewNode):ReviewNode|undefined=>{
    if(node.id===event.id)return node
    for(const child of node.c??[]){
     const found=find(child)
     if(found)return found
    }
   }
   const target=find(this.mounted)
   const item=target?.k==='list'?target.c?.find(n=>n.id===event.item||n.id===event.value):target
   const click=item?.p?.actions?.click
   if(!click||action&&action!==click)return true
   action=click
   event={...event,act:click}
  }
  if(!current){
   if(owned)return true
   if(!activation)return false
   if(action==='orch.review_plan'&&event.id==='orch.chat.'+worker+'.reviewPlan'&&planSource(view).document)this.review=new PlanReview(view)
   else if(typeof action==='string'&&action.startsWith('orch.review_diff=')){
    const dispatch=action.slice('orch.review_diff='.length)
    if(event.id==='orch.chat.'+worker+'.'+dispatch+'.review'&&view.tools.some(t=>t.dispatchId===dispatch&&t.diffs?.length))this.review=new ReviewNotes(dispatch,view)
   }else return false
  }else if(action===current.id+'.close')this.review=undefined
  else if(typeof event.id==='string'&&event.id.startsWith(current.id+'.')){
   if(!activation&&(event.act||event.action))return true
   const result=current.event(event,readOnly)
   if(result&&typeof result==='string'){
    this.review=undefined
    this.insert(result)
   }else if(typeof result==='object'&&current instanceof PlanReview&&this.submit){
    current.submitting=true
    void this.submit(worker,result).catch(()=>false).then(ok=>{
     if(this.review!==current)return
     if(ok)this.review=undefined
     else{current.stale=true;current.submitting=false}
     this.refresh()
    })
   }
  }else return owned||String(event.id??'').startsWith('orch.worker.')
  this.refresh()
  return true
 }
}
