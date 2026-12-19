const families={
 anthropic:['claude','anthropic','opus','sonnet','haiku','fable'],
 gemini:['gemini','gemma','google'],
 'google-antigravity':['antigravity','agy'],
 openai:['gpt','openai','codex','chatgpt','o1','o3','o4','astra','sol'],
 zai:['glm','zai','zhipu','zcode'],
 deepseek:['deepseek'],
 xai:['grok','xai'],
 'qwen-portal':['qwen','qwq'],
 minimax:['minimax'],
 'kimi-code':['kimi','moonshot'],
 meta:['llama','meta'],
 mistral:['mistral','mixtral','codestral','devstral','pixtral'],
 cohere:['command','cohere'],
 devin:['devin','swe','cognition'],
}
const icons=new Map<string,string>()
for(const [provider,words] of Object.entries(families)){
 for(const word of words)icons.set(word,'provider:'+provider)
}

export interface ModelPillState{
 id:string
 textId?:string
 iconId?:string
 text:string
 currentIcon?:string
}

export interface ModelDecorationState{
 pickerIds:Set<string>
 labelIcons:Map<string,string>
 pill?:ModelPillState
}

export function createModelDecorationState():ModelDecorationState{
 return{pickerIds:new Set(),labelIcons:new Map()}
}

export function resetModelDecorationState(state:ModelDecorationState):void{
 state.pickerIds.clear()
 state.labelIcons.clear()
 state.pill=undefined
}

function wordIcon(word:string){
 const key=word.toLowerCase()
 return icons.get(key)??icons.get(key.replace(/\d+$/,''))
}

function familyIcon(value:string){
 for(const word of value.split(/[^a-z0-9]+/i)){
  const icon=wordIcon(word)
  if(icon)return icon
  const parts=word.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)
  for(let i=0;i<parts.length;i++){
   const match=wordIcon(parts[i])??(i>0&&wordIcon(parts[i-1]+parts[i]))
   if(match)return match
  }
 }
}

function plainText(value:any):string{
 if(typeof value==='string')return value.trim()
 if(Array.isArray(value))return value.map(span=>typeof span==='string'?span:typeof span?.t==='string'?span.t:typeof span?.text==='string'?span.text:'').join('').trim()
 return ''
}

