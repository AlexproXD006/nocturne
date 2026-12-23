import { useMemo, type ReactNode } from 'react'
import { ArrowDownToLine, Library as LibraryIcon } from 'lucide-react'
import { api, useConnectivity } from '../services'
import { usePaged, type PagedState } from '../hooks/usePaged'
import { useResource } from '../hooks/useResource'
import { useOfflineSongs } from '../hooks/useOfflineSongs'
import type { ArtistDetail, Track } from '../api/types'
import type { QueueContext } from '../player/queue'
import { EmptyState, ErrorState, Spinner } from '../components/common'
import { TrackList } from '../components/TrackList'
import { DownloadButton } from '../components/DownloadButton'
import { plural } from '../lib/format'
import { genreLabel } from '../lib/genres'
import { Page, PlayButtons } from './Page'
import { useT } from '../i18n'

/** A titled page with every song of something: paged from the server, or a list already in hand. */
function SongList({
  title,
  context,
  tracks,
  paged,
  download = false
}: {
  title: string
  context: QueueContext
  tracks: Track[]
  paged?: PagedState<Track>
  download?: boolean
}): ReactNode {
  const tr = useT()
  const total = paged ? paged.total : tracks.length
  const loading = paged?.loading === true && tracks.length === 0
  return (
    <Page>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h1 className="min-w-0 text-2xl font-extrabold tracking-tight break-words sm:text-3xl">{title}</h1>
        {total > 0 && <span className="text-sm text-fg-muted">{plural(total)}</span>}
      </div>
      <PlayButtons tracks={tracks} context={context} loadTracks={paged?.loadAll}>
        {download && <DownloadButton tracks={tracks} loadTracks={paged?.loadAll} />}
      </PlayButtons>
      {paged?.error && tracks.length === 0 && <ErrorState message={paged.error} onRetry={paged.reload} />}
      {loading && <div className="skeleton h-14 rounded-lg" aria-busy="true" aria-label={tr('ui.loading')} />}
      {tracks.length === 0 && (!paged || paged.done) && (
        <EmptyState icon={<LibraryIcon className="h-9 w-9" strokeWidth={1.4} />} title={tr('lib.noSongs')} />
      )}
      {tracks.length > 0 && <TrackList tracks={tracks} context={context} total={paged?.total} searchable loadAll={paged?.loadAll} />}
      {paged && !paged.done && (
        <div ref={paged.sentinel} className="flex justify-center py-8">
          {paged.loading && <Spinner />}
        </div>
      )}
    </Page>
  )
}

export function ArtistSongsPage({ id }: { id: string }): ReactNode {
  const artist = useResource<ArtistDetail>(`artist:${id}`, (s) => api.artist(id, s)).data
  const paged = usePaged(`library:artist:${id}`, (offset, limit, signal) => api.artistTracks(id, offset, limit, signal), 100)
  const name = artist?.name ?? ''
  const context = useMemo(() => ({ type: 'artist' as const, id, name }), [id, name])
  return <SongList title={name} context={context} tracks={paged.items} paged={paged} />
}

export function GenrePage({ name }: { name: string }): ReactNode {
  const online = useConnectivity((s) => s.online)
  return online ? <ServerGenre name={name} /> : <OfflineGenre name={name} />
}

function useGenreContext(name: string): { title: string; context: QueueContext } {
  const tr = useT()
  const title = genreLabel(name, tr)
  const context = useMemo(() => ({ type: 'library' as const, id: `genre:${name}`, name: title }), [name, title])
  return { title, context }
}

function ServerGenre({ name }: { name: string }): ReactNode {
  const { title, context } = useGenreContext(name)
  const paged = usePaged(`library:genre:${name}`, (offset, limit, signal) => api.librarySongs(offset, limit, signal, name), 100)
  return <SongList title={title} context={context} tracks={paged.items} paged={paged} download />
}

function OfflineGenre({ name }: { name: string }): ReactNode {
  const tr = useT()
  const { title, context } = useGenreContext(name)
  const songs = useOfflineSongs()
  const tracks = useMemo(() => songs.filter((t) => t.genres?.includes(name)), [songs, name])
  if (tracks.length === 0) {
    return (
      <Page>
        <h1 className="mb-6 text-2xl font-extrabold tracking-tight sm:text-3xl">{title}</h1>
        <EmptyState icon={<ArrowDownToLine className="h-9 w-9" strokeWidth={1.4} />} title={tr('offline.emptyTitle')} hint={tr('offline.emptyHint')} />
      </Page>
    )
  }
  return <SongList title={title} context={context} tracks={tracks} download />
}
