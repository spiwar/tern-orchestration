import {afterEach,expect,test} from 'bun:test'
import {mkdirSync,mkdtempSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {expandEmojiMarkdown,loadEmojiPack as loadPack} from '../src/emoji-pack'
import {fixtureTemplate,markdownEmoji,withLauncher,withTemplate} from './helpers/emoji-template'

const loadEmojiPack=(dir:string)=>withLauncher(undefined,()=>loadPack(dir))

const dirs:string[]=[]
function tempDir(){
 const dir=mkdtempSync(join(tmpdir(),'tern-emojis-'))
 dirs.push(dir)
 return dir
}
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})

function manifest(dir:string,entries:object){
 writeFileSync(join(dir,'emojis.json'),JSON.stringify(entries))
}

test('unset, missing, empty and invalid packs provide no expansion',()=>{
 const dir=tempDir()
 manifest(dir,{oops:{file:'missing.webp'},invalid:null})
 for(const path of ['',join(dir,'missing'),dir]){
  const pack=loadEmojiPack(path)
  expect(pack).toBeUndefined()
  expect(expandEmojiMarkdown('yes :oops:',pack)).toBe('yes :oops:')
 }
})

const bytes=Buffer.from('89504e470d0a1a0a','hex')
const samples:Record<string,Buffer>={
 png:bytes,
 jpeg:Buffer.from([255,216,255]),
 webp:Buffer.from('RIFF\x04\0\0\0WEBP'),
 gif:Buffer.from('GIF89a'),
 'svg+xml':Buffer.from('  <svg/>'),
 avif:Buffer.from('\0\0\0\x14ftypmif1\0\0\0\0avif'),
 heif:Buffer.from('\0\0\0\x10ftypmif1\0\0\0\0'),
 heic:Buffer.from('\0\0\0\x10ftypheic\0\0\0\0'),
}
function tag(name:string,type:string,data=samples[type]){
 return `<img src="data:image/${type};base64,${data.toString('base64')}" width="20" height="20" alt=":${name}:">`
}

test('launcher template is read once per pack, preserving aliases, MIME and Markdown exclusions',()=>{
 const dir=tempDir(),plugin=tempDir()
 manifest(dir,{win:{file:'win.png',aliases:['yay']}})
 writeFileSync(join(dir,'win.png'),samples.webp)
 writeFileSync(join(dir,'fake.png'),'not an image')
 const pack=withTemplate(plugin,()=>loadPack(dir))
 rmSync(join(plugin,'emoji-image.json'))
 const raw='`:win:` [link](https://example.org/:win:) :fake:'
 expect(expandEmojiMarkdown(raw+' :yay:',pack)).toBe(raw+' '+markdownEmoji(samples.webp,'webp',':yay:'))
 expect(expandEmojiMarkdown(':win:',pack)).toBe(markdownEmoji(samples.webp,'webp',':win:'))
})

test('missing, relative, malformed, unsafe or oversized templates retain legacy HTML',()=>{
 const dir=tempDir(),plugin=tempDir()
 writeFileSync(join(dir,'win.png'),bytes)
 const legacy=(launcher:string)=>expect(withLauncher(launcher,()=>expandEmojiMarkdown(':win:',loadPack(dir)))).toBe(tag('win','png'))
 const launcher=join(plugin,'launch.ts')
 legacy(launcher)
 for(const data of ['{','{}',JSON.stringify(fixtureTemplate)+' '.repeat(4096),...[
  fixtureTemplate.replace('{token}','token'),fixtureTemplate.replace('{src}','{src}{src}'),
  fixtureTemplate.replace('{src}','{src} title'),fixtureTemplate.replace('{src}','{src})[link](x'),
  fixtureTemplate.replace('svg+xml','html'),fixtureTemplate.replace('%3Cimage','%3Cscript'),
 ].map(value=>JSON.stringify(value))]){
  writeFileSync(join(plugin,'emoji-image.json'),data)
  legacy(launcher)
 }
 withTemplate(plugin,()=>legacy('relative/launch.ts'))
})

