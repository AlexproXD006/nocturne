import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useT } from '../i18n'
import { playback } from '../services'
import { readPosition, useFrame } from '../hooks/useClock'
import { useNowDuration, useNowPositionTick, useNowStatus, useNowTrack } from '../hooks/useNowPlaying'
import { useWave } from '../hooks/useWave'
import { waveBars } from '../player/pulse'
import { formatTime } from '../lib/format'
import { setText } from '../lib/paint'
import { prefersReducedMotion, useSettings } from '../store/settings'
import { SeekBar } from './controls'
import { cx } from './common'

const BAR = 3
const GAP = 2
const GROW_MS = 420
/** A bar never vanishes: silence is a dot. */
const MIN_BAR = 3

/** Draws the bars; `at` (0..1) is how much has been played, `mix` where the next song comes in (1 = nowhere). */
function draw(canvas: HTMLCanvasElement, bars: number[], at: number, mix: number, grown: number): void {
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const ratio = canvas.width / Math.max(1, canvas.clientWidth)
  const width = canvas.width / ratio
  const height = canvas.height / ratio
  const style = getComputedStyle(canvas)
  const rest = style.getPropertyValue('--wave-rest').trim()
  const tail = style.getPropertyValue('--wave-mix').trim()
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  ctx.clearRect(0, 0, width, height)
  const edge = at * width
  // Spread, so that the last bar ends where the box does.
  const step = bars.length > 1 ? (width - BAR) / (bars.length - 1) : 0
  bars.forEach((level, i) => {
    const x = i * step
    const h = Math.max(MIN_BAR, level * height * grown)
    const paint = (colour: string, from: number, to: number): void => {
      if (to <= from) return
      ctx.save()
      ctx.beginPath()
      ctx.rect(from, 0, to - from, height)
      ctx.clip()
      ctx.fillStyle = colour
      ctx.beginPath()
      if (typeof ctx.roundRect === 'function') ctx.roundRect(x, (height - h) / 2, BAR, h, BAR / 2)
      else ctx.rect(x, (height - h) / 2, BAR, h)
      ctx.fill()
      ctx.restore()
    }
    const cut = Math.min(x + BAR, Math.max(x, edge))
    paint(style.color, x, cut)
    paint(x / width >= mix ? tail : rest, cut, x + BAR)
  })
}

/**
 * The song as it sounds: the seek bar drawn with its own outline. What has been played is light, and with the mix on
 * the stretch where the next song comes in has the accent. A plain line where the outline is not known.
 */
