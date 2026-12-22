import { contrastRatio, relativeLuminance, type Rgb } from './color'

/**
 * Colours of the share cards, worked out in OKLCH so that mixing two of them never turns muddy and "equally
 * light" really looks equally light. What covers most of the artwork leads; a small vivid detail (a red label
 * on a white cassette) is only an accent; artwork without colour gives a neutral card.
 */

export interface Lch {
  /** 0..1 */
  l: number
  c: number
  /** Degrees. */
  h: number
}

export interface CardScheme {
  main: Lch
  second: Lch
  /** Small glow in the corner. */
  accent: Lch
  neutral: boolean
}

const toLinear = (v: number): number => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
const toGamma = (v: number): number => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055)

export function rgbToLch({ r, g, b }: Rgb): Lch {
  const lr = toLinear(r / 255), lg = toLinear(g / 255), lb = toLinear(b / 255)
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb)
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb)
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb)
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
  return { l: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, c: Math.hypot(a, bb), h: ((Math.atan2(bb, a) * 180) / Math.PI + 360) % 360 }
}

function linearOf({ l, c, h }: Lch): [number, number, number] {
  const a = c * Math.cos((h * Math.PI) / 180), b = c * Math.sin((h * Math.PI) / 180)
  const L = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const M = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const S = (l - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [
    4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S,
    -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S,
    -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S
  ]
}

/** sRGB of a colour; one the screen cannot show loses chroma, never hue or lightness. */
export function lchToRgb(col: Lch): Rgb {
  const fits = (v: number[]): boolean => v.every((x) => x > -0.0005 && x < 1.0005)
  let lin = linearOf(col)
  if (!fits(lin)) {
    // The exact edge of the gamut: stepping towards it would show as bands in a gradient.
    let lo = 0
    let hi = col.c
    for (let i = 0; i < 14; i++) {
      const c = (lo + hi) / 2
      if (fits(linearOf({ ...col, c }))) lo = c
      else hi = c
    }
    lin = linearOf({ ...col, c: lo })
  }
  const [r, g, b] = lin.map((v) => Math.round(255 * toGamma(Math.min(1, Math.max(0, v))))) as [number, number, number]
  return { r, g, b }
}

/** Contrast every point of a card keeps with its white text (WCAG AA is 4.5). */
export const MIN_TEXT_CONTRAST = 4.7

/** The colour, darkened only as much as white text on it needs. */
export function legible(col: Lch): Rgb {
  const ok = (l: number): boolean => contrastRatio(1, relativeLuminance(lchToRgb({ ...col, l }))) >= MIN_TEXT_CONTRAST
  if (ok(col.l)) return lchToRgb(col)
  let lo = 0
  let hi = col.l
  for (let i = 0; i < 12; i++) {
    const l = (lo + hi) / 2
    if (ok(l)) lo = l
    else hi = l
  }
  return lchToRgb({ ...col, l: lo })
}

const hueGap = (a: number, b: number): number => Math.abs(((a - b + 540) % 360) - 180)

interface Cluster {
  hue: number
  chroma: number
  /** Share of the whole image. */
  share: number
}

function cluster(px: readonly Lch[], total: number, skip?: number): Cluster | null {
  const weight = new Array<number>(36).fill(0)
  for (const p of px) {
    if (skip !== undefined && hueGap(p.h, skip) < 50) continue
    weight[Math.floor(p.h / 10) % 36]! += Math.min(p.c, 0.16)
  }
  let best = -1
  let top = 0
  for (let i = 0; i < 36; i++) {
    const w = weight[(i + 35) % 36]! + weight[i]! + weight[(i + 1) % 36]!
    if (w > top) {
      top = w
      best = i
    }
  }
  if (best < 0) return null
  let a = 0, b = 0, c = 0, n = 0
  for (const p of px) {
    if (hueGap(p.h, best * 10 + 5) > 28) continue
    a += p.c * Math.cos((p.h * Math.PI) / 180)
    b += p.c * Math.sin((p.h * Math.PI) / 180)
    c += p.c
    n++
  }
  return n ? { hue: warm(((Math.atan2(b, a) * 180) / Math.PI + 360) % 360), chroma: c / n, share: n / total } : null
}

/** Yellow goes olive once it is dark enough for white text: lean it towards amber, which stays warm. */
const warm = (h: number): number => (h > 82 && h < 122 ? 82 - (h - 82) * 0.2 : h)

/** Below this share of the picture a colour does not lead a card. */
export const LEAD_SHARE = 0.14

function hashString(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return h >>> 0
}

const between = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))

