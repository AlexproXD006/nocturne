import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Clapperboard, Download, Loader2, Music, Share2 } from 'lucide-react'
import { ApiError } from '../api/errors'
import type { TrackSnippet } from '../api/types'
import { useT, type MessageKey } from '../i18n'
import { loadMoonLoop } from '../lib/brandMark'
import { canEncodeVideo, encodeVideo } from '../lib/encodeVideo'
import { formatTime } from '../lib/format'
import { ensureCardFonts, loadCardImage } from '../lib/lyricCard'
import { CLIP_FPS, CLIP_MAX_S, type LyricClip } from '../lib/lyricClip'
import { VIDEO_SIZE, lyricVideo, type DrawFrame } from '../lib/lyricVideo'
import { beatEnvelope, pulseMap } from '../player/pulse'
import { api, platform, useSession } from '../services'
import { prefersReducedMotion, useSettings } from '../store/settings'
import { useUi } from '../store/ui'

export type ClipKind = 'video' | 'audio'

/** A chosen line that is sung too far from the others, and the second it starts at. */
export interface StrayLine {
  text: string
  at: number
}

interface Made {
  snippet: TrackSnippet
  blob: Blob
  url: string
}

type Work = { step: 'idle' } | { step: 'rendering' } | { step: 'drawing'; done: number } | { step: 'sending' } | { step: 'ready'; made: Made }

const soft = 'btn btn-quiet !flex-1'
const strong = 'btn btn-main !flex-1'

function canShareFile(blob: Blob, filename: string): boolean {
  if (platform.kind === 'desktop') return false
  if (platform.kind !== 'web') return true
  return typeof navigator.canShare === 'function' && navigator.canShare({ files: [new File([blob], filename, { type: blob.type })] })
}