export function WaveSeek({ className, height = 'h-10', times = 'sides' }: { className?: string; height?: string; times?: 'sides' | 'below' }): ReactNode {
  const tr = useT()
  const track = useNowTrack()
  const duration = useNowDuration()
  const wave = useWave(track?.id)
  const playing = useNowStatus() === 'playing'
  const automix = useSettings((s) => s.automix)
  const reduced = prefersReducedMotion(useSettings((s) => s.motion))
  const theme = useSettings((s) => s.theme)
  const canvas = useRef<HTMLCanvasElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const elapsed = useRef<HTMLSpanElement>(null)
  const bubble = useRef<HTMLSpanElement>(null)
  const bars = useRef<number[]>([])
  const born = useRef(0)
  const painted = useRef(-1)
  const [drag, setDrag] = useState<number | null>(null)
  const dragRef = useRef<number | null>(null)
  dragRef.current = drag

  const outro = track?.sound?.outro
  const mix = automix && outro && duration > 0 ? Math.min(1, outro / 1000 / duration) : 1

  const paint = (force = false): void => {
    const el = canvas.current
    const pos = dragRef.current ?? readPosition()
    if (input.current && dragRef.current === null) input.current.value = String(pos)
    if (elapsed.current) setText(elapsed.current, formatTime(pos))
    if (!el) return
    const at = duration > 0 ? Math.min(1, pos / duration) : 0
    const growing = Math.min(1, (performance.now() - born.current) / GROW_MS)
    // Half a pixel is the least that shows.
    if (!force && growing === 1 && Math.abs(at - painted.current) * el.clientWidth < 0.5) return
    painted.current = growing === 1 ? at : -1
    draw(el, bars.current, at, mix, reduced ? 1 : 1 - (1 - growing) ** 3)
  }
  const paintRef = useRef(paint)
  paintRef.current = paint

  useEffect(() => {
    const el = canvas.current
    if (!el || !wave) return
    born.current = performance.now()
    const fit = (): void => {
      const ratio = Math.min(3, window.devicePixelRatio || 1)
      el.width = Math.round(el.clientWidth * ratio)
      el.height = Math.round(el.clientHeight * ratio)
      bars.current = waveBars(wave, Math.floor((el.clientWidth + GAP) / (BAR + GAP)))
      paintRef.current(true)
    }
    fit()
    let frame = 0
    const grow = (): void => {
      paintRef.current(true)
      if (performance.now() - born.current < GROW_MS) frame = requestAnimationFrame(grow)
    }
    frame = requestAnimationFrame(grow)
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null
    observer?.observe(el)
    return () => {
      cancelAnimationFrame(frame)
      observer?.disconnect()
    }
  }, [wave])

  useFrame(() => paint(), playing || drag !== null)
  useNowPositionTick() // re-render on discrete seeks
  useEffect(() => paintRef.current(true), [theme, mix])
  useEffect(() => paintRef.current())

  if (!wave) return <SeekBar className={className} below={times === 'below'} />

  const commit = (): void => {
    if (dragRef.current !== null) playback.seek(dragRef.current)
    setDrag(null)
  }
  const time = 'text-xs text-fg-muted tabular-nums'
  return (
    <div className={cx(times === 'sides' ? 'flex items-center gap-3' : 'block', 'w-full', className)}>
      {times === 'sides' && <span ref={elapsed} className={cx(time, 'w-10 shrink-0 text-right')}>0:00</span>}
      <div
        className={cx('wave relative min-w-0', times === 'sides' ? 'flex-1' : 'w-full', height)}
        onPointerMove={(e) => {
          const el = bubble.current
          if (!el || e.pointerType === 'touch' || duration <= 0) return
          const box = e.currentTarget.getBoundingClientRect()
          const at = Math.min(1, Math.max(0, (e.clientX - box.left) / box.width))
          el.textContent = formatTime(at * duration)
          el.style.left = `${Math.min(box.width - 22, Math.max(22, at * box.width))}px`
        }}
      >
        <canvas ref={canvas} aria-hidden className="block h-full w-full text-fg" />
        <span ref={bubble} aria-hidden className="wave-time pointer-events-none absolute -top-6 -translate-x-1/2 rounded-md bg-ink-700 px-1.5 py-0.5 text-xs font-medium text-fg tabular-nums" />
        <input
          ref={input}
          type="range"
          className="wave-range"
          aria-label={tr('ctl.seek')}
          min={0}
          max={duration || 0}
          step={0.1}
          defaultValue={0}
          disabled={duration <= 0}
          onPointerDown={() => setDrag(Number(input.current?.value ?? 0))}
          onChange={(e) => {
            const v = Number(e.currentTarget.value)
            if (dragRef.current !== null) setDrag(v)
            else playback.seek(v) // keyboard
          }}
          onPointerUp={commit}
          onPointerCancel={() => setDrag(null)}
          onKeyUp={commit}
          aria-valuetext={tr('ctl.seekValue', { current: formatTime(drag ?? readPosition()), total: formatTime(duration) })}
        />
      </div>
      {times === 'sides' ? (
        <span className={cx(time, 'w-10 shrink-0')}>{formatTime(duration)}</span>
      ) : (
        <div className={cx('mt-2 flex justify-between', time)}>
          <span ref={elapsed}>0:00</span>
          <span>{formatTime(duration)}</span>
        </div>
      )}
    </div>
  )
}
