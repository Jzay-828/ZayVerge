import { useSyncExternalStore } from 'react'

type Listener = () => void

let glassEffectEnabled = true
const listeners = new Set<Listener>()

function syncRootAttr(enabled: boolean) {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  if (enabled) {
    root.removeAttribute('data-glass-effect')
  } else {
    root.setAttribute('data-glass-effect', 'off')
  }
}

export function getGlassEffectEnabled(): boolean {
  return glassEffectEnabled
}

export function setGlassEffectEnabled(enabled: boolean): void {
  const next = Boolean(enabled)
  syncRootAttr(next)
  if (glassEffectEnabled === next) return
  glassEffectEnabled = next
  listeners.forEach((listener) => listener())
}

export function subscribeGlassEffect(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useGlassEffectEnabled(): boolean {
  return useSyncExternalStore(
    subscribeGlassEffect,
    getGlassEffectEnabled,
    () => true,
  )
}
