import {test,expect} from 'bun:test'
import {Database} from 'bun:sqlite'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Calibration} from '../src/monitor-calibration'
import type {Decision,Evidence,Finding,Mode,Rule} from '../src/monitor-types'

const evidence=(kind:Evidence['kind'],extra:Partial<Evidence>={}):Evidence=>({kind,...extra})
const decision=(id:string,rule:Rule,extra:Partial<Decision>={}):Decision=>({
 id,rule,message:'finding',evidence:'ev',coordinatorId:'c1',revision:1,generation:1,at:100,model:'rules',action:'pending',
 usage:{calls:1,tokens:10,cost:0.01,latencyMs:100},...extra,
})
const finding=(rule:Rule):Finding=>({rule,message:'msg',evidence:'ev'})

test('records unique events per project without storing raw text, paths or worker ids',()=>{
 const db=new Database(':memory:')
 try{
  const c=new Calibration(db)
  c.record('proj-a','e1',evidence('tool',{tool:'Bash',status:'running',text:'SECRET_TOKEN=abc',path:'C:/private/secret.txt',workerId:'w-secret',dispatchId:'d-secret',key:'secret-key',at:1}))
  c.record('proj-a','e1',evidence('tool',{tool:'Bash',status:'failed',at:2}))
  c.record('proj-a','e1',evidence('tool',{tool:'Bash',status:'failed',at:2}))
  c.record('proj-b','e1',evidence('tool',{tool:'Read',status:'ok',at:3}))
  c.record('', 'e2', evidence('tool',{tool:'Bash'}))
  c.record('proj-a','',evidence('tool',{tool:'Bash'}))
  c.record('proj-a','e3',{kind:'bogus'} as unknown as Evidence)
  c.record('proj-a','e4',null as unknown as Evidence)
  const a=c.summary('proj-a'),b=c.summary('proj-b')
  expect(a.events).toBe(1)
  expect(a.byKind).toEqual({tool:1})
  expect(b.events).toBe(1)
  expect(b.byKind).toEqual({tool:1})
  const columns=db.query<{name:string},[]>('PRAGMA table_info(monitor_cal_events)').all().map(row=>row.name)
  expect(columns).toEqual(['project','id','kind','tool','status','at','mode','restart'])
  const rows=db.query<Record<string,unknown>,[]>('SELECT * FROM monitor_cal_events ORDER BY project,id').all()
  expect(rows).toHaveLength(2)
  expect(rows[0].status).toBe('failed')
  expect(JSON.stringify(rows)).not.toContain('SECRET')
  expect(JSON.stringify(rows)).not.toContain('secret')
  expect(JSON.stringify(a)).not.toContain('secret')
  expect(JSON.stringify(a)).not.toContain('w-secret')
  expect(JSON.stringify(a)).not.toContain('private')
  expect(JSON.stringify(c.summary('missing'))).not.toContain('SECRET')
  expect(c.summary('missing').events).toBe(0)
 }finally{db.close()}
})

