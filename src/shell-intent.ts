type Token={value:string;quoted?:boolean;dynamic?:boolean;unresolved?:boolean}
type ShellWrapper={script:string;powershell:boolean}
type Analysis={actions:string[];unknown:boolean;dynamic:boolean;control:boolean;meaningful:number;segments:number;hint?:string;excerpt?:string}

const dict=(text:string)=>{const out:Record<string,true>=Object.create(null);for(const word of text.split(/\s+/))if(word)out[word]=true;return out}
const codexQuote=`'"'"'`,codexEscaped=`'\\''`
const posixShells=dict('bash sh zsh dash ksh fish')
const controlWords=dict('if elseif else for foreach while until do switch try catch finally function filter param begin process end case esac then fi done in { }')
const dynamicCommands=dict('invoke-expression iex eval invoke-command icm start-job source . call')
const ignoredCommands=dict('cd set-location sl pushd popd chdir echo write-output write-host write-verbose write-debug printf print true : get-date start-sleep sleep get-location pwd where-object foreach-object select-object sort-object group-object measure-object convertfrom-json convertto-json format-table format-list format-wide out-string out-null')
const readCommands=dict('cat get-content gc head tail less more bat type')
const listCommands=dict('ls dir get-childitem gci tree')
const searchCommands=dict('rg grep egrep fgrep select-string sls findstr ag ack')
const hashCommands=dict('get-filehash sha256sum sha1sum sha512sum sha384sum sha224sum md5sum shasum')
const processCommands=dict('ps get-process gps tasklist pgrep pidof pstree jps')
const stopProcessCommands=dict('kill stop-process spps taskkill pkill')
const testCommands=dict('pytest jest vitest mocha ava tap phpunit rspec bats nose2 unittest')
const typecheckCommands=dict('tsc pyright mypy flow vue-tsc')
const lintCommands=dict('eslint ruff flake8 pylint shellcheck stylelint')
const formatCommands=dict('prettier black isort gofmt rustfmt')
const writeCommands=dict('set-content sc add-content ac out-file clear-content clc tee-object tee new-item ni touch mkdir md')
const gitCommands=dict('status diff log show branch checkout switch restore reset stash add commit push pull fetch merge rebase cherry-pick revert rm mv tag blame reflog grep config worktree clone init remote clean rev-parse ls-files')
const nullTargets=dict('$null nul /dev/null null')
const posixBool=dict('--login --noprofile --norc --posix --restricted --interactive')
const psFlag='(?:-(?:nologo|nol|noprofile|nop|noninteractive|noni|noexit|noe|sta|mta|login|l)|-(?:executionpolicy|ex|ep|windowstyle|w|inputformat|if|outputformat|of|workingdirectory|wd|configurationname|config|settingsfile|version)\\s+(?:"[^"]*"|\'[^\']*\'|\\S+))'
const psMatch=new RegExp('^(?:'+psFlag+'\\s+)*-(?:c|co|com|comm|comma|comman|command)\\s+([\\s\\S]+)$','i')
const cmdMatch=/^(?:\/(?:d|s|q|a|u|e:(?:on|off)|f:(?:on|off)|v:(?:on|off)|t:.*)\s+)*\/c\s+([\s\S]+)$/i
const valueFlags=/^-(?:path|filepath|literalpath|value|encoding|algorithm|name|itemtype|type|stream|width|inputobject|delimiter|last|first|tail|head|totalcount|count|lines|readcount|skip|pattern|filter|include|exclude|newname|destination|erroraction|warningaction|outvariable)$/i
const searchValueFlags=/^-(?:e|f|m|A|B|C|g|t|T|type|glob|max-count|context|after-context|before-context)$/

