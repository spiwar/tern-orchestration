import {expect,test} from 'bun:test'
import {acpToolIdentity,toolDetailQuery,formatWorkerToolRow,mcpCall,normalizeToolHead,normalizeToolProps,shellIntent,summarizeShellCommand,unwrapShellCommand,workerToolProps} from '../src/tool-display'
import {apc,TspProxy,workerChatBlocks,type TspEvents} from '../src/tsp-proxy'
import type {ToolEvent,TrayWorkerSnapshot,WorkerView} from '../src/types'

function frames(sf='acp',workers:TrayWorkerSnapshot[]=[]){
 const proxy=new TspProxy({workers:()=>workers,action(){}},()=>{})
 proxy.output(Buffer.from(apc('o',{id:sf,mode:'inline',role:sf==='acp'?'acp':'omp.session'})))
 let s=0
 return (...ops:any[])=>{
  const output=proxy.output(Buffer.from(apc('f',{sf,s:++s,ops})))
  return JSON.parse(Buffer.from(output).toString().slice(8,-2)).ops as any[]
 }
}
const add=(id:string,k:string,p:object,parent='main',c:any[]=[])=>['add',id,parent,null,{id,k,p,c}]
const diff=(id:string,text:string)=>({id,k:'diff',p:{text}})
type ProxyNode={id:string;k:string;p?:Record<string,unknown>;c?:ProxyNode[]}
type ProxyOp=[string,string,unknown?,unknown?,ProxyNode?]
type ProxyTreeEntry={parent:string;children:string[];props:Record<string,unknown>}
const parseProxyOps=(frame:string|Uint8Array)=>{
 const parsed:unknown=JSON.parse(Buffer.from(frame).toString().slice(8,-2))
 const ops=parsed&&typeof parsed==='object'&&'ops' in parsed?parsed.ops:undefined
 if(!Array.isArray(ops))throw new Error('Invalid TSP ops frame')
 return ops as ProxyOp[]
}
function proxyView(sf='acp',options:{workers?:TrayWorkerSnapshot[];toolDetail?:TspEvents['toolDetail']}={}){
 const injected:string[]=[]
 const proxy=new TspProxy({workers:()=>options.workers??[],action(){},toolDetail:options.toolDetail},frame=>{if(frame.startsWith('\x1b_tsp;f;'))injected.push(frame)})
 proxy.output(Buffer.from(apc('o',{id:sf,mode:'inline',role:sf==='acp'?'acp':'omp.session'})))
 const nodes=new Map<string,ProxyTreeEntry>()
 const attach=(node:ProxyNode,parent:string)=>{
  nodes.set(node.id,{parent,children:[],props:{...node.p}})
  for(const child of node.c??[]){nodes.get(node.id)!.children.push(child.id);attach(child,node.id)}
 }
 const apply=(ops:ProxyOp[])=>{
  for(const [op,id,parent,before,node] of ops){
   if(op==='add'&&node&&typeof parent==='string')attach(node,parent)
   else if(op==='del'){
    const remove=(key:string)=>{
     for(const child of [...(nodes.get(key)?.children??[])])remove(child)
     nodes.delete(key)
    }
    remove(id)
   }else if(op==='set'&&nodes.has(id)&&parent&&typeof parent==='object')Object.assign(nodes.get(id)!.props,parent)
   else if(op==='text'&&nodes.has(id)){
    const props=nodes.get(id)!.props
    props.text=parent==='append'?(typeof props.text==='string'?props.text:'')+String(before):before
   }
  }
 }
 const drain=()=>apply(injected.splice(0).flatMap(parseProxyOps))
 let s=0
 const send=(...ops:unknown[])=>{
  const forwarded=parseProxyOps(proxy.output(Buffer.from(apc('f',{sf,s:++s,ops}))))
  apply(forwarded)
  drain()
  return forwarded
 }
 const settle=async()=>{for(let i=0;i<5;i++)await Promise.resolve();drain()}
 const toggle=(id:string,combined=true)=>{
  const key=id.slice('orch.row.'.length)
  const event=combined
   ?{ev:'action',sf,id:id+'.head',act:'orch.row.toggle='+key}
   :{ev:'action',sf,id:id+'.head',act:'orch.row.toggle',value:key}
  proxy.input(Buffer.from('\x1b]877;tsp;e;'+JSON.stringify(event)+'\x1b\\'))
  drain()
 }
 const props=(id:string)=>nodes.get(id)?.props
 const text=(id:string)=>{
  const value=props(id)?.text
  return typeof value==='string'?value:undefined
 }
 return {proxy,injected,nodes,send,settle,toggle,props,text}
}
const readWorkerId='w_86b9ca05946a4645'
const ternWorker=(tool:string,id:string,key:string,target:string,result:object,extra:Record<string,unknown>={})=>add(id,'tool',{
 name:'mcp__tern-orchestration__'+tool,key,role:'omp.tool.mcp__tern-orchestration__'+tool,
 title:'tern-orchestration/'+tool,status:'done',frame:'card',collapsible:true,target,targetKind:'text',collapsed:true,...extra,
},'main',[{id:id+'.result',k:'json',p:{value:result}}])
const ternRead=(extra:Record<string,unknown>={})=>ternWorker('read_worker','read','tool:call_read_worker',
 'view="summary", worker_id="'+readWorkerId+'"',{worker_id:readWorkerId,name:'Inspector',status:'done',summary:'Reviewed the change.'},extra)
const ternList=(extra:Record<string,unknown>={})=>ternWorker('list_agents','list','tool:call_list_agents','call_mcp_tool',
 {available_agents:[{id:'codex',name:'Codex',ready:true},{id:'claude',name:'Claude',ready:true},{id:'agy',name:'Antigravity',ready:false}],sessions:[{id:'c_2',name:'Other'}]},extra)

test('access and icon inference use tool names, titles and target kinds conservatively',()=>{
 for(const [access,labels] of Object.entries({
  write:['Edit','Write','Delete','Move','Copy','Patch','Apply','NotebookEdit','apply_patch','write_file'],
  execute:['Bash','Shell','Terminal','Run','Ran','Execute','Exec','PowerShell','Eval','run_command'],
  read:['Read','Open','Grep','Glob','Search','Web','List','read_file'],
 })){
  for(const label of labels){
   const name=label.toLowerCase()
   expect(normalizeToolProps({name,title:'Activity'})).toMatchObject({name,access})
   expect(normalizeToolHead(label).access).toBe(access)
  }
 }
 for(const [title,name] of Object.entries({Bash:'bash',Run:'bash',Read:'read',Edit:'edit',Write:'write',Grep:'grep',Glob:'glob',Web:'web',List:'ls',Rg:'grep',Eval:'eval'})){
  expect(normalizeToolHead(title).name).toBe(name)
 }
 expect(normalizeToolHead('Inspect','sample.md','path')).toMatchObject({name:'read',access:'read'})
 expect(normalizeToolHead('Verify','bun test','command')).toMatchObject({name:'bash',access:'execute'})
 expect(normalizeToolHead('Rewrite instructions').access).toBeUndefined()
 expect(normalizeToolHead('Runner status').access).toBeUndefined()
 expect(normalizeToolProps({name:'custom',title:'Bash',access:'read'})).toEqual({name:'custom',title:'Bash',access:'read'})
})

test('MCP heads keep their server and values, including quoted commas and unfamiliar arguments',()=>{
 const args='worker_id="w_757d3ac0fa6b4134", view="summary"'
 const clean={title:'Read worker',name:'mcp',target:'w_757d3ac0fa6b4134 · summary',meta:['tern-orchestration']}
 for(const title of ['Called read_worker from tern-orchestration','tern-orchestration: read_worker','mcp__tern-orchestration__read_worker','tern-orchestration/read_worker']){
  expect(normalizeToolProps({title,target:args})).toEqual(clean)
 }
 for(const [tool,title] of Object.entries({list_agents:'List agents',delegate_task:'Delegate task',send_to_worker:'Send to worker',stop_worker:'Stop worker',render_widget:'Render widget'})){
  expect(normalizeToolHead('Called '+tool+' from tern-orchestration').title).toBe(title)
 }
 expect(normalizeToolProps({title:'Called lookup from catalog',target:'q="a, b", limit=3',meta:['catalog','cached']}))
  .toEqual({title:'lookup',target:'q=a, b · limit=3',name:'mcp',meta:['catalog','cached']})
 const malformed='q="a", data={"nested":true}'
 expect(normalizeToolHead('mcp__catalog__lookup',malformed).target).toBe(malformed)
 expect(normalizeToolHead('Calling report_done from tern-orchestration').title).toBe('Calling report_done from tern-orchestration')
 expect(normalizeToolHead('Error: timeout')).toEqual({title:'Error: timeout'})
 for(const path of ['src/broker.ts','./foo','../foo','C:/foo','docs/file.md','a/file.js','src/main.rs','pkg/meta.json','a/b/c','/usr/bin']){
  expect(mcpCall(path)).toBeUndefined()
 }
})

