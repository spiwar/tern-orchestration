import {openWindowStream} from './helpers/settled-worker'
import {afterEach,expect,test} from 'bun:test'
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {Broker,type RuntimeFactory} from '../src/broker'
import {buildHandoffPacket,captureGitSnapshot,parseHandoffHeader,quoteSlashCommands,selectHandoffTurns} from '../src/handoff'
import {callTool} from '../src/mcp-server'
import {apc,TspProxy} from '../src/tsp-proxy'
import type {CoordinatorBinding,DispatchRecord,HandoffInput,HandoffTurn} from '../src/types'

let dir:string|undefined,broker:Broker|undefined
const readers:ReadableStreamDefaultReader<string>[]=[]
afterEach(async()=>{
 try{
  await Promise.allSettled(readers.splice(0).map(reader=>reader.cancel()))
 }finally{
  try{await broker?.stop()}finally{
   if(dir)rmSync(dir,{recursive:true,force:true})
   dir=undefined
   broker=undefined
  }
 }
})
function dataDir(){return dir??=mkdtempSync(join(tmpdir(),'orch-handoff-'))}
async function setup(runtimeFactory:RuntimeFactory=()=>({async start(){},async stop(){}}),targetAgents:string|string[]='handoff-test'){
 const data=dataDir(),settingsPath=join(data,'settings.json')
 writeFileSync(settingsPath,JSON.stringify({agents:{custom:(Array.isArray(targetAgents)?targetAgents:[targetAgents]).map(id=>({id,command:process.execPath}))}}))
 broker=new Broker({dataDir:data,settingsPath,quietGraceMs:1,runtimeFactory})
 return broker.start()
}
function request(b:Broker,path:string,payload?:unknown,signal?:AbortSignal){
 return fetch(b.url+path,{method:payload===undefined?'GET':'POST',headers:{authorization:`Bearer ${b.token}`,'content-type':'application/json'},body:payload===undefined?undefined:JSON.stringify(payload),signal})
}
async function subscribe(b:Broker,path:string){
 const response=await request(b,path,undefined,AbortSignal.timeout(6000))
 expect(response.ok).toBe(true)
 const reader=response.body!.pipeThrough(new TextDecoderStream()).getReader()
 readers.push(reader)
 let buffer=''
 const next=async(type:string)=>{
  while(true){
   const end=buffer.indexOf('\n')
   if(end>=0){
    const event=JSON.parse(buffer.slice(0,end))
    buffer=buffer.slice(end+1)
    if(event.type===type)return event
    continue
   }
   const {value,done}=await reader.read()
   if(done)throw new Error(`Stream ended before ${type}`)
   buffer+=value
  }
 }
 await next('snapshot')
 return next
}
function answerLaunch(b:Broker,launch:any,pane='target',windowKey='destination'){
 return request(b,`/api/handoffs/${launch.handoff.id}/launched`,{request_id:launch.requestId,ok:true,target_pane:pane,window_key:windowKey})
}
async function launchHandoff(b:Broker,opts:{
 input:HandoffInput
 source?:CoordinatorBinding
 captures?:{next:(type:string)=>Promise<any>;body:Record<string,unknown>}[]
 launchNext:(type:string)=>Promise<any>
 target?:{pane:string;provider:string;windowKey?:string}
}){
 const pending=b.handoffSession(opts.input,opts.source)
 for(const capture of opts.captures??[]){
  const event=await capture.next('capture_transcript')
  const pane=event.pane??opts.source?.pane??opts.input.pane??'source'
  await request(b,`/api/panes/${encodeURIComponent(pane)}/transcript`,{request_id:event.requestId,...capture.body})
 }
 const launch=await opts.launchNext('launch_handoff')
 const target=opts.target?b.attachCoordinator({pane:opts.target.pane,windowKey:opts.target.windowKey??'destination',provider:opts.target.provider,connection:`to-${opts.target.pane}`,sessionId:`t-${opts.target.pane}`,cwd:dir}):undefined
 await answerLaunch(b,launch,target?.pane??'target',target?.windowKey??'destination')
 const receipt=await pending
 return{launch,receipt,target}
}

test('prioritizes first and latest user, latest assistant and latest tool outcome within a byte budget',()=>{
 const large='🙂'.repeat(4000)
 const turns:HandoffTurn[]=[
  {role:'user',text:`First request ${large} ending`},
  {role:'assistant',text:large},
  {role:'assistant',text:'',tools:[{label:'Latest tool outcome',state:'err',output:large}]},
  {role:'user',text:`Latest request ${large} ending`},
  {role:'assistant',text:`Latest answer ${large} ending`},
 ]
 const selected=selectHandoffTurns(turns,1024),rendered=selected.blocks.join('\n\n')
 expect(selected.blocks.map(block=>block.split('\n')[0])).toEqual(['[User #1]','[Assistant #3]','[User #4]','[Assistant #5]'])
 expect(selected).toMatchObject({turnsIncluded:4,turnsOmitted:1,omittedIndices:[2]})
 expect(rendered).toContain('[err] Latest tool outcome')
 expect(rendered).toContain('[... middle omitted ...]')
 expect(Buffer.byteLength(rendered)).toBeLessThanOrEqual(1024)
})

test('quotes agy slash commands without changing URLs or inserting a second joiner',()=>{
 const safe=quoteSlashCommands('/model\nUse /clear and https://example.com/model')
 expect(safe).toBe('/\u2060model\nUse /\u2060clear and https://example.com/model')
 expect(quoteSlashCommands(safe)).toBe(safe)
})

test('a non-git workspace produces a packet and saved transcript without git state',async()=>{
 const cwd=join(dataDir(),'workspace')
 mkdirSync(cwd)
 const git=await captureGitSnapshot(cwd)
 expect(git).toBeUndefined()
 const packet=buildHandoffPacket({dataDir:dataDir(),cwd,git,handoffId:'h_plain',sourceAgent:'agy',targetAgent:'codex',
  workers:[],transferWorkers:true,rawTurns:[{role:'user',text:'Continue in the plain directory'}]})
 for(const text of [packet.prompt,readFileSync(packet.transcriptPath,'utf8')]){
  expect(text).toContain('Continue in the plain directory')
  expect(text).not.toMatch(/workspace git state/i)
 }
})

test('handoff_session with transfer_workers false launches and leaves active and recent workers at source',async()=>{
 const b=await setup()
 const source=b.attachCoordinator({pane:'source',windowKey:'win',provider:'agy',connection:'from',sessionId:'s',cwd:dir})
 const active=await b.delegate({task:'Still working',cwd:dir},source)
 const recent=await b.delegate({task:'Finished',cwd:dir},source)
 b.reportDone(recent.worker_id,recent.dispatch_id,{outcome:'done',subject:'Finished',summary:'Ready'})
 const next=await subscribe(b,'/window/stream?windowKey=win')
 const pending=callTool('handoff_session',{agent:'handoff-test',transfer_workers:false},{
  TERN_ORCH_BROKER:join(dataDir(),'broker.json'),TERN_PANE:source.pane,TERN_WINDOW_KEY:source.windowKey,TERN_ORCH_CONNECTION:source.connection,
 })
 const capture=await next('capture_transcript')
 await request(b,'/api/panes/source/transcript',{request_id:capture.requestId,turns:[{role:'user',text:'Keep workers here'}],cwd:dir})
 const launch=await next('launch_handoff')
 expect(launch.handoff.prompt).toContain('Keep workers here')
 const target=b.attachCoordinator({pane:'target',windowKey:'destination',provider:'handoff-test',connection:'to',sessionId:'t',cwd:dir})
 expect((await answerLaunch(b,launch,target.pane,target.windowKey)).ok).toBe(true)
 expect(await pending).toMatchObject({launched:true,target_pane:target.pane,workers_transferred:[]})
 expect(b.store.worker(active.worker_id)).toMatchObject({coordinatorId:source.id,status:'running'})
 expect(b.store.worker(recent.worker_id)).toMatchObject({coordinatorId:source.id,status:'done'})
})

