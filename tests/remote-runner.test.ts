import {test,expect} from 'bun:test'
import {Database} from 'bun:sqlite'
import {existsSync,mkdtempSync,readdirSync,readFileSync,rmSync,unlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {RemoteRunner,outputPageBytes,retainedOutputBytes} from '../src/remote-runner'
import {SupervisedProcess} from '../src/supervised-process'
import {envArg,envDigest,type Job} from '../src/remote-policy'

const host='host'
const jobId=(n:number)=>'rj_'+n.toString(16).padStart(32,'0')

async function waitFor<T>(probe:()=>T|undefined|null|false|Promise<T|undefined|null|false>,ms=5000):Promise<T>{
 const deadline=Date.now()+ms
 for(;;){
  const value=await probe()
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

test('env validation canonicalizes keys and protects inherited orchestration settings',()=>{
 expect(envArg({})).toBeUndefined()
 expect(envDigest({})).toBeNull()
 expect(envDigest(undefined)).toBeNull()
 expect(Object.keys(envArg({Z:'',A:'a=b'})!)).toEqual(['A','Z'])
 expect(envDigest({Z:'',A:'a=b'})).toBe(envDigest({A:'a=b',Z:''}))
 for(const value of [null,[],42,'bad',{'':'x'},{'A=B':'x'},{'A\0B':'x'},{A:'x\0'},{A:1},{A:null},{A:undefined}])expect(()=>envArg(value)).toThrow('invalid env')
 for(const key of ['tern_ORCH_token','TERN_emoji_path','Tern_Pane','tern_window_pane','TERN_WINDOW_KEY'])expect(()=>envArg({[key]:'x'})).toThrow('invalid env')
 const mixed={Path:'a',PATH:'b'}
 if(process.platform==='win32')expect(()=>envArg(mixed)).toThrow('invalid env')
 else expect(envArg(mixed)).toEqual(mixed)
})

test('exec overrides only the requested child environment and stores only its digest',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 const db=new Database(':memory:')
 const runner=new RemoteRunner(dir,db)
 const saved=process.env.REMOTE_RUNNER_TEST
 try{
  process.env.REMOTE_RUNNER_TEST='parent'
  const key=process.platform==='win32'?'Remote_Runner_Test':'REMOTE_RUNNER_TEST'
  const env={[key]:'child-only-value',EXTRA:''}
  const script='console.log(JSON.stringify([process.env.REMOTE_RUNNER_TEST.length,process.env.EXTRA===""]))'
  const request={job_id:jobId(1),argv:[process.execPath,'-e',script],cwd:dir}
  await expect(runner.run('owner',host,'exec',{...request,env:{TERN_PANE:'bad'}})).rejects.toThrow('invalid env')
  const started=await runner.run('owner',host,'exec',{...request,env})
  expect(process.env.REMOTE_RUNNER_TEST).toBe('parent')
  await runner.run('owner',host,'exec',{...request,job_id:jobId(2)})
  const done=await waitJob(runner,'owner',request.job_id)
  expect(JSON.parse(done.stdout!)).toEqual(['child-only-value'.length,true])
  expect(JSON.parse((await waitJob(runner,'owner',jobId(2))).stdout!)[0]).toBe('parent'.length)
  const row=db.query('SELECT * FROM remote_runner_jobs WHERE job_id=?').get(request.job_id)
  expect(row).toMatchObject({env_digest:envDigest(env)})
  expect(JSON.stringify([started,done,row])).not.toContain('child-only-value')
  const replay=await runner.run('owner',host,'exec',{...request,env:{EXTRA:'',[key]:'child-only-value'}})
  expect(replay.startedAt).toBe(done.startedAt)
  await expect(runner.run('owner',host,'exec',{...request,env:{...env,EXTRA:'changed'}})).rejects.toThrow('different request')
  await expect(runner.run('owner',host,'exec',request)).rejects.toThrow('different request')
 }finally{
  if(saved===undefined)delete process.env.REMOTE_RUNNER_TEST
  else process.env.REMOTE_RUNNER_TEST=saved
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
 writeFileSync(script,`import {writeFileSync} from 'node:fs'\nconsole.log('before-restart')\nwriteFileSync(${JSON.stringify(marker)},String(process.pid))\nsetInterval(()=>{},1000)\n`)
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
  const output=await waitFor(async()=>{
   const page=await secondRunner!.run('owner',host,'output',{job_id:id})
   return page.text.includes('before-restart')?page:undefined
  })
  expect(output.text).toContain('before-restart')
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

test('full disk logs page by byte offset without splitting multibyte content',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 const db=new Database(':memory:')
 const runner=new RemoteRunner(dir,db)
 const unit='é😀漢'
 const repeat=Math.ceil((retainedOutputBytes+outputPageBytes*2+2048)/Buffer.byteLength(unit))
 const expected='HEAD'+unit.repeat(repeat)+'TAIL'
 const errExpected='ERR'+unit.repeat(repeat)+'tail!'
 try{
  const id=jobId(1)
  const script=`const unit=${JSON.stringify(unit)};const repeat=${repeat};process.stdout.write('HEAD'+unit.repeat(repeat)+'TAIL');process.stderr.write('ERR'+unit.repeat(repeat)+'tail!')`
  await runner.run('owner',host,'exec',{job_id:id,argv:[process.execPath,'-e',script],cwd:dir,timeout_ms:5000})
  const job=await waitJob(runner,'owner',id)
  expect(job.state).toBe('done')
  expect(Buffer.byteLength(job.stdout!)).toBeLessThanOrEqual(retainedOutputBytes)
  expect(job.stdout!.includes('\uFFFD')).toBe(false)
  expect(job.stdout!.endsWith('TAIL')).toBe(true)
  expect(job.stdout!.includes('HEAD')).toBe(false)
  expect(Buffer.byteLength(job.stderr!)).toBeLessThanOrEqual(retainedOutputBytes)
  expect(job.stderr!.endsWith('tail!')).toBe(true)
  expect(job.stderr!.includes('ERR')).toBe(false)
  expect(job.stderr!.includes('\uFFFD')).toBe(false)
  let offset=0,pages=0,first:any,collected=''
  for(;;){
   const page=await runner.run('owner',host,'output',{job_id:id,offset})
   if(pages===0)first=page
   expect(page.stream).toBe('stdout')
   expect(page.offset).toBe(offset)
   expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(outputPageBytes)
   expect(page.next_offset).toBe(page.offset+Buffer.byteLength(page.text))
   expect(page.text).not.toContain('\uFFFD')
   collected+=page.text
   pages++
   if(!page.has_more)break
   expect(page.next_offset).toBeGreaterThan(offset)
   offset=page.next_offset
   if(pages>64)throw new Error('pagination did not terminate')
  }
  expect(pages).toBeGreaterThan(2)
  expect(collected).toBe(expected)
  expect(first).toMatchObject({offset:0,truncated:false,dropped_bytes:0})
  const inside=await runner.run('owner',host,'output',{job_id:id,offset:5})
  expect(inside.offset).toBe(6)
  expect(inside.text.startsWith('😀漢')).toBe(true)
  expect(inside.text).not.toContain('\uFFFD')
  expect(Buffer.byteLength(inside.text)).toBeLessThanOrEqual(outputPageBytes)
  const size=Buffer.byteLength(expected)
  const end=await runner.run('owner',host,'output',{job_id:id,offset:size+100})
  expect(end).toMatchObject({text:'',offset:size,next_offset:size,has_more:false,truncated:false,dropped_bytes:0})
  let errOffset=0,errPages=0,firstErr:any,errCollected=''
  for(;;){
   const page=await runner.run('owner',host,'output',{job_id:id,stream:'stderr',offset:errOffset})
   if(errPages===0)firstErr=page
   expect(page.stream).toBe('stderr')
   expect(page.offset).toBe(errOffset)
   expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(outputPageBytes)
   expect(page.next_offset).toBe(errOffset+Buffer.byteLength(page.text))
   expect(page.text).not.toContain('\uFFFD')
   errCollected+=page.text
   errPages++
   if(!page.has_more)break
   errOffset=page.next_offset
   if(errPages>64)throw new Error('stderr pagination did not terminate')
  }
  expect(errPages).toBeGreaterThan(2)
  expect(errCollected).toBe(errExpected)
  expect(firstErr).toMatchObject({offset:0,truncated:false,dropped_bytes:0})
 }finally{
  await runner.close()
  db.close()
  rmSync(dir,{recursive:true,force:true})
 }
})

test('live logs page while running and keep split multibyte bytes intact',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 const db=new Database(':memory:')
 const runner=new RemoteRunner(dir,db)
 const release=join(dir,'release')
 const script=join(dir,'split.js')
 writeFileSync(script,`import {existsSync} from 'node:fs'
process.stdout.write('start-')
const bytes=Buffer.from('é😀漢','utf8')
process.stdout.write(bytes.subarray(0,1))
while(!existsSync(${JSON.stringify(release)}))await Bun.sleep(20)
process.stdout.write(bytes.subarray(1))
process.stdout.write('-mid')
setInterval(()=>{},1000)
`)
 try{
  const id=jobId(1)
  await runner.run('owner',host,'exec',{job_id:id,argv:[process.execPath,script],cwd:dir})
  const first=await waitFor(async()=>{
   const job=await runner.run('owner',host,'status',{job_id:id})
   if(!job.stdout?.includes('start-'))return undefined
   const page=await runner.run('owner',host,'output',{job_id:id})
   return page.text==='start-'?page:undefined
  })
  expect(first).toMatchObject({offset:0,next_offset:Buffer.byteLength('start-'),has_more:false,text:'start-',truncated:false,dropped_bytes:0})
  writeFileSync(release,'go')
  const rest=await waitFor(async()=>{
   const page=await runner.run('owner',host,'output',{job_id:id,offset:Buffer.byteLength('start-')})
   return page.text.includes('-mid')?page:undefined
  })
  expect(rest.offset).toBe(Buffer.byteLength('start-'))
  expect(rest.text.startsWith('é😀漢-mid')).toBe(true)
  expect(rest.text).not.toContain('\uFFFD')
  const whole=await runner.run('owner',host,'output',{job_id:id})
  expect(whole.text).toBe('start-é😀漢-mid')
  expect(whole.next_offset).toBe(Buffer.byteLength('start-é😀漢-mid'))
  expect(whole.has_more).toBe(false)
  const cancelled=await runner.run('owner',host,'cancel',{job_id:id})
  expect(cancelled.state).toBe('cancelled')
 }finally{
  await runner.close()
  db.close()
  rmSync(dir,{recursive:true,force:true})
 }
})

test('active status reports raw byte totals and omits only unchanged tails',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 const db=new Database(':memory:')
 const runner=new RemoteRunner(dir,db)
 const releaseStdout=join(dir,'release-stdout')
 const releaseStderr=join(dir,'release-stderr')
 const releaseExit=join(dir,'release-exit')
 const script=join(dir,'poll.js')
 writeFileSync(script,`import {existsSync} from 'node:fs'
process.stdout.write('é')
while(!existsSync(${JSON.stringify(releaseStdout)}))await Bun.sleep(10)
process.stdout.write('😀')
while(!existsSync(${JSON.stringify(releaseStderr)}))await Bun.sleep(10)
process.stderr.write('漢')
while(!existsSync(${JSON.stringify(releaseExit)}))await Bun.sleep(10)
process.stdout.write('!')
`)
 try{
  const id=jobId(1)
  await runner.run('owner',host,'exec',{job_id:id,argv:[process.execPath,script],cwd:dir,timeout_ms:5000})
  const first=await waitFor(async()=>{
   const status=await runner.run('owner',host,'status',{job_id:id})
   return status.stdout==='é'?status:undefined
  })
  expect(first).toMatchObject({state:'running',stdout:'é',stderr:'',stdout_bytes:2,stderr_bytes:0})
  const unchanged=await runner.run('owner',host,'status',{job_id:id,known_stdout:'2',known_stderr:'0'})
  expect(unchanged).toMatchObject({state:'running',stdout_bytes:2,stderr_bytes:0})
  expect('stdout' in unchanged).toBe(false)
  expect('stderr' in unchanged).toBe(false)
  writeFileSync(releaseStdout,'go')
  const stdoutChanged=await waitFor(async()=>{
   const status=await runner.run('owner',host,'status',{job_id:id,known_stdout:'2',known_stderr:'0'})
   return status.stdout_bytes===6?status:undefined
  })
  expect(stdoutChanged).toMatchObject({stdout:'é😀',stdout_bytes:6,stderr_bytes:0})
  expect('stderr' in stdoutChanged).toBe(false)
  writeFileSync(releaseStderr,'go')
  const stderrChanged=await waitFor(async()=>{
   const status=await runner.run('owner',host,'status',{job_id:id,known_stdout:'6',known_stderr:'0'})
   return status.stderr_bytes===3?status:undefined
  })
  expect(stderrChanged).toMatchObject({stderr:'漢',stdout_bytes:6,stderr_bytes:3})
  expect('stdout' in stderrChanged).toBe(false)
  writeFileSync(releaseExit,'go')
  const done=await waitJob(runner,'owner',id)
  expect(done).toMatchObject({state:'done',stdout:'é😀!',stderr:'漢'})
  const terminal=await runner.run('owner',host,'status',{job_id:id,known_stdout:String(Buffer.byteLength('é😀!')),known_stderr:'3'})
  expect(terminal).toMatchObject({state:'done',stdout:'é😀!',stderr:'漢'})
 }finally{
  await runner.close()
  db.close()
  rmSync(dir,{recursive:true,force:true})
 }
})

test('active status byte totals include dropped bytes and reject invalid known counts',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 const db=new Database(':memory:')
 const runner=new RemoteRunner(dir,db)
 const unit='é😀漢'
 const repeat=Math.ceil((retainedOutputBytes+outputPageBytes)/Buffer.byteLength(unit))
 const expected=unit.repeat(repeat)
 const total=Buffer.byteLength(expected)
 const script=join(dir,'large.js')
 writeFileSync(script,`process.stdout.write(${JSON.stringify(expected)});setInterval(()=>{},1000)
`)
 try{
  const id=jobId(1)
  await runner.run('owner',host,'exec',{job_id:id,argv:[process.execPath,script],cwd:dir,timeout_ms:5000})
  const status=await waitFor(async()=>{
   const current=await runner.run('owner',host,'status',{job_id:id})
   return current.stdout_bytes===total?current:undefined
  })
  expect(status.state).toBe('running')
  expect(status.stdout_bytes).toBe(total)
  expect(status.stderr_bytes).toBe(0)
  expect(Buffer.byteLength(status.stdout!)).toBeLessThanOrEqual(retainedOutputBytes)
  expect(status.stdout).not.toContain('\uFFFD')
  const omitted=await runner.run('owner',host,'status',{job_id:id,known_stdout:String(total),known_stderr:'0'})
  expect(omitted).toMatchObject({state:'running',stdout_bytes:total,stderr_bytes:0})
  expect('stdout' in omitted).toBe(false)
  expect('stderr' in omitted).toBe(false)
  for(const bad of ['-1','01','+1','1.0','',' 1','1e3','9007199254740992',1,null]){
   await expect(runner.run('owner',host,'status',{job_id:id,known_stdout:bad})).rejects.toThrow('invalid request')
   await expect(runner.run('owner',host,'status',{job_id:id,known_stderr:bad})).rejects.toThrow('invalid request')
  }
  await expect(runner.run('owner',host,'cancel',{job_id:id,known_stdout:'0'})).rejects.toThrow('invalid request')
  await expect(runner.run('owner',host,'cancel',{job_id:id,known_stderr:'0'})).rejects.toThrow('invalid request')
  const cancelled=await runner.run('owner',host,'cancel',{job_id:id})
  expect(cancelled.state).toBe('cancelled')
  expect(cancelled.stdout).toBeDefined()
  expect(cancelled.stderr).toBe('')
 }finally{
  await runner.close()
  db.close()
  rmSync(dir,{recursive:true,force:true})
 }
})

 test('descendant-held stdout reports capture truncation explicitly',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 const db=new Database(':memory:')
 const runner=new RemoteRunner(dir,db)
 const marker=join(dir,'child.pid')
 const script=join(dir,'descendant.js')
 writeFileSync(script,`import {spawn} from 'node:child_process'
import {writeFileSync} from 'node:fs'
const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore','inherit','ignore'],detached:true})
child.unref()
writeFileSync(${JSON.stringify(marker)},String(child.pid))
process.stdout.write('before-hold\\n',()=>process.exit(0))
`)
 let childPid:number|undefined
 try{
  const id=jobId(1)
  await runner.run('owner',host,'exec',{job_id:id,argv:[process.execPath,script],cwd:dir})
  childPid=await waitFor(()=>markerPid(marker))
  const done=await waitJob(runner,'owner',id)
  expect(done.state).toBe('done')
  expect(done.error).toContain('truncated')
  const page=await runner.run('owner',host,'output',{job_id:id})
  expect(page.text).toContain('before-hold')
  expect(page.truncated).toBe(true)
 }finally{
  if(childPid&&alive(childPid))await forceKill(childPid)
  await runner.close()
  db.close()
  rmSync(dir,{recursive:true,force:true})
 }
})

