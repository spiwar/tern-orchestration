import {afterEach,test,expect} from 'bun:test'
import {execFileSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {tmpdir} from 'node:os';import {dirname,join} from 'node:path'
import {Broker,type RuntimeLike} from '../src/broker'
import {TspProxy,apc,tapeNode,createInjectionWriter} from '../src/tsp-proxy'
import type {TrayWorkerSnapshot} from '../src/types'
import {toolsFor} from '../src/mcp-server'
import {install,uninstall} from '../src/cli'
import {AcpClient} from '../src/acp-client'
import {cleanEnv} from './helpers/clean-env'

class ManualRuntime implements RuntimeLike{starts:string[]=[];cancels=0;stops=0;async start(d:any,prompt:string){this.starts.push(prompt)}async cancel(){this.cancels++}async stop(){this.stops++}}
let broker:Broker|undefined
const dirs:string[]=[]
function tempDir(prefix:string){const dir=mkdtempSync(join(tmpdir(),prefix));dirs.push(dir);return dir}
afterEach(async()=>{
 try{await broker?.stop()}finally{
  broker=undefined
  for(const dir of dirs.splice(0).reverse())rmSync(dir,{recursive:true,force:true})
 }
})
async function setup(){const rts:ManualRuntime[]=[];broker=new Broker({dataDir:tempDir('orch-reg-'),quietGraceMs:1000,runtimeFactory:()=>{const r=new ManualRuntime();rts.push(r);return r}});return{b:await broker.start(),rts}}
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms))

test('follow-up report_done with stale initial dispatch id resolves to active running dispatch',async()=>{
 const{b}=await setup();const r=await b.delegate({task:'first',pane:'p',window_key:'win'}) as any
 const first=b.reportDone(r.worker_id,r.dispatch_id,{outcome:'done',subject:'first',summary:'first complete'}) as any
 expect(first.ok).toBe(true)
 const f=await b.sendToWorker(r.worker_id,'followup') as any
 const rep=b.reportDone(r.worker_id,r.dispatch_id,{outcome:'done',subject:'late env',summary:'stale resolved'}) as any
 expect(rep.ok).toBe(true);expect(rep.dispatch_id).toBe(f.dispatch_id)
 expect(b.store.dispatch(f.dispatch_id)?.status).toBe('done')
 const again=b.reportDone(r.worker_id,r.dispatch_id,{outcome:'done',subject:'too late',summary:'no stomp'}) as any
 expect(again.ok).toBe(false);expect(again.error).toContain('settled')
})
test('read_worker marks pending wakes delivered and emits cancel_wake',async()=>{
 const{b}=await setup();const events:any[]=[];b.winSubs.set('win',new Set([(x:any)=>events.push(x)]))
 const r=await b.delegate({task:'first',pane:'p',window_key:'win'}) as any
 b.reportDone(r.worker_id,r.dispatch_id,{outcome:'done',subject:'done',summary:'wake me'})
 expect(b.store.pendingWakesForWorker(r.worker_id)).toHaveLength(1)
 b.readWorker(r.worker_id)
 expect(b.store.pendingWakesForWorker(r.worker_id)).toHaveLength(0)
 expect(events.some(x=>x.type==='cancel_wake')).toBe(true)
})
test('tool_call_update deduplicates by toolCallId and only increments tool count once',async()=>{
 const{b}=await setup();const r=await b.delegate({task:'tools',pane:'p'}) as any
 b.tool(r.worker_id,{dispatchId:r.dispatch_id,toolCallId:'tc1',label:'Read',state:'run',t0:1,target:'a.ts',files:['a.ts']})
 b.tool(r.worker_id,{dispatchId:r.dispatch_id,toolCallId:'tc1',label:'Read',state:'ok',t0:1,t1:2,target:'a.ts',files:['a.ts']})
 expect(b.store.tools(r.worker_id)).toHaveLength(1);expect(b.store.tools(r.worker_id)[0].state).toBe('ok');expect(b.store.worker(r.worker_id)?.toolCount).toBe(1)
})
test('stop interrupt calls cancel and close calls runtime stop',async()=>{
 const{b,rts}=await setup();const r=await b.delegate({task:'tools',pane:'p'}) as any
 const followup=await b.sendToWorker(r.worker_id,'interrupt now','interrupt');expect(rts[0].cancels).toBe(1)
 if(followup.delivery!=='interrupted')throw new Error(JSON.stringify(followup))
 await b.stopWorker(r.worker_id,{close:false});expect(rts[0].cancels).toBe(2);expect(rts[0].stops).toBe(0)
 expect(b.store.dispatch(r.dispatch_id)?.status).toBe('stopped')
 expect(b.store.dispatch(followup.dispatch_id)?.status).toBe('stopped')
 const r2=await b.delegate({task:'tools2',pane:'p'}) as any
 await b.stopWorker(r2.worker_id,{close:true});expect(rts[1].stops).toBe(1)
})