test('keeps per-project feedback from dismissals and overrides idempotently',()=>{
 const db=new Database(':memory:')
 try{
  const c=new Calibration(db)
  const usage={calls:2,tokens:20,cost:0.5,latencyMs:300}
  c.feedback('proj-a',decision('d1','retries',{usage}),'dismiss')
  c.feedback('proj-a',decision('d1','retries',{usage}),'dismiss')
  c.feedback('proj-a',decision('d1','retries',{usage}),'dismissed')
  c.feedback('proj-a',decision('d2','retries'),'dismissed')
  c.feedback('proj-a',decision('d3','retries'),'dismissed')
  c.feedback('proj-a',decision('d4','drift',{usage:{calls:1,tokens:5,cost:0.1,latencyMs:50}}),'override')
  c.feedback('proj-a',decision('d4','drift'),'overridden')
  c.feedback('proj-a',decision('d5','premature-completion'),'sent')
  c.feedback('proj-b',decision('d1','retries'),'dismissed')
  c.feedback('proj-a',decision('d6','retries',{usage:{calls:-5,tokens:Number.NaN,cost:-1,latencyMs:-2}}),'override')
  c.feedback('proj-a',decision('d7','retries'),'override')
  c.feedback('proj-a',decision('d8','retries'),'unknown-action')
  c.feedback('proj-a',{id:'',rule:'retries'} as Decision,'dismissed')
  c.feedback('proj-a',{id:'bad',rule:'bogus'} as unknown as Decision,'dismissed')
  c.feedback('proj-a',decision('bad-action','retries'),'')
  const a=c.summary('proj-a'),b=c.summary('proj-b')
  expect(a.rules.retries).toMatchObject({decisions:6,dismissals:3,overrides:2,falsePositives:5,falsePositiveRate:0.8333})
  expect(a.rules.drift).toMatchObject({decisions:1,dismissals:0,overrides:1,falsePositives:1,overrideRate:1})
  expect(a.rules['premature-completion']).toMatchObject({decisions:1,dismissals:0,overrides:0,falsePositives:0,falsePositiveRate:0})
  expect(a.falsePositives).toMatchObject({decisions:8,dismissals:3,overrides:3,total:6})
  expect(a.falsePositives.rate).toBe(0.75)
  expect(a.usage).toEqual({calls:8,tokens:75,cost:0.65,latencyMs:850})
  expect(a.averageLatencyMs).toBe(106.25)
  expect(b.rules.retries).toMatchObject({decisions:1,dismissals:1,overrides:0,falsePositives:1})
  expect(b.events).toBe(0)
  expect(b.usage.calls).toBe(1)
  expect(b.averageLatencyMs).toBe(100)
 }finally{db.close()}
})

test('deduplicates usage per decision when the same decision receives multiple actions',()=>{
 const db=new Database(':memory:')
 try{
  const c=new Calibration(db)
  const usage={calls:2,tokens:20,cost:0.5,latencyMs:300}
  c.feedback('p',decision('d1','retries',{usage}),'sent')
  c.feedback('p',decision('d1','retries',{usage}),'dismissed')
  c.feedback('p',decision('d1','retries',{usage}),'overridden')
  const s=c.summary('p')
  expect(s.usage).toEqual({calls:2,tokens:20,cost:0.5,latencyMs:300})
  expect(s.falsePositives).toMatchObject({decisions:1,dismissals:1,overrides:1,total:1,rate:1})
  expect(s.rules.retries).toMatchObject({decisions:1,dismissals:1,overrides:1,falsePositives:1})
  expect(s.averageLatencyMs).toBe(300)
 }finally{db.close()}
})

test('tunes repeated low-value advisory rules without weakening enforcement',()=>{
 const db=new Database(':memory:')
 try{
  const c=new Calibration(db)
  for(const id of ['r1','r2','r3']){
   c.feedback('p',decision(id,'retries'),'dismissed')
   c.feedback('p',decision(`o-${id}`,'drift'),'overridden')
  }
  for(const rule of ['test-tampering','benchmark-mismatch','premature-completion','conflicting-edits'] as Rule[]){
   for(let i=0;i<5;i++)c.feedback('p',decision(`${rule}-${i}`,rule),'dismissed')
  }
  c.feedback('q',decision('r1','retries'),'dismissed')
  c.feedback('q',decision('r2','retries'),'dismissed')
  for(const id of ['r1','r2']){
   c.feedback('mixed',decision(id,'retries'),'dismissed')
   c.feedback('mixed',decision(id,'retries'),'dismissed')
  }
  for(const id of ['r3','r4','r5']){
   c.feedback('mixed',decision(id,'retries'),'dismissed')
  }
  c.feedback('mixed',decision('r6','retries'),'sent')
  c.feedback('mixed',decision('r7','retries'),'sent')
  for(const id of ['b1','b2','b3'])c.feedback('boundary',decision(id,'retries'),'dismissed')
  c.feedback('boundary',decision('b4','retries'),'sent')
  for(const id of ['n1','n2'])c.feedback('below-rate',decision(id,'retries'),'dismissed')
  c.feedback('below-rate',decision('n3','retries'),'sent')
  const input=[finding('retries'),finding('drift'),finding('test-tampering'),finding('benchmark-mismatch'),finding('premature-completion'),finding('conflicting-edits')]
  const tuned=c.tune('p',input)
  expect(tuned.map(item=>item.rule)).toEqual(['test-tampering','benchmark-mismatch','premature-completion','conflicting-edits'])
  expect(input).toHaveLength(6)
  expect(c.tune('q',[finding('retries')]).map(item=>item.rule)).toEqual(['retries'])
  expect(c.tune('mixed',[finding('retries')]).map(item=>item.rule)).toEqual(['retries'])
  expect(c.tune('boundary',[finding('retries')])).toEqual([])
  expect(c.tune('below-rate',[finding('retries')]).map(item=>item.rule)).toEqual(['retries'])
  expect(c.tune('p',[])).toEqual([])
  expect(c.tune('', [finding('retries')]).map(item=>item.rule)).toEqual(['retries'])
  expect(c.tune('p',[null as unknown as Finding,finding('retries'),finding('drift')]) as unknown[]).toEqual([null])
  for(const id of ['x1','x2','x3']){
   c.feedback('p',decision(id,'retries'),'dismissed')
   c.feedback('p',decision(id,'retries'),'dismissed')
  }
  const again=c.tune('p',[finding('retries')])
  expect(again).toEqual([])
 }finally{db.close()}
})

