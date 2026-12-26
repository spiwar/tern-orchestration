import {afterEach,expect,test} from 'bun:test'
import {existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,statSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,dirname,join} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {ComposerImageLinks} from '../src/composer-image-links'
import {encodePng} from '../src/composer-media-drop'
import {pngChunk} from '../src/png'
import {imageBlob} from '../src/read-image-preview'

const moduleUrl=pathToFileURL(join(import.meta.dir,'..','src','composer-image-links.ts')).href
const dirs:string[]=[]
const instances:ComposerImageLinks[]=[]

afterEach(()=>{
 for(const links of instances.splice(0))links.close()
 for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true,maxRetries:5})
})

function fixtureDir(){
 const dir=mkdtempSync(join(tmpdir(),'tern-image-links-test-'))
 dirs.push(dir)
 return dir
}

function links(){
 const instance=new ComposerImageLinks()
 instances.push(instance)
 return instance
}

function pngBytes(width=2,height=2){
 const buf=Buffer.alloc(33)
 Buffer.from('89504e470d0a1a0a0000000d49484452','hex').copy(buf)
 buf.writeUInt32BE(width,16)
 buf.writeUInt32BE(height,20)
 return new Uint8Array(buf)
}

function gifBytes(width=2,height=2){
 const buf=Buffer.alloc(14)
 buf.write('GIF89a',0,'ascii')
 buf.writeUInt16LE(width,6)
 buf.writeUInt16LE(height,8)
 return new Uint8Array(buf)
}

function jpegBytes(width=2,height=2){
 const buf=Buffer.alloc(13)
 buf[0]=0xff;buf[1]=0xd8
 buf[2]=0xff;buf[3]=0xc0
 buf.writeUInt16BE(9,4)
 buf[6]=8
 buf.writeUInt16BE(height,7)
 buf.writeUInt16BE(width,9)
 buf[11]=0xff;buf[12]=0xd9
 return new Uint8Array(buf)
}

function webpBytes(width=2,height=2){
 const buf=Buffer.alloc(30)
 buf.write('RIFF',0,'ascii')
 buf.writeUInt32LE(22,4)
 buf.write('WEBP',8,'ascii')
 buf.write('VP8X',12,'ascii')
 const w=width-1,h=height-1
 buf[24]=w&0xff;buf[25]=(w>>8)&0xff;buf[26]=(w>>16)&0xff
 buf[27]=h&0xff;buf[28]=(h>>8)&0xff;buf[29]=(h>>16)&0xff
 return new Uint8Array(buf)
}

function leaked(root:string){
 return readdirSync(root).filter(name=>name.startsWith('tern-orch-image-links-'))
}

function runChild(body:string,root:string){
 const source=`(async()=>{const mod=await import(${JSON.stringify(moduleUrl)});${body}})().catch(error=>{console.error(error);process.exit(1)})`
 const run=Bun.spawnSync([process.execPath,'-e',source],{env:{...process.env,TEMP:root,TMP:root,TMPDIR:root},stdout:'pipe',stderr:'pipe'})
 if(run.exitCode!==0)throw new Error(Buffer.from(run.stderr).toString()||'child failed')
 return Buffer.from(run.stdout).toString()
}

test('existing absolute drop paths return Tern file hrefs and are never deleted',async()=>{
 const dir=fixtureDir()
 const path=join(dir,'shot #1.png')
 writeFileSync(path,encodePng(new Uint8Array(4*2*2).fill(7),2,2))
 const image=imageBlob(new Uint8Array(readFileSync(path)),'image/png')!
 const instance=links()
 const href=await instance.prepare(image,path)
 expect(href).toBe(pathToFileURL(path).href)
 expect(href).toContain('%20')
 expect(existsSync(path)).toBe(true)
 instance.close()
 expect(existsSync(path)).toBe(true)
})

