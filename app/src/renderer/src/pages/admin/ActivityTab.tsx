import { useState, type ReactNode } from 'react'
import { History, Loader2, Search, UserRoundX, X } from 'lucide-react'
import type { AdminUser, SongLogAction, SongLogEntry, Track } from '../../api/types'
import { describeError } from '../../api/errors'
import { api, useSession } from '../../services'
import { usePaged } from '../../hooks/usePaged'
import { useResource } from '../../hooks/useResource'
import { songSourceLabel } from '../../lib/songLibrary'
import { useUi } from '../../store/ui'
import { Artwork, EmptyState, ErrorState, Spinner, cx } from '../../components/common'
import { UserAvatar } from '../../components/UserAvatar'
import { useT, type MessageKey } from '../../i18n'
import { EditTrackDialog } from './EditTrackDialog'
import { formatDateTime } from './format'
import { Card, Chip, inputClass, useDebounced } from './ui'

const ACTIONS: Record<SongLogAction, { filter: MessageKey; said: MessageKey }> = {
  added: { filter: 'log.added', said: 'log.addedBy' },
  joined: { filter: 'log.joined', said: 'log.joinedBy' },
  shared: { filter: 'log.shared', said: 'log.sharedBy' },
  unshared: { filter: 'log.unshared', said: 'log.unsharedBy' },
  removed: { filter: 'log.removed', said: 'log.removedBy' }
}

/** An e-mail address is never shown as a name. */
const nameOf = (u: AdminUser): string => (u.displayName || u.username).split('@')[0] || '—'

function Who({ entry }: { entry: SongLogEntry }): ReactNode {
  const tr = useT()
  const { user } = entry
  const name = user ? user.name || '—' : tr('log.deleted')
  return (
    <p className="flex min-w-0 items-center gap-2 text-sm">
      {user ? (
        <UserAvatar user={{ ...user, username: user.name }} size={24} className="h-6 w-6 text-[11px]" />
      ) : (
        <span aria-hidden className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-white/[0.08] text-fg-muted">
          <UserRoundX className="h-3.5 w-3.5" />
        </span>
      )}
      <span className="min-w-0 break-words">{ACTIONS[entry.action] ? tr(ACTIONS[entry.action].said, { name }) : name}</span>
    </p>
  )
}

function LogRow({ entry, busy, onOpen }: { entry: SongLogEntry; busy: boolean; onOpen?: () => void }): ReactNode {
  const tr = useT()
  const song = (
    <>
      <Artwork images={entry.artwork} size={44} className={cx('h-11 w-11 shrink-0', !entry.exists && 'opacity-50')} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-semibold">{entry.title || '—'}</span>
        <span className="block truncate text-[13px] text-fg-muted">{entry.artist || tr('albl.unknownArtist')}</span>
      </span>
      {busy && <Loader2 className="h-4 w-4 shrink-0 animate-spin text-fg-muted" aria-hidden />}
    </>
  )
  const cell = 'flex min-w-0 items-center gap-3 text-left sm:flex-1'
  return (
    <li className="flex flex-col gap-1.5 rounded-[14px] p-2 hover:bg-white/[0.04] sm:flex-row sm:items-center sm:gap-6">
      {onOpen ? (
        <button type="button" disabled={busy} aria-label={tr('albl.editDataLabel', { title: entry.title })} onClick={onOpen} className={cell}>
          {song}
        </button>
      ) : (
        <div className={cell}>{song}</div>
      )}
      <div className="min-w-0 pl-14 sm:flex-1 sm:pl-0">
        <Who entry={entry} />
        <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-subtle tabular-nums">
          <span>{[formatDateTime(entry.at), songSourceLabel(entry.source), !entry.exists && tr('log.gone')].filter(Boolean).join(' · ')}</span>
          {entry.exists && entry.scope === 'private' && <Chip>{tr('log.private')}</Chip>}
        </p>
      </div>
    </li>
  )
}

