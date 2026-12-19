import {afterEach,expect,test} from 'bun:test'
import {createHash} from 'node:crypto'
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {TspProxy,apc} from '../src/tsp-proxy'
import {MAX_BLOB_BYTES,imageBlob} from '../src/read-image-preview'
import {ComposerImageBridge} from '../src/composer-image-bridge'
import {encodePng} from '../src/composer-media-drop'
import {extractManifest} from '../src/media-attachments'
import type {TrayWorkerSnapshot} from '../src/types'

const st='\x1b\\',bel='\x07',chips='dock.composer.chips'
const osc=(body:string,end=st)=>'\x1b]5522;'+body+end
const read=(body:string,end=st)=>osc('type=read:status='+body,end)
const host=(j:object,end=st)=>'\x1b]877;tsp;'+('r'in j?'r;':'e;')+JSON.stringify(j)+end
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex')
const originalDir=process.env.TERN_BLOB_DIR
let dir:string|undefined
afterEach(()=>{
 if(originalDir===undefined)delete process.env.TERN_BLOB_DIR
 else process.env.TERN_BLOB_DIR=originalDir
 if(dir){rmSync(dir,{recursive:true,force:true,maxRetries:5});dir=undefined}
})

function png(w:number,h:number,size=33){
 const buf=Buffer.alloc(size)
 Buffer.from('89504e470d0a1a0a0000000d49484452','hex').copy(buf)
 buf.writeUInt32BE(w,16);buf.writeUInt32BE(h,20)
 return buf
}

function transfer(bytes:Buffer,mime='image/png',size=13){
 const attr=':mime='+Buffer.from(mime).toString('base64')
 let frames=read('OK:pw=host',bel)+read('DATA'+attr)+read('DONE')+read('OK')
 for(let i=0;i<bytes.length;i+=size)frames+=read('DATA'+attr+';'+bytes.toString('base64',i,i+size),i%2?st:bel)
 return frames+read('DONE',bel)
}

function pill(n:number,mime='image/png'){
 const key='a'+n
 return {id:chips+'.'+key,k:'attachment',p:{name:'Image '+(n+1),key,variant:'pill',mime,removable:true}}
}

function nativeChip(n:number){
 const {id,p:{key,name}}=pill(n)
 return {id,k:'card',p:{key,role:'omp.composer.chip',kind:'image',head:'#'+(n+1),end:id+'.end'},c:[
  {id:id+'.picture',k:'image',p:{key:'picture',blob:'native',alt:name,w:2,h:2}},
  {id:id+'.size',k:'text',p:{key:'size',text:'2×2'}},
  {id:id+'.end',k:'icon',p:{key:'end',name:'x',title:'Remove image',actions:{click:'click'}}},
 ]}
}

function change(id:string,bytes:Buffer){
 return host({sf:'acp',ev:'change',id,value:{mime:'image/png',data:bytes.toString('base64'),w:bytes.readUInt32BE(16),h:bytes.readUInt32BE(20)}},bel)
}

function ops(s:string):any[]{
 return [...s.matchAll(/\x1b_tsp;f;(\{.*?\})\x1b\\/g)].flatMap(m=>JSON.parse(m[1]).ops)
}

function setup(features=['annotate'],sf='acp',kinds=['card','image','attachment','row','text','button'],writeChild?:(s:string)=>void){
 delete process.env.TERN_BLOB_DIR
 const injected:string[]=[]
 const worker:TrayWorkerSnapshot={id:'w',name:'Worker',agent:'codex',status:'running',elapsedMs:1,toolCount:0,task:'task',filesModified:[],events:[]}
 const proxy=new TspProxy({workers:()=>[worker],action(){},writeChild},s=>injected.push(s))
 const input=(s:string)=>Buffer.from(proxy.input(Buffer.from(s),true)).toString()
 const output=(s:string)=>Buffer.from(proxy.output(Buffer.from(s))).toString()
 let seq=0
 const frame=(...ops:any[])=>output(apc('f',{sf,s:++seq,ops}))
 input(host({r:'hello',features,kinds,credits:100,apc:65536}))
 output(apc('o',{id:sf,role:'omp.session'}))
 frame(['add','main',sf,null,{id:'main',k:'col'}],['add','dock',sf,null,{id:'dock',k:'col',c:[
  {id:'dock.composer',k:'col',p:{role:'omp.editor'},c:[
   {id:chips,k:'row',p:{role:'omp.composer.chips',hidden:true,composerPart:'attachments'}},
   {id:'dock.composer.line',k:'row',p:{role:'omp.composer.line'}},
  ]},
 ]}])
 injected.length=0
 const add=(n=0,mime='image/png')=>{
  const node=pill(n,mime)
  return ops(frame(['set',chips,{hidden:false}],['add',node.id,chips,null,node])).find(op=>op[0]==='add'&&op[1]===node.id)[4]
 }
 return {proxy,injected,input,output,frame,add}
}

