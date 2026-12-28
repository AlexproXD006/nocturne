import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Pause, Play, Repeat, Repeat1, Shuffle, SkipBack, SkipForward, Volume, Volume1, Volume2, VolumeX } from 'lucide-react'
import { useT } from '../i18n'
import { playback } from '../services'
import { readPosition, useFrame } from '../hooks/useClock'
import { useHasNowPlaying, useNowDuration, useNowPositionTick, useNowRepeat, useNowShuffle, useNowStatus, useNowVolume, useIsRemote } from '../hooks/useNowPlaying'
import { formatTime } from '../lib/format'
import { onIos } from '../lib/ios'
import { setText, toHalfPixel } from '../lib/paint'
import { IconButton, cx } from './common'

/** Seek bar that animates smoothly from the engine clock; dragging previews without seeking. */
export function SeekBar({ compact = false, below = false, className }: { compact?: boolean; /** The times under the line instead of beside it. */ below?: boolean; className?: string }): ReactNode {
  const t = useT()
  const duration = useNowDuration()
  const seek = playback.seek
  const playing = useNowStatus() === 'playing'
  const inputRef = useRef<HTMLInputElement>(null)
  const elapsedRef = useRef<HTMLSpanElement>(null)
  const [drag, setDrag] = useState<number | null>(null)
  const dragRef = useRef<number | null>(null)
  dragRef.current = drag

  const paint = (pos: number): void => {
    const el = inputRef.current
    if (!el) return
    const at = duration > 0 ? Math.min(1, pos / duration) : 0
    el.style.setProperty('--fill', `${toHalfPixel(at, el.clientWidth) * 100}%`)
    if (dragRef.current === null) el.value = String(pos)
    if (elapsedRef.current) setText(elapsedRef.current, formatTime(pos))
  }

  useFrame(() => paint(dragRef.current ?? readPosition()), playing || drag !== null)
  // Paint once when paused/duration changes.
  useNowPositionTick() // subscribe so we re-render on discrete seeks
  useEffect(() => {
    paint(dragRef.current ?? readPosition())
  })

  const commit = (): void => {
    if (dragRef.current !== null) seek(dragRef.current)
    setDrag(null)
  }

  return (
    <div className={cx('flex w-full items-center gap-3 text-xs text-fg-muted tabular-nums', below && 'flex-wrap justify-between gap-y-1', className)}>
      {!compact && <span ref={elapsedRef} className={below ? 'order-2' : 'w-10 shrink-0 text-right'}>0:00</span>}
      <input
        ref={inputRef}
        type="range"
        className={cx('range', below ? 'basis-full' : 'flex-1')}
        aria-label={t('ctl.seek')}
        min={0}
        max={duration || 0}
        step={0.1}
        defaultValue={0}
        disabled={duration <= 0}
        onPointerDown={() => setDrag(Number(inputRef.current?.value ?? 0))}
        onChange={(e) => {
          const v = Number(e.currentTarget.value)
          if (dragRef.current !== null) setDrag(v)
          else seek(v) // keyboard
        }}
        onPointerUp={commit}
        onPointerCancel={() => setDrag(null)}
        onKeyUp={commit}
        aria-valuetext={t('ctl.seekValue', { current: formatTime(drag ?? readPosition()), total: formatTime(duration) })}
      />
      {!compact && <span className={below ? 'order-3' : 'w-10 shrink-0'}>{formatTime(duration)}</span>}
    </div>
  )
}