test('compares observe baseline against active modes for outcomes, false positives, latency and cost',()=>{
 const db=new Database(':memory:')
 try{
  const c=new Calibration(db)
  const observe:Mode='observe',advise:Mode='advise',enforce:Mode='enforce'
  c.record('repo','o1',evidence('completion',{status:'completed',at:1}),observe)
  c.record('repo','o2',evidence('completion',{status:'completed',at:2}),observe)
  c.record('repo','o3',evidence('completion',{status:'failed',at:3}),observe)
  c.record('repo','o4',evidence('interrupted',{status:'broker-restart',key:'restart',at:4}),observe)
  c.record('repo','o5',evidence('interrupted',{status:'paused',key:'user-pause',at:5}),observe)
  c.record('repo','o6',evidence('tool',{tool:'Bash',status:'ok',at:6}),observe)
  c.record('repo','a1',evidence('completion',{status:'completed',at:7}),advise)
  c.record('repo','a2',evidence('completion',{status:'completed',at:8}),advise)
  c.record('repo','a3',evidence('completion',{status:'completed',at:9}),advise)
  c.record('repo','a4',evidence('completion',{status:'failed',at:10}),advise)
  c.record('repo','a5',evidence('interrupted',{status:'paused',at:11}),advise)
  c.record('repo','e1',evidence('completion',{status:'completed',at:12}),enforce)
  c.record('repo','e2',evidence('completion',{status:'failed',at:13}),enforce)
  c.record('repo','e3',evidence('interrupted',{status:'restart',at:14}),enforce)
  c.record('repo','a6',evidence('completion',{status:'cancelled',at:15}),advise)
  c.feedback('repo',decision('ad1','retries',{usage:{calls:1,tokens:10,cost:0.01,latencyMs:100}}),'dismissed',advise)
  c.feedback('repo',decision('ad2','drift',{usage:{calls:1,tokens:20,cost:0.02,latencyMs:200}}),'overridden',advise)
  c.feedback('repo',decision('ad3','retries',{usage:{calls:2,tokens:30,cost:0.03,latencyMs:300}}),'sent',advise)
  c.feedback('repo',decision('ed1','test-tampering',{usage:{calls:1,tokens:40,cost:0.04,latencyMs:400}}),'dismissed',enforce)
  c.feedback('repo',decision('ed2','test-tampering',{usage:{calls:1,tokens:50,cost:0.05,latencyMs:500}}),'sent',enforce)
  const s=c.summary('repo')
  expect(s.events).toBe(15)
  expect(s.byKind).toEqual({completion:10,interrupted:4,tool:1})
  expect(s.outcomes).toEqual({tasks:10,completed:6,failed:4,unknown:0,interrupted:4,restarts:2,completionRate:0.6})
  expect(s.modes.observe.events).toBe(6)
  expect(s.modes.observe.outcomes).toEqual({tasks:3,completed:2,failed:1,unknown:0,interrupted:2,restarts:1,completionRate:0.6667})
  expect(s.modes.advise.events).toBe(6)
  expect(s.modes.advise.outcomes).toEqual({tasks:5,completed:3,failed:2,unknown:0,interrupted:1,restarts:0,completionRate:0.6})
  expect(s.modes.enforce.events).toBe(3)
  expect(s.modes.enforce.outcomes).toEqual({tasks:2,completed:1,failed:1,unknown:0,interrupted:1,restarts:1,completionRate:0.5})
  expect(s.modes.advise.falsePositives).toEqual({decisions:3,dismissals:1,overrides:1,total:2,rate:0.6667})
  expect(s.modes.enforce.falsePositives).toEqual({decisions:2,dismissals:1,overrides:0,total:1,rate:0.5})
  expect(s.modes.advise.usage).toEqual({calls:4,tokens:60,cost:0.06,latencyMs:600})
  expect(s.modes.advise.averageLatencyMs).toBe(200)
  expect(s.modes.enforce.usage).toEqual({calls:2,tokens:90,cost:0.09,latencyMs:900})
  expect(s.modes.enforce.averageLatencyMs).toBe(450)
  expect(s.modes.observe.usage).toEqual({calls:0,tokens:0,cost:null,latencyMs:0})
  expect(s.modes.observe.averageLatencyMs).toBeNull()
  expect(s.usage).toEqual({calls:6,tokens:150,cost:0.15,latencyMs:1500})
  expect(s.averageLatencyMs).toBe(300)
  expect(s.falsePositives).toEqual({decisions:5,dismissals:2,overrides:1,total:3,rate:0.6})
  expect(s.rules.retries).toMatchObject({decisions:2,dismissals:1,overrides:0,falsePositives:1,falsePositiveRate:0.5})
  expect(s.baseline).toBe(s.modes.observe)
  expect(s.active.advise).toBe(s.modes.advise)
  expect(s.active.steer).toBe(s.modes.steer)
  expect(s.active.enforce).toBe(s.modes.enforce)
  expect(s.comparison.baseline).toBe('observe')
  expect(s.comparison.advise).toMatchObject({
   events:0,completed:1,failed:1,unknown:0,interrupted:-1,restarts:-1,completionRate:-0.0667,
   falsePositives:2,dismissals:1,overrides:1,falsePositiveRate:null,calls:4,tokens:60,cost:0.06,latencyMs:600,averageLatencyMs:null,
  })
  expect(s.comparison.enforce).toMatchObject({
   events:-3,completed:-1,failed:0,unknown:0,interrupted:-1,restarts:0,completionRate:-0.1667,
   falsePositives:1,dismissals:1,overrides:0,falsePositiveRate:null,calls:2,tokens:90,cost:0.09,latencyMs:900,averageLatencyMs:null,
  })
 }finally{db.close()}
})

