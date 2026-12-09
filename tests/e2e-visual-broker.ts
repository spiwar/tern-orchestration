import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'
import {now} from '../src/types'

const dir=mkdtempSync(join(tmpdir(),'orch-e2e-broker-'))
const broker=await new Broker({dataDir:dir,runtimeFactory:(w,h,o)=>({async start(){},async stop(){}})}).start()
const t=now()
function worker(id:string,name:string,task:string,doing:string,offset:number,report=false){
 const w=broker.store.createWorker({id,name,windowKey:'e2e-window',task,pane:'4',cwd:process.cwd(),model:'gpt-6.2-sol',effort:'xhigh',mode:'full-access',status:'running',startedAt:t-offset})
 const d=broker.store.createDispatch({workerId:id,task:w.task,createdAt:t-offset})
 const rows:[string,string,'run'|'ok',number,number,string][]=[
  ['Grep','shader_passes','ok',t-offset+1000,t-offset+1800,'src/renderer/water.ts:42: export const shader_passes'],
  ['Read','src/renderer/water.ts','ok',t-offset+2000,t-offset+3300,'const normal = sampleRippleNormal(uv);'],
  ['Edit','src/renderer/water.ts',report?'ok':'run',t-offset+3600,report?t-offset+4200:0,report?'Updated 1 file.':''],
 ]
 for(const [label,target,state,t0,t1,output] of rows)broker.store.upsertTool({workerId:id,dispatchId:d.id,toolCallId:`${id}-${label}`,label,state,t0,t1:t1||undefined,target,files:target.includes('/')?[target]:[],output})
 broker.store.updateWorker(id,{status:'running',currentDoing:doing,model:'gpt-6.2-sol',effort:'xhigh',tokens:18200+offset,contextPct:7.5,toolCount:3})
 if(report){
  broker.store.transcript({workerId:id,dispatchId:d.id,kind:'thought',text:'Trace the normal buffer through the ripple pass and check where the base normal is lost.',createdAt:t-offset+400})
  broker.store.transcript({workerId:id,dispatchId:d.id,kind:'message',text:'The ripple pass now **preserves the base normal**.\n\n- Blend the ripple perturbation before packing the normal.\n- Keep the existing fallback for calm water.',createdAt:t-offset+4300})
  broker.reportDone(id,d.id,{outcome:'done',subject:'Water normals fixed',summary:'Preserved the base normal through the water ripple pass.',files_modified:['src/renderer/water.ts'],report_path:'reports/water-normals.md'})
 }
}
worker('w_tooling','Tooling','Fix water ripple normal loss and report the changed files.','Preserved water normals',19700,true)
worker('w_architecture','Architecture','Review the broker wake routing.','Reading broker wake routing',42100)
mkdirSync(join(tmpdir(),'tern-orch-study','e2e-shots'),{recursive:true})
writeFileSync(join(tmpdir(),'tern-orch-study','e2e-broker.path'),join(dir,'broker.json'))
console.log(JSON.stringify({broker:join(dir,'broker.json'),url:broker.url,token:broker.token}))
await new Promise(()=>{})
