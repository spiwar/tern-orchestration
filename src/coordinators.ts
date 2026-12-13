import {coordinatorAddressPrefix,type Store} from './db'
import {workspaceDirectory} from './workspace'
import {rid,type CoordinatorBinding,type CoordinatorSummary,type WakeRecord} from './types'

type Attachment={pane:string;windowKey:string;connection:string;provider:string;sessionId?:string;cwd?:string;takeover?:boolean}
type OwnerRequest={pane:string;connection:string;generation?:number}
type BindingRow={id:string;provider:string;sessionId:string|null;cwd:string|null;pane:string|null;windowKey:string|null;connection:string|null;generation:number;readOnly:number}
type SummaryRow=Omit<CoordinatorSummary,'state'|'pane'|'windowKey'|'sessionId'|'cwd'|'viewers'>&{pane:string|null;windowKey:string|null;sessionId:string|null;cwd:string|null;viewers:string}

const bindingFields=`c.id,c.provider,c.sessionId,c.cwd,b.pane,b.windowKey,b.connection,COALESCE(b.generation,c.generation) AS generation,COALESCE(b.readOnly,0) AS readOnly`
const displacedView=2

function binding(row:BindingRow):CoordinatorBinding{
 const address=coordinatorAddressPrefix+row.id
 return {...row,sessionId:row.sessionId??undefined,cwd:row.cwd??undefined,pane:row.pane??address,windowKey:row.windowKey??address,connection:row.connection??'',readOnly:row.readOnly!==0}
}

export class Coordinators{
 constructor(private store:Store){}

 attach(input:Attachment):CoordinatorBinding{
  const {pane,windowKey,connection,takeover}=input
  const cwd=input.cwd?.includes('%')?workspaceDirectory(input.cwd)??input.cwd:input.cwd
  const provider=input.provider.trim().toLowerCase(),sessionId=input.sessionId||undefined
  if(!provider||!pane||!connection||pane.startsWith(coordinatorAddressPrefix)||windowKey.startsWith(coordinatorAddressPrefix))throw new Error('invalid coordinator attachment')
  const db=this.store.db
  return db.transaction(()=>{
   const launch=db.query<{retired:number},[string,string]>('SELECT retired FROM coordinator_connections WHERE pane=? AND connection=?').get(pane,connection)
   if(launch?.retired)throw new Error('stale coordinator connection')
   if(!launch&&db.query('SELECT 1 FROM coordinator_connections WHERE connection=? LIMIT 1').get(connection))throw new Error('coordinator connection belongs to another pane')
   const previous=this.currentRow(pane)
   let id=(sessionId?db.query<{id:string},[string,string]>('SELECT id FROM coordinators WHERE provider=? AND sessionId=?').get(provider,sessionId):
    db.query<{id:string},[string,string]>('SELECT id FROM coordinators WHERE provider=? AND launchConnection=?').get(provider,connection))?.id
   let promoted=false
   if(!id&&sessionId&&previous?.provider===provider&&previous.connection===connection&&previous.sessionId===null&&previous.readOnly===0){
    id=previous.id
    db.run('UPDATE coordinators SET sessionId=?,launchConnection=NULL WHERE id=?',[sessionId,id])
    promoted=true
   }
   if(!id){
    id=rid('coord')
    db.run('INSERT INTO coordinators(id,provider,sessionId,launchConnection,cwd) VALUES (?,?,?,?,?)',[id,provider,sessionId??null,sessionId?null:connection,cwd??null])
   }
   const same=previous?.id===id&&previous.connection===connection?previous:undefined
   if(sessionId&&launch&&(!same||promoted))db.run('UPDATE coordinators SET launchConnection=NULL WHERE launchConnection=?',[connection])
   if(previous&&!same){
    if(previous.connection!==connection&&previous.id===id&&previous.readOnly===0&&!takeover)throw new Error('coordinator pane already attached')
    this.remove(previous)
   }
   if(!launch){
    db.run('DELETE FROM coordinator_displaced WHERE pane=?',[pane])
    db.run('UPDATE coordinator_connections SET retired=1 WHERE pane=? AND retired=0',[pane])
    db.run('INSERT INTO coordinator_connections VALUES (?,?,0)',[pane,connection])
   }
   const incumbent=db.query<BindingRow,[string]>(`SELECT ${bindingFields} FROM coordinator_bindings b JOIN coordinators c ON c.id=b.coordinatorId WHERE c.id=? AND b.readOnly=0`).get(id)
   const other=incumbent&&incumbent.pane!==pane?incumbent:undefined
   if(takeover)db.run('DELETE FROM coordinator_displaced WHERE pane=? AND connection=? AND coordinatorId=?',[pane,connection,id])
   const displaced=launch&&!takeover&&db.query('SELECT 1 FROM coordinator_displaced WHERE pane=? AND connection=? AND coordinatorId=?').get(pane,connection,id)
   const readOnly=takeover?0:displaced?displacedView:other?1:0
   if(other&&!readOnly){
    db.run('INSERT OR IGNORE INTO coordinator_displaced VALUES (?,?,?)',[other.pane,other.connection,id])
    db.run('DELETE FROM coordinator_bindings WHERE generation=?',[other.generation])
    this.insertBinding(id,other.pane!,other.windowKey!,other.connection!,displacedView)
   }
   if(same&&same.readOnly===readOnly&&!promoted){
    if(same.windowKey!==windowKey){
     db.run('UPDATE coordinator_bindings SET windowKey=? WHERE generation=?',[windowKey,same.generation])
     if(!readOnly)this.route(id,pane,windowKey)
    }
   }else{
    if(same)db.run('DELETE FROM coordinator_bindings WHERE generation=?',[same.generation])
    const generation=this.insertBinding(id,pane,windowKey,connection,readOnly)
    if(!readOnly){
     db.run('UPDATE coordinators SET generation=? WHERE id=?',[generation,id])
     this.route(id,pane,windowKey)
    }
   }
   if(!readOnly&&cwd!==undefined)db.run('UPDATE coordinators SET cwd=? WHERE id=? AND cwd IS NOT ?',[cwd,id,cwd])
   return binding(this.currentRow(pane)!)
  }).immediate()
 }

