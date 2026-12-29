import { useTheme } from '@mui/material/styles'
import React, { useEffect, useLayoutEffect, useMemo, useRef } from 'react'

import { useGlassEffectEnabled } from '@/components/layout/liquid-glass/glass-mode'
import { useGlassPointerLight } from '@/components/layout/liquid-glass/press'
import { useLiquidRefraction } from '@/components/layout/liquid-glass/refraction'
import {
  beginGlassInteraction,
  clamp,
  createFlickTracker,
  createJelly,
  createSpring,
  paintAfterSprings,
  prefersReducedMotion,
  rubberband,
  springFrom,
  SPRINGS,
} from '@/components/layout/liquid-glass/spring'

// Critically damped settle so the segmented lens never bounces back above 0 after landing
const SEG_LIFT_SETTLE = springFrom(0.28, 0.96)

export interface LiquidSegmentedOption<T extends string = string> {
  value: T
  label: React.ReactNode
  icon?: React.ReactNode
  indicator?: boolean
  disabled?: boolean
  title?: string
}

export interface LiquidSegmentedProps<T extends string = string> {
  options: LiquidSegmentedOption<T>[]
  value: T | undefined
  onChange?: (value: T) => void
  size?: 'sm' | 'md'
  fullWidth?: boolean
  className?: string
  style?: React.CSSProperties
  'aria-label'?: string
}

interface ItemGeo {
  left: number
  width: number
  centerX: number
}

/**
 * iOS 26 Segmented Control modeled after `9und30/glassy-liquid` `#c-segmented`
 * (`GlassSegmentedElement`, MIT License):
 *
 * High-FPS architecture (100% pixel-identical):
 * - Single shared spring rAF loop (jelly stretch merged with x/w/lift springs → strictly 1 paint/frame).
 * - Direct leaf opacity writes on `lensShadow` & `lensGlass` (no `--gl-o` CSS variable cascade).
 * - Resting state disables `backdrop-filter` via `:not([data-lifted])` (zero idle GPU targets).
 * - Cached bar rect on `onDown` + rAF-coalesced `pointermove` (zero drag-time reflows).
 */
