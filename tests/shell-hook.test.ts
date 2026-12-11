import {expect, test} from 'bun:test'
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {delimiter, dirname, join} from 'node:path'
import {removeFencedBlock, removeShellHook, syncShellHook, upsertFencedBlock} from '../src/shell-hook'

const start = '# >>> tern-orchestration omp >>>'
const end = '# <<< tern-orchestration omp <<<'

function withTempDir(run: (dir: string) => void): void {
 const dir = mkdtempSync(join(tmpdir(), 'orch shell hook '))
 try {
  run(dir)
 } finally {
  rmSync(dir, {recursive: true, force: true})
 }
}

test('updates only the fenced block and preserves surrounding lines', () => {
 const before = 'Write-Output "before"\r\n\r\n'
 const after = 'Write-Output "after"\r\n'
 const original = `${before}${start}\r\nold\r\n${end}\r\n${after}`
 const block = `${start}\nnew\n${end}`
 const updated = upsertFencedBlock(original, block)
 expect(updated).toBe(`${before}${start}\r\nnew\r\n${end}\r\n${after}`)
 expect(upsertFencedBlock(updated, block)).toBe(updated)
 expect(removeFencedBlock(updated)).toBe(`Write-Output "before"\r\n${after}`)

 const unfinished = `${start}\nWrite-Output "keep"\n`
 const appended = upsertFencedBlock(unfinished, block)
 expect(upsertFencedBlock(appended, block)).toBe(appended)
 expect(removeFencedBlock(appended)).toBe(unfinished)
})

test('sync preserves profile bytes and skips unchanged writes', () => {
 withTempDir(dir => {
  const path = join(dir, 'profile.ps1')
  const original = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Write-Output "caf\u00e9"\r\n', 'utf16le')])
  writeFileSync(path, original)
  const opts = {profilePaths: [path, path]}
  syncShellHook(opts)
  const installed = readFileSync(path)
  expect(installed.subarray(0, original.length)).toEqual(original)
  expect(installed.subarray(2).toString('utf16le')).toContain(`\r\n${start}\r\nfunction global:omp`)
  utimesSync(path, 100, 100)
  const timestamp = statSync(path).mtimeMs
  syncShellHook(opts)
  expect(readFileSync(path)).toEqual(installed)
  expect(statSync(path).mtimeMs).toBe(timestamp)
  removeShellHook(opts)
  expect(readFileSync(path)).toEqual(original)
 })
})

test('removes profiles containing only the hook and keeps unrelated content', () => {
 withTempDir(dir => {
  const created = join(dir, 'new', 'profile.ps1')
  const existing = join(dir, 'existing.ps1')
  const whitespace = join(dir, 'whitespace.ps1')
  writeFileSync(existing, 'Write-Output "keep"')
  writeFileSync(whitespace, '\r\n  \r\n')
  const opts = {profilePaths: [created, existing, whitespace]}
  syncShellHook(opts)
  expect(readFileSync(created, 'utf8')).toContain(start)
  removeShellHook(opts)
  removeShellHook(opts)
  expect(existsSync(created)).toBe(false)
  expect(existsSync(whitespace)).toBe(false)
  expect(readFileSync(existing, 'utf8')).toBe('Write-Output "keep"')
 })
})

