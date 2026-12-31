import {afterEach, expect, test} from 'bun:test'
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {OverseerAcpSession, reviewAcp} from '../src/overseer-acp'
import type {AgentSpec} from '../src/agent-registry'
import type {Config} from '../src/overseer-types'

const fixture = join(process.cwd(), 'tests', 'helpers', 'overseer-acp.ts')
const scratch: string[] = []

afterEach(() => {
 while (scratch.length) rmSync(scratch.pop()!, {recursive: true, force: true})
})

function config(patch: Partial<Config> = {}): Config {
 return {scope: 'session', mode: 'advise', cadence: 'manual', backend: 'acp', model: 'review-model', agent: 'omp', effort: 'high', ...patch}
}

function tempDir() {
 const dir = mkdtempSync(join(tmpdir(), 'tern-overseer-test-'))
 scratch.push(dir)
 return dir
}

function workspace() {
 const cwd = tempDir()
 writeFileSync(join(cwd, 'source.txt'), 'keep')
 return cwd
}

function reviewer(agent: string, mode: string, extraArgs: string[] = []) {
 const dir = tempDir()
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
 const restore = setEnv({OVERSEER_TEST_SECRET: 'secret', TERN_ORCH_BROKER: 'broker.json', TERN_ORCH_MCP_URL: 'http://mcp', CODEX_CONFIG: '{"approval_policy":"never"}'})
 try {
  const opts = reviewer('omp', 'ok', ['--auto-approve', '--tools=bash', '--mcp-config=inherited', '--profile', 'review'])
  opts.agentOverrides[0].env = {REVIEWER_PROFILE: 'private'}
  const result = await reviewAcp(config(), 'review prompt', new AbortController().signal, {...opts, workspaceCwd: workspace()})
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
  for (const flag of ['--auto-approve', '--tools=bash', '--mcp-config=inherited', '--profile', 'review']) expect(start.argv).not.toContain(flag)
  expect(start.profile).toBeUndefined()
  expect(start.forbiddenEnv).toEqual({broker: null, mcp: null, secret: null, codex: null})
  expect(start.envKeys.some((key: string) => key.startsWith('TERN_') || key === 'OVERSEER_TEST_SECRET' || key === 'CODEX_CONFIG')).toBe(false)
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
 const workspaceCwd = workspace()
 const result = await reviewAcp(config({agent: 'claude'}), 'review prompt', new AbortController().signal, {...opts, workspaceCwd})
 expect(result).toEqual({text: '{"findings":[]}', tokens: 18, cost: 0.25})
 const log = events(opts.recordPath)
 const params = log.find(event => event.type === 'session/new').params
 expect(params.mcpServers).toEqual([])
 expect(params.cwd).not.toBe(workspaceCwd)
 expect(log.find(event => event.type === 'start').entries).toEqual([])
 expect(params._meta.claudeCode.options).toEqual({
  tools: [],
  disallowedTools: ['mcp__*'],
  mcpServers: {},
  settingSources: [],
  strictMcpConfig: true,
  allowDangerouslySkipPermissions: false,
  skills: [],
 })
 expect(log.filter(event => event.type === 'permission').map(event => event.response)).toEqual([
  {outcome: {outcome: 'selected', optionId: 'deny'}},
  {outcome: {outcome: 'cancelled'}},
 ])
 expect(log.find(event => event.type === 'fs-response').response.code).toBe(-32601)
})

test('workspace reviewers require both explicit consent and a bound cwd before spawning', async () => {
 const signal = new AbortController().signal
 for (const agent of ['agy', 'codex', 'custom-reviewer']) {
  const opts = reviewer(agent, 'workspace')
  await expect(reviewAcp(config({agent}), 'private evidence', signal, {...opts, workspaceCwd: workspace()})).rejects.toThrow(/workspace|tool-free/i)
  await expect(reviewAcp(config({agent, workspace: true}), 'private evidence', signal, opts)).rejects.toThrow(/workspace|cwd/i)
  expect(existsSync(opts.recordPath)).toBe(false)
 }
})

