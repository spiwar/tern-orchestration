import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {AcpClient} from './acp-client'
import {configOptions, mergeSessionConfig, parseAgentCatalog, selectChoices, unavailableModel, type AcpSessionConfig} from './agent-catalog'
import {resolveAgent, type AgentSpec} from './agent-registry'
import type {Config} from './monitor-types'
import {providerUsage} from './worker-output'

type ReviewerHarness = 'omp' | 'claude'

const REVIEWER_TIMEOUT_MS = 120_000
const ACP_FRAMING_BYTES = 512
const UTF8 = new TextEncoder()
const REVIEWER_INITIALIZE = {protocolVersion: 1, clientCapabilities: {}, clientInfo: {name: 'tern-orchestration-monitor', version: '0.1.0'}}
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
 'OMP_PROFILE',
 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID',
 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_APPLICATION_CREDENTIALS',
 'COPILOT_GITHUB_TOKEN', 'AZURE_OPENAI_API_KEY', 'AZURE_OPENAI_ENDPOINT', 'AZURE_OPENAI_API_VERSION',
 'GROQ_API_KEY', 'CEREBRAS_API_KEY', 'XAI_API_KEY', 'OPENROUTER_API_KEY', 'KILO_API_KEY',
 'MISTRAL_API_KEY', 'ZAI_API_KEY', 'MINIMAX_API_KEY', 'CURSOR_ACCESS_TOKEN', 'CLINE_API_KEY', 'AI_GATEWAY_API_KEY',
 'AWS_PROFILE', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_REGION', 'AWS_DEFAULT_REGION',
 'AWS_BEARER_TOKEN_BEDROCK',
].map(key => [key, true]))
const SAFE_AGENT_ENV: Record<string, true> = {CLAUDE_CODE_EXECUTABLE: true}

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