test('handoff headers keep the legacy shape and safely encode optional model fields',()=>{
 const legacyFile=join(dataDir(),'handoffs','h_abc.md')
 const legacy=`[Tern Handoff h_abc | from=agy | to=codex | turns=1/2 | omitted=1 | workers=0 | file=${legacyFile}]\n\nNext step:\nContinue`
 expect(parseHandoffHeader(legacy)).toEqual({id:'h_abc',from:'agy',to:'codex',included:1,total:2,omitted:1,workers:0,file:legacyFile})
 const opts={dataDir:dataDir(),cwd:process.cwd(),sourceAgent:'agy',targetAgent:'codex',workers:[],transferWorkers:false}
 const plain=buildHandoffPacket({...opts,handoffId:'h_01',rawTurns:[{role:'user',text:'Continue'}]})
 const plainLine=plain.prompt.split('\n')[0]
 expect(plainLine).toMatch(/^\[Tern Handoff h_01 \| from=agy \| to=codex \| turns=1\/1 \| omitted=0 \| workers=0 \| file=.+\]$/)
 expect(plainLine).not.toContain('source_model')
 expect(plainLine).not.toContain('target_model')
 expect(parseHandoffHeader(plain.prompt)).toEqual({id:'h_01',from:'agy',to:'codex',included:1,total:1,omitted:0,workers:0,file:plain.transcriptPath})
 const sourceModel='openai/gpt|5]\nline',targetModel='account:plan\\模型|]'
 const packet=buildHandoffPacket({...opts,handoffId:'h_02',sourceModel,targetModel,budgetBytes:4000,rawTurns:[{role:'user',text:'Continue '.repeat(1200)}]})
 const line=packet.prompt.split('\n')[0]
 expect(line.split('|')).toHaveLength(9)
 expect(line).not.toContain(sourceModel)
 expect(line).not.toContain(targetModel)
 expect(parseHandoffHeader(packet.prompt)).toMatchObject({id:'h_02',from:'agy',to:'codex',sourceModel,targetModel,file:packet.transcriptPath})
 expect(Buffer.byteLength(packet.prompt)).toBeLessThanOrEqual(4000)
 const targetOnly=buildHandoffPacket({...opts,handoffId:'h_03',targetModel:'m|1',rawTurns:[{role:'user',text:'Continue'}]})
 expect(parseHandoffHeader(targetOnly.prompt)).toMatchObject({targetModel:'m|1'})
 expect(parseHandoffHeader(targetOnly.prompt)?.sourceModel).toBeUndefined()
 const sourceOnly=buildHandoffPacket({...opts,handoffId:'h_04',sourceModel:'s]\n1',rawTurns:[{role:'user',text:'Continue'}]})
 expect(parseHandoffHeader(sourceOnly.prompt)).toMatchObject({sourceModel:'s]\n1'})
 expect(parseHandoffHeader(sourceOnly.prompt)?.targetModel).toBeUndefined()
})

test('deduplicates chained packets and keeps the parent handoff ID',()=>{
 const opts={dataDir:dataDir(),cwd:process.cwd(),sourceAgent:'agy',targetAgent:'codex',workers:[],transferWorkers:true}
 const first=buildHandoffPacket({...opts,handoffId:'h_abc',rawTurns:[{role:'user',text:'Historical request'}],nextStep:'Previous next step'})
 const second=buildHandoffPacket({...opts,handoffId:'h_def',rawTurns:[{role:'user',text:first.prompt},{role:'assistant',text:'Work since the handoff'}]})
 expect(second.parentHandoffId).toBe('h_abc')
 for(const text of [second.prompt,readFileSync(second.transcriptPath,'utf8')]){
  expect(text).toContain('[Prior handoff h_abc')
  expect(text).toContain('Previous next step')
  expect(text).toContain('Work since the handoff')
  expect(text).not.toContain('Historical request')
 }
})

test('persists a full transcript and returns contiguous UTF-8 pages below 6.5 KB',async()=>{
 const b=await setup(),output='🙂\n"\\'.repeat(6000)
 const response=await request(b,'/api/handoff',{agent:'handoff-test',pane:'source',cwd:dir,transcript:[
  {role:'user',text:'Original request'},
  {role:'assistant',text:'<svg>original diagram</svg>',tools:Array.from({length:13},(_,i)=>({label:`Tool ${i+1}`,output:i===0?output:undefined}))},
 ]})
 const receipt=await response.json()
 expect(receipt).toMatchObject({launched:false,total_turns:2,placement:'tab'})
 const full=readFileSync(receipt.transcript_path,'utf8')
 expect(full).toContain('## Full Transcript')
 expect(full).toContain('<svg>original diagram</svg>')
 expect(full).toContain(output.trimEnd().replace(/\n/g,'\n  '))
 expect(full).toContain('Tool 13')
 let offset=0,reconstructed=''
 while(true){
  const page=await callTool('read_handoff',{handoff_id:receipt.handoff_id,offset},{TERN_ORCH_BROKER:join(dir!,'broker.json')})
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(6500)
  expect(page.offset).toBe(offset)
  expect(page.next_offset).toBeGreaterThan(offset)
  expect(page.text).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/)
  reconstructed+=page.text
  if(!page.has_more)break
  offset=page.next_offset
 }
 expect(reconstructed).toBe(full)
})

test('OSC 7 repairs a double-encoded project name, without rewriting existing literal percent names',()=>{
 const root=dataDir(),project=join(root,'Portable Programs','测试 100%')
 mkdirSync(project,{recursive:true})
 const literal=join(root,'Portable%20Programs','测试 100%')
 const proxy=new TspProxy({workers:()=>[],action(){}},()=>{})
 const location=Buffer.from(`\x1b]7;${pathToFileURL(literal).href}\x07`)
 const split=location.indexOf('%2520')+3
 proxy.output(location.subarray(0,split));proxy.output(location.subarray(split))
 expect(proxy.currentCwd).toBe(project)
 mkdirSync(literal,{recursive:true})
 proxy.output(location)
 expect(proxy.currentCwd).toBe(literal)
 proxy.output(Buffer.from(`\x1b]7;${pathToFileURL(project).href}\x1b\\`))
 expect(proxy.currentCwd).toBe(project)
})

test('an encoded source path reaches the handoff packet, saved record and window as the real project folder',async()=>{
 const b=await setup(),root=dataDir(),project=join(root,'Portable Programs','renodx-pr')
 mkdirSync(project,{recursive:true})
 const encoded=join(root,'Portable%20Programs','renodx-pr')
 const tray=await subscribe(b,'/tray/stream?pane=source')
 const window=await subscribe(b,'/window/stream?windowKey=win')
 const pending=request(b,'/api/handoff',{agent:'handoff-test',pane:'source',window_key:'win',cwd:root})
 const capture=await tray('capture_transcript')
 await request(b,'/api/panes/source/transcript',{request_id:capture.requestId,turns:[{role:'user',text:'Review'}],source_agent:'agy',cwd:encoded})
 const launch=await window('launch_handoff')
 await answerLaunch(b,launch)
 const receipt=await (await pending).json() as {handoff_id:string;transcript_path:string}
 expect(launch.handoff.cwd).toBe(project)
 expect(readFileSync(receipt.transcript_path,'utf8')).toContain(`Working directory: ${project}`)
 expect(b.store.handoff(receipt.handoff_id)?.cwd).toBe(project)
 mkdirSync(encoded,{recursive:true})
 const literal=await b.handoffSession({agent:'handoff-test',window_key:'detached',cwd:encoded,transcript:[{role:'user',text:'Literal folder'}]})
 expect(b.store.handoff(literal.handoff_id)?.cwd).toBe(encoded)
})

test('an invalid tray folder falls back to the checked window path while keeping the tray transcript',async()=>{
 const b=await setup(),root=dataDir(),project=join(root,'other folder')
 mkdirSync(project)
 const tray=await subscribe(b,'/tray/stream?pane=source')
 const window=await subscribe(b,'/window/stream?windowKey=win')
 const pending=request(b,'/api/handoff',{agent:'handoff-test',pane:'source',window_key:'win',cwd:root})
 const capture=await tray('capture_transcript')
 await request(b,'/api/panes/source/transcript',{request_id:capture.requestId,turns:[{role:'user',text:'From tray'}],source_agent:'agy',cwd:join(root,'gone')})
 const fallback=await window('capture_transcript')
 await request(b,'/api/panes/source/transcript',{request_id:fallback.requestId,turns:[],cwd:project})
 const launch=await window('launch_handoff')
 expect(launch.handoff.cwd).toBe(project)
 expect(launch.handoff.prompt).toContain('From tray')
 await answerLaunch(b,launch)
 expect((await pending).ok).toBe(true)
})

test('invalid handoff paths never launch in the broker directory or create a packet',async()=>{
 const b=await setup(),root=dataDir()
 await using window=await openWindowStream(b,'win')
 mkdirSync(join(root,'one','two'),{recursive:true})
 for(const cwd of [undefined,'', '.',join(root,'missing'),join(root,'settings.json'),join(root,'one%2ftwo'),join(root,'one%5ctwo'),join(root,'one','%2e%2e'),join(root,'%ff')]){
  const res=await request(b,'/api/handoff',{agent:'handoff-test',pane:'source',window_key:'win',cwd,transcript:[{role:'user',text:'Request'}]})
  expect(res.status).toBe(400)
  expect(await res.text()).toContain('working directory')
 }
 expect(await window.drain()).toEqual([])
 expect(b.store.db.query('SELECT id FROM handoffs').all()).toEqual([])
})

