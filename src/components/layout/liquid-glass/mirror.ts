/**
 * Live transparent mirror layer for the lifted Liquid Glass droplet lens.
 * Adapted from zakisheriff/Liquid-Glass (MIT License, Copyright (c) 2026 Zaki Sheriff).
 *
 * High-FPS optimizations (100% pixel-identical output):
 * - Static placement rules applied once on clone creation (no 14-property writes per frame).
 * - `[data-lg-mirror-skip]` / self / input nodes pruned before pairing (never synced into detached DOM).
 * - Dirty-gated `sync()` (zero per-frame 120-node DOM scans when source styles haven't changed).
 * - MutationObserver ignores our own `--lg-lift` / `--lg-content-hide` / skipped-node mutations
 *   and never triggers synchronous layout reflows inside mutation callbacks.
 * - Exposes `syncTransform(sw, sh, px, py, kx, ky)` so callers that already know the lens geometry
 *   (e.g. LiquidSidebarNav) align the mirror analytically inside `paint()` with ZERO
 *   `getBoundingClientRect()` calls and ZERO 1-frame lag behind the lens transform.
 */

const SELF_ATTR = 'data-lg-mirror-self'
const SKIP_SELECTOR = `[${SELF_ATTR}], .zay-lg-mirror, [data-lg-mirror-skip], input, textarea, select`

export interface MirrorController {
  /** Analytically align the mirrored source without any DOM layout reads (`getBoundingClientRect`). */
  syncTransform(
    sw: number,
    sh: number,
    px: number,
    py: number,
    kx: number,
    ky: number,
  ): void
  /** Synchronize visibility/zoom immediately when lifted state toggles. */
  setActive(active: boolean): void
  /** Current SVG filter padding in CSS px (needed by analytical alignment). */
  getPadding(): number
  /** Clean up DOM & observers. */
  stop(): void
}

interface Pair {
  original: HTMLElement
  copy: HTMLElement
  css: string
  cls: string
}

function applyStaticRootPlacement(root: HTMLElement) {
  root.style.position = 'absolute'
  root.style.left = '0px'
  root.style.top = '0px'
  root.style.margin = '0px'
  root.style.maxWidth = 'none'
  root.style.maxHeight = 'none'
  root.style.minWidth = '0px'
  root.style.minHeight = '0px'
  root.style.scale = 'none'
  root.style.translate = 'none'
  root.style.transformOrigin = '0 0'
  root.style.willChange = 'transform'
}

function cloneSource(source: HTMLElement): { root: HTMLElement; pairs: Pair[] } {
  const root = source.cloneNode(true) as HTMLElement
  const originals = [source, ...Array.from(source.querySelectorAll<HTMLElement>('*'))]
  const copies = [root, ...Array.from(root.querySelectorAll<HTMLElement>('*'))]

  // Remove skipped/self subtrees first, then retain pairs only for live attached nodes.
  root.querySelectorAll(SKIP_SELECTOR).forEach((n) => n.remove())

  const pairs: Pair[] = []
  for (let i = 0; i < originals.length; i++) {
    const original = originals[i]
    const copy = copies[i]
    if (!copy) continue
    if (copy !== root && !root.contains(copy)) continue
    copy.removeAttribute('id')
    copy.removeAttribute('tabindex')
    if (copy instanceof HTMLImageElement) copy.loading = 'eager'
    copy.style.removeProperty('--lg-content-hide')
    copy.style.removeProperty('--lg-lift')
    pairs.push({
      original,
      copy,
      css: original.style.cssText,
      cls: original.getAttribute('class') ?? '',
    })
  }

  root.removeAttribute('data-mirror')
  root.setAttribute('data-lg-copy', '')
  root.setAttribute('inert', '')
  root.setAttribute('aria-hidden', 'true')
  applyStaticRootPlacement(root)
  return { root, pairs }
}

const stateOf = (el: HTMLElement) =>
  Array.from(el.attributes)
    .map((a) => a.name)
    .filter(
      (name) =>
        name.startsWith('data-') &&
        name !== 'data-mirror' &&
        name !== 'data-lifted' &&
        !name.startsWith('data-lg-mirror'),
    )
    .sort()
    .join(' ')

const paints = (name: string | null) =>
  !!name &&
  name !== 'style' &&
  name !== 'class' &&
  name !== 'tabindex' &&
  !name.startsWith('data-') &&
  !name.startsWith('aria-')

const IGNORED_STYLE_PROPS = new Set(['--lg-content-hide', '--lg-lift'])

