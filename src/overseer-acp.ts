import {createHash} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {AcpClient} from './acp-client'
import {configOptions, mergeSessionConfig, parseAgentCatalog, selectChoices, unavailableModel, type AcpSessionConfig} from './agent-catalog'
import {resolveAgent, type AgentSpec} from './agent-registry'
import type {Config} from './overseer-types'
import {providerUsage} from './worker-output'

type ReviewerHarness = 'omp' | 'claude'
type PromptOptions = {settingsPath?: string; agentOverrides?: AgentSpec[]; onDispatch?: () => void}
type Prompt = string | ((warm: boolean) => string)
type Connection = {key: string; client: AcpClient; sessionId: string}
type Usage = {tokens: number | null; cost: number | null}
type PromptResult = {text: string; tokens: number; cost: number | null; tokensUnknown?: boolean}
type Update = AcpSessionConfig & {sessionUpdate?: string; type?: string; content?: string | {text?: unknown}; text?: unknown}
type Notification = {params?: Update & {sessionId?: string; update?: Update}}

const REVIEWER_TIMEOUT_MS = 120_000
const ACP_FRAMING_BYTES = 512
const UTF8 = new TextEncoder()
const REVIEWER_INITIALIZE = {protocolVersion: 1, clientCapabilities: {}, clientInfo: {name: 'tern-orchestration-overseer', version: '0.1.0'}}
const OMP_REVIEWER_FLAGS = [
 '--no-tools',
 '--tools=',
 '--approval-mode=always-ask',
 '--no-extensions',
 '--no-skills',
 '--no-rules',
 '--no-context-files',
 '--no-lsp',
 '--no-pty',
 '--no-session',
 '--untrusted-project',
]
const ENV_ALLOWLIST: Record<string, true> = Object.fromEntries([
 'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USER', 'LOGNAME',
 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES', 'PROGRAMDATA',
 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'SHELL', 'TERM',
 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
 'CLAUDE_CODE_EXECUTABLE', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN',
 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL',
 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_FOUNDRY_API_KEY', 'FOUNDRY_BASE_URL', 'CLAUDE_CODE_USE_FOUNDRY',
 'CLAUDE_CODE_CLIENT_CERT', 'CLAUDE_CODE_CLIENT_KEY', 'NODE_EXTRA_CA_CERTS',
 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'ANTHROPIC_VERTEX_PROJECT_ID', 'CLOUD_ML_REGION',
 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID',
 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_APPLICATION_CREDENTIALS',
 'COPILOT_GITHUB_TOKEN', 'AZURE_OPENAI_API_KEY', 'AZURE_OPENAI_ENDPOINT', 'AZURE_OPENAI_API_VERSION',
 'GROQ_API_KEY', 'CEREBRAS_API_KEY', 'XAI_API_KEY', 'OPENROUTER_API_KEY', 'KILO_API_KEY',
 'MISTRAL_API_KEY', 'ZAI_API_KEY', 'MINIMAX_API_KEY', 'CURSOR_ACCESS_TOKEN', 'CLINE_API_KEY', 'AI_GATEWAY_API_KEY',
 'AWS_PROFILE', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_REGION', 'AWS_DEFAULT_REGION',
 'AWS_BEARER_TOKEN_BEDROCK',
].map(key => [key, true]))
const OMP_ENV: Record<string, true> = {OMP_HOME: true, OMP_AGENT_DIR: true, OMP_PROFILE: true, PI_PROFILE: true, PI_CONFIG_DIR: true, PI_CODING_AGENT_DIR: true}

function message(error: unknown) {
 return error instanceof Error ? error.message : String(error)
}

function reviewerHarness(id: string): ReviewerHarness | undefined {
 const key = id.trim().toLowerCase()
 return key === 'omp' || key === 'claude' ? key : undefined
}

function reviewerArgs(harness: ReviewerHarness, spec: AgentSpec) {
 const base = spec.args.filter(arg => arg && !arg.startsWith('-'))
 return harness === 'omp' ? [...base, ...OMP_REVIEWER_FLAGS] : base
}

