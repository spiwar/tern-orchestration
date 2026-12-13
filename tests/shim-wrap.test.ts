import {afterEach,beforeEach,expect,test} from 'bun:test'
import {copyFileSync,existsSync,linkSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {apc,TspProxy} from '../src/tsp-proxy'
import type {TrayWorkerSnapshot} from '../src/types'
import {cleanEnv} from './helpers/clean-env'

const windows=process.platform==='win32'
const realTern=join(process.env.LOCALAPPDATA??'','Programs','Tern','tern.com')
let scratch:string,mockBun:string
beforeEach(()=>{
 scratch=mkdtempSync(join(tmpdir(),'tern-shim-'))
 mockBun=join(scratch,'mock bun.cmd')
 if(windows)writeFileSync(mockBun,'@echo off\r\necho %*\r\nexit /b 23\r\n')
})
afterEach(()=>rmSync(scratch,{recursive:true,force:true}))

function runShim(name:string,args:string[],overrides:Record<string,string>={}){
 const env=cleanEnv()
 if(overrides.PATH!==undefined)delete env.Path
 return Bun.spawnSync({
  cmd:['cmd.exe','/d','/c','call',resolve('shims',name+'.cmd'),...args],
  env:{
   ...env,TERN_ORCH_BUN:mockBun,TERN_ORCH_CLI:'test cli.ts',
   TERN_ORCH_REAL_TERN:realTern,TERN_ORCH_TSP_WRAPPED:'',
   TERN_PANE:'',TERN_ACP:'',TERN_ORCH_NO_WRAP_AGENTS:'',LOCALAPPDATA:scratch,...overrides,
  },
 })
}

test.skipIf(!windows||!existsSync(realTern))('tern shim forwards --version unchanged',()=>{
 const real=Bun.spawnSync({cmd:[realTern,'--version'],env:cleanEnv()})
 const result=runShim('tern',['--version'])
 expect(result.exitCode).toBe(0)
 expect(result.stdout.toString()).toBe(real.stdout.toString())
 expect(result.stdout.toString()).toMatch(/^tern \d+\.\d+\.\d+/)
})

test.skipIf(!windows)('tern shim wraps new, resumed, forked, and effort-configured sessions',()=>{
 for(const args of [['acp','agy'],['acp','--resume','agy:123'],['acp','--fork','extra:123'],['acp','--model','test-model','claude'],['acp','--effort','high','codex']]){
  const result=runShim('tern',args)
  expect(result.exitCode).toBe(23)
  expect(result.stdout.toString().trim()).toBe(`run "test cli.ts" tsp-wrap -- "${realTern}" ${args.join(' ')}`)
 }
})

test.skipIf(!windows)('tern shim forwards excluded, already wrapped, and TERN_TSP=0 agents',()=>{
 for(const [agent,overrides] of [
  ['copilot',{TERN_ORCH_NO_WRAP_AGENTS:'claude, COPILOT'}],
  ['agy',{TERN_ORCH_TSP_WRAPPED:'1'}],
  ['codex',{TERN_TSP:'0'}],
 ] as [string,Record<string,string>][]){
  const result=runShim('tern',['acp',agent],{TERN_ORCH_REAL_TERN:mockBun,...overrides})
  expect(result.exitCode).toBe(23)
  expect(result.stdout.toString().trim()).toBe(`acp ${agent}`)
 }
})

test.skipIf(!windows)('tern shim wraps PowerShell auto-ACP calls and skips tsp-wrap for non-interactive typed commands',()=>{
 for(const agent of ['claude','codex','copilot']){
  const typed=runShim('tern',['acp',`--typed=${agent}`,'--resume','with spaces'])
  expect(typed.exitCode).toBe(23)
  expect(typed.stdout.toString().trim()).toBe(`run "test cli.ts" tsp-wrap -- "${realTern}" acp --typed=${agent} --resume "with spaces"`)
 }
 for(const args of [
  ['acp','--typed=codex','--version'],
  ['acp','--typed=claude','-p','probe'],
  ['acp','--typed=codex','exec','probe'],
  ['acp','--typed=copilot','--help'],
 ]){
  const result=runShim('tern',args,{TERN_ORCH_REAL_TERN:mockBun})
  expect(result.exitCode).toBe(23)
  expect(result.stdout.toString().trim()).toBe(args.join(' '))
 }
})

test.skipIf(!windows)('agent shims wrap interactive launches and forward non-interactive CLI commands',()=>{
 for(const id of ['agy','codex','claude','copilot']){
  const result=runShim(id,['--flag','with spaces'],{TERN_PANE:'123'})
  expect(result.exitCode).toBe(23)
  expect(result.stdout.toString().trim()).toBe(`run "test cli.ts" tsp-wrap -- "${realTern}" acp ${id} --flag "with spaces"`)
 }
 for(const [id,args] of [
  ['claude',['-p','probe']],
  ['codex',['exec','probe']],
  ['copilot',['--version']],
  ['agy',['--help']],
 ] as [string,string[]][]){
  writeFileSync(join(scratch,`${id}.cmd`),`@echo off\r\necho REAL-${id.toUpperCase()} %*\r\nexit /b 24\r\n`)
  const PATH=`${resolve('shims')};${scratch};${process.env.PATH}`
  const result=runShim(id,args,{PATH,TERN_PANE:'123'})
  expect(result.exitCode).toBe(24)
  expect(result.stdout.toString().trim()).toBe(`REAL-${id.toUpperCase()} ${args.join(' ')}`)
 }
})

test.skipIf(!windows)('omp shim wraps interactive Tern launches and preserves the argument list',()=>{
 const scope={TERN_PANE:'123',TERN_OMP_BIN:mockBun}
 for(const args of [[],['--model','models','prompt with spaces'],['--resume=sample'],['--goal','Check the output']]){
  const result=runShim('omp',args,scope)
  expect(result.exitCode).toBe(23)
  expect(result.stdout.toString().trim()).toBe(
   [`run "test cli.ts" tsp-wrap -- "${mockBun}"`,...args.map(arg=>arg.includes(' ')?`"${arg}"`:arg)].join(' '),
  )
 }
})

test.skipIf(!windows)('omp shim forwards noninteractive, excluded, already wrapped, and plain-mode launches',()=>{
 const scope={TERN_PANE:'123',TERN_OMP_BIN:mockBun}
 for(const args of [['--version'],['-p','prompt'],['--mode','rpc'],['--mode=json'],['--help'],['--export','session'],['--alias','profile'],['--output-schema','schema.json'],['config','list'],['--profile','isolated','models']]){
  const result=runShim('omp',args,scope)
  expect(result.exitCode).toBe(23)
  expect(result.stdout.toString().trim()).toBe(args.join(' '))
 }
 for(const [key,value] of [['TERN_ORCH_TSP_WRAPPED','1'],['TERN_ORCH_NO_WRAP_AGENTS','codex, OMP'],['TERN_PANE',''],['TERN_TSP','0'],['PI_TUI_NATIVE','0']]){
  const result=runShim('omp',['prompt'],{...scope,[key]:value})
  expect(result.exitCode).toBe(23)
  expect(result.stdout.toString().trim()).toBe('prompt')
 }
})

test.skipIf(!windows)('agent shims forward to the real CLI outside Tern, in already wrapped sessions, and under TERN_TSP=0',()=>{
 writeFileSync(join(scratch,'codex.cmd'),'@echo off\r\necho CODEX %*\r\nexit /b 24\r\n')
 const PATH=`${resolve('shims')};${scratch};${process.env.PATH}`
 const cases:Record<string,string>[]=[{TERN_PANE:'',TERN_ORCH_TSP_WRAPPED:''},{TERN_PANE:'123',TERN_ORCH_TSP_WRAPPED:'1'},{TERN_PANE:'123',TERN_TSP:'0'}]
 for(const env of cases){
  const result=runShim('codex',['--flag','with spaces'],{PATH,...env})
  expect(result.exitCode).toBe(24)
  expect(result.stdout.toString().trim()).toBe('CODEX --flag "with spaces"')
 }
})

test.skipIf(!windows)('wrapped codex shim forwards --version to an executable in a PATH with spaces and parentheses',()=>{
 const bin=join(scratch,'Program Files (x86)','Agent Tools','bin')
 mkdirSync(bin,{recursive:true})
 const codex=join(bin,'codex.exe')
 try{linkSync(process.execPath,codex)}catch{copyFileSync(process.execPath,codex)}
 const result=runShim('codex',['--version'],{
  PATH:`${resolve('shims')};${bin};${join(process.env.SystemRoot??'C:/Windows','System32')}`,
  TERN_ORCH_TSP_WRAPPED:'1',
 })
 expect(result.exitCode).toBe(0)
 expect(result.stdout.toString().trim()).toBe(Bun.version)
})

test('TspProxy leaves the native tray timer anchored until settlement',()=>{
 let workers:TrayWorkerSnapshot[]=[{id:'w',name:'Worker',agent:'codex',status:'running',elapsedMs:1000,toolCount:0,task:'task',filesModified:[],events:[]}]
 const injected:string[]=[]
 const proxy=new TspProxy({workers:()=>workers,action:()=>{}},frame=>{if(frame.startsWith('\x1b_tsp;f;'))injected.push(frame)})
 proxy.output(Buffer.from(apc('f',{sf:'acp',s:1,ops:[['add','dock.composer','dock',null,{id:'dock.composer'}]]})))
 expect(injected[0]).toContain('"k":"elapsed","p":{"role":"omp.tray.time","format":"short","age":1000}')
 workers=[{...workers[0],elapsedMs:2000}]
 proxy.workersUpdated()
 expect(injected).toHaveLength(1)

 workers=[{...workers[0],status:'done',elapsedMs:2100}]
 proxy.workersUpdated()
 expect(injected).toHaveLength(2)
 expect(injected.at(-1)).toContain('["set","w.time",{"age":null,"stopped":2100}]')
})
