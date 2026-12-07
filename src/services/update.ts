import { type CheckOptions } from '@tauri-apps/plugin-updater'
import { compareVersions as compareSemver } from 'compare-versions'

import { version as appVersion } from '@root/package.json'
import { checkAppUpdate } from '@/services/cmds'

export interface UpdateInfo {
  available: boolean
  version: string
  body?: string | null
  date?: string | null
}

const SEMVER_FULL_REGEX =
  /^\d+(?:\.\d+){1,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const SEMVER_SEARCH_REGEX =
  /v?\d+(?:\.\d+){1,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/i

const normalizeVersion = (input: string | null | undefined): string | null => {
  if (typeof input !== 'string') return null
  const trimmed = input.trim()
  if (!trimmed) return null
  return trimmed.replace(/^v/i, '')
}

const ensureSemver = (input: string | null | undefined): string | null => {
  const normalized = normalizeVersion(input)
  if (!normalized) return null
  return SEMVER_FULL_REGEX.test(normalized) ? normalized : null
}

const extractSemver = (input: string | null | undefined): string | null => {
  if (typeof input !== 'string') return null
  const match = input.match(SEMVER_SEARCH_REGEX)
  if (!match) return null
  return normalizeVersion(match[0])
}

const compareVersions = (a: string | null, b: string | null): number | null => {
  if (!a || !b) return null
  try {
    return compareSemver(a, b)
  } catch {
    return null
  }
}

const localVersionNormalized = normalizeVersion(appVersion)

export const checkUpdateSafe = async (
  _options?: CheckOptions,
): Promise<UpdateInfo | null> => {
  const info = await checkAppUpdate()
  if (!info) return null

  const remoteVersion =
    ensureSemver(info.version) ?? extractSemver(info.version)
  const cmp = compareVersions(remoteVersion, localVersionNormalized)
  if (cmp !== null && cmp <= 0) {
    return null
  }

  return {
    available: true,
    version: info.version,
    body: info.body,
    date: info.date,
  }
}

export type { CheckOptions }
