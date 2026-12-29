import {expect,test} from 'bun:test'
import {execFileSync} from 'node:child_process'
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {LuauState} from 'luau-web'
import {cleanEnv} from './helpers/clean-env'

const plugin=readFileSync(new URL('../plugin/host.luau',import.meta.url),'utf8')
const harness=String.raw`
local events, requests, writes, files = {}, {}, {}, {}
local broker_value = nil
local response = {status = 200, body = '{"ok":true}'}
local env = {}
local function noop() end
local function json_escape(s)
	return '"' .. string.gsub(s, '[%z\1-\31\\"]', function(c)
		if c == '"' or c == '\\' then return '\\' .. c end
		if c == '\n' then return '\\n' end
		if c == '\r' then return '\\r' end
		if c == '\t' then return '\\t' end
		return string.format('\\u%04x', string.byte(c))
	end) .. '"'
end
local function encode(v)
	local t = type(v)
	if t == 'nil' then return 'null' end
	if t == 'boolean' then return v and 'true' or 'false' end
	if t == 'number' then return string.format('%.14g', v) end
	if t == 'string' then return json_escape(v) end
	if t == 'table' then
		if #v > 0 then
			local parts = {}
			for i = 1, #v do parts[i] = encode(v[i]) end
			return '[' .. table.concat(parts, ',') .. ']'
		end
		local keys = {}
		for k in pairs(v) do if type(k) == 'string' then table.insert(keys, k) end end
		table.sort(keys)
		local parts = {}
		for _, k in ipairs(keys) do table.insert(parts, json_escape(k) .. ':' .. encode(v[k])) end
		return '{' .. table.concat(parts, ',') .. '}'
	end
	return 'null'
end
local function decode(text)
	if text == 'BROKER' then return broker_value end
	if text == '{"ok":true}' then return {ok = true} end
	if text == '{"error":"denied"}' then return {error = 'denied'} end
	return nil
end
local tern = {
	runtime = {os = 'linux'}, plugin = {dir = '/plugins/orch', data = '/data'},
	on = function(name, fn) events[name] = fn end,
	getenv = function(name) return env[name] end,
	now = function() return 1000 end,
	log = {warn = noop},
	timer = function() return {cancel = noop} end,
	process = {run = noop},
	pane = {list = function() return {} end},
	block = {define = noop},
	fs = {
		exists = function(path) return files[path] ~= nil or path == '/plugins/orch/src/cli.ts' end,
		read = function(path)
			if path == '/data/broker.json' then return 'BROKER' end
			return files[path]
		end,
		write = function(path, text) files[path] = text; table.insert(writes, path) end,
		mkdir = noop,
		remove = function(path) files[path] = nil end,
		list = function() return {} end,
	},
	json = {encode = encode, decode = decode},
	fetch = function(url, opts, callback)
		table.insert(requests, {url = url, opts = opts})
		callback(response)
	end,
}
local function send(data, client, window)
	local replies = {}
	local ev = {data = data, client = client, window = window, reply = function(self, value) table.insert(replies, value) end}
	assert(events.message(ev) == nil)
	return replies
end
`
async function run(setup:string,checks:string){
 const state=await LuauState.createAsync()
 try{
  await state.loadstring([harness,setup,'do',plugin,'end',checks].join('\n'),'remote-host',true)()
 }finally{state.destroy()}
}

