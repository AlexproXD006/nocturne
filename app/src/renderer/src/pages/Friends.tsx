import { useEffect, useState, type ReactNode } from 'react'
import { Lock, MessageCircle, Music2, Play, Plus, UsersRound, X } from 'lucide-react'
import type { ActivityItem, Chat, Friend, FriendsOverview, SongMessage, Track } from '../api/types'
import { describeError } from '../api/errors'
import { api, playback } from '../services'
import { useChats } from '../hooks/useChat'
import { FRIENDS, refreshFriends, useChatEnabled, useFriends } from '../hooks/useFriends'
import { useField } from '../hooks/useField'
import { useResource } from '../hooks/useResource'
import { resources } from '../lib/resource'
import { artistNames, plural, timeAgo } from '../lib/format'
import { useNav } from '../store/nav'
import { useUi } from '../store/ui'
import { useT } from '../i18n'
import { Artwork, EmptyState, ErrorState, IconButton, SectionHeader, Spinner } from '../components/common'
import { AddFriendDialog } from '../components/FriendDialogs'
import { PersonAvatar, PersonRow } from '../components/people'
import { TogetherButton, TogetherInvites } from '../components/Together'
import { Equalizer } from '../components/TrackList'
import { OpenPlaylistsLink } from './OpenPlaylists'
import { Page, PageTitle } from './Page'

const MAX_CARDS = 3

export function playOne(track: Track): void {
  void playback.playTracks([track], 0, { type: 'tracks', id: `one:${track.id}`, name: track.title })
}

/** Does something with friends and shows the result: nothing here is worth guessing ahead of the server. */
async function act(run: () => Promise<unknown>): Promise<void> {
  try {
    await run()
  } catch (err) {
    useUi.getState().toast(describeError(err), 'error')
  } finally {
    refreshFriends()
  }
}

function WriteButton({ friend, className }: { friend: Friend; className?: string }): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  if (!useChatEnabled()) return null
  return (
    <IconButton label={tr('chat.writeTo', { name: friend.name })} size="lg" onClick={() => go({ name: 'chat', id: friend.id })} className={className}>
      <MessageCircle className="h-5 w-5" />
    </IconButton>
  )
}

/** What a friend is listening to, on the colour of its cover. */
function NowCard({ friend }: { friend: Friend & { now: Track } }): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  const { now } = friend
  return (
    <li className="now-card field" style={useField(now.artwork)}>
      <Artwork images={now.artwork} size={256} className="now-cover" rounded="" />
      <button type="button" onClick={() => go({ name: 'profile', id: friend.id })} aria-label={tr('friends.open', { name: friend.name })} className="now-who">
        <PersonAvatar person={friend} size={46} className="h-11.5 w-11.5 text-lg" />
      </button>
      <div className="now-names">
        <p className="flex items-center gap-2 text-sm text-fg-muted">
          <Equalizer />
          <span className="truncate">{friend.name}</span>
        </p>
        <p className="now-title truncate">{now.title}</p>
        <p className="truncate text-sm text-fg-muted">{artistNames(now.artists)}</p>
      </div>
      <WriteButton friend={friend} className="now-write" />
      <button type="button" onClick={() => playOne(now)} aria-label={tr('card.play', { title: now.title })} className="play-dot now-play">
        <Play className="is-play h-5 w-5" fill="currentColor" />
      </button>
    </li>
  )
}

function ListeningRow({ friend }: { friend: Friend & { now: Track } }): ReactNode {
  const tr = useT()
  const { now } = friend
  return (
    <PersonRow
      person={friend}
      detail={
        <span className="flex items-center gap-2">
          <Equalizer />
          <span className="truncate">{`${now.title}, ${artistNames(now.artists)}`}</span>
        </span>
      }
    >
      <WriteButton friend={friend} />
      <button type="button" onClick={() => playOne(now)} aria-label={tr('card.play', { title: now.title })} className="shrink-0 rounded-[10px]">
        <Artwork images={now.artwork} size={48} className="h-12 w-12" rounded="rounded-[10px]" />
      </button>
    </PersonRow>
  )
}

