import {readFileSync, statSync} from 'node:fs'
import {homedir} from 'node:os'
import {basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep} from 'node:path'
import {fileURLToPath} from 'node:url'
import {codexConfig, providerProfile} from './provider-profiles'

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

interface DiscoveryOptions {settingsPath?: string; localAppData?: string; path?: string; agentOverrides?: AgentSpec[]}

export interface ClaudeCliOptions {localAppData?: string; path?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; arch?: string}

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

function ternDataDir(localAppData: string | undefined, platform = process.platform, env = process.env) {
 const local = localAppData ?? (platform === 'win32' ? env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local') : undefined)
 return platform === 'win32' || local
  ? join(local ?? join(homedir(), 'AppData', 'Local'), 'Tern')
  : join(env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'tern')
}

function claudeSdkPackages(platform: NodeJS.Platform, arch: string) {
 const base = `claude-agent-sdk-${platform}-${arch}`
 if (platform !== 'linux') return [base]
 let musl = false
 if (process.platform === 'linux') {
  try {
   const report = process.report?.getReport() as {header?: {glibcVersionRuntime?: string}} | undefined
   musl = !report?.header?.glibcVersionRuntime
  } catch {}
 }
 const alternate = `${base}-musl`
 return musl ? [alternate, base] : [base, alternate]
}

function claudeModuleRoots(adapterPath: string) {
 if (!isAbsolute(adapterPath)) return []
 let dir = dirname(adapterPath)
 while (basename(dir) !== 'node_modules') {
  const parent = dirname(dir)
  if (parent === dir) return [join(dirname(adapterPath), 'node_modules')]
  dir = parent
 }
 const parts = relative(dir, adapterPath).split(sep)
 const packageParts = parts[0]?.startsWith('@') ? parts.slice(0, 2) : parts.slice(0, 1)
 const packageRoot = parts.length > 1 ? join(dir, ...packageParts) : dir
 return [...new Set([join(packageRoot, 'node_modules'), dir])]
}

function claudeBundleCandidates(adapterPath: string, packages: string[], binary: string) {
 return claudeModuleRoots(adapterPath).flatMap(root => packages.flatMap(pkg => [
  join(root, '@anthropic-ai', pkg, binary),
  join(root, '@anthropic-ai', 'claude-agent-sdk', 'node_modules', '@anthropic-ai', pkg, binary),
 ]))
}

export function resolveClaudeCli(opts: ClaudeCliOptions = {}): string | undefined {
 const env = opts.env ?? process.env
 const platform = opts.platform ?? process.platform
 const arch = opts.arch ?? process.arch
 if (env.CLAUDE_CODE_EXECUTABLE) return env.CLAUDE_CODE_EXECUTABLE
 const onPath = executable(platform === 'win32' ? 'claude.exe' : 'claude', opts.path ?? env.PATH ?? '')
 if (onPath) return onPath
 const binary = platform === 'win32' ? 'claude.exe' : 'claude'
 const packages = claudeSdkPackages(platform, arch)
 const adapterRoot = join(ternDataDir(opts.localAppData, platform, env), 'agents', 'claude')
 const roots = [
  ...(env.TERN_CLAUDE_ACP ? claudeBundleCandidates(env.TERN_CLAUDE_ACP, packages, binary) : []),
  ...claudeBundleCandidates(join(adapterRoot, 'node_modules', '@agentclientprotocol', 'claude-agent-acp', 'dist', 'index.js'), packages, binary),
 ]
 return roots.find(isFile)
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
 const ternData = ternDataDir(opts.localAppData)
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
 const claude = nodeAgent('claude', 'Claude Code', 'claude-agent-acp', process.env.TERN_CLAUDE_ACP)
 const claudePath = claude.env?.CLAUDE_CODE_EXECUTABLE ?? process.env.CLAUDE_CODE_EXECUTABLE
  ?? executable(windows ? 'claude.exe' : 'claude', opts.path)
 if (claudePath) claude.env = {...claude.env, CLAUDE_CODE_EXECUTABLE: claudePath}
 const copilot = process.env.TERN_COPILOT_BIN || executable('copilot',opts.path)
  || (windows ? join(localAppData, 'Programs', 'Microsoft VS Code', 'bin', 'copilot-shim', 'copilot.exe') : 'copilot')
 const copilotReady = !!executable(copilot,opts.path)
 const agy = process.env.TERN_AGY_BIN || executable('agy')
  || (windows ? join(localAppData, 'agy', 'bin', 'agy.exe') : 'agy')
 const agyReady = !!executable(agy)
 const omp = process.env.TERN_OMP_BIN || executable('omp', opts.path)
  || join(ternData, 'omp', 'bin', windows ? 'omp.exe' : 'omp')
 const ompReady = !!executable(omp, opts.path)
 const vibe = executable('vibe-acp', opts.path)
 const builtins: AgentSpec[] = [
  codex,
  claude,
  {id: 'copilot', name: 'GitHub Copilot', source: 'builtin', command: copilot, args: ['--acp'], ready: copilotReady,
   detail: copilotReady ? undefined : `Executable not found: ${copilot}`},
  {id: 'agy', name: 'Antigravity', source: 'builtin', command: agy, args: ['acp'], ready: agyReady,
   detail: agyReady ? undefined : `Executable not found: ${agy}`},
  {id: 'omp', name: 'omp', source: 'builtin', command: omp, args: ['acp'], ready: ompReady,
   detail: ompReady ? undefined : `Executable not found: ${omp}`},
  {id: 'vibe', name: 'Mistral Vibe', source: 'builtin', command: vibe ?? 'vibe-acp', args: [], ready: !!vibe,
   detail: vibe ? undefined : 'Executable not found: vibe-acp'},
 ]
 const agents = new Map(builtins.map(agent => [agent.id, agent]))
 for (const agent of customAgents(opts.settingsPath ?? defaultSettingsPath())) {
  const id = agent.id.toLowerCase()
  if (agents.get(id)?.source !== 'builtin') agents.set(id, agent)
 }
 for (const agent of opts.agentOverrides ?? []) agents.set(agent.id.toLowerCase(), agent)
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

export {codexConfig}

export function providerIcon(agentId?: string): string {
 return providerProfile(agentId).icon
}

export function handoffAgents(opts: DiscoveryOptions = {}) {
 const ompBin = executable(process.env.TERN_OMP_BIN || 'omp')
 const omp = {id: 'omp', name: 'omp', source: 'native' as const, ready: !!ompBin, detail: ompBin ? undefined : 'Executable not found: omp'}
 const acp = discoverAgents(opts).filter(agent => agent.id.toLowerCase() !== 'omp')
 return [omp, ...acp].map(({id, name, source, ready, detail}) => ({id, name, source, ready, detail, icon: providerIcon(id)}))
}

export function effortsForAgent(agentId: string): string[] {
 return [...providerProfile(agentId).efforts]
}
