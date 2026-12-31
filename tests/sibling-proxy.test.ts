import {expect,test,vi} from 'bun:test'
import {apc,createTrayBridge,TspProxy,type TspEvents} from '../src/tsp-proxy'

const event=(value:object)=>Buffer.from('\x1b]877;tsp;e;'+JSON.stringify(value)+'\x1b\\')
const decode=(bytes:string|Uint8Array)=>JSON.parse(Buffer.from(bytes).toString().slice(8,-2))

function setup(sf:string,toolDetail?:TspEvents['toolDetail']){
 const frames:any[]=[],child:string[]=[],requests:any[]=[]
 const proxy=new TspProxy({workers:()=>[],action(){},toolDetail,writeChild:data=>child.push(data)},frame=>{
  if(frame.startsWith('\x1b_tsp;f;'))frames.push(decode(frame))
 })
 const bridge=createTrayBridge({pane:'pane',sourceAgent:sf==='acp'?'codex':'omp',proxy:()=>proxy,onWorkers(){},isReadOnly:()=>false,
  request:(path,body)=>{requests.push({path,body});return undefined}})
 if(sf!=='acp')proxy.output(Buffer.from(apc('o',{id:sf,mode:'inline',role:'omp.session'})))
 const mount=(...c:object[])=>decode(proxy.output(Buffer.from(apc('f',{sf,s:1,ops:[['add','main',sf,null,{id:'main',k:'col',c}]]}))))
 const message={id:'m_1',from:'w_a',fromName:'Build',to:'w_b',toName:'Review',body:'Check **the header**',at:Date.now()-5000}
 const relay={type:'peer_relay',coordinatorId:'c_1',message}
 return {proxy,bridge,mount,frames,child,requests,message,relay}
}

test('pending relays cannot cross a coordinator surface replacement',()=>{
 const {proxy,bridge,mount,frames,message,relay}=setup('acp')
 proxy.input(Buffer.from(apc('r',{r:'hello',credits:1})))
 mount()
 bridge.event(relay)
 proxy.output(Buffer.from(apc('o',{id:'acp',mode:'inline'})))
 const next=mount()
 proxy.input(event({ev:'ack',sf:'acp',s:next.s}))
 expect(JSON.stringify(frames)).not.toContain(message.body)
 bridge.event({...relay,message:{...message,id:'m_2',body:'New request'}})
 expect(JSON.stringify(frames)).toContain('New request')
 proxy.close()
})

test('expired relays wait for credit to retire and never mount from the backlog',()=>{
 const {proxy,bridge,mount,frames,message,relay}=setup('acp')
 vi.useFakeTimers()
 try{
  proxy.input(Buffer.from(apc('r',{r:'hello',credits:1})))
  const first=mount()
  proxy.input(event({ev:'ack',sf:'acp',s:first.s}))
  const at=Date.now()
  bridge.event({...relay,message:{...message,at}})
  const frame=frames.shift()
  const id=frame.ops.find((op:any[])=>op[4]?.p?.role==='omp.irc.relay')[1]
  bridge.event({...relay,message:{...message,id:'m_2',at}})
  vi.advanceTimersByTime(10_000)
  expect(frames).toEqual([])
  expect(proxy.input(event({ev:'ack',sf:'acp',s:frame.s}))).toHaveLength(0)
  expect(frames.flatMap(f=>f.ops)).toEqual([['del',id]])
  proxy.input(event({ev:'ack',sf:'acp',s:frames[0].s}))
  expect(frames).toHaveLength(1)
 }finally{proxy.close();vi.useRealTimers()}
})

test('only the latest four relays survive a stalled surface and gone cancels their expiry',()=>{
 const {proxy,bridge,mount,frames,message,relay}=setup('acp')
 vi.useFakeTimers()
 try{
  proxy.input(Buffer.from(apc('r',{r:'hello',credits:1})))
  const first=mount()
  for(let i=1;i<=5;i++)bridge.event({...relay,message:{...message,id:'m_'+i,body:'Request '+i}})
  proxy.input(event({ev:'ack',sf:'acp',s:first.s}))
  const frame=frames.shift()
  expect(frame.ops.map((op:any[])=>op[1])).toEqual(['orch.irc.relay.m_2','orch.irc.relay.m_3','orch.irc.relay.m_4','orch.irc.relay.m_5'])
  proxy.input(event({ev:'ack',sf:'acp',s:frame.s}))
  expect(proxy.input(event({ev:'gone',sf:'acp',ids:frame.ops.map((op:any[])=>op[1])}))).toHaveLength(0)
  vi.advanceTimersByTime(10_000)
  expect(frames).toEqual([])
 }finally{proxy.close();vi.useRealTimers()}
})

