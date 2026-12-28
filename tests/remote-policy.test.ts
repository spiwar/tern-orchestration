import {afterEach,expect,test} from 'bun:test'
import {Database} from 'bun:sqlite'
import {randomBytes} from 'node:crypto'
import {mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,sep} from 'node:path'
import {allowed,config,peerFor,RemoteAuth,safePath,type Peer,type Payload} from '../src/remote-policy'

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
function makePeer(overrides:Partial<Peer>={}):Peer{
 return {name:'beta',key:randomBytes(32).toString('hex'),mode:'ask',roots:[],operations:['exec','cancel','upload','download','info'],commands:[],...overrides}
}
function writeConfig(dir:string,value:unknown){
 writeFileSync(join(dir,'remote.json'),JSON.stringify(value))
}
function setupAuth(){
 const dirA=makeDir(),dirB=makeDir(),dirC=makeDir()
 const keyAB=randomBytes(32).toString('hex'),keyAC=randomBytes(32).toString('hex')
 const peer=(name:string,key:string)=>({name,key,mode:'ask' as const,roots:[],operations:['exec','cancel','upload','download','info'],commands:[]})
 writeConfig(dirA,{name:'A',peers:[peer('B',keyAB)]})
 writeConfig(dirB,{name:'B',peers:[peer('A',keyAB)]})
 writeConfig(dirC,{name:'C',peers:[peer('A',keyAC)]})
 const dbA=new Database(':memory:'),dbB=new Database(':memory:'),dbC=new Database(':memory:')
 dbs.push(dbA,dbB,dbC)
 return {dirA,keyAB,keyAC,authA:new RemoteAuth(dirA,dbA),authB:new RemoteAuth(dirB,dbB),authC:new RemoteAuth(dirC,dbC)}
}

test('config reads, validates and reloads remote peers',()=>{
 const dir=makeDir()
 expect(config(dir)).toEqual({name:'',peers:[]})
 expect(()=>peerFor(dir,'beta')).toThrow()
 const key='ab'.repeat(32)
 const basePeer:Peer={name:'beta',key,mode:'ask',roots:[dir],operations:['exec'],commands:[['git','status']]}
 writeConfig(dir,{name:'alpha',peers:[basePeer]})
 expect(config(dir)).toEqual({name:'alpha',peers:[basePeer]})
 expect(peerFor(dir,'beta')).toEqual(basePeer)
 writeConfig(dir,{name:'alpha',peers:[{...basePeer,mode:'trusted',key:'cd'.repeat(32)}]})
 expect(peerFor(dir,'beta').mode).toBe('trusted')
 expect(peerFor(dir,'beta').key).toBe('cd'.repeat(32))
 expect(()=>peerFor(dir,'missing')).toThrow()
 writeFileSync(join(dir,'remote.json'),'{')
 expect(()=>config(dir)).toThrow()
 const invalid:unknown[]=[
  {name:'alpha',peers:[basePeer,{...basePeer}]},
  {name:'alpha',peers:[{...basePeer,name:'alpha'}]},
  {name:'alpha',peers:[{...basePeer,name:' gamma'}]},
  {name:'alpha',peers:[{...basePeer,key:'a'.repeat(63)}]},
  {name:'alpha',peers:[{...basePeer,key:'z'.repeat(64)}]},
  {name:'alpha',peers:[basePeer,{...basePeer,name:'gamma',key:key.toUpperCase()}]},
  {name:'alpha',peers:[{...basePeer,mode:'auto'}]},
  {name:'alpha',peers:[{...basePeer,roots:['relative/root']}]},
  {name:'alpha',peers:[{...basePeer,operations:['exec','shell']}]},
  {name:'alpha',peers:[{...basePeer,operations:['toString']}]},
  {name:'alpha',peers:[{...basePeer,operations:['__proto__']}]},
  {name:'alpha',peers:[{...basePeer,commands:[[]]}]},
  {name:'alpha',peers:[{...basePeer,commands:[['']]}]},
  {name:'alpha',peers:[{...basePeer,commands:[['git',3]]}]},
  {name:'alpha',peers:[{...basePeer,commands:'git status'}]},
  {name:'',peers:[]},
  {name:'alpha',peers:'none'},
  {peers:[]},
  [],
 ]
 for(const value of invalid){
  writeConfig(dir,value)
  expect(()=>config(dir)).toThrow()
 }
 if(process.platform==='win32'){
  for(const root of ['\\\\server\\share','\\\\?\\C:\\tmp','\\\\.\\pipe\\x','C:relative','\\tmp','/tmp']){
   writeConfig(dir,{name:'alpha',peers:[{...basePeer,roots:[root]}]})
   expect(()=>config(dir)).toThrow()
  }
 }
})

