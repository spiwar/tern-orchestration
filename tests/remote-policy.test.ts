import {afterEach,expect,test} from 'bun:test'
import {Database} from 'bun:sqlite'
import {existsSync,mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,sep} from 'node:path'
import {argvArg,RemotePolicy,safePath,toolchainsArg,validHost,type Peer} from '../src/remote-policy'
import type {CoordinatorBinding} from '../src/types'

const dirs:string[]=[],dbs:Database[]=[]
afterEach(()=>{
 for(const db of dbs)db.close()
 for(const dir of dirs)rmSync(dir,{recursive:true,force:true})
 dbs.length=0
 dirs.length=0
})
function makeDir(){
 const dir=mkdtempSync(join(tmpdir(),'orch-remote-policy-'))
 dirs.push(dir)
 return dir
}
function makeDb(path=':memory:'){
 const db=new Database(path)
 dbs.push(db)
 return db
}
function makePeer(overrides:Partial<Peer>={}):Peer{
 return {name:'beta',roots:[],...overrides}
}
function makeBinding(cwd:string,overrides:Partial<CoordinatorBinding>={}):CoordinatorBinding{
 return {id:'coord',provider:'codex',pane:'pane',windowKey:'',connection:'conn',generation:1,readOnly:false,cwd,...overrides}
}
function linkDir(target:string,path:string){
 let linked=false
 try{symlinkSync(target,path,process.platform==='win32'?'junction':'dir');linked=true}catch{}
 return linked
}
function git(cwd:string,args:string[]){
 const proc=Bun.spawnSync({cmd:['git','-C',cwd,...args],stdout:'pipe',stderr:'pipe',env:{...process.env,GIT_TERMINAL_PROMPT:'0'},windowsHide:true})
 if(proc.exitCode!==0)throw new Error(proc.stderr.toString()||`git ${args.join(' ')} failed`)
}
function makeCheckout(path:string,worktree=false){
 mkdirSync(path,{recursive:true})
 git(path,worktree?['init','-q',`--separate-git-dir=${path}-gitdir`]:['init','-q'])
 return realpathSync(path)
}

test('validation helpers enforce argv, toolchains and host rules',()=>{
 expect(argvArg(['echo','hi'])).toEqual(['echo','hi'])
 const long=Array(5000).fill('x')
 expect(argvArg(long)).toHaveLength(5000)
 expect(argvArg(['echo','a'.repeat(40000)])[1]).toHaveLength(40000)
 for(const bad of [[],[''],[1],['echo','a\0b'],'echo hi',null,undefined])expect(()=>argvArg(bad)).toThrow()
 expect(toolchainsArg(undefined)).toBeUndefined()
 expect(toolchainsArg([])).toEqual([])
 expect(toolchainsArg(['git','bun','git','node20','a'.repeat(1000)])).toEqual(['git','bun','node20','a'.repeat(1000)])
 for(const bad of [null,'git',[1],['' ],['a b'],['-x'],['a/b'],['a\0b']])expect(()=>toolchainsArg(bad)).toThrow()
 expect(validHost('host-a')).toBe('host-a')
 expect(validHost('build.local')).toBe('build.local')
 for(const bad of ['',' host-a','host-a ','local','LOCAL','@current','@Current','host\0a','host\na',null,undefined,42])expect(()=>validHost(bad)).toThrow()
})

