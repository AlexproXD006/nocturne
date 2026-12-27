import type { ReactNode } from 'react'
import { api, playback } from '../services'
import { useFriends } from '../hooks/useFriends'
import { useResource } from '../hooks/useResource'
import type { HomeSection } from '../api/types'
import { Shelf, type CardItem } from '../components/cards'
import { ErrorState, SectionHeader } from '../components/common'
import { HomeHero } from '../components/HomeHero'
import { MixCard } from '../components/MixCard'
import { FriendNow } from '../components/people'
import { SongTiles } from '../components/SongTiles'
import { useNav } from '../store/nav'
import { Page } from './Page'
import { useT, type MessageKey } from '../i18n'

function toCards(section: HomeSection): CardItem[] {
  switch (section.kind) {
    case 'albums': return section.items.map((item) => ({ kind: 'album' as const, item }))
    case 'artists': return section.items.map((item) => ({ kind: 'artist' as const, item }))
    case 'playlists': return section.items.map((item) => ({ kind: 'playlist' as const, item }))
    default: return []
  }
}

/** Shelves the API documents by id: translate their stock English titles, keep any custom server title. */
const STOCK_SECTIONS: Record<string, [string, MessageKey]> = {
  recent: ['Recently played', 'home.s.recent'],
  albums: ['Your albums', 'home.s.albums'],
  artists: ['Artists you love', 'home.s.artists'],
  'made-for-you': ['Made for you', 'home.s.madeForYou'],
  'new-releases': ['New releases', 'home.s.newReleases'],
  'new-tracks': ['Recently Added', 'home.s.newTracks'],
  'top-tracks': ['Most Played', 'home.s.topTracks'],
  unplayed: ['Never Played', 'home.s.unplayed'],
  'recently-played': ['Recently Played', 'home.s.recentlyPlayed'],
  playlists: ['Playlists', 'home.s.playlists']
}

/** How many mixes get a card of their own; the others go to a shelf. */
const MIX_CARDS = 4

function TextAction({ children, onClick }: { children: ReactNode; onClick: () => void }): ReactNode {
  return (
    <button type="button" onClick={onClick} className="text-action">
      {children}
    </button>
  )
}

function FriendsNow(): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  const listening = useFriends(true).data?.friends.filter((f) => f.now) ?? []
  if (listening.length === 0) return null
  return (
    <section className="page-section">
      <SectionHeader title={tr('friends.now')} action={<TextAction onClick={() => go({ name: 'friends' })}>{tr('search.seeAll')}</TextAction>} />
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 lg:gap-4">
        {listening.slice(0, 3).map((f) => (
          <li key={f.id} className="min-w-0">
            <FriendNow friend={f} className="w-full" />
          </li>
        ))}
      </ul>
    </section>
  )
}

function HomeSkeleton(): ReactNode {
  return (
    <div aria-hidden>
      <div className="skeleton h-[348px] rounded-3xl" />
      <div className="page-section mix-grid">
        {Array.from({ length: MIX_CARDS }, (_, i) => (
          <div key={i} className="skeleton mix-card" />
        ))}
      </div>
    </div>
  )
}

export function HomePage(): ReactNode {
  const tr = useT()
  const home = useResource('home', (signal) => api.home(signal))

  const sections = (home.data?.sections ?? []).map((s) => {
    const stock = STOCK_SECTIONS[s.id]
    return stock && s.title.toLowerCase() === stock[0].toLowerCase() ? { ...s, title: tr(stock[1]) } : s
  })
  const mixes = sections.flatMap((s) => (s.id === 'made-for-you' && s.kind === 'playlists' ? s.items : []))
  const last = sections.find((s) => s.id === 'recently-played')
  const others = sections.filter((s) => s.id !== 'made-for-you' && s.items.length > 0)

  return (
    <Page>
      {home.loading && <HomeSkeleton />}
      {home.error && !home.data && <ErrorState message={home.error} onRetry={home.reload} />}
      {home.data && (
        <div className="fade-up">
          <HomeHero last={last?.kind === 'tracks' ? last.items : undefined} mix={mixes[0]} />
          {mixes.length > 0 && (
            <section className="page-section">
              <SectionHeader title={tr('home.now')} />
              <div className="mix-grid">
                {mixes.slice(0, MIX_CARDS).map((m) => (
                  <MixCard key={m.id} mix={m} />
                ))}
              </div>
            </section>
          )}
          <FriendsNow />
          {others.map((section) =>
            section.kind === 'tracks' ? (
              <section key={section.id} className="page-section">
                <SectionHeader
                  title={section.title}
                  action={
                    <TextAction onClick={() => void playback.playTracks(section.items, 0, { type: 'home', id: section.id, name: section.title })}>{tr('home.playAll')}</TextAction>
                  }
                />
                <SongTiles tracks={section.items} context={{ type: 'home', id: section.id, name: section.title }} />
              </section>
            ) : (
              <Shelf key={section.id} title={section.title} cards={toCards(section)} />
            )
          )}
          <Shelf title={tr('home.moreMixes')} cards={mixes.slice(MIX_CARDS).map((item) => ({ kind: 'playlist' as const, item }))} />
          {sections.length === 0 && <p className="py-10 text-center text-fg-muted">{tr('home.empty')}</p>}
        </div>
      )}
    </Page>
  )
}
