import { useEffect, useRef, useState, type ReactNode } from 'react'
import { FileUp, Library, LibraryBig, Lock, Plus, Users } from 'lucide-react'
import type { SongScope, Track } from '../api/types'
import { describeError } from '../api/errors'
import { api } from '../services'
import { addToMyLibrary, describeScopeError, libraryChanged, shareSong, takeOutOfMyLibrary } from '../lib/songLibrary'
import { artistNames } from '../lib/format'
import { formatDate } from '../i18n/format'
import { useNav } from '../store/nav'
import { useSongLibrary } from '../store/songLibrary'
import { useUi } from '../store/ui'
import { useT, type MessageKey } from '../i18n'
import { Row, Toggle } from '../pages/SettingsControls'
import { Artwork, ErrorState, Spinner } from './common'
import { ConfirmDialog } from './ConfirmDialog'
import { Modal } from './Modal'
import { PersonAvatar } from './people'

type Place = 'everyone' | 'mine' | 'joined' | 'none'
const PLACES: Record<Place, { icon: ReactNode; title: MessageKey; hint: MessageKey }> = {
  everyone: { icon: <Users />, title: 'scope.everyone', hint: 'scope.everyoneHint' },
  mine: { icon: <Lock />, title: 'scope.mine', hint: 'scope.mineHint' },
  joined: { icon: <LibraryBig />, title: 'scope.joined', hint: 'scope.joinedHint' },
  none: { icon: <Library />, title: 'scope.none', hint: 'scope.noneHint' }
}

function placeOf(s: SongScope): Place {
  if (s.scope === 'everyone') return 'everyone'
  if (!s.inLibrary) return 'none'
  return s.mine ? 'mine' : 'joined'
}

/** Who added it and when, as far as it is known. */
function AddedBy({ scope }: { scope: SongScope }): ReactNode {
  const tr = useT()
  const { mine, addedBy, addedAt } = scope
  const date = addedAt ? formatDate(addedAt) : ''
  const name = addedBy?.name
  if (!mine && !name && !date) return null
  const text = mine
    ? date ? tr('scope.byMeOn', { date }) : tr('scope.byMe')
    : name
      ? date ? tr('scope.byOn', { name, date }) : tr('scope.by', { name })
      : tr('scope.on', { date })
  return (
    <p className="mt-3 flex items-center gap-2 text-[13px] text-fg-muted">
      {addedBy && <PersonAvatar person={addedBy} size={24} className="h-6 w-6 text-[11px]" />}
      <span className="min-w-0 break-words">{text}</span>
    </p>
  )
}

/** Whose library a song is in, and what can be done about it. */
function SongLibrary({ track, onClose }: { track: Track; onClose: () => void }): ReactNode {
  const tr = useT()
  const toast = useUi((s) => s.toast)
  const [scope, setScope] = useState<SongScope | null>(null)
  const [unread, setUnread] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [removing, setRemoving] = useState(false)
  const sending = useRef(false)

  useEffect(() => {
    const ctrl = new AbortController()
    setUnread(null)
    api.songScope(track.id, ctrl.signal).then(
      (s) => !ctrl.signal.aborted && setScope(s),
      (err: unknown) => !ctrl.signal.aborted && setUnread(describeError(err))
    )
    return () => ctrl.abort()
  }, [track.id, attempt])

  const run = async (work: () => Promise<void>): Promise<void> => {
    if (sending.current) return
    sending.current = true
    setBusy(true)
    setError(null)
    try {
      await work()
    } catch (err) {
      setError(describeScopeError(err))
      // It was refused: what the dialog says may be out of date.
      setAttempt((n) => n + 1)
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  const share = (before: SongScope, shared: boolean): Promise<void> =>
    run(async () => {
      setScope({ ...before, scope: shared ? 'everyone' : 'private' })
      try {
        const next = await shareSong(track.id, shared)
        setScope(next)
        // An administrator may share a song that was not in their own library.
        if (next.inLibrary !== before.inLibrary) libraryChanged()
      } catch (err) {
        setScope(before)
        throw err
      }
    })

  const add = (): Promise<void> =>
    run(async () => {
      await addToMyLibrary(track.id)
      toast(tr('yt.saved', { title: track.title }))
      onClose()
    })

  if (removing) {
    return (
      <ConfirmDialog
        title={tr('scope.removeQ', { title: track.title })}
        message={tr('scope.removeMsg')}
        confirmLabel={tr('scope.removeConfirm')}
        onConfirm={async () => {
          try {
            await takeOutOfMyLibrary(track.id)
          } catch (err) {
            throw new Error(describeScopeError(err))
          }
          toast(tr('scope.removed', { title: track.title }))
          onClose()
        }}
        onClose={() => setRemoving(false)}
      />
    )
  }

  const place = scope && PLACES[placeOf(scope)]
  return (
    <Modal title={tr('scope.title')} onClose={onClose}>
      <div className="flex items-center gap-3">
        <Artwork images={track.artwork} size={56} className="h-14 w-14 shrink-0" rounded="rounded-[10px]" />
        <div className="min-w-0">
          <p className="truncate text-[15px] font-semibold">{track.title}</p>
          <p className="truncate text-[13px] text-fg-muted">{artistNames(track.artists)}</p>
        </div>
      </div>
      {/* Room for the answer, so the dialog keeps its size when it arrives. */}
      <div className="mt-4 min-h-36">
        {!scope || !place ? (
          unread ? (
            <ErrorState message={unread} onRetry={() => setAttempt((n) => n + 1)} />
          ) : (
            <div className="flex h-36 items-center justify-center">
              <Spinner />
            </div>
          )
        ) : (
          <>
            <section className="rounded-[18px] bg-white/[0.055] p-4">
              <div role="status" className="flex items-start gap-3">
                <span aria-hidden className="mt-0.5 text-accent [&>svg]:h-5 [&>svg]:w-5">{place.icon}</span>
                <div className="min-w-0">
                  <p className="text-[15px] font-semibold">{tr(place.title)}</p>
                  <p className="mt-0.5 text-[13px] text-fg-muted">{tr(place.hint)}</p>
                </div>
              </div>
              <AddedBy scope={scope} />
            </section>
            {scope.upload && scope.mine && (
              <button
                type="button"
                onClick={() => {
                  onClose()
                  useNav.getState().go({ name: 'uploads' })
                }}
                className="btn btn-quiet mt-4 w-full"
              >
                <FileUp /> {tr('upl.open')}
              </button>
            )}
            {scope.canShare && (
              <div className="mt-4">
                <Row label={tr('scope.share')} hint={tr('scope.shareHint')}>
                  <Toggle label={tr('scope.share')} checked={scope.scope === 'everyone'} onChange={(on) => void share(scope, on)} />
                </Row>
              </div>
            )}
            {!scope.inLibrary && (
              <button type="button" disabled={busy} onClick={() => void add()} className="btn btn-main mt-4 w-full">
                <Plus /> {tr('scope.add')}
              </button>
            )}
            {scope.canRemove && (
              <button type="button" disabled={busy} onClick={() => setRemoving(true)} className="btn btn-quiet mt-4 w-full">
                {tr('scope.remove')}
              </button>
            )}
            {error && (
              <p role="alert" className="mt-3 text-sm text-[#ff9b9b]">
                {error}
              </p>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}

export function SongLibraryHost(): ReactNode {
  const { track, close } = useSongLibrary()
  return track ? <SongLibrary key={track.id} track={track} onClose={close} /> : null
}
