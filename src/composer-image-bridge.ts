import {imageBlob,MAX_BLOB_BYTES,stageImageBlob,type ImageBlob} from './read-image-preview'
import type {ImageRelay} from './image-relay'

export const CLIPBOARD_OSC='\x1b]5522;'
const ST='\x1b\\'
const PREFIX='orch.composer.image.'
const MAX_ENCODED=4*Math.ceil(MAX_BLOB_BYTES/3)
type Node={id:string;k:string;p?:Record<string,any>;c?:Node[]}
type Pill={id:string;key:string;parent:string;props:Record<string,any>}
type DockEntry=[string,{parent:string;k:string;props:Record<string,any>}]
export type MediaChip={kind:'image'|'video'|'audio';name:string;meta:string}
type Attachment={pill:Pill;image?:ImageBlob;media?:MediaChip;editable:boolean}
type LegacySlot=Attachment&{native:false;thumb:string;heading:string;label:string}
type NativeSlot=Attachment&{native:true;pictureId?:string;sizeId?:string;sizeText?:string;sizeApplied?:string;endId?:string;replayed?:boolean}
type Slot=LegacySlot|NativeSlot
type Paste={mime:string;parts:Buffer[];size:number}
type Pending={mime:string;image?:ImageBlob;media?:MediaChip}
type ReplayItem={image:ImageBlob;wire:ImageBlob;media?:MediaChip}
type Replay={size:number;originals:Set<string>;items:ReplayItem[];replacements:Map<string,ReplayItem>}
const annotateProps={title:'Annotate',actions:{click:'annotate'}}

export function sniffImage(bytes:Uint8Array){
 const b=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength)
 if(b.length>=8&&b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))return 'image/png'
 if(b.length>=3&&b[0]===0xff&&b[1]===0xd8&&b[2]===0xff)return 'image/jpeg'
 if(b.length>=6&&/^GIF8[79]a$/.test(b.toString('latin1',0,6)))return 'image/gif'
 if(b.length>=12&&b.toString('latin1',0,4)==='RIFF'&&b.toString('latin1',8,12)==='WEBP')return 'image/webp'
}

function isChip(k:string,role?:string){
 return k==='attachment'||k==='card'&&role==='omp.composer.chip'
}

function chipKey(id:string,props:Record<string,any>):string{
 return /^a\d+$/.test(props.key)?props.key:id.match(/(?:^|\.)(a\d+)$/)?.[1]??id
}

function isMedia({props}:Pill){
 return props.kind==='audio'||props.kind==='video'||props.kind==='pdf'
}

function isImageChip(media?:MediaChip){
 return !media||media.kind==='image'
}

function decode(data:string){
 if(!data.length||data.length>MAX_ENCODED||data.length%4||!/^[A-Za-z0-9+/]+={0,2}$/.test(data))return
 return Buffer.from(data,'base64')
}

function remove(slot:Slot){
 const id=slot.native?slot.endId:slot.pill.id
 return '\x1b]877;tsp;e;'+JSON.stringify({sf:'acp',ev:'action',id,act:slot.native?'click':'remove'})+ST
}

function paste({bytes,mime}:ImageBlob,tag:string){
 const read=CLIPBOARD_OSC+'type=read:status='
 const data=read+'DATA:mime='+Buffer.from(mime).toString('base64')
 const done=read+'DONE'+ST
 const frames=[read+'OK:pw='+tag+ST,data+ST,done,read+'OK'+ST]
 const buf=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.length)
 for(let i=0;i<buf.length;i+=3072)frames.push(data+';'+buf.toString('base64',i,i+3072)+ST)
 frames.push(done)
 return frames.join('')
}

function thumbnail(image:ImageBlob,label:string,editable:boolean){
 return {blob:image.id,w:image.width,h:image.height,alt:label,max:{w:'12ch',h:'4lines'},fit:'contain',
  ...(editable?annotateProps:{})}
}

