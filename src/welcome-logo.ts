import {createHash} from 'node:crypto'
import {existsSync,readFileSync} from 'node:fs'
import {dirname,join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {modelProviderIcon} from './model-icons'
import {providerProfiles} from './provider-profiles'

const ST='\x1b\\'
const ICONS_DIR=resolve(dirname(fileURLToPath(import.meta.url)),'..','plugin','icons')

type LogoAsset={id:string;frame:string}
const assetCache=new Map<string,LogoAsset|null>()

function plainText(value:any):string{
 if(typeof value==='string')return value.trim()
 if(Array.isArray(value))return value.map(span=>typeof span==='string'?span:typeof span?.t==='string'?span.t:typeof span?.text==='string'?span.text:'').join('').trim()
 return ''
}

function findWordmark(node:any):string{
 if(!node||typeof node!=='object')return ''
 if(node.p?.role==='omp.welcome.wordmark')return plainText(node.p?.text??node.p?.spans)
 if(Array.isArray(node.c)){
  for(const child of node.c){
   const found=findWordmark(child)
   if(found)return found
  }
 }
 return ''
}

function iconKeyForLabel(label:string):string|undefined{
 const key=label.trim().toLowerCase()
 if(!key)return undefined
 const profile=providerProfiles.find(item=>
  item.id===key||item.name.toLowerCase()===key||item.aliases.some(alias=>alias===key),
 )
 if(profile)return profile.icon
 const family=modelProviderIcon(label)
 if(family)return family
 const slug=key.replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')
 return slug?`provider:${slug}`:undefined
}

function iconFileForKey(iconKey:string):string|undefined{
 if(iconKey==='app-omp')return join(ICONS_DIR,'omp.svg')
 if(!iconKey.startsWith('provider:'))return undefined
 const slug=iconKey.slice('provider:'.length)
 if(!slug||!/^[a-z0-9-]+$/i.test(slug))return undefined
 return join(ICONS_DIR,`${slug}.svg`)
}

export function loadWelcomeLogo(label?:string,sourceAgent?:string):LogoAsset|undefined{
 for(const candidate of [label,sourceAgent]){
  if(!candidate?.trim())continue
  const iconKey=iconKeyForLabel(candidate)
  if(!iconKey)continue
  const file=iconFileForKey(iconKey)
  if(!file)continue
  let cached=assetCache.get(file)
  if(cached===undefined){
   if(!existsSync(file)){
    assetCache.set(file,null)
    continue
   }
   const svg=readFileSync(file,'utf8').replace(/\bfill=(['"])#000(?:000)?\1/gi,'fill="currentColor"')
   const raw=Buffer.from(svg,'utf8')
   const id=createHash('sha256').update(raw).digest('hex')
   cached={id,frame:`\x1b_tsp;b;mime=image/svg+xml;${raw.toString('base64')}${ST}`}
   assetCache.set(file,cached)
  }
  if(cached)return cached
 }
 return undefined
}

export function decorateWelcomeLockups(ops:any[],sourceAgent:string|undefined,sentBlobs:Set<string>,maxFrameBytes=65_536):string[]{
 const blobs:string[]=[]
 function visit(node:any){
  if(!node||typeof node!=='object')return
  if(node.p?.role==='omp.welcome.lockup'){
   if(!Array.isArray(node.c))node.c=[]
   const hasLogo=node.c.some((child:any)=>child?.p?.role==='omp.welcome.logo')
   if(!hasLogo){
    const wordmark=findWordmark(node)
    const asset=loadWelcomeLogo(wordmark,sourceAgent)
    if(asset&&Buffer.byteLength(asset.frame)<=maxFrameBytes){
     if(!sentBlobs.has(asset.id)){
      sentBlobs.add(asset.id)
      blobs.push(asset.frame)
     }
     node.c.unshift({
      id:`${node.id}.logo`,
      k:'image',
      p:{key:'logo',role:'omp.welcome.logo',blob:asset.id,alt:wordmark||sourceAgent||'Agent',w:52,h:52},
     })
    }
   }
  }
  if(Array.isArray(node.c))node.c.forEach(visit)
 }
 if(!Array.isArray(ops))return blobs
 for(const op of ops){
  if(Array.isArray(op)&&op[0]==='add')visit(op[4])
 }
 return blobs
}
