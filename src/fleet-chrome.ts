import type {TrayWorkerSnapshot,WorkerStatus} from './types'
import {isActiveJob,jobDisplayStatus,type BackgroundJob} from './background-jobs'
import {jobHovercardNode,jobWidgetNode,parseJobProgress} from './job-progress'
import {providerProfile} from './provider-profiles'
import {formatModelLabel} from './model-icons'
import {formatWorkerToolRow,summarizeShellCommand,unwrapShellCommand} from './tool-display'

export function txt(id:string,role:string,text:string,extra:any={}){return{id,k:'text',p:{role,text,...extra}}}
export function row(id:string,role:string,c:any[],p:any={}){return{id,k:'row',p:{role,...p},c}}
export function col(id:string,role:string,c:any[],p:any={}){return{id,k:'col',p:{role,...p},c}}
export function btn(id:string,text:string,click:string){return{id,k:'button',p:{text,actions:{click}}}}
export function modelLine(w:TrayWorkerSnapshot){return[formatModelLabel(w.model,w.effort)||w.model,w.effort].filter(Boolean).join(' · ')}
export function oneLine(text:string){return text.replace(/\s+/g,' ').trim()}
export function isLive(status:WorkerStatus){return status==='running'||status==='queued'}

export type ViewNode={id:string;k:string;p?:Record<string,any>;c?:ViewNode[]}
export function updateView(ops:any[],before:ViewNode,after:ViewNode){
 const props:Record<string,any>={}
 const oldProps=before.p??{},newProps=after.p??{}
 if(after.k==='elapsed'&&oldProps.age!=null&&newProps.age!=null){
  if(oldProps.startedAt===newProps.startedAt&&oldProps.queued===newProps.queued)newProps.age=oldProps.age
  else props.age=newProps.age
 }
 if(after.k==='agent'){
  const newRun=oldProps.status!==newProps.status||oldProps.stats?.startedAt!==newProps.stats?.startedAt
  let clear:Record<string,null>|undefined
  for(const key of ['stats','tool']){
   const next=newProps[key],previous=oldProps[key]
   if(typeof next?.age!=='number'||next.age!==previous?.age||!newRun&&next.startedAt===previous.startedAt)continue
   ;(clear??={})[key]=null
   props[key]=next
  }
  if(clear)ops.push(['set',after.id,clear])
 }
 for(const key of new Set([...Object.keys(oldProps),...Object.keys(newProps)])){
  if(JSON.stringify(oldProps[key])===JSON.stringify(newProps[key]))continue
  if(key==='text'&&after.k==='md'&&typeof oldProps.text==='string'&&newProps.text?.startsWith(oldProps.text)){
   ops.push(['text',after.id,'append',newProps.text.slice(oldProps.text.length)])
  }else props[key]=newProps[key]??null
 }
 if(Object.keys(props).length)ops.push(['set',after.id,props])
 updateChildren(ops,after.id,before.c??[],after.c??[])
}
export function updateChildren(ops:any[],parentId:string,before:ViewNode[],children:ViewNode[],anchor:string|null=null,reorder=false,boundary?:{index:number;before:string}){
 const oldChildren=new Map(before.map(node=>[node.id,node])),ids=new Set(children.map(node=>node.id))
 for(const id of oldChildren.keys())if(!ids.has(id))ops.push(['del',id])
 for(let i=children.length-1;i>=0;i--){
  if(i===boundary?.index)anchor=boundary.before
  const node=children[i],old=oldChildren.get(node.id)
  if(old){
   if(reorder)ops.push(['move',node.id,parentId,anchor])
   updateView(ops,old,node)
  }
  else ops.push(['add',node.id,parentId,anchor,node])
  anchor=node.id
 }
}

