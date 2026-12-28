import {afterEach, expect, test} from 'bun:test'
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {reviewAcp} from '../src/monitor-acp'
import type {AgentSpec} from '../src/agent-registry'
import type {Config} from '../src/monitor-types'

const fixture = join(process.cwd(), 'tests', 'helpers', 'monitor-acp.ts')
const scratch: string[] = []

afterEach(() => {
 while (scratch.length) rmSync(scratch.pop()!, {recursive: true, force: true})
})

function config(patch: Partial<Config> = {}): Config {
 return {scope: 'session', mode: 'advise', cadence: 'manual', backend: 'acp', model: 'review-model', agent: 'omp', effort: 'high', ...patch}
}

function reviewer(agent: string, mode: string, extraArgs: string[] = []) {
 const dir = mkdtempSync(join(tmpdir(), 'tern-monitor-test-'))
 scratch.push(dir)
 const recordPath = join(dir, 'record.jsonl')
 const settingsPath = join(dir, 'settings.json')
 const spec: AgentSpec = {
  id: agent,
  name: agent,
  source: 'custom',
  command: process.execPath,
  args: [fixture, mode, recordPath, ...extraArgs],
  ready: true,
 }
 return {settingsPath, agentOverrides: [spec], recordPath}
}

function events(recordPath: string): any[] {
 if (!existsSync(recordPath)) return []
 const out: any[] = []
 for (const line of readFileSync(recordPath, 'utf8').split('\n')) {
  if (!line.trim()) continue
  try {
   out.push(JSON.parse(line))
  } catch {}
 }
 return out
}

function setEnv(values: Record<string, string | undefined>) {
 const prior = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]))
 for (const [key, value] of Object.entries(values)) {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
 }
 return () => {
  for (const [key, value] of Object.entries(prior)) {
   if (value === undefined) delete process.env[key]
   else process.env[key] = value
  }
 }
}

async function waitForEvent(recordPath: string, type: string) {
 const deadline = Date.now() + 3000
 while (Date.now() < deadline) {
  const event = events(recordPath).find(item => item.type === type)
  if (event) return event
  await Bun.sleep(10)
 }
 throw new Error(`timed out waiting for ${type}`)
}

test('omp reviewer runs tool-free in an empty temp dir with a clean environment and confirmed model and effort', async () => {
 const restore = setEnv({MONITOR_TEST_SECRET: 'secret', TERN_ORCH_BROKER: 'broker.json', TERN_ORCH_MCP_URL: 'http://mcp', CODEX_CONFIG: '{"approval_policy":"never"}'})
 try {
  const opts = reviewer('omp', 'ok', ['--auto-approve', '--tools=bash', '--mcp-config=inherited'])
  const result = await reviewAcp(config(), 'review prompt', new AbortController().signal, opts)
  expect(result).toEqual({text: '{"findings":[]}', tokens: 18, cost: 0.25})
  const log = events(opts.recordPath)
  const start = log.find(event => event.type === 'start')
  expect(start.entries).toEqual([])
  expect(start.cwd).toBe(log.find(event => event.type === 'session/new').params.cwd)
  expect(existsSync(start.cwd)).toBe(false)
  expect(start.argv).toContain('--no-tools')
  expect(start.argv).toContain('--tools=')
  expect(start.argv).toContain('--approval-mode=always-ask')
  for (const flag of ['--no-extensions', '--no-skills', '--no-rules', '--no-context-files', '--no-lsp', '--no-pty', '--no-session', '--untrusted-project']) {
   expect(start.argv).toContain(flag)
  }
  for (const flag of ['--auto-approve', '--tools=bash', '--mcp-config=inherited']) expect(start.argv).not.toContain(flag)
  expect(start.forbiddenEnv).toEqual({broker: null, mcp: null, secret: null, codex: null})
  expect(start.envKeys.some((key: string) => key.startsWith('TERN_') || key === 'MONITOR_TEST_SECRET' || key === 'CODEX_CONFIG')).toBe(false)
  expect(start.envKeys.some((key: string) => key.toUpperCase() === 'PATH')).toBe(true)
  expect(start.envKeys.some((key: string) => key === 'USERPROFILE' || key === 'HOME')).toBe(true)
  const session = log.find(event => event.type === 'session/new')
  expect(session.params.mcpServers).toEqual([])
  expect(log.filter(event => event.type === 'set_config_option').map(event => [event.params.configId, event.params.value])).toEqual([
   ['model', 'review-model'],
   ['reasoning_effort', 'high'],
  ])
  expect(log.find(event => event.type === 'prompt').params.prompt).toEqual([{type: 'text', text: 'review prompt'}])
 } finally {
  restore()
 }
})

