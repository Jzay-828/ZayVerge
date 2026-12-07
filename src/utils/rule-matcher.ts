import type { Rule } from 'tauri-plugin-mihomo-api'

export interface RuleGroupSummary {
  name: string
  now?: string | null
}

export interface NormalizedRouteQuery {
  raw: string
  kind: 'domain' | 'ipv4' | 'ipv6' | 'process'
  value: string
}

export interface RouteMatchResult {
  query: NormalizedRouteQuery
  mode: 'rule' | 'global' | 'direct'
  matched: boolean
  lineNo: number | null
  ruleType: string | null
  rulePayload: string | null
  policy: string
  chain: string[]
  skippedDynamicCount: number
}

const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/

function parseIpv4(ip: string): number | null {
  if (!IPV4_RE.test(ip)) return null
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10))
  if (parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null
  return (
    (((parts[0] << 24) >>> 0) +
      ((parts[1] << 16) >>> 0) +
      ((parts[2] << 8) >>> 0) +
      (parts[3] >>> 0)) >>>
    0
  )
}

function parseIpv6(ip: string): bigint | null {
  const cleaned = ip.split('%')[0].toLowerCase()
  if (!cleaned.includes(':')) return null
  const halves = cleaned.split('::')
  if (halves.length > 2) return null

  const parsePart = (part: string): number[] | null => {
    if (!part) return []
    const tokens = part.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]
      if (tok.includes('.') && i === tokens.length - 1) {
        const v4 = parseIpv4(tok)
        if (v4 === null) return null
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff)
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null
        out.push(Number.parseInt(tok, 16))
      }
    }
    return out
  }

  const left = parsePart(halves[0])
  if (!left) return null

  let groups: number[]
  if (halves.length === 2) {
    const right = parsePart(halves[1])
    if (!right) return null
    const missing = 8 - (left.length + right.length)
    if (missing < 1) return null
    groups = [...left, ...new Array<number>(missing).fill(0), ...right]
  } else {
    if (left.length !== 8) return null
    groups = left
  }

  let acc = 0n
  for (const g of groups) {
    acc = (acc << 16n) | BigInt(g)
  }
  return acc
}

function matchIpv4Cidr(ip: string, cidrPayload: string): boolean {
  const target = parseIpv4(ip)
  if (target === null) return false
  const [netStr, prefixStr] = cidrPayload.split(',')[0].trim().split('/')
  const net = parseIpv4(netStr)
  if (net === null) return false
  const prefix =
    prefixStr === undefined ? 32 : Number.parseInt(prefixStr.trim(), 10)
  if (Number.isNaN(prefix) || prefix < 0 || prefix > 32) return false
  if (prefix === 0) return true
  const mask = (0xffffffff << (32 - prefix)) >>> 0
  return (target & mask) === (net & mask)
}

function matchIpv6Cidr(ip: string, cidrPayload: string): boolean {
  const target = parseIpv6(ip)
  if (target === null) return false
  const [netStr, prefixStr] = cidrPayload.split(',')[0].trim().split('/')
  const net = parseIpv6(netStr)
  if (net === null) return false
  const prefix =
    prefixStr === undefined ? 128 : Number.parseInt(prefixStr.trim(), 10)
  if (Number.isNaN(prefix) || prefix < 0 || prefix > 128) return false
  if (prefix === 0) return true
  const shift = BigInt(128 - prefix)
  return (target >> shift) === (net >> shift)
}

function matchDomainWildcard(domain: string, pattern: string): boolean {
  const escaped = pattern
    .toLowerCase()
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\\\+/g, '(?:.+)')
    .replace(/\*/g, '[^.]+')
  try {
    return new RegExp(`^${escaped}$`, 'i').test(domain)
  } catch {
    return false
  }
}

export function normalizeRouteQuery(rawInput: string): NormalizedRouteQuery | null {
  const trimmed = rawInput.trim()
  if (!trimmed) return null

  const procMatch = /^(?:process|proc)\s*:\s*(.+)$/i.exec(trimmed)
  if (procMatch) {
    const proc = procMatch[1].trim()
    return proc ? { raw: trimmed, kind: 'process', value: proc } : null
  }

  // Strip URL scheme/path if user pasted a full URL
  let candidate = trimmed
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    try {
      const u = new URL(candidate)
      candidate = u.hostname
    } catch {
      candidate = candidate.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '').split('/')[0]
    }
  } else if (candidate.includes('/')) {
    candidate = candidate.split('/')[0]
  }

  // Handle bracketed IPv6 or host:port
  if (candidate.startsWith('[')) {
    const closeIdx = candidate.indexOf(']')
    candidate = closeIdx > 1 ? candidate.slice(1, closeIdx) : candidate.slice(1)
  } else {
    const colons = (candidate.match(/:/g) ?? []).length
    if (colons === 1) {
      candidate = candidate.split(':')[0]
    }
  }

  candidate = candidate.trim().replace(/\.$/, '')
  if (!candidate) return null

  if (parseIpv4(candidate) !== null) {
    return { raw: trimmed, kind: 'ipv4', value: candidate }
  }
  if (parseIpv6(candidate) !== null) {
    return { raw: trimmed, kind: 'ipv6', value: candidate.toLowerCase() }
  }

  if (/\.(?:exe|app|bin)$/i.test(candidate)) {
    return { raw: trimmed, kind: 'process', value: candidate }
  }

  return { raw: trimmed, kind: 'domain', value: candidate.toLowerCase() }
}

