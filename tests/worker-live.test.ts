import {test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {LuauState} from 'luau-web'

const hostPlugin=readFileSync(new URL('../plugin/host.luau',import.meta.url),'utf8')
const windowPlugin=readFileSync(new URL('../plugin/window.luau',import.meta.url),'utf8')

const panelHarness=String.raw`
local events, blocks, requests, timers, panes = {}, {}, {}, {}, {{pane = 7}}
local function noop() end
local ui = {}
local function node(kind, props, children)
	local out = {k = kind}
	if props and next(props) ~= nil then out.p = props end
	if children and #children > 0 then out.c = children end
	return out
end
ui.node = node
ui.span = function(t, s) return {t = t, s = s} end
ui.text = function(spans) return node('text', {spans = spans}) end
ui.col = function(children) return node('col', {gap = 'sm'}, children) end
ui.row = function(children) return node('row', {gap = 'sm'}, children) end
ui.rule = function(label) return node('rule', label and {label = label} or nil) end
ui.badge = function(t, tone) return node('badge', {text = t, tone = tone}) end
ui.button = function(text, props)
	local p = {}
	if props then for k, v in pairs(props) do p[k] = v end end
	p.text = text
	return node('button', p)
end
ui.stats = function(items) return node('stats', {items = items}) end
ui.card = function(head, children, props)
	local p = {}
	if props then for k, v in pairs(props) do p[k] = v end end
	p.head = head
	return node('card', p, children)
end
local tern = {
	runtime = {os = 'linux'}, plugin = {dir = '/plugins/orch', data = '/data'},
	on = function(name, fn) events[name] = fn end,
	getenv = function() return nil end,
	now = function() return 1000 end,
	log = {warn = noop},
	timer = function(ms, fn)
		local handle = {ms = ms, fn = fn, cancelled = false}
		handle.cancel = function(self) self.cancelled = true end
		table.insert(timers, handle)
		return handle
	end,
	process = {run = function() return true end},
	pane = {list = function() return panes end},
	fs = {exists = function() return false end, read = function() return nil end, mkdir = noop, write = noop, remove = noop},
	json = {decode = function(value) return value end, encode = function(value) return value end},
	ui = ui,
	fetch = function(url, opts, callback)
		table.insert(requests, {url = url, opts = opts})
		callback({status = 404, body = {error = 'not found'}})
	end,
	block = {define = function(id, def) blocks[id] = def end},
}
local function new_cx(pane)
	local cx = {pane = pane or 7, renders = 0, frames = {}, opened = {}}
	function cx:render() self.renders += 1 end
	function cx:frame(ops) table.insert(self.frames, ops) end
	function cx:open(target) table.insert(self.opened, target) end
	function cx:toast() end
	return cx
end
local function walk_nodes(root, out)
	out = out or {}
	if type(root) ~= 'table' then return out end
	if type(root.k) == 'string' then table.insert(out, root) end
	if type(root.c) == 'table' then
		for _, child in ipairs(root.c) do walk_nodes(child, out) end
	end
	return out
end
local function view_nodes(view)
	local out = {}
	if view and view.main then walk_nodes(view.main, out) end
	if view and view.dock then walk_nodes(view.dock, out) end
	return out
end
`

const panelChecks=String.raw`
local cx = new_cx()
local state = blocks.workers.init(cx)
local payload = {
	context = 'ctx', running = 1, done = 2, recent = {
		{id = 'w-done', name = 'Done', status = 'Done', agent = 'codex', model = 'gpt-5', modelLabel = 'GPT-5', project = 'work', detail = 'Finished work', elapsed = 5, tools = 1, actions = {}},
		{id = 'w-stopped', name = 'Stopped', status = 'Stopped', agent = 'codex', model = 'gpt-5', modelLabel = 'GPT-5', project = 'work', detail = 'Stopped work', elapsed = 5, tools = 1, actions = {}},
	},
	groups = {{
		id = 'g1', label = 'Coord', state = '', actions = {},
		workers = {
			{id = 'w-run', name = 'Runner', status = 'Running', agent = 'codex', model = 'gpt-5', modelLabel = 'GPT-5', project = 'work', detail = 'Running work', elapsed = 5, tools = 1, actions = {}},
			{id = 'w-queue', name = 'Queued', status = 'Queued', agent = 'codex', model = 'gpt-5', modelLabel = 'GPT-5', project = 'work', detail = 'Queued work', elapsed = 5, tools = 1, actions = {}},
			{id = 'w-wait', name = 'Waiting', status = 'Waiting', agent = 'codex', model = 'gpt-5', modelLabel = 'GPT-5', project = 'work', detail = 'Waiting for input', elapsed = 5, tools = 1, actions = {}},
			{id = 'w-fail', name = 'Failed', status = 'Failed', agent = 'codex', model = 'gpt-5', modelLabel = 'GPT-5', project = 'work', detail = 'Failed work', elapsed = 5, tools = 1, actions = {}},
		},
	}},
}
blocks.workers.event(state, {ev = 'action', id = 'main', act = 'workers_snapshot', value = payload}, cx)
local view = blocks.workers.view(state, cx)
local stats
for _, item in ipairs(view_nodes(view)) do
	if item.k == 'stats' then stats = item end
end
assert(stats, 'missing stats')
local totals = {}
for _, item in ipairs(stats.p.items) do totals[item.label] = item end
assert(totals.Running.value == '1' and totals.Running.tone == 'pending', tostring(totals.Running.tone))
assert(totals.Done.tone == nil)
local function agent(name)
	for _, item in ipairs(view_nodes(view)) do
		if item.k == 'agent' and item.p.name == name then return item end
	end
end
local run = assert(agent('Runner'))
assert(run.p.status == 'running' and run.p.badges[1].tone == 'pending', tostring(run.p.badges[1].tone))
local queued = assert(agent('Queued'))
assert(queued.p.status == 'pending' and queued.p.badges[1].tone == 'muted', tostring(queued.p.badges[1].tone))
local waiting = assert(agent('Waiting'))
assert(waiting.p.status == 'pending' and waiting.p.badges[1].tone == 'warning', tostring(waiting.p.badges[1].tone))
assert(run.p.badges[1].tone ~= waiting.p.badges[1].tone)
local failed = assert(agent('Failed'))
assert(failed.p.status == 'failed' and failed.p.badges[1].tone == 'error', tostring(failed.p.badges[1].tone))
blocks.workers.event(state, {ev = 'select', id = 'main.tabs', item = 'history'}, cx)
view = blocks.workers.view(state, cx)
local done = assert(agent('Done'))
assert(done.p.status == 'done' and done.p.badges[1].tone == 'success', tostring(done.p.badges[1].tone))
local stopped = assert(agent('Stopped'))
assert(stopped.p.status == 'aborted' and stopped.p.badges[1].tone == 'muted', tostring(stopped.p.badges[1].tone))
`

const widgetHarness=String.raw`
local function noop() end
local function identity(value) return value end
local commands, events, notes, requests = {}, {}, {}, {}
local sheets, css_calls, refreshes = {}, {}, 0
local pane_notes = {[1] = notes, [2] = {}}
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
			pane_notes[pane][spec.id] = spec
			return true
		end,
		unannotate = function(_, pane, id)
			if id then pane_notes[pane][id] = nil else table.clear(pane_notes[pane]) end
			return true
		end,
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
	chrome = {widget = function(_, def) events.render = def.render end, refresh = function() refreshes += 1 end},
	sha256 = function(input) return string.format("%x", #tostring(input)) end,
	timer = noop, override = noop, now = function() return 100 end,
	css = function(name, css)
		css_calls[name] = (css_calls[name] or 0) + 1
		sheets[name] = css
	end,
	plugin = {data = ""}, fs = {read = function() return {url = "", hostToken = "host"} end},
	json = {decode = identity, encode = identity},
	fetch = function(path, options, callback)
		requests[path] = options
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

test('workers panel renders running status and total in live ink while keeping other state tones',()=>run([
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
