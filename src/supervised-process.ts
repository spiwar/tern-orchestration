import type {FileSink,Subprocess} from 'bun'

export type TerminationVerdict='exited'|'unverifiable'
export interface SupervisedProcessOptions{cwd?:string;env?:Record<string,string|undefined>;stderr?:'ignore'|((text:string)=>void|Promise<void>)}
export interface TerminateOptions{graceMs?:number;killMs?:number;immediate?:boolean;deferStderr?:boolean}

const windows=process.platform==='win32'

function within<T>(promise:Promise<T>,ms:number):Promise<T|undefined>{
 const timeout=Promise.withResolvers<undefined>()
 const timer=setTimeout(timeout.resolve,ms)
 return Promise.race([promise,timeout.promise]).finally(()=>clearTimeout(timer))
}
async function until(done:()=>boolean,ms:number){
 const deadline=Date.now()+ms
 while(!done()){
  if(Date.now()>=deadline)return false
  await Bun.sleep(20)
 }
 return true
}

export class SupervisedProcess{
 readonly proc:Subprocess
 readonly stdin:FileSink
 readonly stdout:ReadableStream<Uint8Array>
 readonly exited:Promise<number>
 private readonly failure=Promise.withResolvers<{cause:unknown}>()
 private readonly stderrDone:Promise<void>
 private stderr?:ReadableStreamDefaultReader<Uint8Array>
 private termination?:Promise<TerminationVerdict>
 constructor(readonly cmd:string[],opts:SupervisedProcessOptions={}){
  const onStderr=typeof opts.stderr==='function'?opts.stderr:undefined
  this.proc=Bun.spawn({cmd,cwd:opts.cwd,env:opts.env,stdin:'pipe',stdout:'pipe',stderr:onStderr?'pipe':'ignore',detached:!windows,windowsHide:true})
  this.stdin=this.proc.stdin as FileSink
  this.stdout=this.proc.stdout as ReadableStream<Uint8Array>
  this.exited=this.proc.exited
  this.stderrDone=onStderr?this.readStderr(this.proc.stderr as ReadableStream<Uint8Array>,onStderr).catch(()=>{}):Promise.resolve()
 }
 get pid(){return this.proc.pid}
 get running(){return this.proc.exitCode===null&&this.proc.signalCode===null}
 get writeFailure(){return this.failure.promise}
 private async readStderr(stream:ReadableStream<Uint8Array>,onText:(text:string)=>void|Promise<void>){
  const reader=this.stderr=stream.getReader(),dec=new TextDecoder()
  for(;;){
   const x=await reader.read()
   const text=dec.decode(x.value,{stream:!x.done})
   if(text){
    const pending=onText(text)
    if(pending)await pending
   }
   if(x.done)return
  }
 }
 write(text:string){
  try{
   const written=this.stdin.write(text)
   if(typeof written!=='number')void written.catch(cause=>this.failure.resolve({cause}))
  }catch(cause){this.failure.resolve({cause})}
 }
 async drain(output:Promise<unknown>,ms=100){
  // Descendants can keep the pipes open after exit, so only wait briefly for buffered output.
  return await within(Promise.all([output,this.stderrDone]).then(()=>true),ms)===true
 }
 cancelStderr(){
  const reader=this.stderr
  if(!reader)return
  this.stderr=undefined
  void reader.cancel().catch(()=>{})
 }
 terminate(opts:TerminateOptions={}):Promise<TerminationVerdict>{
  const termination=this.termination??=this.shutdown(opts.graceMs??200,opts.killMs??(windows?10_000:800),opts.immediate===true)
  return opts.deferStderr?termination:termination.finally(()=>this.cancelStderr())
 }
 private async shutdown(graceMs:number,killMs:number,immediate:boolean){
  if(this.running&&!immediate){
   try{
    const ended=this.stdin.end()
    if(ended instanceof Promise)void ended.catch(()=>{})
   }catch{}
   // Closing stdio first gives adapters a chance to shut down their own children.
   await within(this.exited,graceMs)
  }
  return windows?this.killTree(killMs):this.killGroup(killMs)
 }
 private async killTree(ms:number):Promise<TerminationVerdict>{
  if(!this.running)return 'exited'
  let code:number|undefined
  try{code=await within(Bun.spawn({cmd:['taskkill.exe','/pid',String(this.pid),'/t','/f'],stdin:'ignore',stdout:'ignore',stderr:'ignore',windowsHide:true}).exited,ms)}
  catch{try{this.proc.kill()}catch{}}
  return await within(this.exited.then(()=>true),ms)&&code===0?'exited':'unverifiable'
 }
 private async killGroup(ms:number):Promise<TerminationVerdict>{
  const group=-this.pid
  const gone=()=>{try{process.kill(group,0);return false}catch(e){return (e as NodeJS.ErrnoException).code==='ESRCH'}}
  for(const signal of ['SIGTERM','SIGKILL'] as const){
   try{process.kill(group,signal)}catch{try{this.proc.kill(signal)}catch{}}
   if(await until(()=>!this.running&&gone(),ms))return 'exited'
  }
  return 'unverifiable'
 }
}
