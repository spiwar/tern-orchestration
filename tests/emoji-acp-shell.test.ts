import {afterEach,beforeEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {cleanEnv} from './helpers/clean-env'

const windows=process.platform==='win32'
let scratch:string,real:string,launcher:string,runner:string
beforeEach(()=>{
 scratch=mkdtempSync(join(tmpdir(),'acp shell-'))
 real=join(scratch,windows?'real.cmd':'real')
 runner=join(scratch,windows?'runner.cmd':'runner')
 launcher=join(scratch,'emoji launcher.ts')
 writeFileSync(launcher,'')
 for(const file of [real,runner])writeFileSync(file,windows?'@echo off\r\necho %*\r\nexit /b 23\r\n':`#!/bin/sh
printf '%s\\n' "$@"
exit 23
`,{mode:0o755})
})
afterEach(()=>rmSync(scratch,{recursive:true,force:true}))

function check(args:string[],prefix:string[],overrides:Record<string,string>={}){
 const cmd=windows?['cmd.exe','/d','/c','call',resolve('shims/tern.cmd')]:['sh',resolve('shims/tern')]
 const result=Bun.spawnSync({cmd:[...cmd,...args],env:cleanEnv({
  TMUX:undefined,STY:undefined,ZELLIJ:undefined,
  TERN_ORCH_REAL_TERN:real,TERN_ORCH_BUN:runner,TERN_ORCH_CLI:'orch cli.ts',TERN_ORCH_NO_WRAP_AGENTS:'other, CODEX',
  TERN_TSP:'1',TERN_EMOJI_BUN:runner,TERN_EMOJI_LAUNCHER:launcher,TERN_EMOJI_PACK:scratch,TERN_EMOJI_WRAPPED:'',...overrides,
 })})
 expect(result.exitCode).toBe(23)
 const expected=[...prefix,...args]
 expect(result.stdout.toString().trim()).toBe(windows?expected.map(arg=>arg.includes(' ')?`"${arg}"`:arg).join(' '):expected.join('\n'))
}

test('excluded interactive ACP sessions preserve arguments through the emoji launcher',()=>{
 for(const args of [['acp','codex','--prompt','two words'],['acp','--resume','codex:123'],['acp','--typed=codex','--resume','two words']]){
  check(args,['run',launcher,'--',real])
 }
 check(['acp','claude'],['run','orch cli.ts','tsp-wrap','--',real])
})

test('excluded ACP sessions forward directly without an enabled launcher or inside wrappers',()=>{
 for(const key of ['TERN_EMOJI_BUN','TERN_EMOJI_LAUNCHER','TERN_EMOJI_PACK'])check(['acp','codex'],[],{[key]:''})
 check(['acp','codex'],[],{TERN_EMOJI_LAUNCHER:join(scratch,'missing.ts')})
 check(['acp','codex'],[],{TERN_TSP:'0'})
 check(['acp','codex'],[],{TERN_ORCH_TSP_WRAPPED:'1'})
 check(['acp','codex'],[],{TERN_EMOJI_WRAPPED:'1'})
})

test('excluded typed non-chat commands bypass both wrappers',()=>{
 for(const args of [['exec','probe'],['--version'],['-p','probe'],['--output-format=json']])check(['acp','--typed=codex',...args],[])
})

test('typed Claude options leave following batch flags visible to both launchers',()=>{
 for(const args of [['-c','-p'],['--resume','--print'],['-r','--model','large','--print']]){
  for(const excluded of ['','claude'])check(['acp','--typed=claude',...args],[],{TERN_ORCH_NO_WRAP_AGENTS:excluded})
 }
 check(['acp','--typed=claude','-c','--','-p'],['run','orch cli.ts','tsp-wrap','--',real])
})

test('multiplexers and already emoji-wrapped ACP calls bypass both launchers',()=>{
 for(const key of ['TMUX','STY','ZELLIJ','TERN_EMOJI_WRAPPED']){
  for(const agent of ['codex','agy'])check(['acp',agent],[],{[key]:'1'})
 }
})

test('ACP exclusions apply to the agent after legacy effort and typed value options',()=>{
 check(['acp','--orch-effort','high','codex'],['run',launcher,'--',real])
 check(['acp','--orch-effort','high','codex'],[],{TERN_EMOJI_PACK:''})
 check(['acp','--typed=codex','-m','exec','hello'],['run',launcher,'--',real])
 for(const flag of ['-m','--model','--effort','--mode','-C','--cwd','-r','--resume','-c','--config','--add-dir','--permission-mode','--system-prompt','--append-system-prompt']){
  check(['acp','--typed=codex',flag,'model','exec'],[])
 }
})
