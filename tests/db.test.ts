import {test,expect} from 'bun:test'
import {Store} from '../src/db'

test('store persists workers, dispatches, tools, questions, wakes and idempotency',()=>{
 const s=new Store()
 const w=s.createWorker({task:'task',pane:'p',cwd:process.cwd()})
 expect(s.worker(w.id)?.status).toBe('queued')
 s.updateWorker(w.id,{status:'running',filesModified:['a.ts'],toolCount:2})
 const d=s.createDispatch({workerId:w.id,task:'task'})
 s.addTool({workerId:w.id,dispatchId:d.id,label:'Grep',state:'ok',t0:1,t1:2,files:['a.ts']})
 s.transcript({workerId:w.id,dispatchId:d.id,kind:'message',text:'hello',createdAt:1})
 const q=s.question({workerId:w.id,dispatchId:d.id,question:'continue?'})
 s.answerQuestion(q.id,'yes')
 const wake=s.wake({windowKey:'win',pane:'p',workerId:w.id,kind:'wake_coordinator',text:'wake'})
 expect(s.worker(w.id)?.filesModified).toEqual(['a.ts'])
 expect(s.tools(w.id)[0].label).toBe('Grep')
 expect(s.transcriptFor(w.id)).toHaveLength(1)
 expect(s.getQuestion(q.id).answer).toBe('yes')
 expect(s.pendingWakes('win')[0].id).toBe(wake.id)
 const a=s.idempotent('k',()=>({x:1}));const b=s.idempotent('k',()=>({x:2}))
 expect(a.x).toBe(1);expect(b.x).toBe(1);expect(b.idempotent_replay).toBe(true)
 s.close()
})
