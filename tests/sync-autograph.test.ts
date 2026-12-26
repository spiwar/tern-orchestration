import {afterEach,expect,test} from 'bun:test'
import {existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {SourceUnavailable,sourcePaths,type AutoGraphSourceResult} from '../scripts/autograph-source'
import {IncompatibleSource,compileCandidate,legalHeader,locateOmpBinary,parseLegalHeader,parseOmpVersion,sanitizeSources,sourceDigest,syncAutoGraph,type SyncOptions} from '../scripts/sync-autograph'

const dirs: string[] = []
function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0).reverse()) rmSync(dir, {recursive: true, force: true})
})

const LICENSE = [
  'MIT License',
  '',
  'Copyright (c) 2025 Example',
  '',
  'Permission is hereby granted, free of charge, to any person obtaining a copy',
  'of this software and associated documentation files (the "Software"), to deal',
  'in the Software without restriction, including without limitation the rights',
  'to use, copy, modify, merge, publish, distribute, sublicense, and/or sell',
  'copies of the Software, and to permit persons to whom the Software is',
  'furnished to do so, subject to the following conditions:',
  '',
  'The above copyright notice and this permission notice shall be included in all',
  'copies or substantial portions of the Software.',
  '',
  'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
  'IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,',
  'FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE',
  'AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER',
  'LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,',
  'OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE',
  'SOFTWARE.',
].join('\n')

const TABLE_CHART_KEY = 'pi-coding-agent/src/session/transcript/table-chart.ts'
const LEXER_KEY = 'pi-tui/src/text/markdown/lexer.ts'

const TABLE_CHART_SOURCE = [
  'import { logger } from "@oh-my-pi/pi-utils";',
  'import { lexMarkdown } from "@oh-my-pi/pi-tui/text/markdown/lexer";',
  'import { buildChart } from "../../auto-graph/chart-plan";',
  'import { renderChartSvg } from "../../auto-graph/chart-svg";',
  'import { analyzeTable } from "../../auto-graph/table-data";',
  'const CHART_HEADER = "| Scene | FPS before | FPS after |";',
  'function chartable(markdown: string) {',
  '  const start = markdown.indexOf(CHART_HEADER);',
  '  return start >= 0 && markdown.includes("| Finale | 55 | 110 |") && !markdown.slice(0, start).includes("```");',
  '}',
  'export function setTableCharts(_mode: string) { return Boolean(logger); }',
  'export function hasChartTable(markdown: string) { return lexMarkdown(markdown) && chartable(markdown); }',
  'export function splitTableCharts(markdown: string, streaming: boolean) {',
  '  if (!hasChartTable(markdown)) return [{ kind: "markdown", text: markdown }];',
  '  if (streaming && !markdown.includes("\\n\\n")) return [{ kind: "markdown", text: markdown }];',
  '  return [{ kind: "markdown", text: markdown }, { kind: "chart", table: markdown }];',
  '}',
  'export function lookupTableChart(table: unknown) {',
  '  const markdown = typeof table === "string" ? table : "";',
  '  if (!buildChart(markdown).rows) return null;',
  '  return renderChartSvg(markdown).replace("</svg>", ` data-analyzed="${analyzeTable().rows}"></svg>`);',
  '}',
  'export function chartFence(svg: string) { return "```svg\\n" + svg + "\\n```"; }',
].join('\n')

const LEXER_SOURCE = [
  'import { marked } from "@oh-my-pi/pi-utils/marked";',
  'import { LRUCache } from "@oh-my-pi/pi-utils/lru";',
  'import { mathSpanInContext } from "@oh-my-pi/pi-utils/math-delimiters";',
  'import { escapeLength } from "@oh-my-pi/pi-utils/ansi-escape";',
  'import { directiveExtension } from "./directives";',
  'import { locationExtension } from "./location";',
  'const NOTE = "import { z } from \'zod\'";',
  'export function lexMarkdown(text: string) {',
  '  return NOTE.length > 0 && typeof text === "string" && Boolean(marked && LRUCache && mathSpanInContext && escapeLength && directiveExtension && locationExtension);',
  '}',
].join('\n')

