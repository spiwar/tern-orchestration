import {appendFileSync} from 'node:fs'

const sessionId='parity-session'
const agent=process.env.PARITY_AGENT
const resume=process.env.PARITY_LOAD
const vendorModel=agent==='agy'?'gemini-4-hydrogen':agent==='copilot'?'copilot-model':'gpt-6.2-sol'
const uri='https://agentclientprotocol.com/protocol/session-modes#'
const modes=[{id:uri+'agent'},{id:uri+'plan'}]
const configOptions=[
 {id:'engine',category:'model',currentValue:'default-model',options:[{options:[{value:vendorModel,name:agent==='agy'?'Gemini 4 Hydrogen':vendorModel},{value:'default-model'}]}]},
 {id:'reasoning_depth',category:'thinking',currentValue:'High',options:[{value:'Low'},{value:'High'}]},
 ...(process.env.PARITY_PERMISSIONS?[
  {id:'mode',category:'mode',currentValue:uri+'agent',options:modes.map(mode=>({value:mode.id}))},
  {id:'allow_all',category:'permissions',currentValue:process.env.PARITY_PERMISSIONS,options:['off','auto','on'].map(value=>({value}))},
 ]:[]),
]
const selected=new Map<string,string>()
const options=()=>configOptions.map(option=>({...option,currentValue:selected.get(option.id)??option.currentValue}))
const send=(m:object)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\n')
const reply=(id:unknown,result:object)=>send({id,result})
const update=(sessionUpdate:string,fields:object={})=>send({method:'session/update',params:{sessionId,update:{sessionUpdate,...fields}}})
const message=(text:string)=>update('agent_message_chunk',{content:{type:'text',text}})
let finishQuestion:((result:any)=>void)|undefined

async function prompt(m:any){
 const task=String(m.params.prompt[0].text).split('Prior work')[0]
 if(task.includes('Lazy options')){
  update('config_option_update',{configOptions:options()})
  const deadline=Date.now()+1000
  while(!selected.has('reasoning_depth')&&Date.now()<deadline)await Bun.sleep(5)
 }
 if(task.includes('Remove plan'))update('plan_removed')
 else if(task.includes('Render plan')){
  update('plan',{entries:[{content:'Draft',status:'pending',priority:'high'}]})
  update('plan_update',{entries:[{content:'Draft',status:'completed',priority:'high'},{content:'Review',status:'in_progress'}]})
  update('tool_call',{toolCallId:'edit',title:'Edit file',kind:'edit',content:[{type:'diff',path:'a.ts',oldText:'old\n',newText:'new\n'}]})
  update('tool_call_update',{toolCallId:'edit',status:'completed',content:[{type:'diff',path:'b.ts',newText:'added\n'}]})
  update('tool_call',{toolCallId:'shell',title:'Run command',kind:'execute',rawInput:{CommandLine:'bun --version',WorkingDirectory:'workspace'}})
  const text='one output\n<shellId: example completed with exit code 3>'
  update('tool_call_update',{toolCallId:'shell',status:'completed',rawOutput:agent==='agy'?{combinedOutput:'one output',exit_code:3}:{content:[{type:'text',text}]},content:[{type:'content',content:{type:'text',text}}]})
  update('compaction_update',{status:'completed',summary:'Retained relevant context.'})
  update('compaction_summary_chunk',{content:{type:'text',text:'Summary fragment.'}})
  update('current_mode_update',{currentModeId:uri+'agent'})
  update('session_info_update',{title:'Provider-generated title'})
 }
 if(task.includes('Ask question')){
  const answer=await new Promise<any>(resolve=>{
   finishQuestion=resolve
   if(agent==='agy')send({id:'input',method:'session/request_permission',params:{sessionId,
    toolCall:{toolCallId:'interaction_choice',rawInput:{question:'Pick a plan'}},options:[{optionId:'accept-a',name:'Plan A',kind:'allow_once'},{optionId:'accept-b',name:'Plan B',kind:'allow_once'}],
   }})
   else send({id:'input',method:'elicitation/create',params:{sessionId,mode:'form',message:'Choose a strategy',requestedSchema:{type:'object',required:['strategy'],properties:{strategy:{type:'string',enum:['fast','careful']}}}}})
  })
  message(JSON.stringify(answer))
 }else message('Existing worker result.')
 reply(m.id,{stopReason:task.includes('Exhaust tokens')?'max_tokens':task.includes('Refuse request')?'refusal':'end_turn'})
}

let buffer=''
process.stdin.setEncoding('utf8').on('data',(chunk:string)=>{
 buffer+=chunk
 let end:number
 while((end=buffer.indexOf('\n'))>=0){
  const line=buffer.slice(0,end)
  buffer=buffer.slice(end+1)
  const m=JSON.parse(line)
  if(m.method)appendFileSync(process.env.PARITY_RECEIPT!,JSON.stringify(m)+'\n')
  switch(m.method){
   case 'initialize': reply(m.id,{protocolVersion:1,agentCapabilities:{loadSession:!!resume,sessionCapabilities:{fork:{}}}});break
   case 'session/new': reply(m.id,{sessionId,modes:{availableModes:modes,currentModeId:uri+'agent'},...(process.env.PARITY_LAZY?{}:{configOptions:options(),models:agent==='agy'?{availableModels:[{modelId:'gemini-4-hydrogen-low',name:'Gemini 4 Hydrogen (Low)'}]}:undefined})});break
   case 'session/load':
    if(resume==='fail')send({id:m.id,error:{code:-32002,message:'Session missing'}})
    else{message('Replayed history.');reply(m.id,{configOptions:options()})}
    break
   case 'session/set_config_option':
    if(!configOptions.some(option=>option.id===m.params.configId)){send({id:m.id,error:{code:-32602,message:'Unknown option'}});break}
    selected.set(m.params.configId,process.env.PARITY_REFUSE_MODEL&&m.params.configId==='engine'?'default-model':m.params.value)
    reply(m.id,{configOptions:options()});break
   case 'session/set_model':send({id:m.id,error:{code:-32601,message:'Use configuration options'}});break
   case 'session/prompt':void prompt(m);break
   default:
    if(m.id==='input')finishQuestion?.(m.result)
    else if(m.id!==undefined)reply(m.id,{})
  }
 }
})
