import { useCallback, useSyncExternalStore } from 'react'

import { testProxyBandwidth, type ProxyBandwidthResult } from '@/services/cmds'
import { showNotice } from '@/services/notice-service'

export interface ProxyBandwidthState {
  loading: boolean
  result?: ProxyBandwidthResult
}

const stateMap = new Map<string, ProxyBandwidthState>()
let activeTestNode: string | null = null
const listeners = new Set<() => void>()

const emit = () => {
  listeners.forEach((listener) => listener())
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const EMPTY_STATE: ProxyBandwidthState = { loading: false }

export function useProxyBandwidth(nodeName: string) {
  const snapshot = useSyncExternalStore(
    subscribe,
    () => stateMap.get(nodeName) ?? EMPTY_STATE,
    () => EMPTY_STATE,
  )
  const anyBandwidthLoading = useSyncExternalStore(
    subscribe,
    () => activeTestNode !== null,
    () => false,
  )

  const runBandwidthTest = useCallback(
    async (groupName: string) => {
      if (activeTestNode !== null || stateMap.get(nodeName)?.loading) return
      activeTestNode = nodeName
      const prev = stateMap.get(nodeName)
      stateMap.set(nodeName, { ...prev, loading: true })
      emit()

      try {
        const res = await testProxyBandwidth(groupName, nodeName)
        if (res.mbps === null)
          throw new Error('No bandwidth measurement returned')
        activeTestNode = null
        stateMap.set(nodeName, { loading: false, result: res })
        emit()
        const mb = (res.bytes / (1024 * 1024)).toFixed(1)
        const sec = (res.duration_ms / 1000).toFixed(2)
        showNotice.success('proxies.feedback.notifications.bandwidthSuccess', {
          name: nodeName,
          mbps: res.mbps.toFixed(1),
          mb,
          sec,
        })
      } catch (err: any) {
        activeTestNode = null
        stateMap.set(nodeName, { ...prev, loading: false })
        emit()
        showNotice.error('proxies.feedback.notifications.bandwidthFailed', {
          name: nodeName,
          message: err?.detail || err?.message || String(err),
        })
      }
    },
    [nodeName],
  )

  return {
    bandwidthLoading: snapshot.loading,
    anyBandwidthLoading,
    bandwidthMbps: snapshot.result?.mbps,
    runBandwidthTest,
  }
}
