import {test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {LuauState} from 'luau-web'

const plugin=readFileSync(new URL('../plugin/window.luau',import.meta.url),'utf8')
const harness=`
local commands, requests, pick_calls, prompt_calls, toasts = {}, {}, {}, {}, {}
local focused = 1
local choice_queue, prompt_queue = {}, {}
local pick_hook, prompt_hook, fetch_hook = nil, nil, nil
local broker_json = {url = "", token = "coord", hostToken = "host"}
local replies = {}
local current_snapshot, older_snapshot
local cx
cx = {
	agents = {list = function() return {} end},
	settings = {get = function() return nil end, set = function() end},
	hosts = {
		current = function() return {kind = "local"} end,
		list = function() return {{kind = "local", panes = {}}} end,
		switch = function() end,
	},
	window_key = function() return "win" end,
	session = {
		_panes = {
			[1] = {pane = 1, program = "omp", kind = "agent", cwd = "C:/work/proj"},
			[2] = {pane = 2, block = "tern-orchestration.workers"},
		},
		focused = function() return focused end,
		panes = function(self)
			local all = {}
			for _, pane in pairs(self._panes) do table.insert(all, pane) end
			return all
		end,
		pane = function(self, id) return self._panes[tonumber(id)] end,
		selection = function() return nil end,
		surface = function() return nil end,
		event = function() end,
	},
	layout = {
		focus = function(_, pane) focused = pane end,
		new_tab = function() return 3 end,
		split = function() return 3 end,
	},
	toast = function(_, kind, title, detail)
		table.insert(toasts, {kind = kind, title = title, detail = detail})
	end,
	pick = function(_, options)
		table.insert(pick_calls, options)
		local want = table.remove(choice_queue, 1)
		return {next = function(_, callback)
			if pick_hook then pick_hook(options) end
			if want == nil or want == "!cancel" then callback(nil, nil, cx); return end
			local selected
			for _, item in ipairs(options.items or {}) do
				if want == item.label or (item.act ~= nil and want == item.act) or (item.value ~= nil and want == item.value) then
					selected = item
					break
				end
			end
			if not selected then error("no pick item " .. tostring(want) .. " for " .. tostring(options.placeholder)) end
			callback(selected, nil, cx)
		end}
	end,
	prompt = function(_, options)
		table.insert(prompt_calls, options)
		local want = table.remove(prompt_queue, 1)
		return {next = function(_, callback)
			if prompt_hook then prompt_hook(options) end
			local text = want
			if want == nil or want == "!cancel" then text = nil end
			callback(text, nil, cx)
		end}
	end,
}
local tern = {
	command = function(c)
		assert(c.description and #c.description > 0 and not string.find(c.description, "\\n"))
		commands[c.id] = c.run
	end,
	on = function() end,
	route = {link = function() end},
	chrome = {widget = function() end, refresh = function() end},
	sha256 = function(input) return string.format("%x", input[4] or 1) end,
	timer = function() end, override = function() end, now = function() return 100 end,
	getenv = function() return nil end,
	runtime = {os = "windows"},
	css = function() end,
	plugin = {data = "", dir = "plugin"},
	fs = {read = function() return broker_json end},
	json = {decode = function(value) return value end, encode = function(value) return value end},
	fetch = function(path, options, callback)
		table.insert(requests, {path = path, options = options})
		if fetch_hook and fetch_hook(path, options, callback) then return end
		local reply = replies[path]
		local response
		if reply ~= nil then
			if type(reply) == "function" then response = reply(options) else response = {status = 200, body = reply} end
		elseif path == "/api/monitor" and options.method == "POST" then
			local body = options.body
			local snap = {}
			for key, value in pairs(current_snapshot) do snap[key] = value end
			if body.action == "configure" then
				snap.config, snap.state = body.config, "active"
			elseif body.action == "pause" then
				snap.state = "paused"
			elseif body.action == "resume" then
				snap.state = "active"
			elseif body.action == "disable" then
				snap.config, snap.state, snap.history = nil, "off", {}
			elseif body.action == "review" then
				snap.state = "active"
			end
			current_snapshot = snap
			response = {status = 200, body = snap}
		elseif string.match(path, "^/api/monitor%?offset=") then
			local offset = tonumber(string.match(path, "offset=(%d+)")) or 0
			if offset > 0 and older_snapshot then response = {status = 200, body = {sessions = {older_snapshot}}}
			else response = {status = 200, body = {sessions = {current_snapshot}}} end
		end
		if not response then error("unexpected request " .. path) end
		if callback then callback(response, cx) end
	end,
}
`
const setup=`
window_key = "win"
local me = {id = "me", pane = "1", windowKey = "win", generation = 7, provider = "codex", cwd = "C:/work/proj"}
bindings = {["1"] = me}
stream_ready = true
local function make_snapshot(overrides)
	local snap = {
		coordinatorId = "me", generation = 7, pane = "1", provider = "codex",
		workers = {}, state = "off", coverage = "native",
		usage = {calls = 0, tokens = 0, cost = 0, latencyMs = 0}, history = {},
	}
	for k, v in pairs(overrides or {}) do snap[k] = v end
	return snap
end
current_snapshot = make_snapshot()
local function reset()
	requests, pick_calls, prompt_calls, toasts = {}, {}, {}, {}
	choice_queue, prompt_queue = {}, {}
	pick_hook, prompt_hook, fetch_hook = nil, nil, nil
	replies = {}
	focused = 1
	panel_target = nil
	bindings = {["1"] = me}
	broker_json = {url = "", token = "coord", hostToken = "host"}
end
local function choices(...)
	choice_queue = {...}
end
local function prompts(...)
	prompt_queue = {...}
end
local function posts()
	local out = {}
	for _, req in ipairs(requests) do
		if req.path == "/api/monitor" and req.options.method == "POST" then table.insert(out, req) end
	end
	return out
end
local function last_toast()
	return toasts[#toasts]
end
local function labels(items)
	local out = {}
	for _, item in ipairs(items or {}) do out[item.label] = true end
	return out
end
`
function describeLuaError(error:unknown){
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
 const source=[harness,plugin,'return (function()',setup,script,'end)()'].join('\n')
 const wrapped='local __ok, __err = xpcall(function() '+source+'\nend, function(e) if type(e) == "table" then local ok, text = pcall(function() return e.message or tostring(e) end) return ok and tostring(text) or tostring(e) end return tostring(e) end)\nif not __ok then return "LUA_ERROR: " .. tostring(__err) end'
 const state=await LuauState.createAsync()
 try{
  let fn
  try{fn=state.loadstring(wrapped,'monitor-window',true)}catch(error){
   const message=describeLuaError(error)
   if(/too many local/i.test(message))throw new Error('Luau local limit exceeded (limit is 200 locals per function): '+message)
   throw new Error('Luau compile failed: '+message)
  }
  const result=await fn()
  if(typeof result==='string'&&result.startsWith('LUA_ERROR: '))throw new Error('Luau runtime failed: '+result.slice('LUA_ERROR: '.length))
 }finally{state.destroy()}
}

test('monitor palette uses host token, supports zero-worker sessions and saves local config with budget',()=>run(`
choices("Enable monitor…", "This session", "Steer", "On completion", "Local rules")
prompts("25", "1000", "2.5")
commands.monitor(cx)
assert(#requests == 2 and requests[1].path == "/api/monitor?offset=0" and requests[1].options.method == "GET")
assert(requests[1].options.headers.authorization == "Bearer host")
assert(requests[1].options.headers.authorization ~= "Bearer coord")
assert(requests[2].path == "/api/monitor" and requests[2].options.headers.authorization == "Bearer host")
local body = requests[2].options.body
assert(body.action == "configure" and body.coordinatorId == "me" and body.generation == 7)
local config = body.config
assert(config.scope == "session" and config.workerId == nil and config.mode == "steer")
assert(config.cadence == "completion" and config.backend == "local" and config.model == "rules")
assert(config.maxCalls == 25 and config.maxTokens == 1000 and config.maxCost == 2.5)
assert(config.endpoint == nil and config.keyEnv == nil and config.inputRate == nil and config.outputRate == nil)
assert(config.agent == nil and config.effort == nil and config.rules == nil)
assert(#pick_calls == 5 and #prompt_calls == 3)
assert(last_toast().kind == "success" and last_toast().title == "Monitor configured")
`))

test('worker scope refuses zero workers and sets workerId when a worker exists',()=>run(`
choices("Enable monitor…", "One worker")
commands.monitor(cx)
assert(#posts() == 0 and last_toast().detail == "No workers in this session to monitor")
reset()
current_snapshot = make_snapshot({workers = {{id = "w1", name = "Alice"}}})
choices("Enable monitor…", "One worker", "Alice", "Observe", "Manual", "Local rules")
prompts("", "", "")
commands.monitor(cx)
local body = posts()[1].options.body
assert(body.config.scope == "worker" and body.config.workerId == "w1")
assert(body.config.mode == "observe" and body.config.cadence == "manual")
assert(body.config.maxCalls == nil and body.config.maxTokens == nil and body.config.maxCost == nil)
`))

test('editing an existing config preserves rules while changing scope',()=>run(`
current_snapshot = make_snapshot({
	state = "active",
	config = {scope = "worker", workerId = "w1", mode = "observe", cadence = "manual", backend = "local", model = "rules", rules = {"drift"}, maxCalls = 5},
})
choices("Configure monitor…", "Coordinator and fleet", "Advise", "Checkpoints", "Local rules")
prompts("6", "", "")
commands.monitor(cx)
local config = posts()[1].options.body.config
assert(config.scope == "fleet" and config.workerId == nil)
assert(config.mode == "advise" and config.cadence == "checkpoints")
assert(config.maxCalls == 6 and config.maxTokens == nil and config.maxCost == nil)
assert(config.rules[1] == "drift")
`))

test('HTTP backend validates URL and keyEnv, confirms what leaves and saves rates',()=>run(`
choices("Enable monitor…", "This session", "Advise", "Checkpoints", "HTTP endpoint…", "Save monitor configuration")
prompts("ftp://bad", "http://remote.example/v1", "https://llm.example/v1/chat/completions", "gpt-test", "1BAD", "OPENAI_API_KEY", "10", "500", "0.5", "1.5", "1.0")
commands.monitor(cx)
assert(prompt_calls[1].placeholder == "Chat completions URL (https://…)")
assert(prompt_calls[3].placeholder == "Chat completions URL (https://…)")
assert(prompt_calls[6].placeholder == "API key environment variable ending _API_KEY (optional)")
assert(prompt_calls[7].placeholder == "Max monitor calls (blank = unlimited)")
assert(string.find(prompt_calls[8].placeholder, "estimated for HTTP", 1, true))
assert(prompt_calls[9].placeholder == "Input rate USD per million tokens (used to estimate HTTP cost; blank = 0)")
assert(prompt_calls[10].placeholder == "Output rate USD per million tokens (used to estimate HTTP cost; blank = 0)")
assert(prompt_calls[11].placeholder == "Max cost in USD (estimated from token rates; blank = unlimited)")
local confirm = pick_calls[#pick_calls]
assert(confirm.placeholder == "Confirm what leaves this machine?")
local detail = confirm.items[2].detail
assert(string.find(detail, "https://llm.example/v1/chat/completions", 1, true))
assert(string.find(detail, "OPENAI_API_KEY", 1, true))
assert(string.find(detail, "leaves this machine", 1, true))
assert(string.find(detail, "estimates", 1, true))
local config = posts()[1].options.body.config
assert(config.backend == "http" and config.endpoint == "https://llm.example/v1/chat/completions")
assert(config.model == "gpt-test" and config.keyEnv == "OPENAI_API_KEY")
assert(config.maxCalls == 10 and config.maxTokens == 500 and config.maxCost == 1)
assert(config.inputRate == 0.5 and config.outputRate == 1.5)
assert(config.agent == nil and config.effort == nil)
reset()
current_snapshot = make_snapshot()
choices("Enable monitor…", "This session", "Advise", "Checkpoints", "HTTP endpoint…", "Cancel")
prompts("https://llm.example/v1/chat/completions", "gpt-test", "", "", "", "", "", "")
commands.monitor(cx)
assert(#posts() == 0)
`))

test('HTTP cost budget requires both token rates',()=>run(`
choices("Enable monitor…", "This session", "Advise", "Checkpoints", "HTTP endpoint…", "Save monitor configuration")
prompts("https://llm.example/v1/chat/completions", "gpt-test", "", "", "", "", "", "5", "")
commands.monitor(cx)
local saw_error = false
for _, toast in ipairs(toasts) do
	if toast.kind == "error" and toast.detail == "A cost budget requires both input and output rates" then saw_error = true end
end
assert(saw_error and #prompt_calls == 9)
assert(prompt_calls[9].placeholder == "Max cost in USD (estimated from token rates; blank = unlimited)" and prompt_calls[9].value == "")
local config = posts()[1].options.body.config
assert(config.backend == "http" and config.inputRate == nil and config.outputRate == nil and config.maxCost == nil)
`))

test('ACP backend restricts picker to verified tool-free omp and claude harnesses',()=>run(`
replies["/api/handoff/options?window_key=win"] = {agents = {
	{id = "codex", name = "Codex", ready = true},
	{id = "omp", name = "omp", ready = true, source = "native"},
	{id = "claude", name = "Claude Code", ready = true},
	{id = "offline", name = "Claude Offline", ready = false},
}}
replies["/api/handoff/options?agent=omp&window_key=win"] = {models = {{id = "gpt-x", name = "GPT X"}}, efforts = {"low", "high"}}
choices("Enable monitor…", "Coordinator and fleet", "Enforce", "Continuous", "Catalog harness…", "omp", "gpt-x", "high", "Save monitor configuration")
prompts("")
commands.monitor(cx)
local harness_call
for _, req in ipairs(requests) do
	if req.path == "/api/handoff/options?window_key=win" then harness_call = req end
end
assert(harness_call and harness_call.options.headers["x-tern-generation"] == "7")
local agent_pick = pick_calls[6]
assert(#agent_pick.items == 2)
assert(agent_pick.items[1].label == "omp" and agent_pick.items[2].label == "Claude Code")
assert(string.find(agent_pick.items[1].detail, "verified tool-free reviewer", 1, true))
local confirm = pick_calls[#pick_calls]
assert(confirm.placeholder == "Confirm what leaves this machine?")
local detail = confirm.items[2].detail
assert(string.find(detail, "omp", 1, true) and string.find(detail, "gpt-x", 1, true))
assert(string.find(detail, "Effort: high", 1, true) and string.find(detail, "leaves this machine", 1, true))
local config = posts()[1].options.body.config
assert(config.backend == "acp" and config.scope == "fleet" and config.workerId == nil)
assert(config.agent == "omp" and config.model == "gpt-x" and config.effort == "high")
assert(config.endpoint == nil and config.keyEnv == nil and config.inputRate == nil and config.outputRate == nil)
assert(config.maxCalls == nil and config.maxTokens == nil and config.maxCost == nil)
`))

test('ACP picker explains when no verified tool-free harness is available',()=>run(`
replies["/api/handoff/options?window_key=win"] = {agents = {{id = "codex", name = "Codex", ready = true}, {id = "claude", name = "Claude Code", ready = false}}}
choices("Enable monitor…", "This session", "Advise", "Checkpoints", "Catalog harness…")
commands.monitor(cx)
assert(#posts() == 0)
assert(string.find(last_toast().detail, "only omp and claude", 1, true))
`))

test('ACP backend accepts a custom model and default effort without cost budget',()=>run(`
replies["/api/handoff/options?window_key=win"] = {agents = {{id = "claude", name = "Claude Code", ready = true}}}
replies["/api/handoff/options?agent=claude&window_key=win"] = {models = {}, efforts = {"low"}}
choices("Enable monitor…", "This session", "Observe", "Manual", "Catalog harness…", "Claude Code", "Custom model ID…", "Default effort", "Save monitor configuration")
prompts("custom-model", "")
commands.monitor(cx)
assert(#prompt_calls == 2)
assert(prompt_calls[2].placeholder == "Max monitor calls (blank = unlimited)")
local config = posts()[1].options.body.config
assert(config.backend == "acp" and config.agent == "claude" and config.model == "custom-model")
assert(config.effort == nil and config.maxCost == nil)
`))

test('pause, resume, review and confirmed disable send binding-scoped actions',()=>run(`
current_snapshot = make_snapshot({
	state = "active",
	config = {scope = "session", mode = "advise", cadence = "checkpoints", backend = "local", model = "rules"},
})
choices("Pause monitoring")
commands.monitor(cx)
assert(posts()[1].options.body.action == "pause" and posts()[1].options.body.coordinatorId == "me" and posts()[1].options.body.generation == 7)
assert(posts()[1].options.timeout_ms == nil and last_toast().title == "Monitor paused")
choices("!cancel")
commands.monitor(cx)
local paused_menu = labels(pick_calls[#pick_calls].items)
assert(paused_menu["Resume monitoring"] and not paused_menu["Review now"])
choices("Resume monitoring")
commands.monitor(cx)
assert(posts()[2].options.body.action == "resume" and last_toast().title == "Monitor resumed")
choices("Review now")
commands.monitor(cx)
assert(posts()[3].options.body.action == "review" and posts()[3].options.timeout_ms == 130000 and last_toast().title == "Monitor review complete")
local before = #posts()
choices("Disable monitor", "Cancel")
commands.monitor(cx)
assert(#posts() == before)
assert(posts()[2].options.timeout_ms == nil)
local disable_confirm = pick_calls[#pick_calls]
assert(string.find(disable_confirm.items[2].detail, "decision history", 1, true))
assert(string.find(disable_confirm.items[2].detail, "evidence", 1, true))
assert(string.find(disable_confirm.items[2].detail, "retained", 1, true))
choices("Disable monitor", "Disable monitor")
commands.monitor(cx)
assert(posts()[before + 1].options.body.action == "disable" and last_toast().title == "Monitor disabled")
`))

test('history paginates and decision actions respect pending, blocked, stale and final states',()=>run(`
local history = {}
for i = 1, 20 do
	local action, generation, worker = "pending", 7, "w1"
	if i == 2 then action = "blocked"
	elseif i == 3 then action = "observed"; worker = nil
	elseif i == 4 then action = "dismissed"; worker = nil
	elseif i == 5 then action = "pending"; generation = 6
	end
	local entry = {id = "d" .. i, coordinatorId = "me", rule = "drift", message = "Finding " .. i, evidence = "e", revision = i, generation = generation, at = i, model = "rules", action = action, usage = {calls = 1, tokens = 2, cost = 0, latencyMs = 1}}
	if worker then entry.workerId = worker end
	table.insert(history, entry)
end
local function history_snapshot()
	return make_snapshot({
		state = "active",
		config = {scope = "session", mode = "advise", cadence = "checkpoints", backend = "local", model = "rules"},
		history = history,
	})
end
current_snapshot = history_snapshot()
older_snapshot = make_snapshot({history = {{id = "older", coordinatorId = "me", rule = "retries", message = "Older", evidence = "e", revision = 1, generation = 7, at = 1, model = "rules", action = "pending", usage = {calls = 1, tokens = 2, cost = 0, latencyMs = 1}}}})
choices("Decision history", "Older history", "decision", "Dismiss")
commands.monitor(cx)
local saw_offset = false
for _, req in ipairs(requests) do
	if req.path == "/api/monitor?offset=20" then saw_offset = true end
end
assert(saw_offset)
assert(posts()[#posts()].options.body.action == "dismiss" and posts()[#posts()].options.body.id == "older")
reset()
current_snapshot = history_snapshot()
local before = #pick_calls
choices("Decision history", "decision", "Dismiss")
commands.monitor(cx)
local pending_menu = labels(pick_calls[before + 3].items)
assert(pending_menu["Dismiss"] and pending_menu["Edit & send…"] and pending_menu["Interrupt (confirmed)"] and not pending_menu["Override (confirmed)"])
assert(posts()[1].options.body.action == "dismiss" and posts()[1].options.body.id == "d1")
assert(posts()[1].options.body.confirmed == nil)
choices("Decision history", "decision", "Edit & send…")
prompts("  Please rerun the failing test  ")
commands.monitor(cx)
local send_prompt = prompt_calls[#prompt_calls]
assert(send_prompt.value == "Finding 1")
local send = posts()[#posts()].options.body
assert(send.action == "send" and send.id == "d1" and send.text == "Please rerun the failing test" and send.confirmed == true)
local count = #posts()
choices("Decision history", "decision", "Edit & send…")
prompts("   ")
commands.monitor(cx)
assert(#posts() == count and last_toast().title == "Monitor")
choices("Decision history", "decision", "Interrupt (confirmed)", "Cancel")
commands.monitor(cx)
assert(#posts() == count)
choices("Decision history", "decision", "Interrupt (confirmed)", "Interrupt")
commands.monitor(cx)
assert(posts()[#posts()].options.body.action == "interrupt" and posts()[#posts()].options.body.id == "d1" and posts()[#posts()].options.body.confirmed == true)
count = #posts()
choices("Decision history", "drift · Finding 3")
commands.monitor(cx)
assert(#posts() == count and last_toast().detail == "Decision is final")
choices("Decision history", "drift · Finding 5")
commands.monitor(cx)
assert(#posts() == count and last_toast().detail == "Decision is stale")
before = #pick_calls
choices("Decision history", "drift · Finding 2")
commands.monitor(cx)
local blocked_menu = labels(pick_calls[before + 3].items)
assert(blocked_menu["Dismiss"] and blocked_menu["Override (confirmed)"] and not blocked_menu["Edit & send…"] and not blocked_menu["Interrupt (confirmed)"])
assert(#posts() == count)
choices("Decision history", "drift · Finding 2", "Override (confirmed)", "Cancel")
commands.monitor(cx)
assert(#posts() == count)
choices("Decision history", "drift · Finding 2", "Override (confirmed)", "Override")
commands.monitor(cx)
assert(posts()[#posts()].options.body.action == "override" and posts()[#posts()].options.body.id == "d2" and posts()[#posts()].options.body.confirmed == true)
`))

test('stale focus, generation changes and snapshot mismatches block monitor actions',()=>run(`
local pending
fetch_hook = function(path, options, callback)
	if path == "/api/monitor?offset=0" then
		pending = callback
		return true
	end
	return false
end
choices("Enable monitor…")
commands.monitor(cx)
assert(pending ~= nil and #pick_calls == 0)
focused = 2
focus_epoch += 1
pending({status = 200, body = {sessions = {current_snapshot}}}, cx)
assert(#pick_calls == 0 and last_toast().title == "Workers: context changed")
reset()
focused = 1
choices("Enable monitor…", "This session", "Advise", "Checkpoints", "Local rules")
prompts("", "", "")
local prompts_seen = 0
prompt_hook = function()
	prompts_seen += 1
	if prompts_seen == 1 then
		bindings["1"] = {id = "me", pane = "1", windowKey = "win", generation = 8, provider = "codex"}
	end
end
commands.monitor(cx)
assert(#posts() == 0 and last_toast().title == "Workers: context changed")
reset()
choices("Enable monitor…", "This session", "Advise", "Checkpoints", "Local rules")
prompts("", "", "")
fetch_hook = function(path, options, callback)
	if path == "/api/monitor" and options.method == "POST" then
		local stale = make_snapshot({generation = 8, config = options.body.config, state = "active"})
		callback({status = 200, body = stale}, cx)
		return true
	end
	return false
end
commands.monitor(cx)
assert(#posts() == 1 and last_toast().title == "Monitor: session changed")
reset()
bindings["1"].readOnly = true
commands.monitor(cx)
assert(#requests == 0 and last_toast().title == "Focus a session you control")
bindings["1"].readOnly = false
`))

test('panel focus uses the panel target binding and missing host token is rejected',()=>run(`
focused = 2
panel_target = "1"
current_snapshot = make_snapshot({
	state = "active",
	config = {scope = "session", mode = "advise", cadence = "checkpoints", backend = "local", model = "rules"},
})
choices("Pause monitoring")
commands.monitor(cx)
assert(requests[1].path == "/api/monitor?offset=0" and requests[1].options.headers.authorization == "Bearer host")
local body = posts()[1].options.body
assert(body.action == "pause" and body.coordinatorId == "me" and body.generation == 7)
reset()
broker_json = {url = "", token = "coord"}
commands.monitor(cx)
assert(#requests == 0 and last_toast().title == "Orchestration broker is unavailable")
reset()
replies["/api/monitor?offset=0"] = function() return {status = 500, body = {error = "monitor unavailable"}} end
commands.monitor(cx)
assert(#posts() == 0 and last_toast().title == "Cannot load monitor" and last_toast().detail == "monitor unavailable")
reset()
current_snapshot = make_snapshot({generation = 9})
commands.monitor(cx)
assert(#pick_calls == 0 and last_toast().title == "Monitor: session changed")
`))

test('send and interrupt banners report delivery outcomes and reject stale bindings',()=>run(`
local function decision_snapshot(action, delivery)
	local decision = {id = "d1", coordinatorId = "me", workerId = "w1", rule = "drift", message = "Finding", evidence = "e", revision = 1, generation = 7, at = 1, model = "rules", action = action, usage = {calls = 1, tokens = 2, cost = 0, latencyMs = 1}}
	return make_snapshot({
		state = "active",
		config = {scope = "session", mode = "advise", cadence = "checkpoints", backend = "local", model = "rules"},
		history = {decision},
		delivery = delivery,
	})
end
local function send_with(delivery, action, kind, title)
	reset()
	current_snapshot = decision_snapshot("pending")
	replies["/api/monitor"] = function(options)
		assert(options.body.action == "send" and options.body.id == "d1" and options.body.confirmed == true)
		return {status = 200, body = decision_snapshot(action, delivery)}
	end
	choices("Decision history", "decision", "Edit & send…")
	prompts("Please rerun the failing test")
	commands.monitor(cx)
	assert(last_toast().kind == kind and last_toast().title == title)
end
send_with("queued", "pending", "success", "Monitor intervention queued")
send_with(nil, "injected", "success", "Monitor intervention injected")
send_with(nil, "unavailable", "error", "Monitor intervention unavailable")
send_with(nil, "pending", "info", "Monitor intervention delivery unknown")
send_with("sent", "pending", "info", "Monitor intervention delivery unknown")
send_with(nil, nil, "info", "Monitor intervention delivery unknown")
reset()
current_snapshot = decision_snapshot("pending")
replies["/api/monitor"] = function()
	return {status = 200, body = decision_snapshot("queued")}
end
choices("Decision history", "decision", "Interrupt (confirmed)", "Interrupt")
commands.monitor(cx)
assert(last_toast().kind == "success" and last_toast().title == "Monitor interrupt queued")
reset()
current_snapshot = decision_snapshot("pending")
replies["/api/monitor"] = function(options)
	assert(options.body.action == "interrupt" and options.body.id == "d1" and options.body.confirmed == true)
	return {status = 200, body = decision_snapshot("interrupted")}
end
choices("Decision history", "decision", "Interrupt (confirmed)", "Interrupt")
commands.monitor(cx)
assert(last_toast().kind == "success" and last_toast().title == "Monitor interrupt interrupted")
reset()
current_snapshot = decision_snapshot("pending")
replies["/api/monitor"] = function()
	return {status = 200, body = decision_snapshot("unavailable")}
end
choices("Decision history", "decision", "Interrupt (confirmed)", "Interrupt")
commands.monitor(cx)
assert(last_toast().kind == "error" and last_toast().title == "Monitor interrupt unavailable")
reset()
current_snapshot = decision_snapshot("pending")
fetch_hook = function(path, options, callback)
	if path == "/api/monitor" and options.method == "POST" then
		bindings["1"] = {id = "me", pane = "1", windowKey = "win", generation = 8, provider = "codex"}
		callback({status = 200, body = decision_snapshot("queued")}, cx)
		return true
	end
	return false
end
choices("Decision history", "decision", "Edit & send…")
prompts("Please rerun the failing test")
commands.monitor(cx)
assert(last_toast().title == "Workers: context changed")
`))

test('usage text distinguishes partial, unknown and missing status fields',()=>run(`
assert(monitor.usage_text(nil) == "")
local partial = monitor.usage_text({calls = 3, tokens = 100, cost = 0.25, latencyMs = 1, tokensUnknown = true, costUnknown = true})
assert(string.find(partial, "3 calls", 1, true) and string.find(partial, "100 tokens (partial)", 1, true) and string.find(partial, "$0.2500 (partial)", 1, true))
local unknown = monitor.usage_text({calls = 1, tokens = 0, cost = nil, tokensUnknown = true, costUnknown = true})
assert(string.find(unknown, "1 calls", 1, true) and string.find(unknown, "tokens unknown", 1, true) and string.find(unknown, "cost unknown", 1, true))
local no_cost = monitor.usage_text({calls = 1, tokens = 0, cost = nil})
assert(string.find(no_cost, "0 tokens", 1, true) and string.find(no_cost, "cost n/a", 1, true))
local missing = monitor.usage_text({})
assert(string.find(missing, "calls unknown", 1, true) and string.find(missing, "tokens unknown", 1, true))
reset()
current_snapshot = make_snapshot()
current_snapshot.usage = nil
choices("!cancel")
commands.monitor(cx)
assert(#pick_calls == 1)
reset()
current_snapshot = make_snapshot({usage = {calls = 1, tokensUnknown = true, costUnknown = true, cost = nil}})
choices("!cancel")
commands.monitor(cx)
assert(#pick_calls == 1 and string.find(pick_calls[1].items[2].detail, "tokens unknown", 1, true))
`))
