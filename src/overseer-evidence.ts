import {createHash} from 'node:crypto'
import type {Evidence} from './overseer-types'

const KINDS: readonly Evidence['kind'][] = ['intent', 'assignment', 'tool', 'completion', 'interrupted', 'compaction', 'permission']
const MAX_TOKEN = 200

function isRecord(value: unknown): value is Record<string, unknown> {
 if (!value || typeof value !== 'object' || Array.isArray(value)) return false
 const proto = Object.getPrototypeOf(value)
 return proto === Object.prototype || proto === null
}

function isOverseerText(value: unknown): boolean {
 return typeof value === 'string' && value.trimStart().startsWith('[Overseer]')
}

function thinkToolName(value: unknown): boolean {
 return typeof value === 'string' && /^(?:think|thinking|reasoning|thought)$/i.test(value.trim())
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

function cleanPath(value: string | undefined): string | undefined {
 if (typeof value !== 'string') return undefined
 let p = value.replace(/[\u0000-\u001f\u007f]/g, '').trim()
 if (!p) return undefined
 p = p.replace(/\\/g, '/').replace(/\/+/g, '/')
 while (p.startsWith('./')) p = p.slice(2)
 if (p.length > 1) p = p.replace(/\/+$/, '')
 return p || undefined
}

function cleanToken(value: string, max: number, noSpace = false): string | undefined {
 const s = value.replace(/[\u0000-\u001f\u007f]/g, '').trim()
 if (!s) return undefined
 if (noSpace && /\s/.test(s)) return undefined
 return s.length > max ? s.slice(0, max) : s
}

function cleanText(value: string): string | undefined {
 const stripped = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim()
 return stripped || undefined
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
  if (thinkToolName(input.tool)) return undefined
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
 if (typeof input.exitCode === 'number' && Number.isFinite(input.exitCode)) out.exitCode = input.exitCode
 if (typeof input.output === 'string') {
  const output = cleanText(input.output)
  if (output && !isOverseerText(output)) out.output = output
 }
 if (typeof input.operation === 'string' && /^[a-f0-9]{64}$/.test(input.operation)) out.operation = input.operation
 return out
}

function nestedRecord(call: Record<string, unknown>): {root: Record<string, unknown>; params: Record<string, unknown> | undefined; tool: Record<string, unknown>} {
 const params = isRecord(call.params) ? call.params : undefined
 const tool = isRecord(params?.toolCall) ? params.toolCall : isRecord(call.toolCall) ? call.toolCall : isRecord(call.tool_call) ? call.tool_call : call
 return {root: call, params, tool}
}

const SIBLING_TOOL = /^(?:(?:mcp__tern[-_]orchestration(?:_[a-f0-9]{8})?__|tern-orchestration[:/]+\s*|MCP Tool )?message_worker|Call(?:ing|ed) message_worker from tern-orchestration)$/i

function outputText(value: unknown): string | undefined {
 if (typeof value === 'string') return value
 if (Array.isArray(value)) {
  const parts: string[] = []
  for (const item of value) {
   const text = outputText(item)
   if (text) parts.push(text)
  }
  return parts.length ? parts.join('\n') : undefined
 }
 if (isRecord(value)) {
  if (typeof value.text === 'string') return value.text
  for (const key of ['content', 'output', 'rawOutput', 'data']) {
   const text = outputText(value[key])
   if (text) return text
  }
 }
 return undefined
}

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
 const commandRaw = inputRec ? inputRec.command ?? inputRec.cmd ?? inputRec.CommandLine ?? inputRec.command_line ?? inputRec.commandLine ?? inputRec.script : inputString
 let command: string | undefined
 if (typeof commandRaw === 'string') command = commandRaw
 else if (Array.isArray(commandRaw)) command = commandRaw.filter((v): v is string => typeof v === 'string').join(' ')
 if (command && isOverseerText(command)) return undefined
 const meta = get('_meta')
 const mcp = isRecord(meta) && isRecord(meta.mcp) ? meta.mcp : undefined
 const siblingNamed = (value: unknown) => typeof value === 'string' && SIBLING_TOOL.test(value.trim())
 const mcpShaped = (value: unknown) => typeof value === 'string' && /^(?:mcp__|mcp:|mcp$)/i.test(value.trim())
 if ((!command || mcpShaped(rawName) || mcpShaped(rawTitle)) && [rawName, rawTitle, mcp?.name, mcp?.toolName, inputRec?.ToolName, inputRec?.toolName, inputRec?.tool_name, inputRec?.tool].some(siblingNamed)) {
  return {kind, tool: 'message_worker', text: 'Sibling coordination'}
 }
 if (thinkToolName(rawTool)) return undefined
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
 const label = typeof rawTool === 'string' ? cleanToken(rawTool, 64) : undefined
 let text: string | undefined
 if (command) text = cleanText(command)
 else if (typeof rawName === 'string') {
  const m = /^mcp__([A-Za-z0-9_.-]{1,64})__([A-Za-z0-9_.-]{1,64})$/.exec(rawName.trim())
  if (m) text = `mcp: ${m[1]}.${m[2]}`
 }
 if (!text) text = path ? (label ? `${label}: ${path}` : path) : label
 if (text && isOverseerText(text)) return undefined
 const out: Evidence = {kind: evidenceKind}
 if (text) out.text = text
 const toolLabel = label ?? (command ? 'bash' : undefined)
 if (toolLabel) out.tool = toolLabel
 if (path) out.path = path
 const rawOutput = get('rawOutput')
 const rawOutputRec = isRecord(rawOutput) ? rawOutput : undefined
 const terminalExit = isRecord(meta) && isRecord(meta.terminal_exit) ? meta.terminal_exit : undefined
 const rawExit = get('exitCode', 'exit_code') ?? rawOutputRec?.exitCode ?? rawOutputRec?.exit_code ?? terminalExit?.exit_code ?? terminalExit?.exitCode
 const exitCode = typeof rawExit === 'number' && Number.isFinite(rawExit) ? rawExit : typeof rawExit === 'string' && rawExit.trim() !== '' && Number.isInteger(Number(rawExit)) ? Number(rawExit) : undefined
 const rawStatus = get('status')
 const isError = get('isError', 'is_error')
 let status = typeof rawStatus === 'string' ? normalizeStatus(rawStatus) : undefined
 if (!status && typeof isError === 'boolean') status = isError ? 'failed' : 'completed'
 if (!status && (root.type === 'tool_result' || root.type === 'tool_execution_end')) status = 'completed'
 if (!status && exitCode !== undefined) status = exitCode === 0 ? 'completed' : 'failed'
 if (isPermission) out.status = 'permission'
 else if (status && /^[a-z0-9_.:-]{1,64}$/.test(status)) out.status = status
 if (exitCode !== undefined) out.exitCode = exitCode
 const failed = status === 'failed' || isError === true || (exitCode !== undefined && exitCode !== 0)
 if (failed) {
  const raw = outputText(get('rawOutput', 'output', 'content', 'result'))
  const output = raw === undefined ? undefined : cleanText(raw)
  if (output && !isOverseerText(output)) out.output = output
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
 out.operation = operationFingerprint(toolLabel ?? 'other', commandValue, originalPath)
 return out
}
