import { Box } from '@mui/material'
import { useTheme } from '@mui/material/styles'
import type { SwitchProps } from '@mui/material/Switch'
import {
  forwardRef,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

import { useGlassEffectEnabled } from '@/components/layout/liquid-glass/glass-mode'
import { useLiquidRefraction } from '@/components/layout/liquid-glass/refraction'
import {
  beginGlassInteraction,
  clamp,
  clampSwitchDragPos,
  createFlickTracker,
  createJelly,
  createSpring,
  paintAfterSprings,
  prefersReducedMotion,
  springFrom,
  SPRINGS,
} from '@/components/layout/liquid-glass/spring'
import {
  drawCapsule,
  getSharedWebGLControlsRenderer,
  morphSwitchOptics,
} from '@/components/layout/liquid-glass/webgl-controls'

/**
 * Spring feel & gesture tuning combining Apple iOS 26 + liquidglass.onemorethink.dev v4.0:
 *  - press:   controlPress (omega 16, zeta 0.60) — lively lens swell
 *  - release: duration 0.48s, bounce 0.36 (zeta = 0.64) — smooth porcelain settle
 *  - toggle:  duration 0.36s, bounce 0.26 (zeta = 0.74) — crisp cross-track travel
 *  - track:   duration 0.14s, bounce 0.00 (zeta = 1.00) — tight finger tracking
 *  - glow:    duration 0.36s, bounce 0.00 (zeta = 1.00) — smooth track tint fill
 *  - flick:   speed >= 0.11 px/ms over 80ms window commits toggle in flick direction
 */
const PRESS = SPRINGS.controlPress
const RELEASE = springFrom(0.48, 1 - 0.36)
const TOGGLE = springFrom(0.36, 1 - 0.26)
const TRACK = springFrom(0.14, 1)
const GLOW = springFrom(0.36, 1)
const FLICK_SPEED = 0.11

type GlassSwitchProps = Omit<SwitchProps, 'onBlur' | 'onFocus'> &
  Pick<React.InputHTMLAttributes<HTMLInputElement>, 'onBlur' | 'onFocus'>

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '')
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ]
}

