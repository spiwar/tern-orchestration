import {afterEach,expect,test} from 'bun:test'
import {createHash} from 'node:crypto'
import {existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {TspProxy,apc} from '../src/tsp-proxy'
import {MAX_BLOB_BYTES,displayImageBlob,imageBlob,parseImageDimensions,type ImageBlob} from '../src/read-image-preview'
import {ComposerImageBridge,linkDisplayTransport} from '../src/composer-image-bridge'
import type {ImageRelay} from '../src/image-relay'
import {encodePng,prepareMedia} from '../src/composer-media-drop'
import {extractManifest,mediaTool,runMediaTool} from '../src/media-attachments'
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

function webp(w:number,h:number,size=40){
 const buf=Buffer.alloc(size)
 buf.write('RIFF',0,'latin1');buf.write('WEBP',8,'latin1');buf.write('VP8X',12,'latin1')
 buf.writeUIntLE(w-1,24,3);buf.writeUIntLE(h-1,27,3)
 return buf
}

function transfer(bytes:Buffer,mime='image/png',size=13){
 const attr=':mime='+Buffer.from(mime).toString('base64')
 let frames=read('OK:pw=host',bel)+read('DATA'+attr)+read('DONE')+read('OK')
 for(let i=0;i<bytes.length;i+=size)frames+=read('DATA'+attr+';'+bytes.toString('base64',i,i+size),i%2?st:bel)
 return frames+read('DONE',bel)
}

type TestNode={id:string;k:string;p:Record<string,any>;c:TestNode[]}
function pill(n:number,mime='image/png'):TestNode{
 const key='a'+n
 return {id:chips+'.'+key,k:'attachment',p:{name:'Image '+(n+1),key,variant:'pill',mime,removable:true}} as unknown as TestNode
}

function nativeChip(n:number):TestNode{
 const {id,p:{key,name}}=pill(n)
 return {id,k:'card',p:{key,role:'omp.composer.chip',kind:'image',head:'#'+(n+1),end:id+'.end'},c:[
  {id:id+'.picture',k:'image',p:{key:'picture',blob:'native',alt:name,w:2,h:2}},
  {id:id+'.size',k:'text',p:{key:'size',text:'2×2'}},
  {id:id+'.end',k:'icon',p:{key:'end',name:'x',title:'Remove image',actions:{click:'click'}}},
 ]} as unknown as TestNode
}

function change(id:string,bytes:Buffer){
 return host({sf:'acp',ev:'change',id,value:{mime:'image/png',data:bytes.toString('base64'),w:bytes.readUInt32BE(16),h:bytes.readUInt32BE(20)}},bel)
}

function ops(s:string):any[]{
 return [...s.matchAll(/\x1b_tsp;f;(\{.*?\})\x1b\\/g)].flatMap(m=>JSON.parse(m[1]).ops)
}

function mount(...nodes:any[]):any{
 return [[chips,{parent:'dock',k:'row',props:{role:'omp.composer.chips'}}],
  ...nodes.flatMap(node=>[[node.id,{parent:chips,k:node.k,props:node.p}],...(node.c??[]).map((child:any)=>[child.id,{parent:node.id,k:child.k,props:child.p}])])]
}

function relayStub(){
 const released:string[]=[],packed:ImageBlob[]=[],originals=new Map<string,ImageBlob>()
 const relay={
  released,packed,select(){},
  pack(image:ImageBlob){
   packed.push(image)
   originals.set(image.id,image)
   const bytes=Buffer.concat([png(1,1),Buffer.from(image.id)])
   return {id:sha(bytes),mime:'image/png',bytes,width:1,height:1}
  },
  original(){return undefined},
  originalById(id:string){return originals.get(id)},
  release(id:string){released.push(id)},
  close(){originals.clear()},
  handle(){return new Response(null,{status:404})},
 }
 return relay as unknown as ImageRelay&{released:string[];packed:ImageBlob[]}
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

test('removing the first identical image keeps surviving revision keys and thumbnail controls',()=>{
 const {input,frame,add}=setup()
 const bytes=png(2,2)
 const cards=[0,1,2].map(key=>{
  input(transfer(bytes))
  return add(key)
 })
 const [first,second,last]=cards
 const remove=host({ev:'action',id:first.c[1].c[1].id,act:'remove'})
 expect(input(remove)).toBe(host({sf:'acp',ev:'action',id:first.id,act:'remove'}))
 const update=ops(frame(['del',first.id],['set',second.id,{name:'Image 1'}],['set',last.id,{name:'Image 2'}]))
 expect(update.filter(([op])=>op==='del'||op==='add')).toEqual([['del',first.id]])
 expect(input(change(first.c[0].id,png(8,8)))).toBe('')
 const wire=input(change(second.c[0].id,png(3,4)))
 expect(wire).toContain(bytes.toString('base64'))
 expect(wire.endsWith([last,second].map(card=>host({sf:'acp',ev:'action',id:card.id,act:'remove'})).join(''))).toBe(true)
})

test('a simultaneous deletion and paste match revision keys even when node IDs are opaque',()=>{
 const {input,frame}=setup()
 const [first,second,next]=[2,10,15].map((key,i)=>({...pill(key),id:chips+'.slot'+i}))
 const add=(node:ReturnType<typeof pill>)=>['add',node.id,chips,null,node]
 const a=png(1,2),b=png(3,4),c=png(5,6)
 input(transfer(a)+transfer(b))
 const initial=ops(frame(['set',chips,{hidden:false}],add(second),add(first)))
 const thumb=initial.find(op=>op[1]===second.id)[4].c[0]
 expect(thumb.p.blob).toBe(sha(b))
 input(host({sf:'acp',ev:'action',id:first.id,act:'remove'})+transfer(c))
 const update=ops(frame(['del',first.id],add(next)))
 expect(update.find(op=>op[1]===next.id)[4].c[0].p.blob).toBe(sha(c))
 expect(input(change(thumb.id,png(4,3)))).toContain(c.toString('base64'))
})

test('annotation rebinds the edited image and following attachments to new revision keys',()=>{
 const {input,frame}=setup()
 const [prefix,first,last]=[2,7,12].map(nativeChip)
 const before=png(3,4),edited=png(9,10),tail=png(5,6)
 const add=(node:ReturnType<typeof nativeChip>)=>['add',node.id,chips,null,node]
 input(transfer(before)+transfer(png(4,5))+transfer(tail))
 frame(['set',chips,{hidden:false}],add(prefix),add(first),add(last))
 const wire=input(change(first.c[0].id,edited))
 expect(wire).not.toContain(before.toString('base64'))
 expect(wire).toContain(tail.toString('base64'))
 const [replacement,next]=[19,21].map(nativeChip)
 const update=ops(frame(['del',last.id],['del',first.id],add(next),add(replacement)))
 for(const card of [replacement,next])expect(update.find(op=>op[1]===card.id)[4].c[0].p.actions.click).toBe('annotate')
 const again=input(change(prefix.c[0].id,png(7,8)))
 expect(again).toContain(edited.toString('base64'))
 expect(again.indexOf(tail.toString('base64'))).toBeGreaterThan(again.indexOf(edited.toString('base64')))
 expect(again.endsWith([next,replacement,prefix].map(card=>host({sf:'acp',ev:'action',id:card.p.end,act:'click'})).join(''))).toBe(true)
})

test('stable keys preserve a replay rendered before the original chip is detached',()=>{
 const bridge=new ComposerImageBridge(()=>{},()=>{})
 bridge.stableKeys=true
 bridge.annotate=true
 const original=nativeChip(0),replacement=nativeChip(1)
 const sync=(...cards:ReturnType<typeof nativeChip>[])=>{
  const nodes:Parameters<typeof bridge.sync>[0]=[[chips,{parent:'dock',k:'row',props:{role:'omp.composer.chips'}}]]
  for(const card of cards){
   nodes.push([card.id,{parent:chips,k:card.k,props:card.p}])
   for(const child of card.c)nodes.push([child.id,{parent:card.id,k:child.k,props:child.p}])
  }
  bridge.sync(nodes,[])
 }
 bridge.capture('type=read:status=DATA:mime=aW1hZ2UvcG5n;'+png(1,2).toString('base64'))
 bridge.capture('type=read:status=DONE')
 bridge.addedNode(original)
 sync(original)
 const edit={data:png(3,4).toString('base64'),mime:'image/png',w:3,h:4}
 expect(bridge.event(original.c[0].id,'change','',edit,false)).toContain(edit.data)
 bridge.addedNode(replacement)
 sync(original,replacement)
 sync(replacement)
 expect(bridge.blob(sha(png(3,4)))).toBeDefined()
 expect(bridge.event(replacement.c[0].id,'change','',edit,false)).toContain(replacement.p.end)
})

test('annotation waits for every replacement and every original to retire before replaying again',()=>{
 const {input,frame,injected}=setup(['annotate','picker-tap'])
 const [first,last,replacement,tail]=[0,1,2,3].map(nativeChip)
 const add=(card:ReturnType<typeof nativeChip>)=>['add',card.id,chips,null,card]
 const next=png(5,6),edit=png(7,8)
 input(transfer(png(1,2))+transfer(next))
 frame(['set',chips,{hidden:false}],add(first),add(last))
 expect(input(change(first.c[0].id,png(3,4)))).toContain(next.toString('base64'))
 const blocked=(card:ReturnType<typeof nativeChip>)=>expect(input(change(card.c[0].id,edit))).toBe('')
 blocked(first)
 frame(add(replacement))
 blocked(last)
 frame(add(tail))
 blocked(replacement)
 frame(['del',last.id])
 blocked(first)
 blocked(tail)
 expect(injected.join('')).not.toContain(sha(edit))
 frame(['del',first.id])
 const wire=input(change(replacement.c[0].id,edit))
 expect(wire).toContain(edit.toString('base64'))
 expect(wire).toContain(next.toString('base64'))
 expect(wire.match(/status=OK:pw=/g)).toHaveLength(2)
})

test('contiguous replay without picker-tap retains the edited image when the original key disappears',()=>{
 const {input,frame}=setup(['annotate'])
 const original=nativeChip(0),replacement=nativeChip(1)
 input(transfer(png(1,2)))
 frame(['set',chips,{hidden:false}],['add',original.id,chips,null,original])
 expect(input(change(original.c[0].id,png(3,4)))).toContain(original.p.end)
 frame(['add',replacement.id,chips,null,replacement])
 expect(input(change(original.c[0].id,png(5,6)))).toBe('')
 frame(['del',original.id],['set',replacement.id,{head:'#1'}])
 const wire=input(change(replacement.c[0].id,png(7,8)))
 expect(wire).toContain(replacement.p.end)
 expect(wire.match(/status=OK:pw=/g)).toHaveLength(1)
})

test('a positional replay unlocks the original after the temporary tail disappears',()=>{
 const {input,add,frame}=setup()
 input(transfer(png(1,2)))
 const original=add()
 const edit=change(original.c[0].id,png(3,4))
 expect(input(edit)).toContain(original.id)
 expect(add(1)).toEqual(pill(1))
 frame(['del',pill(1).id])
 expect(input(edit)).toContain(original.id)
})

test('a positional replay can settle in one native picture update',()=>{
 const {input,frame}=setup()
 const original=nativeChip(0),picture=original.c[0].id
 input(transfer(png(1,2)))
 frame(['set',chips,{hidden:false}],['add',original.id,chips,null,original])
 const edited=png(3,4)
 expect(input(change(picture,edited))).toContain(original.p.end)
 frame(['set',original.id,{head:'#1'}])
 expect(input(change(picture,png(5,6)))).toBe('')
 frame(['set',picture,{blob:sha(edited)}])
 expect(input(change(picture,png(5,6)))).toContain(original.p.end)
})

test('retiring the originals cannot unlock an incomplete replacement suffix',()=>{
 const {input,frame}=setup()
 const [prefix,first,last,replacement,tail]=[0,1,2,3,4].map(nativeChip)
 const add=(card:ReturnType<typeof nativeChip>)=>['add',card.id,chips,null,card]
 const edited=png(7,8),next=png(5,6)
 input(transfer(png(1,2))+transfer(png(3,4))+transfer(next))
 frame(['set',chips,{hidden:false}],add(prefix),add(first),add(last))
 expect(input(change(first.c[0].id,edited))).toContain(next.toString('base64'))
 frame(add(replacement))
 frame(['del',last.id],['del',first.id])
 const edit=change(prefix.c[0].id,png(9,10))
 expect(input(edit)).toBe('')
 frame(add(tail))
 const wire=input(edit)
 expect(wire).toContain(edited.toString('base64'))
 expect(wire).toContain(next.toString('base64'))
 expect(wire.match(/status=OK:pw=/g)).toHaveLength(3)
})

test('native audio, video and PDF pills retain their controls and bound image replay to a safe suffix',()=>{
 const {input,frame}=setup()
 const first=nativeChip(3),last=nativeChip(31)
 const media=['audio','video','pdf'].map((kind,i)=>{
  const {id,p}=pill(8+i,['audio/mpeg','video/mp4','application/pdf'][i])
  return {id,k:'attachment',p:{...p,kind,role:'omp.composer.chip',path:join(tmpdir(),['tone.mp3','clip.mp4','paper.pdf'][i])}}
 })
 const tail=png(6,7)
 input(transfer(png(1,2))+transfer(tail))
 const mounted=ops(frame(['set',chips,{hidden:false}],...[first,...media,last].map(node=>['add',node.id,chips,null,node])))
 for(const file of media)expect(mounted.find(op=>op[1]===file.id)[4]).toEqual(file)
 expect(input(change(first.c[0].id,png(4,5)))).toBe('')
 expect(mounted.find(op=>op[1]===last.id)[4].c[0].p.actions.click).toBe('annotate')
 for(const [i,file] of media.entries()){
  const remove=host({sf:'acp',ev:'action',id:file.id,act:'remove'})
  expect(input(remove)).toBe(remove)
  const update=ops(frame(['del',file.id]))
  expect(update.some(op=>op[1]===first.c[0].id&&op[2]?.actions?.click==='annotate')).toBe(i===media.length-1)
 }
 const wire=input(change(first.c[0].id,png(4,5)))
 expect(wire).toContain(tail.toString('base64'))
 for(const file of media)expect(wire).not.toContain(file.id)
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
  const original=structuredClone(card)
  nodes.push([card.id,{parent:chips,k:card.k,props:original.p}])
  for(const child of original.c)nodes.push([child.id,{parent:card.id,k:child.k,props:child.p}])
  bridge.expect(image,m)
  bridge.addedNode(card)
  const initial:any[]=[]
  bridge.sync(nodes,initial)
  expect(initial).toEqual([])
  const props=m.kind==='image'?{...original.p,kind:'image',tone:'accent',title:m.name}:{...original.p,head:m.name,kind:m.kind,tone:'accent'}
  expect(card.p).toEqual(props)
  if(m.kind==='image')expect(card.c[0]).toEqual({...original.c[0],p:{...original.c[0].p,title:'Annotate',actions:{click:'annotate'}}})
  else expect(card.c[0]).toEqual(original.c[0])
  expect(card.c[1].p.text).toBe(m.meta)
  expect(card.c[2]).toEqual(original.c[2])
  const update:any[]=[['set',card.id,{head:'#1'}],['set',card.c[1].id,{text:'2×2'}]]
  bridge.sync(nodes,update)
  if(m.kind==='image'){
   expect(update).toContainEqual(['set',card.id,{head:'#1'}])
   const bad:any[]=[['set',card.id,{head:m.name}]]
   bridge.sync(nodes,bad)
   expect(bad).toEqual([])
  }else expect(update).toContainEqual(['set',card.id,{head:m.name,kind:m.kind,tone:'accent'}])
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
 expect(card).toMatchObject({id:chips+'.a0',k:'card',p:{role:'omp.composer.chip',head:[{s:'strong',t:'#1'}],title:'Image 1'}})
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
 for(let i=0;i<100&&!injected.some(s=>s.includes('"q":"blobs"'));i++)await Bun.sleep(5)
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

test('tall and wide screenshots display while invalid, excessive and oversized WebP attachments stay pills',()=>{
 const {input,add}=setup()
 const wide=png(4097,100),tall=png(1440,8000),small=png(9,10)
 input(transfer(Buffer.from('invalid'))+transfer(wide)+transfer(tall)+transfer(png(16385,1))+transfer(webp(5000,5000))+transfer(small))
 expect(add()).toEqual(pill(0))
 expect(add(1).c[0].p).toMatchObject({blob:sha(wide),w:4097,h:100,max:{w:'12ch',h:'4lines'},fit:'contain'})
 expect(add(1).c[0].p.actions).toBeUndefined()
 expect(add(1).c[1].c[0].p.text).toBe('4097×100')
 expect(add(2).c[0].p).toMatchObject({blob:sha(tall),w:1440,h:8000,max:{w:'12ch',h:'4lines'},fit:'contain'})
 expect(add(2).c[0].p.actions).toBeUndefined()
 expect(add(2).c[1].c[0].p.text).toBe('1440×8000')
 expect(add(3)).toEqual(pill(3))
 expect(add(4,'image/webp')).toEqual(pill(4,'image/webp'))
 expect(add(5).c[0].p.blob).toBe(sha(small))
 expect(add(5).c[0].p.actions.click).toBe('annotate')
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
 input(transfer(png(16385,1)))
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

test('small clipboard images keep the exact incoming packets and preview without asynchronous writes',()=>{
 const {input,child,add}=dropSetup()
 const bytes=encodePng(new Uint8Array(24),3,2)
 const wire=transfer(bytes,'image/png',7)
 expect(input(wire)).toBe(wire)
 expect(input('\r')).toBe('\r')
 expect(child).toEqual([])
 expect(add().c[0].p.blob).toBe(sha(bytes))
})

test.each(['\r','\x1b[13;28;13;1;0;1_'])('Enter between OK and image data follows the attachment through the proxy (%p)',key=>{
 const {input,child,add}=dropSetup()
 const bytes=encodePng(new Uint8Array(24),3,2)
 const wire=transfer(bytes,'image/png',7)
 const split=wire.indexOf(read('OK'))+read('OK').length
 expect(input(wire.slice(0,split))).toBe(wire.slice(0,split))
 for(const c of key)expect(input(c)).toBe('')
 expect(child).toEqual([])
 expect(input(wire.slice(split))).toBe('')
 expect(child).toEqual([wire.slice(split),key])
 expect(add().c[0].p.blob).toBe(sha(bytes))
})

test.skipIf(!mediaTool('ffmpeg'))('a JPEG with late SOF after APP and COM segments is resized for the clipboard and large file drops',async()=>{
 const {input,child,add}=dropSetup()
 const jpeg=await runMediaTool('ffmpeg',['-f','lavfi','-i','color=size=8192x8','-frames:v','1','-c:v','mjpeg','-f','image2pipe','pipe:1'])
 const segment=(marker:number)=>Buffer.concat([Buffer.from([0xff,marker,0x9c,0x42]),Buffer.alloc(40000)])
 const metadata=Buffer.concat([segment(0xef),segment(0xfe)])
 const padded=(count:number)=>Buffer.concat([jpeg.subarray(0,2),...Array(count).fill(metadata),jpeg.subarray(2)])
 const bytes=padded(1)
 expect(parseImageDimensions(bytes.subarray(0,65536),'image/jpeg')).toBeUndefined()
 expect(parseImageDimensions(bytes,'image/jpeg')).toEqual({width:8192,height:8})
 const wire=transfer(bytes,'image/jpeg',3072)
 const split=wire.indexOf(read('OK'))+read('OK').length
 expect(input(wire.slice(0,split))).toBe(wire.slice(0,split))
 expect(input('\r')).toBe('')
 expect(input(wire.slice(split))).toBe('')
 await until(()=>child.includes('\r'))
 expect(child).toHaveLength(2)
 const fitted=Buffer.concat([...child[0].matchAll(/status=DATA:mime=[^;]+;([A-Za-z0-9+/=]+)/g)].map(m=>Buffer.from(m[1],'base64')))
 expect(parseImageDimensions(fitted,'image/jpeg')).toEqual({width:4096,height:4})
 expect(add(0,'image/jpeg').c[0].p).toMatchObject({blob:sha(bytes),w:8192,h:8})
 const path=join(dir!,'wide.jpg')
 const large=padded(220)
 expect(large.length).toBeGreaterThan(MAX_BLOB_BYTES)
 writeFileSync(path,large)
 const file=await prepareMedia(path,'image',{gateway:true})
 expect(parseImageDimensions(file.bytes,file.mime)).toEqual({width:4096,height:4})
 expect(extractManifest(file.bytes,file.mime)?.manifest).toMatchObject({width:8192,height:8,size:large.length,path})
})

test.skipIf(!mediaTool('ffmpeg'))('a wide clipboard image keeps its offered MIME key while previews keep the original and transport stays fitted',async()=>{
 const {input,child,add}=dropSetup()
 const bytes=encodePng(new Uint8Array(8192*4*4),8192,4)
 const mime='image/webp'
 const wire=transfer(bytes,mime,9)
 expect(input(wire+'\r')).toBe(wire.slice(0,wire.indexOf(read('OK')))+read('OK'))
 await until(()=>child.includes('\r'))
 expect(child).toHaveLength(2)
 expect(child[0]).toContain('DATA:mime='+b64(mime))
 const fitted=Buffer.concat([...child[0].matchAll(/status=DATA:mime=[^;]+;([A-Za-z0-9+/=]+)/g)].map(m=>Buffer.from(m[1],'base64')))
 expect(parseImageDimensions(fitted,'image/png')).toEqual({width:4096,height:2})
 expect(add().c[0].p).toMatchObject({blob:sha(bytes),w:8192,h:4})
 const next=png(4,5)
 expect(input(transfer(next))).toBe(transfer(next))
 expect(add(1).c[0].p.blob).toBe(sha(next))
})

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
 expect(card).toMatchObject({k:'card',p:{role:'omp.composer.chip',kind:'image',head:[{s:'strong',t:'#1'}],title:'shot one.png'}})
 expect(card.c[0].p.blob).toBe(sha(data))
 expect(card.c[1].c[0].p.text).toBe('3×2')
 expect(card.c[1].c[1].p.title).toBe('Remove shot one.png')
})

test('split bracketed-paste drops keep subsequent typing behind the attachment',async()=>{
 const {input,output,child,files}=dropSetup()
 const wire='x\x1b[200~'+quoted(files.png)+' \x1b[201~y'
 expect([...wire].map(input).join('')).toBe('x')
 await until(()=>child.length)
 expect(child[0]).toContain(b64('image/png'))
 output(childRead(pwOf(child[0])!,'image/png'))
 await until(()=>child.length===3)
 expect(child[1]).toContain('status=DONE')
 expect(child[2]).toBe('y')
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

test('legacy file images keep short #N headings, filename titles and renumber around non-image media',()=>{
 const bridge=new ComposerImageBridge(()=>{},()=>{})
 bridge.annotate=true
 const long='a'.repeat(180)+'.png'
 const img1=imageBlob(png(3,4),'image/png')!,video=imageBlob(png(5,6),'image/png')!,img2=imageBlob(png(7,8),'image/png')!
 bridge.expect(img1,{kind:'image',name:long,meta:'3×4'},'image/png')
 bridge.expect(video,{kind:'video',name:'clip.mp4',meta:'5s'},'image/png')
 bridge.expect(img2,{kind:'image',name:'second.png',meta:'7×8'},'image/png')
 const raw=[pill(0),pill(1),pill(2)],fresh=()=>raw.map(p=>structuredClone(p)),added=raw.map(p=>structuredClone(p))
 for(const node of added)bridge.addedNode(node)
 const first:any[]=[]
 bridge.sync(mount(...fresh()),first)
 const [image1,clip,image2]=added
 expect(image1.p).toMatchObject({head:[{s:'strong',t:'#1'}],title:long,kind:'image'})
 expect(image1.c[0].p.actions).toBeUndefined()
 expect(image1.c[1].c[0].p.text).toBe('3×4')
 expect(image1.c[1].c[1].p.title).toBe('Remove '+long)
 expect(clip.p).toMatchObject({head:[{s:'strong',t:'clip.mp4'}],title:'clip.mp4',kind:'video'})
 expect(clip.c[0].p.actions).toBeUndefined()
 expect(clip.c[1].c[0].p.text).toBe('5s')
 expect(image2.p).toMatchObject({head:[{s:'strong',t:'#2'}],title:'second.png',kind:'image'})
 expect(image2.c[0].p.actions.click).toBe('annotate')
 expect(image2.c[0].p.blob).toBe(img2.id)
 expect(image2.c[1].c[0].p.text).toBe('7×8')
 const second:any[]=[]
 bridge.sync(mount(...fresh().slice(1)),second)
 expect(second).toContainEqual(['set',image2.id,{head:[{s:'strong',t:'#1'}],title:'second.png'}])
 expect(second.some(([op])=>op==='move'||op==='add'||op==='del')).toBe(false)
})

test('annotating a file image replays a packed carrier while keeping the full blob and filename',()=>{
 const relay=relayStub(),injected:any[]=[]
 const bridge=new ComposerImageBridge(()=>{},ops=>injected.push(ops))
 bridge.relay=relay
 bridge.annotate=true
 const img={...imageBlob(png(7,8,70000),'image/png')!,mime:'image/jpeg'}
 const chip={kind:'image',name:'scan.png',meta:'7×8'} as const
 bridge.expect(img,chip,'image/png')
 const original=pill(0,'image/png')
 bridge.addedNode(original)
 bridge.sync(mount(original),[])
 expect(original.p).toMatchObject({head:[{s:'strong',t:'#1'}],title:'scan.png'})
 expect(original.c[0].p.actions.click).toBe('annotate')
 expect(original.c[0].p.blob).toBe(img.id)
 expect(original.c[1].c[0].p.text).toBe('7×8')
 const edited=png(9,10)
 const wire=bridge.event(original.c[0].id,'change','',{mime:'image/png',data:edited.toString('base64'),w:9,h:10},false)
 const editedBlob=imageBlob(edited,'image/png')!
 const carrierBytes=Buffer.concat([png(1,1),Buffer.from(editedBlob.id)])
 expect(relay.packed.map(image=>image.id)).toEqual([editedBlob.id])
 expect(wire).toContain(carrierBytes.toString('base64'))
 expect(wire).not.toContain(edited.toString('base64'))
 expect(typeof wire==='string'&&wire.endsWith(host({sf:'acp',ev:'action',id:original.id,act:'remove'}))).toBe(true)
 expect(injected.flat()).toContainEqual(['set',original.c[0].id,expect.objectContaining({blob:editedBlob.id,w:9,h:10})])
 expect(injected.flat()).toContainEqual(['set',original.c[0].id+'.dims',{text:'9×10',tone:'muted',wrap:'none'}])
 expect(relay.released).toContain(img.id)
 expect(bridge.blob(editedBlob.id)).toBeDefined()
 const replacement=pill(1,'image/png')
 bridge.addedNode(replacement)
 bridge.sync(mount(replacement),[])
 expect(replacement.p).toMatchObject({head:[{s:'strong',t:'#1'}],title:'scan.png',kind:'image'})
 expect(replacement.c[0].p).toMatchObject({blob:editedBlob.id,w:9,h:10,actions:{click:'annotate'}})
 expect(replacement.c[1].c[0].p.text).toBe('9×10')
 expect(replacement.c[1].c[1].p.title).toBe('Remove scan.png')
 expect(bridge.blob(sha(carrierBytes))).toBeUndefined()
 expect(relay.released).not.toContain(editedBlob.id)
 bridge.reset()
 expect(relay.released).toContain(editedBlob.id)
})

test('relay expect stages the full original before a chip arrives and releases pending cleanup only on reset',async()=>{
 const published:ImageBlob[]=[]
 const bridge=new ComposerImageBridge(blob=>published.push(blob),()=>{})
 const relay=relayStub()
 bridge.relay=relay
 process.env.TERN_BLOB_DIR=dir=mkdtempSync(join(tmpdir(),'tern-relay-'))
 const bytes=png(640,480,70000),img=imageBlob(bytes,'image/png')!
 relay.pack(img)
 bridge.expect(img,{kind:'image',name:'large.png',meta:'640×480'},'image/png')
 expect(bridge.blob(img.id)).toBe(img)
 await until(()=>published.length)
 expect(published[0]).toBe(img)
 expect(readdirSync(dir)).toEqual([img.id])
 expect(readFileSync(join(dir,img.id)).equals(bytes)).toBe(true)
 bridge.reset()
 expect(relay.released).toContain(img.id)
 expect(bridge.blob(img.id)).toBe(img)
 relay.close()
 expect(bridge.blob(img.id)).toBeUndefined()
})

test('native file images keep Tern #N headings, gain filename titles and real dimensions, and annotate with relay',()=>{
 const relay=relayStub(),injected:any[]=[]
 const bridge=new ComposerImageBridge(()=>{},ops=>injected.push(ops))
 bridge.relay=relay
 bridge.annotate=true
 const card=nativeChip(0),picture=card.c[0].id,end=card.c[2]
 const img=imageBlob(png(40,30),'image/png')!
 bridge.expect(img,{kind:'image',name:'photo.jpg',meta:'40×30'},'image/png')
 bridge.addedNode(card)
 bridge.sync(mount(card),[])
 expect(card.p).toMatchObject({head:'#1',title:'photo.jpg',kind:'image',tone:'accent'})
 expect(card.c[0].p.actions.click).toBe('annotate')
 expect(card.c[1].p.text).toBe('40×30')
 expect(card.c[2]).toEqual(end)
 const edited=png(41,31)
 const wire=bridge.event(picture,'change','',{mime:'image/png',data:edited.toString('base64'),w:41,h:31},false)
 const editedBlob=imageBlob(edited,'image/png')!
 expect(wire).toContain(Buffer.concat([png(1,1),Buffer.from(editedBlob.id)]).toString('base64'))
 expect(wire).not.toContain(edited.toString('base64'))
 expect(injected.flat()).toContainEqual(['set',picture,expect.objectContaining({blob:editedBlob.id,w:41,h:31})])
 expect(injected.flat()).toContainEqual(['set',card.c[1].id,{text:'41×31'}])
 const replacement=nativeChip(1)
 bridge.addedNode(replacement)
 bridge.sync(mount(replacement),[])
 expect(replacement.p).toMatchObject({head:'#2',title:'photo.jpg',kind:'image',tone:'accent'})
 expect(replacement.c[0].p).toMatchObject({blob:editedBlob.id,w:41,h:31,actions:{click:'annotate'}})
 expect(replacement.c[1].p.text).toBe('41×31')
 expect(replacement.c[2]).toEqual(nativeChip(1).c[2])
})

function previewBridge(){
 const injected:any[]=[]
 const bridge=new ComposerImageBridge(()=>{},ops=>injected.push(ops))
 bridge.annotate=true
 bridge.previewEnabled=true
 bridge.layerAvailable=true
 return {bridge,injected,flat:()=>injected.flat()}
}

test('legacy image chips link local files and clipboard bytes, keep titles and renumber around unlinked media',async()=>{
 process.env.TERN_BLOB_DIR=dir=mkdtempSync(join(tmpdir(),'tern-links-'))
 const file=join(dir,'shot.png'),bytes=png(3,4)
 writeFileSync(file,bytes)
 const {bridge,injected,flat}=previewBridge()
 const img1=imageBlob(bytes,'image/png')!,img2=imageBlob(png(5,6),'image/png')!,clip=imageBlob(png(7,8),'image/png')!
 bridge.expect(img1,{kind:'image',name:'shot.png',meta:'3×4',path:file},'image/png')
 bridge.expect(img2,{kind:'image',name:'clip.png',meta:'5×6'},'image/png')
 bridge.expect(clip,{kind:'video',name:'clip.mp4',meta:'5s'},'image/png')
 const raw=[pill(0),pill(1),pill(2)],added=raw.map(n=>structuredClone(n))
 for(const node of added)bridge.addedNode(node)
 bridge.sync(mount(...raw),[])
 const [first,second,video]=added
 expect(first.p.actions).toEqual({click:'orch.image.preview'})
 expect(second.p.actions).toEqual({click:'orch.image.preview'})
 expect(video.p.actions).toBeUndefined()
 expect(video.p.head).toEqual([{s:'strong',t:'clip.mp4'}])
 expect(first.p.title).toBe('shot.png')
 expect(second.c[1].c[1].p.title).toBe('Remove clip.png')
 const hrefOf=(id:string,heading:string)=>flat().find(op=>op[0]==='set'&&op[1]===id&&op[2]?.head?.[0]?.t==='\uf03e '+heading)?.[2]?.head?.[0]?.href
 const fileHref=pathToFileURL(file).href
 await until(()=>hrefOf(first.id,'#1'))
 expect(hrefOf(first.id,'#1')).toBe(fileHref)
 expect(flat()).toContainEqual(['set',first.id,{head:[{s:'strong',t:'\uf03e #1',href:fileHref}],title:'shot.png'}])
 await until(()=>hrefOf(second.id,'#2'))
 const clipHref=hrefOf(second.id,'#2')!
 expect(clipHref).not.toBe(fileHref)
 expect(readFileSync(fileURLToPath(clipHref)).equals(png(5,6))).toBe(true)
 expect(flat()).toContainEqual(['set',second.id,{head:[{s:'strong',t:'\uf03e #2',href:clipHref}],title:'clip.png'}])
 const renumber:any[]=[]
 bridge.sync(mount(raw[1],raw[2]),renumber)
 expect(renumber).toContainEqual(['set',second.id,{head:[{s:'strong',t:'\uf03e #1',href:clipHref}],title:'clip.png'}])
 expect(renumber.some(op=>op[0]==='set'&&op[1]===video.id)).toBe(false)
 expect(injected.length).toBeGreaterThan(0)
 bridge.close()
})

test('native image cards link dropped files, rewrite acpchat renumbering and keep filename titles',async()=>{
 process.env.TERN_BLOB_DIR=dir=mkdtempSync(join(tmpdir(),'tern-native-links-'))
 const file=join(dir,'photo.jpg'),bytes=png(40,30)
 writeFileSync(file,bytes)
 const {bridge,flat}=previewBridge()
 const firstImg=imageBlob(bytes,'image/png')!,secondImg=imageBlob(png(5,6),'image/png')!
 bridge.expect(firstImg,{kind:'image',name:'photo.jpg',meta:'40×30',path:file},'image/png')
 bridge.expect(secondImg,{kind:'image',name:'clip.png',meta:'5×6'},'image/png')
 const [first,second]=[nativeChip(0),nativeChip(1)]
 bridge.addedNode(first);bridge.addedNode(second)
 bridge.sync(mount(first,second),[])
 expect(first.p.head).toBe('#1')
 expect(first.p.title).toBe('photo.jpg')
 expect(first.p.actions).toEqual({click:'orch.image.preview'})
 expect(first.c[0].p.actions.click).toBe('annotate')
 const fileHref=pathToFileURL(file).href
 await until(()=>flat().some(op=>op[0]==='set'&&op[1]===first.id&&op[2]?.head?.[0]?.href===fileHref))
 expect(flat()).toContainEqual(['set',first.id,{head:[{s:'strong',t:'\uf03e #1',href:fileHref}]}])
 await until(()=>flat().some(op=>op[0]==='set'&&op[1]===second.id&&op[2]?.head?.[0]?.href))
 const secondHref=flat().find(op=>op[0]==='set'&&op[1]===second.id&&op[2]?.head?.[0]?.href)![2].head[0].href
 expect(secondHref).not.toBe(fileHref)
 expect(readFileSync(fileURLToPath(secondHref)).equals(png(5,6))).toBe(true)
 const update:any[]=[['set',second.id,{head:'#1'}]]
 bridge.sync(mount(second),update)
 expect(update).toContainEqual(['set',second.id,{head:[{s:'strong',t:'\uf03e #1',href:secondHref}]}])
 expect(second.p.title).toBe('clip.png')
 bridge.close()
})

test('image card preview opens a modal overlay in the layer and closes on toggle, outside, escape, renumber and remove',()=>{
 const {bridge,injected,flat}=previewBridge()
 const firstImage=imageBlob(png(3,4),'image/png')!,image=imageBlob(png(5,6),'image/png')!
 bridge.expect(firstImage,{kind:'image',name:'shot.png',meta:'3×4'},'image/png')
 bridge.expect(image,{kind:'image',name:'second.png',meta:'5×6'},'image/png')
 const raw=[pill(0),pill(1)],added=raw.map(n=>structuredClone(n))
 for(const node of added)bridge.addedNode(node)
 bridge.sync(mount(...raw),[])
 const [,second]=added
 const open=()=>bridge.event(second.id,'action','orch.image.preview',null,false)
 expect(bridge.previewOpen).toBe(false)
 expect(open()).toBe(true)
 expect(bridge.previewOpen).toBe(true)
 const addedOverlay=flat().find(op=>op[0]==='add'&&op[1]==='orch.composer.chipPreview')
 expect(addedOverlay?.[2]).toBe('layer')
 const node=addedOverlay![4]
 expect(node.k).toBe('overlay')
 expect(node.p).toEqual({role:'omp.composer.chipPreview',anchor:{node:second.id,side:'above'},size:'md',modal:true,head:'\uf03e #2',meta:'5×6',actions:{outside:'close'}})
 expect(node.c).toEqual([{id:'orch.composer.chipPreview.image',k:'image',p:{blob:image.id,w:5,h:6,alt:'second.png',max:{w:'80ch',h:'24lines'},title:'Annotate',actions:{click:'annotate'}}}])
 const beforeToggle=injected.length
 expect(open()).toBe(true)
 expect(injected.slice(beforeToggle).flat()).toContainEqual(['del','orch.composer.chipPreview'])
 expect(bridge.previewOpen).toBe(false)
 open()
 const beforeOutside=injected.length
 expect(bridge.event('orch.composer.chipPreview','action','close',null,false)).toBe(true)
 expect(injected.slice(beforeOutside).flat()).toContainEqual(['del','orch.composer.chipPreview'])
 expect(bridge.previewOpen).toBe(false)
 open()
 const dismissed:any[]=[]
 bridge.dismissPreview(dismissed)
 expect(dismissed).toEqual([['del','orch.composer.chipPreview']])
 expect(bridge.previewOpen).toBe(false)
 open()
 const beforeRenumber=injected.length,renumber:any[]=[]
 bridge.sync(mount(raw[1]),renumber)
 expect(bridge.previewOpen).toBe(true)
 expect(renumber).toContainEqual(['set','orch.composer.chipPreview',{head:'\uf03e #1'}])
 expect(injected.length).toBe(beforeRenumber)
 const wire=bridge.event(second.c[1].c[1].id,'action','remove',null,false)
 expect(wire).toContain('"act":"remove"')
 expect(bridge.previewOpen).toBe(false)
 expect(flat()).toContainEqual(['del','orch.composer.chipPreview'])
 open()
 const beforeDisable=injected.length
 bridge.previewEnabled=false
 expect(bridge.previewOpen).toBe(false)
 const disabled=injected.slice(beforeDisable).flat()
 expect(disabled).toContainEqual(['del','orch.composer.chipPreview'])
 expect(disabled).toContainEqual(['set',second.id,{actions:null}])
 bridge.close()
})

test('preview actions require overlay support and a mounted layer, and non-image media are ignored',()=>{
 const {bridge,flat}=previewBridge()
 const image=imageBlob(png(3,4),'image/png')!
 bridge.expect(image,{kind:'image',name:'shot.png',meta:'3×4'},'image/png')
 bridge.previewEnabled=false
 const card=structuredClone(pill(0))
 bridge.addedNode(card)
 bridge.sync(mount(pill(0)),[])
 expect(card.p.actions).toBeUndefined()
 expect(bridge.event(card.id,'action','orch.image.preview',null,false)).toBeUndefined()
 bridge.previewEnabled=true
 expect(flat()).toContainEqual(['set',card.id,{actions:{click:'orch.image.preview'}}])
 bridge.layerAvailable=false
 expect(bridge.event(card.id,'action','orch.image.preview',null,false)).toBe(true)
 expect(bridge.previewOpen).toBe(false)
 bridge.layerAvailable=true
 expect(bridge.event(card.id,'action','orch.image.preview',null,false)).toBe(true)
 expect(bridge.previewOpen).toBe(true)
 bridge.close()
 const video=structuredClone(pill(1,'video/mp4'))
 video.p.kind='video'
 const other=new ComposerImageBridge(()=>{},()=>{})
 other.previewEnabled=true
 other.layerAvailable=true
 other.addedNode(video)
 other.sync(mount(video),[])
 expect(other.event(video.id,'action','orch.image.preview',null,false)).toBeUndefined()
 expect(other.previewOpen).toBe(false)
 other.close()
})

test('display-only screenshots cannot be edited or replayed into model payloads while following small images still can',()=>{
 const {input,add}=setup(['annotate'])
 const wide=png(4097,100),tall=png(1440,8000),edited=png(5,6)
 input(transfer(tall)+transfer(png(3,4)))
 const first=add(0),second=add(1)
 expect(first.c[0].p.actions).toBeUndefined()
 expect(second.c[0].p.actions.click).toBe('annotate')
 expect(input(change(first.c[0].id,edited))).toBe('')
 const wire=input(change(second.c[0].id,edited))
 expect(wire).toContain(edited.toString('base64'))
 expect(wire).not.toContain(tall.toString('base64'))
 const suffix=setup(['annotate'])
 suffix.input(transfer(png(3,4))+transfer(wide))
 const nodes=[pill(0),pill(1)]
 const mounted=ops(suffix.frame(['set',chips,{hidden:false}],...nodes.map(node=>['add',node.id,chips,null,node])))
 const head=mounted.find(op=>op[0]==='add'&&op[1]===nodes[0].id)![4],tail=mounted.find(op=>op[0]==='add'&&op[1]===nodes[1].id)![4]
 expect(head.c[0].p.actions).toBeUndefined()
 expect(tail.c[0].p.actions).toBeUndefined()
 expect(suffix.input(change(head.c[0].id,edited))).toBe('')
 expect(suffix.injected.join('')).not.toContain('type=read:status=OK:pw=')
 const only=setup(['annotate'])
 only.input(transfer(wide))
 const card=only.add(0)
 expect(only.input(change(card.c[0].id,edited))).toBe('')
 expect(only.injected.join('')).not.toContain('type=read:status=OK:pw=')
})

test('linked display-only transports keep earlier annotations strict while replaying the fitted transport',()=>{
 const relay=relayStub()
 const bridge=new ComposerImageBridge(()=>{},()=>{})
 bridge.relay=relay
 bridge.annotate=true
 const display=displayImageBlob(png(1440,8000),'image/png')!
 const transport=imageBlob(png(6,7),'image/png')!
 linkDisplayTransport(display,transport)
 const small=imageBlob(png(3,4),'image/png')!
 bridge.expect(small,{kind:'image',name:'small.png',meta:'3×4'},'image/png')
 bridge.expect(display,{kind:'image',name:'tall.png',meta:'1440×8000'},'image/png')
 const raw=[pill(0),pill(1)],added=raw.map(n=>structuredClone(n))
 for(const node of added)bridge.addedNode(node)
 bridge.sync(mount(...raw),[])
 const [head,tail]=added
 expect(head.c[0].p.actions.click).toBe('annotate')
 expect(tail.c[0].p.actions).toBeUndefined()
 const edited=png(9,10),editedBlob=imageBlob(edited,'image/png')!
 expect(bridge.event(tail.c[0].id,'change','',{mime:'image/png',data:edited.toString('base64'),w:9,h:10},false)).toBe(true)
 const wire=bridge.event(head.c[0].id,'change','',{mime:'image/png',data:edited.toString('base64'),w:9,h:10},false)
 expect(typeof wire).toBe('string')
 expect(relay.packed.map(image=>image.id)).toEqual([editedBlob.id,transport.id])
 expect(relay.packed.some(image=>image.id===display.id)).toBe(false)
 expect(wire).not.toContain(Buffer.from(display.bytes).toString('base64'))
 bridge.reset()
 expect(relay.released).toContain(transport.id)
 bridge.close()
})

test('repeated sync keeps a linked display-only legacy chip stable',()=>{
 const bridge=new ComposerImageBridge(()=>{},()=>{})
 bridge.annotate=true
 const display=displayImageBlob(png(1440,8000),'image/png')!
 const transport=imageBlob(png(6,7),'image/png')!
 linkDisplayTransport(display,transport)
 bridge.expect(display,{kind:'image',name:'tall.png',meta:'1440×8000'},'image/png')
 const raw=[pill(0)],added=raw.map(n=>structuredClone(n))
 bridge.addedNode(added[0])
 const first:any[]=[]
 bridge.sync(mount(...raw),first)
 expect(added[0].c[0].p.actions).toBeUndefined()
 expect(first.some(op=>op[0]==='del'||op[0]==='add')).toBe(false)
 const second:any[]=[]
 bridge.sync(mount(...raw),second)
 expect(second).toEqual([])
 bridge.close()
})

test('shared fitted transport stays live until the last linked display image is removed',()=>{
 const relay=relayStub()
 const bridge=new ComposerImageBridge(()=>{},()=>{})
 bridge.relay=relay
 const displayA=displayImageBlob(png(1440,8000),'image/png')!
 const displayB=displayImageBlob(png(4097,100),'image/png')!
 const transport=imageBlob(png(6,7),'image/png')!
 linkDisplayTransport(displayA,transport)
 linkDisplayTransport(displayB,transport)
 bridge.expect(displayA,{kind:'image',name:'tall.png',meta:'1440×8000'},'image/png')
 bridge.expect(displayB,{kind:'image',name:'wide.png',meta:'4097×100'},'image/png')
 const raw=[pill(0),pill(1)],added=raw.map(n=>structuredClone(n))
 for(const node of added)bridge.addedNode(node)
 bridge.sync(mount(...raw),[])
 const afterFirst:any[]=[]
 bridge.sync(mount(raw[1]),afterFirst)
 expect(relay.released).toContain(displayA.id)
 expect(relay.released).not.toContain(transport.id)
 const afterSecond:any[]=[]
 bridge.sync(mount(),afterSecond)
 expect(relay.released).toContain(transport.id)
 bridge.close()
})

test('native display-only screenshots show the original blob and preview without annotation while relay originals stay intact',async()=>{
 const relay=relayStub(),published:ImageBlob[]=[]
 const bridge=new ComposerImageBridge(blob=>published.push(blob),()=>{})
 bridge.relay=relay
 bridge.annotate=true
 bridge.previewEnabled=true
 bridge.layerAvailable=true
 process.env.TERN_BLOB_DIR=dir=mkdtempSync(join(tmpdir(),'tern-display-'))
 const bytes=png(1440,8000,70000),image=displayImageBlob(bytes,'image/png')!
 expect(image).toBeDefined()
 const card=nativeChip(0)
 card.c[0].p.blob=sha(png(1,1))
 bridge.expect(image,{kind:'image',name:'tall.png',meta:'1440×8000'},'image/png')
 bridge.addedNode(card)
 bridge.sync(mount(card),[])
 expect(card.c[0].p).toMatchObject({blob:image.id,w:1440,h:8000})
 expect(card.c[0].p.actions).toBeUndefined()
 expect(card.c[1].p.text).toBe('1440×8000')
 expect(relay.packed).toEqual([])
 await until(()=>published.length)
 expect(published[0]).toBe(image)
 expect(bridge.blob(image.id)).toBe(image)
 expect(bridge.event(card.id,'action','orch.image.preview',null,false)).toBe(true)
 const overlay:any[]=[]
 bridge.sync(mount(card),overlay)
 expect(bridge.previewOpen).toBe(true)
 expect(bridge.event('orch.composer.chipPreview.image','change','',{mime:'image/png',data:png(3,4).toString('base64'),w:3,h:4},false)).toBe(true)
 expect(relay.packed).toEqual([])
 bridge.reset()
 expect(relay.released).toContain(image.id)
 bridge.close()
})

test('tall and wide display-only previews open in the layer without annotation actions',()=>{
 const {bridge,flat}=previewBridge()
 const tall=png(1440,8000),wide=png(4097,100)
 const tallImage=displayImageBlob(tall,'image/png')!,wideImage=displayImageBlob(wide,'image/png')!
 bridge.expect(tallImage,{kind:'image',name:'tall.png',meta:'1440×8000'},'image/png')
 bridge.expect(wideImage,{kind:'image',name:'wide.png',meta:'4097×100'},'image/png')
 const raw=[pill(0),pill(1)],added=raw.map(n=>structuredClone(n))
 for(const node of added)bridge.addedNode(node)
 bridge.sync(mount(...raw),[])
 const [first,second]=added
 expect(first.c[0].p.actions).toBeUndefined()
 expect(second.c[0].p.actions).toBeUndefined()
 expect(first.p.actions).toEqual({click:'orch.image.preview'})
 expect(second.p.actions).toEqual({click:'orch.image.preview'})
 expect(bridge.event(first.id,'action','orch.image.preview',null,false)).toBe(true)
 const node=flat().find(op=>op[0]==='add'&&op[1]==='orch.composer.chipPreview')![4]
 expect(node.p).toMatchObject({head:'\uf03e #1',meta:'1440×8000'})
 expect(node.c[0].p).toEqual({blob:tallImage.id,w:1440,h:8000,alt:'tall.png',max:{w:'80ch',h:'24lines'}})
 expect(node.c[0].p.actions).toBeUndefined()
 bridge.close()
})

test('annotating from the preview updates the card and popover while edited images never link the original file',async()=>{
 process.env.TERN_BLOB_DIR=dir=mkdtempSync(join(tmpdir(),'tern-annotate-links-'))
 const file=join(dir,'scan.png'),original=png(3,4),edited=png(9,10)
 writeFileSync(file,original)
 const {bridge,injected,flat}=previewBridge()
 const img=imageBlob(original,'image/png')!
 bridge.expect(img,{kind:'image',name:'scan.png',meta:'3×4',path:file},'image/png')
 const node=structuredClone(pill(0))
 bridge.addedNode(node)
 bridge.sync(mount(pill(0)),[])
 const fileHref=pathToFileURL(file).href
 await until(()=>flat().some(op=>op[0]==='set'&&op[1]===node.id&&op[2]?.head?.[0]?.href===fileHref))
 expect(bridge.event(node.id,'action','orch.image.preview',null,false)).toBe(true)
 const before=injected.length
 const wire=bridge.event('orch.composer.chipPreview.image','change','',{mime:'image/png',data:edited.toString('base64'),w:9,h:10},false)
 expect(wire).toContain(edited.toString('base64'))
 expect(wire).toContain('"act":"remove"')
 const ops=injected.slice(before).flat()
 expect(ops).toContainEqual(['set',node.id,{head:[{s:'strong',t:'#1'}],title:'scan.png'}])
 expect(ops).toContainEqual(['set','orch.composer.chipPreview.image',{blob:sha(edited),w:9,h:10,title:'Annotate',actions:{click:'annotate'}}])
 expect(ops).toContainEqual(['set','orch.composer.chipPreview',{meta:'9×10'}])
 expect(bridge.previewOpen).toBe(true)
 let editedHref:string|undefined
 await until(()=>{
  editedHref=flat().find(op=>op[0]==='set'&&op[1]===node.id&&op[2]?.head?.[0]?.href&&op[2].head[0].href!==fileHref)?.[2]?.head?.[0]?.href
  return editedHref
 })
 expect(editedHref).toBeDefined()
 expect(readFileSync(fileURLToPath(editedHref!)).equals(edited)).toBe(true)
 expect(readFileSync(file).equals(original)).toBe(true)
 expect(flat()).toContainEqual(['set',node.id,{head:[{s:'strong',t:'\uf03e #1',href:editedHref}],title:'scan.png'}])
 const replacement=structuredClone(pill(1))
 bridge.addedNode(replacement)
 const syncOps:any[]=[]
 bridge.sync(mount(pill(1)),syncOps)
 expect(syncOps).toContainEqual(['del','orch.composer.chipPreview'])
 expect(bridge.previewOpen).toBe(false)
 expect(replacement.p).toMatchObject({head:[{s:'strong',t:'\uf03e #1',href:editedHref}],title:'scan.png',kind:'image'})
 expect(replacement.c[0].p.blob).toBe(sha(edited))
 expect(replacement.c[1].c[1].p.title).toBe('Remove scan.png')
 bridge.close()
 await until(()=>!existsSync(fileURLToPath(editedHref!)))
})

test('reset discards stale link resolutions and close removes staged link files',async()=>{
 process.env.TERN_BLOB_DIR=dir=mkdtempSync(join(tmpdir(),'tern-link-reset-'))
 const file=join(dir,'one.png')
 writeFileSync(file,png(3,4))
 const {bridge,injected,flat}=previewBridge()
 bridge.expect(imageBlob(png(3,4),'image/png')!,{kind:'image',name:'one.png',meta:'3×4',path:file},'image/png')
 const node=structuredClone(pill(0))
 bridge.addedNode(node)
 bridge.sync(mount(pill(0)),[])
 bridge.reset()
 await Promise.resolve()
 await Promise.resolve()
 expect(flat().some(op=>op[2]?.head?.[0]?.href)).toBe(false)
 expect(bridge.previewOpen).toBe(false)
 const clip=imageBlob(png(6,7),'image/png')!
 bridge.expect(clip,{kind:'image',name:'clip.png',meta:'6×7'},'image/png')
 const next=structuredClone(pill(1))
 bridge.addedNode(next)
 bridge.sync(mount(pill(1)),[])
 let href:string|undefined
 await until(()=>{
  href=flat().find(op=>op[0]==='set'&&op[1]===next.id&&op[2]?.head?.[0]?.href)?.[2]?.head?.[0]?.href
  return href
 })
 expect(existsSync(fileURLToPath(href!))).toBe(true)
 bridge.close()
 expect(bridge.previewOpen).toBe(false)
 await until(()=>!existsSync(fileURLToPath(href!)))
 expect(injected.length).toBeGreaterThan(0)
})