test('claude reviewer uses tool-free session metadata and denies permissions and client requests', async () => {
 const opts = reviewer('claude', 'permission')
 const result = await reviewAcp(config({agent: 'claude'}), 'review prompt', new AbortController().signal, opts)
 expect(result).toEqual({text: '{"findings":[]}', tokens: 18, cost: 0.25})
 const log = events(opts.recordPath)
 const params = log.find(event => event.type === 'session/new').params
 expect(params.mcpServers).toEqual([])
 expect(params._meta.claudeCode.options).toEqual({
  tools: [],
  disallowedTools: ['mcp__*'],
  mcpServers: {},
  settingSources: [],
  strictMcpConfig: true,
  allowDangerouslySkipPermissions: false,
  skills: [],
 })
 expect(log.find(event => event.type === 'permission-response').response).toEqual({outcome: {outcome: 'selected', optionId: 'deny'}})
 expect(log.find(event => event.type === 'fs-response').response.code).toBe(-32601)
})

test('rejects harnesses without verified tool-free isolation before spawning', async () => {
 for (const agent of ['codex', 'custom-reviewer']) {
  const opts = reviewer(agent, 'ok')
  await expect(reviewAcp(config({agent}), 'review prompt', new AbortController().signal, opts)).rejects.toThrow(/does not provide verified tool-free isolation/)
  expect(existsSync(opts.recordPath)).toBe(false)
 }
})

test('rejects unavailable or mismatched models without substitution and cleans up', async () => {
 const unavailable = reviewer('omp', 'no-model')
 await expect(reviewAcp(config(), 'review prompt', new AbortController().signal, unavailable)).rejects.toThrow(/Model "review-model" is not available on agent "omp"/)
 const unavailableStart = events(unavailable.recordPath).find(event => event.type === 'start')
 expect(existsSync(unavailableStart.cwd)).toBe(false)
 for (const mode of ['fuzzy-model', 'snapshot-model']) {
  const opts = reviewer('omp', mode)
  await expect(reviewAcp(config(), 'review prompt', new AbortController().signal, opts)).rejects.toThrow(/Model "review-model" is not available on agent "omp"/)
  const start = events(opts.recordPath).find(event => event.type === 'start')
  expect(existsSync(start.cwd)).toBe(false)
 }
 const mismatch = reviewer('omp', 'bad-model')
 await expect(reviewAcp(config(), 'review prompt', new AbortController().signal, mismatch)).rejects.toThrow(/selected model "other" instead of requested model "review-model"/)
 const mismatchStart = events(mismatch.recordPath).find(event => event.type === 'start')
 expect(existsSync(mismatchStart.cwd)).toBe(false)
 const missing = reviewer('omp', 'no-session')
 await expect(reviewAcp(config(), 'review prompt', new AbortController().signal, missing)).rejects.toThrow(/did not return a session ID/)
})

test('rejects unavailable or mismatched effort without substitution', async () => {
 const unavailable = reviewer('omp', 'no-effort')
 await expect(reviewAcp(config(), 'review prompt', new AbortController().signal, unavailable)).rejects.toThrow(/Effort "high" is not available for the active model on agent "omp"/)
 const mismatch = reviewer('omp', 'bad-effort')
 await expect(reviewAcp(config(), 'review prompt', new AbortController().signal, mismatch)).rejects.toThrow(/selected effort "low" instead of requested effort "high"/)
 const start = events(mismatch.recordPath).find(event => event.type === 'start')
 expect(existsSync(start.cwd)).toBe(false)
})

test('explicitly confirms effort even when the adapter already advertises it', async () => {
 const opts = reviewer('omp', 'effort-current')
 const result = await reviewAcp(config(), 'review prompt', new AbortController().signal, opts)
 expect(result.text).toBe('{"findings":[]}')
 expect(events(opts.recordPath).filter(event => event.type === 'set_config_option').map(event => [event.params.configId, event.params.value])).toEqual([
  ['model', 'review-model'],
  ['reasoning_effort', 'high'],
 ])
})

test('confirms a legacy model selection when the adapter advertises no catalog options', async () => {
 const opts = reviewer('omp', 'legacy')
 const result = await reviewAcp(config({effort: undefined}), 'review prompt', new AbortController().signal, opts)
 expect(result.text).toBe('{"findings":[]}')
 expect(events(opts.recordPath).find(event => event.type === 'set_model').params).toEqual({sessionId: 'review-session', modelId: 'review-model'})
})

