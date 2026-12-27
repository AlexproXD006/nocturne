import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, Copy, Headphones, ListPlus, Play, Share2, UserPlus, X } from 'lucide-react'
import type { Person, TogetherInvite, TogetherRoom } from '../api/types'
import { describeError } from '../api/errors'
import { api, platform, playback, useConnect, useSession, useTogether } from '../services'
import { FRIENDS, useFriends, useSocial } from '../hooks/useFriends'
import { useResource, type ResourceState } from '../hooks/useResource'
import { artistNames } from '../lib/format'
import { canNativeShareText, copyText, nativeShareText } from '../lib/shareText'
import { useUi } from '../store/ui'
import { useT } from '../i18n'
import { Artwork, IconButton, SectionHeader, cx } from './common'
import { Modal } from './Modal'
import { PersonAvatar } from './people'

/** True when the server lets several people listen at once (capabilities.listenTogether). */
export function useTogetherEnabled(): boolean {
  return useSession((s) => s.server?.capabilities?.listenTogether === true)
}

/** The group I have on the server (maybe from another device) and those I am invited to. */
function useTogetherOverview(on = true): ResourceState<{ room: TogetherRoom | null; invites: TogetherInvite[] }> {
  const enabled = useTogetherEnabled()
  return useResource(enabled && on ? `${FRIENDS}together` : null, () => api.together())
}

/** Opens or joins a group, telling why when it can't be. True when it went well. */
async function enter(go: () => Promise<void>): Promise<boolean> {
  try {
    await go()
    return true
  } catch (err) {
    useUi.getState().toast(describeError(err), 'error')
    return false
  }
}

/** With whom: "With Marta and 2 more". */
function useCompany(room: TogetherRoom | null): string {
  const tr = useT()
  const me = useSession((s) => s.session?.user.id)
  if (!room) return ''
  const others = room.people.filter((p) => p.id !== me)
  const first = others.find((p) => p.id === room.host.id) ?? others[0]
  if (!first) return tr('together.alone')
  return others.length === 1 ? tr('together.with', { name: first.name }) : tr('together.withMore', { name: first.name, count: others.length - 1 })
}

/** Says with whom this device is listening, and opens the group. Nothing out of one. `icon`: without words, where there is no room. */
export function TogetherBadge({ className, icon = false }: { className?: string; icon?: boolean }): ReactNode {
  const tr = useT()
  const room = useTogether((s) => s.room)
  const held = useTogether((s) => s.held)
  const show = useTogether((s) => s.show)
  const company = useCompany(room)
  if (!room) return null
  const label = held ? tr('together.held') : company
  return (
    <button
      type="button"
      aria-label={tr('together.openGroup', { who: label })}
      title={label}
      onClick={(e) => {
        e.stopPropagation()
        show()
      }}
      className={cx(icon ? 'flex shrink-0 items-center justify-center rounded-full text-accent active:scale-90' : 'chip', className)}
    >
      <Headphones className={icon ? 'h-5 w-5' : undefined} />
      {!icon && <span className="max-w-36 truncate">{label}</span>}
    </button>
  )
}

/** The way in from the devices panel. */
export function TogetherEntry({ onOpen }: { onOpen: () => void }): ReactNode {
  const tr = useT()
  const on = useTogetherEnabled()
  const room = useTogether((s) => s.room)
  const show = useTogether((s) => s.show)
  const company = useCompany(room)
  if (!on) return null
  return (
    <button
      type="button"
      onClick={() => {
        onOpen()
        show()
      }}
      className="dev-row mt-1 w-full text-left transition-colors hover:bg-white/[0.07]"
    >
      <span className={cx('dev-icon', room && 'text-accent')}>
        <Headphones />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[15px] font-semibold">{tr('together.title')}</span>
        <span className="block truncate text-[13px] text-fg-muted">{room ? company : tr('together.entryHint')}</span>
      </span>
    </button>
  )
}

