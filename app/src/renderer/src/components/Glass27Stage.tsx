import { useEffect, useRef, type ReactNode } from 'react'
import { LensMotion, type Box, type Scheme } from '../lib/glass27/look'
import { GlassRenderer, type Pane } from '../lib/glass27/renderer'
import { paintWallpaper, wallpaperImage, type WallpaperId } from '../lib/clearGlass'

/** The panes of the window. Edgeless ones reach the end of the window, where a rim would only be half seen. */
const PANES = '.app-shell .g-panel, .app-shell .app-main, .app-shell .g-chrome, .app-shell > .drag'
const PICKED = '.app-shell aside [aria-current="page"]'
const WALL_FADE_MS = 600
const PANE_FADE_MS = 180
/** For how long the layout is followed after something happened: longer than any of its transitions. */
const FOLLOW_MS = 450
const MAX_DPR = 2

const boxOf = (el: Element): Box => {
  const r = el.getBoundingClientRect()
  return { x: r.left, y: r.top, w: r.width, h: r.height }
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('no image'))
    img.src = src
  })
}

/** The wallpaper at the size of the window, as `object-fit: cover` does. */
function paint(w: number, h: number, image: HTMLImageElement | null, id: WallpaperId): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) return canvas // no memory for it: the wallpaper stays plain
  if (image) {
    const k = Math.max(w / image.naturalWidth, h / image.naturalHeight)
    const [iw, ih] = [image.naturalWidth * k, image.naturalHeight * k]
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(image, (w - iw) / 2, (h - ih) / 2, iw, ih)
  } else paintWallpaper(ctx, w, h, id)
  return canvas
}

/** Follows the panes on the page and has them drawn, only while something moves. Lives outside React. */
class Stage {
  private readonly glass: GlassRenderer
  private readonly lens = new LensMotion()
  private readonly born = new Map<Element, number>()
  private readonly keys = new WeakMap<Element, string>()
  private readonly sizes: ResizeObserver
  private readonly tree: MutationObserver
  private raf = 0
  private last = 0
  private followUntil = 0
  private wallSince = 0
  private wall: { image: HTMLImageElement | null; id: WallpaperId } | null = null
  private count = 0
  look: { scheme: Scheme; wash: number; reduced: boolean } = { scheme: 'dark', wash: 0.22, reduced: false }