test('manifest names, aliases and discovered images embed the original bytes with the matching MIME type',()=>{
 const dir=tempDir()
 const path=join(dir,"Spicy & 'sweet'.PNG")
 writeFileSync(path,bytes)
 writeFileSync(join(dir,'renamed.jpg'),samples.jpeg)
 writeFileSync(join(dir,'Mood.webp'),samples.webp)
 writeFileSync(join(dir,'high-five.svg'),samples['svg+xml'])
 writeFileSync(join(dir,'oh_yeah.gif'),samples.gif)
 writeFileSync(join(dir,'42.jpeg'),samples.jpeg)
 for(const file of ['bad name.png','no.txt','x.gif'])writeFileSync(join(dir,file),bytes)
 manifest(dir,{
  gigachad:{file:"Spicy & 'sweet'.PNG",aliases:['win','a','no way','FOO','mood',null],meaning:'looks good'},
  happy:{file:'renamed.jpg'},
 })
 const pack=loadEmojiPack(dir)!
 expect([...pack.keys()].sort()).toEqual(['42','gigachad','happy','high-five','mood','oh_yeah','win'])
 expect(expandEmojiMarkdown('(:win:) :gigachad:!',pack)).toBe('('+tag('win','png')+') '+tag('gigachad','png')+'!')
 for(const [code,type] of Object.entries({happy:'jpeg','42':'jpeg',mood:'webp','high-five':'svg+xml',oh_yeah:'gif'})){
  expect(expandEmojiMarkdown(`:${code}:`,pack)).toBe(tag(code,type))
 }
})

test('recognized signatures select the MIME type independently of the image extension',()=>{
 const dir=tempDir()
 const cases:[string,string,Buffer][]=[
  ['renamed.png','jpeg',samples.jpeg],['retro.gif','gif',Buffer.from('GIF87a')],
  ['vector.svg','svg+xml',Buffer.from('\ufeff  <?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>')],
  ['still.avif','avif',samples.avif],['photo.heif','heif',samples.heif],['snap.heic','heic',samples.heic],
 ]
 for(const [file,,data] of cases)writeFileSync(join(dir,file),data)
 const pack=loadEmojiPack(dir)
 for(const [file,type,data] of cases){
  const name=file.split('.')[0]
  expect(expandEmojiMarkdown(':'+name+':',pack)).toBe(tag(name,type,data))
 }
})

test('SVG detection checks the root element after declarations and comments',()=>{
 const dir=tempDir()
 const badge=Buffer.from('<!-- badge --><svg xmlns="http://www.w3.org/2000/svg"></svg>')
 const icon=Buffer.from('\ufeff  <?xml version="1.0"?>\n<!-- icon -->\n<!DOCTYPE svg [<!ENTITY name "badge">]>\n<!-- label --><SVG/>')
 writeFileSync(join(dir,'badge.svg'),badge)
 writeFileSync(join(dir,'icon.svg'),icon)
 writeFileSync(join(dir,'nested.svg'),'<?xml version="1.0"?><html><svg/></html>')
 writeFileSync(join(dir,'comment.svg'),'<?xml version="1.0"?><!-- <svg/> --><html/>')
 writeFileSync(join(dir,'unfinished.svg'),'<!-- <svg/>')
 const pack=loadEmojiPack(dir)
 expect(expandEmojiMarkdown(':nested: :comment: :unfinished:',pack)).toBe(':nested: :comment: :unfinished:')
 expect(expandEmojiMarkdown(':badge:',pack)).toBe(tag('badge','svg+xml',badge))
 expect(expandEmojiMarkdown(':icon:',pack)).toBe(tag('icon','svg+xml',icon))
})

test('spoofed image extensions, short signatures and unrelated file types stay literal',()=>{
 const dir=tempDir()
 for(const [file,data] of Object.entries({
  'fake.png':'not an image','fakeweb.webp':'arbitrary text','short.png':'\x89PNG','wave.webp':'RIFF....WAVE',
  'bad.svg':'<svgscript/>','wrong.svg':'<html><svg/></html>','movie.avif':'\0\0\0\x10ftypisom\0\0\0\0',
  'broken.heif':'\0\0\0\x20ftypheic',
 }))writeFileSync(join(dir,file),Buffer.from(data,'latin1'))
 manifest(dir,{fake:{file:'fake.png',aliases:['alias']}})
 const text=':fake: :alias: :fakeweb: :short: :wave: :bad: :wrong: :movie: :broken:'
 expect(expandEmojiMarkdown(text,loadEmojiPack(dir))).toBe(text)
})

