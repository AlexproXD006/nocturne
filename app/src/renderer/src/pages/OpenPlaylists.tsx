import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronRight, Globe, Plus } from 'lucide-react'
import type { OpenPlaylist } from '../api/types'
import { describeError } from '../api/errors'
import { api, useSession } from '../services'
import { usePaged } from '../hooks/usePaged'
import { plural } from '../lib/format'
import { resources } from '../lib/resource'
import { useNav } from '../store/nav'
import { OPEN_PLAYLISTS_KEY, followPlaylist, ownsPlaylist } from '../store/playlists'
import { useUi } from '../store/ui'
import { useT } from '../i18n'
import { Artwork, EmptyState, ErrorState, Spinner, cx } from '../components/common'
import { Page, PageTitle } from './Page'

/** True when playlists can be opened to every account of the server. */
export function useOpenPlaylistsEnabled(): boolean {
  return useSession((s) => s.server?.capabilities?.openPlaylists === true)
}

/** The way in from the Library and from Friends. */
export function OpenPlaylistsLink({ className }: { className: string }): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  if (!useOpenPlaylistsEnabled()) return null
  return (
    <button
      type="button"
      onClick={() => go({ name: 'openPlaylists' })}
      className={cx('flex min-h-16 w-full max-w-md items-center gap-3.5 rounded-[18px] bg-white/[0.07] px-4 py-3 text-left transition-colors hover:bg-white/[0.11]', className)}
    >
      <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-white/10" aria-hidden>
        <Globe className="h-5 w-5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[15px] font-semibold">{tr('open.title')}</span>
        <span className="block truncate text-[13px] text-fg-muted">{tr('open.hint')}</span>
      </span>
      <ChevronRight className="h-5 w-5 shrink-0 text-fg-muted" aria-hidden />
    </button>
  )
}

function Row({ playlist, kept, mine, onKeep }: { playlist: OpenPlaylist; kept: boolean; mine: boolean; onKeep: (on: boolean) => void }): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  const { name, owner, trackCount } = playlist
  const songs = plural(trackCount ?? 0)
  return (
    <li className="flex min-h-18 items-center gap-2">
      <button type="button" onClick={() => go({ name: 'playlist', id: playlist.id })} className="-ml-2 flex min-w-0 flex-1 items-center gap-3 rounded-[14px] p-2 text-left transition-colors hover:bg-white/[0.05]">
        <Artwork images={playlist.artwork} size={56} className="h-14 w-14 shrink-0" rounded="rounded-[10px]" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[15px] font-semibold">{name}</span>
          {/* A long name gives way, not the number of songs. */}
          <span className="flex text-[13px] text-fg-muted">
            {owner?.name && <span className="truncate">{tr('card.by', { name: owner.name })}</span>}
            <span className="shrink-0">{owner?.name ? `, ${songs}` : songs}</span>
          </span>
        </span>
      </button>
      {mine ? (
        <span className="shrink-0 px-2 text-[13px] text-fg-muted">{tr('open.yours')}</span>
      ) : playlist.role === 'editor' ? null : (
        <button
          type="button"
          onClick={() => onKeep(!kept)}
          aria-label={tr(kept ? 'open.removeName' : 'open.addName', { name })}
          className={`btn max-md:w-11 max-md:p-0 ${kept ? 'btn-quiet' : 'btn-main'}`}
        >
          {kept ? <Check /> : <Plus />}
          <span className="max-md:hidden">{tr(kept ? 'open.added' : 'open.add')}</span>
        </button>
      )}
    </li>
  )
}

/** The playlists that people here have opened to everybody, the latest first (capabilities.openPlaylists). */
export function OpenPlaylistsPage(): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  const toast = useUi((s) => s.toast)
  const userId = useSession((s) => s.session?.user.id)
  const paged = usePaged<OpenPlaylist>(OPEN_PLAYLISTS_KEY, (offset, limit, signal) => api.openPlaylists(offset, limit, signal))
  // What was kept or let go since the list was read. Reading it again each time would lose the place in it.
  const [kept, setKept] = useState<Record<string, boolean>>({})
  const busy = useRef(new Set<string>())
  const changed = useRef(false)
  const gone = useRef(false)
  useEffect(() => {
    gone.current = false
    return () => {
      gone.current = true
      if (changed.current) resources.invalidate(OPEN_PLAYLISTS_KEY)
    }
  }, [])

  const keep = async (p: OpenPlaylist, on: boolean): Promise<void> => {
    if (busy.current.has(p.id)) return
    busy.current.add(p.id)
    setKept((k) => ({ ...k, [p.id]: on }))
    try {
      await followPlaylist(api, p.id, on)
      changed.current = true
      // "Undo" may be pressed from another page.
      if (gone.current) resources.invalidate(OPEN_PLAYLISTS_KEY)
      toast(tr(on ? 'pp.followed' : 'pp.unfollowed'), 'info', { action: { label: tr('tl.undo'), run: () => void keep(p, !on) } })
    } catch (err) {
      setKept((k) => ({ ...k, [p.id]: !on }))
      toast(describeError(err), 'error')
    } finally {
      busy.current.delete(p.id)
    }
  }

  return (
    <Page>
      <PageTitle>{tr('open.title')}</PageTitle>
      {paged.error && paged.items.length === 0 ? (
        <ErrorState message={paged.error} onRetry={paged.reload} />
      ) : paged.done && paged.items.length === 0 ? (
        <EmptyState
          icon={<Globe className="h-9 w-9" strokeWidth={1.4} />}
          title={tr('open.empty')}
          hint={tr('open.emptyHint')}
          action={
            <button type="button" onClick={() => go({ name: 'library', tab: 'playlists' })} className="btn btn-main">
              {tr('open.goMine')}
            </button>
          }
        />
      ) : (
        <>
          <ul className="fade-up mt-4 grid grid-cols-1 gap-x-8 xl:grid-cols-2">
            {paged.items.map((p) => (
              <Row key={p.id} playlist={p} mine={ownsPlaylist(p, userId)} kept={kept[p.id] ?? p.followed === true} onKeep={(on) => void keep(p, on)} />
            ))}
          </ul>
          {!paged.done && (
            <div ref={paged.sentinel} className="flex justify-center py-8">
              {paged.loading && <Spinner />}
            </div>
          )}
        </>
      )}
    </Page>
  )
}
