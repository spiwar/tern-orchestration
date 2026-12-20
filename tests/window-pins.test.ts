import {test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {LuauState} from 'luau-web'

const plugin=readFileSync(new URL('../plugin/window.luau',import.meta.url),'utf8')
const harness=`
local function noop() end
local function identity(value) return value end
local commands, events, notes, requests = {}, {}, {}, {}
local pane_notes = {[1] = notes, [2] = {}}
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
			assert(#spec.ranges > 0 and #spec.ranges <= 16)
			renders += 1
			pane_notes[pane][spec.id] = spec
			return true
		end,
		unannotate = function(_, pane, id)
			if id then pane_notes[pane][id] = nil else table.clear(pane_notes[pane]) end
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
local function audit(pins, pane)
	handle({type = "annotations", pane = pane or "1", windowKey = "win", pins = pins}, cx)
end
local function clear(id)
	handle({type = "annotations_clear", pane = "1", windowKey = "win", id = id}, cx)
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

test('a shared badge opens both audit pins and the secondary mark opens its own actions',()=>run(`
local first = {id = "verified", badge = "✓ verified", note = "Verified live", quote = "Good thing we tested it live", tone = "success"}
local second = {id = "bug", badge = "! click me", note = "Investigate", quote = "caught a huge real-world bug", tone = "warning", look = "highlight"}
surface = {surface = {id = "chat"}, main = {id = "message", k = "md", p = {text = first.quote .. " and " .. second.quote}}}
audit({first})
assert(notes.verified.badge == first.badge and click("verified", nil) and menu[1].detail == first.note)
audit({second})
local a, b = notes.verified, notes.bug
assert(a.badge == "2 pins" and b.badge == nil)
assert(a.look == "underline" and a.tone == "success" and a.title == first.note)
assert(b.look == "highlight" and b.tone == "warning" and b.title == second.note)
assert(a.ranges[1].from == 0 and a.ranges[1].to == #first.quote)
assert(b.ranges[1].from == #first.quote + 5 and b.ranges[1].to == #surface.main.p.text)
assert(click("verified", nil) and #menu == 2)
assert(menu[1].label == first.badge and menu[1].detail == first.quote)
assert(menu[2].label == second.badge and menu[2].detail == second.quote)
assert(click("verified", first.badge) and menu[1].detail == first.note)
assert(click("verified", second.badge) and menu[1].detail == second.note)
assert(click("bug", nil) and menu[1].detail == second.note)
assert(click("verified", {second.badge, "Clear pin"}))
assert(not notes.bug and notes.verified.badge == first.badge)
assert(click("verified", nil) and menu[1].detail == first.note)
`))

test('group counts survive replacement, promotion, moving a pin and clearing the whole pane',()=>run(`
surface = {surface = {id = "chat"}, main = {k = "col", c = {
	{id = "one", k = "text", p = {text = "first second third"}},
	{id = "two", k = "code", p = {text = "fourth fifth"}},
}}}
local function pin(id, quote)
	return {id = id, badge = "Review " .. quote, note = "Check " .. quote, quote = quote}
end
audit({pin("a", "first"), pin("b", "second"), pin("c", "third"), pin("d", "fourth")})
assert(notes.a.badge == "3 pins" and not notes.b.badge and not notes.c.badge)
assert(notes.d.badge == "Review fourth")
clear("a")
assert(not notes.a and notes.b.badge == "2 pins" and not notes.c.badge)
audit({pin("b", "first"), pin("c", "second")})
assert(notes.b.badge == "2 pins" and not notes.c.badge)
assert(click("b", nil) and #menu == 2 and menu[1].label == "Review first" and menu[2].label == "Review second")
assert(notes.b.ranges[1].from == 0 and notes.c.ranges[1].from == 6)
audit({pin("b", "fifth")})
assert(notes.c.badge == "Review second" and notes.d.badge == "2 pins" and not notes.b.badge)
assert(click("d", "Review fifth") and menu[1].detail == "Check fifth")
clear("d")
assert(notes.b.badge == "Review fifth" and notes.b.ranges[1].node == "two")
clear(nil)
assert(not next(notes) and not click("b", nil))
audit({pin("a", "first")})
assert(notes.a.badge == "Review first")
`))

test('pane and surface isolate groups with identical node ids',()=>run(`
surface = {surface = {id = "chat"}, main = {id = "shared", k = "text", p = {text = "alpha beta"}}}
local a = {id = "a", badge = "A", note = "first", quote = "alpha"}
local b = {id = "b", badge = "B", note = "second", quote = "beta"}
audit({a})
audit({a}, "2")
surface.surface.id = "other"
audit({b})
assert(notes.a.badge == "A" and notes.b.badge == "B" and pane_notes[2].a.badge == "A")
surface.surface.id = "chat"
audit({b})
assert(notes.a.badge == "2 pins" and not notes.b.badge and pane_notes[2].a.badge == "A")
clear(nil)
assert(pane_notes[2].a.badge == "A")
`))

test('a stale group picker cannot act on a replacement pin and rejected annotations do not change membership',()=>run(`
surface = {surface = {id = "chat"}, main = {id = "message", k = "text", p = {text = "alpha beta gamma"}}}
local a = {id = "a", badge = "A", note = "first", quote = "alpha"}
local b = {id = "b", badge = "B", note = "second", quote = "beta"}
audit({a})
local annotate = cx.session.annotate
cx.session.annotate = function() return false end
audit({b})
assert(notes.a.badge == "A" and not notes.b and not click("b", nil))
cx.session.annotate = annotate
audit({b})
local pick, select_second = cx.pick
cx.pick = function(_, options)
	return {next = function(_, callback)
		select_second = function() callback(options.items[2], nil, cx) end
	end}
end
assert(click("a", nil))
cx.pick = pick
audit({{id = "b", badge = "New", note = "replacement", quote = "gamma"}})
choice = "Clear pin"
select_second()
assert(notes.b and notes.a.badge == "2 pins")
assert(click("a", "New") and menu[1].detail == "replacement")
`))

test('a multi-node selection shares badges with pins on later nodes and counts repeated ranges once',()=>run(`
local first = {node = "first", from = 0, to = 3, of = "drawn"}
local last = {node = "last", from = 0, to = 3, of = "drawn"}
local extra = {node = "last", from = 4, to = 8, of = "drawn"}
selection = {text = "one two more", source = {surface = "chat", ranges = {first, last, extra}}}
choice = "Peer"
commands.peer_selection(cx)
local id = "ppin:m"
assert(notes[id].badge == "↗ Peer")
surface = {surface = {id = "chat"}, main = {k = "col", c = {
	{id = "first", k = "text", p = {text = "one"}},
	{id = "last", k = "text", p = {text = "two more"}},
}}}
audit({{id = "end", badge = "End", note = "second", quote = "two"}})
assert(notes["end"].badge == "2 pins" and not notes[id].badge and #notes[id].ranges == 3)
assert(click("end", "↗ Peer") and menu[1].label == "Focus peer tab")
audit({{id = "start", badge = "Start", note = "first", quote = "one"}})
assert(notes.start.badge == "2 pins" and notes["end"].badge == "2 pins" and not notes[id].badge)
assert(click("start", nil) and #menu == 2 and menu[2].label == "↗ Peer")
clear("end")
assert(notes.start.badge == "2 pins" and not notes[id].badge)
clear("start")
assert(notes[id].badge == "↗ Peer" and #notes[id].ranges == 3)
`))

test('mixed groups retain selection ranges and restore the latest worker status without redundant renders',()=>run(`
selection, choice = passage, "Peer"
commands.peer_selection(cx)
choice = "Default worker"
commands.delegate_selection(cx)
local id = "wpin:w"
assert(notes["ppin:m"].badge == "2 pins" and not notes[id].badge and #notes[id].ranges == 16)
local worker = {id = "w", agent = "agent", name = "Alice", pane = "1", windowKey = "win", status = "running", waiting = true}
snapshot({worker})
assert(notes[id].tone == "warning" and not notes[id].badge)
local count = renders
snapshot({worker})
assert(renders == count)
assert(click("ppin:m", "↗ Peer") and menu[1].label == "Focus peer tab")
assert(click("ppin:m", "! Alice · input") and menu[2].label == "Review / Answer")
clear("ppin:m")
assert(notes[id].badge == "! Alice · input")
assert(click(id, "Review / Answer") and requests["/api/widget/action"].body.workerId == "w")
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