test('only existing image files beneath the real pack directory are accepted',()=>{
 const root=tempDir(),dir=join(root,'pack'),outside=join(root,'outside')
 mkdirSync(dir)
 mkdirSync(outside)
 mkdirSync(join(dir,'nested'))
 mkdirSync(join(dir,'folder.jpg'))
 writeFileSync(join(dir,'nested','ok.png'),bytes)
 writeFileSync(join(outside,'escape.png'),bytes)
 writeFileSync(join(dir,'note.txt'),bytes)
 symlinkSync(outside,join(dir,'redirect'),process.platform==='win32'?'junction':'dir')
 manifest(dir,{
  valid:{file:'nested/ok.png'},
  via_link:{file:'redirect/escape.png'},
  absolute:{file:join(outside,'escape.png')},
  traversal:{file:'../outside/escape.png'},
  backwards:{file:'..\\outside\\escape.png'},
  parent:{file:'nested/../nested/ok.png'},
  missing:{file:'missing.jpg'},
  invalid:{file:'note.txt'},
  UPPER:{file:'nested/ok.png'},
 })
 expect([...loadEmojiPack(dir)!.keys()]).toEqual(['valid'])
 const linked=join(root,'linked')
 symlinkSync(dir,linked,process.platform==='win32'?'junction':'dir')
 expect([...loadEmojiPack(linked)!.keys()]).toEqual(['valid'])
})

test('an image symlink cannot escape via manifest or fallback discovery',()=>{
 const root=tempDir(),dir=join(root,'pack')
 mkdirSync(dir)
 const outside=join(root,'outside.png')
 writeFileSync(outside,bytes)
 try{symlinkSync(outside,join(dir,'smile.png'),'file')}
 catch(error){
  if(['EPERM','EACCES','ENOTSUP'].includes((error as NodeJS.ErrnoException).code??''))return
  throw error
 }
 manifest(dir,{happy:{file:'smile.png',aliases:['joy']}})
 expect(loadEmojiPack(dir)).toBeUndefined()
})

test('a directory redirected outside the pack after discovery cannot supply image bytes',()=>{
 const dir=tempDir(),outside=tempDir(),nested=join(dir,'nested')
 mkdirSync(nested)
 writeFileSync(join(nested,'win.png'),bytes)
 writeFileSync(join(outside,'win.png'),Buffer.concat([bytes,Buffer.from('private')]))
 manifest(dir,{win:{file:'nested/win.png'}})
 const pack=loadEmojiPack(dir)!
 expect(pack.has('win')).toBe(true)
 rmSync(nested,{recursive:true})
 symlinkSync(outside,nested,process.platform==='win32'?'junction':'dir')
 expect(expandEmojiMarkdown(':win:',pack)).toBe(':win:')
})

test('odd filenames stay local and cached bytes survive deletion',()=>{
 const dir=tempDir()
 const file='勝利 %2e%2e%2f100%#win'+(process.platform==='win32'?'':'?')+'.png'
 writeFileSync(join(dir,file),bytes)
 manifest(dir,{win:{file}})
 const pack=loadEmojiPack(dir)!
 expect(expandEmojiMarkdown(':win:',pack)).toBe(tag('win','png'))
 rmSync(join(dir,file))
 expect(expandEmojiMarkdown(':win:',pack)).toBe(tag('win','png'))
})

test('empty, deleted and oversized images stay literal; 512 KiB is inclusive',()=>{
 const dir=tempDir(),max=Buffer.alloc(512*1024,255)
 samples.webp.copy(max)
 writeFileSync(join(dir,'empty.png'),'')
 writeFileSync(join(dir,'gone.gif'),samples.gif)
 writeFileSync(join(dir,'large.jpg'),Buffer.concat([samples.jpeg,max]))
 writeFileSync(join(dir,'limit.webp'),max)
 const pack=loadEmojiPack(dir)!
 rmSync(join(dir,'gone.gif'))
 expect(expandEmojiMarkdown(':empty: :gone: :large: :limit:',pack)).toBe(':empty: :gone: :large: '+tag('limit','webp',max))
})

test('each repeated tag counts against the 1 MiB expansion budget, reset per message',()=>{
 const dir=tempDir(),data=Buffer.alloc(192*1024-3,42)
 bytes.copy(data)
 writeFileSync(join(dir,'win.png'),data)
 const pack=loadEmojiPack(dir)!,image=tag('win','png',data)
 expect(expandEmojiMarkdown(':win: :win: :win: :win:',pack)).toBe((image+' ').repeat(3)+':win:')
 expect(expandEmojiMarkdown(':win:',pack)).toBe(image)
})