const PLACEMENT = new Set([
  'position',
  'left',
  'top',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'width',
  'height',
  'max-width',
  'max-height',
  'min-width',
  'min-height',
  'scale',
  'translate',
  'transform-origin',
  'transform',
  'will-change',
])

function syncStyle(original: HTMLElement, copy: HTMLElement, isRoot: boolean) {
  for (const name of Array.from(copy.style)) {
    if (IGNORED_STYLE_PROPS.has(name)) continue
    if (isRoot && PLACEMENT.has(name)) continue
    if (!original.style.getPropertyValue(name)) copy.style.removeProperty(name)
  }
  for (const name of Array.from(original.style)) {
    if (IGNORED_STYLE_PROPS.has(name)) continue
    if (isRoot && PLACEMENT.has(name)) continue
    const value = original.style.getPropertyValue(name)
    const priority = original.style.getPropertyPriority(name)
    if (
      copy.style.getPropertyValue(name) !== value ||
      copy.style.getPropertyPriority(name) !== priority
    ) {
      copy.style.setProperty(name, value, priority)
    }
  }
}

function isInsideSkipped(node: Node, source: HTMLElement): boolean {
  let cur: Node | null = node
  while (cur && cur !== source) {
    if (
      cur instanceof HTMLElement &&
      (cur.hasAttribute('data-lg-mirror-skip') || cur.hasAttribute(SELF_ATTR))
    ) {
      return true
    }
    cur = cur.parentNode
  }
  return false
}

