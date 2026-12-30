import {appendFileSync, readdirSync} from 'node:fs'
import {createInterface} from 'node:readline'

const mode = process.argv[2] ?? 'ok'
const record = process.argv[3]
const frame = (message: object) => JSON.stringify({jsonrpc: '2.0', ...message}) + '\n'
const send = (message: object) => process.stdout.write(frame(message))
const note = (event: object) => {if (record) appendFileSync(record, JSON.stringify(event) + '\n')}
const reply = (id: unknown, result: object = {}) => send({id, result})
const fail = (id: unknown, code: number, message: string) => send({id, error: {code, message}})
const sessionId = 'review-session'
let model = 'other'
let effort = mode === 'effort-current' ? 'high' : 'low'
const clientPending = new Map<string, (message: any) => void>()
let requestSeq = 0

const baseConfig = () => [
 {id: 'model', category: 'model', currentValue: model, options: [{value: 'other', name: 'Other'}, {value: 'review-model', name: 'Review Model'}]},
 {id: 'reasoning_effort', category: 'thought_level', currentValue: effort, options: mode === 'no-effort' ? [{value: 'low'}] : [{value: 'low'}, {value: 'high'}]},
]
const notify = (update: object) => send({method: 'session/update', params: {sessionId, update}})

function askClient(method: string, params: object) {
 const id = `client-${++requestSeq}`
 const {promise, resolve} = Promise.withResolvers<any>()
 clientPending.set(id, resolve)
 send({id, method, params})
 return promise
}

async function prompt(id: unknown, params: any) {
 note({type: 'prompt', params})
 if (mode === 'hang') return
 if (mode === 'turns') {
  const text = params.prompt[0].text
  notify({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text}})
  if (text === 'hang') return
  if (text === 'fail') return fail(id, -32000, 'turn failed')
  if (text === 'switch') {
   model = 'other'
   notify({sessionUpdate: 'config_option_update', configOptions: baseConfig()})
  }
  if (text === 'first') {
   notify({sessionUpdate: 'usage_update', tokens: 7, cost: 0.08})
   await askClient('fs/read_text_file', {sessionId, path: 'x'})
   note({type: 'first-finished'})
   const update = {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'stale'}}
   process.stdout.write(frame({id, result: {stopReason: 'end_turn'}}) + frame({method: 'session/update', params: {sessionId, update}}))
   return
  }
  reply(id, {stopReason: 'end_turn'})
  return
 }
 if (mode === 'permission') {
  const permission = await askClient('session/request_permission', {
   sessionId,
   toolCall: {toolCallId: 'tc1', title: 'Read'},
   options: [
    {optionId: 'allow', name: 'Allow', kind: 'allow_once'},
    {optionId: 'deny', name: 'Deny', kind: 'reject_once'},
   ],
  })
  note({type: 'permission-response', response: permission.result ?? permission.error})
  const fs = await askClient('fs/read_text_file', {sessionId, path: 'x'})
  note({type: 'fs-response', response: fs.result ?? fs.error})
 }
 if (mode === 'refused') {
  reply(id, {stopReason: 'refusal'})
  return
 }
 if (mode === 'notify-usage') {
  notify({sessionUpdate: 'usage_update', inputTokens: 5, outputTokens: 7, cost: {amount: 0.05, currency: 'USD'}})
  notify({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: '{"findings":[]}'}})
  reply(id, {stopReason: 'end_turn'})
  return
 }
 if (mode === 'no-usage') {
  notify({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: '{"findings":[]}'}})
  reply(id, {stopReason: 'end_turn'})
  return
 }
 if (mode === 'cost-only-usage') {
  notify({sessionUpdate: 'usage_update', cost: {amount: 0.05, currency: 'USD'}})
  notify({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: '{"findings":[]}'}})
  reply(id, {stopReason: 'end_turn'})
  return
 }
 if (mode === 'zero-usage') {
  notify({sessionUpdate: 'usage_update', tokens: 0, cost: {amount: 0, currency: 'USD'}})
  notify({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: '{"findings":[]}'}})
  reply(id, {stopReason: 'end_turn', usage: {totalTokens: 0, cost: 0}})
  return
 }
 notify({sessionUpdate: 'usage_update', tokens: 12, cost: {amount: 0.05, currency: 'USD'}})
 notify({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: mode === 'response' ? process.argv[4] : '{"findings":[]}'}})
 reply(id, {stopReason: 'end_turn', usage: {inputTokens: 11, outputTokens: 7, totalTokens: 18, cost: 0.25}})
}

