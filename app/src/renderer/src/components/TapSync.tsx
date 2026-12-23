import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ChevronLeft, ChevronRight, Minus, Pause, Play, Plus, RotateCcw, SkipForward, Undo2, X } from 'lucide-react'
import type { Track } from '../api/types'
import { describeError } from '../api/errors'
import { artistNames } from '../lib/format'
import { readPosition, useFrame } from '../hooks/useClock'
import { useNowPositionTick, useNowStatus, useNowTrack } from '../hooks/useNowPlaying'
import { patchCachedOffset } from '../hooks/useLyrics'
import { api, playback, useSession, usePlayer } from '../services'
import { waitUntilPlaying } from '../player/playFrom'
import { useTapSync, type TapSyncRequest, type TapSyncTrack } from '../store/tapSync'
import { useUi } from '../store/ui'
import { useOverlay } from '../hooks/useOverlay'
import { saveUserLyrics } from '../pages/admin/lyrics/files'
import { Button } from '../pages/admin/ui'
import { clearDraft, loadDraft, saveDraft } from '../lyrics/syncDraft'
import {
  FINE_STEP_MS,
  UNDO_REWIND_MS,
  finalize,
  formatTenths,
  isDone,
  lineAt,
  newTapState,
  nudgeLine,
  parseClock,
  setLineTime,
  skip,
  stampedCount,
  tap,
  toLrc,
  undo,
  withOffset,
  type SyncLine,
  type TapState
} from '../lyrics/tapSync'
import { formatTime } from '../lib/format'
import { ConfirmDialog } from './ConfirmDialog'
import { cx } from './common'
import { useT } from '../i18n'

type Phase = 'resume' | 'intro' | 'sync' | 'tune'

/** Renders the sync screen requested through `useTapSync` (mounted once in App). */
export function TapSyncHost(): ReactNode {
  const req = useTapSync((s) => s.req)
  const close = useTapSync((s) => s.close)
  if (!req) return null
  return <TapSyncScreen key={`${req.track.id}:${req.mode}`} req={req} onClose={close} />
}

function isFullTrack(t: TapSyncTrack): t is Track {
  return typeof t.duration === 'number' && Array.isArray(t.artwork) && t.album !== undefined
}

/** Starts (or seeks) playback of the track being synced using the app's own player. Resolves once it plays. */
function useSyncPlayer(track: TapSyncTrack): { startAt(ms: number): Promise<boolean> } {
  const nowId = useNowTrack()?.id
  const nowRef = useRef(nowId)
  nowRef.current = nowId
  const full = useRef<Track | null>(isFullTrack(track) ? track : null)

  const startAt = useCallback(
    async (ms: number): Promise<boolean> => {
      const seconds = Math.max(0, ms / 1000)
      if (nowRef.current === track.id) {
        playback.seek(seconds)
        if (usePlayer.getState().status !== 'playing') playback.play()
        return true
      }
      try {
        full.current ??= await api.track(track.id)
        await playback.playTracks([full.current], 0, null)
      } catch {
        return false
      }
      if (seconds > 0) {
        // The engine ignores seeks until the new source plays: wait for it (max ~5 s).
        await waitUntilPlaying()
        playback.seek(seconds)
      }
      return true
    },
    [track.id]
  )
  return { startAt }
}

const bigBtn = 'h-12 min-w-[3rem] px-4 text-[15px] sm:h-11'

