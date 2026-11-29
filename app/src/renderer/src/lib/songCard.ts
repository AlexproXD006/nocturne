import { paletteFor } from './lyricCard'
import { paletteAccent, type ImagePalette } from './color'
import { cssColorToHex, storyColorsFromAccent, storyColorsFromPalette, type StoryColors } from './instagramStory'

/**
 * "Share song" card (Midnight Glass look): large rounded cover with a soft shadow, title, artist, album and a
 * subtle Nocturne mark over a gradient taken from the cover palette. `story` (1080x1920) is the save / share image,
 * `square` (1080x1080) doubles as the Instagram sticker. Cover loading / tainted-canvas handling is shared with the
 * other cards (loadCardImage + cardBlob); drawing is synchronous given a pre-loaded cover (or null).
 */

export type SongCardVariant = 'story' | 'square'

export interface SongCardContent {
  title: string
  artist: string
  album?: string
}

export const SONG_CARD_SIZE: Record<SongCardVariant, { w: number; h: number }> = {
  story: { w: 1080, h: 1920 },
  square: { w: 1080, h: 1080 }
}

const FONT_STACK = `'Inter', 'Inter Variable', system-ui, -apple-system, 'Segoe UI', sans-serif`
const SIDE_PAD = 96

export interface SongCardLayout {
  w: number
  h: number
  cover: { x: number; y: number; size: number; radius: number }
  /** Centre line of the text column and its maximum width. */
  textX: number
  textMaxW: number
  /** Top of the title block; artist / album follow it. */
  titleTop: number
  titleSize: number
  titleLine: number
  artistSize: number
  albumSize: number
  markY: number
  markSize: number
}

/** Pure geometry of the card (unit-tested): everything sits inside the canvas, text below the cover, mark last. */
export function songCardLayout(variant: SongCardVariant): SongCardLayout {
  const { w, h } = SONG_CARD_SIZE[variant]
  const story = variant === 'story'
  const size = story ? 800 : 500
  const y = story ? 330 : 96
  return {
    w,
    h,
    cover: { x: Math.round((w - size) / 2), y, size, radius: story ? 56 : 44 },
    textX: w / 2,
    textMaxW: w - 2 * SIDE_PAD,
    titleTop: y + size + (story ? 96 : 64),
    titleSize: story ? 68 : 56,
    titleLine: story ? 80 : 66,
    artistSize: story ? 44 : 38,
    albumSize: story ? 34 : 30,
    markY: h - (story ? 150 : 84),
    markSize: story ? 34 : 28
  }
}

/** Background colours: from the cover palette when it could be sampled, else deterministic from the song. */
export function songCardColors(palette: ImagePalette | null, seed: string): StoryColors {
  const accent = paletteAccent(palette, 'dominant')
  return accent ? storyColorsFromAccent([accent.r, accent.g, accent.b]) : storyColorsFromPalette(paletteFor(seed))
}

function hexToRgb(hex: string): [number, number, number] {
  const h = cssColorToHex(hex) ?? '#1c2433'
  return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]
}

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2))
  ctx.beginPath()
  ctx.moveTo(x + rr, y)
  ctx.arcTo(x + w, y, x + w, y + h, rr)
  ctx.arcTo(x + w, y + h, x, y + h, rr)
  ctx.arcTo(x, y + h, x, y, rr)
  ctx.arcTo(x, y, x + w, y, rr)
  ctx.closePath()
}

/** Greedy word wrap, hard-breaking words that are wider than the line. */
export function wrapText(measure: (s: string) => number, text: string, maxWidth: number): string[] {
  const rows: string[] = []
  let cur = ''
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = cur ? `${cur} ${word}` : word
    if (measure(next) <= maxWidth) {
      cur = next
      continue
    }
    if (cur) rows.push(cur)
    cur = word
    while (measure(cur) > maxWidth && cur.length > 1) {
      let n = cur.length - 1
      while (n > 1 && measure(cur.slice(0, n)) > maxWidth) n--
      rows.push(cur.slice(0, n))
      cur = cur.slice(n)
    }
  }
  if (cur) rows.push(cur)
  return rows.length ? rows : ['']
}

/** One line, shortened with an ellipsis when it does not fit. */
export function ellipsize(measure: (s: string) => number, text: string, maxWidth: number): string {
  if (measure(text) <= maxWidth) return text
  let s = text
  while (s.length > 1 && measure(s + '…') > maxWidth) s = s.slice(0, -1)
  return s.trimEnd() + '…'
}

