import {afterEach} from 'bun:test'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

type Recorded={path:string;headers:Record<string,string>;body:any}
type BrokerState={enabled:boolean;mode:string;block:(event:any)=>boolean;status:number;events:Recorded[];statusCalls:Recorded[]}

export function overseerBrokerFixture(provider:'codex'|'claude'){
 const cleanups:Array<()=>void>=[]
 afterEach(()=>{
  while(cleanups.length)cleanups.pop()!()
 })
 return function startBroker(initial?:Partial<BrokerState>){
  const state:BrokerState={
   enabled:true,
   mode:'observe',
   block:()=>false,
   status:200,
   events:[],
   statusCalls:[],
   ...initial,
  }
  const server=Bun.serve({
   hostname:'127.0.0.1',
   port:0,
   async fetch(req){
    const url=new URL(req.url)
    const headers:Record<string,string>={}
    req.headers.forEach((value,name)=>{headers[name]=value})
    if(headers.authorization!=='Bearer coord-token')return Response.json({error:'unauthorized'},{status:401})
    if(url.pathname==='/api/coordinators/current'&&req.method==='GET'){
     if(url.searchParams.get('pane')!=='pane'||url.searchParams.get('connection')!=='conn')
      return Response.json({error:'stale coordinator attachment'},{status:409})
     return Response.json({id:'coord1',provider,sessionId:'s1',pane:'pane',windowKey:'win',connection:'conn',generation:7,readOnly:false})
    }
    if(headers['x-tern-pane']!=='pane'||headers['x-tern-connection']!=='conn'||headers['x-tern-generation']!=='7')
     return Response.json({error:'stale coordinator attachment'},{status:409})
    if(url.pathname==='/api/overseer/status'&&req.method==='GET'){
     state.statusCalls.push({path:url.pathname,headers,body:undefined})
     if(state.status!==200)return Response.json({error:'status failed'},{status:state.status})
     return Response.json({enabled:state.enabled,mode:state.mode})
    }
    if(url.pathname==='/api/overseer/event'&&req.method==='POST'){
     const body=await req.json()
     state.events.push({path:url.pathname,headers,body})
     const blocked=body?.kind==='permission'&&state.block(body)
     return Response.json({block:blocked,...(blocked?{reason:'blocked by test'}:{}),enabled:state.enabled,mode:state.mode})
    }
    return Response.json({error:'not found'},{status:404})
   },
  })
  const dir=mkdtempSync(join(tmpdir(),'overseer-gateway-'))
  const brokerPath=join(dir,'broker.json')
  writeFileSync(brokerPath,JSON.stringify({url:server.url.origin,token:'coord-token',hostToken:'host-token'}))
  const env:NodeJS.ProcessEnv={
   TERN_ORCH_BROKER:brokerPath,
   TERN_PANE:'pane',
   TERN_ORCH_CONNECTION:'conn',
  }
  cleanups.push(()=>{
   server.stop(true)
   rmSync(dir,{recursive:true,force:true})
  })
  return {env,state}
 }
}