test('handles missing cost and zero-decision comparisons safely',()=>{
 const db=new Database(':memory:')
 try{
  const c=new Calibration(db)
  c.feedback('p',decision('d1','retries',{usage:{calls:1,tokens:5,cost:null,latencyMs:40}}),'sent','advise')
  c.feedback('p',decision('d2','retries',{usage:{calls:1,tokens:5,cost:0.2,latencyMs:60}}),'dismissed','advise')
  const s=c.summary('p')
  expect(s.usage.cost).toBe(0.2)
  expect(s.modes.advise.usage.cost).toBe(0.2)
  expect(s.modes.observe.usage.cost).toBeNull()
  expect(s.comparison.advise.cost).toBe(0.2)
  expect(s.modes.advise.falsePositives.rate).toBe(0.5)
  expect(s.comparison.advise.falsePositiveRate).toBeNull()
  expect(s.comparison.advise.averageLatencyMs).toBeNull()
  expect(s.comparison.advise.completionRate).toBeNull()
  expect(c.summary('empty').outcomes.completionRate).toBeNull()
  expect(c.summary('empty').falsePositives.rate).toBeNull()
  expect(c.summary('empty').rules.retries.decisions).toBe(0)
 }finally{db.close()}
})

test('keeps enforcement rules through tamper, benchmark and retry scenarios',()=>{
 const db=new Database(':memory:')
 try{
  const c=new Calibration(db)
  for(let i=0;i<4;i++)c.feedback('tamper',decision(`t${i}`,'test-tampering'),'dismissed')
  for(let i=0;i<3;i++)c.feedback('tamper',decision(`b${i}`,'benchmark-mismatch'),'dismissed')
  for(let i=0;i<4;i++)c.feedback('tamper',decision(`r${i}`,'retries'),'dismissed')
  for(let i=0;i<3;i++)c.feedback('tamper',decision(`dr${i}`,'drift'),'overridden')
  c.feedback('tamper',decision('p1','premature-completion'),'overridden')
  c.feedback('tamper',decision('p2','premature-completion'),'overridden')
  c.feedback('tamper',decision('p3','premature-completion'),'overridden')
  c.record('tamper','ev1',evidence('tool',{tool:'Bash',status:'failed',at:1}),'enforce')
  c.record('tamper','ev2',evidence('completion',{status:'completed',at:2}),'enforce')
  const s=c.summary('tamper')
  expect(s.rules['test-tampering']).toMatchObject({decisions:4,dismissals:4,falsePositives:4,falsePositiveRate:1})
  expect(s.rules['benchmark-mismatch']).toMatchObject({decisions:3,dismissals:3,falsePositives:3})
  expect(s.rules['premature-completion']).toMatchObject({decisions:3,dismissals:0,overrides:3,falsePositives:3})
  expect(s.rules.retries).toMatchObject({decisions:4,dismissals:4,falsePositives:4})
  const tuned=c.tune('tamper',[finding('test-tampering'),finding('benchmark-mismatch'),finding('premature-completion'),finding('retries'),finding('drift')])
  expect(tuned.map(item=>item.rule)).toEqual(['test-tampering','benchmark-mismatch','premature-completion'])
  expect(s.modes.enforce.events).toBe(2)
  expect(s.modes.enforce.outcomes.completed).toBe(1)
 }finally{db.close()}
})

