import type { Rule } from 'tauri-plugin-mihomo-api'
import { describe, expect, it } from 'vitest'

import {
  normalizeRouteQuery,
  resolveProxyChain,
  simulateRouteMatch,
} from '../rule-matcher'

const sampleRules: Rule[] = [
  { index: 0, type: 'Domain', payload: 'api.anthropic.com', proxy: 'AI', size: 1 },
  { index: 1, type: 'RuleSet', payload: 'private', proxy: 'DIRECT', size: 10 },
  { index: 2, type: 'DomainSuffix', payload: 'claude.ai', proxy: 'AI', size: 1 },
  { index: 3, type: 'DomainKeyword', payload: 'openai', proxy: 'AI', size: 1 },
  { index: 4, type: 'IPCIDR', payload: '10.0.0.0/8', proxy: 'DIRECT', size: 1 },
  { index: 5, type: 'IPCIDR', payload: '2001:db8::/32', proxy: 'DIRECT', size: 1 },
  { index: 6, type: 'ProcessName', payload: 'curl.exe', proxy: 'PROXY', size: 1 },
  { index: 7, type: 'Match', payload: '', proxy: 'PROXY', size: 1 },
]

const sampleGroups = [
  { name: 'AI', now: 'US-Select' },
  { name: 'US-Select', now: 'US-Reality-01' },
  { name: 'PROXY', now: 'HK-01' },
  { name: 'GLOBAL', now: 'JP-01' },
]

describe('rule-matcher', () => {
  it('normalizes URLs, ports, IPv4, IPv6, and process queries', () => {
    expect(normalizeRouteQuery('https://Claude.AI/chat?id=1')).toEqual({
      raw: 'https://Claude.AI/chat?id=1',
      kind: 'domain',
      value: 'claude.ai',
    })
    expect(normalizeRouteQuery('10.20.30.40:8080')?.kind).toBe('ipv4')
    expect(normalizeRouteQuery('[2001:db8::1]:443')).toEqual({
      raw: '[2001:db8::1]:443',
      kind: 'ipv6',
      value: '2001:db8::1',
    })
    expect(normalizeRouteQuery('process:curl.exe')).toEqual({
      raw: 'process:curl.exe',
      kind: 'process',
      value: 'curl.exe',
    })
  })

  it('matches DOMAIN, DOMAIN-SUFFIX, DOMAIN-KEYWORD, IP-CIDR, IP-CIDR6, PROCESS-NAME and MATCH', () => {
    const exact = simulateRouteMatch({
      input: 'api.anthropic.com',
      rules: sampleRules,
      mode: 'rule',
      groups: sampleGroups,
    })
    expect(exact?.lineNo).toBe(1)
    expect(exact?.chain).toEqual(['AI', 'US-Select', 'US-Reality-01'])
    expect(exact?.skippedDynamicCount).toBe(0)

    const suffix = simulateRouteMatch({
      input: 'https://app.claude.ai/new',
      rules: sampleRules,
      mode: 'rule',
      groups: sampleGroups,
    })
    expect(suffix?.lineNo).toBe(3)
    expect(suffix?.skippedDynamicCount).toBe(1)
    expect(suffix?.chain).toEqual(['AI', 'US-Select', 'US-Reality-01'])

    const v4 = simulateRouteMatch({
      input: '10.12.34.56',
      rules: sampleRules,
      mode: 'rule',
      groups: sampleGroups,
    })
    expect(v4?.lineNo).toBe(5)
    expect(v4?.policy).toBe('DIRECT')

    const v6 = simulateRouteMatch({
      input: '2001:db8:abcd::1',
      rules: sampleRules,
      mode: 'rule',
      groups: sampleGroups,
    })
    expect(v6?.lineNo).toBe(6)
    expect(v6?.policy).toBe('DIRECT')

    const proc = simulateRouteMatch({
      input: 'curl.exe',
      rules: sampleRules,
      mode: 'rule',
      groups: sampleGroups,
    })
    expect(proc?.lineNo).toBe(7)
    expect(proc?.chain).toEqual(['PROXY', 'HK-01'])

    const fallback = simulateRouteMatch({
      input: 'unlisted.example.org',
      rules: sampleRules,
      mode: 'rule',
      groups: sampleGroups,
    })
    expect(fallback?.lineNo).toBe(8)
    expect(fallback?.ruleType).toBe('MATCH')
  })

  it('honors global and direct modes and handles circular groups safely', () => {
    const globalRes = simulateRouteMatch({
      input: 'baidu.com',
      rules: sampleRules,
      mode: 'global',
      groups: sampleGroups,
    })
    expect(globalRes?.policy).toBe('GLOBAL')
    expect(globalRes?.chain).toEqual(['GLOBAL', 'JP-01'])

    const directRes = simulateRouteMatch({
      input: 'google.com',
      rules: sampleRules,
      mode: 'direct',
      groups: sampleGroups,
    })
    expect(directRes?.policy).toBe('DIRECT')

    expect(
      resolveProxyChain('A', [
        { name: 'A', now: 'B' },
        { name: 'B', now: 'A' },
      ]),
    ).toEqual(['A', 'B'])
  })
})
