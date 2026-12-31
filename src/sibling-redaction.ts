const MASK = '[redacted]'

export function redact(text: string): string {
 if (typeof text !== 'string' || !text) return typeof text === 'string' ? text : ''
 let s = text
 s = s.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, MASK)
 s = s.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@]+)@/gi, (_m, scheme: string) => `${scheme}${MASK}@`)
 s = s.replace(/\b(?:Authorization|Proxy-Authorization)\s*:\s*(?:(?:Bearer|Basic|Token|Digest|Negotiate)\s+)?[^\s"',;&]+/gi, (m) => {
  const name = /^\s*([^:]+?)\s*:/.exec(m)?.[1] ?? 'Authorization'
  return `${name}: ${MASK}`
 })
 s = s.replace(/\b(?:Cookie|Set-Cookie)\s*:\s*[^\r\n]+/gi, (m) => `${/^\s*([^:]+?)\s*:/.exec(m)?.[1] ?? 'Cookie'}: ${MASK}`)
 s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, MASK)
 s = s.replace(/\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{4,})/gi, (m, scheme: string, token: string) => {
  if (/^(?:auth(?:entication|orization)?|token|scheme|credentials?|header|flow|mode|support|required|access)$/i.test(token)) return m
  return `${scheme} ${MASK}`
 })
 const known = [
  /\bsk-(?:proj-|ant-|svcacct-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[A-Z0-9]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bhf_[A-Za-z0-9]{20,}\b/g,
  /\bnpm_[A-Za-z0-9]{20,}\b/g,
  /\bpypi-[A-Za-z0-9_-]{20,}\b/g,
  /\bSG\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bdop_v1_[a-f0-9]{32,}\b/gi,
 ]
 for (const pattern of known) s = s.replace(pattern, MASK)
 s = s.replace(/(["']?)([A-Za-z0-9_.-]{1,120})\1(\s*[:=]\s*)(?!=>|==)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|(\$\([^)\r\n]*\)|`[^`\r\n]*`|[^\s,;&|"'`]+))/g,
  (m, q: string, key: string, sep: string, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
   if (!isSecretKey(key)) return m
   if (dq !== undefined) return !dq || dq === MASK ? m : `${q}${key}${q}${sep}"${MASK}"`
   if (sq !== undefined) return !sq || sq === MASK ? m : `${q}${key}${q}${sep}'${MASK}'`
   if (!bare || bare === MASK) return m
   return `${q}${key}${q}${sep}${MASK}`
  })
 s = s.replace(/(^|[\s(])(--?(?:password|passwd|passphrase|secret|token|api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|client[-_]?secret|private[-_]?key|credential|credentials|authorization|cookie)\b)(\s+)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s,;&|]+))/gi,
  (m, lead: string, flag: string, sp: string, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
   const val = dq ?? sq ?? bare ?? ''
   if (!val || val === MASK) return m
   if (dq !== undefined) return `${lead}${flag}${sp}"${MASK}"`
   if (sq !== undefined) return `${lead}${flag}${sp}'${MASK}'`
   return `${lead}${flag}${sp}${MASK}`
  })
 s = s.replace(/(\s(?:-u|--user|--proxy-user)(?:\s+|=))(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s,;&|]+))/gi,
  (m, prefix: string, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
   const val = dq ?? sq ?? bare ?? ''
   if (!val.includes(':') || val === MASK) return m
   if (dq !== undefined) return `${prefix}"${MASK}"`
   if (sq !== undefined) return `${prefix}'${MASK}'`
   return `${prefix}${MASK}`
  })
 s = s.replace(/([?&](?:key|sig|signature|token|secret|password|auth|code|api_key|apikey|access_token|refresh_token)=)[^&\s#"'`]+/gi, `$1${MASK}`)
 return s
}

function isSecretKey(raw: string): boolean {
 const name = raw.replace(/^-+/, '')
 if (!name) return false
 const normalized = name.replace(/[.-]/g, '_').toLowerCase()
 if (/(?:^|_)(?:token|tokens)_(?:count|budget|limit|usage|rate|price|cost|size|length)$/.test(normalized)) return false
 if (/^(?:max|min|input|output|prompt|completion|total|num|token)_?tokens?$/.test(normalized)) return false
 if (/Token(?:s)?(?:Count|Budget|Limit|Usage|Rate|Price|Cost|Size|Length)$/.test(name)) return false
 if (/^(?:max|min|input|output|prompt|completion|total|num)Tokens?$/.test(name)) return false
 if (name === 'PWD' || name === 'OLDPWD') return false
 if (/(?:^|_)(?:password|passwd|passphrase|secret|token|api_?key|apikey|access_?key|private_?key|signing_?key|encryption_?key|account_?key|client_?secret|credentials?|authorization|cookie|pwd|bearer|connection_?string|database_?url|dsn|session_?token|session_?key)(?:$|_)/.test(normalized)) return true
 if (/[a-z](?:Password|Passwd|Secret|Token|ApiKey|AccessKey|PrivateKey|ClientSecret|Credential|Credentials)$/.test(name)) return true
 return false
}
