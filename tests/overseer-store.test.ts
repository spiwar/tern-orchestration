import {test,expect} from 'bun:test'
import {Database} from 'bun:sqlite'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {OverseerStore} from '../src/overseer-store'
import type {Config,Decision,Evidence,Usage} from '../src/overseer-types'
import {acpConfig} from './helpers/overseer-fixtures'

const config=acpConfig({cadence:'checkpoints'})
const usage={calls:1,tokens:50,cost:0.01,latencyMs:12}
const decision=(id:string,coordinatorId:string,at:number,overrides:Partial<Decision>={}):Decision=>({
 id,coordinatorId,rule:'drift',message:`message ${id}`,evidence:`evidence ${id}`,revision:1,generation:2,at,model:'overseer-model',action:'review',usage,...overrides,
})

test('schema is created lazily and policies persist across reads and updates',()=>{
 const db=new Database(':memory:')
 try{
  const store=new OverseerStore(db)
  const tables=()=>db.query<{name:string},[]>("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'overseer_%'").all()
  expect(tables()).toHaveLength(0)
  store.save({coordinatorId:'c1',config,paused:false,epoch:'epoch-1',usage,revision:3,error:'budget low',generation:7,project:'project-a'})
  expect(tables().map(t=>t.name)).toContain('overseer_policies')
  expect(store.get('c1')).toEqual({coordinatorId:'c1',config,paused:false,epoch:'epoch-1',usage,revision:3,error:'budget low',generation:7,project:'project-a'})
  store.save({coordinatorId:'c2',config:{...config,scope:'fleet',mode:'observe'},paused:true,epoch:'epoch-2',usage:{calls:0,tokens:0,cost:null,latencyMs:0},revision:0,generation:1,project:'project-b'})
  expect(store.list().map(p=>p.coordinatorId)).toEqual(['c1','c2'])
  store.save({coordinatorId:'c1',config:{...config,mode:'steer'},paused:true,epoch:'epoch-3',usage:{calls:2,tokens:90,cost:null,latencyMs:30},revision:4,generation:8,project:'project-a'})
  const updated=store.get('c1')!
  expect(updated).toMatchObject({paused:true,epoch:'epoch-3',revision:4,generation:8})
  expect(updated.error).toBeUndefined()
  expect(updated.config.mode).toBe('steer')
  expect(store.get('missing')).toBeUndefined()
 }finally{db.close()}
})

test('append deduplicates events, merges partial tool updates and keeps revision engine-owned',()=>{
 const db=new Database(':memory:')
 try{
  const store=new OverseerStore(db)
  store.save({coordinatorId:'c1',config,paused:false,epoch:'e',usage,revision:9,generation:1,project:'project-a'})
  store.save({coordinatorId:'c2',config,paused:false,epoch:'e',usage,revision:0,generation:1,project:'project-b'})
  expect(store.append('c1',{kind:'intent',text:'ship the fix',at:1})).toBe(1)
  expect(store.append('c1',{kind:'intent',text:'ship the fix',at:1})).toBe(0)
  expect(store.append('c1',{kind:'intent',text:'ship the fix',at:2})).toBe(2)
  expect(store.append('c1',{kind:'intent',text:'[Overseer] internal review',at:3})).toBe(0)
  expect(store.append('c1',{kind:'intent',text:'  [Overseer] generated',at:4})).toBe(0)
  expect(store.append('c1',{kind:'tool',tool:'Bash',path:'a.ts',key:'call-1',workerId:'w1',at:10})).toBe(3)
  expect(store.append('c1',{kind:'tool',tool:'Bash',path:'a.ts',status:'denied',key:'call-1',workerId:'w1',at:11})).toBe(4)
  expect(store.append('c1',{kind:'tool',tool:'Bash',path:'a.ts',status:'denied',key:'call-1',workerId:'w1',at:11})).toBe(0)
  expect(store.append('c1',{kind:'tool',tool:'Bash',path:'a.ts',status:'denied',key:'call-1',workerId:'w1',at:12})).toBe(0)
  expect(store.append('c1',{kind:'tool',tool:'Bash',path:'a.ts',key:'call-1',workerId:'w2',at:20})).toBe(5)
  expect(store.append('c1',{kind:'tool',tool:'Bash',path:'a.ts',status:'denied',key:'call-1',workerId:'w2',dispatchId:'d2',at:21})).toBe(6)
  expect(store.context('c1')).toEqual([
   {kind:'intent',text:'ship the fix',at:1},
   {kind:'intent',text:'ship the fix',at:2},
   {kind:'tool',tool:'Bash',path:'a.ts',status:'denied',key:'call-1',workerId:'w1',at:11},
   {kind:'tool',tool:'Bash',path:'a.ts',key:'call-1',workerId:'w2',at:20},
   {kind:'tool',tool:'Bash',path:'a.ts',status:'denied',key:'call-1',workerId:'w2',dispatchId:'d2',at:21},
  ])
  expect(store.append('c2',{kind:'tool',tool:'Bash',path:'a.ts',key:'call-1',workerId:'w1',at:10})).toBe(1)
  expect(store.get('c1')?.revision).toBe(9)
  expect(store.get('c2')?.revision).toBe(0)
 }finally{db.close()}
})

