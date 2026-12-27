/**
 * Glass27: what the glass looks like and the physics behind it. Pure, so that it can be tested.
 *
 * The look, its numbers and the optical model come from RustyFiles (MIT, © 2026 Özer Güzel), whose glass follows
 * tomacco/amazing-glass (MIT, © 2026 Ivan Tomac). Written for WebGL and the DOM from those formulas; see THIRD-PARTY.md.
 */
import { contrastRatio, relativeLuminance, type Rgb } from '../color'

/** Refraction index of the glass. */
export const IOR = 1.5
/** Thickness of a pane, as a share of the width of its rim. */
export const DEPTH = 1.6
/** The rim is this share of the short side wide, and never wider than RIM_MAX. */
const RIM_SHARE = 0.421
const RIM_MAX = 44

export type Scheme = 'light' | 'dark'
type Rgba = readonly [number, number, number, number]

export interface GlassLook {
  /** Deviation of the blur of the backdrop, px. */
  frost: number
  /** Share of the frost left at the very edge, where the bending is seen. */
  edgeFrost: number
  saturate: number
  brightness: number
  contrast: number
  tint: Rgba
  rimLight: number
  rimWidth: number
  innerLine: number
  /** Where the light comes from, degrees; y points down, so this is the top left. */
  light: number
  /** What the surfaces are washed with, and how much at least. */
  wash: Rgb
  washMin: number
  /** The dimmest text there is on a pane. */
  subtle: Rgb
}

const BOTH = { frost: 10.351, edgeFrost: 0.12, saturate: 2.252, rimLight: 0.25, rimWidth: 0.3, innerLine: 0.03, light: -135 }
export const GLASS: Record<Scheme, GlassLook> = {
  dark: {
    ...BOTH,
    brightness: 0.8,
    contrast: 1,
    tint: [20 / 255, 20 / 255, 24 / 255, 0.1],
    wash: { r: 20, g: 20, b: 20 },
    washMin: 0.22,
    subtle: { r: 0xa5, g: 0xa5, b: 0xb6 }
  },
  light: {
    ...BOTH,
    brightness: 1,
    contrast: 0.9,
    tint: [1, 1, 1, 0.7],
    wash: { r: 255, g: 255, b: 255 },
    washMin: 0.35,
    subtle: { r: 0x52, g: 0x52, b: 0x60 }
  }
}

/** The clear piece of glass on what is selected. */
export const LENS = { frost: 4, rimMax: 10, rimShare: 0.45, depth: 0.9, zoom: 1.04, brightness: 1.08, highlight: 0.6, darkLine: 0.2, shadow: 0.22, shadowDown: 1.5, shadowBlur: 8 }
export const lensTint = (scheme: Scheme): number => (scheme === 'dark' ? 0.1 : 0.82)

/** Height of the glass from its edge (t = 0, vertical) to where it is flat (t = 1): a squircle. */
export function heightProfile(t: number): number {
  return Math.pow(Math.max(0, 1 - Math.pow(1 - t, 4)), 0.25)
}

/** How far inwards the backdrop is read at depth `t` of a rim `rim` px wide in a pane `thickness` px thick (Snell's law). */
export function rimShift(t: number, rim: number, thickness: number): number {
  if (t >= 1) return 0
  const a = Math.max(t, 0.001)
  const b = Math.min(a + 0.001, 1)
  const slope = (((heightProfile(b) - heightProfile(a)) / 0.001) * thickness) / rim
  const incidence = Math.atan(slope)
  const refraction = Math.asin(Math.sin(incidence) / IOR)
  return thickness * Math.tan(incidence - refraction)
}

/** Width of the rim of a pane. */
export function rimWidth(w: number, h: number): number {
  return Math.max(4, Math.min(RIM_MAX, Math.min(w, h) * RIM_SHARE))
}

/** sRGB grey of a relative luminance. */
function grey(lum: number): number {
  const l = Math.min(1, Math.max(0, lum))
  return 255 * (l <= 0.0031308 ? l * 12.92 : 1.055 * Math.pow(l, 1 / 2.4) - 0.055)
}

/** What a backdrop of this luminance is behind the text, once graded, tinted and washed. */
export function paneGrey(lum: number, scheme: Scheme, wash: number): number {
  const L = GLASS[scheme]
  const graded = Math.min(255, grey(lum) * L.brightness * L.contrast + 127.5 * (1 - L.contrast))
  const tinted = graded * (1 - L.tint[3]) + 255 * L.tint[0] * L.tint[3]
  return tinted * (1 - wash) + L.wash.r * wash
}

/** Transparency (0..1) at which the washes are the original ones; below it they grow, above it they thin out. */
const T_ORIGINAL = 0.6

