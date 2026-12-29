import {test,expect,spyOn} from 'bun:test'
import {existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,unlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join,resolve} from 'node:path'
import type {Subprocess} from 'bun'
import {startRemoteHelper,type RemoteHelper} from '../src/remote-helper'

const windows=process.platform==='win32'

type Behavior='ok'|'ctl-load-fail'|'ctl-run-fail'|'serve-exit'|'hosts-fail'
type FakeCall={cmd:string[];env:Record<string,string>;cwd:string;signal?:AbortSignal;timeout?:number}
type SpawnShape={cmd:string[];env:Record<string,string>;cwd:string;signal?:AbortSignal;timeout?:number}

function doneProcess(stdout:string,code:number){
 return{
  exited:Promise.resolve(code),
  exitCode:code,
  stdout:new Response(stdout).body!,
  stderr:null,
  kill(){},
 } as unknown as Subprocess
}

function fakeTern(behavior:Behavior,hostsOutput:string){
 const calls:FakeCall[]=[]
 let serve:{
  proc:Subprocess
  exitCode:number|null
  socketPath:string
  exit(code:number):void
 }|undefined
 const spawn=spyOn(Bun,'spawn').mockImplementation(((options:SpawnShape)=>{
  const cmd=options.cmd
  calls.push({cmd,env:options.env,cwd:options.cwd,signal:options.signal,timeout:options.timeout})
  const mode=cmd[1]
  if(mode==='serve'){
   const control=cmd.indexOf('--control')
   const socketPath=resolve(options.cwd,cmd[control+1])
   const deferred=Promise.withResolvers<number>()
   let exitCode:number|null=null
   const exit=(code:number)=>{
    if(exitCode!==null)return
    exitCode=code
    try{unlinkSync(socketPath)}catch{}
    deferred.resolve(code)
   }
   const proc={
    exited:deferred.promise,
    stdout:null,
    stderr:null,
    kill(){exit(137)},
   } as unknown as Subprocess
   Object.defineProperty(proc,'exitCode',{get:()=>exitCode})
   serve={proc,get exitCode(){return exitCode},socketPath,exit}
   if(behavior==='serve-exit')exit(7)
   else writeFileSync(socketPath,'')
   return proc
  }
  if(mode==='ctl'){
   const control=cmd.indexOf('--control')
   const words=cmd.slice(control+2)
   let stdout=JSON.stringify({ok:true}),code=0
   if(words[0]==='quit')serve?.exit(0)
   else if(behavior==='ctl-load-fail'&&words[0]==='plugins'&&words[1]==='load'){
    stdout=JSON.stringify({ok:false,error:'plugin failed to load'})
   }else if(behavior==='ctl-run-fail'&&words[0]==='plugins'&&words[1]==='run'){
    stdout=JSON.stringify({ok:false,error:'bridge action failed'})
    code=1
   }
   return doneProcess(stdout,code)
  }
  if(mode==='remote'&&cmd[2]==='hosts'){
   if(behavior==='hosts-fail')return doneProcess('',3)
   return doneProcess(hostsOutput,0)
  }
  return doneProcess('',2)
 }) as unknown as typeof Bun.spawn)
 return{calls,restore:()=>spawn.mockRestore(),get serve(){return serve}}
}

function decodePathArg(value:string){
 const trimmed=value.trim()
 return trimmed.startsWith('"')?JSON.parse(trimmed):trimmed
}

function setup(){
 const scratch=mkdtempSync(join(tmpdir(),'tern-helper-test-'))
 return{scratch,cleanup:()=>rmSync(scratch,{recursive:true,force:true,maxRetries:5,retryDelay:50})}
}

