import { useEffect, useRef, type ReactNode } from 'react'
import { ListMusic, Maximize2, Mic2, MonitorSpeaker, Pause, Play, SkipForward } from 'lucide-react'
import { playback, useConnect, useTogether } from '../services'
import { useUi } from '../store/ui'
import { useHasNowPlaying, useIsRemote, useNowDuration, useNowStatus, useNowTrack } from '../hooks/useNowPlaying'
import { useNav } from '../store/nav'
import { readPosition, useFrame } from '../hooks/useClock'
import { Artwork, IconButton, LikeButton, cx } from './common'
import { SourceBadge } from './SourceBadge'
import { isStreamed } from '../lib/streamed'
import { toHalfPixel } from '../lib/paint'
import { TransportControls, VolumeControl } from './controls'
import { WaveSeek } from './Wave'
import { DevicesButton, ListeningBar, RemoteSuggestion, openDevices } from './Devices'
import { AddToPlaylistButton } from './Playlists'
import { SleepTimerButton } from './SleepTimer'
import { TogetherBadge } from './Together'
import { useT } from '../i18n'

/** Cover and names. As wide as the left column, so what follows starts where the page does. */
function NowPlayingInfo(): ReactNode {
  const tr = useT()
  const t = useNowTrack()
  const go = useNav((s) => s.go)
  const setFullscreen = useUi((s) => s.setFullscreen)
  return (
    <div className="flex w-[196px] shrink-0 items-center gap-3 lg:w-[252px] lg:pr-4">
      {t && (
        <>
          <button type="button" aria-label={tr('player.openNowPlaying')} title={tr('player.fullscreenHint')} onClick={() => setFullscreen(true)} className="group relative shrink-0">
            <Artwork images={t.artwork} size={56} className="h-14 w-14" rounded="rounded-[10px]" />
            <span className="absolute inset-0 flex items-center justify-center rounded-[10px] bg-black/55 text-white opacity-0 transition-opacity group-hover:opacity-100">
              <Maximize2 className="h-5 w-5" />
            </span>
          </button>
          <div className="min-w-0 flex-1">
            <button
              type="button"
              onClick={() => t.album && go({ name: 'album', id: t.album.id })}
              className="block max-w-full truncate text-left text-[15px] font-semibold hover:underline"
            >
              {t.title}
            </button>
            <p className="flex items-center gap-1.5 text-[13px] text-fg-muted">
              <SourceBadge track={t} />
              <span className="min-w-0 truncate">
                {t.artists.map((a, i) => (
                  <span key={a.id}>
                    {i > 0 && ', '}
                    {isStreamed(t) ? (
                      a.name
                    ) : (
                      <button type="button" onClick={() => go({ name: 'artist', id: a.id })} className="hover:text-fg hover:underline">
                        {a.name}
                      </button>
                    )}
                  </span>
                ))}
              </span>
            </p>
          </div>
        </>
      )}
    </div>
  )
}

/** Desktop bottom bar: song, transport, its wave and the panels, in one line. */
export function PlayerBar(): ReactNode {
  const tr = useT()
  const panel = useUi((s) => s.panel)
  const togglePanel = useUi((s) => s.togglePanel)
  const hasItem = useHasNowPlaying()
  const track = useNowTrack()

  return (
    <div className="app-chrome hidden shrink-0 flex-col md:flex">
      <footer className="g-chrome flex h-[88px] shrink-0 items-center gap-4 bg-ink-950 pr-8 pl-7 xl:gap-6" aria-label={tr('player.bar')}>
        <NowPlayingInfo />
        {/* The heart lines up with the page above, not its button. */}
        <div className="flex shrink-0 items-center gap-1 lg:-ml-7 xl:-ml-9">
          {track && (
            <span className="flex max-lg:hidden">
              <LikeButton trackId={track.id} serverValue={track.liked} size="md" />
              <AddToPlaylistButton tracks={[track]} size="md" className="max-2xl:hidden" />
            </span>
          )}
          <TransportControls />
        </div>
        <WaveSeek className="bar-wave min-w-0 flex-1" height="h-9" />
        <div className="flex shrink-0 items-center gap-1">
          <TogetherBadge className="mr-1 max-xl:hidden" />
          <TogetherBadge icon className="h-10 w-10 xl:hidden" />
          <IconButton label={tr('player.lyricsHint')} active={panel === 'lyrics'} onClick={() => togglePanel('lyrics')} disabled={!hasItem}>
            <Mic2 className="h-[18px] w-[18px]" />
          </IconButton>
          <IconButton label={tr('player.queueHint')} active={panel === 'queue'} onClick={() => togglePanel('queue')}>
            <ListMusic className="h-5 w-5" />
          </IconButton>
          <SleepTimerButton className="max-2xl:hidden" />
          <DevicesButton />
          <VolumeControl className="ml-1 max-lg:hidden" width="w-20" />
        </div>
      </footer>
      <ListeningBar className="h-7 justify-end pr-8 pl-7" />
    </div>
  )
}