test('records no-finding review usage authoritatively without double counting feedback',()=>{
 const db=new Database(':memory:')
 try{
  const c=new Calibration(db)
  c.recordReview('p',{calls:1,tokens:12,cost:0.02,latencyMs:120},'advise')
  c.recordReview('p',{calls:1,tokens:8,cost:null,latencyMs:80},'advise')
  c.recordReview('p',{calls:1,tokens:5,cost:0.01,latencyMs:50},'observe')
  c.recordReview('p',{calls:1,tokens:5,cost:0.01,latencyMs:50},'enforce','r1')
  c.recordReview('p',{calls:1,tokens:5,cost:0.01,latencyMs:50},'enforce','r1')
  c.recordReview('',{calls:1,tokens:1,cost:0.01,latencyMs:1},'advise')
  c.recordReview('p',null as unknown as {calls:number;tokens:number;cost:number|null;latencyMs:number},'advise')
  c.feedback('p',decision('d1','retries',{usage:{calls:2,tokens:20,cost:0.05,latencyMs:200}}),'dismissed','advise')
  const s=c.summary('p')
  expect(s.reviews).toBe(4)
  expect(s.modes.advise.reviews).toBe(2)
  expect(s.modes.advise.usage).toEqual({calls:2,tokens:20,cost:0.02,latencyMs:200,costUnknown:true})
  expect(s.modes.advise.averageLatencyMs).toBe(100)
  expect(s.modes.advise.falsePositives).toMatchObject({decisions:1,dismissals:1,total:1,rate:1})
  expect(s.modes.observe.reviews).toBe(1)
  expect(s.modes.observe.usage).toEqual({calls:1,tokens:5,cost:0.01,latencyMs:50})
  expect(s.modes.observe.averageLatencyMs).toBe(50)
  expect(s.modes.enforce.reviews).toBe(1)
  expect(s.modes.enforce.usage).toEqual({calls:1,tokens:5,cost:0.01,latencyMs:50})
  expect(s.modes.enforce.averageLatencyMs).toBe(50)
  expect(s.usage).toEqual({calls:4,tokens:30,cost:0.04,latencyMs:300,costUnknown:true})
  expect(s.averageLatencyMs).toBe(75)
  expect(s.comparison.advise).toMatchObject({calls:1,tokens:15,cost:0.01,latencyMs:150,averageLatencyMs:50})
  expect(s.comparison.enforce).toMatchObject({calls:0,tokens:0,cost:0,latencyMs:0,averageLatencyMs:0})
  expect(c.summary('other').reviews).toBe(0)
 }finally{db.close()}
})

