import {EventEmitter} from 'node:events'
import {SupervisedProcess,type TerminationVerdict} from './supervised-process'

type Json=Record<string,any>
type Pending={resolve:(v:any)=>void;reject:(e:Error)=>void}
export interface AcpRequestOptions{timeoutMs?:number;signal?:AbortSignal}
export class AcpClient extends EventEmitter{
 proc:SupervisedProcess; seq=0; pending=new Map<number,Pending>(); buf=''; stderrTail=''; closed=false
 private readonly stdout:ReadableStreamDefaultReader<Uint8Array>
 private exiting=false
 private closing?:Promise<TerminationVerdict>
 constructor(public cmd:string[],public cwd:string,public env:Record<string,string|undefined>={}){
  super()
  const merged:NodeJS.ProcessEnv={...process.env}
  for(const [key,value] of Object.entries(env)){
   if(value===undefined)delete merged[key]
   else merged[key]=value
  }
  this.proc=new SupervisedProcess(cmd,{cwd,env:merged,stderr:text=>{this.stderrTail=(this.stderrTail+text).slice(-4096)}})
  this.stdout=this.proc.stdout.getReader()
  void this.watchTransport(this.readLoop()).catch(e=>this.close(e))
 }
 private async watchTransport(stdout:Promise<void>){
  const failure=await Promise.race([this.proc.exited,stdout,this.proc.writeFailure])
  if(this.closed)return
  this.exiting=true
  await this.proc.drain(stdout)
  if(typeof failure==='object'&&this.proc.running)this.close(failure.cause)
  else this.close(new Error('acp process exited'+(this.stderrTail?`: ${this.stderrTail}`:'')))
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
    if(m.error){
     const detail=typeof m.error==='string'?m.error:typeof m.error?.message==='string'&&m.error.message?m.error.message:'ACP request failed'
     const error=new Error(detail) as Error&{code?:number}
     if(typeof m.error==='object'&&m.error?.code!==undefined)error.code=m.error.code
     p.reject(error)
    }else p.resolve(m.result)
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
  this.proc.write(JSON.stringify(m)+'\n')
 }
 request(method:string,params:any={},opts:AcpRequestOptions={}):Promise<any>{
  if(this.closed||this.exiting)return Promise.reject(new Error('acp process stopped'))
  const {timeoutMs,signal}=opts
  const aborted=()=>signal?.reason instanceof Error?signal.reason:new Error(`ACP request ${method} aborted`)
  if(signal?.aborted)return Promise.reject(aborted())
  const id=++this.seq
  return new Promise((resolve,reject)=>{
   const fail=(error:Error)=>{const p=this.pending.get(id);if(p){this.pending.delete(id);p.reject(error)}}
   const abort=()=>fail(aborted())
   const timer=timeoutMs===undefined?undefined:setTimeout(()=>fail(new Error(`ACP request ${method} timed out after ${timeoutMs}ms`)),timeoutMs)
   const settle=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort)}
   signal?.addEventListener('abort',abort,{once:true})
   this.pending.set(id,{resolve:value=>{settle();resolve(value)},reject:error=>{settle();reject(error)}})
   this.send({jsonrpc:'2.0',id,method,params})
  })
 }
 async stop(){
  this.close(new Error('acp process exited (stopped)'))
  return this.closing!
 }
 private close(cause:unknown){
  if(this.closed)return
  this.closed=true
  const error=cause instanceof Error?cause:new Error(String(cause))
  for(const p of this.pending.values())p.reject(error)
  this.pending.clear()
  this.closing=this.proc.terminate().finally(()=>{void this.stdout.cancel().catch(()=>{})})
 }
}