function Requests({ data }: { data: FriendsOverview }): ReactNode {
  const tr = useT()
  if (data.received.length === 0) return null
  return (
    <section className="page-section">
      <SectionHeader title={tr('friends.requests', { count: data.received.length })} />
      <ul>
        {data.received.map((p) => (
          <li key={p.id} className="flex min-h-16 flex-wrap items-center gap-x-3 gap-y-2 py-1">
            <span className="flex min-w-36 flex-1 items-center gap-3">
              <PersonAvatar person={p} size={48} className="h-12 w-12 text-lg" />
              <span className="min-w-0 flex-1 truncate text-[15px] font-semibold">{p.name}</span>
            </span>
            <span className="flex gap-2">
              <button type="button" onClick={() => void act(() => api.acceptFriend(p.id))} className="btn btn-main">
                {tr('friends.accept')}
              </button>
              <button type="button" onClick={() => void act(() => api.removeFriend(p.id))} className="btn btn-quiet">
                {tr('friends.notNow')}
              </button>
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}

function Received({ items }: { items: SongMessage[] }): ReactNode {
  const tr = useT()
  if (items.length === 0) return null
  return (
    <section className="page-section">
      <SectionHeader title={tr('friends.received')} />
      <ul className="grid grid-cols-1 gap-3">
        {items.map((m) => (
          <li key={m.id} className="rounded-[18px] bg-white/[0.07] p-4">
            <div className="flex items-center gap-3.5">
              <Artwork images={m.track.artwork} size={56} className="h-14 w-14 shrink-0" rounded="rounded-[10px]" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-[15px] font-semibold">{m.track.title}</p>
                <p className="truncate text-[13px] text-fg-muted">{artistNames(m.track.artists)}</p>
              </div>
              <button type="button" onClick={() => playOne(m.track)} aria-label={tr('card.play', { title: m.track.title })} className="play-dot h-11 w-11 shrink-0">
                <Play className="is-play h-5 w-5" fill="currentColor" />
              </button>
            </div>
            <div className="mt-3.5 flex items-start gap-2.5">
              <PersonAvatar person={m.person} size={28} className="h-7 w-7 text-xs" />
              <p className="min-w-0 flex-1 pt-1 text-sm break-words">
                <span className="font-semibold">{m.person.name}</span>
                {m.note && <span>{`: ${m.note}`}</span>}
                <span className="text-fg-muted">{`, ${timeAgo(m.at)}`}</span>
              </p>
              <IconButton label={tr('friends.deleteSong', { title: m.track.title })} size="sm" onClick={() => void act(() => api.deleteReceivedSong(m.id))} className="-mr-1.5">
                <X className="h-4 w-4" />
              </IconButton>
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** The conversations, with the last thing said in each. */
function Chats({ items }: { items: Chat[] }): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  if (items.length === 0) return null
  return (
    <section className="page-section">
      <SectionHeader title={tr('chat.title')} />
      <ul>
        {items.map(({ person, last, unread }) => {
          const song = last.track === undefined ? null : (last.track?.title ?? tr('chat.songGone'))
          return (
            <li key={person.id}>
              <button
                type="button"
                onClick={() => go({ name: 'chat', id: person.id })}
                className="-mx-2 flex min-h-16 w-[calc(100%+1rem)] items-center gap-3 rounded-[14px] p-2 text-left transition-colors hover:bg-white/[0.05]"
              >
                <PersonAvatar person={person} size={48} className="h-12 w-12 text-lg" />
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline gap-2">
                    <span className="min-w-0 flex-1 truncate text-[15px] font-semibold">{person.gone ? tr('chat.nobody') : person.name}</span>
                    <span className="shrink-0 text-[13px] text-fg-muted">{timeAgo(last.at)}</span>
                  </span>
                  <span className="mt-0.5 flex items-center gap-2">
                    <span className={`flex min-w-0 flex-1 items-center gap-1.5 text-[13px] ${unread > 0 ? 'font-semibold text-fg' : 'text-fg-muted'}`}>
                      {last.mine && <span className="shrink-0">{tr('chat.mine')}</span>}
                      {!last.text && <Music2 className="h-3.5 w-3.5 shrink-0" aria-hidden />}
                      <span className="truncate">{last.text || song}</span>
                    </span>
                    {unread > 0 && (
                      <span className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-accent px-1.5 text-xs font-bold text-ink-950 tabular-nums">
                        <span className="sr-only">{tr('chat.unread', { count: unread })}</span>
                        <span aria-hidden>{unread > 99 ? '99+' : unread}</span>
                      </span>
                    )}
                  </span>
                </span>
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function ActivityRow({ item }: { item: ActivityItem }): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  const title = item.kind === 'like' ? item.track.title : item.playlist.name
  const images = item.kind === 'like' ? item.track.artwork : item.playlist.artwork
  const under = item.kind === 'like' ? artistNames(item.track.artists) : plural(item.playlist.trackCount ?? 0)
  const open = (): void => (item.kind === 'like' ? playOne(item.track) : go({ name: 'playlist', id: item.playlist.id }))
  return (
    <li className="flex min-h-16 items-center gap-3">
      <button type="button" onClick={() => go({ name: 'profile', id: item.person.id })} aria-label={tr('friends.open', { name: item.person.name })} className="shrink-0 rounded-full">
        <PersonAvatar person={item.person} size={42} className="h-10.5 w-10.5 text-base" />
      </button>
      <button type="button" onClick={open} className="flex min-w-0 flex-1 items-center gap-3 text-left">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[15px] text-fg-muted">
            <span className="font-semibold text-fg">{item.person.name}</span> {tr(item.kind === 'like' ? 'friends.liked' : 'friends.published')}{' '}
            <span className="font-semibold text-fg">{title}</span>
          </span>
          <span className="block truncate text-[13px] text-fg-muted">{`${under}, ${timeAgo(item.at)}`}</span>
        </span>
        <Artwork images={images} size={48} className="h-12 w-12 shrink-0" rounded="rounded-[10px]" />
      </button>
    </li>
  )
}

export function FriendsPage(): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  const res = useFriends(true)
  const chat = useChatEnabled()
  const chats = useChats()
  const songs = useResource(chat ? null : `${FRIENDS}songs`, (s) => api.receivedSongs(s))
  const activity = useResource(`${FRIENDS}activity`, (s) => api.friendsActivity(40, s))
  const mine = useResource(`${FRIENDS}settings`, (s) => api.socialSettings(s))
  const [adding, setAdding] = useState(false)
  const data = res.data

  // Seen: the number on the tab goes away, the songs stay until they are deleted. In a chat they are read there.
  const unread = data?.unreadSongs ?? 0
  useEffect(() => {
    if (!unread || !songs.data) return
    api.markSongsRead().then(() => resources.mutate<FriendsOverview>(`${FRIENDS}overview`, (d) => ({ ...d, unreadSongs: 0 })), () => undefined)
  }, [unread, songs.data])

  const listening = (data?.friends ?? []).filter((f): f is Friend & { now: Track } => f.now !== undefined)
  const quiet = (data?.friends ?? []).filter((f) => !f.now)
  const secret = mine.data?.privateUntil != null
  const nothing = data && data.friends.length + data.received.length + data.sent.length + (chats.data?.length ?? 0) === 0
  const add = (
    <button type="button" onClick={() => setAdding(true)} className="btn btn-main">
      <Plus /> {tr('friends.add')}
    </button>
  )
  return (
    <Page>
      <PageTitle
        actions={
          <>
            <button type="button" onClick={() => go({ name: 'privacy' })} aria-label={tr(secret ? 'priv.session' : 'priv.title')} className={`btn max-md:btn-icon ${secret ? 'btn-light' : 'btn-quiet'}`}>
              <Lock /> <span className="max-md:hidden">{tr(secret ? 'priv.session' : 'priv.title')}</span>
            </button>
            <TogetherButton />
            <button type="button" onClick={() => setAdding(true)} aria-label={tr('friends.add')} className="btn btn-main max-md:btn-icon">
              <Plus /> <span className="max-md:hidden">{tr('friends.add')}</span>
            </button>
          </>
        }
      >
        {tr('nav.friends')}
      </PageTitle>
      {res.error && !data && <ErrorState message={res.error} onRetry={res.reload} />}
      {!data && !res.error && (
        <div className="flex justify-center py-20">
          <Spinner />
        </div>
      )}
      {nothing && <EmptyState icon={<UsersRound className="h-9 w-9" strokeWidth={1.4} />} title={tr('friends.emptyTitle')} hint={tr('friends.emptyHint')} action={add} />}
      {data && (
        <div className="fade-up">
          {listening.length > 0 && (
            <section className="mt-6 md:mt-7">
              <div className="max-md:sr-only">
                <SectionHeader title={tr('friends.nowTitle')} />
              </div>
              <ul className="now-cards">
                {listening.slice(0, MAX_CARDS).map((f) => (
                  <NowCard key={f.id} friend={f} />
                ))}
              </ul>
              {/* A phone has one card and the others in rows; a computer three. */}
              <ul className="now-rows">
                {listening.slice(1).map((f) => (
                  <ListeningRow key={f.id} friend={f} />
                ))}
              </ul>
            </section>
          )}
          <OpenPlaylistsLink className="mt-6" />
          <div className="friends-columns">
            <div className="friends-aside">
              <TogetherInvites />
              <Requests data={data} />
              {chat ? <Chats items={chats.data ?? []} /> : <Received items={songs.data ?? []} />}
              {chats.error && !chats.data && <ErrorState message={chats.error} onRetry={chats.reload} />}
            </div>
            <div className="min-w-0">
              {(activity.data?.length ?? 0) > 0 && (
                <section className="page-section">
                  <SectionHeader title={tr('friends.latest')} />
                  <ul>
                    {activity.data!.map((a) => (
                      <ActivityRow key={`${a.kind}:${a.person.id}:${a.at}`} item={a} />
                    ))}
                  </ul>
                </section>
              )}
              {quiet.length > 0 && (
                <section className="page-section">
                  <SectionHeader title={tr('friends.all')} />
                  <ul className="friends-list">
                    {quiet.map((f) => (
                      <PersonRow key={f.id} person={f}>
                        <WriteButton friend={f} />
                      </PersonRow>
                    ))}
                  </ul>
                </section>
              )}
              {data.sent.length > 0 && (
                <section className="page-section">
                  <SectionHeader title={tr('friends.pending')} />
                  <ul>
                    {data.sent.map((s) => (
                      <li key={s.id} className="flex min-h-14 items-center gap-3">
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[15px] font-semibold">{s.name}</span>
                          <span className="block text-[13px] text-fg-muted">{tr('friends.askedAgo', { when: timeAgo(s.at) })}</span>
                        </span>
                        <button type="button" onClick={() => void act(() => api.takeBackRequest(s.id))} className="btn btn-quiet">
                          {tr('friends.takeBack')}
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </div>
          </div>
        </div>
      )}
      {adding && <AddFriendDialog onClose={() => setAdding(false)} />}
    </Page>
  )
}