test('native ACP pictures annotate in place and replay a mixed suffix with the original removal controls',()=>{
 const {input,frame,injected,proxy}=setup()
 const card=nativeChip(0),legacy=pill(1),picture=card.c[0].id
 const next=png(5,6)
 input(transfer(png(2,2))+transfer(next))
 const added=ops(frame(['set',chips,{hidden:false}],['add',card.id,chips,null,card],['add',legacy.id,chips,null,legacy]))
 const mounted=added.find(op=>op[1]===card.id)[4]
 const annotate={title:'Annotate',actions:{click:'annotate'}}
 expect(mounted.p).toEqual(card.p)
 expect(mounted.c[0].p).toEqual({...card.c[0].p,...annotate})
 expect(mounted.c.slice(1)).toEqual(card.c.slice(1))
 expect(input(change(picture,png(5000,1)))).toBe('')
 const edited=png(7,8),wire=input(change(picture,edited))
 expect(wire).toContain(edited.toString('base64'))
 expect(wire).toContain(next.toString('base64'))
 expect(wire.endsWith(host({sf:'acp',ev:'action',id:legacy.id,act:'remove'})+host({sf:'acp',ev:'action',id:card.p.end,act:'click'}))).toBe(true)
 expect(ops(injected.join(''))).toContainEqual(['set',picture,{blob:sha(edited),w:7,h:8,...annotate}])
 expect(ops(injected.join(''))).toContainEqual(['set',card.c[1].id,{text:'7×8'}])
 proxy.resetSession()
 const reset=ops(injected.join(''))
 expect(reset).toContainEqual(['set',picture,{title:null,actions:null}])
 expect(reset.some(op=>op[0]==='del'&&op[1]===card.id)).toBe(false)
})

test('native end clicks pass through and shift annotation eligibility when ACP deletes only the tail',()=>{
 const {input,frame}=setup()
 const first=nativeChip(0),last=nativeChip(1)
 input(transfer(png(2,2)))
 frame(['set',chips,{hidden:false}],['add',first.id,chips,null,first])
 const added=ops(frame(['add',last.id,chips,null,last]))
 expect(added).toContainEqual(['set',first.c[0].id,{title:null,actions:null}])
 const click=host({sf:'acp',ev:'act',id:first.p.end,act:'click'})
 expect(input(click)).toBe(click)
 const shifted=ops(frame(['del',last.id]))
 expect(shifted.some(op=>op[1]===first.c[0].id)).toBe(false)
 expect(input(change(first.c[0].id,png(3,4)))).toBe('')
})

test('native media cards keep their picture and end icon while restoring dropped metadata after ACP updates',()=>{
 const bridge=new ComposerImageBridge(()=>{},()=>{})
 bridge.annotate=true
 const nodes:[string,{parent:string;k:string;props:Record<string,any>}][]=[[chips,{parent:'dock',k:'row',props:{role:'omp.composer.chips'}}]]
 const image=imageBlob(png(2,2),'image/png')!
 const media=[
  {kind:'video',name:'clip.mp4',meta:'5s · 720p'},
  {kind:'audio',name:'song.mp3',meta:'12s'},
  {kind:'image',name:'shot.png',meta:'640×480'},
 ] as const
 for(const [i,m] of media.entries()){
  const card=nativeChip(i)
  if(i!==0)card.p.kind=''
  if(i===2)card.p.head=''
  const original=structuredClone(card)
  nodes.push([card.id,{parent:chips,k:card.k,props:original.p}])
  for(const child of original.c)nodes.push([child.id,{parent:card.id,k:child.k,props:child.p}])
  bridge.expect(image,m)
  bridge.addedNode(card)
  const initial:any[]=[]
  bridge.sync(nodes,initial)
  expect(initial).toEqual([])
  const props={...original.p,head:m.name,kind:m.kind,tone:'accent'}
  expect(card.p).toEqual(props)
  expect(card.c[0]).toEqual(original.c[0])
  expect(card.c[1].p.text).toBe(m.meta)
  expect(card.c[2]).toEqual(original.c[2])
  const update:any[]=[['set',card.id,{head:'#1'}],['set',card.c[1].id,{text:'2×2'}]]
  bridge.sync(nodes,update)
  expect(update).toContainEqual(['set',card.id,{head:m.name,kind:m.kind,tone:'accent'}])
  expect(update).toContainEqual(['set',card.c[1].id,{text:m.meta}])
  expect(bridge.event(card.c[0].id,'change','',{},true)).toBeUndefined()
 }
})

