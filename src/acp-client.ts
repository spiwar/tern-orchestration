import {EventEmitter} from 'node:events'
import type {Subprocess} from 'bun'

type Json=Record<string,any>
export class AcpClient extends EventEmitter{
 proc:Subprocess; seq=0; pending=new Map<number,{resolve:(v:any)=>void;reject:(e:Error)=>void}>(); buf=''; stderrTail=''; closed=false
 constructor(public cmd:string[],public cwd:string,public env:Record<string,string>={}){
  super()
  this.proc=Bun.spawn({cmd,cwd,env:{...process.env,...env} as any,stdin:'pipe',stdout:'pipe',stderr:'pipe'})
  this.readLoop().catch(e=>this.failAll(e));this.stderrLoop().catch(()=>{})
 }
 private async stderrLoop(){const r=(this.proc.stderr as ReadableStream<Uint8Array>).getReader();const dec=new TextDecoder();for(;;){const x=await r.read();if(x.done)break;this.stderrTail=(this.stderrTail+dec.decode(x.value)).slice(-4096)}}
 private async readLoop(){
  const r=(this.proc.stdout as ReadableStream<Uint8Array>).getReader(); const dec=new TextDecoder()
  for(;;){const x=await r.read(); if(x.done)break; this.buf+=dec.decode(x.value,{stream:true}); let i
   while((i=this.buf.indexOf('\n'))>=0){const line=this.buf.slice(0,i).trim(); this.buf=this.buf.slice(i+1); if(line)this.handle(line)}
  }
  this.failAll(new Error('acp process exited'+(this.stderrTail?`: ${this.stderrTail}`:'')))
 }
 private handle(line:string){
  let m:any; try{m=JSON.parse(line)}catch{return}
  if(m.id!==undefined&&(m.result!==undefined||m.error!==undefined)){
   const p=this.pending.get(Number(m.id)); if(p){this.pending.delete(Number(m.id)); m.error?p.reject(new Error(m.error.message||JSON.stringify(m.error))):p.resolve(m.result)}
  }else if(m.method){
   if(m.id!==undefined){
    this.emit('request',m)
   }else this.emit('notification',m)
  }
 }
 async respond(id:number|string,result:any){this.send({jsonrpc:'2.0',id,result})}
 respondError(id:number|string,code:number,message:string){this.send({jsonrpc:'2.0',id,error:{code,message}})}
 send(m:Json){
  if(this.closed)return
  try{
   const written=(this.proc.stdin as import('bun').FileSink).write(JSON.stringify(m)+'\n')
   if(typeof written!=='number')void written.catch(e=>this.failAll(e))
  }catch(e){this.failAll(e as Error)}
 }
 request(method:string,params:any={}):Promise<any>{
  if(this.closed)return Promise.reject(new Error('acp process stopped'))
  const id=++this.seq
  return new Promise((resolve,reject)=>{
   this.pending.set(id,{resolve,reject})
   this.send({jsonrpc:'2.0',id,method,params})
  })
 }
 async stop(){
  if(!this.closed){this.closed=true;this.failAll(new Error('acp process exited (stopped)'));try{this.proc.kill()}catch{}}
  await this.proc.exited.catch(()=>{})
 }
 private failAll(e:Error){for(const p of this.pending.values())p.reject(e);this.pending.clear()}
}
