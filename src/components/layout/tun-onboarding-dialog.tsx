import {
  CheckCircleRounded,
  ShieldRounded,
  VpnLockRounded,
} from '@mui/icons-material'
import {
  Alert,
  Box,
  LinearProgress,
  Stack,
  Typography,
  alpha,
  useTheme,
} from '@mui/material'
import { useEffect, useRef, useState } from 'react'

import { BaseDialog } from '@/components/base'
import { useVerge } from '@/hooks/use-verge'
import {
  dismissInstallTunPrompt,
  installService,
  patchVergeConfig,
  reinstallService,
  restartCore,
  shouldShowInstallTunPrompt,
  type ServiceInstallOutcome,
} from '@/services/cmds'
import { mutate } from '@/services/mutate'
import { showNotice } from '@/services/notice-service'
import { useAppReads } from '@/store/app-store-context'

type OnboardingStage = 'idle' | 'working' | 'done' | 'error'

interface StepDef {
  label: string
  targetProgress: number
}

const STEPS: StepDef[] = [
  { label: '正在准备系统服务模式...', targetProgress: 22 },
  {
    label: '正在安装并启动系统服务（如弹出管理员授权请点击「是」）...',
    targetProgress: 56,
  },
  { label: '正在切换至服务模式并重启内核...', targetProgress: 84 },
  { label: '正在开启虚拟网卡模式...', targetProgress: 96 },
]

const extractErrorMessage = (err: unknown): string => {
  if (typeof err === 'string' && err.trim()) return err
  if (err && typeof err === 'object') {
    const obj = err as { detail?: unknown; message?: unknown }
    if (typeof obj.detail === 'string' && obj.detail.trim()) return obj.detail
    if (typeof obj.message === 'string' && obj.message.trim()) return obj.message
  }
  return '安装服务或开启虚拟网卡模式失败，请稍后重试。'
}

