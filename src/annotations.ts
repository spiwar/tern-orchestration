import {rid} from './types'

export const pinTones=['error','warning','info','success','accent'] as const
export const pinLooks=['underline','highlight'] as const
export const pinIdPattern=/^[A-Za-z0-9_.:-]{1,64}$/
export const workerPinTargets=['self','coordinator'] as const
export type WorkerPinTarget=typeof workerPinTargets[number]
export function workerPinId(workerId:string,target:WorkerPinTarget,id:string){
 if(typeof workerId!=='string'||!workerId||workerId.includes(':'))throw new Error('Invalid worker id')
 if(typeof id!=='string'||!id)throw new Error('Invalid annotation id')
 const prefix=`wpin:${target}:${workerId}:`
 if(id.startsWith(prefix)){annotationId(id.slice(prefix.length));return id}
 annotationId(id)
 return prefix+id
}
export interface AnnotationInput{
 id?:string
 quote:string
 badge:string
 note:string
 tone?:typeof pinTones[number]
 look?:typeof pinLooks[number]
}

export function annotationId(value:unknown){
 if(typeof value!=='string'||!pinIdPattern.test(value))throw new Error('Invalid annotation id')
 return value
}

function pinText(value:unknown,field:string,limit:number){
 const text=typeof value==='string'?value.trim():''
 if(!text||Array.from(text).length>limit)throw new Error(`Annotation ${field} must be 1–${limit} characters`)
 return text
}

export function sanitizeAnnotations(input:unknown):Required<AnnotationInput>[]{
 if(!Array.isArray(input)||!input.length||input.length>8)throw new Error('Expected 1–8 annotations')
 const ids=new Set<string>()
 return input.map(pin=>{
  if(!pin||typeof pin!=='object'||Array.isArray(pin)||Object.keys(pin).some(k=>!['quote','badge','note','tone','look','id'].includes(k)))
   throw new Error('Invalid annotation')
  const {tone='warning',look='underline'}=pin
  if(!pinTones.includes(tone)||!pinLooks.includes(look))throw new Error('Invalid annotation tone or look')
  const id=pin.id===undefined?rid('pin'):annotationId(pin.id)
  if(ids.has(id))throw new Error('Duplicate annotation id')
  ids.add(id)
  return {id,tone,look,quote:pinText(pin.quote,'quote',400),badge:pinText(pin.badge,'badge',32),note:pinText(pin.note,'note',600)}
 })
}
