import {test,expect} from 'bun:test'
import {SessionIdentityTracker} from '../src/session-identity'

const BEL='\x07',ST='\x1b\\'
const acp='tern_acp_session',omp='omp_session_file'
const raw=(key:string,value:string,end=BEL)=>`\x1b]1337;SetUserVar=${key}=${value}${end}`
const marker=(value:string,end=BEL,key=acp)=>raw(key,Buffer.from(value).toString('base64'),end)
function track(provider='fixture'){
 const events:(string|undefined)[]=[]
 const tracker=new SessionIdentityTracker(provider,id=>events.push(id))
 return {events,feed:(value:string|Uint8Array)=>tracker.feed(typeof value==='string'?Buffer.from(value):value)}
}

test('publishes changed IDs and explicit clears across every byte split',()=>{
 const bytes=Buffer.from('雪𠮷\x1b[32mfixture:pretend --resume fixture:cli\x1b[0m'+raw(acp,'')+
  raw(acp,'Zml4dHVyZTpuZXctMTIz')+marker('fixture:new-123',ST)+marker('other:not-mine')+
  marker('Fixture:wrong-case')+raw(acp,Buffer.from('fixture:Case:𠮷').toString('base64').replace(/=+$/,''),ST)+raw(acp,'',ST)+raw(acp,'')+marker('fixture:new-123'))
 const expected=['new-123','Case:𠮷',undefined,'new-123']
 for(let split=0;split<=bytes.length;split++){
  const {feed,events}=track()
  feed(bytes.subarray(0,split));feed(bytes.subarray(split))
  expect(events).toEqual(expected)
 }
 const {feed,events}=track()
 for(let i=0;i<bytes.length;i++)feed(bytes.subarray(i,i+1))
 expect(events).toEqual(expected)
})

test('ignores marker text inside APC, OSC and other terminal strings',()=>{
 const {feed,events}=track()
 const fake=marker('fixture:spoof')
 feed(`\x1b_tsp;f;${JSON.stringify({text:fake})}${ST}`)
 feed(`\x1b_tsp;f;raw ${fake}${fake}${ST}`)
 feed(`\x1b]877;tsp;f;raw ${marker('fixture:spoof',ST)}`)
 feed(`\x1b]1337;SetUserVar=unrelated=raw ${fake}`)
 feed(`\x1bPraw ${fake}${ST}`)
 feed(`\x1b]1337;SetUserVar=${acp}=invalid${marker('fixture:spoof',ST)}`)
 feed(marker('fixture:real',ST).slice(0,-1))
 expect(events).toEqual([])
 feed('\\')
 expect(events).toEqual(['real'])
})

test('malformed and oversized strings cannot replace or clear a verified identity',()=>{
 const {feed,events}=track()
 feed(marker('fixture:verified'))
 for(const encoded of ['!!!!','Zml4dHVyZTppZA=','Zml4dHVyZTppZB==','Zml4d HVyZTppZA==',
  Buffer.from([0xff]).toString('base64'),Buffer.from('fixture:\u0000').toString('base64'),
  Buffer.from('fixture:').toString('base64'),Buffer.from('fixture').toString('base64')])feed(raw(acp,encoded))
 const corrupted=Buffer.from(marker('fixture:corrupted'))
 corrupted[corrupted.indexOf(0x3d,corrupted.indexOf(acp))+1]|=0x80
 feed(corrupted)
 feed(raw(acp,'A'.repeat(65_536)+marker('fixture:spoof',ST),'')+marker('fixture:after'))
 expect(events).toEqual(['verified','after'])
})

test('omp tracks absolute session files without rewriting their paths',()=>{
 const {feed,events}=track('omp')
 const paths=['/fixtures/Case:名.jsonl','C:\\Fixtures\\Case.jsonl','\\\\Host\\Share\\Name.jsonl']
 for(const path of paths)feed(marker(path,ST,omp))
 for(const path of ['relative.jsonl','C:relative.jsonl','\\root-relative.jsonl','/fixtures/null\u0000.jsonl'])feed(marker(path,BEL,omp))
 feed(marker('omp:not-a-session-file'))
 expect(events).toEqual(paths)
 feed(raw(omp,''))
 expect(events).toEqual([...paths,undefined])
 const fixture=track()
 fixture.feed(marker(paths[0],ST,omp))
 expect(fixture.events).toEqual([])
})
