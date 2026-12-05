import { useTheme } from '@mui/material/styles'
import React, { useImperativeHandle, useMemo, useRef } from 'react'

import { useGlassPress } from '@/components/layout/liquid-glass/press'
import { useLiquidRefraction } from '@/components/layout/liquid-glass/refraction'

export interface LiquidGlassButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'glass' | 'prominent' | 'tinted'
  size?: 'sm' | 'md'
  icon?: React.ReactNode
}

/**
 * Faithful port of zakisheriff/Liquid-Glass `GlassButton` (MIT License):
 *  - Baked 2x-DPR diagonal Fresnel specular hairline (`--lg-rim`)
 *  - Surface-tension taffy press stretch & lean (`useGlassPress`)
 *  - Radial press light bloom following pointer (`::after`)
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
    const btnRef = useRef<HTMLButtonElement>(null)

    useImperativeHandle(forwardedRef, () => btnRef.current!)

    useGlassPress(btnRef, { disabled })

    const shape = useMemo(
      () => ({
        kind: 'surface' as const,
        strength: 0.9,
        bezel: size === 'sm' ? 11 : 14,
      }),
      [size],
    )
    useLiquidRefraction(btnRef, shape, true)

    return (
      <button
        ref={btnRef}
        type={type}
        disabled={disabled}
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
        {icon != null && <span className="zay-lg-btn__icon">{icon}</span>}
        {children != null && <span className="zay-lg-btn__label">{children}</span>}
      </button>
    )
  },
)

LiquidGlassButton.displayName = 'LiquidGlassButton'
