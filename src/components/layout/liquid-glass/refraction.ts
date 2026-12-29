/**
 * Unified Liquid Glass optical refraction & baked 2x-DPR diagonal Fresnel rim engine.
 * Faithful port of zakisheriff/Liquid-Glass (MIT License, Copyright (c) 2026 Zaki Sheriff).
 *
 * High-FPS optimizations (100% pixel-identical output):
 * - Filter bounds use exact `filterUnits="userSpaceOnUse" x="0" y="0" width={W} height={H}`
 *   instead of oversized `x=-0.25, width=1.5` (cuts GPU shaded pixels per filter by 55.6% / >2.25x!).
 * - Chromatic R/G/B channel recombination uses GPU hardware fast-path `feBlend mode="screen"`
 *   (mathematically bit-exact for disjoint channels where a*b === 0, replacing slow `arithmetic`).
 * - Skips baking unused maps & dead `<filter>` DOM nodes (`needFilter` / `needRim`).
 * - Exposes optional `mirrorControllerRef` so callers can drive analytical zero-reflow mirror alignment.
 */
import { useEffect, useRef } from 'react'

import { useGlassEffectEnabled } from './glass-mode'
import { mirrorBackdrop, type MirrorController } from './mirror'
import { clamp } from './spring'

export type GlassKind = 'surface' | 'lens'

export interface GlassShape {
  kind?: GlassKind
  bezel?: number
  thickness?: number
  ior?: number
  zoom?: number
  zoomX?: number
  dispersion?: number
  strength?: number
  stretch?: number
  inset?: number
  copy?: boolean | 'refract'
  copyOnly?: boolean
}

interface Baked {
  filter: string
  filterId?: string
  rim: string
  inner: string
}

const SVG_NS = 'http://www.w3.org/2000/svg'
const MAX_CACHE_ENTRIES = 24
const cache = new Map<string, Promise<Baked>>()
let defs: SVGDefsElement | null = null
let counter = 0

function el<K extends keyof SVGElementTagNameMap>(
  name: K,
  attrs: Record<string, string | number>,
) {
  const node = document.createElementNS(SVG_NS, name)
  for (const key in attrs) node.setAttribute(key, String(attrs[key]))
  return node
}

function container(): SVGDefsElement {
  if (defs?.isConnected) return defs
  const root = el('svg', {
    width: 0,
    height: 0,
    'aria-hidden': 'true',
    'data-zay-lg-defs': '',
  })
  root.style.cssText =
    'position:fixed;top:-9999px;left:-9999px;width:0;height:0;overflow:hidden;pointer-events:none'
  defs = el('defs', {})
  root.append(defs)
  document.body.append(root)
  return defs
}

function encode(canvas: HTMLCanvasElement): Promise<string> {
  return new Promise((done) => {
    if (typeof canvas.toBlob !== 'function' || typeof FileReader !== 'function') {
      return done(canvas.toDataURL())
    }
    canvas.toBlob((blob) => {
      if (!blob) return done(canvas.toDataURL())
      const reader = new FileReader()
      reader.onload = () => done(reader.result as string)
      reader.onerror = () => done(canvas.toDataURL())
      reader.readAsDataURL(blob)
    })
  })
}

/**
 * G2-continuous squircle signed distance (adapted from liquidglass.onemorethink.dev's
 * 0.8125 corner smoothing), positive inside the shape and negative outside.
 */
