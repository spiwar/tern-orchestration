local ui = tern.ui

local function timestamp(at)
	return os and os.date and os.date("%H:%M", math.floor(at / 1000))
end

local function row(key, children)
	return ui.node("row", {key = key, wrap = true, align = "center", gap = "sm"}, children)
end

local function header(state, summary, reviewer)
	local session = state.session
	local key = state.live and ("overseer:" .. state.coordinatorId .. ":" .. tostring(state.generation)) or "inactive"
	local items = {ui.text({ui.span("Overseer", "title")})}
	if state.stale then
		table.insert(items, ui.badge("Previous session", "muted"))
	elseif state.disconnected then
		table.insert(items, ui.badge("Disconnected", "warning"))
	elseif session then
		if session.error or session.state == "error" or session.state == "degraded" then
			table.insert(items, ui.badge("Degraded", "warning"))
		elseif session.state == "paused" then
			table.insert(items, ui.badge("Paused", "warning"))
		elseif state.live then
			table.insert(items, ui.badge("Active", "success"))
		else
			table.insert(items, ui.badge("Off", "muted"))
		end
	end
	if session then
		if summary then table.insert(items, ui.text({ui.span(summary, "strong")})) end
		local target = session.provider == "Coordinator" and session.provider or session.provider .. " coordinator"
		table.insert(items, ui.text({ui.span(reviewer and (target .. " · Reviewed by " .. reviewer) or target, "muted")}))
	end
	return row(key, items)
end

local function message(entry, index)
	local user = entry.role == "user"
	local body = {ui.node("text", {text = entry.text})}
	if entry.delivery then
		local tone = entry.delivery == "unavailable" and "warning" or "strong"
		table.insert(body, ui.text({ui.span("Delivery · " .. (entry.target or "Coordinator") .. " · ", "muted"), ui.span(entry.delivery, tone)}))
	end
	return ui.node("message", {
		key = "message:" .. index, side = user and "end" or "start",
		author = user and "You" or "Overseer", time = timestamp(entry.at),
	}, body)
end

local function finding(state, decision, worker)
	local id = decision.id
	local current = decision.coordinatorId == state.coordinatorId and decision.generation == state.generation
	local action = decision.action == "pending" and "Awaiting approval" or string.gsub(decision.action, "^%l", string.upper)
	local metadata = {ui.span(action, "strong")}
	if decision.workerId then
		table.insert(metadata, ui.span(" · " .. (worker or "Former worker"), "muted"))
	end
	if not current then table.insert(metadata, ui.span(" · Previous session", "muted")) end
	local controls = {ui.text(metadata)}
	local expanded = state.expanded[id]
	if decision.evidence ~= "" then
		table.insert(controls, ui.button(expanded and "Hide evidence" or "Show evidence", {
			key = "overseer-evidence:" .. id, size = "sm", actions = {click = "overseer-evidence=" .. id},
		}))
	end
	if state.live and current and worker then
		table.insert(controls, ui.button("Open worker", {
			key = "overseer-worker:" .. id, size = "sm", actions = {click = "overseer-worker=" .. decision.workerId},
		}))
	end
	local body = {ui.node("text", {key = "message", text = decision.message}), row("details", controls)}
	if expanded then table.insert(body, ui.node("text", {key = "evidence", text = decision.evidence})) end
	return ui.node("message", {
		key = "finding:" .. id, author = "Finding · " .. string.gsub(decision.rule, "-", " "), time = timestamp(decision.at),
	}, body)
end

local function transcript(state)
	local session = state.session
	local main = {}
	if session and session.error then table.insert(main, ui.text({ui.span(session.error, "warning")})) end
	if session and session.coverage and session.coverage ~= "" then
		local tone = string.find(session.coverage, "degraded", 1, true) and "warning" or "muted"
		table.insert(main, ui.text({ui.span("Coverage · " .. session.coverage, tone)}))
	end
	if session and state.hasMore then
		table.insert(main, row("history", {ui.button("Earlier findings", {
			key = "overseer-older", size = "sm", disabled = state.fetching == "older" or state.sending, actions = {click = "overseer-older"},
		})}))
	end
	local names = {}
	if session then
		for _, worker in ipairs(session.workers) do names[worker.id] = worker.name end
	end
	local history = session and session.history or {}
	local i, index = #history, 1
	while i > 0 or index <= #state.messages do
		local decision, entry = history[i], state.messages[index]
		if decision and (not entry or decision.at <= entry.at) then
			table.insert(main, finding(state, decision, names[decision.workerId]))
			i -= 1
		else
			table.insert(main, message(entry, index))
			index += 1
		end
	end
	if #history == 0 and #state.messages == 0 and state.live then
		table.insert(main, ui.node("empty", {
			key = "empty", icon = "eye", title = "No findings yet", grow = 1,
			text = "Ask what Overseer has seen or why it intervened.",
		}))
	end
	return ui.node("scroll", {key = "transcript", grow = 1, basis = 0, min = {h = 0}, stick = "end", gap = "xs"}, main)
end

local function composer(state)
	local dock = {}
	if state.stale then
		table.insert(dock, ui.text({ui.span("This session ended. Open the current chat from Workers.", "warning")}))
	elseif state.disconnected then
		table.insert(dock, row("offline", {
			ui.text({ui.span(state.disconnected, "warning")}),
			ui.button("Retry", {key = "overseer-retry", size = "sm", disabled = not not state.fetching, actions = {click = "overseer-retry"}}),
		}))
	elseif state.loading then
		table.insert(dock, ui.text({ui.span("Loading conversation…", "muted")}))
	elseif not state.live then
		table.insert(dock, ui.text({ui.span("Read only. Manage Overseer in Workers.", "muted")}))
	end
	if state.error then table.insert(dock, ui.text({ui.span(state.error, "error")})) end
	local draft = state.draft
	if state.live or draft.text ~= "" then
		table.insert(dock, ui.node("editor", {
			key = "overseer-draft", text = draft.text, cursor = draft.cursor, anchor = draft.anchor,
			placeholder = "Ask Overseer…", maxLines = 5, readonly = not state.live or state.sending, markdown = false,
		}))
	end
	if state.live then
		table.insert(dock, ui.node("row", {key = "actions", wrap = true, align = "center", justify = "between", gap = "sm"}, {
			ui.node("text", {grow = 1, basis = 0, min = {w = 0}, spans = {
				ui.span(state.sending and "Waiting for Overseer…" or "Private unless you use “tell” or “message”.", "muted"),
			}}),
			ui.button(state.sending and "Sending…" or "Send", {
				key = "overseer-send", size = "sm", variant = "primary", icon = "send",
				disabled = state.sending or not string.find(draft.text, "%S"), actions = {click = "overseer-send"},
			}),
		}))
	end
	return ui.col(dock)
end

return function(state, summary, reviewer)
	return {main = ui.col({header(state, summary, reviewer), transcript(state)}), dock = composer(state)}
end