test('starts an isolated helper, loads only the bridge window plugin, and parses saved hosts',async()=>{
 const hosts=[
  '# saved hosts',
  'laptop\tWork Laptop',
  'desktop',
  '  spaced-host\t  Alias With Spaces  ',
  'bad host\tnot an address',
  '\tmissing-address',
  'bad\t',
  'duplicate\tFirst',
  'duplicate\tSecond',
  '',
 ].join('\r\n')
 const f=setup()
 const fake=fakeTern('ok',hosts)
 let helper:RemoteHelper|undefined
 const previousConfig=process.env.TERN_CONFIG_DIR
 const userConfig=join(f.scratch,'user-config')
 process.env.TERN_CONFIG_DIR=userConfig
 try{
  const exe=join(f.scratch,'tern.com'),sibling=join(f.scratch,'tern.exe')
  writeFileSync(exe,'')
  writeFileSync(sibling,'')
  const controller=new AbortController()
  const brokerUrl='http://127.0.0.1:4321'
  const secret='helper-secret-value'
  helper=await startRemoteHelper(exe,brokerUrl,secret,controller.signal)
  expect(helper.hosts).toEqual([
   {address:'laptop',name:'Work Laptop'},
   {address:'desktop'},
   {address:'spaced-host',name:'Alias With Spaces'},
   {address:'duplicate',name:'First'},
  ])
  const serve=fake.calls.find(call=>call.cmd[1]==='serve')
  const load=fake.calls.find(call=>call.cmd[1]==='ctl'&&call.cmd.includes('load'))
  const run=fake.calls.find(call=>call.cmd[1]==='ctl'&&call.cmd.includes('run'))
  const hostsCall=fake.calls.find(call=>call.cmd[1]==='remote')
  expect(serve).toBeDefined()
  expect(load).toBeDefined()
  expect(run).toBeDefined()
  expect(hostsCall).toBeDefined()
  expect(serve!.cmd[0]).toBe(windows?sibling:exe)
  expect(load!.cmd[0]).toBe(exe)
  expect(run!.cmd[0]).toBe(exe)
  expect(hostsCall!.cmd[0]).toBe(exe)
  expect(run!.cmd.slice(run!.cmd.indexOf('--control')+2)).toEqual(['plugins','run','plugin.tern-orchestration.bridge'])
  const pluginArg=load!.cmd[load!.cmd.indexOf('--control')+4]
  expect(pluginArg).not.toContain('\\')
  const pluginDir=decodePathArg(pluginArg)
  const root=dirname(pluginDir)
  expect(resolve(serve!.cwd)).toBe(resolve(root))
  expect(resolve(load!.cwd)).toBe(resolve(root))
  expect(resolve(hostsCall!.cwd)).toBe(resolve(root))
  expect(resolve(root,serve!.cmd[serve!.cmd.indexOf('--control')+1])).toBe(resolve(join(root,'s')))
  expect(resolve(serve!.cmd[serve!.cmd.indexOf('--out')+1])).toBe(resolve(join(root,'o')))
  expect(resolve(root,load!.cmd[load!.cmd.indexOf('--control')+1])).toBe(resolve(join(root,'s')))
  expect(serve!.cmd).not.toContain(secret)
  expect(serve!.env.TERN_ORCH_BRIDGE_URL).toBe(brokerUrl)
  expect(serve!.env.TERN_ORCH_BRIDGE_SECRET).toBe(secret)
  expect(serve!.env.TERN_CONFIG_DIR).toBe(userConfig)
  if(windows)expect(serve!.env.STENCIL_GPU_API).toBe('gl')
  for(const call of [load!,run!,hostsCall!]){
   expect(call.cmd).not.toContain(secret)
   expect(call.env.TERN_ORCH_BRIDGE_SECRET).toBeUndefined()
   expect(call.env.TERN_ORCH_BRIDGE_URL).toBeUndefined()
   expect(call.env.TERN_CONFIG_DIR).toBe(userConfig)
  }
  expect(readdirSync(pluginDir).sort()).toEqual(['plugin.toml','window.luau'])
  const manifest=readFileSync(join(pluginDir,'plugin.toml'),'utf8')
  expect(manifest).toContain('id = "tern-orchestration"')
  expect(manifest).toContain('window = "window.luau"')
  const source=readFileSync(join(import.meta.dir,'..','plugin','remote-bridge.luau'),'utf8')
  expect(readFileSync(join(pluginDir,'window.luau'),'utf8')).toBe(source)
  expect(existsSync(root)).toBe(true)
  expect(existsSync(join(root,'s'))).toBe(true)
  await helper.close()
  expect(await helper.exited).toBe(0)
  expect(existsSync(root)).toBe(false)
  await helper.close()
  expect(fake.calls.some(call=>call.cmd[1]==='ctl'&&call.cmd.includes('quit'))).toBe(true)
 }finally{
  await helper?.close().catch(()=>{})
  fake.restore()
  if(previousConfig===undefined)delete process.env.TERN_CONFIG_DIR
  else process.env.TERN_CONFIG_DIR=previousConfig
  f.cleanup()
 }
})

