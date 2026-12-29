import {afterEach,expect,test} from 'bun:test'
import {createHash} from 'node:crypto'
import {mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,sep} from 'node:path'
import {MAX_CHUNK,RemoteFiles} from '../src/remote-files'
import type {Peer} from '../src/remote-policy'

const roots:string[]=[]
const open:RemoteFiles[]=[]
afterEach(()=>{
 for(const files of open.splice(0))files.close()
 for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true})
})
function setup(options?:{ttlMs?:number;maxTransfers?:number;now?:()=>number}){
 const root=mkdtempSync(join(tmpdir(),'tern-files-'))
 roots.push(root)
 const shared=join(root,'shared')
 mkdirSync(shared)
 const files=new RemoteFiles(join(root,'scratch'),options)
 open.push(files)
 const peer:Peer={name:'remote',roots:[shared]}
 return {root,shared,files,peer}
}
const id='a'.repeat(32)
const sha=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex')
const b64=(value:Buffer|string)=>Buffer.from(value).toString('base64')

test('enforces direction and supported operations',async()=>{
 const {shared,files,peer}=setup()
 const source=join(shared,'source.txt')
 writeFileSync(source,'hello')
 const target=join(shared,'target.txt')
 const digest=sha('hello')
 await expect(files.handle(peer,'owner','file.upload.begin',{direction:'download',transfer_id:id,path:target,total:5,sha256:digest})).rejects.toThrow('direction mismatch')
 await expect(files.handle(peer,'owner','file.download.begin',{direction:'upload',transfer_id:id,path:source})).rejects.toThrow('direction mismatch')
 await expect(files.handle(peer,'owner','file.verify',{direction:'sideways',path:shared,revision:'HEAD'})).rejects.toThrow('direction required')
 await expect(files.handle(peer,'owner','file.read.begin',{direction:'upload',transfer_id:id,path:source})).rejects.toThrow('unsupported file operation')
 await expect(files.handle(peer,'owner','file.write.begin',{direction:'download',transfer_id:id,path:target,total:5,sha256:digest})).rejects.toThrow('unsupported file operation')
 await expect(files.handle(peer,'owner','file.delete',{direction:'upload',transfer_id:id})).rejects.toThrow('unsupported file operation')
 await expect(files.handle(peer,'owner','file.upload.begin',{direction:'upload',transfer_id:'../escape',path:target,total:5,sha256:digest})).rejects.toThrow('invalid transfer id')
 await expect(files.handle(peer,'','file.upload.abort',{direction:'upload',transfer_id:id})).rejects.toThrow('invalid owner')
 const opened=await files.handle(peer,'owner','file.download.begin',{direction:'download',transfer_id:id,path:source})
 expect(opened).toEqual({transfer_id:id,total:5,sha256:sha('hello')})
 expect(await files.handle(peer,'owner','file.download.abort',{direction:'download',transfer_id:id})).toEqual({ok:true})
})

test('rejects paths outside roots and symlink escapes',async()=>{
 const {root,shared,files,peer}=setup()
 const outside=join(root,'outside')
 mkdirSync(outside)
 writeFileSync(join(outside,'secret.txt'),'secret')
 const digest=sha('new')
 await expect(files.handle(peer,'owner','file.upload.begin',{direction:'upload',transfer_id:id,path:join(outside,'new.txt'),total:3,sha256:digest})).rejects.toThrow('path not allowed')
 await expect(files.handle(peer,'owner','file.download.begin',{direction:'download',transfer_id:id,path:join(outside,'secret.txt')})).rejects.toThrow('path not allowed')
 await expect(files.handle(peer,'owner','file.verify',{direction:'upload',path:outside,revision:'HEAD'})).rejects.toThrow('path not allowed')
 await expect(files.handle(peer,'owner','file.verify',{direction:'upload',path:join(shared,'missing'),revision:'HEAD'})).rejects.toThrow('path not allowed')
 await expect(files.handle(peer,'owner','file.upload.begin',{direction:'upload',transfer_id:id,path:'relative.txt',total:3,sha256:digest})).rejects.toThrow()
 const link=join(shared,'link')
 let linked=true
 try{symlinkSync(outside,link,process.platform==='win32'?'junction':'dir')}catch{linked=false}
 if(linked){
  await expect(files.handle(peer,'owner','file.upload.begin',{direction:'upload',transfer_id:id,path:join(link,'new.txt'),total:3,sha256:digest})).rejects.toThrow('path not allowed')
  await expect(files.handle(peer,'owner','file.download.begin',{direction:'download',transfer_id:id,path:join(link,'secret.txt')})).rejects.toThrow('path not allowed')
  expect(readdirSync(outside)).toEqual(['secret.txt'])
 }
})