 detach({pane,connection,generation}:Required<OwnerRequest>,retire=false):boolean{
  return this.store.db.transaction(()=>{
   const row=this.currentRow(pane)
   if(!row||row.connection!==connection||row.generation!==generation)return false
   this.remove(row)
   if(retire){
    this.store.db.run('UPDATE coordinator_connections SET retired=1 WHERE pane=? AND connection=?',[pane,connection])
    this.store.db.run('DELETE FROM coordinator_displaced WHERE pane=? AND connection=?',[pane,connection])
   }
   return true
  }).immediate()
 }

 current(pane:string):CoordinatorBinding|undefined{
  const row=this.currentRow(pane)
  return row?binding(row):undefined
 }

 byId(id:string):CoordinatorBinding|undefined{
  const row=this.store.db.query<BindingRow,[string]>(`SELECT ${bindingFields} FROM coordinators c
   LEFT JOIN coordinator_bindings b ON b.coordinatorId=c.id AND b.readOnly=0 WHERE c.id=?`).get(id)
  return row?binding(row):undefined
 }

 assertOwner({pane,connection,generation}:OwnerRequest):CoordinatorBinding{
  const row=this.currentRow(pane)
  if(!row||row.connection!==connection||(generation!==undefined&&row.generation!==generation))throw new Error('stale coordinator attachment')
  if(row.readOnly)throw new Error('coordinator attachment is read-only')
  return binding(row)
 }

 transfer(sourceId:string,targetId:string,selected?:readonly string[]):{workerIds:string[];wakes:WakeRecord[]}{
  const db=this.store.db
  return db.transaction(()=>{
   const source=this.byId(sourceId),target=this.byId(targetId)
   if(!source||!target?.provider)throw new Error('unknown coordinator transfer source or target')
   if(sourceId===targetId&&!selected)return {workerIds:[],wakes:[]}
   const selection=selected?new Set(selected):undefined
   const args:[string,string|null]=[sourceId,selection?JSON.stringify([...selection]):null]
   const filter=(column:'id'|'workerId')=>`coordinatorId=?1 AND (?2 IS NULL OR ${column} IN (SELECT value FROM json_each(?2)))`
   const workerIds=db.query<{id:string},typeof args>(`SELECT id FROM workers WHERE ${filter('id')} ORDER BY rowid`).all(...args).map(r=>r.id)
   if(selection&&workerIds.length!==selection.size)throw new Error('selected worker no longer belongs to the transfer source')
   if(sourceId===targetId)return {workerIds:[],wakes:[]}
   const pending=`${filter('workerId')} AND status='pending'`
   const wakes=db.query<WakeRecord,typeof args>(`SELECT * FROM wakes WHERE ${pending} ORDER BY createdAt,rowid`).all(...args)
   db.run(`UPDATE workers SET coordinatorId=?3,pane=?4,windowKey=?5 WHERE ${filter('id')}`,[...args,targetId,target.pane,target.windowKey])
   db.run(`UPDATE wakes SET coordinatorId=?3,pane=?4,windowKey=?5 WHERE ${pending}`,[...args,targetId,target.pane,target.windowKey])
   return {workerIds,wakes}
  }).immediate()
 }

