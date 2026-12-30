import {test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {LuauState} from 'luau-web'
import {workerPanelUI} from './helpers/worker-panel-ui'

const preferences = readFileSync(new URL('../plugin/preferences.luau', import.meta.url), 'utf8')
const settings = readFileSync(new URL('../plugin/settings-view.luau', import.meta.url), 'utf8')
const harness = String.raw`
${workerPanelUI}
local env, stored, state, opened = {}, {}, {}, {}
local tern = {
	ui = ui, runtime = {os = 'linux'},
	getenv = function(key) return env[key] end,
	kv = {
		get = function(key) return stored[key] end,
		set = function(key, value) stored[key] = value end,
	},
}
local prefs = (function()
${preferences}
end)()
local settings = (function()
${settings}
end)()
local cx = {open = function(_, url) table.insert(opened, url) end}
local function control(id)
	for _, node in ipairs(walk_nodes(settings.view(state, prefs))) do
		if node.p and node.p.key == 'settings-' .. id then return node.p end
	end
end
local function click(id)
	local button = assert(control(id), id)
	assert(settings.event(state, {ev = 'action', act = button.actions.click}, cx, prefs), id)
end
local function change(id, value)
	return settings.event(state, {ev = 'change', id = 'main.settings.settings-' .. id, value = value}, cx, prefs)
end
local function contains(node, fragment)
	if type(node) == 'string' then return string.find(node, fragment, 1, true) ~= nil end
	if type(node) == 'table' then
		for _, value in pairs(node) do
			if contains(value, fragment) then return true end
		end
	end
	return false
end
`

async function run(checks: string) {
	const state = await LuauState.createAsync()
	try {
		await state.loadstring(harness + checks, 'settings-view', true)()
	} finally {
		state.destroy()
	}
}

test('permission override returns to inheritance independently of chat preferences', () => run(`
assert(change('remember', false))
assert(not control('remember').on and prefs.get('TERN_ORCH_REMEMBER_MODE') == '0')
assert(not change('remember', '1'))
assert(change('mode', 'accept-edits'))
assert(not change('mode', 'agent-full-access'))
assert(not change('mode', 'plan'))
assert(control('mode').value == 'accept-edits')
assert(prefs.get('TERN_ORCH_WORKER_MODE') == 'accept-edits')
assert(change('mode', 'inherit'))
assert(not prefs.get('TERN_ORCH_WORKER_MODE') and not control('remember').on)
click('reset-remember')
assert(not prefs.get('TERN_ORCH_REMEMBER_MODE') and not control('reset-remember'))
`))

test('integration switches preserve custom IDs and only clear exclusions when the last agent is enabled', () => run(`
stored.preferences = {TERN_ORCH_NO_WRAP_AGENTS = 'My.Adapter,CoDeX,AGY'}
assert(not change('wrap-codex', true))
click('advanced')
assert(not control('wrap-codex').on and not control('wrap-agy').on)
assert(change('wrap-codex', true))
assert(change('wrap-omp', false))
assert(not change('wrap-invalid', false))
assert(prefs.get('TERN_ORCH_NO_WRAP_AGENTS') == 'My.Adapter,AGY,omp')
click('reset-exclusions')
assert(control('wrap-omp').on)
assert(change('wrap-agy', false) and change('wrap-agy', true))
assert(not prefs.get('TERN_ORCH_NO_WRAP_AGENTS'))
assert(change('approve', false))
click('back')
assert(not change('approve', true) and prefs.get('TERN_ORCH_AUTO_APPROVE_MCP') == '0')
`))

test('only explicit window actions open, without exposing configured paths, mode IDs or environment values', () => run(`
stored.preferences = {TERN_ORCH_BUN = '/private-bin/bun', TERN_ORCH_DEFAULT_MODE = 'private-mode'}
env.CODEX_PATH = '/private-bin/codex'
env.TERN_ORCH_NO_WRAP_AGENTS = 'private-agent'
env.TERN_ORCH_WORKER_MODE = 'private-mode'
assert(not contains(settings.view(state, prefs), 'private-'))
assert(not control('mode') and not change('mode', 'full-access'))
click('defaults')
click('remote')
click('fallback')
click('advanced')
assert(not contains(settings.view(state, prefs), 'private-'))
assert(not control('codex') and not control('wrap-omp') and not change('wrap-omp', false))
for _, act in ipairs({'settings-codex', 'settings-exclusions', 'settings-fallback', 'settings-CODEX_CONFIG'}) do
	assert(not settings.event(state, {ev = 'action', act = act}, cx, prefs))
end
click('bun')
click('reset-bun')
assert(not prefs.get('TERN_ORCH_BUN') and prefs.get('TERN_ORCH_DEFAULT_MODE') == 'private-mode')
local prefix = 'tern-tern-orchestration:settings/'
assert(#opened == 4 and opened[1] == prefix .. 'defaults' and opened[2] == prefix .. 'remote')
assert(opened[3] == prefix .. 'TERN_ORCH_DEFAULT_MODE' and opened[4] == prefix .. 'TERN_ORCH_BUN')
`))

test('failed writes leave the stored value visible, and corrupted settings keep navigation available', () => run(`
stored.preferences = {TERN_ORCH_VISUALS = '0'}
tern.kv.set = function() error('private-storage-detail') end
assert(change('visuals', true))
assert(not control('visuals').on and contains(settings.view(state, prefs), 'error'))
assert(not contains(settings.view(state, prefs), 'private-storage-detail'))
stored.preferences = {TERN_ORCH_AUTO_APPROVE_MCP = 'invalid'}
click('advanced')
assert(not control('approve') and contains(settings.view(state, prefs), 'MCP'))
click('back')
click('remote')
assert(opened[1] == 'tern-tern-orchestration:settings/remote')
`))