const resolveWorker=(id:string)=>id==='w_1'||id==='q_2'?'InspectorNaming':undefined
test('all coordinator tools parse nested wrappers, native roles and direct arguments without mutating inputs',()=>{
 const pins=[{quote:'First, second',badge:'Check',note:'Keep {braces}',tone:'warning'}]
 for(const [tool,title,args] of [
  ['delegate_task','Delegate task',{name:'Review',task:'Test',agent:'codex'}],
  ['send_to_worker','Steer worker',{worker_id:'w_1',task:'Run it',mode:'steer'}],
  ['reply_to_worker','Reply to worker',{question_id:'q_1',answer:'Go'}],
  ['read_worker','Read worker',{worker_id:'w_1',view:'tools'}],
  ['stop_worker','Close worker',{worker_id:'w_1',close:true}],
  ['message_session','Replied to',{reply_to:'msg_1',message:'Hello, world'}],
  ['handoff_session','Hand off',{agent:'codex',model:'gpt-5.4',next_step:'Go'}],
  ['read_handoff','Read handoff',{handoff_id:'h_1',offset:5}],
  ['render_widget','Render chart',{kind:'chart',title:'Usage'}],
  ['list_agents','List agents',{agent:'claude'}],
  ['annotate_chat','Annotate chat',{pins}],
 ] as const){
  const target=JSON.stringify(args)
  for(const source of [
   {title:'mcp__tern-orchestration__'+tool,target},
   {role:'omp.tool.'+tool,target},
   {title:'call_mcp_tool',target:'Arguments='+target+', ServerName="tern-orchestration", ToolName="'+tool+'"'},
   {title:'call_mcp_tool',target:JSON.stringify({ServerName:'tern-orchestration',ToolName:tool,Arguments:args})},
  ]){
   const original=structuredClone(source)
   expect(acpToolIdentity(source).coordinator).toMatchObject({tool,args})
   const props=normalizeToolProps(source)
   expect(props).toMatchObject({name:'mcp',title,meta:['tern-orchestration']})
   expect(props.target).not.toContain('ServerName')
   if(tool==='handoff_session')expect(props.target).toBe('GPT-5.4 · New tab · Go')
   expect(source).toEqual(original)
  }
 }
 expect(acpToolIdentity({title:'mcp__another__message_session'}).coordinator).toBeUndefined()
 expect(normalizeToolHead('tern-orchestration/annotate_chat','action=clear').title).toBe('Clear annotations')
 expect(acpToolIdentity({title:'tern-orchestration/message_session',target:'message="short…"',rawInput:{arguments:{message:'complete',to:'Peer'}}}).coordinator?.args.message).toBe('complete')
})

test('exact Tern server aliases keep coordinator identity across MCP forms without widening prefixes',()=>{
 const args={worker_id:'w_1',view:'tools'}
 const target=JSON.stringify(args)
 for(const server of ['tern-orchestration_eb856b31','tern-orchestration_5e690d87']){
  for(const source of [
   {title:'mcp__'+server+'__read_worker',target},
   {role:'omp.tool.mcp__'+server+'__read_worker',target},
   {title:server+'/read_worker',target},
   {title:'Called read_worker from '+server,target},
   {title:server+': read_worker',target},
   {title:'call_mcp_tool',target:'ServerName="'+server+'", ToolName="read_worker", Arguments='+target},
   {title:'call_mcp_tool',target:JSON.stringify({ServerName:server,ToolName:'read_worker',Arguments:args})},
   {title:'call_mcp_tool',rawInput:{ServerName:server,ToolName:'read_worker',Arguments:args}},
  ]){
   expect(acpToolIdentity(source)).toMatchObject({workerControl:true,delegate:false,coordinator:{tool:'read_worker',args}})
   expect(normalizeToolProps(source)).toMatchObject({name:'mcp',title:'Read worker',target:'w_1 · tools',meta:['tern-orchestration']})
  }
  expect(acpToolIdentity({title:'mcp__'+server+'__delegate_task',target:JSON.stringify({name:'Review',task:'Test'})}))
   .toMatchObject({delegate:true,workerControl:false,coordinator:{tool:'delegate_task'}})
  expect(acpToolIdentity({title:server+'/list_agents',target:'call_mcp_tool'}))
   .toMatchObject({delegate:false,workerControl:false,coordinator:{tool:'list_agents'}})
  expect(normalizeToolHead(server+'/send_to_worker','worker_id=w_1','command')).toEqual({
   name:'mcp',title:'Send to worker',meta:['tern-orchestration'],target:'w_1',targetKind:'text',
  })
  const identity=acpToolIdentity({title:'call_mcp_tool',target:'ServerName="'+server+'", ToolName="send_to_worker", Arguments={"worker_id":"w_1","task":"Check…"}'})
  expect(identity.coordinator).toMatchObject({tool:'send_to_worker',args:{worker_id:'w_1',task:'Check…'}})
  expect(toolDetailQuery({...identity.coordinator!,result:{dispatch_id:'d_1'}}))
   .toEqual({tool:'send_to_worker',worker_id:'w_1',dispatch_id:'d_1',prefix:'Check'})
  expect(acpToolIdentity({title:server+'/read_worker',target:'cat src/file.ts',targetKind:'command'}).coordinator).toBeUndefined()
  expect(acpToolIdentity({title:server+'/read_worker',target:'src/file.ts',targetKind:'path'}).coordinator).toBeUndefined()
  expect(acpToolIdentity({title:server+'/read_worker',target:'bun test'}).coordinator).toBeUndefined()
 }
 for(const server of [
  'tern-orchestration_eb856b3','tern-orchestration_eb856b310','tern-orchestration_EB856B31',
  'tern-orchestration_eb856b3g','tern-orchestration-eb856b31','tern-orchestration_eb856b31_extra',
  'xtern-orchestration_eb856b31','tern-orchestration_','tern-orchestration_eb856b31x',
 ]){
  for(const source of [
   {title:'mcp__'+server+'__read_worker',target},
   {role:'omp.tool.mcp__'+server+'__read_worker',target},
   {title:server+'/read_worker',target},
   {title:'Called read_worker from '+server,target},
   {title:server+': read_worker',target},
   {title:'call_mcp_tool',target:'ServerName="'+server+'", ToolName="read_worker", Arguments='+target},
  ]){
   expect(acpToolIdentity(source).coordinator).toBeUndefined()
  }
  expect(normalizeToolProps({title:'call_mcp_tool',target:'ServerName="'+server+'", ToolName="read_worker", Arguments='+target}).meta).toBeUndefined()
 }
 expect(acpToolIdentity({title:'mcp__other__read_worker',target}).coordinator).toBeUndefined()
 expect(acpToolIdentity({title:'other/read_worker',target}).coordinator).toBeUndefined()
 expect(acpToolIdentity({title:'Calling read_worker from tern-orchestration_eb856b31',target}).coordinator).toBeUndefined()
})

test('Tern summary prefixes preserve Windows paths and decode line breaks and tabs outside paths',()=>{
 const title='tern-orchestration/send_to_worker'
 const result={worker_id:'w_1',dispatch_id:'d_1',delivery:'steered'}
 for(const [summary,prefix] of [
  ['Check C:\\temp\\new files','Check C:\\temp\\new files'],
  ['Check D:\\test\\notes','Check D:\\test\\notes'],
  ['Read \\\\host\\team\\new','Read \\\\host\\team\\new'],
  ['Line 1\\nLine 2\\tend','Line 1\nLine 2\tend'],
  ['Steps:\\nOne.\\nTwo.','Steps:\nOne.\nTwo.'],
  ['Check .\\temp\\notes','Check .\\temp\\notes'],
  ['Line 1\\nC:\\temp\\new','Line 1\nC:\\temp\\new'],
 ]){
  const target='task="'+summary+'…", worker_id="w_1"'
  const call=acpToolIdentity({title,target}).coordinator!
  expect(call.args.task).toBe(prefix+'…')
  expect(toolDetailQuery({...call,result})).toEqual({tool:'send_to_worker',...result,prefix:summary})
  expect(normalizeToolProps({title,target}).target).toBe('w_1 · '+prefix.replace(/\s+/g,' ')+'…')
  expect(acpToolIdentity({title,target:JSON.stringify({task:prefix})}).coordinator?.args.task).toBe(prefix)
 }
})

test('task hydration round-trips Tern summary wire characters including literal backslashes before quotes',()=>{
 const title='tern-orchestration/send_to_worker'
 const result={worker_id:'w_1',dispatch_id:'d_1',delivery:'steered'}
 for(const prefix of ['Read C:\\My App\\tools\\new files','Line 1\\nLine 2','Left\\tRight','Keep \\"quoted\\" text']){
  const call=acpToolIdentity({title,target:'task="'+prefix+'…", worker_id="w_1"'}).coordinator!
  expect(toolDetailQuery({...call,result})).toEqual({tool:'send_to_worker',...result,prefix})
 }
})

test('tool detail queries use receipt IDs and ACP argument prefixes without empty query fields',()=>{
 const prefix='01234567890123456789012'
 const query=(tool:string,target:string,result:object)=>{
  const identity=acpToolIdentity({title:'tern-orchestration/'+tool,target})
  return toolDetailQuery({...identity.coordinator!,result})
 }
 const dispatch={worker_id:'w_1',dispatch_id:'d_1',delivery:'steered'}
 expect(query('send_to_worker','task="'+prefix+'…", worker_id="w_1"',dispatch)).toEqual({tool:'send_to_worker',...dispatch,prefix})
 expect(query('send_to_worker','worker_id=w_1',{message_id:'m_1'})).toEqual({tool:'send_to_worker',worker_id:'w_1',message_id:'m_1'})
 expect(query('send_to_worker','worker_id=w_1',{})).toBeUndefined()
 expect(query('send_to_worker','task="Complete", worker_id=w_1',dispatch)).toBeUndefined()
 expect(query('message_session','message="'+prefix+'…"',{message_id:'msg_1'})).toEqual({tool:'message_session',id:'msg_1'})
 expect(query('message_session','message="Hello"',{message_id:'msg_1'})).toBeUndefined()
 for(const tool of ['reply_to_worker'] as const){
  const args={question_id:'q_1',answer:prefix+'…'}
  expect(toolDetailQuery({tool,args})).toBeUndefined()
  expect(toolDetailQuery({tool,args,result:{}})).toBeUndefined()
  expect(toolDetailQuery({tool,args,result:{status:'pending'}})).toBeUndefined()
  expect(toolDetailQuery({tool,args,result:{worker_id:'w_1'}})).toBeUndefined()
  expect(toolDetailQuery({tool,args,result:{answer:'Confirmed'}})).toEqual({tool,id:'q_1'})
  expect(toolDetailQuery({tool,args,settled:true})).toEqual({tool,id:'q_1'})
  expect(toolDetailQuery({tool,args,settled:true,failed:true})).toBeUndefined()
  expect(query(tool,'answer="'+prefix+'…", question_id="q_1"',{ok:true})).toEqual({tool,id:'q_1'})
  expect(query(tool,'answer="Done", question_id="q_1"',{ok:true})).toBeUndefined()
 }
 expect(query('handoff_session','agent=codex, brief="Summary", …',{handoff_id:'h_1'})).toEqual({tool:'handoff_session',id:'h_1'})
 expect(query('annotate_chat','pins=[2 items]',{ids:['one','two']})).toEqual({tool:'annotate_chat',ids:'one,two'})
 expect(query('annotate_chat','action=clear',{ids:['one']})).toBeUndefined()
 expect(query('annotate_chat','quote="Test", badge="Fix", note="Detailed"',{ids:['one']})).toBeUndefined()
 expect(query('message_session','message="short…"',{ok:false,message_id:'msg_1'})).toBeUndefined()
})

