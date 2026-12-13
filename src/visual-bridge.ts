import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {visualGuidance} from './visual-guidance'

type Id=string|number
type Fields=Record<string,unknown>
function fields(value:unknown):value is Fields{return typeof value==='object'&&value!==null&&!Array.isArray(value)}
function requestId(id:unknown):id is Id{return typeof id==='string'||typeof id==='number'}
function parse(line:string){
 try{const value:unknown=JSON.parse(line);if(fields(value))return value}catch{}
}

function appendPrompt(params:Fields,text:string){
 const meta=params._meta
 if(fields(meta)&&(meta.systemPrompt!=null||fields(meta.claudeCode)&&fields(meta.claudeCode.options)&&meta.claudeCode.options.systemPrompt!=null))return false
 const prompt=params.systemPrompt
 if(prompt==null)params.systemPrompt={mode:'append',content:[{type:'text',text}]}
 else{
  if(!fields(prompt)||prompt.mode!=='append'||!Array.isArray(prompt.content))return false
  if(prompt.content.some(block=>fields(block)&&typeof block.text==='string'&&block.text.includes(text)))return false
  prompt.content.push({type:'text',text})
 }
 return true
}
function appendAntigravity(params:Fields,text:string){
 const meta=params._meta??{},agy=fields(meta)?meta.antigravity??{}:null
 if(!fields(meta)||!fields(agy)||params.systemPrompt!=null)return false
 const prompt=agy.systemPrompt??{}
 if(!fields(prompt)||prompt.override!=null)return false
 const previous=prompt.append??''
 if(typeof previous!=='string'||previous.includes(text))return false
 params._meta={...meta,antigravity:{...agy,systemPrompt:{...prompt,append:previous?previous+'\n\n'+text:text}}}
 return true
}

export class VisualRelay{
 private initializing?:Id
 private route?:'standard'|'antigravity'
 private pending=new Map<Id,string>()
 constructor(private agent:string,private guidance:string,private send:(line:string)=>void,private receive:(line:string)=>void){}
 fromClient(line:string){
  if(!this.guidance||!line.includes('initialize')&&!line.includes('session/')&&!line.includes('cancelRequest'))return this.send(line)
  const m=parse(line)
  if(!m)return this.send(line)
  const p=m.params
  if(m.method==='$/cancelRequest'&&fields(p)&&requestId(p.id))this.pending.delete(p.id)
  if(m.method==='session/cancel'&&fields(p)){
   for(const [id,original] of this.pending){
    const params=parse(original)?.params
    if(fields(params)&&params.sessionId===p.sessionId)this.pending.delete(id)
   }
  }
  if(!requestId(m.id))return this.send(line)
  if(m.method==='initialize'){
   this.initializing=m.id;this.route=undefined;this.pending.clear()
  }else if(this.route&&fields(p)&&typeof m.method==='string'&&/^session\/(new|load|resume|fork)$/.test(m.method)){
   const added=this.route==='standard'?appendPrompt(p,this.guidance)
    :(m.method==='session/new'||m.method==='session/fork')&&appendAntigravity(p,this.guidance)
   if(added){this.pending.set(m.id,line);return this.send(JSON.stringify(m))}
  }
  this.send(line)
 }
 fromAgent(line:string){
  if(this.initializing===undefined&&!this.pending.size)return this.receive(line)
  const m=parse(line)
  if(!m||m.method!==undefined||!requestId(m.id))return this.receive(line)
  if(m.id===this.initializing){
   this.initializing=undefined
   const result=m.result,caps=fields(result)?result.agentCapabilities:undefined
   if(fields(caps)){
    const session=caps.sessionCapabilities,meta=caps._meta
    if(fields(session)&&fields(session.systemPrompt))this.route='standard'
    else if(this.agent==='agy'&&fields(meta)&&fields(meta.antigravity)&&fields(meta.antigravity.systemPrompt)&&meta.antigravity.systemPrompt.append===true)this.route='antigravity'
   }
  }
  const original=this.pending.get(m.id)
  if(original){
   this.pending.delete(m.id)
   const error=m.error
   if(fields(error)&&error.code===-32602&&typeof error.message==='string'&&/system[ _-]?prompt/i.test(error.message)){
    this.route=undefined
    return this.send(original)
   }
  }
  this.receive(line)
 }
}

