import {createHash,timingSafeEqual} from 'node:crypto'

const REGISTRY_ORIGIN = 'https://registry.npmjs.org'
const DEFAULT_TIMEOUT_MS = 30_000
const VERSION_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const INTEGRITY_PATTERN = /^sha512-([A-Za-z0-9+/]+={0,2})$/

interface PackageSpec {
  readonly name: string
  readonly short: string
  readonly files: readonly string[]
}

const PACKAGES: readonly PackageSpec[] = [
  {name: '@oh-my-pi/pi-coding-agent',short: 'pi-coding-agent',files: [
    'src/auto-graph/table-data.ts',
    'src/auto-graph/chart-plan.ts',
    'src/auto-graph/chart-svg.ts',
    'src/session/transcript/table-chart.ts',
  ]},
  {name: '@oh-my-pi/pi-tui',short: 'pi-tui',files: [
    'src/text/markdown/lexer.ts',
    'src/text/markdown/location.ts',
    'src/text/markdown/directives.ts',
  ]},
  {name: '@oh-my-pi/pi-utils',short: 'pi-utils',files: [
    'src/marked.ts',
    'src/marked/core.ts',
    'src/marked/inline-closers.ts',
    'src/marked/inline-text.ts',
    'src/lru.ts',
    'src/ansi-escape.ts',
    'src/math-delimiters.ts',
  ]},
]

export const sourcePaths: readonly string[] = PACKAGES.flatMap(pkg => pkg.files.map(file => `${pkg.short}/${file}`))

export type SourceUnavailableCode =
  | 'offline'
  | 'timeout'
  | 'not-found'
  | 'http'
  | 'invalid-version'
  | 'integrity'
  | 'invalid-metadata'
  | 'archive'
  | 'missing-file'
  | 'invalid-package'
  | 'license'

export class SourceUnavailable extends Error {
  readonly code: SourceUnavailableCode
  readonly status?: number

  constructor(code: SourceUnavailableCode, message: string, options?: {cause?: unknown;status?: number}) {
    super(message, options?.cause === undefined ? undefined : {cause: options.cause})
    this.name = 'SourceUnavailable'
    this.code = code
    if (options?.status !== undefined) this.status = options.status
  }
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export interface AutoGraphSourceOptions {
  fetch?: FetchLike
  timeoutMs?: number
}

export interface AutoGraphSourceResult {
  files: Map<string,string>
  license: string
}

interface RegistryMetadata {
  digest: Buffer
  tarballUrl: string
}

function assertVersion(version: string): void {
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) throw new SourceUnavailable('invalid-version', `Invalid package version: ${String(version)}`)
}

function invalidMetadata(pkg: PackageSpec, version: string, detail: string, cause?: unknown): SourceUnavailable {
  return new SourceUnavailable('invalid-metadata', `Invalid registry metadata for ${pkg.name}@${version}: ${detail}`, cause === undefined ? undefined : {cause})
}

function archiveError(pkg: PackageSpec, version: string, detail: string, cause?: unknown): SourceUnavailable {
  return new SourceUnavailable('archive', `Invalid archive for ${pkg.name}@${version}: ${detail}`, cause === undefined ? undefined : {cause})
}

function decodeIntegrity(pkg: PackageSpec, version: string, integrity: unknown): Buffer {
  if (typeof integrity !== 'string') throw invalidMetadata(pkg, version, 'missing dist.integrity')
  const match = INTEGRITY_PATTERN.exec(integrity)
  if (!match) throw invalidMetadata(pkg, version, 'dist.integrity is not a single SHA512 digest')
  const encoded = match[1]!
  const digest = Buffer.from(encoded, 'base64')
  if (digest.length !== 64 || digest.toString('base64') !== encoded) throw invalidMetadata(pkg, version, 'dist.integrity is not canonical SHA512 base64')
  return digest
}