function TapSyncScreen({ req, onClose }: { req: TapSyncRequest; onClose: () => void }): ReactNode {
  const tr = useT()
  const trackId = req.track.id
  const persists = req.mode === 'sync'
  const publishCap = useSession((s) => s.server?.capabilities?.lyricsPublish === true)
  const status = useNowStatus()
  const nowId = useNowTrack()?.id
  const positionSec = useNowPositionTick()
  const playing = nowId === trackId && (status === 'playing' || status === 'buffering')
  const player = useSyncPlayer(req.track)

  const draft = useMemo(() => (persists ? loadDraft(trackId) : null), [persists, trackId])
  const initialTune = useMemo(() => (req.mode === 'tune' ? withOffset(req.lines ?? [], req.offsetMs ?? 0) : []), [req])
  const [phase, setPhase] = useState<Phase>(req.mode === 'tune' ? 'tune' : draft ? 'resume' : 'intro')
  const [state, setState] = useState<TapState>(() => newTapState(req.texts ?? []))
  const stateRef = useRef(state)
  stateRef.current = state
  const [tuned, setTuned] = useState<SyncLine[]>(initialTune)
  const [offsetMs, setOffsetMs] = useState(0)
  const [startText, setStartText] = useState('0:00')
  const [startBad, setStartBad] = useState(false)
  const [confirm, setConfirm] = useState<'restart' | 'discard' | null>(null)
  const [publish, setPublish] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const tapRef = useRef<HTMLButtonElement>(null)
  const durationMs = (req.track.duration ?? usePlayer.getState().duration ?? 0) * 1000

  const total = state.lines.length
  const dirty = phase === 'tune' && (req.mode === 'sync' || offsetMs !== 0 || tuned.some((l, i) => l.time !== initialTune[i]?.time))

  // --- persistence (crash safety) -------------------------------------------------
  useEffect(() => {
    if (!persists || (phase !== 'sync' && phase !== 'tune')) return
    if (phase === 'sync') saveDraft({ trackId, phase, lines: state.lines, cursor: state.cursor, offsetMs: 0 })
    else saveDraft({ trackId, phase, lines: tuned, cursor: tuned.length, offsetMs })
  }, [persists, phase, trackId, state, tuned, offsetMs])

  // --- actions --------------------------------------------------------------------
  const goTune = useCallback(
    (lines: TapState['lines']) => {
      playback.pause()
      setTuned(finalize(lines, durationMs))
      setOffsetMs(0)
      setPhase('tune')
    },
    [durationMs]
  )

  const doTap = useCallback(() => {
    const s = stateRef.current
    if (isDone(s)) return
    const next = tap(s, readPosition() * 1000)
    stateRef.current = next
    setState(next)
    if (isDone(next)) goTune(next.lines)
  }, [goTune])

  const doSkip = (): void => {
    const next = skip(stateRef.current)
    stateRef.current = next
    setState(next)
    if (isDone(next)) goTune(next.lines)
    tapRef.current?.focus()
  }

  const doUndo = (): void => {
    const r = undo(stateRef.current, readPosition() * 1000)
    stateRef.current = r.state
    setState(r.state)
    if (r.seekMs !== null) playback.seek(r.seekMs / 1000)
    tapRef.current?.focus()
  }

  const back5 = (): void => {
    playback.seek(Math.max(0, readPosition() - 5))
    tapRef.current?.focus()
  }

  const togglePlay = (): void => {
    if (playing) playback.pause()
    else if (nowId === trackId) playback.play()
    else void player.startAt(Math.max(0, readPosition() * 1000))
    tapRef.current?.focus()
  }

  const begin = async (fromMs: number): Promise<void> => {
    setPhase('sync')
    const ok = await player.startAt(fromMs)
    if (!ok) useUi.getState().toast(tr('sync.loadFailed'), 'error')
  }

  const startFresh = (): void => {
    const ms = parseClock(startText)
    if (ms === null) {
      setStartBad(true)
      return
    }
    void begin(ms)
  }

  const restart = (): void => {
    const fresh = newTapState(state.lines.map((l) => l.text))
    stateRef.current = fresh
    setState(fresh)
    clearDraft(trackId)
    setConfirm(null)
    void player.startAt(0)
  }

  const continueDraft = (): void => {
    if (!draft) return
    if (draft.phase === 'tune') {
      setTuned(draft.lines)
      setOffsetMs(draft.offsetMs)
      setPhase('tune')
      return
    }
    const next: TapState = { lines: draft.lines, cursor: draft.cursor }
    stateRef.current = next
    setState(next)
    const last = [...draft.lines.slice(0, draft.cursor)].reverse().find((l) => l.time !== null)?.time ?? 0
    void begin(Math.max(0, last - UNDO_REWIND_MS))
  }

  const requestClose = (): void => {
    if (phase === 'tune' && req.mode === 'tune' && dirty) setConfirm('discard')
    else onClose()
  }
  const requestCloseRef = useRef(requestClose)
  requestCloseRef.current = requestClose
  useOverlay(requestClose)

  // --- keyboard: Space / Enter tap while syncing; Escape closes ---------------------
  useEffect(() => {
    const isTapKey = (e: globalThis.KeyboardEvent): boolean => e.key === ' ' || e.key === 'Enter' || e.code === 'Space'
    const interactive = (t: EventTarget | null): boolean => {
      const el = t as HTMLElement | null
      if (!el || el === tapRef.current) return false
      return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'BUTTON' || el.tagName === 'A' || el.isContentEditable
    }
    const down = (e: globalThis.KeyboardEvent): void => {
      if (document.querySelector('[role="dialog"][aria-modal="true"]:not([data-tapsync])')) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        requestCloseRef.current()
        return
      }
      if (phase !== 'sync' || !isTapKey(e) || e.altKey || e.ctrlKey || e.metaKey || interactive(e.target)) return
      e.preventDefault()
      e.stopImmediatePropagation()
      if (!e.repeat) doTap()
    }
    const up = (e: globalThis.KeyboardEvent): void => {
      // Stops the focused tap button from also "clicking" on key release.
      if (phase === 'sync' && isTapKey(e) && !interactive(e.target)) e.preventDefault()
    }
    window.addEventListener('keydown', down, true)
    window.addEventListener('keyup', up, true)
    return () => {
      window.removeEventListener('keydown', down, true)
      window.removeEventListener('keyup', up, true)
    }
  }, [phase, doTap])

  useEffect(() => {
    if (phase === 'sync') tapRef.current?.focus()
  }, [phase])

  // --- save ----------------------------------------------------------------------
  const save = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      if (req.offsetMs) {
        await api.setLyricsOffset(trackId, 0).catch(() => undefined)
        patchCachedOffset(trackId, 0)
      }
      await saveUserLyrics(trackId, 'lrc', toLrc(tuned, offsetMs), 'tap-sync')
    } catch (err) {
      setError(tr('sync.saveFailed', { error: describeError(err) }))
      setBusy(false)
      return
    }
    clearDraft(trackId)
    const ui = useUi.getState()
    ui.toast(tr('sync.saved', { title: req.track.title }))
    if (publish && publishCap) {
      try {
        await api.publishLyricsToLrclib(trackId)
        ui.toast(tr('sync.published'))
      } catch (err) {
        ui.toast(tr('sync.publishFailed', { error: describeError(err) }), 'error')
      }
    }
    onClose()
  }

  const artist = artistNames(req.track.artists)
  const title = phase === 'tune' ? tr('sync.tuneTitle') : tr('sync.title')

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-tapsync=""
      data-testid="tap-sync"
      className="fixed inset-0 z-[105] flex flex-col bg-ink-950 text-fg"
      style={{ paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)' }}
    >
      <header className="flex items-center gap-3 px-3 py-2 sm:px-5">
        <button
          type="button"
          aria-label={tr('sync.close')}
          title={tr('sync.close')}
          onClick={requestClose}
          className="no-drag inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/[0.08] text-fg-muted transition hover:bg-white/[0.14] hover:text-fg active:scale-95"
        >
          <X className="h-5 w-5" />
        </button>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold">{title}</p>
          <p className="truncate text-[13px] text-fg-muted">
            {req.track.title}
            {artist ? ` · ${artist}` : ''}
          </p>
        </div>
        {phase === 'sync' && (
          <div className="text-right">
            <p className="text-sm font-semibold tabular-nums" aria-live="polite" data-testid="sync-progress">
              {tr('sync.progress', { n: Math.min(state.cursor + 1, total), total })}
            </p>
            <p className="text-[12px] text-fg-subtle tabular-nums">{tr('sync.now', { time: formatTime(positionSec) })}</p>
          </div>
        )}
      </header>

      {phase === 'sync' && (
        <div className="mx-3 h-1 overflow-hidden rounded-full bg-white/10 sm:mx-5" aria-hidden>
          <div className="h-full bg-accent transition-[width] duration-200" style={{ width: `${total ? (state.cursor / total) * 100 : 0}%` }} />
        </div>
      )}

      {phase === 'resume' && draft && (
        <Centered>
          <h2 className="text-2xl font-extrabold tracking-tight">{tr('sync.resumeTitle')}</h2>
          <p className="mt-2 text-fg-muted">
            {tr('sync.resumeBody', { done: draft.phase === 'tune' ? draft.lines.length : draft.cursor, total: draft.lines.length })}
          </p>
          <div className="mt-6 flex flex-wrap justify-center gap-3">
            <Button variant="primary" className={bigBtn} onClick={continueDraft} autoFocus>
              {tr('sync.resume')}
            </Button>
            <Button
              className={bigBtn}
              onClick={() => {
                clearDraft(trackId)
                setPhase('intro')
              }}
            >
              {tr('sync.startOver')}
            </Button>
          </div>
        </Centered>
      )}

      {phase === 'intro' && (
        <Centered>
          <h2 className="text-2xl font-extrabold tracking-tight">{tr('sync.introTitle')}</h2>
          <p className="mt-2 max-w-md text-fg-muted">{tr('sync.introBody')}</p>
          <p className="mt-2 text-sm text-fg-subtle tabular-nums">{tr('sync.progress', { n: 1, total })}</p>
          <label className="mt-6 flex items-center gap-3 text-sm text-fg-muted">
            {tr('sync.startAt')}
            <input
              value={startText}
              inputMode="numeric"
              aria-invalid={startBad || undefined}
              onChange={(e) => {
                setStartText(e.target.value)
                setStartBad(false)
              }}
              onKeyDown={(e: KeyboardEvent) => {
                if (e.key === 'Enter') startFresh()
              }}
              className="w-24 rounded-xl border border-line bg-ink-900 px-3 py-2 text-center text-[15px] tabular-nums outline-none focus:border-accent/70"
            />
          </label>
          {startBad && (
            <p role="alert" className="mt-2 text-[13px] text-[#ffcf8f]">
              {tr('sync.startAtBad')}
            </p>
          )}
          <Button variant="primary" className={cx(bigBtn, 'mt-6 px-10')} onClick={startFresh} disabled={total === 0} autoFocus>
            <Play className="h-4 w-4" fill="currentColor" /> {tr('sync.start')}
          </Button>
        </Centered>
      )}

      {phase === 'sync' && (
        <>
          <SyncStage state={state} />
          <footer className="space-y-3 px-3 pb-4 pt-2 sm:px-5">
            <button
              ref={tapRef}
              type="button"
              aria-label={tr('sync.tapLabel')}
              data-testid="sync-tap"
              onPointerDown={(e: PointerEvent) => {
                if (e.button !== 0 && e.pointerType === 'mouse') return
                e.preventDefault()
                doTap()
              }}
              onClick={(e) => {
                // Keyboard / assistive-technology activation (pointer taps are handled on pointerdown).
                if (e.detail === 0) doTap()
              }}
              className="no-drag flex h-28 w-full touch-manipulation select-none flex-col items-center justify-center rounded-3xl bg-accent text-ink-950 shadow-lg shadow-black/40 outline-none transition-transform active:scale-[0.98] focus-visible:ring-4 focus-visible:ring-white/50 sm:h-32"
            >
              <span className="text-3xl font-black tracking-wider">{tr('sync.tap')}</span>
              <span className="mt-1 hidden text-[13px] font-medium opacity-70 sm:block">{tr('sync.tapHint')}</span>
            </button>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button className={bigBtn} icon={<Undo2 />} onClick={doUndo} disabled={state.cursor === 0}>
                {tr('sync.undo')}
              </Button>
              <Button className={bigBtn} icon={<ChevronLeft />} onClick={back5}>
                {tr('sync.back5')}
              </Button>
              <Button className={bigBtn} icon={playing ? <Pause /> : <Play />} onClick={togglePlay}>
                {playing ? tr('sync.pause') : tr('sync.play')}
              </Button>
              <Button className={bigBtn} icon={<SkipForward />} onClick={doSkip}>
                {tr('sync.skip')}
              </Button>
              <Button className={bigBtn} icon={<RotateCcw />} onClick={() => setConfirm('restart')}>
                {tr('sync.restart')}
              </Button>
              <Button className={bigBtn} icon={<ChevronRight />} onClick={() => goTune(stateRef.current.lines)} disabled={stampedCount(state) === 0}>
                {tr('sync.finish')}
              </Button>
            </div>
          </footer>
        </>
      )}

      {phase === 'tune' && (
        <TuneView
          lines={tuned}
          setLines={setTuned}
          offsetMs={offsetMs}
          setOffsetMs={setOffsetMs}
          playing={playing}
          onPreview={(ms) => void player.startAt(ms)}
          onToggle={() => (playing ? playback.pause() : void player.startAt(Math.max(0, readPosition() * 1000)))}
          footer={
            <div className="space-y-3 border-t border-white/10 px-3 py-3 sm:px-5">
              {publishCap && (
                <label className="flex items-start gap-3 text-sm">
                  <input type="checkbox" checked={publish} onChange={(e) => setPublish(e.target.checked)} className="mt-1 h-5 w-5 accent-[var(--color-accent)]" />
                  <span>
                    <span className="font-semibold">{tr('sync.publish')}</span>
                    <span className="mt-0.5 block text-[13px] text-fg-muted">{tr('sync.publishNote')}</span>
                  </span>
                </label>
              )}
              <p role="alert" className={cx('text-sm text-[#ff9b9b]', !error && 'sr-only')}>
                {error ?? ''}
              </p>
              <div className="flex justify-end gap-2">
                <Button className={bigBtn} onClick={requestClose} disabled={busy}>
                  {tr('common.cancel')}
                </Button>
                <Button variant="primary" className={bigBtn} busy={busy} onClick={() => void save()} disabled={tuned.length === 0}>
                  {tr('sync.save')}
                </Button>
              </div>
            </div>
          }
        />
      )}

      {confirm === 'restart' && (
        <ConfirmDialog title={tr('sync.restartQ')} message={tr('sync.restartMsg')} confirmLabel={tr('sync.restartConfirm')} onConfirm={restart} onClose={() => setConfirm(null)} />
      )}
      {confirm === 'discard' && (
        <ConfirmDialog
          title={tr('sync.discardQ')}
          message={tr('sync.discardMsg')}
          tone="danger"
          confirmLabel={tr('sync.discard')}
          onConfirm={onClose}
          onClose={() => setConfirm(null)}
        />
      )}
    </div>,
    document.body
  )
}