function reviewerKey(spec: AgentSpec, harness: ReviewerHarness, config: Config, cmd: string[], env?: Record<string, string | undefined>) {
 const hash = createHash('sha256').update(JSON.stringify([harness, cmd, config.model.trim(), config.effort?.trim()]))
 for (const key of Object.keys(process.env)) {
  const name = key.toUpperCase()
  if (ENV_ALLOWLIST[name] || (harness === 'omp' && OMP_ENV[name])) hash.update(JSON.stringify([key, process.env[key]]))
  else if (env) env[key] = undefined
 }
 for (const [key, value] of Object.entries(spec.env ?? {})) {
  const name = key.toUpperCase()
  if (harness === 'omp' ? OMP_ENV[name] : name === 'CLAUDE_CODE_EXECUTABLE') {
   if (env) env[key] = value
   hash.update(JSON.stringify([key, value]))
  }
 }
 return hash.digest('hex')
}

function reviewerSessionParams(harness: ReviewerHarness, cwd: string) {
 if (harness === 'claude') {
  return {
   cwd,
   mcpServers: [],
   _meta: {
    claudeCode: {
     options: {
      tools: [],
      disallowedTools: ['mcp__*'],
      mcpServers: {},
      settingSources: [],
      strictMcpConfig: true,
      allowDangerouslySkipPermissions: false,
      skills: [],
     },
    },
   },
  }
 }
 return {cwd, mcpServers: []}
}

function configValue(option: ReturnType<typeof configOptions>[number] | undefined) {
 return option?.currentValue ?? option?.value
}

function currentModel(config: AcpSessionConfig) {
 return configValue(configOptions(config, 'model')[0]) ?? config.models?.currentModelId ?? config.currentModelId
}

function estimateTokens(text: string) {
 return Math.max(1, UTF8.encode(text).length)
}

export function estimateAcpPromptTokens(prompt: string) {
 const request = {jsonrpc: '2.0', method: 'session/prompt', params: {sessionId: '', prompt: [{type: 'text', text: prompt}]}}
 return Math.max(1, UTF8.encode(JSON.stringify(request)).length + ACP_FRAMING_BYTES)
}

function usageNumbers(value: unknown): Usage {
 if (!value || typeof value !== 'object') return {tokens: null, cost: null}
 const usage = providerUsage(value)
 const total = typeof usage.tokens === 'number' && Number.isFinite(usage.tokens) && usage.tokens >= 0 ? Math.round(usage.tokens) : undefined
 const split = typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens) && usage.inputTokens >= 0
  && typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens) && usage.outputTokens >= 0
  ? Math.round(usage.inputTokens + usage.outputTokens)
  : undefined
 const tokens = total ?? split ?? null
 const cost = usage.cost
 return {
  tokens,
  cost: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : null,
 }
}

function hasUsage(value: any) {
 return !!(value && (value.usage || value.inputTokens !== undefined || value.input_tokens !== undefined
  || value.outputTokens !== undefined || value.output_tokens !== undefined || value.totalTokens !== undefined
  || value.total_tokens !== undefined || value.tokens !== undefined || value.cost !== undefined))
}

function denyPermission(client: AcpClient, id: number | string, params: any) {
 const options: any[] = Array.isArray(params?.options) ? params.options : []
 const deny = options.find(option => {
  const kind = typeof option?.kind === 'string' ? option.kind : ''
  const optionId = typeof option?.optionId === 'string' ? option.optionId : typeof option?.id === 'string' ? option.id : ''
  return /^(?:reject|deny)/i.test(kind) || /^(?:reject|deny)/i.test(optionId)
 })
 const optionId = typeof deny?.optionId === 'string' ? deny.optionId : typeof deny?.id === 'string' ? deny.id : undefined
 client.respond(id, optionId ? {outcome: {outcome: 'selected', optionId}} : {outcome: {outcome: 'cancelled'}})
}

function abortReason(signal: AbortSignal) {
 const reason = signal.reason
 if (reason instanceof Error) return reason
 const error = new Error(typeof reason === 'string' && reason ? reason : 'overseer ACP review aborted')
 error.name = 'AbortError'
 return error
}

