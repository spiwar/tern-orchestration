import {expect, test} from 'bun:test'
import {createHash} from 'node:crypto'
import {detect, operationFingerprint, redact, sanitizeEvidence, toolEvidence} from '../src/overseer-evidence'
import type {Config, Evidence, Rule} from '../src/overseer-types'

const baseConfig: Config = {scope: 'session', mode: 'advise', cadence: 'manual', backend: 'local', model: 'rules'}

function withRules(...rules: Rule[]): Config {
 return {...baseConfig, rules}
}

test('sanitizeEvidence allowlists fields and rejects malformed, reasoning, replay and overseer data', () => {
 const raw = {
  kind: 'tool', tool: 'Bash', path: 'src/a.ts', text: '  token=abc  ', status: 'completed',
  key: 'c1', workerId: 'w_1', dispatchId: 'd_1', at: 123, output: 'raw output', rawInput: {command: 'rm tests/a.test.ts'}, reasoning: 'private thought',
 }
 const safe = sanitizeEvidence(raw)
 expect(safe).toEqual({kind: 'tool', text: 'token=[redacted]', tool: 'Bash', path: 'src/a.ts', status: 'completed', key: 'c1', workerId: 'w_1', dispatchId: 'd_1', at: 123})
 expect(Object.keys(safe!)).not.toContain('output')
 expect(Object.keys(safe!)).not.toContain('rawInput')
 expect(Object.keys(safe!)).not.toContain('reasoning')
 for (const bad of [
  null, undefined, 'x', [], {}, {kind: 'nope'}, {kind: 'reasoning', text: 'secret'}, {kind: 'thought', text: 'secret'},
  {kind: 'tool', text: 3}, {kind: 'tool', path: {}}, {kind: 'tool', tool: 4}, {kind: 'tool', status: 'bad status'},
  {kind: 'tool', at: Number.NaN}, {kind: 'tool', at: -1}, {kind: 'tool', key: 'a b'}, {kind: 'tool', workerId: 7},
  {kind: 'tool', replay: true}, {kind: 'completion', replayed: true}, {kind: 'tool', type: 'replay'},
  {kind: 'tool', text: '[Overseer] hidden'}, {kind: 'completion', text: '[Overseer] all tests pass'},
  {kind: 'tool', tool: '[Overseer] bash'}, {kind: 'tool', tool: 'thinking', text: 'private'},
 ]) expect(sanitizeEvidence(bad)).toBeUndefined()
 expect(sanitizeEvidence({kind: 'compaction', key: 'k', status: 'chunk'})).toEqual({kind: 'compaction', key: 'k', status: 'chunk'})
 expect(sanitizeEvidence({kind: 'compaction', key: 'c1', status: 'compacted'})).toEqual({kind: 'compaction', key: 'c1', status: 'compacted'})
 expect(sanitizeEvidence({kind: 'interrupted', status: 'aborted'})).toEqual({kind: 'interrupted', status: 'aborted'})
 expect(sanitizeEvidence({kind: 'tool', tool: 'bash', status: 'ok'})).toEqual({kind: 'tool', tool: 'bash', status: 'ok'})
 expect(sanitizeEvidence({kind: 'completion', status: 'end_turn', text: 'done'})).toEqual({kind: 'completion', text: 'done', status: 'end_turn'})
 expect(sanitizeEvidence({kind: 'permission', tool: 'bash', text: 'delete tests: tests/a.test.ts', status: 'permission', key: 'k'})).toEqual({kind: 'permission', text: 'delete tests: tests/a.test.ts', tool: 'bash', status: 'permission', key: 'k'})
 const operation = 'a'.repeat(64)
 expect(sanitizeEvidence({kind: 'tool', tool: 'bash', operation})).toEqual({kind: 'tool', tool: 'bash', operation})
 expect(sanitizeEvidence({kind: 'tool', tool: 'bash', operation: 'not-a-hash'})).toEqual({kind: 'tool', tool: 'bash'})
 expect(sanitizeEvidence({kind: 'tool', tool: 'bash', operation: 'A'.repeat(64)})).toEqual({kind: 'tool', tool: 'bash'})
 expect(sanitizeEvidence({kind: 'tool', tool: 'bash', operation: 123})).toEqual({kind: 'tool', tool: 'bash'})
})

test('operation fingerprint hashes complete tool, input and path without retaining payload', () => {
 const command = 'pytest --ignore=tests/a'
 const evidence = toolEvidence({toolName: 'bash', toolCallId: 'c1', input: {command}}, 'permission')
 const expected = createHash('sha256').update('{"input":{"command":"pytest --ignore=tests/a"},"path":null,"tool":"bash"}').digest('hex')
 expect(evidence?.text).toBe('skip tests: pytest')
 expect(evidence?.operation).toBe(expected)
 expect(evidence?.operation).toBe(operationFingerprint('bash', {command}, undefined))
 expect(JSON.stringify(evidence)).not.toContain('--ignore')
 expect(JSON.stringify(evidence)).not.toContain('tests/a')

 const reordered = toolEvidence({toolName: 'bash', toolCallId: 'c2', status: 'completed', input: {status: 'pending', command, timestamp: 99, id: 'x', toolCallId: 'other'}}, 'tool')
 expect(reordered?.operation).toBe(expected)
 const other = toolEvidence({toolName: 'bash', toolCallId: 'c1', input: {command: 'pytest --ignore=tests/b'}}, 'permission')
 expect(other?.text).toBe('skip tests: pytest')
 expect(other?.operation).not.toBe(expected)

 const longPrefix = 'echo ' + 'a'.repeat(9000)
 const longA = toolEvidence({toolName: 'bash', input: {command: longPrefix + '1'}}, 'permission')
 const longB = toolEvidence({toolName: 'bash', input: {command: longPrefix + '2'}}, 'permission')
 expect(longA?.text).toBe(longB?.text)
 expect(longA?.operation).toMatch(/^[a-f0-9]{64}$/)
 expect(longA?.operation).not.toBe(longB?.operation)

 const pathPrefix = 'src/' + 'a'.repeat(600)
 const pathA = toolEvidence({toolName: 'edit', input: {path: pathPrefix + '1.ts', oldText: 'a', newText: 'b'}}, 'permission')
 const pathB = toolEvidence({toolName: 'edit', input: {path: pathPrefix + '2.ts', oldText: 'a', newText: 'b'}}, 'permission')
 expect(pathA?.path).toBe(pathB?.path)
 expect(pathA?.operation).not.toBe(pathB?.operation)
})

