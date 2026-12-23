import { describe, expect, it } from 'vitest'
import { FALLBACK_ROWS, visibleRange } from '@/lib/virtual'

const at = (top: number, over: Partial<Parameters<typeof visibleRange>[0]> = {}): ReturnType<typeof visibleRange> =>
  visibleRange({ count: 1000, rowHeight: 56, top, viewport: 560, ...over })

describe('visibleRange', () => {
  it('at the top draws what is in view plus the overscan', () => {
    expect(at(0)).toEqual({ start: 0, end: 20, before: 0, after: 980 * 56 })
    // A header above the list: fewer rows fit.
    expect(at(280).end).toBe(15)
  })

  it('in the middle keeps overscan on both sides and spacers add up', () => {
    const r = at(-500 * 56)
    expect([r.start, r.end]).toEqual([490, 520])
    expect(r.before + r.after + (r.end - r.start) * 56).toBe(1000 * 56)
  })

  it('at the end stops at the last row', () => {
    expect(at(-(1000 * 56 - 560))).toMatchObject({ start: 980, end: 1000, after: 0 })
    expect(at(-10_000_000)).toMatchObject({ start: 989, end: 1000 })
  })

  it('a list still below the view draws its first rows, never none', () => {
    expect(at(5000)).toMatchObject({ start: 0, end: 11 })
  })

  it('draws short lists whole and nothing for an empty one', () => {
    expect(at(-2000, { count: 79 })).toEqual({ start: 0, end: 79, before: 0, after: 0 })
    expect(at(0, { count: 0 })).toEqual({ start: 0, end: 0, before: 0, after: 0 })
  })

  it('follows the size of the view', () => {
    expect(at(0, { viewport: 1120 }).end).toBe(30)
    expect(at(0, { viewport: 560, overscan: 2 }).end).toBe(12)
  })

  it('without measurements draws the first rows', () => {
    expect(at(0, { viewport: 0 })).toMatchObject({ start: 0, end: FALLBACK_ROWS })
  })
})
