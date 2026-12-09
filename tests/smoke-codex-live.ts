import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'

const dir=mkdtempSync(join(tmpdir(),'orch-live-'))
const broker=await new Broker({dataDir:dir,quietGraceMs:2500}).start()
const started=Date.now()
let evidence:any={ok:false,error:'not settled'}
try{
 const r=await broker.delegate({
  name:'Smoke Test',
  task:"Do not read or edit any files. Immediately call the tern-orchestration MCP tool report_done with outcome='done', subject='Live Smoke', summary='Verified live codex-acp gpt-6.2-sol xhigh with MCP report_done.' and then finish your turn.",
  cwd:process.cwd(),
  pane:'smoke-pane',
  window_key:'smoke-window',
  model:'gpt-6.2-sol',
  effort:'xhigh',
  mode:'full-access'
 }) as any
 const deadline=Date.now()+90000
 while(Date.now()<deadline){
  const w=broker.store.worker(r.worker_id)
  if(w&&['done','failed','stopped'].includes(w.status)){
   const wakes=broker.store.pendingWakesForWorker(r.worker_id)
   evidence={
    ok:w.status==='done'&&w.summary==='Verified live codex-acp gpt-6.2-sol xhigh with MCP report_done.',
    worker_id:r.worker_id,
    dispatch_id:r.dispatch_id,
    status:w.status,
    reported:broker.reported.has(r.dispatch_id),
    executedModel:w.executedModel,
    executedEffort:w.executedEffort,
    model:w.model,
    effort:w.effort,
    summary:w.summary,
    error:w.error,
    toolCount:w.toolCount,
    tokens:w.tokens,
    contextPct:w.contextPct,
    wakeText:wakes[0]?.text,
    elapsedMs:Date.now()-started,
    brokerDir:dir
   }
   break
  }
  await new Promise(x=>setTimeout(x,250))
 }
 if(evidence.ok===false&&evidence.error==='not settled'){
  const w=broker.store.worker(r.worker_id)
  evidence={ok:false,error:'timeout',worker_id:r.worker_id,dispatch_id:r.dispatch_id,status:w?.status,executedModel:w?.executedModel,executedEffort:w?.executedEffort,summary:w?.summary,workerError:w?.error,toolCount:w?.toolCount,reported:broker.reported.has(r.dispatch_id),elapsedMs:Date.now()-started,brokerDir:dir}
 }
}finally{
 await broker.stop()
}
console.log(JSON.stringify(evidence,null,2))
if(!evidence.ok)process.exit(1)
