import * as yaml from 'js-yaml'
import { closeConnection } from 'tauri-plugin-mihomo-api'

import {
  getProfiles,
  getProxyView,
  readProfileFile,
  saveProfileFile,
} from '@/services/cmds'

const MULTI_PART_TLDS = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'com.hk',
  'org.hk',
  'edu.hk',
  'gov.hk',
  'com.tw',
  'org.tw',
  'edu.tw',
  'gov.tw',
  'co.jp',
  'ne.jp',
  'or.jp',
  'org.jp',
  'go.jp',
  'ac.jp',
  'com.au',
  'net.au',
  'org.au',
  'com.sg',
  'com.my',
  'com.br',
  'co.kr',
  'co.in',
  'co.nz',
  'eu.org',
])

// Shared multi-tenant hosting domains: keep 3 labels (e.g. app.github.io) so routing
// one site never accidentally overrides the entire platform.
const SHARED_PLATFORM_SUFFIXES = new Set([
  'github.io',
  'githubusercontent.com',
  'pages.dev',
  'workers.dev',
  'vercel.app',
  'netlify.app',
  'web.app',
  'firebaseapp.com',
  'googleapis.com',
  'googleusercontent.com',
  'amazonaws.com',
  'cloudfront.net',
  'azurewebsites.net',
  'herokuapp.com',
  'fly.dev',
  'onrender.com',
])

const IPV4_REGEX = /^(?:\d{1,3}\.){3}\d{1,3}$/
const AUXILIARY_GROUP_RE =
  /(广告|拦截|reject|direct|直连|国内|domestic|apple|bilibili|隐私|adblock)/i

export interface QuickRuleTarget {
  ruleType: 'DOMAIN-SUFFIX' | 'IP-CIDR' | 'IP-CIDR6' | 'PROCESS-NAME'
  value: string
  extra?: string
  display: string
}

export function extractHostTarget(
  rawHost?: string | null,
): QuickRuleTarget | null {
  if (!rawHost) return null
  let cleaned = rawHost.trim()
  if (!cleaned) return null

  // Handle bracketed IPv6 with optional :port, e.g. [2001:db8::1]:443
  if (cleaned.startsWith('[')) {
    const closeIdx = cleaned.indexOf(']')
    cleaned = closeIdx > 1 ? cleaned.slice(1, closeIdx) : cleaned.slice(1)
  } else if (cleaned.includes(':') && !cleaned.includes('::')) {
    // Strip trailing :port from host:port or IPv4:port when there is only one colon
    const colonCount = (cleaned.match(/:/g) ?? []).length
    if (colonCount === 1) {
      cleaned = cleaned.split(':')[0]
    }
  }

  // Strip IPv6 zone identifier (e.g. fe80::1%eth0)
  if (cleaned.includes('%')) {
    cleaned = cleaned.split('%')[0]
  }
  if (!cleaned) return null

  if (IPV4_REGEX.test(cleaned)) {
    return {
      ruleType: 'IP-CIDR',
      value: `${cleaned}/32`,
      extra: 'no-resolve',
      display: cleaned,
    }
  }

  if (cleaned.includes(':')) {
    return {
      ruleType: 'IP-CIDR6',
      value: `${cleaned}/128`,
      extra: 'no-resolve',
      display: cleaned,
    }
  }

  const lower = cleaned.toLowerCase().replace(/\.$/, '')
  const parts = lower.split('.').filter(Boolean)
  if (parts.length < 2) {
    return {
      ruleType: 'DOMAIN-SUFFIX',
      value: lower,
      display: lower,
    }
  }

  const lastTwo = parts.slice(-2).join('.')
  const rootDomain =
    parts.length >= 3 &&
    (MULTI_PART_TLDS.has(lastTwo) || SHARED_PLATFORM_SUFFIXES.has(lastTwo))
      ? parts.slice(-3).join('.')
      : lastTwo

  return {
    ruleType: 'DOMAIN-SUFFIX',
    value: rootDomain,
    display: rootDomain,
  }
}

export function extractProcessTarget(
  rawProcess?: string | null,
): QuickRuleTarget | null {
  const cleaned = rawProcess?.trim()
  if (!cleaned || cleaned.includes(',')) return null
  return {
    ruleType: 'PROCESS-NAME',
    value: cleaned,
    display: cleaned,
  }
}

export function formatRuleLine(target: QuickRuleTarget, policy: string) {
  return target.extra
    ? `${target.ruleType},${target.value},${policy},${target.extra}`
    : `${target.ruleType},${target.value},${policy}`
}

function sameRuleMatcher(existingRule: string, target: QuickRuleTarget) {
  const parts = existingRule.split(',').map((s) => s.trim())
  if (parts.length < 3) return false
  return (
    parts[0].toUpperCase() === target.ruleType &&
    parts[1].toLowerCase() === target.value.toLowerCase()
  )
}

