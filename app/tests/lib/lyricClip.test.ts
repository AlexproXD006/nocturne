import { describe, expect, it } from 'vitest'
import { parseLrc } from '@/lyrics/lrc'
import { CLIP_FPS, lyricClip, pickLine, strayLines } from '@/lib/lyricClip'
import { scrollAt } from '@/lib/lyricVideo'

const lines = parseLrc('[00:10.00]one\n[00:14.00]two\n[00:18.00]three\n[00:20.00]\n[01:30.00]last').lines
const at = (text: string): number => lines.findIndex((l) => l.text === text)

describe('lyricClip', () => {
  it('goes from the first chosen line to where the last one ends, with the ones in between', () => {
    const c = lyricClip(lines, [at('three'), at('one')], 0, 200)!
    expect(c.start).toBeCloseTo(9.6)
    expect(c.lines.map((l) => l.text)).toEqual(['one', 'two', 'three'])
    expect(c.lines.map((l) => l.start)).toEqual([0.4, 4.4, 8.4].map((n) => expect.closeTo(n, 5)))
    expect(c.start + c.seconds).toBeCloseTo(20.5, 1)
  })

  it('stops where the next line starts when it follows at once', () => {
    const c = lyricClip(lines, [at('one')], 0, 200)!
    expect(c.start + c.seconds).toBeCloseTo(14, 1)
  })

  it('moves with the offset of the lyrics', () => {
    const c = lyricClip(lines, [at('two')], 1500, 200)!
    expect(c.start).toBeCloseTo(15.1)
    expect(c.lines[0]!.start).toBeCloseTo(0.4)
  })

  it('does not hold a line through a long solo, nor go past the end of the song', () => {
    const solo = parseLrc('[00:10.00]a\n[01:00.00]b').lines
    expect(lyricClip(solo, [0], 0, 200)!.seconds).toBeLessThan(8.5)
    const end = lyricClip(solo, [1], 0, 62)!
    expect(end.start + end.seconds).toBeLessThanOrEqual(62)
  })

  it('never starts before the song, and lasts a whole number of frames', () => {
    const c = lyricClip(parseLrc('[00:00.10]a\n[00:00.90]b').lines, [0], 0, 200)!
    expect(c.start).toBe(0)
    expect(c.seconds).toBeGreaterThanOrEqual(1.9)
    expect(c.seconds * CLIP_FPS).toBeCloseTo(Math.round(c.seconds * CLIP_FPS), 6)
  })

  it('is null with nothing to show', () => {
    expect(lyricClip(lines, [], 0, 200)).toBeNull()
    expect(lyricClip(lines, [99], 0, 200)).toBeNull()
  })

  it('keeps the time of each word and the second voice', () => {
    const c = lyricClip([{ time: 1000, end: 3000, text: 'hi you', align: 'end', words: [{ time: 1000, end: 2000, text: 'hi ' }, { time: 2000, end: 3000, text: 'you' }] }], [0], 0, 60)!
    expect(c.lines[0]).toMatchObject({ right: true, words: [{ text: 'hi ', start: expect.closeTo(0.4, 5) }, { text: 'you', end: expect.closeTo(2.4, 5) }] })
  })
})

describe('scrollAt', () => {
  const blocks = [{ start: 0, y: 0 }, { start: 2, y: 100 }, { start: 2.2, y: 300 }]
  it('rests on each line and never jumps', () => {
    expect(scrollAt(blocks, 1)).toBe(0)
    expect(scrollAt(blocks, 9)).toBe(300)
    let last = 0
    for (let t = 0; t < 4; t += 1 / 30) {
      const y = scrollAt(blocks, t)
      expect(y).toBeGreaterThanOrEqual(last)
      expect(y - last).toBeLessThan(45)
      last = y
    }
  })
})

describe('pickLine', () => {
  it('forgets the line it was given when the first choice is far from it', () => {
    expect(pickLine([48], 5, 48, 10)).toEqual([5])
    expect(pickLine([5], 6, null, 10)).toEqual([5, 6])
  })
  it('keeps it when the choice is close, and always what the user chose', () => {
    expect(pickLine([5], 7, 5, 10)).toEqual([5, 7])
    expect(pickLine([48], 5, null, 10)).toEqual([5, 48])
  })
  it('leaves a line that is touched again, and stops at the most', () => {
    expect(pickLine([3, 4], 4, null, 10)).toEqual([3])
    expect(pickLine([1, 2], 3, null, 2)).toEqual([1, 2])
    expect(pickLine([48], 5, 48, 1)).toEqual([5])
  })
})

describe('strayLines', () => {
  const song = parseLrc(Array.from({ length: 50 }, (_, i) => `[0${Math.floor((i * 3) / 60)}:${String((i * 3) % 60).padStart(2, '0')}.00]line ${i}`).join('\n')).lines
  it('says which lines are far from the rest', () => {
    expect(strayLines(song, [5, 6, 7, 48], 0, 200)).toEqual([48])
    expect(strayLines(song, [1, 40, 41], 0, 200)).toEqual([1])
    expect(strayLines(song, [1, 24, 25, 48], 0, 200)).toEqual([1, 48])
  })
  it('has nothing to say when they fit, or when they are sung one after another', () => {
    expect(strayLines(song, [5, 6, 9], 0, 200)).toEqual([])
    const slow = parseLrc('[00:01.00]a\n[00:41.00]b\n[01:21.00]c').lines
    expect(strayLines(slow, [0, 1, 2], 0, 200)).toEqual([])
    expect(strayLines(song, [], 0, 200)).toEqual([])
  })
})
