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
		list = function() return {{kind = "local", panes = {1, 2, 3}}} end,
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
		surface = function(self, pane, opts)
			local id = self._panes[pane].header
			if id == opts.root then return {main = {id = id}} end
		end,
		event = function() end,
	},
	layout = {
		focus = function(_, pane) focused = pane end,
		new_tab = function() return 3 end,
		split = function() return 3 end,
	},
	notifications = {}, removals = {}, handlers = {},
	blocks = {},
	new_block = function(self, kind, args, how)
		table.insert(self.blocks, {kind = kind, args = args, how = how})
		self.session._panes[3] = {pane = 3, block = kind, header = "main.overseer:" .. table.concat(args, ":")}
		focused = 3
		return 3
	end,
	notify = function(self, notice) table.insert(self.notifications, notice) end,
	remove_notification = function(self, id) table.insert(self.removals, id) end,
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
	on = function(event, callback) cx.handlers[event] = callback end,
	route = {link = function(callback) cx.handlers.link = callback end},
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
		elseif path == "/api/overseer/chat?coordinatorId=me&sessionOnly=1" then
			response = {status = 200, body = {session = current_snapshot, messages = {}}}
		elseif path == "/api/overseer" and options.method == "POST" then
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
		elseif string.match(path, "^/api/overseer%?offset=") then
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
		workers = {}, state = "off",
		usage = {calls = 0, tokens = 0, latencyMs = 0}, history = {},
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
local function route(path, pane)
	return cx.handlers.link({pane = pane or focused, url = "tern-tern-orchestration:" .. path}, cx)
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
		if req.path == "/api/overseer" and req.options.method == "POST" then table.insert(out, req) end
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
  try{fn=state.loadstring(wrapped,'overseer-window',true)}catch(error){
   const message=describeLuaError(error)
   if(/too many local/i.test(message))throw new Error('Luau local limit exceeded (limit is 200 locals per function): '+message)
   throw new Error('Luau compile failed: '+message)
  }
  const values=await fn()
  const result=Array.isArray(values)?values[0]:values
  if(typeof result==='string'&&result.startsWith('LUA_ERROR: '))throw new Error('Luau runtime failed: '+result.slice('LUA_ERROR: '.length))
 }finally{state.destroy()}
}

test('Enable routes through the ACP reviewer picker and saves an AI-only Autopilot config',()=>run(`
replies["/api/handoff/options?window_key=win"] = {agents = {{id = "omp", name = "omp", ready = true}}}
choices("Enable Overseer…", "!cancel")
commands.overseer(cx)
assert(#posts() == 0)
reset()
replies["/api/handoff/options?window_key=win"] = {agents = {{id = "omp", name = "omp", ready = true}}}
replies["/api/handoff/options?agent=omp&window_key=win"] = {models = {{id = "gpt-x", name = "GPT X", efforts = {"low", "high"}}}}
choices("Enable Overseer…", "omp", "gpt-x", "high", "save")
commands.overseer(cx)
assert(requests[1].path == "/api/overseer?offset=0" and requests[1].options.method == "GET")
assert(requests[1].options.headers.authorization == "Bearer host")
assert(requests[1].options.headers.authorization ~= "Bearer coord")
local body = posts()[1].options.body
assert(body.action == "configure" and body.coordinatorId == "me" and body.generation == 7)
assert(posts()[1].options.headers.authorization == "Bearer host")
local config = body.config
assert(config.scope == "fleet" and config.workerId == nil and config.mode == "steer")
assert(config.cadence == "checkpoints" and config.backend == "acp")
assert(config.agent == "omp" and config.model == "gpt-x" and config.effort == "high")
assert(config.maxCalls == nil and config.rules == nil and config.workspace == nil and #prompt_calls == 0)
assert(last_toast().kind == "success" and last_toast().title == "Overseer configured")
`))