test('worker delivery queries allow dispatch-free adapter turns and use message IDs for queued tasks',()=>{
 const prefix='Correct the active turn'
 const tool='send_to_worker',worker_id='w_1'
 const args={worker_id,task:prefix+'…'}
 for(const delivery of ['adapter_started','steered','started','interrupted','queued','waiting_for_tool']){
  const receipt={worker_id,delivery,dispatch_id:'d_1',message_id:'m_1'}
  const id=delivery==='queued'||delivery==='waiting_for_tool'?{message_id:'m_1'}:{dispatch_id:'d_1'}
  expect(toolDetailQuery({tool,args,result:receipt})).toEqual({tool,worker_id,delivery,prefix,...id})
 }
 const adapter={worker_id,delivery:'adapter_started'}
 expect(toolDetailQuery({tool,args,result:adapter})).toEqual({tool,...adapter,prefix})
 expect(toolDetailQuery({tool,args,result:{...adapter,dispatch_id:''}})).toEqual({tool,...adapter,prefix})
 expect(toolDetailQuery({tool,args,result:{worker_id,delivery:'steered'}})).toBeUndefined()
})

test('ACP worker controls present the same name, preview and MCP metadata across providers',()=>{
 for(const [tool,args,title,target] of [
  ['send_to_worker','mode="steer", task="Review, then\\nverify", worker_id="w_1"','Steer worker','InspectorNaming · Review, then verify'],
  ['reply_to_worker','question_id="q_2", answer="Use \\"safe\\" defaults"','Reply to worker','InspectorNaming · Use "safe" defaults'],
  ['read_worker','worker_id=w_1, offset=10, view="tools"','Read worker','InspectorNaming · tools · offset 10'],
  ['stop_worker','close=true, worker_id=w_1','Close worker','InspectorNaming'],
 ]){
  for(const source of [
   {title:'tern-orchestration: '+tool,target:args},
   {title:'mcp__tern-orchestration__'+tool,target:args},
   {title:'Called '+tool+' from tern-orchestration',target:args},
   {title:'call_mcp_tool',target:'ServerName="tern-orchestration", ToolName="'+tool+'", '+args},
   {title:'tern-orchestration/'+tool,name:'mcp__tern-orchestration__'+tool,target:args},
  ]){
   expect(normalizeToolProps(source,undefined,'acp',resolveWorker)).toEqual({name:'mcp',title,target,meta:['tern-orchestration']})
  }
 }
})

test('batch follow-ups preserve all recipients without a single delivery or detail lookup',()=>{
 const title='tern-orchestration/send_to_worker'
 const target='worker_ids=["w_1","w_2"], task="Review again", mode="steer"'
 const source={title,target}
 const call=acpToolIdentity(source).coordinator!
 expect(call.args.worker_ids).toEqual(['w_1','w_2'])
 const result={results:[{worker_id:'w_1',delivery:'steered'},{worker_id:'w_2',error:'Unavailable'}]}
 for(const props of [source,{title,rawInput:call.args}]){
  expect(normalizeToolProps(props,undefined,'acp',resolveWorker,result)).toMatchObject({
   title:'Steer workers',target:'2 recipients · Review again',meta:['tern-orchestration'],
  })
 }
 expect(normalizeToolProps({title},undefined,'acp',resolveWorker,result)).toMatchObject({title:'Send to workers',target:'2 recipients'})
 expect(toolDetailQuery({...call,args:{worker_ids:call.args.worker_ids},result:{worker_id:'w_1',dispatch_id:'d_1'}})).toBeUndefined()
})

test('sibling sends use IRC headings without becoming coordinator controls',()=>{
 const event:ToolEvent={workerId:'w_1',dispatchId:'d',label:'message_worker',target:'Scout',t0:1,state:'run'}
 expect(workerToolProps(event)).toMatchObject({name:'mcp',role:'omp.tool.irc',title:'Message worker',target:'Scout'})
 expect(acpToolIdentity({title:event.label}).coordinator).toBeUndefined()
 const reply={...event,label:'mcp__tern-orchestration__message_worker',target:'reply_to="m_2", message="Ready, now"'}
 expect(formatWorkerToolRow(reply).activity).toBe('Reply to worker m_2 · Ready, now')
 expect(workerToolProps({...event,label:'other-server/message_worker'}).role).toBeUndefined()
})

test('worker headings retain unknown IDs, bound previews and distinguish requested modes',()=>{
 const head=(tool:string,target:string)=>normalizeToolProps({title:'tern-orchestration/'+tool,target},undefined,'acp',resolveWorker)
 expect(head('read_worker','worker_id=w_missing')).toMatchObject({target:'w_missing · summary'})
 expect(head('read_worker','view=transcript, offset=0, worker_id=w_1')).toMatchObject({target:'InspectorNaming · transcript'})
 expect(head('reply_to_worker','question_id=q_missing, answer="Proceed"').target).toBe('q_missing · Proceed')
 expect(head('stop_worker','worker_id=w_missing, close=false')).toMatchObject({title:'Stop worker',target:'w_missing'})
 expect(head('send_to_worker','worker_id=w_1, mode=queue')).toMatchObject({title:'Send to worker',target:'InspectorNaming'})
 expect(head('send_to_worker','task="Verify "run" output", worker_id=w_1').target).toBe('InspectorNaming · Verify "run" output')
 expect(head('send_to_worker','worker_id=w_1, task=Check the queue').target).toBe('InspectorNaming · Check the queue')
 expect(head('send_to_worker','worker_id=w_1, mode=steer_after_tool, …')).toMatchObject({title:'Steer worker after tool',target:'InspectorNaming'})
 const task='Check\n  '+'🧪'.repeat(90)
 expect(head('send_to_worker',JSON.stringify({worker_id:'w_1',task,mode:'interrupt'})))
  .toMatchObject({title:'Interrupt worker',target:'InspectorNaming · Check '+'🧪'.repeat(73)+'…'})
})

test('delivery labels require a successful receipt for the addressed worker',()=>{
 const send=frames()
 const source={title:'tern-orchestration/send_to_worker',target:'worker_id=w_1, mode=steer'}
 const receipt={worker_id:'w_1',delivery:'steered',dispatch_id:'d_1'}
 for(const [index,value] of [
  {...receipt,ok:false},{...receipt,error:'Rejected'},{...receipt,worker_id:'w_2'},
  {delivery:'steered',description:'example'},{delivery:'steered'},{worker_id:'unrelated',delivery:'steered'},
 ].entries()){
  const [tool]=send(add('send'+index,'tool',source,'main',[{id:'result'+index,k:'json',p:{value}}]))
  expect(tool[4].p.meta).toEqual(['tern-orchestration'])
 }
 const [valid]=send(add('valid','tool',source,'main',[{id:'receipt',k:'json',p:{value:receipt}}]))
 expect(valid[4].p.meta).toEqual(['tern-orchestration','Steered'])
 expect(send(['set','valid',{target:'worker_id=w_2'}])[0][2]).toMatchObject({target:'w_2',meta:['tern-orchestration']})
 expect(send(['set','valid',{target:source.target}])[0][2].meta).toEqual(['tern-orchestration','Steered'])
 expect(send(['set','receipt',{value:{...receipt,ok:false}}])).toContainEqual(['set','valid',{meta:['tern-orchestration']}])
})

test('a late worker tool identity uses receipt text and structured results already on the node',()=>{
 const send=frames('acp',[{id:'w_1',agent:'codex',name:'InspectorNaming',status:'running',task:'Check',elapsedMs:0,toolCount:0,filesModified:[],events:[]}])
 const value={worker_id:'w_1',delivery:'steered',dispatch_id:'d_1'}
 send(add('send','tool',{title:'call_mcp_tool'}),add('out','md',{text:''},'send'))
 send(['text','out','replace',JSON.stringify(value)])
 expect(send(['set','send',{target:'Arguments={2 keys}, ServerName="tern-orchestration", ToolName="send_to_worker"'}])[0][2])
  .toMatchObject({title:'Send to worker',target:'InspectorNaming',meta:['tern-orchestration','Steered']})
 send(add('read','tool',{title:'Tool'},'main',[{id:'json',k:'json',p:{value:{worker_id:'w_1',view:'tools',offset:4}}}]))
 expect(send(['set','read',{title:'tern-orchestration/read_worker'}])[0][2])
  .toMatchObject({title:'Read worker',target:'InspectorNaming · tools · offset 4'})
})

test('legacy Antigravity wrappers require matching server and tool fields and never invent commands',()=>{
 const title='call_mcp_tool'
 const args={worker_id:'w_1',task:'Check the queue'}
 const wrapper='ServerName="tern-orchestration", ToolName="send_to_worker"'
 for(const target of [wrapper+', Arguments='+JSON.stringify(args),JSON.stringify({ServerName:'tern-orchestration',ToolName:'send_to_worker',Arguments:args})]){
  expect(normalizeToolProps({title,target,targetKind:'command'},undefined,'acp',resolveWorker))
   .toEqual({name:'mcp',title:'Send to worker',target:'InspectorNaming · Check the queue',targetKind:'text',meta:['tern-orchestration']})
 }
 for(const target of [wrapper.replace('tern-orchestration','other'),wrapper.replace('send_to_worker','unknown'),'ToolName="send_to_worker"']){
  expect(normalizeToolProps({title,target})).toEqual({title,target})
 }
 expect(normalizeToolHead('other-server/send_to_worker','worker_id=w_1, mode=steer').target).toBe('w_1 · mode=steer')
 expect(normalizeToolHead('tern-orchestration/send_to_worker','worker_id=w_1','command')).toEqual({
  name:'mcp',title:'Send to worker',meta:['tern-orchestration'],target:'w_1',targetKind:'text',
 })
})

