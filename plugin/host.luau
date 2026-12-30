local unloaded = false
local broker_timer = nil
local prefs = tern.kv and require("./preferences")
local function preference(key)
	if prefs then return prefs.get(key) end
	return tern.getenv(key)
end
local windows = tern.runtime.os == "windows"
local root = tern.fs.exists(tern.plugin.dir .. "/src/cli.ts") and tern.plugin.dir or (tern.plugin.dir .. "/..")
local cli = windows and (string.gsub(root, "/", "\\") .. "\\src\\cli.ts") or (root .. "/src/cli.ts")
local shims = windows and (string.gsub(root, "/", "\\") .. "\\shims") or (root .. "/shims")
local function broker_path() return tern.plugin.data .. "/broker.json" end
local function find_bun(configured)
	configured = configured or tern.getenv("TERN_ORCH_BUN")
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
local function find_python(env)
	local configured = env.TERN_ORCH_PYTHON or tern.getenv("TERN_ORCH_PYTHON")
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
	local opts = {timeout_ms = 15000, env = prefs and prefs.executableEnv()}
	local bun = find_bun(opts.env and opts.env.TERN_ORCH_BUN)
	local ok, err = pcall(tern.process.run, {bun, "run", cli, "ensure-broker", "--data-dir", tern.plugin.data}, opts, function(result)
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
local omp_switches = words_set("--advisor --allow-home --auto-approve --continue --external-thinking --from-agy --from-claude --from-codex --help --hide-thinking --no-context-files --no-extensions --no-judge --no-lsp --no-prewalk --no-pty --no-rules --no-session --no-skills --no-spotlight --no-title --no-tools --no-ui --offline --plan-yolo --prewalk --print --print-thoughts --untrusted-project --version --wait-async --yolo")
local function persistent_omp_args(args)
	local kept = {}
	local i = 1
	while i <= #args do
		local arg = args[i]
		if arg == "--" then break end
		if arg == "--goal" then
			i += 1
		elseif string.sub(arg, 1, 1) == "-" then
			local flag = string.match(arg, "^([^=]+)=") or arg
			local keep = flag ~= "--goal" and not session_flag(flag) and flag ~= "-r" and flag ~= "--continue" and flag ~= "-c"
			if keep then table.insert(kept, arg) end
			local valued = arg == "-e" or arg == "-r" or (string.sub(arg, 1, 2) == "--" and flag == arg and not omp_switches[arg])
			if valued and args[i + 1] and string.sub(args[i + 1], 1, 1) ~= "-" then
				i += 1
				if keep then table.insert(kept, args[i]) end
			end
		end
		i += 1
	end
	return kept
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
local reference_files = {"remote-execution.md"}
local function sync_references(dir)
	local source = root .. "/skill/references"
	local destination = dir .. "/references"
	local names = reference_files
	if type(tern.fs.list) == "function" then
		local listed, entries = pcall(tern.fs.list, source)
		if listed and type(entries) == "table" and #entries > 0 then names = entries end
	end
	for _, name in ipairs(names) do
		if type(name) == "string" and string.match(name, "^[%w_.-]+%.md$") then
			local read, text = pcall(tern.fs.read, source .. "/" .. name, 1048576)
			if read and type(text) == "string" then
				local path = destination .. "/" .. name
				local exists = tern.fs.exists(path)
				if not exists or tern.fs.read(path, 1048576) ~= text then
					tern.fs.mkdir(destination)
					tern.fs.write(path, text)
				end
			end
		end
	end
end
local function sync_skill(name, source, disabled)
	local home = tern.getenv(windows and "USERPROFILE" or "HOME")
	if not home or home == "" then return end
	local text = not disabled and tern.fs.read(root .. source, 1048576)
	local function sync(base)
		local dir = base .. "/skills/" .. name
		local path = dir .. "/SKILL.md"
		local exists = tern.fs.exists(path)
		local current = exists and tern.fs.read(path, 1048576) or nil
		if current ~= text then
			if name == "tern-visuals" and exists and not owns_visuals_skill(current) then return end
			if disabled then
				if exists then tern.fs.remove(path) end
				return
			end
			tern.fs.mkdir(dir)
			tern.fs.write(path, text)
		end
		if name == "tern-orchestration" and not disabled then sync_references(dir) end
	end
	sync(home .. "/.agents")
	local gemini = home .. "/.gemini/config"
	if tern.fs.exists(gemini) then sync(gemini) end
end
local skill_synced, skill_sync_error = pcall(sync_skill, "tern-orchestration", "/skill/SKILL.md")
if not skill_synced then tern.log.warn("skill", tostring(skill_sync_error)) end
local visuals_disabled
local function sync_visuals()
	local disabled = preference("TERN_ORCH_VISUALS") == "0"
	if disabled == visuals_disabled then return end
	local ok, err = pcall(sync_skill, "tern-visuals", "/skill/visuals/SKILL.md", disabled)
	if ok then visuals_disabled = disabled else tern.log.warn("visuals skill", tostring(err)) end
end
sync_visuals()
tern.process.run({find_bun(preference("TERN_ORCH_BUN")), "run", cli, "sync-shell-hook"}, function() end)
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
	if shell == "fish" then return "fish" end
	if shell == "sh" or shell == "bash" or shell == "zsh" or shell == "dash" or shell == "ksh" or shell == "mksh" or shell == "ash" or shell == "yash" then return "sh" end
end
local smart_apostrophe = "\226\128[\152-\155]"
local function quote_word(arg, shell)
	if shell == "cmd" then return '"' .. string.gsub(arg, '"', '""') .. '"' end
	if shell == "powershell" then
		arg = string.gsub(arg, smart_apostrophe, "%0%0")
		arg = string.gsub(arg, "'", "''")
	elseif shell == "fish" then
		arg = string.gsub(arg, "[\\']", "\\%0")
	else
		arg = string.gsub(arg, "'", "'\\''")
	end
	return "'" .. arg .. "'"
end
local function command_line(parts, shell, legacy)
	for i, arg in ipairs(parts) do
		if legacy and i > 1 then
			if arg == "" then arg = '""' else arg = string.gsub(arg, '(\\*)"', '%1%1\\"') end
		end
		parts[i] = quote_word(arg, shell)
	end
	return (shell == "powershell" and "& " or "") .. table.concat(parts, " ")
end
local function command_words(command, shell)
	if shell == "cmd" and string.sub(command, 1, 2) == '""' and string.sub(command, -1) == '"' then command = string.sub(command, 2, -2) end
	if shell == "cmd" and string.find(command, "[%%!]") then return nil end
	local words = {}
	local start = 1
	while true do
		local pos = string.find(command, "[^ \t]", start)
		if not pos then break end
		local parts = {}
		while pos <= #command do
			local char = string.sub(command, pos, pos)
			if char == " " or char == "\t" then break end
			if string.match(char, "%c") then return nil end
			if char == '"' or (char == "'" and shell ~= "cmd") then
				local escape = shell == "fish" and "\\" or char == '"' and (shell == "sh" and "\\" or shell == "powershell" and "`")
				local boundary = escape and ("[" .. escape .. char .. "]") or char
				local first = pos + 1
				while true do
					local last = string.find(command, boundary, first)
					if not last then return nil end
					local part = string.sub(command, first, last - 1)
					if shell == "powershell" then
						if char == '"' and (string.find(part, "[`$]") or string.find(part, "\226\128[\156-\158]")) then return nil end
						if char == "'" and string.find(part, smart_apostrophe) then
							local pair = "(" .. smart_apostrophe .. ")%1"
							if string.find(string.gsub(part, pair, ""), smart_apostrophe) then return nil end
							part = string.gsub(part, pair, "%1")
						end
					elseif char == '"' and (shell == "sh" or shell == "fish") and string.find(part, "[`$]") then return nil end
					table.insert(parts, part)
					pos = last + 1
					if escape and string.sub(command, last, last) == escape then
						local escaped = string.sub(command, pos, pos)
						if escaped == char or escaped == escape or (char == '"' and escaped == "$") or (shell == "sh" and escaped == "`") then
							table.insert(parts, escaped)
							pos += 1
						elseif shell == "powershell" or escaped == "\n" then
							return nil
						else
							table.insert(parts, "\\")
						end
					else
						if shell == "sh" or shell == "fish" or string.sub(command, pos, pos) ~= char then break end
						table.insert(parts, char)
						pos += 1
					end
					first = pos
				end
			elseif (shell == "sh" or shell == "fish") and char == "\\" then
				if pos == #command or string.match(string.sub(command, pos + 1, pos + 1), "[\r\n]") then return nil end
				table.insert(parts, string.sub(command, pos + 1, pos + 1))
				pos += 2
			else
				if shell == "powershell" and (char == "," or string.find(string.sub(command, pos, pos + 2), "\226\128[\152-\158]")) then return nil end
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
			local managed = args[i] == "-c" and shell ~= "cmd"
			local tail_text = ""
			if (shell == "sh" or shell == "fish") and #args > i + 1 then
				if #args ~= i + 3 or args[i + 2] ~= "tern" then return nil end
				local param = shell == "fish" and "%$argv%[2%]" or "%$1"
				local prefix, flag, tail = string.match(command, '^(.*) (%-%-%a+) "' .. param .. '"(.*)$')
				if not session_flag(flag) then return nil end
				tail_text = string.sub(command, #prefix + 1)
				command, suffix = prefix, {flag, args[i + 3]}
				if tail ~= "" then
					local token = string.match(tail, "^ %-%-handoff '([a-z0-9%-]+)'$")
					if not token then return nil end
					table.insert(suffix, "--handoff")
					table.insert(suffix, token)
				end
			else
				if #args > i + 1 then managed = false end
				for j = i + 2, #args do table.insert(suffix, args[j]) end
			end
			local child, words = command_words(command, shell)
			if not child or not words then return nil end
			for _, arg in ipairs(suffix) do table.insert(words, arg) end
			if managed and not shell_kind(child) then
				local count = #suffix
				if shell == "powershell" then
					local n = #words
					if words[n - 1] == "--handoff" and string.match(words[n], "^[a-z0-9][a-z0-9%-]*$") then n -= 2 end
					if session_flag(words[n - 1]) then
						local tail = " " .. words[n - 1] .. " " .. quote_word(words[n], shell)
						if n < #words then tail ..= " --handoff '" .. words[n + 2] .. "'" end
						if string.sub(command, -#tail) == tail then tail_text, count = tail, #words - n + 2 end
					end
				end
				return child, words, i + 1, tail_text, count
			end
			local nested, nested_args = shell_agent(child, words)
			return nested, nested_args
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
local function wrapped_command(program, args, bun, env)
	if not program or args[1] ~= "run" or args[3] ~= "tsp-wrap" or path_key(program) ~= path_key(bun)
		or path_key(args[2]) ~= path_key(cli) then return nil end
	local sep = args[4] == "--orch-effort" and 6 or 4
	local child = args[sep + 1]
	if args[sep] ~= "--" or not child or is_shim(child, env) then return nil end
	if sep == 4 and (is_omp(child) or child == real_omp("omp", env)) then return child, sep + 2, true end
	if args[sep + 2] == "acp" and (is_tern(child) or child == configured_tern(env)) then return child, sep + 2, false end
end
local function legacy_powershell(program)
	local name = basename(program)
	return name == "powershell" or name == "powershell.exe"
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
	if prefs then prefs.apply(env) end
	spec.env = env
	env.TERN_ORCH_BROKER = broker_path()
	env.TERN_ORCH_BUN = find_bun(env.TERN_ORCH_BUN)
	env.TERN_ORCH_CLI = cli
	env.TERN_ORCH_PYTHON = find_python(env)
	env.TERN_ORCH_REAL_TERN = configured_tern(env)
	env.TERN_PATH_PREPEND = prepend_shims(env.TERN_PATH_PREPEND or tern.getenv("TERN_PATH_PREPEND"), emoji_shims(env))
	if bypass(env) then return spec end
	local acp = env.TERN_ACP
	if acp and acp ~= "" then env.TERN_ACP = shims .. (windows and "\\tern.cmd" or "/tern") end

	local child, words, at, tail, count = shell_agent(spec.program, spec.args or {})
	if emoji_launcher(env) then
		known_emoji = {TERN_EMOJI_BUN = env.TERN_EMOJI_BUN, TERN_EMOJI_LAUNCHER = env.TERN_EMOJI_LAUNCHER}
	end
	if wrapped_command(child, words, env.TERN_ORCH_BUN, env) then
		mark_wrapped(env, emoji_launcher(env), acp)
		return spec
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
	if at then
		local parts = table.move(args, 1, #args - count, 7, {env.TERN_ORCH_BUN, "run", cli, "tsp-wrap", "--", program})
		spec.args[at] = command_line(parts, shell_kind(spec.program), legacy_powershell(spec.program)) .. tail
	else
		spec.program = env.TERN_ORCH_BUN
		spec.args = table.move(args, 1, #args, 6, {"run", cli, "tsp-wrap", "--", program})
	end
	mark_wrapped(env, emoji, acp)
	return spec
end)
tern.on("reopen", function(ev)
	local name = basename(ev.shell or "")
	if name == "wsl" or name == "wsl.exe" then return nil end
	if bypass({}) then return nil end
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
	if prefs then prefs.apply(env) end
	local bun = find_bun(env.TERN_ORCH_BUN)
	local wrapped, first, omp = wrapped_command(program, args, bun, env)
	local emoji
	if wrapped then
		if ev.agent ~= "omp" or not omp then return nil end
		program, args = wrapped, table.move(args, first, #args, 1, {})
	else
		program, args = shell_agent(program, args)
		program, args, emoji = agent_command(program, args, env)
		if not program then return nil end
		omp = is_omp(program)
	end
	local agent, effort
	if omp then
		if tern.getenv("PI_TUI_NATIVE") == "0" or not interactive(args) then return nil end
		agent = "omp"
		if (wrapped or ev.session) and shell ~= "cmd" then args = persistent_omp_args(args) end
	elseif args[1] == "acp" then
		agent = acp_agent(args, ev.agent == "acp" and ev.session or nil, emoji)
		effort = extract_effort(args)
	else return nil end
	if not wraps_agent(agent, env.TERN_ORCH_NO_WRAP_AGENTS or tern.getenv("TERN_ORCH_NO_WRAP_AGENTS") or "") then return nil end

	local parts = {bun, "run", cli, "tsp-wrap"}
	if effort and effort ~= "" then
		table.insert(parts, "--orch-effort")
		table.insert(parts, effort)
	end
	table.insert(parts, "--")
	table.insert(parts, wrapped or (omp and real_omp(program, env) or console_tern(program, configured_tern(env))))
	table.move(args, 1, #args, #parts + 1, parts)
	return command_line(parts, shell, not wrapped and legacy_powershell(ev.shell or ""))
end)
local ui = tern.ui
local worker_tabs = {
	{id = "all", label = "Live"},
	{id = "history", label = "Recent"},
	{id = "overseer", label = "Overseer"},
	{id = "settings", label = "Settings"},
}
local worker_states = {
	Running = {tone = "pending", live = true},
	Queued = {tone = "muted", live = true},
	Waiting = {tone = "warning", live = true, label = "Needs input"},
	Interrupted = {tone = "warning"},
	Done = {tone = "success", label = "Finished"},
	Failed = {tone = "error"},
	Stopped = {tone = "muted"},
}
local function worker_buttons(state, entry)
	local buttons = {}
	for _, action in ipairs(entry.actions) do
		local route = state.data.context .. "/" .. entry.id .. "/" .. action.id
		state.routes[route] = true
		table.insert(buttons, ui.button(action.label, {
			key = action.id, size = "sm", variant = action.id == "review" and "primary" or "quiet",
			actions = {click = "worker=" .. route},
		}))
	end
	if #buttons == 0 then return nil end
	return ui.node("row", {key = "actions", gap = "xs", wrap = true}, buttons)
end
local function worker_duration(ms)
	local seconds = math.floor(ms / 1000)
	if seconds < 60 then return seconds .. "s" end
	if seconds < 3600 then return string.format("%dm %02ds", math.floor(seconds / 60), seconds % 60) end
	return string.format("%dh %02dm", math.floor(seconds / 3600), math.floor(seconds / 60) % 60)
end
local function worker_view(state, worker, recent)
	local status = worker_states[worker.status]
	local elapsed = worker.elapsed + (status.live and tern.now() - state.received or 0)
	local model = worker.modelLabel or worker.model or worker.agent
	local meta = recent and worker.project or model
	if not recent and worker.effort then meta ..= " · " .. worker.effort end
	local details = {worker.agent}
	if model ~= worker.agent then table.insert(details, model) end
	if worker.project then table.insert(details, worker.project) end
	if worker.effort then table.insert(details, worker.effort) end
	if worker.tools then table.insert(details, worker.tools .. (worker.tools == 1 and " tool" or " tools")) end
	return ui.node("col", {key = worker.id, role = "orch.panel.item", gap = "xs"}, {
		ui.node("row", {key = "identity", gap = "sm", align = "center"}, {
			ui.node("avatar", {icon = worker.icon or worker.modelIcon, text = worker.agent, title = worker.agent, size = "sm"}),
			ui.node("text", {spans = {ui.span(worker.name, "strong")}, grow = 1, lines = 1}),
			ui.node("text", {key = "status", basis = "content", spans = {ui.span(status.label or worker.status, status.tone)}}),
		}),
		ui.node("text", {key = "task", text = worker.detail or "", lines = 2}),
		ui.node("row", {key = "foot", gap = "sm", align = "center", justify = "between", wrap = true}, {
			ui.node("row", {gap = "xs", align = "center", grow = 1, title = table.concat(details, " · ")}, {
				ui.node("text", {spans = {ui.span(meta, "muted")}, lines = 1}),
				ui.node("text", {key = "elapsed", basis = "content", spans = {ui.span("· " .. worker_duration(elapsed), "muted")}}),
			}),
			worker_buttons(state, worker),
		}),
	})
end
local overseer_page_size = 20
local overseer_poll_ms = 5000
local overseer_rules = {"test-tampering", "benchmark-mismatch", "premature-completion", "retries", "conflicting-edits", "drift"}
local overseer_modes = {"Autopilot", "Snitch"}
local overseer_mode_labels = {steer = "Autopilot", advise = "Snitch", enforce = "Autopilot + guards", observe = "Observe (passive)"}
local overseer_cadences = {
	{value = "manual", label = "Manual"}, {value = "completion", label = "On completion"},
	{value = "checkpoints", label = "At checkpoints"}, {value = "continuous", label = "Continuous"},
}
local overseer_scopes = {
	{value = "session", label = "Coordinator"}, {value = "worker", label = "One worker"}, {value = "fleet", label = "Fleet"},
}
local overseer_providers = {
	omp = {label = "omp", icon = "app-omp"},
	claude = {label = "Claude", icon = "provider:anthropic"},
	codex = {label = "Codex", icon = "provider:openai"},
	agy = {label = "AGY", icon = "provider:google-antigravity"},
	copilot = {label = "Copilot", icon = "provider:github-copilot"},
	vibe = {label = "Vibe", icon = "provider:mistral"},
	devin = {label = "Devin", icon = "provider:devin"},
	zcode = {label = "ZCode", icon = "provider:zai"},
	gemini = {label = "Gemini", icon = "provider:gemini"},
}
overseer_providers.antigravity = overseer_providers.agy
local function reviewer_name(id)
	local provider = id and overseer_providers[string.lower(id)]
	return provider and provider.label or id
end
local function needs_workspace(id)
	local key = string.lower(id)
	return key ~= "omp" and key ~= "claude"
end
local function option_label(options, value)
	for _, option in ipairs(options) do
		if option.value == value then return option.label end
	end
	return nil
end
local overseer_rule_labels = {
	["test-tampering"] = "Test tampering",
	["benchmark-mismatch"] = "Benchmark mismatch",
	["premature-completion"] = "Premature completion",
	["retries"] = "Retries",
	["conflicting-edits"] = "Conflicting edits",
	["drift"] = "Drift",
}
local overseer_rule_tones = {
	["test-tampering"] = "error",
	["benchmark-mismatch"] = "warning",
	["premature-completion"] = "warning",
	["retries"] = "info",
	["conflicting-edits"] = "error",
	["drift"] = "accent",
}
local active_blocks = {}
local block_contexts = {}
local overseer_timers = {}

local function overseer_text(value)
	return type(value) == "string" and value ~= "" and value or nil
end

local function overseer_clip(text, limit)
	if #text <= limit then return text end
	local last = limit - 1
	while last > 0 do
		local byte = string.byte(text, last + 1)
		if not byte or byte < 128 or byte >= 192 then break end
		last -= 1
	end
	return string.sub(text, 1, last) .. "…"
end

local function utf16_len(text)
	if not utf8 or not utf8.codes then return #text end
	local count = 0
	for _, code in utf8.codes(text) do count += code > 0xFFFF and 2 or 1 end
	return count
end

local function backspace_text(text)
	if text == "" then return "" end
	local start = #text
	while start > 1 do
		local byte = string.byte(text, start)
		if byte < 0x80 or byte >= 0xC0 then break end
		start -= 1
	end
	return string.sub(text, 1, start - 1)
end

local function pair_value(first, second)
	return tostring(first) .. "\31" .. tostring(second)
end

local function split_pair(value)
	return string.match(value or "", "^([^\31]*)\31(.*)$")
end

local function format_number(value)
	local n = tonumber(value) or 0
	if n >= 1000000 then return string.format("%.1fM", n / 1000000) end
	if n >= 1000 then return string.format("%.1fk", n / 1000) end
	return tostring(math.floor(n + 0.5))
end

local function format_usage(usage)
	usage = type(usage) == "table" and usage or {}
	local latency = tonumber(usage.latencyMs) or 0
	local took = latency >= 1000 and string.format("%.1fs", latency / 1000) or string.format("%dms", math.floor(latency + 0.5))
	local tokens
	if usage.tokensUnknown == true and usage.tokens == nil then
		tokens = "tokens unknown"
	else
		tokens = format_number(usage.tokens) .. " tokens" .. (usage.tokensUnknown == true and " (partial)" or "")
	end
	return string.format("%s calls · %s · %s", format_number(usage.calls), tokens, took)
end

local function age_label(at)
	at = tonumber(at)
	if not at or not (os and os.time) then return nil end
	local now = os.time()
	if not now then return nil end
	if at < 100000000000 then at *= 1000 end
	now *= 1000
	local seconds = math.max(0, math.floor((now - at) / 1000))
	if seconds < 60 then return seconds .. "s ago" end
	if seconds < 3600 then return math.floor(seconds / 60) .. "m ago" end
	if seconds < 86400 then return math.floor(seconds / 3600) .. "h ago" end
	return math.floor(seconds / 86400) .. "d ago"
end

local function pane_alive(pane)
	if not (tern.pane and tern.pane.list) then return true end
	local ok, list = pcall(tern.pane.list)
	if not ok or type(list) ~= "table" then return true end
	for _, item in ipairs(list) do
		if type(item) == "table" and item.pane == pane then return true end
	end
	return false
end

local function broker_info()
	local ok, text = pcall(tern.fs.read, broker_path(), 65536)
	if not ok or type(text) ~= "string" or text == "" then return nil end
	local decoded, data = pcall(tern.json.decode, text)
	if not decoded or type(data) ~= "table" then return nil end
	local url, token = overseer_text(data.url), overseer_text(data.hostToken)
	if not url or not token then return nil end
	return {url = url, token = token}
end
local function reply_remote(ev, value)
	local reply = type(ev) == "table" and ev.reply or nil
	if type(reply) ~= "function" then return end
	local ok, err = pcall(reply, ev, value)
	if not ok and type(tern.log) == "table" and type(tern.log.warn) == "function" then
		pcall(tern.log.warn, "remote bridge", tostring(err))
	end
end
local function reply_remote_error(ev, message)
	reply_remote(ev, {error = message})
end
local remote_protocol = "tern-orch-remote-v2"
local function remote_inbound(ev)
	local data = type(ev) == "table" and ev.data or nil
	if type(ev) ~= "table" or type(ev.client) ~= "number" or ev.client <= 0 or ev.client == math.huge or ev.client ~= math.floor(ev.client) or type(ev.window) ~= "string" then
		reply_remote_error(ev, "Invalid remote message origin")
		return nil
	end
	local client = ev.client
	if type(data) ~= "table" then
		reply_remote_error(ev, "Invalid remote message")
		return nil
	end
	if data.protocol ~= remote_protocol then
		reply_remote_error(ev, data.protocol == "tern-orch-remote-v1" and "Incompatible remote peer: protocol v1 is no longer supported" or "Unsupported remote protocol")
		return nil
	end
	if type(data.envelope) ~= "table" then
		reply_remote_error(ev, "Invalid remote message")
		return nil
	end
	local info = broker_info()
	if not info then
		reply_remote_error(ev, "Orchestration broker is unavailable")
		return nil
	end
	local encoded, body = pcall(tern.json.encode, {envelope = data.envelope, client = client, window = ev.window})
	if not encoded or type(body) ~= "string" then
		reply_remote_error(ev, "Invalid remote message")
		return nil
	end
	local replied = false
	local function finish(result)
		if replied then return end
		replied = true
		local status = type(result) == "table" and type(result.status) == "number" and result.status or 0
		local raw = type(result) == "table" and result.body or nil
		local decoded, response
		if type(raw) == "table" then
			decoded, response = true, raw
		else
			decoded, response = pcall(tern.json.decode, type(raw) == "string" and raw or "")
		end
		if status >= 200 and status < 300 and decoded and type(response) == "table" then
			reply_remote(ev, response)
			return
		end
		local message = decoded and type(response) == "table" and overseer_text(response.error)
			or (type(result) == "table" and overseer_text(result.error))
			or "Broker request failed"
		reply_remote_error(ev, message)
	end
	local headers = {authorization = "Bearer " .. info.token, ["content-type"] = "application/json"}
	local ok, err = pcall(tern.fetch, info.url .. "/api/remote/inbound", {
		method = "POST", headers = headers, body = body, timeout_ms = 300000,
	}, finish)
	if not ok then finish({status = 0, error = tostring(err)}) end
	return nil
end
local message_registered, message_error = pcall(tern.on, "message", remote_inbound)
if not message_registered then
	local message = tostring(message_error)
	local unsupported = string.find(message, "unknown host event", 1, true) or string.find(message, "unknown event", 1, true)
	if not unsupported then error(message_error, 0) end
end

local function new_overseer_state()
	return {sessions = nil, loaded = false, loading = false, error = nil, offset = 0, notice = nil, noticeTone = nil, editing = nil, confirmOverride = nil, config = nil}
end

local function ensure_overseer(state)
	if type(state.overseer) ~= "table" then state.overseer = new_overseer_state() end
	if type(state.overseer.sessions) ~= "table" and state.overseer.sessions ~= nil then state.overseer.sessions = nil end
	return state.overseer
end

local function overseer_active(state)
	return worker_tabs[state.tab] ~= nil and worker_tabs[state.tab].id == "overseer"
end

local function rerender(state)
	local cx = state.pane and block_contexts[state.pane]
	if cx and cx.render then pcall(cx.render, cx) end
end

local function stop_overseer_timer(pane)
	local timer = overseer_timers[pane]
	if timer then
		pcall(timer.cancel, timer)
		overseer_timers[pane] = nil
	end
end

local function unmount_panel(state)
	local pane = state.pane
	if pane and active_blocks[pane] == state then
		stop_overseer_timer(pane)
		active_blocks[pane], block_contexts[pane] = nil, nil
	end
end

local function mount_panel(state, cx)
	local pane = cx and cx.pane
	if pane then
		stop_overseer_timer(pane)
		state.pane, active_blocks[pane], block_contexts[pane] = pane, state, cx
	end
	return state
end

local function normalize_usage(raw)
	raw = type(raw) == "table" and raw or {}
	return {
		calls = tonumber(raw.calls) or 0,
		tokens = tonumber(raw.tokens),
		tokensUnknown = raw.tokensUnknown == true,
		latencyMs = tonumber(raw.latencyMs) or 0,
	}
end

local function normalize_config(raw)
	if type(raw) ~= "table" then return nil end
	return {
		scope = overseer_text(raw.scope) or "fleet",
		workerId = overseer_text(raw.workerId),
		mode = overseer_text(raw.mode) or "steer",
		cadence = overseer_text(raw.cadence) or "checkpoints",
		backend = overseer_text(raw.backend) or "local",
		model = overseer_text(raw.model) or "rules",
		agent = overseer_text(raw.agent),
		effort = overseer_text(raw.effort),
		workspace = raw.workspace == true,
		maxCalls = tonumber(raw.maxCalls),
		rules = type(raw.rules) == "table" and raw.rules or nil,
	}
end

local function normalize_snapshot(raw)
	if type(raw) ~= "table" then return nil end
	local id = overseer_text(raw.coordinatorId)
	if not id then return nil end
	local provider = overseer_providers[raw.provider]
	local workers = {}
	if type(raw.workers) == "table" then
		for _, item in ipairs(raw.workers) do
			if type(item) == "table" then
				local worker_id = overseer_text(item.id)
				if worker_id then table.insert(workers, {id = worker_id, name = overseer_text(item.name) or "Unnamed worker"}) end
			end
		end
	end
	local history = {}
	if type(raw.history) == "table" then
		for _, item in ipairs(raw.history) do
			if type(item) == "table" and overseer_text(item.id) then table.insert(history, item) end
		end
	end
	return {
		coordinatorId = id,
		generation = tonumber(raw.generation) or 0,
		pane = not string.match(tostring(raw.pane), "^@coordinator:") and overseer_text(raw.pane) or "",
		provider = provider and provider.label or "Coordinator",
		icon = provider and provider.icon,
		workers = workers,
		state = overseer_text(raw.state) or "off",
		coverage = overseer_text(raw.coverage) or "",
		config = normalize_config(raw.config),
		usage = normalize_usage(raw.usage),
		history = history,
		error = overseer_text(raw.error),
		delivery = overseer_text(raw.delivery),
		hasMore = #history >= overseer_page_size,
	}
end

local function find_session(state, coordinator_id)
	local overseer = ensure_overseer(state)
	for _, session in ipairs(overseer.sessions or {}) do
		if session.coordinatorId == coordinator_id then return session end
	end
	return nil
end

local function find_decision(session, id)
	for _, decision in ipairs(session.history or {}) do
		if decision.id == id then return decision end
	end
	return nil
end

local function merge_older(state, raw_sessions)
	local overseer = ensure_overseer(state)
	local sessions = overseer.sessions or {}
	overseer.sessions = sessions
	local by_id = {}
	for _, session in ipairs(sessions) do by_id[session.coordinatorId] = session end
	local returned, added = {}, 0
	for _, raw in ipairs(raw_sessions) do
		local fresh = normalize_snapshot(raw)
		if fresh then
			returned[fresh.coordinatorId] = true
			local existing = by_id[fresh.coordinatorId]
			if existing then
				local seen = {}
				for _, decision in ipairs(existing.history) do seen[decision.id] = true end
				for _, decision in ipairs(fresh.history) do
					if not seen[decision.id] then
						seen[decision.id] = true
						table.insert(existing.history, decision)
						added += 1
					end
				end
				existing.hasMore = fresh.hasMore
			else
				table.insert(sessions, fresh)
				by_id[fresh.coordinatorId] = fresh
				added += #fresh.history
			end
		end
	end
	for _, session in ipairs(sessions) do
		if not returned[session.coordinatorId] then session.hasMore = false end
	end
	overseer.offset = overseer.offset + overseer_page_size
	return added
end

local function refresh_sessions(state, pages)
	local overseer = ensure_overseer(state)
	local sessions, by_id, indices = {}, {}, {}
	local function index_session(target)
		local index = {}
		for position, item in ipairs(target.history) do index[item.id] = position end
		indices[target.coordinatorId] = index
	end
	for _, raw in ipairs(pages[1] or {}) do
		local fresh = normalize_snapshot(raw)
		if fresh then
			table.insert(sessions, fresh)
			by_id[fresh.coordinatorId] = fresh
			index_session(fresh)
		end
	end
	local deepest = {}
	for page_index = 2, #pages do
		for _, raw in ipairs(pages[page_index] or {}) do
			local fresh = normalize_snapshot(raw)
			local target = fresh and by_id[fresh.coordinatorId]
			if target then
				local index = indices[fresh.coordinatorId]
				for _, item in ipairs(fresh.history) do
					local position = index[item.id]
					if position then
						target.history[position] = item
					else
						table.insert(target.history, item)
						index[item.id] = #target.history
					end
				end
				deepest[fresh.coordinatorId] = fresh.hasMore
			end
		end
	end
	if #pages > 1 then
		for _, session in ipairs(sessions) do
			session.hasMore = deepest[session.coordinatorId] == true
		end
	end
	overseer.sessions = sessions
	overseer.loaded = true
end

local function apply_snapshot(state, raw, acted_id)
	local fresh = normalize_snapshot(raw)
	if not fresh then return nil end
	local overseer = ensure_overseer(state)
	overseer.loaded = true
	local sessions = overseer.sessions or {}
	overseer.sessions = sessions
	for index, existing in ipairs(sessions) do
		if existing.coordinatorId == fresh.coordinatorId then
			if fresh.hasMore and overseer.offset > 0 then
				local seen = {}
				for _, decision in ipairs(fresh.history) do seen[decision.id] = true end
				local limit = overseer.offset + overseer_page_size
				fresh.hasMore = existing.hasMore
				for _, decision in ipairs(existing.history) do
					if decision.id ~= acted_id and not seen[decision.id] then
						if #fresh.history >= limit then
							fresh.hasMore = true
							break
						end
						seen[decision.id] = true
						table.insert(fresh.history, decision)
					end
				end
			end
			sessions[index] = fresh
			return fresh
		end
	end
	table.insert(sessions, 1, fresh)
	return fresh
end

local function overseer_request(state, method, path, payload, on_ok, on_error)
	local pane = state.pane
	local info = broker_info()
	if not info then
		on_error("Orchestration broker is not running")
		rerender(state)
		return
	end
	local headers = {authorization = "Bearer " .. info.token, ["content-type"] = "application/json"}
	local long = payload ~= nil and (payload.action == "review" or path == "/api/overseer/chat")
	local opts = {method = method, headers = headers, timeout_ms = long and 130000 or 15000}
	if payload ~= nil then opts.body = tern.json.encode(payload) end
	local function finish(result)
		if active_blocks[pane] ~= state then return end
		if pane and not pane_alive(pane) then
			unmount_panel(state)
			return
		end
		local decoded, data = pcall(tern.json.decode, (result and result.body) or "")
		local body = decoded and type(data) == "table" and data or nil
		if result and result.status and result.status >= 200 and result.status < 300 and body then
			if on_ok(body) == false then return end
		else
			local message = body and overseer_text(body.error) or (result and overseer_text(result.error)) or "Broker request failed"
			if on_error(message) == false then return end
		end
		rerender(state)
	end
	local ok, err = pcall(tern.fetch, info.url .. path, opts, finish)
	if not ok then finish({status = 0, error = tostring(err)}) end
end

local function load_overseer(state, append)
	local overseer = ensure_overseer(state)
	if overseer.loading then return end
	overseer.loading = true
	overseer.error = nil
	if append then
		local offset = overseer.offset + overseer_page_size
		overseer_request(state, "GET", "/api/overseer?offset=" .. tostring(offset), nil, function(body)
			overseer.loading = false
			if type(body.sessions) ~= "table" then
				overseer.error = "Invalid Overseer response"
				return
			end
			local added = merge_older(state, body.sessions)
			if added == 0 then
				for _, session in ipairs(overseer.sessions or {}) do session.hasMore = false end
			end
		end, function(message)
			overseer.loading = false
			overseer.error = message
		end)
		return
	end
	local last_offset = overseer.offset > 0 and overseer.offset or 0
	local pages = {}
	local function fetch_page(offset)
		overseer_request(state, "GET", "/api/overseer?offset=" .. tostring(offset), nil, function(body)
			if type(body.sessions) ~= "table" then
				overseer.loading = false
				overseer.error = "Invalid Overseer response"
				return
			end
			table.insert(pages, body.sessions)
			if offset + overseer_page_size <= last_offset then
				fetch_page(offset + overseer_page_size)
			else
				refresh_sessions(state, pages)
				overseer.loading = false
				overseer.notice = nil
				overseer.noticeTone = nil
			end
		end, function(message)
			overseer.loading = false
			overseer.error = message
		end)
	end
	fetch_page(0)
end

local function overseer_delivery_outcome(snapshot, payload)
	local direct = overseer_text(snapshot.delivery)
	if direct then return direct end
	if payload and payload.id and type(snapshot.history) == "table" then
		for _, entry in ipairs(snapshot.history) do
			if type(entry) == "table" and entry.id == payload.id
				and (entry.coordinatorId == nil or entry.coordinatorId == snapshot.coordinatorId)
				and (entry.generation == nil or entry.generation == snapshot.generation) then
				local action = string.lower(overseer_text(entry.action) or "")
				if action == "queued" or action == "injected" or action == "interrupted" or action == "unavailable" then return action end
			end
		end
	end
	return nil
end

local function overseer_action(state, payload)
	local overseer = ensure_overseer(state)
	overseer.notice = nil
	overseer.noticeTone = nil
	overseer_request(state, "POST", "/api/overseer", payload, function(snapshot)
		if not apply_snapshot(state, snapshot, payload.id) then
			overseer.error = "Invalid Overseer response"
			return
		end
		local outcome = overseer_delivery_outcome(snapshot, payload)
		if outcome then
			overseer.notice = "Overseer intervention " .. outcome
			overseer.noticeTone = outcome == "unavailable" and "error" or "success"
		end
	end, function(message)
		overseer.notice = message
		overseer.noticeTone = "warning"
	end)
end

local function ensure_overseer_loaded(state)
	local overseer = ensure_overseer(state)
	if overseer.loading then return end
	if overseer.sessions == nil and not overseer.error then load_overseer(state, false) end
end

local function schedule_overseer_poll(state, refresh)
	local pane = state.pane
	if not pane or active_blocks[pane] ~= state or state.stale or overseer_timers[pane] then return end
	if not refresh and not overseer_active(state) then return end
	local ok, timer = pcall(tern.timer, overseer_poll_ms, function()
		if active_blocks[pane] ~= state then return end
		overseer_timers[pane] = nil
		if not pane_alive(pane) then
			unmount_panel(state)
			return
		end
		if refresh then
			refresh(state)
		elseif overseer_active(state) then
			load_overseer(state, false)
		end
		schedule_overseer_poll(state, refresh)
	end)
	if ok then overseer_timers[pane] = timer end
end

local function config_draft(config)
	config = config or {scope = "fleet", mode = "steer", cadence = "checkpoints", backend = "acp"}
	local enabled = {}
	for _, rule in ipairs(overseer_rules) do enabled[rule] = false end
	if type(config.rules) == "table" then
		for _, rule in ipairs(config.rules) do
			if enabled[rule] ~= nil then enabled[rule] = true end
		end
	else
		for _, rule in ipairs(overseer_rules) do enabled[rule] = true end
	end
	return {
		scope = config.scope,
		mode = config.mode,
		cadence = config.cadence,
		backend = config.backend,
		model = config.backend == "acp" and config.model or "",
		agent = config.agent or "",
		effort = config.effort or "",
		workerId = config.workerId or "",
		maxCalls = type(config.maxCalls) == "number" and tostring(config.maxCalls) or "",
		rules = enabled,
		advanced = false,
		workspace = config.workspace == true,
		reviewers = config.agent and {{value = config.agent, label = reviewer_name(config.agent)}} or {},
	}
end

local custom_model = "Custom model ID…"
local default_effort = "Provider default"

local function load_reviewer_options(state, draft)
	local agent = overseer_text(draft.agent)
	local path = "/api/handoff/options"
	if agent then
		path ..= "?agent=" .. string.gsub(agent, "[^%w_.~-]", function(c) return string.format("%%%02X", string.byte(c)) end)
	end
	draft.models, draft.modelEfforts, draft.efforts = {}, {}, {}
	draft.loading, draft.problem = true, nil
	local request = draft.models
	local function current()
		local editor = state.overseer.config
		return editor and editor.draft == draft and draft.models == request
	end
	overseer_request(state, "GET", path, nil, function(body)
		if not current() then return false end
		draft.loading = false
		if type(body.agents) == "table" then
			local reviewers = {}
			for _, item in ipairs(body.agents) do
				local id = type(item) == "table" and item.ready == true and overseer_text(item.id)
				if id then table.insert(reviewers, {value = id, label = overseer_text(item.name) or reviewer_name(id)}) end
			end
			if agent and not option_label(reviewers, agent) then
				table.insert(reviewers, 1, {value = agent, label = reviewer_name(agent) .. " (unavailable)"})
			end
			draft.reviewers = reviewers
		end
		if not agent then return end
		local seen = {}
		for _, rows in ipairs({body.models or {}, body.recent_models or {}}) do
			for _, row in ipairs(rows) do
				local id = type(row) == "table" and (overseer_text(row.id) or overseer_text(row.model))
				if id and (not row.agent or row.agent == agent) then
					if not seen[id] then
						table.insert(draft.models, {value = id, label = overseer_text(row.name) or id})
						seen[id] = true
					end
					if type(row.efforts) == "table" and not draft.modelEfforts[id] then draft.modelEfforts[id] = row.efforts end
				end
			end
		end
		draft.efforts = body.efforts or {}
		if #draft.models > 0 then
			if draft.model ~= "" and not seen[draft.model] then
				table.insert(draft.models, 1, {value = draft.model, label = draft.model})
			end
			table.insert(draft.models, {value = custom_model, label = custom_model})
		end
	end, function(message)
		if not current() then return false end
		draft.loading = false
		draft.problem = "Could not load reviewer options: " .. message
	end)
end

local function effort_options(draft)
	local options = {{value = default_effort, label = default_effort}}
	for _, value in ipairs(draft.modelEfforts[draft.model] or draft.efforts) do
		table.insert(options, {value = value, label = value})
	end
	if draft.effort ~= "" and not option_label(options, draft.effort) then
		table.insert(options, {value = draft.effort, label = draft.effort})
	end
	return options
end

local function worker_name(session, id)
	for _, worker in ipairs(session.workers) do
		if worker.id == id then return worker.name end
	end
	return nil
end

local function config_from_draft(draft, session)
	local config = {scope = draft.scope, mode = draft.mode, cadence = draft.cadence, backend = draft.backend, model = "rules"}
	if draft.scope == "worker" then
		if not worker_name(session, draft.workerId) then return nil, "Choose an attached worker" end
		config.workerId = draft.workerId
	end
	if draft.backend == "acp" then
		local reviewer = option_label(draft.reviewers, draft.agent)
		if not reviewer then return nil, "Choose a reviewer" end
		config.agent = draft.agent
		config.model = overseer_text(draft.model)
		if not config.model or config.model == "rules" then return nil, "Enter a model for " .. reviewer end
		config.effort = overseer_text(draft.effort)
		if needs_workspace(draft.agent) or draft.workspace then config.workspace = true end
	end
	if draft.maxCalls ~= "" then
		local calls = tonumber(draft.maxCalls)
		if not calls or calls < 0 or calls % 1 ~= 0 then return nil, "Max calls must be a non-negative whole number" end
		config.maxCalls = calls
	end
	local rules, all = {}, true
	for _, rule in ipairs(overseer_rules) do
		if draft.rules[rule] then table.insert(rules, rule) else all = false end
	end
	if #rules == 0 then return nil, "Select at least one rule" end
	if not all then config.rules = rules end
	return config, nil
end

local function needs_sharing(draft, config)
	if draft.backend ~= "acp" or draft.agent == "" or draft.model == "" then return false end
	local agent = string.lower(draft.agent)
	if not config or config.backend ~= "acp" or agent ~= string.lower(config.agent or "")
		or config.workspace ~= (needs_workspace(agent) or draft.workspace) then return true end
	if config.scope ~= "fleet" and (config.scope ~= draft.scope or (draft.scope == "worker" and config.workerId ~= draft.workerId)) then return true end
	if agent == "omp" and draft.model ~= config.model then
		local provider = string.match(draft.model, "^([^/]+)/")
		return not provider or provider ~= string.match(config.model, "^([^/]+)/")
	end
	return false
end

local function overseer_config_save(state, share)
	local overseer = ensure_overseer(state)
	local editor = overseer.config
	if not editor then return end
	local session = find_session(state, editor.coordinatorId)
	if not session then
		overseer.config = nil
		overseer.notice = "Session is no longer available"
		overseer.noticeTone = nil
		return
	end
	if type(editor.generation) ~= "number" or type(session.generation) ~= "number" or session.generation ~= editor.generation then
		overseer.notice = "Session is stale; reopen configuration"
		overseer.noticeTone = "warning"
		return
	end
	local config, problem = config_from_draft(editor.draft, session)
	if not config then
		overseer.notice = problem
		overseer.noticeTone = "warning"
		return
	end
	if not share and needs_sharing(editor.draft, session.config) then
		overseer.notice = "Review the sharing details and use the button below to confirm."
		overseer.noticeTone = "warning"
		return
	end
	overseer.config = nil
	overseer_action(state, {action = "configure", coordinatorId = session.coordinatorId, generation = editor.generation, config = config})
end

local function overseer_state_badge(session)
	local value = string.lower(session.state or "")
	if session.config == nil or value == "off" then return "Off", "muted", false end
	if value == "paused" then return "Paused", "warning", true end
	if value == "error" then return "Error", "error", false end
	if value == "active" then return "Active", "success", false end
	return (session.state ~= "" and session.state or "Active"), "accent", false
end

local function config_summary(session)
	local config = session.config
	if not config then return "Off · not configured" end
	local scope = option_label(overseer_scopes, config.scope)
	if config.scope == "worker" then scope = worker_name(session, config.workerId) or "Worker unavailable" end
	local parts = {overseer_mode_labels[config.mode], scope, option_label(overseer_cadences, config.cadence)}
	if type(config.maxCalls) == "number" then table.insert(parts, "max " .. config.maxCalls .. " calls") end
	return table.concat(parts, " · ")
end

local overseer_action_badges = {
	observed = {"Observed", "accent"},
	escalated = {"Escalated", "warning"},
	recovered = {"Recovered", "success"},
	queued = {"Queued", "pending"},
	injected = {"Injected", "success"},
	interrupted = {"Interrupted", "warning"},
	unavailable = {"Unavailable", "error"},
	sent = {"Sent", "success"},
	blocked = {"Blocked", "warning"},
	discarded = {"Discarded", "muted"},
	dismissed = {"Dismissed", "muted"},
	overridden = {"Overridden", "muted"},
	sending = {"Sending", "pending"},
	interrupting = {"Interrupting", "pending"},
}

local function overseer_decision_view(state, session, decision)
	local overseer = ensure_overseer(state)
	local coord = session.coordinatorId
	local id = decision.id
	local action = string.lower(overseer_text(decision.action) or "")
	local badge = overseer_action_badges[action]
	local blocked = action == "blocked"
	local stale = (type(decision.generation) == "number" and type(session.generation) == "number" and decision.generation ~= session.generation)
		or (overseer_text(decision.coordinatorId) ~= nil and decision.coordinatorId ~= session.coordinatorId)
	local pending = action == "pending" and not stale
	local rule = overseer_text(decision.rule) or "drift"
	local tone = overseer_rule_tones[rule] or "muted"
	local label = overseer_rule_labels[rule] or rule
	local meta = {
		ui.span("Model ", "muted"), ui.span(decision.model == "rules" and "Local rules" or overseer_text(decision.model) or "—", "strong"),
		ui.span(" · Action ", "muted"), ui.span(overseer_text(decision.action) or "pending", badge and badge[2] or "accent"),
	}
	if decision.workerId then table.insert(meta, ui.span(" · " .. (worker_name(session, decision.workerId) or "Former worker"), "muted")) end
	local age = age_label(decision.at)
	if age then table.insert(meta, ui.span(" · " .. age, "muted")) end
	local children = {}
	local head = {ui.badge(label, tone)}
	if badge then table.insert(head, ui.badge(badge[1], badge[2]))
	elseif stale and (action == "pending" or action == "blocked") then table.insert(head, ui.badge("Stale", "muted")) end
	table.insert(head, ui.text({ui.span(overseer_clip(overseer_text(decision.message) or "Finding", 180), "strong")}))
	table.insert(children, ui.node("row", {key = "head", gap = "sm", align = "center", wrap = true}, head))
	local evidence = overseer_text(decision.evidence)
	if evidence then
		table.insert(children, ui.node("text", {key = "evidence", spans = {ui.span("Evidence ", "muted"), ui.span(overseer_clip(evidence, 160), "code")}}))
	end
	table.insert(children, ui.node("text", {key = "meta", spans = meta}))
	if pending then
		table.insert(children, ui.node("row", {key = "actions", gap = "sm", align = "center", wrap = true}, {
			ui.button("Dismiss", {key = "overseer-dismiss", size = "sm", icon = "x", actions = {click = "overseer-dismiss=" .. pair_value(coord, id)}}),
			ui.button("Edit & send", {key = "overseer-edit", size = "sm", icon = "send", actions = {click = "overseer-edit=" .. pair_value(coord, id)}}),
		}))
	elseif blocked and not stale then
		table.insert(children, ui.node("row", {key = "actions", gap = "sm", align = "center", wrap = true}, {
			ui.button("Override", {key = "overseer-override", size = "sm", variant = "danger", icon = "shield-alert", actions = {click = "overseer-override=" .. pair_value(coord, id)}}),
		}))
	end
	local editing = overseer.editing
	if editing and editing.coordinatorId == coord and editing.id == id then
		local target = decision.workerId and (worker_name(session, decision.workerId) or decision.workerId) or "coordinator"
		table.insert(children, ui.node("col", {key = "edit", gap = "xs"}, {
			ui.node("editor", {key = "overseer-send-text", text = editing.text, cursor = utf16_len(editing.text), maxLines = 4, placeholder = "Edit the advice before sending", actions = {click = "overseer-send-focus"}}),
			ui.node("row", {key = "edit-actions", gap = "sm", align = "center", wrap = true}, {
				ui.button("Send to " .. target, {key = "overseer-send", size = "sm", variant = "primary", icon = "send", actions = {click = "overseer-send"}}),
				ui.button("Cancel", {key = "overseer-send-cancel", size = "sm", actions = {click = "overseer-send-cancel"}}),
			}),
		}))
	end
	local override = overseer.confirmOverride
	if override and override.coordinatorId == coord and override.id == id then
		local target = decision.workerId and ("worker " .. decision.workerId) or "session"
		table.insert(children, ui.node("row", {key = "override-confirm", gap = "sm", align = "center", wrap = true}, {
			ui.text({ui.span("Override block for " .. target .. "? Redacted evidence will be forwarded.", "warning")}),
			ui.button("Confirm override", {key = "overseer-override-confirm", size = "sm", variant = "danger", actions = {click = "overseer-override-confirm"}}),
			ui.button("Cancel", {key = "overseer-override-cancel", size = "sm", actions = {click = "overseer-override-cancel"}}),
		}))
	end
	return ui.node("col", {key = "overseer-decision-" .. id, role = "orch.panel.overseer.decision", gap = "xs"}, children)
end

local function overseer_config_field(draft, name, label, placeholder)
	local text = draft[name] or ""
	return ui.node("row", {key = "field-" .. name, gap = "sm", align = "center"}, {
		ui.node("text", {spans = {ui.span(label, "muted")}}),
		ui.node("input", {key = "overseer-field-" .. name, text = text, cursor = draft.focus == name and utf16_len(text) or nil, placeholder = placeholder or label, actions = {click = "overseer-focus=" .. name}}),
	})
end

local function overseer_config_form(editor, session)
	local draft = editor.draft
	local children = {}
	local mode = draft.mode == "enforce" and "steer" or draft.mode
	local options = mode == "observe" and {"Observe (passive)", "Autopilot", "Snitch"} or overseer_modes
	table.insert(children, ui.node("row", {key = "mode", gap = "sm", align = "center", wrap = true}, {
		ui.node("select", {key = "overseer-cfg-mode", value = overseer_mode_labels[mode], options = options, label = "Mode", size = "sm"}),
		ui.text({ui.span(mode == "steer" and "Sends guidance automatically." or mode == "advise" and "Reports findings for your approval." or "Records findings only.", "muted")}),
	}))
	table.insert(children, ui.node("switch", {key = "overseer-cfg-local", variant = "compact", label = "Local rules only", on = draft.backend == "local"}))
	if draft.backend == "acp" then
		local empty = #draft.reviewers == 0
		table.insert(children, ui.node("select", {
			key = "overseer-cfg-agent", value = overseer_text(draft.agent), options = draft.reviewers, label = "Reviewer", size = "sm",
			disabled = empty, placeholder = empty and (draft.loading and "Loading reviewers…" or "No reviewers ready") or "Choose a reviewer",
		}))
		if draft.problem then table.insert(children, ui.text(ui.span(draft.problem, "warning"))) end
		local destination = option_label(draft.reviewers, draft.agent)
		if destination then
			if draft.loading then
				table.insert(children, ui.text(ui.span("Loading models…", "muted")))
			else
				if #draft.models > 0 then
					table.insert(children, ui.node("select", {
						key = "overseer-cfg-model", value = draft.custom and custom_model or overseer_text(draft.model),
						options = draft.models, label = "Model", placeholder = "Choose a model", size = "sm",
					}))
				end
				if #draft.models == 0 or draft.custom then
					table.insert(children, overseer_config_field(draft, "model", "Model ID"))
				end
				if draft.modelEfforts[draft.model] or #draft.efforts > 0 then
					table.insert(children, ui.node("select", {
						key = "overseer-cfg-effort", value = overseer_text(draft.effort) or default_effort,
						options = effort_options(draft), label = "Effort", size = "sm",
					}))
				else
					table.insert(children, overseer_config_field(draft, "effort", "Effort", default_effort))
				end
			end
			if not needs_workspace(draft.agent) then
				table.insert(children, ui.node("switch", {
					key = "overseer-cfg-workspace", variant = "compact", on = draft.workspace, label = "Workspace Auto",
				}))
			end
		end
	end
	local scope = option_label(overseer_scopes, draft.scope)
	table.insert(children, ui.node("switch", {key = "overseer-cfg-advanced", variant = "compact", label = "Advanced · " .. scope .. " · " .. option_label(overseer_cadences, draft.cadence), on = draft.advanced}))
	if draft.advanced then
		table.insert(children, ui.node("row", {key = "selects", gap = "sm", align = "center", wrap = true}, {
			ui.node("select", {key = "overseer-cfg-scope", value = draft.scope, options = overseer_scopes, label = "Scope", size = "sm"}),
			ui.node("select", {key = "overseer-cfg-cadence", value = draft.cadence, options = overseer_cadences, label = "Cadence", size = "sm"}),
		}))
		if draft.scope == "worker" then
			local workers = {}
			for _, worker in ipairs(session.workers) do table.insert(workers, {value = worker.id, label = worker.name}) end
			table.insert(children, ui.node("select", {
				key = "overseer-cfg-worker", label = "Worker", size = "sm", options = workers,
				value = worker_name(session, draft.workerId) and draft.workerId or nil, disabled = #workers == 0,
				placeholder = #workers == 0 and "No workers attached" or "Choose a worker",
			}))
		end
		table.insert(children, overseer_config_field(draft, "maxCalls", "Max calls", "Unlimited"))
		if mode == "steer" then
			table.insert(children, ui.node("switch", {key = "overseer-cfg-guards", variant = "compact", label = "Block actions that trigger deterministic guards", on = draft.mode == "enforce"}))
		end
		local rules = {}
		for _, rule in ipairs(overseer_rules) do
			table.insert(rules, ui.node("switch", {key = "overseer-rule-" .. rule, variant = "compact", label = overseer_rule_labels[rule] or rule, on = draft.rules[rule] == true}))
		end
		table.insert(children, ui.node("text", {spans = {ui.span("Rules", "muted")}}))
		table.insert(children, ui.node("row", {key = "rule-row", gap = "md", wrap = true}, rules))
	end
	local share = needs_sharing(draft, session.config)
	local label = "Save"
	if share then
		label = session.config and "Save & share" or "Enable & share"
		local reviewer = option_label(draft.reviewers, draft.agent) or reviewer_name(draft.agent)
		local target = draft.scope == "worker" and worker_name(session, draft.workerId) or scope
		local disclosure = reviewer .. " (" .. draft.model .. ") will send redacted session evidence to its provider. Scope: " .. target .. "."
		if needs_workspace(draft.agent) or draft.workspace then
			disclosure ..= string.lower(draft.agent) == "omp" and " omp Auto approves all tool calls, including commands and edits."
				or " Workspace Auto may run commands and edit files without asking."
			disclosure ..= " File contents may reach the provider without redaction."
		end
		table.insert(children, ui.text(ui.span(disclosure, "warning")))
	end
	table.insert(children, ui.node("row", {key = "actions", gap = "sm", align = "center", wrap = true}, {
		ui.button(label, {key = "overseer-config-save", size = "sm", variant = "primary", icon = "check", actions = {click = share and "overseer-config-save=share" or "overseer-config-save"}}),
		ui.button("Cancel", {key = "overseer-config-cancel", size = "sm", actions = {click = "overseer-config-cancel"}}),
	}))
	return ui.node("col", {key = "overseer-config-editor", role = "orch.panel.overseer.config", gap = "sm"}, children)
end

local function overseer_session_view(state, session, pane)
	local overseer = ensure_overseer(state)
	local coord = session.coordinatorId
	local state_label, state_tone, paused = overseer_state_badge(session)
	local cwd = pane and overseer_text(pane.cwd)
	local project = cwd and (string.match(cwd, "([^/\\]+)[/\\]*$") or cwd)
	local title = pane and overseer_text(pane.title)
	local identity = {ui.span(project or title or session.provider, "strong")}
	if title and project and title ~= project then
		table.insert(identity, ui.span(" · " .. title))
	elseif not title or title == project then
		table.insert(identity, ui.span(session.pane ~= "" and (" · pane " .. session.pane) or " · Detached", "muted"))
	end
	local heading = {}
	if session.icon then
		table.insert(heading, ui.node("avatar", {icon = session.icon, text = session.provider, title = session.provider, size = "sm"}))
	end
	table.insert(heading, ui.node("text", {spans = identity, grow = 1, title = cwd}))
	table.insert(heading, ui.text(ui.span(state_label, state_tone)))
	local children = {
		ui.node("row", {key = "status", gap = "sm", align = "center"}, heading),
	}
	local config = session.config
	if config then
		local model = config.backend == "local" and "Local rules" or config.model
		local reviewer = config.backend == "acp" and reviewer_name(config.agent)
		local label = {ui.span(model, "strong")}
		if reviewer then table.insert(label, ui.span(" via " .. reviewer, "muted")) end
		if config.effort then table.insert(label, ui.span(" · " .. config.effort, "muted")) end
		if config.workspace then table.insert(label, ui.span(" · Workspace Auto", "muted")) end
		table.insert(children, ui.node("text", {key = "model", spans = label}))
		table.insert(children, ui.node("text", {key = "config", spans = {ui.span("Config " .. config_summary(session), "muted")}}))
	end
	local provider = (project or title) and (session.provider .. " · ") or ""
	table.insert(children, ui.node("text", {key = "coverage", spans = {ui.span(provider .. "Coverage " .. (session.coverage ~= "" and session.coverage or "unknown"), "muted")}}))
	if session.usage.calls > 0 or (session.usage.tokens or 0) > 0 or session.usage.tokensUnknown or session.usage.latencyMs > 0 then
		table.insert(children, ui.node("text", {key = "usage", spans = {ui.span(format_usage(session.usage), "muted")}}))
	end
	if session.error then
		table.insert(children, ui.node("text", {key = "session-error", spans = {ui.span("Error ", "muted"), ui.span(session.error, "warning")}}))
	end
	local buttons = {}
	if overseer.config and overseer.config.coordinatorId == coord then
		table.insert(children, overseer_config_form(overseer.config, session))
	elseif session.config == nil then
		table.insert(buttons, ui.button("Enable Overseer", {key = "overseer-enable", size = "sm", variant = "primary", icon = "play", actions = {click = "overseer-config=" .. coord}}))
	else
		if session.generation > 0 and session.pane ~= "" then
			table.insert(buttons, ui.button("Open chat", {key = "overseer-chat", size = "sm", variant = paused and "quiet" or "primary", actions = {click = "overseer-chat=" .. pair_value(coord, session.generation)}}))
		end
		if paused then
			table.insert(buttons, ui.button("Resume", {key = "overseer-resume", size = "sm", variant = "primary", icon = "play", actions = {click = "overseer-resume=" .. coord}}))
		else
			table.insert(buttons, ui.button("Pause", {key = "overseer-pause", size = "sm", variant = "quiet", actions = {click = "overseer-pause=" .. coord}}))
			table.insert(buttons, ui.button("Review", {key = "overseer-review", size = "sm", variant = "quiet", actions = {click = "overseer-review=" .. coord}}))
		end
		table.insert(buttons, ui.button("Configure", {key = "overseer-configure", size = "sm", variant = "quiet", actions = {click = "overseer-config=" .. coord}}))
		table.insert(buttons, ui.button("Disable", {key = "overseer-disable", size = "sm", variant = "quiet", actions = {click = "overseer-disable=" .. coord}}))
	end
	if #buttons > 0 then
		table.insert(children, ui.node("row", {key = "actions", gap = "xs", align = "center", wrap = true}, buttons))
	end
	local count = #session.workers
	if count > 0 then
		local names = {}
		for i, worker in ipairs(session.workers) do names[i] = worker.name end
		table.insert(children, ui.node("section", {
			key = "workers", head = count .. (count == 1 and " worker" or " workers"), collapsible = true, collapsed = true,
		}, {ui.node("text", {text = table.concat(names, "\n")})}))
	end
	if #session.history > 0 then
		local rows = {}
		for _, decision in ipairs(session.history) do
			table.insert(rows, overseer_decision_view(state, session, decision))
		end
		table.insert(children, ui.node("col", {key = "decisions", gap = "sm"}, rows))
	end
	return ui.node("col", {key = "overseer-session-" .. coord, role = "orch.panel.session", gap = "xs"}, children)
end

local function append_overseer(main, state)
	local overseer = ensure_overseer(state)
	if not overseer.loaded and not overseer.loading and not overseer.error then load_overseer(state, false) end
	local children = {}
	if overseer.error then
		table.insert(children, ui.node("row", {key = "overseer-error", gap = "sm", align = "center", wrap = true}, {
			ui.text({ui.span("Overseer: " .. overseer.error, "warning")}),
			ui.button("Retry", {key = "overseer-retry", size = "sm", actions = {click = "overseer-retry"}}),
		}))
	end
	if overseer.notice then
		table.insert(children, ui.node("text", {key = "overseer-notice", spans = {ui.span(overseer.notice, overseer.noticeTone or "warning")}}))
	end
	local sessions = overseer.sessions
	if not sessions then
		if overseer.loading then
			table.insert(children, ui.node("empty", {key = "overseer-loading", icon = "eye", title = "Loading Overseer…", text = "Reading session policies and decisions from the orchestration broker.", grow = 1}))
		end
	elseif #sessions == 0 then
		table.insert(children, ui.node("empty", {key = "overseer-empty", icon = "eye", title = "No active sessions", text = "Open a coordinator session or attach workers; Overseer stays off until you configure it.", grow = 1}))
	else
		local more = false
		local panes = {}
		local ok, list = pcall(tern.pane.list)
		if ok and type(list) == "table" then
			for _, pane in ipairs(list) do panes[pane.pane] = pane end
		end
		for index, session in ipairs(sessions) do
			if session.hasMore then more = true end
			if index > 1 then table.insert(children, ui.rule()) end
			table.insert(children, overseer_session_view(state, session, panes[tonumber(session.pane)]))
		end
		if more then
			table.insert(children, ui.node("row", {key = "overseer-more", justify = "center"}, {
				ui.button(overseer.loading and "Loading older…" or "Load older decisions", {key = "overseer-older", size = "sm", icon = "history", disabled = overseer.loading, actions = {click = "overseer-older"}}),
			}))
		end
	end
	table.insert(main, ui.node("col", {key = "overseer", gap = "md"}, children))
end

local function set_config_field(draft, field, value)
	if draft[field] == value then return end
	draft[field] = value
	if field == "model" then draft.effort = "" end
end

local function overseer_event(state, ev, cx)
	local overseer = ensure_overseer(state)
	if ev.ev == "focus" then
		local tail = string.match(ev.id or "", "([^%.]+)$")
		local field = tail and string.match(tail, "^overseer%-field%-(.+)$")
		if overseer.config and (field == "model" or field == "effort" or field == "maxCalls") then
			overseer.config.draft.focus = field
			if cx and cx.frame then pcall(cx.frame, cx, {{"focus", ev.id}}) end
		end
		return
	elseif ev.ev == "change" then
		local tail = string.match(ev.id or "", "([^%.]+)$")
		if not tail or not overseer.config then return end
		local draft = overseer.config.draft
		if tail == "overseer-cfg-workspace" and not needs_workspace(draft.agent) then
			draft.workspace = ev.value == true
		elseif tail == "overseer-cfg-local" then
			draft.backend = ev.value and "local" or "acp"
			draft.focus = nil
		elseif tail == "overseer-cfg-agent" and draft.agent ~= ev.value and option_label(draft.reviewers, ev.value) then
			draft.agent, draft.model, draft.effort = ev.value, "", ""
			draft.workspace, draft.custom, draft.focus = false, false, nil
			load_reviewer_options(state, draft)
		elseif tail == "overseer-cfg-model" and option_label(draft.models, ev.value) then
			local custom = ev.value == custom_model
			if not (custom and draft.custom) then
				set_config_field(draft, "model", custom and "" or ev.value)
			end
			draft.custom = custom
			draft.focus = custom and "model" or nil
		elseif tail == "overseer-cfg-effort" and option_label(effort_options(draft), ev.value) then
			draft.effort = ev.value == default_effort and "" or ev.value
			draft.focus = nil
		elseif tail == "overseer-cfg-worker" then
			draft.workerId = ev.value
		elseif tail == "overseer-cfg-advanced" then
			draft.advanced = ev.value == true
			if not draft.advanced and draft.focus == "maxCalls" then draft.focus = nil end
		elseif tail == "overseer-cfg-guards" and (draft.mode == "steer" or draft.mode == "enforce") then
			draft.mode = ev.value and "enforce" or "steer"
		elseif tail == "overseer-cfg-mode" and table.find(overseer_modes, ev.value) then
			draft.mode = ev.value == "Autopilot" and "steer" or "advise"
		elseif tail == "overseer-cfg-scope" and option_label(overseer_scopes, ev.value) then
			draft.scope = ev.value
		elseif tail == "overseer-cfg-cadence" and option_label(overseer_cadences, ev.value) then
			draft.cadence = ev.value
		end
		local rule = string.match(tail, "^overseer%-rule%-(.+)$")
		if rule and draft.rules[rule] ~= nil then
			draft.rules[rule] = ev.value == true
		end
		return
	end
	local act = overseer_text(ev.act)
	if not act then return end
	local value = ev.value
	if act == "overseer-refresh" then
		load_overseer(state, false)
	elseif act == "overseer-retry" then
		overseer.error = nil
		load_overseer(state, false)
	elseif act == "overseer-older" then
		if not overseer.loading then load_overseer(state, true) end
	elseif act == "overseer-chat" and overseer_active(state) and type(value) == "string" then
		local coord, generation = split_pair(value)
		local session = find_session(state, coord)
		if session and session.config and session.pane ~= "" and session.generation > 0
			and tostring(session.generation) == generation and string.match(coord, "^[%w_%-]+$") then
			cx:open("tern-tern-orchestration:overseer/" .. coord .. "/" .. generation)
		end
	elseif act == "overseer-config" then
		local session = find_session(state, value)
		if session then
			overseer.config = {coordinatorId = session.coordinatorId, generation = session.generation, draft = config_draft(session.config)}
			load_reviewer_options(state, overseer.config.draft)
			overseer.notice = nil
			overseer.noticeTone = nil
			overseer.editing = nil
			overseer.confirmOverride = nil
		end
	elseif act == "overseer-config-cancel" then
		overseer.config = nil
		overseer.notice = nil
	elseif act == "overseer-config-save" then
		overseer_config_save(state, value == "share")
	elseif act == "overseer-focus" then
		if overseer.config and (value == "model" or value == "effort" or value == "maxCalls") then
			overseer.config.draft.focus = value
			if cx and cx.frame and ev.id then pcall(cx.frame, cx, {{"focus", ev.id}}) end
		end
	elseif act == "overseer-pause" or act == "overseer-resume" or act == "overseer-review" or act == "overseer-disable" then
		local session = find_session(state, value)
		if session then
			if act == "overseer-disable" then overseer.config = nil end
			overseer_action(state, {action = string.sub(act, #"overseer-" + 1), coordinatorId = session.coordinatorId, generation = session.generation})
		end
	elseif act == "overseer-dismiss" then
		local coord, id = split_pair(value)
		local session = coord and find_session(state, coord)
		if session and id then
			overseer_action(state, {action = "dismiss", coordinatorId = session.coordinatorId, generation = session.generation, id = id})
		end
	elseif act == "overseer-edit" then
		local coord, id = split_pair(value)
		local session = coord and find_session(state, coord)
		local decision = session and find_decision(session, id)
		if session and decision and string.lower(overseer_text(decision.action) or "") == "pending"
			and (type(decision.generation) ~= "number" or type(session.generation) ~= "number" or decision.generation == session.generation) then
			local text = overseer_text(decision.message) or overseer_text(decision.evidence) or ""
			overseer.editing = {coordinatorId = session.coordinatorId, generation = session.generation, id = decision.id, text = text}
			overseer.confirmOverride = nil
			overseer.config = nil
			overseer.notice = nil
			overseer.noticeTone = nil
		end
	elseif act == "overseer-send-focus" then
		if cx and cx.frame and ev.id then pcall(cx.frame, cx, {{"focus", ev.id}}) end
	elseif act == "overseer-send" then
		local editing = overseer.editing
		if editing then
			local session = find_session(state, editing.coordinatorId)
			local decision = session and find_decision(session, editing.id)
			if not session or not decision then
				overseer.editing = nil
				overseer.notice = "Decision is no longer available"
				overseer.noticeTone = nil
			elseif session.generation ~= editing.generation or (decision.generation and decision.generation ~= editing.generation)
				or (decision.coordinatorId and decision.coordinatorId ~= editing.coordinatorId) or string.lower(overseer_text(decision.action) or "") ~= "pending" then
				overseer.editing = nil
				overseer.notice = "Decision is stale; review again"
				overseer.noticeTone = nil
			elseif not string.find(editing.text, "%S") then
				overseer.notice = "Message is empty"
				overseer.noticeTone = nil
			else
				overseer.editing = nil
				overseer_action(state, {action = "send", coordinatorId = session.coordinatorId, generation = editing.generation, id = editing.id, text = editing.text, confirmed = true})
			end
		end
	elseif act == "overseer-send-cancel" then
		overseer.editing = nil
	elseif act == "overseer-override" then
		local coord, id = split_pair(value)
		local session = coord and find_session(state, coord)
		local decision = session and find_decision(session, id)
		if session and decision and string.lower(overseer_text(decision.action) or "") == "blocked" then
			overseer.confirmOverride = {coordinatorId = session.coordinatorId, generation = session.generation, id = decision.id, text = overseer_text(decision.message) or overseer_text(decision.evidence) or ""}
			overseer.editing = nil
			overseer.config = nil
			overseer.notice = nil
			overseer.noticeTone = nil
		end
	elseif act == "overseer-override-confirm" then
		local confirm = overseer.confirmOverride
		if confirm then
			local session = find_session(state, confirm.coordinatorId)
			local decision = session and find_decision(session, confirm.id)
			overseer.confirmOverride = nil
			if not session or not decision then
				overseer.notice = "Decision is no longer available"
				overseer.noticeTone = nil
			elseif session.generation ~= confirm.generation or string.lower(overseer_text(decision.action) or "") ~= "blocked" then
				overseer.notice = "Decision is stale; review again"
				overseer.noticeTone = nil
			else
				overseer_action(state, {action = "override", coordinatorId = session.coordinatorId, generation = confirm.generation, id = confirm.id, text = confirm.text, confirmed = true})
			end
		end
	elseif act == "overseer-override-cancel" then
		overseer.confirmOverride = nil
	end
end

local function overseer_key(state, key)
	local overseer = state.overseer
	if type(overseer) ~= "table" then return false end
	if overseer.confirmOverride then
		if key.name == "escape" then
			overseer.confirmOverride = nil
			return true
		elseif key.name == "tab" then
			return true
		end
	end
	if overseer.config then
		local draft = overseer.config.draft
		if key.name == "escape" then
			overseer.config = nil
			overseer.notice = nil
			return true
		elseif key.name == "enter" and not key.shift then
			overseer_config_save(state)
			return true
		elseif key.name == "tab" then
			return true
		elseif key.name == "backspace" then
			local field = draft.focus
			if field then
				set_config_field(draft, field, backspace_text(draft[field] or ""))
			end
			return true
		elseif key.text and not key.ctrl and not key.meta and not key.alt then
			local field = draft.focus
			if field and not string.find(key.text, "[\r\n]") then
				set_config_field(draft, field, (draft[field] or "") .. key.text)
			end
			return true
		end
		return false
	end
	if overseer.editing then
		local editing = overseer.editing
		if key.name == "escape" then
			overseer.editing = nil
			return true
		elseif key.name == "tab" then
			return true
		elseif key.name == "backspace" then
			editing.text = backspace_text(editing.text)
			return true
		elseif key.text and not key.ctrl and not key.meta and not key.alt then
			editing.text = editing.text .. key.text
			return true
		end
		return false
	end
	return false
end

local empty_views = {
	all = {icon = "sparkle", title = "No active workers", text = "Delegate a task from any coordinator chat to run workers in parallel."},
	history = {icon = "clock", title = "No recent results", text = "Completed workers from recent sessions will appear here."},
}
local function worker_dock()
	return ui.node("row", {gap = "md", align = "center"}, {
		ui.text({ui.span("Tab", "key"), ui.span(" Next view    ", "muted"),
			ui.span("Shift Tab", "key"), ui.span(" Previous view", "muted")}),
	})
end
local function panel_head(state, active, data)
	local items = {ui.node("text", {spans = {ui.span("Workers", "title")}, lines = 1, shrink = 0})}
	local summary
	if active == "settings" then
		summary = "This machine"
	elseif active == "overseer" then
		local overseer = state.overseer
		local count = overseer.sessions and #overseer.sessions or 0
		summary = overseer.error and "Offline" or overseer.loading and "Refreshing…" or count .. (count == 1 and " session" or " sessions")
	elseif data and not data.offline then
		if data.target then
			if data.targetIcon then table.insert(items, ui.node("avatar", {icon = data.targetIcon, text = data.target, size = "sm"})) end
			table.insert(items, ui.node("text", {spans = {ui.span(data.target, "muted")}, title = data.target, grow = 1, basis = 0, min = {w = 0}, lines = 1}))
		end
		if active == "history" then
			summary = #data.recent .. (#data.recent == 1 and " result" or " results")
		else
			local count = 0
			for _, group in ipairs(data.groups) do count += #group.workers end
			summary = count .. " active"
		end
	end
	if summary then table.insert(items, ui.node("text", {key = "summary", shrink = 0, spans = {ui.span(summary, "muted")}})) end
	if active == "overseer" then
		table.insert(items, ui.button("Refresh", {key = "overseer-refresh", size = "sm", variant = "quiet", icon = "refresh", actions = {click = "overseer-refresh"}}))
	end
	return ui.node("row", {key = "head", role = "orch.panel.head", gap = "sm", align = "center"}, items)
end
local function worker_panel_view(state, cx)
	state.routes = {}
	if cx and cx.pane then block_contexts[cx.pane] = cx end
	local data = state.data
	local active = worker_tabs[state.tab].id
	local main = {
		panel_head(state, active, data),
		ui.node("tabs", {key = "tabs", items = worker_tabs, active = active}),
	}
	if active == "settings" then
		if prefs then
			table.insert(main, require("./settings-view").view(state, prefs))
		else
			table.insert(main, ui.node("empty", {title = "Settings unavailable", text = "This version of Tern does not support saved preferences."}))
		end
	elseif active == "overseer" then
		append_overseer(main, state)
	elseif not data or data.offline then
		table.insert(main, ui.node("empty", {
			key = "offline", icon = "sparkle", grow = 1,
			title = data and "Reconnecting to broker…" or "Connecting to broker…",
			text = "Live worker status will appear once the orchestration broker responds.",
		}))
	else
		local entries = {}
		if active == "history" then
			if #data.recent > 0 then table.insert(entries, ui.text(ui.span("Latest results", "strong"))) end
			for index, worker in ipairs(data.recent) do
				if index > 1 then table.insert(entries, ui.rule()) end
				table.insert(entries, worker_view(state, worker, true))
			end
		else
			for index, group in ipairs(data.groups) do
				if index > 1 then table.insert(entries, ui.rule()) end
				local count = #group.workers
				local label = {ui.span(group.label, "strong")}
				if group.state ~= "" then table.insert(label, ui.span(" · " .. group.state, "warning")) end
				local group_row = {}
				if group.icon then table.insert(group_row, ui.node("avatar", {icon = group.icon, text = group.provider or group.label, size = "sm"})) end
				table.insert(group_row, ui.node("text", {spans = label, grow = 1, lines = 2, title = group.modelLabel}))
				table.insert(group_row, ui.text(ui.span(count .. (count == 1 and " worker" or " workers"), "muted")))
				if #group.actions > 0 then table.insert(group_row, worker_buttons(state, group)) end
				table.insert(entries, ui.node("row", {key = group.id, role = "orch.panel.group", gap = "sm", align = "center", wrap = true}, group_row))
				for i, worker in ipairs(group.workers) do
					if i > 1 then table.insert(entries, ui.rule()) end
					table.insert(entries, worker_view(state, worker))
				end
			end
		end
		if #entries == 0 then
			local empty = empty_views[active]
			table.insert(main, ui.node("empty", {key = "empty-" .. active, icon = empty.icon, title = empty.title, text = empty.text, grow = 1}))
		else
			table.insert(main, ui.node("col", {key = active, role = "orch.panel.list", gap = "md"}, entries))
		end
	end
	return {main = ui.col(main), dock = worker_dock()}
end
local function select_worker_tab(state, index)
	state.tab = index
	if overseer_active(state) then
		ensure_overseer_loaded(state)
		schedule_overseer_poll(state)
	end
end
tern.block.define("workers", {
	font = "sans",
	init = function(cx)
		local state = mount_panel({tab = 1, overseer = new_overseer_state()}, cx)
		tern.timer(0, function()
			if active_blocks[cx.pane] == state and not state.data then cx:open("tern-tern-orchestration:workers/ready") end
		end)
		return state
	end,
	unmount = unmount_panel,
	view = worker_panel_view,
	key = function(state, key)
		if overseer_active(state) and overseer_key(state, key) then return true end
		if key.name ~= "tab" or key.ctrl or key.alt or key.meta then return false end
		select_worker_tab(state, (state.tab - 1 + (key.shift and -1 or 1)) % #worker_tabs + 1)
		return true
	end,
	event = function(state, ev, cx)
		local settings = worker_tabs[state.tab].id == "settings"
		local to_overseer = settings and ev.ev == "action" and ev.act == "settings-overseer"
		if to_overseer or (ev.ev == "select" and ev.id == "main.tabs") then
			local item = to_overseer and "overseer" or ev.item
			for index, tab in ipairs(worker_tabs) do
				if item == tab.id then select_worker_tab(state, index); break end
			end
		elseif ev.ev == "action" and ev.id == "main" and ev.act == "workers_snapshot" then
			local ok, data = pcall(tern.json.decode, ev.value)
			if ok and type(data) == "table" and (data.offline or type(data.groups) == "table") then
				state.data, state.received = data, tern.now()
			end
		elseif settings then
			if prefs and active_blocks[cx.pane] == state and require("./settings-view").event(state, ev, cx, prefs) then
				sync_visuals()
			end
		elseif ev.ev == "action" and ev.act == "worker" and state.routes[ev.value] then
			cx:open("tern-tern-orchestration:workers/" .. ev.value)
		elseif (ev.ev == "action" and type(ev.act) == "string" and string.find(ev.act, "overseer-", 1, true) == 1)
			or (overseer_active(state) and (ev.ev == "change" or ev.ev == "focus")) then
			overseer_event(state, ev, cx)
		end
	end,
})

local function define_overseer_chat()
	local function byte_at(text, offset)
		if type(offset) ~= "number" then return nil end
		if offset == 0 then return 1 end
		local units = 0
		for pos, code in utf8.codes(text) do
			if units == offset then return pos end
			units += code > 0xFFFF and 2 or 1
			if units > offset then return nil end
		end
		return units == offset and #text + 1 or nil
	end

	local function edit(state, first, last, text, cursor)
		local draft = state.draft
		if first > last then return false end
		local value = draft.text
		if first ~= last or text ~= "" then
			value = string.sub(value, 1, first - 1) .. text .. string.sub(value, last)
		end
		if not byte_at(value, cursor) then return false end
		if value ~= draft.text then state.error = nil end
		draft.text, draft.cursor = value, cursor
		return true
	end

	local function append_findings(history, page, seen, limit)
		local count = #history
		for _, item in ipairs(page) do
			if not seen[item.id] then
				if #history == limit then return true end
				table.insert(history, item)
				seen[item.id] = #history
			end
		end
		return #page == overseer_page_size and #history > count
	end

	local function request(state, text, older)
		if state.sending or state.stale or (state.fetching and not text and not (older and state.fetching == "latest")) then return end
		local path = "/api/overseer/chat"
		local since = not text and not older and state.token
		local payload
		if text then
			payload = {coordinatorId = state.coordinatorId, generation = state.generation, text = text}
			state.sending, state.error = true, nil
		else
			path ..= "?coordinatorId=" .. state.coordinatorId
			if older then path ..= "&offset=" .. tostring(#state.session.history)
			elseif since then path ..= "&since=" .. since end
			state.fetching = older and "older" or "latest"
		end
		state.token = nil
		state.serial += 1
		local serial = state.serial
		local function failed(message)
			if serial ~= state.serial then return false end
			state.loading, state.fetching = false, false
			if state.sending then
				state.sending = false
				state.error = message
			else
				state.live, state.disconnected = false, message
			end
		end
		overseer_request(state, text and "POST" or "GET", path, payload, function(body)
			if serial ~= state.serial then return false end
			if since and body.unchanged == true then
				state.token, state.fetching = since, false
				return false
			end
			local session = normalize_snapshot(body.session)
			if type(body.messages) ~= "table" or (body.session ~= nil and (not session or session.coordinatorId ~= state.coordinatorId)) then
				failed("Invalid Overseer chat response")
				return
			end
			state.loading, state.fetching, state.sending = false, false, false
			state.disconnected, state.live = nil, false
			if session and session.generation ~= state.generation then
				state.stale = true
				stop_overseer_timer(state.pane)
				return
			end
			state.messages = body.messages
			if text then state.draft = {text = "", cursor = 0} end
			if not session or session.pane == "" then
				state.disconnected = "Coordinator disconnected"
			elseif session.config and (session.state == "active" or session.state == "paused" or session.state == "error") then
				state.live = true
			end
			if not session then return end
			local function publish(more)
				state.session, state.hasMore, state.fetching = session, more, false
				if not text and not older and type(body.token) == "string" and string.match(body.token, "^%x+$") then state.token = body.token end
			end
			local previous = state.session and state.session.history
			if not previous or #previous < overseer_page_size or (not older and not session.hasMore) then
				return publish(session.hasMore)
			end
			local history = older and previous or session.history
			local seen = {}
			for index, item in ipairs(history) do seen[item.id] = index end
			if older then
				local more = append_findings(history, session.history, seen)
				session.history = history
				return publish(more)
			end
			local first = seen[previous[1].id]
			if not first then return publish(true) end
			local target = #previous + first - 1
			if #history >= target then return publish(state.hasMore) end
			state.fetching = "latest"
			local function fetch_page(offset)
				local url = "/api/overseer/chat?coordinatorId=" .. state.coordinatorId .. "&offset=" .. tostring(offset) .. "&sessionOnly=1"
				overseer_request(state, "GET", url, nil, function(result)
					if serial ~= state.serial then return false end
					local page = normalize_snapshot(result.session)
					if not page or page.coordinatorId ~= state.coordinatorId then return failed("Invalid Overseer chat response") end
					if page.generation ~= state.generation then
						state.fetching, state.live, state.stale = false, false, true
						stop_overseer_timer(state.pane)
						return
					end
					local more = append_findings(history, page.history, seen, target)
					if more and offset + overseer_page_size < target then
						fetch_page(offset + overseer_page_size)
						return false
					end
					publish(more and (#history ~= target or state.hasMore))
				end, failed)
			end
			fetch_page(#history)
			return false
		end, failed)
	end

	local function submit(state)
		local text = state.draft.text
		if not state.live or state.sending or not string.find(text, "%S") then return false end
		if utf16_len(text) > 8000 then
			state.error = "Shorten your message to 8,000 characters or fewer."
		else
			request(state, text)
		end
		return true
	end

	local function key(state, k)
		if active_blocks[state.pane] ~= state or not state.live or state.sending or k.ctrl or k.meta or k.alt then return false end
		if k.name == "enter" and not k.shift then return submit(state) end
		local draft = state.draft
		local text, cursor = draft.text, draft.cursor
		local pos = byte_at(text, cursor)
		if k.name == "left" or k.name == "backspace" then
			if pos == 1 then return false end
			local prev = utf8.offset(text, -1, pos)
			local units = pos - prev == 4 and 2 or 1
			return edit(state, prev, k.name == "left" and prev or pos, "", cursor - units)
		elseif k.name == "right" or k.name == "delete" then
			if pos > #text then return false end
			local after = utf8.offset(text, 2, pos) or #text + 1
			local units = after - pos == 4 and 2 or 1
			if k.name == "delete" then return edit(state, pos, after, "", cursor) end
			draft.cursor = cursor + units
		elseif k.name == "home" then
			draft.cursor = 0
		elseif k.name == "end" then
			draft.cursor = utf16_len(text)
		else
			local insert = k.name == "enter" and "\n" or k.text
			if not insert then return false end
			return edit(state, pos, pos, insert, cursor + utf16_len(insert))
		end
		return true
	end

	local function current_worker(state, id)
		if not state.live or type(id) ~= "string" or not string.match(id, "^[%w_%-]+$") then return false end
		for _, worker in ipairs(state.session.workers) do
			if worker.id == id then
				for _, item in ipairs(state.session.history) do
					if item.workerId == id and item.coordinatorId == state.coordinatorId and item.generation == state.generation then return true end
				end
				return false
			end
		end
		return false
	end

	local function event(state, ev, cx)
		if active_blocks[state.pane] ~= state then return end
		if ev.ev == "action" then
			if ev.act == "overseer-send" then
				submit(state)
			elseif ev.act == "overseer-retry" and state.disconnected then
				request(state)
			elseif ev.act == "overseer-older" and state.hasMore then
				request(state, nil, true)
			elseif ev.act == "overseer-evidence" and state.session and find_decision(state.session, ev.value) then
				state.expanded[ev.value] = not state.expanded[ev.value] or nil
			elseif ev.act == "overseer-worker" and current_worker(state, ev.value) then
				cx:open("tern-tern-orchestration:overseer-worker/" .. state.coordinatorId .. "/" .. state.generation .. "/" .. ev.value)
			end
		elseif ev.id == "dock.overseer-draft" and state.live and not state.sending then
			if ev.ev == "focus" then
				cx:frame({{"focus", ev.id}})
			elseif ev.ev == "edit" and type(ev.text) == "string" and ev.len == utf16_len(state.draft.text) then
				local first, last = byte_at(state.draft.text, ev.from), byte_at(state.draft.text, ev.to)
				if first and last then edit(state, first, last, ev.text, ev.cursor) end
			end
		end
	end

	tern.block.define("overseer", {
		font = "sans",
		chat = false,
		features = {"edit"},
		init = function(cx, args, saved)
			local coord = saved and saved.coordinatorId or args[1]
			local generation = tonumber(saved and saved.generation or args[2])
			local state = mount_panel({
				coordinatorId = coord, generation = generation, messages = {}, expanded = {},
				draft = {text = "", cursor = 0}, serial = 0, live = false,
			}, cx)
			if type(coord) ~= "string" or not string.match(coord, "^[%w_%-]+$") or not generation
				or generation < 1 or generation % 1 ~= 0 or generation > 9007199254740991 then
				state.stale = true
				return state
			end
			state.loading = true
			request(state)
			schedule_overseer_poll(state, request)
			return state
		end,
		save = function(state)
			return {coordinatorId = state.coordinatorId, generation = state.generation}
		end,
		view = function(state)
			local render = require("./overseer-view")
			local session = state.session
			local config = session and session.config
			local reviewer = config and (config.backend == "local" and "Local rules" or reviewer_name(config.agent))
			return render(state, config and config_summary(session), reviewer)
		end,
		key = key,
		event = event,
		unmount = unmount_panel,
	})
end
define_overseer_chat()

tern.on("unload", function()
	unloaded = true
	if broker_timer then broker_timer:cancel(); broker_timer = nil end
	for pane in pairs(overseer_timers) do stop_overseer_timer(pane) end
	active_blocks = {}
	block_contexts = {}
end)
