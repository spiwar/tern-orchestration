import {test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {LuauState} from 'luau-web'

const plugin=readFileSync(new URL('../plugin/window.luau',import.meta.url),'utf8')
const harness=`
local commands, replies, cx, tern = {}, {}
local picks, pick_menus, prompt_replies, calls = {}, {}, {handoff = "Continue", use = "custom-model"}, {}
do
local function noop() end
local function identity(value) return value end
local events, sheets, css_calls, refreshes = {}, {}, {}, 0
local selection, surface, toast, focused = nil, nil, nil, 1
local agent_rows = {{pane = 1, cwd = "/work", model = "codex"}}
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
tern = {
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
end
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
local function check_selection(row, path)
	assert(#pick_menus == (row.menu and 3 or 2), row.label)
	if row.menu then assert(labels(3) == row.menu, labels(3)) end
	local body = post(path)
	assert(body.agent == "agent" and body.model == row.model, row.label)
	if row.pick == "Default" then
		assert(body.effort == nil, "Default effort must clear the model effort")
	else
		assert(body.effort == row.pick, row.label)
	end
	return body
end
`
async function run(script:string){
 const state=await LuauState.createAsync()
 try{
  const [ok,message]=await state.loadstring([harness,plugin,'return pcall(function()',setup,script,'end)'].join('\n'),'agy-picker',true)()
  if(!ok)throw new Error(`agy-picker: ${message}`)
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

for _, row in ipairs({
	{label = "Gemini Neon", model = "gemini-4-neon", pick = "xhigh", menu = "Default,low,high,xhigh"},
	{label = "Gemini Carbon", model = "gemini-4-carbon", pick = "high", menu = "Default,low,high"},
	{label = "Orchestrator (Neon)", model = "orchestrator-neon"},
	{label = "Legacy Model", model = "legacy-model", pick = "high", menu = "Default,low,medium,high,xhigh"},
	{label = "Gemini Neon", model = "gemini-4-neon", pick = "Default", menu = "Default,low,high,xhigh"},
	{label = "Default", pick = "high", menu = "Default,low,medium,high,xhigh"},
}) do
	reset()
	picks = {"Agent", row.label, row.pick}
	commands.worker_defaults(cx)
	check_selection(row, "/api/worker-defaults")
end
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

for _, row in ipairs({
	{label = "Gemini Neon · gemini-4-neon", model = "gemini-4-neon", pick = "xhigh", menu = "Default,low,high,xhigh"},
	{label = "Gemini Carbon · gemini-4-carbon", model = "gemini-4-carbon", pick = "high", menu = "Default,low,high"},
	{label = "Orchestrator (Neon) · orchestrator-neon", model = "orchestrator-neon"},
	{label = "Legacy Model · legacy-model", model = "legacy-model", pick = "medium", menu = "Default,low,medium,high,xhigh"},
	{label = "Custom model ID…", reply = "my-custom", model = "my-custom", pick = "high", menu = "Default,low,medium,high,xhigh"},
	{label = "Gemini Neon · gemini-4-neon", model = "gemini-4-neon", pick = "Default", menu = "Default,low,high,xhigh"},
}) do
	reset()
	picks = {"Agent", row.label, row.pick}
	if row.reply then prompt_replies.use = row.reply end
	commands.handoff_session(cx)
	local body = check_selection(row, "/api/handoff")
	assert(body.next_step == "Continue", row.label)
end
`))
