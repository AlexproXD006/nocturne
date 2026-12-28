import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowDown, Check, ChevronLeft, Forward, Headphones, ListMusic, ListPlus, Music2, Play, Send, Trash2 } from 'lucide-react'
import type { ChatMessage, ChatPerson, Track } from '../api/types'
import { loadOlder, send, useChat, useDeleteMessage, useMarkRead } from '../hooks/useChat'
import { artistNames, clockTime, dayName } from '../lib/format'
import { useNav } from '../store/nav'
import { useOutbox, type Outgoing } from '../store/chat'
import { usePlaylistUi } from '../store/playlists'
import { useSendSong } from '../store/sendSong'
import { useUi } from '../store/ui'
import { useT, type MessageKey } from '../i18n'
import { usePush } from '../services'
import { ChatSongDialog } from '../components/ChatSongDialog'
import { Artwork, ErrorState, IconButton, Spinner, cx } from '../components/common'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { PersonAvatar } from '../components/people'
import { usePlaylistsEnabled } from '../components/Playlists'
import { TopBar } from '../components/Shell'
import { playOne } from './Friends'

const TEXT_MAX = 2000
/** From here on it says how much is left. */
const TEXT_LONG = 1800
/** Messages of one person this close together are one group, with the time at its end. */
const GROUP_MS = 5 * 60_000
/** This close to the end it is at the end: what arrives is followed. */
const NEAR_END = 60
/** This close to the beginning the ones before are asked for. */
const NEAR_START = 400
const NONE: Outgoing[] = []

/** What became of a song of mine: only what did happen is said. */
const NEWS: { key: 'heard' | 'kept' | 'forwarded'; label: MessageKey; icon: typeof Headphones }[] = [
  { key: 'heard', label: 'chat.heard', icon: Headphones },
  { key: 'kept', label: 'chat.kept', icon: ListMusic },
  { key: 'forwarded', label: 'chat.forwarded', icon: Forward }
]

function watchVisible(fn: () => void): () => void {
  document.addEventListener('visibilitychange', fn)
  return () => document.removeEventListener('visibilitychange', fn)
}

/** Whether this page can be seen: not with the window hidden, nor under the full screen player. */
function useShown(): boolean {
  const covered = useUi((s) => s.fullscreen || s.videoFull)
  return useSyncExternalStore(watchVisible, () => document.visibilityState === 'visible') && !covered
}

interface Row {
  message: ChatMessage
  /** Said above it, when the day changes. */
  day?: string
  /** First and last of those that one person wrote in a row. */
  first: boolean
  last: boolean
}

function toRows(items: ChatMessage[]): Row[] {
  const days = items.map((m) => new Date(m.at).toDateString())
  const together = (i: number): boolean =>
    i > 0 && i < items.length && items[i]!.mine === items[i - 1]!.mine && days[i] === days[i - 1] && Date.parse(items[i]!.at) - Date.parse(items[i - 1]!.at) < GROUP_MS
  return items.map((message, i) => ({
    message,
    ...(days[i] !== days[i - 1] && { day: dayName(message.at) }),
    first: !together(i),
    last: !together(i + 1)
  }))
}

function SongCard({ track, received }: { track: Track; /** Somebody sent it to me: it can be kept and sent on from here. */ received: boolean }): ReactNode {
  const tr = useT()
  const playlists = usePlaylistsEnabled()
  return (
    <div className="chat-song">
      <div className="flex items-center gap-3">
        <Artwork images={track.artwork} size={56} className="h-14 w-14 shrink-0" rounded="rounded-[10px]" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[15px] font-semibold">{track.title}</p>
          <p className="truncate text-[13px] text-fg-muted">{artistNames(track.artists)}</p>
        </div>
        <button type="button" onClick={() => playOne(track)} aria-label={tr('card.play', { title: track.title })} className="play-dot h-11 w-11 shrink-0">
          <Play className="is-play h-5 w-5" fill="currentColor" />
        </button>
      </div>
      {received && (
        <div className="mt-2.5 flex flex-wrap gap-2">
          {playlists && (
            <button type="button" onClick={() => usePlaylistUi.getState().openPicker([track])} aria-label={tr('chat.keepSong', { title: track.title })} className="btn btn-quiet btn-small">
              <ListPlus /> {tr('chat.keep')}
            </button>
          )}
          <button type="button" onClick={() => useSendSong.getState().open(track)} aria-label={tr('chat.forwardSong', { title: track.title })} className="btn btn-quiet btn-small">
            <Forward /> {tr('chat.forward')}
          </button>
        </div>
      )}
    </div>
  )
}

