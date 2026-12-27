/**
 * "Clear Glass" theme: settings model + the pure decisions behind it (scheme,
 * solid fallback, accent per scheme, built-in wallpapers). Free of React and DOM
 * so it is unit-testable. The visual tokens live in clear-glass.css (--cg-*);
 * this module only decides which attributes/variables get set on <html>.
 */
import { contrastRatio, relativeLuminance, type Rgb } from './color'
import { type MessageKey } from '../i18n'

/** Glass27 is built on Clear Glass: its colours, light and dark, its options. What differs is the glass itself. */
export const isClearTheme = (theme: string): boolean => theme === 'clear' || theme === 'glass27'

export type ClearScheme = 'system' | 'light' | 'dark'
export type WallpaperId = 'cover' | 'ribbon' | 'lilac' | 'ocean' | 'dawn' | 'graphite'

export interface ClearGlassSettings {
  /** light / dark / follow the system. */
  scheme: ClearScheme
  /** How see-through the islands are, 0 (opaque) .. 100 (clearest). */
  transparency: number
  /** Accessibility: opaque surfaces, no blur, no wallpaper. */
  reduceTransparency: boolean
  /** The backdrop behind the islands: the current cover, or a built-in wallpaper. */
  wallpaper: WallpaperId
  /** Take the accent colour from the current artwork instead of the lilac default. */
  accentFromCover: boolean
  /** A glow in the accent colour behind the islands that pulses with the beat (bass). */
  beatGlow: boolean
}

export const DEFAULT_CLEAR: ClearGlassSettings = {
  scheme: 'system',
  transparency: 60,
  reduceTransparency: false,
  wallpaper: 'cover',
  accentFromCover: true,
  beatGlow: true
}

export const CLEAR_SCHEMES: ClearScheme[] = ['system', 'light', 'dark']

export interface WallpaperDef {
  id: WallpaperId
  labelKey: MessageKey
  /** CSS `background` for the swatch and the backdrop; null for the live cover. */
  css: string | null
}

const svgUrl = (svg: string): string => `url("data:image/svg+xml,${encodeURIComponent(svg)}")`

/** Dark silk ribbons with hairline highlights (the "HyperGlass" look), generated, not a photo. */
const RIBBON = svgUrl(
  "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1600 1000' preserveAspectRatio='xMidYMid slice'>" +
    "<defs><linearGradient id='a' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='#26262d'/><stop offset='.55' stop-color='#0c0c10'/><stop offset='1' stop-color='#050507'/></linearGradient>" +
    "<linearGradient id='e' x1='0' y1='1' x2='1' y2='0'><stop offset='0' stop-color='#fff' stop-opacity='0'/><stop offset='.5' stop-color='#fff' stop-opacity='.9'/><stop offset='1' stop-color='#fff' stop-opacity='.1'/></linearGradient></defs>" +
    "<rect width='1600' height='1000' fill='#09090c'/>" +
    "<path d='M-80 760C260 690 520 720 800 520S1300 160 1700 60V420C1380 420 1180 700 820 870S240 1040-80 1020Z' fill='url(#a)'/>" +
    "<path d='M-80 760C260 690 520 720 800 520S1300 160 1700 60' fill='none' stroke='url(#e)' stroke-width='3'/>" +
    "<path d='M-80 1020C240 1040 560 1000 820 870S1380 420 1700 420' fill='none' stroke='url(#e)' stroke-width='2' opacity='.7'/>" +
    "<path d='M300 -40C420 240 760 300 1020 120S1500 -20 1700 -40V-40Z' fill='#15151b'/>" +
    "<path d='M300 -40C420 240 760 300 1020 120S1500 -20 1700 -40' fill='none' stroke='url(#e)' stroke-width='2' opacity='.55'/>" +
    '</svg>'
)

