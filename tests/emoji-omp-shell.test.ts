import {afterEach,beforeEach,expect,test} from 'bun:test'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {cleanEnv} from './helpers/clean-env'

const windows=process.platform==='win32'
const shim=join(import.meta.dir,'..','shims',windows?'omp.cmd':'omp')
let dir:string,real:string,launcher:string,cli:string

beforeEach(()=>{
 dir=mkdtempSync(join(tmpdir(),'omp shell-'))
 for(const name of ['src','shims','bin'])mkdirSync(join(dir,name))
 real=join(dir,'bin',windows?'omp.cmd':'omp')
 writeFileSync(real,windows?'@echo off\r\necho REAL %*\r\n':'#!/bin/sh\necho REAL "$@"\n',{mode:0o755})
 if(!windows)writeFileSync(join(dir,'shims','omp'),'#!/bin/sh\nexit 98\n',{mode:0o755})
 launcher=join(dir,'src','launch.ts')
 cli=join(dir,'src','cli.ts')
 writeFileSync(launcher,`
  const emoji=process.argv.slice(2)
  if(emoji[0]==='--')emoji.shift()
  console.log(JSON.stringify({emoji,encoded:process.env.TERN_ORCH_OMP_ARGS}))
 `)
 writeFileSync(cli,'console.log(JSON.stringify({orch:process.argv.slice(2)}))')
})
afterEach(()=>rmSync(dir,{recursive:true,force:true}))

function invoke(args:string[],overrides:Record<string,string|undefined>={}){
 const env=cleanEnv({
  TMUX:undefined,STY:undefined,ZELLIJ:undefined,
  TERN_PANE:'123',TERN_TSP:'1',PI_TUI_NATIVE:'1',TERN_OMP_BIN:windows?real:undefined,
  TERN_ORCH_BUN:process.execPath,TERN_ORCH_CLI:cli,TERN_ORCH_NO_WRAP_AGENTS:'codex, OMP',
  TERN_EMOJI_BUN:process.execPath,TERN_EMOJI_LAUNCHER:launcher,TERN_EMOJI_PACK:dir,TERN_EMOJI_WRAPPED:undefined,
  ...overrides,
 })
 if(!windows)env.PATH=`${dir}/shims:${dir}/bin:${env.PATH}`
 const cmd=windows?['cmd.exe','/d','/c','call',shim,...args]:['/bin/sh',shim,...args]
 const result=Bun.spawnSync({cmd,env})
 expect(result.stderr.toString()).toBe('')
 expect(result.exitCode).toBe(0)
 return result.stdout.toString().trim()
}

test('excluded interactive omp preserves arguments and targets the real binary through emojis',()=>{
 const args=['--model','models','--','prompt with spaces']
 expect(JSON.parse(invoke(args))).toEqual({emoji:[real,...args]})
 expect(JSON.parse(invoke(args,{TERN_ORCH_NO_WRAP_AGENTS:'codex'}))).toEqual({orch:['tsp-wrap','--',real,...args]})
})

test('excluded noninteractive or ineligible omp bypasses both wrappers',()=>{
 for(const args of [['--print','prompt'],['--profile','isolated','models'],['--mode=json']]){
  expect(invoke(args)).toBe(`REAL ${args.join(' ')}`)
 }
 for(const [key,value] of [
  ['TERN_TSP','0'],['PI_TUI_NATIVE','0'],['TERN_PANE',''],['TERN_ORCH_TSP_WRAPPED','1'],['TERN_EMOJI_WRAPPED','1'],
  ['TERN_EMOJI_BUN',''],['TERN_EMOJI_PACK',''],['TERN_EMOJI_LAUNCHER',join(dir,'src','missing.ts')],
 ])expect(invoke(['prompt'],{[key]:value})).toBe('REAL prompt')
})

test('omp version and batch operations after value options bypass both launchers',()=>{
 for(const args of [['-V'],['--effort','high','models'],['--fork','session-id','models'],['--effort','--print']]){
  for(const excluded of ['','omp'])expect(invoke(args,{TERN_ORCH_NO_WRAP_AGENTS:excluded})).toBe('REAL '+args.join(' '))
 }
})

test('omp stops scanning flags at -- for both launchers',()=>{
 const args=['--','--print']
 expect(JSON.parse(invoke(args))).toEqual({emoji:[real,...args]})
 expect(JSON.parse(invoke(args,{TERN_ORCH_NO_WRAP_AGENTS:''}))).toEqual({orch:['tsp-wrap','--',real,...args]})
})

test('multiplexers and already emoji-wrapped omp calls bypass both launchers',()=>{
 for(const key of ['TMUX','STY','ZELLIJ','TERN_EMOJI_WRAPPED']){
  for(const excluded of ['omp',''])expect(invoke(['prompt'],{[key]:'1',TERN_ORCH_NO_WRAP_AGENTS:excluded})).toBe('REAL prompt')
 }
})

test.skipIf(!windows)('PowerShell encoded arguments reach the emoji launcher without scan placeholders',()=>{
 const encoded=JSON.stringify(['--model','a model','prompt with "a&b"',''])
 const output=invoke(['--model','a@model','prompt@with@@a@b@','@'],{TERN_ORCH_OMP_ARGS:encoded})
 expect(JSON.parse(output)).toEqual({emoji:['--omp-args','--',real],encoded})
})
