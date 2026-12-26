import {statSync} from 'node:fs'
import {isAbsolute,resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import type {ViewNode} from './fleet-chrome'

export type InlinePageOptions={stream?:boolean}

const pendingCaption='Preview pending…'
const constrainedAttributes=['sandbox','csp','credentialless','srcdoc']
const namedEntities:Record<string,string>={amp:'&',apos:"'",gt:'>',lt:'<',nbsp:'\u00a0',quot:'"'}

function decodeEntities(value:string){
 return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,(match,body:string)=>{
  if(body[0]==='#'){
   const hex=body[1]==='x'||body[1]==='X'
   const code=hex?parseInt(body.slice(2),16):parseInt(body.slice(1),10)
   if(!Number.isFinite(code)||code<=0||code>0x10ffff||code>=0xd800&&code<=0xdfff)return match
   return String.fromCodePoint(code)
  }
  return namedEntities[body.toLowerCase()]??match
 })
}

function isSpace(ch:string){
 return ch===' '||ch==='\t'||ch==='\n'||ch==='\r'||ch==='\f'
}

function parseAttributes(inner:string){
 const attrs=new Map<string,string>()
 let selfClosing=false,i=0
 while(i<inner.length){
  while(i<inner.length&&isSpace(inner[i]))i++
  if(i>=inner.length)break
  if(inner[i]==='/'){
   let j=i+1
   while(j<inner.length&&isSpace(inner[j]))j++
   if(j>=inner.length){selfClosing=true;break}
   return
  }
  const nameStart=i
  while(i<inner.length&&!isSpace(inner[i])&&inner[i]!=='='&&inner[i]!=='>'&&inner[i]!=='/')i++
  if(i===nameStart)return
  const name=inner.slice(nameStart,i).toLowerCase()
  while(i<inner.length&&isSpace(inner[i]))i++
  let value=''
  if(inner[i]==='='){
   i++
   while(i<inner.length&&isSpace(inner[i]))i++
   if(i>=inner.length)return
   const quote=inner[i]
   if(quote==='"'||quote==="'"){
    i++
    const valueStart=i
    while(i<inner.length&&inner[i]!==quote)i++
    if(i>=inner.length)return
    value=inner.slice(valueStart,i)
    i++
   }else{
    const valueStart=i
    while(i<inner.length&&!isSpace(inner[i])&&inner[i]!=='>'&&inner[i]!=='<'&&inner[i]!=='"'&&inner[i]!=="'"&&inner[i]!=='`')i++
    if(i===valueStart)return
    value=inner.slice(valueStart,i)
   }
  }
  if(!attrs.has(name))attrs.set(name,decodeEntities(value))
 }
 return {attrs,selfClosing}
}

type ParsedIframe={attrs:Map<string,string>;consumeEnd:number;fallback?:string}

function parseIframeElement(text:string,tagStart:number):ParsedIframe|undefined{
 let i=tagStart+7,quote=''
 for(;i<text.length;i++){
  const ch=text[i]
  if(quote){if(ch===quote)quote='';continue}
  if(ch==='"'||ch==="'"){quote=ch;continue}
  if(ch==='<')return
  if(ch==='>')break
 }
 if(i>=text.length)return
 const openEnd=i+1
 const parsed=parseAttributes(text.slice(tagStart+7,i))
 if(!parsed)return
 const lineEndRaw=text.indexOf('\n',openEnd)
 const lineEnd=lineEndRaw===-1?text.length:lineEndRaw
 const contentEnd=lineEnd>0&&text[lineEnd-1]==='\r'?lineEnd-1:lineEnd
 const rest=text.slice(openEnd,contentEnd)
 if(parsed.selfClosing){
  if(!/^[ \t]*$/.test(rest))return
  return {attrs:parsed.attrs,consumeEnd:contentEnd}
 }
 if(/^[ \t]*$/.test(rest)){
  if(lineEndRaw!==-1){
   const nextStart=lineEndRaw+1
   const nextRaw=text.indexOf('\n',nextStart)
   const nextEnd=nextRaw===-1?text.length:nextRaw
   const nextContentEnd=nextEnd>0&&text[nextEnd-1]==='\r'?nextEnd-1:nextEnd
   const nextLine=text.slice(nextStart,nextContentEnd)
   if(/^[ \t]*<\/iframe[ \t]*>[ \t]*$/i.test(nextLine))
    return {attrs:parsed.attrs,consumeEnd:nextContentEnd}
   if(/^[ \t]*<\/ifr/i.test(nextLine)&&!nextLine.includes('>'))return
  }
  return {attrs:parsed.attrs,consumeEnd:contentEnd}
 }
 const inlineClose=/^[ \t]*([^<>]*)<\/iframe[ \t]*>[ \t]*$/i.exec(rest)
 if(!inlineClose)return
 const fallback=decodeEntities(inlineClose[1]).replace(/\s+/g,' ').trim()||undefined
 return {attrs:parsed.attrs,consumeEnd:contentEnd,fallback}
}