const snap=(id:string):TrayWorkerSnapshot=>({id,name:id,agent:'codex',status:'running',elapsedMs:1000,toolCount:1,doing:'Read',model:'gpt-5.4',effort:'xhigh',task:'task',filesModified:[],events:[{workerId:id,dispatchId:'d',label:'Read',state:'ok',t0:100,t1:200,target:'a.ts',files:['a.ts']}]})
function tspSetup(){const injected:string[]=[];const p=new TspProxy({workers:()=>[snap('w1')],action:()=>{}},s=>injected.push(s));return{p,injected}}
const composer=()=>apc('f',{sf:'acp',s:1,ops:[['add','dock.composer','dock',null,{id:'dock.composer'}]]})
test('inApc boundary safety delays tray injection until frame terminator arrives',()=>{
 const{p,injected}=tspSetup();const frame=composer();const cut=frame.length-1
 p.output(Buffer.from(frame.slice(0,cut)));expect(injected).toHaveLength(0)
 p.output(Buffer.from(frame.slice(cut)));expect(injected).toHaveLength(2)
 expect(injected[0]).toContain('orch-avatars');expect(injected[1]).toContain('orch.tray')
})
test('native tray peek lives inside tray without replacing main',()=>{
 const{p,injected}=tspSetup();p.output(Buffer.from(composer()));injected.length=0
 const osc=(act:string)=>`\x1b]877;tsp;e;${JSON.stringify({ev:'action',id:'orch.tray',act,value:'w1'})}\x1b\\`
 p.input(Buffer.from(osc('tray.peek')))
 expect(injected.at(-1)).toContain('omp.tray.peek');expect(injected.at(-1)).toContain('omp.tray.peek.head');expect(injected.at(-1)).not.toContain('orch.worker.view')
})
test('omp tape lane is col and span is row with real timestamps',()=>{
 const node=tapeNode([snap('w1')]);const tape=node.c[0] as any;const lane=tape.c[0]
 expect(tape.k).toBe('col');expect(tape.p.start).toBe(100)
 expect(lane.k).toBe('col');expect(lane.p.role).toBe('omp.tape.lane');expect(lane.c[0].k).toBe('row');expect(lane.c[0].p.role).toBe('omp.tape.span');expect(lane.c[0].p.t0).toBe(100);expect(lane.c[0].p.t1).toBe(200)
})