test('rejects a failed plugin load and cleans up the serve child and temp directory',async()=>{
 const f=setup()
 const fake=fakeTern('ctl-load-fail','')
 try{
  const controller=new AbortController()
  const secret='cleanup-secret-value'
  let failure:unknown
  try{await startRemoteHelper(join(f.scratch,'tern.com'),'http://127.0.0.1:4321',secret,controller.signal)}
  catch(error){failure=error}
  expect(failure).toBeInstanceOf(Error)
  expect((failure as Error).message).toContain('plugin failed to load')
  expect((failure as Error).message).not.toContain(secret)
  const serve=fake.calls.find(call=>call.cmd[1]==='serve')
  expect(serve).toBeDefined()
  const root=dirname(serve!.cmd[serve!.cmd.indexOf('--out')+1])
  expect(existsSync(root)).toBe(false)
  expect(fake.serve?.exitCode).toBe(0)
 }finally{
  fake.restore()
  f.cleanup()
 }
})

test('rejects a failed bridge run and cleans up',async()=>{
 const f=setup()
 const fake=fakeTern('ctl-run-fail','')
 try{
  await expect(startRemoteHelper(join(f.scratch,'tern.com'),'http://127.0.0.1:4321','secret-value',new AbortController().signal)).rejects.toThrow('bridge action failed')
  const serve=fake.calls.find(call=>call.cmd[1]==='serve')
  const root=dirname(serve!.cmd[serve!.cmd.indexOf('--out')+1])
  expect(existsSync(root)).toBe(false)
  expect(fake.serve?.exitCode).toBe(0)
 }finally{
  fake.restore()
  f.cleanup()
 }
})

test('cleans up when serve exits before the control socket is ready',async()=>{
 const f=setup()
 const fake=fakeTern('serve-exit','')
 try{
  await expect(startRemoteHelper(join(f.scratch,'tern.com'),'http://127.0.0.1:4321','secret-value',new AbortController().signal)).rejects.toThrow('exited before the control socket was ready')
  const serve=fake.calls.find(call=>call.cmd[1]==='serve')
  const root=dirname(serve!.cmd[serve!.cmd.indexOf('--out')+1])
  expect(existsSync(root)).toBe(false)
  expect(fake.serve?.exitCode).toBe(7)
 }finally{
  fake.restore()
  f.cleanup()
 }
})

test('rejects a failed host listing and cleans up',async()=>{
 const f=setup()
 const fake=fakeTern('hosts-fail','')
 try{
  await expect(startRemoteHelper(join(f.scratch,'tern.com'),'http://127.0.0.1:4321','secret-value',new AbortController().signal)).rejects.toThrow('tern remote hosts failed (3)')
  const serve=fake.calls.find(call=>call.cmd[1]==='serve')
  const root=dirname(serve!.cmd[serve!.cmd.indexOf('--out')+1])
  expect(existsSync(root)).toBe(false)
  expect(fake.serve?.exitCode).toBe(0)
 }finally{
  fake.restore()
  f.cleanup()
 }
})

test('aborting the signal after startup closes the helper',async()=>{
 const f=setup()
 const fake=fakeTern('ok','host\tName\n')
 let helper:RemoteHelper|undefined
 try{
  const controller=new AbortController()
  helper=await startRemoteHelper(join(f.scratch,'tern.com'),'http://127.0.0.1:4321','secret-value',controller.signal)
  const serve=fake.calls.find(call=>call.cmd[1]==='serve')
  const root=dirname(serve!.cmd[serve!.cmd.indexOf('--out')+1])
  controller.abort()
  expect(await helper.exited).toBe(0)
  await helper.close()
  expect(existsSync(root)).toBe(false)
 }finally{
  await helper?.close().catch(()=>{})
  fake.restore()
  f.cleanup()
 }
})
