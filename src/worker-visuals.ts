import type {ViewNode} from './fleet-chrome'
import {expandEmojiMarkdown,type EmojiPack} from './emoji-pack'
import {inlinePages} from './inline-pages'

function decorated(node:ViewNode,cwd:string|undefined,web:boolean,pack:EmojiPack|undefined):ViewNode[]{
 const raw=node.p?.text
 if(typeof raw!=='string')return [node]
 const stream=node.p?.stream===true
 const text=pack?expandEmojiMarkdown(raw,pack):raw
 const own=typeof node.p?.cwd==='string'&&node.p.cwd?node.p.cwd:undefined
 const fallback=typeof cwd==='string'&&cwd?cwd:undefined
 const root=own??fallback
 if(/<iframe/i.test(text)){
  const page=inlinePages(node.id,text,root??'',web,{stream})
  if(page?.c?.length){
   return page.c.map(child=>{
    if(child.k!=='md')return child
    const p:Record<string,any>={...node.p,...child.p,...(root?{cwd:root}:{})}
    if(stream)p.stream=true
    return {...child,p}
   })
  }
 }
 const p=node.p!
 if(p.text!==text||root&&p.cwd!==root){
  p.text=text
  if(root&&p.cwd!==root)p.cwd=root
 }
 return [node]
}

function decorateChildren(nodes:ViewNode[],cwd:string|undefined,web:boolean,pack:EmojiPack|undefined){
 for(let i=0;i<nodes.length;i++){
  const node=nodes[i]
  if(!node)continue
  if(node.p?.role==='omp.assistant'&&(!node.p?.chatPart||node.p.chatPart==='reply')){
   if(!node.c)continue
   let children:ViewNode[]|undefined
   for(let i=0;i<node.c.length;i++){
    const child=node.c[i]
    if(child.k==='md'&&typeof child.p?.text==='string'){
     const next=decorated(child,cwd,web,pack)
     if(next.length!==1||next[0]!==child){
      children??=node.c.slice(0,i)
      children.push(...next)
     }else children?.push(child)
    }else children?.push(child)
   }
   if(children)node.c=children
   continue
  }
  if(node.c)decorateChildren(node.c,cwd,web,pack)
 }
}

export function decorateWorkerReplies(blocks:ViewNode[],cwd:string|undefined,web:boolean,pack:EmojiPack|undefined):void{
 decorateChildren(blocks,cwd,web,pack)
}
