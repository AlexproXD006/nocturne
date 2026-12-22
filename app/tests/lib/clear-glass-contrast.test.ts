// @vitest-environment node
/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { CG_LOOK, gradedWall, islandAlpha, scrimFor } from '../../src/renderer/src/lib/clearGlass'

interface Rgb {
  r: number
  g: number
  b: number
}
/** WCAG 2.x relative luminance / contrast (same maths as renderer/lib/color.ts, repeated so this suite stays DOM-free). */
function relativeLuminance({ r, g, b }: Rgb): number {
  const lin = (v: number): number => {
    const c = v / 255
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}
function contrastRatio(a: number, b: number): number {
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}
const css = readFileSync('src/renderer/src/clear-glass.css', 'utf8')

/**
 * WCAG AA for Clear Glass: reads the colour tokens straight from clear-glass.css and checks text over the
 * worst-case wallpaper (anything from pure black to pure white under the scrim and the least opaque island).
 */

function block(selector: string): string {
  const i = css.indexOf(selector)
  if (i < 0) throw new Error(`selector not found: ${selector}`)
  const open = css.indexOf('{', i)
  return css.slice(open + 1, css.indexOf('}', open))
}
function token(b: string, name: string): string {
  const m = new RegExp(`${name}:\\s*([^;]+);`).exec(b)
  if (!m) throw new Error(`token not found: ${name}`)
  return m[1]!.replace(/\/\*.*?\*\//g, '').trim()
}
const nums = (s: string): number[] => (s.match(/[\d.]+/g) ?? []).map(Number)
function color(s: string): { rgb: Rgb; a: number } {
  if (s.startsWith('#')) {
    const h = s.slice(1)
    return { rgb: { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) }, a: 1 }
  }
  const n = nums(s)
  return { rgb: { r: n[0]!, g: n[1]!, b: n[2]! }, a: n[3] ?? 1 }
}
const over = (top: Rgb, a: number, bot: Rgb): Rgb => ({ r: top.r * a + bot.r * (1 - a), g: top.g * a + bot.g * (1 - a), b: top.b * a + bot.b * (1 - a) })
const lum = (c: Rgb): number => relativeLuminance(c)

const schemes = {
  dark: block(":root[data-theme='clear']:not([data-cg-scheme='light'])"),
  light: block(":root[data-theme='clear'][data-cg-scheme='light'] {")
}

for (const [name, b] of Object.entries(schemes) as ['light' | 'dark', string][]) {
  describe(`Clear Glass ${name}: WCAG AA over any wallpaper (RustyFiles-thin washes + adaptive veil)`, () => {
    const L = CG_LOOK[name]
    const fill = nums(token(b, '--cg-fill-rgb'))
    const popFill = nums(token(b, '--cg-pop-rgb'))
    const aMin = Number(token(b, '--cg-a-min'))
    const aMax = Number(token(b, '--cg-a-max'))
    const popMin = Number(token(b, '--cg-pop-a-min'))
    const popMax = Number(token(b, '--cg-pop-a-max'))
    const texts = {
      fg: color(token(b, '--color-fg')).rgb,
      muted: color(token(b, '--color-fg-muted')).rgb,
      subtle: color(token(b, '--color-fg-subtle')).rgb
    }
    it('CSS island tokens match lib CG_LOOK (the veil is computed from them)', () => {
      expect({ r: fill[0], g: fill[1], b: fill[2] }).toEqual(L.fill)
      expect(aMin).toBeCloseTo(L.aMin)
      expect(aMax).toBeCloseTo(L.aMax)
      expect(texts.subtle).toEqual(L.subtle)
      expect(Number(token(b, '--cg-wp-bright'))).toBeCloseTo(L.bright)
      const scrim = color(token(b, '--cg-scrim'))
      expect(scrim.rgb).toEqual(L.tint)
      expect(scrim.a).toBeCloseTo(L.tintA)
    })
    it('is thin like RustyFiles: islands at the default transparency are mostly see-through', () => {
      expect(islandAlpha(name, 0.6)).toBeLessThan(name === 'dark' ? 0.4 : 0.5)
      expect(scrimFor(0.03, name === 'dark' ? 'dark' : 'light', 0.6)).toBeLessThanOrEqual(name === 'dark' ? 0.1 : 0.7)
    })
    const walls: Rgb[] = Array.from({ length: 18 }, (_, i) => ({ r: i * 15, g: i * 15, b: i * 15 }))
    for (const t of [0, 0.25, 0.6, 1]) {
      for (const [surface, fillRgb, a0, a1] of [
        ['island', fill, aMax, aMin],
        ['popup', popFill, popMax, popMin]
      ] as const) {
        for (const [level, fg] of Object.entries(texts)) {
          it(`${level} text on a ${surface} at transparency ${t * 100}% is >= 4.5:1`, () => {
            const alpha = a0 - (a0 - a1) * t
            const worst = Math.min(
              ...walls.map((w) => {
                const veil = scrimFor(lum(w), name, t)
                const backdrop = over(L.tint, veil, gradedWall(w, name))
                const s = over({ r: fillRgb[0]!, g: fillRgb[1]!, b: fillRgb[2]! }, alpha, backdrop)
                return contrastRatio(lum(fg), lum(s))
              })
            )
            expect(worst).toBeGreaterThanOrEqual(4.5)
          })
        }
      }
    }
  })
}

describe('Clear Glass tokens', () => {
  it('uses hairline borders: white ~8-14 % in dark, black ~6-10 % in light', () => {
    const dark = color(token(schemes.dark, '--cg-line'))
    const light = color(token(schemes.light, '--cg-line'))
    expect(dark.rgb).toEqual({ r: 255, g: 255, b: 255 })
    expect(dark.a).toBeGreaterThanOrEqual(0.08)
    expect(dark.a).toBeLessThanOrEqual(0.14)
    expect(light.rgb).toEqual({ r: 0, g: 0, b: 0 })
    expect(light.a).toBeGreaterThanOrEqual(0.06)
    expect(light.a).toBeLessThanOrEqual(0.1)
  })
  it('islands use a 18px radius token and the opaque fallback removes blur', () => {
    expect(css).toMatch(/--cg-r:\s*18px/)
    expect(block(":root[data-theme='clear'][data-cg-solid='true'] {")).toMatch(/--cg-blur:\s*0px/)
  })
  it('keeps the fullscreen player on the dark tokens', () => {
    expect(css).toContain(":root[data-theme='clear'] .fs-open {")
    expect(css).toMatch(/:root\[data-theme='clear'\]:not\(\[data-cg-scheme='light'\]\),\s*\n:root\[data-theme='clear'\] \.fs-open/)
  })
})
