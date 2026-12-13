import {test,expect} from 'bun:test'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {CoordinatorBinding} from '../src/types'
import {cleanEnv} from './helpers/clean-env'

const py=process.env.TERN_ORCH_PYTHON??(process.env.LOCALAPPDATA?join(process.env.LOCALAPPDATA,'Programs','Python','Python312','python.exe'):'python')
const tern=process.env.TERN_EXE??(process.env.LOCALAPPDATA?join(process.env.LOCALAPPDATA,'Programs','Tern','tern.com'):'tern')
const hello=`\x1b]877;tsp;r;${JSON.stringify({r:'hello',v:1,term:'tern',ver:'0.9.53',kinds:['col','row','text','md','editor','icon','button','status','seg','kbd','spinner','elapsed'],features:['blobs','settle','adopt','dock','aside','scroll','styles','flow','font','pace','tray','annotate','window'],apc:65536,credits:30,cols:120,cell:{w:8,h:17},dark:true,hour12:false})}\x1b\\`

test.skipIf(process.platform!=='win32'||(!existsSync(py)&&!Bun.which(py))||(!existsSync(tern)&&!Bun.which(tern)))('real ConPTY attaches the wrapped ACP session on new, picker switch, resume and fork',async()=>{
 const config=mkdtempSync(join(tmpdir(),'tern conpty test 100% -'))
 try{
  const fixture=join(config,'fixture.cjs')
  writeFileSync(fixture,`const {appendFileSync}=require('node:fs')
const {createInterface}=require('node:readline')
const results={
 initialize:{protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:{resume:{},fork:{},list:{}}},authMethods:[]},
 'session/new':{sessionId:'new-123'},
 'session/fork':{sessionId:'fork-456'},
 'session/list':{sessions:[{sessionId:'old-789',cwd:process.cwd(),title:'Fixture history'}]},
}
createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params}=JSON.parse(line)
 if(id===undefined)return
 if(method==='initialize')appendFileSync(process.env.TERN_CONPTY_FIXTURE_RECEIPT,'connection '+process.env.TERN_ORCH_CONNECTION+'\\n')
 appendFileSync(process.env.TERN_CONPTY_FIXTURE_RECEIPT,[method,params?.sessionId].filter(Boolean).join(' ')+'\\n')
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result:results[method]??{}})+'\\n')
})`)
  writeFileSync(join(config,'settings.json'),JSON.stringify({agents:{custom:[{id:'fixture',name:'Fixture',command:process.execPath,args:[fixture]}]}}))
  const current=new Map<string,CoordinatorBinding>()
  const attached=new Map<string,{resolve:(binding:CoordinatorBinding)=>void}>()
  let generation=0
  const broker=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
   const url=new URL(req.url),pane=url.searchParams.get('pane')??''
   const binding=current.get(pane)
   if(url.pathname==='/api/coordinators/current'){
    return binding?.connection===url.searchParams.get('connection')?Response.json(binding):new Response(null,{status:404})
   }
   if(url.pathname==='/api/coordinators/attach'){
    const input=await req.json() as Omit<CoordinatorBinding,'id'|'generation'|'readOnly'>
    const next={...input,id:`coord-${++generation}`,generation,readOnly:false}
    current.set(next.pane,next)
    attached.get(`${next.pane}:${next.sessionId}`)?.resolve(next)
    return Response.json(next)
   }
   if(url.pathname==='/tray/stream'&&binding?.connection===url.searchParams.get('connection')){
    return new Response(new ReadableStream({start(controller){
     controller.enqueue(Buffer.from(JSON.stringify({type:'snapshot',binding,workers:[]})+'\n'))
    }}))
   }
   return new Response(null,{status:204})
  }})
  try{
   const brokerPath=join(config,'broker.json')
   writeFileSync(brokerPath,JSON.stringify({url:broker.url.origin,token:'conpty-test'}))
   const project=join(config,'Portable Programs','project')
   mkdirSync(project,{recursive:true})
   const env:NodeJS.ProcessEnv=cleanEnv({TERM_PROGRAM:'tern',TERN_CONFIG_DIR:config,TERN_TSP:'1',
    TERN_ORCH_PYTHON:py,TERN_ORCH_BROKER:brokerPath,TERN_WINDOW_KEY:'conpty-test',TERN_ORCH_CONNECTION:'inherited-stale-launch'})
   delete env.TERN_PANE_SOCKET
   const routes=[
    {args:['fixture'],sessionId:'new-123',call:'session/new',switchTo:'old-789'},
    {args:['--resume','fixture:old-789'],sessionId:'old-789',call:'session/load old-789'},
    {args:['--fork','fixture:old-789'],sessionId:'fork-456',call:'session/fork old-789'},
   ]
   const connections=new Set<string>()
   for(const [index,{args,sessionId,call,switchTo}] of routes.entries()){
    const pane=`fixture-${index}`,receipt=join(config,sessionId+'.txt')
    const initial=Promise.withResolvers<CoordinatorBinding>(),switched=Promise.withResolvers<CoordinatorBinding>()
    attached.set(`${pane}:${sessionId}`,initial)
    if(switchTo)attached.set(`${pane}:${switchTo}`,switched)
    const p=Bun.spawn({cmd:[process.execPath,'run',join(import.meta.dir,'../src/cli.ts'),'tsp-wrap','--',tern,'acp',...args],
     cwd:project,stdin:'pipe',stdout:'pipe',stderr:'ignore',env:{...env,TERN_PANE:pane,TERN_CONPTY_FIXTURE_RECEIPT:receipt}})
    let out='',ackTail='',sentHello=false
    const opened=Promise.withResolvers<void>(),typed=Promise.withResolvers<void>(),picker=Promise.withResolvers<void>()
    const reader=(async()=>{for await(const chunk of p.stdout){
     const bytes=Buffer.from(chunk).toString('latin1')
     out+=bytes;ackTail+=bytes
     if(!sentHello&&out.includes('_tsp;q;')){
      sentHello=true
      p.stdin.write(hello);await p.stdin.flush()
     }
     if(sentHello&&out.includes('_tsp;o;')&&out.includes('_tsp;f;'))opened.resolve()
     if(out.includes('/sessions'))typed.resolve()
     if(out.includes('Fixture history'))picker.resolve()
     if(sentHello){
      const frames=/\x1b_tsp;f;(\{[\s\S]*?)\x1b\\/g
      let end=0
      for(const match of ackTail.matchAll(frames)){
       const {sf,s}=JSON.parse(match[1])
       p.stdin.write(`\x1b]877;tsp;e;${JSON.stringify({ev:'ack',sf,s})}\x1b\\`)
       end=(match.index??0)+match[0].length
      }
      if(end){ackTail=ackTail.slice(end);await p.stdin.flush()}
     }
    }})()
    const deadline=Promise.withResolvers<never>()
    AbortSignal.timeout(5500).addEventListener('abort',()=>deadline.reject(new Error(`ConPTY timed out: ${args.join(' ')}`)),{once:true})
    const exited=reader.then(()=>{throw new Error(`ConPTY exited: ${args.join(' ')}`)})
    try{
     const [,binding]=await Promise.race([Promise.all([opened.promise,initial.promise]),exited,deadline.promise])
     const calls=readFileSync(receipt,'utf8').split('\n')
     expect(binding).toMatchObject({pane,provider:'fixture',sessionId,windowKey:'conpty-test',cwd:project})
     expect(binding.connection).toMatch(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/)
     expect(connections.has(binding.connection)).toBe(false)
     connections.add(binding.connection)
     expect(calls).toContain(`connection ${binding.connection}`)
     expect(calls).toContain(call)
     if(switchTo){
      p.stdin.write('/sessions');await p.stdin.flush()
      await Promise.race([typed.promise,exited,deadline.promise])
      p.stdin.write('\r');await p.stdin.flush()
      await Promise.race([picker.promise,exited,deadline.promise])
      p.stdin.write('\r');await p.stdin.flush()
      const next=await Promise.race([switched.promise,exited,deadline.promise])
      expect(next).toMatchObject({connection:binding.connection,sessionId:switchTo})
      expect(next.generation).toBeGreaterThan(binding.generation)
      expect(readFileSync(receipt,'utf8').split('\n')).toContain(`session/load ${switchTo}`)
     }
    }finally{
     try{
      // Killing only the wrapper can leave its console and ACP descendants alive.
      if(p.exitCode===null)await Bun.spawn(['taskkill.exe','/pid',String(p.pid),'/t','/f'],{stdout:'ignore',stderr:'ignore',env:cleanEnv()}).exited
     }finally{
      if(p.exitCode===null)p.kill()
      await p.exited
      await reader
     }
    }
   }
  }finally{broker.stop(true)}
 }finally{rmSync(config,{recursive:true,force:true,maxRetries:5,retryDelay:100})}
},22000)