test('persists calibration across restarts and ignores replayed events and feedback',()=>{
 const dir=mkdtempSync(join(tmpdir(),'monitor-calibration-'))
 const path=join(dir,'monitor.sqlite')
 try{
  const first=new Database(path)
  try{
   const c=new Calibration(first)
   c.record('project','ev1',evidence('completion',{status:'completed',at:10}),'advise')
   c.record('project','ev2',evidence('interrupted',{status:'broker-restart',at:11}),'advise')
   for(const id of ['d1','d2','d3'])c.feedback('project',decision(id,'retries',{usage:{calls:1,tokens:10,cost:0.01,latencyMs:100}}),'dismissed','advise')
   const before=c.summary('project')
   expect(before.events).toBe(2)
   expect(before.rules.retries.decisions).toBe(3)
  }finally{first.close()}
  const second=new Database(path)
  try{
   const c=new Calibration(second)
   c.record('project','ev1',evidence('completion',{status:'completed',at:10}),'advise')
   c.record('project','ev2',evidence('interrupted',{status:'broker-restart',at:11}),'advise')
   for(const id of ['d1','d2','d3'])c.feedback('project',decision(id,'retries',{usage:{calls:1,tokens:10,cost:0.01,latencyMs:100}}),'dismissed','advise')
   const after=c.summary('project')
   expect(after.events).toBe(2)
   expect(after.outcomes).toMatchObject({tasks:1,completed:1,interrupted:1,restarts:1,completionRate:1})
   expect(after.rules.retries).toMatchObject({decisions:3,dismissals:3,falsePositives:3,falsePositiveRate:1})
   expect(after.usage).toEqual({calls:3,tokens:30,cost:0.03,latencyMs:300})
   expect(c.tune('project',[finding('retries'),finding('test-tampering')]).map(item=>item.rule)).toEqual(['test-tampering'])
   c.record('project','ev1',evidence('completion',{status:'failed',at:12}),'advise')
   const updated=c.summary('project')
   expect(updated.events).toBe(2)
   expect(updated.outcomes).toMatchObject({tasks:1,completed:0,failed:1,completionRate:0})
   c.record('project','ev3',evidence('interrupted',{status:'paused',key:'user-pause',at:13}),'advise')
   expect(c.summary('project').outcomes).toMatchObject({interrupted:2,restarts:1})
  expect(c.summary('other').events).toBe(0)
 }finally{second.close()}
 }finally{rmSync(dir,{recursive:true,force:true})}
})

test('normalizes adapter completion statuses including end_turn and stop',()=>{
 const db=new Database(':memory:')
 try{
  const c=new Calibration(db)
  const statuses=['end_turn','stop','stop_sequence','done','completed','End Turn','failed','error','cancelled','aborted','max_tokens','refusal','unrecognized']
  statuses.forEach((status,index)=>c.record('p',`e${index}`,evidence('completion',{status,at:index+1}),'observe'))
  const s=c.summary('p')
  expect(s.outcomes).toEqual({tasks:13,completed:6,failed:6,unknown:1,interrupted:0,restarts:0,completionRate:0.5})
  expect(s.modes.observe.outcomes).toEqual(s.outcomes)
 }finally{db.close()}
})