test('a managed launch in a different directory cannot take the source workers',async()=>{
 const b=await setup(),project=join(dataDir(),'project')
 mkdirSync(project)
 const source=b.attachCoordinator({pane:'source',windowKey:'win',provider:'agy',connection:'from',sessionId:'s',cwd:project})
 const w=await b.delegate({task:'Stay in the project',cwd:project},source)
 const window=await subscribe(b,'/window/stream?windowKey=win')
 const pending=b.handoffSession({agent:'handoff-test',cwd:join(project,'gone'),transcript:[{role:'user',text:'Request'}]},source)
 const rejected=Promise.allSettled([pending])
 const launch=await window('launch_handoff')
 expect(launch.handoff.cwd).toBe(project)
 b.attachCoordinator({pane:'target',windowKey:'destination',connection:'to',provider:'handoff-test',sessionId:'t',cwd:dataDir()})
 await answerLaunch(b,launch)
 const [result]=await rejected
 expect(result.status).toBe('rejected')
 if(result.status==='rejected')expect(result.reason.message).toContain('Workers were not transferred')
 expect(b.store.worker(w.worker_id)?.coordinatorId).toBe(source.id)
})

test.each(['managed','hinted'])('native omp capture wins over stale tray text for a %s source',async kind=>{
 const b=await setup(),pane='source',window_key='win',captures:string[]=[]
 let trayModeOnly=false
 const source=kind==='managed'?b.attachCoordinator({pane,windowKey:window_key,provider:'omp',connection:'from',sessionId:'s',cwd:dir}):undefined
 b.traySubs.set(pane,new Set([event=>{
  if(event.type!=='capture_transcript')return
  captures.push('tray')
  trayModeOnly=event.modeOnly===true
  void request(b,'/api/panes/source/transcript',{request_id:event.requestId,source_agent:'omp',cwd:source?dir:undefined,turns:[{role:'user',text:'Stale tray text'}],mode_label:'plan'})
 }]))
 const window=await subscribe(b,'/window/stream?windowKey=win')
 const pending=b.handoffSession({agent:'handoff-test',pane,window_key,source_agent:source?undefined:'omp'},source)
 const capture=await window('capture_transcript')
 captures.push('window')
 await request(b,'/api/panes/source/transcript',{request_id:capture.requestId,source_agent:source?undefined:'omp',cwd:dir,turns:[{role:'user',text:'Native omp history'}]})
 const launch=await window('launch_handoff')
 if(source)b.attachCoordinator({pane:'target',windowKey:'destination',provider:'handoff-test',connection:'to',sessionId:'t',cwd:dir})
 await answerLaunch(b,launch)
 expect((await pending).launched).toBe(true)
 expect(captures).toEqual(['window','tray'])
 expect(trayModeOnly).toBe(true)
 expect(launch.handoff).toMatchObject({mode:'read-only',sourceAgent:'omp',cwd:dir})
 expect(launch.handoff.prompt).toContain('Native omp history')
 expect(launch.handoff.prompt).not.toContain('Stale tray text')
})

test('native omp mode lookup skips the tray when the window is labeled or no tray is connected',async()=>{
 const b=await setup(undefined,['claude'])
 for(const [kind,label,expected] of [['labeled','plan','read-only'],['no-tray',undefined,'auto']] as const){
  const pane=`source-${kind}`,windowKey=`win-${kind}`,trayHits:string[]=[]
  const source=b.attachCoordinator({pane,windowKey,provider:'omp',connection:`from-${kind}`,sessionId:`s-${kind}`,cwd:dir})
  if(kind==='labeled')b.traySubs.set(pane,new Set([event=>{if(event.type==='capture_transcript')trayHits.push('tray')}]))
  const window=await subscribe(b,`/window/stream?windowKey=${windowKey}`)
  const {launch}=await launchHandoff(b,{
   input:{agent:'claude',pane,window_key:windowKey,cwd:dir},
   source,
   captures:[{next:window,body:{turns:[{role:'user',text:'Continue'}],cwd:dir,source_agent:'omp',...(label?{mode_label:label}:{})}}],
   launchNext:window,
   target:{pane:`target-${kind}`,provider:'claude'},
  })
  expect(trayHits).toEqual([])
  expect(launch.handoff.mode).toBe(expected)
 }
})

test.each(['window','tray'] as const)('native omp supplied transcript captures only the plan restriction from the %s',async sourceKind=>{
 const b=await setup(undefined,['claude'])
 const pane=`source-${sourceKind}`,windowKey=`win-${sourceKind}`
 const source=b.attachCoordinator({pane,windowKey,provider:'omp',connection:`from-${sourceKind}`,sessionId:`s-${sourceKind}`,cwd:dir})
 const window=await subscribe(b,`/window/stream?windowKey=${windowKey}`)
 let trayHits=0,trayModeOnly=false
 b.traySubs.set(pane,new Set([event=>{
  if(event.type!=='capture_transcript')return
  trayHits++
  trayModeOnly=event.modeOnly===true
  void request(b,`/api/panes/${pane}/transcript`,{request_id:event.requestId,mode_label:'plan',turns:[{role:'user',text:'Stale tray text'}]})
 }]))
 const pending=b.handoffSession({agent:'claude',pane,window_key:windowKey,cwd:dir,transcript:[{role:'user',text:'Supplied caller text'}]},source)
 const capture=await window('capture_transcript')
 expect(capture.modeOnly).toBe(true)
 await request(b,`/api/panes/${pane}/transcript`,{request_id:capture.requestId,...(sourceKind==='window'?{mode_label:'plan',turns:[{role:'user',text:'Stale window text'}]}:{})})
 const launch=await window('launch_handoff')
 const target=b.attachCoordinator({pane:`target-${sourceKind}`,windowKey:`dest-${sourceKind}`,provider:'claude',connection:`to-${sourceKind}`,sessionId:`t-${sourceKind}`,cwd:dir})
 await answerLaunch(b,launch,target.pane,target.windowKey)
 expect((await pending).launched).toBe(true)
 expect(launch.handoff.mode).toBe('read-only')
 expect(launch.handoff.prompt).toContain('Supplied caller text')
 expect(launch.handoff.prompt).not.toContain('Stale')
 expect(trayHits).toBe(sourceKind==='tray'?1:0)
 if(sourceKind==='tray')expect(trayModeOnly).toBe(true)
})

test('native omp incomplete window capture falls back to the tray transcript',async()=>{
 const b=await setup(undefined,['claude'])
 const source=b.attachCoordinator({pane:'source',windowKey:'win',provider:'omp',connection:'from',sessionId:'s',cwd:dir})
 const tray=await subscribe(b,`/tray/stream?${new URLSearchParams({pane:source.pane,windowKey:source.windowKey,connection:source.connection,generation:String(source.generation)})}`),window=await subscribe(b,'/window/stream?windowKey=win')
 const {launch}=await launchHandoff(b,{
  input:{agent:'claude',pane:source.pane,window_key:source.windowKey,cwd:dir},
  source,
  captures:[
   {next:window,body:{turns:[],cwd:dir,source_agent:'omp'}},
   {next:tray,body:{turns:[{role:'user',text:'From tray'}],cwd:dir,source_agent:'omp'}},
  ],
  launchNext:window,
  target:{pane:'target',provider:'claude'},
 })
 expect(launch.handoff.prompt).toContain('From tray')
 expect(launch.handoff.mode).toBe('auto')
})

