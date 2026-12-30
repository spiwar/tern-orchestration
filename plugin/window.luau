local pending_wakes = {}
local queued_wakes = {}
local failed_wakes = {}
local inflight_until = {}
local recheck_pending = {}
local validating = {}
local sent_wakes = {}
local acknowledged_wakes = {}
local ack_order = {}
local ack_cursor = 1
local ack_limit = 512
local bindings = {}
local stream_ready = false
local stopped = false
local booted = false
local backoff = 200
local window_key
local function valid_window_key(key)
	return type(key) == "string" and (key == "" or string.find(key, "%S")) and not string.find(key, "^@coordinator:")
end
local focus_epoch = 0
local prefs = tern.kv and require("./preferences") or {get = function(key) return tern.getenv(key) end}
local function find_bun()
	local configured = prefs.get("TERN_ORCH_BUN")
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
			TERN_ORCH_VISUALS = "${TERN_ORCH_VISUALS}",
			TERN_EMOJI_GUIDANCE = "${TERN_EMOJI_GUIDANCE}",
			COPILOT_CUSTOM_INSTRUCTIONS_DIRS = "${COPILOT_CUSTOM_INSTRUCTIONS_DIRS}",
		},
	}
	local index = #list + 1
	for i, current in ipairs(list) do
		if type(current) == "table" and current.name == entry.name then
			local args, env = current.args, current.env
			local env_matches = type(env) == "table"
			if env_matches then
				for key, value in pairs(entry.env) do
					if env[key] ~= value then
						env_matches = false
						break
					end
				end
			end
			if current.enabled == true and current.transport == entry.transport and current.command == bun_exe
				and type(args) == "table" and #args == 3 and args[1] == "run" and args[2] == cli_path and args[3] == "mcp"
				and env_matches then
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
		and (scope.panel or scope.pane) == pane_key(cx.session:focused()) and same_binding(scope.binding, local_binding(scope.pane))
		and (not scope.panel or cx.session:pane(tonumber(scope.pane)))
		and (not scope.source or scope.source(cx)) then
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
	headers.authorization = "Bearer " .. (b.hostToken or b.token)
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
local overseer = {}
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
local card_icons = {
	["app-omp"] = {file = "plugin/icons/omp.svg", mono = true},
	["provider:openai"] = {file = "plugin/icons/openai.svg", mono = true},
	["provider:anthropic"] = {file = "plugin/icons/anthropic.svg", mono = false},
	["provider:gemini"] = {file = "plugin/icons/gemini.svg", mono = false},
	["provider:google-antigravity"] = {file = "plugin/icons/google-antigravity.svg", mono = false},
	["provider:devin"] = {file = "plugin/icons/devin.svg", mono = false},
	["provider:zai"] = {file = "plugin/icons/zai.svg", mono = true},
	["provider:github-copilot"] = {file = "plugin/icons/github-copilot.svg", mono = true},
	["provider:deepseek"] = {file = "plugin/icons/deepseek.svg", mono = false},
	["provider:xai"] = {file = "plugin/icons/xai.svg", mono = true},
	["provider:meta"] = {file = "plugin/icons/meta.svg", mono = false},
	["provider:mistral"] = {file = "plugin/icons/mistral.svg", mono = false},
	["provider:qwen-portal"] = {file = "plugin/icons/qwen-portal.svg", mono = false},
	["provider:minimax"] = {file = "plugin/icons/minimax.svg", mono = false},
	["provider:kimi-code"] = {file = "plugin/icons/kimi-code.svg", mono = true},
	["provider:cohere"] = {file = "plugin/icons/cohere.svg", mono = false},
}
local provider_icon_aliases = {
	omp = "app-omp",
	codex = "provider:openai",
	["codex-acp"] = "provider:openai",
	openai = "provider:openai",
	claude = "provider:anthropic",
	["claude-code"] = "provider:anthropic",
	["claude-agent-acp"] = "provider:anthropic",
	anthropic = "provider:anthropic",
	copilot = "provider:github-copilot",
	["github-copilot"] = "provider:github-copilot",
	agy = "provider:google-antigravity",
	antigravity = "provider:google-antigravity",
	["antigravity-acp"] = "provider:google-antigravity",
	vibe = "provider:mistral",
	["vibe-acp"] = "provider:mistral",
	["mistral vibe"] = "provider:mistral",
	mistral = "provider:mistral",
	devin = "provider:devin",
	["devin-acp"] = "provider:devin",
	zcode = "provider:zai",
	["zcode-acp"] = "provider:zai",
	zai = "provider:zai",
	gemini = "provider:gemini",
}
local surface_title_providers = {
	omp = "omp",
	codex = "codex",
	claude = "claude",
	["claude code"] = "claude",
	copilot = "copilot",
	["github copilot"] = "copilot",
	agy = "agy",
	antigravity = "agy",
	vibe = "vibe",
	["mistral vibe"] = "vibe",
	devin = "devin",
	zcode = "zcode",
}
local function resolve_provider_icon(icon, provider)
	local direct = text_value(icon)
	if direct and card_icons[direct] then return direct end
	local key = text_value(provider)
	key = key and string.lower(key) or nil
	return (key and provider_icon_aliases[key]) or direct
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
local function acp_source_from_tokens(tokens, start)
	local session
	local i = start or 1
	while i <= #tokens do
		local word = tokens[i]
		local typed = string.match(word, "^%-%-typed=([%w_.-]+)$")
		if typed then return typed end
		if word == "--typed" then
			local next_word = tokens[i + 1]
			return (next_word and string.match(next_word, "^([%w_][%w_.-]*)")) or session
		end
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
local function normalized_program(token)
	local base = string.lower(string.match(token, "([^/\\]+)$") or token)
	base = string.gsub(base, "%.exe$", "")
	base = string.gsub(base, "%.cmd$", "")
	base = string.gsub(base, "%.bat$", "")
	base = string.gsub(base, "%.com$", "")
	base = string.gsub(base, "%.ps1$", "")
	return base
end
local command_provider
local function command_provider_tokens(tokens, inspect)
	local i = 1
	while i <= #tokens do
		local word = tokens[i]
		if word == "&" or word == "env" or string.match(word, "^[%w_]+=.*$") then
			i += 1
		elseif normalized_program(word) == "tsp-wrap" then
			while i <= #tokens and tokens[i] ~= "--" do i += 1 end
			i += 1
		else
			local prog = normalized_program(word)
			if prog == "pwsh" or prog == "powershell" or prog == "cmd" or prog == "sh" or prog == "bash" or prog == "zsh" then
				local structured = prog == "pwsh" or prog == "powershell" or prog == "cmd"
				local j = i + 1
				if prog == "cmd" then
					while j <= #tokens do
						local opt = string.lower(tokens[j])
						if opt == "/c" then break end
						if string.sub(opt, 1, 1) ~= "/" then j = nil; break end
						j += 1
					end
				elseif prog == "pwsh" or prog == "powershell" then
					while j <= #tokens do
						local opt = string.lower(tokens[j])
						if opt == "-command" or opt == "-c" then break end
						if opt == "-file" or opt == "-f" or opt == "-encodedcommand" or opt == "-e" or opt == "-ec" then j = nil; break end
						j += 1
					end
				else
					while j <= #tokens do
						local arg = tokens[j]
						if arg == "--" then j = nil; break end
						local first = string.sub(arg, 1, 1)
						if first == "-" or first == "+" then
							local opt = string.lower(arg)
							if first == "-" and (string.match(opt, "^%-[%a]*c[%a]*$") or opt == "--command") then break end
							if opt == "-o" or opt == "+o" or opt == "--rcfile" or opt == "--init-file" then j += 1 end
							j += 1
						else
							j = nil
							break
						end
					end
				end
				if not j or j >= #tokens then return nil end
				local nested = {}
				for _, part in ipairs(shell_tokens(tokens[j + 1])) do table.insert(nested, part) end
				if structured then
					for k = j + 2, #tokens do table.insert(nested, tokens[k]) end
				end
				return command_provider_tokens(nested, inspect)
			end
			if prog == "bun" or prog == "node" then
				local found = false
				for j = i + 1, #tokens do
					if normalized_program(tokens[j]) == "tsp-wrap" then
						i = j
						found = true
						break
					end
				end
				if not found then break end
			elseif provider_icon_aliases[prog] then
				if inspect and prog == "omp" then inspect(tokens, i) end
				return prog
			elseif prog == "tern" and tokens[i + 1] == "acp" then
				local source = acp_source_from_tokens(tokens, i + 2)
				if source then return string.lower(source) end
				break
			else
				break
			end
		end
	end
	return nil
end
command_provider = function(command, inspect)
	local raw = text_value(command)
	if not raw then return nil end
	local source = command_provider_tokens(shell_tokens(raw), inspect)
	if source then return source end
	local tail = string.match(raw, "[;&|]+%s*([^;&|]+)$")
	if tail and tail ~= raw then return command_provider(tail, inspect) end
	return nil
end
local function surface_provider(cx, num)
	if not num then return nil end
	local ok, sf = pcall(function() return cx.session:surface(num, {depth = 0, nodes = 1}) end)
	if not ok or type(sf) ~= "table" or type(sf.surface) ~= "table" then return nil end
	local info = sf.surface
	if info.role == "omp.session" and info.id ~= "acp" then return "omp" end
	local title = text_value(info.title)
	if title then
		local clean = string.lower(string.match(title, "^%s*(.-)%s*$") or "")
		if surface_title_providers[clean] then return surface_title_providers[clean] end
	end
	return nil
end
local known_coordinators, pane_sources = {}, {}
local function pane_argv(p)
	if type(p.args) ~= "table" then return nil end
	local program = text_value(p.program) or text_value(p.command)
	if not program then return nil end
	local tokens = {program}
	for _, value in ipairs(p.args) do table.insert(tokens, tostring(value)) end
	return tokens
end
local function agent_lookup(cx)
	local agents
	return function(key)
		if not agents then
			agents = {}
			for _, agent in ipairs(cx.agents:list()) do agents[pane_key(agent.pane)] = agent end
		end
		return agents[key]
	end
end
local function pane_source(cx, key, p, lookup)
	if p.block or (p.kind and p.kind ~= "agent" and p.kind ~= "terminal") then
		pane_sources[key] = nil
		return nil, nil
	end
	local binding = local_binding(key)
	local owner = binding and known_coordinators[binding.id]
	local provider = (binding and text_value(binding.provider)) or (owner and owner.provider)
	local icon = resolve_provider_icon(owner and owner.icon, provider)
	local line = type(p.running) == "table" and text_value(p.running.line) or nil
	local args = type(p.args) == "table" and table.concat(p.args, "\0") or text_value(p.args)
	local command = text_value(p.command)
	local agent_command = type(p.agent) == "table" and text_value(p.agent.command) or text_value(p.agent)
	local cached = pane_sources[key]
	if cached and cached.kind == p.kind and cached.program == p.program and cached.line == line
		and cached.command == command and cached.args == args and cached.agent_command == agent_command
		and cached.provider == provider and cached.icon == icon then
		if not lookup or not cached.needs_agent then return cached.source, cached.resolved end
		local agent = lookup(key)
		if cached.agent == (agent and agent.command) then return cached.source, cached.resolved end
	end
	local argv = pane_argv(p)
	local source = provider or command_provider(line) or command_provider(agent_command)
		or (argv and command_provider_tokens(argv))
		or (type(p.args) ~= "table" and args and command_provider((command or p.program or "") .. " " .. args))
		or command_provider(command) or command_provider(p.program)
	local needs_agent = not source and not icon and p.kind ~= "terminal"
	local agent = needs_agent and (lookup or agent_lookup(cx))(key) or nil
	if not source and not icon then
		source = (agent and command_provider(agent.command)) or surface_provider(cx, tonumber(key))
	end
	local resolved = icon or resolve_provider_icon(nil, source)
	pane_sources[key] = {
		kind = p.kind, program = p.program, line = line, command = command, args = args, agent_command = agent_command,
		provider = provider, icon = icon, needs_agent = needs_agent, agent = agent and agent.command,
		source = source, resolved = resolved,
	}
	return source, resolved
end
local function pane_agent(cx, pane, lookup)
	local key = pane_key(pane)
	lookup = lookup or agent_lookup(cx)
	local agent = lookup(key)
	local p = tonumber(pane) and cx.session:pane(tonumber(pane))
	if not agent and not p then return nil, nil, nil end
	local source = pane_source(cx, key, p or {}, lookup)
	if not agent and not source then return nil, nil, nil end
	return (agent and text_value(agent.cwd)) or (p and text_value(p.cwd)), source, agent and text_value(agent.model)
end
local function capture_transcript(x, cx)
	local b = read_broker()
	if not b then return end
	local function mode_inspect()
		local label
		local function inspect(tokens, index)
			local value_flags = {}
			for flag in string.gmatch("--model --smol --slow --preset --goal --prewalk-into --plan-yolo-into --provider --api-key --system-prompt --system-prompt-template --append-system-prompt --agent-name --profile --cwd --config --add-dir --resume -r --restore --fork --session-dir --session-id --models --tools --thinking --service-tier --hook --extension -e --skills --skill --only-mcp --spinner-interval --max-fps --motion --prepaint --max-time --warn-cost --max-cost --plugin-dir --effort --mode", "%S+") do
				value_flags[flag] = true
			end
			local function boundary(token)
				return token == "--" or token == ";" or token == "&&" or token == "||" or token == "|" or token == "&"
			end
			local plan, approval
			local function apply(value)
				if value == "always-ask" or value == "always-ask-cached" or value == "write" then approval = value
				elseif value == "yolo" then approval = nil end
			end
			local k = index + 1
			while k <= #tokens do
				local arg = tokens[k]
				if boundary(arg) then break end
				if arg == "--plan" then
					plan = true
				elseif arg == "--approval-mode" then
					local value = tokens[k + 1]
					if boundary(value) then break end
					apply(value)
					k += 1
				else
					local value = string.match(arg, "^%-%-approval%-mode=(.*)$")
					if value then
						apply(value)
					elseif value_flags[arg] then
						if boundary(tokens[k + 1]) then break end
						k += 1
					end
				end
				k += 1
			end
			label = plan and "plan" or approval
		end
		return function() return label end, inspect
	end
	local function mode_label_from_command(raw)
		local raw_text = text_value(raw)
		if not raw_text then return nil end
		local label, inspect = mode_inspect()
		command_provider(raw_text, inspect)
		return label()
	end
	local function mode_label_from_tokens(tokens)
		local label, inspect = mode_inspect()
		command_provider_tokens(tokens, inspect)
		return label()
	end
	local lookup = agent_lookup(cx)
	local cwd, source = pane_agent(cx, x.pane, lookup)
	local mode_label
	if source and string.lower(source) == "omp" then
		local p = tonumber(x.pane) and cx.session:pane(tonumber(x.pane))
		local agent = lookup(pane_key(x.pane))
		local candidates = {}
		local function add(value)
			if value then table.insert(candidates, value) end
		end
		if type(p) == "table" then
			add(type(p.running) == "table" and text_value(p.running.line) or nil)
			add(type(p.agent) == "table" and text_value(p.agent.command) or text_value(p.agent))
			local argv = pane_argv(p)
			if argv then table.insert(candidates, argv) end
			local command = text_value(p.command)
			if type(p.args) ~= "table" then
				local args = text_value(p.args)
				if args then add((command or text_value(p.program) or "") .. " " .. args) end
			end
			add(command)
			add(text_value(p.program))
		end
		if type(agent) == "table" then add(text_value(agent.command)) end
		for _, candidate in ipairs(candidates) do
			mode_label = type(candidate) == "table" and mode_label_from_tokens(candidate) or mode_label_from_command(candidate)
			if mode_label then break end
		end
	end
	if x.modeOnly then
		local payload = {request_id = x.requestId}
		if mode_label then payload.mode_label = mode_label end
		broker_request(b, "/api/panes/" .. url_part(pane_key(x.pane)) .. "/transcript", payload)
		return
	end
	local ok, rows = pcall(function() return cx.agents:transcript(tonumber(x.pane) or x.pane, {last = 200}) end)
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
	local payload = {request_id = x.requestId, turns = turns, cwd = cwd, source_agent = source}
	if mode_label then payload.mode_label = mode_label end
	broker_request(b, "/api/panes/" .. url_part(pane_key(x.pane)) .. "/transcript", payload)
end
local handoff_modes = {
	codex = {["full-access"] = "agent-full-access", auto = "agent", ["read-only"] = "read-only", ask = "workspace-write"},
	claude = {["full-access"] = "bypassPermissions", auto = "auto", ["read-only"] = "plan", ask = "default"},
	agy = {["full-access"] = "auto", auto = "auto", ["read-only"] = "plan", ask = "default"},
	copilot = {["full-access"] = "copilot:full-access", auto = "copilot:auto", ["read-only"] = "copilot:ask", ask = "copilot:ask"},
	devin = {["full-access"] = "bypass", ["accept-edits"] = "accept-edits", auto = "smart", ["read-only"] = "plan", ask = "ask"},
	zcode = {["full-access"] = "yolo", ["accept-edits"] = "edit", auto = "guarded", ["read-only"] = "plan", ask = "build"},
}
local omp_approval_modes = {["full-access"] = "yolo", auto = "yolo", ["accept-edits"] = "write", ask = "always-ask", ["read-only"] = "always-ask"}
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
		if text_value(h.mode) then table.insert(parts, arg("--approval-mode=" .. (omp_approval_modes[h.mode] or "always-ask"))) end
		if text_value(h.effort) then table.insert(parts, arg("--thinking=" .. h.effort)) end
	else
		parts = {"tern", "acp", arg(h.agent)}
		if text_value(h.model) then table.insert(parts, "--model"); table.insert(parts, arg(h.model)) end
		if text_value(h.mode) then
			table.insert(parts, "--mode")
			local modes = handoff_modes[string.lower(h.agent)]
			local mode = modes and (modes[h.mode] or modes.ask) or text_value(h.nativeMode) or h.mode
			if string.lower(h.agent) == "claude" and h.mode == "accept-edits"
				and string.lower(text_value(h.sourceAgent) or "") == "omp" then
				mode = "acceptEdits"
			end
			table.insert(parts, arg(mode))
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
function overseer.catalog_efforts(options, model)
	local key = string.lower(string.match(text_value(model) or "", "^%s*(.-)%s*$") or "")
	if key ~= "" then
		for _, rows in ipairs({options.models or {}, options.recent_models or {}}) do
			for _, row in ipairs(rows) do
				local id = text_value(row.id) or text_value(row.model)
				local name = text_value(row.name)
				if (id and string.lower(id) == key) or (name and string.lower(name) == key) then
					if type(row.efforts) == "table" then return row.efforts end
				end
			end
		end
	end
	local fallback = options.efforts
	return type(fallback) == "table" and fallback or {}
end
local function pick_handoff_model(b, input, options, scope, cx, save_defaults)
	local function continue_handoff(next_cx)
		if save_defaults then save_defaults(input, next_cx); return end
		next_cx:prompt({placeholder = "Optional next step (Enter to continue where you left off)", action = "handoff"}):next(function(step, _, step_cx)
			if step == nil or not focus_unchanged(scope, step_cx) then return end
			input.next_step = text_value(step)
			broker_request(b, "/api/handoff", input, function(result, result_cx)
				local receipt = handoff_response(result, result_cx)
				if not receipt then return end
				if receipt.launched then result_cx:toast("success", "Handed off to " .. input.agent)
				else result_cx:toast("error", "Handoff saved", "The target agent tab could not be opened") end
			end, handoff_headers(scope))
		end)
	end
	local function pick_effort(model, model_cx)
		input.model = text_value(model)
		local choices = overseer.catalog_efforts(options, model)
		if #choices == 0 then
			input.effort = nil
			continue_handoff(model_cx)
			return
		end
		local efforts = {{label = "Default"}}
		for _, effort in ipairs(choices) do table.insert(efforts, {label = effort, value = effort}) end
		model_cx:pick({items = efforts, placeholder = "Reasoning effort"}):next(function(choice, _, effort_cx)
			if not choice or not effort_cx then return end
			input.effort = choice.value
			continue_handoff(effort_cx)
		end)
	end
	local models = {{label = "Default", detail = "Agent's configured model"}}
	if save_defaults then
		for _, model in ipairs(options.models or {}) do
			table.insert(models, {label = model.name or model.id, detail = model.id, value = model.id})
		end
	end
	for _, row in ipairs(not save_defaults and options.recent_models or {}) do
		local name = text_value(row.name)
		local label = name and name ~= row.model and (name .. " · " .. row.model) or row.model
		table.insert(models, {label = label, detail = row.effort, value = row.model})
	end
	if not save_defaults then table.insert(models, {label = "Custom model ID…", custom = true}) end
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
function overseer.pick_defaults(cx, scope, b)
	if not focus_unchanged(scope, cx) then return end
	local function save(input, save_cx)
		if not focus_unchanged(scope, save_cx) then return end
		broker_request(b, "/api/worker-defaults", input, function(result, next_cx)
			if not focus_unchanged(scope, next_cx) then return end
			local data, err = broker_result(result)
			if data then next_cx:toast("success", "Worker defaults updated for this broker session")
			else next_cx:toast("error", "Cannot update worker defaults", err) end
		end, handoff_headers(scope))
	end
	handoff_options(b, scope, nil, function(result, fetch_cx)
		if not focus_unchanged(scope, fetch_cx) then return end
		local options, err = broker_result(result)
		if not options then fetch_cx:toast("error", "Cannot load agents", err); return end
		local items = {{label = "Reset defaults"}}
		for _, agent in ipairs(options.agents or {}) do
			if agent.ready and agent.source ~= "native" then table.insert(items, {label = agent.name, value = agent.id, icon = agent.icon}) end
		end
		fetch_cx:pick({items = items, placeholder = "Default worker agent"}):next(function(choice, _, next_cx)
			if not choice or not focus_unchanged(scope, next_cx) then return end
			local input = {pane = scope.pane, window_key = scope.windowKey, agent = choice.value}
			if not input.agent then save(input, next_cx); return end
			local path = "/api/handoff/options?defaults=1&agent=" .. url_part(input.agent) .. "&window_key=" .. url_part(scope.windowKey)
			broker_request(b, path, nil, function(response, model_cx)
				if not focus_unchanged(scope, model_cx) then return end
				local catalog, problem = broker_result(response)
				if not catalog then model_cx:toast("error", "Cannot load models", problem); return end
				pick_handoff_model(b, input, catalog, scope, model_cx, save)
			end, handoff_headers(scope))
		end)
	end)
