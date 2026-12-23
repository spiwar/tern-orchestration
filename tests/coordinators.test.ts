import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Coordinators} from '../src/coordinators'
import {Store} from '../src/db'

const first={pane:'pane-a',windowKey:'window-a',connection:'launch-a',provider:'codex',sessionId:'Session-A',cwd:'same directory'}
const second={...first,pane:'pane-b',windowKey:'window-b',connection:'launch-b'}
let store:Store|undefined,dir:string|undefined

afterEach(()=>{
 store?.close();store=undefined
 if(dir){rmSync(dir,{recursive:true,force:true});dir=undefined}
})

function setup(path?:string){
 const s=store=new Store(path)
 return {s,coordinators:new Coordinators(s)}
}

test('only the verified provider and exact opaque session id reconnect work',()=>{
 const {s,coordinators}=setup()
 const original=coordinators.attach(first)
 const worker=s.createWorker({...first,coordinatorId:original.id,task:'first session'})
 const pending=s.wake({...first,workerId:worker.id,kind:'wake_coordinator',text:'first completion'})
 const fork=coordinators.attach({...first,sessionId:'FORK'})
 expect(fork.id).not.toBe(original.id)
 expect(coordinators.detach(original)).toBe(false)
 expect(s.workers(first.pane)).toEqual([])
 expect(s.pendingWakes(first.windowKey)).toEqual([])
 const caseMismatch=coordinators.attach({...second,sessionId:first.sessionId.toLowerCase()})
 const otherProvider=coordinators.attach({...second,provider:'claude'})
 expect(s.workersForCoordinator(caseMismatch.id)).toEqual([])
 expect(s.pendingWakesForCoordinator(otherProvider.id)).toEqual([])
 const resumed=coordinators.attach({...second,provider:' CODEX '})
 expect(resumed).toMatchObject({id:original.id,sessionId:first.sessionId,readOnly:false})
 expect(s.workers(second.pane)).toMatchObject([{id:worker.id,windowKey:second.windowKey}])
 expect(s.pendingWakes(second.windowKey)).toMatchObject([{id:pending.id,pane:second.pane}])
 expect(s.workerForCoordinator(fork.id,worker.id)).toBeUndefined()
})

test('late attachment from a replaced launch cannot take back a reused pane',()=>{
 const {coordinators}=setup()
 const old=coordinators.attach(first)
 expect(coordinators.detach(old)).toBe(true)
 const replacement=coordinators.attach({...first,connection:'replacement',sessionId:'Different'})
 expect(()=>coordinators.attach(first)).toThrow('stale coordinator connection')
 expect(coordinators.detach(old)).toBe(false)
 expect(coordinators.current(first.pane)).toEqual(replacement)
})

test('temporary work is launch-scoped and only promotes into an unclaimed first verified identity',()=>{
 const {s,coordinators}=setup()
 const provisional=coordinators.attach({...first,sessionId:''})
 const worker=s.createWorker({...first,coordinatorId:provisional.id,task:'provisional work'})
 const unrelated=coordinators.attach({...second,sessionId:''})
 expect(unrelated.id).not.toBe(provisional.id)
 expect(s.workerForCoordinator(unrelated.id,worker.id)).toBeUndefined()
 const verified=coordinators.attach(first)
 expect(verified).toMatchObject({id:provisional.id,sessionId:first.sessionId})
 expect(verified.generation).toBeGreaterThan(provisional.generation)
 expect(coordinators.detach(provisional)).toBe(false)
 expect(s.workerForCoordinator(verified.id,worker.id)?.task).toBe('provisional work')
 const cleared=coordinators.attach({...first,sessionId:''})
 expect(cleared.id).not.toBe(verified.id)
 const clearedWork=s.createWorker({...first,coordinatorId:cleared.id,task:'after clear'})
 const sameChat=coordinators.attach(second)
 expect(sameChat.id).toBe(verified.id)
 expect(s.workerForCoordinator(sameChat.id,clearedWork.id)).toBeUndefined()
 expect(s.workersForCoordinator(unrelated.id)).toEqual([])
})

