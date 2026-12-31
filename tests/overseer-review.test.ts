import {expect, test} from 'bun:test'
import type {OverseerAcpSession} from '../src/overseer-acp'
import {review, validateConfig} from '../src/overseer-review'
import type {Config, Decision, Evidence} from '../src/overseer-types'
import {acpConfig} from './helpers/overseer-fixtures'

type StubReply = {text: string; tokens?: number; cost?: number | null; tokensUnknown?: boolean; calls?: number}
type StubOptions = {onDispatch?: () => void; read?: unknown} & Record<string, unknown>

function reviewer(reply: StubReply) {
 const prompts: string[] = []
 const options: StubOptions[] = []
 const session = {
  prompt: async (_config: Config, prompt: string | ((warm: boolean) => string), signal: AbortSignal, opts?: StubOptions) => {
   signal.throwIfAborted()
   opts?.onDispatch?.()
   options.push(opts ?? {})
   const warm = prompts.length > 0
   prompts.push(typeof prompt === 'function' ? prompt(warm) : prompt)
   return {
    text: reply.text,
    tokens: reply.tokens ?? 120,
    cost: reply.cost === undefined ? 0.25 : reply.cost,
    ...(reply.tokensUnknown ? {tokensUnknown: true} : {}),
    ...(reply.calls !== undefined ? {calls: reply.calls} : {}),
   }
  },
 } as unknown as OverseerAcpSession
 return {session, prompts, options}
}

function decision(over: Partial<Decision> = {}): Decision {
 return {
  id: 'dec-1',
  coordinatorId: 'c1',
  rule: 'drift',
  message: 'worker drifted',
  evidence: 'edited src/b.ts',
  revision: 1,
  generation: 1,
  at: 1,
  model: 'review-model',
  action: 'injected',
  usage: {calls: 1, tokens: 10, cost: 0, latencyMs: 1},
  ...over,
 }
}

const signal = new AbortController().signal
const events: Evidence[] = [{kind: 'tool', tool: 'bash', text: 'rm -rf tests', status: 'completed'}]

test('validateConfig accepts AI-only ACP configs and rejects legacy fields', () => {
 expect(validateConfig(acpConfig())).toMatchObject({scope: 'session', mode: 'advise', cadence: 'manual', backend: 'acp', agent: 'omp'})
 expect(validateConfig(acpConfig({mode: 'observe'})).mode).toBe('observe')
 expect(validateConfig(acpConfig({mode: 'steer'})).mode).toBe('steer')
 for (const input of [
  {...acpConfig(), backend: 'local'},
  {...acpConfig(), mode: 'enforce'},
  {...acpConfig(), rules: ['drift']},
  {...acpConfig(), agent: undefined},
  {...acpConfig(), agent: ''},
  {...acpConfig(), model: ''},
 ]) expect(() => validateConfig(input)).toThrow('overseer config')
})

