import {
  AccessTimeOutlined,
  CancelOutlined,
  CheckCircleOutlined,
  ExpandLessRounded,
  ExpandMoreRounded,
  HelpOutlined,
  PendingOutlined,
  RefreshRounded,
  ShieldOutlined,
  VisibilityOffRounded,
  VisibilityRounded,
  WarningAmberRounded,
} from '@mui/icons-material'
import {
  Box,
  Button,
  Card,
  Chip,
  CircularProgress,
  Collapse,
  Divider,
  Grid,
  IconButton,
  Tooltip,
  Typography,
  alpha,
  useTheme,
} from '@mui/material'
import { Channel } from '@tauri-apps/api/core'
import { useLockFn } from 'ahooks'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { BaseEmpty, BasePage, LiquidGlassButton } from '@/components/base'
import { useClash } from '@/hooks/use-clash'
import {
  checkMediaUnlock,
  checkMediaUnlockItem,
  checkNetworkDiagnostics,
  getUnlockItems,
  type AiServiceCheck,
  type NetworkDiagnostics,
  type UnlockItem,
} from '@/services/cmds'
import { showNotice } from '@/services/notice-service'

const UNLOCK_RESULTS_STORAGE_KEY = 'clash_verge_unlock_results'
const DIAG_RESULTS_STORAGE_KEY = 'zayverge_network_diag_results'

const DEFAULT_AI_CHECKS: AiServiceCheck[] = [
  {
    name: 'Claude',
    status: 'Pending',
    region: null,
    latency_ms: null,
    detail: '',
    check_time: '',
  },
  {
    name: 'OpenAI / Codex',
    status: 'Pending',
    region: null,
    latency_ms: null,
    detail: '',
    check_time: '',
  },
  {
    name: 'Google Gemini',
    status: 'Pending',
    region: null,
    latency_ms: null,
    detail: '',
    check_time: '',
  },
  {
    name: 'GitHub / Copilot',
    status: 'Pending',
    region: null,
    latency_ms: null,
    detail: '',
    check_time: '',
  },
]

const STATUS_LABEL_KEYS: Record<string, string> = {
  Pending: 'tests.statuses.test.pending',
  Yes: 'tests.statuses.test.yes',
  No: 'tests.statuses.test.no',
  Failed: 'tests.statuses.test.failed',
  Risky: 'tests.statuses.test.risky',
  Completed: 'tests.statuses.test.completed',
  'Disallowed ISP': 'tests.statuses.test.disallowedIsp',
  'Originals Only': 'tests.statuses.test.originalsOnly',
  'No (IP Banned By Disney+)': 'tests.statuses.test.noDisney',
  'Unsupported Country/Region': 'tests.statuses.test.unsupportedRegion',
  'Failed (Network Connection)': 'tests.statuses.test.failedNetwork',
}

const AI_STATUS_LABEL_KEYS: Record<string, string> = {
  Available: 'tests.unlock.page.aiStatus.Available',
  Blocked: 'tests.unlock.page.aiStatus.Blocked',
  Risky: 'tests.unlock.page.aiStatus.Risky',
  Failed: 'tests.unlock.page.aiStatus.Failed',
  Pending: 'tests.unlock.page.aiStatus.Pending',
}

const IPV6_STATUS = {
  same: { label: 'tests.unlock.page.summary.ipv6Same', color: 'success' },
  different: {
    label: 'tests.unlock.page.summary.ipv6Different',
    color: 'warning',
  },
  unknown: { label: 'tests.unlock.page.summary.ipv6Unknown', color: 'default' },
} as const

const IPV6_ERROR_KEYS = {
  timeout: 'tests.unlock.page.summary.probeTimeout',
  network: 'tests.unlock.page.summary.probeNetwork',
  http: 'tests.unlock.page.summary.probeHttp',
  invalid_response: 'tests.unlock.page.summary.probeInvalid',
  no_ipv6: 'tests.unlock.page.summary.probeNoIpv6',
} as const

const normalizeUnlockName = (name: string) => name.trim().toLowerCase()
const getStatusPriority = (status: string) => (status === 'Pending' ? 0 : 1)
const mergeOptionalFields = (preferred: UnlockItem, fallback: UnlockItem) => ({
  ...preferred,
  region: preferred.region ?? fallback.region,
  check_time: preferred.check_time ?? fallback.check_time,
})