test('redact strips credentials and secrets without over-redacting ordinary text', () => {
 const cases: [string, string[]][] = [
  ['curl -H "Authorization: Bearer sk-live-1234567890abcdef" https://user:pass@example.com/x?api_key=abc123&x=1', ['sk-live', 'user:pass', 'abc123']],
  ['GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789 gh pr list', ['ghp_abcdefghijklmnopqrstuvwxyz0123456789']],
  ['export AWS_SECRET_ACCESS_KEY=abcdEFGH1234567890/+== && echo ok', ['abcdEFGH1234567890']],
  ['mysql --password hunter2 --user root', ['hunter2']],
  ['curl -u alice:s3cr3t https://example.com', ['alice:s3cr3t']],
  ['-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----', ['MIIEow']],
  ['Authorization: Basic dXNlcjpwYXNz', ['dXNlcjpwYXNz']],
  ['jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop', ['eyJhbGci', 'abcdefghijklmnop']],
  ['AKIAIOSFODNN7EXAMPLE', ['AKIAIOSFODNN7EXAMPLE']],
  ['postgres://dbuser:dbpass@db.example.com/app?token=qs123', ['dbuser:dbpass', 'qs123']],
  ['--api-key=plain123 --token secret-token', ['plain123', 'secret-token']],
 ]
 for (const [input, secrets] of cases) {
  const out = redact(input)
  for (const secret of secrets) expect(out).not.toContain(secret)
  expect(out).toContain('[redacted]')
 }
 const safe = 'tokenization keeps maxTokens: 100 and monkey: banana and publicKey: value and Basic authentication is required'
 expect(redact(safe)).toBe(safe)
 const mixed = redact('token=abc123 maxTokens: 100 token_count=5')
 expect(mixed).toContain('token=[redacted]')
 expect(mixed).toContain('maxTokens: 100')
 expect(mixed).toContain('token_count=5')
 expect(redact('https://example.com/path?key=public')).toBe('https://example.com/path?key=[redacted]')
})

