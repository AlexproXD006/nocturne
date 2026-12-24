import { describe, expect, it } from 'vitest'
import type { TrackSound } from '@/api/types'
import { beatError, keySteps, planMix, tempoRatio } from '@/player/automix'

/** 200 s at 96 BPM (0.625 s a beat), ending on its own over the last `ending` seconds. */
const song = (over: Partial<TrackSound> = {}, ending = 12): TrackSound => ({
  gain: -5, start: 500, end: 200_000, outro: 200_000 - ending * 1000, bpm: 96, beatIn: 750, beatOut: 199_500, key: '8A', ...over
})

describe('keySteps', () => {
  it.each([['8A', '8A', 0], ['8A', '9A', 1], ['12A', '1A', 1], ['8A', '8B', 1], ['8A', '9B', 2], ['1A', '7A', 6]])('%s to %s is %i', (a, b, n) => {
    expect(keySteps(a, b)).toBe(n)
  })
})

describe('tempoRatio', () => {
  it('takes half and double time as the same beat', () => {
    expect(tempoRatio(96, 96)).toBe(1)
    expect(tempoRatio(96, 192)).toBe(1)
    expect(tempoRatio(180, 90)).toBe(1)
    expect(tempoRatio(100, 96)).toBeCloseTo(1.0417, 3)
  })
})

describe('planMix', () => {
  it('beats together over a whole number of beats, from beat to beat', () => {
    const p = planMix(song(), song({ bpm: 100, key: '9A' }))!
    expect(p.seconds).toBeCloseTo(16 * 0.625)
    expect(p.at + p.seconds).toBeCloseTo(199.5)
    expect(p.startAt).toBe(0.75)
    expect(p.rate).toBeCloseTo(0.96)
    expect(p.beat).toBe(0.625)
  })

  it('is shorter over an ending that does not fade, or out of tune', () => {
    expect(planMix(song({}, 5), song())!.seconds).toBeCloseTo(5)
    expect(planMix(song({}, 0), song())!.seconds).toBeCloseTo(5) // 4 beats would be under three seconds
    expect(planMix(song(), song({ key: '2B' }))!.seconds).toBeCloseTo(5)
  })

  it.each([
    ['tempos too far apart', song({ bpm: 120 })],
    ['an uncertain tempo', song({ bpm: undefined, beatIn: undefined, beatOut: undefined })]
  ])('crosses quickly, without silences, with %s', (_n, next) => {
    expect(planMix(song({ end: 195_000, outro: 190_000 }), next)).toEqual({ at: 192.5, startAt: 0.5, seconds: 2.5, rate: 1, beat: 0 })
  })

  it('knows when it cannot tell', () => {
    expect(planMix(undefined, song())).toBeNull()
    expect(planMix(song(), undefined)).toBeNull()
    expect(planMix(song({ end: 20_000, outro: 18_000 }), song())).toBeNull()
  })
})

describe('beatError', () => {
  const plan = { at: 189.5, startAt: 0.75, seconds: 10, rate: 0.96, beat: 0.625 }
  it('is zero when both advance together, also some beats apart', () => {
    expect(beatError(plan, 2, 0.75 + 1.92)).toBeCloseTo(0)
    expect(beatError(plan, 2, 0.75 + 1.92 - 0.6)).toBeCloseTo(0)
  })
  it('says what to gain when it started late, by the nearest way', () => {
    expect(beatError(plan, 2, 0.75 + 1.92 - 0.08)).toBeCloseTo(0.08)
    expect(beatError(plan, 2, 0.75 + 1.92 + 0.08)).toBeCloseTo(-0.08)
    expect(beatError(plan, 2, 0.75 + 1.92 - 0.5)).toBeCloseTo(-0.1)
  })
})