/** Soft spots of colour on a base: [width %, height %, centre x %, centre y %, colour], each gone at 70 % of its size. */
const SPOTS: Partial<Record<WallpaperId, { base: string; spots: [number, number, number, number, string][] }>> = {
  lilac: { base: '#2a2350', spots: [[60, 70, 20, 15, '#8a6fe8'], [55, 60, 85, 80, '#c58be0'], [50, 50, 70, 10, '#5b6cf0']] },
  ocean: { base: '#0a2038', spots: [[65, 70, 15, 85, '#0e7fa0'], [55, 60, 90, 15, '#1b3f94'], [40, 45, 55, 55, '#17b3a3']] },
  dawn: { base: '#8a5a8c', spots: [[70, 70, 80, 20, '#ffb27a'], [60, 65, 10, 85, '#e0719b'], [50, 50, 40, 40, '#ffd9a0']] }
}
const spotsCss = (id: WallpaperId): string => {
  const w = SPOTS[id]!
  return `${w.spots.map(([sx, sy, x, y, c]) => `radial-gradient(${sx}% ${sy}% at ${x}% ${y}%, ${c} 0, transparent 70%)`).join(', ')}, ${w.base}`
}
const GRAPHITE: [number, string][] = [[0, '#3a3a42'], [0.55, '#1d1d22'], [1, '#101013']]

export const WALLPAPERS: WallpaperDef[] = [
  { id: 'cover', labelKey: 'cg.wp.cover', css: null },
  { id: 'ribbon', labelKey: 'cg.wp.ribbon', css: `${RIBBON} center / cover no-repeat, #09090c` },
  { id: 'lilac', labelKey: 'cg.wp.lilac', css: spotsCss('lilac') },
  { id: 'ocean', labelKey: 'cg.wp.ocean', css: spotsCss('ocean') },
  { id: 'dawn', labelKey: 'cg.wp.dawn', css: spotsCss('dawn') },
  { id: 'graphite', labelKey: 'cg.wp.graphite', css: `linear-gradient(160deg, ${GRAPHITE.map(([at, c]) => `${c} ${at * 100}%`).join(', ')})` }
]

/** The image of a built-in wallpaper that is one, to be drawn as a cover is; null for the others (paintWallpaper). */
export const wallpaperImage = (id: WallpaperId): string | null => (id === 'ribbon' ? RIBBON.slice(5, -2) : null)

/** The other built-in wallpapers, painted on a canvas (Glass27 bends their pixels). */
export function paintWallpaper(ctx: CanvasRenderingContext2D, w: number, h: number, id: WallpaperId): void {
  const def = SPOTS[id]
  if (!def) {
    const [dx, dy] = [Math.sin((160 * Math.PI) / 180), -Math.cos((160 * Math.PI) / 180)]
    const half = (Math.abs(w * dx) + Math.abs(h * dy)) / 2
    const g = ctx.createLinearGradient(w / 2 - dx * half, h / 2 - dy * half, w / 2 + dx * half, h / 2 + dy * half)
    for (const [at, c] of GRAPHITE) g.addColorStop(at, c)
    ctx.fillStyle = g
    ctx.fillRect(0, 0, w, h)
    return
  }
  ctx.fillStyle = def.base
  ctx.fillRect(0, 0, w, h)
  for (const [sx, sy, x, y, colour] of [...def.spots].reverse()) {
    ctx.save()
    ctx.translate((w * x) / 100, (h * y) / 100)
    ctx.scale((w * sx) / 100, (h * sy) / 100)
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 0.7)
    g.addColorStop(0, colour)
    g.addColorStop(1, `${colour}00`)
    ctx.fillStyle = g
    ctx.fillRect(-10, -10, 20, 20)
    ctx.restore()
  }
}

export function isWallpaperId(v: unknown): v is WallpaperId {
  return WALLPAPERS.some((w) => w.id === v)
}

export function wallpaperCss(id: WallpaperId): string | null {
  return WALLPAPERS.find((w) => w.id === id)?.css ?? null
}

export function sanitizeClear(raw: unknown): ClearGlassSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof ClearGlassSettings, unknown>>
  const t = typeof r.transparency === 'number' && Number.isFinite(r.transparency) ? Math.round(Math.min(100, Math.max(0, r.transparency))) : DEFAULT_CLEAR.transparency
  return {
    scheme: r.scheme === 'light' || r.scheme === 'dark' || r.scheme === 'system' ? r.scheme : DEFAULT_CLEAR.scheme,
    transparency: t,
    reduceTransparency: typeof r.reduceTransparency === 'boolean' ? r.reduceTransparency : DEFAULT_CLEAR.reduceTransparency,
    wallpaper: isWallpaperId(r.wallpaper) ? r.wallpaper : DEFAULT_CLEAR.wallpaper,
    accentFromCover: typeof r.accentFromCover === 'boolean' ? r.accentFromCover : DEFAULT_CLEAR.accentFromCover,
    beatGlow: typeof r.beatGlow === 'boolean' ? r.beatGlow : DEFAULT_CLEAR.beatGlow
  }
}

