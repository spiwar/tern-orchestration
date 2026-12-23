import {coordinatorAddressPrefix,type LiveBinding,type Store,type WakeRow} from './db'
import {workspaceDirectory} from './workspace'
import {normalizePermissionMode,rid,type CoordinatorBinding,type CoordinatorSummary,type NormalizedPermissionMode} from './types'

type Attachment={pane:string;windowKey:string;connection:string;provider:string;sessionId?:string;cwd?:string;model?:string;takeover?:boolean}
type OwnerRequest={pane:string;connection:string;generation?:number}
type CoordinatorRow={id:string;provider:string;sessionId:string|null;cwd:string|null;generation:number;mode:string|null;model:string|null}
type SummaryRow={id:string;provider:string;sessionId:string|null;generation:number;cwd:string|null;model:string|null;activeCount:number;waitingCount:number;interruptedCount:number;unreadCount:number}

const displacedView=2 as const

function validWindowKey(key:string){
 return key===''||(!key.startsWith(coordinatorAddressPrefix)&&key.trim()!=='')
}

function toBinding(coord:CoordinatorRow,lease?:LiveBinding):CoordinatorBinding{
 const address=coordinatorAddressPrefix+coord.id
 return {
  id:coord.id,
  provider:coord.provider,
  sessionId:coord.sessionId??undefined,
  cwd:coord.cwd??undefined,
  ...(coord.model?{model:coord.model}:{}),
  pane:lease?.pane??address,
  windowKey:lease?.windowKey??address,
  connection:lease?.connection??'',
  generation:lease?.generation??coord.generation,
  readOnly:lease?lease.readOnly!==0:false,
 }
}

export class Coordinators{
 constructor(private store:Store){}

 attach(input:Attachment):CoordinatorBinding{
  const {pane,windowKey,connection,takeover}=input
  const cwd=input.cwd?.includes('%')?workspaceDirectory(input.cwd)??input.cwd:input.cwd
  const model=input.model?.trim()||undefined
  const provider=input.provider.trim().toLowerCase(),sessionId=input.sessionId||undefined
  if(!provider||!pane||!connection||pane.startsWith(coordinatorAddressPrefix)||!validWindowKey(windowKey))throw new Error('invalid coordinator attachment')
  const db=this.store.db,leases=this.store.leases
  const existingConn=leases.connection(connection)
  if(existingConn){
   if(existingConn.pane!==pane)throw new Error('coordinator connection belongs to another pane')
   if(existingConn.retired)throw new Error('stale coordinator connection')
  }
  const launch=existingConn
  const previous=leases.bindingForPane(pane)
  const plan=db.transaction(()=>{
   const prevCoord=previous?this.coordRow(previous.coordinatorId):undefined
   let id=(sessionId?db.query<{id:string},[string,string]>('SELECT id FROM coordinators WHERE provider=? AND sessionId=?').get(provider,sessionId):
    db.query<{id:string},[string,string]>('SELECT id FROM coordinators WHERE provider=? AND launchConnection=?').get(provider,connection))?.id
   let promoted=false
   if(!id&&sessionId&&previous&&prevCoord?.provider===provider&&previous.connection===connection&&prevCoord.sessionId===null&&previous.readOnly===0){
    id=previous.coordinatorId
    db.run('UPDATE coordinators SET sessionId=?,launchConnection=NULL WHERE id=?',[sessionId,id])
    promoted=true
   }
   if(!id){
    id=rid('coord')
    db.run('INSERT INTO coordinators(id,provider,sessionId,launchConnection,cwd,model) VALUES (?,?,?,?,?,?)',[id,provider,sessionId??null,sessionId?null:connection,cwd??null,model??null])
   }
   const same=previous?.coordinatorId===id&&previous.connection===connection?previous:undefined
   if(sessionId&&launch&&(!same||promoted))db.run('UPDATE coordinators SET launchConnection=NULL WHERE launchConnection=?',[connection])
   if(previous&&!same&&previous.connection!==connection&&previous.coordinatorId===id&&previous.readOnly===0&&!takeover){
    throw new Error('coordinator pane already attached')
   }
   const incumbent=leases.controllerFor(id)
   const other=incumbent&&incumbent.pane!==pane?incumbent:undefined
   const displaced=!!(launch&&!takeover&&leases.isDisplaced(pane,connection,id))
   const readOnly:0|1|2=takeover?0:displaced?displacedView:other?1:0
   let nextGen=leases.nextGeneration
   let otherDemotedGen:number|undefined
   if(other&&!readOnly)otherDemotedGen=++nextGen
   const replaceBinding=!(same&&same.readOnly===readOnly&&!promoted)
   const newGen=replaceBinding?++nextGen:same!.generation
   if(replaceBinding&&!readOnly)db.run('UPDATE coordinators SET generation=? WHERE id=?',[newGen,id])
   if(!readOnly&&cwd!==undefined)db.run('UPDATE coordinators SET cwd=? WHERE id=? AND cwd IS NOT ?',[cwd,id,cwd])
   if(!readOnly&&model!==undefined)db.run('UPDATE coordinators SET model=? WHERE id=? AND model IS NOT ?',[model,id,model])
   if(nextGen>leases.nextGeneration)db.exec(`PRAGMA user_version=${nextGen}`)
   return {id,same,other,readOnly,otherDemotedGen,replaceBinding,newGen,nextGen}
  }).immediate()

  if(previous&&!plan.same)leases.removeBinding(previous.pane)
  if(!launch)leases.registerConnection(pane,connection)
  if(takeover)leases.clearDisplaced(pane,connection,plan.id)
  if(plan.other&&!plan.readOnly){
   leases.markDisplaced(plan.other.pane,plan.other.connection,plan.id)
   leases.setBinding({...plan.other,generation:plan.otherDemotedGen!,readOnly:displacedView})
  }
  if(plan.replaceBinding){
   const ownerWindow=previous?.connection===connection?previous.windowKey:windowKey
   leases.setBinding({coordinatorId:plan.id,pane,windowKey:ownerWindow,connection,generation:plan.newGen,readOnly:plan.readOnly})
  }
  leases.nextGeneration=plan.nextGen
  return this.current(pane)!
 }