test('log paths are opaque and isolated per owner',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 const db=new Database(':memory:')
 const runner=new RemoteRunner(dir,db)
 const ownerA='["project-secret","alice"]'
 const ownerB='["project-secret","bob"]'
 const ownerC='["project-secret","carol"]'
 try{
  const id=jobId(1)
  const run=async(owner:string,text:string)=>{
   await runner.run(owner,host,'exec',{job_id:id,argv:[process.execPath,'-e',`console.log(${JSON.stringify(text)})`],cwd:dir,timeout_ms:5000})
   return waitJob(runner,owner,id)
  }
  const a=await run(ownerA,'alpha')
  const b=await run(ownerB,'beta')
  expect(a.stdout?.trim()).toBe('alpha')
  expect(b.stdout?.trim()).toBe('beta')
  expect((await runner.run(ownerA,host,'output',{job_id:id})).text.trim()).toBe('alpha')
  expect((await runner.run(ownerB,host,'output',{job_id:id})).text.trim()).toBe('beta')
  await expect(runner.run(ownerC,host,'status',{job_id:id})).rejects.toThrow('unknown job')
  await expect(runner.run(ownerC,host,'output',{job_id:id})).rejects.toThrow('unknown job')
  await expect(runner.run(ownerC,host,'cancel',{job_id:id})).rejects.toThrow('unknown job')
  const logRoot=join(dir,'remote-logs')
  expect(existsSync(logRoot)).toBe(true)
  const owners=readdirSync(logRoot)
  expect(owners.length).toBe(2)
  for(const ownerDir of owners){
   expect(ownerDir).toMatch(/^[0-9a-f]{64}$/)
   expect(ownerDir).not.toContain('alice')
   expect(ownerDir).not.toContain('bob')
   expect(ownerDir).not.toContain('project-secret')
   expect(readdirSync(join(logRoot,ownerDir)).sort()).toEqual([`${id}.stderr.log`,`${id}.stdout.log`].sort())
  }
 }finally{
  await runner.close()
  db.close()
  rmSync(dir,{recursive:true,force:true})
 }
})

