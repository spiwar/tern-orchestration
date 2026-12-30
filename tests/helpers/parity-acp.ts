import {appendFileSync} from 'node:fs'

const sessionId='parity-session'
const agent=process.env.PARITY_AGENT
const resume=process.env.PARITY_LOAD
const nativeMode=agent==='devin'||agent==='zcode'
const vendorModel=agent==='devin'?'swe-2-high':agent==='zcode'?'account:parity\\GLM-5.4':agent==='agy'?'gemini-3-pro':agent==='copilot'?'copilot-model':'gpt-5.4'
const vendorName=agent==='zcode'?'GLM-5.4':agent==='agy'?'Gemini 3 Pro':vendorModel
const modelId=nativeMode?'model':'engine'
const effortId=agent==='devin'?'thought_level':agent==='zcode'?'thought':'reasoning_depth'
const initialEffort=agent==='devin'?'medium':agent==='zcode'?'low':'High'
const modeBehavior=process.env.PARITY_MODE
const effortBehavior=process.env.PARITY_EFFORT
const uri='https://agentclientprotocol.com/protocol/session-modes#'
const modes=(process.env.PARITY_MODES?.split(',')??[uri+'agent',uri+'plan']).map(id=>({id}))
const nativeModes=agent==='devin'?['accept-edits','smart','ask','plan','bypass']:['yolo','plan','build','edit','guarded']
const initialMode=nativeMode?nativeModes[0]:modes[0].id
const vibe=agent==='vibe'
const configOptions=[
 {id:modelId,category:'model',currentValue:'default-model',options:[{options:[{value:vendorModel,name:vendorName},{value:'default-model'}]}]},
 {id:effortId,category:nativeMode?'thought_level':'thinking',currentValue:initialEffort,options:nativeMode?[{value:initialEffort},{value:'high'}]:[{value:'Low'},{value:'High'}]},
 ...(vibe?[{id:'mode',category:'mode',currentValue:process.env.PARITY_INITIAL_MODE??'ask',options:['ask','accept-edits','auto-approve','smart-approve'].map(value=>({value}))}]:[]),
 ...(nativeMode||process.env.PARITY_PERMISSIONS?[
  {id:'mode',category:'mode',currentValue:initialMode,options:nativeMode?(modeBehavior==='missing'?[initialMode]:nativeModes).map(value=>({value})):modes.map(mode=>({value:mode.id}))},
 ]:[]),
 ...(process.env.PARITY_PERMISSIONS?[
  {id:nativeMode?'search_approval':'allow_all',category:'permissions',currentValue:process.env.PARITY_PERMISSIONS,options:(nativeMode?['enabled','disabled']:['off','auto','on']).map(value=>({value}))},
 ]:[]),
 ...(agent==='devin'?[{id:'speed',category:'speed',currentValue:'standard',options:[{value:'standard'},{value:'fast'}]}]:[]),
]
const selected=new Map<string,string>()
const options=()=>configOptions.map(option=>({
 ...option,currentValue:selected.get(option.id)??option.currentValue,
 options:nativeMode&&option.id===effortId&&selected.get(modelId)===vendorModel?[...option.options,{value:'max'}]:option.options,
}))
const send=(m:object)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\n')
const reply=(id:unknown,result:object)=>send({id,result})
const update=(sessionUpdate:string,fields:object={})=>send({method:'session/update',params:{sessionId,update:{sessionUpdate,...fields}}})
const message=(text:string)=>update('agent_message_chunk',{content:{type:'text',text}})
let finishQuestion:((result:any)=>void)|undefined
let loaded=false

async function prompt(m:any){
 const task=String(m.params.prompt[0].text).split('\n\nPrior work (saved reference only):')[0].split('\nTask:\n').at(-1)!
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
 if(task.includes('Ask question')||task.includes('Approve tool')||task.includes('Report permission')){
  const {promise,resolve}=Promise.withResolvers<unknown>()
  finishQuestion=resolve
  if(task.includes('Report permission'))send({id:'input',method:'session/request_permission',params:{sessionId,
   toolCall:{toolCallId:'mcp-report',title:'Calling report_done from tern-orchestration',kind:'other',...(task.includes('foreign')?{serverName:'other'}:{})},
   options:[{optionId:'always',kind:'allow_always'},{optionId:'once',kind:'allow_once'},{optionId:'reject',kind:'reject_once'}],
  }})
  else if(task.includes('Approve tool'))send({id:'input',method:'session/request_permission',params:{sessionId,
   toolCall:{toolCallId:'file-write',title:'Write foo.txt',kind:'edit'},options:[
    {optionId:'always',name:'Always allow',kind:'allow_always'},{optionId:'once',name:'Allow once',kind:'allow_once'},{optionId:'reject',name:'Reject',kind:'reject_once'},
   ],
  }})
  else if(agent==='agy'||nativeMode)send({id:'input',method:'session/request_permission',params:{sessionId,
   toolCall:{toolCallId:nativeMode?'choice-1':'interaction_choice',rawInput:{question:'Pick a plan'}},options:[{optionId:'accept-a',name:'Plan A',kind:'allow_once'},{optionId:'accept-b',name:'Plan B',kind:'allow_once'}],
  }})
  else send({id:'input',method:'elicitation/create',params:{sessionId,mode:'form',message:'Choose a strategy',requestedSchema:{type:'object',required:['strategy'],properties:{strategy:{type:'string',enum:['fast','careful']}}}}})
  message(JSON.stringify(await promise))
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
   case 'session/new': reply(m.id,{sessionId,...(!nativeMode&&!vibe?{modes:{availableModes:modes,currentModeId:initialMode}}:{}),...(process.env.PARITY_LAZY?{}:{configOptions:options(),models:agent==='agy'?{availableModels:[{modelId:'gemini-3-pro-low',name:'Gemini 3 Pro (Low)'}]}:undefined})});break
   case 'session/load':
    if(resume==='fail')send({id:m.id,error:{code:-32002,message:'Session missing'}})
    else{loaded=true;message('Replayed history.');reply(m.id,{configOptions:options()})}
    break
   case 'session/set_config_option':{
    const {configId,value}=m.params
    if(!configOptions.some(option=>option.id===configId)){send({id:m.id,error:{code:-32602,message:'Unknown option'}});break}
    if(configId==='mode'&&(modeBehavior==='reject'||modeBehavior==='reject-load'&&loaded)||configId===effortId&&effortBehavior==='reject'){
     send({id:m.id,error:{code:-32602,message:'Selection rejected'}});break
    }
    if(configId==='mode'&&modeBehavior==='unconfirmed'){reply(m.id,{});break}
    if(vibe&&configId==='mode')update('config_option_update',{configOptions:options()})
    if(configId===modelId&&process.env.PARITY_REFUSE_MODEL)selected.set(configId,'default-model')
    else if(!(configId==='mode'&&modeBehavior==='ignore'||configId===effortId&&effortBehavior==='ignore'))selected.set(configId,value)
    if(configId===modelId&&modeBehavior==='reset')selected.delete('mode')
    reply(m.id,{configOptions:options()});break
   }
   case 'session/set_model':send({id:m.id,error:{code:-32601,message:'Use configuration options'}});break
   case 'session/prompt':void prompt(m);break
   default:
    if(m.id==='input')finishQuestion?.(m.result)
    else if(m.id!==undefined)reply(m.id,{})
  }
 }
})