 adopt({pane,coordinatorId,generation,previousWindowKey}:{pane:string;coordinatorId:string;generation:number;previousWindowKey:string},windowKey:string){
  if(!validWindowKey(previousWindowKey)||!validWindowKey(windowKey))throw new Error('invalid adoption window')
  const leases=this.store.leases,lease=leases.bindingForPane(pane)
  if(!lease||lease.coordinatorId!==coordinatorId||lease.generation!==generation||lease.windowKey!==previousWindowKey)return
  const previous=this.current(pane)!
  if(previousWindowKey!==windowKey)leases.setBinding({...lease,windowKey})
  return previous
 }

 detach({pane,connection,generation}:Required<OwnerRequest>,retire=false):boolean{
  const leases=this.store.leases
  const row=leases.bindingForPane(pane)
  if(!row||row.connection!==connection||row.generation!==generation)return false
  leases.removeBinding(pane)
  if(retire)leases.retireConnection(pane,connection)
  return true
 }

 current(pane:string):CoordinatorBinding|undefined{
  const lease=this.store.leases.bindingForPane(pane)
  if(!lease)return
  const coord=this.coordRow(lease.coordinatorId)
  return coord?toBinding(coord,lease):undefined
 }

 byId(id:string):CoordinatorBinding|undefined{
  const coord=this.coordRow(id)
  if(!coord)return
  return toBinding(coord,this.store.leases.controllerFor(id))
 }

 bindings():Array<Pick<CoordinatorBinding,'pane'|'windowKey'|'id'|'generation'|'readOnly'|'provider'|'cwd'|'model'>>{
  return this.store.leases.allBindings().map(b=>{
   const coord=this.coordRow(b.coordinatorId)
   return{
    pane:b.pane,windowKey:b.windowKey,id:b.coordinatorId,generation:b.generation,readOnly:b.readOnly!==0,
    provider:coord?.provider??'',
    ...(coord?.cwd?{cwd:coord.cwd}:{}),
    ...(coord?.model?{model:coord.model}:{}),
   }
  })
 }

 bindingsFor(coordinatorId:string):CoordinatorBinding[]{
  const coord=this.coordRow(coordinatorId)
  if(!coord)return []
  return this.store.leases.bindingsFor(coordinatorId).map(lease=>toBinding(coord,lease))
 }

 connectionSeq(){return this.store.leases.connectionSeq}

 connectionsSince(pane:string,seq:number){return this.store.leases.connectionsSince(pane,seq)}

 assertOwner({pane,connection,generation}:OwnerRequest):CoordinatorBinding{
  const lease=this.store.leases.bindingForPane(pane)
  if(!lease||lease.connection!==connection||(generation!==undefined&&lease.generation!==generation))throw new Error('stale coordinator attachment')
  if(lease.readOnly)throw new Error('coordinator attachment is read-only')
  const coord=this.coordRow(lease.coordinatorId)
  if(!coord)throw new Error('stale coordinator attachment')
  return toBinding(coord,lease)
 }

