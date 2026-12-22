import { describe, expect, it } from 'vitest'
import { STALL_WINDOW_MS, STEP_UP_AFTER_MS, abrStall, abrStart, abrTick, ceilingIndex, clipTime, needsRefresh, pickRendition, syncStep } from '@/lib/videoSync'

const R = [144, 240, 360, 480, 720, 1080].map((height, i) => ({ height, fps: 30, bitrateKbps: [80, 160, 350, 700, 1500, 2800][i]!, url: `u${height}` }))

describe('video quality', () => {
  it('covers the box in device pixels, never starting below 360p', () => {
    expect(pickRendition(R, { boxHeightPx: 300, dpr: 2 })?.height).toBe(720)
    expect(pickRendition(R, { boxHeightPx: 100 })?.height).toBe(360)
    expect(pickRendition(R, { boxHeightPx: 4000 })?.height).toBe(1080)
    expect(pickRendition([], { boxHeightPx: 300 })).toBeNull()
  })

  it('respects the link, data saver and the manual cap', () => {
    expect(pickRendition(R, { boxHeightPx: 1080, net: { downlinkMbps: 1.2 } })?.height).toBe(480)
    expect(pickRendition(R, { boxHeightPx: 1080, net: { downlinkMbps: 0.05 } })?.height).toBe(144)
    expect(pickRendition(R, { boxHeightPx: 1080, net: { saveData: true } })?.height).toBe(360)
    expect(pickRendition(R, { boxHeightPx: 1080, net: { downlinkMbps: 0.05 }, quality: 720 })?.height).toBe(720)
    expect(ceilingIndex(R, { boxHeightPx: 480 })).toBe(3)
  })

  it('steps down on repeated stalls only, and back up slower each time', () => {
    let s = abrStart(0)
    let r = abrStall(s, 4, 1000)
    expect(r.next).toBeNull()
    expect(abrStall(r.state, 4, 1000 + STALL_WINDOW_MS + 1).next).toBeNull()
    r = abrStall(r.state, 4, 5000)
    expect(r.next).toBe(3)
    expect(abrStall(abrStall(s, 0, 1).state, 0, 2).next).toBeNull()
    s = r.state
    expect(abrTick(s, 3, 4, 5000 + STEP_UP_AFTER_MS).next).toBeNull()
    expect(abrTick(s, 3, 4, 5000 + STEP_UP_AFTER_MS * 2).next).toBe(4)
    expect(abrTick(abrStart(0), 4, 4, 1e9).next).toBeNull()
  })
})

describe('video clock', () => {
  it('ignores tiny drift, nudges small drift and seeks on a jump', () => {
    expect(syncStep(10.02, 10)).toEqual({ seek: null, rate: 1 })
    expect(syncStep(10.2, 10).rate).toBeLessThan(1)
    expect(syncStep(9.8, 10).rate).toBeGreaterThan(1)
    expect(syncStep(40, 10)).toEqual({ seek: 10, rate: 1 })
  })

  it('renews links before they expire', () => {
    const now = Date.parse('2026-01-01T00:00:00Z')
    expect(needsRefresh('2026-01-01T06:00:00Z', now)).toBe(false)
    expect(needsRefresh('2026-01-01T00:04:00Z', now)).toBe(true)
    expect(needsRefresh('nope', now)).toBe(true)
  })
})

describe('clip position for a library song', () => {
  it('adds the offset of the part being played', () => {
    const sync: [number, number][] = [[0, 30], [96, 41.5]]
    expect(clipTime(sync, 0)).toBe(30)
    expect(clipTime(sync, 95.9)).toBeCloseTo(125.9)
    expect(clipTime(sync, 100)).toBe(141.5)
    expect(clipTime([[0, -2.6]], 1)).toBeCloseTo(-1.6) // the song starts before the clip
    expect(clipTime(undefined, 7)).toBe(7)
  })
})
