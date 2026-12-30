import {test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {LuauState} from 'luau-web'

const source=readFileSync(new URL('../plugin/preferences.luau',import.meta.url),'utf8')
const harness=String.raw`
local kv, env, files = {}, {}, {}
local unreadable, unwritable = false, false
local array = {}
local tern = {
	runtime = {os = 'linux'},
	getenv = function(key) return env[key] end,
	fs = {exists = function(path) return files[path] == true end},
	json = {encode = function(value) return value == array and '[]' or '{}' end},
	kv = {
		get = function(key)
			if unreadable then error('private path') end
			return kv[key]
		end,
		set = function(key, value)
			if unwritable then error('private path') end
			kv[key] = value
		end,
	},
}
local prefs = (function()
${source}
end)()
`
async function check(script:string){
 const state=await LuauState.createAsync()
 try{await state.loadstring(harness+script,'preferences',true)()}
 finally{state.destroy()}
}

test('explicit process and launch settings win without copying the process environment',()=>check(`
assert(prefs.get('TERN_ORCH_VISUALS') == nil)
assert(prefs.set('TERN_ORCH_VISUALS', '0'))
assert(prefs.set('TERN_ORCH_EMBEDS', '1'))
assert(prefs.set('TERN_ORCH_AUTOGRAPH', '0'))
env.TERN_ORCH_VISUALS = '1'
env.TERN_ORCH_STEERING_BRIDGE = ''
assert(prefs.locked('TERN_ORCH_VISUALS') and prefs.locked('TERN_ORCH_STEERING_BRIDGE'))
assert(prefs.get('TERN_ORCH_VISUALS') == '1' and prefs.saved().TERN_ORCH_VISUALS == '0')
assert(not prefs.set('TERN_ORCH_VISUALS', nil))
local spec = {TERN_ORCH_EMBEDS = '0', EXISTING = 'keep'}
assert(prefs.apply(spec) == spec)
assert(spec.TERN_ORCH_VISUALS == nil and spec.TERN_ORCH_EMBEDS == '0')
assert(spec.TERN_ORCH_AUTOGRAPH == '0' and spec.EXISTING == 'keep')
env.TERN_ORCH_VISUALS = nil
assert(prefs.get('TERN_ORCH_VISUALS') == '0')
`))

test('custom agents, provider mode IDs and disabled values survive unrelated per-field resets and other windows',()=>check(`
kv.unrelated = 'keep'
assert(prefs.set('TERN_ORCH_NO_WRAP_AGENTS', 'my.agent-2, Custom_ID, omp'))
assert(prefs.set('TERN_ORCH_DEFAULT_MODE', 'copilot:auto'))
assert(prefs.set('TERN_ORCH_AUTO_APPROVE_MCP', '0'))
for _, mode in ipairs({'read-only', 'ask', 'accept-edits', 'auto', 'full-access'}) do
	assert(prefs.set('TERN_ORCH_WORKER_MODE', mode))
	assert(prefs.get('TERN_ORCH_WORKER_MODE') == mode)
end
kv.preferences.TERN_ORCH_REMEMBER_MODE = '0'
assert(prefs.set('TERN_ORCH_WORKER_MODE', nil))
local launch = prefs.apply({})
assert(launch.TERN_ORCH_WORKER_MODE == nil and kv.unrelated == 'keep')
assert(launch.TERN_ORCH_REMEMBER_MODE == '0' and launch.TERN_ORCH_AUTO_APPROVE_MCP == '0')
assert(launch.TERN_ORCH_NO_WRAP_AGENTS == 'my.agent-2,Custom_ID,omp')
assert(launch.TERN_ORCH_DEFAULT_MODE == 'copilot:auto')
assert(prefs.set('TERN_ORCH_NO_WRAP_AGENTS', nil))
assert(not prefs.get('TERN_ORCH_NO_WRAP_AGENTS'))
`))

test('invalid settings, credentials, provider JSON and command strings never become overrides',()=>check(String.raw`
kv.preferences = {CODEX_CONFIG = '{}', API_TOKEN = 'private', TERN_ORCH_VISUALS = true,
	TERN_ORCH_WORKER_MODE = 'agent-full-access', TERN_ORCH_BUN = 'bun run', TERN_ORCH_DEFAULT_MODE = {}}
env.API_TOKEN = 'private'
assert(next(prefs.saved()) == nil and next(prefs.apply({})) == nil)
assert(not prefs.get('API_TOKEN') and not prefs.locked('API_TOKEN'))
for _, key in ipairs({'CODEX_CONFIG', 'API_TOKEN', 'PATH', 'TERN_ORCH_BROKER', 'TERN_ORCH_CLI'}) do
	assert(not prefs.set(key, '1') and not prefs.set(key, nil))
end
for _, bad in ipairs({'', 1, false, {}, 'true', '1\nPATH=unsafe'}) do
	assert(not prefs.set('TERN_ORCH_VISUALS', bad))
end
for _, bad in ipairs({'agent', 'agent-full-access', 'bypassPermissions', 'plan'}) do
	assert(not prefs.set('TERN_ORCH_WORKER_MODE', bad))
end
for _, bad in ipairs({'a,,b', 'a,', 'a;b', '..', 'x & cmd', 'a\nb'}) do
	assert(not prefs.set('TERN_ORCH_NO_WRAP_AGENTS', bad))
end
assert(not prefs.set('TERN_ORCH_DEFAULT_MODE', '{"mode":"ask"}'))
assert(prefs.set('TERN_ORCH_STEERING_BRIDGE', '1'))
assert(kv.preferences.API_TOKEN == nil and kv.preferences.CODEX_CONFIG == nil)
`))

test('broker startup receives only saved executable overrides; path prompts require absolute existing files',()=>check(String.raw`
local path = '/opt/Agent Tools/bin/runner'
files[path] = true
for _, key in ipairs({'TERN_ORCH_BUN', 'TERN_ORCH_PYTHON', 'TERN_OMP_BIN', 'TERN_CODEX_ACP', 'TERN_CLAUDE_ACP', 'TERN_COPILOT_BIN', 'TERN_AGY_BIN', 'CODEX_PATH'}) do
	assert(prefs.set(key, path))
	assert(prefs.executableEnv()[key] == path)
end
assert(prefs.set('TERN_ORCH_AUTO_APPROVE_MCP', '1'))
assert(prefs.set('TERN_ORCH_WORKER_MODE', 'auto'))
assert(prefs.set('TERN_ORCH_VISUALS', '0'))
env.CODEX_PATH = '/inherited'
local broker = prefs.executableEnv()
assert(not broker.CODEX_PATH and not broker.TERN_ORCH_VISUALS and not broker.TERN_ORCH_WORKER_MODE and not broker.TERN_ORCH_AUTO_APPROVE_MCP)
assert(not prefs.set('TERN_ORCH_BUN', '/missing'))
for _, bad in ipairs({'bun', '../bun', '~/bun', '/bin/bun; cmd', '/bin/bun\nOTHER=x', '/bin/$(cmd)', '/bin/bun" --flag'}) do
	files[bad] = true
	assert(not prefs.set('TERN_ORCH_BUN', bad))
end
assert(prefs.get('TERN_ORCH_BUN') == path)
tern.runtime.os = 'windows'
local win = [[C:\Program Files\Agent\bun.exe]]
files[win] = true
assert(prefs.set('TERN_ORCH_BUN', win))
assert(prefs.executableEnv().TERN_ORCH_BUN == win)
local expansion = [[C:\%UNTRUSTED%\bun.exe]]
files[expansion] = true
assert(not prefs.set('TERN_ORCH_BUN', expansion))
assert(prefs.set('TERN_ORCH_BUN', nil))
assert(not prefs.executableEnv().TERN_ORCH_BUN)
`))

test('missing settings preserve defaults; unreadable stores and invalid approvals fail closed without overwriting data',()=>check(`
local key = 'TERN_ORCH_AUTO_APPROVE_MCP'
assert(prefs.get(key) == nil and prefs.apply({})[key] == nil)
local function corrupt()
	local before = kv.preferences
	local _, err = prefs.saved()
	assert(err and not string.find(err, 'private'))
	assert(prefs.get(key) == '0' and prefs.apply({})[key] == '0')
	assert(prefs.apply({[key] = '1'})[key] == '1')
	env[key] = '1'
	assert(prefs.get(key) == '1' and prefs.apply({})[key] == nil)
	env[key] = nil
	assert(not prefs.set('TERN_ORCH_VISUALS', '1') and kv.preferences == before)
end
for _, bad in ipairs({false, 'broken', array, {'entry'}, {[key] = true}, {[key] = 'yes'}}) do
	kv.preferences = bad
	corrupt()
end
kv.preferences = {[key] = '0'}
unreadable = true
corrupt()
unreadable, unwritable = false, true
local ok, err = prefs.set(key, '1')
assert(not ok and err and not string.find(err, 'private') and kv.preferences[key] == '0')
`))