test('append only drops overseer-authored instruction events, not tool permission or completion evidence',()=>{
 const db=new Database(':memory:')
 try{
  const store=new OverseerStore(db)
  store.save({coordinatorId:'c1',config,paused:false,epoch:'e',usage,revision:0,generation:1,project:'project-a'})
  expect(store.append('c1',{kind:'intent',text:'[Overseer] injected advice',at:1})).toBe(0)
  expect(store.append('c1',{kind:'assignment',text:'  [Overseer] worker instruction',at:2})).toBe(0)
  expect(store.append('c1',{kind:'tool',tool:'Bash',text:'[Overseer] command',status:'ok',key:'t1',workerId:'w1',at:3})).toBe(1)
  expect(store.append('c1',{kind:'permission',tool:'Bash',text:'[Overseer] permission',status:'denied',key:'p1',workerId:'w1',at:4})).toBe(2)
  expect(store.append('c1',{kind:'completion',text:'[Overseer] done',workerId:'w1',at:5})).toBe(3)
  expect(store.eventsAfter('c1').map(entry=>entry.event.kind)).toEqual(['tool','permission','completion'])
 }finally{db.close()}
})

test('context retains intent, assignments and unresolved work across compaction',()=>{
 const db=new Database(':memory:')
 try{
  const store=new OverseerStore(db)
  store.save({coordinatorId:'c1',config,paused:false,epoch:'e',usage,revision:0,generation:1,project:'project-a'})
  const events:Evidence[]=[
   {kind:'intent',text:'implement feature',at:1},
   {kind:'assignment',workerId:'w1',dispatchId:'d1',text:'write tests',at:2},
   {kind:'tool',workerId:'w1',tool:'Edit',path:'old.ts',status:'ok',at:3},
   {kind:'tool',workerId:'w1',tool:'Bash',path:'old.ts',status:'pending',at:4},
   {kind:'permission',workerId:'w1',tool:'Bash',status:'denied',at:5},
   {kind:'interrupted',workerId:'w1',at:6},
   {kind:'compaction',text:'summary',at:7},
   {kind:'tool',workerId:'w1',tool:'Edit',path:'new.ts',status:'ok',at:8},
   {kind:'completion',workerId:'w1',text:'done',at:9},
  ]
  for(const event of events)store.append('c1',event)
  expect(store.context('c1')).toEqual([
   events[0],events[1],events[3],events[5],events[6],events[7],events[8],
  ])
  expect(store.context('other')).toEqual([])
  expect(store.context('c1',6)).toEqual(events.slice(0,6))
  expect(store.context('c1',7)).toEqual([events[0],events[1],events[3],events[5],events[6]])
  expect(store.context('c1',8)).toEqual([events[0],events[1],events[3],events[5],events[6],events[7]])
  expect(store.context('c1',9)).toEqual(store.context('c1'))
  expect(store.context('c1',0)).toEqual([])
  expect(store.context('c1',-1)).toEqual([])
 }finally{db.close()}
})