function validateTarballUrl(pkg: PackageSpec, version: string, value: unknown): string {
  if (typeof value !== 'string') throw invalidMetadata(pkg, version, 'missing dist.tarball')
  let url: URL
  try {
    url = new URL(value)
  } catch (error) {
    throw invalidMetadata(pkg, version, 'dist.tarball is not a URL', error)
  }
  const expectedPath = `/${pkg.name}/-/${pkg.short}-${version}.tgz`
  if (
    url.origin !== REGISTRY_ORIGIN ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== expectedPath ||
    url.search !== '' ||
    url.hash !== ''
  ) throw invalidMetadata(pkg, version, 'dist.tarball does not target the pinned registry archive')
  return url.href
}

function validateMetadata(pkg: PackageSpec, version: string, value: unknown): RegistryMetadata {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalidMetadata(pkg, version, 'response is not an object')
  const metadata = value as Record<string,unknown>
  if (metadata.name !== pkg.name) throw invalidMetadata(pkg, version, 'package name mismatch')
  if (metadata.version !== version) throw invalidMetadata(pkg, version, 'package version mismatch')
  if (metadata.license !== 'MIT') throw invalidMetadata(pkg, version, 'package license is not MIT')
  const dist = metadata.dist
  if (typeof dist !== 'object' || dist === null || Array.isArray(dist)) throw invalidMetadata(pkg, version, 'missing dist')
  const record = dist as Record<string,unknown>
  return {
    digest: decodeIntegrity(pkg, version, record.integrity),
    tarballUrl: validateTarballUrl(pkg, version, record.tarball),
  }
}

function timeoutError(url: string, cause: unknown): SourceUnavailable {
  return new SourceUnavailable('timeout', `Timed out fetching ${url}`, {cause})
}

function offlineError(url: string, cause: unknown): SourceUnavailable {
  return new SourceUnavailable('offline', `Unable to reach ${url}`, {cause})
}

async function fetchResponse(fetchImpl: FetchLike, url: string, accept: string, signal: AbortSignal): Promise<Response> {
  let response: Response
  try {
    response = await fetchImpl(url, {headers: {accept},redirect: 'manual',signal})
  } catch (error) {
    if (signal.aborted) throw timeoutError(url, error)
    throw offlineError(url, error)
  }
  if (!(response instanceof Response)) throw new SourceUnavailable('http', `Invalid response from ${url}`)
  if (response.status === 404) throw new SourceUnavailable('not-found', `Registry returned 404 for ${url}`, {status: 404})
  if (!response.ok) throw new SourceUnavailable('http', `Registry returned ${response.status} for ${url}`, {status: response.status})
  return response
}

async function fetchMetadata(fetchImpl: FetchLike, url: string, timeoutMs: number, pkg: PackageSpec, version: string): Promise<unknown> {
  const signal = AbortSignal.timeout(timeoutMs)
  const response = await fetchResponse(fetchImpl, url, 'application/json', signal)
  try {
    return await response.json()
  } catch (error) {
    if (signal.aborted) throw timeoutError(url, error)
    if (error instanceof SyntaxError) throw invalidMetadata(pkg, version, 'invalid JSON response', error)
    throw offlineError(url, error)
  }
}

async function fetchTarball(fetchImpl: FetchLike, url: string, timeoutMs: number): Promise<Uint8Array> {
  const signal = AbortSignal.timeout(timeoutMs)
  const response = await fetchResponse(fetchImpl, url, 'application/octet-stream', signal)
  try {
    return new Uint8Array(await response.arrayBuffer())
  } catch (error) {
    if (signal.aborted) throw timeoutError(url, error)
    throw offlineError(url, error)
  }
}

function verifyIntegrity(pkg: PackageSpec, version: string, bytes: Uint8Array, expected: Buffer): void {
  const actual = createHash('sha512').update(bytes).digest()
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new SourceUnavailable('integrity', `SHA512 integrity mismatch for ${pkg.name}@${version}`)
}

async function readArchiveEntries(bytes: Uint8Array, pkg: PackageSpec, version: string, paths: readonly string[]): Promise<Map<string,File>> {
  try {
    return await new Bun.Archive(bytes).files(paths)
  } catch (error) {
    throw archiveError(pkg, version, 'tarball could not be read', error)
  }
}

