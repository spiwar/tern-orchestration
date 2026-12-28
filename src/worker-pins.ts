import {col,txt,type ViewNode} from './fleet-chrome'
import type {WorkerPin} from './types'

export interface WorkerPinRange{node:string;from:number;to:number;of:'drawn'|'source'}
export interface ResolvedWorkerPin{id:string;badge:string;note:string;title:string;tone:string;look:string;surface:string;ranges:WorkerPinRange[]}
export interface ResolvedWorkerPins{resolved:ResolvedWorkerPin[];unmatched:WorkerPin[]}

function byteOffset(text:string,index:number){
 return Buffer.byteLength(text.slice(0,index),'utf8')
}

function locate(text:string,quote:string):[number,number]|undefined{
 if(!quote)return
 const exact=text.indexOf(quote)
 if(exact>=0)return [exact,exact+quote.length]
 if(!text.includes('\r\n')&&!quote.includes('\r\n'))return
 const normalizedText=text.replaceAll('\r\n','\n'),normalizedQuote=quote.replaceAll('\r\n','\n')
 const at=normalizedText.indexOf(normalizedQuote)
 if(at<0)return
 const map=(target:number)=>{
  let source=0,index=0
  while(index<target&&source<text.length){
   if(text[source]==='\r'&&text[source+1]==='\n'){source+=2;index+=1}
   else{source+=1;index+=1}
  }
  return source
 }
 return [map(at),map(at+normalizedQuote.length)]
}

function textNodes(nodes:readonly ViewNode[],out:ViewNode[]){
 for(let i=nodes.length-1;i>=0;i--){
  const node=nodes[i]
  if(!node)continue
  const role=typeof node.p?.role==='string'?node.p.role:''
  if(role==='omp.status-block'||role==='orch.pins'||role==='orch.worker-pin')continue
  if(node.c)textNodes(node.c,out)
  if((node.k==='md'||node.k==='text'||node.k==='code')&&typeof node.p?.text==='string'&&node.p.text)out.push(node)
 }
}

export function resolveWorkerPins(blocks:readonly ViewNode[],pins:readonly WorkerPin[],surface:string):ResolvedWorkerPins{
 const resolved:ResolvedWorkerPin[]=[],unmatched:WorkerPin[]=[]
 if(!pins.length)return{resolved,unmatched}
 const nodes:ViewNode[]=[]
 textNodes(blocks,nodes)
 for(const pin of pins){
  if(pin.target!=='self')continue
  let hit:WorkerPinRange|undefined
  for(const node of nodes){
   const text=node.p!.text as string
   const span=locate(text,pin.quote)
   if(!span)continue
   hit={node:node.id,from:byteOffset(text,span[0]),to:byteOffset(text,span[1]),of:node.k==='md'?'source':'drawn'}
   break
  }
  if(!hit){unmatched.push(pin);continue}
  resolved.push({id:pin.id,badge:pin.badge,note:pin.note,title:pin.note,tone:pin.tone,look:pin.look,surface,ranges:[hit]})
 }
 return{resolved,unmatched}
}

export function unmatchedWorkerPinNodes(workerId:string,pins:readonly WorkerPin[]):ViewNode[]{
 if(!pins.length)return[]
 const root=`orch.pins.${workerId}`
 return [col(root,'orch.pins',pins.map(pin=>{
  const id=`${root}.${pin.id}`
  return{id,k:'card',p:{role:'orch.worker-pin',head:pin.badge,tone:pin.tone,quote:pin.quote,note:pin.note},c:[
   txt(id+'.quote','orch.note','“'+pin.quote+'”'),
   txt(id+'.note','orch.note',pin.note),
  ]}
 }))]
}
