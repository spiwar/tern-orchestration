local ui = tern.ui
local route = "tern-tern-orchestration:settings/"
local modeKey = "TERN_ORCH_WORKER_MODE"
local exclusions = "TERN_ORCH_NO_WRAP_AGENTS"
local modes = {
	{value = "inherit", label = "Inherit from chat"},
	{value = "read-only", label = "Read only"},
	{value = "ask", label = "Ask"},
	{value = "accept-edits", label = "Accept edits"},
	{value = "auto", label = "Auto"},
	{value = "full-access", label = "Full access"},
}
local switches = {
	remember = {key = "TERN_ORCH_REMEMBER_MODE", label = "Remember permission mode", hint = "Use the last non-plan mode for each agent."},
	steering = {key = "TERN_ORCH_STEERING_BRIDGE", label = "Steering fallback", hint = "When native steering is unavailable, worker steers wait for running tools first. Applies at the next steer and to new interactive ACP chats."},
	visuals = {key = "TERN_ORCH_VISUALS", label = "Visual guidance", hint = "Also applies to new workers."},
	charts = {key = "TERN_ORCH_AUTOGRAPH", label = "Automatic charts"},
	embeds = {key = "TERN_ORCH_EMBEDS", label = "Inline web previews"},
	approve = {key = "TERN_ORCH_AUTO_APPROVE_MCP", label = "Auto-approve orchestration tools", hint = "Skip eligible prompts for this plugin’s MCP tools only.", advanced = true},
}
local prompts = {
	fallback = {key = "TERN_ORCH_DEFAULT_MODE", label = "Fallback mode ID"},
	exclusions = {key = exclusions, label = "Excluded agent IDs", advanced = true},
}
local paths = {
	{id = "bun", key = "TERN_ORCH_BUN", label = "Bun"},
	{id = "python", key = "TERN_ORCH_PYTHON", label = "Python"},
	{id = "omp", key = "TERN_OMP_BIN", label = "omp"},
	{id = "codex", key = "CODEX_PATH", label = "Codex CLI"},
	{id = "codex-acp", key = "TERN_CODEX_ACP", label = "Codex ACP"},
	{id = "claude-acp", key = "TERN_CLAUDE_ACP", label = "Claude ACP"},
	{id = "copilot", key = "TERN_COPILOT_BIN", label = "Copilot"},
	{id = "agy", key = "TERN_AGY_BIN", label = "Antigravity"},
}
for _, field in ipairs(paths) do
	field.advanced = true
	prompts[field.id] = field
end
local agents = {"omp", "codex", "claude", "copilot", "agy"}
local names = {omp = "omp", codex = "Codex", claude = "Claude", copilot = "Copilot", agy = "Antigravity"}

local function row(children)
	return ui.node("row", {align = "center", justify = "between", gap = "sm", wrap = true}, children)
end

local function text(label, style)
	return ui.text({ui.span(label, style)})
end

local function button(id, label, icon, title)
	local key = "settings-" .. id
	return ui.button(label, {key = key, size = "sm", variant = "quiet", icon = icon, title = title, actions = {click = key}})
end