function openingTagIncomplete(text:string,tagStart:number){
 let quote=''
 for(let i=tagStart+7;i<text.length;i++){
  const ch=text[i]
  if(quote){if(ch===quote)quote='';continue}
  if(ch==='"'||ch==="'"){quote=ch;continue}
  if(ch==='<')return false
  if(ch==='>')return false
 }
 return true
}

function closingTagIncomplete(text:string,tagStart:number){
 let quote=''
 let i=tagStart+7
 for(;i<text.length;i++){
  const ch=text[i]
  if(quote){if(ch===quote)quote='';continue}
  if(ch==='"'||ch==="'"){quote=ch;continue}
  if(ch==='>')break
 }
 if(i>=text.length)return false
 const openEnd=i+1
 const lineEndRaw=text.indexOf('\n',openEnd)
 const lineEnd=lineEndRaw===-1?text.length:lineEndRaw
 const contentEnd=lineEnd>0&&text[lineEnd-1]==='\r'?lineEnd-1:lineEnd
 const rest=text.slice(openEnd,contentEnd).trim()
 if(rest){
  const lower=rest.toLowerCase()
  return lower.startsWith('</ifr')&&('</iframe>'.startsWith(lower)||lower.startsWith('</iframe')&&!lower.includes('>'))
 }
 if(lineEndRaw===-1)return false
 const nextStart=lineEndRaw+1
 const nextRaw=text.indexOf('\n',nextStart)
 const nextEnd=nextRaw===-1?text.length:nextRaw
 const nextContentEnd=nextEnd>0&&text[nextEnd-1]==='\r'?nextEnd-1:nextEnd
 const next=text.slice(nextStart,nextContentEnd).trim()
 if(!next)return false
 const lower=next.toLowerCase()
 return lower.startsWith('</ifr')&&!lower.includes('>')
}

function dimension(raw:string|undefined){
 if(raw==null)return
 const match=/^\s*(\d+(?:\.\d+)?)\s*(px|%|vw|vh|ch|em)?\s*$/i.exec(raw)
 if(!match)return
 const value=Number(match[1])
 if(!Number.isFinite(value)||value<=0)return
 const unit=(match[2]??'px').toLowerCase()
 if(unit==='px')return value
 return `${value}${unit}`
}

function pageTitle(attrs:Map<string,string>){
 const raw=attrs.get('title')
 if(raw==null)return
 const title=raw.replace(/\s+/g,' ').trim()
 return title||undefined
}