export async function resolvePrimaryProxyGroup(): Promise<string> {
  try {
    const view = await getProxyView()
    const selectors = view.groups.filter(
      (g) => g.type === 'Selector' && g.name !== 'GLOBAL',
    )
    const primarySelector = selectors.find(
      (g) => !AUXILIARY_GROUP_RE.test(g.name),
    )
    if (primarySelector?.name) return primarySelector.name
    if (selectors[0]?.name) return selectors[0].name
    const first = view.groups.find((g) => g.name !== 'GLOBAL')
    if (first?.name) return first.name
  } catch {
    // Fallback below
  }
  return 'PROXY'
}

export interface ApplyQuickRuleOptions {
  target: QuickRuleTarget
  policy: string
  closeConnectionId?: string
  closeConnectionIds?: string[]
}

export interface AppliedQuickRuleResult {
  ruleLine: string
  rulesUid: string
  previousYaml: string
}

export function collectMatchingConnectionIds(
  connections: readonly IConnectionsItem[],
  target: QuickRuleTarget,
): string[] {
  const ids: string[] = []
  const targetVal = target.value.toLowerCase()
  const ipBare = targetVal.split('/')[0]

  for (const conn of connections) {
    const meta = conn.metadata
    if (target.ruleType === 'PROCESS-NAME') {
      if ((meta.process ?? '').trim().toLowerCase() === targetVal) {
        ids.push(conn.id)
      }
    } else if (target.ruleType === 'DOMAIN-SUFFIX') {
      const host = (meta.host || '').trim().toLowerCase().replace(/\.$/, '')
      if (host === targetVal || host.endsWith(`.${targetVal}`)) {
        ids.push(conn.id)
      }
    } else if (
      target.ruleType === 'IP-CIDR' ||
      target.ruleType === 'IP-CIDR6'
    ) {
      const destIp = (meta.destinationIP || meta.host || '')
        .trim()
        .toLowerCase()
        .split('%')[0]
      if (destIp === ipBare) {
        ids.push(conn.id)
      }
    }
  }
  return ids
}

export async function applyQuickRule({
  target,
  policy,
  closeConnectionId,
  closeConnectionIds,
}: ApplyQuickRuleOptions): Promise<AppliedQuickRuleResult> {
  const profiles = await getProfiles()
  const current = profiles?.items?.find((item) => item?.uid === profiles.current)
  const rulesUid =
    current?.option?.rules ??
    profiles?.items?.find((item) => item?.uid === 'Rules')?.uid

  if (!rulesUid) {
    throw new Error('NO_RULES_PROFILE')
  }

  const rawYaml = await readProfileFile(rulesUid)
  let parsedRaw: unknown = {}
  if (rawYaml.trim()) {
    try {
      parsedRaw = yaml.load(rawYaml) ?? {}
    } catch {
      throw new Error('INVALID_RULES_YAML')
    }
  }
  if (
    typeof parsedRaw !== 'object' ||
    parsedRaw === null ||
    Array.isArray(parsedRaw)
  ) {
    throw new Error('INVALID_RULES_YAML')
  }

  const parsed = parsedRaw as {
    prepend?: unknown[]
    append?: unknown[]
    delete?: unknown[]
  }
  const prepend = (Array.isArray(parsed.prepend) ? parsed.prepend : []).filter(
    (item): item is string =>
      typeof item === 'string' && !sameRuleMatcher(item, target),
  )
  const append = (Array.isArray(parsed.append) ? parsed.append : []).filter(
    (item): item is string =>
      typeof item === 'string' && !sameRuleMatcher(item, target),
  )
  const deleteSeq = (Array.isArray(parsed.delete) ? parsed.delete : []).filter(
    (item): item is string => typeof item === 'string',
  )

  const ruleLine = formatRuleLine(target, policy)
  const nextPrepend = [ruleLine, ...prepend]

  const dumped = yaml.dump(
    {
      prepend: nextPrepend,
      append,
      delete: deleteSeq,
    },
    { forceQuotes: true },
  )

  // saveProfileFile validates and triggers a single runtime reload when rulesUid affects active profile
  const saved = await saveProfileFile(rulesUid, dumped)
  if (!saved) {
    throw new Error('SAVE_RULE_FAILED')
  }

  const idsToClose = new Set<string>(closeConnectionIds ?? [])
  if (closeConnectionId) {
    idsToClose.add(closeConnectionId)
  }
  if (idsToClose.size > 0) {
    await Promise.allSettled(
      [...idsToClose].map((id) => closeConnection(id)),
    )
  }

  return { ruleLine, rulesUid, previousYaml: rawYaml }
}

export async function undoQuickRule(
  rulesUid: string,
  previousYaml: string,
): Promise<boolean> {
  return saveProfileFile(rulesUid, previousYaml)
}
