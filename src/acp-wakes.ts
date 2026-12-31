type AcpWake={
 id:string
 pane:string
 coordinatorId:string
 generation:number
 text:string
 workerId?:string
 questionId?:string
 steer?:boolean
}

type AcpBinding={
 id:string
 pane:string
 windowKey:string
 connection?:string
 sessionId?:string
 provider?:string
 generation:number
 readOnly?:boolean
}

type AcpWakesOptions={
 request:(path:string,body:object)=>Promise<Response|undefined>|undefined
 ready:(urgent:boolean)=>boolean
 send:(text:string,urgent:boolean)=>void
}

type SentBatch={match:string;wakes:Map<string,AcpWake>;sentAt:number}

const batchSeparator='\n\n---\n\n'
const settledLimit=512
const retryCeiling=5000
const workerCompletionText=/^Worker w_[\w-]+ (?:(?:done|failed|stopped)(?=[:.](?:\s|$))|finished(?= dispatch d_[\w-]+ without report_done\.(?:\s|$)))/

function urgentBatch(wakes:AcpWake[]){
 const questions:AcpWake[]=[],corrections:AcpWake[]=[],results:AcpWake[]=[]
 for(const wake of wakes){
  if(wake.questionId)questions.push(wake)
  else if(wake.steer)corrections.push(wake)
  else if(wake.workerId&&workerCompletionText.test(wake.text))results.push(wake)
 }
 return questions.length||corrections.length?questions.concat(corrections,results):[]
}

function sameBinding(left:AcpBinding,right:AcpBinding|undefined){
 return !!right&&left.id===right.id&&left.pane===right.pane&&(left.connection??'')===(right.connection??'')&&
  left.generation===right.generation&&left.windowKey===right.windowKey&&
  (left.sessionId??'')===(right.sessionId??'')&&(left.provider??'')===(right.provider??'')&&!!left.readOnly===!!right.readOnly
}

/** Queues broker wakes for a managed ACP tray session, verifies them before sending, and acknowledges only observed prompts. */
export class AcpWakes{
 private binding?:AcpBinding
 private synced=false
 private pending:AcpWake[]=[]
 private batches:SentBatch[]=[]
 private confirmations=new Map<string,AcpWake>()
 private settled=new Set<string>()
 private epoch=0
 private checkSeq=0
 private checking=false
 private checkRetryAt=0
 private checkBackoff=0
 private ackSeq=0
 private acking=false
 private ackRetryAt=0
 private ackBackoff=0
 private lastReady=false

 constructor(private options:AcpWakesOptions){}

 event(message:any){
  if(!message||typeof message!=='object')return
  const type=message.type
  if(message.binding===null){
   this.pending=[]
   this.binding=undefined
   this.synced=false
   this.resetFlow()
   return
  }
  if(message.binding!==undefined){
   if(typeof message.binding!=='object'||!this.acceptBinding(message.binding))return
  }
  if(type==='snapshot'){
   if(!this.binding){this.pending=[];return}
   this.replaceWakes(Array.isArray(message.wakes)?message.wakes:[])
   return
  }
  if(type==='update'){
   if(this.binding&&message.binding!==undefined)this.synced=true
   return
  }
  if(type==='wake_coordinator'&&message.wake)this.addWake(message.wake)
  else if(type==='cancel_wake'&&message.wake)this.cancelWake(message.wake)
 }

 reset(transcript:boolean){
  this.pending=[]
  this.synced=false
  this.lastReady=false
  this.resetFlow()
  if(transcript){
   this.binding=undefined
   this.batches=[]
   this.confirmations.clear()
   this.settled.clear()
  }
 }

 tick(){
  this.driveAck()
  const binding=this.binding
  if(!binding||!this.synced||binding.readOnly||this.checking||!this.pending.length)return
  const urgent=!this.options.ready(false)
  const ready=!urgent||(this.pending.some(wake=>wake.questionId||wake.steer)&&this.options.ready(true))
  if(ready&&!this.lastReady)this.checkRetryAt=0
  this.lastReady=ready
  if(!ready)return
  if(this.batches.length&&Date.now()-this.batches[this.batches.length-1].sentAt<retryCeiling)return
  this.driveSend(urgent)
 }