function Message({ row, name, read, onDelete }: { row: Row; name: string; /** The last of mine they have read. */ read: boolean; onDelete: (message: ChatMessage) => void }): ReactNode {
  const tr = useT()
  const { message, first, last } = row
  const { mine, text, track } = message
  const news = NEWS.filter(({ key }) => message[key])
  return (
    <div data-id={message.id} className={cx('chat-row', mine && 'is-mine', first && 'is-first')}>
      <div className="chat-line">
        <div className="chat-said">
          <span className="sr-only">{mine ? tr('chat.mine') : tr('chat.theirs', { name })} </span>
          {track && <SongCard track={track} received={!mine} />}
          {track === null && (
            <p className="chat-song flex items-center gap-2.5 text-sm text-fg-muted">
              <Music2 className="h-4 w-4 shrink-0" aria-hidden /> {tr('chat.songGone')}
            </p>
          )}
          {text && <p className="chat-bubble">{text}</p>}
        </div>
        {mine && (
          <IconButton label={tr('chat.delete')} size="sm" onClick={() => onDelete(message)} className="chat-delete">
            <Trash2 className="h-4 w-4" />
          </IconButton>
        )}
      </div>
      {news.length > 0 && (
        <ul className="chat-news">
          {news.map(({ key, label, icon: Icon }) => (
            <li key={key}>
              <Icon className="h-3.5 w-3.5" aria-hidden /> {tr(label)}
            </li>
          ))}
        </ul>
      )}
      {(last || read) && (
        <p className="chat-under">
          {last && <time dateTime={message.at}>{clockTime(message.at)}</time>}
          {read && (
            <span className="inline-flex items-center gap-1">
              <Check className="h-3.5 w-3.5" aria-hidden /> {tr('chat.read')}
            </span>
          )}
        </p>
      )}
    </div>
  )
}

function OnItsWay({ message }: { message: Outgoing }): ReactNode {
  const tr = useT()
  return (
    <div className="chat-row is-mine is-first opacity-60">
      <div className="chat-line">
        <div className="chat-said">
          <span className="sr-only">{tr('chat.mine')} </span>
          {message.track && <SongCard track={message.track} received={false} />}
          {message.text && <p className="chat-bubble">{message.text}</p>}
        </div>
      </div>
      <p className="chat-under">{tr('chat.sending')}</p>
    </div>
  )
}

function Composer({ friend, onSend }: { friend: string; onSend: (text: string, track?: Track) => void }): ReactNode {
  const tr = useT()
  const text = useOutbox((s) => s.drafts[friend] ?? '')
  const write = useOutbox((s) => s.write)
  const [picking, setPicking] = useState(false)
  const box = useRef<HTMLTextAreaElement>(null)
  const length = [...text.trim()].length
  const ready = length > 0 && length <= TEXT_MAX

  // As tall as what is written, up to the limit in the style sheet.
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [text])
  // With a mouse there is a keyboard on the table. On a phone it would cover half of the conversation.
  useEffect(() => {
    if (!touch()) box.current?.focus({ preventScroll: true })
  }, [])

  const submit = (e?: FormEvent): void => {
    e?.preventDefault()
    if (!ready) return
    write(friend, '')
    onSend(text.trim())
  }
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key !== 'Enter' || e.shiftKey || touch()) return
    // Choosing a word in the window of a Japanese or Chinese keyboard is not sending (229: Safari says it late).
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    e.preventDefault()
    submit()
  }
  return (
    <form onSubmit={submit} className="chat-write">
      <button type="button" onClick={() => setPicking(true)} aria-label={tr('chat.song')} title={tr('chat.song')} className="btn btn-quiet btn-icon">
        <Music2 />
      </button>
      <div className="min-w-0 flex-1">
        <textarea ref={box} rows={1} value={text} onChange={(e) => write(friend, e.target.value)} onKeyDown={onKeyDown} aria-label={tr('chat.box')} placeholder={tr('chat.box')} className="input chat-text" />
        {length > TEXT_LONG && (
          <p role="status" className={cx('mt-1 px-4 text-[13px] tabular-nums', length > TEXT_MAX ? 'font-semibold text-fg' : 'text-fg-muted')}>
            {tr('chat.tooLong', { n: length, max: TEXT_MAX })}
          </p>
        )}
      </div>
      {/* The box keeps the focus, and the phone its keyboard. */}
      <button type="submit" disabled={!ready} onMouseDown={(e) => e.preventDefault()} aria-label={tr('chat.send')} title={tr('chat.send')} className="btn btn-main btn-icon">
        <Send />
      </button>
      {picking && (
        <ChatSongDialog
          onClose={() => setPicking(false)}
          onPick={(track) => {
            setPicking(false)
            onSend('', track)
          }}
        />
      )}
    </form>
  )
}

