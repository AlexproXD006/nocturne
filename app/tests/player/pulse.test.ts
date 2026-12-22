import { afterEach, describe, expect, it } from 'vitest'
import { bassAt, beatEnvelope, beatIndex, decodePulse, pulseReader, readPulse, setPulseMap } from '@/player/pulse'

const wire = { bpm: 120, beats: [500, 1000, 1500, 2000], hz: 2, bass: btoa(String.fromCharCode(0, 255, 0, 255, 0)) }
const map = decodePulse('t1', wire)!
const engine = (level: number | null) => ({
  reactive: level !== null,
  frequencyBinCount: 256,
  sampleRate: 44100,
  getFrequencyData: (out: Uint8Array<ArrayBuffer>) => (out.fill(level ?? 0), level !== null)
})

describe('pulse map', () => {
  afterEach(() => setPulseMap(null))

  it('decodes the wire format and rejects junk', () => {
    expect([...map.beats]).toEqual([0.5, 1, 1.5, 2])
    expect(bassAt(map, 0.5)).toBe(1)
    expect(bassAt(map, 0.25)).toBeCloseTo(0.5)
    expect(bassAt(map, 99)).toBe(0)
    expect(decodePulse('x', { ...wire, bass: '%%%' })).toBeNull()
    expect(decodePulse('x', { bpm: null, beats: [], hz: 25, bass: '' })).toBeNull()
  })

  it('peaks on the beat and falls to zero before the next one', () => {
    expect(beatIndex(map, 0.4)).toBe(-1)
    expect(beatIndex(map, 1)).toBe(1)
    expect(beatEnvelope(map, 0.4)).toBe(0)
    const on = beatEnvelope(map, 1)
    expect(on).toBeGreaterThan(0.4)
    expect(beatEnvelope(map, 1.1)).toBeLessThan(on)
    expect(beatEnvelope(map, 1.49)).toBeLessThan(0.02)
    expect(beatEnvelope(map, 60)).toBe(0)
  })

  it('follows the song position, so a seek lands on the right beat at once', () => {
    setPulseMap(map)
    const r = pulseReader()
    const at = (position: number, playing = true) => readPulse(r, 0.016, { engine: null, position, playing })
    expect(at(1).beat!).toBeGreaterThan(at(1.4).beat!)
    expect(at(0.5).bass).toBeGreaterThan(at(0.1).bass)
    expect(at(1, false).beat).toBe(0)
  })

  it('falls back to the analyser, then to a synthetic pulse', () => {
    const r = pulseReader()
    const live = readPulse(r, 0.016, { engine: engine(255), position: 0, playing: true })
    expect(live).toMatchObject({ live: true, beat: null, bass: 1 })
    expect(r.freq.length).toBe(256)
    const fake = readPulse(r, 0.016, { engine: engine(null), position: 0, playing: true })
    expect(fake.live).toBe(false)
    expect(fake.bass).toBeGreaterThan(0)
  })
})
