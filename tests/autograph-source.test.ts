import {expect, test} from 'bun:test'
import {createHash} from 'node:crypto'
import {fetchAutoGraphSources, sourcePaths, SourceUnavailable, type FetchLike, type SourceUnavailableCode} from '../scripts/autograph-source'

const VERSION = '19.8.14'
const REGISTRY = 'https://registry.npmjs.org'

const PACKAGE_NAMES = [
 ['@oh-my-pi/pi-coding-agent', 'pi-coding-agent'],
 ['@oh-my-pi/pi-tui', 'pi-tui'],
 ['@oh-my-pi/pi-utils', 'pi-utils'],
] as const
type Short = (typeof PACKAGE_NAMES)[number][1]
type PackageSpec = {name: string; short: Short; files: readonly string[]}

const PACKAGES: readonly PackageSpec[] = PACKAGE_NAMES.map(([name, short]) => ({
 name,
 short,
 files: sourcePaths.filter(path => path.startsWith(`${short}/`)).map(path => path.slice(short.length + 1)),
}))

const NOTICES_FULL = [
 'Copyright (c) 2025 Mario Zechner',
 'Copyright (c) 2025-2026 Can Bölük',
 'Copyright (c) 2026 Stencil Labs, Inc.',
]
const NOTICES_UTILS = [
 'Copyright (c) 2025-2026 Can Bölük',
 'Copyright (c) 2026 Stencil Labs, Inc.',
]
const MIT_LIABILITY = 'IN NO EVENT SHALL THE\nAUTHORS OR COPYRIGHT HOLDERS BE LIABLE'

function mitLicense(notices: readonly string[]): string {
 return `MIT License

${notices.join('\n')}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`
}

const MIT_FULL = mitLicense(NOTICES_FULL)
const MIT_UTILS = mitLicense(NOTICES_UTILS)
const textEncoder = new TextEncoder()

function sourceText(short: Short, relative: string): string {
 return `export const source = ${JSON.stringify(`${short}/${relative}`)}\n`
}

function sha512Integrity(bytes: Uint8Array): string {
 return `sha512-${createHash('sha512').update(bytes).digest('base64')}`
}

type PackageFilesOptions = {
 license?: string
 packageJson?: Record<string, unknown>
 packageJsonText?: string
 omit?: readonly string[]
 sources?: Record<string, string>
}

type PackageOverride = PackageFilesOptions & {
 tarball?: Uint8Array
 metadata?: Record<string, unknown>
 dist?: Record<string, unknown>
 metadataStatus?: number
 metadataBody?: string
 tarballStatus?: number
 tarballBody?: Uint8Array
}

function packageFiles(pkg: PackageSpec, options: PackageFilesOptions = {}): Record<string, string> {
 const omit = new Set(options.omit ?? [])
 const files: Record<string, string> = {}
 if (!omit.has('package.json')) {
  files['package/package.json'] = options.packageJsonText ?? JSON.stringify(
   options.packageJson ?? {name: pkg.name, version: VERSION, license: 'MIT'},
  )
 }
 if (!omit.has('LICENSE')) files['package/LICENSE'] = options.license ?? MIT_FULL
 for (const relative of pkg.files) {
  if (!omit.has(relative)) files[`package/${relative}`] = options.sources?.[relative] ?? sourceText(pkg.short, relative)
 }
 return files
}

async function buildPackageTarball(pkg: PackageSpec, options: PackageFilesOptions = {}): Promise<Uint8Array> {
 return await new Bun.Archive(packageFiles(pkg, options), {compress: 'gzip'}).bytes()
}

function packageUrls(pkg: PackageSpec): {metadata: string; tarball: string} {
 return {
  metadata: `${REGISTRY}/${encodeURIComponent(pkg.name)}/${VERSION}`,
  tarball: `${REGISTRY}/${pkg.name}/-/${pkg.short}-${VERSION}.tgz`,
 }
}

function makeMetadata(
 pkg: PackageSpec,
 tarball: Uint8Array,
 overrides: {metadata?: Record<string, unknown>; dist?: Record<string, unknown>} = {},
): Record<string, unknown> {
 const dist = {
  integrity: sha512Integrity(tarball),
  tarball: packageUrls(pkg).tarball,
  ...overrides.dist,
 }
 const metadata: Record<string, unknown> = overrides.metadata ?? {}
 return {
  name: pkg.name,
  version: VERSION,
  license: 'MIT',
  ...metadata,
  dist: Object.hasOwn(metadata, 'dist') ? metadata.dist : dist,
 }
}

