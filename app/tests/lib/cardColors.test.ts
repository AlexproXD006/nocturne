import { describe, expect, it } from 'vitest'
import { cardColorAt, cardScheme, lchToRgb, MIN_TEXT_CONTRAST, mixLch, rgbToLch, storyColorsOf } from '@/lib/cardColors'
import { contrastRatio, relativeLuminance, type Rgb } from '@/lib/color'

type Part = [Rgb, number]
const rgb = (r: number, g: number, b: number): Rgb => ({ r, g, b })
function picture(...parts: Part[]): number[] {
  const out: number[] = []
  for (const [c, n] of parts) for (let i = 0; i < n; i++) out.push(c.r, c.g, c.b, 255)
  return out
}
const WHITE = rgb(245, 245, 245), BLACK = rgb(12, 12, 12), SILVER = rgb(170, 172, 175), RED = rgb(200, 45, 35), BLUE = rgb(30, 80, 200), YELLOW = rgb(250, 225, 40), GREEN = rgb(40, 170, 80)
const gap = (a: number, b: number): number => Math.abs(((a - b + 540) % 360) - 180)
const COVERS: Record<string, number[]> = {
  cassette: picture([WHITE, 900], [SILVER, 700], [BLACK, 600], [RED, 104]),
  blackAndWhite: picture([WHITE, 500], [BLACK, 500]),
  dark: picture([BLACK, 900], [rgb(40, 20, 60), 100]),
  yellow: picture([YELLOW, 1000]),
  white: picture([WHITE, 1000]),
  many: picture([RED, 250], [BLUE, 250], [YELLOW, 250], [GREEN, 250])
}

describe('card colours', () => {
  it('round-trips sRGB through OKLCH', () => {
    for (const c of [RED, BLUE, YELLOW, SILVER, BLACK]) {
      const b = lchToRgb(rgbToLch(c))
      for (const k of ['r', 'g', 'b'] as const) expect(Math.abs(b[k] - c[k])).toBeLessThanOrEqual(1)
    }
  })

  it('a small vivid detail does not colour the card: a white cassette with a red label stays neutral', () => {
    const s = cardScheme(COVERS.cassette!, 'x')
    expect(s.neutral).toBe(true)
    expect(s.main.c).toBeLessThan(0.02)
    expect(gap(s.accent.h, rgbToLch(RED).h)).toBeLessThan(12)
    const mid = cardColorAt(s, 0.3, 0.5)
    expect(Math.max(mid.r, mid.g, mid.b) - Math.min(mid.r, mid.g, mid.b)).toBeLessThan(22)
  })

  it('the colour that covers most of the picture leads', () => {
    const s = cardScheme(picture([BLUE, 700], [RED, 150], [WHITE, 150]), 'x')
    expect(s.neutral).toBe(false)
    expect(gap(s.main.h, rgbToLch(BLUE).h)).toBeLessThan(12)
  })

  it('white text keeps its contrast at every point, whatever the cover', () => {
    for (const [name, data] of [...Object.entries(COVERS), ['none', null] as const]) {
      const s = cardScheme(data, 'Song|Artist')
      for (let y = 0; y <= 1; y += 0.1)
        for (let x = 0; x <= 1; x += 0.1) expect(contrastRatio(1, relativeLuminance(cardColorAt(s, x, y))), `${name} ${x},${y}`).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST)
    }
  })

  it('mixing opposite hues does not turn grey', () => {
    const m = mixLch([[{ l: 0.5, c: 0.15, h: 30 }, 1], [{ l: 0.5, c: 0.15, h: 200 }, 1]])
    expect(m.c).toBeGreaterThan(0.08)
  })

  it('the story takes the colours of the card, darker', () => {
    const s = cardScheme(picture([BLUE, 1000]), 'x')
    const parse = (h: string): Rgb => rgb(parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16))
    const top = parse(storyColorsOf(s).top)
    expect(gap(rgbToLch(top).h, s.main.h)).toBeLessThan(12)
    expect(relativeLuminance(top)).toBeLessThan(relativeLuminance(cardColorAt(s, 0.2, 0.2)) * 0.6)
  })

  it('without a cover the colours depend only on the song', () => {
    expect(cardScheme(null, 'a|b')).toEqual(cardScheme([], 'a|b'))
    expect(cardScheme(null, 'a|b')).not.toEqual(cardScheme(null, 'c|d'))
  })
})
