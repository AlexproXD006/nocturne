import { useEffect, type ReactNode } from 'react'
import { Loader2, SlidersHorizontal, Mic2 } from 'lucide-react'
import { useStems, stemsMixerKind, useStemsEnabled } from '../stemsService'
import { karaokeReady, MIXER_STEMS, mixerReady, type MixerStem } from '../lib/stems'
import { cx } from './common'
import { useT, type MessageKey } from '../i18n'

const LABEL: Record<MixerStem, MessageKey> = {
  vocals: 'stems.vocals',
  drums: 'stems.drums',
  bass: 'stems.bass',
  other: 'stems.other'
}

/**
 * Fullscreen player: "Mixer" toggle (web / desktop / iOS: 4 faders + mute/solo) or, on Android,
 * the "Karaoke (no vocals)" switch. Renders nothing until the track's stems are ready.
 */
export function StemMixerPanel({ trackId, className }: { trackId: string; className?: string }): ReactNode {
  const tr = useT()
  const enabled = useStemsEnabled()
  const info = useStems((s) => s.info[trackId])
  const refresh = useStems((s) => s.refresh)
  const status = useStems((s) => (s.mixerTrackId === trackId ? s.mixerStatus : 'off'))
  const kind = stemsMixerKind(info)

  useEffect(() => {
    if (enabled && !useStems.getState().info[trackId]) void refresh(trackId)
  }, [enabled, trackId, refresh])

  // While it is playing the switch stays, even if the track is being separated again (full stems).
  const ready = kind === 'karaoke' ? karaokeReady(info) : mixerReady(info)
  if (!enabled || (!ready && status === 'off')) return null
  const on = status === 'on' || status === 'loading'
  const toggle = (): void => {
    const st = useStems.getState()
    if (on) st.disableMixer()
    else void st.enableMixer(trackId, kind)
  }
  const label = kind === 'karaoke' ? tr('stems.karaoke') : tr('stems.mixer')

  return (
    <div className={cx('flex w-full flex-col gap-3', className)} data-testid="stem-mixer">
      <button
        type="button"
        onClick={toggle}
        aria-pressed={on}
        className={cx(
          'inline-flex h-9 items-center gap-2 self-center rounded-full px-4 text-sm font-semibold transition',
          on ? 'bg-accent text-ink-950' : 'bg-white/10 text-fg hover:bg-white/15'
        )}
      >
        {status === 'loading' ? <Loader2 className="h-4 w-4 animate-spin" /> : kind === 'karaoke' ? <Mic2 className="h-4 w-4" /> : <SlidersHorizontal className="h-4 w-4" />}
        {label}
      </button>
      {status === 'loading' && (
        <p role="status" className="text-center text-xs text-fg-muted">
          {tr('stems.mixerLoading')}
        </p>
      )}
      {status === 'error' && (
        <p role="alert" className="text-center text-xs text-[#ff8b8f]">
          {tr('stems.mixerError')}
        </p>
      )}
      {kind === 'karaoke' && on && status === 'on' && <p className="text-center text-xs text-fg-muted">{tr('stems.karaokeHint')}</p>}
      {kind === 'mixer' && status === 'on' && <Faders />}
    </div>
  )
}

function Faders(): ReactNode {
  const tr = useT()
  const mixer = useStems((s) => s.mixer)
  const setFader = useStems((s) => s.setFader)
  const toggleMute = useStems((s) => s.toggleMute)
  const toggleSolo = useStems((s) => s.toggleSolo)
  const reset = useStems((s) => s.resetMixer)
  const chip = 'relative inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-bold transition after:absolute after:-inset-1.5'
  return (
    <div role="group" aria-label={tr('stems.panel')} className="g-fs-panel rounded-[18px] bg-black/25 p-3 backdrop-blur-md">
      <ul className="flex flex-col gap-2">
        {MIXER_STEMS.map((n) => {
          const c = mixer[n]
          const name = tr(LABEL[n])
          return (
            <li key={n} className="flex items-center gap-3">
              <span className="w-24 shrink-0 truncate text-xs font-medium sm:w-28">{name}</span>
              <input
                type="range"
                min={0}
                max={100}
                step={1}
                value={Math.round(c.gain * 100)}
                aria-label={tr('stems.fader', { name })}
                onChange={(e) => setFader(n, Number(e.target.value) / 100)}
                style={{ ['--fill' as string]: `${c.gain * 100}%` }}
                className="range min-w-0 flex-1"
              />
              <button
                type="button"
                aria-label={tr('stems.mute', { name })}
                aria-pressed={c.mute}
                onClick={() => toggleMute(n)}
                className={cx(chip, c.mute ? 'bg-[#e5484d] text-white' : 'bg-white/10 text-fg-muted hover:text-fg')}
              >
                M
              </button>
              <button
                type="button"
                aria-label={tr('stems.solo', { name })}
                aria-pressed={c.solo}
                onClick={() => toggleSolo(n)}
                className={cx(chip, c.solo ? 'bg-accent text-ink-950' : 'bg-white/10 text-fg-muted hover:text-fg')}
              >
                S
              </button>
            </li>
          )
        })}
      </ul>
      <button type="button" onClick={reset} className="text-action mt-3 !text-[13px]">
        {tr('stems.reset')}
      </button>
    </div>
  )
}