test('worker scope refuses zero workers and sets workerId when a worker exists',()=>run(`
current_snapshot = make_snapshot({state = "active", config = {scope = "fleet", mode = "advise", cadence = "checkpoints", backend = "acp", agent = "omp", model = "review-model"}})
choices("Configure Overseer…", "Scope…", "One worker")
commands.overseer(cx)
assert(#posts() == 0 and last_toast().detail == "No workers in this session")
reset()
current_snapshot = make_snapshot({state = "active", workers = {{id = "w1", name = "Builder"}}, config = {scope = "fleet", mode = "observe", cadence = "checkpoints", backend = "acp", agent = "omp", model = "review-model"}})
choices("Configure Overseer…", "Scope…", "One worker", "Builder", "Snitch", "Save changes")
commands.overseer(cx)
local body = posts()[1].options.body
assert(body.config.scope == "worker" and body.config.workerId == "w1")
assert(body.config.mode == "advise" and body.config.cadence == "checkpoints")
assert(body.config.backend == "acp" and body.config.agent == "omp" and body.config.model == "review-model")
`))

test('editing an existing config preserves the reviewer while changing scope and budget',()=>run(`
current_snapshot = make_snapshot({
	state = "active",
	config = {scope = "worker", workerId = "w1", mode = "observe", cadence = "manual", backend = "acp", agent = "omp", model = "review-model", effort = "high", maxCalls = 5},
})
choices("Configure Overseer…", "Scope…", "Fleet", "Snitch", "Advanced…", "cadence", "Checkpoints", "calls", "calls", "Done", "save")
prompts("2.5", "6")
commands.overseer(cx)
local config = posts()[1].options.body.config
assert(config.scope == "fleet" and config.workerId == nil)
assert(config.mode == "advise" and config.cadence == "checkpoints")
assert(config.maxCalls == 6 and prompt_calls[2].value == "5")
assert(config.backend == "acp" and config.agent == "omp" and config.model == "review-model" and config.effort == "high")
assert(config.rules == nil)
`))

test('advanced settings offer cadence and call limit only and cancel saves nothing',()=>run(`
current_snapshot = make_snapshot({state = "active", config = {scope = "fleet", mode = "steer", cadence = "checkpoints", backend = "acp", agent = "omp", model = "review-model"}})
choices("Configure Overseer…", "Advanced…")
commands.overseer(cx)
local advanced = labels(pick_calls[#pick_calls].items)
assert(advanced["Done"] and advanced["Review cadence…"] and advanced["Call limit…"])
assert(not advanced["Rules…"] and not advanced["Enable guards"] and not advanced["Disable guards"])
choices("Configure Overseer…", "Advanced…", "cadence", "On completion", "Done", "!cancel")
commands.overseer(cx)
assert(#posts() == 0 and current_snapshot.config.cadence == "checkpoints")
`))

test('Workers opens a private tab for the live session and alerts stay on its coordinator',()=>run(`
focused = 2
panel_target = "1"
current_snapshot.state = "paused"
assert(route("overseer/me/7").handled)
local block = cx.blocks[1]
assert(#cx.blocks == 1 and block.kind == "tern-orchestration.overseer" and block.how == "tab")
assert(#block.args == 2 and block.args[1] == "me" and block.args[2] == "7")
assert(requests[1].options.headers.authorization == "Bearer host")
cx.handlers.focus({}, cx)
assert(panel_target == "1")
local event = {type = "overseer_alert", coordinatorId = "me", title = "Overseer", body = "Conflicting edits"}
handle(event, cx)
assert(#cx.notifications == 1 and cx.notifications[1].pane == 1 and focused == 3)
cx.session._panes[3] = nil
focused = 2
event.body = "New finding"
handle(event, cx)
assert(#cx.notifications == 2 and cx.notifications[2].pane == 1 and focused == 2)
`))

test('Overseer popout rejects forged sources, stale sessions and changed focus during validation',()=>run(`
local path = "overseer/me/7"
route(path)
route(path, 2)
focused = 2
route("overseer/me/7?token=forged")
route("overseer/me/0")
route("overseer-worker/me/7/w")
cx.hosts.list = function() return {{kind = "local", panes = {1}}} end
route(path)
cx.hosts.list = function() return {{kind = "local", panes = {1, 2}}} end
broker_json.hostToken = nil
route(path)
assert(#requests == 0 and #cx.blocks == 0)
broker_json.hostToken = "host"
for _, change in ipairs({{generation = 8}, {coordinatorId = "other"}, {pane = ""}, {pane = "9"}}) do
	current_snapshot = make_snapshot(change)
	route(path)
end
current_snapshot = make_snapshot()
me.readOnly = true
route(path)
me.readOnly = false
fetch_hook = function() focused = 1 end
route(path)
focused = 2
fetch_hook = function() cx.session._panes[2].block = "another.block" end
route(path)
assert(#cx.blocks == 0)
`))

