local pane_state = {}
local pending_wakes = {}
local inflight_until = {}
local orch_workers = {}
local recheck_pending = {}
local stopped = false
local booted = false
local backoff = 200
local window_key = ""
local current_cx = nil
local function find_bun()
	local configured = tern.getenv("TERN_ORCH_BUN")
	if configured and configured ~= "" then return configured end
	if tern.runtime.os == "windows" then
		local appdata = tern.getenv("APPDATA")
		if appdata then
			local bundled = appdata .. "/npm/node_modules/bun/bin/bun.exe"
			if tern.fs.exists(bundled) then return bundled end
		end
	end
	return "bun"
end
local function ensure_mcp_registered(cx)
	local ok, list = pcall(function() return cx.settings:get("agents.mcp") end)
	if not ok then
		tern.log.warn("mcp", tostring(list))
		return
	end
	if type(list) ~= "table" then list = {} end

	local bun_exe = find_bun()
	local root = tern.fs.exists(tern.plugin.dir .. "/src/cli.ts") and tern.plugin.dir or (tern.plugin.dir .. "/..")
	local cli_path = root .. "/src/cli.ts"
	local entry = {
		name = "tern-orchestration",
		enabled = true,
		transport = "stdio",
		command = bun_exe,
		args = {"run", cli_path, "mcp"},
		env = {
			TERN_PANE = "${TERN_PANE}",
			TERN_WINDOW_KEY = "${TERN_WINDOW_KEY}",
			TERN_ORCH_BROKER = "${TERN_ORCH_BROKER}",
		},
	}
	local index = #list + 1
	for i, current in ipairs(list) do
		if type(current) == "table" and current.name == entry.name then
			local args, env = current.args, current.env
			if current.enabled == true and current.transport == entry.transport and current.command == bun_exe
				and type(args) == "table" and #args == 3 and args[1] == "run" and args[2] == cli_path and args[3] == "mcp"
				and type(env) == "table" and env.TERN_PANE == entry.env.TERN_PANE
				and env.TERN_WINDOW_KEY == entry.env.TERN_WINDOW_KEY and env.TERN_ORCH_BROKER == entry.env.TERN_ORCH_BROKER then
				return
			end
			index = i
			break
		end
	end
	list[index] = entry
	local saved, err = pcall(function() cx.settings:set("agents.mcp", list) end)
	if not saved then tern.log.warn("mcp", tostring(err)) end
end
local function pane_key(pane)
	if type(pane) == "number" then return string.format("%.0f", pane) end
	return tostring(pane or "")
end
local function refresh_pane_state(cx)
	local ok, agents = pcall(function() return cx.agents:list() end)
	if not ok then return end
	for _, a in ipairs(agents) do pane_state[pane_key(a.pane)] = a.state or a.status or "idle" end
end
local function read_broker()
	local ok, text = pcall(tern.fs.read, tern.plugin.data .. "/broker.json", 65536)
	if not ok then return nil end
	local ok2, x = pcall(tern.json.decode, text)
	if ok2 then return x end
	return nil
end
local function broker_request(b, path, payload, callback)
	tern.fetch(b.url .. path, {
		method = payload and "POST" or "GET",
		headers = {authorization = "Bearer " .. b.token, ["content-type"] = "application/json"},
		body = payload and tern.json.encode(payload),
	}, callback or function() end)
end
local function url_part(value)
	return (string.gsub(value, "[^%w_.~-]", function(c) return string.format("%%%02X", string.byte(c)) end))
end
local function text_value(value)
	return type(value) == "string" and value ~= "" and value or nil
end
local function shell_tokens(text)
	local words = {}
	local i = 1
	while i <= #text do
		local pos = string.find(text, "%S", i)
		if not pos then break end
		local parts = {}
		while pos <= #text do
			local ch = string.sub(text, pos, pos)
			if string.match(ch, "%s") then break end
			if ch == "'" or ch == '"' then
				local last = string.find(text, ch, pos + 1, true)
				if not last then table.insert(parts, string.sub(text, pos + 1)); pos = #text + 1; break end
				table.insert(parts, string.sub(text, pos + 1, last - 1))
				pos = last + 1
			else
				table.insert(parts, ch)
				pos += 1
			end
		end
		table.insert(words, table.concat(parts))
		i = pos + 1
	end
	return words