for (const shell of ['pwsh.exe', 'powershell.exe']) {
 test.skipIf(process.platform !== 'win32')(`${shell} routes plain omp through the Tern shim and preserves direct invocations`, () => {
  withTempDir(dir => {
   const profile = join(dir, 'profile.ps1')
   const cli = join(dir, 'src', 'cli.ts')
   const shim = join(dir, 'shims', 'omp.cmd')
   const ompDir = join(dir, 'Tern', 'omp', 'bin')
   const omp = join(ompDir, 'omp.exe')
   mkdirSync(dirname(cli), {recursive: true})
   mkdirSync(dirname(shim), {recursive: true})
   mkdirSync(ompDir, {recursive: true})
   writeFileSync(cli, `
const args = process.argv.slice(2)
if (args.includes('--omp-forward')) {
 process.exitCode = await Bun.spawn([process.execPath, 'run', process.env.TEST_OMP_REAL_CLI, ...args], {stdout: 'inherit', stderr: 'inherit'}).exited
} else {
 console.log(JSON.stringify({args, encoded: process.env.TERN_ORCH_OMP_ARGS}))
 process.exitCode = 27
}
`)
   copyFileSync(new URL('../shims/omp.cmd', import.meta.url), shim)
   copyFileSync(process.execPath, omp)
   syncShellHook({profilePaths: [profile]})

   const prepend = [ompDir, dirname(shim)].join(delimiter)
   const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => ![
    'path', 'pi_tui_native', 'psmodulepath', 'tern_omp_bin', 'tern_orch_no_wrap_agents', 'tern_orch_omp_args', 'tern_orch_tsp_wrapped', 'tern_pane', 'tern_tsp',
   ].includes(key.toLowerCase())))
   function invoke(command: string, overrides: Record<string, string>) {
    const script = `$ProgressPreference = 'SilentlyContinue'\n. $env:TEST_OMP_PROFILE\n${command}\nif ($env:TERN_ORCH_OMP_ARGS) { exit 98 }\nexit $LASTEXITCODE`
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const result = Bun.spawnSync([shell, '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
     env: {
      ...env, PATH: [prepend, process.env.PATH].join(delimiter), TERN_PATH_PREPEND: prepend,
      TERN_ORCH_CLI: cli, TERN_ORCH_BUN: process.execPath, TEST_OMP_PROFILE: profile, ...overrides,
      TEST_OMP_REAL_CLI: join(import.meta.dir, '..', 'src', 'cli.ts'),
     },
    })
    expect(result.stderr.toString()).toBe('')
    return {exitCode: result.exitCode, output: result.stdout.toString().trim()}
   }

   const interactive = invoke('omp', {TERN_PANE: '123'})
   expect(interactive.exitCode).toBe(27)
   expect(JSON.parse(interactive.output)).toEqual({args: ['tsp-wrap', '--', omp]})
   const plainPrompt = invoke("omp 'prompt with spaces'", {TERN_PANE: '123'})
   expect(plainPrompt.exitCode).toBe(27)
   expect(JSON.parse(plainPrompt.output)).toEqual({args: ['tsp-wrap', '--', omp, 'prompt with spaces']})
   const prompt = invoke(`omp --model 'model with spaces' 'prompt with "a&b"' ''`, {TERN_PANE: '123'})
   expect(prompt.exitCode).toBe(27)
   const forwarded = JSON.parse(prompt.output)
   expect(forwarded.args).toEqual(['tsp-wrap', '--omp-args', '--', omp])
   expect(JSON.parse(forwarded.encoded)).toEqual(['--model', 'model with spaces', 'prompt with "a&b"', ''])

   const print = `omp -p 'JSON.stringify(process.argv.slice(-2))' -- 'prompt with "a&b"' ''`
   const printed = {exitCode: 0, output: JSON.stringify(['prompt with "a&b"', ''])}
   expect(invoke(print, {TERN_PANE: '123'})).toEqual(printed)
   expect(invoke(print, {})).toEqual(printed)

   const version = {exitCode: 0, output: Bun.version}
   expect(invoke('omp --version', {TERN_PANE: '123'})).toEqual(version)
   const poisonShim = {TERN_OMP_BIN: join(dir, 'no such omp.exe')}
   expect(invoke('omp --version', poisonShim)).toEqual(version)
   expect(invoke('omp --version', {...poisonShim, TERN_PANE: '123', TERN_ORCH_TSP_WRAPPED: '1'})).toEqual(version)
   expect(invoke('omp --version', {...poisonShim, TERN_PANE: '123', TERN_TSP: '0'})).toEqual(version)
   expect(invoke('omp --version', {...poisonShim, TERN_PANE: '123', PI_TUI_NATIVE: '0'})).toEqual(version)
  })
 }, 20000)
}
