import type {Database} from 'bun:sqlite'
import {createHash} from 'node:crypto'
import type {Config,Decision,Evidence,Usage} from './overseer-types'

export type Policy={coordinatorId:string;config:Config;paused:boolean;epoch:string;usage:Usage;revision:number;error?:string;generation:number;project:string}

const HISTORY_PAGE=20
const RECENT_LIMIT=200
const RETAIN_LIMIT=100
const TERMINAL_STATUSES=['ok','done','completed','success','succeeded','allowed','approved','denied','preflight','finished']
const TERMINAL_SQL=TERMINAL_STATUSES.map(status=>`'${status}'`).join(',')
const UNRESOLVED_SQL=`(kind='interrupted' OR (kind IN ('tool','permission') AND (status IS NULL OR status='' OR lower(status) NOT IN (${TERMINAL_SQL}))))`
const EVIDENCE_KEYS=['kind','text','tool','path','status','key','workerId','dispatchId','operation','exitCode','output','at'] as const

type PolicyRow={coordinatorId:string;config:string;paused:number;epoch:string;usage:string;revision:number;error:string|null;generation:number;project:string}
type EventRow={revision:number;data:string}
type DecisionRow={id:string;coordinatorId:string;workerId:string|null;dispatchId:string|null;operation:string|null;rule:Decision['rule'];message:string;evidence:string;revision:number;generation:number;at:number;model:string;action:string;usage:string}

function parseJson<T>(text:string,fallback:T):T{
 try{return JSON.parse(text) as T}catch{return fallback}
}

function normalizeUsage(value:Partial<Usage>|undefined):Usage{
 const usage:Usage={
  calls:typeof value?.calls==='number'&&Number.isFinite(value.calls)?value.calls:0,
  tokens:typeof value?.tokens==='number'&&Number.isFinite(value.tokens)?value.tokens:0,
  cost:typeof value?.cost==='number'&&Number.isFinite(value.cost)?value.cost:null,
  latencyMs:typeof value?.latencyMs==='number'&&Number.isFinite(value.latencyMs)?value.latencyMs:0,
 }
 if(typeof value?.costUnknown==='boolean')usage.costUnknown=value.costUnknown
 if(typeof value?.tokensUnknown==='boolean')usage.tokensUnknown=value.tokensUnknown
 return usage
}