 observed(text:string,sessionId?:string){
  if(typeof text!=='string')return
  if(sessionId!==undefined){
   const binding=this.binding
   if(!binding||binding.readOnly||!binding.sessionId||binding.sessionId!==sessionId)return
  }
  const prompt=text.replace(/\r\n/g,'\n').trim()
  const index=this.batches.findIndex(batch=>batch.match===prompt)
  if(index<0)return
  const [batch]=this.batches.splice(index,1)
  for(const [id,wake] of batch.wakes){
   if(this.settled.has(id))continue
   this.confirmations.set(id,wake)
  }
 }

 private acceptBinding(raw:any){
  if(typeof raw.id!=='string'||!raw.id||typeof raw.pane!=='string'||!raw.pane||typeof raw.windowKey!=='string'||
   typeof raw.generation!=='number'||!Number.isFinite(raw.generation))return false
  const next:AcpBinding={
   id:raw.id,pane:raw.pane,windowKey:raw.windowKey,connection:typeof raw.connection==='string'?raw.connection:undefined,
   sessionId:typeof raw.sessionId==='string'?raw.sessionId:undefined,
   provider:typeof raw.provider==='string'?raw.provider:undefined,
   generation:raw.generation,readOnly:!!raw.readOnly,
  }
  const current=this.binding
  if(!current){
   this.binding=next
   this.resetFlow()
   return true
  }
  if(current.id!==next.id||current.pane!==next.pane||(current.sessionId??'')!==(next.sessionId??'')||(current.provider??'')!==(next.provider??'')){
   this.clearSession()
   this.binding=next
   return true
  }
  if(next.generation<current.generation)return false
  const changed=next.generation!==current.generation||next.connection!==current.connection||next.windowKey!==current.windowKey||
   next.readOnly!==current.readOnly
  this.binding=next
  if(!changed)return true
  if(next.generation!==current.generation){
   this.pending=[]
   this.batches=[]
   this.confirmations.clear()
  }else if(next.connection!==current.connection)this.pending=[]
  this.resetFlow()
  return true
 }

 private clearSession(){
  this.pending=[]
  this.batches=[]
  this.confirmations.clear()
  this.settled.clear()
  this.synced=false
  this.lastReady=false
  this.resetFlow()
 }

 private resetFlow(){
  this.epoch++
  this.checkSeq++
  this.checking=false
  this.ackSeq++
  this.acking=false
  this.resetRetries()
 }

 private resetRetries(){
  this.checkRetryAt=0
  this.checkBackoff=0
  this.ackRetryAt=0
  this.ackBackoff=0
 }

 private validWake(raw:any,binding:AcpBinding):AcpWake|undefined{
  if(!raw||typeof raw!=='object'||typeof raw.id!=='string'||!raw.id||typeof raw.text!=='string')return
  if(raw.coordinatorId!==binding.id||raw.generation!==binding.generation)return
  if(raw.pane!==undefined&&raw.pane!==binding.pane)return
  return {
   id:raw.id,pane:binding.pane,coordinatorId:binding.id,generation:binding.generation,text:raw.text,
   workerId:typeof raw.workerId==='string'?raw.workerId:undefined,
   questionId:typeof raw.questionId==='string'?raw.questionId:undefined,
   steer:raw.steer===true,
  }
 }

 private replaceWakes(wakes:any[]){
  const binding=this.binding
  if(!binding){this.pending=[];return}
  const present=new Map<string,AcpWake>()
  for(const raw of wakes){
   const wake=this.validWake(raw,binding)
   if(wake)present.set(wake.id,wake)
  }
  const authoritative=!binding.readOnly||present.size>0
  for(const id of [...this.confirmations.keys()]){
   const wake=present.get(id)
   if(wake)this.confirmations.set(id,wake)
   else if(authoritative)this.confirmations.delete(id)
  }
  for(const batch of this.batches){
   for(const id of [...batch.wakes.keys()]){
    const wake=present.get(id)
    if(wake)batch.wakes.set(id,wake)
    else if(authoritative)batch.wakes.delete(id)
   }
  }
  if(authoritative)this.batches=this.batches.filter(batch=>batch.wakes.size>0)
  const inBatch=new Set<string>()
  for(const batch of this.batches)for(const id of batch.wakes.keys())inBatch.add(id)
  const next:AcpWake[]=[]
  for(const [id,wake] of present){
   if(this.settled.has(id)||this.confirmations.has(id)||inBatch.has(id))continue
   next.push(wake)
  }
  this.pending=next
  this.synced=true
  this.resetFlow()
 }