test('shell wrappers are removed only for a recognized executable and command switch',()=>{
 for(const [raw,script] of [
  ['"C:\\Tools With Spaces\\pwsh.exe" -NoLogo -NoProfile -Command "git diff --stat"','git diff --stat'],
  ['C:\\Tools With Spaces\\pwsh.exe -NoLogo -NoProfile -Command git status','git status'],
  ["powershell.exe -NonInteractive -Command 'Get-Content file.ts'",'Get-Content file.ts'],
  ['pwsh -c echo "a  b"','echo "a  b"'],
  ['pwsh.exe -NoProfile -ExecutionPolicy Bypass -COMMAND "Get-Location"','Get-Location'],
  ['C:\\Tools\\cmd.exe /C npm test','npm test'],
  ['cmd /d /s /c "echo done"','echo done'],
  ["/bin/bash -lc 'rg \"one two\" src'",'rg "one two" src'],
  ['/bin/zsh -lc "ls src"','ls src'],
  ["sh -c 'echo a\necho b'",'echo a\necho b'],
 ]){
  expect(unwrapShellCommand(raw)).toBe(script)
  expect(normalizeToolProps({title:'Bash',target:raw,targetKind:'command'}))
   .toMatchObject({command:raw,target:script,targetKind:'command',access:'execute'})
 }
 for(const raw of ['  echo "pwsh -c ls"  ','notpwsh.exe -Command "ls"','powershell -File build.ps1','pwsh -EncodedCommand ABC','cmd /k dir','bash -l file.sh','sh -c','env sh -c "ls"']){
  expect(unwrapShellCommand(raw)).toBe(raw)
 }
})

test('command headings summarize only the actual command and keep fallback shell names',()=>{
 for(const [title,commands] of Object.entries({
  'Git diff':['git diff -- src'],'Git status':['git status -sb'],'Git log':['git log -1'],
  'Run tests':['bun test','npm.cmd test','cargo test --lib','pytest -x'],
  Typecheck:['tsc','bunx tsc --noEmit'],Search:['rg foo','Select-String foo'],
  Read:['Get-Content a.ts','cat a.ts'],List:['Get-ChildItem','ls -la'],
  PowerShell:['pwsh -c Write-Host hello'],Bash:['bash -lc "echo git status"','git statusReport','list'],
 })){
  for(const command of commands){
   expect(summarizeShellCommand(command)).toBe(title)
   expect(normalizeToolProps({title:'Bash',command,targetKind:'text'}))
    .toMatchObject({title,target:unwrapShellCommand(command),command,targetKind:'command',access:'execute'})
  }
 }
})

test('a launcher before PowerShell remains part of the displayed command',()=>{
 for(const command of ['env pwsh.exe -Command "ls"','time pwsh.exe -Command "ls"','C:\\Tools\\env.exe .\\pwsh.exe -Command "ls"','C:\\Tools\\time.exe tools\\pwsh.exe -Command "ls"']){
  expect(unwrapShellCommand(command)).toBe(command)
  expect(normalizeToolProps({title:'Bash',command})).toMatchObject({title:'Bash',target:command,command})
 }
})

test('shell intent unwraps call operators, nested wrappers and literal setup without evaluating dynamic code',()=>{
 for(const [command,script] of [
  ['& "C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "git status"','git status'],
  ["& 'C:\\Tools\\pwsh.exe' -NoLogo -NoProfile -NonInteractive -Command 'git diff --stat'",'git diff --stat'],
  ['cmd /d /s /c ""C:\\Tools\\pwsh.exe" -Command "git status""','git status'],
  ["pwsh -NoProfile -Command 'cmd /c \"bun test\"'",'bun test'],
  ["bash --noprofile --norc -c 'git status'",'git status'],
  ["bash -euxo pipefail -c 'python scripts/build.py --fast'",'python scripts/build.py --fast'],
 ]){
  expect(unwrapShellCommand(command)).toBe(script)
  expect(shellIntent(command)).toBe(shellIntent(script))
 }
 expect(shellIntent("$gitdir='safe.directory=C:/repo';$g='C:/repo';$o=\"$g/build\";git -c $gitdir diff --stat")).toBe('Git diff')
 const setup="$gitdir='safe.directory=C:/repo';$g='C:/repo'; Get-Content \"$g/log.txt\""
 expect(shellIntent(setup)).toBe('Read log.txt')
 expect(shellIntent("$gitdir='safe.directory=C:/repo'; foo; bar")).toBe('foo + …')
 expect(shellIntent("$x = 'literal'; git status && bun test")).toBe('Git status + Run tests')
 expect(shellIntent('$x = Get-Date; git status')).toBe('Git status + …')
 expect(shellIntent('git status && unknown-command')).toBe('Git status + …')
 expect(shellIntent('Invoke-Expression "git status"')).toBeUndefined()
 expect(shellIntent('bash -c "$(cat script.sh)"')).toBeUndefined()
 expect(shellIntent('if ($true) { git status }')).toBe('Git status + …')
 expect(shellIntent('pwsh -Command "if ($running) { custom-tool }"')).toBe('PowerShell · if ($running) { … }')
 expect(shellIntent('Get-Process; custom-tool')).toBe('List processes + …')
 expect(shellIntent('pwsh -File benchmark.ps1; custom-tool')).toBe('Run benchmark.ps1 + …')
 expect(shellIntent('python -c "import os; os.remove(\'x\')"')).toBe('Run Python code')
 expect(shellIntent('node -e "require(\'fs\').rmSync(\'x\')"')).toBe('Run Node code')
})

test('shell intent derives compact file and action headings for common commands',()=>{
 for(const [command,title] of [
  ['git -C repo status --short','Git status'],['git show --stat HEAD','Git show'],['git -c core.pager=cat diff --stat','Git diff'],
  ['python scripts/build.py --fast','Run build.py'],['python -m pytest -q','Run tests'],['py -3 tools/check.py','Run check.py'],
  ['bun run build','Build'],['npm run typecheck','Typecheck'],['bunx eslint src','Lint'],['cargo build --release','Build'],
  ['rg -n pattern src','Search'],['Select-String -Pattern foo -Path file.ts','Search'],
  ['Get-Content -Path file.ts','Read'],['type C:\\repo\\file.ts','Read'],['Get-ChildItem src','List'],
  ['Get-FileHash -Path file.ts -Algorithm SHA256','Hash file.ts'],['sha256sum src/file.ts','Hash file.ts'],['certutil -hashfile file.ts SHA256','Hash file.ts'],
  ['Get-Process -Name bun','List processes'],['ps aux','List processes'],['tasklist','List processes'],
  ['echo hi > out.txt','Write out.txt'],['Set-Content -Path out.txt -Value hi','Write out.txt'],
  ['cat a.ts > copy.ts','Read + Write copy.ts'],
 ])expect(shellIntent(command)).toBe(title)
 expect(shellIntent('unknown-command --flag')).toBeUndefined()
 expect(shellIntent('echo git status')).toBeUndefined()
 expect(shellIntent('git statusReport')).toBeUndefined()
 expect(shellIntent('cd repo && bun test')).toBe('Run tests')
 expect(shellIntent('git status; echo done')).toBe('Git status')
 expect(shellIntent('git status && python tools/check.py')).toBe('Git status + Run check.py')
 expect(shellIntent('$a=Get-Date')).toBeUndefined()
 expect(shellIntent('bash -l script.sh')).toBe('Run script.sh')
})

test('compound shell headings group repeats, lead with file hints and keep writes and deletes visible',()=>{
 expect(shellIntent('Get-Content a.ts; Get-Content b.ts; Get-Content c.ts; Get-Content d.ts; git status; git diff; git log'))
  .toBe('a.ts + Read ×4 + Git status (+2 more)')
 expect(shellIntent('Get-Content src/app.ts; unknown-command'))
  .toBe('Read app.ts + …')
 expect(shellIntent('Get-Content ReShade.log; ls; ls; custom-tool')).toBe('Read ReShade.log + List ×2 + …')
 expect(shellIntent('git status; git diff; git log; git show; Set-Content -Path out.txt -Value hi'))
  .toBe('Write out.txt + Git status + Git diff (+2 more)')
 expect(shellIntent('Get-Content a.ts; git status; git diff; git log; Remove-Item tmp.ts'))
  .toBe('a.ts + Read + Delete (+3 more)')
 expect(shellIntent('if ($true) { Get-Content a.ts }')).toBe('Read a.ts + …')
 expect(shellIntent('foo; bar')).toBe('foo + …')
})