/** Scheme from RGBA pixels of the cover; without them, one in Nocturne's night hues derived from the song. */
export function cardScheme(data: Uint8ClampedArray | number[] | null, seed: string): CardScheme {
  const all: Lch[] = []
  if (data) for (let i = 0; i + 3 < data.length; i += 4) if (data[i + 3]! >= 128) all.push(rgbToLch({ r: data[i]!, g: data[i + 1]!, b: data[i + 2]! }))
  if (all.length === 0) {
    const h = 255 + (hashString(seed) % 85)
    return { main: { l: 0.5, c: 0.15, h }, second: { l: 0.36, c: 0.13, h: h - 28 }, accent: { l: 0.56, c: 0.16, h: h + 24 }, neutral: false }
  }
  // Near-black and near-white pixels carry a hue nobody sees.
  const coloured = all.filter((p) => p.c > 0.035 && p.l > 0.16 && p.l < 0.97)
  const lead = cluster(coloured, all.length)
  const light = all.reduce((s, p) => s + p.l, 0) / all.length
  // Bright covers get a lighter card, dark ones a deeper one.
  const l = between(0.36 + 0.22 * light, 0.38, 0.54)
  if (!lead || lead.share < LEAD_SHARE) {
    // A cool, barely tinted grey; the vivid detail survives as the corner glow.
    const vivid = lead && lead.share > 0.01 && lead.chroma > 0.07 ? lead : null
    const grey = { c: 0.012, h: 265 }
    return {
      main: { l: l - 0.05, ...grey },
      second: { l: 0.25, ...grey },
      accent: vivid ? { l: 0.53, c: between(vivid.chroma * 1.15, 0.12, 0.19), h: vivid.hue } : { l: l + 0.04, ...grey },
      neutral: true
    }
  }
  const c = between(lead.chroma * 1.12, 0.06, 0.17)
  const other = cluster(coloured, all.length, lead.hue)
  const pair = other && other.share >= 0.1 ? other : null
  return {
    main: { l, c, h: lead.hue },
    second: pair ? { l: l - 0.07, c: between(pair.chroma, 0.06, 0.15), h: pair.hue } : { l: l - 0.15, c: c * 0.85, h: lead.hue - 12 },
    accent: { l: l + 0.05, c: c * 1.05, h: lead.hue + (pair ? 0 : 14) },
    neutral: false
  }
}

/** Mix by weights: hue from the a/b average, chroma from the chroma average, so far-apart hues do not go grey. */
export function mixLch(parts: readonly [Lch, number][]): Lch {
  let w = 0, l = 0, a = 0, b = 0, c = 0
  for (const [p, k] of parts) {
    w += k
    l += p.l * k
    c += p.c * k
    a += p.c * Math.cos((p.h * Math.PI) / 180) * k
    b += p.c * Math.sin((p.h * Math.PI) / 180) * k
  }
  if (w <= 0) return parts[0]![0]
  const straight = Math.hypot(a, b) / w
  return { l: l / w, c: straight + (c / w - straight) * 0.6, h: ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360 }
}

/** Colour of the card at (x, y), both 0..1: the lead on top, the second colour rising from below, a corner glow. */
export function cardColorAt(s: CardScheme, x: number, y: number): Rgb {
  const g = (cx: number, cy: number, r: number): number => Math.exp(-((x - cx) ** 2 + ((y - cy) * 1.25) ** 2) / (r * r))
  const deep: Lch = { l: Math.max(0.2, s.main.l - 0.2), c: s.main.c * 0.85, h: s.main.h }
  return legible(
    mixLch([
      [s.main, 0.3 + 1.1 * g(0.15, 0.1, 0.75)],
      [s.second, 1.15 * g(0.95, 0.85, 0.65)],
      [deep, 0.75 * g(0.05, 1.05, 0.6)],
      [s.accent, (s.neutral ? 1.9 : 0.8) * g(1.02, 0, s.neutral ? 0.42 : 0.45)]
    ])
  )
}

const hex = ({ r, g, b }: Rgb): string => '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')

/** The story behind the card: the card's own colours, clearly darker, so the card stands out from it. */
export function storyColorsOf(s: CardScheme): { top: string; bottom: string } {
  return {
    top: hex(lchToRgb({ l: 0.29, c: s.main.c * 0.7, h: s.main.h })),
    bottom: hex(lchToRgb({ l: 0.15, c: Math.min(s.main.c, s.second.c) * 0.45, h: s.neutral ? s.main.h : s.second.h }))
  }
}
