import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Plus, UsersRound, X } from 'lucide-react'
import type { Person, Playlist, PlaylistEditors } from '../api/types'
import { ApiError, describeError } from '../api/errors'
import { api, useSession } from '../services'
import { useFriends, useSocial } from '../hooks/useFriends'
import { useResource, type ResourceState } from '../hooks/useResource'
import { formatList } from '../i18n/format'
import { resources } from '../lib/resource'
import { useNav } from '../store/nav'
import { invalidatePlaylists, ownsPlaylist, playlistEditorsKey } from '../store/playlists'
import { useUi } from '../store/ui'
import { useT } from '../i18n'
import { EmptyState, ErrorState, Spinner } from './common'
import { Modal } from './Modal'
import { PersonAvatar } from './people'

/** What the server lets in one playlist, besides its owner. */
const MAX_EDITORS = 20
const FACES = 4

/** Friends fill a playlist, so it takes a server with both. */
export function useEditorsEnabled(): boolean {
  const on = useSession((s) => s.server?.capabilities?.playlistEditors === true)
  return useSocial() && on
}

function useEditors(id: string | null): ResourceState<PlaylistEditors> {
  return useResource<PlaylistEditors>(id === null ? null : playlistEditorsKey(id), (s) => api.playlistEditors(id!, s))
}

/** The owner chooses which friends may change the songs of a playlist. */
export function PlaylistEditorsDialog({ playlist, onClose }: { playlist: Playlist; onClose: () => void }): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  const friends = useFriends()
  const res = useEditors(playlist.id)
  const [busy, setBusy] = useState<string | null>(null)
  const changed = useRef(false)
  // The page and the lists are asked for again once, at the end: the songs may now say who added them.
  useEffect(
    () => () => {
      if (changed.current) invalidatePlaylists(playlist.id)
    },
    [playlist.id]
  )

  const editors = res.data?.editors ?? []
  const inIt = new Set(editors.map((p) => p.id))
  // Those who were in it when this opened come first; nobody moves under the finger afterwards.
  const first = useRef<Set<string> | null>(null)
  if (res.data) first.current ??= inIt
  const known = friends.data?.friends ?? []
  const people: Person[] = [...known, ...editors.filter((p) => !known.some((k) => k.id === p.id))].sort(
    (a, b) => Number(first.current?.has(b.id) ?? false) - Number(first.current?.has(a.id) ?? false)
  )
  const error = (!res.data && res.error) || (!friends.data && friends.error)

  const set = async (person: Person, on: boolean): Promise<void> => {
    if (busy) return
    setBusy(person.id)
    try {
      await (on ? api.addPlaylistEditor(playlist.id, person.id) : api.removePlaylistEditor(playlist.id, person.id))
      changed.current = true
      resources.mutate<PlaylistEditors>(playlistEditorsKey(playlist.id), (d) => ({
        ...d,
        editors: on ? [...d.editors, person] : d.editors.filter((p) => p.id !== person.id)
      }))
    } catch (err) {
      const full = err instanceof ApiError && err.serverCode === 'limit_reached'
      useUi.getState().toast(full ? tr('ed.full', { max: MAX_EDITORS }) : describeError(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  return (
    <Modal title={tr('ed.title')} description={tr('ed.hint')} onClose={onClose}>
      {error ? (
        <ErrorState
          message={error}
          onRetry={() => {
            res.reload()
            friends.reload()
          }}
        />
      ) : !res.data || !friends.data ? (
        <div className="flex justify-center py-8">
          <Spinner />
        </div>
      ) : people.length === 0 ? (
        <EmptyState
          icon={<UsersRound className="h-9 w-9" strokeWidth={1.4} />}
          title={tr('friends.none')}
          hint={tr('ed.none')}
          action={
            <button
              type="button"
              onClick={() => {
                onClose()
                go({ name: 'friends' })
              }}
              className="btn btn-main"
            >
              {tr('ed.goFriends')}
            </button>
          }
        />
      ) : (
        <ul>
          {people.map((p) => {
            const on = inIt.has(p.id)
            return (
              <li key={p.id} className="flex min-h-16 items-center gap-3">
                <PersonAvatar person={p} size={44} className="h-11 w-11 text-base" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[15px] font-semibold">{p.name}</span>
                  {on && <span className="block truncate text-[13px] text-fg-muted">{tr('ed.can')}</span>}
                </span>
                <button
                  type="button"
                  aria-busy={busy === p.id || undefined}
                  aria-label={tr(on ? 'ed.stopName' : 'ed.letName', { name: p.name })}
                  onClick={() => void set(p, !on)}
                  className={on ? 'btn btn-quiet' : 'btn btn-main'}
                >
                  {busy === p.id ? <Spinner /> : on ? <X /> : <Plus />}
                  {tr(on ? 'ed.stop' : 'ed.let')}
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </Modal>
  )
}

/** The faces of the people who fill a playlist, its owner first. For its owner they open the dialog that changes them. */
export function PlaylistPeople({ playlist, onOpen }: { playlist: Playlist; onOpen: () => void }): ReactNode {
  const tr = useT()
  const enabled = useEditorsEnabled()
  const mine = ownsPlaylist(playlist, useSession((s) => s.session?.user.id))
  // The server only tells the people who fill it.
  const res = useEditors(enabled && (playlist.editors ?? 0) > 0 && (mine || playlist.role === 'editor') ? playlist.id : null)
  if (!res.data || res.data.editors.length === 0) return null
  const people = [res.data.owner, ...res.data.editors]
  const label = tr('ed.people', { names: formatList(people.map((p) => p.name)) })
  const faces = (
    <>
      {people.slice(0, FACES).map((p) => (
        <span key={p.id} className="-ml-2 rounded-full ring-2 ring-ink-850 first:ml-0">
          <PersonAvatar person={p} size={28} className="h-7 w-7 text-xs" />
        </span>
      ))}
      {people.length > FACES && <span className="ml-1.5 text-[13px] text-fg tabular-nums">{`+${people.length - FACES}`}</span>}
    </>
  )
  if (!mine) {
    return (
      <span role="img" aria-label={label} title={label} className="flex items-center">
        {faces}
      </span>
    )
  }
  return (
    <button type="button" onClick={onOpen} aria-label={`${tr('ed.title')}. ${label}`} title={label} className="relative flex items-center rounded-full after:absolute after:-inset-2">
      {faces}
    </button>
  )
}