export const doneRef='done'
const doneLimit=50
const urgency:Record<WorkerStatus,number>={failed:0,running:1,queued:1,done:2,stopped:3}
export type ProviderDone={id:string;name:string;status:'done'|'stopped';createdAt:number;summary?:string;model?:string}
type TrayTime=Pick<TrayWorkerSnapshot,'createdAt'|'activityAt'>
function newestFirst(a:TrayTime,b:TrayTime){
 return (b.createdAt??b.activityAt??0)-(a.createdAt??a.activityAt??0)
}
export function doneGroup(workers:TrayWorkerSnapshot[],peek:string|null,quietSlots=48,providers:ProviderDone[]=[]){
 const individual:TrayWorkerSnapshot[]=[],settled:(TrayWorkerSnapshot|ProviderDone)[]=[]
 const groupedProviders=new Set<string>()
 for(const w of workers){
  if(!w.waiting&&(w.status==='done'||w.status==='stopped'))settled.push(w)
  else individual.push(w)
 }
 for(let i=providers.length-1;i>=0;i--)settled.push(providers[i])
 const quiet=individual.length===0&&quietSlots>0
 if(!quiet||settled.length>quietSlots)settled.sort(newestFirst)
 if(quiet)for(const w of settled.splice(0,quietSlots))if('task' in w)individual.push(w)
 individual.sort((a,b)=>urgency[a.status]-urgency[b.status]||(isLive(a.status)?newestFirst(a,b):newestFirst(b,a)))
 if(!settled.length)return {individual,groupedProviders,settled}
 if(providers.length)for(const w of settled)if(!('task' in w))groupedProviders.add(w.id)
 const id='orch.tray.done',name=settled.length+(quiet?' more done':' done')
 const summary=settled.slice(0,3).map(w=>oneLine(w.name)).join(', ')+(settled.length>3?' +'+(settled.length-3):'')
 const card=col(id,'omp.tray.card',[
  row(id+'.head','omp.tray.head',[txt(id+'.name','omp.tray.name',name,{wrap:'none'})]),
  txt(id+'.summary','omp.tray.doing',summary,{wrap:'none'})
 ],{item:'done',ref:doneRef,count:settled.length,status:'done',look:true,aria:`${name}, finished and delivered, ${summary}`})
 const detail=peek===doneRef?col('orch.tray.peek','omp.tray.peek',[
  row(id+'.heading','omp.tray.peek.head',[txt(id+'.title','omp.tray.name',name,{wrap:'none'}),btn(id+'.close','Close','tray.peek=')]),
  col(id+'.list','omp.tray.done',[
   ...settled.slice(0,doneLimit).map(w=>{
    const key=id+'.'+w.id,external='task' in w
    return row(key,'omp.tray.done.item',[
     txt(key+'.dot','omp.tray.dot',''),txt(key+'.name','omp.tray.name',oneLine(w.name),{wrap:'none'}),
     txt(key+'.line','omp.tray.line',oneLine(w.summary??(external?w.task:'')),{wrap:'none'}),
     txt(key+'.meta','omp.tray.meta',external?modelLine(w):w.model??'',{wrap:'none'})
    ],{ref:w.id,status:w.status,actions:{click:'tray.open='+w.id}})
   }),
   ...(settled.length>doneLimit?[txt(id+'.more','omp.tray.done.more','+'+(settled.length-doneLimit)+' earlier')]:[])
  ])
 ],{ref:doneRef}):undefined
 return {individual,card,detail,groupedProviders,settled}
}

export function donePageOps(id:string,entries:{label:string;detail?:string}[]){
 const items=entries.map(({label,detail},i)=>({id:'orch.done.'+i,k:'item',p:{label:oneLine(label),detail:detail&&oneLine(detail)}}))
 const back=btn('orch.done.back','Back','orch.done.close')
 return [
  ['add','main',id,null,col('main','',[{id:'orch.done.list',k:'list',p:{selected:items[0].id},c:items}])],
  ['add','dock',id,null,row('dock','',[{...back,p:{...back.p,composerPart:'exit'}},txt('orch.done.hint','','Done · ↑ ↓ select · Enter open · Esc back',{wrap:'none'})])]
 ] as const
}

