import { LanOutlined, LanRounded, WarningRounded } from '@mui/icons-material'
import { Box, Typography } from '@mui/material'
import { useLockFn } from 'ahooks'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  BaseDialog,
  BasePage,
  LiquidGlassButton,
  LiquidSegmented,
  TooltipIcon,
} from '@/components/base'
import { ProviderButton } from '@/components/proxy/provider-button'
import { ProxyGroups } from '@/components/proxy/proxy-groups'
import { useProfiles } from '@/hooks/use-profiles'
import {
  useAppRefreshers,
  useClashConfigData,
} from '@/providers/app-data-context'
import { getRuntimeProxyChainConfig, patchClashMode } from '@/services/cmds'
import { mutate } from '@/services/mutate'
import { showNotice } from '@/services/notice-service'
import { applyProxyChain, type ChainTarget } from '@/services/proxy-chain'
import { revalidateQuery, useQuery } from '@/services/query-client'

const MODES = ['rule', 'global', 'direct'] as const
type Mode = (typeof MODES)[number]
const MODE_SET = new Set<string>(MODES)
const isMode = (value: unknown): value is Mode =>
  typeof value === 'string' && MODE_SET.has(value)

const ProxyPage = () => {
  const { t } = useTranslation()

  // 从 localStorage 恢复链式代理按钮状态
  const [isChainMode, setIsChainMode] = useState(() => {
    try {
      const saved = localStorage.getItem('proxy-chain-mode-enabled')
      return saved === 'true'
    } catch {
      return false
    }
  })
  const [chainConfirmOpen, setChainConfirmOpen] = useState(false)

  const { clashConfig } = useClashConfigData()
  const { refreshClashConfig, refreshProxy } = useAppRefreshers()
  const { profiles } = useProfiles()
  const [changingChain, setChangingChain] = useState(false)
  const { data: applied, refetch: refreshChain } = useQuery({
    queryKey: ['getRuntimeProxyChainConfig', profiles?.current],
    queryFn: getRuntimeProxyChainConfig,
    enabled: isChainMode,
    refetchInterval: 15000,
  })

  const normalizedMode = clashConfig?.mode?.toLowerCase()
  const curMode = isMode(normalizedMode) ? normalizedMode : undefined
  const chainWarning = t('proxies.page.chain.warning')

  const onChangeMode = useLockFn(async (mode: Mode) => {
    try {
      // patchClashMode 在后端 PATCH 失败时会 reject，需提示用户而非静默失败
      await mutate(() => patchClashMode(mode), {
        id: 'patch-clash-mode',
        errorNotice: false,
      })
      await refreshClashConfig()
    } catch (error) {
      showNotice.error(error)
    }
  })

  const applyChainMode = (enabled: boolean) => {
    setIsChainMode(enabled)
    localStorage.setItem('proxy-chain-mode-enabled', enabled.toString())
  }

  const updateChain = useLockFn(async (target: ChainTarget | null) => {
    setChangingChain(true)
    try {
      await applyProxyChain(target)
      return true
    } catch (error) {
      showNotice.error(
        target
          ? 'proxies.page.chain.connectFailed'
          : 'proxies.page.chain.disconnectFailed',
        error,
      )
      return false
    } finally {
      await Promise.allSettled([
        refreshChain(),
        refreshProxy(),
        revalidateQuery(['getRuntimeConfig']),
      ])
      setChangingChain(false)
    }
  })

  const onExitChainMode = useLockFn(async () => {
    if (await updateChain(null)) applyChainMode(false)
  })

  const onToggleChainMode = () => {
    if (isChainMode) onExitChainMode().catch(() => {})
    else setChainConfirmOpen(true)
  }

  useEffect(() => {
    if (normalizedMode && !isMode(normalizedMode)) {
      onChangeMode('rule').catch(() => {})
    }
  }, [normalizedMode, onChangeMode])

  return (
    <BasePage
      full
      contentStyle={{ height: '100%' }}
      title={
        isChainMode ? (
          <Box
            component="span"
            data-tauri-drag-region="true"
            sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75 }}
          >
            {t('proxies.page.title.chainMode')}
            <TooltipIcon
              title={chainWarning}
              icon={WarningRounded}
              color="warning"
              sx={{ p: 0.25 }}
            />
          </Box>
        ) : (
          t('proxies.page.title.default')
        )
      }
      header={
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <ProviderButton />

          <LiquidSegmented
            size="sm"
            options={MODES.map((mode) => ({
              value: mode,
              disabled: changingChain,
              label: t(`proxies.page.modes.${mode}`),
            }))}
            value={curMode ?? 'rule'}
            onChange={(mode) => onChangeMode(mode).catch(() => {})}
          />

          <LiquidGlassButton
            size="sm"
            variant={isChainMode ? 'prominent' : 'glass'}
            onClick={onToggleChainMode}
            disabled={changingChain}
            style={{ marginLeft: 4 }}
            icon={
              isChainMode ? (
                <LanRounded fontSize="small" />
              ) : (
                <LanOutlined fontSize="small" />
              )
            }
          >
            {t('proxies.page.actions.toggleChain')}
          </LiquidGlassButton>
        </Box>
      }
    >
      <ProxyGroups
        mode={curMode ?? 'rule'}
        isChainMode={isChainMode}
        chain={{ applied, changing: changingChain, update: updateChain }}
        onExitChainMode={onExitChainMode}
      />
      <BaseDialog
        open={chainConfirmOpen}
        title={t('proxies.page.actions.toggleChain')}
        okBtn={t('proxies.page.chain.confirmEnable')}
        cancelBtn={t('proxies.page.chain.keepDisabled')}
        contentSx={{ width: { xs: 320, sm: 420 } }}
        onCancel={() => setChainConfirmOpen(false)}
        onClose={() => setChainConfirmOpen(false)}
        onOk={() => {
          setChainConfirmOpen(false)
          applyChainMode(true)
        }}
      >
        <Typography variant="body2">{chainWarning}</Typography>
      </BaseDialog>
    </BasePage>
  )
}

export default ProxyPage