test('safePath canonicalizes existing and new paths inside roots only',()=>{
 const root=realpathSync(makeDir()),outside=realpathSync(makeDir()),sub=join(root,'sub')
 mkdirSync(sub)
 writeFileSync(join(sub,'file.txt'),'x')
 const peer=makePeer({roots:[root]})
 expect(safePath(peer,join(sub,'file.txt'))).toBe(join(sub,'file.txt'))
 expect(safePath(peer,sub)).toBe(sub)
 expect(safePath(peer,root)).toBe(root)
 expect(safePath(peer,sub,true)).toBe(sub)
 expect(safePath(peer,join(root,'new.txt'),true)).toBe(join(root,'new.txt'))
 for(const bad of ['sub/file.txt',join(outside,'x'),join(root,'..','outside'),sub+sep+'..'+sep+'file.txt',`${root}${sep}bad\0name`,root+sep+'newdir'+sep])expect(()=>safePath(peer,bad,true)).toThrow()
 expect(()=>safePath(peer,join(root,'new.txt'))).toThrow()
 expect(()=>safePath(peer,join(root,'missing','new.txt'),true)).toThrow()
 expect(()=>safePath(makePeer({roots:[]}),join(root,'file.txt'))).toThrow()
 expect(()=>safePath(makePeer({roots:[join(root,'missing')]}),join(root,'missing','x.txt'),true)).toThrow()
 const multi=makePeer({roots:[root,outside]})
 expect(safePath(multi,join(outside,'new.txt'),true)).toBe(join(outside,'new.txt'))
 if(process.platform==='win32'){
  for(const name of ['CON','bad.','bad ','file:stream','a<b'])expect(()=>safePath(peer,join(root,name),true)).toThrow()
  for(const bad of ['\\\\server\\share\\file','\\\\?\\C:\\x','\\\\.\\pipe\\x','C:relative','\\file','/file'])expect(()=>safePath(peer,bad)).toThrow()
 }
})

test('safePath rejects symlink and broken-symlink escapes',()=>{
 const dir=makeDir(),root=join(dir,'root'),outside=join(dir,'outside')
 mkdirSync(root)
 mkdirSync(outside)
 writeFileSync(join(outside,'secret.txt'),'secret')
 const peer=makePeer({roots:[root]})
 if(linkDir(outside,join(root,'escape'))){
  expect(()=>safePath(peer,join(root,'escape'))).toThrow()
  expect(()=>safePath(peer,join(root,'escape','new.txt'),true)).toThrow()
 }
 let broken=false
 try{symlinkSync(join(outside,'missing.txt'),join(root,'broken-link'),'file');broken=true}catch{}
 if(broken)expect(()=>safePath(peer,join(root,'broken-link'),true)).toThrow()
})

test('policy defaults off and rotates receiver id only on disable',()=>{
 const dir=makeDir(),db=makeDb()
 const policy=new RemotePolicy(dir,db)
 const initial=policy.settings()
 expect(initial.enabled).toBe(false)
 expect(initial.receiver_id).toMatch(/^[0-9a-f]{32}$/)
 expect(policy.settings()).toEqual(initial)
 policy.enable(true)
 expect(policy.settings()).toEqual({enabled:true,receiver_id:initial.receiver_id})
 policy.enable(false)
 const disabled=policy.settings()
 expect(disabled.enabled).toBe(false)
 expect(disabled.receiver_id).not.toBe(initial.receiver_id)
 expect(disabled.receiver_id).toMatch(/^[0-9a-f]{32}$/)
 policy.enable(true)
 const enabled=policy.settings()
 policy.revoke()
 expect(policy.settings()).toEqual(enabled)
 expect(new RemotePolicy(dir,db).settings()).toEqual(enabled)
})

test('project canonicalizes existing roots, persists ids and separates worktrees',()=>{
 const dir=makeDir(),rootA=join(dir,'worktree-a'),rootB=join(dir,'worktree-b')
 mkdirSync(rootA)
 mkdirSync(join(rootA,'sub'))
 mkdirSync(rootB)
 writeFileSync(join(dir,'file.txt'),'x')
 const dbPath=join(dir,'policy.sqlite')
 let db=makeDb(dbPath)
 const policy=new RemotePolicy(dir,db)
 const bindingA=makeBinding(rootA)
 const first=policy.project(bindingA)
 expect(first.root).toBe(realpathSync(rootA))
 expect(first.id).toMatch(/^[0-9a-f]{32}$/)
 expect(policy.project(makeBinding(rootA,{id:'other',connection:'other'}))).toEqual(first)
 expect(policy.project(makeBinding(join(rootA,'sub','..')))).toEqual(first)
 if(process.platform==='win32')expect(policy.project(makeBinding(rootA.toUpperCase())).id).toBe(first.id)
 expect(policy.project(makeBinding(rootB)).id).not.toBe(first.id)
 for(const bad of ['relative/path',join(dir,'missing'),join(dir,'file.txt'),'']){
  expect(()=>policy.project(makeBinding(bad))).toThrow()
 }
 expect(()=>policy.project({...bindingA,cwd:undefined})).toThrow()
 db.close()
 dbs.splice(dbs.indexOf(db),1)
 db=makeDb(dbPath)
 expect(new RemotePolicy(dir,db).project(bindingA)).toEqual(first)
})

