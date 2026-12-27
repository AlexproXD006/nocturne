import { useEffect, useRef, useState, type ReactNode } from 'react'
import { AudioLines, ChevronDown, MonitorSpeaker, MoreHorizontal, SlidersHorizontal, Smartphone } from 'lucide-react'
import type { Track } from '../api/types'
import { platform, playback, useConnect, usePlayer, useSession } from '../services'
import { useIsRemote, useNowStatus, useNowTrack, useRemoteName } from '../hooks/useNowPlaying'
import { useDevicesUi } from './Devices'
import { useUi } from '../store/ui'
import { accentRgb, prefersReducedMotion, useSettings, VISUALIZERS } from '../store/settings'
import { clearAccent, isClearTheme } from '../lib/clearGlass'
import { usePalette } from '../hooks/useAccent'
import { useCoverGestures } from '../hooks/useCoverGestures'
import { useField } from '../hooks/useField'
import { useMedia } from '../hooks/useMedia'
import { useBeatVar } from '../hooks/usePulse'
import { useTrackClip } from '../hooks/useTrackClip'
import { mixerReady } from '../lib/stems'
import { pickImage } from '../lib/url'
import { FALLBACK_ACCENT, paletteAccent } from '../lib/color'
import { showFullscreenBackdrop } from '../lib/adaptive'
import { planMix } from '../player/automix'
import { peekNext } from '../player/queue'
import { useNav } from '../store/nav'
import { useStems, useStemsEnabled } from '../stemsService'
import { isStreamed } from '../lib/streamed'
import { artistNames } from '../lib/format'
import { AdaptiveBackdrop } from './AdaptiveBackdrop'
import { StemMixerPanel } from './StemMixerPanel'
import { Artwork, IconButton, LikeButton, cx } from './common'
import { SourceBadge } from './SourceBadge'
import { TransportControls, VolumeControl } from './controls'
import { LyricNow } from './LyricNow'
import { LyricsView } from './LyricsView'
import { useMenu } from './Menu'
import { QueuePanel } from './QueuePanel'
import { SleepTimerButton } from './SleepTimer'
import { TogetherBadge } from './Together'
import { TrackMenu } from './trackMenu'
import { VideoPane } from './VideoPane'
import { Visualizer } from './Visualizer'
import { WaveSeek } from './Wave'
import { useT } from '../i18n'

type View = 'lyrics' | 'queue' | 'mixer'

/** Room for the cover beside the rest. The same query lays out `.fs` in nocturne.css. */
const WIDE = '(min-width: 1024px), (min-width: 640px) and (orientation: landscape) and (max-height: 560px)'

/** The next song and how it will come in. Opens the queue. */
function NextCard({ track, onOpen }: { track: Track; onOpen: () => void }): ReactNode {
  const tr = useT()
  const local = usePlayer((s) => peekNext(s.queue)?.track)
  const remote = useIsRemote()
  const automix = useSettings((s) => s.automix)
  if (remote || !local) return null
  const plan = automix ? planMix(track.sound, local.sound) : null
  const how = !plan ? artistNames(local.artists) : tr(plan.beat > 0 ? 'fs.inBeat' : 'fs.mixes', { count: Math.max(1, Math.round(plan.seconds)) })
  return (
    <button type="button" onClick={onOpen} className="fs-next">
      <Artwork images={local.artwork} size={48} className="h-12 w-12 shrink-0" rounded="rounded-[10px]" />
      <span className="min-w-0">
        <span className="block truncate text-sm font-semibold">{tr('hero.next', { title: local.title })}</span>
        {how && <span className="block truncate text-[13px] text-fg-muted">{how}</span>}
      </span>
    </button>
  )
}

/**
 * The song across the whole screen: its cover, and beside it (below, on a phone) a field in the colour of the cover
 * with the lyrics, the queue or the mixer and the controls. A phone starts with the cover alone and the line being sung.
 */
