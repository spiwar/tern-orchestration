import {afterEach,beforeEach,expect,test} from 'bun:test'
import {chmodSync,copyFileSync,linkSync,mkdirSync,mkdtempSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join,resolve} from 'node:path'
import {cleanEnv} from './helpers/clean-env'

const windows=process.platform==='win32'
const shimDir=resolve('shims')
let scratch:string
let acpEntry:string
let basePath:string

function writeFakeBundledCli(){
 const modules=join(scratch,'node_modules')
 acpEntry=join(modules,'@agentclientprotocol','claude-agent-acp','dist','index.js')
 mkdirSync(dirname(acpEntry),{recursive:true})
 writeFileSync(acpEntry,'')
 const sdk=join(modules,'@anthropic-ai',`claude-agent-sdk-${process.platform}-${process.arch}`)
 mkdirSync(sdk,{recursive:true})
 const cli=join(sdk,windows?'claude.exe':'claude')
 if(windows){
  const node=Bun.which('node')
  if(!node)throw new Error('node executable not found')
  try{linkSync(node,cli)}catch{copyFileSync(node,cli)}
  writeFileSync(join(scratch,'auth'),[
   'const args=process.argv.slice(2)',
   "console.log(`fake-claude auth ${args.join(' ')}`)",
   "process.exit(Number(process.env.FAKE_CLAUDE_EXIT??'0'))",
  ].join('\n'))
 }else{
  writeFileSync(cli,'#!/bin/sh\nprintf \'fake-claude %s\\n\' "$*"\nexit "${FAKE_CLAUDE_EXIT:-0}"\n')
  chmodSync(cli,0o755)
 }
}

function isolatedPath(){
 const bin=join(scratch,'bin')
 mkdirSync(bin,{recursive:true})
 if(windows)return `${shimDir};${join(process.env.SystemRoot!,'System32')}`
 for(const command of ['dirname','tr']){
  const source=Bun.which(command)
  if(source)symlinkSync(source,join(bin,command))
 }
 return `${shimDir}:${bin}`
}

function writeStandaloneCli(label:string,exitCode:number){
 if(windows){
  writeFileSync(join(scratch,'claude.cmd'),`@echo off\r\necho ${label} %*\r\nexit /b ${exitCode}\r\n`)
  return `${shimDir};${scratch};${basePath.slice(shimDir.length+1)}`
 }
 const file=join(scratch,'claude')
 writeFileSync(file,`#!/bin/sh\nprintf '${label} %s\\n' "$*"\nexit ${exitCode}\n`)
 chmodSync(file,0o755)
 return `${shimDir}:${scratch}:${basePath.slice(shimDir.length+1)}`
}

function writeMockBun(){
 if(windows){
  const file=join(scratch,'mock-bun.cmd')
  writeFileSync(file,'@echo off\r\necho %*\r\nexit /b 23\r\n')
  return file
 }
 const file=join(scratch,'mock-bun')
 writeFileSync(file,'#!/bin/sh\nprintf \'%s\\n\' "$*"\nexit 23\n')
 chmodSync(file,0o755)
 return file
}

function runClaude(args:string[],overrides:Record<string,string|undefined>={}){
 const env=cleanEnv({
  TERN_ORCH_BUN:process.execPath,
  TERN_ORCH_CLI:resolve('src','cli.ts'),
  TERN_CLAUDE_ACP:acpEntry,
  CLAUDE_CODE_EXECUTABLE:undefined,
  TERN_PANE:'123',
  TERN_ACP:'',
  TERN_TSP:'',
  TERN_ORCH_TSP_WRAPPED:'',
  TERN_ORCH_NO_WRAP_AGENTS:'',
  LOCALAPPDATA:scratch,
  XDG_DATA_HOME:scratch,
  PATH:basePath,
  ...overrides,
 })
 for(const key of Object.keys(env))if(key!=='PATH'&&key.toLowerCase()==='path')delete env[key]
 for(const key of ['TMUX','STY','ZELLIJ'])if(!(key in overrides))delete env[key]
 return Bun.spawnSync({
  cmd:windows?['cmd.exe','/d','/c','call',join(shimDir,'claude.cmd'),...args]:[join(shimDir,'claude'),...args],
  cwd:scratch,
  env,
 })
}

beforeEach(()=>{
 scratch=mkdtempSync(join(tmpdir(),'tern-claude-auth-'))
 writeFakeBundledCli()
 basePath=isolatedPath()
})
afterEach(()=>rmSync(scratch,{recursive:true,force:true}))

test('claude shim forwards auth status --json to the bundled Claude CLI when no standalone CLI exists',()=>{
 const result=runClaude(['auth','status','--json'])
 expect(result.exitCode).toBe(0)
 expect(result.stdout.toString().trim()).toBe('fake-claude auth status --json')
})

test('claude shim forwards auth login --claudeai and preserves the bundled CLI exit code',()=>{
 const result=runClaude(['auth','login','--claudeai'],{FAKE_CLAUDE_EXIT:'17'})
 expect(result.exitCode).toBe(17)
 expect(result.stdout.toString().trim()).toBe('fake-claude auth login --claudeai')
})

test('claude shim prefers a standalone CLI over the bundled fallback for auth commands',()=>{
 const PATH=writeStandaloneCli('standalone-claude',24)
 for(const args of [['auth','status','--json'],['auth','login','--claudeai']]){
  const result=runClaude(args,{PATH})
  expect(result.exitCode).toBe(24)
  expect(result.stdout.toString().trim()).toBe(`standalone-claude ${args.join(' ')}`)
 }
})

test('claude shim keeps wrapping interactive launches as ACP even when bundled auth is available',()=>{
 const result=runClaude(['--flag','with spaces'],{
  TERN_ORCH_BUN:writeMockBun(),
  TERN_ORCH_CLI:'test cli.ts',
  TERN_ORCH_REAL_TERN:join(scratch,'tern'),
 })
 expect(result.exitCode).toBe(23)
 const output=result.stdout.toString()
 expect(output).toContain('tsp-wrap')
 expect(output).toContain('acp claude --flag')
})
