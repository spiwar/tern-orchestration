import {createHash} from 'node:crypto'
import {mkdirSync,mkdtempSync,readFileSync,renameSync,rmSync,statSync,writeFileSync} from 'node:fs'
import {homedir,tmpdir} from 'node:os'
import {dirname,isAbsolute,join,posix,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {SourceUnavailable,fetchAutoGraphSources,sourcePaths,type AutoGraphSourceResult} from './autograph-source'

const EXPECTED_FILES = new Set<string>(sourcePaths)
const TABLE_CHART = 'pi-coding-agent/src/session/transcript/table-chart.ts'
const ENTRY_FILE = '__autograph-entry.ts'
const BUNDLE_FILE = join('src','vendor','omp-autograph.js')
const CACHE_FILE = join('.data','autograph-sync.json')
const EXPORT_NAMES = ['chartFence','hasChartTable','lookupTableChart','splitTableCharts'] as const
const SKIPPABLE_SOURCE_CODES = new Set(['offline','timeout','not-found','http'])
const LOGGER_IMPORT = /\bimport\s*\{\s*logger\s*\}\s*from\s*(["'])@oh-my-pi\/pi-utils\1\s*;?/g
const PACKAGE_PREFIXES: readonly (readonly [string,string])[] = [
  ['@oh-my-pi/pi-utils/','pi-utils/src/'],
  ['@oh-my-pi/pi-tui/','pi-tui/src/'],
]
const FPS_TABLE = [
  '| Scene | FPS before | FPS after |',
  '| --- | ---: | ---: |',
  '| Intro | 48 | 96 |',
  '| Courtyard | 52 | 104 |',
  '| Market | 44 | 88 |',
  '| Rooftop | 58 | 116 |',
  '| River | 61 | 122 |',
  '| Finale | 55 | 110 |',
].join('\n')
const TEXT_TABLE = [
  '| Tool | Language |',
  '| --- | --- |',
  '| Alpha | TypeScript |',
  '| Beta | Rust |',
  '| Gamma | Go |',
].join('\n')

export class IncompatibleSource extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IncompatibleSource'
  }
}

export interface BundleMeta {
  version: string
  digest: string
}

export interface OmpBinaryOptions {
  env?: Record<string,string | undefined>
  platform?: NodeJS.Platform
  home?: string
  localAppData?: string
  xdgDataHome?: string
}

export type OmpLocation = {path: string} | {reason: string}

export type SyncStatus = 'current' | 'skipped' | 'unchanged' | 'updated' | 'refused'

export interface SyncResult {
  status: SyncStatus
  message: string
  version?: string
  digest?: string
}

export interface SyncOptions extends OmpBinaryOptions {
  root?: string
  fetchSources?: (version: string) => Promise<AutoGraphSourceResult>
  probeVersion?: (bin: string) => string | null
  compile?: (staged: Map<string,string>, license: string, version: string, digest: string) => Promise<string>
}

interface ChartSegment {
  readonly kind: 'markdown'
  readonly text: string
}

interface ChartSegmentTable {
  readonly kind: 'chart'
  readonly table: unknown
}

interface AutoGraphModule {
  hasChartTable(markdown: string): boolean
  splitTableCharts(markdown: string, streaming: boolean): (ChartSegment | ChartSegmentTable)[]
  lookupTableChart(table: unknown): string | null | Promise<unknown>
  chartFence(svg: string): string
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function readOptional(path: string): string | null {
  try {
    return readFileSync(path,'utf8')
  } catch {
    return null
  }
}

function stagedKeyCandidates(base: string): string[] {
  return base.endsWith('.ts') ? [base] : [`${base}.ts`,`${base}/index.ts`]
}

function resolveStagedKey(fromKey: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null
  const base = posix.normalize(posix.join(posix.dirname(fromKey),spec))
  if (base === '..' || base.startsWith('../') || posix.isAbsolute(base)) return null
  return stagedKeyCandidates(base).find(candidate => EXPECTED_FILES.has(candidate)) ?? null
}

function resolvePackageKey(spec: string): string | null {
  for (const [prefix,target] of PACKAGE_PREFIXES) {
    if (!spec.startsWith(prefix)) continue
    const sub = spec.slice(prefix.length)
    if (!sub || sub.split('/').some(part => part === '' || part === '.' || part === '..')) return null
    return stagedKeyCandidates(target + sub).find(candidate => EXPECTED_FILES.has(candidate)) ?? null
  }
  return null
}

function resolveImport(importerKey: string, spec: string): string {
  if (spec.startsWith('.')) {
    const resolved = resolveStagedKey(importerKey,spec)
    if (!resolved) throw new IncompatibleSource(`import "${spec}" in ${importerKey} does not resolve to a staged source file`)
    return resolved
  }
  if (spec.startsWith('@oh-my-pi/')) {
    const resolved = resolvePackageKey(spec)
    if (resolved) return resolved
    throw new IncompatibleSource(`import "${spec}" in ${importerKey} is not a staged source file`)
  }
  throw new IncompatibleSource(`bundle attempted external import "${spec}"`)
}

function replaceLogger(source: string): string {
  let replacements = 0
  const rewritten = source.replace(LOGGER_IMPORT,() => {
    replacements++
    return 'const logger = console;'
  })
  if (replacements !== 1) throw new IncompatibleSource('table-chart must import logger from @oh-my-pi/pi-utils exactly once')
  return rewritten
}

export function sanitizeSources(sources: AutoGraphSourceResult): Map<string,string> {
  const files = sources?.files
  const license = sources?.license
  if (!(files instanceof Map)) throw new IncompatibleSource('sources.files must be a Map')
  if (typeof license !== 'string' || !license.trim()) throw new IncompatibleSource('upstream license is missing')
  if (!/MIT License/i.test(license) || !license.includes('Permission is hereby granted')) throw new IncompatibleSource('upstream license is not MIT')
  if (license.includes('*/')) throw new IncompatibleSource('upstream license cannot be embedded in a legal header')
  for (const key of files.keys()) if (!EXPECTED_FILES.has(key)) throw new IncompatibleSource(`unexpected source file: ${key}`)
  const staged = new Map<string,string>()
  for (const key of sourcePaths) {
    const source = files.get(key)
    if (typeof source !== 'string') throw new IncompatibleSource(`missing source file: ${key}`)
    staged.set(key,key === TABLE_CHART ? replaceLogger(source) : source)
  }
  return staged
}

export function sourceDigest(files: Map<string,string>, license: string): string {
  const hash = createHash('sha256')
  for (const key of [...files.keys()].sort()) {
    hash.update(key)
    hash.update('\0')
    hash.update(files.get(key)!)
    hash.update('\0')
  }
  hash.update('license')
  hash.update('\0')
  hash.update(license)
  return hash.digest('hex')
}

export function legalHeader(version: string, digest: string, license: string): string {
  const notice = license.trim().split(/\r?\n/).map(line => (line.length ? ` * ${line}` : ' *'))
  return [
    '/*!',
    ' * omp AutoGraph bundle - local table charts',
    ' * Upstream: @oh-my-pi/pi-coding-agent, @oh-my-pi/pi-tui, @oh-my-pi/pi-utils',
    ` * Version: ${version}`,
    ` * Source digest: sha256-${digest}`,
    ' *',
    ...notice,
    ' */',
  ].join('\n')
}

export function parseLegalHeader(code: string): BundleMeta | null {
  const header = /^\/\*![\s\S]*?\*\//.exec(code)?.[0]
  if (!header) return null
  const version = /\bVersion:\s*([0-9A-Za-z._+-]+)/.exec(header)?.[1]
  const digest = /\bSource digest:\s*sha256-([0-9a-f]{64})\b/.exec(header)?.[1]
  return version && digest ? {version,digest} : null
}

export function locateOmpBinary(options: OmpBinaryOptions = {}): OmpLocation {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const home = options.home ?? (platform === 'win32' ? env.USERPROFILE : env.HOME) ?? homedir()
  const override = env.TERN_OMP_BIN?.trim()
  if (override) {
    if (!isAbsolute(override)) return {reason: `TERN_OMP_BIN must be an absolute path: ${override}`}
    return isFile(override) ? {path: override} : {reason: `TERN_OMP_BIN not found: ${override}`}
  }
  const exe = platform === 'win32' ? 'omp.exe' : 'omp'
  const managed = (candidate: string): OmpLocation => {
    if (!isAbsolute(candidate)) return {reason: `Tern-managed omp path must be absolute: ${candidate}`}
    return isFile(candidate) ? {path: candidate} : {reason: `Tern-managed omp not found at ${candidate}`}
  }
  const config = env.TERN_CONFIG_DIR?.trim()
  if (config) {
    if (!isAbsolute(config)) return {reason: `TERN_CONFIG_DIR must be an absolute path: ${config}`}
    return managed(join(config,'omp','bin',exe))
  }
  if (platform === 'win32') {
    const local = options.localAppData ?? env.LOCALAPPDATA ?? join(home,'AppData','Local')
    return managed(join(local,'Tern','omp','bin',exe))
  }
  if (platform === 'darwin') return managed(join(home,'Library','Application Support','Tern','omp','bin',exe))
  const data = options.xdgDataHome ?? env.XDG_DATA_HOME ?? join(home,'.local','share')
  return managed(join(data,'tern','omp','bin',exe))
}

export function parseOmpVersion(output: string): string | null {
  for (const word of output.split(/\s+/)) {
    const match = /^omp\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(word)
    if (match) return match[1]!
  }
  return null
}

export function probeOmpVersion(bin: string): string | null {
  try {
    const run = Bun.spawnSync([bin,'--version'],{stdout: 'pipe',stderr: 'pipe',timeout: 15_000})
    if (run.exitCode !== 0) return null
    return parseOmpVersion(`${run.stdout.toString()}\n${run.stderr.toString()}`)
  } catch {
    return null
  }
}

function readCache(path: string): Record<string,string> {
  try {
    const parsed = JSON.parse(readFileSync(path,'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const entries: Record<string,string> = {}
    for (const [key,value] of Object.entries(parsed as Record<string,unknown>)) {
      if (typeof value === 'string') entries[key] = value
    }
    return entries
  } catch {
    return {}
  }
}

function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path),{recursive: true})
  const temp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    writeFileSync(temp,content)
    renameSync(temp,path)
  } catch (error) {
    try {
      rmSync(temp,{force: true})
    } catch {}
    throw error
  }
}