test('uses notification usage when the prompt result omits usage and rejects non-success stop reasons', async () => {
 const notify = reviewer('omp', 'notify-usage')
 const result = await reviewAcp(config(), 'review prompt', new AbortController().signal, notify)
 expect(result.tokens).toBe(12)
 expect(result.cost).toBe(0.05)
 const refused = reviewer('omp', 'refused')
 await expect(reviewAcp(config(), 'review prompt', new AbortController().signal, refused)).rejects.toThrow(/stopped with "refusal"/)
})

test('distinguishes absent ACP usage from measured zero', async () => {
 const missing = await reviewAcp(config(), 'review prompt', new AbortController().signal, reviewer('omp', 'no-usage'))
 expect(missing.text).toBe('{"findings":[]}')
 expect(missing.tokens).toBeGreaterThanOrEqual(Buffer.byteLength('review prompt', 'utf8') + 512)
 expect(missing.tokensUnknown).toBe(true)
 expect(missing.cost).toBeNull()
 const costOnly = await reviewAcp(config(), 'review prompt', new AbortController().signal, reviewer('omp', 'cost-only-usage'))
 expect(costOnly.tokens).toBeGreaterThan(0)
 expect(costOnly.tokensUnknown).toBe(true)
 expect(costOnly.cost).toBe(0.05)
 const zero = await reviewAcp(config(), 'review prompt', new AbortController().signal, reviewer('omp', 'zero-usage'))
 expect(zero.tokens).toBe(0)
 expect(zero.tokensUnknown).toBeUndefined()
 expect(zero.cost).toBe(0)
})

test('rejects ACP token budgets before dispatch', async () => {
 const opts = reviewer('omp', 'ok')
 await expect(reviewAcp(config({maxTokens: 100}), 'review prompt', new AbortController().signal, opts)).rejects.toThrow(/does not support maxTokens/)
 expect(existsSync(opts.recordPath)).toBe(false)
})

test('calls onDispatch immediately before session/prompt after preflight', async () => {
 const opts = reviewer('omp', 'ok')
 let calls = 0
 let sawPrompt = false
 let sawConfig = false
 const result = await reviewAcp(config(), 'review prompt', new AbortController().signal, {
  ...opts,
  onDispatch: () => {
   calls++
   const log = events(opts.recordPath)
   sawPrompt = log.some(event => event.type === 'prompt')
   sawConfig = log.some(event => event.type === 'set_config_option')
  },
 })
 expect(result.text).toBe('{"findings":[]}')
 expect(calls).toBe(1)
 expect(sawPrompt).toBe(false)
 expect(sawConfig).toBe(true)
 expect(events(opts.recordPath).some(event => event.type === 'prompt')).toBe(true)
})

test('does not call onDispatch when ACP preflight fails or aborts', async () => {
 let calls = 0
 const onDispatch = () => { calls++ }
 const unavailable = reviewer('omp', 'no-model')
 await expect(reviewAcp(config(), 'review prompt', new AbortController().signal, {...unavailable, onDispatch})).rejects.toThrow(/not available/)
 const badEffort = reviewer('omp', 'no-effort')
 await expect(reviewAcp(config(), 'review prompt', new AbortController().signal, {...badEffort, onDispatch})).rejects.toThrow(/Effort/)
 const unsupported = reviewer('codex', 'ok')
 await expect(reviewAcp(config({agent: 'codex'}), 'review prompt', new AbortController().signal, {...unsupported, onDispatch})).rejects.toThrow(/isolation/)
 const budget = reviewer('omp', 'ok')
 await expect(reviewAcp(config({maxTokens: 100}), 'review prompt', new AbortController().signal, {...budget, onDispatch})).rejects.toThrow(/maxTokens/)
 const aborted = new AbortController()
 aborted.abort(new Error('stopped'))
 const stopped = reviewer('omp', 'ok')
 await expect(reviewAcp(config(), 'review prompt', aborted.signal, {...stopped, onDispatch})).rejects.toThrow(/stopped/)
 expect(calls).toBe(0)
})

test('abort stops the reviewer process and removes its temp directory', async () => {
 const opts = reviewer('omp', 'hang')
 const controller = new AbortController()
 const pending = reviewAcp(config(), 'review prompt', controller.signal, opts)
 await waitForEvent(opts.recordPath, 'prompt')
 const start = events(opts.recordPath).find(event => event.type === 'start')
 controller.abort(new Error('review cancelled'))
 await expect(pending).rejects.toThrow(/review cancelled/)
 expect(existsSync(start.cwd)).toBe(false)
 let alive = true
 try {
  process.kill(start.pid, 0)
 } catch {
  alive = false
 }
 expect(alive).toBe(false)
})
