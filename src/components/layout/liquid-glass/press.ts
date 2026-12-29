/**
 * Liquid Glass pointer-tracking rim lighting (`HYBRID` surface) and elastic touch response.
 *
 * Upgraded with optical interaction physics from `liquidglass.onemorethink.dev` v4.0:
 * - `useGlassPointerLight`: tracks pointer azimuth (`--lg-angle`) & position (`--lg-x`, `--lg-y`)
 *   ONLY while the cursor is inside the glass surface (rAF-throttled, 0% idle GPU/CPU cost)
 *   so every glass button, segmented control, and floating pill header catches directional
 *   twin-lobe specular light as the cursor glides across it.
 * - `useGlassPress`: wobbly gel hover swell (`hoverX`/`hoverY`), tactile press stretch & lean
 *   (`PULL`), Gaussian radial press bloom (`data-pressed`), and damped spring wobble release.
 */
import { useEffect } from 'react'

import { useGlassEffectEnabled } from './glass-mode'
import {
  beginGlassInteraction,
  createSpring,
  paintAfterSprings,
  prefersReducedMotion,
  rubberband,
  springFrom,
  SPRINGS,
} from './spring'

const FOLLOW = springFrom(0.2, 0.82)

export interface PointerLightOptions {
  disabled?: boolean
}

/**
 * Drives pointer-following directional rim specular (`--lg-angle`) and surface glow
 * (`--lg-x`, `--lg-y`, `data-hovered`) for HYBRID Liquid Glass surfaces.
 */
export function useGlassPointerLight(
  ref: React.RefObject<HTMLElement | null>,
  options: PointerLightOptions = {},
) {
  const { disabled = false } = options
  const glassEnabled = useGlassEffectEnabled()
  const isDisabled = disabled || !glassEnabled

  useEffect(() => {
    const el = ref.current
    if (!el || isDisabled) return

    let moveFrame = 0
    let latestEvent: PointerEvent | null = null
    let cachedRect: DOMRect | null = null

    const update = (event: PointerEvent) => {
      const box = cachedRect ?? el.getBoundingClientRect()
      if (!box.width || !box.height) return
      const rx = (event.clientX - box.left) / box.width
      const ry = (event.clientY - box.top) / box.height
      const dx = rx - 0.5
      const dy = ry - 0.5
      // CSS conic-gradient 0deg is 12 o'clock clockwise; atan2(dy, dx) + 90deg aligns glare to pointer
      const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI + 90
      el.style.setProperty('--lg-x', `${(rx * 100).toFixed(1)}%`)
      el.style.setProperty('--lg-y', `${(ry * 100).toFixed(1)}%`)
      el.style.setProperty('--lg-angle', `${angleDeg.toFixed(1)}deg`)
    }

    const onEnter = (event: PointerEvent) => {
      if (prefersReducedMotion()) return
      cachedRect = el.getBoundingClientRect()
      el.setAttribute('data-hovered', '')
      update(event)
    }

    const onMove = (event: PointerEvent) => {
      if (prefersReducedMotion()) return
      latestEvent = event
      if (moveFrame) return
      moveFrame = requestAnimationFrame(() => {
        moveFrame = 0
        if (latestEvent) {
          const ev = latestEvent
          latestEvent = null
          update(ev)
        }
      })
    }

    const onLeave = () => {
      cancelAnimationFrame(moveFrame)
      moveFrame = 0
      latestEvent = null
      cachedRect = null
      el.removeAttribute('data-hovered')
    }

    el.addEventListener('pointerenter', onEnter, { passive: true })
    el.addEventListener('pointermove', onMove, { passive: true })
    el.addEventListener('pointerleave', onLeave, { passive: true })
    el.addEventListener('pointercancel', onLeave, { passive: true })

    return () => {
      cancelAnimationFrame(moveFrame)
      el.removeAttribute('data-hovered')
      el.removeEventListener('pointerenter', onEnter)
      el.removeEventListener('pointermove', onMove)
      el.removeEventListener('pointerleave', onLeave)
      el.removeEventListener('pointercancel', onLeave)
    }
  }, [ref, isDisabled])
}

