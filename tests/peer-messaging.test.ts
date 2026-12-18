import {afterEach,expect,test} from 'bun:test'
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Broker} from '../src/broker'
import {callTool,type McpEnv} from '../src/mcp-server'
import {MAX_PEER_MESSAGE_BYTES,MAX_PEER_THREAD_HOPS,parsePeerMessageWake} from '../src/peer-messaging'
import type {CoordinatorBinding,NormalizedPermissionMode} from '../src/types'

const directories:string[]=[]
const brokers:Broker[]=[]
const cleanups:(()=>void|Promise<void>)[]=[]

function tempDir(prefix='orch-peer-'){
 const dir=mkdtempSync(join(tmpdir(),prefix))
 directories.push(dir)
 return dir
}

afterEach(async()=>{
 try{
  for(const cleanup of cleanups.splice(0).reverse())await cleanup()
 }finally{
  try{
   for(const broker of brokers.splice(0))await broker.stop()
  }finally{
   for(const dir of directories.splice(0))rmSync(dir,{recursive:true,force:true})
  }
 }
})

async function setup(){
 const dir=tempDir()
 const broker=new Broker({dataDir:dir,settingsPath:join(dir,'settings.json'),runtimeFactory:()=>({
  async start(){},async stop(){},
 })})
 brokers.push(broker)
 await broker.start()
 return {broker,dir}
}

function projectDir(root:string,...segments:string[]){
 const dir=join(root,...segments)
 mkdirSync(dir,{recursive:true})
 return dir
}

function coordEnv(dir:string,binding:CoordinatorBinding):McpEnv{
 return {
  TERN_ORCH_BROKER:join(dir,'broker.json'),
  TERN_PANE:binding.pane,
  TERN_WINDOW_KEY:binding.windowKey,
  TERN_ORCH_CONNECTION:binding.connection,
 }
}

function attachPeer(
 broker:Broker,
 opts:{pane:string;windowKey?:string;connection?:string;provider:string;sessionId?:string;cwd?:string;model?:string;mode?:NormalizedPermissionMode},
){
 const binding=broker.attachCoordinator({
  pane:opts.pane,
  windowKey:opts.windowKey??'win-1',
  connection:opts.connection??`conn-${opts.pane}`,
  provider:opts.provider,
  sessionId:opts.sessionId??`sess-${opts.pane}`,
  cwd:opts.cwd,
  model:opts.model,
 })
 if(opts.mode){
  broker.paneModes.set(binding.pane,opts.mode)
  broker.coordinators.setMode(binding.id,opts.mode)
 }
 return binding
}

async function openStream(broker:Broker,path:string,headers:Record<string,string>={}){
 const controller=new AbortController()
 const response=await fetch(broker.url+path,{
  headers:{authorization:`Bearer ${broker.token}`,...headers},
  signal:controller.signal,
 })
 expect(response.ok).toBe(true)
 const reader=response.body!.getReader()
 const decoder=new TextDecoder()
 let buffer=''
 const close=async()=>{
  controller.abort()
  await reader.cancel().catch(()=>{})
 }
 cleanups.push(close)
 return {
  close,
  async next(){
   while(!buffer.includes('\n')){
    const {done,value}=await reader.read()
    if(done)throw new Error('stream closed')
    buffer+=decoder.decode(value,{stream:true})
   }
   const index=buffer.indexOf('\n')
   const event=JSON.parse(buffer.slice(0,index))
   buffer=buffer.slice(index+1)
   return event
  },
  async nextWake(){
   for(;;){
    const event=await this.next()
    if(event.type==='wake_coordinator')return event
   }
  },
 }
}

async function postMessage(broker:Broker,binding:CoordinatorBinding|undefined,payload:unknown,token=broker.token){
 const headers:Record<string,string>={
  authorization:`Bearer ${token}`,
  'content-type':'application/json',
 }
 if(binding){
  headers['x-tern-pane']=binding.pane
  headers['x-tern-connection']=binding.connection
 }
 const response=await fetch(`${broker.url}/api/sessions/message`,{
  method:'POST',
  headers,
  body:JSON.stringify(payload),
 })
 return {status:response.status,body:await response.json() as any}
}

