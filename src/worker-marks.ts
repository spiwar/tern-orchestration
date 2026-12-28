import type {ViewNode} from './fleet-chrome'
import {fleetMentions} from './fleet-mentions'
import type {TrayWorkerSnapshot} from './types'

type Mark={t:string;href:string;status:string}
type MarkState={raw:string;workerId:string;base:unknown;hrefs:Set<string>}

const states=new WeakMap<ViewNode,MarkState>()

export function markWorkerProse(node:ViewNode,workerId:string,workers:readonly TrayWorkerSnapshot[]):void{
 if(node.k!=='md'||!node.p||typeof node.p.text!=='string')return
 const prior=states.get(node)
 const sameWorker=prior?.workerId===workerId
 const raw=sameWorker?prior!.raw:node.p.text
 const existing='marks'in node.p?node.p.marks:undefined
 const base=sameWorker?prior!.base:Array.isArray(existing)?[...existing]:existing
 const scoped=workers.some(worker=>worker.id!==workerId&&worker.jobs?.length)?workers.map(worker=>worker.id===workerId?worker:{...worker,jobs:undefined}):workers
 const result=fleetMentions(raw,scoped,[])
 const text=result?.text??raw
 let marks=base
 const added=new Set<string>()
 if(result?.marks.length){
  const merged=Array.isArray(base)?base.slice():typeof base==='string'&&base?[{t:base}]:[]
  for(const mark of result.marks){
   const duplicate=merged.some(item=>{
    if(typeof item==='string')return item===mark.t
    if(!item||typeof item!=='object')return false
    const record=item as Record<string,unknown>
    return record.t===mark.t||record.href===mark.href
   })
   if(duplicate)continue
   merged.push(mark)
   added.add(mark.href)
  }
  marks=merged
 }
 node.p.text=text
 if(marks===undefined)delete node.p.marks
 else node.p.marks=marks
 states.set(node,{raw,workerId,base,hrefs:added})
}

export function refreshWorkerProse(node:ViewNode,workerId:string,workers:readonly TrayWorkerSnapshot[]):boolean{
 const state=states.get(node)
 if(!state||state.workerId!==workerId||node.k!=='md'||!node.p)return false
 const beforeText=node.p.text
 const beforeMarks=JSON.stringify(node.p.marks??null)
 markWorkerProse(node,workerId,workers)
 return node.p.text!==beforeText||JSON.stringify(node.p.marks??null)!==beforeMarks
}

export function workerMarkHrefs(node:ViewNode):ReadonlySet<string>|undefined{
 return states.get(node)?.hrefs
}
