import {expect,test} from 'bun:test'
import {autoGraph} from '../src/auto-graph'

const nativeTable=[
 '| Scene | Before (FPS) | After (FPS) |',
 '|---|---|---|',
 '| Rain | 30 | 45 |',
 '| Sun | 42 | 55 |',
 '| Night | 37 | 41 |',
 '| Snow | 50 | 61 |',
 '| Fog | 21 | 60 |',
 '| Beach | 36 | 50 |',
].join('\n')

const wideTable=[
 '| Region | Q1 | Q2 | Q3 |',
 '|---|---|---|---|',
 '| North | 12 | 18 | 25 |',
 '| South | 9 | 14 | 21 |',
 '| East | 15 | 17 | 30 |',
 '| West | 11 | 13 | 19 |',
 '| Central | 22 | 28 | 41 |',
 '| Coastal | 7 | 16 | 23 |',
].join('\n')

const fenceCount=(text:string)=>text.match(/```svg/g)?.length??0

function expectCharted(markdown:string,table:string,streaming=false){
 const result=autoGraph(markdown,streaming)
 expect(result).not.toBe(markdown)
 expect(result).toContain(table)
 expect(result).toContain('```svg\n')
 expect(result).toContain('var(--')
 expect(autoGraph(result,streaming)).toBe(result)
 return result
}

test('charts the native Scene FPS paired table after its rows',()=>{
 const markdown=`Frames per second before and after the lighting pass.\n\n${nativeTable}\n\nThe largest gain is Fog.\n`
 const result=expectCharted(markdown,nativeTable)
 expect(fenceCount(result)).toBe(1)
 const fenceAt=result.indexOf('```svg')
 expect(fenceAt).toBeGreaterThan(result.indexOf('| Beach | 36 | 50 |'))
 expect(fenceAt).toBeLessThan(result.indexOf('The largest gain is Fog.'))
 expect(result.startsWith('Frames per second before and after the lighting pass.\n\n')).toBe(true)
 expect(result.endsWith('\n\nThe largest gain is Fog.\n')).toBe(true)
})

test('charts currency tables',()=>{
 const table=[
  '| Plan | Monthly | Annual |',
  '|---|---|---|',
  '| Starter | $12 | $120 |',
  '| Team | $29 | $290 |',
  '| Growth | $59 | $590 |',
  '| Scale | $119 | $1,190 |',
  '| Enterprise | $299 | $2,990 |',
  '| Dedicated | $749 | $7,490 |',
 ].join('\n')
 expectCharted(`Pricing:\n\n${table}\n`,table)
})

test('charts percent tables',()=>{
 const table=[
  '| Cohort | Week 1 | Week 4 | Week 12 |',
  '|---|---|---|---|',
  '| A | 42% | 58% | 71% |',
  '| B | 38% | 61% | 80% |',
  '| C | 51% | 66% | 74% |',
  '| D | 29% | 44% | 63% |',
  '| E | 60% | 72% | 85% |',
  '| F | 33% | 49% | 68% |',
 ].join('\n')
 expectCharted(`Retention:\n\n${table}\n`,table)
})

test('charts duration tables',()=>{
 const table=[
  '| Stage | Before | After |',
  '|---|---|---|',
  '| Parse | 2.4s | 1.1s |',
  '| Resolve | 0.85s | 0.42s |',
  '| Link | 3.2s | 1.8s |',
  '| Emit | 65s | 42s |',
  '| Minify | 0.62s | 0.31s |',
  '| Total | 5.4s | 2.9s |',
 ].join('\n')
 expectCharted(`Pipeline timings:\n\n${table}\n`,table)
})

test('charts timeline tables',()=>{
 const table=[
  '| Date | Deploy time (s) |',
  '|---|---|',
  '| 2026-01-05 | 96 |',
  '| 2026-01-12 | 88 |',
  '| 2026-01-19 | 74 |',
  '| 2026-01-26 | 65 |',
  '| 2026-02-02 | 52 |',
  '| 2026-02-09 | 41 |',
  '| 2026-02-16 | 33 |',
  '| 2026-02-23 | 24 |',
 ].join('\n')
 expectCharted(`Deploy history:\n\n${table}\n`,table)
})