test('list_agents includes attached peer sessions excluding self, detached, and read-only views, and omits sessions when none exist',async()=>{
 const {broker,dir}=await setup()
 const pianistCwd=projectDir(dir,'magica-pianist')
 const renodxCwd=projectDir(dir,'renodx-pr')
 const detachedCwd=projectDir(dir,'old-project')

 const pianist=attachPeer(broker,{pane:'p1',provider:'codex',cwd:pianistCwd,model:'gpt-5.4',mode:'auto'})
 const alone=await callTool('list_agents',{},coordEnv(dir,pianist))
 expect(alone.sessions).toBeUndefined()

 const renodx=attachPeer(broker,{pane:'p2',provider:'claude',cwd:renodxCwd,model:'opus',mode:'full-access'})
 const viewer=attachPeer(broker,{pane:'p2-view',provider:'claude',sessionId:'sess-p2',cwd:renodxCwd})
 expect(viewer.readOnly).toBe(true)
 const detached=attachPeer(broker,{pane:'p3',provider:'omp',cwd:detachedCwd})
 expect(broker.sessions.detach({pane:detached.pane,connection:detached.connection,generation:detached.generation})).toBe(true)

 const overview=await callTool('list_agents',{},coordEnv(dir,pianist))
 expect(overview.sessions).toEqual([{
  id:renodx.id,
  name:'renodx-pr',
  provider:'claude',
  model:'opus',
  cwd:renodxCwd,
  mode:'full-access',
 }])

 const filtered=await callTool('list_agents',{agent:'codex'},coordEnv(dir,pianist))
 expect(filtered.sessions).toBeUndefined()

 const paged=await callTool('list_agents',{offset:1},coordEnv(dir,pianist))
 expect(paged.sessions).toBeUndefined()

 const sessionsRes=await fetch(`${broker.url}/api/sessions`,{
  headers:{
   authorization:`Bearer ${broker.token}`,
   'x-tern-pane':pianist.pane,
   'x-tern-connection':pianist.connection,
  },
 })
 expect(sessionsRes.status).toBe(200)
 expect(await sessionsRes.json()).toEqual({sessions:overview.sessions})

 broker.catalog({
  agentId:'codex',
  models:Array.from({length:120},(_,i)=>({id:`model-${i}-long-identifier`,name:`Model ${i} With Descriptive Label`})),
  efforts:['low','medium','high'],
  modes:[],
  capabilities:{},
  updatedAt:Date.now(),
 })
 const firstPage=await callTool('list_agents',{},coordEnv(dir,pianist))
 expect(firstPage.next_offset).toBeGreaterThan(0)
 expect(firstPage.sessions).toEqual(overview.sessions)
 const secondPage=await callTool('list_agents',{offset:firstPage.next_offset},coordEnv(dir,pianist))
 expect(secondPage.sessions).toBeUndefined()
})

