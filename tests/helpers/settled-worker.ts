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
