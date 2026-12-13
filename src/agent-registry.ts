import {readFileSync, statSync} from 'node:fs'
import {homedir} from 'node:os'
import {delimiter, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

export interface AgentSpec {
 id: string
 name: string
 source: 'builtin' | 'custom'
 command: string
 args: string[]
 env?: Record<string, string>
 ready: boolean
 detail?: string
}

interface DiscoveryOptions {settingsPath?: string; localAppData?: string; path?: string}

const windows = process.platform === 'win32'
const shimDir = fileURLToPath(new URL('../shims', import.meta.url))

export function defaultSettingsPath() {
 return windows
  ? join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'Tern', 'settings.json')
  : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'tern', 'settings.json')
}

export function ternSettingsPath(env = process.env) {
 return env.TERN_CONFIG_DIR ? join(env.TERN_CONFIG_DIR, 'settings.json') : defaultSettingsPath()
}

function pathKey(path: string) {
 const absolute = resolve(path)
 return windows ? absolute.toLowerCase() : absolute
}

function executable(command: string,path=process.env.PATH??'') {
 const shimPaths=[shimDir,join(shimDir,'copilot-acp')].map(pathKey)
 const PATH = path.split(delimiter)
  .filter(dir => !shimPaths.includes(pathKey(dir.replace(/^"|"$/g, '')))).join(delimiter)
 return Bun.which(command, {PATH}) ?? undefined
}

function isFile(path: string) {
 try { return statSync(path).isFile() } catch { return false }
}

function customAgents(settingsPath: string): AgentSpec[] {
 let entries: unknown
 try {
  entries = JSON.parse(readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, '')).agents?.custom
 } catch {
  return []
 }
 if (!Array.isArray(entries)) return []
 return entries.flatMap((entry): AgentSpec[] => {
  if (!entry || entry.enabled === false || typeof entry.id !== 'string' || !entry.id.trim()
   || typeof entry.command !== 'string' || !entry.command.trim()) return []
  const {id, command} = entry
  const ready = !!executable(command)
  return [{
   id, name: typeof entry.name === 'string' && entry.name ? entry.name : id,
   source: 'custom', command, ready,
   args: Array.isArray(entry.args) ? entry.args.filter((arg: unknown) => typeof arg === 'string') : [],
   env: Object.fromEntries(Object.entries(entry.env ?? {}).filter(([,value]) => typeof value === 'string')) as Record<string, string>,
   detail: ready ? undefined : `Executable not found: ${command}`,
  }]
 })
}

export function discoverAgents(opts: DiscoveryOptions = {}): AgentSpec[] {
 const localAppData = opts.localAppData ?? process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
 const ternData = windows || opts.localAppData
  ? join(localAppData, 'Tern')
  : join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'tern')
 const launcher = executable('node') ?? executable('bun') ?? process.execPath
 const nodeAgent = (id: string, name: string, pkg: string, override?: string): AgentSpec => {
  const script = override || join(ternData, 'agents', id, 'node_modules', '@agentclientprotocol', pkg, 'dist', 'index.js')
  const detail = !isFile(script) ? `ACP entry point not found: ${script}` : undefined
  return {id, name, source: 'builtin', command: launcher, args: [script], ready: !detail, detail}
 }
 const codex = nodeAgent('codex', 'Codex', 'codex-acp', process.env.TERN_CODEX_ACP)
 const codexPath = process.env.CODEX_PATH || executable(windows ? 'codex.exe' : 'codex', opts.path)
  || (windows && executable(join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'), opts.path))
 if (codexPath) codex.env = {CODEX_PATH: codexPath}
 const copilot = process.env.TERN_COPILOT_BIN || executable('copilot',opts.path)
  || (windows ? join(localAppData, 'Programs', 'Microsoft VS Code', 'bin', 'copilot-shim', 'copilot.exe') : 'copilot')
 const copilotReady = !!executable(copilot,opts.path)
 const agy = process.env.TERN_AGY_BIN || executable('agy')
  || (windows ? join(localAppData, 'agy', 'bin', 'agy.exe') : 'agy')
 const agyReady = !!executable(agy)
 const builtins: AgentSpec[] = [
  codex,
  nodeAgent('claude', 'Claude Code', 'claude-agent-acp', process.env.TERN_CLAUDE_ACP),
  {id: 'copilot', name: 'GitHub Copilot', source: 'builtin', command: copilot, args: ['--acp'], ready: copilotReady,
   detail: copilotReady ? undefined : `Executable not found: ${copilot}`},
  {id: 'agy', name: 'Antigravity', source: 'builtin', command: agy, args: ['acp'], ready: agyReady,
   detail: agyReady ? undefined : `Executable not found: ${agy}`},
 ]
 const agents = new Map(builtins.map(agent => [agent.id, agent]))
 for (const agent of customAgents(opts.settingsPath ?? defaultSettingsPath())) agents.set(agent.id.toLowerCase(), agent)
 return [...agents.values()]
}

export function resolveAgent(agentId: string, opts?: DiscoveryOptions): AgentSpec {
 const agents = discoverAgents(opts)
 const agent = agents.find(spec => spec.id.toLowerCase() === agentId.toLowerCase())
 if (agent?.ready) return agent
 const available = agents.filter(spec => spec.ready).map(spec => spec.id).join(', ') || '(none)'
 const reason = agent ? `Unavailable Tern ACP agent "${agentId}": ${agent.detail}` : `Unknown Tern ACP agent "${agentId}"`
 throw new Error(`${reason}. Available agent IDs: ${available}`)
}

export function codexConfig(raw?: string, effort?: string) {
 const config = raw ? JSON.parse(raw) : {}
 if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('CODEX_CONFIG must be a JSON object')
 // Codex clamps the requested window to the active model's max_context_window.
 config.model_context_window ??= 1_000_000
 if (effort) config.model_reasoning_effort = effort
 return JSON.stringify(config)
}

export function providerIcon(agentId?: string): string {
 const id = agentId?.trim().toLowerCase() ?? ''
 switch (id) {
  case 'codex': case 'openai': return 'provider:openai'
  case 'claude': case 'anthropic': return 'provider:anthropic'
  case 'copilot': case 'github-copilot': return 'provider:github-copilot'
  case 'agy': case 'antigravity': return 'provider:google-antigravity'
  case 'zcode': case 'zcode-acp': return 'provider:zai'
  case 'devin-acp': return 'provider:devin'
  case 'omp': return 'app-omp'
 }
 const slug = id.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
 return slug ? `provider:${slug}` : 'user'
}

export function handoffAgents(opts: DiscoveryOptions = {}) {
 const ompBin = executable(process.env.TERN_OMP_BIN || 'omp')
 const omp = {id: 'omp', name: 'omp', source: 'native' as const, ready: !!ompBin, detail: ompBin ? undefined : 'Executable not found: omp'}
 const acp = discoverAgents(opts).filter(agent => agent.id.toLowerCase() !== 'omp')
 return [omp, ...acp].map(({id, name, source, ready, detail}) => ({id, name, source, ready, detail, icon: providerIcon(id)}))
}

export function effortsForAgent(agentId: string): string[] {
 const id = agentId.toLowerCase()
 if (id === 'omp') return ['auto', 'xhigh', 'high', 'medium', 'low', 'minimal', 'max', 'off']
 if (id === 'codex') return ['xhigh', 'high', 'medium', 'low', 'minimal']
 return ['xhigh', 'high', 'medium', 'low']
}
