/**
 * Liquid Glass touch response: the shape swells under the pointer, leans and
 * stretches toward a drag like a droplet held by surface tension, lights up
 * where touched (--lg-x / --lg-y), and lets go with a soft jelly wobble.
 *
 * Ported from zakisheriff/Liquid-Glass (MIT License, Copyright (c) 2026 Zaki Sheriff).
 */
import { useEffect } from 'react'

import {
  beginGlassInteraction,
  createSpring,
  paintAfterSprings,
  rubberband,
  springFrom,
  SPRINGS,
} from './spring'

const FOLLOW = springFrom(0.2, 0.82)

export interface PressOptions {
  grow?: number
  lean?: number
  stretch?: number
  disabled?: boolean
}

export function useGlassPress(
  ref: React.RefObject<HTMLElement | null>,
  options: PressOptions = {},
) {
  const { grow, lean = 8, stretch = 0.18, disabled = false } = options

  useEffect(() => {
    const el = ref.current
    if (!el || disabled) return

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

    const springs = (['sx', 'sy', 'tx', 'ty'] as const).map((key) =>
      createSpring(key[0] === 's' ? 1 : 0, SPRINGS.release, (value) => {
        v[key] = value
        paintAfterSprings(paint)
      }),
    )

    const to = (targets: number[], feel: typeof SPRINGS.press) => {
      springs.forEach((s, i) => {
        s.tune(feel)
        s.set(targets[i])
      })
    }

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
      el.style.setProperty(
        '--lg-x',
        `${(((event.clientX - box.left) / Math.max(1, box.width)) * 100).toFixed(1)}%`,
      )
      el.style.setProperty(
        '--lg-y',
        `${(((event.clientY - box.top) / Math.max(1, box.height)) * 100).toFixed(1)}%`,
      )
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
      to([1, 1, 0, 0], SPRINGS.release)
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
      to([base, base, 0, 0], SPRINGS.press)
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
      window.addEventListener('pointercancel', up)
    }

    const blur = () => up()
    const noDrag = (e: DragEvent) => e.preventDefault()

    el.setAttribute('data-lg-press', '')
    el.addEventListener('dragstart', noDrag)
    el.addEventListener('pointerdown', down)
    window.addEventListener('blur', blur)

    return () => {
      up()
      springs.forEach((s) => s.stop())
      el.removeEventListener('pointerdown', down)
      el.removeEventListener('dragstart', noDrag)
      el.removeAttribute('data-lg-press')
      window.removeEventListener('blur', blur)
      el.style.removeProperty('scale')
      el.style.removeProperty('translate')
    }
  }, [ref, grow, lean, stretch, disabled])
}