test('relative, missing, directory, URL and empty drop paths materialize instead',async()=>{
 const dir=fixtureDir()
 const existing=join(dir,'existing.png')
 writeFileSync(existing,encodePng(new Uint8Array(4*2*2).fill(3),2,2))
 const image=imageBlob(new Uint8Array(readFileSync(existing)),'image/png')!
 const instance=links()
 for(const path of [undefined,'','relative.png',join(dir,'missing.png'),dir,pathToFileURL(existing).href]){
  const href=await instance.prepare(image,path)
  expect(href).toBeDefined()
  expect(href).not.toBe(pathToFileURL(existing).href)
  const file=fileURLToPath(href!)
  expect(existsSync(file)).toBe(true)
  expect(readFileSync(file).equals(readFileSync(existing))).toBe(true)
  expect(dirname(file)).not.toBe(tmpdir())
  expect(basename(dirname(file)).startsWith('tern-orch-image-links-')).toBe(true)
 }
 expect(readFileSync(existing).length).toBeGreaterThan(0)
 instance.close()
 expect(existsSync(existing)).toBe(true)
})

test('materializes supported images in private correctly extended files',async()=>{
 const cases:[string,Uint8Array,string][]=[
  ['image/png',pngBytes(),'.png'],
  ['image/jpeg',jpegBytes(),'.jpg'],
  ['image/gif',gifBytes(),'.gif'],
  ['image/webp',webpBytes(),'.webp'],
 ]
 for(const [mime,bytes,ext] of cases){
  const image=imageBlob(bytes,mime)!
  const instance=links()
  const href=await instance.prepare(image)
  expect(href).toBeDefined()
  const file=fileURLToPath(href!)
  expect(basename(file)).toBe(image.id+ext)
  expect(readFileSync(file).equals(Buffer.from(bytes))).toBe(true)
  const parent=dirname(file)
  expect(basename(parent).startsWith('tern-orch-image-links-')).toBe(true)
  if(process.platform!=='win32'){
   expect(statSync(parent).mode&0o777).toBe(0o700)
   expect(statSync(file).mode&0o777).toBe(0o600)
  }
  expect(readdirSync(parent)).toEqual([image.id+ext])
  instance.close()
  expect(existsSync(file)).toBe(false)
  expect(existsSync(parent)).toBe(false)
 }
})


test('deduplicates concurrent and repeated materialization for the same image id',async()=>{
 const instance=links()
 const bytes=pngBytes(4,4)
 const image=imageBlob(bytes,'image/png')!
 const hrefs=await Promise.all(Array.from({length:12},()=>instance.prepare(image)))
 expect(new Set(hrefs).size).toBe(1)
 const href=hrefs[0]!
 const file=fileURLToPath(href)
 expect(readdirSync(dirname(file))).toEqual([image.id+'.png'])
 expect(await instance.prepare(image)).toBe(href)
 const otherHref=await instance.prepare(imageBlob(pngBytes(5,5),'image/png')!)
 expect(otherHref).not.toBe(href)
 expect(existsSync(fileURLToPath(otherHref!))).toBe(true)
 expect(readdirSync(dirname(file))).toHaveLength(2)
 instance.close()
})

test('re-materializes instead of reusing stale files',async()=>{
 const instance=links()
 const bytes=pngBytes(3,3)
 const image=imageBlob(bytes,'image/png')!
 const href=(await instance.prepare(image))!
 const file=fileURLToPath(href)
 writeFileSync(file,Buffer.alloc(bytes.length,0))
 expect(await instance.prepare(image)).toBe(href)
 expect(readFileSync(file).equals(Buffer.from(bytes))).toBe(true)
 rmSync(file)
 expect(await instance.prepare(image)).toBe(href)
 expect(readFileSync(file).equals(Buffer.from(bytes))).toBe(true)
 instance.close()
})

test('never derives links from paths inside image metadata',async()=>{
 const dir=fixtureDir()
 const original=join(dir,'original.png')
 const base=Buffer.from(encodePng(new Uint8Array(4*2*2).fill(9),2,2))
 writeFileSync(original,base)
 const chunk=pngChunk('tEXt',Buffer.from('path\0'+original))
 const tagged=Buffer.concat([base.subarray(0,33),chunk,base.subarray(33)])
 const image=imageBlob(new Uint8Array(tagged),'image/png')!
 const instance=links()
 const href=await instance.prepare(image)
 expect(href).not.toBe(pathToFileURL(original).href)
 const file=fileURLToPath(href!)
 expect(dirname(file)).not.toBe(dir)
 expect(basename(dirname(file)).startsWith('tern-orch-image-links-')).toBe(true)
 expect(readFileSync(file).equals(tagged)).toBe(true)
 instance.close()
 expect(existsSync(original)).toBe(true)
})