test('MCP schemas include required properties enums and rich delegate fields',()=>{
 const all=toolsFor('coordinator');const delegate=all.find(x=>x.name==='delegate_task')!
 expect(delegate.inputSchema.required).toEqual(['task']);expect(delegate.inputSchema.properties.effort.type).toBe('string');expect(delegate.inputSchema.properties.isolation.enum).toEqual(['current','worktree'])
 expect(all.find(x=>x.name==='list_agents')?.inputSchema.properties).toMatchObject({refresh:{type:'boolean'},agent:{type:'string'}})
 const report=toolsFor('worker').find(x=>x.name==='report_done')!
 expect(report.inputSchema.required).toEqual(['outcome','subject','summary']);expect(report.inputSchema.properties.dispatch_id.type).toBe('string')
 expect(all).toHaveLength(9);expect(toolsFor('worker')).toHaveLength(3)
 const handoff=all.find(x=>x.name==='handoff_session')!
 expect(handoff.inputSchema.required).toEqual(['agent'])
 expect(handoff.inputSchema.properties.placement.default).toBe('tab')
 expect(all.find(x=>x.name==='read_handoff')?.inputSchema.required).toEqual(['handoff_id'])
})
test('repository root is a Tern plugin package',()=>{
 const manifest={
  schema:1,
  id:'tern-orchestration',
  name:'Tern Orchestration',
  version:'0.1.0',
  description:'Native multi-agent orchestration and cross-agent session handoff across omp and ACP chats.',
  icon:'sparkle',
  host:'plugin/host.luau',
  window:'plugin/window.luau',
  blocks:[{id:'workers',title:'Workers',icon:'sparkle',palette:true}],
 }
 expect(Bun.TOML.parse(readFileSync(new URL('../plugin.toml',import.meta.url),'utf8'))).toEqual(manifest)
 for(const entry of [manifest.host,manifest.window])expect(existsSync(new URL(`../${entry}`,import.meta.url))).toBe(true)
 expect(existsSync(new URL('../plugin/plugin.toml',import.meta.url))).toBe(false)
})
test('skill has valid YAML frontmatter for discovery',()=>{
 const markdown=readFileSync(new URL('../skill/SKILL.md',import.meta.url),'utf8')
 const frontmatter=markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
 expect(frontmatter).not.toBeNull()
 expect(Bun.YAML.parse(frontmatter![1])).toMatchObject({
  name:'tern-orchestration',
  description:expect.stringMatching(/\S/),
 })
})
test('CLI installs and removes both skill copies when Gemini is configured',()=>{
 const home=mkdtempSync(join(tmpdir(),'orch-skill-home-'))
 const path=join(home,'settings.json')
 const agents=join(home,'.agents','skills','tern-orchestration')
 const geminiConfig=join(home,'.gemini','config')
 const gemini=join(geminiConfig,'skills','tern-orchestration')
 const visuals=join(home,'.agents','skills','tern-visuals','SKILL.md')
 const geminiVisuals=join(geminiConfig,'skills','tern-visuals','SKILL.md')
 const cli=fileURLToPath(new URL('../src/cli.ts',import.meta.url))
 const env=cleanEnv({HOME:home,USERPROFILE:home,TERN_ORCH_VISUALS:'1'})
 const run=(operation:string,...flags:string[])=>
  execFileSync(process.execPath,['run',cli,operation,'--settings',path,'--skip-link','--skip-shell-hook',...flags],{env})
 try{
  run('install','--skip-skill')
  expect(existsSync(agents)).toBe(false)
  expect(existsSync(visuals)).toBe(false)
  run('install')
  const visualSkill=readFileSync(visuals,'utf8')
  expect(Bun.YAML.parse(visualSkill.split('---')[1])).toMatchObject({name:'tern-visuals'})
  const source=readFileSync(new URL('../skill/SKILL.md',import.meta.url),'utf8')
  expect(readFileSync(join(agents,'SKILL.md'),'utf8')).toBe(source)
  expect(existsSync(geminiConfig)).toBe(false)

  mkdirSync(geminiConfig,{recursive:true})
  run('install')
  expect(readFileSync(join(agents,'SKILL.md'),'utf8')).toBe(source)
  expect(readFileSync(join(gemini,'SKILL.md'),'utf8')).toBe(source)
  expect(readFileSync(geminiVisuals,'utf8')).toBe(visualSkill)

  run('uninstall','--skip-skill')
  expect(existsSync(agents)).toBe(true)
  expect(existsSync(gemini)).toBe(true)
  run('uninstall')
  expect(existsSync(agents)).toBe(false)
  expect(existsSync(gemini)).toBe(false)
  expect(existsSync(visuals)).toBe(false)
  expect(existsSync(geminiVisuals)).toBe(false)
  expect(existsSync(geminiConfig)).toBe(true)
  mkdirSync(dirname(visuals),{recursive:true})
  writeFileSync(visuals,'User-owned skill')
  run('install')
  run('uninstall')
  expect(readFileSync(visuals,'utf8')).toBe('User-owned skill')
 }finally{
  rmSync(home,{recursive:true,force:true})
 }
})
test('install and uninstall atomically merge temp settings without touching real settings',async()=>{
 const path=join(tempDir('orch-settings-'),'settings.json')
 const ompDir=join(dirname(path),'omp')
 writeFileSync(path,JSON.stringify({agents:{mcp:[{name:'other',enabled:true}]},plugins_disabled:['tern-orchestration','x']},null,2))
 await install(path,true,true,ompDir,{profilePaths:[]})
 const x=JSON.parse(readFileSync(path,'utf8'));const entry=x.agents.mcp.find((m:any)=>m.name==='tern-orchestration')
 expect(entry).toBeTruthy();expect(entry.transport).toBe('stdio');expect(x.agents.mcp.some((m:any)=>m.name==='other')).toBe(true)
 expect(entry.env).toMatchObject({TERN_PANE:'${TERN_PANE}',TERN_WINDOW_KEY:'${TERN_WINDOW_KEY}',TERN_ORCH_BROKER:'${TERN_ORCH_BROKER}',TERN_ORCH_CONNECTION:'${TERN_ORCH_CONNECTION}'})
 expect(entry.env).not.toHaveProperty('TERN_ORCH_GENERATION')
 expect(x.plugins_disabled).toEqual(['x']);expect(existsSync(path+'.tern-orch.bak')).toBe(true)
 await uninstall(path,true,true,ompDir,{profilePaths:[]})
 const y=JSON.parse(readFileSync(path,'utf8'));expect(y.agents.mcp.some((m:any)=>m.name==='tern-orchestration')).toBe(false);expect(y.agents.mcp.some((m:any)=>m.name==='other')).toBe(true)
})