test('chat worker links inspect only a live member and navigate to the validated coordinator',()=>run(`
focused = 2
current_snapshot.workers = {{id = "w_1", name = "Builder"}}
route("overseer/me/7")
replies["/api/widget/action"] = {ok = true, pane = "1", windowKey = "win"}
replies["/api/coordinators/validate"] = {ok = true}
route("overseer-worker/me/7/w_1")
local action = requests[3].options.body
assert(action.action == "inspect" and action.coordinatorId == "me" and action.generation == 7 and action.workerId == "w_1")
assert(focused == 1)
focused = 3
replies["/api/widget/action"] = {ok = true, task = "Review retries", summary = "Repeated requests"}
route("overseer-worker/me/7/w_1")
assert(focused == 3 and pick_calls[1].placeholder == "Builder")
assert(pick_calls[1].items[1].detail == "Review retries" and pick_calls[1].items[2].detail == "Repeated requests")
`))

test('forged and stale chat links cannot inspect another session or navigate after a rebind',()=>run(`
focused = 2
route("overseer/me/7")
route("overseer-worker/other/7/w")
route("overseer-worker/me/8/w")
route("overseer-worker/me/7/w/extra")
route("overseer/me/7")
assert(#requests == 1)
route("overseer-worker/me/7/w")
assert(#requests == 2 and focused == 3)
current_snapshot.workers = {{id = "w", name = "Builder"}}
fetch_hook = function() cx.session._panes[3].header = "main.inactive" end
route("overseer-worker/me/7/w")
assert(#requests == 3)
cx.session._panes[3].header = "main.overseer:me:7"
replies["/api/widget/action"] = {ok = true, pane = "1", windowKey = "win"}
replies["/api/coordinators/validate"] = {ok = true}
fetch_hook = function(path)
	if path == "/api/coordinators/validate" then bindings["1"] = {id = "me", generation = 8, windowKey = "win", pane = "1"} end
end
route("overseer-worker/me/7/w")
assert(focused == 3 and #pick_calls == 0 and #cx.blocks == 1)
`))

test('alerts notify the owning pane once, replace changed content and clear on focus',()=>run(`
local notifications, removals, handlers = cx.notifications, cx.removals, cx.handlers
focused = 2
local event = {type = "overseer_alert", coordinatorId = "me", title = "Snitch", body = "Conflicting edits"}
handle(event, cx)
handle(event, cx)
assert(#notifications == 1 and focused == 2)
local notice = notifications[1]
assert(notice.pane == 1 and notice.title == event.title and notice.body == event.body)
event.body = "Repeated retries"
handle(event, cx)
assert(#notifications == 2 and notifications[2].id == notice.id and notifications[2].body == event.body)
handlers.focus({}, cx)
assert(#removals == 0)
focused = 1
handlers.focus({}, cx)
assert(#removals == 1 and removals[1] == notice.id)
handle(event, cx)
assert(#notifications == 3)
`))

test('alerts ignore missing, foreign, disconnected and exited targets',()=>run(`
local event = {type = "overseer_alert", coordinatorId = "missing", title = "Overseer", body = "Review failed"}
handle(event, cx)
event.coordinatorId = "me"
me.windowKey = "other"
handle(event, cx)
me.windowKey = "win"
stream_ready = false
handle(event, cx)
stream_ready = true
cx.session._panes[1].exited = true
handle(event, cx)
assert(#cx.notifications == 0)
`))