test('decisions are immutable, history pages newest first and stays scoped to one policy',()=>{
 const db=new Database(':memory:')
 try{
  const store=new OverseerStore(db)
  for(let i=0;i<25;i++)store.add(decision(`d${i}`,'c1',100+i,i===24?{workerId:'w1',dispatchId:'dispatch-1'}:{}))
  store.add(decision('x1','c2',50))
  store.add(decision('x2','c2',60))
  store.add({...decision('d0','c1',999),message:'overwritten'})
  expect(store.decision('d0')?.message).toBe('message d0')
  const page=store.history('c1')
  expect(page).toHaveLength(20)
  expect(page[0]).toMatchObject({id:'d24',coordinatorId:'c1',workerId:'w1',dispatchId:'dispatch-1',usage})
  expect(page[19].id).toBe('d5')
  const rest=store.history('c1',20)
  expect(rest.map(d=>d.id)).toEqual(['d4','d3','d2','d1','d0'])
  expect(store.history('c1',40)).toEqual([])
  expect(store.history('c2').map(d=>d.id)).toEqual(['x2','x1'])
  expect(store.history('c2').some(d=>d.coordinatorId==='c1')).toBe(false)
  expect(store.decision('x1')?.coordinatorId).toBe('c2')
  expect(store.historyIds()).toEqual(['c1','c2'])
 }finally{db.close()}
})

test('usage unknown flags and exact delivery actions persist across restart',()=>{
 const dir=mkdtempSync(join(tmpdir(),'orch-overseer-store-'))
 const path=join(dir,'overseer.sqlite')
 const unknownUsage:Usage={calls:2,tokens:0,cost:0.5,latencyMs:20,costUnknown:true,tokensUnknown:true}
 const knownUsage:Usage={calls:1,tokens:10,cost:0.25,latencyMs:5}
 try{
  const db=new Database(path)
  try{
   const store=new OverseerStore(db)
   store.save({coordinatorId:'c1',config,paused:false,epoch:'e',usage:unknownUsage,revision:0,generation:1,project:'project-a'})
   store.add(decision('d1','c1',10,{action:'queued',usage:unknownUsage}))
   store.add(decision('d2','c1',20,{action:'injected',usage:knownUsage}))
   expect(store.mark('d1','queued','interrupted')).toBe(true)
  }finally{db.close()}
  const reopened=new Database(path)
  try{
   const store=new OverseerStore(reopened)
   expect(store.get('c1')?.usage).toEqual(unknownUsage)
   expect(store.list()[0]?.usage).toEqual(unknownUsage)
   expect(store.decision('d1')).toMatchObject({action:'interrupted',usage:unknownUsage})
   expect(store.decision('d2')).toMatchObject({action:'injected',usage:knownUsage})
   expect(store.decision('d2')?.usage.costUnknown).toBeUndefined()
   expect(store.decision('d2')?.usage.tokensUnknown).toBeUndefined()
   expect(store.mark('d1','interrupted','unavailable')).toBe(true)
   expect(store.decision('d1')?.action).toBe('unavailable')
  }finally{reopened.close()}
 }finally{rmSync(dir,{recursive:true,force:true})}
})

