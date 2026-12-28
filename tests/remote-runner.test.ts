import {test,expect} from 'bun:test'
import {Database} from 'bun:sqlite'
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {RemoteRunner,outputPageBytes,retainedOutputBytes} from '../src/remote-runner'
import {SupervisedProcess} from '../src/supervised-process'
import type {Job} from '../src/remote-policy'

const host='host'
const jobId=(n:number)=>'rj_'+n.toString(16).padStart(32,'0')

async function waitFor<T>(probe:()=>T|undefined|null|false,ms=5000):Promise<T>{
 const deadline=Date.now()+ms
 for(;;){
  const value=probe()
  if(value!==undefined&&value!==null&&value!==false)return value
  if(Date.now()>=deadline)throw new Error('timed out waiting for condition')
  await Bun.sleep(20)
 }
}

function markerPid(path:string){
 try{
  const pid=Number(readFileSync(path,'utf8').trim())
  return Number.isInteger(pid)&&pid>0?pid:undefined
 }catch{return undefined}
}

function alive(pid:number){
 try{process.kill(pid,0);return true}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM'}
}

async function forceKill(pid:number){
 if(process.platform==='win32'){
  try{await Bun.spawn(['taskkill.exe','/pid',String(pid),'/t','/f'],{stdin:'ignore',stdout:'ignore',stderr:'ignore',windowsHide:true}).exited}catch{}
 }
 try{process.kill(process.platform==='win32'?pid:-pid,'SIGKILL')}catch{try{process.kill(pid,'SIGKILL')}catch{}}
}

async function waitJob(runner:RemoteRunner,owner:string,id:string):Promise<Job>{
 const deadline=Date.now()+5000
 for(;;){
  const job=await runner.run(owner,host,'status',{job_id:id})
  if(job.state!=='running')return job
  if(Date.now()>=deadline)throw new Error('job did not finish')
  await Bun.sleep(20)
 }
}

test('exec runs with cleaned environment, closed stdin, cwd and truthful exit states',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 const db=new Database(':memory:')
 const runner=new RemoteRunner(dir,db)
 const saved={TERN_ORCH_DISPATCH_TOKEN:process.env.TERN_ORCH_DISPATCH_TOKEN,TERN_PANE:process.env.TERN_PANE,TERN_WINDOW_KEY:process.env.TERN_WINDOW_KEY}
 try{
  process.env.TERN_ORCH_DISPATCH_TOKEN='broker-secret'
  process.env.TERN_PANE='pane'
  process.env.TERN_WINDOW_KEY='window'
  const script=`const stdin=await Bun.stdin.text();await Bun.write('stdin.txt',stdin);console.log(JSON.stringify({token:process.env.TERN_ORCH_DISPATCH_TOKEN??null,pane:process.env.TERN_PANE??null,key:process.env.TERN_WINDOW_KEY??null}));console.error('err')`
  const id=jobId(1)
  await runner.run('owner',host,'exec',{job_id:id,argv:[process.execPath,'-e',script],cwd:dir,timeout_ms:5000})
  const done=await waitJob(runner,'owner',id)
  expect(done.state).toBe('done')
  expect(done.exitCode).toBe(0)
  expect(JSON.parse(done.stdout!.trim())).toEqual({token:null,pane:null,key:null})
  expect(done.stderr?.trim()).toBe('err')
  expect(existsSync(join(dir,'stdin.txt'))).toBe(true)
  expect(readFileSync(join(dir,'stdin.txt'),'utf8')).toBe('')
  const failedId=jobId(2)
  await runner.run('owner',host,'exec',{job_id:failedId,argv:[process.execPath,'-e','process.exit(7)'],cwd:dir})
  const failed=await waitJob(runner,'owner',failedId)
  expect(failed.state).toBe('failed')
  expect(failed.exitCode).toBe(7)
 }finally{
  for(const [key,value] of Object.entries(saved)){
   if(value===undefined)delete process.env[key]
   else process.env[key]=value
  }
  await runner.close()
  db.close()
  rmSync(dir,{recursive:true,force:true})
 }
})

test('exec is durably deduplicated per owner and rejects mismatched reuse',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 const path=join(dir,'jobs.sqlite')
 const firstDb=new Database(path)
 let secondDb:Database|undefined
 let firstRunner:RemoteRunner|undefined=new RemoteRunner(dir,firstDb)
 let secondRunner:RemoteRunner|undefined
 try{
  const id=jobId(1)
  const request={job_id:id,argv:[process.execPath,'-e','console.log("first")'],cwd:dir,timeout_ms:5000}
  await firstRunner.run('owner',host,'exec',request)
  const done=await waitJob(firstRunner,'owner',id)
  expect(done.state).toBe('done')
  expect(done.stdout?.trim()).toBe('first')
  await firstRunner.close()
  firstRunner=undefined
  firstDb.close()
  secondDb=new Database(path)
  secondRunner=new RemoteRunner(dir,secondDb)
  const replay=await secondRunner.run('owner',host,'exec',request)
  expect(replay).toMatchObject({job_id:id,host,state:'done',startedAt:done.startedAt})
  expect(replay.stdout?.trim()).toBe('first')
  const persisted=await secondRunner.run('owner',host,'output',{job_id:id})
  expect(persisted.text.trim()).toBe('first')
  await expect(secondRunner.run('owner',host,'exec',{...request,argv:[process.execPath,'-e','console.log("second")']})).rejects.toThrow()
  await expect(secondRunner.run('owner',host,'exec',{...request,timeout_ms:100})).rejects.toThrow()
  await expect(secondRunner.run('owner','other-host','exec',request)).rejects.toThrow()
  await secondRunner.run('other-owner',host,'exec',request)
  const other=await waitJob(secondRunner,'other-owner',id)
  expect(other.state).toBe('done')
 }finally{
  await firstRunner?.close()
  await secondRunner?.close()
  try{firstDb.close()}catch{}
  try{secondDb?.close()}catch{}
  rmSync(dir,{recursive:true,force:true})
 }
})

