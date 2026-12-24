import {afterEach,expect,test} from 'bun:test'
import {mkdirSync,mkdtempSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {emojiGuidance,expandEmojiMarkdown,loadEmojiPack} from '../src/emoji-pack'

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

test('unset, missing, empty and invalid packs provide no guidance or expansion',()=>{
 const dir=tempDir()
 manifest(dir,{oops:{file:'missing.webp'},invalid:null})
 for(const path of ['',join(dir,'missing'),dir]){
  const pack=loadEmojiPack(path)
  expect(pack).toBeUndefined()
  expect(emojiGuidance(pack)).toBe('')
  expect(expandEmojiMarkdown('yes :oops:',pack)).toBe('yes :oops:')
 }
})

test('manifest entries and aliases resolve to escaped absolute paths, with fallback for unclaimed images',()=>{
 const dir=tempDir()
 const path=join(dir,"Spicy & 'sweet'.PNG")
 writeFileSync(path,'')
 writeFileSync(join(dir,'renamed.jpg'),'')
 for(const file of ['Mood.webp','high-five.svg','oh_yeah.gif','42.jpeg','bad name.png','no.txt','x.gif'])writeFileSync(join(dir,file),'')
 manifest(dir,{
  gigachad:{file:"Spicy & 'sweet'.PNG",aliases:['win','a','no way','FOO','mood',null],meaning:'looks good'},
  happy:{file:'renamed.jpg'},
 })
 const pack=loadEmojiPack(dir)!
 expect([...pack.keys()].sort()).toEqual(['42','gigachad','happy','high-five','mood','oh_yeah','win'])
 const src=path.replaceAll('\\','/').replaceAll('&','&amp;').replaceAll("'",'&#39;')
 const tag=(name:string)=>'<img src="'+src+'" width="20" height="20" alt=":'+name+':">'
 expect(expandEmojiMarkdown('(:win:) :gigachad:!',pack)).toBe('('+tag('win')+') '+tag('gigachad')+'!')
 expect(expandEmojiMarkdown(':mood:',pack)).toContain('/Mood.webp"')
 expect(emojiGuidance(pack)).not.toContain(':win:')
})

test('only existing image files beneath the real pack directory are accepted',()=>{
 const root=tempDir(),dir=join(root,'pack'),outside=join(root,'outside')
 mkdirSync(dir)
 mkdirSync(outside)
 mkdirSync(join(dir,'nested'))
 mkdirSync(join(dir,'folder.jpg'))
 writeFileSync(join(dir,'nested','ok.png'),'')
 writeFileSync(join(outside,'escape.png'),'')
 writeFileSync(join(dir,'note.txt'),'')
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
 writeFileSync(outside,'')
 try{symlinkSync(outside,join(dir,'smile.png'),'file')}
 catch(error){
  if(['EPERM','EACCES','ENOTSUP'].includes((error as NodeJS.ErrnoException).code??''))return
  throw error
 }
 manifest(dir,{happy:{file:'smile.png',aliases:['joy']}})
 expect(loadEmojiPack(dir)).toBeUndefined()
})

test('Tern query splitting and one percent decode preserve the exact validated filename',()=>{
 const dir=tempDir()
 const file='%2e%2e%2f100%#win'+(process.platform==='win32'?'':'?')+'.png'
 writeFileSync(join(dir,file),'')
 manifest(dir,{win:{file}})
 const pack=loadEmojiPack(dir)!
 const tag=expandEmojiMarkdown(':win:',pack)
 const src=tag.match(/src="([^"]+)"/)![1]
 expect(src).toContain('%252e%252e%252f100%25%23win')
 if(process.platform!=='win32')expect(src).toContain('%3F')
 expect(decodeURIComponent(src.split(/[?#]/)[0])).toBe(pack.get('win')!.path.replaceAll('\\','/'))
})

test('malformed or absent manifests leave file discovery and bounded guidance intact',()=>{
 const dir=tempDir()
 for(let i=0;i<40;i++)writeFileSync(join(dir,'mood'+i+'.gif'),'')
 expect(loadEmojiPack(dir)?.size).toBe(40)
 writeFileSync(join(dir,'emojis.json'),'{')
 expect(loadEmojiPack(dir)?.size).toBe(40)
 manifest(dir,{happy:{file:'mood0.gif',meaning:'  yes\n\tplease  '},wow:{file:'mood1.gif',meaning:'x'.repeat(120)}})
 const guidance=emojiGuidance(loadEmojiPack(dir))
 expect(guidance).toStartWith('Custom chat emojis (use sparingly in prose when the vibe fits): :happy: (yes please), :wow: ('+'x'.repeat(79)+'…)')
 expect(guidance.match(/:\w+:/g)).toHaveLength(32)
 expect(guidance).not.toMatch(/[\r\n]/)
})

test('only standalone shortcodes in prose expand across Markdown and HTML boundaries',()=>{
 const dir=tempDir()
 for(const name of ['win','vec','30','bb'])writeFileSync(join(dir,name+'.png'),'')
 const pack=loadEmojiPack(dir)
 const protectedText=[
  'std::vec std::vec: ::win: :win:: a:b:c a:bb:c 12:30:00 12:30: :30:00 中文:win: :win:β \\:win: :unknown:',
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

test('inline code stops at paragraph breaks and quoted link titles keep closing parentheses',()=>{
 const dir=tempDir()
 writeFileSync(join(dir,'win.png'),'')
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
 writeFileSync(join(dir,'win.png'),'')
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
