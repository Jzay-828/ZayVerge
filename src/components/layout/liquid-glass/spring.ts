/**
 * Closed-form damped harmonic springs, stepped on a shared rAF loop.
 * Adapted from zakisheriff/Liquid-Glass (MIT License, Copyright (c) 2026 Zaki Sheriff).
 *
 * Performance architecture:
 * - Single shared rAF loop with zero per-frame array allocations.
 * - Cached prefers-reduced-motion MediaQueryList (O(1) read, no per-frame CSS parsing).
 * - Reference-counted `html[data-lg-interacting]` guard while any glass spring or pointer
 *   gesture/menu transition is active, so Chromium/Viz caches stationary backdrop-filter
 *   surfaces instead of re-blurring 15+ layers behind the slow ambient aurora every frame.
 */

export interface SpringConfig {
  /** Spring constant k (mass is 1). */
  stiffness: number
  /** Damping coefficient c. zeta = c / (2*sqrt(k)); below 1 it overshoots. */
  damping: number
}

export interface Spring {
  readonly value: number
  readonly velocity: number
  readonly target: number
  set(target: number, instant?: boolean): void
  tune(config: SpringConfig): void
  impulse(velocity: number): void
  stop(): void
}

interface SpringState {
  value: number
  target: number
  velocity: number
  k: number
  c: number
  onUpdate: (value: number, velocity: number) => void
}

const active = new Set<SpringState>()
const stepSnapshot: SpringState[] = []
const pendingPaints = new Set<() => void>()
let stepping = false
let frame = 0
let last = 0

// Reference-counted active glass interaction flag on <html>
let manualInteractions = 0
let springsInteracting = false
let scrollInteracting = false
let scrollIdleTimer = 0
let interactingAttr = false

function syncInteractingAttr() {
  const next = manualInteractions > 0 || springsInteracting || scrollInteracting
  if (next === interactingAttr) return
  interactingAttr = next
  if (typeof document === 'undefined') return
  const root = document.documentElement
  if (next) root.setAttribute('data-lg-interacting', '')
  else root.removeAttribute('data-lg-interacting')
}

// Passive scroll listener pauses ambient aurora during active scrolling so stationary
// backdrop-filter surfaces (e.g. sidebar blur) stay GPU-cached while scrolling pages.
if (typeof window !== 'undefined') {
  window.addEventListener(
    'scroll',
    () => {
      if (!scrollInteracting) {
        scrollInteracting = true
        syncInteractingAttr()
      }
      clearTimeout(scrollIdleTimer)
      scrollIdleTimer = window.setTimeout(() => {
        scrollInteracting = false
        syncInteractingAttr()
      }, 140)
    },
    { capture: true, passive: true },
  )
}

/**
 * Mark an active glass gesture or transition (pointer hold, menu open/close).
 * Returns an idempotent release function.
 */
export function beginGlassInteraction(): () => void {
  let released = false
  manualInteractions++
  syncInteractingAttr()
  return () => {
    if (released) return
    released = true
    manualInteractions = Math.max(0, manualInteractions - 1)
    syncInteractingAttr()
  }
}

// Cached prefers-reduced-motion query so hot loops never re-parse media queries
let reducedMotionQuery: MediaQueryList | null = null
let reducedMotionValue = false

if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
  reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
  reducedMotionValue = reducedMotionQuery.matches
  const onChange = (e: MediaQueryListEvent) => {
    reducedMotionValue = e.matches
  }
  if (typeof reducedMotionQuery.addEventListener === 'function') {
    reducedMotionQuery.addEventListener('change', onChange)
  } else {
    reducedMotionQuery.addListener(onChange)
  }
}

export function prefersReducedMotion(): boolean {
  return reducedMotionValue
}

function step(s: SpringState, dt: number) {
  const x = s.value - s.target
  const v = s.velocity
  const half = s.c / 2
  const disc = half * half - s.k

  if (Math.abs(disc) < 1e-6) {
    const decay = Math.exp(-half * dt)
    const b = v + half * x
    s.value = s.target + decay * (x + b * dt)
    s.velocity = decay * (v - half * b * dt)
  } else if (disc > 0) {
    const root = Math.sqrt(disc)
    const r1 = -half + root
    const r2 = -half - root
    const a = (v - r2 * x) / (r1 - r2)
    const b = x - a
    const e1 = Math.exp(r1 * dt)
    const e2 = Math.exp(r2 * dt)
    s.value = s.target + a * e1 + b * e2
    s.velocity = a * r1 * e1 + b * r2 * e2
  } else {
    const w = Math.sqrt(-disc)
    const decay = Math.exp(-half * dt)
    const cos = Math.cos(w * dt)
    const sin = Math.sin(w * dt)
    s.value = s.target + decay * (x * cos + ((v + half * x) / w) * sin)
    s.velocity = decay * (v * cos - ((half * v + s.k * x) / w) * sin)
  }
}