test('sending by basename, normalized cwd, and coordinator_id delivers wake_coordinator with sender metadata and reply hint',async()=>{
 const {broker,dir}=await setup()
 const pianistCwd=projectDir(dir,'Program Files (x86)','Code, Tools','magica-pianist')
 const renodxCwd=projectDir(dir,'renodx-pr')
 const pianist=attachPeer(broker,{pane:'p1',windowKey:'win-1',provider:'codex',cwd:pianistCwd,model:'gpt-5.4',mode:'auto'})
 const renodx=attachPeer(broker,{pane:'p2',windowKey:'win-2',provider:'claude',cwd:renodxCwd,model:'sonnet',mode:'auto'})

 const winStream=await openStream(broker,'/window/stream?windowKey=win-2')
 expect((await winStream.next()).type).toBe('snapshot')

 const byName=await callTool('message_session',{to:'ReNoDx-PR',message:'  What shader API changed?  '},coordEnv(dir,pianist))
 expect(byName).toMatchObject({
  ok:true,
  hop:1,
  max_hops:MAX_PEER_THREAD_HOPS,
  to:{id:renodx.id,name:'renodx-pr',provider:'claude',model:'sonnet',cwd:renodxCwd},
 })
 expect(byName.message_id).toMatch(/^msg_/)
 expect(byName.thread_id).toMatch(/^thr_/)
 expect(byName.next).toContain('Message queued')

 const wake1=await winStream.nextWake()
 expect(wake1.type).toBe('wake_coordinator')
 expect(wake1.wake).toMatchObject({
  pane:'p2',
  windowKey:'win-2',
  coordinatorId:renodx.id,
  generation:renodx.generation,
  kind:'wake_coordinator',
 })
 expect(wake1.wake.text).toContain(`Peer message ${byName.message_id} (thread ${byName.thread_id}, 1/${MAX_PEER_THREAD_HOPS}) from magica-pianist (codex · gpt-5.4, ${pianistCwd}):`)
 expect(wake1.wake.text).toContain('What shader API changed?')
 expect(parsePeerMessageWake(wake1.wake.text.replaceAll('\n','\r\n'))).toEqual({
  messageId:byName.message_id,threadId:byName.thread_id,hop:1,maxHops:MAX_PEER_THREAD_HOPS,
  senderName:'magica-pianist',provider:'codex',model:'gpt-5.4',cwd:pianistCwd,body:'What shader API changed?',
 })
 expect(wake1.wake.text).toContain(`Reply with message_session({ to: "${pianist.id}", reply_to: "${byName.message_id}", message: "..." }) only if a substantive answer is needed — do not send courtesy acknowledgments.`)

 const slashVariant=renodxCwd.replace(/\\/g,'/')+'/'
 const byCwd=await callTool('message_session',{to:slashVariant,message:'Second check by cwd'},coordEnv(dir,pianist))
 expect(byCwd.to.id).toBe(renodx.id)
 const wake2=await winStream.nextWake()
 expect(wake2.type).toBe('wake_coordinator')
 expect(wake2.wake.text).toContain('Second check by cwd')

 const byId=await callTool('message_session',{to:renodx.id,message:'Third check by id'},coordEnv(dir,pianist))
 expect(byId.to.id).toBe(renodx.id)
 const wake3=await winStream.nextWake()
 expect(wake3.type).toBe('wake_coordinator')
 expect(wake3.wake.text).toContain('Third check by id')

 expect((await postMessage(broker,pianist,{to:'renodx-pr',message:'   '})).status).toBe(400)
 expect((await postMessage(broker,pianist,{to:'renodx-pr',message:'a'.repeat(MAX_PEER_MESSAGE_BYTES+1)})).status).toBe(400)
 expect((await postMessage(broker,undefined,{to:'renodx-pr',message:'unattached'})).status).toBe(403)
 expect((await postMessage(broker,pianist,{to:'renodx-pr',message:'host token'},broker.hostToken)).status).toBe(403)
})

test('ambiguous target returns 409, unknown target returns 404 with peers, and self-targeting returns 400',async()=>{
 const {broker,dir}=await setup()
 const pianistCwd=projectDir(dir,'magica-pianist')
 const repoA=projectDir(dir,'a','renodx-pr')
 const repoB=projectDir(dir,'b','renodx-pr')

 const pianist=attachPeer(broker,{pane:'p1',provider:'codex',cwd:pianistCwd,mode:'auto'})
 const first=attachPeer(broker,{pane:'p2',provider:'claude',cwd:repoA,model:'opus',mode:'auto'})
 const second=attachPeer(broker,{pane:'p3',provider:'omp',cwd:repoB,model:'gpt-5.4',mode:'auto'})

 const ambiguous=await postMessage(broker,pianist,{to:'renodx-pr',message:'Which repo?'})
 expect(ambiguous.status).toBe(409)
 expect(ambiguous.body.error).toContain(first.id)
 expect(ambiguous.body.error).toContain(second.id)
 expect(ambiguous.body.error).toContain('claude')
 expect(ambiguous.body.error).toContain('opus')
 expect(ambiguous.body.error).toContain(repoA)
 expect(ambiguous.body.error).toContain(repoB)

 const exactCwd=await postMessage(broker,pianist,{to:repoA,message:'Disambiguated by cwd'})
 expect(exactCwd.status).toBe(200)
 expect(exactCwd.body.to.id).toBe(first.id)

 const missing=await postMessage(broker,pianist,{to:'nonexistent',message:'Hello?'})
 expect(missing.status).toBe(404)
 expect(missing.body.error).toContain(`renodx-pr (${first.id})`)
 expect(missing.body.error).toContain(`renodx-pr (${second.id})`)

 const selfTarget=await postMessage(broker,pianist,{to:pianist.id,message:'Echo'})
 expect(selfTarget.status).toBe(400)
})