/** Who added each song, and who shared it, stopped sharing it or took it out of their library. */
export function ActivityTab(): ReactNode {
  const tr = useT()
  const [query, setQuery] = useState('')
  const [user, setUser] = useState('')
  const [action, setAction] = useState<SongLogAction | null>(null)
  const q = useDebounced(query.trim(), 300)
  const paged = usePaged<SongLogEntry>(
    `admin-song-log:${user}:${action ?? ''}:${q}`,
    (offset, limit, signal) => api.adminSongLog({ q: q || undefined, user: user || undefined, action: action ?? undefined, offset, limit, signal }),
    50
  )
  const people = useResource<AdminUser[]>('admin:users', async (signal) => (await api.adminUsers(signal)).users).data ?? []
  const canEdit = useSession((s) => s.server?.capabilities?.cleanup === true)
  const [opening, setOpening] = useState<number | null>(null)
  const [editing, setEditing] = useState<Track | null>(null)
  const filtered = Boolean(q || user || action)

  // The log only keeps the names: the dialog needs the song as it is now.
  const open = async (entry: SongLogEntry): Promise<void> => {
    setOpening(entry.id)
    try {
      setEditing(await api.track(entry.trackId))
    } catch (err) {
      useUi.getState().toast(describeError(err), 'error')
    } finally {
      setOpening(null)
    }
  }

  return (
    <Card id="activity-title" title={tr('log.title')} action={<span className="text-[13px] text-fg-muted tabular-nums">{paged.total > 0 ? tr('log.count', { count: paged.total }) : ''}</span>}>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,16rem)]">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-4 h-4 w-4 -translate-y-1/2 text-fg-subtle" aria-hidden />
          <input
            type="search"
            role="searchbox"
            aria-label={tr('log.search')}
            className={`${inputClass} !pl-11`}
            placeholder={tr('log.search')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
          {query && (
            <button type="button" aria-label={tr('search.clear')} onClick={() => setQuery('')} className="absolute top-1/2 right-0 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full text-fg-subtle hover:text-fg">
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
        <select aria-label={tr('log.person')} className={inputClass} value={user} onChange={(e) => setUser(e.target.value)}>
          <option value="">{tr('log.anybody')}</option>
          {people.map((u) => (
            <option key={u.id} value={u.id}>
              {nameOf(u)}
            </option>
          ))}
        </select>
      </div>
      <div className="chips my-3" role="group" aria-label={tr('log.action')}>
        <button type="button" aria-pressed={action === null} onClick={() => setAction(null)} className="chip">
          {tr('jobs.all')}
        </button>
        {(Object.keys(ACTIONS) as SongLogAction[]).map((a) => (
          <button key={a} type="button" aria-pressed={action === a} onClick={() => setAction(a)} className="chip">
            {tr(ACTIONS[a].filter)}
          </button>
        ))}
      </div>

      {paged.error && paged.items.length === 0 ? (
        <ErrorState message={paged.error} onRetry={paged.reload} />
      ) : paged.loading && paged.items.length === 0 ? (
        <div className="flex justify-center py-16"><Spinner /></div>
      ) : paged.items.length === 0 ? (
        <EmptyState icon={<History className="h-8 w-8" strokeWidth={1.5} />} title={tr(filtered ? 'log.noMatch' : 'log.empty')} hint={filtered ? undefined : tr('log.emptyHint')} />
      ) : (
        <>
          <ul className="max-sm:divide-y max-sm:divide-line">
            {paged.items.map((e) => (
              <LogRow key={e.id} entry={e} busy={opening === e.id} onOpen={canEdit && e.exists ? () => void open(e) : undefined} />
            ))}
          </ul>
          <div ref={paged.sentinel} className="flex h-12 items-center justify-center" aria-hidden={!paged.loading}>
            {paged.loading && <Loader2 className="h-4 w-4 animate-spin text-fg-muted" />}
          </div>
          {paged.error && <ErrorState message={paged.error} onRetry={paged.loadMore} />}
        </>
      )}
      {editing && <EditTrackDialog track={editing} onClose={() => setEditing(null)} />}
    </Card>
  )
}