async function createRegistry(overrides: Partial<Record<Short, PackageOverride>> = {}) {
 const calls: {url: string; init?: RequestInit}[] = []
 const routes = new Map<string, () => Promise<Response> | Response>()
 for (const pkg of PACKAGES) {
  const override: PackageOverride = overrides[pkg.short] ?? {}
  const tarball = override.tarball ?? await buildPackageTarball(pkg, override)
  const metadata = makeMetadata(pkg, tarball, {metadata: override.metadata, dist: override.dist})
  const urls = packageUrls(pkg)
  routes.set(urls.metadata, () => {
   if (override.metadataStatus !== undefined) {
    return new Response(override.metadataBody ?? 'registry error', {status: override.metadataStatus})
   }
   return new Response(override.metadataBody ?? JSON.stringify(metadata), {
    status: 200,
    headers: {'content-type': 'application/json'},
   })
  })
  routes.set(urls.tarball, () => {
   if (override.tarballStatus !== undefined) {
    return new Response((override.tarballBody ?? new Uint8Array()) as Uint8Array<ArrayBuffer>, {status: override.tarballStatus})
   }
   return new Response((override.tarballBody ?? tarball) as Uint8Array<ArrayBuffer>, {status: 200})
  })
 }
 const fetchImpl: FetchLike = async (url, init) => {
  calls.push({url, init})
  const route = routes.get(url)
  if (!route) return new Response(`unexpected url ${url}`, {status: 500})
  return await route()
 }
 return {fetchImpl, calls}
}

async function expectSourceUnavailable(promise: Promise<unknown>, code: SourceUnavailableCode): Promise<SourceUnavailable> {
 const error = await promise.then(() => undefined, (reason: unknown) => reason)
 expect(error).toBeInstanceOf(SourceUnavailable)
 expect((error as SourceUnavailable).code).toBe(code)
 return error as SourceUnavailable
}

test('lists the pinned key source paths', () => {
 expect(sourcePaths).toHaveLength(14)
 for (const path of [
  'pi-coding-agent/src/auto-graph/table-data.ts',
  'pi-coding-agent/src/auto-graph/chart-plan.ts',
  'pi-coding-agent/src/auto-graph/chart-svg.ts',
  'pi-coding-agent/src/session/transcript/table-chart.ts',
  'pi-tui/src/text/markdown/lexer.ts',
  'pi-utils/src/marked.ts',
  'pi-utils/src/lru.ts',
 ]) expect(sourcePaths).toContain(path)
})

test('fetches pinned sources from three registry tarballs', async () => {
 const registry = await createRegistry()
 const result = await fetchAutoGraphSources(VERSION, {fetch: registry.fetchImpl})
 expect([...result.files.keys()]).toEqual([...sourcePaths])
 expect(result.files.size).toBe(14)
 for (const pkg of PACKAGES) {
  for (const relative of pkg.files) {
   expect(result.files.get(`${pkg.short}/${relative}`)).toBe(sourceText(pkg.short, relative))
  }
 }
 expect(result.license).toContain('MIT License')
 expect(result.license).toContain(MIT_LIABILITY)
 for (const notice of NOTICES_FULL) expect(result.license).toContain(notice)
 expect([...result.files.keys()].every(key => !key.startsWith('package/'))).toBe(true)
 expect(registry.calls.map(call => call.url)).toEqual(PACKAGES.flatMap(pkg => [packageUrls(pkg).metadata, packageUrls(pkg).tarball]))
 expect(registry.calls.every(call => call.url.startsWith(`${REGISTRY}/`))).toBe(true)
 expect(registry.calls.every(call => call.init?.redirect === 'manual')).toBe(true)
})

