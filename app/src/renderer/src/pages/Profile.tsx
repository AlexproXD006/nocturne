import { useState, type FormEvent, type ReactNode } from 'react'
import { Ban, Lock, MessageCircle, MoreHorizontal, Pencil, Play, Send, UserMinus } from 'lucide-react'
import type { Profile, SocialSettings, Track } from '../api/types'
import { describeError } from '../api/errors'
import { api, playback } from '../services'
import { FRIENDS, refreshFriends, useChatEnabled } from '../hooks/useFriends'
import { useNowTrack } from '../hooks/useNowPlaying'
import { useResource } from '../hooks/useResource'
import { artistNames } from '../lib/format'
import { isStreamed } from '../lib/streamed'
import { useNav } from '../store/nav'
import { useSendSong } from '../store/sendSong'
import { useUi } from '../store/ui'
import { useT } from '../i18n'
import { Artwork, ErrorState, SectionHeader, Spinner } from '../components/common'
import { Shelf } from '../components/cards'
import { Menu, useMenu } from '../components/Menu'
import { Modal } from '../components/Modal'
import { PersonAvatar, personField } from '../components/people'
import { SongTiles } from '../components/SongTiles'
import { Equalizer } from '../components/TrackList'
import { playOne } from './Friends'
import { Page } from './Page'

const BIO_MAX = 160

function NowPlaying({ track }: { track: Track }): ReactNode {
  const tr = useT()
  return (
    <section aria-label={tr('friends.nowTitle')} className="profile-now">
      <p className="flex items-center gap-2 text-sm">
        <Equalizer /> {tr('friends.nowTitle')}
      </p>
      <div className="mt-3 flex items-center gap-3.5">
        <Artwork images={track.artwork} size={64} className="h-16 w-16 shrink-0" rounded="rounded-[14px]" />
        <div className="min-w-0 flex-1">
          <p className="truncate font-semibold">{track.title}</p>
          <p className="truncate text-sm text-fg-muted">{artistNames(track.artists)}</p>
        </div>
        <button type="button" onClick={() => playOne(track)} aria-label={tr('card.play', { title: track.title })} className="play-dot h-11.5 w-11.5 shrink-0">
          <Play className="is-play h-5 w-5" fill="currentColor" />
        </button>
      </div>
    </section>
  )
}

/** How alike two tastes are, and a queue made of both. */
function Match({ person, match }: { person: Profile; match: NonNullable<Profile['match']> }): ReactNode {
  const tr = useT()
  const [busy, setBusy] = useState(false)
  const play = async (): Promise<void> => {
    setBusy(true)
    try {
      const tracks = await api.friendBlend(person.id)
      if (tracks.length) await playback.playTracks(tracks, 0, { type: 'tracks', id: `blend:${person.id}`, name: tr('profile.blendName', { name: person.name }) })
      else useUi.getState().toast(tr('profile.blendEmpty'))
    } catch (err) {
      useUi.getState().toast(describeError(err), 'error')
    } finally {
      setBusy(false)
    }
  }
  const said = match.percent >= 75 ? 'profile.match.high' : match.percent >= 40 ? 'profile.match.mid' : 'profile.match.low'
  return (
    <section className="match-card">
      <p className="match-number">{`${match.percent} %`}</p>
      <div className="min-w-0 flex-1">
        <h2 className="text-lg font-semibold tracking-tight">{tr(said)}</h2>
        {match.artists.length > 0 && <p className="mt-1 text-[15px] text-fg-muted">{tr('profile.common', { artists: match.artists.slice(0, 4).join(', ') })}</p>}
      </div>
      <button type="button" disabled={busy} onClick={() => void play()} className="btn btn-main match-play">
        <Play fill="currentColor" /> {tr('profile.blend')}
      </button>
    </section>
  )
}

function BioDialog({ bio, onClose }: { bio: string; onClose: () => void }): ReactNode {
  const tr = useT()
  const [text, setText] = useState(bio)
  const [busy, setBusy] = useState(false)
  const save = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    setBusy(true)
    try {
      await api.saveSocialSettings({ bio: text.trim() })
      refreshFriends()
      onClose()
    } catch (err) {
      useUi.getState().toast(describeError(err), 'error')
      setBusy(false)
    }
  }
  return (
    <Modal
      title={tr('profile.bio')}
      description={tr('profile.bioHint')}
      onClose={onClose}
      dismissible={!busy}
      footer={
        <button type="submit" form="bio" disabled={busy} className="btn btn-main">
          {tr('common.save')}
        </button>
      }
    >
      <form id="bio" onSubmit={(e) => void save(e)}>
        <textarea
          data-autofocus
          rows={3}
          maxLength={BIO_MAX}
          value={text}
          aria-label={tr('profile.bio')}
          onChange={(e) => setText(e.target.value)}
          className="input block resize-none"
        />
        <p className="mt-1.5 text-right text-[13px] text-fg-muted tabular-nums">{`${text.length} / ${BIO_MAX}`}</p>
      </form>
    </Modal>
  )
}