export async function runVisualBridge(agent:string,command:string[]):Promise<number>{
 if(!command.length||!command[0])throw new Error('visual bridge requires a command executable')
 const child=spawn(command[0],command.slice(1),{stdio:['pipe','pipe','inherit'],windowsHide:true})
 const input=createInterface({input:process.stdin,crlfDelay:Infinity})
 const output=createInterface({input:child.stdout,crlfDelay:Infinity})
 const exit=Promise.withResolvers<number>()
 let ending=false,killTimer:ReturnType<typeof setTimeout>|undefined
 let stdoutEnded=false,paused=false,exitedCode:number|undefined
 let idleTimer:ReturnType<typeof setTimeout>|undefined,boundedTimer:ReturnType<typeof setTimeout>|undefined
 const clearDrainTimers=()=>{clearTimeout(idleTimer);clearTimeout(boundedTimer)}
 const destroyStdout=()=>{
  if(stdoutEnded)return
  stdoutEnded=true
  clearDrainTimers()
  child.stdout.destroy()
  exit.resolve(exitedCode??1)
 }
 const armIdleTimer=()=>{
  if(exitedCode===undefined||stdoutEnded)return
  clearTimeout(idleTimer)
  idleTimer=setTimeout(()=>{
   if(exitedCode!==undefined&&!stdoutEnded&&!paused)destroyStdout()
  },500).unref()
 }
 const drainActivity=()=>{if(exitedCode!==undefined&&!stdoutEnded)armIdleTimer()}
 const stdoutDone=()=>{
  if(stdoutEnded)return
  stdoutEnded=true
  clearDrainTimers()
  if(exitedCode!==undefined)exit.resolve(exitedCode)
 }
 const stop=()=>{
  if(ending)return
  ending=true
  child.stdin.end()
  killTimer=setTimeout(()=>child.kill('SIGKILL'),1500).unref()
 }
 const relay=new VisualRelay(agent,visualGuidance(),line=>{
  if(!ending&&!child.stdin.write(line+'\n'))input.pause()
 },line=>{
  if(!process.stdout.write(line+'\n')){
   paused=true
   output.pause()
  }
 })
 child.stdin.on('drain',()=>input.resume())
 const resume=()=>{
  paused=false
  output.resume()
  drainActivity()
 }
 process.stdout.on('drain',resume)
 input.on('line',line=>relay.fromClient(line))
 output.on('line',line=>{
  drainActivity()
  relay.fromAgent(line)
 })
 output.once('close',stdoutDone)
 child.stdin.on('error',stop)
 input.on('close',stop)
 child.once('error',exit.reject)
 child.once('exit',code=>{
  exitedCode=code??1
  ending=true
  clearTimeout(killTimer)
  armIdleTimer()
  // A provider's surviving background processes can inherit its stdout pipe.
  boundedTimer=setTimeout(destroyStdout,5000).unref()
  if(stdoutEnded)exit.resolve(exitedCode)
 })
 child.once('close',code=>{
  if(exitedCode===undefined)exitedCode=code??1
  stdoutEnded=true
  clearDrainTimers()
  exit.resolve(exitedCode)
 })
 process.once('SIGINT',stop);process.once('SIGTERM',stop)
 try{return await exit.promise}finally{
  ending=true;clearTimeout(killTimer);clearDrainTimers()
  process.off('SIGINT',stop);process.off('SIGTERM',stop);process.stdout.off('drain',resume)
  input.close();output.close();process.stdin.pause()
 }
}
