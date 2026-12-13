import type {Broker} from '../../src/broker'

export async function settledWorker(broker:Broker,dispatchId:string){
 const deadline=Date.now()+3000
 do{
  const dispatch=broker.store.dispatch(dispatchId)
  if(dispatch&&dispatch.status!=='running')return broker.store.worker(dispatch.workerId)!
  await Bun.sleep(10)
 }while(Date.now()<deadline)
 throw new Error(`Dispatch ${dispatchId} did not settle`)
}

export async function openWindowStream(broker:Broker,windowKey:string){
 const response=await broker.fetch(new Request(`${broker.url}/window/stream?${new URLSearchParams({windowKey})}`,{
  headers:{authorization:`Bearer ${broker.token}`},
 }))
 if(!response.ok)throw new Error(await response.text())
 const reader=response.body!.pipeThrough(new TextDecoderStream()).getReader()
 let buffer=''
 async function next(){
  while(!buffer.includes('\n')){
   const {done,value}=await reader.read()
   if(done)throw new Error('Window stream ended')
   buffer+=value
  }
  const end=buffer.indexOf('\n'),event=JSON.parse(buffer.slice(0,end))
  buffer=buffer.slice(end+1)
  return event
 }
 if((await next()).type!=='snapshot'){
  await reader.cancel()
  throw new Error('Missing window snapshot')
 }
 return {
  async drain(){
   const marker=crypto.randomUUID(),events=[]
   broker.broadcastWin({type:marker})
   while(true){
    const event=await next()
    if(event.type===marker)return events
    events.push(event)
   }
  },
  [Symbol.asyncDispose]:()=>reader.cancel(),
 }
}