test('charts mixed-unit tables as small multiples',()=>{
 const table=[
  '| Service | Memory | Latency | Requests/s |',
  '|---|---|---|---|',
  '| API | 512 MiB | 120 ms | 1,240 |',
  '| Auth | 1.5 GiB | 45 ms | 820 |',
  '| Search | 3 GiB | 310 ms | 96 |',
  '| Billing | 768 MiB | 90 ms | 240 |',
  '| Media | 6 GiB | 480 ms | 48 |',
  '| Gateway | 256 MiB | 12 ms | 3,600 |',
 ].join('\n')
 expectCharted(`Service footprint:\n\n${table}\n`,table)
})

test('leaves version and identifier tables as plain Markdown',()=>{
 const table=[
  '| Package | Version | Commit | Build |',
  '|---|---|---|---|',
  '| alpha | 1.2.3 | a1b2c3d | build-20240105 |',
  '| beta | 0.9.12 | f4e5d6c | build-20240211 |',
  '| gamma | 2.0.0-rc.1 | 9988776 | build-20240302 |',
  '| delta | 1.4.7 | abcdef0 | build-20240419 |',
  '| epsilon | 3.1.4 | 1234567 | build-20240523 |',
  '| zeta | 0.0.8 | deadbee | build-20240607 |',
 ].join('\n')
 const markdown=`Inventory:\n\n${table}\n\nEnd.\n`
 expect(autoGraph(markdown,false)).toBe(markdown)
 expect(autoGraph(markdown,true)).toBe(markdown)
})

test('charts a numeric measure beside identifier columns',()=>{
 const table=[
  '| Release | Build ID | Downloads |',
  '|---|---|---|',
  '| 1.0.0 | rel-0001 | 120 |',
  '| 1.1.0 | rel-0002 | 480 |',
  '| 1.2.0 | rel-0003 | 1,240 |',
  '| 1.3.0 | rel-0004 | 3,600 |',
  '| 1.4.0 | rel-0005 | 9,800 |',
  '| 1.5.0 | rel-0006 | 24,000 |',
 ].join('\n')
 expectCharted(`Downloads by release:\n\n${table}\n`,table)
})

test('leaves tables inside code fences, indented code and HTML blocks alone',()=>{
 const indented=nativeTable.split('\n').map(line=>`    ${line}`).join('\n')
 const markdown=[
  'Examples:',
  '',
  '```markdown',
  nativeTable,
  '```',
  '',
  '<details>',
  '<summary>Raw table</summary>',
  '',
  nativeTable,
  '',
  '</details>',
  '',
  indented,
  '',
 ].join('\n')
 expect(autoGraph(markdown,false)).toBe(markdown)
 expect(autoGraph(markdown,true)).toBe(markdown)
})

test('preserves escaped pipes, tabs, CRLF and reference definitions',()=>{
 const escapedTable=nativeTable.replace('| Rain | 30 | 45 |','| Rain \\| Hail | 30 | 45 |')
 const tableLines=escapedTable.split('\n')
 const markdown=[
  '[guide]: https://example.org/guide "Guide"',
  '',
  'See the [guide]\tfor context: `a \\| b` and a literal \\| pipe.',
  '',
  ...tableLines,
  '',
  'More about the [guide] and [faq].',
  '',
  '[faq]: https://example.org/faq',
  '',
 ].join('\r\n')
 const result=autoGraph(markdown,false)
 expect(result).not.toBe(markdown)
 expect(result).toContain('[guide]: https://example.org/guide "Guide"')
 expect(result).toContain('[faq]: https://example.org/faq')
 expect(result.match(/\[guide\]:/g)).toHaveLength(1)
 expect(result.match(/\[faq\]:/g)).toHaveLength(1)
 expect(result).toContain('See the [guide]\tfor context: `a \\| b` and a literal \\| pipe.')
 expect(result).toContain('More about the [guide] and [faq].')
 expect(result).toContain(tableLines.join('\r\n'))
 expect(result).toContain('```svg\r\n')
 expect(result.replace(/\r\n/g,'')).not.toContain('\n')
 expect(fenceCount(result)).toBe(1)
 expect(autoGraph(result,false)).toBe(result)
})