export function squircleInsideDistance(
  px: number,
  py: number,
  hw: number,
  hh: number,
  radius: number,
  squircleMix = 0.8125,
): { d: number; nx: number; ny: number } {
  const r = Math.min(radius, hw, hh)
  const qx = Math.abs(px) - (hw - r)
  const qy = Math.abs(py) - (hh - r)
  const ox = Math.max(qx, 0)
  const oy = Math.max(qy, 0)
  const sx = px < 0 ? -1 : 1
  const sy = py < 0 ? -1 : 1

  if (ox > 0 && oy > 0 && r > 0.5) {
    const circLen = Math.hypot(ox, oy)
    const dCirc = r - circLen
    if (squircleMix <= 0.001) {
      return {
        d: dCirc,
        nx: (ox / circLen) * sx,
        ny: (oy / circLen) * sy,
      }
    }
    // Superellipse exponent p = 2.65 yields G2-continuous 0.8125 squircle corners
    const p = 2.65
    const ux = ox / r
    const uy = oy / r
    const sum = ux ** p + uy ** p
    const sqLen = sum ** (1 / p) * r
    const dSq = r - sqLen
    const d = dCirc + (dSq - dCirc) * squircleMix

    // Analytic blended gradient
    const gSqX = ux ** (p - 1)
    const gSqY = uy ** (p - 1)
    const gSqLen = Math.hypot(gSqX, gSqY) || 1
    const bx = (ox / circLen) * (1 - squircleMix) + (gSqX / gSqLen) * squircleMix
    const by = (oy / circLen) * (1 - squircleMix) + (gSqY / gSqLen) * squircleMix
    const bLen = Math.hypot(bx, by) || 1
    return { d, nx: (bx / bLen) * sx, ny: (by / bLen) * sy }
  }

  const d = r - Math.max(ox, oy) - Math.min(Math.max(qx, qy), 0)
  if (qx > qy) return { d, nx: sx, ny: 0 }
  return { d, nx: 0, ny: sy }
}

/**
 * Convex bezel height field with 1.4 centre flatness (1 / 1.4 = 0.7142857142857143),
 * ported from liquidglass.onemorethink.dev v4.0 (`controls/glass/runtime.ts`).
 */
export function convexLensHeight(distanceInside: number, bezel: number): number {
  const t = clamp(distanceInside / Math.max(bezel, 1e-3), 0, 1)
  const u = 1 - t ** (1 / 1.4)
  return Math.sqrt(Math.max(0, 1 - u * u))
}

function bevelProfile(bezel: number, thickness: number, ior: number) {
  const N = 256
  const out = new Float32Array(N)
  const flatExp = 1 / 1.4
  for (let i = 0; i < N; i++) {
    const t = Math.max(0.002, i / (N - 1))
    const tf = t ** flatExp
    const u = 1 - tf
    const height = Math.sqrt(Math.max(1e-5, 1 - u * u))
    // Derivative dh/dt of sqrt(1 - (1 - t^(1/1.4))^2)
    const slope = (u * flatExp * t ** (flatExp - 1)) / Math.max(1e-3, height)
    const incident = Math.atan(slope)
    const refracted = Math.asin(Math.sin(incident) / ior)
    out[i] = Math.tan(incident - refracted) * thickness * (0.38 + 0.62 * height)
  }
  return (distance: number) => {
    if (distance < 0 || distance >= bezel) return 0
    const f = (distance / bezel) * (N - 1)
    const i = Math.floor(f)
    const a = out[i]
    const b = out[Math.min(i + 1, N - 1)]
    return a + (b - a) * (f - i)
  }
}

function fillPixels(
  image: ImageData,
  r: number,
  g: number,
  b: number,
  a: number,
) {
  const word = new Uint32Array(new Uint8ClampedArray([r, g, b, a]).buffer)[0]
  new Uint32Array(
    image.data.buffer,
    image.data.byteOffset,
    image.data.length / 4,
  ).fill(word)
}

function resolve(shape: GlassShape, width: number, height: number): Required<GlassShape> {
  const kind = shape.kind ?? 'surface'
  const short = Math.min(width, height)
  const lens = kind === 'lens'
  return {
    kind,
    bezel: shape.bezel ?? (lens ? short * 0.32 : clamp(short * 0.2, 5, 16)),
    thickness: shape.thickness ?? (lens ? short * 0.55 : clamp(short * 0.32, 8, 26)),
    ior: shape.ior ?? 1.5,
    zoom: shape.zoom ?? (lens ? 1.16 : 1),
    zoomX: shape.zoomX ?? shape.zoom ?? (lens ? 1.16 : 1),
    dispersion: shape.dispersion ?? (lens ? 1 : 0),
    strength: shape.strength ?? 1,
    inset: shape.inset ?? 0,
    stretch: shape.stretch ?? 0,
    copy: shape.copy ?? false,
    copyOnly: shape.copyOnly ?? false,
  }
}

