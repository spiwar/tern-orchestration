import {test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {LuauState} from 'luau-web'
import {workerPanelUI} from './helpers/worker-panel-ui'

const hostPlugin=readFileSync(new URL('../plugin/host.luau',import.meta.url),'utf8')
const windowPlugin=readFileSync(new URL('../plugin/window.luau',import.meta.url),'utf8')
const preferences=readFileSync(new URL('../plugin/preferences.luau',import.meta.url),'utf8')
const settingsView=readFileSync(new URL('../plugin/settings-view.luau',import.meta.url),'utf8')

const panelHarness=String.raw`
local events, blocks, panes = {}, {}, {{pane = 7}}
local saved = {TERN_ORCH_VISUALS = '0', TERN_ORCH_AUTO_APPROVE_MCP = '0', TERN_ORCH_BUN = '/runtime/bun'}
local bootstrap
local function noop() end
${workerPanelUI}
local tern = {
	runtime = {os = 'linux'}, plugin = {dir = '/plugins/orch', data = '/data'},
	on = function(name, fn) events[name] = fn end,
	getenv = function() return nil end,
	now = function() return 1000 end,
	log = {warn = noop},
	timer = function()
		return {cancel = function(self) self.cancelled = true end}
	end,
	process = {run = function(args, opts)
		if args[4] == 'ensure-broker' then bootstrap = {program = args[1], env = opts.env} end
	end},
	kv = {
		get = function() return saved end,
		set = function(_, value) saved = value end,
	},
	pane = {list = function() return panes end},
	fs = {exists = function() return false end, read = function() return nil end, mkdir = noop, write = noop, remove = noop},
	json = {decode = function(value) return value end, encode = function(value) return value end},
	ui = ui,
	fetch = function(url, opts, callback)
		callback({status = 404, body = {error = 'not found'}})
	end,
	block = {define = function(id, def) blocks[id] = def end},
}
local function require(path)
	if path == './preferences' then
		${preferences}
	elseif path == './settings-view' then
		${settingsView}
	end
	error(path)
end
`

const panelChecks=String.raw`
assert(bootstrap.program == '/runtime/bun' and bootstrap.env.TERN_ORCH_BUN == '/runtime/bun')
assert(bootstrap.env.TERN_ORCH_VISUALS == nil and bootstrap.env.TERN_ORCH_AUTO_APPROVE_MCP == nil)
local opened = {}
local cx = {pane = 7, render = noop, frame = noop, open = function(_, url) table.insert(opened, url) end, toast = noop}
local panel = blocks.workers
local state = panel.init(cx)
local function find(root, key)
	for _, item in ipairs(view_nodes({main = root})) do
		if item.p and item.p.key == key then return item end
	end
	error('Missing ' .. key)
end
local function active()
	return find(panel.view(state, cx).main, 'tabs').p.active
end
assert(panel.key(state, {name = 'tab', shift = true}, cx) and active() == 'settings')
assert(panel.key(state, {name = 'tab'}, cx) and active() == 'all')
panel.event(state, {ev = 'action', id = 'main', act = 'workers_snapshot', value = {offline = true}}, cx)
panel.event(state, {ev = 'select', id = 'main.tabs', item = 'settings'}, cx)
assert(active() == 'settings')
assert(not find(panel.view(state, cx).main, 'settings-visuals').p.on)
local toggle = {ev = 'change', id = 'main.settings.visuals.settings-visuals', value = true}
panel.event(state, toggle, cx)
assert(saved.TERN_ORCH_VISUALS == '1')
panel.event(state, {ev = 'action', act = 'settings-overseer'}, cx)
assert(active() == 'overseer')
toggle.value = false
panel.event(state, toggle, cx)
assert(saved.TERN_ORCH_VISUALS == '1')
panel.event(state, {ev = 'select', id = 'main.tabs', item = 'all'}, cx)
local payload = {
	context = 'ctx', running = 1, done = 2, recent = {
		{id = 'w-done', name = 'Done', status = 'Done', agent = 'codex', model = 'gpt-5', modelLabel = 'GPT-5', project = 'work', detail = 'Finished work', elapsed = 5, tools = 1, actions = {}},
		{id = 'w-stopped', name = 'Stopped', status = 'Stopped', agent = 'codex', model = 'gpt-5', modelLabel = 'GPT-5', project = 'work', detail = 'Stopped work', elapsed = 5, tools = 1, actions = {}},
	},
	groups = {{
		id = 'g1', label = 'Coord', state = '', actions = {{id = 'go', label = 'Go to'}},
		workers = {
			{id = 'w-run', name = 'Runner', status = 'Running', agent = 'codex', model = 'gpt-5', modelLabel = 'GPT-5', project = 'work', detail = 'Running work', elapsed = 126000, tools = 1, actions = {{id = 'inspect', label = 'Open'}, {id = 'stop', label = 'Stop'}}},
			{id = 'w-queue', name = 'Queued', status = 'Queued', agent = 'codex', model = 'gpt-5', modelLabel = 'GPT-5', project = 'work', detail = 'Queued work', elapsed = 5, tools = 1, actions = {}},
			{id = 'w-wait', name = 'Waiting', status = 'Waiting', agent = 'codex', model = 'gpt-5', modelLabel = 'GPT-5', project = 'work', detail = 'Waiting for input', elapsed = 5, tools = 1, actions = {}},
			{id = 'w-fail', name = 'Failed', status = 'Failed', agent = 'codex', model = 'gpt-5', modelLabel = 'GPT-5', project = 'work', detail = 'Failed work', elapsed = 5, tools = 1, actions = {}},
		},
	}},
}
blocks.workers.event(state, {ev = 'action', id = 'main', act = 'workers_snapshot', value = payload}, cx)
tern.now = function() return 2000 end
local view = panel.view(state, cx)
local tabs = find(view.main, 'tabs').p.items
for index, name in ipairs({'Live', 'Recent', 'Overseer', 'Settings'}) do
	assert(tabs[index].label == name and not tabs[index].icon and not tabs[index].badge)
end
local function status(id, label, tone)
	local row = find(view.main, id)
	local span = find(row, 'status').p.spans[1]
	assert(span.t == label and span.s == tone, span.t)
	return row
end
local run = status('w-run', 'Running', 'pending')
assert(find(run, 'elapsed').p.spans[1].t == utf8.char(0xb7) .. ' 2m 07s')
assert(find(run, 'task').p.text == 'Running work')
status('w-queue', 'Queued', 'muted')
status('w-wait', 'Needs input', 'warning')
status('w-fail', 'Failed', 'error')
local function click(root, key)
	local action = find(root, key).p.actions.click
	local act, value = string.match(action, '^([^=]+)=(.*)$')
	panel.event(state, {ev = 'action', act = act, value = value}, cx)
end
click(find(view.main, 'g1'), 'go')
click(run, 'inspect')
click(run, 'stop')
assert(opened[1] == 'tern-tern-orchestration:workers/ctx/g1/go')
assert(opened[2] == 'tern-tern-orchestration:workers/ctx/w-run/inspect')
assert(opened[3] == 'tern-tern-orchestration:workers/ctx/w-run/stop')
panel.event(state, {ev = 'select', id = 'main.tabs', item = 'history'}, cx)
view = panel.view(state, cx)
click(run, 'stop')
assert(#opened == 3)
status('w-done', 'Finished', 'success')
status('w-stopped', 'Stopped', 'muted')
`

const widgetHarness=String.raw`
local function noop() end
local function identity(value) return value end
local commands, events, sheets = {}, {}, {}
local focused = 1
local cx
cx = {
	agents = {list = function() return {} end},
	hosts = {current = function() return {kind = "local"} end},
	window_key = function() return "win" end,
	session = {
		focused = function() return focused end,
		panes = function() return {} end,
		pane = function() return {} end,
		selection = function() return nil end,
		surface = function() return nil end,
		annotate = function(_, pane, spec)
			assert(#spec.ranges > 0 and #spec.ranges <= 16)
			return true
		end,
		unannotate = function() return true end,
	},
	layout = {focus = function(_, pane) focused = pane end},
	toast = function() end,
	pick = function() return {next = function() end} end,
	prompt = function() return {next = function() end} end,
}
local tern = {
	command = function(c) commands[c.id] = c.run end,
	on = function(name, callback) events[name] = callback end,
	route = {link = function(callback) events.link = callback end},
	chrome = {widget = function(_, def) events.render = def.render end, refresh = noop},
	sha256 = function(input) return string.format("%x", #tostring(input)) end,
	timer = noop, override = noop, now = function() return 100 end,
	css = function(name, css) sheets[name] = css end,
	plugin = {data = ""}, fs = {read = function() return {url = "", hostToken = "host"} end},
	json = {decode = identity, encode = identity},
	fetch = function(path, options, callback)
		if callback then callback({status = 200, body = {ok = true}}, cx) end
	end,
}
`

const widgetSetup=String.raw`
window_key = "win"
local me = {id = "me", pane = "1", windowKey = "win", generation = 7, provider = "codex", cwd = "/work", model = "gpt-5", state = "attached", activeCount = 0, waitingCount = 0, interruptedCount = 0, unreadCount = 0}
local function snapshot(workers, recent, recoverable)
	handle({type = "snapshot", bindings = {me}, attached = {me}, workers = workers or {}, recent = recent or {}, recoverable = recoverable}, cx)
end
`

const widgetChecks=String.raw`
local running = {id = "w-run", name = "Run", agent = "codex", status = "running", coordinatorId = "me", pane = "1", windowKey = "win", cwd = "/work", task = "Run task", summary = "Running task", elapsedMs = 1000, toolCount = 1, doing = "3/4 done", model = "gpt-5", modelLabel = "GPT-5"}
local queued = {id = "w-queue", name = "Queue", agent = "codex", status = "queued", coordinatorId = "me", pane = "1", windowKey = "win", cwd = "/work", task = "Queue task", summary = "Queued task", elapsedMs = 500, toolCount = 0, doing = "1/2", model = "gpt-5", modelLabel = "GPT-5"}
local waiting = {id = "w-wait", name = "Wait", agent = "codex", status = "running", waiting = true, coordinatorId = "me", pane = "1", windowKey = "win", cwd = "/work", task = "Wait task", summary = "Waiting for input", elapsedMs = 500, toolCount = 0, doing = "2/4", model = "gpt-5", modelLabel = "GPT-5"}
local failed = {id = "w-fail", name = "Fail", agent = "codex", status = "failed", coordinatorId = "me", pane = "1", windowKey = "win", cwd = "/work", task = "Fail task", summary = "Failed task", elapsedMs = 100, toolCount = 0, error = "Boom", model = "gpt-5", modelLabel = "GPT-5"}
local done = {id = "w-done", name = "Done", agent = "codex", status = "done", coordinatorId = "me", pane = "1", windowKey = "win", cwd = "/work", task = "Done task", elapsedMs = 100, toolCount = 0, summary = "Fine", model = "gpt-5", modelLabel = "GPT-5"}
local function row_by_label(rows, label)
	for _, row in ipairs(rows) do
		if row.label == label then return row end
	end
end
local function rule_for(css, content)
	local at = assert(string.find(css, 'content: "' .. content .. '"', 1, true), content)
	local tail = string.sub(css, at, assert(string.find(css, '}', at, true)))
	return tail
end
snapshot({running, queued, waiting}, {failed, done})
local rendered = events.render({pane = 1})
assert(rendered.text == "3 live" and rendered.tone == "warn", tostring(rendered.tone))
local card = rendered.card
local run = assert(row_by_label(card, "Run"))
assert(run.meter == 0.75 and run.tone == "live", tostring(run.tone))
local queue = assert(row_by_label(card, "Queue"))
assert(queue.meter == 0.5 and queue.tone == "accent", tostring(queue.tone))
local wait = assert(row_by_label(card, "Wait"))
assert(wait.meter == 0.5 and wait.tone == "warn", tostring(wait.tone))
local group
for _, row in ipairs(card) do
	if type(row.id) == "string" and string.sub(row.id, 1, 2) == "c:" then group = row end
end
assert(group and group.tone == "accent", tostring(group and group.tone))
local css = sheets["worker-card"]
assert(string.find(css, 'content: "Running"', 1, true))
assert(string.find(rule_for(css, "Running"), "var(--live-ink, var(--live))", 1, true))
assert(string.find(rule_for(css, "Queued"), "var(--t3)", 1, true))
assert(string.find(rule_for(css, "Waiting"), "var(--warn-ink)", 1, true))
assert(string.find(rule_for(css, "Current"), "var(--accent)", 1, true))
assert(string.find(css, '[data-tone="live"] .wgc-plugin-v', 1, true))
assert(string.find(css, '[data-tone="live"] .wgc-plugin-meter', 1, true))
assert(string.find(css, "--wgc-fill: var(--live)", 1, true))
local widgets_css = sheets["orch-widgets"]
assert(string.find(widgets_css, '[data-tone="live"]', 1, true))
assert(string.find(widgets_css, "--wg-fill: var(--live)", 1, true))
widget_tab = "recent"
snapshot({}, {failed, done})
card = events.render({pane = 1}).card
assert(row_by_label(card, "Fail").tone == nil and row_by_label(card, "Done").tone == nil)
css = sheets["worker-card"]
assert(string.find(rule_for(css, "Done"), "var(--ok-ink)", 1, true))
assert(string.find(rule_for(css, "Failed"), "var(--bad-ink)", 1, true))
widget_tab = "live"
snapshot({running}, {})
rendered = events.render({pane = 1})
assert(rendered.text == "1 live" and rendered.tone == "live", tostring(rendered.tone))
snapshot({}, {})
rendered = events.render({pane = 1})
assert(rendered.text == "Workers" and rendered.tone == "muted", tostring(rendered.tone))
local captured
cx.session.annotate = function(_, _, spec) captured = spec; return true end
local pin = {id = "wpin:w", kind = "worker", quote = "q", instruction = "Review", ranges = {{node = "n", from = 0, to = 1, of = "drawn"}}, surface = "chat", workerName = "Alice", workerId = "w"}
stamp_worker(cx, 1, pin, {row = {id = "w"}, worker = {id = "w", name = "Alice", status = "running", task = "Work task", summary = "Work"}})
assert(captured and captured.tone == "pending" and captured.look == "highlight", tostring(captured and captured.tone))
captured = nil
local waiting_pin = {id = "wpin:q", kind = "worker", quote = "q", instruction = "Review", ranges = {{node = "n", from = 0, to = 1, of = "drawn"}}, surface = "chat", workerName = "Alice", workerId = "w"}
stamp_worker(cx, 1, waiting_pin, {row = {id = "w"}, worker = {id = "w", name = "Alice", status = "running", waiting = true, task = "Wait task", summary = "Waiting for input"}})
assert(captured and captured.tone == "warning" and captured.look == "underline", tostring(captured and captured.tone))
`

async function run(parts:string[],name:string){
 const state=await LuauState.createAsync()
 try{
  await state.loadstring(parts.join('\n'),name,true)()
 }finally{state.destroy()}
}

test('workers panel switches tabs offline and preserves live timing, status tones and scoped actions',()=>run([
 panelHarness,
 'do',
 hostPlugin,
 'end',
 panelChecks,
],'worker-live-panel'))

test('worker widget renders running status, meter and badge live while retaining accent selections and other tones',()=>run([
 widgetHarness,
 windowPlugin,
 'return (function()',
 widgetSetup,
 widgetChecks,
 'end)()',
],'worker-live-widget'))