test('workspace computes, creates only when enabled, and rejects symlink escapes',()=>{
 const dir=realpathSync(makeDir()),project='a'.repeat(32),target=join(dir,'workspaces',project)
 const policy=new RemotePolicy(dir,makeDb())
 expect(policy.workspace(project,false)).toBe(target)
 expect(existsSync(target)).toBe(false)
 expect(()=>policy.workspace(project,true)).toThrow()
 expect(existsSync(target)).toBe(false)
 policy.enable(true)
 expect(policy.workspace(project,false)).toBe(target)
 expect(policy.workspace(project,true)).toBe(target)
 expect(existsSync(target)).toBe(true)
 expect(policy.workspace(project,false)).toBe(target)
 for(const bad of ['A'.repeat(32),'g'.repeat(32),'a'.repeat(31),'a'.repeat(33),'../'+'a'.repeat(29),''])expect(()=>policy.workspace(bad,false)).toThrow()

 const outside=realpathSync(makeDir())
 const parentDir=makeDir()
 if(linkDir(outside,join(parentDir,'workspaces'))){
  const linked=new RemotePolicy(parentDir,makeDb())
  linked.enable(true)
  expect(()=>linked.workspace(project,false)).toThrow()
  expect(()=>linked.workspace(project,true)).toThrow()
  expect(existsSync(join(outside,project))).toBe(false)
 }
 const targetDir=makeDir()
 mkdirSync(join(targetDir,'workspaces'))
 if(linkDir(outside,join(targetDir,'workspaces',project))){
  const linkedTarget=new RemotePolicy(targetDir,makeDb())
  linkedTarget.enable(true)
  expect(()=>linkedTarget.workspace(project,false)).toThrow()
  expect(()=>linkedTarget.workspace(project,true)).toThrow()
 }
 const fileDir=makeDir()
 writeFileSync(join(fileDir,'workspaces'),'not a directory')
 const blocked=new RemotePolicy(fileDir,makeDb())
 blocked.enable(true)
 expect(()=>blocked.workspace(project,false)).toThrow()
 expect(()=>blocked.workspace(project,true)).toThrow()
})

