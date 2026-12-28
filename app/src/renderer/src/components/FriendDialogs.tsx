import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { Check, Copy, RotateCw, Send, Share2 } from 'lucide-react'
import type { Person, Track } from '../api/types'
import { describeError } from '../api/errors'
import { api, platform } from '../services'
import { FRIENDS, refreshFriends, useChatEnabled, useFriends } from '../hooks/useFriends'
import { useResource } from '../hooks/useResource'
import { artistNames } from '../lib/format'
import { canNativeShareText, copyText, nativeShareText } from '../lib/shareText'
import { useNav } from '../store/nav'
import { useSendSong } from '../store/sendSong'
import { useUi } from '../store/ui'
import { useT } from '../i18n'
import { Artwork, ErrorState, Spinner } from './common'
import { Modal } from './Modal'
import { inputClass } from '../pages/admin/ui'
import { PersonAvatar } from './people'

const NOTE_MAX = 200

/** Ask somebody by their user name, or give them my link so that they ask me. */
export function AddFriendDialog({ onClose }: { onClose: () => void }): ReactNode {
  const tr = useT()
  const toast = useUi((s) => s.toast)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [asked, setAsked] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const invite = useResource(`${FRIENDS}invite`, () => api.myInvite())
  const [renewed, setRenewed] = useState<string | null>(null)
  const url = renewed ?? invite.data?.url

  const ask = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    const username = name.trim()
    if (!username || busy) return
    setBusy(true)
    setError(null)
    try {
      await api.askFriend({ username })
      setAsked(username)
      setName('')
      refreshFriends()
    } catch (err) {
      setError(describeError(err))
    } finally {
      setBusy(false)
    }
  }
  const copy = async (): Promise<void> => {
    try {
      await copyText(url!)
      toast(tr('share.linkCopied'))
    } catch {
      toast(tr('share.copyFailed'), 'error')
    }
  }
  const share = (): void => void nativeShareText(platform.kind, tr('friends.inviteText', { url: url! })).catch(() => toast(tr('card.shareFailed'), 'error'))
  const renew = async (): Promise<void> => {
    try {
      setRenewed((await api.myInvite(true)).url)
      toast(tr('friends.renewed'))
    } catch (err) {
      toast(describeError(err), 'error')
    }
  }

  return (
    <Modal title={tr('friends.add')} onClose={onClose}>
      <form onSubmit={(e) => void ask(e)}>
        <label htmlFor="friend-name" className="mb-2 block text-sm font-semibold">
          {tr('friends.byName')}
        </label>
        <div className="flex gap-2">
          <input
            id="friend-name"
            data-autofocus
            value={name}
            maxLength={64}
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setName(e.target.value)}
            className={`${inputClass} min-w-0`}
          />
          <button type="submit" disabled={!name.trim() || busy} className="btn btn-main">
            {tr('friends.ask')}
          </button>
        </div>
        <p role="status" className="mt-2 min-h-5 text-[13px] text-fg-muted">
          {error ?? (asked && tr('friends.asked', { name: asked }))}
        </p>
      </form>
      <section className="mt-5">
        <h3 className="text-sm font-semibold">{tr('friends.link')}</h3>
        <p className="mt-0.5 mb-3 text-[13px] text-fg-muted">{tr('friends.linkHint')}</p>
        {invite.error && !url ? (
          <p role="alert" className="text-[13px] text-fg-muted">{invite.error}</p>
        ) : (
          <>
            <input readOnly value={url ?? ''} aria-label={tr('friends.link')} onFocus={(e) => e.currentTarget.select()} className={`${inputClass} truncate`} />
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" disabled={!url} onClick={() => void copy()} className="btn btn-quiet !flex-1">
                <Copy /> {tr('share.copyLink')}
              </button>
              {canNativeShareText(platform.kind) && (
                <button type="button" disabled={!url} onClick={share} className="btn btn-quiet !flex-1">
                  <Share2 /> {tr('share.shareLink')}
                </button>
              )}
              <button type="button" disabled={!url} onClick={() => void renew()} aria-label={tr('friends.renew')} title={tr('friends.renew')} className="btn btn-quiet btn-icon">
                <RotateCw />
              </button>
            </div>
          </>
        )}
      </section>
    </Modal>
  )
}