for(const state of ['attached','detached']){
 test(`selecting a known conversation leaves ${state} provisional work unbound`,()=>{
  const {s,coordinators}=setup()
  const known=coordinators.attach(second)
  const provisional=coordinators.attach({...first,sessionId:undefined})
  const worker=s.createWorker({...first,coordinatorId:provisional.id,task:'unidentified work'})
  if(state==='detached')expect(coordinators.detach(provisional)).toBe(true)
  expect(coordinators.attach(first)).toMatchObject({id:known.id,readOnly:true})
  expect(coordinators.summaries()).toMatchObject([{id:provisional.id,state:'unbound'}])
  const cleared=coordinators.attach({...first,sessionId:undefined})
  expect(cleared.id).not.toBe(provisional.id)
  const fresh=coordinators.attach({...first,sessionId:'fresh session'})
  expect(fresh.id).toBe(cleared.id)
  expect(s.workerForCoordinator(fresh.id,worker.id)).toBeUndefined()
  expect(coordinators.transfer(provisional.id,fresh.id).workerIds).toEqual([worker.id])
  expect(s.workers(first.pane)).toMatchObject([{id:worker.id}])
 })
}

test('provisional work reconnects only to the same launch on its original pane',()=>{
 const {s,coordinators}=setup()
 const input={...first,sessionId:undefined}
 const provisional=coordinators.attach(input)
 const worker=s.createWorker({...first,coordinatorId:provisional.id,task:'unidentified work'})
 const reused={...second,connection:input.connection,sessionId:undefined}
 expect(()=>coordinators.attach({...reused,takeover:true})).toThrow('belongs to another pane')
 expect(coordinators.detach(provisional)).toBe(true)
 expect(coordinators.summaries()).toMatchObject([{id:provisional.id,state:'unbound'}])
 expect(()=>coordinators.attach(reused)).toThrow('belongs to another pane')
 expect(coordinators.attach(input)).toMatchObject({id:provisional.id,readOnly:false})
 expect(s.workers(first.pane)).toMatchObject([{id:worker.id}])
})

test('a live duplicate can read its session but cannot control or detach its owner',()=>{
 const {s,coordinators}=setup()
 const owner=coordinators.attach(first)
 const worker=s.createWorker({...first,coordinatorId:owner.id,task:'work'})
 const view=coordinators.attach(second)
 expect(view).toMatchObject({id:owner.id,readOnly:true})
 expect(coordinators.attach(second)).toEqual(view)
 expect(s.workersForCoordinator(view.id)).toMatchObject([{id:worker.id}])
 expect(s.workers(second.pane)).toEqual([])
 expect(()=>coordinators.assertOwner(view)).toThrow('read-only')
 expect(coordinators.detach({...view,pane:owner.pane})).toBe(false)
 expect(coordinators.detach(view)).toBe(true)
 expect(coordinators.detach(view)).toBe(false)
 expect(coordinators.assertOwner(owner)).toEqual(owner)
 const reopened=coordinators.attach(second)
 expect(coordinators.detach(owner)).toBe(true)
 const promoted=coordinators.attach(second)
 expect(promoted).toMatchObject({id:owner.id,readOnly:false})
 expect(promoted.generation).toBeGreaterThan(reopened.generation)
 expect(s.workers(second.pane)[0]?.id).toBe(worker.id)
})

test('takeover fences both old generations and implicit retries from the displaced view',()=>{
 const {s,coordinators}=setup()
 const owner=coordinators.attach(first)
 const view=coordinators.attach(second)
 const taken=coordinators.attach({...second,takeover:true})
 expect(taken).toMatchObject({id:owner.id,readOnly:false})
 expect(taken.generation).toBeGreaterThan(view.generation)
 expect(coordinators.detach(view)).toBe(false)
 expect(coordinators.detach(owner)).toBe(false)
 expect(()=>coordinators.assertOwner(owner)).toThrow('stale coordinator attachment')
 expect(()=>coordinators.assertOwner({pane:owner.pane,connection:owner.connection})).toThrow('read-only')
 const late=s.wake({...first,coordinatorId:owner.id,kind:'wake_coordinator',text:'for the controller'})
 expect(late).toMatchObject({pane:taken.pane,windowKey:taken.windowKey})
 expect(s.pendingWakesForPane(owner.pane)).toEqual([])
 expect(coordinators.detach(taken)).toBe(true)
 expect(coordinators.attach(first).readOnly).toBe(true)
 expect(coordinators.attach({...first,takeover:true}).readOnly).toBe(false)
 expect(s.pendingWakesForPane(owner.pane)[0]?.id).toBe(late.id)
})