function loop(time: number) {
  frame = 0
  const dt = Math.min(0.064, Math.max(0, (time - last) / 1000))
  last = time
  stepping = true

  stepSnapshot.length = 0
  active.forEach((s) => stepSnapshot.push(s))
  for (let i = 0; i < stepSnapshot.length; i++) {
    const s = stepSnapshot[i]
    if (!active.has(s)) continue
    step(s, dt)
    if (Math.abs(s.value - s.target) < 1e-4 && Math.abs(s.velocity) < 1e-3) {
      s.value = s.target
      s.velocity = 0
      active.delete(s)
    }
    s.onUpdate(s.value, s.velocity)
  }
  stepSnapshot.length = 0

  stepping = false
  if (pendingPaints.size) {
    pendingPaints.forEach((paint) => paint())
    pendingPaints.clear()
  }

  if (active.size) {
    if (!frame) frame = requestAnimationFrame(loop)
  } else if (springsInteracting) {
    springsInteracting = false
    syncInteractingAttr()
  }
}

export function paintAfterSprings(paint: () => void) {
  if (stepping) pendingPaints.add(paint)
  else paint()
}

function wake() {
  if (!springsInteracting) {
    springsInteracting = true
    syncInteractingAttr()
  }
  if (frame || stepping) return
  last = performance.now()
  frame = requestAnimationFrame(loop)
}

export function createSpring(
  initial: number,
  config: SpringConfig,
  onUpdate: (value: number, velocity: number) => void,
): Spring {
  const s: SpringState = {
    value: initial,
    target: initial,
    velocity: 0,
    k: config.stiffness,
    c: config.damping,
    onUpdate,
  }

  return {
    get value() {
      return s.value
    },
    get velocity() {
      return s.velocity
    },
    get target() {
      return s.target
    },
    set(target, instant = false) {
      s.target = target
      if (
        instant ||
        reducedMotionValue ||
        (typeof document !== 'undefined' && document.hidden)
      ) {
        s.value = target
        s.velocity = 0
        active.delete(s)
        if (!active.size && springsInteracting && !stepping) {
          springsInteracting = false
          syncInteractingAttr()
        }
        onUpdate(s.value, 0)
        return
      }
      if (s.value === target && s.velocity === 0) return
      active.add(s)
      wake()
    },
    tune(next) {
      s.k = next.stiffness
      s.c = next.damping
    },
    impulse(velocity) {
      s.velocity += velocity
      active.add(s)
      wake()
    },
    stop() {
      active.delete(s)
      if (!active.size && springsInteracting && !stepping) {
        springsInteracting = false
        syncInteractingAttr()
      }
    },
  }
}

/** Converts Apple-style (response, dampingFraction) into stiffness/damping. */
export function springFrom(response: number, dampingFraction: number): SpringConfig {
  const w = (2 * Math.PI) / response
  return { stiffness: w * w, damping: 2 * dampingFraction * w }
}

/** Feel presets tuned against iOS 26/27 Liquid Glass screen recordings. */
export const SPRINGS = {
  press: springFrom(0.22, 0.86),
  release: springFrom(0.42, 0.5),
  drag: springFrom(0.12, 0.92),
  snap: springFrom(0.36, 0.72),
  lift: springFrom(0.26, 0.78),
  settle: springFrom(0.45, 0.46),
  jelly: springFrom(0.3, 0.3),
  wobble: springFrom(0.3, 0.24),
} as const

export function createJelly(
  onUpdate: (stretch: number) => void,
  max: number,
  speed: number,
) {
  const spring = createSpring(0, SPRINGS.jelly, (value) => onUpdate(value))
  return {
    feed(velocity: number, reach = max) {
      spring.set(reach * Math.tanh(Math.abs(velocity) / speed))
    },
    tune(next: SpringConfig) {
      spring.tune(next)
    },
    stop() {
      spring.stop()
    },
  }
}

/** iOS-style rubber banding for overscroll. */
export function rubberband(offset: number, dimension: number, constant = 0.55): number {
  const sign = Math.sign(offset)
  const x = Math.abs(offset)
  return sign * (1 - 1 / ((x * constant) / dimension + 1)) * dimension
}

export const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value))
