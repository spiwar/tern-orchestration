import {createInterface} from 'node:readline'

const sessionId='test-session'
const agent='https://agentclientprotocol.com/protocol/session-modes#agent'
const modes={currentModeId:agent,availableModes:[{id:agent,name:'Agent'}]}
let approval='off'
const values:string[]=[]
const configOptions=()=>[
 {id:'mode',category:'mode',currentValue:agent,options:[{value:agent,name:'Agent'}]},
 {id:'allow_all',category:'permissions',currentValue:approval,options:['off','auto','on'].map(value=>({value}))},
]
const send=(message:object)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n')
createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params}=JSON.parse(line)
 if(method==='session/set_config_option'){
  values.push(params.value)
  if(params.configId==='allow_all')approval=params.value
  send({method:'session/update',params:{sessionId,update:{sessionUpdate:'config_option_update',configOptions:configOptions()}}})
 }
 const result=method==='test/calls'?{values}:{...(method==='session/new'?{sessionId}:{}),modes,configOptions:configOptions()}
 send({id,result})
})
