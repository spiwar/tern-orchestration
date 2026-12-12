import * as os from 'node:os'

export function runtimeRetention({settled,busy,hasBackgroundWork,idleMs,idleTtlMs=60_000}:{
 settled:boolean;busy:boolean;hasBackgroundWork:boolean;idleMs:number;idleTtlMs?:number
},memory:Pick<typeof os,'freemem'|'totalmem'>=os){
 if(!settled||busy)return {evict:false} as const
 if(hasBackgroundWork)return {evict:false,recheckInMs:5_000} as const
 const remaining=idleTtlMs-Math.max(0,idleMs)
 if(remaining<=0||memory.freemem()<=Math.min(1024**3,memory.totalmem()/10))return {evict:true} as const
 return {evict:false,recheckInMs:remaining} as const
}