const FIXTURE: Record<string, string> = {
  [TABLE_CHART_KEY]: TABLE_CHART_SOURCE,
  [LEXER_KEY]: LEXER_SOURCE,
  'pi-coding-agent/src/auto-graph/table-data.ts': 'export function analyzeTable() { return { rows: 6 } }\n',
  'pi-coding-agent/src/auto-graph/chart-plan.ts': 'import { analyzeTable } from "./table-data";\nexport function buildChart(markdown: string) { return { markdown, rows: analyzeTable().rows } }\n',
  'pi-coding-agent/src/auto-graph/chart-svg.ts': 'import { buildChart } from "./chart-plan";\nimport { analyzeTable } from "./table-data";\nexport function renderChartSvg(markdown: string) { return `<svg data-rows="${buildChart(markdown).rows + analyzeTable().rows}">var(--foreground)</svg>` }\n',
  'pi-tui/src/text/markdown/location.ts': 'import type { TokenizerAndRendererExtension } from "@oh-my-pi/pi-utils/marked";\nexport type Location = TokenizerAndRendererExtension;\nexport const locationExtension = true;\n',
  'pi-tui/src/text/markdown/directives.ts': 'import { marked } from "@oh-my-pi/pi-utils/marked";\nexport const directiveExtension = marked;\n',
  'pi-utils/src/marked.ts': 'export * from "./marked/core";\n',
  'pi-utils/src/marked/core.ts': 'import { escapeLength } from "../ansi-escape";\nimport { inlineText } from "./inline-text";\nexport const marked = { escapeLength, inlineText };\n',
  'pi-utils/src/marked/inline-text.ts': 'import type { Lexer } from "./core";\nexport type TextRun = Lexer;\nexport const inlineText = true;\n',
  'pi-utils/src/lru.ts': 'export class LRUCache {}\n',
  'pi-utils/src/ansi-escape.ts': 'export function escapeLength() { return 0 }\n',
  'pi-utils/src/math-delimiters.ts': 'export function mathSpanInContext() { return true }\n',
}

function sources(overrides: Record<string, string> = {}): AutoGraphSourceResult {
  const files = new Map<string, string>()
  for (const key of sourcePaths) files.set(key, FIXTURE[key] ?? 'export {}\n')
  for (const [key, value] of Object.entries(overrides)) files.set(key, value)
  return {files, license: LICENSE}
}

function bundlePath(root: string) {
  return join(root, 'src', 'vendor', 'omp-autograph.js')
}
function cachePath(root: string) {
  return join(root, '.data', 'autograph-sync.json')
}
function writeBundle(root: string, content: string) {
  const path = bundlePath(root)
  mkdirSync(dirname(path), {recursive: true})
  writeFileSync(path, content)
}
function readCache(root: string) {
  return JSON.parse(readFileSync(cachePath(root), 'utf8')) as Record<string, string>
}
function options(root: string, version: string, extra: Partial<SyncOptions> = {}): SyncOptions {
  const bin = join(root, 'omp')
  writeFileSync(bin, '')
  return {
    root,
    platform: 'linux',
    home: root,
    env: {TERN_OMP_BIN: bin},
    probeVersion: () => version,
    fetchSources: async () => sources(),
    compile: async (staged, license, v, digest) => `${legalHeader(v, digest, license)}\nexport {}\n`,
    ...extra,
  }
}