local function view(state, prefs)
	local page = state.settings or {}
	local saved, err = prefs.saved()
	local items = {}
	local function add(node)
		table.insert(items, node)
	end
	local function section(label, timing)
		if #items > 0 then add(ui.rule()) end
		add(row({text(label, "strong"), text(timing, "muted")}))
	end
	local function field(id, key, label, controls)
		if err or prefs.locked(key) then
			add(row({text(label), text(err and "Unavailable" or "Set by environment", "muted")}))
			return
		end
		if saved[key] and id ~= "mode" then
			table.insert(controls, button("reset-" .. id, "Reset", nil, "Reset " .. label))
		end
		local failed = page.failed == id
		local group = row(controls)
		group.p.key = id .. (failed and tostring(page.attempt) or "")
		add(group)
		if failed then add(text("Couldn’t save this setting. Try again.", "error")) end
	end
	local function toggle(id)
		local spec = switches[id]
		field(id, spec.key, spec.label, {ui.node("switch", {
			key = "settings-" .. id, label = spec.label, hint = spec.hint, on = saved[spec.key] ~= "0",
			grow = 1, basis = 0, min = {w = 0},
		})})
	end
	local function prompt(id)
		local spec = prompts[id]
		local caption = saved[spec.key] and "Edit" or (spec.id and "Set path" or "Set")
		field(id, spec.key, spec.label, {
			ui.node("text", {text = spec.label, grow = 1}),
			button(id, caption, spec.id and "folder" or nil, caption .. ": " .. spec.label),
		})
	end
	if err then add(text(err, "error")) end
	if page.advanced then
		add(ui.row({button("back", "Back", "arrow-left"), text("Advanced settings", "strong")}))
		section("Agent integrations", "New or reopened chats")
		if not err and not prefs.locked(exclusions) then
			local excluded, controls = {}, {}
			for agent in string.gmatch(saved[exclusions] or "", "[^,%s]+") do excluded[string.lower(agent)] = true end
			for _, agent in ipairs(agents) do
				table.insert(controls, ui.node("switch", {key = "settings-wrap-" .. agent, label = names[agent], on = not excluded[agent]}))
			end
			add(ui.node("col", {key = "integrations" .. tostring(page.attempt or 0), gap = "md"}, controls))
		end
		prompt("exclusions")
		section("Permissions", "New chats and workers")
		toggle("approve")
		section("Executable paths", "This machine")
		add(text("Used on next launch. Restart the broker to refresh worker discovery.", "muted"))
		for _, path in ipairs(paths) do prompt(path.id) end
	else
		section("Worker defaults", "New workers")
		add(row({text("Harness, model and effort"), button("defaults", "Configure", "sliders")}))
		add(text("For one chat until the broker restarts.", "muted"))
		field("mode", modeKey, "Permissions", {
			text("Permissions"),
			ui.node("select", {key = "settings-mode", variant = "quiet", size = "sm", aria = "Worker permissions", value = saved[modeKey] or "inherit", options = modes}),
		})
		add(text("Permissions apply to all new workers.", "muted"))
		section("New chats", "")
		toggle("remember")
		prompt("fallback")
		add(text("Used when remembering modes is on and no saved mode matches.", "muted"))
		toggle("steering")
		section("Display", "New or reopened chats")
		toggle("visuals")
		toggle("charts")
		toggle("embeds")
		add(ui.rule())
		add(row({text("Remote jobs", "strong"), button("remote", "Manage hosts", "monitor")}))
		add(row({text("Overseer", "strong"), button("overseer", "Configure", "eye")}))
		add(ui.row({button("advanced", "Advanced settings", "sliders")}))
	end
	return ui.node("scroll", {key = page.advanced and "advanced" or "settings", grow = 1, basis = 0, min = {h = 0}, gap = "sm"}, items)
end

local function event(state, ev, cx, prefs)
	local page = state.settings or {}
	local advanced = page.advanced == true
	local function save(id, key, value)
		if prefs.locked(key) then return false end
		local ok = prefs.set(key, value)
		page.failed = not ok and id or nil
		if not ok then page.attempt = (page.attempt or 0) + 1 end
		state.settings = page
		return true
	end
	if ev.ev == "action" then
		local act = ev.act
		if act == (advanced and "settings-back" or "settings-advanced") then
			state.settings = {advanced = not advanced}
			return true
		end
		if not advanced and (act == "settings-defaults" or act == "settings-remote") then
			cx:open(route .. (act == "settings-defaults" and "defaults" or "remote"))
			return true
		end
		local reset = string.match(act or "", "^settings%-reset%-(.+)$")
		local id = reset or string.match(act or "", "^settings%-(.+)$")
		local spec = prompts[id] or (reset and switches[id])
		if not spec or (spec.advanced == true) ~= advanced then return false end
		if reset then return save(id, spec.key, nil) end
		if prefs.locked(spec.key) then return false end
		cx:open(route .. spec.key)
		return true
	end
	if ev.ev ~= "change" then return false end
	local tail = string.match(ev.id or "", "([^%.]+)$")
	local id = tail and string.match(tail, "^settings%-(.+)$")
	if id == "mode" and not advanced then
		for _, mode in ipairs(modes) do
			if mode.value == ev.value then return save(id, modeKey, ev.value ~= "inherit" and ev.value or nil) end
		end
	end
	if type(ev.value) ~= "boolean" then return false end
	local spec = switches[id]
	if spec and (spec.advanced == true) == advanced then return save(id, spec.key, ev.value and "1" or "0") end
	local agent = advanced and string.match(id or "", "^wrap%-(.+)$")
	if not names[agent] or prefs.locked(exclusions) then return false end
	local ids = {}
	for current in string.gmatch(prefs.saved()[exclusions] or "", "[^,%s]+") do
		if string.lower(current) ~= agent then table.insert(ids, current) end
	end
	if not ev.value then table.insert(ids, agent) end
	return save("exclusions", exclusions, #ids > 0 and table.concat(ids, ",") or nil)
end

return {view = view, event = event}