test('checkpoint cursor and event windows persist across restart and invalidation discards open decisions',()=>{
 const dir=mkdtempSync(join(tmpdir(),'orch-overseer-store-'))
 const path=join(dir,'overseer.sqlite')
 try{
  const db=new Database(path)
  try{
   const store=new OverseerStore(db)
   store.save({coordinatorId:'c1',config,paused:false,epoch:'e',usage,revision:0,generation:1,project:'project-a'})
   store.save({coordinatorId:'c2',config,paused:false,epoch:'e',usage,revision:0,generation:1,project:'project-b'})
   store.append('c1',{kind:'intent',text:'one',at:1})
   store.append('c1',{kind:'tool',tool:'Edit',path:'a.ts',status:'ok',at:2})
   store.append('c1',{kind:'tool',tool:'Bash',path:'b.ts',status:'failed',at:3})
   expect(store.eventsAfter('c1')).toEqual([
    {revision:1,event:{kind:'intent',text:'one',at:1}},
    {revision:2,event:{kind:'tool',tool:'Edit',path:'a.ts',status:'ok',at:2}},
    {revision:3,event:{kind:'tool',tool:'Bash',path:'b.ts',status:'failed',at:3}},
   ])
   expect(store.eventsAfter('c1',1).map(entry=>entry.revision)).toEqual([2,3])
   expect(store.eventsAfter('missing')).toEqual([])
   expect(store.checkpoint('c1')).toBe(0)
   expect(store.setCheckpoint('c1',2)).toBe(2)
   expect(store.advanceCheckpoint('c1',1)).toBe(2)
   expect(store.advanceCheckpoint('c1',3)).toBe(3)
   expect(store.setCheckpoint('c2',-4)).toBe(0)
   store.add(decision('p1','c1',10,{action:'pending'}))
   store.add(decision('b1','c1',20,{action:'blocked'}))
   store.add(decision('s1','c1',30,{action:'sent'}))
   store.add(decision('x1','c1',40,{action:'dismissed'}))
   store.add(decision('o1','c1',50,{action:'observed'}))
   store.add(decision('p2','c2',60,{action:'pending'}))
   expect(store.decisionIds('c1')).toEqual(['p1'])
   expect(store.decisionIds('c1',['pending','blocked'])).toEqual(['b1','p1'])
   expect(store.invalidate('c1').map(d=>d.id)).toEqual(['b1','p1'])
   expect(store.decisionIds('c1',['pending','blocked'])).toEqual([])
   expect(store.decision('p1')?.action).toBe('discarded')
   expect(store.decision('b1')?.action).toBe('discarded')
   expect(store.decision('s1')?.action).toBe('sent')
   expect(store.decision('x1')?.action).toBe('dismissed')
   expect(store.decision('o1')?.action).toBe('observed')
  expect(store.decision('p2')?.action).toBe('pending')
  expect(store.invalidate('c1')).toEqual([])
  expect(store.pendingCount('c1')).toBe(0)
  expect(store.pendingCount('c2')).toBe(1)
  }finally{db.close()}
  const reopened=new Database(path)
  try{
   const store=new OverseerStore(reopened)
   expect(store.checkpoint('c1')).toBe(3)
   expect(store.eventsAfter('c1',3)).toEqual([])
   expect(store.decision('p1')?.action).toBe('discarded')
   expect(store.decision('b1')?.action).toBe('discarded')
   expect(store.decision('p2')?.action).toBe('pending')
   store.remove('c1')
   expect(store.checkpoint('c1')).toBe(0)
   expect(store.eventsAfter('c1')).toEqual([])
   expect(store.decision('p1')?.action).toBe('discarded')
  }finally{reopened.close()}
 }finally{rmSync(dir,{recursive:true,force:true})}
})