test('ACP picker lists ready harnesses and defaults omp to evidence only',()=>run(`
replies["/api/handoff/options?window_key=win"] = {agents = {
	{id = "codex", name = "Codex", ready = true},
	{id = "omp", name = "omp", ready = true, source = "native"},
	{id = "claude", name = "Claude Code", ready = true},
	{id = "offline", name = "Claude Offline", ready = false},
}}
replies["/api/handoff/options?agent=omp&window_key=win"] = {models = {{id = "gpt-x", name = "GPT X", efforts = {"low", "high"}}}, efforts = {"low"}}
choices("Enable Overseer…", "omp", "gpt-x", "high", "save")
commands.overseer(cx)
local harness_call
for _, req in ipairs(requests) do
	if req.path == "/api/handoff/options?window_key=win" then harness_call = req end
end
assert(harness_call and harness_call.options.headers["x-tern-generation"] == "7")
local ready = labels(pick_calls[2].items)
assert(ready.Codex and ready.omp and ready["Claude Code"] and not ready["Claude Offline"])
local save = pick_calls[#pick_calls].items[1]
assert(string.find(save.label, "Enable & share", 1, true) and string.find(save.label, "omp · gpt-x · high", 1, true))
assert(string.find(save.detail, "Recorded session evidence is sent to the reviewer's provider", 1, true))
local config = posts()[1].options.body.config
assert(config.backend == "acp" and config.scope == "fleet" and config.workerId == nil)
assert(config.agent == "omp" and config.model == "gpt-x" and config.effort == "high")
assert(config.workspace == nil)
assert(config.maxCalls == nil and config.rules == nil and #prompt_calls == 0)
choices("configure", "Save changes")
commands.overseer(cx)
assert(#posts() == 2)
choices("configure", "Allow workspace access", "save")
commands.overseer(cx)
assert(posts()[3].options.body.config.workspace == true)
local opt_in = pick_calls[#pick_calls].items[1]
assert(string.find(opt_in.label, "Save & share", 1, true))
assert(string.find(opt_in.detail, "Project files may reach the provider", 1, true))
assert(string.find(opt_in.detail, "omp Auto approves all tool calls, including commands and edits", 1, true))
`))

test('AGY requires explicit workspace consent and changing reviewers resets access',()=>run(`
replies["/api/handoff/options?window_key=win"] = {agents = {
	{id = "agy", name = "AGY", ready = true},
	{id = "omp", name = "omp", ready = true},
}}
replies["/api/handoff/options?agent=agy&window_key=win"] = {models = {{id = "gemini", efforts = {"high"}}}}
replies["/api/handoff/options?agent=omp&window_key=win"] = {models = {{id = "gpt-x"}}}
choices("configure", "AGY", "gemini", "high", "!cancel")
commands.overseer(cx)
assert(#posts() == 0 and current_snapshot.config == nil)
local save = pick_calls[#pick_calls].items[1]
assert(string.find(save.detail, "Project files may reach the provider", 1, true))
assert(string.find(save.detail, "Auto may run commands and edit files", 1, true))
assert(string.find(save.label, "Enable & share", 1, true) and string.find(save.label, "agy · gemini · high", 1, true))
choices("configure", "AGY", "gemini", "high", "save")
commands.overseer(cx)
local cfg = posts()[1].options.body.config
assert(cfg.agent == "agy" and cfg.workspace == true and cfg.model == "gemini" and cfg.effort == "high")
assert(not labels(pick_calls[#pick_calls].items)["Use evidence only"])
choices("configure", "acp", "omp", "gpt-x", "Default effort", "save")
commands.overseer(cx)
local omp = posts()[2].options.body.config
assert(omp.agent == "omp" and omp.workspace == nil and omp.model == "gpt-x" and omp.effort == nil)
choices("configure", "Allow workspace access", "save")
commands.overseer(cx)
assert(posts()[3].options.body.config.workspace == true)
local opt_in = pick_calls[#pick_calls].items[1]
assert(string.find(opt_in.label, "Save & share", 1, true))
assert(string.find(opt_in.detail, "omp Auto approves all tool calls, including commands and edits", 1, true))
choices("configure", "!cancel")
commands.overseer(cx)
assert(not labels(pick_calls[#pick_calls].items)["Use local rules"])
`))

