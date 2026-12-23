import {test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {LuauState} from 'luau-web'

const plugin=readFileSync(new URL('../plugin/window.luau',import.meta.url),'utf8')
const harness=`
local function noop() end
local function identity(value) return value end
local commands, events, notes, requests = {}, {}, {}, {}
local sheets, css_calls, refreshes = {}, {}, 0
local pane_notes = {[1] = notes, [2] = {}}
local renders, selection, surface, toast, choice, prompt, menu, focused = 0, nil, nil, nil, nil, nil, nil, 1
local cx
cx = {
	agents = {list = function() return {} end},
	hosts = {current = function() return {kind = "local"} end},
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
	toast = function(self, _, text, detail) toast, self.detail = text, detail end,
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
	["/window/event"] = {ok = true},
}
local tern = {
	command = function(c)
		assert(c.description and #c.description > 0 and not string.find(c.description, "\\n"))
		commands[c.id] = c.run
	end,
	on = function(name, callback) events[name] = callback end,
	route = {link = function(callback) events.link = callback end},
	chrome = {widget = function(_, def) events.render = def.render end, refresh = function() refreshes += 1 end},
	sha256 = function(input) return string.format("%x", input[4]) end,
	timer = noop, override = noop, now = function() return 100 end,
	css = function(name, css)
		css_calls[name] = (css_calls[name] or 0) + 1
		sheets[name] = css
	end,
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
  await state.loadstring([harness,plugin,'return (function()',setup,script,'end)()'].join('\n'),'window-pins',true)()
 }finally{state.destroy()}
}

const paneHarness=`
local panes = {
	[1] = {pane = 1, program = "agent", kind = "agent"},
	[2] = {pane = 2, program = "agent", kind = "agent"},
}
local scans, probes, lists = 0, 0, 0
local agents, surfaces = {}, {}
cx.session.panes = function()
	scans += 1
	local all = {}
	for _, pane in pairs(panes) do table.insert(all, pane) end
	return all
end
cx.session.pane = function(_, id) return panes[id] end
cx.agents.list = function()
	lists += 1
	return agents
end
cx.session.surface = function(_, id, opts)
	probes += 1
	assert(opts.nodes == 1 and opts.depth == 0)
	return surfaces[id]
end
local function focus(id)
	focused = id
	events.focus({pane = id}, cx)
end
`

test('pane creation adopts only a live local pane and waits for a fresh binding before control or wake delivery',()=>run(paneHarness+`
local foreign = table.clone(peer)
foreign.windowKey = "source"
local here = {kind = "local", panes = {1}}
local remote = {kind = "remote", panes = {2}}
cx.hosts.current = function() return remote end
cx.hosts.list = function() return {remote, here} end
local function created() events.pane_created({pane = 2}, cx) end
local info = panes[2]
panes[2] = nil
handle({type = "status_snapshot", bindings = {me, foreign}}, cx)
created()
panes[2] = info
created()
here.panes, remote.panes = {1, 2}, {}
info.exited = true
created()
assert(not requests["/window/event"])
info.exited = false
created()
local request = requests["/window/event"]
local body = request.body
assert(request.method == "POST" and request.headers.authorization == "Bearer host")
assert(body.kind == "pane_adopted" and body.windowKey == "win")
assert(body.ev.pane == "2" and body.ev.coordinatorId == "peer" and body.ev.generation == 8 and body.ev.previousWindowKey == "source")
focus(2)
selection, choice = passage, "Default worker"
commands.delegate_selection(cx)
assert(toast == "Focus a session you control" and not requests["/api/window/delegate"])
local asked
agents = {{pane = 2, state = "idle"}}
cx.agents.ask = function(_, pane, text) asked = {pane, text}; return true end
tern.timer = function() return {cancel = noop} end
local wake = {id = "approval", coordinatorId = "peer", generation = 8, pane = "2", text = "Review request"}
handle({type = "wake_coordinator", wake = wake}, cx)
try_flush("2", cx)
assert(not asked)
handle({type = "status_snapshot", bindings = {me, peer}}, cx)
try_flush("2", cx)
assert(asked[1] == 2 and asked[2] == wake.text and requests["/window/event"].body.kind == "wake_delivered")
commands.delegate_selection(cx)
assert(requests["/api/window/delegate"].headers["x-tern-generation"] == "8")
`))

test('snapshot adoption handles late bindings and reconnects without scanning hosts on focus or unchanged updates',()=>run(paneHarness+`
local inventories = 0
cx.hosts.list = function()
	inventories += 1
	return {{kind = "local", panes = {1, 2}}}
end
events.pane_created({pane = 2}, cx)
assert(not requests["/window/event"] and inventories == 0)
local foreign = table.clone(peer)
foreign.windowKey, foreign.readOnly = "old", true
local function update(kind)
	handle({type = kind, bindings = {me, table.clone(foreign)}}, cx)
end
update("status_snapshot")
local event = requests["/window/event"].body
assert(event.kind == "pane_adopted" and event.ev.previousWindowKey == "old" and event.ev.generation == 8)
requests["/window/event"] = nil
focus(2)
update("status_snapshot")
assert(inventories == 1 and not requests["/window/event"])
update("snapshot")
assert(inventories == 2 and requests["/window/event"].body.ev.pane == "2")
foreign.generation, foreign.windowKey = 9, "new"
update("status_snapshot")
assert(requests["/window/event"].body.ev.generation == 9 and requests["/window/event"].body.ev.previousWindowKey == "new")
foreign.windowKey = "win"
update("status_snapshot")
selection, choice = passage, "Default worker"
commands.delegate_selection(cx)
assert(toast == "Focus a session you control" and not requests["/api/window/delegate"])
panes[2] = nil
events.pane_closed({pane = 2}, cx)
foreign.windowKey = "elsewhere"
update("snapshot")
events.pane_created({pane = 2}, cx)
assert(requests["/window/event"].body.kind == "pane_closed")
`))

test('the first window can adopt and navigate in either direction without inferring missing keys',()=>run(paneHarness+`
cx.hosts.list = function() return {{kind = "local", panes = {1, 2}}} end
local foreign = table.clone(peer)
local function update(key)
	foreign.windowKey = key
	handle({type = "status_snapshot", bindings = {me, table.clone(foreign)}}, cx)
end
update(nil)
update(false)
update(" ")
update("@coordinator:peer")
assert(not requests["/window/event"])
update("")
local out = requests["/window/event"].body
assert(out.kind == "pane_adopted" and out.windowKey == "win" and out.ev.previousWindowKey == "")
local args
tern.getenv = noop
tern.process = {run = function(argv) args = argv end}
go_to(read_broker(), focus_scope(cx), cx, "2", "", foreign)
assert(args[2] == "focus" and args[3] == "2" and args[4] == "--window" and args[5] == "")
assert(requests["/api/coordinators/validate"].body.windowKey == "")
window_key, me.windowKey = "", ""
cx.window_key = function() return "" end
update("win")
local back = requests["/window/event"].body
assert(back.kind == "pane_adopted" and back.windowKey == "" and back.ev.previousWindowKey == "win")
update("")
go_to(read_broker(), focus_scope(cx), cx, "2", "", foreign)
assert(focused == 2)
`))

const adoptionHarness=paneHarness+`
local retries, claims, localPanes = {}, {}, {1, 2}
cx.hosts.list = function() return {{kind = "local", panes = localPanes}} end
tern.timer = function(delay, callback)
	local timer = {delay = delay, fire = function() callback(cx) end, cancel = function(self) self.cancelled = true end}
	table.insert(retries, timer)
	return timer
end
local fetch = tern.fetch
tern.fetch = function(path, options, callback)
	if path == "/window/event" and options.body.kind == "pane_adopted" then
		table.insert(claims, {stamp = options.body.ev, finish = callback})
	else
		fetch(path, options, callback)
	end
end
local foreign = table.clone(peer)
foreign.windowKey = ""
local function update(kind)
	handle({type = kind or "status_snapshot", bindings = {me, table.clone(foreign)}}, cx)
end
update()
`

test('transient adoption failures retry with capped backoff and a single claim per stamp',()=>run(adoptionHarness+`
for i, delay in ipairs({250, 500, 1000, 2000, 4000, 4000}) do
	events.pane_created({pane = 2}, cx)
	assert(#claims == i and claims[i].stamp.previousWindowKey == "")
	claims[i].finish({status = i == 1 and 0 or 503, body = ""})
	update()
	events.pane_created({pane = 2}, cx)
	assert(#claims == i and #retries == i and retries[i].delay == delay)
	retries[i].fire()
end
claims[7].finish({status = 200, body = {ok = true}})
events.pane_created({pane = 2}, cx)
update()
assert(#claims == 7 and #retries == 6)
`))

test('retry requires a live pane on the local host and stops on removal or unload',()=>run(adoptionHarness+`
claims[1].finish({status = 503})
localPanes = {1}
retries[1].fire()
assert(#claims == 1)
localPanes = {1, 2}
events.pane_created({pane = 2}, cx)
claims[2].finish({status = 0})
panes[2].exited = true
retries[2].fire()
assert(#claims == 2)
panes[2].exited = false
events.pane_created({pane = 2}, cx)
claims[3].finish({status = 503})
events.pane_closed({pane = 2}, cx)
retries[3].fire()
assert(retries[3].cancelled and #claims == 3)
events.pane_created({pane = 2}, cx)
claims[4].finish({status = 503})
events.unload(nil, cx)
retries[4].fire()
assert(retries[4].cancelled and #claims == 4)
`))

test('new stamps and reconnects invalidate delayed adoption callbacks and timers',()=>run(adoptionHarness+`
claims[1].finish({status = 0})
foreign.generation += 1
update()
retries[1].fire()
assert(retries[1].cancelled and #claims == 2 and claims[2].stamp.generation == 9)
update("snapshot")
claims[2].finish({status = 503})
assert(#claims == 3 and #retries == 1)
claims[3].finish({status = 429})
update("snapshot")
retries[2].fire()
assert(retries[2].cancelled and #claims == 4)
claims[4].finish({status = 200, body = {ok = false}})
assert(#retries == 2)
`))

test('known tab switches preserve the current worker group without style, surface or window scans',()=>run(paneHarness+`
me.model, peer.model, peer.readOnly = "gpt-5", "claude-opus", true
me.state, peer.state = "attached", "attached"
local function attached()
	handle({type = "snapshot", bindings = {me, peer}, attached = {me, peer}}, cx)
end
attached()
assert(probes == 0 and css_calls["pane-icons"] == 1)
assert(string.find(sheets["pane-icons"], "openai.svg", 1, true))
assert(string.find(sheets["pane-icons"], "anthropic.svg", 1, true))
local function current(id, tone)
	local card = events.render({pane = id}).card
	assert(card[2].text == "Current tab" and card[3].tone == tone)
end
table.clear(css_calls)
scans, lists, refreshes = 0, 0, 0
for i = 1, 5 do
	focus(2)
	current(2, "muted")
	focus(1)
	current(1, "accent")
end
assert(not next(css_calls) and probes == 0 and scans == 0 and lists == 0 and refreshes == 0)
focus(2)
attached()
assert(not next(css_calls) and probes == 0)
`))

test('paginated worker cards can promote any attached group without resubmitting styles',()=>run(paneHarness+`
local attached = {}
for i = 1, 26 do
	panes[i] = {pane = i, kind = "agent", program = "agent"}
	attached[i] = {id = "owner" .. i, pane = tostring(i), windowKey = "win", generation = 1,
		provider = "codex", model = "gpt-5", state = "attached"}
end
local data = {type = "snapshot", bindings = attached, attached = attached}
handle(data, cx)
assert(string.find(sheets["worker-card"], 'data-id="c:owner26:1"', 1, true))
table.clear(css_calls)
focus(26)
local card = events.render({pane = 26}).card
assert(card[3].id == "c:owner26:1" and card[3].tone == "accent")
assert(card[#card - 1].id == "pages")
handle(data, cx)
focus(1)
assert(not next(css_calls) and probes == 0)
`))

test('worker card styles are submitted once per changed sheet across snapshots and focus',()=>run(paneHarness+`
assert(css_calls["worker-card"] == 1)
snapshot()
focus(2)
focus(1)
assert(css_calls["worker-card"] == 1)
local w = {id = "w", agent = "codex", name = "Alice", pane = "1", windowKey = "win", status = "running"}
snapshot({w})
assert(css_calls["worker-card"] == 2 and string.find(sheets["worker-card"], "Running", 1, true))
focus(2)
snapshot({w})
focus(1)
assert(css_calls["worker-card"] == 2)
w.waiting = true
snapshot({w})
snapshot({w})
assert(css_calls["worker-card"] == 3 and string.find(sheets["worker-card"], "Waiting", 1, true))
assert(probes == 0 and css_calls["pane-icons"] == 1)
`))

test('provider discovery prefers command metadata and caches negative terminal probes',()=>run(paneHarness+`
panes[3] = {pane = 3, program = "tern", args = {"acp", "agy"}}
panes[4] = {pane = 4, kind = "agent", program = "agent"}
panes[5] = {pane = 5, kind = "terminal", program = "shell", running = {line = "tern acp copilot", ms = 10}}
panes[6] = {pane = 6, kind = "terminal", program = "shell"}
panes[7] = {pane = 7, kind = "browser"}
panes[8] = {pane = 8, kind = "agent", agent = {command = "tern acp gemini"}}
agents[1] = {pane = 4, command = "tern acp devin"}
snapshot()
assert(probes == 1 and lists == 1)
for _, file in ipairs({"google-antigravity.svg", "devin.svg", "github-copilot.svg", "gemini.svg"}) do
	assert(string.find(sheets["pane-icons"], file, 1, true))
end
panes[5].running.ms = 20
local before = lists
for i = 1, 7 do focus(i) end
assert(lists == before)
snapshot()
assert(probes == 1 and css_calls["pane-icons"] == 1)
panes[6].running = {line = "tern acp zcode"}
focus(6)
assert(probes == 1 and string.find(sheets["pane-icons"], "zai.svg", 1, true))
agents[1].command = "omp"
events.agent_state({pane = 4, new = "idle"}, cx)
assert(probes == 1 and string.find(sheets["pane-icons"], "omp.svg", 1, true))
`))

test('Vibe commands and ACP surface titles use the Mistral icon',()=>run(paneHarness+`
panes[3] = {pane = 3, program = "tern", args = {"acp", "vibe"}}
snapshot()
assert(probes == 0 and string.find(sheets["pane-icons"], "mistral.svg", 1, true))
events.pane_closed({pane = 3}, cx)
panes[3] = {pane = 3, kind = "agent", program = "agent"}
for _, title in ipairs({"Mistral Vibe", "Vibe"}) do
	surfaces[3] = {surface = {id = "acp", title = title}}
	focus(3)
	assert(string.find(sheets["pane-icons"], "mistral.svg", 1, true))
	events.pane_closed({pane = 3}, cx)
	assert(not string.find(sheets["pane-icons"], "mistral.svg", 1, true))
end
`))

test('new unknown ACP panes probe once, invalidate changed metadata and forget closed ids',()=>run(paneHarness+`
snapshot()
panes[3] = {pane = 3, kind = "agent", program = "agent"}
surfaces[3] = {surface = {id = "acp", title = "Antigravity"}}
focus(3)
assert(probes == 1 and string.find(sheets["pane-icons"], "google-antigravity.svg", 1, true))
events.pane_created({pane = 3}, cx)
focus(1)
focus(3)
snapshot()
events.agent_state({pane = 3, new = "working"}, cx)
assert(probes == 1 and css_calls["pane-icons"] == 2)
panes[3].program = "wrapper"
surfaces[3].surface.title = "Devin"
focus(3)
assert(probes == 2 and string.find(sheets["pane-icons"], "devin.svg", 1, true))
events.pane_closed({pane = 3}, cx)
assert(not string.find(sheets["pane-icons"], "devin.svg", 1, true))
surfaces[3].surface.title = "ZCode"
events.pane_created({pane = 3}, cx)
focus(3)
assert(probes == 3 and string.find(sheets["pane-icons"], "zai.svg", 1, true))
`))

test('native omp agents share live groups but only navigate to their validated pane',()=>run(paneHarness+`
local function exercise_native_agents()
peer.provider, peer.state = "omp", "attached"
local native = {id = "native:events", native = true, name = "Events", agent = "omp", model = "openai/gpt-5",
	coordinatorId = "peer", pane = "2", windowKey = "win", status = "running", elapsedMs = 10}
local queued = table.clone(native)
queued.id, queued.name, queued.status = "native:renderer", "Renderer", "queued"
local worker = {id = "w", name = "Alice", agent = "codex", coordinatorId = "peer", pane = "2",
	windowKey = "win", status = "running", elapsedMs = 20}
local function live(workers)
	handle({type = "snapshot", bindings = {me, peer}, attached = {peer}, workers = workers}, cx)
end
live({native, queued})
local rendered = events.render({pane = 2})
local card = rendered.card
assert(rendered.text == "2 live" and card[1].actions[1].label == "Live (2)")
assert(card[2].text == "Current tab" and card[4].label == "Events" and card[4].text == "GPT-5")
assert(card[5].label == "Renderer" and #card[4].actions == 1 and card[4].actions[1].id == "go")
local id = card[4].id
local function act(action)
	events.widget_action({widget = "worker", row = id, act = action}, cx)
end
for _, action in ipairs({"inspect", "stop", "review", "answer", "details"}) do act(action) end
assert(not menu and not requests["/api/widget/action"] and not widget_detail)
replies["/api/coordinators/validate"] = {ok = false}
act("go")
assert(focused == 1 and requests["/api/coordinators/validate"].body.coordinatorId == "peer")
replies["/api/coordinators/validate"] = {ok = true}
act("go")
assert(focused == 2)
panes[3] = {pane = 3, block = "tern-orchestration.workers"}
cx.hosts.list = function() return {{kind = "local", panes = {1, 2, 3}}} end
local payload
cx.session.event = function(_, _, ev) payload = ev.value end
focused = 3
live({worker, native, queued})
assert(payload.running == 2 and #payload.groups == 1 and #payload.recent == 0)
local rows = payload.groups[1].workers
assert(#rows == 3 and rows[2].id == id and rows[2].modelLabel == "GPT-5" and rows[3].status == "Queued")
assert(#rows[2].actions == 1 and rows[2].actions[1].id == "go")
local function link(row, action)
	events.link({pane = 3, url = "tern-tern-orchestration:workers/" .. payload.context .. "/" .. row.id .. "/" .. action}, cx)
end
link(rows[2], "inspect")
link(rows[2], "go")
assert(focused == 2 and not requests["/api/widget/action"])
focused = 3
link(rows[1], "inspect")
assert(requests["/api/widget/action"].body.workerId == "w")
live({worker})
assert(events.render({pane = 2}).text == "1 live" and #payload.recent == 0)
end
exercise_native_agents()
`))

test('remote Workers commands switch to the local host and keep snapshots and actions there',()=>run(`
local here = {kind = "local", panes = {1, 2}}
local remote = {kind = "remote", panes = {8, 9}}
local current, switches, opened, sent = remote, 0, 0, {}
local panels = {{pane = 9, block = "tern-orchestration.workers"}}
focused = 8
cx.hosts = {
	current = function() return current end,
	list = function() return {remote, here} end,
	switch = function(_, host)
		assert(host == "local" and current == remote)
		switches += 1
		current, focused = here, opened == 0 and 1 or 3
	end,
}
cx.session.panes = function() return panels end
cx.session.pane = function(_, id)
	for _, panel in ipairs(panels) do if panel.pane == id then return panel end end
	return {}
end
cx.layout.new_tab = function(_, launch)
	assert(current == here and launch.block == "tern-orchestration.workers")
	opened += 1
	focused = 3
	table.insert(here.panes, focused)
	table.insert(panels, {pane = focused, block = launch.block})
	return focused
end
cx.session.event = function(_, pane, ev)
	table.insert(sent, {pane = pane, act = ev.act, value = ev.value})
end
commands.open_panel(cx)
assert(switches == 1 and opened == 1 and focused == 3)
local w = {id = "w", agent = "agent", name = "Alice", pane = "1", windowKey = "win", status = "running", elapsedMs = 20}
snapshot({w})
assert(#sent == 1 and sent[1].pane == 3 and sent[1].act == "workers_snapshot")
local payload = sent[1].value
assert(payload.running == 1 and payload.target)
local url = "tern-tern-orchestration:workers/" .. payload.context .. "/" .. payload.groups[1].workers[1].id .. "/inspect"
current, focused = remote, 9
events.link({url = url, pane = 9}, cx)
assert(not requests["/api/widget/action"])
focused = 8
snapshot({w})
assert(#sent == 2 and sent[2].pane == 3)
commands.open_panel(cx)
assert(switches == 2 and opened == 1 and focused == 3)
events.link({url = url, pane = 3}, cx)
local input = requests["/api/widget/action"].body
assert(input.action == "inspect" and input.workerId == "w" and input.pane == "1" and input.targetCoordinatorId == "me")
focused = 1
commands.open_panel(cx)
assert(switches == 2 and opened == 1 and focused == 3)
`))

test('a failed local host switch never opens a remote Workers block',()=>run(`
cx.hosts.current = function() return {kind = "remote"} end
cx.hosts.switch = function() error("offline") end
commands.open_panel(cx)
assert(toast == "Could not switch to the local host for Workers")
toast = nil
cx.hosts.switch = noop
commands.open_panel(cx)
assert(toast == "Could not switch to the local host for Workers")
`))

test('clipped selections never start peer or worker sends',()=>run(`
cx.session.selection = function(_, pane, opts)
	assert(pane == 1 and opts.max_chars == 64000)
	return {text = "partial", chars_clipped = true}
end
for _, command in ipairs({commands.delegate_selection, commands.peer_selection}) do
	toast = nil
	command(cx)
	assert(toast == "Selection too long to send" and not next(requests) and not menu)
end
`))

test('partial peer pins disclose omitted source ranges without shortening the quoted selection',()=>run(`
selection = {text = string.rep("a", 8100) .. "\\ntail", source = {surface = "chat", ranges = {ranges[1], ranges[2]}, more = 3}}
choice = "Peer"
commands.peer_selection(cx)
assert(requests["/api/window/message"].body.message == "> " .. string.rep("a", 8100) .. "\\n> tail")
assert(#notes["ppin:m"].ranges == 2 and cx.detail == "Full text sent. Only the first 2 ranges are pinned.")
selection.source.more = nil
commands.peer_selection(cx)
assert(not cx.detail)
`))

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
assert(cx.detail == "Full text sent. Only the first 16 ranges are pinned.")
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
local annotate = cx.session.annotate
cx.session.annotate = function() return false end
snapshot({w})
assert(notes[id].badge == "→ Alice · running" and click(id, nil) and menu[1].label == "Alice · running")
cx.session.annotate = annotate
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

test('audit pins on the same node each open their own actions directly',()=>run(`
local first = {id = "verified", badge = "✓ verified", note = "Verified live", quote = "Good thing we tested it live", tone = "success"}
local second = {id = "bug", badge = "! click me", note = "Investigate", quote = "caught a huge real-world bug", tone = "warning", look = "highlight"}
surface = {surface = {id = "chat"}, main = {id = "message", k = "md", p = {text = first.quote .. " and " .. second.quote}}}
audit({first})
assert(notes.verified.badge == first.badge and click("verified", nil) and menu[1].detail == first.note)
audit({second})
local a, b = notes.verified, notes.bug
assert(a.badge == first.badge and b.badge == second.badge and renders == 2)
assert(a.look == "underline" and a.tone == "success" and a.title == first.note)
assert(b.look == "highlight" and b.tone == "warning" and b.title == second.note)
assert(a.ranges[1].from == 0 and a.ranges[1].to == #first.quote)
assert(b.ranges[1].from == #first.quote + 5 and b.ranges[1].to == #surface.main.p.text)
assert(click("verified", nil) and menu[1].detail == first.note)
assert(click("bug", nil) and menu[1].detail == second.note)
assert(click("bug", "Clear pin"))
assert(not notes.bug and notes.verified == a and renders == 2)
assert(click("verified", nil) and menu[1].detail == first.note)
`))

test('replacing, moving and clearing pins leaves neighboring badges untouched',()=>run(`
surface = {surface = {id = "chat"}, main = {k = "col", c = {
	{id = "one", k = "text", p = {text = "first second third"}},
	{id = "two", k = "code", p = {text = "fourth fifth"}},
}}}
local function pin(id, quote)
	return {id = id, badge = "Review " .. quote, note = "Check " .. quote, quote = quote}
end
audit({pin("a", "first"), pin("b", "second"), pin("c", "third"), pin("d", "fourth")})
assert(notes.a.badge == "Review first" and notes.b.badge == "Review second" and notes.c.badge == "Review third")
assert(notes.d.badge == "Review fourth" and renders == 4)
clear("a")
assert(not notes.a and renders == 4)
audit({pin("b", "first"), pin("c", "second")})
assert(notes.b.badge == "Review first" and notes.c.badge == "Review second" and renders == 6)
assert(notes.b.ranges[1].from == 0 and notes.c.ranges[1].from == 6)
audit({pin("b", "fifth")})
assert(notes.c.badge == "Review second" and notes.d.badge == "Review fourth" and notes.b.badge == "Review fifth")
assert(click("b", nil) and menu[1].detail == "Check fifth")
clear("d")
assert(notes.b.ranges[1].node == "two" and renders == 7)
clear(nil)
assert(not next(notes) and not click("b", nil))
audit({pin("a", "first")})
assert(notes.a.badge == "Review first")
`))

test('pins retain pane and surface identity across identical node ids',()=>run(`
surface = {surface = {id = "chat"}, main = {id = "shared", k = "text", p = {text = "alpha beta"}}}
local a = {id = "a", badge = "A", note = "first", quote = "alpha"}
local b = {id = "b", badge = "B", note = "second", quote = "beta"}
audit({a})
audit({a}, "2")
surface.surface.id = "other"
audit({b})
assert(notes.a.badge == "A" and notes.b.badge == "B" and pane_notes[2].a.badge == "A")
assert(notes.a.surface == "chat" and notes.b.surface == "other")
surface.surface.id = "chat"
audit({b})
assert(notes.a.badge == "A" and notes.b.badge == "B" and notes.b.surface == "chat")
assert(pane_notes[2].a.surface == "chat" and not pane_notes[2].b)
clear(nil)
assert(pane_notes[2].a.badge == "A")
`))

test('failed annotations preserve existing pins and stale actions cannot clear replacements',()=>run(`
surface = {surface = {id = "chat"}, main = {id = "message", k = "text", p = {text = "alpha beta gamma"}}}
local a = {id = "a", badge = "A", note = "first", quote = "alpha"}
local b = {id = "b", badge = "B", note = "second", quote = "beta"}
audit({a})
local annotate = cx.session.annotate
local replacement = {id = "a", badge = "New", note = "replacement", quote = "gamma"}
cx.session.annotate = function() return false end
audit({b, replacement})
assert(notes.a.badge == "A" and not notes.b and not click("b", nil))
assert(click("a", nil) and menu[1].detail == "first")
cx.session.annotate = function() error("unavailable") end
audit({replacement})
assert(notes.a.badge == "A" and click("a", nil) and menu[1].detail == "first")
cx.session.annotate = annotate
local pick, clear_old = cx.pick
cx.pick = function(_, options)
	return {next = function(_, callback)
		for _, item in ipairs(options.items) do
			if item.id == "clear" then clear_old = function() callback(item, nil, cx) end end
		end
	end}
end
assert(click("a", nil))
cx.pick = pick
audit({replacement})
clear_old()
assert(notes.a.badge == "New" and click("a", nil) and menu[1].detail == "replacement")
`))

test('a multi-node selection keeps all ranges and its own badge beside individual audit pins',()=>run(`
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
assert(notes["end"].badge == "End" and notes[id].badge == "↗ Peer" and #notes[id].ranges == 3)
assert(click("end", nil) and menu[1].detail == "second")
audit({{id = "start", badge = "Start", note = "first", quote = "one"}})
assert(notes.start.badge == "Start" and notes["end"].badge == "End" and notes[id].badge == "↗ Peer")
assert(click("start", nil) and menu[1].detail == "first")
assert(click(id, nil) and menu[1].label == "Focus peer tab")
clear("end")
clear("start")
assert(notes[id].badge == "↗ Peer" and #notes[id].ranges == 3 and renders == 3)
`))

test('overlapping peer and worker badges update independently without redundant renders',()=>run(`
selection, choice = passage, "Peer"
commands.peer_selection(cx)
choice = "Default worker"
commands.delegate_selection(cx)
local id = "wpin:w"
assert(notes["ppin:m"].badge == "↗ Peer" and notes[id].badge == "→ Alice · running" and #notes[id].ranges == 16)
local worker = {id = "w", agent = "agent", name = "Alice", pane = "1", windowKey = "win", status = "running", waiting = true}
snapshot({worker})
assert(notes[id].tone == "warning" and notes[id].badge == "! Alice · input" and renders == 3)
snapshot({worker})
assert(renders == 3)
assert(click("ppin:m", nil) and menu[1].label == "Focus peer tab")
assert(click(id, nil) and menu[2].label == "Review / Answer")
clear("ppin:m")
assert(notes[id].badge == "! Alice · input" and renders == 3)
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