test('grants enforce session scope, project persistence and identity',()=>{
 const dir=makeDir(),root=realpathSync(makeDir()),otherRoot=realpathSync(makeDir())
 const db=makeDb()
 const policy=new RemotePolicy(dir,db)
 policy.enable(true)
 const binding=makeBinding(root)
 const project=policy.project(binding)
 const otherProject=policy.project(makeBinding(otherRoot))
 const receiver='b'.repeat(32),host='host-a'
 expect(policy.granted(binding,project.root,host,receiver)).toBe(false)
 expect(()=>policy.grant(binding,project.root,host,receiver,'always' as never)).toThrow()
 for(const decision of ['deny','once'] as const){
  policy.grant(binding,project.root,host,receiver,decision)
  expect(policy.granted(binding,project.root,host,receiver)).toBe(false)
 }

 policy.grant(binding,project.root,host,receiver,'session')
 expect(policy.granted(binding,project.root,host,receiver)).toBe(true)
 expect(policy.granted(binding,project.root,'host-b',receiver)).toBe(false)
 expect(policy.granted(binding,project.root,host,'c'.repeat(32))).toBe(false)
 expect(policy.granted(binding,otherProject.root,host,receiver)).toBe(false)
 expect(policy.granted(makeBinding(root,{id:'other'}),project.root,host,receiver)).toBe(false)
 expect(policy.granted(makeBinding(root,{connection:'other'}),project.root,host,receiver)).toBe(false)
 expect(policy.granted(makeBinding(root,{generation:2}),project.root,host,receiver)).toBe(false)
 expect(new RemotePolicy(dir,db).granted(binding,project.root,host,receiver)).toBe(false)

 policy.grant(binding,project.root,host,receiver,'project')
 const sameProvider=makeBinding(root,{id:'other',connection:'other-conn',generation:9})
 const otherHarness=makeBinding(root,{provider:'omp',id:'omp-coord',connection:'omp-conn',generation:4})
 expect(policy.granted(binding,project.root,host,receiver)).toBe(true)
 expect(policy.granted(sameProvider,project.root,host,receiver)).toBe(true)
 expect(policy.granted(otherHarness,project.root,host,receiver)).toBe(true)
 expect(policy.granted(makeBinding(root,{provider:''}),project.root,host,receiver)).toBe(false)
 expect(policy.granted(otherHarness,project.root,'host-b',receiver)).toBe(false)
 expect(policy.granted(otherHarness,project.root,host,'c'.repeat(32))).toBe(false)
 expect(policy.granted(otherHarness,otherProject.root,host,receiver)).toBe(false)
 expect(new RemotePolicy(dir,db).granted(sameProvider,project.root,host,receiver)).toBe(true)
 expect(new RemotePolicy(dir,db).granted(otherHarness,project.root,host,receiver)).toBe(true)

 const liveReceiver=policy.settings().receiver_id
 policy.grant(binding,project.root,host,liveReceiver,'project')
 expect(policy.granted(sameProvider,project.root,host,liveReceiver)).toBe(true)
 expect(policy.granted(otherHarness,project.root,host,liveReceiver)).toBe(true)
 policy.enable(false)
 expect(policy.settings().receiver_id).not.toBe(liveReceiver)
 expect(policy.granted(sameProvider,project.root,host,liveReceiver)).toBe(true)
 expect(policy.granted(sameProvider,project.root,host,policy.settings().receiver_id)).toBe(false)
 expect(policy.granted(binding,project.root,host,receiver)).toBe(true)

 policy.enable(true)
 const revokedReceiver=policy.settings().receiver_id
 policy.grant(binding,project.root,host,revokedReceiver,'project')
 expect(policy.granted(binding,project.root,host,revokedReceiver)).toBe(true)
 policy.revoke()
 expect(policy.settings().receiver_id).toBe(revokedReceiver)
 expect(policy.granted(binding,project.root,host,revokedReceiver)).toBe(false)
 expect(policy.granted(binding,project.root,host,liveReceiver)).toBe(false)
 expect(policy.granted(binding,project.root,host,receiver)).toBe(false)
})

test('checkout mappings persist, restore managed workspaces and rotate identity on changes',()=>{
 const dir=realpathSync(makeDir()),root=realpathSync(makeDir())
 const checkout=makeCheckout(join(dir,'repo')),worktree=makeCheckout(join(dir,'worktree'),true)
 const dbPath=join(dir,'policy.sqlite')
 let db=makeDb(dbPath)
 const policy=new RemotePolicy(dir,db)
 policy.enable(true)
 const binding=makeBinding(root),project=policy.project(binding),managed=policy.workspace(project.id,false)
 const initial=policy.settings(),epoch=policy.epoch()
 const otherHost='other-host',otherReceiver='e'.repeat(32)
 const sessionHost='session-host',sessionReceiver='f'.repeat(32)
 policy.grant(binding,project.root,otherHost,otherReceiver,'project')
 policy.grant(binding,project.root,sessionHost,sessionReceiver,'session')
 expect(policy.checkouts()).toEqual([])
 expect(policy.workspace(project.id,false)).toBe(managed)
 policy.checkout(managed,checkout)
 const bound=policy.settings()
 expect(bound.enabled).toBe(true)
 expect(bound.receiver_id).not.toBe(initial.receiver_id)
 expect(policy.epoch()).toBe(epoch)
 expect(policy.granted(binding,project.root,otherHost,otherReceiver)).toBe(true)
 expect(policy.granted(binding,project.root,sessionHost,sessionReceiver)).toBe(true)
 expect(policy.granted(binding,project.root,otherHost,bound.receiver_id)).toBe(false)
 expect(policy.workspace(project.id,false)).toBe(checkout)
 expect(policy.workspace(project.id,true)).toBe(checkout)
 expect(policy.checkouts()).toEqual([{project:project.id,path:checkout}])
 policy.checkout(project.id,checkout)
 expect(policy.settings().receiver_id).toBe(bound.receiver_id)
 expect(policy.epoch()).toBe(epoch)
 policy.checkout(project.id,worktree)
 const rebound=policy.settings()
 expect(rebound.receiver_id).not.toBe(bound.receiver_id)
 expect(policy.epoch()).toBe(epoch)
 expect(policy.granted(binding,project.root,otherHost,otherReceiver)).toBe(true)
 expect(policy.granted(binding,project.root,sessionHost,sessionReceiver)).toBe(true)
 expect(policy.workspace(project.id,false)).toBe(worktree)
 expect(policy.checkouts()).toEqual([{project:project.id,path:worktree}])
 dbs.splice(dbs.indexOf(db),1)
 db.close()
 db=makeDb(dbPath)
 const reopened=new RemotePolicy(dir,db)
 expect(reopened.settings()).toEqual(rebound)
 expect(reopened.checkouts()).toEqual([{project:project.id,path:worktree}])
 expect(reopened.workspace(project.id,false)).toBe(worktree)
 expect(reopened.granted(binding,project.root,otherHost,otherReceiver)).toBe(true)
 reopened.checkout(managed,'')
 const unbound=reopened.settings()
 expect(unbound.enabled).toBe(true)
 expect(unbound.receiver_id).not.toBe(rebound.receiver_id)
 expect(reopened.epoch()).toBe(epoch)
 expect(reopened.granted(binding,project.root,otherHost,otherReceiver)).toBe(true)
 expect(reopened.checkouts()).toEqual([])
 expect(reopened.workspace(project.id,false)).toBe(managed)
 reopened.checkout(project.id,'')
 expect(reopened.settings()).toEqual(unbound)
})

