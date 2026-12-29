import {test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {LuauState} from 'luau-web'

const plugin=readFileSync(new URL('../plugin/remote-bridge.luau',import.meta.url),'utf8')
const harness=String.raw`
local commands, command_count, requests, replies = {}, 0, {}, {}
local env = {}
local local_hosts, add_modes, add_names = {}, {}, {}
local timers, adds, sends = {}, {}, {}
local stream_opts = nil
local next_id = 10
local fixtures = {}

local function noop() end

local function default_host_name(address)
	local rest = address
	local at = string.find(rest, '@', 1, true)
	if at then rest = string.sub(rest, at + 1) end
	local colon = string.find(rest, ':', 1, true)
	if colon then rest = string.sub(rest, 1, colon - 1) end
	return rest
end

local function find_host(address)
	for _, row in ipairs(local_hosts) do
		if row.address == address then return row end
	end
end

local function add_row(address, state, detail)
	local row = find_host(address)
	if not row then
		row = {id = next_id, name = add_names[address] or default_host_name(address), kind = 'remote', address = address, state = state, detail = detail}
		next_id = next_id + 1
		table.insert(local_hosts, row)
	else
		row.state = state
		row.detail = detail
		if add_names[address] then row.name = add_names[address] end
	end
	return row
end

local cx
cx = {
	hosts = {
		list = function() return local_hosts end,
		add = function(_, address)
			local callbacks, settled, result, err = {}, false, nil, nil
			local function settle(host, failure, fresh)
				if settled then return end
				settled = true
				result, err = host, failure
				for _, fn in ipairs(callbacks) do fn(host, failure, fresh or cx) end
			end
			local awaitable = {next = function(_, fn)
				table.insert(callbacks, fn)
				if settled then fn(result, err, cx) end
			end}
			table.insert(adds, {address = address, settle = settle})
			local mode = add_modes[address] or 'connected'
			if mode == 'connected' then
				settle(add_row(address, 'connected', nil), nil, cx)
			elseif mode == 'offline' then
				add_row(address, 'connecting', nil)
			elseif mode == 'failed' then
				add_row(address, 'failed', {error = 'unreachable'})
				settle(nil, 'unreachable', cx)
			elseif mode == 'verify' then
				add_row(address, 'verify', {fingerprint = 'sha256:expected'})
			else
				add_row(address, 'connecting', nil)
			end
			return awaitable
		end,
		send = function(_, id, data, opts)
			local callbacks, settled, result, err = {}, false, nil, nil
			local function settle(answer, failure, fresh)
				if settled then return end
				settled = true
				result, err = answer, failure
				for _, fn in ipairs(callbacks) do fn(answer, failure, fresh or cx) end
			end
			local awaitable = {next = function(_, fn)
				table.insert(callbacks, fn)
				if settled then fn(result, err, cx) end
			end}
			table.insert(sends, {id = id, data = data, opts = opts, settle = settle})
			return awaitable
		end,
		trust = function() error('trust must not be called') end,
		disconnect = function() error('disconnect must not be called') end,
	},
}

local tern = {
	runtime = {os = 'linux'},
	plugin = {dir = '/plugins/orch', data = '/data'},
	command = function(def) commands[def.id] = def; command_count = command_count + 1 end,
	on = function() end,
	getenv = function(name) return env[name] end,
	timer = function(ms, fn)
		local handle = {ms = ms, fn = fn, cancelled = false, fired = false}
		table.insert(timers, handle)
		return {cancel = function() handle.cancelled = true end}
	end,
	log = {warn = noop},
	fetch = function(url, opts, cb)
		table.insert(requests, {url = url, opts = opts})
		if string.find(url, '/api/remote/bridge/stream', 1, true) then
			stream_opts = opts
			return
		end
		if string.find(url, '/api/remote/bridge/reply', 1, true) then
			table.insert(replies, {url = url, opts = opts, body = opts.body})
			if cb then cb({status = 200, body = '', headers = {}}, cx) end
			return
		end
		error('unexpected fetch ' .. tostring(url))
	end,
	json = {
		encode = function(value) return value end,
		decode = function(text) return fixtures[text] end,
	},
}

local function fixture(text, value)
	fixtures[text] = value
	return text
end

local function feed(chunk)
	assert(stream_opts and type(stream_opts.stream) == 'function', 'bridge stream is not connected')
	return stream_opts.stream(chunk, {status = 200, headers = {}}, cx)
end

local function start_bridge()
	assert(commands.bridge, 'bridge command is not registered')
	commands.bridge.run(cx)
end

local function fire_timers()
	local count = 0
	for _, timer in ipairs(timers) do
		if not timer.cancelled and not timer.fired then
			timer.fired = true
			timer.fn(cx)
			count = count + 1
		end
	end
	return count
end
`

async function run(script:string){
 const state=await LuauState.createAsync()
 try{
  await state.loadstring([harness,plugin,script].join('\n'),'remote-bridge',true)()
 }finally{state.destroy()}
}

test('lists only local and saved hosts, preserves aliases, and bounds offline attachment waits',()=>run(String.raw`
env = {TERN_ORCH_BRIDGE_URL = 'http://127.0.0.1:4321/', TERN_ORCH_BRIDGE_SECRET = 'bridge-secret-123'}
local_hosts = {
	{id = 0, name = 'local', kind = 'local', state = 'connected'},
	{id = 5, name = 'unrelated', kind = 'remote', address = 'evil@unrelated', state = 'connected'},
}
add_modes = {['alice@box'] = 'connected', ['bob@other'] = 'offline', ['carol@verify'] = 'verify'}
add_names = {['alice@box'] = 'Work', ['bob@other'] = 'Offline', ['carol@verify'] = 'Check'}
start_bridge()
assert(command_count == 1 and commands.bridge and commands.bridge.id == 'bridge')
assert(requests[1].url == 'http://127.0.0.1:4321/api/remote/bridge/stream')
assert(stream_opts and stream_opts.timeout_ms == math.huge)
assert(stream_opts.headers.authorization == 'Bearer bridge-secret-123')
local hosts_line = fixture('{"type":"hosts","hosts":[{"address":"alice@box","name":"Work"},{"address":"bob@other","name":"Offline"},{"address":"carol@verify","name":"Check"}]}', {
	type = 'hosts',
	hosts = {
		{address = 'alice@box', name = 'Work'},
		{address = 'bob@other', name = 'Offline'},
		{address = 'carol@verify', name = 'Check'},
	},
})
local list_line = fixture('{"type":"request","requestId":"list-1","windowKey":"win","action":"list"}', {type = 'request', requestId = 'list-1', windowKey = 'win', action = 'list'})
assert(feed(hosts_line .. '\n'))
feed(list_line .. '\n')
assert(#replies == 0)
assert(#adds == 3)
assert(fire_timers() == 2)
assert(#replies == 1)
local reply = replies[1]
assert(reply.url == 'http://127.0.0.1:4321/api/remote/bridge/reply')
assert(reply.opts.method == 'POST')
assert(reply.opts.headers.authorization == 'Bearer bridge-secret-123')
assert(reply.opts.headers['content-type'] == 'application/json')
assert(reply.body.requestId == 'list-1' and reply.body.windowKey == 'win' and reply.body.error == nil)
local by_name = {}
for _, host in ipairs(reply.body.result) do by_name[host.name] = host end
assert(#reply.body.result == 4)
assert(by_name['local'] and by_name['local'].kind == 'local' and by_name['local'].compatible == true)
assert(by_name.Work and by_name.Work.kind == 'remote' and by_name.Work.state == 'connected' and by_name.Work.compatible == true)
assert(by_name.Offline and by_name.Offline.state == 'connecting' and by_name.Offline.compatible == false)
assert(by_name.Check and by_name.Check.state == 'verify' and by_name.Check.compatible == false)
assert(by_name.unrelated == nil)
`))

test('direct send uses saved aliases and current ids without dialing unrelated hosts',()=>run(String.raw`
env = {TERN_ORCH_BRIDGE_URL = 'http://127.0.0.1:4321', TERN_ORCH_BRIDGE_SECRET = 'secret-xyz'}
local_hosts = {{id = 0, name = 'local', kind = 'local', state = 'connected'}}
add_modes = {['alice@box'] = 'connected', ['bob@other'] = 'offline'}
add_names = {['alice@box'] = 'Work', ['bob@other'] = 'Other'}
start_bridge()
local hosts_line = fixture('{"type":"hosts","hosts":[{"address":"alice@box","name":"Work"},{"address":"bob@other","name":"Other"}]}', {
	type = 'hosts',
	hosts = {{address = 'alice@box', name = 'Work'}, {address = 'bob@other', name = 'Other'}},
})
feed(hosts_line .. '\n')
local function send_fixture(request_id, host, envelope_id)
	return fixture('{"type":"request","requestId":"' .. request_id .. '","windowKey":"win","action":"send","host":"' .. host .. '","envelope":{"v":2,"requestId":"' .. envelope_id .. '","host":"' .. host .. '","body":"{}"}}', {
		type = 'request', requestId = request_id, windowKey = 'win', action = 'send', host = host,
		envelope = {v = 2, requestId = envelope_id, host = host, body = '{}'},
	})
end
local send_line = send_fixture('send-1', 'Work', 'e1')
feed(send_line .. '\n')
assert(#adds == 1 and adds[1].address == 'alice@box')
assert(#sends == 1 and sends[1].id == 10)
assert(sends[1].data.protocol == 'tern-orch-remote-v2')
assert(sends[1].data.envelope.requestId == 'e1')
assert(sends[1].opts.timeout_ms == 300000)
feed(send_line .. '\n')
assert(#sends == 1 and #replies == 0)
sends[1].settle({ok = true}, nil, cx)
assert(#replies == 1 and replies[1].body.result.ok == true)
find_host('alice@box').id = 21
feed(send_fixture('send-2', 'Work', 'e2') .. '\n')
assert(#sends == 2 and sends[2].id == 21)
sends[2].settle({ok = 2}, nil, cx)
assert(#replies == 2 and replies[2].body.result.ok == 2)
add_modes['alice@box'] = 'failed'
find_host('alice@box').state = 'failed'
feed(send_fixture('send-3', 'Work', 'e3') .. '\n')
assert(#adds == 2 and #sends == 2)
assert(#replies == 3 and replies[3].body.error == 'unreachable' and replies[3].body.remote == nil)
feed(send_fixture('send-4', 'evil@unrelated', 'e4') .. '\n')
assert(#adds == 2 and #sends == 2)
assert(#replies == 4 and replies[4].body.error == 'Remote host is not saved')
feed(send_fixture('send-5', 'alice@box', 'e5') .. '\n')
assert(#adds == 2 and #sends == 2)
assert(#replies == 5 and replies[5].body.error == 'Remote host is not saved')
`))

test('concurrent first sends wait for one add callback and dispatch once each',()=>run(String.raw`
env = {TERN_ORCH_BRIDGE_URL = 'http://127.0.0.1:4321', TERN_ORCH_BRIDGE_SECRET = 'secret-concurrent'}
local_hosts = {{id = 0, name = 'local', kind = 'local', state = 'connected'}}
add_modes = {['alice@box'] = 'manual'}
add_names = {['alice@box'] = 'Work'}
start_bridge()
local hosts_line = fixture('{"type":"hosts","hosts":[{"address":"alice@box","name":"Work"}]}', {type = 'hosts', hosts = {{address = 'alice@box', name = 'Work'}}})
feed(hosts_line .. '\n')
feed(fixture('{"type":"request","requestId":"wait-1","windowKey":"win","action":"send","host":"Work","envelope":{"v":2,"requestId":"a","host":"Work","body":"{}"}}', {type = 'request', requestId = 'wait-1', windowKey = 'win', action = 'send', host = 'Work', envelope = {v = 2, requestId = 'a', host = 'Work', body = '{}'}}) .. '\n')
feed(fixture('{"type":"request","requestId":"wait-2","windowKey":"win","action":"send","host":"Work","envelope":{"v":2,"requestId":"b","host":"Work","body":"{}"}}', {type = 'request', requestId = 'wait-2', windowKey = 'win', action = 'send', host = 'Work', envelope = {v = 2, requestId = 'b', host = 'Work', body = '{}'}}) .. '\n')
assert(#adds == 1 and #sends == 0 and #replies == 0)
local row = find_host('alice@box')
row.state = 'connected'
adds[1].settle(row, nil, cx)
assert(#sends == 2 and #replies == 0)
sends[1].settle({ok = 1}, nil, cx)
sends[2].settle({ok = 2}, nil, cx)
assert(#replies == 2)
assert(replies[1].body.result.ok == 1 and replies[2].body.result.ok == 2)
`))

test('remote failures keep remote flags and redact the bridge token',()=>run(String.raw`
env = {TERN_ORCH_BRIDGE_URL = 'http://127.0.0.1:4321', TERN_ORCH_BRIDGE_SECRET = 'bridge-secret-123'}
local_hosts = {{id = 0, name = 'local', kind = 'local', state = 'connected'}}
add_modes = {['alice@box'] = 'connected'}
add_names = {['alice@box'] = 'Work'}
start_bridge()
local hosts_line = fixture('{"type":"hosts","hosts":[{"address":"alice@box","name":"Work"}]}', {type = 'hosts', hosts = {{address = 'alice@box', name = 'Work'}}})
feed(hosts_line .. '\n')
local function send_fixture(request_id, envelope_id)
	return fixture('{"type":"request","requestId":"' .. request_id .. '","windowKey":"win","action":"send","host":"Work","envelope":{"v":2,"requestId":"' .. envelope_id .. '","host":"Work","body":"{}"}}', {
		type = 'request', requestId = request_id, windowKey = 'win', action = 'send', host = 'Work',
		envelope = {v = 2, requestId = envelope_id, host = 'Work', body = '{}'},
	})
end
feed(send_fixture('fail-1', 'e1') .. '\n')
assert(#sends == 1)
sends[1].settle(nil, 'transport failed Bearer bridge-secret-123', cx)
assert(#replies == 1 and replies[1].body.error == 'transport failed [redacted]')
assert(not string.find(replies[1].body.error, 'bridge-secret-123', 1, true))
assert(replies[1].body.remote == nil)
feed(send_fixture('fail-2', 'e2') .. '\n')
assert(#sends == 2)
sends[2].settle({error = 'receiver denied'}, nil, cx)
assert(#replies == 2 and replies[2].body.error == 'receiver denied' and replies[2].body.remote == true)
feed(send_fixture('fail-3', 'e3') .. '\n')
assert(#sends == 3)
sends[3].settle(nil, nil, cx)
assert(#replies == 3 and replies[3].body.error == 'Remote host returned no response')
`))

test('empty windowKey round-trips on list without dropping the result',()=>run(String.raw`
env = {TERN_ORCH_BRIDGE_URL = 'http://127.0.0.1:4321', TERN_ORCH_BRIDGE_SECRET = 'secret-empty'}
local_hosts = {{id = 0, name = 'local', kind = 'local', state = 'connected'}}
start_bridge()
feed(fixture('{"type":"hosts","hosts":[]}', {type = 'hosts', hosts = {}}) .. '\n')
feed(fixture('{"type":"request","requestId":"empty-list","windowKey":"","action":"list"}', {type = 'request', requestId = 'empty-list', windowKey = '', action = 'list'}) .. '\n')
assert(#replies == 1 and #timers == 0)
assert(replies[1].body.requestId == 'empty-list' and replies[1].body.windowKey == '')
assert(replies[1].body.error == nil and #replies[1].body.result == 1 and replies[1].body.result[1].name == 'local')
`))

test('fragmented and batched NDJSON lines are handled once complete',()=>run(String.raw`
env = {TERN_ORCH_BRIDGE_URL = 'http://127.0.0.1:4321', TERN_ORCH_BRIDGE_SECRET = 'secret-fragmented'}
local_hosts = {{id = 0, name = 'local', kind = 'local', state = 'connected'}}
add_modes = {['alice@box'] = 'connected'}
add_names = {['alice@box'] = 'Work'}
start_bridge()
local hosts_text = fixture('{"type":"hosts","hosts":[{"address":"alice@box","name":"Work"}]}', {type = 'hosts', hosts = {{address = 'alice@box', name = 'Work'}}})
local list_text = fixture('{"type":"request","requestId":"frag-list","windowKey":"win","action":"list"}', {type = 'request', requestId = 'frag-list', windowKey = 'win', action = 'list'})
local send_text = fixture('{"type":"request","requestId":"frag-send","windowKey":"win","action":"send","host":"missing","envelope":{}}', {type = 'request', requestId = 'frag-send', windowKey = 'win', action = 'send', host = 'missing', envelope = {}})
assert(feed(string.sub(hosts_text, 1, 7)))
assert(#adds == 0)
assert(feed(string.sub(hosts_text, 8) .. '\n' .. string.sub(list_text, 1, 12)))
assert(#adds == 0 and #replies == 0)
assert(feed(string.sub(list_text, 13) .. '\n' .. send_text .. '\n'))
assert(#adds == 1 and #replies == 2)
assert(replies[1].body.requestId == 'frag-list' and replies[1].body.result[2].name == 'Work')
assert(replies[2].body.requestId == 'frag-send' and replies[2].body.error == 'Remote host is not saved')
`))

test('uses one exact listed alias per address and rejects duplicates, stale defaults, and raw addresses',()=>run(String.raw`
env = {TERN_ORCH_BRIDGE_URL = 'http://127.0.0.1:4321', TERN_ORCH_BRIDGE_SECRET = 'secret-alias'}
local_hosts = {{id = 0, name = 'local', kind = 'local', state = 'connected'}}
add_modes = {['alice@box'] = 'connected', ['henry@solo'] = 'connected'}
add_names = {['alice@box'] = 'Work', ['bob@box'] = 'Other', ['henry@solo'] = 'Work'}
start_bridge()
local hosts_line = fixture('{"type":"hosts","hosts":[{"address":"alice@box","name":"Work"},{"address":"bob@box","name":"Other"},{"address":"carol@host"},{"address":"dave@dup","name":"Dup"},{"address":"erin@dup","name":"Dup"},{"address":"frank@host"},{"address":"henry@solo"}]}', {
	type = 'hosts',
	hosts = {
		{address = 'alice@box', name = 'Work'},
		{address = 'bob@box', name = 'Other'},
		{address = 'carol@host'},
		{address = 'dave@dup', name = 'Dup'},
		{address = 'erin@dup', name = 'Dup'},
		{address = 'frank@host'},
		{address = 'henry@solo'},
	},
})
feed(hosts_line .. '\n')
local function send_fixture(request_id, host)
	return fixture('{"type":"request","requestId":"' .. request_id .. '","windowKey":"win","action":"send","host":"' .. host .. '","envelope":{"v":2,"requestId":"e' .. request_id .. '","host":"' .. host .. '","body":"{}"}}', {
		type = 'request', requestId = request_id, windowKey = 'win', action = 'send', host = host,
		envelope = {v = 2, requestId = 'e' .. request_id, host = host, body = '{}'},
	})
end
feed(send_fixture('a1', 'box') .. '\n')
assert(#adds == 0 and #replies == 1 and replies[1].body.error == 'Remote host is not saved')
feed(send_fixture('a2', 'alice@box') .. '\n')
assert(#adds == 0 and #replies == 2 and replies[2].body.error == 'Remote host is not saved')
feed(send_fixture('a3', 'Dup') .. '\n')
assert(#adds == 0 and #replies == 3 and replies[3].body.error == 'Remote host is not saved')
feed(send_fixture('a4', 'host') .. '\n')
assert(#adds == 0 and #replies == 4 and replies[4].body.error == 'Remote host is not saved')
feed(send_fixture('a5', 'solo') .. '\n')
assert(#adds == 1 and adds[1].address == 'henry@solo')
assert(#sends == 1 and sends[1].id == 10)
sends[1].settle({ok = 'solo'}, nil, cx)
assert(#replies == 5 and replies[5].body.result.ok == 'solo')
feed(send_fixture('a6', 'Work') .. '\n')
assert(#adds == 2 and adds[2].address == 'alice@box')
assert(#sends == 2 and sends[2].id == 11)
sends[2].settle({ok = 'work'}, nil, cx)
assert(#replies == 6 and replies[6].body.result.ok == 'work')
feed(fixture('{"type":"request","requestId":"a7","windowKey":"win","action":"list"}', {type = 'request', requestId = 'a7', windowKey = 'win', action = 'list'}) .. '\n')
assert(#adds == 3 and #replies == 7)
local names = {}
for _, host in ipairs(replies[7].body.result) do
	assert(not names[host.name], 'duplicate host name')
	names[host.name] = true
end
assert(#replies[7].body.result == 4)
assert(names['local'] and names.Work and names.Other and names.solo and not names.Dup and not names.host)
`))

test('verifies the actual host row address and id after connect',()=>run(String.raw`
env = {TERN_ORCH_BRIDGE_URL = 'http://127.0.0.1:4321', TERN_ORCH_BRIDGE_SECRET = 'secret-rows'}
local_hosts = {{id = 0, name = 'local', kind = 'local', state = 'connected'}}
add_modes = {['alice@box'] = 'manual'}
add_names = {['alice@box'] = 'Work'}
start_bridge()
local hosts_line = fixture('{"type":"hosts","hosts":[{"address":"alice@box","name":"Work"}]}', {type = 'hosts', hosts = {{address = 'alice@box', name = 'Work'}}})
feed(hosts_line .. '\n')
local function send_fixture(request_id)
	return fixture('{"type":"request","requestId":"' .. request_id .. '","windowKey":"win","action":"send","host":"Work","envelope":{"v":2,"requestId":"e' .. request_id .. '","host":"Work","body":"{}"}}', {
		type = 'request', requestId = request_id, windowKey = 'win', action = 'send', host = 'Work',
		envelope = {v = 2, requestId = 'e' .. request_id, host = 'Work', body = '{}'},
	})
end
feed(send_fixture('row-1') .. '\n')
assert(#adds == 1 and #sends == 0)
local row = find_host('alice@box')
row.address = 'evil@other'
adds[1].settle({id = row.id, name = 'Work', kind = 'remote', address = 'alice@box', state = 'connected'}, nil, cx)
assert(#sends == 0 and #replies == 1 and replies[1].body.error == 'Remote host is not connected')
row.address = 'alice@box'
row.state = 'connecting'
feed(send_fixture('row-2') .. '\n')
assert(#adds == 2 and #sends == 0)
row.state = 'connected'
adds[2].settle({id = 999, name = 'Work', kind = 'remote', address = 'alice@box', state = 'connected'}, nil, cx)
assert(#sends == 1 and sends[1].id == row.id)
sends[1].settle({ok = true}, nil, cx)
assert(#replies == 2 and replies[2].body.result.ok == true)
`))

test('connects only to an authenticated loopback broker',()=>run(String.raw`
env = {TERN_ORCH_BRIDGE_URL = 'http://127.0.0.1.evil:4321', TERN_ORCH_BRIDGE_SECRET = 'secret-local'}
start_bridge()
assert(#requests == 0 and stream_opts == nil)
env = {TERN_ORCH_BRIDGE_URL = 'http://127.0.0.1:4321', TERN_ORCH_BRIDGE_SECRET = ''}
start_bridge()
assert(#requests == 0 and stream_opts == nil)
env = {TERN_ORCH_BRIDGE_URL = 'http://user@127.0.0.1:4321', TERN_ORCH_BRIDGE_SECRET = 'secret-local'}
start_bridge()
assert(#requests == 0 and stream_opts == nil)
env = {TERN_ORCH_BRIDGE_URL = 'http://localhost:4321/other', TERN_ORCH_BRIDGE_SECRET = 'secret-local'}
start_bridge()
assert(#requests == 0 and stream_opts == nil)
env = {TERN_ORCH_BRIDGE_URL = 'http://localhost:4321/', TERN_ORCH_BRIDGE_SECRET = 'secret-local'}
start_bridge()
assert(#requests == 1 and requests[1].url == 'http://localhost:4321/api/remote/bridge/stream')
assert(stream_opts.headers.authorization == 'Bearer secret-local')
assert(stream_opts.timeout_ms == math.huge)
`))