test('ACP consent follows provider, access and scope rather than model, effort or cadence',()=>run(`
current_snapshot = make_snapshot({state = "active", config = {
	scope = "fleet", mode = "advise", cadence = "manual", backend = "acp", agent = "OMP",
	model = "one/a", workspace = true, maxCalls = 5,
}})
replies["/api/handoff/options?window_key=win"] = {agents = {{id = "omp", name = "omp", ready = true}}}
replies["/api/handoff/options?agent=omp&window_key=win"] = {models = {
	{id = "one/b", efforts = {"high"}}, {id = "two/b"}, {id = "custom"},
}}
choices("configure", "acp", "omp", "one/b", "high", "advanced", "cadence", "Checkpoints", "Done", "scope", "This session", "Save changes")
commands.overseer(cx)
local saved = posts()[1].options.body.config
assert(saved.workspace and saved.model == "one/b" and saved.effort == "high" and saved.maxCalls == 5)
assert(saved.scope == "session" and saved.cadence == "checkpoints")
for _, change in ipairs({
	{"acp", "omp", "two/b", "Default effort"}, {"acp", "omp", "custom", "Default effort"},
	{"scope", "Fleet"}, {"Use evidence only"},
}) do
	choices("configure", table.unpack(change))
	commands.overseer(cx)
	assert(string.find(pick_calls[#pick_calls].items[1].label, "Save & share", 1, true))
	assert(#posts() == 1)
end
`))

test('ACP picker explains when no harness is ready',()=>run(`
replies["/api/handoff/options?window_key=win"] = {agents = {{id = "claude", name = "Claude Code", ready = false}}}
choices("Enable Overseer…")
commands.overseer(cx)
assert(#posts() == 0)
assert(string.find(last_toast().detail, "No ACP harness is ready", 1, true))
`))

test('ACP backend accepts a custom model and default effort',()=>run(`
replies["/api/handoff/options?window_key=win"] = {agents = {{id = "claude", name = "Claude Code", ready = true}}}
replies["/api/handoff/options?agent=claude&window_key=win"] = {models = {}, efforts = {"low"}}
choices("Enable Overseer…", "Claude Code", "Custom model ID…", "Default effort", "Scope…", "This session", "save")
prompts("custom-model")
commands.overseer(cx)
assert(#prompt_calls == 1)
local config = posts()[1].options.body.config
assert(config.backend == "acp" and config.agent == "claude" and config.model == "custom-model")
assert(config.effort == nil and config.scope == "session")
assert(config.workspace == nil)
choices("configure", "Allow workspace access", "!cancel")
commands.overseer(cx)
assert(#posts() == 1 and current_snapshot.config.workspace == nil)
`))

test('legacy local configs reconfigure through the ACP reviewer picker',()=>run(`
current_snapshot = make_snapshot({state = "active", config = {scope = "fleet", mode = "enforce", cadence = "checkpoints", backend = "local", model = "rules", rules = {"drift"}}})
replies["/api/handoff/options?window_key=win"] = {agents = {{id = "omp", name = "omp", ready = true}}}
replies["/api/handoff/options?agent=omp&window_key=win"] = {models = {{id = "gpt-x", efforts = {"high"}}}}
choices("Configure Overseer…", "omp", "gpt-x", "high", "save")
commands.overseer(cx)
assert(pick_calls[2].placeholder == "Overseer harness")
local palette = pick_calls[5]
assert(palette.placeholder == "Overseer · Autopilot")
local items = labels(palette.items)
assert(items["Autopilot"] and items["Snitch"] and items["Scope…"] and items["Advanced…"] and items["Harness, model and effort…"])
assert(not items["Use local rules"] and not items["Rules…"] and not items["Enable guards"] and not items["Disable guards"])
local config = posts()[1].options.body.config
assert(config.backend == "acp" and config.agent == "omp" and config.model == "gpt-x" and config.effort == "high")
assert(config.mode == "steer" and config.rules == nil and config.workspace == nil and config.scope == "fleet")
`))

