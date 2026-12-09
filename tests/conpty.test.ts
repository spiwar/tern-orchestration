import {test,expect} from 'bun:test'
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
const py=process.env.TERN_ORCH_PYTHON??(process.env.LOCALAPPDATA?join(process.env.LOCALAPPDATA,'Programs','Python','Python312','python.exe'):'python')
const tern=process.env.TERN_EXE??(process.env.LOCALAPPDATA?join(process.env.LOCALAPPDATA,'Programs','Tern','tern.com'):'tern')
const helper='src/conpty-helper.py'
function osc(verb:string,body:any){return `\x1b]877;tsp;${verb};${JSON.stringify(body)}\x1b\\`}
test('real conpty bridge passes tern acp APC output and accepts OSC877 hello',async()=>{
 if(process.platform!=='win32'||!existsSync(py)||!existsSync(tern))return
 const config=mkdtempSync(join(tmpdir(),'tern-conpty-test-'))
 try{
  const mock=join(config,'mock-acp.js')
  writeFileSync(mock,`import {createInterface} from 'node:readline'
const results={initialize:{protocolVersion:1,agentCapabilities:{},authMethods:[]},'session/new':{sessionId:'mock-session'}}
createInterface({input:process.stdin}).on('line',line=>{
 const {id,method}=JSON.parse(line)
 if(id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result:results[method]??{}})+'\\n')
})`)
  writeFileSync(join(config,'settings.json'),JSON.stringify({agents:{custom:[{id:'mock-orch',name:'Mock ACP',command:process.execPath,args:[mock]}]}}))
  const p=Bun.spawn({cmd:[py,helper,tern,'acp','mock-orch'],stdin:'pipe',stdout:'pipe',stderr:'pipe',env:{...process.env,TERM_PROGRAM:'tern',TERN_CONFIG_DIR:config}})
  let out=Buffer.alloc(0)
  const reader=(async()=>{for await(const chunk of p.stdout)out=Buffer.concat([out,Buffer.from(chunk)])})()
  const deadline=Date.now()+9000
  const until=async(pred:()=>boolean)=>{while(!pred()&&p.exitCode===null&&Date.now()<deadline)await Bun.sleep(25);return pred()}
  try{
   expect(await until(()=>out.includes('_tsp;q;'))).toBe(true)
   p.stdin.write(osc('r',{r:'hello',v:1,term:'tern',ver:'0.9.45',kinds:['col','row','text','md','editor','icon','button','status','seg','kbd','spinner','elapsed'],features:['blobs','settle','adopt','dock','aside','scroll','styles','flow','font','pace','tray','annotate','window'],apc:65536,credits:2,cols:120,cell:{w:8,h:17},dark:true,hour12:false}))
   expect(await until(()=>out.includes('_tsp;o;')&&out.includes('_tsp;f;'))).toBe(true)
  }finally{
   p.kill();await p.exited;await reader
  }
 }finally{rmSync(config,{recursive:true,force:true})}
},12000)