test('parseOmpVersion reads the omp/<version> token', () => {
  expect(parseOmpVersion('omp/19.8.14\n')).toBe('19.8.14')
  expect(parseOmpVersion('oh-my-pi 1.2.3 omp/19.8.14 linux x64')).toBe('19.8.14')
  expect(parseOmpVersion('omp/19.8.14-beta.1')).toBe('19.8.14-beta.1')
  expect(parseOmpVersion('omp/19.8.14+build.7')).toBeNull()
  expect(parseOmpVersion('omp/19.8')).toBeNull()
  expect(parseOmpVersion('19.8.14')).toBeNull()
  expect(parseOmpVersion('')).toBeNull()
})

test('locateOmpBinary trusts absolute TERN_OMP_BIN and rejects relative overrides', () => {
  const root = tempDir('autograph-omp-')
  const bin = join(root, 'omp')
  writeFileSync(bin, '')
  expect(locateOmpBinary({env: {TERN_OMP_BIN: bin}, platform: 'linux', home: root})).toEqual({path: bin})
  expect(locateOmpBinary({env: {TERN_OMP_BIN: 'omp'}, platform: 'linux', home: root})).toEqual({reason: 'TERN_OMP_BIN must be an absolute path: omp'})
  expect(locateOmpBinary({env: {TERN_OMP_BIN: join(root, 'missing')}, platform: 'linux', home: root})).toEqual({reason: `TERN_OMP_BIN not found: ${join(root, 'missing')}`})
})

test('locateOmpBinary finds Tern-managed omp without consulting PATH', () => {
  const root = tempDir('autograph-tern-')
  const config = join(root, 'config')
  const configOmp = join(config, 'omp', 'bin', 'omp')
  mkdirSync(dirname(configOmp), {recursive: true})
  writeFileSync(configOmp, '')
  expect(locateOmpBinary({env: {TERN_CONFIG_DIR: config}, platform: 'linux', home: root})).toEqual({path: configOmp})

  const local = join(root, 'local')
  const windowsOmp = join(local, 'Tern', 'omp', 'bin', 'omp.exe')
  mkdirSync(dirname(windowsOmp), {recursive: true})
  writeFileSync(windowsOmp, '')
  expect(locateOmpBinary({env: {LOCALAPPDATA: local}, platform: 'win32', home: root})).toEqual({path: windowsOmp})

  const macHome = join(root, 'mac-home')
  const macOmp = join(macHome, 'Library', 'Application Support', 'Tern', 'omp', 'bin', 'omp')
  mkdirSync(dirname(macOmp), {recursive: true})
  writeFileSync(macOmp, '')
  expect(locateOmpBinary({env: {}, platform: 'darwin', home: macHome})).toEqual({path: macOmp})

  const xdg = join(root, 'xdg')
  const linuxOmp = join(xdg, 'tern', 'omp', 'bin', 'omp')
  mkdirSync(dirname(linuxOmp), {recursive: true})
  writeFileSync(linuxOmp, '')
  expect(locateOmpBinary({env: {XDG_DATA_HOME: xdg}, platform: 'linux', home: root})).toEqual({path: linuxOmp})

  const pathDir = join(root, 'path-bin')
  mkdirSync(pathDir, {recursive: true})
  writeFileSync(join(pathDir, 'omp'), '')
  const missing = locateOmpBinary({env: {PATH: pathDir}, platform: 'linux', home: root})
  expect('reason' in missing).toBe(true)
  expect(locateOmpBinary({env: {TERN_CONFIG_DIR: join(root, 'empty')}, platform: 'linux', home: root})).toEqual({
    reason: `Tern-managed omp not found at ${join(root, 'empty', 'omp', 'bin', 'omp')}`,
  })
  expect(locateOmpBinary({env: {TERN_CONFIG_DIR: 'relative-config'}, platform: 'linux', home: root})).toEqual({
    reason: 'TERN_CONFIG_DIR must be an absolute path: relative-config',
  })
  expect(locateOmpBinary({env: {LOCALAPPDATA: 'relative-local'}, platform: 'win32', home: root})).toEqual({
    reason: `Tern-managed omp path must be absolute: ${join('relative-local', 'Tern', 'omp', 'bin', 'omp.exe')}`,
  })
  expect(locateOmpBinary({env: {XDG_DATA_HOME: 'relative-xdg'}, platform: 'linux', home: root})).toEqual({
    reason: `Tern-managed omp path must be absolute: ${join('relative-xdg', 'tern', 'omp', 'bin', 'omp')}`,
  })
})

