import { openUrl } from '@tauri-apps/plugin-opener'

const isBlockedUpstreamUrl = (url: URL): boolean => {
  const host = url.hostname.toLowerCase()
  const path = url.pathname.toLowerCase()
  if (host === 'clash-verge-rev.github.io') return true
  if (host === 'github.com' && path.startsWith('/clash-verge-rev')) return true
  if (host === 't.me' && path.startsWith('/clash_verge')) return true
  return false
}

export async function openExternalUrl(raw: string) {
  const url = new URL(raw.trim())

  if (
    url.protocol !== 'http:' &&
    url.protocol !== 'https:' &&
    url.protocol !== 'tencent:'
  ) {
    throw new Error('Only HTTP, HTTPS, and Tencent URLs are allowed')
  }

  if (isBlockedUpstreamUrl(url)) {
    return
  }

  await openUrl(url.toString())
}
