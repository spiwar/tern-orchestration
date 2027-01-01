import type {DispatchUsage,ToolDetails,ToolDiff,ToolEvent,ToolUpdate} from './types'
import {workerDiff} from './worker-diff'

const separator='\n… output truncated …\n'
export function boundedOutput(text:string,totalChars=text.length,limit=8000){
 if(text.length<=limit&&totalChars<=limit)return {output:text||undefined,truncated:undefined,totalChars:undefined}
 const half=Math.floor((limit-separator.length)/2)
 const boundary=text.startsWith(separator,half-1)?half-1:half
 const head=text.slice(0,boundary).replace(/[\uD800-\uDBFF]$/,'')
 const tailStart=Math.max(text.length-(limit-half-separator.length),text.startsWith(separator,boundary)?boundary+separator.length:0)
 const tail=text.slice(tailStart).replace(/^[\uDC00-\uDFFF]/,'')
 return {output:head+separator+tail,truncated:true,totalChars}
}

export function structured(value:unknown){
 if(!value||typeof value!=='object')return
 const data=Array.isArray(value)?value.filter(v=>v?.type!=='diff'):value
 if(Array.isArray(value)&&value.length&&Array.isArray(data)&&!data.length)return
 if(JSON.stringify(data).length<=8000)return data
}

function counts(diff:ToolDiff):[number,number]{
 const {added,removed}=workerDiff(diff)
 return [added,removed]
}

function intentText(value:unknown){
 if(typeof value!=='string')return
 const text=value.trim()
 return text?text.slice(0,4096):undefined
}

function mergeReview(old?:ToolDetails['review'],next?:ToolDetails['review']){
 const merged:NonNullable<ToolDetails['review']>={}
 let found=false
 for(const source of [old,next]){
  if(!source||typeof source!=='object')continue
  for(const key of ['action','status','risk','authorization','rationale'] as const){
   const raw=source[key]
   const value=key==='action'&&typeof raw==='string'&&raw.trim()?raw.slice(0,16_384):intentText(raw)
   if(value!==undefined){merged[key]=value;found=true}
  }
 }
 return found?merged:undefined
}

export function toolDetails(update:ToolUpdate,old?:ToolEvent,fileCounts?:[number,number][]){
 const append=update.outputMode==='delta'
 const prefix=append?old?.output??'':''
 const size=(append?old?.totalChars??prefix.length:0)+(update.totalChars??update.output?.length??0)
 const {output,totalChars,truncated}=update.output?boundedOutput(prefix+update.output,size):old??{}
 const target=(update.target??old?.target)?.trim()
 const incomingIntent=intentText(update.intent)
 const validIntent=incomingIntent&&(!target||(incomingIntent!==target&&incomingIntent!==target.replace(/\s+/g,' ')))?incomingIntent:undefined
 let intent=validIntent??old?.intent
 if(intent&&target&&(intent===target||intent===target.replace(/\s+/g,' ')))intent=undefined
 const details:ToolDetails={
  changes:old?.changes,
  truncated,totalChars,
  locations:update.locations?.length?update.locations.slice(0,100):old?.locations,
  startLine:update.startLine??old?.startLine,
  rawOutput:structured(update.rawOutput)??(update.output?undefined:old?.rawOutput),
  content:structured(update.content)??(update.output?undefined:old?.content),
  intent,
  commandTruncated:update.commandTruncated??old?.commandTruncated,
  review:mergeReview(old?.review,update.review),
 }
 let diffs=old?.diffs
 if(update.diffs?.length){
  diffs??=[]
  const indices=new Map<string,number>()
  for(let i=0;i<diffs.length;i++)indices.set(diffs[i].path,i)
  let added=old?.changes?.added??0,removed=old?.changes?.removed??0
  if(!fileCounts){
   fileCounts=diffs.map(counts)
   if(!old?.changes)for(const [a,r] of fileCounts){added+=a;removed+=r}
  }
  for(const diff of update.diffs){
   const i=indices.get(diff.path)??diffs.length
   const prior=diffs[i]
   if(prior){
    if(prior.oldText===diff.oldText&&prior.newText===diff.newText)continue
    added-=fileCounts[i][0]
    removed-=fileCounts[i][1]
   }else indices.set(diff.path,i)
   diffs[i]=diff
   fileCounts[i]=counts(diff)
   added+=fileCounts[i][0]
   removed+=fileCounts[i][1]
  }
  details.changes={added,removed}
 }
 return {output,details,diffs,fileCounts}
}

function amount(value:unknown){
 return typeof value==='number'&&Number.isFinite(value)&&value>=0?value:undefined
}

function autoCompactThreshold(value:any,u:any){
 const auto=(value._meta??u._meta)?.claudeCode?.autoCompact
 return auto?.enabled===true&&Number.isSafeInteger(auto.threshold)&&auto.threshold>0?auto.threshold:undefined
}

export type WorkerUsage=DispatchUsage&{contextPct?:number;used?:number}

export function providerUsage(value:any):WorkerUsage{
 const u=value.usage??value
 const used=amount(value.used??u.used),size=amount(value.size??u.size)
 const threshold=autoCompactThreshold(value,u)
 const contextSize=threshold!=null&&size!=null?Math.min(size,threshold):size
 const cost=u.cost??u.totalCost??u.total_cost??value.cost
 const reportedCost=amount(cost?.amount??cost)
 const currency=cost?.currency??u.currency??value.currency
 return {
  used,contextPct:used!=null&&contextSize?used/contextSize*100:amount(value.contextPct??value.context_percent??u.contextPct??u.context_percent),
  tokens:amount(u.totalTokens??u.total_tokens??u.tokens),
  inputTokens:amount(u.inputTokens??u.input_tokens??u.prompt_tokens),
  outputTokens:amount(u.outputTokens??u.output_tokens??u.completion_tokens),
  cost:reportedCost,
  currency:reportedCost!=null&&typeof currency==='string'&&/^[A-Za-z]{3}$/.test(currency)?currency:undefined,
 }
}