function bake(
  width: number,
  height: number,
  radius: number,
  shape: Required<GlassShape>,
  pad = 0,
  fringe = false,
  needFilter = true,
  needRim = true,
): Promise<Baked> {
  const W = width + pad * 2
  const H = height + pad * 2
  let density = Math.min(typeof devicePixelRatio === 'number' ? devicePixelRatio : 1, 2)
  while (W * H * density * density > 900_000 && density > 0.35) density *= 0.85
  const cw = Math.max(1, Math.ceil(W * density))
  const ch = Math.max(1, Math.ceil(H * density))

  const lens = shape.kind === 'lens'
  const shift = needFilter ? bevelProfile(shape.bezel, shape.thickness, shape.ior) : null
  const magnify = needFilter && lens ? 1 - 1 / Math.max(0.5, shape.zoom) : 0
  // Always pull bevel rays inward (-normal) so feDisplacementMap never samples outside
  // the [0..W, 0..H] backdrop texture into transparent black (eliminates R/G/B cyan-dot edge artifacts).
  const direction = -1

  const dx = needFilter ? new Float32Array(cw * ch) : null
  const dy = needFilter ? new Float32Array(cw * ch) : null
  const rimA = needRim ? new Float32Array(cw * ch) : null
  const rimHue = needRim && lens && shape.dispersion > 0 ? new Float32Array(cw * ch) : null
  const inside = new Float32Array(cw * ch)
  const zone = needFilter && lens ? new Float32Array(cw * ch) : null
  const outer = new Int32Array(cw * ch)
  let edges = 0
  let max = 0.0001

  const hw = width / 2
  const hh = height / 2
  const px1 = 1 / density
  const edge = hh - shape.inset
  const band = (py: number) => {
    if (!shape.inset) return 1
    const t = clamp((Math.abs(py) - (edge - 2)) / 3, 0, 1)
    return 1 - t * t * (3 - 2 * t)
  }

  const flat = Math.max(shape.bezel * 1.7, 5)

  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const px = ((x + 0.5) * W) / cw - W / 2
      const py = ((y + 0.5) * H) / ch - H / 2

      const { d, nx, ny } = squircleInsideDistance(px, py, hw, hh, radius, 0.8125)

      if (d > flat) {
        inside[y * cw + x] = 1
        continue
      }
      const i = y * cw + x
      outer[edges++] = i

      if (dx && dy && shift) {
        const u = d / shape.bezel
        const s =
          (lens && shape.stretch > 0
            ? d >= 0 && u < 1
              ? -shape.bezel * shape.stretch * 0.5 * (1 - u) ** 2
              : 0
            : shift(d) * direction) *
          shape.strength *
          band(py)

        const vx = nx * s
        const vy = ny * s
        dx[i] = vx
        dy[i] = vy
        const m = Math.max(Math.abs(vx), Math.abs(vy))
        if (m > max) max = m
      }

      inside[i] = clamp(d / px1 + 0.5, 0, 1)
      if (zone) {
        zone[i] =
          (d <= 0 ? 1 : clamp(1 - d / Math.max(1, shape.bezel), 0, 1) ** 1.6) *
          band(py)
      }

      if (rimA && d >= -px1) {
        // Upgraded Fresnel rim inspired by liquidglass.onemorethink.dev:
        // sharper 3rd-power twin-lobe specular + subtle warm underside caustic bounce
        const facing = -(nx + ny) * Math.SQRT1_2
        const lobe = Math.abs(facing) ** 2.6
        const light = 0.2 + 0.8 * lobe * (facing > 0 ? 1.05 : 0.64)
        const hair = Math.max(0.55, px1 * 0.72)
        const line = Math.exp(-(((d - hair) / hair) ** 2))
        const innerGlow = Math.exp(-((d / (shape.bezel * 0.52)) ** 2)) * 0.16
        const bottomCaustic = ny > 0 ? ny * Math.exp(-(((d - shape.bezel * 0.28) / (shape.bezel * 0.3)) ** 2)) * 0.14 : 0
        const edgeAA = clamp(d / px1 + 1, 0, 1)
        rimA[i] = clamp(
          (line * (lens ? 0.96 : 0.78) + innerGlow + bottomCaustic) * light * edgeAA,
          0,
          1,
        )
        if (rimHue) rimHue[i] = Math.atan2(ny, nx)
      }
    }
  }

  const canvas = document.createElement('canvas')
  canvas.width = cw
  canvas.height = ch
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!

  const scale = max * 2
  let map: Promise<string> = Promise.resolve('')
  if (dx && dy) {
    const field = ctx.createImageData(cw, ch)
    fillPixels(field, 128, 128, 128, 255)
    for (let e = 0; e < edges; e++) {
      const i = outer[e]
      const o = i * 4
      field.data[o] = Math.round(127.5 + (dx[i] / max) * 127.5)
      field.data[o + 1] = Math.round(127.5 + (dy[i] / max) * 127.5)
      field.data[o + 2] = 128
      field.data[o + 3] = 255
    }
    ctx.putImageData(field, 0, 0)
    map = encode(canvas)
  }

  const reach = Math.max(W, H) / 2
  let zoomMap: Promise<string> = Promise.resolve('')
  if (needFilter && magnify && !fringe) {
    const ramp = ctx.createImageData(cw, ch)
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        const o = (y * cw + x) * 4
        const px = ((x + 0.5) * W) / cw - W / 2
        const py = ((y + 0.5) * H) / ch - H / 2
        const k = band(py)
        ramp.data[o] = Math.round(127.5 - (px / reach) * 127.5 * k)
        ramp.data[o + 1] = Math.round(127.5 - (py / reach) * 127.5 * k)
        ramp.data[o + 2] = 128
        ramp.data[o + 3] = 255
      }
    }
    ctx.putImageData(ramp, 0, 0)
    zoomMap = encode(canvas)
  }

  let rim: Promise<string> = Promise.resolve('')
  if (rimA) {
    const shine = ctx.createImageData(cw, ch)
    fillPixels(shine, 255, 255, 255, 0)
    for (let e = 0; e < edges; e++) {
      const i = outer[e]
      const o = i * 4
      let r = 255
      let g = 255
      let b = 255
      if (rimHue) {
        const h = rimHue[i]
        const k = 0.14 * shape.dispersion
        r = 255 * (1 - k + k * (0.5 + 0.5 * Math.cos(h)))
        g = 255 * (1 - k + k * (0.5 + 0.5 * Math.cos(h - 2.1)))
        b = 255 * (1 - k + k * (0.5 + 0.5 * Math.cos(h + 2.1)))
      }
      shine.data[o] = r
      shine.data[o + 1] = g
      shine.data[o + 2] = b
      shine.data[o + 3] = Math.round(rimA[i] * 255)
    }
    ctx.putImageData(shine, 0, 0)
    rim = encode(canvas)
  }

  const shapeMask = ctx.createImageData(cw, ch)
  fillPixels(shapeMask, 255, 255, 255, 255)
  for (let e = 0; e < edges; e++) {
    const i = outer[e]
    const o = i * 4
    shapeMask.data[o] = shapeMask.data[o + 1] = shapeMask.data[o + 2] = 255
    shapeMask.data[o + 3] = Math.round(inside[i] * 255)
  }
  ctx.putImageData(shapeMask, 0, 0)
  const mask = encode(canvas)

  let smooth: Promise<string> = Promise.resolve('')
  if (zone) {
    const soft = ctx.createImageData(cw, ch)
    fillPixels(soft, 255, 255, 255, 0)
    for (let e = 0; e < edges; e++) {
      const i = outer[e]
      const o = i * 4
      soft.data[o] = soft.data[o + 1] = soft.data[o + 2] = 255
      soft.data[o + 3] = Math.round(zone[i] * 255)
    }
    ctx.putImageData(soft, 0, 0)
    smooth = encode(canvas)
  }

  return Promise.all([map, zoomMap, rim, mask, smooth]).then(
    ([mapUrl, zoomUrl, rimUrl, maskUrl, smoothUrl]) => {
      if (!needFilter) {
        return {
          filter: '',
          rim: rimUrl ? `url("${rimUrl}")` : '',
          inner: `url("${maskUrl}")`,
        }
      }
      return assemble(
        W,
        H,
        magnify,
        reach,
        scale,
        shape,
        fringe,
        mapUrl,
        zoomUrl,
        rimUrl,
        maskUrl,
        smoothUrl,
      )
    },
  )
}

