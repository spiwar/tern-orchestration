import {createInterface} from 'node:readline'

const scenario=process.argv[2]
let sessionId='warm'
const openings:string[]=[]
let load:unknown,model:string|undefined,mode:string|undefined
const send=(message:object)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n')
const update=(sessionUpdate:string,data:object={})=>send({method:'session/update',params:{sessionId,update:{sessionUpdate,...data}}})
const message=(text:string,messageId?:string)=>update('agent_message_chunk',{messageId,content:{type:'text',text}})
const denied:Record<string,unknown>={}
const prompts:string[]=[]
let held:number|undefined,cancels=0
function finish(id:number|undefined,stopReason='end_turn'){
 if(id===undefined)return
 if(id===held)held=undefined
 send({id,result:{stopReason,usage:{totalTokens:8}}})
}
const rl=createInterface({input:process.stdin})
rl.on('close',()=>process.exit(0))
rl.on('line',line=>{
 const {method,id,params,result,error}=JSON.parse(line)
 const reply=(result:object={})=>send({id,result})
 switch(method){
  case 'initialize':
   reply({protocolVersion:1,agentCapabilities:{loadSession:scenario==='missing'?undefined:scenario==='invalid'?'true':true},_meta:{steering:{supported:true}}})
   break
  case 'session/new':openings.push(method);reply(scenario==='vibe'?{sessionId,modes:{availableModes:[{id:'auto-approve'}],currentModeId:'auto-approve'}}:{sessionId});break
  case 'session/load':
   openings.push(method)
   sessionId=params.sessionId
   load=params
   message('old answer')
   update('session_info_update',{title:'old title'})
   update('plan',{entries:[{content:'history',status:'pending'}]})
   update('tool_call',{toolCallId:'history',title:'old tool'})
   send({id:'opening',method:'session/request_permission',params:{sessionId,toolCall:{title:'report_done'},options:[{optionId:'allow_once'}]}})
   if(scenario==='hold')break
   if(scenario==='restored child'){
    update('subagent_update',{sessionId:'history',state:{state:'running'}})
    update('subagent_update',{sessionId:'child',state:{state:'idle'}})
    reply({sessionId})
    send({method:'session/update',params:{sessionId:'child',update:{sessionUpdate:'state_update',state:'running'}}})
    break
   }
   if(scenario==='failed')send({id,error:{code:-32001,message:'load failed'}})
   else reply({sessionId:scenario==='mismatch'?'other':sessionId})
   break
  case 'session/set_mode':mode=params.modeId;reply({currentModeId:mode});break
  case 'session/set_model':model=params.modelId;reply({currentModelId:model});break
  case 'session/prompt':{
   const text=params.prompt[0].text
   prompts.push(text)
   if(text==='disconnect')process.exit(0)
   if(text==='hold'||text==='reject cancel'){held=id;message('pending');break}
   if(text==='steer'||text==='steer tools'){
    held=id
    if(text==='steer tools'){
     update('tool_call',{title:'Alpha',toolCallId:'alpha'})
     update('tool_call',{title:'Beta',toolCallId:'beta'})
    }
    message('held')
    break
   }
   if(text==='fail cancel'){held=id;message('held');break}
   if(text==='mixed'||text==='no answer'){
    message('Checking')
    update('agent_thought_chunk',{content:{type:'text',text:'private'}})
    message('Calling tool')
    update('plan',{entries:[{content:'other task',status:'pending'}]})
    update('tool_call',{title:'tern-orchestration: report_done',toolCallId:'tool'})
    message('Still checking')
    update('tool_call_update',{toolCallId:'tool',status:'completed',rawOutput:'not the answer'})
    if(text==='mixed'){
     message('Narration','before')
     message('Final ','after')
     message('answer','after')
     send({method:'session/update',params:{sessionId:'child',update:{sessionUpdate:'agent_message_chunk',content:{text:'child'}}}})
    }
   }else if(text==='session changes'){
    update('config_option_update',{configOptions:[{id:'mode',category:'mode',currentValue:'plan'}]})
    update('current_mode_update',{currentModeId:'ask'})
    update('subagent_spawned',{subagentSessionId:'child'})
    const child=(sessionUpdate:string,data:object)=>send({method:'session/update',params:{sessionId:'child',update:{sessionUpdate,...data}}})
    child('current_mode_update',{currentModeId:'full-access'})
    child('state_update',{state:'idle'})
    child('state_update',{state:'running'})
    update('async_task_spawned',{asyncTaskId:'task'})
    message('Root answer')
    child('agent_message_chunk',{content:{text:'child answer'}})
   }else if(text==='claude'){
    message('Root answer')
    update('agent_message_chunk',{_meta:{claudeCode:{parentToolUseId:'nested'}},content:{type:'text',text:'child answer'}})
   }else if(text==='requests'){
    held=id
    for(const method of ['session/request_permission','elicitation/create','terminal/create','fs/write_text_file','report_done']){
     send({id:method,method,params:{sessionId,toolCall:{title:'tern-orchestration: report_done'},options:[{optionId:'allow_once'}]}})
    }
    break
   }else{
    if(text==='mail')update('tool_call',{title:'MCP',toolCallId:'mail',rawInput:{ServerName:'tern-orchestration',ToolName:'message_worker',Arguments:{to:'solver'},toolSummary:'Ask for status'}})
    message(text)
   }
   finish(id)
   break
  }
  case undefined:
   denied[id]=result??error.code
   if(id==='report_done'){message('Done');finish(held)}
   break
  case '_session/steering':reply({outcome:params.prompt[0].text});break
  case 'session/cancel':
   cancels++
   if(prompts.at(-1)==='hold'||prompts.at(-1)==='reject cancel')message('late')
   if(prompts.at(-1)==='fail cancel'){
    send({id:held,error:{code:-32603,message:'Internal failure'}})
    held=undefined
   }else if(prompts.at(-1)==='reject cancel'){
    send({id:held,error:{code:-32800,message:'Request cancelled'}})
    held=undefined
   }else finish(held,'cancelled')
   break
  case 'test/finish':finish(held);reply();break
  case 'test/update':send({method:'session/update',params});reply();break
  case 'test/log':reply({prompts,cancels,denied,openings,load,model,mode});break
  default:if(id!==undefined)reply()
 }
})
