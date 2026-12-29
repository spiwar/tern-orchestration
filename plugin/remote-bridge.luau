local ATTACH_TIMEOUT_MS = 3000
local SEND_TIMEOUT_MS = 300000

local saved_hosts = {}
local aliases = {}
local last_add = {}
local pending_adds = {}
local seen_requests = {}
local seen_order = {}
local stopped = false
local started = false
local bridge_url
local bridge_secret

local function text_value(value)
	return type(value) == "string" and value ~= "" and value or nil
end

local function escape_pattern(text)
	return (string.gsub(text, "([%^%$%(%)%%%.%[%]%*%+%-%?])", "%%%1"))
end

local function clean_error(value)
	local text = value == nil and "Remote bridge failed" or tostring(value)
	if bridge_secret and bridge_secret ~= "" then
		local secret = escape_pattern(bridge_secret)
		text = string.gsub(text, "Bearer " .. secret, "[redacted]")
		text = string.gsub(text, secret, "[redacted]")
	end
	return text
end

local function local_broker_base(value)
	if type(value) ~= "string" then return nil end
	local scheme, rest = string.match(value, "^(https?)://(.+)$")
	if not scheme then return nil end
	if string.find(rest, "@", 1, true) or string.find(rest, "?", 1, true) or string.find(rest, "#", 1, true) then return nil end
	local authority, path = string.match(rest, "^([^/]*)(.*)$")
	if not authority or authority == "" then return nil end
	if path ~= "" and path ~= "/" then return nil end
	local host
	if string.sub(authority, 1, 1) == "[" then
		local close = string.find(authority, "]", 2, true)
		if not close then return nil end
		local suffix = string.sub(authority, close + 1)
		if suffix ~= "" and not string.match(suffix, "^:%d*$") then return nil end
		host = string.sub(authority, 2, close - 1)
	else
		local colon = string.find(authority, ":", 1, true)
		if colon then
			if string.find(authority, ":", colon + 1, true) then return nil end
			if not string.match(string.sub(authority, colon + 1), "^%d*$") then return nil end
			host = string.sub(authority, 1, colon - 1)
		else
			host = authority
		end
	end
	host = string.lower(host)
	if host ~= "127.0.0.1" and host ~= "localhost" and host ~= "::1" then return nil end
	return (string.gsub(value, "/+$", ""))
end

local function default_alias(address)
	local rest = address
	local at = string.find(rest, "@", 1, true)
	if at then rest = string.sub(rest, at + 1) end
	if string.sub(rest, 1, 1) == "[" then
		local close = string.find(rest, "]", 2, true)
		if close then return string.sub(rest, 2, close - 1) end
	end
	local colon = string.find(rest, ":", 1, true)
	if colon and not string.find(rest, ":", colon + 1, true) then
		if string.match(string.sub(rest, colon + 1), "^%d+$") then rest = string.sub(rest, 1, colon - 1) end
	end
	if rest ~= "" then return rest end
	return nil
end

local function set_saved_hosts(list)
	local candidates = {}
	local seen = {}
	if type(list) == "table" then
		for _, item in ipairs(list) do
			if type(item) == "table" then
				local address = text_value(item.address)
				if address and not seen[address] then
					seen[address] = true
					local name = text_value(item.name)
					table.insert(candidates, {address = address, alias = name or default_alias(address) or address})
				end
			end
		end
	end
	local counts = {}
	for _, entry in ipairs(candidates) do
		counts[entry.alias] = (counts[entry.alias] or 0) + 1
	end
	local next_hosts = {}
	local next_aliases = {}
	for _, entry in ipairs(candidates) do
		if counts[entry.alias] == 1 then
			table.insert(next_hosts, entry)
			next_aliases[entry.alias] = entry
		end
	end
	saved_hosts = next_hosts
	aliases = next_aliases
end

local function find_saved(target)
	if type(target) ~= "string" or target == "" then return nil end
	return aliases[target]
end

local function row_matches(entry, row)
	if type(row) ~= "table" or row.kind ~= "remote" then return false end
	if type(row.id) ~= "number" or row.id ~= row.id or row.id == math.huge or row.id == -math.huge then return false end
	if type(row.name) ~= "string" or row.name == "" then return false end
	if type(row.state) ~= "string" or row.state == "" then return false end
	return type(row.address) == "string" and row.address == entry.address
end

local function list_hosts(cx)
	local ok, hosts = pcall(function() return cx.hosts:list() end)
	if not ok or type(hosts) ~= "table" then return nil, "Cannot list hosts" end
	return hosts
end

local function current_row(entry, cx)
	local hosts = list_hosts(cx)
	if not hosts then return nil end
	local found, count = nil, 0
	for _, row in ipairs(hosts) do
		if row_matches(entry, row) then
			count = count + 1
			found = row
		end
	end
	if count == 1 then return found end
	return nil
end

local function entry_for_row(row)
	for _, entry in ipairs(saved_hosts) do
		if row_matches(entry, row) then return entry end
	end
	return nil
end