test('Vibe handoffs use native approval modes and refuse read-only without a catalog',async()=>{
 const b=await setup(undefined,['vibe','vibe-acp'])
 const source=b.attachCoordinator({pane:'source',windowKey:'win',provider:'codex',connection:'from',sessionId:'s',cwd:dir})
 const input:HandoffInput={agent:'vibe',pane:source.pane,window_key:source.windowKey,cwd:dir,transcript:[{role:'user',text:'Continue'}]}
 await expect(b.handoffSession({...input,mode:'read-only'},source)).rejects.toThrow(/read-only.*vibe/)
 const launchNext=await subscribe(b,'/window/stream?windowKey=win')
 for(const [mode,nativeMode] of [['auto','smart-approve'],['full-access','auto-approve'],['ask','ask'],['accept-edits','accept-edits']] as const){
  const agent=mode==='auto'?'vibe-acp':'vibe'
  const {launch,receipt}=await launchHandoff(b,{input:{...input,agent,mode},source,launchNext,target:{pane:`target-${mode}`,provider:agent}})
  expect(launch.handoff).toMatchObject({mode,nativeMode})
  expect(b.store.handoff(receipt.handoff_id)?.targetMode).toBe(mode)
 }
 b.catalog({agentId:'vibe',models:[],efforts:[],modes:['read-only','auto-approve'],capabilities:{},updatedAt:1})
 await expect(b.handoffSession({...input,mode:'read-only'},source)).rejects.toThrow(/read-only.*vibe/)
 await expect(b.handoffSession({...input,mode:'auto'},source)).rejects.toThrow(/auto.*vibe/)
})

test('custom handoffs preserve advertised IDs without widening Auto',async()=>{
 const b=await setup()
 const agent='handoff-test',nativeMode='https://agentclientprotocol.com/protocol/v1/session-modes#Smart_Approve'
 const source=b.attachCoordinator({pane:'source',windowKey:'win',provider:'codex',connection:'from',sessionId:'s',cwd:dir})
 const input:HandoffInput={agent,pane:source.pane,window_key:source.windowKey,cwd:dir,mode:'auto',transcript:[{role:'user',text:'Continue'}]}
 const catalog={agentId:agent,models:[],efforts:[],modes:['auto-approve'],capabilities:{},updatedAt:1}
 b.catalog(catalog)
 await expect(b.handoffSession(input,source)).rejects.toThrow(/auto.*handoff-test/)
 b.catalog({...catalog,modes:['auto-approve',nativeMode],updatedAt:2})
 const launchNext=await subscribe(b,'/window/stream?windowKey=win')
 const {launch,receipt}=await launchHandoff(b,{input,source,launchNext,target:{pane:'custom',provider:agent}})
 expect(launch.handoff).toMatchObject({mode:'auto',nativeMode})
 expect(b.store.handoff(receipt.handoff_id)?.targetMode).toBe('auto')
})

test('explicit handoff restrictions win over ordinary labels without overriding captured restrictions',async()=>{
 const original=process.env.TERN_OMP_BIN
 process.env.TERN_OMP_BIN=process.execPath
 try{
  const b=await setup(undefined,['claude'])
  for(const [pane,provider,agent,ordinary] of [
   ['acp','codex','omp','Agent'],
   ['omp','omp','claude','Default'],
  ] as const){
   const source=b.attachCoordinator({pane,windowKey:`${pane}-win`,provider,connection:`${pane}-from`,sessionId:`${pane}-s`,cwd:dir})
   const window=await subscribe(b,`/window/stream?windowKey=${source.windowKey}`)
   const capture=provider==='omp'?window:await subscribe(b,`/tray/stream?${new URLSearchParams({pane,windowKey:source.windowKey,connection:source.connection,generation:String(source.generation)})}`)
   for(const [mode,label,expected,suffix] of [
    ['read-only',ordinary,'read-only','readonly'],
    ['ask',ordinary,'ask','ask'],
    ['auto','Plan mode','read-only','auto-plan'],
    ['full-access','Ask','ask','full-ask'],
   ] as const){
    const {launch,receipt}=await launchHandoff(b,{
     input:{agent,pane,window_key:source.windowKey,cwd:dir,mode},
     source,
     captures:[{next:capture,body:{turns:[{role:'user',text:'Continue'}],cwd:dir,source_agent:provider,mode_label:label}}],
     launchNext:window,
     target:{pane:`to-${agent}-${suffix}`,provider:agent},
    })
    expect(launch.handoff.mode).toBe(expected)
    expect(b.store.handoff(receipt.handoff_id)?.targetMode).toBe(expected)
   }
  }
 }finally{
  if(original===undefined)delete process.env.TERN_OMP_BIN
  else process.env.TERN_OMP_BIN=original
 }
})

test('captures ACP history from the tray and launches once in the source window',async()=>{
 const b=await setup(),tray=await subscribe(b,'/tray/stream?pane=source'),window=await subscribe(b,'/window/stream?windowKey=source-window')
 await using other=await openWindowStream(b,'other')
 await request(b,'/api/panes/source/mode',{mode:'read-only'})
 const pending=callTool('handoff_session',{agent:'handoff-test',source_agent:'codex',model:'latest-model',effort:'high',mode:'full-access',placement:'split',next_step:'Verify the launch'},
  {TERN_ORCH_BROKER:join(dir!,'broker.json'),TERN_PANE:'source',TERN_WINDOW_KEY:'source-window'})
 const capture=await tray('capture_transcript')
 await request(b,'/api/panes/source/transcript',{request_id:capture.requestId,turns:[{role:'user',text:'Captured from tray'}],cwd:dir,source_agent:'codex'})
 const launch=await window('launch_handoff')
 expect(launch.handoff).toMatchObject({agent:'handoff-test',model:'latest-model',effort:'high',mode:'read-only',placement:'split',cwd:dir})
 expect(parseHandoffHeader(launch.handoff.prompt)).toMatchObject({from:'codex',to:'handoff-test'})
 expect(launch.handoff.prompt).toContain('Captured from tray')
 expect(launch.handoff.prompt).toContain('Next step:\nVerify the launch')
 await answerLaunch(b,launch)
 const receipt=await pending
 expect(receipt).toMatchObject({launched:true,target_pane:'target',turns_included:1})
 expect((await other.drain()).filter(event=>event.type==='launch_handoff'||event.type==='capture_transcript')).toEqual([])
 expect(b.store.handoff(receipt.handoff_id)).toMatchObject({sourceAgent:'codex',targetWindowKey:'destination',targetMode:'read-only'})
 const delegated=await b.delegate({task:'Inherit the transferred mode',pane:'target'})
 expect(b.store.worker(delegated.worker_id)?.mode).toBe('read-only')
 const unrelated=await request(b,'/api/handoff',{agent:'handoff-test',pane:'missing',window_key:'missing',cwd:dir})
 expect(await unrelated.json()).toMatchObject({launched:false})
 expect((await other.drain()).filter(event=>event.type==='launch_handoff'||event.type==='capture_transcript')).toEqual([])
})

test('native omp handoff uses the verified source and defaults ordinary mode to auto',async()=>{
 const b=await setup(undefined,['claude'])
 const source=b.attachCoordinator({pane:'source',windowKey:'win',provider:'omp',connection:'from',sessionId:'s',cwd:dir})
 const window=await subscribe(b,'/window/stream?windowKey=win')
 const {launch,receipt,target}=await launchHandoff(b,{
  input:{agent:'claude',pane:source.pane,window_key:source.windowKey,cwd:dir},
  source,
  captures:[{next:window,body:{turns:[{role:'user',text:'Continue'}],cwd:dir,source_agent:'codex'}}],
  launchNext:window,
  target:{pane:'target',provider:'claude'},
 })
 expect(launch.handoff).toMatchObject({mode:'auto',sourceAgent:'omp'})
 expect(b.store.handoff(receipt.handoff_id)?.targetMode).toBe('auto')
 expect(b.paneModes.get('target')).toBe('auto')
 expect(b.coordinators.modeOf(target!.id)).toBe('auto')
})

test('AGY Default and Ask labels drive ACP to native omp launch mode',async()=>{
 const original=process.env.TERN_OMP_BIN
 process.env.TERN_OMP_BIN=process.execPath
 try{
  const b=await setup()
  await request(b,'/api/panes/source/mode',{mode:'ask'})
  const tray=await subscribe(b,'/tray/stream?pane=source'),window=await subscribe(b,'/window/stream?windowKey=win')
  const run=(label:string)=>launchHandoff(b,{
   input:{agent:'omp',pane:'source',window_key:'win',cwd:dir},
   captures:[{next:tray,body:{turns:[{role:'user',text:label}],cwd:dir,source_agent:'agy',mode_label:label}}],
   launchNext:window,
  })
  const ordinary=await run('Default')
  expect(ordinary.launch.handoff).not.toHaveProperty('mode')
  expect(ordinary.launch.handoff.sourceAgent).toBe('agy')
  expect(b.store.handoff(ordinary.receipt.handoff_id)?.targetMode).toBeUndefined()
  expect(b.paneModes.has('target')).toBe(false)
  const ask=await run('Ask')
  expect(ask.launch.handoff).toMatchObject({mode:'ask',sourceAgent:'agy'})
  expect(b.store.handoff(ask.receipt.handoff_id)?.targetMode).toBe('ask')
  expect(b.paneModes.has('target')).toBe(false)
 }finally{
  if(original===undefined)delete process.env.TERN_OMP_BIN
  else process.env.TERN_OMP_BIN=original
 }
})

