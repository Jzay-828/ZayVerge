import {
  AppsRounded,
  BlockRounded,
  BoltRounded,
  PublicRounded,
} from '@mui/icons-material'
import {
  Box,
  Button,
  CircularProgress,
  Divider,
  Snackbar,
  Typography,
  useTheme,
} from '@mui/material'
import { useLockFn } from 'ahooks'
import dayjs from 'dayjs'
import { useCallback, useImperativeHandle, useState, type Ref } from 'react'
import { useTranslation } from 'react-i18next'
import { closeConnection } from 'tauri-plugin-mihomo-api'

import { useAppRefreshers } from '@/providers/app-data-context'
import { showNotice } from '@/services/notice-service'
import parseTraffic from '@/utils/parse-traffic'
import {
  applyQuickRule,
  extractHostTarget,
  extractProcessTarget,
  isRuleEditConflict,
  resolvePrimaryProxyGroup,
  type QuickRuleTarget,
} from '@/utils/quick-rule'

export interface ConnectionDetailRef {
  open: (detail: IConnectionsItem, closed: boolean) => void
  close: () => void
}

export function ConnectionDetail({ ref }: { ref?: Ref<ConnectionDetailRef> }) {
  const [open, setOpen] = useState(false)
  const [detail, setDetail] = useState<IConnectionsItem | null>(null)
  const [closed, setClosed] = useState(false)
  const theme = useTheme()

  const onClose = useCallback(() => {
    setOpen(false)
    setDetail(null)
    setClosed(false)
  }, [])

  useImperativeHandle(ref, () => ({
    open: (detail: IConnectionsItem, closed: boolean) => {
      setOpen(true)
      setDetail(detail)
      setClosed(closed)
    },
    close: onClose,
  }))

  return (
    <Snackbar
      anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
      open={open}
      onClose={onClose}
      sx={{
        '.MuiSnackbarContent-root': {
          maxWidth: '520px',
          maxHeight: '480px',
          overflowY: 'auto',
          backgroundColor: theme.palette.background.paper,
          color: theme.palette.text.primary,
        },
      }}
      message={
        detail ? (
          <InnerConnectionDetail
            data={detail}
            closed={closed}
            onClose={onClose}
          />
        ) : null
      }
    />
  )
}

interface InnerProps {
  data: IConnectionsItem
  closed: boolean
  onClose?: () => void
}

