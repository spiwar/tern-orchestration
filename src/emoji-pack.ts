import {closeSync,constants,fstatSync,openSync,readFileSync,readSync,readdirSync,realpathSync,statSync} from 'node:fs'
import {dirname,extname,isAbsolute,join,relative,sep,win32} from 'node:path'

type Emoji={name:string;path:string}
export type EmojiPack=ReadonlyMap<string,Emoji>

const shortcode=/^[a-z0-9][a-z0-9_-]{1,31}$/
const image=/\.(?:webp|png|svg|jpe?g|gif|avif|heif|heic)$/i
const maxImageBytes=512*1024
const maxTagBytes=1024*1024
const images=new WeakMap<Emoji,{root:string;template?:string;src?:string|null}>()

function packFile(root:string,file:string){
 if(win32.isAbsolute(file)||file.split(/[\\/]/).includes('..')||file.includes(':'))return
 try{
  const path=realpathSync.native(join(root,file))
  if(sep==='/'&&path.includes('\\'))return
  const local=relative(root,path)
  if(local&&local!=='..'&&!local.startsWith('..'+sep)&&!isAbsolute(local)&&statSync(path).isFile())return path
 }catch{}
}

function readManifest(root:string):Record<string,{file?:unknown;aliases?:unknown}>{
 const path=packFile(root,'emojis.json')
 if(path)try{
  const data=JSON.parse(readFileSync(path,'utf8'))
  if(data&&typeof data==='object'&&!Array.isArray(data))return data
 }catch{}
 return {}
}

function imageTemplate(){
 const launcher=process.env.TERN_EMOJI_LAUNCHER
 if(!launcher||!isAbsolute(launcher))return
 try{
  const root=realpathSync.native(dirname(launcher))
  const path=packFile(root,'emoji-image.json')
  const bytes=path&&readBounded(root,path,4096)
  if(!bytes)return
  const template:unknown=JSON.parse(bytes.toString('utf8'))
  if(typeof template!=='string')return
  const match=/^!\[\{token\}\]\(data:image\/svg\+xml,((?:%[\da-fA-F]{2}|[\w.~-])+)\{src\}((?:%[\da-fA-F]{2}|[\w.~-])+)\)$/.exec(template)
  if(!match)return
  const xml=decodeURIComponent(match[1]+'{src}'+match[2])
  if(/^<svg\b[^<>]*><image\b[^<>]*\shref="\{src\}"[^<>]*\/><\/svg>$/.test(xml)&&!/\son\w+\s*=|[\r\n]/i.test(xml))return template
 }catch{}
}

export function loadEmojiPack(dir=process.env.TERN_EMOJI_PACK):EmojiPack|undefined{
 if(!dir||!isAbsolute(dir))return
 let root:string,files:string[]
 try{
  root=realpathSync.native(dir)
  files=readdirSync(root).sort()
 }catch{return}
 const pack=new Map<string,Emoji>()
 const template=imageTemplate()
 const claimed=new Set<string>()
 const aliases=new Map<string,Emoji>()
 for(const [name,item] of Object.entries(readManifest(root))){
  if(!shortcode.test(name)||typeof item?.file!=='string'||!image.test(item.file))continue
  const path=packFile(root,item.file)
  if(!path||!image.test(path))continue
  const emoji={name,path}
  images.set(emoji,{root,template})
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
  if(!path||!image.test(path)||claimed.has(path))continue
  const emoji={name,path}
  images.set(emoji,{root,template})
  pack.set(name,emoji)
 }
 for(const [alias,emoji] of aliases)if(!pack.has(alias))pack.set(alias,emoji)
 return pack.size?pack:undefined
}

function imageFormat(bytes:Buffer){
 const header=bytes.toString('latin1',0,12)
 if(header.startsWith('\x89PNG\r\n\x1a\n'))return 'png'
 if(header.startsWith('\xff\xd8\xff'))return 'jpeg'
 if(header.startsWith('GIF87a')||header.startsWith('GIF89a'))return 'gif'
 if(header.startsWith('RIFF')&&header.slice(8)==='WEBP')return 'webp'
 if(header.slice(4,8)==='ftyp'){
  const size=bytes.readUInt32BE(0)
  if(size<16||size>bytes.length||size%4!==0)return
  let format
  for(let offset=8;offset<size;offset+=4){
   if(offset===12)continue
   const brand=bytes.toString('latin1',offset,offset+4)
   if(brand==='avif'||brand==='avis')return 'avif'
   if(/^(heic|heix|hevc|hevx)$/.test(brand))format='heic'
   if(brand==='mif1'||brand==='msf1')format??='heif'
  }
  return format
 }
 let text=bytes.toString('utf8').trimStart()
 const preamble=/^(?:<\?xml\s[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE\s(?:[^>"'\[]|"[^"]*"|'[^']*'|\[[^\]]*\])*>)/i
 for(let match;match=preamble.exec(text);)text=text.slice(match[0].length).trimStart()
 if(/^<svg[\s/>]/i.test(text))return 'svg+xml'
}

function readBounded(root:string,path:string,limit:number){
 try{
  if(packFile(root,relative(root,path))!==path)return null
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
   const file=fstatSync(fd,{bigint:true})
   if(!file.isFile()||file.size<=0n||file.size>BigInt(limit))return null
   const current=statSync(path,{bigint:true})
   if(current.dev!==file.dev||current.ino!==file.ino||realpathSync.native(path)!==path)return null
   const bytes=Buffer.allocUnsafe(Number(file.size))
   let offset=0
   while(offset<bytes.length){
    const count=readSync(fd,bytes,offset,bytes.length-offset,null)
    if(!count)return null
    offset+=count
   }
   if(fstatSync(fd).size!==bytes.length)return null
   return bytes
  }finally{closeSync(fd)}
 }catch{return null}
}

function imageTag(emoji:Emoji,token:string){
 const entry=images.get(emoji)
 if(!entry)return
 if(entry.src===undefined){
  const bytes=readBounded(entry.root,emoji.path,maxImageBytes)
  const mime=bytes&&imageFormat(bytes)
  entry.src=bytes&&mime?`data:image/${mime};base64,${bytes.toString('base64')}`:null
 }
 const src=entry.src
 if(!src)return
 if(entry.template)return entry.template.replace('{token}',token).replace('{src}',src)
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
 /(?<![\p{L}\p{N}\p{M}_:\\]):([a-z0-9][a-z0-9_-]{1,31}):(?![\p{L}\p{N}\p{M}_]|:\S)/u,
].map(part=>part.source).join('|')

export function expandEmojiMarkdown(text:string,pack?:EmojiPack){
 if(!pack?.size||!text.includes(':'))return text
 const parts=new RegExp(markdownParts,'gmu')
 let output='',cursor=0,remaining=maxTagBytes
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
   const tag=imageTag(emoji,token)
   if(!tag)continue
   if(tag.length>remaining)break
   remaining-=tag.length
   output+=text.slice(cursor,match.index)+tag
   cursor=parts.lastIndex
  }
 }
 return cursor?output+text.slice(cursor):text
}
