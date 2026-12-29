import { useTheme } from '@mui/material/styles'
import React, { useImperativeHandle, useMemo, useRef } from 'react'

import { useGlassEffectEnabled } from '@/components/layout/liquid-glass/glass-mode'
import { useGlassPress } from '@/components/layout/liquid-glass/press'
import { useLiquidRefraction } from '@/components/layout/liquid-glass/refraction'

export interface LiquidGlassButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'glass' | 'prominent' | 'tinted'
  size?: 'sm' | 'md'
  icon?: React.ReactNode
  loading?: boolean
}

/**
 * Upgraded HYBRID Liquid Glass button combining:
 *  - G2-squircle convex optical refraction & baked 2x-DPR Fresnel rim (`useLiquidRefraction`)
 *  - Pointer-following twin-lobe specular rim sweep (`--lg-angle` via `useGlassPointerLight`)
 *  - Gel hover swell, rubberband drag pull, and radial press bloom (`useGlassPress`)
 */
export const LiquidGlassButton = React.forwardRef<
  HTMLButtonElement,
  LiquidGlassButtonProps
>(
  (
    {
      variant = 'glass',
      size = 'sm',
      icon,
      loading = false,
      children,
      className,
      disabled,
      type = 'button',
      ...rest
    },
    forwardedRef,
  ) => {
    const theme = useTheme()
    const isDark = theme.palette.mode === 'dark'
    const glassEnabled = useGlassEffectEnabled()
    const btnRef = useRef<HTMLButtonElement>(null)
    const isDisabled = Boolean(disabled || loading)

    useImperativeHandle(forwardedRef, () => btnRef.current!)

    useGlassPress(btnRef, { disabled: isDisabled })

    const shape = useMemo(
      () => ({
        kind: 'surface' as const,
        strength: 0.95,
        bezel: size === 'sm' ? 11 : 14,
      }),
      [size],
    )
    useLiquidRefraction(btnRef, shape, true)

    return (
      <button
        ref={btnRef}
        type={type}
        disabled={isDisabled}
        aria-busy={loading || undefined}
        className={[
          'zay-lg-glass',
          'zay-lg-btn',
          `zay-lg-btn--${variant}`,
          `zay-lg-btn--${size}`,
          isDark ? 'is-dark' : '',
          className ?? '',
        ]
          .filter(Boolean)
          .join(' ')}
        {...rest}
      >
        {glassEnabled && (
          <span className="zay-lg-specular-ring" aria-hidden="true" />
        )}
        {icon != null && <span className="zay-lg-btn__icon">{icon}</span>}
        {children != null && <span className="zay-lg-btn__label">{children}</span>}
      </button>
    )
  },
)

LiquidGlassButton.displayName = 'LiquidGlassButton'