const dedupeUnlockItems = (items: UnlockItem[]) => {
  const map = new Map<string, UnlockItem>()

  items.forEach((item) => {
    const key = normalizeUnlockName(item.name)
    const existing = map.get(key)

    if (!existing) {
      map.set(key, item)
      return
    }

    const existingPriority = getStatusPriority(existing.status)
    const itemPriority = getStatusPriority(item.status)

    if (itemPriority > existingPriority) {
      map.set(key, mergeOptionalFields(item, existing))
      return
    }

    if (itemPriority < existingPriority) {
      map.set(key, mergeOptionalFields(existing, item))
      return
    }

    map.set(key, mergeOptionalFields(item, existing))
  })

  return Array.from(map.values())
}

const countryCodeToFlag = (code?: string | null) => {
  if (!code || code.length !== 2) return ''
  const upper = code.toUpperCase()
  return String.fromCodePoint(
    ...Array.from(upper).map((char) => 127397 + char.charCodeAt(0)),
  )
}

const maskIp = (ip?: string | null) => {
  if (!ip) return '--'
  if (ip.includes(':')) {
    const parts = ip.split(':')
    return `${parts.slice(0, 2).join(':')}:••••:${parts.slice(-1)[0]}`
  }
  const parts = ip.split('.')
  if (parts.length === 4) return `${parts[0]}.${parts[1]}.•••.${parts[3]}`
  return ip
}

