import {expect,test} from 'bun:test'
import {TraySession} from '../src/tray-session'
import type {CoordinatorBinding} from '../src/types'

async function until(condition:()=>boolean){
 const deadline=Date.now()+3000
 while(!condition()){
  if(Date.now()>deadline)throw new Error('tray condition timed out')
  await Bun.sleep(5)
 }
}

function fixture(grace=9000,managed=true){
 const route={pane:'1',windowKey:'window',connection:'launch',provider:'omp'}
 const binding:CoordinatorBinding={...route,id:'one',sessionId:'first',generation:1,readOnly:false}
 const resets:boolean[]=[],snapshots:string[][]=[],errors:unknown[]=[],detached:unknown[]=[]
 const pending=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
 let stream!:ReadableStreamDefaultController<Uint8Array>
 const state={lookup:200,status:200,mode:200,model:200,attempts:0,silent:false}
 const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  const {pathname}=new URL(req.url)
  if(pathname==='/api/coordinators/current')return Response.json(binding,{status:state.lookup})
  if(pathname==='/api/panes/1/mode')return new Response(null,{status:state.mode})
  if(pathname==='/api/panes/1/model')return new Response(null,{status:state.model})
  if(pathname==='/api/coordinators/detach'){
   detached.push(await req.json())
   return Response.json({ok:true})
  }
  if(pathname==='/pending'){
   pending.resolve()
   await release.promise
   return Response.json({ok:true})
  }
  if(pathname!=='/tray/stream')return new Response(null,{status:404})
  state.attempts++
  if(state.status!==200)return new Response(null,{status:state.status})
  return new Response(new ReadableStream<Uint8Array>({start(controller){
   stream=controller
   const workers=[{id:'worker-'+state.attempts}]
   const packet=state.silent?'\n':JSON.stringify({type:'snapshot',binding:managed?binding:undefined,workers})+'\n'
   stream.enqueue(new TextEncoder().encode(packet))
  }}))
 }})
 const tray=new TraySession({...route,provider:managed?route.provider:undefined},async()=>({url:server.url.origin,token:'fixture'}),()=>'.',
  transcript=>resets.push(transcript),message=>{
   if(message.type==='snapshot')snapshots.push(message.workers!.map(w=>w.id))
  },error=>errors.push(error),grace)
 tray.start()
 return {tray,state,binding,resets,snapshots,errors,detached,pending:pending.promise,drop:()=>stream.close(),
  async stop(){
   release.resolve()
   try{await tray.close(false)}finally{await server.stop(true)}
  }}
}

test('a brief drop cancels old requests but replaces the full snapshot without clearing cards',async()=>{
 const f=fixture(800)
 try{
  await until(()=>f.snapshots.length===1)
  const old=f.tray.request('/pending',{},true)
  await f.pending
  f.drop()
  expect(await old).toBeUndefined()
  expect(f.tray.readOnly).toBe(true)
  await until(()=>f.snapshots.length===2)
  expect(f.snapshots).toEqual([['worker-1'],['worker-2']])
  expect(f.tray.readOnly).toBe(false)
  expect((await f.tray.request('/api/coordinators/current',undefined,true))?.ok).toBe(true)
  await Bun.sleep(850)
  expect(f.resets).toEqual([])
  expect(f.errors).toEqual([])
 }finally{await f.stop()}
})

test('failed retries do not extend the grace period or reset the tray twice',async()=>{
 const f=fixture(500)
 try{
  await until(()=>f.snapshots.length===1)
  f.state.status=503
  f.drop()
  await until(()=>f.errors.length===1)
  expect(f.resets).toEqual([])
  await until(()=>f.errors.length===2)
  expect(f.resets).toEqual([false])
  f.state.status=200
  await until(()=>f.snapshots.length===2)
  expect(f.resets).toEqual([false])
  expect(f.tray.readOnly).toBe(false)
 }finally{await f.stop()}
})