test('allowed enforces scopes, ask approvals and trusted exact argv allowlists',()=>{
 const ask=makePeer()
 expect(()=>allowed(ask,'exec',true,['git','status'])).not.toThrow()
 for(const op of ['exec','cancel','upload','download'])expect(()=>allowed(ask,op,false,op==='exec'?['git','status']:undefined)).toThrow()
 expect(()=>allowed(ask,'exec',true,undefined)).toThrow()
 expect(()=>allowed(ask,'exec',true,[])).toThrow()
 expect(()=>allowed(ask,'status',false)).not.toThrow()
 expect(()=>allowed(ask,'output',false)).not.toThrow()
 expect(()=>allowed(ask,'info',false)).not.toThrow()
 expect(()=>allowed(ask,'hello',false)).not.toThrow()
 expect(()=>allowed(ask,'cancel',true)).not.toThrow()
 expect(()=>allowed(ask,'upload',true)).not.toThrow()
 expect(()=>allowed(ask,'download',true)).not.toThrow()
 for(const op of ['unknown','toString','__proto__'])expect(()=>allowed(ask,op,true)).toThrow()
 const scoped=makePeer({operations:['exec']})
 expect(()=>allowed(scoped,'cancel',true)).toThrow()
 expect(()=>allowed(scoped,'info',false)).toThrow()
 const trusted=makePeer({mode:'trusted',operations:['exec','cancel','info'],commands:[['git','status','--short'],['echo','']]})
 expect(()=>allowed(trusted,'exec',false,['git','status','--short'])).not.toThrow()
 expect(()=>allowed(trusted,'exec',true,['echo',''])).not.toThrow()
 expect(()=>allowed(trusted,'cancel',false)).not.toThrow()
 expect(()=>allowed(trusted,'status',false)).not.toThrow()
 for(const argv of [['git','status'],['git','status','--short','x'],['git','status','--SHORT'],['git','*'],['git status','--short'],['git',' status','--short'],[]])expect(()=>allowed(trusted,'exec',true,argv)).toThrow()
 expect(()=>allowed(trusted,'exec',true,undefined)).toThrow()
 expect(()=>allowed(trusted,'exec',true,['git','log'])).toThrow()
 expect(()=>allowed(trusted,'info',false)).not.toThrow()
 expect(()=>allowed({...trusted,operations:['exec']},'info',false)).toThrow()
 expect(()=>allowed({...trusted,commands:[]},'exec',false,['git','status'])).toThrow()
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
 let linked=false
 try{symlinkSync(outside,join(root,'escape'),process.platform==='win32'?'junction':'dir');linked=true}catch{}
 if(linked){
  expect(()=>safePath(peer,join(root,'escape'))).toThrow()
  expect(()=>safePath(peer,join(root,'escape','new.txt'),true)).toThrow()
 }
 let broken=false
 try{symlinkSync(join(outside,'missing.txt'),join(root,'broken-link'),'file');broken=true}catch{}
 if(broken)expect(()=>safePath(peer,join(root,'broken-link'),true)).toThrow()
})

test('RemoteAuth seals, opens, rejects tampering, wrong targets and replay',()=>{
 const {dirA,authA,authB,authC,keyAB,keyAC}=setupAuth()
 const payload:Payload={owner:'coord1',op:'exec',args:{argv:['echo','hi'],cwd:dirA},approved:true}
 const envelope=authA.seal('B',payload)
 expect(typeof envelope.body).toBe('string')
 expect(JSON.parse(envelope.body)).toEqual(payload)
 expect(JSON.stringify(envelope)).not.toContain(keyAB)
 expect(JSON.stringify(envelope)).not.toContain(keyAC)
 expect(()=>authA.open(envelope)).toThrow()
 expect(()=>authC.open(envelope)).toThrow()
 expect(()=>authC.open({...envelope,to:'C'})).toThrow()
 for(const tamper of [
  {body:JSON.stringify({...payload,approved:false})},
  {sig:'0'.repeat(64)},
  {from:'C'},
  {to:'C'},
  {nonce:'0'.repeat(32)},
  {ts:envelope.ts+1},
  {v:2},
 ])expect(()=>authB.open({...envelope,...tamper})).toThrow()
 const opened=authB.open(envelope)
 expect(opened.peer.name).toBe('A')
 expect(opened.payload).toEqual(payload)
 expect(()=>authB.open(envelope)).toThrow()
 const realNow=Date.now
 try{
  Date.now=()=>realNow()-120_000
  const stale=authA.seal('B',payload)
  Date.now=realNow
  expect(()=>authB.open(stale)).toThrow()
 }finally{Date.now=realNow}
 for(const bad of [null,{}, {...envelope,body:null}, {...envelope,nonce:'x'}])expect(()=>authB.open(bad)).toThrow()
 const invalidPayloads:unknown[]=[
  {...payload,owner:''},
  {...payload,op:''},
  {...payload,approved:'yes'},
  {owner:'x',op:'exec',approved:true},
  null,
 ]
 for(const bad of invalidPayloads)expect(()=>authA.seal('B',bad as Payload)).toThrow()
 expect(()=>authA.seal('C',payload)).toThrow()
})

