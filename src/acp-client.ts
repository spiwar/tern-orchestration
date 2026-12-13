import {EventEmitter} from 'node:events'
import type {FileSink,Subprocess} from 'bun'

type Json=Record<string,any>
export class AcpClient extends EventEmitter{
 proc:Subprocess; seq=0; pending=new Map<number,{resolve:(v:any)=>void;reject:(e:Error)=>void}>(); buf=''; stderrTail=''; closed=false
 private readonly stdout:ReadableStreamDefaultReader<Uint8Array>
 private readonly stderr:ReadableStreamDefaultReader<Uint8Array>
 private readonly writeFailure=Promise.withResolvers<{cause:unknown}>()
 private exiting=false
 private closing?:Promise<void>
 constructor(public cmd:string[],public cwd:string,public env:Record<string,string>={}){
  super()
  this.proc=Bun.spawn({cmd,cwd,env:{...process.env,...env} as any,stdin:'pipe',stdout:'pipe',stderr:'pipe'})
  this.stdout=(this.proc.stdout as ReadableStream<Uint8Array>).getReader()
  this.stderr=(this.proc.stderr as ReadableStream<Uint8Array>).getReader()
  void this.watchTransport(this.readLoop(),this.stderrLoop().catch(()=>{})).catch(e=>this.close(e))
 }
 private async watchTransport(stdout:Promise<void>,stderr:Promise<void>){
  const failure=await Promise.race([this.proc.exited,stdout,this.writeFailure.promise])
  if(this.closed)return
  this.exiting=true
  // Descendants can keep the pipes open after exit, so only wait briefly for buffered output.
  const deadline=Promise.withResolvers<void>()
  const timeout=setTimeout(deadline.resolve,100)
  try{await Promise.race([Promise.all([stdout,stderr]),deadline.promise])}finally{clearTimeout(timeout)}
  if(typeof failure==='object'&&this.proc.exitCode===null&&this.proc.signalCode===null)this.close(failure.cause)
  else this.close(new Error('acp process exited'+(this.stderrTail?`: ${this.stderrTail}`:'')))
 }
 private async stderrLoop(){
  const dec=new TextDecoder()
  for(;;){
   const x=await this.stderr.read()
   this.stderrTail=(this.stderrTail+dec.decode(x.value,{stream:!x.done})).slice(-4096)
   if(x.done)return
  }
 }
 private async readLoop(){
  const dec=new TextDecoder()
  for(;;){const x=await this.stdout.read(); if(x.done)break; this.buf+=dec.decode(x.value,{stream:true}); let i
   while((i=this.buf.indexOf('\n'))>=0){
    const line=this.buf.slice(0,i).trim();this.buf=this.buf.slice(i+1)
    // A session/load response separates historical updates from live updates even within one read.
    if(line&&this.handleLine(line))await Promise.resolve()
   }
  }
  this.buf+=dec.decode()
  const trailing=this.buf.trim()
  this.buf=''
  if(trailing)this.handleLine(trailing)
 }
 private handleLine(line:string){
  if(this.closed)return
  let m:any; try{m=JSON.parse(line)}catch{return}
  if(m.id!==undefined&&(m.result!==undefined||m.error!==undefined)){
   const p=this.pending.get(Number(m.id))
   if(p){
    this.pending.delete(Number(m.id))
    m.error?p.reject(new Error(m.error.message||JSON.stringify(m.error))):p.resolve(m.result)
    return true
   }
  }else if(m.method){
   if(m.id!==undefined){
    this.emit('request',m)
   }else this.emit('notification',m)
  }
 }
 async respond(id:number|string,result:any){this.send({jsonrpc:'2.0',id,result})}
 respondError(id:number|string,code:number,message:string){this.send({jsonrpc:'2.0',id,error:{code,message}})}
 send(m:Json){
  if(this.closed||this.exiting)return
  try{
   const written=(this.proc.stdin as FileSink).write(JSON.stringify(m)+'\n')
   if(typeof written!=='number')void written.catch(cause=>this.writeFailure.resolve({cause}))
  }catch(cause){this.writeFailure.resolve({cause})}
 }
 request(method:string,params:any={}):Promise<any>{
  if(this.closed||this.exiting)return Promise.reject(new Error('acp process stopped'))
  const id=++this.seq
  return new Promise((resolve,reject)=>{
   this.pending.set(id,{resolve,reject})
   this.send({jsonrpc:'2.0',id,method,params})
  })
 }
 async stop(){
  this.close(new Error('acp process exited (stopped)'))
  await this.closing
 }
 private close(cause:unknown){
  if(this.closed)return
  this.closed=true
  const error=cause instanceof Error?cause:new Error(String(cause))
  for(const p of this.pending.values())p.reject(error)
  this.pending.clear()
  this.closing=this.shutdown().finally(()=>{
   void this.stdout.cancel().catch(()=>{})
   void this.stderr.cancel().catch(()=>{})
  })
 }
 private async shutdown(){
  if(this.proc.exitCode!==null)return
  try{
   const ended=(this.proc.stdin as FileSink).end()
   if(ended instanceof Promise)void ended.catch(()=>{})
  }catch{}
  // Closing stdio first gives adapters a chance to shut down their own children.
  const terminate=setTimeout(()=>{try{this.proc.kill()}catch{}},200)
  const force=setTimeout(()=>{try{this.proc.kill('SIGKILL')}catch{}},1000)
  try{await this.proc.exited.catch(()=>{})}finally{clearTimeout(terminate);clearTimeout(force)}
 }
}
