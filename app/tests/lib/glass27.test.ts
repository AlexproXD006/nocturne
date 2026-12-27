import { describe, expect, it } from 'vitest'
import { contrastRatio, relativeLuminance } from '@/lib/color'
import { DEPTH, GLASS, LensMotion, paneGrey, rimShift, rimWidth, washFor, type Scheme } from '@/lib/glass27/look'
import { REACH, displacementMap, lensFilter } from '@/lib/glass27/liveLens'

describe('the rim', () => {
  it('bends most at the edge, less and less inwards, and nothing past it', () => {
    const rim = 28
    const shifts = [0.02, 0.2, 0.5, 0.8, 0.98].map((t) => Math.abs(rimShift(t, rim, rim * DEPTH)))
    for (let i = 1; i < shifts.length; i++) expect(shifts[i]!).toBeLessThan(shifts[i - 1]!)
    expect(Math.abs(rimShift(1, rim, rim * DEPTH))).toBeLessThan(0.01)
  })

  it('is never wider than half of a small box', () => {
    expect(rimWidth(40, 20)).toBeLessThanOrEqual(10)
    expect(rimWidth(1200, 800)).toBeGreaterThan(rimWidth(40, 20))
  })
})

describe('the wash keeps text readable on any backdrop', () => {
  for (const scheme of ['dark', 'light'] as Scheme[]) {
    for (const transparency of [0, 0.6, 1]) {
      it(`${scheme}, transparency ${transparency}`, () => {
        const text = relativeLuminance(GLASS[scheme].subtle)
        for (let lum = 0; lum <= 1.0001; lum += 0.05) {
          const v = paneGrey(lum, scheme, washFor(lum, scheme, transparency))
          expect(contrastRatio(text, relativeLuminance({ r: v, g: v, b: v }))).toBeGreaterThanOrEqual(4.5)
        }
      })
    }
  }

  it('is thinner the more transparency is asked for', () => {
    expect(washFor(0.05, 'dark', 1)).toBeLessThan(washFor(0.05, 'dark', 0.6))
    expect(washFor(0.05, 'dark', 0.6)).toBeLessThan(washFor(0.05, 'dark', 0))
  })
})

describe('the lens', () => {
  const at = (y: number): { x: number; y: number; w: number; h: number } => ({ x: 16, y, w: 220, h: 44 })
  const settle = (lens: LensMotion): number => {
    let frames = 0
    while (lens.moving && frames < 600) {
      lens.step(1 / 60)
      frames++
    }
    return frames
  }

  it('slides to what is selected, stretched on the way, and rests exactly there', () => {
    const lens = new LensMotion()
    lens.set('a', at(72), true)
    settle(lens)
    expect(lens.now).toEqual({ box: at(72), opacity: 1 })
    lens.set('b', at(204), true)
    for (let i = 0; i < 4; i++) lens.step(1 / 60)
    expect(lens.now.box.y).toBeGreaterThan(72)
    expect(lens.now.box.h).toBeGreaterThan(44)
    expect(settle(lens)).toBeLessThan(90)
    expect(lens.now.box).toEqual(at(204))
  })

  it('follows a scroll at once and does not stay moving', () => {
    const lens = new LensMotion()
    lens.set('a', at(72), true)
    settle(lens)
    lens.set('a', at(40), true)
    expect(lens.now.box.y).toBe(40)
    expect(lens.moving).toBe(false)
  })

  it('without animation is there from the first moment, and goes the same way', () => {
    const lens = new LensMotion()
    lens.set('a', at(72), false)
    expect(lens.now).toEqual({ box: at(72), opacity: 1 })
    expect(lens.moving).toBe(false)
    lens.set(null, null, false)
    expect(lens.now.opacity).toBe(0)
    expect(lens.moving).toBe(false)
  })

  it('a long pause between frames does not throw it off', () => {
    const lens = new LensMotion()
    lens.set('a', at(72), false)
    lens.set('b', at(204), true)
    for (let i = 0; i < 40; i++) lens.step(5)
    expect(lens.now.box).toEqual(at(204))
  })
})

describe('the live glass of menus and dialogs', () => {
  it('leaves the middle where it is and pulls each side its own way', () => {
    const { width, height, data } = displacementMap(300, 200, 16)
    expect([width, height]).toEqual([150, 100])
    const px = (x: number, y: number): number[] => [...data.slice((y * width + x) * 4, (y * width + x) * 4 + 4)]
    expect(px(75, 50)).toEqual([128, 128, 255, 255])
    const [left, right, top, bottom] = [px(0, 50), px(149, 50), px(75, 0), px(75, 99)]
    expect(Math.sign(left[0]! - 128)).toBe(-Math.sign(right[0]! - 128))
    expect(left[0]).not.toBe(128)
    expect(left[1]).toBe(128)
    expect(Math.sign(top[1]! - 128)).toBe(-Math.sign(bottom[1]! - 128))
    expect(left[2]!).toBeLessThan(80) // hardly any frost at the rim
  })

  it('never needs a longer shift than the map can say', () => {
    for (const [w, h] of [[2560, 1440], [448, 356], [60, 40]] as const) {
      const rim = rimWidth(w, h)
      expect(Math.abs(rimShift(0.001, rim, rim * DEPTH))).toBeLessThanOrEqual(REACH)
    }
  })

  it('is a filter of the size of the box', () => {
    const f = lensFilter('x', 'data:image/png;base64,AA==', 300, 200)
    expect(f).toContain('id="x" x="0" y="0" width="300" height="200"')
    expect(new DOMParser().parseFromString(`<svg xmlns="http://www.w3.org/2000/svg">${f}</svg>`, 'image/svg+xml').querySelector('parsererror')).toBeNull()
  })
})