test('full logs survive runner restart and are read from disk',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 const path=join(dir,'jobs.sqlite')
 const unit='é😀漢'
 const repeat=Math.ceil((retainedOutputBytes+outputPageBytes+512)/Buffer.byteLength(unit))
 const expected='RESTART'+unit.repeat(repeat)+'END'
 const firstDb=new Database(path)
 let firstRunner:RemoteRunner|undefined=new RemoteRunner(dir,firstDb)
 let secondDb:Database|undefined
 let secondRunner:RemoteRunner|undefined
 try{
  const id=jobId(1)
  const script=`const unit=${JSON.stringify(unit)};process.stdout.write('RESTART'+unit.repeat(${repeat})+'END')`
  const request={job_id:id,argv:[process.execPath,'-e',script],cwd:dir,timeout_ms:5000}
  await firstRunner.run('owner',host,'exec',request)
  const done=await waitJob(firstRunner,'owner',id)
  expect(done.state).toBe('done')
  await firstRunner.close()
  firstRunner=undefined
  firstDb.close()
  secondDb=new Database(path)
  secondRunner=new RemoteRunner(dir,secondDb)
  const replay=await secondRunner.run('owner',host,'exec',request)
  expect(replay).toMatchObject({job_id:id,state:'done',startedAt:done.startedAt})
  expect(Buffer.byteLength(replay.stdout!)).toBeLessThanOrEqual(retainedOutputBytes)
  expect(replay.stdout!.endsWith('END')).toBe(true)
  let offset=0,collected='',pages=0
  for(;;){
   const page=await secondRunner.run('owner',host,'output',{job_id:id,offset})
   expect(page.offset).toBe(offset)
   expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(outputPageBytes)
   expect(page.text).not.toContain('\uFFFD')
   expect(page.next_offset).toBe(offset+Buffer.byteLength(page.text))
   collected+=page.text
   pages++
   if(!page.has_more)break
   offset=page.next_offset
   if(pages>64)throw new Error('pagination did not terminate')
  }
  expect(pages).toBeGreaterThan(1)
  expect(collected).toBe(expected)
  expect((await secondRunner.run('owner',host,'output',{job_id:id})).truncated).toBe(false)
 }finally{
  await firstRunner?.close()
  await secondRunner?.close()
  try{firstDb.close()}catch{}
  try{secondDb?.close()}catch{}
  rmSync(dir,{recursive:true,force:true})
 }
})