test('preserves distinct upstream license notices and full MIT text', async () => {
 const subset = await createRegistry({'pi-utils': {license: MIT_UTILS}})
 const subsetResult = await fetchAutoGraphSources(VERSION, {fetch: subset.fetchImpl})
 expect(subsetResult.license).toContain(MIT_FULL.trim())
 expect(subsetResult.license).toContain(MIT_UTILS.trim())
 expect(subsetResult.license).toContain(MIT_LIABILITY)
 for (const notice of NOTICES_FULL) expect(subsetResult.license).toContain(notice)

 const extraNotice = 'Copyright (c) 2024 Example Author'
 const extraLicense = mitLicense([...NOTICES_UTILS, extraNotice])
 const distinct = await createRegistry({'pi-utils': {license: extraLicense}})
 const distinctResult = await fetchAutoGraphSources(VERSION, {fetch: distinct.fetchImpl})
 expect(distinctResult.license).toContain(MIT_FULL.trim())
 expect(distinctResult.license).toContain(extraLicense.trim())
 expect(distinctResult.license).toContain(MIT_LIABILITY)
 for (const notice of [...NOTICES_FULL, extraNotice]) expect(distinctResult.license).toContain(notice)

 const customLicense = `MIT License
Copyright (c) 2026 Example Author

Permission is hereby granted, free of charge, to any person obtaining a copy of this software.
The above copyright notice and this permission notice shall be included in all copies.`
 const custom = await createRegistry({'pi-utils': {license: customLicense}})
 const customResult = await fetchAutoGraphSources(VERSION, {fetch: custom.fetchImpl})
 expect(customResult.license).toContain(customLicense)
})

test('rejects invalid versions before touching the network', async () => {
 let calls = 0
 const fetchImpl: FetchLike = async () => {
  calls++
  return new Response('{}', {status: 200})
 }
 for (const version of ['', 'latest', '19.8', 'v19.8.14', '19.8.14/../../evil', '19.8.14 ', '01.8.14', '19.8.14?x=1', '19.8.14+meta']) {
  await expectSourceUnavailable(fetchAutoGraphSources(version, {fetch: fetchImpl}), 'invalid-version')
 }
 expect(calls).toBe(0)
})

test('distinguishes not-found, offline, timeout, and unexpected registry responses', async () => {
 const notFoundMetadata = await expectSourceUnavailable(
  fetchAutoGraphSources(VERSION, {fetch: (await createRegistry({'pi-coding-agent': {metadataStatus: 404}})).fetchImpl}),
  'not-found',
 )
 expect(notFoundMetadata.status).toBe(404)
 const notFoundTarball = await expectSourceUnavailable(
  fetchAutoGraphSources(VERSION, {fetch: (await createRegistry({'pi-coding-agent': {tarballStatus: 404}})).fetchImpl}),
  'not-found',
 )
 expect(notFoundTarball.status).toBe(404)
 const serverError = await expectSourceUnavailable(
  fetchAutoGraphSources(VERSION, {fetch: (await createRegistry({'pi-coding-agent': {metadataStatus: 500}})).fetchImpl}),
  'http',
 )
 expect(serverError.status).toBe(500)
 const redirect = await expectSourceUnavailable(
  fetchAutoGraphSources(VERSION, {fetch: (await createRegistry({'pi-coding-agent': {metadataStatus: 302}})).fetchImpl}),
  'http',
 )
 expect(redirect.status).toBe(302)
 const offline = await expectSourceUnavailable(
  fetchAutoGraphSources(VERSION, {fetch: async () => {
   throw new TypeError('fetch failed')
  }}),
  'offline',
 )
 expect(offline.cause).toBeInstanceOf(TypeError)
 let aborted = false
 const timeout = await expectSourceUnavailable(
  fetchAutoGraphSources(VERSION, {timeoutMs: 15, fetch: (_url, init) => {
   const {promise, reject} = Promise.withResolvers<Response>()
   const signal = init?.signal
   if (!signal) {
    reject(new Error('missing abort signal'))
    return promise
   }
   signal.addEventListener('abort', () => {
    aborted = true
    reject(signal.reason ?? new Error('aborted'))
   }, {once: true})
   return promise
  }}),
  'timeout',
 )
 expect(timeout.code).toBe('timeout')
 expect(aborted).toBe(true)
})

