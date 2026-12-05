import {
  ComputerRounded,
  HelpOutlineRounded,
  TroubleshootRounded,
} from '@mui/icons-material'
import { Box, Fade, Tooltip, Typography } from '@mui/material'
import { FC, memo, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { LiquidSegmented } from '@/components/base'
import ProxyControlSwitches from '@/components/shared/proxy-control-switches'
import { useSystemProxyState } from '@/hooks/use-system-proxy-state'
import { useSystemState } from '@/hooks/use-system-state'
import { useVerge } from '@/hooks/use-verge'
import { showNotice } from '@/services/notice-service'

const LOCAL_STORAGE_TAB_KEY = 'clash-verge-proxy-active-tab'

interface TabDescriptionProps {
  description: string
  tooltipTitle: string
}

const TabDescription: FC<TabDescriptionProps> = memo(
  ({ description, tooltipTitle }) => (
    <Fade in={true} timeout={200}>
      <Typography
        variant="caption"
        component="div"
        sx={{
          width: '95%',
          textAlign: 'center',
          color: 'text.secondary',
          p: 0.8,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 0.5,
          wordBreak: 'break-word',
          hyphens: 'auto',
        }}
      >
        {description}
        <Tooltip title={tooltipTitle}>
          <HelpOutlineRounded
            sx={{ fontSize: 14, opacity: 0.7, flexShrink: 0 }}
          />
        </Tooltip>
      </Typography>
    </Fade>
  ),
)

export const ProxyTunCard: FC = () => {
  const { t } = useTranslation()
  const [activeTab, setActiveTab] = useState<'system' | 'tun'>(() =>
    localStorage.getItem(LOCAL_STORAGE_TAB_KEY) === 'tun' ? 'tun' : 'system',
  )

  const { verge } = useVerge()
  const { isTunModeAvailable } = useSystemState()
  const { indicator: systemProxyIndicator } = useSystemProxyState()

  const { enable_tun_mode } = verge ?? {}

  const handleError = (err: unknown) => {
    showNotice.error(err)
  }

  const handleTabChange = (tab: 'system' | 'tun') => {
    setActiveTab(tab)
    localStorage.setItem(LOCAL_STORAGE_TAB_KEY, tab)
  }

  const options = useMemo(
    () => [
      {
        value: 'system' as const,
        label: t('settings.sections.system.toggles.systemProxy'),
        icon: <ComputerRounded fontSize="small" />,
        indicator: systemProxyIndicator,
      },
      {
        value: 'tun' as const,
        label: t('settings.sections.system.toggles.tunMode'),
        icon: <TroubleshootRounded fontSize="small" />,
        indicator: Boolean(enable_tun_mode && isTunModeAvailable),
      },
    ],
    [t, systemProxyIndicator, enable_tun_mode, isTunModeAvailable],
  )

  const tabDescription = useMemo(() => {
    if (activeTab === 'system') {
      return {
        text: systemProxyIndicator
          ? t('home.components.proxyTun.status.systemProxyEnabled')
          : t('home.components.proxyTun.status.systemProxyDisabled'),
        tooltip: t('home.components.proxyTun.tooltips.systemProxy'),
      }
    }
    return {
      text: !isTunModeAvailable
        ? t('home.components.proxyTun.status.tunModeServiceRequired')
        : enable_tun_mode
          ? t('home.components.proxyTun.status.tunModeEnabled')
          : t('home.components.proxyTun.status.tunModeDisabled'),
      tooltip: t('home.components.proxyTun.tooltips.tunMode'),
    }
  }, [activeTab, systemProxyIndicator, enable_tun_mode, isTunModeAvailable, t])

  return (
    <Box
      className="zay-lg-segmented-host"
      sx={{ display: 'flex', flexDirection: 'column', width: '100%' }}
    >
      <Box
        sx={{
          display: 'flex',
          justifyContent: 'center',
          py: 0.5,
          position: 'relative',
          zIndex: 2,
        }}
      >
        <LiquidSegmented
          fullWidth
          options={options}
          value={activeTab}
          onChange={handleTabChange}
        />
      </Box>

      <Box
        sx={{
          width: '100%',
          my: 0.75,
          position: 'relative',
          display: 'flex',
          justifyContent: 'center',
          overflow: 'visible',
        }}
      >
        <TabDescription
          description={tabDescription.text}
          tooltipTitle={tabDescription.tooltip}
        />
      </Box>

      <Box className="zay-proxy-tun-switch-box">
        <ProxyControlSwitches
          onError={handleError}
          label={
            activeTab === 'system'
              ? t('settings.sections.system.toggles.systemProxy')
              : t('settings.sections.system.toggles.tunMode')
          }
          noRightPadding={true}
        />
      </Box>
    </Box>
  )
}
