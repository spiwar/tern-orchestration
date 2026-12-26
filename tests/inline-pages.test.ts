import {expect,test} from 'bun:test'
import {mkdirSync,mkdtempSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {inlinePages} from '../src/inline-pages'

test('renders standalone iframe between surrounding Markdown with stable child ids',()=>{
 const cwd=process.cwd()
 const text='Before\n<iframe src="https://example.org/demo" title="Compare" height="800"></iframe>\nAfter'
 const first=inlinePages('page',text,cwd,true)
 expect(first).toEqual({id:'page',k:'col',c:[
  {id:'page.md.0',k:'md',p:{text:'Before\n'}},
  {id:'page.web.1',k:'web',p:{url:'https://example.org/demo',title:'Compare',h:800}},
  {id:'page.md.2',k:'md',p:{text:'\nAfter'}},
 ]})
 expect(inlinePages('page',text,cwd,true)).toEqual(first)
 expect(inlinePages('other',text,cwd,true)?.c?.[1].id).toBe('other.web.1')
 expect(inlinePages('page',text,cwd,true,{stream:true})?.c?.map(node=>node.id)).toEqual(['page.md.0','page.md.1','page.md.2'])
})

test('accepts native iframe syntax, case, entities, benign attributes and multiline tags',()=>{
 const cwd=process.cwd()
 const variants=[
  '<IFRAME SRC="https://example.org/upper" TITLE="Upper" HEIGHT="400"></IFRAME>',
  "<iframe src='https://example.org/single' title='Single' height='50%'></iframe>",
  '<iframe src=https://example.org/unquoted title=Unquoted height=300></iframe>',
  '<iframe src="https://example.org/self" title="Self" />',
  '<iframe src="https://example.org/open" title="Open">',
  [
   '<iframe',
   '  src="https://example.org/multi"',
   '  title="Multi"',
   '  width="50%"',
   '  height="30vh"',
   '  loading="lazy"',
   '  frameborder="0"',
   '  allowfullscreen',
   '  data-demo="1"',
   '/>',
  ].join('\n'),
  [
   '<iframe src="https://example.org/close-next" title="Close next">',
   '</iframe>',
  ].join('\n'),
  '<iframe src="https://example.org/?a=1&amp;b=2" title="A &amp; B" width="640" height="240"></iframe>',
 ]
 for(const variant of variants){
  const result=inlinePages('p',variant,cwd,true)
  expect(result?.c?.filter(node=>node.k==='web')).toHaveLength(1)
  expect(JSON.stringify(result)).not.toContain('<iframe')
 }
 const result=inlinePages('p',variants.join('\n'),cwd,true)!
 const pages=result.c!.filter(node=>node.k==='web')
 expect(pages.map(node=>node.p)).toEqual([
  {url:'https://example.org/upper',title:'Upper',h:400},
  {url:'https://example.org/single',title:'Single',h:'50%'},
  {url:'https://example.org/unquoted',title:'Unquoted',h:300},
  {url:'https://example.org/self',title:'Self'},
  {url:'https://example.org/open',title:'Open'},
  {url:'https://example.org/multi',title:'Multi',w:'50%',h:'30vh'},
  {url:'https://example.org/close-next',title:'Close next'},
  {url:'https://example.org/?a=1&b=2',title:'A & B',w:640,h:240},
 ])
})

test('preserves dimensions without clamps and omits unspecified or invalid dimensions',()=>{
 const cwd=process.cwd()
 const page=(attrs:string)=>inlinePages('p',`<iframe src="https://example.org/demo" ${attrs}></iframe>`,cwd,true)?.c?.find(node=>node.k==='web')?.p
 expect(page('')).toEqual({url:'https://example.org/demo'})
 expect(page('height="42"')).toEqual({url:'https://example.org/demo',h:42})
 expect(page('height="800"')).toEqual({url:'https://example.org/demo',h:800})
 expect(page('width="1" height="1"')).toEqual({url:'https://example.org/demo',w:1,h:1})
 expect(page('width="320" height="4000"')).toEqual({url:'https://example.org/demo',w:320,h:4000})
 expect(page('height="0" width="wide"')).toEqual({url:'https://example.org/demo'})
 expect(page('width="50%" height="25%"')).toEqual({url:'https://example.org/demo',w:'50%',h:'25%'})
 expect(page('width="250%" height="150%"')).toEqual({url:'https://example.org/demo',w:'250%',h:'150%'})
 expect(page('width="640" height="360px"')).toEqual({url:'https://example.org/demo',w:640,h:360})
})

test('uses plain text inside standalone iframes as fallback link labels only when untitled',()=>{
 const cwd=process.cwd()
 const linked=(markup:string)=>inlinePages('p',markup,cwd,false)?.c?.filter(node=>node.k==='md').map(node=>node.p!.text).join('')??''
 expect(linked('<iframe src="https://example.org/demo">Plain fallback</iframe>')).toContain('[Plain fallback](<https://example.org/demo>)')
 expect(linked('<iframe src="https://example.org/demo">  A &amp; B  </iframe>')).toContain('[A & B](<https://example.org/demo>)')
 expect(linked('<iframe src="https://example.org/demo" title="Title">Plain fallback</iframe>')).toContain('[Title](<https://example.org/demo>)')
 expect(linked('<iframe src="https://example.org/demo" title="  ">Plain fallback</iframe>')).toContain('[Plain fallback](<https://example.org/demo>)')
 expect(linked('<iframe src="https://example.org/demo"></iframe>')).toContain('[Open preview](<https://example.org/demo>)')
 const live=inlinePages('p','<iframe src="https://example.org/demo">Plain fallback</iframe>',cwd,true)!
 expect(live.c![0].p).toEqual({url:'https://example.org/demo'})
 const constrained=inlinePages('p','<iframe src="https://example.org/demo" sandbox>Sandboxed</iframe>',cwd,true)!
 expect(JSON.stringify(constrained)).not.toContain('"k":"web"')
 expect(constrained.c!.filter(node=>node.k==='md').map(node=>node.p!.text).join('')).toContain('[Sandboxed](<https://example.org/demo>)')
 for(const markup of [
  '<iframe src="https://example.org/demo"><span>Nested</span></iframe>',
  '<iframe src="https://example.org/demo"><b>Bold</b></iframe>',
  '<iframe src="https://example.org/demo"><img src=x onerror=alert(1)></iframe>',
  '<iframe src="https://example.org/demo"><iframe src="https://example.org/nested"></iframe>',
 ])expect(inlinePages('p',markup,cwd,true)).toBeUndefined()
})

test('excludes fences, inline literals, indented examples, blanks and invalid input',()=>{
 const cwd=process.cwd()
 const remote='<iframe src="https://example.org/demo"></iframe>'
 const text=[
  '```html',remote,'```',
  '~~~~',remote,'~~~','~~~~',
  '    '+remote,
  '\t'+remote,
  '`'+remote+'`',
  '``'+remote+'``',
  'text '+remote+' text',
  '<iframe src="../definitely-missing.html"></iframe>',
  '<iframe src="javascript:alert(1)"></iframe>',
  '<iframe src="https://user:pass@example.org"></iframe>',
  '<iframe>',
  '<iframex src="https://example.org/nope"></iframe>',
  '<!-- <iframe src="https://example.org/comment"></iframe> -->',
 ].join('\n')
 expect(inlinePages('x',text,cwd,true)).toBeUndefined()
 expect(inlinePages('x','',cwd,true)).toBeUndefined()
 expect(inlinePages('x','   \n\n  ',cwd,true)).toBeUndefined()
 expect(inlinePages('x','plain markdown only',cwd,true)).toBeUndefined()
})

test('renders every valid embed without a count limit and ignores invalid embeds',()=>{
 const cwd=process.cwd()
 const invalid=Array.from({length:4},()=>'<iframe src="javascript:alert(1)"></iframe>')
 const valid=Array.from({length:12},(_,i)=>`<iframe src="https://example.org/${i}" title="Page ${i}"></iframe>`)
 const result=inlinePages('cap',[...invalid,...valid].join('\n'),cwd,true)!
 const pages=result.c!.filter(node=>node.k==='web')
 expect(pages).toHaveLength(12)
 expect(pages.map(node=>node.p?.url)).toEqual(Array.from({length:12},(_,i)=>`https://example.org/${i}`))
 expect(pages.map(node=>node.id)).toEqual(Array.from({length:12},(_,i)=>`cap.web.${i+1}`))
 const md=result.c!.filter(node=>node.k==='md').map(node=>node.p!.text).join('')
 expect(md).toContain('<iframe src="javascript:alert(1)"></iframe>')
 expect(md).not.toContain('](<javascript:')
 expect(md).not.toContain('[Page ')
 expect(pages.every(node=>!node.p?.url?.startsWith('javascript:'))).toBe(true)
})

test('resolves local regular files anywhere and preserves queries, hashes and symlink paths',()=>{
 const dir=mkdtempSync(join(tmpdir(),'tern-inline-pages-'))
 try{
  const root=join(dir,'work'),sub=join(root,'sub'),spaced=join(root,'folder with spaces')
  mkdirSync(sub,{recursive:true})
  mkdirSync(spaced,{recursive:true})
  mkdirSync(join(root,'folder.html'))
  const page=join(root,'page.html'),nested=join(sub,'nested.htm'),outside=join(dir,'outside.html')
  const parent=join(dir,'parent page.htm'),spacePage=join(spaced,'space page.html')
  const extensionless=join(root,'preview'),notes=join(root,'notes.txt')
  writeFileSync(page,'<title>Page</title>')
  writeFileSync(nested,'<title>Nested</title>')
  writeFileSync(outside,'<title>Outside</title>')
  writeFileSync(parent,'<title>Parent</title>')
  writeFileSync(spacePage,'<title>Space</title>')
  writeFileSync(extensionless,'<title>Extensionless</title>')
  writeFileSync(notes,'<title>Notes</title>')
  const href=(file:string)=>pathToFileURL(file).href
  const accepted=(src:string,cwd=root)=>{
   const result=inlinePages('p',`<iframe src="${src}" title="Page"></iframe>`,cwd,true)
   return result?.c?.find(node=>node.k==='web')?.p?.url
  }
  expect(accepted('page.html')).toBe(href(page))
  expect(accepted('./page.html')).toBe(href(page))
  expect(accepted('sub/nested.htm')).toBe(href(nested))
  expect(accepted(page)).toBe(href(page))
  expect(accepted(page,'')).toBe(href(page))
  expect(accepted(href(page))).toBe(href(page))
  expect(accepted(href(page),'')).toBe(href(page))
  expect(accepted('../page.html',sub)).toBe(href(page))
  expect(accepted('../outside.html',root)).toBe(href(outside))
  expect(accepted('../../outside.html',sub)).toBe(href(outside))
  expect(accepted('../parent page.htm',root)).toBe(href(parent))
  expect(accepted(parent,'')).toBe(href(parent))
  expect(accepted('folder with spaces/space page.html')).toBe(href(spacePage))
  expect(accepted(spacePage,'')).toBe(href(spacePage))
  expect(accepted(href(spacePage),'')).toBe(href(spacePage))
  expect(accepted('preview')).toBe(href(extensionless))
  expect(accepted(extensionless,'')).toBe(href(extensionless))
  expect(accepted(href(extensionless),'')).toBe(href(extensionless))
  expect(accepted('notes.txt')).toBe(href(notes))
  expect(accepted(page+'?x=1')).toBe(href(page)+'?x=1')
  expect(accepted('page.html?x=1')).toBe(href(page)+'?x=1')
  expect(accepted('page.html#x')).toBe(href(page)+'#x')
  expect(accepted('page.html?x=1#frag')).toBe(href(page)+'?x=1#frag')
  expect(accepted(href(page)+'?x=1#frag')).toBe(href(page)+'?x=1#frag')
  expect(accepted('preview?x=1#frag')).toBe(href(extensionless)+'?x=1#frag')
  expect(accepted('folder with spaces/space page.html?x=1#frag')).toBe(href(spacePage)+'?x=1#frag')
  expect(accepted('../outside.html?x=1#frag')).toBe(href(outside)+'?x=1#frag')
  expect(accepted('page.html','')).toBeUndefined()
  expect(accepted('page.html','   ')).toBeUndefined()
  expect(accepted('../outside.html','')).toBeUndefined()
  expect(inlinePages('p','<iframe src="https://example.org/remote"></iframe>','',true)?.c?.[0]?.k).toBe('web')
  for(const src of [
   'missing.html','folder.html','sub/../../missing.html',href(join(root,'missing.html')),href(join(root,'folder.html')),
   'javascript:alert(1)','JaVaScRiPt:alert(1)','data:text/html,x',
   'vbscript:msgbox(1)','ftp://example.org/page.html','blob:https://example.org/1',
   'https://user:pass@example.org/page.html','https://user@example.org/page.html',
   '//server/share/page.html','\\\\server\\share\\page.html','file://server/share/page.html',
   'file://user:pass@localhost/page.html','file://localhost'+pathToFileURL(page).pathname,
  ])expect(accepted(src)).toBeUndefined()
  let linked=false
  try{
   symlinkSync(outside,join(root,'escape.html'))
   linked=true
  }catch{}
  if(linked){
   expect(accepted('escape.html')).toBe(href(join(root,'escape.html')))
   expect(accepted(href(join(root,'escape.html')),'')).toBe(href(join(root,'escape.html')))
  }
  let insideLink=false
  try{
   symlinkSync(page,join(root,'alias.html'))
   insideLink=true
  }catch{}
  if(insideLink)expect(accepted('alias.html')).toBe(href(join(root,'alias.html')))
  let textLink=false
  try{
   symlinkSync(notes,join(root,'alias.txt'))
   textLink=true
  }catch{}
  if(textLink)expect(accepted('alias.txt')).toBe(href(join(root,'alias.txt')))
 }finally{rmSync(dir,{recursive:true,force:true})}
})

test('preserves titles with escaped safe links when unsupported or embeds are disabled',()=>{
 const cwd=process.cwd()
 const text='Before\n<iframe src="https://example.org/demo" title="A [demo] <b>" height="400"></iframe>\nAfter'
 const fallback=inlinePages('p',text,cwd,false)!
 expect(JSON.stringify(fallback)).not.toContain('"k":"web"')
 const fallbackMd=fallback.c!.filter(node=>node.k==='md').map(node=>node.p!.text).join('')
 expect(fallbackMd).toContain('[A \\[demo\\] \\<b\\>](<https://example.org/demo>)')
 expect(fallbackMd).toContain('Before\n')
 expect(fallbackMd).toContain('\nAfter')
 expect(fallbackMd).not.toContain('<iframe')
 const previous=process.env.TERN_ORCH_EMBEDS
 try{
  process.env.TERN_ORCH_EMBEDS='0'
  const disabled=inlinePages('p',text,cwd,true)!
  expect(JSON.stringify(disabled)).not.toContain('"k":"web"')
  const disabledMd=disabled.c!.filter(node=>node.k==='md').map(node=>node.p!.text).join('')
  expect(disabledMd).toContain('[A \\[demo\\] \\<b\\>](<https://example.org/demo>)')
  process.env.TERN_ORCH_EMBEDS='1'
  expect(JSON.stringify(inlinePages('p',text,cwd,true))).toContain('"k":"web"')
 }finally{
  if(previous===undefined)delete process.env.TERN_ORCH_EMBEDS
  else process.env.TERN_ORCH_EMBEDS=previous
 }
})

test('streaming shows a safe link or pending caption instead of raw markup and live web',()=>{
 const cwd=process.cwd()
 const complete='Before\n<iframe src="https://example.org/demo" title="Compare"></iframe>\nAfter'
 const streaming=inlinePages('s',complete,cwd,true,{stream:true})!
 expect(JSON.stringify(streaming)).not.toContain('"k":"web"')
 const streamedMd=streaming.c!.filter(node=>node.k==='md').map(node=>node.p!.text).join('')
 expect(streamedMd).toContain('[Compare](<https://example.org/demo>)')
 expect(streamedMd).not.toContain('<iframe')
 expect(streamedMd).toContain('Before\n')
 expect(streamedMd).toContain('\nAfter')
 const partial='Before\n<iframe src="https://example.org/demo" title="Compare"'
 const pending=inlinePages('s',partial,cwd,true,{stream:true})!
 expect(JSON.stringify(pending)).not.toContain('"k":"web"')
 const pendingMd=pending.c!.filter(node=>node.k==='md').map(node=>node.p!.text).join('')
 expect(pendingMd).toContain('Preview pending')
 expect(pendingMd).not.toContain('<iframe')
 expect(JSON.stringify(inlinePages('s',complete,cwd,true))).toContain('"k":"web"')
})

test('never turns sandboxed or srcdoc iframes into unconstrained live pages',()=>{
 const cwd=process.cwd()
 for(const attrs of ['sandbox','sandbox="allow-scripts"','csp="default-src none"','srcdoc="<p>x</p>"']){
  const text=`<iframe src="https://example.org/demo" title="Constrained" ${attrs}></iframe>`
  const result=inlinePages('p',text,cwd,true)!
  expect(JSON.stringify(result)).not.toContain('"k":"web"')
  const md=result.c!.filter(node=>node.k==='md').map(node=>node.p!.text).join('')
  expect(md).toContain('[Constrained](<https://example.org/demo>)')
  expect(md).not.toContain('<iframe')
 }
})
