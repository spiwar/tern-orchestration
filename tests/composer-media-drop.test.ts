import {afterEach,expect,test,vi} from 'bun:test'
import {mkdirSync,mkdtempSync,readFileSync,rmSync,truncateSync,writeFileSync} from 'node:fs'
import {homedir,tmpdir} from 'node:os'
import {isAbsolute,join,relative} from 'node:path'
import {pathToFileURL} from 'node:url'
import type {MediaChip} from '../src/composer-image-bridge'
import {ComposerMediaDrop,dropTargets,encodePng,pasteEvent,pasteReply,peaksOf,prepareMedia,sniffImage,uriListTargets,waveformPng} from '../src/composer-media-drop'
import {embedManifest,extractManifest,mediaTool,runMediaTool,type MediaManifest} from '../src/media-attachments'
import {pngChunk} from '../src/png'
import {MAX_BLOB_BYTES,imageBlob,parseImageDimensions,type ImageBlob} from '../src/read-image-preview'
import {TspProxy} from '../src/tsp-proxy'

let dir:string|undefined
afterEach(()=>{if(dir){rmSync(dir,{recursive:true,force:true,maxRetries:5});dir=undefined}})
const ffmpeg=!!mediaTool('ffmpeg')&&!!mediaTool('ffprobe')

function fixture(){
 dir=mkdtempSync(join(tmpdir(),'tern-media-drop-'))
 const media=join(dir,'media dir')
 mkdirSync(media)
 const files={png:join(media,'shot.png'),quote:join(media,"it's.png"),mp4:join(media,'clip one.mp4'),mp3:join(media,'tone.mp3'),md:join(media,'notes.md')}
 writeFileSync(files.png,encodePng(new Uint8Array(4*3*2).fill(200),3,2))
 writeFileSync(files.quote,encodePng(new Uint8Array(4).fill(10),1,1))
 for(const file of [files.mp4,files.mp3,files.md])writeFileSync(file,'x')
 return {home:dir,media,files}
}
const quote=(path:string)=>"'"+path.replaceAll("'","'\\''")+"'"

function largePng(){
 const png=encodePng(new Uint8Array(4608*36*4).fill(128),4608,36)
 return Buffer.concat([png.subarray(0,33),pngChunk('paDd',Buffer.alloc(22*1024*1024-png.length-12)),png.subarray(33)])
}

async function paddedRgb16(media:string,name:string,size='64x48'){
 const src=join(media,`source-${size}.png`)
 await runMediaTool('ffmpeg',['-f','lavfi','-i',`testsrc=size=${size}`,'-frames:v','1','-pix_fmt','rgb48be',src])
 const png=readFileSync(src)
 expect([png[24],png[25]]).toEqual([16,2])
 const bytes=Buffer.concat([png.subarray(0,png.length-12),pngChunk('paDd',Buffer.alloc(17*1024*1024)),png.subarray(png.length-12)])
 const path=join(media,name)
 writeFileSync(path,bytes)
 return {path,bytes}
}

function clipboard(clipboardTimeoutMs?:number,relay?:{pack:(image:ImageBlob)=>ImageBlob}){
 const writes:string[]=[],warnings:string[]=[],captures:string[]=[],expects:{image:ImageBlob;chip?:MediaChip;wireMime?:string}[]=[],packed:ImageBlob[]=[]
 const event=Promise.withResolvers<void>(),sent=Promise.withResolvers<void>()
 const drop=new ComposerMediaDrop({
  writeChild(data){writes.push(data);event.resolve();if(data.endsWith('\r'))sent.resolve()},
  capture(body){captures.push(body)},
  expect(image,chip,wireMime){expects.push({image,chip,wireMime})},
  ...(relay?{pack(image){packed.push(image);return relay.pack(image)}}:{}),
  toast(text){warnings.push(text)},gateway:()=>true,cwd:()=>dir,
 },{clipboardTimeoutMs})
 const forward=(wire:string)=>{
  let result=''
  for(const [frame,body] of wire.matchAll(/\x1b\]5522;(.+?)\x1b\\/g))result+=drop.host5522(body,frame)
  return result
 }
 return {drop,writes,warnings,captures,expects,packed,forward,event:event.promise,sent:sent.promise}
}

function widePng(width=4200,height=100){
 return encodePng(new Uint8Array(width*height*4).fill(120),width,height)
}

function largeGif(){
 const chunks=[Buffer.from('GIF89a','latin1'),Buffer.from([2,0,2,0,0x81,0,0]),Buffer.alloc(12,1),Buffer.from([0x21,0xfe])]
 const block=Buffer.alloc(255,1)
 for(let i=0;i<260;i++)chunks.push(Buffer.from([255]),block)
 chunks.push(Buffer.from([0,0x3b]))
 return Buffer.concat(chunks)
}

function relayPack(threshold=64*1024){
 let serial=0
 const carriers:ImageBlob[]=[]
 const pack=(image:ImageBlob)=>{
  if(image.bytes.length<threshold)return image
  const carrier=imageBlob(encodePng(new Uint8Array([serial++%256,7,9,255]),1,1),'image/png')!
  carriers.push(carrier)
  return carrier
 }
 return {pack,carriers}
}

function replyData(wire:string){
 return Buffer.concat([...wire.matchAll(/status=DATA[^;]*;([A-Za-z0-9+/=]+)/g)].map(m=>Buffer.from(m[1],'base64')))
}

const packet=(status:string)=>'\x1b]5522;type=read:status='+status+'\x1b\\'
const imagePart=packet('DATA:mime=aW1hZ2UvcG5n;'+encodePng(new Uint8Array(4),1,1).toString('base64'))

test.each(['image/png','text/plain'])('large headers cannot hide behind tiny %s payloads',mime=>{
 const {drop,forward,captures,warnings,writes}=clipboard()
 const ok=packet('OK'),done=packet('DONE')
 const bytes=encodePng(new Uint8Array(4),1,1).subarray(0,32)
 try{
  for(const padding of [65536,2048]){
   const header='DATA:mime='+Buffer.from(mime).toString('base64')+':extra='+'x'.repeat(padding)+';'
   expect(forward(ok)).toBe(ok)
   for(let i=0;i<bytes.length;i++)expect(forward(packet(header+bytes.toString('base64',i,i+1))).length).toBe(0)
   expect(forward(done)).toBe(done)
   expect(drop.pending).toBe(false)
  }
  expect(warnings).toEqual([expect.stringContaining('packet overhead'),expect.stringContaining('packet overhead')])
  expect(writes).toEqual([])
  expect(captures).toEqual([])
  const next=ok+imagePart+done
  expect(forward(next)).toBe(next)
 }finally{drop.reset()}
})

test('cancelling rejected clipboard data neither retains nor echoes its 64 KiB ID',()=>{
 const {drop,forward,writes,captures}=clipboard()
 try{
  const data=packet('DATA:id='+'x'.repeat(64*1024)+':mime=aW1hZ2UvcG5n;YQ==')
  expect(forward(data)).toBe('')
  expect(drop['clipboard']?.rejected).toBe(true)
  expect(drop['clipboard']?.done.length).toBe(packet('DONE').length)
  drop.cancelClipboard()
  expect(writes).toEqual([packet('DONE')])
  expect(captures).toEqual([])
  expect(drop.pending).toBe(false)
 }finally{drop.reset()}
})