test('instances keep independent private directories',async()=>{
 const image=imageBlob(pngBytes(),'image/png')!
 const first=links(),second=links()
 const firstHref=(await first.prepare(image))!
 const secondHref=(await second.prepare(image))!
 expect(firstHref).not.toBe(secondHref)
 expect(dirname(fileURLToPath(firstHref))).not.toBe(dirname(fileURLToPath(secondHref)))
 first.close()
 expect(existsSync(fileURLToPath(firstHref))).toBe(false)
 expect(existsSync(fileURLToPath(secondHref))).toBe(true)
 second.close()
 expect(existsSync(fileURLToPath(secondHref))).toBe(false)
})

test('close is idempotent, removes only materialized files, and prepare after close does nothing',async()=>{
 const instance=links()
 const image=imageBlob(pngBytes(),'image/png')!
 const href=(await instance.prepare(image))!
 const file=fileURLToPath(href)
 const parent=dirname(file)
 expect(existsSync(file)).toBe(true)
 instance.close()
 instance.close()
 expect(existsSync(file)).toBe(false)
 expect(existsSync(parent)).toBe(false)
 expect(await instance.prepare(image)).toBeUndefined()
})

test('closing while a write is starting resolves undefined without exposing a link',async()=>{
 const instance=links()
 const image=imageBlob(pngBytes(),'image/png')!
 const pending=instance.prepare(image)
 instance.close()
 expect(await pending).toBeUndefined()
})

test('materialized files are removed when the process exits without close',()=>{
 const root=fixtureDir()
 const output=runChild(`
  const {existsSync}=await import('node:fs');
  const {fileURLToPath}=await import('node:url');
  const links=new mod.ComposerImageLinks();
  const href=await links.prepare({id:'a'.repeat(64),mime:'image/png',width:1,height:1,bytes:new Uint8Array([137,80,78,71])});
  if(!href)throw new Error('no href');
  if(!existsSync(fileURLToPath(href)))throw new Error('missing file');
  process.stdout.write('ready');
 `,root)
 expect(output).toBe('ready')
 expect(leaked(root)).toEqual([])
})

test('closing during an in-flight write leaves no temp directory behind',()=>{
 const root=fixtureDir()
 const output=runChild(`
  const {existsSync,readdirSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {fileURLToPath}=await import('node:url');
  const links=new mod.ComposerImageLinks();
  const bytes=new Uint8Array(8*1024*1024);
  bytes.set([137,80,78,71]);
  const pending=links.prepare({id:'b'.repeat(64),mime:'image/png',width:1,height:1,bytes});
  for(let i=0;i<10000;i++){
   if(readdirSync(tmpdir()).some(name=>name.startsWith('tern-orch-image-links-')))break;
   const {promise,resolve}=Promise.withResolvers();
   setImmediate(resolve);
   await promise;
  }
  links.close();
  const href=await pending;
  if(href&&existsSync(fileURLToPath(href)))throw new Error('link survived close');
  process.stdout.write('closed');
 `,root)
 expect(output).toBe('closed')
 expect(leaked(root)).toEqual([])
})


test('exit listeners are registered only once a temp directory exists and removed on close',()=>{
 const root=fixtureDir()
 const output=runChild(`
  const before=process.listenerCount('exit');
  const unused=Array.from({length:20},()=>new mod.ComposerImageLinks());
  if(process.listenerCount('exit')!==before)throw new Error('listener leaked');
  for(const links of unused)links.close();
  const active=new mod.ComposerImageLinks();
  await active.prepare({id:'d'.repeat(64),mime:'image/png',width:1,height:1,bytes:new Uint8Array([1])});
  if(process.listenerCount('exit')!==before+1)throw new Error('missing listener');
  active.close();
  if(process.listenerCount('exit')!==before)throw new Error('listener retained');
  process.stdout.write('ok');
 `,root)
 expect(output).toBe('ok')
 expect(leaked(root)).toEqual([])
})
