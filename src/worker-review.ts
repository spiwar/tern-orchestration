import type {ToolDetails,ToolEvent} from './types'

type Review=NonNullable<ToolDetails['review']>
type Fields=Record<string,unknown>

const object=(value:unknown):value is Fields=>!!value&&typeof value==='object'&&!Array.isArray(value)
const line=(value:unknown)=>{
 if(typeof value!=='string')return
 const trimmed=value.trim()
 return trimmed||undefined
}
const guardianId=(id:unknown)=>typeof id==='string'&&id.startsWith('guardian_assessment:')
const guardianName=/^guardian[ _-]?(?:review|assessment)$/i
const knownVerdict=/^(?:approved|denied|rejected|blocked|allowed|aborted|timed?_?out|escalated|needs?_?approval|requires?_?approval|review_required)$/i
const structuredLine=/^[ \t]*(Action|Status|Risk|Authorization|Rationale):[ \t]*(.*\S)[ \t]*$/gm

const reviewKeys=['verdict','riskLevel','risk','userAuthorization','authorization','rationale']
const hasMetadata=(value:Fields)=>reviewKeys.some(key=>value[key]!==undefined)
const reviewShaped=(value:unknown)=>object(value)&&(hasMetadata(value)||knownVerdict.test(line(value.status)??''))

export function isGuardianUpdate(u:Fields,label?:string){
 if(guardianId(u.toolCallId))return true
 const input=object(u.rawInput)?u.rawInput:undefined
 const names=[u.title,u.name,u.tool,u.toolSummary,input?.toolSummary,label]
 if(names.some(name=>typeof name==='string'&&guardianName.test(name.trim())))return true
 const output=u.rawOutput
 return object(output)&&(hasMetadata(output)||reviewShaped(output.review)||reviewShaped(output.status))
}

function command(value:unknown):string|undefined{
 if(object(value))return command(value.command)
 if(Array.isArray(value)&&value.every(item=>typeof item==='string'))value=value.join(' ')
 return typeof value==='string'&&value.trim()?value:undefined
}

function first(...values:unknown[]){
 for(const value of values){
  const text=line(value)
  if(text)return text.slice(0,4096)
  if(typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value))return String(value)
 }
}

function metadata(output:Fields,hasAction:boolean):Review{
 const review=object(output.review)?output.review:undefined
 const status=object(output.status)?output.status:undefined
 const sources=[review,status,output]
 const field=(...keys:string[])=>first(...sources.flatMap(source=>keys.map(key=>source?.[key])))
 const result:Review={}
 const risk=field('riskLevel','risk')
 const authorization=field('userAuthorization','authorization')
 const rationale=field('rationale')
 if(risk)result.risk=risk
 if(authorization)result.authorization=authorization
 if(rationale)result.rationale=rationale
 const direct=typeof output.review==='string'?first(output.review):undefined
 const verdict=direct??field('verdict')??first(review?.status,status?.status)
 if(verdict)result.status=verdict
 else if(typeof output.status==='string'){
  const text=first(output.status)
  if(text&&(hasAction||output.review||risk||authorization||rationale||knownVerdict.test(text)))result.status=text
 }
 return result
}

function reviewAction(input:unknown,fallback?:Fields){
 const action=(object(input)?command(input.action):undefined)??command(fallback?.action)
 if(!action)return
 return {text:action.slice(0,16_384),truncated:action.length>16_384}
}

export function guardianReview(input:unknown,output:unknown){
 const action=reviewAction(input)
 const review:Review=object(output)?metadata(output,!!action):{}
 if(action)review.action=action.text
 return {review:Object.keys(review).length?review:undefined,truncated:action?.truncated}
}

function contentTexts(value:unknown,out:string[]){
 if(!Array.isArray(value))return
 for(const block of value){
  const inner=object(block)&&'content'in block?block.content:block
  if(typeof inner==='string'){if(inner.trim())out.push(inner);continue}
  if(!object(inner))continue
  if(Array.isArray(inner.content))contentTexts(inner.content,out)
  else if(typeof inner.text==='string'&&inner.text.trim())out.push(inner.text)
 }
}

function linesFrom(event:ToolEvent,action?:string){
 const texts:string[]=[]
 contentTexts(event.content,texts)
 if(typeof event.output==='string')texts.push(event.output)
 const lines:Review={}
 for(const text of texts){
  const body=action&&action.search(structuredLine)>=0?text.replaceAll(action,'…'):text
  for(const match of body.matchAll(structuredLine)){
   lines[match[1].toLowerCase() as keyof Review]??=match[2].trim()
  }
 }
 return lines
}

function displayReview(value:Review){
 const result:Review={}
 for(const key of ['action','status','risk','authorization','rationale'] as const){
  const text=line(value[key])
  if(text)result[key]=key==='status'?text.toLowerCase():text
 }
 return Object.keys(result).length?result:undefined
}

export function workerReview(event:ToolEvent):ToolDetails['review']{
 if(!event)return
 const explicit=event.review&&displayReview(event.review)
 const id=guardianId(event.toolCallId)
 if(!explicit&&!id&&!guardianName.test(line(event.label)??''))return
 const output=object(event.rawOutput)?event.rawOutput:{}
 const nested=object(output.review)?output.review:undefined
 const structured=nested||reviewShaped(output)||reviewShaped(output.status)||line(output.review)
 const input=(event as ToolEvent&{rawInput?:unknown}).rawInput
 const action=reviewAction(input,nested)??(structured?reviewAction(output):undefined)
 const lines=linesFrom(event,explicit?.action??line(action?.text))
 if(!explicit&&!id&&!structured&&!Object.keys(lines).length)return
 const review=structured?metadata(output,false):{}
 if(action)review.action=action.text
 return displayReview({...lines,...review,...explicit})
}
