import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Maximize2, Minimize2 } from 'lucide-react'
import type { Track, TrackVideo } from '../api/types'
import { api } from '../services'
import { useNowStatus } from '../hooks/useNowPlaying'
import { readPosition } from '../hooks/useClock'
import { useUi } from '../store/ui'
import { abrStall, abrStart, abrTick, ceilingIndex, clipTime, needsRefresh, readNetwork, syncStep, type VideoQuality } from '../lib/videoSync'
import { Artwork, IconButton, cx } from './common'
import { SeekBar, TransportControls } from './controls'
import { useT } from '../i18n'

const TICK_MS = 500
/** Minimum time between corrective seeks, so a slow link does not seek forever (user jumps skip it). */
const SEEK_COOLDOWN_MS = 3000
const USER_JUMP_S = 3
const MAX_SEEK_LEAD_S = 3
/** A rendition that shows nothing for this long is too heavy for the link. */
const START_TIMEOUT_MS = 8000
/** Consecutive load failures before giving up (URLs are renewed on each one). */
const MAX_ERRORS = 2

/**
 * The YouTube clip of the current track. Muted and video-only: the player keeps producing the sound
 * and stays the clock, so showing, hiding or losing the video never touches the audio.
 */
export function VideoPane({ track, controlsHidden }: { track: Track; controlsHidden: boolean }): ReactNode {
  const tr = useT()
  const full = useUi((s) => s.videoFull)
  const setVideoFull = useUi((s) => s.setVideoFull)
  const playing = useNowStatus() === 'playing'
  const [info, setInfo] = useState<TrackVideo | null>(null)
  const [idx, setIdx] = useState(0)
  const [quality, setQuality] = useState<VideoQuality>('auto')
  const [failed, setFailed] = useState(false)
  const [shown, setShown] = useState(false)
  const [reload, setReload] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const abr = useRef(abrStart(0))
  const errors = useRef(0)
  const started = useRef(false)
  const loadedAt = useRef(0)
  const seek = useRef({ at: 0, lead: 0 })

  const ceiling = useCallback(
    (v: TrackVideo): number =>
      Math.max(0, ceilingIndex(v.renditions, { boxHeightPx: box.current?.clientHeight ?? 0, dpr: window.devicePixelRatio, net: readNetwork(), quality })),
    [quality]
  )
  const ceilingRef = useRef(ceiling)
  ceilingRef.current = ceiling

  useEffect(() => {
    const ctl = new AbortController()
    api
      .trackVideo(track.id, ctl.signal)
      .then((v) => {
        if (ctl.signal.aborted) return
        if (v.renditions.length === 0) return setFailed(true)
        abr.current = abrStart(performance.now())
        setIdx(ceilingRef.current(v))
        setInfo(v)
      })
      .catch(() => !ctl.signal.aborted && setFailed(true))
    return () => ctl.abort()
  }, [track.id, reload])

  // A bigger box or another quality choice applies at once, unless the link already forced a downgrade.
  useEffect(() => {
    if (info && (quality !== 'auto' || abr.current.downgrades === 0)) setIdx(ceiling(info))
  }, [full, quality, info, ceiling])

  const src = info?.renditions[idx]?.url
  useEffect(() => {
    started.current = false
    loadedAt.current = performance.now()
  }, [src])

  useEffect(() => {
    const el = video.current
    if (!el || !src) return
    const sync = (): void => {
      if (document.hidden || !playing || clipTime(info?.sync, readPosition()) < 0) el.pause()
      else if (el.paused) void el.play().catch(() => undefined)
    }
    const onVisible = (): void => {
      loadedAt.current = performance.now()
      if (!document.hidden && info && needsRefresh(info.expiresAt, Date.now())) setReload((n) => n + 1)
      sync()
    }
    sync()
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [playing, src, info])

  useEffect(() => {
    if (!info || !src) return
    const timer = setInterval(() => {
      const el = video.current
      if (!el || document.hidden) return
      const now = performance.now()
      if (playing && !started.current && now - loadedAt.current > START_TIMEOUT_MS && idx > 0) {
        abr.current = { stalls: [], since: now, downgrades: abr.current.downgrades + 1 }
        setIdx(idx - 1)
        return
      }
      if (el.readyState < 1 || el.seeking) return
      const pos = clipTime(info.sync, readPosition())
      if (pos < 0) {
        // The song starts before the clip does: wait on its first frame.
        if (!el.paused) el.pause()
        if (el.currentTime > 0.05) el.currentTime = 0
        return
      }
      if (playing && el.paused) void el.play().catch(() => undefined)
      if (Number.isFinite(el.duration) && pos >= el.duration) return // the song outlasts the clip
      const step = syncStep(el.currentTime, pos)
      if (step.seek === null) el.playbackRate = step.rate
      else if (now - seek.current.at > SEEK_COOLDOWN_MS || Math.abs(el.currentTime - pos) > USER_JUMP_S) {
        seek.current.at = now
        el.playbackRate = 1
        el.currentTime = step.seek + (playing ? seek.current.lead : 0)
      }
      if (playing && started.current) {
        const up = abrTick(abr.current, idx, ceiling(info), now)
        abr.current = up.state
        if (up.next !== null) setIdx(up.next)
      }
    }, TICK_MS)
    return () => clearInterval(timer)
  }, [info, src, idx, playing, ceiling])

  // Keep the screen on while watching (best effort: not every WebView has it).
  useEffect(() => {
    if (!playing || !src || !('wakeLock' in navigator)) return
    let lock: WakeLockSentinel | null = null
    let live = true
    const take = (): void => {
      if (document.hidden) return
      navigator.wakeLock.request('screen').then(
        (l) => {
          if (live) lock = l
          else void l.release()
        },
        () => undefined
      )
    }
    take()
    document.addEventListener('visibilitychange', take)
    return () => {
      live = false
      document.removeEventListener('visibilitychange', take)
      void lock?.release().catch(() => undefined)
    }
  }, [playing, src])

  const onWaiting = (): void => {
    if (!started.current || !playing || document.hidden || video.current?.seeking) return
    const r = abrStall(abr.current, idx, performance.now())
    abr.current = r.state
    if (r.next !== null) setIdx(r.next)
  }

  const onError = (): void => {
    if (++errors.current > MAX_ERRORS) setFailed(true)
    else setReload((n) => n + 1)
  }

  return (
    <div
      ref={box}
      className={cx('overflow-hidden bg-black', full ? 'fixed inset-0 z-[60]' : 'relative aspect-video w-full rounded-[18px] shadow-[0_30px_90px_-20px_rgba(0,0,0,0.75)]')}
    >
      {!shown && <Artwork images={track.artwork} size={640} className="absolute inset-0 h-full w-full opacity-40 blur-xl" rounded="" />}
      {src && !failed && (
        <video
          ref={video}
          src={src}
          muted
          playsInline
          preload="auto"
          disablePictureInPicture
          aria-label={tr('video.label', { title: track.title })}
          className="relative h-full w-full object-contain"
          onLoadedMetadata={(e) => {
            seek.current.at = performance.now()
            e.currentTarget.currentTime = Math.max(0, clipTime(info?.sync, readPosition()))
          }}
          onSeeked={() => {
            // The audio moved on while the seek was loading: aim that much ahead next time.
            seek.current.lead = Math.min(MAX_SEEK_LEAD_S, (performance.now() - seek.current.at) / 1000)
          }}
          onLoadedData={() => setShown(true)}
          onPlaying={() => {
            started.current = true
            errors.current = 0
            setShown(true)
          }}
          onWaiting={onWaiting}
          onError={onError}
        />
      )}
      {(failed || !shown) && (
        <p role="status" className="absolute inset-0 grid place-items-center px-6 text-center text-sm text-white/80">
          {tr(failed ? 'video.unavailable' : 'video.loading')}
        </p>
      )}
      <div
        className={cx(
          'absolute top-0 right-0 z-10 flex items-center gap-1 p-2 transition-opacity duration-300',
          full && 'pt-[max(0.5rem,env(safe-area-inset-top))] pr-[max(0.5rem,env(safe-area-inset-right))]',
          controlsHidden && 'pointer-events-none opacity-0'
        )}
      >
        {info && !failed && (
          <select
            aria-label={tr('video.quality')}
            value={quality}
            onChange={(e) => setQuality(e.target.value === 'auto' ? 'auto' : (Number(e.target.value) as VideoQuality))}
            className="rounded-full bg-black/60 px-3 py-1.5 text-xs text-white"
          >
            <option value="auto">{tr('video.auto', { quality: `${info.renditions[idx]?.height ?? ''}p` })}</option>
            {info.renditions.map((r) => (
              <option key={r.height} value={r.height}>{`${r.height}p`}</option>
            ))}
          </select>
        )}
        <IconButton label={tr(full ? 'video.exitFull' : 'video.full')} onClick={() => setVideoFull(!full)} className="bg-black/60 text-white">
          {full ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
        </IconButton>
      </div>
      {full && (
        <div
          className={cx(
            'g-ctl absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-black/80 to-transparent px-6 pt-10 pb-[max(1.5rem,env(safe-area-inset-bottom))] transition-opacity duration-300',
            controlsHidden && 'pointer-events-none opacity-0'
          )}
        >
          <SeekBar />
          <div className="mt-2 flex justify-center">
            <TransportControls size="lg" />
          </div>
        </div>
      )}
    </div>
  )
}
