import {
  LocationOnOutlined,
  RefreshOutlined,
  VisibilityOffOutlined,
  VisibilityOutlined,
} from '@mui/icons-material'
import {
  alpha,
  Box,
  Button,
  Divider,
  FormControlLabel,
  IconButton,
  Skeleton,
  Tooltip,
  Typography,
} from '@mui/material'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { useEffect } from 'foxact/use-abortable-effect'
import { useIntersection } from 'foxact/use-intersection'
import { useLocalStorage } from 'foxact/use-local-storage'
import type { XOR } from 'foxts/ts-xor'
import {
  forwardRef,
  memo,
  useCallback,
  useEffectEvent,
  useMemo,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'

import { Switch } from '@/components/base'
import { getIpInfo } from '@/services/api'
import { useQuery } from '@/services/query-client'
import getSystem from '@/utils/get-system'

import { EnhancedCard } from './enhanced-card'

const IP_REFRESH_SECONDS = 300
const COUNTDOWN_TICK_INTERVAL = 5_000
const IP_INFO_CACHE_KEY = 'cv_ip_info_cache'

const InfoRow = memo(({ label, value }: { label: string; value?: string }) => {
  const displayValue = value || 'Unknown'
  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 1.5,
        py: 0.55,
        minHeight: 26,
      }}
    >
      <Typography
        variant="body2"
        color="text.secondary"
        sx={{
          flexShrink: 0,
          fontSize: '0.8rem',
          lineHeight: 1.35,
        }}
      >
        {label}
      </Typography>
      <Tooltip title={displayValue} placement="top-end" arrow>
        <Typography
          variant="body2"
          sx={{
            fontWeight: 500,
            fontSize: '0.8rem',
            lineHeight: 1.35,
            textAlign: 'right',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            minWidth: 0,
          }}
        >
          {displayValue}
        </Typography>
      </Tooltip>
    </Box>
  )
})

const getCountryFlag = (countryCode: string | undefined) => {
  if (!countryCode) return ''
  const codePoints = countryCode
    .toUpperCase()
    .split('')
    .map((char) => 127397 + char.charCodeAt(0))
  return String.fromCodePoint(...codePoints)
}

type CountDownState = XOR<
  {
    type: 'countdown'
    remainingSeconds: number
  },
  {
    type: 'revalidating'
  }
>

const IPInfoCardContainer = forwardRef<HTMLElement, React.PropsWithChildren>(
  ({ children }, ref) => {
    const { t } = useTranslation()
    const { refetch: mutate } = useIPInfo()

    return (
      <EnhancedCard
        title={t('home.components.ipInfo.title')}
        icon={<LocationOnOutlined />}
        iconColor="info"
        ref={ref}
        action={
          <IconButton size="small" onClick={() => mutate()}>
            <RefreshOutlined />
          </IconButton>
        }
      >
        {children}
      </EnhancedCard>
    )
  },
)