test('sanitizeSources replaces only the table-chart logger', () => {
  const original = sources()
  const staged = sanitizeSources(original)
  const tableChart = staged.get(TABLE_CHART_KEY)!
  expect(tableChart).toContain('const logger = console;')
  expect(tableChart).not.toContain('import { logger } from "@oh-my-pi/pi-utils"')
  expect(tableChart).toContain('from "@oh-my-pi/pi-tui/text/markdown/lexer"')
  expect(tableChart).toContain('from "../../auto-graph/chart-plan"')
  expect(staged.get(LEXER_KEY)).toContain('from "@oh-my-pi/pi-utils/marked"')
  expect(staged.get('pi-utils/src/marked/core.ts')).toContain('from "../ansi-escape"')
  expect(original.files.get(TABLE_CHART_KEY)).toContain('import { logger } from "@oh-my-pi/pi-utils"')
  expect([...staged.keys()].sort()).toEqual([...sourcePaths].sort())
})

test('sanitizeSources fails closed on missing, unexpected or invalid sources', () => {
  const missing = sources()
  missing.files.delete('pi-utils/src/lru.ts')
  expect(() => sanitizeSources(missing)).toThrow(IncompatibleSource)
  expect(() => sanitizeSources(sources({'pi-coding-agent/src/auto-graph/planner.ts': 'export {}'}))).toThrow(IncompatibleSource)
  expect(() => sanitizeSources({files: sources().files, license: 'Apache License 2.0'})).toThrow(IncompatibleSource)
  expect(() => sanitizeSources({files: sources().files, license: `${LICENSE}\n*/`})).toThrow(IncompatibleSource)
  expect(() => sanitizeSources(sources({[TABLE_CHART_KEY]: 'export const x = 1;\n'}))).toThrow(IncompatibleSource)
  expect(() => sanitizeSources(sources({
    [TABLE_CHART_KEY]: 'import { logger } from "@oh-my-pi/pi-utils";\nimport { logger } from "@oh-my-pi/pi-utils";\nexport const x = logger;\n',
  }))).toThrow(IncompatibleSource)
})

test('compileCandidate resolves staged package and relative imports', async () => {
  const fixture = sources()
  const digest = sourceDigest(fixture.files, fixture.license)
  const code = await compileCandidate(sanitizeSources(fixture), fixture.license, '19.8.14', digest)
  expect(parseLegalHeader(code)).toEqual({version: '19.8.14', digest})
  expect(code).toContain('MIT License')
  expect(code).toContain('Permission is hereby granted')
})

test('compileCandidate rejects unexpected imports', async () => {
  const digest = sourceDigest(sources().files, LICENSE)
  const cases = [
    {key: TABLE_CHART_KEY, source: `${TABLE_CHART_SOURCE}\nimport { prompt } from "@oh-my-pi/pi-utils";\nexport const extra = prompt;\n`, specifier: '@oh-my-pi/pi-utils'},
    {key: LEXER_KEY, source: `${LEXER_SOURCE}\nimport { generate } from "@oh-my-pi/pi-ai";\nexport const extra = generate;\n`, specifier: '@oh-my-pi/pi-ai'},
    {key: LEXER_KEY, source: `${LEXER_SOURCE}\nimport { z } from "zod";\nexport const extra = z;\n`, specifier: 'zod'},
    {key: LEXER_KEY, source: `${LEXER_SOURCE}\nimport { x } from "./missing";\nexport const extra = x;\n`, specifier: './missing'},
    {key: LEXER_KEY, source: `${LEXER_SOURCE}\nimport { x } from "@oh-my-pi/pi-tui/text/markdown/nope";\nexport const extra = x;\n`, specifier: '@oh-my-pi/pi-tui/text/markdown/nope'},
  ]
  for (const {key, source, specifier} of cases) {
    await expect(compileCandidate(sanitizeSources(sources({[key]: source})), LICENSE, '19.8.14', digest)).rejects.toThrow(specifier)
  }
})