const UnlockPage = () => {
  const { t } = useTranslation()
  const theme = useTheme()
  const { patchClash } = useClash()

  const [unlockItems, setUnlockItems] = useState<UnlockItem[]>([])
  const unlockItemsRef = useRef<UnlockItem[]>([])
  const [isCheckingAll, setIsCheckingAll] = useState(false)
  const [isCheckingDiag, setIsCheckingDiag] = useState(false)
  const [loadingItems, setLoadingItems] = useState<string[]>([])
  const [showTechDetails, setShowTechDetails] = useState(false)
  const [showExitIp, setShowExitIp] = useState(false)
  const [diagnostics, setDiagnostics] = useState<NetworkDiagnostics | null>(
    () => {
      try {
        const raw = localStorage.getItem(DIAG_RESULTS_STORAGE_KEY)
        if (!raw) return null
        const cached = JSON.parse(raw) as NetworkDiagnostics
        return Object.hasOwn(IPV6_STATUS, cached?.ipv6?.status) &&
          Array.isArray(cached.ai_checks)
          ? cached
          : null
      } catch {
        return null
      }
    },
  )

  const saveResultsToStorage = (items: UnlockItem[]) => {
    try {
      localStorage.setItem(UNLOCK_RESULTS_STORAGE_KEY, JSON.stringify(items))
    } catch (err) {
      console.error('Failed to save results to storage:', err)
    }
  }

  const saveDiagnosticsToStorage = (diag: NetworkDiagnostics) => {
    try {
      localStorage.setItem(DIAG_RESULTS_STORAGE_KEY, JSON.stringify(diag))
    } catch (err) {
      console.error('Failed to save diagnostics to storage:', err)
    }
  }

  useEffect(() => {
    let storedItems: UnlockItem[] = []
    try {
      const itemsJson = localStorage.getItem(UNLOCK_RESULTS_STORAGE_KEY)
      if (itemsJson) {
        storedItems = dedupeUnlockItems(JSON.parse(itemsJson) as UnlockItem[])
      }
    } catch (err) {
      console.error('Failed to load results from storage:', err)
    }

    void (async () => {
      try {
        const defaultItems = await getUnlockItems()
        const existingMap = new Map(
          storedItems.map((item) => [normalizeUnlockName(item.name), item]),
        )
        const mergedItems = defaultItems.map((item) => {
          const matchedItem = existingMap.get(normalizeUnlockName(item.name))
          return matchedItem ? { ...matchedItem, name: item.name } : item
        })

        const sortedItems = mergedItems.sort((a, b) =>
          a.name.localeCompare(b.name),
        )
        unlockItemsRef.current = sortedItems
        setUnlockItems(sortedItems)
      } catch (err: any) {
        console.error('Failed to get unlock items:', err)
      }
    })()
  }, [])

  const runDiagnosticsOnly = useLockFn(async () => {
    setIsCheckingDiag(true)
    try {
      const diag = await checkNetworkDiagnostics()
      setDiagnostics(diag)
      saveDiagnosticsToStorage(diag)
    } catch (err: any) {
      showNotice.error('tests.unlock.page.messages.detectionTimeout', err)
    } finally {
      setIsCheckingDiag(false)
    }
  })

  // 一键体检：并行执行网络/AI体检与流媒体解锁检测
  const checkAll = useLockFn(async () => {
    const onComplete = new Channel<UnlockItem>((result) => {
      const updatedItems = unlockItemsRef.current.map((item) =>
        item.name === result.name ? result : item,
      )
      unlockItemsRef.current = updatedItems
      setUnlockItems(updatedItems)
      setLoadingItems((items) => items.filter((name) => name !== result.name))
    })

    try {
      setIsCheckingAll(true)
      setLoadingItems(unlockItemsRef.current.map((item) => item.name))

      const diagPromise = runDiagnosticsOnly()
      const mediaPromise = checkMediaUnlock(onComplete).then((result) => {
        const sortedItems = result.sort((a, b) => a.name.localeCompare(b.name))
        unlockItemsRef.current = sortedItems
        setUnlockItems(sortedItems)
        saveResultsToStorage(sortedItems)
      })

      await Promise.all([diagPromise, mediaPromise])
    } catch (err: any) {
      showNotice.error('tests.unlock.page.messages.detectionTimeout', err)
      console.error('Failed to check media unlock:', err)
    } finally {
      const checkedNames = new Set(
        unlockItemsRef.current.map((item) => item.name),
      )
      setLoadingItems((prev) => prev.filter((name) => !checkedNames.has(name)))
      setIsCheckingAll(false)
    }
  })

  const checkSingleMedia = async (name: string) => {
    setLoadingItems((items) => [...items, name])
    try {
      const result = await checkMediaUnlockItem(name)
      const updatedItems = unlockItemsRef.current.map((item) =>
        item.name === name ? result : item,
      )

      unlockItemsRef.current = updatedItems
      setUnlockItems(updatedItems)
      saveResultsToStorage(updatedItems)
    } catch (err: any) {
      showNotice.error(
        'tests.unlock.page.messages.detectionFailedWithName',
        { name },
        err,
      )
      console.error(`Failed to check ${name}:`, err)
    } finally {
      setLoadingItems((items) => items.filter((item) => item !== name))
    }
  }

  const handleDisableIpv6 = useLockFn(async () => {
    try {
      await patchClash({ ipv6: false })
      showNotice.success('tests.unlock.page.messages.ipv6Disabled')
      await runDiagnosticsOnly()
    } catch (err: any) {
      showNotice.error(err)
    }
  })

  const formatAiDetail = (detail?: string) => {
    if (!detail) return ''
    if (detail === 'RegionNotSupported') {
      return t('tests.statuses.test.unsupportedRegion')
    }
    if (detail === 'NetworkError') {
      return t('tests.unlock.page.summary.probeNetwork')
    }
    if (detail.startsWith('TraceFailed')) {
      return t('tests.unlock.page.aiStatus.TraceFailed')
    }
    return detail
  }

  const getStatusColor = (status: string) => {
    if (status === 'Pending') return 'default'
    if (status === 'Yes' || status === 'Available') return 'success'
    if (status === 'No' || status === 'Blocked') return 'error'
    if (status === 'Soon' || status === 'Risky') return 'warning'
    if (status.includes('Failed')) return 'error'
    if (status === 'Completed') return 'info'
    if (
      status === 'Disallowed ISP' ||
      status === 'Unsupported Country/Region'
    ) {
      return 'error'
    }
    return 'default'
  }

  const getStatusIcon = (status: string) => {
    if (status === 'Pending') return <PendingOutlined />
    if (status === 'Yes' || status === 'Available')
      return <CheckCircleOutlined />
    if (status === 'No' || status === 'Blocked') return <CancelOutlined />
    if (status === 'Soon') return <AccessTimeOutlined />
    if (status === 'Risky') return <WarningAmberRounded />
    return <HelpOutlined />
  }

  const aiChecks = diagnostics?.ai_checks ?? DEFAULT_AI_CHECKS

  const aiStats = useMemo(() => {
    const total = aiChecks.length
    const ok = aiChecks.filter((item) => item.status === 'Available').length
    const hasRun = aiChecks.some((item) => item.status !== 'Pending')
    return { total, ok, hasRun }
  }, [aiChecks])

  const exitLabel = useMemo(() => {
    if (!diagnostics) return t('tests.unlock.page.summary.exitUnknown')
    if (!diagnostics.exit_ip) return t('tests.unlock.page.summary.exitFailed')
    if (!diagnostics.country_code && !diagnostics.country) {
      return t('tests.unlock.page.summary.exitReady')
    }
    const flag = countryCodeToFlag(diagnostics.country_code)
    const location = [
      diagnostics.country_code || diagnostics.country,
      diagnostics.city,
    ]
      .filter(Boolean)
      .join(' · ')
    return t('tests.unlock.page.summary.exitLocation', {
      location: `${flag ? `${flag} ` : ''}${location}`,
    })
  }, [diagnostics, t])

  const ipv6 = diagnostics?.ipv6
  const ipv6Errors =
    ipv6?.status === 'unknown'
      ? [
          ipv6.direct_error &&
            t('tests.unlock.page.summary.directProbe', {
              reason: t(IPV6_ERROR_KEYS[ipv6.direct_error]),
            }),
          ipv6.proxy_error &&
            t('tests.unlock.page.summary.proxyProbe', {
              reason: t(IPV6_ERROR_KEYS[ipv6.proxy_error]),
            }),
        ]
          .filter(Boolean)
          .join(' / ')
      : ''

  const isBusy = isCheckingAll || isCheckingDiag || loadingItems.length > 0

  return (
    <BasePage
      title={t('tests.unlock.page.title')}
      header={
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <LiquidGlassButton
            size="sm"
            variant="prominent"
            disabled={isBusy}
            onClick={checkAll}
          >
            <Box
              component="span"
              sx={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 0.75,
                whiteSpace: 'nowrap',
              }}
            >
              {isCheckingAll || isCheckingDiag ? (
                <CircularProgress size={14} color="inherit" />
              ) : (
                <RefreshRounded sx={{ fontSize: 16 }} />
              )}
              {isCheckingAll || isCheckingDiag
                ? t('tests.unlock.page.actions.testing')
                : t('tests.unlock.page.actions.checkupAll')}
            </Box>
          </LiquidGlassButton>
        </Box>
      }
    >
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        {/* 顶部极简健康摘要卡（默认说人话，技术详情按需展开） */}
        <Card variant="outlined" className="zay-checkup-summary">
          <Box sx={{ p: 0 }}>
            <Box
              sx={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 1.5,
                flexWrap: 'wrap',
              }}
            >
              <Box
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 1.25,
                  minWidth: 0,
                  flex: 1,
                }}
              >
                <ShieldOutlined
                  sx={{ color: 'var(--cv-label-2)', fontSize: 22 }}
                />
                <Box sx={{ minWidth: 0 }}>
                  <Typography
                    variant="subtitle1"
                    sx={{
                      fontWeight: 600,
                      fontSize: '0.96rem',
                      lineHeight: 1.35,
                    }}
                  >
                    {isCheckingDiag
                      ? t('tests.unlock.page.summary.runningTitle')
                      : diagnostics
                        ? t('tests.unlock.page.summary.checkedAt', {
                            time: diagnostics.check_time,
                          })
                        : t('tests.unlock.page.summary.idleTitle')}
                  </Typography>
                  <Box
                    sx={{
                      display: 'flex',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: 0.75,
                      mt: 0.75,
                    }}
                  >
                    <Chip
                      size="small"
                      variant="outlined"
                      color={
                        diagnostics && !diagnostics.exit_ip
                          ? 'error'
                          : 'default'
                      }
                      label={exitLabel}
                      sx={{ fontSize: '0.75rem' }}
                    />
                    {ipv6 && (
                      <Chip
                        size="small"
                        color={IPV6_STATUS[ipv6.status].color}
                        variant="outlined"
                        label={t(IPV6_STATUS[ipv6.status].label)}
                        sx={{ fontSize: '0.75rem' }}
                      />
                    )}
                    {aiStats.hasRun && (
                      <Chip
                        size="small"
                        color={
                          aiStats.ok === aiStats.total
                            ? 'success'
                            : aiStats.ok > 0
                              ? 'warning'
                              : 'error'
                        }
                        label={t('tests.unlock.page.summary.aiReady', {
                          ok: aiStats.ok,
                          total: aiStats.total,
                        })}
                        sx={{ fontWeight: 600, fontSize: '0.75rem' }}
                      />
                    )}
                  </Box>
                  {ipv6Errors && (
                    <Typography
                      variant="caption"
                      sx={{
                        display: 'block',
                        color: 'var(--cv-label-2)',
                        mt: 0.5,
                      }}
                    >
                      {ipv6Errors}
                    </Typography>
                  )}
                </Box>
              </Box>

              <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                {diagnostics?.ipv6.status === 'different' &&
                  diagnostics.ipv6_enabled_in_clash && (
                    <Button
                      size="small"
                      variant="outlined"
                      color="warning"
                      disabled={isCheckingDiag || isCheckingAll}
                      onClick={handleDisableIpv6}
                      sx={{
                        borderRadius: '999px',
                        textTransform: 'none',
                        fontSize: '0.78rem',
                      }}
                    >
                      {t('tests.unlock.page.actions.disableIpv6')}
                    </Button>
                  )}
                {diagnostics && (
                  <Button
                    size="small"
                    variant="text"
                    onClick={() => setShowTechDetails((prev) => !prev)}
                    endIcon={
                      showTechDetails ? (
                        <ExpandLessRounded fontSize="small" />
                      ) : (
                        <ExpandMoreRounded fontSize="small" />
                      )
                    }
                    sx={{
                      borderRadius: '999px',
                      textTransform: 'none',
                      fontSize: '0.78rem',
                      color: 'var(--cv-label-2)',
                    }}
                  >
                    {showTechDetails
                      ? t('tests.unlock.page.actions.hideDetails')
                      : t('tests.unlock.page.actions.showDetails')}
                  </Button>
                )}
              </Box>
            </Box>

            <Collapse in={showTechDetails && Boolean(diagnostics)}>
              {diagnostics && (
                <>
                  <Divider
                    sx={{
                      my: 1.25,
                      borderStyle: 'dashed',
                      borderColor: alpha(theme.palette.divider, 0.25),
                    }}
                  />
                  <Grid container spacing={1.25} columns={{ xs: 1, sm: 2 }}>
                    <Grid size={1}>
                      <Box
                        sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}
                      >
                        <Typography variant="caption">
                          {t('tests.unlock.page.summary.detailsExitIp')}：
                          <Box
                            component="span"
                            sx={{
                              color: 'var(--cv-label)',
                              fontFamily: 'var(--cv-font-mono)',
                            }}
                          >
                            {showExitIp
                              ? diagnostics.exit_ip || '--'
                              : maskIp(diagnostics.exit_ip)}
                          </Box>
                        </Typography>
                        {diagnostics.exit_ip && (
                          <IconButton
                            size="small"
                            onClick={() => setShowExitIp((v) => !v)}
                            sx={{ p: 0.25 }}
                          >
                            {showExitIp ? (
                              <VisibilityOffRounded sx={{ fontSize: 14 }} />
                            ) : (
                              <VisibilityRounded sx={{ fontSize: 14 }} />
                            )}
                          </IconButton>
                        )}
                      </Box>
                    </Grid>
                    <Grid size={1}>
                      <Typography variant="caption">
                        {t('tests.unlock.page.summary.detailsIsp')}：
                        <Box component="span" sx={{ color: 'var(--cv-label)' }}>
                          {[diagnostics.isp, diagnostics.asn]
                            .filter(Boolean)
                            .join(' · ') || '--'}
                        </Box>
                      </Typography>
                    </Grid>
                    <Grid size={1}>
                      <Typography variant="caption">
                        {t('tests.unlock.page.summary.detailsIpv6')}：
                        <Box component="span" sx={{ color: 'var(--cv-label)' }}>
                          {diagnostics.ipv6_enabled_in_clash
                            ? t('tests.unlock.page.summary.enabled')
                            : t('tests.unlock.page.summary.disabled')}
                        </Box>
                      </Typography>
                    </Grid>
                    <Grid size={1}>
                      <Typography variant="caption">
                        {t('tests.unlock.page.summary.detailsDns')}：
                        <Box component="span" sx={{ color: 'var(--cv-label)' }}>
                          {diagnostics.dns_enhanced_mode || '--'}
                        </Box>
                        {' · '}
                        {t('tests.unlock.page.summary.detailsTun')}：
                        <Box component="span" sx={{ color: 'var(--cv-label)' }}>
                          {diagnostics.tun_enabled
                            ? t('tests.unlock.page.summary.enabled')
                            : t('tests.unlock.page.summary.disabled')}
                        </Box>
                      </Typography>
                    </Grid>
                  </Grid>
                  {ipv6?.status === 'different' && (
                    <Typography variant="caption" sx={{ display: 'block' }}>
                      {t('tests.unlock.page.summary.detailsDirectIpv6')}：
                      {maskIp(ipv6.direct_ipv6)}
                    </Typography>
                  )}
                  <Typography
                    variant="caption"
                    sx={{ color: 'var(--cv-label-2)' }}
                  >
                    {t('tests.unlock.page.summary.detailsComparison')}
                  </Typography>
                </>
              )}
            </Collapse>
          </Box>
        </Card>

        {/* AI 平台专项检测区 */}
        <Box>
          <Typography
            variant="caption"
            sx={{
              display: 'block',
              mb: 1,
              ml: 0.5,
              fontWeight: 600,
              fontSize: '0.8rem',
              color: 'var(--cv-label-2)',
            }}
          >
            {t('tests.unlock.page.sections.ai')}
          </Typography>
          <Grid container spacing={1.5} columns={{ xs: 1, sm: 2, md: 4 }}>
            {aiChecks.map((item) => (
              <Grid size={1} key={item.name}>
                <Card
                  variant="outlined"
                  sx={{
                    height: '100%',
                    display: 'flex',
                    flexDirection: 'column',
                  }}
                >
                  <Box sx={{ p: 1.3, flex: 1 }}>
                    <Box
                      sx={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                      }}
                    >
                      <Typography
                        variant="subtitle1"
                        sx={{ fontWeight: 600, fontSize: '0.96rem' }}
                      >
                        {item.name}
                      </Typography>
                      <Tooltip title={t('tests.components.item.actions.test')}>
                        <span>
                          <Button
                            size="small"
                            variant="outlined"
                            color="primary"
                            disabled={isCheckingDiag || isCheckingAll}
                            sx={{
                              minWidth: '30px',
                              width: '30px',
                              height: '30px',
                              borderRadius: '50%',
                            }}
                            onClick={runDiagnosticsOnly}
                          >
                            <RefreshRounded
                              sx={{
                                fontSize: 16,
                                animation: isCheckingDiag
                                  ? 'spin 1s linear infinite'
                                  : 'none',
                                '@keyframes spin': {
                                  '0%': { transform: 'rotate(0deg)' },
                                  '100%': { transform: 'rotate(360deg)' },
                                },
                              }}
                            />
                          </Button>
                        </span>
                      </Tooltip>
                    </Box>

                    <Box
                      sx={{
                        display: 'flex',
                        alignItems: 'center',
                        flexWrap: 'wrap',
                        gap: 0.75,
                      }}
                    >
                      <Chip
                        label={t(
                          AI_STATUS_LABEL_KEYS[item.status] ?? item.status,
                        )}
                        color={getStatusColor(item.status)}
                        size="small"
                        icon={getStatusIcon(item.status)}
                        sx={{
                          fontWeight:
                            item.status === 'Pending' ? 'normal' : 'bold',
                        }}
                      />
                      {item.region && (
                        <Chip
                          label={item.region}
                          size="small"
                          variant="outlined"
                          color="info"
                        />
                      )}
                      {item.latency_ms != null && (
                        <Chip
                          label={`${item.latency_ms} ms`}
                          size="small"
                          variant="outlined"
                        />
                      )}
                    </Box>
                  </Box>

                  <Divider
                    sx={{
                      borderStyle: 'dashed',
                      borderColor: alpha(theme.palette.divider, 0.2),
                      mx: 1,
                    }}
                  />

                  <Box
                    sx={{
                      px: 1.5,
                      py: 0.2,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 1,
                    }}
                  >
                    <Typography
                      variant="caption"
                      noWrap
                      sx={{
                        fontSize: '0.7rem',
                        color: 'var(--cv-label-2)',
                        minWidth: 0,
                      }}
                    >
                      {item.status !== 'Pending' && item.status !== 'Available'
                        ? formatAiDetail(item.detail)
                        : ''}
                    </Typography>
                    <Typography
                      variant="caption"
                      sx={{
                        display: 'block',
                        fontSize: '0.7rem',
                        textAlign: 'right',
                        flexShrink: 0,
                      }}
                    >
                      {item.check_time || '-- --'}
                    </Typography>
                  </Box>
                </Card>
              </Grid>
            ))}
          </Grid>
        </Box>

        {/* 流媒体解锁区 */}
        <Box>
          <Typography
            variant="caption"
            sx={{
              display: 'block',
              mb: 1,
              ml: 0.5,
              fontWeight: 600,
              fontSize: '0.8rem',
              color: 'var(--cv-label-2)',
            }}
          >
            {t('tests.unlock.page.sections.media')}
          </Typography>
          {unlockItems.length === 0 ? (
            <Box
              sx={{
                display: 'flex',
                justifyContent: 'center',
                alignItems: 'center',
                py: 6,
              }}
            >
              <BaseEmpty textKey="tests.unlock.page.empty" />
            </Box>
          ) : (
            <Grid container spacing={1.5} columns={{ xs: 1, sm: 2, md: 3 }}>
              {unlockItems.map((item) => (
                <Grid size={1} key={item.name}>
                  <Card
                    variant="outlined"
                    sx={{
                      height: '100%',
                      display: 'flex',
                      flexDirection: 'column',
                    }}
                  >
                    <Box sx={{ p: 1.3, flex: 1 }}>
                      <Box
                        sx={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                        }}
                      >
                        <Typography
                          variant="subtitle1"
                          sx={{
                            fontWeight: 600,
                            fontSize: '0.96rem',
                          }}
                        >
                          {item.name}
                        </Typography>
                        <Tooltip title={t('tests.components.item.actions.test')}>
                          <span>
                            <Button
                              size="small"
                              variant="outlined"
                              color="primary"
                              disabled={
                                loadingItems.includes(item.name) ||
                                isCheckingAll
                              }
                              sx={{
                                minWidth: '30px',
                                width: '30px',
                                height: '30px',
                                borderRadius: '50%',
                              }}
                              onClick={() => checkSingleMedia(item.name)}
                            >
                              <RefreshRounded
                                sx={{
                                  fontSize: 16,
                                  animation: loadingItems.includes(item.name)
                                    ? 'spin 1s linear infinite'
                                    : 'none',
                                  '@keyframes spin': {
                                    '0%': { transform: 'rotate(0deg)' },
                                    '100%': { transform: 'rotate(360deg)' },
                                  },
                                }}
                              />
                            </Button>
                          </span>
                        </Tooltip>
                      </Box>

                      <Box
                        sx={{
                          display: 'flex',
                          alignItems: 'center',
                          flexWrap: 'wrap',
                          gap: 0.75,
                        }}
                      >
                        <Chip
                          label={t(
                            STATUS_LABEL_KEYS[item.status] ?? item.status,
                          )}
                          color={getStatusColor(item.status)}
                          size="small"
                          icon={getStatusIcon(item.status)}
                          sx={{
                            fontWeight:
                              item.status === 'Pending' ? 'normal' : 'bold',
                          }}
                        />

                        {item.region && (
                          <Chip
                            label={item.region}
                            size="small"
                            variant="outlined"
                            color="info"
                          />
                        )}
                      </Box>
                    </Box>

                    <Divider
                      sx={{
                        borderStyle: 'dashed',
                        borderColor: alpha(theme.palette.divider, 0.2),
                        mx: 1,
                      }}
                    />

                    <Box sx={{ px: 1.5, py: 0.2 }}>
                      <Typography
                        variant="caption"
                        sx={{
                          display: 'block',
                          fontSize: '0.7rem',
                          textAlign: 'right',
                        }}
                      >
                        {item.check_time || '-- --'}
                      </Typography>
                    </Box>
                  </Card>
                </Grid>
              ))}
            </Grid>
          )}
        </Box>
      </Box>
    </BasePage>
  )
}

export default UnlockPage