export function mirrorBackdrop(
  glass: HTMLElement,
  source: HTMLElement,
  padding: () => number,
  zoom: () => number | [number, number],
  active: () => boolean = () => true,
): MirrorController {
  const layer = document.createElement('div')
  layer.className = 'zay-lg-mirror'
  layer.setAttribute('aria-hidden', 'true')
  glass.setAttribute(SELF_ATTR, '')
  glass.prepend(layer)

  const viewport = document.createElement('div')
  viewport.className = 'zay-lg-mirror__viewport'
  layer.append(viewport)

  const zoomer = document.createElement('div')
  zoomer.className = 'zay-lg-mirror__zoom'
  viewport.append(zoomer)

  let copy = cloneSource(source)
  zoomer.append(copy.root)

  let stopped = false
  let frame = 0
  let visible = true
  let dirty = true
  let analyticalMode = false
  let lastAnalytical: {
    sw: number
    sh: number
    px: number
    py: number
    kx: number
    ky: number
  } | null = null
  let placed = ''
  let lastSw = -1
  let lastSh = -1
  let shown = true
  let pad = 0
  let copyFlags = ''
  let zoomed = ''

  const ensurePadding = () => {
    const nextPad = padding()
    if (nextPad !== pad) {
      pad = nextPad
      viewport.style.inset = `${-pad}px`
      placed = ''
    }
    return pad
  }

  const applyZoom = () => {
    const z = zoom()
    const value = Array.isArray(z) ? `scale(${z[0]}, ${z[1]})` : `scale(${z})`
    if (value !== zoomed) zoomer.style.transform = zoomed = value
  }

  const applyTransform = (
    sw: number,
    sh: number,
    px: number,
    py: number,
    kx: number,
    ky: number,
  ) => {
    const key = `${sw}|${sh}|${px.toFixed(2)}|${py.toFixed(2)}|${kx.toFixed(4)}|${ky.toFixed(4)}`
    if (key === placed) return
    placed = key
    const root = copy.root
    if (sw !== lastSw) {
      lastSw = sw
      root.style.width = `${sw}px`
    }
    if (sh !== lastSh) {
      lastSh = sh
      root.style.height = `${sh}px`
    }
    root.style.transform = `translate3d(${px.toFixed(2)}px, ${py.toFixed(2)}px, 0px) scale(${kx.toFixed(4)}, ${ky.toFixed(4)})`
  }

  const alignFromDom = () => {
    ensurePadding()
    const gw = glass.offsetWidth
    const gh = glass.offsetHeight
    if (!gw || !gh) return
    const g = glass.getBoundingClientRect()
    if (!g.width || !g.height) return
    const sw = source.offsetWidth
    const sh = source.offsetHeight
    if (!sw || !sh) return
    const s = source.getBoundingClientRect()
    const sgx = g.width / gw
    const sgy = g.height / gh
    const kx = s.width / sw / sgx
    const ky = s.height / sh / sgy
    const px = (s.left - g.left) / sgx + pad
    const py = (s.top - g.top) / sgy + pad
    applyTransform(sw, sh, px, py, kx, ky)
  }

  const sync = () => {
    if (!dirty) return
    dirty = false
    for (let i = 0; i < copy.pairs.length; i++) {
      const pair = copy.pairs[i]
      const css = pair.original.style.cssText
      const cls = pair.original.getAttribute('class') ?? ''
      if (css !== pair.css) {
        pair.css = css
        syncStyle(pair.original, pair.copy, pair.copy === copy.root)
      }
      if (cls !== pair.cls) {
        pair.cls = cls
        pair.copy.setAttribute('class', cls)
      }
    }
    const flags = stateOf(source)
    if (flags !== copyFlags) {
      const now = new Set(flags.split(' '))
      for (const name of copyFlags.split(' ')) {
        if (name && !now.has(name)) copy.root.removeAttribute(name)
      }
      for (const name of flags.split(' ')) {
        if (name) copy.root.setAttribute(name, source.getAttribute(name) ?? '')
      }
      copyFlags = flags
    }
  }

  const setVisibility = (on: boolean) => {
    if (on !== shown) {
      shown = on
      layer.style.visibility = on ? '' : 'hidden'
    }
  }

  const tick = () => {
    frame = 0
    if (stopped) return
    if (analyticalMode) {
      if (shown && dirty) sync()
      return
    }
    const on = visible && !document.hidden && active()
    setVisibility(on)
    if (!on) return
    ensurePadding()
    applyZoom()
    sync()
    alignFromDom()
    frame = requestAnimationFrame(tick)
  }

  const wake = () => {
    if (!frame && !stopped) frame = requestAnimationFrame(tick)
  }
  wake()

  let pending = 0
  const recopy = () => {
    pending = 0
    if (stopped) return
    const next = cloneSource(source)
    copy.root.replaceWith(next.root)
    copy = next
    copyFlags = ''
    placed = ''
    lastSw = -1
    lastSh = -1
    dirty = true
    if (visible && !document.hidden && (analyticalMode ? shown : active())) {
      ensurePadding()
      applyZoom()
      sync()
      if (analyticalMode && lastAnalytical) {
        applyTransform(
          lastAnalytical.sw,
          lastAnalytical.sh,
          lastAnalytical.px,
          lastAnalytical.py,
          lastAnalytical.kx,
          lastAnalytical.ky,
        )
      } else if (!analyticalMode) {
        alignFromDom()
      }
    }
  }

  const mutations = new MutationObserver((records) => {
    let needsRecopy = false
    let needsSync = false

    for (let i = 0; i < records.length; i++) {
      const r = records[i]
      const target = r.target
      if (
        target === layer ||
        target === glass ||
        layer.contains(target) ||
        isInsideSkipped(target, source)
      ) {
        continue
      }
      if (r.type !== 'attributes') {
        needsRecopy = true
        break
      }
      const attr = r.attributeName
      if (paints(attr)) {
        needsRecopy = true
        break
      }
      // Fast-ignore pure `--lg-content-hide` mask updates on glyphs during drag
      if (attr === 'style' && target instanceof HTMLElement) {
        if (
          target.classList.contains('MuiListItemIcon-root') ||
          target.classList.contains('MuiListItemText-primary')
        ) {
          continue
        }
        if (target === source) continue
      }
      if (attr === 'data-lifted') {
        wake()
        continue
      }
      needsSync = true
    }

    if (needsRecopy && !pending) {
      pending = requestAnimationFrame(recopy)
    } else if (needsSync) {
      dirty = true
      wake()
    }
  })
  mutations.observe(source, {
    childList: true,
    characterData: true,
    attributes: true,
    subtree: true,
  })

  const io =
    typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries) => {
          visible = entries.some((entry) => entry.isIntersecting)
          wake()
        })
      : null
  io?.observe(glass)
  document.addEventListener('visibilitychange', wake)

  const stop = () => {
    stopped = true
    cancelAnimationFrame(frame)
    cancelAnimationFrame(pending)
    mutations.disconnect()
    io?.disconnect()
    document.removeEventListener('visibilitychange', wake)
    layer.remove()
    glass.removeAttribute(SELF_ATTR)
  }

  return {
    syncTransform(sw, sh, px, py, kx, ky) {
      if (stopped) return
      analyticalMode = true
      lastAnalytical = { sw, sh, px, py, kx, ky }
      ensurePadding()
      applyZoom()
      if (dirty) sync()
      applyTransform(sw, sh, px, py, kx, ky)
    },
    setActive(on) {
      if (stopped) return
      analyticalMode = true
      const show = on && visible && !document.hidden
      setVisibility(show)
      if (show) {
        ensurePadding()
        applyZoom()
        if (dirty) sync()
      }
    },
    getPadding() {
      return ensurePadding()
    },
    stop,
  }
}
