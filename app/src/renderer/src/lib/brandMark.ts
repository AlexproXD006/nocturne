import foilMoonLoop from '../assets/foil-moon.webp'
import foilMoonStill from '../assets/foil-moon-still.webp'
import { loadCardImage } from './cardImage'

/** Nocturne's logo for the canvases that get shared: the foil moon and, in its hollow, the three bars. */

const FONT = `'Inter', 'Inter Variable', system-ui, -apple-system, 'Segoe UI', sans-serif`
const FLAT_MOON = 'M476.1 246.4A282 282 0 1 0 761.8 610.1A232 232 0 1 1 476.1 246.4Z'
/** x, middle and height of each bar, in the logo's own units. */
const BARS = [[508, 597, 150], [586, 597, 266], [664, 591, 106]] as const
const BAR_W = 54
const GAP = 16
/** The part of those units that the pictures of the moon show. */
const VIEW = { x: 172, y: 208, size: 640 }

/** The moon turning: a loop of square frames in one picture. */
const LOOP = { frames: 144, columns: 12, seconds: 4.8 }

const WAIT_MS = 1500
let still: Promise<void> | null = null
let stillMoon: HTMLImageElement | null = null

/** Call before drawing. Without it (or if it fails, or takes too long) the moon is painted flat. */
export function loadBrandMark(): Promise<void> {
  still ??= loadCardImage(foilMoonStill).then((img) => {
    stillMoon = img
    if (!img) still = null
  })
  return Promise.race([still, new Promise<void>((resolve) => setTimeout(resolve, WAIT_MS))])
}

export function loadMoonLoop(): Promise<HTMLImageElement | null> {
  return loadCardImage(foilMoonLoop)
}

function pill(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void {
  const r = w / 2
  ctx.beginPath()
  ctx.arc(x + r, y + r, r, Math.PI, 0)
  ctx.arc(x + r, y + h - r, r, 0, Math.PI)
  ctx.closePath()
  ctx.fill()
}

/** Paints the logo in a square of `px`. `bars` scales the height of each one; `loop` and `t` make the moon turn. */
export function drawMark(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  px: number,
  { loop = null, t = 0, bars = [1, 1, 1] }: { loop?: HTMLImageElement | null; t?: number; bars?: readonly number[] } = {}
): void {
  // Apart, because the bars cut their outline out of the moon.
  const own = document.createElement('canvas')
  own.width = own.height = Math.ceil(px * 2)
  const c = own.getContext('2d')
  if (!c) return
  const k = own.width / VIEW.size
  c.imageSmoothingQuality = 'high'
  if (loop) {
    const cell = loop.naturalWidth / LOOP.columns
    const i = Math.floor((t / LOOP.seconds) * LOOP.frames) % LOOP.frames
    c.drawImage(loop, (i % LOOP.columns) * cell, Math.floor(i / LOOP.columns) * cell, cell, cell, 0, 0, own.width, own.height)
  } else if (stillMoon) c.drawImage(stillMoon, 0, 0, own.width, own.height)
  c.scale(k, k)
  c.translate(-VIEW.x, -VIEW.y)
  c.fillStyle = '#f6f9ff'
  if (!loop && !stillMoon) c.fill(new Path2D(FLAT_MOON))
  const each = (grow: number): void =>
    BARS.forEach(([bx, middle, tall], i) => {
      const h = Math.max(BAR_W, tall * (bars[i] ?? 1))
      pill(c, bx - grow, middle - h / 2 - grow, BAR_W + 2 * grow, h + 2 * grow)
    })
  c.globalCompositeOperation = 'destination-out'
  each(GAP)
  c.globalCompositeOperation = 'source-over'
  each(0)
  ctx.drawImage(own, x, y, px, px)
}

/** The logo and the name, one line of text high: `x` is the left edge (the middle, if `centred`) and `middle` the centre of the line. */
export function drawBrand(ctx: CanvasRenderingContext2D, x: number, middle: number, fontPx: number, color: string, centred = false): void {
  const px = fontPx * 1.9
  ctx.save()
  ctx.font = `700 ${fontPx}px ${FONT}`
  if (centred) x -= (px * 1.08 + ctx.measureText('Nocturne').width) / 2
  drawMark(ctx, x - px * 0.04, middle - px / 2, px)
  ctx.fillStyle = color
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.fillText('Nocturne', x + px * 1.08, middle + fontPx * 0.04)
  ctx.restore()
}