export const TunOnboardingDialog = () => {
  const theme = useTheme()
  const { verge, mutateVerge } = useVerge()
  const { readRunState } = useAppReads()

  const [open, setOpen] = useState(false)
  const [stage, setStage] = useState<OnboardingStage>('idle')
  const [stepIndex, setStepIndex] = useState(0)
  const [progress, setProgress] = useState(0)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const checkedRef = useRef(false)
  const targetProgressRef = useRef(0)

  // Check once on startup whether the installer / fresh setup requested the TUN recommendation modal.
  useEffect(() => {
    if (!verge || checkedRef.current) return
    checkedRef.current = true

    let cancelled = false
    const timer = window.setTimeout(async () => {
      try {
        const shouldPrompt = await shouldShowInstallTunPrompt()
        if (cancelled || !shouldPrompt) return

        const runState = await readRunState()
        if (cancelled) return

        const tunAlreadyActive =
          Boolean(verge.enable_tun_mode) &&
          (runState.mode === 'Service' || runState.isAdmin)

        if (tunAlreadyActive) {
          await dismissInstallTunPrompt()
          return
        }

        setOpen(true)
      } catch (err) {
        console.warn('[TunOnboardingDialog] Failed to check install prompt:', err)
      }
    }, 520)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [verge, readRunState])

  // Smoothly animate progress bar towards the active milestone ceiling so it never feels frozen.
  useEffect(() => {
    if (stage !== 'working') return
    const interval = window.setInterval(() => {
      setProgress((prev) => {
        const ceiling = targetProgressRef.current
        if (prev >= ceiling) return prev
        const delta = Math.max(0.6, (ceiling - prev) * 0.14)
        return Math.min(ceiling, prev + delta)
      })
    }, 90)
    return () => window.clearInterval(interval)
  }, [stage])

  const advanceStep = (index: number, minProgress: number) => {
    setStepIndex(index)
    targetProgressRef.current = STEPS[index]?.targetProgress ?? 96
    setProgress((prev) => Math.max(prev, minProgress))
  }

  const handleDismiss = async () => {
    if (stage === 'working') return
    setOpen(false)
    try {
      await dismissInstallTunPrompt()
    } catch {
      // Ignore marker cleanup failure
    }
  }

  const handleAccept = async () => {
    setErrorMsg(null)
    setStage('working')
    setProgress(8)
    advanceStep(0, 10)

    try {
      // 1. Ensure service mode is enabled in verge.yaml
      if (verge?.enable_service_mode !== true) {
        await mutate(
          () => patchVergeConfig({ enable_service_mode: true }),
          {
            id: 'tun-onboarding-enable-service-mode',
            errorNotice: false,
          },
        )
        mutateVerge({ ...verge, enable_service_mode: true }, false)
      }

      // 2. Check & install/reinstall the system service if needed
      advanceStep(1, 26)
      let runState = await readRunState()
      if (!runState.serviceUsable) {
        let outcome: ServiceInstallOutcome | undefined
        if (runState.service === 'versionMismatch') {
          const res = await mutate(() => reinstallService(), {
            id: 'tun-onboarding-reinstall-service',
            errorNotice: false,
          })
          if (res.ok) outcome = res.value
        } else {
          const res = await mutate(() => installService(), {
            id: 'tun-onboarding-install-service',
            errorNotice: false,
          })
          if (res.ok) outcome = res.value
        }

        if (outcome?.status === 'sidecar') {
          throw new Error(
            `系统服务未能启用（安装目录权限校验未通过）：${outcome.reason}`,
          )
        }
      }

      // 3. Switch core into Service mode
      advanceStep(2, 62)
      runState = await readRunState()
      if (runState.mode !== 'Service') {
        await mutate(() => restartCore(), {
          id: 'tun-onboarding-restart-core',
          errorNotice: false,
        })
      }

      let readyState = await readRunState()
      if (readyState.mode !== 'Service' && !readyState.isAdmin) {
        await new Promise((resolve) => window.setTimeout(resolve, 500))
        readyState = await readRunState()
      }
      if (readyState.mode !== 'Service' && !readyState.isAdmin) {
        throw new Error('系统服务已安装，但内核暂未切换到服务模式，请点击重试。')
      }

      // 4. Enable TUN mode
      advanceStep(3, 88)
      await mutate(
        () =>
          patchVergeConfig({
            enable_service_mode: true,
            enable_tun_mode: true,
          }),
        {
          id: 'tun-onboarding-enable-tun',
          errorNotice: false,
        },
      )

      mutateVerge(
        {
          ...verge,
          enable_service_mode: true,
          enable_tun_mode: true,
        },
        false,
      )

      await dismissInstallTunPrompt()
      targetProgressRef.current = 100
      setProgress(100)
      setStage('done')
      showNotice.success('服务模式与虚拟网卡模式已成功开启')

      window.setTimeout(() => {
        setOpen(false)
      }, 720)
    } catch (err) {
      setStage('error')
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const isWorking = stage === 'working'
  const isDone = stage === 'done'
  const isBusy = isWorking || isDone

  return (
    <BaseDialog
      open={open}
      title={
        <Stack direction="row" spacing={1.25} sx={{ alignItems: 'center' }}>
          <Box
            sx={{
              width: 32,
              height: 32,
              borderRadius: '10px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              bgcolor: alpha(
                isDone ? theme.palette.success.main : theme.palette.primary.main,
                0.14,
              ),
              color: isDone ? 'success.main' : 'primary.main',
              flexShrink: 0,
            }}
          >
            {isDone ? (
              <CheckCircleRounded fontSize="small" />
            ) : (
              <VpnLockRounded fontSize="small" />
            )}
          </Box>
          <Typography variant="h6" sx={{ fontSize: 16, fontWeight: 600 }}>
            推荐开启虚拟网卡模式（TUN）
          </Typography>
        </Stack>
      }
      contentSx={{ width: { xs: 340, sm: 440 }, pt: 1.5 }}
      okBtn={stage === 'error' ? '重试开启' : '同意并开启'}
      cancelBtn="暂不开启"
      disableFooter={isBusy}
      disableCancel={isBusy}
      onOk={() => void handleAccept()}
      onCancel={() => void handleDismiss()}
      onClose={() => {
        if (!isBusy) void handleDismiss()
      }}
    >
      {stage === 'idle' && (
        <Stack spacing={1.5}>
          <Typography variant="body2" sx={{ color: 'text.primary', lineHeight: 1.65 }}>
            检测到您刚完成 ZayVerge 安装，推荐开启
            <strong>虚拟网卡模式（TUN）</strong>
            以接管全部应用、终端与游戏流量，无需逐个配置代理。
          </Typography>
          <Box
            sx={{
              p: 1.5,
              borderRadius: 2,
              bgcolor: alpha(theme.palette.primary.main, 0.06),
              border: `1px solid ${alpha(theme.palette.primary.main, 0.14)}`,
              display: 'flex',
              alignItems: 'flex-start',
              gap: 1.25,
            }}
          >
            <ShieldRounded
              sx={{ color: 'primary.main', fontSize: 20, mt: 0.15, flexShrink: 0 }}
            />
            <Typography
              variant="body2"
              sx={{ color: 'text.secondary', fontSize: 12.5, lineHeight: 1.6 }}
            >
              点击「同意并开启」后，将自动安装并启用 ZayVerge 系统服务并开启虚拟网卡模式；期间系统可能弹出管理员授权确认，请点击「是」。
            </Typography>
          </Box>
        </Stack>
      )}

      {(isWorking || isDone) && (
        <Stack spacing={1.75} sx={{ py: 0.5 }}>
          <Stack
            direction="row"
            sx={{ justifyContent: 'space-between', alignItems: 'center' }}
          >
            <Typography
              variant="body2"
              sx={{
                fontWeight: 500,
                color: isDone ? 'success.main' : 'text.primary',
              }}
            >
              {isDone
                ? '系统服务与虚拟网卡模式已全部就绪！'
                : STEPS[stepIndex]?.label}
            </Typography>
            <Typography
              variant="caption"
              sx={{
                fontWeight: 600,
                fontVariantNumeric: 'tabular-nums',
                color: isDone ? 'success.main' : 'primary.main',
                ml: 1,
                flexShrink: 0,
              }}
            >
              {Math.round(progress)}%
            </Typography>
          </Stack>

          <LinearProgress
            variant="determinate"
            value={Math.min(100, Math.max(0, progress))}
            color={isDone ? 'success' : 'primary'}
            sx={{
              height: 8,
              borderRadius: 999,
              bgcolor: alpha(
                isDone ? theme.palette.success.main : theme.palette.primary.main,
                0.14,
              ),
              '& .MuiLinearProgress-bar': {
                borderRadius: 999,
                transition: 'transform 180ms cubic-bezier(0.22, 1, 0.36, 1)',
              },
            }}
          />

          <Typography variant="caption" sx={{ color: 'text.secondary' }}>
            {isDone
              ? '即将自动关闭此窗口...'
              : '正在自动完成服务安装与配置，请稍候片刻，期间请勿关闭窗口。'}
          </Typography>
        </Stack>
      )}

      {stage === 'error' && (
        <Stack spacing={1.5}>
          <Alert severity="error" sx={{ borderRadius: 2 }}>
            {errorMsg}
          </Alert>
          <Typography variant="body2" color="text.secondary">
            您可以点击「重试开启」，或先点击「暂不开启」，稍后在首页或设置中随时开启虚拟网卡模式。
          </Typography>
        </Stack>
      )}
    </BaseDialog>
  )
}