test.each(['',';'])('empty text packets exhaust the wire budget and drain through DONE (suffix %p)',suffix=>{
 const {drop,forward,warnings,writes}=clipboard()
 const empty=packet('DATA:mime=dGV4dC9wbGFpbg=='+suffix)
 try{
  expect(forward(packet('OK'))).toBe(packet('OK'))
  expect(forward(empty.repeat(600))).toBe('')
  expect(warnings).toEqual([expect.stringContaining('packet overhead')])
  expect(forward(packet('DATA:mime=dGV4dC9wbGFpbg==;eA==')+packet('DONE'))).toBe(packet('DONE'))
  expect(drop.pending).toBe(false)
  expect(writes).toEqual([])
  const next=pasteReply('text/plain',Buffer.alloc(65537,97))
  expect(forward(next)).toBe(next)
  expect(warnings).toHaveLength(1)
 }finally{drop.reset()}
})

test('empty text packets cannot start a second buffer during an image transfer',()=>{
 const {drop,forward,warnings,writes}=clipboard()
 try{
  expect(forward(packet('OK')+imagePart)).toBe(packet('OK'))
  expect(drop.keys('\r')).toBe('')
  expect(forward(packet('DATA:mime=dGV4dC9wbGFpbg==;').repeat(600)+packet('DONE'))).toBe('')
  expect(writes).toEqual([imagePart+packet('DONE'),'\r'])
  expect(drop.pending).toBe(false)
  expect(forward(packet('OK')+packet('DONE'))).toBe(packet('OK')+packet('DONE'))
  expect(warnings).toEqual([])
 }finally{drop.reset()}
})

test.each(['split','coalesced','before data'])('typing and Enter in the DONE chunk follow the entire clipboard reply (%s)',mode=>{
 const delivered:string[]=[]
 const proxy=new TspProxy({workers:()=>[],action(){},writeChild(data){delivered.push(data)}},()=>{})
 const input=(chunk:string)=>{
  const returned=proxy.input(Buffer.from(chunk),true)
  if(returned.length)delivered.push(Buffer.from(returned).toString('latin1'))
 }
 const ok=packet('OK'),done=packet('DONE')
 try{
  if(mode==='split')input(ok+imagePart)
  if(mode==='before data')input(ok+'new text\r'+imagePart+done)
  else input((mode==='coalesced'?ok+imagePart:'')+'new text\r'+done)
  expect(delivered.join('')).toBe(ok+imagePart+done+'new text\r')
 }finally{proxy.resetSession()}
})

test('ordered edits, typed text and submission follow a pending clipboard image in arrival order',()=>{
 const {drop,forward,writes}=clipboard()
 try{
  expect(forward(packet('OK'))).toBe(packet('OK'))
  expect(drop.ordered('edit',false)).toBe('')
  expect(forward(imagePart)).toBe('')
  expect(drop.keys('new text')).toBe('')
  expect(drop.ordered('\r',true)).toBe('')
  expect(writes).toEqual([])
  expect(forward(packet('DONE'))).toBe('')
  expect(writes).toEqual([imagePart+packet('DONE'),'edit','new text','\r'])
 }finally{drop.reset()}
})

test.each([true,false])('inactivity closes an unfinished clipboard reply and releases Enter (received data: %p)',async received=>{
 const {drop,writes,warnings,captures,forward,sent}=clipboard(35)
 try{
  expect(forward(packet('OK:id=r1'))).toBe(packet('OK:id=r1'))
  if(received)expect(forward(imagePart)).toBe('')
  expect(drop.keys('draft\r')).toBe('')
  expect(writes).toEqual([])
  await sent
  expect(writes).toEqual([packet('DONE:id=r1'),'draft\r'])
  expect(warnings).toEqual([expect.stringContaining('timed out')])
  expect(captures).toEqual([])
  expect(drop.pending).toBe(false)
  expect(forward(imagePart+packet('DONE:id=r1'))).toBe('')
  expect(drop.keys('\r')).toBe('\r')
  const next=packet('OK')+imagePart+packet('DONE')
  expect(forward(next)).toBe(next)
 }finally{drop.reset()}
})

test('clipboard data refreshes the inactivity deadline and reset discards pending input',()=>{
 const {drop,forward,warnings,writes}=clipboard(5000)
 vi.useFakeTimers()
 try{
  forward(packet('OK'))
  expect(drop.ordered('submit',true)).toBe('')
  vi.advanceTimersByTime(4999)
  forward(imagePart)
  vi.advanceTimersByTime(4999)
  expect(writes).toEqual([])
  vi.advanceTimersByTime(1)
  expect(writes).toEqual([packet('DONE'),'submit'])
  expect(warnings).toHaveLength(1)
  forward(packet('OK')+imagePart)
  expect(drop.keys('\r')).toBe('')
  drop.reset()
  vi.advanceTimersByTime(5000)
  expect(writes).toHaveLength(2)
  expect(warnings).toHaveLength(1)
 }finally{drop.reset();vi.useRealTimers()}
})

test('cancelling a partial clipboard reply flushes queued keys once and disarms its timeout',async()=>{
 const {drop,writes,warnings,captures,forward}=clipboard(30)
 try{
  forward(packet('OK')+imagePart)
  expect(drop.keys('\rnext')).toBe('')
  drop.cancelClipboard()
  drop.cancelClipboard()
  expect(drop.pending).toBe(false)
  expect(writes).toEqual([packet('DONE'),'\rnext'])
  expect(forward(packet('DONE'))).toBe('')
  await Bun.sleep(60)
  expect(warnings).toEqual([])
  expect(captures).toEqual([])
  expect(writes).toHaveLength(2)
 }finally{drop.reset()}
})

test('empty, failed, non-image and passworded reads leave no pending clipboard image',()=>{
 const {drop,forward,writes}=clipboard()
 try{
  for(const status of ['DONE','EIO']){
   const reply=packet('OK')+packet(status)
   expect(forward(reply)).toBe(reply)
   expect(drop.pending).toBe(false)
  }
  for(const status of ['OK:mime=dGV4dC9wbGFpbg==','OK:pw=cHc=']){
   expect(forward(packet(status))).toBe(packet(status))
   expect(drop.keys('\r')).toBe('\r')
  }
  forward(packet('OK')+packet('DATA:mime=dGV4dC9wbGFpbg==;eA=='))
  expect(drop.pending).toBe(false)
  expect(writes).toEqual([])
 }finally{drop.reset()}
})

test('Win32 key release, text and Enter wait for the image in order',()=>{
 const {drop,forward,writes}=clipboard()
 const keydown='\x1b[13;28;0;1;256;1_',keyup='\x1b[13;28;0;0;256;1_'
 try{
  expect(forward(packet('OK')+imagePart)).toBe(packet('OK'))
  expect(drop.keys(keyup)).toBe('')
  expect(drop.keys('draft'+keydown)).toBe('')
  expect(drop.keys('next')).toBe('')
  expect(writes).toEqual([])
  expect(forward(packet('DONE'))).toBe('')
  expect(writes).toEqual([imagePart+packet('DONE'),keyup,'draft'+keydown,'next'])
  expect(drop.keys(keydown,true)).toBe('')
 }finally{drop.reset()}
})

test('unrecognized clipboard image headers close safely without forwarding original bytes',()=>{
 const {drop,forward,captures,warnings}=clipboard()
 try{
  expect(forward(pasteReply('image/jpeg',Buffer.from('invalid')))).toBe(packet('OK')+packet('DONE'))
  expect(captures).toEqual([])
  expect(warnings).toEqual([expect.stringContaining('invalid header')])
 }finally{drop.reset()}
})