/** Offered once, above the box, without getting in the way of writing. */
function PushOffer(): ReactNode {
  const tr = useT()
  const id = useId()
  const { offer, busy, error, turnOn, notNow } = usePush()
  if (!offer) return null
  const accept = async (): Promise<void> => {
    await turnOn()
    // The line goes away: it can only be undone in the settings of the browser.
    if (usePush.getState().status === 'denied') useUi.getState().toast(tr('push.deniedWeb'), 'error')
  }
  return (
    <div className="mx-auto w-full max-w-[820px] flex-none px-[var(--gutter)] pt-2">
      <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2 rounded-[14px] bg-white/[0.07] px-3 py-2">
        <p id={id} className="min-w-0 flex-1 basis-48 text-sm text-fg">
          {tr('push.offer')}
        </p>
        <div className="flex gap-2">
          {/* The box keeps the focus, and the phone its keyboard: nothing moves under the finger. */}
          <button type="button" disabled={busy} onMouseDown={(e) => e.preventDefault()} onClick={() => void accept()} aria-describedby={id} className="btn btn-light btn-small">
            {tr('push.turnOn')}
          </button>
          <button type="button" disabled={busy} onMouseDown={(e) => e.preventDefault()} onClick={notNow} aria-describedby={id} className="btn btn-quiet btn-small">
            {tr('push.notNow')}
          </button>
        </div>
        {error && (
          <p role="alert" className="w-full text-[13px] text-fg-muted">
            {error}
          </p>
        )}
      </div>
    </div>
  )
}

const touch = (): boolean => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches

function Header({ person }: { person: ChatPerson | undefined }): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  const { canBack, back } = useNav()
  return (
    <div className="flex items-center gap-1">
      <IconButton label={tr('nav.back')} size="lg" onClick={() => (canBack ? back() : go({ name: 'friends' }))} className="cg-iconbtn -ml-4 text-fg md:hidden">
        <ChevronLeft className="h-7 w-7" />
      </IconButton>
      {person?.gone ? (
        <div className="flex min-w-0 items-center gap-3">
          <PersonAvatar person={person} size={40} className="h-10 w-10" />
          <h1 className="truncate text-[17px] font-semibold">{tr('chat.nobody')}</h1>
        </div>
      ) : (
        person && (
          <h1 className="min-w-0">
            <button type="button" onClick={() => go({ name: 'profile', id: person.id })} aria-label={tr('friends.open', { name: person.name })} className="flex max-w-full items-center gap-3 rounded-[14px] py-1 pr-3 text-left">
              <PersonAvatar person={person} size={40} className="h-10 w-10 text-base" />
              <span className="min-w-0 truncate text-[17px] font-semibold">{person.name}</span>
            </button>
          </h1>
        )
      )}
    </div>
  )
}