 private addWake(raw:any){
  const binding=this.binding
  if(!binding)return
  const wake=this.validWake(raw,binding)
  if(!wake)return
  const id=wake.id
  if(this.settled.has(id)||this.confirmations.has(id)||this.hasBatch(id))return
  const existing=this.pending.findIndex(item=>item.id===id)
  if(existing>=0){this.pending[existing]=wake;return}
  this.pending.push(wake)
  this.checkRetryAt=0
  this.checkBackoff=0
 }

 private cancelWake(raw:any){
  if(!raw||typeof raw!=='object'||typeof raw.id!=='string'||!raw.id)return
  const binding=this.binding
  if(binding){
   if(raw.coordinatorId!==undefined&&raw.coordinatorId!==binding.id)return
   if(raw.pane!==undefined&&raw.pane!==binding.pane)return
   if(raw.generation!==undefined&&raw.generation!==binding.generation)return
  }
  const id=raw.id
  this.pending=this.pending.filter(wake=>wake.id!==id)
  for(const batch of this.batches)batch.wakes.delete(id)
  this.batches=this.batches.filter(batch=>batch.wakes.size>0)
  const confirmed=this.confirmations.delete(id)
  this.markSettled(id)
  if(confirmed){
   this.ackSeq++
   this.acking=false
   if(!this.confirmations.size){
    this.ackRetryAt=0
    this.ackBackoff=0
   }
  }
 }

 private markSettled(id:string){
  this.settled.delete(id)
  this.settled.add(id)
  if(this.settled.size>settledLimit){
   const oldest=this.settled.values().next().value
   if(oldest!==undefined)this.settled.delete(oldest)
  }
 }

 private hasBatch(id:string){
  return this.batches.some(batch=>batch.wakes.has(id))
 }

 private driveAck(){
  const binding=this.binding
  if(!binding||!this.synced||binding.readOnly||this.acking||!this.confirmations.size)return
  if(Date.now()<this.ackRetryAt)return
  const ids=[...this.confirmations.keys()]
  const epoch=this.epoch
  const seq=++this.ackSeq
  this.acking=true
  const body={kind:'wake_delivered',windowKey:binding.windowKey,ev:{pane:binding.pane,coordinatorId:binding.id,generation:binding.generation,wake_ids:ids}}
  let response:Promise<Response|undefined>|undefined
  try{response=this.options.request('/window/event',body)}catch{this.ackFailed(seq,epoch);return}
  if(!response){this.ackFailed(seq,epoch);return}
  Promise.resolve(response).then(async res=>{
   if(seq!==this.ackSeq||epoch!==this.epoch)return
   if(!res||!res.ok){this.ackFailed(seq,epoch);return}
   let data:any
   try{data=await res.json()}catch{this.ackFailed(seq,epoch);return}
   if(seq!==this.ackSeq||epoch!==this.epoch)return
   if(!sameBinding(binding,this.binding)){if(seq===this.ackSeq)this.acking=false;return}
   if(!data||typeof data!=='object'){this.ackFailed(seq,epoch);return}
   const acknowledged=Array.isArray(data.acknowledged)?new Set(data.acknowledged.filter((id:unknown):id is string=>typeof id==='string')):new Set<string>()
   const remove=(id:string)=>{if(this.confirmations.delete(id))this.markSettled(id)}
   if(data.ok===true){
    for(const id of ids)remove(id)
    this.ackBackoff=0
    this.ackRetryAt=0
   }else{
    for(const id of ids)if(acknowledged.has(id))remove(id)
    if(ids.every(id=>acknowledged.has(id))){this.ackBackoff=0;this.ackRetryAt=0}
    else this.scheduleAckRetry()
   }
   if(seq===this.ackSeq)this.acking=false
  },()=>this.ackFailed(seq,epoch))
 }

