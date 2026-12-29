import {execFile} from 'node:child_process'
import {readFileSync,realpathSync,statSync} from 'node:fs'
import {homedir} from 'node:os'
import {isAbsolute,join,resolve} from 'node:path'
import {promisify} from 'node:util'

const names={downloads:'Downloads',desktop:'Desktop',documents:'Documents'}
const registryNames={downloads:'{374DE290-123F-4565-9164-39C4925E467B}',desktop:'Desktop',documents:'Personal'}
export type Folder=keyof typeof names
export type DeliveryFolderResolver=(folder:Folder)=>string|Promise<string>

export function deliveryFolder(value:unknown):Folder|undefined{
 if(value===undefined||value==='')return undefined
 if(value==='downloads'||value==='desktop'||value==='documents')return value
 throw new Error('invalid delivery folder')
}

async function windowsFolder(name:string){
 const shell=join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
 const script=String.raw`
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$key = 'HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders'
[Console]::Write([string][Microsoft.Win32.Registry]::GetValue($key,$env:TERN_FOLDER_NAME,$null))`
 const {stdout}=await promisify(execFile)(shell,['-NoLogo','-NoProfile','-NonInteractive','-Command',script],{
  encoding:'utf8',timeout:5000,windowsHide:true,env:{...process.env,TERN_FOLDER_NAME:name},
 })
 return stdout
}

function xdgFolder(folder:Folder,home:string,config:string){
 let text:string
 try{text=readFileSync(join(config,'user-dirs.dirs'),'utf8')}
 catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error}
 const key=`XDG_${folder==='downloads'?'DOWNLOAD':folder.toUpperCase()}_DIR`
 const assignment=new RegExp(`^\\s*${key}\\s*=`)
 const line=text.split(/\r?\n/).find(line=>assignment.test(line))
 if(!line)return
 const match=/^\s*\w+\s*=\s*"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/.exec(line)
 if(!match)throw new Error('delivery folder unavailable')
 const path=match[1].replace(/\\(["$`\\])/g,'$1').replace(/^\$HOME(?=\/|$)/,()=>home)
 if(resolve(path)===resolve(home))throw new Error('delivery folder unavailable')
 return path
}

export async function resolveDeliveryFolder(folder:Folder,{
 platform=process.platform,home=homedir(),config=process.env.XDG_CONFIG_HOME,registry=windowsFolder,
}={}){
 let path:string|undefined
 if(platform==='win32')path=await registry(registryNames[folder])
 else if(platform==='linux')path=xdgFolder(folder,home,config&&isAbsolute(config)?config:join(home,'.config'))
 path??=join(home,names[folder])
 if(isAbsolute(path)&&!/[\x00-\x1f\x7f]/.test(path)&&!/^[/\\]{2}[?.][/\\]/.test(path)){
  const root=realpathSync.native(path)
  if(statSync(root).isDirectory())return root
 }
 throw new Error('delivery folder unavailable')
}
