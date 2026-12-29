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
local reference_files = {"remote-execution.md", "distributed-builds.md", "remote-agents.md"}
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
local function sync_skill(name, source)
	local home = tern.getenv(windows and "USERPROFILE" or "HOME")
	if not home or home == "" then return end
	local disabled = name == "tern-visuals" and tern.getenv("TERN_ORCH_VISUALS") == "0"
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
	local bun = find_bun()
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
	if not wraps_agent(agent, tern.getenv("TERN_ORCH_NO_WRAP_AGENTS") or "") then return nil end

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
	{id = "monitor", label = "Monitor"},
}
local worker_states = {
	Running = {status = "running", tone = "pending"},
	Queued = {status = "pending", tone = "muted"},
	Waiting = {status = "pending", tone = "warning"},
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
local monitor_page_size = 20
local monitor_poll_ms = 5000
local monitor_rules = {"test-tampering", "benchmark-mismatch", "premature-completion", "retries", "conflicting-edits", "drift"}
local monitor_modes = {"observe", "advise", "steer", "enforce"}
local monitor_cadences = {"manual", "completion", "checkpoints", "continuous"}
local monitor_backends = {"local", "http", "acp"}
local monitor_scopes = {"session", "worker", "fleet"}
local monitor_rule_labels = {
	["test-tampering"] = "Test tampering",
	["benchmark-mismatch"] = "Benchmark mismatch",
	["premature-completion"] = "Premature completion",
	["retries"] = "Retries",
	["conflicting-edits"] = "Conflicting edits",
	["drift"] = "Drift",
}
local monitor_rule_tones = {
	["test-tampering"] = "error",
	["benchmark-mismatch"] = "warning",
	["premature-completion"] = "warning",
	["retries"] = "info",
	["conflicting-edits"] = "error",
	["drift"] = "accent",
}
local active_blocks = {}
local block_contexts = {}
local monitor_timers = {}

local function monitor_text(value)
	return type(value) == "string" and value ~= "" and value or nil
end

local function monitor_clip(text, limit)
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

local function format_cost(cost)
	if type(cost) ~= "number" then return "cost n/a" end
	if cost == 0 then return "$0" end
	if cost < 0.01 then return string.format("$%.4f", cost) end
	return string.format("$%.2f", cost)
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
	local cost
	if type(usage.cost) == "number" then
		cost = format_cost(usage.cost) .. (usage.costUnknown == true and " (partial)" or "")
	else
		cost = usage.costUnknown == true and "cost unknown" or "cost n/a"
	end
	return string.format("%s calls · %s · %s · %s", format_number(usage.calls), tokens, cost, took)
end

local function format_rate(rate)
	if type(rate) ~= "number" then return "n/a" end
	return string.format("%d%%", math.floor(rate * 100 + 0.5))
end

local function format_delta_rate(value)
	if type(value) ~= "number" then return "n/a" end
	local percent = math.floor(value * 100 + 0.5)
	if percent > 0 then return "+" .. percent .. "%" end
	return percent .. "%"
end

local function format_signed(value, suffix)
	if type(value) ~= "number" then return "n/a" end
	suffix = suffix or ""
	if value > 0 then return "+" .. format_number(value) .. suffix end
	if value < 0 then return "-" .. format_number(-value) .. suffix end
	return "0" .. suffix
end

local function format_signed_cost(value)
	if type(value) ~= "number" then return "n/a" end
	if value > 0 then return "+" .. format_cost(value) end
	if value < 0 then return "-" .. format_cost(-value) end
	return "$0"
end

local function calibration_summary(calibration)
	if type(calibration) ~= "table" then return nil end
	local baseline = type(calibration.baseline) == "table" and calibration.baseline or nil
	local active = type(calibration.active) == "table" and calibration.active or nil
	local comparison = type(calibration.comparison) == "table" and calibration.comparison or nil
	local baseline_label = comparison and monitor_text(comparison.baselineLabel) or "Observe"
	local parts = {}
	local baseline_events = baseline and (tonumber(baseline.events) or 0) or 0
	if baseline and baseline_events > 0 then
		local outcomes = type(baseline.outcomes) == "table" and baseline.outcomes or {}
		local false_positives = type(baseline.falsePositives) == "table" and baseline.falsePositives or {}
		table.insert(parts, string.format("%s: %s events · %s completion · %s Dismissed or overridden",
			baseline_label, format_number(baseline_events), format_rate(outcomes.completionRate), format_rate(false_positives.rate)))
	end
	if comparison and active then
		local deltas = {}
		for _, mode in ipairs({"advise", "steer", "enforce"}) do
			local stats = active[mode]
			local delta = comparison[mode]
			if type(stats) == "table" and (tonumber(stats.events) or 0) > 0 and type(delta) == "table" then
				table.insert(deltas, string.format("%s vs Observe: Δcompletion %s · Δdismissed or overridden %s · Δcalls %s · Δtokens %s · Δcost %s · Δavg latency %s",
					mode,
					format_delta_rate(delta.completionRate),
					format_delta_rate(delta.falsePositiveRate),
					format_signed(delta.calls),
					format_signed(delta.tokens),
					format_signed_cost(delta.cost),
					format_signed(delta.averageLatencyMs, "ms")))
			end
		end
		if #deltas > 0 then table.insert(parts, "Observe vs interventions: " .. table.concat(deltas, " | ")) end
	end
	if #parts == 0 then
		local events = tonumber(calibration.events) or 0
		if events > 0 then
			local outcomes = type(calibration.outcomes) == "table" and calibration.outcomes or {}
			local false_positives = type(calibration.falsePositives) == "table" and calibration.falsePositives or {}
			table.insert(parts, string.format("%s events · %s completion · %s Dismissed or overridden",
				format_number(events), format_rate(outcomes.completionRate), format_rate(false_positives.rate)))
		end
	end
	if #parts == 0 then return nil end
	return table.concat(parts, " | ")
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

local function monitor_short_id(id)
	if #id <= 16 then return id end
	return string.sub(id, 1, 8) .. "…"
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
	local url, token = monitor_text(data.url), monitor_text(data.hostToken)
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
		local message = decoded and type(response) == "table" and monitor_text(response.error)
			or (type(result) == "table" and monitor_text(result.error))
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

local function new_monitor_state()
	return {sessions = nil, loaded = false, loading = false, error = nil, offset = 0, notice = nil, noticeTone = nil, editing = nil, confirmSend = nil, confirmOverride = nil, config = nil}
end

local function ensure_monitor(state)
	if type(state.monitor) ~= "table" then state.monitor = new_monitor_state() end
	if type(state.monitor.sessions) ~= "table" and state.monitor.sessions ~= nil then state.monitor.sessions = nil end
	return state.monitor
end

local function monitor_active(state)
	return worker_tabs[state.tab] ~= nil and worker_tabs[state.tab].id == "monitor"
end

local function rerender(state)
	local cx = state.pane and block_contexts[state.pane]
	if cx and cx.render then pcall(cx.render, cx) end
end

local function stop_monitor_timer(pane)
	local timer = monitor_timers[pane]
	if timer then
		pcall(timer.cancel, timer)
		monitor_timers[pane] = nil
	end
end

local function normalize_usage(raw)
	raw = type(raw) == "table" and raw or {}
	return {
		calls = tonumber(raw.calls) or 0,
		tokens = tonumber(raw.tokens),
		tokensUnknown = raw.tokensUnknown == true,
		cost = type(raw.cost) == "number" and raw.cost or nil,
		costUnknown = raw.costUnknown == true,
		latencyMs = tonumber(raw.latencyMs) or 0,
	}
end

local function normalize_config(raw)
	if type(raw) ~= "table" then return nil end
	return {
		scope = monitor_text(raw.scope) or "session",
		workerId = monitor_text(raw.workerId),
		mode = monitor_text(raw.mode) or "advise",
		cadence = monitor_text(raw.cadence) or "checkpoints",
		backend = monitor_text(raw.backend) or "local",
		model = monitor_text(raw.model) or "rules",
		agent = monitor_text(raw.agent),
		effort = monitor_text(raw.effort),
		endpoint = monitor_text(raw.endpoint),
		keyEnv = monitor_text(raw.keyEnv),
		maxCalls = tonumber(raw.maxCalls),
		maxTokens = tonumber(raw.maxTokens),
		maxCost = tonumber(raw.maxCost),
		inputRate = tonumber(raw.inputRate),
		outputRate = tonumber(raw.outputRate),
		rules = type(raw.rules) == "table" and raw.rules or nil,
	}
end

local function normalize_snapshot(raw)
	if type(raw) ~= "table" then return nil end
	local id = monitor_text(raw.coordinatorId)
	if not id then return nil end
	local workers = {}
	if type(raw.workers) == "table" then
		for _, item in ipairs(raw.workers) do
			if type(item) == "table" then
				local worker_id = monitor_text(item.id)
				if worker_id then table.insert(workers, {id = worker_id, name = monitor_text(item.name) or worker_id}) end
			end
		end
	end
	local history = {}
	if type(raw.history) == "table" then
		for _, item in ipairs(raw.history) do
			if type(item) == "table" and monitor_text(item.id) then table.insert(history, item) end
		end
	end
	return {
		coordinatorId = id,
		generation = tonumber(raw.generation) or 0,
		pane = monitor_text(raw.pane) or "",
		provider = monitor_text(raw.provider) or "",
		workers = workers,
		state = monitor_text(raw.state) or "off",
		coverage = monitor_text(raw.coverage) or "",
		config = normalize_config(raw.config),
		usage = normalize_usage(raw.usage),
		history = history,
		error = monitor_text(raw.error),
		delivery = monitor_text(raw.delivery),
		calibration = raw.calibration,
		hasMore = #history >= monitor_page_size,
	}
end

local function find_session(state, coordinator_id)
	local monitor = ensure_monitor(state)
	for _, session in ipairs(monitor.sessions or {}) do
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
	local monitor = ensure_monitor(state)
	local sessions = monitor.sessions or {}
	monitor.sessions = sessions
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
	monitor.offset = monitor.offset + monitor_page_size
	return added
end

local function refresh_sessions(state, pages)
	local monitor = ensure_monitor(state)
	local existing_by_id = {}
	for _, session in ipairs(monitor.sessions or {}) do existing_by_id[session.coordinatorId] = session end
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
	for _, session in ipairs(sessions) do
		local existing = existing_by_id[session.coordinatorId]
		if existing then
			local index = indices[session.coordinatorId]
			for _, item in ipairs(existing.history) do
				if not index[item.id] then
					table.insert(session.history, item)
					index[item.id] = #session.history
				end
			end
		end
	end
	monitor.sessions = sessions
	monitor.loaded = true
end

local function apply_snapshot(state, raw)
	local fresh = normalize_snapshot(raw)
	if not fresh then return nil end
	local monitor = ensure_monitor(state)
	monitor.loaded = true
	local sessions = monitor.sessions or {}
	monitor.sessions = sessions
	for index, existing in ipairs(sessions) do
		if existing.coordinatorId == fresh.coordinatorId then
			local seen = {}
			for _, decision in ipairs(fresh.history) do seen[decision.id] = true end
			for _, decision in ipairs(existing.history) do
				if not seen[decision.id] then
					seen[decision.id] = true
					table.insert(fresh.history, decision)
				end
			end
			fresh.hasMore = existing.hasMore
			sessions[index] = fresh
			return fresh
		end
	end
	table.insert(sessions, 1, fresh)
	return fresh
end

local function monitor_request(state, method, path, payload, on_ok, on_error)
	local pane = state.pane
	local info = broker_info()
	if not info then
		on_error("Orchestration broker is not running")
		rerender(state)
		return
	end
	local headers = {authorization = "Bearer " .. info.token, ["content-type"] = "application/json"}
	local opts = {method = method, headers = headers, timeout_ms = payload ~= nil and payload.action == "review" and 130000 or 15000}
	if payload ~= nil then opts.body = tern.json.encode(payload) end
	local function finish(result)
		if active_blocks[pane] ~= state then return end
		if pane and not pane_alive(pane) then
			active_blocks[pane] = nil
			stop_monitor_timer(pane)
			return
		end
		local decoded, data = pcall(tern.json.decode, (result and result.body) or "")
		local body = decoded and type(data) == "table" and data or nil
		if result and result.status and result.status >= 200 and result.status < 300 and body then
			on_ok(body)
		else
			local message = body and monitor_text(body.error) or (result and monitor_text(result.error)) or "Broker request failed"
			on_error(message)
		end
		rerender(state)
	end
	local ok, err = pcall(tern.fetch, info.url .. path, opts, finish)
	if not ok then finish({status = 0, error = tostring(err)}) end
end

local function load_monitor(state, append)
	local monitor = ensure_monitor(state)
	if monitor.loading then return end
	monitor.loading = true
	monitor.error = nil
	if append then
		local offset = monitor.offset + monitor_page_size
		monitor_request(state, "GET", "/api/monitor?offset=" .. tostring(offset), nil, function(body)
			monitor.loading = false
			if type(body.sessions) ~= "table" then
				monitor.error = "Invalid monitor response"
				return
			end
			local added = merge_older(state, body.sessions)
			if added == 0 then
				for _, session in ipairs(monitor.sessions or {}) do session.hasMore = false end
			end
		end, function(message)
			monitor.loading = false
			monitor.error = message
		end)
		return
	end
	local last_offset = monitor.offset > 0 and monitor.offset or 0
	local pages = {}
	local function fetch_page(offset)
		monitor_request(state, "GET", "/api/monitor?offset=" .. tostring(offset), nil, function(body)
			if type(body.sessions) ~= "table" then
				monitor.loading = false
				monitor.error = "Invalid monitor response"
				return
			end
			table.insert(pages, body.sessions)
			if offset + monitor_page_size <= last_offset then
				fetch_page(offset + monitor_page_size)
			else
				refresh_sessions(state, pages)
				monitor.loading = false
				monitor.notice = nil
				monitor.noticeTone = nil
			end
		end, function(message)
			monitor.loading = false
			monitor.error = message
		end)
	end
	fetch_page(0)
end

local function monitor_delivery_outcome(snapshot, payload)
	local direct = monitor_text(snapshot.delivery)
	if direct then return direct end
	if payload and payload.id and type(snapshot.history) == "table" then
		for _, entry in ipairs(snapshot.history) do
			if type(entry) == "table" and entry.id == payload.id
				and (entry.coordinatorId == nil or entry.coordinatorId == snapshot.coordinatorId)
				and (entry.generation == nil or entry.generation == snapshot.generation) then
				local action = string.lower(monitor_text(entry.action) or "")
				if action == "queued" or action == "injected" or action == "interrupted" or action == "unavailable" then return action end
			end
		end
	end
	return nil
end

local function monitor_action(state, payload)
	local monitor = ensure_monitor(state)
	monitor.notice = nil
	monitor.noticeTone = nil
	monitor_request(state, "POST", "/api/monitor", payload, function(snapshot)
		if not apply_snapshot(state, snapshot) then
			monitor.error = "Invalid monitor response"
			return
		end
		local outcome = monitor_delivery_outcome(snapshot, payload)
		if outcome then
			monitor.notice = "Monitor intervention " .. outcome
			monitor.noticeTone = outcome == "unavailable" and "error" or "success"
		end
	end, function(message)
		monitor.notice = message
		monitor.noticeTone = "warning"
	end)
end

local function ensure_monitor_loaded(state)
	local monitor = ensure_monitor(state)
	if monitor.loading then return end
	if monitor.sessions == nil and not monitor.error then load_monitor(state, false) end
end

local function schedule_monitor_poll(state)
	local pane = state.pane
	if not pane or not monitor_active(state) then return end
	if monitor_timers[pane] then return end
	local ok, timer = pcall(tern.timer, monitor_poll_ms, function()
		monitor_timers[pane] = nil
		if active_blocks[pane] ~= state then return end
		if not pane_alive(pane) then
			active_blocks[pane] = nil
			return
		end
		if monitor_active(state) then
			local monitor = ensure_monitor(state)
			if not monitor.loading then load_monitor(state, false) end
			schedule_monitor_poll(state)
		end
	end)
	if ok then monitor_timers[pane] = timer end
end

local function default_config()
	return {scope = "session", mode = "advise", cadence = "checkpoints", backend = "local", model = "rules"}
end

local function config_draft(config)
	config = config or default_config()
	local enabled = {}
	for _, rule in ipairs(monitor_rules) do enabled[rule] = false end
	if type(config.rules) == "table" then
		for _, rule in ipairs(config.rules) do
			if enabled[rule] ~= nil then enabled[rule] = true end
		end
	else
		for _, rule in ipairs(monitor_rules) do enabled[rule] = true end
	end
	return {
		scope = config.scope or "session",
		mode = config.mode or "advise",
		cadence = config.cadence or "checkpoints",
		backend = config.backend or "local",
		model = config.model or (config.backend == "local" and "rules" or ""),
		agent = config.agent or "",
		effort = config.effort or "",
		endpoint = config.endpoint or "",
		keyEnv = config.keyEnv or "",
		workerId = config.workerId or "",
		maxCalls = type(config.maxCalls) == "number" and tostring(config.maxCalls) or "",
		maxTokens = config.backend ~= "acp" and type(config.maxTokens) == "number" and tostring(config.maxTokens) or "",
		maxCost = config.backend ~= "acp" and type(config.maxCost) == "number" and tostring(config.maxCost) or "",
		inputRate = type(config.inputRate) == "number" and tostring(config.inputRate) or "",
		outputRate = type(config.outputRate) == "number" and tostring(config.outputRate) or "",
		rules = enabled,
		disclose = false,
		focus = "model",
	}
end

local function config_destination(draft)
	if draft.backend == "http" then return monitor_text(draft.endpoint) or "the configured endpoint" end
	if draft.backend == "acp" then return monitor_text(draft.agent) or "the selected agent" end
	return nil
end

local function config_from_draft(draft)
	local backend = draft.backend
	local model = monitor_text(draft.model)
	if not model then return nil, "Model is required" end
	local config = {scope = draft.scope, mode = draft.mode, cadence = draft.cadence, backend = backend, model = model}
	if draft.scope == "worker" then
		local worker_id = monitor_text(draft.workerId)
		if not worker_id then return nil, "Worker ID is required for worker scope" end
		config.workerId = worker_id
	end
	if backend == "http" then
		local endpoint = monitor_text(draft.endpoint)
		if not endpoint then return nil, "Endpoint URL is required for HTTP backend" end
		config.endpoint = endpoint
		if monitor_text(draft.keyEnv) then config.keyEnv = monitor_text(draft.keyEnv) end
	elseif backend == "acp" then
		local agent = monitor_text(draft.agent)
		if not agent then return nil, "Agent is required for ACP backend" end
		config.agent = agent
		if monitor_text(draft.effort) then config.effort = monitor_text(draft.effort) end
	end
	if backend == "http" or backend == "acp" then
		if draft.disclose ~= true then
			return nil, "Confirm redacted data forwarding to " .. tostring(backend == "http" and config.endpoint or config.agent)
		end
	end
	local allowed_limits = {
		["local"] = {maxCalls = true, maxTokens = true, maxCost = true},
		["http"] = {maxCalls = true, maxTokens = true, maxCost = true, inputRate = true, outputRate = true},
		["acp"] = {maxCalls = true},
	}
	local limits = allowed_limits[backend] or {}
	for _, key in ipairs({"maxCalls", "maxTokens", "maxCost", "inputRate", "outputRate"}) do
		if limits[key] then
			local raw = monitor_text(draft[key])
			if raw then
				local value = tonumber(raw)
				if not value or value ~= value or value < 0 then return nil, key .. " must be a non-negative number" end
				config[key] = value
			end
		end
	end
	local rules, all = {}, true
	for _, rule in ipairs(monitor_rules) do
		if draft.rules[rule] then table.insert(rules, rule) else all = false end
	end
	if #rules == 0 then return nil, "Select at least one rule" end
	if not all then config.rules = rules end
	return config, nil
end

local function monitor_config_save(state)
	local monitor = ensure_monitor(state)
	local editor = monitor.config
	if not editor then return end
	local session = find_session(state, editor.coordinatorId)
	if not session then
		monitor.config = nil
		monitor.notice = "Session is no longer available"
		monitor.noticeTone = nil
		return
	end
	if type(editor.generation) ~= "number" or type(session.generation) ~= "number" or session.generation ~= editor.generation then
		monitor.notice = "Session is stale; reopen configuration"
		monitor.noticeTone = "warning"
		return
	end
	local config, problem = config_from_draft(editor.draft)
	if not config then
		monitor.notice = problem
		monitor.noticeTone = "warning"
		return
	end
	monitor.config = nil
	monitor_action(state, {action = "configure", coordinatorId = session.coordinatorId, generation = editor.generation, config = config})
end

local function monitor_state_badge(session)
	local value = string.lower(session.state or "")
	if session.config == nil or value == "off" then return "Off", "muted", false end
	if value == "paused" then return "Paused", "warning", true end
	if value == "error" then return "Error", "error", false end
	if value == "active" then return "Active", "success", false end
	return (session.state ~= "" and session.state or "Active"), "accent", false
end

local function config_summary(config)
	if not config then return "Off · not configured" end
	local parts = {config.scope or "session", config.mode or "advise", config.cadence or "checkpoints", config.backend or "local"}
	local model = config.model or "rules"
	if config.backend == "acp" and config.agent then
		model = config.agent .. " / " .. model .. (config.effort and (" · " .. config.effort) or "")
	elseif config.effort then
		model = model .. " · " .. config.effort
	end
	table.insert(parts, model)
	if config.scope == "worker" and config.workerId then table.insert(parts, "worker " .. config.workerId) end
	if type(config.maxCalls) == "number" then table.insert(parts, "max " .. config.maxCalls .. " calls") end
	if config.backend ~= "acp" then
		if type(config.maxTokens) == "number" then table.insert(parts, "max " .. config.maxTokens .. " tokens") end
		if type(config.maxCost) == "number" then table.insert(parts, "budget " .. format_cost(config.maxCost)) end
	end
	return table.concat(parts, " · ")
end

local function workers_summary(session)
	if #session.workers == 0 then return "No workers attached · session-level supervision" end
	local names = {}
	for _, worker in ipairs(session.workers) do table.insert(names, worker.name) end
	return "Workers: " .. table.concat(names, ", ")
end

local monitor_action_badges = {
	observed = {"Observed", "accent"},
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

local function monitor_decision_view(state, session, decision)
	local monitor = ensure_monitor(state)
	local coord = session.coordinatorId
	local id = decision.id
	local action = string.lower(monitor_text(decision.action) or "")
	local badge = monitor_action_badges[action]
	local blocked = action == "blocked"
	local stale = (type(decision.generation) == "number" and type(session.generation) == "number" and decision.generation ~= session.generation)
		or (monitor_text(decision.coordinatorId) ~= nil and decision.coordinatorId ~= session.coordinatorId)
	local pending = action == "pending" and not stale
	local rule = monitor_text(decision.rule) or "drift"
	local tone = monitor_rule_tones[rule] or "muted"
	local label = monitor_rule_labels[rule] or rule
	local meta = {
		ui.span("Model ", "muted"), ui.span(monitor_text(decision.model) or "—", "strong"),
		ui.span(" · Action ", "muted"), ui.span(monitor_text(decision.action) or "pending", badge and badge[2] or "accent"),
	}
	local age = age_label(decision.at)
	if age then table.insert(meta, ui.span(" · " .. age, "muted")) end
	local children = {}
	local head = {ui.badge(label, tone)}
	if badge then table.insert(head, ui.badge(badge[1], badge[2]))
	elseif stale and (action == "pending" or action == "blocked") then table.insert(head, ui.badge("Stale", "muted")) end
	table.insert(head, ui.text({ui.span(monitor_clip(monitor_text(decision.message) or "Finding", 180), "strong")}))
	table.insert(children, ui.node("row", {key = "head", gap = "sm", align = "center", wrap = true}, head))
	local evidence = monitor_text(decision.evidence)
	if evidence then
		table.insert(children, ui.node("text", {key = "evidence", spans = {ui.span("Evidence ", "muted"), ui.span(monitor_clip(evidence, 160), "code")}}))
	end
	table.insert(children, ui.node("text", {key = "meta", spans = meta}))
	if pending then
		table.insert(children, ui.node("row", {key = "actions", gap = "sm", align = "center", wrap = true}, {
			ui.button("Dismiss", {key = "mon-dismiss", size = "sm", icon = "x", actions = {click = "mon-dismiss=" .. pair_value(coord, id)}}),
			ui.button("Edit & send", {key = "mon-edit", size = "sm", icon = "send", actions = {click = "mon-edit=" .. pair_value(coord, id)}}),
		}))
	elseif blocked and not stale then
		table.insert(children, ui.node("row", {key = "actions", gap = "sm", align = "center", wrap = true}, {
			ui.button("Override", {key = "mon-override", size = "sm", variant = "danger", icon = "shield-alert", actions = {click = "mon-override=" .. pair_value(coord, id)}}),
		}))
	end
	local editing = monitor.editing
	if editing and editing.coordinatorId == coord and editing.id == id then
		table.insert(children, ui.node("col", {key = "edit", gap = "xs"}, {
			ui.node("editor", {key = "mon-send-text", text = editing.text, cursor = utf16_len(editing.text), maxLines = 4, placeholder = "Edit the advice before sending", actions = {click = "mon-send-focus"}}),
			ui.node("row", {key = "edit-actions", gap = "sm", align = "center", wrap = true}, {
				ui.button("Send", {key = "mon-send", size = "sm", variant = "primary", icon = "send", actions = {click = "mon-send"}}),
				ui.button("Cancel", {key = "mon-send-cancel", size = "sm", actions = {click = "mon-send-cancel"}}),
			}),
		}))
	end
	local confirm = monitor.confirmSend
	if confirm and confirm.coordinatorId == coord and confirm.id == id then
		local target = decision.workerId and ("worker " .. decision.workerId) or "session"
		table.insert(children, ui.node("row", {key = "confirm", gap = "sm", align = "center", wrap = true}, {
			ui.text({ui.span("Send to " .. target .. "?", "warning")}),
			ui.button("Confirm send", {key = "mon-send-confirm", size = "sm", variant = "danger", actions = {click = "mon-send-confirm"}}),
			ui.button("Cancel", {key = "mon-send-confirm-cancel", size = "sm", actions = {click = "mon-send-cancel"}}),
		}))
	end
	local override = monitor.confirmOverride
	if override and override.coordinatorId == coord and override.id == id then
		local target = decision.workerId and ("worker " .. decision.workerId) or "session"
		table.insert(children, ui.node("row", {key = "override-confirm", gap = "sm", align = "center", wrap = true}, {
			ui.text({ui.span("Override block for " .. target .. "? Redacted evidence will be forwarded.", "warning")}),
			ui.button("Confirm override", {key = "mon-override-confirm", size = "sm", variant = "danger", actions = {click = "mon-override-confirm"}}),
			ui.button("Cancel", {key = "mon-override-cancel", size = "sm", actions = {click = "mon-override-cancel"}}),
		}))
	end
	return ui.node("col", {key = "mon-decision-" .. id, role = "orch.panel.monitor.decision", gap = "xs"}, children)
end

local function monitor_config_field(draft, name, label, placeholder)
	local text = draft[name] or ""
	return ui.node("row", {key = "field-" .. name, gap = "sm", align = "center"}, {
		ui.node("text", {spans = {ui.span(label, "muted")}}),
		ui.node("input", {key = "mon-field-" .. name, text = text, cursor = draft.focus == name and utf16_len(text) or nil, placeholder = placeholder or label, actions = {click = "mon-focus=" .. name}}),
	})
end

local function monitor_config_form(editor)
	local draft = editor.draft
	local children = {}
	table.insert(children, ui.node("text", {key = "title", spans = {ui.span(editor.isNew and "Enable Monitor" or "Edit Monitor configuration", "strong")}}))
	table.insert(children, ui.node("row", {key = "selects", gap = "sm", align = "center", wrap = true}, {
		ui.node("select", {key = "mon-cfg-scope", value = draft.scope, options = monitor_scopes, label = "Scope", size = "sm"}),
		ui.node("select", {key = "mon-cfg-mode", value = draft.mode, options = monitor_modes, label = "Mode", size = "sm"}),
		ui.node("select", {key = "mon-cfg-cadence", value = draft.cadence, options = monitor_cadences, label = "Cadence", size = "sm"}),
		ui.node("select", {key = "mon-cfg-backend", value = draft.backend, options = monitor_backends, label = "Backend", size = "sm"}),
	}))
	if draft.scope == "worker" then
		table.insert(children, monitor_config_field(draft, "workerId", "Worker ID", "worker id"))
	end
	table.insert(children, monitor_config_field(draft, "model", "Model", draft.backend == "local" and "rules" or "model"))
	if draft.backend == "local" then
		table.insert(children, ui.node("text", {key = "local-hint", spans = {ui.span("Local backend requires model 'rules'.", "muted")}}))
	end
	if draft.backend == "acp" then
		table.insert(children, monitor_config_field(draft, "agent", "Agent", "catalog agent"))
		table.insert(children, monitor_config_field(draft, "effort", "Effort", "low / medium / high"))
	end
	if draft.backend == "http" then
		table.insert(children, monitor_config_field(draft, "endpoint", "Endpoint", "https://…/chat/completions"))
		table.insert(children, monitor_config_field(draft, "keyEnv", "Key env", "API key env var"))
	end
	local destination = config_destination(draft)
	if destination then
		table.insert(children, ui.node("text", {key = "disclosure", spans = {ui.span("Redacted session evidence (intent, assignments, tool metadata and decisions) will be forwarded to " .. destination .. ".", "warning")}}))
		table.insert(children, ui.node("switch", {key = "mon-cfg-disclose", variant = "compact", label = "I confirm redacted data may be forwarded to " .. destination, on = draft.disclose == true}))
	end
	local estimate = draft.backend == "http"
	local token_label = estimate and "Max tokens (estimate, provider-dependent)" or "Max tokens"
	local cost_label = estimate and "Max cost (estimate, provider-dependent)" or "Max cost"
	local limits = {
		monitor_config_field(draft, "maxCalls", "Max calls", "unlimited"),
	}
	if draft.backend ~= "acp" then
		table.insert(limits, monitor_config_field(draft, "maxTokens", token_label, "unlimited"))
		table.insert(limits, monitor_config_field(draft, "maxCost", cost_label, "USD"))
	end
	if draft.backend == "http" then
		table.insert(limits, monitor_config_field(draft, "inputRate", "Input $/M (estimate, provider-dependent)", "rate"))
		table.insert(limits, monitor_config_field(draft, "outputRate", "Output $/M (estimate, provider-dependent)", "rate"))
	end
	table.insert(children, ui.node("row", {key = "limits", gap = "sm", align = "center", wrap = true}, limits))
	if estimate then
		table.insert(children, ui.node("text", {key = "http-estimate-hint", spans = {ui.span("HTTP token and cost limits are estimates; actual usage depends on the provider's tokenizer and pricing.", "muted")}}))
	end
	local rules = {}
	for _, rule in ipairs(monitor_rules) do
		table.insert(rules, ui.node("switch", {key = "mon-rule-" .. rule, variant = "compact", label = monitor_rule_labels[rule] or rule, on = draft.rules[rule] == true}))
	end
	table.insert(children, ui.node("col", {key = "rules", gap = "xs"}, {
		ui.node("text", {spans = {ui.span("Rules", "muted")}}),
		ui.node("row", {key = "rule-row", gap = "md", wrap = true}, rules),
	}))
	table.insert(children, ui.node("row", {key = "actions", gap = "sm", align = "center", wrap = true}, {
		ui.button("Save", {key = "mon-config-save", size = "sm", variant = "primary", icon = "check", actions = {click = "mon-config-save"}}),
		ui.button("Cancel", {key = "mon-config-cancel", size = "sm", actions = {click = "mon-config-cancel"}}),
	}))
	return ui.node("col", {key = "mon-config-editor", role = "orch.panel.monitor.config", gap = "sm"}, children)
end

local function monitor_session_view(state, session)
	local monitor = ensure_monitor(state)
	local coord = session.coordinatorId
	local state_label, state_tone, paused = monitor_state_badge(session)
	local model_label = "—"
	if session.config then
		local config = session.config
		model_label = config.model or "rules"
		if config.backend == "acp" and config.agent then
			model_label = config.agent .. " / " .. model_label .. (config.effort and (" · " .. config.effort) or "")
		elseif config.effort then
			model_label = model_label .. " · " .. config.effort
		end
		if config.backend == "http" then model_label = model_label .. " · HTTP" end
	end
	local children = {}
	table.insert(children, ui.node("row", {key = "status", gap = "sm", align = "center", wrap = true}, {
		ui.badge(state_label, state_tone),
		ui.text({ui.span("Coverage ", "muted"), ui.span(session.coverage ~= "" and session.coverage or "unknown", "strong")}),
		ui.text({ui.span("Model ", "muted"), ui.span(model_label, "strong")}),
		ui.text({ui.span(tostring(#session.workers) .. (#session.workers == 1 and " worker" or " workers"), "muted")}),
	}))
	table.insert(children, ui.node("text", {key = "usage", spans = {ui.span("Usage ", "muted"), ui.span(format_usage(session.usage), "num")}}))
	table.insert(children, ui.node("text", {key = "config", spans = {ui.span("Config ", "muted"), ui.span(config_summary(session.config), "muted")}}))
	local calibration = calibration_summary(session.calibration)
	if calibration then
		table.insert(children, ui.node("text", {key = "calibration", spans = {ui.span("Calibration ", "muted"), ui.span(calibration, "muted")}}))
	end
	table.insert(children, ui.node("text", {key = "workers", spans = {ui.span(workers_summary(session), "muted")}}))
	if session.error then
		table.insert(children, ui.node("text", {key = "session-error", spans = {ui.span("Error ", "muted"), ui.span(session.error, "warning")}}))
	end
	local buttons = {}
	if session.config == nil then
		table.insert(buttons, ui.button("Enable Monitor", {key = "mon-enable", size = "sm", variant = "primary", icon = "play", actions = {click = "mon-enable=" .. coord}}))
		table.insert(buttons, ui.button("Configure", {key = "mon-configure", size = "sm", icon = "gear", actions = {click = "mon-config=" .. coord}}))
	else
		if paused then
			table.insert(buttons, ui.button("Resume", {key = "mon-resume", size = "sm", variant = "primary", icon = "play", actions = {click = "mon-resume=" .. coord}}))
		else
			table.insert(buttons, ui.button("Pause", {key = "mon-pause", size = "sm", icon = "pause", actions = {click = "mon-pause=" .. coord}}))
			table.insert(buttons, ui.button("Review", {key = "mon-review", size = "sm", icon = "eye", actions = {click = "mon-review=" .. coord}}))
		end
		table.insert(buttons, ui.button("Configure", {key = "mon-configure", size = "sm", icon = "gear", actions = {click = "mon-config=" .. coord}}))
		table.insert(buttons, ui.button("Disable", {key = "mon-disable", size = "sm", icon = "x", actions = {click = "mon-disable=" .. coord}}))
	end
	table.insert(children, ui.node("row", {key = "actions", gap = "sm", align = "center", wrap = true}, buttons))
	if monitor.config and monitor.config.coordinatorId == coord then
		table.insert(children, monitor_config_form(monitor.config))
	end
	if #session.history == 0 then
		table.insert(children, ui.node("text", {key = "no-decisions", spans = {ui.span("No decisions yet", "muted")}}))
	else
		local rows = {}
		for _, decision in ipairs(session.history) do
			table.insert(rows, monitor_decision_view(state, session, decision))
		end
		table.insert(children, ui.node("col", {key = "decisions", gap = "sm"}, rows))
	end
	local head = {
		ui.span(session.provider ~= "" and session.provider or "Session", "strong"),
		ui.span(" · ", "muted"), ui.span(monitor_short_id(coord), "muted"),
		ui.span(" · pane ", "muted"), ui.span(session.pane ~= "" and session.pane or "?", "muted"),
	}
	return ui.card(head, children, {key = "mon-session-" .. coord, icon = "monitor"})
end

local function monitor_badge(state)
	local monitor = state.monitor
	if type(monitor) ~= "table" or type(monitor.sessions) ~= "table" or #monitor.sessions == 0 then return nil end
	return tostring(#monitor.sessions)
end

local function append_monitor(main, state, cx)
	local monitor = ensure_monitor(state)
	if not monitor.loaded and not monitor.loading and not monitor.error then load_monitor(state, false) end
	local children = {}
	table.insert(children, ui.node("row", {key = "mon-head", justify = "between", align = "center", wrap = true, gap = "sm"}, {
		ui.text({ui.span(monitor.loading and "Refreshing monitor…" or "Session and fleet supervision", "muted")}),
		ui.button("Refresh", {key = "mon-refresh", size = "sm", icon = "refresh", actions = {click = "mon-refresh"}}),
	}))
	if monitor.error then
		table.insert(children, ui.node("row", {key = "mon-error", gap = "sm", align = "center", wrap = true}, {
			ui.text({ui.span("Monitor: " .. monitor.error, "warning")}),
			ui.button("Retry", {key = "mon-retry", size = "sm", actions = {click = "mon-retry"}}),
		}))
	end
	if monitor.notice then
		table.insert(children, ui.node("text", {key = "mon-notice", spans = {ui.span(monitor.notice, monitor.noticeTone or "warning")}}))
	end
	local sessions = monitor.sessions
	if not sessions then
		if monitor.loading then
			table.insert(children, ui.node("empty", {key = "mon-loading", icon = "monitor", title = "Loading monitor…", text = "Reading session policies and decisions from the orchestration broker.", grow = 1}))
		end
	elseif #sessions == 0 then
		table.insert(children, ui.node("empty", {key = "mon-empty", icon = "monitor", title = "No sessions to monitor", text = "Open a coordinator session or attach workers; Monitor stays off until you configure it.", grow = 1}))
	else
		local more = false
		for _, session in ipairs(sessions) do
			if session.hasMore then more = true end
			table.insert(children, monitor_session_view(state, session))
		end
		if more then
			table.insert(children, ui.node("row", {key = "mon-more", justify = "center"}, {
				ui.button(monitor.loading and "Loading older…" or "Load older decisions", {key = "mon-older", size = "sm", icon = "history", disabled = monitor.loading, actions = {click = "mon-older"}}),
			}))
		end
	end
	table.insert(main, ui.node("col", {key = "monitor", gap = "md"}, children))
end

local function monitor_event(state, ev, cx)
	local monitor = ensure_monitor(state)
	if ev.ev == "focus" then
		local tail = string.match(ev.id or "", "([^%.]+)$")
		local field = tail and string.match(tail, "^mon%-field%-(.+)$")
		if field and monitor.config and monitor.config.draft[field] ~= nil then
			monitor.config.draft.focus = field
			if cx and cx.frame then pcall(cx.frame, cx, {{"focus", ev.id}}) end
		end
		return
	elseif ev.ev == "change" then
		local tail = string.match(ev.id or "", "([^%.]+)$")
		if not tail or not monitor.config then return end
		local draft = monitor.config.draft
		if tail == "mon-cfg-disclose" and type(ev.value) == "boolean" then
			draft.disclose = ev.value
			return
		end
		local select_field = string.match(tail, "^mon%-cfg%-(%a+)$")
		if select_field and draft[select_field] ~= nil and type(ev.value) == "string" then
			draft[select_field] = ev.value
			if select_field == "backend" or select_field == "endpoint" or select_field == "agent" then draft.disclose = false end
			return
		end
		local rule = string.match(tail, "^mon%-rule%-(.+)$")
		if rule and draft.rules[rule] ~= nil then
			draft.rules[rule] = ev.value == true
		end
		return
	end
	local act = monitor_text(ev.act)
	if not act then return end
	local value = ev.value
	if act == "mon-refresh" then
		load_monitor(state, false)
	elseif act == "mon-retry" then
		monitor.error = nil
		load_monitor(state, false)
	elseif act == "mon-older" then
		if not monitor.loading then load_monitor(state, true) end
	elseif act == "mon-enable" or act == "mon-config" then
		local session = find_session(state, value)
		if session then
			monitor.config = {coordinatorId = session.coordinatorId, generation = session.generation, isNew = session.config == nil, draft = config_draft(session.config)}
			monitor.notice = nil
			monitor.noticeTone = nil
			monitor.editing = nil
			monitor.confirmSend = nil
			monitor.confirmOverride = nil
		end
	elseif act == "mon-config-cancel" then
		monitor.config = nil
		monitor.notice = nil
	elseif act == "mon-config-save" then
		monitor_config_save(state)
	elseif act == "mon-focus" then
		if monitor.config and type(value) == "string" and monitor.config.draft[value] ~= nil then
			monitor.config.draft.focus = value
			if cx and cx.frame and ev.id then pcall(cx.frame, cx, {{"focus", ev.id}}) end
		end
	elseif act == "mon-pause" or act == "mon-resume" or act == "mon-review" or act == "mon-disable" then
		local session = find_session(state, value)
		if session then
			if act == "mon-disable" then monitor.config = nil end
			monitor_action(state, {action = string.sub(act, 5), coordinatorId = session.coordinatorId, generation = session.generation})
		end
	elseif act == "mon-dismiss" then
		local coord, id = split_pair(value)
		local session = coord and find_session(state, coord)
		if session and id then
			monitor_action(state, {action = "dismiss", coordinatorId = session.coordinatorId, generation = session.generation, id = id})
		end
	elseif act == "mon-edit" then
		local coord, id = split_pair(value)
		local session = coord and find_session(state, coord)
		local decision = session and find_decision(session, id)
		if session and decision and string.lower(monitor_text(decision.action) or "") == "pending"
			and (type(decision.generation) ~= "number" or type(session.generation) ~= "number" or decision.generation == session.generation) then
			local text = monitor_text(decision.message) or monitor_text(decision.evidence) or ""
			monitor.editing = {coordinatorId = session.coordinatorId, generation = session.generation, id = decision.id, text = text}
			monitor.confirmSend = nil
			monitor.confirmOverride = nil
			monitor.config = nil
			monitor.notice = nil
			monitor.noticeTone = nil
		end
	elseif act == "mon-send-focus" then
		if cx and cx.frame and ev.id then pcall(cx.frame, cx, {{"focus", ev.id}}) end
	elseif act == "mon-send" then
		local editing = monitor.editing
		if editing then
			local session = find_session(state, editing.coordinatorId)
			local decision = session and find_decision(session, editing.id)
			if not session or not decision then
				monitor.editing = nil
				monitor.notice = "Decision is no longer available"
				monitor.noticeTone = nil
			elseif session.generation ~= editing.generation or string.lower(monitor_text(decision.action) or "") ~= "pending" then
				monitor.editing = nil
				monitor.notice = "Decision is stale; review again"
				monitor.noticeTone = nil
			elseif not monitor_text(editing.text) then
				monitor.notice = "Message is empty"
				monitor.noticeTone = nil
			else
				monitor.confirmSend = {coordinatorId = session.coordinatorId, generation = editing.generation, id = editing.id, text = editing.text}
				monitor.editing = nil
			end
		end
	elseif act == "mon-send-confirm" then
		local confirm = monitor.confirmSend
		if confirm then
			local session = find_session(state, confirm.coordinatorId)
			local decision = session and find_decision(session, confirm.id)
			monitor.confirmSend = nil
			if not session or not decision then
				monitor.notice = "Decision is no longer available"
				monitor.noticeTone = nil
			elseif session.generation ~= confirm.generation or string.lower(monitor_text(decision.action) or "") ~= "pending" then
				monitor.notice = "Decision is stale; review again"
				monitor.noticeTone = nil
			else
				monitor_action(state, {action = "send", coordinatorId = session.coordinatorId, generation = confirm.generation, id = confirm.id, text = confirm.text, confirmed = true})
			end
		end
	elseif act == "mon-send-cancel" then
		monitor.editing = nil
		monitor.confirmSend = nil
	elseif act == "mon-override" then
		local coord, id = split_pair(value)
		local session = coord and find_session(state, coord)
		local decision = session and find_decision(session, id)
		if session and decision and string.lower(monitor_text(decision.action) or "") == "blocked" then
			monitor.confirmOverride = {coordinatorId = session.coordinatorId, generation = session.generation, id = decision.id, text = monitor_text(decision.message) or monitor_text(decision.evidence) or ""}
			monitor.editing = nil
			monitor.confirmSend = nil
			monitor.config = nil
			monitor.notice = nil
			monitor.noticeTone = nil
		end
	elseif act == "mon-override-confirm" then
		local confirm = monitor.confirmOverride
		if confirm then
			local session = find_session(state, confirm.coordinatorId)
			local decision = session and find_decision(session, confirm.id)
			monitor.confirmOverride = nil
			if not session or not decision then
				monitor.notice = "Decision is no longer available"
				monitor.noticeTone = nil
			elseif session.generation ~= confirm.generation or string.lower(monitor_text(decision.action) or "") ~= "blocked" then
				monitor.notice = "Decision is stale; review again"
				monitor.noticeTone = nil
			else
				monitor_action(state, {action = "override", coordinatorId = session.coordinatorId, generation = confirm.generation, id = confirm.id, text = confirm.text, confirmed = true})
			end
		end
	elseif act == "mon-override-cancel" then
		monitor.confirmOverride = nil
	end
end

local function monitor_key(state, key)
	local monitor = state.monitor
	if type(monitor) ~= "table" then return false end
	if monitor.confirmOverride or monitor.confirmSend then
		if key.name == "escape" then
			monitor.confirmOverride = nil
			monitor.confirmSend = nil
			return true
		elseif key.name == "tab" then
			return true
		end
	end
	if monitor.config then
		local draft = monitor.config.draft
		if key.name == "escape" then
			monitor.config = nil
			monitor.notice = nil
			return true
		elseif key.name == "enter" and not key.shift then
			monitor_config_save(state)
			return true
		elseif key.name == "tab" then
			return true
		elseif key.name == "backspace" then
			local field = draft.focus
			if field then
				draft[field] = backspace_text(draft[field] or "")
				if field == "endpoint" or field == "agent" then draft.disclose = false end
			end
			return true
		elseif key.text and not key.ctrl and not key.meta and not key.alt then
			local field = draft.focus
			if field and not string.find(key.text, "[\r\n]") then
				draft[field] = (draft[field] or "") .. key.text
				if field == "endpoint" or field == "agent" then draft.disclose = false end
			end
			return true
		end
		return false
	end
	if monitor.editing then
		local editing = monitor.editing
		if key.name == "escape" then
			monitor.editing = nil
			monitor.confirmSend = nil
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
local function worker_panel_view(state, cx)
	state.routes = {}
	if cx and cx.pane then block_contexts[cx.pane] = cx end
	local data = state.data
	local active = worker_tabs[state.tab] and worker_tabs[state.tab].id or "all"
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
		local tabs = {}
		for _, tab in ipairs(worker_tabs) do table.insert(tabs, {id = tab.id, label = tab.label}) end
		table.insert(main, ui.node("tabs", {key = "tabs", items = tabs, active = active}))
		if active == "monitor" then
			append_monitor(main, state, cx)
			return {main = ui.col(main), dock = worker_dock()}
		end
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
		{label = "Running", value = tostring(data.running), tone = data.running > 0 and "pending" or nil},
		{label = "Done", value = tostring(data.done), sub = "Recent history"},
	}))
	local active_count = 0
	for _, group in ipairs(data.groups) do active_count += #group.workers end
	local tabs = {
		{id = "all", label = "Live", badge = active_count > 0 and tostring(active_count) or nil},
		{id = "history", label = "Recent", badge = #data.recent > 0 and tostring(#data.recent) or nil},
		{id = "monitor", label = "Monitor", badge = monitor_badge(state)},
	}
	table.insert(main, ui.node("tabs", {key = "tabs", items = tabs, active = active}))
	if active == "monitor" then
		append_monitor(main, state, cx)
		return {main = ui.col(main), dock = worker_dock()}
	end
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
	return {main = ui.col(main), dock = worker_dock()}
end
tern.block.define("workers", {
	font = "sans",
	init = function(cx)
		local pane = cx and cx.pane
		if pane then stop_monitor_timer(pane) end
		local state = {tab = 1, monitor = new_monitor_state(), pane = pane}
		if pane then
			active_blocks[pane] = state
			block_contexts[pane] = cx
		end
		return state
	end,
	view = worker_panel_view,
	key = function(state, key)
		if monitor_active(state) and monitor_key(state, key) then return true end
		if key.name ~= "tab" or key.ctrl or key.alt or key.meta then return false end
		state.tab = (state.tab - 1 + (key.shift and -1 or 1)) % #worker_tabs + 1
		if monitor_active(state) then
			ensure_monitor_loaded(state)
			schedule_monitor_poll(state)
		end
		return true
	end,
	event = function(state, ev, cx)
		if ev.ev == "select" and ev.id == "main.tabs" then
			for index, tab in ipairs(worker_tabs) do
				if ev.item == tab.id then
					state.tab = index
					if tab.id == "monitor" then
						ensure_monitor_loaded(state)
						schedule_monitor_poll(state)
					end
					break
				end
			end
		elseif ev.ev == "action" and ev.id == "main" and ev.act == "workers_snapshot" then
			local ok, data = pcall(tern.json.decode, ev.value)
			if ok and type(data) == "table" and (data.offline or type(data.groups) == "table") then
				state.data, state.received = data, tern.now()
			end
		elseif ev.ev == "action" and ev.act == "worker" and state.routes[ev.value] then
			cx:open("tern-tern-orchestration:workers/" .. ev.value)
		elseif (ev.ev == "action" and type(ev.act) == "string" and string.sub(ev.act, 1, 4) == "mon-")
			or (monitor_active(state) and (ev.ev == "change" or ev.ev == "focus")) then
			monitor_event(state, ev, cx)
		end
	end,
})
tern.on("unload", function()
	unloaded = true
	if broker_timer then broker_timer:cancel(); broker_timer = nil end
	for pane in pairs(monitor_timers) do stop_monitor_timer(pane) end
	active_blocks = {}
	block_contexts = {}
end)