/** 'system' resolves against the OS colour scheme. */
export function resolveScheme(pref: ClearScheme, systemDark: boolean): 'light' | 'dark' {
  return pref === 'system' ? (systemDark ? 'dark' : 'light') : pref
}

export interface ClearEnv {
  /** OS-level "reduce transparency" (prefers-reduced-transparency). */
  osReduceTransparency: boolean
  /** Weak device: few cores / little memory, where full-screen blur is not worth it. */
  lowEnd: boolean
}

/** True when surfaces must be opaque: the in-app toggle, the OS setting, or a weak device. */
export function resolveSolid(s: Pick<ClearGlassSettings, 'reduceTransparency'>, env: ClearEnv): boolean {
  return s.reduceTransparency || env.osReduceTransparency || env.lowEnd
}

/** A weak device (<= 2 cores or <= 2 GB): no point blurring full-screen layers. */
export function isLowEndDevice(nav: { hardwareConcurrency?: number; deviceMemory?: number }): boolean {
  const c = nav.hardwareConcurrency
  const m = nav.deviceMemory
  return (typeof c === 'number' && c > 0 && c <= 2) || (typeof m === 'number' && m > 0 && m <= 2)
}

export interface ClearRootState {
  scheme: 'light' | 'dark'
  solid: boolean
  /** 0..1, 1 = clearest. Forced to 0 when solid. */
  t: number
  /** Blur radius for islands/popups, px. */
  blur: number
  /** The OS draws the backdrop (Electron material / vibrancy). */
  native: boolean
}

/** What the root attributes / variables should be for these settings. */
export function resolveRootState(
  s: ClearGlassSettings,
  env: ClearEnv & { systemDark: boolean; android: boolean; native: boolean }
): ClearRootState {
  const solid = resolveSolid(s, env)
  return {
    scheme: resolveScheme(s.scheme, env.systemDark),
    solid,
    t: solid ? 0 : s.transparency / 100,
    blur: solid ? 0 : env.android ? 8 : 12,
    native: env.native && !solid
  }
}

/** Default lilac accent per scheme ("R G B"); the light one is darker so accent text meets AA. */
export const CLEAR_ACCENT: Record<'light' | 'dark', Rgb> = {
  dark: { r: 184, g: 163, b: 255 },
  light: { r: 96, g: 62, b: 196 }
}

/** Worst-case light island: translucent white over the light scrim over a black wallpaper (see clear-glass.css). */
const LIGHT_SURFACE: Rgb = { r: 216, g: 216, b: 221 }

/**
 * Makes an accent usable as text on the scheme's surface: dark scheme lifted towards white; light scheme is darkened
 * (towards black) until it reaches 4.5:1 against the worst-case light island, so `text-accent` stays legible.
 */
/** Darkest dark island (#141414 wash over a fully veiled black wallpaper): a cover colour must stand out on it. */
const DARK_SURFACE: Rgb = { r: 20, g: 20, b: 22 }

export function accentForScheme(c: Rgb, scheme: 'light' | 'dark'): Rgb {
  if (scheme === 'dark') {
    // A dark cover colour (navy, maroon...) would vanish on the dark islands: lift it towards white until 4.5:1.
    const bg = relativeLuminance(DARK_SURFACE)
    let out = c
    for (let k = 0; k < 24 && contrastRatio(relativeLuminance(out), bg) < 4.5; k++) {
      out = { r: Math.round(out.r + (255 - out.r) * 0.12), g: Math.round(out.g + (255 - out.g) * 0.12), b: Math.round(out.b + (255 - out.b) * 0.12) }
    }
    return out
  }
  const bg = relativeLuminance(LIGHT_SURFACE)
  let out = c
  for (let k = 0; k < 20 && contrastRatio(relativeLuminance(out), bg) < 4.5; k++) {
    out = { r: Math.round(out.r * 0.92), g: Math.round(out.g * 0.92), b: Math.round(out.b * 0.92) }
  }
  return out
}

/** Accent for the Clear Glass theme: user preset > cover colour (if enabled) > lilac. */
export function clearAccent(opts: { preset: Rgb | null; cover: Rgb | null; fromCover: boolean; scheme: 'light' | 'dark' }): Rgb {
  const base = opts.preset ?? (opts.fromCover ? opts.cover : null) ?? CLEAR_ACCENT[opts.scheme]
  return accentForScheme(base, opts.scheme)
}

