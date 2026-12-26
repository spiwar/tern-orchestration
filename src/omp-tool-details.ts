export function validOmpToolDetailId(value:unknown):value is string{
 return typeof value==='string'&&value.length>0&&value.length<=256&&!/[\s\u0000-\u001f\u007f]/.test(value)
}
export function isToolDetailObject(value:unknown):value is Record<string,unknown>{
 return !!value&&typeof value==='object'&&!Array.isArray(value)
}
type Entry={name:string;args:Record<string,unknown>;result:Record<string,unknown>;bytes:number}
export class OmpToolDetails{
 private entries=new Map<string,Entry>()
 private bytes=0
 constructor(private maxBytes=4*1024*1024,private maxCount=256){}
 put(coordinatorId:string,callId:string,name:string,args:Record<string,unknown>,result:Record<string,unknown>){
  const bytes=Buffer.byteLength(JSON.stringify({args,result}))
  if(bytes>this.maxBytes)return false
  const key=JSON.stringify([coordinatorId,callId])
  const previous=this.entries.get(key)
  if(previous){this.bytes-=previous.bytes;this.entries.delete(key)}
  this.entries.set(key,{name,args,result,bytes})
  this.bytes+=bytes
  this.trim()
  return true
 }
 get(coordinatorId:string,callId:string,name:string){
  const entry=this.entries.get(JSON.stringify([coordinatorId,callId]))
  if(!entry||entry.name!==name)return
  return {args:entry.args,result:entry.result}
 }
 clear(){this.entries.clear();this.bytes=0}
 private trim(){
  for(const [key,entry] of this.entries){
   if(this.bytes<=this.maxBytes&&this.entries.size<=this.maxCount)break
   this.entries.delete(key)
   this.bytes-=entry.bytes
  }
 }
}
