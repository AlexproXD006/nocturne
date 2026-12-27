import type { ReactNode } from 'react'
import { CirclePlus, MoreHorizontal } from 'lucide-react'
import type { AddedSong } from '../api/types'
import { api, playback } from '../services'
import { describeScopeError, shareSong, songSourceLabel } from '../lib/songLibrary'
import { artistNames, plural } from '../lib/format'
import { formatDate } from '../i18n/format'
import { usePaged } from '../hooks/usePaged'
import { useNowTrack } from '../hooks/useNowPlaying'
import { ADDED, useSharedSongs } from '../store/songLibrary'
import { useUi } from '../store/ui'
import { useT } from '../i18n'
import { Artwork, EmptyState, ErrorState, Spinner, cx } from '../components/common'
import { useMenu } from '../components/Menu'
import { TrackMenu } from '../components/trackMenu'
import { Page, PageTitle } from './Page'
import { Toggle } from './SettingsControls'

function AddedRow({ song, onPlay }: { song: AddedSong; onPlay: () => void }): ReactNode {
  const tr = useT()
  const { menu, open, close } = useMenu()
  const { track } = song
  const current = useNowTrack()?.id === track.id
  const shared = useSharedSongs((s) => s[track.id]) ?? song.shared
  const share = (on: boolean): void =>
    void shareSong(track.id, on).catch((err: unknown) => useUi.getState().toast(describeScopeError(err), 'error'))
  return (
    <li
      className="-mx-2 flex min-h-18 items-center gap-2 rounded-[14px] px-2 transition-colors hover:bg-white/[0.05]"
      onContextMenu={(e) => {
        e.preventDefault()
        open(e.clientX, e.clientY)
      }}
    >
      <button type="button" aria-label={tr('tl.playTrack', { title: track.title })} aria-current={current || undefined} onClick={onPlay} className="flex min-w-0 flex-1 items-center gap-3 py-2 text-left">
        <Artwork images={track.artwork} size={48} className="h-12 w-12 shrink-0" rounded="rounded-[10px]" />
        <span className="min-w-0 flex-1">
          <span className={cx('block truncate text-[15px] font-semibold', current && 'text-accent')}>{track.title}</span>
          <span className="block truncate text-[13px] text-fg-muted">{artistNames(track.artists)}</span>
          <span className="block truncate text-xs text-fg-subtle">
            {[formatDate(song.at), songSourceLabel(song.source)].filter(Boolean).join(' · ')}
            {/* On a phone the switch says it. */}
            <span className="max-sm:hidden"> · {tr(shared ? 'added.shared' : 'added.private')}</span>
          </span>
        </span>
      </button>
      <Toggle label={tr('added.shareSong', { title: track.title })} checked={shared} onChange={share} />
      <button
        type="button"
        aria-label={tr('tl.more', { title: track.title })}
        aria-haspopup="menu"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect()
          open(r.right - 208, r.bottom + 4)
        }}
        className="-mr-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-fg-muted transition hover:bg-white/8 hover:text-fg"
      >
        <MoreHorizontal className="h-5 w-5" />
      </button>
      {menu && <TrackMenu track={track} x={menu.x} y={menu.y} onClose={close} />}
    </li>
  )
}

/** The songs this account has added, newest first, each with its switch to share it with everybody. */
export function AddedPage(): ReactNode {
  const tr = useT()
  const paged = usePaged<AddedSong>(ADDED, (offset, limit, signal) => api.addedSongs(offset, limit, signal), 50)
  const play = (index: number): void =>
    void playback.playTracks(paged.items.map((s) => s.track), index, { type: 'library', id: 'added', name: tr('added.title') })
  return (
    <Page>
      <PageTitle>{tr('added.title')}</PageTitle>
      <p className="mt-2 mb-4 max-w-2xl text-[15px] text-fg-muted">{tr('added.intro')}</p>
      {paged.error && paged.items.length === 0 ? (
        <ErrorState message={paged.error} onRetry={paged.reload} />
      ) : paged.loading && paged.items.length === 0 ? (
        <div className="flex justify-center py-20">
          <Spinner />
        </div>
      ) : paged.items.length === 0 ? (
        <EmptyState icon={<CirclePlus className="h-9 w-9" strokeWidth={1.4} />} title={tr('added.empty')} hint={tr('added.emptyHint')} />
      ) : (
        <>
          <p className="mb-2 text-[13px] text-fg-muted">{plural(paged.total)}</p>
          <ul className="max-w-4xl">
            {paged.items.map((s, i) => (
              <AddedRow key={s.track.id} song={s} onPlay={() => play(i)} />
            ))}
          </ul>
          {paged.error && <ErrorState message={paged.error} onRetry={paged.loadMore} />}
        </>
      )}
      {!paged.done && !paged.error && paged.items.length > 0 && (
        <div ref={paged.sentinel} className="flex justify-center py-8">
          {paged.loading && <Spinner />}
        </div>
      )}
    </Page>
  )
}