test('pause, resume, review and confirmed disable send binding-scoped actions',()=>run(`
current_snapshot = make_snapshot({
	state = "active",
	config = {scope = "session", mode = "advise", cadence = "checkpoints", backend = "acp", agent = "omp", model = "review-model"},
})
choices("Pause Overseer")
commands.overseer(cx)
assert(posts()[1].options.body.action == "pause" and posts()[1].options.body.coordinatorId == "me" and posts()[1].options.body.generation == 7)
assert(posts()[1].options.timeout_ms == nil and last_toast().title == "Overseer paused")
choices("!cancel")
commands.overseer(cx)
local paused_menu = labels(pick_calls[#pick_calls].items)
assert(paused_menu["Resume Overseer"] and not paused_menu["Review now"])
choices("Resume Overseer")
commands.overseer(cx)
assert(posts()[2].options.body.action == "resume" and last_toast().title == "Overseer resumed")
choices("Review now")
commands.overseer(cx)
assert(posts()[3].options.body.action == "review" and posts()[3].options.timeout_ms == 130000 and last_toast().title == "Overseer review complete")
local before = #posts()
choices("Disable Overseer", "Cancel")
commands.overseer(cx)
assert(#posts() == before)
assert(posts()[2].options.timeout_ms == nil)
local disable_confirm = pick_calls[#pick_calls]
assert(string.find(disable_confirm.items[2].detail, "decision history", 1, true))
assert(string.find(disable_confirm.items[2].detail, "evidence", 1, true))
assert(string.find(disable_confirm.items[2].detail, "retained", 1, true))
choices("Disable Overseer", "Disable Overseer")
commands.overseer(cx)
assert(posts()[before + 1].options.body.action == "disable" and last_toast().title == "Overseer disabled")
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
	local entry = {id = "d" .. i, coordinatorId = "me", rule = "drift", message = "Finding " .. i, evidence = "e", revision = i, generation = generation, at = i, model = "review-model", action = action, usage = {calls = 1, tokens = 2, latencyMs = 1}}
	if worker then entry.workerId = worker end
	table.insert(history, entry)
end
local function history_snapshot()
	return make_snapshot({
		state = "active",
		config = {scope = "session", mode = "advise", cadence = "checkpoints", backend = "acp", agent = "omp", model = "review-model"},
		history = history,
	})
end
current_snapshot = history_snapshot()
older_snapshot = make_snapshot({history = {{id = "older", coordinatorId = "me", rule = "retries", message = "Older", evidence = "e", revision = 1, generation = 7, at = 1, model = "review-model", action = "pending", usage = {calls = 1, tokens = 2, latencyMs = 1}}}})
choices("Decision history", "Older history", "decision", "Dismiss")
commands.overseer(cx)
local saw_offset = false
for _, req in ipairs(requests) do
	if req.path == "/api/overseer?offset=20" then saw_offset = true end
end
assert(saw_offset)
assert(posts()[#posts()].options.body.action == "dismiss" and posts()[#posts()].options.body.id == "older")
reset()
current_snapshot = history_snapshot()
local before = #pick_calls
choices("Decision history", "decision", "Dismiss")
commands.overseer(cx)
local pending_menu = labels(pick_calls[before + 3].items)
assert(pending_menu["Dismiss"] and pending_menu["Edit & send…"] and pending_menu["Interrupt (confirmed)"] and not pending_menu["Override (confirmed)"])
assert(posts()[1].options.body.action == "dismiss" and posts()[1].options.body.id == "d1")
assert(posts()[1].options.body.confirmed == nil)
choices("Decision history", "decision", "Edit & send…")
prompts("  Please rerun the failing test  ")
commands.overseer(cx)
local send_prompt = prompt_calls[#prompt_calls]
assert(send_prompt.value == "Finding 1")
local send = posts()[#posts()].options.body
assert(send.action == "send" and send.id == "d1" and send.text == "Please rerun the failing test" and send.confirmed == true)
local count = #posts()
choices("Decision history", "decision", "Edit & send…")
prompts("   ")
commands.overseer(cx)
assert(#posts() == count and last_toast().title == "Overseer")
choices("Decision history", "decision", "Interrupt (confirmed)", "Cancel")
commands.overseer(cx)
assert(#posts() == count)
choices("Decision history", "decision", "Interrupt (confirmed)", "Interrupt")
commands.overseer(cx)
assert(posts()[#posts()].options.body.action == "interrupt" and posts()[#posts()].options.body.id == "d1" and posts()[#posts()].options.body.confirmed == true)
count = #posts()
choices("Decision history", "drift · Finding 3")
commands.overseer(cx)
assert(#posts() == count and last_toast().detail == "Decision is final")
choices("Decision history", "drift · Finding 5")
commands.overseer(cx)
assert(#posts() == count and last_toast().detail == "Decision is stale")
before = #pick_calls
choices("Decision history", "drift · Finding 2")
commands.overseer(cx)
local blocked_menu = labels(pick_calls[before + 3].items)
assert(blocked_menu["Dismiss"] and not blocked_menu["Override (confirmed)"] and not blocked_menu["Edit & send…"] and not blocked_menu["Interrupt (confirmed)"])
assert(#posts() == count)
choices("Decision history", "drift · Finding 2", "Dismiss")
commands.overseer(cx)
assert(posts()[#posts()].options.body.action == "dismiss" and posts()[#posts()].options.body.id == "d2")
`))

