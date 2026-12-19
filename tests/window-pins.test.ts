import {test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {LuauState} from 'luau-web'

const plugin=readFileSync(new URL('../plugin/window.luau',import.meta.url),'utf8')
const harness=`
local function noop() end
local function identity(value) return value end
local commands, events, notes, requests = {}, {}, {}, {}
local renders, selection, surface, toast, choice, prompt, menu, focused = 0, nil, nil, nil, nil, nil, nil, 1
local cx
cx = {
	agents = {list = function() return {} end},
	window_key = function() return "win" end,
	session = {
		focused = function() return focused end,
		panes = function() return {} end,
		pane = function() return {} end,
		selection = function() return selection end,
		surface = function(_, _, opts)
			if opts and opts.root and type(surface) == "table" and surface.roots then
				return {surface = surface.surface, main = surface.roots[opts.root]}
			end
			return surface
		end,
		annotate = function(_, pane, spec)
			assert(pane == 1 and #spec.ranges > 0 and #spec.ranges <= 16)
			renders += 1
			notes[spec.id] = spec
			return true
		end,
		unannotate = function(_, pane, id)
			if id then notes[id] = nil else table.clear(notes) end
			return true
		end,
	},
	layout = {focus = function(_, pane) focused = pane end},
	toast = function(_, _, text) toast = text end,
	pick = function(_, options)
		menu = options.items
		local want = type(choice) == "table" and table.remove(choice, 1) or choice
		return {next = function(_, callback)
			for _, item in ipairs(options.items) do
				if want == item.label then callback(item, nil, cx); return end
			end
		end}
	end,
	prompt = function(_, options)
		prompt = options
		return {next = function(_, callback) callback(options.value or "", nil, cx) end}
	end,
}
local replies = {
	["/api/handoff/options?window_key=win"] = {agents = {
		{ready = false, name = "Offline"}, {ready = true, source = "native", name = "Native"},
		{ready = true, name = "Agent", id = "agent"},
	}},
	["/api/handoff/options?defaults=1&agent=agent&window_key=win"] = {
		models = {{id = "gpt-6.3-astra", name = "GPT-6.3 Astra"}},
		efforts = {"medium", "high"},
	},
	["/api/window/delegate"] = {worker_id = "w", name = "Alice"},
	["/api/sessions"] = {sessions = {{id = "me"}, {id = "peer", name = "Peer", provider = "claude"}}},
	["/api/window/message"] = {message_id = "m", to_name = "Peer", to_pane = "2", to_coordinator_id = "peer"},
	["/api/coordinators/validate"] = {ok = true},
	["/api/widget/action"] = {ok = true},
	["/window/event"] = {},
}
local tern = {
	command = function(c) commands[c.id] = c.run end,
	on = function(name, callback) events[name] = callback end,
	route = {link = noop}, chrome = {widget = noop, refresh = noop},
	timer = noop, override = noop, css = noop, now = function() return 100 end,
	plugin = {data = ""}, fs = {read = function() return {url = "", hostToken = "host"} end},
	json = {decode = identity, encode = identity},
	fetch = function(path, options, callback)
		requests[path] = options
		callback({status = 200, body = assert(replies[path], path)}, cx)
	end,
}
`
const setup=`
window_key = "win"
local me = {id = "me", pane = "1", windowKey = "win", generation = 7, provider = "codex"}
local peer = {id = "peer", pane = "2", windowKey = "win", generation = 8, provider = "claude"}
local function snapshot(active, recent, recoverable)
	handle({type = "snapshot", bindings = {me,peer}, attached = {}, workers = active, recent = recent, recoverable = recoverable}, cx)
end
snapshot()
local function click(id, label)
	choice = label
	return events.annotation({act = "click", pane = 1, id = id}, cx)
end
local ranges = {}
for i = 1, 17 do table.insert(ranges, {node = tostring(i), from = 0, to = 4, of = "drawn", text = "word"}) end
local passage = {text = "one\\ntwo", source = {surface = "chat", ranges = ranges}}
`
async function run(script:string){
 const state=await LuauState.createAsync()
 try{
  await state.loadstring([harness,plugin,setup,script].join('\n'),'window-pins',true)()
 }finally{state.destroy()}
}

test('selection requires text and control, delegates with bounded ranges, and updates changed worker badges only',()=>run(`
commands.delegate_selection(cx)
assert(toast == "Highlight text in a chat first")
selection = passage
me.readOnly = true
commands.delegate_selection(cx)
assert(toast == "Focus a session you control" and next(requests) == nil)
me.readOnly = false
choice = {"Agent", "GPT-6.3 Astra", "high"}
commands.delegate_selection(cx)
local request = requests["/api/window/delegate"]
assert(request.headers["x-tern-generation"] == "7" and request.headers["x-tern-pane"] == "1")
assert(request.body.agent == "agent" and request.body.model == "gpt-6.3-astra" and request.body.effort == "high")
assert(request.body.task == "Review the highlighted passage.\\n\\n> one\\n> two")
local id = "wpin:w"
local note = notes[id]
assert(#note.ranges == 16 and not note.ranges[1].text and note.surface == "chat")
assert(note.look == "highlight" and note.badge == "→ Alice · running")
local w = {id = "w", agent = "agent", name = "Alice", pane = "1", windowKey = "win", status = "queued"}
snapshot({w})
w.status = "running"
snapshot({w})
assert(renders == 1)
w.waiting = true
snapshot({w})
assert(notes[id].badge == "! Alice · input" and notes[id].tone == "warning")
assert(click(id, "Review / Answer") and requests["/api/widget/action"].body.action == "review")
w.waiting, w.interrupted = false, true
snapshot(nil, nil, {w})
assert(notes[id].badge == "! Alice · paused")
w.interrupted = false
for status, tone in pairs({done = "success", stopped = "muted", failed = "error"}) do
	w.status, w.summary = status, "Summary " .. status
	snapshot(nil, {w})
	assert(notes[id].look == "underline" and notes[id].tone == tone and notes[id].title == w.summary)
	snapshot(nil, {w})
end
assert(renders == 6)
click(id, "Clear pin")
assert(not notes[id] and not click(id, "Clear pin"))
`))

test('peer selection filters self, quotes every line and focuses the validated destination',()=>run(`
selection, choice = passage, "Peer"
commands.peer_selection(cx)
assert(#menu == 1)
local request = requests["/api/window/message"]
assert(request.body.to == "peer" and request.body.message == "> one\\n> two")
assert(notes["ppin:m"].badge == "↗ Peer" and notes["ppin:m"].tone == "info")
assert(click("ppin:m", "Focus peer tab") and focused == 2)
focused = 1
commands.clear_pins(cx)
assert(not next(notes) and not click("ppin:m", "Focus peer tab"))
replies["/api/sessions"] = {sessions = {{id = "me"}}}
commands.peer_selection(cx)
assert(toast == "No other live peer sessions")
`))

test('audit pins use newest literal matches, original UTF-8 byte offsets, full notes and scoped cleanup',()=>run(`
surface = {surface = {id = "chat"}, main = {k = "col", c = {
	{id = "old", k = "text", p = {text = "a.*\\nb"}},
	{id = "new", k = "md", p = {text = "🧭\\r\\na.*\\r\\nb!"}},
	{id = "code", k = "code", p = {spans = {{t = "éx"}, "y"}}},
}}}
local note = string.rep("文", 300)
local event = {type = "annotations", pane = "1", windowKey = "win", workerName = "Reviewer", pins = {
	{id = "one", badge = "First", note = note, quote = "a.*\\nb"},
	{id = "two", badge = "Second", note = "Check", quote = "xy"},
	{id = "missing", badge = "Absent", note = "No match", quote = "a.+"},
}}
handle(event, cx)
assert(renders == 2 and utf8.len(notes.one.title) == 200)
local a, b = notes.one.ranges[1], notes.two.ranges[1]
assert(a.node == "new" and a.of == "source" and a.from == 6 and a.to == 12)
assert(b.node == "code" and b.of == "drawn" and b.from == 2 and b.to == 4)
assert(not events.annotation({act = "enter", pane = 1, id = "one"}, cx))
assert(click("one", nil) and menu[1].detail == note and menu[1].label == "Reviewer")
local pick = cx.pick
cx.pick = function(self, opts)
	if opts.items[1].label == "Default worker" then choice = "Default worker" end
	return pick(self, opts)
end
click("one", "Fix with worker…")
assert(prompt.value == note and requests["/api/window/delegate"].body.task == note .. "\\n\\n> a.*\\n> b")
handle({type = "annotations_clear", pane = "1", windowKey = "other"}, cx)
assert(notes.one)
handle({type = "annotations_clear", pane = "1", windowKey = "win", id = "one"}, cx)
assert(not notes.one and notes.two)
click("two", "Clear all pins in chat")
assert(not next(notes))
handle(event, cx)
events.pane_closed({pane = 1}, cx)
assert(not click("one", "Clear pin"))
handle(event, cx)
events.unload({}, cx)
assert(not next(notes))
surface = {
	surface = {id = "chat"},
	main = {id = "root", k = "col", c = {
		{id = "turn-old", k = "col", more = 10},
		{id = "turn-new", k = "col", more = 4},
	}},
	roots = {
		["turn-new"] = {id = "turn-new", k = "col", c = {{id = "latest-md", k = "md", p = {text = "Deep recent quote"}}}},
	},
}
handle({type = "annotations", pane = "1", windowKey = "win", pins = {{id = "deep", badge = "Deep", note = "Found", quote = "Deep recent quote"}}}, cx)
assert(notes.deep and notes.deep.ranges[1].node == "latest-md" and notes.deep.ranges[1].from == 0 and notes.deep.ranges[1].to == 17)
surface = {
	surface = {id = "acp"},
	main = {id = "main", k = "col", more = 1500, c = {{id = "main.e581-5", k = "col", more = 3}}},
	roots = {
		["main.e582"] = {id = "main.e582", k = "col", c = {}},
		["main.e583-0"] = {id = "main.e583-0", k = "col", c = {}},
		["main.e583-3"] = {id = "main.e583-3", k = "col", c = {}},
		["main.e583-19"] = {id = "main.e583-19", k = "col", c = {{id = "tail-md", k = "md", p = {text = "Past five thousand children"}}}},
		["main.e584"] = {id = "main.e584", k = "col", c = {{id = "user-md", k = "md", p = {text = "what?"}}}},
	},
}
handle({type = "annotations", pane = "1", windowKey = "win", pins = {{id = "tail", badge = "Tail", note = "Reached", quote = "Past five thousand children"}}}, cx)
assert(notes.tail and notes.tail.ranges[1].node == "tail-md" and notes.tail.ranges[1].from == 0 and notes.tail.ranges[1].to == 27)
`))
