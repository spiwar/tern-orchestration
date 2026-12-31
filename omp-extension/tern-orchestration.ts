import {createHash,randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {isAbsolute,join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'

interface BrokerInfo {url:string; token:string}
interface Binding {id:string; pane:string; windowKey:string; connection:string; provider:string; sessionId?:string; generation:number; readOnly:boolean}
interface Access {broker:BrokerInfo; binding?:Binding}
interface Registration extends Access {binding:Binding}
type Request=(path:string,payload?:unknown,signal?:AbortSignal)=>Promise<any>
interface Worker {
 id?:string
 name:string
 agent:string
 model?:string
 effort?:string
 status:string
 elapsedMs:number
 activityAt?:number
 toolCount:number
 summary?:string
 error?:string
}
interface Wake {id:string; kind:string; text:string; workerId?:string; dispatchId?:string; questionId?:string; coordinatorId?:string; generation?:number}
interface Receipt {wake:Wake; worker?:Worker}
type StreamEvent=
 | {type:'snapshot'; workers:Worker[]; wakes:Wake[]; binding?:Binding}
 | {type:'update'; workers:Worker[]; binding?:Binding}
 | ({type:'wake_coordinator'}&Receipt)
 | {type:'cancel_wake'; wake:Pick<Wake,'id'|'coordinatorId'|'generation'>}
 | {type:'ping'}
interface Context {
 agent?:{kind:'main'|'sub'}
 cwd?:string
 model?:{id?:string; name?:string}
 sessionManager?:{
  getSessionFile():string|undefined
  getSessionId():string
 }
 isIdle():boolean
 hasPendingMessages?():boolean
 ui:{
  setWidget(id:string,lines:string[]|undefined,options:{placement:'belowEditor'}):void
  notify(message:string,level:'info'):void
 }
}

const extensionId='tern-orchestration'
const receiptType='tern-orch-receipt'
const receiptSeparator='\n\n---\n\n'
const workerCompletionText=/^Worker w_[\w-]+ (?:(?:done|failed|stopped)(?=[:.](?:\s|$))|finished(?= dispatch d_[\w-]+ without report_done\.(?:\s|$)))/
const defaultBrokerPath=()=>process.platform==='win32'
 ?join(process.env.LOCALAPPDATA??join(homedir(),'AppData','Local'),'Tern','plugin-data',extensionId,'broker.json')
 :join(homedir(),'.local','share','tern','plugin-data',extensionId,'broker.json')

function readBroker(path:string):BrokerInfo|undefined{
 try{
  const broker=JSON.parse(readFileSync(path,'utf8'))
  if(typeof broker?.url==='string'&&broker.url&&typeof broker.token==='string'&&broker.token)return broker
 }catch{}
}

function oneLine(text:string,limit=140){
 const line=text.replace(/\s+/g,' ').replace(/\p{Cc}/gu,'').trim()
 const characters=Array.from(line)
 return characters.length>limit?characters.slice(0,limit-1).join('')+'…':line
}

function component(text:string,limit=140){
 const lines=[oneLine(text,limit)]
 return {render:()=>lines,invalidate(){},isTranscriptBlockCompact:()=>true}
}

function wrappedPayload(payload:string){
 return {
  render(width:number){
   const size=Math.max(16,Math.floor(Number.isFinite(width)&&width>0?width:80))
   const lines=['[tern-orch-b64]']
   for(let i=0;i<payload.length;i+=size)lines.push(payload.slice(i,i+size))
   lines.push('[/tern-orch-b64]')
   return lines
  },
  invalidate(){},
  isTranscriptBlockCompact:()=>true,
 }
}

export function wrappedReceipt(content:string){
 return wrappedPayload(Buffer.from(content,'utf8').toString('base64url'))
}

export function wrappedReceiptBatch(texts:string[]){
 return wrappedPayload(Buffer.from(JSON.stringify(texts),'utf8').toString('base64url'))
}

function workerLabel(worker:Pick<Worker,'name'|'agent'|'model'|'status'>){
 return [worker.name,worker.agent,worker.model??'default model',worker.status].join(' · ')
}

function toolCount(count:number){return count===1?'1 tool':count+' tools'}

function toolLine(...parts:(string|undefined)[]){
 return component(parts.filter(Boolean).join(' · '))
}

function preview(text?:string){
 return typeof text==='string'?oneLine(text,80):undefined
}

type OverseerMode='observe'|'advise'|'steer'|'enforce'
type OverseerEvidence={
 kind:'intent'|'assignment'|'tool'|'completion'|'interrupted'|'compaction'|'permission'|'override'
 text?:string
 tool?:string
 path?:string
 status?:string
 key?:string
 workerId?:string
 dispatchId?:string
 operation?:string
 at?:number
}
type OverseerStatus={enabled:boolean;mode?:OverseerMode}
type OverseerResponse=OverseerStatus&{block?:boolean;reason?:string}

function isOverseerText(value:unknown){
 return typeof value==='string'&&value.trimStart().toLowerCase().startsWith('[overseer]')
}

const overseerLine=/^\s*(?:[-*]|\d+\.)?\s*\[overseer\]/i

function splitPrompt(text:string){
 const trimmed=text.trim()
 if(!trimmed)return {overseerOnly:false,userText:''}
 const lines=text.split(/\r?\n/)
 if(isOverseerText(trimmed)){
  const blank=lines.findIndex((line,index)=>index>0&&!line.trim())
  if(blank>=0){
   const userText=lines.slice(blank+1).join('\n').trim()
   if(userText)return {overseerOnly:false,userText}
  }
  return {overseerOnly:true,userText:''}
 }
 if(!lines.some(line=>overseerLine.test(line)))return {overseerOnly:false,userText:text}
 const userText=lines.filter(line=>!overseerLine.test(line)&&line.trim()!=='Follow-up instructions queued while you were working:').join('\n').trim()
 return {overseerOnly:!userText,userText}
}

function overseerObject(value:unknown){
 return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:undefined
}

function overseerMode(value:unknown):OverseerMode|undefined{
 return value==='observe'||value==='advise'||value==='steer'||value==='enforce'?value:undefined
}

function isSubagentContext(ctx:Context|undefined){
 if(!ctx)return false
 if(ctx.agent?.kind==='sub')return true
 return 'agentKind' in ctx&&ctx.agentKind==='sub'
}

function isSecretKey(raw:string){
 const name=raw.replace(/^-+/,'')
 if(!name)return false
 const normalized=name.replace(/[.-]/g,'_').toLowerCase()
 if(/(?:^|_)(?:token|tokens)_(?:count|budget|limit|usage|rate|price|cost|size|length)$/.test(normalized))return false
 if(/^(?:max|min|input|output|prompt|completion|total|num|token)_?tokens?$/.test(normalized))return false
 if(/Token(?:s)?(?:Count|Budget|Limit|Usage|Rate|Price|Cost|Size|Length)$/.test(name))return false
 if(/^(?:max|min|input|output|prompt|completion|total|num)Tokens?$/.test(name))return false
 if(name==='PWD'||name==='OLDPWD')return false
 if(/(?:^|_)(?:password|passwd|passphrase|secret|token|api_?key|apikey|access_?key|private_?key|signing_?key|encryption_?key|account_?key|client_?secret|credentials?|authorization|cookie|pwd|bearer|connection_?string|database_?url|dsn|session_?token|session_?key)(?:$|_)/.test(normalized))return true
 if(/[a-z](?:Password|Passwd|Secret|Token|ApiKey|AccessKey|PrivateKey|ClientSecret|Credential|Credentials)$/.test(name))return true
 return false
}

function redactText(text:string){
 let s=text
 s=s.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,'[redacted]')
 s=s.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@]+)@/gi,(_m,scheme:string)=>`${scheme}[redacted]@`)
 s=s.replace(/\b(?:Authorization|Proxy-Authorization)\s*:\s*(?:(?:Bearer|Basic|Token|Digest|Negotiate)\s+)?[^\s"',;&]+/gi,(m)=>{
  const name=/^\s*([^:]+?)\s*:/.exec(m)?.[1]??'Authorization'
  return `${name}: [redacted]`
 })
 s=s.replace(/\b(?:Cookie|Set-Cookie)\s*:\s*[^\r\n]+/gi,(m)=>`${/^\s*([^:]+?)\s*:/.exec(m)?.[1]??'Cookie'}: [redacted]`)
 s=s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,'[redacted]')
 s=s.replace(/\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{4,})/gi,(m,scheme:string,token:string)=>{
  if(/^(?:auth(?:entication|orization)?|token|scheme|credentials?|header|flow|mode|support|required|access)$/i.test(token))return m
  return `${scheme} [redacted]`
 })
 const known=[
  /\bsk-(?:proj-|ant-|svcacct-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[A-Z0-9]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bhf_[A-Za-z0-9]{20,}\b/g,
  /\bnpm_[A-Za-z0-9]{20,}\b/g,
  /\bpypi-[A-Za-z0-9_-]{20,}\b/g,
  /\bSG\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bdop_v1_[a-f0-9]{32,}\b/gi,
 ]
 for(const pattern of known)s=s.replace(pattern,'[redacted]')
 s=s.replace(/(["']?)([A-Za-z0-9_.-]{1,120})\1(\s*[:=]\s*)(?!=>|==)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|(\$\([^)\r\n]*\)|`[^`\r\n]*`|[^\s,;&|"'`]+))/g,
  (m,q:string,key:string,sep:string,dq:string|undefined,sq:string|undefined,bare:string|undefined)=>{
   if(!isSecretKey(key))return m
   if(dq!==undefined)return !dq||dq==='[redacted]'?m:`${q}${key}${q}${sep}"[redacted]"`
   if(sq!==undefined)return !sq||sq==='[redacted]'?m:`${q}${key}${q}${sep}'[redacted]'`
   if(!bare||bare==='[redacted]')return m
   return `${q}${key}${q}${sep}[redacted]`
  })
 s=s.replace(/(^|[\s(])(--?(?:password|passwd|passphrase|secret|token|api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|client[-_]?secret|private[-_]?key|credential|credentials|authorization|cookie)\b)(\s+)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s,;&|]+))/gi,
  (m,lead:string,flag:string,sp:string,dq:string|undefined,sq:string|undefined,bare:string|undefined)=>{
   const val=dq??sq??bare??''
   if(!val||val==='[redacted]')return m
   if(dq!==undefined)return `${lead}${flag}${sp}"[redacted]"`
   if(sq!==undefined)return `${lead}${flag}${sp}'[redacted]'`
   return `${lead}${flag}${sp}[redacted]`
  })
 s=s.replace(/(\s(?:-u|--user|--proxy-user)(?:\s+|=))(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s,;&|]+))/gi,
  (m,prefix:string,dq:string|undefined,sq:string|undefined,bare:string|undefined)=>{
   const val=dq??sq??bare??''
   if(!val.includes(':')||val==='[redacted]')return m
   if(dq!==undefined)return `${prefix}"[redacted]"`
   if(sq!==undefined)return `${prefix}'[redacted]'`
   return `${prefix}[redacted]`
  })
 s=s.replace(/([?&](?:key|sig|signature|token|secret|password|auth|code|api_key|apikey|access_token|refresh_token)=)[^&\s#"'`]+/gi,'$1[redacted]')
 return s.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,'[email]')
}

const maxCompletionRaw=64_000

function cleanOverseerText(text:string,limit:number){
 return oneLine(redactText(text),limit)
}

function safeCompletionText(text:string,limit:number){
 const redacted=redactText(text)
 if(text.length>maxCompletionRaw&&redacted!==text)return undefined
 return oneLine(redacted,limit)
}

function normalizeToolName(name:string){
 const raw=name.trim().toLowerCase()
 if(/^(?:bash|shell|terminal|execute|exec|run_command|runcommand|command|powershell|pwsh|cmd|run|bashcommand|run_terminal_cmd)$/.test(raw))return 'bash'
 if(/^(?:read|readfile|read_file|view|open|cat)$/.test(raw))return 'read'
 if(/^(?:edit|editfile|edit_file|patch|apply|apply_patch|replace|multiedit|str_replace)$/.test(raw))return 'edit'
 if(/^(?:write|writefile|write_file|create|createfile|create_file|save)$/.test(raw))return 'write'
 if(/^(?:delete|deletefile|delete_file|remove|unlink|rm)$/.test(raw))return 'delete'
 if(/^(?:move|rename|mv)$/.test(raw))return 'move'
 if(/^(?:search|grep|find|glob|ripgrep|find_files|search_files)$/.test(raw))return 'search'
 if(/^(?:list|ls|listdir|list_dir|list_files|tree)$/.test(raw))return 'list'
 if(/^(?:fetch|web|webfetch|web_fetch|browse|http|curl|wget|web_search|websearch)$/.test(raw))return 'fetch'
 if(raw.startsWith('mcp__')||raw.startsWith('mcp:'))return 'mcp'
 if(/^(?:todo|todo_write|todowrite|plan)$/.test(raw))return 'plan'
 if(/^(?:task|subagent|agent)$/.test(raw))return 'task'
 if(/^(?:eval)$/.test(raw))return 'eval'
 const base=raw.replace(/\\/g,'/').split('/').pop()??raw
 if(/delete|remove/.test(base))return 'delete'
 if(/edit|patch/.test(base))return 'edit'
 if(/write|create/.test(base))return 'write'
 if(/read/.test(base))return 'read'
 if(/bash|shell|command/.test(base))return 'bash'
 if(/search|grep|glob/.test(base))return 'search'
 return 'other'
}