test('split ST and BEL paste frames preserve bytes and upgrade only matching pills with parsed dimensions',async()=>{
 const {input,add,injected}=setup([])
 const bytes=Buffer.from('47494638396140013000','hex')
 const wire='abc'+transfer(bytes,'image/gif',4)+'\x1b[A'
 expect([...wire].map(input).join('')).toBe(wire)
 const card=add(0,'image/gif')
 expect(card).toMatchObject({id:chips+'.a0',k:'card',p:{role:'omp.composer.chip',head:[{s:'strong',t:'Image 1'}]}})
 expect(card.c[0]).toMatchObject({k:'image',p:{blob:sha(bytes),w:320,h:48,max:{w:'12ch',h:'4lines'},fit:'contain'}})
 expect(card.c[0].p.actions).toBeUndefined()
 expect(card.c[1].c[0].p.text).toBe('320×48')
 expect(input(change(card.c[0].id,png(1,1)))).toBe('')
 await Bun.sleep(0)
 expect(injected.join('')).toContain('b;mime=image/gif;'+bytes.toString('base64'))
 expect(add(1)).toEqual(pill(1))
})

test('cache staging is atomic and a miss publishes the original data in bounded chunks',async()=>{
 const {input,add,injected}=setup()
 process.env.TERN_BLOB_DIR=dir=mkdtempSync(join(tmpdir(),'tern-chips-'))
 const bytes=png(640,480,100000),id=sha(bytes)
 input(transfer(bytes,'image/png',3072))
 expect(add().c[0].p.blob).toBe(id)
 for(let i=0;i<100&&!injected.length;i++)await Bun.sleep(5)
 expect(readdirSync(dir)).toEqual([id])
 expect(readFileSync(join(dir,id)).equals(bytes)).toBe(true)
 expect(injected).toContain(apc('q',{q:'blobs',ids:[id]}))
 expect(input(host({r:'blobs',have:[]}))).toBe('')
 const chunks=injected.join('').split(st).filter(s=>s.startsWith('\x1b_tsp;b;'))
 expect(chunks.length).toBeGreaterThan(1)
 expect(chunks.every(s=>s.length+2<=65536)).toBe(true)
 expect(chunks.map(s=>s.slice(s.lastIndexOf(';')+1)).join('')).toBe(bytes.toString('base64'))
})

test('a cache hit and a late miss after clearing the draft never send bytes',async()=>{
 const {input,add,frame,injected}=setup()
 process.env.TERN_BLOB_DIR=dir=mkdtempSync(join(tmpdir(),'tern-queries-'))
 for(const [i,bytes] of [png(50,60),png(70,80)].entries()){
  input(transfer(bytes));add(i)
  const query=apc('q',{q:'blobs',ids:[sha(bytes)]})
  for(let j=0;j<100&&!injected.includes(query);j++)await Bun.sleep(5)
  expect(injected).toContain(query)
  if(i===1)frame(['set',chips,{hidden:true}],['del',pill(0).id],['del',pill(1).id])
  expect(input(host({r:'blobs',have:i?[]:[sha(bytes)]}))).toBe('')
 }
 expect(injected.join('')).not.toContain('_tsp;b;')
})