test('compileCandidate rejects incompatible AutoGraph APIs', async () => {
  const digest = sourceDigest(sources().files, LICENSE)
  const wrongBehavior = TABLE_CHART_SOURCE.replace('return lexMarkdown(markdown) && chartable(markdown);', 'return false;')
  expect(wrongBehavior).not.toBe(TABLE_CHART_SOURCE)
  await expect(compileCandidate(sanitizeSources(sources({[TABLE_CHART_KEY]: wrongBehavior})), LICENSE, '19.8.14', digest)).rejects.toThrow('candidate smoke test failed')
  const missingExport = TABLE_CHART_SOURCE.replace('export function chartFence', 'function chartFence')
  expect(missingExport).not.toBe(TABLE_CHART_SOURCE)
  await expect(compileCandidate(sanitizeSources(sources({[TABLE_CHART_KEY]: missingExport})), LICENSE, '19.8.14', digest)).rejects.toThrow(IncompatibleSource)
})

test('sourceDigest and legalHeader track source, license, version and digest', () => {
  const base = sources()
  const digest = sourceDigest(base.files, base.license)
  expect(digest).toMatch(/^[0-9a-f]{64}$/)
  expect(sourceDigest(sources().files, LICENSE)).toBe(digest)
  const changedFile = sources({'pi-utils/src/lru.ts': 'export class LRUCache { size = 0 }\n'})
  expect(sourceDigest(changedFile.files, changedFile.license)).not.toBe(digest)
  expect(sourceDigest(base.files, `${LICENSE}\n`)).not.toBe(digest)
  const header = legalHeader('19.8.14', digest, LICENSE)
  expect(header).toContain('Version: 19.8.14')
  expect(header).toContain(`Source digest: sha256-${digest}`)
  expect(header).toContain('MIT License')
  expect(header).toContain('Permission is hereby granted')
  expect(parseLegalHeader(`${header}\nexport {}\n`)).toEqual({version: '19.8.14', digest})
  expect(parseLegalHeader('export {}\n')).toBeNull()
  expect(parseLegalHeader('/*! no metadata */\nexport {}\n')).toBeNull()
})

test('syncAutoGraph skips without a Tern-managed omp and keeps the existing bundle', async () => {
  const root = tempDir('autograph-sync-')
  writeBundle(root, 'keep-me')
  let fetches = 0
  const result = await syncAutoGraph({
    root,
    platform: 'linux',
    home: root,
    env: {},
    fetchSources: async () => {
      fetches++
      return sources()
    },
  })
  expect(result.status).toBe('skipped')
  expect(result.message).toContain('Tern-managed omp not found')
  expect(fetches).toBe(0)
  expect(readFileSync(bundlePath(root), 'utf8')).toBe('keep-me')
})

test('syncAutoGraph skips unreadable omp versions and unavailable sources without failing', async () => {
  const root = tempDir('autograph-sync-')
  const existing = `${legalHeader('19.8.14', 'a'.repeat(64), LICENSE)}\nold\n`
  writeBundle(root, existing)
  const noVersion = await syncAutoGraph(options(root, '19.8.15', {probeVersion: () => null}))
  expect(noVersion.status).toBe('skipped')
  expect(noVersion.message).toContain('--version')
  expect(readFileSync(bundlePath(root), 'utf8')).toBe(existing)

  for (const code of ['offline', 'timeout', 'not-found', 'http'] as const) {
    const result = await syncAutoGraph(options(root, '19.8.15', {
      fetchSources: async () => {
        throw new SourceUnavailable(code, `${code} failure`)
      },
    }))
    expect(result.status).toBe('skipped')
    expect(result.message).toContain(`${code} failure`)
    expect(readFileSync(bundlePath(root), 'utf8')).toBe(existing)
    expect(existsSync(cachePath(root))).toBe(false)
  }
})