function dimensions(image:ImageBlob){return {text:`${image.width}×${image.height}`,tone:'muted',wrap:'none'}}

function chip({pill:{id,props},thumb,image,media,editable,heading,label}:LegacySlot):Node{
 if(!image)return {id,k:'attachment',p:props}
 const name=media?.name??props.name
 return {id,k:'card',p:{key:props.key,role:'omp.composer.chip',tone:'accent',kind:media?.kind??'image',head:[{s:'strong',t:heading}],...(label?{title:label}:{})},c:[
  {id:thumb,k:'image',p:thumbnail(image,name,editable)},
  {id:thumb+'.info',k:'row',p:{gap:'xs',align:'center'},c:[
   {id:thumb+'.dims',k:'text',p:media?.meta?{text:media.meta,tone:'muted',wrap:'none'}:dimensions(image)},
   {id:thumb+'.remove',k:'button',p:{text:'×',title:'Remove '+name,variant:'quiet',size:'sm',actions:{click:'remove'}}},
  ]},
 ]}
}

function patchNative(ops:any[],slot:NativeSlot,old?:Slot,node?:Node){
 const {pill:{id,props},pictureId,sizeId,media,editable,image,replayed}=slot
 const imageChip=!!image&&isImageChip(media)
 if(imageChip)for(let i=ops.length-1;i>=0;i--){
  const op=ops[i]
  if(op?.[0]!=='set'||op[1]!==id||!op[2]||typeof op[2]!=='object'||!('head' in op[2]))continue
  const head=op[2].head
  const heading=typeof head==='string'?head:Array.isArray(head)?head.map(span=>span?.t??span?.text??'').join(''):''
  if(/^#\d+$/.test(heading))continue
  const {head:_head,...rest}=op[2]
  if(Object.keys(rest).length)ops[i]=['set',id,rest]
  else ops.splice(i,1)
 }
 const patch=(target:string,values:Record<string,any>,changed:boolean)=>{
  const added=target===id?node:node?.c?.find(c=>c.id===target)
  if(added)Object.assign(added.p??={},values)
  else if(changed||ops.some(([op,key,p])=>key===target&&(op==='add'||op==='set'&&Object.keys(values).some(k=>k in p)))){
   ops.push(['set',target,values])
  }
 }
 if(media){
  if(isImageChip(media)){
   const title=media.name||undefined
   patch(id,{kind:'image',tone:'accent',...(title?{title}:{})},old?.media!==media)
  }else patch(id,{head:media.name,kind:media.kind,tone:'accent'},old?.media!==media)
  if(sizeId){
   const text=media.meta||(image?dimensions(image).text:undefined)
   if(text!==undefined){
    patch(sizeId,{text},old?.media!==media||!old.native||old.sizeId!==sizeId||old.sizeApplied!==text)
    slot.sizeApplied=text
   }
  }
 }else{
  if(old?.media&&!node){
   ops.push(['set',id,{head:props.head??null,kind:props.kind??null,tone:props.tone??null,title:props.title??null}])
   if(sizeId)ops.push(['set',sizeId,{text:slot.sizeText??null}])
  }else if(sizeId&&image){
   const text=dimensions(image).text
   patch(sizeId,{text},!old?.native||old.sizeId!==sizeId||old.sizeApplied!==text||old.image!==image)
   slot.sizeApplied=text
  }
 }
 if(pictureId){
  if(replayed&&imageChip)patch(pictureId,{blob:image.id,w:image.width,h:image.height},true)
  if(editable)patch(pictureId,annotateProps,!old?.native||!old.editable||old.pictureId!==pictureId)
  else if(old?.editable&&!node)ops.push(['set',pictureId,{title:null,actions:null}])
 }
}

export class ComposerImageBridge{
 private readonly tag='orch'+crypto.randomUUID().replaceAll('-','')
 readonly localRead=CLIPBOARD_OSC+'type=read:pw='+this.tag
 relay?:ImageRelay
 private transfer?:Paste
 private pending:Pending[]=[]
 private replay?:Replay
 private slots:Slot[]=[]
 private added=new Map<string,Node>()
 private staged=new Set<string>()
 private serial=0
 private removed?:string
 stableKeys=false
 annotate=false
 enabled=true

 constructor(private publish:(blob:ImageBlob,cached:boolean)=>void,private inject:(ops:any[])=>void){}

 blob(id:string){
  const live=this.slots.find(slot=>slot.image?.id===id)?.image
   ??this.pending.find(pending=>pending.image?.id===id)?.image
   ??this.replay?.items.find(item=>item.image.id===id)?.image
  return live??this.relay?.originalById(id)
 }

 private liveIds(){
  const ids=new Set<string>()
  for(const slot of this.slots)if(slot.image)ids.add(slot.image.id)
  for(const pending of this.pending)if(pending.image)ids.add(pending.image.id)
  if(this.replay)for(const item of this.replay.items)ids.add(item.image.id)
  return ids
 }

 private releaseIds(ids:(string|undefined)[]){
  if(!this.relay)return
  const live=this.liveIds()
  for(const id of ids){
   if(!id||live.has(id))continue
   this.relay.release(id)
  }
 }

 capture(body:string){
  if(!this.enabled)return
  const end=body.indexOf(';')
  const header=end<0?body:body.slice(0,end)
  if(!header.startsWith('type=read:'))return
  const status=header.match(/:status=([^:]+)/)?.[1]
  if(status==='DATA'){
   if(end<0||end===body.length-1)return
   const encoded=header.match(/:mime=([^:]+)/)?.[1]
   if(!encoded||encoded.length>128)return
   const mime=Buffer.from(encoded,'base64').toString()
   if(!mime.startsWith('image/'))return
   const transfer=this.transfer??={mime,parts:[],size:0}
   if(transfer.size>MAX_BLOB_BYTES)return
   const part=decode(body.slice(end+1))
   if(!part||mime!==transfer.mime||transfer.size+part.length>MAX_BLOB_BYTES){
    transfer.parts=[];transfer.size=MAX_BLOB_BYTES+1
    return
   }
   transfer.parts.push(part);transfer.size+=part.length
   return
  }
  const completed=this.transfer
  this.transfer=undefined
  if(status==='DONE'&&completed){
    const bytes=Buffer.concat(completed.parts)
    const mime=sniffImage(bytes)??completed.mime
    const image=imageBlob(bytes,mime)
    this.pending.push({mime,image})
   }
 }

 expect(image:ImageBlob,media?:MediaChip,wireMime?:string){
  if(!this.enabled)return
  this.pending.push({mime:wireMime??image.mime,image,media})
  if(this.relay)this.stage(image)
 }

 addedNode(node:Node){
  if(isChip(node.k,node.p?.role))this.added.set(node.id,node)
 }

 private stage(image:ImageBlob){
  if(this.staged.has(image.id))return
  this.staged.add(image.id)
  void stageImageBlob(image).then(cached=>{
   if(this.liveIds().has(image.id))this.publish(image,cached)
  })
 }

 private replace(ops:any[],slot:LegacySlot,before:string|null){
  const {id,parent}=slot.pill
  ops.push(['del',id],['add',id,parent,before,chip(slot)])
 }

 private finishReplay(slots:Slot[],stable:boolean,ops:any[]){
  const replay=this.replay
  if(!replay)return
  if(stable){
   if(replay.replacements.size!==replay.items.length||slots.some(slot=>replay.originals.has(slot.pill.key)))return
  }else{
   if(slots.length!==replay.size)return
   const updated=slots.some(slot=>replay.originals.has(slot.pill.key)&&(
    this.added.has(slot.pill.id)||slot.native&&ops.some(([op,id,p])=>op==='set'&&id===slot.pictureId&&p?.blob)
   ))
   if(this.slots.length===slots.length&&!updated)return
  }
  this.replay=undefined
 }

 sync(nodes:DockEntry[],ops:any[]){
  const previous=this.slots
  const chips=nodes.find(([,node])=>node.props.role==='omp.composer.chips')?.[0]
  if(!chips){
   if(previous.length||this.replay||this.pending.length)this.reset()
   this.added.clear()
   return
  }
  if(!previous.length&&!this.added.size&&!this.pending.length)return
  const pills=nodes.flatMap(([id,node])=>node.parent===chips&&isChip(node.k,node.props.role)?[{id,key:chipKey(id,node.props),parent:chips,props:node.props,native:node.k==='card'}]:[])
  if(ops.some(([op,id,p])=>op==='set'&&id===chips&&p?.hidden===true)){
   this.reset(pills.length?ops:undefined)
   return
  }
  pills.sort((a,b)=>Number(a.key.slice(1))-Number(b.key.slice(1)))
  const byKey=new Map(previous.map(slot=>[slot.pill.key,slot]))
  const stable=this.stableKeys||pills.some((pill,i)=>pill.key!=='a'+i||isMedia(pill))
  const removed=previous.findIndex(slot=>slot.pill.key===this.removed)
  const shrink=previous.length-pills.length
  const shift=!stable&&removed>=0&&shrink>0
  if(shift||!pills.some(pill=>pill.key===this.removed))this.removed=undefined
  const replay=this.replay
  const originalsRemain=!!replay&&pills.some(pill=>replay.originals.has(pill.key))
  let imageIndex=0
  const slots:Slot[]=pills.map((pill,i)=>{
   const old=byKey.get(pill.key)
   const source=isMedia(pill)?undefined:shift&&i>=removed?previous[i+shrink]:old
   const {name,mime,removable,kind,head,end}=pill.props
   const children=pill.native?nodes.filter(([,node])=>node.parent===pill.id):[]
   const picture=children.find(([,node])=>node.k==='image')
   const size=children.find(([,node])=>node.k==='text')
   const replacement=replay?.items[replay.replacements.size]
   const candidate=replacement?[replacement.wire.mime,replacement.image.mime]:this.pending[0]?[this.pending[0].mime,this.pending[0].image?.mime]:[]
   const matches=pill.native?kind==='image'||/^Image \d+$/.test(picture?.[1].props.alt)||/^#\d+$/.test(head)
    :removable&&/^Image \d+$/.test(name)&&candidate.includes(mime)
   let image=source?.image,media=source?.media,replayed=false
   if(this.enabled&&!isMedia(pill)&&matches){
    if(replay&&replacement){
     if(!source?.image&&!originalsRemain){
      replay.replacements.set(pill.key,replacement)
      image=replacement.image;media=replacement.media;replayed=true
     }
    }else if(!source&&this.pending.length){
     const pending=this.pending.shift()!
     image=pending.image;media=pending.media
     if(image)this.stage(image)
    }
   }
   if(stable&&replay){
    const match=replay.replacements.get(pill.key)
    if(match){image=match.image;media=match.media;replayed=true}
   }
   const imageChip=!!image&&isImageChip(media)
   const heading=imageChip?'#'+(++imageIndex):media?.name??name??''
   const label=media?.name??name??''
   if(pill.native){
    const endId=end??children.find(([,node])=>node.k==='icon'&&node.props.actions?.click)?.[0]
    return {pill,image,media,editable:false,native:true,pictureId:picture?.[0],sizeId:size?.[0],sizeText:size?.[1].props.text,endId,replayed}
   }
   const thumb=old&&!old.native&&old.image===image?old.thumb:PREFIX+(++this.serial)
   return {pill,image,media,thumb,editable:false,native:false,heading,label}
  })
  this.finishReplay(slots,stable,ops)
  let editable=this.annotate
  for(let i=slots.length-1;i>=0;i--){
   const slot=slots[i],old=byKey.get(slot.pill.key)
   editable=editable&&!!slot.image&&isImageChip(slot.media)&&(!slot.native||!!slot.endId)
   slot.editable=editable
   const node=this.added.get(slot.pill.id)
   if(slot.native){
    patchNative(ops,slot,old,node)
   }else if(node){
    if(slot.image)Object.assign(node,chip(slot))
   }else if((slot.image||old?.image)&&(old?.native||!old||old.thumb!==slot.thumb||old.editable!==editable)){
    this.replace(ops,slot,slots[i+1]?.pill.id??null)
   }else if(old&&!old.native&&slot.image&&(old.heading!==slot.heading||old.label!==slot.label)){
    ops.push(['set',slot.pill.id,{head:[{s:'strong',t:slot.heading}],...(slot.label?{title:slot.label}:{})}])
   }
  }
  this.slots=slots
  this.added.clear()
  const gone=previous.map(slot=>slot.image?.id)
  if(!slots.length&&previous.length){
   this.reset()
   this.releaseIds(gone)
   return
  }
  this.releaseIds(gone)
 }

 event(id:string,ev:string,act:string,value:any,local:boolean){
  const ours=id.startsWith(PREFIX)
  if(local)return ours||undefined
  if(ev==='action'||ev==='act'){
   const index=this.slots.findIndex(s=>s.native?act==='click'&&s.endId===id:act==='remove'&&(s.thumb+'.remove'===id||s.pill.id===id))
   if(index>=0){
    this.removed=this.slots[index].pill.key
    if(ours)return remove(this.slots[index])
   }
  }
  if(ev!=='change')return ours||undefined
  const index=this.slots.findIndex(s=>(s.native?s.pictureId:s.thumb)===id)
  if(index<0)return ours||undefined
  if(this.replay||this.removed!==undefined||this.pending.length||this.transfer)return true
  const slot=this.slots[index]
  if(!slot?.editable||!this.annotate||typeof value?.data!=='string'||!['image/png','image/jpeg'].includes(value.mime))return true
  const bytes=decode(value.data)
  const image=bytes&&imageBlob(bytes,value.mime)
  if(!image||image.width!==value.w||image.height!==value.h)return true
  const previous=slot.image
  slot.image=image
  if(slot.media?.kind==='image')slot.media={...slot.media,meta:dimensions(image).text}
  const suffix=this.slots.slice(index)
  const items=suffix.map(s=>{
   const full=s.image!
   return {image:full,wire:this.relay?.pack(full)??full,media:s.media}
  })
  this.replay={size:this.slots.length,originals:new Set(suffix.map(s=>s.pill.key)),items,replacements:new Map()}
  this.stage(image)
  this.releaseIds([previous?.id])
  if(slot.native){
   const ops:any[]=[['set',id,{blob:image.id,w:image.width,h:image.height,...annotateProps}]]
   if(slot.sizeId){
    const text=dimensions(image).text
    slot.sizeApplied=text
    ops.push(['set',slot.sizeId,{text}])
   }
   this.inject(ops)
  }else this.inject([['set',id,thumbnail(image,slot.label||slot.pill.props.name,true)],['set',id+'.dims',dimensions(image)]])
  return items.map(item=>paste(item.wire,this.tag)).join('')+suffix.reverse().map(remove).join('')
 }

 reset(ops?:any[]){
  if(ops)for(const [i,slot] of this.slots.entries()){
   if(slot.native)patchNative(ops,{...slot,media:undefined,editable:false},slot)
   else if(slot.image)this.replace(ops,{...slot,image:undefined},this.slots[i+1]?.pill.id??null)
  }
  const ids=[...this.slots.map(slot=>slot.image?.id),...this.pending.map(pending=>pending.image?.id),...(this.replay?.items.map(item=>item.image.id)??[])]
  this.slots=[]
  this.added.clear()
  this.pending=[]
  this.replay=undefined
  this.transfer=undefined
  this.removed=undefined
  this.releaseIds(ids)
 }
}
