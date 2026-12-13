import {dlopen,FFIType,ptr} from 'bun:ffi'

const ENABLE_VIRTUAL_TERMINAL_INPUT=0x0200
const UTF8_CP=65001

export type FastStdinHandle={stop():void}

// Bun's Windows raw uv_tty stdin reader caps reads to ~1 KiB per timer tick (~55 KB/s),
// stalling multi-megabyte OSC 5522 image pastes for ~10 s; direct Win32 ReadFile hits ~6 MB/s.
export function startFastWinStdin(onData:(chunk:Uint8Array)=>void):FastStdinHandle|undefined{
 if(process.platform!=='win32')return undefined
 let k32:ReturnType<typeof dlopen<{
  GetStdHandle:{args:[FFIType.i32];returns:FFIType.ptr}
  GetConsoleMode:{args:[FFIType.ptr,FFIType.ptr];returns:FFIType.bool}
  SetConsoleMode:{args:[FFIType.ptr,FFIType.u32];returns:FFIType.bool}
  GetConsoleCP:{args:[];returns:FFIType.u32}
  SetConsoleCP:{args:[FFIType.u32];returns:FFIType.bool}
  CancelIoEx:{args:[FFIType.ptr,FFIType.ptr];returns:FFIType.bool}
 }>>
 try{
  k32=dlopen('kernel32.dll',{
   GetStdHandle:{args:[FFIType.i32],returns:FFIType.ptr},
   GetConsoleMode:{args:[FFIType.ptr,FFIType.ptr],returns:FFIType.bool},
   SetConsoleMode:{args:[FFIType.ptr,FFIType.u32],returns:FFIType.bool},
   GetConsoleCP:{args:[],returns:FFIType.u32},
   SetConsoleCP:{args:[FFIType.u32],returns:FFIType.bool},
   CancelIoEx:{args:[FFIType.ptr,FFIType.ptr],returns:FFIType.bool},
  })
 }catch{return undefined}
 const handle=k32.symbols.GetStdHandle(-10)
 if(!handle)return undefined
 const origMode=new Uint32Array(1)
 if(!k32.symbols.GetConsoleMode(handle,ptr(origMode)))return undefined
 const origCp=k32.symbols.GetConsoleCP()
 k32.symbols.SetConsoleCP(UTF8_CP)
 if(!k32.symbols.SetConsoleMode(handle,ENABLE_VIRTUAL_TERMINAL_INPUT)){
  if(origCp)k32.symbols.SetConsoleCP(origCp)
  return undefined
 }
 const worker=new Worker(new URL('./win-stdin-worker.ts',import.meta.url).href)
 ;(worker as unknown as {unref?:()=>void}).unref?.()
 let stopped=false
 worker.onmessage=event=>{
  if(stopped)return
  const chunk=event.data as Uint8Array|null
  if(chunk?.byteLength)onData(chunk)
 }
 return {
  stop(){
   if(stopped)return
   stopped=true
   try{k32.symbols.CancelIoEx(handle,null)}catch{}
   try{worker.terminate()}catch{}
   try{k32.symbols.SetConsoleMode(handle,origMode[0])}catch{}
   try{if(origCp)k32.symbols.SetConsoleCP(origCp)}catch{}
  },
 }
}
