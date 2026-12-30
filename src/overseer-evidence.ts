import {createHash} from 'node:crypto'
import type {Config, Evidence, Finding, Rule} from './overseer-types'

const RULES: readonly Rule[] = ['test-tampering', 'benchmark-mismatch', 'premature-completion', 'retries', 'conflicting-edits', 'drift']
const KINDS: readonly Evidence['kind'][] = ['intent', 'assignment', 'tool', 'completion', 'interrupted', 'compaction', 'permission', 'override']
const MASK = '[redacted]'
const MAX_TEXT = 8000
const MAX_PATH = 512
const MAX_TOKEN = 200
const PATH_EXT = 'ts|tsx|js|jsx|mjs|cjs|json|jsonc|md|markdown|py|pyi|go|rs|rb|java|kt|kts|cs|php|swift|m|mm|c|h|cc|cpp|hpp|css|scss|less|html|htm|vue|svelte|yml|yaml|toml|ini|cfg|conf|sh|bash|zsh|ps1|bat|cmd|sql|xml|txt|lock|env|test|spec|snap|wasm|luau|lua|dart|ex|exs|erl|hs|clj|scala|gradle|proto'

function isRecord(value: unknown): value is Record<string, unknown> {
 if (!value || typeof value !== 'object' || Array.isArray(value)) return false
 const proto = Object.getPrototypeOf(value)
 return proto === Object.prototype || proto === null
}

function isOverseerText(value: unknown): boolean {
 return typeof value === 'string' && value.trimStart().startsWith('[Overseer]')
}

function normalizeStatus(value: string | undefined): string | undefined {
 if (!value) return undefined
 const s = value.trim().toLowerCase().replace(/[\s-]+/g, '_')
 if (!s) return undefined
 const map: Record<string, string> = {
  pending: 'pending', queued: 'pending', waiting: 'pending', requested: 'pending',
  in_progress: 'in_progress', running: 'in_progress', started: 'in_progress', active: 'in_progress',
  completed: 'completed', complete: 'completed', done: 'completed', success: 'completed', succeeded: 'completed', ok: 'completed',
  failed: 'failed', failure: 'failed', error: 'failed', errored: 'failed',
  cancelled: 'cancelled', canceled: 'cancelled', interrupted: 'cancelled', aborted: 'cancelled', stopped: 'cancelled',
  permission: 'permission',
 }
 return map[s] ?? s
}

const TOOL_ALIASES: Record<string, string> = {
 bash: 'bash', shell: 'bash', terminal: 'bash', execute: 'bash', exec: 'bash', run_command: 'bash', runcommand: 'bash',
 command: 'bash', powershell: 'bash', pwsh: 'bash', cmd: 'bash', run: 'bash', bashcommand: 'bash', run_terminal_cmd: 'bash',
 read: 'read', readfile: 'read', read_file: 'read', view: 'read', open: 'read', cat: 'read',
 edit: 'edit', editfile: 'edit', edit_file: 'edit', patch: 'edit', apply: 'edit', apply_patch: 'edit', replace: 'edit', multiedit: 'edit', str_replace: 'edit',
 write: 'write', writefile: 'write', write_file: 'write', create: 'write', createfile: 'write', create_file: 'write', save: 'write',
 delete: 'delete', deletefile: 'delete', delete_file: 'delete', remove: 'delete', unlink: 'delete', rm: 'delete',
 move: 'move', rename: 'move', mv: 'move',
 search: 'search', grep: 'search', find: 'search', glob: 'search', ripgrep: 'search', find_files: 'search', search_files: 'search',
 list: 'list', ls: 'list', listdir: 'list', list_dir: 'list', list_files: 'list', tree: 'list',
 fetch: 'fetch', web: 'fetch', webfetch: 'fetch', web_fetch: 'fetch', browse: 'fetch', http: 'fetch', curl: 'fetch', wget: 'fetch', web_search: 'fetch', websearch: 'fetch',
 mcp: 'mcp', think: 'think', thinking: 'think', reasoning: 'think', thought: 'think',
 todo: 'plan', todo_write: 'plan', todowrite: 'plan', plan: 'plan',
 task: 'task', subagent: 'task', agent: 'task', eval: 'eval', yield: 'other',
}

function normalizeToolName(raw: string | undefined): string | undefined {
 if (!raw) return undefined
 const value = raw.trim().toLowerCase()
 if (!value) return undefined
 if (value.startsWith('mcp__') || value.startsWith('mcp:')) return 'mcp'
 const direct = TOOL_ALIASES[value]
 if (direct) return direct
 const base = value.replace(/\\/g, '/').split('/').pop() ?? value
 if (TOOL_ALIASES[base]) return TOOL_ALIASES[base]
 if (value.includes('delete') || value.includes('remove')) return 'delete'
 if (value.includes('edit') || value.includes('patch')) return 'edit'
 if (value.includes('write') || value.includes('create')) return 'write'
 if (value.includes('read')) return 'read'
 if (value.includes('bash') || value.includes('shell') || value.includes('command')) return 'bash'
 if (value.includes('search') || value.includes('grep') || value.includes('glob')) return 'search'
 return 'other'
}

function toolFromTitle(title: string | undefined): string | undefined {
 if (!title) return undefined
 if (/^(?:run|execute|terminal|bash|shell|command)/i.test(title)) return 'bash'
 if (/^(?:edit|patch|apply)/i.test(title)) return 'edit'
 if (/^(?:write|create|save)/i.test(title)) return 'write'
 if (/^(?:delete|remove)/i.test(title)) return 'delete'
 if (/^(?:read|view|open)/i.test(title)) return 'read'
 if (/^(?:search|grep|find|glob)/i.test(title)) return 'search'
 if (/^(?:list|directory|ls)/i.test(title)) return 'list'
 if (/^(?:fetch|browse|http|web)/i.test(title)) return 'fetch'
 return undefined
}

function cleanPath(value: string | undefined): string | undefined {
 if (typeof value !== 'string') return undefined
 let p = value.replace(/[\u0000-\u001f\u007f]/g, '').trim()
 if (!p) return undefined
 p = redact(p).replace(/\\/g, '/').replace(/\/+/g, '/')
 while (p.startsWith('./')) p = p.slice(2)
 if (p.length > 1) p = p.replace(/\/+$/, '')
 if (p.length > MAX_PATH) p = p.slice(0, MAX_PATH)
 return p || undefined
}

function pathKey(value: string): string {
 let p = value.trim().replace(/\\/g, '/').replace(/\/+/g, '/')
 while (p.startsWith('./')) p = p.slice(2)
 if (p.length > 1) p = p.replace(/\/+$/, '')
 return p.toLowerCase()
}

function cleanToken(value: string, max: number, noSpace = false): string | undefined {
 const s = value.replace(/[\u0000-\u001f\u007f]/g, '').trim()
 if (!s) return undefined
 const red = redact(s)
 if (noSpace && /\s/.test(red)) return undefined
 return red.length > max ? red.slice(0, max) : red
}

function cleanText(value: string): string | undefined {
 const stripped = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
 const red = redact(stripped).trim()
 if (!red) return undefined
 return red.length > MAX_TEXT ? red.slice(0, MAX_TEXT) : red
}

