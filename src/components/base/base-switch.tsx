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

import { useLiquidRefraction } from '@/components/layout/liquid-glass/refraction'
import {
  beginGlassInteraction,
  clamp,
  createJelly,
  createSpring,
  paintAfterSprings,
  prefersReducedMotion,
  rubberband,
  springFrom,
} from '@/components/layout/liquid-glass/spring'

/**
 * Bounded iOS-style rubberband clamping for switch thumb drag position.
 * Tracks 1:1 inside [0, 1] and asymptotically resists beyond either end by strictly
 * less than `maxOvershootPos` so the thumb can never leave the switch track no matter
 * how far the pointer moves across the screen.
 */
export function clampSwitchDragPos(
  raw: number,
  maxOvershootPos: number,
): number {
  const limit = Math.max(0, maxOvershootPos)
  if (raw < 0) return rubberband(raw, limit, 0.45)
  if (raw > 1) return 1 + rubberband(raw - 1, limit, 0.45)
  return raw
}

/**
 * Exact 9und30/glassy-liquid `#c-switch` (`GlassSwitchElement` + `ThumbLens`)
 * dimensions and SwiftUI-parameterized spring presets (MIT License):
 *  - press:   duration 0.22s, bounce 0.18 (zeta = 0.82)
 *  - release: duration 0.50s, bounce 0.38 (zeta = 0.62) — gel-like overshoot landing
 *  - toggle:  duration 0.36s, bounce 0.26 (zeta = 0.74) — lively travel with soft bounce
 *  - track:   duration 0.16s, bounce 0.00 (zeta = 1.00) — crisp finger tracking
 *  - glow:    duration 0.40s, bounce 0.00 (zeta = 1.00) — smooth green fill transition
 */
const PRESS = springFrom(0.22, 1 - 0.18)
const RELEASE = springFrom(0.5, 1 - 0.38)
const TOGGLE = springFrom(0.36, 1 - 0.26)
const TRACK = springFrom(0.16, 1)
const GLOW = springFrom(0.4, 1)

