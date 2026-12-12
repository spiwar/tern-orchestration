import {win32} from 'node:path'

const ESC=0x1b,BEL=0x07,OSC=0x5d,DCS=0x50,SOS=0x58,PM=0x5e,APC=0x5f
const acpMarker=Buffer.from('1337;SetUserVar=tern_acp_session=')
const ompMarker=Buffer.from('1337;SetUserVar=omp_session_file=')
const maxEncoded=16_384
const utf8=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})

export class SessionIdentityTracker{
 private readonly marker:Buffer
 private control=0
 private escaped=false
 private offset=-1
 private length=0
 private value?:Buffer
 private identity?:string

 constructor(private readonly provider:string,private readonly onIdentity:(sessionId:string|undefined)=>void){
  this.marker=provider==='omp'?ompMarker:acpMarker
 }

 feed(chunk:Uint8Array){
  for(const byte of chunk){
   if(this.control){
    const st=this.escaped&&byte===0x5c
    if(st||(this.control===OSC&&byte===BEL)){
     const complete=this.offset===this.marker.length&&(st||!this.escaped)
     this.control=0
     this.escaped=false
     if(complete)this.finish()
     continue
    }
    // An escape inside a terminal string can close it, but cannot start a nested marker.
    if(this.escaped)this.offset=-1
    this.escaped=byte===ESC
    if(this.escaped||this.offset<0)continue
    if(this.offset<this.marker.length){
     if(byte!==this.marker[this.offset++])this.offset=-1
    }else if(this.length===maxEncoded)this.offset=-1
    else (this.value??=Buffer.allocUnsafe(maxEncoded))[this.length++]=byte
   }else if(this.escaped){
    this.escaped=byte===ESC
    if(byte===OSC||byte===APC||byte===DCS||byte===PM||byte===SOS){
     this.control=byte
     this.offset=byte===OSC?0:-1
     this.length=0
    }
   }else this.escaped=byte===ESC
  }
 }

 private finish(){
  if(!this.length){this.publish(undefined);return}
  const encoded=this.value!.toString('latin1',0,this.length)
  const bytes=Buffer.from(encoded,'base64'),canonical=bytes.toString('base64')
  if(encoded!==canonical&&(encoded.includes('=')||encoded!==canonical.replace(/=+$/,'')))return
  let value:string
  try{value=utf8.decode(bytes)}catch{return}
  if(/[\x00-\x1f\x7f-\x9f]/.test(value))return
  if(this.provider==='omp'){
   if(value.startsWith('/')||(win32.isAbsolute(value)&&win32.parse(value).root.length>1))this.publish(value)
   return
  }
  const colon=value.indexOf(':')
  if(colon<0||value.slice(0,colon)!==this.provider||colon===value.length-1)return
  this.publish(value.slice(colon+1))
 }

 private publish(identity:string|undefined){
  if(identity===this.identity)return
  this.identity=identity
  this.onIdentity(identity)
 }
}
