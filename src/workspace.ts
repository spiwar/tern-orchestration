import {statSync} from 'node:fs'
import {isAbsolute,parse} from 'node:path'

export function workspaceDirectory(path:string|undefined):string|undefined{
 if(typeof path!=='string'||!isAbsolute(path)||process.platform==='win32'&&parse(path).root.length===1)return
 try{
  // A pane can report an already escaped path. A literal directory named e.g. "a%20b" still wins.
  const literal=statSync(path,{throwIfNoEntry:false})
  if(literal)return literal.isDirectory()?path:undefined
  if(!/%[\da-f]{2}/i.test(path)||/%(?:00|2f|5c|3a)/i.test(path))return
  const decoded=decodeURIComponent(path.replace(/%(?![\da-f]{2})/gi,'%25'))
  if(decoded.split(/[/\\]/).some(part=>part==='.'||part==='..'))return
  if(statSync(decoded,{throwIfNoEntry:false})?.isDirectory())return decoded
 }catch(error){
  if(!(error instanceof URIError)&&!(error instanceof Error&&'code' in error))throw error
 }
}