test('normalized shell props carry inferred intent while preserving explicit intent and raw commands',()=>{
 const command='"C:\\Tools\\pwsh.exe" -NoProfile -Command "git status"'
 expect(normalizeToolProps({title:'Bash',target:command,targetKind:'command'})).toMatchObject({
  title:'Git status',intent:'Git status',target:'git status',command,targetKind:'command',access:'execute',
 })
 expect(normalizeToolProps({title:'Bash',intent:'Check repo',target:command,targetKind:'command'})).toMatchObject({
  title:'Bash',intent:'Check repo',target:'git status',command,
 })
 const setup="$gitdir='safe.directory=C:/repo';$g='C:/repo'; Get-Content \"$g/log.txt\""
 const wrapped="pwsh -NoProfile -Command '"+setup+"'"
 expect(workerToolProps({workerId:'w',dispatchId:'d',state:'ok',t0:1,label:setup,target:wrapped,kind:'execute'})).toMatchObject({
  title:'Read log.txt',intent:'Read log.txt',command:wrapped,targetKind:'command',
 })
 expect(workerToolProps({workerId:'w',dispatchId:'d',state:'ok',t0:1,label:setup,target:wrapped,kind:'execute'}).target).toBeUndefined()
 expect(normalizeToolProps({title:'Bash',command:wrapped})).toMatchObject({
  title:'Read log.txt',intent:'Read log.txt',command:wrapped,targetKind:'command',access:'execute',
 })
 expect(normalizeToolProps({title:'Bash',command:wrapped}).target).toBeUndefined()
 expect(normalizeToolProps({title:'PowerShell',intent:'Check repo',command:wrapped,targetKind:'command'})).toMatchObject({
  title:'PowerShell',intent:'Check repo',target:'Read log.txt',command:wrapped,targetKind:'command',
 })
 expect(formatWorkerToolRow({workerId:'w',dispatchId:'d',state:'ok',t0:1,label:setup,target:wrapped,kind:'execute'})).toMatchObject({
  label:'Read log.txt',activity:'Read log.txt',command:setup,
 })
 expect(formatWorkerToolRow({workerId:'w',dispatchId:'d',state:'ok',t0:1,label:setup,target:wrapped,kind:'execute'}).target).toBeUndefined()
 const conditional='pwsh -Command "if ($running) { custom-tool }"'
 const condition=workerToolProps({workerId:'w',dispatchId:'d',state:'ok',t0:1,label:'Bash',target:conditional,kind:'execute'})
 expect(condition).toMatchObject({title:'PowerShell · if ($running) { … }',command:conditional})
 expect(condition.target).toBeUndefined()
 const compound="$gitdir='safe.directory=C:/repo'; foo; bar"
 const compoundWrapped="pwsh -NoProfile -Command '"+compound+"'"
 expect(workerToolProps({workerId:'w',dispatchId:'d',state:'ok',t0:1,label:compound,target:compoundWrapped,kind:'execute'})).toMatchObject({
  title:'foo + …',intent:'foo + …',command:compoundWrapped,
 })
 expect(workerToolProps({workerId:'w',dispatchId:'d',state:'ok',t0:1,label:compound,target:compoundWrapped,kind:'execute'}).target).toBeUndefined()
 expect(formatWorkerToolRow({workerId:'w',dispatchId:'d',state:'ok',t0:1,label:compound,target:compoundWrapped,kind:'execute'}).activity).toBe('foo + …')
 const prose={workerId:'w',dispatchId:'d',state:'ok' as const,t0:1,label:'Check changes',target:wrapped,kind:'execute'}
 expect(workerToolProps(prose)).toMatchObject({title:'Check changes',intent:'Check changes',target:'Read log.txt',command:wrapped})
 expect(formatWorkerToolRow(prose).activity).toBe('Check changes')
 const execSetup={...prose,label:'exec_command'}
 expect(workerToolProps(execSetup)).toMatchObject({title:'Read log.txt',intent:'Read log.txt',command:wrapped})
 expect(workerToolProps(execSetup).target).toBeUndefined()
 expect(formatWorkerToolRow(execSetup).activity).toBe('Read log.txt')
 const combined="$gitdir='safe.directory=C:/repo'; git diff --stat && bun test"
 const combinedWrapped="pwsh -NoProfile -Command '"+combined+"'"
 const combinedEvent={...prose,label:'Shell',target:combinedWrapped}
 expect(workerToolProps(combinedEvent)).toMatchObject({title:'Git diff + Run tests',intent:'Git diff + Run tests'})
 expect(formatWorkerToolRow(combinedEvent).activity).toBe('Git diff + Run tests')
})

test('worker tool props keep explicit intent and tray activity uses the same shell heading',()=>{
 const command='"C:\\Tools\\pwsh.exe" -NoProfile -Command "git diff --stat"'
 const event={workerId:'w',dispatchId:'d',state:'ok' as const,t0:1,label:'exec_command',kind:'execute',target:command}
 expect(workerToolProps(event)).toMatchObject({
  title:'Git diff',intent:'Git diff',target:'git diff --stat',command,targetKind:'command',access:'execute',
 })
 expect(formatWorkerToolRow(event)).toMatchObject({label:'Git diff',activity:'Git diff --stat',command:'git diff --stat'})
 expect(workerToolProps({...event,intent:'Review the patch',label:'Review the patch'})).toMatchObject({title:'Review the patch',intent:'Review the patch'})
 expect(normalizeToolProps({title:'Review the patch',target:command,description:'Check whitespace'},undefined,'worker'))
  .toMatchObject({title:'Review the patch',intent:'Check whitespace'})
 expect(normalizeToolProps({title:'Review the patch',intent:'Review the patch',description:'Check whitespace'},undefined,'worker'))
  .toMatchObject({title:'Review the patch',intent:'Review the patch'})
 const python={...event,label:'exec_command',target:'python scripts/build.py --fast',kind:'execute'}
 expect(workerToolProps(python)).toMatchObject({title:'Run build.py',intent:'Run build.py',command:'python scripts/build.py --fast'})
 expect(formatWorkerToolRow(python)).toMatchObject({activity:'Run build.py'})
 const unknown={...event,label:'exec_command',target:'pwsh -NoProfile -Command "Write-Host hi"',kind:'execute'}
 expect(workerToolProps(unknown)).toMatchObject({title:'PowerShell',target:'Write-Host hi',command:'pwsh -NoProfile -Command "Write-Host hi"'})
 expect(formatWorkerToolRow(unknown).activity).toBe('PowerShell Write-Host hi')
})

test('ACP shows unwrapped commands without replacing provider intent or the exact copy value',()=>{
 const send=frames()
 const command='  "C:\\Tools\\pwsh.exe" -NoProfile -Command "git  diff --stat"  '
 const [tool]=send(add('s','tool',{title:'Bash',command,targetKind:'text'}))
 expect(tool[4].p).toMatchObject({title:'Git diff',target:'git  diff --stat',targetKind:'command',command})
 expect(send(['set','s',{command:'pwsh -c "bun test"'}])[0][2])
  .toMatchObject({title:'Run tests',target:'bun test',command:'pwsh -c "bun test"'})
 expect(normalizeToolProps({title:'Bash',command,intent:'Check changes',target:'Check changes',targetKind:'text'}))
  .toMatchObject({title:'Bash',command,intent:'Check changes',target:'Check changes',targetKind:'text'})
 expect(normalizeToolProps({title:'Bash',intent:'Check changes',target:command,targetKind:'command'}))
  .toMatchObject({title:'Bash',command,intent:'Check changes',target:'git  diff --stat'})
 expect(normalizeToolProps({title:command})).toMatchObject({title:'Git diff',command,target:'git  diff --stat'})
 expect(normalizeToolProps({title:'Tool',target:command})).toMatchObject({title:'Git diff',command,target:'git  diff --stat',access:'execute'})
})

test('file tool headings split spaced paths and quoted filenames while leaving prose intact',()=>{
 for(const [source,title,target] of [
  ['Read log.txt','Read','log.txt'],
  ['Read my image.png','Read','my image.png'],
  ['Read image assets.png','Read','image assets.png'],
  ['Read a folder/image assets.png','Read','a folder/image assets.png'],
  ['Read "a.png, b.png"','Read','a.png, b.png'],
  ['Read file `dir/my image.png`','Read','dir/my image.png'],
  ['Edit "notes draft.md"','Edit','notes draft.md'],
  ["Write to 'weekly report.txt'",'Write','weekly report.txt'],
  ['Edit module spec.ts:2-4','Edit','module spec.ts:2-4'],
  ['List directory "My Folder"','List','My Folder'],
  ['List my data.csv','List','my data.csv'],
 ])expect(normalizeToolHead(source)).toMatchObject({title,target,targetKind:'path'})
 expect(workerTools([{label:'Read `my image.png`',target:'my image.png'}])[0].p)
  .toMatchObject({title:'Read',target:'my image.png',targetKind:'path'})
 expect(workerTools([{label:'Read log.txt',target:'log.txt'}])[0].p)
  .toMatchObject({title:'Read',target:'log.txt',targetKind:'path'})
 for(const title of ['Read the instructions carefully','Read the instructions in notes.md','Read instructions in notes.md',
  'Edit settings for project.json','Write results to report.md','Read the file README.md','Read guide.md carefully',
  'Edit the working draft','Write to the team','List available files']){
  expect(normalizeToolHead(title).title).toBe(title)
  expect(normalizeToolHead(title).target).toBeUndefined()
 }
})

test('display path cleanup leaves raw Windows roots, commands, patterns and spans untouched',()=>{
 const path=String.raw`~/AppData\Local\Temp\foo.md:2-8`
 const clean='~/AppData/Local/Temp/foo.md:2-8'
 expect(normalizeToolHead('Read file '+path)).toMatchObject({title:'Read',target:clean,targetKind:'path'})
 expect(normalizeToolHead('Inspect',path)).toMatchObject({target:clean,targetKind:'path'})
 expect(normalizeToolHead('Edit','src\\file.ts','path').target).toBe('src/file.ts')
 for(const raw of [String.raw`D:\repo\file.ts`,String.raw`\\share\repo\file.ts`])expect(normalizeToolHead('Read',raw,'path').target).toBe(raw)
 for(const kind of ['command','pattern','query'])expect(normalizeToolHead('Scan',path,kind).target).toBe(path)
 expect(normalizeToolHead('Grep',path).targetKind).toBe('pattern')
 const target=[{t:path,tone:'accent'}]
 expect(normalizeToolProps({title:'Read sample.md',target}).target).toBe(target)
})

test('shell commands retain exact whitespace, explicit intent, timing and child overrides',()=>{
 const command=String.raw`  echo "a   b" && type .\file.ts  `
 const original={title:'Bash',target:command,targetKind:'command',intent:'Inspect output',at:17,took:98}
 expect(normalizeToolProps(original)).toEqual({...original,command,access:'execute',name:'bash'})
 expect(normalizeToolProps({name:'shell',intent:'Inspect output',target:command})).toMatchObject({command,targetKind:'command',access:'execute'})
 expect(normalizeToolProps({title:'Run project checks',command:'bun test'})).toMatchObject({intent:'Run project checks',command:'bun test',name:'bash'})
 expect(normalizeToolProps({...original,command:'actual',access:'read',name:'custom'})).toEqual({...original,command:'actual',access:'read',name:'custom'})
 expect(normalizeToolHead('Bash git status')).toMatchObject({title:'Bash',target:'git status',command:'git status',targetKind:'command'})
 expect(normalizeToolHead('PowerShell Get-Location')).toMatchObject({title:'PowerShell',command:'Get-Location',targetKind:'command',access:'execute'})
 expect(normalizeToolProps({title:'Bash',description:'Show the path',target:'pwd',targetKind:'text'})).toMatchObject({intent:'Show the path',command:'pwd'})
})

test('ACP keeps raw command and child intent on the wire, clearing derived props when a tool changes',()=>{
 const send=frames()
 const raw={title:'Verify output',name:'shell',command:'bun  test',intent:'Run checks',at:0,took:42,access:'read'}
 expect(send(add('s','tool',raw))[0][4].p).toEqual(raw)
 expect(send(['set','s',{intent:null}])).toEqual([['set','s',{intent:'Verify output'}]])
 expect(send(['set','s',{title:'Read',name:null,command:null,target:'src/file.ts'}])).toEqual([
  ['set','s',{title:'Read',name:'read',command:null,target:'src/file.ts',targetKind:'path',intent:null}],
 ])
})