test('malformed or absent manifests leave file discovery intact',()=>{
 const dir=tempDir()
 for(let i=0;i<40;i++)writeFileSync(join(dir,'mood'+i+'.gif'),samples.gif)
 expect(loadEmojiPack(dir)?.size).toBe(40)
 writeFileSync(join(dir,'emojis.json'),'{')
 expect(loadEmojiPack(dir)?.size).toBe(40)
})

test('only standalone shortcodes in prose expand across Markdown and HTML boundaries',()=>{
 const dir=tempDir()
 for(const name of ['win','vec','30','bb'])writeFileSync(join(dir,name+'.png'),bytes)
 const pack=loadEmojiPack(dir)
 const protectedText=[
  'std::vec std::vec: ::win: :win::identifier a:b:c a:bb:c 12:30:00 12:30: :30:00 中文:win: :win:β \\:win: :unknown:',
  'http:// https://site/path/:win:/img?q=:win: http://site/#:win: <https://site/:win:>',
  '[a](folder/(nested)/:win: "title :win:") ![alt](img/:win:)',
  '<span title="> :win:" data-code=\':win:\'></span> <!-- :win: -->',
  '`:win:` and ``nested ` :win:``',
  '````js\n:win:\n```\n:win:\n````',
  '  ~~~text\r\n:win:\r\n  ~~~',
  '> ```\n> :win:\n> ```',
 ].join('\n')
 expect(expandEmojiMarkdown(protectedText,pack)).toBe(protectedText)
 const tag=expandEmojiMarkdown(':win:',pack)
 expect(tag).toStartWith('<img ')
 expect(expandEmojiMarkdown(':win:\n'+protectedText+'\n**:win:**',pack)).toBe(tag+'\n'+protectedText+'\n**'+tag+'**')
 expect(expandEmojiMarkdown('~~~\n:win:',pack)).toBe('~~~\n:win:')
})

test('a sentence colon after a shortcode stays outside the image before whitespace or end of text',()=>{
 const dir=tempDir()
 writeFileSync(join(dir,'win.png'),bytes)
 const pack=loadEmojiPack(dir),image=tag('win','png')
 expect(expandEmojiMarkdown('updated auto permissions :win::\n:win:: next :win:, :win::',pack))
  .toBe(`updated auto permissions ${image}:\n${image}: next ${image}, ${image}:`)
 const literal='::namespace ::win:: :win::: :win::win: :unknown:: \\:win:: https://site/:win:: `:win:: `'
 expect(expandEmojiMarkdown(literal,pack)).toBe(literal)
})

test('inline code stops at paragraph breaks and quoted link titles keep closing parentheses',()=>{
 const dir=tempDir()
 writeFileSync(join(dir,'win.png'),bytes)
 const pack=loadEmojiPack(dir),tag=expandEmojiMarkdown(':win:',pack)
 for(const gap of ['\n\n','\r\n \t\r\n']){
  const prefix='`unfinished :win:'+gap
  expect(expandEmojiMarkdown(prefix+':win:',pack)).toBe(prefix+tag)
 }
 for(const title of ['"a)b :win:"',"'a)b :win:'",'"a\\"b) :win:"']){
  const link='[text](https://example.com '+title+')'
  expect(expandEmojiMarkdown(link+' :win:',pack)).toBe(link+' '+tag)
 }
})

test('list fences ignore indented, short, quoted and mismatched closers and honor list indent',()=>{
 const dir=tempDir()
 writeFileSync(join(dir,'win.png'),bytes)
 const pack=loadEmojiPack(dir),tag=expandEmojiMarkdown(':win:',pack)
 for(const fence of ['````','~~~~'])for(const prefix of ['','- ','  * ','1. ','2) ','  ']){
  const other=fence==='~~~~'?'````':'~~~~'
  const deepIndent=' '.repeat(prefix.length+4)
  const block=[prefix+fence+'ts','  :win:',deepIndent+fence,'  :win:','> '+fence,'  :win:',other,'  :win:',fence.slice(1),'  :win:','   '+fence+fence[0]].join('\n')
  expect(expandEmojiMarkdown(block+'\n:win:',pack)).toBe(block+'\n'+tag)
 }
 const listBlock=['10. ~~~ts','    :win:','    ~~~'].join('\n')
 expect(expandEmojiMarkdown(listBlock+'\n:win:',pack)).toBe(listBlock+'\n'+tag)
 const angleLink='[go]( <foo)/:win:>)'
 expect(expandEmojiMarkdown(angleLink+' :win:',pack)).toBe(angleLink+' '+tag)
})