test('delivery is bound to one absolute upload and never expands the workspace',async()=>{
 const {root,files,peer}=setup()
 const path=join(realpathSync.native(root),'delivered.txt')
 const transfer={direction:'upload',transfer_id:id}
 const begin={...transfer,path,kind:'file',delivery:true,total:3,sha256:sha('new')}
 await files.handle(peer,'owner','file.upload.begin',begin)
 await files.handle(peer,'owner','file.upload.chunk',{...transfer,offset:0,data:b64('new')})
 const result=await files.handle(peer,'owner','file.upload.finish',{...transfer,path:join(root,'other.txt')})
 expect(result).toEqual({path,bytes:3,sha256:sha('new')})
 expect(readFileSync(path,'utf8')).toBe('new')
 await expect(files.handle(peer,'owner','file.download.begin',{...transfer,path,direction:'download'})).rejects.toThrow('path not allowed')
 await expect(files.handle(peer,'owner','file.download.begin',{...begin,direction:'download'})).rejects.toThrow('invalid delivery')
 await expect(files.handle(peer,'owner','file.verify',{...begin,revision:'HEAD'})).rejects.toThrow('invalid delivery')
 for(const kind of [undefined,'archive']){
  await expect(files.handle(peer,'owner','file.upload.begin',{...begin,kind})).rejects.toThrow('invalid delivery')
 }
 for(const delivery of [undefined,false,'true']){
  await expect(files.handle(peer,'owner','file.upload.begin',{...begin,delivery,overwrite:true})).rejects.toThrow('path not allowed')
 }
})

test('delivery enforces overwrite, digest and concurrent creation checks',async()=>{
 const {root,files,peer}=setup()
 const dir=join(realpathSync.native(root),'outside')
 mkdirSync(dir)
 const path=join(dir,'target.txt')
 const transfer={direction:'upload',transfer_id:id}
 const begin={...transfer,path,kind:'file',delivery:true,total:3,sha256:sha('new')}
 const write=(value:string)=>files.handle(peer,'owner','file.upload.chunk',{...transfer,offset:0,data:b64(value)})
 const finish=()=>files.handle(peer,'owner','file.upload.finish',transfer)
 await files.handle(peer,'owner','file.upload.begin',begin)
 writeFileSync(path,'old')
 await write('new')
 await expect(finish()).rejects.toThrow('destination exists')
 await expect(files.handle(peer,'owner','file.upload.begin',begin)).rejects.toThrow('destination exists')
 await files.handle(peer,'owner','file.upload.begin',{...begin,overwrite:true})
 await write('bad')
 await expect(finish()).rejects.toThrow('digest mismatch')
 expect(readFileSync(path,'utf8')).toBe('old')
 await files.handle(peer,'owner','file.upload.begin',{...begin,overwrite:true})
 await write('new')
 await finish()
 expect(readFileSync(path,'utf8')).toBe('new')
 expect(readdirSync(dir)).toEqual(['target.txt'])
})

test('delivery rejects traversal, missing parents, links and redirected staging paths',async()=>{
 const {root,files,peer}=setup()
 const base=realpathSync.native(root)
 const dir=join(base,'outside'),other=join(base,'other'),link=join(base,'link')
 mkdirSync(dir)
 mkdirSync(other)
 symlinkSync(other,link,process.platform==='win32'?'junction':'dir')
 const transfer={direction:'upload',transfer_id:id}
 const begin=(path:string)=>files.handle(peer,'owner','file.upload.begin',{...transfer,path,kind:'file',delivery:true,overwrite:true,total:0,sha256:sha('')})
 const invalid=['relative.txt',dir,join(base,'missing','file'),dir+sep+'..'+sep+'file',join(link,'file')]
 if(process.platform==='win32'){
  invalid.push(join(dir,'NUL.txt'),join(dir,'COM¹'),join(dir,'file:stream'),'\\\\?\\'+dir+'\\file','\\\\server\\share\\file')
 }
 for(const path of invalid)await expect(begin(path)).rejects.toThrow()
 const target=join(dir,'target')
 await begin(target)
 symlinkSync(other,target,process.platform==='win32'?'junction':'dir')
 await expect(files.handle(peer,'owner','file.upload.finish',transfer)).rejects.toThrow()
 await expect(begin(target)).rejects.toThrow()
 if(process.platform==='win32')return
 writeFileSync(join(dir,'keep'),'keep')
 const fileLink=join(dir,'file-link')
 symlinkSync(join(dir,'keep'),fileLink)
 await expect(begin(fileLink)).rejects.toThrow()
 expect(readFileSync(join(dir,'keep'),'utf8')).toBe('keep')
 await begin(join(dir,'new'))
 renameSync(dir,join(base,'moved'))
 symlinkSync(other,dir,'dir')
 const unrelated=join(other,'.tern-transfer-'+id+'.part')
 writeFileSync(unrelated,'keep')
 await expect(files.handle(peer,'owner','file.upload.finish',transfer)).rejects.toThrow()
 expect(readFileSync(unrelated,'utf8')).toBe('keep')
 expect(readdirSync(other)).toEqual(['.tern-transfer-'+id+'.part'])
})