export function workerActions(id:string,w:TrayWorkerSnapshot,readOnly:boolean):ViewNode[]{
 const actions:ViewNode[]=[btn(id+'.open','Open','tray.open='+w.id)]
 if(!readOnly){
  if(isLive(w.status))actions.push(btn(id+'.stop','Stop','tray.stop='+w.id))
  else if(w.retryDispatchId)actions.push(btn(id+'.retry','Retry','tray.retry='+w.id))
  else if(w.retryDispatchId===null)actions.push(txt(id+'.unsupported','','Retry unavailable',{tone:'muted'}))
 }
 return actions
}

function elapsed(id:string,start:number,end?:number,role?:string){
 return {id,k:'elapsed',p:{...(role?{role}:{}),format:'short',startedAt:start,...(end==null?{age:Math.max(0,Date.now()-start)}:{stopped:Math.max(0,end-start)})}}
}
export function activity(w:TrayWorkerSnapshot){
 const times=w.events.map(e=>e.t0).filter(Number.isFinite)
 if(!times.length)return []
 const latest=Math.max(...times),series=Array<number>(12).fill(0)
 for(const time of times){
  const index=11-Math.floor((latest-time)/10000)
  if(index>=0)series[index]++
 }
 const current=[...w.events].reverse().find(e=>e.state==='run'&&e.t1==null)
 return [{id:w.id+'.spark',k:'chart',p:{role:'omp.hud.spark',kind:'spark',series:series.map(value=>({value,title:value+' tool starts in 10 s'})),title:'Recent tool starts per 10 seconds',aria:'Recent tool starts per 10 seconds'}},
  ...(current&&isLive(w.status)?[elapsed(w.id+'.activity.'+current.t0,current.t0)]:[])]
}

export type FleetJob=BackgroundJob&{ref:string;owner?:string}
export function fleetJobs(workers:TrayWorkerSnapshot[],foreground:BackgroundJob[]=[]){
 const jobs:FleetJob[]=[]
 function add(job:BackgroundJob,owner?:string){
  const ref='job-'+Buffer.from(JSON.stringify([owner,job.sessionId,job.kind,job.id])).toString('base64url')
  jobs.push({...job,owner,ref})
 }
 foreground.forEach(job=>add(job))
 for(const worker of workers)worker.jobs?.forEach(job=>add(job,worker.id))
 return jobs
}

function remotePauseLabel(job:FleetJob){
 if(job.kind!=='remote'||job.status!=='paused')return
 switch(job.remoteStage){
  case 'connecting':return 'Connecting'
  case 'awaiting_approval':return 'Awaiting approval'
  case 'dispatching':return 'Dispatching'
  default:return 'Unknown'
 }
}