for(const sf of ['acp','omp.session']){
 test(sf+' sibling relay respects credits without entering the child or captured handoff',()=>{
  const {proxy,bridge,mount,frames,child,requests,message,relay}=setup(sf)
  proxy.input(Buffer.from(apc('r',{r:'hello',credits:1})))
  const first=mount({id:'prompt',k:'card',p:{role:'omp.user'},c:[{id:'prompt.text',k:'md',p:{text:'Original request'}}]})
  const before=proxy.captureTranscript()
  expect(before.map(turn=>turn.text)).toEqual(['Original request'])
  bridge.event(relay)
  bridge.event(relay)
  expect(frames).toEqual([])
  expect(Buffer.from(proxy.input(event({ev:'ack',sf,s:first.s})))).toEqual(event({ev:'ack',sf,s:1}))
  const frame=frames.shift()
  expect(frame.sf).toBe(sf)
  const cards=frame.ops.filter((op:any[])=>op[4]?.p?.role==='omp.irc.relay')
  expect(cards).toHaveLength(1)
  const [,id,parent,,card]=cards[0]
  expect(parent).toBe('main')
  expect(card).toMatchObject({k:'card',p:{head:'IRC Build → Review',collapsible:true,chatPart:'note'}})
  expect(card.c.find((node:any)=>node.k==='md')?.p.text).toBe(message.body)
  expect(card.c.flatMap((node:any)=>node.c??[]).find((node:any)=>node.k==='elapsed').p.age).toBeGreaterThanOrEqual(5000)
  expect(proxy.input(event({ev:'ack',sf,s:frame.s}))).toHaveLength(0)
  expect(proxy.input(event({ev:'action',sf,id,act:'fold'}))).toHaveLength(0)
  expect(child).toEqual([])
  expect(requests).toEqual([])
  bridge.event({type:'capture_transcript',requestId:'capture'})
  expect(requests.find(r=>r.body?.request_id==='capture').body.turns).toEqual(before)
  bridge.reset(true)
  expect(frames.flatMap(f=>f.ops)).toContainEqual(['del',id])
  proxy.close()
 })

 test(sf+' batch follow-up shows one task and ordered delivery, fallback, boundary and failure outcomes',async()=>{
  const args={worker_ids:['w_a','w_b','w_c','w_d','w_e'],task:'Check the header',mode:'steer'}
  const result={results:[
   {worker_id:'w_a',delivery:'steered'},{worker_id:'w_b',delivery:'queued',steer_fallback:true},
   {worker_id:'w_c',error:'Worker closed'},{worker_id:'w_d',delivery:'waiting_for_tool'},{worker_id:'w_e',delivery:'interrupted'}
  ]}
  const {proxy,mount,frames}=setup(sf,async()=>({args,result}))
  const name='send_to_worker'
  const tool=sf==='acp'?{id:'batch',k:'tool',p:{title:'mcp__tern-orchestration__'+name,target:JSON.stringify(args)},c:[{id:'receipt',k:'json',p:{value:result}}]}
   :{id:'batch',k:'tool',p:{name,role:'omp.tool.'+name,key:'call_batch',title:name,status:'done',target:'Steer workers',collapsible:true,collapsed:true}}
  const initial=mount(tool)
  await Promise.resolve()
  const row=[initial,...frames].flatMap(f=>f.ops).find(op=>op[0]==='add'&&op[1]==='orch.row.batch')[4]
  const head=JSON.stringify(row)
  expect(head).toContain('5 workers')
  expect(head).toContain('1 failed')
  expect(head).toContain(args.task)
  frames.length=0
  proxy.input(event({ev:'action',sf,id:row.id+'.head',act:'orch.row.toggle',value:'batch'}))
  const details=frames.flatMap(f=>f.ops).filter(op=>op[0]==='add'&&op[1].startsWith(row.id+'.worker.')).reverse()
  expect(details.map(op=>op[4].p.text)).toEqual(['w_a · Steered','w_b · Queued after steer fallback','w_c · Worker closed','w_d · Waiting for tool','w_e · Interrupted'])
  proxy.close()
 })
}