end
local function acp_source_from_args(acp)
	local session
	local tokens = shell_tokens(acp)
	local i = 1
	while i <= #tokens do
		local word = tokens[i]
		local typed = string.match(word, "^%-%-typed=([%w_.-]+)$")
		if typed then return typed end
		local inline_session = string.match(word, "^%-%-resume=([%w_.-]+):")
			or string.match(word, "^%-%-restore=([%w_.-]+):")
			or string.match(word, "^%-%-fork=([%w_.-]+):")
		if inline_session then
			session = inline_session
		elseif word == "--resume" or word == "--restore" or word == "--fork" then
			session = (tokens[i + 1] and string.match(tokens[i + 1], "^([%w_.-]+):")) or session
			i += 1
		elseif word == "--model" or word == "--mode" or word == "--prompt" or word == "--add-dir" or word == "--handoff" or word == "--effort" or word == "--orch-effort" then
			i += 1
		elseif string.sub(word, 1, 1) ~= "-" then
			return string.match(word, "^([%w_][%w_.-]*)")
		end
		i += 1
	end
	return session
end
local function pane_agent(cx, pane)
	for _, agent in ipairs(cx.agents:list()) do
		if pane_key(agent.pane) == pane_key(pane) then
			local command = text_value(agent.command)
			local acp = command and string.match(command, "%f[%w]acp['\"]?%s+(.+)")
			local source = acp and acp_source_from_args(acp)
			if command and string.match(command, "%f[%w]omp%f[%W]") then source = source or "omp" end
			return text_value(agent.cwd), source
		end
	end