function span(id:string,label:string,t0:number,t1:number|undefined,state:string,kind:string|undefined,target:object,exitCode?:number,command?:string){
 const timing={t0,t1:t1??undefined,state:exitCode!=null&&exitCode!==0?'err':state,exitCode}
 return row(id,'omp.tape.span',command?[row(id+'.cmd','omp.tape.cmd',[],{...timing,label:oneLine(command)})]:[],{...timing,label,kind,target})
}
export function tapeNode(workers:TrayWorkerSnapshot[],jobs=fleetJobs(workers),follow=true,readOnly=false,start?:number){
 const now=Date.now()
 const actions:{id:string;label:string}[]=[]
 const lanes=workers.map(w=>{
  const id='orch.tape.'+w.id
  const spans=w.events.map(e=>{
   const file=e.files?.find(Boolean)
   const target=file?{kind:'file',value:file}:{kind:'agent',value:w.id}
   const key=e.id??Buffer.from(JSON.stringify([e.dispatchId,e.toolCallId,e.t0])).toString('base64url')
   const {label,command}=formatWorkerToolRow(e)
   return span(id+'.'+key,label,e.t0,e.t1,e.state,e.kind,target,e.exitCode,command)
  })
  const menu=workerActions(id,w,readOnly).filter(a=>a.k==='button').map(a=>({id:a.p!.actions.click,label:a.p!.text}))
  actions.push(...menu.map(entry=>({...entry,label:w.name+' · '+entry.label})))
  return col(id,'omp.tape.lane',spans,{ref:w.id,name:w.name,kind:'agent',status:w.status,meta:modelLine(w),actions:{click:'tray.open='+w.id,menu}})
 })
 for(const j of jobs){
  const id='orch.tape.'+j.ref
  const status=jobDisplayStatus(j)
  const lane={kind:'job',ref:j.ref,status,name:j.label,meta:j.cwd,actions:{click:'tray.open='+j.ref}}
  const pause=remotePauseLabel(j)
  if(pause||(status!=='running'&&j.endedAt==null)){
   if(pause)lane.meta=j.cwd?pause+' · '+j.cwd:pause
   lanes.push(col(id,'omp.tape.lane',[],lane))
   continue
  }
  const command=j.command&&unwrapShellCommand(j.command)
  const label=j.command&&j.label===j.command?summarizeShellCommand(j.command):j.label
  lanes.push(col(id,'omp.tape.lane',[
   span(id+'.run',label,j.startedAt,j.endedAt,status==='running'?'run':status==='done'?'ok':'err',j.kind,{kind:'job',value:j.ref},j.exitCode,command)
  ],lane))
 }
 const first=Math.min(start??now,...lanes.flatMap(l=>l.c.map(s=>s.p.t0)))
 return {id:'orch.overlay.tape',k:'overlay',p:{role:'omp.overlay.tape',size:'full',modal:true},c:[col('orch.tape','omp.tape',lanes,{start:first,now,follow,actions:{menu:actions}})]}
}

export function jobsStrip(jobs:FleetJob[],enabled:boolean){
 if(!enabled)return
 const active=jobs.filter(j=>!j.owner&&isActiveJob(j))
 if(!active.length)return
 const rows=active.slice(0,3).map(j=>{
  const id='orch.job.'+j.ref,progress=parseJobProgress(j.output)
  const tail=progress?[progress.label,progress.stage].filter(Boolean).join(' · '):oneLine(j.output.slice(-80))
  return row(id,'omp.hud.job',[
   txt(id+'.hook','omp.hud.job.hook',''),
   txt(id+'.dot',j.status==='paused'?'omp.hud.job.dot.queued':'omp.hud.job.dot',''),
   txt(id+'.name','omp.hud.job.name',oneLine(j.label),{wrap:'none'}),
   ...(tail?[txt(id+'.tail','omp.hud.job.tail',tail,{wrap:'none',grow:1})]:[]),
   elapsed(id+'.time',j.startedAt,undefined,'omp.hud.job.time')
  ],{ref:j.ref,...(progress?{hovercard:jobHovercardNode(id+'.hc',j.label,progress)}:{}),actions:{click:'tray.open='+j.ref}})
 })
 const more=active.length>3?[row('orch.jobs.more','omp.hud.job.more',[
  txt('orch.jobs.more.hook','omp.hud.job.hook',''),
  txt('orch.jobs.more.text','','+'+(active.length-3)+' more')
 ],{actions:{click:'tray.open='+active[3].ref}})]:[]
 return col('orch.hud.jobs','omp.hud.jobs',[...rows,...more])
}