/** "Listen together" at the top of the friends page. */
export function TogetherButton(): ReactNode {
  const tr = useT()
  const on = useTogetherEnabled()
  const active = useTogether((s) => s.room !== null)
  const show = useTogether((s) => s.show)
  if (!on) return null
  return (
    <button type="button" onClick={show} aria-label={tr('together.title')} className={cx('btn max-md:btn-icon', active ? 'btn-light' : 'btn-quiet')}>
      <Headphones /> <span className="max-md:hidden">{tr('together.title')}</span>
    </button>
  )
}

function InviteRow({ invite, onJoined }: { invite: TogetherInvite; onJoined?: () => void }): ReactNode {
  const tr = useT()
  const [busy, setBusy] = useState(false)
  const reload = useTogetherOverview().reload
  const join = async (): Promise<void> => {
    setBusy(true)
    if (await enter(() => useTogether.getState().join(invite.code))) return onJoined?.()
    setBusy(false)
    reload()
  }
  return (
    <li className="flex min-h-16 items-center gap-3 py-1">
      <PersonAvatar person={invite.host} size={48} className="h-12 w-12 text-lg" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[15px] font-semibold">{invite.host.name}</span>
        <span className="block truncate text-[13px] text-fg-muted">{tr('together.listeners', { count: invite.listeners })}</span>
      </span>
      <button type="button" disabled={busy} onClick={() => void join()} aria-label={tr('together.joinWho', { name: invite.host.name })} className="btn btn-main">
        {tr('together.join')}
      </button>
    </li>
  )
}

/** Friends who are waiting for me, in the friends page. */
export function TogetherInvites(): ReactNode {
  const tr = useT()
  const { data } = useTogetherOverview()
  const here = useTogether((s) => s.room?.code)
  const invites = (data?.invites ?? []).filter((i) => i.code !== here)
  if (invites.length === 0) return null
  return (
    <section className="page-section">
      <SectionHeader title={tr('together.invites')} />
      <ul>
        {invites.map((i) => (
          <InviteRow key={i.code} invite={i} />
        ))}
      </ul>
    </section>
  )
}

/** Not in a group: opening one, or joining those I am invited to. */
function StartDialog({ onClose }: { onClose: () => void }): ReactNode {
  const tr = useT()
  const { data } = useTogetherOverview()
  const remote = useConnect((s) => s.remote?.name)
  const [busy, setBusy] = useState(false)
  const mine = data?.room
  const start = async (): Promise<void> => {
    setBusy(true)
    const { host, join } = useTogether.getState()
    await enter(() => (mine?.me === 'guest' ? join(mine.code) : host()))
    setBusy(false)
  }
  return (
    <Modal
      title={tr('together.title')}
      onClose={onClose}
      dismissible={!busy}
      footer={
        <button type="button" data-autofocus disabled={busy || remote !== undefined} onClick={() => void start()} className="btn btn-main">
          <Headphones /> {tr(mine ? 'together.goBack' : 'together.start')}
        </button>
      }
    >
      <p className="text-[15px] text-fg-muted">{tr(mine ? 'together.stillOpen' : 'together.intro')}</p>
      {remote !== undefined && (
        <p role="status" className="mt-4 rounded-[14px] bg-white/[0.07] p-3.5 text-sm">
          {tr('together.controlling', { name: remote })}
        </p>
      )}
      {(data?.invites.length ?? 0) > 0 && (
        <section className="mt-5">
          <h3 className="text-sm font-semibold">{tr('together.invites')}</h3>
          <ul className="mt-1">
            {data!.invites.map((i) => (
              <InviteRow key={i.code} invite={i} />
            ))}
          </ul>
        </section>
      )}
    </Modal>
  )
}

function People({ room }: { room: TogetherRoom }): ReactNode {
  const tr = useT()
  const me = useSession((s) => s.session?.user.id)
  return (
    <ul aria-label={tr('together.people')}>
      {room.people.map((p) => (
        <li key={p.id} className="flex min-h-14 items-center gap-3">
          <PersonAvatar person={p} size={40} className="h-10 w-10 text-base" />
          <span className="min-w-0 flex-1 truncate text-[15px] font-semibold">{p.id === me ? tr('together.you', { name: p.name }) : p.name}</span>
          {p.id === room.host.id && <span className="shrink-0 text-[13px] text-fg-muted">{tr('together.host')}</span>}
        </li>
      ))}
    </ul>
  )
}

