import {existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {dirname, join, resolve} from 'node:path'
import {randomUUID} from 'node:crypto'
import {spawnSync} from 'node:child_process'

export interface ShellHookOptions {
 profilePaths?: string[]
}

const start = '# >>> tern-orchestration omp >>>'
const end = '# <<< tern-orchestration omp <<<'
const fencedBlock = new RegExp(`^${start}\\r?\\n(?:(?!^${start}\\r?$)[\\s\\S])*?^${end}(?=\\r?$)`, 'm')

const powerShellBlock = String.raw`${start}
function global:omp {
    if ($env:TERN_PANE -and $env:TERN_ORCH_CLI -and $env:TERN_ORCH_TSP_WRAPPED -ne '1' -and $env:TERN_TSP -ne '0' -and $env:PI_TUI_NATIVE -ne '0') {
        $shim = Join-Path (Split-Path (Split-Path $env:TERN_ORCH_CLI -Parent) -Parent) 'shims\omp.cmd'
        if (Test-Path -LiteralPath $shim) {
            if (($args -contains '') -or ($args -match '["&|<>^()%!\r\n]') -or ($args -match '\s.*\\$')) {
                [string[]]$shimArgs = $args -creplace '[^a-zA-Z0-9_=-]', '@' -replace '^$', '@'
                $previous = $env:TERN_ORCH_OMP_ARGS
                try {
                    $env:TERN_ORCH_OMP_ARGS = ConvertTo-Json -InputObject ([string[]]$args) -Compress
                    & $shim @shimArgs
                } finally {
                    $env:TERN_ORCH_OMP_ARGS = $previous
                }
            } else {
                & $shim @args
            }
            return
        }
    }
    $exe = Get-Command omp.exe -CommandType Application -All -ErrorAction Stop | Where-Object { $_.Source -notlike '*\shims\omp*' } | Select-Object -First 1
    if ($PSVersionTable.PSVersion -lt [version]'7.3' -or $PSNativeCommandArgumentPassing -eq 'Legacy') {
        [string[]]$nativeArgs = $args -replace '(\\*)"', '$1$1\"' -replace '^$', '""'
        & $exe.Source @nativeArgs
    } else {
        & $exe.Source @args
    }
}
${end}`

const posixBlock = `${start}
omp() {
    if [ -n "\${TERN_PANE:-}" ] && [ -n "\${TERN_ORCH_CLI:-}" ] && [ "\${TERN_ORCH_TSP_WRAPPED:-}" != "1" ] && [ "\${TERN_TSP:-}" != "0" ] && [ "\${PI_TUI_NATIVE:-}" != "0" ]; then
        local _tern_orch_shim="$(dirname "$(dirname "$TERN_ORCH_CLI")")/shims/omp"
        if [ -x "$_tern_orch_shim" ]; then
            "$_tern_orch_shim" "$@"
            return $?
        fi
    fi
    command omp "$@"
}
${end}`

export function upsertFencedBlock(existing: string, block: string): string {
 const newline = existing.match(/\r?\n/)?.[0] ?? (block === powerShellBlock && process.platform === 'win32' ? '\r\n' : '\n')
 const formatted = block.replace(/\r?\n/g, newline)
 if (fencedBlock.test(existing)) return existing.replace(fencedBlock, () => formatted)
 if (!existing) return formatted + newline
 if (existing.endsWith('\n')) return existing + newline + formatted + newline
 return existing + newline + newline + formatted
}

export function removeFencedBlock(existing: string): string {
 const match = fencedBlock.exec(existing)
 if (!match) return existing
 const before = existing.slice(0, match.index)
 const after = existing.slice(match.index + match[0].length)
 const separator = after ? /(?<=\n)[\t ]*\r?\n$/ : /\r?\n[\t ]*\r?\n$/
 return before.replace(separator, '') + after.replace(/^\r?\n/, '')
}

const windowsPowerShellProbe = String.raw`
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::WriteLine($PROFILE.CurrentUserCurrentHost)
[Console]::WriteLine([Environment]::GetFolderPath('MyDocuments'))
try {
    $policy = Get-ExecutionPolicy -ErrorAction Stop
} catch {
    if ($PSVersionTable.PSEdition -ne 'Core') {
        $policyKey = 'SOFTWARE\Policies\Microsoft\Windows\PowerShell'
        $shellKey = 'SOFTWARE\Microsoft\PowerShell\1\ShellIds\Microsoft.PowerShell'
        foreach ($hive in @([Microsoft.Win32.Registry]::LocalMachine, [Microsoft.Win32.Registry]::CurrentUser)) {
            $key = $hive.OpenSubKey($policyKey)
            if ($key -and $null -ne $key.GetValue('EnableScripts')) {
                if ($key.GetValue('EnableScripts') -eq 0) { $policy = 'Restricted' }
                else { $policy = $key.GetValue('ExecutionPolicy', 'Restricted') }
                break
            }
        }
        if (!$policy) { $policy = $env:PSExecutionPolicyPreference }
        if (!$policy) {
            foreach ($hive in @([Microsoft.Win32.Registry]::CurrentUser, [Microsoft.Win32.Registry]::LocalMachine)) {
                $key = $hive.OpenSubKey($shellKey)
                if ($key) { $policy = $key.GetValue('ExecutionPolicy') }
                if ($policy -and $policy -ne 'Undefined') { break }
            }
        }
    }
}
[Console]::WriteLine([string]$policy)
`

function windowsProfiles(): {path: string; canWrite: boolean}[] {
 const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'))
 const shells = [
  {command: 'pwsh.exe', folder: 'PowerShell'},
  {command: 'powershell.exe', folder: 'WindowsPowerShell'},
 ]
 const profiles = shells.map(({command, folder}) => {
  const result = spawnSync(command, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', windowsPowerShellProbe], {
   env, encoding: 'utf8', timeout: 5000, windowsHide: true,
  })
  const [path, documents, policy] = result.stdout?.split(/\r?\n/) ?? []
  return {path, documents, policy, folder}
 })
 const documents = profiles.find(profile => profile.documents)?.documents ??
  [process.env.OneDrive, process.env.OneDriveConsumer, process.env.OneDriveCommercial, join(homedir(), 'OneDrive')]
   .filter((path): path is string => !!path)
   .map(path => join(path, 'Documents'))
   .find(path => existsSync(path)) ?? join(homedir(), 'Documents')
 return profiles.map(profile => ({
  path: profile.path || join(documents, profile.folder, 'Microsoft.PowerShell_profile.ps1'),
  canWrite: /^(Bypass|RemoteSigned|Unrestricted)$/i.test(profile.policy ?? ''),
 }))
}