/** theme-color meta (browser / PWA chrome) per scheme. */
export const CLEAR_CHROME: Record<'light' | 'dark', string> = { dark: '#0b0b0e', light: '#ececf1' }

/* ---------------------------------------------------------------------------
 * Transparency after RustyFiles' HyperGlass (rf-glass `Look::regular` and
 * rf-app `theme.rs`): the backdrop is only dimmed to 80 % and tinted 10 % in
 * dark (a 55 % white veil in light), and the surfaces over it are thin washes.
 * To keep WCAG AA without a heavy fixed scrim, the veil over the wallpaper is
 * only as dense as the current wallpaper and transparency need (`scrimFor`).
 * The island values below must match clear-glass.css (checked by
 * tests/lib/clear-glass-contrast.test.ts).
 * ------------------------------------------------------------------------- */
export interface CgSchemeLook {
  /** brightness() applied to the wallpaper layer */
  bright: number
  /** tint colour of the veil and its minimum alpha */
  tint: Rgb
  tintA: number
  /** island wash colour and its alpha at transparency 0 % (max) and 100 % (min) */
  fill: Rgb
  aMax: number
  aMin: number
  /** the dimmest text level used on islands */
  subtle: Rgb
}

export const CG_LOOK: Record<'light' | 'dark', CgSchemeLook> = {
  dark: {
    bright: 0.8,
    tint: { r: 20, g: 20, b: 24 },
    tintA: 0.1,
    fill: { r: 20, g: 20, b: 20 },
    aMax: 0.72,
    aMin: 0.12,
    subtle: { r: 0xa5, g: 0xa5, b: 0xb6 }
  },
  light: {
    bright: 1,
    tint: { r: 248, g: 248, b: 250 },
    tintA: 0.55,
    fill: { r: 255, g: 255, b: 255 },
    aMax: 0.85,
    aMin: 0.2,
    subtle: { r: 0x52, g: 0x52, b: 0x60 }
  }
}

/** 75th-percentile luminance of the built-in wallpapers (what the cover palette reports for artwork). */
export const WALLPAPER_LUM: Record<Exclude<WallpaperId, 'cover'>, number> = {
  ribbon: 0.03,
  lilac: 0.3,
  ocean: 0.14,
  dawn: 0.6,
  graphite: 0.05
}

/** Island alpha for a transparency t (0 = opaque end, 1 = clearest), as the CSS calc() does. */
export function islandAlpha(scheme: 'light' | 'dark', t: number): number {
  const L = CG_LOOK[scheme]
  const k = Math.min(1, Math.max(0, t))
  return L.aMax - (L.aMax - L.aMin) * k
}

const mix = (top: Rgb, a: number, bot: Rgb): Rgb => ({
  r: top.r * a + bot.r * (1 - a),
  g: top.g * a + bot.g * (1 - a),
  b: top.b * a + bot.b * (1 - a)
})

/** sRGB grey with a given relative luminance (inverse of the WCAG transfer). */
function greyOf(lum: number): Rgb {
  const l = Math.min(1, Math.max(0, lum))
  const c = l <= 0.0031308 ? l * 12.92 : 1.055 * Math.pow(l, 1 / 2.4) - 0.055
  const v = c * 255
  return { r: v, g: v, b: v }
}

/** The wallpaper after the layer's brightness() filter. */
export function gradedWall(wall: Rgb, scheme: 'light' | 'dark'): Rgb {
  const b = CG_LOOK[scheme].bright
  return { r: Math.min(255, wall.r * b), g: Math.min(255, wall.g * b), b: Math.min(255, wall.b * b) }
}

/**
 * Alpha of the veil over the wallpaper: the scheme's light tint (10 % dark / 55 % light) when that is enough,
 * denser only when the wallpaper is too bright (dark) or too dark (light) for the dimmest text to keep 4.5:1
 * on an island at transparency t. `wallLum` is the wallpaper's (75th-percentile) relative luminance.
 */
export function scrimFor(wallLum: number, scheme: 'light' | 'dark', t: number, target = 4.6): number {
  const L = CG_LOOK[scheme]
  const wall = gradedWall(greyOf(wallLum), scheme)
  const ia = islandAlpha(scheme, t)
  const fg = relativeLuminance(L.subtle)
  for (let a = L.tintA; a < 1; a += 0.01) {
    const surface = mix(L.fill, ia, mix(L.tint, a, wall))
    if (contrastRatio(fg, relativeLuminance(surface)) >= target) return Math.round(a * 100) / 100
  }
  return 1
}