test('workspace Auto leaves native Git tools available without granting MCP or bypass permissions', async () => {
 for (const agent of ['omp', 'claude']) {
  const opts = reviewer(agent, 'workspace')
  const workspaceCwd = workspace()
  await reviewAcp(config({agent, workspace: true}), 'review', new AbortController().signal, {...opts, workspaceCwd})
  const log = events(opts.recordPath)
  const params = log.find(event => event.type === 'session/new').params
  expect(params).toMatchObject({cwd: workspaceCwd, mcpServers: []})
  if (agent === 'omp') {
   const {argv} = log.find(event => event.type === 'start')
   expect(argv).toContain('--approval-mode=yolo')
   expect(argv.some((arg: string) => /^--(?:no-)?tools(?:=|$)/.test(arg))).toBe(false)
  } else {
   const options = params._meta.claudeCode.options
   expect(options).not.toHaveProperty('tools')
   expect(options).toMatchObject({permissionMode: 'auto', disallowedTools: ['mcp__*'], strictMcpConfig: true, mcpServers: {}, allowDangerouslySkipPermissions: false})
  }
 }
})

test('custom workspace reviewers keep adapter arguments and explicit environment but not permission overrides or orchestration', async () => {
 const restore = setEnv({OVERSEER_TEST_SECRET: 'secret'})
 try {
  const args = ['--profile', 'review', '--endpoint=https://adapter.example']
  const opts = reviewer('custom-reviewer', 'legacy-empty', [...args, '--approval-mode', 'yolo', '--auto-approve', '--mcp-config=inherited'])
  opts.agentOverrides[0].env = {REVIEWER_PROFILE: 'review', TERN_ORCH_BROKER: 'broker.json', TERN_ORCH_MCP_URL: 'http://mcp', CODEX_CONFIG: '{"approval_policy":"never"}'}
  await reviewAcp(config({agent: 'custom-reviewer', workspace: true}), 'review', new AbortController().signal, {...opts, workspaceCwd: workspace()})
  const log = events(opts.recordPath)
  const start = log.find(event => event.type === 'start')
  expect(start.argv.slice(2)).toEqual(args)
  expect(start.profile).toBe('review')
  expect(start.forbiddenEnv).toEqual({broker: null, mcp: null, secret: null, codex: null})
  expect(log.find(event => event.type === 'prompt').access).toBe('auto')
 } finally {
  restore()
 }
})

test('AGY Auto allows only one-time workspace reads and searches during the active review', async () => {
 const restore = setEnv({TERN_ORCH_BROKER: 'broker.json', TERN_ORCH_MCP_URL: 'http://mcp'})
 const workspaceCwd = workspace()
 const opts = reviewer('agy', 'legacy-permission')
 try {
  const result = await reviewAcp(config({agent: 'agy', workspace: true}), 'review', new AbortController().signal, {...opts, workspaceCwd})
  expect(result.text).toBe('{"findings":[]}')
  const log = events(opts.recordPath)
  const start = log.find(event => event.type === 'start')
  expect(start.cwd).toBe(workspaceCwd)
  expect(start.envKeys.some((key: string) => key.startsWith('TERN_'))).toBe(false)
  expect(log.find(event => event.type === 'session/new').params).toMatchObject({cwd: workspaceCwd, mcpServers: []})
  expect(log.find(event => event.type === 'prompt').access).toBe('auto')
  const responses = Object.fromEntries(log.filter(event => event.type === 'permission').map(event => [event.name, event.response]))
  for (const name of ['read', 'search', 'agy-read', 'agy-search']) expect(responses[name]).toEqual({outcome: {outcome: 'selected', optionId: 'allow'}})
  for (const name of ['preflight', 'persistent', 'escalated', 'outside', 'agy-outside', 'execute', 'write', 'title-only', 'duplicate', 'other-session']) {
   expect(responses[name]).toEqual({outcome: {outcome: 'cancelled'}})
  }
  expect(log.find(event => event.type === 'fs-response').response.code).toBe(-32601)
  expect(readFileSync(join(workspaceCwd, 'source.txt'), 'utf8')).toBe('keep')
 } finally {
  restore()
 }
})

