import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {Broker,type RuntimeFactory} from '../src/broker'
import type {CoordinatorBinding} from '../src/types'
import {cleanEnv} from './helpers/clean-env'

type Reply={id?:number;result?:{serverInfo?:{name?:string};isError?:boolean;content?:{text?:string}[]};error?:{code?:number;message?:string}}

const cli=fileURLToPath(new URL('../src/cli.ts',import.meta.url))
const visualMarker='\n[tern-orch-visual] '
let broker:Broker|undefined,dir:string|undefined

afterEach(async()=>{
 try{await broker?.stop()}finally{
  if(dir)rmSync(dir,{recursive:true,force:true})
  broker=undefined
  dir=undefined
 }
})

async function start(){
 dir=mkdtempSync(join(tmpdir(),'orch-worker-stdio-'))
 const tokens=new Map<string,string>()
 const runtimeFactory:RuntimeFactory=(worker,_hooks,opts)=>{
  if(opts.dispatchToken)tokens.set(worker.id,opts.dispatchToken)
  return{hasBackgroundWork:true,async start(){},async stop(){}}
 }
 broker=new Broker({dataDir:dir,settingsPath:join(dir,'settings.json'),quietGraceMs:30000,runtimeFactory})
 await broker.start()
 return{tokens}
}

function attach(b:Broker){
 return b.attachCoordinator({pane:'pane',windowKey:'win',connection:'conn',provider:'codex',sessionId:'session'})
}

function workerEnv(token:string,workerId:string,dispatchId:string){
 return cleanEnv({
  TERN_ORCH_BROKER:join(dir!,'broker.json'),
  TERN_ORCH_URL:broker!.url,
  TERN_ORCH_DISPATCH_TOKEN:token,
  TERN_ORCH_WORKER_ID:workerId,
  TERN_ORCH_DISPATCH_ID:dispatchId,
 })
}

const rpc=(id:number,method:string,params:unknown={})=>({jsonrpc:'2.0',id,method,params})
const call=(id:number,name:string,args:unknown={})=>rpc(id,'tools/call',{name,arguments:args})

async function runMcp(env:Record<string,string>,batches:object[][]){
 const child=Bun.spawn({cmd:[process.execPath,cli,'mcp'],env,stdin:'pipe',stdout:'pipe',stderr:'pipe',timeout:5000})
 const reader=child.stdout.pipeThrough(new TextDecoderStream()).getReader()
 try{
  const replies=new Map<number,Reply>()
  let buffer='',expected=0
  for(const batch of batches){
   expected+=batch.length
   child.stdin.write(batch.map(request=>JSON.stringify(request)+'\n').join(''))
   while(replies.size<expected){
    const {value,done}=await reader.read()
    if(done)throw new Error(`MCP stdio closed with ${replies.size}/${expected} replies`)
    buffer+=value
    let newline:number
    while((newline=buffer.indexOf('\n'))>=0){
     const reply=JSON.parse(buffer.slice(0,newline)) as Reply
     buffer=buffer.slice(newline+1)
     if(typeof reply.id==='number')replies.set(reply.id,reply)
    }
   }
  }
  return replies
 }finally{
  await reader.cancel().catch(()=>{})
  if(child.exitCode===null)child.kill()
  await child.exited
 }
}

function failed(replies:Map<number,Reply>,id:number){
 const reply=replies.get(id)
 if(reply?.error)throw new Error(reply.error.message??'MCP error')
 return reply?.result?.isError===true
}

function data(replies:Map<number,Reply>,id:number){
 if(failed(replies,id))throw new Error(`tool call ${id} failed: ${replies.get(id)?.result?.content?.[0]?.text??''}`)
 return JSON.parse(replies.get(id)?.result?.content?.[0]?.text??'null')
}

function wakeMetadata(text:string){
 const marker=text.indexOf(visualMarker)
 expect(marker).toBeGreaterThan(0)
 expect(text.split(visualMarker)).toHaveLength(2)
 return JSON.parse(text.slice(marker+visualMarker.length))
}

