import type { ClipLine, LyricClip } from './lyricClip'
import { drawMark } from './brandMark'
import { paintCardBackground } from './lyricCard'

/**
 * The lyric video: each frame is a function of the time alone, so the preview and the export are the same thing.
 * Vertical, and with nothing where Instagram and TikTok put their own buttons and captions.
 */
export const VIDEO_SIZE = { w: 1080, h: 1920 }

export interface VideoContent {
  title: string
  artist: string
  clip: LyricClip
  cover: HTMLImageElement | null
  /** The sheet of `loadMoonLoop`; without it the moon does not turn. */
  moon?: HTMLImageElement | null
  /** Strength of the beat (0..1) at a time of the clip. */
  beat?: (t: number) => number
}

export type DrawFrame = (ctx: CanvasRenderingContext2D, t: number) => void

const FONT = `'Inter', 'Inter Variable', system-ui, -apple-system, 'Segoe UI', sans-serif`
const PAD = 88
const INNER = VIDEO_SIZE.w - 2 * PAD
const COVER = 264
const HEAD_Y = 210
const AREA = { top: 560, bottom: 1490 }
/** Where the line that is being sung starts. */
const ANCHOR = AREA.top + 170
const EDGE = 130
const FONT_PX = 96
const MIN_FONT_PX = 60
const LINE_GAP = 58
const SCROLL_S = 0.6
const DIM = 0.3
const BAR_Y = 1540
const FOOT_Y = 1574
const MOON_PX = 124


const clamp = (v: number): number => Math.min(1, Math.max(0, v))
const mix = (a: number, b: number, k: number): number => a + (b - a) * k
const easeOut = (x: number): number => 1 - (1 - clamp(x)) ** 3
const easeInOut = (x: number): number => {
  const v = clamp(x)
  return v < 0.5 ? 4 * v ** 3 : 1 - (-2 * v + 2) ** 3 / 2
}

interface Token {
  text: string
  x: number
  width: number
  start: number
  end: number
}

interface Block {
  start: number
  y: number
  height: number
  rows: Token[][]
  background: string[]
  right: boolean
  /** The source says when each word is sung; if not, the line comes in as a whole. */
  timed: boolean
}

interface Layout {
  font: number
  blocks: Block[]
}

/** Words that the source does not time come in one after another, quickly, when their line starts. */
function tokensOf(line: ClipLine): Array<Omit<Token, 'x' | 'width'>> {
  if (line.words) return line.words
  const words = line.text.split(/\s+/).filter(Boolean)
  const step = Math.min(0.06, 0.45 / words.length)
  return words.map((w, i) => ({ text: i < words.length - 1 ? `${w} ` : w, start: line.start + i * step, end: line.start + i * step + 0.28 }))
}

/** Rows that fit `INNER`. Syllables of one word stay together. Null when a word is wider than a row. */
function rowsOf(ctx: CanvasRenderingContext2D, line: ClipLine): Token[][] | null {
  const rows: Token[][] = [[]]
  let x = 0
  let word: Token[] = []
  const place = (): boolean => {
    const width = word.reduce((n, t) => n + t.width, 0)
    const visible = width - (word.length ? word.at(-1)!.width - ctx.measureText(word.at(-1)!.text.trimEnd()).width : 0)
    if (visible > INNER) return false
    if (x > 0 && x + visible > INNER) {
      rows.push([])
      x = 0
    }
    for (const t of word) {
      rows.at(-1)!.push({ ...t, x })
      x += t.width
    }
    word = []
    return true
  }
  for (const t of tokensOf(line)) {
    word.push({ ...t, x: 0, width: ctx.measureText(t.text).width })
    if (/\s$/.test(t.text) && !place()) return null
  }
  return place() ? rows.filter((r) => r.length) : null
}

function wrap(ctx: CanvasRenderingContext2D, text: string, width: number, max: number): string[] {
  const rows: string[] = []
  let row = ''
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const longer = row ? `${row} ${word}` : word
    if (!row || ctx.measureText(longer).width <= width) row = longer
    else {
      rows.push(row)
      row = word
    }
  }
  if (row) rows.push(row)
  if (rows.length > max) rows.splice(max - 1, rows.length, `${rows[max - 1]}…`)
  return rows.map((r) => {
    let s = r
    while (s.length > 2 && ctx.measureText(s).width > width) s = `${s.replace(/…$/, '').slice(0, -1).trimEnd()}…`
    return s
  })
}

function layoutOf(ctx: CanvasRenderingContext2D, lines: readonly ClipLine[]): Layout {
  for (let font = FONT_PX; ; font -= 4) {
    ctx.font = `800 ${font}px ${FONT}`
    const all = lines.map((l) => rowsOf(ctx, l))
    if (font > MIN_FONT_PX && all.some((rows) => !rows || rows.length > 5)) continue
    let y = 0
    const blocks = lines.map((line, i): Block => {
      const rows = all[i] ?? [tokensOf(line).map((t) => ({ ...t, x: 0, width: INNER }))]
      ctx.font = `600 ${Math.round(font * 0.54)}px ${FONT}`
      const background = line.background ? wrap(ctx, line.background, INNER, 2) : []
      const height = rows.length * font * 1.14 + background.length * font * 0.7
      const block = { start: line.start, y, height, rows, background, right: line.right === true, timed: line.words !== undefined }
      y += height + LINE_GAP
      return block
    })
    return { font, blocks }
  }
}

