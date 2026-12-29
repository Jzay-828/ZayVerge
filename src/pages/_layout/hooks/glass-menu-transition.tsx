import { Fade, type FadeProps, type PopoverProps } from '@mui/material'
import { useEffect, useRef } from 'react'

import { useGlassEffectEnabled } from '@/components/layout/liquid-glass/glass-mode'
import {
  beginGlassInteraction,
  prefersReducedMotion,
} from '@/components/layout/liquid-glass/spring'

type MenuAnchor = Pick<
  PopoverProps,
  'anchorEl' | 'anchorPosition' | 'anchorReference'
>
type GlassMenuTransitionProps = FadeProps & { ownerState?: MenuAnchor }

function collapsedFrame(
  paper: HTMLElement,
  computed: CSSStyleDeclaration,
  anchor?: MenuAnchor,
): Keyframe {
  const { left, top, width, height } = paper.getBoundingClientRect()
  const element =
    typeof anchor?.anchorEl === 'function'
      ? anchor.anchorEl()
      : anchor?.anchorEl
  const rect =
    anchor?.anchorReference === 'anchorEl'
      ? element?.getBoundingClientRect()
      : undefined
  const [originX, originY] = computed.transformOrigin.split(' ').map(parseFloat)
  const point = anchor?.anchorPosition ?? {
    left: left + originX,
    top: top + originY,
  }
  const w = rect?.width || Math.min(width, 20)
  const h = rect?.height || Math.min(height, 20)
  const x = rect?.width ? rect.left : point.left - w / 2
  const y = rect?.height ? rect.top : point.top - h / 2
  const sx = w / width
  const sy = h / height
  const radius = Math.min(w, h) / 2
  return {
    transform: `translate3d(${x - left}px, ${y - top}px, 0px) scale(${sx}, ${sy})`,
    transformOrigin: '0 0',
    borderRadius: `${radius / sx}px / ${radius / sy}px`,
  }
}

export function GlassMenuTransition({
  ownerState,
  onEntering,
  onExit,
  timeout,
  ...props
}: GlassMenuTransitionProps) {
  const collapsedRef = useRef<Keyframe>(null)
  const panelAnimationRef = useRef<Animation>(null)
  const listAnimationRef = useRef<Animation>(null)
  const releaseRef = useRef<(() => void) | null>(null)
  const glassEnabled = useGlassEffectEnabled()
  const reduceMotion = prefersReducedMotion() || !glassEnabled

  useEffect(
    () => () => {
      panelAnimationRef.current?.cancel()
      listAnimationRef.current?.cancel()
      releaseRef.current?.()
      releaseRef.current = null
    },
    [],
  )

  const animate = (paper: HTMLElement, opening: boolean) => {
    const style = getComputedStyle(paper)
    const wasRunning = panelAnimationRef.current?.playState === 'running'
    const interrupted = wasRunning
      ? {
          transform: style.transform,
          borderRadius: style.borderRadius,
          transformOrigin: '0 0',
        }
      : undefined
    const expandedRadius = style.borderRadius

    panelAnimationRef.current?.cancel()
    listAnimationRef.current?.cancel()
    releaseRef.current?.()
    releaseRef.current = null

    if (reduceMotion || !paper.offsetWidth || !paper.offsetHeight) return

    if (opening || !collapsedRef.current) {
      collapsedRef.current = collapsedFrame(paper, style, ownerState)
    }
    const expanded = {
      transform: 'none',
      transformOrigin: '0 0',
      borderRadius: expandedRadius,
    }
    const duration =
      typeof timeout === 'number'
        ? timeout
        : opening
          ? (timeout?.enter ?? 320)
          : (timeout?.exit ?? 190)
    const from = interrupted ?? (opening ? collapsedRef.current : expanded)
    const to = opening ? expanded : collapsedRef.current

    // Pause stationary aurora backdrop churn during the 24px blur glass menu transition
    const release = beginGlassInteraction()
    releaseRef.current = release
    paper.style.willChange = 'transform, opacity'

    const anim = paper.animate([from, to], {
      duration,
      // Elastic liquid-glass spring unfold (subtle overshoot & damp, inspired by liquidglass.onemorethink.dev GlassMenu)
      easing: opening
        ? 'linear(0, 0.24 8%, 0.62 20%, 0.91 34%, 1.028 49%, 1.022 62%, 1.005 76%, 0.999 88%, 1)'
        : 'cubic-bezier(0.32, 0.0, 0.67, 0.22)',
    })
    panelAnimationRef.current = anim

    const done = () => {
      if (panelAnimationRef.current === anim) {
        paper.style.willChange = ''
        if (releaseRef.current === release) releaseRef.current = null
      }
      release()
    }
    anim.addEventListener('finish', done, { once: true })
    anim.addEventListener('cancel', done, { once: true })

    const list = paper.querySelector('.MuiMenu-list')
    const frames = opening
      ? [{ opacity: 0 }, { opacity: 0, offset: 0.22 }, { opacity: 1 }]
      : [{ opacity: 1 }, { opacity: 0, offset: 0.55 }, { opacity: 0 }]
    listAnimationRef.current =
      list?.animate(frames, {
        duration,
        fill: opening ? 'none' : 'forwards',
      }) ?? null
  }

  return (
    <Fade
      {...props}
      timeout={!glassEnabled ? 120 : reduceMotion ? 0 : timeout}
      onEntering={(paper, appearing) => {
        onEntering?.(paper, appearing)
        animate(paper, true)
      }}
      onExit={(paper) => {
        onExit?.(paper)
        animate(paper, false)
      }}
    />
  )
}
