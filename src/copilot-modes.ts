import {configOptions,modeName,selectChoices,type AcpSessionConfig} from './agent-catalog'

export const modes=[
 {id:'copilot:ask',name:'Ask for approval',permission:'off'},
 {id:'copilot:auto',name:'Auto',permission:'auto'},
 {id:'copilot:full-access',name:'Full access',permission:'on'},
] as const

export function sessionModes(state:AcpSessionConfig){
 const mode=configOptions(state,'mode')[0]
 const permissions=configOptions(state,'permissions').find(option=>option.id==='allow_all')
 if(!permissions||!modes.every(({permission})=>selectChoices(permissions).some(choice=>choice.value===permission)))return
 const isAgent=(id:string)=>modeName(id)==='agent'
 const configAgent=mode&&selectChoices(mode).find(choice=>isAgent(choice.value))?.value
 const agent=configAgent??state.modes?.availableModes?.find(choice=>isAgent(choice.id))?.id
 if(!agent)return
 const current=modes.find(item=>item.permission===(permissions.currentValue??permissions.value))??modes[0]
 return {modeId:configAgent?mode?.id:undefined,permissionsId:permissions.id,agent,current:current.id}
}