test('preserves missing and coded cells verbatim',()=>{
 const missing=[
  '| Region | Q1 | Q2 |',
  '|---|---|---|',
  '| North | 12 | 18 |',
  '| South | 9 | n/a |',
  '| East | 15 | 24 |',
  '| West | — | 13 |',
  '| Central | 22 | 31 |',
  '| Coastal | 7 | 16 |',
 ].join('\n')
 expectCharted(`Coverage:\n\n${missing}\n`,missing)
 const coded=[
  '| Endpoint | Cache | p50 | p95 |',
  '|---|---|---|---|',
  '| /users | HIT | 12 ms | 30 ms |',
  '| /orders | MISS | 48 ms | 140 ms |',
  '| /cart | HIT | 22 ms | 65 ms |',
  '| /search | BYPASS | 95 ms | 260 ms |',
  '| /feed | HIT | 18 ms | 44 ms |',
  '| /admin | MISS | 130 ms | 410 ms |',
 ].join('\n')
 expectCharted(`Latency:\n\n${coded}\n`,coded)
})

test('is idempotent and does not duplicate an authored adjacent chart',()=>{
 const base=`Intro\n\n${nativeTable}\n\nOutro\n`
 const first=expectCharted(base,nativeTable)
 const fence=first.match(/```svg\n[\s\S]*?\n```/)?.[0]
 expect(fence).toBeDefined()
 const authored=`Intro\n\n${nativeTable}\n${fence}\n\nOutro\n`
 expect(fenceCount(authored)).toBe(1)
 expect(autoGraph(authored,false)).toBe(authored)
})

test('keeps an unrelated authored svg chart beside the generated one',()=>{
 const unrelated='```svg\n<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>\n```'
 const markdown=`Intro\n\n${nativeTable}\n${unrelated}\n\nOutro\n`
 const result=autoGraph(markdown,false)
 expect(result).not.toBe(markdown)
 expect(result).toContain(unrelated)
 expect(result).toContain(nativeTable)
 expect(fenceCount(result)).toBe(2)
 expect(result.indexOf('```svg')).toBeLessThan(result.indexOf(unrelated))
 expect(autoGraph(result,false)).toBe(result)
})

test('charts every settled numeric table and keeps unrelated tables intact',()=>{
 const other=[
  '| Key | Value |',
  '|---|---|',
  '| mode | fast |',
  '| retries | none |',
  '| cache | warm |',
  '| format | json |',
 ].join('\n')
 const markdown=`First:\n\n${wideTable}\n\nMiddle.\n\n${other}\n\nSecond:\n\n${nativeTable}\n`
 const result=autoGraph(markdown,false)
 expect(result).toContain(wideTable)
 expect(result).toContain(other)
 expect(result).toContain(nativeTable)
 expect(fenceCount(result)).toBe(2)
 const first=result.indexOf('```svg')
 expect(first).toBeGreaterThan(result.indexOf(wideTable))
 expect(first).toBeLessThan(result.indexOf('Middle.'))
 const second=result.lastIndexOf('```svg')
 expect(second).toBeGreaterThan(result.indexOf(nativeTable))
 expect(autoGraph(result,false)).toBe(result)
})

test('never charts a trailing streaming table but charts settled tables',()=>{
 const trailing=`Intro prose.\n\n${nativeTable}`
 expect(autoGraph(trailing,true)).toBe(trailing)
 const trailingNewline=trailing+'\n'
 expect(autoGraph(trailingNewline,true)).toBe(trailingNewline)
 const partial=trailing+'\n| Be'
 expect(autoGraph(partial,true)).toBe(partial)
 const settled=`Intro prose.\n\n${nativeTable}\n\nAfter the table.\n`
 const result=expectCharted(settled,nativeTable,true)
 const fenceAt=result.indexOf('```svg')
 expect(fenceAt).toBeGreaterThan(result.indexOf('| Beach | 36 | 50 |'))
 expect(fenceAt).toBeLessThan(result.indexOf('After the table.'))
 expect(autoGraph(trailing,false)).not.toBe(trailing)
})

