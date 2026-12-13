import type {ToolDiff,WorkerView} from './types'
import {workerDiff} from './worker-diff'

export type ReviewNode={id:string;k:string;p?:Record<string,any>;c?:ReviewNode[]}
export type ReviewAnchor={dispatchId:string;path:string;hunkIndex:number;side:'old'|'new'|'file';line:number}
type Note={anchor:ReviewAnchor;text:string}
type Line={anchor:ReviewAnchor;text:string}

export function reviewButton(id:string,text:string,act:string):ReviewNode{
 return {id,k:'button',p:{text,actions:{click:act}}}
}
export function reviewText(id:string,text:string):ReviewNode{return {id,k:'text',p:{text}}}
export function reviewList(id:string,role:string,c:ReviewNode[]):ReviewNode{
 return {id,k:'list',p:{role,grow:1},c}
}
export function reviewItem(id:string,text:string,act:string,selected=false):ReviewNode{
 return {id,k:'item',p:{text,selected,actions:{click:act}},c:[reviewText(id+'.label',text)]}
}
export class ReviewEditor{
 text=''
 cursor=0
 set(text:string,cursor=text.length){
  this.text=text
  this.cursor=Math.max(0,Math.min(cursor,text.length))
 }
 edit(event:any){
  const {text,from,to,len,cursor}=event
  if(typeof text!=='string')return
  if(event.ev==='change')this.set(text)
  if(event.ev==='edit'&&(len===undefined||len===this.text.length)&&Number.isInteger(from)&&Number.isInteger(to)&&
   from>=0&&from<=to&&to<=this.text.length)this.set(this.text.slice(0,from)+text+this.text.slice(to),cursor??from+text.length)
 }
 key(key:string){
  const {cursor,text}=this
  if(key==='\x1b[D')this.set(text,cursor-1)
  else if(key==='\x1b[C')this.set(text,cursor+1)
  else if(key==='\x7f'||key==='\b'){
   if(cursor)this.set(text.slice(0,cursor-1)+text.slice(cursor),cursor-1)
  }else if(key==='\r'||key==='\n'||!/[\x00-\x1f]/.test(key)){
   this.set(text.slice(0,cursor)+(key==='\r'?'\n':key)+text.slice(cursor),cursor+key.length)
  }
 }
 render(id:string,role:string,placeholder:string):ReviewNode{
  return {id,k:'editor',p:{role,placeholder,text:this.text,cursor:this.cursor,maxLines:8,sendable:false}}
 }
}

export function diffHunks(diff:ToolDiff){
 return workerDiff(diff).hunks
}

function anchorLabel(a:ReviewAnchor){
 return a.path+(a.side==='file'?' (whole file)':':'+a.line+' ('+a.side+', hunk '+(a.hunkIndex+1)+')')
}

