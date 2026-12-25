import type {QuestionField,QuestionRecord,QuestionValue} from './types'

export type WorkerNode={id:string;k:string;p?:Record<string,any>;c?:WorkerNode[]}

export function requesterLabel(id:string,name?:string){
 const label=(name?.trim()||id.slice(0,8)).replace(/[\s\p{Cc}\p{Cf}]+/gu,' ').trim().slice(0,80)
 return 'Subagent '+label
}

export function questionFields(schema:any):QuestionField[]{
 return Object.entries<any>(schema?.properties??{}).map(([id,field])=>{
  const {title,description,type,items,minimum,maximum,minLength,maxLength,minItems,maxItems}=field
  const multi=type==='array'
  const choices=multi?items:field
  return {id,title:title??id,description,type,required:schema.required?.includes(id)??false,multi,
   enum:choices?.enum,oneOf:choices?.oneOf??choices?.anyOf,items,minimum,maximum,minLength,maxLength,minItems,maxItems}
 })
}

export function elicitationValue(value:unknown,field:any):boolean{
 if(field.enum&&!field.enum.includes(value))return false
 const alternatives=field.oneOf??field.anyOf
 if(alternatives&&!alternatives.some((choice:any)=>choice.const===value))return false
 if(field.type==='string')return typeof value==='string'&&value.length>=(field.minLength??0)&&value.length<=(field.maxLength??Infinity)
 if(field.type==='boolean')return typeof value==='boolean'
 if(field.type==='array')return Array.isArray(value)&&value.length>=(field.minItems??0)&&value.length<=(field.maxItems??Infinity)&&value.every(item=>elicitationValue(item,field.items??{}))
 if(field.type==='number'||field.type==='integer')return typeof value==='number'&&Number.isFinite(value)
  &&(field.type!=='integer'||Number.isInteger(value))&&value>=(field.minimum??-Infinity)&&value<=(field.maximum??Infinity)
 return field.type==null&&(Array.isArray(field.enum)||Array.isArray(alternatives))
}

function options(field:QuestionField){
 return field.oneOf?.map(o=>({value:o.const,label:o.title??String(o.const)}))
  ??(field.enum??(field.type==='boolean'?[true,false]:[])).map(value=>({value,label:String(value)}))
}

export class WorkerQuestion{
 private values=new Map<string,QuestionValue|QuestionValue[]>()
 private cursors=new Map<string,number>()
 private error=''
 busy=false
 constructor(readonly question:QuestionRecord){}
 private get root(){return 'orch.worker.question.'+this.question.id}
 private get fields(){return this.question.fields??[]}
 edit(event:any){
  if(this.busy)return false
  const field=this.fields.find((_,i)=>event.id===this.root+'.'+i+'.input')
  if(!field||options(field).length)return false
  const {from,to,text,cursor,len}=event,previous=String(this.values.get(field.id)??'')
  if(typeof text!=='string'||!Number.isInteger(from)||!Number.isInteger(to)||from<0||to<from||to>previous.length||len!=null&&len!==previous.length)return false
  const next=previous.slice(0,from)+text+previous.slice(to)
  this.values.set(field.id,next)
  this.cursors.set(field.id,Number.isInteger(cursor)?Math.min(next.length,Math.max(0,cursor)):from+text.length)
  this.error=''
  return true
 }
 private submit(){
  const result:Record<string,unknown>=Object.create(null)
  for(const field of this.fields){
   const raw=this.values.get(field.id)
   if(raw==null||typeof raw==='string'&&!raw.trim()&&!options(field).length||Array.isArray(raw)&&!raw.length){
    if(!field.required)continue
    this.error=field.title+' is required'
    return
   }
   let value:unknown=raw
   if(field.type==='number'||field.type==='integer')value=Number(raw)
   if(field.multi&&typeof raw==='string'){
    try{value=JSON.parse(raw)}catch{value=undefined}
   }
   if(!elicitationValue(value,field.multi?{...field,enum:undefined,oneOf:undefined}:field)){
    this.error='Invalid value for '+field.title
    return
   }
   result[field.id]=value
  }
  return JSON.stringify(result)
 }
 action(action:string){
  if(this.busy)return
  const [verb,index,choice]=action.split(':')
  if(verb==='option'){
   const field=this.fields[Number(index)],item=field&&options(field)[Number(choice)]
   if(!item)return
   const old=this.values.get(field.id),selected=Array.isArray(old)?old:[]
   if(field.multi)this.values.set(field.id,selected.includes(item.value)?selected.filter(v=>v!==item.value):[...selected,item.value])
   else if(old===item.value)this.values.delete(field.id)
   else this.values.set(field.id,item.value)
   this.error=''
   return
  }
  const answer=verb==='submit'?this.submit():verb==='decline'||verb==='cancel'?verb:undefined
  if(answer)this.busy=true
  return answer
 }
 render(readOnly:boolean):WorkerNode{
  const id=this.root,disabled=readOnly||this.busy
  const button=(verb:string,text:string):WorkerNode=>({id:id+'.'+verb.replaceAll(':','.'),k:'button',p:{text,disabled,
   actions:disabled?undefined:{click:'orch.worker_question='+this.question.id+':'+verb}}})
  const children:WorkerNode[]=[{id:id+'.prompt',k:'text',p:{text:this.question.question}}]
  this.fields.forEach((field,i)=>{
   const key=id+'.'+i,choices=options(field),value=this.values.get(field.id)
   children.push({id:key+'.label',k:'text',p:{text:field.title+(field.required?' *':'')+(field.description?' · '+field.description:'')}})
   if(!choices.length)children.push({id:key+'.input',k:'editor',p:{text:value??'',cursor:this.cursors.get(field.id)??0,readonly:disabled,
    sendable:false,placeholder:field.multi?'JSON array':field.type,maxLines:5}})
   choices.forEach(({value:option,label},j)=>{
    const selected=Array.isArray(value)?value.includes(option):value===option
    children.push(button('option:'+i+':'+j,(field.multi?selected?'☑ ':'☐ ':selected?'◉ ':'○ ')+label))
   })
  })
  if(this.error)children.push({id:id+'.error',k:'text',p:{text:this.error,tone:'error'}})
  if(!readOnly)children.push({id:id+'.actions',k:'row',c:[button('submit','Submit'),button('decline','Decline'),button('cancel','Cancel')]})
  return {id,k:'card',p:{role:'omp.ask.card',head:'Worker question'},c:children}
 }
}