function Centered({ children }: { children: ReactNode }): ReactNode {
  return <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 text-center">{children}</div>
}

/** The line waiting for its tap, big, with the lines before (dim) and after it. */
function SyncStage({ state }: { state: TapState }): ReactNode {
  const tr = useT()
  const { lines, cursor } = state
  const prev = lines[cursor - 1]
  const next = lines.slice(cursor + 1, cursor + 4)
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-hidden px-5 text-center" data-testid="sync-stage">
      <p className="h-7 max-w-3xl truncate text-base text-fg/35" aria-label={tr('sync.previous')} data-testid="sync-prev">
        {prev?.text ?? ''}
      </p>
      <p className="max-w-3xl text-[clamp(1.6rem,6vw,3.4rem)] font-extrabold leading-tight tracking-tight" data-testid="sync-current">
        {lines[cursor]?.text ?? ''}
      </p>
      <ul className="mt-2 space-y-1 text-fg/45" data-testid="sync-next">
        {next.map((l, i) => (
          <li key={cursor + 1 + i} className={cx('max-w-3xl truncate', i === 0 ? 'text-xl' : i === 1 ? 'text-lg opacity-70' : 'text-base opacity-45')}>
            {l.text}
          </li>
        ))}
      </ul>
    </div>
  )
}

