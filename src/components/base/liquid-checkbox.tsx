import { useTheme } from '@mui/material/styles'
import React, { forwardRef, useImperativeHandle, useLayoutEffect, useRef } from 'react'

import { useGlassEffectEnabled } from '@/components/layout/liquid-glass/glass-mode'
import {
  beginGlassInteraction,
  clamp,
  createSpring,
  paintAfterSprings,
  prefersReducedMotion,
  SPRINGS,
} from '@/components/layout/liquid-glass/spring'
import {
  drawCapsule,
  getSharedWebGLControlsRenderer,
} from '@/components/layout/liquid-glass/webgl-controls'

export interface LiquidCheckboxProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type' | 'size'> {
  size?: 'sm' | 'md'
}

/**
 * Liquid Glass Checkbox modeled after `liquidglass.onemorethink.dev` v4.0 (`Checkbox`):
 * - Permanent crystal-clear G2-squircle convex glass cap rendered via the shared WebGL2
 *   (`#version 300 es`) controls renderer over an animated spring checkmark & Apple Blue fill.
 * - Free at rest (zero GPU/CPU when idle), seamless zero-flash CSS fallback.
 */
export const LiquidCheckbox = forwardRef<HTMLInputElement, LiquidCheckboxProps>(
  (
    {
      checked = false,
      disabled = false,
      size = 'md',
      className,
      style,
      onChange,
      ...rest
    },
    forwardedRef,
  ) => {
    const isDark = useTheme().palette.mode === 'dark'
    const glassEnabled = useGlassEffectEnabled()
    const boxSize = size === 'sm' ? 20 : 22
    const pad = 14
    const canvasSize = boxSize + pad * 2

    const rootRef = useRef<HTMLSpanElement>(null)
    const inputRef = useRef<HTMLInputElement>(null)
    const canvasRef = useRef<HTMLCanvasElement>(null)
    const syncRef = useRef<((next: boolean) => void) | null>(null)

    useImperativeHandle(forwardedRef, () => inputRef.current!)

    const latestRef = useRef({ checked: Boolean(checked), disabled, isDark })
    latestRef.current = { checked: Boolean(checked), disabled, isDark }

    useLayoutEffect(() => {
      const root = rootRef.current
      if (!glassEnabled || !root) {
        syncRef.current = null
        root?.removeAttribute('data-webgl-ready')
        return
      }
      const canvas = canvasRef.current
      if (!canvas) return

      const renderer = glassEnabled ? getSharedWebGLControlsRenderer() : null
      const backdrop = renderer ? document.createElement('canvas') : null
      let webglReady = false

      const state = {
        check: latestRef.current.checked ? 1 : 0,
        press: 0,
        lightX: -0.65,
        lightY: -0.75,
        lightMix: 0,
      }
      let releaseInteraction: (() => void) | null = null

      const drawBackdrop = (
        c: HTMLCanvasElement,
        dpr: number,
        checkVal: number,
        dark: boolean,
      ) => {
        const px = Math.round(canvasSize * dpr)
        if (c.width !== px || c.height !== px) {
          c.width = px
          c.height = px
        }
        const ctx = c.getContext('2d')
        if (!ctx) return
        ctx.save()
        ctx.scale(dpr, dpr)
        ctx.clearRect(0, 0, canvasSize, canvasSize)

        const r = size === 'sm' ? 6 : 6.8
        const cv = clamp(checkVal, 0, 1)

        // Unchecked subtle translucent well
        drawCapsule(ctx, pad, pad, boxSize, boxSize, r)
        ctx.fillStyle = dark
          ? 'rgba(120, 120, 128, 0.34)'
          : 'rgba(120, 120, 128, 0.16)'
        ctx.fill()

        // Checked Apple Blue fill
        if (cv > 0.005) {
          const [ar, ag, ab] = dark ? [10, 132, 255] : [0, 122, 255]
          drawCapsule(ctx, pad, pad, boxSize, boxSize, r)
          ctx.fillStyle = `rgba(${ar}, ${ag}, ${ab}, ${cv.toFixed(3)})`
          ctx.fill()
        }

        // Animated vector checkmark path (visibly magnified under convex glass cap)
        if (cv > 0.06) {
          const p = clamp((cv - 0.06) / 0.94, 0, 1)
          ctx.save()
          ctx.strokeStyle = `rgba(255, 255, 255, ${clamp(p * 1.4, 0, 1).toFixed(3)})`
          ctx.lineWidth = size === 'sm' ? 2.1 : 2.3
          ctx.lineCap = 'round'
          ctx.lineJoin = 'round'

          const x1 = pad + boxSize * 0.25
          const y1 = pad + boxSize * 0.52
          const x2 = pad + boxSize * 0.43
          const y2 = pad + boxSize * 0.70
          const x3 = pad + boxSize * 0.76
          const y3 = pad + boxSize * 0.32

          ctx.beginPath()
          ctx.moveTo(x1, y1)
          const seg1 = clamp(p / 0.42, 0, 1)
          ctx.lineTo(x1 + (x2 - x1) * seg1, y1 + (y2 - y1) * seg1)
          if (p > 0.42) {
            const seg2 = clamp((p - 0.42) / 0.58, 0, 1)
            ctx.lineTo(x2 + (x3 - x2) * seg2, y2 + (y3 - y2) * seg2)
          }
          ctx.stroke()
          ctx.restore()
        }

        ctx.restore()
      }

      const paint = () => {
        if (!glassEnabled || !renderer || !backdrop || prefersReducedMotion()) {
          if (webglReady) {
            webglReady = false
            root.removeAttribute('data-webgl-ready')
          }
          return
        }
        const dpr = Math.min(window.devicePixelRatio || 1, 2)
        const dark = latestRef.current.isDark
        drawBackdrop(backdrop, dpr, state.check, dark)

        const scale = 1 + state.press * 0.14
        const lw = boxSize * scale
        const lh = boxSize * scale
        const ok = renderer.render(canvas, backdrop, {
          canvasWidth: canvasSize,
          canvasHeight: canvasSize,
          dpr,
          cx: canvasSize / 2,
          cy: canvasSize / 2,
          lensWidth: lw,
          lensHeight: lh,
          radius: (size === 'sm' ? 6 : 6.8) * scale,
          squircle: 1,
          bezel: (size === 'sm' ? 5.5 : 6.2) * (1 + state.press * 0.35),
          refraction: 4.5 + state.press * 7.5,
          dispersion: 0.7 + state.press * 1.4,
          magnify: 0.055 + state.press * 0.05,
          frost: 0.04,
          blurCenter: 0,
          blurEdge: 0.35 + state.press * 0.3,
          lightX: state.lightX,
          lightY: state.lightY,
          lightMix: state.lightMix,
          pressGlow: clamp(state.press, 0, 1),
          isDark: dark,
        })
        if (ok && !webglReady) {
          webglReady = true
          root.setAttribute('data-webgl-ready', '')
        }
      }

      const checkSpring = createSpring(state.check, SPRINGS.snap, (v) => {
        state.check = v
        paintAfterSprings(paint)
      })
      const pressSpring = createSpring(0, SPRINGS.controlPress, (v) => {
        state.press = v
        paintAfterSprings(paint)
      })

      syncRef.current = (next: boolean) => {
        checkSpring.tune(SPRINGS.snap)
        checkSpring.set(next ? 1 : 0)
      }
      paint()

      const onDown = (e: PointerEvent) => {
        if (
          !glassEnabled ||
          !e.isPrimary ||
          e.button !== 0 ||
          latestRef.current.disabled
        ) {
          return
        }
        const box = root.getBoundingClientRect()
        state.lightX = clamp(((e.clientX - box.left) / Math.max(1, box.width) - 0.5) * 2, -1, 1)
        state.lightY = clamp(((e.clientY - box.top) / Math.max(1, box.height) - 0.5) * 2, -1, 1)
        state.lightMix = 1
        releaseInteraction?.()
        releaseInteraction = beginGlassInteraction()
        pressSpring.tune(SPRINGS.controlPress)
        pressSpring.set(1)
      }
      const onUp = () => {
        state.lightMix = 0
        releaseInteraction?.()
        releaseInteraction = null
        pressSpring.tune(SPRINGS.release)
        pressSpring.set(0)
      }

      root.addEventListener('pointerdown', onDown)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)

      return () => {
        syncRef.current = null
        releaseInteraction?.()
        checkSpring.stop()
        pressSpring.stop()
        root.removeAttribute('data-webgl-ready')
        root.removeEventListener('pointerdown', onDown)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
      }
    }, [boxSize, canvasSize, glassEnabled, isDark, pad, size])

    const prevCheckedRef = useRef(Boolean(checked))
    useLayoutEffect(() => {
      const next = Boolean(checked)
      if (prevCheckedRef.current !== next) {
        prevCheckedRef.current = next
        syncRef.current?.(next)
      }
    }, [checked])

    return (
      <span
        ref={rootRef}
        className={[
          'zay-lg-checkbox',
          size === 'sm' ? 'zay-lg-checkbox--sm' : '',
          checked ? 'is-checked' : '',
          disabled ? 'is-disabled' : '',
          isDark ? 'is-dark' : '',
          className ?? '',
        ]
          .filter(Boolean)
          .join(' ')}
        style={{ width: boxSize, height: boxSize, ...style }}
      >
        <input
          {...rest}
          ref={inputRef}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={onChange}
          className="zay-lg-checkbox__input"
        />
        {glassEnabled && (
          <canvas
            ref={canvasRef}
            className="zay-lg-checkbox__webgl"
            aria-hidden="true"
            style={{
              left: -pad,
              top: -pad,
              width: canvasSize,
              height: canvasSize,
            }}
          />
        )}
        <span className="zay-lg-checkbox__fallback" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
            <path
              d="M3.5 8.2L6.6 11.3L12.5 4.8"
              stroke="currentColor"
              strokeWidth="2.1"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      </span>
    )
  },
)

LiquidCheckbox.displayName = 'LiquidCheckbox'