async function readEntry(entries: Map<string,File>, path: string, pkg: PackageSpec, version: string): Promise<string> {
  const relative = path.slice('package/'.length)
  const file = entries.get(path)
  if (!file) throw new SourceUnavailable('missing-file', `Missing ${relative} in ${pkg.name}@${version}`)
  let text: string
  try {
    text = await file.text()
  } catch (error) {
    throw archiveError(pkg, version, `failed to read ${relative}`, error)
  }
  if (text.length === 0) throw new SourceUnavailable('missing-file', `Empty ${relative} in ${pkg.name}@${version}`)
  return text
}

async function validatePackageJson(entries: Map<string,File>, pkg: PackageSpec, version: string): Promise<void> {
  const text = await readEntry(entries, 'package/package.json', pkg, version)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new SourceUnavailable('invalid-package', `Invalid package.json in ${pkg.name}@${version}`, {cause: error})
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new SourceUnavailable('invalid-package', `Invalid package.json in ${pkg.name}@${version}`)
  const manifest = parsed as Record<string,unknown>
  if (manifest.name !== pkg.name) throw new SourceUnavailable('invalid-package', `Package name mismatch in ${pkg.name}@${version}`)
  if (manifest.version !== version) throw new SourceUnavailable('invalid-package', `Package version mismatch in ${pkg.name}@${version}`)
  if (manifest.license !== 'MIT') throw new SourceUnavailable('license', `Package ${pkg.name}@${version} is not MIT licensed`)
}

function assertMitLicense(pkg: PackageSpec, version: string, text: string): void {
  const normalized = text.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n').map(line => line.trim())
  const body = lines.join(' ').replace(/\s+/g, ' ').trim()
  if (
    normalized.includes('*/') ||
    !lines.includes('MIT License') ||
    !lines.some(line => /^Copyright\b\s+\S/.test(line)) ||
    !body.includes('Permission is hereby granted, free of charge, to any person obtaining a copy') ||
    !body.includes('The above copyright notice and this permission notice shall be included')
  ) throw new SourceUnavailable('license', `Unexpected LICENSE for ${pkg.name}@${version}`)
}

async function readLicense(entries: Map<string,File>, pkg: PackageSpec, version: string): Promise<string> {
  const text = await readEntry(entries, 'package/LICENSE', pkg, version)
  assertMitLicense(pkg, version, text)
  return text
}

function mergeLicenses(entries: readonly {name: string;text: string}[]): string {
  const unique = new Map<string,{names: string[];text: string}>()
  for (const {name,text} of entries) {
    const key = text.replace(/\r\n?/g, '\n').trim()
    const existing = unique.get(key)
    if (existing) existing.names.push(name)
    else unique.set(key, {names: [name],text})
  }
  const texts = [...unique.values()]
  if (texts.length === 1) return texts[0]!.text
  return texts.map(({names,text}) => `${names.join(', ')}:\n${text.trimEnd()}`).join('\n\n')
}

export async function fetchAutoGraphSources(version: string, options: AutoGraphSourceOptions = {}): Promise<AutoGraphSourceResult> {
  assertVersion(version)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const fetchImpl: FetchLike = options.fetch ?? ((url, init) => fetch(url, init))
  const files = new Map<string,string>()
  const licenses: {name: string;text: string}[] = []
  for (const pkg of PACKAGES) {
    const metadataUrl = `${REGISTRY_ORIGIN}/${encodeURIComponent(pkg.name)}/${version}`
    const metadata = validateMetadata(pkg, version, await fetchMetadata(fetchImpl, metadataUrl, timeoutMs, pkg, version))
    const tarball = await fetchTarball(fetchImpl, metadata.tarballUrl, timeoutMs)
    verifyIntegrity(pkg, version, tarball, metadata.digest)
    const allowlist = ['package/package.json','package/LICENSE',...pkg.files.map(file => `package/${file}`)]
    const entries = await readArchiveEntries(tarball, pkg, version, allowlist)
    await validatePackageJson(entries, pkg, version)
    licenses.push({name: pkg.name,text: await readLicense(entries, pkg, version)})
    for (const relative of pkg.files) files.set(`${pkg.short}/${relative}`, await readEntry(entries, `package/${relative}`, pkg, version))
  }
  return {files, license: mergeLicenses(licenses)}
}