/**
 * How much of the wash the panes get. The original's when the dimmest text can be read on it (4.5:1) and as much
 * more as a backdrop of this luminance needs when it cannot.
 */
export function washFor(lum: number, scheme: Scheme, transparency: number, target = 4.6): number {
  const L = GLASS[scheme]
  const t = Math.min(1, Math.max(0, transparency))
  const least = t < T_ORIGINAL ? L.washMin + (0.8 - L.washMin) * (1 - t / T_ORIGINAL) : L.washMin * (1 - 0.45 * ((t - T_ORIGINAL) / (1 - T_ORIGINAL)))
  const text = relativeLuminance(L.subtle)
  for (let a = least; a < 1; a += 0.01) {
    const v = paneGrey(lum, scheme, a)
    if (contrastRatio(text, relativeLuminance({ r: v, g: v, b: v })) >= target) return Math.round(a * 1000) / 1000
  }
  return 1
}

/* ---- The lens that slides to what is selected ---------------------------------- */

export interface Box {
  x: number
  y: number
  w: number
  h: number
}
const FADE_S = 0.12
const GROW_FROM = 0.92
/** The edge in front moves faster than the one behind, so the lens stretches on its way. */
const LEAD = 22
const TRAIL = 15
const DAMPING = 0.82
const smooth = (x: number): number => x * x * (3 - 2 * x)

/** One edge on its spring, solved exactly, so that a slow frame does not make it jump. */
class Spring {
  speed = 0
  omega = LEAD
  constructor(
    public at: number,
    public to = at
  ) {}
  get rested(): boolean {
    return Math.abs(this.at - this.to) < 0.25 && Math.abs(this.speed) < 1
  }
  step(dt: number): void {
    const w = this.omega
    const wd = w * Math.sqrt(1 - DAMPING * DAMPING)
    const away = this.at - this.to
    const decay = Math.exp(-DAMPING * w * dt)
    const b = (this.speed + DAMPING * w * away) / wd
    const s = Math.sin(wd * dt)
    const c = Math.cos(wd * dt)
    this.at = this.to + decay * (away * c + b * s)
    this.speed = decay * (this.speed * c - ((w * w * away + DAMPING * w * this.speed) / wd) * s)
  }
}
const edges = (b: Box): [number, number, number, number] => [b.x, b.y, b.x + b.w, b.y + b.h]

/**
 * Where the lens is. Another key slides it with a spring; the same key follows at once (a scroll, a resize);
 * nothing selected fades it out where it is.
 */
export class LensMotion {
  private key: string | null = null
  private sides: Spring[] = []
  private fade = 0
  private fadeTo = 0
  private grow = 0

  set(key: string | null, box: Box | null, animate: boolean): void {
    if (!key || !box || box.w <= 0 || box.h <= 0) {
      this.fadeTo = 0
      if (!animate) this.fade = 0
      return
    }
    const to = edges(box)
    const fresh = this.fade === 0
    if (fresh) this.grow = animate ? 0 : 1
    if (fresh || !animate || (key === this.key && this.settled)) {
      this.sides = to.map((v) => new Spring(v))
    } else {
      this.sides.forEach((s, i) => {
        // What is ahead in the direction of the slide leads; the opposite edge comes behind.
        const way = to[i % 2]! + to[(i % 2) + 2]! - (this.sides[i % 2]!.at + this.sides[(i % 2) + 2]!.at)
        if (key !== this.key) s.omega = (i < 2 ? way < 0 : way > 0) ? LEAD : TRAIL
      })
      this.sides.forEach((s, i) => (s.to = to[i]!))
    }
    this.key = key
    this.fadeTo = 1
    if (!animate) this.fade = 1
  }

  private get settled(): boolean {
    return this.sides.every((s) => s.rested)
  }

  get moving(): boolean {
    return this.fade !== this.fadeTo || (this.fade > 0 && (this.grow < 1 || !this.settled))
  }

  step(dt: number): void {
    const d = Math.min(0.05, Math.max(0, dt))
    this.fade = this.fadeTo > this.fade ? Math.min(1, this.fade + d / FADE_S) : Math.max(0, this.fade - d / FADE_S)
    this.grow = Math.min(1, this.grow + d / FADE_S)
    for (const s of this.sides) s.step(d)
    if (this.settled) for (const s of this.sides) [s.at, s.speed] = [s.to, 0]
  }

  /** What to draw: the box and how opaque it is. */
  get now(): { box: Box; opacity: number } {
    const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = this.sides.map((s) => s.at)
    const k = GROW_FROM + (1 - GROW_FROM) * smooth(this.grow)
    const [w, h] = [x1 - x0, y1 - y0]
    return { box: { x: x0 + (w * (1 - k)) / 2, y: y0 + (h * (1 - k)) / 2, w: w * k, h: h * k }, opacity: smooth(this.fade) }
  }
}