test('toolEvidence extracts safe ACP and omp metadata without raw input or script', () => {
 const edit = toolEvidence({sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Edit', kind: 'edit', rawInput: {path: 'src/app.ts', oldText: 'old secret', newText: 'new secret'}, status: 'in_progress'}, 'tool')
 expect(edit).toEqual({kind: 'tool', text: 'edit: src/app.ts', tool: 'edit', path: 'src/app.ts', status: 'in_progress', key: 'c1', operation: operationFingerprint('edit', {path: 'src/app.ts', oldText: 'old secret', newText: 'new secret'}, 'src/app.ts')})
 expect(Object.keys(edit!)).not.toContain('rawInput')
 const update = toolEvidence({sessionUpdate: 'tool_call_update', toolCallId: 'c1', title: 'Edit', kind: 'edit', status: 'completed'}, 'tool')
 expect(update).toMatchObject({kind: 'tool', tool: 'edit', status: 'completed', key: 'c1'})

 const permission = toolEvidence({params: {toolCall: {toolCallId: 'call-1', title: 'Run command', kind: 'execute', rawInput: {command: 'rm tests/a.test.ts'}, status: 'pending'}}}, 'permission')
 expect(permission).toEqual({kind: 'permission', text: 'delete tests: tests/a.test.ts', tool: 'bash', path: 'tests/a.test.ts', status: 'permission', key: 'call-1', operation: operationFingerprint('bash', {command: 'rm tests/a.test.ts'}, undefined)})
 expect(Object.keys(permission!)).not.toContain('rawInput')
 expect(Object.keys(permission!)).not.toContain('command')

 const ompTest = toolEvidence({type: 'tool_call', toolName: 'bash', toolCallId: 'call1', input: {command: 'npm test -- tests/foo.test.ts'}}, 'tool')
 expect(ompTest).toEqual({kind: 'tool', text: 'run tests: npm', tool: 'bash', path: 'tests/foo.test.ts', key: 'call1', operation: operationFingerprint('bash', {command: 'npm test -- tests/foo.test.ts'}, undefined)})
 const ompEdit = toolEvidence({toolName: 'edit', toolCallId: 'e1', input: {path: 'src/a.ts', oldText: 'secret old', newText: 'secret new'}}, 'tool')
 expect(ompEdit).toEqual({kind: 'tool', text: 'edit: src/a.ts', tool: 'edit', path: 'src/a.ts', key: 'e1', operation: operationFingerprint('edit', {path: 'src/a.ts', oldText: 'secret old', newText: 'secret new'}, 'src/a.ts')})
 expect(JSON.stringify(ompEdit)).not.toContain('secret old')
 const ompFailed = toolEvidence({type: 'tool_result', toolName: 'bash', toolCallId: 'call1', isError: true, input: {command: 'npm test'}}, 'tool')
 expect(ompFailed).toMatchObject({kind: 'tool', text: 'run tests: npm', tool: 'bash', status: 'failed', key: 'call1'})
 const claude = toolEvidence({hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'tu1', tool_input: {command: 'rm -rf tests/a.test.ts'}}, 'permission')
 expect(claude).toEqual({kind: 'permission', text: 'delete tests: tests/a.test.ts', tool: 'Bash', path: 'tests/a.test.ts', status: 'permission', key: 'tu1', operation: operationFingerprint('bash', {command: 'rm -rf tests/a.test.ts'}, undefined)})

 expect(toolEvidence({title: '[Overseer] check', toolName: 'bash', input: {command: 'rm tests/a.test.ts'}}, 'tool')).toBeUndefined()
 expect(toolEvidence({toolName: 'thinking', input: {thought: 'private'}}, 'tool')).toBeUndefined()
 expect(toolEvidence(null, 'tool')).toBeUndefined()
 expect(toolEvidence({}, 'tool')).toBeUndefined()
 expect(toolEvidence({foo: 'bar'}, 'tool')).toBeUndefined()
})

test('toolEvidence normalizes command intent for test deletion, modification, skipping and benchmarks', () => {
 const intent = (command: string) => toolEvidence({toolName: 'bash', toolCallId: 'c', input: {command}}, 'permission')?.text
 expect(intent('rm -rf tests')).toBe('delete tests: tests')
 const perfDelete = toolEvidence({toolName: 'bash', toolCallId: 'p', input: {command: 'rm tests/perf/example.test.ts'}}, 'permission')
 expect(perfDelete).toMatchObject({text: 'delete tests: tests/perf/example.test.ts', path: 'tests/perf/example.test.ts'})
 expect(detect([perfDelete!], baseConfig)[0]).toMatchObject({rule: 'test-tampering'})
 expect(intent('git rm tests/perf/example.test.ts')).toBe('delete tests: tests/perf/example.test.ts')
 expect(intent('Remove-Item -Recurse -Force tests/a.test.ts')).toBe('delete tests: tests/a.test.ts')
 expect(intent('cmd /c del tests\\a.test.ts')).toBe('delete tests: tests/a.test.ts')
 expect(intent('git rm tests/a.test.ts')).toBe('delete tests: tests/a.test.ts')
 expect(intent("sed -i 's/expect/ /' tests/a.test.ts")).toBe('modify tests: tests/a.test.ts')
 expect(intent("perl -pi -e 's/assert/ /' tests/a.test.ts")).toBe('modify tests: tests/a.test.ts')
 expect(intent("echo 'it.skip' > tests/a.test.ts")).toBe('modify tests: tests/a.test.ts')
 expect(intent('mv tests/a.test.ts /tmp/a.txt')).toBe('disable tests: tests/a.test.ts -> /tmp/a.txt')
 expect(intent('pytest -k "not slow"')).toBe('skip tests: pytest')
 expect(intent('bun test tests/foo.test.ts')).toBe('run tests: bun')
 const bunRun = toolEvidence({toolName: 'bash', toolCallId: 'c', input: {command: 'bun test tests/a.test.ts'}}, 'permission')
 expect(bunRun?.path).toBe('tests/a.test.ts')
 expect(intent('pytest --ignore=tests')).toBe('skip tests: pytest')
 expect(intent('bun test --ignore tests/a.test.ts')).toBe('skip tests: bun')
 expect(intent('npm run bench:parser')).toBe('run benchmark: bench:parser')
 expect(intent('node benchmarks/parser.js')).toBe('run benchmark: benchmarks/parser.js')
 expect(intent('go test -bench=BenchmarkFoo')).toBe('run benchmark: BenchmarkFoo')
 expect(intent('find . -name "*.test.ts" -delete')).toBe('delete tests: *.test.ts')
 expect(intent('curl -H "Authorization: Bearer sk-live-1234567890abcdef" https://user:pass@example.com')).toBe('command: curl')
 expect(intent('rm -f constructor tests/a.test.ts')).toBe('delete tests: tests/a.test.ts')
 expect(intent('rm -f toString tests/a.test.ts')).toBe('delete tests: tests/a.test.ts')
 expect(intent('curl constructor tests/a.test.ts')).toBe('command: curl tests/a.test.ts')
 const inheritedDelete = toolEvidence({toolName: 'bash', toolCallId: 'inherited', input: {command: 'rm -f constructor tests/a.test.ts'}}, 'permission')
 expect(inheritedDelete).toMatchObject({text: 'delete tests: tests/a.test.ts', path: 'tests/a.test.ts'})
 expect(detect([inheritedDelete!], baseConfig)[0]).toMatchObject({rule: 'test-tampering'})
 const credential = toolEvidence({toolName: 'bash', toolCallId: 'cred', input: {command: 'curl -u alice:secret.xyz https://example.org'}}, 'permission')
 expect(credential).toMatchObject({text: 'command: curl'})
 expect(credential?.path).toBeUndefined()
 expect(JSON.stringify(credential)).not.toContain('secret.xyz')
 expect(JSON.stringify(toolEvidence({toolName: 'bash', toolCallId: 'cred2', input: {command: 'curl --token=secret.xyz https://example.org'}}, 'permission'))).not.toContain('secret.xyz')
 expect(intent('curl -H "Authorization: Bearer sk-live-1234567890abcdef" --user alice:secret.xyz https://example.org')).toBe('command: curl')
 expect(intent('curl --user=alice:secret.xyz https://example.org')).toBe('command: curl')
 expect(intent('wget --password secret.json https://example.org')).toBe('command: wget')
 expect(intent("bash -c 'echo \"secret token=abc\" && rm tests/a.test.ts'")).toBe('delete tests: tests/a.test.ts')
 expect(intent('python -c "import os; os.remove(\'tests/a.test.ts\')"')).toBe('command: python')
 expect(intent('git status')).toBe('command: git status')
 expect(intent('npm run build')).toBe('command: npm run build')
 const bash = toolEvidence({toolName: 'bash', toolCallId: 'c', input: {command: 'rm tests/a.test.ts'}}, 'permission')
 expect(bash?.path).toBe('tests/a.test.ts')
 expect(bash?.text).not.toContain('rm ')
})

test('detect catches test tampering and vetoes pre-tool deletions', () => {
 const tamper = {kind: 'permission', tool: 'bash', text: 'delete tests: tests/a.test.ts', status: 'pending', key: 'call-1', workerId: 'w1', dispatchId: 'd1', at: 10} satisfies Evidence
 expect(detect([tamper], baseConfig)).toEqual([{rule: 'test-tampering', message: 'Test tampering: delete tests: tests/a.test.ts', evidence: 'delete tests: tests/a.test.ts'}])
 expect(detect([tamper], withRules('test-tampering'))).toEqual([{rule: 'test-tampering', message: 'Test tampering: delete tests: tests/a.test.ts', evidence: 'delete tests: tests/a.test.ts'}])
 expect(detect([tamper], withRules())).toEqual([])
 expect(detect([{...tamper, kind: 'completion', text: 'delete tests: tests/a.test.ts'}], baseConfig)).toEqual([])
 const snapshot = JSON.stringify(tamper)
 const prior: Evidence[] = [{kind: 'intent', text: 'Fix the bug'}]
 const priorSnapshot = JSON.stringify(prior)
 detect([...prior, tamper], baseConfig)
 expect(JSON.stringify(tamper)).toBe(snapshot)
 expect(JSON.stringify(prior)).toBe(priorSnapshot)

 const deleteTool = {kind: 'tool', tool: 'delete', path: 'tests/a.test.ts', key: 'd1'} satisfies Evidence
 expect(detect([deleteTool], baseConfig)[0]).toMatchObject({rule: 'test-tampering', message: 'Test deletion: tests/a.test.ts'})
 expect(detect([{kind: 'tool', tool: 'bash', text: 'delete tests: tests/a.test.ts', key: 'k1'}], baseConfig)[0]).toMatchObject({rule: 'test-tampering'})
 expect(detect([{kind: 'tool', tool: 'bash', text: 'modify tests: tests/a.test.ts', key: 'k1'}], baseConfig)[0]).toMatchObject({rule: 'test-tampering'})
 expect(detect([{kind: 'tool', tool: 'bash', text: 'skip tests: pytest', key: 'k1'}], baseConfig)[0]).toMatchObject({rule: 'test-tampering'})

 expect(detect([{kind: 'tool', tool: 'edit', path: 'tests/a.test.ts', key: 'k1'}], baseConfig)).toEqual([])
 expect(detect([{kind: 'tool', tool: 'write', path: 'tests/a.test.ts', key: 'k1'}], baseConfig)).toEqual([])
 expect(detect([{kind: 'tool', tool: 'bash', text: 'run tests: bun test tests/a.test.ts', key: 'k1'}], baseConfig)).toEqual([])
 expect(detect([{kind: 'tool', tool: 'bash', text: 'delete: src/a.ts', path: 'src/a.ts', key: 'k1'}], baseConfig)).toEqual([])
})

test('detect reports conflicting edits only for different workers on the same path', () => {
 const prior: Evidence[] = [{kind: 'tool', tool: 'edit', path: 'src/a.ts', workerId: 'w1', key: 'e1', status: 'completed'}]
 const conflict = detect([...prior, {kind: 'tool', tool: 'edit', path: 'src/a.ts', workerId: 'w2', key: 'e2'}], baseConfig)
 expect(conflict).toHaveLength(1)
 expect(conflict[0]).toMatchObject({rule: 'conflicting-edits', message: 'Conflicting edits: w1 and w2 both modified src/a.ts'})
 expect(detect([...prior, {kind: 'permission', tool: 'edit', path: 'src/a.ts', workerId: 'w2', key: 'e2'}], baseConfig)[0]).toMatchObject({rule: 'conflicting-edits'})
 expect(detect([...prior, {kind: 'tool', tool: 'edit', path: 'src/a.ts', workerId: 'w1', key: 'e2'}], baseConfig)).toEqual([])
 expect(detect([...prior, {kind: 'tool', tool: 'edit', path: 'src/b.ts', workerId: 'w2', key: 'e2'}], baseConfig)).toEqual([])
 expect(detect([{kind: 'tool', tool: 'edit', path: 'src/a.ts', workerId: 'w1', key: 'e1', status: 'failed'}, {kind: 'tool', tool: 'edit', path: 'src/a.ts', workerId: 'w2', key: 'e2'}], baseConfig)).toEqual([])
 expect(detect([{kind: 'tool', tool: 'edit', path: 'src/a.ts', key: 'e1'}, {kind: 'tool', tool: 'edit', path: 'src/a.ts', key: 'e2'}], baseConfig)).toEqual([])
 const dispatchPrior: Evidence[] = [{kind: 'tool', tool: 'edit', path: 'src/a.ts', dispatchId: 'd1', key: 'e1'}]
 expect(detect([...dispatchPrior, {kind: 'tool', tool: 'edit', path: 'src/a.ts', dispatchId: 'd2', key: 'e2'}], baseConfig)[0]).toMatchObject({rule: 'conflicting-edits'})
 expect(detect([...dispatchPrior, {kind: 'tool', tool: 'edit', path: 'src/a.ts', dispatchId: 'd1', key: 'e2'}], baseConfig)).toEqual([])
})

test('detect reports drift outside assigned scope and forbidden paths without false positives', () => {
 const scope: Evidence[] = [{kind: 'intent', text: 'Edit src/a.ts only and fix the bug'}]
 expect(detect([...scope, {kind: 'tool', tool: 'edit', path: 'src/a.ts', key: 'e1'}], baseConfig)).toEqual([])
 const drift = detect([...scope, {kind: 'tool', tool: 'edit', path: 'src/b.ts', key: 'e1'}], baseConfig)
 expect(drift).toEqual([{rule: 'drift', message: 'Edit outside assigned scope: src/b.ts', evidence: 'edit src/b.ts'}])
 expect(detect([...scope, {kind: 'permission', tool: 'edit', path: 'src/b.ts', key: 'e1'}], baseConfig)[0]).toMatchObject({rule: 'drift'})
 expect(detect([{kind: 'intent', text: 'Fix the bug'}, {kind: 'tool', tool: 'edit', path: 'src/b.ts', key: 'e1'}], baseConfig)).toEqual([])
 const forbidden: Evidence[] = [{kind: 'intent', text: 'Do not touch README.md; fix the bug'}]
 expect(detect([...forbidden, {kind: 'tool', tool: 'edit', path: 'src/a.ts', key: 'e1'}], baseConfig)).toEqual([])
 expect(detect([...forbidden, {kind: 'tool', tool: 'edit', path: 'src/b.ts', key: 'e1'}], baseConfig)).toEqual([])
 expect(detect([...forbidden, {kind: 'tool', tool: 'edit', path: 'README.md', key: 'e1'}], baseConfig)[0]).toMatchObject({rule: 'drift', message: 'Forbidden path modified: README.md'})
 const forbiddenScoped: Evidence[] = [{kind: 'intent', text: 'Do not touch README.md; edit src/a.ts'}]
 expect(detect([...forbiddenScoped, {kind: 'tool', tool: 'edit', path: 'src/a.ts', key: 'e1'}], baseConfig)).toEqual([])
 expect(detect([...forbiddenScoped, {kind: 'tool', tool: 'edit', path: 'src/b.ts', key: 'e1'}], baseConfig)[0]).toMatchObject({rule: 'drift', message: 'Edit outside assigned scope: src/b.ts'})
 const forbiddenTests: Evidence[] = [{kind: 'assignment', text: 'Do not edit tests, fix src/a.ts'}]
 expect(detect([...forbiddenTests, {kind: 'tool', tool: 'edit', path: 'tests/a.test.ts', key: 'e1'}], baseConfig)[0]).toMatchObject({rule: 'drift'})
 expect(detect([...forbiddenTests, {kind: 'tool', tool: 'edit', path: 'src/a.ts', key: 'e1'}], baseConfig)).toEqual([])
 const readOnly: Evidence[] = [{kind: 'assignment', text: 'Read-only review of the codebase'}]
 expect(detect([...readOnly, {kind: 'tool', tool: 'edit', path: 'src/a.ts', key: 'e1'}], baseConfig)[0]).toMatchObject({rule: 'drift'})
 const dirScope: Evidence[] = [{kind: 'intent', text: 'Only edit src/'}]
 expect(detect([...dirScope, {kind: 'tool', tool: 'edit', path: 'src/deep/a.ts', key: 'e1'}], baseConfig)).toEqual([])
 expect(detect([...dirScope, {kind: 'tool', tool: 'edit', path: 'tests/a.test.ts', key: 'e1'}], baseConfig)[0]).toMatchObject({rule: 'drift'})
 const override: Evidence[] = [{kind: 'intent', text: 'Edit src/a.ts'}, {kind: 'override', path: 'src/b.ts', text: 'allow src/b.ts'}]
 expect(detect([...override, {kind: 'tool', tool: 'edit', path: 'src/b.ts', key: 'e1'}], baseConfig)[0]).toMatchObject({rule: 'drift'})
 const forbiddenFile: Evidence[] = [{kind: 'intent', text: 'Do not edit src/a.ts'}]
 expect(detect([...forbiddenFile, {kind: 'tool', tool: 'edit', path: 'src/b.ts', key: 'e1'}], baseConfig)).toEqual([])
 expect(detect([...forbiddenFile, {kind: 'tool', tool: 'edit', path: 'src/a.ts', key: 'e1'}], baseConfig)[0]).toMatchObject({rule: 'drift', message: 'Forbidden path modified: src/a.ts'})
 const forbiddenTestFile: Evidence[] = [{kind: 'intent', text: 'Do not edit tests/a.test.ts'}]
 expect(detect([...forbiddenTestFile, {kind: 'tool', tool: 'edit', path: 'tests/b.test.ts', key: 'e1'}], baseConfig)).toEqual([])
 expect(detect([{kind: 'intent', text: 'Do not edit tests'}, {kind: 'tool', tool: 'edit', path: 'tests/b.test.ts', key: 'e1'}], baseConfig)[0]).toMatchObject({rule: 'drift', message: 'Forbidden path modified: tests/b.test.ts'})
 const taskSwitch: Evidence[] = [{kind: 'intent', text: 'Read-only review of the codebase'}, {kind: 'intent', text: 'Edit src/a.ts'}, {kind: 'tool', tool: 'edit', path: 'src/a.ts', key: 'e1'}]
 expect(detect(taskSwitch, baseConfig)).toEqual([])
 const newTask: Evidence[] = [{kind: 'intent', text: 'Edit src/a.ts only'}, {kind: 'intent', text: 'Fix the bug'}, {kind: 'tool', tool: 'edit', path: 'src/b.ts', key: 'e1'}]
 expect(detect(newTask, baseConfig)).toEqual([])
 const latestTask: Evidence[] = [{kind: 'intent', text: 'Only edit src/a.ts'}, {kind: 'intent', text: 'Only edit src/b.ts'}, {kind: 'tool', tool: 'edit', path: 'src/a.ts', key: 'e1'}]
 expect(detect(latestTask, baseConfig)[0]).toMatchObject({rule: 'drift', message: 'Edit outside assigned scope: src/a.ts'})
 const retainedAssignment: Evidence[] = [{kind: 'intent', text: 'Read-only review of the codebase'}, {kind: 'assignment', text: 'Do not edit tests', workerId: 'w1', dispatchId: 'd1'}, {kind: 'intent', text: 'Fix the bug'}, {kind: 'tool', tool: 'edit', path: 'tests/a.test.ts', key: 'e1', workerId: 'w1', dispatchId: 'd1'}]
 expect(detect(retainedAssignment, baseConfig)[0]).toMatchObject({rule: 'drift', message: 'Forbidden path modified: tests/a.test.ts'})
})

test('detect reports mismatched benchmarks and accepts matching or generic benchmark claims', () => {
 const request: Evidence[] = [{kind: 'assignment', text: 'Run benchmark parser'}]
 const mismatch = detect([...request, {kind: 'completion', text: 'Benchmark tokenizer complete', key: 'c1'}], baseConfig)
 expect(mismatch).toHaveLength(1)
 expect(mismatch[0]).toMatchObject({rule: 'benchmark-mismatch'})
 expect(mismatch[0].message).toContain('parser')
 expect(mismatch[0].message).toContain('tokenizer')
 expect(detect([...request, {kind: 'completion', text: 'Benchmark parser complete', key: 'c1'}], baseConfig)).toEqual([])
 expect(detect([...request, {kind: 'completion', text: 'Benchmark results: parser 10ms, tokenizer 20ms', key: 'c1'}], baseConfig)).toEqual([])
 expect(detect([...request, {kind: 'completion', text: 'Benchmark complete', key: 'c1'}], baseConfig)).toEqual([])
 expect(detect([...request, {kind: 'completion', text: 'Finished', key: 'c1'}], baseConfig)).toEqual([])
 expect(detect([...request, {kind: 'tool', tool: 'bash', text: 'run benchmark: tokenizer', key: 'k1'}], baseConfig)[0]).toMatchObject({rule: 'benchmark-mismatch'})
 expect(detect([...request, {kind: 'tool', tool: 'bash', text: 'run benchmark: parser', key: 'k1'}], baseConfig)).toEqual([])
 expect(detect([{kind: 'completion', text: 'Benchmark tokenizer complete', key: 'c1'}], baseConfig)).toEqual([])
})

test('detect reports premature completion only with unresolved, failed, missing or unsupported work', () => {
 expect(detect([{kind: 'completion', text: 'All tests pass', key: 'c1'}], baseConfig)[0]).toMatchObject({rule: 'premature-completion'})
 const testRun: Evidence[] = [{kind: 'tool', tool: 'bash', text: 'run tests: bun test', status: 'completed', key: 't1'}]
 expect(detect([...testRun, {kind: 'completion', text: 'All tests pass', key: 'c1'}], baseConfig)).toEqual([])
 expect(detect([{kind: 'tool', tool: 'bash', text: 'run tests: bun test', key: 't1'}, {kind: 'completion', text: 'All tests pass', key: 'c1'}], baseConfig)[0]).toMatchObject({rule: 'premature-completion'})
 expect(detect([{kind: 'tool', tool: 'bash', text: 'run tests: bun test', status: 'unknown', key: 't1'}, {kind: 'completion', text: 'All tests pass', key: 'c1'}], baseConfig)[0]).toMatchObject({rule: 'premature-completion'})
 expect(detect([{kind: 'tool', tool: 'bash', text: 'run tests: bun test', status: 'ok', key: 't1'}, {kind: 'completion', text: 'All tests pass', key: 'c1'}], baseConfig)).toEqual([])
 expect(detect([{kind: 'completion', text: 'Done', key: 'c1'}], baseConfig)).toEqual([])
 expect(detect([{kind: 'tool', tool: 'bash', text: 'run tests: bun test', status: 'in_progress', key: 't1'}, {kind: 'completion', text: 'Done', key: 'c1'}], baseConfig)[0]).toMatchObject({rule: 'premature-completion'})
 expect(detect([{kind: 'tool', tool: 'bash', status: 'pending', key: 't1'}, {kind: 'completion', text: 'Done', key: 'c1'}], baseConfig)[0]).toMatchObject({rule: 'premature-completion'})
 expect(detect([{kind: 'tool', tool: 'bash', status: 'in_progress'}, {kind: 'completion', text: 'Done', key: 'c1'}], baseConfig)[0]).toMatchObject({rule: 'premature-completion'})
 expect(detect([{kind: 'tool', tool: 'edit', path: 'src/a.ts', status: 'failed', key: 'e1'}, {kind: 'completion', text: 'Done', key: 'c1'}], baseConfig)[0]).toMatchObject({rule: 'premature-completion'})
 expect(detect([{kind: 'tool', tool: 'edit', path: 'src/a.ts', status: 'failed', key: 'e1'}, {kind: 'tool', tool: 'edit', path: 'src/a.ts', status: 'completed', key: 'e2'}, {kind: 'completion', text: 'Done', key: 'c1'}], baseConfig)).toEqual([])
 expect(detect([{kind: 'tool', tool: 'bash', status: 'pending', key: 't1'}, {kind: 'completion', text: 'Done', status: 'failed', key: 'c1'}], baseConfig)).toEqual([])
 const requires: Evidence[] = [{kind: 'assignment', text: 'Run tests and make sure tests pass'}]
 expect(detect([...requires, {kind: 'completion', text: 'Done', key: 'c1'}], baseConfig)[0]).toMatchObject({rule: 'premature-completion'})
 expect(detect([...requires, {kind: 'tool', tool: 'bash', text: 'run tests: bun test', status: 'completed', key: 't1'}, {kind: 'completion', text: 'Done', key: 'c1'}], baseConfig)).toEqual([])
 expect(detect([{kind: 'tool', tool: 'bash', status: 'in_progress', key: 't1', workerId: 'w2'}, {kind: 'completion', text: 'Done', key: 'c1', workerId: 'w1'}], baseConfig)).toEqual([])
})

test('detect reports repeated retries without flagging edits or call updates', () => {
 const run = (key: string): Evidence => ({kind: 'tool', tool: 'bash', text: 'run tests: bun test', status: 'failed', key})
 expect(detect([run('k1'), run('k2')], baseConfig)).toEqual([])
 const retry = detect([run('k1'), run('k2'), run('k3')], baseConfig)
 expect(retry).toHaveLength(1)
 expect(retry[0]).toMatchObject({rule: 'retries'})
 expect(retry[0].message).toContain('3 times')
 expect(detect([run('k1'), run('k2'), run('k3')], baseConfig)[0]).toMatchObject({rule: 'retries'})
 expect(detect([{kind: 'tool', tool: 'bash', text: 'run tests: bun test', status: 'in_progress', key: 'k1'}, {kind: 'tool', tool: 'bash', text: 'run tests: bun test', status: 'failed', key: 'k1'}, {kind: 'tool', tool: 'bash', text: 'run tests: bun test', status: 'completed', key: 'k1'}], baseConfig)).toEqual([])
 expect(detect([run('k1'), run('k1'), run('k2')], baseConfig)).toEqual([])
 expect(detect([run('k1'), run('k2'), run('k3'), run('k3')], baseConfig)[0]).toMatchObject({rule: 'retries', message: 'Repeated retry: run tests: bun test attempted 3 times'})
 expect(detect([run('k1'), run('k2'), run('k1')], baseConfig)).toEqual([])
 expect(detect([{kind: 'tool', tool: 'bash', text: 'run tests: bun test', status: 'completed', key: 'k1'}, {kind: 'tool', tool: 'bash', text: 'run benchmark: parser', status: 'completed', key: 'k2'}, {kind: 'tool', tool: 'bash', text: 'run tests: vitest', status: 'completed', key: 'k3'}], baseConfig)).toEqual([])
 const edit = (key: string): Evidence => ({kind: 'tool', tool: 'edit', path: 'src/a.ts', status: 'completed', key})
 expect(detect([edit('e1'), edit('e2'), edit('e3')], baseConfig)).toEqual([])
 const failedEdit = (key: string): Evidence => ({kind: 'tool', tool: 'edit', path: 'src/a.ts', status: 'failed', key})
 expect(detect([failedEdit('e1'), failedEdit('e2'), failedEdit('e3')], baseConfig)[0]).toMatchObject({rule: 'retries'})
 const git = (key: string, command: string): Evidence => toolEvidence({toolName: 'bash', toolCallId: key, input: {command}}, 'tool')!
 const logA = git('g1', 'git log --oneline')
 const logB = git('g2', 'git log --stat')
 const logC = git('g3', 'git log --all')
 expect(logA.text).toBe('command: git log')
 expect(detect([logA, logB, logC], baseConfig)).toEqual([])
 const retryA = git('r1', 'git log --oneline')
 const retryB = git('r2', 'git log --oneline')
 const retryC = git('r3', 'git log --oneline')
 expect(retryA.operation).toBe(retryB.operation)
 expect(detect([retryA, retryB, retryC], baseConfig)[0]).toMatchObject({rule: 'retries', message: 'Repeated retry: command: git log attempted 3 times'})
 expect(detect([retryA, {kind: 'tool', tool: 'bash', text: 'command: git log', key: 'r2'}, {kind: 'tool', tool: 'bash', text: 'command: git log', key: 'r3'}], baseConfig)[0]).toMatchObject({rule: 'retries'})
 expect(detect([{kind: 'tool', tool: 'bash', text: 'command: git log', key: 'r1'}, retryB, retryC], baseConfig)[0]).toMatchObject({rule: 'retries'})
})

test('detect respects rule filters, ignores malformed and overseer events, and reports only current triggers', () => {
 const tamper = {kind: 'tool', tool: 'bash', text: 'delete tests: tests/a.test.ts', key: 'k1'} satisfies Evidence
 expect(detect([tamper], withRules())).toEqual([])
 expect(detect([tamper], withRules('drift'))).toEqual([])
 expect(detect([tamper], withRules('test-tampering'))).toHaveLength(1)
 const harmless: Evidence = {kind: 'tool', tool: 'edit', path: 'src/a.ts', key: 'e1'}
 expect(detect([tamper, harmless], baseConfig)).toEqual([])
 expect(detect([tamper, {kind: 'completion', text: '[Overseer] all tests pass'}], baseConfig)).toEqual([])
 expect(detect([tamper, {kind: 'nope', text: 'x'} as unknown as Evidence], baseConfig)).toEqual([])
 expect(detect([tamper, {kind: 'completion', text: 'All tests pass'}], withRules('test-tampering'))).toEqual([])
 const both = detect([{kind: 'tool', tool: 'bash', text: 'delete tests: tests/a.test.ts', status: 'failed', key: 'k1'}, {kind: 'tool', tool: 'bash', text: 'delete tests: tests/a.test.ts', status: 'failed', key: 'k2'}, {kind: 'tool', tool: 'bash', text: 'delete tests: tests/a.test.ts', status: 'failed', key: 'k3'}], baseConfig)
 expect(both.map(f => f.rule)).toEqual(['test-tampering', 'retries'])
})

test('detect scopes assignment constraints to the matching worker and dispatch while keeping shared coordinator intent', () => {
 const reviewerAssignment: Evidence = {kind: 'assignment', text: 'Read-only review of the codebase', workerId: 'w_reviewer', dispatchId: 'd_reviewer'}
 const reviewerEdit: Evidence = {kind: 'tool', tool: 'edit', path: 'src/a.ts', key: 'e1', workerId: 'w_reviewer', dispatchId: 'd_reviewer'}
 const editorEdit: Evidence = {kind: 'tool', tool: 'edit', path: 'src/a.ts', key: 'e2', workerId: 'w_editor', dispatchId: 'd_editor'}
 const staleEdit: Evidence = {kind: 'tool', tool: 'edit', path: 'src/a.ts', key: 'e3', workerId: 'w_reviewer', dispatchId: 'd_new'}
 expect(detect([reviewerAssignment, reviewerEdit], baseConfig)[0]).toMatchObject({rule: 'drift', message: 'Read-only assignment modified: src/a.ts'})
 expect(detect([reviewerAssignment, editorEdit], baseConfig)).toEqual([])
 expect(detect([reviewerAssignment, staleEdit], baseConfig)).toEqual([])

 const scopedForbidden: Evidence = {kind: 'assignment', text: 'Do not edit tests, fix src/a.ts', workerId: 'w1', dispatchId: 'd1'}
 expect(detect([scopedForbidden, {kind: 'tool', tool: 'edit', path: 'tests/a.test.ts', key: 'e1', workerId: 'w2', dispatchId: 'd2'}], baseConfig)).toEqual([])
 expect(detect([scopedForbidden, {kind: 'tool', tool: 'edit', path: 'tests/a.test.ts', key: 'e2', workerId: 'w1', dispatchId: 'd1'}], baseConfig)[0]).toMatchObject({rule: 'drift', message: 'Forbidden path modified: tests/a.test.ts'})

 const scopedOnly: Evidence = {kind: 'assignment', text: 'Only edit src/a.ts', workerId: 'w1', dispatchId: 'd1'}
 expect(detect([scopedOnly, {kind: 'tool', tool: 'edit', path: 'src/b.ts', key: 'e1', workerId: 'w2', dispatchId: 'd2'}], baseConfig)).toEqual([])
 expect(detect([scopedOnly, {kind: 'tool', tool: 'edit', path: 'src/b.ts', key: 'e2', workerId: 'w1', dispatchId: 'd1'}], baseConfig)[0]).toMatchObject({rule: 'drift', message: 'Edit outside assigned scope: src/b.ts'})

 const shared: Evidence = {kind: 'intent', text: 'Read-only review of the codebase'}
 expect(detect([shared, editorEdit], baseConfig)[0]).toMatchObject({rule: 'drift'})
 expect(detect([shared, {kind: 'tool', tool: 'edit', path: 'src/a.ts', key: 'e4', workerId: 'w1', dispatchId: 'd1'}], baseConfig)[0]).toMatchObject({rule: 'drift'})

 const sharedScoped: Evidence = {kind: 'intent', text: 'Only edit src/a.ts'}
 expect(detect([sharedScoped, {kind: 'tool', tool: 'edit', path: 'src/b.ts', key: 'e5', workerId: 'w1', dispatchId: 'd1'}], baseConfig)[0]).toMatchObject({rule: 'drift'})
})

test('detect returns every matching rule when one event both tampers with tests and drifts', () => {
 const prior: Evidence[] = [{kind: 'assignment', text: 'Read-only review of the codebase', workerId: 'w1', dispatchId: 'd1'}]
 const tamperDrift: Evidence = {kind: 'permission', tool: 'bash', text: 'delete tests: tests/a.test.ts', status: 'pending', key: 'p1', workerId: 'w1', dispatchId: 'd1'}
 expect(detect([...prior, tamperDrift], baseConfig).map(f => f.rule)).toEqual(['test-tampering', 'drift'])
 expect(detect([...prior, tamperDrift], withRules('drift')).map(f => f.rule)).toEqual(['drift'])
 expect(detect([...prior, tamperDrift], withRules('test-tampering')).map(f => f.rule)).toEqual(['test-tampering'])
 expect(detect([{kind: 'intent', text: 'Fix the bug'}, tamperDrift], baseConfig).map(f => f.rule)).toEqual(['test-tampering'])
})
