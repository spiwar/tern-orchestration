import {expect,test} from 'bun:test'
import {jobHovercardNode,jobWidgetNode,parseJobProgress} from '../src/job-progress'
import {fleetJobs,jobsOverlay,jobsStrip} from '../src/fleet-chrome'
import {TspProxy} from '../src/tsp-proxy'
import type {BackgroundJob} from '../src/background-jobs'
import type {TrayWorkerSnapshot} from '../src/types'

const apc=(verb:string,body:object)=>`\x1b_tsp;${verb};${JSON.stringify(body)}\x1b\\`
const frameOps=(raw:string|Uint8Array)=>{
 const text=typeof raw==='string'?raw:Buffer.from(raw).toString()
 const out:any[]=[]
 for(const match of text.matchAll(/\x1b_tsp;f;([^\x1b]+)\x1b\\/g))out.push(...JSON.parse(match[1]).ops)
 return out
}

const sampleJob=(output:string):BackgroundJob=>({
 id:'j1',sessionId:'s1',kind:'terminal',label:'Build UE Extended',command:'cmake --build build',
 startedAt:1000,status:'running',output,cancellable:true,
})

test('parseJobProgress extracts Ninja/CMake/UE fractions, CMake percentages, Docker steps, MSBuild diagnostics and ANSI-colored bars',()=>{
 expect(parseJobProgress('[12/40] Building CXX object Core.cpp.o\n[20/40] Linking addon.dll')).toMatchObject({
  done:20,total:40,percent:50,fraction:0.5,stage:'Linking addon.dll',label:'20/40 · 50%',headline:'20 / 40 (50%)',tone:'accent',
 })
 expect(parseJobProgress('\x1b[32m[ 64%]\x1b[0m Building CXX object Plugin.cpp.o\nfoo.cpp:12:5: warning: unused')).toMatchObject({
  percent:64,fraction:0.64,stage:'Building CXX object Plugin.cpp.o',warnings:1,tone:'warn',
 })
 expect(parseJobProgress('Step 3/8 : RUN bun install\n12 pass\n2 fail')).toMatchObject({
  done:3,total:8,percent:38,passed:12,failed:2,tone:'error',
 })
 expect(parseJobProgress('Compiling crates (15/15) tern\n0 Warning(s)\n0 Error(s)')).toMatchObject({
  done:15,total:15,percent:100,warnings:0,errors:0,tone:'success',
 })
 expect(parseJobProgress('Downloading sdk.tar.gz 75% 12.4 MB/s')).toMatchObject({
  percent:75,fraction:0.75,tone:'accent',
 })
 expect(parseJobProgress('Plain log line with 50% discount in prose and no build cue')).toBeUndefined()
 expect(parseJobProgress('[50/10] invalid ratio')).toBeUndefined()
})

test('jobsStrip hovercard and jobsOverlay mount native omp.jobs.hovercard and omp.jobs.widget when build progress is detected',()=>{
 const jobs=fleetJobs([],[sampleJob('[142/380] Building Shader.cpp.o\nfoo.cpp:4:1: warning: unused')])
 const strip=jobsStrip(jobs,true)!
 const row=strip.c[0]
 expect(row.p.role).toBe('omp.hud.job')
 expect(row.c.find((n:any)=>n.p.role==='omp.hud.job.tail').p.text).toBe('142/380 · 37% · Building Shader.cpp.o')
 expect(row.p.hovercard.p.role).toBe('omp.jobs.hovercard')
 const tile=row.p.hovercard.c[0].c[0]
 expect(tile.p.role).toBe('omp.job.tile')
 expect(tile.c[0].c[2]).toMatchObject({k:'meter',p:{role:'omp.job.tile.ring',style:'ring',label:'37%'}})
 expect(tile.c.at(-1)).toMatchObject({k:'meter',p:{role:'omp.job.tile.meter',style:'bar',tone:'warn'}})

 const overlay=jobsOverlay(jobs,jobs[0],true,jobs[0].output,true)
 const detail=overlay.c[0].c[1]
 const widgetWrap=detail.c.find((n:any)=>n.p?.role==='omp.jobs.widget')
 expect(widgetWrap?.c[0].p.role).toBe('omp.job.widget')
 expect(widgetWrap?.c[0].c[1].c[0]).toMatchObject({k:'meter',p:{style:'bar',label:'142/380 · 37%',tone:'warn'}})
 expect(widgetWrap?.c[0].c[2].c[0].p).toMatchObject({role:'omp.job.widget.stat',text:'1 warn',tone:'warn'})
})

