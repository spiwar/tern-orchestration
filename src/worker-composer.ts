import type {QueuedWorkerMessage,WorkerView} from './types'
import {WorkerQuestion,workerAskDialog,type WorkerNode} from './worker-questions'

type Paste={id:number;at:number;text:string;preview:string}
type Draft={text:string;cursor:number;pastes:Paste[]}
type Snapshot={workerId:string;revision:number;draft:Draft;undo:Draft[]}
type Notice={text:string;error?:boolean}
export type ComposerEvents={
 takeQueued?(id:string,messageId:string):Promise<QueuedWorkerMessage|undefined>
 replyWorker?(id:string,questionId:string,answer:string):Promise<boolean>
 loadDraft?(id:string):Promise<string|undefined>
 saveDraft?(id:string,text:string):Promise<boolean>
}
const empty=():Draft=>({text:'',cursor:0,pastes:[]})
const win32Navigation:Record<number,string>={35:'\x1b[F',36:'\x1b[H',37:'\x1b[D',38:'\x1b[A',40:'\x1b[B',39:'\x1b[C',46:'\x1b[3~'}
const keypadKeys:Record<number,string>={
 57409:'.',57410:'/',57411:'*',57412:'-',57413:'+',57415:'=',57416:',',
 57417:'\x1b[D',57418:'\x1b[C',57419:'\x1b[A',57420:'\x1b[B',57423:'\x1b[H',57424:'\x1b[F',57426:'\x1b[3~'
}
const usShift:Record<string,string>={
 '1':'!','2':'@','3':'#','4':'$','5':'%','6':'^','7':'&','8':'*','9':'(','0':')',
 '-':'_','=':'+','[':'{',']':'}','\\':'|',';':':',"'":'"',',':'<','.':'>','/':'?','`':'~'
}
function usShiftText(base:string){
 const upper=base.toUpperCase()
 return usShift[base]??(Array.from(upper).length===1?upper:base)
}
function keyTextParam(part:string|undefined){
 if(part===undefined||!/^[0-9]+$/.test(part))return undefined
 const point=Number(part)
 if(point<32||point>=127&&point<160||point>=0xd800&&point<=0xdfff||point>0x10ffff)return undefined
 return String.fromCodePoint(point)
}
function associatedText(value:string){
 let text=''
 for(const part of value.split(':')){
  const char=keyTextParam(part)
  if(char!==undefined)text+=char
 }
 return text||undefined
}
export function workerKeyText(key:string){
 if(!key.startsWith('\x1b'))return key
 if(key==='\x1bOM')return '\r'
 if(key==='\x1b\x1b[A')return '\x1b[1;3A'
 if(key==='\x1b\r'||key==='\x1b\n')return '\n'
 if(key.startsWith('\x1b\x1b'))return ''
 const csi=key.match(/^\x1b\[([0-9:;]*)([@-~])$/)
 if(csi&&/^[0-9:]*;[0-9]*:0*3(?:[:;]|$)/.test(csi[1]??''))return ''
 const win32=key.match(/^\x1b\[(\d+);\d+;(\d+);([01]);(\d+);\d+_$/)
 const kitty=key.match(/^\x1b\[([0-9:;]*)u$/)
 const tmux=key.match(/^\x1b\[27;(\d+);(\d+)~$/)
 if(!win32&&!kitty&&!tmux){
  if(/^\x1b\[[^\x1b]*u$/.test(key))return ''
  return key
 }
 if(win32?.[3]==='0')return ''
 let kittyCode:number|undefined,kittyMod:number|undefined,kittyAssoc:string|undefined,kittyShifted:string|undefined
 if(kitty){
  const params=kitty[1]??''
  const fields=params===''?[]:params.split(';')
  const codes=(fields[0]??'').split(':')
  const codePart=codes[0]??''
  if(!/^[0-9]+$/.test(codePart))return ''
  kittyCode=Number(codePart)
  kittyShifted=keyTextParam(codes[1])
  if(fields.length>2)kittyAssoc=associatedText(fields[2]??'')
  const modHead=(fields[1]??'').split(':')[0]??''
  kittyMod=modHead===''?undefined:Number(modHead)
 }
 const vk=Number(win32?.[1])
 const code=Number(win32?.[2]??kittyCode??tmux?.[2])
 const mod=win32?Number(win32[4]):Math.max(1,Number(tmux?.[1]??kittyMod??1))-1
 if(kitty&&code===0){
  if(kittyAssoc===undefined||mod&(2|4|8|16|32))return ''
  return kittyAssoc
 }
 if(!win32&&(mod&(8|16|32)||code>=0xd800&&code<=0xdfff||code<32&&![8,9,13,27].includes(code)||code>=128&&code<160))return ''
 const controlled=win32?!!(mod&12):!!(mod&4)
 const alt=win32?!!(mod&3):!!(mod&2)
 const shift=win32?!!(mod&16):!!(mod&1)||!!tmux&&code>=65&&code<=90
 const modified=controlled||alt||shift
 if(code===13||vk===13||kitty&&code===57414)return modified?'\n':'\r'
 if(code===27||vk===27)return modified?'':'\x1b'
 if(code===127||code===8||vk===8)return alt?'\x1b\x7f':'\x7f'
 if(!win32&&code>=57344&&code<=57454){
  if(!kitty||controlled||alt)return ''
  if(kittyAssoc!==undefined&&code>=57399&&code<=57416)return kittyAssoc
  if(code>=57399&&code<=57408)return String(code-57399)
  return keypadKeys[code]??''
 }
 if(alt&&vk===38)return '\x1b[1;3A'
 if(controlled&&(vk===37||vk===39))return vk===37?'\x1b[1;5D':'\x1b[1;5C'
 const letter=win32?vk:code>=97&&code<=122?code-32:code
 if(alt&&(letter===66||letter===70))return letter===66?'\x1bb':'\x1bf'
 if(controlled&&shift&&(letter===90||code===26))return '\x19'
 if(controlled&&[67,75,82,85,87,89,90].includes(letter))return String.fromCharCode(letter-64)
 if(win32&&!code)return win32Navigation[vk]??''
 if(code&&code<=0x10ffff&&(!controlled&&!alt||win32&&code<32)){
  if(kitty){
   if(kittyAssoc!==undefined)return kittyAssoc
   const base=String.fromCodePoint(code)
   return shift?kittyShifted??usShiftText(base):base
  }
  const text=String.fromCodePoint(code)
  return !win32&&shift?text.toUpperCase():text
 }
 return ''
}
const lineCount=(text:string)=>(text.match(/\r\n?|\n/g)?.length??0)+1
function expanded({text,pastes}:Draft){
 let result='',start=0
 for(const paste of pastes){
  result+=text.slice(start,paste.at)+paste.text
  start=paste.at+1
 }
 return result+text.slice(start)
}
const receipts={
 started:'Follow-up started',interrupted:'Interrupted · follow-up started',steered:'Steered current turn',
 adapter_started:'Adapter started a separate turn',queued:'Queued for next turn',steer_fallback:'Steering unavailable · queued for next turn'
}
export function deliveryNotice(receipt:any):Notice{
 const delivery=receipt?.steer_fallback?'steer_fallback':receipt?.delivery
 if(!receipt?.error&&delivery==='waiting_for_tool')return {text:`Waiting for ${receipt.waiting_tool||'current tool'} to finish before steering`}
 if(!receipt?.error&&Object.hasOwn(receipts,delivery))return {text:receipts[delivery as keyof typeof receipts]}
 return {text:receipt?.error?'Send failed · '+String(receipt.error).slice(0,160):'Delivery unconfirmed · check before resending',error:true}
}

export class WorkerComposer{
 private draft=empty()
 private undo:Draft[]=[]
 private redo:Draft[]=[]
 private serial=0
 private revision=0
 private pending=new Map<number,Snapshot>()
 private failed:Snapshot[]=[]
 private history:string[]=[]
 private browsing?:{scratch:Draft;index:number}
 private search?:{query:string;index:number}
 private taking=new Set<string>()
 private queue:QueuedWorkerMessage[]=[]
 private timer?:ReturnType<typeof setTimeout>
 private clipboardTimer?:ReturnType<typeof setTimeout>
 private saved:string|undefined=''
 private saving?:Promise<void>
 private disposed=false
 private restoreStarted=false
 readonly forms=new Map<string,WorkerQuestion>()
 openQuestionId:string|undefined
 notice?:Notice
 constructor(readonly workerId:string,private events:ComposerEvents={},private changed:()=>void=()=>{},private refresh:()=>void=()=>{}){}
 get editor(){const {text,cursor}=this.draft;return {text,cursor}}
 get text(){return expanded(this.draft)}
 get lastQueued(){return this.queue.at(-1)?.id}
 get pastes(){return this.draft.pastes}
 get busy(){return !!(this.pending.size||this.taking.size)}
 get matches(){
  const query=this.search?.query.toLowerCase()
  return query===undefined?[]:this.history.filter(entry=>entry.toLowerCase().includes(query)).reverse()
 }
 sync(view:WorkerView){
  this.queue=(view.queuedMessages??[]).filter(m=>m.workerId===this.workerId&&m.status==='queued')
  const questions=(view.questions??[]).filter(q=>q.workerId===this.workerId&&q.status==='pending'&&q.fields?.length)
  for(const id of this.forms.keys())if(!questions.some(q=>q.id===id))this.forms.delete(id)
  for(const q of questions)if(!this.forms.has(q.id))this.forms.set(q.id,new WorkerQuestion(q))
  if(this.openQuestionId&&!this.forms.has(this.openQuestionId))this.openQuestionId=undefined
 }
 async restore(){
  if(this.restoreStarted||!this.events.loadDraft)return
  this.restoreStarted=true
  const text=await this.events.loadDraft(this.workerId).catch(()=>undefined)
  if(this.disposed||!text||this.revision||this.draft.text||text.length>65536)return
  this.saved=text
  this.draft={text,cursor:text.length,pastes:[]}
  this.notice={text:'Restored saved draft'}
  this.changed()
 }
 dispose(){
  clearTimeout(this.timer)
  clearTimeout(this.clipboardTimer)
  this.disposed=true
 }
 unsupportedPaste(){
  if(this.clipboardTimer)return
  const notice={text:'Worker chat supports text paste only'}
  this.notice=notice
  this.changed()
  this.clipboardTimer=setTimeout(()=>{
   this.clipboardTimer=undefined
   if(this.notice===notice){this.notice=undefined;this.changed()}
  },3000)
  this.clipboardTimer.unref()
 }
 flush(force=false){
  clearTimeout(this.timer)
  if(this.disposed||!this.events.saveDraft)return
  const text=expanded(this.browsing?.scratch??this.draft)
  if(!text&&this.pending.size)return this.saving
  if(!force&&text===this.saved)return this.saving
  this.saved=text
  return this.saving=this.events.saveDraft(this.workerId,text).catch(()=>false).then(ok=>{
   if(!this.disposed&&this.saved===text&&(!ok||text.length>65536)){
    if(!ok)this.saved=undefined
    this.notice={text:ok?'Draft too large to save':'Draft could not be saved',error:true}
    this.changed()
   }
  })
 }
 private update(next:Draft,record=true){
  if(record){
   this.undo.push(this.draft)
   if(this.undo.length>100)this.undo.shift()
   this.redo=[]
  }
  this.browsing=undefined
  this.draft=next
  this.revision++
  if(this.events.saveDraft){
   clearTimeout(this.timer)
   this.timer=setTimeout(()=>this.flush(),200)
  }
 }
 edit(from:number,to:number,insert:string,cursor=from+insert.length,paste=false){
  const {text,pastes}=this.draft
  if(from<0||to<from||to>text.length)return
  if(this.search){this.search.query+=insert;this.search.index=0;return}
  const count=paste?lineCount(insert):0
  const chip=paste&&(insert.length>=400||count>=6)?{id:++this.serial,at:from,text:insert,
   preview:count+(count===1?' line':' lines')+' · '+insert.slice(0,48).replace(/\s+/g,' ')}:undefined
  if(chip){insert='\ufffc';cursor=from+1}
  const next=text.slice(0,from)+insert+text.slice(to)
  const moved=pastes.filter(p=>p.at<from||p.at>=to).map(p=>p.at<from?p:{...p,at:p.at+insert.length-(to-from)})
  if(chip){moved.push(chip);moved.sort((a,b)=>a.at-b.at)}
  const position=Math.max(0,Math.min(cursor,next.length))
  if(from===to&&!insert){this.draft={...this.draft,cursor:position};return}
  this.update({text:next,cursor:position,pastes:moved})
 }
 chip(id:number,expand:boolean){
  const paste=this.pastes.find(p=>p.id===id)
  if(paste)this.edit(paste.at,paste.at+1,expand?paste.text:'')
 }
 private append(text:string){
  const old=this.browsing?.scratch??this.draft
  this.search=undefined
  this.draft=old
  this.edit(old.text.length,old.text.length,(old.text?'\n':'')+text)
 }
 recover(revision:number){
  const index=this.failed.findIndex(s=>s.revision===revision)
  if(index<0)return
  const [snapshot]=this.failed.splice(index,1)
  if(this.draft.text||this.browsing||this.revision!==snapshot.revision+1)this.append(expanded(snapshot.draft))
  else{
   this.undo=snapshot.undo
   this.redo=[]
   this.search=undefined
   this.update(snapshot.draft,false)
  }
  this.notice={text:'Draft restored · check delivery before resending'}
 }
 async send(message:string,deliver:(task:string)=>unknown){
  if(this.search){this.choose(this.search.index);this.changed();return}
  if(this.pastes.length&&message!==this.draft.text&&message!==this.text){
   this.notice={text:'Draft changed · review the paste before sending',error:true}
   this.changed()
   return
  }
  const draft=this.pastes.length||message===this.draft.text?this.draft:{text:message,cursor:message.length,pastes:[]}
  const task=expanded(draft)
  if(!task.trim())return
  const snapshot={workerId:this.workerId,revision:this.revision,draft,undo:this.undo}
  this.pending.set(snapshot.revision,snapshot)
  this.undo=[];this.redo=[]
  this.update(empty(),false)
  clearTimeout(this.timer)
  this.changed()
  let response:unknown
  try{response=await deliver(draft.pastes.length?task:task.trim())}catch{}
  if(this.disposed)return
  this.pending.delete(snapshot.revision)
  this.notice=deliveryNotice(response)
  if(this.notice.error){
   this.failed.push(snapshot)
  }else{
   this.history.push(task)
   if(this.history.length>100)this.history.shift()
   this.flush(true)
   this.refresh()
  }
  this.changed()
 }
 async take(messageId:string){
  if(!this.events.takeQueued||this.taking.has(messageId)||!this.queue.some(m=>m.id===messageId))return
  this.taking.add(messageId)
  this.changed()
  const message=await this.events.takeQueued(this.workerId,messageId).catch(()=>undefined)
  if(this.disposed)return
  this.taking.delete(messageId)
  this.queue=this.queue.filter(m=>m.id!==messageId)
  if(message?.workerId===this.workerId&&message.id===messageId){
   this.append(message.task)
   this.notice={text:'Removed from queue · editing draft'}
  }else this.notice={text:'Could not take message · check queue status',error:true}
  this.changed()
  this.refresh()
 }
 async answer(value:string){
  const [id,...parts]=value.split(':'),form=this.forms.get(id)
  if(!form||form.busy||!this.events.replyWorker)return
  const verb=parts.join(':')
  if(verb==='open'){
   this.openQuestionId=id
   this.changed()
   return
  }
  const answer=form.action(verb)
  this.changed()
  if(!answer)return
  const ok=await this.events.replyWorker(this.workerId,id,answer).catch(()=>false)
  if(this.disposed||this.forms.get(id)!==form)return
  if(ok)this.forms.delete(id)
  else{
   form.busy=false
   this.notice={text:'Reply not confirmed · check pending question',error:true}
  }
  this.changed()
  this.refresh()
 }
 askDialog(readOnly:boolean):WorkerNode|undefined{
  return workerAskDialog(this.forms,this.openQuestionId,readOnly,this.workerId)
 }
 private browse(delta:number){
  if(!this.history.length||(!this.browsing&&delta>0))return
  const state=this.browsing??={scratch:this.draft,index:this.history.length}
  state.index=Math.max(0,Math.min(this.history.length,state.index+delta))
  const text=this.history[state.index]
  if(text===undefined){this.draft=state.scratch;this.browsing=undefined}
  else this.draft={text,cursor:text.length,pastes:[]}
 }
 choose(index:number){
  const text=this.matches[index]
  this.search=undefined
  if(text!==undefined)this.update({text,cursor:text.length,pastes:[]})
 }
 key(key:string){
  return this.decodedKey(workerKeyText(key))
 }
 decodedKey(key:string){
  if(!key)return
  const {text,cursor}=this.draft
  if(this.search){
   const s=this.search
   if(key==='\x1b'||key==='\x03')this.search=undefined
   else if(key==='\r')this.choose(s.index)
   else if(key==='\x1b[A')s.index=Math.max(0,s.index-1)
   else if(key==='\x1b[B'||key==='\x12')s.index=Math.max(0,Math.min(this.matches.length-1,s.index+1))
   else if(key==='\x7f'||key==='\b'){s.query=Array.from(s.query).slice(0,-1).join('');s.index=0}
   else if(!/[\x00-\x1f\x7f]/.test(key)){s.query+=key;s.index=0}
   return
  }
  const before=text.slice(0,cursor),after=text.slice(cursor)
  const left=Math.max(0,cursor-((text.codePointAt(cursor-2)??0)>0xffff?2:1))
  const right=Math.min(text.length,cursor+((text.codePointAt(cursor)??0)>0xffff?2:1))
  const move=(cursor:number)=>{this.draft={...this.draft,cursor}}
  const wordLeft=()=>{
   let start=before.trimEnd().length
   while(start>0&&!/\s/.test(text[start-1]))start--
   return start
  }
  const lineStart=before.lastIndexOf('\n')+1,lineEnd=text.indexOf('\n',cursor)
  switch(key){
   case '\r':return 'send'
   case '\x1b':case '\x03':return 'escape'
   case '\x1b[1;3A':if(this.lastQueued)void this.take(this.lastQueued);break
   case '\x12':this.search={query:'',index:0};break
   case '\x1b[A':
    if(!lineStart||this.browsing)this.browse(-1)
    else{const prev=before.lastIndexOf('\n',lineStart-2)+1;move(Math.min(lineStart-1,prev+cursor-lineStart))}
    break
   case '\x1b[B':
    if(lineEnd<0||this.browsing)this.browse(1)
    else{const end=text.indexOf('\n',lineEnd+1);move(Math.min(end<0?text.length:end,lineEnd+1+cursor-lineStart))}
    break
   case '\x1a':case '\x19':{
    const undo=key==='\x1a',target=(undo?this.undo:this.redo).pop()
    if(target){(undo?this.redo:this.undo).push(this.draft);this.update(target,false)}
    break
   }
   case '\x1bb':case '\x1b[1;5D':move(wordLeft());break
   case '\x1bf':move(cursor+after.match(/^\s*\S*/)![0].length);break
   case '\x1b[1;5C':move(cursor+after.match(/^\S*\s*/)![0].length);break
   case '\x17':case '\x1b\x7f':case '\x1b\b':this.edit(wordLeft(),cursor,'');break
   case '\x0b':this.edit(cursor,lineEnd<0?text.length:lineEnd===cursor?cursor+1:lineEnd,'');break
   case '\x15':this.edit(lineStart,cursor,'');break
   case '\x7f':case '\b':this.edit(left,cursor,'');break
   case '\x1b[3~':this.edit(cursor,right,'');break
   case '\x1b[D':move(left);break
   case '\x1b[C':move(right);break
   case '\x1b[H':case '\x1bOH':case '\x1b[1~':move(0);break
   case '\x1b[F':case '\x1bOF':case '\x1b[4~':move(text.length);break
   default:if(key&&(key==='\n'||!/[\x00-\x1f\x7f]/.test(key)))this.edit(cursor,cursor,key)
  }
 }
 controls(readOnly:boolean):WorkerNode{
  const id='orch.worker.controls',children:WorkerNode[]=[]
  const label=(id:string,text:string,error=false):WorkerNode=>({id,k:'text',p:{text,tone:error?'error':'muted',wrap:'none',grow:1}})
  const button=(key:string,text:string,action:string,disabled=false):WorkerNode=>({id:key,k:'button',p:{text,size:'sm',disabled:disabled||readOnly,
   actions:disabled||readOnly?undefined:{click:'orch.worker_'+action+'='+this.workerId+':'+key.split('.').at(-1)}}})
  if(this.notice)children.push(label(id+'.notice',this.notice.text,this.notice.error))
  if(!readOnly){
   for(const snapshot of this.failed)children.push(button(id+'.restore.'+snapshot.revision,
    (this.draft.text?'Append':'Restore')+' draft · '+expanded(snapshot.draft).slice(0,40),'restore'))
   if(this.search){
    const matches=this.matches,start=Math.max(0,this.search.index-3)
    children.push(label(id+'.query','History · '+this.search.query+(matches.length?'':' · No matches')))
    matches.slice(start,start+5).forEach((text,i)=>children.push(button(id+'.match.'+(i+start),
     (this.search!.index===i+start?'› ':'')+text.replace(/\s+/g,' ').slice(0,80),'history')))
   }
  }
  for(const m of this.queue){
   const key=id+'.queue.'+m.id
   children.push({id:key,k:'row',p:{role:'omp.queue',gap:'xs'},c:[
    label(key+'.text','Queued · '+m.task.replace(/\s+/g,' ').slice(0,72)),
    ...(!readOnly&&this.events.takeQueued?[button(id+'.take.'+m.id,m.id===this.lastQueued?'Edit (Alt+Up)':'Edit','take',this.taking.has(m.id))]:[])
   ]})
  }
  for(const paste of this.pastes){
   const key=id+'.paste.'+paste.id
   children.push({id:key,k:'row',p:{role:'omp.composer.chip',kind:'paste',composerPart:'attachments'},c:[
    label(key+'.text',paste.preview),
    button(id+'.expand.'+paste.id,'Expand','expand'),button(id+'.remove.'+paste.id,'Remove','remove')
   ]})
  }
  return {id,k:'col',p:{hidden:!children.length},c:children}
 }
 action(name:string,value:string){
  if(name==='orch.worker_question'){void this.answer(value);return}
  const [id,key]=value.split(':')
  if(id!==this.workerId)return
  if(name==='orch.worker_take'){void this.take(key);return}
  if(name==='orch.worker_restore')this.recover(Number(key))
  else if(name==='orch.worker_expand'||name==='orch.worker_remove')this.chip(Number(key),name==='orch.worker_expand')
  else if(name==='orch.worker_history')this.choose(Number(key))
  else return
  this.changed()
 }
}