test('peer wake parsing requires a header and nonempty message',()=>{
 const header='Peer message msg_a (thread thr_b, 1/6) from codex (codex · gpt-5.4):\n\n'
 expect(parsePeerMessageWake('Quote: '+header+'Hello')).toBeUndefined()
 expect(parsePeerMessageWake(header+'  ')).toBeUndefined()
 expect(parsePeerMessageWake(header+'Hello')).toMatchObject({provider:'codex',model:'gpt-5.4',body:'Hello'})
})

test('reply flow preserves thread, increments hop, enforces ownership and target match, and caps at MAX_PEER_THREAD_HOPS',async()=>{
 const {broker,dir}=await setup()
 const cwdB=projectDir(dir,'beta')
 const cwdC=projectDir(dir,'gamma')

 const alpha=attachPeer(broker,{pane:'p1',windowKey:'win-a',provider:'codex',mode:'auto'})
 const beta=attachPeer(broker,{pane:'p2',windowKey:'win-b',provider:'claude',cwd:cwdB,mode:'auto'})
 const gamma=attachPeer(broker,{pane:'p3',windowKey:'win-c',provider:'agy',cwd:cwdC,mode:'auto'})

 const streamA=await openStream(broker,'/window/stream?windowKey=win-a')
 const streamB=await openStream(broker,'/window/stream?windowKey=win-b')
 expect((await streamA.next()).type).toBe('snapshot')
 expect((await streamB.next()).type).toBe('snapshot')

 const hop1=await callTool('message_session',{to:'beta',message:'Hop 1'},coordEnv(dir,alpha))
 expect(hop1.hop).toBe(1)
 expect(parsePeerMessageWake((await streamB.nextWake()).wake.text)).toEqual({
  messageId:hop1.message_id,threadId:hop1.thread_id,hop:1,maxHops:6,
  senderName:'codex',provider:'codex',model:undefined,cwd:undefined,body:'Hop 1',
 })

 expect((await postMessage(broker,beta,{reply_to:'msg_missing',message:'Nope'})).status).toBe(404)
 expect((await postMessage(broker,gamma,{reply_to:hop1.message_id,message:'Intruder'})).status).toBe(403)
 expect((await postMessage(broker,beta,{to:gamma.id,reply_to:hop1.message_id,message:'Wrong target'})).status).toBe(400)

 const hop2=await callTool('message_session',{reply_to:hop1.message_id,message:'Hop 2'},coordEnv(dir,beta))
 expect(hop2.thread_id).toBe(hop1.thread_id)
 expect(hop2.hop).toBe(2)
 expect(hop2.to.id).toBe(alpha.id)
 expect(parsePeerMessageWake((await streamA.nextWake()).wake.text)).toEqual({
  messageId:hop2.message_id,threadId:hop1.thread_id,hop:2,maxHops:6,
  senderName:'beta',provider:'claude',model:undefined,cwd:cwdB,body:'Hop 2',
 })

 const hop3=await callTool('message_session',{to:beta.id,reply_to:hop2.message_id,message:'Hop 3'},coordEnv(dir,alpha))
 expect(hop3.thread_id).toBe(hop1.thread_id)
 expect(hop3.hop).toBe(3)
 expect((await streamB.nextWake()).type).toBe('wake_coordinator')

 const hop4=await callTool('message_session',{reply_to:hop3.message_id,message:'Hop 4'},coordEnv(dir,beta))
 expect(hop4.hop).toBe(4)
 expect((await streamA.nextWake()).type).toBe('wake_coordinator')

 const hop5=await callTool('message_session',{reply_to:hop4.message_id,message:'Hop 5'},coordEnv(dir,alpha))
 expect(hop5.hop).toBe(5)
 expect((await streamB.nextWake()).type).toBe('wake_coordinator')

 const hop6=await callTool('message_session',{reply_to:hop5.message_id,message:'Hop 6 final'},coordEnv(dir,beta))
 expect(hop6.hop).toBe(6)
 const finalWake=await streamA.nextWake()
 expect(finalWake.wake.text).toContain(`6/${MAX_PEER_THREAD_HOPS}`)
 expect(finalWake.wake.text).toContain('Final message in this thread (exchange limit reached); do not reply.')
 expect(finalWake.wake.text).not.toContain('Reply with message_session(')
 expect(parsePeerMessageWake(finalWake.wake.text)).toMatchObject({messageId:hop6.message_id,threadId:hop1.thread_id,hop:6,body:'Hop 6 final'})

 const hop7=await postMessage(broker,alpha,{reply_to:hop6.message_id,message:'Hop 7 rejected'})
 expect(hop7.status).toBe(400)
 expect(hop7.body.error).toContain('maximum')
})