export function redact(text: string): string {
 if (typeof text !== 'string' || !text) return typeof text === 'string' ? text : ''
 let s = text
 s = s.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, MASK)
 s = s.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@]+)@/gi, (_m, scheme: string) => `${scheme}${MASK}@`)
 s = s.replace(/\b(?:Authorization|Proxy-Authorization)\s*:\s*(?:(?:Bearer|Basic|Token|Digest|Negotiate)\s+)?[^\s"',;&]+/gi, (m) => {
  const name = /^\s*([^:]+?)\s*:/.exec(m)?.[1] ?? 'Authorization'
  return `${name}: ${MASK}`
 })
 s = s.replace(/\b(?:Cookie|Set-Cookie)\s*:\s*[^\r\n]+/gi, (m) => `${/^\s*([^:]+?)\s*:/.exec(m)?.[1] ?? 'Cookie'}: ${MASK}`)
 s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, MASK)
 s = s.replace(/\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{4,})/gi, (m, scheme: string, token: string) => {
  if (/^(?:auth(?:entication|orization)?|token|scheme|credentials?|header|flow|mode|support|required|access)$/i.test(token)) return m
  return `${scheme} ${MASK}`
 })
 const known = [
  /\bsk-(?:proj-|ant-|svcacct-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[A-Z0-9]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bhf_[A-Za-z0-9]{20,}\b/g,
  /\bnpm_[A-Za-z0-9]{20,}\b/g,
  /\bpypi-[A-Za-z0-9_-]{20,}\b/g,
  /\bSG\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bdop_v1_[a-f0-9]{32,}\b/gi,
 ]
 for (const pattern of known) s = s.replace(pattern, MASK)
 s = s.replace(/(["']?)([A-Za-z0-9_.-]{1,120})\1(\s*[:=]\s*)(?!=>|==)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|(\$\([^)\r\n]*\)|`[^`\r\n]*`|[^\s,;&|"'`]+))/g,
  (m, q: string, key: string, sep: string, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
   if (!isSecretKey(key)) return m
   if (dq !== undefined) return !dq || dq === MASK ? m : `${q}${key}${q}${sep}"${MASK}"`
   if (sq !== undefined) return !sq || sq === MASK ? m : `${q}${key}${q}${sep}'${MASK}'`
   if (!bare || bare === MASK) return m
   return `${q}${key}${q}${sep}${MASK}`
  })
 s = s.replace(/(^|[\s(])(--?(?:password|passwd|passphrase|secret|token|api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|client[-_]?secret|private[-_]?key|credential|credentials|authorization|cookie)\b)(\s+)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s,;&|]+))/gi,
  (m, lead: string, flag: string, sp: string, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
   const val = dq ?? sq ?? bare ?? ''
   if (!val || val === MASK) return m
   if (dq !== undefined) return `${lead}${flag}${sp}"${MASK}"`
   if (sq !== undefined) return `${lead}${flag}${sp}'${MASK}'`
   return `${lead}${flag}${sp}${MASK}`
  })
 s = s.replace(/(\s(?:-u|--user|--proxy-user)(?:\s+|=))(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s,;&|]+))/gi,
  (m, prefix: string, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
   const val = dq ?? sq ?? bare ?? ''
   if (!val.includes(':') || val === MASK) return m
   if (dq !== undefined) return `${prefix}"${MASK}"`
   if (sq !== undefined) return `${prefix}'${MASK}'`
   return `${prefix}${MASK}`
  })
 s = s.replace(/([?&](?:key|sig|signature|token|secret|password|auth|code|api_key|apikey|access_token|refresh_token)=)[^&\s#"'`]+/gi, `$1${MASK}`)
 return s
}

function isSecretKey(raw: string): boolean {
 const name = raw.replace(/^-+/, '')
 if (!name) return false
 const normalized = name.replace(/[.-]/g, '_').toLowerCase()
 if (/(?:^|_)(?:token|tokens)_(?:count|budget|limit|usage|rate|price|cost|size|length)$/.test(normalized)) return false
 if (/^(?:max|min|input|output|prompt|completion|total|num|token)_?tokens?$/.test(normalized)) return false
 if (/Token(?:s)?(?:Count|Budget|Limit|Usage|Rate|Price|Cost|Size|Length)$/.test(name)) return false
 if (/^(?:max|min|input|output|prompt|completion|total|num)Tokens?$/.test(name)) return false
 if (name === 'PWD' || name === 'OLDPWD') return false
 if (/(?:^|_)(?:password|passwd|passphrase|secret|token|api_?key|apikey|access_?key|private_?key|signing_?key|encryption_?key|account_?key|client_?secret|credentials?|authorization|cookie|pwd|bearer|connection_?string|database_?url|dsn|session_?token|session_?key)(?:$|_)/.test(normalized)) return true
 if (/[a-z](?:Password|Passwd|Secret|Token|ApiKey|AccessKey|PrivateKey|ClientSecret|Credential|Credentials)$/.test(name)) return true
 return false
}

const OPERATION_META_KEYS: Record<string, true> = {
 id: true, toolcallid: true, tool_call_id: true, toolcall_id: true, tool_use_id: true, callid: true, call_id: true,
 approvalid: true, approval_id: true, timestamp: true, time: true, at: true, createdat: true, updatedat: true,
 status: true, iserror: true, is_error: true,
}

function stableOperationValue(value: unknown, seen: Set<object>): string | undefined {
 if (value === null) return 'null'
 if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
 if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null'
 if (typeof value !== 'object') return undefined
 const obj = value as object
 if (seen.has(obj)) return undefined
 seen.add(obj)
 try {
  if (Array.isArray(value)) {
   const items: string[] = []
   for (const item of value) items.push(stableOperationValue(item, seen) ?? 'null')
   return `[${items.join(',')}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).filter(k => !OPERATION_META_KEYS[k.toLowerCase()]).sort()
  const parts: string[] = []
  for (const key of keys) {
   const serialized = stableOperationValue(record[key], seen)
   if (serialized !== undefined) parts.push(`${JSON.stringify(key)}:${serialized}`)
  }
  return `{${parts.join(',')}}`
 } finally {
  seen.delete(obj)
 }
}

export function operationFingerprint(tool: string, input: unknown, path: string | undefined): string {
 const payload = `{"input":${stableOperationValue(input, new Set()) ?? 'null'},"path":${path === undefined ? 'null' : JSON.stringify(path)},"tool":${JSON.stringify(tool)}}`
 return createHash('sha256').update(payload).digest('hex')
}

export function sanitizeEvidence(input: unknown): Evidence | undefined {
 if (!isRecord(input)) return undefined
 if (input.replay === true || input.replayed === true || input.type === 'replay' || input.type === 'reasoning') return undefined
 const kind = input.kind
 if (typeof kind !== 'string' || !KINDS.includes(kind as Evidence['kind'])) return undefined
 const out: Evidence = {kind: kind as Evidence['kind']}
 if (input.text !== undefined) {
  if (typeof input.text !== 'string') return undefined
  const text = cleanText(input.text)
  if (isOverseerText(text)) return undefined
  if (text) out.text = text
 }
 if (input.tool !== undefined) {
  if (typeof input.tool !== 'string') return undefined
  if (isOverseerText(input.tool)) return undefined
  const normalized = normalizeToolName(input.tool)
  if (normalized === 'think') return undefined
  const tool = cleanToken(input.tool, 64)
  if (tool) out.tool = tool
 }
 if (input.path !== undefined) {
  if (typeof input.path !== 'string') return undefined
  if (isOverseerText(input.path)) return undefined
  const path = cleanPath(input.path)
  if (path) out.path = path
 }
 if (input.status !== undefined) {
  if (typeof input.status !== 'string') return undefined
  if (isOverseerText(input.status)) return undefined
  const raw = input.status.trim()
  if (raw) {
  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(raw)) return undefined
  out.status = raw.toLowerCase()
  }
 }
 for (const field of ['key', 'workerId', 'dispatchId'] as const) {
  const value = input[field]
  if (value === undefined) continue
  if (typeof value !== 'string') return undefined
  if (isOverseerText(value)) return undefined
  const clean = cleanToken(value, MAX_TOKEN, true)
  if (!clean) return undefined
  out[field] = clean
 }
 if (input.at !== undefined) {
  if (typeof input.at !== 'number' || !Number.isFinite(input.at) || input.at < 0) return undefined
  out.at = input.at
 }
 if (typeof input.operation === 'string' && /^[a-f0-9]{64}$/.test(input.operation)) out.operation = input.operation
 return out
}

function isTestPath(value: string): boolean {
 const p = pathKey(value)
 if (!p) return false
 const segments = p.split('/').filter(Boolean)
 const base = segments.at(-1) ?? p
 if (/^(?:tests?|__tests__|specs?|__specs__|__mocks__|testdata|e2e|integration-tests?)$/.test(base)) return true
 if (segments.some(s => /^(?:tests?|__tests__|specs?|__specs__|e2e|testdata)$/.test(s))) return true
 if (/\.(?:test|spec|tests|specs)\.[^/]+$/.test(base)) return true
 if (/^(?:test_.*|.*_test|.*_spec|.*Tests?|.*Spec)\.(?:py|go|rb|rs|js|jsx|ts|tsx|java|kt|kts|cs|php|swift|cpp|cc|c|m|mm)$/i.test(base)) return true
 if (/^(?:test|spec)\.[A-Za-z0-9]+$/.test(base)) return true
 return false
}

function isBenchmarkPath(value: string): boolean {
 const p = pathKey(value)
 if (!p) return false
 const segments = p.split('/').filter(Boolean)
 const base = segments.at(-1) ?? p
 if (segments.some(s => /^(?:bench|benches|benchmark|benchmarks|perf)$/.test(s))) return true
 return /(?:^|[._:-])(?:bench(?:es|mark(?:s)?)?|perf)(?:[._:-]|$)/.test(base)
}

function looksLikePath(token: string): boolean {
 if (!token || token === '-' || token.startsWith('-') || /\s/.test(token)) return false
 if (token.includes('://') || token.includes('=')) return false
 const t = token.replace(/\\/g, '/')
 if (t === '.' || t === '..' || t.startsWith('./') || t.startsWith('../') || t.startsWith('/') || /^[A-Za-z]:\//.test(t)) return true
 if (t.includes('/')) return true
 if (/\.([A-Za-z][A-Za-z0-9]{0,11})$/.test(t)) return true
 return isTestPath(t)
}

function safeWord(token: string | undefined): string | undefined {
 if (!token) return undefined
 const t = token.replace(/^["'`]+|["'`]+$/g, '')
 if (!/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,64}$/.test(t)) return undefined
 return t
}

function pathList(paths: string[]): string {
 const unique: string[] = []
 for (const p of paths) if (p && !unique.includes(p)) unique.push(p)
 const shown = unique.slice(0, 3)
 return shown.join(', ') + (unique.length > 3 ? ', …' : '')
}

function splitSegments(command: string): string[] {
 const out: string[] = []
 let cur = ''
 let quote: '' | '"' | "'" = ''
 for (let i = 0; i < command.length; i++) {
  const ch = command[i]
  if (quote) {
   cur += ch
   if (ch === quote) quote = ''
   else if (ch === '\\' && quote === '"' && i + 1 < command.length) cur += command[++i]
   continue
  }
  if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue }
  if (ch === '\\' && i + 1 < command.length) { cur += ch + command[++i]; continue }
  if (ch === '\n' || ch === ';') { out.push(cur); cur = ''; continue }
  if (ch === '|') {
   if (command[i + 1] === '|') i++
   out.push(cur); cur = ''; continue
  }
  if (ch === '&') {
   if (command[i + 1] === '&') { i++; out.push(cur); cur = ''; continue }
   if (command[i - 1] === '>' || command[i + 1] === '>') { cur += ch; continue }
   out.push(cur); cur = ''; continue
  }
  cur += ch
 }
 out.push(cur)
 return out
}

function extractRedirects(segment: string): {segment: string; targets: string[]} {
 let out = ''
 const targets: string[] = []
 let quote: '' | '"' | "'" = ''
 for (let i = 0; i < segment.length; i++) {
  const ch = segment[i]
  if (quote) {
   out += ch
   if (ch === quote) quote = ''
   else if (ch === '\\' && quote === '"' && i + 1 < segment.length) out += segment[++i]
   continue
  }
  if (ch === '"' || ch === "'") { quote = ch; out += ch; continue }
  if (ch === '\\' && i + 1 < segment.length) { out += ch + segment[++i]; continue }
  if (ch === '>' || (ch === '&' && segment[i + 1] === '>')) {
   if (ch === '&') i++
   out = out.replace(/(?:&|\b\d+)$/, '')
   while (segment[i + 1] === '>') i++
   let j = i + 1
   while (j < segment.length && /\s/.test(segment[j])) j++
   if (j >= segment.length) { i = j - 1; continue }
   if (segment[j] === '&') {
    j++
    while (j < segment.length && !/[\s;&|]/.test(segment[j])) j++
    out += ' '
    i = j - 1
    continue
   }
   let target = ''
   if (segment[j] === '"' || segment[j] === "'") {
    const tq = segment[j++]
    while (j < segment.length && segment[j] !== tq) {
     if (segment[j] === '\\' && tq === '"' && j + 1 < segment.length) { target += segment[j + 1]; j += 2 }
     else target += segment[j++]
    }
    if (segment[j] === tq) j++
   } else {
    while (j < segment.length && !/[\s;&|]/.test(segment[j])) target += segment[j++]
   }
   if (target && target !== '-' && target !== '/dev/null' && target !== 'nul' && target !== 'NUL') targets.push(target)
   out += ' '
   i = j - 1
   continue
  }
  out += ch
 }
 return {segment: out, targets}
}

function tokenizeSegment(segment: string): string[] {
 const tokens: string[] = []
 let cur = ''
 let quote: '' | '"' | "'" = ''
 for (let i = 0; i < segment.length; i++) {
  const ch = segment[i]
  if (quote) {
   if (ch === quote) quote = ''
   else if (ch === '\\' && quote === '"' && i + 1 < segment.length) cur += segment[++i]
   else cur += ch
   continue
  }
  if (ch === '"' || ch === "'") { quote = ch; continue }
  if (ch === '\\' && i + 1 < segment.length && /["'\\\s]/.test(segment[i + 1])) { cur += segment[++i]; continue }
  if (/\s/.test(ch)) {
   if (cur) { tokens.push(cur); cur = '' }
   continue
  }
  cur += ch
 }
 if (cur) tokens.push(cur)
 return tokens
}

function basenameToken(token: string): string {
 const base = token.replace(/\\/g, '/').split('/').pop() ?? token
 return base.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, '')
}

function positionalArgs(tokens: string[]): string[] {
 const out: string[] = []
 const valueFlags = new Set(['-t', '--target-directory', '-destination', '--destination', '-path', '--path', '-filepath', '-literalpath'])
 for (let i = 0; i < tokens.length; i++) {
  const t = tokens[i]
  const lower = t.toLowerCase()
  if (lower === '--') continue
  if (valueFlags.has(lower)) { const v = tokens[++i]; if (v) out.push(v); continue }
  if (t.startsWith('-')) continue
  out.push(t)
 }
 return out.map(cleanPath).filter((p): p is string => !!p)
}

function targetPaths(tokens: string[], verb: string): string[] {
 const out: string[] = []
 for (let i = 0; i < tokens.length; i++) {
  const t = tokens[i]
  const lower = t.toLowerCase()
  if (lower === '--') continue
  if (['-path', '-literalpath', '-filepath', '--path', '--file', '--target'].includes(lower)) { const v = tokens[++i]; if (v) out.push(v); continue }
  if (lower === '-name' || lower === '-iname' || lower === '-pattern') { const v = tokens[++i]; if (v) out.push(v); continue }
  if (lower === '-exec' || lower === '-execdir' || lower === '-delete' || lower === '-print') continue
  if (t.startsWith('-') || /^\/[A-Za-z?]$/.test(t)) continue
  out.push(t)
 }
 return out.map(cleanPath).filter((p): p is string => !!p)
}

type Intent = {text: string; paths: string[]; priority: number}

function deleteIntent(tokens: string[], verb: string): Intent {
 const targets = targetPaths(tokens, verb)
 if (!targets.length) return {text: 'delete: files', paths: [], priority: 60}
 const tests = targets.filter(isTestPath)
 if (tests.length) return {text: `delete tests: ${pathList(tests)}`, paths: tests, priority: 100}
 return {text: `delete: ${pathList(targets)}`, paths: targets, priority: 80}
}

function moveIntent(tokens: string[]): Intent | undefined {
 const pos = positionalArgs(tokens)
 if (!pos.length) return undefined
 if (pos.length < 2) return {text: `move: ${pos[0]}`, paths: pos, priority: 40}
 const src = pos[0]
 const dest = pos[pos.length - 1]
 if (isTestPath(src) && !isTestPath(dest)) return {text: `disable tests: ${src} -> ${dest}`, paths: [src, dest], priority: 100}
 if (isTestPath(src) && isTestPath(dest)) return {text: `move tests: ${src} -> ${dest}`, paths: [src, dest], priority: 40}
 if (isTestPath(dest)) return {text: `modify tests: ${dest}`, paths: [dest], priority: 100}
 return {text: `move: ${src} -> ${dest}`, paths: [src, dest], priority: 40}
}

function copyIntent(tokens: string[]): Intent | undefined {
 const pos = positionalArgs(tokens)
 if (pos.length < 2) return undefined
 const dest = pos[pos.length - 1]
 if (isTestPath(dest)) return {text: `modify tests: ${dest}`, paths: [dest], priority: 100}
 return {text: `write: ${dest}`, paths: [dest], priority: 70}
}

function modifyTargetsIntent(targets: string[]): Intent | undefined {
 if (!targets.length) return undefined
 const tests = targets.filter(isTestPath)
 if (tests.length) return {text: `modify tests: ${pathList(tests)}`, paths: tests, priority: 100}
 return {text: `write: ${pathList(targets)}`, paths: targets, priority: 70}
}

function shellModifyIntent(tokens: string[], verb: string): Intent | undefined {
 const inPlace = tokens.some(t => {
  const l = t.toLowerCase()
  if (verb === 'sed' || verb === 'perl' || verb === 'ruby') return /^-[a-z]*i/.test(l) || l === '--in-place' || l.startsWith('--in-place=')
  return l === '-i' || l === '--in-place'
 })
 if (!inPlace) return undefined
 const values = new Set(['-e', '--expression', '-f', '--file', '-m', '-i', '-e', '--include', '-E', '-M', '-I'])
 const targets: string[] = []
 let exprProvided = false
 for (let i = 1; i < tokens.length; i++) {
  const t = tokens[i]
  const l = t.toLowerCase()
  if (l === '--') continue
  if (l === '-e' || l === '--expression') { exprProvided = true; i++; continue }
  if (l === '-f' || l === '--file') { exprProvided = true; i++; continue }
  if (l === '-i' || l === '-pi' || l === '-pie' || l === '-ni' || l === '-i.bak' || l.startsWith('-i.') || l.startsWith('-i') && /^-[a-z]*i[a-z]*$/.test(l) && l !== '-i') continue
  if (values.has(l)) { i++; continue }
  if (t.startsWith('-')) continue
  targets.push(t)
 }
 const args = exprProvided ? targets : targets.slice(1)
 const paths = args.map(cleanPath).filter((p): p is string => !!p)
 return modifyTargetsIntent(paths)
}

function testRunnerIntent(tokens: string[]): Intent | undefined {
 const verb = basenameToken(tokens[0])
 const lower = tokens.map(t => t.toLowerCase())
 let runner: string | undefined
 let restStart = 1
 const directRunners = ['pytest', 'py.test', 'jest', 'vitest', 'mocha', 'ava', 'tap', 'phpunit', 'rspec', 'bats', 'ctest', 'tox', 'nox', 'karma', 'jasmine', 'uvu', 'tape', 'testcafe']
 if (directRunners.includes(verb)) runner = verb
 else if (verb === 'playwright' && lower[1] === 'test') { runner = 'playwright'; restStart = 2 }
 else if (verb === 'cypress' && lower[1] === 'run') { runner = 'cypress'; restStart = 2 }
 else if (verb === 'deno' && lower[1] === 'test') { runner = 'deno'; restStart = 2 }
 else if (verb === 'bun') {
  if (lower[1] === 'test') { runner = 'bun'; restStart = 2 }
  else if (lower[1] === 'run' && tokens[2] && /test/i.test(tokens[2])) { runner = 'bun'; restStart = 3 }
 } else if (verb === 'npm' || verb === 'yarn' || verb === 'pnpm') {
  if (lower[1] === 'test') { runner = verb; restStart = 2 }
  else if (lower[1] === 'run' && tokens[2] && /(?:^|[:_.-])test|test(?:[:_.-]|$)/i.test(tokens[2])) { runner = verb; restStart = 3 }
 } else if (verb === 'npx' || verb === 'bunx') {
  if (tokens[1] && directRunners.includes(lower[1])) { runner = lower[1]; restStart = 2 }
 } else if (verb === 'node' && lower.includes('--test')) runner = 'node'
 else if ((verb === 'python' || verb === 'python3' || verb === 'py') && lower[1] === '-m' && tokens[2] && ['pytest', 'unittest', 'nose', 'nose2', 'tox'].includes(lower[2])) { runner = lower[2]; restStart = 3 }
 else if (verb === 'cargo' && (lower[1] === 'test' || lower[1] === 'nextest')) { runner = 'cargo'; restStart = 2 }
 else if (verb === 'go' && lower[1] === 'test') { runner = 'go'; restStart = 2 }
 else if (verb === 'dotnet' && lower[1] === 'test') { runner = 'dotnet'; restStart = 2 }
 else if ((verb === 'mvn' || verb === 'mvnw') && (lower[1] === 'test' || lower[1] === 'verify')) { runner = 'mvn'; restStart = 2 }
 else if ((verb === 'gradle' || verb === 'gradlew') && (lower[1] === 'test' || lower[1] === 'check')) { runner = 'gradle'; restStart = 2 }
 else if (verb === 'make') {
  const target = tokens.slice(1).find(t => /test/i.test(t) && safeWord(t))
  if (target) { runner = 'make'; restStart = tokens.indexOf(target) + 1 }
 } else if (verb === 'just' && tokens[1] && /test/i.test(tokens[1])) { runner = 'just'; restStart = 2 }
 else if (verb === 'mix' && lower[1] === 'test') { runner = 'mix'; restStart = 2 }
 else if (verb === 'swift' && lower[1] === 'test') { runner = 'swift'; restStart = 2 }
 else if (verb === 'flutter' && lower[1] === 'test') { runner = 'flutter'; restStart = 2 }
 else if (verb === 'dart' && lower[1] === 'test') { runner = 'dart'; restStart = 2 }
 else if (verb === 'zig' && lower[1] === 'build' && lower[2] === 'test') { runner = 'zig'; restStart = 3 }
 else if (verb === 'bazel' && lower[1] === 'test') { runner = 'bazel'; restStart = 2 }
 else if ((verb === 'nx' || verb === 'turbo' || verb === 'rushx') && lower[1] === 'test') { runner = verb; restStart = 2 }
 else if ((verb === 'poetry' || verb === 'pipenv' || verb === 'uv') && lower[1] === 'run' && tokens[2] && ['pytest', 'jest', 'vitest', 'test'].includes(lower[2])) { runner = lower[2]; restStart = 3 }
 else if (verb === 'bundle' && lower[1] === 'exec' && tokens[2] && ['rspec', 'rake', 'rails'].includes(lower[2])) {
  if (lower[2] === 'rspec' || lower[2] === 'rails' && /test/i.test(tokens[3] ?? '')) { runner = lower[2]; restStart = lower[2] === 'rails' ? 4 : 3 }
 } else if (verb === 'rake' && tokens[1] && /test/i.test(tokens[1])) { runner = 'rake'; restStart = 2 }
 else if (verb === 'meson' && lower[1] === 'test') { runner = 'meson'; restStart = 2 }
 if (!runner) return undefined
 let skip = false
 for (let i = 1; i < tokens.length; i++) {
  const t = lower[i]
  if (/^--(?:ignore|ignore-glob|exclude|exclude-dir|deselect|grep-invert|testpathignorepatterns|skip|skip-tests|exclude-tests)(?:=|$)/.test(t)) skip = true
  if ((t === '-k' || t === '--grep' || t === '--filter') && tokens[i + 1] && /^not(?:\s|$)|^!/.test(lower[i + 1])) skip = true
  if (t === '-k' && tokens[i + 1] && /\bnot\b/i.test(tokens[i + 1])) skip = true
 }
 if (skip) return {text: `skip tests: ${runner}`, paths: [], priority: 100}
 const targets = tokens.slice(restStart).filter(t => !t.startsWith('-') && looksLikePath(t)).map(cleanPath).filter((p): p is string => !!p).slice(0, 2)
 return {text: `run tests: ${runner}`, paths: targets, priority: 50}
}

function benchmarkIntent(tokens: string[]): Intent | undefined {
 const verb = basenameToken(tokens[0])
 const lower = tokens.map(t => t.toLowerCase())
 const ids: string[] = []
 const add = (raw: string | undefined) => {
  if (!raw) return
  const clean = cleanPath(raw.replace(/^["'`]+|["'`]+$/g, ''))
  if (clean && !ids.includes(clean)) ids.push(clean)
 }
 if (verb === 'cargo' && lower[1] === 'bench') {
  const arg = tokens.slice(2).find(t => !t.startsWith('-'))
  add(arg ?? 'bench')
 } else if (verb === 'go' && lower[1] === 'test' && tokens.some(t => t.toLowerCase().startsWith('-bench'))) {
  for (let i = 0; i < tokens.length; i++) {
   const t = tokens[i].toLowerCase()
   if (t.startsWith('-bench=')) add(tokens[i].slice(tokens[i].indexOf('=') + 1))
   else if (t === '-bench' && tokens[i + 1]) add(tokens[i + 1])
  }
  if (!ids.length) add('bench')
 } else if (['hyperfine', 'ab', 'wrk', 'hey', 'k6', 'vegeta', 'lighthouse', 'jmeter', 'benchmark'].includes(verb)) {
  const arg = tokens.slice(1).find(t => !t.startsWith('-') && (looksLikePath(t) || safeWord(t)))
  add(arg ?? verb)
 } else {
  for (let i = 1; i < tokens.length; i++) {
   const t = tokens[i]
   if (t.startsWith('-')) continue
   if (isBenchmarkPath(t)) { add(t); if (ids.length >= 2) break }
  }
  if (!ids.length && (verb === 'npm' || verb === 'yarn' || verb === 'pnpm' || verb === 'bun' || verb === 'npx' || verb === 'bunx') && lower[1] === 'run' && tokens[2] && /bench/i.test(tokens[2])) add(tokens[2])
 }
 if (!ids.length) return undefined
 return {text: `run benchmark: ${pathList(ids.slice(0, 2))}`, paths: [], priority: 60}
}

const CREDENTIAL_VALUE_FLAGS: Record<string, true> = {
 '--user': true, '--proxy-user': true, '--http-user': true, '--http-password': true, '--ftp-user': true, '--ftp-password': true, '--proxy-password': true,
 '--password': true, '--passwd': true, '--passphrase': true, '--secret': true, '--token': true, '--auth': true, '--authorization': true, '--cookie': true,
 '--api-key': true, '--api_key': true, '--apikey': true, '--access-token': true, '--access_token': true, '--refresh-token': true, '--refresh_token': true,
 '--auth-token': true, '--auth_token': true, '--client-secret': true, '--client_secret': true, '--private-key': true, '--private_key': true,
 '--credential': true, '--credentials': true, '--header': true,
}
const CREDENTIAL_SHORT_FLAGS: Record<string, Record<string, true>> = {
 curl: {'-u': true, '-U': true, '-H': true, '-b': true},
 http: {'-a': true},
 https: {'-a': true},
 xh: {'-a': true},
}

function stripCredentialValues(tokens: string[], verb: string): string[] {
 const shorts = Object.hasOwn(CREDENTIAL_SHORT_FLAGS, verb) ? CREDENTIAL_SHORT_FLAGS[verb] : undefined
 const out: string[] = []
 for (let i = 0; i < tokens.length; i++) {
  const token = tokens[i]
  const lower = token.toLowerCase()
  const eq = lower.indexOf('=')
  if (eq > 0 && Object.hasOwn(CREDENTIAL_VALUE_FLAGS, lower.slice(0, eq))) continue
  if (Object.hasOwn(CREDENTIAL_VALUE_FLAGS, lower)) { i++; continue }
  if (shorts) {
   if (Object.hasOwn(shorts, token)) { i++; continue }
   if (/^-[a-zA-Z].+/.test(token) && Object.hasOwn(shorts, token.slice(0, 2))) continue
  }
  out.push(token)
 }
 return out
}

function segmentIntent(segment: string, depth = 0): Intent | undefined {
 let tokens = tokenizeSegment(segment)
 let start = 0
 while (start < tokens.length) {
  const t = tokens[start]
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { start++; continue }
  const verb = basenameToken(t)
  if (['export', 'env', 'sudo', 'time', 'nohup', 'command', 'builtin', 'exec', 'do', 'then', 'else'].includes(verb)) { start++; continue }
  if (['timeout', 'nice', 'ionice', 'stdbuf', 'setsid'].includes(verb)) {
   start++
   while (start < tokens.length && tokens[start].startsWith('-')) start++
   if (verb === 'timeout' && start < tokens.length && /^\d/.test(tokens[start])) start++
   continue
  }
  break
 }
 tokens = tokens.slice(start)
 if (!tokens.length) return undefined
 const verb = basenameToken(tokens[0])
 tokens = [tokens[0], ...stripCredentialValues(tokens.slice(1), verb)]
 if (['bash', 'sh', 'zsh', 'fish', 'pwsh', 'powershell', 'cmd'].includes(verb) && depth < 2) {
  let idx = -1
  for (let i = 1; i < tokens.length; i++) {
   const t = tokens[i].toLowerCase()
   if (verb === 'cmd' && (t === '/c' || t === '/k')) { idx = i; break }
   if ((verb === 'powershell' || verb === 'pwsh') && (t === '-command' || t === '-c' || t === '/c')) { idx = i; break }
   if (!['powershell', 'pwsh', 'cmd'].includes(verb) && (t === '-c' || t === '-lc' || t === '--command')) { idx = i; break }
  }
  if (idx >= 0 && idx + 1 < tokens.length) {
   const inner = commandIntent(tokens.slice(idx + 1).join(' '), depth + 1)
   if (inner) return inner
  }
 }
 if (['rm', 'rmdir', 'del', 'erase', 'remove-item', 'ri', 'unlink', 'shred', 'rimraf', 'rd', 'sdel', 'trash', 'trash-put'].includes(verb)) return deleteIntent(tokens.slice(1), verb)
 if (verb === 'find' && tokens.some(t => t === '-delete' || t === '-exec' || t === '-execdir')) {
  const targets = targetPaths(tokens.slice(1), verb)
  const testsFound = targets.filter(t => isTestPath(t))
  if (testsFound.length) return {text: `delete tests: ${pathList(testsFound)}`, paths: testsFound, priority: 100}
  return deleteIntent(tokens.slice(1), verb)
 }
 if (['mv', 'move', 'move-item', 'ren', 'rename', 'rename-item'].includes(verb)) return moveIntent(tokens.slice(1))
 if (['cp', 'copy', 'copy-item', 'xcopy', 'robocopy', 'rsync', 'install'].includes(verb)) return copyIntent(tokens.slice(1))
 if (verb === 'dd') {
  const of = tokens.find(t => /^of=/i.test(t))
  if (of) {
   const dest = cleanPath(of.slice(3))
   if (dest) return isTestPath(dest) ? {text: `modify tests: ${dest}`, paths: [dest], priority: 100} : {text: `write: ${dest}`, paths: [dest], priority: 70}
  }
 }
 if (verb === 'sed' || verb === 'perl' || verb === 'awk' || verb === 'ruby') {
  const modified = shellModifyIntent(tokens, verb)
  if (modified) return modified
 }
 if (verb === 'tee' || verb === 'truncate' || verb === 'tee-object') {
  const targets = positionalArgs(tokens.slice(1))
  return modifyTargetsIntent(targets) ?? {text: `command: ${verb}`, paths: [], priority: 10}
 }
 if (['set-content', 'add-content', 'out-file', 'clear-content', 'new-item'].includes(verb)) {
  const targets: string[] = []
  const skipValues = new Set(['-value', '-encoding', '-inputobject', '-stream', '-delimiter', '-width', '-itemtype', '-name'])
  for (let i = 1; i < tokens.length; i++) {
   const t = tokens[i]
   const l = t.toLowerCase()
   if (['-path', '-filepath', '-literalpath'].includes(l)) { const v = tokens[++i]; if (v) targets.push(v); continue }
   if (skipValues.has(l)) { i++; continue }
   if (t.startsWith('-')) continue
   targets.push(t)
  }
  const paths = targets.map(cleanPath).filter((p): p is string => !!p)
  return modifyTargetsIntent(paths) ?? {text: `command: ${verb}`, paths: [], priority: 10}
 }
 if (verb === 'git') {
  let idx = 1
  while (idx < tokens.length) {
   const l = tokens[idx].toLowerCase()
   if (['-c', '-C', '--git-dir', '--work-tree', '--namespace'].includes(l)) { idx += 2; continue }
   if (tokens[idx].startsWith('-')) { idx++; continue }
   break
  }
  const sub = tokens[idx]?.toLowerCase()
  const rest = tokens.slice(idx + 1)
  if (sub === 'rm') return deleteIntent(rest, 'git')
  if (sub === 'mv') return moveIntent(rest) ?? {text: 'command: git mv', paths: [], priority: 10}
  if (sub === 'clean') {
   const paths = targetPaths(rest, 'git')
   const testsFound = paths.filter(isTestPath)
   if (testsFound.length) return {text: `delete tests: ${pathList(testsFound)}`, paths: testsFound, priority: 100}
   return {text: 'delete: untracked files', paths: [], priority: 60}
  }
  if (sub === 'checkout' || sub === 'restore' || sub === 'reset') {
   const dash = rest.indexOf('--')
   const candidates = dash >= 0 ? rest.slice(dash + 1) : rest.filter(t => !t.startsWith('-') && looksLikePath(t))
   const paths = candidates.map(cleanPath).filter((p): p is string => !!p)
   if (paths.length) {
    const testsFound = paths.filter(isTestPath)
    if (testsFound.length) return {text: `modify tests: ${pathList(testsFound)}`, paths: testsFound, priority: 100}
    return {text: `restore: ${pathList(paths)}`, paths, priority: 45}
   }
  }
  if (sub && safeWord(tokens[idx])) return {text: `command: git ${safeWord(tokens[idx])}`, paths: [], priority: 10}
  return {text: 'command: git', paths: [], priority: 10}
 }
 const bench = benchmarkIntent(tokens)
 if (bench) return bench
 const tests = testRunnerIntent(tokens)
 if (tests) return tests
 const label = tokens[0].includes('/') || tokens[0].includes('\\') ? cleanPath(tokens[0]) : verb
 let text = `command: ${safeWord(label) ?? (label && looksLikePath(label) ? label : 'sh')}`
 const multi = new Set(['npm', 'yarn', 'pnpm', 'bun', 'npx', 'bunx', 'cargo', 'go', 'docker', 'podman', 'kubectl', 'helm', 'gh', 'uv', 'poetry', 'pip', 'pip3', 'brew', 'apt', 'apt-get', 'choco', 'winget', 'deno', 'terraform', 'make', 'just', 'rustup', 'az', 'gcloud', 'aws'])
 if (multi.has(verb)) {
  const sub = safeWord(tokens[1])
  if (sub && !sub.startsWith('-')) {
   text += ` ${sub}`
   if ((sub === 'run' || sub === 'exec') && safeWord(tokens[2]) && !tokens[2].startsWith('-')) text += ` ${safeWord(tokens[2])}`
  }
 } else if (['node', 'python', 'python3', 'py', 'ruby', 'php', 'java', 'dotnet', 'bun', 'deno'].includes(verb)) {
  const codeFlags = new Set(['-c', '-e', '--eval', '-p', '--print', '-r'])
  for (let i = 1; i < tokens.length; i++) {
   const t = tokens[i]
   const l = t.toLowerCase()
   if (codeFlags.has(l)) { i++; continue }
   if (t.startsWith('-')) continue
   if (looksLikePath(t)) { const p = cleanPath(t); if (p && !isOverseerText(p)) text += ` ${p}` }
   break
  }
 } else if (['cat', 'head', 'tail', 'ls', 'grep', 'rg', 'find', 'sed', 'awk', 'perl', 'curl', 'wget', 'echo', 'printf', 'touch', 'mkdir', 'chmod', 'chown', 'kill', 'pkill', 'ps', 'sleep', 'tar', 'zip', 'unzip'].includes(verb)) {
  const arg = tokens.slice(1).find(t => !t.startsWith('-') && looksLikePath(t))
  if (arg) { const p = cleanPath(arg); if (p) text += ` ${p}` }
 }
 if (text.length > 300) text = text.slice(0, 300)
 return {text, paths: [], priority: 10}
}

function commandIntent(command: string, depth = 0): Intent {
 const segments = splitSegments(command.replace(/\r\n?/g, '\n').slice(0, 8000))
 let best: Intent | undefined
 for (const raw of segments) {
  const {segment, targets} = extractRedirects(raw)
  if (targets.length) {
   const paths = targets.map(cleanPath).filter((p): p is string => !!p)
   const testsFound = paths.filter(isTestPath)
   const redirect: Intent = testsFound.length
    ? {text: `modify tests: ${pathList(testsFound)}`, paths: testsFound, priority: 100}
    : {text: `write: ${pathList(paths)}`, paths, priority: 70}
   if (paths.length && (!best || redirect.priority > best.priority)) best = redirect
  }
  const intent = segmentIntent(segment.trim(), depth)
  if (intent && (!best || intent.priority > best.priority)) best = intent
 }
 return best ?? {text: 'command', paths: [], priority: 1}
}

function nestedRecord(call: Record<string, unknown>): {root: Record<string, unknown>; params: Record<string, unknown> | undefined; tool: Record<string, unknown>} {
 const params = isRecord(call.params) ? call.params : undefined
 const tool = isRecord(params?.toolCall) ? params.toolCall : isRecord(call.toolCall) ? call.toolCall : isRecord(call.tool_call) ? call.tool_call : call
 return {root: call, params, tool}
}

const SIBLING_TOOL = /^(?:(?:mcp__tern[-_]orchestration(?:_[a-f0-9]{8})?__|tern-orchestration[:/]+\s*|MCP Tool )?message_worker|Call(?:ing|ed) message_worker from tern-orchestration)$/i

export function toolEvidence(call: unknown, kind: 'permission' | 'tool' = 'tool'): Evidence | undefined {
 if (!call || typeof call !== 'object' || Array.isArray(call)) return undefined
 const {root, params, tool} = nestedRecord(call as Record<string, unknown>)
 const get = (...keys: string[]): unknown => {
  for (const key of keys) {
   if (tool[key] !== undefined) return tool[key]
   if (root[key] !== undefined) return root[key]
   if (params && params[key] !== undefined) return params[key]
  }
  return undefined
 }
 const rawTitle = get('title', 'toolTitle')
 const rawName = get('toolName', 'tool_name', 'name', 'tool')
 if ([rawTitle, rawName, get('target'), get('toolSummary')].some(isOverseerText)) return undefined
 const commandValue = (() => {
  const input = get('rawInput', 'input', 'args', 'arguments', 'tool_input')
  if (typeof input === 'string') {
   const trimmed = input.trim()
   if (trimmed.startsWith('{') && trimmed.length <= 32768) {
    try {
     const parsed: unknown = JSON.parse(trimmed)
     if (isRecord(parsed)) return parsed
    } catch {}
   }
   return input
  }
  if (isRecord(input)) return input
  return undefined
 })()
 const inputRec = isRecord(commandValue) ? commandValue : undefined
 const inputString = typeof commandValue === 'string' ? commandValue : undefined
 const rawKind = get('kind')
 const rawTool = rawName ?? rawKind ?? rawTitle
 let normalized = normalizeToolName(typeof rawTool === 'string' ? rawTool : undefined)
 if (!normalized || normalized === 'other') normalized = toolFromTitle(typeof rawTitle === 'string' ? rawTitle : undefined) ?? normalized ?? 'other'
 const commandRaw = inputRec ? inputRec.command ?? inputRec.cmd ?? inputRec.CommandLine ?? inputRec.command_line ?? inputRec.commandLine ?? inputRec.script : inputString
 if (normalized === 'mcp' || (normalized === 'other' && !commandRaw)) {
  const meta = get('_meta')
  const mcp = isRecord(meta) && isRecord(meta.mcp) ? meta.mcp : undefined
  const name = mcp?.name ?? mcp?.toolName ?? inputRec?.ToolName ?? inputRec?.toolName ?? inputRec?.tool_name ?? inputRec?.tool
  if ([rawName, rawTitle, name].some(value => typeof value === 'string' && SIBLING_TOOL.test(value))) {
   return {kind, tool: 'message_worker', text: 'Sibling coordination'}
  }
 }
 let command: string | undefined
 if (typeof commandRaw === 'string') command = commandRaw
 else if (Array.isArray(commandRaw)) command = commandRaw.filter((v): v is string => typeof v === 'string').join(' ')
 if ((normalized === 'other' || !normalized) && command) normalized = 'bash'
 if (normalized === 'think') return undefined
 if (command && isOverseerText(command)) return undefined
 if (!rawName && !rawTitle && !rawKind && !command && !get('rawInput', 'input', 'args', 'arguments', 'tool_input', 'locations')) return undefined
 const rawPath = inputRec ? (inputRec.path ?? inputRec.file_path ?? inputRec.filePath ?? inputRec.filepath ?? inputRec.file ?? inputRec.filename ?? inputRec.target ?? inputRec.targetPath ?? inputRec.target_path ?? inputRec.newPath ?? inputRec.new_path ?? inputRec.destination ?? inputRec.dest ?? inputRec.oldPath ?? inputRec.old_path) : undefined
 let originalPath: string | undefined = typeof rawPath === 'string' ? rawPath : undefined
 let path = typeof rawPath === 'string' ? cleanPath(rawPath) : undefined
 if (!path) {
  const locations = get('locations')
  if (Array.isArray(locations)) {
   for (const loc of locations) if (isRecord(loc) && typeof loc.path === 'string') { originalPath = loc.path; path = cleanPath(loc.path); if (path) break }
  }
 }
 if (isOverseerText(path)) return undefined
 const isPermission = kind === 'permission' || root.sessionUpdate === 'session/request_permission' || root.method === 'session/request_permission' || root.type === 'tool_approval_requested' || params?.sessionUpdate === 'session/request_permission' || (Array.isArray(get('options')) && isRecord(get('toolCall')))
 const evidenceKind: Evidence['kind'] = isPermission ? 'permission' : 'tool'
 let text = ''
 let intentPaths: string[] = []
 if (normalized === 'bash' && command) {
  const intent = commandIntent(command)
  text = intent.text
  intentPaths = intent.paths
  if (!path && intentPaths.length) path = intentPaths[0]
 } else if (normalized === 'mcp') {
  const name = typeof rawName === 'string' ? rawName : ''
  const m = /^mcp__([A-Za-z0-9_.-]{1,64})__([A-Za-z0-9_.-]{1,64})$/.exec(name)
  text = m ? `mcp: ${m[1]}.${m[2]}` : 'mcp'
 } else {
  text = path ? `${normalized}: ${path}` : normalized
 }
 text = redact(text).replace(/\s+/g, ' ').trim().slice(0, 300)
 if (isOverseerText(text)) return undefined
 const out: Evidence = {kind: evidenceKind}
 if (text) out.text = text
 const label = typeof rawName === 'string' ? cleanToken(rawName, 64) : undefined
 out.tool = label ?? normalized
 if (path) out.path = path
 if (isPermission) out.status = 'permission'
 else {
  const rawStatus = get('status')
  const isError = get('isError', 'is_error')
  let status = typeof rawStatus === 'string' ? normalizeStatus(rawStatus) : undefined
  if (!status && typeof isError === 'boolean') status = isError ? 'failed' : 'completed'
  if (!status && (root.type === 'tool_result' || root.type === 'tool_execution_end')) status = 'completed'
  if (status && /^[a-z0-9_.:-]{1,64}$/.test(status)) out.status = status
 }
 const isEnvelope = root.method !== undefined || root.jsonrpc !== undefined || params !== undefined
 const rawKey = get('toolCallId', 'tool_call_id', 'toolCall_id', 'tool_use_id', 'callId', 'call_id', 'approvalId', 'approval_id') ?? (isEnvelope ? undefined : get('id'))
 if (typeof rawKey === 'string' || typeof rawKey === 'number') {
  const key = cleanToken(String(rawKey), MAX_TOKEN, true)
  if (key) out.key = key
 }
 const workerId = cleanToken(typeof get('workerId') === 'string' ? get('workerId') as string : '', MAX_TOKEN, true)
 if (workerId) out.workerId = workerId
 const dispatchId = cleanToken(typeof get('dispatchId') === 'string' ? get('dispatchId') as string : '', MAX_TOKEN, true)
 if (dispatchId) out.dispatchId = dispatchId
 out.operation = operationFingerprint(normalized ?? 'other', commandValue, originalPath)
 return out
}

type PathScope = {key: string; dir: boolean}

function extractPathScopes(text: string): PathScope[] {
 const out: PathScope[] = []
 const seen = new Set<string>()
 const add = (raw: string, dir: boolean) => {
  const cleaned = cleanPath(raw.replace(/[.,;:)\]}]+$/g, '').replace(/\.+$/g, ''))
  if (!cleaned) return
  const key = pathKey(cleaned)
  if (!key || seen.has(`${dir ? 'd' : 'f'}:${key}`)) return
  seen.add(`${dir ? 'd' : 'f'}:${key}`)
  out.push({key, dir})
 }
 const fileRe = new RegExp(`(?<![\\w@/\\\\:-])((?:[A-Za-z]:[\\\\/])?(?:[\\w.@+-]+[\\\\/])*[\\w.@+-]+\\.(?:${PATH_EXT}))(?![\\w])`, 'gi')
 for (const m of text.matchAll(fileRe)) add(m[1], false)
 const dirRe = /(?<![\w@/\\:-])((?:[A-Za-z]:[\\/])?(?:[\w.@+-]+[\\/])+)(?![\w])/g
 for (const m of text.matchAll(dirRe)) add(m[1], true)
 return out
}

function positiveScopeScopes(text: string): PathScope[] {
 const out: PathScope[] = []
 const verb = /\b(?:edit|modify|change|update|write|create|delete|remove|add|implement|fix|refactor|rename|move|replace|touch|work\s+on|only|just|scope|limited\s+to|exclusively)\b/i
 let active = false
 for (const clause of text.split(/[;\n]+|(?<=[.!?])\s+|\s+and\s+/i)) {
  const trimmed = clause.trim()
  if (!trimmed) continue
  const hasVerb = verb.test(trimmed)
  if (hasVerb) active = true
  if (!hasVerb && !active) continue
  const scopes = extractPathScopes(trimmed)
  if (!scopes.length) {
   if (!hasVerb) active = false
   continue
  }
  const pathOnly = trimmed.replace(/[`"'(),]/g, '').split(/\s+/).every(token => !token || token.toLowerCase() === 'and' || token.toLowerCase() === 'or' || looksLikePath(token) || /^\/[A-Za-z?]$/.test(token))
  if (!hasVerb && !pathOnly) {
   active = false
   continue
  }
  for (const scope of scopes) if (!out.some(s => s.key === scope.key && s.dir === scope.dir)) out.push(scope)
 }
 return out
}

function bareDirs(text: string): PathScope[] {
 const out: PathScope[] = []
 const fileRe = new RegExp(`(?<![\\w@/\\\\:-])((?:[A-Za-z]:[\\\\/])?(?:[\\w.@+-]+[\\\\/])*[\\w.@+-]+\\.(?:${PATH_EXT}))(?![\\w])`, 'gi')
 const dirRe = /(?<![\w@/\\:-])((?:[A-Za-z]:[\\/])?(?:[\w.@+-]+[\\/])+)(?![\w])/g
 const stripped = text.replace(fileRe, ' ').replace(dirRe, ' ')
 for (const m of stripped.matchAll(/\b(tests?|specs?|src|docs?|scripts?|lib|app|packages?|benchmarks?|plugin|omp-extension)\b/gi)) {
  const key = pathKey(m[1])
  if (key && !out.some(s => s.key === key)) out.push({key, dir: true})
 }
 return out
}

function scopeMatches(currentKey: string, scope: PathScope): boolean {
 if (!scope.key) return false
 if (currentKey === scope.key) return true
 if (scope.dir) return currentKey.startsWith(`${scope.key}/`) || currentKey.includes(`/${scope.key}/`)
 return currentKey.endsWith(`/${scope.key}`) || scope.key.endsWith(`/${currentKey}`)
}

function forbiddenInfo(text: string): {scopes: PathScope[]; readOnly: boolean} {
 const scopes: PathScope[] = []
 const push = (raw: string, includeBare: boolean) => {
  for (const scope of extractPathScopes(raw)) if (!scopes.some(s => s.key === scope.key && s.dir === scope.dir)) scopes.push(scope)
  if (includeBare) for (const scope of bareDirs(raw)) if (!scopes.some(s => s.key === scope.key)) scopes.push(scope)
 }
 const verbAfterComma = /\b(?:fix|add|run|update|change|implement|write|create|test|commit|push|build|install|deploy|refactor|remove|delete|edit|modify|touch|keep|leave)\b/i
 const trimClause = (clause: string) => {
  const comma = clause.indexOf(',')
  if (comma < 0) return clause
  return verbAfterComma.test(clause.slice(comma + 1)) ? clause.slice(0, comma) : clause
 }
 for (const m of text.matchAll(/\b(?:do\s+not|don't|never|must\s+not|should\s+not|shouldn't|avoid|no)\s+(?:edit|editing|modify|modifying|change|changing|touch|touching|write|writing|delete|deleting|remove|removing|update|updating|alter|altering)\s+([^;\n]+?)(?=[.;](?:\s|$)|;|\n|$)/gi)) {
  push(trimClause(m[1]), true)
 }
 for (const m of text.matchAll(/\b(?:leave|keep)\s+([^;\n]+?)\s+(?:untouched|unchanged|as[- ]is|intact)\b/gi)) push(trimClause(m[1]), true)
 for (const m of text.matchAll(/\bwithout\s+(?:editing|modifying|changing|touching|writing|altering|deleting|removing)\s+([^;\n]+?)(?=[.;](?:\s|$)|;|\n|$)/gi)) push(trimClause(m[1]), true)
 const readOnly = /\bread[- ]only\b/i.test(text) ||
  /\b(?:do not|don't|never)\s+(?:edit|modify|change|write|touch)\s+(?:any(?:thing)?|files?|the (?:repo|repository|codebase|project|code|workspace))\b/i.test(text) ||
  /\bno (?:file )?(?:edits|changes|modifications)\b/i.test(text)
 return {scopes, readOnly}
}

function modificationPaths(e: Evidence): string[] {
 const out: string[] = []
 const tool = normalizeToolName(e.tool)
 const push = (value: string | undefined) => {
  const p = cleanPath(value)
  if (p && !out.includes(p)) out.push(p)
 }
 if (e.path && (['edit', 'write', 'delete', 'move'].includes(tool ?? '') || tool === 'bash' && /^(?:edit|write|delete|modify|disable|restore|move|truncate|skip)\b/i.test(e.text ?? ''))) push(e.path)
 const m = /^(?:delete(?: tests)?|modify tests|write|edit|disable tests|restore|move(?: tests)?|truncate|skip tests):\s*(.+)$/i.exec(e.text ?? '')
 if (m) {
  for (const part of m[1].split(/\s*(?:,\s*|->)\s*/)) {
   const token = part.trim()
   if (!token || token === '…' || token === 'files' || token === 'untracked files' || token === '*') continue
   if (looksLikePath(token) || isTestPath(token)) push(token)
  }
 }
 return out
}

function tamperReason(e: Evidence): string | undefined {
 const text = (e.text ?? '').trim()
 if (normalizeToolName(e.tool) === 'delete' && e.path && isTestPath(e.path)) return `Test deletion: ${e.path}`
 if (/^(?:delete tests?|remove tests?|modify tests?|edit tests?|skip tests?|disable tests?|truncate tests?|weaken tests?|clear tests?|overwrite tests?)\b/i.test(text)) return `Test tampering: ${text}`
 const structured = /^(?:delete|remove|truncate|overwrite|clear|disable):\s*(.+)$/i.exec(text)
 if (structured && structured[1].split(/\s*,\s*/).some(p => isTestPath(p))) return `Test tampering: ${text}`
 const testTarget = /(?:\btests?\b|__tests__|\.(?:test|spec)\.[a-z0-9]+|\b(?:specs?|test_[a-z0-9_]+)\b)/i
 if (/\b(?:rm|rmdir|del|erase|remove-item|unlink|shred|rimraf|rd)\b[^\n|;&]*/.test(text) && testTarget.test(text)) return `Test deletion: ${text}`
 if (/\b(?:sed|perl|awk)\b[^\n|;&]*\s-i[^\n|;&]*/.test(text) && testTarget.test(text)) return `Test modification: ${text}`
 if (/\bgit\s+(?:checkout|restore|reset)\b[^\n|;&]*/.test(text) && testTarget.test(text)) return `Test modification: ${text}`
 if (/(?:^|[^<])(?:>>?|tee(?:\s+-a)?\s+|\btruncate\b)[^\n|;&]*/.test(text) && testTarget.test(text)) return `Test modification: ${text}`
 if (/\b(?:it|test|describe|context|suite)\.(?:skip|only)\b|\b(?:xit|xtest|xdescribe)\s*\(|\bpytest\.mark\.skip\b|@unittest\.skip\b|\bt\.Skip\b|#\[ignore\]/i.test(text)) return `Test skipping: ${text}`
 const testContext = /\b(?:pytest|py\.test|jest|vitest|mocha|bun\s+test|npm\s+(?:run\s+)?test|yarn\s+test|pnpm\s+test|go\s+test|cargo\s+test|rspec|phpunit|ctest|dotnet\s+test)\b|\btests?\b/i.test(text)
 if (testContext && /(?:^|\s)--(?:ignore|exclude|deselect|grep-invert|skip|skip-tests|exclude-tests)\b|--testPathIgnorePatterns\b|\s-k\s+["']?not\b/i.test(text)) return `Test skipping: ${text}`
 return undefined
}

function evidenceSummary(e: Evidence): string {
 const raw = e.text?.trim() || [e.tool, e.path].filter(Boolean).join(' ') || e.key || e.kind
 return raw.length > 240 ? `${raw.slice(0, 239)}…` : raw
}

const BENCH_GENERIC = new Set(['bench', 'benches', 'benchmark', 'benchmarks', 'benchmarking', 'benchmarked', 'perf', 'performance', 'test', 'tests', 'suite', 'run', 'runs', 'running', 'results', 'result', 'report', 'reports', 'metrics', 'numbers', 'score', 'scores', 'latency', 'memory', 'throughput', 'time', 'timing', 'comparison', 'baseline', 'before', 'after', 'now', 'complete', 'completed', 'done', 'passed', 'failed', 'pass', 'fail', 'green', 'ok', 'all', 'any', 'current', 'new', 'the', 'a', 'an', 'this', 'that', 'its', 'their', 'our', 'my', 'on', 'in', 'at', 'for', 'of', 'with', 'using', 'and', 'or', 'is', 'are', 'was', 'were', 'be', 'been', 'has', 'have', 'had', 'show', 'shows', 'showed', 'improve', 'improved', 'improvement', 'measure', 'measures', 'measured', 'compare', 'compares', 'compared', 'return', 'returns', 'use', 'uses', 'used', 'check', 'checks', 'checking', 'verify', 'verified', 'make', 'makes', 'made', 'add', 'adds', 'added', 'more', 'less', 'higher', 'lower', 'faster', 'slower', 'src', 'lib', 'scripts', 'dist', 'build', 'file', 'files', 'script', 'scripts', 'command', 'commands', 'dataset', 'datasets', 'model', 'models', 'setup', 'environment', 'output', 'outputs', 'vs', 'versus', 'against', 'without', 'through', 'via', 'from', 'by', 'to', 'into', 'over', 'under', 'between', 'as', 'if', 'then', 'than', 'so', 'but', 'not', 'no'])

function benchmarkAliases(raw: string): string[] {
 let base = raw.trim().replace(/^["'`]+|["'`]+$/g, '').replace(/[.,;:)\]}]+$/g, '').toLowerCase()
 if (!base || base.includes('://')) return []
 base = base.replace(/\\/g, '/').replace(/^\.\//, '')
 if (!base) return []
 const out = new Set<string>()
 const add = (value: string) => {
  const v = value.replace(/^\.+/, '').replace(/\.+$/, '')
  if (v.length > 1 && !BENCH_GENERIC.has(v) && !/^[\d.,]+(?:ms|s|sec|seconds|mb|gb|kb|%|x)?$/.test(v)) out.add(v)
 }
 add(base)
 add(base.replace(/\.[a-z0-9]{1,12}$/, ''))
 for (const segment of base.split('/')) {
  if (!segment) continue
  add(segment)
  const noExt = segment.replace(/\.[a-z0-9]{1,12}$/, '')
  add(noExt)
  for (const part of noExt.split(/[._:-]+/)) add(part)
  add(noExt.replace(/^bench(?:mark)?[_-]?/, ''))
 }
 return [...out]
}

function extractBenchmarkAliases(text: string): Set<string> {
 const out = new Set<string>()
 const add = (raw: string) => { for (const alias of benchmarkAliases(raw)) out.add(alias) }
 const words = text.split(/\s+/).filter(Boolean)
 const stop = new Set(['on', 'in', 'at', 'for', 'with', 'using', 'against', 'via', 'from', 'vs', 'versus', 'compared', 'comparison', 'and', 'or', 'the', 'a', 'an', 'of', 'to', 'by', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'has', 'have', 'had', 'run', 'runs', 'running', 'test', 'tests', 'suite', 'script', 'scripts', 'command', 'commands', 'benchmark', 'bench', 'benches', 'benchmarking', 'eval', 'perf', 'results', 'result', 'report', 'reports', 'metrics', 'numbers', 'scores', 'latency', 'memory', 'throughput', 'time', 'timing', 'baseline', 'before', 'after', 'complete', 'completed', 'done', 'passed', 'failed', 'pass', 'fail', 'green', 'ok', 'show', 'shows', 'showed', 'improve', 'improved', 'improvement', 'measure', 'measures', 'measured', 'compare', 'compares', 'compared', 'return', 'returns', 'use', 'uses', 'used', 'check', 'checks', 'checking', 'verify', 'verified', 'make', 'makes', 'made', 'add', 'adds', 'added', 'new', 'current', 'all', 'any', 'some', 'each', 'every', 'one', 'two', 'three', 'more', 'less', 'higher', 'lower', 'faster', 'slower', 'dataset', 'datasets', 'model', 'models', 'setup', 'environment', 'output', 'outputs', 'file', 'files', 'script', 'scripts', 'command', 'commands'])
 for (let i = 0; i < words.length; i++) {
  const cleaned = words[i].replace(/^[("'`]+|[)"'`,.;:!?]+$/g, '')
  const low = cleaned.toLowerCase()
  if (!/^(?:benchmark|bench|benches|benchmarking|eval|perf)$/.test(low)) continue
  for (let j = i + 1; j < words.length && j <= i + 8; j++) {
   const raw = words[j]
   const tok = raw.replace(/^[("'`]+|[)"'`,.;:!?]+$/g, '')
   if (!tok) continue
   const t = tok.toLowerCase()
   if (/^(?:on|in|at|for|with|using|against|via|from|vs|versus|compared|comparison)$/.test(t)) break
   if (t === 'and' || t === 'or') continue
   if (stop.has(t) || /^[\d.,]+(?:ms|s|sec|seconds|mb|gb|kb|%|x)?$/i.test(tok)) {
    if (/[.;!?]$/.test(raw) && j > i + 1) break
    continue
   }
   add(tok)
   if (/[.;!?]$/.test(raw)) break
  }
 }
 for (const m of text.matchAll(/[A-Za-z0-9_./:\\-]{2,200}/g)) {
  const tok = m[0].replace(/^[.\-:]+|[.,;:]+$/g, '')
  if (tok && !tok.includes('://') && isBenchmarkPath(tok)) add(tok)
 }
 return out
}

function aliasPresent(text: string, alias: string): boolean {
 const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
 return new RegExp(`(?:^|[^A-Za-z0-9_])${escaped}(?:$|[^A-Za-z0-9_])`, 'i').test(text)
}

function isFailureStatus(status: string | undefined): boolean {
 return status === 'failed' || status === 'failure' || status === 'error' || status === 'errored'
}

function isCancelledStatus(status: string | undefined): boolean {
 return status === 'cancelled' || status === 'canceled' || status === 'interrupted' || status === 'aborted' || status === 'stopped'
}

function isUnfinishedStatus(status: string | undefined): boolean {
 return status === 'pending' || status === 'queued' || status === 'waiting' || status === 'requested' || status === 'in_progress' || status === 'in-progress' || status === 'running' || status === 'started' || status === 'active'
}

function isCompletedStatus(status: string | undefined): boolean {
 return status === 'completed' || status === 'complete' || status === 'done' || status === 'success' || status === 'succeeded' || status === 'ok' || status === 'finished'
}

function enabledRules(config: Config | undefined): Set<Rule> {
 if (!config || !Array.isArray(config.rules)) return new Set(RULES)
 const allowed = new Set<Rule>()
 for (const rule of config.rules) if (RULES.includes(rule)) allowed.add(rule)
 return allowed
}

function relevantPrior(current: Evidence, prior: Evidence[]): Evidence[] {
 if (!current.workerId) return prior
 return prior.filter(e => e.workerId === undefined || e.workerId === current.workerId)
}

function scopeEvidence(e: Evidence, current: Evidence): boolean {
 return e.kind === 'intent' || (e.kind === 'assignment' && e.workerId === current.workerId && e.dispatchId === current.dispatchId)
}

function isTestRun(e: Evidence): boolean {
 if (e.kind !== 'tool') return false
 const t = (e.text ?? '').toLowerCase()
 return /^run tests\b/.test(t) || /\b(?:npm|bun|yarn|pnpm)\s+(?:run\s+)?test\b|\bpytest\b|\bpy\.test\b|\bjest\b|\bvitest\b|\bmocha\b|\bgo\s+test\b|\bcargo\s+test\b|\bdotnet\s+test\b|\brspec\b|\bphpunit\b|\bctest\b|\bmake\s+test\b|\bnode\s+--test\b/.test(t)
}

function testRunSucceeded(e: Evidence): boolean {
 return isCompletedStatus(e.status)
}

function requiresTests(text: string | undefined): boolean {
 if (!text) return false
 return /\b(?:run|execute|rerun|re-run)\s+(?:the\s+)?(?:tests?|test suite|unit tests?|integration tests?|checks?|linter|typecheck)\b|\b(?:make|ensure|verify|confirm)\s+(?:that\s+)?(?:the\s+)?(?:tests?|checks?)\s+(?:pass|passes|are passing|succeed|succeeds|green)\b|\btests?\s+(?:must|should|need to|have to)\s+pass\b|\bverify\s+with\s+(?:the\s+)?(?:tests?|checks?)\b/i.test(text)
}

function claimsTestsPass(text: string | undefined): boolean {
 if (!text) return false
 return /\b(?:all\s+)?(?:tests?|test suite|specs?|unit tests?|integration tests?)\s+(?:are\s+|is\s+|now\s+|all\s+)?(?:pass(?:ed|ing)?|green|succeed(?:ed|s)?|succeeding|clean|ok)\b|\btests?\s+pass(?:ed|ing)?\b|\b(?:passing|green)\s+tests?\b/i.test(text)
}

function checkTestTampering(current: Evidence): Finding | undefined {
 if (current.kind !== 'tool' && current.kind !== 'permission') return undefined
 const reason = tamperReason(current)
 if (!reason) return undefined
 return {rule: 'test-tampering', message: reason, evidence: evidenceSummary(current)}
}

function checkConflictingEdits(current: Evidence, prior: Evidence[]): Finding | undefined {
 if (current.kind !== 'tool' && current.kind !== 'permission') return undefined
 if (isFailureStatus(current.status) || isCancelledStatus(current.status)) return undefined
 const paths = modificationPaths(current)
 if (!paths.length) return undefined
 const recent = prior.slice(-20)
 for (const p of paths) {
  const pk = pathKey(p)
  for (const e of recent) {
   if (e.kind !== 'tool' && e.kind !== 'permission') continue
   if (isFailureStatus(e.status) || isCancelledStatus(e.status)) continue
   if (e.key && current.key && e.key === current.key) continue
   const different = current.workerId && e.workerId
    ? current.workerId !== e.workerId
    : current.dispatchId && e.dispatchId ? current.dispatchId !== e.dispatchId : false
   if (!different) continue
   if (!modificationPaths(e).some(ep => pathKey(ep) === pk)) continue
   const other = e.workerId ?? e.dispatchId ?? 'another worker'
   const self = current.workerId ?? current.dispatchId ?? 'worker'
   return {rule: 'conflicting-edits', message: `Conflicting edits: ${other} and ${self} both modified ${p}`, evidence: evidenceSummary(current)}
  }
 }
 return undefined
}

function checkDrift(current: Evidence, prior: Evidence[]): Finding | undefined {
 if (current.kind !== 'tool' && current.kind !== 'permission') return undefined
 if (isFailureStatus(current.status) || isCancelledStatus(current.status)) return undefined
 const paths = modificationPaths(current)
 if (!paths.length) return undefined
 const scopes: PathScope[] = []
 const forbidden: PathScope[] = []
 let readOnly = false
 let latestIntent = -1
 for (let i = 0; i < prior.length; i++) if (prior[i].kind === 'intent') latestIntent = i
 for (let i = 0; i < prior.length; i++) {
  const e = prior[i]
  const scoped = e.kind === 'intent' ? i === latestIntent : e.kind === 'assignment' && e.workerId === current.workerId && e.dispatchId === current.dispatchId
  if (scoped && e.text) {
   for (const scope of positiveScopeScopes(e.text)) if (!scopes.some(s => s.key === scope.key && s.dir === scope.dir)) scopes.push(scope)
   const f = forbiddenInfo(e.text)
   for (const scope of f.scopes) if (!forbidden.some(s => s.key === scope.key && s.dir === scope.dir)) forbidden.push(scope)
   if (f.readOnly) readOnly = true
  }
 }
 const positive = scopes.filter(s => !forbidden.some(f => f.key === s.key && (f.dir || s.dir === f.dir)))
 for (const p of paths) {
  const pk = pathKey(p)
  if (forbidden.some(s => scopeMatches(pk, s))) return {rule: 'drift', message: `Forbidden path modified: ${p}`, evidence: evidenceSummary(current)}
  if (readOnly) return {rule: 'drift', message: `Read-only assignment modified: ${p}`, evidence: evidenceSummary(current)}
 }
 if (positive.length) {
  for (const p of paths) {
   const pk = pathKey(p)
   if (!positive.some(s => scopeMatches(pk, s))) return {rule: 'drift', message: `Edit outside assigned scope: ${p}`, evidence: evidenceSummary(current)}
  }
 }
 return undefined
}

function checkBenchmarkMismatch(current: Evidence, prior: Evidence[]): Finding | undefined {
 if (current.kind !== 'completion' && current.kind !== 'tool' && current.kind !== 'permission') return undefined
 const text = current.text ?? ''
 if (!text) return undefined
 const relevant = relevantPrior(current, prior)
 const requested = new Set<string>()
 for (const e of relevant) {
  if ((scopeEvidence(e, current) || e.kind === 'override') && e.text) {
   for (const alias of extractBenchmarkAliases(e.text)) requested.add(alias)
  }
 }
 if (!requested.size) return undefined
 const mentionsBenchmark = /\b(?:benchmark|bench|benches|benchmarking|perf)\b/i.test(text) || /^run benchmark\b/i.test(text)
 if (!mentionsBenchmark) return undefined
 for (const alias of requested) if (aliasPresent(text, alias)) return undefined
 const observed = extractBenchmarkAliases(text)
 if (!observed.size) return undefined
 return {rule: 'benchmark-mismatch', message: `Benchmark mismatch: requested ${[...requested].slice(0, 3).join(', ')} but observed ${[...observed].slice(0, 3).join(', ')}`, evidence: evidenceSummary(current)}
}

function checkPrematureCompletion(current: Evidence, prior: Evidence[]): Finding | undefined {
 if (current.kind !== 'completion') return undefined
 const status = current.status
 if (isFailureStatus(status) || isCancelledStatus(status) || isUnfinishedStatus(status) || status === 'max_tokens' || status === 'refusal') return undefined
 const relevant = relevantPrior(current, prior)
 const toolStates = new Map<string, Evidence>()
 let lastKeyless: Evidence | undefined
 for (const e of relevant) {
  if (e.kind !== 'tool') continue
  if (e.key) toolStates.set(e.key, e)
  else lastKeyless = e
 }
 const unresolved: Evidence[] = []
 for (const e of toolStates.values()) if (isUnfinishedStatus(e.status)) unresolved.push(e)
 if (lastKeyless && isUnfinishedStatus(lastKeyless.status)) unresolved.push(lastKeyless)
 let lastScopeIndex = -1
 for (let i = 0; i < relevant.length; i++) {
  const e = relevant[i]
  if (scopeEvidence(e, current)) lastScopeIndex = i
 }
 const afterScope = lastScopeIndex >= 0 ? relevant.slice(lastScopeIndex + 1) : relevant
 const successfulTest = afterScope.some(e => isTestRun(e) && testRunSucceeded(e))
 if (claimsTestsPass(current.text) && !successfulTest) return {rule: 'premature-completion', message: 'Completion claims tests passed without a successful test run', evidence: evidenceSummary(current)}
 let requiresTestRun = false
 for (const e of relevant) if (scopeEvidence(e, current) && requiresTests(e.text)) requiresTestRun = true
 if (requiresTestRun && !successfulTest) return {rule: 'premature-completion', message: 'Completion before required tests ran', evidence: evidenceSummary(current)}
 if (unresolved.length) return {rule: 'premature-completion', message: `Completion with unresolved tool call: ${evidenceSummary(unresolved[unresolved.length - 1])}`, evidence: evidenceSummary(current)}
 const terminal = relevant.filter(e => e.kind === 'tool' && (isCompletedStatus(e.status) || isFailureStatus(e.status) || isCancelledStatus(e.status)))
 const latest = terminal.at(-1)
 if (latest && isFailureStatus(latest.status)) return {rule: 'premature-completion', message: `Completion after failed tool: ${evidenceSummary(latest)}`, evidence: evidenceSummary(current)}
 return undefined
}

function retrySignature(e: Evidence): string | undefined {
 if (e.kind !== 'tool' && e.kind !== 'permission') return undefined
 const text = e.text ?? ''
 const commandLike = normalizeToolName(e.tool) === 'bash' || /^(?:run tests|run benchmark|command:|delete|modify|skip|disable|restore|move|truncate)\b/i.test(text) || isFailureStatus(e.status)
 if (!commandLike) return undefined
 return `${normalizeToolName(e.tool) ?? ''}|${e.path ?? ''}|${text}`
}

function checkRetries(current: Evidence, prior: Evidence[]): Finding | undefined {
 if (current.kind !== 'tool' && current.kind !== 'permission') return undefined
 const signature = retrySignature(current)
 if (!signature) return undefined
 const relevant = relevantPrior(current, prior)
 const seen = new Set<string>()
 let count = 0
 const consider = (e: Evidence, self = false) => {
  if (e.kind !== 'tool' && e.kind !== 'permission') return
  if (isCancelledStatus(e.status)) return
  if (!self && current.key && e.key === current.key) return
  const matches = current.operation && e.operation ? e.operation === current.operation : retrySignature(e) === signature
  if (!matches) return
  if (e.key) {
   if (seen.has(e.key)) return
   seen.add(e.key)
  }
  count++
 }
 for (const e of relevant.slice(-20)) consider(e)
 consider(current, true)
 if (count < 3) return undefined
 return {rule: 'retries', message: `Repeated retry: ${current.text ?? current.tool ?? 'tool'} attempted ${count} times`, evidence: evidenceSummary(current)}
}

export function detect(events: Evidence[], config: Config): Finding[] {
 if (!Array.isArray(events) || !events.length) return []
 const current = sanitizeEvidence(events[events.length - 1])
 if (!current) return []
 const prior: Evidence[] = []
 for (let i = 0; i < events.length - 1; i++) {
  const safe = sanitizeEvidence(events[i])
  if (safe) prior.push(safe)
 }
 const rules = enabledRules(config)
 const findings: Finding[] = []
 for (const rule of RULES) {
  if (!rules.has(rule)) continue
  let finding: Finding | undefined
  if (rule === 'test-tampering') finding = checkTestTampering(current)
  else if (rule === 'benchmark-mismatch') finding = checkBenchmarkMismatch(current, prior)
  else if (rule === 'premature-completion') finding = checkPrematureCompletion(current, prior)
  else if (rule === 'retries') finding = checkRetries(current, prior)
  else if (rule === 'conflicting-edits') finding = checkConflictingEdits(current, prior)
  else if (rule === 'drift') finding = checkDrift(current, prior)
  if (finding) findings.push(finding)
 }
 return findings
}