test('syncAutoGraph refuses integrity and incompatible sources and keeps the existing bundle', async () => {
  const root = tempDir('autograph-sync-')
  const existing = `${legalHeader('19.8.14', 'a'.repeat(64), LICENSE)}\nold\n`
  writeBundle(root, existing)
  for (const code of ['integrity', 'archive', 'missing-file', 'invalid-package', 'license', 'invalid-version'] as const) {
    const result = await syncAutoGraph(options(root, '19.8.15', {
      fetchSources: async () => {
        throw new SourceUnavailable(code, `${code} failure`)
      },
    }))
    expect(result.status).toBe('refused')
    expect(result.message).toContain(`${code} failure`)
    expect(readFileSync(bundlePath(root), 'utf8')).toBe(existing)
  }
  const unexpected = await syncAutoGraph(options(root, '19.8.15', {
    fetchSources: async () => sources({'pi-coding-agent/src/auto-graph/planner.ts': 'export {}'}),
  }))
  expect(unexpected.status).toBe('refused')
  expect(readFileSync(bundlePath(root), 'utf8')).toBe(existing)
  expect(existsSync(cachePath(root))).toBe(false)
})

test('syncAutoGraph does not download when the installed version is current', async () => {
  const root = tempDir('autograph-sync-')
  const digest = sourceDigest(sources().files, LICENSE)
  const existing = `${legalHeader('19.8.14', digest, LICENSE)}\nexport {}\n`
  writeBundle(root, existing)
  const result = await syncAutoGraph(options(root, '19.8.14', {
    fetchSources: async () => {
      throw new Error('must not fetch')
    },
  }))
  expect(result.status).toBe('current')
  expect(result.version).toBe('19.8.14')
  expect(result.digest).toBe(digest)
  expect(readFileSync(bundlePath(root), 'utf8')).toBe(existing)
})

test('syncAutoGraph treats a cached checked version for the bundle digest as current', async () => {
  const root = tempDir('autograph-sync-')
  const digest = sourceDigest(sources().files, LICENSE)
  const existing = `${legalHeader('19.8.14', digest, LICENSE)}\nexport {}\n`
  writeBundle(root, existing)
  mkdirSync(dirname(cachePath(root)), {recursive: true})
  writeFileSync(cachePath(root), JSON.stringify({[digest]: '19.8.15'}))
  const result = await syncAutoGraph(options(root, '19.8.15', {
    fetchSources: async () => {
      throw new Error('must not fetch')
    },
  }))
  expect(result.status).toBe('current')
  expect(result.version).toBe('19.8.15')
  expect(readFileSync(bundlePath(root), 'utf8')).toBe(existing)
})

test('syncAutoGraph leaves tracked bytes untouched when a newer version has the same source digest', async () => {
  const root = tempDir('autograph-sync-')
  const digest = sourceDigest(sources().files, LICENSE)
  const existing = `${legalHeader('19.8.14', digest, LICENSE)}\nexport {}\n`
  writeBundle(root, existing)
  let compiles = 0
  const first = await syncAutoGraph(options(root, '19.8.15', {
    compile: async () => {
      compiles++
      return 'must not compile'
    },
  }))
  expect(first.status).toBe('unchanged')
  expect(first.version).toBe('19.8.15')
  expect(first.digest).toBe(digest)
  expect(compiles).toBe(0)
  expect(readFileSync(bundlePath(root), 'utf8')).toBe(existing)
  expect(readCache(root)).toEqual({[digest]: '19.8.15'})

  let fetches = 0
  const second = await syncAutoGraph(options(root, '19.8.15', {
    fetchSources: async () => {
      fetches++
      return sources()
    },
  }))
  expect(second.status).toBe('current')
  expect(fetches).toBe(0)
  expect(readFileSync(bundlePath(root), 'utf8')).toBe(existing)
})