test('operation hashes persist on events and decisions, and pending counts cover all decision pages',()=>{
 const db=new Database(':memory:')
 try{
  const store=new OverseerStore(db)
  store.save({coordinatorId:'c1',config,paused:false,epoch:'e',usage,revision:0,generation:1,project:'project-a'})
  const hash='a'.repeat(64)
  expect(store.append('c1',{kind:'tool',tool:'Bash',path:'a.ts',status:'ok',key:'call-1',workerId:'w1',operation:hash,at:10})).toBe(1)
  expect(store.append('c1',{kind:'tool',tool:'Bash',path:'a.ts',status:'ok',key:'call-1',workerId:'w1',operation:hash,at:11})).toBe(0)
  expect(store.append('c1',{kind:'tool',tool:'Bash',path:'a.ts',status:'ok',key:'call-1',workerId:'w1',operation:'b'.repeat(64),at:12})).toBe(2)
  expect(store.append('c1',{kind:'tool',tool:'Bash',path:'a.ts',status:'ok',key:'call-1',workerId:'w1',at:13})).toBe(0)
  expect(store.context('c1')).toEqual([{kind:'tool',tool:'Bash',path:'a.ts',status:'ok',key:'call-1',workerId:'w1',operation:'b'.repeat(64),at:12}])
  expect(store.eventsAfter('c1').map(entry=>(entry.event as Evidence).operation)).toEqual(['b'.repeat(64)])
  store.add(decision('d1','c1',10,{action:'pending',operation:hash}))
  store.add(decision('d2','c1',20,{action:'pending',operation:'b'.repeat(64),generation:3}))
  store.add(decision('d3','c1',30,{action:'blocked',operation:hash}))
  store.add(decision('x1','c2',40,{action:'pending',operation:hash}))
  expect(store.decision('d1')?.operation).toBe(hash)
  expect(store.decision('d3')?.operation).toBe(hash)
  expect(store.history('c1').map(d=>d.operation)).toEqual([hash,'b'.repeat(64),hash])
  expect(store.pendingCount('c1')).toBe(2)
  expect(store.pendingCount('c1',2)).toBe(1)
  expect(store.pendingCount('c1',3)).toBe(1)
  expect(store.pendingCount('c2')).toBe(1)
  expect(store.pendingCount('missing')).toBe(0)
  expect(store.mark('d1','pending','sending')).toBe(true)
  expect(store.pendingCount('c1')).toBe(1)
  expect(store.decision('d1')?.operation).toBe(hash)
 }finally{db.close()}
})

test('existing decision tables gain the operation column without losing rows',()=>{
 const db=new Database(':memory:')
 try{
  db.exec("CREATE TABLE overseer_decisions(id TEXT PRIMARY KEY,coordinatorId TEXT NOT NULL,workerId TEXT,dispatchId TEXT,rule TEXT NOT NULL,message TEXT NOT NULL,evidence TEXT NOT NULL,revision INTEGER NOT NULL,generation INTEGER NOT NULL,at INTEGER NOT NULL,model TEXT NOT NULL,action TEXT NOT NULL,usage TEXT NOT NULL)")
  db.query("INSERT INTO overseer_decisions(id,coordinatorId,rule,message,evidence,revision,generation,at,model,action,usage) VALUES('old','c1','drift','m','e',1,1,10,'rules','pending',?)").run(JSON.stringify(usage))
  const store=new OverseerStore(db)
  expect(store.decision('old')).toMatchObject({id:'old',action:'pending'})
  expect(store.decision('old')?.operation).toBeUndefined()
  expect(store.pendingCount('c1')).toBe(1)
  store.add(decision('new','c1',20,{action:'pending',operation:'c'.repeat(64)}))
  expect(store.decision('new')?.operation).toBe('c'.repeat(64))
 }finally{db.close()}
})

test('mark performs atomic action transitions and removal clears only the target policy and evidence',()=>{
 const db=new Database(':memory:')
 try{
  const store=new OverseerStore(db)
  store.save({coordinatorId:'c1',config,paused:false,epoch:'e',usage,revision:0,generation:1,project:'project-a'})
  store.save({coordinatorId:'c2',config,paused:false,epoch:'e',usage,revision:0,generation:1,project:'project-b'})
  store.append('c1',{kind:'intent',text:'c1 work',at:1})
  store.append('c2',{kind:'intent',text:'c2 work',at:1})
  store.add(decision('a1','c1',10))
  store.add(decision('a2','c2',10))
  expect(store.mark('a1','review','sent')).toBe(true)
  expect(store.mark('a1','review','sent')).toBe(false)
  expect(store.mark('a1','review','dismissed')).toBe(false)
  expect(store.mark('a1','sent','dismissed')).toBe(true)
  expect(store.decision('a1')?.action).toBe('dismissed')
  expect(store.mark('missing','review','sent')).toBe(false)
  expect(store.mark('a2','review','sent')).toBe(true)
  expect(store.decision('a2')?.action).toBe('sent')
  store.remove('c1')
  expect(store.get('c1')).toBeUndefined()
  expect(store.context('c1')).toEqual([])
  expect(store.decision('a1')?.action).toBe('dismissed')
  expect(store.history('c1').map(d=>d.id)).toEqual(['a1'])
  expect(store.get('c2')).toBeDefined()
  expect(store.context('c2')).toEqual([{kind:'intent',text:'c2 work',at:1}])
  expect(store.decision('a2')?.action).toBe('sent')
  expect(store.append('c1',{kind:'intent',text:'fresh work',at:2})).toBe(1)
 }finally{db.close()}
})

