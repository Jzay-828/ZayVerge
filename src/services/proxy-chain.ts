import {
  getProxyByName,
  selectNodeForGroup,
  unfixedProxy,
} from 'tauri-plugin-mihomo-api'

import type { AppliedProxyChain } from './bindings'
import {
  forgetSelectedNode,
  getRuntimeProxyChainConfig,
  recordSelectedNode,
  syncTrayProxySelection,
  updateProxyChainConfigInRuntime,
} from './cmds'
import { mutate } from './mutate'
import { showNotice } from './notice-service'

export type ChainTarget = Pick<AppliedProxyChain, 'group' | 'nodes'>

async function select(group: string, node: string | null) {
  await mutate(
    () =>
      node === null ? unfixedProxy(group) : selectNodeForGroup(group, node),
    { id: `select-proxy-node:${group}`, errorNotice: false },
  )
  // A persistence failure must not undo a successful switch in the running core.
  await mutate(
    () =>
      node === null
        ? forgetSelectedNode(group)
        : recordSelectedNode(group, node),
    { id: `persist-selected-node:${group}` },
  ).catch(() => {})
}

async function writeChain(chain: AppliedProxyChain | null) {
  const result = await updateProxyChainConfigInRuntime(chain)
  if (result.status === 'busy')
    throw new Error('Configuration update is already running')
}

export async function applyProxyChain(target: ChainTarget | null) {
  await mutate(
    async () => {
      const active = await getRuntimeProxyChainConfig()
      if (!active && !target) return

      const group = target && (await getProxyByName(target.group))
      const exit = target?.nodes.at(-1)
      if (target && (!exit || !group?.all?.includes(exit))) {
        throw new Error(
          'The chain exit is unavailable in the selected proxy group',
        )
      }
      const owner =
        active?.group === group?.name
          ? group
          : active && (await getProxyByName(active.group))
      const stillSelected =
        active &&
        owner &&
        (owner.type === 'URLTest' ? owner.fixed : owner.now) ===
          active.nodes.at(-1)
      const next = target &&
        group && {
          ...target,
          previous:
            active && stillSelected && active.group === target.group
              ? active.previous
              : (group.type === 'URLTest' ? group.fixed : group.now) || null,
        }

      await writeChain(next)
      if (next && exit) {
        try {
          await select(next.group, exit)
        } catch (error) {
          await writeChain(active)
          throw error
        }
      }
      if (active && owner && stillSelected && active.group !== next?.group) {
        if (
          active.previous
            ? owner.all?.includes(active.previous)
            : owner.type === 'URLTest'
        ) {
          await select(active.group, active.previous)
        }
      }
      await mutate(syncTrayProxySelection, {
        id: 'sync-tray-selection',
        errorNotice: false,
      }).catch((error) => showNotice.error(error))
    },
    { id: 'update-proxy-chain-runtime', errorNotice: false },
  )
}