const InnerConnectionDetail = ({ data, closed, onClose }: InnerProps) => {
  const { t } = useTranslation()
  const { metadata, rulePayload } = data
  const theme = useTheme()
  const chains = [...data.chains].reverse().join(' / ')
  const rule = rulePayload ? `${data.rule}(${rulePayload})` : data.rule
  const hostAddress =
    metadata.host || metadata.destinationIP || metadata.remoteDestination
  const host = `${hostAddress}:${metadata.destinationPort}`
  const Destination = metadata.destinationIP
    ? metadata.destinationIP
    : metadata.remoteDestination

  const information = [
    { label: t('connections.components.fields.host'), value: host },
    {
      label: t('shared.labels.downloaded'),
      value: parseTraffic(data.download).join(' '),
    },
    {
      label: t('shared.labels.uploaded'),
      value: parseTraffic(data.upload).join(' '),
    },
    {
      label: t('connections.components.fields.dlSpeed'),
      value: parseTraffic(data.curDownload ?? 0).join(' ') + '/s',
    },
    {
      label: t('connections.components.fields.ulSpeed'),
      value: parseTraffic(data.curUpload ?? 0).join(' ') + '/s',
    },
    {
      label: t('connections.components.fields.chains'),
      value: chains,
    },
    { label: t('connections.components.fields.rule'), value: rule },
    {
      label: t('connections.components.fields.process'),
      value: `${metadata.process}${metadata.processPath ? `(${metadata.processPath})` : ''}`,
    },
    {
      label: t('connections.components.fields.time'),
      value: dayjs(data.start).fromNow(),
    },
    {
      label: t('connections.components.fields.source'),
      value: `${metadata.sourceIP}:${metadata.sourcePort}`,
    },
    {
      label: t('connections.components.fields.destination'),
      value: Destination,
    },
    {
      label: t('connections.components.fields.destinationPort'),
      value: `${metadata.destinationPort}`,
    },
    {
      label: t('connections.components.fields.type'),
      value: `${metadata.type}(${metadata.network})`,
    },
  ]

  const { refreshRules } = useAppRefreshers()
  const [applyingRule, setApplyingRule] = useState(false)
  const hostTarget = extractHostTarget(
    metadata.host || metadata.destinationIP || metadata.remoteDestination,
  )
  const processTarget = extractProcessTarget(metadata.process)

  const handleQuickRule = useLockFn(
    async (target: QuickRuleTarget, mode: 'DIRECT' | 'PROXY' | 'REJECT') => {
      setApplyingRule(true)
      try {
        const policy =
          mode === 'PROXY' ? await resolvePrimaryProxyGroup() : mode
        const { ruleLine } = await applyQuickRule({
          target,
          policy,
          closeConnectionId: closed ? undefined : data.id,
        })
        await refreshRules()
        showNotice.success('connections.components.actions.ruleAdded', {
          rule: ruleLine,
        })
        onClose?.()
      } catch (error: any) {
        if (isRuleEditConflict(error)) {
          showNotice.error('connections.components.actions.ruleEditConflict')
        } else if (error?.message === 'NO_RULES_PROFILE') {
          showNotice.error('connections.components.actions.noRulesProfile')
        } else {
          showNotice.error(
            'connections.components.actions.ruleAddFailed',
            error,
          )
        }
      } finally {
        setApplyingRule(false)
      }
    },
  )

  const onDelete = useLockFn(async () => closeConnection(data.id))

  return (
    <Box sx={{ userSelect: 'text', color: theme.palette.text.secondary }}>
      {information.map((each) => (
        <div key={each.label}>
          <b>{each.label}</b>
          <span
            style={{
              wordBreak: 'break-all',
              color: theme.palette.text.primary,
            }}
          >
            : {each.value}
          </span>
        </div>
      ))}

      {(hostTarget || processTarget) && (
        <>
          <Divider sx={{ my: 1.25, borderColor: 'var(--cv-sep)' }} />
          <Typography
            variant="caption"
            sx={{
              display: 'block',
              mb: 0.75,
              fontWeight: 600,
              color: 'var(--cv-label-2)',
            }}
          >
            {t('connections.components.actions.quickRuleTitle')}
          </Typography>
          <Box
            className="zay-quick-rule-bar"
            sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75, mb: 1.25 }}
          >
            {hostTarget && (
              <>
                <Button
                  size="small"
                  variant="outlined"
                  disabled={applyingRule}
                  startIcon={
                    applyingRule ? (
                      <CircularProgress size={12} color="inherit" />
                    ) : (
                      <PublicRounded sx={{ fontSize: 15 }} />
                    )
                  }
                  onClick={() => handleQuickRule(hostTarget, 'DIRECT')}
                  sx={{
                    borderRadius: '999px',
                    fontSize: '12px',
                    py: 0.25,
                    px: 1.25,
                    textTransform: 'none',
                  }}
                >
                  {t('connections.components.actions.siteDirect')}
                </Button>
                <Button
                  size="small"
                  variant="outlined"
                  disabled={applyingRule}
                  startIcon={<BoltRounded sx={{ fontSize: 15 }} />}
                  onClick={() => handleQuickRule(hostTarget, 'PROXY')}
                  sx={{
                    borderRadius: '999px',
                    fontSize: '12px',
                    py: 0.25,
                    px: 1.25,
                    textTransform: 'none',
                  }}
                >
                  {t('connections.components.actions.siteProxy')}
                </Button>
                <Button
                  size="small"
                  variant="outlined"
                  color="error"
                  disabled={applyingRule}
                  startIcon={<BlockRounded sx={{ fontSize: 15 }} />}
                  onClick={() => handleQuickRule(hostTarget, 'REJECT')}
                  sx={{
                    borderRadius: '999px',
                    fontSize: '12px',
                    py: 0.25,
                    px: 1.25,
                    textTransform: 'none',
                  }}
                >
                  {t('connections.components.actions.siteReject')}
                </Button>
              </>
            )}
            {processTarget && (
              <>
                <Button
                  size="small"
                  variant="outlined"
                  disabled={applyingRule}
                  startIcon={<AppsRounded sx={{ fontSize: 15 }} />}
                  onClick={() => handleQuickRule(processTarget, 'DIRECT')}
                  sx={{
                    borderRadius: '999px',
                    fontSize: '12px',
                    py: 0.25,
                    px: 1.25,
                    textTransform: 'none',
                  }}
                >
                  {t('connections.components.actions.appDirect')}
                </Button>
                <Button
                  size="small"
                  variant="outlined"
                  disabled={applyingRule}
                  startIcon={<BoltRounded sx={{ fontSize: 15 }} />}
                  onClick={() => handleQuickRule(processTarget, 'PROXY')}
                  sx={{
                    borderRadius: '999px',
                    fontSize: '12px',
                    py: 0.25,
                    px: 1.25,
                    textTransform: 'none',
                  }}
                >
                  {t('connections.components.actions.appProxy')}
                </Button>
              </>
            )}
          </Box>
        </>
      )}

      {!closed && (
        <Box sx={{ textAlign: 'right' }}>
          <Button
            variant="contained"
            size="small"
            title={t('connections.components.actions.closeConnection')}
            onClick={() => {
              onDelete()
              onClose?.()
            }}
          >
            {t('connections.components.actions.closeConnection')}
          </Button>
        </Box>
      )}
    </Box>
  )
}
