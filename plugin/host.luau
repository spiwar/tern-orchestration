local broker_child = nil
local backoff = 200
local windows = tern.runtime.os == "windows"
local root = string.gsub(tern.plugin.dir, "[/\\][^/\\]+[/\\]*$", "")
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
local function start_broker()
	if broker_child then return end
	local ok, child = pcall(tern.process.spawn, {find_bun(), "run", cli, "broker", "--data-dir", tern.plugin.data}, {
		stderr = function(data) tern.log.warn("broker", data) end,
		exit = function()
			broker_child = nil
			tern.timer(backoff, function() start_broker() end)
			backoff = math.min(backoff * 2, 2000)
		end,
	})
	if ok then
		broker_child = child
		backoff = 200
	else
		tern.log.warn("broker", tostring(child))
		tern.timer(backoff, function() start_broker() end)
		backoff = math.min(backoff * 2, 2000)
	end
end
start_broker()
local function basename(p) return string.lower(string.match(p, "([^/\\]+)$") or p) end
local function is_tern(program)
	local b = basename(program)
	return b == "tern" or b == "tern.exe" or b == "tern.com"
end
local function real_tern(program)
	if program and string.find(program, "[/\\]") then return program end
	if windows then
		local localappdata = tern.getenv("LOCALAPPDATA")
		if localappdata then return localappdata .. "/Programs/Tern/tern.com" end
	end
	return "tern"
end
local function console_tern(program, fallback)
	if not string.find(program, "[/\\]") then program = fallback end
	if windows and basename(program) == "tern.exe" then return string.sub(program, 1, -5) .. ".com" end
	return program
end
local function wraps_agent(arg, excluded)
	local agent = string.match(arg or "", "^([^:]+)")
	if not agent then return false end
	for id in string.gmatch(excluded, "[^,%s]+") do
		if string.lower(id) == string.lower(agent) then return false end
	end
	return true
end
local function acp_agent(args, session)
	if args[1] ~= "acp" then return nil end
	local i = 2
	while i <= #args do
		local arg = args[i]
		local typed = string.match(arg, "^%-%-typed=(.+)$")
		if typed then return typed end
		if string.sub(arg, 1, 1) ~= "-" then return arg end
		if arg == "--resume" or arg == "--restore" or arg == "--fork" then
			session = args[i + 1] or session
			i += 1
		elseif arg == "--model" or arg == "--mode" or arg == "--prompt" or arg == "--add-dir" or arg == "--handoff" then
			i += 1
		end
		i += 1
	end
	return session
end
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
			if id ~= "." and id ~= ".." and id ~= "tern" and id ~= "tern.cmd" and not tern.fs.exists(path) then
				local written, err = pcall(tern.fs.write, path, template)
				if not written then tern.log.warn("custom agent shim", id, tostring(err)) end
				if written and not windows then tern.process.run({"chmod", "+x", path}, function() end) end
			end
		end
	end
end
local synced, sync_error = pcall(sync_custom_shims)
if not synced then tern.log.warn("custom agent shims", tostring(sync_error)) end
local function prepend_shims(path)
	local separator = windows and ";" or ":"
	local function path_key(p)
		p = string.gsub(p, "[/\\]+$", "")
		return windows and string.lower(string.gsub(p, "\\", "/")) or p
	end
	local entries = {shims}
	local key = path_key(shims)
	for entry in string.gmatch(path or "", "[^" .. separator .. "]+") do
		if path_key(entry) ~= key then table.insert(entries, entry) end
	end
	return table.concat(entries, separator)