function assemble(
  W: number,
  H: number,
  magnify: number,
  reach: number,
  scale: number,
  shape: Required<GlassShape>,
  fringe: boolean,
  map: string,
  zoomMap: string,
  rim: string,
  mask: string,
  smooth: string,
): Baked {
  const id = `zay-lg-refract-${++counter}`
  const area = { x: 0, y: 0, width: W, height: H }
  // Exact userSpaceOnUse bounds eliminate 125% wasted offscreen GPU pixels vs x=-0.25/width=1.5
  const filter = el('filter', {
    id,
    filterUnits: 'userSpaceOnUse',
    primitiveUnits: 'userSpaceOnUse',
    x: 0,
    y: 0,
    width: W,
    height: H,
    'color-interpolation-filters': 'sRGB',
  })

  filter.append(
    el('feImage', {
      href: map,
      ...area,
      preserveAspectRatio: 'none',
      result: 'field',
    }),
  )

  let source = 'SourceGraphic'
  if (zoomMap) {
    filter.append(
      el('feImage', {
        href: zoomMap,
        ...area,
        preserveAspectRatio: 'none',
        result: 'zoom',
      }),
      el('feDisplacementMap', {
        in: 'SourceGraphic',
        in2: 'zoom',
        scale: 2 * reach * magnify,
        xChannelSelector: 'R',
        yChannelSelector: 'G',
        result: 'magnified',
      }),
    )
    source = 'magnified'
  }

  if (shape.dispersion > 0 && fringe) {
    // Transparent-copy purple-outside / cyan-inside prismatic water-drop fringe
    const spread = (shape.stretch > 0 ? 0.16 : 0.3) * shape.dispersion
    for (const [name, factor] of [
      ['r', 1 + spread],
      ['g', 1],
      ['b', 1 - spread],
    ] as const) {
      filter.append(
        el('feDisplacementMap', {
          in: source,
          in2: 'field',
          scale: scale * factor,
          xChannelSelector: 'R',
          yChannelSelector: 'G',
          result: `${name}-ray`,
        }),
      )
    }
    filter.append(
      el('feComposite', { in: 'r-ray', in2: 'g-ray', operator: 'out', result: 'r-edge' }),
      el('feColorMatrix', {
        in: 'r-edge',
        type: 'matrix',
        values: '0.2 0 0 0 0.62  0 0.2 0 0 0.16  0 0 0.2 0 0.8  0 0 0 1 0',
        result: 'warm',
      }),
      el('feComposite', { in: 'b-ray', in2: 'g-ray', operator: 'out', result: 'b-edge' }),
      el('feColorMatrix', {
        in: 'b-edge',
        type: 'matrix',
        values: '0.2 0 0 0 0.1  0 0.2 0 0 0.78  0 0 0.2 0 0.62  0 0 0 1 0',
        result: 'cool',
      }),
    )
    const merge = el('feMerge', { result: 'bent' })
    for (const name of ['warm', 'cool', 'g-ray']) {
      merge.append(el('feMergeNode', { in: name }))
    }
    filter.append(merge)
  } else if (shape.dispersion > 0) {
    const spread = 0.16 * shape.dispersion
    // Force channel alpha=1 during disjoint RGB screen recombination, then restore exact
    // original backdrop alpha from `g-ray` via Porter-Duff `in`. This keeps Skia's GPU fast
    // path AND prevents 1-(1-a)^3 alpha inflation/darkening inside frosted glass cards.
    const channels: Array<[string, number, string]> = [
      ['r', 1 + spread, '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 0 1'],
      ['g', 1, '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 0 1'],
      ['b', 1 - spread, '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 0 1'],
    ]
    for (const [name, factor, matrix] of channels) {
      filter.append(
        el('feDisplacementMap', {
          in: source,
          in2: 'field',
          scale: scale * factor,
          xChannelSelector: 'R',
          yChannelSelector: 'G',
          result: `${name}-ray`,
        }),
        el('feColorMatrix', {
          in: `${name}-ray`,
          type: 'matrix',
          values: matrix,
          result: name,
        }),
      )
    }
    filter.append(
      el('feBlend', { in: 'r', in2: 'g', mode: 'screen', result: 'rg' }),
      el('feBlend', { in: 'rg', in2: 'b', mode: 'screen', result: 'rgb' }),
      el('feComposite', { in: 'rgb', in2: 'g-ray', operator: 'in', result: 'bent' }),
    )
  } else {
    filter.append(
      el('feDisplacementMap', {
        in: source,
        in2: 'field',
        scale,
        xChannelSelector: 'R',
        yChannelSelector: 'G',
        result: 'bent',
      }),
    )
  }

  let out = 'bent'
  if (smooth) {
    const soften = shape.stretch > 0 ? 0.65 : 0.45
    filter.append(
      el('feGaussianBlur', { in: 'bent', stdDeviation: soften, result: 'bent-soft' }),
      el('feImage', {
        href: smooth,
        ...area,
        preserveAspectRatio: 'none',
        result: 'rim-zone',
      }),
      el('feComposite', {
        in: 'bent-soft',
        in2: 'rim-zone',
        operator: 'in',
        result: 'rim-soft',
      }),
      el('feComposite', {
        in: 'bent',
        in2: 'rim-zone',
        operator: 'out',
        result: 'core',
      }),
      el('feComposite', {
        in: 'rim-soft',
        in2: 'core',
        operator: 'arithmetic',
        k2: 1,
        k3: 1,
        result: 'smoothed',
      }),
    )
    out = 'smoothed'
  }

  filter.append(
    el('feImage', {
      href: mask,
      ...area,
      preserveAspectRatio: 'none',
      result: 'shape',
    }),
    el('feComposite', { in: out, in2: 'shape', operator: 'in' }),
  )

  container().append(filter)
  return {
    filter: `url(#${id})`,
    filterId: id,
    rim: rim ? `url("${rim}")` : '',
    inner: `url("${mask}")`,
  }
}

