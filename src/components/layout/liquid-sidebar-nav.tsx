import { DragDropProvider, KeyboardSensor, PointerSensor } from '@dnd-kit/react'
import { List } from '@mui/material'
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate } from 'react-router'

import { navItems } from '@/pages/_navigation'

import { SortableItem } from '../base'

import { LayoutItem } from './layout-item'
import { useGlassEffectEnabled } from './liquid-glass/glass-mode'
import type { MirrorController } from './liquid-glass/mirror'
import { useGlassPointerLight } from './liquid-glass/press'
import { useLiquidRefraction } from './liquid-glass/refraction'
import {
  beginGlassInteraction,
  clamp,
  createJelly,
  createSpring,
  paintAfterSprings,
  rubberband,
  springFrom,
  SPRINGS,
} from './liquid-glass/spring'

type NavItem = (typeof navItems)[number]

const SENSORS = [PointerSensor, KeyboardSensor]
const WOBBLE_REACH = 0.17
// Critically damped settle for elevation/opacity so lift descends 1 -> 0 strictly
// monotonically without negative undershoot or post-settle positive bounce flicker.
const LIFT_SETTLE = springFrom(0.26, 0.98)

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / Math.max(1e-4, edge1 - edge0), 0, 1)
  return t * t * (3 - 2 * t)
}

interface LiquidSidebarNavProps {
  menuOrder: string[]
  navItemMap: Map<string, NavItem>
  menuUnlocked: boolean
  isDark: boolean
  isCollapsed: boolean
  onDragEnd: (event: any) => void
  onContextMenu: (event: React.MouseEvent<HTMLElement>) => void
}

interface GlyphMetric {
  host: HTMLElement
  x: number
  y: number
  width: number
  height: number
}

interface ItemMetric {
  top: number
  left: number
  width: number
  height: number
  centerY: number
  centerX: number
}

/**
 * Vertical adaptation of zakisheriff/Liquid-Glass `GlassNav` / `LensTrack`
 * (MIT License, Copyright (c) 2026 Zaki Sheriff) for ZayVerge's sidebar.
 *
 * High-FPS architecture (100% pixel-identical):
 * - Analytical mirror alignment (`mirrorController.syncTransform`) inside `paint()`:
 *   ZERO `getBoundingClientRect()` reflows per frame and ZERO 1-frame mirror lag.
 * - Direct leaf opacity writes on `select` & `rim` (eliminates `--lg-lift` custom-property
 *   inheritance cascade across ~220 real + cloned DOM nodes every frame).
 * - Coalesced rAF `pointermove` tracking with cached bar rect on `onDown`.
 */
