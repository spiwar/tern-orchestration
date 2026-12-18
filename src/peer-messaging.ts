import type {Broker} from './broker'
import {now,rid,type CoordinatorBinding,type MessageSessionInput,type NormalizedPermissionMode,type PeerMessageRecord,type PeerSession} from './types'

export const MAX_PEER_MESSAGE_BYTES=16_000
export const MAX_PEER_THREAD_HOPS=6

export interface ParsedPeerMessage{
 messageId:string
 threadId:string
 hop:number
 maxHops:number
 senderName:string
 provider:string
 model?:string
 cwd?:string
 body:string
}

const peerFooter=/\r?\n\r?\n(?:Reply with message_session\(\{[\s\S]*?\}\) only if a substantive answer is needed — do not send courtesy acknowledgments|Final message in this thread \(exchange limit reached\); do not reply)\.$/

export function parsePeerMessageWake(text:string):ParsedPeerMessage|undefined{
 const match=text.match(/^Peer message (msg_[a-f0-9]+) \(thread (thr_[a-f0-9]+), (\d+)\/(\d+)\) from (.+?) \(([^(),\r\n]+?)(?: · (.+?))?(?:, (.+))?\):\r?\n\r?\n([\s\S]+)$/)
 if(!match)return
 const [,messageId,threadId,hop,maxHops,senderName,provider,model,cwd,raw]=match
 const body=raw.replace(peerFooter,'')
 if(!body.trim())return
 return {messageId,threadId,hop:Number(hop),maxHops:Number(maxHops),senderName,provider,model,cwd,body}
}

export interface PeerMessageReceipt{
 ok:true
 message_id:string
 thread_id:string
 hop:number
 max_hops:number
 to:Pick<PeerSession,'id'|'name'|'provider'|'model'|'cwd'>
 next:string
}

class PeerMessageError extends Error{
 constructor(message:string,readonly status:number){super(message)}
}

type AttachedPeer={
 session:PeerSession
 pane:string
 windowKey:string
 generation:number
}

const modeRank:Record<NormalizedPermissionMode,number>={
 'read-only':0,
 ask:1,
 'accept-edits':2,
 auto:3,
 'full-access':3,
}

export function folderBasename(cwd?:string):string|undefined{
 if(!cwd)return
 const trimmed=cwd.trim().replace(/[\\/]+$/,'')
 if(!trimmed||/^[A-Za-z]:$/.test(trimmed))return
 const base=trimmed.split(/[\\/]/).pop()
 return base||undefined
}

function normalizeCwd(cwd:string){
 const trimmed=cwd.trim().replace(/\\/g,'/')
 const stripped=trimmed.length>1?trimmed.replace(/\/+$/,''):trimmed
 const canonical=/^[A-Za-z]:$/.test(stripped)?stripped+'/':stripped
 return process.platform==='win32'?canonical.toLowerCase():canonical
}

function effectiveMode(broker:Broker,coordinatorId:string,pane?:string):NormalizedPermissionMode|undefined{
 return (pane?broker.paneModes.get(pane):undefined)??broker.coordinators.modeOf(coordinatorId)
}

function resolvedMode(broker:Broker,coord:{id:string;pane?:string;provider:string}):NormalizedPermissionMode{
 return effectiveMode(broker,coord.id,coord.pane)??(coord.provider==='omp'?'auto':'ask')
}

function attachedPeers(broker:Broker,callerId?:string):AttachedPeer[]{
 return broker.coordinators.bindings()
  .filter(item=>!item.readOnly&&item.provider&&item.id!==callerId)
  .sort((a,b)=>b.generation-a.generation||(a.id<b.id?-1:a.id>b.id?1:0))
  .map(item=>{
   const model=item.model?.trim()||broker.paneModels.get(item.pane)||undefined
   const mode=effectiveMode(broker,item.id,item.pane)
   return {
    pane:item.pane,
    windowKey:item.windowKey,
    generation:item.generation,
    session:{
     id:item.id,
     name:folderBasename(item.cwd)||item.provider,
     provider:item.provider,
     ...(model?{model}:{}),
     ...(item.cwd?{cwd:item.cwd}:{}),
     ...(mode?{mode}:{}),
    },
   }
  })
}

export function listPeerSessions(broker:Broker,callerId?:string):PeerSession[]{
 return attachedPeers(broker,callerId).map(peer=>peer.session)
}

function resolveTarget(peers:AttachedPeer[],targetSpec:string):AttachedPeer{
 const byId=peers.filter(peer=>peer.session.id===targetSpec)
 let matches=byId
 if(!matches.length){
  const targetCwd=normalizeCwd(targetSpec)
  matches=peers.filter(peer=>peer.session.cwd!==undefined&&normalizeCwd(peer.session.cwd)===targetCwd)
 }
 if(!matches.length){
  const lowered=targetSpec.toLowerCase()
  matches=peers.filter(peer=>peer.session.name.toLowerCase()===lowered)
 }
 if(!matches.length){
  const available=peers.map(peer=>`${peer.session.name} (${peer.session.id})`).join(', ')||'(none)'
  throw new PeerMessageError(`Peer session "${targetSpec}" is not attached. Attached peers: ${available}`,404)
 }
 if(matches.length>1){
  const choices=matches.map(({session})=>`${session.id} [${session.provider}${session.model?` · ${session.model}`:''}${session.cwd?`, ${session.cwd}`:''}]`).join('; ')
  throw new PeerMessageError(`Ambiguous peer target "${targetSpec}". Pass exact coordinator_id: ${choices}`,409)
 }
 return matches[0]
}

