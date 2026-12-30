import type {Broker} from './broker'
import {isTextOnlyMode,providerProfile} from './provider-profiles'
import {normalizePermissionMode,type NormalizedPermissionMode,type WorkerPeerMessage,type WorkerRecord} from './types'

const rank:Record<NormalizedPermissionMode,number>={'read-only':0,ask:1,'accept-edits':2,auto:3,'full-access':3}

function access(worker:WorkerRecord){
 const requested=normalizePermissionMode(worker.mode)
 if(!requested||isTextOnlyMode(worker.agent,requested))return
 const label=worker.currentMode?.trim()
 if(!label)return rank[requested]
 const profile=providerProfile(worker.agent)
 // Copilot sets approval through allow_all, separately from its shared agent mode.
 if(profile.id==='copilot'&&label.toLowerCase()==='agent'&&profile.modeCandidates[requested].includes('agent'))return rank[requested]
 const key=label.replace(/[\s-]+/g,'').toLowerCase()
 const mapped=profile.id==='claude'&&key==='acceptedits'?'accept-edits':Object.hasOwn(profile.handoffModes,key)?profile.handoffModes[key]:undefined
 const actual=mapped??normalizePermissionMode(label)??(profile.modeCandidates[requested].includes(label)?requested:undefined)
 if(!actual||isTextOnlyMode(worker.agent,actual)||rank[actual]>rank[requested])return
 return rank[actual]
}

export function siblingScope(broker:Broker,id:string){
 if(broker.closed)return
 const from=broker.store.worker(id)
 if(!from?.coordinatorId||from.dismissed||from.interruptedAt!=null)return
 const owner=broker.coordinators.byId(from.coordinatorId)
 if(!owner||owner.readOnly)return
 const limit=broker.paneModes.get(owner.pane)??broker.coordinators.modeOf(owner.id)
 const ceiling=access(from)
 if(ceiling===undefined||limit&&ceiling>rank[limit])return
 const allows=(target:WorkerRecord)=>{
  if(target.id===id||target.coordinatorId!==owner.id||target.dismissed)return false
  const level=access(target)
  return level!==undefined&&level<=ceiling&&rank[normalizePermissionMode(target.mode)]<=ceiling
 }
 return {from,owner:owner.id,allows}
}

export function liveSibling(broker:Broker,worker:WorkerRecord){
 return !broker.isPeerStopped(worker.id)&&worker.interruptedAt==null&&(worker.status==='running'||worker.status==='done'||worker.status==='queued')
}

export function allowsSiblingDelivery(broker:Broker,owner:string,message:WorkerPeerMessage){
 const {from,to,replyTo}=message
 const scope=siblingScope(broker,replyTo?to:from)
 if(!scope||scope.owner!==owner||!liveSibling(broker,scope.from))return false
 const peer=broker.store.workerForCoordinator(owner,replyTo?from:to)
 return !!peer&&liveSibling(broker,peer)&&scope.allows(peer)
}