test('ACP omp.working mounts live inline progress bar from streaming foreground tool output and clears on idle',()=>{
 const injected:string[]=[]
 const worker:TrayWorkerSnapshot={
  id:'w_1',name:'builder',agent:'codex',status:'running',task:'Build',elapsedMs:1000,toolCount:1,filesModified:[],events:[],
  jobs:[sampleJob('[30/60] Compiling Module.cpp')],
 }
 const workers:TrayWorkerSnapshot[]=[worker]
 const p=new TspProxy({workers:()=>workers,action:()=>{}},s=>injected.push(s))
 p.output(Buffer.from(apc('o',{id:'acp',role:'acp'})))
 const init=p.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[
  ['add','main','acp',null,{id:'main',k:'col',c:[
   {id:'t1',k:'tool',p:{title:'Shell',target:'ninja',status:'running'},c:[{id:'t1.out',k:'code',p:{text:'[15/60] Building Core.cpp'}}]},
  ]}],
  ['add','dock','acp',null,{id:'dock',k:'col',c:[
   {id:'act',k:'row',p:{role:'omp.hud.activity'},c:[
    {id:'wrk',k:'row',p:{role:'omp.working',hidden:false},c:[{id:'wrk.lbl',k:'shimmer',p:{role:'omp.working.label',text:'Working'}}]},
   ]},
   {id:'cmp',k:'col',p:{role:'omp.composer'},c:[{id:'cmp.in',k:'input'}]},
  ]}],
 ]})))
 const added=frameOps(init).find(([op,id])=>op==='add'&&id==='orch.working.progress')
 expect(added).toEqual(['add','orch.working.progress','wrk',null,{id:'orch.working.progress',k:'progress',p:{value:0.25,label:'15/60 · 25%',tone:'accent'}}])

 const updated=p.output(Buffer.from(apc('f',{sf:'acp',s:2,ops:[['text','t1.out','append','\n[45/60] Linking addon.dll']]})))
 expect(frameOps(updated)).toContainEqual(['set','orch.working.progress',{value:0.75,label:'45/60 · 75%',tone:'accent'}])

 const peek=p.input(Buffer.from(`\x1b_tsp;e;${JSON.stringify({sf:'acp',ev:'action',id:'orch.tray.w_1',act:'tray.peek=w_1'})}\x1b\\`))
 expect(peek).toHaveLength(0)
 const peekAdd=injected.flatMap(frameOps).find(([op,id])=>op==='add'&&id==='orch.tray.peek')
 expect(peekAdd?.[4].c.some((n:any)=>n.p?.role==='omp.job.widget')).toBe(true)

 const idle=p.output(Buffer.from(apc('f',{sf:'acp',s:3,ops:[['set','t1',{status:'done'}],['set','wrk',{hidden:true}]]})))
 expect(frameOps(idle)).toContainEqual(['del','orch.working.progress'])
})

test('jobWidgetNode and jobHovercardNode omit empty optional sections',()=>{
 const p=parseJobProgress('[1/2]')!
 expect(jobWidgetNode('w','Build',p).c!.map(n=>n.p?.role)).toEqual(['omp.job.widget.head','omp.job.widget.meter'])
 expect(jobHovercardNode('h','Build',p).c![0].c![0].c!.map(n=>n.p?.role)).toEqual(['omp.job.tile.head','omp.job.tile.figure','omp.job.tile.meter'])
})