end
tern.command({id = "handoff_session", title = "Orchestration: Handoff Session to Agent…", icon = "forward",
	description = "Continue the focused chat with another agent or recover previous worker history.", run = function(cx)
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
	local excluded = prefs.get("TERN_ORCH_NO_WRAP_AGENTS") or ""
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
	if placement == "auto" then return false end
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
		placement = setting_string(cx, "new_splits") or "auto"
	end
	return open_wrapped_omp(cx, placement)
end)
tern.override("new_tab", function(cx)
	if setting_string(cx, "new_blocks") ~= "agent" or not default_omp_agent(cx) then return false end
	return open_wrapped_omp(cx, "new_tab")
end)
local panel_kind = "tern-orchestration.workers"
overseer.kind = "tern-orchestration.overseer"
local panel_target, focused_panel
local last_focused_pane = ""
local function remember_target(cx)
	local pane = cx.session:focused()
	last_focused_pane = pane_key(pane)
	local info = pane and cx.session:pane(pane)
	focused_panel = info and info.block == panel_kind and pane_key(pane) or nil
	if info and not focused_panel and info.block ~= overseer.kind and cx.hosts:current().kind == "local" then panel_target = last_focused_pane end
	return pane, info
end
local function local_host_panes(cx)
	for _, host in ipairs(cx.hosts:list()) do
		if host.kind == "local" then return host.panes end
	end
	return {}
end
local function local_panels(cx)
	local panels, owned = {}, nil
	for _, pane in ipairs(cx.session:panes()) do
		if pane.block == panel_kind then
			owned = owned or local_host_panes(cx)
			if table.find(owned, pane.pane) then table.insert(panels, pane.pane) end
		end
	end
	return panels
end
local function open_panel(cx)
	if cx.hosts:current().kind ~= "local" then
		local ok = pcall(function() cx.hosts:switch("local") end)
		if not ok or cx.hosts:current().kind ~= "local" then
			cx:toast("error", "Could not switch to the local host for Workers")
			return
		end
	end
	remember_target(cx)
	local existing = local_panels(cx)[1]
	if existing then cx.layout:focus(existing); return end
	if not cx.layout:new_tab({block = panel_kind}) then
		cx:toast("info", "Enable Tern Orchestration on the local host to open Workers")
	end
end
tern.command({id = "open_panel", title = "Open Workers panel", icon = "mark",
	description = "View live workers, answer requests and review recent results on the local host.", run = open_panel})
local function worker_scope(cx)
	local scope = focus_scope(cx)
	local pane = cx.session:focused()
	local info = pane and cx.session:pane(pane)
	if info and info.block == panel_kind then
		scope.panel = scope.pane
		scope.binding = local_binding(panel_target)
		if scope.binding then scope.pane = panel_target end
	end
	return scope
end
local function empty_widget()
	return {
		attached = {}, detached = {}, recent = {}, groups = {}, entries = {}, active = 0, interrupted = 0,
		waiting = {}, recoveries = {}, unattended = {}, attached_count = 0, detached_count = 0,
	}
end
local widget = empty_widget()
local activity_samples = {}
local widget_tab = "live"
local widget_page = 1
local widget_detail
local page_size = 24
local function action(id, label)
	return {id = id, label = label}
end
local function legacy_key(pane, key)
	return "legacy:" .. #key .. ":" .. key .. pane
end
local function concise(text, limit)
	local clean = string.match(string.gsub(text, "%s+", " "), "^%s*(.-)%s*$")
	local cut = utf8.offset(clean, limit + 1)
	if not cut or cut > #clean then return clean end
	return string.sub(clean, 1, utf8.offset(clean, limit) - 1) .. "…"
end
local function project(cwd)
	return string.match(cwd or "", "([^/\\]+)[/\\]*$")
end
local effort_suffixes = {
	low = true, medium = true, high = true, xhigh = true,
	max = true, minimal = true, auto = true, off = true,
}
local model_acronyms = {gpt = true, swe = true, glm = true}
local function format_model_label(model, effort)
	local raw = text_value(model)
	if not raw then return nil end
	raw = string.match(raw, "([^/\\]+)$") or raw
	raw = string.match(raw, "^%s*(.-)%s*$")
	if raw == "" then return nil end
	local extra = text_value(effort)
	extra = extra and string.lower(extra) or nil
	while true do
		local head, tail = string.match(raw, "^(.-)[-_%s]+([%w]+)$")
		if not head then break end
		head = string.match(head, "^%s*(.-)%s*$")
		if head == "" then break end
		local lower = string.lower(tail)
		if not effort_suffixes[lower] and lower ~= extra then break end
		raw = head
	end
	while true do
		local next_raw = string.gsub(raw, "(%d)[-_](%d)", "%1.%2")
		if next_raw == raw then break end
		raw = next_raw
	end
	raw = string.gsub(raw, "[-_%s]+", " ")
	raw = string.match(raw, "^%s*(.-)%s*$")
	local words = {}
	for word in string.gmatch(raw, "%S+") do
		local first, rest = string.match(word, "^(%a)(.*)$")
		if first then
			local lower = string.lower(word)
			if model_acronyms[lower] then
				word = string.upper(word)
			else
				word = string.upper(first) .. rest
			end
		end
		table.insert(words, word)
	end
	local out = {}
	for i, word in ipairs(words) do
		if i > 1 then
			local prev = words[i - 1]
			local sep = (model_acronyms[string.lower(prev)] and string.match(word, "^%d")) and "-" or " "
			table.insert(out, sep)
		end
		table.insert(out, word)
	end
	local formatted = table.concat(out)
	return formatted ~= "" and formatted or nil
end
local function short_model(w)
	local model = text_value(w.modelLabel) or format_model_label(w.model, w.effort) or text_value(w.agent) or "Worker"
	return concise(model, 20)
end
local function row_id(value)
	if #value > 64 or string.find(value, "[^%w:_%-]") then return tern.sha256(value) end
	return value
end
local status_names = {running = "Running", queued = "Queued", done = "Done", failed = "Failed", stopped = "Stopped"}
local status_colors = {
	Running = "var(--live-ink, var(--live))",
	Queued = "var(--t3)",
	Waiting = "var(--warn-ink)",
	Interrupted = "var(--warn-ink)",
	Done = "var(--ok-ink)",
	Failed = "var(--bad-ink)",
	Stopped = "var(--t3)",
}
local model_icon_words = {
	claude = "provider:anthropic", anthropic = "provider:anthropic", opus = "provider:anthropic",
	sonnet = "provider:anthropic", haiku = "provider:anthropic", fable = "provider:anthropic",
	gemini = "provider:gemini", gemma = "provider:gemini", google = "provider:gemini",
	gpt = "provider:openai", openai = "provider:openai", codex = "provider:openai",
	chatgpt = "provider:openai", o1 = "provider:openai", o3 = "provider:openai", o4 = "provider:openai",
	astra = "provider:openai", sol = "provider:openai",
	glm = "provider:zai", zai = "provider:zai", zhipu = "provider:zai",
	deepseek = "provider:deepseek", grok = "provider:xai", xai = "provider:xai",
	qwen = "provider:qwen-portal", qwq = "provider:qwen-portal", minimax = "provider:minimax",
	kimi = "provider:kimi-code", moonshot = "provider:kimi-code",
	llama = "provider:meta", meta = "provider:meta",
	mistral = "provider:mistral", mixtral = "provider:mistral", codestral = "provider:mistral",
	devstral = "provider:mistral", pixtral = "provider:mistral",
	command = "provider:cohere", cohere = "provider:cohere",
	devin = "provider:devin", swe = "provider:devin", cognition = "provider:devin",
}
local function resolve_model_icon(icon, model)
	local direct = text_value(icon)
	if direct and card_icons[direct] then return direct end
	local raw = text_value(model)
	if not raw then return nil end
	raw = string.gsub(raw, "^[Gg][Ii][Tt][Hh][Uu][Bb]%-[Cc][Oo][Pp][Ii][Ll][Oo][Tt]/", "")
	if string.match(string.lower(raw), "^account:zai%-") then return "provider:zai" end
	local prefix = string.match(raw, "^([^/]+)/")
	if prefix and model_icon_words[string.lower(prefix)] then return model_icon_words[string.lower(prefix)] end
	for word in string.gmatch(string.lower(raw), "[a-z0-9]+") do
		local found = model_icon_words[word] or model_icon_words[string.gsub(word, "%d+$", "")]
		if found then return found end
	end
	return nil
end
local function css_escape(text)
	return (string.gsub(text, '[\\"\r\n]', function(ch) return "\\" .. ch end))
end
local function widget_pages()
	if widget_tab == "recent" then return 1 end
	return math.max(1, math.ceil((#widget.attached + #widget.detached) / page_size))
end
local function sample_activity(view)
	local last = activity_samples[#activity_samples]
	local count = view.active + view.interrupted
	if last and view.received - last.at < 3000 and last.count == count and last.active == view.active
		and last.warn == view.warn and last.done == #view.recent then return end
	if #activity_samples == 20 then table.remove(activity_samples, 1) end
	table.insert(activity_samples, {
		at = view.received, count = count, active = view.active, warn = view.warn, done = #view.recent,
	})
end
local function activity_peak()
	local peak = widget.active + widget.interrupted
	for _, sample in ipairs(activity_samples) do peak = math.max(peak, sample.count) end
	return peak
end
local function worker_meter(w)
	for _, text in ipairs({w.doing or "", w.summary or ""}) do
		local padded = " " .. text
		for a, b, tail in string.gmatch(padded, "[^%d.%-/](%d+)%s*/%s*(%d+)([./]?%d?)") do
			local current, total = tonumber(a), tonumber(b)
			if #tail <= 1 and total > 0 and current <= total then return current / total end
		end
		for percent in string.gmatch(padded, "[^%d%.%-](%d+)%%") do
			local value = tonumber(percent)
			if value <= 100 then return value / 100 end
		end
	end
	return nil
end
local sync_widget_card_css
local function refresh_widget_ui()
	if sync_widget_card_css then sync_widget_card_css(last_focused_pane) end
	tern.chrome.refresh()
end
local function remember_coordinator(owner)
	if not owner or not text_value(owner.id) then return end
	local provider = text_value(owner.provider)
	local icon = resolve_provider_icon(owner.icon, provider)
	local cwd = text_value(owner.cwd)
	local model = text_value(owner.model)
	local model_label = text_value(owner.modelLabel) or format_model_label(model)
	local model_icon = resolve_model_icon(owner.modelIcon, model)
	if provider or icon or cwd or model or model_label or model_icon then
		local prev = known_coordinators[owner.id]
		known_coordinators[owner.id] = {
			provider = provider or (prev and prev.provider),
			icon = icon or (prev and prev.icon),
			cwd = cwd or (prev and prev.cwd),
			model = model or (prev and prev.model),
			model_label = model_label or (prev and prev.model_label),
			model_icon = model_icon or (prev and prev.model_icon),
		}
	end
end
local function set_widget(x, cx, lookup)
	local view = empty_widget()
	view.received = tern.now()
	local groups, owners = {}, {}
	local function worker_row(w, history)
		local owner = owners[w.coordinatorId]
		if history and not owner and w.coordinatorId then owner = {id = w.coordinatorId, generation = w.generation} end
		local id = (history and "h:" or w.interrupted and "r:" or "w:") .. w.id
		if owner then id ..= ":" .. tostring(owner.generation) end
		id = row_id(id)
		local status = w.interrupted and "Interrupted" or w.waiting and "Waiting" or status_names[w.status]
		local name = text_value(w.name) or w.agent
		if name == w.id then name = w.agent end
		local harness_icon = resolve_provider_icon(w.icon, w.agent)
		local model_icon = resolve_model_icon(w.modelIcon, w.model)
		local model_short = short_model(w)
		local has_model_icon = model_icon ~= nil and card_icons[model_icon] ~= nil
		local row = {
			id = id,
			label = concise(name, 22),
			text = model_short,
		}
		if not history and not w.interrupted then
			row.meter = worker_meter(w)
			if row.meter then row.tone = w.waiting and "warn" or w.status == "failed" and "error" or w.status == "running" and "live" or "accent" end
		end
		local entry = {
			row = row, worker = w, owner = owner, name = name, interrupted = w.interrupted,
			history = history, status = status, harness_icon = harness_icon,
			model_icon = has_model_icon and model_icon or nil,
		}
		view.entries[id] = entry
		return entry
	end
	local function add_group(key, owner, pane, key_window)
		local group = view.groups[key]
		if group then return group end
		group = {key = key, workers = {}, active = 0, pane = pane, windowKey = key_window, owner = owner}
		view.groups[key] = group
		table.insert(groups, group)
		return group
	end
	for _, owner in ipairs(x.coordinators or {}) do
		owners[owner.id] = owner
		remember_coordinator(owner)
		local detached = owner.state ~= "attached"
		if owner.activeCount > 0 or owner.interruptedCount > 0 or (detached and owner.unreadCount > 0) then
			add_group(owner.id, owner, owner.pane, owner.windowKey)
			if detached or owner.waitingCount > 0 then view.warn = true end
		end
	end
	if type(x.attached) == "table" then
		for _, owner in ipairs(x.attached) do
			remember_coordinator(owner)
			local existing = owners[owner.id]
			if not existing then
				owners[owner.id] = owner
				add_group(owner.id, owner, owner.pane, owner.windowKey)
			else
				if not text_value(existing.model) and text_value(owner.model) then existing.model = owner.model end
				if not text_value(existing.modelLabel) and text_value(owner.modelLabel) then existing.modelLabel = owner.modelLabel end
				if not text_value(existing.modelIcon) and text_value(owner.modelIcon) then existing.modelIcon = owner.modelIcon end
				if not view.groups[owner.id] then
					add_group(owner.id, existing, existing.pane or owner.pane, existing.windowKey or owner.windowKey)
				end
			end
		end
	else
		for _, b in ipairs(x.bindings or {}) do
			if not b.readOnly then
				local existing = owners[b.id]
				if not existing then
					local cached = known_coordinators[b.id]
					local same_win = b.windowKey == window_key
					local p = cx and same_win and cx.session:pane(tonumber(b.pane)) or nil
					local agent_cwd, detected, detected_model
					if cx and same_win then agent_cwd, detected, detected_model = pane_agent(cx, b.pane, lookup) end
					local provider = text_value(b.provider) or detected or (cached and cached.provider)
					local icon = resolve_provider_icon(cached and cached.icon, provider)
					local cwd = text_value(b.cwd) or agent_cwd or (p and text_value(p.cwd)) or (cached and cached.cwd)
					local model = text_value(b.model) or detected_model or (cached and cached.model)
					local owner = {
						id = b.id, pane = b.pane, windowKey = b.windowKey, generation = b.generation,
						state = "attached", cwd = cwd, provider = provider, icon = icon, model = model,
						activeCount = 0, waitingCount = 0, interruptedCount = 0, unreadCount = 0,
					}
					owners[owner.id] = owner
					remember_coordinator(owner)
					add_group(owner.id, owner, owner.pane, owner.windowKey)
				else
					if not text_value(existing.model) and text_value(b.model) then existing.model = b.model end
					if not view.groups[b.id] then
						add_group(b.id, existing, existing.pane or b.pane, existing.windowKey or b.windowKey)
					end
				end
			end
		end
	end
	local function add_worker(w)
		local group = view.groups[w.coordinatorId]
		if not group then
			local pane, key = pane_key(w.pane), w.windowKey or window_key
			group = add_group(w.coordinatorId or legacy_key(pane, key), owners[w.coordinatorId], pane, key)
		end
		local entry = worker_row(w, false)
		table.insert(group.workers, entry)
		if w.waiting then table.insert(view.waiting, entry)
		elseif w.interrupted then table.insert(view.recoveries, entry) end
		if w.interrupted then
			view.interrupted += 1
		else
			view.active += 1
			group.active += 1
		end
		if w.waiting or w.interrupted then view.warn = true end
	end
	for _, w in ipairs(x.workers or {}) do
		if w.status == "running" or w.status == "queued" then add_worker(w) end
	end
	for _, w in ipairs(x.recoverable or {}) do add_worker(w) end
	for _, w in ipairs(x.recent or {}) do table.insert(view.recent, worker_row(w, true)) end
	for _, group in ipairs(groups) do
		local owner = group.owner
		local detached = owner and owner.state ~= "attached"
		local id = row_id(owner and ("c:" .. owner.id .. ":" .. tostring(owner.generation)) or group.key)
		local first = group.workers[1]
		local folder = project(owner and owner.cwd) or project(first and first.worker.cwd)
		local provider = (owner and text_value(owner.provider)) or (not owner and first and text_value(first.worker.agent)) or nil
		local icon = resolve_provider_icon(owner and owner.icon, provider)
		local has_icon = icon ~= nil and card_icons[icon] ~= nil
		local label = folder and ((has_icon or not provider) and concise(folder, 28) or (concise(folder, 24) .. " · " .. concise(provider, 14))) or concise(provider or "Coordinator", 24)
		local raw_model = owner and text_value(owner.model) or nil
		if not raw_model and not detached and cx and group.windowKey == window_key and group.pane then
			local agent = lookup(pane_key(group.pane))
			raw_model = agent and text_value(agent.model)
		end
		local cached = owner and known_coordinators[owner.id] or nil
		local model_label = (owner and text_value(owner.modelLabel)) or format_model_label(raw_model) or (cached and cached.model_label)
		local model_icon = resolve_model_icon(owner and owner.modelIcon, raw_model or model_label) or (cached and cached.model_icon)
		if model_icon and not card_icons[model_icon] then model_icon = nil end
		local state = detached and "Detached" or ""
		if detached and owner.unreadCount > 0 then state ..= " · " .. tostring(owner.unreadCount) .. " unread" end
		group.row = {id = id, label = label, text = state, tone = detached and "warn" or "muted"}
		group.state = state
		group.icon = icon
		group.provider = provider
		group.model_label = model_label and concise(model_label, 20) or nil
		group.model_icon = model_icon
		group.detached = detached
		if detached then
			view.detached_count += 1
			if owner.unreadCount > 0 or #group.workers == 0 then table.insert(view.unattended, group) end
		else
			view.attached_count += 1
		end
		view.entries[id] = group
		local section = detached and view.detached or view.attached
		group.first = #section + 1
		table.insert(section, group)
		for _, entry in ipairs(group.workers) do
			entry.group = group
			table.insert(section, entry)
		end
		group.last = #section
	end
	for id in pairs(known_coordinators) do
		if not owners[id] then known_coordinators[id] = nil end
	end
	sample_activity(view)
	widget = view
	widget_page = math.min(widget_page, widget_pages())
	if widget_detail and not view.entries[widget_detail.id] then widget_detail = nil end
	if cx then remember_target(cx) end
	refresh_widget_ui()
end
local function entry_actions(entry, binding)
	local owner, worker = entry.owner, entry.worker
	local viewer = owner and binding and binding.readOnly and binding.id == owner.id
	if worker then
		if worker.native then return {action("go", "Go to")} end
		local actions = {action("inspect", entry.interrupted and "Inspect" or "Open")}
		if entry.history then return actions end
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
		if owner.resumable then
			table.insert(actions, action("resume", "Resume"))
			if owner.provider ~= "omp" then table.insert(actions, action("lineage", "Related forks")) end
		end
		if viewer then
			table.insert(actions, action("takeover", "Take over"))
		elseif binding and not binding.readOnly and binding.id ~= owner.id then
			table.insert(actions, action("attach", "Attach"))
		end
		if not viewer and owner.unreadCount > 0 then
			table.insert(actions, action("dismiss", "Clear unread"))
		end
	else
		if entry.pane then table.insert(actions, action("go", "Go to")) end
		if viewer then table.insert(actions, action("takeover", "Take over")) end
	end
	return actions
end
local function panel_link()
	return {id = "panel", text = "", actions = {action("open_panel", "Open Workers panel")}}
end
local function format_duration(ms)
	local seconds = math.floor(((ms or 0) + 500) / 1000)
	if seconds < 60 then return tostring(seconds) .. "s" end
	if seconds < 3600 then return string.format("%dm %02ds", math.floor(seconds / 60), seconds % 60) end
	return string.format("%dh %02dm", math.floor(seconds / 3600), math.floor(seconds / 60) % 60)
end
local function card_actions(entry, binding)
	if entry.history then return {action("details", "Details")} end
	local actions = entry_actions(entry, binding)
	if entry.worker and not entry.worker.native and not entry.interrupted then
		local go = action("inspect", "Go to")
		if entry.worker.waiting then return {action("review", "Review"), go} end
		return {go}
	end
	if #actions > 2 and entry.interrupted then table.remove(actions, 1) end
	while #actions > 2 do table.remove(actions) end
	return actions
end
local function widget_card_layout(focused, include_all_attached)
	if not window_key then return {}, {} end
	if widget_detail and focused == widget_detail.pane then
		local meta = {}
		for i, row in ipairs(widget_detail.rows) do
			meta[i] = {kind = row.id == "panel" and "panel" or "other"}
		end
		return widget_detail.rows, meta
	end
	local binding = local_binding(focused == focused_panel and panel_target or focused)
	local group = widget.groups[binding and binding.id or legacy_key(focused, window_key)]
	if group and group.detached then group = nil end
	local rows, meta = {}, {}
	local page = math.min(widget_page, widget_pages())
	local skip, left = (page - 1) * page_size, page_size
	if include_all_attached then left = math.max(left, #widget.attached) end
	local function push(row, info)
		table.insert(rows, row)
		table.insert(meta, info or {kind = "other"})
	end
	local function tab(id, name, count)
		local label = count > 0 and (name .. " (" .. tostring(count) .. ")") or name
		return {id = id, label = label, selected = widget_tab == id}
	end
	push({id = "tabs", tabs = true, actions = {
		tab("live", "Live", widget.active),
		tab("recent", "Recent", #widget.recent),
	}}, {kind = "tabs"})
	local function append(entry)
		local row = table.clone(entry.row)
		local actions = card_actions(entry, binding)
		if #actions > 0 then row.actions = actions else row.actions = nil end
		if entry.worker then
			push(row, {
				kind = "worker",
				harness_icon = entry.harness_icon,
				model_label = row.text,
				model_icon = entry.model_icon,
				status = entry.status,
			})
		else
			local state_text = entry.detached and (entry.state or "Detached") or ""
			local state_tone = entry.detached and "warn" or "muted"
			if entry == group then
				state_text = binding and binding.readOnly and "Viewing" or "Current"
				state_tone = "accent"
			end
			if entry.model_label then
				row.text = entry.model_label
				row.tone = entry == group and (binding and binding.readOnly and "muted" or "accent") or nil
			else
				row.text = state_text
				row.tone = state_tone
			end
			push(row, {
				kind = "group",
				icon = entry.icon,
				model_label = entry.model_label,
				model_icon = entry.model_icon,
				detached = entry.detached and state_text,
			})
		end
	end
	local heading
	local function section(title, entries, first, last)
		first, last = first or 1, last or #entries
		if left == 0 or last < first then return end
		local count = last - first + 1
		if skip >= count then skip -= count; return end
		if heading ~= title then
			heading = title
			push({heading = true, text = title, tone = title == "Detached" and "warn" or nil}, {kind = "heading"})
		end
		local start = first + skip
		local finish = math.min(last, start + left - 1)
		if widget_tab == "live" and entries[start].group then append(entries[start].group) end
		for i = start, finish do append(entries[i]) end
		skip, left = 0, left - (finish - start + 1)
	end
	if widget_tab == "recent" then
		section("Recent tasks", widget.recent, 1, math.min(8, #widget.recent))
		if #widget.recent == 0 then push({id = "no_recent", label = "No recent tasks", text = "", tone = "muted"}) end
	else
		local attached = widget.attached
		if group then
			section("Current tab", attached, group.first, group.last)
			section("Other sessions", attached, 1, group.first - 1)
			section("Other sessions", attached, group.last + 1, #attached)
		else
			section("Other sessions", attached)
		end
		section("Detached", widget.detached)
		if #attached == 0 and #widget.detached == 0 then
			push({id = "empty", label = "No active agents", text = "", tone = "muted"})
		end
	end
	local pages = widget_pages()
	if pages > 1 then
		local actions = {}
		if page > 1 then table.insert(actions, action("prev", "Previous")) end
		if page < pages then table.insert(actions, action("next", "Next")) end
		push({id = "pages", label = "Page", text = tostring(page) .. " of " .. tostring(pages), actions = actions}, {kind = "other"})
	end
	push(panel_link(), {kind = "panel"})
	for i, info in ipairs(meta) do
		if info.kind == "worker" then
			local prev = meta[i - 1]
			local next_info = meta[i + 1]
			info.tree_first = prev ~= nil and prev.kind == "group"
			info.tree_last = next_info == nil or next_info.kind ~= "worker"
		end
	end
	return rows, meta
end
local function icon_paint_css(spec)
	if spec.mono then
		return string.format(
			'background-color: currentColor; mask: url("%s") center / contain no-repeat; -webkit-mask: url("%s") center / contain no-repeat;',
			spec.file, spec.file
		)
	end
	return string.format('background: url("%s") center / contain no-repeat;', spec.file)
end
local last_worker_card_css
sync_widget_card_css = function(focused)
	if window_key == nil then return end
	local scope = '.kit-popover.wgc[data-widget="tern-orchestration/worker"]'
	local first_page = not widget_detail and widget_page == 1
	local rows, meta = widget_card_layout(first_page and "" or focused, first_page)
	local max_model_chars = 0
	for _, info in ipairs(meta) do
		if info.model_label and #info.model_label > max_model_chars then
			max_model_chars = #info.model_label
		end
	end
	local model_col_px = math.max(82, math.min(138, math.ceil(max_model_chars * 6.0) + 19))
	local normal = scope .. " .wgc-plugin-row:not(.wgc-sh):not(.wgc-plugin-tabrow):not(:has(.wgc-plugin-chart))"
	local rules = {
		scope .. [[ {
	width: 472px;
	max-width: calc(100vw - 32px);
}]],
		normal .. [[ {
	gap: 6px;
	min-height: 26px;
}]],
		normal .. [[ .wgc-acts {
	flex: none;
	min-width: 0;
	display: inline-flex;
	justify-content: flex-end;
}]],
		normal .. '[data-tone="live"] .wgc-plugin-v { color: var(--live-ink, var(--live)); }',
		normal .. '[data-tone="live"] .wgc-plugin-meter { --wgc-fill: var(--live); }',
	}
	local function model_icon_css(icon_key, spec)
		local oversize = icon_key == "provider:gemini"
		local size = oversize and "14px" or "13px"
		local left = oversize and "-0.5px" or "0"
		return string.format(
			'content: ""; position: absolute; left: %s; top: 50%%; transform: translateY(-50%%); width: %s; height: %s; color: var(--t1); %s',
			left, size, size, icon_paint_css(spec)
		)
	end
	for i, info in ipairs(meta) do
		local id = rows[i] and rows[i].id
		local row_sel = id and string.format('%s .wgc-plugin-row[data-id="%s"]', scope, css_escape(id))
			or string.format("%s .wgc-plugin-rows > .wgc-plugin-row:nth-child(%d)", scope, i)
		if info.kind == "group" then
			table.insert(rules, row_sel .. ":nth-child(n+3) { margin-top: 4px; padding-top: 5px; border-top: 1px solid var(--l1); }")
			local icon_spec = info.icon and card_icons[info.icon] or nil
			local model_spec = info.model_icon and card_icons[info.model_icon] or nil
			if info.model_label then
				table.insert(rules, row_sel .. " .wgc-k { display: inline-flex; align-items: center; gap: 6px; flex: 1 1 auto; max-width: none; min-width: 0; color: var(--t1); font-weight: 550; }")
				if icon_spec then
					table.insert(rules, row_sel .. ' .wgc-k::before { content: ""; flex: none; width: 14px; height: 14px; ' .. icon_paint_css(icon_spec) .. " }")
				end
				local function state_label(selector, text, color)
					table.insert(rules, string.format(
						'%s .wgc-k::after { content: "%s"; margin-left: auto; padding-left: 10px; min-width: 58px; text-align: left; flex: none; font: 400 11.5px var(--sans); color: %s; white-space: nowrap; }',
						row_sel .. selector, css_escape(text), color
					))
				end
				if info.detached then
					state_label("", info.detached, "var(--warn-ink)")
				else
					state_label('[data-tone="accent"]', "Current", "var(--accent)")
					state_label('[data-tone="muted"]', "Viewing", "var(--accent)")
				end
				table.insert(rules, string.format("%s .wgc-plugin-v { flex: none; display: block; position: relative; box-sizing: border-box; width: %dpx; padding-left: 18px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left; color: var(--t1); }", row_sel, model_col_px))
				if model_spec then
					table.insert(rules, row_sel .. " .wgc-plugin-v::before { " .. model_icon_css(info.model_icon, model_spec) .. " }")
				end
			elseif icon_spec then
				table.insert(rules, row_sel .. " .wgc-k { display: inline-flex; align-items: center; gap: 6px; color: var(--t1); font-weight: 550; max-width: 65%; }")
				table.insert(rules, row_sel .. ' .wgc-k::before { content: ""; flex: none; width: 14px; height: 14px; ' .. icon_paint_css(icon_spec) .. " }")
			else
				table.insert(rules, row_sel .. " .wgc-k { color: var(--t1); font-weight: 550; }")
			end
		elseif info.kind == "worker" then
			if widget_tab == "live" then
				table.insert(rules, row_sel .. " { position: relative; padding-left: 22px; }")
			end
			local top_off = info.tree_first and "-3px" or "0"
			if widget_tab == "live" and info.tree_last then
				local h_expr = info.tree_first and "16px" or "13px"
				table.insert(rules, string.format(
					'%s::before { content: ""; position: absolute; left: 7px; top: %s; width: 10px; height: %s; border-left: 1px solid var(--l2, var(--l1)); border-bottom: 1px solid var(--l2, var(--l1)); border-bottom-left-radius: 4px; pointer-events: none; box-sizing: border-box; }',
					row_sel, top_off, h_expr
				))
			elseif widget_tab == "live" then
				table.insert(rules, string.format(
					'%s::before { content: ""; position: absolute; left: 7px; top: %s; bottom: 0; width: 1px; background: var(--l2, var(--l1)); pointer-events: none; }',
					row_sel, top_off
				))
				table.insert(rules, row_sel .. '::after { content: ""; position: absolute; left: 7px; top: 13px; width: 10px; height: 1px; background: var(--l2, var(--l1)); pointer-events: none; }')
			end
			local harness_spec = info.harness_icon and card_icons[info.harness_icon] or nil
			local model_spec = info.model_icon and card_icons[info.model_icon] or nil
			table.insert(rules, row_sel .. " .wgc-k { display: inline-flex; align-items: center; gap: 6px; flex: 1 1 auto; max-width: none; min-width: 0; color: var(--t2); }")
			if harness_spec then
				table.insert(rules, row_sel .. ' .wgc-k::before { content: ""; flex: none; width: 14px; height: 14px; color: var(--t2); ' .. icon_paint_css(harness_spec) .. " }")
			end
			local tone_color = status_colors[info.status] or "var(--t2)"
			table.insert(rules, string.format(
				'%s .wgc-k::after { content: "%s"; margin-left: auto; padding-left: 10px; min-width: 58px; text-align: left; flex: none; font: 11.5px var(--sans); color: %s; white-space: nowrap; }',
				row_sel, css_escape(info.status or ""), tone_color
			))
			table.insert(rules, string.format("%s .wgc-plugin-v { flex: none; display: block; position: relative; box-sizing: border-box; width: %dpx; padding-left: 18px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left; color: var(--t1); }", row_sel, model_col_px))
			if model_spec then
				table.insert(rules, row_sel .. " .wgc-plugin-v::before { " .. model_icon_css(info.model_icon, model_spec) .. " }")
			end
		elseif info.kind == "panel" and i > 1 then
			table.insert(rules, row_sel .. " { margin-top: 4px; padding-top: 6px; border-top: 1px solid var(--l1); }")
			table.insert(rules, row_sel .. " .wgc-acts { min-width: auto; margin-left: auto; }")
		end
	end
	local css = table.concat(rules, "\n")
	if css == last_worker_card_css then return end
	tern.css("worker-card", css)
	last_worker_card_css = css
end
local function panel_context(binding)
	return tern.sha256(tern.json.encode({window_key, panel_target or "", binding and binding.generation or 0, focus_epoch}))
end
local function panel_data(cx)
	if not stream_ready then return {offline = true} end
	local age = math.floor(tern.now() - widget.received)
	local binding = local_binding(panel_target)
	local data = {context = panel_context(binding), groups = {}, recent = {}, running = 0, attention = 0, done = 0}
	if binding then
		local current = widget.groups[binding.id]
		local pane = cx.session:pane(tonumber(panel_target))
		local folder = project(text_value(binding.cwd) or (pane and text_value(pane.cwd)))
		local name = (current and current.row.label) or folder or "Coordinator"
		data.target = (binding.readOnly and "Viewing · " or "Controller · ") .. concise(name, 44)
		data.targetIcon = (current and current.icon) or resolve_provider_icon(nil, binding.provider)
		if not data.targetIcon and pane then
			local _, icon = pane_source(cx, panel_target, pane)
			data.targetIcon = icon
		end
	elseif widget.interrupted > 0 or #widget.detached > 0 then
		data.target = "Open from a coordinator to attach or recover workers"
	end
	local function worker_data(entry)
		local w = entry.worker
		local live = not entry.history and not entry.interrupted
		local raw_model = text_value(w.model)
		return {
			id = entry.row.id, name = concise(entry.name, 64),
			agent = w.agent, icon = entry.harness_icon or w.icon, modelIcon = entry.model_icon,
			model = raw_model, modelLabel = text_value(w.modelLabel) or format_model_label(raw_model, w.effort),
			effort = text_value(w.effort),
			project = project(w.cwd), status = entry.status, elapsed = w.elapsedMs + (live and age or 0), tools = w.toolCount,
			detail = (live and w.doing) or w.error or w.summary,
			attention = w.waiting or w.interrupted or (entry.group and entry.group.detached),
			actions = entry_actions(entry, binding),
		}
	end
	for _, entries in ipairs({widget.attached, widget.detached}) do
		for _, entry in ipairs(entries) do
			if not entry.worker and (#entry.workers > 0 or entry.detached) then
				local group = {
					id = entry.row.id, label = entry.row.label, state = entry.state or "",
					icon = entry.icon, provider = entry.provider,
					modelLabel = entry.model_label, modelIcon = entry.model_icon,
					actions = entry_actions(entry, binding), workers = {}, attention = entry.detached,
				}
				for _, worker in ipairs(entry.workers) do
					local item = worker_data(worker)
					if item.status == "Running" then data.running += 1 end
					if item.attention then data.attention += 1; group.attention = true end
					table.insert(group.workers, item)
				end
				if entry.detached and #entry.workers == 0 then data.attention += 1 end
				table.insert(data.groups, group)
			end
		end
	end
	for _, entry in ipairs(widget.recent) do
		local item = worker_data(entry)
		if item.status == "Done" then data.done += 1 end
		table.insert(data.recent, item)
	end
	return data
end
local function refresh_panels(cx)
	if not cx or stopped then return end
	local panels = local_panels(cx)
	if #panels == 0 then return end
	local payload = tern.json.encode(panel_data(cx))
	for _, pane in ipairs(panels) do
		pcall(function()
			cx.session:event(pane, {ev = "action", id = "main", act = "workers_snapshot", value = payload})
		end)
	end
end
local function can_clear_unread(entry, binding)
	return entry.detached and entry.owner.unreadCount > 0
		and not (binding and binding.readOnly and binding.id == entry.owner.id)
end
local function show_details(entry, scope, data, cx)
	local id = entry.row.id
	local rows = {{label = entry.row.label, text = "", tone = "accent"}}
	if entry.history then
		table.insert(rows, {label = entry.status, text = format_duration(entry.worker.elapsedMs)})
	end
	for _, field in ipairs({"task", "summary"}) do
		local value = text_value(data[field])
		if value then table.insert(rows, {label = field == "task" and "Task" or "Summary", text = clip(value)}) end
	end
	if #rows == 1 then table.insert(rows, {text = "No task summary is available."}) end
	if scope.panel then
		local items = {}
		for i = 2, #rows do table.insert(items, {label = rows[i].label or "Worker", detail = rows[i].text}) end
		cx:pick({placeholder = entry.row.label, items = items})
		return
	end
	if can_clear_unread(entry, scope.binding) then
		table.insert(rows, {id = id, text = "", actions = {action("dismiss", "Clear unread")}})
	end
	table.insert(rows, {id = "details", text = "", actions = {action("back", "Back")}})
	table.insert(rows, panel_link())
	widget_detail = {id = id, pane = scope.pane, rows = rows}
	refresh_widget_ui()
end
local function go_to(b, scope, cx, pane, key, owner)
	if not valid_window_key(key) then cx:toast("info", "Coordinator pane is no longer available"); return end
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
local function pick_fork(b, scope, data)
	local path = "/api/sessions/lineage?provider=" .. url_part(data.provider) .. "&sessionId=" .. url_part(data.sessionId)
	broker_request(b, path, nil, function(result, cx)
		if not focus_unchanged(scope, cx) then return end
		local result_data = broker_result(result)
		local items = {}
		for _, edge in ipairs(result_data and result_data.edges or {}) do
			local child = edge.parentSessionId == data.sessionId
			local id = child and edge.childSessionId or edge.parentSessionId
			table.insert(items, {label = (child and "Fork · " or "Parent · ") .. id, sessionId = id})
		end
		if #items == 0 then cx:toast("info", "No known provider forks"); return end
		cx:pick({placeholder = "Resume related session", items = items}):next(function(choice, _, next_cx)
			if choice and focus_unchanged(scope, next_cx) then
				resume_session({sessionId = choice.sessionId, provider = data.provider, cwd = data.cwd}, next_cx)
			end
		end)
	end, nil, 3000)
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
local function worker_action(ev, cx, scope)
	local entry = widget.entries[ev.row]
	if not entry or not focus_unchanged(scope, cx) then return true end
	local allowed = false
	for _, choice in ipairs(entry_actions(entry, scope.binding)) do if choice.id == ev.act then allowed = true; break end end
	if not allowed then return true end
	local b = read_broker()
	if not b then cx:toast("error", "Orchestration broker is unavailable"); return true end
	local owner = entry.owner
	if ev.act == "go" then
		local target = entry.worker or entry
		go_to(b, scope, cx, pane_key(target.pane), target.windowKey, owner)
		return true
	end
	local input = {
		action = ev.act, workerId = entry.worker and entry.worker.id,
		coordinatorId = owner and owner.id, generation = owner and owner.generation,
	}
	if ev.act == "inspect" then
		widget_request(b, scope, input, cx, function(data, next_cx)
			if not focus_unchanged(scope, next_cx) or not widget.entries[ev.row] then return end
			if data.pane and not entry.interrupted then
				go_to(b, scope, next_cx, pane_key(data.pane), data.windowKey or (owner and owner.windowKey) or window_key, owner)
			else
				show_details(widget.entries[ev.row], scope, data, next_cx)
			end
		end)
	elseif ev.act == "review" then
		widget_request(b, scope, input, cx, function(data, next_cx) review_question(b, scope, input, data, next_cx) end)
	elseif ev.act == "resume" or ev.act == "lineage" then
		input.action = "resume"
		widget_request(b, scope, input, cx, function(data, next_cx)
			if not focus_unchanged(scope, next_cx) or not widget.entries[ev.row] then return end
			if ev.act == "lineage" then pick_fork(b, scope, data) else resume_session(data, next_cx) end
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
				refresh_widget_ui()
			end)
		end)
	end
	return true
end
tern.on("widget_action", function(ev, cx)
	if ev.widget ~= "worker" then return false end
	if ev.row == "tabs" then
		if ev.act == "live" or ev.act == "recent" then
			widget_tab, widget_page, widget_detail = ev.act, 1, nil
			refresh_widget_ui()
		end
	elseif ev.act == "details" then
		local entry = widget.entries[ev.row]
		if entry and entry.history then
			local w = entry.worker
			show_details(entry, focus_scope(cx), {task = w.task, summary = w.summary or w.error or w.doing}, cx)
		end
	elseif ev.row == "panel" and ev.act == "open_panel" then
		open_panel(cx)
	elseif ev.row == "pages" and (ev.act == "prev" or ev.act == "next") then
		widget_page = math.clamp(math.min(widget_page, widget_pages()) + (ev.act == "prev" and -1 or 1), 1, widget_pages())
		refresh_widget_ui()
	elseif ev.row == "details" and ev.act == "back" then
		widget_detail = nil
		refresh_widget_ui()
	else
		return worker_action(ev, cx, worker_scope(cx))
	end
	return true
end)
tern.route.link(function(link, cx)
	if link.url == "tern-tern-orchestration:workers/ready" then
		if stream_ready and overseer.local_panel(cx, link.pane) then refresh_panels(cx) end
		return {handled = true}
	end
	local setting = string.match(link.url, "^tern%-tern%-orchestration:settings/([%w_]+)$")
	if setting then
		overseer.settings(setting, link.pane, cx)
		return {handled = true}
	end
	local context, row, act = string.match(link.url, "^tern%-tern%-orchestration:workers/(%x+)/([%w:_%-]+)/(%w+)$")
	if not context then return overseer.route(link, cx) end
	if link.pane and link.pane == cx.session:focused() and table.find(local_panels(cx), link.pane) then
		local scope = worker_scope(cx)
		if scope.panel and context == panel_context(scope.binding) and widget.entries[row] then
			worker_action({row = row, act = act}, cx, scope)
		else
			cx:toast("info", "Workers changed", "Review the refreshed panel and try again.")
			refresh_panels(cx)
		end
	end
	return {handled = true}
end)
local function post_event(kind, ev, b, callback)
	b = b or read_broker()
	if b then broker_request(b, "/window/event", {kind = kind, ev = ev, windowKey = window_key}, callback, nil, 3000) end
end
local function wake_matches(item, binding)
	if binding then
		return binding.windowKey == window_key and not binding.readOnly
			and item.coordinatorId == binding.id and item.generation == binding.generation
			and (item.pane == nil or binding.pane == nil or pane_key(item.pane) == pane_key(binding.pane))
	end
	return item.coordinatorId == nil and item.generation == nil
end
local function wake_key(wake)
	return (wake.coordinatorId or "") .. ":" .. wake.id
end
local function remember_ack(key)
	sent_wakes[key] = nil
	if acknowledged_wakes[key] then return end
	local oldest = ack_order[ack_cursor]
	if oldest then acknowledged_wakes[oldest] = nil end
	ack_order[ack_cursor] = key
	ack_cursor = ack_cursor % ack_limit + 1
	acknowledged_wakes[key] = true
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
	local queued = queued_wakes[pane]
	if queued then
		for _, item in ipairs(q) do
			if queued.keys[wake_key(item)] and wake_matches(item, queued.binding) then return end
		end
		queued_wakes[pane] = nil
	end
end
local schedule_recheck
local function pane_alive(info)
	return info and info.alive ~= false and not info.exited and not info.error and (info.state or info.status) ~= "exited"
end
local function wake_agent(pane, cx)
	for _, agent in ipairs(cx.agents:list()) do
		if pane_key(agent.pane) == pane then
			if not pane_alive(agent) or not pane_alive(cx.session:pane(agent.pane)) then return nil, "exited" end
			local state = agent.state or agent.status
			return agent.pane, state, agent.delivery_error, agent
		end
	end
end
local function agent_identity(agent)
	if not agent then return nil end
	local pid = agent.pid
	if type(pid) == "number" then pid = tostring(pid)
	elseif type(pid) ~= "string" or pid == "" then pid = nil end
	return {pane = pane_key(agent.pane), session_file = text_value(agent.omp_session_file), command = text_value(agent.command), pid = pid}
end
local function same_identity(a, b)
	if not a or not b or a.pane ~= b.pane then return false end
	for _, field in ipairs({"session_file", "command", "pid"}) do
		if a[field] ~= nil or b[field] ~= nil then
			if a[field] ~= b[field] then return false end
		end
	end
	return true
end
local function identified(identity)
	return identity ~= nil and (identity.session_file ~= nil or identity.command ~= nil or identity.pid ~= nil)
end
local function fail_queued(pane, queued)
	if not queued then return end
	queued_wakes[pane], inflight_until[pane] = nil, nil
	local binding = queued.binding
	local generation = binding and binding.generation
	local meta = queued.meta or {}
	for key in pairs(queued.keys or {}) do
		sent_wakes[key] = nil
		local info = meta[key]
		local item_generation = generation
		if info and info.generation ~= nil then item_generation = info.generation end
		failed_wakes[key] = {
			binding = binding, generation = item_generation, pane = pane, identity = queued.identity,
			id = info and info.id, coordinatorId = info and info.coordinatorId,
		}
	end
	for _, item in ipairs(pending_wakes[pane] or {}) do
		local key = wake_key(item)
		local failed = queued.keys and queued.keys[key] and failed_wakes[key]
		if failed then
			failed.id, failed.coordinatorId, failed.generation = item.id, item.coordinatorId, item.generation
		end
	end
end
local function observe_queued(pane, state, finished, delivery_error, agent)
	local queued = queued_wakes[pane]
	if delivery_error then
		fail_queued(pane, queued)
		return
	end
	if not queued then return end
	if state == "exited" or not same_binding(queued.binding, bindings[pane]) then
		queued_wakes[pane], inflight_until[pane] = nil, nil
		return
	end
	if not state then return end
	if not finished then
		if queued.legacy_until then
			if state ~= "working" and tern.now() < queued.legacy_until then return end
		elseif state ~= "idle" then
			-- Tern reports working even while it still holds an undispatched prompt.
			return
		end
	end
	if not same_identity(queued.identity, agent_identity(agent)) then
		fail_queued(pane, queued)
		return
	end
	queued_wakes[pane] = nil
	for _, item in ipairs(pending_wakes[pane] or {}) do
		local key = wake_key(item)
		if queued.keys[key] and wake_matches(item, queued.binding) then
			item.sent = true
			sent_wakes[key] = true
		end
	end
end
local function failed_retryable(pane, item, binding, state, delivery_error, agent)
	local key = wake_key(item)
	local failed = failed_wakes[key]
	if not failed then return true end
	if item.generation ~= failed.generation then
		failed_wakes[key] = nil
		return true
	end
	if delivery_error or state ~= "idle" or queued_wakes[pane] then return false end
	if failed.pane ~= pane then return false end
	if failed.binding or binding then
		if not same_binding(failed.binding, binding) then return false end
	elseif not identified(failed.identity) then
		return false
	end
	return same_identity(failed.identity, agent_identity(agent))
end
local function wake_ready(pane, state, delivery_error, binding)
	if tern.now() < (inflight_until[pane] or 0) or queued_wakes[pane] then return false end
	if state == "idle" then return true end
	return state == "waiting_input" and delivery_error ~= nil and binding ~= nil
end
local function submit_wake(cx, pane, text)
	local agent, live, delivery_error, row = wake_agent(pane, cx)
	if not wake_ready(pane, live, delivery_error, bindings[pane]) then return end
	local identity = agent_identity(row)
	inflight_until[pane] = tern.now() + 1000
	if type(cx.agents.try_ask) == "function" then
		local result = cx.agents:try_ask(agent, text)
		return type(result) == "table" and result.status, identity
	end
	-- Older Tern returns no value on success and exposes pending prompts as working.
	local result = cx.agents:ask(agent, text)
	if result == nil then
		local _, after = wake_agent(pane, cx)
		return after == "working" and "accepted" or "legacy", identity
	end
	return result == true and "accepted", identity
end
local function needs_recheck(pane)
	if queued_wakes[pane] then return true end
	for _, item in ipairs(pending_wakes[pane] or {}) do
		if not failed_wakes[wake_key(item)] then return true end
	end
	return false
end
local function try_flush(pane, cx)
	local q = pending_wakes[pane]
	if stopped or not stream_ready or not cx or not q or validating[pane] then return end
	local binding = bindings[pane]
	local _, state, delivery_error, row = wake_agent(pane, cx)
	observe_queued(pane, state, nil, delivery_error, row)
	local ready = wake_ready(pane, state, delivery_error, binding)
	local batch, waiting, fresh_waiting, retry_waiting = {}, false, false, false
	for _, item in ipairs(q) do
		if wake_matches(item, binding) then
			local key = wake_key(item)
			item.sent = item.sent or sent_wakes[key] or acknowledged_wakes[key]
			local failed = failed_wakes[key] ~= nil
			local allowed
			if item.sent then allowed = true
			elseif failed then
				local retryable = failed_retryable(pane, item, binding, state, delivery_error, row)
				allowed = ready and retryable
				if retryable and not allowed then retry_waiting = true end
			else allowed = ready end
			if allowed then batch[item] = true
			else
				waiting = true
				if not failed then fresh_waiting = true end
			end
		end
	end
	if not next(batch) then
		if waiting and state ~= "exited" then
			if delivery_error then
				if fresh_waiting and (state == "idle" or (state == "waiting_input" and binding ~= nil)) then schedule_recheck(pane, 1500) end
			elseif state == "idle" and retry_waiting then
				schedule_recheck(pane, 1500)
			elseif state ~= "waiting_input" and needs_recheck(pane) then
				schedule_recheck(pane, 1500)
			end
		end
		return
	end
	local b = read_broker()
	if not b then schedule_recheck(pane, 1500); return end
	validating[pane] = batch
	local blocked = delivery_error ~= nil
	local function finish(discard)
		if validating[pane] ~= batch then return end
		validating[pane] = nil
		if discard then prune_wakes(pane, function(item) return batch[item] end) end
		if pending_wakes[pane] and not blocked and needs_recheck(pane) then schedule_recheck(pane, 1500) end
	end
	local function deliver(next_cx)
		if validating[pane] ~= batch then return end
		if stopped or not stream_ready or not next_cx or not same_binding(binding, bindings[pane]) then finish(false); return end
		local current_binding = bindings[pane]
		local _, live_state, live_error, live_row = wake_agent(pane, next_cx)
		observe_queued(pane, live_state, nil, live_error, live_row)
		local live_ready = wake_ready(pane, live_state, live_error, current_binding)
		local texts = {}
		for _, item in ipairs(pending_wakes[pane] or {}) do
			if batch[item] then
				local key = wake_key(item)
				item.sent = item.sent or sent_wakes[key] or acknowledged_wakes[key]
				if not item.sent then
					local allowed
					if failed_wakes[key] then
						allowed = live_ready and failed_retryable(pane, item, current_binding, live_state, live_error, live_row)
					else
						allowed = live_ready
					end
					if allowed and wake_matches(item, current_binding) then
						table.insert(texts, item.text)
					else
						batch[item] = nil
					end
				end
			end
		end
		local submitted, submitted_identity
		if #texts > 0 then
			local ok, status, identity = pcall(submit_wake, next_cx, pane, table.concat(texts, "\n\n---\n\n"))
			if ok then submitted, submitted_identity = status, identity end
		end
		if submitted == "accepted" or submitted == "queued" or submitted == "legacy" then blocked = false end
		local ids, keys, meta = {}, {}, {}
		for _, item in ipairs(pending_wakes[pane] or {}) do
			if batch[item] then
				local key = wake_key(item)
				if item.sent or submitted == "accepted" then
					table.insert(ids, item.id)
					item.sent = true
					sent_wakes[key] = true
					failed_wakes[key] = nil
				else
					if submitted == "queued" or submitted == "legacy" then
						keys[key] = true
						meta[key] = {id = item.id, coordinatorId = item.coordinatorId, generation = item.generation}
						failed_wakes[key] = nil
					end
					batch[item] = nil
				end
			end
		end
		if (submitted == "queued" or submitted == "legacy") and next(keys) then
			queued_wakes[pane] = {
				binding = binding, keys = keys, meta = meta, identity = submitted_identity,
				legacy_until = submitted == "legacy" and tern.now() + 3000 or nil,
			}
		end
		if #ids == 0 then finish(false); return end
		post_event("wake_delivered", {
			wake_ids = ids, pane = pane, coordinatorId = binding and binding.id, generation = binding and binding.generation,
		}, b, function(result)
			if validating[pane] ~= batch then return end
			local success = result.status >= 200 and result.status < 300
			if success then
				local data = broker_result(result)
				local acknowledged
				if data and data.ok == false then
					acknowledged = {}
					if type(data.acknowledged) == "table" then
						for _, id in ipairs(data.acknowledged) do acknowledged[id] = true end
					end
				end
				for item in pairs(batch) do
					if item.sent and (not acknowledged or acknowledged[item.id]) then remember_ack(wake_key(item)) end
				end
			end
			finish(success or result.status == 403 or result.status == 404 or result.status == 409)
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
	local key = wake_key(wake)
	local failed = failed_wakes[key]
	if failed and wake.generation ~= failed.generation then failed_wakes[key] = nil end
	wake.sent = sent_wakes[key] or acknowledged_wakes[key]
	if wake.sent then sent_wakes[key] = wake.sent end
	table.insert(q, wake)
	pending_wakes[pane] = q
	schedule_recheck(pane, 0)
end
local function cancel_wake(wake)
	local pane = pane_key(wake.pane)
	prune_wakes(pane, function(item)
		return item.id == wake.id and (wake.generation == nil or item.generation == wake.generation)
			and (wake.coordinatorId == nil or item.coordinatorId == wake.coordinatorId)
	end)
	for key, failed in pairs(failed_wakes) do
		if failed.pane == pane and (failed.id == nil or failed.id == wake.id)
			and (wake.generation == nil or failed.generation == nil or failed.generation == wake.generation)
			and (wake.coordinatorId == nil or failed.coordinatorId == wake.coordinatorId) then
			failed_wakes[key] = nil
		end
	end
end
local seen_workers = nil
local function remove_worker_notice(cx, worker)
	if not worker.notice then return end
	if cx and type(cx.remove_notification) == "function" then
		pcall(function() cx:remove_notification(worker.notice) end)
	end
	worker.notice = nil
end
overseer.alerts = {}
function overseer.clear_alert(cx, pane)
	local alert = overseer.alerts[pane]
	if alert then
		remove_worker_notice(cx, alert)
		overseer.alerts[pane] = nil
	end
end
function overseer.alert(x, cx)
	if not stream_ready or not overseer.current_window(cx) or type(cx.notify) ~= "function" then return end
	if not text_value(x.coordinatorId) or not text_value(x.title) or not text_value(x.body) then return end
	for pane, binding in pairs(bindings) do
		if binding.id ~= x.coordinatorId or binding.windowKey ~= window_key or binding.readOnly then continue end
		local target = tonumber(pane)
		if not target or not pane_alive(cx.session:pane(target)) then return end
		local previous = overseer.alerts[pane]
		if previous and previous.title == x.title and previous.body == x.body then return end
		local id = "orch:overseer:" .. binding.id
		local ok, posted = pcall(function()
			return cx:notify({id = id, title = concise(x.title, 64), body = concise(x.body, 180), pane = target})
		end)
		if ok and posted ~= false then overseer.alerts[pane] = {notice = id, title = x.title, body = x.body} end
		return
	end
end
local function clear_pane_notices(cx, pane, include_waiting)
	overseer.clear_alert(cx, pane)
	for _, worker in pairs(seen_workers or {}) do
		if worker.pane == pane and (include_waiting or not worker.waiting) then remove_worker_notice(cx, worker) end
	end
end
local function notify_workers(x, cx, lookup)
	local current, owners = {}, {}
	for _, owner in ipairs(x.coordinators or {}) do owners[owner.id] = owner end
	local list = {}
	for _, w in ipairs(x.workers or {}) do
		if not w.native and not w.dismissed then table.insert(list, w) end
	end
	for _, w in ipairs(x.recent or {}) do
		if not w.dismissed then table.insert(list, w) end
	end
	for _, w in ipairs(list) do
		local owner = owners[w.coordinatorId]
		current[w.id] = {
			status = w.status, waiting = w.waiting == true, coordinatorId = w.coordinatorId,
			pane = pane_key((owner and owner.pane) or w.pane),
			windowKey = (owner and owner.windowKey) or w.windowKey or window_key,
		}
	end
	if not seen_workers then
		seen_workers = current
		return
	end
	for id, prev in pairs(seen_workers) do
		local worker = current[id]
		if worker and worker.pane == prev.pane and worker.windowKey == prev.windowKey and worker.coordinatorId == prev.coordinatorId
			and worker.waiting == prev.waiting and (worker.waiting or worker.status == prev.status) then
			worker.notice = prev.notice
		else
			remove_worker_notice(cx, prev)
		end
	end
	if cx and type(cx.notify) == "function" then
		for _, w in ipairs(list) do
			local worker, prev = current[w.id], seen_workers[w.id]
			if worker.windowKey == window_key and not worker.notice then
				local suffix
				if worker.waiting and not (prev and prev.waiting and prev.pane == worker.pane and prev.windowKey == window_key) then
					suffix = " needs input"
				elseif (w.status == "done" or w.status == "failed") and prev and (prev.status == "running" or prev.status == "queued") then
					suffix = w.status == "failed" and " failed" or " finished"
				end
				if not suffix then continue end
				local target = tonumber(worker.pane)
				if not worker.waiting then
					local info = target and cx.session:pane(target)
					if not pane_alive(info) then continue end
					local agent = lookup(worker.pane)
					if agent and not pane_alive(agent) then continue end
				end
				local name = text_value(w.name) or w.agent
				if name == w.id then name = w.agent end
				local nid = "orch:" .. w.id
				local body = worker.waiting and (w.summary or w.task or "Waiting for your response") or (w.error or w.summary or w.task or w.status)
				local ok, posted = pcall(function()
					return cx:notify({id = nid, title = concise(name, 36) .. suffix, body = concise(body, 120), pane = target})
				end)
				if ok and posted ~= false then worker.notice = nid end
			end
		end
	end
	seen_workers = current
end
local chat_pins = {panes = {}, workers = {}, pending = {}, tones = {accent = true, info = true, success = true, warning = true, error = true, muted = true, pending = true}}
local function pin_ranges(ranges)
	local result = {}
	for _, r in ipairs(ranges or {}) do
		if #result == 16 then break end
		table.insert(result, {node = r.node, from = r.from, to = r.to, of = r.of})
	end
	return result
end
local function apply_pin(cx, pane, pin)
	if #pin.ranges == 0 then return end
	local spec = {
		id = pin.id, ranges = pin.ranges, surface = pin.surface, look = pin.look, tone = pin.tone,
		badge = concise(pin.badge, 32), title = concise(pin.title, 200),
	}
	local function same_ranges(a, b)
		if type(a) ~= "table" or type(b) ~= "table" or #a ~= #b then return false end
		for i = 1, #a do
			local x, y = a[i], b[i]
			if type(x) ~= "table" or type(y) ~= "table" or x.node ~= y.node or x.from ~= y.from or x.to ~= y.to or x.of ~= y.of then return false end
		end
		return true
	end
	local previous = pin.rendered
	if not previous or previous.look ~= spec.look or previous.tone ~= spec.tone
		or previous.badge ~= spec.badge or previous.title ~= spec.title
		or previous.surface ~= spec.surface or not same_ranges(previous.ranges, spec.ranges) then
		local ok, applied = pcall(function() return cx.session:annotate(pane, spec) end)
		if not ok or not applied then return end
		pin.rendered = spec
	end
	local key = pane_key(pane)
	chat_pins.panes[key] = chat_pins.panes[key] or {}
	chat_pins.panes[key][pin.id] = pin
end
local function clear_pin(cx, pane, id)
	local key = pane_key(pane)
	pcall(function() cx.session:unannotate(pane, id) end)
	chat_pins.drop_pending(pane, id)
	local pins = chat_pins.panes[key]
	if not id then chat_pins.panes[key] = nil; return end
	if not pins or not pins[id] then return end
	pins[id] = nil
	if not next(pins) then chat_pins.panes[key] = nil end
end
local worker_badges = {
	running = {"→ ", "running", "pending"},
	waiting = {"! ", "input", "warning"},
	interrupted = {"! ", "paused", "warning"},
	done = {"✓ ", "done", "success"},
	failed = {"✕ ", "failed", "error"},
	stopped = {"■ ", "stopped", "muted"},
}
local function stamp_worker(cx, pane, pin, entry)
	local w = entry and entry.worker
	local status = w and (w.interrupted and "interrupted" or w.waiting and "waiting" or w.status) or "running"
	if status == "queued" then status = "running" end
	local style = worker_badges[status]
	if not style then return end
	local row, summary = entry and entry.row.id, w and (w.summary or w.error)
	if pin.status == status and pin.row == row and pin.summary == summary then return end
	if pin.rendered then pin = table.clone(pin) end
	pin.status, pin.row, pin.summary = status, row, summary
	pin.look = status == "running" and "highlight" or "underline"
	pin.tone = style[3]
	pin.badge = style[1] .. concise(pin.workerName, 16) .. " · " .. style[2]
	pin.title = concise(pin.summary or pin.instruction, 180)
	apply_pin(cx, pane, pin)
end
local function sync_chat_pins(cx)
	if not cx or not next(chat_pins.panes) then return end
	local by_worker = {}
	for _, entry in pairs(widget.entries) do
		if entry.worker and (not entry.history or not by_worker[entry.worker.id]) then by_worker[entry.worker.id] = entry end
	end
	for pane, pins in pairs(chat_pins.panes) do
		for _, pin in pairs(pins) do
			if pin.kind == "worker" and by_worker[pin.workerId] then stamp_worker(cx, tonumber(pane), pin, by_worker[pin.workerId]) end
		end
	end
end
local function passage_selection(cx)
	local pane = cx.session:focused()
	local ok, sel = pcall(function() return cx.session:selection(pane, {max_chars = 64000}) end)
	if ok and sel and sel.chars_clipped then
		cx:toast("info", "Selection too long to send", "Select up to 64,000 characters and try again.")
		return
	end
	if not ok or not sel or not string.find(sel.text, "%S") then
		cx:toast("info", "Highlight text in a chat first")
		return
	end
	local source = sel.source
	local ranges = pin_ranges(source and source.ranges)
	local partial = source and ((source.more or 0) > 0 or (source.ranges and #source.ranges > #ranges))
	return {quote = sel.text, surface = source and source.surface, ranges = ranges,
		pinNotice = partial and "Full text sent. Only the first " .. #ranges .. " ranges are pinned." or nil}
end
local function send_passage(cx, passage, peer)
	if not passage then return end
	local scope, b = focus_scope(cx), read_broker()
	if not b or not scope.binding or scope.binding.readOnly then cx:toast("error", "Focus a session you control"); return end
	local pane = tonumber(scope.pane)
	local function pick(response, pick_cx)
		if not focus_unchanged(scope, pick_cx) then return end
		local data, err = broker_result(response)
		if not data then pick_cx:toast("error", peer and "Cannot load peers" or "Cannot load agents", err); return end
		local items = {}
		if peer then
			for _, session in ipairs(data.sessions or {}) do
				if session.id ~= scope.binding.id then
					table.insert(items, {label = session.name, value = session.id, detail = session.provider .. " · " .. (session.model or session.id)})
				end
			end
			if #items == 0 then pick_cx:toast("info", "No other live peer sessions"); return end
		else
			table.insert(items, {label = "Default worker"})
			for _, agent in ipairs(data.agents or {}) do
				if agent.ready and agent.source ~= "native" then table.insert(items, {label = agent.name, value = agent.id, icon = agent.icon}) end
			end
		end
		pick_cx:pick({items = items, placeholder = peer and "Send selection to peer tab" or "Delegate selection"}):next(function(choice, _, prompt_cx)
			if not choice or not focus_unchanged(scope, prompt_cx) then return end
			local function prompt_and_send(selected, ask_cx)
				if not focus_unchanged(scope, ask_cx) then return end
				ask_cx:prompt({
					placeholder = peer and "Optional note or question" or "Optional instruction (Enter to review the passage)",
					action = peer and "send" or "delegate", value = passage.note,
				}):next(function(text, _, send_cx)
					if text == nil or not focus_unchanged(scope, send_cx) then return end
					local instruction = string.find(text, "%S") and text or passage.note
					if not peer and not instruction then instruction = "Review the highlighted passage." end
					local message = (instruction and instruction .. "\n\n" or "") .. "> " .. string.gsub(passage.quote, "\n", "\n> ")
					local input = peer and {to = choice.value, message = message}
						or {agent = selected.agent, model = selected.model, effort = selected.effort, task = message}
					input.window_key = scope.windowKey
					broker_request(b, peer and "/api/window/message" or "/api/window/delegate", input, function(result, next_cx)
						if stopped or not next_cx or not same_binding(scope.binding, local_binding(scope.pane)) then return end
						local receipt, problem = broker_result(result)
						if not receipt then next_cx:toast("error", peer and "Cannot send selection" or "Cannot delegate selection", problem); return end
						local pin = {quote = passage.quote, ranges = passage.ranges, surface = passage.surface}
						if peer then
							local name = receipt.to_name or choice.label
							pin.kind, pin.id = "peer", "ppin:" .. receipt.message_id
							pin.targetPane, pin.targetId = receipt.to_pane, receipt.to_coordinator_id
							pin.look, pin.tone, pin.badge = "underline", "info", "↗ " .. concise(name, 26)
							pin.title = concise(instruction or pin.quote, 180)
							apply_pin(next_cx, pane, pin)
							next_cx:toast("success", "Sent selection to " .. name, passage.pinNotice)
						else
							pin.kind, pin.id = "worker", "wpin:" .. receipt.worker_id
							pin.workerId, pin.workerName = receipt.worker_id, receipt.name or receipt.agent
							pin.instruction = instruction
							stamp_worker(next_cx, pane, pin)
							sync_chat_pins(next_cx)
							next_cx:toast("success", "Delegated selection to " .. pin.workerName, passage.pinNotice)
						end
					end, handoff_headers(scope))
				end)
			end
			if peer or not choice.value then
				prompt_and_send({agent = choice.value}, prompt_cx)
				return
			end
			local path = "/api/handoff/options?defaults=1&agent=" .. url_part(choice.value) .. "&window_key=" .. url_part(scope.windowKey)
			broker_request(b, path, nil, function(model_response, model_cx)
				if not focus_unchanged(scope, model_cx) then return end
				local catalog, problem = broker_result(model_response)
				if not catalog then model_cx:toast("error", "Cannot load models", problem); return end
				pick_handoff_model(b, {agent = choice.value}, catalog, scope, model_cx, prompt_and_send)
			end, handoff_headers(scope))
		end)
	end
	if peer then broker_request(b, "/api/sessions", nil, pick, handoff_headers(scope))
	else handoff_options(b, scope, nil, pick) end
end
tern.command({id = "delegate_selection", title = "Orchestration: Delegate Selection…", icon = "forward", keys = {"alt+shift+d"},
	description = "Give a worker the selected chat passage and instructions for the task.", run = function(cx)
	send_passage(cx, passage_selection(cx), false)
end})
tern.command({id = "peer_selection", title = "Orchestration: Send Selection to Peer Tab…", icon = "forward", keys = {"alt+shift+p"},
	description = "Send the selected passage as a quote to another live agent tab.", run = function(cx)
	send_passage(cx, passage_selection(cx), true)
end})
tern.command({id = "clear_pins", title = "Orchestration: Clear Chat Passage Pins", icon = "x",
	description = "Remove all passage highlights and badges from the focused chat.", run = function(cx)
	local pane = cx.session:focused()
	if pane then clear_pin(cx, pane) end
end})
local function node_passage(node)
	if not node or not node.id or (node.k ~= "text" and node.k ~= "md" and node.k ~= "code") then return nil end
	local props = node.p or {}
	local text = text_value(props.text)
	if not text and type(props.spans) == "table" then
		local parts = {}
		for _, span in ipairs(props.spans) do
			table.insert(parts, type(span) == "string" and span or span.t or span.text or "")
		end
		text = table.concat(parts)
	end
	if not text or text == "" then return nil end
	return {node = node.id, text = text, of = node.k == "md" and "source" or "drawn"}
end
local function passage_offsets(text, quote)
	local first, last = string.find(text, quote, 1, true)
	if first then return first - 1, last end
	if not string.find(text, "\r\n", 1, true) and not string.find(quote, "\r\n", 1, true) then return end
	first, last = string.find(string.gsub(text, "\r\n", "\n"), string.gsub(quote, "\r\n", "\n"), 1, true)
	if not first then return end
	local pos = 1
	while true do
		local cr = string.find(text, "\r\n", pos, true)
		if not cr or cr > last then break end
		if cr < first then first += 1 end
		last += 1
		pos = cr + 2
	end
	return first - 1, last
end
local function audit_pins(cx, pane, event, replay)
	local ok, tree = pcall(function() return cx.session:surface(pane, {depth = 1, nodes = 5000, max_chars = 64000}) end)
	local surface_id = ok and tree and tree.surface and tree.surface.id
	local deferred = not ok or not tree or not tree.main
		or (type(surface_id) == "string" and string.match(surface_id, "^orch%.worker%.screen%."))
	if not deferred then
		local shown, parent_seen, parent_visible = false, false, false
		for _, node in ipairs(type(tree.main.c) == "table" and tree.main.c or {}) do
			if type(node) == "table" then
				local id = type(node.id) == "string" and node.id or ""
				local hidden = type(node.p) == "table" and node.p.hidden == true
				local worker = string.match(id, "^orch%.agent%.") or string.match(id, "^orch%.chat%.")
					or string.match(id, "^orch%.worker%.")
				if worker then
					if not hidden and (string.match(id, "^orch%.chat%.") or id == "orch.worker.composer"
						or string.match(id, "^orch%.worker%.input%.")) then
						shown = true
					end
				else
					parent_seen = true
					if not hidden then parent_visible = true end
				end
			end
		end
		deferred = shown and parent_seen and not parent_visible
	end
	if deferred then
		if not replay then chat_pins.defer(cx, pane, event) end
		return false
	end
	local remaining = {}
	for i, pin in ipairs(event.pins) do remaining[i] = pin end
	local budget = {calls = 48}
	local function fetch(id, opts)
		local sub_ok, sub = pcall(function() return cx.session:surface(pane, opts or {root = id, nodes = 5000, max_chars = 64000}) end)
		return sub_ok and sub and sub.main or nil
	end
	local function probe(id)
		return fetch(id, {root = id, depth = 0, nodes = 1}) ~= nil
	end
	local function scan(node)
		if not node or not next(remaining) then return end
		local node_id = type(node.id) == "string" and node.id or ""
		if string.match(node_id, "^orch%.agent%.") or string.match(node_id, "^orch%.chat%.")
			or string.match(node_id, "^orch%.worker%.") then return end
		if type(node.p) == "table" and node.p.hidden then return end
		if node ~= tree.main and node.more and node.id and budget.calls > 0 then
			budget.calls -= 1
			node = fetch(node.id) or node
		end
		local children = node.c
		if children then
			for i = #children, 1, -1 do
				scan(children[i])
				if not next(remaining) then return end
			end
		end
		local passage = node_passage(node)
		if not passage then return end
		for idx, pin in pairs(remaining) do
			local from, to = passage_offsets(passage.text, pin.quote)
			if from then
				remaining[idx] = nil
				apply_pin(cx, pane, {
					id = pin.id, kind = "audit", quote = pin.quote, note = pin.note, workerName = event.workerName,
					workerOwned = type(pin.id) == "string" and string.match(pin.id, "^wpin:coordinator:") ~= nil,
					surface = surface_id, ranges = {{node = passage.node, from = from, to = to, of = passage.of}},
					badge = pin.badge, title = pin.note, look = pin.look or "underline", tone = pin.tone or "warning",
				})
			end
		end
	end
	local children = tree.main.c
	local last = children and children[#children]
	if tree.main.more and last and last.id then
		local prefix, raw = string.match(last.id, "^(.-)(%d+)")
		local base = raw and tonumber(raw)
		if prefix and base then
			local function has_epoch(n)
				local id = prefix .. tostring(n)
				return probe(id) or probe(id .. "-0") or probe(id .. "-1")
			end
			local lo, step = base, 1
			while step <= 65536 and has_epoch(lo + step) do lo += step; step *= 2 end
			local hi = lo + step
			while lo + 1 < hi do
				local mid = math.floor((lo + hi) / 2)
				if has_epoch(mid) then lo = mid else hi = mid end
			end
			for epoch = lo, math.max(base, lo - 24), -1 do
				if not next(remaining) or budget.calls <= 0 then break end
				local root_id = prefix .. tostring(epoch)
				local hits = {}
				if probe(root_id .. "-0") or probe(root_id .. "-1") then
					local misses = 0
					for seq = 0, 512 do
						local id = root_id .. "-" .. tostring(seq)
						if probe(id) then
							table.insert(hits, id)
							misses = 0
						else
							misses += 1
							if misses >= 32 then break end
						end
					end
				end
				for i = #hits, 1, -1 do
					if not next(remaining) or budget.calls <= 0 then break end
					budget.calls -= 1
					scan(fetch(hits[i]))
				end
				if next(remaining) and budget.calls > 0 and probe(root_id) then
					budget.calls -= 1
					scan(fetch(root_id))
				end
			end
		end
	end
	if next(remaining) then scan(tree.main) end
	if not replay then
		for _, pin in ipairs(event.pins) do
			if type(pin) == "table" and text_value(pin.id) then chat_pins.drop_pending(pane, pin.id) end
		end
	end
	return true
end
function chat_pins.clear_worker(cx, pane, worker_id, id)
	local key = pane_key(pane)
	local target = tonumber(pane) or pane
	local scopes = chat_pins.workers[key]
	if not scopes then return end
	local function drop(scope, pin_id)
		pcall(function() cx.session:unannotate(target, pin_id) end)
		scope.pins[pin_id] = nil
	end
	if worker_id then
		local scope = scopes[worker_id]
		if not scope then return end
		if id then
			if scope.pins[id] then drop(scope, id) end
		else
			for pin_id in pairs(scope.pins) do drop(scope, pin_id) end
		end
		if not next(scope.pins) then scopes[worker_id] = nil end
	else
		for _, scope in pairs(scopes) do
			for pin_id in pairs(scope.pins) do drop(scope, pin_id) end
		end
		scopes = {}
		chat_pins.workers[key] = nil
	end
	if not next(scopes) then chat_pins.workers[key] = nil end
end
function chat_pins.apply_worker(cx, ev)
	if not cx or (ev.windowKey ~= nil and ev.windowKey ~= window_key) then return end
	local pane = tonumber(ev.pane)
	local worker_id = text_value(ev.workerId)
	local surface = text_value(ev.surface)
	if not pane then return end
	if ev.closed then
		tern.timer(0, function(next_cx)
			if next_cx and not stopped then chat_pins.flush_pending(next_cx) end
		end)
	end
	local pins = ev.pins
	if type(pins) ~= "table" and ev.closed then pins = {} end
	if not worker_id or type(pins) ~= "table" then return end
	local key = pane_key(pane)
	local binding = local_binding(key)
	if not binding then return end
	local function same_ranges(a, b)
		if type(a) ~= "table" or type(b) ~= "table" or #a ~= #b then return false end
		for i = 1, #a do
			local x, y = a[i], b[i]
			if type(x) ~= "table" or type(y) ~= "table" or x.node ~= y.node or x.from ~= y.from or x.to ~= y.to or x.of ~= y.of then return false end
		end
		return true
	end
	local function annotate(pin)
		if #pin.ranges == 0 then return false end
		local spec = {
			id = pin.id, ranges = pin.ranges, surface = pin.surface, look = pin.look, tone = pin.tone,
			badge = concise(pin.badge, 32), title = concise(pin.title, 200),
		}
		local previous = pin.rendered
		if not previous or previous.look ~= spec.look or previous.tone ~= spec.tone
			or previous.badge ~= spec.badge or previous.title ~= spec.title
			or previous.surface ~= spec.surface or not same_ranges(previous.ranges, spec.ranges) then
			local ok, applied = pcall(function() return cx.session:annotate(pane, spec) end)
			if not ok or not applied then return false end
			pin.rendered = spec
		end
		return true
	end
	local incoming, invalid = {}, false
	for _, pin in ipairs(pins) do
		if type(pin) ~= "table" or not text_value(pin.id) then
			invalid = true
		else
			local ranges = {}
			for _, r in ipairs(type(pin.ranges) == "table" and pin.ranges or {}) do
				if #ranges == 16 then break end
				local node = type(r) == "table" and text_value(r.node)
				local from = type(r) == "table" and r.from
				local to = type(r) == "table" and r.to
				local of = type(r) == "table" and r.of
				if node and type(from) == "number" and type(to) == "number" and from >= 0 and to > from
					and (of == "drawn" or of == "source") then
					table.insert(ranges, {node = node, from = from, to = to, of = of})
				else
					invalid = true
				end
			end
			local pin_surface = text_value(pin.surface) or surface
			if #ranges == 0 or not pin_surface or (surface and pin_surface ~= surface) then
				invalid = true
			else
				incoming[pin.id] = {
					id = pin.id, kind = "worker_pin", workerId = worker_id, dispatchId = text_value(ev.dispatchId),
					workerName = text_value(ev.workerName) or text_value(pin.workerName) or worker_id,
					surface = pin_surface, ranges = ranges,
					look = pin.look == "highlight" and "highlight" or "underline",
					tone = chat_pins.tones[pin.tone] and pin.tone or "info",
					badge = text_value(pin.badge) or "Pin",
					title = text_value(pin.title) or text_value(pin.note) or text_value(pin.badge) or "Pin",
				}
			end
		end
	end
	if invalid then return end
	local scopes = chat_pins.workers[key]
	local existing = scopes and scopes[worker_id] and scopes[worker_id].pins or {}
	local function claimed(id)
		if chat_pins.panes[key] and chat_pins.panes[key][id] then return true end
		if scopes then
			for other_id, other in pairs(scopes) do
				if other_id ~= worker_id and other.pins[id] then return true end
			end
		end
		return false
	end
	for id in pairs(incoming) do
		if claimed(id) then return end
	end
	for id, pin in pairs(existing) do
		local replacement = incoming[id]
		if replacement then
			replacement.rendered = pin.rendered
		elseif not claimed(id) then
			pcall(function() cx.session:unannotate(pane, id) end)
		end
	end
	local kept = {}
	for id, pin in pairs(incoming) do
		if annotate(pin) then kept[id] = pin
		elseif existing[id] then kept[id] = existing[id] end
	end
	if next(kept) then
		scopes = scopes or {}
		scopes[worker_id] = {dispatchId = text_value(ev.dispatchId), binding = binding, pins = kept}
		chat_pins.workers[key] = scopes
	elseif scopes and scopes[worker_id] then
		scopes[worker_id] = nil
		if not next(scopes) then chat_pins.workers[key] = nil end
	end
end
function chat_pins.sync_workers(cx)
	if not cx or not next(chat_pins.workers) then return end
	for pane, scopes in pairs(chat_pins.workers) do
		local binding = bindings[pane]
		for worker_id, scope in pairs(scopes) do
			if not binding or not same_binding(scope.binding, binding) then
				chat_pins.clear_worker(cx, tonumber(pane) or pane, worker_id)
			end
		end
	end
end
function chat_pins.defer(cx, pane, event)
	if type(event) ~= "table" or type(event.pins) ~= "table" or #event.pins == 0 then return end
	local key = pane_key(pane)
	local binding = bindings[key]
	local entry = chat_pins.pending[key]
	if entry and entry.binding and binding and not same_binding(entry.binding, binding) then
		chat_pins.pending[key] = nil
		entry = nil
	end
	if not entry then
		entry = {pane = pane, windowKey = window_key, binding = binding, items = {}, index = {}}
		chat_pins.pending[key] = entry
	elseif not entry.binding and binding then
		entry.binding = binding
	end
	for _, pin in ipairs(event.pins) do
		if type(pin) == "table" and text_value(pin.id) then
			local item = entry.index[pin.id]
			if not item then
				item = {id = pin.id}
				entry.index[pin.id] = item
				table.insert(entry.items, item)
			end
			item.pin = pin
			item.workerId = text_value(event.workerId)
			item.workerName = text_value(event.workerName)
		end
	end
end
function chat_pins.drop_pending(pane, id)
	local key = pane_key(pane)
	local entry = chat_pins.pending[key]
	if not entry then return end
	if not id then chat_pins.pending[key] = nil; return end
	local item = entry.index[id]
	if item then
		entry.index[id] = nil
		for i = #entry.items, 1, -1 do
			if entry.items[i] == item then table.remove(entry.items, i) end
		end
	end
	if #entry.items == 0 then chat_pins.pending[key] = nil end
end
function chat_pins.flush_pending(cx)
	if not cx or not next(chat_pins.pending) then return end
	local keys = {}
	for key in pairs(chat_pins.pending) do table.insert(keys, key) end
	for _, key in ipairs(keys) do
		local entry = chat_pins.pending[key]
		if entry then
			local current = bindings[key]
			if entry.binding and not same_binding(entry.binding, current) then
				chat_pins.pending[key] = nil
			elseif not entry.binding and current then
				entry.binding = current
			end
			if current and chat_pins.pending[key] == entry then
				local groups, order = {}, {}
				for _, item in ipairs(entry.items) do
					local gkey = tostring(item.workerId or "") .. "\0" .. tostring(item.workerName or "")
					local group = groups[gkey]
					if not group then
						group = {type = "annotations", pane = entry.pane, windowKey = entry.windowKey,
							workerId = item.workerId, workerName = item.workerName, pins = {}, ids = {}}
						groups[gkey] = group
						table.insert(order, group)
					end
					table.insert(group.pins, item.pin)
					table.insert(group.ids, item.id)
				end
				for _, group in ipairs(order) do
					if audit_pins(cx, entry.pane, group, true) then
						for _, id in ipairs(group.ids) do chat_pins.drop_pending(entry.pane, id) end
					end
				end
			end
		end
	end
end
function chat_pins.sync_annotations(cx, groups)
	if not cx then return end
	local live, normalized = {}, {}
	for _, group in ipairs(type(groups) == "table" and groups or {}) do
		if type(group) == "table" and (group.windowKey == nil or group.windowKey == window_key)
			and tonumber(group.pane) and type(group.pins) == "table" then
			local pane = tonumber(group.pane)
			local set = live[pane_key(pane)] or {}
			for _, pin in ipairs(group.pins) do
				if type(pin) == "table" and type(pin.id) == "string" and string.match(pin.id, "^wpin:coordinator:") then
					set[pin.id] = {pin = pin, workerName = group.workerName}
				end
			end
			live[pane_key(pane)] = set
			table.insert(normalized, {pane = pane, group = group})
		end
	end
	for pane, pins in pairs(chat_pins.panes) do
		local keep = live[pane]
		for id, pin in pairs(pins) do
			if pin.kind == "audit" and pin.workerOwned then
				local current = keep and keep[id]
				local incoming = current and current.pin
				if not incoming or (pin.quote or "") ~= (incoming.quote or "") or (pin.badge or "") ~= (incoming.badge or "")
					or (pin.note or "") ~= (incoming.note or "") or pin.tone ~= (incoming.tone or "warning")
					or pin.look ~= (incoming.look or "underline") or pin.workerName ~= current.workerName then
					pcall(function() cx.session:unannotate(tonumber(pane) or pane, id) end)
					pins[id] = nil
				end
			end
		end
		if not next(pins) then chat_pins.panes[pane] = nil end
	end
	for key, entry in pairs(chat_pins.pending) do
		for i = #entry.items, 1, -1 do
			local item = entry.items[i]
			if type(item.id) == "string" and string.match(item.id, "^wpin:coordinator:") then
				entry.index[item.id] = nil
				table.remove(entry.items, i)
			end
		end
		if #entry.items == 0 then chat_pins.pending[key] = nil end
	end
	for _, item in ipairs(normalized) do
		audit_pins(cx, item.pane, item.group)
	end
end
local function pin_actions(cx, pane, pin, scope)
	local key, items = pane_key(pane), {}
	if pin.kind == "worker" then
		table.insert(items, {label = pin.workerName .. " · " .. pin.status, detail = pin.summary or pin.title})
		if pin.status == "waiting" then table.insert(items, action("review", "Review / Answer")) end
		table.insert(items, action("panel", "Open Workers panel"))
	elseif pin.kind == "peer" then
		if pin.targetPane then table.insert(items, action("focus", "Focus peer tab")) end
	else
		table.insert(items, {label = pin.workerName or "Coordinator", detail = pin.note})
		table.insert(items, action("fix", "Fix with worker…"))
	end
	table.insert(items, action("clear", "Clear pin"))
	if pin.kind == "audit" then table.insert(items, action("all", "Clear all pins in chat")) end
	cx:pick({placeholder = pin.badge, items = items}):next(function(choice, _, next_cx)
		if not choice or not next_cx or stopped or not chat_pins.panes[key] or chat_pins.panes[key][pin.id] ~= pin then return end
		if choice.id == "clear" then clear_pin(next_cx, pane, pin.id)
		elseif choice.id == "all" then clear_pin(next_cx, pane)
		elseif choice.id == "panel" then open_panel(next_cx)
		elseif scope.pane ~= key or not focus_unchanged(scope, next_cx) then return
		elseif choice.id == "review" then worker_action({act = "review", row = pin.row}, next_cx, scope)
		elseif choice.id == "fix" then send_passage(next_cx, pin, false)
		elseif choice.id == "focus" then
			local b, owner = read_broker(), bindings[pin.targetPane]
			if b and owner and owner.id == pin.targetId and not owner.readOnly then
				go_to(b, scope, next_cx, pin.targetPane, owner.windowKey, owner)
			else next_cx:toast("info", "Coordinator pane is no longer available") end
		end
	end)
end
tern.on("annotation", function(ev, cx)
	if ev.act ~= "click" then return false end
	local key = pane_key(ev.pane)
	local pin = chat_pins.panes[key] and chat_pins.panes[key][ev.id]
	if not pin then
		local worker_pin
		for _, scope in pairs(chat_pins.workers[key] or {}) do
			worker_pin = scope.pins[ev.id]
			if worker_pin then break end
		end
		if not worker_pin then return false end
		cx:pick({placeholder = worker_pin.badge, items = {{label = worker_pin.workerName or "Worker", detail = worker_pin.title}}})
		return true
	end
	pin_actions(cx, ev.pane, pin, focus_scope(cx))
	return true
end)
local adoptions = {}
local function cancel_adoption(pane)
	local claim = adoptions[pane]
	if claim and claim.timer then claim.timer:cancel() end
	adoptions[pane] = nil
end
local function reset_adoptions()
	for pane in pairs(adoptions) do cancel_adoption(pane) end
end
local function adopt_pane(cx, pane, info, owned, delay)
	local binding = bindings[pane]
	if stopped or not stream_ready or adoptions[pane] or not info or info.exited or not binding
		or binding.windowKey == window_key or not valid_window_key(binding.windowKey) or not valid_window_key(window_key) then return owned end
	owned = owned or local_host_panes(cx)
	if not table.find(owned, info.pane) then return owned end
	local claim = {binding = binding}
	adoptions[pane] = claim
	local function complete(result)
		if adoptions[pane] ~= claim then return end
		if result then
			local status = result.status
			if status >= 400 and status < 500 and status ~= 408 and status ~= 429 then return end
			local data = broker_result(result)
			if data and type(data.ok) == "boolean" then return end
		end
		delay = delay or 250
		claim.timer = tern.timer(delay, function(next_cx)
			if adoptions[pane] ~= claim then return end
			adoptions[pane] = nil
			if stopped or not stream_ready or not next_cx or not same_binding(binding, bindings[pane]) then return end
			adopt_pane(next_cx, pane, next_cx.session:pane(tonumber(pane)), nil, math.min(delay * 2, 4000))
		end)
	end
	local b = read_broker()
	if b then
		post_event("pane_adopted", {
			pane = pane, coordinatorId = binding.id, generation = binding.generation, previousWindowKey = binding.windowKey,
		}, b, complete)
	else
		complete(nil)
	end
	return owned
end
local sync_panes
local function update_snapshot(x, cx)
	local old = bindings
	bindings = {}
	for _, binding in ipairs(x.bindings or {}) do bindings[pane_key(binding.pane)] = binding end
	for pane in pairs(overseer.alerts) do
		if not same_binding(old[pane], bindings[pane]) then overseer.clear_alert(cx, pane) end
	end
	if x.type == "snapshot" then
		reset_adoptions()
		stream_ready = true
		pending_wakes, validating = {}, {}
		local pending = {}
		for _, wake in ipairs(x.wakes or {}) do
			pending[wake_key(wake)] = true
			queue_wake(wake)
		end
		for key in pairs(sent_wakes) do
			if not pending[key] then remember_ack(key) end
		end
	else
		for pane, claim in pairs(adoptions) do
			if not same_binding(claim.binding, bindings[pane]) then cancel_adoption(pane) end
		end
	end
	for pane, queued in pairs(queued_wakes) do
		if not pending_wakes[pane] or not same_binding(queued.binding, bindings[pane]) then
			queued_wakes[pane], inflight_until[pane] = nil, nil
		end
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
	for key, failed in pairs(failed_wakes) do
		local kept = false
		for _, item in ipairs(pending_wakes[failed.pane] or {}) do
			if wake_key(item) == key then kept = true; break end
		end
		if not kept then failed_wakes[key] = nil end
	end
	local lookup = agent_lookup(cx)
	set_widget(x, cx, lookup)
	sync_chat_pins(cx)
	if x.type == "snapshot" then
		for pane in pairs(chat_pins.workers) do chat_pins.clear_worker(cx, tonumber(pane) or pane) end
		for _, group in ipairs(type(x.workerPins) == "table" and x.workerPins or {}) do chat_pins.apply_worker(cx, group) end
		chat_pins.sync_annotations(cx, x.workerAnnotations)
	else
		chat_pins.sync_workers(cx)
	end
	chat_pins.flush_pending(cx)
	sync_panes(cx, lookup, x.type == "status_snapshot" and old or nil)
	notify_workers(x, cx, lookup)
	refresh_panels(cx)
end
local widget_canvases = {}
local widget_browsers = {}
local function open_widget(ev, cx)
	local widget = ev.widget
	if type(widget) ~= "table" or not text_value(widget.id) then return end
	local target_pane = tonumber(widget.pane) or cx.session:focused()
	if widget.kind == "html" and text_value(widget.url) then
		local owner_key = pane_key(target_pane)
		local function open_browser(open_cx)
			local ok, err = pcall(function()
				open_cx.browser:call({op = "open", owner = target_pane, url = widget.url, how = "beside"}):next(function(result, failure, next_cx)
					if stopped or not next_cx then return end
					if result and result.ok then
						if result.ok.block and owner_key ~= "" then widget_browsers[owner_key] = result.ok.block end
						return
					end
					local problem = result and result.error
					next_cx:toast("error", "Could not open widget in Browser", tostring(problem and problem.message or failure or "Browser unavailable"))
				end)
			end)
			if not ok then open_cx:toast("error", "Could not open widget in Browser", tostring(err)) end
		end
		local existing = owner_key ~= "" and widget_browsers[owner_key] or nil
		if existing then
			local ok = pcall(function()
				cx.browser:call({op = "goto", block = existing, url = widget.url}):next(function(result, _, next_cx)
					if stopped or not next_cx or (result and result.ok) then return end
					widget_browsers[owner_key] = nil
					open_browser(next_cx)
				end)
			end)
			if not ok then
				widget_browsers[owner_key] = nil
				open_browser(cx)
			end
		else
			open_browser(cx)
		end
		return
	end
	if type(ev.node) ~= "table" then
		cx:toast("error", "Widget view is missing")
		return
	end
	local ok, pane, err = pcall(function()
		local title = widget.title or "Widget"
		local limit = utf8.offset(title, 81)
		return cx.canvas:open({
			title = limit and string.sub(title, 1, limit - 1) or title, about = widget.summary,
			view = ev.node, how = "beside", target = target_pane, focus = false,
		})
	end)
	if ok and pane then
		widget_canvases[pane_key(pane)] = widget.id
	else
		cx:toast("error", "Could not open widget in Canvas", tostring(err or pane or "Canvas unavailable"))
	end
end
tern.on("canvas_action", function(ev, cx)
	local key = pane_key(ev.pane)
	local id = widget_canvases[key]
	if not id then return false end
	local b = read_broker()
	if not b then cx:toast("error", "Orchestration broker is unavailable"); return true end
	broker_request(b, "/api/widgets/" .. url_part(id) .. "/event", {event = "action", data = ev}, function(result, next_cx)
		if stopped or not next_cx then return end
		if result.status == 403 or result.status == 409 then widget_canvases[key] = nil end
		local _, err = broker_result(result)
		if err then next_cx:toast("error", "Widget action failed", err) end
	end)
	return true
end)
local function handle(line, cx)
	if line == "" then return true end
	local ok, x = pcall(tern.json.decode, line); if not ok then return true end
	if x.type == "wake_coordinator" and x.wake then queue_wake(x.wake)
	elseif x.type == "cancel_wake" and x.wake then cancel_wake(x.wake)
	elseif x.type == "capture_transcript" and cx then capture_transcript(x, cx)
	elseif x.type == "launch_handoff" and cx then launch_handoff(x, cx)
	elseif x.type == "open_widget" and cx then open_widget(x, cx)
	elseif x.type == "annotations" and cx and x.windowKey == window_key and tonumber(x.pane) then
		audit_pins(cx, tonumber(x.pane), x)
		chat_pins.flush_pending(cx)
	elseif x.type == "annotations_clear" and cx and x.windowKey == window_key and tonumber(x.pane) then clear_pin(cx, tonumber(x.pane), x.id)
	elseif x.type == "worker_pins" and cx then chat_pins.apply_worker(cx, x)
	elseif x.type == "worker_pins_clear" and cx and x.windowKey == window_key and tonumber(x.pane) then
		chat_pins.clear_worker(cx, tonumber(x.pane), text_value(x.workerId), text_value(x.id))
	elseif x.type == "remote_request" and cx then overseer.remote_request(x, cx)
	elseif x.type == "overseer_alert" and cx then overseer.alert(x, cx)
	elseif x.type == "status_snapshot" or x.type == "snapshot" then update_snapshot(x, cx) end
	return true
end
local function connect()
	if stopped then return end
	local b = read_broker(); if not b then tern.timer(backoff, connect); return end
	local pending = ""
	local received = false
	tern.fetch(b.url .. "/window/stream?windowKey=" .. url_part(window_key) .. "&token=" .. url_part(b.hostToken or b.token), {timeout_ms = math.huge, stream = function(chunk, head, cx)
		if head.status ~= 200 then return false end
		if chunk ~= "" then received = true end
		pending = pending .. chunk
		while true do
			local i = string.find(pending, "\n", 1, true); if not i then break end
			local line = string.sub(pending, 1, i - 1); pending = string.sub(pending, i + 1)
			handle(line, cx)
		end
		return not stopped
	end}, function(_, cx)
		if stopped then return end
		stream_ready = false
		reset_adoptions()
		focus_epoch += 1
		refresh_panels(cx)
		if received then backoff = 200 end
		tern.timer(backoff, connect)
		if not received then backoff = math.min(backoff * 2, 2000) end
	end)
end
local default_program_icons = {
	agy = "provider:google-antigravity",
	antigravity = "provider:google-antigravity",
	["antigravity-acp"] = "provider:google-antigravity",
	vibe = "provider:mistral",
	["vibe-acp"] = "provider:mistral",
	devin = "provider:devin",
	["devin-acp"] = "provider:devin",
	zcode = "provider:zai",
	["zcode-acp"] = "provider:zai",
}
local applied_program_icons = {}
local last_pane_icons_css = nil
local function sync_program_icons(cx)
	if not cx or type(tern.chrome) ~= "table" or type(tern.chrome.program_icon) ~= "function" then return end
	local ok, configured = pcall(function() return cx.settings:get("program_icons") end)
	if not ok then return end
	local user = {}
	if type(configured) == "table" then
		for key in pairs(configured) do
			if type(key) == "string" then user[string.lower(key)] = true end
		end
	end
	for program, icon in pairs(default_program_icons) do
		local wanted = not user[program] and icon or nil
		if applied_program_icons[program] ~= wanted then
			local set, err = pcall(tern.chrome.program_icon, program, wanted)
			if set then applied_program_icons[program] = wanted else tern.log.warn("program_icon", tostring(err)) end
		end
	end
end
local pane_icons = {}
local function render_pane_icons()
	local rules = {}
	for key, spec in pairs(pane_icons) do
		local paint = icon_paint_css(spec)
		local face_sel = string.format('.tn-face[data-pane="%s"][data-program="agent"]:not([data-icon])', key)
		local card_sel = string.format('.tn-dk-c[data-pane="%s"][data-program="agent"]:not([data-icon])', key)
		table.insert(rules, face_sel .. " { " .. paint .. " }")
		table.insert(rules, face_sel .. " > svg { visibility: hidden; }")
		table.insert(rules, card_sel .. ' > .tn-dk-g::before { content: ""; display: block; width: 1em; height: 1em; ' .. paint .. " }")
		table.insert(rules, card_sel .. " > .tn-dk-g > svg { display: none; }")
	end
	table.sort(rules)
	local css = table.concat(rules, "\n")
	if css == last_pane_icons_css then return end
	tern.css("pane-icons", css)
	last_pane_icons_css = css
end
local function update_pane_icon(cx, key, info, lookup)
	local spec
	if info then
		local _, icon = pane_source(cx, key, info, lookup)
		spec = card_icons[icon]
	else
		pane_sources[key] = nil
	end
	if spec == pane_icons[key] then return false end
	pane_icons[key] = spec
	return true
end
sync_panes = function(cx, lookup, previous)
	if not cx or stopped then return end
	sync_program_icons(cx)
	local ok, panes = pcall(function() return cx.session:panes() end)
	if not ok or type(panes) ~= "table" then return end
	lookup = lookup or agent_lookup(cx)
	local seen, changed, owned = {}, false, nil
	for _, p in ipairs(panes) do
		if type(p) == "table" and p.pane then
			local key = pane_key(p.pane)
			seen[key] = true
			if not previous or not same_binding(previous[key], bindings[key]) then
				owned = adopt_pane(cx, key, p, owned)
			end
			if update_pane_icon(cx, key, p, lookup) then changed = true end
		end
	end
	for key in pairs(adoptions) do
		if not seen[key] then cancel_adoption(key) end
	end
	for key in pairs(pane_sources) do
		if not seen[key] and update_pane_icon(cx, key, nil) then changed = true end
	end
	if changed then render_pane_icons() end
end
overseer.modes = {steer = "Autopilot", enforce = "Autopilot with guards", advise = "Snitch", observe = "Observe"}
function overseer.summary(snapshot)
	local config = snapshot.config
	if not config then return "Off" end
	local scope = config.scope == "worker" and ("Worker " .. config.workerId) or config.scope == "fleet" and "Fleet" or "This session"
	local reviewer = config.backend == "local" and "Local rules" or (config.agent .. " · " .. config.model .. (config.effort and (" · " .. config.effort) or ""))
	if config.backend == "acp" then reviewer ..= config.workspace == true and " · Workspace Auto" or " · Evidence only" end
	return table.concat({overseer.modes[config.mode], scope, reviewer, config.cadence}, " · ")
end
function overseer.usage_text(usage)
	if type(usage) ~= "table" then return "" end
	local calls = tonumber(usage.calls)
	local tokens = tonumber(usage.tokens)
	local calls_text = calls and (tostring(math.floor(calls)) .. (calls == 1 and " call" or " calls")) or "calls unknown"
	if not tokens or (tokens == 0 and usage.tokensUnknown) then return calls_text .. " · tokens unknown" end
	return calls_text .. " · " .. tostring(math.floor(tokens)) .. " tokens" .. (usage.tokensUnknown and " (partial)" or "")
end
function overseer.delivery(snapshot, decision_id)
	local function normalize(value)
		if value == "queued" or value == "injected" or value == "interrupted" or value == "unavailable" then return value end
		return nil
	end
	if type(snapshot) ~= "table" then return "unknown" end
	local direct = normalize(snapshot.delivery)
	if direct then return direct end
	local history = type(snapshot.history) == "table" and snapshot.history or {}
	for _, entry in ipairs(history) do
		if type(entry) == "table" and entry.id == decision_id
			and (entry.coordinatorId == nil or entry.coordinatorId == snapshot.coordinatorId)
			and (entry.generation == nil or entry.generation == snapshot.generation) then
			local action = normalize(entry.action)
			if action then return action end
		end
	end
	return "unknown"
end
function overseer.delivery_toast(label, outcome)
	if outcome == "unavailable" then return "error", "Overseer " .. label .. " unavailable" end
	if outcome == "unknown" then return "info", "Overseer " .. label .. " delivery unknown" end
	return "success", "Overseer " .. label .. " " .. outcome
end
function overseer.require_scope(cx)
	local b = read_broker()
	if not b or not text_value(b.hostToken) then cx:toast("error", "Orchestration broker is unavailable"); return nil end
	if not stream_ready then cx:toast("error", "Orchestration broker is unavailable"); return nil end
	local scope = worker_scope(cx)
	if not scope.binding or scope.binding.readOnly then cx:toast("error", "Focus a session you control"); return nil end
	return scope, b
end
function overseer.remote_binding(x)
	if stopped or not stream_ready then return nil end
	if type(x) ~= "table" or type(x.requestId) ~= "string" or x.requestId == "" then return nil end
	if x.windowKey ~= window_key or window_key == nil then return nil end
	local pane = pane_key(x.pane)
	if pane == "" then return nil end
	local binding = bindings[pane]
	if not binding or binding.readOnly then return nil end
	if binding.windowKey ~= window_key or binding.id ~= x.coordinatorId or binding.generation ~= x.generation then return nil end
	if binding.pane ~= nil and pane_key(binding.pane) ~= pane then return nil end
	return binding, pane
end
function overseer.focus_token(cx)
	local ok, pane = pcall(function() return cx.session:focused() end)
	return {windowKey = window_key, epoch = focus_epoch, pane = ok and pane_key(pane) or ""}
end
function overseer.focus_unchanged(token, cx)
	if stopped or not cx or token.windowKey ~= window_key then return false end
	local ok, key = pcall(function() return cx:window_key() end)
	if not ok or key ~= window_key then return false end
	if token.epoch ~= focus_epoch then return false end
	local ok2, pane = pcall(function() return cx.session:focused() end)
	return ok2 and pane_key(pane) == token.pane and (not token.source or token.source(cx))
end
function overseer.current_window(cx)
	if stopped or not cx then return false end
	local ok, key = pcall(function() return cx:window_key() end)
	return ok and key == window_key and window_key ~= nil
end
function overseer.local_panel(cx, pane)
	if not pane or not overseer.current_window(cx) or pane ~= cx.session:focused()
		or cx.hosts:current().kind ~= "local" or not table.find(local_host_panes(cx), pane) then return false end
	local info = cx.session:pane(pane)
	return pane_alive(info) and info.block == panel_kind
end
function overseer.worker_defaults(cx)
	local scope, b = worker_scope(cx), read_broker()
	if not b or not text_value(b.hostToken) or not stream_ready then
		cx:toast("error", "Orchestration broker is unavailable")
		return
	end
	local function controlled(current, pane, binding)
		local id = tonumber(pane)
		return id and binding and not binding.readOnly and binding.windowKey == window_key
			and pane_alive(current.session:pane(id)) and table.find(local_host_panes(current), id)
	end
	function scope.source(current)
		return overseer.current_window(current) and current.hosts:current().kind == "local"
			and (not scope.panel or overseer.local_panel(current, tonumber(scope.panel)))
			and controlled(current, scope.pane, scope.binding)
	end
	if not scope.panel then
		if not scope.binding or scope.binding.readOnly then cx:toast("error", "Focus a session you control"); return end
		overseer.pick_defaults(cx, scope, b)
		return
	end
	if not overseer.local_panel(cx, tonumber(scope.panel)) then return end
	local items = {}
	for _, id in ipairs(local_host_panes(cx)) do
		local pane = pane_key(id)
		local binding = local_binding(pane)
		if not binding or binding.readOnly then continue end
		local info = cx.session:pane(id)
		if not pane_alive(info) then continue end
		local group = widget.groups[binding.id]
		local name = (group and group.row.label) or project(binding.cwd or info.cwd) or binding.provider or "Coordinator"
		table.insert(items, {label = concise(name, 44) .. " · Pane " .. pane, pane = pane, binding = binding,
			current = scope.pane == pane, icon = resolve_provider_icon(nil, binding.provider)})
	end
	if #items == 0 then cx:toast("info", "Open a session you control to set worker defaults"); return end
	if #items == 1 and items[1].current then overseer.pick_defaults(cx, scope, b); return end
	cx:pick({placeholder = "Set worker defaults for which session?", items = items}):next(function(choice, _, next_cx)
		if not choice or not next_cx or not table.find(items, choice) then return end
		scope.pane, scope.binding = choice.pane, choice.binding
		overseer.pick_defaults(next_cx, scope, b)
	end)
end
tern.command({id = "worker_defaults", title = "Orchestration: Worker Defaults…", icon = "settings",
	description = "Set or reset the default agent, model and effort for new workers in a session you control.", run = overseer.worker_defaults})
function overseer.settings(key, pane, cx)
	if not overseer.local_panel(cx, pane) then return end
	if key == "defaults" then overseer.worker_defaults(cx); return end
	local token = overseer.focus_token(cx)
	function token.source(current) return overseer.local_panel(current, pane) end
	if key == "remote" then overseer.remote_jobs(cx, token); return end
	local names = {
		TERN_ORCH_BUN = "Bun", TERN_ORCH_PYTHON = "Python", TERN_OMP_BIN = "OMP",
		TERN_CODEX_ACP = "Codex ACP", TERN_CLAUDE_ACP = "Claude ACP", TERN_COPILOT_BIN = "Copilot",
		TERN_AGY_BIN = "Antigravity", CODEX_PATH = "Codex",
	}
	local executable = names[key]
	local hint = executable and ("Absolute path to " .. executable)
		or key == "TERN_ORCH_DEFAULT_MODE" and "Provider mode ID"
		or key == "TERN_ORCH_NO_WRAP_AGENTS" and "Agent IDs separated by commas"
	if not hint or not tern.kv or prefs.locked(key) then return end
	cx:prompt({placeholder = hint .. " (blank to reset)", action = executable and "review" or "save"}):next(function(text, _, next_cx)
		if text == nil or not overseer.focus_unchanged(token, next_cx) then return end
		local value = text_value(string.match(text, "^%s*(.-)%s*$"))
		local function save(save_cx)
			if not overseer.focus_unchanged(token, save_cx) or prefs.locked(key) then return end
			local ok, err = prefs.set(key, value)
			if not ok then save_cx:toast("error", "Cannot update Workers setting", err); return end
			save_cx:toast("success", value and "Workers setting saved" or "Workers setting reset")
			refresh_panels(save_cx)
		end
		if executable then
			confirm(next_cx, (value and "Change " or "Reset ") .. executable .. " executable?",
				value and "Use executable" or "Reset path", value or "Use automatic discovery", save)
		else
			save(next_cx)
		end
	end)
end
function overseer.route(link, cx)
	local path = string.match(link.url, "^tern%-tern%-orchestration:(overseer.*)$")
	if not path then return nil end
	local handled = {handled = true}
	local id, gen, worker_id = string.match(path, "^overseer%-worker/([%w_%-]+)/([1-9]%d*)/([%w_%-]+)$")
	if not id then id, gen = string.match(path, "^overseer/([%w_%-]+)/([1-9]%d*)$") end
	local pane = link.pane
	if not id or not pane or pane ~= cx.session:focused() or not overseer.current_window(cx) then return handled end
	local scope = focus_scope(cx)
	scope.panel = scope.pane
	local owner
	function scope.source(current)
		if current.hosts:current().kind ~= "local" or not table.find(local_host_panes(current), pane) then return false end
		local info = current.session:pane(pane)
		if not pane_alive(info) or info.block ~= (worker_id and overseer.kind or panel_kind) then return false end
		if owner and not same_binding(owner, bindings[pane_key(owner.pane)]) then return false end
		if not worker_id then return true end
		local root = "main.overseer:" .. id .. ":" .. gen
		local ok, tree = pcall(function() return current.session:surface(pane, {root = root, depth = 0, nodes = 1}) end)
		return ok and tree and tree.main and tree.main.id == root
	end
	if not focus_unchanged(scope, cx) then return handled end
	local b = read_broker()
	if not b or not text_value(b.hostToken) then cx:toast("error", "Orchestration broker is unavailable"); return handled end
	broker_request(b, "/api/overseer/chat?coordinatorId=" .. id .. "&sessionOnly=1", nil, function(result, next_cx)
		if not focus_unchanged(scope, next_cx) then return end
		local data, err = broker_result(result)
		if not data then next_cx:toast("error", "Cannot load Overseer", err); return end
		local session = data.session
		local target = type(session) == "table" and text_value(session.pane)
		owner = target and bindings[target]
		local target_pane = tonumber(target)
		if not owner or owner.readOnly or owner.id ~= id or tostring(owner.generation) ~= gen
			or session.coordinatorId ~= id or session.generation ~= owner.generation
			or (owner.windowKey == window_key and not pane_alive(target_pane and next_cx.session:pane(target_pane))) then
			next_cx:toast("info", "Overseer: session changed", "Open the current session from Workers.")
			return
		end
		if not worker_id then
			if not next_cx:new_block(overseer.kind, {id, gen}, "tab") then
				next_cx:toast("error", "Cannot open Overseer", "Enable Tern Orchestration on the local host.")
			end
			return
		end
		for _, worker in ipairs(session.workers or {}) do
			if worker.id ~= worker_id then continue end
			widget_request(b, scope, {action = "inspect", coordinatorId = id, generation = owner.generation, workerId = worker_id}, next_cx, function(detail, detail_cx)
				if not focus_unchanged(scope, detail_cx) then return end
				if pane_key(detail.pane) == target and detail.windowKey == owner.windowKey then
					go_to(b, scope, detail_cx, target, owner.windowKey, owner)
				else
					show_details({row = {label = clip(text_value(worker.name) or worker_id)}}, scope, detail, detail_cx)
				end
			end)
			return
		end
		next_cx:toast("info", "Worker no longer available", "Check the current workers for this session.")
	end)
	return handled
end
function overseer.remote_target(cx, name)
	if type(name) ~= "string" or name == "" or name == "local" or name == "@current" then return nil end
	local ok, hosts = pcall(function() return cx.hosts:list() end)
	if not ok or type(hosts) ~= "table" then return nil end
	local found, count = nil, 0
	for _, host in ipairs(hosts) do
		if type(host) == "table" and host.name == name then
			count += 1
			if count > 1 then return nil end
			found = host
		end
	end
	if not found or type(found.id) ~= "number" or found.kind ~= "remote" or found.state ~= "connected" then return nil end
	return found
end
function overseer.remote_reply(b, x, result, err, remote)
	if stopped or type(x) ~= "table" or type(x.requestId) ~= "string" then return end
	if x.windowKey ~= window_key then return end
	local body = {requestId = x.requestId, windowKey = x.windowKey}
	if err ~= nil then
		body.error = tostring(err)
		if remote then body.remote = true end
	else
		body.result = result
	end
	broker_request(b, "/api/remote/reply", body)
end
function overseer.remote_list(b, x, cx)
	local ok, hosts = pcall(function() return cx.hosts:list() end)
	if not ok or type(hosts) ~= "table" then overseer.remote_reply(b, x, nil, "Cannot list hosts"); return end
	local result = {}
	for _, host in ipairs(hosts) do
		if type(host) == "table" and type(host.id) == "number"
			and type(host.name) == "string" and host.name ~= ""
			and type(host.state) == "string" and host.state ~= ""
			and type(host.kind) == "string" and host.kind ~= "" then
			local row = {id = host.id, name = host.name, state = host.state, kind = host.kind}
			local rtt = host.rtt_ms
			if type(rtt) == "number" and rtt == rtt and rtt ~= math.huge and rtt ~= -math.huge then row.rtt_ms = rtt end
			row.compatible = host.state == "connected"
			if type(host.detail) == "table" and type(host.detail.error) == "string" and host.detail.error ~= "" then
				row.error = host.detail.error
			end
			table.insert(result, row)
		end
	end
	overseer.remote_reply(b, x, result)
end
function overseer.remote_send(b, x, binding, pane, cx)
	if type(x.envelope) ~= "table" then overseer.remote_reply(b, x, nil, "Missing remote envelope"); return end
	local target = overseer.remote_target(cx, x.host)
	if not target then overseer.remote_reply(b, x, nil, "Remote host is not connected"); return end
	if stopped or not stream_ready or x.windowKey ~= window_key or not same_binding(binding, bindings[pane]) or not overseer.current_window(cx) then
		overseer.remote_reply(b, x, nil, "Session changed"); return
	end
	local target_id = target.id
	local ok, pending = pcall(function()
		return cx.hosts:send(target_id, {protocol = "tern-orch-remote-v2", envelope = x.envelope}, {timeout_ms = 300000})
	end)
	if not ok then overseer.remote_reply(b, x, nil, tostring(pending)); return end
	local settled = false
	local function finish(answer, failure, fresh_cx)
		if settled then return end
		settled = true
		if stopped then return end
		if x.windowKey ~= window_key or not same_binding(binding, bindings[pane]) or not overseer.current_window(fresh_cx) then
			overseer.remote_reply(b, x, nil, "Session changed"); return
		end
		if failure then overseer.remote_reply(b, x, nil, tostring(failure)); return end
		if type(answer) == "table" and type(answer.error) == "string" and answer.error ~= "" then
			overseer.remote_reply(b, x, nil, answer.error, true); return
		end
		if answer == nil then overseer.remote_reply(b, x, nil, "Remote host returned no response"); return end
		overseer.remote_reply(b, x, answer)
	end
	local called = pcall(function()
		pending:next(function(answer, failure, fresh_cx) finish(answer, failure, fresh_cx) end)
	end)
	if not called and not settled then overseer.remote_reply(b, x, nil, "Remote host send failed") end
end
function overseer.remote_request(x, cx)
	if type(x) ~= "table" or type(x.requestId) ~= "string" or x.requestId == "" then return end
	if x.windowKey ~= window_key or not cx then return end
	local b = read_broker()
	if not b or not text_value(b.hostToken) then return end
	if not overseer.current_window(cx) then overseer.remote_reply(b, x, nil, "Session changed"); return end
	local binding, pane = overseer.remote_binding(x)
	if not binding then overseer.remote_reply(b, x, nil, "Session changed"); return end
	local action = x.action
	if action ~= "list" and action ~= "send" then
		overseer.remote_reply(b, x, nil, "Unknown remote action"); return
	end
	if action == "list" then overseer.remote_list(b, x, cx)
	else overseer.remote_send(b, x, binding, pane, cx) end
end
function overseer.remote_jobs(cx, token)
	local b = read_broker()
	if not b or not text_value(b.hostToken) then
		cx:toast("error", "Orchestration broker is unavailable")
		return
	end
	token = token or overseer.focus_token(cx)
	local warning = "Trusts all Tern clients authorized for this machine user. Remote commands are NOT sandboxed."
	local warning_clients = "Trusts all Tern clients authorized for this machine user"
	local warning_sandbox = "Remote commands are NOT sandboxed"
	local function add_warnings(items)
		table.insert(items, {label = warning_clients})
		table.insert(items, {label = warning_sandbox})
	end
	local function request(action, extra, callback)
		if type(extra) == "function" then callback, extra = extra, nil end
		local payload = {action = action}
		if type(extra) == "table" then for key, value in pairs(extra) do payload[key] = value end end
		broker_request(b, "/api/remote/settings", payload, function(result, next_cx)
			if stopped or not next_cx or not overseer.focus_unchanged(token, next_cx) then return end
			local data, err = broker_result(result)
			if not data or type(data.enabled) ~= "boolean" then
				next_cx:toast("error", "Cannot update remote receiver settings", err or "Invalid response")
				return
			end
			callback(data, next_cx)
		end)
	end
	local function checkout_mappings(data)
		local mappings = {}
		if type(data.checkouts) ~= "table" then return mappings end
		for _, mapping in ipairs(data.checkouts) do
			if type(mapping) == "table" and type(mapping.project) == "string" and mapping.project ~= ""
				and type(mapping.path) == "string" and mapping.path ~= "" then
				table.insert(mappings, {project = mapping.project, path = mapping.path})
			end
		end
		return mappings
	end
	local function checkout_flow(context_cx)
		context_cx:prompt({placeholder = "Managed workspace path or project ID", action = "use"}):next(function(workspace, _, workspace_cx)
			if workspace == nil or not workspace_cx or not overseer.focus_unchanged(token, workspace_cx) then return end
			local project = string.match(workspace, "^%s*(.-)%s*$") or ""
			if project == "" then
				workspace_cx:toast("error", "Remote jobs", "Enter a managed workspace path or project ID")
				return
			end
			workspace_cx:prompt({placeholder = "Existing git checkout path", action = "use"}):next(function(checkout, _, checkout_cx)
				if checkout == nil or not checkout_cx or not overseer.focus_unchanged(token, checkout_cx) then return end
				local path = string.match(checkout, "^%s*(.-)%s*$") or ""
				if path == "" then
					checkout_cx:toast("error", "Remote jobs", "Enter an existing git checkout path")
					return
				end
				confirm(checkout_cx, "Use existing checkout?", "Bind existing checkout",
					"Workspace: " .. project .. " · Checkout: " .. path
					.. " · Changing the workspace invalidates all grants to this receiver and disconnects existing remote job tracking (receiver ID rotates).",
					function(confirm_cx)
						if not overseer.focus_unchanged(token, confirm_cx) then return end
						request("checkout", {project = project, path = path}, function(_, done_cx)
							done_cx:toast("success", "Existing checkout bound",
								"Workspace: " .. project .. " · Checkout: " .. path)
						end)
					end)
			end)
		end)
	end
	local function restore_mapping(context_cx, mapping)
		confirm(context_cx, "Restore managed workspace?", "Restore managed workspace",
			"Workspace: " .. mapping.project .. " · Checkout: " .. mapping.path
			.. " · Changing the workspace invalidates all grants to this receiver and disconnects existing remote job tracking (receiver ID rotates).",
			function(confirm_cx)
				if not overseer.focus_unchanged(token, confirm_cx) then return end
				request("checkout", {project = mapping.project, path = ""}, function(_, done_cx)
					done_cx:toast("success", "Managed workspace restored", "Workspace: " .. mapping.project)
				end)
			end)
	end
	local function confirm_enable(context_cx, callback)
		local items = {{label = "Cancel"}}
		add_warnings(items)
		table.insert(items, {label = "Enable receiver", action = "enable", confirm = true})
		local ok, picker = pcall(function()
			return context_cx:pick({placeholder = "Enable local remote receiver?", items = items})
		end)
		if not ok then return end
		local settled = false
		pcall(function()
			picker:next(function(choice, _, pick_cx)
				if settled then return end
				settled = true
				if not choice or not pick_cx or not overseer.focus_unchanged(token, pick_cx) then return end
				if choice.action == "enable" and choice.confirm == true and choice.label == "Enable receiver" then
					callback(pick_cx)
				end
			end)
		end)
	end
	local function open(next_cx, enabled, mappings)
		local items = {
			{label = "Cancel"},
			{label = "Local receiver: " .. (enabled and "enabled" or "disabled"),
				detail = enabled and "This machine accepts remote jobs." or "This local Tern installation does not accept remote jobs."},
			{label = "Forget outbound grants", detail = "Clear saved remote job approvals on this machine."},
			{label = "Use existing checkout…", action = "use_checkout",
				detail = "Bind a remote project to an existing local git checkout."},
		}
		for _, mapping in ipairs(mappings) do
			table.insert(items, {label = "Restore managed workspace · " .. mapping.project, action = "restore",
				project = mapping.project, path = mapping.path, detail = mapping.path})
		end
		add_warnings(items)
		if enabled then
			table.insert(items, {label = "Disable local receiver",
				detail = "Stop accepting remote jobs on this machine. Pending grants stop working.", action = "disable", confirm = true})
		else
			table.insert(items, {label = "Enable local receiver", action = "enable", confirm = true})
		end
		local ok, picker = pcall(function()
			return next_cx:pick({placeholder = "Remote jobs · local receiver " .. (enabled and "enabled" or "disabled"), items = items})
		end)
		if not ok then return end
		local settled = false
		pcall(function()
			picker:next(function(choice, _, pick_cx)
				if settled then return end
				settled = true
				local result_cx = pick_cx
				if not choice or not result_cx or not overseer.focus_unchanged(token, result_cx) then return end
				if choice.label == "Forget outbound grants" then
					request("revoke", function(data, done_cx)
						done_cx:toast("success", "Outbound remote grants forgotten",
							"Local receiver " .. (data.enabled and "enabled" or "disabled"))
					end)
				elseif choice.action == "disable" and choice.confirm == true and choice.label == "Disable local receiver" then
					request("disable", function(_, done_cx)
						done_cx:toast("success", "Local receiver disabled", "This machine no longer accepts remote jobs.")
					end)
				elseif choice.action == "enable" and choice.confirm == true and choice.label == "Enable local receiver" then
					confirm_enable(result_cx, function(confirm_cx)
						if not overseer.focus_unchanged(token, confirm_cx) then return end
						request("enable", function(_, done_cx)
							done_cx:toast("success", "Local receiver enabled", warning)
						end)
					end)
				elseif choice.action == "use_checkout" and choice.label == "Use existing checkout…" then
					checkout_flow(result_cx)
				elseif choice.action == "restore" and type(choice.project) == "string" and type(choice.path) == "string" then
					restore_mapping(result_cx, choice)
				end
			end)
		end)
	end
	request("status", function(data, next_cx)
		open(next_cx, data.enabled == true, checkout_mappings(data))
	end)
end
tern.command({id = "remote_jobs", title = "Orchestration: Remote jobs…", icon = "settings",
	description = "Manage this local remote jobs receiver and forget outbound grants.", run = function(cx) overseer.remote_jobs(cx) end})
function overseer.load(scope, b, offset, callback)
	broker_request(b, "/api/overseer?offset=" .. tostring(offset or 0), nil, function(result, next_cx)
		if stopped or not next_cx or not focus_unchanged(scope, next_cx) then return end
		local data, err = broker_result(result)
		if not data or type(data.sessions) ~= "table" then
			next_cx:toast("error", "Cannot load Overseer", err or (type(data) == "table" and text_value(data.error)) or nil)
			return
		end
		local binding = scope.binding
		local found
		for _, snapshot in ipairs(data.sessions) do
			if type(snapshot) == "table" and snapshot.coordinatorId == binding.id and snapshot.generation == binding.generation then
				found = snapshot
				break
			end
		end
		if not found then next_cx:toast("info", "Overseer: session changed", "Refocus the intended session and try again."); return end
		callback(found, next_cx)
	end)
end
function overseer.action(scope, b, input, cx, callback)
	if not focus_unchanged(scope, cx) then return end
	local binding = scope.binding
	if not binding then return end
	input.coordinatorId, input.generation = binding.id, binding.generation
	local timeout = input.action == "review" and 130000 or nil
	broker_request(b, "/api/overseer", input, function(result, next_cx)
		if stopped or not next_cx or not focus_unchanged(scope, next_cx) then return end
		local snapshot, err = broker_result(result)
		if not snapshot or type(snapshot) ~= "table" then next_cx:toast("error", "Overseer", err); return end
		if snapshot.coordinatorId ~= binding.id or snapshot.generation ~= binding.generation then
			next_cx:toast("info", "Overseer: session changed", "Refocus the intended session and try again.")
			return
		end
		if callback then callback(snapshot, next_cx) end
	end, nil, timeout)
end
function overseer.open(cx)
	local scope, b = overseer.require_scope(cx)
	if not scope then return end
	overseer.load(scope, b, 0, function(snapshot, next_cx) overseer.menu(scope, b, snapshot, next_cx) end)
end
function overseer.menu(scope, b, snapshot, cx)
	local items = {}
	local configured = type(snapshot.config) == "table"
	table.insert(items, {act = "configure", label = configured and "Configure Overseer…" or "Enable Overseer…", detail = overseer.summary(snapshot)})
	if configured then
		local paused = snapshot.state == "paused"
		table.insert(items, {act = paused and "resume" or "pause", label = paused and "Resume Overseer" or "Pause Overseer",
			detail = snapshot.error and clip(tostring(snapshot.error)) or nil})
		if not paused then table.insert(items, {act = "review", label = "Review now", detail = "Run a manual review"}) end
	end
	local history = type(snapshot.history) == "table" and snapshot.history or {}
	local usage = overseer.usage_text(snapshot.usage)
	table.insert(items, {act = "history", label = "Decision history",
		detail = (#history > 0 and (#history .. " recent") or "No decisions") .. (usage ~= "" and (" · " .. usage) or "")})
	if configured then
		table.insert(items, {act = "disable", label = "Disable Overseer", detail = "Stop monitoring and clear events, checkpoints and policy · decision history is retained"})
	end
	cx:pick({placeholder = "Overseer · " .. overseer.summary(snapshot), items = items}):next(function(choice, _, next_cx)
		if not choice or not focus_unchanged(scope, next_cx) then return end
		local act = choice.act
		if act == "configure" then
			local cfg = configured and table.clone(snapshot.config) or {scope = "fleet", mode = "steer", cadence = "checkpoints", backend = "local", model = "rules"}
			overseer.configure(scope, b, snapshot, cfg, next_cx)
		elseif act == "pause" or act == "resume" then
			overseer.action(scope, b, {action = act}, next_cx, function(next_snapshot, done_cx)
				done_cx:toast("success", act == "pause" and "Overseer paused" or "Overseer resumed", overseer.summary(next_snapshot))
			end)
		elseif act == "review" then
			overseer.action(scope, b, {action = "review"}, next_cx, function(next_snapshot, done_cx)
				if next_snapshot.error then done_cx:toast("error", "Overseer review failed", clip(tostring(next_snapshot.error)))
				else done_cx:toast("success", "Overseer review complete", overseer.summary(next_snapshot)) end
			end)
		elseif act == "disable" then
			confirm(next_cx, "Disable Overseer?", "Disable Overseer", "Monitoring stops for this session. Events, checkpoints and policy are cleared; decision history and its stored evidence are retained.", function(confirm_cx)
				if not focus_unchanged(scope, confirm_cx) then return end
				overseer.action(scope, b, {action = "disable"}, confirm_cx, function(_, done_cx)
					done_cx:toast("success", "Overseer disabled")
				end)
			end)
		elseif act == "history" then
			overseer.history(scope, b, 0, next_cx)
		end
	end)
end
function overseer.save_config(scope, b, cfg, cx)
	overseer.action(scope, b, {action = "configure", config = cfg}, cx, function(snapshot, next_cx)
		next_cx:toast("success", "Overseer configured", overseer.summary(snapshot))
	end)
end
function overseer.supports_evidence(agent)
	local id = string.lower(agent)
	return id == "omp" or id == "claude"
end
function overseer.needs_consent(previous, cfg)
	if cfg.backend ~= "acp" then return false end
	local agent = string.lower(cfg.agent)
	if not previous or previous.backend ~= "acp" or string.lower(previous.agent) ~= agent
		or (previous.workspace == true) ~= (cfg.workspace == true) then return true end
	if previous.scope ~= "fleet" and (previous.scope ~= cfg.scope or previous.workerId ~= cfg.workerId) then return true end
	if agent ~= "omp" or previous.model == cfg.model then return false end
	local provider = string.match(previous.model, "^([^/]+)/")
	return not provider or provider ~= string.match(cfg.model, "^([^/]+)/")
end
function overseer.configure_acp(scope, b, snapshot, cfg, cx)
	handoff_options(b, scope, nil, function(result, fetch_cx)
		if stopped or not fetch_cx or not focus_unchanged(scope, fetch_cx) then return end
		local options, err = broker_result(result)
		if not options then fetch_cx:toast("error", "Cannot load Overseer harnesses", err); return end
		local agents = {}
		for _, agent in ipairs(options.agents or {}) do
			if type(agent) == "table" and agent.ready then
				local id = text_value(agent.id)
				if id then
					local access = overseer.supports_evidence(id) and "Evidence only or workspace access" or "Requires workspace access"
					table.insert(agents, {act = "agent", agent = agent, label = agent.name or id, detail = id .. " · " .. access, icon = agent.icon})
				end
			end
		end
		if #agents == 0 then
			fetch_cx:toast("info", "Overseer", "No ACP harness is ready. Use local rules or set up a harness first.")
			return
		end
		fetch_cx:pick({placeholder = "Overseer harness", items = agents}):next(function(choice, _, agent_cx)
			if not choice or not focus_unchanged(scope, agent_cx) then return end
			local agent_id = text_value(choice.agent.id)
			local same_agent = cfg.backend == "acp" and string.lower(cfg.agent) == string.lower(agent_id)
			local old_model = same_agent and cfg.model or nil
			local old_effort = same_agent and cfg.effort or nil
			handoff_options(b, scope, agent_id, function(agent_result, model_cx)
				if stopped or not model_cx or not focus_unchanged(scope, model_cx) then return end
				local catalog, problem = broker_result(agent_result)
				if not catalog then model_cx:toast("error", "Cannot load Overseer models", problem); return end
				local models = {}
				for _, row in ipairs(catalog.models or {}) do
					if type(row) == "table" then
						local id = text_value(row.id) or text_value(row.model)
						if id then
							local name = text_value(row.name)
							table.insert(models, {act = "model", value = id, label = name and (name ~= id and (name .. " · " .. id) or name) or id, detail = row.effort})
						end
					end
				end
				if old_model then table.insert(models, 1, {act = "model", value = old_model, label = "Current model · " .. old_model}) end
				table.insert(models, {act = "model", custom = true, label = "Custom model ID…"})
				model_cx:pick({placeholder = "Overseer model", items = models}):next(function(model_choice, _, effort_cx)
					if not model_choice or not focus_unchanged(scope, effort_cx) then return end
					local function pick_effort(model, pick_cx)
						local efforts = {{act = "effort", label = "Default effort"}}
						local seen = {}
						for _, effort in ipairs(overseer.catalog_efforts(catalog, model)) do
							local value = type(effort) == "table"
								and (text_value(effort.id) or text_value(effort.name) or text_value(effort.value)) or text_value(effort)
							if value and not seen[value] then
								seen[value] = true
								table.insert(efforts, {act = "effort", value = value, label = value})
							end
						end
						if model == old_model and old_effort and not seen[old_effort] then
							table.insert(efforts, 2, {act = "effort", value = old_effort, label = "Current effort · " .. old_effort})
						end
						pick_cx:pick({placeholder = "Overseer effort", items = efforts}):next(function(effort_choice, _, final_cx)
							if not effort_choice or not focus_unchanged(scope, final_cx) then return end
							if not same_agent then cfg.workspace = nil end
							cfg.backend, cfg.agent, cfg.model, cfg.effort = "acp", agent_id, model, effort_choice.value
							overseer.configure(scope, b, snapshot, cfg, final_cx)
						end)
					end
					if model_choice.custom then
						effort_cx:prompt({placeholder = "Overseer model ID", value = old_model or "", action = "use"}):next(function(text, _, custom_cx)
							if not custom_cx or text == nil or not focus_unchanged(scope, custom_cx) then return end
							local trimmed = string.match(text, "^%s*(.-)%s*$") or ""
							if trimmed == "" then custom_cx:toast("error", "Overseer", "A model is required"); return end
							pick_effort(trimmed, custom_cx)
						end)
					else
						pick_effort(model_choice.value, effort_cx)
					end
				end)
			end)
		end)
	end)
end
function overseer.pick_scope(scope, b, snapshot, cfg, cx)
	local workers = snapshot.workers or {}
	cx:pick({placeholder = "Overseer scope", items = {
		{value = "fleet", label = "Fleet", detail = "Coordinator and all its workers"},
		{value = "session", label = "This session", detail = "Coordinator only"},
		{value = "worker", label = "One worker", detail = #workers > 0 and "Watch a single worker" or "No workers in this session"},
	}}):next(function(choice, _, next_cx)
		if not choice or not focus_unchanged(scope, next_cx) then return end
		if choice.value == "worker" then
			if #workers == 0 then next_cx:toast("info", "Overseer", "No workers in this session"); return end
			local items = {}
			for _, worker in ipairs(workers) do
				if type(worker) == "table" and text_value(worker.id) then
					table.insert(items, {act = "worker", worker = worker, label = clip(text_value(worker.name) or worker.id), detail = worker.id})
				end
			end
			if #items == 0 then next_cx:toast("info", "Overseer", "No workers in this session"); return end
			next_cx:pick({placeholder = "Overseer worker", items = items}):next(function(worker_choice, _, worker_cx)
				if not worker_choice or not focus_unchanged(scope, worker_cx) then return end
				cfg.scope, cfg.workerId = "worker", worker_choice.worker.id
				overseer.configure(scope, b, snapshot, cfg, worker_cx)
			end)
		else
			cfg.scope, cfg.workerId = choice.value, nil
			overseer.configure(scope, b, snapshot, cfg, next_cx)
		end
	end)
end
function overseer.pick_rules(scope, cfg, cx, back)
	local rules = {"test-tampering", "benchmark-mismatch", "premature-completion", "retries", "conflicting-edits", "drift"}
	local selected = table.clone(cfg.rules or rules)
	local function pick(context)
		local items = {{act = "done", label = "Done"}, {act = "all", label = "Use all rules"}}
		for _, rule in ipairs(rules) do
			table.insert(items, {value = rule, label = string.gsub(rule, "-", " "), detail = table.find(selected, rule) and "On" or "Off"})
		end
		context:pick({placeholder = "Overseer rules", items = items}):next(function(choice, _, next_cx)
			if not choice or not focus_unchanged(scope, next_cx) then return end
			if choice.act == "all" or choice.act == "done" then
				cfg.rules = choice.act == "done" and #selected < #rules and selected or nil
				back(next_cx)
				return
			end
			local index = table.find(selected, choice.value)
			if not index then table.insert(selected, choice.value)
			elseif #selected > 1 then table.remove(selected, index)
			else next_cx:toast("info", "Overseer", "Keep at least one rule enabled") end
			pick(next_cx)
		end)
	end
	pick(cx)
end
function overseer.advanced(scope, b, snapshot, cfg, cx)
	local items = {
		{act = "done", label = "Done"},
		{act = "cadence", label = "Review cadence…", detail = cfg.cadence},
		{act = "calls", label = "Call limit…", detail = cfg.maxCalls and tostring(cfg.maxCalls) or "Unlimited"},
		{act = "rules", label = "Rules…", detail = cfg.rules and table.concat(cfg.rules, ", ") or "All rules"},
	}
	if cfg.mode == "steer" or cfg.mode == "enforce" then
		table.insert(items, {act = "guards", label = cfg.mode == "enforce" and "Disable guards" or "Enable guards",
			detail = "Block tool calls that fail deterministic checks"})
	end
	local function back(next_cx) overseer.advanced(scope, b, snapshot, cfg, next_cx) end
	cx:pick({placeholder = "Advanced settings", items = items}):next(function(choice, _, next_cx)
		if not choice or not focus_unchanged(scope, next_cx) then return end
		if choice.act == "done" then overseer.configure(scope, b, snapshot, cfg, next_cx)
		elseif choice.act == "guards" then
			cfg.mode = cfg.mode == "enforce" and "steer" or "enforce"
			back(next_cx)
		elseif choice.act == "rules" then overseer.pick_rules(scope, cfg, next_cx, back)
		elseif choice.act == "cadence" then
			next_cx:pick({placeholder = "Review cadence", items = {
				{value = "checkpoints", label = "Checkpoints", detail = "Recommended"},
				{value = "completion", label = "On completion", detail = "When a worker or turn finishes"},
				{value = "continuous", label = "Continuous", detail = "As evidence arrives"},
				{value = "manual", label = "Manual", detail = "Only when you ask"},
			}}):next(function(cadence, _, context)
				if not cadence or not focus_unchanged(scope, context) then return end
				cfg.cadence = cadence.value
				back(context)
			end)
		elseif choice.act == "calls" then
			next_cx:prompt({placeholder = "Maximum calls (blank for unlimited)", value = tostring(cfg.maxCalls or ""), action = "use"}):next(function(text, _, context)
				if not text or not focus_unchanged(scope, context) then return end
				local value = string.match(text, "^%s*(.-)%s*$")
				local calls = tonumber(value)
				if value ~= "" and (not calls or calls < 0 or calls == math.huge or calls ~= math.floor(calls)) then
					context:toast("error", "Overseer", "Enter a whole number of zero or more")
				else cfg.maxCalls = calls end
				back(context)
			end)
		end
	end)
end
function overseer.configure(scope, b, snapshot, cfg, cx)
	local mode = overseer.modes[cfg.mode]
	local items = {
		{act = "save", label = snapshot.config and "Save changes" or ("Enable " .. mode)},
		{act = "steer", label = "Autopilot", detail = "Send corrections automatically"},
		{act = "advise", label = "Snitch", detail = "Notify me without sending corrections"},
		{act = "scope", label = "Scope…", detail = "Fleet, this session or one worker"},
		{act = "acp", label = "Harness, model and effort…", detail = "Choose a reviewer and see its access requirements"},
		{act = "advanced", label = "Advanced…", detail = "Review cadence, call limit, rules and Autopilot guards"},
	}
	if cfg.backend == "acp" then
		if overseer.supports_evidence(cfg.agent) then
			table.insert(items, cfg.workspace == true
				and {act = "access", label = "Use evidence only", detail = "Review redacted evidence without tools"}
				or {act = "access", label = "Allow workspace access", detail = "Let the reviewer inspect project files and send data to its provider"})
		else
			cfg.workspace = true
		end
		table.insert(items, {act = "local", label = "Use local rules", detail = "Check locally without a model"})
	end
	local summary = overseer.summary({config = cfg})
	if overseer.needs_consent(snapshot.config, cfg) then
		local action = snapshot.config and "Save & share" or "Enable & share"
		items[1].label = action .. " · " .. summary
		items[1].detail = "Redacted evidence leaves this machine for the reviewer's provider."
		if cfg.workspace then
			local tools = string.lower(cfg.agent) == "omp" and "omp Auto approves all tool calls, including commands and edits."
				or "Auto may run commands and edit files under the harness policy."
			items[1].detail = "Unredacted project files may reach the provider. " .. tools
		end
	else
		items[1].detail = summary
	end
	cx:pick({placeholder = "Overseer · " .. mode, items = items}):next(function(choice, _, next_cx)
		if not choice or not focus_unchanged(scope, next_cx) then return end
		local act = choice.act
		if act == "save" then overseer.save_config(scope, b, cfg, next_cx); return end
		if act == "scope" then overseer.pick_scope(scope, b, snapshot, cfg, next_cx); return end
		if act == "acp" then overseer.configure_acp(scope, b, snapshot, cfg, next_cx); return end
		if act == "advanced" then overseer.advanced(scope, b, snapshot, cfg, next_cx); return end
		if act == "local" then cfg.backend, cfg.model, cfg.agent, cfg.effort, cfg.workspace = "local", "rules", nil, nil, nil
		elseif act == "access" then cfg.workspace = cfg.workspace ~= true or nil
		else cfg.mode = act end
		overseer.configure(scope, b, snapshot, cfg, next_cx)
	end)
end
function overseer.history(scope, b, offset, cx)
	overseer.load(scope, b, offset, function(snapshot, next_cx)
		local history = type(snapshot.history) == "table" and snapshot.history or {}
		local items = {}
		if offset > 0 then table.insert(items, {act = "page", page = math.max(0, offset - 20), label = "Newer history"}) end
		for _, decision in ipairs(history) do
			if type(decision) == "table" and text_value(decision.id) then
				local message = text_value(decision.message) or "Overseer finding"
				local label = tostring(decision.rule or "finding") .. " · " .. clip(message)
				local detail = (text_value(decision.workerId) or "session") .. " · " .. (text_value(decision.model) or "")
					.. " · " .. (text_value(decision.action) or "")
				table.insert(items, {act = "decision", decision = decision, label = label, detail = clip(detail)})
			end
		end
		if #history >= 20 then table.insert(items, {act = "page", page = offset + 20, label = "Older history"}) end
		table.insert(items, {act = "back", label = "Back to Overseer"})
		if #history == 0 then
			next_cx:toast("info", "Overseer", offset > 0 and "No older Overseer decisions" or "No Overseer decisions yet")
		end
		next_cx:pick({placeholder = "Overseer history", items = items}):next(function(choice, _, pick_cx)
			if not choice or not focus_unchanged(scope, pick_cx) then return end
			if choice.act == "page" then overseer.history(scope, b, choice.page, pick_cx)
			elseif choice.act == "decision" then
				local decision = choice.decision
				if decision.generation ~= snapshot.generation then
					pick_cx:toast("info", "Overseer", "Decision is stale")
				elseif decision.action ~= "pending" and decision.action ~= "blocked" then
					pick_cx:toast("info", "Overseer", "Decision is final")
				else
					overseer.decision(scope, b, decision, offset, snapshot, pick_cx)
				end
			elseif choice.act == "back" then
				overseer.load(scope, b, 0, function(loaded, back_cx) overseer.menu(scope, b, loaded, back_cx) end)
			end
		end)
	end)
end
function overseer.decision(scope, b, decision, offset, snapshot, cx)
	local message = text_value(decision.message) or "Overseer finding"
	local configured = type(snapshot.config) == "table" and snapshot.state ~= "paused"
	local pending = decision.action == "pending"
	local blocked = decision.action == "blocked"
	local items = {
		{act = "dismiss", label = "Dismiss", detail = clip("Dismiss this finding: " .. message)},
	}
	if pending and configured then
		table.insert(items, {act = "send", label = "Edit & send…", detail = "Send an edited intervention"})
		if text_value(decision.workerId) then
			table.insert(items, {act = "interrupt", label = "Interrupt (confirmed)", detail = "Interrupt the monitored worker"})
		end
	elseif blocked and configured then
		table.insert(items, {act = "override", label = "Override (confirmed)", detail = "Override this blocked finding for the current revision"})
	end
	table.insert(items, {act = "back", label = "Back to history"})
	cx:pick({placeholder = clip(tostring(decision.rule or "Finding") .. " · " .. message), items = items}):next(function(choice, _, next_cx)
		if not choice or not focus_unchanged(scope, next_cx) then return end
		local stale = decision.generation ~= snapshot.generation
		if choice.act == "dismiss" then
			if stale or (decision.action ~= "pending" and decision.action ~= "blocked") then
				next_cx:toast("info", "Overseer", stale and "Decision is stale" or "Decision is final")
				return
			end
			overseer.action(scope, b, {action = "dismiss", id = decision.id}, next_cx, function(_, done_cx)
				done_cx:toast("success", "Decision dismissed")
			end)
		elseif choice.act == "send" then
			if stale or not pending or not configured then
				next_cx:toast("info", "Overseer", stale and "Decision is stale" or "Decision is not actionable")
				return
			end
			next_cx:prompt({placeholder = "Intervention text", value = message, action = "send"}):next(function(text, _, prompt_cx)
				if not prompt_cx or text == nil or not focus_unchanged(scope, prompt_cx) then return end
				local trimmed = string.match(text, "^%s*(.-)%s*$") or ""
				if trimmed == "" then prompt_cx:toast("error", "Overseer", "Intervention text is required"); return end
				overseer.action(scope, b, {action = "send", id = decision.id, text = trimmed, confirmed = true}, prompt_cx, function(next_snapshot, done_cx)
					local outcome = overseer.delivery(next_snapshot, decision.id)
					local kind, title = overseer.delivery_toast("intervention", outcome)
					done_cx:toast(kind, title, overseer.summary(next_snapshot))
				end)
			end)
		elseif choice.act == "override" then
			if stale or not blocked or not configured then
				next_cx:toast("info", "Overseer", stale and "Decision is stale" or "Decision is not actionable")
				return
			end
			confirm(next_cx, "Override this Overseer finding?", "Override", clip(message), function(confirm_cx)
				if not focus_unchanged(scope, confirm_cx) then return end
				overseer.action(scope, b, {action = "override", id = decision.id, confirmed = true}, confirm_cx, function(_, done_cx)
					done_cx:toast("success", "Overseer override applied")
				end)
			end)
		elseif choice.act == "interrupt" then
			if stale or not pending or not configured or not text_value(decision.workerId) then
				next_cx:toast("info", "Overseer", stale and "Decision is stale" or "Decision is not actionable")
				return
			end
			confirm(next_cx, "Interrupt the monitored target?", "Interrupt", clip(message), function(confirm_cx)
				if not focus_unchanged(scope, confirm_cx) then return end
				overseer.action(scope, b, {action = "interrupt", id = decision.id, confirmed = true}, confirm_cx, function(next_snapshot, done_cx)
					local outcome = overseer.delivery(next_snapshot, decision.id)
					local kind, title = overseer.delivery_toast("interrupt", outcome)
					done_cx:toast(kind, title, overseer.summary(next_snapshot))
				end)
			end)
		elseif choice.act == "back" then
			overseer.history(scope, b, offset or 0, next_cx)
		end
	end)
end
tern.command({id = "overseer", title = "Orchestration: Overseer…", icon = "eye",
	description = "Configure, pause, review and inspect optional session and fleet supervision.", run = function(cx) overseer.open(cx) end})
local function boot(cx)
	if booted or stopped or not cx then return end
	local ok, key = pcall(function() return cx:window_key() end)
	if not ok or not valid_window_key(key) then return end
	window_key = key
	booted = true
	remember_target(cx)
	sync_widget_card_css(last_focused_pane)
	ensure_mcp_registered(cx)
	sync_panes(cx)
	backoff = 200
	tern.timer(backoff, connect)
end
tern.on("window_start", boot)
-- Reloads replace the plugin VM without firing window_start again.
tern.timer(0, boot)
tern.on("focus", function(_, cx)
	focus_epoch += 1
	local pane, info = remember_target(cx)
	if pane then clear_pane_notices(cx, last_focused_pane, false) end
	chat_pins.flush_pending(cx)
	if pane and update_pane_icon(cx, last_focused_pane, info) then render_pane_icons() end
	if focused_panel then tern.timer(0, refresh_panels) end
	if widget_page ~= 1 or widget_detail then
		widget_page, widget_detail = 1, nil
		refresh_widget_ui()
	elseif focused_panel then
		tern.chrome.refresh()
	end
end)
local function sync_event_pane(ev, cx)
	local info = cx.session:pane(ev.pane)
	if update_pane_icon(cx, pane_key(ev.pane), info, agent_lookup(cx)) then render_pane_icons() end
	return info
end
tern.on("pane_created", function(ev, cx)
	local info = sync_event_pane(ev, cx)
	adopt_pane(cx, pane_key(ev.pane), info)
	chat_pins.flush_pending(cx)
end)
tern.on("agent_state", function(ev, cx)
	local pane = pane_key(ev.pane)
	local state = ev.new or ev.state
	if state ~= "idle" then inflight_until[pane] = nil end
	local delivery_error
	if state == "exited" then
		observe_queued(pane, "exited")
	else
		local _, live, err, row = wake_agent(pane, cx)
		delivery_error = err
		if queued_wakes[pane] and (state == "idle" or state == "waiting_input" or queued_wakes[pane].legacy_until and state == "working") then
			observe_queued(pane, live, false, err, row)
		end
	end
	if pending_wakes[pane] and (state == "idle" or state == "working" or (state == "waiting_input" and delivery_error and needs_recheck(pane))) then schedule_recheck(pane, 0) end
	sync_event_pane(ev, cx)
	post_event("agent_state", ev)
end)
tern.on("agent_finished", function(ev, cx)
	local pane = pane_key(ev.pane)
	if queued_wakes[pane] then
		if ev.result == "exited" or ev.result == "closed" then
			observe_queued(pane, "exited")
		elseif ev.result == "done" or ev.result == "failed" then
			local _, live, delivery_error, row = wake_agent(pane, cx)
			observe_queued(pane, live, true, delivery_error, row)
			if not delivery_error then schedule_recheck(pane, 0) end
		end
	end
	post_event("agent_finished", ev)
end)
pcall(tern.on, "notification_action", function(ev, cx)
	if not ev or type(ev.id) ~= "string" or string.sub(ev.id, 1, 5) ~= "orch:" then return end
	if ev.pane and cx and cx.session and type(cx.session.clear_alert) == "function" then
		pcall(function() cx.session:clear_alert(ev.pane) end)
	end
end)
tern.on("pane_closed", function(ev, cx)
	local pane = pane_key(ev.pane)
	clear_pane_notices(cx, pane, true)
	cancel_adoption(pane)
	chat_pins.panes[pane] = nil
	chat_pins.drop_pending(pane, nil)
	chat_pins.clear_worker(cx, pane)
	widget_canvases[pane] = nil
	widget_browsers[pane] = nil
	for owner, block in pairs(widget_browsers) do
		if pane_key(block) == pane then widget_browsers[owner] = nil end
	end
	pending_wakes[pane], queued_wakes[pane], validating[pane], inflight_until[pane] = nil, nil, nil, nil
	for key, failed in pairs(failed_wakes) do
		if failed.pane == pane then failed_wakes[key] = nil end
	end
	if recheck_pending[pane] then
		recheck_pending[pane].timer:cancel()
		recheck_pending[pane] = nil
	end
	if update_pane_icon(cx, pane, nil) then render_pane_icons() end
	post_event("pane_closed", ev)
end)
tern.css("orch-widgets", [[
.sf-card[data-role="orch.widget"] .sf-chart:not([data-kind="spark"]) {
	--ph: 220px;
	--ring: 144px;
	width: 100%;
	margin: 6px auto 2px;
}
.sf-card[data-role="orch.widget"] .sf-chart:not([data-kind="spark"]):not([data-kind="heatmap"]) {
	max-width: 680px;
}
.sf-card[data-role="orch.widget"] .sf-chart[data-size="sm"]:not([data-kind="spark"]) {
	--ph: 140px;
	--ring: 104px;
}
.sf-card[data-role="orch.widget"] .sf-chart[data-size="sm"]:not([data-kind="spark"]):not([data-kind="heatmap"]) {
	max-width: 520px;
}
.sf-card[data-role="orch.widget"] .sf-chart[data-size="lg"]:not([data-kind="spark"]) {
	--ph: 280px;
	--ring: 180px;
}
.sf-card[data-role="orch.widget"] .sf-chart[data-size="lg"]:not([data-kind="spark"]):not([data-kind="heatmap"]) {
	max-width: 780px;
}
.sf-card[data-role="orch.widget"] .sf-chart[data-kind="bars"] .bars {
	min-height: 150px;
}
.sf-card[data-role="orch.widget"] .sf-chart[data-kind="bars"][data-size="sm"] .bars {
	min-height: 96px;
}
.sf-card[data-role="orch.widget"] .sf-chart[data-kind="bars"][data-size="lg"] .bars {
	min-height: 210px;
}
.sf-col:is([data-role="omp.approval"], [data-role="omp.dock.dialog"]) > .sf-row[data-role="omp.actions"]:last-child {
	flex-wrap: wrap !important;
	row-gap: 6px;
}
.sf-col:is([data-role="omp.approval"], [data-role="omp.dock.dialog"]) > .sf-row[data-role="omp.actions"]:last-child > .sf-button[data-role="omp.btn"] {
	max-width: 100%;
	height: auto;
	min-height: 28px;
	padding-block: 5px;
	white-space: normal;
	text-align: left;
}
#widgetbar .wg[data-plugin="tern-orchestration"][data-tone="live"],
.wg-pv .wg[data-plugin="tern-orchestration"][data-tone="live"],
.wg-ghost .wg[data-plugin="tern-orchestration"][data-tone="live"] {
	color: var(--live-ink, var(--live));
	--wg-fill: var(--live);
}
]])
local function render_worker_widget(pane)
	local active = widget.active
	local peak = math.max(1, activity_peak())
	local series = {}
	for _, sample in ipairs(activity_samples) do table.insert(series, sample.count / peak) end
	local text, tone = "Workers", "muted"
	if active > 0 or widget.interrupted > 0 or #widget.detached > 0 then
		text = active > 0 and (tostring(active) .. " live") or ""
		if widget.interrupted > 0 then
			text ..= (active > 0 and " · " or "") .. tostring(widget.interrupted) .. " interrupted"
		elseif active == 0 then
			text = "Workers · Detached"
		end
		tone = widget.warn and "warn" or active > 0 and "live" or "accent"
	end
	return {
		text = text,
		tone = tone,
		value = math.clamp((active + widget.interrupted) / math.max(4, peak), 0, 1),
		series = series,
		card = (widget_card_layout(pane_key(pane and pane.pane))),
	}
end
tern.chrome.widget("worker", {
	name = "Workers", description = "Tern orchestration workers", icon = "mark",
	styles = {"text", "graph", "ring", "bar"}, render = render_worker_widget,
})
tern.on("unload", function(_, cx)
	stopped = true
	for _, worker in pairs(seen_workers or {}) do remove_worker_notice(cx, worker) end
	for pane in pairs(overseer.alerts) do overseer.clear_alert(cx, pane) end
	reset_adoptions()
	for pane in pairs(chat_pins.panes) do clear_pin(cx, tonumber(pane)) end
	for pane in pairs(chat_pins.workers) do chat_pins.clear_worker(cx, tonumber(pane)) end
	chat_pins.pending = {}
end)