end
local function command_words(command)
	local words = {}
	local start = 1
	while true do
		local pos = string.find(command, "%S", start)
		if not pos then break end
		local quote = string.sub(command, pos, pos)
		if quote == '"' or quote == "'" then
			local last = string.find(command, quote, pos + 1, true)
			if not last then return nil end
			table.insert(words, string.sub(command, pos + 1, last - 1))
			start = last + 1
		else
			local last = string.find(command, "%s", pos) or #command + 1
			local word = string.sub(command, pos, last - 1)
			if string.find(word, "[|;<>`$\"']") or (string.find(word, "&", 1, true) and not (#words == 0 and word == "&")) then
				return nil
			end
			table.insert(words, word)
			start = last
		end
	end
	if words[1] == "&" then table.remove(words, 1) end
	local program = table.remove(words, 1)
	return program, words
end
local function shell_tern(program, args)
	local shell = basename(program)
	if shell ~= "powershell.exe" and shell ~= "pwsh.exe" and shell ~= "cmd.exe"
		and shell ~= "powershell" and shell ~= "pwsh" and shell ~= "cmd" then return nil end
	for i = 1, #args - 1 do
		local opt = string.lower(args[i])
		if opt == "-c" or opt == "-command" or opt == "/c" then
			local child, words = command_words(args[i + 1])
			if not child or not words then return nil end
			for j = i + 2, #args do table.insert(words, args[j]) end
			if is_tern(child) then return child, words end
			return shell_tern(child, words)
		end
	end
	return nil
end
tern.on("spawn", function(spec)
	local env = spec.env or {}
	spec.env = env
	env.TERN_ORCH_BROKER = broker_path()
	env.TERN_ORCH_BUN = find_bun()
	env.TERN_ORCH_CLI = cli
	env.TERN_ORCH_PYTHON = find_python()
	local tern_program = real_tern(env.TERN_EXE)
	env.TERN_ORCH_REAL_TERN = console_tern(tern_program, tern_program)
	env.TERN_PATH_PREPEND = prepend_shims(env.TERN_PATH_PREPEND or tern.getenv("TERN_PATH_PREPEND"))
	if (env.TERN_ORCH_TSP_WRAPPED or tern.getenv("TERN_ORCH_TSP_WRAPPED")) == "1" then return spec end
	if windows and env.TERN_ACP and env.TERN_ACP ~= "" then env.TERN_ACP = shims .. "\\tern.cmd" end

	local program, args = spec.program, spec.args
	if not is_tern(program) then program, args = shell_tern(program, args) end
	if program and args and wraps_agent(acp_agent(args), env.TERN_ORCH_NO_WRAP_AGENTS or tern.getenv("TERN_ORCH_NO_WRAP_AGENTS") or "") then
		local wrapped = {"run", cli, "tsp-wrap", "--", console_tern(program, env.TERN_ORCH_REAL_TERN)}
		for _, arg in ipairs(args) do table.insert(wrapped, arg) end
		spec.program = env.TERN_ORCH_BUN
		spec.args = wrapped
		env.TERN_ORCH_TSP_WRAPPED = "1"
	end
	return spec
end)
tern.on("reopen", function(ev)
	if tern.getenv("TERN_ORCH_TSP_WRAPPED") == "1" then return nil end
	if string.find(ev.command, "tsp-wrap", 1, true) then return nil end
	local program, args = command_words(ev.command)
	if not program or not is_tern(program) or args[1] ~= "acp" then return nil end
	if not wraps_agent(acp_agent(args, ev.agent == "acp" and ev.session or nil), tern.getenv("TERN_ORCH_NO_WRAP_AGENTS") or "") then return nil end

	local shell = basename(ev.shell)
	local cmd = shell == "cmd.exe" or shell == "cmd"
	local function quote(arg)
		if cmd then return '"' .. string.gsub(arg, '"', '""') .. '"' end
		return "'" .. string.gsub(arg, "'", windows and "''" or "'\\''") .. "'"
	end
	local parts = {find_bun(), "run", cli, "tsp-wrap", "--", console_tern(program, real_tern(tern.getenv("TERN_EXE")))}
	for _, arg in ipairs(args) do table.insert(parts, arg) end
	for i, arg in ipairs(parts) do parts[i] = quote(arg) end
	return (windows and not cmd and "& " or "") .. table.concat(parts, " ")
end)
tern.on("unload", function()
	if broker_child then broker_child:kill(); broker_child = nil end
end)