local function host_view(row, entry)
	local view = {id = row.id, name = entry and entry.alias or row.name, state = row.state, kind = row.kind}
	local rtt = row.rtt_ms
	if type(rtt) == "number" and rtt == rtt and rtt ~= math.huge and rtt ~= -math.huge then
		view.rtt_ms = rtt
	end
	view.compatible = row.state == "connected"
	if type(row.detail) == "table" and type(row.detail.error) == "string" and row.detail.error ~= "" then
		view.error = row.detail.error
	end
	return view
end

local function collect_hosts(cx)
	local rows, err = list_hosts(cx)
	if not rows then return nil, err end
	local result = {}
	local seen_ids = {}
	local included = {}
	for _, row in ipairs(rows) do
		if type(row) == "table" and type(row.id) == "number" and not seen_ids[row.id]
			and type(row.name) == "string" and row.name ~= ""
			and type(row.state) == "string" and row.state ~= "" then
			local include, entry = false, nil
			if row.kind == "local" then
				include = true
			elseif row.kind == "remote" then
				entry = entry_for_row(row)
				include = entry ~= nil
			end
			if include then
				seen_ids[row.id] = true
				if entry then included[entry.address] = true end
				table.insert(result, host_view(row, entry))
			end
		end
	end
	for index, entry in ipairs(saved_hosts) do
		if not included[entry.address] then
			local last = last_add[entry.address]
			local fallback = last and (last.row or last.host) or nil
			if fallback and row_matches(entry, fallback) and not seen_ids[fallback.id] then
				seen_ids[fallback.id] = true
				included[entry.address] = true
				table.insert(result, host_view(fallback, entry))
			else
				local view = {id = -index, name = entry.alias, state = last and last.err and "failed" or "connecting", kind = "remote", compatible = false}
				if last and last.err then view.error = clean_error(last.err) end
				table.insert(result, view)
			end
		end
	end
	return result
end

local function post_reply(body)
	if not bridge_url or not bridge_secret then return end
	local ok, err = pcall(tern.fetch, bridge_url .. "/api/remote/bridge/reply", {
		method = "POST",
		headers = {
			authorization = "Bearer " .. bridge_secret,
			["content-type"] = "application/json",
		},
		body = tern.json.encode(body),
		timeout_ms = 30000,
	}, function() end)
	if not ok and tern.log and tern.log.warn then
		tern.log.warn("remote bridge", clean_error(err))
	end
end

local function reply_request(request, result, err, remote)
	if type(request) ~= "table" then return end
	local request_id = text_value(request.requestId)
	if not request_id or type(request.windowKey) ~= "string" then return end
	local body = {requestId = request_id, windowKey = request.windowKey}
	if err ~= nil then
		body.error = clean_error(err)
		if remote == true then body.remote = true end
	else
		body.result = result
	end
	post_reply(body)
end

local function cancel_timer(state)
	if state.timer then
		pcall(function() state.timer:cancel() end)
		state.timer = nil
	end
end

local function finish_add(entry, state, host, err, fresh_cx, timed_out)
	if state.done then return end
	state.done = true
	cancel_timer(state)
	local cx = fresh_cx or state.cx
	local row = cx and current_row(entry, cx) or nil
	local host_row = nil
	if row and type(host) == "table" and row_matches(entry, host) and host.id == row.id then
		host_row = host
	end
	last_add[entry.address] = {host = host_row, row = row, err = err, timed_out = timed_out == true}
	local waiters = state.waiters
	state.waiters = {}
	if pending_adds[entry.address] == state then pending_adds[entry.address] = nil end
	for _, waiter in ipairs(waiters) do
		pcall(waiter, host_row, row, err, cx, timed_out == true)
	end
end

local function ensure_host(entry, cx, waiter)
	if stopped then
		waiter(nil, nil, "Bridge stopped", cx, false)
		return
	end
	local state = pending_adds[entry.address]
	if state and not state.done then
		table.insert(state.waiters, waiter)
		return
	end
	local existing = current_row(entry, cx)
	if existing and existing.state == "connected" then
		waiter(existing, existing, nil, cx, false)
		return
	end
	state = {waiters = {waiter}, done = false, cx = cx, timer = nil}
	pending_adds[entry.address] = state
	local ok, pending = pcall(function() return cx.hosts:add(entry.address) end)
	if not ok then
		finish_add(entry, state, nil, pending, cx, false)
		return
	end
	local attached = pcall(function()
		pending:next(function(host, err, fresh_cx)
			if stopped then return end
			finish_add(entry, state, host, err, fresh_cx, false)
		end)
	end)
	if not attached then
		finish_add(entry, state, nil, "Remote host add failed", cx, false)
		return
	end
	if state.done then return end
	local timer_ok, timer = pcall(tern.timer, ATTACH_TIMEOUT_MS, function(fresh_cx)
		if stopped or state.done then return end
		finish_add(entry, state, nil, nil, fresh_cx or cx, true)
	end)
	if timer_ok then
		state.timer = timer
	else
		finish_add(entry, state, nil, "Remote host add timed out", cx, true)
	end
end

