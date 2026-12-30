import {test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {LuauState} from 'luau-web'
import {workerPanelUI} from './helpers/worker-panel-ui'

const plugin = readFileSync(new URL('../plugin/host.luau', import.meta.url), 'utf8')
const modules = ['overseer-view', 'preferences', 'settings-view'].map(name =>
	`['./${name}'] = function()\n${readFileSync(new URL(`../plugin/${name}.luau`, import.meta.url), 'utf8')}\nend,`
).join('\n')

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

${workerPanelUI}

local kv = {}
local tern = {
	runtime = {os = 'linux'}, plugin = {dir = '/plugins/orch', data = '/data'},
	on = function(name, fn) events[name] = fn end,
	getenv = function() return nil end,
	kv = {get = function(key) return kv[key] end, set = function(key, value) kv[key] = value end},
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
		if type(result) == 'function' then return result(callback) end
		callback({status = result.status, body = result.body, error = result.error})
	end,
	block = {define = function(id, def) blocks[id] = def end},
}

local require
local modules = {${modules}}
local loaded = {}
function require(path)
	if not loaded[path] then loaded[path] = assert(modules[path], path)() end
	return loaded[path]
end

local function new_cx(pane)
	local cx = {pane = pane or 7, renders = 0, frames = {}, opened = {}}
	function cx:render() self.renders += 1 end
	function cx:frame(ops) table.insert(self.frames, ops) end
	function cx:open(target) table.insert(self.opened, target) end
	function cx:toast() end
	return cx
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
			table.insert(parts, span_text(item.p and (item.p.spans or item.p.text)))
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
local function press(state, cx, view, label, value_part, block)
	local item = find_button(view, label, value_part)
	assert(item, 'missing button: ' .. label .. (value_part and (' for ' .. value_part) or ''))
	local act, value = split_click(item.p.actions.click)
	local target = block or blocks.workers
	target.event(state, {ev = 'action', act = act, value = value}, cx)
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
		usage = {calls = 1, tokens = 100, latencyMs = 50},
	}
	if extra then for k, v in pairs(extra) do out[k] = v end end
	return out
end
local function session(coord, extra)
	local out = {
		coordinatorId = coord, generation = 1, pane = '1', provider = 'claude', workers = {},
		state = 'off', coverage = 'ACP permission-only',
		usage = {calls = 0, tokens = 0, latencyMs = 0}, history = {},
	}
	if extra then for k, v in pairs(extra) do out[k] = v end end
	return out
end
broker_json = json.encode({url = 'http://127.0.0.1:4321', hostToken = 'host-secret', token = 'worker-secret'})
`

async function run(checks: string) {
	const state = await LuauState.createAsync()
	try {
		await state.loadstring([harness, 'local function load_host()', plugin, 'end', 'load_host()', checks].join('\n'), 'overseer-panel', true)()
	} finally {
		state.destroy()
	}
}

test('Overseer matches live titles to project folders by pane, including renames and missing panes', () => run(`
local cx = new_cx()
local state = blocks.workers.init(cx)
panes = {{pane = 7, title = 'Workers'}, {pane = 13, cwd = '/work/Tools/', title = 'Build'}, {pane = 1979979923469, cwd = [[D:\\work\\Game]], title = 'Capture'}}
respond = function()
	return reply(200, {sessions = {session('first', {pane = '1979979923469'}), session('second', {pane = '13'}), session('third', {pane = ''})}})
end
select_tab(state, cx, 'overseer')
local function label(id)
	return view_text({main = by_key(blocks.workers.view(state, cx), 'overseer-session-' .. id)})