test.skipIf(!mediaTool('ffmpeg'))('a 22 MiB dropped PNG fits the carrier while retaining original source metadata',async()=>{
 const {files}=fixture()
 writeFileSync(files.png,largePng())
 const {drop,writes,warnings,event,sent}=clipboard()
 try{
  expect(drop.paste(quote(files.png))).toBe('')
  expect(drop.keys('\r')).toBe('')
  await event
  drop.childRead(drop.localRead)
  await sent
  const data=replyData(writes[1])
  expect(data.length).toBeLessThan(MAX_BLOB_BYTES)
  expect(parseImageDimensions(data,'image/png')).toEqual({width:4096,height:32})
  expect(extractManifest(data,'image/png')?.manifest).toMatchObject({kind:'image',path:files.png,name:'shot.png',size:22*1024*1024,width:4608,height:36,mime:'image/png'})
  expect(warnings).toEqual([])
 }finally{drop.reset()}
})

test.skipIf(!mediaTool('ffmpeg'))('metadata-padded 64x48 16-bit RGB PNGs stay PNG',async()=>{
 const {media}=fixture()
 const {path,bytes}=await paddedRgb16(media,'rgb16-padded.png')
 const fitted=await prepareMedia(path,'image',{gateway:true})
 expect(fitted.mime).toBe('image/png')
 expect(parseImageDimensions(fitted.bytes,'image/png')).toEqual({width:64,height:48})
 expect(fitted.bytes.length).toBeLessThan(MAX_BLOB_BYTES)
 expect(extractManifest(fitted.bytes,'image/png')?.manifest).toMatchObject({kind:'image',path,name:'rgb16-padded.png',size:bytes.length,width:64,height:48,mime:'image/png'})
 expect(fitted.chip).toEqual({kind:'image',name:'rgb16-padded.png',meta:'64×48',path})
})

test.skipIf(!mediaTool('ffmpeg'))('metadata-padded 64x48 clipboard PNGs keep their offered header and stay PNG',async()=>{
 const {media}=fixture()
 const {bytes}=await paddedRgb16(media,'rgb16-clip.png')
 const {drop,writes,warnings,captures,forward,sent}=clipboard()
 const wire=pasteReply('image/png',bytes,'r5')
 const start=packet('OK:id=r5'),done=packet('DONE:id=r5')
 try{
  drop.nativeMedia=true
  expect(forward(wire)).toBe(start)
  expect(drop.keys('draft\r')).toBe('')
  await sent
  expect(writes).toHaveLength(2)
  expect(writes[1]).toBe('draft\r')
  const fitted=replyData(writes[0])
  expect(sniffImage(fitted)).toBe('image/png')
  expect(parseImageDimensions(fitted,'image/png')).toEqual({width:64,height:48})
  expect(writes[0]).toContain('status=DATA:id=r5:mime='+Buffer.from('image/png').toString('base64')+';')
  expect(writes[0].endsWith(done)).toBe(true)
  expect(captures.map(body=>'\x1b]5522;'+body+'\x1b\\').join('')).toBe(writes[0])
  expect(warnings).toEqual([])
 }finally{drop.reset()}
},15000)

test.skipIf(!mediaTool('ffmpeg'))('large 16-bit RGB PNGs skip PNG re-encoding for files and clipboard unless they carry tRNS',async()=>{
 const {media}=fixture()
 const {path,bytes}=await paddedRgb16(media,'rgb16-big.png','2048x1536')
 const fitted=await prepareMedia(path,'image',{gateway:true})
 expect(fitted.mime).toBe('image/jpeg')
 expect(parseImageDimensions(fitted.bytes,'image/jpeg')).toEqual({width:2048,height:1536})
 expect(fitted.bytes.length).toBeLessThan(MAX_BLOB_BYTES)
 expect(extractManifest(fitted.bytes,'image/jpeg')?.manifest).toMatchObject({kind:'image',path,name:'rgb16-big.png',size:bytes.length,width:2048,height:1536,mime:'image/png'})
 const trns=join(media,'rgb16-trns.png')
 writeFileSync(trns,Buffer.concat([bytes.subarray(0,33),pngChunk('tRNS',Buffer.alloc(6)),bytes.subarray(33)]))
 const kept=await prepareMedia(trns,'image',{gateway:true})
 expect(kept.mime).toBe('image/png')
 expect(parseImageDimensions(kept.bytes,'image/png')).toEqual({width:2048,height:1536})
 const {drop,writes,warnings,captures,forward,sent}=clipboard()
 const wire=pasteReply('image/png',bytes,'r5')
 const start=packet('OK:id=r5'),done=packet('DONE:id=r5')
 try{
  drop.nativeMedia=true
  expect(forward(wire)).toBe(start)
  expect(drop.keys('draft\r')).toBe('')
  await sent
  expect(writes).toHaveLength(2)
  expect(writes[1]).toBe('draft\r')
  const reply=replyData(writes[0])
  expect(sniffImage(reply)).toBe('image/jpeg')
  expect(parseImageDimensions(reply,'image/jpeg')).toEqual({width:2048,height:1536})
  expect(writes[0]).toContain('status=DATA:id=r5:mime='+Buffer.from('image/png').toString('base64')+';')
  expect(writes[0].endsWith(done)).toBe(true)
  expect(captures.map(body=>'\x1b]5522;'+body+'\x1b\\').join('')).toBe(writes[0])
  expect(warnings).toEqual([])
 }finally{drop.reset()}
},15000)