/** Every line start pulls the text to its line; one that comes before the last move is over takes it from there. */
export function scrollAt(blocks: ReadonlyArray<{ start: number; y: number }>, t: number): number {
  let y = blocks[0]?.y ?? 0
  for (const b of blocks.slice(1)) {
    const begin = b.start - 0.18
    if (t <= begin) break
    y = mix(y, b.y, easeInOut((t - begin) / SCROLL_S))
  }
  return y
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + rr, y)
  ctx.arcTo(x + w, y, x + w, y + h, rr)
  ctx.arcTo(x + w, y + h, x, y + h, rr)
  ctx.arcTo(x, y + h, x, y, rr)
  ctx.arcTo(x, y, x + w, y, rr)
  ctx.closePath()
}

/** The cover as slow clouds of its own colours: shrunk to a few points and grown again, step by step. */
function cloudsOf(cover: HTMLImageElement): HTMLCanvasElement {
  let from: CanvasImageSource = cover
  let out = document.createElement('canvas')
  for (const px of [64, 8, 16, 32, 64, 128, 256]) {
    out = document.createElement('canvas')
    out.width = out.height = px
    const ctx = out.getContext('2d')!
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(from, 0, 0, px, px)
    from = out
  }
  return out
}

const white = (alpha: number): string => `rgba(255,255,255,${clamp(alpha).toFixed(3)})`