test('annotation updates in place, replays only the suffix and suppresses only tagged child requests',async()=>{
 const {input,output,frame,injected}=setup()
 const images=[png(8,9),png(10,11),png(12,13)]
 input(images.map(b=>transfer(b)).join(''))
 const nodes=[2,1,0].map(n=>['add',pill(n).id,chips,n===2?null:pill(n+1).id,pill(n)])
 const cards=ops(frame(['set',chips,{hidden:false}],...nodes)).filter(op=>op[0]==='add').map(op=>op[4]).reverse()
 for(const [i,card] of cards.entries()){
  expect(card.c[0].p.blob).toBe(sha(images[i]))
  expect(card.c[0].p.actions.click).toBe('annotate')
 }
 const id=cards[1].c[0].id,edited=png(21,33,9000)
 const edit=change(id,edited)
 let wire=''
 for(let offset=0;offset<edit.length;offset+=500)wire+=input(edit.slice(offset,offset+500))
 expect(wire).not.toContain('"change"')
 const removes=[...wire.matchAll(/\x1b\]877;tsp;e;(\{.*?\})\x1b\\/g)].map(m=>JSON.parse(m[1]))
 expect(removes).toEqual([2,1].map(n=>({sf:'acp',ev:'action',act:'remove',id:pill(n).id})))
 const pastes=wire.split('\x1b]5522;type=read:status=OK:pw=').slice(1)
 expect(pastes).toHaveLength(2)
 for(const [i,part] of pastes.entries()){
  const tag=part.split(st)[0]
  const data='DATA:mime=aW1hZ2UvcG5n'
  expect(part.startsWith(tag+st+read(data)+read('DONE')+read('OK'))).toBe(true)
  const payload=[...part.matchAll(/:mime=aW1hZ2UvcG5n;([a-zA-Z0-9+/=]+)/g)].map(m=>Buffer.from(m[1],'base64'))
  expect(Buffer.concat(payload).equals(i?images[2]:edited)).toBe(true)
  const reply=osc('type=read:pw='+tag+':name=UGFzdGUgZXZlbnQ=:mime=aW1hZ2UvcG5n',i?bel:st)
  const real=osc('type=read:mime=aW1hZ2UvcG5n',bel)
  expect([...('a'+reply+real+'b')].map(output).join('')).toBe('a'+real+'b')
 }
 expect(ops(injected.join(''))).toContainEqual(['set',id,expect.objectContaining({blob:sha(edited),w:21,h:33})])
 await Bun.sleep(0)
 expect(injected.join('')).toContain(edited.toString('base64'))
})

test('native remove action uses the positional id and shifts remaining bytes even when ACP deletes only the tail',()=>{
 const {input,frame,add}=setup()
 input(transfer(png(4,5)))
 const first=add(),button=first.c[1].c[1]
 input(transfer(png(6,7)));add(1)
 expect(button.p.text).toBe('×')
 expect(input(host({ev:'action',id:button.id,act:button.p.actions.click}))).toBe(host({sf:'acp',ev:'action',id:pill(0).id,act:'remove'}))
 const shifted=frame(['del',pill(1).id])
 expect(shifted).toContain(sha(png(6,7)))
 expect(input(change(first.c[0].id,png(7,8)))).toBe('')
 const id=ops(shifted).find(op=>op[0]==='add')[4].c[0].id
 frame(['set',chips,{hidden:true}],['del',pill(0).id])
 expect(input(change(id,png(7,8)))).toBe('')
 expect(add()).toEqual(pill(0))
})

test('worker chat hides coordinator chips, ignores worker pastes and restores the same draft',async()=>{
 const {proxy,injected,input,add}=setup()
 input(transfer(png(1,2)))
 const card=add()
 await proxy.openWorkerChat('w')
 expect(ops(injected.join(''))).toContainEqual(['set',chips,{hidden:true}])
 const edit=change(card.c[0].id,png(3,4))
 expect(input(transfer(png(4,5))+edit)).toBe('')
 proxy.exitWorkerChat()
 expect(ops(injected.join(''))).toContainEqual(['set',chips,{hidden:false}])
 expect(input(edit)).toContain('type=read:status=OK')
 expect(add(1)).toEqual(pill(1))
})

