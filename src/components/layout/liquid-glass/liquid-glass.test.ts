import { describe, expect, it } from 'vitest'

import {
  getGlassEffectEnabled,
  setGlassEffectEnabled,
  subscribeGlassEffect,
} from './glass-mode'
import { convexLensHeight, squircleInsideDistance } from './refraction'
import {
  createFlickTracker,
  springFrom,
} from './spring'
import { CONTROL_TOKENS, morphSwitchOptics } from './webgl-controls'

describe('Liquid Glass v4.0 optical math & physics', () => {
  it('computes G2-continuous squircle SDF cleanly inside and outside', () => {
    const hw = 40
    const hh = 20
    const r = 20

    const center = squircleInsideDistance(0, 0, hw, hh, r, 0.8125)
    expect(center.d).toBeCloseTo(20, 4)

    const topEdge = squircleInsideDistance(0, -20, hw, hh, r, 0.8125)
    expect(topEdge.d).toBeCloseTo(0, 4)
    expect(topEdge.ny).toBe(-1)

    // Squircle corners bulge subtly outward compared to circular arcs (p = 2.65 > 2)
    const diagX = hw - r + r * Math.SQRT1_2
    const diagY = r * Math.SQRT1_2
    const circDiag = squircleInsideDistance(diagX, diagY, hw, hh, r, 0)
    const sqDiag = squircleInsideDistance(diagX, diagY, hw, hh, r, 0.8125)
    expect(circDiag.d).toBeCloseTo(0, 3)
    expect(sqDiag.d).toBeGreaterThan(0)
  })

  it('produces a smooth 1.4-flatness convex lens dome height field', () => {
    expect(convexLensHeight(0, 12)).toBeCloseTo(0, 5)
    expect(convexLensHeight(12, 12)).toBeCloseTo(1, 5)
    // Monotonically rising from edge to flat top
    const hQuarter = convexLensHeight(3, 12)
    const hHalf = convexLensHeight(6, 12)
    expect(hQuarter).toBeGreaterThan(0.5)
    expect(hHalf).toBeGreaterThan(hQuarter)
    expect(hHalf).toBeLessThan(1)
  })

  it('morphs Switch optics from resting porcelain white to lifted clear refractive lens', () => {
    const rest = morphSwitchOptics(0, 0, 38, 24, 58, 38)
    expect(rest.frost).toBe(1)
    expect(rest.refraction).toBe(0)
    expect(rest.dispersion).toBe(0)
    expect(rest.scaleX).toBeCloseTo(1, 5)
    expect(rest.scaleY).toBeCloseTo(1, 5)

    const lifted = morphSwitchOptics(1, 0.15, 38, 24, 58, 38)
    expect(lifted.frost).toBe(0)
    expect(lifted.refraction).toBeGreaterThan(10)
    expect(lifted.dispersion).toBeGreaterThan(1.5)
    expect(lifted.magnify).toBeGreaterThan(0.05)
    expect(lifted.scaleX).toBeGreaterThan(58 / 38)
    expect(lifted.scaleY).toBeLessThan(38 / 24)
  })

  it('tracks sliding-window flick velocity accurately', () => {
    const flick = createFlickTracker(80)
    flick.push(100, 1000)
    flick.push(106, 1020)
    flick.push(118, 1050)
    // (118 - 100) / 50ms = 0.36 px/ms > 0.11 px/ms flick threshold
    expect(flick.velocity(1050)).toBeCloseTo(0.36, 3)

    // Old samples outside 80ms window are pruned
    flick.push(118, 1140)
    expect(Math.abs(flick.velocity(1140))).toBeLessThan(0.05)
  })

  it('exposes calibrated light and dark WebGL control tokens', () => {
    expect(CONTROL_TOKENS.light.shadowOpacity).toBeLessThan(
      CONTROL_TOKENS.dark.shadowOpacity,
    )
    expect(CONTROL_TOKENS.light.topRefl).toBeGreaterThan(
      CONTROL_TOKENS.dark.topRefl,
    )
  })

  it('manages global glass effect mode reactive state (default enabled)', () => {
    expect(getGlassEffectEnabled()).toBe(true)
    let calls = 0
    const unsub = subscribeGlassEffect(() => {
      calls++
    })
    setGlassEffectEnabled(false)
    expect(getGlassEffectEnabled()).toBe(false)
    expect(calls).toBe(1)
    setGlassEffectEnabled(false)
    expect(calls).toBe(1)
    setGlassEffectEnabled(true)
    expect(getGlassEffectEnabled()).toBe(true)
    expect(calls).toBe(2)
    unsub()
  })

  it('settles critically damped lift spring 1 -> 0 monotonically without post-settle bounce flicker', () => {
    const settle = springFrom(0.26, 0.98)
    let x = 1
    let v = 0
    const dt = 1 / 60
    let crossedZero = false
    for (let frame = 0; frame < 120; frame++) {
      const a = -settle.stiffness * x - settle.damping * v
      v += a * dt
      x += v * dt
      if (x <= 0.005) crossedZero = true
      if (crossedZero) {
        // Must NEVER bounce back above the visibility threshold after reaching rest!
        expect(x).toBeLessThanOrEqual(0.005)
      }
    }
    expect(Math.abs(x)).toBeLessThan(0.001)
  })
})