end
assert(string.find(label('first'), 'Game · Capture', 1, true))
local first = by_key(blocks.workers.view(state, cx), 'overseer-session-first')
local avatar = by_key({main = first}, 'status').c[1]
assert(avatar.k == 'avatar' and avatar.p.icon == 'provider:anthropic' and avatar.p.title == 'Claude')
assert(string.find(label('second'), 'Tools · Build', 1, true))
assert(string.find(label('third'), 'Claude · Detached', 1, true))
panes[3].title = 'Check lighting'
assert(string.find(label('first'), 'Game · Check lighting', 1, true))
table.remove(panes)
assert(string.find(label('first'), 'Claude · pane 1979979923469', 1, true))
`))

test('large Overseer rosters keep names behind one disclosure and omit idle usage', () => run(`
local cx = new_cx()
local state = blocks.workers.init(cx)
local workers = {}
for i = 1, 68 do workers[i] = {id = 'w' .. i, name = 'Review ' .. i} end
respond = function() return reply(200, {sessions = {session('coord', {workers = workers})}}) end
select_tab(state, cx, 'overseer')
local view = blocks.workers.view(state, cx)
local roster = by_key(view, 'workers')
assert(roster.p.head == '68 workers' and roster.p.collapsed)
local names = string.split(roster.c[1].p.text, '\\n')
assert(#names == 68 and names[1] == 'Review 1' and names[68] == 'Review 68')
assert(not by_key(view, 'usage'))
`))

test('Open chat routes only a current configured session and rejects stale clicks', () => run(`
local cx = new_cx()
local state = blocks.workers.init(cx)
local configured = session('coord-a', {generation = 4, state = 'active', config = {backend = 'local'}})
respond = function()
	return reply(200, {sessions = {configured, session('coord-b')}})
end
select_tab(state, cx, 'overseer')
local view = blocks.workers.view(state, cx)
assert(not find_button(view, 'Open chat', 'coord-b'))
press(state, cx, view, 'Open chat', 'coord-a')
assert(cx.opened[1] == 'tern-tern-orchestration:overseer/coord-a/4')
configured.generation = 5
timers[#timers].fn()
press(state, cx, view, 'Open chat', 'coord-a')
assert(#cx.opened == 1)
press(state, cx, blocks.workers.view(state, cx), 'Open chat', 'coord-a')
assert(cx.opened[2] == 'tern-tern-orchestration:overseer/coord-a/5')
`))

test('canceling configuration keeps the active reviewer in the panel and private chat', () => run(`
panes = {{pane = 7}, {pane = 8}}
for agent, label in pairs({claude = 'Claude', ['team-reviewer'] = 'team-reviewer'}) do
	local cx = new_cx()
	local current = session('coord-a', {
		generation = 4, state = 'active', config = {backend = 'acp', agent = agent, model = 'review-model'},
	})
	respond = function(method, path)
		assert(method == 'GET')
		if path == '/api/overseer/chat?coordinatorId=coord-a' then return reply(200, {session = current, messages = {}}) end
		if string.find(path, '/api/handoff/options', 1, true) then return reply(200, {agents = {{id = 'codex', ready = true}}}) end
		return reply(200, {sessions = {current}})
	end
	local state = blocks.workers.init(cx)
	select_tab(state, cx, 'overseer')
	press(state, cx, blocks.workers.view(state, cx), 'Configure', 'coord-a')
	change(state, cx, 'main.overseer.0.overseer-cfg-agent', 'codex')
	press(state, cx, blocks.workers.view(state, cx), 'Cancel', nil)
	local view = blocks.workers.view(state, cx)
	assert(string.find(view_text(view), 'via ' .. label, 1, true))
	press(state, cx, view, 'Open chat', 'coord-a')
	assert(cx.opened[1] == 'tern-tern-orchestration:overseer/coord-a/4')
	local chat, chatCx = blocks.overseer, new_cx(8)
	local chatState = chat.init(chatCx, {'coord-a', '4'})
	assert(string.find(view_text(chat.view(chatState, chatCx)), 'Reviewed by ' .. label, 1, true))
	chat.unmount(chatState, chatCx)
	blocks.workers.unmount(state, cx)
end
`))

test('private chat keeps Unicode edits and failed drafts local, then shares accepted replies on restore', () => run(String.raw`
local chat, cx = blocks.overseer, new_cx()
local current = session('coord-a', {generation = 4, state = 'active', config = {backend = 'local'}})
local messages, pending = {}, nil
respond = function(method, path, body)
	if method == 'GET' then
		assert(path == '/api/overseer/chat?coordinatorId=coord-a')
		return reply(200, {session = current, messages = messages})
	end
	assert(path == '/api/overseer/chat')
	return function(callback) pending = callback end
end
local state = chat.init(cx, {'coord-a', '4'})
local function view() return chat.view(state, cx) end
local function draft() return by_key(view(), 'overseer-draft').p end
assert(requests[1].headers.authorization == 'Bearer host-secret')
assert(not draft().sendable)
chat.event(state, {ev = 'send', id = 'dock.overseer-draft', text = 'not a user action'}, cx)
assert(#requests == 1 and draft().text == '')
local astral = utf8.char(0x20000)
chat.key(state, {name = 'paste', text = 'a' .. astral .. 'b'}, cx)
assert(draft().cursor == 4)
local function replace(len, first, last, text, cursor)
	chat.event(state, {ev = 'edit', id = 'dock.overseer-draft', len = len, from = first, to = last, text = text, cursor = cursor}, cx)
end
replace(3, 0, 1, 'stale', 5)
replace(4, 1, 2, 'broken', 2)
assert(draft().text == 'a' .. astral .. 'b')
local replacement = utf8.char(0x597D)
local expected = 'a\n' .. replacement
replace(4, 3, 4, replacement, 4)
chat.key(state, {name = 'left'}, cx)
chat.key(state, {name = 'backspace'}, cx)
chat.key(state, {name = 'enter', shift = true}, cx)
assert(draft().text == expected and draft().cursor == 2)
local saved = chat.save(state)
assert(saved.draft == nil and saved.messages == nil and saved.session == nil)
chat.key(state, {name = 'enter'}, cx)
assert(pending and draft().readonly)
assert(string.find(view_text(view()), 'Waiting for Overseer', 1, true))
local post = requests[2]
assert(post.method == 'POST' and post.headers.authorization == 'Bearer host-secret')
assert(post.body.coordinatorId == 'coord-a' and post.body.generation == 4 and post.body.text == expected)
chat.key(state, {name = 'enter'}, cx)
timers[#timers].fn()
assert(#requests == 2)
pending(reply(409, {error = 'chat already in progress'}))
assert(string.find(view_text(view()), 'chat already in progress', 1, true) and draft().text == expected)
press(state, cx, view(), 'Send', nil, chat)
assert(#requests == 3)
messages = {{role = 'user', text = post.body.text, at = 1000}, {role = 'assistant', text = 'Accepted reply', at = 2000}}
pending(reply(200, {session = current, messages = messages}))
assert(draft().text == '' and string.find(view_text(view()), 'Accepted reply', 1, true))
chat.key(state, {name = 'paste', text = 'never persisted'}, cx)
saved = chat.save(state)
chat.unmount(state, cx)
assert(timers[#timers].cancelled and #requests == 3)
state = chat.init(cx, {}, saved)
assert(draft().text == '' and string.find(view_text(view()), 'Accepted reply', 1, true))
`))

test('chat polls shared findings, keeps earlier pages, and opens only matching live workers', () => run(`
local chat, cx = blocks.overseer, new_cx()
local current = session('coord-a', {
	generation = 4, state = 'active', config = {backend = 'acp', mode = 'advise', agent = 'omp', model = 'review-model'},
	workers = {{id = 'w1', name = 'Review'}, {id = 'w2', name = 'Old'}},
})
local function finding(index)
	return decision('d' .. index, 'drift', 'Finding ' .. index, 'Proof ' .. index, 'queued', {
		at = index * 1000, coordinatorId = 'coord-a', generation = index == 2 and 3 or 4, workerId = index == 2 and 'w2' or 'w1',
	})
end
local messages = {{role = 'user', text = 'Question', at = 19500}}
local newest = 21
respond = function(method, path)
	local offset = tonumber(string.match(path, '&offset=(%d+)')) or 0
	if path == '/api/overseer/chat?coordinatorId=coord-a&since=abcdef' and newest == 21 then return reply(200, {unchanged = true}) end
	current.history = {}
	for i = newest - offset, math.max(1, newest - offset - 19), -1 do table.insert(current.history, finding(i)) end
	return reply(200, {messages = messages, session = current, token = 'abcdef'})
end
local state = chat.init(cx, {'coord-a', '4'})
local function view() return chat.view(state, cx) end
local function click(label, value) press(state, cx, view(), label, value, chat) end
local text = view_text(view())
assert(string.find(text, 'Finding 19', 1, true) < string.find(text, 'Question', 1, true))
assert(string.find(text, 'Question', 1, true) < string.find(text, 'Finding 20', 1, true))
assert(not string.find(text, 'Proof', 1, true))
assert(string.find(text, 'Snitch · Fleet', 1, true) and string.find(text, 'Active', 1, true))
assert(string.find(text, 'Queued · Review', 1, true) and not string.find(text, 'review-model', 1, true))
click('Show evidence', 'd20')
local before = cx.renders
timers[#timers].fn()
assert(requests[#requests].path == '/api/overseer/chat?coordinatorId=coord-a&since=abcdef')
assert(cx.renders == before and string.find(view_text(view()), 'Proof 20', 1, true))
click('Earlier findings')
assert(requests[#requests].path == '/api/overseer/chat?coordinatorId=coord-a&offset=20')
assert(by_key(view(), 'finding:d1') and not find_button(view(), 'Earlier findings'))
assert(not find_button(view(), 'Open worker', 'w2'))
click('Open worker', 'w1')
assert(cx.opened[1] == 'tern-tern-orchestration:overseer-worker/coord-a/4/w1')
chat.event(state, {ev = 'action', act = 'overseer-worker', value = 'w2'}, cx)
assert(#cx.opened == 1)
newest = 22
table.insert(messages, {role = 'assistant', text = 'Reply in another tab', at = 23000})
timers[#timers].fn()
assert(requests[#requests - 1].path == '/api/overseer/chat?coordinatorId=coord-a')
assert(requests[#requests].path == '/api/overseer/chat?coordinatorId=coord-a&offset=20&sessionOnly=1')
text = view_text(view())
assert(by_key(view(), 'finding:d1') and by_key(view(), 'finding:d22'))
assert(string.find(text, 'Proof 20', 1, true) and string.find(text, 'Reply in another tab', 1, true))
current.generation = 5
timers[#timers].fn()
assert(not find_button(view(), 'Send') and not find_button(view(), 'Open worker'))
assert(string.find(view_text(view()), 'Previous session', 1, true))
chat.event(state, {ev = 'action', act = 'overseer-worker', value = 'w1'}, cx)
assert(#cx.opened == 1)
`))

test('chat refreshes older approvals once per change and ignores superseded page replies', () => run(`
local chat, cx = blocks.overseer, new_cx()
local token, action, delay, late = 'aa', 'pending', false, nil
local current = session('coord', {state = 'active', config = {backend = 'local'}})
respond = function(method, path)
	if string.match(path, '&since=(%x+)$') == token then return reply(200, {unchanged = true}) end
	local offset = tonumber(string.match(path, '&offset=(%d+)')) or 0
	current.history = {}
	for i = 41 - offset, math.max(1, 22 - offset), -1 do
		table.insert(current.history, decision('d' .. i, 'drift', 'Finding ' .. i, 'Proof ' .. i, i == 1 and action or 'queued'))
	end
	if string.find(path, '&sessionOnly=1', 1, true) then
		local page = reply(200, {session = current})
		if delay and offset == 40 then return function(callback) late = function() callback(page) end end end
		return page
	end
	return reply(200, {session = current, messages = {}, token = token})
end
local state = chat.init(cx, {'coord', '1'})
local function view() return chat.view(state, cx) end
local function poll() timers[#timers].fn() end
for i = 1, 2 do press(state, cx, view(), 'Earlier findings', nil, chat) end
press(state, cx, view(), 'Show evidence', 'd1', chat)
poll()
assert(string.find(view_text(view()), 'Awaiting approval', 1, true))
token = 'bb'
local renders = cx.renders
poll()
assert(cx.renders == renders + 1 and string.find(view_text(view()), 'Proof 1', 1, true))
token, action = 'cc', 'dismissed'
poll()
local text = view_text(view())
assert(string.find(text, 'Dismissed', 1, true) and not string.find(text, 'Awaiting approval', 1, true))
assert(by_key(view(), 'finding:d1') and by_key(view(), 'finding:d41') and not find_button(view(), 'Earlier findings'))
local count = #requests
renders = cx.renders
poll()
assert(#requests == count + 1 and requests[#requests].path == '/api/overseer/chat?coordinatorId=coord&since=cc')
assert(cx.renders == renders)
token, action, delay = 'dd', 'pending', true
poll()
assert(late)
action, delay = 'dismissed', false
chat.key(state, {name = 'paste', text = 'Status?'}, cx)
chat.key(state, {name = 'enter'}, cx)
renders = cx.renders
late()
assert(cx.renders == renders and string.find(view_text(view()), 'Dismissed', 1, true))
assert(not string.find(view_text(view()), 'Awaiting approval', 1, true))
`))

test('restored chat stays read-only while detached but accepts private questions while paused', () => run(`
local chat, cx = blocks.overseer, new_cx()
local current
respond = function()
	return reply(200, {session = current, messages = {{role = 'assistant', text = 'Saved answer', at = 3000}}})
end
local state = chat.init(cx, {}, {coordinatorId = 'coord-a', generation = 4})
local view = chat.view(state, cx)
assert(string.find(view_text(view), 'Saved answer', 1, true) and not find_button(view, 'Send'))
assert(not chat.key(state, {name = 'paste', text = 'detached'}, cx))
current = session('coord-a', {generation = 4, state = 'paused', error = 'Last review failed', config = {backend = 'local'}})
timers[#timers].fn()
view = chat.view(state, cx)
assert(string.find(view_text(view), 'Paused', 1, true) and find_button(view, 'Send'))
assert(chat.key(state, {name = 'paste', text = 'What happened?'}, cx))
assert(chat.key(state, {name = 'enter'}, cx))
assert(#requests == 3 and requests[3].method == 'POST' and requests[3].path == '/api/overseer/chat')
assert(requests[3].body.text == 'What happened?' and requests[3].body.generation == 4)
current.state, current.error = 'active', nil
timers[#timers].fn()
assert(string.find(view_text(chat.view(state, cx)), 'Active', 1, true))
`))

test('chat reconnects without discarding the draft and ignores late responses after unmount', () => run(`
local chat, cx = blocks.overseer, new_cx()
local current = session('coord-a', {generation = 4, state = 'active', config = {backend = 'local'}})
local function connected() return reply(200, {session = current, messages = {}}) end
respond = connected
local state = chat.init(cx, {'coord-a', '4'})
chat.key(state, {name = 'paste', text = 'private draft'}, cx)
respond = function() return reply(503, {error = 'offline'}) end
timers[#timers].fn()
local view = chat.view(state, cx)
assert(not find_button(view, 'Send') and string.find(view_text(view), 'offline', 1, true))
respond = connected
press(state, cx, view, 'Retry', nil, chat)
view = chat.view(state, cx)
assert(find_button(view, 'Send') and by_key(view, 'overseer-draft').p.text == 'private draft')
local late
respond = function() return function(callback) late = callback end end
timers[#timers].fn()
local timer, count, renders = timers[#timers], #requests, cx.renders
chat.unmount(state, cx)
assert(timer.cancelled)
late(connected())
timer.fn()
assert(#requests == count and cx.renders == renders)
`))

test('overseer tab loads host-side sessions without desktop snapshots', () => run(`
local cx = new_cx()
local state = blocks.workers.init(cx)
assert(state.tab == 1 and state.overseer and not state.overseer.loaded)
local sessions = {
	session('coord-workerless', {
		generation = 3, pane = '12', provider = 'claude', state = 'off', coverage = 'ACP permission-only',
		usage = {calls = 2, tokens = 1200, latencyMs = 420},
	}),
	session('coord-detached', {
		generation = 7, pane = '9', provider = 'codex', state = 'paused', coverage = 'native omp tool_call',
		config = {scope = 'session', mode = 'advise', cadence = 'checkpoints', backend = 'local', model = 'rules'},
		workers = {{id = 'w1', name = 'Alice'}},
		usage = {calls = 5, tokens = 3200, latencyMs = 1500},
		history = {
			decision('d1', 'test-tampering', 'Tests were edited instead of fixed', 'pytest -k', 'pending', {coordinatorId = 'coord-detached', workerId = 'w1', model = 'rules', generation = 7}),
			decision('d2', 'drift', 'Unrelated refactor', 'src/a.ts', 'dismissed', {coordinatorId = 'coord-detached', model = 'gpt-5', generation = 7}),
		},
	}),
}
respond = function(method, path)
	if method == 'GET' and path == '/api/overseer?offset=0' then return reply(200, {sessions = sessions}) end
	return reply(404, {error = 'unexpected ' .. method .. ' ' .. path})
end
select_tab(state, cx, 'overseer')
assert(#requests == 1 and requests[1].method == 'GET' and requests[1].path == '/api/overseer?offset=0')
assert(requests[1].headers.authorization == 'Bearer host-secret')
assert(state.data == nil)
local view = blocks.workers.view(state, cx)
local text = view_text(view)
assert(string.find(text, 'Claude · pane 12', 1, true) and not string.find(text, 'coord%-workerless'), text)
assert(string.find(text, 'Codex · pane 9', 1, true) and not string.find(text, 'coord%-detached'), text)
assert(string.find(text, 'ACP permission%-only'))
assert(string.find(text, 'native omp tool_call'))
assert(not by_key({main = by_key(view, 'overseer-session-coord-workerless')}, 'workers'))
local roster = by_key(view, 'workers')
assert(roster.k == 'section' and roster.p.head == '1 worker' and roster.p.collapsed and roster.p.collapsible)
assert(roster.c[1].p.text == 'Alice')
assert(string.find(text, '2 calls'))
assert(string.find(text, '1%.2k tokens'))
assert(string.find(text, '420ms'))
assert(string.find(text, '5 calls'))
assert(string.find(text, '3%.2k tokens'))
assert(string.find(text, '1%.5s'))
assert(string.find(text, 'Off'))
assert(string.find(text, 'Paused'))
assert(string.find(text, 'Config Snitch · Coordinator · At checkpoints') and string.find(text, 'Local rules'))
assert(string.find(text, 'Tests were edited instead of fixed'))
assert(string.find(text, 'pytest %-k'))
assert(string.find(text, 'gpt%-5'))
assert(string.find(text, 'Dismissed'))
assert(find_button(view, 'Enable Overseer', 'coord-workerless'))
assert(not find_button(view, 'Configure', 'coord-workerless'))
assert(find_button(view, 'Resume', 'coord-detached'))
assert(not find_button(view, 'Review', 'coord-detached'))
assert(find_button(view, 'Disable', 'coord-detached'))
assert(find_button(view, 'Dismiss', pair('coord-detached', 'd1')))
assert(find_button(view, 'Edit & send', pair('coord-detached', 'd1')))
assert(not find_button(view, 'Dismiss', pair('coord-detached', 'd2')))
assert(not find_button(view, 'Edit & send', pair('coord-detached', 'd2')))
local tabs = by_key(view, 'tabs')
assert(tabs and tabs.p.items[3].id == 'overseer' and tabs.p.active == 'overseer')
assert(tabs.p.items[4].id == 'settings')
local snapshot = json.encode({running = 1, done = 0, recent = {}, context = 'ctx', groups = {{
	id = 'g1', label = 'Claude', state = '', actions = {},
	workers = {{id = 'w1', name = 'Alice', status = 'Running', agent = 'claude', elapsed = 5, tools = 1,
		actions = {{id = 'inspect', label = 'Open'}, {id = 'stop', label = 'Stop'}}}},
}}})
blocks.workers.event(state, {ev = 'action', id = 'main', act = 'workers_snapshot', value = snapshot}, cx)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Claude · pane 12', 1, true))
assert(by_key(view, 'tabs').p.items[3].badge == nil)
assert(string.find(view_text(view), '2 sessions', 1, true))
select_tab(state, cx, 'settings')
view = blocks.workers.view(state, cx)
assert(by_key(view, 'tabs').p.active == 'settings')
local manage = assert(by_key(view, 'settings-overseer'))
blocks.workers.event(state, {ev = 'action', act = manage.p.actions.click}, cx)
view = blocks.workers.view(state, cx)
assert(by_key(view, 'tabs').p.active == 'overseer' and find_button(view, 'Resume', 'coord-detached'))
select_tab(state, cx, 'all')
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Alice'))
assert(not string.find(view_text(view), 'Claude · pane 12', 1, true))
press(state, cx, view, 'Open', 'ctx/w1/inspect')
press(state, cx, view, 'Stop', 'ctx/w1/stop')
assert(cx.opened[1] == 'tern-tern-orchestration:workers/ctx/w1/inspect')
assert(cx.opened[2] == 'tern-tern-orchestration:workers/ctx/w1/stop')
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
	if method == 'GET' and string.find(path, '/api/overseer?', 1, true) == 1 then return reply(200, {sessions = {current}}) end
	if method == 'POST' and path == '/api/overseer' then
		table.insert(posts, body)
		if body.action == 'pause' then current = session('coord-a', {generation = 4, state = 'paused', config = base.config}) end
		if body.action == 'resume' then current = session('coord-a', {generation = 4, state = 'active', config = base.config}) end
		if body.action == 'disable' then current = session('coord-a', {generation = 4, state = 'off'}) end
		return reply(200, current)
	end
	return reply(404, {error = 'unexpected'})
end
select_tab(state, cx, 'overseer')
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
assert(string.find(view_text(view), 'Off') and find_button(view, 'Enable Overseer', 'coord-a'))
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
	if method == 'GET' and string.find(path, '/api/overseer?', 1, true) == 1 then return reply(200, {sessions = {current}}) end
	if method == 'POST' and path == '/api/overseer' then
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
select_tab(state, cx, 'overseer')
local view = blocks.workers.view(state, cx)
press(state, cx, view, 'Edit & send', pair('coord-a', 'd1'))
assert(find_button(blocks.workers.view(state, cx), 'Send to Alice'))
assert(key(state, cx, 'escape', nil))
press(state, cx, view, 'Dismiss', pair('coord-a', 'd1'))
assert(#posts == 1 and posts[1].action == 'dismiss' and posts[1].coordinatorId == 'coord-a' and posts[1].generation == 9 and posts[1].id == 'd1')
assert(posts[1].text == nil and posts[1].confirmed == nil)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Dismissed'))
assert(not find_button(view, 'Dismiss', pair('coord-a', 'd1')))
assert(not find_button(view, 'Edit & send', pair('coord-a', 'd1')))
press(state, cx, view, 'Edit & send', pair('coord-a', 'd2'))
view = blocks.workers.view(state, cx)
local editor = by_key(view, 'overseer-send-text')
assert(editor and editor.k == 'editor' and editor.p.text == 'Fix the benchmark' and editor.p.cursor == 17)
type_text(state, cx, ' now')
view = blocks.workers.view(state, cx)
editor = by_key(view, 'overseer-send-text')
assert(editor.p.text == 'Fix the benchmark now' and editor.p.cursor == 21)
assert(key(state, cx, 'tab', nil) == true and state.tab == 3)
press(state, cx, view, 'Send to coordinator', nil)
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
press(state, cx, view, 'Send to coordinator', nil)
assert(#posts == 2)
assert(string.find(view_text(blocks.workers.view(state, cx)), 'stale'))
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Edit & send', pair('coord-a', 'd2'))
for _ = 1, 17 do key(state, cx, 'backspace', nil) end
view = blocks.workers.view(state, cx)
assert(by_key(view, 'overseer-send-text').p.text == '')
press(state, cx, view, 'Send to coordinator', nil)
assert(#posts == 2)
assert(string.find(view_text(blocks.workers.view(state, cx)), 'Message is empty'))
assert(key(state, cx, 'escape', nil) == true)
view = blocks.workers.view(state, cx)
assert(by_key(view, 'overseer-send-text') == nil)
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

test('fleet Autopilot shares evidence on informed enable and saves later policy edits directly', () => run(`
local cx = new_cx()
local state = blocks.workers.init(cx)
local posts = {}
local current = session('coord-cfg', {generation = 2, pane = '6', provider = 'omp', state = 'off'})
local reject = nil
respond = function(method, path, body)
	if path == '/api/handoff/options' then return reply(200, {agents = {{id = 'omp', ready = true}, {id = 'ClAuDe', ready = true}}}) end
	if string.find(path, '/api/handoff/options?', 1, true) == 1 then return reply(200, {models = {}, efforts = {}}) end
	if method == 'GET' and string.find(path, '/api/overseer?', 1, true) == 1 then return reply(200, {sessions = {current}}) end
	if method == 'POST' and path == '/api/overseer' then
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
select_tab(state, cx, 'overseer')
local view = blocks.workers.view(state, cx)
press(state, cx, view, 'Enable Overseer', 'coord-cfg')
assert(#posts == 0)
view = blocks.workers.view(state, cx)
assert(not string.find(view_text(view), 'Enable Overseer') and not find_button(view, 'Configure'))
assert(by_key(view, 'overseer-cfg-mode').p.value == 'Autopilot')
assert(by_key(view, 'overseer-cfg-scope') == nil)
assert(string.find(by_key(view, 'overseer-cfg-advanced').p.label, 'Fleet · At checkpoints'))
assert(key(state, cx, 'tab', nil) == true and state.tab == 3)
assert(key(state, cx, 'escape', nil) == true)
view = blocks.workers.view(state, cx)
assert(by_key(view, 'overseer-config-editor') == nil)
press(state, cx, view, 'Enable Overseer', 'coord-cfg')
press(state, cx, blocks.workers.view(state, cx), 'Save', nil)
assert(#posts == 0 and string.find(view_text(blocks.workers.view(state, cx)), 'Choose a reviewer'))
change(state, cx, 'main.overseer.0.overseer-cfg-agent', 'ClAuDe')
press(state, cx, blocks.workers.view(state, cx), 'Save', nil)
assert(#posts == 0 and string.find(view_text(blocks.workers.view(state, cx)), 'Enter a model for Claude'))
focus(state, cx, 'main.overseer.0.overseer-field-model')
type_text(state, cx, 'sonnet')
focus(state, cx, 'main.overseer.0.overseer-field-effort')
type_text(state, cx, 'high')
view = blocks.workers.view(state, cx)
assert(not by_key(view, 'overseer-cfg-disclose') and not by_key(view, 'overseer-cfg-workspace').p.on)
assert(string.find(view_text(view), 'Claude (sonnet)', 1, true) and string.find(view_text(view), 'redacted session evidence'))
assert(key(state, cx, 'enter', nil) and #posts == 0)
press(state, cx, view, 'Enable & share')
assert(#posts == 1)
local config = posts[1].config
assert(posts[1].action == 'configure' and posts[1].coordinatorId == 'coord-cfg' and posts[1].generation == 2)
assert(config.scope == 'fleet' and config.mode == 'steer' and config.cadence == 'checkpoints')
assert(config.backend == 'acp' and config.agent == 'ClAuDe' and config.model == 'sonnet' and config.effort == 'high')
assert(config.rules == nil and config.maxCalls == nil and config.workspace == nil)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Config Autopilot · Fleet · At checkpoints'))
assert(find_button(view, 'Pause', 'coord-cfg'))
press(state, cx, view, 'Configure', 'coord-cfg')
view = blocks.workers.view(state, cx)
assert(not by_key(view, 'overseer-cfg-workspace').p.on and not find_button(view, 'Configure') and not find_button(view, 'Review'))
change(state, cx, 'main.overseer.0.overseer-cfg-advanced', true)
change(state, cx, 'main.overseer.0.overseer-cfg-guards', true)
change(state, cx, 'main.overseer.0.overseer-rule-retries', false)
focus(state, cx, 'main.overseer.0.overseer-field-maxCalls')
type_text(state, cx, '1.5')
press(state, cx, blocks.workers.view(state, cx), 'Save', nil)
assert(#posts == 1 and string.find(view_text(blocks.workers.view(state, cx)), 'whole number'))
key(state, cx, 'backspace', nil)
key(state, cx, 'backspace', nil)
type_text(state, cx, '0')
press(state, cx, blocks.workers.view(state, cx), 'Save', nil)
assert(#posts == 2)
local second = posts[2].config
assert(second.mode == 'enforce' and second.maxCalls == 10)
assert(second.rules and #second.rules == 5 and not table.find(second.rules, 'retries'))
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Autopilot %+ guards'))
press(state, cx, view, 'Configure', 'coord-cfg')
change(state, cx, 'main.overseer.0.overseer-cfg-advanced', true)
assert(by_key(blocks.workers.view(state, cx), 'overseer-cfg-guards').p.on)
change(state, cx, 'main.overseer.0.overseer-cfg-mode', 'Snitch')
assert(not by_key(blocks.workers.view(state, cx), 'overseer-cfg-guards'))
reject = 'Harness unavailable'
press(state, cx, blocks.workers.view(state, cx), 'Save', nil)
assert(#posts == 3 and posts[3].config.mode == 'advise')
assert(string.find(view_text(blocks.workers.view(state, cx)), 'Harness unavailable'))
`))

test('reviewer choices ignore late catalogs and require consent for workspace data', () => run(`
local cx = new_cx()
local state = blocks.workers.init(cx)
local current = session('coord')
local posts, delayed = {}, {}
local agents = {{id = 'extra', name = 'Extra', ready = true}, {id = 'OMP', ready = true}, {id = 'missing', ready = false}}
respond = function(method, path, body)
	if path == '/api/handoff/options' then return reply(200, {agents = agents}) end
	if path == '/api/handoff/options?agent=extra' then
		return function(callback) table.insert(delayed, callback) end
	end
	if path == '/api/handoff/options?agent=OMP' then return reply(200, {models = {{id = 'omp-only'}}}) end
	if method == 'GET' then return reply(200, {sessions = {current}}) end
	table.insert(posts, body.config)
	current.config, current.state = body.config, 'active'
	return reply(200, current)
end
local function view() return blocks.workers.view(state, cx) end
local function choose(field, value) change(state, cx, 'main.overseer.0.overseer-cfg-' .. field, value) end
select_tab(state, cx, 'overseer')
press(state, cx, view(), 'Enable Overseer')
local headers = requests[#requests].headers
assert(headers.authorization == 'Bearer host-secret' and not headers['x-tern-widget'])
local choices = by_key(view(), 'overseer-cfg-agent').p.options
assert(#choices == 2 and choices[1].value == 'extra' and choices[2].value == 'OMP' and choices[2].label == 'omp')
choose('agent', 'extra')
choose('agent', 'OMP')
assert(not string.find(by_key(view(), 'overseer-cfg-workspace').p.label, 'required'))
choose('workspace', true)
choose('model', 'omp-only')
assert(string.find(view_text(view()), 'omp Auto approves all tool calls', 1, true))
choose('agent', 'extra')
delayed[2](reply(200, {
	models = {{id = 'a', name = 'Model A', efforts = {'low', 'high'}}, {id = 'b'}},
	recent_models = {{agent = 'extra', model = 'a'}, {agent = 'extra', model = 'recent'}},
	efforts = {'medium'},
}))
delayed[1](reply(200, {models = {{id = 'stale'}}}))
local models = by_key(view(), 'overseer-cfg-model').p.options
assert(models[1].value == 'a' and models[2].value == 'b' and models[3].value == 'recent')
assert(not by_key(view(), 'overseer-cfg-workspace') and not by_key(view(), 'overseer-cfg-disclose'))
choose('model', 'a')
choose('effort', 'high')
assert(by_key(view(), 'overseer-cfg-effort').p.value == 'high')
choose('model', 'b')
local effort = by_key(view(), 'overseer-cfg-effort').p
assert(effort.value == effort.options[1].value and #effort.options == 2 and effort.options[2].value == 'medium')
choose('effort', 'medium')
local warning = view_text(view())
assert(string.find(warning, 'Extra (b)', 1, true) and string.find(warning, 'without redaction'))
assert(string.find(warning, 'run commands and edit files'))
press(state, cx, view(), 'Enable & share')
assert(#posts == 1 and posts[1].workspace == true and posts[1].agent == 'extra' and posts[1].model == 'b' and posts[1].effort == 'medium')
press(state, cx, view(), 'Configure')
delayed[3](reply(200, {agents = agents, models = {{id = 'new'}}, efforts = {'low'}}))
assert(not by_key(view(), 'overseer-cfg-workspace') and find_button(view(), 'Save'))
assert(by_key(view(), 'overseer-cfg-model').p.value == 'b' and by_key(view(), 'overseer-cfg-effort').p.value == 'medium')
choose('effort', 'low')
assert(find_button(view(), 'Save'))
choose('model', 'new')
press(state, cx, view(), 'Save')
assert(posts[2].workspace == true and posts[2].model == 'new')
press(state, cx, view(), 'Configure')
delayed[4](reply(200, {agents = agents}))
choose('agent', 'OMP')
assert(not by_key(view(), 'overseer-cfg-workspace').p.on)
choose('model', 'Custom model ID…')
type_text(state, cx, 'provider/model')
press(state, cx, view(), 'Save & share')
assert(posts[3].agent == 'OMP' and posts[3].workspace == nil)
press(state, cx, view(), 'Configure')
choose('model', 'Custom model ID…')
type_text(state, cx, 'provider/other')
choose('advanced', true)
choose('cadence', 'manual')
choose('scope', 'session')
press(state, cx, view(), 'Save')
assert(posts[4].scope == 'session' and posts[4].model == 'provider/other' and posts[4].cadence == 'manual')
press(state, cx, view(), 'Configure')
choose('advanced', true)
choose('scope', 'fleet')
assert(find_button(view(), 'Save & share'))
choose('scope', 'session')
choose('model', 'omp-only')
assert(find_button(view(), 'Save & share'))
choose('model', 'Custom model ID…')
type_text(state, cx, 'another/model')
assert(find_button(view(), 'Save & share') and string.find(view_text(view()), 'another/model', 1, true))
choose('model', 'provider/other')
assert(find_button(view(), 'Save'))
choose('workspace', true)
press(state, cx, view(), 'Save & share')
assert(posts[5].workspace == true and posts[5].agent == 'OMP')
press(state, cx, view(), 'Configure')
choose('local', true)
press(state, cx, view(), 'Save')
assert(posts[6].backend == 'local' and posts[6].workspace == nil and posts[6].agent == nil)
`))

test('delivery outcomes and partial usage flags are shown explicitly', () => run(String.raw`
local cx = new_cx()
local state = blocks.workers.init(cx)
local posts = {}
local function make(action, delivery)
	local s = session('coord-o', {
		generation = 2, pane = '5', provider = 'omp', state = 'active',
		config = {scope = 'session', mode = 'steer', cadence = 'checkpoints', backend = 'local', model = 'rules'},
		usage = {calls = 2, tokens = 1200, tokensUnknown = true, latencyMs = 420},
		history = {
			decision('q1', 'drift', 'Queued advice', 'ev', 'queued', {coordinatorId = 'coord-o', generation = 2}),
			decision('i1', 'drift', 'Injected advice', 'ev', 'injected', {coordinatorId = 'coord-o', generation = 2}),
			decision('x1', 'drift', 'Interrupted advice', 'ev', 'interrupted', {coordinatorId = 'coord-o', generation = 2}),
			decision('u1', 'drift', 'Unavailable advice', 'ev', 'unavailable', {coordinatorId = 'coord-o', generation = 2}),
			decision('o1', 'drift', 'Observed only', 'ev', 'observed', {coordinatorId = 'coord-o', generation = 2}),
			decision('v1', 'drift', 'Overridden finding', 'ev', 'overridden', {coordinatorId = 'coord-o', generation = 2}),
			decision('e1', 'drift', 'Correction still pending', 'ev', 'escalated', {coordinatorId = 'coord-o', generation = 2}),
			decision('r1', 'drift', 'Progress confirmed', 'ev', 'recovered', {coordinatorId = 'coord-o', generation = 2}),
			decision('p1', 'drift', 'Pending advice', 'ev', action or 'pending', {coordinatorId = 'coord-o', generation = 2}),
		},
	})
	if delivery then s.delivery = delivery end
	return s
end
local partial = session('coord-u', {
	generation = 1, pane = '6', provider = 'omp', state = 'off',
	usage = {calls = 1, tokens = 0, tokensUnknown = true, latencyMs = 0},
})
local missing = session('coord-m', {
	generation = 1, pane = '7', provider = 'omp', state = 'off',
	usage = {calls = 1, tokensUnknown = true, latencyMs = 0},
})
local current = make('pending')
respond = function(method, path, body)
	if method == 'GET' and string.find(path, '/api/overseer?', 1, true) == 1 then return reply(200, {sessions = {current, partial, missing}}) end
	if method == 'POST' and path == '/api/overseer' then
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
select_tab(state, cx, 'overseer')
local view = blocks.workers.view(state, cx)
local text = view_text(view)
assert(string.find(text, '1%.2k tokens %(partial%)'), text)
assert(string.find(text, '0 tokens %(partial%)'), text)
assert(string.find(text, 'tokens unknown'), text)
for _, label in ipairs({'Queued', 'Injected', 'Interrupted', 'Unavailable', 'Observed', 'Overridden', 'Escalated', 'Recovered'}) do
	assert(string.find(text, label), label)
end
for _, id in ipairs({'q1', 'i1', 'x1', 'u1', 'o1', 'v1', 'e1', 'r1'}) do
	assert(not find_button(view, 'Dismiss', pair('coord-o', id)))
	assert(not find_button(view, 'Edit & send', pair('coord-o', id)))
	assert(not find_button(view, 'Override', pair('coord-o', id)))
end
assert(find_button(view, 'Edit & send', pair('coord-o', 'p1')))
press(state, cx, view, 'Edit & send', pair('coord-o', 'p1'))
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Send to coordinator', nil)
assert(#posts == 1 and posts[1].action == 'send' and posts[1].id == 'p1')
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Overseer intervention queued'), view_text(view))
assert(string.find(view_text(view), 'Action queued'), view_text(view))
current = make('pending')
press(state, cx, view, 'Refresh', nil)
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Edit & send', pair('coord-o', 'p1'))
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Send to coordinator', nil)
assert(#posts == 2)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Overseer intervention unavailable'), view_text(view))
assert(string.find(view_text(view), 'Action unavailable'), view_text(view))
current = make('pending')
press(state, cx, view, 'Refresh', nil)
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Edit & send', pair('coord-o', 'p1'))
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Send to coordinator', nil)
assert(#posts == 3)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Overseer intervention injected'), view_text(view))
assert(string.find(view_text(view), 'Action injected'), view_text(view))
`))

test('configuration drafts reject stale generations and preserve passive policies', () => run(String.raw`
local cx = new_cx()
local state = blocks.workers.init(cx)
local posts = {}
local config = {scope = 'session', mode = 'observe', cadence = 'checkpoints', backend = 'local', model = 'rules', maxCalls = 10}
local sess_s = session('coord-s', {generation = 3, pane = '6', provider = 'omp', state = 'active', config = config})
local sess_n = session('coord-n', {generation = 5, pane = '7', provider = 'omp', state = 'off'})
respond = function(method, path, body)
	if method == 'GET' and string.find(path, '/api/overseer?', 1, true) == 1 then return reply(200, {sessions = {sess_s, sess_n}}) end
	if method == 'POST' and path == '/api/overseer' then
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
select_tab(state, cx, 'overseer')
local view = blocks.workers.view(state, cx)
press(state, cx, view, 'Configure', 'coord-s')
view = blocks.workers.view(state, cx)
assert(by_key(view, 'overseer-cfg-mode').p.value == 'Observe (passive)')
sess_s = session('coord-s', {generation = 4, pane = '6', provider = 'omp', state = 'active', config = config})
press(state, cx, view, 'Refresh', nil)
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Save', nil)
assert(#posts == 0)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'stale'), view_text(view))
assert(by_key(view, 'overseer-config-editor') ~= nil)
press(state, cx, view, 'Cancel', nil)
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Configure', 'coord-s')
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Save', nil)
assert(#posts == 1 and posts[1].action == 'configure' and posts[1].generation == 4)
assert(posts[1].config.mode == 'observe' and posts[1].config.maxCalls == 10)
view = blocks.workers.view(state, cx)
press(state, cx, view, 'Enable Overseer', 'coord-n')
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
press(state, cx, view, 'Enable Overseer', 'coord-n')
change(state, cx, 'main.overseer.0.overseer-cfg-local', true)
press(state, cx, blocks.workers.view(state, cx), 'Save', nil)
assert(#posts == 2 and posts[2].action == 'configure' and posts[2].coordinatorId == 'coord-n' and posts[2].generation == 6)
assert(posts[2].config.backend == 'local' and posts[2].config.model == 'rules')
`))

test('history stops when a full page repeats only known decisions', () => run(String.raw`
local cx = new_cx(8)
panes = {{pane = 7}, {pane = 8}}
local state = blocks.workers.init(cx)
local page = {}
for i = 20, 1, -1 do
	table.insert(page, decision('d' .. i, 'drift', 'Decision ' .. i, 'ev ' .. i, 'queued', {coordinatorId = 'coord-h'}))
end
local current = session('coord-h', {
	generation = 5, pane = '2', provider = 'omp', state = 'active',
	config = {scope = 'session', mode = 'observe', cadence = 'manual', backend = 'local', model = 'rules'},
	history = page,
})
respond = function(method)
	if method == 'GET' then return reply(200, {sessions = {current}}) end
	return reply(404, {error = 'unexpected'})
end
select_tab(state, cx, 'overseer')
press(state, cx, blocks.workers.view(state, cx), 'Load older decisions', nil)
assert(state.overseer.sessions[1].hasMore == false)
assert(not find_button(blocks.workers.view(state, cx), 'Load older decisions', nil))
`))

test('local rules omit harness settings and retain advanced worker configuration', () => run(String.raw`
local cx = new_cx()
local state = blocks.workers.init(cx)
local posts = {}
local current = session('coord-r', {
	generation = 2, pane = '6', provider = 'omp', state = 'active',
	workers = {{id = 'w1', name = 'Review'}},
	config = {
		scope = 'session', mode = 'advise', cadence = 'checkpoints', backend = 'acp', model = 'sonnet',
		agent = 'claude', effort = 'high', maxCalls = 7,
		rules = {'drift', 'retries'},
	},
})
respond = function(method, path, body)
	if path == '/api/handoff/options' or path == '/api/handoff/options?agent=omp' then
		return reply(200, {agents = {{id = 'omp', ready = true}}, models = {}})
	end
	if method == 'GET' and string.find(path, '/api/overseer?', 1, true) == 1 then return reply(200, {sessions = {current}}) end
	if method == 'POST' and path == '/api/overseer' then
		table.insert(posts, body)
		if body.action == 'configure' then current.config = body.config end
		return reply(200, current)
	end
	return reply(404, {error = 'unexpected'})
end
select_tab(state, cx, 'overseer')
local view = blocks.workers.view(state, cx)
press(state, cx, view, 'Configure', 'coord-r')
change(state, cx, 'main.overseer.0.overseer-cfg-advanced', true)
view = blocks.workers.view(state, cx)
assert(by_key(view, 'overseer-rule-drift').p.on == true)
assert(by_key(view, 'overseer-rule-retries').p.on == true)
assert(by_key(view, 'overseer-rule-test-tampering').p.on == false)
change(state, cx, 'main.overseer.0.overseer-rule-test-tampering', true)
change(state, cx, 'main.overseer.0.overseer-rule-retries', false)
change(state, cx, 'main.overseer.0.overseer-cfg-local', true)
change(state, cx, 'main.overseer.0.overseer-cfg-scope', 'worker')
change(state, cx, 'main.overseer.0.overseer-cfg-cadence', 'completion')
view = blocks.workers.view(state, cx)
assert(not by_key(view, 'overseer-field-model') and not by_key(view, 'overseer-cfg-disclose'))
press(state, cx, view, 'Save', nil)
assert(#posts == 0 and string.find(view_text(blocks.workers.view(state, cx)), 'Choose an attached worker'))
assert(by_key(view, 'overseer-cfg-worker').p.options[1].label == 'Review')
change(state, cx, 'main.overseer.0.overseer-cfg-worker', 'w1')
press(state, cx, blocks.workers.view(state, cx), 'Save', nil)
assert(#posts == 1 and posts[1].action == 'configure')
local config = posts[1].config
assert(config.backend == 'local' and config.model == 'rules' and config.agent == nil and config.effort == nil)
assert(config.scope == 'worker' and config.workerId == 'w1' and config.cadence == 'completion' and config.maxCalls == 7)
assert(config.rules and #config.rules == 2 and table.find(config.rules, 'test-tampering') and table.find(config.rules, 'drift'))
press(state, cx, blocks.workers.view(state, cx), 'Configure', 'coord-r')
change(state, cx, 'main.overseer.0.overseer-cfg-local', false)
view = blocks.workers.view(state, cx)
assert(not by_key(view, 'overseer-cfg-disclose'))
change(state, cx, 'main.overseer.0.overseer-cfg-agent', 'omp')
assert(by_key(blocks.workers.view(state, cx), 'overseer-field-model').p.text == '')
focus(state, cx, 'main.overseer.0.overseer-field-model')
type_text(state, cx, 'gpt-5')
press(state, cx, blocks.workers.view(state, cx), 'Save & share', nil)
assert(#posts == 2 and posts[2].config.backend == 'acp' and posts[2].config.model == 'gpt-5')
assert(posts[2].config.agent == 'omp' and posts[2].config.workerId == 'w1' and posts[2].config.maxCalls == 7)
`))

test('refresh drops displaced pending decisions and dismiss evicts an older decision omitted from the response', () => run(`
local cx = new_cx()
local state = blocks.workers.init(cx)
local head, older = {}, {}
local function item(i)
	return decision('d' .. i, 'drift', 'Decision ' .. i, 'ev', i <= 1 and 'pending' or 'queued', {coordinatorId = 'coord-h', generation = 5})
end
for i = 20, 1, -1 do table.insert(head, item(i)) end
local function snapshot(history)
	return session('coord-h', {
		generation = 5, pane = '2', provider = 'omp', state = 'active',
		config = {scope = 'session', mode = 'advise', cadence = 'manual', backend = 'local', model = 'rules'},
		history = history,
	})
end
local dismissed
respond = function(method, path, body)
	if method == 'POST' then
		dismissed = body.action == 'dismiss' and body.id
		return reply(200, snapshot(head))
	end
	return reply(200, {sessions = {snapshot(path == '/api/overseer?offset=20' and older or head)}})
end
local function view() return blocks.workers.view(state, cx) end
local target = pair('coord-h', 'd1')
select_tab(state, cx, 'overseer')
assert(find_button(view(), 'Dismiss', target))
older = {table.remove(head), item(0)}
table.insert(head, 1, item(21))
press(state, cx, view(), 'Refresh', nil)
assert(#state.overseer.sessions[1].history == 20 and not find_button(view(), 'Dismiss', target))
press(state, cx, view(), 'Load older decisions', nil)
press(state, cx, view(), 'Dismiss', target)
assert(dismissed == 'd1')
assert(not find_button(view(), 'Dismiss', target) and not find_button(view(), 'Edit & send', target))
assert(find_button(view(), 'Dismiss', pair('coord-h', 'd0')))
`))

test('history appends older decisions once and refresh retains pages while revalidating generations', () => run(String.raw`
local cx = new_cx()
local state = blocks.workers.init(cx)
local page0 = {}
for i = 20, 1, -1 do
	table.insert(page0, decision('d' .. i, 'drift', 'Decision ' .. i, 'ev ' .. i, i == 2 and 'pending' or 'queued', {coordinatorId = 'coord-h', generation = 5}))
end
local page1 = {
	page0[20],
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
		if path == '/api/overseer?offset=0' then return reply(200, {sessions = {hist_session(page0)}}) end
		if path == '/api/overseer?offset=20' then return reply(200, {sessions = {hist_session(page1)}}) end
		return reply(200, {sessions = {}})
	end
	if method == 'POST' and path == '/api/overseer' then
		table.insert(posts, body)
		return reply(200, hist_session(page0))
	end
	return reply(404, {error = 'unexpected'})
end
select_tab(state, cx, 'overseer')
local view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Decision 20'))
assert(find_button(view, 'Load older decisions', nil))
press(state, cx, view, 'Load older decisions', nil)
assert(#gets == 2 and gets[2] == '/api/overseer?offset=20')
assert(state.overseer.offset == 20)
local history = state.overseer.sessions[1].history
assert(#history == 22, tostring(#history))
assert(history[21].id == 'd0' and history[22].id == 'd-1')
assert(state.overseer.sessions[1].hasMore == false)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Decision %-1'))
assert(not find_button(view, 'Load older decisions', nil))
assert(find_button(view, 'Edit & send', pair('coord-h', 'd0')))
press(state, cx, view, 'Edit & send', pair('coord-h', 'd0'))
view = blocks.workers.view(state, cx)
assert(by_key(view, 'overseer-send-text').p.text == 'Decision 0')
page0[1].action = 'injected'
gets = {}
local poll = timers[#timers]
assert(poll and poll.ms == 5000)
poll.fn()
assert(#gets == 2 and gets[1] == '/api/overseer?offset=0' and gets[2] == '/api/overseer?offset=20', table.concat(gets, ','))
assert(state.overseer.offset == 20 and #state.overseer.sessions[1].history == 22)
view = blocks.workers.view(state, cx)
local text = view_text(view)
assert(string.find(text, 'Injected'), text)
assert(string.find(text, 'Decision 0') and string.find(text, 'Decision %-1'))
assert(by_key(view, 'overseer-send-text') and by_key(view, 'overseer-send-text').p.text == 'Decision 0')
assert(not find_button(view, 'Load older decisions', nil))
generation = 10
gets = {}
poll = timers[#timers]
poll.fn()
assert(#gets == 2 and gets[1] == '/api/overseer?offset=0' and gets[2] == '/api/overseer?offset=20', table.concat(gets, ','))
assert(state.overseer.sessions[1].generation == 10)
assert(state.overseer.offset == 20 and #state.overseer.sessions[1].history == 22)
view = blocks.workers.view(state, cx)
assert(by_key(view, 'overseer-send-text') and by_key(view, 'overseer-send-text').p.text == 'Decision 0')
press(state, cx, view, 'Send to coordinator', nil)
assert(#posts == 0)
assert(string.find(view_text(blocks.workers.view(state, cx)), 'stale'))
assert(by_key(blocks.workers.view(state, cx), 'overseer-send-text') == nil)
`))

test('broker errors, retry and tab cycling keep overseer usable', () => run(`
local cx = new_cx(9)
panes = {{pane = 7}, {pane = 8}, {pane = 9}}
local state = blocks.workers.init(cx)
local saved = broker_json
broker_json = ''
respond = function() return reply(500, {error = 'should not be called'}) end
select_tab(state, cx, 'overseer')
assert(#requests == 0)
local view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'Orchestration broker is not running'))
assert(find_button(view, 'Retry', nil))
assert(state.overseer.loading == false)
broker_json = saved
local current = session('coord-r', {
	generation = 1, pane = '9', provider = 'omp', state = 'active',
	config = {scope = 'session', mode = 'advise', cadence = 'manual', backend = 'local', model = 'rules'},
})
local fail = true
respond = function(method, path)
	if fail then return reply(500, {error = 'overseer unavailable'}) end
	return reply(200, {sessions = {current}})
end
press(state, cx, view, 'Retry', nil)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'overseer unavailable'))
assert(not find_button(view, 'Pause', 'coord-r'))
fail = false
press(state, cx, view, 'Retry', nil)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'omp · pane 9', 1, true))
assert(find_button(view, 'Pause', 'coord-r'))
fail = true
press(state, cx, view, 'Refresh', nil)
view = blocks.workers.view(state, cx)
assert(string.find(view_text(view), 'overseer unavailable') and string.find(view_text(view), 'omp · pane 9', 1, true))
local cx2 = new_cx(10)
panes = {{pane = 10}}
respond = function() return reply(200, {sessions = {}}) end
local state2 = blocks.workers.init(cx2)
assert(state2.tab == 1)
assert(key(state2, cx2, 'tab', nil) == true and state2.tab == 2)
assert(key(state2, cx2, 'tab', nil) == true and state2.tab == 3)
assert(state2.overseer.loaded == true)
assert(key(state2, cx2, 'tab', nil) == true and state2.tab == 4)
assert(key(state2, cx2, 'tab', nil) == true and state2.tab == 1)
assert(key(state2, cx2, 'tab', nil, {shift = true}) == true and state2.tab == 4)
assert(key(state2, cx2, 'tab', nil, {shift = true}) == true and state2.tab == 3)
assert(key(state2, cx2, 'tab', nil, {shift = true}) == true and state2.tab == 2)
`))
