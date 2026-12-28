import { describe, expect, it } from 'vitest'

import { clampSwitchDragPos } from '@/components/layout/liquid-glass/spring'

describe('Switch drag position clamping', () => {
  const travel = 22
  const maxOvershootPx = 3
  const maxOvershootPos = maxOvershootPx / travel

  it('tracks 1:1 inside [0, 1]', () => {
    expect(clampSwitchDragPos(0, maxOvershootPos)).toBe(0)
    expect(clampSwitchDragPos(0.5, maxOvershootPos)).toBe(0.5)
    expect(clampSwitchDragPos(1, maxOvershootPos)).toBe(1)
  })

  it('strictly bounds thumb overshoot even when dragged thousands of pixels', () => {
    for (const extremeRight of [2, 10, 50, 500, 10_000]) {
      const p = clampSwitchDragPos(extremeRight, maxOvershootPos)
      expect(p).toBeGreaterThan(1)
      expect(p).toBeLessThan(1 + maxOvershootPos)
      expect((p - 1) * travel).toBeLessThan(maxOvershootPx)
    }

    for (const extremeLeft of [-1, -10, -50, -500, -10_000]) {
      const p = clampSwitchDragPos(extremeLeft, maxOvershootPos)
      expect(p).toBeLessThan(0)
      expect(p).toBeGreaterThan(-maxOvershootPos)
      expect(Math.abs(p) * travel).toBeLessThan(maxOvershootPx)
    }
  })

  it('is monotonic as pointer moves continuously past ends', () => {
    const a = clampSwitchDragPos(1.2, maxOvershootPos)
    const b = clampSwitchDragPos(2.5, maxOvershootPos)
    const c = clampSwitchDragPos(20, maxOvershootPos)
    expect(a).toBeLessThan(b)
    expect(b).toBeLessThan(c)
  })
})