test('ask peers require signed confirmed approval',()=>{
 const {authA,authB}=setupAuth()
 const approved={owner:'coord',op:'exec',args:{argv:['git','status']},approved:true}
 const opened=authB.open(authA.seal('B',approved))
 expect(()=>allowed(opened.peer,'exec',opened.payload.approved,opened.payload.args.argv)).not.toThrow()
 const denied={...approved,approved:false}
 const second=authB.open(authA.seal('B',denied))
 expect(()=>allowed(second.peer,'exec',second.payload.approved,second.payload.args.argv)).toThrow()
})

test('RemoteAuth replies and verifies signed responses bound to the request',()=>{
 const {authA,authB,authC}=setupAuth()
 const payload:Payload={owner:'coord',op:'status',args:{job_id:'rj_x'},approved:false}
 const request=authA.seal('B',payload)
 authB.open(request)
 const value={job_id:'rj_x',state:'done',exitCode:0}
 const response=authB.reply(request,value)
 expect(response.re).toBe(request.nonce)
 expect(JSON.parse(response.body)).toEqual(value)
 expect(authA.verify(request,response)).toEqual(value)
 expect(()=>authA.verify(request,response)).toThrow()
 const request2=authA.seal('B',{...payload,args:{job_id:'rj_y'}})
 authB.open(request2)
 const response2=authB.reply(request2,{ok:true})
 expect(()=>authA.verify(request2,{...response2,body:'{"ok":false}'})).toThrow()
 expect(()=>authC.verify(request2,response2)).toThrow()
 expect(()=>authB.verify(request2,response2)).toThrow()
 const request3=authA.seal('B',{...payload,args:{job_id:'rj_z'}})
 authB.open(request3)
 expect(()=>authA.verify(request3,response2)).toThrow()
 expect(()=>authA.reply(request3,{ok:true})).toThrow()
 expect(()=>authB.reply({...request3,body:'{}'},{ok:true})).toThrow()
 expect(authA.verify(request3,authB.reply(request3,{ok:true}))).toEqual({ok:true})
 const realNow=Date.now
 let slow
 try{Date.now=()=>realNow()-120_000;slow=authA.seal('B',{...payload,args:{job_id:'rj_slow'}})}finally{Date.now=realNow}
 expect(authA.verify(slow,authB.reply(slow,{slow:true}))).toEqual({slow:true})
})

test('RemoteAuth rereads config keys and disables missing config',()=>{
 const dirA=makeDir(),dirB=makeDir()
 const key1=randomBytes(32).toString('hex'),key2=randomBytes(32).toString('hex')
 const peer=(name:string,key:string)=>({name,key,mode:'ask' as const,roots:[],operations:['exec'],commands:[]})
 writeConfig(dirA,{name:'A',peers:[peer('B',key1)]})
 writeConfig(dirB,{name:'B',peers:[peer('A',key1)]})
 const dbA=new Database(':memory:'),dbB=new Database(':memory:'),dbEmpty=new Database(':memory:')
 dbs.push(dbA,dbB,dbEmpty)
 const authA=new RemoteAuth(dirA,dbA),authB=new RemoteAuth(dirB,dbB),authEmpty=new RemoteAuth(makeDir(),dbEmpty)
 const payload:Payload={owner:'o',op:'exec',args:{},approved:false}
 const old=authA.seal('B',payload)
 writeConfig(dirB,{name:'B',peers:[peer('A',key2)]})
 expect(()=>authB.open(old)).toThrow()
 writeConfig(dirA,{name:'A',peers:[peer('B',key2)]})
 const fresh=authA.seal('B',payload)
 expect(authB.open(fresh).payload).toEqual(payload)
 expect(()=>authEmpty.seal('B',payload)).toThrow()
 expect(()=>authEmpty.open(old)).toThrow()
})
