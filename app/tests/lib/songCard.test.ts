import { describe, expect, it, vi } from 'vitest'
import { drawSongCard, ellipsize, SONG_CARD_SIZE, songCardLayout, wrapText } from '@/lib/songCard'

const measure = (s: string): number => s.length * 10

describe('songCardLayout', () => {
  it.each(['story', 'square'] as const)('%s: cover centred, inside the canvas, text below it, mark last', (v) => {
    const L = songCardLayout(v)
    expect({ w: L.w, h: L.h }).toEqual(SONG_CARD_SIZE[v])
    const c = L.cover
    expect(c.x).toBeGreaterThanOrEqual(0)
    expect(c.x + c.size).toBeLessThanOrEqual(L.w)
    expect(c.x * 2 + c.size).toBe(L.w)
    expect(c.y + c.size).toBeLessThan(L.titleTop)
    // title (2 rows) + artist + album must end above the mark, and the mark inside the canvas
    const textBottom = L.titleTop + 2 * L.titleLine + 10 + L.artistSize * 1.4 + L.albumSize
    expect(textBottom).toBeLessThan(L.markY)
    expect(L.markY + L.markSize).toBeLessThanOrEqual(L.h)
    expect(L.textMaxW).toBeLessThan(L.w)
  })
  it('story is 1080x1920 with a bigger cover than the square', () => {
    expect(SONG_CARD_SIZE.story).toEqual({ w: 1080, h: 1920 })
    expect(SONG_CARD_SIZE.square).toEqual({ w: 1080, h: 1080 })
    expect(songCardLayout('story').cover.size).toBeGreaterThan(songCardLayout('square').cover.size)
    expect(songCardLayout('story').cover.radius).toBeGreaterThan(0)
  })
})

describe('text helpers', () => {
  it('wraps words and hard-breaks over-long words', () => {
    expect(wrapText(measure, 'aa bb cc', 50)).toEqual(['aa bb', 'cc'])
    expect(wrapText(measure, 'abcdefghij', 40)).toEqual(['abcd', 'efgh', 'ij'])
    expect(wrapText(measure, '', 50)).toEqual([''])
  })
  it('ellipsizes only when needed', () => {
    expect(ellipsize(measure, 'short', 100)).toBe('short')
    const e = ellipsize(measure, 'a very long song title', 100)
    expect(e.endsWith('…')).toBe(true)
    expect(measure(e)).toBeLessThanOrEqual(100)
  })
})

function fakeCanvas(): { canvas: HTMLCanvasElement; texts: string[]; ctx: Record<string, unknown> } {
  const texts: string[] = []
  const grad = { addColorStop: vi.fn() }
  const target: Record<string, unknown> = {
    measureText: (s: string) => ({ width: s.length * 8 }), createLinearGradient: () => grad, createRadialGradient: () => grad, fillText: (s: string) => texts.push(s)
  }
  const ctx = new Proxy(target, { get: (t, k) => (k in t ? t[k as string] : vi.fn()), set: (t, k, v) => ((t[k as string] = v), true) })
  return { canvas: { width: 0, height: 0, getContext: () => ctx } as unknown as HTMLCanvasElement, texts, ctx }
}

describe('drawSongCard', () => {
  it('sizes the canvas and draws title, artist, album and the Nocturne mark', () => {
    const { canvas, texts } = fakeCanvas()
    drawSongCard(canvas, 'story', { title: 'Song', artist: 'Band', album: 'LP' }, null)
    expect([canvas.width, canvas.height]).toEqual([1080, 1920])
    expect(texts).toEqual(expect.arrayContaining(['Song', 'Band', 'LP', 'Nocturne', '♪']))
  })
  it('has the logo and the name in the middle, together', () => {
    const { canvas, ctx } = fakeCanvas()
    const at: number[] = []
    ctx.fillText = (s: string, x: number) => void (s === 'Nocturne' && at.push(x))
    drawSongCard(canvas, 'story', { title: 'Song', artist: 'Band' }, null)
    const logo = songCardLayout('story').markSize * 1.9 * 1.08
    expect(at[0]! - logo + (logo + 'Nocturne'.length * 8) / 2).toBeCloseTo(540)
  })
  it('survives a cover that cannot be drawn (falls back to the placeholder)', () => {
    const { canvas, ctx, texts } = fakeCanvas()
    ctx.drawImage = () => {
      throw new Error('tainted')
    }
    drawSongCard(canvas, 'square', { title: 'S', artist: '' }, {} as HTMLImageElement)
    expect([canvas.width, canvas.height]).toEqual([1080, 1080])
    expect(texts).toContain('♪')
  })
})
