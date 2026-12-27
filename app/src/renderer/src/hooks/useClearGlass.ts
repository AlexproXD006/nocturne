import { useEffect, useState } from 'react'
import { platform } from '../services'
import { useSettings } from '../store/settings'
import { useUi } from '../store/ui'
import { t } from '../i18n'
import { CLEAR_CHROME, isClearTheme, isLowEndDevice, resolveRootState, type ClearEnv } from '../lib/clearGlass'

const mq = (q: string): MediaQueryList | null => (typeof matchMedia === 'function' ? matchMedia(q) : null)

/** OS-level facts the Clear Glass theme reacts to (colour scheme, reduced transparency, weak hardware). */
export function useClearEnv(): ClearEnv & { systemDark: boolean } {
  const read = (): ClearEnv & { systemDark: boolean } => {
    const nav = (typeof navigator !== 'undefined' ? navigator : {}) as { hardwareConcurrency?: number; deviceMemory?: number }
    return {
      systemDark: mq('(prefers-color-scheme: dark)')?.matches ?? true,
      osReduceTransparency: mq('(prefers-reduced-transparency: reduce)')?.matches ?? false,
      lowEnd: isLowEndDevice(nav)
    }
  }
  const [env, setEnv] = useState(read)
  useEffect(() => {
    const lists = [mq('(prefers-color-scheme: dark)'), mq('(prefers-reduced-transparency: reduce)')].filter((l): l is MediaQueryList => l !== null)
    const on = (): void => setEnv(read())
    for (const l of lists) l.addEventListener?.('change', on)
    return () => {
      for (const l of lists) l.removeEventListener?.('change', on)
    }
  }, [])
  return env
}

const ATTRS = ['data-cg-scheme', 'data-cg-solid', 'data-cg-native', 'data-cg-android'] as const

/**
 * Publishes the Clear Glass state on <html>: `data-cg-scheme` (light|dark), `data-cg-solid` (opaque fallback),
 * `data-cg-native` (the OS draws the window backdrop), plus `--cg-t` (transparency 0..1) and `--cg-blur`.
 * The tokens themselves live in clear-glass.css. On desktop it also asks the main process for / releases
 * the acrylic / mica / vibrancy window material.
 */
export function useClearGlass(): void {
  const active = useSettings((s) => isClearTheme(s.theme))
  // Glass27 bends a picture it has to know: the desktop behind the window is not one.
  const seeThrough = useSettings((s) => s.theme === 'clear')
  const clear = useSettings((s) => s.clear)
  const env = useClearEnv()
  const [material, setMaterial] = useState<'none' | 'acrylic' | 'mica' | 'vibrancy'>('none')
  const android = platform.kind === 'android'

  // Ask for (or release) the OS window material whenever the theme / scheme / solid fallback changes.
  const solidNow = resolveRootState(clear, { ...env, android, native: false }).solid
  const win = platform.window
  useEffect(() => {
    if (!win?.setBackdrop) return
    let cancelled = false
    void win
      .setBackdrop({ enabled: seeThrough && !solidNow, scheme: clear.scheme })
      .then((res) => {
        if (cancelled) return
        setMaterial(res.material)
        if (res.needsRestart) useUi.getState().toast(t('cg.restart'))
      })
      .catch(() => {
        if (!cancelled) setMaterial('none')
      })
    return () => {
      cancelled = true
    }
  }, [win, seeThrough, solidNow, clear.scheme])

  const state = resolveRootState(clear, { ...env, android, native: material !== 'none' })
  const { scheme, solid, t: tr, blur, native } = state
  useEffect(() => {
    const root = document.documentElement
    if (!active) {
      for (const a of ATTRS) root.removeAttribute(a)
      root.style.removeProperty('--cg-t')
      root.style.removeProperty('--cg-blur')
      return
    }
    root.setAttribute('data-cg-scheme', scheme)
    root.setAttribute('data-cg-solid', String(solid))
    root.setAttribute('data-cg-native', String(native))
    root.setAttribute('data-cg-android', String(android))
    root.style.setProperty('--cg-t', String(tr))
    root.style.setProperty('--cg-blur', `${blur}px`)
    root.style.colorScheme = scheme
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', CLEAR_CHROME[scheme])
    return () => {
      root.style.removeProperty('color-scheme')
    }
  }, [active, scheme, solid, native, android, tr, blur])
}
