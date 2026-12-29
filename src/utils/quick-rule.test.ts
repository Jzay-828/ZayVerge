import * as yaml from 'js-yaml'
import { expect, it, vi } from 'vitest'

import { applyQuickRule, extractHostTarget, undoQuickRule } from './quick-rule'

let content: string
vi.mock('tauri-plugin-mihomo-api', () => ({}))
vi.mock('@/services/notice-service', () => ({ showNotice: {} }))
vi.mock('@/services/query-client', () => ({}))
vi.mock('@/services/cmds', () => ({
  getProfiles: async () => ({
    current: 'profile',
    items: [{ uid: 'profile', option: { rules: 'rules' } }],
  }),
  readProfileFile: async () => content,
  saveProfileFile: async (_uid: string, next: string, expected: string) => {
    expect(expected).toBe(content)
    content = next
    return true
  },
}))

const apply = (host: string, policy: string) =>
  applyQuickRule({ target: extractHostTarget(host)!, policy })

it('undoes only the selected rule and restores replaced rules in order', async () => {
  const original = {
    prepend: ['DOMAIN,x.test,DIRECT', 'DOMAIN-SUFFIX,a.test,REJECT', 'MATCH,X'],
    append: ['DOMAIN-SUFFIX,a.test,X', 'MATCH,Y'],
    delete: [],
  }
  content = yaml.dump(original)
  const a = await apply('a.test', 'DIRECT')
  const b = await apply('b.test', 'REJECT')
  const edited = yaml.load(content) as Record<string, unknown>
  edited.delete = ['DOMAIN,c.test,X']
  content = yaml.dump(edited)

  await undoQuickRule(a)
  expect(yaml.load(content)).toEqual({
    prepend: [b.ruleLine, ...original.prepend],
    append: original.append,
    delete: edited.delete,
  })
})

it('leaves a newer policy on the same target untouched', async () => {
  content = ''
  const first = await apply('a.test', 'DIRECT')
  await apply('a.test', 'REJECT')
  const latest = content
  await expect(undoQuickRule(first)).rejects.toMatchObject({
    code: 'PROFILE_EDIT_CONFLICT',
  })
  expect(content).toBe(latest)
})