test('a reconnect with only a heartbeat cannot keep a stale snapshot alive',async()=>{
 const f=fixture(550)
 try{
  await until(()=>f.snapshots.length===1)
  f.state.silent=true
  f.drop()
  await until(()=>f.state.attempts===2)
  await until(()=>f.resets.length>0)
  expect(f.resets).toEqual([false])
  expect(f.tray.readOnly).toBe(true)
 }finally{await f.stop()}
})

test('unmanaged tray drops expire and restore the request scope on reconnect',async()=>{
 const f=fixture(100,false)
 try{
  await until(()=>f.snapshots.length===1)
  f.drop()
  await until(()=>f.resets.length===1)
  await until(()=>f.snapshots.length===2)
  expect(f.resets).toEqual([false])
  expect((await f.tray.request('/api/panes/1/mode',{mode:'auto'}))?.ok).toBe(true)
 }finally{await f.stop()}
})

for(const [setting,status] of [['mode',409],['model',403]] as const){
 test(`live ${setting} rejection ${status} invalidates the stream and cancels outstanding requests`,async()=>{
  const f=fixture()
  try{
   await until(()=>f.snapshots.length===1)
   const pending=f.tray.request('/pending')
   await f.pending
   f.state[setting]=status
   if(setting==='mode')f.tray.setMode('auto')
   else f.tray.setModel('new-model')
   await until(()=>f.resets.length===1)
   expect(f.tray.readOnly).toBe(true)
   expect(await pending).toBeUndefined()
   f.state[setting]=200
   await until(()=>f.snapshots.length===2)
   expect(f.resets).toEqual([false])
   expect(f.tray.readOnly).toBe(false)
  }finally{await f.stop()}
 })
}

for(const [stage,status] of [['lookup',409],['status',403],['mode',409]] as const){
 test(`reconnect rejection ${status} at ${stage} clears the tray before grace expiry`,async()=>{
  const f=fixture()
  try{
   await until(()=>f.snapshots.length===1)
   f.state[stage]=status
   f.drop()
   await until(()=>f.tray.readOnly)
   if(stage==='mode')f.tray.setMode('auto')
   await until(()=>f.errors.length>0)
   expect(f.resets).toEqual([false])
   expect(f.tray.readOnly).toBe(true)
   f.state[stage]=200
   await until(()=>f.snapshots.length===2)
   expect(f.resets).toEqual([false])
  }finally{await f.stop()}
 })
}

test('a new generation clears cards and a new session also clears the transcript',async()=>{
 const f=fixture()
 try{
  await until(()=>f.snapshots.length===1)
  f.binding.generation++
  f.drop()
  await until(()=>f.snapshots.length===2)
  expect(f.resets).toEqual([false])
  Object.assign(f.binding,{id:'two',sessionId:'second',generation:3})
  f.drop()
  await until(()=>f.snapshots.length===3)
  expect(f.resets).toEqual([false,true])
 }finally{await f.stop()}
})

test('close cancels reconnect and pending expiry and detaches once',async()=>{
 const f=fixture(150)
 try{
  await until(()=>f.snapshots.length===1)
  f.drop()
  await until(()=>f.tray.readOnly)
  await Promise.all([f.tray.close(true),f.tray.close(false)])
  await Bun.sleep(300)
  expect(f.state.attempts).toBe(1)
  expect(f.detached).toEqual([{pane:'1',connection:'launch',generation:1,retire:true}])
  expect(f.resets).toEqual([])
  expect(f.errors).toEqual([])
 }finally{await f.stop()}
})

test('close aborts the live stream and pending requests without scheduling expiry',async()=>{
 const f=fixture(50)
 try{
  await until(()=>f.snapshots.length===1)
  const old=f.tray.request('/pending')
  await f.pending
  await f.tray.close(false)
  expect(await old).toBeUndefined()
  await Bun.sleep(100)
  expect(f.detached).toEqual([{pane:'1',connection:'launch',generation:1}])
  expect(f.resets).toEqual([])
  expect(f.errors).toEqual([])
 }finally{await f.stop()}
})
