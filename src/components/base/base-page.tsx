import { Typography } from '@mui/material'
import { useTheme } from '@mui/material/styles'
import React, { ReactNode, useMemo, useRef } from 'react'

import { useGlassEffectEnabled } from '@/components/layout/liquid-glass/glass-mode'
import { useGlassPointerLight } from '@/components/layout/liquid-glass/press'
import { useLiquidRefraction } from '@/components/layout/liquid-glass/refraction'

import { BaseErrorBoundary } from './base-error-boundary'

interface Props {
  title?: React.ReactNode // the page title
  header?: React.ReactNode // something behind title
  contentStyle?: React.CSSProperties
  children?: ReactNode
  full?: boolean
}

export const BasePage: React.FC<Props> = (props) => {
  const { title, header, contentStyle, full, children } = props
  const theme = useTheme()
  const isDark = theme.palette.mode === 'dark'
  const glassEnabled = useGlassEffectEnabled()
  const headerRef = useRef<HTMLElement>(null)

  const headerShape = useMemo(
    () => ({
      kind: 'surface' as const,
      bezel: 15,
      thickness: 18,
      dispersion: 0.45,
      strength: 0.95,
    }),
    [],
  )
  useLiquidRefraction(headerRef, headerShape, true)
  useGlassPointerLight(headerRef)

  return (
    <BaseErrorBoundary>
      <div className="base-page">
        <header
          ref={headerRef}
          className={`zay-lg-header${isDark ? ' is-dark' : ''}`}
          data-tauri-drag-region="true"
          style={{ userSelect: 'none' }}
        >
          {glassEnabled && (
            <span className="zay-lg-specular-ring" aria-hidden="true" />
          )}
          <Typography
            sx={{ fontSize: '20px', fontWeight: '700 ' }}
            data-tauri-drag-region="true"
          >
            {title}
          </Typography>

          {header}
        </header>

        <div
          className={full ? 'base-container no-padding' : 'base-container'}
          style={{ backgroundColor: isDark ? '#1e1f27' : '#ffffff' }}
        >
          <section
            style={{
              backgroundColor: isDark ? '#1e1f27' : 'var(--background-color)',
            }}
          >
            <div className="base-content" style={contentStyle}>
              {children}
            </div>
          </section>
        </div>
      </div>
    </BaseErrorBoundary>
  )
}