test('reset and close cancel staging, discard partial pastes and invalidate old annotation events',async()=>{
 for(const close of [false,true]){
  const {proxy,injected,input,output,add}=setup()
  input(transfer(png(1,2)))
  const card=add()
  input(transfer(png(3,4)).slice(0,-read('DONE',bel).length))
  if(close)output(apc('x',{id:'acp'}))
  else proxy.resetSession()
  await Bun.sleep(0)
  expect(injected.join('')).not.toContain('_tsp;b;')
  if(!close)expect(injected.join('')).toContain('"k":"attachment"')
  expect(input(change(card.c[0].id,png(2,3)))).toBe('')
  output(apc('o',{id:'acp',role:'omp.session'}))
  expect(input(read('DONE'))).toBe(read('DONE'))
 }
})

test('bad headers, excessive dimensions and unsupported kinds leave native pills intact',()=>{
 const {input,add}=setup()
 input(transfer(Buffer.from('invalid'))+transfer(png(4097,100))+transfer(png(9,10)))
 expect(add()).toEqual(pill(0))
 expect(add(1)).toEqual(pill(1))
 expect(add(2).c[0].p.blob).toBe(sha(png(9,10)))
 const old=setup([], 'acp',['attachment'])
 old.input(transfer(png(8,9)))
 expect(old.add()).toEqual(pill(0))
})

test('over-limit transfers keep their native slot and never displace a later image',()=>{
 const {input,add}=setup()
 const start=read('OK'),end=read('DONE')
 const part=read('DATA:mime=aW1hZ2UvcG5n;'+png(1,2,64*1024).toString('base64'))
 input(start)
 for(let i=0;i<=MAX_BLOB_BYTES/(64*1024);i++)expect(input(part).length).toBe(part.length)
 input(end+transfer(png(4,5)))
 expect(add()).toEqual(pill(0))
 expect(add(1).c[0].p.blob).toBe(sha(png(4,5)))
})

test('invalid annotation, incomplete capture and unsupported suffix never remove an attachment',()=>{
 const {input,frame,add}=setup()
 const bytes=png(4,5)
 input(transfer(bytes))
 const id=add().c[0].id
 expect(input(change(id,png(5000,50)))).toBe('')
 expect(input(host({ev:'change',id,value:{mime:'image/png',data:bytes.toString('base64'),w:7,h:5}}))).toBe('')
 input(transfer(png(8,9)).slice(0,-read('DONE',bel).length))
 expect(input(change(id,bytes))).toBe('')
 input(read('EIO'))
 input(transfer(png(9000,90)))
 expect(add(1)).toEqual(pill(1))
 expect(input(change(id,bytes))).toBe('')
 frame(['del',pill(1).id])
 expect(input(change(id,bytes))).toContain('"act":"remove"')
})

test('native omp and unrelated protocol traffic pass through untouched',async()=>{
 for(const sf of ['acp','omp']){
  const {input,add,injected}=setup(['annotate'],sf)
  const data=transfer(png(1,1))
  const text='\x1b[200~'+data+'\x1b[201~'+osc('type=wdata:mime=aW1hZ2UvcG5n;YWJj')+change('other',png(1,2))
  const raw=sf==='omp'?text+data+change('orch.composer.image.1',png(2,3)):text
  expect(input(raw)).toBe(raw)
  expect(add()).toEqual(pill(0))
  await Bun.sleep(0)
  expect(injected.join('')).not.toContain('_tsp;b;')
 }
})

const b64=(s:string)=>Buffer.from(s).toString('base64')
const quoted=(path:string)=>"'"+path.replaceAll("'","'\\''")+"'"
const ternPasteEvent=read('OK:pw=cHc=')+read('DATA:mime=Lg==:pw=cHc=;'+b64('text/plain\n'))+read('DONE:pw=cHc=')
const textReply=(text:string)=>read('OK')+read('DATA:mime='+b64('text/plain')+';'+b64(text))+read('DONE')
async function until(check:()=>unknown){
 for(let i=0;i<400&&!check();i++)await Bun.sleep(5)
 expect(check()).toBeTruthy()
}
function dropSetup(gateway=true,sf='acp'){
 dir=mkdtempSync(join(tmpdir(),'tern-drop-'))
 const files={png:join(dir,'shot one.png'),md:join(dir,'notes.md'),mp3:join(dir,'tone.mp3')}
 writeFileSync(files.png,encodePng(new Uint8Array(4*3*2).fill(90),3,2))
 writeFileSync(files.md,'notes');writeFileSync(files.mp3,'x')
 const child:string[]=[]
 const env=setup([],sf,['card','image','attachment','row','text','button','toast'],s=>child.push(s))
 env.proxy.mediaGateway=gateway
 return {...env,child,files}
}
const pwOf=(event:string)=>event.match(/type=read:status=OK:pw=([^\x1b]+)\x1b\\/)?.[1]
const childRead=(pw:string,mime:string)=>osc('type=read:pw='+pw+':name='+b64('Paste event')+';'+b64(mime))

