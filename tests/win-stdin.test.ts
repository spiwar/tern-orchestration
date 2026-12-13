import {describe,expect,test} from 'bun:test'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'

describe('startFastWinStdin',()=>{
 test('reads 500 KiB of OSC 5522 paste data through Windows ConPTY in under 1.5 s and exits cleanly',async()=>{
  if(process.platform!=='win32')return
  const dir=mkdtempSync(join(tmpdir(),'tern-orch-winstdin-'))
  try{
   const helper=resolve('src/conpty-helper.py')
   const py=Bun.which('python')||Bun.which('python3')||'python'
   const runner=join(dir,'runner.ts')
   writeFileSync(runner,[
    `import {startFastWinStdin} from ${JSON.stringify(resolve('src/win-stdin.ts'))}`,
    `let bytes=0,t0=0`,
    `const timer=setTimeout(()=>{console.log('TIMEOUT',bytes);handle?.stop();process.exit(1)},4000)`,
    `const handle=startFastWinStdin(chunk=>{`,
    ` if(!t0)t0=performance.now()`,
    ` bytes+=chunk.byteLength`,
    ` if(bytes>=500000){`,
    `  console.log('FAST_OK',JSON.stringify({bytes,ms:+(performance.now()-t0).toFixed(1)}))`,
    `  clearTimeout(timer)`,
    `  handle?.stop()`,
    ` }`,
    `})`,
    `if(!handle){clearTimeout(timer);console.log('NO_HANDLE');process.exit(2)}`,
    `console.log('READY')`,
   ].join('\n'))

   const payload=Buffer.from(('\x1b]5522;type=read:status=DATA;'+'A'.repeat(4096)+'\x1b\\').repeat(125))
   const p=Bun.spawn([py,helper,process.execPath,runner],{stdin:'pipe',stdout:'pipe',stderr:'pipe'})
   const reader=p.stdout.getReader()
   let acc=''
   while(!acc.includes('READY')){
    const {done,value}=await reader.read()
    if(done)break
    acc+=Buffer.from(value).toString('utf8')
   }
   p.stdin.write(payload)
   while(!acc.includes('FAST_OK ')&&!acc.includes('TIMEOUT')&&!acc.includes('NO_HANDLE')){
    const {done,value}=await reader.read()
    if(done)break
    acc+=Buffer.from(value).toString('utf8')
   }
   await reader.cancel().catch(()=>{})
   const code=await Promise.race([p.exited,new Promise<number>(r=>setTimeout(()=>r(-99),2000))])
   p.kill()
   const match=acc.match(/FAST_OK (\{[^\r\n]+\})/)
   expect(match).not.toBeNull()
   const stats=JSON.parse(match![1])
   expect(stats.bytes).toBeGreaterThanOrEqual(500000)
   expect(stats.ms).toBeLessThan(1500)
   expect(code).toBe(0)
  }finally{
   rmSync(dir,{recursive:true,force:true})
  }
 })
})
