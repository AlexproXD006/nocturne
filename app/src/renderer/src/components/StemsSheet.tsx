import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Download, Layers, Loader2, Pause, Play, SlidersHorizontal } from 'lucide-react'
import { platform, usePlayer, useSession } from '../services'
import { stemsMixerKind, stemsNative, useStems } from '../stemsService'
import { useUi } from '../store/ui'
import { Modal } from './Modal'
import { cx } from './common'
import { djBadges, formatSize, isActiveStatus, karaokeReady, mixerReady, STEM_FORMATS, stemDownloadUrl, stemPlayUrl, zipDownloadUrl } from '../lib/stems'
import type { StemFile, StemFormat, StemName, StemsInfo, Track } from '../api/types'
import { useT, type MessageKey } from '../i18n'

const NAME_KEY: Record<StemName, MessageKey> = {
  vocals: 'stems.vocals',
  drums: 'stems.drums',
  bass: 'stems.bass',
  other: 'stems.other',
  instrumental: 'stems.instrumental'
}

/** Starts a browser/OS download of a signed URL (the server answers with Content-Disposition: attachment). */
export function startDownload(url: string): void {
  if (platform.kind === 'web') {
    const a = document.createElement('a')
    a.href = url
    a.rel = 'noopener'
    a.download = ''
    document.body.appendChild(a)
    a.click()
    a.remove()
    return
  }
  void platform.openExternal(url)
}

/** Renders the sheet for the globally selected track (mounted once in App). */
export function StemsHost(): ReactNode {
  const track = useStems((s) => s.sheetTrack)
  const close = useStems((s) => s.closeSheet)
  if (!track) return null
  return <StemsSheet key={track.id} track={track} onClose={close} />
}

export function StemsSheet({ track, onClose }: { track: Track; onClose: () => void }): ReactNode {
  const tr = useT()
  const info = useStems((s) => s.info[track.id])
  const busy = useStems((s) => s.busy[track.id] === true)
  const error = useStems((s) => s.error[track.id])
  const start = useStems((s) => s.start)
  const gpu = useSession((s) => s.server?.capabilities?.stemsGpu)
  const quick = useSession((s) => s.server?.capabilities?.stemsKaraoke === true) && stemsNative()
  const [format, setFormat] = useState<StemFormat>('flac')
  const [previewing, setPreviewing] = useState<StemName | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)

  useEffect(
    () => () => {
      audioRef.current?.pause()
      audioRef.current = null
    },
    []
  )

  const togglePreview = (file: StemFile): void => {
    if (previewing === file.name) {
      audioRef.current?.pause()
      setPreviewing(null)
      return
    }
    audioRef.current?.pause()
    // A preview must not play over the song: pause the player first.
    if (usePlayer.getState().status === 'playing') usePlayer.getState().pause()
    const a = audioRef.current ?? new Audio()
    audioRef.current = a
    a.src = stemPlayUrl(file)
    a.onended = () => setPreviewing(null)
    a.onerror = () => {
      setPreviewing(null)
      useUi.getState().toast(tr('stems.loadFailed'), 'error')
    }
    setPreviewing(file.name)
    void a.play().catch(() => setPreviewing(null))
  }

  const status = info?.status ?? 'none'
  const active = isActiveStatus(status)
  const artists = track.artists.map((a) => a.name).join(', ')
  const zip = info ? zipDownloadUrl(info, format) : null

  return (
    <Modal title={tr('stems.title')} description={`${track.title}${artists ? ` · ${artists}` : ''}`} onClose={onClose} size="md">
      <div className="flex flex-col gap-4 pb-3" data-testid="stems-sheet">
        {!info && !error && (
          <div className="flex items-center gap-2 text-sm text-fg-muted" role="status">
            <Loader2 className="h-4 w-4 animate-spin" /> {tr('stems.starting')}
          </div>
        )}

        {error && status !== 'ready' && !active && (
          <p role="alert" className="rounded-lg bg-[#e5484d]/12 px-3 py-2 text-sm text-[#ff8b8f]">
            {error.kind === 'rate' ? tr('stems.rate') : error.kind === 'unavailable' ? tr('stems.unavailable') : tr('stems.loadFailed')}
          </p>
        )}

        {info && (status === 'none' || status === 'failed') && (
          <div className="flex flex-col gap-3">
            {status === 'failed' ? (
              <p role="alert" className="rounded-lg bg-[#e5484d]/12 px-3 py-2 text-sm text-[#ff8b8f]">
                {tr('stems.failed', { error: info.error ?? '' })}
              </p>
            ) : (
              <p className="text-sm text-fg-muted">{tr(quick ? 'stems.introKaraoke' : 'stems.intro')}</p>
            )}
            {gpu === false && <p className="text-xs text-fg-muted">{tr('stems.cpu')}</p>}
            {typeof info.remaining === 'number' && <p className="text-xs text-fg-muted">{tr('stems.remaining', { count: info.remaining })}</p>}
            <button
              type="button"
              data-autofocus
              disabled={busy}
              onClick={() => void start(track.id)}
              className="inline-flex h-10 items-center justify-center gap-2 self-start rounded-full bg-accent px-5 text-sm font-semibold text-ink-950 hover:brightness-110 disabled:opacity-50"
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Layers className="h-4 w-4" />}
              {status === 'failed' ? tr('common.retry') : tr(quick ? 'stems.startKaraoke' : 'stems.start')}
            </button>
            {quick && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void start(track.id, true)}
                className="inline-flex h-10 items-center justify-center gap-2 self-start rounded-full bg-white/10 px-5 text-sm font-semibold hover:bg-white/15 disabled:opacity-50"
              >
                <SlidersHorizontal className="h-4 w-4" />
                {tr('stems.startMixer')}
              </button>
            )}
          </div>
        )}

        {active && info && <Progress info={info} />}

        {status === 'ready' && info && (
          <ReadyView
            track={track}
            info={info}
            format={format}
            setFormat={setFormat}
            previewing={previewing}
            onPreview={togglePreview}
            zip={zip}
            onClose={onClose}
          />
        )}
      </div>
    </Modal>
  )
}