test('worker stdio renders widgets, self and parent pins, and completion metadata',async()=>{
 const {tokens}=await start()
 const b=broker!
 const binding=attach(b)
 const first=await b.delegate({task:'Visual work'},binding)
 const workerId=first.worker_id,d1=first.dispatch_id
 const t1=tokens.get(workerId)!
 const windowEvents:unknown[]=[]
 b.winSubs.set(binding.windowKey,new Set([(event:unknown)=>windowEvents.push(event)]))

 const firstRun=await runMcp(workerEnv(t1,workerId,d1),[
  [rpc(1,'initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'worker-visual-stdio',version:'1'}})],
  [call(2,'render_widget',{dispatch_id:d1,kind:'doc',title:'Stdio note',summary:'Worker summary',spec:{text:'Hello'}})],
  [
   call(3,'render_widget',{dispatch_id:d1,kind:'html',title:'Stdio poll',html:'<button>Vote</button>',placement:'side'}),
   call(4,'annotate_chat',{dispatch_id:d1,quote:'Worker output',badge:'Self',note:'Worker card'}),
   call(5,'annotate_chat',{dispatch_id:d1,target:'coordinator',quote:'Coordinator chat',badge:'Parent',note:'Review note',tone:'info',look:'highlight'}),
  ],
  [call(6,'report_done',{dispatch_id:d1,outcome:'done',subject:'Visual',summary:'Reviewed from stdio.'})],
 ])
 expect(firstRun.get(1)?.result).toMatchObject({serverInfo:{name:'tern-orchestration'}})
 const doc=data(firstRun,2)
 expect(doc).toEqual({ok:true,widget_id:expect.stringMatching(/^a_[0-9a-f]{16}$/),kind:'doc',title:'Stdio note',placement:'inline'})
 const html=data(firstRun,3)
 expect(html).toEqual({ok:true,widget_id:expect.stringMatching(/^a_[0-9a-f]{16}$/),kind:'html',title:'Stdio poll',placement:'inline'})
 const htmlRecord=b.store.getWidget(html.widget_id)!
 expect(htmlRecord).toMatchObject({workerId,dispatchId:d1,kind:'html',title:'Stdio poll',placement:'inline'})
 expect(JSON.stringify(html)).not.toContain(htmlRecord.actionToken!)

 const self=data(firstRun,4),parent=data(firstRun,5)
 expect(self).toEqual({ok:true,count:1,ids:[expect.stringMatching(/^wpin:self:/)]})
 expect(parent).toEqual({ok:true,count:1,ids:[expect.stringMatching(/^wpin:coordinator:/)]})
 expect(self.ids[0]).toStartWith(`wpin:self:${workerId}:`)
 expect(parent.ids[0]).toStartWith(`wpin:coordinator:${workerId}:`)
 const worker=b.store.worker(workerId)!
 expect(b.store.workerPins(workerId,'self')).toEqual([{id:self.ids[0],workerId,dispatchId:d1,target:'self',workerName:worker.name,quote:'Worker output',badge:'Self',note:'Worker card',tone:'warning',look:'underline'}])
 expect(b.store.workerPins(workerId,'coordinator')).toEqual([{id:parent.ids[0],workerId,dispatchId:d1,target:'coordinator',workerName:worker.name,quote:'Coordinator chat',badge:'Parent',note:'Review note',tone:'info',look:'highlight'}])
 const events=windowEvents.filter(event=>typeof event==='object'&&event!==null&&'type' in event&&event.type==='annotations')
 expect(events).toHaveLength(1)
 expect(events[0]).toMatchObject({type:'annotations',pane:worker.pane,windowKey:worker.windowKey,workerId,workerName:worker.name,pins:[{id:parent.ids[0],quote:'Coordinator chat',badge:'Parent',note:'Review note',tone:'info',look:'highlight'}]})
 const view=b.workerView(workerId)!
 expect(view.widgets?.map(widget=>widget.id)).toEqual([doc.widget_id,html.widget_id])
 expect(view.widgets?.every(widget=>widget.placement==='inline'&&widget.workerId===workerId&&widget.dispatchId===d1)).toBe(true)
 expect(view.annotations).toEqual(b.store.workerPins(workerId,'self'))
 expect(JSON.stringify(view)).not.toContain(htmlRecord.actionToken!)
 expect(data(firstRun,6)).toEqual({ok:true,dispatch_id:d1})
 expect(b.store.worker(workerId)?.status).toBe('done')
 const wakes=b.store.pendingWakesForCoordinator(binding.id)
 expect(wakes).toHaveLength(1)
 const metadata={widgets:[{id:doc.widget_id,title:'Stdio note',summary:'Worker summary'},{id:html.widget_id,title:'Stdio poll'}],annotations:1}
 expect(wakeMetadata(wakes[0].text)).toEqual(metadata)
 expect(wakes[0].text).not.toContain(t1)
 expect(wakes[0].text).not.toContain(b.token)
 expect(wakes[0].text).not.toContain(htmlRecord.actionToken!)
 expect(b.readWorker(workerId,0,'summary',false)).toMatchObject({widgets:metadata.widgets,annotations:1})
})

test('worker stdio keeps warm reuse authorized and rejects stale dispatches and rotated capabilities',async()=>{
 const {tokens}=await start()
 const b=broker!
 const binding=attach(b)
 const first=await b.delegate({task:'First pass'},binding)
 const workerId=first.worker_id,d1=first.dispatch_id
 const t1=tokens.get(workerId)!
 b.reportDone(workerId,d1,{outcome:'done',subject:'First',summary:'First pass done.'})

 const follow=await b.sendToWorker(workerId,'Second pass')
 if(follow.delivery!=='started')throw new Error(JSON.stringify(follow))
 const d2=follow.dispatch_id
 expect(follow).toMatchObject({worker_id:workerId,delivery:'started',reused_session:true})
 expect(d2).not.toBe(d1)
 expect(b.store.activeDispatchFor(workerId)?.id).toBe(d2)
 expect(tokens.get(workerId)).toBe(t1)

 const staleRun=await runMcp(workerEnv(t1,workerId,d1),[[
  call(1,'render_widget',{dispatch_id:d1,kind:'doc',title:'Stale',spec:{text:'No'}}),
  call(2,'annotate_chat',{dispatch_id:d1,target:'coordinator',quote:'Stale',badge:'Stale',note:'No'}),
  call(3,'report_done',{dispatch_id:d1,outcome:'done',subject:'Stale',summary:'No'}),
 ]])
 expect([failed(staleRun,1),failed(staleRun,2),failed(staleRun,3)]).toEqual([true,true,true])
 expect(b.store.workerWidgets(workerId,d2)).toEqual([])
 expect(b.store.workerPins(workerId,'coordinator',d2)).toEqual([])
 expect(b.store.worker(workerId)?.status).toBe('running')

 const secondRun=await runMcp(workerEnv(t1,workerId,d1),[
  [
   call(1,'render_widget',{dispatch_id:d2,kind:'doc',title:'Second note',summary:'Follow-up summary',spec:{text:'Two'}}),
   call(2,'annotate_chat',{dispatch_id:d2,target:'coordinator',quote:'Second quote',badge:'Second',note:'Second note'}),
  ],
  [call(3,'report_done',{dispatch_id:d2,outcome:'done',subject:'Second',summary:'Follow-up done.'})],
 ])
 const second=data(secondRun,1)
 expect(data(secondRun,2)).toMatchObject({ok:true,count:1})
 expect(data(secondRun,3)).toEqual({ok:true,dispatch_id:d2})
 const secondWake=b.store.pendingWakesForCoordinator(binding.id).at(-1)!
 expect(wakeMetadata(secondWake.text)).toEqual({widgets:[{id:second.widget_id,title:'Second note',summary:'Follow-up summary'}],annotations:1})

 await b.stopWorker(workerId,{close:true})
 const third=await b.sendToWorker(workerId,'Third pass')
 if(third.delivery!=='started')throw new Error(JSON.stringify(third))
 const d3=third.dispatch_id
 expect(third).toMatchObject({worker_id:workerId,delivery:'started',reused_session:true})
 expect(d3).not.toBe(d2)
 const t2=tokens.get(workerId)!
 expect(t2).not.toBe(t1)

 const rotatedStale=await runMcp(workerEnv(t1,workerId,d1),[[
  call(1,'render_widget',{dispatch_id:d3,kind:'doc',title:'Old capability',spec:{text:'No'}}),
 ]])
 expect(failed(rotatedStale,1)).toBe(true)
 expect(b.store.workerWidgets(workerId,d3)).toEqual([])

 const thirdRun=await runMcp(workerEnv(t2,workerId,d3),[
  [call(1,'render_widget',{dispatch_id:d3,kind:'doc',title:'Third note',spec:{text:'Three'}})],
  [call(2,'report_done',{dispatch_id:d3,outcome:'done',subject:'Third',summary:'Third pass done.'})],
 ])
 const thirdWidget=data(thirdRun,1)
 expect(thirdWidget).toMatchObject({ok:true,kind:'doc',title:'Third note',placement:'inline'})
 expect(data(thirdRun,2)).toEqual({ok:true,dispatch_id:d3})
 const thirdWake=b.store.pendingWakesForCoordinator(binding.id).at(-1)!
 expect(wakeMetadata(thirdWake.text)).toEqual({widgets:[{id:thirdWidget.widget_id,title:'Third note'}],annotations:0})
})