test('ACP to native omp omits ordinary launch mode and preserves explicit restrictions',async()=>{
 const original=process.env.TERN_OMP_BIN
 process.env.TERN_OMP_BIN=process.execPath
 try{
  const b=await setup()
  const source=b.attachCoordinator({pane:'source',windowKey:'win',provider:'codex',connection:'from',sessionId:'s',cwd:dir})
  const window=await subscribe(b,'/window/stream?windowKey=win')
  for(const [mode,pane,expected] of [
   ['auto','target-auto',undefined],['full-access','target-full',undefined],['ask','target-ask','ask'],
   ['read-only','target-readonly','read-only'],['accept-edits','target-edits','accept-edits'],['agent','target-agent','ask'],
  ] as const){
   const {launch,receipt,target}=await launchHandoff(b,{
    input:{agent:'omp',pane:source.pane,window_key:source.windowKey,cwd:dir,transcript:[{role:'user',text:'Continue'}],mode},
    source,
    launchNext:window,
    target:{pane,provider:'omp'},
   })
   expect(launch.handoff.sourceAgent).toBe('codex')
   if(expected===undefined)expect(launch.handoff).not.toHaveProperty('mode')
   else expect(launch.handoff.mode).toBe(expected)
   expect(b.store.handoff(receipt.handoff_id)?.targetMode).toBe(expected)
   expect(b.paneModes.has(pane)).toBe(false)
   expect(b.coordinators.modeOf(target!.id)).toBeUndefined()
  }
 }finally{
  if(original===undefined)delete process.env.TERN_OMP_BIN
  else process.env.TERN_OMP_BIN=original
 }
})

test('capture mode labels override stale ACP metadata and preserve the first valid label across fallback',async()=>{
 const original=process.env.TERN_OMP_BIN
 process.env.TERN_OMP_BIN=process.execPath
 try{
  const b=await setup()
  await request(b,'/api/panes/source/mode',{mode:'auto'})
  const tray=await subscribe(b,'/tray/stream?pane=source')
  const window=await subscribe(b,'/window/stream?windowKey=win')
  const run=(firstLabel:string,secondLabel:string,firstCwd:string,secondTurns:HandoffTurn[])=>launchHandoff(b,{
   input:{agent:'omp',pane:'source',window_key:'win',cwd:dir},
   captures:[
    {next:tray,body:{turns:[{role:'user',text:'From tray'}],source_agent:'codex',cwd:firstCwd,mode_label:firstLabel}},
    {next:window,body:{turns:secondTurns,cwd:dir,mode_label:secondLabel}},
   ],
   launchNext:window,
  })
  const firstValid=await run('Plan mode','Agent',join(dir!,'gone'),[])
  expect(firstValid.launch.handoff).toMatchObject({mode:'read-only',sourceAgent:'codex'})
  expect(b.store.handoff(firstValid.receipt.handoff_id)?.targetMode).toBe('read-only')
  expect(b.paneModes.has('target')).toBe(false)
  const skipInvalid=await run('   ','Plan mode',join(dir!,'gone'),[])
  expect(skipInvalid.launch.handoff.mode).toBe('read-only')
  expect(b.store.handoff(skipInvalid.receipt.handoff_id)?.targetMode).toBe('read-only')
  expect(b.paneModes.has('target')).toBe(false)
  await request(b,'/api/panes/source/mode',{mode:'read-only'})
  const stale=await run('Agent','Agent',join(dir!,'gone'),[{role:'user',text:'From tray'}])
  expect(stale.launch.handoff).not.toHaveProperty('mode')
  expect(b.store.handoff(stale.receipt.handoff_id)?.targetMode).toBeUndefined()
  expect(b.paneModes.has('target')).toBe(false)
 }finally{
  if(original===undefined)delete process.env.TERN_OMP_BIN
  else process.env.TERN_OMP_BIN=original
 }
})

test('ACP to ACP handoff preserves the source mode and falls back to ask',async()=>{
 const b=await setup(undefined,['claude'])
 const source=b.sessions.attach({pane:'source',windowKey:'win',provider:'codex',connection:'from',sessionId:'s',cwd:dir,mode:'accept-edits'})
 const window=await subscribe(b,'/window/stream?windowKey=win')
 const first=await launchHandoff(b,{
  input:{agent:'claude',pane:source.pane,window_key:source.windowKey,cwd:dir,transcript:[{role:'user',text:'Continue'}]},
  source,
  launchNext:window,
  target:{pane:'target',provider:'claude'},
 })
 expect(first.launch.handoff.mode).toBe('accept-edits')
 expect(b.store.handoff(first.receipt.handoff_id)?.targetMode).toBe('accept-edits')
 expect(b.paneModes.get('target')).toBe('accept-edits')
 expect(b.coordinators.modeOf(first.target!.id)).toBe('accept-edits')
 const source2=b.sessions.attach({pane:'source2',windowKey:'win2',provider:'agy',connection:'from2',sessionId:'s2',cwd:dir})
 const window2=await subscribe(b,'/window/stream?windowKey=win2')
 const second=await launchHandoff(b,{
  input:{agent:'claude',pane:source2.pane,window_key:source2.windowKey,cwd:dir,transcript:[{role:'user',text:'Continue'}]},
  source:source2,
  launchNext:window2,
  target:{pane:'target2',provider:'claude'},
 })
 expect(second.launch.handoff.mode).toBe('ask')
 expect(b.store.handoff(second.receipt.handoff_id)?.targetMode).toBe('ask')
 expect(b.paneModes.get('target2')).toBe('ask')
 expect(b.coordinators.modeOf(second.target!.id)).toBe('ask')
})

