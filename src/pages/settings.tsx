import {
  CheckRounded,
  ContentCopyRounded,
  GitHub,
  HelpOutlineRounded,
} from '@mui/icons-material'
import {
  Box,
  ButtonGroup,
  Grid,
  IconButton,
  Popover,
  SvgIcon,
  Typography,
} from '@mui/material'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import { useLockFn } from 'ahooks'
import { useRef, useState, type MouseEvent } from 'react'
import { useTranslation } from 'react-i18next'

import { BasePage, LiquidGlassButton } from '@/components/base'
import SettingClash from '@/components/setting/setting-clash'
import SettingSystem from '@/components/setting/setting-system'
import SettingVergeAdvanced from '@/components/setting/setting-verge-advanced'
import SettingVergeBasic from '@/components/setting/setting-verge-basic'
import { showNotice } from '@/services/notice-service'
import { useThemeMode } from '@/services/states'
import { openExternalUrl } from '@/utils/open-external-url'

const AUTHOR_QQ = '255229174'

const QqIcon = () => (
  <SvgIcon fontSize="inherit" viewBox="0 0 1024 1024">
    <path d="M824.8 613.2c-16-51.4-34.4-94.6-62.7-165.3C766.5 262.2 689.3 112 511.5 112 331.7 112 256.2 265.2 261 447.9c-28.4 70.8-46.7 113.7-62.7 165.3-34 109.5-23 154.8-14.6 155.8 18 2.2 70.1-82.4 70.1-82.4 0 49 25.2 112.9 79.8 159-26.4 8.1-85.7 29.9-71.6 53.8 11.4 19.3 196.2 12.3 249.5 6.3 53.3 6 238.1 13 249.5-6.3 14.1-23.8-45.3-45.7-71.6-53.8 54.6-46.2 79.8-110.1 79.8-159 0 0 52.1 84.6 70.1 82.4 8.5-1.1 19.5-46.4-14.5-155.8z" />
  </SvgIcon>
)

const SettingPage = () => {
  const { t } = useTranslation()
  const [qqAnchorEl, setQqAnchorEl] = useState<HTMLElement | null>(null)
  const [qqCopied, setQqCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const onError = (err: any) => {
    showNotice.error(err)
  }

  const toGithubRepo = useLockFn(() =>
    openExternalUrl('https://github.com/Jzay-828/ZayVerge').catch(onError),
  )

  const toGithubDoc = useLockFn(() =>
    openExternalUrl('https://jzay-828.github.io/ZayVerge/').catch(onError),
  )

  const handleOpenQqPopover = (e: MouseEvent<HTMLButtonElement>) => {
    setQqAnchorEl(e.currentTarget)
  }

  const handleCloseQqPopover = () => {
    setQqAnchorEl(null)
  }

  const handleCopyQq = useLockFn(async () => {
    try {
      await writeText(AUTHOR_QQ)
      setQqCopied(true)
      showNotice.success(`已复制作者 QQ 号：${AUTHOR_QQ}`)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => setQqCopied(false), 2000)
    } catch (err) {
      onError(err)
    }
  })

  const mode = useThemeMode()
  const isDark = mode === 'light' ? false : true

  return (
    <BasePage
      title={t('settings.page.title')}
      header={
        <>
          <ButtonGroup
            variant="contained"
            aria-label={t('settings.page.actionsGroupLabel')}
          >
            <IconButton
              size="medium"
              color="inherit"
              title={t('settings.page.actions.manual')}
              onClick={toGithubDoc}
            >
              <HelpOutlineRounded fontSize="inherit" />
            </IconButton>
            <IconButton
              size="medium"
              color="inherit"
              title="QQ 联系作者"
              onClick={handleOpenQqPopover}
            >
              <QqIcon />
            </IconButton>

            <IconButton
              size="medium"
              color="inherit"
              title={t('settings.page.actions.github')}
              onClick={toGithubRepo}
            >
              <GitHub fontSize="inherit" />
            </IconButton>
          </ButtonGroup>

          <Popover
            open={Boolean(qqAnchorEl)}
            anchorEl={qqAnchorEl}
            onClose={handleCloseQqPopover}
            anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
            transformOrigin={{ vertical: 'top', horizontal: 'right' }}
            slotProps={{
              paper: {
                sx: {
                  mt: 1,
                  p: 1.75,
                  minWidth: 236,
                },
              },
            }}
          >
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1.25 }}>
              <Box
                sx={{
                  width: 30,
                  height: 30,
                  borderRadius: '50%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  bgcolor: 'var(--cv-accent-tint)',
                  color: 'var(--cv-accent)',
                  fontSize: 18,
                  flexShrink: 0,
                }}
              >
                <QqIcon />
              </Box>
              <Box sx={{ minWidth: 0 }}>
                <Typography
                  variant="subtitle2"
                  sx={{ fontWeight: 600, lineHeight: 1.25, color: 'var(--cv-label)' }}
                >
                  联系作者（枝安忆）
                </Typography>
                <Typography
                  variant="caption"
                  sx={{ color: 'var(--cv-label-2)', display: 'block' }}
                >
                  复制 QQ 号添加好友交流反馈
                </Typography>
              </Box>
            </Box>

            <Box
              sx={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 1,
                px: 1.25,
                py: 0.75,
                borderRadius: 'var(--cv-r-sm)',
                bgcolor: 'var(--cv-fill-3)',
                border: '1px solid var(--cv-hairline-2)',
              }}
            >
              <Typography
                component="code"
                sx={{
                  fontFamily: 'var(--cv-font-mono)',
                  fontSize: '0.92rem',
                  fontWeight: 600,
                  letterSpacing: '0.04em',
                  color: 'var(--cv-label)',
                  userSelect: 'text',
                }}
              >
                {AUTHOR_QQ}
              </Typography>
              <LiquidGlassButton
                size="sm"
                variant="prominent"
                onClick={handleCopyQq}
              >
                <Box
                  component="span"
                  sx={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 0.5,
                    whiteSpace: 'nowrap',
                  }}
                >
                  {qqCopied ? (
                    <CheckRounded sx={{ fontSize: 14 }} />
                  ) : (
                    <ContentCopyRounded sx={{ fontSize: 14 }} />
                  )}
                  {qqCopied ? '已复制' : '一键复制'}
                </Box>
              </LiquidGlassButton>
            </Box>
          </Popover>
        </>
      }
    >
      <Grid container spacing={1.5} columns={{ xs: 6, sm: 6, md: 12 }}>
        <Grid size={6}>
          <Box
            sx={{
              borderRadius: 2,
              marginBottom: 1.5,
              backgroundColor: isDark ? '#282a36' : '#ffffff',
            }}
          >
            <SettingSystem onError={onError} />
          </Box>
          <Box
            sx={{
              borderRadius: 2,
              backgroundColor: isDark ? '#282a36' : '#ffffff',
            }}
          >
            <SettingClash onError={onError} />
          </Box>
        </Grid>
        <Grid size={6}>
          <Box
            sx={{
              borderRadius: 2,
              marginBottom: 1.5,
              backgroundColor: isDark ? '#282a36' : '#ffffff',
            }}
          >
            <SettingVergeBasic onError={onError} />
          </Box>
          <Box
            sx={{
              borderRadius: 2,
              backgroundColor: isDark ? '#282a36' : '#ffffff',
            }}
          >
            <SettingVergeAdvanced onError={onError} />
          </Box>
        </Grid>
      </Grid>
    </BasePage>
  )
}

export default SettingPage