test('displacement survives transient detach of both panes until explicit takeover',()=>{
 const {coordinators}=setup()
 coordinators.attach(first)
 coordinators.attach(second)
 const successor=coordinators.attach({...second,takeover:true})
 expect(coordinators.detach(coordinators.current(first.pane)!)).toBe(true)
 expect(coordinators.detach(successor)).toBe(true)
 const displaced=coordinators.attach(first)
 expect(displaced.readOnly).toBe(true)
 expect(()=>coordinators.assertOwner(displaced)).toThrow('read-only')
 const restored=coordinators.attach({...first,takeover:true})
 expect(restored.readOnly).toBe(false)
 expect(coordinators.detach(restored)).toBe(true)
 expect(coordinators.attach(first).readOnly).toBe(false)
})

test('explicit transfer merges detached worker history and pending mail into a populated target',()=>{
 const {s,coordinators}=setup()
 const source=coordinators.attach({...first,sessionId:''})
 const target=coordinators.attach({...second,provider:'claude'})
 const worker=s.createWorker({...first,coordinatorId:source.id,task:'source work',status:'done',dismissed:true})
 const current=s.createWorker({...second,coordinatorId:target.id,task:'existing work'})
 const d=s.createDispatch({workerId:worker.id,task:worker.task,status:'done'})
 const question=s.question({workerId:worker.id,dispatchId:d.id,kind:'question',question:'Which one?'})
 const delivered=s.wake({...first,workerId:worker.id,kind:'wake_coordinator',text:'Already seen'})
 s.markWake(delivered.id,'delivered')
 expect(coordinators.detach(source)).toBe(true)
 const pending=s.wake({...first,workerId:worker.id,kind:'wake_coordinator',text:'While detached'})
 expect(pending.pane).not.toBe(first.pane)
 const moved=coordinators.transfer(source.id,target.id)
 expect(moved).toMatchObject({workerIds:[worker.id],wakes:[{id:pending.id,pane:pending.pane}]})
 expect(s.workersForCoordinator(target.id,true).map(w=>w.id).sort()).toEqual([current.id,worker.id].sort())
 expect(s.workersForCoordinator(source.id,true)).toEqual([])
 expect(s.questionForCoordinator(target.id,question.id)?.question).toBe('Which one?')
 expect(s.questionForCoordinator(source.id,question.id)).toBeUndefined()
 expect(s.markWakeForCoordinator(source.id,pending.id,'delivered')).toBe(false)
 expect(s.pendingWakesForCoordinator(target.id)).toMatchObject([{id:pending.id,pane:target.pane,windowKey:target.windowKey,coordinatorId:target.id}])
 expect(s.markWakeForCoordinator(target.id,pending.id,'delivered')).toBe(true)
 expect(s.markWakeForCoordinator(target.id,pending.id,'delivered')).toBe(false)
})

test('restart clears live attachments but verified ownership and pending deliveries survive',()=>{
 dir=mkdtempSync(join(tmpdir(),'orch-session-'))
 const path=join(dir,'orch.sqlite')
 const initial=setup(path)
 const old=initial.coordinators.attach(first)
 const view=initial.coordinators.attach(second)
 const worker=initial.s.createWorker({...first,coordinatorId:old.id,task:'in flight',status:'running'})
 const mail=initial.s.wake({...first,workerId:worker.id,kind:'wake_coordinator',text:'saved result'})
 initial.s.close();store=undefined
 const {s,coordinators}=setup(path)
 expect(s.recoverWorkers()).toEqual([])
 expect(coordinators.current(old.pane)).toBeUndefined()
 expect(coordinators.detach(view)).toBe(false)
 expect(coordinators.byId(old.id)?.connection).toBe('')
 expect(s.pendingWakes(first.windowKey)).toEqual([])
 expect(coordinators.summaries()).toMatchObject([{id:old.id,state:'detached',activeCount:0,interruptedCount:1,unreadCount:1,viewers:[]}])
 const resumed=coordinators.attach(second)
 expect(resumed).toMatchObject({id:old.id,readOnly:false})
 expect(resumed.generation).toBeGreaterThan(view.generation)
 expect(coordinators.detach(view)).toBe(false)
 expect(s.workersForCoordinator(old.id)).toMatchObject([{id:worker.id,status:'stopped',interruptedAt:expect.any(Number)}])
 expect(s.pendingWakesForPane(second.pane)).toMatchObject([{id:mail.id,coordinatorId:old.id}])
})