test('never overwrites directories and preserves files without overwrite',async()=>{
 const {shared,files,peer}=setup()
 const target=join(shared,'keep.txt')
 writeFileSync(target,'keep')
 const dir=join(shared,'dir')
 mkdirSync(dir)
 const digest=sha('new')
 await expect(files.handle(peer,'owner','file.upload.begin',{direction:'upload',transfer_id:id,path:target,total:3,sha256:digest})).rejects.toThrow('destination exists')
 expect(readFileSync(target,'utf8')).toBe('keep')
 await expect(files.handle(peer,'owner','file.upload.begin',{direction:'upload',transfer_id:id,path:dir,total:3,sha256:digest,overwrite:true})).rejects.toThrow('destination is a directory')
 await expect(files.handle(peer,'owner','file.upload.begin',{direction:'upload',transfer_id:id,path:dir,total:3,sha256:digest,kind:'archive',overwrite:true})).rejects.toThrow()
 await expect(files.handle(peer,'owner','file.upload.begin',{direction:'upload',transfer_id:id,path:target,total:3,sha256:digest,kind:'archive',overwrite:true})).rejects.toThrow('destination exists')
 await expect(files.handle(peer,'owner','file.upload.begin',{direction:'upload',transfer_id:id,path:join(shared,'missing','a.txt'),total:3,sha256:digest})).rejects.toThrow()
 expect(readdirSync(shared).sort()).toEqual(['dir','keep.txt'])
})

test('digest failure and raced destinations leave existing files untouched',async()=>{
 const {shared,files,peer}=setup()
 const target=join(shared,'keep.txt')
 writeFileSync(target,'keep')
 await files.handle(peer,'owner','file.upload.begin',{direction:'upload',transfer_id:id,path:target,total:3,sha256:sha('new'),overwrite:true})
 await files.handle(peer,'owner','file.upload.chunk',{direction:'upload',transfer_id:id,offset:0,data:b64('bad')})
 await expect(files.handle(peer,'owner','file.upload.finish',{direction:'upload',transfer_id:id})).rejects.toThrow('digest mismatch')
 expect(readFileSync(target,'utf8')).toBe('keep')
 expect(readdirSync(shared)).toEqual(['keep.txt'])
 const raced=join(shared,'raced.txt')
 await files.handle(peer,'owner','file.upload.begin',{direction:'upload',transfer_id:'b'.repeat(32),path:raced,total:3,sha256:sha('new')})
 writeFileSync(raced,'other')
 await files.handle(peer,'owner','file.upload.chunk',{direction:'upload',transfer_id:'b'.repeat(32),offset:0,data:b64('new')})
 await expect(files.handle(peer,'owner','file.upload.finish',{direction:'upload',transfer_id:'b'.repeat(32)})).rejects.toThrow('destination exists')
 expect(readFileSync(raced,'utf8')).toBe('other')
 const dirRace=join(shared,'becomes-dir')
 await files.handle(peer,'owner','file.upload.begin',{direction:'upload',transfer_id:'c'.repeat(32),path:dirRace,total:3,sha256:sha('new')})
 mkdirSync(dirRace)
 await files.handle(peer,'owner','file.upload.chunk',{direction:'upload',transfer_id:'c'.repeat(32),offset:0,data:b64('new')})
 await expect(files.handle(peer,'owner','file.upload.finish',{direction:'upload',transfer_id:'c'.repeat(32)})).rejects.toThrow('destination is a directory')
 expect(readdirSync(shared).sort()).toEqual(['becomes-dir','keep.txt','raced.txt'])
})