/** Prepares the video and gives the function that paints it. Call after the fonts are loaded. */
export function lyricVideo({ title, artist, clip, cover, moon = null, beat = () => 0 }: VideoContent): DrawFrame {
  const { w, h } = VIDEO_SIZE
  const back = document.createElement('canvas')
  back.width = w / 2
  back.height = h / 2
  const bc = back.getContext('2d')!
  paintCardBackground(bc, back.width, back.height, cover, `${title}|${artist}`)

  const clouds = cover && cloudsOf(cover)

  const { font, blocks } = layoutOf(bc, clip.lines)
  const headX = cover ? PAD + COVER + 40 : PAD
  const headW = w - PAD - headX
  bc.font = `700 58px ${FONT}`
  const titleRows = wrap(bc, title, headW, 2)
  bc.font = `500 40px ${FONT}`
  const artistRows = artist ? wrap(bc, artist, headW, 2) : []
  const headH = titleRows.length * 68 + 10 + artistRows.length * 50

  const paintBack = (ctx: CanvasRenderingContext2D, t: number): void => {
    // Turning and drifting slowly, always larger than the frame.
    const k = 1.62 + 0.08 * Math.sin(t * 0.5) + 0.02 * beat(t)
    ctx.save()
    ctx.translate(w / 2 + 70 * Math.sin(t * 0.42), h / 2 + 90 * Math.cos(t * 0.33))
    ctx.rotate(0.34 * Math.sin(t * 0.3 + 0.4))
    ctx.scale(k, k)
    ctx.drawImage(back, -w / 2, -h / 2, w, h)
    ctx.restore()
    if (!clouds) return
    for (const [way, x, y, alpha] of [[1, -160, -260, 0.85], [-1, 260, 380, 0.6]] as const) {
      ctx.save()
      // These two keep the contrast with the text: they move the tones of the background, they don't cover it.
      ctx.globalCompositeOperation = way > 0 ? 'overlay' : 'soft-light'
      ctx.globalAlpha = alpha
      ctx.translate(w / 2 + x + 120 * Math.sin(t * 0.5 * way), h / 2 + y + 150 * Math.cos(t * 0.4))
      ctx.rotate(way * t * 0.16 + (way > 0 ? 0.5 : 2.4))
      ctx.drawImage(clouds, -1700, -1700, 3400, 3400)
      ctx.restore()
    }
  }

  const paintHead = (ctx: CanvasRenderingContext2D, t: number): void => {
    if (cover) {
      const k = mix(0.86, 1, easeOut(t / 0.7)) * (1 + 0.045 * beat(t))
      ctx.save()
      ctx.translate(PAD + COVER / 2, HEAD_Y + COVER / 2)
      ctx.scale(k, k)
      ctx.shadowColor = 'rgba(0,0,0,0.35)'
      ctx.shadowBlur = 50
      ctx.shadowOffsetY = 18
      ctx.fillStyle = '#000'
      roundRect(ctx, -COVER / 2, -COVER / 2, COVER, COVER, 34)
      ctx.fill()
      ctx.shadowColor = 'transparent'
      ctx.clip()
      const side = Math.min(cover.naturalWidth, cover.naturalHeight)
      ctx.drawImage(cover, (cover.naturalWidth - side) / 2, (cover.naturalHeight - side) / 2, side, side, -COVER / 2, -COVER / 2, COVER, COVER)
      ctx.restore()
    }
    const part = (delay: number): { x: number; a: number } => {
      const e = easeOut((t - delay) / 0.6)
      return { x: headX + (1 - e) * 44, a: mix(0.35, 1, e) }
    }
    let y = HEAD_Y + (cover ? Math.max(0, (COVER - headH) / 2) : 0)
    const one = part(0.05)
    ctx.font = `700 58px ${FONT}`
    ctx.fillStyle = white(0.98 * one.a)
    for (const row of titleRows) {
      ctx.fillText(row, one.x, y)
      y += 68
    }
    y += 10
    const two = part(0.14)
    ctx.font = `500 40px ${FONT}`
    ctx.fillStyle = white(0.8 * two.a)
    for (const row of artistRows) {
      ctx.fillText(row, two.x, y)
      y += 50
    }
  }

  const paintBlock = (ctx: CanvasRenderingContext2D, b: Block, i: number, t: number, top: number): void => {
    const next = blocks[i + 1]
    const on = easeOut((t - b.start + 0.12) / 0.4)
    const off = next ? easeInOut((t - next.start + 0.12) / 0.4) : 0
    const live = on * (1 - off)
    // The line being sung is larger, and grows from its own side.
    const k = mix(0.93, 1, live)
    ctx.save()
    ctx.translate(b.right ? w - PAD : PAD, top + b.height / 2)
    ctx.scale(k, k)
    ctx.translate(0, -b.height / 2)
    ctx.font = `800 ${font}px ${FONT}`
    b.rows.forEach((row, r) => {
      const y = r * font * 1.14
      const screenY = top + y
      const edge = clamp((screenY - AREA.top + 40) / EDGE) * clamp((AREA.bottom - screenY - font) / EDGE)
      if (edge <= 0) return
      const end = row.at(-1)!
      const shift = b.right ? -(end.x + ctx.measureText(end.text.trimEnd()).width) : 0
      for (const token of row) {
        const p = clamp((t - token.start) / Math.max(0.08, token.end - token.start))
        const bright = (v: number): number => edge * mix(mix(DIM, 0.36, off), v, live)
        const x = token.x + shift
        const lift = b.timed ? -7 * easeOut(p) * live : mix(26, 0, easeOut(p)) * live
        if (b.timed && p > 0 && p < 1) {
          // The light goes through the word as it is sung.
          const soft = Math.min(70, token.width * 0.6)
          const at = x + p * (token.width + soft)
          const g = ctx.createLinearGradient(at - soft, 0, at, 0)
          g.addColorStop(0, white(bright(1)))
          g.addColorStop(1, white(bright(DIM)))
          ctx.fillStyle = g
        } else ctx.fillStyle = white(bright(mix(DIM, 1, p)))
        ctx.fillText(token.text, x, y + lift)
      }
    })
    if (b.background.length) {
      ctx.font = `600 ${Math.round(font * 0.54)}px ${FONT}`
      ctx.textAlign = b.right ? 'right' : 'left'
      b.background.forEach((row, r) => {
        const y = b.rows.length * font * 1.14 + r * font * 0.7
        const edge = clamp((top + y - AREA.top + 40) / EDGE) * clamp((AREA.bottom - top - y - font) / EDGE)
        ctx.fillStyle = white(edge * mix(0.22, 0.7, live))
        ctx.fillText(row, 0, y)
      })
      ctx.textAlign = 'left'
    }
    ctx.restore()
  }

  const paintFoot = (ctx: CanvasRenderingContext2D, t: number): void => {
    ctx.fillStyle = white(0.24)
    roundRect(ctx, PAD, BAR_Y, INNER, 7, 4)
    ctx.fill()
    ctx.fillStyle = white(0.92)
    roundRect(ctx, PAD, BAR_Y, Math.max(7, INNER * clamp(t / clip.seconds)), 7, 4)
    ctx.fill()

    const b = beat(t)
    drawMark(ctx, PAD - 10, FOOT_Y, MOON_PX, { loop: moon, t, bars: [0, 1, 2].map((i) => 0.72 + 0.16 * Math.sin(t * 5 + i * 2.1) + 0.42 * b) })
    ctx.font = `700 46px ${FONT}`
    ctx.fillStyle = white(0.95)
    ctx.fillText('Nocturne', PAD + MOON_PX + 8, FOOT_Y + (MOON_PX - 46) / 2)
  }

  return (ctx, t) => {
    const k = ctx.canvas.width / w
    ctx.setTransform(k, 0, 0, k, 0, 0)
    ctx.textAlign = 'left'
    ctx.textBaseline = 'top'
    ctx.imageSmoothingQuality = 'high'
    paintBack(ctx, t)
    paintHead(ctx, t)
    const scroll = scrollAt(blocks, t)
    blocks.forEach((b, i) => {
      const top = ANCHOR + b.y - scroll
      if (top < AREA.bottom && top + b.height > AREA.top - 40) paintBlock(ctx, b, i, t, top)
    })
    paintFoot(ctx, t)
  }
}