function jobTabTone(status:FleetJob['status']){
 return status==='failed'?'error':status==='done'?'success':status==='running'?'accent':'muted'
}
export function jobsOverlay(jobs:FleetJob[],selected:FleetJob,follow:boolean,output:string,canCancel:boolean|((job:FleetJob)=>boolean),notice?:{text:string;tone?:string}){
 const pause=remotePauseLabel(selected)
 const id='orch.jobs',progress=pause?undefined:parseJobProgress(output)
 const canCancelJob=(job:FleetJob)=>typeof canCancel==='function'?canCancel(job):canCancel
 const items=jobs.map(j=>({
  id:j.ref,label:oneLine(j.label),badge:remotePauseLabel(j)??(j.exitCode==null?j.status:'exit '+j.exitCode),tone:jobTabTone(j.status),
  title:j.command??j.label,
  ...(j.cancellable&&j.endedAt==null&&canCancelJob(j)?{close:'Cancel '+oneLine(j.label)}:{}),
 }))
 return {id:'orch.overlay.jobs',k:'overlay',p:{role:'omp.overlay.jobs',size:'full',modal:true},c:[
  col(id+'.body','',[
   row(id+'.bar','omp.jobs.bar',[
    {id:id+'.prefix',k:'icon',p:{role:'omp.jobs.prefix',name:'terminal'}},
    {id:id+'.tabs',k:'tabs',p:{role:'omp.jobs.tabs',active:selected.ref,items}},
    btn(id+'.follow',follow?'Pause':'Follow live','orch.jobs.follow'),
    btn(id+'.close','Close','orch.jobs.close')
   ]),
   col(id+'.detail','omp.jobs.detail',[
    txt(id+'.command','omp.jobs.command',selected.command??selected.label),
    ...(selected.cwd?[txt(id+'.cwd','omp.jobs.cwd',selected.cwd)]:[]),
    row(id+'.controls','omp.jobs.controls',[
     txt(id+'.status','omp.jobs.status',pause??selected.status+(selected.exitCode==null?'':' · exit '+selected.exitCode)),
     ...(!pause&&(selected.endedAt!=null||isActiveJob(selected))?[elapsed(id+'.time',selected.startedAt,selected.endedAt)]:[]),
     ...(selected.cancellable&&selected.endedAt==null&&canCancelJob(selected)?[btn(id+'.cancel','Cancel job','orch.jobs.cancel='+selected.ref)]:[]),
    ]),
    ...(notice?[txt(id+'.notice','',notice.text,{tone:notice.tone??'error'})]:[]),
    ...(progress?[col(id+'.widget','omp.jobs.widget',[jobWidgetNode(id+'.widget.body',selected.label,progress)])]:[]),
    {id:id+'.output',k:'code',p:{role:'omp.jobs.output',text:output,follow,scroll:true}}
   ],{grow:1})
  ])
 ]}
}

type Draft={text:string;cursor:number}
type Address={id:string;draft:Draft;undo:Draft[];pending?:boolean;error?:string}
type Retry={id:string;dispatch?:string;pending?:boolean;error?:string}
type FleetEvents={
 workers():TrayWorkerSnapshot[]
 readOnly?():boolean
 jobs?():BackgroundJob[]
 cancelJob?(job:FleetJob):void|Promise<{ok:boolean;error?:string}|void>
 canCancelJob?(job:FleetJob):boolean
 retryWorker?(id:string,dispatch:string):Promise<boolean>
 sendWorker?(id:string,text:string,mode:'steer'|'queue'):unknown
}

function addressNode(w:TrayWorkerSnapshot,a:Address){
 const id='orch.to'
 return col(id,'orch.address',[
  row(id+'.bar','omp.composer.to',[
   txt(id+'.name','omp.composer.to.name',w.name),
   txt(id+'.doing','omp.composer.to.doing',[w.status,w.doing??w.summary??w.task].filter(Boolean).join(' · '),{wrap:'none',grow:1}),
   btn(id+'.open','Open full chat','tray.open='+w.id),btn(id+'.clear','Clear','composer.to.clear')
  ],{ref:w.id,status:w.status}),
  row(id+'.line','omp.composer.line',[
   {id:id+'.input.'+w.id,k:'editor',p:{...a.draft,placeholder:'Message '+w.name,readonly:!!a.pending,maxLines:5,sendable:false,grow:1}},
   btn(id+'.send',a.pending?'Sending…':'Send','orch.to.send='+w.id)
  ]),
  ...(a.error?[txt(id+'.error','',a.error)]:[])
 ])
}