test('reprocesses edited tables and streaming prefixes without stale charts',()=>{
 const base=`Intro\n\n${nativeTable}\n\nOutro\n`
 const first=autoGraph(base,false)
 const editedTable=nativeTable.replace('| Fog | 21 | 60 |','| Fog | 21 | 9 |')
 const edited=base.replace(nativeTable,editedTable)
 const second=autoGraph(edited,false)
 expect(second).not.toBe(first)
 expect(second).toContain(editedTable)
 expect(fenceCount(second)).toBe(1)
 expect(autoGraph(second,false)).toBe(second)
 const streamedFirst=autoGraph(base,true)
 const streamedSecond=autoGraph(edited,true)
 expect(streamedSecond).not.toBe(streamedFirst)
 expect(streamedSecond).toContain(editedTable)
 expect(fenceCount(streamedSecond)).toBe(1)
 expect(autoGraph(streamedSecond,true)).toBe(streamedSecond)
})

test('honors TERN_ORCH_AUTOGRAPH=0',()=>{
 const previous=process.env.TERN_ORCH_AUTOGRAPH
 const markdown=`Intro\n\n${nativeTable}\n\nOutro\n`
 try{
  process.env.TERN_ORCH_AUTOGRAPH='0'
  expect(autoGraph(markdown,false)).toBe(markdown)
  expect(autoGraph(markdown,true)).toBe(markdown)
  process.env.TERN_ORCH_AUTOGRAPH='1'
  expect(autoGraph(markdown,false)).not.toBe(markdown)
 }finally{
  if(previous===undefined)delete process.env.TERN_ORCH_AUTOGRAPH
  else process.env.TERN_ORCH_AUTOGRAPH=previous
 }
})

test('leaves plain Markdown and samples too small to chart unchanged',()=>{
 const prose='Just prose with `a | b` inline, a list:\n\n- one\n- two\n'
 expect(autoGraph(prose,false)).toBe(prose)
 expect(autoGraph(prose,true)).toBe(prose)
 const small=[
  '| Scene | Before (FPS) | After (FPS) |',
  '|---|---|---|',
  '| Rain | 30 | 45 |',
  '| Sun | 42 | 55 |',
 ].join('\n')
 expect(autoGraph(small,false)).toBe(small)
 const headerOnly='| Scene | Before (FPS) | After (FPS) |\n|---|---|---|\n'
 expect(autoGraph(headerOnly,false)).toBe(headerOnly)
})

test('suppresses a chart only when the row skip callback returns true',()=>{
 const base=`Intro\n\n${nativeTable}\n\nOutro\n`
 const seen:(readonly (readonly {text:string}[])[])[]=[]
 const skipped=autoGraph(base,false,rows=>{
  seen.push(rows)
  return true
 })
 expect(skipped).toBe(base)
 expect(seen).toHaveLength(1)
 expect(seen[0]!.map(row=>row[0]!.text)).toEqual(['Rain','Sun','Night','Snow','Fog','Beach'])
 expect(autoGraph(base,false,()=>false)).not.toBe(base)
 const selective=autoGraph(base,false,rows=>rows.some(row=>row[0]?.text==='Fog'))
 expect(selective).toBe(base)
})

test('emits theme-aware figure tokens in the chart svg',()=>{
 const markdown=`Intro\n\n${wideTable}\n`
 const result=expectCharted(markdown,wideTable)
 const svg=result.match(/```svg\n([\s\S]*?)\n```/)?.[1]
 expect(svg).toBeDefined()
 expect(svg!).toContain('<svg ')
 expect(svg!).toContain('var(--')
 expect(svg!).toContain('aria-label=')
})