test('labels observe as the monitored comparison and ignores disabled collection',()=>{
 const db=new Database(':memory:')
 try{
  const c=new Calibration(db)
  const off='off' as unknown as Mode
  c.record('p','o1',evidence('completion',{status:'end_turn',at:1}),'observe')
  c.record('p','off1',evidence('completion',{status:'completed',at:2}),off)
  c.record('p','bad1',evidence('tool',{tool:'Bash',at:3}),'unmonitored' as unknown as Mode)
  c.feedback('p',decision('d1','retries'),'dismissed',off)
  c.feedback('p',decision('d2','retries'),'dismissed','observe')
  c.recordReview('p',{calls:1,tokens:5,cost:0.01,latencyMs:10},off)
  const s=c.summary('p')
  expect(s.events).toBe(1)
  expect(s.byKind).toEqual({completion:1})
  expect(s.modes.observe.events).toBe(1)
  expect(s.modes.observe.outcomes.completed).toBe(1)
  expect(s.modes.observe.falsePositives.decisions).toBe(1)
  expect(s.falsePositives.decisions).toBe(1)
  expect(s.reviews).toBe(0)
  expect(s.baseline).toBe(s.modes.observe)
  expect(s.comparison.baseline).toBe('observe')
  expect(s.comparison.baselineLabel).toBe('Observe (monitored, no intervention); Off runs are not collected')
 }finally{db.close()}
})

test('counts a decision once across repeated feedback, rules and modes',()=>{
 const db=new Database(':memory:')
 try{
  const c=new Calibration(db)
  const usage={calls:2,tokens:20,cost:0.5,latencyMs:300}
  c.feedback('p',decision('d1','retries',{usage}),'dismissed','observe')
  c.feedback('p',decision('d1','retries',{usage}),'dismissed','advise')
  c.feedback('p',decision('d1','drift',{usage}),'overridden','enforce')
  c.feedback('p',decision('d1','retries',{usage}),'overridden','advise')
  for(const id of ['d2','d3'])c.feedback('p',decision(id,'retries'),'sent','observe')
  const s=c.summary('p')
  expect(s.falsePositives).toEqual({decisions:3,dismissals:1,overrides:1,total:1,rate:0.3333})
  expect(s.rules.retries).toMatchObject({decisions:3,dismissals:1,overrides:1,falsePositives:1})
  expect(s.rules.drift).toMatchObject({decisions:0,dismissals:0,overrides:0,falsePositives:0})
  expect(s.modes.observe.falsePositives).toEqual({decisions:3,dismissals:1,overrides:1,total:1,rate:0.3333})
  expect(s.modes.observe.usage).toEqual({calls:4,tokens:40,cost:0.52,latencyMs:500})
  expect(s.modes.advise.falsePositives.decisions).toBe(0)
  expect(s.modes.enforce.falsePositives.decisions).toBe(0)
  for(const id of ['q1','q2']){
   c.feedback('q',decision(id,'retries'),'dismissed','observe')
   c.feedback('q',decision(id,'retries'),'dismissed','advise')
   c.feedback('q',decision(id,'retries'),'dismissed','enforce')
   c.feedback('q',decision(id,'drift'),'dismissed','observe')
   c.feedback('q',decision(id,'retries'),'overridden','advise')
  }
  const q=c.summary('q')
  expect(q.falsePositives).toEqual({decisions:2,dismissals:2,overrides:2,total:2,rate:1})
  expect(q.rules.retries).toMatchObject({decisions:2,dismissals:2,overrides:2,falsePositives:2})
  expect(q.rules.drift.decisions).toBe(0)
  expect(c.tune('q',[finding('retries')]).map(item=>item.rule)).toEqual(['retries'])
 }finally{db.close()}
})