function Suggestions(): ReactNode {
  const tr = useT()
  const list = useTogether((s) => s.suggestions)
  const answer = useTogether((s) => s.answer)
  if (list.length === 0) return null
  return (
    <section className="mt-5">
      <h3 className="text-sm font-semibold">{tr('together.suggestions')}</h3>
      <ul className="mt-1">
        {list.map(({ id, track, person }) => (
          <li key={id} className="flex min-h-16 items-center gap-3">
            <Artwork images={track.artwork} size={48} className="h-12 w-12 shrink-0" rounded="rounded-[10px]" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[15px] font-semibold">{track.title}</span>
              <span className="block truncate text-[13px] text-fg-muted">{`${artistNames(track.artists)}, ${person.name}`}</span>
            </span>
            <button type="button" onClick={() => answer(id, true)} aria-label={tr('together.playNext', { title: track.title })} title={tr('tl.playNext')} className="btn btn-quiet btn-icon">
              <ListPlus />
            </button>
            <IconButton label={tr('together.dismiss', { title: track.title })} size="lg" onClick={() => answer(id, false)} className="-mx-2">
              <X className="h-4 w-4" />
            </IconButton>
          </li>
        ))}
      </ul>
    </section>
  )
}

function InviteFriends({ room }: { room: TogetherRoom }): ReactNode {
  const tr = useT()
  const social = useSocial()
  const friends = useFriends()
  const [asked, setAsked] = useState<Record<string, 'asking' | 'asked'>>({})
  const people = (friends.data?.friends ?? []).filter((f) => !room.people.some((p) => p.id === f.id))
  if (!social || people.length === 0) return null
  const invite = async (p: Person): Promise<void> => {
    if (asked[p.id]) return
    setAsked((s) => ({ ...s, [p.id]: 'asking' }))
    if (await enter(() => api.inviteTogether(room.code, p.id))) setAsked((s) => ({ ...s, [p.id]: 'asked' }))
    else setAsked(({ [p.id]: _, ...rest }) => rest)
  }
  return (
    <section className="mt-5">
      <h3 className="text-sm font-semibold">{tr('together.inviteFriends')}</h3>
      <ul className="mt-1">
        {people.map((p) => {
          const done = asked[p.id] === 'asked'
          return (
            <li key={p.id} className="flex min-h-14 items-center gap-3">
              <PersonAvatar person={p} size={40} className="h-10 w-10 text-base" />
              <span className="min-w-0 flex-1 truncate text-[15px] font-semibold">{p.name}</span>
              <button type="button" aria-disabled={asked[p.id] !== undefined} aria-label={tr(done ? 'together.invitedWho' : 'together.inviteWho', { name: p.name })} onClick={() => void invite(p)} className="btn btn-quiet aria-disabled:cursor-default aria-disabled:opacity-50">
                {done ? <Check /> : <UserPlus />} {tr(done ? 'together.asked' : 'together.invite')}
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function GroupLink({ room }: { room: TogetherRoom }): ReactNode {
  const tr = useT()
  const toast = useUi((s) => s.toast)
  const copy = async (): Promise<void> => {
    try {
      await copyText(room.url)
      toast(tr('share.linkCopied'))
    } catch {
      toast(tr('share.copyFailed'), 'error')
    }
  }
  const share = (): void => void nativeShareText(platform.kind, tr('together.shareText', { url: room.url })).catch(() => toast(tr('card.shareFailed'), 'error'))
  return (
    <section className="mt-5">
      <h3 className="text-sm font-semibold">{tr('together.link')}</h3>
      <p className="mt-0.5 mb-3 text-[13px] text-fg-muted">{tr('together.linkHint')}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => void copy()} className="btn btn-quiet !flex-1">
          <Copy /> {tr('share.copyLink')}
        </button>
        {canNativeShareText(platform.kind) && (
          <button type="button" onClick={share} className="btn btn-quiet !flex-1">
            <Share2 /> {tr('share.shareLink')}
          </button>
        )}
      </div>
    </section>
  )
}

/** In a group: who is there, and what each one can do. */
function GroupDialog({ room, onClose }: { room: TogetherRoom; onClose: () => void }): ReactNode {
  const tr = useT()
  const held = useTogether((s) => s.held)
  const missing = useTogether((s) => s.missing)
  const leave = useTogether((s) => s.leave)
  const hosting = room.me === 'host'
  useTogether((s) => s.suggestions)
  const body = useRef<HTMLDivElement>(null)
  // A row can go away with the focus in it (they joined, it was answered): without this, Esc and Tab would no longer reach the dialog.
  useEffect(() => {
    if (document.activeElement === document.body) body.current?.closest<HTMLElement>('[role="dialog"]')?.focus()
  })
  return (
    <Modal
      title={tr('together.title')}
      onClose={onClose}
      footer={
        <button
          type="button"
          onClick={() => {
            onClose()
            leave()
          }}
          className="btn btn-quiet"
        >
          {tr(hosting ? 'together.end' : 'together.leave')}
        </button>
      }
    >
      <div ref={body}>
        <p className="mb-3 text-[15px] text-fg-muted">{hosting ? tr('together.hostHint') : tr('together.guestHint', { name: room.host.name })}</p>
        {(missing || held) && (
          <div role="status" className="mb-3 flex items-center gap-3 rounded-[14px] bg-white/[0.07] p-3.5">
            <span className="min-w-0 flex-1 text-sm">{tr(missing ? 'together.missing' : 'together.held')}</span>
            {!missing && (
              <button type="button" onClick={() => playback.play()} className="btn btn-main">
                <Play fill="currentColor" /> {tr('together.catchUp')}
              </button>
            )}
          </div>
        )}
        <People room={room} />
        {hosting && (
          <>
            <Suggestions />
            <InviteFriends room={room} />
            <GroupLink room={room} />
          </>
        )}
      </div>
    </Modal>
  )
}

/** The dialog of the group, wherever it is opened from. Mounted once at the root of the app. */
export function TogetherHost(): ReactNode {
  const on = useTogetherEnabled()
  const open = useTogether((s) => s.open)
  const hide = useTogether((s) => s.hide)
  const room = useTogether((s) => s.room)
  if (!open || !on) return null
  return room ? <GroupDialog room={room} onClose={hide} /> : <StartDialog onClose={hide} />
}

/** Opened from the link of a group: whose it is, and joining it. The tap also lets the browser start the sound. */
export function JoinTogetherDialog({ code, onClose }: { code: string; onClose: () => void }): ReactNode {
  const tr = useT()
  const [invite, setInvite] = useState<TogetherInvite | null>(null)
  const [busy, setBusy] = useState(false)
  const remote = useConnect((s) => s.remote?.name)
  const hosting = useTogether((s) => s.room?.me === 'host')
  useEffect(() => {
    let gone = false
    api
      .togetherInvite(code)
      .then((found) => !gone && setInvite(found))
      .catch((err: unknown) => {
        if (gone) return
        useUi.getState().toast(describeError(err), 'error')
        onClose()
      })
    return () => {
      gone = true
    }
    // Only the code decides what is shown.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code])
  if (!invite) return null
  const join = async (): Promise<void> => {
    setBusy(true)
    if (await enter(() => useTogether.getState().join(code))) onClose()
    else setBusy(false)
  }
  return (
    <Modal
      title={tr('together.with', { name: invite.host.name })}
      onClose={onClose}
      dismissible={!busy}
      footer={
        <>
          <button type="button" onClick={onClose} disabled={busy} className="btn btn-quiet">
            {tr('friends.notNow')}
          </button>
          <button type="button" data-autofocus onClick={() => void join()} disabled={busy || remote !== undefined} className="btn btn-main">
            <Headphones /> {tr('together.join')}
          </button>
        </>
      }
    >
      <div className="flex items-center gap-4">
        <PersonAvatar person={invite.host} size={64} className="h-16 w-16 text-2xl" />
        <p className="min-w-0 text-[15px] text-fg-muted">
          {remote !== undefined ? tr('together.controlling', { name: remote }) : tr(hosting ? 'together.joinEnds' : 'together.joinHint', { name: invite.host.name })}
        </p>
      </div>
    </Modal>
  )
}