function canonical(value:unknown):string{
 if(value===null||typeof value!=='object')return JSON.stringify(value)
 if(Array.isArray(value))return `[${value.map(canonical).join(',')}]`
 const entries=Object.entries(value as Record<string,unknown>)
  .filter(([,v])=>v!==undefined)
  .sort(([a],[b])=>a<b?-1:a>b?1:0)
 return `{${entries.map(([k,v])=>`${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`
}

function cleanEvidence(event:Evidence):Evidence{
 const out:Evidence={kind:event.kind}
 for(const key of EVIDENCE_KEYS){
  const value=event[key]
  if(value!==undefined)out[key]=value as never
 }
 return out
}

function eventKey(event:Evidence){
 if(typeof event.key==='string'&&event.key.length)return `key:${event.kind}:${event.workerId??''}:${event.dispatchId??''}:${event.key}`
 return `fp:${createHash('sha256').update(canonical(cleanEvidence(event))).digest('hex')}`
}

function mergeEvidence(existing:Evidence,incoming:Evidence):Evidence{
 const merged:Evidence={...existing}
 for(const key of EVIDENCE_KEYS){
  const value=incoming[key]
  if(value!==undefined)merged[key]=value as never
 }
 return merged
}

function evidenceContent(event:Evidence){
 return canonical({...cleanEvidence(event),at:undefined})
}

function rowToDecision(row:DecisionRow):Decision{
 const decision:Decision={
  id:row.id,
  coordinatorId:row.coordinatorId,
  rule:row.rule,
  message:row.message,
  evidence:row.evidence,
  revision:row.revision,
  generation:row.generation,
  at:row.at,
  model:row.model,
  action:row.action,
  usage:normalizeUsage(parseJson<Partial<Usage>|undefined>(row.usage,undefined)),
 }
 if(row.workerId!=null)decision.workerId=row.workerId
 if(row.dispatchId!=null)decision.dispatchId=row.dispatchId
 if(row.operation!=null)decision.operation=row.operation
 return decision
}

export class OverseerStore{
 private ready=false

 constructor(private readonly db:Database){}

 private init(){
  if(this.ready)return
  this.db.exec(`CREATE TABLE IF NOT EXISTS overseer_policies(coordinatorId TEXT PRIMARY KEY,config TEXT NOT NULL,paused INTEGER NOT NULL,epoch TEXT NOT NULL,usage TEXT NOT NULL,revision INTEGER NOT NULL,error TEXT,generation INTEGER NOT NULL,project TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS overseer_events(id INTEGER PRIMARY KEY AUTOINCREMENT,coordinatorId TEXT NOT NULL,revision INTEGER NOT NULL,dedupKey TEXT NOT NULL,kind TEXT NOT NULL,status TEXT,data TEXT NOT NULL,at INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS overseer_events_dedup ON overseer_events(coordinatorId,dedupKey);
CREATE INDEX IF NOT EXISTS overseer_events_coordinator ON overseer_events(coordinatorId,revision);
CREATE TABLE IF NOT EXISTS overseer_decisions(id TEXT PRIMARY KEY,coordinatorId TEXT NOT NULL,workerId TEXT,dispatchId TEXT,operation TEXT,rule TEXT NOT NULL,message TEXT NOT NULL,evidence TEXT NOT NULL,revision INTEGER NOT NULL,generation INTEGER NOT NULL,at INTEGER NOT NULL,model TEXT NOT NULL,action TEXT NOT NULL,usage TEXT NOT NULL,archived INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS overseer_decisions_history ON overseer_decisions(coordinatorId,at DESC);
CREATE TABLE IF NOT EXISTS overseer_checkpoints(coordinatorId TEXT PRIMARY KEY,cursor INTEGER NOT NULL);`)
  const columns=this.db.query<{name:string},[]>("PRAGMA table_info(overseer_decisions)").all()
  if(!columns.some(column=>column.name==='operation'))this.db.exec('ALTER TABLE overseer_decisions ADD COLUMN operation TEXT')
  if(!columns.some(column=>column.name==='archived')){
   this.db.exec(`ALTER TABLE overseer_decisions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
UPDATE overseer_decisions SET archived=1 WHERE coordinatorId NOT IN (SELECT coordinatorId FROM overseer_policies)`)
  }
  this.migrate()
  this.ready=true
 }

 private migrate(){
  const rows=this.db.query<{coordinatorId:string;config:string},[]>('SELECT coordinatorId,config FROM overseer_policies').all()
  const legacy:string[]=[]
  const stripped:{id:string;config:string}[]=[]
  for(const row of rows){
   const parsed=parseJson<unknown>(row.config,null)
   if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))continue
   const config=parsed as Record<string,unknown>
   if(config.backend==='local'||config.mode==='enforce'){
    legacy.push(row.coordinatorId)
    continue
   }
   if(config.backend==='acp'&&'rules' in config){
    delete config.rules
    stripped.push({id:row.coordinatorId,config:JSON.stringify(config)})
   }
  }
  if(!legacy.length&&!stripped.length)return
  const apply=()=>{
   for(const row of stripped)this.db.query('UPDATE overseer_policies SET config=? WHERE coordinatorId=?').run(row.config,row.id)
   if(!legacy.length)return
   const placeholders=legacy.map(()=>'?').join(',')
   this.db.query(`DELETE FROM overseer_events WHERE coordinatorId IN (${placeholders})`).run(...legacy)
   this.db.query(`DELETE FROM overseer_checkpoints WHERE coordinatorId IN (${placeholders})`).run(...legacy)
   this.db.query(`DELETE FROM overseer_policies WHERE coordinatorId IN (${placeholders})`).run(...legacy)
   this.db.query(`UPDATE overseer_decisions SET archived=1 WHERE coordinatorId IN (${placeholders})`).run(...legacy)
   this.db.query(`UPDATE overseer_decisions SET action='discarded' WHERE coordinatorId IN (${placeholders}) AND action IN ('pending','blocked','review','sending','queued')`).run(...legacy)
  }
  if(this.db.inTransaction)apply()
  else this.db.transaction(apply).immediate()
 }

 get(id:string):Policy|undefined{
  this.init()
  const row=this.db.query<PolicyRow,[string]>('SELECT coordinatorId,config,paused,epoch,usage,revision,error,generation,project FROM overseer_policies WHERE coordinatorId=?').get(id)
  if(!row)return undefined
  const policy:Policy={
   coordinatorId:row.coordinatorId,
   config:parseJson<Config>(row.config,{} as Config),
   paused:!!row.paused,
   epoch:row.epoch,
   usage:normalizeUsage(parseJson<Partial<Usage>|undefined>(row.usage,undefined)),
   revision:row.revision,
   generation:row.generation,
   project:row.project,
  }
  if(row.error!=null)policy.error=row.error
  return policy
 }

 list():Policy[]{
  this.init()
  const rows=this.db.query<PolicyRow,[]>('SELECT coordinatorId,config,paused,epoch,usage,revision,error,generation,project FROM overseer_policies ORDER BY coordinatorId').all()
  return rows.map(row=>{
   const policy:Policy={
    coordinatorId:row.coordinatorId,
    config:parseJson<Config>(row.config,{} as Config),
    paused:!!row.paused,
    epoch:row.epoch,
    usage:normalizeUsage(parseJson<Partial<Usage>|undefined>(row.usage,undefined)),
    revision:row.revision,
    generation:row.generation,
    project:row.project,
   }
   if(row.error!=null)policy.error=row.error
   return policy
  })
 }

 save(p:Policy):void{
  this.init()
  this.db.query('INSERT INTO overseer_policies(coordinatorId,config,paused,epoch,usage,revision,error,generation,project) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(coordinatorId) DO UPDATE SET config=excluded.config,paused=excluded.paused,epoch=excluded.epoch,usage=excluded.usage,revision=excluded.revision,error=excluded.error,generation=excluded.generation,project=excluded.project')
   .run(p.coordinatorId,JSON.stringify(p.config),p.paused?1:0,p.epoch,JSON.stringify(normalizeUsage(p.usage)),p.revision,p.error??null,p.generation,p.project)
 }

 append(id:string,event:Evidence):number{
  this.init()
  if(!event)return 0
  if((event.kind==='assignment'||event.kind==='intent')&&typeof event.text==='string'&&event.text.trimStart().startsWith('[Overseer]'))return 0
  const cleaned=cleanEvidence(event)
  const dedupKey=eventKey(cleaned)
  const at=typeof cleaned.at==='number'&&Number.isFinite(cleaned.at)?cleaned.at:Date.now()
  return this.db.transaction(()=>{
   const next=this.db.query<{revision:number|null},[string]>('SELECT MAX(revision) AS revision FROM overseer_events WHERE coordinatorId=?').get(id)
   const revision=(next?.revision??0)+1
   const existing=this.db.query<EventRow,[string,string]>('SELECT revision,data FROM overseer_events WHERE coordinatorId=? AND dedupKey=?').get(id,dedupKey)
   if(existing){
    const prior=parseJson<Evidence>(existing.data,cleaned)
    const merged=cleaned.key===undefined?prior:mergeEvidence(prior,cleaned)
    if(evidenceContent(merged)===evidenceContent(prior))return 0
    const storedAt=typeof merged.at==='number'?merged.at:at
    this.db.query('UPDATE overseer_events SET revision=?,status=?,data=?,at=? WHERE coordinatorId=? AND dedupKey=?').run(revision,merged.status??null,JSON.stringify(merged),storedAt,id,dedupKey)
    return revision
   }
   this.db.query('INSERT INTO overseer_events(coordinatorId,revision,dedupKey,kind,status,data,at) VALUES(?,?,?,?,?,?,?)').run(id,revision,dedupKey,cleaned.kind,cleaned.status??null,JSON.stringify(cleaned),at)
   return revision
  }).immediate()
 }

 context(id:string,throughRevision?:number):Evidence[]{
  this.init()
  const through=typeof throughRevision==='number'&&Number.isFinite(throughRevision)?Math.floor(throughRevision):undefined
  const cap=through===undefined?'':' AND revision<=?'
  const bounded=(first:(string|number)[],last:number)=>through===undefined?[...first,last]:[...first,through,last]
  const compaction=this.db.query<{revision:number|null},(string|number)[]>(`SELECT MAX(revision) AS revision FROM overseer_events WHERE coordinatorId=? AND kind='compaction'${cap}`).get(...(through===undefined?[id]:[id,through]))
  const recentAfter=compaction?.revision??0
  const retained=new Map<number,Evidence>()
  const addRows=(rows:EventRow[])=>{
   for(const row of rows)retained.set(row.revision,parseJson<Evidence>(row.data,{kind:'tool'}))
  }
  addRows(this.db.query<EventRow,(string|number)[]>(`SELECT revision,data FROM overseer_events WHERE coordinatorId=? AND kind='intent'${cap} ORDER BY revision DESC LIMIT ?`).all(...bounded([id],RETAIN_LIMIT)))
  addRows(this.db.query<EventRow,(string|number)[]>(`SELECT revision,data FROM overseer_events WHERE coordinatorId=? AND kind='assignment'${cap} ORDER BY revision DESC LIMIT ?`).all(...bounded([id],RETAIN_LIMIT)))
  addRows(this.db.query<EventRow,(string|number)[]>(`SELECT revision,data FROM overseer_events WHERE coordinatorId=? AND ${UNRESOLVED_SQL}${cap} ORDER BY revision DESC LIMIT ?`).all(...bounded([id],RETAIN_LIMIT)))
  addRows(this.db.query<EventRow,(string|number)[]>(`SELECT revision,data FROM overseer_events WHERE coordinatorId=? AND kind='compaction'${cap} ORDER BY revision DESC LIMIT 1`).all(...(through===undefined?[id]:[id,through])))
  addRows(this.db.query<EventRow,(string|number)[]>(`SELECT revision,data FROM overseer_events WHERE coordinatorId=? AND revision>?${cap} ORDER BY revision DESC LIMIT ?`).all(...bounded([id,recentAfter],RECENT_LIMIT)))
  return [...retained.entries()].sort(([a],[b])=>a-b).map(([,event])=>event)
 }

 add(d:Decision):void{
  this.init()
  const usage=normalizeUsage(d.usage)
  this.db.query('INSERT OR IGNORE INTO overseer_decisions(id,coordinatorId,workerId,dispatchId,operation,rule,message,evidence,revision,generation,at,model,action,usage) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
   .run(d.id,d.coordinatorId,d.workerId??null,d.dispatchId??null,d.operation??null,d.rule,d.message,d.evidence,d.revision,d.generation,d.at,d.model,d.action,JSON.stringify(usage))
 }

 decision(id:string):Decision|undefined{
  this.init()
  const row=this.db.query<DecisionRow,[string]>('SELECT * FROM overseer_decisions WHERE id=?').get(id)
  return row?rowToDecision(row):undefined
 }

 mark(id:string,from:string,to:string):boolean{
  this.init()
  if(from===to)return false
  return this.db.query('UPDATE overseer_decisions SET action=? WHERE id=? AND action=?').run(to,id,from).changes>0
 }

 historyIds():string[]{
  this.init()
  return this.db.query<{coordinatorId:string},[]>('SELECT coordinatorId FROM overseer_decisions GROUP BY coordinatorId ORDER BY MAX(at) DESC,coordinatorId ASC').all().map(row=>row.coordinatorId)
 }

 history(id:string,offset=0,currentOnly=false):Decision[]{
  this.init()
  const page=Number.isFinite(offset)&&offset>0?Math.floor(offset):0
  const rows=this.db.query<DecisionRow,[string,number,number]>(`SELECT * FROM overseer_decisions WHERE coordinatorId=?${currentOnly?' AND archived=0':''} ORDER BY at DESC,rowid DESC LIMIT ? OFFSET ?`).all(id,HISTORY_PAGE,page)
  return rows.map(rowToDecision)
 }

 eventsAfter(id:string,revision=0):{revision:number;event:Evidence}[]{
  this.init()
  const after=Number.isFinite(revision)&&revision>0?Math.floor(revision):0
  return this.db.query<EventRow,[string,number]>('SELECT revision,data FROM overseer_events WHERE coordinatorId=? AND revision>? ORDER BY revision ASC').all(id,after)
   .map(row=>({revision:row.revision,event:parseJson<Evidence>(row.data,{kind:'tool'})}))
 }

 checkpoint(id:string):number{
  this.init()
  return this.db.query<{cursor:number},[string]>('SELECT cursor FROM overseer_checkpoints WHERE coordinatorId=?').get(id)?.cursor??0
 }

 setCheckpoint(id:string,revision:number):number{
  this.init()
  const cursor=Number.isFinite(revision)&&revision>0?Math.floor(revision):0
  if(cursor===0)this.db.query('DELETE FROM overseer_checkpoints WHERE coordinatorId=?').run(id)
  else this.db.query('INSERT INTO overseer_checkpoints(coordinatorId,cursor) VALUES(?,?) ON CONFLICT(coordinatorId) DO UPDATE SET cursor=excluded.cursor').run(id,cursor)
  return cursor
 }

 advanceCheckpoint(id:string,revision:number):number{
  this.init()
  const cursor=Number.isFinite(revision)&&revision>0?Math.floor(revision):0
  if(cursor===0)return this.checkpoint(id)
  return this.db.transaction(()=>{
   const current=this.checkpoint(id)
   if(cursor<=current)return current
   this.db.query('INSERT INTO overseer_checkpoints(coordinatorId,cursor) VALUES(?,?) ON CONFLICT(coordinatorId) DO UPDATE SET cursor=excluded.cursor').run(id,cursor)
   return cursor
  }).immediate()
 }

 decisionIds(id:string,actions:readonly string[]=['pending']):string[]{
  this.init()
  const list=[...new Set(actions.filter(action=>typeof action==='string'&&action.length>0))]
  if(!list.length)return []
  const placeholders=list.map(()=>'?').join(',')
  return this.db.query<{id:string},[string,...string[]]>(`SELECT id FROM overseer_decisions WHERE coordinatorId=? AND action IN (${placeholders}) ORDER BY at DESC,rowid DESC`).all(id,...list).map(row=>row.id)
 }

 pendingCount(id:string,generation?:number):number{
  this.init()
  if(typeof generation==='number'&&Number.isFinite(generation))return this.db.query<{count:number},[string,number]>("SELECT COUNT(*) AS count FROM overseer_decisions WHERE coordinatorId=? AND generation=? AND action='pending'").get(id,generation)?.count??0
  return this.db.query<{count:number},[string]>("SELECT COUNT(*) AS count FROM overseer_decisions WHERE coordinatorId=? AND action='pending'").get(id)?.count??0
 }

 invalidate(id:string,actions:readonly string[]=['pending','blocked']):Decision[]{
  this.init()
  const froms=[...new Set(actions.filter(action=>typeof action==='string'&&action.length>0&&action!=='discarded'))]
  if(!froms.length)return []
  const placeholders=froms.map(()=>'?').join(',')
  return this.db.transaction(():Decision[]=>{
   const rows=this.db.query<DecisionRow,[string,...string[]]>(`SELECT * FROM overseer_decisions WHERE coordinatorId=? AND action IN (${placeholders}) ORDER BY at DESC,rowid DESC`).all(id,...froms)
   if(!rows.length)return []
   this.db.query(`UPDATE overseer_decisions SET action='discarded' WHERE coordinatorId=? AND action IN (${placeholders})`).run(id,...froms)
   return rows.map(row=>{const decision=rowToDecision(row);decision.action='discarded';return decision})
  }).immediate()
 }

 remove(id:string):void{
  this.init()
  this.db.transaction(()=>{
   this.db.query('UPDATE overseer_decisions SET archived=1 WHERE coordinatorId=? AND archived=0').run(id)
   this.db.query('DELETE FROM overseer_events WHERE coordinatorId=?').run(id)
   this.db.query('DELETE FROM overseer_checkpoints WHERE coordinatorId=?').run(id)
   this.db.query('DELETE FROM overseer_policies WHERE coordinatorId=?').run(id)
  }).immediate()
 }
}