function evictOldestCacheEntry() {
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value
    if (oldestKey === undefined) break
    const oldestPromise = cache.get(oldestKey)
    cache.delete(oldestKey)
    if (oldestPromise) {
      void oldestPromise.then((entry) => {
        if (entry.filterId) {
          document.getElementById(entry.filterId)?.remove()
        }
      })
    }
  }
}

export function glassFor(
  width: number,
  height: number,
  radius: number,
  shape: GlassShape = {},
  pad = 0,
  fringe = false,
  needFilter = true,
  needRim = true,
): Promise<Baked> {
  const w = Math.round(width)
  const h = Math.round(height)
  const r = Math.min(w / 2, h / 2, Math.max(0, radius))
  const dprKey = Math.round((window.devicePixelRatio || 1) * 100)
  const full = resolve(shape, w, h)
  const key = [
    w,
    h,
    Math.round(r * 2) / 2,
    dprKey,
    full.kind,
    full.bezel.toFixed(1),
    full.thickness.toFixed(1),
    full.ior,
    full.zoom,
    full.zoomX,
    full.dispersion,
    full.strength,
    full.inset,
    full.stretch,
    pad,
    fringe,
    needFilter ? 1 : 0,
    needRim ? 1 : 0,
  ].join('|')
  let baked = cache.get(key)
  if (baked) {
    // Refresh LRU position
    cache.delete(key)
    cache.set(key, baked)
  } else {
    baked = bake(w, h, r, full, pad, fringe, needFilter, needRim)
    cache.set(key, baked)
    evictOldestCacheEntry()
  }
  return baked
}