test('stale focus, generation changes and snapshot mismatches block overseer actions',()=>run(`
local pending
fetch_hook = function(path, options, callback)
	if path == "/api/overseer?offset=0" then
		pending = callback
		return true
	end
	return false
end
choices("Enable Overseer…")
commands.overseer(cx)
assert(pending ~= nil and #pick_calls == 0)
focused = 2
focus_epoch += 1
pending({status = 200, body = {sessions = {current_snapshot}}}, cx)
assert(#pick_calls == 0 and last_toast().title == "Workers: context changed")
reset()
focused = 1
current_snapshot = make_snapshot({state = "active", config = {scope = "fleet", mode = "steer", cadence = "checkpoints", backend = "acp", agent = "omp", model = "review-model"}})
choices("Configure Overseer…", "Advanced…", "calls", "Done", "save")
prompts("5")
local prompts_seen = 0
prompt_hook = function()
	prompts_seen += 1
	if prompts_seen == 1 then
		bindings["1"] = {id = "me", pane = "1", windowKey = "win", generation = 8, provider = "codex"}
	end
end
commands.overseer(cx)
assert(#posts() == 0 and last_toast().title == "Workers: context changed")
reset()
current_snapshot = make_snapshot({state = "active", config = {scope = "fleet", mode = "steer", cadence = "checkpoints", backend = "acp", agent = "omp", model = "review-model"}})
choices("Configure Overseer…", "save")
fetch_hook = function(path, options, callback)
	if path == "/api/overseer" and options.method == "POST" then
		local stale = make_snapshot({generation = 8, config = options.body.config, state = "active"})
		callback({status = 200, body = stale}, cx)
		return true
	end
	return false
end
commands.overseer(cx)
assert(#posts() == 1 and last_toast().title == "Overseer: session changed")
reset()
bindings["1"].readOnly = true
commands.overseer(cx)
assert(#requests == 0 and last_toast().title == "Focus a session you control")
bindings["1"].readOnly = false
`))

test('panel focus uses the panel target binding and missing host token is rejected',()=>run(`
focused = 2
panel_target = "1"
current_snapshot = make_snapshot({
	state = "active",
	config = {scope = "session", mode = "advise", cadence = "checkpoints", backend = "acp", agent = "omp", model = "review-model"},
})
choices("Pause Overseer")
commands.overseer(cx)
assert(requests[1].path == "/api/overseer?offset=0" and requests[1].options.headers.authorization == "Bearer host")
local body = posts()[1].options.body
assert(body.action == "pause" and body.coordinatorId == "me" and body.generation == 7)
reset()
broker_json = {url = "", token = "coord"}
commands.overseer(cx)
assert(#requests == 0 and last_toast().title == "Orchestration broker is unavailable")
reset()
replies["/api/overseer?offset=0"] = function() return {status = 500, body = {error = "overseer unavailable"}} end
commands.overseer(cx)
assert(#posts() == 0 and last_toast().title == "Cannot load Overseer" and last_toast().detail == "overseer unavailable")
reset()
current_snapshot = make_snapshot({generation = 9})
commands.overseer(cx)
assert(#pick_calls == 0 and last_toast().title == "Overseer: session changed")
`))