function normalizeOverseerPath(value:unknown){
 if(typeof value!=='string')return
 const path=oneLine(redactText(value),240).replace(/\\/g,'/').replace(/^\.\//,'')
 return path&&!isOverseerText(path)?path:undefined
}

function overseerPathLike(path:string){
 if(!path||path.startsWith('-')||path.startsWith('>')||path.includes('://')||path.startsWith('=')||path.endsWith('/'))return false
 if(/^[sy](?:[|/#@,])/.test(path))return false
 return /\/[^/]+$/.test(path)||/\.[A-Za-z0-9]{1,8}$/.test(path)
}

function overseerTestPath(path:string){
 return /(?:^|\/)(?:tests?|__tests__|spec|specs)(?:\/|$)/i.test(path)||/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(path)
}

function overseerBenchmarkPath(path:string){
 return /(?:^|\/)(?:bench|benches|benchmark|benchmarks)(?:\/|$)/i.test(path)||/\.(?:bench|benchmark)\.[cm]?[jt]sx?$/i.test(path)
}

function shellSegments(command:string){
 const segments:string[]=[]
 let current='',quote='',escaped=false
 for(let index=0;index<command.length;index++){
  const character=command[index]
  if(escaped){current+=character;escaped=false;continue}
  if(character==='\\'&&quote!=="'"){current+=character;escaped=true;continue}
  if(quote){
   current+=character
   if(character===quote)quote=''
   continue
  }
  if(character==='"'||character==="'"){quote=character;current+=character;continue}
  if(character==='\n'||character==='\r'||character===';'||character==='|'||character==='&'){
   if(current.trim())segments.push(current.trim())
   current=''
   if((character==='|'||character==='&')&&command[index+1]===character)index++
   continue
  }
  current+=character
 }
 if(current.trim())segments.push(current.trim())
 return segments
}

function shellTokens(segment:string){
 const tokens:string[]=[]
 let current='',quote='',escaped=false
 for(const character of segment){
  if(escaped){current+=character;escaped=false;continue}
  if(character==='\\'&&quote!=="'"){escaped=true;continue}
  if(quote){
   if(character===quote)quote=''
   else current+=character
   continue
  }
  if(character==='"'||character==="'"){quote=character;continue}
  if(/\s/.test(character)){
   if(current){tokens.push(current);current=''}
   continue
  }
  current+=character
 }
 if(current)tokens.push(current)
 return tokens
}

function overseerRunner(tokens:string[]){
 const words=tokens.map(token=>token.replace(/\\/g,'/').split('/').pop()!.toLowerCase())
 for(let index=0;index<words.length;index++){
  const word=words[index]
  if(['bun','npm','pnpm','yarn','npx','deno'].includes(word)){
   const rest=words.slice(index+1)
   if(word==='npx'){
    const target=rest.find(value=>!value.startsWith('-'))
    if(target&&['jest','vitest','mocha','ava','tap'].includes(target))return target
    continue
   }
   if(rest.includes('test')||rest.includes('t')||rest[0]==='run'&&(rest[1]==='test'||rest[1]==='tests'))return word
  }
  if(['jest','vitest','pytest','mocha','ava','tap','rspec'].includes(word))return word
  if((word==='cargo'||word==='go')&&words[index+1]==='test')return word
  if(word==='node'&&words.includes('--test'))return 'node'
 }
}

function overseerBenchmark(segment:string,tokens:string[]){
 const match=segment.match(/(?:^|\s)(?:cargo\s+bench|go\s+test\s+-bench(?:mark)?|hyperfine|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?bench(?:mark)?|vitest\s+bench|pytest\s+--benchmark(?:-only)?|--bench(?:mark)?(?:-only)?)(?:\s+([^\s;&|]+))?/i)
 if(!match&&!tokens.some(token=>/^(?:bench|benchmark|benches|--bench(?:mark)?(?:-only)?)$/i.test(token)))return
 const explicit=segment.match(/(?:--bench(?:mark)?(?:-only)?|-bench(?:mark)?)(?:=|\s+)([A-Za-z0-9_./-]+)/i)
 const fallback=segment.match(/\b(bench(?:mark)?)\b/i)?.[1]?.toLowerCase()??'benchmark'
 const candidate=(explicit?.[1]??match?.[1]??'').replace(/^['"]|['"]$/g,'')
 const id=/^[A-Za-z0-9_.-]+$/.test(candidate)&&!/^\.+$/.test(candidate)?candidate:fallback
 return oneLine(redactText(id),80)||fallback
}

const credentialValueFlags:Record<string,true>={'-u':true,'-H':true,'-b':true,'--user':true,'--proxy-user':true,'--password':true,'--passwd':true,'--pass':true,'--passphrase':true,'--secret':true,'--token':true,'--api-key':true,'--apikey':true,'--auth':true,'--auth-token':true,'--access-token':true,'--refresh-token':true,'--client-secret':true,'--private-key':true,'--credential':true,'--credentials':true,'--cookie':true,'--proxy-password':true,'--http-user':true,'--http-password':true,'--user-password':true,'--oauth2-bearer':true,'--aws-secret-access-key':true,'--aws-session-token':true,'--aws-access-key-id':true,'--secret-access-key':true,'--session-token':true,'--access-key-id':true,'--client-key':true,'--password-file':true,'--token-file':true,'--identity':true,'--identity-file':true,'--private-key-file':true,'--proxy-auth':true,'--proxy-authorization':true,'--x-auth-token':true,'--bearer':true,'--header':true}

function shellPathCandidates(tokens:string[],verb:string){
 const out:string[]=[]
 for(let index=0;index<tokens.length;index++){
  const token=tokens[index]
  if(credentialValueFlags[token]===true||credentialValueFlags[token.toLowerCase()]===true){index++;continue}
  if(token==='-i'&&['ssh','scp','sftp'].includes(verb)){index++;continue}
  if(token==='-p'&&['mysql','mysqldump','mariadb','mariadb-dump'].includes(verb)){index++;continue}
  out.push(token)
 }
 return out
}

function shellPathList(paths:string[]){
 const unique:string[]=[]
 for(const path of paths)if(path&&!unique.includes(path))unique.push(path)
 const shown=unique.slice(0,3)
 return shown.join(', ')+(unique.length>3?', …':'')
}

function shellIntent(command:string,tool:string):{text:string;path:string|undefined}{
 const segments=shellSegments(command)
 const deleteTests:string[]=[]
 const modifyTests:string[]=[]
 const deleteFiles:string[]=[]
 const modifyFiles:string[]=[]
 const restoreFiles:string[]=[]
 const skipTests:string[]=[]
 const runTests:string[]=[]
 const benchmarks:string[]=[]
 const commands:string[]=[]
 let singlePath:string|undefined
 let pathsSeen=new Set<string>()
 for(const segment of segments){
  const tokens=shellTokens(segment)
  if(!tokens.length)continue
  let start=0
  while(start<tokens.length&&(/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[start])||['sudo','env','command','nohup'].includes(tokens[start].toLowerCase())))start++
  const head=tokens[start]
  if(!head)continue
  const verb=head.replace(/\\/g,'/').split('/').pop()!.toLowerCase()
  const rest=tokens.slice(start+1)
  const candidates=shellPathCandidates(rest,verb).map(normalizeOverseerPath).filter((value):value is string=>!!value&&!isOverseerText(value))
  const paths=candidates.filter(overseerPathLike)
  const testPaths=candidates.filter(overseerTestPath)
  for(const path of paths)pathsSeen.add(path)
  for(const path of testPaths)if(overseerPathLike(path))pathsSeen.add(path)
  const filePaths=paths.filter(path=>!overseerTestPath(path))
  const redirects=[...segment.matchAll(/>>?\s*([^\s;&|]+)/g)].map(match=>normalizeOverseerPath(match[1])).filter((value):value is string=>!!value)
  const redirectTests=redirects.filter(overseerTestPath)
  const redirectFiles=redirects.filter(path=>!overseerTestPath(path))
  const deleting=['rm','del','erase','remove-item','ri','unlink','rimraf','rmdir'].includes(verb)
   ||verb==='git'&&rest[0]?.toLowerCase()==='rm'||verb==='find'&&rest.includes('-delete')
  if(deleting){
   if(testPaths.length){deleteTests.push(...testPaths);continue}
   if(filePaths.length){deleteFiles.push(...filePaths);continue}
  }
  const inPlace=(verb==='sed'||verb==='perl')&&rest.some(token=>/^-[A-Za-z]*i/.test(token))
  const restoring=verb==='git'&&['checkout','restore'].includes(rest[0]?.toLowerCase()??'')
  const modifying=inPlace||redirectTests.length>0||(verb==='tee'||verb==='truncate')&&testPaths.length>0
   ||restoring&&testPaths.length>0
  if(modifying&&testPaths.length){modifyTests.push(...testPaths);continue}
  if(inPlace&&filePaths.length){modifyFiles.push(...filePaths);continue}
  if((verb==='tee'||verb==='truncate')&&filePaths.length){modifyFiles.push(...filePaths);continue}
  if(restoring&&filePaths.length){restoreFiles.push(...filePaths);continue}
  if(redirectTests.length){modifyTests.push(...redirectTests);continue}
  if(redirectFiles.length){modifyFiles.push(...redirectFiles);continue}
  const runner=overseerRunner(tokens)
  const benchmark=overseerBenchmark(segment,tokens)
  if(benchmark){benchmarks.push(benchmark);continue}
  if(runner){
   if(/--ignore(?:-pattern)?\b|--exclude\b|(?:^|\s)-k\s+["']?not\b|--filter\s+["']?not\b/i.test(segment))skipTests.push(runner)
   else runTests.push(runner)
   continue
  }
  const safeVerb=/^[A-Za-z0-9_.-]{1,40}$/.test(verb)?verb:'command'
  const sub=rest[0]&&/^[A-Za-z][A-Za-z0-9:_-]{0,24}$/.test(rest[0])&&!rest[0].includes('/')&&!rest[0].includes('.')?rest[0].toLowerCase():undefined
  commands.push('command: '+safeVerb+(sub?' '+sub:''))
 }
 const uniquePaths=[...pathsSeen]
 singlePath=uniquePaths.length===1?uniquePaths[0]:undefined
 if(deleteTests.length)return {text:`delete tests: ${deleteTests[0]}`,path:deleteTests.length===1?deleteTests[0]:singlePath}
 if(modifyTests.length)return {text:`modify tests: ${modifyTests[0]}`,path:modifyTests.length===1?modifyTests[0]:singlePath}
 if(skipTests.length)return {text:`skip tests: ${skipTests[0]}`,path:singlePath}
 if(deleteFiles.length)return {text:`delete: ${shellPathList(deleteFiles)}`,path:deleteFiles.length===1?deleteFiles[0]:singlePath}
 if(modifyFiles.length)return {text:`write: ${shellPathList(modifyFiles)}`,path:modifyFiles.length===1?modifyFiles[0]:singlePath}
 if(benchmarks.length)return {text:`run benchmark: ${benchmarks[0]}`,path:singlePath}
 if(runTests.length)return {text:`run tests: ${runTests[0]}`,path:singlePath}
 if(restoreFiles.length)return {text:`restore: ${shellPathList(restoreFiles)}`,path:restoreFiles.length===1?restoreFiles[0]:singlePath}
 if(commands.length)return {text:commands[0],path:singlePath}
 return {text:`command: ${normalizeToolName(tool)}`,path:singlePath}
}

const operationExcludedKeys:Record<string,true>={id:true,toolcallid:true,tool_call_id:true,toolcall_id:true,tool_use_id:true,callid:true,call_id:true,approvalid:true,approval_id:true,timestamp:true,time:true,at:true,createdat:true,updatedat:true,status:true,iserror:true,is_error:true}

function canonicalOperationValue(value:unknown,seen=new Set<object>()):string|undefined{
 if(value===null||typeof value==='boolean'||typeof value==='string')return JSON.stringify(value)
 if(typeof value==='number')return Number.isFinite(value)?JSON.stringify(value):'null'
 if(typeof value!=='object')return undefined
 if(seen.has(value))return undefined
 seen.add(value)
 try{
  if(Array.isArray(value))return `[${value.map(entry=>canonicalOperationValue(entry,seen)??'null').join(',')}]`
  const entries=Object.entries(value as Record<string,unknown>)
   .filter(([key,entry])=>!operationExcludedKeys[key.toLowerCase()]&&entry!==undefined)
   .sort(([a],[b])=>a<b?-1:a>b?1:0)
  const fields:string[]=[]
  for(const [key,entry] of entries){
   const serialized=canonicalOperationValue(entry,seen)
   if(serialized!==undefined)fields.push(`${JSON.stringify(key)}:${serialized}`)
  }
  return `{${fields.join(',')}}`
 }finally{seen.delete(value)}
}

function operationHash(tool:string,input:unknown,path:string|undefined){
 const payload=`{"input":${canonicalOperationValue(input)??'null'},"path":${path!==undefined?JSON.stringify(path):'null'},"tool":${JSON.stringify(tool)}}`
 return createHash('sha256').update(payload).digest('hex')
}

function ompToolKey(event:Record<string,unknown>|undefined){
 return typeof event?.toolCallId==='string'&&event.toolCallId?oneLine(event.toolCallId,200):undefined
}

function ompToolEvidence(event:Record<string,unknown>|undefined,key:string|undefined){
 const rawName=typeof event?.toolName==='string'?event.toolName:typeof event?.name==='string'?event.name:''
 if(!rawName||isOverseerText(rawName))return
 const input=overseerObject(event?.input)
 if(input&&['command','cmd','script','toolSummary','title'].some(key=>isOverseerText(input[key])))return
 const tool=normalizeToolName(rawName)
 if(/^(?:think|thinking|reasoning|thought)$/i.test(rawName.trim()))return
 let rawPathValue=input?[input.path,input.file_path,input.filePath,input.filepath,input.file,input.filename,input.target,input.targetPath,input.target_path,input.newPath,input.new_path,input.destination,input.dest,input.oldPath,input.old_path].find(value=>typeof value==='string'):undefined
 if(typeof rawPathValue!=='string'&&Array.isArray(input?.locations)){
  for(const location of input.locations){
   const record=overseerObject(location)
   if(typeof record?.path==='string'){rawPathValue=record.path;break}
  }
 }
 const rawPath=typeof rawPathValue==='string'?rawPathValue:undefined
 let path:string|undefined
 let text:string
 if(tool==='bash'){
  const command=typeof input?.command==='string'?input.command:typeof input?.cmd==='string'?input.cmd:typeof input?.script==='string'?input.script:undefined
  if(isOverseerText(command))return
  const intent=command?shellIntent(command,tool):{text:'command: bash',path:undefined}
  text=intent.text
  path=intent.path
 }else if(['read','write','edit','delete','search'].includes(tool)){
  const paths=input?.paths
  const firstPath=Array.isArray(paths)?paths[0]:undefined
  const candidates=[input?.path,input?.file_path,input?.filePath,input?.file,input?.target,input?._path,firstPath]
  path=candidates.map(normalizeOverseerPath).find(Boolean)
  if(isOverseerText(path))return
  text=path?`${tool}: ${path}`:tool
 }else{
  path=[input?.path,input?.file_path,input?.filePath].map(normalizeOverseerPath).find(Boolean)
  if(isOverseerText(path))return
  if(tool==='mcp'){
   const match=/^mcp__([A-Za-z0-9_.-]{1,64})__([A-Za-z0-9_.-]{1,64})$/.exec(rawName)
   text=match?`mcp: ${match[1]}.${match[2]}`:'mcp'
  }else text=tool
 }
 const evidence:OverseerEvidence={kind:'permission',tool,status:'preflight',operation:operationHash(tool,event?.input,rawPath)}
 if(text)evidence.text=cleanOverseerText(text,300)
 if(path)evidence.path=cleanOverseerText(path,240)
 if(key)evidence.key=key
 return evidence
}

function overseerAssistantText(message:unknown){
 const content=overseerObject(message)?.content
 if(typeof content==='string')return content
 if(!Array.isArray(content))return
 return content.map(overseerObject).filter((block):block is Record<string,unknown>=>!!block&&(block.type==='text'||block.type===undefined)&&typeof block.text==='string')
  .map(block=>typeof block.text==='string'?block.text:'').join('\n')
}

function ompCompletionEvidence(rawEvent:unknown){
 const event=overseerObject(rawEvent)
 if(!event||event.willContinue===true)return
 const messages=Array.isArray(event.messages)?event.messages:[]
 let last:Record<string,unknown>|undefined
 for(let index=messages.length-1;index>=0;index--){
  const message=overseerObject(messages[index])
  if(message?.role==='assistant'){last=message;break}
 }
 if(!last)return
 const stop=typeof last.stopReason==='string'?last.stopReason:undefined
 const error=typeof last.errorMessage==='string'?last.errorMessage:undefined
 const interrupted=stop==='aborted'||stop==='error'
 const status=interrupted?(stop==='aborted'?'aborted':'error'):(stop||'completed')
 const text=interrupted?error:overseerAssistantText(last)
 if(typeof text==='string'&&isOverseerText(text))return
 const evidence:OverseerEvidence={kind:interrupted?'interrupted':'completion',status}
 if(typeof text==='string'&&text.trim()){
  const clean=safeCompletionText(text,interrupted?400:4000)
  if(clean)evidence.text=clean
 }
 return evidence
}

function ompCompactionEvidence(rawEvent:unknown){
 const event=overseerObject(rawEvent)
 const entry=overseerObject(event?.compactionEntry)
 const id=entry?.id
 const key=typeof id==='string'&&id?oneLine(id,200):undefined
 if(isOverseerText(key))return
 return {kind:'compaction' as const,status:'compacted',...(key?{key}:{})}
}

function modelLabel(model?:string,effort?:string){
 if(typeof model!=='string')return
 const words=model.replace(/^.*[/\\]/,'').trim().replace(/(?<=\d)[-_](?=\d)/g,'.').split(/[-_\s]+/)
 while(words.length>1){
  const last=words.at(-1)!.toLowerCase()
  if(last!==effort?.toLowerCase()&&!/^(low|medium|high|xhigh|max|minimal|auto|off)$/.test(last))break
  words.pop()
 }
 return words.map(word=>/^(gpt|swe|glm)$/i.test(word)?word.toUpperCase():word.charAt(0).toUpperCase()+word.slice(1))
  .join(' ').replace(/\b(GPT|SWE|GLM) (?=\d)/g,'$1-')
}

function quantity(count:number|undefined,noun:string){
 if(count!=null)return count+' '+noun+(count===1?'':'s')
}

function peerLine(content:string){
 const text=content.replace(/\r?\n\r?\n(?:Reply with message_session\(\{[^\r\n]*\}\) only if a substantive answer is needed — do not send courtesy acknowledgments|Final message in this thread \(exchange limit reached\); do not reply)\.\s*$/,'')
 const header=text.match(/^Peer message msg_[\w-]+ \(thread thr_[\w-]+, (\d+)\/\d+\) from (.+?) \([^(),\r\n]+?(?: · (.+?))?(?:, .+)?\):\s*/)
 if(!header)return text.replace(/^(Peer message msg_[\w-]+) \(thread thr_[\w-]+, \d+\/\d+\)/,'$1')
 const [,hop,sender,model]=header
 const label=[sender+(Number(hop)>1?' replied':' messaged'),modelLabel(model)].filter(Boolean).join(' · ')
 return label+' — '+text.slice(header[0].length)
}

function elapsed(ms:number){
 const seconds=Math.max(0,Math.round(ms/1000))
 if(seconds<60)return seconds+'s'
 return Math.floor(seconds/60)+'m '+seconds%60+'s'
}

function workerReceipt(content:string,worker?:Worker){
 const metadata=worker?[worker.model??worker.agent,worker.elapsedMs!=null?elapsed(worker.elapsedMs):undefined,
  worker.toolCount!=null?toolCount(worker.toolCount):undefined].filter(Boolean).join(' · '):''
 const asked=content.match(/^Worker (w_[\w-]+) asks:\s*/)
 if(asked){
  const question=content.slice(asked[0].length).replace(/\s+Use reply_to_worker\("[\w-]+",\s*answer\)\.?\s*$/,'')
  const label=['? '+(worker?.name||asked[1])+' asked',metadata].filter(Boolean).join(' · ')
  return component(label+' — '+question,Infinity)
 }
 if(!worker)return component(content)
 const failed=worker.status==='failed'||worker.status==='stopped'
 const icon=failed?'▲':'✓'
 const status=failed?worker.status:'finished'
 const summary=worker.summary??worker.error
 return component(icon+' '+worker.name+' '+status+' · '+metadata+(summary?' — '+summary:''))
}

function currentWorkers(workers:Worker[]){
 const active=workers.filter(worker=>worker.status==='running'||worker.status==='queued')
 const recent=workers.filter(worker=>worker.status!=='running'&&worker.status!=='queued')
  .sort((a,b)=>(b.activityAt??0)-(a.activityAt??0)).slice(0,10)
 return [...active,...recent]
}

function query(values:Record<string,string>){return new URLSearchParams(values).toString()}

function sessionIdentity(ctx:Context){
 const file=ctx.sessionManager?.getSessionFile()
 return file&&isAbsolute(file)?file:ctx.sessionManager?.getSessionId()||undefined
}

function contextModel(ctx?:Context){
 const raw=ctx?.model?.name??ctx?.model?.id
 return typeof raw==='string'?raw.trim()||undefined:undefined
}


async function untilAborted<T>(pending:Promise<T>,signal:AbortSignal){
 signal.throwIfAborted()
 const {promise,reject}=Promise.withResolvers<never>()
 const abort=()=>reject(signal.reason)
 signal.addEventListener('abort',abort,{once:true})
 try{return await Promise.race([pending,promise])}
 finally{signal.removeEventListener('abort',abort)}
}

type StreamOptions={connectTimeoutMs?:number;heartbeatTimeoutMs?:number}

export default function (pi:any,{connectTimeoutMs=4000,heartbeatTimeoutMs=30_000}:StreamOptions={}){
 const pane=process.env.TERN_PANE||process.env.TERN_WINDOW_PANE||''
 if(!pane||process.env.TERN_ORCH_WORKER_ID)return
 const windowKey=process.env.TERN_WINDOW_KEY||''
 const brokerPath=process.env.TERN_ORCH_BROKER||defaultBrokerPath()
 if(!readBroker(brokerPath))return
 const wrapped=process.env.TERN_ORCH_TSP_WRAPPED==='1'
 const wrappedConnection=wrapped&&process.env.TERN_ORCH_CONNECTION
 const connection=wrappedConnection||randomUUID()
 const currentPath='/api/coordinators/current?'+query({pane,connection})
 let registration:Registration|undefined
 let registrationLane=Promise.resolve()
 let lastReportedModel:string|undefined
let active:{
  ctx:Context
  sessionId?:string
  signal:AbortSignal
  authorize(signal:AbortSignal):Promise<Registration|undefined>
  overseerIntent(prompt:unknown,hookCtx:Context):Promise<void>
  overseerToolCall(event:unknown,hookCtx:Context):Promise<{block:true;reason:string}|undefined>
  overseerToolEnd(event:unknown,hookCtx:Context):void
  overseerCompletion(event:unknown,hookCtx:Context):void
  overseerCompaction(event:unknown,hookCtx:Context):void
  stop():void
 }|undefined
let beforeAgentStartRegistered=false
 let waitInput:{controller:AbortController;interrupt?:Promise<unknown>}|undefined

 function serializeRegistration<T>(operation:()=>Promise<T>){
  const next=registrationLane.then(operation)
  registrationLane=next.then(()=>{},()=>{})
  return next
 }

 const ndjson='application/x-ndjson'
 function send(broker:BrokerInfo,path:string,payload?:unknown,signal?:AbortSignal,access?:Access,stream=false,auto=false){
  const headers:Record<string,string>={authorization:'Bearer '+broker.token,'content-type':'application/json'}
  if(stream)headers.accept=ndjson
  if(auto)headers['x-tern-remote-auto']='1'
  if(access){
   headers['x-tern-pane']=pane
   headers['x-tern-connection']=connection
   if(access.binding)headers['x-tern-generation']=String(access.binding.generation)
  }
  return fetch(broker.url+path,{
   method:payload===undefined?'GET':'POST',headers,
   body:payload===undefined?undefined:JSON.stringify(payload),signal,
  })
 }

 async function json(response:Response){
  const raw=await response.text()
  if(!response.ok){
   let error:string|undefined
   try{error=JSON.parse(raw)?.error}catch{}
   throw new Error(error||raw||'Broker HTTP '+response.status)
  }
  return JSON.parse(raw)
 }

 type Update=(partial:{content:{type:'text';text:string}[];details:{progress:string;host:string}})=>void
 const stages=new Map([
  ['connecting','Connecting to'],['awaiting_approval','Awaiting approval on'],
  ['executing','Dispatching command to'],['waiting','Waiting for job on'],['transferring','Transferring files with'],
 ])
 async function remoteResult(response:Response,update:Update,signal?:AbortSignal){
  if(!response.body)throw new Error('Missing remote response')
  const reader=response.body.getReader()
  const decoder=new TextDecoder()
  let buffer=''
  try{
   while(true){
    signal?.throwIfAborted()
    const {done,value}=await (signal?untilAborted(reader.read(),signal):reader.read())
    signal?.throwIfAborted()
    const lines=(buffer+decoder.decode(value,{stream:!done})).split('\n')
    if(!done)buffer=lines.pop()??''
    for(const line of lines){
     signal?.throwIfAborted()
     if(!line.trim())continue
     const frame=JSON.parse(line)
     if(typeof frame.error==='string')throw new Error(frame.error)
     if(Object.hasOwn(frame,'result'))return frame.result
     const stage=stages.get(frame.progress)
     if(!stage)continue
     const host=typeof frame.host==='string'&&oneLine(frame.host.replace(/\p{Cf}/gu,''),80)||'remote host'
     update({content:[{type:'text',text:stage+' '+host}],details:{progress:frame.progress,host}})
    }
    if(done)throw new Error('Remote stream ended without a result')
   }
  }finally{
   void reader.cancel().catch(()=>{})
   reader.releaseLock()
  }
 }

 async function api(path:string,payload?:unknown,signal?:AbortSignal,access?:Access,update?:Update,auto=false){
  const broker=access?.broker??readBroker(brokerPath)
  if(!broker)throw new Error('Tern orchestration broker is unavailable')
  const response=await send(broker,path,payload,signal,access,!!update,auto)
  if(update&&response.ok&&response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()===ndjson)
   return remoteResult(response,update,signal)
  return json(response)
 }

 function matches(binding:Binding|undefined,sessionId:string|undefined):binding is Binding{
  return !!binding&&binding.provider==='omp'&&binding.pane===pane&&binding.connection===connection&&binding.sessionId===sessionId
 }

 const {Type}=pi.typebox
 const text=(description:string)=>Type.String({description})
 const optional=Type.Optional
 const choice=(values:string[],description:string)=>Type.Union(values.map(value=>Type.Literal(value)),{description})
 const object=(properties:Record<string,unknown>,options:Record<string,unknown>={})=>Type.Object(properties,{additionalProperties:false,...options})
 const workerId=text('Worker ID')
 const task=text('Task for the worker')
 const question={
  question_id:text('Question ID from the worker'),
  answer:text('Answer to deliver'),
  worker_id:optional(workerId),
 }
 const offset=optional(Type.Integer({minimum:0,description:'Use next_offset to read the next page.'}))
 const readOffset=optional(Type.Integer({minimum:0,description:'Use next_offset to read the next page. In summary view, offset indexes widget references; in transcript view, UTF-16 code units; in tools view, rows.'}))
 const target=(args:Record<string,any>,action:string)=>'/api/workers/'+encodeURIComponent(args.worker_id??'x')+'/'+action
 const scope={pane,window_key:windowKey}
 let workers:Worker[]=[]
 const questionWorkers=new Map<string,{id:string;name?:string}>()
 type Fields=Record<string,any>
 type ToolResult={details?:Fields;content?:{text?:string}[];isError?:boolean}
 type Renderer=(fields:Fields)=>ReturnType<typeof component>
 type WorkerRenderer=(name:string,fields:Fields)=>ReturnType<typeof component>
 function resultFields({details,content}:ToolResult){
  if(details)return details
  const text=content?.[0]?.text
  if(text?.trimStart().startsWith('{'))try{return JSON.parse(text) as Fields}catch{}
 }

 function detailObject(value:unknown):Fields|undefined{
  return value&&typeof value==='object'&&!Array.isArray(value)?value as Fields:undefined
 }

 function detailPick(value:unknown,keys:string[]){
  const source=detailObject(value),picked:Fields={}
  if(source)for(const key of keys)if(Object.hasOwn(source,key)&&source[key]!==undefined)picked[key]=source[key]
  return picked
 }

 function clipBytes(text:string,limit:number){
  const bytes=Buffer.from(text,'utf8')
  if(bytes.length<=limit)return {text,clipped:false}
  let end=limit
  while(end>0&&(bytes[end]&0xc0)===0x80)end--
  return {text:bytes.subarray(0,end).toString('utf8'),clipped:true}
 }

 function bounded(value:unknown,limit=16*1024){
  if(typeof value!=='string')return value
  const {text,clipped}=clipBytes(value,limit)
  return clipped?text+'…':value
 }

 function jobDetail(value:unknown){
  const job=detailPick(value,['job_id','host','argv','cwd','state','startedAt','endedAt','exitCode','timeout_ms','error','truncated','dropped_bytes'])
  const source=detailObject(value)
  if(typeof source?.stdout==='string')job.stdout=bounded(source.stdout)
  if(typeof source?.stderr==='string')job.stderr=bounded(source.stderr)
  return job
 }

 function toolDetailPayload(name:string,args:Fields,result:Fields){
  switch(name){
   case 'list_agents':{
    const payload:Fields={
     available_agents:catalogRows(result.available_agents).filter(agent=>agent.ready===true).map(agent=>detailPick(agent,['id','name','ready'])),
     workers:catalogRows(result.workers).map(worker=>detailPick(worker,['id','name','agent','model','effort','status','tool_count','elapsed_ms','summary'])),
    }
    if(Array.isArray(result.sessions))payload.sessions=catalogRows(result.sessions).map(session=>detailPick(session,['id','name','provider','model']))
    if(result.next_offset!==undefined)payload.next_offset=result.next_offset
    return {args:detailPick(args,['refresh','agent','offset']),result:payload}
   }
   case 'delegate_task':{
    const worker=detailObject(result.worker)
    return {args:detailPick(args,['task','name','agent','model','effort','isolation']),
     result:{...detailPick(result,['worker_id','dispatch_id']),...(worker?{worker:detailPick(worker,['name','agent','model','effort','status','elapsedMs','toolCount','summary','error'])}:{})}}
   }
   case 'send_to_worker':
    if(Array.isArray(result.results))return {args:detailPick(args,['worker_ids','task','mode']),
     result:{results:catalogRows(result.results).map(row=>detailPick(row,['worker_id','delivery','message_id','dispatch_id','steer_fallback','error']))}}
    return {args:detailPick(args,['worker_id','task','mode']),result:detailPick(result,['worker_id','dispatch_id','message_id','delivery','status','steer_fallback','queued_count','waiting_tool'])}
   case 'reply_to_worker':
    return {args:detailPick(args,['worker_id','question_id','answer']),result:detailPick(result,['ok','worker_id','question_id','status','answer'])}
   case 'read_worker':{
    const payload=detailPick(result,['worker_id','view','offset','status','tool_count','total','total_chars','has_more','next_offset','widgets_total','summary','error','name','agent','model','effort','elapsed_ms','annotations'])
    if(Array.isArray(result.widgets))payload.widgets=catalogRows(result.widgets).map(widget=>detailPick(widget,['id','title','summary']))
    return {args:detailPick(args,['worker_id','view','offset']),result:payload}
   }
   case 'stop_worker':
    return {args:detailPick(args,['worker_id','close']),result:detailPick(result,['ok','worker_id','status','close','message'])}
   case 'handoff_session':
    return {args:detailPick(args,['agent','model','effort','placement','brief','next_step','transfer_workers']),result:detailPick(result,['handoff_id','launched','agent','target_agent','model','effort','placement','turns_included','turns_omitted','total_turns','workers_transferred'])}
   case 'read_handoff':
    return {args:detailPick(args,['handoff_id','offset']),result:detailPick(result,['handoff_id','source_agent','target_agent','offset','total_chars','next_offset','has_more'])}
   case 'render_widget':
    return {args:detailPick(args,['kind','widget_id','title','summary','placement','height']),result:detailPick(result,['ok','widget_id','kind','title','placement'])}
   case 'message_session':{
    const to=detailObject(result.to),payload=detailPick(result,['ok','message_id','thread_id','hop','max_hops'])
    if(to)payload.to=detailPick(to,['name','provider','model'])
    return {args:detailPick(args,['to','message','reply_to']),result:payload}
   }
   case 'annotate_chat':{
    const payload=detailPick(args,['action','quote','badge','note','id','tone','look'])
    if(Array.isArray(args.pins))payload.pins=args.pins.map(pin=>detailPick(pin,['id','quote','badge','note','tone','look']))
    return {args:payload,result:detailPick(result,['ok','count','ids','cleared'])}
   }
   case 'list_hosts':{
    const payload:Fields={}
    if(Array.isArray(result.hosts))payload.hosts=result.hosts.map(host=>{
     const picked=detailPick(host,['id','name','state','kind','rtt_ms','compatible','enabled','workspace','error'])
     const info=hostInfo(host)
     if(info)picked.info=info
     return picked
    })
    return {args:detailPick(args,['details','toolchains']),result:payload}
   }
   case 'remote_exec':
    return {args:detailPick(args,['host','argv','cwd','timeout_ms','background','client_request_id']),result:jobDetail(result)}
   case 'remote_job':{
    const payload:Fields={}
    if(Array.isArray(result.jobs))payload.jobs=result.jobs.map(jobDetail)
    else if(typeof result.text==='string')payload.text=bounded(result.text)
    if(!Array.isArray(result.jobs))Object.assign(payload,detailPick(result,['job_id','host','stream','offset','next_offset','has_more','truncated','dropped_bytes','wait_interrupted','note']))
    if(!Array.isArray(result.jobs)&&typeof result.text!=='string')Object.assign(payload,jobDetail(result))
    return {args:detailPick(args,['action','job_id','offset','stream']),result:payload}
   }
   case 'remote_transfer':{
    const payload=detailPick(result,['host','transfer_id','bytes','sha256','path','strategy','revision','files'])
    const source=detailPick(args.source,['host','path']),destination=detailPick(args.destination,['host','folder','path'])
    const pickedArgs=detailPick(args,['strategy','revision','untracked','overwrite'])
    if(Object.keys(source).length)pickedArgs.source=source
    if(Object.keys(destination).length)pickedArgs.destination=destination
    return {args:pickedArgs,result:payload}
   }
  }
  return {args:detailPick(args,[]),result:detailPick(result,[])}
 }

 async function publishToolDetail(id:string,name:string,args:Fields,details:unknown,access:Registration|undefined,cancellation?:AbortSignal){
  if(!wrapped||!access)return
  const raw=detailObject(details)
  if(!raw||raw.ok===false||raw.error)return
  if(access.binding.readOnly||!access.binding.sessionId)return
  try{
   const timeout=AbortSignal.timeout(1000)
   const signal=cancellation?AbortSignal.any([cancellation,timeout]):timeout
   const response=await send(access.broker,'/api/tool-detail',{tool:'omp',id,name,...toolDetailPayload(name,args,raw)},signal,access)
   await response.body?.cancel().catch(()=>{})
  }catch{}
 }

 function toolRenderers(label:string,call:Renderer,result:Renderer){
  return {
   renderCall:(args:Fields={})=>call(args),
   renderResult:(response:ToolResult)=>{
    const d=resultFields(response)
    if(!d||response.isError||d.ok===false||d.error){
     const text=response.content?.[0]?.text?.trim()
     const reason=preview(d?.error)||(!text?.startsWith('{')&&!text?.startsWith('[')&&preview(text))
     return toolLine(label,reason||'failed')
    }
    return result(d)
   },
  }
 }

 function workerName({worker_id,question_id,worker,name}:Fields):string{
  const source=worker??(worker_id?undefined:questionWorkers.get(question_id))
  const id=worker_id||source?.id
  return name||source?.name||(id&&workers.find(w=>w.id===id)?.name)||id||'Worker'
 }

 function confirmation(args:Fields,details:Fields){
  return {name:workerName(args),close:args.close,...details}
 }

 function workerRenderers(call:WorkerRenderer,result:WorkerRenderer){
  return {
   renderCall:(args:Fields={})=>call(workerName(args),args),
   renderResult:(response:ToolResult)=>{
    const details=resultFields(response)
    if(!details)return component(response.content?.[0]?.text??'Worker · failed')
    const name=workerName(details)
    if(response.isError||details.ok===false||details.error&&!details.status)return toolLine(name,details.error??'failed')
    return result(name,details)
   },
  }
 }

 type Execute=(args:Record<string,any>,ctx:Context,request:Request,signal?:AbortSignal,input?:AbortSignal)=>Promise<any>
 function register(name:string,label:string,description:string,parameters:unknown,execute:Execute,renderers={},describe?:(args:Fields,details:Fields)=>Fields){
  pi.registerTool({
   name,label,description,parameters,loadMode:'essential',...renderers,
   async execute(id:string,args:Record<string,any>,signal:AbortSignal|undefined,onUpdate:Update|undefined,ctx:Context){
    if(isSubagentContext(ctx))throw new Error('Tern orchestration requires the main omp session')
    const session=active
    if((ctx.sessionManager||wrappedConnection)&&!session)throw new Error('Tern orchestration session is not active')
    if(ctx.sessionManager&&session?.sessionId!==sessionIdentity(ctx))throw new Error('Tern orchestration session changed')
    const cancellation=session?(signal?AbortSignal.any([signal,session.signal]):session.signal):signal
    cancellation?.throwIfAborted()
    const auto=name==='remote_exec'&&args.background===undefined
    const source=auto||name==='remote_job'&&args.action==='wait'?waitInputFor(ctx):undefined
    const input=source?.controller.signal
    const access=await session?.authorize(cancellation!)
    cancellation?.throwIfAborted()
    if(ctx.sessionManager&&session?.sessionId!==sessionIdentity(ctx))throw new Error('Tern orchestration session changed')
    const details=await execute(args,ctx,(path,payload,signal)=>{
     const update=path.startsWith('/api/remote/')&&typeof onUpdate==='function'?onUpdate:undefined
     if(!auto||!source||!input||input.aborted)return api(path,payload,signal,access,update)
     const sessionId=access?.binding.sessionId
     if(!sessionId||access?.binding.readOnly)return api(path,payload,signal,access,update,true)
     let ready=false
     let pending:Promise<unknown>|undefined
     const release=()=>api('/api/remote/interrupt',{sessionId},AbortSignal.timeout(1500),access).catch(()=>{})
     const interrupt=()=>{pending=source.interrupt??=release()}
     return api(path,payload,signal,access,partial=>{
      if(!ready){
       ready=true
       if(input.aborted)pending=release()
       else input.addEventListener('abort',interrupt,{once:true})
      }
      update?.(partial)
     },true).finally(()=>{
      input.removeEventListener('abort',interrupt)
      return pending
     })
    },cancellation,input)
    cancellation?.throwIfAborted()
    if(wrapped)await publishToolDetail(id,name,args,details,access,cancellation)
    cancellation?.throwIfAborted()
    return {content:[{type:'text',text:JSON.stringify(details)}],details:describe?describe(args,details):details}
   },
  })
 }

 function catalogRows(value:unknown):Fields[]{
  return Array.isArray(value)?value.filter(row=>row&&typeof row==='object'&&!Array.isArray(row)):[]
 }

 register('list_agents','List agents','List external Tern ACP agents, models, efforts, this conversation’s workers, and other live peer sessions. Filter by agent for its full catalog. Continue with next_offset. If catalog_status is refreshing, read again without refresh. Not needed for native subagents.',object({
  refresh:optional(Type.Boolean({description:'Probe ready ACP agents for their current catalog.'})),
  agent:optional(text('ACP agent ID to list or probe, including model variants')),offset,
 }), async(args,_ctx,request,signal)=>{
  const params=new URLSearchParams(scope)
  if(args.refresh===true)params.set('refresh','1')
  if(args.agent)params.set('agent',args.agent)
  if(args.offset!==undefined)params.set('offset',String(args.offset))
  const deadline=AbortSignal.timeout(args.refresh===true?7000:3000)
  const started=performance.now()
  try{
   return await request('/api/agents?'+params,undefined,signal?AbortSignal.any([signal,deadline]):deadline)
  }catch(error){
   if(deadline.aborted)throw new Error(`list_agents: broker timed out after ${Math.round(performance.now()-started)}ms`)
   throw error
  }
 },toolRenderers('List agents',
  args=>toolLine('List agents',args.agent,args.refresh?'refresh':undefined),
  d=>{
   const ready=catalogRows(d.available_agents).filter(agent=>agent.ready)
   const sessions=catalogRows(d.sessions).length
   const names=ready.map(agent=>agent.name||agent.id).filter(name=>typeof name==='string'&&name).join(', ')
   return toolLine('List agents',ready.length+' ready',sessions?quantity(sessions,'peer session'):undefined,preview(names))
  },
 ))

 register('delegate_task','Delegate task','Delegate asynchronously to an external Tern ACP agent and return immediately so the user can keep chatting. Completions wake this chat automatically. Prefer native subagents when available, unless the user asks for a specific external agent or provider, a model not offered natively, or Tern orchestration.',object({
  task,name:optional(text('Short CamelCase worker name (<=32 characters). Auto-generated if omitted.')),agent:optional(text('Tern ACP agent ID')),
  model:optional(text('Model advertised by list_agents')),effort:optional(text('Reasoning effort advertised by list_agents')),
  isolation:optional(choice(['current','worktree'],'Run in the current directory or an isolated git worktree.')),
  client_request_id:optional(text('Idempotency key for safe retries')),
 }), async(args,ctx,request,signal)=>{
  const {task,name,agent,model,effort,isolation,client_request_id}=args
  const result=await request('/api/delegate?worker=1',{task,name,agent,model,effort,isolation,client_request_id,...scope,cwd:ctx.cwd||process.cwd()},signal)
  return {...result,next:'End your turn so the user can keep chatting. Completion will wake this chat automatically.'}
 },{
  renderCall:(args:Record<string,any>={})=>component(workerLabel({
   name:oneLine(args.name??'Worker',48),agent:args.agent??'auto',model:args.model,status:'delegating',
  })),
  renderResult:(result:{details?:{worker_id?:string;worker?:Worker};content?:{text?:string}[]})=>{
   const {worker_id,worker}=result.details??{}
   if(wrapped&&worker_id)return component(`delegate_task worker_id=${worker_id}`)
   return component(worker?workerLabel(worker):result.content?.[0]?.text??'Delegating worker')
  },
 })

 register('send_to_worker','Send to worker','Continue existing workers in any state (running, done, or closed), reusing their sessions and context. Prefer this for follow-ups, review fixes, or debug iterations. Provide exactly one of worker_id or worker_ids to send the same task to multiple workers.',object({
  worker_id:optional(workerId),worker_ids:optional(Type.Array(workerId,{description:'Worker IDs for a shared follow-up. Repeated IDs receive the task once.',minItems:1})),
  task,mode:optional(choice(['queue','steer','steer_after_tool','interrupt'],'Queue a follow-up, steer mid-turn, steer after running tools finish, or interrupt immediately.')),
 }), (args,_ctx,request,signal)=>{
  const {worker_id,worker_ids,task,mode}=args
  if((worker_id===undefined)===(worker_ids===undefined))throw new Error('Provide exactly one of worker_id or worker_ids')
  if(worker_ids===undefined){
   if(typeof worker_id!=='string'||!worker_id.trim())throw new Error('worker_id must be a nonempty string')
   return request(target(args,'followup'),args,signal)
  }
  if(!Array.isArray(worker_ids)||!worker_ids.length||worker_ids.some(id=>typeof id!=='string'||!id.trim()))
   throw new Error('worker_ids must be a nonempty array of nonempty worker IDs')
  return request('/api/workers/followup',{worker_ids,task,mode},signal)
 },workerRenderers(
  (name,args)=>toolLine('Send to '+(Array.isArray(args.worker_ids)?quantity(new Set(args.worker_ids).size,'worker'):name),args.mode,preview(args.task)),
  (name,d)=>{
   if(!Array.isArray(d.results))return toolLine(name,d.delivery??d.status,d.steer_fallback?'steer fallback':undefined)
   const lines=catalogRows(d.results).map(row=>`${workerName(row)} · ${row.error?'error: '+row.error:row.delivery}${row.steer_fallback?' · steer fallback':''}`)
   return block(lines,true,lines.length)
  },
 ))

 const reply:Execute=(args,_ctx,request,signal)=>request(target(args,'reply'),args,signal)
 const replyRenderers=(call:string,result:string)=>workerRenderers(
  (name,args)=>toolLine(call+' '+name,preview(args.answer)),
  (name,d)=>toolLine(result+' '+name,d.status,preview(d.answer)),
 )
 register('reply_to_worker','Reply to worker','Answer a question from a worker.',object(question),reply,replyRenderers('Reply to','Replied to'),confirmation)

 register('read_worker','Read worker','Read the summary, transcript, or tool history of a worker. Summary view pages widget references via offset.',object({
  worker_id:workerId,view:optional(choice(['summary','transcript','tools'],'Worker output to read.')),offset:readOffset,
 }), (args,_ctx,request,signal)=>request(target(args,'read')+'?'+query({
  view:args.view??'summary',offset:String(args.offset??0),
 }),undefined,signal),workerRenderers(
  (name,args)=>toolLine('Read '+name,args.view??'summary',args.offset>0?'offset '+args.offset:undefined),
  (name,d)=>{
   const count=d.tool_count??(d.view==='tools'?d.total??d.tools?.length:undefined)
   return toolLine(name,d.view??'summary',d.status,count!=null?toolCount(count):undefined,
    d.total_chars!=null?d.total_chars+' chars':undefined,d.has_more?'more available':undefined,preview(d.summary??d.error))
  },
 ))

 register('stop_worker','Stop worker','Cancel the active turn or close the worker process.',object({
  worker_id:workerId,close:optional(Type.Boolean({description:'Close the worker process.'})),
 }), (args,_ctx,request,signal)=>request(target(args,'stop'),{close:args.close},signal),workerRenderers(
  (name,args)=>toolLine((args.close?'Close ':'Stop ')+name),
  (name,d)=>toolLine(name,d.status??(d.close?'closed':'stopped')),
 ),confirmation)

 function handoffTitle(d:Fields){
  const target=modelLabel(d.model,d.effort)||d.target_agent||d.agent
  return target?'Hand off '+target:'Hand off'
 }

 register('handoff_session','Hand off session','Open a new Tern agent session with this chat’s context and optionally transfer workers.',object({
  agent:text('Target Tern agent, including omp'),
  model:optional(text('Target model ID')),effort:optional(text('Target reasoning effort')),
  placement:optional(choice(['tab','split'],'Open the target in a tab or split.')),
  brief:optional(text('Concise notes to include before the transcript')),next_step:optional(text('What the target should do next')),
  transfer_workers:optional(Type.Boolean({description:'Move active and recent workers to the new pane. Defaults to true.'})),
 }), (args,ctx,request,signal)=>request('/api/handoff',{...args,mode:undefined,...scope,cwd:ctx.cwd||process.cwd(),source_agent:'omp'},signal),toolRenderers('Hand off',
  args=>toolLine(handoffTitle(args),args.placement??'tab',preview(args.next_step||args.brief)),
  d=>{
   const workers=Array.isArray(d.workers_transferred)?d.workers_transferred.length:d.workers_transferred
   return toolLine(handoffTitle(d),quantity(d.turns_included??d.total_turns??d.turns,'turn'),
    workers?quantity(workers,'worker'):undefined,d.placement??'tab')
  },
 ))

 const readTitle=(d:Fields)=>d.handoff_id?'Read handoff '+d.handoff_id:'Read handoff'
 register('read_handoff','Read handoff','Read a page of a saved handoff transcript.',object({
  handoff_id:text('Handoff ID from the Tern Handoff header'),offset,
 }), (args,_ctx,request,signal)=>request('/api/handoffs/'+encodeURIComponent(args.handoff_id)+'/read?'+query({
  offset:String(args.offset??0),
 }),undefined,signal),toolRenderers('Read handoff',
  args=>toolLine(readTitle(args),args.offset>0?'offset '+args.offset:undefined),
  d=>toolLine(readTitle(d),quantity(d.total_chars??d.text?.length,'char'),d.has_more?'more available':undefined),
 ))

 register('render_widget','Render widget','Render a native Tern widget (chart, table, stats, doc, media, carousel, view) or self-contained HTML for agent feedback, file-free interaction or a side panel. To reuse an existing widget without duplicating it, pass kind "reference" and its widget_id (title not required). Prefer standalone iframe lines for existing pages, Markdown images or fenced SVG for static visuals.',object({
  kind:choice(['html','chart','table','stats','carousel','doc','media','view','reference'],'Widget kind, or "reference" to show an existing widget by widget_id.'),
  title:optional(Type.String({description:'Short widget title (required unless kind is "reference")',minLength:1,maxLength:200})),
  summary:optional(Type.String({description:'Brief text alternative',maxLength:500})),
  placement:optional(Type.Union(['auto','inline','side'].map(value=>Type.Literal(value)),{default:'auto'})),
  height:optional(Type.Integer({minimum:120,maximum:500,description:'Inline HTML height in pixels (default 360).'})),
  html:optional(text('For html, supply self-contained HTML/CSS/JS using Tern theme variables. Use window.ternWidget.send(event, data) for feedback.')),
  spec:optional(Type.String({description:'JSON-encoded spec object for native widgets: chart {"kind":"bars"|"spark"|"line"|"area"|"donut" with "series", "scatter" with "points", "heatmap" with "cells"}, table {"cols","rows"}, stats {"items"}, carousel {"slides"}, doc {"text"}, media {"path"}, or TSP view {"k","p","c"}.'})),
  widget_id:optional(Type.String({description:'Existing widget id to reference when kind is "reference"',pattern:'^a_[0-9a-f]{16}$'})),
 },{anyOf:[
  {properties:{kind:{const:'reference'}},required:['widget_id']},
  {properties:{kind:{enum:['html','chart','table','stats','carousel','doc','media','view']}},required:['title']},
 ]}), (args,_ctx,request,signal)=>request('/api/widgets',args.kind==='reference'
  ?{kind:'reference',widget_id:args.widget_id,placement:args.placement,...scope}
  :{...args,...scope},signal),toolRenderers('Render widget',
  args=>toolLine('Render '+(args.kind||'widget'),preview(args.title),preview(args.summary)),
  d=>toolLine('Render '+(d.kind||'widget'),preview(d.title),d.placement==='side'&&!d.inline?'side':undefined,
   wrapped&&d.widget_id?'widget_id='+d.widget_id:undefined),
 ))

 function messageTitle(d:Fields){
  const target=typeof d.to==='string'?d.to:d.to?.name
  return (d.reply_to||d.hop>1?'Replied to ':'Sent to ')+(target||'peer')
 }

 register('message_session','Message session','Send an asynchronous message or reply to another live Tern orchestrator session (listed in list_agents sessions). Delivers when the target tab is idle; replies wake this chat automatically.',object({
  to:optional(text('Target peer session coordinator_id, folder name (e.g. renodx-pr), or cwd from list_agents sessions. Optional when reply_to is set.')),
  message:text('Concise question, answer, or context to send to the peer session'),
  reply_to:optional(text('Optional peer message ID (msg_...) you are replying to')),
  client_request_id:optional(text('Optional idempotency key for safe retries')),
 }), (args,_ctx,request,signal)=>request('/api/sessions/message',args,signal),toolRenderers('Message session',
  args=>toolLine(messageTitle(args),preview(args.message)),
  d=>toolLine(messageTitle(d),modelLabel(d.to?.model),'queued'),
 ))

 function annotationLine(d:Fields){
  if(d.action==='clear'||d.cleared!=null){
   const target=d.cleared??d.id??'all'
   return toolLine('Clear annotations',target==='all'?'all':'1 pin')
  }
  const pins:Fields[]=Array.isArray(d.pins)?d.pins:d.badge||d.quote?[d]:[]
  const badges=Array.isArray(d.badges)?d.badges:pins.map(pin=>pin?.badge)
  const count=d.count??d.ids?.length??(pins.length||badges.length||undefined)
  return toolLine('Annotate chat',quantity(count,'pin'),preview(badges.filter(Boolean).join(', ')))
 }

 const pinFields={
  quote:Type.String({description:'Exact passage in the chat',minLength:1,maxLength:400}),
  badge:Type.String({description:'Short visible label',minLength:1,maxLength:32}),
  note:Type.String({description:'Review note shown on click',minLength:1,maxLength:600}),
  id:optional(Type.String({description:'Pin ID to add, update or clear',pattern:'^[A-Za-z0-9_.:-]{1,64}$',minLength:1,maxLength:64})),
  tone:optional(choice(['error','warning','info','success','accent'],'Badge tone, defaults to warning')),
  look:optional(choice(['underline','highlight'],'Passage style, defaults to underline')),
 }
 register('annotate_chat','Annotate chat','Add review pins to this chat using quote, badge and note or a pins array. Use action clear with an id to remove one pin or omit id to clear all.',object({
  action:optional(choice(['add','clear'],'Add or clear pins')),
  pins:optional(Type.Array(object(pinFields),{minItems:1,maxItems:8})),
  ...pinFields,quote:optional(pinFields.quote),badge:optional(pinFields.badge),note:optional(pinFields.note),
 }), (args,_ctx,request,signal)=>request('/api/annotations',args,signal),toolRenderers('Annotate chat',annotationLine,annotationLine))

 function block(lines:string[],compact:boolean,limit=160){
  const shown=lines.slice(0,limit)
  return {
   render(width?:number){
    const size=Number.isFinite(width)&&width&&width>0?Math.max(16,Math.floor(width)):160
    return shown.map(line=>oneLine(line,size))
   },
   invalidate(){},
   isTranscriptBlockCompact:()=>compact,
  }
 }

 function expandedLines(summary:string,lines:string[],expanded:boolean|undefined,limit=32){
  return expanded?block(lines,false,limit):component(summary)
 }

 function hostName(host:Fields){
  return String(host.name??(host.id!=null?'host '+host.id:'host'))
 }

 function hostInfo(host:Fields){
  const info=detailObject(host.info)
  if(!info)return undefined
  const entries=Object.entries(info).filter(([key])=>!/^(?:env|environment|receiver_id)$/i.test(key))
  return entries.length?Object.fromEntries(entries):undefined
 }

 function hostSummary(host:Fields){
  const rtt=typeof host.rtt_ms==='number'?host.rtt_ms+'ms':undefined
  const enabled=host.enabled===false?'disabled':host.enabled===true?'enabled':undefined
  return [hostName(host),host.state??'unknown',host.kind,rtt,enabled,host.compatible===false?'incompatible':undefined].filter(Boolean).join(' · ')
 }

 function hostExpanded(host:Fields){
  const info=hostInfo(host)
  const parts=[hostSummary(host)]
  if(host.error)parts.push('error: '+host.error)
  if(typeof host.workspace==='string'&&host.workspace)parts.push('workspace: '+host.workspace)
  if(info&&Object.keys(info).length){
   const pairs=Object.entries(info).map(([key,value])=>key+': '+(typeof value==='string'?value:JSON.stringify(value)))
   parts.push(pairs.join(' · '))
  }
  return parts.join(' · ')
 }

 function bytesLabel(bytes:number){
  if(bytes<1024)return bytes+' B'
  if(bytes<1024*1024)return (bytes/1024).toFixed(1).replace(/\.0$/,'')+' KB'
  return (bytes/1024/1024).toFixed(1).replace(/\.0$/,'')+' MB'
 }

 function outputLines(text:unknown,limit=16*1024){
  if(typeof text!=='string'||!text)return []
  const {text:shown,clipped}=clipBytes(text,limit)
  const lines=shown.split(/\r?\n/).filter(line=>line.trim())
  if(clipped)lines.push('… output truncated; use remote_job({action:"output"}) for more')
  return lines
 }

 function jobState(job:Fields){
  if(job.state==='awaiting_approval')return 'awaiting approval'
  if(job.state==='unknown')return 'unknown (disconnected)'
  return job.state??'unknown'
 }

 const settledStates:Record<string,true>={done:true,failed:true,cancelled:true,timed_out:true}

 function jobLines(job:Fields){
  const lines=['job: '+(job.job_id??'?')+' · host: '+(job.host??'?')]
  if(Array.isArray(job.argv))lines.push('argv: '+job.argv.join(' '))
  if(job.cwd)lines.push('cwd: '+job.cwd)
  const timing=settledStates[job.state]&&typeof job.startedAt==='number'&&typeof job.endedAt==='number'?' · '+elapsed(job.endedAt-job.startedAt):''
  lines.push('state: '+jobState(job)+(job.exitCode!=null?' · exit '+job.exitCode:'')+timing)
  if(job.error)lines.push('error: '+job.error)
  if(job.stdout)lines.push('stdout:',...outputLines(job.stdout))
  if(job.stderr)lines.push('stderr:',...outputLines(job.stderr))
  return lines
 }

 function jobSummary(job:Fields,label='Job'){
  const parts=[label,job.job_id,job.host,jobState(job)]
  if(job.exitCode!=null)parts.push('exit '+job.exitCode)
  if(job.error)parts.push(preview(job.error))
  return parts.filter(Boolean).join(' · ')
 }

 register('list_hosts','List hosts','List this controller and connected Tern hosts. Remote hosts must enable remote access locally (Orchestration: Remote jobs…); details include enabled state, returned workspace root (which may map to an existing checkout), and system info, with optional toolchains to probe.',object({
  details:optional(Type.Boolean({description:'Include enabled state, returned workspace path, and system info for remote hosts'})),
  toolchains:optional(Type.Array(Type.String({description:'Toolchain name to probe.'}),{description:'Optional toolchain names to probe on hosts with details'})),
 }), (args,_ctx,request,signal)=>request('/api/remote/list_hosts',args,signal),{
  renderCall:(args:Fields={})=>toolLine('List hosts',args.details?'details':undefined,
   Array.isArray(args.toolchains)&&args.toolchains.length?args.toolchains.join(', '):undefined),
  renderResult:(response:ToolResult,options?:{expanded?:boolean})=>{
   const d=resultFields(response)
   if(stages.has(d?.progress))return component(response.content?.[0]?.text??'')
   if(!d||response.isError||d.ok===false||d.error){
    const text=response.content?.[0]?.text?.trim()
    const reason=preview(d?.error)||(!text?.startsWith('{')&&!text?.startsWith('[')&&preview(text))
    return toolLine('List hosts',reason||'failed')
   }
   const hosts=Array.isArray(d.hosts)?d.hosts.filter(host=>host&&typeof host==='object') as Fields[]:[]
   const summary=toolLine('List hosts',hosts.length?quantity(hosts.length,'host'):'no hosts',
    preview(hosts.slice(0,3).map(host=>hostName(host)+' '+(host.state??'unknown')).join(', ')))
   return expandedLines(summary.render()[0],hosts.length?hosts.map(hostExpanded):['No remote hosts'],options?.expanded,24)
  },
 })

 const remoteExecCall=(args:Fields={})=>toolLine('Run on '+(args.host||'host'),
  preview(Array.isArray(args.argv)?args.argv.join(' '):undefined),args.background===undefined?'auto':args.background?'background':'foreground')

 register('remote_exec','Run remote command','Run argv without a shell in an absolute cwd under the connected host’s workspace. The host must enable remote access; commands run with its user privileges and are not sandboxed. Never put secrets in env. By default, return quick results inline or a job id when approval is needed, user input arrives or the wait ends (up to 60 seconds). For pending jobs, continue other work or end your turn; completion wakes this chat once.',object({
  host:Type.String({description:'Connected remote host name from list_hosts',minLength:1}),
  argv:Type.Array(Type.String({description:'Command argument.'}),{minItems:1,description:'Command and arguments to execute without a shell'}),
  cwd:Type.String({description:'Absolute working directory on the host, inside its returned workspace root, which may map to an existing checkout',minLength:1}),
  timeout_ms:optional(Type.Integer({minimum:1,description:'Process timeout in milliseconds, excluding connection and approval.'})),
  background:optional(Type.Boolean({description:'Omit for automatic mode. Set true to get a job id immediately or false to wait for completion or unknown status.'})),
  client_request_id:optional(Type.String({description:'Idempotency key for safe retries'})),
  env:optional(object({},{additionalProperties:Type.String(),description:'Per-process string overrides shown as JSON for approval. Do not pass secrets.'})),
 }), (args,_ctx,request,signal)=>request('/api/remote/remote_exec',args.background===undefined?{...args,background:true}:args,signal),{
  renderCall:remoteExecCall,
  renderResult:(response:ToolResult,options?:{expanded?:boolean})=>{
   const d=resultFields(response)
   if(stages.has(d?.progress))return component(response.content?.[0]?.text??'')
   if(!d||response.isError||d.ok===false||d.error&&!d.state){
    const text=response.content?.[0]?.text?.trim()
    const reason=preview(d?.error)||(!text?.startsWith('{')&&!text?.startsWith('[')&&preview(text))
    return toolLine('Run on '+(d?.host||'host'),reason||'failed')
   }
   const summary=toolLine('Run on '+(d.host||'host'),jobState(d),settledStates[d.state]?undefined:d.job_id,
    d.exitCode!=null?'exit '+d.exitCode:undefined,preview(d.error||d.stderr||d.stdout))
   const lines=jobLines(d)
   return expandedLines(summary.render()[0],lines,options?.expanded,Math.max(32,lines.length))
  },
 })

 function remoteJobAction(args:Fields){
  const action=args.action??'status'
  if(action==='list')return toolLine('List jobs')
  const job=args.job_id||'job'
  if(action==='output')return toolLine('Output '+job,args.stream,args.offset>0?'offset '+args.offset:undefined)
  if(action==='cancel')return toolLine('Cancel '+job)
  if(action==='wait')return toolLine('Wait for '+job)
  return toolLine('Status '+job)
 }

 function remoteJobOutput(d:Fields,expanded:boolean|undefined){
  const dropped=typeof d.dropped_bytes==='number'&&Number.isFinite(d.dropped_bytes)&&d.dropped_bytes>0?d.dropped_bytes:undefined
  const truncated=d.truncated===true||dropped!==undefined
  const summary=toolLine('Output '+(d.job_id||'job'),d.host,d.stream,d.has_more?'more available':undefined,
   truncated?(dropped!==undefined?'truncated · '+bytesLabel(dropped):'truncated'):undefined,preview(d.text)||'empty')
  const lines=['job: '+(d.job_id??'?')+' · host: '+(d.host??'?'),'stream: '+(d.stream??'stdout')+' · offset '+(d.offset??0)+'..'+(d.next_offset??0)]
  const text=typeof d.text==='string'?d.text:''
  const shown=outputLines(text)
  lines.push(...(shown.length?shown:['(no output)']))
  if(truncated)lines.push('truncated: true'+(dropped!==undefined?' · dropped_bytes: '+dropped:''))
  if(d.has_more)lines.push('more available — call remote_job({action:"output",job_id:"'+(d.job_id??'')+'",offset:'+(d.next_offset??0)+(d.stream?',stream:"'+d.stream+'"':'')+'})')
  return expandedLines(summary.render()[0],lines,expanded,Math.max(28,lines.length))
 }

 function waitInputFor(ctx:Context){
  if(!waitInput||waitInput.controller.signal.aborted&&!ctx.hasPendingMessages?.())waitInput={controller:new AbortController()}
  return waitInput
 }

 async function remoteJob(args:Fields,_ctx:Context,request:Request,signal?:AbortSignal,input?:AbortSignal){
  const path='/api/remote/remote_job'
  if(!input)return request(path,args,signal)
  const observer=signal?AbortSignal.any([signal,input]):input
  try{
   observer.throwIfAborted()
   return await request(path,args,observer)
  }catch(error){
   signal?.throwIfAborted()
   if(!input.aborted||error!==input.reason&&!(error instanceof Error&&error.name==='AbortError'))throw error
   return {job_id:args.job_id,wait_interrupted:true,note:'User input interrupted the wait. The remote job was not cancelled.'}
  }
 }

 register('remote_job','Remote job','List, inspect or cancel remote jobs. Status includes output previews; use output to page stdout or stderr by byte offset. Only if blocked, use wait with job_id instead of native wait. Cancelling the wait leaves the job running. A terminal status, wait or cancel result consumes the pending wake.',object({
  action:choice(['list','status','wait','output','cancel'],'Operation to perform'),
  job_id:optional(Type.String({description:'Remote job id (rj_...) for status, wait, output, or cancel'})),
  offset:optional(Type.Integer({minimum:0,description:'Byte offset for the output action'})),
  stream:optional(choice(['stdout','stderr'],'Output stream for the output action')),
 }), remoteJob,{
  renderCall:(args:Fields={})=>remoteJobAction(args),
  renderResult:(response:ToolResult,options?:{expanded?:boolean})=>{
   const d=resultFields(response)
   if(stages.has(d?.progress))return component(response.content?.[0]?.text??'')
   if(!d||response.isError||d.ok===false||d.error&&!d.state){
    const text=response.content?.[0]?.text?.trim()
    const reason=preview(d?.error)||(!text?.startsWith('{')&&!text?.startsWith('[')&&preview(text))
    return toolLine('Remote job',reason||'failed')
   }
   if(d.wait_interrupted)return toolLine('Wait interrupted',d.job_id,'Remote job not cancelled')
   if(Array.isArray(d.jobs)){
    const jobs=d.jobs.filter(job=>job&&typeof job==='object') as Fields[]
    const summary=toolLine('List jobs',jobs.length?quantity(jobs.length,'job'):'no jobs',
     preview(jobs.slice(0,3).map(job=>(job.host??'host')+' '+jobState(job)).join(', ')))
    const lines=jobs.length?jobs.map(job=>jobSummary(job)):['No remote jobs']
    return expandedLines(summary.render()[0],lines,options?.expanded,24)
   }
   if(typeof d.text==='string'||d.next_offset!==undefined||d.has_more!==undefined)return remoteJobOutput(d,options?.expanded)
   const summary=toolLine('Job '+(d.job_id||'job'),d.host,jobState(d),d.exitCode!=null?'exit '+d.exitCode:undefined,preview(d.error))
   const lines=jobLines(d)
   return expandedLines(summary.render()[0],lines,options?.expanded,Math.max(32,lines.length))
  },
 })

 function transferEnd(end:unknown){
  const value=detailObject(end)
  return value&&(value.host||value.path)?(value.host??'local')+':'+(value.folder?value.folder+'/':'')+(value.path??''):'?'
 }

 const transferHost=Type.String({description:'Host alias from list_hosts: "local" for this controller or a connected remote host name',minLength:1})
 register('remote_transfer','Transfer','Transfer one file with digest verification (default) or send local Git content to a connected remote host. Use absolute paths. Local paths stay inside the controller project. File uploads can target any writable absolute path on the receiver, or set destination.folder to downloads, desktop or documents and destination.path to one filename. Remote download sources and Git destinations stay inside the returned remote workspace; revision and snapshot require a fresh subdirectory. Set overwrite:true to replace a file. Scoped permission covers remote replacement; local replacement always requires separate confirmation.',object({
  source:object({
   host:transferHost,
   path:Type.String({description:'Absolute path inside the local project or remote workspace',minLength:1}),
  }),
  destination:object({
   host:transferHost,
   path:Type.String({description:'Absolute destination path, or one filename with folder (no separators, colon, control characters, "." or "..")',minLength:1}),
   folder:optional(choice(['downloads','desktop','documents',''],'Remote file uploads only. Use the receiver’s named folder; an empty string means omitted.')),
  }),
  strategy:optional(choice(['file','existing','revision','snapshot'],'Transfer strategy')),
  revision:optional(Type.String({description:'Commit or revision for existing and revision strategies'})),
  untracked:optional(Type.Array(Type.String({description:'Untracked path.'}),{description:'Selected untracked files to include in a snapshot'})),
  overwrite:optional(Type.Boolean({description:'Explicitly allow replacing an existing destination file. Remote upload overwrites are covered by scoped permission; download overwrites are always separately confirmed.',default:false})),
 }), (args,_ctx,request,signal)=>request('/api/remote/remote_transfer',args,signal),{
  renderCall:(args:Fields={})=>toolLine('Transfer',transferEnd(args.source)+' → '+transferEnd(args.destination),
   args.strategy??'file',Array.isArray(args.untracked)&&args.untracked.length?quantity(args.untracked.length,'untracked'):undefined),
  renderResult:(response:ToolResult,options?:{expanded?:boolean})=>{
   const d=resultFields(response)
   if(stages.has(d?.progress))return component(response.content?.[0]?.text??'')
   if(!d||response.isError||d.ok===false||d.error){
    const text=response.content?.[0]?.text?.trim()
    const reason=preview(d?.error)||(!text?.startsWith('{')&&!text?.startsWith('[')&&preview(text))
    return toolLine('Transfer',reason||'failed')
   }
   const files=typeof d.files==='number'?d.files:Array.isArray(d.files)?d.files.length:undefined
   const summary=toolLine('Transfer to '+(d.host||'host'),d.strategy,
    typeof d.bytes==='number'?bytesLabel(d.bytes):undefined,
    files?quantity(files,'file'):undefined,preview(d.path))
   const lines=[
    'host: '+(d.host??'?'),
    'transfer: '+(d.transfer_id??'?'),
    'path: '+(d.path??'?'),
    'strategy: '+(d.strategy??'file')+(d.revision?' · revision '+d.revision:''),
    typeof d.bytes==='number'?'bytes: '+d.bytes+' ('+bytesLabel(d.bytes)+')':undefined,
    d.sha256?'sha256: '+d.sha256:undefined,
    ...(typeof d.files==='number'?['files: '+d.files]:
     Array.isArray(d.files)&&d.files.length?['files:',...d.files.slice(0,12).map(file=>'  '+file),...(d.files.length>12?['  … '+(d.files.length-12)+' more']:[])]:[]),
   ].filter((line):line is string=>typeof line==='string')
   return expandedLines(summary.render()[0],lines,options?.expanded)
  },
 })

 const delivered=new Set<string>()

 function remoteReceipt(content:string){
  const match=content.match(/^\[Remote job (\S+) (\w+) on ([^\]]+)\]\s*/)
  if(!match)return component(content,1200)
  const [,job_id,state,host]=match
  const summary=content.slice(match[0].length).trim()
  const icon=state==='done'?'✓':state==='failed'||state==='timed_out'?'▲':state==='cancelled'?'■':'•'
  return component([icon+' Remote job '+job_id,state,host].join(' · ')+(summary?' — '+summary:''),1200)
 }

 pi.registerMessageRenderer(receiptType,(message:{content:string;details?:Receipt|{receipts:Receipt[]}})=>{
  const {content}=message
  const details=message.details
  if(details&&'receipts'in details){
   const receipts=Array.isArray(details.receipts)?details.receipts.filter((receipt):receipt is Receipt=>!!receipt&&typeof receipt==='object'&&typeof receipt.wake?.text==='string'):[]
   if(receipts.length){
    if(wrapped)return wrappedReceiptBatch(receipts.map(receipt=>receipt.wake.text))
    const lines=receipts.flatMap(receipt=>workerReceipt(receipt.wake.text,receipt.worker).render())
    return {render:()=>lines,invalidate(){},isTranscriptBlockCompact:()=>true}
   }
  }
  const worker=details&&!('receipts'in details)?details.worker:undefined
  if(wrapped&&/^(?:Worker w_[a-f0-9]+ |Peer message msg_[a-f0-9]+ |\[Remote job )/.test(content)){
   return wrappedReceipt(content)
  }
  if(!wrapped&&content.startsWith('Peer message msg_')){
   return component(peerLine(content),1200)
  }
  if(!wrapped&&content.startsWith('[Remote job '))return remoteReceipt(content)
  if(!content.startsWith('Worker w_'))return component(content,1200)
  return workerReceipt(content,worker)
 })
 pi.registerCommand('workers',{
  description:'Show current Tern workers',
  handler(_args:string,ctx:Context){
   const lines=currentWorkers(workers).map(worker=>oneLine(
    workerLabel(worker)+' · '+toolCount(worker.toolCount)+(worker.summary?' — '+worker.summary:''),
   ))
   ctx.ui.notify(lines.join('\n')||'No Tern workers in this pane.','info')
  },
 })

 function reportModel(model:string|undefined,ctx?:Context){
  if(ctx?.agent?.kind==='sub')return
  const next=(model??contextModel(ctx))?.trim()||undefined
  if(!next||next===lastReportedModel)return
  if(active&&ctx?.sessionManager&&active.ctx.sessionManager!==ctx.sessionManager)return
  const access=registration
  if(access?.binding.readOnly)return
  const broker=access?.broker??readBroker(brokerPath)
  if(!broker)return
  lastReportedModel=next
  void api('/api/panes/'+encodeURIComponent(pane)+'/model',{model:next},AbortSignal.timeout(1500),access).catch(()=>{
   if(lastReportedModel===next)lastReportedModel=undefined
  })
 }

 function startSession(_event:unknown,ctx:Context){
  if(ctx.agent?.kind==='sub')return
  const managed=!!ctx.sessionManager||!!wrappedConnection
  const sessionId=sessionIdentity(ctx)
  if(managed&&active&&active.ctx.sessionManager===ctx.sessionManager&&active.sessionId===sessionId)return
  active?.stop()
  waitInput=undefined
  lastReportedModel=undefined
  const controller=new AbortController()
  const {signal}=controller
  const pending=new Map<string,Receipt>()
  const completions=new Map<string,Receipt>()
  const asking=new Map<string,Receipt>()
  const unacknowledged=new Map<string,Wake>()
  let access:Registration|undefined
  let attempt:Promise<Registration>|undefined
  let flushTimer:ReturnType<typeof setTimeout>|undefined
  let completionTimer:ReturnType<typeof setTimeout>|undefined
  let questionTimer:ReturnType<typeof setTimeout>|undefined
  let submission=Promise.resolve()

  function currentSession(){
   return !signal.aborted&&(!managed||sessionIdentity(ctx)===sessionId)
  }

  function registerWith(broker:BrokerInfo){
   return serializeRegistration(async()=>{
    if(!currentSession())throw new Error('Tern orchestration session changed')
    const deadline=AbortSignal.timeout(1500)
    const response=await send(broker,currentPath,undefined,deadline,{broker})
    let binding:Binding|undefined=response.status===404?undefined:await json(response)
    if(response.status===404)await response.body?.cancel()
    const model=contextModel(ctx)
    const currentWindow=binding?.windowKey??scope.window_key
    if(!matches(binding,sessionId)){
     if(!currentSession())throw new Error('Tern orchestration session changed')
     binding=await api('/api/coordinators/attach',{
      pane,windowKey:currentWindow,connection,provider:'omp',sessionId,cwd:ctx.cwd??process.cwd(),
      ...(model?{model}:{}),
      provisionalOnly:!!wrappedConnection&&!sessionId,
     },deadline,{broker})
     if(model&&!binding?.readOnly)lastReportedModel=model
    }
    if(!matches(binding,sessionId))throw new Error('Broker returned a different Tern orchestration session')
    scope.window_key=binding.windowKey
    registration={broker,binding}
    if(model&&!binding.readOnly&&lastReportedModel!==model)reportModel(model,ctx)
    return registration
   })
  }

  function setWorkers(list:Worker[]){
   workers=list
   if(wrapped)return
   const lines=currentWorkers(workers).map(worker=>oneLine(workerLabel(worker)+' · '+toolCount(worker.toolCount)))
   ctx.ui.setWidget(extensionId,lines.length?lines:undefined,{placement:'belowEditor'})
  }

  function canReceive(wake:Pick<Wake,'coordinatorId'|'generation'>){
   if(!currentSession())return false
   const binding=access?.binding
   return managed?!!binding&&!binding.readOnly&&wake.coordinatorId===binding.id&&wake.generation===binding.generation:
    wake.coordinatorId===undefined&&wake.generation===undefined
  }

  function queued(receipt:Receipt){
   const {id}=receipt.wake
   return pending.get(id)===receipt||completions.get(id)===receipt||asking.get(id)===receipt
  }

  function drop(receipt:Receipt){
   const {id}=receipt.wake
   if(pending.get(id)===receipt)pending.delete(id)
   if(completions.get(id)===receipt)completions.delete(id)
   if(asking.get(id)===receipt)asking.delete(id)
  }

  function acknowledge(wakes:Wake[]){
   const receivable=wakes.filter(wake=>canReceive(wake))
   if(!receivable.length)return
   for(const wake of receivable)unacknowledged.set(wake.id,wake)
   const {coordinatorId,generation}=receivable[0]
   const ids=receivable.map(wake=>wake.id)
   const deadline=AbortSignal.any([signal,AbortSignal.timeout(1500)])
   void api('/window/event',{kind:'wake_delivered',ev:{wake_ids:ids,pane,coordinatorId,generation}},deadline,access)
    .then(result=>{
     const acknowledged=result.ok?new Set(ids):new Set<string>(Array.isArray(result.acknowledged)?result.acknowledged.filter((id:unknown):id is string=>typeof id==='string'):[])
     for(const wake of receivable)if(acknowledged.has(wake.id)&&unacknowledged.get(wake.id)===wake)unacknowledged.delete(wake.id)
    }).catch(()=>{})
  }

  function serializeSubmission<T>(operation:()=>Promise<T>){
   const next=submission.then(operation,operation)
   submission=next.then(()=>{},()=>{})
   return next
  }

  async function submit(receipts:Receipt[],aside:boolean){
   await serializeSubmission(async()=>{
    if(!currentSession())return
    const source=access
    const confirmed=receipts.filter(receipt=>queued(receipt))
    if(!confirmed.length)return
    const first=confirmed[0].wake
    if(!canReceive(first)){
     for(const receipt of confirmed)drop(receipt)
     return
    }
    if(source){
     const deadline=AbortSignal.any([signal,AbortSignal.timeout(1500)])
     if(aside){
      const checked=await api('/api/coordinators/wake-check',{wake_ids:confirmed.map(receipt=>receipt.wake.id)},deadline,source)
      if(access!==source||!currentSession())return
      const outstanding=new Set<string>(Array.isArray(checked.pending)?checked.pending.filter((id:unknown):id is string=>typeof id==='string'):[])
      for(const receipt of confirmed)if(!outstanding.has(receipt.wake.id))drop(receipt)
     }else{
      const valid=await api('/api/coordinators/validate',{pane,coordinatorId:first.coordinatorId,generation:first.generation},deadline,source)
      if(access!==source||!currentSession())return
      if(!valid.ok){
       for(const receipt of confirmed)drop(receipt)
       return
      }
     }
    }
    const ready=confirmed.filter(receipt=>queued(receipt)&&canReceive(receipt.wake))
    if(!ready.length)return
    if(!aside&&!ctx.isIdle())return
    const wakes=ready.map(receipt=>receipt.wake)
    pi.sendMessage({
     customType:receiptType,
     content:wakes.length===1?wakes[0].text:wakes.map(wake=>wake.text).join(receiptSeparator),
     display:true,
     details:wakes.length===1?ready[0]:{receipts:ready},
    },aside?{deliverAs:'aside'}:{triggerTurn:true,deliverAs:'followUp'})
    for(const receipt of ready){
     drop(receipt)
     delivered.add((receipt.wake.coordinatorId??'')+':'+receipt.wake.id)
    }
    acknowledge(wakes)
   })
  }

  async function flush(){
   if(!currentSession()||!ctx.isIdle())return
   const receipt=pending.values().next().value
   if(!receipt)return
   await submit([receipt],false)
  }

  function scheduleFlush(){
   if(!currentSession()||flushTimer||!pending.size)return
   flushTimer=setTimeout(()=>{
    void flush().catch(()=>{}).finally(()=>{
     flushTimer=undefined
     scheduleFlush()
    })
   },100)
  }

  function scheduleCompletion(){
   if(!currentSession()||completionTimer||!completions.size)return
   completionTimer=setTimeout(()=>{
    completionTimer=undefined
    void submit([...completions.values()],true).catch(()=>{}).finally(()=>scheduleCompletion())
   },ctx.isIdle()?1000:100)
  }

  function scheduleQuestion(){
   if(!currentSession()||questionTimer||!asking.size)return
   questionTimer=setTimeout(()=>{
    questionTimer=undefined
    void Promise.all([...asking.values()].map(receipt=>submit([receipt],true).catch(()=>{}))).finally(()=>scheduleQuestion())
   },100)
  }

  function queue(receipt:Receipt){
   const {id,coordinatorId,questionId,workerId}=receipt.wake
   if(!canReceive(receipt.wake))return
   if(questionId&&workerId)questionWorkers.set(questionId,{id:workerId,name:receipt.worker?.name})
   if(delivered.has((coordinatorId??'')+':'+id)){acknowledge([receipt.wake]);return}
   if(questionId){
    if(!asking.has(id)){
     asking.set(id,receipt)
     void submit([receipt],true).catch(()=>{}).finally(()=>scheduleQuestion())
    }
    return
   }
   if(workerId&&workerCompletionText.test(receipt.wake.text)){
    if(!completions.has(id))completions.set(id,receipt)
    scheduleCompletion()
    return
   }
   if(!pending.has(id))pending.set(id,receipt)
   scheduleFlush()
  }

  function handle(event:StreamEvent,broker:BrokerInfo){
   if(event.type==='snapshot'||event.type==='update'){
    if(managed){
     const binding=event.binding
     if(!matches(binding,sessionId))throw new Error('Broker stream changed Tern orchestration sessions')
     const previous=access?.binding
     const changed=!previous||binding.generation!==previous.generation||binding.id!==previous.id||binding.readOnly!==previous.readOnly
     if(changed){
      pending.clear()
      completions.clear()
      asking.clear()
      unacknowledged.clear()
     }
     if(changed||binding.windowKey!==previous.windowKey){
      scope.window_key=binding.windowKey
      access=registration={broker,binding}
     }
    }
    setWorkers(event.workers)
   }
   if(event.type==='snapshot'){
    for(const wake of event.wakes){
     if(wake.kind==='wake_coordinator')queue({wake,worker:workers.find(worker=>worker.id===wake.workerId)})
    }
   }else if(event.type==='wake_coordinator'){
    queue({wake:event.wake,worker:event.worker})
   }else if(event.type==='cancel_wake'){
    const {id,coordinatorId,generation}=event.wake
    if((coordinatorId!==undefined||generation!==undefined)&&!canReceive(event.wake))return
    pending.delete(id)
    completions.delete(id)
    asking.delete(id)
    unacknowledged.delete(id)
   }else if(event.type==='ping'){
    acknowledge([...unacknowledged.values()])
   }
  }

  async function connect(){
   let backoff=200
   while(currentSession()){
    const stream=new AbortController()
    const streamSignal=AbortSignal.any([signal,stream.signal])
    let timeout:ReturnType<typeof setTimeout>|undefined
    try{
     const broker=readBroker(brokerPath)
     if(!broker)throw new Error('Tern orchestration broker is unavailable')
     if(managed){
      attempt=registerWith(broker)
      access=await attempt
      attempt=undefined
      if(!currentSession())return
     }
     const params={pane,windowKey:access?.binding.windowKey??windowKey,token:broker.token,...(access?{connection,generation:String(access.binding.generation)}:{})}
     timeout=setTimeout(()=>stream.abort(),connectTimeoutMs).unref()
     const response=await untilAborted(send(broker,'/omp/stream?'+query(params),undefined,streamSignal,access),streamSignal)
     if(!response.ok||!response.body)throw new Error('Broker stream HTTP '+response.status)
     const reader=response.body.getReader()
     const decoder=new TextDecoder()
     let buffer=''
     try{
      while(currentSession()&&!streamSignal.aborted){
       clearTimeout(timeout)
       timeout=setTimeout(()=>stream.abort(),heartbeatTimeoutMs).unref()
       const {done,value}=await untilAborted(reader.read(),streamSignal)
       if(done||streamSignal.aborted||!currentSession())break
       const lines=(buffer+decoder.decode(value,{stream:true})).split('\n')
       buffer=lines.pop()??''
       for(const line of lines){
        if(!line)continue
        handle(JSON.parse(line) as StreamEvent,broker)
        backoff=200
       }
      }
     }finally{
      void reader.cancel().catch(()=>{})
      reader.releaseLock()
     }
    }catch{}finally{
     clearTimeout(timeout)
     if(stream.signal.aborted&&registration===access)registration=undefined
     stream.abort()
     attempt=undefined
     access=undefined
     pending.clear()
     completions.clear()
     asking.clear()
     unacknowledged.clear()
    }
    if(!currentSession())return
    if(managed&&workers.length)setWorkers([])
    await delay(backoff,undefined,{signal,ref:false}).catch(()=>{})
    backoff=Math.min(backoff*2,5000)
   }
  }

  let overseerTurn=false

  const overseer:{
   key:string
   known:boolean
   enabled:boolean
   mode?:OverseerMode
   checkedAt:number
   nextRetryAt:number
   lastError:string
   lastErrorAt:number
   queue:Promise<void>
   toolCache:Map<string,OverseerEvidence|null>
   turnKey?:string
   lastCompletion:string
   lastCompaction:string
  }={
   key:'',known:false,enabled:false,checkedAt:0,nextRetryAt:0,lastError:'',lastErrorAt:0,
   queue:Promise.resolve(),toolCache:new Map(),lastCompletion:'',lastCompaction:'',
  }

  function overseerFail(message:string){
   const now=Date.now()
   if(message===overseer.lastError&&now-overseer.lastErrorAt<10_000)return
   overseer.lastError=message
   overseer.lastErrorAt=now
   if(!currentSession())return
   try{ctx.ui.notify('[Overseer] '+oneLine(message,180),'info')}catch{}
  }

  function overseerHookAccess(hookCtx:Context|undefined){
   if(!hookCtx||isSubagentContext(hookCtx)||isSubagentContext(ctx))return
   if(!currentSession())return
   if(ctx.sessionManager&&hookCtx.sessionManager!==ctx.sessionManager)return
   if(sessionIdentity(hookCtx)!==sessionId)return
   const source=access
   if(!source||!matches(source.binding,sessionId)||source.binding.readOnly)return
   return source
  }

  function syncOverseer(source:Registration){
   const key=[source.broker.url,source.broker.token,source.binding.id,source.binding.generation].join('\u0000')
   if(overseer.key===key)return
   overseer.key=key
   overseer.known=false
   overseer.enabled=false
   overseer.mode=undefined
   overseer.checkedAt=0
   overseer.nextRetryAt=0
   overseer.lastError=''
   overseer.lastErrorAt=0
   overseer.toolCache.clear()
   overseer.turnKey=undefined
   overseer.lastCompletion=''
   overseer.lastCompaction=''
  }

  function overseerShouldConsider(){
   if(!overseer.known||overseer.enabled)return true
   const now=Date.now()
   if(now<overseer.nextRetryAt)return false
   return now-overseer.checkedAt>=10_000
  }

  function overseerQueue<T>(operation:()=>Promise<T>):Promise<T|undefined>{
   const next=overseer.queue.then(operation,operation)
   overseer.queue=next.then(()=>{},()=>{})
   return next.catch(()=>undefined)
  }

  async function overseerRequest(source:Registration,path:string,payload:unknown,timeoutMs:number,retry=true){
   const attempt=(broker:BrokerInfo)=>{
    const deadline=AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)])
    return send(broker,path,payload,deadline,source)
   }
   try{
    let response=await attempt(source.broker)
    if(response.status===401&&retry){
     await response.body?.cancel().catch(()=>{})
     const fresh=readBroker(brokerPath)
     if(fresh&&(fresh.url!==source.broker.url||fresh.token!==source.broker.token))response=await attempt(fresh)
    }
    return response
   }catch{
    throw new Error('overseer '+path+' failed')
   }
  }

  async function overseerRefresh(source:Registration,force=false){
   if(!currentSession())return false
   const now=Date.now()
   if(now<overseer.nextRetryAt)return false
   if(!force&&overseer.known){
    if(overseer.enabled&&now-overseer.checkedAt<2000)return true
    if(!overseer.enabled&&now-overseer.checkedAt<10_000)return false
   }
   let response:Response
   try{
    response=await overseerRequest(source,'/api/overseer/status',undefined,1000)
   }catch(error){
    overseer.known=true
    overseer.enabled=false
    overseer.checkedAt=Date.now()
    overseer.nextRetryAt=overseer.checkedAt+5000
    overseerFail(error instanceof Error?error.message:'overseer status failed')
    return false
   }
   overseer.checkedAt=Date.now()
   if(!response.ok){
    await response.body?.cancel().catch(()=>{})
    overseer.known=true
    overseer.enabled=false
    overseer.nextRetryAt=overseer.checkedAt+(response.status===404?10_000:5000)
    if(response.status!==404)overseerFail('overseer status '+response.status)
    return false
   }
   try{
    const data=await response.json() as {enabled?:unknown;mode?:unknown}
    overseer.enabled=data?.enabled===true
    overseer.mode=overseerMode(data?.mode)
    overseer.known=true
    overseer.nextRetryAt=0
    return currentSession()&&overseer.enabled
   }catch{
    overseer.known=true
    overseer.enabled=false
    overseer.nextRetryAt=overseer.checkedAt+5000
    overseerFail('overseer status invalid')
    return false
   }
  }

  async function overseerDeliver(source:Registration,evidence:OverseerEvidence){
   if(!currentSession())return
   let response:Response
   try{
    response=await overseerRequest(source,'/api/overseer/event',evidence,1500)
   }catch(error){
    overseer.nextRetryAt=Date.now()+5000
    overseerFail(error instanceof Error?error.message:'overseer event failed')
    return
   }
   if(!response.ok){
    await response.body?.cancel().catch(()=>{})
    overseer.nextRetryAt=Date.now()+5000
    overseerFail('overseer event '+response.status)
    return
   }
   let data:OverseerResponse
   try{
    data=await response.json() as OverseerResponse
   }catch{
    overseer.nextRetryAt=Date.now()+5000
    overseerFail('overseer event invalid')
    return
   }
   if(typeof data?.enabled==='boolean'){
    overseer.enabled=data.enabled
    overseer.known=true
    overseer.checkedAt=Date.now()
   }
   if(typeof data?.mode==='string')overseer.mode=data.mode
   if(!currentSession())return
   return data
  }

  function overseerCacheTool(key:string|undefined,evidence:OverseerEvidence|undefined){
   if(!key)return
   overseer.toolCache.delete(key)
   overseer.toolCache.set(key,evidence??null)
   if(overseer.toolCache.size>256)overseer.toolCache.delete(overseer.toolCache.keys().next().value!)
  }

  async function overseerIntent(prompt:unknown,hookCtx:Context){
   const source=overseerHookAccess(hookCtx)
   if(!source)return
   syncOverseer(source)
   const key=randomUUID()
   overseer.turnKey=key
   overseer.lastCompletion=''
   if(typeof prompt!=='string'||!prompt.trim())return
   const {overseerOnly,userText}=splitPrompt(prompt)
   overseerTurn=overseerOnly
   if(overseerOnly||!userText||isOverseerText(userText))return
   void overseerQueue(async()=>{
    if(!currentSession()||access!==source)return
    if(!await overseerRefresh(source,true))return
    if(!currentSession()||access!==source)return
    const text=cleanOverseerText(userText,4000)
    if(!text||isOverseerText(text))return
    await overseerDeliver(source,{kind:'intent',text,key})
   })
  }

  async function overseerToolCall(event:unknown,hookCtx:Context):Promise<{block:true;reason:string}|undefined>{
   const source=overseerHookAccess(hookCtx)
   if(!source)return
   syncOverseer(source)
   if(!currentSession())return
   return overseerQueue<{block:true;reason:string}|undefined>(async()=>{
    if(!currentSession()||access!==source)return
    if(!await overseerRefresh(source,!overseer.enabled))return
    if(!currentSession()||access!==source)return
    const sourceEvent=overseerObject(event)
    const key=ompToolKey(sourceEvent)
    const evidence=ompToolEvidence(sourceEvent,key)
    overseerCacheTool(key,evidence)
    if(!evidence)return
    const result=await overseerDeliver(source,evidence)
    if(!currentSession()||access!==source)return
    if(result?.block===true){
     const reason=cleanOverseerText(typeof result.reason==='string'&&result.reason?result.reason:'Blocked by overseer',300)||'Blocked by overseer'
     const blocked:{block:true;reason:string}={block:true,reason}
     return blocked
    }
   })
  }

  function overseerToolEnd(event:unknown,hookCtx:Context){
   const source=overseerHookAccess(hookCtx)
   if(!source)return
   syncOverseer(source)
   if(!overseerShouldConsider())return
   void overseerQueue(async()=>{
    if(!currentSession()||access!==source)return
    if(!await overseerRefresh(source,false))return
    if(!currentSession()||access!==source)return
    const sourceEvent=overseerObject(event)
    const key=ompToolKey(sourceEvent)
    const cached=key?overseer.toolCache.get(key):undefined
    if(key)overseer.toolCache.delete(key)
    if(cached===null)return
    const rawName=typeof sourceEvent?.toolName==='string'?sourceEvent.toolName:''
    const tool=cached?.tool??(rawName?normalizeToolName(rawName):'')
    if(!tool||isOverseerText(tool))return
    const evidence:OverseerEvidence={kind:'tool',tool,status:sourceEvent?.isError===true?'failed':'completed'}
    if(cached?.text)evidence.text=cached.text
    if(cached?.path)evidence.path=cached.path
    if(cached?.operation)evidence.operation=cached.operation
    if(key)evidence.key=key
    await overseerDeliver(source,evidence)
   })
  }

  function overseerCompletion(event:unknown,hookCtx:Context){
   const source=overseerHookAccess(hookCtx)
   if(!source)return
   syncOverseer(source)
   if(overseerObject(event)?.willContinue!==true)overseerTurn=false
   if(!overseerShouldConsider())return
   const evidence=ompCompletionEvidence(event)
   if(!evidence)return
   const signature=[evidence.kind,evidence.status,evidence.text??''].join('\u0000')
   if(overseer.lastCompletion===signature)return
   overseer.lastCompletion=signature
   evidence.key=overseer.turnKey??=randomUUID()
   void overseerQueue(async()=>{
    if(!currentSession()||access!==source)return
    if(!await overseerRefresh(source,false))return
    if(!currentSession()||access!==source)return
    await overseerDeliver(source,evidence)
   })
  }

  function overseerCompaction(event:unknown,hookCtx:Context){
   const source=overseerHookAccess(hookCtx)
   if(!source)return
   syncOverseer(source)
   if(overseerTurn||!overseerShouldConsider())return
   const evidence=ompCompactionEvidence(event)
   if(!evidence)return
   const signature=[evidence.kind,evidence.status,evidence.key??''].join('\u0000')
   if(overseer.lastCompaction===signature)return
   overseer.lastCompaction=signature
   void overseerQueue(async()=>{
    if(!currentSession()||access!==source)return
    if(!await overseerRefresh(source,false))return
    if(!currentSession()||access!==source)return
    await overseerDeliver(source,evidence)
   })
  }

  active={
   ctx,sessionId,signal,
   async authorize(cancellation){
    if(!managed)return
    if(!currentSession())throw new Error('Tern orchestration session changed')
    if(access)return access
    if(attempt)return untilAborted(attempt,cancellation)
    throw new Error('Tern orchestration session is reconnecting')
   },
   overseerIntent,
   overseerToolCall,
   overseerToolEnd,
   overseerCompletion,
   overseerCompaction,
   stop(){
    controller.abort()
    clearTimeout(flushTimer)
    clearTimeout(completionTimer)
    clearTimeout(questionTimer)
    questionWorkers.clear()
    pending.clear()
    completions.clear()
    asking.clear()
    unacknowledged.clear()
    overseer.toolCache.clear()
    overseerTurn=false
    setWorkers([])
   },
  }
  if(!beforeAgentStartRegistered){
   beforeAgentStartRegistered=true
   pi.on('before_agent_start',beforeAgentStart)
  }
  void connect()
 }
 const emojis=process.env.TERN_EMOJI_GUIDANCE
 function beforeAgentStart(event:{prompt?:string;systemPrompt?:string[]},ctx:Context){
  const result=emojis?{systemPrompt:[...(event?.systemPrompt??[]),emojis]}:undefined
  const session=active
  if(session){
   if(ctx&&!isSubagentContext(ctx)&&session.sessionId===sessionIdentity(ctx)&&waitInput?.controller.signal.aborted)waitInput=undefined
   void session.overseerIntent(event?.prompt,ctx)
  }
  return result
 }
 if(emojis){
  beforeAgentStartRegistered=true
  pi.on('before_agent_start',beforeAgentStart)
 }
 pi.on('input',(event:{source:string;text?:string;images?:unknown[];streamingBehavior?:string},ctx:Context)=>{
  if(event.source!=='interactive'&&event.source!=='rpc'||event.streamingBehavior==='followUp'||isSubagentContext(ctx))return
  const text=event.text?.trim()
  if(text?.startsWith('/')||!text&&!event.images?.length)return
  if(active?.sessionId!==sessionIdentity(ctx))return
  waitInputFor(ctx).controller.abort()
 })
 pi.on('tool_call',async(event:unknown,ctx:Context)=>{
  const session=active
  if(!session)return
  return session.overseerToolCall(event,ctx)
 })
 pi.on('tool_execution_end',(event:unknown,ctx:Context)=>{
  active?.overseerToolEnd(event,ctx)
 })
 pi.on('agent_end',(event:unknown,ctx:Context)=>{
  active?.overseerCompletion(event,ctx)
 })
 pi.on('session_compact',(event:unknown,ctx:Context)=>{
  active?.overseerCompaction(event,ctx)
 })
 pi.on('session_start',startSession)
 pi.on('session_switch',startSession)
 pi.on('session_fork',startSession)
 pi.on('model_select',(event:{model?:{id?:string;name?:string}}|undefined,ctx?:Context)=>{
  reportModel(event?.model?.name??event?.model?.id,ctx)
 })
 pi.on('session_shutdown',(_event:unknown,ctx?:Context)=>{
  if(ctx?.agent?.kind==='sub'||!active||ctx?.sessionManager&&active.ctx.sessionManager!==ctx.sessionManager)return
  lastReportedModel=undefined
  active.stop()
  active=undefined
  waitInput=undefined
  return serializeRegistration(async()=>{
   if(active||!registration)return
   const access=registration
   registration=undefined
   const {generation}=access.binding
   await api('/api/coordinators/detach',{pane,connection,generation},AbortSignal.timeout(400),access).catch(()=>{})
  })
 })
}