test('restart marks running jobs unknown and cancellation never trusts stale pids',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 const path=join(dir,'jobs.sqlite')
 const marker=join(dir,'pid')
 const script=join(dir,'hold.js')
 writeFileSync(script,`import {writeFileSync} from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)},String(process.pid))\nsetInterval(()=>{},1000)\n`)
 const firstDb=new Database(path)
 const secondDb=new Database(path)
 const firstRunner=new RemoteRunner(dir,firstDb)
 let secondRunner:RemoteRunner|undefined
 let pid:number|undefined
 try{
  const id=jobId(1)
  await firstRunner.run('owner',host,'exec',{job_id:id,argv:[process.execPath,script],cwd:dir})
  pid=await waitFor(()=>markerPid(marker))
  secondRunner=new RemoteRunner(dir,secondDb)
  const status=await secondRunner.run('owner',host,'status',{job_id:id})
  expect(status.state).toBe('unknown')
  expect(status.error).toBeTruthy()
  const cancelled=await secondRunner.run('owner',host,'cancel',{job_id:id})
  expect(cancelled.state).toBe('unknown')
  await Bun.sleep(100)
  expect(alive(pid)).toBe(true)
  await firstRunner.close()
  await waitFor(()=>!alive(pid!))
 }finally{
  if(pid&&alive(pid))await forceKill(pid)
  await secondRunner?.close()
  await firstRunner.close()
  try{firstDb.close()}catch{}
  try{secondDb.close()}catch{}
  rmSync(dir,{recursive:true,force:true})
 }
})

test('output retains a bounded tail and pages it with explicit truncation',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 const db=new Database(':memory:')
 const runner=new RemoteRunner(dir,db)
 try{
  const id=jobId(1)
  const payload=retainedOutputBytes+4096
  const script=`process.stdout.write('HEAD'+'x'.repeat(${payload})+'TAIL')`
  await runner.run('owner',host,'exec',{job_id:id,argv:[process.execPath,'-e',script],cwd:dir,timeout_ms:5000})
  const job=await waitJob(runner,'owner',id)
  expect(job.state).toBe('done')
  expect(job.stdout?.length).toBe(retainedOutputBytes)
  expect(job.stdout!.endsWith('TAIL')).toBe(true)
  expect(job.stdout!.includes('HEAD')).toBe(false)
  let offset=0,pages=0,first:any
  let collected=''
  for(;;){
   const page=await runner.run('owner',host,'output',{job_id:id,offset})
   if(pages===0)first=page
   expect(page.stream).toBe('stdout')
   expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(outputPageBytes)
   expect(page.next_offset).toBe(offset+page.text.length)
   collected+=page.text
   pages++
   if(!page.has_more)break
   offset=page.next_offset
   if(pages>16)throw new Error('pagination did not terminate')
  }
  expect(pages).toBeGreaterThan(1)
  expect(collected).toBe(job.stdout!)
  expect(first.truncated).toBe(true)
  expect(first.dropped_bytes).toBe('HEAD'.length+payload+'TAIL'.length-retainedOutputBytes)
  const end=await runner.run('owner',host,'output',{job_id:id,offset:collected.length+100})
  expect(end).toMatchObject({text:'',offset:collected.length,next_offset:collected.length,has_more:false})
  const stderr=await runner.run('owner',host,'output',{job_id:id,stream:'stderr'})
  expect(stderr).toMatchObject({stream:'stderr',text:'',has_more:false,truncated:false,dropped_bytes:0})
 }finally{
  await runner.close()
  db.close()
  rmSync(dir,{recursive:true,force:true})
 }
})