  constructor(canvas: HTMLCanvasElement) {
    this.glass = new GlassRenderer(canvas)
    this.sizes = new ResizeObserver(() => this.follow())
    this.tree = new MutationObserver(() => this.follow())
    const shell = canvas.closest('.app-shell')
    if (shell) {
      this.tree.observe(shell, { childList: true })
      for (const el of shell.children) if (el.querySelector(':scope > .app-main')) this.tree.observe(el, { childList: true })
      const side = shell.querySelector('aside')
      if (side) {
        this.tree.observe(side, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-current'] })
        side.addEventListener('scroll', this.onScroll, { capture: true, passive: true })
      }
    }
    window.addEventListener('resize', this.onResize)
    this.fit()
  }

  private readonly onScroll = (): void => this.wake()
  private readonly onResize = (): void => {
    this.fit()
    this.follow()
  }

  private fit(): void {
    this.glass.resize(innerWidth, innerHeight, Math.min(MAX_DPR, devicePixelRatio || 1))
    this.repaint(false)
  }

  private repaint(keep: boolean): void {
    if (!this.wall) return
    const { width, height } = this.glass.canvas
    this.glass.setWall(paint(width, height, this.wall.image, this.wall.id), keep)
    this.wallSince = keep ? performance.now() : 0
    this.follow()
  }

  setWall(image: HTMLImageElement | null, id: WallpaperId): void {
    const keep = this.wall !== null && !this.look.reduced
    this.wall = { image, id }
    this.repaint(keep)
  }

  /** Something changed: keep looking at the layout until it has settled. */
  follow(): void {
    this.followUntil = performance.now() + FOLLOW_MS
    this.wake()
  }

  private wake(): void {
    this.raf ||= requestAnimationFrame(this.tick)
  }

  private panes(now: number): { panes: Pane[]; appearing: boolean } {
    const seen = new Set<Element>()
    let appearing = false
    const panes: Pane[] = []
    for (const el of document.querySelectorAll<HTMLElement>(PANES)) {
      const box = boxOf(el)
      if (box.w < 1 || box.h < 1) continue
      seen.add(el)
      if (!this.born.has(el)) {
        this.born.set(el, now)
        this.sizes.observe(el)
      }
      const age = this.look.reduced ? 1 : Math.min(1, (now - this.born.get(el)!) / PANE_FADE_MS)
      if (age < 1) appearing = true
      const radius = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0
      // Without corners it goes from side to side: its rim is left outside.
      const out = radius === 0 ? 220 : 0
      panes.push({ x: box.x - out, y: box.y - out, w: box.w + out * 2, h: box.h + (el.classList.contains('drag') ? out : out * 2), radius, opacity: age })
    }
    for (const el of this.born.keys()) {
      if (seen.has(el)) continue
      this.born.delete(el)
      this.sizes.unobserve(el)
    }
    return { panes, appearing }
  }

  private readonly tick = (now: number): void => {
    this.raf = 0
    const dt = this.last ? (now - this.last) / 1000 : 0
    const { panes, appearing } = this.panes(now)
    const picked = document.querySelector<HTMLElement>(PICKED)
    if (picked && !this.keys.has(picked)) this.keys.set(picked, String(++this.count))
    this.lens.set(picked ? this.keys.get(picked)! : null, picked ? boxOf(picked) : null, !this.look.reduced)
    this.lens.step(dt)
    const { box, opacity } = this.lens.now
    const holder = picked?.closest('.overflow-y-auto, .g-panel')
    const mix = this.wallSince ? Math.min(1, (now - this.wallSince) / WALL_FADE_MS) : 1
    this.glass.draw({
      scheme: this.look.scheme,
      wash: this.look.wash,
      mix,
      panes,
      lens: opacity > 0 ? { ...box, radius: 12, opacity, clip: holder ? boxOf(holder) : { x: 0, y: 0, w: innerWidth, h: innerHeight } } : null
    })
    if (now < this.followUntil || appearing || mix < 1 || this.lens.moving) {
      this.last = now
      this.wake()
    } else this.last = 0
  }

  dispose(): void {
    cancelAnimationFrame(this.raf)
    this.sizes.disconnect()
    this.tree.disconnect()
    window.removeEventListener('resize', this.onResize)
    document.querySelector('.app-shell aside')?.removeEventListener('scroll', this.onScroll, { capture: true })
    this.glass.dispose()
  }
}

/**
 * The glass of Glass27: one picture behind the whole window with the wallpaper and every pane bending it.
 * `onFail` is called when it cannot be drawn; `html[data-glass27]` tells the style sheet that it is.
 */
export function Glass27Stage({ cover, wallpaper, scheme, wash, reduced, onFail }: { cover: string | undefined; wallpaper: WallpaperId; scheme: Scheme; wash: number; reduced: boolean; onFail: () => void }): ReactNode {
  const canvas = useRef<HTMLCanvasElement>(null)
  const stage = useRef<Stage | null>(null)
  const fail = useRef(onFail)
  fail.current = onFail

  useEffect(() => {
    const el = canvas.current!
    let st: Stage
    try {
      st = new Stage(el)
    } catch {
      fail.current()
      return
    }
    stage.current = st
    const lost = (): void => fail.current()
    el.addEventListener('webglcontextlost', lost)
    document.documentElement.setAttribute('data-glass27', 'drawn')
    return () => {
      el.removeEventListener('webglcontextlost', lost)
      document.documentElement.removeAttribute('data-glass27')
      stage.current = null
      st.dispose()
    }
  }, [])

  useEffect(() => {
    if (!stage.current) return
    stage.current.look = { scheme, wash, reduced }
    stage.current.follow()
  }, [scheme, wash, reduced])

  useEffect(() => {
    let gone = false
    const id = wallpaper === 'cover' ? 'lilac' : wallpaper
    const src = cover ?? wallpaperImage(id)
    if (!src) {
      stage.current?.setWall(null, id)
      return
    }
    loadImage(src).then(
      (image) => !gone && stage.current?.setWall(image, id),
      () => !gone && stage.current?.setWall(null, id === 'ribbon' ? 'graphite' : id)
    )
    return () => {
      gone = true
    }
  }, [cover, wallpaper])

  return <canvas ref={canvas} data-testid="glass27" className="absolute inset-0 h-full w-full" />
}