async function configure(client: AcpClient, spec: AgentSpec, harness: ReviewerHarness, config: Config, signal: AbortSignal): Promise<string> {
 let sessionConfig: AcpSessionConfig = {}
 const setConfig = (next: AcpSessionConfig | undefined) => {
  if (next && typeof next === 'object') sessionConfig = mergeSessionConfig(sessionConfig, next)
 }
 const request = async (stage: string, method: string, params: object) => {
  try {
   return await client.request(method, params, {signal})
  } catch (error) {
   signal.throwIfAborted()
   throw new Error(`ACP overseer ${stage} failed: ${message(error)}`)
  }
 }
 const onConfig = (m: Notification) => {
  const update = m.params?.update ?? m.params
  if ((update?.sessionUpdate ?? update?.type) === 'config_option_update') setConfig(update)
 }
 client.on('notification', onConfig)
 try {
  const init = await request('initialize', 'initialize', REVIEWER_INITIALIZE)
  setConfig(init)
  const created = await request('session/new', 'session/new', reviewerSessionParams(harness, client.cwd))
  setConfig(created)
  const sessionId = created?.sessionId ?? created?.id
  if (typeof sessionId !== 'string' || !sessionId) throw new Error(`ACP agent "${spec.id}" did not return a session ID`)

  const models = parseAgentCatalog(spec.id, init, sessionConfig).models
  const requestedModel = config.model.trim()
  const match = models.find(model => model.id === requestedModel)
  if (models.length && !match) throw new Error(unavailableModel(requestedModel, spec.id, models))
  const modelId = match?.id ?? requestedModel
  if (!modelId) throw new Error('overseer ACP review requires a model')
  if (currentModel(sessionConfig) !== modelId) {
   const options = configOptions(sessionConfig, 'model')
   const option = options.find(candidate => selectChoices(candidate).some(choice => choice.value === modelId)) ?? (!match ? options[0] : undefined)
   const readModel = (response: any) => {
    const value = configValue(configOptions(response ?? {}, 'model').find(candidate => candidate.id === (option?.id ?? 'model')))
     ?? response?.models?.currentModelId ?? response?.currentModelId ?? response?.modelId
    return typeof value === 'string' && value ? value : undefined
   }
   const viaConfig = async () => {
    const response = await request('model selection', 'session/set_config_option', {sessionId, configId: option?.id ?? 'model', value: modelId})
    setConfig(response)
    return readModel(response) ?? currentModel(sessionConfig)
   }
   const viaLegacy = async () => {
    const response = await request('model selection', 'session/set_model', {sessionId, modelId})
    setConfig(response)
    return readModel(response) ?? currentModel(sessionConfig)
   }
   let actual: string | undefined
   let failure: unknown
   try {
    actual = await (option ? viaConfig() : viaLegacy())
   } catch (error) {
    failure = error
    try {
     actual = await (option ? viaLegacy() : viaConfig())
    } catch (fallbackError) {
     failure = fallbackError
     actual = currentModel(sessionConfig)
    }
   }
   if (!actual) throw new Error(`Agent "${spec.id}" could not confirm model "${modelId}"${failure ? `: ${message(failure)}` : ''}.`)
   if (actual !== modelId) {
    if (failure) throw new Error(`Agent "${spec.id}" could not select model "${modelId}": ${message(failure)}`)
    throw new Error(`Agent "${spec.id}" selected model "${actual}" instead of requested model "${modelId}".`)
   }
  }

  const effort = config.effort?.trim()
  if (effort) {
   const options = configOptions(sessionConfig, 'effort')
   let option: ReturnType<typeof configOptions>[number] | undefined
   let freeform: ReturnType<typeof configOptions>[number] | undefined
   let selected: string | undefined
   for (const candidate of options) {
    const choices = selectChoices(candidate)
    if (!choices.length) {
     freeform ??= candidate
     continue
    }
    const choice = choices.find(item => item.value.toLowerCase() === effort.toLowerCase())
    if (choice) {
     option = candidate
     selected = choice.value
     break
    }
   }
   if (!option && freeform) {
    option = freeform
    selected = effort
   }
   if (!option || !selected) throw new Error(`Effort "${effort}" is not available for the active model on agent "${spec.id}".`)
   const selectedOption = option
   const response = await request('effort selection', 'session/set_config_option', {sessionId, configId: selectedOption.id, value: selected})
   setConfig(response)
   const updated = configOptions(response ?? {}, 'effort').find(candidate => candidate.id === selectedOption.id)
    ?? configOptions(sessionConfig, 'effort').find(candidate => candidate.id === selectedOption.id)
   const actual = configValue(updated)
   if (!actual) throw new Error(`Agent "${spec.id}" could not confirm effort "${selected}".`)
   if (actual.toLowerCase() !== selected.toLowerCase()) {
    throw new Error(`Agent "${spec.id}" selected effort "${actual}" instead of requested effort "${selected}".`)
   }
  }

  return sessionId
 } finally {
  client.off('notification', onConfig)
 }
}