test('cancel kills the process tree and leaves finished jobs unchanged',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 const db=new Database(':memory:')
 const runner=new RemoteRunner(dir,db)
 const marker=join(dir,'child.pid')
 const script=join(dir,'tree.js')
 writeFileSync(script,`import {writeFileSync} from 'node:fs'
const child=Bun.spawn([process.execPath,'-e','setInterval(()=>{},1000)'],{stdin:'ignore',stdout:'ignore',stderr:'ignore'})
writeFileSync(${JSON.stringify(marker)},String(child.pid))
setInterval(()=>{},1000)
`)
 let childPid:number|undefined
 try{
  const id=jobId(1)
  await runner.run('owner',host,'exec',{job_id:id,argv:[process.execPath,script],cwd:dir})
  childPid=await waitFor(()=>markerPid(marker))
  const cancelled=await runner.run('owner',host,'cancel',{job_id:id})
  expect(cancelled.state).toBe('cancelled')
  expect(cancelled.endedAt).toBeGreaterThanOrEqual(cancelled.startedAt)
  await waitFor(()=>!alive(childPid!))
  expect(alive(childPid)).toBe(false)
  const doneId=jobId(2)
  await runner.run('owner',host,'exec',{job_id:doneId,argv:[process.execPath,'-e','console.log("ok")'],cwd:dir})
  const finished=await waitJob(runner,'owner',doneId)
  const again=await runner.run('owner',host,'cancel',{job_id:doneId})
  expect(again.state).toBe('done')
  expect(again.stdout?.trim()).toBe('ok')
 }finally{
  if(childPid&&alive(childPid))await forceKill(childPid)
  await runner.close()
  db.close()
  rmSync(dir,{recursive:true,force:true})
 }
})

test('windows grace termination reports exited for a self-expiring process',async()=>{
 if(process.platform!=='win32')return
 const dir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 const proc=new SupervisedProcess([process.execPath,'-e','setTimeout(()=>process.exit(0),20)'],{cwd:dir})
 try{
  expect(await proc.terminate({graceMs:1000})).toBe('exited')
 }finally{
  try{proc.proc.kill()}catch{}
  await proc.exited.catch(()=>{})
  rmSync(dir,{recursive:true,force:true})
 }
})

test('windows immediate termination on a self-expired process avoids stale taskkill',async()=>{
 if(process.platform!=='win32')return
 const dir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 const proc=new SupervisedProcess([process.execPath,'-e','process.exit(0)'],{cwd:dir})
 try{
  await proc.exited
  expect(proc.running).toBe(false)
  expect(await proc.terminate({immediate:true})).toBe('exited')
 }finally{
  try{proc.proc.kill()}catch{}
  await proc.exited.catch(()=>{})
  rmSync(dir,{recursive:true,force:true})
 }
})

test('windows immediate termination skips grace and kills the child tree',async()=>{
 if(process.platform!=='win32')return
 const dir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 const marker=join(dir,'child.pid')
 const script=join(dir,'launcher.js')
 writeFileSync(script,`import {writeFileSync} from 'node:fs'
const child=Bun.spawn([process.execPath,'-e','setInterval(()=>{},1000)'],{stdin:'ignore',stdout:'ignore',stderr:'ignore'})
writeFileSync(${JSON.stringify(marker)},String(child.pid))
setInterval(()=>{},1000)
Bun.stdin.text().then(()=>process.exit(0))
`)
 const proc=new SupervisedProcess([process.execPath,script],{cwd:dir})
 let childPid:number|undefined
 try{
  childPid=await waitFor(()=>markerPid(marker))
  const verdict=await proc.terminate({immediate:true})
  expect(verdict).toBe('exited')
  await waitFor(()=>!alive(childPid!))
  expect(alive(childPid)).toBe(false)
 }finally{
  if(childPid&&alive(childPid))await forceKill(childPid)
  try{proc.proc.kill()}catch{}
  await proc.exited.catch(()=>{})
  rmSync(dir,{recursive:true,force:true})
 }
})

test('timeout terminates the job and records timed_out',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 const db=new Database(':memory:')
 const runner=new RemoteRunner(dir,db)
 try{
  const id=jobId(1)
  await runner.run('owner',host,'exec',{job_id:id,argv:[process.execPath,'-e','setInterval(()=>{},1000)'],cwd:dir,timeout_ms:150})
  const timed=await waitJob(runner,'owner',id)
  expect(timed.state).toBe('timed_out')
  expect(timed.timeout_ms).toBe(150)
  expect(timed.endedAt).toBeGreaterThanOrEqual(timed.startedAt)
  expect(typeof timed.exitCode).toBe('number')
 }finally{
  await runner.close()
  db.close()
  rmSync(dir,{recursive:true,force:true})
 }
})

test('unverifiable termination is reported as unknown',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 const db=new Database(':memory:')
 const runner=new RemoteRunner(dir,db)
 const original=SupervisedProcess.prototype.terminate
 try{
  SupervisedProcess.prototype.terminate=async function(this:SupervisedProcess){
   await original.call(this)
   return 'unverifiable' as const
  }
  const id=jobId(1)
  await runner.run('owner',host,'exec',{job_id:id,argv:[process.execPath,'-e','setInterval(()=>{},1000)'],cwd:dir})
  const result=await runner.run('owner',host,'cancel',{job_id:id})
  expect(result.state).toBe('unknown')
  expect(result.error).toContain('could not be verified')
  expect(result.endedAt).toBeGreaterThanOrEqual(result.startedAt)
 }finally{
  SupervisedProcess.prototype.terminate=original
  await runner.close()
  db.close()
  rmSync(dir,{recursive:true,force:true})
 }
})