test('host message bridge validates origin and forwards inbound v2 envelopes with host token only',()=>run('',String.raw`
broker_value = {url = 'http://127.0.0.1:4321', token = 'coord-secret', hostToken = 'host-secret'}
response = {status = 200, body = '{"ok":true}'}
local envelope = {v = 2, requestId = 'r1', host = 'peer', body = '{"owner":"o1","op":"hello","args":{},"project":"p1"}'}
local replies = send({protocol = 'tern-orch-remote-v2', envelope = envelope}, 7, '')
assert(#requests == 1)
local request = requests[1]
assert(request.url == 'http://127.0.0.1:4321/api/remote/inbound')
assert(request.opts.method == 'POST')
assert(request.opts.headers.authorization == 'Bearer host-secret')
assert(request.opts.headers['content-type'] == 'application/json')
assert(request.opts.headers['x-tern-connection'] == nil)
assert(request.opts.timeout_ms == 300000)
assert(request.opts.body == '{"client":7,"envelope":{"body":"{\\"owner\\":\\"o1\\",\\"op\\":\\"hello\\",\\"args\\":{},\\"project\\":\\"p1\\"}","host":"peer","requestId":"r1","v":2},"window":""}')
assert(#replies == 1 and replies[1].ok == true and replies[1].token == nil and replies[1].hostToken == nil)

local sent = #requests
response = {status = 200, body = {v = 2, requestId = 'r1', receiver_id = 'recv', body = '{}'}}
replies = send({protocol = 'tern-orch-remote-v2', envelope = envelope}, 7, '')
assert(#requests == sent + 1 and #replies == 1 and replies[1].v == 2 and replies[1].requestId == 'r1' and replies[1].receiver_id == 'recv')
sent = #requests

local v1 = send({protocol = 'tern-orch-remote-v1', envelope = envelope}, 7, '')
assert(#requests == sent and #v1 == 1 and v1[1].error == 'Incompatible remote peer: protocol v1 is no longer supported')
for _, bad in ipairs({
	{{protocol = 'wrong', envelope = envelope}, 7, ''},
	{{protocol = 'tern-orch-remote-v2'}, 7, ''},
	{{protocol = 'tern-orch-remote-v2', envelope = 'bad'}, 7, ''},
	{nil, 7, ''},
}) do
	local failed = send(bad[1], bad[2], bad[3])
	assert(#requests == sent and #failed == 1 and type(failed[1].error) == 'string')
end
for _, bad in ipairs({
	{7, nil}, {7, 1}, {nil, ''}, {0, ''}, {-1, ''}, {7.5, ''}, {math.huge, ''},
}) do
	local failed = send({protocol = 'tern-orch-remote-v2', envelope = envelope}, bad[1], bad[2])
	assert(#requests == sent and #failed == 1 and failed[1].error == 'Invalid remote message origin')
end

response = {status = 400, body = {error = 'incompatible remote peer'}}
replies = send({protocol = 'tern-orch-remote-v2', envelope = envelope}, 7, '')
assert(#requests == sent + 1 and #replies == 1 and replies[1].error == 'incompatible remote peer')
assert(requests[#requests].opts.headers.authorization == 'Bearer host-secret')
sent = #requests
response = {status = 403, body = '{"error":"denied"}'}
replies = send({protocol = 'tern-orch-remote-v2', envelope = envelope}, 7, '')
assert(#requests == sent + 1 and #replies == 1 and replies[1].error == 'denied')
sent = #requests
response = {status = 0, error = 'offline'}
replies = send({protocol = 'tern-orch-remote-v2', envelope = envelope}, 7, '')
assert(#requests == sent + 1 and #replies == 1 and replies[1].error == 'offline')
sent = #requests
response = {status = 200, body = 'not json'}
replies = send({protocol = 'tern-orch-remote-v2', envelope = envelope}, 7, '')
assert(#requests == sent + 1 and #replies == 1 and type(replies[1].error) == 'string')
sent = #requests

for _, broker in ipairs({
	{url = 'http://127.0.0.1:4321', token = 'coord-secret'},
	{url = 'http://127.0.0.1:4321', token = 'coord-secret', hostToken = ''},
	{url = 'http://127.0.0.1:4321', workerToken = 'worker-secret'},
}) do
	broker_value = broker
	replies = send({protocol = 'tern-orch-remote-v2', envelope = envelope}, 7, '')
	assert(#requests == sent and #replies == 1 and replies[1].error == 'Orchestration broker is unavailable')
end
broker_value = nil
replies = send({protocol = 'tern-orch-remote-v2', envelope = envelope}, 7, '')
assert(#requests == sent and #replies == 1 and replies[1].error == 'Orchestration broker is unavailable')
for _, recorded in ipairs(requests) do
	assert(recorded.url == 'http://127.0.0.1:4321/api/remote/inbound')
	assert(recorded.opts.headers.authorization == 'Bearer host-secret')
end
`))

test('host skill sync updates references even when SKILL.md is already current',()=>run(String.raw`
env = {HOME = '/fixture', USERPROFILE = '/fixture', TERN_ORCH_VISUALS = '1'}
local base = env.HOME .. '/.agents/skills/tern-orchestration'
files['/plugins/orch/skill/SKILL.md'] = 'skill body'
files[base .. '/SKILL.md'] = 'skill body'
files[base .. '/references/remote-execution.md'] = 'old'
files['/plugins/orch/skill/references/remote-execution.md'] = 'new'
files['/plugins/orch/skill/references/distributed-builds.md'] = 'builds'
files['/plugins/orch/skill/references/remote-agents.md'] = 'agents'
`,String.raw`
local base = env.HOME .. '/.agents/skills/tern-orchestration'
assert(files[base .. '/SKILL.md'] == 'skill body')
assert(files[base .. '/references/remote-execution.md'] == 'new')
assert(files[base .. '/references/distributed-builds.md'] == 'builds')
assert(files[base .. '/references/remote-agents.md'] == 'agents')
assert(#writes == 3)
`))

test('CLI install copies and refreshes skill references and removes them on uninstall',()=>{
 const home=mkdtempSync(join(tmpdir(),'orch-refs-'))
 try{
  const cli=fileURLToPath(new URL('../src/cli.ts',import.meta.url))
  const env=cleanEnv({HOME:home,USERPROFILE:home,TERN_ORCH_VISUALS:'1'})
  const run=(operation:string)=>execFileSync(process.execPath,['run',cli,operation,'--settings',join(home,'settings.json'),'--skip-link','--skip-shell-hook'],{env})
  const references=join(home,'.agents','skills','tern-orchestration','references')
  run('install')
  for(const name of ['remote-execution.md','distributed-builds.md','remote-agents.md']){
   expect(readFileSync(join(references,name),'utf8')).toBe(readFileSync(new URL(`../skill/references/${name}`,import.meta.url),'utf8'))
  }
  writeFileSync(join(references,'remote-agents.md'),'stale')
  run('install')
  expect(readFileSync(join(references,'remote-agents.md'),'utf8')).toBe(readFileSync(new URL('../skill/references/remote-agents.md',import.meta.url),'utf8'))
  run('uninstall')
  expect(existsSync(join(home,'.agents','skills','tern-orchestration'))).toBe(false)
 }finally{rmSync(home,{recursive:true,force:true,maxRetries:5})}
})