test('init migration strips rules from saved acp configs and deactivates legacy local and enforce policies while keeping decision history',()=>{
 const dir=mkdtempSync(join(tmpdir(),'orch-overseer-store-'))
 const path=join(dir,'overseer.sqlite')
 try{
  const db=new Database(path)
  try{
   const store=new OverseerStore(db)
   store.save({coordinatorId:'c-acp',config:{...config,rules:['drift']} as Config,paused:false,epoch:'e-acp',usage,revision:0,generation:1,project:'project-a'})
   db.query('INSERT INTO overseer_policies(coordinatorId,config,paused,epoch,usage,revision,error,generation,project) VALUES(?,?,0,?,?,0,NULL,1,?)').run('c-local',JSON.stringify({scope:'session',mode:'observe',cadence:'manual',backend:'local',model:'rules',rules:['drift']}),'e-local',JSON.stringify(usage),'project-a')
   db.query('INSERT INTO overseer_policies(coordinatorId,config,paused,epoch,usage,revision,error,generation,project) VALUES(?,?,0,?,?,0,NULL,1,?)').run('c-enforce',JSON.stringify({scope:'fleet',mode:'enforce',cadence:'continuous',backend:'acp',agent:'omp',model:'overseer-model'}),'e-enforce',JSON.stringify(usage),'project-a')
   for(const id of ['c-local','c-enforce']){
    store.append(id,{kind:'intent',text:`${id} work`,at:1})
    store.setCheckpoint(id,1)
    store.add(decision(`${id}-open`,id,10,{action:'pending'}))
    store.add(decision(`${id}-sent`,id,20,{action:'sent'}))
   }
   store.append('c-acp',{kind:'intent',text:'acp work',at:1})
   store.add(decision('c-acp-open','c-acp',10,{action:'pending'}))
  }finally{db.close()}
  const reopened=new Database(path)
  try{
   const store=new OverseerStore(reopened)
   expect(store.get('c-acp')?.config).toEqual(config)
   expect(store.get('c-acp')?.config).not.toHaveProperty('rules')
   expect(store.get('c-local')).toBeUndefined()
   expect(store.get('c-enforce')).toBeUndefined()
   expect(store.context('c-local')).toEqual([])
   expect(store.context('c-enforce')).toEqual([])
   expect(store.checkpoint('c-local')).toBe(0)
   expect(store.checkpoint('c-enforce')).toBe(0)
   expect(store.context('c-acp')).toEqual([{kind:'intent',text:'acp work',at:1}])
   expect(store.history('c-local').map(d=>d.id)).toEqual(['c-local-sent','c-local-open'])
   expect(store.history('c-enforce').map(d=>d.id)).toEqual(['c-enforce-sent','c-enforce-open'])
   expect(store.history('c-local',0,true)).toEqual([])
   expect(store.decision('c-local-open')?.action).toBe('discarded')
   expect(store.decision('c-enforce-open')?.action).toBe('discarded')
   expect(store.decision('c-local-sent')?.action).toBe('sent')
   expect(store.decision('c-enforce-sent')?.action).toBe('sent')
   expect(store.decision('c-acp-open')?.action).toBe('pending')
   expect(store.pendingCount('c-acp')).toBe(1)
   expect(store.pendingCount('c-local')).toBe(0)
   const again=new OverseerStore(reopened)
   expect(again.get('c-acp')?.config).toEqual(config)
   expect(again.get('c-local')).toBeUndefined()
   expect(again.decision('c-local-open')?.action).toBe('discarded')
  }finally{reopened.close()}
 }finally{rmSync(dir,{recursive:true,force:true})}
})