test('ACP initial tree counts real diff rows once per nearest tool and preserves every child',()=>{
 const send=frames()
 const text=['diff --git a/a b/a','index 1..2','--- a/a','+++ b/a','@@ -1,2 +1,2 @@',' same','-old','+new','\\ No newline at end of file',
  '--- a/b','+++ b/b','@@ -1 +1 @@','--- code','+++ code'].join('\r\n')
 const hunks=[{oldStart:1,lines:[' same','+one','+','-two','\\ No newline at end of file']},{lines:['+++','---','', 'context']}]
 const children=[{id:'wrapper',k:'col',c:[diff('text',text),{id:'h',k:'diff',p:{hunks,text:'+ignored'}}]},
  {id:'inner',k:'tool',p:{title:'Write'},c:[diff('other','+first\n+second')]}]
 const outer={id:'outer',k:'tool',p:{title:'Edit',meta:['file.ts'],at:123,took:1000},c:children}
 const [root]=send(['add','main','acp',null,{id:'main',k:'col',c:[outer]}])
 const result=root[4].c[0]
 expect(result.p).toEqual({...outer.p,name:'edit',access:'write',meta:['file.ts','+5 −4']})
 expect(result.c[0]).toEqual(children[0])
 expect(result.c[1].p.meta).toEqual(['+2'])
})

test('ACP late diffs update a single derived stat through add, text, replace, move and deletion',()=>{
 const send=frames()
 const [first,second]=send(add('a','tool',{title:'Edit',meta:['cwd']}),add('b','tool',{title:'Patch'}))
 expect(first[4].p.meta).toEqual(['cwd'])
 expect(second[4].p.meta).toBeUndefined()
 const code=add('out','code',{text:'+not a diff'},'a')
 expect(send(code)).toEqual([code])
 const late=add('d','diff',{text:'-old'},'a')
 expect(send(late)).toEqual([late,['set','a',{meta:['cwd','−1']}]])
 const wrapper=add('group','col',{},'a',[diff('late','+one\n+two')])
 expect(send(wrapper)).toEqual([wrapper,['set','a',{meta:['cwd','+2 −1']}]])
 expect(send(['text','late','append','\n+three']).at(-1)).toEqual(['set','a',{meta:['cwd','+3 −1']}])
 expect(send(['set','d',{hunks:[{lines:['+new']}]}]).at(-1)).toEqual(['set','a',{meta:['cwd','+4']}])
 expect(send(['move','group','b',null])).toEqual([['move','group','b',null],['set','a',{meta:['cwd','+1']}],['set','b',{meta:['+3']}]])
 expect(send(['del','group'])).toEqual([['del','group'],['set','b',{meta:null}]])
 expect(send(['del','d'])).toEqual([['del','d'],['set','a',{meta:['cwd']}]])
 expect(send(add('d','diff',{hunks:[],text:'+ignored'},'a'))).toHaveLength(1)
 expect(send(['set','d',{hunks:null}]).at(-1)).toEqual(['set','a',{meta:['cwd','+1']}])
 expect(send(['del','a'])).toEqual([['del','a']])
 expect(send(add('a','tool',{title:'Read'}))[0][4].p).toEqual({title:'Read',name:'read',access:'read'})
})

test('existing child stats win over derived values even on partial sets and late adds',()=>{
 for(const stat of ['+8 −1','+8 -1','−4','-3','changed +10']){
  const send=frames()
  const meta=[stat,'fact']
  expect(send(add('a','tool',{title:'Edit',meta},'main',[diff('d','-x')]))[0][4].p.meta).toEqual(meta)
  const extra=add('extra','diff',{text:'+x'},'a')
  expect(send(extra)).toEqual([extra])
  expect(send(['set','a',{meta:['new']}])).toEqual([['set','a',{meta:['new','+1 −1']}]])
  expect(send(['set','a',{meta}])).toEqual([['set','a',{meta}]])
 }
})

test('partial ACP updates recompute inferred props from unmodified child values',()=>{
 const send=frames()
 const target='worker_id="w_1", view="summary"'
 const [mcp]=send(add('a','tool',{title:'Called read_worker from tern-orchestration',target,meta:['one']}))
 expect(mcp[4].p).toMatchObject({name:'mcp',title:'Read worker',target:'w_1 · summary',meta:['one','tern-orchestration']})
 expect(send(['set','a',{meta:['two']}])).toEqual([['set','a',{meta:['two','tern-orchestration']}]])
 expect(send(['set','a',{title:'Bash',target:'bun test'}])).toEqual([['set','a',{title:'Run tests',intent:'Run tests',target:'bun test',name:'bash',access:'execute',targetKind:'command',command:'bun test',meta:['two']}],['del','orch.row.a'],['set','a',{hidden:false}]])
 expect(send(['set','a',{access:'read',command:'bun test --watch',intent:'Check changes'}])[0][2]).toEqual({title:'Bash',access:'read',command:'bun test --watch',intent:'Check changes'})
 expect(send(['set','a',{target:'Display'}])).toEqual([['set','a',{target:'Display'}]])
 expect(send(['set','a',{took:500,status:'done'}])).toEqual([['set','a',{took:500,status:'done'}]])
})

const ansiNode=(node:any)=>node.c?.find((child:any)=>child.k==='ansi')
function workerTools(events:Partial<ToolEvent>[],surface:'acp'|'omp'='acp'){
 const view:WorkerView={
  worker:{id:'w',name:'Worker',agent:'codex',task:'Task',mode:'read-only',windowKey:'win',pane:'pane',status:'done',createdAt:1,updatedAt:800,dismissed:false,toolCount:events.length,cwd:'.',filesModified:[]},
  dispatches:[{id:'d',workerId:'w',task:'Task',createdAt:1,status:'done',reported:false}],
  transcript:[],
  tools:events.map((event,id)=>({id,workerId:'w',dispatchId:'d',state:'ok',label:'Tool',t0:10,t1:710,...event})),
 }
 return workerChatBlocks(view,false,surface).filter(node=>node.k==='tool')
}
test('worker chat uses the same heads, raw targets, timestamps and diff stats as main ACP',()=>{
 const target=String.raw`~/src\test.ts`
 const [edit,run,mcp,grep]=workerTools([
  {label:'Edit '+target,cwd:'repo',diffs:[{path:target,oldText:'same\nbefore',newText:'same\nafter\nextra'},{path:'b',oldText:'obsolete'}]},
  {label:'Check the build',target:'bun test',kind:'execute',exitCode:0},
  {label:'mcp__tern-orchestration__read_worker',target:'worker_id="w_2", view="tools"',kind:'other'},
  {label:'Grep',target:'\\w+'},
 ])
 expect(edit.p).toMatchObject({title:'Edit',name:'edit',access:'write',target:'~/src/test.ts',targetKind:'path',meta:['repo','+2 −2'],at:10,took:700})
 expect(edit.c?.map(node=>node.p?.path)).toEqual([target,'b'])
 expect(run.p).toMatchObject({intent:'Check the build',name:'bash',access:'execute',command:'bun test',targetKind:'command',exit:0,at:10,took:700})
 expect(mcp.p).toMatchObject({title:'Read worker',name:'mcp',target:'w_2 · tools',meta:['tern-orchestration']})
 expect(grep.p).toMatchObject({name:'grep',target:'\\w+',targetKind:'pattern',access:'read'})
})

test('worker chat separates raw shell labels, command targets and tool summaries',()=>{
 const command='powershell -Command "git status"'
 for(const label of [command,'git status','exec_command','Shell','Run command','Bash '+command]){
  const [node]=workerTools([{label,target:command,kind:'execute',output:'ok'}])
  expect(node.p).toMatchObject({title:'Git status',intent:'Git status',name:'bash',target:'git status',command,targetKind:'command'})
  expect(ansiNode(node)?.k).toBe('ansi')
 }
 const [titleOnly,summary]=workerTools([{label:command,kind:'execute'},{label:'Inspect changes',target:command,kind:'execute'}])
 expect(titleOnly.p).toMatchObject({title:'Git status',target:'git status',command})
 expect(summary.p).toMatchObject({title:'Inspect changes',intent:'Inspect changes',target:'git status',command})
})

test('nested Codex PowerShell fixture keeps setup out of activity, header and tray target while preserving the command',()=>{
 const command=String.raw`"C:\Tools\pwsh.exe" -Command '$gitdir='"'safe.directory=D:/work';"'$g='"'F:/Games'; "'$o="$g'"\\perf\"; python -B \""'$o/metrics.py" $o;Get-Date'`
 const script='$gitdir=\'safe.directory=D:/work\';$g=\'F:/Games\'; $o="$g\\perf"; python -B "$o/metrics.py" $o;Get-Date'
 expect(unwrapShellCommand(command)).toBe(script)
 expect(shellIntent(command)).toBe('Run metrics.py')
 const [node,nested]=workerTools([
  {label:command,target:command,kind:'execute',output:'ok'},
  {label:script,target:command,kind:'execute',output:'ok'},
 ])
 for(const item of [node,nested]){
  expect(item.p).toMatchObject({title:'Run metrics.py',intent:'Run metrics.py',command,targetKind:'command'})
  expect(item.p?.target).toBeUndefined()
  expect(ansiNode(item)?.k).toBe('ansi')
 }
 const event={workerId:'w',dispatchId:'d',state:'ok' as const,t0:1,label:'exec_command',target:command,kind:'execute'}
 expect(workerToolProps(event)).toMatchObject({title:'Run metrics.py',intent:'Run metrics.py',command,targetKind:'command'})
 expect(workerToolProps(event).target).toBeUndefined()
 expect(formatWorkerToolRow(event)).toMatchObject({label:'Run metrics.py',activity:'Run metrics.py',command:script})
 expect(formatWorkerToolRow(event).target).toBeUndefined()
 const explicit={...event,label:'Check metrics',intent:'Check metrics'}
 expect(workerToolProps(explicit)).toMatchObject({title:'Check metrics',intent:'Check metrics',target:'Run metrics.py',command,targetKind:'command'})
 expect(formatWorkerToolRow(explicit).activity).toBe('Check metrics')
 expect(normalizeToolProps({title:'PowerShell',intent:'Check metrics',command,targetKind:'command'})).toMatchObject({
  title:'PowerShell',intent:'Check metrics',target:'Run metrics.py',command,targetKind:'command',
 })
})

