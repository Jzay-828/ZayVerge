import * as yaml from 'js-yaml'

import { decodeBase64OrOriginal, normalizeUriAndGetScheme } from './helpers'
import parseUri from './index'

const DIRECT_NODE_SCHEMES = new Set([
  'ss',
  'ssr',
  'vmess',
  'vless',
  'trojan',
  'anytls',
  'hysteria2',
  'hy2',
  'hysteria',
  'hy',
  'tuic',
  'wireguard',
  'wg',
  'socks5',
  'socks',
])

const ALL_NODE_SCHEMES = new Set([...DIRECT_NODE_SCHEMES, 'http', 'https'])

export interface ParsedProxyBatch {
  isProxyInput: boolean
  proxies: IProxyConfig[]
  failedCount: number
  errors: string[]
}

function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefinedDeep(item)) as unknown as T
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefinedDeep(v)
      }
    }
    return out as T
  }
  return value
}

function splitCandidateLines(raw: string): string[] {
  return raw
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
}

function hasScheme(line: string, schemes: Set<string>): boolean {
  const { scheme } = normalizeUriAndGetScheme(line)
  return line.includes('://') && schemes.has(scheme)
}

function extractLinesMaybeBase64(raw: string): {
  lines: string[]
  isProxyInput: boolean
} {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { lines: [], isProxyInput: false }
  }

  // Single http(s) URL is always a remote subscription URL, never a proxy node.
  if (
    !/[\r\n]/.test(trimmed) &&
    /^https?:\/\//i.test(trimmed)
  ) {
    return { lines: [], isProxyInput: false }
  }

  const directLines = splitCandidateLines(trimmed)
  const hasDirectNode = directLines.some((line) =>
    hasScheme(line, DIRECT_NODE_SCHEMES),
  )
  if (hasDirectNode) {
    return {
      lines: directLines.filter((line) => hasScheme(line, ALL_NODE_SCHEMES)),
      isProxyInput: true,
    }
  }

  // Try decoding as Base64-encoded proxy URI list (e.g. raw subscription payload).
  if (!trimmed.includes('://') && /^[A-Za-z0-9+/=_\-\r\n\s]{16,}$/.test(trimmed)) {
    const decoded = decodeBase64OrOriginal(trimmed)
    if (decoded !== trimmed) {
      const decodedLines = splitCandidateLines(decoded)
      const validDecoded = decodedLines.filter((line) =>
        hasScheme(line, DIRECT_NODE_SCHEMES),
      )
      if (validDecoded.length > 0) {
        return { lines: validDecoded, isProxyInput: true }
      }
    }
  }

  return { lines: [], isProxyInput: false }
}

export function deduplicateProxyNames(
  proxies: IProxyConfig[],
  existingNames?: ReadonlySet<string>,
): IProxyConfig[] {
  const used = new Set<string>(existingNames ?? [])
  return proxies.map((proxy) => {
    const baseName = (proxy.name || `${proxy.type} ${proxy.server}:${proxy.port}`).trim()
    let candidate = baseName
    let suffix = 2
    while (used.has(candidate)) {
      candidate = `${baseName} (${suffix})`
      suffix += 1
    }
    used.add(candidate)
    return { ...proxy, name: candidate }
  })
}

export function parseProxyLinksInput(raw: string): ParsedProxyBatch {
  const { lines, isProxyInput } = extractLinesMaybeBase64(raw)
  if (!isProxyInput) {
    return { isProxyInput: false, proxies: [], failedCount: 0, errors: [] }
  }

  const parsed: IProxyConfig[] = []
  const errors: string[] = []

  for (const line of lines) {
    try {
      const node = stripUndefinedDeep(parseUri(line))
      parsed.push(node)
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err))
    }
  }

  return {
    isProxyInput: true,
    proxies: deduplicateProxyNames(parsed),
    failedCount: errors.length,
    errors,
  }
}

export function buildStandaloneProfileYaml(proxies: IProxyConfig[]): string {
  const cleanProxies = deduplicateProxyNames(
    proxies.map((p) => stripUndefinedDeep(p)),
  )
  const nodeNames = cleanProxies.map((p) => p.name)
  const mainGroupName = '🚀 节点选择'
  const autoGroupName = '⚡ 自动选择'

  const proxyGroups: Record<string, unknown>[] = []
  if (nodeNames.length > 1) {
    proxyGroups.push({
      name: mainGroupName,
      type: 'select',
      proxies: [autoGroupName, ...nodeNames, 'DIRECT'],
    })
    proxyGroups.push({
      name: autoGroupName,
      type: 'url-test',
      url: 'https://www.gstatic.com/generate_204',
      interval: 300,
      tolerance: 50,
      proxies: [...nodeNames],
    })
  } else {
    proxyGroups.push({
      name: mainGroupName,
      type: 'select',
      proxies: [...nodeNames, 'DIRECT'],
    })
  }

  const doc = {
    proxies: cleanProxies,
    'proxy-groups': proxyGroups,
    rules: [
      'DOMAIN-SUFFIX,local,DIRECT',
      'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
      'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
      'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
      'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
      'IP-CIDR,100.64.0.0/10,DIRECT,no-resolve',
      'GEOIP,LAN,DIRECT,no-resolve',
      'GEOIP,CN,DIRECT,no-resolve',
      `MATCH,${mainGroupName}`,
    ],
  }

  return yaml.dump(doc, { noRefs: true, lineWidth: -1 })
}

export function mergeProxiesIntoSeqYaml(
  existingSeqYaml: string,
  newProxies: IProxyConfig[],
  existingProfileNames?: ReadonlySet<string>,
): { yamlText: string; addedNames: string[] } {
  let parsedRaw: unknown = {}
  if (existingSeqYaml.trim()) {
    try {
      parsedRaw = yaml.load(existingSeqYaml) ?? {}
    } catch {
      throw new Error('INVALID_PROXIES_YAML')
    }
  }
  if (
    typeof parsedRaw !== 'object' ||
    parsedRaw === null ||
    Array.isArray(parsedRaw)
  ) {
    throw new Error('INVALID_PROXIES_YAML')
  }

  const parsed = parsedRaw as {
    prepend?: unknown[]
    append?: unknown[]
    delete?: unknown[]
  }
  const existingPrepend = Array.isArray(parsed.prepend) ? parsed.prepend : []
  const existingAppend = Array.isArray(parsed.append) ? parsed.append : []
  const existingDelete = Array.isArray(parsed.delete) ? parsed.delete : []

  const usedNames = new Set<string>(existingProfileNames ?? [])
  for (const item of [...existingPrepend, ...existingAppend]) {
    if (
      item &&
      typeof item === 'object' &&
      typeof (item as { name?: unknown }).name === 'string'
    ) {
      usedNames.add((item as { name: string }).name)
    }
  }

  const deduped = deduplicateProxyNames(
    newProxies.map((p) => stripUndefinedDeep(p)),
    usedNames,
  )

  const yamlText = yaml.dump(
    {
      prepend: [...deduped, ...existingPrepend],
      append: existingAppend,
      delete: existingDelete,
    },
    { noRefs: true, lineWidth: -1 },
  )

  return {
    yamlText,
    addedNames: deduped.map((p) => p.name),
  }
}