export class ReviewNotes{
 readonly id='orch.review.'+crypto.randomUUID()
 readonly editor=new ReviewEditor()
 readonly notes:Note[]=[]
 private files=new Map<string,ToolDiff[]>()
 private version=0
 private warning=''
 selected?:ReviewAnchor
 constructor(readonly dispatchId:string,view:WorkerView){this.sync(view)}
 sync(view:WorkerView){
  const files=new Map<string,ToolDiff[]>()
  for(const tool of view.tools)if(tool.dispatchId===this.dispatchId)for(const diff of tool.diffs??[]){
   const list=files.get(diff.path)??[]
   list.push({...diff})
   files.set(diff.path,list)
  }
  const changed=(path:string)=>JSON.stringify(this.files.get(path))!==JSON.stringify(files.get(path))
  if([...this.files.keys()].some(changed)||[...files.keys()].some(changed))this.version++
  for(let i=this.notes.length-1;i>=0;i--)if(changed(this.notes[i].anchor.path)){
   this.notes.splice(i,1)
   this.warning='Diff changed. Outdated notes were removed.'
  }
  if(this.selected&&changed(this.selected.path)){
   this.selected=undefined
   this.editor.set('')
   this.warning='Diff changed. Check the refreshed lines before adding notes.'
  }
  this.files=files
  if(!this.selected)this.selectFile(files.keys().next().value)
 }
 private selectFile(path?:string){
  if(this.selected&&this.selected.path!==path)this.version++
  if(path&&this.files.has(path))this.selected={dispatchId:this.dispatchId,path,side:'file',line:0,hunkIndex:-1}
 }
 lines():Line[]{
  const path=this.selected?.path
  if(!path)return []
  const result:Line[]=[]
  const hunks=this.files.get(path)?.filter(d=>!d.oldText?.includes('\0')&&!d.newText?.includes('\0')).flatMap(diffHunks)??[]
  for(const [hunkIndex,hunk] of hunks.entries()){
   let old=hunk.oldStart,next=hunk.newStart
   for(const text of hunk.lines){
    const side=text.startsWith('-')?'old':'new'
    const line=side==='old'?old:next
    if(!text.startsWith('+'))old++
    if(!text.startsWith('-'))next++
    result.push({anchor:{dispatchId:this.dispatchId,path,hunkIndex,side,line},text})
   }
  }
  return result
 }
 format(){
  if(!this.notes.length)return ''
  return ['Review notes for dispatch '+this.dispatchId,...this.notes.map(({anchor,text})=>'- '+anchorLabel(anchor)+': '+text)].join('\n')
 }
 event(event:any,readOnly:boolean){
  const action=event.act??event.action
  const prefix=this.id+'.'+this.version+'.'
  if(typeof action==='string'&&action.startsWith(prefix)){
   const [name,arg]=action.slice(prefix.length).split('=')
   if(name==='file')this.selectFile([...this.files.keys()][Number(arg)])
   else if(name==='line'){
    const line=this.lines()[Number(arg)]
    if(line)this.selected=line.anchor
   }else if(!readOnly){
    if(name==='add'&&this.selected&&this.editor.text.trim()){
     this.notes.push({anchor:this.selected,text:this.editor.text.trim()})
     this.editor.set('')
    }
    if(name==='remove'&&this.notes[Number(arg)])this.notes.splice(Number(arg),1)
    if(name==='insert')return this.format()
   }
  }else if(!readOnly&&event.id===prefix+'editor')this.editor.edit(event)
 }
 render(readOnly:boolean):ReviewNode{
  const id=this.id+'.'+this.version+'.'
  const selected=this.selected
  const files=[...this.files.keys()].map((path,i)=>reviewItem(id+'f'+i,path,id+'file='+i,path===selected?.path))
  const lines=this.lines().map(({anchor,text},i)=>reviewItem(id+'l'+i,anchor.side+' '+anchor.line+'  '+text,id+'line='+i,
   anchor.hunkIndex===selected?.hunkIndex&&anchor.side===selected?.side&&anchor.line===selected.line))
  return {id:this.id,k:'overlay',p:{role:'omp.review',size:'full',modal:true},c:[
   reviewButton(id+'back','Back to worker',this.id+'.close'),
   reviewText(id+'title',this.warning||'Choose a file for a whole-file note, or select a line.'),
   {id:id+'split',k:'row',p:{role:'omp.review.split',grow:1},c:[
    reviewList(id+'files','omp.review.files',files),reviewList(id+'diff','omp.review.diff',lines)
   ]},
   ...this.notes.map(({anchor,text},i)=>({id:id+'n'+i,k:'item',p:{role:'omp.review.note'},c:[
    reviewText(id+'t'+i,anchorLabel(anchor)+': '+text),...readOnly?[]:[reviewButton(id+'r'+i,'Remove',id+'remove='+i)]
   ]})),
   ...selected&&!readOnly?[
    reviewText(id+'anchor',anchorLabel(selected)),this.editor.render(id+'editor','omp.review.composer','Add review note'),
    reviewButton(id+'add','Add note',id+'add'),
    ...this.notes.length?[reviewButton(id+'insert','Insert notes into draft',id+'insert')]:[]
   ]:[],
  ]}
 }
}