test('summary-only labels have no copy command or tape command',()=>{
 for(const label of ['Run tests','Run project checks','Execute tests','CI/CD','CI/CD checks','qa/release','Build\\Deploy','Run pytest for modified files','Run git diff for review',
  'PowerShell checks','Ran pytest for modified files','Bash checks','Shell diagnostics','Terminal setup','Ran git status for review']){
  expect(normalizeToolHead(label)).toMatchObject({title:label})
  expect(normalizeToolHead(label).command).toBeUndefined()
  expect(normalizeToolProps({name:'bash',title:label}).command).toBeUndefined()
  expect(normalizeToolProps({title:label,targetKind:'command'}).command).toBeUndefined()
  for(const kind of [undefined,'execute']){
   const [node]=workerTools([{label,kind}])
   expect(node.p?.title).toBe(label)
   expect(node.p?.command).toBeUndefined()
   expect(node.p?.target).toBeUndefined()
   const row=formatWorkerToolRow({workerId:'w',dispatchId:'d',label,kind,state:'ok',t0:1})
   expect(row.activity).toBe(label)
   expect(row.command).toBeUndefined()
  }
 }
 expect(normalizeToolProps({title:'Run tests',command:'bun test'})).toMatchObject({title:'Run tests',command:'bun test'})
 const title='Run pytest for modified files'
 expect(normalizeToolProps({title,command:'pytest tests'})).toMatchObject({title,intent:title,command:'pytest tests'})
})

test('ACP summary changes clear derived commands and preserve supplied command inputs',()=>{
 const send=frames()
 const [tool]=send(add('s','tool',{title:'Bash git status'}))
 expect(tool[4].p.command).toBe('git status')
 expect(send(['set','s',{title:'PowerShell checks'}])[0][2])
  .toMatchObject({title:'PowerShell checks',target:null,targetKind:null,command:null})
 const target='pytest tests/test_file.py'
 const title='Ran pytest for modified files'
 expect(send(['set','s',{title,target}])[0][2]).toMatchObject({title,target,targetKind:'command',command:target})
 expect(send(['set','s',{target:null}])[0][2]).toMatchObject({target:null,targetKind:null,command:null})
 const command='pwsh -c "Get-Location"'
 expect(normalizeToolProps({title:'PowerShell checks',command}).command).toBe(command)
})

test('worker summaries need a supplied target even when they match an inline ACP command',()=>{
 for(const kind of ['execute',undefined]){
  const label='Ran pytest'
  const [summary,actual]=workerTools([{label,kind},{label,kind,target:'pytest'}])
  expect(summary.p?.title).toBe(label)
  expect(summary.p?.command).toBeUndefined()
  expect(summary.p?.target).toBeUndefined()
  expect(actual.p).toMatchObject({target:'pytest',targetKind:'command',command:'pytest'})
 }
})

test('shell summaries keep supplied commands and do not turn their verbs into paths',()=>{
 const label='List sources',target='ls src'
 const expected={title:label,intent:label,command:target,target,targetKind:'command',access:'execute'}
 for(const kind of ['execute',undefined]){
  const [node]=workerTools([{label,target,kind,output:'a.ts'}])
  expect(node.p).toMatchObject(expected)
  expect(ansiNode(node)?.k).toBe('ansi')
 }
 expect(normalizeToolHead(label,target)).toMatchObject(expected)
 expect(normalizeToolHead(label,target,'path').command).toBeUndefined()
 const [summary]=workerTools([{label,kind:'execute'}])
 expect(summary.p?.title).toBe(label)
 expect(summary.p?.command).toBeUndefined()
})

test('PowerShell display handles long multiline bodies and clipped closing quotes without changing the copy value',()=>{
 const prefix='"pwsh.exe" -NoProfile -Command "'
 const body="Write-Output 'two  spaces'\r\n  Write-Output '"+'pattern'.repeat(2400)+"'\nGet-ChildItem"
 const full=prefix+body+'"'
 for(const [command,script] of [
  [full,body],
  [full.slice(0,4096),full.slice(prefix.length,4096)],
  [full.slice(0,16384),full.slice(prefix.length,16384)],
  [prefix+'git diff --stat\nWrite-Output "done""','git diff --stat\nWrite-Output "done"'],
 ]){
  expect(unwrapShellCommand(command)).toBe(script)
  const [worker]=workerTools([{label:'Shell',target:command,kind:'execute'}])
  for(const props of [worker.p,normalizeToolProps({title:'Bash',command})]){
   expect(props?.target).toBe(script)
   expect(props?.command).toBe(command)
   expect(props?.targetKind).toBe('command')
  }
 }
})

test('a literal ls command without a kind differs from a list tool with a path',()=>{
 const [shell,list,summary]=workerTools([{label:'ls src',output:'a.ts'},{label:'List files src'},{label:'ls src',kind:'execute'}])
 const expected={title:'List',target:'ls src',targetKind:'command',command:'ls src',access:'execute'}
 expect(shell.p).toMatchObject(expected)
 expect(ansiNode(shell)?.k).toBe('ansi')
 expect(normalizeToolHead('ls src')).toMatchObject(expected)
 expect(list.p).toMatchObject({title:'List',target:'src',targetKind:'path',access:'read'})
 expect(list.p?.command).toBeUndefined()
 expect(summary.p?.command).toBeUndefined()
})

test('slash labels only get a copy command when the executable is supplied',()=>{
 for(const label of ['CI/CD','CI/CD checks']){
  const [summary,actual]=workerTools([{label,kind:'execute'},{label,kind:'execute',target:'bun test'}])
  expect(summary.p?.command).toBeUndefined()
  expect(actual.p).toMatchObject({title:label,intent:label,command:'bun test',targetKind:'command'})
 }
 for(const label of ['bin/test','foo/bar','scripts/build']){
  expect(mcpCall(label)).toBeUndefined()
  const [summary]=workerTools([{label,kind:'execute',output:'ok'}])
  expect(summary.p?.command).toBeUndefined()
  expect(summary.p?.target).toBeUndefined()
  expect(ansiNode(summary)?.k).toBe('ansi')
  for(const target of [label,label+' --check']){
   const [node]=workerTools([{label,kind:'execute',target,output:'ok'}])
   expect(node.p).toMatchObject({name:'bash',command:target,targetKind:'command',access:'execute'})
   expect(node.p?.intent).toBeUndefined()
   expect(ansiNode(node)?.k).toBe('ansi')
  }
 }
 const title='my-tools/run'
 expect(normalizeToolProps({title,command:title})).toMatchObject({name:'bash',command:title,access:'execute'})
 expect(normalizeToolProps({title,targetKind:'command'}).command).toBeUndefined()
 expect(normalizeToolHead(title,title,'command')).toMatchObject({name:'bash',command:title,access:'execute'})
 for(const target of [title,title+' --check','pwsh -c "git status"']){
  const [node]=workerTools([{label:title,kind:'execute',target,output:'ok'}])
  expect(node.p).toMatchObject({name:'bash',command:target,access:'execute'})
  expect(ansiNode(node)?.k).toBe('ansi')
 }
 expect(normalizeToolProps({name:'mcp',title:'catalog/lookup'})).toMatchObject({name:'mcp',title:'lookup',meta:['catalog']})
})

test('MCP workers with execute kind display code instead of a terminal while running and settled',()=>{
 for(const label of ['tern-orchestration/report_done','tern-orchestration: report_done','mcp__tern-orchestration__report_done','Called report_done from tern-orchestration']){
  for(const state of ['run','ok','err'] as const){
   const target=state==='ok'?'dispatch_id="d1"':undefined
   const [node]=workerTools([{label,kind:'execute',state,target,output:'{"ok":true}'}])
   expect(node.p).toMatchObject({title:'Report done',name:'mcp',meta:['tern-orchestration']})
   expect(node.p?.command).toBeUndefined()
   expect(node.c).toMatchObject([{k:'code',p:{text:'{"ok":true}'}}])
  }
 }
})

test('native omp tool adds, updates and nested diffs retain their original props',()=>{
 const send=frames('s:9')
 const target=String.raw`~/src\test.ts`
 const ops=[add('t','tool',{title:'Edit',target,targetKind:'path'},'main',[diff('d','+one')]),
  add('m','tool',{title:'Called read_worker from tern-orchestration',target:'worker_id="w_2"'}),
  ['set','t',{title:'Bash bun test'}],add('late','diff',{hunks:[{lines:['-one']}]},'t')]
 const rendered=send(...ops)
 expect(rendered.slice(0,ops.length)).toEqual(ops)
 expect(rendered).toContainEqual(['add','orch.row.m','main','m',expect.anything()])
})

test('omp worker edits and writes carry recorded changes and timing without ACP badges',()=>{
 const target=String.raw`~/src\test.ts`
 const [edit,write]=workerTools([
  {label:'Edit',kind:'edit',target,cwd:'repo',diffs:[{path:target,oldText:'before',newText:'after\nextra'},{path:'b',oldText:'obsolete'}]},
  {label:'Write file new.ts',t0:25,t1:50,diffs:[{path:'new.ts',newText:'added'}]},
 ],'omp')
 expect(edit.p).toMatchObject({title:'Edit',name:'edit',target:'~/src/test.ts',targetKind:'path',access:'write',meta:['repo','+2 −2'],at:10,took:700})
 expect(edit.c?.map(node=>node.p?.path)).toEqual([target,'b'])
 expect(edit.p?.badges).toBeUndefined()
 expect(write.p).toMatchObject({name:'write',target:'new.ts',access:'write',meta:['+1'],at:25,took:25})
})