export const LiquidSidebarNav = ({
  menuOrder,
  navItemMap,
  menuUnlocked,
  isDark,
  isCollapsed,
  onDragEnd,
  onContextMenu,
}: LiquidSidebarNavProps) => {
  const { t } = useTranslation()
  const location = useLocation()
  const navigate = useNavigate()
  const glassEnabled = useGlassEffectEnabled()

  const barRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const selectRef = useRef<HTMLSpanElement>(null)
  const lensRef = useRef<HTMLSpanElement>(null)
  const rimRef = useRef<HTMLSpanElement>(null)
  const specRingRef = useRef<HTMLSpanElement>(null)
  const mirrorControllerRef = useRef<MirrorController | null>(null)
  const pendingNavRef = useRef<{ path: string; expiresAt: number } | null>(null)

  const orderedItems = useMemo(() => {
    const result: NavItem[] = []
    for (const path of menuOrder) {
      const item = navItemMap.get(path)
      if (item) result.push(item)
    }
    return result
  }, [menuOrder, navItemMap])

  const activeIndex = useMemo(() => {
    const idx = orderedItems.findIndex((item) => item.path === location.pathname)
    return idx >= 0 ? idx : 0
  }, [orderedItems, location.pathname])

  const latestRef = useRef({
    orderedItems,
    activeIndex,
    isCollapsed,
    menuUnlocked,
    pathname: location.pathname,
    navigate,
  })
  latestRef.current = {
    orderedItems,
    activeIndex,
    isCollapsed,
    menuUnlocked,
    pathname: location.pathname,
    navigate,
  }

  // Vertical adaptation of zakisheriff/Liquid-Glass GlassNav lens shape:
  // bezel 14 + zoom 1.06 keeps neighboring 16px labels crisply bent & prismatically fringed
  // inside the top/bottom curved glass lips during vertical drags (never pushing past them).
  const lensShape = useMemo(
    () => ({
      kind: 'lens' as const,
      strength: 1,
      stretch: 1,
      bezel: isCollapsed ? 13 : 14,
      zoom: 1.06,
      dispersion: 1,
      copy: 'refract' as const,
      copyOnly: true,
    }),
    [isCollapsed],
  )

  useLiquidRefraction(
    lensRef,
    lensShape,
    !menuUnlocked && glassEnabled,
    barRef,
    () => glassEnabled && (barRef.current?.hasAttribute('data-lifted') ?? false),
    mirrorControllerRef,
  )
  useGlassPointerLight(barRef, { disabled: menuUnlocked || !glassEnabled })

  const apiRef = useRef<{
    syncIndex: (idx: number, animateLift: boolean) => void
  } | null>(null)

  useLayoutEffect(() => {
    const bar = barRef.current
    const list = listRef.current
    const select = selectRef.current
    const lens = lensRef.current
    const rim = rimRef.current
    const specRing = specRingRef.current
    if (!glassEnabled || !bar || !list || !select || !lens || !rim || menuUnlocked) {
      apiRef.current = null
      return
    }

    let items: ItemMetric[] = []
    let glyphs: GlyphMetric[] = []
    const masked = new Set<HTMLElement>()
    let barW = 210
    let barH = 400
    let slotW = 190
    let slotH = 42
    let baseLeft = 10
    let baseTop = 9
    let baseCenterX = 105
    let baseCenterY = 30
    let W = 212
    let H = 56

    const state = { y: 0, lift: 0, squash: 0 }
    let current = latestRef.current.activeIndex
    let dragging = false
    let dropTimer = 0
    let clickTimer = 0
    let suppressClick = false
    let moveFrame = 0
    let latestMoveEvent: PointerEvent | null = null
    let gesture: {
      id: number
      startX: number
      startY: number
      anchorY: number
      grabOffsetY: number
      moved: boolean
      hovered: number
      startedAt: number
      boxTop: number
      boxLeft: number
      boxRight: number
      scaleY: number
      releaseInteraction: () => void
    } | null = null

    const getButtons = () =>
      Array.from(
        list.querySelectorAll<HTMLElement>(':scope > li > .MuiListItemButton-root'),
      )

    const measure = () => {
      const barRect = bar.getBoundingClientRect()
      if (!barRect.width || !barRect.height) return
      barW = bar.offsetWidth || Math.round(barRect.width)
      barH = bar.offsetHeight || Math.round(barRect.height)
      const scaleX = barRect.width / Math.max(1, barW)
      const scaleY = barRect.height / Math.max(1, barH)
      const buttons = getButtons()
      if (!buttons.length) return

      items = buttons.map((btn) => {
        const r = btn.getBoundingClientRect()
        const left = (r.left - barRect.left) / scaleX
        const top = (r.top - barRect.top) / scaleY
        const width = r.width / scaleX
        const height = r.height / scaleY
        return {
          top,
          left,
          width,
          height,
          centerX: left + width / 2,
          centerY: top + height / 2,
        }
      })

      const first = items[0]
      slotW = first.width
      slotH = first.height
      baseLeft = first.left
      baseTop = first.top
      baseCenterX = first.centerX
      baseCenterY = first.centerY

      const collapsed = latestRef.current.isCollapsed
      const overhangY = collapsed ? 18 : 20
      const overhangX = collapsed ? 16 : 22
      const newH = Math.round(slotH + overhangY)
      const newW = Math.round(slotW + overhangX)
      const lensLeft = `${baseCenterX - newW / 2}px`
      const lensTop = `${baseCenterY - newH / 2}px`
      const selW = `${slotW}px`
      const selH = `${slotH}px`
      const selLeft = `${baseLeft}px`
      const selTop = `${baseTop}px`

      H = newH
      W = newW

      if (lens.style.width !== `${W}px`) lens.style.width = `${W}px`
      if (lens.style.height !== `${H}px`) lens.style.height = `${H}px`
      if (lens.style.left !== lensLeft) lens.style.left = lensLeft
      if (lens.style.top !== lensTop) lens.style.top = lensTop

      if (select.style.width !== selW) select.style.width = selW
      if (select.style.height !== selH) select.style.height = selH
      if (select.style.left !== selLeft) select.style.left = selLeft
      if (select.style.top !== selTop) select.style.top = selTop

      glyphs = buttons.flatMap((btn) =>
        Array.from(
          btn.querySelectorAll<HTMLElement>(
            '.MuiListItemIcon-root, .MuiListItemText-primary',
          ),
        ).map((host) => {
          const r = host.getBoundingClientRect()
          return {
            host,
            x: (r.left - barRect.left) / scaleX,
            y: (r.top - barRect.top) / scaleY,
            width: r.width / scaleX,
            height: r.height / scaleY,
          }
        }),
      )
    }

    const offsetForIndex = (idx: number) => {
      if (!items.length) return 0
      return items[clamp(idx, 0, items.length - 1)].centerY - baseCenterY
    }

    const nearestIndexForOffset = (offsetY: number) => {
      if (!items.length) return 0
      const targetCenterY = baseCenterY + offsetY
      let best = 0
      let bestDist = Infinity
      for (let i = 0; i < items.length; i++) {
        const d = Math.abs(items[i].centerY - targetCenterY)
        if (d < bestDist) {
          bestDist = d
          best = i
        }
      }
      return best
    }

    let wasLiftedAttr = false
    let wasSwitchingAttr = false

    const paint = () => {
      if (!W || !H || !items.length) return
      const y = state.y
      const lift = glassEnabled ? clamp(state.lift, 0, 1.08) : 0
      const squash = glassEnabled ? state.squash : 0
      const clampedLift = clamp(lift, 0, 1)

      // Unified smoothstep crossfade curve: lens + select = 1.0 and real-text mask
      // matches mirror opacity in exact lockstep, reaching 0.000 cleanly before data-lifted turns off.
      const rawVis = glassEnabled ? smoothstep(0.005, 0.34, clampedLift) : 0
      const showLens = glassEnabled && rawVis >= 0.002
      const vis = showLens ? rawVis : 0

      const ky = ((slotH + (H - slotH) * lift) / H) * (1 + squash)
      const kx = ((slotW + (W - slotW) * lift) / W) * (1 - squash * 0.6)

      lens.style.transform = `translate3d(0px, ${y.toFixed(2)}px, 0px) scale(${kx.toFixed(4)}, ${ky.toFixed(4)})`
      select.style.transform = `translate3d(0px, ${y.toFixed(2)}px, 0px)`
      select.style.opacity = (1 - vis).toFixed(3)
      lens.style.opacity = vis.toFixed(3)
      rim.style.opacity = (vis * 0.6).toFixed(3)
      if (specRing) {
        specRing.style.opacity = (vis * 0.78).toFixed(3)
      }

      if (showLens !== wasLiftedAttr) {
        wasLiftedAttr = showLens
        bar.toggleAttribute('data-lifted', showLens)
      }

      const activeIdx = latestRef.current.activeIndex
      const switching =
        showLens &&
        (dragging ||
          Math.abs(y - offsetForIndex(activeIdx)) > slotH * 0.35)
      if (switching !== wasSwitchingAttr) {
        wasSwitchingAttr = switching
        bar.toggleAttribute('data-switching', switching)
      }

      const mirror = mirrorControllerRef.current
      if (mirror) {
        if (showLens && kx > 0.01 && ky > 0.01) {
          const pad = mirror.getPadding()
          const px = W / 2 - baseCenterX / kx + pad
          const py = H / 2 - (baseCenterY + y) / ky + pad
          mirror.syncTransform(barW, barH, px, py, 1 / kx, 1 / ky)
        }
        mirror.setActive(showLens)
      }

      const liveHy = (H * ky) / 2
      const liveHx = (H * kx) / 2
      const runX = Math.max(0, ((W - H) * kx) / 2)
      const lensCx = baseCenterX
      const lensCy = baseCenterY + y
      const solid = `rgb(0 0 0 / ${vis.toFixed(3)})`

      const liveHalfWidth = liveHx + runX
      for (let i = 0; i < glyphs.length; i++) {
        const glyph = glyphs[i]
        const ccx = lensCx - glyph.x
        const ccy = lensCy - glyph.y
        if (
          !showLens ||
          ccx + liveHalfWidth < -1 ||
          ccx - liveHalfWidth > glyph.width + 1 ||
          ccy + liveHy < -1 ||
          ccy - liveHy > glyph.height + 1
        ) {
          if (masked.delete(glyph.host)) {
            glyph.host.style.removeProperty('--lg-content-hide')
          }
          continue
        }
        masked.add(glyph.host)
        glyph.host.style.setProperty(
          '--lg-content-hide',
          [
            'linear-gradient(#000, #000)',
            `radial-gradient(ellipse ${liveHx.toFixed(2)}px ${liveHy.toFixed(2)}px at ${(ccx - runX).toFixed(2)}px ${ccy.toFixed(2)}px, ${solid} calc(100% - 1px), transparent 100%)`,
            `radial-gradient(ellipse ${liveHx.toFixed(2)}px ${liveHy.toFixed(2)}px at ${(ccx + runX).toFixed(2)}px ${ccy.toFixed(2)}px, ${solid} calc(100% - 1px), transparent 100%)`,
            `linear-gradient(${solid}, ${solid}) ${(ccx - runX).toFixed(2)}px ${(ccy - liveHy).toFixed(2)}px / ${(runX * 2).toFixed(2)}px ${(liveHy * 2).toFixed(2)}px no-repeat`,
          ].join(', '),
        )
      }
    }

    const jelly = createJelly((value) => {
      state.squash = value
      paintAfterSprings(paint)
    }, 0.13, 1500)

    const ySpring = createSpring(0, SPRINGS.snap, (value, velocity) => {
      state.y = value
      jelly.feed(velocity, dragging ? WOBBLE_REACH : undefined)
      paintAfterSprings(paint)
    })

    const liftSpring = createSpring(0, SPRINGS.lift, (value) => {
      state.lift = value
      paintAfterSprings(paint)
    })

    const clampDragOffset = (rawOffset: number) => {
      if (!items.length) return 0
      const maxOff = items[items.length - 1].centerY - baseCenterY
      const give = Math.min(16, slotH * 0.36)
      if (rawOffset < 0) return rubberband(rawOffset, give, 0.55)
      if (rawOffset > maxOff) {
        return maxOff + rubberband(rawOffset - maxOff, give, 0.55)
      }
      return rawOffset
    }

    const itemIndexFromEvent = (event: PointerEvent) => {
      const target = (event.target as HTMLElement)?.closest<HTMLElement>(
        '.MuiListItemButton-root',
      )
      if (!target || !list.contains(target)) return -1
      return getButtons().indexOf(target)
    }

    const onDown = (event: PointerEvent) => {
      if (!event.isPrimary || event.button !== 0 || gesture) return
      const idx = itemIndexFromEvent(event)
      if (idx < 0) return

      clearTimeout(dropTimer)
      measure()
      dragging = false
      jelly.tune(SPRINGS.jelly)

      const box = bar.getBoundingClientRect()
      const scaleY = box.height / Math.max(1, barH)
      const localY = (event.clientY - box.top) / scaleY
      const anchorY = offsetForIndex(idx)
      const grabOffsetY =
        idx === current ? localY - (baseCenterY + state.y) : 0

      gesture = {
        id: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        anchorY,
        grabOffsetY,
        moved: false,
        hovered: idx,
        startedAt: performance.now(),
        boxTop: box.top,
        boxLeft: box.left,
        boxRight: box.right,
        scaleY,
        releaseInteraction: beginGlassInteraction(),
      }
      suppressClick = false

      if (glassEnabled) {
        liftSpring.tune(SPRINGS.lift)
        liftSpring.set(1)
      }
      ySpring.tune(SPRINGS.snap)
      ySpring.set(anchorY)
      paint()
    }

    const processMove = (event: PointerEvent) => {
      if (!gesture || event.pointerId !== gesture.id) return
      const localY = (event.clientY - gesture.boxTop) / gesture.scaleY
      const rawOffset = localY - gesture.grabOffsetY - baseCenterY
      const at = clampDragOffset(rawOffset)

      if (!dragging) {
        dragging = true
        if (glassEnabled) bar.dataset.dragging = ''
        jelly.tune(SPRINGS.wobble)
      }
      ySpring.tune(SPRINGS.drag)
      ySpring.set(at)
      gesture.hovered = nearestIndexForOffset(rawOffset)
    }

    const onMove = (event: PointerEvent) => {
      if (event.pointerId !== gesture?.id) return
      if (!gesture.moved) {
        const dy = event.clientY - gesture.startY
        const dx = event.clientX - gesture.startX
        if (Math.hypot(dx, dy) <= 4) return
        gesture.moved = true
        try {
          bar.setPointerCapture(event.pointerId)
        } catch {
          // Ignore
        }
      }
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
      if (event.pointerId !== gesture?.id) return
      const g = gesture
      gesture = null
      dragging = false
      delete bar.dataset.dragging
      cancelAnimationFrame(moveFrame)
      moveFrame = 0
      latestMoveEvent = null
      g.releaseInteraction()

      if (bar.hasPointerCapture?.(event.pointerId)) {
        try {
          bar.releasePointerCapture(event.pointerId)
        } catch {
          // Ignore
        }
      }

      const rawOffset = g.moved
        ? (event.clientY - g.boxTop) / g.scaleY - g.grabOffsetY - baseCenterY
        : g.anchorY
      const destIdx = nearestIndexForOffset(rawOffset)
      const insideX =
        event.clientX >= g.boxLeft - 48 && event.clientX <= g.boxRight + 48

      const drop = () => {
        if (!gesture) {
          liftSpring.tune(LIFT_SETTLE)
          liftSpring.set(0)
        }
      }
      const hold =
        commit && !g.moved ? Math.max(0, 180 - (performance.now() - g.startedAt)) : 0
      clearTimeout(dropTimer)
      if (hold > 0) dropTimer = window.setTimeout(drop, hold)
      else drop()

      ySpring.tune(SPRINGS.snap)
      if (commit && (g.moved || insideX)) {
        suppressClick = true
        current = destIdx
        ySpring.set(offsetForIndex(destIdx))
        const destItem = latestRef.current.orderedItems[destIdx]
        const activePath =
          pendingNavRef.current && performance.now() < pendingNavRef.current.expiresAt
            ? pendingNavRef.current.path
            : latestRef.current.pathname
        if (destItem && destItem.path !== activePath) {
          pendingNavRef.current = {
            path: destItem.path,
            expiresAt: performance.now() + 450,
          }
          latestRef.current.navigate(destItem.path)
        }
        clearTimeout(clickTimer)
        clickTimer = window.setTimeout(() => {
          suppressClick = false
        }, 80)
      } else {
        ySpring.set(offsetForIndex(current))
      }
    }

    const onUp = (event: PointerEvent) => finish(event, true)
    const onCancel = (event: PointerEvent) => finish(event, false)
    const onBlur = () => {
      clearTimeout(dropTimer)
      cancelAnimationFrame(moveFrame)
      moveFrame = 0
      latestMoveEvent = null
      if (!gesture) {
        liftSpring.tune(LIFT_SETTLE)
        liftSpring.set(0)
        return
      }
      const { id, releaseInteraction } = gesture
      gesture = null
      dragging = false
      delete bar.dataset.dragging
      releaseInteraction()
      if (bar.hasPointerCapture?.(id)) {
        try {
          bar.releasePointerCapture(id)
        } catch {
          // Ignore
        }
      }
      liftSpring.tune(LIFT_SETTLE)
      liftSpring.set(0)
      ySpring.tune(SPRINGS.snap)
      ySpring.set(offsetForIndex(current))
    }

    const onClickCapture = (event: MouseEvent) => {
      if (suppressClick && event.detail !== 0) {
        suppressClick = false
        event.preventDefault()
        event.stopPropagation()
      }
    }

    const ro = new ResizeObserver(() => {
      measure()
      if (!gesture) {
        ySpring.set(offsetForIndex(current), true)
        paint()
      }
    })

    measure()
    ySpring.set(offsetForIndex(current), true)
    paint()

    ro.observe(bar)
    bar.addEventListener('pointerdown', onDown)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('blur', onBlur)
    bar.addEventListener('click', onClickCapture, true)

    apiRef.current = {
      syncIndex: (nextIdx: number, animateLift: boolean) => {
        if (gesture) return
        const prev = current
        current = nextIdx
        measure()
        const targetOffset = offsetForIndex(nextIdx)
        if (!glassEnabled || !animateLift || prev === nextIdx) {
          ySpring.tune(SPRINGS.snap)
          ySpring.set(targetOffset)
          return
        }
        clearTimeout(dropTimer)
        liftSpring.tune(SPRINGS.lift)
        liftSpring.set(1)
        ySpring.tune(SPRINGS.snap)
        ySpring.set(targetOffset)
        paint()
        dropTimer = window.setTimeout(() => {
          if (!gesture) {
            liftSpring.tune(LIFT_SETTLE)
            liftSpring.set(0)
          }
        }, 200)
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
      ySpring.stop()
      liftSpring.stop()
      jelly.stop()
      ro.disconnect()
      bar.removeEventListener('pointerdown', onDown)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('blur', onBlur)
      bar.removeEventListener('click', onClickCapture, true)
      delete bar.dataset.lifted
      delete bar.dataset.dragging
      delete bar.dataset.switching
      masked.forEach((host) => host.style.removeProperty('--lg-content-hide'))
    }
  }, [menuOrder, isCollapsed, menuUnlocked, glassEnabled])

  const prevIdxRef = useRef(activeIndex)
  useEffect(() => {
    const pending = pendingNavRef.current
    if (pending) {
      if (location.pathname === pending.path) {
        pendingNavRef.current = null
        prevIdxRef.current = activeIndex
        return
      }
      if (performance.now() < pending.expiresAt) {
        return
      }
      pendingNavRef.current = null
    }
    if (prevIdxRef.current !== activeIndex) {
      prevIdxRef.current = activeIndex
      apiRef.current?.syncIndex(activeIndex, true)
    }
  }, [activeIndex, location.pathname])

  const navMenuItems = orderedItems.map((item, index) => {
    if (!menuUnlocked) {
      return (
        <LayoutItem key={item.path} to={item.path} icon={item.icon}>
          {t(item.label)}
        </LayoutItem>
      )
    }

    return (
      <SortableItem key={item.path} id={item.path} index={index}>
        {(sortable) => (
          <LayoutItem to={item.path} icon={item.icon} sortable={sortable}>
            {t(item.label)}
          </LayoutItem>
        )}
      </SortableItem>
    )
  })

  return (
    <div
      ref={barRef}
      className={`zay-lg-track${isDark ? ' is-dark' : ''}${isCollapsed ? ' is-collapsed' : ''}${menuUnlocked ? ' is-reorder' : ''}`}
      onContextMenu={onContextMenu}
    >
      {glassEnabled && !menuUnlocked && (
        <span
          ref={selectRef}
          className="zay-lg-track__select"
          data-lg-mirror-skip=""
          aria-hidden="true"
        />
      )}

      <List ref={listRef} className="the-menu">
        <DragDropProvider sensors={SENSORS} onDragEnd={onDragEnd}>
          {navMenuItems}
        </DragDropProvider>
      </List>

      {glassEnabled && !menuUnlocked && (
        <span
          ref={lensRef}
          className="zay-lg-glass zay-lg-track__lens"
          data-lg-mirror-bare=""
          aria-hidden="true"
        >
          <span ref={rimRef} className="zay-lg-track__rim" aria-hidden="true" />
          <span
            ref={specRingRef}
            className="zay-lg-specular-ring"
            aria-hidden="true"
          />
        </span>
      )}
    </div>
  )
}
