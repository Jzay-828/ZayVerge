import * as yaml from 'js-yaml'
import { closeConnection } from 'tauri-plugin-mihomo-api'

import {
  enhanceProfiles,
  getProfiles,
  getProxyView,
  readProfileFile,
  saveProfileFile,
} from '@/services/cmds'
import { parseYamlSafe } from '@/utils/yaml'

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
  'com.tw',
  'org.tw',
  'co.jp',
  'ne.jp',
  'or.jp',
  'go.jp',
  'ac.jp',
  'com.au',
  'net.au',
  'org.au',
  'com.sg',
  'com.br',
  'co.kr',
  'co.in',
  'co.nz',
])

const IPV4_REGEX = /^(?:\d{1,3}\.){3}\d{1,3}$/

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
  const cleaned = rawHost.trim().replace(/^\[|\]$/g, '')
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
    parts.length >= 3 && MULTI_PART_TLDS.has(lastTwo)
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
  if (!cleaned) return null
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
    const selector = view.groups.find(
      (g) => g.type === 'Selector' && g.name !== 'GLOBAL',
    )
    if (selector?.name) return selector.name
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
}

export async function applyQuickRule({
  target,
  policy,
  closeConnectionId,
}: ApplyQuickRuleOptions): Promise<string> {
  const profiles = await getProfiles()
  const current = profiles?.items?.find((item) => item?.uid === profiles.current)
  const rulesUid = current?.option?.rules

  if (!rulesUid) {
    throw new Error('NO_RULES_PROFILE')
  }

  const rawYaml = await readProfileFile(rulesUid)
  const parsed = (parseYamlSafe(rawYaml) ?? {}) as {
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

  const saved = await saveProfileFile(rulesUid, dumped)
  if (!saved) {
    throw new Error('SAVE_RULE_FAILED')
  }

  await enhanceProfiles()

  if (closeConnectionId) {
    await closeConnection(closeConnectionId).catch(() => {})
  }

  return ruleLine
}