for(const sessionId of [first.sessionId,'']){
 const state=sessionId?'detached':'unbound'
 test(`restart hides legacy completion mail but surfaces mail from a known ${state} launch`,()=>{
  dir=mkdtempSync(join(tmpdir(),'orch-session-'))
  const path=join(dir,'orch.sqlite')
  const initial=setup(path)
  const past=initial.s.createWorker({...first,task:'ordinary legacy completion',status:'done'})
  const saved=initial.s.wake({...first,workerId:past.id,kind:'wake_coordinator',text:'saved legacy result'})
  const orphan=initial.s.wake({...first,kind:'wake_coordinator',text:'saved result without a worker'})
  const owner=initial.coordinators.attach({...second,sessionId})
  const completed=initial.s.createWorker({...second,coordinatorId:owner.id,task:'known launch completion',status:'done'})
  const actionable=initial.s.wake({...second,workerId:completed.id,kind:'wake_coordinator',text:'actionable result'})
  initial.s.close();store=undefined

  const {s,coordinators}=setup(path)
  s.recoverWorkers()
  expect(coordinators.summaries()).toMatchObject([{id:owner.id,state,activeCount:0,waitingCount:0,interruptedCount:0,unreadCount:1}])
  expect(s.pendingWakesForCoordinator(owner.id)).toMatchObject([{id:actionable.id}])
  const legacyId=`legacy-worker:${past.id}`
  expect(s.pendingWakesForCoordinator(legacyId)).toMatchObject([{id:saved.id}])
  expect(s.pendingWakesForCoordinator(`legacy-wake:${orphan.id}`)).toMatchObject([{id:orphan.id}])
  const unrelated=coordinators.attach({...first,sessionId:'unrelated'})
  expect(s.pendingWakesForPane(unrelated.pane)).toEqual([])
  expect(coordinators.transfer(legacyId,unrelated.id,[past.id]).workerIds).toEqual([past.id])
  expect(s.pendingWakesForPane(unrelated.pane)).toMatchObject([{id:saved.id}])
 })
}

test('adopting a viewer never claims a vacant controller lease',()=>{
 const {s,coordinators}=setup()
 const owner=coordinators.attach(first),view=coordinators.attach(second)
 const worker=s.createWorker({...first,coordinatorId:owner.id,task:'owned'})
 expect(coordinators.detach(owner)).toBe(true)
 const stamp={pane:view.pane,previousWindowKey:view.windowKey,coordinatorId:view.id,generation:view.generation}
 expect(coordinators.adopt(stamp,'destination')).toEqual(view)
 expect(coordinators.current(view.pane)).toEqual({...view,windowKey:'destination',readOnly:true})
 expect(()=>coordinators.assertOwner(view)).toThrow('read-only')
 expect(coordinators.byId(owner.id)?.connection).toBe('')
 expect(s.worker(worker.id)?.windowKey).toBe(`@coordinator:${owner.id}`)
 expect(coordinators.adopt(stamp,'other')).toBeUndefined()
})

