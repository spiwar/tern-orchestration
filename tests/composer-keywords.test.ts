import {expect,test} from 'bun:test'
import {composerKeywords} from '../src/composer-keywords'

test('paints lowercase prose in UTF-16 order, including repeated words and punctuation',()=>{
 expect(composerKeywords('🚀megacook, orchestrate! (swarm) zerg. swarm')).toEqual([
  {from:2,to:10,s:'warning',fx:'shimmer'},
  {from:12,to:23,s:'accent',fx:'shimmer'},
  {from:26,to:31,s:'success',fx:'shimmer'},
  {from:33,to:37,s:'error',fx:'shimmer'},
  {from:39,to:44,s:'success',fx:'shimmer'},
 ])
})

test('skips other spellings, identifiers, paths, calls and shell drafts',()=>{
 expect(composerKeywords('MegaCook ORCHESTRATE Swarm ZERG ultrathink chillax workflowz jevify')).toEqual([])
 for(const edge of ['a','中','𐐀','٤','_','/','\\','-']){
  expect(composerKeywords(`${edge}swarm zerg${edge}`)).toEqual([])
 }
 expect(composerKeywords('.zerg mod::swarm orchestrate() megacook.ts swarm.β zerg.1 zerg._ zerg.-')).toEqual([])
 expect(composerKeywords('!echo megacook\nswarm')).toEqual([])
 expect(composerKeywords('  !! echo zerg')).toEqual([])
})

test('skips code spans, fences, nested HTML, quoted attributes and comments',()=>{
 const prefix=[
  '`swarm` and ``a ` zerg`` and `megacook`',
  '````ts','orchestrate','```','swarm','````',
  '  ~~~js','zerg','  ~~~~',
  '<Box title="> megacook"><box>swarm</box>zerg</BOX><img alt="swarm" />',
  '<!-- orchestrate\nzerg -->',
  '<br> `literal ',
 ].join('\r\n')
 expect(composerKeywords(prefix+'swarm')).toEqual([{from:prefix.length,to:prefix.length+5,s:'success',fx:'shimmer'}])
 expect(composerKeywords('```\nswarm')).toEqual([])
 expect(composerKeywords('<!-- zerg')).toEqual([])
})

test('returns only additions and respects half-open unsorted native ranges',()=>{
 const base=Object.freeze([{from:17,to:18},{from:0,to:5},{from:9,to:12},{from:1,to:3}])
 expect(composerKeywords('swarm megacook zerg orchestrate',base)).toEqual([
  {from:20,to:31,s:'accent',fx:'shimmer'},
 ])
 expect(composerKeywords('a zerg!', [{from:0,to:2},{from:6,to:7}])).toEqual([
  {from:2,to:6,s:'error',fx:'shimmer'},
 ])
})