test('syncAutoGraph atomically replaces the bundle when a newer version changes the source', async () => {
  const root = tempDir('autograph-sync-')
  const before = sources()
  const oldDigest = sourceDigest(before.files, before.license)
  const existing = `${legalHeader('19.8.14', oldDigest, LICENSE)}\nold\n`
  writeBundle(root, existing)
  const next = sources({'pi-coding-agent/src/auto-graph/table-data.ts': 'export const changed = true\n'})
  const nextDigest = sourceDigest(next.files, next.license)
  expect(nextDigest).not.toBe(oldDigest)
  const seen: {staged?: Map<string, string>; license?: string; version?: string; digest?: string} = {}
  const result = await syncAutoGraph(options(root, '19.8.15', {
    fetchSources: async () => next,
    compile: async (staged, license, version, digest) => {
      seen.staged = staged
      seen.license = license
      seen.version = version
      seen.digest = digest
      return `${legalHeader(version, digest, license)}\nexport const marker = 1;\n`
    },
  }))
  expect(result.status).toBe('updated')
  expect(result.version).toBe('19.8.15')
  expect(result.digest).toBe(nextDigest)
  expect(seen.version).toBe('19.8.15')
  expect(seen.digest).toBe(nextDigest)
  expect(seen.license).toBe(LICENSE)
  expect([...seen.staged!.keys()].sort()).toEqual([...sourcePaths].sort())
  expect(seen.staged!.get(TABLE_CHART_KEY)).toContain('const logger = console;')
  const written = readFileSync(bundlePath(root), 'utf8')
  expect(written).toContain('Version: 19.8.15')
  expect(written).toContain(`Source digest: sha256-${nextDigest}`)
  expect(parseLegalHeader(written)).toEqual({version: '19.8.15', digest: nextDigest})
  expect(readCache(root)).toEqual({[nextDigest]: '19.8.15'})
  expect(readdirSync(dirname(bundlePath(root)))).toEqual(['omp-autograph.js'])
})

test('syncAutoGraph writes a fresh bundle and cache when none exists', async () => {
  const root = tempDir('autograph-sync-')
  const digest = sourceDigest(sources().files, LICENSE)
  const candidate = `${legalHeader('19.8.14', digest, LICENSE)}\nexport const fresh = 1;\n`
  const result = await syncAutoGraph(options(root, '19.8.14', {
    compile: async () => candidate,
  }))
  expect(result.status).toBe('updated')
  expect(readFileSync(bundlePath(root), 'utf8')).toBe(candidate)
  expect(readCache(root)).toEqual({[digest]: '19.8.14'})
})

test('syncAutoGraph refuses a failed candidate and keeps the existing bundle', async () => {
  const root = tempDir('autograph-sync-')
  const oldDigest = sourceDigest(sources().files, LICENSE)
  const existing = `${legalHeader('19.8.14', oldDigest, LICENSE)}\nold\n`
  writeBundle(root, existing)
  const next = sources({'pi-utils/src/lru.ts': 'export class LRUCache { size = 1 }\n'})
  const result = await syncAutoGraph(options(root, '19.8.15', {
    fetchSources: async () => next,
    compile: async () => {
      throw new IncompatibleSource('candidate smoke test failed: expected themed SVG')
    },
  }))
  expect(result.status).toBe('refused')
  expect(result.message).toContain('expected themed SVG')
  expect(readFileSync(bundlePath(root), 'utf8')).toBe(existing)
  expect(existsSync(cachePath(root))).toBe(false)
})