export class FleetChrome{
 tapeOpen=false
 follow=true
 jobsEnabled=false
 address?:Address
 private selected?:string
 private paused?:string
 private cancel?:{ref:string;pending?:boolean;error?:string}
 private retry?:Retry
 private mounted=new Map<string,ViewNode>()
 private jobsAnchor?:string|null
 private nativeJobs?:{parent:string;rows:ViewNode[]}
 private receipts:ViewNode[]=[]
 private sentCount=0
 private serial=0
 constructor(private events:FleetEvents,private refresh:()=>void){}
 private get jobs(){return fleetJobs(this.events.workers(),this.events.jobs?.())}
 private worker(id?:string){return this.events.workers().find(w=>w.id===id)}
 private get writable(){return !this.events.readOnly?.()}
 private get recipient(){return this.writable&&this.worker(this.address?.id)}
 reset(ops:any[],transcript=true){
  this.tapeOpen=false
  this.follow=true
  this.selected=this.paused=this.cancel=this.address=this.retry=undefined
  this.jobsAnchor=undefined
  this.forgetJobs(ops)
  for(const node of this.mounted.values())ops.push(['del',node.id])
  this.mounted.clear()
  if(transcript){
   for(const receipt of this.receipts.slice(0,this.sentCount))ops.push(['del',receipt.id])
   this.sentCount=0
   this.receipts=[]
  }
 }
 forgetDock(){
  this.forgetJobs()
  this.mounted.delete('orch.hud.jobs')
  this.mounted.delete('orch.to')
  this.jobsAnchor=undefined
 }
 forgetJobs(ops?:any[]){
  if(ops&&this.nativeJobs)updateChildren(ops,this.nativeJobs.parent,this.nativeJobs.rows,[])
  this.nativeJobs=undefined
 }
 hasJob(ref:string){return !!ref&&this.jobs.some(j=>j.ref===ref||j.id===ref)}
 validate(){
  if(!this.recipient)this.address=undefined
  if(!this.writable||!this.worker(this.retry?.id))this.retry=undefined
 }
 private mount(ops:any[],id:string,parent:string,node?:ViewNode,anchor:string|null=null){
  const old=this.mounted.get(id)
  if(node){
   if(old)updateView(ops,old,node)
   else ops.push(['add',id,parent,anchor,node])
   this.mounted.set(id,node)
  }else if(old){
   ops.push(['del',id])
   this.mounted.delete(id)
  }
  return !!old
 }
 render(ops:any[],dock?:{anchor:string;input?:string;tray:string;jobsAnchor?:string|null;jobsParent?:string;hidden:boolean}){
  this.validate()
  const jobs=this.jobs
  if(dock){
   const strip=jobsStrip(jobs,this.jobsEnabled&&!dock.hidden)
   const jobsAnchor=dock.jobsAnchor!==undefined?dock.jobsAnchor:dock.tray
   if(this.nativeJobs?.parent!==dock.jobsParent)this.forgetJobs(ops)
   const standalone=dock.jobsParent?undefined:strip
   const hadJobs=this.mount(ops,'orch.hud.jobs','dock',standalone,jobsAnchor)
   if(standalone&&hadJobs&&jobsAnchor!==this.jobsAnchor)ops.push(['move','orch.hud.jobs','dock',jobsAnchor])
   this.jobsAnchor=standalone?jobsAnchor:undefined
   if(dock.jobsParent){
    const rows=strip?.c??[]
    updateChildren(ops,dock.jobsParent,this.nativeJobs?.rows??[],rows)
    this.nativeJobs={parent:dock.jobsParent,rows}
   }
   const w=this.recipient
   const address=w&&this.address&&!dock.hidden?addressNode(w,this.address):undefined
   const previousRecipient=this.mounted.get('orch.to')?.c?.[0].p?.ref
   const existed=this.mount(ops,'orch.to','dock',address,dock.anchor)
   if(address&&previousRecipient!==this.address?.id)ops.push(['focus','orch.to.input.'+this.address!.id])
   if(!address&&existed&&dock.input&&!dock.hidden)ops.push(['focus',dock.input])
   for(const receipt of this.receipts.slice(this.sentCount))ops.push(['add',receipt.id,'main',null,receipt])
   this.sentCount=this.receipts.length
   for(const receipt of this.receipts){
    if(receipt.p!.hidden!==dock.hidden){
     receipt.p!.hidden=dock.hidden
     ops.push(['set',receipt.id,{hidden:dock.hidden}])
    }
   }
  }
  const previous=this.mounted.get('orch.overlay.tape')?.c?.[0]
  this.mount(ops,'orch.overlay.tape','layer',this.tapeOpen?tapeNode(this.events.workers(),jobs,this.follow,!this.writable,previous?.p?.start):undefined)
  if(previous&&this.tapeOpen&&!ops.some(op=>op[1]==='orch.tape'))ops.push(['set','orch.tape',{now:Date.now()}])
  const job=jobs.find(j=>j.ref===this.selected)
  if(!job){this.selected=undefined;this.paused=undefined;this.cancel=undefined}
  else if(this.cancel&&this.cancel.ref!==job.ref)this.cancel=undefined
  const canCancel=(candidate:FleetJob)=>this.writable&&!!this.events.cancelJob&&(this.events.canCancelJob?.(candidate)??true)&&candidate.cancellable&&candidate.endedAt==null&&!(this.cancel?.pending&&this.cancel.ref===candidate.ref)
  const notice=job&&this.cancel?.ref===job.ref?(this.cancel.error?{text:this.cancel.error,tone:'error'}:this.cancel.pending?{text:'Cancelling…',tone:'muted'}:undefined):undefined
  this.mount(ops,'orch.overlay.jobs','layer',job?jobsOverlay(jobs,job,this.paused===undefined,this.paused??job.output,canCancel,notice):undefined)
  const r=this.retry
  this.mount(ops,'orch.retry','layer',r?{id:'orch.retry',k:'overlay',p:{modal:true},c:[
   col('orch.retry.body','',[
    txt('orch.retry.title','',r.error??(r.pending?'Retrying…':'Run the last task again for '+this.worker(r.id)?.name+'?')),
    ...(!r.error&&!r.pending?[btn('orch.retry.yes','Retry','orch.retry.confirm='+r.id)]:[]),
    btn('orch.retry.no','Close','orch.retry.close')
   ])
  ]}:undefined)
 }
 action(name:string,id:string,value:unknown){
  const w=this.worker(id)
  if(name==='fleet.tape'){
   this.tapeOpen=value!=='off'
   if(!this.tapeOpen)this.follow=true
   if(value==='off')this.retry=undefined
  }else if(name==='fleet.follow'||name==='tape.follow'||name==='fleet.tape.follow'){
   this.follow=![false,'off','false'].includes(value as string)
  }else if(name==='tray.retry'){
   if(w&&this.writable&&!this.retry)this.retry={id,dispatch:w.retryDispatchId??undefined,error:w.retryDispatchId&&this.events.retryWorker?undefined:'Retry unavailable'}
  }else if(name==='orch.retry.close')this.retry=undefined
  else if(name==='orch.retry.confirm'){
   const r=this.retry
   if(!r||r.pending||r.error||!r.dispatch||r.id!==id||!this.writable||!this.events.retryWorker)return true
   if(r.dispatch!==w?.retryDispatchId)r.error='Retry unavailable'
   else{
    r.pending=true
    void this.events.retryWorker(id,r.dispatch).catch(()=>false).then(ok=>{
     if(this.retry!==r)return
     if(ok)this.retry=undefined
     else r.error='Retry unavailable'
     this.refresh()
    })
   }
  }else if(name==='tray.open'||name==='tray.thread'){
   const jobs=this.jobs
   const matches=jobs.filter(j=>j.id===id)
   const job=jobs.find(j=>j.ref===id)??(!w&&matches.length===1?matches[0]:undefined)
   if(!job)return false
   this.tapeOpen=false
   this.follow=true
   this.selected=job.ref
   this.paused=undefined
   this.cancel=undefined
  }else if(name==='orch.jobs.close'){this.selected=undefined;this.cancel=undefined}
  else if(name==='orch.jobs.follow')this.paused=this.paused===undefined?this.jobs.find(j=>j.ref===this.selected)?.output:undefined
  else if(name==='orch.jobs.cancel'){
   const job=this.jobs.find(j=>j.ref===id&&(this.selected===id||value==='tab'))
   if(job&&this.writable&&job.cancellable&&job.endedAt==null&&this.events.cancelJob&&(!this.events.canCancelJob||this.events.canCancelJob(job))){
    if(this.cancel?.pending&&this.cancel.ref===job.ref){this.refresh();return true}
    const state={ref:job.ref,pending:true} as {ref:string;pending?:boolean;error?:string}
    this.cancel=state
    const settle=(result:unknown)=>{
     if(this.cancel!==state)return
     const failed=result===false||!!result&&typeof result==='object'&&'ok' in result&&result.ok===false
     if(failed){
      const error=result&&typeof result==='object'&&'error' in result&&typeof result.error==='string'&&result.error.trim()?result.error.trim():'Cancel failed'
      state.pending=false
      state.error=error
     }else this.cancel=undefined
     this.refresh()
    }
    try{
     const result=this.events.cancelJob(job)
     if(result instanceof Promise)void result.then(settle,error=>settle({ok:false,error:error instanceof Error&&error.message?error.message:'Cancel failed'}))
     else settle(result)
    }catch(error){settle({ok:false,error:error instanceof Error&&error.message?error.message:'Cancel failed'})}
   }
  }else if(name==='agent.steer'){
   if(this.writable&&w&&this.events.sendWorker&&id!==this.address?.id)this.address={id,draft:{text:'',cursor:0},undo:[]}
  }else if(name==='composer.to.clear')this.address=undefined
  else if(name==='orch.to.send'){
   if(id===this.address?.id)void this.send()
  }else return false
  this.refresh()
  return true
 }
 edit(from:number,to:number,insert:string,cursor=from+insert.length){
  const a=this.address
  if(!a||!this.recipient||a.pending||from<0||from>to||to>a.draft.text.length)return
  const text=a.draft.text.slice(0,from)+insert+a.draft.text.slice(to)
  if(a.undo.length>=100)a.undo.shift()
  a.undo.push(a.draft)
  a.draft={text,cursor:Math.max(0,Math.min(cursor,text.length))}
  a.error=undefined
  this.refresh()
 }
 undo(){
  const a=this.address
  if(a&&!a.pending&&a.undo.length){a.draft=a.undo.pop()!;this.refresh()}
 }
 async send(message=this.address?.draft.text){
  const a=this.address,w=this.recipient,text=message?.trim()
  if(!w||!a||a.pending||!text||!this.events.sendWorker)return
  if(message&&message!==a.draft.text)a.draft={text:message,cursor:message.length}
  a.pending=true
  this.refresh()
  let result:any
  try{result=await this.events.sendWorker(w.id,text,w.status==='running'&&providerProfile(w.agent).steering!=='none'?'steer':'queue')}catch{}
  if(this.address!==a||!this.recipient)return
  if(result?.error||!['queued','steered','started','adapter_started'].includes(result?.delivery)||result.worker_id!==w.id){
   a.pending=false
   a.error='Delivery unconfirmed'
  }else{
   const id='orch.sent.'+(++this.serial)
   this.receipts.push(row(id,'omp.fleet.sent',[txt(id+'.text','',`You → ${w.name}: ${text} · ${result.delivery}`)],{ref:w.id,hidden:false}))
   this.address=undefined
  }
  this.refresh()
 }
}
