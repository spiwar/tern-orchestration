import {afterEach,expect,test} from 'bun:test'
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {homedir,tmpdir} from 'node:os'
import {isAbsolute,join,relative} from 'node:path'
import {pathToFileURL} from 'node:url'
import {ComposerMediaDrop,dropTargets,encodePng,pasteEvent,pasteReply,peaksOf,prepareMedia,sniffImage,uriListTargets,waveformPng} from '../src/composer-media-drop'
import {embedManifest,extractManifest,mediaTool,runMediaTool,type MediaManifest} from '../src/media-attachments'
import {parseImageDimensions} from '../src/read-image-preview'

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
  expect(drop.keys('one\r')).toBe('one')
  drop.paste('./tone.mp3')
  expect(drop.keys('\n')).toBe('')
  await first.promise
  drop.childRead(drop.localRead)
  await second.promise
  expect(writes[1]).toContain('status=DATA:mime='+Buffer.from('image/png').toString('base64'))
  expect(writes[2]).toBe('\r')
  expect(writes[3]).toContain(Buffer.from('text/plain').toString('base64'))
  drop.childRead(drop.localRead)
  await sent.promise
  expect(writes.slice(4)).toEqual([pasteReply('text/plain',Buffer.from('./tone.mp3 ')),'\n'])
 }finally{drop.reset()}
})

test('only submission keys start ordering subsequent input behind an image',()=>{
 const {media}=fixture()
 const drop=new ComposerMediaDrop({writeChild(){},expect(){},toast(){},gateway:()=>false,cwd:()=>media})
 try{
  for(const key of ['\x11','\x1b\r','\x1b\n','\x1b\x11','\x1bOM','\x1b[57414u','\x1b[13::13;5:1;13u','\x1b[113;5u','\x1b[81;69:2u','\x1b[27;5;113~']){
   drop.paste('./shot.png')
   for(const other of ['\x1bOP','\x1b[113u','\x1b[113;1u','\x1b[113;5:3u','\x1b[?1;2c'])expect(drop.keys(other)).toBe(other)
   expect(drop.keys('draft'+key+'next')).toBe('draft')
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
 expect(image.chip).toEqual({kind:'image',name:'shot.png',meta:'3×2'})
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