test('a dropped image path becomes a native composer image with a manifest and a named chip',async()=>{
 const {input,output,add,child,files}=dropSetup()
 expect(input(ternPasteEvent)).toBe(ternPasteEvent)
 expect([...textReply(quoted(files.png)+' ')].map(input).join('')).toBe(read('OK')+read('DONE'))
 await until(()=>child.length)
 const pw=pwOf(child[0])!
 expect(child[0]).toContain(':mime=Lg==:pw='+pw+';'+b64('image/png'))
 expect(output('a'+childRead(pw,'image/png')+'b')).toBe('ab')
 const data=Buffer.concat([...child[1].matchAll(/status=DATA:mime=aW1hZ2UvcG5n;([A-Za-z0-9+/=]+)/g)].map(m=>Buffer.from(m[1],'base64')))
 expect(extractManifest(data,'image/png')?.manifest).toMatchObject({kind:'image',path:files.png,name:'shot one.png'})
 const card=add(0)
 expect(card).toMatchObject({k:'card',p:{role:'omp.composer.chip',kind:'image',head:[{s:'strong',t:'shot one.png'}]}})
 expect(card.c[0].p.blob).toBe(sha(data))
 expect(card.c[1].c[0].p.text).toBe('3×2')
 expect(card.c[1].c[1].p.title).toBe('Remove shot one.png')
})

test('bracketed-paste drops are intercepted too and split frames are reassembled',async()=>{
 const {input,child,files}=dropSetup()
 const wire='x\x1b[200~'+quoted(files.png)+' \x1b[201~y'
 expect([...wire].map(input).join('')).toBe('xy')
 await until(()=>child.length)
 expect(child[0]).toContain(b64('image/png'))
})

test('non-media, mixed and native omp drops pass through untouched',async()=>{
 for(const [sf,text] of [['acp','md'],['acp','mixed'],['omp','png']] as const){
  const {input,child,files}=dropSetup(true,sf)
  const payload=text==='md'?quoted(files.md):text==='mixed'?quoted(files.png)+' '+quoted(files.md):quoted(files.png)
  const reply=textReply(payload+' ')
  expect([...reply].map(input).join('')).toBe(reply)
  const paste='\x1b[200~'+payload+'\x1b[201~'
  expect(input(paste)).toBe(paste)
  await Bun.sleep(20)
  expect(child).toEqual([])
  rmSync(dir!,{recursive:true,force:true})
 }
})

test('media that cannot attach falls back to pasting the original path with a warning toast',async()=>{
 const {input,output,injected,child,files}=dropSetup(false)
 const raw=quoted(files.mp3)
 input(textReply(raw+' '))
 await until(()=>child.length)
 const pw=pwOf(child[0])!
 expect(child[0]).toContain(b64('text/plain'))
 output(childRead(pw,'text/plain'))
 await until(()=>child.length>1)
 expect(Buffer.from(child[1].match(/;([A-Za-z0-9+/=]+)\x1b\\/)![1],'base64').toString()).toBe(raw+' ')
 await until(()=>ops(injected.join('')).some(op=>op[0]==='add'&&op[4]?.k==='toast'))
 const toast=ops(injected.join('')).find(op=>op[0]==='add'&&op[4]?.k==='toast')
 expect(toast[4].p).toMatchObject({tone:'warning',sub:'tone.mp3',text:expect.stringContaining('gateway')})
})

test('a session reset cancels queued drops and ignores the stale child read',async()=>{
 const {proxy,input,output,child,files}=dropSetup()
 input(textReply(quoted(files.png)+' '+quoted(files.png)+' '))
 await until(()=>child.length)
 proxy.resetSession()
 output(childRead(pwOf(child[0])!,'image/png'))
 await Bun.sleep(30)
 expect(child).toHaveLength(1)
})