test('ephemeral leases compute live worker and wake routes without bulk DB pane rewrites',()=>{
 dir=mkdtempSync(join(tmpdir(),'orch-ephemeral-route-'))
 const path=join(dir,'orch.sqlite')
 const {s,coordinators}=setup(path)
 const owner=coordinators.attach(first)
 const worker=s.createWorker({...first,coordinatorId:owner.id,task:'canonical worker'})
 const wake=s.wake({...first,workerId:worker.id,kind:'wake_coordinator',text:'canonical wake'})
 const legacyWorker=s.createWorker({pane:'legacy-pane',windowKey:'legacy-win',task:'legacy worker',cwd:'.'})
 const legacyWake=s.wake({pane:'legacy-pane',windowKey:'legacy-win',workerId:legacyWorker.id,kind:'wake_coordinator',text:'legacy wake'})

 const canonicalAddress=`@coordinator:${owner.id}`
 expect(s.db.query<{pane:string;windowKey:string},[string]>('SELECT pane,windowKey FROM workers WHERE id=?').get(worker.id)).toEqual({pane:canonicalAddress,windowKey:canonicalAddress})
 expect(s.db.query<{pane:string;windowKey:string},[string]>('SELECT pane,windowKey FROM wakes WHERE id=?').get(wake.id)).toEqual({pane:canonicalAddress,windowKey:canonicalAddress})
 expect(s.worker(worker.id)).toMatchObject({pane:first.pane,windowKey:first.windowKey,coordinatorId:owner.id})
 expect(s.pendingWakes(first.windowKey)).toMatchObject([{id:wake.id,pane:first.pane,windowKey:first.windowKey}])
 expect(s.pendingWakesForPane(first.pane)).toMatchObject([{id:wake.id,pane:first.pane,windowKey:first.windowKey}])

 const stamp={pane:first.pane,coordinatorId:owner.id,generation:owner.generation,previousWindowKey:first.windowKey}
 expect(coordinators.adopt(stamp,'window-moved')).toEqual(owner)
 const movedWindow=coordinators.current(first.pane)!
 expect(movedWindow).toEqual({...owner,windowKey:'window-moved'})
 expect(coordinators.attach(first)).toEqual(movedWindow)
 expect(s.worker(worker.id)).toMatchObject({pane:first.pane,windowKey:'window-moved'})
 expect(s.pendingWakes(first.windowKey)).toEqual([])
 expect(s.pendingWakes('window-moved')).toMatchObject([{id:wake.id,pane:first.pane,windowKey:'window-moved'}])
 expect(s.db.query<{pane:string;windowKey:string},[string]>('SELECT pane,windowKey FROM workers WHERE id=?').get(worker.id)).toEqual({pane:canonicalAddress,windowKey:canonicalAddress})
 expect(s.db.query<{pane:string;windowKey:string},[string]>('SELECT pane,windowKey FROM wakes WHERE id=?').get(wake.id)).toEqual({pane:canonicalAddress,windowKey:canonicalAddress})

 expect(coordinators.detach(movedWindow)).toBe(true)
 expect(s.worker(worker.id)).toMatchObject({pane:canonicalAddress,windowKey:canonicalAddress})
 expect(s.workers(first.pane)).toEqual([])
 expect(s.pendingWakes('window-moved')).toEqual([])

 const reopened=coordinators.attach(second)
 expect(s.worker(worker.id)).toMatchObject({pane:second.pane,windowKey:second.windowKey})
 expect(s.workers(second.pane)).toMatchObject([{id:worker.id,pane:second.pane,windowKey:second.windowKey}])
 expect(s.pendingWakes(second.windowKey)).toMatchObject([{id:wake.id,pane:second.pane,windowKey:second.windowKey}])
 expect(s.acknowledgeWake(wake.id,'delivered',first.pane,first.windowKey,owner.id)).toBe(false)
 expect(s.acknowledgeWake(wake.id,'delivered',second.pane,second.windowKey,owner.id)).toBe(true)
 expect(s.pendingWakesForCoordinator(owner.id)).toEqual([])

 expect(s.workers('legacy-pane')).toMatchObject([{id:legacyWorker.id,pane:'legacy-pane',windowKey:'legacy-win'}])
 expect(s.pendingWakes('legacy-win')).toMatchObject([{id:legacyWake.id,pane:'legacy-pane',windowKey:'legacy-win'}])
 expect(s.acknowledgeWake(legacyWake.id,'delivered','legacy-pane','legacy-win')).toBe(true)

 const leaseTables=s.db.query<{name:string},[]>("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('coordinator_bindings','coordinator_connections','coordinator_displaced')").all()
 expect(leaseTables).toEqual([])
 s.close();store=undefined

 const restarted=setup(path)
 expect(restarted.coordinators.bindings()).toEqual([])
 expect(restarted.coordinators.current(second.pane)).toBeUndefined()
 expect(restarted.s.worker(worker.id)).toMatchObject({id:worker.id,coordinatorId:owner.id,pane:canonicalAddress,windowKey:canonicalAddress})
})