function pageLink(label:string,url:string){
 const text=label.replace(/[\r\n\t]+/g,' ').replace(/[\\[\]<>`]/g,ch=>'\\'+ch).replace(/[\x00-\x1f\x7f]/g,'')
 const destination=url.replace(/</g,'%3C').replace(/>/g,'%3E').replace(/[\x00-\x1f\x7f]/g,'')
 return `[${text||'Open preview'}](<${destination}>)`
}

function createPageResolver(cwd:string|undefined){
 let base:string|undefined
 try{base=cwd&&cwd.trim()?resolve(cwd):undefined}catch{base=undefined}
 const local=(srcPath:string,suffix:string)=>{
  if(!srcPath)return
  if(!isAbsolute(srcPath)&&!base)return
  try{
   const file=isAbsolute(srcPath)?resolve(srcPath):resolve(base!,srcPath)
   if(!statSync(file).isFile())return
   return pathToFileURL(file).href+suffix
  }catch{return}
 }
 return (raw:string)=>{
  const src=raw.trim()
  if(!src||/[\x00-\x1f\x7f]/.test(src)||/^[\\/]{2}/.test(src))return
  if(/^https?:\/\//i.test(src)){
   if(/^https?:\/\/[^/?#]*@/i.test(src))return
   try{
    const url=new URL(src)
    if(url.protocol!=='http:'&&url.protocol!=='https:')return
    if(url.username||url.password)return
    return url.href
   }catch{return}
  }
  if(/^file:/i.test(src)){
   const authority=/^file:\/\/([^/?#]*)/i.exec(src)
   if(authority&&authority[1])return
   try{
    const url=new URL(src)
    if(url.protocol!=='file:')return
    if(url.username||url.password||url.hostname)return
    const path=fileURLToPath(url)
    if(!path||/[\x00-\x1f\x7f]/.test(path)||/^[\\/]{2}/.test(path))return
    return local(path,url.search+url.hash)
   }catch{return}
  }
  if(!isAbsolute(src)&&/^[a-z][\w+.-]*:/i.test(src))return
  const split=src.search(/[?#]/)
  const path=split===-1?src:src.slice(0,split)
  const suffix=split===-1?'':src.slice(split)
  return local(path,suffix)
 }
}

export function inlinePages(id:string,text:string,cwd:string,web:boolean,options?:InlinePageOptions):ViewNode|undefined{
 if(typeof text!=='string'||!text)return
 const children:ViewNode[]=[]
 const markdown=(part:string)=>{
  if(part.trim())children.push({id:id+'.md.'+children.length,k:'md',p:{text:part}})
 }
 const stream=options?.stream===true
 const embedsEnabled=process.env.TERN_ORCH_EMBEDS!=='0'
 const resolvePage=createPageResolver(cwd)
 let start=0,count=0,found=false,pos=0
 let fence:{char:string,len:number}|undefined
 while(pos<text.length){
  const nl=text.indexOf('\n',pos)
  const lineEnd=nl===-1?text.length:nl
  const rawLine=text.slice(pos,lineEnd)
  const line=rawLine.endsWith('\r')?rawLine.slice(0,-1):rawLine
  const next=nl===-1?text.length:nl+1
  if(fence){
   const close=/^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
   if(close&&close[1][0]===fence.char&&close[1].length>=fence.len)fence=undefined
   pos=next
   continue
  }
  const open=/^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
  if(open){
   const marker=open[1],rest=open[2]
   if(marker[0]==='~'||!rest.includes('`')){
    fence={char:marker[0],len:marker.length}
    pos=next
    continue
   }
  }
  if(/^(?: {4}|[ \t]*\t)/.test(line)||!line.trim()){
   pos=next
   continue
  }
  const lead=/^( {0,3})<iframe(?=[\s/>]|$)/i.exec(line)
  if(!lead){
   pos=next
   continue
  }
  const tagStart=pos+lead[1].length
  const parsed=parseIframeElement(text,tagStart)
  if(!parsed){
   if(stream&&(openingTagIncomplete(text,tagStart)||closingTagIncomplete(text,tagStart))){
    markdown(text.slice(start,pos))
    markdown(pendingCaption)
    start=text.length
    found=true
    break
   }
   pos=next
   continue
  }
  const {attrs}=parsed
  const url=resolvePage(attrs.get('src')??'')
  if(!url){
   pos=next
   continue
  }
  const title=pageTitle(attrs)
  const constrained=constrainedAttributes.some(name=>attrs.has(name))
  const live=web&&!stream&&embedsEnabled&&!constrained
  markdown(text.slice(start,pos))
  found=true
  count++
  if(live){
  const p:Record<string,any>={url}
  if(title!==undefined)p.title=title
  const w=dimension(attrs.get('width')),h=dimension(attrs.get('height'))
  if(w!==undefined)p.w=w
  if(h!==undefined)p.h=h
  children.push({id:id+'.web.'+count,k:'web',p})
 }else{
  markdown(pageLink(title??parsed.fallback??'Open preview',url))
 }
  start=parsed.consumeEnd
  pos=parsed.consumeEnd
 }
 if(!found)return
 markdown(text.slice(start))
 return {id,k:'col',c:children}
}