/** The chosen lines as a video like those of the player (drawn here, the server adds the song), or their sound alone. */
export function LyricClipPanel({
  kind,
  trackId,
  title,
  artist,
  clip,
  coverUrl,
  stray = [],
  onDropStray
}: {
  kind: ClipKind
  trackId: string
  title: string
  artist: string
  clip: LyricClip | null
  coverUrl?: string
  /** What to leave out when the clip is too long. */
  stray?: StrayLine[]
  onDropStray?: () => void
}): ReactNode {
  const tr = useT()
  const toast = useUi((s) => s.toast)
  const reduced = prefersReducedMotion(useSettings((s) => s.motion))
  const serverDraws = useSession((s) => s.server?.capabilities?.clipRender === true)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const job = useRef<AbortController | null>(null)
  const [draw, setDraw] = useState<{ paint: DrawFrame } | null>(null)
  const [work, setWork] = useState<Work>({ step: 'idle' })
  const made = work.step === 'ready' ? work.made : null

  const seconds = clip?.seconds ?? 0
  const problem = !clip
    ? tr('clip.noTimes')
    : seconds > CLIP_MAX_S
      ? tr('clip.tooLong', { n: Math.ceil(seconds), max: CLIP_MAX_S })
      : kind === 'video' && !serverDraws && !canEncodeVideo()
        ? tr('clip.unsupported')
        : null
  const usable = problem === null

  useEffect(() => () => job.current?.abort(), [])
  useEffect(() => {
    if (made) return () => URL.revokeObjectURL(made.url)
    return undefined
  }, [made])

  useEffect(() => {
    if (kind !== 'video' || !usable || !clip) return
    let alive = true
    void Promise.all([loadCardImage(coverUrl), loadMoonLoop(), ensureCardFonts()]).then(([cover, moon]) => {
      if (!alive) return
      const map = pulseMap()
      const beat = map?.trackId === trackId ? (t: number) => beatEnvelope(map, clip.start + t) : undefined
      setDraw({ paint: lyricVideo({ title, artist, clip, cover, moon, beat }) })
    })
    return () => {
      alive = false
    }
  }, [kind, usable, clip, coverUrl, trackId, title, artist])

  // The preview runs in a loop while nothing else is going on.
  const idle = work.step === 'idle'
  useEffect(() => {
    const ctx = canvasRef.current?.getContext('2d')
    if (!ctx || !draw || !idle) return
    if (reduced) {
      draw.paint(ctx, seconds / 2)
      return
    }
    const began = performance.now()
    let frame = 0
    const tick = (now: number): void => {
      draw.paint(ctx, (Math.max(0, now - began) / 1000) % seconds)
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [draw, idle, reduced, seconds])

  /** Null when it can't: this device draws it then, if it knows how. */
  const drawnByServer = async (of: LyricClip, signal: AbortSignal): Promise<TrackSnippet | null> => {
    setWork({ step: 'rendering' })
    try {
      return await api.renderClip(trackId, { ...of, title, artist }, signal)
    } catch (err) {
      if (signal.aborted || !canEncodeVideo()) throw err
      return null
    }
  }

  const create = async (): Promise<void> => {
    if (!clip) return
    const ctl = new AbortController()
    job.current = ctl
    const range = { start: clip.start, seconds }
    try {
      let snippet: TrackSnippet
      const drawn = kind === 'video' && serverDraws ? await drawnByServer(clip, ctl.signal) : null
      if (drawn) snippet = drawn
      else if (kind === 'video') {
        if (!draw) return
        setWork({ step: 'drawing', done: 0 })
        const { blob, codec, fps } = await encodeVideo({
          width: VIDEO_SIZE.w,
          height: VIDEO_SIZE.h,
          fps: CLIP_FPS,
          seconds,
          draw: draw.paint,
          signal: ctl.signal,
          onProgress: (done) => setWork((w) => (w.step === 'drawing' && Math.floor(w.done * 100) === Math.floor(done * 100) ? w : { step: 'drawing', done }))
        })
        setWork({ step: 'sending' })
        snippet = await api.trackSnippet(trackId, { format: 'mp4', ...range, fps, codec }, blob, ctl.signal)
      } else {
        setWork({ step: 'sending' })
        snippet = await api.trackSnippet(trackId, { format: 'mp3', ...range }, undefined, ctl.signal)
      }
      const res = await fetch(snippet.url, { signal: ctl.signal })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const blob = new Blob([await res.arrayBuffer()], { type: snippet.mimeType })
      ctl.signal.throwIfAborted()
      setWork({ step: 'ready', made: { snippet, blob, url: URL.createObjectURL(blob) } })
    } catch (err) {
      if (ctl.signal.aborted) return
      const code = err instanceof ApiError ? err.serverCode : undefined
      toast(tr(code === 'not_ready' ? 'clip.notReady' : 'clip.failed'), 'error')
      setWork({ step: 'idle' })
    }
  }

  const cancel = (): void => {
    job.current?.abort()
    setWork({ step: 'idle' })
  }

  const hand = async (intent: 'save' | 'share'): Promise<void> => {
    if (!made) return
    const { snippet, blob } = made
    try {
      // The apps hand the link to the system, which keeps the file with the other downloads.
      if (intent === 'save' && platform.kind !== 'web') await platform.openExternal(snippet.url)
      else if ((await platform.saveOrShareImage(blob, snippet.filename, { intent, title })) === 'saved') toast(tr('clip.saved'))
    } catch {
      toast(tr(intent === 'share' ? 'clip.shareFailed' : 'clip.failed'), 'error')
    }
  }

  if (seconds > CLIP_MAX_S && stray.length > 0 && onDropStray) {
    return (
      <div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-5 pt-6 pb-5">
        <p className="text-center text-sm text-fg-muted">{tr('clip.stray', { count: stray.length, max: CLIP_MAX_S })}</p>
        <ul className="flex flex-col gap-2">
          {stray.map((l) => (
            <li key={l.at} className="flex items-baseline gap-3 rounded-[14px] bg-white/[0.07] px-4 py-3">
              <span className="text-sm text-fg-muted tabular-nums">{formatTime(l.at)}</span>
              <span className="min-w-0 font-semibold">{l.text}</span>
            </li>
          ))}
        </ul>
        <button type="button" onClick={onDropStray} className="btn btn-main">
          {tr('clip.dropStray', { count: stray.length })}
        </button>
      </div>
    )
  }
  if (problem) return <p className="px-6 py-14 text-center text-sm text-fg-muted">{problem}</p>

  const working = work.step === 'rendering' || work.step === 'drawing' || work.step === 'sending'
  const label = work.step === 'drawing' ? tr('clip.drawing', { n: Math.floor(work.done * 100) }) : work.step === 'sending' ? tr('clip.sending') : work.step === 'rendering' ? tr('clip.rendering') : null
  const length = tr('clip.length', { n: Math.round(seconds) })
  const Icon = kind === 'video' ? Clapperboard : Music
  const makeKey: MessageKey = `clip.make.${kind}`

  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-y-auto px-5 py-4">
        {kind === 'video' && !made && (
          <canvas
            ref={canvasRef}
            width={VIDEO_SIZE.w / 2}
            height={VIDEO_SIZE.h / 2}
            role="img"
            aria-label={tr('clip.preview', { title })}
            className="h-auto max-h-[54vh] w-auto max-w-full rounded-[14px] bg-ink-900 shadow-lg shadow-black/50"
          />
        )}
        {kind === 'video' && made && (
          <video
            src={made.url}
            controls
            playsInline
            aria-label={tr('clip.ready.video', { title })}
            className="max-h-[54vh] w-auto max-w-full rounded-[14px] shadow-lg shadow-black/50"
          />
        )}
        {kind === 'audio' && (
          <div className="flex w-full flex-col items-center gap-3 py-8 text-center">
            {coverUrl && <img src={coverUrl} alt="" className="h-40 w-40 rounded-[14px] object-cover shadow-lg shadow-black/50" />}
            <div>
              <p className="font-semibold">{title}</p>
              <p className="text-sm text-fg-muted">{artist}</p>
            </div>
            {made && <audio src={made.url} controls aria-label={tr('clip.ready.audio', { title })} className="w-full" />}
          </div>
        )}
        {!made && (
          <p className="text-center text-xs text-fg-muted">
            {length}. {tr(kind === 'video' ? 'clip.videoInfo' : 'clip.audioInfo')}
          </p>
        )}
      </div>

      <div className="flex flex-col gap-3 px-5 pt-1 pb-5">
        <p role="status" className={label ? 'flex items-center justify-center gap-2 text-sm text-fg-muted' : 'sr-only'}>
          {label && <Loader2 className="h-4 w-4 animate-spin" />}
          {label}
        </p>
        <div className="flex gap-2">
          {working ? (
            <button type="button" onClick={cancel} className={soft}>
              {tr('clip.cancel')}
            </button>
          ) : made ? (
            <>
              <button type="button" onClick={() => void hand('save')} className={canShareFile(made.blob, made.snippet.filename) ? soft : strong}>
                <Download className="h-4 w-4" /> {tr('clip.save')}
              </button>
              {canShareFile(made.blob, made.snippet.filename) && (
                <button type="button" onClick={() => void hand('share')} className={strong}>
                  <Share2 className="h-4 w-4" /> {tr('card.share')}
                </button>
              )}
            </>
          ) : (
            <button type="button" disabled={kind === 'video' && !draw} onClick={() => void create()} className={strong}>
              <Icon className="h-4 w-4" /> {tr(makeKey)}
            </button>
          )}
        </div>
      </div>
    </>
  )
}