function reviewerEnv(spec: AgentSpec): Record<string, string | undefined> {
 const env: Record<string, string | undefined> = {}
 for (const key of Object.keys(process.env)) {
  if (!ENV_ALLOWLIST[key.toUpperCase()]) env[key] = undefined
 }
 for (const [key, value] of Object.entries(spec.env ?? {})) {
  if (value !== undefined && SAFE_AGENT_ENV[key.toUpperCase()]) env[key] = value
 }
 return env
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

function usageNumbers(value: unknown): {tokens: number | null; cost: number | null} {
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
 const error = new Error(typeof reason === 'string' && reason ? reason : 'monitor ACP review aborted')
 error.name = 'AbortError'
 return error
}

export async function reviewAcp(
 config: Config,
 prompt: string,
 signal: AbortSignal,
 opts: {settingsPath?: string; agentOverrides?: AgentSpec[]; onDispatch?: () => void} = {},
): Promise<{text: string; tokens: number; cost: number | null; tokensUnknown?: boolean}> {
 if (config.backend !== 'acp') throw new Error('monitor ACP review requires the acp backend')
 if (!config.agent?.trim()) throw new Error('monitor ACP review requires an agent')
 if (config.maxTokens !== undefined) throw new Error('monitor ACP review does not support maxTokens because token limits cannot be enforced')
 signal.throwIfAborted()
 const spec = resolveAgent(config.agent, opts)
 const harness = reviewerHarness(spec.id)
 if (!harness) {
  throw new Error(`ACP monitor harness "${spec.id}" does not provide verified tool-free isolation. Supported harnesses: omp, claude.`)
 }
 const cwd = await mkdtemp(join(tmpdir(), 'tern-monitor-'))
 const controller = new AbortController()
 const forwardAbort = () => controller.abort(signal.reason)
 if (signal.aborted) controller.abort(signal.reason)
 else signal.addEventListener('abort', forwardAbort, {once: true})
 const timer = setTimeout(() => controller.abort(new Error(`ACP monitor timed out after ${REVIEWER_TIMEOUT_MS}ms`)), REVIEWER_TIMEOUT_MS)
 const reviewSignal = controller.signal
 let client: AcpClient | undefined
 try {
  client = new AcpClient([spec.command, ...reviewerArgs(harness, spec)], cwd, reviewerEnv(spec))
  let sessionConfig: AcpSessionConfig = {}
  let output = ''
  let usage: {tokens: number | null; cost: number | null} = {tokens: null, cost: null}
  const setConfig = (next: AcpSessionConfig | undefined) => {
   if (next && typeof next === 'object') sessionConfig = mergeSessionConfig(sessionConfig, next)
  }
  const request = async (stage: string, method: string, params: any) => {
   try {
    return await client!.request(method, params, {signal: reviewSignal})
   } catch (error) {
    if (reviewSignal.aborted) throw abortReason(reviewSignal)
    throw new Error(`ACP monitor ${stage} failed: ${message(error)}`)
   }
  }
  client.on('notification', m => {
   const update = m.params?.update ?? m.params
   const kind = update?.sessionUpdate ?? update?.type
   if (kind === 'config_option_update') setConfig(update)
   else if (kind === 'agent_message_chunk') {
    const text = typeof update.content === 'string' ? update.content : (update.content?.text ?? update.text ?? '')
    if (typeof text === 'string') output += text
   } else if (kind === 'usage_update') {
    const parsed = usageNumbers(update)
    if (parsed.tokens !== null || parsed.cost !== null) usage = parsed
   }
  })
  client.on('request', m => {
   if (m.method === 'session/request_permission') denyPermission(client!, m.id, m.params)
   else client!.respondError(m.id, -32601, 'Monitor reviewer does not support client methods')
  })
  const init = await request('initialize', 'initialize', REVIEWER_INITIALIZE)
  setConfig(init)
  const created = await request('session/new', 'session/new', reviewerSessionParams(harness, cwd))
  setConfig(created)
  const sessionId = created?.sessionId ?? created?.id
  if (typeof sessionId !== 'string' || !sessionId) throw new Error(`ACP agent "${spec.id}" did not return a session ID`)

  const models = parseAgentCatalog(spec.id, init, sessionConfig).models
  const requestedModel = config.model.trim()
  const match = models.find(model => model.id === requestedModel)
  if (models.length && !match) throw new Error(unavailableModel(requestedModel, spec.id, models))
  const modelId = match?.id ?? requestedModel
  if (!modelId) throw new Error('monitor ACP review requires a model')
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

  reviewSignal.throwIfAborted()
  opts.onDispatch?.()
  const result = await request('prompt', 'session/prompt', {sessionId, prompt: [{type: 'text', text: prompt}]})
  reviewSignal.throwIfAborted()
  const stopReason = result?.stopReason
  if (typeof stopReason === 'string' && stopReason && stopReason !== 'end_turn') {
   throw new Error(`ACP monitor reviewer "${spec.id}" stopped with "${stopReason}".`)
  }
  const applyUsage = (value: unknown) => {
   const parsed = usageNumbers(value)
   if (parsed.tokens !== null || parsed.cost !== null) usage = parsed
  }
  const resultUsage = result?.usage ?? result?._meta?.usage
  if (resultUsage != null) applyUsage(resultUsage)
  else if (hasUsage(result)) applyUsage(result)
  const text = output.trim()
  const tokensUnknown = usage.tokens === null
  const tokens = usage.tokens ?? estimateAcpPromptTokens(prompt) + estimateTokens(text)
  return tokensUnknown ? {text, tokens, cost: usage.cost, tokensUnknown: true} : {text, tokens, cost: usage.cost}
 } catch (error) {
  if (reviewSignal.aborted) throw abortReason(reviewSignal)
  throw error
 } finally {
  clearTimeout(timer)
  signal.removeEventListener('abort', forwardAbort)
  await client?.stop().catch(() => {})
  await rm(cwd, {recursive: true, force: true}).catch(() => {})
 }
}