export const Switch = forwardRef<HTMLInputElement, GlassSwitchProps>(
  (
    {
      checked: checkedProp,
      defaultChecked = false,
      onChange,
      disabled = false,
      size = 'medium',
      edge,
      className,
      style,
      sx,
      color,
      name,
      value,
      id,
      slotProps,
      onBlur,
      onFocus,
      'aria-label': ariaLabel,
      ...rest
    },
    forwardedRef,
  ) => {
    const extraInputProps =
      slotProps?.input && typeof slotProps.input === 'object'
        ? (slotProps.input as React.InputHTMLAttributes<HTMLInputElement>)
        : undefined
    const isDark = useTheme().palette.mode === 'dark'

    // Medium geometry (64x28 track, 38x24 resting thumb, 58x38 lifted crystal lens, 2px inset)
    // and compact geometry for size="small" (48x22 track, 28x18 thumb, 44x29 lens, 2px inset).
    const isSmall = size === 'small'
    const trackWidth = isSmall ? 48 : 64
    const trackHeight = isSmall ? 22 : 28
    const inset = 2
    const restWidth = isSmall ? 28 : 38
    const restHeight = trackHeight - 2 * inset // 18 or 24
    const liftedWidth = isSmall ? 44 : 58
    const liftedHeight = isSmall ? 29 : 38
    const travel = trackWidth - 2 * inset - restWidth // 16 or 22
    const maxOvershootPx = isSmall ? 2.5 : 3
    const maxOvershootPos = maxOvershootPx / travel

    // Generous WebGL canvas overhang so lifted 1.55x refractive lens + dual SDF shadow never clip
    const padX = isSmall ? 15 : 18
    const padY = isSmall ? 13 : 16
    const canvasWidth = trackWidth + padX * 2
    const canvasHeight = trackHeight + padY * 2

    const rootRef = useRef<HTMLSpanElement>(null)
    const inputRef = useRef<HTMLInputElement>(null)
    const webglCanvasRef = useRef<HTMLCanvasElement>(null)
    const fillRef = useRef<HTMLSpanElement>(null)
    const thumbRef = useRef<HTMLSpanElement>(null)
    const solidRef = useRef<HTMLSpanElement>(null)
    const lensShadowRef = useRef<HTMLSpanElement>(null)
    const lensGlassRef = useRef<HTMLSpanElement>(null)
    const syncRef = useRef<
      ((checked: boolean, userTriggered: boolean) => void) | null
    >(null)

    useImperativeHandle(forwardedRef, () => inputRef.current!)

    const [uncontrolled, setUncontrolled] = useState(Boolean(defaultChecked))
    const checked = checkedProp ?? uncontrolled
    const isErrorColor = color === 'error'
    const glassEnabled = useGlassEffectEnabled()
    const latestRef = useRef({
      checked,
      disabled,
      isDark,
      isErrorColor,
      glassEnabled,
    })
    latestRef.current = {
      checked,
      disabled,
      isDark,
      isErrorColor,
      glassEnabled,
    }

    // SVG/CSS fallback optical lens (active if WebGL2 is unavailable or context lost)
    const lensShape = useMemo(
      () => ({
        kind: 'lens' as const,
        bezel: isSmall ? 9 : 11,
        thickness: isSmall ? 9 : 11,
        zoom: 1.14,
        dispersion: 0.42,
        strength: 1,
      }),
      [isSmall],
    )
    useLiquidRefraction(lensGlassRef, lensShape, glassEnabled)

    useLayoutEffect(() => {
      if (!glassEnabled) {
        syncRef.current = null
        return
      }
      const root = rootRef.current
      const input = inputRef.current
      const webglCanvas = webglCanvasRef.current
      const fill = fillRef.current
      const thumb = thumbRef.current
      const solid = solidRef.current
      const lensShadow = lensShadowRef.current
      const lensGlass = lensGlassRef.current
      if (
        !root ||
        !input ||
        !fill ||
        !thumb ||
        !solid ||
        !lensShadow ||
        !lensGlass
      ) {
        return
      }

      const renderer = glassEnabled ? getSharedWebGLControlsRenderer() : null
      const backdropCanvas = renderer ? document.createElement('canvas') : null
      let webglReady = false

      const state = {
        pos: latestRef.current.checked ? 1 : 0,
        on: latestRef.current.checked ? 1 : 0,
        lift: 0,
        stretch: 0,
        lightX: -0.68,
        lightY: -0.73,
        lightMix: 0,
      }
      let wasLifted = false
      let moveFrame = 0
      let latestMoveX = 0
      let releaseTimer = 0
      let clickTimer = 0
      let suppressClick = false
      let committingPointer = false
      const flick = createFlickTracker(80)
      let drag: {
        id: number
        startX: number
        startPos: number
        moved: boolean
        slop: number
        boxLeft: number
        boxTop: number
        boxWidth: number
        boxHeight: number
        releaseInteraction: () => void
      } | null = null

      const drawTrackBackdrop = (
        canvas: HTMLCanvasElement,
        dpr: number,
        onVal: number,
        dark: boolean,
        errorColor: boolean,
      ) => {
        const pw = Math.round(canvasWidth * dpr)
        const ph = Math.round(canvasHeight * dpr)
        if (canvas.width !== pw || canvas.height !== ph) {
          canvas.width = pw
          canvas.height = ph
        }
        const ctx = canvas.getContext('2d')
        if (!ctx) return
        ctx.save()
        ctx.scale(dpr, dpr)
        ctx.clearRect(0, 0, canvasWidth, canvasHeight)

        // Base off track (iOS 26 / onemorethink calibrated neutral fill)
        drawCapsule(ctx, padX, padY, trackWidth, trackHeight, trackHeight / 2)
        ctx.fillStyle = dark
          ? 'rgba(120, 120, 128, 0.40)'
          : 'rgba(120, 120, 128, 0.22)'
        ctx.fill()

        // Active colored track fill
        if (onVal > 0.002) {
          const onHex = errorColor
            ? dark
              ? '#FF453A'
              : '#FF3B30'
            : dark
              ? '#30D158'
              : '#34C759'
          const [r, g, b] = parseHexRgb(onHex)
          drawCapsule(ctx, padX, padY, trackWidth, trackHeight, trackHeight / 2)
          ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${clamp(onVal, 0, 1).toFixed(3)})`
          ctx.fill()
        }

        // Subtle inner rim & top recess inside the track so the magnifying glass bends real detail!
        ctx.save()
        drawCapsule(ctx, padX, padY, trackWidth, trackHeight, trackHeight / 2)
        ctx.clip()

        const grad = ctx.createLinearGradient(0, padY, 0, padY + trackHeight)
        grad.addColorStop(0, dark ? 'rgba(0,0,0,0.24)' : 'rgba(0,0,0,0.10)')
        grad.addColorStop(0.28, 'rgba(0,0,0,0)')
        grad.addColorStop(0.82, 'rgba(255,255,255,0)')
        grad.addColorStop(
          1,
          dark ? 'rgba(255,255,255,0.10)' : 'rgba(255,255,255,0.28)',
        )
        ctx.fillStyle = grad
        ctx.fillRect(padX, padY, trackWidth, trackHeight)

        // Subtle iOS on/off indicator glyphs inside track (visibly refracted by clear glass lens!)
        const glyphAlphaOff = clamp(1 - onVal * 1.4, 0, 1) * (dark ? 0.34 : 0.24)
        const glyphAlphaOn = clamp((onVal - 0.2) * 1.4, 0, 1) * 0.65
        if (glyphAlphaOn > 0.01) {
          ctx.strokeStyle = `rgba(255, 255, 255, ${glyphAlphaOn.toFixed(3)})`
          ctx.lineWidth = isSmall ? 1.4 : 1.7
          ctx.lineCap = 'round'
          const lx = padX + (isSmall ? 9.5 : 12.5)
          const lh = isSmall ? 6.5 : 8.5
          ctx.beginPath()
          ctx.moveTo(lx, padY + (trackHeight - lh) / 2)
          ctx.lineTo(lx, padY + (trackHeight + lh) / 2)
          ctx.stroke()
        }
        if (glyphAlphaOff > 0.01) {
          ctx.strokeStyle = dark
            ? `rgba(255, 255, 255, ${glyphAlphaOff.toFixed(3)})`
            : `rgba(60, 60, 67, ${glyphAlphaOff.toFixed(3)})`
          ctx.lineWidth = isSmall ? 1.3 : 1.5
          const rx = padX + trackWidth - (isSmall ? 9.5 : 12.5)
          const cr = isSmall ? 3.2 : 4.1
          ctx.beginPath()
          ctx.arc(rx, padY + trackHeight / 2, cr, 0, Math.PI * 2)
          ctx.stroke()
        }

        // Crisp inner hairline border
        drawCapsule(
          ctx,
          padX + 0.5,
          padY + 0.5,
          trackWidth - 1,
          trackHeight - 1,
          (trackHeight - 1) / 2,
        )
        ctx.strokeStyle = dark
          ? 'rgba(255, 255, 255, 0.10)'
          : 'rgba(0, 0, 0, 0.06)'
        ctx.lineWidth = 1
        ctx.stroke()

        ctx.restore()
        ctx.restore()
      }

      const paint = () => {
        const reduced = prefersReducedMotion()
        const plain = reduced || !glassEnabled
        const liftVal = plain ? 0 : clamp(state.lift, 0, 1.25)
        const stretchVal = plain
          ? 0
          : clamp(state.stretch, 0, 0.25) * clamp(liftVal, 0, 1)

        const safePos = clamp(
          state.pos,
          -maxOvershootPos * 1.35,
          1 + maxOvershootPos * 1.35,
        )
        const cx = inset + restWidth / 2 + safePos * travel
        const cy = trackHeight / 2

        const lifted = !plain && liftVal > 0.008
        if (lifted !== wasLifted) {
          wasLifted = lifted
          root.toggleAttribute('data-lifted', lifted)
        }

        // Primary path: Shared WebGL2 `#version 300 es` convex optical lens renderer
        if (renderer && webglCanvas && backdropCanvas && !plain) {
          const dpr = Math.min(window.devicePixelRatio || 1, 2)
          const { isDark: dark, isErrorColor: errCol } = latestRef.current
          drawTrackBackdrop(backdropCanvas, dpr, state.on, dark, errCol)

          const optics = morphSwitchOptics(
            liftVal,
            stretchVal,
            restWidth,
            restHeight,
            liftedWidth,
            liftedHeight,
          )
          const lw = restWidth * optics.scaleX
          const lh = restHeight * optics.scaleY

          const ok = renderer.render(webglCanvas, backdropCanvas, {
            canvasWidth,
            canvasHeight,
            dpr,
            cx: padX + cx,
            cy: padY + cy,
            lensWidth: lw,
            lensHeight: lh,
            radius: lh / 2,
            squircle: 0.25,
            bezel: optics.bezel,
            refraction: optics.refraction,
            dispersion: optics.dispersion,
            magnify: optics.magnify,
            frost: optics.frost,
            blurCenter: optics.blurCenter,
            blurEdge: optics.blurEdge,
            lightX: state.lightX,
            lightY: state.lightY,
            lightMix: state.lightMix,
            pressGlow: clamp(liftVal, 0, 1),
            isDark: dark,
          })

          if (ok) {
            if (!webglReady) {
              webglReady = true
              root.setAttribute('data-webgl-ready', '')
            }
            return
          }
        }

        // Seamless CSS/SVG fallback (zero blank frames, reduced-motion, or non-WebGL2)
        if (webglReady) {
          webglReady = false
          root.removeAttribute('data-webgl-ready')
        }

        const sx =
          (restWidth / liftedWidth + (1 - restWidth / liftedWidth) * liftVal) *
          (1 + stretchVal)
        const sy =
          (restHeight / liftedHeight +
            (1 - restHeight / liftedHeight) * liftVal) /
          Math.sqrt(1 + stretchVal)

        thumb.style.transform = `translate3d(${(cx - liftedWidth / 2).toFixed(2)}px, ${(cy - liftedHeight / 2).toFixed(2)}px, 0px) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`
        fill.style.opacity = clamp(state.on, 0, 1).toFixed(3)

        const solidOp = plain ? 1 : clamp(1 - liftVal * 1.7, 0, 1)
        const glassOp = plain ? 0 : clamp(liftVal * 4, 0, 1)
        solid.style.opacity = solidOp.toFixed(3)

        const showLens = glassOp > 0.002
        const vis = showLens ? 'visible' : 'hidden'
        lensShadow.style.visibility = vis
        lensGlass.style.visibility = vis
        const opStr = showLens ? glassOp.toFixed(3) : '0'
        lensShadow.style.opacity = opStr
        lensGlass.style.opacity = opStr
      }

      // Velocity-driven liquid gel stretch (max 0.25 at ~500px/s)
      const jelly = createJelly(
        (val) => {
          state.stretch = val
          paintAfterSprings(paint)
        },
        0.25,
        520,
      )

      const posSpring = createSpring(state.pos, TOGGLE, (val, vel) => {
        state.pos = val
        if (state.lift > 0.02) jelly.feed(vel * travel)
        paintAfterSprings(paint)
      })

      const onSpring = createSpring(state.on, GLOW, (val) => {
        state.on = val
        paintAfterSprings(paint)
      })

      const liftSpring = createSpring(0, PRESS, (val) => {
        state.lift = val
        paintAfterSprings(paint)
      })

      const pressThumb = () => {
        clearTimeout(releaseTimer)
        if (prefersReducedMotion() || !glassEnabled) {
          liftSpring.set(0, true)
          return
        }
        liftSpring.tune(PRESS)
        liftSpring.set(1)
      }

      const releaseThumb = (delayMs = 0) => {
        clearTimeout(releaseTimer)
        const run = () => {
          if (drag) return
          liftSpring.tune(RELEASE)
          liftSpring.set(0)
        }
        if (delayMs > 0) releaseTimer = window.setTimeout(run, delayMs)
        else run()
      }

      const sync = (nextChecked: boolean, userTriggered: boolean) => {
        if (drag) return
        const target = nextChecked ? 1 : 0
        const changed = posSpring.target !== target
        if (changed && !userTriggered && !prefersReducedMotion()) {
          pressThumb()
          releaseThumb(180)
        }
        posSpring.tune(TOGGLE)
        posSpring.set(target)
        onSpring.tune(GLOW)
        onSpring.set(target)
      }
      syncRef.current = sync
      paint()

      const updatePointerLight = (
        clientX: number,
        clientY: number,
        boxLeft: number,
        boxTop: number,
        boxW: number,
        boxH: number,
      ) => {
        state.lightX = clamp(((clientX - boxLeft) / Math.max(1, boxW) - 0.5) * 2, -1, 1)
        state.lightY = clamp(((clientY - boxTop) / Math.max(1, boxH) - 0.5) * 2, -1, 1)
        state.lightMix = 1
      }

      const onDown = (event: PointerEvent) => {
        if (
          !event.isPrimary ||
          event.button !== 0 ||
          latestRef.current.disabled ||
          drag
        ) {
          return
        }
        clearTimeout(clickTimer)
        suppressClick = false
        flick.reset()
        flick.push(event.clientX, event.timeStamp || performance.now())
        const box = root.getBoundingClientRect()
        updatePointerLight(
          event.clientX,
          event.clientY,
          box.left,
          box.top,
          box.width,
          box.height,
        )
        drag = {
          id: event.pointerId,
          startX: event.clientX,
          startPos: posSpring.value,
          moved: false,
          slop: event.pointerType === 'mouse' ? 6 : 10,
          boxLeft: box.left,
          boxTop: box.top,
          boxWidth: box.width,
          boxHeight: box.height,
          releaseInteraction: beginGlassInteraction(),
        }
        try {
          root.setPointerCapture(event.pointerId)
        } catch {
          // Ignore
        }
        pressThumb()
        paint()
      }

      const onMove = (event: PointerEvent) => {
        if (!drag || event.pointerId !== drag.id) return
        flick.push(event.clientX, event.timeStamp || performance.now())
        updatePointerLight(
          event.clientX,
          event.clientY,
          drag.boxLeft,
          drag.boxTop,
          drag.boxWidth,
          drag.boxHeight,
        )
        const dx = event.clientX - drag.startX
        if (!drag.moved && Math.abs(dx) <= drag.slop) {
          paintAfterSprings(paint)
          return
        }
        drag.moved = true
        latestMoveX = event.clientX
        if (moveFrame) return
        moveFrame = requestAnimationFrame(() => {
          moveFrame = 0
          if (!drag) return
          const raw = drag.startPos + (latestMoveX - drag.startX) / travel
          // Asymptotically bounded rubberband end-stop (<= 2.5px-3px) so the thumb never leaves the track
          const p = clampSwitchDragPos(raw, maxOvershootPos)
          posSpring.tune(TRACK)
          posSpring.set(p)
          onSpring.tune(GLOW)
          onSpring.set(p > 0.5 ? 1 : 0)
        })
      }

      const finishPointer = (event: PointerEvent, cancelled: boolean) => {
        if (!drag || event.pointerId !== drag.id) return
        const { moved, releaseInteraction } = drag
        const flickVel = flick.velocity(event.timeStamp || performance.now())
        flick.reset()
        drag = null
        state.lightMix = 0
        cancelAnimationFrame(moveFrame)
        moveFrame = 0
        releaseInteraction()

        if (root.hasPointerCapture?.(event.pointerId)) {
          try {
            root.releasePointerCapture(event.pointerId)
          } catch {
            // Ignore
          }
        }

        const current = latestRef.current.checked

        if (cancelled) {
          posSpring.tune(TOGGLE)
          posSpring.set(current ? 1 : 0)
          onSpring.tune(GLOW)
          onSpring.set(current ? 1 : 0)
          releaseThumb(0)
          return
        }

        // Apple-style flick gesture: fast horizontal flick (>= 0.11 px/ms) commits in flick direction
        let next: boolean
        if (!moved) {
          next = !current
        } else if (Math.abs(flickVel) >= FLICK_SPEED) {
          next = flickVel > 0
        } else {
          next = posSpring.target > 0.5
        }

        suppressClick = true
        clickTimer = window.setTimeout(() => {
          suppressClick = false
        }, 400)

        if (moved) {
          releaseThumb(0)
        } else {
          // Keep crystal refractive droplet lifted briefly on tap so it visibly glides across
          releaseThumb(250)
        }

        const nextTarget = next ? 1 : 0
        posSpring.tune(TOGGLE)
        posSpring.set(nextTarget)
        onSpring.tune(GLOW)
        onSpring.set(nextTarget)

        if (!latestRef.current.disabled && next !== current) {
          committingPointer = true
          try {
            input.click()
          } finally {
            committingPointer = false
          }
        }
      }

      const onUp = (event: PointerEvent) => finishPointer(event, false)
      const onCancel = (event: PointerEvent) => finishPointer(event, true)
      const onWindowBlur = () => {
        if (!drag) return
        const { id, releaseInteraction } = drag
        drag = null
        state.lightMix = 0
        flick.reset()
        cancelAnimationFrame(moveFrame)
        moveFrame = 0
        releaseInteraction()
        if (root.hasPointerCapture?.(id)) {
          try {
            root.releasePointerCapture(id)
          } catch {
            // Ignore
          }
        }
        const current = latestRef.current.checked
        posSpring.tune(TOGGLE)
        posSpring.set(current ? 1 : 0)
        onSpring.tune(GLOW)
        onSpring.set(current ? 1 : 0)
        releaseThumb(0)
      }
      const onDragStart = (event: DragEvent) => event.preventDefault()

      const onClick = (event: MouseEvent) => {
        if (suppressClick && event.detail > 0) {
          suppressClick = false
          event.preventDefault()
          event.stopPropagation()
          return
        }
        if (
          !committingPointer &&
          !latestRef.current.disabled &&
          event.target === input
        ) {
          pressThumb()
          releaseThumb(180)
        }
      }

      const onKey = (event: KeyboardEvent) => {
        if (
          (event.key !== 'Enter' && event.key !== ' ') ||
          latestRef.current.disabled
        ) {
          return
        }
        event.preventDefault()
        if (!event.repeat) input.click()
      }

      root.addEventListener('pointerdown', onDown)
      root.addEventListener('pointermove', onMove)
      root.addEventListener('pointerup', onUp)
      root.addEventListener('pointercancel', onCancel)
      root.addEventListener('lostpointercapture', onCancel)
      root.addEventListener('dragstart', onDragStart)
      root.addEventListener('click', onClick)
      window.addEventListener('blur', onWindowBlur)
      input.addEventListener('keydown', onKey)

      return () => {
        cancelAnimationFrame(moveFrame)
        clearTimeout(releaseTimer)
        clearTimeout(clickTimer)
        if (drag) {
          drag.releaseInteraction()
          drag = null
        }
        syncRef.current = null
        root.removeAttribute('data-lifted')
        root.removeAttribute('data-webgl-ready')
        posSpring.stop()
        onSpring.stop()
        liftSpring.stop()
        jelly.stop()
        root.removeEventListener('pointerdown', onDown)
        root.removeEventListener('pointermove', onMove)
        root.removeEventListener('pointerup', onUp)
        root.removeEventListener('pointercancel', onCancel)
        root.removeEventListener('lostpointercapture', onCancel)
        root.removeEventListener('dragstart', onDragStart)
        root.removeEventListener('click', onClick)
        window.removeEventListener('blur', onWindowBlur)
        input.removeEventListener('keydown', onKey)
      }
    }, [
      canvasHeight,
      canvasWidth,
      glassEnabled,
      inset,
      isDark,
      isErrorColor,
      isSmall,
      liftedHeight,
      liftedWidth,
      maxOvershootPos,
      padX,
      padY,
      restHeight,
      restWidth,
      trackHeight,
      trackWidth,
      travel,
    ])

    const prevCheckedRef = useRef(checked)
    useLayoutEffect(() => {
      if (prevCheckedRef.current !== checked) {
        prevCheckedRef.current = checked
        syncRef.current?.(checked, false)
      }
    }, [checked])

    if (!glassEnabled) {
      return (
        <Box
          ref={rootRef}
          component="span"
          className={[
            'zay-plain-switch',
            isSmall ? 'zay-plain-switch--sm' : '',
            edge === 'end' ? 'zay-lg-switch--edge-end' : '',
            checked ? 'is-checked' : '',
            disabled ? 'is-disabled' : '',
            isDark ? 'is-dark' : '',
            isErrorColor ? 'is-error' : '',
            className ?? '',
          ]
            .filter(Boolean)
            .join(' ')}
          style={style}
          sx={sx}
          data-checked={checked ? '' : undefined}
        >
          <input
            {...(rest as React.InputHTMLAttributes<HTMLInputElement>)}
            {...extraInputProps}
            ref={inputRef}
            id={id}
            type="checkbox"
            role="switch"
            name={name}
            value={value == null ? undefined : String(value)}
            checked={checked}
            disabled={disabled}
            aria-label={ariaLabel ?? extraInputProps?.['aria-label']}
            onBlur={onBlur ?? extraInputProps?.onBlur}
            onFocus={onFocus ?? extraInputProps?.onFocus}
            onChange={(event) => {
              const next = event.currentTarget.checked
              if (checkedProp === undefined) setUncontrolled(next)
              onChange?.(event, next)
            }}
            className="zay-plain-switch__input"
          />
          <span className="zay-plain-switch__track" aria-hidden="true">
            <span className="zay-plain-switch__thumb" />
          </span>
        </Box>
      )
    }

    return (
      <Box
        ref={rootRef}
        component="span"
        className={[
          'zay-lg-switch',
          edge === 'end' ? 'zay-lg-switch--edge-end' : '',
          disabled ? 'is-disabled' : '',
          isDark ? 'is-dark' : '',
          className ?? '',
        ]
          .filter(Boolean)
          .join(' ')}
        style={
          {
            width: trackWidth,
            height: trackHeight,
            borderRadius: trackHeight / 2,
            ...(color === 'error' ? { '--lg-switch-on': 'var(--cv-red)' } : {}),
            ...style,
          } as React.CSSProperties
        }
        sx={sx}
        data-checked={checked ? '' : undefined}
      >
        <input
          {...(rest as React.InputHTMLAttributes<HTMLInputElement>)}
          {...extraInputProps}
          ref={inputRef}
          id={id}
          type="checkbox"
          role="switch"
          name={name}
          value={value == null ? undefined : String(value)}
          checked={checked}
          disabled={disabled}
          aria-label={ariaLabel ?? extraInputProps?.['aria-label']}
          onBlur={onBlur ?? extraInputProps?.onBlur}
          onFocus={onFocus ?? extraInputProps?.onFocus}
          onChange={(event) => {
            const next = event.currentTarget.checked
            if (checkedProp === undefined) setUncontrolled(next)
            onChange?.(event, next)
          }}
          className="zay-lg-switch__input"
        />

        {/* Shared WebGL2 (#version 300 es) optical Liquid Glass layer (free at rest) */}
        <canvas
          ref={webglCanvasRef}
          className="zay-lg-switch__webgl"
          aria-hidden="true"
          style={{
            left: -padX,
            top: -padY,
            width: canvasWidth,
            height: canvasHeight,
          }}
        />

        {/* Zero-flash DOM + SVG refraction fallback (hidden seamlessly once WebGL2 paints frame 1) */}
        <span className="zay-lg-switch__track" aria-hidden="true">
          <span ref={fillRef} className="zay-lg-switch__fill" />
        </span>

        <span
          ref={thumbRef}
          className="zay-lg-switch__thumb"
          style={{
            width: liftedWidth,
            height: liftedHeight,
            borderRadius: liftedHeight / 2,
          }}
          aria-hidden="true"
        >
          <span ref={lensShadowRef} className="zay-lg-switch__lens-shadow" />
          <span ref={lensGlassRef} className="zay-lg-switch__lens-glass" />
          <span ref={solidRef} className="zay-lg-switch__solid" />
        </span>
      </Box>
    )
  },
)

Switch.displayName = 'LiquidGlassSwitch'