async function stop(cwd: string, client?: AcpClient) {
 await client?.stop().catch(() => {})
 await rm(cwd, {recursive: true, force: true, maxRetries: 3}).catch(() => {})
}

async function connect(spec: AgentSpec, harness: ReviewerHarness, cmd: string[], config: Config, signal: AbortSignal): Promise<Connection> {
 const cwd = await mkdtemp(join(tmpdir(), 'tern-overseer-'))
 let client: AcpClient | undefined
 try {
  signal.throwIfAborted()
  const env: Record<string, string | undefined> = {}
  const key = reviewerKey(spec, harness, config, cmd, env)
  const acp = new AcpClient(cmd, cwd, env)
  client = acp
  acp.on('request', m => {
   if (m.method === 'session/request_permission') denyPermission(acp, m.id, m.params)
   else acp.respondError(m.id, -32601, 'Overseer reviewer does not support client methods')
  })
  const sessionId = await configure(acp, spec, harness, config, signal)
  const connection = {key, client: acp, sessionId}
  const model = config.model.trim()
  const effort = config.effort?.trim().toLowerCase()
  acp.on('notification', (m: Notification) => {
   if (m.params?.sessionId && m.params.sessionId !== sessionId) return
   const update = m.params?.update ?? m.params
   if (!update || (update.sessionUpdate ?? update.type) !== 'config_option_update') return
   const nextModel = currentModel(update)
   const nextEffort = configValue(configOptions(update, 'effort')[0])
   if ((nextModel && nextModel !== model) || (effort && nextEffort && nextEffort.toLowerCase() !== effort)) connection.key = ''
  })
  return connection
 } catch (error) {
  await stop(cwd, client)
  throw error
 }
}

async function dispatch({client, sessionId}: Connection, agent: string, prompt: string, signal: AbortSignal, opts: PromptOptions) {
 let output = ''
 let usage: Usage = {tokens: null, cost: null}
 const applyUsage = (value: unknown) => {
  const parsed = usageNumbers(value)
  if (parsed.tokens !== null || parsed.cost !== null) usage = parsed
 }
 const onUpdate = (m: Notification) => {
  if (m.params?.sessionId && m.params.sessionId !== sessionId) return
  const update = m.params?.update ?? m.params
  const kind = update?.sessionUpdate ?? update?.type
  if (update && kind === 'agent_message_chunk') {
   const text = typeof update.content === 'string' ? update.content : (update.content?.text ?? update.text ?? '')
   if (typeof text === 'string') output += text
  } else if (kind === 'usage_update') applyUsage(update)
 }
 signal.throwIfAborted()
 opts.onDispatch?.()
 client.on('notification', onUpdate)
 try {
  const result = await client.request('session/prompt', {sessionId, prompt: [{type: 'text', text: prompt}]}, {signal})
  signal.throwIfAborted()
  const stopReason = result?.stopReason
  if (typeof stopReason === 'string' && stopReason && stopReason !== 'end_turn') {
   throw new Error(`ACP overseer reviewer "${agent}" stopped with "${stopReason}".`)
  }
  const resultUsage = result?.usage ?? result?._meta?.usage
  if (resultUsage != null) applyUsage(resultUsage)
  else if (hasUsage(result)) applyUsage(result)
  const text = output.trim()
  const tokens = usage.tokens ?? estimateAcpPromptTokens(prompt) + estimateTokens(text)
  return {text, tokens, cost: usage.cost, ...(usage.tokens === null && {tokensUnknown: true})}
 } catch (error) {
  throw new Error(`ACP overseer prompt failed: ${message(error)}`)
 } finally {
  client.off('notification', onUpdate)
 }
}