test.each([22,65])('a rejected %i MiB image falls back to a URL outside the typed image path grammar',async size=>{
 const {files}=fixture()
 writeFileSync(files.quote,'invalid header')
 truncateSync(files.quote,size*1024*1024)
 const {drop,writes,warnings,event,sent}=clipboard()
 try{
  expect(drop.paste(quote(files.quote))).toBe('')
  expect(drop.keys('\r')).toBe('')
  await event
  drop.childRead(drop.localRead)
  await sent
  expect(writes[1]).toContain('mime='+Buffer.from('text/plain').toString('base64'))
  const text=replyData(writes[1]).toString()
  expect(text).toBe('[Image not attached] '+pathToFileURL(files.quote).href+' ')
  expect(text).not.toMatch(/(?:^|\s)(?:[\/\\'"@]|[a-z]:[\/\\])/i)
  expect(warnings[0]).toContain(size>64?'64 MiB':'not a supported image')
 }finally{drop.reset()}
})

test.skipIf(!mediaTool('ffmpeg'))('raw 22 MiB clipboard transfers resize before submit and reset cancels pending work',async()=>{
 const {drop,writes,warnings,captures,forward,sent}=clipboard()
 const wire=pasteReply('image/png',largePng(),'r1')
 const start='\x1b]5522;type=read:status=OK:id=r1\x1b\\',done='\x1b]5522;type=read:status=DONE:id=r1\x1b\\'
 try{
  drop.nativeMedia=true
  expect(forward(wire)).toBe(start)
  expect(drop.keys('draft\r')).toBe('')
  expect(writes).toEqual([])
  await sent
  expect(writes).toHaveLength(2)
  expect(writes[1]).toBe('draft\r')
  const fitted=replyData(writes[0])
  expect(fitted.length).toBeLessThan(MAX_BLOB_BYTES)
  expect(parseImageDimensions(fitted,'image/png')).toEqual({width:4096,height:32})
  expect(start+writes[0]).toBe(pasteReply('image/png',fitted,'r1'))
  expect(writes[0].endsWith(done)).toBe(true)
  expect(captures.map(body=>'\x1b]5522;'+body+'\x1b\\').join('')).toBe(writes[0])
  expect(warnings).toEqual([])
  expect(forward(wire)).toBe(start)
  expect(drop.keys('\r')).toBe('')
  drop.reset()
  await Bun.sleep(100)
  expect(writes).toHaveLength(2)
  expect(warnings).toEqual([])
 }finally{drop.reset()}
},15000)

test('a clipboard image over 64 MiB closes empty, warns once and leaves the next image untouched',()=>{
 const {drop,writes,warnings,captures,forward}=clipboard()
 const part=packet('DATA:mime=aW1hZ2UvcG5n;'+Buffer.alloc(65536,1).toString('base64'))
 try{
  expect(forward(packet('OK'))).toBe(packet('OK'))
  for(let i=0;i<1026;i++)expect(forward(part).length).toBe(0)
  expect(forward(packet('DONE'))).toBe(packet('DONE'))
  expect(warnings).toEqual([expect.stringContaining('64 MiB')])
  expect(captures).toEqual([])
  const small=pasteReply('image/png',encodePng(new Uint8Array(4),1,1))
  expect(forward(small)).toBe(small)
  expect(writes).toEqual([])
 }finally{drop.reset()}
})

test('reset midway through clipboard packets discards the tail and queued submission',()=>{
 const {drop,writes,warnings,captures,forward}=clipboard()
 const wire=pasteReply('image/png',Buffer.alloc(7000,1))
 const split=wire.indexOf('\x1b]5522;',wire.indexOf('status=DATA'))
 try{
  forward(wire.slice(0,split))
  expect(drop.keys('\r')).toBe('')
  drop.reset()
  expect(forward(wire.slice(split))).toBe('')
  expect(drop.pending).toBe(false)
  expect(captures).toEqual([])
  expect(writes).toEqual([])
  expect(warnings).toEqual([])
 }finally{drop.reset()}
})

test('only native composers split images from audio, video and PDF paths',()=>{
 const {media,files}=fixture()
 const pdf=join(media,'paper.pdf')
 writeFileSync(pdf,'pdf')
 const drop=new ComposerMediaDrop({writeChild(){},expect(){},toast(){},gateway:()=>false,cwd:()=>media})
 const forward=(wire:string)=>[...wire.matchAll(/\x1b\]5522;(.+?)\x1b\\/g)].map(([frame,body])=>drop.host5522(body,frame)).join('')
 const reply=(mime:string,text:string)=>pasteReply(mime,Buffer.from(text),'r1')
 try{
  for(const native of [false,true]){
   drop.nativeMedia=native
   for(const paths of [[files.mp3],[files.mp4],[files.png,files.mp3,files.mp4],[pdf],[pdf,files.png],[files.png]]){
    const remaining=native?paths.filter(path=>path!==files.png):paths.includes(pdf)?paths:[]
    const text=paths.map(quote).join(' ')+' '
    const expected=remaining.length===paths.length?text:remaining.map(quote).join(' ')
    expect(drop.paste(text)??text).toBe(expected)
    expect(forward(reply('text/plain',text))).toBe(reply('text/plain',expected))
    const urls=paths.map(path=>pathToFileURL(path).href)
    expect(forward(reply('text/uri-list',urls.join('\r\n')))).toBe(reply('text/uri-list',urls.filter((_,i)=>remaining.includes(paths[i])).join('\r\n')))
   }
   drop.reset()
  }
  const image=pasteReply('text/plain',Buffer.from(quote(files.png)))
  const audio=pasteReply('audio/mpeg',Buffer.from('audio'))
  const mixed=image.slice(0,image.lastIndexOf('\x1b]5522;'))+audio.slice(audio.indexOf('\x1b]5522;',1))
  expect(forward(mixed)).toBe(mixed)
 }finally{drop.reset()}
})

test('native path rewriting quotes absolute files without consuming prose or partial lists',()=>{
 const {media,files}=fixture()
 const pdf=join(media,"it's here.pdf")
 writeFileSync(pdf,'pdf')
 const drop=new ComposerMediaDrop({writeChild(){},expect(){},toast(){},gateway:()=>false,cwd:()=>media})
 drop.nativeMedia=true
 try{
  expect(drop.paste('./clip one.mp4')).toBe(quote(files.mp4))
  expect(drop.paste(pathToFileURL(pdf).href)).toBe(quote(pdf))
  expect(drop.paste('./tone.mp3 '+quote('./clip one.mp4'))).toBe(quote(files.mp3)+' '+quote(files.mp4))
  const rel=relative(homedir(),files.mp4)
  if(!isAbsolute(rel))expect(drop.paste('~/'+quote(rel))).toBe(quote(files.mp4))
  for(const text of ['tone.mp3','see ./tone.mp3','./tone.mp3 please','./tone.mp3 ./notes.md','./tone.mp3 ./missing.png',pathToFileURL(pdf).href+'#page=2']){
   expect(drop.paste(text)).toBeUndefined()
  }
 }finally{drop.reset()}
})

test('consecutive image drops prepare two at a time and transfer in input order',async()=>{
 const {media,files}=fixture()
 const third=join(media,'third.png')
 writeFileSync(third,encodePng(new Uint8Array(4*4*4).fill(60),4,4))
 const writes:string[]=[],sent=[0,1,2].map(()=>Promise.withResolvers<void>())
 let gateways=0
 const drop=new ComposerMediaDrop({
  writeChild(data){
   writes.push(data)
   if(writes.length===1)sent[0].resolve()
   if(writes.length===3)sent[1].resolve()
   if(writes.length===5)sent[2].resolve()
  },
  expect(){},toast(){},gateway(){gateways++;return false},cwd:()=>media,
 })
 try{
  expect(drop.paste([files.png,files.quote,third].map(quote).join(' '))).toBe('')
  await sent[0].promise
  expect(gateways).toBe(2)
  expect(writes).toHaveLength(1)
  drop.childRead(drop.localRead)
  await sent[1].promise
  expect(gateways).toBe(3)
  drop.childRead(drop.localRead)
  await sent[2].promise
  expect(gateways).toBe(3)
  drop.childRead(drop.localRead)
  await Promise.resolve()
  expect(replyData(writes[1]).equals(readFileSync(files.png))).toBe(true)
  expect(replyData(writes[3]).equals(readFileSync(files.quote))).toBe(true)
  expect(replyData(writes[5]).equals(readFileSync(third))).toBe(true)
  expect(writes).toHaveLength(6)
 }finally{drop.reset()}
})

test('queued audio does not prepare alongside an image',async()=>{
 const {media,files}=fixture()
 const writes:string[]=[],first=Promise.withResolvers<void>()
 let gateways=0
 const drop=new ComposerMediaDrop({writeChild(data){writes.push(data);first.resolve()},expect(){},toast(){},gateway(){gateways++;return false},cwd:()=>media})
 try{
  expect(drop.paste(quote(files.png)+' '+quote(files.mp3))).toBe('')
  await first.promise
  expect(gateways).toBe(1)
  expect(writes).toHaveLength(1)
 }finally{drop.reset()}
})

test('an early prefetched rejection falls back after the first image without an unhandled rejection',async()=>{
 const {media,files}=fixture()
 writeFileSync(files.quote,'invalid header')
 const writes:string[]=[],warnings:string[]=[]
 const first=Promise.withResolvers<void>(),fallback=Promise.withResolvers<void>(),sent=Promise.withResolvers<void>()
 const drop=new ComposerMediaDrop({
  writeChild(data){
   writes.push(data)
   if(writes.length===1)first.resolve()
   if(writes.length===3)fallback.resolve()
   if(data.endsWith('\r'))sent.resolve()
  },
  expect(){},toast(text){warnings.push(text)},gateway:()=>true,cwd:()=>media,
 })
 try{
  expect(drop.paste(quote(files.png)+' '+quote(files.quote))).toBe('')
  expect(drop.keys('\r')).toBe('')
  await first.promise
  drop.childRead(drop.localRead)
  await fallback.promise
  expect(replyData(writes[1]).equals((await prepareMedia(files.png,'image',{gateway:true})).bytes)).toBe(true)
  expect(writes[2]).toContain(';'+Buffer.from('text/plain').toString('base64'))
  drop.childRead(drop.localRead)
  await sent.promise
  expect(replyData(writes[3]).toString()).toBe('[Image not attached] '+pathToFileURL(files.quote).href+' ')
  expect(warnings).toEqual([expect.stringContaining('not a supported image')])
 }finally{drop.reset()}
})

test('reset during a prefetched rejection leaves no writes, warnings or unhandled rejection',async()=>{
 const {media,files}=fixture()
 writeFileSync(files.quote,'invalid header')
 const writes:string[]=[],warnings:string[]=[],first=Promise.withResolvers<void>()
 const drop=new ComposerMediaDrop({writeChild(data){writes.push(data);first.resolve()},expect(){},toast(text){warnings.push(text)},gateway:()=>true,cwd:()=>media})
 try{
  expect(drop.paste(quote(files.png)+' '+quote(files.quote))).toBe('')
  await first.promise
  drop.reset()
  drop.childRead(drop.localRead)
  for(let i=0;i<4;i++)await Promise.resolve()
  expect(writes).toHaveLength(1)
  expect(warnings).toEqual([])
 }finally{drop.reset()}
})

test('submissions stay between their own image and fallback transfers',async()=>{
 const {media}=fixture()
 const writes:string[]=[]
 const first=Promise.withResolvers<void>(),second=Promise.withResolvers<void>(),sent=Promise.withResolvers<void>()
 const drop=new ComposerMediaDrop({
  writeChild(data){
   writes.push(data)
   if(writes.length===1)first.resolve()
   if(writes.length===4)second.resolve()
   if(data==='\n')sent.resolve()
  },
  expect(){},toast(){},gateway:()=>false,cwd:()=>media,
 })
 try{
  drop.paste('./shot.png')
  expect(drop.keys('one\r')).toBe('')
  drop.paste('./tone.mp3')
  expect(drop.keys('\n')).toBe('')
  await first.promise
  drop.childRead(drop.localRead)
  await second.promise
  expect(writes[1]).toContain('status=DATA:mime='+Buffer.from('image/png').toString('base64'))
  expect(writes[2]).toBe('one\r')
  expect(writes[3]).toContain(Buffer.from('text/plain').toString('base64'))
  drop.childRead(drop.localRead)
  await sent.promise
  expect(writes.slice(4)).toEqual([pasteReply('text/plain',Buffer.from('./tone.mp3 ')),'\n'])
 }finally{drop.reset()}
})

test('interactive keys wait behind the image while terminal replies pass through',()=>{
 const {media}=fixture()
 const drop=new ComposerMediaDrop({writeChild(){},expect(){},toast(){},gateway:()=>false,cwd:()=>media})
 try{
  for(const key of ['\x11','\x1b\r','\x1b\n','\x1b\x11','\x1bOM','\x1b[57414u','\x1b[13::13;5:1;13u','\x1b[113;5u','\x1b[81;69:2u','\x1b[27;5;113~']){
   drop.paste('./shot.png')
   for(const other of ['\x1bOP','\x1b[113u','\x1b[113;1u','\x1b[113;5:3u'])expect(drop.keys(other)).toBe('')
   expect(drop.keys('draft'+key+'next')).toBe('')
   expect(drop.keys(key+'next',true)).toBe('next')
   expect(drop.keys('more')).toBe('')
   expect(drop.keys('\x1b[?1;2c')).toBe('\x1b[?1;2c')
   drop.reset()
  }
 }finally{drop.reset()}
})

test('reset during fallback cancels the pending read and warning',async()=>{
 const {media}=fixture()
 const warnings:string[]=[],writes:string[]=[]
 const started=Promise.withResolvers<void>()
 const drop=new ComposerMediaDrop({writeChild(data){writes.push(data);started.resolve()},expect(){},toast(text){warnings.push(text)},gateway:()=>false,cwd:()=>media})
 try{
  drop.paste('./tone.mp3')
  expect(drop.keys('\r')).toBe('')
  await started.promise
  drop.reset()
  drop.childRead(drop.localRead)
  await Promise.resolve()
  expect(writes).toHaveLength(1)
  expect(warnings).toEqual([])
 }finally{drop.reset()}
})

function wav(seconds=0.2,rate=8000){
 const samples=Math.floor(seconds*rate),data=Buffer.alloc(samples*2)
 for(let i=0;i<samples;i++)data.writeInt16LE(Math.round(Math.sin(i/8)*12000*(i/samples)),i*2)
 const head=Buffer.alloc(44)
 head.write('RIFF',0);head.writeUInt32LE(36+data.length,4);head.write('WAVE',8);head.write('fmt ',12)
 head.writeUInt32LE(16,16);head.writeUInt16LE(1,20);head.writeUInt16LE(1,22);head.writeUInt32LE(rate,24);head.writeUInt32LE(rate*2,28);head.writeUInt16LE(2,32);head.writeUInt16LE(16,34)
 head.write('data',36);head.writeUInt32LE(data.length,40)
 return Buffer.concat([head,data])
}

test('Tern drop text: home-relative shell quoting, escaped apostrophes, absolute paths and trailing space',()=>{
 const {home,files}=fixture()
 const rel=(path:string)=>'~/'+quote(path.slice(home.length+1))
 expect(dropTargets(rel(files.png)+' ',{home})?.map(t=>t.path)).toEqual([files.png])
 const multi=dropTargets(`${rel(files.mp4)} ${rel(files.quote)} ${quote(files.mp3)} `,{home})
 expect(multi?.map(t=>[t.kind,t.path,t.name])).toEqual([['video',files.mp4,'clip one.mp4'],['image',files.quote,"it's.png"],['audio',files.mp3,'tone.mp3']])
 expect(multi?.[1].raw).toBe(rel(files.quote))
 expect(dropTargets(pathToFileURL(files.png).href,{home})?.map(t=>t.path)).toEqual([files.png])
 expect(dropTargets(files.mp4,{home})?.map(t=>t.path)).toEqual([files.mp4])
 expect(uriListTargets(`# dropped\r\n${pathToFileURL(files.png).href}\r\n${pathToFileURL(files.mp3).href}\r\n`,{home})?.map(t=>t.kind)).toEqual(['image','audio'])
})

test('non-media, mixed, missing, relative-only prose and folders stay plain text',()=>{
 const {home,media,files}=fixture()
 expect(dropTargets(quote(files.md),{home})).toBeUndefined()
 expect(dropTargets(`${quote(files.png)} ${quote(files.md)}`,{home})).toBeUndefined()
 expect(dropTargets(quote(join(media,'gone.png')),{home})).toBeUndefined()
 expect(dropTargets(quote(media),{home})).toBeUndefined()
 expect(dropTargets('please look at shot.png',{home})).toBeUndefined()
 expect(dropTargets('https://example.com/a.png',{home})).toBeUndefined()
 expect(dropTargets(`'${files.png}`,{home})).toBeUndefined()
 expect(uriListTargets(`${pathToFileURL(files.png).href}\n${pathToFileURL(files.md).href}`,{home})).toBeUndefined()
})

test('manifests round-trip byte-exactly through PNG tEXt, JPEG COM, GIF comments and WebP chunks',()=>{
 const manifest:MediaManifest={v:1,kind:'video',path:'C:\\media dir\\clip one.mp4',name:'clip one.mp4',durationSec:4}
 const png=encodePng(new Uint8Array(16).fill(7),2,2)
 const jpeg=Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9','hex')
 const gif=Buffer.concat([Buffer.from('GIF89a','latin1'),Buffer.from([2,0,2,0,0x81,0,0]),Buffer.alloc(12,1),Buffer.from([0x2c,0,0,0,0,2,0,2,0,0,2,2,0x44,0x01,0,0x3b])])
 const vp8l=Buffer.concat([Buffer.from('RIFF','latin1'),Buffer.from([22,0,0,0]),Buffer.from('WEBPVP8L','latin1'),Buffer.from([10,0,0,0,0x2f,0x01,0x40,0x00,0x10,0,0,0,0,0])])
 const vp8x=Buffer.concat([Buffer.from('RIFF','latin1'),Buffer.from([30,0,0,0]),Buffer.from('WEBPVP8X','latin1'),Buffer.from([10,0,0,0,0x10,0,0,0,1,0,0,1,0,0]),Buffer.from('ALPH','latin1'),Buffer.from([0,0,0,0])])
 for(const [mime,bytes] of [['image/png',png],['image/jpeg',jpeg],['image/gif',gif],['image/webp',vp8l],['image/webp',vp8x]] as const){
  const embedded=embedManifest(bytes,mime,manifest)!
  expect(embedded.length).toBeGreaterThan(bytes.length)
  const back=extractManifest(embedded,mime)!
  expect(back.manifest).toEqual(manifest)
  expect(back.original.equals(bytes)).toBe(true)
  expect(extractManifest(bytes,mime)).toBeUndefined()
  expect(parseImageDimensions(embedded,mime)).toEqual(parseImageDimensions(bytes,mime))
 }
 const alpha=embedManifest(vp8l,'image/webp',manifest)!
 expect(alpha.toString('latin1',12,16)).toBe('VP8X')
 expect(alpha[20]&0x10).toBe(0x10)
 const opaque=Buffer.from(vp8l);opaque[24]=0
 expect(embedManifest(opaque,'image/webp',manifest)![20]&0x10).toBe(0)
 expect(embedManifest(Buffer.from('nope'),'image/png',manifest)).toBeUndefined()
})

test.skipIf(!ffmpeg)('embedded carriers still decode with ffmpeg in every format',async()=>{
 dir=mkdtempSync(join(tmpdir(),'tern-media-decode-'))
 const manifest:MediaManifest={v:1,kind:'image',path:join(dir,'x.png'),name:'x.png'}
 for(const ext of ['png','jpg','gif','webp']){
  const src=join(dir,'src.'+ext)
  await runMediaTool('ffmpeg',['-f','lavfi','-i','testsrc=size=64x48','-frames:v','1',src])
  const bytes=readFileSync(src),mime=sniffImage(bytes)!
  const out=join(dir,'embedded.'+ext)
  writeFileSync(out,embedManifest(bytes,mime,manifest)!)
  const probe=JSON.parse((await runMediaTool('ffprobe',['-v','error','-show_entries','stream=width,height','-of','json',out])).toString())
  expect(probe.streams[0]).toMatchObject({width:64,height:48})
 }
})

test('waveform carriers are valid PNGs and peaks normalize like omp',()=>{
 const samples=new Int16Array(4000).map((_,i)=>Math.round(Math.sin(i/5)*30000*(i/4000)))
 const peaks=peaksOf(samples)!
 expect(peaks).toHaveLength(32)
 expect(Math.max(...peaks)).toBe(1)
 expect(peaks[0]).toBeLessThan(peaks[31])
 expect(peaksOf(new Int16Array(100))).toEqual(Array.from({length:32},()=>0))
 const png=waveformPng(peaks)
 expect(sniffImage(png)).toBe('image/png')
 expect(parseImageDimensions(png,'image/png')).toEqual({width:192,height:64})
})

test('synthetic paste events and replies follow the OSC 5522 read handshake',()=>{
 const pw=Buffer.from('tag').toString('base64')
 expect(pasteEvent(pw,'image/png')).toBe(`\x1b]5522;type=read:status=OK:pw=${pw}\x1b\\\x1b]5522;type=read:status=DATA:mime=Lg==:pw=${pw};aW1hZ2UvcG5n\x1b\\\x1b]5522;type=read:status=DONE:pw=${pw}\x1b\\`)
 const bytes=Buffer.alloc(7000,3)
 const reply=pasteReply('image/png',bytes,'r1')
 expect(reply.startsWith('\x1b]5522;type=read:status=OK:id=r1\x1b\\')).toBe(true)
 expect(reply.endsWith('\x1b]5522;type=read:status=DONE:id=r1\x1b\\')).toBe(true)
 const data=[...reply.matchAll(/status=DATA:id=r1:mime=aW1hZ2UvcG5n;([A-Za-z0-9+/=]+)/g)].map(m=>Buffer.from(m[1],'base64'))
 expect(data).toHaveLength(3)
 expect(Buffer.concat(data).equals(bytes)).toBe(true)
})

test('images carry a manifest only with a gateway, and audio/video need one',async()=>{
 const {files}=fixture()
 const image=await prepareMedia(files.png,'image',{gateway:true})
 expect(image.chip).toEqual({kind:'image',name:'shot.png',meta:'3×2',path:files.png})
 expect(extractManifest(image.bytes,image.mime)?.manifest).toMatchObject({kind:'image',path:files.png,name:'shot.png',width:3,height:2})
 const plain=await prepareMedia(files.png,'image',{gateway:false})
 expect(plain.bytes.equals(readFileSync(files.png))).toBe(true)
 await expect(prepareMedia(files.mp3,'audio',{gateway:false})).rejects.toThrow('gateway')
 await expect(prepareMedia(files.mp4,'video',{gateway:false})).rejects.toThrow('gateway')
 writeFileSync(files.png,'not an image')
 await expect(prepareMedia(files.png,'image',{gateway:true})).rejects.toThrow('not a supported image')
})

test.skipIf(!ffmpeg)('real media: omp contact sheet, audio-only video routing, waveform audio and oversized image downscale',async()=>{
 const {media}=fixture()
 const mp4=join(media,'clip one.mp4'),voice=join(media,'voice.webm'),flac=join(media,'tone.flac'),big=join(media,'big.png'),wavFile=join(media,'tone.wav')
 await runMediaTool('ffmpeg',['-f','lavfi','-i','testsrc=duration=3:size=640x360:rate=10','-f','lavfi','-i','sine=duration=3','-shortest','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',mp4])
 await runMediaTool('ffmpeg',['-f','lavfi','-i','sine=duration=1','-c:a','libopus',voice])
 await runMediaTool('ffmpeg',['-f','lavfi','-i','sine=duration=1','-c:a','flac',flac])
 await runMediaTool('ffmpeg',['-f','lavfi','-i','testsrc=size=4200x300','-frames:v','1',big])
 writeFileSync(wavFile,wav())
 const video=await prepareMedia(mp4,'video',{gateway:true})
 expect(video.mime).toBe('image/png')
 expect(parseImageDimensions(video.bytes,'image/png')).toEqual({width:960,height:360})
 expect(video.chip).toEqual({kind:'video',name:'clip one.mp4',meta:'3s · 640×360'})
 expect(extractManifest(video.bytes,'image/png')?.manifest).toMatchObject({kind:'video',path:mp4,mime:'video/mp4',width:640,height:360,videoCodec:'h264',audioCodec:'aac'})
 const audioOnly=await prepareMedia(voice,'video',{gateway:true})
 expect(audioOnly.chip.kind).toBe('audio')
 expect(extractManifest(audioOnly.bytes,'image/png')?.manifest).toMatchObject({kind:'audio',mime:'audio/webm',audioCodec:'opus'})
 const audio=await prepareMedia(flac,'audio',{gateway:true})
 expect(audio.chip).toEqual({kind:'audio',name:'tone.flac',meta:'1s · FLAC'})
 expect(parseImageDimensions(audio.bytes,'image/png')).toEqual({width:192,height:64})
 expect((await prepareMedia(wavFile,'audio',{gateway:true})).chip.meta).toBe('0s · WAV')
 const fitted=await prepareMedia(big,'image',{gateway:true})
 const size=parseImageDimensions(fitted.bytes,fitted.mime)!
 expect(Math.max(size.width,size.height)).toBeLessThanOrEqual(4096)
 expect(fitted.chip.meta).toBe('4200×300')
})
test('large file images pack after manifest and forward a carrier while expecting the original image',async()=>{
 const {media}=fixture()
 const gif=join(media,'shot.gif')
 writeFileSync(gif,largeGif())
 const relay=relayPack()
 const {drop,writes,warnings,captures,expects,packed,event,sent}=clipboard(undefined,{pack:relay.pack})
 try{
  expect(drop.paste(quote(gif))).toBe('')
  expect(drop.keys('\r')).toBe('')
  await event
  drop.childRead(drop.localRead+':id=r9')
  await sent
  const prepared=await prepareMedia(gif,'image',{gateway:true})
  const original=imageBlob(prepared.bytes,prepared.mime)!
  expect(packed).toHaveLength(1)
  expect(packed[0].id).toBe(original.id)
  expect(Buffer.from(packed[0].bytes).equals(original.bytes)).toBe(true)
  expect(packed[0].mime).toBe('image/gif')
  expect(relay.carriers).toHaveLength(1)
  const carrier=relay.carriers[0]
  const data=replyData(writes[1])
  expect(data.equals(carrier.bytes)).toBe(true)
  expect(sniffImage(data)).toBe('image/png')
  expect(data.length).toBeLessThan(MAX_BLOB_BYTES)
  expect(writes[0]).toContain(';'+Buffer.from('image/gif').toString('base64'))
  expect(writes[1]).toContain('status=DATA:id=r9:mime='+Buffer.from('image/gif').toString('base64')+';')
  expect(expects).toHaveLength(1)
  expect(expects[0].image.id).toBe(original.id)
  expect(expects[0].chip).toEqual({kind:'image',name:'shot.gif',meta:'2×2',path:gif})
  expect(expects[0].wireMime).toBe('image/png')
  expect(extractManifest(expects[0].image.bytes,'image/gif')?.manifest).toMatchObject({kind:'image',path:gif,name:'shot.gif',width:2,height:2,mime:'image/gif'})
  expect(captures).toEqual([])
  expect(warnings).toEqual([])
 }finally{drop.reset()}
})

test('small file images still transfer unchanged and expect their chip when pack declines them',async()=>{
 const {files}=fixture()
 const relay=relayPack()
 const {drop,writes,expects,packed,event,sent}=clipboard(undefined,{pack:relay.pack})
 try{
  expect(drop.paste(quote(files.png))).toBe('')
  expect(drop.keys('\r')).toBe('')
  await event
  drop.childRead(drop.localRead)
  await sent
  const prepared=await prepareMedia(files.png,'image',{gateway:true})
  expect(packed).toHaveLength(1)
  expect(relay.carriers).toEqual([])
  expect(replyData(writes[1]).equals(prepared.bytes)).toBe(true)
  expect(expects).toHaveLength(1)
  expect(Buffer.from(expects[0].image.bytes).equals(prepared.bytes)).toBe(true)
  expect(expects[0].chip).toEqual({kind:'image',name:'shot.png',meta:'3×2',path:files.png})
  expect(expects[0].wireMime).toBeUndefined()
 }finally{drop.reset()}
})

test('file images are not packed when the child never reads and the transfer is reset',async()=>{
 const {media}=fixture()
 const gif=join(media,'shot.gif')
 writeFileSync(gif,largeGif())
 const relay=relayPack()
 const {drop,warnings,expects,packed,event}=clipboard(undefined,{pack:relay.pack})
 try{
  expect(drop.paste(quote(gif))).toBe('')
  await event
  expect(packed).toEqual([])
  expect(relay.carriers).toEqual([])
  expect(expects).toEqual([])
  drop.reset()
  expect(packed).toEqual([])
  expect(relay.carriers).toEqual([])
  expect(expects).toEqual([])
  expect(warnings).toEqual([])
 }finally{drop.reset()}
})

test('raw non-PNG clipboard replies keep the requested wire mime for a PNG carrier and expect the full original',()=>{
 const gif=largeGif()
 const relay=relayPack()
 const {drop,writes,warnings,captures,expects,packed,forward}=clipboard(undefined,{pack:relay.pack})
 try{
  const wire=pasteReply('image/gif',gif,'r7')
  const reply=forward(wire)
  expect(reply.startsWith(packet('OK:id=r7'))).toBe(true)
  expect(reply.endsWith(packet('DONE:id=r7'))).toBe(true)
  expect(reply).not.toBe(wire)
  const data=replyData(reply)
  expect(sniffImage(data)).toBe('image/png')
  expect(data.length).toBeLessThan(MAX_BLOB_BYTES)
  expect(relay.carriers).toHaveLength(1)
  expect(data.equals(relay.carriers[0].bytes)).toBe(true)
  expect(reply).toContain('status=DATA:id=r7:mime='+Buffer.from('image/gif').toString('base64')+';')
  expect(packed).toHaveLength(1)
  expect(packed[0].mime).toBe('image/gif')
  expect(Buffer.from(packed[0].bytes).equals(gif)).toBe(true)
  expect(expects).toHaveLength(1)
  expect(expects[0].image.mime).toBe('image/gif')
  expect(Buffer.from(expects[0].image.bytes).equals(gif)).toBe(true)
  expect(expects[0].chip).toBeUndefined()
  expect(expects[0].wireMime).toBe('image/png')
  expect(captures).toEqual(['type=read:status=ERROR'])
  expect(writes).toEqual([])
  expect(warnings).toEqual([])
 }finally{drop.reset()}
})

test('small raw clipboard images stay byte-identical when pack declines them',()=>{
 const relay=relayPack()
 const {drop,warnings,captures,expects,packed,forward}=clipboard(undefined,{pack:relay.pack})
 try{
  const png=encodePng(new Uint8Array(4).fill(3),1,1)
  const wire=pasteReply('image/png',png,'r3')
  expect(forward(wire)).toBe(wire)
  expect(packed).toHaveLength(1)
  expect(Buffer.from(packed[0].bytes).equals(png)).toBe(true)
  expect(relay.carriers).toEqual([])
  expect(expects).toHaveLength(1)
  expect(Buffer.from(expects[0].image.bytes).equals(png)).toBe(true)
  expect(expects[0].chip).toBeUndefined()
  expect(expects[0].wireMime).toBe('image/png')
  expect(captures).toEqual(['type=read:status=ERROR'])
  expect(warnings).toEqual([])
 }finally{drop.reset()}
})

test.skipIf(!ffmpeg)('resized raw clipboard images pack the fitted image and forward only the carrier',async()=>{
 const relay=relayPack(1)
 const {drop,writes,warnings,captures,expects,packed,forward,sent}=clipboard(undefined,{pack:relay.pack})
 const wire=pasteReply('image/png',largePng(),'r2')
 const start=packet('OK:id=r2'),done=packet('DONE:id=r2')
 try{
  drop.nativeMedia=true
  expect(forward(wire)).toBe(start)
  expect(drop.keys('draft\r')).toBe('')
  await sent
  expect(writes).toHaveLength(2)
  expect(writes[1]).toBe('draft\r')
  expect(packed).toHaveLength(1)
  expect(packed[0].mime).toBe('image/png')
  expect(parseImageDimensions(packed[0].bytes,'image/png')).toEqual({width:4096,height:32})
  expect(relay.carriers).toHaveLength(1)
  const data=replyData(writes[0])
  expect(data.equals(relay.carriers[0].bytes)).toBe(true)
  expect(sniffImage(data)).toBe('image/png')
  expect(writes[0].endsWith(done)).toBe(true)
  expect(writes[0]).toContain('status=DATA:id=r2:mime='+Buffer.from('image/png').toString('base64')+';')
  expect(expects).toHaveLength(1)
  expect(expects[0].image).toBe(packed[0])
  expect(expects[0].chip).toBeUndefined()
  expect(expects[0].wireMime).toBe('image/png')
  expect(captures).toEqual(['type=read:status=ERROR'])
  expect(warnings).toEqual([])
 }finally{drop.reset()}
},15000)

test.skipIf(!ffmpeg)('display-only dropped screenshots preview the original while packing and pasting the fitted transport image',async()=>{
 const {media}=fixture()
 const path=join(media,'wide.png'),original=widePng()
 writeFileSync(path,original)
 const relay=relayPack(1)
 const {drop,writes,warnings,expects,packed,event,sent}=clipboard(undefined,{pack:relay.pack})
 try{
  expect(drop.paste(quote(path))).toBe('')
  expect(drop.keys('\r')).toBe('')
  await event
  drop.childRead(drop.localRead+':id=r1')
  await sent
  const prepared=await prepareMedia(path,'image',{gateway:true})
  expect(prepared.display).toMatchObject({width:4200,height:100})
  expect(Buffer.from(prepared.display!.bytes).equals(original)).toBe(true)
  expect(packed).toHaveLength(1)
  expect(packed[0].id).toBe(imageBlob(prepared.bytes,prepared.mime)!.id)
  expect(parseImageDimensions(packed[0].bytes,packed[0].mime)!.width).toBeLessThanOrEqual(4096)
  expect(relay.carriers).toHaveLength(1)
  expect(replyData(writes[1]).equals(relay.carriers[0].bytes)).toBe(true)
  expect(expects).toHaveLength(1)
  expect(expects[0].image).toMatchObject({width:4200,height:100})
  expect(Buffer.from(expects[0].image.bytes).equals(original)).toBe(true)
  expect(expects[0].chip).toEqual({kind:'image',name:'wide.png',meta:'4200×100',path})
  expect(expects[0].wireMime).toBe('image/png')
  expect(warnings).toEqual([])
 }finally{drop.reset()}
})

test.skipIf(!ffmpeg)('display-only clipboard screenshots preview the original while the relay original stays fitted',async()=>{
 const relay=relayPack(1)
 const {drop,writes,warnings,expects,packed,forward,sent}=clipboard(undefined,{pack:relay.pack})
 const original=widePng(),wire=pasteReply('image/png',original,'r8')
 try{
  expect(forward(wire)).toBe(packet('OK:id=r8'))
  expect(drop.keys('\r')).toBe('')
  await sent
  expect(writes).toHaveLength(2)
  expect(writes[1]).toBe('\r')
  expect(packed).toHaveLength(1)
  expect(parseImageDimensions(packed[0].bytes,packed[0].mime)!.width).toBeLessThanOrEqual(4096)
  expect(relay.carriers).toHaveLength(1)
  expect(replyData(writes[0]).equals(relay.carriers[0].bytes)).toBe(true)
  expect(expects).toHaveLength(1)
  expect(expects[0].image).toMatchObject({width:4200,height:100})
  expect(Buffer.from(expects[0].image.bytes).equals(original)).toBe(true)
  expect(expects[0].wireMime).toBe('image/png')
  expect(warnings).toEqual([])
 }finally{drop.reset()}
},15000)

test.skipIf(!ffmpeg)('screenshots beyond display limits fall back to the fitted transport preview',async()=>{
 const relay=relayPack(1)
 const {drop,warnings,expects,packed,forward,sent}=clipboard(undefined,{pack:relay.pack})
 const original=widePng(16385,10),wire=pasteReply('image/png',original,'r9')
 try{
  expect(forward(wire)).toBe(packet('OK:id=r9'))
  expect(drop.keys('\r')).toBe('')
  await sent
  expect(packed).toHaveLength(1)
  expect(parseImageDimensions(packed[0].bytes,packed[0].mime)!.width).toBeLessThanOrEqual(4096)
  expect(expects).toHaveLength(1)
  expect(expects[0].image).toBe(packed[0])
  expect(expects[0].image.width).toBeLessThanOrEqual(4096)
  expect(warnings).toEqual([])
 }finally{drop.reset()}
},15000)

test('mixed file drops pack only images and leave audio attachments untouched',async()=>{
 const {files,media}=fixture()
 const gif=join(media,'shot.gif')
 writeFileSync(gif,largeGif())
 const relay=relayPack()
 const writes:string[]=[],expects:{image:ImageBlob;chip?:MediaChip;wireMime?:string}[]=[],packed:ImageBlob[]=[],captures:string[]=[],warnings:string[]=[]
 const first=Promise.withResolvers<void>(),second=Promise.withResolvers<void>()
 const drop=new ComposerMediaDrop({
  writeChild(data){writes.push(data);if(writes.length===1)first.resolve();if(writes.length===3)second.resolve()},
  capture(body){captures.push(body)},
  expect(image,chip,wireMime){expects.push({image,chip,wireMime})},
  pack(image){packed.push(image);return relay.pack(image)},
  toast(text){warnings.push(text)},gateway:()=>true,cwd:()=>dir,
 })
 try{
  expect(drop.paste(quote(gif)+' '+quote(files.mp3))).toBe('')
  await first.promise
  drop.childRead(drop.localRead+':id=i1')
  await second.promise
  drop.childRead(drop.localRead+':id=a1')
  const image=await prepareMedia(gif,'image',{gateway:true})
  const audio=await prepareMedia(files.mp3,'audio',{gateway:true})
  expect(packed).toHaveLength(1)
  expect(packed[0].mime).toBe('image/gif')
  expect(Buffer.from(packed[0].bytes).equals(image.bytes)).toBe(true)
  expect(relay.carriers).toHaveLength(1)
  expect(writes[0]).toContain(';'+Buffer.from('image/gif').toString('base64'))
  expect(writes[1]).toContain('status=DATA:id=i1:mime='+Buffer.from('image/gif').toString('base64')+';')
  expect(replyData(writes[1]).equals(relay.carriers[0].bytes)).toBe(true)
  expect(sniffImage(replyData(writes[1]))).toBe('image/png')
  expect(replyData(writes[3]).equals(audio.bytes)).toBe(true)
  expect(writes[2]).toContain(';'+Buffer.from(audio.mime).toString('base64'))
  expect(expects).toHaveLength(2)
  expect(Buffer.from(expects[0].image.bytes).equals(image.bytes)).toBe(true)
  expect(expects[0].chip).toEqual({kind:'image',name:'shot.gif',meta:'2×2',path:gif})
  expect(expects[0].wireMime).toBe('image/png')
  expect(Buffer.from(expects[1].image.bytes).equals(audio.bytes)).toBe(true)
  expect(expects[1].chip?.kind).toBe('audio')
  expect(expects[1].wireMime).toBeUndefined()
  expect(captures).toEqual([])
  expect(warnings).toEqual([])
 }finally{drop.reset()}
})
