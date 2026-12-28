import {test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {LuauState} from 'luau-web'

const plugin = readFileSync(new URL('../plugin/host.luau', import.meta.url), 'utf8')

const harness = String.raw`
local events, blocks, requests, timers, panes = {}, {}, {}, {}, {{pane = 7}}
local broker_json = nil
local respond = function() return {status = 404, body = '{"error":"not found"}'} end
local function noop() end

local json = {}
local function json_escape(s)
	return '"' .. string.gsub(s, '[%z\1-\31\\"]', function(c)
		if c == '"' or c == '\\' then return '\\' .. c end
		if c == '\n' then return '\\n' end
		if c == '\r' then return '\\r' end
		if c == '\t' then return '\\t' end
		return string.format('\\u%04x', string.byte(c))
	end) .. '"'
end
local function json_encode(v)
	local t = type(v)
	if t == 'nil' then return 'null'
	elseif t == 'boolean' then return v and 'true' or 'false'
	elseif t == 'number' then
		if v ~= v or v == math.huge or v == -math.huge then return 'null' end
		return string.format('%.14g', v)
	elseif t == 'string' then return json_escape(v)
	elseif t == 'table' then
		if #v > 0 then
			local parts = {}
			for i = 1, #v do parts[i] = json_encode(v[i]) end
			return '[' .. table.concat(parts, ',') .. ']'
		end
		local parts = {}
		for k, val in pairs(v) do
			if type(k) == 'string' then table.insert(parts, json_escape(k) .. ':' .. json_encode(val)) end
		end
		return '{' .. table.concat(parts, ',') .. '}'
	end
	return 'null'
end
json.encode = json_encode
json.decode = function(text)
	local pos = 1
	local parse_value
	local function skip()
		while true do
			local c = string.sub(text, pos, pos)
			if c == ' ' or c == '\n' or c == '\r' or c == '\t' then pos += 1 else break end
		end
	end
	local function parse_string()
		pos += 1
		local out = {}
		while true do
			local c = string.sub(text, pos, pos)
			if c == '"' then
				pos += 1
				break
			end
			if c == '\\' then
				pos += 1
				local e = string.sub(text, pos, pos)
				if e == 'n' then table.insert(out, '\n')
				elseif e == 'r' then table.insert(out, '\r')
				elseif e == 't' then table.insert(out, '\t')
				elseif e == 'b' then table.insert(out, '\b')
				elseif e == 'f' then table.insert(out, '\f')
				elseif e == 'u' then
					local code = tonumber(string.sub(text, pos + 1, pos + 4), 16) or 0
					pos += 4
					if utf8 and utf8.char then table.insert(out, utf8.char(code)) end
				else
					table.insert(out, e)
				end
				pos += 1
			else
				table.insert(out, c)
				pos += 1
			end
		end
		return table.concat(out)
	end
	local function parse_number()
		local start = pos
		while true do
			local c = string.sub(text, pos, pos)
			if c ~= '' and string.find(c, '[%d%.%+%-eE]') then pos += 1 else break end
		end
		return tonumber(string.sub(text, start, pos - 1))
	end
	parse_value = function()
		skip()
		local c = string.sub(text, pos, pos)
		if c == '{' then
			pos += 1
			local obj = {}
			skip()
			if string.sub(text, pos, pos) == '}' then
				pos += 1
				return obj
			end
			while true do
				skip()
				local key = parse_string()
				skip()
				pos += 1
				obj[key] = parse_value()
				skip()
				local d = string.sub(text, pos, pos)
				pos += 1
				if d == '}' then break end
			end
			return obj
		elseif c == '[' then
			pos += 1
			local arr = {}
			skip()
			if string.sub(text, pos, pos) == ']' then
				pos += 1
				return arr
			end
			while true do
				table.insert(arr, parse_value())
				skip()
				local d = string.sub(text, pos, pos)
				pos += 1
				if d == ']' then break end
			end
			return arr
		elseif c == '"' then
			return parse_string()
		elseif c == 't' then
			pos += 4
			return true
		elseif c == 'f' then
			pos += 5
			return false
		elseif c == 'n' then
			pos += 4
			return nil
		end
		return parse_number()
	end
	return parse_value()
end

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
	fs = {
		exists = function() return false end,
		read = function(path)
			if path == '/data/broker.json' then return broker_json end
			return ''
		end,
		mkdir = noop, write = noop, remove = noop,
	},
	json = json,
	ui = ui,
	fetch = function(url, opts, callback)
		local path = string.match(url, '^https?://[^/]+(.*)$') or url
		local body = opts.body and json.decode(opts.body) or nil
		table.insert(requests, {method = opts.method or 'GET', path = path, body = body, headers = opts.headers, timeout_ms = opts.timeout_ms})
		local result = respond(opts.method or 'GET', path, body)
		callback({status = result.status, body = result.body, error = result.error})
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
local function span_text(value)
	if type(value) == 'string' then return value end
	if type(value) ~= 'table' then return '' end
	if type(value.t) == 'string' then return value.t end
	local parts = {}
	for _, item in ipairs(value) do table.insert(parts, span_text(item)) end
	return table.concat(parts)
end
local function view_text(view)
	local parts = {}
	for _, item in ipairs(view_nodes(view)) do
		if item.k == 'text' then
			table.insert(parts, span_text(item.p and item.p.spans))
		elseif item.k == 'button' then
			table.insert(parts, item.p and item.p.text or '')
		elseif item.k == 'badge' then
			table.insert(parts, item.p and item.p.text or '')
		elseif item.k == 'empty' then
			table.insert(parts, tostring(item.p and item.p.title or '') .. ' ' .. tostring(item.p and item.p.text or ''))
		elseif item.k == 'input' or item.k == 'editor' then
			table.insert(parts, item.p and item.p.text or '')
		elseif item.k == 'agent' then
			table.insert(parts, tostring(item.p and item.p.name or ''))
		elseif item.k == 'card' then
			table.insert(parts, span_text(item.p and item.p.head))
			table.insert(parts, span_text(item.p and item.p.meta))
		end
	end
	return table.concat(parts, '\n')
end
local function find_nodes(view, pred)
	local out = {}
	for _, item in ipairs(view_nodes(view)) do
		if pred(item) then table.insert(out, item) end
	end
	return out
end
local function by_key(view, key)
	for _, item in ipairs(view_nodes(view)) do
		if item.p and item.p.key == key then return item end
	end
	return nil
end
local function split_click(click)
	local act, value = string.match(click or '', '^([^=]*)=(.*)$')
	if not act then return click, nil end
	return act, value
end
local function find_button(view, label, value_part)
	for _, item in ipairs(view_nodes(view)) do
		if item.k == 'button' and item.p and item.p.text == label then
			local click = item.p.actions and item.p.actions.click
			if click then
				local _, value = split_click(click)
				if not value_part or value == value_part or (value and string.find(value, value_part, 1, true)) then return item end
			end
		end
	end
	return nil
end
local function press(state, cx, view, label, value_part)
	local item = find_button(view, label, value_part)
	assert(item, 'missing button: ' .. label .. (value_part and (' for ' .. value_part) or ''))
	local act, value = split_click(item.p.actions.click)
	blocks.workers.event(state, {ev = 'action', act = act, value = value}, cx)
end
local function select_tab(state, cx, id)
	blocks.workers.event(state, {ev = 'select', id = 'main.tabs', item = id}, cx)
end
local function change(state, cx, id, value)
	blocks.workers.event(state, {ev = 'change', id = id, value = value}, cx)
end
local function focus(state, cx, id)
	blocks.workers.event(state, {ev = 'focus', id = id}, cx)
end
local function key(state, cx, name, text, extra)
	local event = {name = name, text = text}
	if extra then for k, v in pairs(extra) do event[k] = v end end
	return blocks.workers.key(state, event, cx)
end
local function type_text(state, cx, text)
	for i = 1, #text do
		local ch = string.sub(text, i, i)
		key(state, cx, ch, ch)
	end
end
local function reply(status, body)
	return {status = status, body = json.encode(body)}
end
local function pair(first, second)
	return tostring(first) .. string.char(31) .. tostring(second)
end
local function decision(id, rule, message, evidence, action, extra)
	local out = {
		id = id, rule = rule, message = message, evidence = evidence,
		coordinatorId = 'coord', revision = 1, generation = 1, at = 1700000000000,
		model = 'rules', action = action or 'queued',
		usage = {calls = 1, tokens = 100, cost = 0.001, latencyMs = 50},
	}
	if extra then for k, v in pairs(extra) do out[k] = v end end
	return out
end
local function session(coord, extra)
	local out = {
		coordinatorId = coord, generation = 1, pane = '1', provider = 'claude', workers = {},
		state = 'off', coverage = 'ACP permission-only',
		usage = {calls = 0, tokens = 0, cost = 0, latencyMs = 0}, history = {},
	}
	if extra then for k, v in pairs(extra) do out[k] = v end end
	return out
end
broker_json = json.encode({url = 'http://127.0.0.1:4321', hostToken = 'host-secret', token = 'worker-secret'})
`

async function run(checks: string) {
	const state = await LuauState.createAsync()
	try {
		await state.loadstring([harness, 'do', plugin, 'end', checks].join('\n'), 'monitor-panel', true)()
	} finally {
		state.destroy()
	}
}

test('monitor tab loads host-side sessions without desktop snapshots', () => run(String.raw`
local cx = new_cx()
local state = blocks.workers.init(cx)
assert(state.tab == 1 and state.monitor and not state.monitor.loaded)
local sessions = {
	session('coord-workerless', {
		generation = 3, pane = '12', provider = 'claude', state = 'off', coverage = 'ACP permission-only',
		usage = {calls = 2, tokens = 1200, cost = 0.0034, latencyMs = 420},
	}),
	session('coord-detached', {
		generation = 7, pane = '9', provider = 'codex', state = 'paused', coverage = 'native omp tool_call',
		config = {scope = 'session', mode = 'advise', cadence = 'checkpoints', backend = 'local', model = 'rules'},
		workers = {{id = 'w1', name = 'Alice'}},
		usage = {calls = 5, tokens = 3200, latencyMs = 1500},
		calibration = {
			events = 6,
			baseline = {events = 4, outcomes = {completionRate = 0.5}, falsePositives = {rate = 0.25}},
			active = {advise = {events = 2}, steer = {events = 0}, enforce = {events = 0}},
			comparison = {
				baseline = 'observe',
				baselineLabel = 'Observe (monitored, no intervention); Off runs are not collected',
				advise = {completionRate = 0.25, falsePositiveRate = -0.25, calls = 2, tokens = 400, cost = 0.002, averageLatencyMs = 120},
				steer = {completionRate = 0, falsePositiveRate = 0, calls = 0, tokens = 0, cost = 0, averageLatencyMs = 0},
				enforce = {},
			},
		},
		history = {
			decision('d1', 'test-tampering', 'Tests were edited instead of fixed', 'pytest -k', 'pending', {coordinatorId = 'coord-detached', workerId = 'w1', model = 'rules', generation = 7}),
			decision('d2', 'drift', 'Unrelated refactor', 'src/a.ts', 'dismissed', {coordinatorId = 'coord-detached', model = 'gpt-5', generation = 7}),
		},
	}),
}
respond = function(method, path)
	if method == 'GET' and path == '/api/monitor?offset=0' then return reply(200, {sessions = sessions}) end
	return reply(404, {error = 'unexpected ' .. method .. ' ' .. path})
end
select_tab(state, cx, 'monitor')
assert(#requests == 1 and requests[1].method == 'GET' and requests[1].path == '/api/monitor?offset=0')
assert(requests[1].headers.authorization == 'Bearer host-secret')
assert(state.data == nil)
local view = blocks.workers.view(state, cx)
local text = view_text(view)
assert(string.find(text, 'coord%-workerless'), text)
assert(string.find(text, 'coord%-detached'), text)
assert(string.find(text, 'ACP permission%-only'))
assert(string.find(text, 'native omp tool_call'))
assert(string.find(text, 'No workers attached'))
assert(string.find(text, 'Workers: Alice'))
assert(string.find(text, '2 calls'))
assert(string.find(text, '1%.2k tokens'))
assert(string.find(text, '%$0%.0034'))
assert(string.find(text, '420ms'))
assert(string.find(text, '5 calls'))
assert(string.find(text, '3%.2k tokens'))
assert(string.find(text, 'cost n/a'))
assert(string.find(text, '1%.5s'))
assert(string.find(text, 'Off'))
assert(string.find(text, 'Paused'))
assert(string.find(text, 'Config session') and string.find(text, 'advise') and string.find(text, 'checkpoints') and string.find(text, 'local') and string.find(text, 'rules'))
assert(string.find(text, 'Tests were edited instead of fixed'))
assert(string.find(text, 'pytest %-k'))
assert(string.find(text, 'gpt%-5'))
assert(string.find(text, 'Dismissed'))
assert(string.find(text, 'Observe %(monitored, no intervention%)'))
assert(string.find(text, '4 events') and string.find(text, '50%% completion') and string.find(text, '25%% Dismissed or overridden'))
assert(string.find(text, 'Observe vs interventions'))
assert(string.find(text, 'advise vs Observe'))
assert(string.find(text, 'dismissed or overridden'))
assert(not string.find(text, 'false positives'))
assert(string.find(text, '%+25%%'))
assert(string.find(text, '%-25%%'))
assert(string.find(text, '%$0%.0020'))
assert(find_button(view, 'Enable Monitor', 'coord-workerless'))
assert(find_button(view, 'Configure', 'coord-workerless'))
assert(find_button(view, 'Resume', 'coord-detached'))
assert(not find_button(view, 'Review', 'coord-detached'))
assert(find_button(view, 'Disable', 'coord-detached'))
assert(find_button(view, 'Dismiss', pair('coord-detached', 'd1')))
assert(find_button(view, 'Edit & send', pair('coord-detached', 'd1')))
assert(not find_button(view, 'Dismiss', pair('coord-detached', 'd2')))
assert(not find_button(view, 'Edit & send', pair('coord-detached', 'd2')))
local tabs = by_key(view, 'tabs')
assert(tabs and tabs.p.items[3].id == 'monitor' and tabs.p.items[3].badge == nil and tabs.p.active == 'monitor')
local snapshot = json.encode({running = 1, done = 0, recent = {}, context = 'ctx', groups = {{
	id = 'g1', label = 'Claude', state = '', actions = {},
	workers = {{id = 'w1', name = 'Alice', status = 'Running', agent = 'claude', elapsed = 5, tools = 1, actions = {}}},
}}})
blocks.workers.event(state, {ev = 'action', id = 'main', act = 'workers_snapshot', value = snapshot}, cx)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'coord%-workerless'))
assert(by_key(view, 'tabs').p.items[3].badge == '2')
select_tab(state, cx, 'all')
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Alice'))
assert(not string.find(view_text(view), 'coord%-workerless'))
`))

test('pause, resume, review and disable post scoped actions with generation', () => run(String.raw`
local cx = new_cx()
local state = blocks.workers.init(cx)
local posts = {}
local base = session('coord-a', {
	generation = 4, pane = '3', provider = 'codex', state = 'active', coverage = 'native omp tool_call',
	config = {scope = 'session', mode = 'advise', cadence = 'checkpoints', backend = 'local', model = 'rules'},
})
local current = base
respond = function(method, path, body)
	if method == 'GET' and string.sub(path, 1, 13) == '/api/monitor?' then return reply(200, {sessions = {current}}) end
	if method == 'POST' and path == '/api/monitor' then
		table.insert(posts, body)
		if body.action == 'pause' then current = session('coord-a', {generation = 4, state = 'paused', config = base.config}) end
		if body.action == 'resume' then current = session('coord-a', {generation = 4, state = 'active', config = base.config}) end
		if body.action == 'disable' then current = session('coord-a', {generation = 4, state = 'off'}) end
		return reply(200, current)
	end
	return reply(404, {error = 'unexpected'})
end
select_tab(state, cx, 'monitor')
local view = blocks.workers.view(state, cx)
press(state, cx, view, 'Pause', 'coord-a')
assert(#posts == 1 and posts[1].action == 'pause' and posts[1].coordinatorId == 'coord-a' and posts[1].generation == 4)
assert(posts[1].config == nil and posts[1].id == nil and posts[1].text == nil and posts[1].confirmed == nil)
assert(requests[#requests].timeout_ms == 15000)
assert(requests[#requests].headers.authorization == 'Bearer host-secret')
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Paused') and find_button(view, 'Resume', 'coord-a'))
assert(not find_button(view, 'Review', 'coord-a'))
press(state, cx, view, 'Resume', 'coord-a')
assert(posts[2].action == 'resume' and posts[2].coordinatorId == 'coord-a' and posts[2].generation == 4)
view = blocks.workers.view(state, cx)
assert(find_button(view, 'Pause', 'coord-a'))
press(state, cx, view, 'Review', 'coord-a')
assert(posts[3].action == 'review' and posts[3].coordinatorId == 'coord-a' and posts[3].generation == 4)
assert(requests[#requests].timeout_ms == 130000)
press(state, cx, view, 'Disable', 'coord-a')
assert(posts[4].action == 'disable' and posts[4].coordinatorId == 'coord-a' and posts[4].generation == 4)
assert(requests[#requests].timeout_ms == 15000)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Off') and find_button(view, 'Enable Monitor', 'coord-a'))
`))

test('pending edit & send, stale revalidation, final actions and blocked override', () => run(String.raw`
local cx = new_cx()
local state = blocks.workers.init(cx)
local posts = {}
local function snap(d1, d2, gen)
	local g = gen or 9
	return session('coord-a', {
		generation = g, pane = '4', provider = 'claude', state = 'active',
		config = {scope = 'session', mode = 'advise', cadence = 'checkpoints', backend = 'local', model = 'rules'},
		workers = {{id = 'w1', name = 'Alice'}},
		history = {
			decision('d1', 'test-tampering', 'Do not edit tests', 'pytest', d1 or 'pending', {coordinatorId = 'coord-a', workerId = 'w1', generation = g}),
			decision('d2', 'benchmark-mismatch', 'Fix the benchmark', 'bench', d2 or 'pending', {coordinatorId = 'coord-a', generation = g}),
		},
	})
end
local current = snap()
respond = function(method, path, body)
	if method == 'GET' and string.sub(path, 1, 13) == '/api/monitor?' then return reply(200, {sessions = {current}}) end
	if method == 'POST' and path == '/api/monitor' then
		table.insert(posts, body)
		if body.action == 'dismiss' then current = snap('dismissed', nil) end
		if body.action == 'send' then current = snap('dismissed', 'sent') end
		if body.action == 'override' then
			current = session('coord-a', {
				generation = 10, pane = '4', provider = 'claude', state = 'active',
				config = {scope = 'session', mode = 'enforce', cadence = 'checkpoints', backend = 'local', model = 'rules'},
				workers = {{id = 'w1', name = 'Alice'}},
				history = {decision('d3', 'conflicting-edits', 'Worker edited a shared file', 'src/shared.ts', 'overridden', {coordinatorId = 'coord-a', workerId = 'w1', generation = 10})},
			})
		end
		return reply(200, current)
	end
	return reply(404, {error = 'unexpected'})
end
select_tab(state, cx, 'monitor')
local view = blocks.workers.view(state, cx)
press(state, cx, view, 'Dismiss', pair('coord-a', 'd1'))
assert(#posts == 1 and posts[1].action == 'dismiss' and posts[1].coordinatorId == 'coord-a' and posts[1].generation == 9 and posts[1].id == 'd1')
assert(posts[1].text == nil and posts[1].confirmed == nil)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Dismissed'))
assert(not find_button(view, 'Dismiss', pair('coord-a', 'd1')))
assert(not find_button(view, 'Edit & send', pair('coord-a', 'd1')))
press(state, cx, view, 'Edit & send', pair('coord-a', 'd2'))
view = blocks.workers.view(state, cx)
local editor = by_key(view, 'mon-send-text')
assert(editor and editor.k == 'editor' and editor.p.text == 'Fix the benchmark' and editor.p.cursor == 17)
type_text(state, cx, ' now')
view = blocks.workers.view(state, cx)
editor = by_key(view, 'mon-send-text')
assert(editor.p.text == 'Fix the benchmark now' and editor.p.cursor == 21)
assert(key(state, cx, 'tab', nil) == true and state.tab == 3)
press(state, cx, view, 'Send', nil)
assert(#posts == 1)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Send to session%?'))
assert(find_button(view, 'Confirm send', nil))
press(state, cx, view, 'Confirm send', nil)
assert(#posts == 2 and posts[2].action == 'send' and posts[2].coordinatorId == 'coord-a' and posts[2].generation == 9 and posts[2].id == 'd2')
assert(posts[2].text == 'Fix the benchmark now' and posts[2].confirmed == true)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Sent'))
assert(not find_button(view, 'Dismiss', pair('coord-a', 'd2')))
assert(not find_button(view, 'Edit & send', pair('coord-a', 'd2')))
current = snap('dismissed', 'pending')
press(state, cx, view, 'Refresh', nil)
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Edit & send', pair('coord-a', 'd2'))
current = snap('dismissed', 'pending', 10)
press(state, cx, view, 'Refresh', nil)
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Send', nil)
assert(#posts == 2)
assert(string.find(view_text(blocks.workers.view(state, cx)), 'stale'))
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Edit & send', pair('coord-a', 'd2'))
for _ = 1, 17 do key(state, cx, 'backspace', nil) end
view = blocks.workers.view(state, cx)
assert(by_key(view, 'mon-send-text').p.text == '')
press(state, cx, view, 'Send', nil)
assert(#posts == 2)
assert(string.find(view_text(blocks.workers.view(state, cx)), 'Message is empty'))
assert(key(state, cx, 'escape', nil) == true)
view = blocks.workers.view(state, cx)
assert(by_key(view, 'mon-send-text') == nil)
current = session('coord-a', {
	generation = 10, pane = '4', provider = 'claude', state = 'active',
	config = {scope = 'session', mode = 'enforce', cadence = 'checkpoints', backend = 'local', model = 'rules'},
	workers = {{id = 'w1', name = 'Alice'}},
	history = {
		decision('d3', 'conflicting-edits', 'Worker edited a shared file', 'src/shared.ts', 'blocked', {coordinatorId = 'coord-a', workerId = 'w1', generation = 10}),
		decision('d4', 'drift', 'Discarded advice', 'ev', 'discarded', {coordinatorId = 'coord-a', generation = 10}),
		decision('d5', 'drift', 'Observed only', 'ev', 'observed', {coordinatorId = 'coord-a', generation = 10}),
		decision('d6', 'drift', 'Older pending', 'ev', 'pending', {coordinatorId = 'coord-a', generation = 9}),
	},
})
press(state, cx, blocks.workers.view(state, cx), 'Refresh', nil)
view = blocks.workers.view(state, cx)
assert(find_button(view, 'Override', pair('coord-a', 'd3')))
assert(not find_button(view, 'Dismiss', pair('coord-a', 'd3')))
assert(not find_button(view, 'Edit & send', pair('coord-a', 'd3')))
for _, id in ipairs({'d4', 'd5', 'd6'}) do
	assert(not find_button(view, 'Dismiss', pair('coord-a', id)))
	assert(not find_button(view, 'Edit & send', pair('coord-a', id)))
	assert(not find_button(view, 'Override', pair('coord-a', id)))
end
press(state, cx, view, 'Override', pair('coord-a', 'd3'))
assert(#posts == 2)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Override block for worker w1%?'))
press(state, cx, view, 'Confirm override', nil)
assert(#posts == 3 and posts[3].action == 'override' and posts[3].coordinatorId == 'coord-a' and posts[3].generation == 10 and posts[3].id == 'd3')
assert(posts[3].text == 'Worker edited a shared file' and posts[3].confirmed == true)
view = blocks.workers.view(state, cx)
assert(not find_button(view, 'Override', pair('coord-a', 'd3')))
assert(not find_button(view, 'Dismiss', pair('coord-a', 'd3')))
`))

test('configuration enables recommended local rules explicitly and validates drafts', () => run(String.raw`
local cx = new_cx()
local state = blocks.workers.init(cx)
local posts = {}
local current = session('coord-cfg', {generation = 2, pane = '6', provider = 'omp', state = 'off'})
local reject = nil
respond = function(method, path, body)
	if method == 'GET' and string.sub(path, 1, 13) == '/api/monitor?' then return reply(200, {sessions = {current}}) end
	if method == 'POST' and path == '/api/monitor' then
		table.insert(posts, body)
		if reject then
			local message = reject
			reject = nil
			return reply(400, {error = message})
		end
		if body.action == 'configure' then
			current = session('coord-cfg', {generation = 2, pane = '6', provider = 'omp', state = 'active', config = body.config})
		end
		return reply(200, current)
	end
	return reply(404, {error = 'unexpected'})
end
select_tab(state, cx, 'monitor')
local view = blocks.workers.view(state, cx)
press(state, cx, view, 'Enable Monitor', 'coord-cfg')
assert(#posts == 0)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Enable Monitor'))
assert(by_key(view, 'mon-cfg-scope').p.value == 'session')
assert(by_key(view, 'mon-cfg-mode').p.value == 'advise')
assert(by_key(view, 'mon-cfg-cadence').p.value == 'checkpoints')
assert(by_key(view, 'mon-cfg-backend').p.value == 'local')
assert(by_key(view, 'mon-field-model').p.text == 'rules')
assert(string.find(view_text(view), "Local backend requires model 'rules'"))
local switches = find_nodes(view, function(item) return item.k == 'switch' end)
assert(#switches == 6)
for _, item in ipairs(switches) do assert(item.p.on == true) end
assert(key(state, cx, 'tab', nil) == true and state.tab == 3)
assert(key(state, cx, 'escape', nil) == true)
view = blocks.workers.view(state, cx)
assert(by_key(view, 'mon-config-editor') == nil)
press(state, cx, view, 'Enable Monitor', 'coord-cfg')
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Save', nil)
assert(#posts == 1)
local config = posts[1].config
assert(posts[1].action == 'configure' and posts[1].coordinatorId == 'coord-cfg' and posts[1].generation == 2)
assert(config.scope == 'session' and config.mode == 'advise' and config.cadence == 'checkpoints' and config.backend == 'local' and config.model == 'rules')
assert(config.rules == nil and config.maxCalls == nil and config.endpoint == nil)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Active'))
assert(string.find(view_text(view), 'Config session') and string.find(view_text(view), 'advise') and string.find(view_text(view), 'checkpoints') and string.find(view_text(view), 'local') and string.find(view_text(view), 'rules'))
assert(find_button(view, 'Pause', 'coord-cfg'))
press(state, cx, view, 'Configure', 'coord-cfg')
view = blocks.workers.view(state, cx)
change(state, cx, 'main.monitor.0.mon-session-coord-cfg.mon-config-editor.1.selects.1.mon-cfg-mode', 'enforce')
change(state, cx, 'main.monitor.0.mon-session-coord-cfg.mon-config-editor.5.rules.1.rule-row.3.mon-rule-retries', false)
focus(state, cx, 'main.monitor.0.mon-session-coord-cfg.mon-config-editor.3.limits.0.field-maxCalls.mon-field-maxCalls')
type_text(state, cx, '10')
view = blocks.workers.view(state, cx)
assert(by_key(view, 'mon-cfg-mode').p.value == 'enforce')
assert(by_key(view, 'mon-field-maxCalls').p.text == '10')
change(state, cx, 'main.monitor.0.mon-session-coord-cfg.mon-config-editor.1.selects.3.mon-cfg-backend', 'http')
view = blocks.workers.view(state, cx)
assert(by_key(view, 'mon-field-model').p.text == 'rules')
press(state, cx, view, 'Save', nil)
assert(#posts == 1)
assert(string.find(view_text(blocks.workers.view(state, cx)), 'Endpoint URL is required for HTTP backend'))
focus(state, cx, 'main.monitor.0.mon-session-coord-cfg.mon-config-editor.4.field-endpoint.mon-field-endpoint')
type_text(state, cx, 'https://example.test/v1/chat/completions')
press(state, cx, blocks.workers.view(state, cx), 'Save', nil)
assert(#posts == 1)
assert(string.find(view_text(blocks.workers.view(state, cx)), 'Confirm redacted data forwarding'))
view = blocks.workers.view(state, cx)
local disclose = by_key(view, 'mon-cfg-disclose')
assert(disclose and disclose.k == 'switch' and disclose.p.on == false)
assert(string.find(disclose.p.label, 'https://example.test/v1/chat/completions'))
change(state, cx, 'main.monitor.0.mon-session-coord-cfg.mon-config-editor.5.mon-cfg-disclose', true)
view = blocks.workers.view(state, cx)
assert(by_key(view, 'mon-cfg-disclose').p.on == true)
focus(state, cx, 'main.monitor.0.mon-session-coord-cfg.mon-config-editor.4.field-endpoint.mon-field-endpoint')
type_text(state, cx, 'x')
view = blocks.workers.view(state, cx)
assert(by_key(view, 'mon-cfg-disclose').p.on == false)
key(state, cx, 'backspace', nil)
change(state, cx, 'main.monitor.0.mon-session-coord-cfg.mon-config-editor.5.mon-cfg-disclose', true)
press(state, cx, blocks.workers.view(state, cx), 'Save', nil)
assert(#posts == 2)
local second = posts[2].config
assert(second.backend == 'http' and second.endpoint == 'https://example.test/v1/chat/completions' and second.mode == 'enforce' and second.maxCalls == 10)
assert(second.rules and #second.rules == 5 and not table.find(second.rules, 'retries'))
current = session('coord-cfg', {
	generation = 2, pane = '6', provider = 'omp', state = 'active',
	config = {scope = 'session', mode = 'advise', cadence = 'checkpoints', backend = 'local', model = 'rules'},
})
press(state, cx, blocks.workers.view(state, cx), 'Refresh', nil)
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Configure', 'coord-cfg')
view = blocks.workers.view(state, cx)
change(state, cx, 'main.monitor.0.mon-session-coord-cfg.mon-config-editor.1.selects.3.mon-cfg-backend', 'acp')
view = blocks.workers.view(state, cx)
local acp_switch = by_key(view, 'mon-cfg-disclose')
assert(acp_switch and acp_switch.p.on == false and string.find(acp_switch.p.label, 'selected agent'))
focus(state, cx, 'main.monitor.0.mon-session-coord-cfg.mon-config-editor.3.field-agent.mon-field-agent')
type_text(state, cx, 'claude')
press(state, cx, blocks.workers.view(state, cx), 'Save', nil)
assert(#posts == 2)
assert(string.find(view_text(blocks.workers.view(state, cx)), 'Confirm redacted data forwarding to claude'))
change(state, cx, 'main.monitor.0.mon-session-coord-cfg.mon-config-editor.5.mon-cfg-disclose', true)
press(state, cx, blocks.workers.view(state, cx), 'Save', nil)
assert(#posts == 3 and posts[3].config.backend == 'acp' and posts[3].config.agent == 'claude')
assert(posts[3].config.maxTokens == nil and posts[3].config.maxCost == nil)
current = session('coord-cfg', {
	generation = 2, pane = '6', provider = 'omp', state = 'error',
	config = {scope = 'session', mode = 'advise', cadence = 'checkpoints', backend = 'local', model = 'gpt-4'},
})
press(state, cx, blocks.workers.view(state, cx), 'Refresh', nil)
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Configure', 'coord-cfg')
view = blocks.workers.view(state, cx)
assert(by_key(view, 'mon-field-model').p.text == 'gpt-4')
reject = "model must be 'rules' for local backend"
press(state, cx, view, 'Save', nil)
assert(#posts == 4 and posts[4].config.model == 'gpt-4' and posts[4].config.backend == 'local')
assert(string.find(view_text(blocks.workers.view(state, cx)), "model must be 'rules' for local backend"))
`))

test('delivery outcomes and partial usage flags are shown explicitly', () => run(String.raw`
local cx = new_cx()
local state = blocks.workers.init(cx)
local posts = {}
local function make(action, delivery)
	local s = session('coord-o', {
		generation = 2, pane = '5', provider = 'omp', state = 'active',
		config = {scope = 'session', mode = 'steer', cadence = 'checkpoints', backend = 'local', model = 'rules'},
		usage = {calls = 2, tokens = 1200, cost = 0.0034, tokensUnknown = true, costUnknown = true, latencyMs = 420},
		history = {
			decision('q1', 'drift', 'Queued advice', 'ev', 'queued', {coordinatorId = 'coord-o', generation = 2}),
			decision('i1', 'drift', 'Injected advice', 'ev', 'injected', {coordinatorId = 'coord-o', generation = 2}),
			decision('x1', 'drift', 'Interrupted advice', 'ev', 'interrupted', {coordinatorId = 'coord-o', generation = 2}),
			decision('u1', 'drift', 'Unavailable advice', 'ev', 'unavailable', {coordinatorId = 'coord-o', generation = 2}),
			decision('o1', 'drift', 'Observed only', 'ev', 'observed', {coordinatorId = 'coord-o', generation = 2}),
			decision('v1', 'drift', 'Overridden finding', 'ev', 'overridden', {coordinatorId = 'coord-o', generation = 2}),
			decision('p1', 'drift', 'Pending advice', 'ev', action or 'pending', {coordinatorId = 'coord-o', generation = 2}),
		},
	})
	if delivery then s.delivery = delivery end
	return s
end
local partial = session('coord-u', {
	generation = 1, pane = '6', provider = 'omp', state = 'off',
	usage = {calls = 1, tokens = 0, cost = nil, tokensUnknown = true, costUnknown = true, latencyMs = 0},
})
local missing = session('coord-m', {
	generation = 1, pane = '7', provider = 'omp', state = 'off',
	usage = {calls = 1, cost = nil, tokensUnknown = true, costUnknown = true, latencyMs = 0},
})
local current = make('pending')
respond = function(method, path, body)
	if method == 'GET' and string.sub(path, 1, 13) == '/api/monitor?' then return reply(200, {sessions = {current, partial, missing}}) end
	if method == 'POST' and path == '/api/monitor' then
		table.insert(posts, body)
		if body.action == 'send' then
			if #posts == 1 then current = make('queued', 'queued')
			elseif #posts == 2 then current = make('unavailable', 'unavailable')
			elseif #posts == 3 then current = make('injected', nil)
			end
			return reply(200, current)
		end
	end
	return reply(404, {error = 'unexpected'})
end
select_tab(state, cx, 'monitor')
local view = blocks.workers.view(state, cx)
local text = view_text(view)
assert(string.find(text, '1%.2k tokens %(partial%)'), text)
assert(string.find(text, '%$0%.0034 %(partial%)'), text)
assert(string.find(text, '0 tokens %(partial%)'), text)
assert(string.find(text, 'tokens unknown'), text)
assert(string.find(text, 'cost unknown'), text)
for _, label in ipairs({'Queued', 'Injected', 'Interrupted', 'Unavailable', 'Observed', 'Overridden'}) do
	assert(string.find(text, label), label)
end
for _, id in ipairs({'q1', 'i1', 'x1', 'u1', 'o1', 'v1'}) do
	assert(not find_button(view, 'Dismiss', pair('coord-o', id)))
	assert(not find_button(view, 'Edit & send', pair('coord-o', id)))
	assert(not find_button(view, 'Override', pair('coord-o', id)))
end
assert(find_button(view, 'Edit & send', pair('coord-o', 'p1')))
press(state, cx, view, 'Edit & send', pair('coord-o', 'p1'))
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Send', nil)
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Confirm send', nil)
assert(#posts == 1 and posts[1].action == 'send' and posts[1].id == 'p1')
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Monitor intervention queued'), view_text(view))
assert(string.find(view_text(view), 'Action queued'), view_text(view))
current = make('pending')
press(state, cx, view, 'Refresh', nil)
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Edit & send', pair('coord-o', 'p1'))
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Send', nil)
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Confirm send', nil)
assert(#posts == 2)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Monitor intervention unavailable'), view_text(view))
assert(string.find(view_text(view), 'Action unavailable'), view_text(view))
current = make('pending')
press(state, cx, view, 'Refresh', nil)
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Edit & send', pair('coord-o', 'p1'))
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Send', nil)
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Confirm send', nil)
assert(#posts == 3)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Monitor intervention injected'), view_text(view))
assert(string.find(view_text(view), 'Action injected'), view_text(view))
`))

test('configuration drafts reject stale generations and ACP omits token and cost limits', () => run(String.raw`
local cx = new_cx()
local state = blocks.workers.init(cx)
local posts = {}
local config = {scope = 'session', mode = 'advise', cadence = 'checkpoints', backend = 'local', model = 'rules', maxTokens = 10, maxCost = 2}
local sess_s = session('coord-s', {generation = 3, pane = '6', provider = 'omp', state = 'active', config = config})
local sess_n = session('coord-n', {generation = 5, pane = '7', provider = 'omp', state = 'off'})
respond = function(method, path, body)
	if method == 'GET' and string.sub(path, 1, 13) == '/api/monitor?' then return reply(200, {sessions = {sess_s, sess_n}}) end
	if method == 'POST' and path == '/api/monitor' then
		table.insert(posts, body)
		if body.action == 'configure' then
			if body.coordinatorId == 'coord-s' then
				sess_s = session('coord-s', {generation = body.generation, pane = '6', provider = 'omp', state = 'active', config = body.config})
				return reply(200, sess_s)
			end
			sess_n = session('coord-n', {generation = body.generation, pane = '7', provider = 'omp', state = 'active', config = body.config})
			return reply(200, sess_n)
		end
	end
	return reply(404, {error = 'unexpected'})
end
select_tab(state, cx, 'monitor')
local view = blocks.workers.view(state, cx)
press(state, cx, view, 'Configure', 'coord-s')
view = blocks.workers.view(state, cx)
assert(by_key(view, 'mon-field-maxTokens').p.text == '10')
assert(by_key(view, 'mon-field-maxCost').p.text == '2')
sess_s = session('coord-s', {generation = 4, pane = '6', provider = 'omp', state = 'active', config = config})
press(state, cx, view, 'Refresh', nil)
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Save', nil)
assert(#posts == 0)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'stale'), view_text(view))
assert(by_key(view, 'mon-config-editor') ~= nil)
press(state, cx, view, 'Cancel', nil)
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Configure', 'coord-s')
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Save', nil)
assert(#posts == 1 and posts[1].action == 'configure' and posts[1].generation == 4)
assert(posts[1].config.maxTokens == 10 and posts[1].config.maxCost == 2)
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Enable Monitor', 'coord-n')
view = blocks.workers.view(state, cx)
sess_n = session('coord-n', {generation = 6, pane = '7', provider = 'omp', state = 'off'})
press(state, cx, view, 'Refresh', nil)
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Save', nil)
assert(#posts == 1)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'stale'), view_text(view))
press(state, cx, view, 'Cancel', nil)
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Enable Monitor', 'coord-n')
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Save', nil)
assert(#posts == 2 and posts[2].action == 'configure' and posts[2].coordinatorId == 'coord-n' and posts[2].generation == 6)
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Configure', 'coord-s')
view = blocks.workers.view(state, cx)
assert(by_key(view, 'mon-field-maxTokens') ~= nil and by_key(view, 'mon-field-maxCost') ~= nil)
change(state, cx, 'main.monitor.0.mon-cfg-backend', 'acp')
view = blocks.workers.view(state, cx)
assert(by_key(view, 'mon-field-maxTokens') == nil and by_key(view, 'mon-field-maxCost') == nil)
focus(state, cx, 'main.monitor.0.mon-field-agent')
type_text(state, cx, 'claude')
change(state, cx, 'main.monitor.0.mon-cfg-disclose', true)
press(state, cx, blocks.workers.view(state, cx), 'Save', nil)
assert(#posts == 3 and posts[3].action == 'configure' and posts[3].coordinatorId == 'coord-s')
assert(posts[3].config.backend == 'acp' and posts[3].config.agent == 'claude')
assert(posts[3].config.maxTokens == nil and posts[3].config.maxCost == nil)
`))

test('history pages append older decisions once and stop at the end', () => run(String.raw`
local cx = new_cx()
local state = blocks.workers.init(cx)
local page0, page1 = {}, {}
for i = 20, 1, -1 do
	table.insert(page0, decision('d' .. i, 'drift', 'Decision ' .. i, 'ev ' .. i, 'queued', {coordinatorId = 'coord-h'}))
end
page1 = {
	decision('d1', 'drift', 'Decision 1', 'ev 1', 'queued', {coordinatorId = 'coord-h'}),
	decision('d0', 'drift', 'Decision 0', 'ev 0', 'queued', {coordinatorId = 'coord-h'}),
	decision('d-1', 'drift', 'Decision -1', 'ev -1', 'queued', {coordinatorId = 'coord-h'}),
}
local function hist_session(list)
	return session('coord-h', {
		generation = 5, pane = '2', provider = 'omp', state = 'active',
		config = {scope = 'session', mode = 'observe', cadence = 'manual', backend = 'local', model = 'rules'},
		history = list,
	})
end
local gets = {}
respond = function(method, path)
	if method == 'GET' then
		table.insert(gets, path)
		if path == '/api/monitor?offset=0' then return reply(200, {sessions = {hist_session(page0)}}) end
		if path == '/api/monitor?offset=20' then return reply(200, {sessions = {hist_session(page1)}}) end
		return reply(200, {sessions = {}})
	end
	return reply(404, {error = 'unexpected'})
end
select_tab(state, cx, 'monitor')
local view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Decision 20'))
assert(find_button(view, 'Load older decisions', nil))
press(state, cx, view, 'Load older decisions', nil)
assert(#gets == 2 and gets[2] == '/api/monitor?offset=20')
assert(state.monitor.offset == 20)
local history = state.monitor.sessions[1].history
assert(#history == 22, tostring(#history))
assert(history[21].id == 'd0' and history[22].id == 'd-1')
assert(state.monitor.sessions[1].hasMore == false)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Decision %-1'))
assert(not find_button(view, 'Load older decisions', nil))
local cx2 = new_cx(8)
panes = {{pane = 7}, {pane = 8}}
local state2 = blocks.workers.init(cx2)
respond = function(method, path)
	if method == 'GET' then
		if path == '/api/monitor?offset=0' then return reply(200, {sessions = {hist_session(page0)}}) end
		return reply(200, {sessions = {hist_session(page0)}})
	end
	return reply(404, {error = 'unexpected'})
end
select_tab(state2, cx2, 'monitor')
view = blocks.workers.view(state2, cx2)
press(state2, cx2, view, 'Load older decisions', nil)
assert(state2.monitor.sessions[1].hasMore == false)
assert(not find_button(blocks.workers.view(state2, cx2), 'Load older decisions', nil))
`))

test('configuration re-enables rules, switches backends cleanly and labels HTTP estimates', () => run(String.raw`
local cx = new_cx()
local state = blocks.workers.init(cx)
local posts = {}
local current = session('coord-r', {
	generation = 2, pane = '6', provider = 'omp', state = 'active',
	config = {
		scope = 'session', mode = 'advise', cadence = 'checkpoints', backend = 'http', model = 'gpt-5',
		endpoint = 'https://example.test/v1/chat/completions', keyEnv = 'OPENAI_API_KEY',
		maxCalls = 7, maxTokens = 1000, maxCost = 2, inputRate = 1, outputRate = 2,
		rules = {'drift', 'retries'},
	},
})
respond = function(method, path, body)
	if method == 'GET' and string.sub(path, 1, 13) == '/api/monitor?' then return reply(200, {sessions = {current}}) end
	if method == 'POST' and path == '/api/monitor' then
		table.insert(posts, body)
		if body.action == 'configure' then current = session('coord-r', {generation = 2, pane = '6', provider = 'omp', state = 'active', config = body.config}) end
		return reply(200, current)
	end
	return reply(404, {error = 'unexpected'})
end
select_tab(state, cx, 'monitor')
local view = blocks.workers.view(state, cx)
press(state, cx, view, 'Configure', 'coord-r')
view = blocks.workers.view(state, cx)
local text = view_text(view)
assert(string.find(text, 'Max tokens %(estimate, provider%-dependent%)'), text)
assert(string.find(text, 'Max cost %(estimate, provider%-dependent%)'), text)
assert(string.find(text, 'Input %$/M %(estimate, provider%-dependent%)'), text)
assert(string.find(text, 'Output %$/M %(estimate, provider%-dependent%)'), text)
assert(by_key(view, 'mon-rule-drift').p.on == true)
assert(by_key(view, 'mon-rule-retries').p.on == true)
assert(by_key(view, 'mon-rule-test-tampering').p.on == false)
change(state, cx, 'main.monitor.0.mon-rule-test-tampering', true)
change(state, cx, 'main.monitor.0.mon-rule-retries', false)
change(state, cx, 'main.monitor.0.mon-cfg-backend', 'local')
view = blocks.workers.view(state, cx)
assert(by_key(view, 'mon-field-endpoint') == nil and by_key(view, 'mon-field-keyEnv') == nil)
assert(by_key(view, 'mon-field-inputRate') == nil and by_key(view, 'mon-field-outputRate') == nil)
assert(by_key(view, 'mon-field-maxTokens') ~= nil and by_key(view, 'mon-field-maxCost') ~= nil)
assert(not string.find(view_text(view), 'provider%-dependent'), view_text(view))
focus(state, cx, 'main.monitor.0.mon-field-model')
for _ = 1, 5 do key(state, cx, 'backspace', nil) end
type_text(state, cx, 'rules')
press(state, cx, blocks.workers.view(state, cx), 'Save', nil)
assert(#posts == 1 and posts[1].action == 'configure')
local local_config = posts[1].config
assert(local_config.backend == 'local' and local_config.model == 'rules')
assert(local_config.endpoint == nil and local_config.keyEnv == nil)
assert(local_config.inputRate == nil and local_config.outputRate == nil)
assert(local_config.agent == nil and local_config.effort == nil)
assert(local_config.maxCalls == 7 and local_config.maxTokens == 1000 and local_config.maxCost == 2)
assert(local_config.rules and #local_config.rules == 2 and table.find(local_config.rules, 'test-tampering') and table.find(local_config.rules, 'drift') and not table.find(local_config.rules, 'retries'))
`))

test('switching between HTTP and ACP drops backend-specific configuration fields', () => run(String.raw`
local cx = new_cx()
local state = blocks.workers.init(cx)
local posts = {}
local current = session('coord-x', {
	generation = 3, pane = '6', provider = 'omp', state = 'active',
	config = {
		scope = 'session', mode = 'advise', cadence = 'checkpoints', backend = 'http', model = 'gpt-5',
		endpoint = 'https://example.test/v1/chat/completions', keyEnv = 'OPENAI_API_KEY',
		maxCalls = 4, maxTokens = 900, maxCost = 1.5, inputRate = 1, outputRate = 2,
	},
})
respond = function(method, path, body)
	if method == 'GET' and string.sub(path, 1, 13) == '/api/monitor?' then return reply(200, {sessions = {current}}) end
	if method == 'POST' and path == '/api/monitor' then
		table.insert(posts, body)
		if body.action == 'configure' then current = session('coord-x', {generation = 3, pane = '6', provider = 'omp', state = 'active', config = body.config}) end
		return reply(200, current)
	end
	return reply(404, {error = 'unexpected'})
end
select_tab(state, cx, 'monitor')
local view = blocks.workers.view(state, cx)
press(state, cx, view, 'Configure', 'coord-x')
view = blocks.workers.view(state, cx)
change(state, cx, 'main.monitor.0.mon-cfg-backend', 'acp')
view = blocks.workers.view(state, cx)
assert(by_key(view, 'mon-field-endpoint') == nil and by_key(view, 'mon-field-keyEnv') == nil)
assert(by_key(view, 'mon-field-maxTokens') == nil and by_key(view, 'mon-field-maxCost') == nil)
assert(by_key(view, 'mon-field-inputRate') == nil and by_key(view, 'mon-field-outputRate') == nil)
assert(by_key(view, 'mon-field-agent') ~= nil and by_key(view, 'mon-field-effort') ~= nil)
focus(state, cx, 'main.monitor.0.mon-field-model')
for _ = 1, 5 do key(state, cx, 'backspace', nil) end
type_text(state, cx, 'claude-sonnet')
focus(state, cx, 'main.monitor.0.mon-field-agent')
type_text(state, cx, 'claude')
focus(state, cx, 'main.monitor.0.mon-field-effort')
type_text(state, cx, 'high')
change(state, cx, 'main.monitor.0.mon-cfg-disclose', true)
press(state, cx, blocks.workers.view(state, cx), 'Save', nil)
assert(#posts == 1)
local acp = posts[1].config
assert(acp.backend == 'acp' and acp.agent == 'claude' and acp.effort == 'high' and acp.model == 'claude-sonnet')
assert(acp.endpoint == nil and acp.keyEnv == nil and acp.maxTokens == nil and acp.maxCost == nil and acp.inputRate == nil and acp.outputRate == nil)
assert(acp.maxCalls == 4)
current = session('coord-x', {
	generation = 3, pane = '6', provider = 'omp', state = 'active',
	config = {scope = 'session', mode = 'advise', cadence = 'checkpoints', backend = 'acp', model = 'claude-sonnet', agent = 'claude', effort = 'high', maxCalls = 2},
})
press(state, cx, blocks.workers.view(state, cx), 'Refresh', nil)
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Configure', 'coord-x')
view = blocks.workers.view(state, cx)
change(state, cx, 'main.monitor.0.mon-cfg-backend', 'http')
view = blocks.workers.view(state, cx)
assert(by_key(view, 'mon-field-agent') == nil and by_key(view, 'mon-field-effort') == nil)
assert(by_key(view, 'mon-field-endpoint') ~= nil and by_key(view, 'mon-field-keyEnv') ~= nil)
assert(by_key(view, 'mon-field-inputRate') ~= nil and by_key(view, 'mon-field-outputRate') ~= nil)
focus(state, cx, 'main.monitor.0.mon-field-endpoint')
type_text(state, cx, 'https://example.test/v1/chat/completions')
focus(state, cx, 'main.monitor.0.mon-field-keyEnv')
type_text(state, cx, 'OPENAI_API_KEY')
focus(state, cx, 'main.monitor.0.mon-field-inputRate')
type_text(state, cx, '1')
focus(state, cx, 'main.monitor.0.mon-field-outputRate')
type_text(state, cx, '2')
change(state, cx, 'main.monitor.0.mon-cfg-disclose', true)
press(state, cx, blocks.workers.view(state, cx), 'Save', nil)
assert(#posts == 2)
local http = posts[2].config
assert(http.backend == 'http' and http.endpoint == 'https://example.test/v1/chat/completions' and http.keyEnv == 'OPENAI_API_KEY')
assert(http.model == 'claude-sonnet' and http.agent == nil and http.effort == nil)
assert(http.inputRate == 1 and http.outputRate == 2 and http.maxCalls == 2)
assert(http.maxTokens == nil and http.maxCost == nil)
`))

test('automatic refresh retains loaded history pages and still revalidates generations', () => run(String.raw`
local cx = new_cx()
local state = blocks.workers.init(cx)
local page0, page1 = {}, {}
for i = 20, 1, -1 do
	table.insert(page0, decision('d' .. i, 'drift', 'Decision ' .. i, 'ev ' .. i, i == 2 and 'pending' or 'queued', {coordinatorId = 'coord-h', generation = 5}))
end
page1 = {
	decision('d0', 'drift', 'Decision 0', 'ev 0', 'pending', {coordinatorId = 'coord-h', generation = 5}),
	decision('d-1', 'drift', 'Decision -1', 'ev -1', 'queued', {coordinatorId = 'coord-h', generation = 5}),
}
local generation = 5
local function hist_session(list)
	return session('coord-h', {
		generation = generation, pane = '2', provider = 'omp', state = 'active',
		config = {scope = 'session', mode = 'observe', cadence = 'manual', backend = 'local', model = 'rules'},
		history = list,
	})
end
local gets, posts = {}, {}
respond = function(method, path, body)
	if method == 'GET' then
		table.insert(gets, path)
		if path == '/api/monitor?offset=0' then return reply(200, {sessions = {hist_session(page0)}}) end
		if path == '/api/monitor?offset=20' then return reply(200, {sessions = {hist_session(page1)}}) end
		return reply(200, {sessions = {}})
	end
	if method == 'POST' and path == '/api/monitor' then
		table.insert(posts, body)
		return reply(200, hist_session(page0))
	end
	return reply(404, {error = 'unexpected'})
end
select_tab(state, cx, 'monitor')
local view = blocks.workers.view(state, cx)
assert(find_button(view, 'Load older decisions', nil))
press(state, cx, view, 'Load older decisions', nil)
assert(state.monitor.offset == 20 and #state.monitor.sessions[1].history == 22)
view = blocks.workers.view(state, cx)
assert(find_button(view, 'Edit & send', pair('coord-h', 'd0')))
press(state, cx, view, 'Edit & send', pair('coord-h', 'd0'))
view = blocks.workers.view(state, cx)
assert(by_key(view, 'mon-send-text').p.text == 'Decision 0')
page0[1].action = 'injected'
gets = {}
local poll = timers[#timers]
assert(poll and poll.ms == 5000)
poll.fn()
assert(#gets == 2 and gets[1] == '/api/monitor?offset=0' and gets[2] == '/api/monitor?offset=20', table.concat(gets, ','))
assert(state.monitor.offset == 20 and #state.monitor.sessions[1].history == 22)
view = blocks.workers.view(state, cx)
local text = view_text(view)
assert(string.find(text, 'Injected'), text)
assert(string.find(text, 'Decision 0') and string.find(text, 'Decision %-1'))
assert(by_key(view, 'mon-send-text') and by_key(view, 'mon-send-text').p.text == 'Decision 0')
assert(not find_button(view, 'Load older decisions', nil))
generation = 10
gets = {}
poll = timers[#timers]
poll.fn()
assert(#gets == 2 and gets[1] == '/api/monitor?offset=0' and gets[2] == '/api/monitor?offset=20', table.concat(gets, ','))
assert(state.monitor.sessions[1].generation == 10)
assert(state.monitor.offset == 20 and #state.monitor.sessions[1].history == 22)
view = blocks.workers.view(state, cx)
assert(by_key(view, 'mon-send-text') and by_key(view, 'mon-send-text').p.text == 'Decision 0')
press(state, cx, view, 'Send', nil)
assert(#posts == 0)
assert(string.find(view_text(blocks.workers.view(state, cx)), 'stale'))
assert(by_key(blocks.workers.view(state, cx), 'mon-send-text') == nil)
`))

test('broker errors, retry and tab cycling keep monitor usable', () => run(String.raw`
local cx = new_cx(9)
panes = {{pane = 7}, {pane = 8}, {pane = 9}}
local state = blocks.workers.init(cx)
local saved = broker_json
broker_json = ''
respond = function() return reply(500, {error = 'should not be called'}) end
select_tab(state, cx, 'monitor')
assert(#requests == 0)
local view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Orchestration broker is not running'))
assert(find_button(view, 'Retry', nil))
assert(state.monitor.loading == false)
broker_json = saved
local current = session('coord-r', {
	generation = 1, pane = '9', provider = 'omp', state = 'active',
	config = {scope = 'session', mode = 'advise', cadence = 'manual', backend = 'local', model = 'rules'},
})
local fail = true
respond = function(method, path)
	if fail then return reply(500, {error = 'monitor unavailable'}) end
	return reply(200, {sessions = {current}})
end
press(state, cx, view, 'Retry', nil)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'monitor unavailable'))
assert(not find_button(view, 'Pause', 'coord-r'))
fail = false
press(state, cx, view, 'Retry', nil)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'coord%-r'))
assert(find_button(view, 'Pause', 'coord-r'))
fail = true
press(state, cx, view, 'Refresh', nil)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'monitor unavailable') and string.find(view_text(view), 'coord%-r'))
local cx2 = new_cx(10)
panes = {{pane = 10}}
respond = function() return reply(200, {sessions = {}}) end
local state2 = blocks.workers.init(cx2)
assert(state2.tab == 1)
assert(key(state2, cx2, 'tab', nil) == true and state2.tab == 2)
assert(key(state2, cx2, 'tab', nil) == true and state2.tab == 3)
assert(state2.monitor.loaded == true)
assert(key(state2, cx2, 'tab', nil, {shift = true}) == true and state2.tab == 2)
`))
