local unloaded = false
local broker_timer = nil
local windows = tern.runtime.os == "windows"
local root = tern.fs.exists(tern.plugin.dir .. "/src/cli.ts") and tern.plugin.dir or (tern.plugin.dir .. "/..")
local cli = windows and (string.gsub(root, "/", "\\") .. "\\src\\cli.ts") or (root .. "/src/cli.ts")
local shims = windows and (string.gsub(root, "/", "\\") .. "\\shims") or (root .. "/shims")
local function broker_path() return tern.plugin.data .. "/broker.json" end
local function find_bun()
	local configured = tern.getenv("TERN_ORCH_BUN")
	if configured and configured ~= "" then return configured end
	if windows then
		local appdata = tern.getenv("APPDATA")
		if appdata then
			local bundled = appdata .. "/npm/node_modules/bun/bin/bun.exe"
			if tern.fs.exists(bundled) then return bundled end
		end
	end
	return "bun"
end
local function find_python()
	local configured = tern.getenv("TERN_ORCH_PYTHON")
	if configured and configured ~= "" then return configured end
	if windows then
		local localappdata = tern.getenv("LOCALAPPDATA")
		if localappdata then
			local standard = localappdata .. "/Programs/Python/Python312/python.exe"
			if tern.fs.exists(standard) then return standard end
		end
	end
	return "python"
end
local function ensure_broker()
	broker_timer = nil
	if unloaded then return end
	local function again(delay)
		if not unloaded then broker_timer = tern.timer(delay, ensure_broker) end
	end
	local ok, err = pcall(tern.process.run, {find_bun(), "run", cli, "ensure-broker", "--data-dir", tern.plugin.data}, {timeout_ms = 15000}, function(result)
		if result.status ~= 0 then tern.log.warn("broker", result.stderr or "ensure-broker failed") end
		again(result.status == 0 and 60000 or 5000)
	end)
	if not ok then
		tern.log.warn("broker", tostring(err))
		again(5000)
	end
end
ensure_broker()
local function basename(p) return string.lower(string.match(p, "([^/\\]+)$") or p) end
local function is_tern(program)
	local b = basename(program)
	return b == "tern" or b == "tern.exe" or b == "tern.com"
end
local function is_omp(program)
	local b = basename(program)
	return b == "omp" or b == "omp.exe" or b == "omp.cmd"