function Progress({ info }: { info: StemsInfo }): ReactNode {
  const tr = useT()
  const pct = Math.max(0, Math.min(100, Math.round(info.progress || 0)))
  return (
    <div className="flex flex-col gap-2" role="status" aria-live="polite">
      <p className="text-sm font-medium">{info.status === 'queued' ? tr('stems.queued') : tr('stems.running', { pct })}</p>
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={info.status === 'queued' ? undefined : pct}
        className="h-2 overflow-hidden rounded-full bg-white/10"
      >
        <div className={cx('h-full rounded-full bg-accent transition-[width] duration-500', info.status === 'queued' && 'animate-pulse')} style={{ width: `${info.status === 'queued' ? 8 : Math.max(4, pct)}%` }} />
      </div>
      <p className="text-xs text-fg-muted">{tr('stems.keepOpen')}</p>
    </div>
  )
}

function Badges({ info }: { info: StemsInfo }): ReactNode {
  const tr = useT()
  const { bpm, key, camelot } = djBadges(info.dj)
  if (!bpm && !key && !camelot) return null
  const cls = 'rounded-full bg-white/10 px-2.5 py-1 text-xs font-semibold tabular-nums'
  return (
    <div className="flex flex-wrap gap-2" data-testid="stems-badges">
      {bpm && <span className={cls}>{tr('stems.bpm', { bpm })}</span>}
      {key && <span className={cls}>{tr('stems.key', { key })}</span>}
      {camelot && <span className={cx(cls, 'bg-accent/20 text-accent')}>{tr('stems.camelot', { code: camelot })}</span>}
    </div>
  )
}

