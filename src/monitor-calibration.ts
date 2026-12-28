import type {Database} from 'bun:sqlite'
import type {Decision,Evidence,Finding,Mode,Rule,Usage} from './monitor-types'

export const protectedRules:readonly Rule[]=['test-tampering','benchmark-mismatch','premature-completion','conflicting-edits']
export const tunableRules:readonly Rule[]=['retries','drift']

const modes:readonly Mode[]=['observe','advise','steer','enforce']
const rules:readonly Rule[]=['test-tampering','benchmark-mismatch','premature-completion','retries','conflicting-edits','drift']
const kinds:Record<string,true>={intent:true,assignment:true,tool:true,completion:true,interrupted:true,compaction:true,permission:true,override:true}
const protectedSet:Record<string,true>={['test-tampering']:true,['benchmark-mismatch']:true,['premature-completion']:true,['conflicting-edits']:true}
const tunableSet:Record<string,true>={retries:true,drift:true}
const successStatuses:Record<string,true>={completed:true,complete:true,completion:true,success:true,succeeded:true,ok:true,done:true,passed:true,pass:true,finished:true,end_turn:true,endturn:true,stop:true,stop_sequence:true}
const failureStatuses:Record<string,true>={failed:true,fail:true,error:true,errored:true,cancelled:true,canceled:true,aborted:true,timeout:true,timedout:true,timed_out:true,rejected:true,blocked:true,killed:true,stopped:true,interrupted:true,max_tokens:true,maxtokens:true,max_turn_requests:true,refusal:true,refused:true,length:true}
const restartPattern=/restart|reload|shutdown|crash|reboot/i
const minFeedback=3
const maxFalsePositiveRate=0.75

type RuleStats={decisions:number;dismissals:number;overrides:number;falsePositives:number;dismissalRate:number|null;overrideRate:number|null;falsePositiveRate:number|null}
type Outcomes={tasks:number;completed:number;failed:number;unknown:number;interrupted:number;restarts:number;completionRate:number|null}
type FalsePositives={decisions:number;dismissals:number;overrides:number;total:number;rate:number|null}
type ModeStats={events:number;reviews:number;outcomes:Outcomes;falsePositives:FalsePositives;usage:Usage;averageLatencyMs:number|null;rules:Record<Rule,RuleStats>}
type ModeDelta={events:number;completed:number;failed:number;unknown:number;interrupted:number;restarts:number;completionRate:number|null;falsePositives:number;dismissals:number;overrides:number;falsePositiveRate:number|null;calls:number;tokens:number;cost:number|null;costUnknown?:boolean;tokensUnknown?:boolean;latencyMs:number;averageLatencyMs:number|null}
export type CalibrationSummary={
 project:string
 events:number
 reviews:number
 byKind:Record<string,number>
 outcomes:Outcomes
 falsePositives:FalsePositives
 usage:Usage
 averageLatencyMs:number|null
 rules:Record<Rule,RuleStats>
 modes:Record<Mode,ModeStats>
 baseline:ModeStats
 active:{advise:ModeStats;steer:ModeStats;enforce:ModeStats}
 comparison:{baseline:'observe';baselineLabel:string;advise:ModeDelta;steer:ModeDelta;enforce:ModeDelta}
}

type UsageFlags={costUnknown?:boolean;tokensUnknown?:boolean}
type CalUsage=Usage&UsageFlags
const baselineLabel='Observe (monitored, no intervention); Off runs are not collected'

const isMode=(value:unknown):value is Mode=>typeof value==='string'&&(modes as readonly string[]).includes(value)
const isRule=(value:unknown):value is Rule=>typeof value==='string'&&(rules as readonly string[]).includes(value)
const validProject=(value:unknown):value is string=>typeof value==='string'&&value.length>0&&value.length<=1024
const validId=(value:unknown):value is string=>typeof value==='string'&&value.length>0&&value.length<=256
const selectMode=(value:unknown):Mode|null=>value===undefined?'observe':isMode(value)?value:null
const round=(value:number,places:number)=>{const factor=10**places;return Math.round(value*factor)/factor}
const rate=(part:number,total:number)=>total>0?round(part/total,4):null
const diff=(a:number|null,b:number|null)=>a===null||b===null?null:round(a-b,6)