end
local function path_key(path)
	if windows then path = string.lower(string.gsub(path, "\\", "/")) end
	local root = windows and (string.match(path, "^%a:/") or string.match(path, "^//[^/]+/[^/]+/"))
	root = root or string.match(path, "^/") or ""
	local parts = {}
	for part in string.gmatch(string.sub(path, #root + 1), "[^/]+") do
		if part == ".." then
			if #parts > 0 and parts[#parts] ~= ".." then
				table.remove(parts)
			elseif root == "" then
				table.insert(parts, part)
			end
		elseif part ~= "." then
			table.insert(parts, part)
		end
	end
	return root .. table.concat(parts, "/")
end
local function directory_key(path)
	path = string.gsub(path, '^"(.*)"$', "%1")
	return path_key(path)
end
local function emoji_shims(env)
	local base = string.match(path_key(env.TERN_EMOJI_LAUNCHER or ""), "^(.+)/[^/]+/[^/]+$")
	return base and base .. "/shims"
end
local function is_shim(program, env)
	local dir = string.match(path_key(program), "^(.+)/[^/]+$")
	return dir and (dir == path_key(shims) or dir == emoji_shims(env))
end
local function real_omp(program, env)
	if string.find(program, "[/\\]") and not is_shim(program, env) then return program end
	local configured = env.TERN_OMP_BIN or tern.getenv("TERN_OMP_BIN")
	if configured and configured ~= "" and not is_shim(configured, env) then return configured end
	return windows and "omp.exe" or "omp"
end
local function console_tern(program, fallback)
	if not string.find(program, "[/\\]") then program = fallback end
	if windows and basename(program) == "tern.exe" then return string.sub(program, 1, -5) .. ".com" end
	return program
end
local function configured_tern(env)
	for _, key in ipairs({"TERN_EMOJI_REAL_TERN", "TERN_ORCH_REAL_TERN", "TERN_EXE"}) do
		local file = env[key] or tern.getenv(key)
		if file and string.find(file, "[/\\]") and not is_shim(file, env) then return console_tern(file, file) end
	end
	local localappdata = windows and tern.getenv("LOCALAPPDATA")
	return localappdata and localappdata .. "/Programs/Tern/tern.com" or "tern"
end
local function wraps_agent(arg, excluded)
	local agent = string.match(arg or "", "^([^:]+)")
	if not agent then return false end
	for id in string.gmatch(excluded, "[^,%s]+") do
		if string.lower(id) == string.lower(agent) then return false end
	end
	return true
end
local function words_set(words)
	local set = {}
	for word in string.gmatch(words, "%S+") do set[word] = true end
	return set
end
local omp_commands = words_set("acp agents anonymize auth auth-broker auth-gateway bash bench browser-relay cleanse clip collab commit completions compress config debug dry-balance find gallery gc git grep grievances if-bench images install join login models mv play plugin predict ps read render render-system say search secrets session setup sh share shell size-bench skill spot ssh stats stream tiny-models token toks ttsr update usage wm-bench worktree zsh")
local omp_value_flags = words_set("--model --smol --slow --plan --preset --goal --prewalk-into --plan-yolo-into --provider --api-key --system-prompt --system-prompt-template --append-system-prompt --agent-name --profile --cwd --config --add-dir --resume -r --restore --fork --session-dir --session-id --models --tools --thinking --service-tier --hook --extension -e --skills --skill --only-mcp --spinner-interval --max-fps --motion --prepaint --max-time --warn-cost --max-cost --approval-mode --plugin-dir --effort")
local omp_noninteractive_flags = words_set("-p --print -h --help -v -V --version --export --alias --mode --output-schema --output-schema-mode")
local typed_commands = words_set("exec e acp mcp auth login logout config doctor update upgrade install uninstall plugin plugins completion completions setup-token app-server apply review cloud sandbox debug features init help version")
local typed_value_flags = words_set("--model -m --effort --mode --add-dir --cwd -C --resume -r --config -c --permission-mode --system-prompt --append-system-prompt")
local typed_noninteractive_flags = words_set("-p --print -h --help -v -V --version --acp --output-format --input-format --sdk-url")
local function interactive(args, typed)
	local commands = typed and typed_commands or omp_commands
	local values = typed and typed_value_flags or omp_value_flags
	local batch = typed and typed_noninteractive_flags or omp_noninteractive_flags
	local positional = false
	local i = typed and 3 or 1
	while i <= #args do
		local arg = args[i]
		if arg == "--" then break end
		local option = string.match(arg, "^([^=]+)=") or arg
		if batch[option] then return false end
		if string.sub(arg, 1, 1) == "-" then
			if values[arg] and args[i + 1] and string.sub(args[i + 1], 1, 1) ~= "-" then i += 1 end
		elseif not positional then
			if commands[string.lower(arg)] then return false end
			positional = true
		end
		i += 1
	end
	return true
end
local function session_flag(arg)
	return arg == "--resume" or arg == "--restore" or arg == "--fork"
end
local acp_values = words_set("--model --mode --prompt --add-dir --handoff --effort --orch-effort")
local function acp_agent(args, session, emoji)
	if args[1] ~= "acp" then return nil end
	local agent
	local i = 2
	while i <= #args do
		local arg = args[i]
		if arg == "--" then break end
		local typed = string.match(arg, "^%-%-typed=(.+)$")
		if typed then
			if emoji and (i ~= 2 or not interactive(args, true)) then return nil end
			return typed
		end
		local flag, value = string.match(arg, "^([^=]+)=(.*)$")
		flag = flag or arg
		if string.sub(arg, 1, 1) ~= "-" then
			if not emoji then return arg end
			agent = agent or arg
		elseif session_flag(flag) or acp_values[flag] then
			if not value then
				i += 1
				value = args[i]
				if emoji and (not value or value == "--") then return nil end
			end
			if session_flag(flag) then session = value or session end
		elseif emoji and flag ~= "--continue" and flag ~= "--sessions" then
			return nil
		end
		i += 1
	end
	if agent then return agent end
	if emoji and not string.match(session or "", "^[^:]+:.+$") then return nil end
	return session
end
local reserved_shims = words_set(". .. tern tern.cmd codex claude copilot agy omp vibe")
local function sync_custom_shims()
	local home = tern.getenv(windows and "USERPROFILE" or "HOME")
	local config = windows and tern.getenv("APPDATA") or (not windows and tern.getenv("XDG_CONFIG_HOME"))
	if not config or config == "" then config = home and (home .. (windows and "/AppData/Roaming" or "/.config")) end
	if not config then return end
	local ok, text = pcall(tern.fs.read, config .. (windows and "/Tern/settings.json" or "/tern/settings.json"), 1048576)
	if not ok then return end
	local decoded, settings = pcall(tern.json.decode, (string.gsub(text, "^\239\187\191", "")))
	if not decoded or type(settings) ~= "table" or type(settings.agents) ~= "table" then return end
	local custom = settings.agents.custom
	if type(custom) ~= "table" then return end
	local extension = windows and ".cmd" or ""
	local template = tern.fs.read(shims .. "/codex" .. extension, 65536)
	for _, agent in ipairs(custom) do
		if type(agent) == "table" and agent.enabled ~= false and type(agent.command) == "string" and agent.command ~= ""
			and type(agent.id) == "string" and string.match(agent.id, "^[A-Za-z0-9._-]+$") then
			local id = string.lower(agent.id)
			local path = shims .. "/" .. agent.id .. extension
			if not reserved_shims[id] and not tern.fs.exists(path) then
				local written, err = pcall(tern.fs.write, path, template)
				if not written then tern.log.warn("custom agent shim", id, tostring(err)) end
				if written and not windows then tern.process.run({"chmod", "+x", path}, function() end) end
			end
		end
	end
end
local synced, sync_error = pcall(sync_custom_shims)
if not synced then tern.log.warn("custom agent shims", tostring(sync_error)) end
local function sync_omp_extension()
	local omp_dir = tern.getenv("PI_CODING_AGENT_DIR")
	if not omp_dir or omp_dir == "" then
		local home = tern.getenv(windows and "USERPROFILE" or "HOME")
		if not home or home == "" then return end
		omp_dir = home .. "/.omp/agent"
	end
	if not tern.fs.exists(omp_dir) then return end
	local extensions = omp_dir .. "/extensions"
	local path = extensions .. "/tern-orchestration.ts"
	local text = tern.fs.read(root .. "/omp-extension/tern-orchestration.ts", 1048576)
	if tern.fs.exists(path) and tern.fs.read(path, 1048576) == text then return end
	if not tern.fs.exists(extensions) then tern.fs.mkdir(extensions) end
	tern.fs.write(path, text)
end
local omp_synced, omp_sync_error = pcall(sync_omp_extension)
if not omp_synced then tern.log.warn("omp extension", tostring(omp_sync_error)) end
local function owns_visuals_skill(current)
	local header = string.match(current .. "\n", "^%-%-%-\r?\n(.-)\r?\n%-%-%-\r?\n")
	if not header or string.match(header .. "\n", "^%-%-%-\r?\n") then return false end
	return string.find("\n" .. header .. "\n", "\n  managed%-by: tern%-orchestration\r?\n") ~= nil
end
local function sync_skill(name, source)
	local home = tern.getenv(windows and "USERPROFILE" or "HOME")
	if not home or home == "" then return end
	local disabled = name == "tern-visuals" and tern.getenv("TERN_ORCH_VISUALS") == "0"
	local text = not disabled and tern.fs.read(root .. source, 1048576)
	local function sync(base)
		local dir = base .. "/skills/" .. name
		local path = dir .. "/SKILL.md"
		if tern.fs.exists(path) then
			local current = tern.fs.read(path, 1048576)
			if current == text then return end
			if name == "tern-visuals" and not owns_visuals_skill(current) then return end
			if disabled then tern.fs.remove(path) end
		end
		if disabled then return end
		tern.fs.mkdir(dir)
		tern.fs.write(path, text)
	end
	sync(home .. "/.agents")
	local gemini = home .. "/.gemini/config"
	if tern.fs.exists(gemini) then sync(gemini) end
end
local skill_synced, skill_sync_error = pcall(sync_skill, "tern-orchestration", "/skill/SKILL.md")
if not skill_synced then tern.log.warn("skill", tostring(skill_sync_error)) end
local visuals_synced, visuals_error = pcall(sync_skill, "tern-visuals", "/skill/visuals/SKILL.md")
if not visuals_synced then tern.log.warn("visuals skill", tostring(visuals_error)) end
tern.process.run({find_bun(), "run", cli, "sync-shell-hook"}, function() end)
local function prepend_shims(path, emoji_dir)
	local separator = windows and ";" or ":"
	local entries = {shims}
	local key = directory_key(shims)
	for entry in string.gmatch(path or "", "[^" .. separator .. "]+") do
		local dir = directory_key(entry)
		if dir ~= key and dir ~= emoji_dir then table.insert(entries, entry) end
	end
	return table.concat(entries, separator)
end
local function shell_kind(shell)
	shell = string.gsub(basename(shell), "%.exe$", "")
	if shell == "powershell" or shell == "pwsh" then return "powershell" end
	if shell == "cmd" then return "cmd" end
	if shell == "sh" or shell == "bash" or shell == "zsh" or shell == "dash" or shell == "ksh" or shell == "fish" then return "sh" end
end
local function command_words(command, shell)
	if string.find(command, "[\r\n]") then return nil end
	if shell == "cmd" and string.sub(command, 1, 2) == '""' and string.sub(command, -1) == '"' then command = string.sub(command, 2, -2) end
	if shell == "cmd" and string.find(command, "[%%!]") then return nil end
	local words = {}
	local start = 1
	while true do
		local pos = string.find(command, "%S", start)
		if not pos then break end
		local parts = {}
		while pos <= #command do
			local char = string.sub(command, pos, pos)
			if string.match(char, "%s") then break end
			if char == '"' or (char == "'" and shell ~= "cmd") then
				local first = pos + 1
				while true do
					local last = string.find(command, char, first, true)
					if not last then return nil end
					local part = string.sub(command, first, last - 1)
					if char == '"' and shell == "powershell" and string.find(part, "[`$]") then return nil end
					if char == '"' and shell == "sh" and string.find(part, "[`$\\]") then return nil end
					table.insert(parts, part)
					pos = last + 1
					if shell == "sh" or string.sub(command, pos, pos) ~= char then break end
					table.insert(parts, char)
					first = pos + 1
				end
			elseif shell == "sh" and char == "\\" then
				if pos == #command then return nil end
				table.insert(parts, string.sub(command, pos + 1, pos + 1))
				pos += 2
			else
				if string.find(char, "[|;<>`$()#*?%[%]{}~^]") or (char == "&" and not (shell == "powershell" and #words == 0 and #parts == 0 and string.match(string.sub(command, pos + 1), "^%s"))) then return nil end
				table.insert(parts, char)
				pos += 1
			end
		end
		table.insert(words, table.concat(parts))
		start = pos + 1
	end
	if words[1] == "&" then table.remove(words, 1) end
	local program = table.remove(words, 1)
	return program, words
end
local function shell_agent(program, args)
	local shell = shell_kind(program)
	if not shell then return program, args end
	for i = 1, #args - 1 do
		local opt = string.lower(args[i])
		if opt == "-c" or opt == "-lc" or opt == "-cl" or opt == "-command" or opt == "/c" then
			local command = args[i + 1]
			local suffix = {}
			if shell == "sh" and #args > i + 1 then
				if #args ~= i + 3 or args[i + 2] ~= "tern" then return nil end
				local param = basename(program) == "fish" and "%$argv%[2%]" or "%$1"
				local prefix, flag, tail = string.match(command, '^(.*) (%-%-%a+) "' .. param .. '"(.*)$')
				if not session_flag(flag) then return nil end
				command, suffix = prefix, {flag, args[i + 3]}
				if tail ~= "" then
					local token = string.match(tail, "^ %-%-handoff '([a-z0-9%-]+)'$")
					if not token then return nil end
					table.insert(suffix, "--handoff")
					table.insert(suffix, token)
				end
			else
				for j = i + 2, #args do table.insert(suffix, args[j]) end
			end
			local child, words = command_words(command, shell)
			if not child or not words then return nil end
			for _, arg in ipairs(suffix) do table.insert(words, arg) end
			return shell_agent(child, words)
		end
	end
	return nil
end
local function emoji_launcher(env)
	return env.TERN_EMOJI_BUN and env.TERN_EMOJI_BUN ~= "" and env.TERN_EMOJI_LAUNCHER and env.TERN_EMOJI_LAUNCHER ~= ""
end
local function agent_command(program, args, env)
	if not program then return nil end
	local emoji = emoji_launcher(env) and path_key(program) == path_key(env.TERN_EMOJI_BUN)
		and args[1] == "run" and args[2] and path_key(args[2]) == path_key(env.TERN_EMOJI_LAUNCHER)
		and args[3] == "--" and args[4] ~= nil
	if emoji then
		program, args = args[4], table.move(args, 5, #args, 1, {})
	end
	if is_omp(program) then return program, args, emoji end
	local shim = is_shim(program, env)
	if is_tern(program) or (shim and basename(program) == "tern.cmd") then
		return shim and "tern" or program, args, emoji
	end
	return nil
end
local function bypass(env)
	local function get(key) return env[key] or tern.getenv(key) end
	if get("TERN_ORCH_TSP_WRAPPED") == "1" or get("TERN_EMOJI_WRAPPED") == "1" or get("TERN_TSP") == "0" then return true end
	for _, key in ipairs({"TMUX", "STY", "ZELLIJ"}) do
		if (get(key) or "") ~= "" then return true end
	end
	return false
end
local function extract_effort(args)
	local effort
	local had_legacy = false
	local i = 2
	while i <= #args do
		local arg = args[i]
		local inline_effort = string.match(arg, "^%-%-effort=(.+)$")
		local inline_legacy = string.match(arg, "^%-%-orch%-effort=(.+)$")
		if inline_effort then
			effort = inline_effort
			i += 1
		elseif inline_legacy then
			effort = inline_legacy
			had_legacy = true
			args[i] = "--effort=" .. inline_legacy
			i += 1
		elseif arg == "--orch-effort" or arg == "--effort" then
			if args[i + 1] and not string.match(args[i + 1], "^%-%-") then
				if arg == "--orch-effort" then had_legacy = true end
				args[i] = "--effort"
				effort = args[i + 1]
				i += 2
			elseif arg == "--orch-effort" then
				had_legacy = true
				table.remove(args, i)
			else
				i += 1
			end
		elseif arg == "--" then
			break
		else
			if arg == "--model" or arg == "--mode" or arg == "--prompt" or arg == "--add-dir" or arg == "--handoff"
				or arg == "--resume" or arg == "--restore" or arg == "--fork" then i += 1 end
			i += 1
		end
	end
	return effort, had_legacy
end
local known_emoji = {}
local function mark_wrapped(env, emoji, acp)
	env.TERN_ORCH_TSP_WRAPPED = "1"
	if emoji then
		env.TERN_EMOJI_WRAPPED = "1"
		if acp then env.TERN_ACP = is_shim(acp, env) and env.TERN_ORCH_REAL_TERN or acp end
	end
end
tern.on("spawn", function(spec)
	local env = spec.env or {}
	spec.env = env
	env.TERN_ORCH_BROKER = broker_path()
	env.TERN_ORCH_BUN = find_bun()
	env.TERN_ORCH_CLI = cli
	env.TERN_ORCH_PYTHON = find_python()
	env.TERN_ORCH_REAL_TERN = configured_tern(env)
	env.TERN_PATH_PREPEND = prepend_shims(env.TERN_PATH_PREPEND or tern.getenv("TERN_PATH_PREPEND"), emoji_shims(env))
	if bypass(env) then return spec end
	local acp = env.TERN_ACP
	if acp and acp ~= "" then env.TERN_ACP = shims .. (windows and "\\tern.cmd" or "/tern") end

	local child, words = shell_agent(spec.program, spec.args or {})
	if emoji_launcher(env) then
		known_emoji = {TERN_EMOJI_BUN = env.TERN_EMOJI_BUN, TERN_EMOJI_LAUNCHER = env.TERN_EMOJI_LAUNCHER}
		if child and path_key(child) == path_key(env.TERN_ORCH_BUN) and words[1] == "run"
			and words[2] and path_key(words[2]) == path_key(cli) and words[3] == "tsp-wrap" then
			mark_wrapped(env, true, acp)
			return spec
		end
	end
	local program, args, emoji = agent_command(child, words, env)
	if not program then return spec end
	local excluded = env.TERN_ORCH_NO_WRAP_AGENTS or tern.getenv("TERN_ORCH_NO_WRAP_AGENTS") or ""
	if is_omp(program) then
		if (env.PI_TUI_NATIVE or tern.getenv("PI_TUI_NATIVE")) == "0" or not interactive(args) or not wraps_agent("omp", excluded) then return spec end
		program = real_omp(program, env)
	else
		if args[1] ~= "acp" then return spec end
		local agent = acp_agent(args, nil, emoji)
		local wrap = wraps_agent(agent, excluded)
		if emoji and not wrap then return spec end
		local effort, had_legacy = extract_effort(args)
		if effort and effort ~= "" then
			env.TERN_ORCH_EFFORT = effort
			if not wrap and string.lower(string.match(agent or "", "^([^:]+)") or "") == "codex" then
				local ok, config = pcall(tern.json.decode, env.CODEX_CONFIG or tern.getenv("CODEX_CONFIG") or "{}")
				if not ok or type(config) ~= "table" then config = {} end
				config.model_reasoning_effort = effort
				env.CODEX_CONFIG = tern.json.encode(config)
			end
		end
		program = console_tern(program, env.TERN_ORCH_REAL_TERN)
		if not wrap then
			if had_legacy then spec.program, spec.args = program, args end
			return spec
		end
	end
	spec.program = env.TERN_ORCH_BUN
	spec.args = table.move(args, 1, #args, 6, {"run", cli, "tsp-wrap", "--", program})
	mark_wrapped(env, emoji, acp)
	return spec
end)
tern.on("reopen", function(ev)
	if bypass({}) then return nil end
	if string.find(ev.command, "tsp-wrap", 1, true) then return nil end
	local shell = shell_kind(ev.shell) or (windows and "powershell" or "sh")
	local program, args = command_words(ev.command, shell)
	if not program then return nil end
	local env = {
		TERN_EMOJI_BUN = tern.getenv("TERN_EMOJI_BUN"),
		TERN_EMOJI_LAUNCHER = tern.getenv("TERN_EMOJI_LAUNCHER"),
	}
	if not emoji_launcher(env) then
		env.TERN_EMOJI_BUN, env.TERN_EMOJI_LAUNCHER = known_emoji.TERN_EMOJI_BUN, known_emoji.TERN_EMOJI_LAUNCHER
	end
	program, args = shell_agent(program, args)
	local emoji
	program, args, emoji = agent_command(program, args, env)
	if not program then return nil end
	local omp = is_omp(program)
	local agent, effort
	if omp then
		if tern.getenv("PI_TUI_NATIVE") == "0" or not interactive(args) then return nil end
		agent = "omp"
	elseif args[1] == "acp" then
		agent = acp_agent(args, ev.agent == "acp" and ev.session or nil, emoji)
		effort = extract_effort(args)
	else return nil end
	if not wraps_agent(agent, tern.getenv("TERN_ORCH_NO_WRAP_AGENTS") or "") then return nil end

	local cmd = shell == "cmd"
	local function quote(arg)
		if cmd then return '"' .. string.gsub(arg, '"', '""') .. '"' end
		return "'" .. string.gsub(arg, "'", shell == "powershell" and "''" or "'\\''") .. "'"
	end
	local parts = {find_bun(), "run", cli, "tsp-wrap"}
	if effort and effort ~= "" then
		table.insert(parts, "--orch-effort")
		table.insert(parts, effort)
	end
	table.insert(parts, "--")
	table.insert(parts, omp and real_omp(program, env) or console_tern(program, configured_tern(env)))
	for _, arg in ipairs(args) do table.insert(parts, arg) end
	for i, arg in ipairs(parts) do parts[i] = quote(arg) end
	return (shell == "powershell" and "& " or "") .. table.concat(parts, " ")
end)
local ui = tern.ui
local worker_tabs = {
	{id = "all", label = "Live"},
	{id = "history", label = "Recent"},
}
local worker_states = {
	Running = {status = "running", tone = "accent"},
	Queued = {status = "pending", tone = "muted"},
	Waiting = {status = "pending", tone = "pending"},
	Interrupted = {status = "aborted", tone = "warning"},
	Done = {status = "done", tone = "success"},
	Failed = {status = "failed", tone = "error"},
	Stopped = {status = "aborted", tone = "muted"},
}
local function worker_buttons(state, entry)
	local buttons = {}
	for _, action in ipairs(entry.actions) do
		local route = state.data.context .. "/" .. entry.id .. "/" .. action.id
		state.routes[route] = true
		table.insert(buttons, ui.button(action.label, {
			key = action.id, size = "sm", actions = {click = "worker=" .. route},
		}))
	end
	if #buttons == 0 then return nil end
	return ui.node("buttons", {label = entry.name or entry.label}, buttons)
end
local function worker_view(state, worker)
	local status = worker_states[worker.status]
	local stats = {tools = worker.tools}
	if status.status == "running" or status.status == "pending" then
		stats.age = worker.elapsed + math.floor(tern.now() - state.received)
	else
		stats.took = worker.elapsed
	end
	local harness = {ui.node("avatar", {icon = worker.icon, text = worker.agent, size = "sm"}), ui.text(ui.span(worker.agent, "strong"))}
	local meta = {}
	if worker.effort then table.insert(meta, ui.span(worker.effort, "muted")) end
	if worker.project then
		if #meta > 0 then table.insert(meta, ui.span(" · ", "muted")) end
		table.insert(meta, ui.span(worker.project, "muted"))
	end
	if #meta > 0 then
		table.insert(harness, ui.text(ui.span("·", "muted")))
		table.insert(harness, ui.text(meta))
	end
	local model_label = worker.modelLabel or worker.model
	local agent = ui.node("agent", {
		role = worker.modelIcon and model_label and ("orch.panel.model." .. string.gsub(worker.modelIcon, "[^%w%-]", "-")) or nil,
		name = worker.name, status = status.status, badges = {{text = worker.status, tone = status.tone}},
		model = model_label, stats = stats, task = worker.detail,
	})
	return ui.node("col", {key = worker.id, role = "orch.panel.item", gap = "sm"}, {
		agent,
		ui.node("row", {gap = "sm", justify = "between", align = "center", wrap = true}, {
			ui.node("row", {gap = "sm", align = "center", wrap = true}, harness),
			worker_buttons(state, worker),
		}),
	})
end
local empty_views = {
	all = {icon = "sparkle", title = "No active workers", text = "Delegate a task from any coordinator chat to run workers in parallel."},
	history = {icon = "clock", title = "No recent results", text = "Completed workers from recent sessions will appear here."},
}
local function worker_panel_view(state)
	state.routes = {}
	local data = state.data
	local target_node
	if data and data.target then
		local target_children = {}
		if data.targetIcon then
			table.insert(target_children, ui.node("avatar", {icon = data.targetIcon, text = data.target, size = "sm"}))
		end
		table.insert(target_children, ui.text(ui.span(data.target, "muted")))
		target_node = ui.node("row", {gap = "sm", align = "center"}, target_children)
	end
	local main = {ui.node("row", {key = "head", justify = "between", align = "center", wrap = true, gap = "sm"}, {
		ui.text({ui.span("Workers", "title")}), target_node,
	})}
	if not data or data.offline then
		table.insert(main, ui.node("empty", {
			key = "offline",
			icon = "sparkle",
			title = data and "Reconnecting to broker…" or "Connecting to broker…",
			text = "Live worker status will appear once the orchestration broker responds.",
			grow = 1,
		}))
		return {main = ui.col(main)}
	end
	table.insert(main, ui.stats({
		{label = "Running", value = tostring(data.running), tone = data.running > 0 and "accent" or nil},
		{label = "Done", value = tostring(data.done), sub = "Recent history"},
	}))
	local active_count = 0
	for _, group in ipairs(data.groups) do active_count += #group.workers end
	local tabs = {
		{id = "all", label = "Live", badge = active_count > 0 and tostring(active_count) or nil},
		{id = "history", label = "Recent", badge = #data.recent > 0 and tostring(#data.recent) or nil},
	}
	local active = worker_tabs[state.tab] and worker_tabs[state.tab].id or "all"
	table.insert(main, ui.node("tabs", {key = "tabs", items = tabs, active = active}))
	local entries = {}
	if active == "history" then
		for _, worker in ipairs(data.recent) do table.insert(entries, worker_view(state, worker)) end
	else
		local group_count = 0
		for _, group in ipairs(data.groups) do
			group_count += 1
			if group_count > 1 then table.insert(entries, ui.rule()) end
			local label = {ui.span(group.label, "strong")}
			if group.state ~= "" then table.insert(label, ui.span(" · " .. group.state, "warning")) end
			local group_lead = {}
			if group.icon then
				table.insert(group_lead, ui.node("avatar", {icon = group.icon, text = group.provider or group.label, size = "sm"}))
			end
			table.insert(group_lead, ui.text(label))
			if group.modelLabel then
				table.insert(group_lead, ui.text(ui.span("·", "muted")))
				if group.modelIcon then
					table.insert(group_lead, ui.node("avatar", {icon = group.modelIcon, text = group.modelLabel, size = "sm"}))
				end
				table.insert(group_lead, ui.text(ui.span(group.modelLabel, "muted")))
			end
			table.insert(entries, ui.node("row", {key = group.id, role = "orch.panel.group", gap = "sm", justify = "between", align = "center", wrap = true}, {
				ui.node("row", {gap = "sm", align = "center"}, group_lead),
				worker_buttons(state, group),
			}))
			for _, worker in ipairs(group.workers) do
				table.insert(entries, worker_view(state, worker))
			end
		end
	end
	if #entries == 0 then
		local empty = empty_views[active]
		table.insert(main, ui.node("empty", {key = "empty-" .. active, icon = empty.icon, title = empty.title, text = empty.text, grow = 1}))
	else
		table.insert(main, ui.node("col", {key = active, gap = "md"}, entries))
	end
	return {
		main = ui.col(main),
		dock = ui.node("row", {gap = "md", align = "center"}, {
			ui.text({ui.span("Tab", "key"), ui.span(" Next view    ", "muted"),
				ui.span("Shift Tab", "key"), ui.span(" Previous view", "muted")}),
		}),
	}
end
tern.block.define("workers", {
	font = "sans",
	init = function() return {tab = 1} end,
	view = worker_panel_view,
	key = function(state, key)
		if key.name ~= "tab" or key.ctrl or key.alt or key.meta then return false end
		state.tab = (state.tab - 1 + (key.shift and -1 or 1)) % #worker_tabs + 1
		return true
	end,
	event = function(state, ev, cx)
		if ev.ev == "select" and ev.id == "main.tabs" then
			for index, tab in ipairs(worker_tabs) do
				if ev.item == tab.id then state.tab = index; break end
			end
		elseif ev.ev == "action" and ev.id == "main" and ev.act == "workers_snapshot" then
			local ok, data = pcall(tern.json.decode, ev.value)
			if ok and type(data) == "table" and (data.offline or type(data.groups) == "table") then
				state.data, state.received = data, tern.now()
			end
		elseif ev.ev == "action" and ev.act == "worker" and state.routes[ev.value] then
			cx:open("tern-tern-orchestration:workers/" .. ev.value)
		end
	end,
})
tern.on("unload", function()
	unloaded = true
	if broker_timer then broker_timer:cancel(); broker_timer = nil end
end)
