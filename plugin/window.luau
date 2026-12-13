local pending_wakes = {}
local inflight_until = {}
local recheck_pending = {}
local validating = {}
local sent_wakes = {}
local sent_order = {}
local sent_cursor = 1
local sent_limit = 512
local bindings = {}
local stream_ready = false
local stopped = false
local booted = false
local backoff = 200
local window_key = ""
local focus_epoch = 0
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
			TERN_ORCH_CONNECTION = "${TERN_ORCH_CONNECTION}",
			TERN_ORCH_VISUAL_HINT = "${TERN_ORCH_VISUAL_HINT}",
		},
	}
	local index = #list + 1
	for i, current in ipairs(list) do
		if type(current) == "table" and current.name == entry.name then
			local args, env = current.args, current.env
			if current.enabled == true and current.transport == entry.transport and current.command == bun_exe
				and type(args) == "table" and #args == 3 and args[1] == "run" and args[2] == cli_path and args[3] == "mcp"
				and type(env) == "table" and env.TERN_PANE == entry.env.TERN_PANE
				and env.TERN_WINDOW_KEY == entry.env.TERN_WINDOW_KEY and env.TERN_ORCH_BROKER == entry.env.TERN_ORCH_BROKER
				and env.TERN_ORCH_CONNECTION == entry.env.TERN_ORCH_CONNECTION
				and env.TERN_ORCH_VISUAL_HINT == entry.env.TERN_ORCH_VISUAL_HINT then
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
local function local_binding(pane)
	local binding = bindings[pane]
	return binding and binding.windowKey == window_key and binding or nil
end
local function same_binding(a, b)
	return a == b or (a ~= nil and b ~= nil and a.id == b.id and a.generation == b.generation
		and a.windowKey == b.windowKey and a.readOnly == b.readOnly)
end
local function focus_scope(cx)
	local pane = pane_key(cx.session:focused())
	return {pane = pane, windowKey = cx:window_key(), binding = local_binding(pane), epoch = focus_epoch}
end
local function focus_unchanged(scope, cx)
	if stopped or not cx then return false end
	if stream_ready and scope.epoch == focus_epoch and scope.windowKey == cx:window_key()
		and scope.pane == pane_key(cx.session:focused()) and same_binding(scope.binding, local_binding(scope.pane)) then
		return true
	end
	cx:toast("info", "Workers: context changed", "Refocus the intended pane and try again.")
	return false
end
local function read_broker()
	local ok, text = pcall(tern.fs.read, tern.plugin.data .. "/broker.json", 65536)
	if not ok then return nil end
	local ok2, x = pcall(tern.json.decode, text)
	if ok2 then return x end
	return nil
end
local function broker_request(b, path, payload, callback, headers, timeout)
	headers = headers or {}
	headers.authorization = "Bearer " .. b.token
	headers["content-type"] = "application/json"
	tern.fetch(b.url .. path, {
		method = payload and "POST" or "GET",
		headers = headers,
		body = payload and tern.json.encode(payload),
		timeout_ms = timeout,
	}, callback or function() end)
end
local function broker_result(result)
	local ok, data = pcall(tern.json.decode, result.body)
	if result.status >= 200 and result.status < 300 and ok and type(data) == "table" then return data end
	return nil, (ok and type(data) == "table" and data.error) or result.error or "Broker request failed"
end
local function url_part(value)
	return (string.gsub(value, "[^%w_.~-]", function(c) return string.format("%%%02X", string.byte(c)) end))
end
local function text_value(value)
	return type(value) == "string" and value ~= "" and value or nil
end
local function clip(text)
	if #text <= 200 then return text end
	local last = 197
	while string.byte(text, last + 1) >= 128 and string.byte(text, last + 1) < 192 do last -= 1 end
	return string.sub(text, 1, last) .. "…"
end
local function confirm(cx, title, label, detail, callback)
	cx:pick({
		placeholder = title,
		items = {{label = "Cancel"}, {label = label, detail = detail, confirm = true}},
	}):next(function(choice, _, next_cx)
		if choice and choice.confirm and next_cx then callback(next_cx) end
	end)
end
local function widget_request(b, scope, input, cx, callback)
	if not focus_unchanged(scope, cx) then return end
	input.pane, input.windowKey = scope.pane, scope.windowKey
	if scope.binding then
		input.targetCoordinatorId, input.targetGeneration = scope.binding.id, scope.binding.generation
	end
	broker_request(b, "/api/widget/action", input, function(result, next_cx)
		if stopped or not next_cx then return end
		local data, err = broker_result(result)
		if not data or data.ok ~= true then
			next_cx:toast("error", "Workers", err or (data and data.error) or "Worker action failed")
		elseif callback then
			callback(data, next_cx)
		end
	end, {["x-tern-widget"] = "1"})