test('checkout mappings reject unsafe paths and never fall back when a checkout disappears',()=>{
 const dir=realpathSync(makeDir()),root=realpathSync(makeDir())
 const checkout=makeCheckout(join(dir,'repo'))
 const policy=new RemotePolicy(dir,makeDb())
 policy.enable(true)
 const binding=makeBinding(root),project=policy.project(binding),managed=policy.workspace(project.id,false)
 const receiver=policy.settings().receiver_id,epoch=policy.epoch()
 policy.grant(binding,project.root,'peer-host',receiver,'project')
 policy.grant(binding,project.root,'session-host','d'.repeat(32),'session')
 expect(policy.granted(binding,project.root,'peer-host',receiver)).toBe(true)
 for(const bad of ['relative/repo',join(dir,'missing'),join(checkout,'.git'),dir]){
  expect(()=>policy.checkout(project.id,bad)).toThrow()
 }
 for(const bad of ['','A'.repeat(32),'a'.repeat(31),'g'.repeat(32),'relative',join(dir,'other','workspaces',project.id),join(managed,'sub')]){
  expect(()=>policy.checkout(bad,checkout)).toThrow()
 }
 const badWorktree=join(dir,'bad-worktree')
 mkdirSync(badWorktree)
 writeFileSync(join(badWorktree,'.git'),'gitdir: missing\n')
 expect(()=>policy.checkout(project.id,badWorktree)).toThrow()
 expect(policy.settings().receiver_id).toBe(receiver)
 expect(policy.epoch()).toBe(epoch)
 expect(policy.checkouts()).toEqual([])
 expect(policy.granted(binding,project.root,'peer-host',receiver)).toBe(true)
 policy.checkout(project.id,checkout)
 const mapped=policy.settings().receiver_id
 expect(mapped).not.toBe(receiver)
 expect(policy.epoch()).toBe(epoch)
 expect(policy.granted(binding,project.root,'peer-host',receiver)).toBe(true)
 expect(policy.granted(binding,project.root,'peer-host',mapped)).toBe(false)
 expect(policy.granted(binding,project.root,'session-host','d'.repeat(32))).toBe(true)
 expect(policy.workspace(project.id,false)).toBe(checkout)
 rmSync(join(checkout,'.git'),{recursive:true,force:true})
 expect(()=>policy.workspace(project.id,false)).toThrow()
 expect(()=>policy.workspace(project.id,true)).toThrow()
 rmSync(checkout,{recursive:true,force:true})
 expect(()=>policy.workspace(project.id,false)).toThrow()
 expect(()=>policy.workspace(project.id,true)).toThrow()
 const real=makeCheckout(join(dir,'real-repo')),link=join(dir,'link-repo')
 if(linkDir(real,link))expect(()=>policy.checkout('b'.repeat(32),link)).toThrow()
 const linkedGit=makeCheckout(join(dir,'linked-git'))
 rmSync(join(linkedGit,'.git'),{recursive:true,force:true})
 if(linkDir(join(real,'.git'),join(linkedGit,'.git')))expect(()=>policy.checkout('c'.repeat(32),linkedGit)).toThrow()
 expect(policy.settings().receiver_id).toBe(mapped)
})