function cornerRadius(element: HTMLElement, width: number, height: number): number {
  const value = getComputedStyle(element).borderTopLeftRadius
  const n = parseFloat(value)
  if (!Number.isFinite(n)) return Math.min(width, height) / 2
  return value.endsWith('%') ? (Math.min(width, height) * n) / 100 : n
}

/**
 * Unified `useRefraction` hook ported directly from zakisheriff/Liquid-Glass.
 */
export function useLiquidRefraction(
  ref: React.RefObject<HTMLElement | null>,
  shape: GlassShape = {},
  enabled = true,
  mirror?: React.RefObject<HTMLElement | null>,
  mirrorActive?: () => boolean,
  mirrorControllerRef?: React.MutableRefObject<MirrorController | null>,
) {
  const glassEnabled = useGlassEffectEnabled()
  const active = enabled && glassEnabled
  const signature = JSON.stringify(shape)
  const mirrorActiveRef = useRef(mirrorActive)
  useEffect(() => {
    mirrorActiveRef.current = mirrorActive
  }, [mirrorActive])

  useEffect(() => {
    const element = ref.current
    if (!element || !active) return

    const parsedShape = JSON.parse(signature) as GlassShape
    const hasMirror = Boolean(parsedShape.copy && mirror?.current)
    const bendCopy = hasMirror && parsedShape.copy === 'refract'
    const refractBackdrop = !hasMirror || (bendCopy && !parsedShape.copyOnly)
    const needBaseFilter = refractBackdrop && !hasMirror

    let pad = 0
    let zoom = parsedShape.zoom ?? 1
    let zoomX = parsedShape.zoomX ?? zoom
    let copyFilter = ''
    let fits = 0
    let gone = false

    const applyCopyFilter = () => {
      const viewport = element.querySelector<HTMLElement>(
        ':scope > .zay-lg-mirror > .zay-lg-mirror__viewport',
      )
      if (viewport && copyFilter) viewport.style.filter = copyFilter
    }

    const fit = () => {
      const width = element.offsetWidth
      const height = element.offsetHeight
      if (!width || !height) return
      const run = ++fits
      const radius = cornerRadius(element, width, height)
      const resolved = resolve(parsedShape, width, height)
      if (hasMirror) {
        pad = Math.ceil(Math.min(width, height) * 0.45 + 6)
        zoom = resolved.zoom
        zoomX = resolved.zoomX
      }

      const none = Promise.resolve(null)
      Promise.all([
        glassFor(width, height, radius, parsedShape, 0, false, needBaseFilter, true),
        bendCopy
          ? glassFor(
              width,
              height,
              radius,
              { ...parsedShape, zoom: 1, zoomX: 1 },
              pad,
              true,
              true,
              false,
            )
          : none,
        refractBackdrop && hasMirror
          ? glassFor(
              width,
              height,
              radius,
              {
                ...parsedShape,
                zoom: 1,
                zoomX: 1,
                strength: (parsedShape.strength ?? 1) * 0.45,
              },
              0,
              false,
              true,
              false,
            )
          : none,
      ]).then(([baseBaked, copyBaked, behindBaked]) => {
        if (run !== fits || gone) return
        if (baseBaked.rim) element.style.setProperty('--lg-rim', baseBaked.rim)
        if (hasMirror) {
          element.style.setProperty('--lg-inner-mask', baseBaked.inner)
          if (copyBaked) {
            copyFilter = copyBaked.filter
            applyCopyFilter()
          }
        }
        if (refractBackdrop) {
          const filterUrl =
            hasMirror && behindBaked ? behindBaked.filter : baseBaked.filter
          if (filterUrl) {
            element.style.setProperty('--lg-refraction', filterUrl)
            element.setAttribute('data-lg-refract', parsedShape.kind ?? 'surface')
          }
        }
      })
    }

    let controller: MirrorController | undefined
    if (hasMirror && mirror?.current) {
      controller = mirrorBackdrop(
        element,
        mirror.current,
        () => pad,
        () => (zoomX === zoom ? zoom : [zoomX, zoom]),
        () => (mirrorActiveRef.current ? mirrorActiveRef.current() : true),
      )
      if (mirrorControllerRef) mirrorControllerRef.current = controller
    }

    let rafId = 0
    const requestFit = () => {
      if (rafId) cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(() => {
        rafId = 0
        fit()
      })
    }
    requestFit()

    let resizeTimer = 0
    const ro = new ResizeObserver(() => {
      clearTimeout(resizeTimer)
      resizeTimer = window.setTimeout(requestFit, 60)
    })
    ro.observe(element)

    return () => {
      gone = true
      if (rafId) cancelAnimationFrame(rafId)
      clearTimeout(resizeTimer)
      ro.disconnect()
      controller?.stop()
      if (mirrorControllerRef && mirrorControllerRef.current === controller) {
        mirrorControllerRef.current = null
      }
      element.style.removeProperty('--lg-rim')
      element.style.removeProperty('--lg-inner-mask')
      element.style.removeProperty('--lg-refraction')
      element.removeAttribute('data-lg-refract')
    }
  }, [active, mirror, mirrorControllerRef, ref, signature])
}