test('replaces an existing regular file only when overwrite is true',async()=>{
 const {shared,files,peer}=setup()
 const target=join(shared,'file.txt')
 writeFileSync(target,'old')
 await files.handle(peer,'owner','file.upload.begin',{direction:'upload',transfer_id:id,path:target,total:3,sha256:sha('new'),overwrite:true})
 await files.handle(peer,'owner','file.upload.chunk',{direction:'upload',transfer_id:id,offset:0,data:b64('new')})
 const result=await files.handle(peer,'owner','file.upload.finish',{direction:'upload',transfer_id:id})
 expect(result.bytes).toBe(3)
 expect(result.sha256).toBe(sha('new'))
 expect(readFileSync(result.path,'utf8')).toBe('new')
 expect(readdirSync(shared)).toEqual(['file.txt'])
})

test('rejects cross-owner access to active transfers',async()=>{
 const {shared,files,peer}=setup()
 const target=join(shared,'out.txt')
 await files.handle(peer,'owner-a','file.upload.begin',{direction:'upload',transfer_id:id,path:target,total:3,sha256:sha('new')})
 await expect(files.handle(peer,'owner-b','file.upload.chunk',{direction:'upload',transfer_id:id,offset:0,data:b64('new')})).rejects.toThrow('transfer belongs to another owner')
 await expect(files.handle(peer,'owner-b','file.upload.finish',{direction:'upload',transfer_id:id})).rejects.toThrow('transfer belongs to another owner')
 await expect(files.handle(peer,'owner-b','file.upload.abort',{direction:'upload',transfer_id:id})).rejects.toThrow('transfer belongs to another owner')
 await expect(files.handle(peer,'owner-b','file.upload.begin',{direction:'upload',transfer_id:id,path:target,total:3,sha256:sha('new')})).rejects.toThrow('transfer belongs to another owner')
 expect(readdirSync(shared)).toEqual(['.tern-transfer-'+id+'.part'])
 expect(await files.handle(peer,'owner-a','file.upload.abort',{direction:'upload',transfer_id:id})).toEqual({ok:true})
 expect(readdirSync(shared)).toEqual([])
 expect(await files.handle(peer,'owner-a','file.upload.abort',{direction:'upload',transfer_id:id})).toEqual({ok:true})
 writeFileSync(join(shared,'src.txt'),'hello')
 const download='d'.repeat(32)
 await files.handle(peer,'owner-a','file.download.begin',{direction:'download',transfer_id:download,path:join(shared,'src.txt')})
 await expect(files.handle(peer,'owner-b','file.download.chunk',{direction:'download',transfer_id:download,offset:0,length:2})).rejects.toThrow('transfer belongs to another owner')
 await expect(files.handle(peer,'owner-b','file.download.finish',{direction:'download',transfer_id:download})).rejects.toThrow('transfer belongs to another owner')
 expect(await files.handle(peer,'owner-a','file.download.abort',{direction:'download',transfer_id:download})).toEqual({ok:true})
})

