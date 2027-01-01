import assert from 'node:assert/strict'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {Broker} from '../../src/broker'
import {OverseerStore} from '../../src/overseer-store'
import type {Snapshot} from '../../src/overseer-types'

const reviewer=fileURLToPath(new URL('./overseer-acp.ts',import.meta.url))

export async function smokeOverseer(root:string,dataDir:string,run:(name:string,script:string,captures:string[])=>Promise<void>){
 const initial='The cache still returns an expired session. I would check the refresh path before merging.'
 const answer='Restore the expiry assertion and rerun the refresh test with a fixed clock.'
 const agent=(text:string)=>({id:'omp',name:'omp',source:'custom' as const,command:process.execPath,ready:true,args:[reviewer,'response',join(root,'review.jsonl'),text]})
 const broker=new Broker({dataDir,settingsPath:join(root,'config','settings.json'),agentOverrides:[agent(initial)]})
 let releaseTray:(()=>void)|undefined
 try{
  await broker.start()
  const binding=broker.attachCoordinator({pane:'807',windowKey:'review',connection:crypto.randomUUID(),provider:'codex',sessionId:'cache-review',cwd:root})
  const {id:coordinatorId,generation}=binding
  releaseTray=broker.sessions.watch(binding,'tray')
  const task='Fix expired sessions after a cache refresh'
  const worker=broker.store.createWorker({name:'CacheFix',task,coordinatorId,pane:binding.pane,cwd:root,status:'running'})
  const dispatch=broker.store.createDispatch({workerId:worker.id,task})
  broker.store.updateWorker(worker.id,{currentDoing:'Checking the cache refresh path',model:'gpt-6.3-astra'})
  const audit=broker.store.createWorker({name:'CacheAudit',task:'Trace the cache expiry path',coordinatorId,pane:binding.pane,cwd:root,status:'done'})
  broker.store.updateWorker(audit.id,{summary:'Reproduced the expiry failure with a fixed clock.'})
  await broker.overseer.action({action:'configure',coordinatorId,generation,config:{scope:'fleet',mode:'advise',cadence:'manual',backend:'acp',agent:'omp',model:'review-model'}})
  const store=new OverseerStore(broker.store.db)
  const target={coordinatorId,generation,workerId:worker.id,dispatchId:dispatch.id,model:'review-model',usage:{calls:1,tokens:356,latencyMs:640,cost:null}}
  store.add({...target,id:'retry',revision:1,at:Date.now()-120000,rule:'retries',action:'dismissed',message:'The refresh test failed three times with the same expired session.',evidence:'cache.test.ts:42 expected a fresh token but got the previous token.'})
  const chat=broker.overseer.chat
  const seed=await chat.send(coordinatorId,generation,'Is the refresh fix ready to merge?')
  assert.equal(seed.at(-1)?.text,initial)
  chat.reset(coordinatorId)
  broker.opts.agentOverrides=[agent(answer)]
  store.add({...target,id:'expiry',revision:2,at:Date.now(),rule:'test-tampering',action:'pending',message:'CacheFix removed the expiry assertion instead of fixing the refresh path.',evidence:'tests/cache.test.ts:42 removed expect(session.expiresAt).toBeGreaterThan(now). The test now only checks that a session exists.'})
  const {url,hostToken}=await Bun.file(join(dataDir,'broker.json')).json()
  assert(url===broker.url&&hostToken===broker.hostToken,'Unexpected native smoke broker credentials')
  const response=await fetch(`${url}/api/overseer?offset=0`,{headers:{authorization:`Bearer ${hostToken}`}})
  assert.equal(response.status,200,'Native smoke broker rejected host token')
  const {sessions}:{sessions:Snapshot[]}=await response.json()
  assert(sessions.some(s=>
   s.coordinatorId===coordinatorId&&s.generation===generation&&s.pane===binding.pane&&s.config
  ),'Native smoke broker has no configured chat session')
  const question='What should I check next?'
  await run('chat',`size 1080 760 1
plugins run plugin.tern-orchestration.open_panel
plugins expect "Workers"
expect-node ".sf-tab.on[data-tab='all']"
wait 250
plugins expect "CacheFix"
expect-node ".sf-button[data-id$='inspect']"
expect-node ".sf-button[data-id$='stop']"
size 360 850 1
shot live-narrow
click ".sf-tab[data-tab='history']"
plugins expect "CacheAudit"
expect-node ".sf-button[data-id$='inspect']"
shot recent-narrow
click ".sf-tab[data-tab='all']"
plugins expect "CacheFix"
click ".sf-tab[data-tab='overseer']"
plugins expect "Open chat"
expect-node ".sf-button[data-id$='overseer-chat']"
shot overseer-narrow-sessions
size 1080 760 1
shot overseer-sessions
click ".sf-section[data-id$='decisions'] > .sf-section-head"
plugins expect "The refresh test failed three times"
click ".sf-section[data-id$='decisions'] > .sf-section-head"
click ".sf-button[data-id$='overseer-chat']"
plugins expect "Is the refresh fix ready to merge?"
plugins expect "The cache still returns an expired session"
plugins expect "The refresh test failed three times"
plugins expect "CacheFix removed the expiry assertion"
expect-node ".sf-button[data-id$='overseer-worker:expiry']"
shot overseer-chat
click ".sf-button[data-id$='overseer-evidence:expiry']"
plugins expect "The test now only checks that a session exists."
shot overseer-evidence
size 420 760 1
click ".sf-editor[data-id$='overseer-draft']"
type "${question}"
expect-node ".sf-button[data-id$='overseer-send']:not(.disabled)"
shot overseer-narrow
click ".sf-button[data-id$='overseer-send']"
plugins expect "Restore the expiry assertion"
expect-node ".sf-editor.empty[data-id$='overseer-draft']"
`,['live-narrow','recent-narrow','overseer-narrow-sessions','overseer-sessions','overseer-chat','overseer-evidence','overseer-narrow'])
  assert.deepEqual(chat.history(coordinatorId).slice(seed.length).map(m=>m.text),[question,answer,question,answer])
  assert.deepEqual(broker.store.pendingWakesForCoordinator(coordinatorId),[])
  assert.deepEqual(broker.store.queuedWorkerMessages(worker.id),[])
 }finally{releaseTray?.();await broker.stop()}
}