test('falls back to the window transcript, transfers live workers and reroutes wakes and permission requests',async()=>{
 const b=await setup(),source=await subscribe(b,'/window/stream?windowKey=origin'),target=await subscribe(b,'/window/stream?windowKey=destination')
 const sourceTray=await subscribe(b,'/tray/stream?pane=source'),targetTray=await subscribe(b,'/tray/stream?pane=target')
 const pane='source',window_key='origin'
 const settled=await b.delegate({task:'settled',pane,window_key,agent:'handoff-test',model:'settled-model'})
 b.reportDone(settled.worker_id,settled.dispatch_id,{outcome:'done',subject:'Complete',summary:'Ready for review'})
 const staleWake=b.store.pendingWakes(window_key)[0]
 const running=await b.delegate({task:'running',pane,window_key})
 const staleWorker=b.store.worker(running.worker_id)!,dispatch=b.store.dispatch(running.dispatch_id)!
 const pending=request(b,'/api/handoff',{agent:'handoff-test',pane,window_key})
 const empty=await sourceTray('capture_transcript')
 await request(b,'/api/panes/source/transcript',{request_id:empty.requestId,turns:[]})
 const capture=await source('capture_transcript')
 expect(capture.pane).toBe(pane)
 await request(b,'/api/panes/source/transcript',{request_id:capture.requestId,turns:[{role:'user',text:'Native transcript'}],cwd:dir,source_agent:'omp'})
 const launch=await source('launch_handoff')
 expect(launch.handoff.prompt).toContain('Native transcript')
 expect(parseHandoffHeader(launch.handoff.prompt)).toMatchObject({from:'omp',workers:2})
 await answerLaunch(b,launch)
 const receipt=await (await pending).json()
 expect(receipt.workers_transferred.sort()).toEqual([settled.worker_id,running.worker_id].sort())
 expect((await sourceTray('update')).workers).toEqual([])
 expect((await targetTray('update')).workers).toHaveLength(2)
 expect((await source('cancel_wake')).wake).toEqual({id:staleWake.id,pane:'source'})
 expect((await target('wake_coordinator')).wake).toMatchObject({id:staleWake.id,pane:'target',windowKey:'destination'})
 b.windowEvent({kind:'wake_delivered',ev:{wake_ids:[staleWake.id],pane:'source'},windowKey:'origin'})
 expect(b.store.pendingWakes('destination')).toHaveLength(1)

 const permission=b.permission(staleWorker,dispatch,{params:{toolCall:{title:'Review file'},options:[{optionId:'allow',name:'Allow',kind:'allow_once'}]}})
 const question=(await target('wake_coordinator')).wake
 expect(question).toMatchObject({workerId:running.worker_id,pane:'target',windowKey:'destination'})
 expect(question.text).toContain('Permission requested: Review file')
 b.replyToWorker(question.text.match(/reply_to_worker\("([^"]+)"/)![1],'allow')
 expect(await permission).toEqual({outcome:{outcome:'selected',optionId:'allow'}})
 b.promptDone(staleWorker,dispatch,'Finished after handoff')
 expect((await target('wake_coordinator')).wake).toMatchObject({workerId:running.worker_id,pane:'target',windowKey:'destination'})
 expect(b.store.worker(running.worker_id)).toMatchObject({status:'done',pane:'target',windowKey:'destination'})
 expect(b.store.pendingWakes('origin')).toEqual([])
})

test('managed handoff merges workers into the launched session and routes later turns only there',async()=>{
 type Turn={dispatch:DispatchRecord;release:()=>void}
 const turns=new Map<string,Turn[]>(),targetAgent='codex'
 const followupTurn=Promise.withResolvers<DispatchRecord>()
 const b=await setup(worker=>{
  const history:Turn[]=[]
  turns.set(worker.id,history)
  return{
   start(dispatch){
    const {promise,resolve}=Promise.withResolvers<void>()
    history.push({dispatch,release:resolve})
    if(dispatch.followUpOf)followupTurn.resolve(dispatch)
    return promise
   },
   async stop(){for(const turn of history)turn.release()},
  }
 },targetAgent)
 const attach=async(pane:string,windowKey:string,connection:string,provider:string,sessionId?:string):Promise<CoordinatorBinding>=>{
  const response=await request(b,'/api/coordinators/attach',{pane,windowKey,connection,provider,sessionId,cwd:dir})
  expect(response.ok).toBe(true)
  return response.json()
 }
 const source=await attach('managed-source','origin',crypto.randomUUID(),'agy','source-chat')
 const sourceWindow=await subscribe(b,`/window/stream?windowKey=${source.windowKey}`)
 const targetWindow=await subscribe(b,'/window/stream?windowKey=destination')
 const sourceTray=await subscribe(b,`/tray/stream?${new URLSearchParams({pane:source.pane,windowKey:source.windowKey,connection:source.connection,generation:String(source.generation)})}`)
 const brokerPath=join(dir!,'broker.json')
 const env=({pane,windowKey,connection}:CoordinatorBinding)=>({TERN_ORCH_BROKER:brokerPath,TERN_PANE:pane,TERN_WINDOW_KEY:windowKey,TERN_ORCH_CONNECTION:connection})
 const delegate=(binding:CoordinatorBinding,task:string)=>callTool('delegate_task',{task,agent:'agy',cwd:dir},env(binding))
 const report=async(worker_id:string,dispatch_id:string,summary:string)=>{
  expect(await callTool('report_done',{dispatch_id,outcome:'done',subject:'Complete',summary},{TERN_ORCH_BROKER:brokerPath,TERN_ORCH_WORKER_ID:worker_id})).toMatchObject({ok:true})
  turns.get(worker_id)!.find(turn=>turn.dispatch.id===dispatch_id)!.release()
 }
 const listed=async(binding:CoordinatorBinding)=>(await callTool('list_agents',{agent:'agy'},env(binding))).workers.map((worker:{id:string})=>worker.id).sort()

 const settled=await delegate(source,'Review complete'),moved=await delegate(source,'Review still in progress')
 await report(settled.worker_id,settled.dispatch_id,'Completed before handoff')
 const oldWake=(await sourceWindow('wake_coordinator')).wake
 expect(oldWake).toMatchObject({workerId:settled.worker_id,coordinatorId:source.id,generation:source.generation})

 const pending=callTool('handoff_session',{agent:targetAgent,next_step:'Complete the remaining review'},env(source))
 void pending.catch(()=>{})
 const capture=await sourceTray('capture_transcript')
 expect((await request(b,`/api/panes/${source.pane}/transcript`,{request_id:capture.requestId,turns:[{role:'user',text:'Review this change'}],cwd:dir,source_agent:'agy'})).ok).toBe(true)
 const launch=await sourceWindow('launch_handoff')
 expect(launch.handoff.prompt).toContain('Review this change')
 const target=await attach('managed-target','destination',crypto.randomUUID(),targetAgent)
 const existing=await delegate(target,'Work already in the destination')
 expect(await listed(target)).toEqual([existing.worker_id])
 expect((await answerLaunch(b,launch,target.pane,target.windowKey)).ok).toBe(true)
 const receipt=await pending
 expect(receipt).toMatchObject({launched:true,target_pane:target.pane})
 expect(receipt.workers_transferred.sort()).toEqual([settled.worker_id,moved.worker_id].sort())
 expect((await sourceWindow('cancel_wake')).wake).toMatchObject({id:oldWake.id,pane:source.pane})
 const movedWake=(await targetWindow('wake_coordinator')).wake
 expect(movedWake).toMatchObject({id:oldWake.id,pane:target.pane,coordinatorId:target.id,generation:target.generation})

 const verified=await attach(target.pane,target.windowKey,target.connection,targetAgent,'launched-chat')
 expect(verified).toMatchObject({id:target.id,sessionId:'launched-chat'})
 const replay=(await targetWindow('wake_coordinator')).wake
 expect(replay).toMatchObject({id:oldWake.id,pane:verified.pane,coordinatorId:verified.id,generation:verified.generation})
 expect(await listed(verified)).toEqual([settled.worker_id,moved.worker_id,existing.worker_id].sort())
 expect(await listed(source)).toEqual([])
 await expect(callTool('read_worker',{worker_id:settled.worker_id},env(source))).rejects.toThrow()
 await expect(callTool('send_to_worker',{worker_id:moved.worker_id,task:'Late source update'},env(source))).rejects.toThrow()

 const followup=await callTool('send_to_worker',{worker_id:moved.worker_id,task:'Review the next revision'},env(verified))
 expect(followup).toMatchObject({delivery:'queued',queued_count:1})
 await report(moved.worker_id,moved.dispatch_id,'First review completed after transfer')
 const next=await followupTurn.promise
 expect(next).toMatchObject({workerId:moved.worker_id,task:'Review the next revision',followUpOf:moved.dispatch_id})
 await report(moved.worker_id,next.id,'Next revision reviewed in the destination')
 expect((await targetWindow('wake_coordinator')).wake).toMatchObject({workerId:moved.worker_id,pane:verified.pane,coordinatorId:verified.id,generation:verified.generation,text:expect.stringContaining('Next revision reviewed')})
 expect(await callTool('read_worker',{worker_id:moved.worker_id},env(verified))).toMatchObject({summary:'Next revision reviewed in the destination'})
 const sourceOnly=await delegate(source,'Work started after handoff')
 await report(sourceOnly.worker_id,sourceOnly.dispatch_id,'Original conversation only')
 expect((await sourceWindow('wake_coordinator')).wake).toMatchObject({workerId:sourceOnly.worker_id,pane:source.pane,coordinatorId:source.id})
},8000)

test('captures chronological TSP text and tools and substitutes a collapsed handoff card',()=>{
 const opts={dataDir:dataDir(),cwd:process.cwd(),sourceAgent:'agy',targetAgent:'codex',workers:[],transferWorkers:false}
 const packet=buildHandoffPacket({...opts,handoffId:'h_abc',rawTurns:[{role:'user',text:'Historical request\n\nNext step:\nPart of history'}],nextStep:'Implement the follow-up'})
 const injected:string[]=[]
 const p=new TspProxy({workers:()=>[],action:()=>{}},chunk=>{if(chunk.startsWith('\x1b_tsp;f;'))injected.push(chunk)})
 const frame=(s:number,ops:any[])=>JSON.parse(p.output(Buffer.from(apc('f',{sf:'acp',s,ops}))).toString().slice(8,-2)).ops
 const md=(id:string,text:string)=>({id,k:'md',p:{text}})
 const ops=frame(1,[
  ['add','news','main',null,{id:'news',k:'card',p:{role:'omp.changelog'},c:[
   {id:'group',k:'section',c:[md('items',packet.prompt)]}
  ]}],
  ['add','answer','main',null,{...md('answer','Continuing now'),p:{text:'Continuing now',chatPart:'reply'}}],
  ['add','root','main','answer',{id:'root',k:'card',p:{chatPart:'prompt'},c:[md('prompt',packet.prompt)]}],
  ['add','tool','main',null,{id:'tool',k:'tool',p:{title:'Read',target:'example.ts',status:'failed'},c:[md('tool-output','Read failed')]}],
 ])
 expect(ops).not.toContainEqual(['set','news',expect.objectContaining({hidden:true})])
 const updates=frame(2,[
  ['text','items','replace','Worker w_abc done: release notes'],
  ['add','nested','answer',null,{id:'nested',k:'card',p:{role:'omp.changelog'},c:[md('body','Changes')]}],
  ['add','late','main',null,{id:'late',k:'card',c:[md('late.body',packet.prompt)]}],
  ['set','late',{role:'omp.changelog'}],
 ])
 expect(updates.some((op:any[])=>op[0]==='add'&&op[1].startsWith('orch.receipt.'))).toBe(false)
 expect(updates).not.toContainEqual(['set','late',expect.objectContaining({hidden:true})])
 expect(ops).toContainEqual(['set','root',{hidden:true,chatPart:'notice'}])
 const card=ops.find((op:any[])=>op[0]==='add'&&op[1]==='orch.handoff.root')?.[4]
 expect(card).toMatchObject({k:'col',p:{role:'orch.row',chatPart:'prompt',hidden:false}})
 expect(card.c.map((n:any)=>n.id)).toEqual([card.id+'.head'])
 const head=card.c[0]
 expect(head).toMatchObject({k:'row',p:{role:'orch.line',actions:{click:'orch.handoff.toggle='+card.id}}})
 expect(head.c.find((n:any)=>n.id===card.id+'.preview')?.p).toMatchObject({role:'orch.preview',text:'Implement the follow-up'})
 injected.splice(0)
 p.input(Buffer.from(apc('e',{sf:'acp',ev:'action',id:head.id,act:`orch.handoff.toggle=${card.id}`})))
 const toggled=injected.splice(0).flatMap(frame=>JSON.parse(Buffer.from(frame).toString().slice(8,-2)).ops)
 expect(toggled).toContainEqual(['set',card.id,{role:'orch.row.open'}])
 expect(toggled).toContainEqual(['del',card.id+'.preview'])
 expect(toggled.find((op:any[])=>op[0]==='add'&&op[1]===card.id+'.next')?.[4].p).toMatchObject({role:'orch.handoff.next',text:'Implement the follow-up'})
 const chips=toggled.find((op:any[])=>op[0]==='add'&&op[1]===card.id+'.chips')?.[4]
 const context=chips?.c?.find((n:any)=>n.id===card.id+'.context')
 expect(context?.p).toMatchObject({role:'orch.handoff.context',head:'Handoff context',collapsible:true,collapsed:true})
 expect(context?.c?.[0]).toMatchObject({id:card.id+'.full',p:{text:packet.prompt}})
 expect(toggled).toContainEqual(['set','root',{hidden:true,chatPart:'notice'}])
 expect(p.captureTranscript()).toEqual([
  {role:'user',text:packet.prompt,tools:undefined},
  {role:'assistant',text:'Continuing now',tools:[{label:'Read',state:'err',target:'example.ts',output:'Read failed'}]},
 ])
})

test('handoff headers propagate the source binding, pane model fallback and canonical target model',async()=>{
 const b=await setup(),canonical='provider:canonical-model'
 b.catalog({agentId:'handoff-test',models:[{id:canonical,name:'Canonical'}],efforts:[],modes:[],capabilities:{},updatedAt:1})
 const source=b.attachCoordinator({pane:'source',windowKey:'win',provider:'agy',connection:'from',sessionId:'s',cwd:dir,model:'binding-model'})
 b.paneModels.set('source','pane-model')
 const next=await subscribe(b,'/window/stream?windowKey=win')
 const pending=b.handoffSession({agent:'handoff-test',pane:source.pane,window_key:source.windowKey,cwd:dir,model:'canonical',transcript:[{role:'user',text:'Continue'}]},source)
 const launch=await next('launch_handoff')
 expect(launch.handoff.model).toBe(canonical)
 expect(parseHandoffHeader(launch.handoff.prompt)).toMatchObject({from:'agy',to:'handoff-test',sourceModel:'binding-model',targetModel:canonical})
 const target=b.attachCoordinator({pane:'target',windowKey:'destination',provider:'handoff-test',connection:'to',sessionId:'t',cwd:dir})
 await answerLaunch(b,launch,target.pane,target.windowKey)
 expect(await pending).toMatchObject({launched:true,model:canonical})
 b.paneModels.set('legacy-source','pane-model')
 const legacyNext=await subscribe(b,'/window/stream?windowKey=legacy-win')
 const legacyPending=b.handoffSession({agent:'handoff-test',pane:'legacy-source',window_key:'legacy-win',cwd:dir,transcript:[{role:'user',text:'Legacy'}]})
 const legacyLaunch=await legacyNext('launch_handoff')
 expect(parseHandoffHeader(legacyLaunch.handoff.prompt)).toMatchObject({sourceModel:'pane-model'})
 expect(parseHandoffHeader(legacyLaunch.handoff.prompt)?.targetModel).toBeUndefined()
 expect(legacyLaunch.handoff.prompt.split('\n')[0]).not.toContain('target_model=')
 await answerLaunch(b,legacyLaunch,'legacy-target','legacy-dest')
 expect(await legacyPending).toMatchObject({launched:true})
})

test('ZCode handoff uses the provider-qualified model and does not inherit unrestricted defaults',async()=>{
 const b=await setup(undefined,'zcode')
 const model='account:plan\\GLM-5.4'
 b.catalog({agentId:'zcode',models:[{id:model,name:'GLM-5.4'}],efforts:['low','high','max'],modes:[],capabilities:{},updatedAt:1})
 const options=await (await request(b,'/api/handoff/options?agent=zcode')).json()
 expect(options).toMatchObject({recent_models:[{model,name:'GLM-5.4'}],efforts:['low','high','max']})
 const receipt=await b.handoffSession({agent:'zcode',model:'GLM-5.4',cwd:dataDir(),transcript:[{role:'user',text:'Continue'}]})
 expect(receipt.model).toBe(model)
 expect(b.store.handoff(receipt.handoff_id)).toMatchObject({targetMode:'ask',targetModel:model})
})

test('managed widget picker validates the window and generation and scopes recent models',async()=>{
 const b=await setup()
 const source=b.attachCoordinator({pane:'source',windowKey:'win',provider:'agy',connection:'from',sessionId:'s',cwd:dir})
 const other=b.attachCoordinator({pane:'other',windowKey:'win',provider:'agy',connection:'other',sessionId:'t',cwd:dir})
 for(const owner of [source,other,undefined]){
  await b.delegate({task:'inspect',agent:'handoff-test',model:owner?.pane??'legacy',cwd:dir},owner)
 }
 const options=(windowKey:string,generation:number)=>fetch(b.url+'/api/handoff/options?agent=handoff-test&window_key='+windowKey,{
  headers:{authorization:`Bearer ${b.token}`,'x-tern-widget':'1','x-tern-pane':source.pane,'x-tern-generation':String(generation)},
 })
 expect((await options('wrong',source.generation)).status).toBe(409)
 expect((await options('win',other.generation)).status).toBe(409)
 expect((await (await options('win',source.generation)).json()).recent_models).toEqual([{agent:'handoff-test',model:'source'}])
})

test('a failed launch can retry the same request and successful omp launch leaves mode unseeded',async()=>{
 const original=process.env.TERN_OMP_BIN
 process.env.TERN_OMP_BIN=process.execPath
 try{
  const b=await setup(),window=await subscribe(b,'/window/stream?windowKey=win')
  const input={agent:'omp',pane:'source',window_key:'win',cwd:dir,mode:'full-access',client_request_id:'retry',transcript:[{role:'user',text:'Continue'}]}
  const attempt=request(b,'/api/handoff',input)
  const failed=await window('launch_handoff')
  await request(b,`/api/handoffs/${failed.requestId}/launched`,{request_id:failed.requestId,ok:false,error:'launch failed'})
  expect((await attempt).ok).toBe(false)
  const retry=request(b,'/api/handoff',input)
  const launch=await window('launch_handoff')
  await answerLaunch(b,launch)
  const receipt=await (await retry).json()
  expect(receipt).toMatchObject({launched:true,target_pane:'target'})
  expect(b.paneModes.has('target')).toBe(false)
  expect(await (await request(b,'/api/handoff',input)).json()).toEqual(receipt)
 }finally{
  if(original===undefined)delete process.env.TERN_OMP_BIN
  else process.env.TERN_OMP_BIN=original
 }
})

test('handoff rejects ambiguous catalog names and accepts exact IDs',async()=>{
 const b=await setup(),agent='handoff-test'
 b.catalog({agentId:agent,models:[{id:'one',name:'Shared'},{id:'two',name:'Shared'}],efforts:[],modes:[],capabilities:{},updatedAt:1})
 const ambiguous=await request(b,'/api/handoff',{agent,cwd:dir,model:'shared'})
 expect(ambiguous.status).toBe(400)
 expect(await ambiguous.text()).toContain('Ambiguous model')
 expect(await (await request(b,'/api/handoff',{agent,cwd:dir,model:'two'})).json()).toMatchObject({model:'two'})
})

test('handoff options remember recent models and their efforts across handoffs and workers',async()=>{
 const b=await setup()
 await b.delegate({task:'inspect',agent:'handoff-test',model:'worker-model',effort:'medium'})
 await b.delegate({task:'inspect',agent:'codex',model:'codex-model',effort:'minimal'})
 for(const effort of ['low','high']){
  const r=await request(b,'/api/handoff',{agent:'handoff-test',cwd:dir,model:'handoff-model',effort})
  expect(r.ok).toBe(true)
 }
 const options=await (await request(b,'/api/handoff/options?agent=HANDOFF-TEST')).json()
 expect(options.recent_models).toEqual([
  {agent:'handoff-test',model:'handoff-model',effort:'high'},
  {agent:'handoff-test',model:'worker-model',effort:'medium'},
 ])
 const codex=await (await request(b,'/api/handoff/options?agent=codex')).json()
 expect(codex.efforts).toEqual(expect.arrayContaining(['xhigh','high','medium','low','minimal']))
 expect(Object.fromEntries(codex.agents.map(({id,icon}:{id:string;icon:string})=>[id,icon]))).toMatchObject({
  omp:'app-omp',codex:'provider:openai',claude:'provider:anthropic',copilot:'provider:github-copilot',
  agy:'provider:google-antigravity','handoff-test':'provider:handoff-test'
 })
})

test('2PC handoff persists prepared -> launching -> verified -> committed -> delivered in strict order',async()=>{
 const b=await setup()
 const source=b.sessions.attach({pane:'pane-2pc-src',windowKey:'win-2pc',connection:'conn-2pc-src',provider:'codex',sessionId:'sess-2pc-src',cwd:dir})
 const {worker_id}=await b.delegate({task:'2pc worker',pane:source.pane,window_key:source.windowKey,cwd:dir},source)
 const wake=b.store.wake({pane:source.pane,windowKey:source.windowKey,workerId:worker_id,kind:'wake_coordinator',text:'2pc pending mail'})
 const transitions:Array<{state:string;owner:string|undefined;transferred:string[]}>=[]
 const originalCreate=b.store.createHandoff.bind(b.store)
 b.store.createHandoff=(record)=>{
  const saved=originalCreate(record)
  transitions.push({state:saved.state??'',owner:b.store.worker(worker_id)?.coordinatorId,transferred:saved.workersTransferred})
  return saved
 }
 const originalUpdate=b.store.updateHandoffState.bind(b.store)
 b.store.updateHandoffState=(id,state,patch)=>{
  const saved=originalUpdate(id,state,patch)
  transitions.push({state,owner:b.store.worker(worker_id)?.coordinatorId,transferred:saved?.workersTransferred??[]})
  return saved
 }

 const next=await subscribe(b,'/window/stream?windowKey=win-2pc')
 const handoffPromise=fetch(b.url+'/api/handoff',{
  method:'POST',
  headers:{authorization:`Bearer ${b.token}`,'content-type':'application/json','x-tern-pane':source.pane,'x-tern-connection':source.connection,'x-tern-generation':String(source.generation)},
  body:JSON.stringify({agent:'handoff-test',pane:source.pane,window_key:source.windowKey,cwd:dir,transcript:[{role:'user',text:'continue'}]}),
 })
 const launch=await next('launch_handoff')
 expect((await request(b,`/api/handoffs/${launch.requestId}/launched`,{
  request_id:launch.requestId,ok:true,target_pane:'pane-2pc-dst',window_key:'win-2pc',target_connection:'conn-2pc-dst',
 })).ok).toBe(true)
 const target=b.sessions.attach({pane:'pane-2pc-dst',windowKey:'win-2pc',connection:'conn-2pc-dst',provider:'handoff-test',sessionId:'sess-2pc-dst',cwd:dir})
 const res=await handoffPromise
 expect(res.ok).toBe(true)
 const body=await res.json() as {handoff_id:string;workers_transferred:string[]}
 expect(body.workers_transferred).toEqual([worker_id])
 expect(transitions.map(t=>t.state)).toEqual(['prepared','launching','verified','committed','delivered'])
 expect(transitions[2]).toEqual({state:'verified',owner:source.id,transferred:[]})
 expect(transitions[3]).toEqual({state:'committed',owner:target.id,transferred:[worker_id]})
 expect(b.store.handoff(body.handoff_id)).toMatchObject({
  id:body.handoff_id,state:'delivered',error:undefined,targetPane:target.pane,targetCoordinatorId:target.id,workersTransferred:[worker_id],
 })
 expect(b.store.pendingWakesForCoordinator(target.id)).toMatchObject([{id:wake.id,pane:target.pane}])
 expect(b.store.pendingWakesForCoordinator(source.id)).toEqual([])
})

test('2PC handoff isolates launch failure and verification failure with failed state and zero worker or wake transfers',async()=>{
 const b=await setup()
 const source=b.sessions.attach({pane:'pane-fail-src',windowKey:'win-fail',connection:'conn-fail-src',provider:'codex',sessionId:'sess-fail-src',cwd:dir})
 const {worker_id}=await b.delegate({task:'must stay put',pane:source.pane,window_key:source.windowKey,cwd:dir},source)
 const wake=b.store.wake({pane:source.pane,windowKey:source.windowKey,workerId:worker_id,kind:'wake_coordinator',text:'must remain with source'})
 const next=await subscribe(b,'/window/stream?windowKey=win-fail')
 const headers={authorization:`Bearer ${b.token}`,'content-type':'application/json','x-tern-pane':source.pane,'x-tern-connection':source.connection,'x-tern-generation':String(source.generation)}

 const launchFailPromise=fetch(b.url+'/api/handoff',{
  method:'POST',headers,
  body:JSON.stringify({agent:'handoff-test',pane:source.pane,window_key:source.windowKey,cwd:dir,transcript:[{role:'user',text:'try 1'}]}),
 })
 const firstLaunch=await next('launch_handoff')
 expect((await request(b,`/api/handoffs/${firstLaunch.requestId}/launched`,{
  request_id:firstLaunch.requestId,ok:false,error:'spawn denied',
 })).ok).toBe(true)
 const firstRes=await launchFailPromise
 expect(firstRes.status).toBe(400)
 expect(b.store.handoff(firstLaunch.requestId)).toMatchObject({
  id:firstLaunch.requestId,state:'failed',error:'spawn denied',workersTransferred:[],
 })
 expect(b.store.worker(worker_id)?.coordinatorId).toBe(source.id)
 expect(b.store.pendingWakesForCoordinator(source.id)).toMatchObject([{id:wake.id}])

 const wrongDir=mkdtempSync(join(tmpdir(),'orch-handoff-wrong-cwd-'))
 try{
  const verifyFailPromise=fetch(b.url+'/api/handoff',{
   method:'POST',headers,
   body:JSON.stringify({agent:'handoff-test',pane:source.pane,window_key:source.windowKey,cwd:dir,transcript:[{role:'user',text:'try 2'}]}),
  })
  const secondLaunch=await next('launch_handoff')
  expect((await request(b,`/api/handoffs/${secondLaunch.requestId}/launched`,{
   request_id:secondLaunch.requestId,ok:true,target_pane:'pane-fail-dst',window_key:'win-fail',target_connection:'conn-fail-dst',
  })).ok).toBe(true)
  const wrongTarget=b.sessions.attach({pane:'pane-fail-dst',windowKey:'win-fail',connection:'conn-fail-dst',provider:'handoff-test',sessionId:'sess-fail-dst',cwd:wrongDir})
  const secondRes=await verifyFailPromise
  expect(secondRes.status).toBe(409)
  expect(b.store.handoff(secondLaunch.requestId)).toMatchObject({
   id:secondLaunch.requestId,state:'failed',workersTransferred:[],
  })
  expect(b.store.handoff(secondLaunch.requestId)?.error).toContain('Workers were not transferred')
  expect(b.store.worker(worker_id)?.coordinatorId).toBe(source.id)
  expect(b.store.workersForCoordinator(wrongTarget.id)).toEqual([])
  expect(b.store.pendingWakesForCoordinator(source.id)).toMatchObject([{id:wake.id}])
  expect(b.store.pendingWakesForCoordinator(wrongTarget.id)).toEqual([])
 }finally{rmSync(wrongDir,{recursive:true,force:true})}
})
