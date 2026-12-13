import { describe, expect, it } from 'vitest'
import {
  CLEAR_ACCENT,
  DEFAULT_CLEAR,
  WALLPAPERS,
  accentForScheme,
  clearAccent,
  isLowEndDevice,
  isWallpaperId,
  resolveRootState,
  resolveScheme,
  resolveSolid,
  sanitizeClear,
  wallpaperCss
} from '@/lib/clearGlass'
import { ACCENTS } from '@/store/settings'
import { contrastRatio, relativeLuminance, type Rgb } from '@/lib/color'

const env = { osReduceTransparency: false, lowEnd: false, systemDark: true, android: false, native: false }
const rgb = (s: string): Rgb => {
  const [r, g, b] = s.split(' ').map(Number)
  return { r: r!, g: g!, b: b! }
}

describe('sanitizeClear', () => {
  it('returns the defaults for garbage', () => {
    for (const v of [undefined, null, 4, 'x', [], true]) expect(sanitizeClear(v)).toEqual(DEFAULT_CLEAR)
  })
  it('keeps valid values and clamps the transparency to 0..100', () => {
    expect(sanitizeClear({ scheme: 'light', transparency: 140, reduceTransparency: true, wallpaper: 'ocean', accentFromCover: true })).toEqual({
      scheme: 'light',
      transparency: 100,
      reduceTransparency: true,
      wallpaper: 'ocean',
      accentFromCover: true,
      beatGlow: true
    })
    expect(sanitizeClear({ beatGlow: false }).beatGlow).toBe(false)
    expect(DEFAULT_CLEAR.accentFromCover).toBe(true) // the accent follows the cover by default
    expect(sanitizeClear({ transparency: -5 }).transparency).toBe(0)
  })

  it('lifts a dark cover colour so it stays visible on dark islands, and darkens a light one in light mode', () => {
    const navy = accentForScheme({ r: 10, g: 20, b: 70 }, 'dark')
    expect(navy.r + navy.g + navy.b).toBeGreaterThan(10 + 20 + 70)
    expect(contrastRatio(relativeLuminance(navy), relativeLuminance({ r: 20, g: 20, b: 22 }))).toBeGreaterThanOrEqual(4.5)
    const bright = { r: 184, g: 163, b: 255 }
    expect(accentForScheme(bright, 'dark')).toEqual(bright)
    expect(sanitizeClear({ transparency: 33.4 }).transparency).toBe(33)
    expect(sanitizeClear({ transparency: NaN }).transparency).toBe(DEFAULT_CLEAR.transparency)
  })
  it('rejects unknown schemes and wallpapers', () => {
    expect(sanitizeClear({ scheme: 'sepia' }).scheme).toBe('system')
    expect(sanitizeClear({ wallpaper: 'photo.png' }).wallpaper).toBe('cover')
    expect(sanitizeClear({ reduceTransparency: 'yes' }).reduceTransparency).toBe(false)
  })
})

describe('scheme and solid fallback', () => {
  it('resolves "system" against the OS and keeps an explicit choice', () => {
    expect(resolveScheme('system', true)).toBe('dark')
    expect(resolveScheme('system', false)).toBe('light')
    expect(resolveScheme('light', true)).toBe('light')
    expect(resolveScheme('dark', false)).toBe('dark')
  })
  it('goes solid for the toggle, the OS setting or a weak device', () => {
    expect(resolveSolid({ reduceTransparency: false }, { osReduceTransparency: false, lowEnd: false })).toBe(false)
    expect(resolveSolid({ reduceTransparency: true }, { osReduceTransparency: false, lowEnd: false })).toBe(true)
    expect(resolveSolid({ reduceTransparency: false }, { osReduceTransparency: true, lowEnd: false })).toBe(true)
    expect(resolveSolid({ reduceTransparency: false }, { osReduceTransparency: false, lowEnd: true })).toBe(true)
  })
  it('detects weak devices from cores / memory', () => {
    expect(isLowEndDevice({ hardwareConcurrency: 2 })).toBe(true)
    expect(isLowEndDevice({ deviceMemory: 2 })).toBe(true)
    expect(isLowEndDevice({ hardwareConcurrency: 8, deviceMemory: 8 })).toBe(false)
    expect(isLowEndDevice({})).toBe(false)
  })
})