function writeCache(path: string, digest: string, version: string): void {
  atomicWrite(path,`${JSON.stringify({[digest]: version},null,2)}\n`)
}

function wrapperModule(): string {
  return [
    'import { chartFence, hasChartTable, lookupTableChart, setTableCharts, splitTableCharts } from "./pi-coding-agent/src/session/transcript/table-chart";',
    'setTableCharts("always");',
    'export { chartFence, hasChartTable, lookupTableChart, splitTableCharts };',
  ].join('\n') + '\n'
}

async function bundleStaged(stageDir: string): Promise<string> {
  const entry = resolve(stageDir,ENTRY_FILE)
  const allowed = new Map<string,string>([[entry,ENTRY_FILE]])
  for (const key of sourcePaths) allowed.set(resolve(stageDir,key),key)
  const result = await Bun.build({
    entrypoints: [entry],
    format: 'esm',
    target: 'bun',
    minify: true,
    packages: 'bundle',
    throw: false,
    plugins: [{
      name: 'staged-autograph',
      setup(build) {
        build.onResolve({filter: /.*/},args => {
          if (!args.importer) return
          const importerKey = allowed.get(resolve(args.importer))
          if (!importerKey) throw new IncompatibleSource(`bundle importer is not staged: "${args.importer}"`)
          return {path: resolve(stageDir,resolveImport(importerKey,args.path))}
        })
      },
    }],
  })
  if (!result.success) {
    const detail = result.logs.map(log => log.message).filter(Boolean).join('; ')
    throw new IncompatibleSource(`bundle failed${detail ? `: ${detail}` : ''}`)
  }
  if (result.outputs.length !== 1) throw new IncompatibleSource(`bundle produced ${result.outputs.length} outputs`)
  const code = (await result.outputs[0]!.text()).replace(/^(?:\/\/ @bun[^\r\n]*\r?\n)+/,'')
  const scan = new Bun.Transpiler({loader: 'js'}).scan(code)
  if (scan.imports.length > 0) {
    throw new IncompatibleSource(`bundle imports external modules: ${scan.imports.map(item => item.path).join(', ')}`)
  }
  const exports = [...new Set(scan.exports)].sort()
  if (exports.join(',') !== [...EXPORT_NAMES].sort().join(',')) {
    throw new IncompatibleSource(`bundle exports unexpected names: ${exports.join(', ') || '(none)'}`)
  }
  return code
}