export function ProfilePage({ id }: { id: string }): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  const back = useNav((s) => s.back)
  const res = useResource<Profile>(`${FRIENDS}profile:${id}`, (s) => api.profile(id, s))
  const p = res.data
  const mine = useResource<SocialSettings>(p?.me ? `${FRIENDS}settings` : null, (s) => api.socialSettings(s))
  const chat = useChatEnabled()
  const { menu, open, close } = useMenu()
  const [dialog, setDialog] = useState<'bio' | 'remove' | 'block' | null>(null)
  const song = useNowTrack()

  if (!p) {
    return (
      <Page>
        {res.error ? (
          <ErrorState message={res.error} onRetry={res.reload} />
        ) : (
          <div className="flex justify-center py-20">
            <Spinner />
          </div>
        )}
      </Page>
    )
  }

  const leave = async (): Promise<void> => {
    try {
      await (dialog === 'block' ? api.blockPerson(id, true) : api.removeFriend(id))
      setDialog(null)
      back()
    } catch (err) {
      useUi.getState().toast(describeError(err), 'error')
    } finally {
      refreshFriends()
    }
  }
  const more = !p.me && (
    <button
      type="button"
      aria-label={tr('profile.more')}
      aria-haspopup="menu"
      onClick={(e) => {
        const r = e.currentTarget.getBoundingClientRect()
        open(r.left, r.bottom + 6)
      }}
      className="btn btn-quiet btn-icon"
    >
      <MoreHorizontal />
    </button>
  )
  const empty = p.playlists.length === 0 && !p.topTracks?.length
  return (
    <Page>
      <header className="page-head profile-head field fade-up" style={personField(p)}>
        <PersonAvatar person={p} size={168} className="profile-photo" />
        <div className="min-w-0 flex-1">
          <h1 className={`hero-title ${p.name.length > 16 ? 'hero-m' : 'hero-l'}`}>{p.name}</h1>
          {p.bio && <p className="mt-2 text-base break-words text-fg-muted md:text-[17px]">{p.bio}</p>}
          <div className="mt-5 flex flex-wrap gap-2.5 max-md:justify-center">
            {p.me ? (
              <>
                <button type="button" onClick={() => setDialog('bio')} className="btn btn-light">
                  <Pencil /> {tr('profile.edit')}
                </button>
                <button type="button" onClick={() => go({ name: 'privacy' })} className="btn btn-quiet">
                  <Lock /> {tr('profile.privacy')}
                </button>
              </>
            ) : (
              <>
                {chat && (
                  <button type="button" onClick={() => go({ name: 'chat', id: p.id })} className="btn btn-light">
                    <MessageCircle /> {tr('chat.write')}
                  </button>
                )}
                {song && !isStreamed(song) && (
                  <button type="button" onClick={() => useSendSong.getState().open(song, p.id)} className={chat ? 'btn btn-quiet' : 'btn btn-light'}>
                    <Send /> {tr('profile.send')}
                  </button>
                )}
                {more}
              </>
            )}
          </div>
        </div>
        {p.now && <NowPlaying track={p.now} />}
      </header>
      {p.me && mine.data && !mine.data.showProfile && (
        <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-3 rounded-[18px] bg-white/[0.07] px-5 py-4">
          <p className="min-w-0 flex-1 basis-64 text-[15px]">{tr('profile.hidden')}</p>
          <button type="button" onClick={() => go({ name: 'privacy' })} className="btn btn-main">
            {tr('profile.choose')}
          </button>
        </div>
      )}
      {p.match && <Match person={p} match={p.match} />}
      <Shelf title={tr(p.me ? 'profile.myLists' : 'profile.lists')} cards={p.playlists.map((item) => ({ kind: 'playlist' as const, item: { ...item, owner: undefined } }))} />
      {(p.topTracks?.length ?? 0) > 0 && (
        <section className="page-section">
          <SectionHeader title={tr(p.me ? 'profile.myTop' : 'profile.top')} />
          <SongTiles tracks={p.topTracks!} context={{ type: 'tracks', id: `top:${p.id}`, name: tr('profile.topName', { name: p.name }) }} />
          {(p.topArtists?.length ?? 0) > 0 && <p className="mt-4 text-[15px] text-fg-muted">{tr('profile.artists', { artists: p.topArtists!.join(', ') })}</p>}
        </section>
      )}
      {empty && <p className="py-16 text-center text-[15px] text-fg-muted">{tr(p.me ? 'profile.emptyMe' : 'profile.empty')}</p>}
      {menu && (
        <Menu
          x={menu.x}
          y={menu.y}
          onClose={close}
          items={[
            { label: tr('profile.remove'), icon: <UserMinus />, onSelect: () => setDialog('remove') },
            { label: tr('profile.block'), icon: <Ban />, onSelect: () => setDialog('block') }
          ]}
        />
      )}
      {dialog === 'bio' && <BioDialog bio={p.bio} onClose={() => setDialog(null)} />}
      {(dialog === 'remove' || dialog === 'block') && (
        <Modal
          title={tr(dialog === 'block' ? 'profile.blockAsk' : 'profile.removeAsk', { name: p.name })}
          description={tr(dialog === 'block' ? 'profile.blockHint' : 'profile.removeHint')}
          onClose={() => setDialog(null)}
          footer={
            <>
              <button type="button" onClick={() => setDialog(null)} className="btn btn-quiet">
                {tr('common.cancel')}
              </button>
              <button type="button" onClick={() => void leave()} className="btn btn-main">
                {tr(dialog === 'block' ? 'profile.block' : 'profile.remove')}
              </button>
            </>
          }
        />
      )}
    </Page>
  )
}