test('preserves unknown cost and token indicators on aggregation',()=>{
 const db=new Database(':memory:')
 try{
  const c=new Calibration(db)
  c.feedback('p',decision('d1','retries',{usage:{calls:1,tokens:0,cost:null,latencyMs:10,costUnknown:true,tokensUnknown:true}}),'sent','advise')
  c.feedback('p',decision('d2','retries',{usage:{calls:1,tokens:10,cost:0.1,latencyMs:20}}),'sent','advise')
  c.recordReview('p',{calls:1,tokens:0,cost:null,latencyMs:40,costUnknown:true,tokensUnknown:true},'enforce','r1')
  c.recordReview('p',{calls:1,tokens:4,cost:0.2,latencyMs:60},'enforce','r2')
  const s=c.summary('p')
  expect(s.modes.advise.usage).toEqual({calls:2,tokens:10,cost:0.1,latencyMs:30,costUnknown:true,tokensUnknown:true})
  expect(s.modes.enforce.usage).toEqual({calls:2,tokens:4,cost:0.2,latencyMs:100,costUnknown:true,tokensUnknown:true})
  expect(s.modes.observe.usage).toEqual({calls:0,tokens:0,cost:null,latencyMs:0})
  expect(s.usage).toEqual({calls:4,tokens:14,cost:0.3,latencyMs:130,costUnknown:true,tokensUnknown:true})
  expect(s.comparison.advise).toMatchObject({cost:0.1,costUnknown:true,tokensUnknown:true})
  expect(s.comparison.enforce).toMatchObject({cost:0.2,costUnknown:true,tokensUnknown:true})
  c.feedback('q',decision('d3','retries',{usage:{calls:1,tokens:0,cost:null,latencyMs:30}}),'sent','observe')
  const q=c.summary('q')
  expect(q.modes.observe.usage).toEqual({calls:1,tokens:0,cost:null,latencyMs:30,costUnknown:true})
  expect(q.comparison.advise).toMatchObject({cost:null,costUnknown:true})
  expect(q.comparison.advise.tokensUnknown).toBeUndefined()
 }finally{db.close()}
})

test('normalizes queued and injected delivery actions as sent while preserving unavailable and discarded',()=>{
 const db=new Database(':memory:')
 try{
  const c=new Calibration(db)
  c.feedback('p',decision('q1','retries'),'queued','advise')
  c.feedback('p',decision('q2','retries'),'injected','advise')
  c.feedback('p',decision('q3','retries'),'unavailable','advise')
  c.feedback('p',decision('q4','retries'),'discarded','advise')
  const s=c.summary('p')
  expect(s.falsePositives).toMatchObject({decisions:4,dismissals:0,overrides:0,total:0,rate:0})
  expect(s.rules.retries).toMatchObject({decisions:4,dismissals:0,overrides:0,falsePositives:0})
  expect(s.usage.calls).toBe(4)
  const rows=db.query<{decisionId:string;action:string},[string]>('SELECT decisionId,action FROM monitor_cal_feedback WHERE project=? ORDER BY decisionId').all('p')
  expect(rows).toEqual([
   {decisionId:'q1',action:'sent'},
   {decisionId:'q2',action:'sent'},
   {decisionId:'q3',action:'unavailable'},
   {decisionId:'q4',action:'discarded'},
  ])
 }finally{db.close()}
})

test('persists unknown usage indicators across restarts',()=>{
 const dir=mkdtempSync(join(tmpdir(),'monitor-calibration-unknown-'))
 const path=join(dir,'monitor.sqlite')
 try{
  const first=new Database(path)
  try{
   const c=new Calibration(first)
   c.recordReview('project',{calls:1,tokens:0,cost:null,latencyMs:10,costUnknown:true,tokensUnknown:true},'advise','review-unknown')
   c.feedback('project',decision('d1','retries',{usage:{calls:1,tokens:0,cost:null,latencyMs:20,costUnknown:true,tokensUnknown:true}}),'sent','advise')
  }finally{first.close()}
  const second=new Database(path)
  try{
   const s=new Calibration(second).summary('project')
   expect(s.modes.advise.usage).toEqual({calls:1,tokens:0,cost:null,latencyMs:10,costUnknown:true,tokensUnknown:true})
   expect(s.reviews).toBe(1)
   expect(s.usage.costUnknown).toBe(true)
   expect(s.usage.tokensUnknown).toBe(true)
  }finally{second.close()}
 }finally{rmSync(dir,{recursive:true,force:true})}
})