function smokeFailure(message: string): never {
  throw new IncompatibleSource(`candidate smoke test failed: ${message}`)
}

async function smokeTest(stageDir: string, code: string): Promise<void> {
  const candidate = join(stageDir,'candidate.mjs')
  writeFileSync(candidate,code)
  const loaded = await import(pathToFileURL(candidate).href) as Partial<AutoGraphModule> & Record<string,unknown>
  for (const name of EXPORT_NAMES) {
    if (typeof loaded[name] !== 'function') smokeFailure(`missing export ${name}`)
  }
  if ('setTableCharts' in loaded) smokeFailure('mode switch is exposed')
  const api = loaded as unknown as AutoGraphModule
  if (!api.hasChartTable(FPS_TABLE)) smokeFailure('six-row FPS table is not detected')
  if (api.hasChartTable('Plain prose without a table.')) smokeFailure('prose without a table is detected')
  const finished = api.splitTableCharts(`${FPS_TABLE}\n\nAfter the table.`,false)
  const charts = finished.filter((segment): segment is ChartSegmentTable => segment.kind === 'chart')
  if (charts.length !== 1) smokeFailure(`expected one chart segment for the six-row FPS table, got ${charts.length}`)
  const prose = finished.filter((segment): segment is ChartSegment => segment.kind === 'markdown').map(segment => segment.text).join('')
  if (!prose.includes(FPS_TABLE)) smokeFailure('original table Markdown was not preserved')
  const svg = await api.lookupTableChart(charts[0]!.table)
  if (typeof svg !== 'string' || !svg.startsWith('<svg') || !svg.includes('var(--')) smokeFailure('expected themed SVG for the six-row FPS table')
  if (api.chartFence(svg) !== `\`\`\`svg\n${svg}\n\`\`\``) smokeFailure('chart fence does not wrap the SVG')
  const excluded = api.splitTableCharts(`${TEXT_TABLE}\n\nClosing paragraph.`,false)
  if (excluded.some(segment => segment.kind === 'chart')) smokeFailure('non-numeric table was charted')
  const fenced = api.splitTableCharts(`\`\`\`md\n${FPS_TABLE}\n\`\`\`\n\nClosing paragraph.`,false)
  if (fenced.some(segment => segment.kind === 'chart')) smokeFailure('fenced table was charted')
  const streamingTail = api.splitTableCharts(FPS_TABLE,true)
  if (streamingTail.some(segment => segment.kind === 'chart')) smokeFailure('streaming tail table was charted before finishing')
  const streamingDone = api.splitTableCharts(`${FPS_TABLE}\n\nNext paragraph.`,true)
  if (!streamingDone.some(segment => segment.kind === 'chart')) smokeFailure('finished streaming table was not charted')
}