export class OverseerAcpSession {
 private readonly lifetime = new AbortController()
 private tail = Promise.resolve()
 private idle?: NodeJS.Timeout
 private connection?: Connection

 constructor(private readonly idleMs = 5 * 60_000) {}

 prompt(config: Config, prompt: Prompt, signal: AbortSignal, opts: PromptOptions = {}): Promise<PromptResult> {
  if (signal.aborted) return Promise.reject(abortReason(signal))
  const next = Promise.withResolvers<PromptResult>()
  const cancel = () => next.reject(abortReason(signal))
  signal.addEventListener('abort', cancel, {once: true})
  this.tail = this.tail.then(async () => {
   signal.removeEventListener('abort', cancel)
   if (signal.aborted) return
   try {
    next.resolve(await this.run(config, prompt, signal, opts))
   } catch (error) {
    next.reject(error)
   }
  })
  return next.promise
 }

 close(): void {
  this.lifetime.abort(new Error('Overseer ACP session closed'))
  if (this.idle) void this.reset()
 }

 private async reset() {
  clearTimeout(this.idle)
  this.idle = undefined
  const client = this.connection?.client
  this.connection = undefined
  if (client) await stop(client.cwd, client)
 }

 private async run(config: Config, prompt: Prompt, signal: AbortSignal, opts: PromptOptions) {
  this.lifetime.signal.throwIfAborted()
  clearTimeout(this.idle)
  this.idle = undefined
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(new Error(`ACP overseer timed out after ${REVIEWER_TIMEOUT_MS}ms`)), REVIEWER_TIMEOUT_MS)
  const turn = AbortSignal.any([signal, this.lifetime.signal, timeout.signal])
  try {
   if (config.backend !== 'acp') throw new Error('overseer ACP review requires the acp backend')
   if (!config.agent?.trim()) throw new Error('overseer ACP review requires an agent')
   const spec = resolveAgent(config.agent, opts)
   const harness = reviewerHarness(spec.id)
   if (!harness) throw new Error(`ACP overseer harness "${spec.id}" does not provide verified tool-free isolation. Supported harnesses: omp, claude.`)
   const cmd = [spec.command, ...reviewerArgs(harness, spec)]
   const previous = this.connection
   if (previous && (previous.client.closed || !previous.client.proc.running || previous.key !== reviewerKey(spec, harness, config, cmd))) await this.reset()
   const warm = !!this.connection
   if (!this.connection) {
    const opened = await connect(spec, harness, cmd, config, turn)
    this.connection = opened
    void opened.client.proc.exited.then(() => {
     if (this.idle && this.connection === opened) void this.reset()
    })
   }
   const connection = this.connection
   turn.throwIfAborted()
   const text = typeof prompt === 'function' ? prompt(warm) : prompt
   const result = await dispatch(connection, spec.id, text, turn, opts)
   turn.throwIfAborted()
   if (!connection.key) throw new Error('Overseer ACP model or effort changed during the prompt')
   if (!this.idleMs || connection.client.closed || !connection.client.proc.running) {
    await this.reset()
    turn.throwIfAborted()
   } else this.idle = setTimeout(() => void this.reset(), this.idleMs).unref()
   return result
  } catch (error) {
   await this.reset()
   if (turn.aborted) throw abortReason(turn)
   throw error
  } finally {
   clearTimeout(timer)
  }
 }
}

export function reviewAcp(config: Config, prompt: string, signal: AbortSignal, opts?: PromptOptions) {
 return new OverseerAcpSession(0).prompt(config, prompt, signal, opts)
}