export function LiquidSegmented<T extends string = string>({
  options,
  value,
  onChange,
  size = 'md',
  fullWidth = false,
  className,
  style,
  'aria-label': ariaLabel,
}: LiquidSegmentedProps<T>) {
  const theme = useTheme()
  const isDark = theme.palette.mode === 'dark'
  const glassEnabled = useGlassEffectEnabled()

  const barRef = useRef<HTMLDivElement>(null)
  const pillRef = useRef<HTMLSpanElement>(null)
  const lensRef = useRef<HTMLSpanElement>(null)
  const lensShadowRef = useRef<HTMLSpanElement>(null)
  const lensGlassRef = useRef<HTMLSpanElement>(null)
  const itemsRef = useRef<Array<HTMLButtonElement | null>>([])
  const contentsRef = useRef<Array<HTMLSpanElement | null>>([])

  const activeIndex = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  )

  const latestRef = useRef({
    options,
    activeIndex,
    onChange,
    size,
  })
  latestRef.current = { options, activeIndex, onChange, size }

  // Clear G2-squircle optical lens upgraded with 1/1.4 convex bezel profile + spectral dispersion
  const lensShape = useMemo(
    () => ({
      kind: 'lens' as const,
      bezel: size === 'sm' ? 9.5 : 11,
      thickness: size === 'sm' ? 14 : 16,
      zoom: 1.16,
      dispersion: 0.65,
      strength: 1,
    }),
    [size],
  )

  useLiquidRefraction(lensGlassRef, lensShape, glassEnabled)
  useGlassPointerLight(barRef, { disabled: !glassEnabled })

  const apiRef = useRef<{ syncIndex: (idx: number, animate: boolean) => void } | null>(
    null,
  )

  useLayoutEffect(() => {
    if (!glassEnabled) {
      apiRef.current = null
      return
    }
    const bar = barRef.current
    const pill = pillRef.current
    const lens = lensRef.current
    const lensShadow = lensShadowRef.current
    const lensGlass = lensGlassRef.current
    const contents = contentsRef.current
    if (!bar || !pill || !lens || !lensShadow || !lensGlass) return

    const liftOutX = size === 'sm' ? 5 : 6
    const liftOutY = size === 'sm' ? 5 : 6
    const magnification = 0.08

    let geos: ItemGeo[] = []
    let padY = 2.5
    let itemH = 31
    let centerY = 18
    let lw = 76
    let lh = 43
    let current = latestRef.current.activeIndex
    let highlighted = -1
    let lensVisible = false

    const state = { cx: 38, w: 60, lift: 0, stretch: 0 }
    let moveFrame = 0
    let latestMoveEvent: PointerEvent | null = null
    let gesture: {
      id: number
      startX: number
      offset: number
      moved: boolean
      startedAt: number
      barLeft: number
      invScaleX: number
      releaseInteraction: () => void
    } | null = null
    let dropTimer = 0
    let clickTimer = 0
    let suppressClick = false
    const flick = createFlickTracker(80)

    const setHighlighted = (idx: number) => {
      if (idx === highlighted) return
      highlighted = idx
      itemsRef.current.forEach((btn, i) => {
        if (!btn) return
        if (i === idx) btn.setAttribute('data-current', '')
        else btn.removeAttribute('data-current')
      })
    }

    const indexAt = (cx: number) => {
      let best = 0
      let bestDist = Infinity
      for (let i = 0; i < geos.length; i++) {
        if (latestRef.current.options[i]?.disabled) continue
        const d = Math.abs(geos[i].centerX - cx)
        if (d < bestDist) {
          bestDist = d
          best = i
        }
      }
      return best
    }

    const measure = () => {
      const barRect = bar.getBoundingClientRect()
      if (!barRect.width || !barRect.height) return
      const cs = getComputedStyle(bar)
      padY = parseFloat(cs.paddingTop) || 2.5
      const padB = parseFloat(cs.paddingBottom) || padY
      itemH = Math.max(18, bar.clientHeight - padY - padB)
      centerY = padY + itemH / 2

      geos = latestRef.current.options.map((_, i) => {
        const el = itemsRef.current[i]
        if (!el) return { left: 0, width: 60, centerX: 30 }
        const left = el.offsetLeft
        const width = el.offsetWidth
        return { left, width, centerX: left + width / 2 }
      })

      const maxW = Math.max(40, ...geos.map((g) => g.width))
      lw = Math.round(maxW + 2 * liftOutX)
      lh = Math.round(itemH + 2 * liftOutY)

      for (const el of [lens, pill]) {
        el.style.width = `${lw}px`
        el.style.height = `${lh}px`
        el.style.borderRadius = `${(lh / 2).toFixed(2)}px`
      }
    }

    const paint = () => {
      if (!lw || !lh || !geos.length) return
      const lift = glassEnabled ? clamp(state.lift, 0, 1.18) : 0
      const clampedLift = clamp(lift, 0, 1)
      const stretch = glassEnabled
        ? clamp(state.stretch, 0, 0.28) * clampedLift
        : 0

      const restW = Math.max(12, state.w)
      const restH = Math.max(12, itemH)
      const liftW = state.w + 2 * liftOutX
      const width = restW + (liftW - restW) * lift
      const height = restH + (lh - restH) * lift

      const firstCenter = geos[0].centerX
      const lastCenter = geos[geos.length - 1].centerX
      const maxGive = size === 'sm' ? 4 : 5
      const safeCx = clamp(state.cx, firstCenter - maxGive * 1.4, lastCenter + maxGive * 1.4)

      const sx = (width / lw) * (1 + stretch)
      const sy = height / lh / Math.sqrt(1 + stretch)
      const tx = safeCx - lw / 2
      const ty = centerY - lh / 2
      const transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0px) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`

      pill.style.transform = transform
      pill.style.opacity = (1 - clampedLift ** 2).toFixed(3)

      const showLens = clampedLift > 0.002
      if (showLens !== lensVisible) {
        lensVisible = showLens
        lens.style.visibility = showLens ? 'visible' : 'hidden'
      }
      if (showLens) {
        const op = clampedLift.toFixed(3)
        lens.style.transform = transform
        lensShadow.style.opacity = op
        lensGlass.style.opacity = op
      } else {
        lensShadow.style.opacity = '0'
        lensGlass.style.opacity = '0'
      }

      // Smoothly swell items as the glass lens passes underneath them (exact 9und30 magnify curve)
      const half = (state.w + 2 * liftOutX) / 2
      for (let i = 0; i < geos.length; i++) {
        const content = contentsRef.current[i]
        const g = geos[i]
        if (!content || !g) continue
        const dist = Math.abs(g.centerX - state.cx)
        const k = clamp(1 - dist / Math.max(1, half), 0, 1) * clampedLift
        if (k > 0.001) {
          content.style.scale = (1 + magnification * k).toFixed(4)
        } else if (content.style.scale) {
          content.style.scale = ''
        }
      }

      const currentCenter = geos[current]?.centerX ?? state.cx
      setHighlighted(
        gesture || Math.abs(state.cx - currentCenter) > 1
          ? indexAt(state.cx)
          : current,
      )

      if (!gesture && lift < 0.015 && stretch < 0.002) {
        delete bar.dataset.lifted
      }
    }

    const jelly = createJelly(
      (val) => {
        state.stretch = val
        paintAfterSprings(paint)
      },
      0.26,
      1100,
    )

    const xSpring = createSpring(38, SPRINGS.snap, (val, vel) => {
      state.cx = val
      if (state.lift > 0.05) jelly.feed(vel)
      paintAfterSprings(paint)
    })

    const wSpring = createSpring(60, SPRINGS.snap, (val) => {
      state.w = val
      paintAfterSprings(paint)
    })

    const liftSpring = createSpring(0, SPRINGS.lift, (val) => {
      state.lift = val
      paintAfterSprings(paint)
    })

    const onDown = (event: PointerEvent) => {
      if (!event.isPrimary || event.button !== 0 || gesture || !geos.length) return
      clearTimeout(dropTimer)
      measure()

      const r = bar.getBoundingClientRect()
      const invScaleX = bar.offsetWidth / Math.max(1, r.width)
      const x = (event.clientX - r.left) * invScaleX
      const g = geos[current]
      const onSel = g && Math.abs(x - g.centerX) < g.width / 2

      gesture = {
        id: event.pointerId,
        startX: event.clientX,
        offset: onSel ? state.cx - x : 0,
        moved: false,
        startedAt: performance.now(),
        barLeft: r.left,
        invScaleX,
        releaseInteraction: beginGlassInteraction(),
      }
      flick.reset()
      flick.push(event.clientX, event.timeStamp || performance.now())
      suppressClick = false

      if (glassEnabled) {
        bar.dataset.lifted = ''
        bar.style.setProperty(
          '--lg-x',
          `${(((event.clientX - r.left) / Math.max(1, r.width)) * 100).toFixed(1)}%`,
        )
        bar.style.setProperty(
          '--lg-y',
          `${(((event.clientY - r.top) / Math.max(1, r.height)) * 100).toFixed(1)}%`,
        )
        liftSpring.tune(SPRINGS.lift)
        if (!prefersReducedMotion()) liftSpring.set(1)
      }

      if (!onSel) {
        const idx = indexAt(x)
        const gi = geos[idx]
        if (gi) {
          xSpring.tune(SPRINGS.snap)
          wSpring.tune(SPRINGS.snap)
          xSpring.set(gi.centerX)
          wSpring.set(gi.width)
        }
      }
      paint()
    }

    const processMove = (event: PointerEvent) => {
      if (!gesture || event.pointerId !== gesture.id) return
      const first = geos[0]
      const last = geos[geos.length - 1]
      if (!first || !last) return
      const raw = (event.clientX - gesture.barLeft) * gesture.invScaleX + gesture.offset
      const give = size === 'sm' ? 4 : 5
      const clamped =
        raw < first.centerX
          ? first.centerX + rubberband(raw - first.centerX, give, 0.45)
          : raw > last.centerX
            ? last.centerX + rubberband(raw - last.centerX, give, 0.45)
            : raw

      xSpring.tune(SPRINGS.drag)
      wSpring.tune(SPRINGS.drag)
      xSpring.set(clamped)
      const gi = geos[indexAt(clamped)]
      if (gi) wSpring.set(gi.width)
    }

    const onMove = (event: PointerEvent) => {
      if (!gesture || event.pointerId !== gesture.id) return
      flick.push(event.clientX, event.timeStamp || performance.now())
      if (!gesture.moved && Math.abs(event.clientX - gesture.startX) > 4) {
        gesture.moved = true
        try {
          bar.setPointerCapture(event.pointerId)
        } catch {
          // Ignore
        }
      }
      if (!gesture.moved) return
      latestMoveEvent = event
      if (moveFrame) return
      moveFrame = requestAnimationFrame(() => {
        moveFrame = 0
        if (latestMoveEvent) {
          const ev = latestMoveEvent
          latestMoveEvent = null
          processMove(ev)
        }
      })
    }

    const finish = (event: PointerEvent, commit: boolean) => {
      if (!gesture || event.pointerId !== gesture.id) return
      const { moved, barLeft, invScaleX, releaseInteraction } = gesture
      const flickVel = flick.velocity(event.timeStamp || performance.now())
      flick.reset()
      gesture = null
      cancelAnimationFrame(moveFrame)
      moveFrame = 0
      latestMoveEvent = null
      releaseInteraction()

      if (bar.hasPointerCapture?.(event.pointerId)) {
        try {
          bar.releasePointerCapture(event.pointerId)
        } catch {
          // Ignore
        }
      }

      let destIdx = commit
        ? indexAt(moved ? state.cx : (event.clientX - barLeft) * invScaleX)
        : current
      // Apple-style flick gesture: quick horizontal flick advances to adjacent enabled segment
      if (commit && moved && destIdx === current && Math.abs(flickVel) >= 0.14) {
        const dir = flickVel > 0 ? 1 : -1
        for (let step = 1; step < geos.length; step++) {
          const cand = current + dir * step
          if (cand < 0 || cand >= geos.length) break
          if (!latestRef.current.options[cand]?.disabled) {
            destIdx = cand
            break
          }
        }
      }
      const destGeo = geos[destIdx]

      if (moved || commit) {
        suppressClick = true
        clearTimeout(clickTimer)
        clickTimer = window.setTimeout(() => {
          suppressClick = false
        }, 120)
      }

      if (commit && destGeo) {
        current = destIdx
        xSpring.tune(SPRINGS.snap)
        wSpring.tune(SPRINGS.snap)
        xSpring.set(destGeo.centerX)
        wSpring.set(destGeo.width)
        const opt = latestRef.current.options[destIdx]
        if (opt && !opt.disabled && destIdx !== latestRef.current.activeIndex) {
          latestRef.current.onChange?.(opt.value)
        }
      } else if (geos[current]) {
        xSpring.tune(SPRINGS.snap)
        wSpring.tune(SPRINGS.snap)
        xSpring.set(geos[current].centerX)
        wSpring.set(geos[current].width)
      }

      // Hold the lifted glass droplet briefly on a tap (exact 9und30 140ms) so the lift reads, then settle.
      clearTimeout(dropTimer)
      const drop = () => {
        if (!gesture) {
          liftSpring.tune(SEG_LIFT_SETTLE)
          liftSpring.set(0)
        }
      }
      if (commit && !moved) {
        dropTimer = window.setTimeout(drop, 140)
      } else {
        drop()
      }
    }

    const onUp = (e: PointerEvent) => finish(e, true)
    const onCancel = (e: PointerEvent) => finish(e, false)
    const onWindowBlur = () => {
      if (!gesture) return
      const { releaseInteraction } = gesture
      gesture = null
      cancelAnimationFrame(moveFrame)
      moveFrame = 0
      latestMoveEvent = null
      releaseInteraction()
      if (geos[current]) {
        xSpring.tune(SPRINGS.snap)
        wSpring.tune(SPRINGS.snap)
        xSpring.set(geos[current].centerX)
        wSpring.set(geos[current].width)
      }
      liftSpring.tune(SEG_LIFT_SETTLE)
      liftSpring.set(0)
    }

    const onClickCapture = (e: MouseEvent) => {
      if (suppressClick && e.detail !== 0) {
        suppressClick = false
        e.preventDefault()
        e.stopPropagation()
      }
    }

    const ro = new ResizeObserver(() => {
      measure()
      if (!gesture && geos[current]) {
        xSpring.set(geos[current].centerX, true)
        wSpring.set(geos[current].width, true)
        paint()
      }
    })

    measure()
    if (geos[current]) {
      xSpring.set(geos[current].centerX, true)
      wSpring.set(geos[current].width, true)
    }
    setHighlighted(current)
    paint()

    ro.observe(bar)
    bar.addEventListener('pointerdown', onDown)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('blur', onWindowBlur)
    bar.addEventListener('click', onClickCapture, true)

    apiRef.current = {
      syncIndex: (idx: number, animate: boolean) => {
        if (gesture) return
        current = idx
        measure()
        const g = geos[idx]
        if (!g) return
        xSpring.tune(SPRINGS.snap)
        wSpring.tune(SPRINGS.snap)
        xSpring.set(g.centerX, !animate)
        wSpring.set(g.width, !animate)
        paint()
      },
    }

    return () => {
      clearTimeout(dropTimer)
      clearTimeout(clickTimer)
      cancelAnimationFrame(moveFrame)
      if (gesture) {
        gesture.releaseInteraction()
        gesture = null
      }
      apiRef.current = null
      xSpring.stop()
      wSpring.stop()
      liftSpring.stop()
      jelly.stop()
      ro.disconnect()
      bar.removeEventListener('pointerdown', onDown)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('blur', onWindowBlur)
      bar.removeEventListener('click', onClickCapture, true)
      delete bar.dataset.lifted
      contents.forEach((c) => {
        if (c) c.style.scale = ''
      })
    }
  }, [options.length, size, fullWidth, glassEnabled])

  useEffect(() => {
    apiRef.current?.syncIndex(activeIndex, true)
  }, [activeIndex])

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    let dir = 0
    if (e.key === 'ArrowRight') dir = 1
    else if (e.key === 'ArrowLeft') dir = -1
    else if (e.key !== 'Home' && e.key !== 'End') return
    e.preventDefault()

    let next = activeIndex
    if (dir !== 0) {
      for (let step = 0; step < options.length; step++) {
        next = (next + dir + options.length) % options.length
        if (!options[next]?.disabled) break
      }
    } else if (e.key === 'Home') {
      next = options.findIndex((o) => !o.disabled)
    } else if (e.key === 'End') {
      for (let i = options.length - 1; i >= 0; i--) {
        if (!options[i]?.disabled) {
          next = i
          break
        }
      }
    }
    if (next >= 0 && options[next] && !options[next].disabled) {
      onChange?.(options[next].value)
      itemsRef.current[next]?.focus()
    }
  }

  return (
    <div
      ref={barRef}
      role="tablist"
      aria-label={ariaLabel}
      onKeyDown={handleKeyDown}
      className={[
        'zay-lg-segmented',
        size === 'sm' ? 'zay-lg-segmented--sm' : '',
        fullWidth ? 'zay-lg-segmented--full' : '',
        isDark ? 'is-dark' : '',
        className ?? '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={style}
    >
      {glassEnabled && (
        <>
          <span className="zay-lg-seg__track" aria-hidden="true" />
          <span className="zay-lg-specular-ring" aria-hidden="true" />
          <span ref={pillRef} className="zay-lg-seg__pill" aria-hidden="true" />

          <span ref={lensRef} className="zay-lg-seg__lens" aria-hidden="true">
            <span ref={lensShadowRef} className="zay-lg-seg__lens-shadow" />
            <span ref={lensGlassRef} className="zay-lg-seg__lens-glass" />
          </span>
        </>
      )}

      {options.map((opt, idx) => {
        const selected = idx === activeIndex
        return (
          <button
            key={String(opt.value)}
            ref={(el) => {
              itemsRef.current[idx] = el
            }}
            type="button"
            role="tab"
            title={opt.title}
            disabled={opt.disabled}
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            className="zay-lg-seg__item"
            onClick={() => {
              if (!opt.disabled && opt.value !== value) {
                onChange?.(opt.value)
              }
            }}
          >
            <span
              ref={(el) => {
                contentsRef.current[idx] = el
              }}
              className="zay-lg-seg__content"
            >
              {opt.icon != null && (
                <span className="zay-lg-seg__icon">{opt.icon}</span>
              )}
              <span className="zay-lg-seg__label">{opt.label}</span>
              {opt.indicator && (
                <span className="zay-lg-seg__dot" aria-hidden="true" />
              )}
            </span>
          </button>
        )
      })}
    </div>
  )
}