end
local function capture_transcript(x, cx)
	local b = read_broker()
	if not b then return end
	local ok, rows = pcall(function() return cx.agents:transcript(tonumber(x.pane) or x.pane, {last = 200}) end)
	local cwd, source = pane_agent(cx, x.pane)
	local turns = {}
	if ok and type(rows) == "table" then
		for _, row in ipairs(rows) do
			if row.role == "user" or row.role == "assistant" then
				local tools = {}
				if type(row.tools) == "table" then
					for _, tool in ipairs(row.tools) do
						if type(tool) == "table" then
							local state = text_value(tool.state) or text_value(tool.status)
							if state == "error" or state == "failed" then state = "err"
							elseif state == "running" or state == "pending" then state = "run"
							elseif state == "done" or state == "completed" or state == "success" then state = "ok" end
							table.insert(tools, {
								label = text_value(tool.label) or text_value(tool.name) or text_value(tool.title) or "Tool",
								state = state,
								target = text_value(tool.target),
								output = text_value(tool.output) or text_value(tool.text),
							})
						end
					end
				end
				table.insert(turns, {role = row.role, text = text_value(row.text) or "", tools = #tools > 0 and tools or nil})
			end
		end
	end
	if not source and #turns > 0 then source = "omp" end
	broker_request(b, "/api/panes/" .. url_part(pane_key(x.pane)) .. "/transcript", {
		request_id = x.requestId, turns = turns, cwd = cwd, source_agent = source,
	})
end
local handoff_modes = {
	codex = {["full-access"] = "agent-full-access", auto = "agent", ["read-only"] = "read-only", ask = "workspace-write"},
	claude = {["full-access"] = "bypassPermissions", auto = "auto", ["read-only"] = "plan", ask = "default"},
	agy = {["full-access"] = "auto", auto = "auto", ["read-only"] = "plan", ask = "default"},
	copilot = {["full-access"] = "copilot:full-access", auto = "copilot:auto", ["read-only"] = "copilot:ask", ask = "copilot:ask"},
}
local function handoff_command(h)
	local function quote(arg)
		return "'" .. string.gsub(arg, "'", tern.runtime.os == "windows" and "''" or "'\\''") .. "'"
	end
	local parts
	if h.agent == "omp" then
		parts = {"omp"}
		if text_value(h.model) then table.insert(parts, quote("--model=" .. h.model)) end
		if text_value(h.effort) then table.insert(parts, quote("--thinking=" .. h.effort)) end
	else
		parts = {"tern", "acp", quote(h.agent)}
		if text_value(h.model) then table.insert(parts, "--model"); table.insert(parts, quote(h.model)) end
		if text_value(h.mode) then
			table.insert(parts, "--mode")
			local modes = handoff_modes[string.lower(h.agent)]
			table.insert(parts, quote(modes and modes[h.mode] or h.mode))
		end
		if text_value(h.effort) then table.insert(parts, "--effort"); table.insert(parts, quote(h.effort)) end
	end
	return table.concat(parts, " ")
end
local function launch_handoff(x, cx)
	local b = read_broker()
	if not b then return end
	local h = x.handoff
	local ok, new_pane = pcall(function()
		return cx.agents:start({prompt = h.prompt, cwd = h.cwd, command = handoff_command(h), how = h.placement or "tab"})
	end)
	broker_request(b, "/api/handoffs/" .. url_part(h.id) .. "/launched", {
		request_id = x.requestId, ok = ok, target_pane = ok and pane_key(new_pane) or nil,
		window_key = window_key, error = not ok and tostring(new_pane) or nil,
	})
end
local function handoff_response(result, cx)
	if not cx then return nil end
	local ok, data = pcall(tern.json.decode, result.body)
	if result.status >= 200 and result.status < 300 and ok and type(data) == "table" then return data end
	cx:toast("error", "Session handoff failed", ok and type(data) == "table" and data.error or result.error or "Broker request failed")
end
local function pick_handoff_model(b, input, options, cx)
	local function pick_effort(model, model_cx)
		input.model = text_value(model)
		local efforts = {{label = "Default"}}
		for _, effort in ipairs(options.efforts or {}) do table.insert(efforts, {label = effort, value = effort}) end
		model_cx:pick({items = efforts, placeholder = "Reasoning effort"}):next(function(choice, _, effort_cx)
			if not choice or not effort_cx then return end
			input.effort = choice.value
			effort_cx:prompt({placeholder = "Optional next step (Enter to continue where you left off)", action = "handoff"}):next(function(step, _, step_cx)
				if step == nil or not step_cx then return end
				input.next_step = text_value(step)
				broker_request(b, "/api/handoff", input, function(result, result_cx)
					local receipt = handoff_response(result, result_cx)
					if not receipt then return end
					if receipt.launched then result_cx:toast("success", "Handed off to " .. input.agent)
					else result_cx:toast("error", "Handoff saved", "The target agent tab could not be opened") end
				end)
			end)
		end)
	end
	local models = {{label = "Default", detail = "Agent's configured model"}}
	for _, row in ipairs(options.recent_models or {}) do
		table.insert(models, {label = row.model, detail = row.effort, value = row.model})
	end
	table.insert(models, {label = "Custom model ID…", custom = true})
	cx:pick({items = models, placeholder = "Target model"}):next(function(choice, _, next_cx)
		if not choice or not next_cx then return end
		if choice.custom then
			next_cx:prompt({placeholder = "Enter model ID (e.g. gpt-5.4, opus)", action = "use"}):next(function(model, _, model_cx)
				if model ~= nil and model_cx then pick_effort(string.match(model, "^%s*(.-)%s*$"), model_cx) end
			end)
		else
			pick_effort(choice.value, next_cx)
		end
	end)
end
tern.command({id = "handoff_session", title = "Orchestration: Handoff Session to Agent…", icon = "forward", run = function(cx)
	local pane = cx.session:focused()
	local cwd, source = pane_agent(cx, pane)
	if not cwd then cx:toast("error", "Focus an agent session to hand off"); return end
	local b = read_broker()
	if not b then cx:toast("error", "Orchestration broker is unavailable"); return end
	local input = {pane = pane_key(pane), window_key = cx:window_key(), cwd = cwd, source_agent = source, placement = "tab", transfer_workers = true}
	broker_request(b, "/api/handoff/options", nil, function(result, fetch_cx)
		local options = handoff_response(result, fetch_cx)
		if not options then return end
		local agents = {}
		for _, agent in ipairs(options.agents or {}) do
			if agent.ready then table.insert(agents, {label = agent.name, value = agent.id, icon = agent.icon, current = source ~= nil and string.lower(source) == string.lower(agent.id)}) end
		end
		if #agents == 0 then fetch_cx:toast("error", "No handoff agents are available"); return end
		fetch_cx:pick({items = agents, placeholder = "Target agent", icon = "forward"}):next(function(choice, _, next_cx)
			if not choice or not next_cx then return end
			input.agent = choice.value
			broker_request(b, "/api/handoff/options?agent=" .. url_part(input.agent), nil, function(agent_result, agent_cx)
				local agent_options = handoff_response(agent_result, agent_cx)
				if agent_options then pick_handoff_model(b, input, agent_options, agent_cx) end
			end)
		end)
	end)
end})
local function wraps_omp()
	local excluded = tern.getenv("TERN_ORCH_NO_WRAP_AGENTS") or ""
	for item in string.gmatch(excluded, "[^,%s;]+") do
		if string.lower(item) == "omp" then return false end
	end
	return true
end
local function setting_string(cx, key)
	local ok, value = pcall(function() return cx.settings:get(key) end)
	return ok and text_value(value) or nil
end
local function default_omp_agent(cx)
	if not wraps_omp() then return false end
	local cmd = setting_string(cx, "agent_command")
	if not cmd then return true end
	local lower = string.lower(string.match(cmd, "^%s*(.-)%s*$") or "")
	return lower == "" or lower == "omp" or lower == "omp.exe"
end
local function open_wrapped_omp(cx, placement)
	local launch = {command = "omp"}
	local focused = cx.session:focused()
	if placement == "new_tab" or not focused then
		return cx.layout:new_tab(launch) ~= nil
	end
	local dir = (placement == "down" or placement == "below") and "down"
		or (placement == "left" and "left")
		or (placement == "up" and "up")
		or "right"
	return cx.layout:split(focused, dir, launch) ~= nil
end
tern.override("new_agent_block", function(cx)
	if not default_omp_agent(cx) then return false end
	local placement = setting_string(cx, "agent_placement") or "split"
	if placement == "replace" or placement == "replace_if_alone" then return false end
	if placement == "split" or placement == "beside" then
		placement = setting_string(cx, "new_splits") or "right"
	end
	return open_wrapped_omp(cx, placement)
end)
tern.override("new_tab", function(cx)
	if setting_string(cx, "new_blocks") ~= "agent" or not default_omp_agent(cx) then return false end
	return open_wrapped_omp(cx, "new_tab")
end)
local function post_event(kind, ev)
	local b = read_broker(); if not b then return end
	tern.fetch(b.url .. "/window/event", {method = "POST", headers = {authorization = "Bearer " .. b.token, ["content-type"] = "application/json"}, body = tern.json.encode({kind = kind, ev = ev, windowKey = window_key})}, function() end)
end
local schedule_recheck
local function try_flush(pane, cx)
	pane = pane_key(pane)
	cx = cx or current_cx
	local q = pending_wakes[pane]
	if not cx or not q or #q == 0 then return end
	if pane_state[pane] ~= "idle" then refresh_pane_state(cx) end
	if pane_state[pane] ~= "idle" then return end
	if tern.now() < (inflight_until[pane] or 0) then return end
	local texts = {}
	local ids = {}
	for _, item in ipairs(q) do
		table.insert(texts, item.text)
		table.insert(ids, item.id)
	end
	pending_wakes[pane] = {}
	local combined = table.concat(texts, "\n\n---\n\n")
	local ok = pcall(function() cx.agents:ask(tonumber(pane) or pane, combined) end)
	inflight_until[pane] = tern.now() + 1000
	if ok then
		post_event("wake_delivered", {wake_ids = ids, pane = pane})
	else
		for _, item in ipairs(pending_wakes[pane]) do table.insert(q, item) end
		pending_wakes[pane] = q
		schedule_recheck(pane)
	end
end
schedule_recheck = function(pane)
	pane = pane_key(pane)
	if stopped or recheck_pending[pane] then return end
	recheck_pending[pane] = true
	tern.timer(1500, function(cx)
		recheck_pending[pane] = nil
		if stopped then return end
		try_flush(pane, cx)
		local q = pending_wakes[pane]
		if q and #q > 0 and pane_state[pane] then schedule_recheck(pane) end
	end)
end
local function queue_wake(wake, cx)
	local pane = pane_key(wake.pane)
	pending_wakes[pane] = pending_wakes[pane] or {}
	for _, item in ipairs(pending_wakes[pane]) do if item.id == wake.id then return end end
	table.insert(pending_wakes[pane], {id = wake.id, text = wake.text})
	try_flush(pane, cx)
	if pending_wakes[pane] and #pending_wakes[pane] > 0 then schedule_recheck(pane) end
end
local function cancel_wake(wake)
	local pane = pane_key(wake.pane)
	local q = pending_wakes[pane]
	if not q then return end
	for i, item in ipairs(q) do
		if item.id == wake.id then table.remove(q, i); break end
	end
end
local function handle(line, cx)
	if line == "" then return true end
	local ok, x = pcall(tern.json.decode, line); if not ok then return true end
	if x.type == "wake_coordinator" and x.wake then queue_wake(x.wake, cx)
	elseif x.type == "cancel_wake" and x.wake then cancel_wake(x.wake)
	elseif x.type == "capture_transcript" and cx then capture_transcript(x, cx)
	elseif x.type == "launch_handoff" and cx then launch_handoff(x, cx)
	elseif x.type == "status_snapshot" and x.workers then orch_workers = x.workers; tern.chrome.refresh()
	elseif x.type == "snapshot" then
		if x.workers then orch_workers = x.workers; tern.chrome.refresh() end
		if x.wakes then for _, w in ipairs(x.wakes) do queue_wake(w, cx) end end
	end
	return true
end
local function connect()
	if stopped then return end
	local b = read_broker(); if not b then tern.timer(backoff, connect); return end
	local pending = ""
	local received = false
	tern.fetch(b.url .. "/window/stream?windowKey=" .. url_part(window_key) .. "&token=" .. b.token, {timeout_ms = 300000, stream = function(chunk, head, cx)
		current_cx = cx or current_cx
		if chunk ~= "" then received = true end
		pending = pending .. chunk
		while true do
			local i = string.find(pending, "\n", 1, true); if not i then break end
			local line = string.sub(pending, 1, i - 1); pending = string.sub(pending, i + 1)
			handle(line, cx)
		end
		return not stopped
	end}, function()
		if stopped then return end
		if received then backoff = 200 end
		tern.timer(backoff, connect)
		if not received then backoff = math.min(backoff * 2, 2000) end
	end)
end
local function boot(cx)
	if booted or stopped or not cx then return end
	booted = true
	current_cx = cx
	ensure_mcp_registered(cx)
	local ok, key = pcall(function() return cx:window_key() end)
	if ok and key then window_key = key end
	refresh_pane_state(cx)
	backoff = 200
	tern.timer(backoff, connect)
end
tern.on("window_start", boot)
-- Reloads replace the plugin VM without firing window_start again.
tern.timer(0, boot)
tern.on("agent_state", function(ev, cx)
	current_cx = cx or current_cx
	local pane = pane_key(ev.pane)
	pane_state[pane] = ev.new or ev.state or ev.status or pane_state[pane]
	if (ev.new or ev.state) ~= "idle" then inflight_until[pane] = 0 end
	post_event("agent_state", ev)
	if ev.new == "idle" or ev.state == "idle" then try_flush(pane, cx) end
end)
tern.on("agent_finished", function(ev) post_event("agent_finished", ev) end)
tern.on("pane_closed", function(ev) pane_state[pane_key(ev.pane)] = nil; post_event("pane_closed", ev) end)
tern.chrome.widget("worker", {name = "Workers", description = "Tern orchestration workers", icon = "sparkle", render = function(pane)
	local n = #orch_workers
	if n == 0 then return nil end
	local active = 0
	local warn = false
	local rows = {}
	for _, w in ipairs(orch_workers) do
		if w.status == "running" or w.status == "queued" then active = active + 1 end
		if w.status == "failed" or w.status == "stopped" then warn = true end
		if #rows < 32 then
			table.insert(rows, {id = w.id, label = w.name or w.id, text = tostring(w.status or "unknown") .. " · " .. tostring(w.model or "")})
		end
	end
	local tone = active > 0 and "accent" or (warn and "warn" or "muted")
	return {text = tostring(active > 0 and active or n) .. " worker" .. ((active > 0 and active or n) == 1 and "" or "s"), tone = tone, card = rows}
end})
tern.on("unload", function() stopped = true end)
