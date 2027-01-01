import {test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {LuauState} from 'luau-web'

const plugin=readFileSync(new URL('../plugin/window.luau',import.meta.url),'utf8')
const harness=`
local commands, events, notes, requests = {}, {}, {}, {}
local tern = {}
local sheets, css_calls = {}, {}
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
			tern.pane_notes[pane][spec.id] = spec
			return true
		end,
		unannotate = function(_, pane, id)
			if id then tern.pane_notes[pane][id] = nil else table.clear(tern.pane_notes[pane]) end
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
tern.replies = {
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
tern.noop = function() end
tern.pane_notes = {[1] = notes, [2] = {}}
tern.refreshes = 0
tern.command = function(c)
	assert(c.description and #c.description > 0 and not string.find(c.description, "\\n"))
	commands[c.id] = c.run
end
tern.on = function(name, callback) events[name] = callback end
tern.route = {link = function(callback) events.link = callback end}
tern.chrome = {widget = function(_, def) events.render = def.render end, refresh = function() tern.refreshes += 1 end}
tern.sha256 = function(input) return string.format("%x", input[4]) end
tern.timer = tern.noop
tern.override = function(name, fn) events.override = events.override or {}; events.override[name] = fn end
tern.now = function() return 100 end
tern.css = function(name, css)
	css_calls[name] = (css_calls[name] or 0) + 1
	sheets[name] = css
end
tern.plugin = {data = ""}
tern.fs = {read = function() return {url = "", hostToken = "host"} end}
tern.json = {decode = function(value) return value end, encode = function(value) return value end}
tern.fetch = function(path, options, callback)
	requests[path] = options
	callback({status = 200, body = assert(tern.replies[path], path)}, cx)
end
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
function luauError(error:unknown){
 if(error instanceof Error)return error.message
 if(error&&typeof error==='object'){
  const value=error as {message?:unknown;getArg?:unknown}
  if(typeof value.message==='string')return value.message
  if(typeof value.getArg==='function'){
   try{const arg=(value.getArg as (index:number)=>unknown)(1); if(typeof arg==='string'&&arg)return arg}catch{}
  }
 }
 return String(error)
}
async function run(script:string){
 const state=await LuauState.createAsync()
 try{
  let fn
  try{fn=state.loadstring([harness,plugin,'return (function()',setup,script,'end)()'].join('\n'),'window-pins',true)}catch(error){
   const message=luauError(error)
   if(/too many local/i.test(message))throw new Error('Luau local limit exceeded (limit is 200 locals per function): '+message)
   throw new Error('window-pins Luau compile failed: '+message)
  }
  try{await fn()}catch(error){throw new Error('window-pins Luau runtime failed: '+luauError(error))}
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

const wakeHarness=paneHarness+`
local now, calls, acknowledgements, ack_status, ack_ok = 0, {}, {}, 200, true
local ack_ids
local agent = {pane = 1, state = "idle", alive = true, omp_session_file = "session-a"}
agents = {agent}
tern.now = function() return now end
tern.timer = function(delay, callback) return {cancel = tern.noop, run = callback} end
local function tick(delay)
	local recheck = assert(recheck_pending["1"])
	assert(recheck.delay == delay)
	now += delay
	recheck.timer.run(cx)
end
local fetch = tern.fetch
tern.fetch = function(path, options, callback)
	if path == "/window/event" and options.body.kind == "wake_delivered" then
		local ev = options.body.ev
		assert(ev.pane == "1" and ev.coordinatorId == bindings["1"].id and ev.generation == bindings["1"].generation)
		table.insert(acknowledgements, table.concat(ev.wake_ids, ","))
		callback({status = ack_status, body = {ok = ack_ok, acknowledged = ack_ids}}, cx)
	else
		fetch(path, options, callback)
	end
end
local function wake(id)
	return {id = id, coordinatorId = "me", generation = 7, pane = "1", text = "Wake " .. id}
end
local function enqueue(id)
	handle({type = "wake_coordinator", wake = wake(id)}, cx)
end
local function replay(...)
	handle({type = "snapshot", bindings = {me}, wakes = {...}}, cx)
end
local function change(state)
	agent.state = state
	events.agent_state({pane = 1, new = state}, cx)
end
`

test('try_ask rejects busy, exited and failed admission without falling back, then admits the coalesced batch once',()=>run(wakeHarness+`
local status, fallback = "busy", 0
cx.agents.ask = function() fallback += 1 end
cx.agents.try_ask = function(_, pane, text)
	table.insert(calls, text)
	if status == "throw" then error("delivery unsupported") end
	return {status = status}
end
enqueue("a")
enqueue("a")
enqueue("b")
tick(0)
enqueue("b")
try_flush("1", cx)
assert(#calls == 1 and #acknowledgements == 0)
for _, value in ipairs({"exited", "throw", "unknown"}) do
	status = value
	tick(1500)
	assert(#acknowledgements == 0 and not next(sent_wakes))
end
status = "accepted"
tick(1500)
assert(fallback == 0 and #calls == 5 and calls[5] == "Wake a\\n\\n---\\n\\nWake b")
assert(#acknowledgements == 1 and acknowledgements[1] == "a,b" and not pending_wakes["1"])
enqueue("c")
tick(0)
assert(#calls == 5)
tick(1500)
assert(#calls == 6 and acknowledgements[2] == "c")
`))

test('queued input survives same-binding replay and waits through working until idle or turn completion',()=>run(wakeHarness+`
cx.agents.try_ask = function(_, pane, text)
	table.insert(calls, text)
	agent.state = "working"
	return {status = "queued"}
end
ack_status = 503
enqueue("a")
tick(0)
tick(1500)
replay(wake("a"))
tick(0)
assert(#calls == 1 and #acknowledgements == 0 and not next(sent_wakes))
change("working")
tick(0)
tick(1500)
assert(#calls == 1 and #acknowledgements == 0 and not next(sent_wakes))
change("idle")
tick(0)
assert(#calls == 1 and #acknowledgements == 1 and pending_wakes["1"])
tick(1500)
assert(#calls == 1 and #acknowledgements == 2)
ack_status = 200
replay(wake("a"), wake("b"))
tick(0)
assert(#calls == 2 and calls[2] == "Wake b" and acknowledgements[3] == "a")
assert(#pending_wakes["1"] == 1 and pending_wakes["1"][1].id == "b")
assert(queued_wakes["1"].keys["me:b"] and not queued_wakes["1"].keys["me:a"])
change("working")
tick(0)
assert(#calls == 2 and #acknowledgements == 3)
events.agent_finished({pane = 1, result = "done"}, cx)
tick(0)
assert(#calls == 2 and calls[2] == "Wake b" and acknowledgements[4] == "b")
replay(wake("b"))
tick(0)
assert(#calls == 2 and acknowledgements[5] == "b" and not pending_wakes["1"])
`))

test('idle polling recovers a queued turn missed by agent_state and a failed turn also counts as dispatched',()=>run(wakeHarness+`
cx.agents.try_ask = function(_, pane, text)
	table.insert(calls, text)
	agent.state = "working"
	return {status = "queued"}
end
enqueue("a")
tick(0)
agent.state = "idle"
tick(1500)
assert(acknowledgements[1] == "a" and not queued_wakes["1"])
enqueue("b")
tick(0)
events.agent_finished({pane = 1, result = "failed"}, cx)
tick(0)
assert(#calls == 2 and acknowledgements[2] == "b" and not pending_wakes["1"])
`))

test('queued input is released without ACK on exit and replays on a live replacement',()=>run(wakeHarness+`
cx.agents.try_ask = function(_, pane, text)
	table.insert(calls, text)
	agent.state = "working"
	return {status = "queued"}
end
enqueue("a")
tick(0)
change("working")
tick(0)
agent.alive, agent.state = false, "idle"
tick(1500)
assert(not queued_wakes["1"] and not next(sent_wakes) and #acknowledgements == 0)
agent.alive = true
local function replace(generation)
	local owner, item = table.clone(me), wake("a")
	owner.generation, item.generation, agent.state = generation, generation, "idle"
	handle({type = "snapshot", bindings = {owner}, wakes = {item}}, cx)
	tick(0)
	assert(#calls == generation - 6 and queued_wakes["1"] and #acknowledgements == 0)
end
replace(8)
change("exited")
assert(not queued_wakes["1"])
replace(9)
events.agent_finished({pane = 1, result = "exited"}, cx)
assert(not queued_wakes["1"])
replace(10)
events.agent_finished({pane = 1, result = "closed"}, cx)
assert(not queued_wakes["1"])
replace(11)
change("idle")
tick(0)
assert(#acknowledgements == 1 and acknowledgements[1] == "a")
`))

test('pane_exited releases queued input without ACK when the pane reads dead and replays on a live replacement',()=>run(wakeHarness+`
cx.agents.try_ask = function(_, pane, text)
	table.insert(calls, text)
	agent.state = "working"
	return {status = "queued"}
end
enqueue("a")
tick(0)
assert(queued_wakes["1"] and #acknowledgements == 0)
agent.alive, agent.state = false, "idle"
panes[1] = {pane = 1, program = "agent", kind = "agent", exited = 1}
events.pane_exited({pane = 1, status = 1}, cx)
assert(not queued_wakes["1"] and not next(sent_wakes) and #acknowledgements == 0)
assert(pending_wakes["1"] and #pending_wakes["1"] == 1 and not pending_wakes["1"][1].sent)
agent.alive = true
panes[1] = {pane = 1, program = "agent", kind = "agent"}
local owner, item = table.clone(me), wake("a")
owner.generation, item.generation, agent.state = 8, 8, "idle"
handle({type = "snapshot", bindings = {owner}, wakes = {item}}, cx)
tick(0)
assert(queued_wakes["1"] and #acknowledgements == 0 and #calls == 2)
change("idle")
tick(0)
assert(#acknowledgements == 1 and acknowledgements[1] == "a" and not pending_wakes["1"])
`))

test('a late pane_exited on attach never clears a live replacement delivery',()=>run(wakeHarness+`
cx.agents.try_ask = function(_, pane, text)
	table.insert(calls, text)
	agent.state = "working"
	return {status = "queued"}
end
enqueue("a")
tick(0)
assert(queued_wakes["1"] and #acknowledgements == 0)
local reads = 0
local pane_read = cx.session.pane
cx.session.pane = function(_, id) reads += 1 return pane_read(_, id) end
events.pane_exited({pane = 1, status = 1}, cx)
assert(reads >= 2 and queued_wakes["1"] and not next(sent_wakes) and #acknowledgements == 0)
assert(pending_wakes["1"] and #pending_wakes["1"] == 1 and not pending_wakes["1"][1].sent)
change("idle")
tick(0)
assert(#acknowledgements == 1 and acknowledgements[1] == "a")
`))

test('pane_exited on a gone pane releases queued input without ACK and drops the stale pane icon',()=>run(wakeHarness+`
cx.agents.try_ask = function(_, pane, text)
	table.insert(calls, text)
	agent.state = "working"
	return {status = "queued"}
end
enqueue("a")
tick(0)
sync_panes(cx)
assert(queued_wakes["1"] and pane_sources["1"])
local reads = 0
local pane_read = cx.session.pane
cx.session.pane = function(_, id) reads += 1 return pane_read(_, id) end
agents = {}
panes[1] = nil
events.pane_exited({pane = 1, status = 1}, cx)
assert(reads >= 2)
assert(not queued_wakes["1"] and not next(sent_wakes) and #acknowledgements == 0)
assert(not pane_sources["1"] and pending_wakes["1"] and not pending_wakes["1"][1].sent)
`))

test('queued wakes replay on replacement after pane close or generation change without an early ACK',()=>run(wakeHarness+`
cx.agents.try_ask = function(_, pane, text)
	table.insert(calls, text)
	return {status = #calls == 3 and "accepted" or "queued"}
end
enqueue("a")
tick(0)
change("working")
tick(0)
events.pane_closed({pane = 1}, cx)
assert(not next(queued_wakes) and not next(sent_wakes) and #acknowledgements == 0)
agent.state = "idle"
for generation = 8, 9 do
	local replacement = table.clone(me)
	replacement.generation = generation
	local a = wake("a")
	a.generation = generation
	handle({type = "snapshot", bindings = {replacement}, wakes = {a}}, cx)
	tick(0)
	assert(#calls == generation - 6 and calls[#calls] == "Wake a")
	if generation == 8 then assert(#acknowledgements == 0 and not next(sent_wakes)) end
end
assert(#acknowledgements == 1 and acknowledgements[1] == "a" and not pending_wakes["1"])
`))

test('513 unacknowledged wakes survive failed ACK and snapshot replay independently of the acknowledged ring',()=>run(wakeHarness+`
cx.agents.try_ask = function(_, pane, text)
	table.insert(calls, text)
	return {status = "accepted"}
end
local function many()
	local wakes = {}
	for i = 1, 513 do table.insert(wakes, wake(tostring(i))) end
	handle({type = "snapshot", bindings = {me}, wakes = wakes}, cx)
end
ack_status = 503
many()
tick(0)
assert(#calls == 1 and #acknowledgements == 1 and sent_wakes["me:1"] and not next(acknowledged_wakes))
now += 2000
many()
tick(0)
assert(#calls == 1 and acknowledgements[2] == acknowledgements[1])
ack_status = 200
many()
tick(0)
assert(#calls == 1 and acknowledgements[3] == acknowledgements[1])
assert(not next(sent_wakes) and not pending_wakes["1"] and #ack_order == 512)
`))

test('403, 404 and 409 rejections protect all 515 dispatched wakes through snapshot replay',()=>run(wakeHarness+`
cx.agents.try_ask = function(_, pane, text)
	table.insert(calls, text)
	return {status = "accepted"}
end
for i, status in ipairs({403, 404, 409, 200}) do
	local wakes = {}
	for id = 1, 515 do table.insert(wakes, wake(tostring(id))) end
	now += 2000
	ack_status, ack_ok = status, status == 200
	handle({type = "snapshot", bindings = {me}, wakes = wakes}, cx)
	tick(0)
	assert(#calls == 1 and acknowledgements[i] == acknowledgements[1] and not pending_wakes["1"])
	if status ~= 200 then
		assert(not next(acknowledged_wakes))
		for id = 1, 515 do assert(sent_wakes["me:" .. id]) end
	end
end
assert(not next(sent_wakes) and #ack_order == 512)
`))

test('repeated 503 ACK retries let an idle pane receive fresh input immediately and only once',()=>run(wakeHarness+`
cx.agents.try_ask = function(_, pane, text)
	table.insert(calls, text)
	return {status = "accepted"}
end
ack_status = 503
enqueue("old")
tick(0)
tick(1500)
tick(1500)
assert(#calls == 1 and #acknowledgements == 3)
enqueue("fresh")
tick(0)
assert(#calls == 2 and calls[2] == "Wake fresh" and acknowledgements[4] == "old,fresh")
tick(1500)
assert(#calls == 2 and sent_wakes["me:old"] and sent_wakes["me:fresh"])
ack_status = 200
tick(1500)
assert(#calls == 2 and not pending_wakes["1"] and not next(sent_wakes))
`))

test('a partially rejected 515-wake ACK protects all 514 pending IDs on replay without starving new input',()=>run(wakeHarness+`
cx.agents.try_ask = function(_, pane, text)
	table.insert(calls, text)
	return {status = "accepted"}
end
local function batch(first, fresh)
	local wakes = {}
	for i = first, 515 do table.insert(wakes, wake(tostring(i))) end
	if fresh then table.insert(wakes, wake("fresh")) end
	handle({type = "snapshot", bindings = {me}, wakes = wakes}, cx)
end
ack_ok, ack_ids = false, {"1"}
batch(1)
tick(0)
assert(#calls == 1 and #acknowledgements == 1 and not pending_wakes["1"])
assert(#ack_order == 1 and acknowledged_wakes["me:1"] and not sent_wakes["me:1"])
handle({type = "status_snapshot", bindings = {me}}, cx)
for i = 2, 515 do assert(sent_wakes["me:" .. i] and not acknowledged_wakes["me:" .. i]) end
now += 2000
ack_ids = {"fresh"}
batch(2, true)
tick(0)
local remaining = string.sub(acknowledgements[1], 3)
assert(#calls == 2 and calls[2] == "Wake fresh" and acknowledgements[2] == remaining .. ",fresh")
assert(acknowledged_wakes["me:fresh"] and not sent_wakes["me:fresh"] and not pending_wakes["1"])
for i = 2, 515 do assert(sent_wakes["me:" .. i]) end
ack_ok, ack_ids = true, nil
batch(2)
tick(0)
assert(#calls == 2 and acknowledgements[3] == remaining and not next(sent_wakes))
`))

test('an authoritative snapshot releases only sent IDs missing from the broker after a rejected ACK',()=>run(wakeHarness+`
cx.agents.try_ask = function(_, pane, text)
	table.insert(calls, text)
	return {status = "accepted"}
end
ack_ok = false
replay(wake("a"), wake("b"))
tick(0)
assert(sent_wakes["me:a"] and sent_wakes["me:b"] and not next(acknowledged_wakes))
replay(wake("b"))
assert(not sent_wakes["me:a"] and acknowledged_wakes["me:a"] and sent_wakes["me:b"])
tick(0)
assert(#calls == 1 and acknowledgements[2] == "b")
replay()
assert(not next(sent_wakes) and acknowledged_wakes["me:b"])
`))

test('a snapshot while the ACK is in flight preserves the dispatched wake and ignores stale callbacks',()=>run(wakeHarness+`
local finish, request = nil, tern.fetch
tern.fetch = function(path, options, callback)
	if path == "/window/event" and options.body.kind == "wake_delivered" then
		finish = callback
	else
		request(path, options, callback)
	end
end
cx.agents.try_ask = function(_, pane, text)
	table.insert(calls, text)
	return {status = "accepted"}
end
enqueue("a")
tick(0)
local first = finish
now += 2000
replay(wake("a"))
tick(0)
first({status = 200, body = {ok = true}}, cx)
assert(#calls == 1 and finish ~= first and sent_wakes["me:a"] and pending_wakes["1"])
finish({status = 503}, cx)
assert(sent_wakes["me:a"] and not acknowledged_wakes["me:a"])
tick(1500)
finish({status = 200, body = {ok = true}}, cx)
assert(#calls == 1 and not sent_wakes["me:a"] and acknowledged_wakes["me:a"] and not pending_wakes["1"])
`))

test('terminal ACK responses after a lost reply release newer wakes without resending the committed prompt',()=>run(wakeHarness+`
cx.agents.try_ask = function(_, pane, text)
	table.insert(calls, text)
	return {status = "accepted"}
end
for i, status in ipairs({200, 403, 404, 409}) do
	local old, fresh = "old" .. i, "fresh" .. i
	now += 2000
	ack_status = 503
	enqueue(old)
	tick(0)
	assert(sent_wakes["me:" .. old])
	ack_status, ack_ok = status, false
	enqueue(fresh)
	tick(0)
	assert(sent_wakes["me:" .. old] and not acknowledged_wakes["me:" .. old])
	assert(#pending_wakes["1"] == 1 and pending_wakes["1"][1].id == fresh)
	ack_status, ack_ok = 200, true
	tick(1500)
	assert(#calls == i * 2 and calls[#calls] == "Wake " .. fresh and not pending_wakes["1"])
end
`))

test('legacy void without a working transition retires after three seconds and releases successors',()=>run(wakeHarness+`
cx.agents.ask = function(_, pane, text)
	table.insert(calls, text)
	if #calls == 2 then return true end
end
enqueue("a")
tick(0)
enqueue("b")
tick(0)
tick(1500)
assert(#calls == 1 and #acknowledgements == 0)
tick(1500)
assert(#calls == 2 and calls[2] == "Wake b" and acknowledgements[1] == "a,b" and not pending_wakes["1"])
`))

test('legacy ask retries explicit rejection, then observes working before acknowledging a void return',()=>run(wakeHarness+`
cx.agents.ask = function(_, pane, text)
	table.insert(calls, text)
	if #calls == 1 then error("pending prompt") end
	if #calls == 2 then return false end
	if #calls >= 4 then agent.state = "working" end
end
enqueue("a")
tick(0)
tick(1500)
assert(#calls == 2 and #acknowledgements == 0 and not next(sent_wakes))
tick(1500)
tick(1500)
replay(wake("a"))
tick(0)
assert(#calls == 3 and #acknowledgements == 0)
agent.delivery_error = "delivery failed"
change("waiting_input")
tick(1500)
assert(#calls == 3 and #acknowledgements == 0)
agent.delivery_error = nil
change("working")
change("idle")
tick(0)
assert(#calls == 4 and calls[4] == "Wake a" and acknowledgements[1] == "a")
change("idle")
now += 1000
enqueue("b")
tick(0)
assert(#calls == 5 and calls[5] == "Wake b" and acknowledgements[2] == "b")
`))

test('legacy grace cannot acknowledge an unconfirmed prompt after pane close',()=>run(wakeHarness+`
cx.agents.ask = function(_, pane, text)
	table.insert(calls, text)
	if #calls == 2 then return true end
end
enqueue("a")
tick(0)
events.pane_closed({pane = 1}, cx)
now += 3500
assert(not recheck_pending["1"] and #acknowledgements == 0)
replay(wake("a"))
tick(0)
assert(#calls == 2 and acknowledgements[1] == "a")
`))

test('a new generation immediately retries unconfirmed legacy input alongside new prompts',()=>run(wakeHarness+`
cx.agents.ask = function(_, pane, text)
	table.insert(calls, text)
	if #calls == 2 then agent.state = "working" end
end
enqueue("a")
tick(0)
local replacement = table.clone(me)
replacement.generation = 8
local a, b = wake("a"), wake("b")
a.generation, b.generation = 8, 8
handle({type = "snapshot", bindings = {replacement}, wakes = {a, b}}, cx)
tick(0)
assert(now == 0 and #calls == 2 and calls[2] == "Wake a\\n\\n---\\n\\nWake b")
assert(#acknowledgements == 1 and acknowledgements[1] == "a,b" and not pending_wakes["1"])
`))

test('a status update replacing the controller releases the legacy guard for an already queued replacement',()=>run(wakeHarness+`
cx.agents.ask = function(_, pane, text)
	table.insert(calls, text)
	if #calls == 2 then return true end
end
enqueue("a")
tick(0)
local nextOwner, nextWake = table.clone(me), wake("a")
nextOwner.id, nextOwner.generation = "new", 8
nextWake.coordinatorId, nextWake.generation = "new", 8
handle({type = "wake_coordinator", wake = nextWake}, cx)
tick(0)
assert(#calls == 1 and #acknowledgements == 0)
handle({type = "status_snapshot", bindings = {nextOwner}}, cx)
tick(0)
assert(now == 0 and #calls == 2 and acknowledgements[1] == "a" and not pending_wakes["1"])
`))

test('validation rechecks live idle state, cancellation and controller identity before admission',()=>run(wakeHarness+`
local validate
tern.fetch = function(path, options, callback)
	if path == "/api/coordinators/validate" then validate = callback else fetch(path, options, callback) end
end
cx.agents.try_ask = function() table.insert(calls, true); return {status = "accepted"} end
local function validated() validate({status = 200, body = {ok = true}}, cx) end
enqueue("a")
tick(0)
agent.state = "working"
validated()
assert(#calls == 0)
agent.state = "idle"
tick(1500)
handle({type = "cancel_wake", wake = wake("a")}, cx)
validated()
assert(#calls == 0 and not pending_wakes["1"])
enqueue("b")
tick(0)
handle({type = "status_snapshot", bindings = {peer}}, cx)
validated()
assert(#calls == 0 and not pending_wakes["1"])
`))

test('a rejected queued prompt clears local queue and inflight without ACK and keeps the broker wake pending',()=>run(wakeHarness+`
cx.agents.try_ask = function(_, pane, text)
	table.insert(calls, text)
	agent.state = "working"
	return {status = "queued"}
end
enqueue("a")
tick(0)
assert(#calls == 1 and queued_wakes["1"] and inflight_until["1"])
agent.delivery_error = "queued prompt chat gone"
change("waiting_input")
assert(not queued_wakes["1"] and not inflight_until["1"])
assert(#acknowledgements == 0 and not next(sent_wakes))
assert(#pending_wakes["1"] == 1 and pending_wakes["1"][1].id == "a")
events.agent_finished({pane = 1, result = "failed"}, cx)
assert(#acknowledgements == 0 and not next(sent_wakes))
agent.state = "idle"
change("idle")
tick(0)
assert(#calls == 1 and #acknowledgements == 0 and not next(sent_wakes))
assert(#pending_wakes["1"] == 1 and pending_wakes["1"][1].id == "a")
replay(wake("a"))
tick(0)
assert(#calls == 1 and #acknowledgements == 0 and not queued_wakes["1"])
`))

test('a failed queued wake is not retried into a replacement chat without a fresh binding',()=>run(wakeHarness+`
cx.agents.try_ask = function(_, pane, text)
	table.insert(calls, text)
	if #calls == 1 then agent.state = "working"; return {status = "queued"} end
	agent.delivery_error, agent.state = nil, "working"
	return {status = "accepted"}
end
enqueue("a")
tick(0)
agent.delivery_error = "queued prompt chat gone"
change("waiting_input")
assert(not queued_wakes["1"] and #acknowledgements == 0 and pending_wakes["1"])
handle({type = "status_snapshot", bindings = {peer}}, cx)
assert(not pending_wakes["1"] and #calls == 1 and #acknowledgements == 0)
local replacement = table.clone(me)
replacement.generation = 8
local a = wake("a")
a.generation = 8
agent.delivery_error, agent.state = nil, "idle"
handle({type = "snapshot", bindings = {replacement}, wakes = {a}}, cx)
tick(0)
assert(#calls == 2 and calls[2] == "Wake a" and acknowledgements[1] == "a" and not pending_wakes["1"])
`))

test('a fresh ask clears stale delivery error while the failed wake waits for verified retry',()=>run(wakeHarness+`
local validate
local fetch = tern.fetch
tern.fetch = function(path, options, callback)
	if path == "/api/coordinators/validate" then validate = callback else fetch(path, options, callback) end
end
cx.agents.try_ask = function(_, pane, text)
	table.insert(calls, text)
	if #calls == 1 then agent.state = "working"; return {status = "queued"} end
	if #calls == 2 then
		agent.delivery_error, agent.state = nil, "working"
		return {status = "accepted"}
	end
	agent.state = "idle"
	return {status = "accepted"}
end
enqueue("a")
tick(0)
validate({status = 200, body = {ok = true}}, cx)
assert(#calls == 1 and queued_wakes["1"] and #acknowledgements == 0)
agent.delivery_error = "queued prompt chat gone"
change("waiting_input")
assert(not queued_wakes["1"] and #acknowledgements == 0 and pending_wakes["1"][1].id == "a")
enqueue("b")
tick(0)
assert(#calls == 1)
validate({status = 200, body = {ok = true}}, cx)
assert(#calls == 2 and calls[2] == "Wake b" and acknowledgements[1] == "b")
assert(#pending_wakes["1"] == 1 and pending_wakes["1"][1].id == "a" and not queued_wakes["1"])
agent.state = "idle"
change("idle")
tick(0)
assert(#calls == 2)
tick(1500)
validate({status = 200, body = {ok = true}}, cx)
assert(#calls == 3 and calls[3] == "Wake a" and acknowledgements[2] == "a" and not pending_wakes["1"])
`))

test('a failed queued wake does not retry after session_file changes before delivery_error',()=>run(wakeHarness+`
cx.agents.try_ask = function(_, pane, text)
	table.insert(calls, text)
	if #calls == 1 then agent.state = "working"; return {status = "queued"} end
	agent.state = "idle"
	return {status = "accepted"}
end
enqueue("a")
tick(0)
assert(#calls == 1 and queued_wakes["1"] and #acknowledgements == 0)
agent.omp_session_file = "session-b"
agent.delivery_error = "queued prompt chat gone"
change("waiting_input")
assert(not queued_wakes["1"] and #acknowledgements == 0 and pending_wakes["1"][1].id == "a")
agent.delivery_error, agent.state = nil, "idle"
change("idle")
tick(0)
assert(not recheck_pending["1"])
change("idle")
tick(0)
assert(not recheck_pending["1"] and #calls == 1 and #acknowledgements == 0 and not next(sent_wakes))
assert(#pending_wakes["1"] == 1 and pending_wakes["1"][1].id == "a")
`))

test('a failed wake retry does not deliver after session_file changes during broker validation',()=>run(wakeHarness+`
local validate
local harnessFetch = tern.fetch
tern.fetch = function(path, options, callback)
	if path == "/api/coordinators/validate" then validate = callback else harnessFetch(path, options, callback) end
end
cx.agents.try_ask = function(_, pane, text)
	table.insert(calls, text)
	if #calls == 1 then agent.state = "working"; return {status = "queued"} end
	agent.state = "idle"
	return {status = "accepted"}
end
enqueue("a")
tick(0)
validate({status = 200, body = {ok = true}}, cx)
assert(#calls == 1 and queued_wakes["1"] and #acknowledgements == 0)
agent.delivery_error = "queued prompt chat gone"
change("waiting_input")
assert(not queued_wakes["1"] and #acknowledgements == 0 and pending_wakes["1"][1].id == "a")
agent.delivery_error, agent.state = nil, "idle"
change("idle")
tick(0)
assert(#calls == 1 and validating["1"])
agent.omp_session_file = "session-b"
validate({status = 200, body = {ok = true}}, cx)
assert(#calls == 1 and #acknowledgements == 0 and not next(sent_wakes))
assert(#pending_wakes["1"] == 1 and pending_wakes["1"][1].id == "a")
change("idle")
tick(0)
assert(not recheck_pending["1"])
change("idle")
tick(0)
assert(not recheck_pending["1"] and #calls == 1 and #acknowledgements == 0 and not next(sent_wakes))
assert(#pending_wakes["1"] == 1 and pending_wakes["1"][1].id == "a")
`))

test('normal queued wake still waits through working and acknowledges once on idle',()=>run(wakeHarness+`
cx.agents.try_ask = function(_, pane, text)
	table.insert(calls, text)
	agent.state = "working"
	return {status = "queued"}
end
enqueue("a")
tick(0)
assert(#calls == 1 and queued_wakes["1"] and #acknowledgements == 0 and not next(sent_wakes))
change("working")
tick(0)
tick(1500)
assert(#calls == 1 and #acknowledgements == 0)
change("idle")
tick(0)
assert(#calls == 1 and acknowledgements[1] == "a" and not queued_wakes["1"] and not pending_wakes["1"])
`))

const noticeHarness=paneHarness+`
local shown, removed, posts = {}, {}, 0
cx.notify = function(_, spec)
	shown[spec.id] = spec
	posts += 1
	return true
end
cx.remove_notification = function(_, id)
	removed[id] = (removed[id] or 0) + 1
	shown[id] = nil
end
local a = {id = "a", name = "Ada", agent = "codex", status = "running", pane = "1", coordinatorId = "me", windowKey = "win"}
local b = {id = "b", name = "Ben", agent = "claude", status = "queued", pane = "2", coordinatorId = "peer", windowKey = "win"}
local function finish()
	snapshot({a, b})
	a.status, b.status = "done", "failed"
	snapshot(nil, {a, b})
end
`

test('completion notices expire only on the target pane focus or close and keep textual titles',()=>run(noticeHarness+`
finish()
snapshot(nil, {a, b})
assert(posts == 2 and shown["orch:a"].title == "Ada finished" and shown["orch:b"].title == "Ben failed")
focus(2)
assert(removed["orch:b"] == 1 and shown["orch:a"].pane == 1)
snapshot(nil, {a, b})
focus(2)
events.pane_closed({pane = 1}, cx)
snapshot()
assert(posts == 2 and removed["orch:a"] == 1 and removed["orch:b"] == 1)
`))

test('late completion snapshots skip both missing and exited coordinator panes',()=>run(noticeHarness+`
snapshot({a, b})
panes[1] = nil
events.pane_closed({pane = 1}, cx)
panes[2].exited = true
a.status, b.status = "done", "failed"
snapshot(nil, {a, b})
assert(posts == 0 and not next(shown))
`))

test('completion notices skip error-only exits and non-live agent records even without an exit code',()=>run(noticeHarness+`
panes[1].error = "failed to launch"
agents = {{pane = 2, alive = false, state = "idle"}}
finish()
assert(posts == 0 and not next(shown))
a.status, b.status = "running", "queued"
panes[1].error, panes[1].exited = nil, 0
agents = {{pane = 2, alive = true, state = "exited"}}
finish()
assert(posts == 0 and not next(shown))
`))

test('dismissal, disappearance, restart and handoff retire stale completion IDs once',()=>run(noticeHarness+`
finish()
a.dismissed = true
snapshot(nil, {a})
assert(removed["orch:a"] == 1 and removed["orch:b"] == 1)
a.dismissed, a.status, b.status = false, "running", "running"
finish()
a.status, b.coordinatorId = "queued", "me"
snapshot({a}, {b})
assert(removed["orch:a"] == 2 and removed["orch:b"] == 2)
b.status, b.coordinatorId = "queued", "peer"
finish()
handle({type = "status_snapshot", bindings = {me, peer}, recent = {a, b}, coordinators = {
	{id = "me", pane = "2", windowKey = "win", state = "attached", activeCount = 0, interruptedCount = 0},
	{id = "peer", pane = "2", windowKey = "other", state = "attached", activeCount = 0, interruptedCount = 0},
}}, cx)
assert(removed["orch:a"] == 3 and removed["orch:b"] == 3 and posts == 6)
`))

test('waiting notices survive focus until resolved and suppressed notifications need no removal',()=>run(noticeHarness+`
a.waiting = true
snapshot({a, b})
focus(1)
assert(shown["orch:a"].title == "Ada needs input" and not next(removed))
a.waiting = false
snapshot({a, b})
assert(removed["orch:a"] == 1)
cx.notify = function() return false end
finish()
events.unload({}, cx)
assert(removed["orch:a"] == 1 and not removed["orch:b"])
`))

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
tern.timer = function() return {cancel = tern.noop} end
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
tern.getenv = tern.noop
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
scans, lists, tern.refreshes = 0, 0, 0
for i = 1, 5 do
	focus(2)
	current(2, "muted")
	focus(1)
	current(1, "accent")
end
assert(not next(css_calls) and probes == 0 and scans == 0 and lists == 0 and tern.refreshes == 0)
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
tern.replies["/api/coordinators/validate"] = {ok = false}
act("go")
assert(focused == 1 and requests["/api/coordinators/validate"].body.coordinatorId == "peer")
tern.replies["/api/coordinators/validate"] = {ok = true}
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

test('new agent block delegates native automatic placement and preserves explicit sides and tabs',()=>run(`
tern.getenv = tern.noop
local settings, calls = {}, {}
cx.settings = {get = function(_, key) return settings[key] end}
cx.layout.split = function(_, target, dir, launch)
	table.insert(calls, {kind = "split", target = target, dir = dir, command = launch.command})
	return 3
end
cx.layout.new_tab = function(_, launch)
	table.insert(calls, {kind = "new_tab", command = launch.command})
	return 3
end
local new_agent_block = events.override.new_agent_block
assert(new_agent_block)
for _, pane in ipairs({1, 2}) do
	focused = pane
	settings, calls = {}, {}
	assert(new_agent_block(cx) == false and #calls == 0)
	settings = {new_splits = "auto"}
	assert(new_agent_block(cx) == false and #calls == 0)
end
for _, pane in ipairs({1, 2}) do
	focused = pane
	settings = {new_splits = "right"}
	calls = {}
	assert(new_agent_block(cx) == true)
	assert(#calls == 1 and calls[1].kind == "split" and calls[1].target == pane and calls[1].dir == "right" and calls[1].command == "omp")
	settings = {new_splits = "below"}
	calls = {}
	assert(new_agent_block(cx) == true)
	assert(#calls == 1 and calls[1].kind == "split" and calls[1].target == pane and calls[1].dir == "down" and calls[1].command == "omp")
end
focused = 1
settings = {agent_placement = "new_tab"}
calls = {}
assert(new_agent_block(cx) == true)
assert(#calls == 1 and calls[1].kind == "new_tab" and calls[1].command == "omp")
settings = {agent_placement = "replace_if_alone"}
assert(new_agent_block(cx) == false)
tern.getenv = function(name) return name == "TERN_ORCH_NO_WRAP_AGENTS" and "omp" or nil end
settings = {new_splits = "right"}
calls = {}
assert(new_agent_block(cx) == false and #calls == 0)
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
cx.hosts.switch = tern.noop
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
tern.replies["/api/sessions"] = {sessions = {{id = "me"}}}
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
assert(notes.a.badge == "A" and notes.b.badge == "B" and tern.pane_notes[2].a.badge == "A")
assert(notes.a.surface == "chat" and notes.b.surface == "other")
surface.surface.id = "chat"
audit({b})
assert(notes.a.badge == "A" and notes.b.badge == "B" and notes.b.surface == "chat")
assert(tern.pane_notes[2].a.surface == "chat" and not tern.pane_notes[2].b)
clear(nil)
assert(tern.pane_notes[2].a.badge == "A")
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

const workerHarness=`
local viewer = {id = "viewer", pane = "3", windowKey = "win", generation = 9, provider = "codex"}
tern.pane_notes[3] = {}
local pane_notes = tern.pane_notes
cx.timers = {}
local function run_timers()
	local pending = cx.timers
	cx.timers = {}
	for _, item in ipairs(pending) do item.callback(cx) end
end
local function snapshot(extra)
	local x = {type = "snapshot", bindings = {me, peer, viewer}, attached = {}, workers = {}}
	for key, value in pairs(extra or {}) do x[key] = value end
	handle(x, cx)
end
local function pin(id, extra)
	local p = {id = id, badge = "Check", note = "Verify claim", tone = "warning", look = "highlight",
		ranges = {{node = "orch.chat.w1.d1.output", from = 0, to = 5, of = "source"}}}
	for key, value in pairs(extra or {}) do p[key] = value end
	return p
end
local function worker_pins(pins, extra)
	local x = {type = "worker_pins", pane = "2", windowKey = "win", workerId = "w1", dispatchId = "d1",
		surface = "orch.worker.screen.1", workerName = "Alice", pins = pins}
	for key, value in pairs(extra or {}) do x[key] = value end
	handle(x, cx)
end
tern.timer = function(delay, callback)
	table.insert(cx.timers, {delay = delay, callback = callback})
	return {cancel = tern.noop}
end
snapshot()
`

test('worker pins apply exact native ranges on a secondary screen surface and are display-only',()=>run(workerHarness+`
local scans, original = 0, cx.session.surface
cx.session.surface = function(...) scans += 1; return original(...) end
worker_pins({pin("wpin:w1:d1:a", {surface = "orch.worker.screen.1"})})
assert(scans == 0 and renders == 1)
local note = pane_notes[2]["wpin:w1:d1:a"]
assert(note.surface == "orch.worker.screen.1" and note.badge == "Check" and note.title == "Verify claim" and note.tone == "warning" and note.look == "highlight")
assert(#note.ranges == 1 and note.ranges[1].node == "orch.chat.w1.d1.output" and note.ranges[1].from == 0 and note.ranges[1].to == 5)
assert(events.annotation({act = "click", pane = 2, id = "wpin:w1:d1:a"}, cx) == true)
assert(menu and #menu == 1 and menu[1].label == "Alice" and menu[1].detail == "Verify claim" and not menu[1].id and not menu[1].action and not requests["/api/widget/action"] and renders == 1)
worker_pins({pin("wpin:w1:d1:a", {badge = "Updated", ranges = {{node = "orch.chat.w1.d1.answer", from = 2, to = 9, of = "drawn"}}})})
assert(renders == 2 and pane_notes[2]["wpin:w1:d1:a"].badge == "Updated" and pane_notes[2]["wpin:w1:d1:a"].ranges[1].node == "orch.chat.w1.d1.answer")
worker_pins({pin("wpin:w1:d1:a", {badge = "Updated", ranges = {{node = "orch.chat.w1.d1.answer", from = 2, to = 9, of = "drawn"}}})})
assert(renders == 2)
worker_pins({pin("wpin:w1:d1:b", {badge = "Second"})})
assert(not pane_notes[2]["wpin:w1:d1:a"] and pane_notes[2]["wpin:w1:d1:b"].badge == "Second" and renders == 3)
worker_pins({})
assert(not next(pane_notes[2]) and not next(pane_notes[1]) and not next(pane_notes[3]))
worker_pins({pin("wpin:w1:d1:c", {badge = "Restored"})})
assert(pane_notes[2]["wpin:w1:d1:c"].badge == "Restored" and renders == 4)
`))

test('worker pins accept inline anchors and reject mismatched surfaces, invalid ranges and sibling collisions',()=>run(workerHarness+`
worker_pins({pin("wpin:w1:inline", {surface = "main", ranges = {{node = "orch.agent.w1.body", from = 0, to = 4, of = "drawn"}}})}, {pane = "1", surface = "main"})
assert(pane_notes[1]["wpin:w1:inline"].surface == "main" and pane_notes[1]["wpin:w1:inline"].ranges[1].node == "orch.agent.w1.body")
worker_pins({pin("wpin:w1:no-top", {surface = "orch.worker.screen.1"})}, {surface = nil})
assert(pane_notes[2]["wpin:w1:no-top"].surface == "orch.worker.screen.1")
worker_pins({pin("wrong-window")}, {windowKey = "other"})
assert(not pane_notes[2]["wrong-window"])
for _, bad in ipairs({
	{"bad-surface", {surface = "orch.worker.screen.2"}},
	{"bad-range", {ranges = {{node = "n", from = 4, to = 4, of = "drawn"}}}},
	{"bad-of", {ranges = {{node = "n", from = 0, to = 4, of = "other"}}}},
}) do
	worker_pins({pin(bad[1], bad[2])}, {pane = "1", surface = "main"})
	assert(not pane_notes[1][bad[1]], bad[1])
end
worker_pins({pin("wpin:w2:inline", {surface = "main", ranges = {{node = "orch.agent.w2.body", from = 0, to = 4, of = "drawn"}}})}, {pane = "1", surface = "main", workerId = "w2"})
assert(pane_notes[1]["wpin:w1:inline"] and pane_notes[1]["wpin:w2:inline"])
worker_pins({pin("wpin:w1:inline")}, {pane = "1", surface = "main", workerId = "w2"})
assert(pane_notes[1]["wpin:w1:inline"] and pane_notes[1]["wpin:w2:inline"])
worker_pins({pin("wpin:w1:inline")}, {pane = "1", surface = "main", workerId = "w2"})
assert(pane_notes[1]["wpin:w1:inline"])
worker_pins({pin("wpin:w1:inline")}, {pane = "1", surface = "main", workerId = "w1"})
assert(pane_notes[1]["wpin:w1:inline"].ranges[1].node == "orch.chat.w1.d1.output")
`))

test('worker pins clear by id, worker, pane, close, unload and changed binding, then replay on snapshot',()=>run(workerHarness+`
worker_pins({pin("wpin:w1:a"), pin("wpin:w1:b")})
assert(pane_notes[2]["wpin:w1:a"] and pane_notes[2]["wpin:w1:b"])
handle({type = "worker_pins_clear", pane = "2", windowKey = "other", workerId = "w1", id = "wpin:w1:a"}, cx)
assert(pane_notes[2]["wpin:w1:a"])
handle({type = "worker_pins_clear", pane = "2", windowKey = "win", workerId = "w1", id = "wpin:w1:a"}, cx)
assert(not pane_notes[2]["wpin:w1:a"] and pane_notes[2]["wpin:w1:b"])
worker_pins({pin("wpin:w1:a"), pin("wpin:w1:b")})
handle({type = "worker_pins_clear", pane = "2", windowKey = "win", workerId = "w1"}, cx)
assert(not next(pane_notes[2]))
worker_pins({pin("wpin:w1:a")})
snapshot()
assert(not pane_notes[2]["wpin:w1:a"])
local before = renders
snapshot({workerPins = {{pane = "2", windowKey = "win", workerId = "w1", dispatchId = "d1", surface = "orch.worker.screen.1", workerName = "Alice", pins = {pin("wpin:w1:a")}}}})
assert(renders == before + 1 and pane_notes[2]["wpin:w1:a"])
worker_pins({pin("wpin:w1:inline", {surface = "main"})}, {pane = "1", surface = "main"})
assert(pane_notes[1]["wpin:w1:inline"])
handle({type = "status_snapshot", bindings = {{id = "me", pane = "1", windowKey = "win", generation = 8, provider = "codex"}, peer, viewer}}, cx)
assert(not pane_notes[1]["wpin:w1:inline"] and pane_notes[2]["wpin:w1:a"])
worker_pins({pin("wpin:w1:inline", {surface = "main"})}, {pane = "1", surface = "main"})
assert(pane_notes[1]["wpin:w1:inline"])
events.pane_closed({pane = 2}, cx)
assert(not next(pane_notes[2]) and pane_notes[1]["wpin:w1:inline"])
events.unload({}, cx)
assert(not next(pane_notes[1]) and not next(pane_notes[2]))
`))

test('parent worker quotes stay on coordinator prose and skip sibling inline subtrees and worker screens',()=>run(workerHarness+`
surface = {surface = {id = "chat"}, main = {id = "coord", k = "col", c = {
	{id = "message", k = "md", p = {text = "Coordinator quote alpha"}},
	{id = "hidden", k = "md", p = {text = "quote alpha", hidden = true}},
	{id = "orch.agent.wrap.w2", k = "row", c = {{id = "orch.agent.w2.body", k = "md", p = {text = "sibling quote alpha"}}}},
	{id = "orch.chat.w3.reply", k = "md", p = {text = "sibling quote alpha"}},
}}}
audit({{id = "parent", badge = "Parent", note = "Review", quote = "quote alpha"}})
assert(pane_notes[1].parent and pane_notes[1].parent.ranges[1].node == "message" and pane_notes[1].parent.ranges[1].from == 12 and pane_notes[1].parent.ranges[1].to == 23)
surface.surface.id = "orch.worker.screen.4"
audit({{id = "wrong-surface", badge = "Parent", note = "Review", quote = "quote alpha"}})
assert(not pane_notes[1]["wrong-surface"])
surface.surface.id = "chat"
audit({{id = "wpin:coordinator:w1:old", badge = "Old", note = "Old parent pin", quote = "quote alpha"}})
assert(pane_notes[1]["wpin:coordinator:w1:old"])
snapshot({workerAnnotations = {{pane = "1", windowKey = "win", workerId = "w1", workerName = "Parent", pins = {
	{id = "wpin:coordinator:w1:new", badge = "Parent", note = "Replayed", quote = "quote alpha"},
}}}})
assert(not pane_notes[1]["wpin:coordinator:w1:old"] and pane_notes[1]["wpin:coordinator:w1:new"].ranges[1].node == "message" and pane_notes[1]["wpin:coordinator:w1:new"].badge == "Parent")
`))

test('worker pin updates and clears never disturb coordinator pins or other workers',()=>run(workerHarness+`
surface = {surface = {id = "chat"}, main = {id = "message", k = "md", p = {text = "Coordinator quote alpha"}}}
audit({{id = "shared", badge = "Coordinator", note = "Keep", quote = "quote alpha"}})
assert(pane_notes[1].shared.badge == "Coordinator")
worker_pins({pin("shared", {surface = "main"})}, {pane = "1", surface = "main"})
assert(pane_notes[1].shared.badge == "Coordinator" and pane_notes[1].shared.title == "Keep")
worker_pins({pin("wpin:w1:a")})
worker_pins({pin("wpin:w2:b")}, {workerId = "w2"})
handle({type = "worker_pins_clear", pane = "2", windowKey = "win", workerId = "w1"}, cx)
assert(not pane_notes[2]["wpin:w1:a"] and pane_notes[2]["wpin:w2:b"] and pane_notes[1].shared.badge == "Coordinator")
events.pane_closed({pane = 2}, cx)
assert(not next(pane_notes[2]) and pane_notes[1].shared.badge == "Coordinator")
`))

test('snapshot reconciliation preserves coordinator and report pins while replacing live worker parent pins',()=>run(workerHarness+`
surface = {surface = {id = "chat"}, main = {id = "message", k = "md", p = {text = "Coordinator quote alpha and report quote beta"}}}
audit({{id = "coord", badge = "Coordinator", note = "Keep", quote = "Coordinator quote"}})
handle({type = "annotations", pane = "1", windowKey = "win", workerId = "w1", workerName = "Reporter", pins = {
	{id = "report:1", badge = "Report", note = "Report note", quote = "report quote"},
}}, cx)
audit({{id = "wpin:coordinator:w1:stale", badge = "Stale", note = "Old", quote = "Coordinator quote"}})
snapshot({workerAnnotations = {{pane = "1", windowKey = "win", workerId = "w1", workerName = "Parent", pins = {
	{id = "wpin:coordinator:w1:live", badge = "Live", note = "Replayed", quote = "Coordinator quote"},
}}}})
assert(pane_notes[1].coord and pane_notes[1].coord.badge == "Coordinator" and pane_notes[1]["report:1"] and pane_notes[1]["report:1"].badge == "Report")
assert(not pane_notes[1]["wpin:coordinator:w1:stale"] and pane_notes[1]["wpin:coordinator:w1:live"] and pane_notes[1]["wpin:coordinator:w1:live"].badge == "Live")
`))

test('deferred parent pins survive worker screens, replay on restored surface, and honor clears and stale generations',()=>run(workerHarness+`
surface = {surface = {id = "orch.worker.screen.4"}, main = {id = "worker", k = "md", p = {text = "Coordinator quote alpha"}}}
audit({{id = "wpin:coordinator:w1:a", badge = "Parent", note = "Deferred", quote = "Coordinator quote"}}, "1")
assert(not pane_notes[1]["wpin:coordinator:w1:a"])
surface.surface.id = "chat"
events.focus({pane = 1}, cx)
assert(pane_notes[1]["wpin:coordinator:w1:a"] and pane_notes[1]["wpin:coordinator:w1:a"].badge == "Parent")
surface.surface.id = "orch.worker.screen.4"
audit({{id = "wpin:coordinator:w1:b", badge = "Cleared", note = "Should not return", quote = "Coordinator quote"}})
handle({type = "annotations_clear", pane = "1", windowKey = "win", id = "wpin:coordinator:w1:b"}, cx)
surface.surface.id = "chat"
events.focus({pane = 1}, cx)
assert(not pane_notes[1]["wpin:coordinator:w1:b"])
surface.surface.id = "orch.worker.screen.4"
audit({{id = "coord-pending", badge = "Coordinator", note = "Pending", quote = "Coordinator quote"}})
snapshot({workerAnnotations = {}})
assert(not pane_notes[1]["coord-pending"])
surface.surface.id = "chat"
events.focus({pane = 1}, cx)
assert(pane_notes[1]["coord-pending"] and pane_notes[1]["coord-pending"].badge == "Coordinator")
surface.surface.id = "orch.worker.screen.4"
audit({{id = "coord-stale", badge = "Stale", note = "Old generation", quote = "Coordinator quote"}})
handle({type = "status_snapshot", bindings = {{id = "me", pane = "1", windowKey = "win", generation = 8, provider = "codex"}, peer, viewer}}, cx)
surface.surface.id = "chat"
events.focus({pane = 1}, cx)
assert(not pane_notes[1]["coord-stale"])
`))

test('worker exit retries deferred parent pins after the worker surface closes',()=>run(workerHarness+`
surface = {surface = {id = "orch.worker.screen.4"}, main = {id = "worker", k = "md", p = {text = "Coordinator quote alpha"}}}
audit({{id = "wpin:coordinator:w1:exit", badge = "Parent", note = "After exit", quote = "Coordinator quote"}}, "1")
assert(not pane_notes[1]["wpin:coordinator:w1:exit"])
handle({type = "worker_pins", pane = "1", windowKey = "win", workerId = "w1", closed = true}, cx)
assert(not pane_notes[1]["wpin:coordinator:w1:exit"])
surface.surface.id = "chat"
run_timers()
assert(pane_notes[1]["wpin:coordinator:w1:exit"] and pane_notes[1]["wpin:coordinator:w1:exit"].badge == "Parent")
`))

test('parent worker annotations defer during inline worker chat and replay once coordinator prose is restored',()=>run(workerHarness+`
surface = {surface = {id = "chat"}, main = {id = "coord", k = "col", c = {
	{id = "message", k = "md", p = {text = "Coordinator quote alpha", hidden = true}},
	{id = "orch.chat.w1.d1.output", k = "md", p = {text = "Worker quote alpha"}},
}}}
audit({{id = "wpin:coordinator:w1:inline", badge = "Parent", note = "Deferred inline", quote = "Coordinator quote alpha"}}, "1")
assert(not pane_notes[1]["wpin:coordinator:w1:inline"])
snapshot({workerAnnotations = {{pane = "1", windowKey = "win", workerId = "w1", workerName = "Parent", pins = {
	{id = "wpin:coordinator:w1:inline", badge = "Parent", note = "Deferred inline", quote = "Coordinator quote alpha"},
}}}})
assert(not pane_notes[1]["wpin:coordinator:w1:inline"])
surface = {surface = {id = "chat"}, main = {id = "coord", k = "col", c = {
	{id = "message", k = "md", p = {text = "Coordinator quote alpha"}},
	{id = "orch.agent.wrap.w1", k = "row", p = {hidden = true}},
	{id = "orch.worker.composer", k = "col", p = {hidden = true}},
}}}
events.focus({pane = 1}, cx)
assert(pane_notes[1]["wpin:coordinator:w1:inline"] and pane_notes[1]["wpin:coordinator:w1:inline"].badge == "Parent" and pane_notes[1]["wpin:coordinator:w1:inline"].ranges[1].node == "message")
`))

test('snapshot reconciliation clears changed parent pins before resolving updated quotes',()=>run(workerHarness+`
surface = {surface = {id = "chat"}, main = {id = "message", k = "md", p = {text = "Coordinator quote alpha and replacement quote beta"}}}
audit({
	{id = "wpin:coordinator:w1:same", badge = "Same", note = "Keep", quote = "Coordinator quote alpha"},
	{id = "wpin:coordinator:w1:gone", badge = "Old", note = "Old note", quote = "Coordinator quote alpha"},
	{id = "wpin:coordinator:w1:moved", badge = "Old", note = "Old note", quote = "Coordinator quote alpha"},
	{id = "wpin:coordinator:w1:styled", badge = "Old", note = "Old note", quote = "Coordinator quote alpha"},
})
assert(pane_notes[1]["wpin:coordinator:w1:same"] and pane_notes[1]["wpin:coordinator:w1:gone"] and pane_notes[1]["wpin:coordinator:w1:moved"] and pane_notes[1]["wpin:coordinator:w1:styled"])
snapshot({workerAnnotations = {{pane = "1", windowKey = "win", workerId = "w1", workerName = "Parent", pins = {
	{id = "wpin:coordinator:w1:same", badge = "Same", note = "Keep", quote = "Coordinator quote alpha"},
	{id = "wpin:coordinator:w1:gone", badge = "New", note = "New note", quote = "no longer present"},
	{id = "wpin:coordinator:w1:moved", badge = "Moved", note = "Moved note", quote = "replacement quote"},
	{id = "wpin:coordinator:w1:styled", badge = "Styled", note = "Styled note", tone = "success", look = "highlight", quote = "Coordinator quote alpha"},
}}}})
assert(pane_notes[1]["wpin:coordinator:w1:same"].badge == "Same" and not pane_notes[1]["wpin:coordinator:w1:gone"])
local moved, styled = pane_notes[1]["wpin:coordinator:w1:moved"], pane_notes[1]["wpin:coordinator:w1:styled"]
assert(moved.badge == "Moved" and moved.title == "Moved note" and moved.ranges[1].from == 28 and moved.ranges[1].to == 45)
assert(styled.badge == "Styled" and styled.tone == "success" and styled.look == "highlight" and styled.title == "Styled note")
`))

test('native omp transcript capture reports only explicit restrictive command stamps',()=>run(paneHarness+`
local function capture(pane, source, mode, agent_command)
	panes[pane.pane] = pane
	agents = agent_command and {{pane = pane.pane, command = agent_command}} or {}
	tern.replies["/api/panes/" .. pane.pane .. "/transcript"] = {ok = true}
	handle({type = "capture_transcript", requestId = "cap" .. pane.pane, pane = pane.pane}, cx)
	local body = requests["/api/panes/" .. pane.pane .. "/transcript"].body
	if source then assert(body.source_agent == source, tostring(pane.pane)) end
	assert(body.mode_label == mode, pane.command or tostring(pane.pane))
	return body
end
capture({pane = 3, kind = "agent", command = "omp"}, "omp", "always-ask", "omp --approval-mode=always-ask")
capture({pane = 4, kind = "agent", command = "omp", args = {"--approval-mode", "always-ask-cached"}}, "omp", "always-ask-cached")
capture({pane = 5, kind = "agent", command = "bun", args = {"run", "cli.ts", "tsp-wrap", "--", "omp", "--approval-mode=write"}}, "omp", "write")
capture({pane = 6, kind = "terminal", running = {line = "tsp-wrap --omp-args -- omp --plan"}}, "omp", "plan")
capture({pane = 7, kind = "agent", agent = {command = "omp --approval-mode=always-ask"}}, "omp", "always-ask")
capture({pane = 8, kind = "agent", program = "agent"}, "omp", "plan", "bash -lc \\"omp --plan\\"")
capture({pane = 9, kind = "agent", command = "env FOO=1 omp --approval-mode=always-ask -- --approval-mode=write"}, "omp", "always-ask")
capture({pane = 10, kind = "agent", command = "omp --plan --approval-mode=write"}, "omp", "plan")
capture({pane = 18, kind = "agent", command = "omp --approval-mode=write --plan"}, "omp", "plan")
capture({pane = 19, kind = "agent", command = "omp --approval-mode=yolo --plan"}, "omp", "plan")
capture({pane = 20, kind = "agent", command = "omp --plan --approval-mode=yolo"}, "omp", "plan")
capture({pane = 21, kind = "agent", command = "omp --approval-mode write --plan"}, "omp", "plan")
capture({pane = 22, kind = "agent", program = "omp", args = {"--approval-mode=always-ask", "review acp code"}}, "omp", "always-ask")
capture({pane = 23, kind = "agent", command = "omp --approval-mode=always-ask 'review acp code'"}, "omp", "always-ask")
capture({pane = 24, kind = "agent", program = "omp", args = {"please explain --plan"}}, "omp", nil)
capture({pane = 25, kind = "agent", program = "omp", args = {"--approval-mode=always-ask", "please explain --plan"}}, "omp", "always-ask")
capture({pane = 26, kind = "agent", program = "bash", args = {"-lc", "omp --plan"}}, "omp", "plan")
capture({pane = 27, kind = "agent", program = "tsp-wrap", args = {"--omp-args", "--", "omp", "--approval-mode=write"}}, "omp", "write")
capture({pane = 28, kind = "agent", program = "env", args = {"FOO=1", "omp", "--plan"}}, "omp", "plan")
for _, ordinary in ipairs({
	{pane = 11, kind = "agent", command = "omp -- --plan"},
	{pane = 12, kind = "agent", command = "omp --model --plan"},
	{pane = 13, kind = "agent", command = "omp 'please use --plan and --approval-mode=write'"},
	{pane = 14, kind = "agent", command = "omp --approval-mode=yolo"},
	{pane = 15, kind = "agent", command = "omp --approval-mode=write --approval-mode=yolo"},
	{pane = 16, kind = "agent", command = "omp --approval-mode"},
	{pane = 17, kind = "agent", command = "echo omp --plan"},
}) do
	capture(ordinary)
end
capture({pane = 29, kind = "agent", command = "cmd /c tern acp codex"}, "codex", nil)
capture({pane = 30, kind = "agent", program = "powershell", args = {"-NoProfile", "-Command", "omp", "--approval-mode", "write"}}, "omp", "write")
capture({pane = 31, kind = "agent", program = "pwsh", args = {"-c", "omp --approval-mode=always-ask"}}, "omp", "always-ask")
capture({pane = 32, kind = "agent", program = "bash", args = {"-c", "omp", "--plan"}}, "omp", nil)
capture({pane = 33, kind = "agent", program = "bash", args = {"-c", "omp --plan", "--approval-mode=write"}}, "omp", "plan")
local body = capture({pane = 34, kind = "agent", command = "bash script.sh -c \\"omp --plan\\""})
assert(body.source_agent ~= "omp")
local fetched = 0
cx.agents.transcript = function()
	fetched += 1
	return {{role = "user", text = "History"}}
end
panes[35] = {pane = 35, kind = "agent", program = "omp", args = {"--plan"}}
agents = {}
tern.replies["/api/panes/35/transcript"] = {ok = true}
handle({type = "capture_transcript", requestId = "mode35", pane = 35, modeOnly = true}, cx)
body = requests["/api/panes/35/transcript"].body
assert(fetched == 0 and body.request_id == "mode35" and body.mode_label == "plan" and not body.turns and not body.source_agent and not body.cwd)
panes[36] = {pane = 36, kind = "agent", program = "omp", args = {}}
tern.replies["/api/panes/36/transcript"] = {ok = true}
handle({type = "capture_transcript", requestId = "mode36", pane = 36, modeOnly = true}, cx)
body = requests["/api/panes/36/transcript"].body
assert(fetched == 0 and body.request_id == "mode36" and not body.mode_label and not body.turns)
`))

test('handoff commands preserve omp and map assisted destination modes and restrictions',()=>run(`
tern.runtime = {os = "windows"}
cx.settings = {get = function(_, key) return key == "shell" and "cmd" or nil end}
tern.replies["/api/handoffs/h/launched"] = {ok = true}
local started = {}
cx.agents.start = function(_, launch)
	table.insert(started, launch.command)
	return 99
end
local function expect(handoff, command)
	started = {}
	handoff.id, handoff.prompt, handoff.cwd = "h", handoff.prompt or "Continue", handoff.cwd or "/work"
	handle({type = "launch_handoff", requestId = "h", handoff = handoff}, cx)
	assert(#started == 1 and started[1] == command, tostring(started[1]) .. " ~= " .. command)
end
expect({agent = "omp", mode = "ask"}, 'omp "--approval-mode=always-ask"')
expect({agent = "omp", mode = "read-only"}, 'omp "--approval-mode=always-ask"')
expect({agent = "omp", mode = "accept-edits"}, 'omp "--approval-mode=write"')
expect({agent = "omp", mode = "auto"}, 'omp "--approval-mode=yolo"')
expect({agent = "omp", mode = "full-access"}, 'omp "--approval-mode=yolo"')
expect({agent = "omp"}, 'omp')
expect({agent = "omp", model = "m", effort = "high"}, 'omp "--model=m" "--thinking=high"')
expect({agent = "claude"}, 'tern acp claude')
expect({agent = "claude", mode = "auto"}, 'tern acp claude --mode auto')
expect({agent = "claude", mode = "accept-edits"}, 'tern acp claude --mode default')
expect({agent = "claude", mode = "accept-edits", sourceAgent = "omp"}, 'tern acp claude --mode acceptEdits')
expect({agent = "claude", mode = "ask"}, 'tern acp claude --mode default')
expect({agent = "claude", mode = "read-only"}, 'tern acp claude --mode plan')
expect({agent = "claude", mode = "full-access"}, 'tern acp claude --mode bypassPermissions')
expect({agent = "codex", mode = "auto"}, 'tern acp codex --mode agent')
expect({agent = "codex", mode = "ask"}, 'tern acp codex --mode workspace-write')
expect({agent = "codex", mode = "read-only"}, 'tern acp codex --mode read-only')
expect({agent = "agy", mode = "auto"}, 'tern acp agy --mode auto')
expect({agent = "agy", mode = "ask"}, 'tern acp agy --mode default')
expect({agent = "agy", mode = "read-only"}, 'tern acp agy --mode plan')
expect({agent = "copilot", mode = "auto"}, 'tern acp copilot --mode copilot:auto')
expect({agent = "copilot", mode = "ask"}, 'tern acp copilot --mode copilot:ask')
expect({agent = "copilot", mode = "read-only"}, 'tern acp copilot --mode copilot:ask')
expect({agent = "devin", mode = "auto"}, 'tern acp devin --mode smart')
expect({agent = "devin", mode = "accept-edits"}, 'tern acp devin --mode accept-edits')
expect({agent = "devin", mode = "ask"}, 'tern acp devin --mode ask')
expect({agent = "devin", mode = "read-only"}, 'tern acp devin --mode plan')
expect({agent = "zcode", mode = "auto"}, 'tern acp zcode --mode guarded')
expect({agent = "zcode", mode = "accept-edits"}, 'tern acp zcode --mode edit')
expect({agent = "zcode", mode = "ask"}, 'tern acp zcode --mode build')
expect({agent = "zcode", mode = "read-only"}, 'tern acp zcode --mode plan')
expect({agent = "other", mode = "accept-edits"}, 'tern acp other --mode accept-edits')
expect({agent = "vibe", mode = "auto", nativeMode = "smart-approve"}, 'tern acp vibe --mode smart-approve')
expect({agent = "other", mode = "auto", nativeMode = "https://agentclientprotocol.com/protocol/session-modes#Smart_Approve"}, 'tern acp other --mode "https://agentclientprotocol.com/protocol/session-modes#Smart_Approve"')
`))

test('remote host list returns filtered fields and requires the active binding',()=>run(`
tern.replies["/api/remote/reply"] = {ok = true}
local box = {id = 2, name = "box", kind = "remote", state = "connected", rtt_ms = 12.5, detail = {}, identity = {fingerprint = "f"}, panes = {2}, sessions = {1}}
local here = {id = 1, name = "local", kind = "local", state = "connected", detail = {error = "offline"}, panes = {1}, sessions = {}}
cx.hosts.list = function() return {here, box} end
cx.hosts.switch = function() error("must not switch hosts") end
handle({type = "remote_request", requestId = "l1", windowKey = "win", pane = 1, generation = 7, coordinatorId = "me", action = "list"}, cx)
local request = requests["/api/remote/reply"]
assert(request.method == "POST" and request.headers.authorization == "Bearer host")
local body = request.body
assert(body.requestId == "l1" and body.windowKey == "win" and body.error == nil and #body.result == 2)
assert(body.result[1].id == 1 and body.result[1].name == "local" and body.result[1].state == "connected" and body.result[1].kind == "local")
assert(body.result[1].compatible == true and body.result[1].rtt_ms == nil and body.result[1].error == "offline")
assert(body.result[2].id == 2 and body.result[2].name == "box" and body.result[2].kind == "remote" and body.result[2].rtt_ms == 12.5 and body.result[2].compatible == true)
assert(body.result[1].panes == nil and body.result[2].identity == nil and body.result[2].sessions == nil)
requests["/api/remote/reply"] = nil
handle({type = "remote_request", requestId = "l2", windowKey = "win", pane = 1, generation = 6, coordinatorId = "me", action = "list"}, cx)
assert(requests["/api/remote/reply"].body.error == "Session changed" and requests["/api/remote/reply"].body.result == nil)
requests["/api/remote/reply"] = nil
handle({type = "remote_request", requestId = "l3", windowKey = "other", pane = 1, generation = 7, coordinatorId = "me", action = "list"}, cx)
assert(not requests["/api/remote/reply"])
requests["/api/remote/reply"] = nil
handle({type = "remote_request", requestId = "l4", windowKey = "win", pane = 1, generation = 7, coordinatorId = "me", action = "approve"}, cx)
assert(requests["/api/remote/reply"].body.error == "Unknown remote action" and requests["/api/remote/reply"].body.result == nil)
`))

test('remote send targets the explicit host id with v2 envelopes and rejects stale or ambiguous hosts',()=>run(`
tern.replies["/api/remote/reply"] = {ok = true}
local box = {id = 2, name = "box", kind = "remote", state = "connected", detail = {}}
local hosts = {box}
local switches, sends = 0, {}
cx.hosts.list = function() return hosts end
cx.hosts.switch = function() switches += 1 end
local original_window_key = cx.window_key
local function fresh(key)
	local context = table.clone(cx)
	context.window_key = function() return key end
	return context
end
local function send(id, host, envelope, answer, failure)
	requests["/api/remote/reply"], sends = nil, {}
	local active_key = cx.window_key
	cx.hosts.send = function(_, target, data, opts)
		table.insert(sends, {target = target, data = data, opts = opts})
		local context = fresh("win")
		return {next = function(_, callback)
			cx.window_key = function() return "stale" end
			callback(answer, failure, context)
		end}
	end
	handle({type = "remote_request", requestId = id, windowKey = "win", pane = "1", generation = 7, coordinatorId = "me", action = "send", host = host, envelope = envelope}, cx)
	cx.window_key = active_key
	return requests["/api/remote/reply"] and requests["/api/remote/reply"].body
end
local envelope = {v = 2, requestId = "r1", host = "box", body = "{}"}
local reply = {v = 2, requestId = "r1", receiver_id = "receiver", body = "{}"}
local body = send("s1", "box", envelope, reply)
assert(#sends == 1 and sends[1].target == 2 and sends[1].data.protocol == "tern-orch-remote-v2" and sends[1].data.envelope == envelope and sends[1].opts.timeout_ms == 300000)
assert(body.result.v == 2 and body.result.receiver_id == "receiver" and body.error == nil)
body = send("s2", "box", envelope, {error = "denied by peer"})
assert(body.error == "denied by peer" and body.remote == true and body.result == nil)
body = send("s3", "box", envelope, nil, "timed out")
assert(body.error == "timed out" and body.remote == nil and body.result == nil)
body = send("s4", "box", nil, reply)
assert(#sends == 0 and body.error == "Missing remote envelope")
body = send("s4b", "box", "not-an-envelope", reply)
assert(#sends == 0 and body.error == "Missing remote envelope")
box.state = "stalled"
body = send("s5", "box", envelope, reply)
assert(#sends == 0 and body.error == "Remote host is not connected")
box.state = "connected"
hosts = {box, {id = 3, name = "box", kind = "remote", state = "connected"}}
body = send("s6", "box", envelope, reply)
assert(#sends == 0 and body.error == "Remote host is not connected")
hosts = {box, {id = 1, name = "local", kind = "local", state = "connected"}}
body = send("s7", "local", envelope, reply)
assert(#sends == 0 and body.error == "Remote host is not connected")
hosts = {box}
body = send("s8", "missing", envelope, reply)
assert(#sends == 0 and body.error == "Remote host is not connected" and switches == 0)
body = send("s8a", "2", envelope, reply)
assert(#sends == 0 and body.error == "Remote host is not connected")
hosts = {{id = 5, name = "2", kind = "remote", state = "connected"}}
body = send("s8b", "2", envelope, reply)
assert(#sends == 1 and sends[1].target == 5 and body.result.receiver_id == "receiver")
hosts = {box}
requests["/api/remote/reply"], sends = nil, {}
handle({type = "remote_request", requestId = "s9", windowKey = "win", pane = "1", generation = 6, coordinatorId = "me", action = "send", host = "box", envelope = envelope}, cx)
assert(#sends == 0 and requests["/api/remote/reply"].body.error == "Session changed")
local current = cx.window_key
cx.window_key = function() return "other" end
body = send("s9a", "box", envelope, reply)
assert(#sends == 0 and body.error == "Session changed")
cx.window_key = current
local pending
cx.hosts.send = function(_, target, data, opts)
	table.insert(sends, {target = target, data = data, opts = opts})
	return {next = function(_, callback) pending = callback end}
end
requests["/api/remote/reply"], sends = nil, {}
handle({type = "remote_request", requestId = "s10", windowKey = "win", pane = "1", generation = 7, coordinatorId = "me", action = "send", host = "box", envelope = envelope}, cx)
assert(pending and not requests["/api/remote/reply"])
local changed = table.clone(me)
changed.generation = 8
handle({type = "snapshot", bindings = {changed, peer}}, cx)
cx.window_key = function() return "stale" end
pending(reply, nil, fresh("win"))
assert(requests["/api/remote/reply"].body.error == "Session changed" and requests["/api/remote/reply"].body.result == nil)
cx.window_key = original_window_key
handle({type = "snapshot", bindings = {me, peer}}, cx)
requests["/api/remote/reply"], sends = nil, {}
handle({type = "remote_request", requestId = "s11", windowKey = "win", pane = "1", generation = 7, coordinatorId = "me", action = "send", host = "box", envelope = envelope}, cx)
assert(pending and not requests["/api/remote/reply"])
cx.window_key = function() return "stale" end
pending(reply, nil, fresh("win"))
assert(requests["/api/remote/reply"].body.error == nil and requests["/api/remote/reply"].body.result.receiver_id == "receiver")
cx.window_key = original_window_key
requests["/api/remote/reply"], sends = nil, {}
handle({type = "remote_request", requestId = "s12", windowKey = "win", pane = "1", generation = 7, coordinatorId = "me", action = "send", host = "box", envelope = envelope}, cx)
cx.window_key = function() return "stale" end
pending(reply, nil, nil)
assert(requests["/api/remote/reply"].body.error == "Session changed" and requests["/api/remote/reply"].body.result == nil)
cx.window_key = original_window_key
`))

test('remote jobs command exposes local receiver state, warns before enable and forgets outbound grants in one step',()=>run(`
local actions, auth, enabled, menus = {}, nil, false, {}
local original_window_key = cx.window_key
local fresh
local function record_pick(_, options)
	table.insert(menus, options.items)
	local want = type(choice) == "table" and table.remove(choice, 1) or choice
	return {next = function(_, callback)
		for _, item in ipairs(options.items) do
			if want == item.label then
				callback(item, nil, fresh)
				return
			end
		end
	end}
end
fresh = table.clone(cx)
fresh.window_key = function() return "win" end
fresh.pick = record_pick
cx.pick = record_pick
tern.fetch = function(path, options, callback)
	assert(path == "/api/remote/settings" and options.method == "POST")
	auth = options.headers.authorization
	local action = options.body.action
	table.insert(actions, action)
	if action == "enable" then enabled = true elseif action == "disable" then enabled = false end
	cx.window_key = function() return "stale" end
	callback({status = 200, body = {enabled = enabled}}, fresh)
	cx.window_key = original_window_key
end
local function labels(items)
	local out = {}
	for _, item in ipairs(items) do out[item.label] = item end
	return out
end
local warning = "Trusts all Tern clients authorized for this machine user. Remote commands are NOT sandboxed."
local warning_clients = "Trusts all Tern clients authorized for this machine user"
local warning_sandbox = "Remote commands are NOT sandboxed"
choice = {"Enable local receiver", "Enable receiver"}
commands.remote_jobs(cx)
assert(auth == "Bearer host" and actions[1] == "status" and actions[2] == "enable")
local first = labels(menus[1])
assert(first["Local receiver: disabled"] and first["Enable local receiver"] and first["Forget outbound grants"] and not first["Disable local receiver"])
assert(menus[1][1].label == "Cancel" and first[warning_clients] and first[warning_sandbox])
assert(first["Enable local receiver"].detail == nil and first["Local receiver: disabled"].detail ~= warning)
local second = labels(menus[2])
assert(menus[2][1].label == "Cancel" and second[warning_clients] and second[warning_sandbox])
assert(second["Enable receiver"] and second["Enable receiver"].confirm == true and second["Enable receiver"].action == "enable")
assert(toast == "Local receiver enabled" and fresh.detail == warning)
actions, menus = {}, {}
enabled = false
choice = {"Enable local receiver", warning_clients}
commands.remote_jobs(cx)
assert(actions[1] == "status" and #actions == 1 and #menus == 2)
actions, menus = {}, {}
enabled = true
choice = {"Disable local receiver"}
commands.remote_jobs(cx)
assert(actions[1] == "status" and actions[2] == "disable" and #menus == 1)
local enabled_menu = labels(menus[1])
assert(enabled_menu["Local receiver: enabled"] and enabled_menu["Disable local receiver"] and not enabled_menu["Enable local receiver"])
assert(enabled_menu[warning_clients] and enabled_menu[warning_sandbox] and enabled_menu["Local receiver: enabled"].detail ~= warning)
assert(toast == "Local receiver disabled" and fresh.detail == "This machine no longer accepts remote jobs.")
actions, menus = {}, {}
choice = {"Forget outbound grants"}
commands.remote_jobs(cx)
assert(actions[1] == "status" and actions[2] == "revoke" and #menus == 1)
assert(toast == "Outbound remote grants forgotten" and string.find(fresh.detail, "disabled", 1, true))
actions, menus = {}, {}
choice = nil
commands.remote_jobs(cx)
assert(actions[1] == "status" and #actions == 1 and #menus == 1)
actions, menus = {}, {}
local pending
tern.fetch = function(_, _, callback) pending = callback end
choice = {"Enable local receiver", "Enable receiver"}
commands.remote_jobs(cx)
assert(pending and #menus == 0)
focused = 2
cx.window_key = function() return "stale" end
pending({status = 200, body = {enabled = false}}, fresh)
cx.window_key = original_window_key
focused = 1
assert(#menus == 0 and #actions == 0)
`))

test('remote jobs bind existing checkouts and restore managed workspaces with target warnings and stale guards',()=>run(`
local fresh = table.clone(cx)
fresh.window_key = function() return "win" end
local actions, bodies, menus, prompts, values = {}, {}, {}, {}, {}
local checkout_response = {enabled = false, checkouts = {{project = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", path = "/work/a"}}}
local stale_prompt = false
local function record_pick(_, options)
	table.insert(menus, options.items)
	local want = type(choice) == "table" and table.remove(choice, 1) or choice
	return {next = function(_, callback)
		for _, item in ipairs(options.items) do
			if want == item.label then callback(item, nil, fresh); return end
		end
	end}
end
local function prompt_mock(_, options)
	table.insert(prompts, options)
	local value = table.remove(values, 1)
	local context = fresh
	if stale_prompt then
		context = table.clone(fresh)
		context.window_key = function() return "stale" end
	end
	return {next = function(_, callback) callback(value, nil, context) end}
end
cx.pick = record_pick
fresh.pick = record_pick
cx.prompt = prompt_mock
fresh.prompt = prompt_mock
tern.fetch = function(path, options, callback)
	assert(path == "/api/remote/settings" and options.method == "POST")
	assert(options.headers.authorization == "Bearer host")
	local body = options.body
	table.insert(actions, body.action)
	table.insert(bodies, body)
	local response = checkout_response
	if body.action == "checkout" then
		response = body.path == "" and {enabled = false} or {enabled = false, checkouts = {{project = body.project, path = body.path}}}
	end
	callback({status = 200, body = response}, fresh)
end
local function labels(items)
	local out = {}
	for _, item in ipairs(items) do out[item.label] = item end
	return out
end
local warning = "Changing the workspace invalidates all grants to this receiver and disconnects existing remote job tracking (receiver ID rotates)."
choice = nil
commands.remote_jobs(cx)
local first = labels(menus[1])
assert(actions[1] == "status" and #actions == 1)
assert(first["Local receiver: disabled"] and first["Use existing checkout…"])
assert(first["Use existing checkout…"].action == "use_checkout")
local listed = first["Restore managed workspace · aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]
assert(listed and listed.detail == "/work/a" and listed.action == "restore")
actions, bodies, menus, prompts, values = {}, {}, {}, {}, {" /managed/a ", " /checkout/a "}
choice = {"Use existing checkout…", "Bind existing checkout"}
commands.remote_jobs(cx)
assert(actions[1] == "status" and actions[2] == "checkout" and #bodies == 2)
assert(bodies[2].action == "checkout" and bodies[2].project == "/managed/a" and bodies[2].path == "/checkout/a")
assert(#prompts == 2 and prompts[1].placeholder == "Managed workspace path or project ID" and prompts[2].placeholder == "Existing git checkout path")
local confirm_menu = labels(menus[2])
assert(confirm_menu["Cancel"] and confirm_menu["Bind existing checkout"] and confirm_menu["Bind existing checkout"].confirm == true)
assert(string.find(confirm_menu["Bind existing checkout"].detail, "/managed/a", 1, true))
assert(string.find(confirm_menu["Bind existing checkout"].detail, "/checkout/a", 1, true))
assert(string.find(confirm_menu["Bind existing checkout"].detail, warning, 1, true))
assert(toast == "Existing checkout bound" and string.find(fresh.detail, "/checkout/a", 1, true))
actions, bodies, menus, prompts, values = {}, {}, {}, {}, {}
choice = {"Restore managed workspace · aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "Restore managed workspace"}
commands.remote_jobs(cx)
assert(actions[1] == "status" and actions[2] == "checkout" and #bodies == 2)
assert(bodies[2].action == "checkout" and bodies[2].project == "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" and bodies[2].path == "")
local restore_menu = labels(menus[2])
assert(restore_menu["Restore managed workspace"] and restore_menu["Restore managed workspace"].confirm == true)
assert(string.find(restore_menu["Restore managed workspace"].detail, "/work/a", 1, true))
assert(string.find(restore_menu["Restore managed workspace"].detail, warning, 1, true))
assert(toast == "Managed workspace restored")
actions, menus, prompts, values = {}, {}, {}, {nil}
choice = {"Use existing checkout…"}
commands.remote_jobs(cx)
assert(#actions == 1 and #prompts == 1 and toast ~= "Existing checkout bound")
actions, menus, prompts, values = {}, {}, {}, {"   "}
choice = {"Use existing checkout…"}
commands.remote_jobs(cx)
assert(#actions == 1 and #prompts == 1 and toast == "Remote jobs")
actions, menus, prompts, values = {}, {}, {}, {"workspace", "checkout"}
choice = {"Use existing checkout…", "Cancel"}
commands.remote_jobs(cx)
assert(#actions == 1 and #prompts == 2 and toast ~= "Existing checkout bound")
actions, menus, prompts, values = {}, {}, {}, {"workspace"}
choice = {"Use existing checkout…"}
stale_prompt = true
commands.remote_jobs(cx)
stale_prompt = false
assert(#actions == 1 and #prompts == 1 and toast ~= "Existing checkout bound")
checkout_response = {enabled = false}
actions, menus, prompts, values = {}, {}, {}, {}
choice = nil
commands.remote_jobs(cx)
local empty_menu = labels(menus[1])
assert(empty_menu["Local receiver: disabled"] and empty_menu["Enable local receiver"])
assert(not empty_menu["Restore managed workspace · aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"])
actions, menus = {}, {}
local pending
tern.fetch = function(_, _, callback) pending = callback end
commands.remote_jobs(cx)
assert(pending and #menus == 0)
local stale = table.clone(fresh)
stale.window_key = function() return "stale" end
pending({status = 200, body = {enabled = false}}, stale)
assert(#menus == 0 and #actions == 0)
`))

test('remote requests accept an empty window key and fresh callback context',()=>run(`
tern.replies["/api/remote/reply"] = {ok = true}
local box = {id = 2, name = "box", kind = "remote", state = "connected", detail = {}}
cx.hosts.list = function() return {box} end
local original_window_key = cx.window_key
window_key = ""
me.windowKey, peer.windowKey = "", ""
handle({type = "snapshot", bindings = {me, peer}}, cx)
local sends, pending = {}, nil
cx.window_key = function() return "" end
cx.hosts.send = function(_, target, data, opts)
	table.insert(sends, {target = target, data = data, opts = opts})
	return {next = function(_, callback) pending = callback end}
end
handle({type = "remote_request", requestId = "e1", windowKey = "", pane = "1", generation = 7, coordinatorId = "me", action = "send", host = "box", envelope = {v = 2, requestId = "r1", host = "box", body = "{}"}}, cx)
assert(#sends == 1 and sends[1].target == 2 and sends[1].data.protocol == "tern-orch-remote-v2")
cx.window_key = function() return "stale" end
local fresh = table.clone(cx)
fresh.window_key = function() return "" end
pending({v = 2, requestId = "r1", receiver_id = "receiver", body = "{}"}, nil, fresh)
local body = requests["/api/remote/reply"].body
assert(body.error == nil and body.result.receiver_id == "receiver")
cx.window_key = original_window_key
window_key = "win"
me.windowKey, peer.windowKey = "win", "win"
`))