export function FullscreenPlayer(): ReactNode {
  const tr = useT()
  const track = useNowTrack()
  const remote = useIsRemote()
  const remoteName = useRemoteName()
  const connected = useConnect((s) => s.active)
  const setFullscreen = useUi((s) => s.setFullscreen)
  const visualizer = useSettings((s) => s.visualizer)
  const lyricsOn = useSettings((s) => s.lyrics)
  const update = useSettings((s) => s.update)
  const reduced = prefersReducedMotion(useSettings((s) => s.motion))
  const status = useNowStatus()
  const go = useNav((s) => s.go)
  const theme = useSettings((s) => s.theme)
  const accentSource = useSettings((s) => s.adaptive.accentSource)
  const adaptive = showFullscreenBackdrop(theme)
  const stemsOn = useStemsEnabled()
  const field = useField(track?.artwork)
  // Always the artwork colour here; the Adaptive theme's accent source picks which one.
  const coverPalette = usePalette(pickImage(track?.artwork, 120))
  // Clear Glass: the accent is the theme's own (cover colour by default, lifted to stay visible on this always-dark
  // screen), so the whole app pulses in one colour.
  const preset = useSettings((s) => (isClearTheme(s.theme) ? accentRgb(s.accent) : null))
  const clearFromCover = useSettings((s) => s.clear.accentFromCover)
  const presetRgb = preset ? (([r, g, b]) => ({ r: r!, g: g!, b: b! }))(preset.split(' ').map(Number)) : null
  const accent =
    isClearTheme(theme)
      ? clearAccent({ preset: presetRgb, cover: paletteAccent(coverPalette, accentSource), fromCover: clearFromCover, scheme: 'dark' })
      : (paletteAccent(coverPalette, adaptive ? accentSource : 'vibrant') ?? FALLBACK_ACCENT)
  const videoCap = useSession((s) => s.server?.capabilities?.youtubeVideo === true)
  const videoOn = useUi((s) => s.videoOn)
  const setVideoOn = useUi((s) => s.setVideoOn)
  const setVideoFull = useUi((s) => s.setVideoFull)
  const [idle, setIdle] = useState(false)
  const [view, setView] = useState<View | null>(null)
  const wide = useMedia(WIDE)
  const screen = useRef<HTMLDivElement>(null)
  const cover = useRef<HTMLDivElement>(null)
  const { menu, open, close: closeMenu } = useMenu()
  useBeatVar(cover, status === 'playing', !reduced)
  const idleTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const close = (): void => setFullscreen(false)
  const gestures = useCoverGestures(screen, { close, next: () => void playback.next(), previous: () => void playback.previous() })

  useEffect(() => {
    void platform.window?.setFullscreen(true)
    return () => void platform.window?.setFullscreen(false)
  }, [])

  useEffect(() => {
    if (!track) setFullscreen(false)
  }, [track, setFullscreen])

  const clip = useTrackClip(track)
  const hasVideo = videoCap && (isStreamed(track) || clip)
  const stems = useStems((s) => (track ? s.info[track.id] : undefined))
  const mixerOn = useStems((s) => track !== null && s.mixerTrackId === track.id && s.mixerStatus !== 'off')
  const showVideo = hasVideo && videoOn
  // The next track may have none.
  useEffect(() => {
    if (!showVideo) setVideoFull(false)
  }, [showVideo, setVideoFull])
  // Separated from its sheet: the faders are here.
  useEffect(() => {
    if (mixerOn) setView('mixer')
  }, [mixerOn])

  const wake = (): void => {
    setIdle(false)
    clearTimeout(idleTimer.current)
    idleTimer.current = setTimeout(() => setIdle(true), 3500)
  }
  useEffect(() => {
    wake()
    return () => clearTimeout(idleTimer.current)
  }, [])

  if (!track) return null
  const artist = track.artists[0]
  const streamed = isStreamed(track)
  const canMix = stemsOn && !remote && !streamed
  const wanted = view === 'mixer' && !canMix ? null : view
  const shown: View | null = wanted ?? (wide ? (lyricsOn ? 'lyrics' : 'queue') : null)
  /** On a phone the chip that is on goes back to the cover. */
  const pick = (v: View): void => setView(!wide && shown === v ? null : v)
  const openMixer = (): void => {
    if (mixerOn || mixerReady(stems)) pick('mixer')
    else useStems.getState().openSheet(track)
  }

  const chip = (v: View, label: string, onClick = () => pick(v)): ReactNode => (
    <button type="button" aria-pressed={shown === v} onClick={onClick} className="chip fs-chip">
      {label}
    </button>
  )
  const views = (
    <div className="fs-views" role="group" aria-label={tr('fs.views')}>
      {chip('lyrics', tr('fs.lyrics'))}
      {chip('queue', tr('app.queue'))}
      {canMix && chip('mixer', tr('fs.mix'), openMixer)}
      {hasVideo && (
        <button type="button" aria-pressed={videoOn} aria-label={tr(videoOn ? 'video.hide' : 'video.show')} onClick={() => setVideoOn(!videoOn)} className="chip fs-chip">
          {tr('fs.video')}
        </button>
      )}
      {!wide && <TogetherBadge className="fs-chip" />}
      {!wide && connected && (
        <button type="button" aria-label={tr('player.devices')} onClick={() => useDevicesUi.getState().show('sheet')} className={cx('chip fs-chip', remote ? 'text-accent' : 'fs-device')}>
          <MonitorSpeaker />
          {remote && <span className="max-w-28 truncate">{remoteName}</span>}
        </button>
      )}
    </div>
  )
  const more = (
    <IconButton
      label={tr('tl.more', { title: track.title })}
      size="lg"
      className="text-fg"
      onClick={() => {
        const r = screen.current?.querySelector('[data-more]')?.getBoundingClientRect()
        if (r) open(r.right - 208, r.bottom + 6)
      }}
    >
      <MoreHorizontal className="h-6 w-6" data-more />
    </IconButton>
  )

  return (
    <div
      ref={screen}
      role="dialog"
      aria-modal="true"
      aria-label={tr('fs.nowPlaying')}
      onPointerMove={wake}
      onPointerDown={wake}
      className={cx('fs fs-open field fade-up', shown && !wide && 'fs-reading', showVideo && 'fs-watching', idle && 'cursor-none')}
      style={{ ...field, ['--accent-rgb' as string]: `${accent.r} ${accent.g} ${accent.b}` }}
    >
      {/* Behind the cover too: a video leaves part of it in sight. */}
      {adaptive && <AdaptiveBackdrop variant="embedded" />}
      <div ref={cover} className="fs-cover" {...(showVideo ? {} : gestures)}>
        {showVideo ? (
          <VideoPane key={track.id} track={track} controlsHidden={idle} />
        ) : (
          <Artwork images={track.artwork} size={640} eager alt={tr('page.artwork', { title: track.title })} className="fs-art" rounded="" />
        )}
      </div>

      <div className="fs-side">
        {visualizer !== 'none' && (
          <div aria-hidden className="fs-visual">
            <Visualizer accent={accent} style={visualizer} reduced={reduced} />
          </div>
        )}

        <header className="fs-top drag">
          {wide ? (
            <>
              {views}
              <div className="no-drag flex shrink-0 items-center gap-1">
                <VolumeControl width="w-24" className="fs-volume mr-2 max-xl:hidden" />
                <SleepTimerButton />
                <TogetherBadge className="fs-chip mx-1" />
                {connected && (
                  <button type="button" aria-label={tr('player.devices')} onClick={() => useDevicesUi.getState().show('sheet')} className="chip fs-chip mx-1">
                    {remote ? <MonitorSpeaker /> : platform.kind === 'android' || platform.kind === 'ios' ? <Smartphone /> : <MonitorSpeaker />}
                    <span className={cx('max-w-36 truncate', !remote && 'max-2xl:hidden')}>{remoteName ?? tr('dev.thisPc')}</span>
                  </button>
                )}
                <IconButton label={tr('fs.close')} onClick={close} className="-mr-2 text-fg">
                  <ChevronDown className="h-6 w-6" />
                </IconButton>
              </div>
            </>
          ) : (
            <>
              <IconButton label={tr('fs.close')} size="lg" onClick={close} className="-ml-3.5 text-fg">
                <ChevronDown className="h-7 w-7" />
              </IconButton>
              {shown && (
                <button type="button" onClick={() => setView(null)} aria-label={tr('fs.song')} className="flex min-w-0 flex-1 items-center gap-3 px-2 text-left">
                  <Artwork images={track.artwork} size={44} className="h-11 w-11 shrink-0" rounded="rounded-[10px]" />
                  <span className="min-w-0">
                    <span className="block truncate text-[15px] font-semibold">{track.title}</span>
                    <span className="block truncate text-[13px] text-fg-muted">{artistNames(track.artists)}</span>
                  </span>
                </button>
              )}
              <div className="-mr-3 flex shrink-0 items-center">
                <SleepTimerButton />
                {more}
              </div>
            </>
          )}
        </header>

        {shown && (
          <section className={cx('fs-body', shown === 'queue' && 'fs-queue')} aria-label={shown === 'lyrics' ? tr('app.lyrics') : shown === 'queue' ? tr('app.queue') : tr('fs.mix')}>
            {shown === 'lyrics' && <LyricsView track={track} size="lg" />}
            {shown === 'queue' && <QueuePanel />}
            {shown === 'mixer' && (
              <div className="flex h-full items-center overflow-y-auto">
                <StemMixerPanel trackId={track.id} className="max-w-xl" />
              </div>
            )}
          </section>
        )}

        <div className="fs-foot">
          {(wide || !shown) && (
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0">
                <h1 className="fs-title">{track.title}</h1>
                <p className="mt-1 flex items-center gap-2 text-base text-fg-muted md:text-lg">
                  <SourceBadge track={track} />
                  {artist && !streamed ? (
                    <button
                      type="button"
                      onClick={() => {
                        close()
                        go({ name: 'artist', id: artist.id })
                      }}
                      className="min-w-0 truncate hover:text-fg hover:underline"
                    >
                      {artistNames(track.artists)}
                    </button>
                  ) : (
                    <span className="min-w-0 truncate">{artistNames(track.artists)}</span>
                  )}
                </p>
              </div>
              <div className="-mr-2.5 flex shrink-0 items-center">
                <LikeButton trackId={track.id} serverValue={track.liked} size="md" />
                {wide && more}
              </div>
            </div>
          )}
          {!shown && <LyricNow track={track} onOpen={() => setView('lyrics')} />}
          <WaveSeek times="below" height={wide ? 'h-16' : shown ? 'h-10' : 'h-14'} />
          <div className="fs-controls">
            <TransportControls size="lg" />
            {wide && <NextCard track={track} onOpen={() => setView('queue')} />}
          </div>
          {/* A phone only needs this slider while it controls another device: its own keys do the rest. */}
          {!wide && remote && <VolumeControl width="w-full" className="w-full" />}
          {!wide && views}
        </div>
      </div>
      {menu && (
        <TrackMenu
          track={track}
          x={menu.x}
          y={menu.y}
          onClose={closeMenu}
          onLeave={close}
          extra={[
            {
              label: tr('eq.open'),
              icon: <SlidersHorizontal />,
              onSelect: () => {
                close()
                go({ name: 'equalizer' })
              }
            },
            {
              label: tr('fs.visualizer', { name: tr(VISUALIZERS.find((v) => v.id === visualizer)!.labelKey) }),
              icon: <AudioLines />,
              onSelect: () => update({ visualizer: VISUALIZERS[(VISUALIZERS.findIndex((v) => v.id === visualizer) + 1) % VISUALIZERS.length]!.id })
            }
          ]}
        />
      )}
    </div>
  )
}
