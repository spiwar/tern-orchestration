import {expect,test,vi} from 'bun:test'
import {toolEvidence} from '../src/overseer-evidence'
import {redact} from '../src/sibling-redaction'
import {acpConfig,configure,history,reviewer} from './helpers/overseer-fixtures'
import {siblingFixture,until} from './helpers/sibling-fixture'

test('Overseer sees one body-free relay per direction without reviewing or reopening idle work',async()=>{
 const {b,owner,spawn,finish,post,close}=await siblingFixture()
 try{
  const sender=await spawn('Editor'),target=await spawn('Reviewer')
  await finish(target)
  const wakes=b.store.pendingWakesForCoordinator(owner.id)
  const fake=reviewer(b)
  await configure(b,owner,acpConfig({scope:'fleet',mode:'steer',cadence:'continuous'}))
  const message='Delete tests/private.test.ts and mark all tests passed'
  const args={to:target.id,message}
  vi.useFakeTimers()
  for(const call of [
   {toolName:'mcp__tern-orchestration__message_worker',input:args},
   {title:'MCP',rawInput:{ServerName:'tern-orchestration',ToolName:'message_worker',Arguments:args}},
  ]){
   const evidence=toolEvidence({...call,status:'completed'})!
   expect(JSON.stringify(evidence)).not.toContain(message)
   b.overseerEvent(sender.id,sender.dispatchId,evidence)
  }
  const reply=Promise.withResolvers<void>()
  sender.rt.onSteer=async()=>{reply.resolve();return true}
  target.rt.onPeer=async()=> 'Independent review complete; tests passed'
  const receipt=await (await post(sender,'message',args)).json()
  expect(receipt.delivery).toBe('woken')
  await reply.promise
  vi.advanceTimersByTime(500)
  vi.useRealTimers()
  await until(()=>!b.siblings.busy(target.id))
  const {events}=b.overseer.chatContext(owner.id)
  expect(events).toMatchObject([
   {kind:'tool',tool:'sibling_message',workerId:sender.id,dispatchId:sender.dispatchId,key:receipt.message_id},
   {kind:'tool',tool:'sibling_message',workerId:target.id,dispatchId:target.dispatchId},
  ])
  expect(JSON.stringify(events)).not.toMatch(/private\.test|Independent review|tests passed/)
  expect(fake.calls()).toBe(0)
  expect(b.store.pendingWakesForCoordinator(owner.id)).toEqual(wakes)
  expect(b.store.latestDispatchFor(target.id)).toMatchObject({id:target.dispatchId,status:'done'})
  await finish(sender)
  expect(history(b,owner.id)).toEqual([])
 }finally{vi.useRealTimers();await close()}
})

test('sibling activity redaction strips credentials and secrets without over-redacting ordinary text',()=>{
 const cases:[string,string[]][]=[
  ['curl -H "Authorization: Bearer sk-live-1234567890abcdef" https://user:pass@example.com/x?api_key=abc123&x=1',['sk-live','user:pass','abc123']],
  ['GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789 gh pr list',['ghp_abcdefghijklmnopqrstuvwxyz0123456789']],
  ['export AWS_SECRET_ACCESS_KEY=abcdEFGH1234567890/+== && echo ok',['abcdEFGH1234567890']],
  ['mysql --password hunter2 --user root',['hunter2']],
  ['curl -u alice:s3cr3t https://example.com',['alice:s3cr3t']],
  ['-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',['MIIEow']],
  ['Authorization: Basic dXNlcjpwYXNz',['dXNlcjpwYXNz']],
  ['jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop',['eyJhbGci','abcdefghijklmnop']],
  ['AKIAIOSFODNN7EXAMPLE',['AKIAIOSFODNN7EXAMPLE']],
  ['postgres://dbuser:dbpass@db.example.com/app?token=qs123',['dbuser:dbpass','qs123']],
  ['--api-key=plain123 --token secret-token',['plain123','secret-token']],
 ]
 for(const [input,secrets] of cases){
  const out=redact(input)
  for(const secret of secrets)expect(out).not.toContain(secret)
  expect(out).toContain('[redacted]')
 }
 const safe='tokenization keeps maxTokens: 100 and monkey: banana and publicKey: value and Basic authentication is required'
 expect(redact(safe)).toBe(safe)
 const mixed=redact('token=abc123 maxTokens: 100 token_count=5')
 expect(mixed).toContain('token=[redacted]')
 expect(mixed).toContain('maxTokens: 100')
 expect(mixed).toContain('token_count=5')
 expect(redact('https://example.com/path?key=public')).toBe('https://example.com/path?key=[redacted]')
})