function Step({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }): ReactNode {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="no-drag inline-flex h-10 w-10 shrink-0 touch-manipulation items-center justify-center rounded-full bg-white/[0.08] text-fg transition hover:bg-white/[0.16] active:scale-90"
    >
      {children}
    </button>
  )
}

/** Time chip: click does nothing, dragging sideways moves the line (6 px = 0.1 s), arrow keys step by 0.1 s. */
function Scrub({ ms, label, onSet, estimated }: { ms: number; label: string; onSet: (ms: number) => void; estimated: boolean }): ReactNode {
  const drag = useRef<{ x: number; t: number } | null>(null)
  return (
    <button
      type="button"
      aria-label={label}
      data-testid="sync-time"
      onPointerDown={(e) => {
        drag.current = { x: e.clientX, t: ms }
        e.currentTarget.setPointerCapture?.(e.pointerId)
      }}
      onPointerMove={(e) => {
        const d = drag.current
        if (d) onSet(d.t + Math.round((e.clientX - d.x) / 6) * FINE_STEP_MS)
      }}
      onPointerUp={() => (drag.current = null)}
      onPointerCancel={() => (drag.current = null)}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault()
          onSet(ms + (e.key === 'ArrowLeft' ? -FINE_STEP_MS : FINE_STEP_MS))
        }
      }}
      className={cx(
        'no-drag h-10 min-w-[4.5rem] shrink-0 cursor-ew-resize touch-none select-none rounded-full bg-ink-800 px-3 text-sm font-semibold tabular-nums',
        estimated ? 'text-[#ffc15e]' : 'text-fg'
      )}
    >
      {estimated ? '≈ ' : ''}
      {formatTenths(ms)}
    </button>
  )
}

