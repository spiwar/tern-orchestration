import type {TrayWorkerSnapshot} from './types'
import {oneLine} from './fleet-chrome'

export class InspectorIdentity{
 private refs=new Map<string,string>()
 private ids=new Map<string,string>()
 private reserved=new Set<string>()
 reserve(name:string|undefined){
  if(!name)return false
  const root=name.split(/[.>]/,1)[0]
  this.reserved.add(root)
  const id=this.ids.get(root)
  if(!id)return false
  this.ids.delete(root)
  this.refs.delete(id)
  return true
 }
 native(ref:string){return this.reserved.has(ref)}
 worker(ref:string){return this.ids.get(ref)}
 ref(id:string){return this.refs.get(id)??id}
 assign(w:TrayWorkerSnapshot){
  const previous=this.refs.get(w.id)
  if(previous)return previous
  const name=oneLine(w.name.replace(/[.>=\x00-\x1f]+/g,' ')).slice(0,48).replace(/[\uD800-\uDBFF]$/,'').trimEnd()
  const label=!name||/^w_/i.test(name)?'Worker':name
  const base=`${label} · ${Bun.hash(w.id).toString(36).slice(-6)}`
  let ref=base
  for(let n=2;this.ids.has(ref)||this.reserved.has(ref);n++)ref=base+'-'+n
  this.ids.set(ref,w.id)
  this.refs.set(w.id,ref)
  return ref
 }
}
