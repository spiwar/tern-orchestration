import {AcpGateway,optionalTransform,runAcpGateway,type AcpFrame,type AcpGatewayRunOptions,type AcpMessage,type AcpMiddleware} from './acp-gateway'
import {visualGuidance} from './visual-guidance'
import {steeringBridgeMiddleware} from './steering-bridge'
import {modePersistenceMiddleware} from './mode-persistence'
import {orchMcpAutoApproveMiddleware} from './orch-mcp-approve'
import {mediaAttachmentMiddleware} from './media-attachments'
import {providerProfile} from './provider-profiles'

type Fields=Record<string,unknown>
function fields(value:unknown):value is Fields{return typeof value==='object'&&value!==null&&!Array.isArray(value)}

function appendPrompt(params:Fields,text:string):Fields|undefined{
 const meta=params._meta
 if(fields(meta)&&(meta.systemPrompt!=null||fields(meta.claudeCode)&&fields(meta.claudeCode.options)&&meta.claudeCode.options.systemPrompt!=null))return
 const prompt=params.systemPrompt
 if(prompt==null)return {...params,systemPrompt:{mode:'append',content:[{type:'text',text}]}}
 if(!fields(prompt)||prompt.mode!=='append'||!Array.isArray(prompt.content))return
 if(prompt.content.some(block=>fields(block)&&typeof block.text==='string'&&block.text.includes(text)))return
 return {...params,systemPrompt:{...prompt,content:[...prompt.content,{type:'text',text}]}}
}

function appendAntigravity(params:Fields,text:string):Fields|undefined{
 const meta=params._meta??{},agy=fields(meta)?meta.antigravity??{}:null
 if(!fields(meta)||!fields(agy)||params.systemPrompt!=null)return
 const prompt=agy.systemPrompt??{}
 if(!fields(prompt)||prompt.override!=null)return
 const previous=prompt.append??''
 if(typeof previous!=='string'||previous.includes(text))return
 return {...params,_meta:{...meta,antigravity:{...agy,systemPrompt:{...prompt,append:previous?previous+'\n\n'+text:text}}}}
}

export function mcpMiddleware(agent:string,env:NodeJS.ProcessEnv=process.env):AcpMiddleware{
 const {TERN_ORCH_MCP_URL:url,TERN_ORCH_MCP_TOKEN:token}=env
 if(!url||!token||providerProfile(agent).id==='devin')return {}
 let http=false
 return {
  onInitializeResult(result){http=result.agentCapabilities?.mcpCapabilities?.http===true},
  onClientRequest(message){
   if(message.method==='initialize')http=false
   if(!http||!/^session\/(new|load|resume|fork)$/.test(message.method))return
   const servers=message.params?.mcpServers
   if(!Array.isArray(servers))return
   const name='tern-orchestration',index=servers.findIndex(server=>server?.name===name)
   if(index<0)return
   const mcpServers=servers.filter((server,i)=>i===index||server?.name!==name)
   mcpServers[index]={type:'http',name,url,headers:[{name:'Authorization',value:'Bearer '+token}]}
   return {...message,params:{...message.params,mcpServers}}
  },
 }
}

const agyLazyMcp='For tern-orchestration MCP tools: if they are exposed only through call_mcp_tool, call call_mcp_tool with ServerName "tern-orchestration", ToolName (e.g. "delegate_task"), and Arguments as an object; never invoke lazy tools by bare name. If the tools are exposed directly, call them directly.'

export function visualMiddleware(agent:string,guidance=visualGuidance()):AcpMiddleware{
 if(!guidance)return {}
 let route:'standard'|'antigravity'|undefined
 return {
  onInitializeResult(result){
   const caps=fields(result)?result.agentCapabilities:undefined
   if(!fields(caps))return
   const session=caps.sessionCapabilities,meta=caps._meta
   if(fields(session)&&(fields(session.systemPrompt)||session.systemPrompt===true))route='standard'
   else if(agent==='agy'&&fields(meta)&&fields(meta.antigravity)&&fields(meta.antigravity.systemPrompt)&&meta.antigravity.systemPrompt.append===true)route='antigravity'
  },
  onClientRequest(message){
   if(message.method==='initialize'){
    route=undefined
    return
   }
   if(!route||!fields(message.params)||!/^session\/(new|load|resume|fork)$/.test(message.method))return
   const append=(params:Fields,text:string)=>route==='standard'?appendPrompt(params,text)
    :(message.method==='session/new'||message.method==='session/fork')?appendAntigravity(params,text):undefined
   let next=append(message.params,guidance)
   const servers=message.params.mcpServers
   if(agent==='agy'&&Array.isArray(servers)&&servers.some(server=>fields(server)&&server.name==='tern-orchestration'))next=append(next??message.params,agyLazyMcp)??next
   if(!next)return
   return optionalTransform({...message,params:next},error=>{
    const rejected=fields(error)&&error.code===-32602&&typeof error.message==='string'&&/system[ _-]?prompt/i.test(error.message)
    if(rejected)route=undefined
    return rejected
   })
  },
 }
}

const serialize=(value:AcpMessage|AcpFrame)=>typeof value==='string'?value:Buffer.isBuffer(value)?value.toString('utf8'):JSON.stringify(value)

export class VisualRelay{
 private readonly gateway:AcpGateway
 constructor(agent:string,guidance:string,send:(line:string)=>void,receive:(line:string)=>void){
  this.gateway=new AcpGateway({
   middleware:[mcpMiddleware(agent),visualMiddleware(agent,guidance)],
   sendToAgent:value=>send(serialize(value)),
   sendToClient:value=>receive(serialize(value)),
  })
 }
 fromClient(line:string){void this.gateway.fromClient(line)}
 fromAgent(line:string){void this.gateway.fromAgent(line)}
}

export async function runVisualBridge(agent:string,command:string[],opts:AcpGatewayRunOptions={}):Promise<number>{
 if(!command.length||!command[0])throw new Error('visual bridge requires a command executable')
 if(agent.toLowerCase()==='copilot'){
  const {runCopilotAcpBridge}=await import('./copilot-acp-bridge')
  return runCopilotAcpBridge(command,{...opts,visuals:true})
 }
 const env={...process.env,...opts.env}
 const guidance=visualGuidance(env)
 return runAcpGateway(command,{...opts,provider:agent,middleware:[
  mcpMiddleware(agent,env),
  ...(guidance?[visualMiddleware(agent,guidance)]:[]),
  mediaAttachmentMiddleware(env.TERN_ORCH_JOB_SINK),
  orchMcpAutoApproveMiddleware(agent,{enabled:env.TERN_ORCH_AUTO_APPROVE_MCP!=='0'}),
  modePersistenceMiddleware(agent,{env}),
  steeringBridgeMiddleware(agent),
  ...(opts.middleware??[]),
 ]})
}
