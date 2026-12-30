import type {ViewNode} from './fleet-chrome'
import type {WorkerPeerMessage} from './types'

export function peerCard(id:string,m:WorkerPeerMessage,direction:'incoming'|'outgoing'|'relay'):ViewNode{
 const from=m.fromName||m.from,to=m.toName||m.to
 const head=direction==='relay'?`IRC ${from} → ${to}`:direction==='incoming'?`IRC ← ${from}`:`IRC → ${to}`
 return {id,k:'card',p:{role:'omp.irc.'+direction,head,chatPart:'note',tone:'info',collapsible:true,preview:{lines:3}},c:[
  {id:id+'.age',k:'row',p:{gap:'xs'},c:[
   {id:id+'.elapsed',k:'elapsed',p:{age:Math.max(0,Date.now()-m.at),format:'short'}},
   {id:id+'.ago',k:'text',p:{text:'ago'}},
  ]},
  {id:id+'.body',k:'md',p:{text:m.body}},
 ]}
}