test('unavailable log storage and missing logs fail explicitly',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 const db=new Database(':memory:')
 const runner=new RemoteRunner(dir,db)
 try{
  const id=jobId(1)
  await runner.run('owner',host,'exec',{job_id:id,argv:[process.execPath,'-e','console.log("gone")'],cwd:dir,timeout_ms:5000})
  const done=await waitJob(runner,'owner',id)
  expect(done.state).toBe('done')
  const logRoot=join(dir,'remote-logs')
  const ownerDir=readdirSync(logRoot)[0]
  unlinkSync(join(logRoot,ownerDir,`${id}.stdout.log`))
  await expect(runner.run('owner',host,'output',{job_id:id})).rejects.toThrow(/unavailable/)
  const status=await runner.run('owner',host,'status',{job_id:id})
  expect(status.stdout?.trim()).toBe('gone')
 }finally{
  await runner.close()
  db.close()
  rmSync(dir,{recursive:true,force:true})
 }
 const blockedDir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 writeFileSync(join(blockedDir,'remote-logs'),'blocked')
 const blockedDb=new Database(':memory:')
 const blockedRunner=new RemoteRunner(blockedDir,blockedDb)
 try{
  const id=jobId(2)
  const failed=await blockedRunner.run('owner',host,'exec',{job_id:id,argv:[process.execPath,'-e','console.log("never")'],cwd:blockedDir,timeout_ms:5000})
  expect(failed.state).toBe('failed')
  expect(failed.error).toBeTruthy()
  await expect(blockedRunner.run('owner',host,'output',{job_id:id})).rejects.toThrow(/unavailable/)
 }finally{
  await blockedRunner.close()
  blockedDb.close()
  rmSync(blockedDir,{recursive:true,force:true})
 }
})

