import {test,expect} from 'bun:test'
import {existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
const py=process.env.TERN_ORCH_PYTHON??(process.env.LOCALAPPDATA?join(process.env.LOCALAPPDATA,'Programs','Python','Python312','python.exe'):'python')
const tern=process.env.TERN_EXE??(process.env.LOCALAPPDATA?join(process.env.LOCALAPPDATA,'Programs','Tern','tern.com'):'tern')
const shotCfg=process.env.TERN_ORCH_SHOT_CFG??join(tmpdir(),'tern-orch-study','shot-cfg')
const helper='src/conpty-helper.py'
function osc(verb:string,body:any){return `\x1b]877;tsp;${verb};${JSON.stringify(body)}\x1b\\`}
test('real conpty bridge passes tern acp APC output and accepts OSC877 hello',async()=>{
 if(!existsSync(py)||!existsSync(tern))return
 const p=Bun.spawn({cmd:[py,helper,tern,'acp','mock-orch'],stdin:'pipe',stdout:'pipe',stderr:'pipe',env:{...process.env,TERM_PROGRAM:'tern',TERN_CONFIG_DIR:shotCfg} as any})
 let out=Buffer.alloc(0);const reader=(async()=>{for await(const c of p.stdout)out=Buffer.concat([out,Buffer.from(c)])})()
 const write=(s:string)=>(p.stdin as any).write(Buffer.from(s))
 const until=async(pred:()=>boolean,ms=9000)=>{const t0=Date.now();while(Date.now()-t0<ms){if(pred())return true;await new Promise(r=>setTimeout(r,25))}return false}
 expect(await until(()=>out.includes('_tsp;q;'))).toBe(true)
 write(osc('r',{r:'hello',v:1,term:'tern',ver:'0.9.45',kinds:['col','row','text','md','editor','icon','button','status','seg','kbd','spinner','elapsed'],features:['blobs','settle','adopt','dock','aside','scroll','styles','flow','font','pace','tray','annotate','window'],apc:65536,credits:2,cols:120,cell:{w:8,h:17},dark:true,hour12:false}))
 expect(await until(()=>out.includes('_tsp;o;')&&out.includes('_tsp;f;'))).toBe(true)
 p.kill();await p.exited.catch(()=>{})
},12000)
