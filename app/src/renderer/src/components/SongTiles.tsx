import type { ReactNode } from 'react'
import { MoreHorizontal, Pause, Play } from 'lucide-react'
import type { Track } from '../api/types'
import type { QueueContext } from '../player/queue'
import { playback } from '../services'
import { useNowContext, useNowPlaying, useNowTrack } from '../hooks/useNowPlaying'
import { artistNames, formatTime } from '../lib/format'
import { useT } from '../i18n'
import { Artwork, cx } from './common'
import { useMenu } from './Menu'
import { TrackMenu } from './trackMenu'
import { Equalizer } from './TrackList'

function SongTile({ track, current, playing, onPlay }: { track: Track; current: boolean; playing: boolean; onPlay: () => void }): ReactNode {
  const tr = useT()
  const { menu, open, close } = useMenu()
  return (
    <li
      className="group -mx-2 flex h-16 items-center rounded-[14px] px-2 transition-colors focus-within:bg-white/[0.05] hover:bg-white/[0.05]"
      onContextMenu={(e) => {
        e.preventDefault()
        open(e.clientX, e.clientY)
      }}
    >
      <button
        type="button"
        aria-label={current && playing ? tr('tl.pauseTrack', { title: track.title }) : tr('tl.playTrack', { title: track.title })}
        aria-current={current || undefined}
        onClick={onPlay}
        className="flex h-full min-w-0 flex-1 items-center gap-3.5 text-left"
      >
        <span className="relative h-12 w-12 shrink-0">
          <Artwork images={track.artwork} size={48} className="h-12 w-12" rounded="rounded-[10px]" />
          <span className={cx('absolute inset-0 flex items-center justify-center rounded-[10px] bg-black/60 text-white', !current && 'opacity-0 transition-opacity group-hover:opacity-100')}>
            {current ? (
              <>
                <span className="group-hover:hidden">
                  <Equalizer paused={!playing} />
                </span>
                {playing ? <Pause className="hidden h-5 w-5 group-hover:block" fill="currentColor" /> : <Play className="hidden h-5 w-5 group-hover:block" fill="currentColor" />}
              </>
            ) : (
              <Play className="h-5 w-5" fill="currentColor" />
            )}
          </span>
        </span>
        <span className="min-w-0 flex-1">
          <span className={cx('block truncate text-[15px] font-semibold', current && 'text-accent')}>{track.title}</span>
          <span className="block truncate text-[13px] text-fg-muted">{artistNames(track.artists)}</span>
        </span>
      </button>
      <span className="relative ml-3 flex h-9 w-9 shrink-0 items-center justify-end">
        <span className="text-sm text-fg-muted tabular-nums group-focus-within:opacity-0 group-hover:opacity-0 max-md:hidden">{formatTime(track.duration)}</span>
        <button
          type="button"
          aria-label={tr('tl.more', { title: track.title })}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            open(r.right - 208, r.bottom + 4)
          }}
          className="absolute -right-2 flex h-9 w-9 items-center justify-center rounded-full text-fg-muted transition group-focus-within:opacity-100 group-hover:opacity-100 hover:bg-white/8 hover:text-fg md:opacity-0"
        >
          <MoreHorizontal className="h-5 w-5" />
        </button>
      </span>
      {menu && <TrackMenu track={track} x={menu.x} y={menu.y} onClose={close} />}
    </li>
  )
}

/** Songs side by side, as many columns as fit. Playing one queues them all. */
export function SongTiles({ tracks, context }: { tracks: Track[]; context: QueueContext }): ReactNode {
  const currentId = useNowTrack()?.id
  const ctx = useNowContext()
  const playing = useNowPlaying()
  const here = ctx?.type === context.type && ctx?.id === context.id
  return (
    <ul className="song-tiles">
      {tracks.slice(0, 9).map((t, i) => {
        const current = here && t.id === currentId
        return <SongTile key={t.id} track={t} current={current} playing={playing} onPlay={() => (current ? (playing ? playback.pause() : playback.restart()) : void playback.playTracks(tracks, i, context))} />
      })}
    </ul>
  )
}
