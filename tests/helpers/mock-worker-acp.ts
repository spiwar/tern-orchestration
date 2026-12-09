import {appendFileSync} from 'node:fs'

let buf='';let session='sess-1';let prompts=0
let resolvePermission:((result:any)=>void)|undefined
function send(x:any){process.stdout.write(JSON.stringify(x)+'\n')}
function notify(update:any){send({jsonrpc:'2.0',method:'session/update',params:{sessionId:session,update}})}
function requestPermission(toolCallId:string,name?:string){
 return new Promise<any>(resolve=>{
  resolvePermission=resolve
  send({jsonrpc:'2.0',id:'permission',method:'session/request_permission',params:{sessionId:session,toolCall:{toolCallId,name},options:[
   {optionId:'deny',kind:'reject_once'}, {optionId:'approve',kind:'allow_session'}
  ]}})
 })
}
async function broker(path:string,body:any){const b=JSON.parse(await Bun.file(process.env.TERN_ORCH_BROKER!).text());const r=await fetch(b.url+path,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${b.token}`},body:JSON.stringify(body)});return r.json()}
async function prompt(id:number,params:any){
 prompts++;const text=typeof params.prompt==='string'?params.prompt:(params.prompt?.[0]?.text??'');const dispatch=(text.match(/dispatch (w?d?[_a-z0-9]+)/i)?.[1]??'').includes('d_')?text.match(/dispatch ([a-z]_[a-z0-9]+)/i)?.[1]:(text.match(/dispatch ([^\s.]+)/)?.[1]??'')
 notify({sessionUpdate:'tool_call',toolCallId:'tc1',title:'Grep',rawInput:{command:'rg  normal\n src/a.ts'},locations:[{path:'src/a.ts'}]})
 notify({sessionUpdate:'tool_call_update',toolCallId:'tc1',status:'completed',content:[{type:'content',content:{type:'text',text:'match\n'+'x'.repeat(3000)}}]})
 notify({sessionUpdate:'usage_update',used:3200,size:160000})
 const behavior=process.env.MOCK_WORKER_BEHAVIOR??'report'
 let shouldReport=behavior==='report'||behavior==='report-hold'
 if(behavior==='report-permission'){
  notify({sessionUpdate:'tool_call',toolCallId:'tc-rd',title:process.env.MOCK_WORKER_RECEIPT?'Report result':'tern-orchestration: report_done'})
  notify({sessionUpdate:'tool_call',toolCallId:'tc-other',title:'Other tool'})
  const result=await requestPermission('tc-rd',process.env.MOCK_WORKER_RECEIPT?'mcp__tern-orchestration__report_done':undefined)
  shouldReport=result.outcome?.outcome==='selected'&&result.outcome.optionId==='approve'
 }
 if(behavior==='write-permission'){
  notify({sessionUpdate:'tool_call',toolCallId:'tc-wr',title:'Write foo.txt'})
  notify({sessionUpdate:'tool_call',toolCallId:'tc-other',title:'tern-orchestration: report_done'})
  const result=await requestPermission('tc-wr')
  notify({sessionUpdate:'agent_message_chunk',content:{type:'text',text:`Permission ${result.outcome?.outcome}. `}})
 }
 if(shouldReport)await broker('/api/worker/report',{worker_id:process.env.TERN_ORCH_WORKER_ID,dispatch_id:dispatch,report:{outcome:'done',subject:'Mock complete',summary:`Finished prompt ${prompts}.`,files_modified:['src/a.ts']}})
 if(behavior==='ask'){const r=await broker('/api/worker/ask',{worker_id:process.env.TERN_ORCH_WORKER_ID,dispatch_id:dispatch,question:'Pick a direction?',options:['a','b']});notify({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'answer '+r.answer}})}
 if(behavior==='hold'||behavior==='report-hold')return
 notify({sessionUpdate:'agent_message_chunk',content:{type:'text',text:behavior==='silent'?'raw unreported output':`mock output ${prompts}`}})
 send({jsonrpc:'2.0',id,result:{stopReason:'end_turn'}})
}
process.stdin.on('data',d=>{
 buf+=d.toString();let i
 while((i=buf.indexOf('\n'))>=0){
  const line=buf.slice(0,i).trim();buf=buf.slice(i+1);if(!line)continue
  const m=JSON.parse(line)
  if(process.env.MOCK_WORKER_RECEIPT&&m.method)appendFileSync(process.env.MOCK_WORKER_RECEIPT,JSON.stringify({method:m.method,params:m.params,codexConfig:process.env.CODEX_CONFIG})+'\n')
  if(m.id==='permission'){resolvePermission?.(m.result);resolvePermission=undefined}
  else if(m.method==='initialize')send({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1}})
  else if(m.method==='session/new')send({jsonrpc:'2.0',id:m.id,result:{sessionId:session,models:{currentModelId:'mock-model'},configOptions:[{id:'reasoning_effort',value:'high'}],modes:process.env.MOCK_WORKER_RECEIPT?{availableModes:[{id:'plan'}]}:undefined}})
  else if(m.method==='session/prompt')void prompt(m.id,m.params)
  else if(m.id!==undefined)send({jsonrpc:'2.0',id:m.id,result:{}})
 }
})
