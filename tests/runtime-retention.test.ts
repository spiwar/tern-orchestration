import {expect,test} from 'bun:test'
import {runtimeRetention} from '../src/runtime-retention'

const gib=1024**3
const healthy={freemem:()=>2*gib,totalmem:()=>16*gib}
const pressure={freemem:()=>gib/2,totalmem:()=>16*gib}
const idle={settled:true,busy:false,hasBackgroundWork:false,idleMs:0}

test('only settled, non-busy runtimes are eligible for immediate pressure eviction',()=>{
 expect(runtimeRetention(idle,pressure)).toEqual({evict:true})
 expect(runtimeRetention({...idle,settled:false},pressure)).toEqual({evict:false})
 expect(runtimeRetention({...idle,busy:true,idleMs:90_000},pressure)).toEqual({evict:false})
})

test('healthy runtimes get the same idle TTL and expire exactly at the remaining boundary',()=>{
 expect(runtimeRetention({...idle,idleMs:59_999},healthy)).toEqual({evict:false,recheckInMs:1})
 expect(runtimeRetention({...idle,idleMs:60_000},healthy)).toEqual({evict:true})
 expect(runtimeRetention({...idle,idleTtlMs:0},healthy)).toEqual({evict:true})
})

test('a guarded recheck protects live background work until it clears',()=>{
 const pinned={...idle,hasBackgroundWork:true,idleMs:70_000}
 expect(runtimeRetention(pinned,pressure)).toEqual({evict:false,recheckInMs:5_000})
 expect(runtimeRetention({...pinned,hasBackgroundWork:false},healthy)).toEqual({evict:true})
 expect(runtimeRetention({...pinned,hasBackgroundWork:false,busy:true},pressure)).toEqual({evict:false})
})