function ReadyView({
  track,
  info,
  format,
  setFormat,
  previewing,
  onPreview,
  zip,
  onClose
}: {
  track: Track
  info: StemsInfo
  format: StemFormat
  setFormat: (f: StemFormat) => void
  previewing: StemName | null
  onPreview: (f: StemFile) => void
  zip: string | null
  onClose: () => void
}): ReactNode {
  const tr = useT()
  const nowId = usePlayer((s) => s.queue.items[s.queue.index]?.track.id)
  const enableMixer = useStems((s) => s.enableMixer)
  const setFullscreen = useUi((s) => s.setFullscreen)
  const karaoke = stemsMixerKind(info) === 'karaoke'
  const canMix = (karaoke ? karaokeReady(info) : mixerReady(info)) && nowId === track.id
  const start = useStems((s) => s.start)
  const busy = useStems((s) => s.busy[track.id] === true)
  return (
    <>
      <Badges info={info} />
      <ul className="flex flex-col gap-1.5" aria-label={tr('stems.title')}>
        {info.stems.map((f) => (
          <li key={f.name} className="flex items-center gap-3 rounded-xl bg-white/[0.05] px-3 py-2">
            <button
              type="button"
              aria-label={previewing === f.name ? tr('stems.stopPreview', { name: tr(NAME_KEY[f.name]) }) : tr('stems.preview', { name: tr(NAME_KEY[f.name]) })}
              onClick={() => onPreview(f)}
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/10 hover:bg-white/20"
            >
              {previewing === f.name ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
            </button>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{tr(NAME_KEY[f.name])}</p>
              <p className="text-xs text-fg-muted">{formatSize(f.size)}</p>
            </div>
            <button
              type="button"
              aria-label={tr('stems.download', { name: tr(NAME_KEY[f.name]) })}
              onClick={() => startDownload(stemDownloadUrl(f, format))}
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-white/10 hover:text-fg"
            >
              <Download className="h-4 w-4" />
            </button>
          </li>
        ))}
      </ul>

      <div className="flex flex-wrap items-center gap-3">
        <div role="radiogroup" aria-label={tr('stems.format')} className="g-seg flex gap-1 rounded-full bg-white/8 p-1">
          {STEM_FORMATS.map((f) => (
            <button
              key={f}
              type="button"
              role="radio"
              aria-checked={format === f}
              onClick={() => setFormat(f)}
              className={cx('rounded-full px-3 py-1 text-xs font-semibold uppercase', format === f ? 'bg-white/15 text-fg' : 'text-fg-muted')}
            >
              {f}
            </button>
          ))}
        </div>
        <button
          type="button"
          disabled={!zip}
          onClick={() => zip && startDownload(zip)}
          className="inline-flex h-10 items-center gap-2 rounded-full bg-accent px-4 text-sm font-semibold text-ink-950 hover:brightness-110 disabled:opacity-50"
        >
          <Download className="h-4 w-4" />
          {tr('stems.zip')}
        </button>
      </div>

      <div className="flex flex-col gap-1">
        <button
          type="button"
          disabled={!canMix}
          onClick={() => {
            void enableMixer(track.id)
            onClose()
            setFullscreen(true)
          }}
          className="inline-flex h-10 items-center gap-2 self-start rounded-full bg-white/10 px-4 text-sm font-semibold hover:bg-white/15 disabled:opacity-40"
        >
          <SlidersHorizontal className="h-4 w-4" />
          {karaoke ? tr('stems.karaoke') : tr('stems.mixerOpen')}
        </button>
        {!canMix && <p className="text-xs text-fg-muted">{tr('stems.mixerPlayFirst')}</p>}
      </div>
      {/* The quick karaoke separation has no instruments: offer the full one. */}
      {!mixerReady(info) && (
        <button
          type="button"
          disabled={busy}
          onClick={() => void start(track.id, true)}
          className="inline-flex h-10 items-center gap-2 self-start rounded-full bg-white/10 px-4 text-sm font-semibold hover:bg-white/15 disabled:opacity-40"
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Layers className="h-4 w-4" />}
          {tr('stems.full')}
        </button>
      )}
    </>
  )
}
