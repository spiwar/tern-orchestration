import type {Broker} from './broker'
import type {Decision,Evidence} from './overseer-types'
import type {OverseerStore,Policy} from './overseer-store'

export type Target=Pick<Evidence,'workerId'|'dispatchId'>
export type Change={revision:number;event:Evidence}

export function sameTarget(a:Target,b:Target){
 return a.workerId===b.workerId&&a.dispatchId===b.dispatchId
}

const SUCCESS=/^(ok|done|complete|completed|success|succeeded|finished)$/i
const FAILURE=/^(err|error|errored|failed|failure|cancelled|canceled|stopped|interrupted|aborted)$/i

export function preTool(status?:string){
 return !status||!SUCCESS.test(status)&&!FAILURE.test(status)&&!/^(allowed|approved)$/i.test(status)
}

export function corrections(b:Broker,store:OverseerStore,policy:Policy):Decision[]{
 const rows=b.store.db.query<{id:string},[string,number]>(`SELECT id FROM overseer_decisions WHERE rowid IN (
  SELECT MAX(rowid) FROM overseer_decisions WHERE coordinatorId=?1 AND generation=?2 AND archived=0
  GROUP BY workerId,dispatchId,rule
 ) AND action IN ('pending','dismissed','injected')`).all(policy.coordinatorId,policy.generation)
 return rows.map(row=>store.decision(row.id)!)
}
