import type {DispatchUsage,ToolDetails,ToolEvent,ToolUpdate} from './types'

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

export function toolDetails(update:ToolUpdate,old?:ToolEvent){
 const append=update.outputMode==='delta'
 const prefix=append?old?.output??'':''
 const size=(append?old?.totalChars??prefix.length:0)+(update.totalChars??update.output?.length??0)
 const {output,totalChars,truncated}=update.output?boundedOutput(prefix+update.output,size):old??{}
 const details:ToolDetails={
  truncated,totalChars,
  locations:update.locations?.length?update.locations.slice(0,100):old?.locations,
  startLine:update.startLine??old?.startLine,
  rawOutput:structured(update.rawOutput)??(update.output?undefined:old?.rawOutput),
  content:structured(update.content)??(update.output?undefined:old?.content),
 }
 return {output,details}
}

function amount(value:unknown){
 return typeof value==='number'&&Number.isFinite(value)&&value>=0?value:undefined
}

export type WorkerUsage=DispatchUsage&{contextPct?:number;used?:number}

export function providerUsage(value:any):WorkerUsage{
 const u=value.usage??value
 const used=amount(value.used),size=amount(value.size)
 const currency=u.cost?.currency??u.currency
 return {
  used,contextPct:used!=null&&size?used/size*100:amount(value.contextPct??value.context_percent),
  tokens:amount(u.totalTokens??u.total_tokens??u.tokens),
  inputTokens:amount(u.inputTokens??u.input_tokens??u.prompt_tokens),
  outputTokens:amount(u.outputTokens??u.output_tokens??u.completion_tokens),
  cost:amount(u.cost?.amount??u.cost??u.totalCost??u.total_cost),
  currency:typeof currency==='string'&&/^[A-Za-z]{3}$/.test(currency)?currency:undefined,
 }
}
