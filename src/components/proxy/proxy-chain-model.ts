import type { AppliedProxyChain } from '@/services/bindings'
import type { ChainTarget } from '@/services/proxy-chain'
import {
  getRecord,
  rebindNode,
  type ProxyGroupView,
  type ProxyNodeView,
  type ProxyViewV1,
} from '@/types/proxy-view'

export interface ChainController {
  applied: AppliedProxyChain | null | undefined
  changing: boolean
  update: (target: ChainTarget | null) => Promise<boolean | undefined>
}

export interface ProxyChainItem {
  id: string
  name: string
  recordId?: string
  source?: ProxyNodeView['source']
  type?: string
  delay?: number
}

export const isChainConnected = (
  applied: ChainController['applied'],
  group: Pick<ProxyGroupView, 'name' | 'now'> | null,
  items: readonly ProxyChainItem[],
) =>
  !!applied &&
  applied.group === group?.name &&
  group.now === applied.nodes.at(-1) &&
  items.length >= 2 &&
  items.length === applied.nodes.length &&
  items.every(
    (item, index) =>
      item.recordId !== undefined && item.name === applied.nodes[index],
  )

export const rebindProxyChainItems = (
  items: readonly ProxyChainItem[],
  candidates: readonly ProxyNodeView[],
  proxyView: ProxyViewV1,
): ProxyChainItem[] =>
  items.map((item) => {
    const rebound = rebindNode(candidates, {
      name: item.name,
      source: item.source,
    })
    const record =
      rebound === undefined ? undefined : getRecord(proxyView, rebound.recordId)
    return {
      ...item,
      recordId: rebound?.recordId,
      source: rebound?.source ?? item.source,
      type: rebound?.type ?? item.type,
      delay: record?.history.at(-1)?.delay,
    }
  })
