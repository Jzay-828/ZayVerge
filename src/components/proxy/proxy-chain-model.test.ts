import { expect, test } from 'vitest'

import { isChainConnected } from './proxy-chain-model'

test('an exit selection alone does not mean the draft chain is active', () => {
  const group = { name: 'Group', now: 'B' }
  const draft = ['A', 'B'].map((name) => ({ id: name, recordId: name, name }))
  const applied = { group: group.name, nodes: ['A', 'B'], previous: 'C' }
  expect(isChainConnected(null, group, draft)).toBe(false)
  expect(isChainConnected(applied, { ...group, name: 'Other' }, draft)).toBe(
    false,
  )
  expect(
    isChainConnected({ ...applied, nodes: ['C', 'B'] }, group, draft),
  ).toBe(false)
  expect(isChainConnected(applied, { ...group, now: 'C' }, draft)).toBe(false)
  expect(isChainConnected(applied, group, draft)).toBe(true)
})