function quotesBalanced(text:string){
 let quote:string|undefined
 for(let i=0;i<text.length;i++){
  const ch=text[i]
  if(quote){if(quote==='"'&&ch==='\\'&&i+1<text.length){i++;continue}if(ch===quote)quote=undefined;continue}
  if(ch==='"'||ch==="'")quote=ch
 }
 return !quote
}
function singleQuoted(text:string){
 return text.length>=2&&((text[0]==='"'&&/^"(?:[^"\\]|\\[\s\S])*"$/.test(text))||(text[0]==="'"&&/^'[^']*'$/.test(text)))
}
function decodeMixedQuotes(text:string){
 let value='',segments=0,i=0
 while(i<text.length){
  const ch=text[i]
  if(ch==="'"){
   const end=text.indexOf("'",i+1)
   if(end<0)return
   value+=text.slice(i+1,end);segments++;i=end+1
  }else if(ch==='"'){
   let closed=false;i++
   while(i<text.length){
    const c=text[i]
    if(c==='\\'){
     const next=text[i+1]
     if(next==='\n'||next==='\r'){i+=next==='\r'&&text[i+2]==='\n'?3:2;continue}
     if(next==='"'||next==='\\'||next==='$'||next==='`'){value+=next;i+=2;continue}
     value+='\\';i++;continue
    }
    if(c==='"'){i++;closed=true;break}
    value+=c;i++
   }
   if(!closed)return
   segments++
  }else return
 }
 return segments>=2?value:undefined
}
function normalizeScript(script:string){
 let s=script.trim().replaceAll(codexQuote,"'").replaceAll(codexEscaped,"'")
 for(let i=0;i<2&&singleQuoted(s);i++)s=s.slice(1,-1).trim()
 return s
}
function stripPowerShellQuotes(script:string,commandLength:number){
 if(!/^["']/.test(script))return script
 const quote=script[0]
 if(script.length>=2&&script.endsWith(quote)&&quotesBalanced(script.slice(1,-1)))return script.slice(1,-1)
 if(!script.includes(quote,1)||commandLength>=4096)return script.slice(1)
 return script
}
function stripCmdQuotes(script:string){
 if(script.startsWith('""')&&script.endsWith('""')&&script.length>=4){
  script=script.slice(1,-1)
  if(singleQuoted(script))script=script.slice(1,-1)
  return script
 }
 return singleQuoted(script)?script.slice(1,-1):script
}
function stripPosixQuotes(script:string){
 if(script.startsWith("'")&&script.endsWith("'")&&script.length>=2){
  const inner=script.slice(1,-1)
  if(!inner.includes("'")||inner.includes(codexQuote)||inner.includes(codexEscaped))
   return inner.replaceAll(codexQuote,"'").replaceAll(codexEscaped,"'")
 }
 return /^"(?:[^"\\]|\\[\s\S])*"$/.test(script)?script.slice(1,-1):script
}