export function sendPeerMessage(broker:Broker,rawInput:unknown,binding:CoordinatorBinding):PeerMessageReceipt{
 if(!rawInput||typeof rawInput!=='object'||Array.isArray(rawInput))throw new PeerMessageError('expected a JSON object',400)
 const input=rawInput as MessageSessionInput
 if(typeof input.message!=='string')throw new PeerMessageError('message is required',400)
 const message=input.message.trim()
 if(!message)throw new PeerMessageError('message is required',400)
 if(Buffer.byteLength(message,'utf8')>MAX_PEER_MESSAGE_BYTES)throw new PeerMessageError(`message exceeds ${MAX_PEER_MESSAGE_BYTES} bytes`,400)
 if(input.to!==undefined&&typeof input.to!=='string')throw new PeerMessageError('to must be a string',400)
 if(input.reply_to!==undefined&&typeof input.reply_to!=='string')throw new PeerMessageError('reply_to must be a string',400)
 if(input.client_request_id!==undefined&&typeof input.client_request_id!=='string')throw new PeerMessageError('client_request_id must be a string',400)

 const clientRequestId=input.client_request_id?.trim()||undefined
 const key=clientRequestId?broker.requestKey('message_session',clientRequestId,binding.pane,binding.windowKey,binding):undefined
 if(key){
  const hit=broker.store.getIdempotent(key) as PeerMessageReceipt|undefined
  if(hit)return hit
 }

 const replyTo=input.reply_to?.trim()||undefined
 let parent:PeerMessageRecord|undefined
 let threadId:string
 let hop:number
 if(replyTo){
  parent=broker.store.peerMessage(replyTo)
  if(!parent)throw new PeerMessageError(`Unknown peer message "${replyTo}"`,404)
  if(parent.toCoordinatorId!==binding.id)throw new PeerMessageError('reply_to does not belong to this session',403)
  threadId=parent.threadId
  hop=parent.hop+1
  if(hop>MAX_PEER_THREAD_HOPS){
   throw new PeerMessageError(`Peer thread ${threadId} reached the maximum of ${MAX_PEER_THREAD_HOPS} exchanges`,400)
  }
 }else{
  threadId=rid('thr')
  hop=1
 }

 const targetSpec=input.to?.trim()||parent?.fromCoordinatorId
 if(!targetSpec)throw new PeerMessageError('to is required unless reply_to is provided',400)
 if(targetSpec===binding.id)throw new PeerMessageError('Cannot send a peer message to the current session',400)

 const target=resolveTarget(attachedPeers(broker,binding.id),targetSpec)
 if(parent&&target.session.id!==parent.fromCoordinatorId){
  throw new PeerMessageError('reply_to target does not match the original sender',400)
 }

 if(!parent){
  const senderMode=resolvedMode(broker,binding)
  const targetMode=resolvedMode(broker,{id:target.session.id,pane:target.pane,provider:target.session.provider})
  if(modeRank[senderMode]<modeRank[targetMode]){
   throw new PeerMessageError(`Permission ceiling blocked: session in "${senderMode}" mode cannot message "${target.session.name}" in "${targetMode}" mode`,403)
  }
 }

 const record:PeerMessageRecord={
  id:rid('msg'),
  threadId,
  hop,
  fromCoordinatorId:binding.id,
  toCoordinatorId:target.session.id,
  ...(parent?{replyTo:parent.id}:{}),
  body:message,
  createdAt:now(),
 }

 const senderName=folderBasename(binding.cwd)||binding.provider
 const senderModel=binding.model?.trim()||broker.paneModels.get(binding.pane)||undefined
 const senderLabel=`${senderName} (${binding.provider}${senderModel?` · ${senderModel}`:''}${binding.cwd?`, ${binding.cwd}`:''})`
 const header=`Peer message ${record.id} (thread ${record.threadId}, ${record.hop}/${MAX_PEER_THREAD_HOPS}) from ${senderLabel}:`
 const footer=record.hop<MAX_PEER_THREAD_HOPS
  ?`Reply with message_session({ to: "${binding.id}", reply_to: "${record.id}", message: "..." }) only if a substantive answer is needed — do not send courtesy acknowledgments.`
  :'Final message in this thread (exchange limit reached); do not reply.'
 const text=`${header}\n\n${record.body}\n\n${footer}`

 const receipt:PeerMessageReceipt={
  ok:true,
  message_id:record.id,
  thread_id:record.threadId,
  hop:record.hop,
  max_hops:MAX_PEER_THREAD_HOPS,
  to:{
   id:target.session.id,
   name:target.session.name,
   provider:target.session.provider,
   ...(target.session.model?{model:target.session.model}:{}),
   ...(target.session.cwd?{cwd:target.session.cwd}:{}),
  },
  next:'Message queued for the peer session when it is idle. End your turn so the user can keep chatting; any reply will wake this chat automatically.',
 }

 const wake=broker.store.db.transaction(()=>{
  broker.store.createPeerMessage(record)
  const wake=broker.store.wake({
   coordinatorId:target.session.id,
   windowKey:target.windowKey,
   pane:target.pane,
   kind:'wake_coordinator',
   text,
  })
  if(key)broker.store.putIdempotent(key,receipt)
  return wake
 }).immediate()

 broker.routeWake(wake,'owner')
 return receipt
}
