import {readFileSync,readdirSync,realpathSync,statSync} from 'node:fs'
import {extname,isAbsolute,join,relative,sep,win32} from 'node:path'

type Emoji={name:string;path:string;meaning?:string}
export type EmojiPack=ReadonlyMap<string,Emoji>

const shortcode=/^[a-z0-9][a-z0-9_-]{1,31}$/
const image=/\.(?:webp|png|svg|jpe?g|gif)$/i

function packFile(root:string,file:string){
 if(win32.isAbsolute(file)||file.split(/[\\/]/).includes('..')||file.includes(':'))return
 try{
  const path=realpathSync.native(join(root,file))
  if(sep==='/'&&path.includes('\\'))return
  const local=relative(root,path)
  if(local&&local!=='..'&&!local.startsWith('..'+sep)&&!isAbsolute(local)&&statSync(path).isFile())return path
 }catch{}
}

function readManifest(root:string):Record<string,{file?:unknown;meaning?:unknown;aliases?:unknown}>{
 const path=packFile(root,'emojis.json')
 if(path)try{
  const data=JSON.parse(readFileSync(path,'utf8'))
  if(data&&typeof data==='object'&&!Array.isArray(data))return data
 }catch{}
 return {}
}

export function loadEmojiPack(dir=process.env.TERN_EMOJI_PACK):EmojiPack|undefined{
 if(!dir||!isAbsolute(dir))return
 let root:string,files:string[]
 try{
  root=realpathSync.native(dir)
  files=readdirSync(root).sort()
 }catch{return}
 const pack=new Map<string,Emoji>()
 const claimed=new Set<string>()
 const aliases=new Map<string,Emoji>()
 for(const [name,item] of Object.entries(readManifest(root))){
  if(!shortcode.test(name)||typeof item?.file!=='string'||!image.test(item.file))continue
  const path=packFile(root,item.file)
  if(!path||!image.test(path))continue
  const meaning=typeof item.meaning==='string'?item.meaning:undefined
  const emoji={name,path,meaning}
  pack.set(name,emoji)
  claimed.add(path)
  if(Array.isArray(item.aliases))for(const alias of item.aliases){
   if(typeof alias==='string'&&shortcode.test(alias)&&!aliases.has(alias))aliases.set(alias,emoji)
  }
 }
 for(const file of files){
  if(!image.test(file))continue
  const name=file.slice(0,-extname(file).length).toLowerCase()
  if(!shortcode.test(name)||pack.has(name))continue
  const path=packFile(root,file)
  if(path&&image.test(path)&&!claimed.has(path))pack.set(name,{name,path})
 }
 for(const [alias,emoji] of aliases)if(!pack.has(alias))pack.set(alias,emoji)
 return pack.size?pack:undefined
}

export function emojiGuidance(pack?:EmojiPack){
 if(!pack?.size)return ''
 const entries:string[]=[]
 for(const [name,emoji] of pack){
  if(name!==emoji.name)continue
  const line=emoji.meaning?.replace(/\s+/g,' ').replace(/\p{Cc}/gu,'').trim()??''
  const characters=Array.from(line)
  const hint=characters.length>80?characters.slice(0,79).join('')+'…':line
  entries.push(':'+name+':'+(hint?' ('+hint+')':''))
  if(entries.length===32)break
 }
 return 'Custom chat emojis (use sparingly in prose when the vibe fits): '+entries.join(', ')
}

function imageTag(path:string,token:string){
 const src=path.replaceAll('\\','/').replaceAll('%','%25').replaceAll('#','%23').replaceAll('?','%3F')
  .replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll("'",'&#39;').replaceAll('<','&lt;').replaceAll('>','&gt;')
 return `<img src="${src}" width="20" height="20" alt="${token}">`
}

function linkEnd(text:string,start:number){
 let depth=1,quote='',first=start
 while(first<text.length&&/[ \t\r\n]/.test(text[first]))first++
 for(let i=start;i<text.length;i++){
  if(text[i]==='\\'){i++;continue}
  if(quote){
   if(text[i]===quote)quote=''
   continue
  }
  if(depth===1&&/['"]/.test(text[i])&&/\s/.test(text[i-1]))quote=text[i]
  else if(text[i]==='<'&&i===first)quote='>'
  else if(text[i]==='(')depth++
  else if(text[i]===')'&&!--depth)return i+1
 }
 return text.length
}

const markdownParts=[
 /^([ \t]*(?:>[ \t]*)*)((?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*)([ \t]*)(`{3,}|~{3,})[^\r\n]*/,
 /(`+)/,
 /\]\(/,
 /<!--[\s\S]*?-->|<\/?[a-zA-Z!?](?:[^<>"']|"[^"]*"|'[^']*')*>/,
 /\b[a-zA-Z][\w+.-]{0,31}:\/\/[^\s<>`]+/,
 /(?<![\p{L}\p{N}\p{M}_:\\]):([a-z0-9][a-z0-9_-]{1,31}):(?![\p{L}\p{N}\p{M}_:])/u,
].map(part=>part.source).join('|')

export function expandEmojiMarkdown(text:string,pack?:EmojiPack){
 if(!pack?.size||!text.includes(':'))return text
 const parts=new RegExp(markdownParts,'gmu')
 let output='',cursor=0
 for(let match;match=parts.exec(text);){
  const [token,quotes,list,indent,fence,ticks,name]=match
  if(fence||ticks){
   let close:RegExp
   if(fence){
    const quoteCount=(quotes.match(/>/g)??[]).length
    const listWidth=list.length
    const quotePrefix=quoteCount?`(?: {0,3}> ?){${quoteCount}}`:''
    const maxSpaces=listWidth?listWidth+3:3
    close=new RegExp(`^${quotePrefix} {0,${maxSpaces}}(\`{3,}|~{3,})[ \\t]*$`,'gm')
   }else{
    close=/`+|\r?\n[ \t]*\r?\n/g
   }
   close.lastIndex=parts.lastIndex
   for(let end;end=close.exec(text);){
    if(fence?end[1].startsWith(fence):end[0]===ticks||end[0].endsWith('\n'))break
   }
   if(!close.lastIndex)break
   parts.lastIndex=close.lastIndex
  }else if(token==='](')parts.lastIndex=linkEnd(text,parts.lastIndex)
  else if(name){
   const emoji=pack.get(name)
   if(!emoji)continue
   output+=text.slice(cursor,match.index)+imageTag(emoji.path,token)
   cursor=parts.lastIndex
  }
 }
 return cursor?output+text.slice(cursor):text
}