test('legacy database tails remain readable with truthful dropped bytes',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 const path=join(dir,'jobs.sqlite')
 const db=new Database(path)
 db.exec(`CREATE TABLE remote_runner_jobs(
  owner TEXT NOT NULL,
  job_id TEXT NOT NULL,
  host TEXT NOT NULL,
  argv TEXT NOT NULL,
  cwd TEXT NOT NULL,
  timeout_ms INTEGER,
  state TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  exit_code INTEGER,
  error TEXT,
  stdout TEXT NOT NULL DEFAULT '',
  stderr TEXT NOT NULL DEFAULT '',
  stdout_dropped INTEGER NOT NULL DEFAULT 0,
  stderr_dropped INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(owner,job_id)
 )`)
 const id=jobId(1)
 const text='old-é-data'
 db.run('INSERT INTO remote_runner_jobs(owner,job_id,host,argv,cwd,state,started_at,stdout,stdout_dropped) VALUES (?,?,?,?,?,?,?,?,?)',['owner',id,host,JSON.stringify(['legacy']),dir,'done',Date.now(),text,1234])
 const runner=new RemoteRunner(dir,db)
 try{
  const status=await runner.run('owner',host,'status',{job_id:id})
  expect(status.stdout).toBe(text)
  const legacy={job_id:id,argv:['legacy'],cwd:dir}
  expect(await runner.run('owner',host,'exec',{...legacy,env:{}})).toEqual(status)
  await expect(runner.run('owner',host,'exec',{...legacy,env:{A:'1'}})).rejects.toThrow('different request')
  const page=await runner.run('owner',host,'output',{job_id:id})
  expect(page).toMatchObject({text,offset:0,next_offset:Buffer.byteLength(text),has_more:false,truncated:true,dropped_bytes:1234})
  const mid=await runner.run('owner',host,'output',{job_id:id,offset:5})
  expect(mid).toMatchObject({text:'-data',offset:6,next_offset:Buffer.byteLength(text),has_more:false,truncated:true,dropped_bytes:1234})
  const end=await runner.run('owner',host,'output',{job_id:id,offset:1000})
  expect(end).toMatchObject({text:'',offset:Buffer.byteLength(text),next_offset:Buffer.byteLength(text),has_more:false,truncated:true,dropped_bytes:1234})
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

test('deferred termination preserves queued stderr and reports undrained output',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'remote-runner-'))
 const marker=join(dir,'stderr-ready')
 const script=join(dir,'stderr.js')
 const noise='queued-noise\n'.repeat(256)
 writeFileSync(script,`import {writeFileSync} from 'node:fs'
process.stderr.write('first\\n')
process.stdin.once('data',()=>{
 process.stderr.write(${JSON.stringify(noise)},()=>writeFileSync(${JSON.stringify(marker)},'ready'))
 setInterval(()=>{},1000)
})
`)
 const seen:string[]=[]
 const first=Promise.withResolvers<void>()
 const gate=Promise.withResolvers<void>()
 let gated=false
 const proc=new SupervisedProcess([process.execPath,script],{cwd:dir,stderr:async text=>{
  seen.push(text)
  if(!gated){gated=true;first.resolve();await gate.promise}
 }})
 try{
  await first.promise
  proc.write('go\n')
  await waitFor(()=>existsSync(marker))
  expect(await proc.terminate({immediate:true,deferStderr:true})).toBe('exited')
  expect(await proc.drain(Promise.resolve(),0)).toBe(false)
  gate.resolve()
  expect(await proc.drain(Promise.resolve(),1000)).toBe(true)
  expect(seen.join('')).toContain(noise)
 }finally{
  gate.resolve()
  proc.cancelStderr()
  try{proc.proc.kill()}catch{}
  await proc.exited.catch(()=>{})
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