test('fails closed on invalid or mismatched registry metadata', async () => {
 const cases: {name: string; override: PackageOverride; code: SourceUnavailableCode}[] = [
  {name: 'wrong package name', override: {metadata: {name: '@oh-my-pi/other'}}, code: 'invalid-metadata'},
  {name: 'wrong version', override: {metadata: {version: '19.8.15'}}, code: 'invalid-metadata'},
  {name: 'non-MIT registry license', override: {metadata: {license: 'Apache-2.0'}}, code: 'invalid-metadata'},
  {name: 'missing dist', override: {metadata: {dist: null}}, code: 'invalid-metadata'},
  {name: 'missing integrity', override: {dist: {integrity: undefined}}, code: 'invalid-metadata'},
  {name: 'non-sha512 integrity', override: {dist: {integrity: 'sha256-AAAA'}}, code: 'invalid-metadata'},
  {name: 'malformed integrity', override: {dist: {integrity: 'sha512-not-base64!!'}}, code: 'invalid-metadata'},
  {name: 'foreign tarball host', override: {dist: {tarball: `https://evil.example/pi-coding-agent-${VERSION}.tgz`}}, code: 'invalid-metadata'},
  {name: 'insecure tarball URL', override: {dist: {tarball: `http://registry.npmjs.org/@oh-my-pi/pi-coding-agent/-/pi-coding-agent-${VERSION}.tgz`}}, code: 'invalid-metadata'},
  {name: 'wrong tarball path', override: {dist: {tarball: `${REGISTRY}/@oh-my-pi/pi-coding-agent/-/pi-coding-agent-19.8.13.tgz`}}, code: 'invalid-metadata'},
  {name: 'invalid JSON', override: {metadataBody: 'not json'}, code: 'invalid-metadata'},
 ]
 for (const item of cases) {
  const registry = await createRegistry({'pi-coding-agent': item.override})
  await expectSourceUnavailable(fetchAutoGraphSources(VERSION, {fetch: registry.fetchImpl}), item.code)
  expect(registry.calls).toHaveLength(1)
 }
})

test('verifies sha512 integrity before reading the archive', async () => {
 const wrongIntegrity = `sha512-${createHash('sha512').update('wrong bytes').digest('base64')}`
 const mismatch = await createRegistry({'pi-coding-agent': {dist: {integrity: wrongIntegrity}}})
 await expectSourceUnavailable(fetchAutoGraphSources(VERSION, {fetch: mismatch.fetchImpl}), 'integrity')
 const garbage = textEncoder.encode('not a tarball')
 const garbageRegistry = await createRegistry({'pi-coding-agent': {tarballBody: garbage}})
 await expectSourceUnavailable(fetchAutoGraphSources(VERSION, {fetch: garbageRegistry.fetchImpl}), 'integrity')
})

test('fails closed on malformed tarballs', async () => {
 const garbage = textEncoder.encode('not a tarball')
 const registry = await createRegistry({'pi-coding-agent': {tarball: garbage}})
 await expectSourceUnavailable(fetchAutoGraphSources(VERSION, {fetch: registry.fetchImpl}), 'archive')
})

test('fails closed on missing, invalid, or mismatched archive contents', async () => {
 const cases: {name: string; override: PackageOverride; code: SourceUnavailableCode}[] = [
  {name: 'missing source file', override: {omit: ['src/auto-graph/table-data.ts']}, code: 'missing-file'},
  {name: 'empty source file', override: {sources: {'src/auto-graph/table-data.ts': ''}}, code: 'missing-file'},
  {name: 'missing package.json', override: {omit: ['package.json']}, code: 'missing-file'},
  {name: 'missing LICENSE', override: {omit: ['LICENSE']}, code: 'missing-file'},
  {name: 'invalid package.json', override: {packageJsonText: '{'}, code: 'invalid-package'},
  {name: 'wrong package name', override: {packageJson: {name: '@oh-my-pi/other', version: VERSION, license: 'MIT'}}, code: 'invalid-package'},
  {name: 'wrong package version', override: {packageJson: {name: '@oh-my-pi/pi-coding-agent', version: '19.8.15', license: 'MIT'}}, code: 'invalid-package'},
  {name: 'non-MIT package license', override: {packageJson: {name: '@oh-my-pi/pi-coding-agent', version: VERSION, license: 'Apache-2.0'}}, code: 'license'},
  {name: 'non-MIT LICENSE file', override: {license: 'Apache License 2.0'}, code: 'license'},
  {name: 'LICENSE without title', override: {license: MIT_FULL.replace('MIT License\n\n', '')}, code: 'license'},
  {name: 'LICENSE without copyright notice', override: {license: mitLicense([])}, code: 'license'},
  {name: 'LICENSE without permission notice', override: {license: 'MIT License\nCopyright (c) 2026 Example Author\n'}, code: 'license'},
  {name: 'LICENSE with comment terminator', override: {license: `${MIT_FULL}*/\n`}, code: 'license'},
 ]
 for (const item of cases) {
  const registry = await createRegistry({'pi-coding-agent': item.override})
  await expectSourceUnavailable(fetchAutoGraphSources(VERSION, {fetch: registry.fetchImpl}), item.code)
 }
})