test('generation guard prevents quiet fallback from stomping an already reported result',async()=>{
 class AutoRuntime implements RuntimeLike{constructor(public h:any){}async start(d:any,prompt:string){setTimeout(()=>this.h.promptDone({id:'w',pane:'p'},d,'fallback output'),5)}async stop(){}}
 broker=new Broker({dataDir:tempDir('orch-gen-'),quietGraceMs:20,runtimeFactory:(w,h)=>new AutoRuntime(h)})
 const b=await broker.start()
 const r=await b.delegate({task:'gen',pane:'p'}) as any
 b.reportDone(r.worker_id,r.dispatch_id,{outcome:'done',subject:'reported',summary:'canonical summary'})
 await sleep(60)
 expect(b.store.worker(r.worker_id)?.summary).toBe('canonical summary')
 expect(b.store.pendingWakesForWorker(r.worker_id)).toHaveLength(1)
})
test('worktree isolation stores branch path and stop can remove it',async()=>{
 const repo=tempDir('orch-repo-')
 const git=async(...args:string[])=>{const p=Bun.spawn({cmd:['git','-C',repo,...args],stdout:'pipe',stderr:'pipe',env:cleanEnv()});expect(await p.exited).toBe(0)}
 await git('init');await git('config','user.email','test@example.com');await git('config','user.name','test');writeFileSync(join(repo,'a.txt'),'a');await git('add','a.txt');await git('commit','-m','init')
 const{b}=await setup();const r=await b.delegate({task:'isolated',pane:'p',cwd:repo,isolation:'worktree'}) as any
 const w=b.store.worker(r.worker_id)!
 if(w.worktreePath)dirs.push(w.worktreePath)
 expect(w.worktreePath).toBeTruthy();expect(w.cwd).toBe(w.worktreePath!);expect(w.worktreeBranch).toContain(r.worker_id);expect(existsSync(w.worktreePath!)).toBe(true)
 await b.stopWorker(w.id,{close:false,removeWorktree:true})
 expect(existsSync(w.worktreePath!)).toBe(false)
},10000)

