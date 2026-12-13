import { describe, expect, it } from 'vitest'
import { parseLrc } from '@/lyrics/lrc'
import {
  TAP_LAG_MS,
  finalize,
  formatStamp,
  formatTenths,
  isDone,
  lineAt,
  linesFromLrc,
  linesFromText,
  newTapState,
  nudgeLine,
  parseClock,
  setLineTime,
  skip,
  stampedCount,
  tap,
  toLrc,
  undo,
  withOffset
} from '@/lyrics/tapSync'

const state = (...t: string[]) => newTapState(t)

describe('tap-to-sync stamping', () => {
  it('stamps the current line at the position minus the reaction lag and advances', () => {
    let s = state('a', 'b')
    s = tap(s, 5000)
    expect(s.cursor).toBe(1)
    expect(s.lines[0]!.time).toBe(5000 - TAP_LAG_MS)
    s = tap(s, 9000)
    expect(isDone(s)).toBe(true)
    expect(tap(s, 12000)).toBe(s)
  })

  it('never stamps before 0 or before the previous stamp', () => {
    let s = tap(state('a', 'b'), 50)
    expect(s.lines[0]!.time).toBe(0)
    s = tap(tap(state('a', 'b'), 4000), 3900)
    expect(s.lines[1]!.time).toBe(4000 - TAP_LAG_MS)
  })

  it('undo clears the last stamp and asks to seek 3 s before it', () => {
    let s = tap(tap(state('a', 'b', 'c'), 10_000), 20_000)
    const r = undo(s, 22_000)
    expect(r.state.cursor).toBe(1)
    expect(r.state.lines[1]!.time).toBeNull()
    expect(r.seekMs).toBe(20_000 - TAP_LAG_MS - 3000)
    expect(undo(state('a'), 0)).toEqual({ state: state('a'), seekMs: null })
    s = r.state
    expect(s.lines[0]!.time).toBe(10_000 - TAP_LAG_MS)
  })

  it('undoing a skipped line seeks relative to the playback position', () => {
    const s = skip(state('a', 'b'))
    expect(undo(s, 30_000).seekMs).toBe(27_000)
  })

  it('skip consumes a line without a stamp; finalize estimates it between its neighbours', () => {
    let s = state('a', 'b', 'c', 'd')
    s = tap(s, 1150) // 1000
    s = skip(s)
    s = skip(s)
    s = tap(s, 7150) // 7000
    expect(stampedCount(s)).toBe(2)
    const out = finalize(s.lines, 60_000)
    expect(out.map((l) => l.time)).toEqual([1000, 3000, 5000, 7000])
    expect(out[1]!.estimated).toBe(true)
    expect(out[0]!.estimated).toBeUndefined()
  })

  it('finalize spaces trailing unstamped lines after the last stamp and caps them at the duration', () => {
    const s = tap(state('a', 'b', 'c'), 10_150)
    expect(finalize(s.lines, 60_000).map((l) => l.time)).toEqual([10_000, 13_000, 16_000])
    expect(finalize(s.lines, 14_000).map((l) => l.time)).toEqual([10_000, 13_000, 14_000])
  })

  it('finalize puts leading skipped lines between 0 and the first stamp and keeps order', () => {
    const lines = finalize([{ text: 'a', time: null }, { text: 'b', time: 4000 }, { text: 'c', time: 3000 }])
    expect(lines.map((l) => l.time)).toEqual([2000, 4000, 4000])
  })
})

describe('fine-tune math', () => {
  const base = [
    { text: 'a', time: 1000 },
    { text: 'b', time: 2000 },
    { text: 'c', time: 2100 }
  ]
  it('moves a line by ±0.1 s but never past its neighbours', () => {
    expect(nudgeLine(base, 1, 100)[1]!.time).toBe(2100)
    expect(nudgeLine(base, 1, 500)[1]!.time).toBe(2100)
    expect(nudgeLine(base, 1, -2000)[1]!.time).toBe(1000)
    expect(nudgeLine(base, 0, -2000)[0]!.time).toBe(1000 - 1000)
    expect(nudgeLine(base, 2, 100)[2]!.time).toBe(2200)
  })
  it('keeps the same array when nothing changes and never mutates', () => {
    expect(setLineTime(base, 1, 2000)).toBe(base)
    const out = nudgeLine(base, 1, -100)
    expect(base[1]!.time).toBe(2000)
    expect(out).not.toBe(base)
  })
  it('applies a global offset, clamped at 0', () => {
    expect(withOffset(base, -1500).map((l) => l.time)).toEqual([0, 500, 600])
    expect(withOffset(base, 250).map((l) => l.time)).toEqual([1250, 2250, 2350])
  })
  it('finds the active line by time', () => {
    expect(lineAt(base, 500)).toBe(-1)
    expect(lineAt(base, 1000)).toBe(0)
    expect(lineAt(base, 2050)).toBe(1)
    expect(lineAt(base, 9999)).toBe(2)
  })
})

describe('LRC output and parsing helpers', () => {
  it('writes [mm:ss.xx] lines that parse back to the same times', () => {
    const lines = [
      { text: 'first', time: 1230 },
      { text: '', time: 65_040 },
      { text: 'third', time: 600_005 }
    ]
    const lrc = toLrc(lines)
    expect(lrc).toBe('[00:01.23]first\n[01:05.04]\n[10:00.01]third')
    const parsed = parseLrc(lrc).lines
    expect(parsed.map((l) => l.time)).toEqual([1230, 65_040, 600_010])
    expect(toLrc(lines, 1000).split('\n')[0]).toBe('[00:02.23]first')
  })
  it('formats stamps and tenths', () => {
    expect(formatStamp(0)).toBe('00:00.00')
    expect(formatStamp(61_999)).toBe('01:02.00')
    expect(formatTenths(83_040)).toBe('1:23.0')
    expect(formatTenths(940)).toBe('0:00.9')
  })
  it('parses a start time', () => {
    expect(parseClock('1:05')).toBe(65_000)
    expect(parseClock('83')).toBe(83_000)
    expect(parseClock('0:12.5')).toBe(12_500)
    expect(parseClock('1:75')).toBeNull()
    expect(parseClock('abc')).toBeNull()
  })
  it('extracts lines from plain text or LRC and keeps gaps when re-timing existing LRC', () => {
    expect(linesFromText('  a \n\n b\r\nc')).toEqual(['a', 'b', 'c'])
    expect(linesFromText('[ar:X]\n[00:01.00] hi\n[00:03.00]there')).toEqual(['hi', 'there'])
    const lines = linesFromLrc('[00:01.00]a\n[00:02.00]\n[00:03.00]b', 500)
    expect(lines).toEqual([
      { text: 'a', time: 1500 },
      { text: '', time: 2500 },
      { text: 'b', time: 3500 }
    ])
  })
})