function TuneView({
  lines,
  setLines,
  offsetMs,
  setOffsetMs,
  playing,
  onPreview,
  onToggle,
  footer
}: {
  lines: SyncLine[]
  setLines: (fn: (l: SyncLine[]) => SyncLine[]) => void
  offsetMs: number
  setOffsetMs: (v: number) => void
  playing: boolean
  onPreview: (ms: number) => void
  onToggle: () => void
  footer: ReactNode
}): ReactNode {
  const tr = useT()
  const [active, setActive] = useState(-1)
  const rows = useRef<Array<HTMLLIElement | null>>([])
  const shown = useMemo(() => withOffset(lines, offsetMs), [lines, offsetMs])

  useFrame(() => {
    const i = lineAt(shown, readPosition() * 1000)
    setActive((p) => (p === i ? p : i))
  }, playing)
  useEffect(() => {
    if (playing && active >= 0) rows.current[active]?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
  }, [active, playing])

  const offsetLabel = `${offsetMs > 0 ? '+' : offsetMs < 0 ? '−' : ''}${(Math.abs(offsetMs) / 1000).toFixed(1)} s`

  return (
    <>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2 sm:px-5">
        <p className="min-w-0 flex-1 basis-60 text-[13px] text-fg-muted">{tr('sync.tuneHint')}</p>
        <div className="flex items-center gap-2" role="group" aria-label={tr('sync.allLines')}>
          <span className="text-[13px] text-fg-muted">{tr('sync.allLines')}</span>
          <Step label={tr('sync.allEarlier')} onClick={() => setOffsetMs(offsetMs - FINE_STEP_MS)}>
            <Minus className="h-4 w-4" />
          </Step>
          <span className="min-w-[3.5rem] text-center text-sm font-semibold tabular-nums" data-testid="sync-global">
            {offsetLabel}
          </span>
          <Step label={tr('sync.allLater')} onClick={() => setOffsetMs(offsetMs + FINE_STEP_MS)}>
            <Plus className="h-4 w-4" />
          </Step>
        </div>
        <Button className="h-10" icon={playing ? <Pause /> : <Play />} onClick={onToggle}>
          {playing ? tr('sync.pause') : tr('sync.play')}
        </Button>
      </div>
      <ul className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain px-2 pb-2 sm:px-4" data-testid="sync-tune-list">
        {shown.map((l, i) => {
          const base = lines[i]!
          return (
            <li
              key={i}
              ref={(el) => {
                rows.current[i] = el
              }}
              data-active={i === active || undefined}
              className={cx('flex flex-col gap-1 rounded-xl px-2 py-1.5 sm:flex-row sm:items-center sm:gap-3', i === active ? 'bg-accent/15 ring-1 ring-accent/50' : 'hover:bg-white/[0.04]')}
            >
              <div className="order-2 flex shrink-0 items-center gap-1.5 sm:order-1">
                <Step label={tr('sync.earlier', { n: i + 1 })} onClick={() => setLines((ls) => nudgeLine(ls, i, -FINE_STEP_MS))}>
                  <Minus className="h-4 w-4" />
                </Step>
                <Scrub
                  ms={l.time ?? 0}
                  label={tr('sync.scrub', { n: i + 1 })}
                  estimated={Boolean(base.estimated)}
                  onSet={(ms) => setLines((ls) => setLineTime(ls, i, ms - offsetMs))}
                />
                <Step label={tr('sync.later', { n: i + 1 })} onClick={() => setLines((ls) => nudgeLine(ls, i, FINE_STEP_MS))}>
                  <Plus className="h-4 w-4" />
                </Step>
              </div>
              <button
                type="button"
                aria-label={tr('sync.preview', { n: i + 1 })}
                title={base.estimated ? tr('sync.estimated') : undefined}
                onClick={() => onPreview((l.time ?? 0) - 1000)}
                className={cx('no-drag order-1 min-h-10 min-w-0 flex-1 rounded-lg px-2 text-left text-[15px] sm:order-2', i === active ? 'font-semibold text-fg' : 'text-fg/80 hover:text-fg')}
              >
                {l.text || <span className="text-fg/35">♪</span>}
              </button>
            </li>
          )
        })}
      </ul>
      {footer}
    </>
  )
}