describe('resolveRootState', () => {
  it('maps transparency 0..100 to t 0..1 and picks the blur', () => {
    expect(resolveRootState({ ...DEFAULT_CLEAR, transparency: 80 }, env)).toMatchObject({ scheme: 'dark', solid: false, t: 0.8, blur: 12, native: false })
    expect(resolveRootState({ ...DEFAULT_CLEAR, scheme: 'light' }, env).scheme).toBe('light')
  })
  it('uses a smaller blur on Android', () => {
    expect(resolveRootState(DEFAULT_CLEAR, { ...env, android: true }).blur).toBe(8)
  })
  it('reduce transparency forces opaque, unblurred, non-native surfaces', () => {
    const r = resolveRootState({ ...DEFAULT_CLEAR, reduceTransparency: true, transparency: 100 }, { ...env, native: true })
    expect(r).toMatchObject({ solid: true, t: 0, blur: 0, native: false })
  })
  it('prefers-reduced-transparency and low-end devices also force the solid fallback', () => {
    expect(resolveRootState(DEFAULT_CLEAR, { ...env, osReduceTransparency: true }).solid).toBe(true)
    expect(resolveRootState(DEFAULT_CLEAR, { ...env, lowEnd: true }).solid).toBe(true)
  })
  it('marks the backdrop native only when the OS draws it', () => {
    expect(resolveRootState(DEFAULT_CLEAR, { ...env, native: true }).native).toBe(true)
  })
})

describe('accent', () => {
  it('defaults to lilac, a darker lilac in light mode', () => {
    expect(clearAccent({ preset: null, cover: null, fromCover: false, scheme: 'dark' })).toEqual(CLEAR_ACCENT.dark)
    expect(clearAccent({ preset: null, cover: null, fromCover: false, scheme: 'light' })).toEqual(CLEAR_ACCENT.light)
  })
  it('lets the user preset override the lilac, and the cover colour only when enabled', () => {
    const coral = rgb(ACCENTS.coral.rgb)
    expect(clearAccent({ preset: coral, cover: { r: 1, g: 2, b: 3 }, fromCover: true, scheme: 'dark' })).toEqual(coral)
    expect(clearAccent({ preset: null, cover: { r: 90, g: 120, b: 250 }, fromCover: true, scheme: 'dark' })).toEqual({ r: 90, g: 120, b: 250 })
    expect(clearAccent({ preset: null, cover: { r: 90, g: 120, b: 250 }, fromCover: false, scheme: 'dark' })).toEqual(CLEAR_ACCENT.dark)
    expect(clearAccent({ preset: null, cover: null, fromCover: true, scheme: 'dark' })).toEqual(CLEAR_ACCENT.dark)
  })
  it('keeps every preset readable as text on a light island (AA) after darkening', () => {
    const island = relativeLuminance({ r: 216, g: 216, b: 221 })
    for (const p of Object.values(ACCENTS)) {
      const c = accentForScheme(rgb(p.rgb), 'light')
      expect(contrastRatio(relativeLuminance(c), island)).toBeGreaterThanOrEqual(4.5)
    }
  })
  it('leaves accents alone in dark mode', () => {
    const c = rgb(ACCENTS.amber.rgb)
    expect(accentForScheme(c, 'dark')).toBe(c)
  })
})

describe('wallpapers', () => {
  it('offers the live cover plus generated built-ins (no image files)', () => {
    expect(WALLPAPERS[0]).toMatchObject({ id: 'cover', css: null })
    expect(WALLPAPERS.length).toBeGreaterThanOrEqual(5)
    for (const w of WALLPAPERS.slice(1)) {
      expect(w.css).toBeTruthy()
      expect(w.css).not.toMatch(/\.(png|jpe?g|webp)/i)
    }
    expect(wallpaperCss('ocean')).toContain('gradient')
    expect(wallpaperCss('cover')).toBeNull()
    expect(isWallpaperId('lilac')).toBe(true)
    expect(isWallpaperId('nope')).toBe(false)
  })
})