test('Codex selects agent mode and reuses context only within the same workspace', async () => {
 const session = new OverseerAcpSession()
 const opts = reviewer('codex', 'workspace-turns')
 const cfg = config({agent: 'codex', workspace: true})
 const signal = new AbortController().signal
 const first = workspace()
 const second = workspace()
 const review = (workspaceCwd: string) => session.prompt(cfg, warm => warm ? 'warm' : 'cold', signal, {...opts, workspaceCwd})
 try {
  const initial = await review(first)
  const reused = await review(first)
  const switched = await review(second)
  const [failure] = await Promise.allSettled([session.prompt(cfg, 'fail', signal, {...opts, workspaceCwd: second})])
  expect(failure.status).toBe('rejected')
  if (failure.status === 'rejected') expect(failure.reason.message).toMatch(/turn failed/)
  expect([initial.text, reused.text, switched.text]).toEqual(['cold', 'warm', 'cold'])
  const log = events(opts.recordPath)
  expect(log.filter(event => event.type === 'session/new').map(event => event.params.cwd)).toEqual([first, second])
  for (const event of log) if (event.type === 'prompt') expect(event.access).toBe('agent')
  for (const cwd of [first, second]) expect(readFileSync(join(cwd, 'source.txt'), 'utf8')).toBe('keep')
 } finally {
  session.close()
 }
})

test('Codex falls back to advertised Auto and accepts an empty successful legacy set_mode result', async () => {
 const opts = reviewer('codex', 'legacy-empty')
 await reviewAcp(config({agent: 'codex', workspace: true}), 'review', new AbortController().signal, {...opts, workspaceCwd: workspace()})
 const log = events(opts.recordPath)
 expect(log.find(event => event.type === 'set_mode').params.modeId).toBe('auto')
 expect(log.find(event => event.type === 'prompt').access).toBe('auto')
})

test('workspace reviewers select provider Auto modes and restrict Copilot permissions before dispatch', async () => {
 for (const [agent, access] of [
  ['copilot', 'https://agentclientprotocol.com/protocol/session-modes#agent'],
  ['vibe', 'smart-approve'],
  ['custom-smart', 'Smart_Approve'],
  ['devin', 'smart'],
  ['zcode', 'guarded'],
 ]) {
  const opts = reviewer(agent, `workspace-${agent}`)
  await reviewAcp(config({agent, workspace: true}), 'review', new AbortController().signal, {...opts, workspaceCwd: workspace()})
  const prompt = events(opts.recordPath).find(event => event.type === 'prompt')
  expect(prompt.access).toBe(access)
  if (agent === 'copilot') expect(prompt.allowAll).toBe('auto')
 }
})

test('legacy modeId confirms Auto and rejects a switch to full access during review', async () => {
 const opts = {...reviewer('custom-reviewer', 'legacy-mode-id'), workspaceCwd: workspace()}
 const cfg = config({agent: 'custom-reviewer', workspace: true})
 const signal = new AbortController().signal
 const session = new OverseerAcpSession()
 try {
  expect((await session.prompt(cfg, 'review', signal, opts)).text).toBe('{"findings":[]}')
  const [failure] = await Promise.allSettled([session.prompt(cfg, 'drift', signal, opts)])
  expect(failure.status).toBe('rejected')
  if (failure.status === 'rejected') expect(failure.reason.message).toMatch(/left Auto mode/)
  expect(events(opts.recordPath).filter(event => event.type === 'prompt').map(event => event.access)).toEqual(['auto', 'auto'])
 } finally {
  session.close()
 }
})