note({
 type: 'start',
 pid: process.pid,
 argv: process.argv.slice(2),
 cwd: process.cwd(),
 entries: readdirSync(process.cwd()),
 envKeys: Object.keys(process.env).sort(),
 forbiddenEnv: {
  broker: process.env.TERN_ORCH_BROKER ?? null,
  mcp: process.env.TERN_ORCH_MCP_URL ?? null,
  secret: process.env.OVERSEER_TEST_SECRET ?? null,
  codex: process.env.CODEX_CONFIG ?? null,
 },
})

const lines = createInterface({input: process.stdin})
lines.on('close', () => process.exit(0))
for await (const line of lines) {
 if (!line.trim()) continue
 const message = JSON.parse(line)
 if (message.id !== undefined && !message.method && (message.result !== undefined || message.error !== undefined)) {
  const resolve = clientPending.get(String(message.id))
  if (resolve) {
   clientPending.delete(String(message.id))
   resolve(message)
  }
  continue
 }
 const {id, method} = message
 if (method === 'initialize') {
  reply(id, {protocolVersion: 1, agentCapabilities: {promptCapabilities: {image: false}}})
 } else if (method === 'session/new') {
  note({type: 'session/new', params: message.params})
  if (mode === 'hang-startup') continue
  if (mode === 'no-session') reply(id, {})
  else if (mode === 'no-model') reply(id, {sessionId, models: {availableModels: [{modelId: 'other'}]}, configOptions: [{id: 'model', category: 'model', currentValue: 'other', options: [{value: 'other'}]}]})
  else if (mode === 'fuzzy-model') reply(id, {sessionId, models: {availableModels: [{modelId: 'review-model-mini'}], currentModelId: 'review-model-mini'}, configOptions: [{id: 'model', category: 'model', currentValue: 'review-model-mini', options: [{value: 'review-model-mini'}]}]})
  else if (mode === 'snapshot-model') reply(id, {sessionId, models: {availableModels: [{modelId: 'review-model-2024-08-06'}], currentModelId: 'review-model-2024-08-06'}, configOptions: [{id: 'model', category: 'model', currentValue: 'review-model-2024-08-06', options: [{value: 'review-model-2024-08-06'}]}]})
  else if (mode === 'no-effort') reply(id, {sessionId, models: {availableModels: [{modelId: 'other'}, {modelId: 'review-model'}]}, configOptions: [{id: 'model', category: 'model', currentValue: 'other', options: [{value: 'other'}, {value: 'review-model'}]}, {id: 'reasoning_effort', category: 'thought_level', currentValue: 'low', options: [{value: 'low'}]}]})
  else if (mode === 'legacy') reply(id, {sessionId})
  else reply(id, {sessionId, models: {availableModels: [{modelId: 'other'}, {modelId: 'review-model'}], currentModelId: model}, configOptions: baseConfig()})
 } else if (method === 'session/set_config_option') {
  note({type: 'set_config_option', params: message.params})
  const configId = message.params?.configId
  const value = message.params?.value
  if (mode === 'legacy') fail(id, -32601, 'Method not found')
  else if (configId === 'model') {
   if (mode !== 'bad-model') model = value
   reply(id, {models: {availableModels: [{modelId: 'other'}, {modelId: 'review-model'}], currentModelId: model}, configOptions: baseConfig()})
  } else if (configId === 'reasoning_effort') {
   if (mode !== 'bad-effort') effort = value
   reply(id, {configOptions: baseConfig()})
  } else reply(id, {})
 } else if (method === 'session/set_model') {
  note({type: 'set_model', params: message.params})
  if (mode === 'legacy') {
   model = message.params?.modelId
   reply(id, {models: {currentModelId: model}})
  } else fail(id, -32601, 'Method not found')
 } else if (method === 'session/prompt') {
  void prompt(id, message.params)
 } else if (id !== undefined) {
  reply(id, {})
 }
}
