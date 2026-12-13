import {dlopen,FFIType,ptr} from 'bun:ffi'

const k32=dlopen('kernel32.dll',{
 GetStdHandle:{args:[FFIType.i32],returns:FFIType.ptr},
 ReadFile:{args:[FFIType.ptr,FFIType.ptr,FFIType.u32,FFIType.ptr,FFIType.ptr],returns:FFIType.bool},
})
const handle=k32.symbols.GetStdHandle(-10)
const buffer=new Uint8Array(65536)
const read=new Uint32Array(1)
for(;;){
 const ok=k32.symbols.ReadFile(handle,ptr(buffer),buffer.byteLength,ptr(read),null)
 if(!ok||!read[0])break
 const chunk=buffer.slice(0,read[0])
 self.postMessage(chunk,[chunk.buffer])
}