function safeLabel(value:unknown,limit=64){
 if(typeof value!=='string')return null
 const trimmed=value.trim().toLowerCase()
 if(!trimmed)return null
 const cleaned=trimmed.replace(/[^a-z0-9_.:/-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,limit)
 return cleaned||null
}

function normalizeAction(value:unknown){
 if(typeof value!=='string')return undefined
 const action=value.trim().toLowerCase()
 if(!action)return undefined
 if(/^(dismiss|dismissed|dismissal|dismisses)$/.test(action))return 'dismissed'
 if(/^(override|overridden|overrides|overrode)$/.test(action))return 'overridden'
 if(/^(send|sent|deliver|delivered|steer|steered|advise|advised|queue|queued|inject|injected)$/.test(action))return 'sent'
 if(/^(ack|acked|accept|accepted|apply|applied|approve|approved|resume|resumed|confirm|confirmed)$/.test(action))return 'accepted'
 if(/^(interrupt|interrupted|stop|stopped|kill|killed)$/.test(action))return 'interrupted'
 return safeLabel(action,32)??undefined
}

function nonNegative(value:unknown){
 return typeof value==='number'&&Number.isFinite(value)&&value>0?value:0
}

function sanitizeUsage(usage:unknown):CalUsage{
 const source=usage&&typeof usage==='object'?usage as Partial<Usage>&UsageFlags:{}
 const calls=Math.floor(nonNegative(source.calls))
 const rawTokens=source.tokens
 const tokensValid=typeof rawTokens==='number'&&Number.isFinite(rawTokens)&&rawTokens>=0
 const cost=typeof source.cost==='number'&&Number.isFinite(source.cost)&&source.cost>=0?source.cost:null
 const costUnknown=source.costUnknown===true||(source.costUnknown!==false&&cost===null&&calls>0)
 const tokensUnknown=source.tokensUnknown===true||(source.tokensUnknown!==false&&calls>0&&!tokensValid)
 const clean:CalUsage={calls,tokens:Math.floor(nonNegative(rawTokens)),cost,latencyMs:Math.round(nonNegative(source.latencyMs))}
 if(costUnknown)clean.costUnknown=true
 if(tokensUnknown)clean.tokensUnknown=true
 return clean
}

function emptyOutcomes():Outcomes{
 return {tasks:0,completed:0,failed:0,unknown:0,interrupted:0,restarts:0,completionRate:null}
}

function emptyFalsePositives():FalsePositives{
 return {decisions:0,dismissals:0,overrides:0,total:0,rate:null}
}

function emptyRuleStats():RuleStats{
 return {decisions:0,dismissals:0,overrides:0,falsePositives:0,dismissalRate:null,overrideRate:null,falsePositiveRate:null}
}

function emptyRules(){
 const out={} as Record<Rule,RuleStats>
 for(const rule of rules)out[rule]=emptyRuleStats()
 return out
}

function emptyMode():ModeStats{
 return {events:0,reviews:0,outcomes:emptyOutcomes(),falsePositives:emptyFalsePositives(),usage:{calls:0,tokens:0,cost:null,latencyMs:0},averageLatencyMs:null,rules:emptyRules()}
}

function finalizeRules(stats:Record<Rule,RuleStats>){
 for(const rule of rules){
  const s=stats[rule]
  s.dismissalRate=rate(s.dismissals,s.decisions)
  s.overrideRate=rate(s.overrides,s.decisions)
  s.falsePositiveRate=rate(s.falsePositives,s.decisions)
 }
 return stats
}

function finalizeMode(stats:ModeStats){
 const o=stats.outcomes
 o.completionRate=rate(o.completed,o.completed+o.failed)
 const f=stats.falsePositives
 f.rate=rate(f.total,f.decisions)
 const samples=stats.reviews>0?stats.reviews:f.decisions
 stats.averageLatencyMs=samples>0?round(stats.usage.latencyMs/samples,2):null
 finalizeRules(stats.rules)
 return stats
}

function delta(active:ModeStats,baseline:ModeStats):ModeDelta{
 const activeCost=active.usage.cost??(active.usage.calls===0?0:null)
 const baselineCost=baseline.usage.cost??(baseline.usage.calls===0?0:null)
 const activeUsage=active.usage as CalUsage
 const baselineUsage=baseline.usage as CalUsage
 const out:ModeDelta={
  events:active.events-baseline.events,
  completed:active.outcomes.completed-baseline.outcomes.completed,
  failed:active.outcomes.failed-baseline.outcomes.failed,
  unknown:active.outcomes.unknown-baseline.outcomes.unknown,
  interrupted:active.outcomes.interrupted-baseline.outcomes.interrupted,
  restarts:active.outcomes.restarts-baseline.outcomes.restarts,
  completionRate:diff(active.outcomes.completionRate,baseline.outcomes.completionRate),
  falsePositives:active.falsePositives.total-baseline.falsePositives.total,
  dismissals:active.falsePositives.dismissals-baseline.falsePositives.dismissals,
  overrides:active.falsePositives.overrides-baseline.falsePositives.overrides,
  falsePositiveRate:diff(active.falsePositives.rate,baseline.falsePositives.rate),
  calls:active.usage.calls-baseline.usage.calls,
  tokens:active.usage.tokens-baseline.usage.tokens,
  cost:diff(activeCost,baselineCost),
  latencyMs:active.usage.latencyMs-baseline.usage.latencyMs,
  averageLatencyMs:diff(active.averageLatencyMs,baseline.averageLatencyMs),
 }
 if(activeUsage.costUnknown===true||baselineUsage.costUnknown===true)out.costUnknown=true
 if(activeUsage.tokensUnknown===true||baselineUsage.tokensUnknown===true)out.tokensUnknown=true
 return out
}

export class Calibration{
 private ready=false
 constructor(private db:Database){}

 private ensure(){
  if(this.ready)return
  this.db.exec(`CREATE TABLE IF NOT EXISTS monitor_cal_events(
   project TEXT NOT NULL,
   id TEXT NOT NULL,
   kind TEXT NOT NULL,
   tool TEXT,
   status TEXT,
   at INTEGER NOT NULL,
   mode TEXT NOT NULL,
   restart INTEGER NOT NULL DEFAULT 0,
   PRIMARY KEY(project,id)
  );
  CREATE INDEX IF NOT EXISTS monitor_cal_events_project ON monitor_cal_events(project,mode,kind);
  CREATE TABLE IF NOT EXISTS monitor_cal_feedback(
   project TEXT NOT NULL,
   decisionId TEXT NOT NULL,
   rule TEXT NOT NULL,
   action TEXT NOT NULL,
   mode TEXT NOT NULL,
   at INTEGER NOT NULL,
   calls INTEGER NOT NULL DEFAULT 0,
   tokens INTEGER NOT NULL DEFAULT 0,
   cost REAL,
   latencyMs INTEGER NOT NULL DEFAULT 0,
   costUnknown INTEGER NOT NULL DEFAULT 0,
   tokensUnknown INTEGER NOT NULL DEFAULT 0,
   PRIMARY KEY(project,decisionId,action)
  );
  CREATE INDEX IF NOT EXISTS monitor_cal_feedback_project ON monitor_cal_feedback(project,mode,rule,action);
  CREATE TABLE IF NOT EXISTS monitor_cal_reviews(
   project TEXT NOT NULL,
   id TEXT,
   mode TEXT NOT NULL,
   at INTEGER NOT NULL,
   calls INTEGER NOT NULL DEFAULT 0,
   tokens INTEGER NOT NULL DEFAULT 0,
   cost REAL,
   latencyMs INTEGER NOT NULL DEFAULT 0,
   costUnknown INTEGER NOT NULL DEFAULT 0,
   tokensUnknown INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX IF NOT EXISTS monitor_cal_reviews_id ON monitor_cal_reviews(project,id) WHERE id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS monitor_cal_reviews_project ON monitor_cal_reviews(project,mode);`)
  this.ensureColumn('monitor_cal_feedback','costUnknown','INTEGER NOT NULL DEFAULT 0')
  this.ensureColumn('monitor_cal_feedback','tokensUnknown','INTEGER NOT NULL DEFAULT 0')
  this.ensureColumn('monitor_cal_reviews','costUnknown','INTEGER NOT NULL DEFAULT 0')
  this.ensureColumn('monitor_cal_reviews','tokensUnknown','INTEGER NOT NULL DEFAULT 0')
  this.ready=true
 }

 private ensureColumn(table:string,column:string,definition:string){
  const columns=this.db.query<{name:string},[]>(`PRAGMA table_info(${table})`).all()
  if(!columns.some(row=>row.name===column))this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
 }

 record(project:string,id:string,event:Evidence,mode:Mode='observe'){
  if(!validProject(project)||!validId(id)||!event||typeof event!=='object')return
  if(typeof event.kind!=='string'||!kinds[event.kind])return
  this.ensure()
  const tool=safeLabel(event.tool)
  const status=safeLabel(event.status)
  const restart=event.kind==='interrupted'&&restartPattern.test(`${typeof event.status==='string'?event.status:''} ${typeof event.key==='string'?event.key:''}`)?1:0
  const at=typeof event.at==='number'&&Number.isFinite(event.at)&&event.at>0?Math.floor(event.at):Date.now()
  const selected=selectMode(mode)
  if(!selected)return
  this.db.query(`INSERT INTO monitor_cal_events(project,id,kind,tool,status,at,mode,restart) VALUES (?,?,?,?,?,?,?,?)
   ON CONFLICT(project,id) DO UPDATE SET kind=excluded.kind,tool=excluded.tool,status=excluded.status,at=excluded.at,mode=excluded.mode,restart=excluded.restart`)
   .run(project,id,event.kind,tool,status,at,selected,restart)
 }

 feedback(project:string,d:Decision,action:string,mode:Mode='observe'){
  if(!validProject(project)||!d||typeof d!=='object')return
  if(!validId(d.id)||!isRule(d.rule))return
  const normalized=normalizeAction(action)
  if(!normalized)return
  this.ensure()
  const usage=sanitizeUsage(d.usage)
  const at=typeof d.at==='number'&&Number.isFinite(d.at)&&d.at>0?Math.floor(d.at):Date.now()
  const selected=selectMode(mode)
  if(!selected)return
  const existing=this.db.query<{mode:string;rule:string},[string,string]>('SELECT mode,rule FROM monitor_cal_feedback WHERE project=? AND decisionId=? LIMIT 1').get(project,d.id)
  const canonicalMode=existing&&isMode(existing.mode)?existing.mode:selected
  const canonicalRule=existing&&isRule(existing.rule)?existing.rule:d.rule
  this.db.query(`INSERT INTO monitor_cal_feedback(project,decisionId,rule,action,mode,at,calls,tokens,cost,latencyMs,costUnknown,tokensUnknown) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
   ON CONFLICT(project,decisionId,action) DO NOTHING`)
   .run(project,d.id,canonicalRule,normalized,canonicalMode,at,usage.calls,usage.tokens,usage.cost,usage.latencyMs,usage.costUnknown?1:0,usage.tokensUnknown?1:0)
 }

 recordReview(project:string,usage:Usage,mode:Mode='observe',id?:string){
  if(!validProject(project)||!usage||typeof usage!=='object')return
  this.ensure()
  const clean=sanitizeUsage(usage)
  const selected=selectMode(mode)
  if(!selected)return
  const at=Date.now()
  if(typeof id==='string'&&validId(id)){
   this.db.query(`INSERT OR IGNORE INTO monitor_cal_reviews(project,id,mode,at,calls,tokens,cost,latencyMs,costUnknown,tokensUnknown) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(project,id,selected,at,clean.calls,clean.tokens,clean.cost,clean.latencyMs,clean.costUnknown?1:0,clean.tokensUnknown?1:0)
  }else{
   this.db.query(`INSERT INTO monitor_cal_reviews(project,id,mode,at,calls,tokens,cost,latencyMs,costUnknown,tokensUnknown) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(project,null,selected,at,clean.calls,clean.tokens,clean.cost,clean.latencyMs,clean.costUnknown?1:0,clean.tokensUnknown?1:0)
  }
 }

 summary(project:string):CalibrationSummary{
  const safeProject=validProject(project)?project:''
  const modeStats={} as Record<Mode,ModeStats>
  for(const mode of modes)modeStats[mode]=emptyMode()
  const overall=emptyMode()
  const byKind:Record<string,number>={}
  if(!safeProject)return this.result(safeProject,overall,byKind,modeStats)
  this.ensure()
  const eventRows=this.db.query<{mode:Mode;kind:string;status:string|null;restart:number;n:number},[string]>(
   'SELECT mode,kind,status,restart,COUNT(*) AS n FROM monitor_cal_events WHERE project=? GROUP BY mode,kind,status,restart',
  ).all(safeProject)
  for(const row of eventRows){
   const target=isMode(row.mode)?modeStats[row.mode]:undefined
   if(!target)continue
   const n=Number(row.n)||0
   target.events+=n
   overall.events+=n
   byKind[row.kind]=(byKind[row.kind]??0)+n
   if(row.kind==='completion'){
    const status=row.status?row.status.trim().toLowerCase().replace(/[\s-]+/g,'_'):''
    for(const stats of [target,overall]){
     stats.outcomes.tasks+=n
     if(status&&successStatuses[status])stats.outcomes.completed+=n
     else if(status&&failureStatuses[status])stats.outcomes.failed+=n
     else stats.outcomes.unknown+=n
    }
   }else if(row.kind==='interrupted'){
    for(const stats of [target,overall]){
     stats.outcomes.interrupted+=n
     if(row.restart===1)stats.outcomes.restarts+=n
    }
   }
  }
  const ruleRows=this.db.query<{mode:Mode;rule:Rule;decisions:number;dismissals:number;overrides:number;falsePositives:number},[string]>(
   `SELECT mode,rule,
    COUNT(DISTINCT decisionId) AS decisions,
    COUNT(DISTINCT CASE WHEN action='dismissed' THEN decisionId END) AS dismissals,
    COUNT(DISTINCT CASE WHEN action='overridden' THEN decisionId END) AS overrides,
    COUNT(DISTINCT CASE WHEN action IN ('dismissed','overridden') THEN decisionId END) AS falsePositives
    FROM monitor_cal_feedback WHERE project=? GROUP BY mode,rule`,
  ).all(safeProject)
  for(const row of ruleRows){
   const target=isMode(row.mode)?modeStats[row.mode]:undefined
   if(!target||!isRule(row.rule))continue
   for(const stats of [target.rules[row.rule],overall.rules[row.rule]]){
    stats.decisions+=Number(row.decisions)||0
    stats.dismissals+=Number(row.dismissals)||0
    stats.overrides+=Number(row.overrides)||0
    stats.falsePositives+=Number(row.falsePositives)||0
   }
  }
  const usageRows=this.db.query<{mode:Mode;decisions:number;calls:number|null;tokens:number|null;cost:number|null;costRows:number;costUnknownRows:number;tokensUnknownRows:number;latencyMs:number|null},[string]>(
   `SELECT mode,COUNT(*) AS decisions,SUM(calls) AS calls,SUM(tokens) AS tokens,SUM(cost) AS cost,
    SUM(CASE WHEN cost IS NOT NULL THEN 1 ELSE 0 END) AS costRows,
    SUM(CASE WHEN costUnknown=1 THEN 1 ELSE 0 END) AS costUnknownRows,
    SUM(CASE WHEN tokensUnknown=1 THEN 1 ELSE 0 END) AS tokensUnknownRows,
    SUM(latencyMs) AS latencyMs
    FROM (SELECT mode,decisionId,MAX(calls) AS calls,MAX(tokens) AS tokens,MAX(cost) AS cost,MAX(costUnknown) AS costUnknown,MAX(tokensUnknown) AS tokensUnknown,MAX(latencyMs) AS latencyMs
     FROM monitor_cal_feedback WHERE project=? GROUP BY mode,decisionId) GROUP BY mode`,
  ).all(safeProject)
  for(const row of usageRows){
   const target=isMode(row.mode)?modeStats[row.mode]:undefined
   if(!target)continue
   const decisions=Number(row.decisions)||0
   const calls=Number(row.calls)||0
   const tokens=Number(row.tokens)||0
   const latencyMs=Number(row.latencyMs)||0
   const costRows=Number(row.costRows)||0
   const cost=costRows>0?round(Number(row.cost)||0,6):null
   const usage=target.usage as CalUsage
   target.falsePositives.decisions+=decisions
   usage.calls+=calls
   usage.tokens+=tokens
   usage.latencyMs+=latencyMs
   if(cost!==null)usage.cost=cost
   if((Number(row.costUnknownRows)||0)>0||(cost===null&&calls>0))usage.costUnknown=true
   if((Number(row.tokensUnknownRows)||0)>0)usage.tokensUnknown=true
  }
  const reviewRows=this.db.query<{mode:Mode;reviews:number;calls:number|null;tokens:number|null;cost:number|null;costRows:number;costUnknownRows:number;tokensUnknownRows:number;latencyMs:number|null},[string]>(
   `SELECT mode,COUNT(*) AS reviews,SUM(calls) AS calls,SUM(tokens) AS tokens,SUM(cost) AS cost,
    SUM(CASE WHEN cost IS NOT NULL THEN 1 ELSE 0 END) AS costRows,
    SUM(CASE WHEN costUnknown=1 THEN 1 ELSE 0 END) AS costUnknownRows,
    SUM(CASE WHEN tokensUnknown=1 THEN 1 ELSE 0 END) AS tokensUnknownRows,
    SUM(latencyMs) AS latencyMs
    FROM monitor_cal_reviews WHERE project=? GROUP BY mode`,
  ).all(safeProject)
  for(const row of reviewRows){
   const target=isMode(row.mode)?modeStats[row.mode]:undefined
   if(!target)continue
   const reviews=Number(row.reviews)||0
   if(reviews<=0)continue
   const costRows=Number(row.costRows)||0
   const calls=Number(row.calls)||0
   const cost=costRows>0?round(Number(row.cost)||0,6):null
   const usage:CalUsage={calls,tokens:Number(row.tokens)||0,cost,latencyMs:Number(row.latencyMs)||0}
   if((Number(row.costUnknownRows)||0)>0||(cost===null&&calls>0))usage.costUnknown=true
   if((Number(row.tokensUnknownRows)||0)>0)usage.tokensUnknown=true
   target.reviews+=reviews
   target.usage=usage
  }
  let overallCostRows=0
  let overallCost=0
  let overallSamples=0
  for(const mode of modes){
   const stats=modeStats[mode]
   const usage=stats.usage as CalUsage
   const f=stats.falsePositives
   f.dismissals=Object.values(stats.rules).reduce((sum,s)=>sum+s.dismissals,0)
   f.overrides=Object.values(stats.rules).reduce((sum,s)=>sum+s.overrides,0)
   f.total=Object.values(stats.rules).reduce((sum,s)=>sum+s.falsePositives,0)
   finalizeMode(stats)
   overall.falsePositives.decisions+=f.decisions
   overall.reviews+=stats.reviews
   overall.usage.calls+=stats.usage.calls
   overall.usage.tokens+=stats.usage.tokens
   overall.usage.latencyMs+=stats.usage.latencyMs
   if(stats.usage.cost!==null){overallCostRows++;overallCost+=stats.usage.cost}
   if(usage.costUnknown===true)(overall.usage as CalUsage).costUnknown=true
   if(usage.tokensUnknown===true)(overall.usage as CalUsage).tokensUnknown=true
   overallSamples+=stats.reviews>0?stats.reviews:f.decisions
  }
  if(overallCostRows>0)overall.usage.cost=round(overallCost,6)
  const f=overall.falsePositives
  f.dismissals=Object.values(overall.rules).reduce((sum,s)=>sum+s.dismissals,0)
  f.overrides=Object.values(overall.rules).reduce((sum,s)=>sum+s.overrides,0)
  f.total=Object.values(overall.rules).reduce((sum,s)=>sum+s.falsePositives,0)
  finalizeMode(overall)
  overall.averageLatencyMs=overallSamples>0?round(overall.usage.latencyMs/overallSamples,2):null
  return this.result(safeProject,overall,byKind,modeStats)
 }

 private result(project:string,overall:ModeStats,byKind:Record<string,number>,modeStats:Record<Mode,ModeStats>):CalibrationSummary{
  return {
   project,
   events:overall.events,
   reviews:overall.reviews,
   byKind,
   outcomes:overall.outcomes,
   falsePositives:overall.falsePositives,
   usage:overall.usage,
   averageLatencyMs:overall.averageLatencyMs,
   rules:overall.rules,
   modes:modeStats,
   baseline:modeStats.observe,
   active:{advise:modeStats.advise,steer:modeStats.steer,enforce:modeStats.enforce},
   comparison:{baseline:'observe',baselineLabel,advise:delta(modeStats.advise,modeStats.observe),steer:delta(modeStats.steer,modeStats.observe),enforce:delta(modeStats.enforce,modeStats.observe)},
  }
 }

 tune(project:string,findings:Finding[]){
  if(!Array.isArray(findings)||!findings.length)return []
  const safeProject=validProject(project)?project:''
  if(!safeProject)return findings.slice()
  const stats=this.summary(safeProject).rules
  return findings.filter(finding=>{
   if(!finding||typeof finding!=='object')return true
   if(protectedSet[finding.rule]||!tunableSet[finding.rule])return true
   const s=stats[finding.rule]
   if(!s||s.decisions<minFeedback||s.falsePositives<minFeedback)return true
   if(s.falsePositiveRate===null||s.falsePositiveRate<maxFalsePositiveRate)return true
   return false
  })
 }
}