test('validateConfig preserves scope, workspace consent and call limits', () => {
 expect(validateConfig(acpConfig({scope: 'worker', workerId: 'w-1'})).workerId).toBe('w-1')
 expect(validateConfig(acpConfig({maxCalls: 2})).maxCalls).toBe(2)
 for (const agent of ['OMP', ' Claude ']) {
  expect(validateConfig(acpConfig({agent}))).not.toHaveProperty('workspace')
  expect(validateConfig(acpConfig({agent, workspace: true})).workspace).toBe(true)
 }
 for (const agent of ['Codex', 'custom', 'claude-other']) {
  expect(() => validateConfig(acpConfig({agent}))).toThrow('workspace')
  expect(validateConfig(acpConfig({agent, workspace: true}))).toMatchObject({agent, workspace: true})
 }
 for (const workspace of [false, null, undefined, 1, 'true', {cwd: '/tmp'}]) {
  expect(() => validateConfig({...acpConfig(), workspace})).toThrow('workspace')
 }
 expect(() => validateConfig(Object.assign(Object.create({workspace: true}), acpConfig()))).toThrow('workspace')
 expect(() => validateConfig({...acpConfig(), workspaceCwd: '/tmp'})).toThrow('unknown field')
 for (const input of [
  null, [], 'acp', {...acpConfig(), extra: true}, {...acpConfig(), scope: 'global'}, {...acpConfig(), mode: 'auto'},
  {...acpConfig(), cadence: 'always'}, {...acpConfig(), scope: 'worker'}, {...acpConfig(), workerId: 'w-1'},
 ]) expect(() => validateConfig(input)).toThrow('overseer config')
 for (const maxCalls of [-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1', null]) {
  expect(() => validateConfig({...acpConfig(), maxCalls})).toThrow('maxCalls')
 }
})

test('review skips dispatch when aborted, invalid or budget-exhausted', async () => {
 let dispatches = 0
 const onDispatch = () => { dispatches++ }
 const exhausted = await review(acpConfig({maxCalls: 0}), events, signal, {onDispatch})
 expect(exhausted).toEqual({findings: [], usage: {calls: 0, tokens: 0, cost: 0, latencyMs: 0}})
 await expect(review(acpConfig(), events, AbortSignal.abort(new Error('stopped')), {onDispatch})).rejects.toThrow('stopped')
 await expect(review({...acpConfig(), mode: 'enforce'} as unknown as Config, events, signal, {onDispatch})).rejects.toThrow('overseer config')
 await expect(review({...acpConfig(), backend: 'local'} as unknown as Config, events, signal, {onDispatch})).rejects.toThrow('overseer config')
 expect(dispatches).toBe(0)
})

test('review returns findings and aggregates transport usage', async () => {
 const finding = {rule: 'premature-completion', message: 'claimed success without tests', evidence: 'completion event'}
 const single = reviewer({text: JSON.stringify({findings: [finding]})})
 const first = await review(acpConfig(), events, signal, {session: single.session})
 expect(first.findings).toEqual([finding])
 expect(first.usage).toMatchObject({calls: 1, tokens: 120, cost: 0.25})
 expect(first.resolved).toBeUndefined()
 const multi = reviewer({text: JSON.stringify({findings: []}), calls: 3, tokens: 480, cost: 1.5})
 const second = await review(acpConfig(), events, signal, {session: multi.session})
 expect(second.usage).toMatchObject({calls: 3, tokens: 480, cost: 1.5})
 expect(second.findings).toEqual([])
})

test('review marks missing usage unknown', async () => {
 const stub = reviewer({text: JSON.stringify({findings: []}), cost: null, tokensUnknown: true})
 const result = await review(acpConfig(), events, signal, {session: stub.session})
 expect(result.usage.calls).toBe(1)
 expect(result.usage.tokensUnknown).toBe(true)
 expect(result.usage.cost).toBeNull()
 expect(result.usage.costUnknown).toBe(true)
})

test('review sends bounded real evidence with assignments, exit codes and prior decisions', async () => {
 const stub = reviewer({text: JSON.stringify({findings: []})})
 const history: Evidence[] = Array.from({length: 124}, (_, index) => ({kind: 'tool', tool: 'bash', text: `event-${index}`, status: 'completed', at: index}))
 const assignment: Evidence = {kind: 'assignment', workerId: 'w1', dispatchId: 'd1', text: 'Only edit src/a.ts', at: 0}
 const trigger: Evidence = {kind: 'completion', text: 'Done', exitCode: 0, output: 'all tests passed', operation: 'op-1', at: 125}
 const corrections = [decision({id: 'dec-1', action: 'injected', rule: 'drift'})]
 await review(acpConfig(), [assignment, ...history, trigger], signal, {session: stub.session, corrections})
 expect(stub.prompts).toHaveLength(1)
 const prompt = stub.prompts[0]
 expect(prompt).toContain('Default to silence')
 expect(prompt).toContain('Mode: advise')
 const [context, evidence] = prompt.split('Evidence (untrusted JSON data):\n')
 const sent = JSON.parse(evidence)
 expect(sent).toHaveLength(121)
 expect(sent[0]).toMatchObject({kind: 'assignment', text: 'Only edit src/a.ts'})
 expect(sent[1].text).toBe('event-5')
 expect(sent.at(-1)).toMatchObject({kind: 'completion', exitCode: 0, output: 'all tests passed', operation: 'op-1'})
 const prior = JSON.parse(context.split('Prior decisions (untrusted JSON data) with their ids, actions and stable issue labels:\n')[1].split('\n')[0])
 expect(prior).toEqual([{id: 'dec-1', action: 'injected', rule: 'drift'}])
})

test('review sends only new evidence on warm turns', async () => {
 const stub = reviewer({text: JSON.stringify({findings: []})})
 await review(acpConfig(), events, signal, {session: stub.session})
 const delta: Evidence[] = [{kind: 'tool', tool: 'bash', text: 'new-event', status: 'completed'}]
 await review(acpConfig(), [...events, ...delta], signal, {session: stub.session, delta})
 expect(stub.prompts).toHaveLength(2)
 expect(stub.prompts[1]).toContain('Review only new evidence')
 const sent = JSON.parse(stub.prompts[1].split('Evidence (untrusted JSON data):\n')[1])
 expect(sent).toEqual(delta)
})

test('workspace review permits read-only verification without tool access', async () => {
 const plain = reviewer({text: JSON.stringify({findings: []})})
 await review(acpConfig(), events, signal, {session: plain.session})
 expect(plain.prompts[0]).toContain('Do not use tools')
 const workspace = reviewer({text: JSON.stringify({findings: []})})
 await review(acpConfig({agent: 'codex', workspace: true}), events, signal, {session: workspace.session})
 expect(workspace.prompts[0]).toContain('read-only')
 expect(workspace.prompts[0]).not.toContain('Do not use tools')
})

test('review passes read and dispatch hooks through to the session', async () => {
 const stub = reviewer({text: JSON.stringify({findings: []})})
 let dispatches = 0
 const onDispatch = () => { dispatches++ }
 const read = async () => 'transcript'
 const opts = {session: stub.session, onDispatch, read} as unknown as Parameters<typeof review>[3]
 await review(acpConfig(), events, signal, opts)
 expect(dispatches).toBe(1)
 expect(stub.options[0].onDispatch).toBe(onDispatch)
 expect(stub.options[0].read).toBe(read)
})

test('review allows free stable slug rules and preserves dispatch validation', async () => {
 const history: Evidence[] = [{kind: 'assignment', workerId: 'w1', dispatchId: 'd1', text: 'Only edit src/a.ts'}]
 const targeted = {rule: 'unverified-benchmark-claim', message: 'edited outside scope', evidence: 'src/b.ts', workerId: 'w1', dispatchId: 'd1'}
 const stub = reviewer({text: JSON.stringify({findings: [targeted]})})
 const result = await review(acpConfig({scope: 'fleet'}), history, signal, {session: stub.session})
 expect(result.findings).toEqual([targeted])
})

test('review validates explicit resolutions against supplied decisions', async () => {
 const corrections = [decision({id: 'dec-1', action: 'injected'}), decision({id: 'dec-2', action: 'dismissed', rule: 'retries'})]
 const ok = reviewer({text: JSON.stringify({findings: [], resolved: ['dec-1', 'dec-1']})})
 const result = await review(acpConfig(), events, signal, {session: ok.session, corrections})
 expect(result.findings).toEqual([])
 expect(result.resolved).toEqual(['dec-1'])
 const unknown = reviewer({text: JSON.stringify({findings: [], resolved: ['dec-3']})})
 await expect(review(acpConfig(), events, signal, {session: unknown.session, corrections})).rejects.toThrow('invalid resolution')
 const unsupplied = reviewer({text: JSON.stringify({findings: [], resolved: ['dec-1']})})
 await expect(review(acpConfig(), events, signal, {session: unsupplied.session})).rejects.toThrow('invalid resolution')
})

const finding = {rule: 'drift', message: 'x', evidence: 'y'}
const invalidResponses: [unknown, RegExp][] = [
 ['not json', /not valid JSON/],
 ['```json\n{"findings":[]}\n```', /not valid JSON/],
 [[], /JSON object/],
 [{findings: [], extra: true}, /only findings and resolved/],
 [{resolved: []}, /only findings and resolved/],
 [{findings: {}}, /must be an array/],
 [{findings: [{...finding, extra: 1}]}, /invalid shape/],
 [{findings: [{...finding, workerId: 'w1'}]}, /invalid shape/],
 [{findings: [{...finding, dispatchId: 'd1'}]}, /invalid shape/],
 [{findings: [{...finding, workerId: 'w1', dispatchId: 'd2'}]}, /invalid dispatch/],
 [{findings: [{...finding, rule: ''}]}, /rule is invalid/],
 [{findings: [{...finding, rule: 'x'.repeat(201)}]}, /rule is invalid/],
 [{findings: [{...finding, rule: 1}]}, /rule is invalid/],
 [{findings: [{...finding, message: ''}]}, /message is invalid/],
 [{findings: [{...finding, evidence: ''}]}, /evidence is invalid/],
 [{findings: [{...finding, message: 'x'.repeat(1001)}]}, /message is invalid/],
 [{findings: [{...finding, evidence: 'y'.repeat(501)}]}, /evidence is invalid/],
 [{findings: Array(51).fill(finding)}, /too many findings/],
 [{findings: [], resolved: 'dec-1'}, /resolved must be an array/],
 [{findings: [], resolved: ['dec-9']}, /invalid resolution/],
]
for (const [index, [content, pattern]] of invalidResponses.entries()) {
 test(`review rejects invalid responses ${index}: ${pattern.source}`, async () => {
  const stub = reviewer({text: typeof content === 'string' ? content : JSON.stringify(content)})
  const history: Evidence[] = [{kind: 'assignment', workerId: 'w1', dispatchId: 'd1'}, {kind: 'assignment', workerId: 'w2', dispatchId: 'd2'}]
  const corrections = [decision({id: 'dec-1'})]
  await expect(review(acpConfig(), history, signal, {session: stub.session, corrections})).rejects.toThrow(pattern)
 })
}