test('permission ceiling blocks lower-privilege initiation but allows auto<->full-access/omp and read-only replies',async()=>{
 const {broker,dir}=await setup()
 const ro=attachPeer(broker,{pane:'p-ro',provider:'codex',cwd:projectDir(dir,'ro-tab'),mode:'read-only'})
 const ro2=attachPeer(broker,{pane:'p-ro2',provider:'claude',cwd:projectDir(dir,'ro-tab-2'),mode:'read-only'})
 const ask=attachPeer(broker,{pane:'p-ask',provider:'codex',cwd:projectDir(dir,'ask-tab'),mode:'ask'})
 const edits=attachPeer(broker,{pane:'p-edits',provider:'claude',cwd:projectDir(dir,'edits-tab'),mode:'accept-edits'})
 const auto=attachPeer(broker,{pane:'p-auto',provider:'codex',cwd:projectDir(dir,'auto-tab'),mode:'auto'})
 const full=attachPeer(broker,{pane:'p-full',provider:'claude',cwd:projectDir(dir,'full-tab'),mode:'full-access'})
 const omp=attachPeer(broker,{pane:'p-omp',provider:'omp',cwd:projectDir(dir,'omp-tab')})
 const unrecordedAcp=attachPeer(broker,{pane:'p-acp',provider:'agy',cwd:projectDir(dir,'acp-tab')})

 for(const target of [ask,edits,auto,full,omp]){
  expect((await postMessage(broker,ro,{to:target.id,message:'Blocked from read-only'})).status).toBe(403)
 }
 expect((await postMessage(broker,ro,{to:ro2.id,message:'Allowed read-only to read-only'})).status).toBe(200)

 for(const target of [edits,auto,full,omp]){
  expect((await postMessage(broker,ask,{to:target.id,message:'Blocked from ask'})).status).toBe(403)
 }
 expect((await postMessage(broker,unrecordedAcp,{to:omp.id,message:'Unrecorded ACP defaults to ask'})).status).toBe(403)

 expect((await postMessage(broker,auto,{to:full.id,message:'Auto to full-access'})).status).toBe(200)
 expect((await postMessage(broker,auto,{to:omp.id,message:'Auto to unrecorded omp'})).status).toBe(200)
 expect((await postMessage(broker,omp,{to:full.id,message:'Omp to full-access'})).status).toBe(200)

 const initiated=await postMessage(broker,full,{to:ro.id,message:'Can you inspect line 42?'})
 expect(initiated.status).toBe(200)
 const reply=await postMessage(broker,ro,{reply_to:initiated.body.message_id,message:'Line 42 returns undefined.'})
 expect(reply.status).toBe(200)
 expect(reply.body.thread_id).toBe(initiated.body.thread_id)
 expect(reply.body.hop).toBe(2)
 expect(reply.body.to.id).toBe(full.id)
})