end
local function pick_worker_history(b, scope, cx, offset)
	if not scope.binding or scope.binding.readOnly then
		cx:toast("info", "Focus a registered coordinator to attach previous worker history")
		return
	end
	widget_request(b, scope, {action = "inspect", legacyHistory = true, offset = offset}, cx, function(data, result_cx)
		if not focus_unchanged(scope, result_cx) then return end
		local items = {}
		if offset then table.insert(items, {label = "Back to first page", page = 0}) end
		for _, worker in ipairs(data.workers or {}) do
			table.insert(items, {label = clip(worker.name or worker.id), detail = clip(worker.summary or worker.status), worker = worker})
		end
		if data.nextOffset then table.insert(items, {label = "Next page", page = data.nextOffset}) end
		if #items == 0 then result_cx:toast("info", "No previous worker history to attach"); return end
		result_cx:pick({items = items, placeholder = "Recover previous worker history…"}):next(function(choice, _, pick_cx)
			if not choice or not focus_unchanged(scope, pick_cx) then return end
			if choice.page then pick_worker_history(b, scope, pick_cx, choice.page > 0 and choice.page or nil); return end
			local worker = choice.worker
			confirm(pick_cx, "Attach previous worker history?", "Attach history",
				clip((worker.name or worker.id) .. " · No worker will run"), function(confirm_cx)
					widget_request(b, scope, {
						action = "attach", workerId = worker.id, coordinatorId = worker.coordinatorId, generation = worker.generation,
					}, confirm_cx, function(_, done_cx) done_cx:toast("success", "Worker history attached") end)
				end)
		end)
	end)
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
	devin = {["full-access"] = "bypass", ["accept-edits"] = "accept-edits", auto = "smart", ["read-only"] = "plan", ask = "ask"},
	zcode = {["full-access"] = "yolo", ["accept-edits"] = "edit", auto = "guarded", ["read-only"] = "plan", ask = "build"},
}
local function setting_string(cx, key)
	local ok, value = pcall(function() return cx.settings:get(key) end)
	return ok and text_value(value) or nil
end
local function command_shell(cx)
	local shell = string.lower(shell_tokens(setting_string(cx, "shell") or "")[1] or "")
	shell = string.match(shell, "[^/\\]+$") or shell
	shell = string.gsub(shell, "%.exe$", "")
	local unix_shell = shell == "bash" or shell == "sh" or shell == "zsh" or shell == "dash" or shell == "fish"
	local windows = tern.runtime.os == "windows"
	if windows and shell == "cmd" then return "cmd" end
	if shell == "pwsh" or shell == "powershell" or (windows and not unix_shell) then return "powershell" end
	return "sh"
end
local function quote(arg, shell)
	if shell == "cmd" then
		if string.find(arg, "[%%!\"\r\n%z]") then return nil end
		if string.match(arg, "^[%w_./\\:@-]+$") then return arg end
		return '"' .. string.gsub(arg, "(\\+)$", "%1%1") .. '"'
	end
	if shell == "powershell" then
		arg = string.gsub(arg, "'", "''")
		arg = string.gsub(arg, "‘", "‘‘")
		arg = string.gsub(arg, "’", "’’")
		return "'" .. arg .. "'"
	end
	return "'" .. string.gsub(arg, "'", "'\\''") .. "'"
end
local function handoff_command(h, cx)
	local shell = command_shell(cx)
	local function arg(value)
		local quoted = quote(value, shell)
		if not quoted then error("Handoff argument cannot be quoted safely in the configured shell") end
		return quoted
	end
	local parts
	if h.agent == "omp" then
		parts = {"omp"}
		if text_value(h.model) then table.insert(parts, arg("--model=" .. h.model)) end
		if text_value(h.effort) then table.insert(parts, arg("--thinking=" .. h.effort)) end
	else
		parts = {"tern", "acp", arg(h.agent)}
		if text_value(h.model) then table.insert(parts, "--model"); table.insert(parts, arg(h.model)) end
		if text_value(h.mode) then
			table.insert(parts, "--mode")
			local modes = handoff_modes[string.lower(h.agent)]
			table.insert(parts, arg(modes and (modes[h.mode] or modes.ask) or h.mode))
		end
		if text_value(h.effort) then table.insert(parts, "--effort"); table.insert(parts, arg(h.effort)) end
	end
	return table.concat(parts, " ")
end
local function launch_handoff(x, cx)
	local b = read_broker()
	if not b then return end
	local h = x.handoff
	local ok, new_pane = pcall(function()
		return cx.agents:start({prompt = h.prompt, cwd = h.cwd, command = handoff_command(h, cx), how = h.placement or "tab"})
	end)
	broker_request(b, "/api/handoffs/" .. url_part(h.id) .. "/launched", {
		request_id = x.requestId, ok = ok, target_pane = ok and pane_key(new_pane) or nil,
		window_key = window_key, error = not ok and tostring(new_pane) or nil,
	})