type GlassSwitchProps = Omit<SwitchProps, 'onBlur' | 'onFocus'> &
  Pick<React.InputHTMLAttributes<HTMLInputElement>, 'onBlur' | 'onFocus'>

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

    // Exact 9und30 medium geometry (64x28 track, 38x24 resting thumb, 58x38 lifted glass lens, 2px inset)
    // and proportional compact geometry for size="small" (48x22 track, 28x18 thumb, 44x29 lens, 2px inset).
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

    const rootRef = useRef<HTMLSpanElement>(null)
    const inputRef = useRef<HTMLInputElement>(null)
    const fillRef = useRef<HTMLSpanElement>(null)
    const thumbRef = useRef<HTMLSpanElement>(null)
    const solidRef = useRef<HTMLSpanElement>(null)
    const lensShadowRef = useRef<HTMLSpanElement>(null)
    const lensGlassRef = useRef<HTMLSpanElement>(null)
    const syncRef = useRef<((checked: boolean, userTriggered: boolean) => void) | null>(
      null,
    )

    useImperativeHandle(forwardedRef, () => inputRef.current!)

    const [uncontrolled, setUncontrolled] = useState(Boolean(defaultChecked))
    const checked = checkedProp ?? uncontrolled
    const latestRef = useRef({ checked, disabled })
    latestRef.current = { checked, disabled }

    // Real optical clear Liquid Glass lens matching 9und30 ThumbLens (bezel 11, refraction ~10, zoom 1.14).
    // Globally cached in refraction.ts so all 40+ switches share ONE single 58x38 SVG filter & rim PNG.
    const lensShape = useMemo(
      () => ({
        kind: 'lens' as const,
        bezel: isSmall ? 9 : 11,
        thickness: isSmall ? 9 : 11,
        zoom: 1.14,
        dispersion: 0.35,
        strength: 1,
      }),
      [isSmall],
    )
    useLiquidRefraction(lensGlassRef, lensShape, true)

    useLayoutEffect(() => {
      const root = rootRef.current
      const input = inputRef.current
      const fill = fillRef.current
      const thumb = thumbRef.current
      const solid = solidRef.current
      const lensShadow = lensShadowRef.current
      const lensGlass = lensGlassRef.current
      if (!root || !input || !fill || !thumb || !solid || !lensShadow || !lensGlass) {
        return
      }

      const state = {
        pos: latestRef.current.checked ? 1 : 0,
        on: latestRef.current.checked ? 1 : 0,
        lift: 0,
        stretch: 0,
      }
      let wasLifted = false
      let moveFrame = 0
      let latestMoveX = 0
      let releaseTimer = 0
      let clickTimer = 0
      let suppressClick = false
      let committingPointer = false
      let drag: {
        id: number
        startX: number
        startPos: number
        moved: boolean
        slop: number
        releaseInteraction: () => void
      } | null = null

      const paint = () => {
        const reduced = prefersReducedMotion()
        const liftVal = reduced ? 0 : clamp(state.lift, 0, 1.25)
        const stretchVal = reduced ? 0 : clamp(state.stretch, 0, 0.25) * clamp(liftVal, 0, 1)

        // Exact 9und30 ThumbLens transform: centered around exact cy = trackHeight / 2 so
        // top/bottom/left/right margins are 100% symmetric at every DPI (including 125% Windows scaling).
        const safePos = clamp(
          state.pos,
          -maxOvershootPos * 1.35,
          1 + maxOvershootPos * 1.35,
        )
        const cx = inset + restWidth / 2 + safePos * travel
        const cy = trackHeight / 2
        const sx =
          (restWidth / liftedWidth + (1 - restWidth / liftedWidth) * liftVal) *
          (1 + stretchVal)
        const sy =
          (restHeight / liftedHeight + (1 - restHeight / liftedHeight) * liftVal) /
          Math.sqrt(1 + stretchVal)

        thumb.style.transform = `translate3d(${(cx - liftedWidth / 2).toFixed(2)}px, ${(cy - liftedHeight / 2).toFixed(2)}px, 0px) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`

        fill.style.opacity = clamp(state.on, 0, 1).toFixed(3)

        // Exact 9und30 solid-to-clear-glass crossfade curve
        const solidOp = reduced ? 1 : clamp(1 - liftVal * 1.7, 0, 1)
        const glassOp = reduced ? 0 : clamp(liftVal * 4, 0, 1)
        solid.style.opacity = solidOp.toFixed(3)

        const lifted = glassOp > 0.002
        if (lifted !== wasLifted) {
          wasLifted = lifted
          root.toggleAttribute('data-lifted', lifted)
          const vis = lifted ? 'visible' : 'hidden'
          lensShadow.style.visibility = vis
          lensGlass.style.visibility = vis
        }
        if (lifted) {
          const opStr = glassOp.toFixed(3)
          lensShadow.style.opacity = opStr
          lensGlass.style.opacity = opStr
        } else {
          lensShadow.style.opacity = '0'
          lensGlass.style.opacity = '0'
        }
      }

      // Exact 9und30 velocity-driven liquid gel stretch (max 0.25 at ~500px/s)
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
        if (prefersReducedMotion()) {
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
          // Exact 9und30 external/keyboard toggle rhythm: lift for 180ms while gliding across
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
        drag = {
          id: event.pointerId,
          startX: event.clientX,
          startPos: posSpring.value,
          moved: false,
          slop: event.pointerType === 'mouse' ? 6 : 10,
          releaseInteraction: beginGlassInteraction(),
        }
        try {
          root.setPointerCapture(event.pointerId)
        } catch {
          // Ignore
        }
        pressThumb()
      }

      const onMove = (event: PointerEvent) => {
        if (!drag || event.pointerId !== drag.id) return
        const dx = event.clientX - drag.startX
        if (!drag.moved && Math.abs(dx) <= drag.slop) return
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
        drag = null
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

        const next = moved ? posSpring.target > 0.5 : !current

        suppressClick = true
        clickTimer = window.setTimeout(() => {
          suppressClick = false
        }, 400)

        if (moved) {
          // Exact 9und30 drag release: settle immediately with gel bounce
          releaseThumb(0)
        } else {
          // Exact 9und30 tap rhythm: keep crystal glass lifted 260ms so it visibly glides across
          // as liquid glass before landing with soft gel overshoot!
          releaseThumb(260)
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
          // Label click or keyboard activation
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
      inset,
      liftedHeight,
      liftedWidth,
      maxOvershootPos,
      restHeight,
      restWidth,
      trackHeight,
      travel,
    ])

    const prevCheckedRef = useRef(checked)
    useLayoutEffect(() => {
      if (prevCheckedRef.current !== checked) {
        prevCheckedRef.current = checked
        syncRef.current?.(checked, false)
      }
    }, [checked])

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
        <span className="zay-lg-switch__track" aria-hidden="true">
          <span ref={fillRef} className="zay-lg-switch__fill" />
        </span>

        {/* Exact 9und30 ThumbLens: laid out at lifted size (58x38) and scaled symmetrically around cy = H/2 */}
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