test('window stream cancellation removes subscriber and wake routing uses exact window key with broadcast fallback',async()=>{
 const{b}=await setup()
 const res=b.stream(b.winSubs,'exact',()=>({type:'snapshot'}));const reader=res.body!.getReader();await reader.read();expect(b.winSubs.get('exact')?.size).toBe(1);await reader.cancel();expect(b.winSubs.has('exact')).toBe(false)
 const exactEvents:any[]=[];const otherEvents:any[]=[];b.winSubs.set('exact',new Set([(x:any)=>exactEvents.push(x)]));b.winSubs.set('other',new Set([(x:any)=>otherEvents.push(x)]))
 const r=await b.delegate({task:'routing',pane:'p',window_key:'exact'}) as any
 b.reportDone(r.worker_id,r.dispatch_id,{outcome:'done',subject:'done',summary:'route'})
 expect(exactEvents.some(x=>x.type==='wake_coordinator')).toBe(true);expect(otherEvents.some(x=>x.type==='wake_coordinator')).toBe(false)
 b.winSubs.clear();b.winSubs.set('other',new Set([(x:any)=>otherEvents.push(x)]))
 const r2=await b.delegate({task:'fallback routing',pane:'p',window_key:'missing'}) as any
 b.reportDone(r2.worker_id,r2.dispatch_id,{outcome:'done',subject:'done',summary:'fallback'})
 expect(otherEvents.some(x=>x.type==='wake_coordinator')).toBe(true)
})

test('wake_delivered and wake_failed window events update wake rows',async()=>{
 const{b}=await setup();const r=await b.delegate({task:'events',pane:'p',window_key:'win'}) as any
 b.reportDone(r.worker_id,r.dispatch_id,{outcome:'done',subject:'done',summary:'wake'})
 const wake=b.store.pendingWakesForWorker(r.worker_id)[0]
 b.windowEvent({kind:'wake_delivered',ev:{wake_id:wake.id}})
 expect(b.store.pendingWakesForWorker(r.worker_id)).toHaveLength(0)
 const wake2=b.store.wake({windowKey:'win',pane:'p',workerId:r.worker_id,kind:'wake_coordinator',text:'x'})
 b.windowEvent({kind:'wake_failed',ev:{wake_ids:[wake2.id]}})
 expect(b.store.pendingWakesForWorker(r.worker_id)).toHaveLength(0)
})
test('ACP stderr ring tail is included when child exits unexpectedly',async()=>{
 const c=new AcpClient([process.execPath,'-e','console.error("boom tail");process.exit(1)'],process.cwd())
 await expect(c.request('initialize',{})).rejects.toThrow(/boom tail/)
 await c.stop().catch(()=>{})
},5000)

test('injection writer flushes immediately when child is idle and at child output boundaries',()=>{
 const written:string[]=[];const p=new TspProxy({workers:()=>[],action:()=>{}},()=>{})
 const w=createInjectionWriter(p,(s:string)=>written.push(s))
 w.writeInjected('idle-frame');expect(written).toEqual(['idle-frame'])
 w.beginChild();w.writeInjected('busy-frame');expect(written).toHaveLength(1);expect(w.pendingInjected).toHaveLength(1)
 w.endChild();expect(written).toEqual(['idle-frame','busy-frame']);expect(w.pendingInjected).toHaveLength(0)
 p.inApc=true;w.writeInjected('unsafe-frame');expect(written).toHaveLength(2)
 p.inApc=false;w.flush();expect(written).toHaveLength(3)
})