function updateProfiles(opts: ShellHookOptions, remove: boolean): void {
 const windows = process.platform === 'win32'
 const paths = opts.profilePaths ?? (windows
  ? windowsProfiles().filter(profile => remove || profile.canWrite).map(profile => profile.path)
  : ['.zshrc', '.bashrc'].map(name => join(homedir(), name)).filter(path => existsSync(path)))
 const seen = new Set<string>()
 for (const path of paths.map(path => resolve(path))) {
  const exists = existsSync(path)
  if (remove && !exists) continue
  const target = exists ? realpathSync(path) : path
  const key = windows ? target.toLowerCase() : target
  if (seen.has(key)) continue
  seen.add(key)
  const block = windows || /\.ps1$/i.test(path) ? powerShellBlock : posixBlock
  const bytes = exists ? readFileSync(target) : Buffer.alloc(0)
  const utf16le = bytes[0] === 0xff && bytes[1] === 0xfe
  const utf16be = bytes[0] === 0xfe && bytes[1] === 0xff
  const bomLength = utf16le || utf16be ? 2 : bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? 3 : 0
  const bom = bytes.subarray(0, bomLength)
  const content = bytes.subarray(bomLength)
  const encoding = utf16le || utf16be ? 'utf16le' : 'latin1'
  const existing = (utf16be ? Buffer.from(content).swap16() : content).toString(encoding)
  const updated = remove ? removeFencedBlock(existing) : upsertFencedBlock(existing, block)
  if (updated === existing) continue
  if (remove && !updated.trim()) {
   rmSync(target, {force: true})
   continue
  }
  const encoded = Buffer.from(updated, encoding)
  mkdirSync(dirname(target), {recursive: true})
  const temporary = `${target}.${randomUUID()}.tmp`
  try {
   writeFileSync(temporary, Buffer.concat([bom, utf16be ? encoded.swap16() : encoded]), {
    mode: exists ? statSync(target).mode : undefined,
   })
   renameSync(temporary, target)
  } finally {
   rmSync(temporary, {force: true})
  }
 }
}

export function syncShellHook(opts: ShellHookOptions = {}): void {
 updateProfiles(opts, false)
}

export function removeShellHook(opts: ShellHookOptions = {}): void {
 updateProfiles(opts, true)
}