export interface PressOptions {
  grow?: number
  hoverGrow?: number
  lean?: number
  stretch?: number
  disabled?: boolean
}

export function useGlassPress(
  ref: React.RefObject<HTMLElement | null>,
  options: PressOptions = {},
) {
  const {
    grow,
    hoverGrow = 0.024,
    lean = 8,
    stretch = 0.18,
    disabled = false,
  } = options
  const glassEnabled = useGlassEffectEnabled()
  const isDisabled = disabled || !glassEnabled

  useGlassPointerLight(ref, { disabled: isDisabled })

  useEffect(() => {
    const el = ref.current
    if (!el || isDisabled) return

    const v = { sx: 1, sy: 1, tx: 0, ty: 0 }
    const paint = () => {
      if (
        Math.abs(v.sx - 1) < 0.0005 &&
        Math.abs(v.sy - 1) < 0.0005 &&
        Math.abs(v.tx) < 0.05 &&
        Math.abs(v.ty) < 0.05
      ) {
        el.style.removeProperty('scale')
        el.style.removeProperty('translate')
        return
      }
      el.style.scale = `${v.sx.toFixed(4)} ${v.sy.toFixed(4)}`
      el.style.translate = `${v.tx.toFixed(2)}px ${v.ty.toFixed(2)}px`
    }

    const sxSpring = createSpring(1, SPRINGS.release, (value) => {
      v.sx = value
      paintAfterSprings(paint)
    })
    const sySpring = createSpring(1, SPRINGS.release, (value) => {
      v.sy = value
      paintAfterSprings(paint)
    })
    const txSpring = createSpring(0, SPRINGS.release, (value) => {
      v.tx = value
      paintAfterSprings(paint)
    })
    const tySpring = createSpring(0, SPRINGS.release, (value) => {
      v.ty = value
      paintAfterSprings(paint)
    })

    const to = (
      targets: [number, number, number, number],
      feel: typeof SPRINGS.press,
    ) => {
      sxSpring.tune(feel)
      sySpring.tune(feel)
      txSpring.tune(feel)
      tySpring.tune(feel)
      sxSpring.set(targets[0])
      sySpring.set(targets[1])
      txSpring.set(targets[2])
      tySpring.set(targets[3])
    }

    let hovered = false
    let pointer: {
      id: number
      x: number
      y: number
      box: DOMRect
      base: number
      w: number
      h: number
      releaseInteraction: () => void
    } | null = null

    const light = (event: PointerEvent, box: DOMRect) => {
      const rx = (event.clientX - box.left) / Math.max(1, box.width)
      const ry = (event.clientY - box.top) / Math.max(1, box.height)
      const angleDeg = (Math.atan2(ry - 0.5, rx - 0.5) * 180) / Math.PI + 90
      el.style.setProperty('--lg-x', `${(rx * 100).toFixed(1)}%`)
      el.style.setProperty('--lg-y', `${(ry * 100).toFixed(1)}%`)
      el.style.setProperty('--lg-angle', `${angleDeg.toFixed(1)}deg`)
    }

    const track = (event: PointerEvent) => {
      if (!pointer) return
      const { box, base, w, h } = pointer
      light(event, box)
      const dx = event.clientX - pointer.x
      const dy = event.clientY - pointer.y
      const dist = Math.hypot(dx, dy)
      const cx = dist ? (dx / dist) ** 2 : 0
      const cy = dist ? (dy / dist) ** 2 : 0
      const span = Math.min(w * cx + h * cy, 64)
      const reach = rubberband(dist, span * stretch * 2, 0.55)
      const ex = (reach * cx) / w
      const ey = (reach * cy) / h
      const tx =
        (Math.sign(dx) * (reach * cx * base)) / 2 +
        rubberband(dx, lean * 0.6, 0.4)
      const ty =
        (Math.sign(dy) * (reach * cy * base)) / 2 +
        rubberband(dy, lean * 0.6, 0.4)
      to(
        [base * (1 + ex - ey * 0.35), base * (1 + ey - ex * 0.35), tx, ty],
        FOLLOW,
      )
    }

    let moveFrame = 0
    let latestMove: PointerEvent | undefined

    const move = (event: PointerEvent) => {
      if (event.pointerId !== pointer?.id) return
      latestMove = event
      if (moveFrame) return
      moveFrame = requestAnimationFrame(() => {
        moveFrame = 0
        if (latestMove) track(latestMove)
      })
    }

    const onEnter = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse' || pointer || prefersReducedMotion()) {
        return
      }
      if (
        (el as HTMLButtonElement).disabled ||
        el.getAttribute('aria-disabled') === 'true'
      ) {
        return
      }
      hovered = true
      if (hoverGrow > 0) {
        // Subtle gel hover swell from liquidglass.onemorethink.dev (hoverX/hoverY)
        sxSpring.tune(SPRINGS.hoverX)
        sySpring.tune(SPRINGS.hoverY)
        sxSpring.set(1 + hoverGrow)
        sySpring.set(1 + hoverGrow * 0.85)
      }
    }

    const onLeave = () => {
      hovered = false
      if (!pointer) {
        to([1, 1, 0, 0], SPRINGS.release)
      }
    }

    const up = (event?: PointerEvent) => {
      if (!pointer || (event && event.pointerId !== pointer.id)) return
      const releaseInteraction = pointer.releaseInteraction
      pointer = null
      releaseInteraction()
      cancelAnimationFrame(moveFrame)
      moveFrame = 0
      latestMove = undefined
      delete el.dataset.pressed
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      if (hovered && hoverGrow > 0 && !prefersReducedMotion()) {
        to([1 + hoverGrow, 1 + hoverGrow * 0.85, 0, 0], SPRINGS.release)
      } else {
        to([1, 1, 0, 0], SPRINGS.release)
      }
    }

    const down = (event: PointerEvent) => {
      if (!event.isPrimary || event.button !== 0 || pointer) return
      if (
        (el as HTMLButtonElement).disabled ||
        el.getAttribute('aria-disabled') === 'true'
      ) {
        return
      }
      const box = el.getBoundingClientRect()
      const w = el.offsetWidth || 1
      const h = el.offsetHeight || 1
      const natural = Math.min(0.18, Math.max(0.06, 7.5 / Math.sqrt(w * h)))
      const amount =
        (grow ?? natural) * (event.pointerType === 'mouse' ? 0.72 : 1)
      const base = 1 + amount
      pointer = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        box,
        base,
        w,
        h,
        releaseInteraction: beginGlassInteraction(),
      }
      el.dataset.pressed = ''
      light(event, box)
      to([base, base, 0, 0], SPRINGS.controlPress)
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
      window.addEventListener('pointercancel', up)
    }

    const blur = () => {
      hovered = false
      up()
    }
    const noDrag = (e: DragEvent) => e.preventDefault()

    el.setAttribute('data-lg-press', '')
    el.addEventListener('dragstart', noDrag)
    el.addEventListener('pointerenter', onEnter, { passive: true })
    el.addEventListener('pointerleave', onLeave, { passive: true })
    el.addEventListener('pointerdown', down)
    window.addEventListener('blur', blur)

    return () => {
      up()
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      sxSpring.stop()
      sySpring.stop()
      txSpring.stop()
      tySpring.stop()
      el.removeEventListener('pointerenter', onEnter)
      el.removeEventListener('pointerleave', onLeave)
      el.removeEventListener('pointerdown', down)
      el.removeEventListener('dragstart', noDrag)
      el.removeAttribute('data-lg-press')
      window.removeEventListener('blur', blur)
      el.style.removeProperty('scale')
      el.style.removeProperty('translate')
    }
  }, [ref, grow, hoverGrow, lean, stretch, isDisabled])
}