test('send and interrupt banners report delivery outcomes and reject stale bindings',()=>run(`
local function decision_snapshot(action, delivery)
	local decision = {id = "d1", coordinatorId = "me", workerId = "w1", rule = "drift", message = "Finding", evidence = "e", revision = 1, generation = 7, at = 1, model = "review-model", action = action, usage = {calls = 1, tokens = 2, latencyMs = 1}}
	return make_snapshot({
		state = "active",
		config = {scope = "session", mode = "advise", cadence = "checkpoints", backend = "acp", agent = "omp", model = "review-model"},
		history = {decision},
		delivery = delivery,
	})
end
local function send_with(delivery, action, kind, title)
	reset()
	current_snapshot = decision_snapshot("pending")
	replies["/api/overseer"] = function(options)
		assert(options.body.action == "send" and options.body.id == "d1" and options.body.confirmed == true)
		return {status = 200, body = decision_snapshot(action, delivery)}
	end
	choices("Decision history", "decision", "Edit & send…")
	prompts("Please rerun the failing test")
	commands.overseer(cx)
	assert(last_toast().kind == kind and last_toast().title == title)
end
send_with("queued", "pending", "success", "Overseer intervention queued")
send_with(nil, "injected", "success", "Overseer intervention injected")
send_with(nil, "unavailable", "error", "Overseer intervention unavailable")
send_with(nil, "pending", "info", "Overseer intervention delivery unknown")
send_with("sent", "pending", "info", "Overseer intervention delivery unknown")
send_with(nil, nil, "info", "Overseer intervention delivery unknown")
reset()
current_snapshot = decision_snapshot("pending")
replies["/api/overseer"] = function()
	return {status = 200, body = decision_snapshot("queued")}
end
choices("Decision history", "decision", "Interrupt (confirmed)", "Interrupt")
commands.overseer(cx)
assert(last_toast().kind == "success" and last_toast().title == "Overseer interrupt queued")
reset()
current_snapshot = decision_snapshot("pending")
replies["/api/overseer"] = function(options)
	assert(options.body.action == "interrupt" and options.body.id == "d1" and options.body.confirmed == true)
	return {status = 200, body = decision_snapshot("interrupted")}
end
choices("Decision history", "decision", "Interrupt (confirmed)", "Interrupt")
commands.overseer(cx)
assert(last_toast().kind == "success" and last_toast().title == "Overseer interrupt interrupted")
reset()
current_snapshot = decision_snapshot("pending")
replies["/api/overseer"] = function()
	return {status = 200, body = decision_snapshot("unavailable")}
end
choices("Decision history", "decision", "Interrupt (confirmed)", "Interrupt")
commands.overseer(cx)
assert(last_toast().kind == "error" and last_toast().title == "Overseer interrupt unavailable")
reset()
current_snapshot = decision_snapshot("pending")
fetch_hook = function(path, options, callback)
	if path == "/api/overseer" and options.method == "POST" then
		bindings["1"] = {id = "me", pane = "1", windowKey = "win", generation = 8, provider = "codex"}
		callback({status = 200, body = decision_snapshot("queued")}, cx)
		return true
	end
	return false
end
choices("Decision history", "decision", "Edit & send…")
prompts("Please rerun the failing test")
commands.overseer(cx)
assert(last_toast().title == "Workers: context changed")
`))

test('usage text distinguishes partial, unknown and missing status fields',()=>run(`
assert(overseer.usage_text(nil) == "")
local partial = overseer.usage_text({calls = 3, tokens = 100, tokensUnknown = true})
assert(partial == "3 calls · 100 tokens (partial)")
assert(overseer.usage_text({calls = 1, tokens = 0, tokensUnknown = true}) == "1 call · tokens unknown")
assert(overseer.usage_text({calls = 1, tokens = 0}) == "1 call · 0 tokens")
local missing = overseer.usage_text({})
assert(string.find(missing, "calls unknown", 1, true) and string.find(missing, "tokens unknown", 1, true))
reset()
current_snapshot = make_snapshot()
current_snapshot.usage = nil
choices("!cancel")
commands.overseer(cx)
assert(#pick_calls == 1)
reset()
current_snapshot = make_snapshot({usage = {calls = 1, tokensUnknown = true}})
choices("!cancel")
commands.overseer(cx)
assert(#pick_calls == 1 and string.find(pick_calls[1].items[2].detail, "tokens unknown", 1, true))
`))