export function resolveProxyChain(
  startPolicy: string,
  groups: readonly RuleGroupSummary[],
): string[] {
  const byName = new Map(groups.map((g) => [g.name, g]))
  const chain: string[] = [startPolicy]
  const visited = new Set<string>([startPolicy])
  let current = startPolicy

  for (let depth = 0; depth < 8; depth++) {
    const group = byName.get(current)
    const next = group?.now?.trim()
    if (!next || visited.has(next)) break
    visited.add(next)
    chain.push(next)
    current = next
  }

  return chain
}

function getRuleTypeString(rule: Rule): string {
  const raw = typeof rule.type === 'string' ? rule.type : rule.type.Unknown
  return raw.trim().toUpperCase()
}

function normalizeRuleType(rawType: string): string {
  switch (rawType) {
    case 'DOMAIN':
      return 'DOMAIN'
    case 'DOMAINSUFFIX':
    case 'DOMAIN-SUFFIX':
      return 'DOMAIN-SUFFIX'
    case 'DOMAINKEYWORD':
    case 'DOMAIN-KEYWORD':
      return 'DOMAIN-KEYWORD'
    case 'DOMAINWILDCARD':
    case 'DOMAIN-WILDCARD':
      return 'DOMAIN-WILDCARD'
    case 'DOMAINREGEX':
    case 'DOMAIN-REGEX':
      return 'DOMAIN-REGEX'
    case 'IPCIDR':
    case 'IP-CIDR':
      return 'IP-CIDR'
    case 'IPCIDR6':
    case 'IP-CIDR6':
      return 'IP-CIDR6'
    case 'PROCESSNAME':
    case 'PROCESS-NAME':
      return 'PROCESS-NAME'
    case 'PROCESSNAMEREGEX':
    case 'PROCESS-NAME-REGEX':
      return 'PROCESS-NAME-REGEX'
    case 'RULESET':
    case 'RULE-SET':
      return 'RULE-SET'
    case 'SUBRULE':
    case 'SUB-RULE':
      return 'SUB-RULE'
    default:
      return rawType
  }
}

const DYNAMIC_RULE_TYPES = new Set([
  'RULE-SET',
  'GEOSITE',
  'GEOIP',
  'IP-ASN',
  'AND',
  'OR',
  'NOT',
  'SUB-RULE',
])

export function simulateRouteMatch({
  input,
  rules,
  mode,
  groups,
}: {
  input: string
  rules: readonly Rule[]
  mode?: string | null
  groups: readonly RuleGroupSummary[]
}): RouteMatchResult | null {
  const query = normalizeRouteQuery(input)
  if (!query) return null

  const normalizedMode = (mode ?? 'rule').toLowerCase()
  const effectiveMode: 'rule' | 'global' | 'direct' =
    normalizedMode === 'global'
      ? 'global'
      : normalizedMode === 'direct'
        ? 'direct'
        : 'rule'

  if (effectiveMode === 'direct') {
    return {
      query,
      mode: 'direct',
      matched: true,
      lineNo: null,
      ruleType: 'DIRECT-MODE',
      rulePayload: null,
      policy: 'DIRECT',
      chain: ['DIRECT'],
      skippedDynamicCount: 0,
    }
  }

  if (effectiveMode === 'global') {
    const chain = resolveProxyChain('GLOBAL', groups)
    return {
      query,
      mode: 'global',
      matched: true,
      lineNo: null,
      ruleType: 'GLOBAL-MODE',
      rulePayload: null,
      policy: 'GLOBAL',
      chain,
      skippedDynamicCount: 0,
    }
  }

  let skippedDynamicCount = 0

  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i]
    const ruleType = normalizeRuleType(getRuleTypeString(rule))
    const payload = (rule.payload ?? '').trim()

    if (DYNAMIC_RULE_TYPES.has(ruleType)) {
      skippedDynamicCount += 1
      continue
    }

    let hit = false
    if (ruleType === 'MATCH') {
      hit = true
    } else if (query.kind === 'domain') {
      const target = query.value
      const lowerPayload = payload.toLowerCase()
      if (ruleType === 'DOMAIN') {
        hit = target === lowerPayload
      } else if (ruleType === 'DOMAIN-SUFFIX') {
        hit = target === lowerPayload || target.endsWith(`.${lowerPayload}`)
      } else if (ruleType === 'DOMAIN-KEYWORD') {
        hit = lowerPayload.length > 0 && target.includes(lowerPayload)
      } else if (ruleType === 'DOMAIN-WILDCARD') {
        hit = matchDomainWildcard(target, payload)
      } else if (ruleType === 'DOMAIN-REGEX') {
        try {
          hit = new RegExp(payload, 'i').test(target)
        } catch {
          hit = false
        }
      }
    } else if (query.kind === 'ipv4' && ruleType === 'IP-CIDR') {
      hit = matchIpv4Cidr(query.value, payload)
    } else if (
      query.kind === 'ipv6' &&
      (ruleType === 'IP-CIDR6' || ruleType === 'IP-CIDR')
    ) {
      hit = matchIpv6Cidr(query.value, payload)
    } else if (query.kind === 'process') {
      if (ruleType === 'PROCESS-NAME') {
        hit = query.value.toLowerCase() === payload.toLowerCase()
      } else if (ruleType === 'PROCESS-NAME-REGEX') {
        try {
          hit = new RegExp(payload, 'i').test(query.value)
        } catch {
          hit = false
        }
      }
    }

    if (hit) {
      const chain = resolveProxyChain(rule.proxy, groups)
      return {
        query,
        mode: 'rule',
        matched: true,
        lineNo: i + 1,
        ruleType,
        rulePayload: payload || null,
        policy: rule.proxy,
        chain,
        skippedDynamicCount,
      }
    }
  }

  return {
    query,
    mode: 'rule',
    matched: false,
    lineNo: null,
    ruleType: null,
    rulePayload: null,
    policy: 'DIRECT',
    chain: ['DIRECT'],
    skippedDynamicCount,
  }
}