export const IpInfoCard = () => {
  const { t } = useTranslation()
  const [showIp, setShowIp] = useState(false)
  const [autoRefresh, setAutoRefresh] = useLocalStorage(
    'ip-info-auto-refresh',
    true,
  )
  const appWindow = useMemo(() => getCurrentWebviewWindow(), [])

  // Once intersected, the card stays eligible for refresh until unmount.
  const [containerRef, hasIntersected, _resetIntersected] = useIntersection({
    rootMargin: '0px',
  })

  const [countdown, setCountdown] = useState<CountDownState>({
    type: 'countdown',
    remainingSeconds: IP_REFRESH_SECONDS,
  })

  const { data: ipInfo, error, isLoading, refetch: mutate } = useIPInfo()

  const onCountdownTick = useEffectEvent(async () => {
    const now = Date.now()
    const ts = ipInfo?.lastFetchTs
    if (!ts) {
      return
    }

    const elapsed = Math.floor((now - ts) / 1000)
    const remaining = IP_REFRESH_SECONDS - elapsed

    if (remaining <= 0) {
      if (
        hasIntersected &&
        navigator.onLine &&
        countdown.type !== 'revalidating' &&
        (await appWindow.isVisible())
      ) {
        setCountdown({ type: 'revalidating' })
        try {
          await mutate()
        } finally {
          setCountdown({
            type: 'countdown',
            remainingSeconds: IP_REFRESH_SECONDS,
          })
        }
      } else {
        // Keep the expired state so the next eligible tick refreshes immediately.
      }
    } else {
      setCountdown({
        type: 'countdown',
        remainingSeconds: remaining,
      })
    }
  })

  useEffect(() => {
    if (!autoRefresh) return

    let timer: number | null = null

    // Prefer DOM intersection state; Tauri visibility is unreliable on some platforms.
    if (hasIntersected) {
      console.debug(
        'IP info card has entered the viewport, starting the countdown interval.',
      )
      timer = window.setInterval(onCountdownTick, COUNTDOWN_TICK_INTERVAL)
    } else {
      console.debug(
        'IP info card has not yet entered the viewport, no counting down.',
      )
    }

    document.addEventListener('visibilitychange', onVisibilityChange)
    // Best-effort power saving; see https://github.com/tauri-apps/tauri/issues/10592.
    function onVisibilityChange() {
      if (document.hidden) {
        console.debug('Document hidden, pause the interval')
        if (timer != null) {
          clearInterval(timer)
          timer = null
        }
      } else if (hasIntersected) {
        console.debug('Document visible, resume the interval')
        if (timer == null) {
          timer = window.setInterval(onCountdownTick, COUNTDOWN_TICK_INTERVAL)
        }
      } else {
        console.debug(
          'Document visible, but IP info card has never entered the viewport, not even once, not starting the interval.',
        )
      }
    }

    return () => {
      if (timer != null) clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [autoRefresh, hasIntersected])

  const toggleShowIp = useCallback(() => {
    setShowIp((prev) => !prev)
  }, [])

  let mainElement: React.ReactElement

  switch (true) {
    case isLoading:
      mainElement = (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          <Skeleton
            variant="rounded"
            width="100%"
            height={42}
            sx={{ borderRadius: 'var(--cv-r-md)' }}
          />
          <Skeleton variant="text" width="100%" height={24} />
          <Skeleton variant="text" width="100%" height={24} />
          <Skeleton variant="text" width="100%" height={24} />
          <Skeleton variant="text" width="100%" height={24} />
        </Box>
      )
      break
    case !!error:
      mainElement = (
        <Box
          sx={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            height: '100%',
            color: 'error.main',
          }}
        >
          <Typography variant="body1" color="error">
            {error instanceof Error
              ? error.message
              : t('home.components.ipInfo.errors.load')}
          </Typography>
          <Button onClick={() => mutate()} sx={{ mt: 2 }}>
            {t('shared.actions.retry')}
          </Button>
        </Box>
      )
      break
    default: // Normal render
      mainElement = (
        <Box sx={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
          {/* Hero summary bar: Flag + Country + ASN on left, IP + eye toggle on right */}
          <Box
            sx={(theme) => ({
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 1.5,
              px: 1.5,
              py: 0.9,
              mb: 1,
              borderRadius: 'var(--cv-r-md)',
              bgcolor:
                theme.palette.mode === 'dark'
                  ? alpha(theme.palette.common.white, 0.05)
                  : alpha(theme.palette.common.black, 0.032),
              border: `1px solid ${
                theme.palette.mode === 'dark'
                  ? alpha(theme.palette.common.white, 0.07)
                  : alpha(theme.palette.common.black, 0.05)
              }`,
            })}
          >
            <Box
              sx={{
                display: 'flex',
                alignItems: 'center',
                gap: 0.9,
                minWidth: 0,
                flex: '1 1 auto',
              }}
            >
              <Box
                component="span"
                sx={{
                  fontSize: '1.4rem',
                  lineHeight: 1,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: 24,
                  flexShrink: 0,
                  fontFamily:
                    getSystem() === 'windows'
                      ? '"twemoji mozilla", sans-serif'
                      : 'sans-serif',
                }}
              >
                {getCountryFlag(ipInfo?.country_code)}
              </Box>
              <Tooltip
                title={
                  ipInfo?.country || t('home.components.ipInfo.labels.unknown')
                }
                placement="top-start"
                arrow
              >
                <Typography
                  variant="subtitle1"
                  sx={{
                    fontWeight: 600,
                    fontSize: '0.94rem',
                    lineHeight: 1.25,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    minWidth: 0,
                  }}
                >
                  {ipInfo?.country ||
                    t('home.components.ipInfo.labels.unknown')}
                </Typography>
              </Tooltip>
              {ipInfo?.asn && (
                <Box
                  component="span"
                  sx={(theme) => ({
                    flexShrink: 0,
                    px: 0.75,
                    py: 0.15,
                    borderRadius: '999px',
                    fontFamily: 'monospace',
                    fontSize: '0.7rem',
                    fontWeight: 600,
                    lineHeight: 1.4,
                    color: theme.palette.text.secondary,
                    bgcolor:
                      theme.palette.mode === 'dark'
                        ? alpha(theme.palette.common.white, 0.08)
                        : alpha(theme.palette.common.black, 0.055),
                  })}
                >
                  AS{ipInfo.asn}
                </Box>
              )}
            </Box>

            <Box
              sx={{
                display: 'flex',
                alignItems: 'center',
                gap: 0.35,
                flexShrink: 0,
                maxWidth: '50%',
                minWidth: 0,
              }}
            >
              <Tooltip
                title={showIp && ipInfo?.ip ? ipInfo.ip : ''}
                placement="top-end"
                arrow
              >
                <Typography
                  variant="body2"
                  sx={{
                    fontFamily: 'monospace',
                    fontSize: '0.78rem',
                    fontWeight: 500,
                    letterSpacing: showIp ? '0' : '0.06em',
                    color: showIp ? 'text.primary' : 'text.secondary',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    userSelect: showIp ? 'text' : 'none',
                  }}
                >
                  {showIp ? ipInfo?.ip || 'N/A' : '••••••••••'}
                </Typography>
              </Tooltip>
              <IconButton
                size="small"
                onClick={toggleShowIp}
                sx={{ p: 0.35, color: 'text.secondary' }}
              >
                {showIp ? (
                  <VisibilityOffOutlined sx={{ fontSize: 16 }} />
                ) : (
                  <VisibilityOutlined sx={{ fontSize: 16 }} />
                )}
              </IconButton>
            </Box>
          </Box>

          {/* Clean full-width aligned detail rows */}
          <Box sx={{ flex: 1, display: 'flex', flexDirection: 'column', px: 0.25 }}>
            <InfoRow
              label={t('home.components.ipInfo.labels.isp')}
              value={ipInfo?.organization}
            />
            <Divider sx={{ opacity: 0.55 }} />
            <InfoRow
              label={t('home.components.ipInfo.labels.org')}
              value={ipInfo?.asn_organization}
            />
            <Divider sx={{ opacity: 0.55 }} />
            <InfoRow
              label={t('home.components.ipInfo.labels.location')}
              value={[ipInfo?.city, ipInfo?.region].filter(Boolean).join(', ')}
            />
            <Divider sx={{ opacity: 0.55 }} />
            <InfoRow
              label={t('home.components.ipInfo.labels.timezone')}
              value={ipInfo?.timezone}
            />
          </Box>

          {/* Footer: auto-refresh toggle + coordinates */}
          <Box
            sx={{
              mt: 'auto',
              pt: 1,
              borderTop: 1,
              borderColor: 'divider',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 1.5,
            }}
          >
            <FormControlLabel
              sx={{
                m: 0,
                gap: 0.75,
                flexShrink: 0,
                '& .MuiFormControlLabel-label': {
                  lineHeight: 1,
                },
              }}
              control={
                <Switch
                  size="small"
                  checked={autoRefresh}
                  onChange={(_, checked) => setAutoRefresh(checked)}
                />
              }
              label={
                <Typography
                  variant="caption"
                  color="text.secondary"
                  sx={{ fontSize: '0.74rem' }}
                >
                  {t('home.components.ipInfo.labels.autoRefresh')}
                  {autoRefresh &&
                    (countdown.type === 'countdown'
                      ? `: ${countdown.remainingSeconds}s`
                      : '...')}
                </Typography>
              }
            />
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{
                fontFamily: 'monospace',
                fontSize: '0.72rem',
                textOverflow: 'ellipsis',
                overflow: 'hidden',
                whiteSpace: 'nowrap',
              }}
            >
              {`${ipInfo?.country_code ?? 'N/A'} · ${ipInfo?.longitude?.toFixed(2) ?? 'N/A'}, ${ipInfo?.latitude?.toFixed(2) ?? 'N/A'}`}
            </Typography>
          </Box>
        </Box>
      )
  }

  return (
    <IPInfoCardContainer ref={containerRef}>{mainElement}</IPInfoCardContainer>
  )
}

function useIPInfo() {
  return useQuery({
    queryKey: [IP_INFO_CACHE_KEY],
    queryFn: getIpInfo,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: 1,
    retryDelay: 30_000,
  })
}
