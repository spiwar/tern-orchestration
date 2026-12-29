import assert from 'node:assert/strict'
import {RemoteHeadless,type RemoteHelper} from '../../src/remote-headless'
import {startRemoteHelper} from '../../src/remote-helper'

export async function smokeBridge(root:string,tern:string){
 let helper:RemoteHelper|undefined,bearer:string|undefined
 const authenticated:string[]=[]
 const server=Bun.serve({
  hostname:'127.0.0.1',port:0,idleTimeout:0,
  fetch(req):Response|Promise<Response>{
   if(bearer&&req.headers.get('authorization')===bearer)authenticated.push(`${req.method} ${new URL(req.url).pathname}`)
   return bridge.fetch(req)
  },
 })
 const bridge=new RemoteHeadless(tern,server.url.origin,{
  requestMs:80_000,
  async launch(exe,url,secret,signal){
   bearer=`Bearer ${secret}`
   helper=await startRemoteHelper(exe,url,secret,signal)
   assert.equal(helper.hosts.length,0,'Refusing to send saved hosts to the smoke bridge')
   return helper
  },
 })
 try{
  const requestId=crypto.randomUUID(),windowKey=root
  const reply=await bridge.request({requestId,windowKey,action:'list'},()=>true,new AbortController().signal)
  assert.deepEqual(authenticated,['GET /api/remote/bridge/stream','POST /api/remote/bridge/reply'])
  assert(reply&&typeof reply==='object'&&'result' in reply&&Array.isArray(reply.result),'Expected a host list from the native bridge')
  assert.deepEqual(reply,{requestId,windowKey,result:reply.result})
  assert.deepEqual(reply.result.map(host=>host.kind),['local'])
 }finally{
  try{
   await bridge.close()
   if(helper){
    await helper.close()
    const timeout=Promise.withResolvers<never>()
    const timer=setTimeout(()=>timeout.reject(new Error('tern serve did not exit')),2000)
    try{await Promise.race([helper.exited,timeout.promise])}
    finally{clearTimeout(timer)}
   }
  }finally{await server.stop(true)}
 }
}
