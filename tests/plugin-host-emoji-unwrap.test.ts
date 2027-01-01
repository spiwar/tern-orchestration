import {test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {LuauState} from 'luau-web'

const plugin=readFileSync(new URL('../plugin/host.luau',import.meta.url),'utf8')
const harness=String.raw`
local events, inherited = {}, {TERN_ORCH_BUN = "orch-bun", TERN_EXE = "/real/tern", HOME = "/home/test", USERPROFILE = "/home/test"}
local function noop() end
local tern = {
	runtime = {os = "linux"}, plugin = {dir = "/plugins/orch", data = "/data"},
	on = function(name, fn) events[name] = fn end,
	getenv = function(name) return inherited[name] end,
	fs = {exists = function() return true end, read = function() return "" end}, process = {run = noop},
	json = {decode = function() return nil end, encode = function() return "{}" end},
	log = {warn = error}, block = {define = noop},
}
local bun, launcher = "/Bun Tools/bun", "/Plugins Here/tern-emojis/src/launch.ts"
local cli, real = "/plugins/orch/src/cli.ts", "/real/tern"
local function environment()
	return {TERN_EMOJI_BUN = bun, TERN_EMOJI_LAUNCHER = launcher, TERN_EMOJI_PACK = "/packs/active", TERN_EMOJI_REAL_TERN = real}
end
local function launch(...)
	return {"run", launcher, "--", ...}
end
local function same(actual, expected)
	assert(#actual == #expected, table.concat(actual, " | "))
	for i, arg in ipairs(expected) do assert(actual[i] == arg, tostring(actual[i]) .. " ~= " .. arg) end
end
local function wrapped(program, args, env, ...)
	local spec = events.spawn({program = program, args = args, env = env})
	assert(spec.program == inherited.TERN_ORCH_BUN, spec.program)
	same(spec.args, {"run", cli, "tsp-wrap", "--", ...})
	assert(spec.env.TERN_ORCH_TSP_WRAPPED == "1" and spec.env.TERN_EMOJI_WRAPPED == "1")
	assert(spec.env.TERN_EMOJI_PACK == "/packs/active")
	return spec.env
end
local function invocation(child)
	local call = tern.runtime.os == "windows" and "& " or ""
	return call .. "'" .. inherited.TERN_ORCH_BUN .. "' 'run' '" .. cli .. "' 'tsp-wrap' '--' '" .. child .. "'"
end
local function managed(shell, args, env, command)
	local expected = table.clone(args)
	local at = table.find(args, "-c") + 1
	expected[at] = command
	local spec = events.spawn({program = shell, args = args, env = env})
	assert(spec.program == shell, spec.program)
	same(spec.args, expected)
	assert(spec.env.TERN_ORCH_TSP_WRAPPED == "1")
	return spec.args[at], spec.env
end
local function cycles(shell, option, command, persistent)
	local powershell = tern.runtime.os == "windows"
	local placeholder = shell == "fish" and '"$argv[2]"' or '"$1"'
	for i, how in ipairs({"fork", "fork", "resume", "restore"}) do
		local session = "sessions/it's $HOME " .. i .. ".jsonl"
		local ev = {shell = shell, agent = "omp", session = session, how = how, command = command}
		local base = events.reopen(ev) or command
		assert(base == persistent, base)
		local value = powershell and ("'sessions/it''s $HOME " .. i .. ".jsonl'") or placeholder
		local suffix = " --" .. how .. " " .. value
		local args = {option, "-c", base .. suffix}
		if not powershell then args[4], args[5] = "tern", session end
		local saved = managed(shell, args, {}, base .. suffix)
		command = string.sub(saved, 1, -#suffix - 1)
	end
end
local function untouched(program, args, env)
	local before = table.clone(args)
	local orch, emoji = env.TERN_ORCH_TSP_WRAPPED, env.TERN_EMOJI_WRAPPED
	local spec = events.spawn({program = program, args = args, env = env})
	assert(spec.program == program and spec.args == args, table.concat(before, " | "))
	same(args, before)
	assert(spec.env.TERN_ORCH_TSP_WRAPPED == orch and spec.env.TERN_EMOJI_WRAPPED == emoji)
end
local prefix = [['/Bun Tools/bun' 'run' '/Plugins Here/tern-emojis/src/launch.ts' '--' ]]
`
const windows=String.raw`
tern.runtime.os = "windows"
tern.plugin.dir = "C:/Plugins/Orch"
cli = [[C:\Plugins\Orch\src\cli.ts]]
bun, launcher = [[C:\Bun Tools\bun.exe]], [[C:\Plugins\Emoji\src\launch.ts]]
real = [[C:\Tern App\tern.com]]
inherited.TERN_EXE = real
`
async function run(checks:string,setup=''){
 const state=await LuauState.createAsync()
 try{
  await state.loadstring([harness,setup,'do',plugin,'end',checks].join('\n'),'host-emoji-unwrap',true)()
 }finally{state.destroy()}
}

test('new launches and reopens honor saved preferences without overriding the environment or forwarding private keys',()=>run(String.raw`
local env = wrapped(bun, launch("tern","acp","agy"), environment(), real,"acp","agy")
assert(env.TERN_ORCH_AUTOGRAPH == "0" and env.TERN_ORCH_EMBEDS == "0")
assert(env.TERN_ORCH_VISUALS ~= "0" and env.TERN_ORCH_AUTO_APPROVE_MCP == "0")
assert(env.TERN_ORCH_STEERING_BRIDGE == "0" and env.TERN_ORCH_REMEMBER_MODE == "0")
assert(env.UNRELATED_SECRET == nil and env.TERN_ORCH_DISPATCH_TOKEN == nil)
local excluded = events.spawn({program = "tern", args = {"acp","codex"}, env = {}})
assert(excluded.program == "tern" and excluded.env.TERN_ORCH_TSP_WRAPPED == nil)
assert(events.reopen({command = "tern acp codex", shell = "bash", agent = "acp", session = "codex:old", how = "resume"}) == nil)
local explicit = environment()
explicit.TERN_ORCH_AUTOGRAPH = "1"
local nextEnv = wrapped(bun, launch("tern","acp","agy"), explicit, real,"acp","agy")
assert(nextEnv.TERN_ORCH_AUTOGRAPH == "1")
`,`
local saved = {
 TERN_ORCH_AUTOGRAPH = "0", TERN_ORCH_EMBEDS = "0", TERN_ORCH_VISUALS = "0",
 TERN_ORCH_AUTO_APPROVE_MCP = "0", TERN_ORCH_STEERING_BRIDGE = "0", TERN_ORCH_REMEMBER_MODE = "0",
 TERN_ORCH_NO_WRAP_AGENTS = "codex", UNRELATED_SECRET = "excluded", TERN_ORCH_DISPATCH_TOKEN = "excluded"
}
inherited.TERN_ORCH_VISUALS = "1"
tern.kv = { get = function(key) if key == "preferences" then return saved end end }
local function require(path)
 assert(path == "./preferences")
 ${readFileSync(new URL('../plugin/preferences.luau',import.meta.url),'utf8')}
end
`))

test('spawn goes straight to tsp-wrap and preserves effort, prompt values and argv boundaries',()=>run(String.raw`
wrapped(bun, launch("tern", "acp", "agy"), environment(), real, "acp", "agy")
for _, flag in ipairs({"--effort", "--orch-effort"}) do
	local args = launch("tern", "acp", "--resume", "agy:one", "--prompt", "--orch-effort=fake", flag, "high", "--", "--orch-effort", "low", "")
	local env = wrapped(bun, args, environment(), real, "acp", "--resume", "agy:one", "--prompt", "--orch-effort=fake", "--effort", "high", "--", "--orch-effort", "low", "")
	assert(env.TERN_ORCH_EFFORT == "high" and env.TERN_EMOJI_REAL_TERN == real)
end
local env = wrapped(bun, launch("tern", "acp", "--orch-effort=low", "--restore=agy:id"), environment(), real, "acp", "--effort=low", "--restore=agy:id")
assert(env.TERN_ORCH_EFFORT == "low")
`))

test('native omp honors its binary override and passes arguments after -- literally',()=>run(String.raw`
local env = environment()
env.TERN_OMP_BIN = "/other tools/omp"
wrapped(bun, launch("omp", "--resume", "/some file", "--", "--print"), env, env.TERN_OMP_BIN, "--resume", "/some file", "--", "--print")
wrapped(bun, launch("/plugins/orch/shims/omp"), environment(), "omp")
wrapped(bun, launch("/custom/omp", "--restore", "session"), environment(), "/custom/omp", "--restore", "session")
`))

test('excluded, disabled, noninteractive and ambiguous launches stay byte-for-byte intact',()=>run(String.raw`
for _, key in ipairs({"TMUX", "STY", "ZELLIJ", "TERN_ORCH_TSP_WRAPPED", "TERN_EMOJI_WRAPPED", "TERN_TSP"}) do
	local env = environment()
	env[key] = key == "TERN_TSP" and "0" or "1"
	untouched(bun, launch("tern", "acp", "agy"), env)
	untouched(bun, launch("omp"), env)
	untouched("bash", {"-l", "-c", "omp --model sample hello"}, env)
end
local env = environment()
env.PI_TUI_NATIVE = "0"
untouched(bun, launch("omp", "--resume", "some file"), env)
env = environment()
env.TERN_ORCH_NO_WRAP_AGENTS = "other, CoDeX OMP"
untouched("bash", {"-c", "omp --model sample hello"}, env)
untouched("bash", {"-c", prefix .. "tern acp codex"}, env)
for _, args in ipairs({
	launch("tern", "acp", "--orch-effort", "high", "codex"), launch("tern", "acp", "--restore=codex:id"),
	launch("tern", "acp", "--typed=codex"), launch("omp", "--resume", "some file"),
}) do untouched(bun, args, env) end
for _, args in ipairs({
	launch("omp", "acp"), launch("omp", "--print"), launch("tern", "acp", "--", "agy"),
	launch("tern", "plugin", "list"), launch("tern", "acp"), launch("other", "acp", "agy"),
	launch("tern", "acp", "--resume", "unknown"), launch("tern", "acp", "agy", "--help"),
	launch("tern", "acp", "--typed=codex", "-m", "model", "exec"), launch("tern", "acp", "--typed=claude", "--print"),
	launch("tern", "acp", "--unknown", "value", "agy"), launch("tern", "acp", "--model", "--", "agy"),
}) do untouched(bun, args, environment()) end
inherited.TMUX = "inside"
untouched(bun, launch("tern", "acp", "agy"), environment())
`))

test('only the entire declared Bun run launcher -- prefix is accepted',()=>run(String.raw`
for _, args in ipairs({
	{"run", launcher, "--shim", "omp"}, {"run", launcher, "--omp-args", "--", "omp"},
	{"run", "other.ts", "--", "omp"}, {"run", string.lower(launcher), "--", "omp"},
	{"RUN", launcher, "--", "omp"}, {"run", launcher, "omp"}, {"run", launcher, "--"},
}) do untouched(bun, args, environment()) end
untouched("/other/bun", launch("omp"), environment())
for _, key in ipairs({"TERN_EMOJI_LAUNCHER", "TERN_EMOJI_BUN"}) do
	local env = environment()
	env[key] = nil
	untouched(bun, launch("omp"), env)
	env[key] = ""
	untouched(bun, launch("omp"), env)
end
for _, tail in ipairs({"omp | cat", "omp && echo hi", "omp $HOME", "omp *.txt", "omp\nother", "omp 'unterminated"}) do
	untouched("sh", {"-c", prefix .. tail}, environment())
end
`))

test('POSIX dot segments cannot turn a shim into a real executable',()=>run(String.raw`
for _, shim in ipairs({"/plugins/orch/shims/./tern", "/plugins/orch/shims/../shims/tern", "/Plugins Here/tern-emojis/src/../shims/tern"}) do
	local env = environment()
	env.TERN_EMOJI_REAL_TERN, env.TERN_ACP = shim, shim
	env.TERN_PATH_PREPEND = "/plugins/orch/./shims:/Plugins Here/tern-emojis/src/../shims:/tools"
	wrapped(bun, launch(shim, "acp", "agy"), env, real, "acp", "agy")
	assert(env.TERN_ACP == real and env.TERN_ORCH_REAL_TERN == real)
	assert(env.TERN_PATH_PREPEND == "/plugins/orch/shims:/tools")
end
wrapped(bun, launch("/plugins/orch/shims/../shims/omp"), environment(), "omp")
`))

test('POSIX shell positionals remain with the shell when the command does not consume them',()=>run(String.raw`
for _, flag in ipairs({"-c", "-lc", "-cl"}) do
	for _, line in ipairs({"tern acp agy", prefix .. "tern acp agy", "omp", prefix .. "omp"}) do
		untouched("sh", {flag, line, "arg0"}, environment())
		untouched("bash", {flag, line, "arg0", "arg1"}, environment())
		untouched("zsh", {flag, line, "tern", "agy:id"}, environment())
	end
end
`))

test('Windows normalizes launcher paths, removes duplicate shims and uses a real console binary',()=>run(String.raw`
for _, shim in ipairs({"c:/plugins/EMOJI/shims/tern.cmd", [[C:\Plugins\Orch\shims\tern.cmd]], [[C:\Plugins\Orch\shims\.\tern.cmd]], "C:/Plugins/Emoji/shims/../shims/tern.cmd"}) do
	local env = environment()
	env.TERN_ACP = shim
	env.TERN_EMOJI_REAL_TERN = [[C:\Tern App\tern.exe]]
	env.TERN_PATH_PREPEND = [[c:/PLUGINS/emoji/shims/;C:/Tools;"C:\Plugins\Emoji\shims";C:/Plugins/Orch/shims]]
	local args = {"run", "C:/PLUGINS/EMOJI/src/launch.ts", "--", shim, "acp", "agy"}
	wrapped("c:/bun tools/BUN.EXE", args, env, real, "acp", "agy")
	assert(env.TERN_EMOJI_REAL_TERN == [[C:\Tern App\tern.exe]])
	assert(env.TERN_ACP == real and env.TERN_ORCH_REAL_TERN == real)
	assert(env.TERN_PATH_PREPEND == [[C:\Plugins\Orch\shims;C:/Tools]], env.TERN_PATH_PREPEND)
end
local env = environment()
env.TERN_EMOJI_REAL_TERN, env.TERN_ORCH_REAL_TERN = "c:/plugins/emoji/shims/tern.cmd", real
wrapped(bun, launch("tern", "acp", "agy"), env, real, "acp", "agy")
wrapped(bun, launch("c:/plugins/emoji/shims/omp.cmd"), environment(), "omp.exe")
wrapped(bun, launch([[C:\Plugins\Orch\shims\..\shims\omp.cmd]]), environment(), "omp.exe")
`,windows))

test('cold reopen defers to the spawn environment and resolves only Tern session placeholders',()=>run(String.raw`
local line = prefix .. "'tern' 'acp'"
local ev = {command = line, shell = "bash", agent = "acp", session = "agy:one"}
assert(events.reopen(ev) == nil)
for _, shell in ipairs({"bash", "fish"}) do
	local placeholder = shell == "fish" and '"$argv[2]"' or '"$1"'
	local session = "agy:don't expand $HOME"
	local suffix = " --resume " .. placeholder
	local _, env = managed(shell, {"-l", "-c", line .. suffix, "tern", session}, environment(), invocation(real) .. " 'acp'" .. suffix)
	assert(env.TERN_EMOJI_WRAPPED == "1" and env.TERN_EMOJI_PACK == "/packs/active")
end
local handoff = [[ --fork "$1" --handoff 't-1']]
managed("sh", {"-c", line .. handoff, "tern", "agy:one"}, environment(), invocation(real) .. " 'acp'" .. handoff)
managed("bash", {"-c", prefix .. [[omp --restore "$1"]], "tern", "/a b"}, environment(), invocation("omp") .. [[ --restore "$1"]])
untouched("bash", {"-c", line .. [[ --resume "$1"]], "other", "agy:one"}, environment())
untouched("bash", {"-c", line .. [[ --resume "$1"]], "tern", "agy:one"}, {})
local env = environment()
env.TERN_ORCH_NO_WRAP_AGENTS = "codex"
untouched("bash", {"-c", line .. [[ --resume "$1"]], "tern", "codex:one"}, env)
local rewritten = events.reopen(ev)
assert(rewritten == [['orch-bun' 'run' '/plugins/orch/src/cli.ts' 'tsp-wrap' '--' '/real/tern' 'acp']], tostring(rewritten))
local spec = events.spawn({program = "bash", args = {"-c", rewritten .. [[ --resume "$1"]], "tern", "agy:one"}, env = environment()})
assert(spec.program == "bash" and spec.env.TERN_ORCH_TSP_WRAPPED == "1" and spec.env.TERN_EMOJI_WRAPPED == "1")
`))

test('reopen uses ev.session before Tern appends flags and keeps excluded or unverified commands',()=>run(String.raw`
inherited.TERN_EMOJI_BUN, inherited.TERN_EMOJI_LAUNCHER = bun, launcher
inherited.TERN_ORCH_NO_WRAP_AGENTS = "codex"
local ev = {shell = "/bin/bash", agent = "acp", session = "codex:one", command = prefix .. "'tern' 'acp'"}
assert(not events.reopen(ev))
ev.session = "agy:two"
ev.command = prefix .. [['tern' 'acp' '--orch-effort' 'high' '--prompt' 'what'\''s next']]
local line = events.reopen(ev)
assert(line == [['orch-bun' 'run' '/plugins/orch/src/cli.ts' 'tsp-wrap' '--orch-effort' 'high' '--' '/real/tern' 'acp' '--effort' 'high' '--prompt' 'what'\''s next']], tostring(line))
for _, command in ipairs({
	line, prefix .. "tern acp --restore codex:one", prefix .. "tern acp | cat",
	[['/Bun Tools/bun' run '/Plugins Here/tern-emojis/src/launch.ts' --shim omp]],
	[['/Bun Tools/bun' run '/Plugins Here/tern-emojis/src/launch.ts' --omp-args -- omp]],
	[['/Bun Tools/bun' run other.ts -- omp]], "bun run other.ts -- tern acp",
}) do
	ev.command = command
	assert(not events.reopen(ev), command)
end
ev.agent, ev.command = "omp", prefix .. [['omp' '--restore' 'file with spaces']]
assert(events.reopen(ev) == invocation("omp"))
for _, key in ipairs({"PI_TUI_NATIVE", "TERN_TSP", "TERN_EMOJI_WRAPPED", "TERN_ORCH_TSP_WRAPPED", "STY", "TMUX", "ZELLIJ"}) do
	inherited[key] = (key == "PI_TUI_NATIVE" or key == "TERN_TSP") and "0" or "1"
	assert(not events.reopen(ev))
	inherited[key] = nil
end
`))

test('PowerShell reopen handles nested commands, doubled quotes and appended session arguments',()=>run(String.raw`
local line = [[& 'C:\Bun Tools\bun.exe' 'run' 'C:\Plugins\Emoji\src\launch.ts' '--' 'C:\Tern App\tern.exe' 'acp']]
local ev = {shell = "pwsh.exe", agent = "acp", session = "agy:one", command = line}
assert(not events.reopen(ev))
wrapped("pwsh.exe", {"-NoProfile", "-Command", line .. [[ --resume 'agy:it''s mine']]}, environment(), real, "acp", "--resume", "agy:it's mine")
wrapped("powershell", {"-c", line, "--restore", "agy:one"}, environment(), real, "acp", "--restore", "agy:one")
ev.command = [[pwsh -Command "]] .. line .. [[ --restore 'agy:it''s mine'"]]
local rewritten = events.reopen(ev)
assert(rewritten == [[& 'orch-bun' 'run' 'C:\Plugins\Orch\src\cli.ts' 'tsp-wrap' '--' 'C:\Tern App\tern.com' 'acp' '--restore' 'agy:it''s mine']], tostring(rewritten))
`,windows))

test('WSL reopen keeps native resume and fork commands for typed and explicit launches',()=>run(String.raw`
for _, shell in ipairs({"wsl", "wsl.exe", [[C:\Windows\System32\wsl.exe]], "C:/Windows/System32/WSL.EXE", "/usr/bin/wsl"}) do
	for _, command in ipairs({
		[[omp --resume '/sessions/s.jsonl']],
		[[omp --fork '/work/project/with space.jsonl']],
		[[omp --session-id x --resume '/work/project/with space.jsonl']],
	}) do
		assert(events.reopen({shell = shell, agent = "omp", session = "/work/project/with space.jsonl", command = command}) == nil, shell .. ": " .. command)
	end
end
local rewritten = events.reopen({shell = "cmd.exe", agent = "omp", command = [[omp --resume "C:\sessions\one.jsonl"]]})
assert(rewritten == [["orch-bun" "run" "C:\Plugins\Orch\src\cli.ts" "tsp-wrap" "--" "omp.exe" "--resume" "C:\sessions\one.jsonl"]], tostring(rewritten))
`,windows))

test('ordinary agents and login shells keep the orchestration launch path',()=>run(String.raw`
local _, plain = managed("sh", {"-c", "tern acp agy"}, {TERN_EXE = real}, invocation(real) .. " 'acp' 'agy'")
assert(not plain.TERN_EMOJI_WRAPPED)
local fresh = events.reopen({shell = "sh", agent = "acp", session = "agy:new", how = "fork", command = "tern acp"})
assert(fresh == invocation(real) .. " 'acp'", tostring(fresh))
local suffix = [[ --fork "$1" --handoff 't-1']]
managed("sh", {"-c", fresh .. suffix, "tern", "agy:new"}, {}, fresh .. suffix)
local env = environment()
env.TERN_ACP = "/Plugins Here/tern-emojis/shims/tern"
env.TERN_PATH_PREPEND = "/Plugins Here/tern-emojis/shims:/tools"
untouched("bash", {"-l"}, env)
assert(env.TERN_ACP == "/plugins/orch/shims/tern" and env.TERN_PATH_PREPEND == "/plugins/orch/shims:/tools")
`))

test('managed ACP preserves effort on launch and typed reopen leaves foreign wrappers alone',()=>run(String.raw`
local line = prefix .. "tern acp --orch-effort high agy"
local _, env = managed("bash", {"-l", "-c", line}, environment(), invocation(real) .. " 'acp' '--effort' 'high' 'agy'")
assert(env.TERN_ORCH_EFFORT == "high" and env.TERN_EMOJI_WRAPPED == "1")
local ev = {shell = "bash", agent = "omp", session = "/a b", how = "resume", command = "omp"}
assert(events.reopen(ev) == invocation("omp"))
for _, command in ipairs({
	"other run " .. cli .. " tsp-wrap -- omp hello",
	"orch-bun run /other/cli.ts tsp-wrap -- omp hello",
	"orch-bun run " .. cli .. " tsp-wrap -- other hello",
	invocation("omp") .. " hello | cat",
}) do
	ev.command = command
	assert(not events.reopen(ev), command)
end
`))

test('PowerShell forks and restores keep the model and literal flag values but not the task',()=>run(String.raw`
inherited.TERN_ORCH_BUN = [[C:\Bun Tools\bun.exe]]
local shell = "powershell.exe"
local flags = [[--model 'sample model' --append-system-prompt 'it''s $(echo bad); $HOME' --no-lsp]]
local saved = invocation("omp.exe") .. [[ '--model' 'sample model' '--append-system-prompt' 'it''s $(echo bad); $HOME' '--no-lsp']]
for _, task in ipairs({
	{"hello @note.txt", "'hello' '@note.txt'"},
	{"--goal 'test task'", "'--goal' 'test task'"},
	{"--goal '- ship it'", "'--goal' '- ship it'"},
	{"--goal=test-task", "'--goal=test-task'"},
	{"-- --model other", "'--' '--model' 'other'"},
}) do
	local line = "omp " .. flags .. " " .. task[1]
	local initial = managed(shell, {"-NoLogo", "-c", line}, {}, saved .. " " .. task[2])
	cycles(shell, "-NoLogo", initial, saved)
end
untouched(shell, {"-c", "omp --model $env:MODEL; echo bad"}, {})
`,windows))

test('PowerShell preserves empty and quoted argument boundaries across legacy and modern shells',()=>run(String.raw`
local line = [[omp --model 'it’’s "quoted"' '' '$(echo bad)']]
for _, case in ipairs({
	{"powershell.exe", [[ '--model' 'it’’s \"quoted\"' '""' '$(echo bad)']]},
	{"pwsh.exe", [[ '--model' 'it’’s "quoted"' '' '$(echo bad)']]},
}) do
	managed(case[1], {"-c", line}, {}, invocation("omp.exe") .. case[2])
end
`,windows))

test('POSIX and fish forks retain persistent argv, discard old selectors and never replay the prompt',()=>run(String.raw`
for _, shell in ipairs({"/bin/bash", "fish"}) do
	local literal = shell == "fish" and [['it\'s $HOME; (echo bad)']] or [['it'\''s $HOME; (echo bad)']]
	local env = environment()
	env.TERN_OMP_BIN = "/other tools/omp"
	local line = prefix .. "omp --model " .. literal .. " --yolo hello @note.txt -e ext.ts --theirs value --thinking=high -- --not-a-flag"
	local base = invocation(env.TERN_OMP_BIN) .. " '--model' " .. literal .. " '--yolo'"
	local flags = " '-e' 'ext.ts' '--theirs' 'value' '--thinking=high'"
	local initial, wrappedEnv = managed(shell, {"-l", "-c", line}, env, base .. " 'hello' '@note.txt'" .. flags .. " '--' '--not-a-flag'")
	assert(wrappedEnv.TERN_EMOJI_WRAPPED == "1")
	cycles(shell, "-l", initial, base .. flags)
	for _, selector in ipairs({"--resume old", "--fork=old", "--restore old", "-r old"}) do
		local command = "omp --session-id x " .. selector .. " --model sample"
		local spec = events.spawn({program = shell, args = {"-l", "-c", command}, env = {}})
		assert(spec.program == shell)
		cycles(shell, "-l", spec.args[3], invocation("omp") .. " '--session-id' 'x' '--model' 'sample'")
	end
end
`))

test('direct binaries and other shell command forms still launch Bun directly',()=>run(String.raw`
managed("sh", {"-c", "omp"}, environment(), invocation("omp"))
for _, case in ipairs({
	{"omp", {"--model", "sample", "hello"}, {"run", cli, "tsp-wrap", "--", "omp", "--model", "sample", "hello"}},
	{"cmd.exe", {"/c", "omp --resume session"}, {"run", cli, "tsp-wrap", "--", "omp", "--resume", "session"}},
	{"bash", {"-lc", "omp --resume '/sessions/s.jsonl'"}, {"run", cli, "tsp-wrap", "--", "omp", "--resume", "/sessions/s.jsonl"}},
	{"pwsh.exe", {"-NoProfile", "-Command", "omp --resume '/sessions/s.jsonl'"}, {"run", cli, "tsp-wrap", "--", "omp", "--resume", "/sessions/s.jsonl"}},
}) do
	local spec = events.spawn({program = case[1], args = case[2], env = environment()})
	assert(spec.program == inherited.TERN_ORCH_BUN, spec.program)
	same(spec.args, case[3])
	assert(spec.env.TERN_ORCH_TSP_WRAPPED == "1")
end
`))

const syncHarness=(writeResult:string)=>String.raw`
inherited.HOME = "/home/test"
inherited.XDG_CONFIG_HOME = "/home/test/.config"
local writes, removes, runs, warnings, pending = {}, {}, {}, {}, {}
tern.fs = {
	read = function(path, max)
		if path == "/home/test/.config/tern/settings.json" then
			return '{"agents":{"custom":[{"id":"testagent","command":"test"}]}}'
		end
		if path == "/plugins/orch/shims/codex" then return "shim-template" end
		return ""
	end,
	exists = function(path)
		if string.find(path, "/shims/testagent", 1, true) then return false end
		if string.find(path, "/.omp/agent", 1, true) then return false end
		return true
	end,
	write = function(path, text)
		table.insert(writes, path)
		if "${writeResult}" == "sync" then return nil end
		local awaitable = {kind = "write"}
		function awaitable:next(fn) table.insert(pending, {fn = fn, path = path, kind = "write"}) end
		return awaitable
	end,
	remove = function(path)
		table.insert(removes, path)
		if "${writeResult}" == "sync" then return nil end
		local awaitable = {kind = "remove"}
		function awaitable:next(fn) table.insert(pending, {fn = fn, path = path, kind = "remove"}) end
		return awaitable
	end,
	mkdir = function(path) end,
}
tern.process.run = function(...) table.insert(runs, {...}) end
tern.log.warn = function(...) table.insert(warnings, {...}) end
tern.json = {
	decode = function(text)
		if string.find(text, "testagent", 1, true) then
			return {agents = {custom = {{id = "testagent", command = "test"}}}}
		end
		return {}
	end,
	encode = function(value) return "{}" end,
}
local function settle_next(err)
	local entry = table.remove(pending, 1)
	assert(entry, "no pending awaitable")
	entry.fn(nil, err)
end
local function chmod_calls()
	local count = 0
	for _, call in ipairs(runs) do
		if call[1] and call[1][1] == "chmod" then count += 1 end
	end
	return count
end
`

test('host sync chmods immediately when a shim write returns synchronous nil',()=>run(String.raw`
assert(#writes == 1 and string.find(writes[1], "/shims/testagent", 1, true), "expected one shim write")
assert(chmod_calls() == 1, "expected chmod after synchronous write, got " .. chmod_calls())
assert(#warnings == 0, "expected no warnings")
assert(#pending == 0, "expected no pending awaitables")
`,syncHarness("sync")))

test('host sync defers chmod until a delayed awaitable write settles successfully',()=>run(String.raw`
assert(#writes == 1 and string.find(writes[1], "/shims/testagent", 1, true), "expected one shim write")
assert(chmod_calls() == 0, "chmod must wait for the awaitable")
assert(#pending == 1, "expected one pending awaitable")
settle_next(nil)
assert(chmod_calls() == 1, "expected chmod after successful settlement")
assert(#warnings == 0, "expected no warnings")
`,syncHarness("async")))

test('host sync skips chmod and warns when a delayed awaitable write fails',()=>run(String.raw`
assert(#writes == 1, "expected one shim write")
assert(chmod_calls() == 0, "chmod must wait for the awaitable")
assert(#pending == 1, "expected one pending awaitable")
settle_next("disk full")
assert(chmod_calls() == 0, "chmod must not run after a failed write")
assert(#warnings == 1, "expected one warning, got " .. #warnings)
assert(string.find(tostring(warnings[1][3] or warnings[1][2] or ""), "disk full", 1, true), "warning should carry the error")
`,syncHarness("async")))

test('host sync serializes a disable remove followed by a rapid re-enable write',()=>run(String.raw`
assert(#removes == 1, "expected one remove, got " .. #removes)
assert(string.find(removes[1], "tern-visuals", 1, true), "expected visuals skill remove")
assert(#pending == 1 and pending[1].kind == "remove", "expected one pending remove")
assert(#writes == 0, "no write while disable is still pending")
inherited.TERN_ORCH_VISUALS = nil
settle_next(nil)
local visuals_writes = 0
for _, path in ipairs(writes) do
	if string.find(path, "tern-visuals", 1, true) then visuals_writes += 1 end
end
assert(visuals_writes == 1, "expected one visuals write after re-enable, got " .. visuals_writes)
`,String.raw`
inherited.HOME = "/home/test"
inherited.XDG_CONFIG_HOME = "/home/test/.config"
inherited.TERN_ORCH_VISUALS = "0"
local writes, removes, runs, warnings, pending = {}, {}, {}, {}, {}
local visuals_dst = "---\n  managed-by: tern-orchestration\n---\nold content"
local visuals_src = "---\n  managed-by: tern-orchestration\n---\nnew content"
tern.fs = {
	read = function(path, max)
		if path == "/home/test/.config/tern/settings.json" then return '{"agents":{"custom":[]}}' end
		if string.find(path, "tern-visuals/SKILL.md", 1, true) then
			if string.find(path, "/.agents/", 1, true) then return visuals_dst end
			return visuals_src
		end
		return ""
	end,
	exists = function(path)
		if string.find(path, "/.omp/agent", 1, true) then return false end
		if path == "/home/test/.gemini/config" then return false end
		return true
	end,
	write = function(path, text)
		table.insert(writes, path)
		local awaitable = {kind = "write"}
		function awaitable:next(fn) table.insert(pending, {fn = fn, path = path, kind = "write"}) end
		return awaitable
	end,
	remove = function(path)
		table.insert(removes, path)
		local awaitable = {kind = "remove"}
		function awaitable:next(fn) table.insert(pending, {fn = fn, path = path, kind = "remove"}) end
		return awaitable
	end,
	mkdir = function(path) end,
}
tern.process.run = function(...) table.insert(runs, {...}) end
tern.log.warn = function(...) table.insert(warnings, {...}) end
tern.json = {
	decode = function(text) return {agents = {custom = {}}} end,
	encode = function(value) return "{}" end,
}
local function settle_next(err)
	local entry = table.remove(pending, 1)
	assert(entry, "no pending awaitable")
	entry.fn(nil, err)
end
`))