/** Draws the whole card. Call after fonts are ready. */
export function drawSongCard(
  canvas: HTMLCanvasElement,
  variant: SongCardVariant,
  content: SongCardContent,
  cover: HTMLImageElement | null,
  colors: StoryColors
): void {
  const L = songCardLayout(variant)
  canvas.width = L.w
  canvas.height = L.h
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const { w, h } = L

  const bg = ctx.createLinearGradient(0, 0, w * 0.35, h)
  bg.addColorStop(0, colors.top)
  bg.addColorStop(1, colors.bottom)
  ctx.fillStyle = bg
  ctx.fillRect(0, 0, w, h)

  // Soft glow behind the cover, then a vignette: the same glassy depth as the other cards.
  const [r, g, b] = hexToRgb(colors.top)
  const cx = L.cover.x + L.cover.size / 2
  const cy = L.cover.y + L.cover.size / 2
  const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, L.cover.size * 1.05)
  glow.addColorStop(0, `rgba(${Math.min(255, r + 60)},${Math.min(255, g + 60)},${Math.min(255, b + 60)},0.30)`)
  glow.addColorStop(1, 'rgba(0,0,0,0)')
  ctx.fillStyle = glow
  ctx.fillRect(0, 0, w, h)
  const vignette = ctx.createRadialGradient(w / 2, h / 2, h * 0.25, w / 2, h / 2, h * 0.8)
  vignette.addColorStop(0, 'rgba(0,0,0,0)')
  vignette.addColorStop(1, 'rgba(0,0,0,0.45)')
  ctx.fillStyle = vignette
  ctx.fillRect(0, 0, w, h)

  // Cover: soft shadow, rounded clip, hairline border.
  const { x, y, size, radius } = L.cover
  ctx.save()
  ctx.shadowColor = 'rgba(0,0,0,0.55)'
  ctx.shadowBlur = 80
  ctx.shadowOffsetY = 28
  ctx.fillStyle = 'rgba(0,0,0,0.9)'
  roundRectPath(ctx, x, y, size, size, radius)
  ctx.fill()
  ctx.restore()

  let drawn = false
  if (cover) {
    try {
      ctx.save()
      roundRectPath(ctx, x, y, size, size, radius)
      ctx.clip()
      ctx.drawImage(cover, x, y, size, size)
      ctx.restore()
      drawn = true
    } catch {
      ctx.restore()
    }
  }
  if (!drawn) {
    const ph = ctx.createLinearGradient(x, y, x + size, y + size)
    ph.addColorStop(0, 'rgba(255,255,255,0.16)')
    ph.addColorStop(1, 'rgba(255,255,255,0.05)')
    ctx.fillStyle = ph
    roundRectPath(ctx, x, y, size, size, radius)
    ctx.fill()
    ctx.fillStyle = 'rgba(255,255,255,0.5)'
    ctx.font = `700 ${Math.round(size * 0.34)}px ${FONT_STACK}`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('♪', cx, cy)
  }
  ctx.lineWidth = 2
  ctx.strokeStyle = 'rgba(255,255,255,0.16)'
  roundRectPath(ctx, x, y, size, size, radius)
  ctx.stroke()

  // Text (centred).
  ctx.textAlign = 'center'
  ctx.textBaseline = 'top'
  ctx.font = `800 ${L.titleSize}px ${FONT_STACK}`
  const titleRows = wrapText((s) => ctx.measureText(s).width, content.title, L.textMaxW).slice(0, 2)
  if (titleRows.length === 2 && wrapText((s) => ctx.measureText(s).width, content.title, L.textMaxW).length > 2) {
    titleRows[1] = ellipsize((s) => ctx.measureText(s).width, titleRows[1]!, L.textMaxW)
  }
  ctx.fillStyle = 'rgba(255,255,255,0.98)'
  let ty = L.titleTop
  for (const row of titleRows) {
    ctx.fillText(row, L.textX, ty)
    ty += L.titleLine
  }
  ty += 10
  if (content.artist) {
    ctx.font = `600 ${L.artistSize}px ${FONT_STACK}`
    ctx.fillStyle = 'rgba(255,255,255,0.78)'
    ctx.fillText(ellipsize((s) => ctx.measureText(s).width, content.artist, L.textMaxW), L.textX, ty)
    ty += Math.round(L.artistSize * 1.4)
  }
  if (content.album) {
    ctx.font = `500 ${L.albumSize}px ${FONT_STACK}`
    ctx.fillStyle = 'rgba(255,255,255,0.5)'
    ctx.fillText(ellipsize((s) => ctx.measureText(s).width, content.album, L.textMaxW), L.textX, ty)
  }

  // Subtle Nocturne mark.
  ctx.font = `600 ${L.markSize}px ${FONT_STACK}`
  ctx.fillStyle = 'rgba(255,255,255,0.45)'
  ctx.fillText('♪ Nocturne', L.textX, L.markY)
}

