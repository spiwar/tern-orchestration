import type {ViewNode} from './fleet-chrome'
import type {RemoteApproval} from './remote-wire'

const controlChars=/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu

function visible(value:unknown){
 if(typeof value!=='string')return ''
 return value.replace(controlChars,char=>{
  const code=char.codePointAt(0)!
  if(char==='\n')return '\\n'
  if(char==='\r')return '\\r'
  if(char==='\t')return '\\t'
  if(code<=0xff)return '\\x'+code.toString(16).padStart(2,'0')
  if(code<=0xffff)return '\\u'+code.toString(16).padStart(4,'0')
  return '\\u{'+code.toString(16)+'}'
 })
}

function expiry(value:unknown){
 if(typeof value!=='number'||!Number.isFinite(value))return 'unknown'
 const date=new Date(value)
 return Number.isNaN(date.getTime())?'unknown':date.toISOString().slice(11,16)+' UTC'
}

function text(id:string,role:string,value:string,tone?:string):ViewNode{
 return {id,k:'text',p:{role,text:value,wrap:'word',...(tone?{tone}:{})}}
}

export function remoteApprovalCard(value:RemoteApproval):ViewNode{
 const root='orch.remote.approval.'+value.requestId
 const host=visible(value.host)
 const project=visible(value.projectRoot)
 const provider=visible(value.provider)
 const detail=visible(value.detail)
 const onceOnly=value.onceOnly===true
 const warnings:ViewNode[]=[
  text(root+'.warning.sandbox','orch.remote.approval.warning',`Runs as your user on ${host}, without a sandbox.`,'warning'),
 ]
 if(onceOnly){
  warnings.push(text(root+'.warning.once','orch.remote.approval.warning','Replaces a local file. This approval applies once.','warning'))
 }else{
  warnings.push(text(root+'.warning.scope','orch.remote.approval.warning','Session ends on reconnect. Project covers all harnesses here. Both allow remote overwrites.','warning'))
 }
 const actions:ViewNode[]=[
  {id:root+'.deny',k:'button',p:{text:'Deny',variant:'danger',actions:{click:'orch.remote.decide=deny'}}},
  {id:root+'.once',k:'button',p:{text:'Allow once',actions:{click:'orch.remote.decide=once'}}},
 ]
 if(!onceOnly)actions.push(
  {id:root+'.session',k:'button',p:{text:'Allow for session',actions:{click:'orch.remote.decide=session'}}},
  {id:root+'.project',k:'button',p:{text:'Always allow for project',actions:{click:'orch.remote.decide=project'}}},
 )
 return {
  id:root,
  k:'card',
  p:{role:'orch.remote.approval',head:'Awaiting approval',tone:'warning'},
  c:[
   {id:root+'.facts',k:'row',p:{role:'orch.remote.approval.facts',gap:'sm',wrap:true},c:[
    text(root+'.host','orch.remote.approval.host','Host: '+host),
    text(root+'.workspace','orch.remote.approval.project','Project: '+project),
    text(root+'.provider','orch.remote.approval.provider','Harness: '+provider),
    text(root+'.expires','orch.remote.approval.expires','Expires: '+expiry(value.expiresAt)),
   ]},
   text(root+'.action.label','orch.remote.approval.action.label','Action:','muted'),
   text(root+'.action','orch.remote.approval.action',detail),
   {id:root+'.warnings',k:'col',p:{role:'orch.remote.approval.warnings',gap:'xs'},c:warnings},
   {id:root+'.actions',k:'row',p:{role:'orch.remote.approval.actions',gap:'sm',wrap:true},c:actions},
  ],
 }
}
