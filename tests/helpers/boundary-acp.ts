import {createInterface} from 'node:readline'

const sessionId='boundary'
const prompts:string[]=[]
let held:number|undefined,cancels=0,steers=0
const send=(message:object)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n')
const update=(update:object)=>send({method:'session/update',params:{sessionId,update}})
function finish(stopReason:string){
 if(held!==undefined)send({id:held,result:{stopReason}})
 held=undefined
}

const rl=createInterface({input:process.stdin})
rl.on('close',()=>process.exit(0))
for await(const line of rl){
 const {method,id,params}=JSON.parse(line)
 const reply=(result:object={})=>send({id,result})
 switch(method){
  case 'initialize':
   reply({protocolVersion:1,_meta:{steering:{supported:true}},agentCapabilities:{promptCapabilities:{image:true}}})
   break
  case 'session/new':
   reply({sessionId,modes:{availableModes:[{id:'plan'}],currentModeId:'plan'}})
   break
  case 'session/prompt':
   prompts.push(params.prompt[0].text)
   held=id
   update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Thinking'}})
   break
  case '_session/steering':
   steers++
   reply({outcome:params.prompt[0].text==='decline'?'promptRequired':'injected'})
   break
  case 'session/cancel':
   cancels++
   update({sessionUpdate:'tool_call_update',toolCallId:'build',status:'cancelled'})
   finish('cancelled')
   break
  case 'test/update':
   update(params)
   reply()
   break
  case 'test/finish':
   finish('end_turn')
   reply()
   break
  case 'test/log':
   reply({prompts,cancels,steers})
   break
  default:if(id!==undefined)reply()
 }
}