function parseShellWrapper(command:string):ShellWrapper|undefined{
 const trimmed=command.trim();if(!trimmed)return
 let input=trimmed
 if(input.startsWith('&')&&!input.startsWith('&&')&&!input.startsWith('&>'))input=input.slice(1).replace(/^\s+/,'')
 if(!input)return
 let program:string|undefined,rest:string|undefined
 const quoted=/^(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s+([\s\S]+)$/.exec(input)
 if(quoted){
  program=quoted[1]!==undefined?quoted[1].replace(/\\(["\\])/g,'$1'):quoted[2]
  rest=quoted[3]
 }else{
  const windows=/^((?:[A-Za-z]:|\\\\|\.{1,2})[\\/][^"'\r\n]*?(?:pwsh|powershell|cmd|bash|sh|zsh|dash|ksh|fish)(?:\.exe)?)\s+([\s\S]+)$/i.exec(input)
  if(windows&&!/\.(?:exe|com|bat|cmd)\s/i.test(windows[1])&&!/\s\.{0,2}[\\/]/.test(windows[1])){program=windows[1];rest=windows[2]}
  else{const simple=/^([^\s"']+)\s+([\s\S]+)$/.exec(input);if(!simple)return;program=simple[1];rest=simple[2]}
 }
 const base=program!.split(/[\\/]/).pop()!.trim().toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/,'')
 const kind=base==='pwsh'||base==='powershell'?'powershell':base==='cmd'?'cmd':posixShells[base]?'bash':undefined
 if(!kind)return
 let raw=''
 if(kind==='powershell'){
  const match=psMatch.exec(rest!)
  if(!match)return
  const mixed=decodeMixedQuotes(match[1].trim())
  raw=mixed!==undefined?mixed:stripPowerShellQuotes(match[1],trimmed.length)
 }else if(kind==='cmd'){
  const match=cmdMatch.exec(rest!)
  if(!match)return
  raw=stripCmdQuotes(match[1])
 }else{
  let at=0,found=false
  while(at<rest!.length){
   while(at<rest!.length&&/\s/.test(rest![at]))at++
   const start=at
   while(at<rest!.length&&!/\s/.test(rest![at]))at++
   const token=rest!.slice(start,at)
   if(!token)break
   if(token==='--command'||token==='-c'){found=true;break}
   if(token.startsWith('--')){if(posixBool[token])continue;return}
   if(token.startsWith('-')&&token.length>1){
    const flags=token.slice(1)
    if(flags.includes('o')){while(at<rest!.length&&/\s/.test(rest![at]))at++;while(at<rest!.length&&!/\s/.test(rest![at]))at++}
    if(flags.includes('c')){found=true;break}
    continue
   }
   return
  }
  if(!found)return
  let scriptAt=at;while(scriptAt<rest!.length&&/\s/.test(rest![scriptAt]))scriptAt++
  raw=stripPosixQuotes(rest!.slice(scriptAt))
 }
 if(!raw.trim())return
 const script=normalizeScript(raw)
 return script?{script,powershell:kind==='powershell'}:undefined
}

export function shellWrapper(command:string){
 let current=command,wrapped=false,powershell=false
 for(let i=0;i<3;i++){
  const next=parseShellWrapper(current)
  if(!next)break
  wrapped=true;powershell=powershell||next.powershell
  if(next.script===current)break
  current=next.script
 }
 return wrapped?{script:current,powershell}:undefined
}
export function unwrapShellCommand(command:string){return shellWrapper(command)?.script??command}

function splitScript(script:string){
 script=script.replaceAll(codexQuote,"'").replaceAll(codexEscaped,"'")
 const segments:string[]=[];let current='',quote='',depth=0
 const push=()=>{const value=current.trim();if(value)segments.push(value);current=''}
 for(let i=0;i<script.length;i++){
  const ch=script[i]
  if(quote){current+=ch;if(quote==='"'&&ch==='\\'&&i+1<script.length){current+=script[++i];continue}if(ch===quote)quote='';continue}
  if(ch==='"'||ch==="'"){quote=ch;current+=ch;continue}
  if(ch==='('){depth++;current+=ch;continue}
  if(ch===')'){if(depth>0)depth--;current+=ch;continue}
  if(depth===0){
   if(ch===';'||ch==='\n'||ch==='\r'){push();continue}
   if(ch==='&'){
    if(script[i+1]==='&'){push();i++;continue}
    if(script[i+1]==='>'||current.endsWith('>')||current.endsWith('<')){current+=ch;continue}
    if(!current.trim()){current+=ch;continue}
    push();continue
   }
   if(ch==='|'){if(script[i+1]==='|'){push();i++;continue}push();continue}
  }
  current+=ch
 }
 push();return segments
}

function tokenize(segment:string){
 const tokens:Token[]=[],writes:Token[]=[];let pending:'write'|'input'|undefined,i=0
 while(i<segment.length){
  while(i<segment.length&&/\s/.test(segment[i]))i++
  if(i>=segment.length)break
  const rest=segment.slice(i)
  if(rest.startsWith('&>')){i+=rest.startsWith('&>>')?3:2;pending='write';continue}
  const redirect=/^(?:\d+|\*)?(?:>>|>|<<|<)(?:&(?:\d+|-))?/.exec(rest)
  if(redirect){const op=redirect[0];i+=op.length;if(op.includes('>&')||op.includes('<&'))continue;pending=op.includes('<')?'input':'write';continue}
  let value='',quoted=false,tokenDynamic=false,unresolved=false;const start=i
  while(i<segment.length&&!/\s/.test(segment[i])){
   const ch=segment[i]
   if(ch==='>'||ch==='<'||ch==='|'||ch===';')break
   if(ch==='&'&&segment[i+1]==='>')break
   if(ch==='"'||ch==="'"){
    quoted=true;const quote=ch;i++
    while(i<segment.length){
     const c=segment[i]
     if(quote==='"'&&c==='\\'&&i+1<segment.length&&(segment[i+1]==='"'||segment[i+1]==='\\')){value+=segment[i+1];i+=2;continue}
     if(c===quote){if(quote==="'"&&segment[i+1]==="'"){value+="'";i+=2;continue}i++;break}
     if(quote==='"'&&c==='$'&&segment[i+1]==='(')tokenDynamic=true
     if(quote==='"'&&c==='`')tokenDynamic=true
     if(quote==='"'&&c==='$'&&/[A-Za-z_{]/.test(segment[i+1]??''))unresolved=true
     value+=c;i++
    }
    continue
   }
   if(ch==='$'&&segment[i+1]==='(')tokenDynamic=true
   if(ch==='`')tokenDynamic=true
   if(ch==='$'&&/[A-Za-z_{]/.test(segment[i+1]??''))unresolved=true
   if(ch==='\\'&&i+1<segment.length&&/[\s"']/.test(segment[i+1])&&!/^[A-Za-z]:[\\/]/.test(segment.slice(start))){value+=segment[i+1];i+=2;continue}
   value+=ch;i++
  }
  if(i===start){i++;continue}
  const token={value,quoted,dynamic:tokenDynamic,unresolved}
  if(pending==='write')writes.push(token);else if(pending!=='input')tokens.push(token)
  pending=undefined
 }
 return {tokens,writes}
}

function fileName(token:Token|undefined){
 if(!token||token.dynamic)return
 const part=token.value.replace(/[\\/]+$/,'').split(/[\\/]/).pop()
 return part&&part!=='.'&&part!=='..'&&!/[\0\r\n]/.test(part)&&part.length<=64&&!/[$`|;<>(){}]/.test(part)?part:undefined
}
function hintFor(token:Token|undefined){
 const name=fileName(token)
 return name&&/\.[A-Za-z0-9]{1,12}$/.test(name)?name:undefined
}
function safeLabel(value:string){
 const clean=value.trim()
 return clean&&clean.length<=60&&!/[\0\r\n]/.test(clean)?clean:undefined
}
function fileArg(args:Token[]){
 for(let i=0;i<args.length;i++){
  const value=args[i].value
  if(value.startsWith('-')){
   if(/^-(?:path|filepath|literalpath)$/i.test(value))return args[i+1]
   if(valueFlags.test(value)){i++;continue}
   continue
  }
  return args[i]
 }
}
function searchTarget(base:string,args:Token[]){
 let patternSeen=false
 if(base==='select-string'||base==='sls'){
  for(let i=0;i<args.length;i++){
   const value=args[i].value
   if(/^-(?:path|filepath|literalpath)$/i.test(value))return args[i+1]
   if(/^-(?:pattern|inputobject|include|exclude|encoding|context)$/i.test(value)){i++;continue}
   if(value.startsWith('-'))continue
   if(patternSeen)return args[i]
   patternSeen=true
  }
  return
 }
 for(let i=0;i<args.length;i++){
  const value=args[i].value
  if(value.startsWith('-')||(base==='findstr'&&value.startsWith('/'))){if(searchValueFlags.test(value))i++;continue}
  if(patternSeen)return args[i]
  patternSeen=true
 }
}
function writeAction(target:Token|undefined){
 if(!target)return 'Write'
 if(nullTargets[target.value.toLowerCase()])return
 if(target.dynamic)return 'Write'
 const name=fileName(target)
 return name?`Write ${name}`:'Write'
}
function scriptNameIntent(name:string){
 const lower=name.toLowerCase()
 if(/^(?:test|tests|test:.*|e2e|spec)$/.test(lower))return 'Run tests'
 if(/^(?:build|compile|bundle|build:.*)$/.test(lower))return 'Build'
 if(/^(?:typecheck|type-check|tsc)$/.test(lower))return 'Typecheck'
 if(/^(?:lint|lint:.*)$/.test(lower))return 'Lint'
 if(/^(?:format|fmt)$/.test(lower))return 'Format'
 if(/^(?:dev|serve|start|watch)$/.test(lower))return 'Run dev'
 return safeLabel(name)?`Run ${name}`:undefined
}

function gitIntent(args:Token[]){
 let i=0
 while(i<args.length){
  const value=args[i].value
  if(value==='--'){i++;break}
  if(['-c','-C','--git-dir','--work-tree','--namespace'].includes(value)){i+=2;continue}
  if(/^-(?:c|C).+/.test(value)){i++;continue}
  if(value.startsWith('-')){i++;continue}
  break
 }
 const sub=args[i]
 if(!sub||sub.dynamic||sub.unresolved)return
 const word=sub.value.toLowerCase()
 return /^[a-z][a-z0-9-]*$/.test(word)&&gitCommands[word]?`Git ${word}`:undefined
}
function pythonModuleIntent(module:Token|undefined){
 if(!module||module.dynamic||module.unresolved)return 'Run Python module'
 const name=module.value.toLowerCase()
 if(['pytest','unittest','nose','nose2'].includes(name))return 'Run tests'
 if(name==='build')return 'Build'
 if(['mypy','pyright'].includes(name))return 'Typecheck'
 return `Run ${safeLabel(module.value)??'Python module'}`
}
function runFile(token:Token|undefined,fallback:string){
 const name=fileName(token)
 return name?`Run ${name}`:fallback
}
function pythonIntent(args:Token[]):{script?:Token;action:string|undefined}{
 let dynamic=false
 for(let i=0;i<args.length;i++){
  const token=args[i],value=token.value
  dynamic ||= !!token.dynamic
  if(value==='-c')return {action:dynamic?'Run Python':'Run Python code'}
  if(value==='-m')return {action:dynamic?'Run Python':pythonModuleIntent(args[i+1])}
  if(value==='-W'||value==='-X'||value==='-Q'){i++;continue}
  if(!value.startsWith('-'))return {script:token,action:dynamic?'Run Python':runFile(token,'Run Python')}
 }
 return {action:dynamic?'Run Python':undefined}
}
function interpreterIntent(base:string,args:Token[]){
 const positional=(token:Token)=>!token.value.startsWith('-')
 const script=args.find(positional)
 let action:string|undefined
 if(base==='deno'){
  if(script?.value==='test')action='Run tests'
  else if(script?.value==='eval')action='Run Deno code'
  else if(script?.value==='run'){
   const file=args.slice(args.indexOf(script)+1).find(positional)
   if(file)action=runFile(file,'Run Deno')
  }
 }else if(args.some(token=>['-e','--eval','-p','--print'].includes(token.value))){
  action=base==='node'?'Run Node code':'Run code'
 }else if(script)action=runFile(script,base==='node'?'Run Node':'Run script')
 return {script,action}
}
function packageIntent(base:string,args:Token[]){
 let i=0;while(i<args.length&&args[i].value.startsWith('-'))i++
 const token=args[i];if(!token||token.dynamic||token.unresolved)return
 const sub=token.value.toLowerCase()
 if(base==='cargo'||base==='go'||base==='dotnet'){
  if(sub==='check')return 'Typecheck'
  if(sub==='clippy'||sub==='vet')return 'Lint'
  if(sub==='fmt')return 'Format'
  if(sub==='bench')return 'Run benchmarks'
  if(sub==='run')return 'Run'
 }
 if(['test','t','tst'].includes(sub))return 'Run tests'
 if(sub==='build'||sub==='b')return 'Build'
 if(sub==='run'||sub==='run-script'){
  let j=i+1;while(j<args.length&&args[j].value.startsWith('-'))j++
  const script=args[j]
  return script&&!script.dynamic&&!script.unresolved?scriptNameIntent(script.value):undefined
 }
 if(sub==='typecheck'||sub==='type-check')return 'Typecheck'
 if(sub==='lint')return 'Lint'
 if(sub==='format')return 'Format'
 if(sub==='start'||sub==='dev')return 'Run dev'
 if(base==='bun'){
  if(['install','i','add'].includes(sub))return 'Install dependencies'
  if(/\.(?:[cm]?[jt]sx?)$/i.test(token.value)||/[\\/]/.test(token.value)){const file=fileName(token);return file?`Run ${file}`:'Run Bun'}
 }
 if(base==='yarn'||base==='pnpm')return scriptNameIntent(token.value)
}
function shellScriptIntent(base:string,args:Token[]){
 let decided=false,action:string|undefined
 for(let i=0;i<args.length;i++){
  const token=args[i],value=token.value.toLowerCase()
  if(value==='-file'||value==='-f'){
   const target=args[i+1]
   return {target,action:decided?action:runFile(target,'Run script')}
  }
  if(decided)continue
  if((base==='cmd'&&value.startsWith('/'))||['-command','-c','-encodedcommand','-enc','-e','-ec'].includes(value)){
   decided=true
  }else if(!value.startsWith('-')){
   action=runFile(token,'Run script')
   decided=true
  }
 }
 return {action,target:undefined}
}
function baseName(value:string){
 return value.replace(/^&/,'').split(/[\\/]/).pop()!.toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/,'')
}

const scriptExtension=/\.(?:py|sh|ps1|bat|cmd|js|ts|mjs|cjs|rb|pl)$/i

function commandDetails(first:Token,args:Token[]){
 const base=baseName(first.value)
 const python=/^(?:python(?:\d+(?:\.\d+)*)?|py)$/.test(base)
 if(python||base==='node'||base==='deno'||base==='tsx'){
  const {script,action}=python?pythonIntent(args):interpreterIntent(base,args)
  const preferred=hintFor(script)
  return {base,action,preferred,hint:preferred??hintFor(fileArg(args))}
 }
 const direct=scriptExtension.test(first.value)
 let target:Token|undefined,action:string|undefined
 if(base==='git')action=gitIntent(args)
 else if(['npm','yarn','pnpm','bun','cargo','go','dotnet'].includes(base))action=packageIntent(base,args)
 else if(base==='bunx'||base==='npx'||base==='pnpx'){
  const tool=args.find(token=>!token.value.startsWith('-'))
  const name=tool&&!tool.dynamic&&!tool.unresolved?baseName(tool.value):''
  action=typecheckCommands[name]?'Typecheck':lintCommands[name]?'Lint':formatCommands[name]?'Format':testCommands[name]?'Run tests':undefined
 }else if(base==='make'){
  const target=args.find(token=>!token.value.startsWith('-'))
  action=target&&!target.dynamic&&!target.unresolved?scriptNameIntent(target.value)??'Build':'Build'
 }else if(base==='cmake'){
  if(args.some(token=>token.value.toLowerCase()==='--build'))action='Build'
 }else if(testCommands[base])action='Run tests'
 else if(typecheckCommands[base])action='Typecheck'
 else if(lintCommands[base])action='Lint'
 else if(formatCommands[base])action='Format'
 else if(searchCommands[base]){
  target=searchTarget(base,args)
  const name=target?.unresolved?fileName(target):undefined
  action=name?`Search ${name}`:'Search'
 }else if(readCommands[base]){
  target=fileArg(args)
  const valid=base!=='type'||(target&&(/[\\/]/.test(target.value)||/\.[A-Za-z0-9]{1,8}$/.test(target.value)))
  if(valid){const name=target?.unresolved?fileName(target):undefined;action=name?`Read ${name}`:'Read'}
 }else if(listCommands[base])action='List'
 else if(hashCommands[base]){
  target=fileArg(args)
  const name=fileName(target)
  action=name?`Hash ${name}`:'Hash'
 }else if(base==='certutil'){
  const index=args.findIndex(token=>token.value.toLowerCase()==='-hashfile')
  if(index>=0){const name=fileName(args[index+1]);action=name?`Hash ${name}`:'Hash'}
 }else if(processCommands[base])action='List processes'
 else if(stopProcessCommands[base])action='Stop process'
 else if(writeCommands[base]){
  target=fileArg(args)
  action=writeAction(target)
 }else if(base==='copy-item'||base==='cp'||base==='copy')action='Copy'
 else if(base==='remove-item'||base==='rm'||base==='del')action='Delete'
 else if(base==='test-path')action='Check'
 else if(base==='pwsh'||base==='powershell'||base==='cmd'||posixShells[base]){
  const shell=shellScriptIntent(base,args)
  target=shell.target
  action=shell.action
 }else if(direct)action=`Run ${fileName(first)??base}`
 return {base,action,preferred:direct?hintFor(first):undefined,hint:hintFor(target)}
}

function extractAssignments(tokens:Token[]){
 let consumed=0,unsafe=false
 while(consumed<tokens.length){
  const token=tokens[consumed]
  if(token.value==='export'){const next=tokens[consumed+1];if(next&&/^\$?[A-Za-z_][A-Za-z0-9_:]*=/.test(next.value)){consumed++;continue}break}
  let valueToken:Token|undefined,count=0
  const inline=/^(\$?[A-Za-z_][A-Za-z0-9_:]*)=(.*)$/.exec(token.value)
  if(inline){valueToken={...token,value:inline[2]};count=1}
  else if(/^\$[A-Za-z_][A-Za-z0-9_:]*$/.test(token.value)&&tokens[consumed+1]?.value==='='&&tokens[consumed+2]){valueToken=tokens[consumed+2];count=3}
  else break
  const lhsOnly=/^\$[A-Za-z_][A-Za-z0-9_:]*$/.test(token.value)
  const literal=valueToken.quoted||(/^[A-Za-z0-9_./:\\=-]*$/.test(valueToken.value)&&!/^[A-Z][a-z]+-[A-Z]/.test(valueToken.value)&&!/[()|&`$]/.test(valueToken.value))
  if((!lhsOnly&&token.dynamic)||valueToken.dynamic||(!valueToken.quoted&&valueToken.unresolved)||/[\0\r\n]/.test(valueToken.value)||!literal){unsafe=true;break}
  consumed+=count
 }
 return {consumed,unsafe}
}

function commandExcerpt(first:Token,base:string,segment:string){
 if(controlWords[base]){
  const condition=/^(if|while|switch)\s*\(\s*(\$[\w:]+)\s*\)/i.exec(segment)
  if(condition)return `PowerShell · ${condition[1]} (${condition[2]}) { … }`
  if(/^[a-z]+$/i.test(first.value))return first.value+' …'
  return
 }
 if(first.dynamic)return
 if(/^\$\w+$/.test(first.value))return `Run ${first.value} + …`
 const name=fileName(first)
 if(name&&/^[\p{L}\p{N}_][\p{L}\p{N}_. -]*$/u.test(name))return name+' + …'
}

function analyzeScript(script:string):Analysis{
 const segments=splitScript(script)
 const result:Analysis={actions:[],unknown:false,dynamic:false,control:false,meaningful:0,segments:segments.length}
 let preferredHint:string|undefined,hint:string|undefined
 let hintedAction:number|undefined
 for(const segment of segments){
  let {tokens,writes}=tokenize(segment)
  const {consumed,unsafe}=extractAssignments(tokens)
  tokens=tokens.slice(consumed)
  while(tokens[0]?.value==='&')tokens.shift()
  if(tokens[0]?.value.startsWith('&'))tokens[0]={...tokens[0],value:tokens[0].value.slice(1)}

  for(const write of writes)hint??=hintFor(write)
  const first=tokens[0]
  const command=first&&commandDetails(first,tokens.slice(1))
  preferredHint??=command?.preferred
  if(!hint&&command?.hint){
   hint=command.hint
   if(!unsafe&&!first.dynamic&&!first.unresolved&&(command.action==='Read'||command.action==='Search'))hintedAction=result.actions.length
  }
  for(let i=1;i<tokens.length&&!preferredHint;i++){
   if(tokens[i-1].quoted||tokens[i-1].value!=='{'&&tokens[i-1].value!=='&')continue
   const nested=commandDetails(tokens[i],tokens.slice(i+1))
   preferredHint??=nested.preferred
   if(command&&controlWords[command.base]&&!tokens[i].quoted&&!tokens[i].unresolved&&!tokens[i].dynamic&&nested.action){
    if(!hint&&nested.hint&&(nested.action==='Read'||nested.action==='Search'))hintedAction=result.actions.length
    hint??=nested.hint
    result.actions.push(nested.action)
    break
   }
   hint??=nested.hint
  }
  const fallback=first?.value==='&'?tokens[1]:first
  hint??=hintFor(fallback?.value.startsWith('&')?{...fallback,value:fallback.value.slice(1)}:fallback)

  const writeActions=writes.map(writeAction).filter((value):value is string=>!!value)
  let meaningful=true
  if(unsafe)result.unknown=true
  else if(!command)meaningful=false
  else if(first.dynamic||first.unresolved)result.dynamic=true
  else if(controlWords[command.base])result.control=true
  else if(dynamicCommands[command.base])result.dynamic=true
  else if(ignoredCommands[command.base])meaningful=false
  else if(command.action)result.actions.push(command.action)
  else if(writes.length)meaningful=false
  else result.unknown=true
  if(!unsafe&&meaningful&&first&&!result.actions.length&&!hint)result.excerpt??=commandExcerpt(first,command.base,segment)
  if(meaningful||writeActions.length)result.meaningful++
  result.actions.push(...writeActions)
 }
 result.hint=preferredHint??hint
 if(hintedAction!==undefined&&!preferredHint&&(result.control||result.dynamic||result.unknown)){
  result.actions[hintedAction]+=' '+hint
 }
 return result
}

function compoundSummary(actions:string[],hint:string|undefined,mixed:boolean){
 const counts=new Map<string,number>()
 for(const action of actions)counts.set(action,(counts.get(action)??0)+1)
 const groups=[...counts.keys()]
 const parts:string[]=[]
 if(hint){
  const index=groups.findIndex(action=>action===hint||action.endsWith(' '+hint))
  if(index<0)parts.push(hint)
  else if(index>0)groups.unshift(...groups.splice(index,1))
 }
 const important=(action:string)=>/^(?:Write|Delete)\b/.test(action)
 const slots=3-parts.length
 const priority=groups.filter(important)
 const ordinary=groups.filter(action=>!important(action))
 const shown=new Set([...priority,...ordinary].slice(0,slots))
 let remaining=0
 for(const action of groups){
  const count=counts.get(action)!
  if(!shown.has(action)){
   remaining+=count
   continue
  }
  parts.push(count>1?`${action} ×${count}`:action)
 }
 if(!parts.length)return
 return `${parts.join(' + ')}${remaining?` (+${remaining} more)`:''}${mixed?' + …':''}`
}

export function shellIntent(command:string){
 if(typeof command!=='string'||!command.trim())return
 const analysis=analyzeScript(unwrapShellCommand(command))
 if(analysis.control||analysis.unknown||analysis.dynamic){
  if(!analysis.control&&!analysis.actions.length&&analysis.meaningful<=1&&analysis.segments<=1)return
  return compoundSummary(analysis.actions,analysis.hint,true)??analysis.excerpt??'Run script'
 }
 const actions=[...new Set(analysis.actions)]
 if(!actions.length)return
 if(actions.length===1)return actions[0]
 if(actions.length<=3)return actions.join(' + ')
 return compoundSummary(analysis.actions,analysis.hint,false)
}