export async function compileCandidate(staged: Map<string,string>, license: string, version: string, digest: string): Promise<string> {
  const stageDir = mkdtempSync(join(tmpdir(),'tern-autograph-'))
  try {
    for (const [key,source] of staged) {
      const target = join(stageDir,key)
      mkdirSync(dirname(target),{recursive: true})
      writeFileSync(target,source)
    }
    writeFileSync(join(stageDir,ENTRY_FILE),wrapperModule())
    const code = await bundleStaged(stageDir)
    await smokeTest(stageDir,code)
    return `${legalHeader(version,digest,license)}\n${code.trim()}\n`
  } finally {
    rmSync(stageDir,{recursive: true,force: true})
  }
}

export async function syncAutoGraph(options: SyncOptions = {}): Promise<SyncResult> {
  const root = options.root ?? resolve(import.meta.dir,'..')
  const bundlePath = join(root,BUNDLE_FILE)
  const cachePath = join(root,CACHE_FILE)
  const existing = readOptional(bundlePath)
  const meta = existing ? parseLegalHeader(existing) : null
  const location = locateOmpBinary(options)
  if ('reason' in location) return {status: 'skipped',message: location.reason}
  let version: string | null
  try {
    version = (options.probeVersion ?? probeOmpVersion)(location.path)
  } catch {
    version = null
  }
  if (!version) return {status: 'skipped',message: `could not read omp/<version> from ${location.path} --version`}
  if (meta?.version === version) return {status: 'current',message: `omp/${version} is current`,version,digest: meta.digest}
  const cache = readCache(cachePath)
  if (meta && cache[meta.digest] === version) {
    return {status: 'current',message: `omp/${version} is current (cached for bundle digest ${meta.digest})`,version,digest: meta.digest}
  }
  let sources: AutoGraphSourceResult
  try {
    sources = await (options.fetchSources ?? fetchAutoGraphSources)(version)
  } catch (error) {
    if (error instanceof SourceUnavailable && SKIPPABLE_SOURCE_CODES.has(error.code)) {
      return {status: 'skipped',message: `source unavailable for omp/${version}: ${error.message}`,version}
    }
    return {status: 'refused',message: `incompatible source for omp/${version}: ${errorMessage(error)}`,version}
  }
  let staged: Map<string,string>
  let digest: string
  try {
    staged = sanitizeSources(sources)
    digest = sourceDigest(sources.files,sources.license)
  } catch (error) {
    return {status: 'refused',message: `incompatible source for omp/${version}: ${errorMessage(error)}`,version}
  }
  if (meta && meta.digest === digest) {
    try {
      writeCache(cachePath,digest,version)
    } catch {}
    return {status: 'unchanged',message: `omp/${version} source matches existing bundle (digest ${digest}); no rewrite`,version,digest}
  }
  let candidate: string
  try {
    candidate = await (options.compile ?? compileCandidate)(staged,sources.license,version,digest)
  } catch (error) {
    return {status: 'refused',message: `candidate refused for omp/${version}: ${errorMessage(error)}`,version,digest}
  }
  try {
    atomicWrite(bundlePath,candidate)
  } catch (error) {
    return {status: 'refused',message: `could not replace bundle for omp/${version}: ${errorMessage(error)}`,version,digest}
  }
  try {
    writeCache(cachePath,digest,version)
  } catch {}
  return {status: 'updated',message: `wrote ${BUNDLE_FILE.replaceAll('\\','/')} for omp/${version} (digest ${digest})`,version,digest}
}

if (import.meta.main) {
  const result = await syncAutoGraph()
  console.log(`sync-autograph: ${result.status}: ${result.message}`)
  if (result.status === 'refused') process.exitCode = 1
}