 transferInTx(sourceId:string,targetId:string,selected?:readonly string[]):{workerIds:string[];wakes:WakeRow[]}{
  const db=this.store.db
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
  const wakes=db.query<WakeRow,typeof args>(`SELECT * FROM wakes WHERE ${pending} ORDER BY createdAt,rowid`).all(...args)
   .map(wake=>({...wake,...this.store.resolveRoute(wake.coordinatorId,wake.pane,wake.windowKey)}))
  const targetAddress=coordinatorAddressPrefix+targetId
  db.run(`UPDATE workers SET coordinatorId=?3,pane=?4,windowKey=?4 WHERE ${filter('id')}`,[...args,targetId,targetAddress])
  db.run(`UPDATE wakes SET coordinatorId=?3,pane=?4,windowKey=?4 WHERE ${pending}`,[...args,targetId,targetAddress])
  return {workerIds,wakes}
 }

 transfer(sourceId:string,targetId:string,selected?:readonly string[]):{workerIds:string[];wakes:WakeRow[]}{
  return this.store.db.transaction(()=>this.transferInTx(sourceId,targetId,selected)).immediate()
 }

 summaries():CoordinatorSummary[]{
  const leases=this.store.leases
  const rows=this.store.db.query<SummaryRow,[]>(`WITH worker_counts AS (
   SELECT coordinatorId,
    SUM(status IN ('running','queued')) AS activeCount,
    SUM(EXISTS (SELECT 1 FROM questions q WHERE q.workerId=w.id AND q.status='pending')) AS waitingCount,
    SUM(status='stopped' AND interruptedAt IS NOT NULL) AS interruptedCount
   FROM workers w WHERE coordinatorId IS NOT NULL AND NOT COALESCE(dismissed,0) GROUP BY coordinatorId
  ), mail_counts AS (
   SELECT coordinatorId,COUNT(*) AS unreadCount FROM wakes WHERE status='pending' AND coordinatorId IS NOT NULL GROUP BY coordinatorId
  ) SELECT c.id,c.provider,c.sessionId,c.generation,c.cwd,c.model,
   COALESCE(w.activeCount,0) AS activeCount,COALESCE(w.waitingCount,0) AS waitingCount,
   COALESCE(w.interruptedCount,0) AS interruptedCount,COALESCE(m.unreadCount,0) AS unreadCount
  FROM coordinators c LEFT JOIN worker_counts w ON w.coordinatorId=c.id LEFT JOIN mail_counts m ON m.coordinatorId=c.id
  WHERE w.activeCount>0 OR w.waitingCount>0 OR w.interruptedCount>0 OR m.unreadCount>0
  ORDER BY c.generation DESC,c.id`).all()
  const out:CoordinatorSummary[]=[]
  for(const row of rows){
   const controller=leases.controllerFor(row.id)
   const legacy=row.provider===''&&(row.id.startsWith('legacy-worker:')||row.id.startsWith('legacy-wake:'))
   if(!(row.activeCount>0||row.waitingCount>0||row.interruptedCount>0||(!controller&&row.unreadCount>0&&!legacy)))continue
   out.push({
    id:row.id,
    provider:row.provider,
    sessionId:row.sessionId??undefined,
    generation:controller?.generation??row.generation,
    cwd:row.cwd??undefined,
    ...(row.model?{model:row.model}:{}),
    pane:controller?.pane,
    windowKey:controller?.windowKey,
    state:controller?'attached':row.sessionId?'detached':'unbound',
    activeCount:row.activeCount,
    waitingCount:row.waitingCount,
    interruptedCount:row.interruptedCount,
    unreadCount:row.unreadCount,
    viewers:leases.viewersFor(row.id),
   })
  }
  return out.sort((a,b)=>b.generation-a.generation||(a.id<b.id?-1:a.id>b.id?1:0))
 }

 modeOf(id:string):NormalizedPermissionMode|undefined{
  return normalizePermissionMode(this.coordRow(id)?.mode??undefined)
 }

 setMode(id:string,mode:NormalizedPermissionMode){
  this.store.db.run('UPDATE coordinators SET mode=? WHERE id=? AND mode IS NOT ?',[mode,id,mode])
 }

 setModel(id:string,model:string|undefined):boolean{
  const next=model?.trim()||null
  return this.store.db.run('UPDATE coordinators SET model=? WHERE id=? AND model IS NOT ?',[next,id,next]).changes>0
 }

 private coordRow(id:string){
  return this.store.db.query<CoordinatorRow,[string]>('SELECT id,provider,sessionId,cwd,generation,mode,model FROM coordinators WHERE id=?').get(id)??undefined
 }
}