 summaries():CoordinatorSummary[]{
  return this.store.db.query<SummaryRow,[]>(`WITH worker_counts AS (
   SELECT coordinatorId,
    SUM(status IN ('running','queued')) AS activeCount,
    SUM(EXISTS (SELECT 1 FROM questions q WHERE q.workerId=w.id AND q.status='pending')) AS waitingCount,
    SUM(status='stopped' AND interruptedAt IS NOT NULL) AS interruptedCount
   FROM workers w WHERE coordinatorId IS NOT NULL AND NOT COALESCE(dismissed,0) GROUP BY coordinatorId
  ), mail_counts AS (
   SELECT coordinatorId,COUNT(*) AS unreadCount FROM wakes WHERE status='pending' AND coordinatorId IS NOT NULL GROUP BY coordinatorId
  ) SELECT c.id,c.provider,c.sessionId,c.generation,c.cwd,b.pane,b.windowKey,
   COALESCE(w.activeCount,0) AS activeCount,COALESCE(w.waitingCount,0) AS waitingCount,
   COALESCE(w.interruptedCount,0) AS interruptedCount,COALESCE(m.unreadCount,0) AS unreadCount,
   (SELECT json_group_array(pane) FROM coordinator_bindings WHERE coordinatorId=c.id AND readOnly<>0) AS viewers
  FROM coordinators c LEFT JOIN worker_counts w ON w.coordinatorId=c.id LEFT JOIN mail_counts m ON m.coordinatorId=c.id
  LEFT JOIN coordinator_bindings b ON b.coordinatorId=c.id AND b.readOnly=0
  WHERE w.activeCount>0 OR w.waitingCount>0 OR w.interruptedCount>0 OR (b.pane IS NULL AND m.unreadCount>0
   AND NOT (c.provider='' AND (c.id GLOB 'legacy-worker:*' OR c.id GLOB 'legacy-wake:*')))
  ORDER BY c.generation DESC,c.id`).all().map((row):CoordinatorSummary=>({...row,sessionId:row.sessionId??undefined,cwd:row.cwd??undefined,
   pane:row.pane??undefined,windowKey:row.windowKey??undefined,state:row.pane?'attached':row.sessionId?'detached':'unbound',viewers:JSON.parse(row.viewers)}))
 }

 private currentRow(pane:string){
  return this.store.db.query<BindingRow,[string]>(`SELECT ${bindingFields} FROM coordinator_bindings b JOIN coordinators c ON c.id=b.coordinatorId WHERE b.pane=?`).get(pane)
 }
 private insertBinding(id:string,pane:string,windowKey:string,connection:string,readOnly:number){
  return Number(this.store.db.run('INSERT INTO coordinator_bindings(coordinatorId,pane,windowKey,connection,readOnly) VALUES (?,?,?,?,?)',[id,pane,windowKey,connection,readOnly]).lastInsertRowid)
 }
 private remove(row:BindingRow){
  this.store.db.run('DELETE FROM coordinator_bindings WHERE generation=?',[row.generation])
  if(!row.readOnly){
   const address=coordinatorAddressPrefix+row.id
   this.route(row.id,address,address)
  }
 }
 private route(id:string,pane:string,windowKey:string){
  this.store.db.run('UPDATE workers SET pane=?,windowKey=? WHERE coordinatorId=?',[pane,windowKey,id])
  this.store.db.run("UPDATE wakes SET pane=?,windowKey=? WHERE coordinatorId=? AND status='pending'",[pane,windowKey,id])
 }
}