 private ackFailed(seq:number,epoch:number){
  if(seq!==this.ackSeq||epoch!==this.epoch)return
  this.acking=false
  this.scheduleAckRetry()
 }

 private scheduleAckRetry(){
  this.ackBackoff=this.ackBackoff?Math.min(this.ackBackoff*2,retryCeiling):1000
  this.ackRetryAt=Date.now()+this.ackBackoff
 }

 private driveSend(urgent:boolean){
  const binding=this.binding
  if(!binding||!this.synced||binding.readOnly||this.checking||!this.pending.length)return
  if(Date.now()<this.checkRetryAt)return
  let unsent=this.pending
  if(this.batches.length){
   const taken=new Set(this.batches.map(batch=>batch.match))
   unsent=unsent.filter(wake=>!taken.has(wake.text.replace(/\r\n/g,'\n').trim()))
  }
  if(urgent)unsent=urgentBatch(unsent)
  if(!unsent.length)return
  if(this.batches.length&&unsent.length>1){
   const candidate=unsent.map(wake=>wake.text).join(batchSeparator).replace(/\r\n/g,'\n').trim()
   if(this.batches.some(batch=>batch.match===candidate))unsent=unsent.slice(0,1)
  }
  const ids=unsent.map(wake=>wake.id)
  const epoch=this.epoch
  const seq=++this.checkSeq
  this.checking=true
  let response:Promise<Response|undefined>|undefined
  try{response=this.options.request('/api/coordinators/wake-check',{wake_ids:ids})}catch{this.checkFailed(seq,epoch);return}
  if(!response){this.checkFailed(seq,epoch);return}
  Promise.resolve(response).then(async res=>{
   if(seq!==this.checkSeq||epoch!==this.epoch)return
   if(!res||!res.ok){this.checkFailed(seq,epoch);return}
   let data:any
   try{data=await res.json()}catch{this.checkFailed(seq,epoch);return}
   if(seq!==this.checkSeq||epoch!==this.epoch)return
   if(!data||!Array.isArray(data.pending)){this.checkFailed(seq,epoch);return}
   this.checking=false
   const current=this.binding
   if(!current||current.readOnly||!this.synced||!sameBinding(binding,current))return
   const pendingIds=new Set<string>(data.pending.filter((id:unknown):id is string=>typeof id==='string'))
   const requested=new Set(ids)
   this.pending=this.pending.filter(wake=>!requested.has(wake.id)||pendingIds.has(wake.id))
   const checked=this.pending.filter(wake=>requested.has(wake.id))
   const selected=urgent?urgentBatch(checked):checked
   this.checkBackoff=0
   this.checkRetryAt=0
   if(!selected.length||!this.options.ready(urgent))return
   const text=selected.map(wake=>wake.text).join(batchSeparator)
   const match=text.replace(/\r\n/g,'\n').trim()
   if(this.batches.some(batch=>batch.match===match))return
   const pending=this.pending
   const batch:SentBatch={match,wakes:new Map(selected.map(wake=>[wake.id,wake])),sentAt:Date.now()}
   this.pending=pending.filter(wake=>!batch.wakes.has(wake.id))
   this.batches.push(batch)
   try{this.options.send(text,urgent)}catch{
    const index=this.batches.indexOf(batch)
    if(index>=0)this.batches.splice(index,1)
    if(epoch===this.epoch){
     this.pending=pending
     this.scheduleCheckRetry()
    }
   }
  },()=>this.checkFailed(seq,epoch))
 }

 private checkFailed(seq:number,epoch:number){
  if(seq!==this.checkSeq||epoch!==this.epoch)return
  this.checking=false
  this.scheduleCheckRetry()
 }

 private scheduleCheckRetry(){
  this.checkBackoff=this.checkBackoff?Math.min(this.checkBackoff*2,retryCeiling):1000
  this.checkRetryAt=Date.now()+this.checkBackoff
 }
}