test('legacy provider grants are invalidated once while project identities and settings survive',()=>{
 const dir=makeDir(),root=realpathSync(makeDir()),otherRoot=realpathSync(makeDir())
 const dbPath=join(dir,'orch.sqlite'),db=makeDb(dbPath)
 const projectId='a'.repeat(32),otherProjectId='d'.repeat(32)
 const receiver='b'.repeat(32),host='host-a',liveReceiver='e'.repeat(32)
 const rootKey=process.platform==='win32'?root.toLowerCase():root
 const otherRootKey=process.platform==='win32'?otherRoot.toLowerCase():otherRoot
 db.exec('CREATE TABLE remote_policy_settings (id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL, receiver_id TEXT NOT NULL)')
 db.exec('CREATE TABLE remote_projects (root_key TEXT PRIMARY KEY, root TEXT NOT NULL, project TEXT NOT NULL UNIQUE)')
 db.exec('CREATE TABLE remote_grants (project TEXT NOT NULL, provider TEXT NOT NULL, host TEXT NOT NULL, receiver_id TEXT NOT NULL, PRIMARY KEY (project, provider, host, receiver_id))')
 db.query('INSERT INTO remote_policy_settings(id,enabled,receiver_id) VALUES(1,1,?)').run(liveReceiver)
 db.query('INSERT INTO remote_projects(root_key,root,project) VALUES(?,?,?)').run(rootKey,root,projectId)
 db.query('INSERT INTO remote_projects(root_key,root,project) VALUES(?,?,?)').run(otherRootKey,otherRoot,otherProjectId)
 db.query('INSERT INTO remote_grants(project,provider,host,receiver_id) VALUES(?,?,?,?)').run(projectId,'codex',host,receiver)
 db.query('INSERT INTO remote_grants(project,provider,host,receiver_id) VALUES(?,?,?,?)').run(projectId,'claude',host,receiver)
 const policy=new RemotePolicy(dir,db)
 const binding=makeBinding(root)
 expect(policy.settings()).toEqual({enabled:true,receiver_id:liveReceiver})
 expect(policy.project(binding)).toEqual({root,id:projectId})
 expect(policy.project(makeBinding(otherRoot))).toEqual({root:otherRoot,id:otherProjectId})
 expect(policy.granted(binding,root,host,receiver)).toBe(false)
 expect(policy.granted(makeBinding(root,{provider:'claude'}),root,host,receiver)).toBe(false)
 expect(policy.granted(binding,root,'host-b',receiver)).toBe(false)
 expect(policy.granted(binding,root,host,'c'.repeat(32))).toBe(false)
 expect(policy.granted(binding,otherRoot,host,receiver)).toBe(false)
 const columns=db.query<{name:string},[]>('PRAGMA table_info(remote_grants)').all()
 expect(columns.map(column=>column.name)).not.toContain('provider')
 policy.grant(binding,root,host,receiver,'project')
 expect(policy.granted(binding,root,host,receiver)).toBe(true)
 expect(policy.granted(makeBinding(root,{provider:'claude'}),root,host,receiver)).toBe(true)
 expect(policy.granted(binding,root,'host-b',receiver)).toBe(false)
 expect(policy.granted(binding,root,host,'c'.repeat(32))).toBe(false)
 expect(policy.granted(binding,otherRoot,host,receiver)).toBe(false)
 dbs.splice(dbs.indexOf(db),1)
 db.close()
 const reopened=makeDb(dbPath)
 const restarted=new RemotePolicy(dir,reopened)
 expect(restarted.settings()).toEqual({enabled:true,receiver_id:liveReceiver})
 expect(restarted.project(binding)).toEqual({root,id:projectId})
 expect(restarted.granted(makeBinding(root,{provider:'omp'}),root,host,receiver)).toBe(true)
 expect(restarted.granted(binding,root,'host-b',receiver)).toBe(false)
 expect(restarted.granted(binding,root,host,'c'.repeat(32))).toBe(false)
 expect(restarted.granted(binding,otherRoot,host,receiver)).toBe(false)
})