end
local function handoff_response(result, cx)
	if not cx then return nil end
	local data, err = broker_result(result)
	if data then return data end
	cx:toast("error", "Session handoff failed", err)
end
local function handoff_headers(scope)
	return scope.binding and {
		["x-tern-widget"] = "1", ["x-tern-pane"] = scope.pane,
		["x-tern-generation"] = tostring(scope.binding.generation),
	}
end
local function handoff_options(b, scope, agent, callback)
	local path = "/api/handoff/options"
	if agent then path ..= "?agent=" .. url_part(agent) end
	if scope.binding then path ..= (agent and "&" or "?") .. "window_key=" .. url_part(scope.windowKey) end
	broker_request(b, path, nil, callback, handoff_headers(scope))
end
local function pick_handoff_model(b, input, options, scope, cx)
	local function pick_effort(model, model_cx)
		input.model = text_value(model)
		local efforts = {{label = "Default"}}
		for _, effort in ipairs(options.efforts or {}) do table.insert(efforts, {label = effort, value = effort}) end
		model_cx:pick({items = efforts, placeholder = "Reasoning effort"}):next(function(choice, _, effort_cx)
			if not choice or not effort_cx then return end
			input.effort = choice.value
			effort_cx:prompt({placeholder = "Optional next step (Enter to continue where you left off)", action = "handoff"}):next(function(step, _, step_cx)
				if step == nil or not focus_unchanged(scope, step_cx) then return end
				input.next_step = text_value(step)
				broker_request(b, "/api/handoff", input, function(result, result_cx)
					local receipt = handoff_response(result, result_cx)
					if not receipt then return end
					if receipt.launched then result_cx:toast("success", "Handed off to " .. input.agent)
					else result_cx:toast("error", "Handoff saved", "The target agent tab could not be opened") end
				end, handoff_headers(scope))
			end)
		end)
	end
	local models = {{label = "Default", detail = "Agent's configured model"}}
	for _, row in ipairs(options.recent_models or {}) do
		local name = text_value(row.name)
		local label = name and name ~= row.model and (name .. " · " .. row.model) or row.model
		table.insert(models, {label = label, detail = row.effort, value = row.model})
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
	local scope = focus_scope(cx)
	local cwd, source = pane_agent(cx, scope.pane)
	if not cwd then cx:toast("error", "Focus an agent session to hand off"); return end
	local b = read_broker()
	if not b then cx:toast("error", "Orchestration broker is unavailable"); return end
	local input = {pane = scope.pane, window_key = scope.windowKey, cwd = cwd, source_agent = source, placement = "tab", transfer_workers = true}
	handoff_options(b, scope, nil, function(result, fetch_cx)
		local options = handoff_response(result, fetch_cx)
		if not options or not focus_unchanged(scope, fetch_cx) then return end
		local agents = {}
		for _, agent in ipairs(options.agents or {}) do
			if agent.ready then table.insert(agents, {label = agent.name, value = agent.id, icon = agent.icon, current = source ~= nil and string.lower(source) == string.lower(agent.id)}) end
		end
		if scope.binding and not scope.binding.readOnly then
			table.insert(agents, {label = "Recover previous worker history…", history = true})
		end
		if #agents == 0 then fetch_cx:toast("error", "No handoff agents are available"); return end
		fetch_cx:pick({items = agents, placeholder = "Target agent", icon = "forward"}):next(function(choice, _, next_cx)
			if not choice or not focus_unchanged(scope, next_cx) then return end
			if choice.history then pick_worker_history(b, scope, next_cx); return end
			input.agent = choice.value
			handoff_options(b, scope, input.agent, function(agent_result, agent_cx)
				local agent_options = handoff_response(agent_result, agent_cx)
				if agent_options and focus_unchanged(scope, agent_cx) then pick_handoff_model(b, input, agent_options, scope, agent_cx) end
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
local widget = {attached = {}, detached = {}, interrupted = {}, groups = {}, entries = {}, active = 0}
local widget_page = 1
local widget_detail
local page_size = 27
local function action(id, label)
	return {id = id, label = label}
end
local function legacy_key(pane, key)
	return "legacy:" .. #key .. ":" .. key .. pane
end
local function widget_pages()
	return math.max(1, math.ceil((#widget.attached + #widget.detached + #widget.interrupted) / page_size))
end
local function set_widget(x)
	local view = {attached = {}, detached = {}, interrupted = {}, groups = {}, entries = {}, active = 0}
	local groups, owners = {}, {}
	local function worker_row(w, interrupted)
		local owner = owners[w.coordinatorId]
		local id = (interrupted and "r:" or "w:") .. w.id
		if owner then id ..= ":" .. tostring(owner.generation) end
		local status = interrupted and "Interrupted" or (w.waiting and "Waiting" or w.status)
		if interrupted and w.waiting then
			status ..= w.reviewable and " · Waiting" or " · Waiting (review unavailable)"
		end
		local row = {
			id = id, label = clip(w.name or w.id),
			text = clip(status .. " · " .. (text_value(w.model) or w.agent or "Worker")),
			tone = (interrupted or w.waiting) and "warn" or nil,
		}
		local entry = {row = row, worker = w, owner = owner, interrupted = interrupted}
		view.entries[id] = entry
		return entry
	end
	local function add_group(key, owner, pane, key_window)
		local group = view.groups[key]
		if group then return group end
		group = {key = key, workers = {}, pane = pane, windowKey = key_window, owner = owner}
		view.groups[key] = group
		table.insert(groups, group)
		return group
	end
	for _, owner in ipairs(x.coordinators or {}) do
		owners[owner.id] = owner
		local detached = owner.state ~= "attached"
		if owner.activeCount > 0 or owner.interruptedCount > 0 or (detached and owner.unreadCount > 0) then
			add_group(owner.id, owner, owner.pane, owner.windowKey)
			if detached or owner.waitingCount > 0 then view.warn = true end
		end
	end
	for _, w in ipairs(x.workers or {}) do
		if w.status == "running" or w.status == "queued" then
			local group = view.groups[w.coordinatorId]
			if not group and not w.coordinatorId then
				local pane, key = pane_key(w.pane), w.windowKey or window_key
				group = add_group(legacy_key(pane, key), nil, pane, key)
			end
			if group then table.insert(group.workers, worker_row(w, false)) end
			view.active += 1
			if w.waiting then view.warn = true end
		end
	end
	for _, group in ipairs(groups) do
		local owner = group.owner
		local detached = owner and owner.state ~= "attached"
		local id = owner and ("c:" .. owner.id .. ":" .. tostring(owner.generation)) or group.key
		local text = tostring(#group.workers) .. " active"
		if owner then
			if owner.waitingCount > 0 then text ..= " · " .. tostring(owner.waitingCount) .. " waiting" end
			if detached and owner.unreadCount > 0 then text ..= " · " .. tostring(owner.unreadCount) .. " unread" end
			if owner.interruptedCount > 0 then text ..= " · " .. tostring(owner.interruptedCount) .. " interrupted" end
		end
		local label = owner and (text_value(owner.provider) or "Previous worker history") or "Coordinator"
		if group.pane then label ..= " · Pane " .. pane_key(group.pane) end
		if owner and owner.cwd then label ..= " · " .. owner.cwd end
		group.row = {id = id, label = clip(label), text = text, tone = detached and "warn" or "muted"}
		group.detached = detached
		view.entries[id] = group
		local section = detached and view.detached or view.attached
		group.first = #section + 1
		table.insert(section, group)
		for _, entry in ipairs(group.workers) do table.insert(section, entry) end
		group.last = #section
	end
	for _, w in ipairs(x.recoverable or {}) do
		table.insert(view.interrupted, worker_row(w, true))
		view.warn = true
	end
	widget = view
	widget_page = math.min(widget_page, widget_pages())
	if widget_detail and not view.entries[widget_detail.id] then widget_detail = nil end
	tern.chrome.refresh()
end
local function entry_actions(entry, binding)
	local owner, worker = entry.owner, entry.worker
	local viewer = owner and binding and binding.readOnly and binding.id == owner.id
	if worker then
		local actions = {action("inspect", "Inspect")}
		if worker.waiting and (not entry.interrupted or worker.reviewable) then
			table.insert(actions, action("review", "Review"))
		end
		if entry.interrupted then
			if not worker.waiting and not viewer then
				if binding and not binding.readOnly and owner
					and (owner.state ~= "attached" or binding.id == owner.id) then
					table.insert(actions, action("recover", "Recover"))
				end
				table.insert(actions, action("dismiss", "Dismiss"))
			end
		elseif not viewer then
			table.insert(actions, action("stop", "Stop"))
		end
		return actions
	end
	local actions = {}
	if entry.detached then
		table.insert(actions, action("inspect", "Inspect"))
		if owner.resumable then table.insert(actions, action("resume", "Resume")) end
		if viewer then
			table.insert(actions, action("takeover", "Take over"))
		elseif binding and not binding.readOnly and binding.id ~= owner.id then
			table.insert(actions, action("attach", "Attach"))
		elseif owner.unreadCount > 0 then
			table.insert(actions, action("dismiss", "Clear unread"))
		end
	else
		if entry.pane then table.insert(actions, action("go", "Go to")) end
		if viewer then table.insert(actions, action("takeover", "Take over")) end
	end
	return actions
end
local function widget_card(focused)
	if widget_detail and focused == widget_detail.pane then return widget_detail.rows end
	local binding = local_binding(focused)
	local group = widget.groups[binding and binding.id or legacy_key(focused, window_key)]
	if group and group.detached then group = nil end
	local rows = {}
	local page = math.min(widget_page, widget_pages())
	local skip, left = (page - 1) * page_size, page_size
	local function section(label, entries, first, last, continued)
		if left == 0 or last < first then return false end
		local count = last - first + 1
		if skip >= count then skip -= count; return false end
		if not continued then table.insert(rows, {label = label, text = "", tone = "muted"}) end
		local start = first + skip
		local finish = math.min(last, start + left - 1)
		for i = start, finish do
			local entry = entries[i]
			local row = table.clone(entry.row)
			row.actions = entry_actions(entry, binding)
			table.insert(rows, row)
		end
		skip, left = 0, left - (finish - start + 1)
		return true
	end
	local attached = widget.attached
	if group then
		section("Current coordinator", attached, group.first, group.last)
		local shown = section("Other coordinators", attached, 1, group.first - 1)
		section("Other coordinators", attached, group.last + 1, #attached, shown)
	else
		section("Other coordinators", attached, 1, #attached)
	end
	section("Detached coordinators", widget.detached, 1, #widget.detached)
	section("Interrupted workers", widget.interrupted, 1, #widget.interrupted)
	local pages = widget_pages()
	if pages > 1 then
		local actions = {}
		if page > 1 then table.insert(actions, action("prev", "Previous")) end
		if page < pages then table.insert(actions, action("next", "Next")) end
		table.insert(rows, {id = "pages", label = "Page", text = tostring(page) .. " of " .. tostring(pages), actions = actions})
	end
	return rows
end
local function can_clear_unread(entry, binding)
	return entry.detached and entry.owner.unreadCount > 0
		and not (binding and binding.readOnly and binding.id == entry.owner.id)
end
local function show_details(entry, scope, data)
	local id = entry.row.id
	local rows = {{label = entry.row.label, text = "", tone = "accent"}}
	for _, field in ipairs({"task", "summary"}) do
		local value = text_value(data[field])
		if value then table.insert(rows, {label = field == "task" and "Task" or "Summary", text = clip(value)}) end
	end
	if #rows == 1 then table.insert(rows, {text = "No task summary is available."}) end
	if can_clear_unread(entry, scope.binding) then
		table.insert(rows, {id = id, text = "", actions = {action("dismiss", "Clear unread")}})
	end
	table.insert(rows, {id = "details", text = "", actions = {action("back", "Back")}})
	widget_detail = {id = id, pane = scope.pane, rows = rows}
	tern.chrome.refresh()
end
local function go_to(b, scope, cx, pane, key, owner)
	local function focus(next_cx)
		if not focus_unchanged(scope, next_cx) then return end
		if not owner and bindings[pane] then
			next_cx:toast("info", "Coordinator pane is no longer available")
			return
		end
		if key == window_key then
			local id = tonumber(pane)
			local target = id and next_cx.session:pane(id)
			if target and not target.exited then next_cx.layout:focus(id)
			else next_cx:toast("info", "Coordinator pane is no longer available") end
		else
			local ok, err = pcall(tern.process.run, {tern.getenv("TERN_EXE") or "tern", "focus", pane, "--window", key},
				{timeout_ms = 3000}, function(result, result_cx)
					if result_cx and result.status ~= 0 then
						result_cx:toast("error", "Could not focus the coordinator window", text_value(result.stderr))
					end
				end)
			if not ok then next_cx:toast("error", "Could not focus the coordinator window", tostring(err)) end
		end
	end
	if not owner then focus(cx); return end
	broker_request(b, "/api/coordinators/validate", {pane = pane, coordinatorId = owner.id, generation = owner.generation, windowKey = key}, function(result, next_cx)
		if not next_cx then return end
		local data = broker_result(result)
		local binding = bindings[pane]
		if data and data.ok and binding and binding.id == owner.id and binding.generation == owner.generation and binding.windowKey == key then
			focus(next_cx)
		else
			next_cx:toast("info", "Coordinator pane is no longer available")
		end
	end, nil, 3000)
end
local function resume_session(data, cx)
	local id, provider = text_value(data.sessionId), text_value(data.provider)
	if not id or not provider then cx:toast("error", "No verified session to resume"); return end
	local target = provider == "omp" and id or (provider .. ":" .. id)
	local arg = quote(target, command_shell(cx))
	if not arg then cx:toast("error", "This session cannot be quoted safely in the configured shell"); return end
	local command = (provider == "omp" and "omp --resume " or "tern acp --resume ") .. arg
	local ok, pane = pcall(function() return cx.layout:new_tab({command = command, cwd = data.cwd}) end)
	if not ok or not pane then cx:toast("error", "Could not open the resumed session", not ok and tostring(pane) or nil) end
end
local function review_question(b, scope, input, data, cx)
	if not focus_unchanged(scope, cx) then return end
	if not text_value(data.questionId) or not text_value(data.question) then cx:toast("info", "No pending worker question"); return end
	if scope.binding and scope.binding.readOnly and scope.binding.id == input.coordinatorId then
		cx:toast("info", "Pending question (read-only)", clip(data.question))
		return
	end
	local function answer(text, answer_cx)
		if not text_value(text) or not string.find(text, "%S") then return end
		widget_request(b, scope, {
			action = "answer", questionId = data.questionId, answer = text,
			workerId = input.workerId, coordinatorId = input.coordinatorId, generation = input.generation,
		}, answer_cx)
	end
	local options = data.options
	-- ACP also labels open elicitation as permission; only actual approvals carry choices including deny.
	if type(options) ~= "table" or #options == 0 then
		cx:prompt({placeholder = data.question, action = "answer"}):next(function(text, _, next_cx) answer(text, next_cx) end)
		return
	end
	local items = {{label = "Close without answering"}}
	for _, option in ipairs(options) do table.insert(items, {label = option, answer = option}) end
	cx:pick({placeholder = data.question, action = "answer", items = items}):next(function(choice, _, next_cx)
		if choice then answer(choice.answer, next_cx) end
	end)
end
local confirmations = {
	attach = {"Attach this coordinator's workers to the focused pane?", "Attach workers"},
	takeover = {"Make the focused viewer the controller?", "Take over"},
	recover = {"Continue this interrupted worker without replaying its original task?", "Recover worker"},
	dismiss = {"Dismiss this recovery item?", "Dismiss"},
	stop = {"Stop this worker?", "Stop worker"},
}
tern.on("widget_action", function(ev, cx)
	if ev.widget ~= "worker" then return false end
	if ev.row == "pages" and (ev.act == "prev" or ev.act == "next") then
		widget_page = math.clamp(math.min(widget_page, widget_pages()) + (ev.act == "prev" and -1 or 1), 1, widget_pages())
		tern.chrome.refresh()
		return true
	elseif ev.row == "details" and ev.act == "back" then
		widget_detail = nil
		tern.chrome.refresh()
		return true
	end
	local entry = widget.entries[ev.row]
	local scope = focus_scope(cx)
	if not entry or not focus_unchanged(scope, cx) then return true end
	local allowed = ev.act == "dismiss" and widget_detail and widget_detail.id == ev.row and can_clear_unread(entry, scope.binding)
	for _, choice in ipairs(entry_actions(entry, scope.binding)) do if choice.id == ev.act then allowed = true; break end end
	if not allowed then return true end
	local b = read_broker()
	if not b then cx:toast("error", "Orchestration broker is unavailable"); return true end
	local owner = entry.owner
	local input = {
		action = ev.act, workerId = entry.worker and entry.worker.id,
		coordinatorId = owner and owner.id, generation = owner and owner.generation,
	}
	if ev.act == "go" then
		go_to(b, scope, cx, pane_key(entry.pane), entry.windowKey, owner)
	elseif ev.act == "inspect" then
		widget_request(b, scope, input, cx, function(data, next_cx)
			if not focus_unchanged(scope, next_cx) or not widget.entries[ev.row] then return end
			if data.pane and not entry.interrupted then
				go_to(b, scope, next_cx, pane_key(data.pane), data.windowKey or (owner and owner.windowKey) or window_key, owner)
			else
				show_details(widget.entries[ev.row], scope, data)
			end
		end)
	elseif ev.act == "review" then
		widget_request(b, scope, input, cx, function(data, next_cx) review_question(b, scope, input, data, next_cx) end)
	elseif ev.act == "resume" then
		widget_request(b, scope, input, cx, function(data, next_cx)
			if focus_unchanged(scope, next_cx) and widget.entries[ev.row] then resume_session(data, next_cx) end
		end)
	else
		local spec = ev.act == "dismiss" and entry.detached and {"Clear unread notifications for this coordinator?", "Clear unread"}
			or confirmations[ev.act]
		local detail = entry.row.label
		if ev.act == "attach" or ev.act == "takeover" or ev.act == "recover" then
			detail = clip("Focused pane " .. scope.pane .. " · " .. detail)
		end
		confirm(cx, spec[1], spec[2], detail, function(next_cx)
			widget_request(b, scope, input, next_cx, function()
				widget_detail = nil
				tern.chrome.refresh()
			end)
		end)
	end
	return true
end)
local function post_event(kind, ev, b, callback)
	b = b or read_broker()
	if b then broker_request(b, "/window/event", {kind = kind, ev = ev, windowKey = window_key}, callback, nil, 3000) end
end
local function wake_matches(item, binding)
	if binding then
		return binding.windowKey == window_key and not binding.readOnly
			and item.coordinatorId == binding.id and item.generation == binding.generation
	end
	return item.coordinatorId == nil and item.generation == nil
end
local function wake_key(wake)
	return (wake.coordinatorId or "") .. ":" .. wake.id
end
local function remember_sent(wake)
	local key = wake_key(wake)
	if sent_wakes[key] then return end
	local oldest = sent_order[sent_cursor]
	if oldest then sent_wakes[oldest] = nil end
	sent_order[sent_cursor] = key
	sent_cursor = sent_cursor % sent_limit + 1
	sent_wakes[key] = true
end
local function prune_wakes(pane, discard)
	local q = pending_wakes[pane]
	if not q then return end
	local remain = 0
	for _, item in ipairs(q) do
		if not discard(item) then
			remain += 1
			q[remain] = item
		end
	end
	for i = #q, remain + 1, -1 do q[i] = nil end
	if remain == 0 then pending_wakes[pane] = nil end
end
local schedule_recheck
local function idle_agent(pane, cx)
	for _, agent in ipairs(cx.agents:list()) do
		if pane_key(agent.pane) == pane and (agent.state or agent.status) == "idle" then return agent.pane end
	end
end
local function try_flush(pane, cx)
	local q = pending_wakes[pane]
	if stopped or not stream_ready or not cx or not q or validating[pane] then return end
	local binding = bindings[pane]
	local batch, ready, waiting = {}, nil, false
	for _, item in ipairs(q) do
		if wake_matches(item, binding) then
			item.sent = item.sent or sent_wakes[wake_key(item)]
			if not item.sent and ready == nil then
				ready = tern.now() >= (inflight_until[pane] or 0) and idle_agent(pane, cx) ~= nil
			end
			if item.sent or ready then batch[item] = true
			else waiting = true end
		end
	end
	if not next(batch) then
		if waiting then schedule_recheck(pane, 1500) end
		return
	end
	local b = read_broker()
	if not b then schedule_recheck(pane, 1500); return end
	validating[pane] = batch
	local function finish(discard)
		if validating[pane] ~= batch then return end
		validating[pane] = nil
		if discard then prune_wakes(pane, function(item) return batch[item] end) end
		if pending_wakes[pane] then schedule_recheck(pane, 1500) end
	end
	local function deliver(next_cx)
		if validating[pane] ~= batch then return end
		if stopped or not stream_ready or not next_cx or not same_binding(binding, bindings[pane]) then finish(false); return end
		local ids, texts = {}, {}
		for _, item in ipairs(pending_wakes[pane] or {}) do
			if batch[item] then
				table.insert(ids, item.id)
				if not item.sent and not sent_wakes[wake_key(item)] then table.insert(texts, item.text) end
			end
		end
		if #ids == 0 then finish(true); return end
		if #texts > 0 then
			local agent = idle_agent(pane, next_cx)
			if not agent then finish(false); return end
			local ok, submitted = pcall(function() return next_cx.agents:ask(agent, table.concat(texts, "\n\n---\n\n")) end)
			inflight_until[pane] = tern.now() + 1000
			if not ok or submitted == false then finish(false); return end
			for item in pairs(batch) do
				item.sent = true
				remember_sent(item)
			end
		end
		post_event("wake_delivered", {
			wake_ids = ids, pane = pane, coordinatorId = binding and binding.id, generation = binding and binding.generation,
		}, b, function(result)
			finish((result.status >= 200 and result.status < 300) or result.status == 403 or result.status == 409)
		end)
	end
	if binding then
		broker_request(b, "/api/coordinators/validate", {
			pane = pane, coordinatorId = binding.id, generation = binding.generation, windowKey = window_key,
		}, function(result, next_cx)
			local data = broker_result(result)
			if data and data.ok then deliver(next_cx)
			else finish(data ~= nil or (result.status >= 400 and result.status < 500)) end
		end, nil, 3000)
	else
		deliver(cx)
	end
end
schedule_recheck = function(pane, delay)
	if stopped then return end
	if recheck_pending[pane] then
		if delay > 0 or recheck_pending[pane].delay == 0 then return end
		recheck_pending[pane].timer:cancel()
	end
	local timer = tern.timer(delay, function(cx)
		recheck_pending[pane] = nil
		try_flush(pane, cx)
	end)
	recheck_pending[pane] = {delay = delay, timer = timer}
end
local function queue_wake(wake)
	local pane = pane_key(wake.pane)
	local binding = bindings[pane]
	if pane == "" or (wake.coordinatorId and type(wake.generation) ~= "number")
		or (not wake.coordinatorId and wake.generation ~= nil) then return end
	if binding and (not wake.coordinatorId or wake.generation < binding.generation) then return end
	local q = pending_wakes[pane] or {}
	for _, item in ipairs(q) do
		if item.id == wake.id and item.coordinatorId == wake.coordinatorId and item.generation == wake.generation then return end
	end
	wake.sent = sent_wakes[wake_key(wake)]
	table.insert(q, wake)
	pending_wakes[pane] = q
	schedule_recheck(pane, 0)
end
local function cancel_wake(wake)
	prune_wakes(pane_key(wake.pane), function(item)
		return item.id == wake.id and (wake.generation == nil or item.generation == wake.generation)
			and (wake.coordinatorId == nil or item.coordinatorId == wake.coordinatorId)
	end)
end
local function update_snapshot(x)
	local old = bindings
	bindings = {}
	for _, binding in ipairs(x.bindings or {}) do bindings[pane_key(binding.pane)] = binding end
	if x.type == "snapshot" then
		stream_ready = true
		pending_wakes, validating = {}, {}
		for _, wake in ipairs(x.wakes or {}) do queue_wake(wake) end
	end
	for pane in pairs(pending_wakes) do
		local current, previous = bindings[pane], old[pane]
		if not same_binding(previous, current) then
			validating[pane], inflight_until[pane] = nil, nil
		end
		prune_wakes(pane, function(item)
			if wake_matches(item, current) then return false end
			return (previous and wake_matches(item, previous))
				or (current and (not item.coordinatorId or item.generation <= current.generation))
		end)
		if pending_wakes[pane] then schedule_recheck(pane, 0) end
	end
	set_widget(x)
end
local function handle(line, cx)
	if line == "" then return true end
	local ok, x = pcall(tern.json.decode, line); if not ok then return true end
	if x.type == "wake_coordinator" and x.wake then queue_wake(x.wake)
	elseif x.type == "cancel_wake" and x.wake then cancel_wake(x.wake)
	elseif x.type == "capture_transcript" and cx then capture_transcript(x, cx)
	elseif x.type == "launch_handoff" and cx then launch_handoff(x, cx)
	elseif x.type == "status_snapshot" or x.type == "snapshot" then update_snapshot(x) end
	return true
end
local function connect()
	if stopped then return end
	local b = read_broker(); if not b then tern.timer(backoff, connect); return end
	local pending = ""
	local received = false
	tern.fetch(b.url .. "/window/stream?windowKey=" .. url_part(window_key) .. "&token=" .. b.token, {timeout_ms = 300000, stream = function(chunk, head, cx)
		if head.status ~= 200 then return false end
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
		stream_ready = false
		focus_epoch += 1
		if received then backoff = 200 end
		tern.timer(backoff, connect)
		if not received then backoff = math.min(backoff * 2, 2000) end
	end)
end
local function boot(cx)
	if booted or stopped or not cx then return end
	booted = true
	ensure_mcp_registered(cx)
	local ok, key = pcall(function() return cx:window_key() end)
	if ok and key then window_key = key end
	backoff = 200
	tern.timer(backoff, connect)
end
tern.on("window_start", boot)
-- Reloads replace the plugin VM without firing window_start again.
tern.timer(0, boot)
tern.on("focus", function()
	focus_epoch += 1
	widget_page, widget_detail = 1, nil
	tern.chrome.refresh()
end)
tern.on("agent_state", function(ev)
	local pane = pane_key(ev.pane)
	if (ev.new or ev.state) == "idle" then
		if pending_wakes[pane] then schedule_recheck(pane, 0) end
	else
		inflight_until[pane] = nil
	end
	post_event("agent_state", ev)
end)
tern.on("agent_finished", function(ev) post_event("agent_finished", ev) end)
tern.on("pane_closed", function(ev)
	local pane = pane_key(ev.pane)
	pending_wakes[pane], validating[pane], inflight_until[pane] = nil, nil, nil
	if recheck_pending[pane] then
		recheck_pending[pane].timer:cancel()
		recheck_pending[pane] = nil
	end
	post_event("pane_closed", ev)
end)
tern.chrome.widget("worker", {name = "Workers", description = "Tern orchestration workers", icon = "sparkle", render = function(pane)
	local active = widget.active
	if active == 0 and #widget.detached == 0 and #widget.interrupted == 0 then return nil end
	return {
		text = active == 0 and "Workers need attention" or (tostring(active) .. (active == 1 and " worker" or " workers")),
		tone = widget.warn and "warn" or "accent",
		card = widget_card(pane_key(pane and pane.pane)),
	}
end})
tern.on("unload", function() stopped = true end)