/** Mobile mini player that sits above the tab bar. Tap to open fullscreen. */
export function MiniPlayer(): ReactNode {
  const tr = useT()
  const t = useNowTrack()
  const status = useNowStatus()
  const duration = useNowDuration()
  const remote = useIsRemote()
  const connectActive = useConnect((s) => s.active)
  const grouped = useTogether((s) => s.room !== null)
  const toggle = playback.toggle
  const setFullscreen = useUi((s) => s.setFullscreen)
  const barRef = useRef<HTMLDivElement>(null)
  const playing = status === 'playing' || status === 'buffering' || status === 'loading'

  const paint = (): void => {
    const bar = barRef.current
    if (bar) bar.style.transform = `scaleX(${toHalfPixel(duration > 0 ? Math.min(1, readPosition() / duration) : 0, bar.offsetWidth)})`
  }
  useFrame(paint, status === 'playing')
  useEffect(paint)

  if (!t) {
    // Controlling a device that has nothing loaded: still show where we are listening.
    if (remote) return <div className="px-2 md:hidden"><ListeningBar className="h-9" rounded="rounded-[18px]" /></div>
    return connectActive ? <div className="px-2 md:hidden"><RemoteSuggestion /></div> : null
  }
  return (
    <div className="cg-dock mini-dock px-2 md:hidden">
      <div className={cx('g-float overflow-hidden rounded-[18px] shadow-xl shadow-black/40', remote && 'ring-1 ring-accent/40')}>
      <div
        role="button"
        tabIndex={0}
        onClick={() => setFullscreen(true)}
        onKeyDown={(e) => e.key === 'Enter' && e.target === e.currentTarget && setFullscreen(true)}
        className={cx('relative flex items-center gap-3 overflow-hidden bg-ink-700/90 p-3 pb-3.5 backdrop-blur-xl', !remote && 'rounded-[18px]')}
      >
        <Artwork images={t.artwork} size={44} className="h-11 w-11 shrink-0" rounded="rounded-[10px]" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[15px] font-semibold">{t.title}</p>
          <p className="flex items-center gap-1.5 text-[13px] text-fg-muted">
            <SourceBadge track={t} />
            <span className="truncate">{t.artists.map((a) => a.name).join(', ')}</span>
          </p>
        </div>
        <TogetherBadge icon className="h-11 w-11" />
        {connectActive && !grouped && (
          <button
            type="button"
            aria-label={tr('player.devices')}
            onClick={(e) => {
              e.stopPropagation()
              openDevices()
            }}
            className={cx('flex h-9 w-9 items-center justify-center rounded-full active:scale-90 max-[359px]:hidden', remote ? 'text-accent' : 'text-fg-muted')}
          >
            <MonitorSpeaker className="h-5 w-5" />
          </button>
        )}
        {/* The heart is one tap away, in the full player: here the name of the song needs the room. */}
        <span className="max-[479px]:hidden">
          <LikeButton trackId={t.id} serverValue={t.liked} />
        </span>
        <button
          type="button"
          aria-label={playing ? tr('ctl.pause') : tr('ctl.play')}
          onClick={(e) => {
            e.stopPropagation()
            toggle()
          }}
          className="flex h-11 w-11 items-center justify-center rounded-full text-fg active:scale-90"
        >
          {playing ? <Pause className="h-6 w-6" fill="currentColor" /> : <Play className="h-6 w-6" fill="currentColor" />}
        </button>
        <button
          type="button"
          aria-label={tr('ctl.next')}
          onClick={(e) => {
            e.stopPropagation()
            void playback.next()
          }}
          className="flex h-11 w-11 items-center justify-center rounded-full text-fg active:scale-90"
        >
          <SkipForward className="h-6 w-6" fill="currentColor" />
        </button>
        <div className="mini-line absolute inset-x-3 bottom-0 h-[3px] overflow-hidden rounded-full bg-white/15">
          <div ref={barRef} className="h-full origin-left rounded-full bg-fg" style={{ transform: 'scaleX(0)' }} />
        </div>
      </div>
      <ListeningBar className="h-7" />
      </div>
    </div>
  )
}