/** What two friends write to each other. It opens at its end; the box to write in is always in sight. */
export function ChatPage({ id }: { id: string }): ReactNode {
  const tr = useT()
  const { data: chat, error, reload, missing } = useChat(id)
  const sending = useOutbox((s) => s.sending[id]) ?? NONE
  const remove = useDeleteMessage(id)
  const [deleting, setDeleting] = useState<ChatMessage | null>(null)
  const [fresh, setFresh] = useState(false)
  const [before, setBefore] = useState<'loading' | 'failed' | null>(null)
  useMarkRead(id, chat, useShown())

  useEffect(() => {
    if (!missing) return
    useUi.getState().toast(tr('chat.missing'), 'error')
    const { stack, index, back, replace } = useNav.getState()
    if (stack[index - 1]?.name === 'friends') back()
    else replace({ name: 'friends' })
    // Once: a change of language does not say it again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [missing])

  const log = useRef<HTMLDivElement>(null)
  /** At the end, and staying there. */
  const following = useRef(true)
  /** The first message in sight and how far it is from the top: it must not move when something above it changes. */
  const anchor = useRef<{ id: string; top: number } | null>(null)
  const known = useRef<Set<string> | null>(null)

  const remember = useCallback((el: HTMLElement): void => {
    const top = el.getBoundingClientRect().top
    for (const row of el.querySelectorAll<HTMLElement>('[data-id]')) {
      const box = row.getBoundingClientRect()
      if (box.bottom <= top) continue
      anchor.current = { id: row.dataset['id']!, top: box.top - top }
      return
    }
    anchor.current = null
  }, [])

  const more = chat?.more === true
  const loadBefore = useCallback(async (): Promise<void> => {
    setBefore('loading')
    try {
      await loadOlder(id)
      setBefore(null)
    } catch {
      setBefore('failed')
    }
  }, [id])
  /** Only by itself while it works: after a failure there is a button. */
  const wantBefore = useCallback(
    (el: HTMLElement): void => {
      if (more && before === null && el.clientHeight > 0 && el.scrollTop < NEAR_START && (!following.current || el.scrollHeight <= el.clientHeight + NEAR_START)) void loadBefore()
    },
    [more, before, loadBefore]
  )

  useLayoutEffect(() => {
    const el = log.current
    if (!el || !chat) return
    if (following.current) el.scrollTop = el.scrollHeight
    else {
      const held = anchor.current
      const row = held && [...el.querySelectorAll<HTMLElement>('[data-id]')].find((r) => r.dataset['id'] === held.id)
      if (row) el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - held.top
      remember(el)
    }
    const last = chat.items.at(-1)
    if (known.current && last && !last.mine && !known.current.has(last.id) && !following.current) setFresh(true)
    known.current = new Set(chat.items.map((m) => m.id))
    wantBefore(el)
  }, [chat, sending, before, remember, wantBefore])

  // The keyboard, a longer text or a turned phone take room from it: the end stays in sight.
  const loaded = chat !== undefined
  useEffect(() => {
    const el = log.current
    if (!el || typeof ResizeObserver !== 'function') return
    const seen = new ResizeObserver(() => {
      if (following.current) el.scrollTop = el.scrollHeight
    })
    seen.observe(el)
    return () => seen.disconnect()
  }, [loaded])

  const toEnd = (): void => {
    following.current = true
    setFresh(false)
    if (log.current) log.current.scrollTop = log.current.scrollHeight
  }

  const rows = useMemo(() => toRows(chat?.items ?? []), [chat?.items])
  const lastRead = useMemo(() => chat?.items.filter((m) => m.mine && m.read).at(-1)?.id, [chat?.items])
  const name = chat?.person.gone ? tr('chat.nobody') : (chat?.person.name ?? '')
  return (
    <div className="chat-page">
      <TopBar solid>
        <Header person={chat?.person} />
      </TopBar>
      {!chat && (
        <div className="flex flex-1 justify-center py-20">{error && !missing ? <ErrorState message={error} onRetry={reload} /> : <Spinner />}</div>
      )}
      {chat && (
        <div className="relative min-h-0 flex-1">
          <div
            ref={log}
            tabIndex={0}
            role="region"
            aria-label={tr('chat.with', { name })}
            onScroll={(e) => {
              const el = e.currentTarget
              following.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_END
              if (following.current) setFresh(false)
              else remember(el)
              wantBefore(el)
            }}
            className="chat-scroll"
          >
            {/* The ones from before are not news to be read aloud. */}
            <div role="log" aria-live={before === 'loading' ? 'off' : 'polite'} aria-label={tr('chat.with', { name })} className="chat-log">
              {more && (
                <button type="button" disabled={before === 'loading'} onClick={() => void loadBefore()} className="btn btn-quiet btn-small mb-4 self-center">
                  {before === 'loading' && <Spinner className="h-4 w-4" />} {tr('chat.older')}
                </button>
              )}
              {rows.length + sending.length === 0 && <p className="py-10 text-center text-[15px] text-fg-muted">{tr('chat.empty')}</p>}
              {rows.map((row) => (
                <Fragment key={row.message.id}>
                  {row.day && <h2 className="chat-day">{row.day}</h2>}
                  <Message row={row} name={name} read={row.message.id === lastRead} onDelete={setDeleting} />
                </Fragment>
              ))}
              {sending.map((m) => (
                <OnItsWay key={m.key} message={m} />
              ))}
            </div>
          </div>
          {fresh && (
            <button type="button" onClick={toEnd} className="btn btn-light chat-fresh">
              <ArrowDown /> {tr('chat.fresh')}
            </button>
          )}
        </div>
      )}
      {chat &&
        (chat.person.gone ? (
          <p className="chat-write justify-center py-5 text-center text-[15px] text-fg-muted">{tr('chat.cannot')}</p>
        ) : (
          <>
            <PushOffer />
            <Composer
              friend={id}
              onSend={(text, track) => {
                following.current = true
                setFresh(false)
                send(id, text, track)
              }}
            />
          </>
        ))}
      {deleting && (
        <ConfirmDialog title={tr('chat.deleteAsk')} message={tr('chat.deleteHint')} confirmLabel={tr('chat.deleteYes')} tone="danger" onConfirm={() => remove(deleting)} onClose={() => setDeleting(null)} />
      )}
    </div>
  )
}