export function TransportControls({ size = 'md' }: { size?: 'md' | 'lg' }): ReactNode {
  const t = useT()
  const status = useNowStatus()
  const shuffle = useNowShuffle()
  const repeat = useNowRepeat()
  const hasQueue = useHasNowPlaying()
  const p = (): typeof playback => playback
  const playing = status === 'playing' || status === 'buffering' || status === 'loading'
  const big = size === 'lg'

  return (
    <div className={cx('flex shrink-0 items-center', big ? 'w-full max-w-md justify-between' : 'gap-1')}>
      <IconButton label={shuffle ? t('ctl.shuffleOff') : t('ctl.shuffleOn')} active={shuffle} onClick={() => p().setShuffle(!shuffle)} size={big ? 'lg' : 'md'} className={big ? undefined : 'max-lg:hidden'}>
        <Shuffle className={big ? 'h-6 w-6' : 'h-[18px] w-[18px]'} />
      </IconButton>
      <IconButton label={t('ctl.previous')} disabled={!hasQueue} onClick={() => void p().previous()} size={big ? 'lg' : 'md'}>
        <SkipBack className={big ? 'h-8 w-8' : 'h-5 w-5'} fill="currentColor" />
      </IconButton>
      <button
        type="button"
        aria-label={playing ? t('ctl.pause') : t('ctl.play')}
        disabled={!hasQueue}
        onClick={() => p().toggle()}
        className={cx('g-play play-dot no-drag', big ? 'h-[72px] w-[72px]' : 'mx-1 h-11 w-11')}
      >
        {status === 'loading' || status === 'buffering' ? (
          <span className={cx('animate-spin rounded-full border-2 border-black/25 border-t-black', big ? 'h-7 w-7' : 'h-5 w-5')} />
        ) : playing ? (
          <Pause className={big ? 'h-8 w-8' : 'h-5 w-5'} fill="currentColor" />
        ) : (
          <Play className={cx('is-play', big ? 'h-8 w-8' : 'h-5 w-5')} fill="currentColor" />
        )}
      </button>
      <IconButton label={t('ctl.next')} disabled={!hasQueue} onClick={() => void p().next()} size={big ? 'lg' : 'md'}>
        <SkipForward className={big ? 'h-8 w-8' : 'h-5 w-5'} fill="currentColor" />
      </IconButton>
      <IconButton
        label={repeat === 'off' ? t('ctl.repeatOn') : repeat === 'all' ? t('ctl.repeatOne') : t('ctl.repeatOff')}
        active={repeat !== 'off'}
        onClick={() => p().cycleRepeat()}
        size={big ? 'lg' : 'md'}
        className={big ? undefined : 'max-lg:hidden'}
      >
        {repeat === 'one' ? <Repeat1 className={big ? 'h-6 w-6' : 'h-[18px] w-[18px]'} /> : <Repeat className={big ? 'h-6 w-6' : 'h-[18px] w-[18px]'} />}
      </IconButton>
    </div>
  )
}

/**
 * Volume of whatever is playing: the local player, or the controlled Connect device. iOS does not let a page change
 * its own volume (that is what the side buttons are for): only the mute button there.
 */
export function VolumeControl({ className, width = 'w-24' }: { className?: string; width?: string }): ReactNode {
  const t = useT()
  const { volume, muted } = useNowVolume()
  const slider = useIsRemote() || !onIos()
  const setVolume = playback.setVolume
  const toggleMute = playback.toggleMute
  const v = muted ? 0 : volume
  const Icon = v === 0 ? VolumeX : v < 0.34 ? Volume : v < 0.67 ? Volume1 : Volume2
  return (
    <div className={cx('flex items-center gap-1', className)}>
      <IconButton label={muted ? t('ctl.unmute') : t('ctl.mute')} onClick={toggleMute} size="sm">
        <Icon className="h-[18px] w-[18px]" />
      </IconButton>
      {slider && (
        <input
          type="range"
          className={cx('range', width)}
          aria-label={t('ctl.volume')}
          min={0}
          max={1}
          step={0.01}
          value={v}
          style={{ ['--fill' as string]: `${v * 100}%` }}
          onChange={(e) => setVolume(Number(e.currentTarget.value))}
          onWheel={(e) => setVolume(volume + (e.deltaY < 0 ? 0.05 : -0.05))}
        />
      )}
    </div>
  )
}
