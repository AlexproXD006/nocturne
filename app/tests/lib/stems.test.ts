import { describe, expect, it } from 'vitest'
import {
  cloneMixer,
  djBadges,
  effectiveGains,
  formatBpm,
  formatSize,
  mixerReady,
  pollDelayMs,
  stemDownloadUrl,
  zipDownloadUrl
} from '@/lib/stems'
import type { StemFile, StemsInfo } from '@/api/types'

const file = (name: StemFile['name']): StemFile => ({ name, url: `http://s/v1/media/stems/t/m/${name}?sig=a&exp=1`, size: 1_500_000, format: 'flac' })
const ready = (): StemsInfo => ({
  status: 'ready',
  progress: 100,
  model: 'htdemucs_ft',
  createdAt: 'x',
  stems: (['vocals', 'drums', 'bass', 'other', 'instrumental'] as const).map(file),
  zipUrl: 'http://s/v1/media/stems-zip/t/m?sig=a&exp=1'
})

describe('effectiveGains', () => {
  it('passes faders through when nothing is muted or soloed', () => {
    const m = cloneMixer()
    m.drums.gain = 0.4
    expect(effectiveGains(m)).toEqual({ vocals: 1, drums: 0.4, bass: 1, other: 1 })
  })
  it('mute silences a stem', () => {
    const m = cloneMixer()
    m.vocals.mute = true
    expect(effectiveGains(m).vocals).toBe(0)
    expect(effectiveGains(m).drums).toBe(1)
  })
  it('solo plays only the soloed stems, keeping their faders', () => {
    const m = cloneMixer()
    m.bass.solo = true
    m.other.solo = true
    m.other.gain = 0.5
    expect(effectiveGains(m)).toEqual({ vocals: 0, drums: 0, bass: 1, other: 0.5 })
  })
  it('mute wins over solo and gains are clamped', () => {
    const m = cloneMixer()
    m.vocals.solo = true
    m.vocals.mute = true
    m.drums.gain = 7
    expect(effectiveGains(m)).toEqual({ vocals: 0, drums: 0, bass: 0, other: 0 })
    const n = cloneMixer()
    n.drums.gain = 7
    n.bass.gain = Number.NaN
    expect(effectiveGains(n)).toMatchObject({ drums: 1, bass: 0 })
  })
})

describe('urls and formatting', () => {
  it('adds dl and format to a stem url', () => {
    expect(stemDownloadUrl(file('vocals'), 'flac')).toBe('http://s/v1/media/stems/t/m/vocals?sig=a&exp=1&dl=1')
    expect(stemDownloadUrl(file('vocals'), 'mp3')).toContain('&dl=1&format=mp3')
  })
  it('builds the zip url with the chosen format', () => {
    expect(zipDownloadUrl(ready(), 'wav')).toBe('http://s/v1/media/stems-zip/t/m?sig=a&exp=1&format=wav')
    expect(zipDownloadUrl({ ...ready(), zipUrl: undefined }, 'wav')).toBeNull()
  })
  it('mixerReady needs all four stems', () => {
    expect(mixerReady(ready())).toBe(true)
    expect(mixerReady({ ...ready(), stems: ready().stems.slice(1) })).toBe(false)
    expect(mixerReady({ ...ready(), status: 'running' })).toBe(false)
    expect(mixerReady(undefined)).toBe(false)
  })
  it('formats bpm, key badges and sizes', () => {
    expect(formatBpm(128)).toBe('128')
    expect(formatBpm(127.52)).toBe('127.5')
    expect(formatBpm(0)).toBeNull()
    expect(formatBpm(null)).toBeNull()
    expect(djBadges({ bpm: 117.5, key: 'G major', camelot: '9B' })).toEqual({ bpm: '117.5', key: 'G major', camelot: '9B' })
    expect(djBadges(null)).toEqual({ bpm: null, key: null, camelot: null })
    expect(formatSize(16_590_312)).toBe('15.8 MB')
    expect(formatSize(0)).toBe('')
  })
  it('polls faster at first', () => {
    expect(pollDelayMs(0)).toBeLessThan(pollDelayMs(20))
    expect(pollDelayMs(20)).toBeLessThan(pollDelayMs(100))
  })
})
