import {
  CheckCircleRounded,
  ErrorRounded,
  PublicRounded,
  RefreshRounded,
  WarningAmberRounded,
} from '@mui/icons-material'
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Divider,
  Stack,
  Typography,
} from '@mui/material'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { BaseDialog } from '@/components/base'
import type { AiServiceCheck, NodeAiCheckResult } from '@/services/bindings'
import { checkNodeAiUnlock } from '@/services/cmds'
import { errorDetail } from '@/services/notice-service'

interface NodeAiDialogProps {
  open: boolean
  nodeName: string
  onClose: () => void
}

function statusChipProps(status: string, t: (key: string) => string) {
  switch (status) {
    case 'Available':
      return {
        label: t('proxies.modals.nodeAi.status.available'),
        color: 'success' as const,
        icon: <CheckCircleRounded fontSize="small" />,
      }
    case 'Blocked':
      return {
        label: t('proxies.modals.nodeAi.status.blocked'),
        color: 'error' as const,
        icon: <ErrorRounded fontSize="small" />,
      }
    case 'Risky':
      return {
        label: t('proxies.modals.nodeAi.status.risky'),
        color: 'warning' as const,
        icon: <WarningAmberRounded fontSize="small" />,
      }
    default:
      return {
        label: t('proxies.modals.nodeAi.status.failed'),
        color: 'default' as const,
        icon: <ErrorRounded fontSize="small" />,
      }
  }
}

export const NodeAiDialog = ({
  open,
  nodeName,
  onClose,
}: NodeAiDialogProps) => {
  const { t } = useTranslation()
  const [loading, setLoading] = useState(false)
  const [result, setResult] = useState<NodeAiCheckResult | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const reqIdRef = useRef(0)

  const runCheck = useCallback(async () => {
    const reqId = ++reqIdRef.current
    setLoading(true)
    setErrorMsg(null)
    try {
      const data = await checkNodeAiUnlock(nodeName)
      if (reqId !== reqIdRef.current) return
      setResult(data)
    } catch (err) {
      if (reqId !== reqIdRef.current) return
      setErrorMsg(errorDetail(err) || String(err))
    } finally {
      if (reqId === reqIdRef.current) {
        setLoading(false)
      }
    }
  }, [nodeName])

  useEffect(() => {
    if (!open) return
    setResult(null)
    void runCheck()
    return () => {
      reqIdRef.current++
    }
  }, [open, runCheck])

  const locationText = [result?.country, result?.city]
    .filter(Boolean)
    .join(' · ')

  return (
    <BaseDialog
      open={open}
      title={t('proxies.modals.nodeAi.title')}
      contentSx={{ width: { xs: 360, sm: 460 }, userSelect: 'text' }}
      okBtn={t('shared.actions.close')}
      disableCancel
      onOk={onClose}
      onClose={onClose}
    >
      <Stack spacing={1.5}>
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 1,
          }}
        >
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="subtitle2" noWrap title={nodeName}>
              {nodeName}
              {result && result.resolved_node !== nodeName
                ? ` → ${result.resolved_node}`
                : ''}
            </Typography>
            <Typography variant="caption" color="text.secondary">
              {t('proxies.modals.nodeAi.isolatedHint')}
            </Typography>
          </Box>
          <Button
            size="small"
            variant="outlined"
            disabled={loading}
            startIcon={
              loading ? (
                <CircularProgress size={14} color="inherit" />
              ) : (
                <RefreshRounded fontSize="small" />
              )
            }
            onClick={() => void runCheck()}
            sx={{ flexShrink: 0 }}
          >
            {t('proxies.modals.nodeAi.recheck')}
          </Button>
        </Box>

        {errorMsg && <Alert severity="error">{errorMsg}</Alert>}

        {loading && !result && (
          <Stack
            direction="row"
            spacing={1.5}
            sx={{ py: 3, alignItems: 'center', justifyContent: 'center' }}
          >
            <CircularProgress size={20} />
            <Typography variant="body2" color="text.secondary">
              {t('proxies.modals.nodeAi.checking')}
            </Typography>
          </Stack>
        )}

        {result && (
          <>
            <Box
              sx={{
                p: 1.25,
                borderRadius: 1.5,
                border: '1px solid var(--divider-color)',
                bgcolor: 'action.hover',
              }}
            >
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                <PublicRounded fontSize="small" color="primary" />
                <Typography
                  variant="body2"
                  sx={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}
                >
                  {result.exit_ip ?? t('proxies.modals.nodeAi.exitIpFailed')}
                </Typography>
                {result.country_code && (
                  <Chip
                    size="small"
                    label={result.country_code}
                    variant="outlined"
                    sx={{ height: 20, fontSize: 11 }}
                  />
                )}
              </Stack>
              {(locationText || result.isp || result.asn) && (
                <Typography
                  variant="caption"
                  color="text.secondary"
                  sx={{ display: 'block', mt: 0.5 }}
                >
                  {[locationText, result.isp, result.asn]
                    .filter(Boolean)
                    .join(' · ')}
                </Typography>
              )}
            </Box>

            <Divider />

            <Stack spacing={1}>
              {result.ai_checks.map((item: AiServiceCheck) => {
                const chip = statusChipProps(item.status, t as (k: string) => string)
                return (
                  <Box
                    key={item.name}
                    sx={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 1,
                      py: 0.5,
                    }}
                  >
                    <Box sx={{ minWidth: 0 }}>
                      <Typography variant="body2" sx={{ fontWeight: 500 }}>
                        {item.name}
                      </Typography>
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        sx={{ display: 'block' }}
                      >
                        {[
                          item.region ? `${t('proxies.modals.nodeAi.region')}: ${item.region}` : null,
                          item.latency_ms != null ? `${item.latency_ms} ms` : null,
                          item.detail || null,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </Typography>
                    </Box>
                    <Chip
                      size="small"
                      color={chip.color}
                      icon={chip.icon}
                      label={chip.label}
                      variant="outlined"
                      sx={{ flexShrink: 0 }}
                    />
                  </Box>
                )
              })}
            </Stack>
          </>
        )}
      </Stack>
    </BaseDialog>
  )
}