test('client_request_id idempotency deduplicates retries without emitting a second wake',async()=>{
 const {broker,dir}=await setup()
 const sender=attachPeer(broker,{pane:'p1',windowKey:'win-1',provider:'codex',cwd:projectDir(dir,'sender'),mode:'auto'})
 const receiver=attachPeer(broker,{pane:'p2',windowKey:'win-2',provider:'claude',cwd:projectDir(dir,'receiver'),mode:'auto'})

 const winStream=await openStream(broker,'/window/stream?windowKey=win-2')
 expect((await winStream.next()).type).toBe('snapshot')

 const first=await callTool('message_session',{to:'receiver',message:'Run once',client_request_id:'req-123'},coordEnv(dir,sender))
 const second=await callTool('message_session',{to:'receiver',message:'Run once',client_request_id:'req-123'},coordEnv(dir,sender))
 expect(second).toEqual(first)

 const wake=await winStream.nextWake()
 expect(wake.type).toBe('wake_coordinator')
 expect(wake.wake.text).toContain(first.message_id)
 expect(broker.store.pendingWakesForCoordinator(receiver.id)).toHaveLength(1)
})

test('cross-harness delivery routes wakes to both ACP window stream and native omp stream',async()=>{
 const {broker,dir}=await setup()
 const acpCwd=projectDir(dir,'acp-tab')
 const ompCwd=projectDir(dir,'omp-tab')

 const acp=attachPeer(broker,{pane:'p-acp',windowKey:'win-acp',provider:'codex',cwd:acpCwd,model:'gpt-5.4',mode:'auto'})
 const omp=attachPeer(broker,{pane:'p-omp',windowKey:'win-omp',provider:'omp',cwd:ompCwd,model:'claude-sonnet'})

 const acpStream=await openStream(broker,'/window/stream?windowKey=win-acp')
 expect((await acpStream.next()).type).toBe('snapshot')

 const ompStream=await openStream(
  broker,
  `/omp/stream?pane=${encodeURIComponent(omp.pane)}&windowKey=${encodeURIComponent(omp.windowKey)}`,
  {'x-tern-pane':omp.pane,'x-tern-connection':omp.connection,'x-tern-generation':String(omp.generation)},
 )
 expect((await ompStream.next()).type).toBe('snapshot')

 const toOmp=await callTool('message_session',{to:'omp-tab',message:'Ping from ACP'},coordEnv(dir,acp))
 const ompWake=await ompStream.nextWake()
 expect(ompWake.type).toBe('wake_coordinator')
 expect(ompWake.worker).toBeUndefined()
 expect(ompWake.wake).toMatchObject({
  pane:omp.pane,
  windowKey:omp.windowKey,
  coordinatorId:omp.id,
  generation:omp.generation,
 })
 expect(ompWake.wake.text).toContain('Ping from ACP')

 const toAcp=await callTool('message_session',{reply_to:toOmp.message_id,message:'Pong from OMP'},coordEnv(dir,omp))
 expect(toAcp.thread_id).toBe(toOmp.thread_id)
 expect(toAcp.hop).toBe(2)
 const acpWake=await acpStream.nextWake()
 expect(acpWake.type).toBe('wake_coordinator')
 expect(acpWake.wake).toMatchObject({
  pane:acp.pane,
  windowKey:acp.windowKey,
  coordinatorId:acp.id,
  generation:acp.generation,
 })
 expect(acpWake.wake.text).toContain('Pong from OMP')
 expect(acpWake.wake.text).toContain(`omp-tab (omp · claude-sonnet, ${ompCwd})`)
})