local function remote_list(request, cx)
	if #saved_hosts == 0 then
		local result, err = collect_hosts(cx)
		reply_request(request, result, err)
		return
	end
	local remaining = #saved_hosts
	local last_cx = cx
	local replied = false
	local function done()
		if replied or stopped then return end
		replied = true
		local result, err = collect_hosts(last_cx)
		reply_request(request, result, err)
	end
	for _, entry in ipairs(saved_hosts) do
		ensure_host(entry, cx, function(_, _, _, fresh_cx, _)
			if stopped then return end
			if fresh_cx then last_cx = fresh_cx end
			remaining = remaining - 1
			if remaining <= 0 then done() end
		end)
	end
end

local function remote_send(request, cx)
	if type(request.envelope) ~= "table" then
		reply_request(request, nil, "Missing remote envelope")
		return
	end
	local entry = find_saved(request.host)
	if not entry then
		reply_request(request, nil, "Remote host is not saved")
		return
	end
	ensure_host(entry, cx, function(_, _, err, fresh_cx, timed_out)
		if stopped then return end
		if err ~= nil then
			reply_request(request, nil, err)
			return
		end
		if timed_out then
			reply_request(request, nil, "Remote host is not connected")
			return
		end
		local now_cx = fresh_cx or cx
		local target = current_row(entry, now_cx)
		if not target or target.state ~= "connected" then
			reply_request(request, nil, "Remote host is not connected")
			return
		end
		local target_id = target.id
		local ok, pending = pcall(function()
			return now_cx.hosts:send(target_id, {
				protocol = "tern-orch-remote-v2",
				envelope = request.envelope,
			}, {timeout_ms = SEND_TIMEOUT_MS})
		end)
		if not ok then
			reply_request(request, nil, pending)
			return
		end
		local settled = false
		local function finish(answer, failure, after_cx)
			if settled then return end
			settled = true
			if stopped then return end
			if failure ~= nil then
				reply_request(request, nil, failure)
				return
			end
			if type(answer) == "table" and type(answer.error) == "string" and answer.error ~= "" then
				reply_request(request, nil, answer.error, true)
				return
			end
			if answer == nil then
				reply_request(request, nil, "Remote host returned no response")
				return
			end
			if after_cx then
				local latest = current_row(entry, after_cx)
				if latest and latest.id ~= target_id then
					reply_request(request, nil, "Remote host changed")
					return
				end
			end
			reply_request(request, answer)
		end
		local attached = pcall(function()
			pending:next(function(answer, failure, after_cx)
				finish(answer, failure, after_cx)
			end)
		end)
		if not attached and not settled then
			reply_request(request, nil, "Remote host send failed")
		end
	end)
end

local function remember_request(request_id)
	if seen_requests[request_id] then return false end
	seen_requests[request_id] = true
	table.insert(seen_order, request_id)
	if #seen_order > 1024 then
		local oldest = table.remove(seen_order, 1)
		seen_requests[oldest] = nil
	end
	return true
end

local function handle_request(request, cx)
	if type(request) ~= "table" then return end
	local request_id = text_value(request.requestId)
	if not request_id or type(request.windowKey) ~= "string" then return end
	if not remember_request(request_id) then return end
	if request.action == "list" then
		remote_list(request, cx)
	elseif request.action == "send" then
		remote_send(request, cx)
	else
		reply_request(request, nil, "Unknown remote action")
	end
end

local function handle_line(line, cx)
	if line == "" then return end
	local ok, message = pcall(tern.json.decode, line)
	if not ok or type(message) ~= "table" then return end
	if message.type == "hosts" then
		set_saved_hosts(message.hosts)
	elseif message.type == "request" then
		handle_request(message, cx)
	end
end

local function connect(cx)
	if started or stopped then return end
	local url = local_broker_base(tern.getenv("TERN_ORCH_BRIDGE_URL"))
	local secret = tern.getenv("TERN_ORCH_BRIDGE_SECRET")
	if not url or type(secret) ~= "string" or secret == "" then return end
	bridge_url = url
	bridge_secret = secret
	started = true
	local pending = ""
	local ok = pcall(tern.fetch, bridge_url .. "/api/remote/bridge/stream", {
		headers = {authorization = "Bearer " .. secret},
		timeout_ms = math.huge,
		stream = function(chunk, head, fresh_cx)
			if stopped then return false end
			if type(head) == "table" and head.status ~= 200 then return false end
			if type(chunk) == "string" and chunk ~= "" then
				pending = pending .. chunk
				while true do
					local at = string.find(pending, "\n", 1, true)
					if not at then break end
					local line = string.sub(pending, 1, at - 1)
					pending = string.sub(pending, at + 1)
					if string.sub(line, -1) == "\r" then line = string.sub(line, 1, -2) end
					handle_line(line, fresh_cx or cx)
				end
			end
			return not stopped
		end,
	}, function()
		started = false
	end)
	if not ok then started = false end
end

tern.command({
	id = "bridge",
	title = "Orchestration: Remote bridge",
	description = "Internal headless remote bridge",
	icon = "settings",
	run = function(cx)
		connect(cx)
	end,
})

tern.on("unload", function()
	stopped = true
	for _, state in pairs(pending_adds) do
		state.done = true
		cancel_timer(state)
		state.waiters = {}
	end
	pending_adds = {}
end)
