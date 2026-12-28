import {test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {LuauState} from 'luau-web'

const plugin=readFileSync(new URL('../plugin/window.luau',import.meta.url),'utf8')
const harness=`
local function noop() end
local function identity(value) return value end
local commands, events, notes = {}, {}, {}
local sheets, css_calls, refreshes = {}, {}, 0
local renders, selection, surface, toast, focused = 0, nil, nil, nil, 1
local picks, pick_menus, prompt_replies, calls = {}, {}, {handoff = "Continue", use = "custom-model"}, {}
local agent_rows = {{pane = 1, cwd = "/work", model = "codex"}}
local cx
cx = {
	agents = {list = function() return agent_rows end},
	hosts = {current = function() return {kind = "local"} end},
	window_key = function() return "win" end,
	session = {
		focused = function() return focused end,
		panes = function() return {} end,
		pane = function() return {pane = 1, kind = "agent", cwd = "/work"} end,
		selection = function() return selection end,
		surface = function(_, _, opts)
			if opts and opts.root and type(surface) == "table" and surface.roots then
				return {surface = surface.surface, main = surface.roots[opts.root]}
			end
			return surface
		end,
		annotate = function() return true end,
		unannotate = function() return true end,
	},
	layout = {focus = function(_, pane) focused = pane end},
	toast = function(self, _, text, detail) toast, self.detail = text, detail end,
	pick = function(_, options)
		table.insert(pick_menus, options)
		local want = table.remove(picks, 1)
		return {next = function(_, callback)
			if want == nil then return end
			local selected
			if type(want) == "table" then selected = want
			else
				for _, item in ipairs(options.items) do
					if item.label == want or item.value == want then selected = item; break end
				end
			end
			assert(selected, "missing pick item: " .. tostring(want))
			callback(selected, nil, cx)
		end}
	end,
	prompt = function(_, options)
		return {next = function(_, callback)
			local value = prompt_replies[options.action]
			if value == nil then callback(nil, nil, cx); return end
			callback(value, nil, cx)
		end}
	end,
}
local replies = {}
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
		table.insert(calls, {path = path, method = options.method, body = options.body})
		local body = replies[path]
		callback({status = body and 200 or 404, body = body or {error = "missing " .. path}}, cx)
	end,
}
`
const setup=`
window_key = "win"
local me = {id = "me", pane = "1", windowKey = "win", generation = 7, provider = "codex"}
handle({type = "snapshot", bindings = {me}, attached = {}, workers = {}, recent = {}, recoverable = {}}, cx)
local function reset()
	table.clear(calls)
	table.clear(pick_menus)
	table.clear(picks)
end
local function labels(index)
	local result = {}
	for _, item in ipairs(pick_menus[index].items) do table.insert(result, item.label) end
	return table.concat(result, ",")
end
local function post(path)
	for _, call in ipairs(calls) do
		if call.path == path and call.method == "POST" then return call.body end
	end
	error("missing POST " .. path)
end
local function last_pick_menu() return pick_menus[#pick_menus] end
`
async function run(script:string){
 const state=await LuauState.createAsync()
 try{
  await state.loadstring([harness,plugin,'return (function()',setup,script,'end)()'].join('\n'),'agy-picker',true)()
 }finally{state.destroy()}
}

test('worker defaults scopes effort choices to the selected model',()=>run(`
replies["/api/handoff/options?window_key=win"] = {agents = {{ready = true, name = "Agent", id = "agent"}}}
replies["/api/handoff/options?defaults=1&agent=agent&window_key=win"] = {
	models = {
		{id = "gemini-4-neon", name = "Gemini Neon", efforts = {"low", "high", "xhigh"}},
		{id = "gemini-4-carbon", name = "Gemini Carbon", efforts = {"low", "high"}},
		{id = "orchestrator-neon", name = "Orchestrator (Neon)", efforts = {}},
		{id = "legacy-model", name = "Legacy Model"},
	},
	efforts = {"low", "medium", "high", "xhigh"},
}
replies["/api/worker-defaults"] = {ok = true}

reset()
picks = {"Agent", "Gemini Neon", "xhigh"}
commands.worker_defaults(cx)
assert(#pick_menus == 3 and labels(3) == "Default,low,high,xhigh", labels(3))
local neon = post("/api/worker-defaults")
assert(neon.agent == "agent" and neon.model == "gemini-4-neon" and neon.effort == "xhigh")

reset()
picks = {"Agent", "Gemini Carbon", "high"}
commands.worker_defaults(cx)
assert(#pick_menus == 3 and labels(3) == "Default,low,high", labels(3))
local carbon = post("/api/worker-defaults")
assert(carbon.model == "gemini-4-carbon" and carbon.effort == "high")

reset()
picks = {"Agent", "Orchestrator (Neon)"}
commands.worker_defaults(cx)
assert(#pick_menus == 2, "orchestrator should not show an effort picker")
local orchestrator = post("/api/worker-defaults")
assert(orchestrator.model == "orchestrator-neon" and orchestrator.effort == nil, tostring(orchestrator.effort))

reset()
picks = {"Agent", "Legacy Model", "high"}
commands.worker_defaults(cx)
assert(#pick_menus == 3 and labels(3) == "Default,low,medium,high,xhigh", labels(3))
local legacy = post("/api/worker-defaults")
assert(legacy.model == "legacy-model" and legacy.effort == "high")

reset()
picks = {"Agent", "Gemini Neon", "Default"}
commands.worker_defaults(cx)
local cleared = post("/api/worker-defaults")
assert(cleared.model == "gemini-4-neon" and cleared.effort == nil, "Default effort must clear the model effort")

reset()
picks = {"Agent", "Default", "high"}
commands.worker_defaults(cx)
assert(#pick_menus == 3 and labels(3) == "Default,low,medium,high,xhigh", labels(3))
local fallback = post("/api/worker-defaults")
assert(fallback.model == nil and fallback.effort == "high")
`))

test('handoff recent and custom models use per-model efforts and clear none',()=>run(`
replies["/api/handoff/options?window_key=win"] = {agents = {{ready = true, name = "Agent", id = "agent"}}}
replies["/api/handoff/options?agent=agent&window_key=win"] = {
	recent_models = {
		{agent = "agent", model = "gemini-4-neon", name = "Gemini Neon", efforts = {"low", "high", "xhigh"}},
		{agent = "agent", model = "gemini-4-carbon", name = "Gemini Carbon", efforts = {"low", "high"}},
		{agent = "agent", model = "orchestrator-neon", name = "Orchestrator (Neon)", efforts = {}},
		{agent = "agent", model = "legacy-model", name = "Legacy Model"},
	},
	efforts = {"low", "medium", "high", "xhigh"},
}
replies["/api/handoff"] = {launched = true}

reset()
picks = {"Agent", "Gemini Neon · gemini-4-neon", "xhigh"}
prompt_replies.handoff = "Continue"
commands.handoff_session(cx)
assert(#pick_menus == 3 and labels(3) == "Default,low,high,xhigh", labels(3))
local neon = post("/api/handoff")
assert(neon.agent == "agent" and neon.model == "gemini-4-neon" and neon.effort == "xhigh" and neon.next_step == "Continue")

reset()
picks = {"Agent", "Gemini Carbon · gemini-4-carbon", "high"}
commands.handoff_session(cx)
assert(#pick_menus == 3 and labels(3) == "Default,low,high", labels(3))
local carbon = post("/api/handoff")
assert(carbon.model == "gemini-4-carbon" and carbon.effort == "high")

reset()
picks = {"Agent", "Orchestrator (Neon) · orchestrator-neon"}
commands.handoff_session(cx)
assert(#pick_menus == 2, "orchestrator should not show an effort picker")
local orchestrator = post("/api/handoff")
assert(orchestrator.model == "orchestrator-neon" and orchestrator.effort == nil and orchestrator.next_step == "Continue")

reset()
picks = {"Agent", "Legacy Model · legacy-model", "medium"}
commands.handoff_session(cx)
assert(#pick_menus == 3 and labels(3) == "Default,low,medium,high,xhigh", labels(3))
local legacy = post("/api/handoff")
assert(legacy.model == "legacy-model" and legacy.effort == "medium")

reset()
picks = {"Agent", "Custom model ID…", "high"}
prompt_replies.use = "my-custom"
commands.handoff_session(cx)
assert(#pick_menus == 3 and labels(3) == "Default,low,medium,high,xhigh", labels(3))
local custom = post("/api/handoff")
assert(custom.model == "my-custom" and custom.effort == "high")

reset()
picks = {"Agent", "Gemini Neon · gemini-4-neon", "Default"}
commands.handoff_session(cx)
local cleared = post("/api/handoff")
assert(cleared.model == "gemini-4-neon" and cleared.effort == nil, "Default effort must clear the model effort")
`))
