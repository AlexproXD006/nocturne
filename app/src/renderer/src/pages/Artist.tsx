import { useCallback, useMemo, useState, type ReactNode } from 'react'
import { api } from '../services'
import { useResource } from '../hooks/useResource'
import type { Album, ArtistDetail } from '../api/types'
import { useNav } from '../store/nav'
import { useCatalogEnabled } from '../hooks/useCatalogEnabled'
import { loadArtistTracks } from '../lib/playAll'
import { Shelf, type CardItem } from '../components/cards'
import { ErrorState, SectionHeader, cx } from '../components/common'
import { TrackList } from '../components/TrackList'
import { HeroHeader, Page, PlayButtons, useTint } from './Page'
import { PageSkeleton } from './Album'
import { useT } from '../i18n'

export function ArtistPage({ id }: { id: string }): ReactNode {
  const tr = useT()
  const res = useResource<ArtistDetail>(`artist:${id}`, (s) => api.artist(id, s))
  const artist = res.data
  const heroImages = useMemo(
    () => (artist?.artwork.length ? artist.artwork : artist?.image ? [{ url: artist.image, width: 1000 }] : []),
    [artist?.artwork, artist?.image]
  )
  const tint = useTint(heroImages)
  const [expanded, setExpanded] = useState(false)
  const [bioOpen, setBioOpen] = useState(false)
  const context = useMemo(() => ({ type: 'artist' as const, id, name: artist?.name ?? '' }), [id, artist?.name])
  const catalog = useCatalogEnabled()
  const go = useNav((s) => s.go)
  const loadEvery = useCallback(() => loadArtistTracks(id), [id])
  const shelves = useMemo(() => {
    const cards = (list: Album[]): CardItem[] => list.map((item) => ({ kind: 'album' as const, item }))
    const all = artist?.albums ?? []
    const short = (a: Album): boolean => a.type === 'single' || a.type === 'ep'
    return {
      all: cards(all),
      albums: cards(all.filter((a) => !short(a))),
      singles: cards(all.filter(short)),
      appearsOn: cards(artist?.appearsOn ?? [])
    }
  }, [artist?.albums, artist?.appearsOn])

  if (!artist) {
    return (
      <Page>
        {res.error ? <ErrorState message={res.error} onRetry={res.reload} /> : <PageSkeleton round />}
      </Page>
    )
  }

  const popular = artist.topTracks.slice(0, expanded ? 10 : 5)
  const bio = artist.bio?.trim()
  const longBio = (bio?.length ?? 0) > 280

  return (
    <Page tint={tint}>
      <HeroHeader
        images={heroImages}
        round
        kind={tr('artist.kind')}
        title={artist.name}
        meta={artist.followers != null ? <p>{tr('artist.followers', { count: artist.followers })}</p> : null}
      />
      <PlayButtons tracks={artist.topTracks} context={context} loadTracks={catalog ? loadEvery : undefined} startNow />
      {res.error && <ErrorState message={res.error} onRetry={res.reload} />}

      {artist.topTracks.length > 0 && (
        <section className="mb-10 fade-up">
          <SectionHeader title={tr('artist.popular')} />
          <TrackList tracks={popular} context={context} header={false} />
          <div className="mt-2 flex flex-wrap items-center gap-x-2">
            {artist.topTracks.length > 5 && (
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setExpanded((v) => !v)}
                className="min-h-11 rounded-full px-3 text-sm font-semibold text-fg-muted hover:text-fg"
              >
                {expanded ? tr('artist.showLess') : tr('artist.showMore')}
              </button>
            )}
            {catalog && artist.trackCount ? (
              <button type="button" onClick={() => go({ name: 'artistSongs', id })} className="min-h-11 rounded-full px-3 text-sm font-semibold text-fg-muted hover:text-fg">
                {tr('artist.seeAll', { count: artist.trackCount })}
              </button>
            ) : null}
          </div>
        </section>
      )}

      {catalog ? (
        <>
          <Shelf title={tr('artist.albums')} cards={shelves.albums} />
          <Shelf title={tr('artist.singles')} cards={shelves.singles} />
          <Shelf title={tr('artist.appearsOn')} cards={shelves.appearsOn} />
        </>
      ) : (
        <Shelf title={tr('artist.discography')} cards={shelves.all} />
      )}

      {bio && (
        <section className="mb-6 max-w-2xl fade-up">
          <SectionHeader title={tr('artist.about')} />
          <p className={cx('text-sm leading-relaxed whitespace-pre-line text-fg-muted', !bioOpen && 'line-clamp-4')}>{bio}</p>
          {longBio && (
            <button
              type="button"
              aria-expanded={bioOpen}
              onClick={() => setBioOpen((v) => !v)}
              className="mt-2 text-sm font-semibold text-fg hover:underline"
            >
              {bioOpen ? tr('artist.showLess') : tr('artist.readMore')}
            </button>
          )}
        </section>
      )}
    </Page>
  )
}
