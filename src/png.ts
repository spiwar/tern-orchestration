const crcTable=Array.from({length:256},(_,n)=>{
 let c=n
 for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1
 return c>>>0
})

export function crc32(...parts:Uint8Array[]){
 let c=0xffffffff
 for(const part of parts)for(const byte of part)c=crcTable[(c^byte)&255]^(c>>>8)
 return (c^0xffffffff)>>>0
}

export function pngChunk(type:string,data:Uint8Array){
 const head=Buffer.alloc(8),tail=Buffer.alloc(4),name=Buffer.from(type,'latin1')
 head.writeUInt32BE(data.length,0);name.copy(head,4)
 tail.writeUInt32BE(crc32(name,data),0)
 return Buffer.concat([head,data,tail])
}