test('bounds chunk sizes, offsets and base64',async()=>{
 const {shared,files,peer}=setup()
 const target=join(shared,'out.txt')
 await files.handle(peer,'owner','file.upload.begin',{direction:'upload',transfer_id:id,path:target,total:5,sha256:sha('hello')})
 await expect(files.handle(peer,'owner','file.upload.chunk',{direction:'upload',transfer_id:id,offset:0,data:''})).rejects.toThrow('invalid chunk')
 await expect(files.handle(peer,'owner','file.upload.chunk',{direction:'upload',transfer_id:id,offset:0,data:'!!!!'})).rejects.toThrow('invalid chunk')
 expect(MAX_CHUNK).toBe(65536)
 await expect(files.handle(peer,'owner','file.upload.chunk',{direction:'upload',transfer_id:id,offset:0,data:Buffer.alloc(MAX_CHUNK+1).toString('base64')})).rejects.toThrow('invalid chunk')
 await expect(files.handle(peer,'owner','file.upload.chunk',{direction:'upload',transfer_id:id,offset:1,data:b64('hello')})).rejects.toThrow('chunk offset mismatch')
 await expect(files.handle(peer,'owner','file.upload.chunk',{direction:'upload',transfer_id:id,offset:0,data:b64('hello!')})).rejects.toThrow('chunk exceeds total')
 expect(await files.handle(peer,'owner','file.upload.chunk',{direction:'upload',transfer_id:id,offset:0,data:b64('he')})).toEqual({offset:2})
 expect(await files.handle(peer,'owner','file.upload.chunk',{direction:'upload',transfer_id:id,offset:2,data:b64('llo')})).toEqual({offset:5})
 await files.handle(peer,'owner','file.upload.abort',{direction:'upload',transfer_id:id})
 writeFileSync(join(shared,'src.txt'),'hello')
 const download='e'.repeat(32)
 await files.handle(peer,'owner','file.download.begin',{direction:'download',transfer_id:download,path:join(shared,'src.txt')})
 await expect(files.handle(peer,'owner','file.download.chunk',{direction:'download',transfer_id:download,offset:0,length:0})).rejects.toThrow('invalid length')
 await expect(files.handle(peer,'owner','file.download.chunk',{direction:'download',transfer_id:download,offset:0,length:MAX_CHUNK+1})).rejects.toThrow('invalid length')
 await expect(files.handle(peer,'owner','file.download.chunk',{direction:'download',transfer_id:download,offset:1,length:2})).rejects.toThrow('chunk offset mismatch')
 expect(await files.handle(peer,'owner','file.download.chunk',{direction:'download',transfer_id:download,offset:0,length:2})).toEqual({offset:2,data:b64('he'),eof:false})
 await expect(files.handle(peer,'owner','file.download.finish',{direction:'download',transfer_id:download})).rejects.toThrow('digest mismatch')
 await expect(files.handle(peer,'owner','file.download.chunk',{direction:'download',transfer_id:download,offset:2,length:2})).rejects.toThrow('unknown transfer')
 await expect(files.handle(peer,'owner','file.download.begin',{direction:'download',transfer_id:'f'.repeat(32),path:shared})).rejects.toThrow('not a regular file')
})

test('refuses existing staging files',async()=>{
 const {shared,files,peer}=setup()
 const target=join(shared,'dst.txt')
 const temp=join(shared,'.tern-transfer-'+id+'.part')
 writeFileSync(temp,'existing')
 await expect(files.handle(peer,'owner','file.upload.begin',{direction:'upload',transfer_id:id,path:target,total:5,sha256:sha('hello')})).rejects.toThrow('staging exists')
 expect(readFileSync(temp,'utf8')).toBe('existing')
 expect(readdirSync(shared)).toEqual(['.tern-transfer-'+id+'.part'])
})

test('archive transfers stage beside destination and require a fresh target',async()=>{
 const {shared,files,peer}=setup()
 const target=join(shared,'snapshot')
 const opened=await files.handle(peer,'owner','file.upload.begin',{direction:'upload',transfer_id:id,path:target,total:3,sha256:sha('tar'),kind:'archive',revision:'abc',files:2})
 expect(opened).toEqual({transfer_id:id,offset:0})
 expect(readdirSync(shared)).toEqual(['.tern-transfer-'+id+'.part'])
 await expect(files.handle(peer,'owner','file.upload.finish',{direction:'upload',transfer_id:id})).rejects.toThrow('digest mismatch')
 expect(readdirSync(shared)).toEqual([])
})

test('cleans abandoned sessions and enforces bounded active transfers',async()=>{
 let clock=1000
 const {shared,files,peer}=setup({ttlMs:100,maxTransfers:1,now:()=>clock})
 const first=join(shared,'first.txt')
 await files.handle(peer,'owner','file.upload.begin',{direction:'upload',transfer_id:'a'.repeat(32),path:first,total:3,sha256:sha('new')})
 await expect(files.handle(peer,'owner','file.upload.begin',{direction:'upload',transfer_id:'b'.repeat(32),path:join(shared,'second.txt'),total:3,sha256:sha('new')})).rejects.toThrow('too many active transfers')
 expect(readdirSync(shared)).toEqual(['.tern-transfer-'+'a'.repeat(32)+'.part'])
 clock+=101
 await files.handle(peer,'owner','file.upload.abort',{direction:'upload',transfer_id:'b'.repeat(32)})
 expect(readdirSync(shared)).toEqual([])
 await expect(files.handle(peer,'owner','file.upload.finish',{direction:'upload',transfer_id:'a'.repeat(32)})).rejects.toThrow('unknown transfer')
 await files.handle(peer,'owner','file.upload.begin',{direction:'upload',transfer_id:'b'.repeat(32),path:join(shared,'second.txt'),total:3,sha256:sha('new')})
 expect(readdirSync(shared)).toEqual(['.tern-transfer-'+'b'.repeat(32)+'.part'])
 files.close()
 expect(readdirSync(shared)).toEqual([])
})