/** Opened from somebody's link: who they are, and asking them. */
export function InviteDialog({ token, onClose }: { token: string; onClose: () => void }): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  const toast = useUi((s) => s.toast)
  const [person, setPerson] = useState<Person | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let gone = false
    api
      .friendInvite(token)
      .then((p) => {
        if (gone) return
        if (!p.me && !p.friend) return setPerson(p)
        go({ name: 'profile', id: p.id })
        onClose()
      })
      .catch((err: unknown) => {
        if (gone) return
        toast(describeError(err), 'error')
        onClose()
      })
    return () => {
      gone = true
    }
    // Only the token decides what is shown.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token])
  if (!person) return null
  const ask = async (): Promise<void> => {
    setBusy(true)
    try {
      await api.askFriend({ invite: token })
      refreshFriends()
      toast(tr('friends.asked', { name: person.name }))
      go({ name: 'friends' })
      onClose()
    } catch (err) {
      toast(describeError(err), 'error')
      setBusy(false)
    }
  }
  return (
    <Modal
      title={tr('friends.inviteTitle', { name: person.name })}
      onClose={onClose}
      dismissible={!busy}
      footer={
        <>
          <button type="button" onClick={onClose} disabled={busy} className="btn btn-quiet">
            {tr('friends.notNow')}
          </button>
          <button type="button" data-autofocus onClick={() => void ask()} disabled={busy} className="btn btn-main">
            {tr('friends.askThem')}
          </button>
        </>
      }
    >
      <div className="flex items-center gap-4">
        <PersonAvatar person={person} size={64} className="h-16 w-16 text-2xl" />
        <p className="min-w-0 text-[15px] text-fg-muted">{tr('friends.inviteHint')}</p>
      </div>
    </Modal>
  )
}

function SendSong({ track, to, onClose }: { track: Track; to: string | null; onClose: () => void }): ReactNode {
  const tr = useT()
  const friends = useFriends()
  const chat = useChatEnabled()
  const [note, setNote] = useState('')
  const [state, setState] = useState<Record<string, 'sending' | 'sent'>>({})
  const people = [...(friends.data?.friends ?? [])].sort((a, b) => Number(b.id === to) - Number(a.id === to))
  const send = async (p: Person): Promise<void> => {
    setState((s) => ({ ...s, [p.id]: 'sending' }))
    try {
      if (chat) {
        await api.sendMessage(p.id, { text: note.trim(), trackId: track.id })
        refreshFriends()
      } else await api.sendSong(p.id, track.id, note.trim())
      setState((s) => ({ ...s, [p.id]: 'sent' }))
    } catch (err) {
      setState(({ [p.id]: _, ...rest }) => rest)
      useUi.getState().toast(describeError(err), 'error')
    }
  }
  return (
    <Modal title={tr('tl.sendToFriend')} onClose={onClose}>
      <div className="flex items-center gap-3">
        <Artwork images={track.artwork} size={56} className="h-14 w-14 shrink-0" rounded="rounded-[10px]" />
        <div className="min-w-0">
          <p className="truncate text-[15px] font-semibold">{track.title}</p>
          <p className="truncate text-[13px] text-fg-muted">{artistNames(track.artists)}</p>
        </div>
      </div>
      <input value={note} maxLength={NOTE_MAX} onChange={(e) => setNote(e.target.value)} aria-label={tr('friends.note')} placeholder={tr('friends.note')} className={`${inputClass} mt-4`} />
      {friends.error && !friends.data ? (
        <ErrorState message={friends.error} onRetry={friends.reload} />
      ) : !friends.data ? (
        <div className="flex justify-center py-8">
          <Spinner />
        </div>
      ) : people.length === 0 ? (
        <p className="py-6 text-center text-[15px] text-fg-muted">{tr('friends.none')}</p>
      ) : (
        <ul className="mt-3">
          {people.map((p) => (
            <li key={p.id} className="flex h-16 items-center gap-3">
              <PersonAvatar person={p} size={44} className="h-11 w-11 text-base" />
              <span className="min-w-0 flex-1 truncate text-[15px] font-semibold">{p.name}</span>
              <button
                type="button"
                disabled={state[p.id] !== undefined}
                aria-label={tr(state[p.id] === 'sent' ? 'friends.sentTo' : 'friends.sendTo', { name: p.name })}
                onClick={() => void send(p)}
                className="btn btn-quiet"
              >
                {state[p.id] === 'sent' ? <Check /> : <Send />}
                {tr(state[p.id] === 'sent' ? 'friends.sent' : 'friends.send')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  )
}

export function SendSongHost(): ReactNode {
  const { track, to, close } = useSendSong()
  return track ? <SendSong key={track.id} track={track} to={to} onClose={close} /> : null
}
