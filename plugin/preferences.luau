local prefs = {}
local kinds = {
	TERN_ORCH_VISUALS = "toggle",
	TERN_ORCH_EMBEDS = "toggle",
	TERN_ORCH_AUTOGRAPH = "toggle",
	TERN_ORCH_REMEMBER_MODE = "toggle",
	TERN_ORCH_AUTO_APPROVE_MCP = "toggle",
	TERN_ORCH_STEERING_BRIDGE = "toggle",
	TERN_ORCH_WORKER_MODE = "worker",
	TERN_ORCH_DEFAULT_MODE = "mode",
	TERN_ORCH_NO_WRAP_AGENTS = "agents",
	TERN_ORCH_BUN = "path",
	TERN_ORCH_PYTHON = "path",
	TERN_OMP_BIN = "path",
	TERN_CODEX_ACP = "path",
	TERN_CLAUDE_ACP = "path",
	TERN_COPILOT_BIN = "path",
	TERN_AGY_BIN = "path",
	CODEX_PATH = "path",
}
local modes = {ask = true, auto = true, ["accept-edits"] = true, ["read-only"] = true, ["full-access"] = true}

local function validate(kind, value)
	if type(value) ~= "string" or string.find(value, "%c") then return nil, "Invalid setting value" end
	if kind == "toggle" then
		if value == "0" or value == "1" then return value end
	elseif kind == "worker" then
		if modes[value] then return value end
	elseif kind == "mode" then
		if string.match(value, "^[%w_][%w_.:-]*$") then return value end
		return nil, "Enter a provider mode ID"
	elseif kind == "agents" then
		local ids = string.split(value, ",")
		for index, item in ipairs(ids) do
			local id = string.match(item, "^ *([%w._-]+) *$")
			if not id or id == "." or id == ".." then return nil, "Enter comma-separated agent IDs" end
			ids[index] = id
		end
		return table.concat(ids, ",")
	elseif kind == "path" then
		local windows = tern.runtime.os == "windows"
		local absolute = windows and string.match(value, "^%a:[/\\]") or (not windows and string.match(value, "^/[^/]"))
		if not absolute or string.find(value, '["`$;&|<>]') or string.find(value, "[/\\ ]$")
			or (windows and string.find(value, "[%%!^:]", 3)) then
			return nil, "Enter an absolute executable path without quotes or arguments"
		end
		return value
	end
	return nil, "Invalid setting value"
end

local function read()
	local ok, data = pcall(tern.kv.get, "preferences")
	if ok and data == nil then return {} end
	if not ok or type(data) ~= "table" or data[1] ~= nil
		or (next(data) == nil and tern.json and tern.json.encode and tern.json.encode(data) == "[]") then
		return {TERN_ORCH_AUTO_APPROVE_MCP = "0"}, "Could not read settings. MCP auto-approval is disabled unless set by the environment."
	end
	if data.TERN_ORCH_AUTO_APPROVE_MCP ~= nil and not validate("toggle", data.TERN_ORCH_AUTO_APPROVE_MCP) then
		data = table.clone(data)
		data.TERN_ORCH_AUTO_APPROVE_MCP = "0"
		return data, "Invalid MCP setting. Auto-approval is disabled unless set by the environment."
	end
	return data
end

function prefs.locked(key)
	return kinds[key] ~= nil and tern.getenv(key) ~= nil
end

function prefs.get(key)
	local kind = kinds[key]
	if not kind then return nil end
	local inherited = tern.getenv(key)
	if inherited ~= nil then return inherited end
	local data = read()
	return (validate(kind, data[key]))
end

function prefs.set(key, value)
	local kind = kinds[key]
	if not kind then return false, "Unknown setting" end
	if prefs.locked(key) then return false, "This setting is controlled by the environment" end
	if value ~= nil then
		local valid, err = validate(kind, value)
		if not valid then return false, err end
		if kind == "path" and not tern.fs.exists(valid) then return false, "Executable path not found" end
		value = valid
	end
	local values, err = prefs.saved()
	if err then return false, err end
	values[key] = value
	if not pcall(tern.kv.set, "preferences", values) then return false, "Could not save settings" end
	return true
end

local function collect(env, filter)
	local data, err = read()
	for key, value in pairs(data) do
		local kind = kinds[key]
		if kind and (filter ~= "path" or kind == "path") and (filter == "saved" or (env[key] == nil and not prefs.locked(key))) then
			env[key] = validate(kind, value)
		end
	end
	return env, err
end

function prefs.saved()
	return collect({}, "saved")
end

function prefs.apply(env)
	return (collect(env, "launch"))
end

function prefs.executableEnv()
	return (collect({}, "path"))
end

return prefs