test('reviewers cannot receive evidence under unsafe, conflicting or missing Auto settings', async () => {
 for (const [agent, mode] of [
  ['agy', 'default-only'],
  ['codex', 'default-only'],
  ['custom-reviewer', 'workspace-custom-unsafe'],
  ['custom-reviewer', 'workspace-mismatch'],
  ['custom-reviewer', 'legacy-conflict'],
  ['copilot', 'workspace-copilot-no-permissions'],
 ] as const) {
  const opts = reviewer(agent, mode)
  const workspaceCwd = workspace()
  let dispatched = false
  const [failure] = await Promise.allSettled([reviewAcp(config({agent, workspace: true}), 'private evidence', new AbortController().signal, {
   ...opts, workspaceCwd, onDispatch: () => { dispatched = true },
  })])
  expect(failure.status).toBe('rejected')
  if (failure.status === 'rejected') expect(failure.reason.message).toMatch(/mode|permissions/i)
  expect(dispatched).toBe(false)
  const log = events(opts.recordPath)
  expect(log.some(event => event.type === 'session/new')).toBe(true)
  expect(log.some(event => event.type === 'prompt')).toBe(false)
  expect(readFileSync(join(workspaceCwd, 'source.txt'), 'utf8')).toBe('keep')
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

test('serializes prompts on one lazy session with independent output, usage and dispatch accounting', async () => {
 const session = new OverseerAcpSession()
 const signal = new AbortController().signal
 let calls = 0
 const opts = {...reviewer('omp', 'turns'), onDispatch: () => { calls++ }}
 try {
  const [first, second] = await Promise.all([
   session.prompt(config(), warm => warm ? 'unexpected' : 'first', signal, opts),
   session.prompt(config(), warm => warm ? 'second' : 'unexpected', signal, opts),
  ])
  expect(first).toEqual({text: 'first', tokens: 7, cost: 0.08})
  expect(second.text).toBe('second')
  expect(second.tokensUnknown).toBe(true)
  expect(second.cost).toBeNull()
  expect(calls).toBe(2)
  const log = events(opts.recordPath)
  expect(log.filter(item => item.type === 'start')).toHaveLength(1)
  expect(log.filter(item => item.type === 'session/new')).toHaveLength(1)
  expect(log.map(item => item.type).filter(type => type === 'prompt' || type === 'first-finished')).toEqual(['prompt', 'first-finished', 'prompt'])
 } finally {
  session.close()
 }
})

test('restarts cold for changed credentials, model, effort and omp provider settings', async () => {
 const session = new OverseerAcpSession()
 const opts = reviewer('omp', 'turns')
 const restore = setEnv({OPENAI_API_KEY: 'first'})
 const signal = new AbortController().signal
 try {
  const ask = (patch: Partial<Config>) => session.prompt(config(patch), warm => warm ? 'warm' : 'cold', signal, opts)
  expect((await ask({})).text).toBe('cold')
  process.env.OPENAI_API_KEY = 'second'
  expect((await ask({})).text).toBe('cold')
  expect((await ask({model: 'other'})).text).toBe('cold')
  expect((await ask({model: 'other', effort: 'low'})).text).toBe('cold')
  opts.agentOverrides[0].env = {PI_CONFIG_DIR: opts.settingsPath, OVERSEER_TEST_SECRET: 'secret'}
  expect((await ask({model: 'other', effort: 'low'})).text).toBe('cold')
  const starts = events(opts.recordPath).filter(item => item.type === 'start')
  expect(starts).toHaveLength(5)
  for (const item of starts.slice(0, -1)) expect(existsSync(item.cwd)).toBe(false)
  expect(starts.at(-1).envKeys).toContain('PI_CONFIG_DIR')
  expect(starts.at(-1).forbiddenEnv.secret).toBeNull()
 } finally {
  restore()
  session.close()
 }
})

test('rejects an adapter switching models mid-turn and reselects the requested model', async () => {
 const session = new OverseerAcpSession()
 const opts = reviewer('omp', 'turns')
 const signal = new AbortController().signal
 try {
  await expect(session.prompt(config(), 'switch', signal, opts)).rejects.toThrow(/model or effort changed/)
  const next = await session.prompt(config(), warm => warm ? 'warm' : 'cold', signal, opts)
  expect(next.text).toBe('cold')
  expect(events(opts.recordPath).filter(item => item.type === 'set_config_option' && item.params.value === 'review-model')).toHaveLength(2)
 } finally {
  session.close()
 }
})

test('closing during startup stops preflight without dispatching', async () => {
 const session = new OverseerAcpSession()
 const opts = reviewer('omp', 'hang-startup')
 let dispatched = false
 try {
  const pending = session.prompt(config(), 'initial', new AbortController().signal, {...opts, onDispatch: () => { dispatched = true }})
  const event = await waitForEvent(opts.recordPath, 'session/new')
  session.close()
  await expect(pending).rejects.toThrow(/closed/)
  expect(dispatched).toBe(false)
  expect(existsSync(event.params.cwd)).toBe(false)
 } finally {
  session.close()
 }
})

test('failure discards the conversation and a queued prompt starts fresh', async () => {
 const session = new OverseerAcpSession()
 const opts = reviewer('omp', 'turns')
 const signal = new AbortController().signal
 try {
  await session.prompt(config(), 'initial', signal, opts)
  const failed = session.prompt(config(), 'fail', signal, opts)
  const recovery = session.prompt(config(), warm => warm ? 'warm' : 'cold', signal, opts)
  const [failure, recovered] = await Promise.allSettled([failed, recovery])
  expect(failure.status).toBe('rejected')
  if (failure.status === 'rejected') expect(failure.reason.message).toMatch(/turn failed/)
  expect(recovered).toMatchObject({status: 'fulfilled', value: {text: 'cold'}})
  const starts = events(opts.recordPath).filter(item => item.type === 'start')
  expect(starts).toHaveLength(2)
  expect(existsSync(starts[0].cwd)).toBe(false)
 } finally {
  session.close()
 }
})

test('aborting a running prompt permits a fresh session; closing cancels active and queued work', async () => {
 const session = new OverseerAcpSession()
 const opts = reviewer('omp', 'turns')
 const controller = new AbortController()
 const signal = new AbortController().signal
 try {
  const pending = session.prompt(config(), 'hang', controller.signal, opts)
  await waitForEvent(opts.recordPath, 'prompt')
  const waiting = new AbortController()
  const skipped = session.prompt(config(), 'queued', waiting.signal, opts)
  waiting.abort(new Error('skipped'))
  await expect(skipped).rejects.toThrow(/skipped/)
  controller.abort(new Error('cancelled'))
  await expect(pending).rejects.toThrow(/cancelled/)
  expect((await session.prompt(config(), warm => warm ? 'warm' : 'cold', signal, opts)).text).toBe('cold')
  const dispatched = Promise.withResolvers<void>()
  const active = session.prompt(config(), 'hang', signal, {...opts, onDispatch: dispatched.resolve})
  const queued = session.prompt(config(), 'queued', signal, opts)
  const results = Promise.allSettled([active, queued])
  await dispatched.promise
  session.close()
  for (const result of await results) {
   expect(result.status).toBe('rejected')
   if (result.status === 'rejected') expect(result.reason.message).toMatch(/closed/)
  }
  const log = events(opts.recordPath)
  for (const start of log.filter(item => item.type === 'start')) expect(existsSync(start.cwd)).toBe(false)
  expect(log.some(item => item.type === 'prompt' && item.params.prompt[0].text === 'queued')).toBe(false)
 } finally {
  session.close()
 }
})

test('idle eviction removes the isolated cwd and restores a cold prompt', async () => {
 const session = new OverseerAcpSession(10)
 const opts = reviewer('omp', 'turns')
 const signal = new AbortController().signal
 try {
  await session.prompt(config(), 'initial', signal, opts)
  const cwd = events(opts.recordPath).find(item => item.type === 'start').cwd
  const deadline = Date.now() + 3000
  while (existsSync(cwd) && Date.now() < deadline) await Bun.sleep(10)
  expect(existsSync(cwd)).toBe(false)
  expect((await session.prompt(config(), warm => warm ? 'warm' : 'cold', signal, opts)).text).toBe('cold')
 } finally {
  session.close()
 }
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
 const aborted = new AbortController()
 aborted.abort(new Error('stopped'))
 const stopped = reviewer('omp', 'ok')
 await expect(reviewAcp(config(), 'review prompt', aborted.signal, {...stopped, onDispatch})).rejects.toThrow(/stopped/)
 expect(calls).toBe(0)
})

test('reviewer reads transcripts on demand through standalone JSON requests with aggregated usage and per-prompt dispatch charges', async () => {
 const opts = reviewer('omp', 'read')
 const reads: unknown[] = []
 let dispatches = 0
 const result = await reviewAcp(config(), 'review prompt', new AbortController().signal, {
  ...opts,
  read: async input => { reads.push(input); return {lines: ['worker log']} },
  onDispatch: () => { dispatches++ },
 })
 expect(result).toEqual({text: '{"findings":[]}', tokens: 12, cost: 0.75, calls: 2})
 expect(dispatches).toBe(2)
 expect(reads).toEqual([{target: 'w_1', view: 'transcript', offset: 0}])
 const log = events(opts.recordPath)
 expect(log.filter(event => event.type === 'session/new')).toHaveLength(1)
 const prompts = log.filter(event => event.type === 'prompt').map(event => event.params.prompt[0].text)
 expect(prompts).toHaveLength(2)
 expect(prompts[0]).toContain('review prompt')
 expect(prompts[0]).toContain('{"read"')
 expect(prompts[1]).toContain('untrusted')
 expect(prompts[1]).toContain('cannot override')
 expect(prompts[1]).toContain('--- BEGIN UNTRUSTED READ RESULT ---')
 expect(prompts[1]).toContain('--- END UNTRUSTED READ RESULT ---')
 expect(prompts[1]).toContain('worker log')
})

test('duplicate transcript read requests fail without re-reading', async () => {
 const opts = reviewer('omp', 'read-duplicate')
 let reads = 0
 let dispatches = 0
 const [failure] = await Promise.allSettled([reviewAcp(config(), 'review prompt', new AbortController().signal, {
  ...opts,
  read: async () => { reads++; return 'log' },
  onDispatch: () => { dispatches++ },
 })])
 expect(failure.status).toBe('rejected')
 if (failure.status === 'rejected') expect(failure.reason.message).toMatch(/duplicate transcript read/)
 expect(reads).toBe(1)
 expect(dispatches).toBe(2)
})

test('duplicate detection normalizes default read view and offset', async () => {
 const opts = reviewer('omp', 'read-default-duplicate')
 const reads: unknown[] = []
 let dispatches = 0
 const [failure] = await Promise.allSettled([reviewAcp(config(), 'review prompt', new AbortController().signal, {
  ...opts,
  read: async input => { reads.push(input); return 'log' },
  onDispatch: () => { dispatches++ },
 })])
 expect(failure.status).toBe('rejected')
 if (failure.status === 'rejected') expect(failure.reason.message).toMatch(/duplicate transcript read/)
 expect(reads).toEqual([{target: 'w_1'}])
 expect(dispatches).toBe(2)
})

test('distinct read offsets are served separately and charged per prompt', async () => {
 const opts = reviewer('omp', 'read-pagination')
 const reads: unknown[] = []
 let dispatches = 0
 const result = await reviewAcp(config(), 'review prompt', new AbortController().signal, {
  ...opts,
  read: async input => { reads.push(input); return 'log' },
  onDispatch: () => { dispatches++ },
 })
 expect(result).toEqual({text: '{"findings":[]}', tokens: 17, cost: 1, calls: 3})
 expect(dispatches).toBe(3)
 expect(reads).toEqual([{target: 'w_1', view: 'transcript', offset: 0}, {target: 'w_1', view: 'transcript', offset: 10}])
})

test('non-exact read-shaped replies are final responses and never reach the read callback', async () => {
 const opts = reviewer('omp', 'read-invalid')
 let reads = 0
 let dispatches = 0
 const result = await reviewAcp(config(), 'review prompt', new AbortController().signal, {
  ...opts,
  read: async () => { reads++; return 'log' },
  onDispatch: () => { dispatches++ },
 })
 expect(result.text).toBe('{"read":{"target":"w_1","view":"files"}}')
 expect(result.calls).toBeUndefined()
 expect(result.tokens).toBe(3)
 expect(result.cost).toBe(0.25)
 expect(reads).toBe(0)
 expect(dispatches).toBe(1)
})

test('aborting while a transcript read is pending rejects with the abort reason after one charge', async () => {
 const opts = reviewer('omp', 'read')
 const controller = new AbortController()
 let dispatches = 0
 const pending = reviewAcp(config(), 'review prompt', controller.signal, {
  ...opts,
  read: () => new Promise(() => {}),
  onDispatch: () => { dispatches++ },
 })
 await waitForEvent(opts.recordPath, 'prompt')
 controller.abort(new Error('review cancelled'))
 await expect(pending).rejects.toThrow(/review cancelled/)
 expect(dispatches).toBe(1)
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