export function modelProviderIcon(id:string,label=''):string|undefined{
 const values=[id,label].map(value=>value.trim().replace(/^github-copilot\//i,''))
 for(const value of values){
  if(/^account:zai-/i.test(value))return 'provider:zai'
  const prefix=value.match(/^([^/]+)\//)?.[1]
  const icon=prefix&&icons.get(prefix.toLowerCase())
  if(icon)return icon
 }
 return familyIcon(values[0])??familyIcon(values[1])
}

const effortSuffixes=new Set(['low','medium','high','xhigh','max','minimal','auto','off'])
const modelAcronyms=new Set(['gpt','swe','glm'])

export function formatModelLabel(model?:string,effort?:string):string{
 let text=typeof model==='string'?model.trim():''
 if(!text)return ''
 text=text.replace(/^.*[/\\]/,'').trim()
 if(!text)return ''
 const extraEffort=typeof effort==='string'?effort.trim().toLowerCase():''
 while(true){
  const match=text.match(/^(.*?)[-_\s]+([a-z0-9]+)$/i)
  if(!match||!match[1].trim())break
  const tail=match[2].toLowerCase()
  if(!effortSuffixes.has(tail)&&(!extraEffort||tail!==extraEffort))break
  text=match[1].trim()
 }
 text=text.replace(/(?<=\d)[-_](?=\d)/g,'.')
 text=text.replace(/[-_\s]+/g,' ').trim()
 const words=text.split(' ').filter(Boolean).map(word=>{
  if(!/^[a-z]/i.test(word))return word
  const lower=word.toLowerCase()
  if(modelAcronyms.has(lower))return word.toUpperCase()
  return word[0].toUpperCase()+word.slice(1)
 })
 return words.reduce((acc,word,index)=>{
  if(index===0)return word
  const prev=words[index-1]
  const sep=modelAcronyms.has(prev.toLowerCase())&&/^\d/.test(word)?'-':' '
  return acc+sep+word
 },'')
}

export function modelPickerMark(item:any):{mark?:{text:string;seed?:string;icon?:string};icon?:string}|undefined{
 if(!item||item.icon||item.mark)return
 const id=typeof item.id==='string'?item.id.trim():''
 const label=plainText(item.label)
 const text=label||id
 if(!text)return
 const icon=modelProviderIcon(id,label)
 if(icon)return{mark:{text,seed:icon,icon}}
 if([id,label].some(value=>/^(auto|default)$/i.test(value)))return{icon:'sparkle'}
 return{mark:{text,seed:id||label}}
}

const composerModel=/(?:^|\.)composer\.model(?:\.|$)/i
function isModelPickerProps(id:string,p:any){
 if(composerModel.test(id)||typeof p?.role==='string'&&composerModel.test(p.role))return false
 return p?.noun==='models'||/model/i.test(id)||
  [p?.placeholder,p?.title,p?.role].some(value=>typeof value==='string'&&/\bmodels?\b/i.test(value))
}

function rememberLabelIcon(labelIcons:Map<string,string>,label:string,icon:string){
 const key=label.trim().toLowerCase()
 if(!key||!icon.startsWith('provider:'))return
 if(labelIcons.size>=512&&!labelIcons.has(key))labelIcons.clear()
 labelIcons.set(key,icon)
}

function resolvePillIcon(text:string,labelIcons:Map<string,string>){
 const trimmed=text.trim()
 if(!trimmed)return
 return modelProviderIcon(trimmed)??labelIcons.get(trimmed.toLowerCase())
}

function decorateItems(props:any,labelIcons:Map<string,string>){
 for(const items of [props?.items,props?.itemsAdd]){
  if(!items||typeof items!=='object')continue
  for(const item of Object.values(items)){
   if(!item||typeof item!=='object'||Array.isArray(item))continue
   const label=plainText((item as any).label)
   const existingIcon=typeof (item as any).mark?.icon==='string'?(item as any).mark.icon:typeof (item as any).icon==='string'?(item as any).icon:undefined
   if(label&&existingIcon?.startsWith('provider:'))rememberLabelIcon(labelIcons,label,existingIcon)
   const mark=modelPickerMark(item)
   if(mark){
    Object.assign(item,mark)
    if(label&&mark.mark?.icon)rememberLabelIcon(labelIcons,label,mark.mark.icon)
   }
  }
 }
}

function pillIconNode(id:string,icon?:string){
 return{
  id,
  k:'icon',
  p:{role:'orch.composer.model.icon',name:icon??'sparkle',hidden:!icon},
 }
}

function syncPillIcon(pill:ModelPillState|undefined,labelIcons:Map<string,string>,extraOps:any[]){
 if(!pill?.iconId)return
 const next=resolvePillIcon(pill.text,labelIcons)
 if(next===pill.currentIcon)return
 pill.currentIcon=next
 if(next)extraOps.push(['set',pill.iconId,{role:'orch.composer.model.icon',name:next,hidden:false}])
 else extraOps.push(['set',pill.iconId,{hidden:true}])
}

function decorateModelPillNode(node:any,state:ModelDecorationState){
 const pill:ModelPillState={id:node.id,text:''}
 if(!Array.isArray(node.c))node.c=[]
 const textIndex=node.c.findIndex((child:any)=>child?.k==='text')
 if(textIndex>=0){
  const textNode=node.c[textIndex]
  pill.textId=typeof textNode.id==='string'?textNode.id:undefined
  pill.text=plainText(textNode.p?.text??textNode.p?.spans)
  const icon=resolvePillIcon(pill.text,state.labelIcons)
  const iconId=`${node.id}.orch-icon`
  const existing=node.c.findIndex((child:any)=>child?.id===iconId)
  pill.iconId=iconId
  pill.currentIcon=icon
  if(existing>=0)node.c[existing]=pillIconNode(iconId,icon)
  else node.c.splice(textIndex,0,pillIconNode(iconId,icon))
 }
 state.pill=pill
}

function applyTextOp(pill:ModelPillState,mode:string,arg:any,end?:any,replacement?:any){
 if(mode==='replace'){
  pill.text=plainText(arg)
  return true
 }
 if(mode==='append'){
  pill.text=`${pill.text}${plainText(arg)}`.trim()
  return true
 }
 if(mode==='splice'){
  const text=pill.text
  const from=typeof arg==='number'?Math.max(0,Math.min(text.length,arg)):text.length
  const to=typeof end==='number'?Math.max(from,Math.min(text.length,end)):from
  pill.text=(text.slice(0,from)+plainText(replacement)+text.slice(to)).trim()
  return true
 }
 return false
}

export function decorateModelPickerOps(ops:any[],state:ModelDecorationState):void{
 const extraOps:any[]=[]
 function visit(node:any){
  const id=node?.id
  if(typeof id==='string'&&id){
   if(node.k==='picker'&&isModelPickerProps(id,node.p)){
    state.pickerIds.add(id)
    decorateItems(node.p,state.labelIcons)
    syncPillIcon(state.pill,state.labelIcons,extraOps)
   }else state.pickerIds.delete(id)
   if(node.k==='row'&&node.p?.role==='omp.composer.model'&&id!=='orch.worker.model'){
    decorateModelPillNode(node,state)
   }
  }
  if(Array.isArray(node?.c))node.c.forEach(visit)
 }
 if(!Array.isArray(ops))return
 const count=ops.length
 for(let i=0;i<count;i++){
  const operation=ops[i]
  if(!Array.isArray(operation))continue
  const [op,id,arg2,arg3,node]=operation
  if(op==='add'){
   if(state.pill&&arg2===state.pill.id&&node&&typeof node.id==='string'){
    if((node.k==='effort'||node.p?.role==='omp.composer.model.effort')&&state.pill.iconId&&arg3===state.pill.textId){
     operation[3]=state.pill.iconId
    }else if(node.k==='text'&&!state.pill.textId){
     state.pill.textId=node.id
     state.pill.text=plainText(node.p?.text??node.p?.spans)
     const icon=resolvePillIcon(state.pill.text,state.labelIcons)
     const iconId=`${state.pill.id}.orch-icon`
     state.pill.iconId=iconId
     state.pill.currentIcon=icon
     extraOps.push(['add',iconId,state.pill.id,node.id,pillIconNode(iconId,icon)])
    }
   }
   visit(node)
  }else if(typeof id==='string'&&id){
   if(op==='set'){
    if(state.pickerIds.has(id)||isModelPickerProps(id,arg2)){
     state.pickerIds.add(id)
     decorateItems(arg2,state.labelIcons)
     syncPillIcon(state.pill,state.labelIcons,extraOps)
    }
    if(state.pill?.textId===id&&arg2&&typeof arg2==='object'&&('text' in arg2||'spans' in arg2)){
     state.pill.text=plainText(arg2.text??arg2.spans)
     syncPillIcon(state.pill,state.labelIcons,extraOps)
    }
   }else if(op==='text'&&state.pill?.textId===id&&typeof arg2==='string'){
    if(applyTextOp(state.pill,arg2,arg3,node,operation[5])){
     syncPillIcon(state.pill,state.labelIcons,extraOps)
    }
   }else if((op==='replace'||op==='append'||op==='splice')&&state.pill?.textId===id){
    if(applyTextOp(state.pill,op,arg2,arg3,node)){
     syncPillIcon(state.pill,state.labelIcons,extraOps)
    }
   }else if(op==='del'){
    for(const key of state.pickerIds)if(key===id||key.startsWith(id+'.'))state.pickerIds.delete(key)
    if(state.pill){
     if(id===state.pill.id||state.pill.id.startsWith(id+'.'))state.pill=undefined
     else if(id===state.pill.iconId){
      state.pill.iconId=undefined
      state.pill.currentIcon=undefined
     }else if(id===state.pill.textId){
      state.pill.textId=undefined
      state.pill.text=''
     }
    }
   }
  }
 }
 if(extraOps.length)ops.push(...extraOps)
}