test('Tern ACP read_worker and list_agents render custom rows without native detail queries',()=>{
 const queries:unknown[]=[]
 const view=proxyView('acp',{
  workers:[{id:readWorkerId,agent:'codex',name:'Inspector',status:'running',task:'Check',elapsedMs:0,toolCount:0,filesModified:[],events:[]}],
  toolDetail:async query=>{queries.push(query);return undefined},
 })
 const [readOp]=view.send(ternRead())
 expect(readOp[4]?.p).toMatchObject({name:'mcp',title:'Read worker',target:'Inspector · summary',meta:['tern-orchestration']})
 expect(view.props('read')?.hidden).toBe(true)
 expect(view.props('orch.row.read')?.role).toBe('orch.row')
 expect(view.text('orch.row.read.verb')).toBe('Read')
 expect(view.text('orch.row.read.target')).toBe('Inspector')
 expect(view.text('orch.row.read.meta')).toBe('· summary')
 expect(view.text('orch.row.read.preview')).toBe('Reviewed the change.')
 expect(view.text('orch.row.read.chev')).toBe('▸')
 expect(view.props('orch.row.read.head')?.actions).toEqual({click:'orch.row.toggle=read'})
 view.toggle('orch.row.read')
 expect(view.props('orch.row.read')?.role).toBe('orch.row.open')
 expect(view.text('orch.row.read.body')).toBe('Reviewed the change.')
 expect(view.text('orch.row.read.preview')).toBeUndefined()
 expect(view.text('orch.row.read.chev')).toBe('▾')
 expect(view.props('orch.row.read.open')?.actions).toEqual({click:'tray.open='+readWorkerId})
 view.toggle('orch.row.read',false)
 expect(view.props('orch.row.read')?.role).toBe('orch.row')
 expect(view.text('orch.row.read.body')).toBeUndefined()

 const [listOp]=view.send(ternList())
 expect(listOp[4]?.p).toMatchObject({name:'mcp',title:'List agents',meta:['tern-orchestration']})
 expect(view.props('list')?.hidden).toBe(true)
 expect(view.props('orch.row.list')?.role).toBe('orch.row')
 expect(view.text('orch.row.list.verb')).toBe('List agents')
 expect(view.text('orch.row.list.meta')).toBe('· 2 ready · 1 peer session')
 expect(view.text('orch.row.list.chev')).toBe('▸')
 expect(view.props('orch.row.list.head')?.actions).toEqual({click:'orch.row.toggle=list'})
 view.toggle('orch.row.list',false)
 expect(view.props('orch.row.list')?.role).toBe('orch.row.open')
 expect(view.text('orch.row.list.agent.0')).toBe('Codex')
 expect(view.text('orch.row.list.agent.1')).toBe('Claude')
 expect(view.text('orch.row.list.peer.0')).toBe('Peer: Other')
 view.toggle('orch.row.list')
 expect(view.props('orch.row.list')?.role).toBe('orch.row')
 expect(view.props('orch.row.list.agent.0')).toBeUndefined()
 expect(queries).toEqual([])
})

test('Tern ACP partial identity patches hydrate custom rows while errors keep native rows',()=>{
 const queries:unknown[]=[]
 const view=proxyView('acp',{toolDetail:async query=>{queries.push(query);return undefined}})
 view.send(add('read','tool',{
  name:'mcp__tern-orchestration__read_worker',key:'tool:call_read_worker',role:'omp.tool.mcp__tern-orchestration__read_worker',
  title:'tern-orchestration/read_worker',status:'running',frame:'inline',
  target:'view="summary", worker_id="'+readWorkerId+'"',targetKind:'text',
 }))
 expect(view.props('read')?.hidden).toBe(true)
 expect(view.props('orch.row.read')?.role).toBe('orch.row')
 expect(view.text('orch.row.read.verb')).toBe('Read')
 expect(view.text('orch.row.read.target')).toBe(readWorkerId)
 expect(view.text('orch.row.read.chev')).toBeUndefined()
 view.send(['add','read.result','read',null,{id:'read.result',k:'json',p:{value:{worker_id:readWorkerId,name:'Inspector',status:'done',summary:'Reviewed the change.'}}}])
 view.send(['set','read',{status:'done',frame:'card',collapsible:true,collapsed:true}])
 expect(view.text('orch.row.read.target')).toBe('Inspector')
 expect(view.text('orch.row.read.preview')).toBe('Reviewed the change.')
 expect(view.text('orch.row.read.chev')).toBe('▸')
 view.toggle('orch.row.read')
 expect(view.text('orch.row.read.body')).toBe('Reviewed the change.')

 view.send(add('list','tool',{
  name:'mcp__tern-orchestration__list_agents',key:'tool:call_list_agents',role:'omp.tool.mcp__tern-orchestration__list_agents',
  title:'tern-orchestration/list_agents',status:'running',frame:'inline',target:'call_mcp_tool',targetKind:'text',
 }))
 expect(view.props('list')?.hidden).toBe(true)
 expect(view.props('orch.row.list')?.role).toBe('orch.row')
 expect(view.text('orch.row.list.verb')).toBe('List agents')
 view.send(['add','list.result','list',null,{id:'list.result',k:'json',p:{value:{available_agents:[{id:'codex',name:'Codex',ready:true}],sessions:[{id:'c_2',name:'Other'}]}}}])
 view.send(['set','list',{status:'done',frame:'card',collapsible:true,collapsed:true}])
 expect(view.text('orch.row.list.meta')).toBe('· 1 ready · 1 peer session')
 expect(view.text('orch.row.list.chev')).toBe('▸')
 view.toggle('orch.row.list')
 expect(view.text('orch.row.list.agent.0')).toBe('Codex')
 expect(view.text('orch.row.list.peer.0')).toBe('Peer: Other')

 const [failedOp]=view.send(add('failedRead','tool',{
  name:'mcp__tern-orchestration__read_worker',key:'tool:call_failed_read',role:'omp.tool.mcp__tern-orchestration__read_worker',
  title:'tern-orchestration/read_worker',status:'failed',tone:'error',frame:'card',
  target:'view="summary", worker_id="'+readWorkerId+'"',targetKind:'text',
 },'main',[{id:'failedRead.error',k:'text',p:{role:'omp.tool.error',text:'Error: denied'}}]))
 expect(failedOp[4]?.p).toMatchObject({status:'failed',tone:'error',role:'omp.tool.mcp__tern-orchestration__read_worker'})
 expect(view.props('failedRead')?.hidden).not.toBe(true)
 expect(view.props('orch.row.failedRead')).toBeUndefined()
 view.send(ternWorker('list_agents','failedList','tool:call_failed_list','call_mcp_tool',{ok:false,error:'denied'}))
 expect(view.props('failedList')?.hidden).not.toBe(true)
 expect(view.props('orch.row.failedList')).toBeUndefined()
 expect(queries).toEqual([])
})

test('remote tools classify across ACP and wrapped native forms with parsed arguments',()=>{
 const args={host:'alpha',argv:['git','status'],cwd:'/repo'}
 for(const source of [
  {title:'mcp__tern-orchestration__remote_exec',target:JSON.stringify(args)},
  {title:'tern-orchestration/remote_exec',target:'host="alpha", argv=["git","status"], cwd="/repo"'},
  {title:'call_mcp_tool',target:'ServerName="tern-orchestration", ToolName="remote_exec", Arguments='+JSON.stringify(args)},
 ]){
  expect(acpToolIdentity(source).coordinator).toMatchObject({tool:'remote_exec',args})
 }
 expect(acpToolIdentity({role:'omp.tool.remote_exec',name:'remote_exec',title:'remote_exec',target:'remote_exec intent',key:'call_1'}).coordinator)
  .toMatchObject({tool:'remote_exec'})
 expect(normalizeToolProps({title:'tern-orchestration/remote_exec',target:'host="alpha", argv=["git","status"], cwd="/repo"'}))
  .toMatchObject({name:'mcp',title:'Run remote',target:'alpha',meta:['tern-orchestration']})
 expect(toolDetailQuery({tool:'remote_exec',args,settled:true,nativeKey:'call_1'})).toEqual({tool:'omp',id:'call_1',name:'remote_exec'})
 expect(toolDetailQuery({tool:'remote_exec',args,settled:true})).toBeUndefined()
 expect(normalizeToolProps({title:'tern-orchestration/remote_job',target:JSON.stringify({action:'output',job_id:'rj_1',stream:'stderr',offset:10})}))
  .toMatchObject({title:'Read job output',target:'stderr · offset 10'})
 expect(normalizeToolProps({title:'tern-orchestration/remote_transfer',target:JSON.stringify({
  source:{host:'local',path:'C:/a'},destination:{host:'alpha',path:'/b'},strategy:'snapshot',
 })})).toMatchObject({title:'Transfer files',target:'local · alpha · snapshot'})
})

test('native omp concise tools still apply their key for detail queries and fallback rows',async()=>{
 const queries:unknown[]=[]
 const view=proxyView('omp',{toolDetail:async query=>{
  queries.push(query)
  if(query.tool==='omp'&&query.name==='read_worker'){
   return {args:{worker_id:readWorkerId,view:'summary'},result:{worker_id:readWorkerId,view:'summary',summary:'Native summary.',total_chars:1200}}
  }
  return undefined
 }})
 const concise=(key:string,name:string,target:string)=>({
  name,role:'omp.tool.'+name,key,title:name,target,targetKind:'text',status:'done',frame:'inline',collapsible:true,collapsed:true,
 })
 view.send(['add','main','omp',null,{id:'main',k:'col'}])
 view.send(add('main.tool:read','tool',concise('tool:call_read','read_worker','Read worker summary')))
 await view.settle()
 expect(queries).toEqual([{tool:'omp',id:'tool:call_read',name:'read_worker'}])
 expect(view.props('main.tool:read')?.hidden).toBe(true)
 const readRow=[...view.nodes.keys()].find(id=>id.startsWith('orch.row.')&&view.text(id+'.verb')==='Read')
 expect(readRow).toBe('orch.row.main%2Etool:read')
 view.toggle(readRow!)
 expect(view.text(readRow!+'.body')).toBe('Native summary.')

 view.send(add('main.tool:list','tool',concise('tool:call_list','list_agents','List available agents')))
 await view.settle()
 expect(queries).toEqual([
  {tool:'omp',id:'tool:call_read',name:'read_worker'},
  {tool:'omp',id:'tool:call_list',name:'list_agents'},
 ])
 expect(view.props('main.tool:list')).toMatchObject({collapsible:true,collapsed:true})
 expect(view.props('main.tool:list')?.hidden).not.toBe(true)
 expect(view.props('orch.row.main%2Etool:list')).toBeUndefined()
})
