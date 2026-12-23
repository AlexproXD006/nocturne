import { useEffect, useState, type ReactNode } from 'react'
import { CheckCircle2, History, Loader2, Play, Search, Undo2 } from 'lucide-react'
import type {
  AdminTrack,
  Cleanup,
  CleanupApplyItem,
  CleanupChange,
  CleanupFailure,
  CleanupProposal,
  CleanupSource,
  CoverProposal,
  DataProposal,
  DuplicateProposal,
  TrackFields
} from '../../api/types'
import { ApiError, describeError } from '../../api/errors'
import { api, playback } from '../../services'
import { useUi } from '../../store/ui'
import { usePaged, type PagedState } from '../../hooks/usePaged'
import { useResource } from '../../hooks/useResource'
import { resources } from '../../lib/resource'
import { artistNames } from '../../lib/format'
import { Artwork, EmptyState, ErrorState, Spinner, cx } from '../../components/common'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { formatBytes, formatDateTime, relativeTime } from './format'
import { jobsStore } from './useJobs'
import { Button, Card, Chip, InlineError, ProgressBar, Segmented, inputClass, useTick } from './ui'
import { t, useT, type MessageKey } from '../../i18n'

const KEY = 'admin:cleanup'
const POLL_MS = 2000
const APPLY_CHUNK = 20
const IGNORE_CHUNK = 50
const SAFE_CONFIDENCE = 0.85

type Section = 'data' | 'duplicate' | 'cover' | 'history'

const SECTIONS: { id: Section; label: MessageKey }[] = [
  { id: 'data', label: 'cln.data' },
  { id: 'duplicate', label: 'cln.duplicates' },
  { id: 'cover', label: 'cln.covers' },
  { id: 'history', label: 'cln.history' }
]

const KIND_LABEL: Record<string, MessageKey> = {
  data: 'cln.kindData',
  duplicate: 'cln.kindDuplicate',
  cover: 'cln.kindCover'
}

const FIELDS: { id: keyof TrackFields; label: MessageKey; inputLabel: MessageKey }[] = [
  { id: 'title', label: 'cln.fieldTitle', inputLabel: 'cln.newTitle' },
  { id: 'artist', label: 'cln.fieldArtist', inputLabel: 'cln.newArtist' },
  { id: 'album', label: 'cln.fieldAlbum', inputLabel: 'cln.newAlbum' }
]

function sourceLabel(source: CleanupSource, kind: CleanupProposal['kind']): string {
  switch (source) {
    case 'spotify': return 'Spotify'
    case 'deezer': return 'Deezer'
    case 'itunes': return 'iTunes'
    case 'local': return t('cln.srcLocal')
    case 'isrc': return t('cln.srcIsrc')
    case 'title': return t(kind === 'duplicate' ? 'cln.srcSameTitle' : 'cln.srcTitle')
  }
}

const proposalTitle = (p: CleanupProposal): string => (p.kind === 'duplicate' ? (p.tracks.find((x) => x.id === p.keep) ?? p.tracks[0])?.title ?? '' : p.track.title)

function chunks<T>(list: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size))
}

const loadCleanup = (): Promise<Cleanup> => resources.load(KEY, () => api.adminCleanup(), true)

function dropProposals(ids: string[]): void {
  const gone = new Set(ids)
  resources.mutate<Cleanup>(KEY, (c) => ({ ...c, items: c.items.filter((p) => !gone.has(p.id)) }))
}

type UndoTarget = { ids: string[] } | { batchId: string }

/** Undoes and tells how it went; throws when the server could not be asked. */
async function undo(targets: UndoTarget[]): Promise<void> {
  let undone = 0
  const failed: CleanupFailure[] = []
  try {
    for (const target of targets) {
      const result = await api.adminCleanupUndo(target)
      undone += result.undone.length
      failed.push(...result.failed)
    }
  } finally {
    resources.invalidate('')
  }
  const toast = useUi.getState().toast
  if (undone) toast(t('cln.undoneCount', { count: undone }))
  if (failed[0]) toast(t('cln.undoFailed', { count: failed.length, message: failed[0].message }), 'error')
}

const tryUndo = (targets: UndoTarget[]): Promise<void> => undo(targets).catch((err: unknown) => useUi.getState().toast(describeError(err), 'error'))

function PlayCover({ track }: { track: AdminTrack }): ReactNode {
  const tr = useT()
  return (
    <button
      type="button"
      onClick={() => void playback.playTracks([track], 0, { type: 'tracks', name: 'Admin library' })}
      aria-label={tr('card.play', { title: track.title })}
      className="group relative h-11 w-11 shrink-0 overflow-hidden rounded-lg"
    >
      <Artwork images={track.artwork} size={44} className="h-11 w-11" />
      <span className="absolute inset-0 flex items-center justify-center bg-black/55 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
        <Play className="h-4 w-4" fill="currentColor" />
      </span>
    </button>
  )
}

interface Selectable {
  marked: boolean
  disabled: boolean
  failure?: string
  onMark: (on: boolean) => void
}

function Mark({ title, marked, disabled, onMark }: Omit<Selectable, 'failure'> & { title: string }): ReactNode {
  const tr = useT()
  return (
    <label className="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center">
      <input
        type="checkbox"
        className="h-5 w-5 accent-accent"
        aria-label={tr('cln.mark', { title })}
        checked={marked}
        disabled={disabled}
        onChange={(e) => onMark(e.target.checked)}
      />
    </label>
  )
}

function Basis({ proposal }: { proposal: CleanupProposal }): ReactNode {
  const tr = useT()
  const safe = proposal.confidence >= SAFE_CONFIDENCE
  return (
    <>
      <Chip tone={safe ? 'good' : 'warn'}>{tr(safe ? 'cln.safe' : 'cln.review')}</Chip>
      <span className="text-xs text-fg-subtle">{sourceLabel(proposal.source, proposal.kind)}</span>
    </>
  )
}

function DataRow({ p, value, onEdit, ...sel }: Selectable & { p: DataProposal; value: TrackFields; onEdit: (v: TrackFields) => void }): ReactNode {
  const tr = useT()
  const [fixing, setFixing] = useState(false)
  const empty = !value.title.trim()
  return (
    <li className="flex items-start gap-2 rounded-xl py-2 hover:bg-white/[0.04]">
      <Mark title={p.track.title} {...sel} />
      <div className="flex shrink-0 items-center gap-1">
        <PlayCover track={p.track} />
        {p.after.coverUrl && (
          <>
            <span aria-hidden>→</span>
            <Artwork images={[{ url: p.after.coverUrl }]} size={44} alt={tr('cln.coverNewOf', { title: p.track.title })} className="h-11 w-11" />
          </>
        )}
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-[13px] break-words text-fg-subtle">{[p.before.title, p.before.artist].filter(Boolean).join(' · ')}</p>
        <p className="text-sm break-words text-fg-muted">
          {FIELDS.map((f, i) => {
            const text = value[f.id] || (f.id === 'album' ? tr('cln.noAlbum') : f.id === 'artist' ? tr('albl.unknownArtist') : '')
            return (
              <span key={f.id}>
                {i > 0 && ' · '}
                {value[f.id] === p.before[f.id] ? <span>{text}</span> : <strong className="font-bold text-fg">{text}</strong>}
              </span>
            )
          })}
        </p>
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <Basis proposal={p} />
          <Button variant="ghost" className="h-11" aria-expanded={fixing} aria-label={tr('cln.fixLabel', { title: p.track.title })} disabled={sel.disabled} onClick={() => setFixing((v) => !v)}>
            {tr('cln.fix')}
          </Button>
        </div>
        {fixing && (
          <div className="mt-1 grid gap-2 sm:grid-cols-3">
            {FIELDS.map((f) => (
              <label key={f.id} className="block text-xs font-semibold text-fg-muted">
                {tr(f.label)}
                <input
                  className={cx(inputClass, 'mt-1 h-11 font-normal text-fg')}
                  aria-label={tr(f.inputLabel, { title: p.track.title })}
                  aria-invalid={f.id === 'title' && empty ? true : undefined}
                  maxLength={300}
                  value={value[f.id]}
                  disabled={sel.disabled}
                  onChange={(e) => onEdit({ ...value, [f.id]: e.target.value })}
                />
              </label>
            ))}
          </div>
        )}
        <InlineError message={empty ? tr('cln.titleRequired') : (sel.failure ?? null)} />
      </div>
    </li>
  )
}

function DuplicateCard({ p, keep, onKeep, ...sel }: Selectable & { p: DuplicateProposal; keep: string; onKeep: (id: string) => void }): ReactNode {
  const tr = useT()
  return (
    <li className="rounded-xl bg-white/[0.03] p-2">
      <div className="flex flex-wrap items-center gap-2">
        <Mark title={proposalTitle(p)} {...sel} />
        <p className="min-w-0 flex-1 truncate text-sm font-semibold">{proposalTitle(p)}</p>
        <Basis proposal={p} />
      </div>
      <ul>
        {p.tracks.map((x) => {
          const details = [x.format?.toUpperCase(), x.sizeBytes ? formatBytes(x.sizeBytes) : ''].filter(Boolean).join(' · ')
          return (
            <li key={x.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg p-2 hover:bg-white/[0.04]">
              <PlayCover track={x} />
              {/* On a phone the radio goes below: next to the data there is no room for both. */}
              <div className="min-w-[calc(100%-3.5rem)] flex-1 sm:min-w-0">
                <p className="truncate text-sm font-medium" title={x.title}>{x.title}</p>
                <p className="truncate text-[13px] text-fg-muted">{x.album?.title || tr('cln.noAlbum')}</p>
                <p className="text-xs text-fg-subtle tabular-nums">
                  {[details, tr('albl.playsN', { count: x.playCount ?? 0 }), tr('cln.likes', { count: x.likes }), tr('cln.playlists', { count: x.playlists })].filter(Boolean).join(' · ')}
                </p>
              </div>
              <label className="ml-auto flex min-h-11 cursor-pointer items-center gap-2 text-[13px]">
                <input
                  type="radio"
                  className="h-5 w-5 accent-accent"
                  name={`keep-${p.id}`}
                  aria-label={tr('cln.keepLabel', { title: x.title, details })}
                  checked={keep === x.id}
                  disabled={sel.disabled}
                  onChange={() => onKeep(x.id)}
                />
                {tr('cln.keep')}
              </label>
            </li>
          )
        })}
      </ul>
      <InlineError message={sel.failure ?? null} />
    </li>
  )
}

function CoverCard({ p, ...sel }: Selectable & { p: CoverProposal }): ReactNode {
  const tr = useT()
  const title = p.track.title
  return (
    <li className="min-w-0 rounded-xl bg-white/[0.03] p-2">
      <div className="flex items-center gap-1">
        <Mark title={title} {...sel} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold" title={title}>{title}</p>
          <p className="truncate text-[13px] text-fg-muted">{artistNames(p.track.artists) || tr('albl.unknownArtist')}</p>
        </div>
      </div>
      <div className="my-2 grid grid-cols-2 gap-2">
        <figure className="min-w-0">
          <Artwork images={p.track.artwork} size={220} alt={tr('cln.coverNowAlt', { title })} className="aspect-square h-auto w-full" />
          <figcaption className="mt-1 text-center text-xs text-fg-subtle">{tr('cln.coverNow')}</figcaption>
        </figure>
        <figure className="min-w-0">
          <Artwork images={[{ url: p.after.coverUrl }]} size={220} alt={tr('cln.coverNewAlt', { title })} className="aspect-square h-auto w-full" />
          <figcaption className="mt-1 text-center text-xs text-fg-subtle">{tr('cln.coverNew')}</figcaption>
        </figure>
      </div>
      <div className="flex flex-wrap items-center gap-2 px-1">
        <Basis proposal={p} />
      </div>
      <InlineError message={sel.failure ?? null} />
    </li>
  )
}

function ChangeSummary({ change }: { change: CleanupChange }): ReactNode {
  const tr = useT()
  if (change.kind === 'duplicate' && change.tracks?.length) {
    const [kept, ...hidden] = change.tracks
    return (
      <div className="flex min-w-0 items-center gap-2">
        <Artwork images={kept!.artwork} size={44} className="h-11 w-11 shrink-0" />
        <div className="min-w-0">
          <p className="text-sm font-medium break-words">{kept!.title}</p>
          <p className="text-[13px] text-fg-muted">{tr('cln.keptHidden', { count: hidden.length })}</p>
        </div>
      </div>
    )
  }
  const before = change.before ?? {}
  const after = change.after ?? {}
  const covers = before.coverUrl !== after.coverUrl && after.coverUrl !== undefined
  return (
    <>
      <p className="text-sm font-medium break-words">{after.title ?? before.title}</p>
      {FIELDS.filter((f) => after[f.id] !== undefined && before[f.id] !== after[f.id]).map((f) => (
        <p key={f.id} className="text-[13px] break-words text-fg-muted">
          {tr(f.label)}: {before[f.id] || '—'} → <strong className="font-semibold text-fg">{after[f.id] || '—'}</strong>
        </p>
      ))}
      {covers && (
        <div className="mt-1 flex items-center gap-2 text-fg-subtle">
          <Artwork images={before.coverUrl ? [{ url: before.coverUrl }] : undefined} size={44} alt={tr('cln.coverBefore')} className="h-11 w-11" />
          <span aria-hidden>→</span>
          <Artwork images={[{ url: after.coverUrl! }]} size={44} alt={tr('cln.coverAfter')} className="h-11 w-11" />
        </div>
      )}
    </>
  )
}

function changeTitle(c: CleanupChange): string {
  return c.after?.title ?? c.before?.title ?? c.tracks?.[0]?.title ?? ''
}

function HistoryList({ paged }: { paged: PagedState<CleanupChange> }): ReactNode {
  const tr = useT()
  const [busy, setBusy] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<string | null>(null)

  if (paged.error && paged.items.length === 0) return <ErrorState message={paged.error} onRetry={paged.reload} />
  if (paged.loading && paged.items.length === 0) return <div className="flex justify-center py-16"><Spinner /></div>
  if (paged.items.length === 0) return <EmptyState icon={<History className="h-8 w-8" strokeWidth={1.5} />} title={tr('cln.noHistory')} hint={tr('cln.noHistoryHint')} />

  const batches: CleanupChange[][] = []
  for (const change of paged.items) {
    const last = batches[batches.length - 1]
    if (last && last[0]!.batchId === change.batchId) last.push(change)
    else batches.push([change])
  }

  return (
    <>
      <ul className="space-y-3">
        {batches.map((batch) => {
          const { batchId, at, by } = batch[0]!
          const when = formatDateTime(at)
          return (
            <li key={batchId} className="rounded-xl bg-white/[0.03] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[13px] font-semibold text-fg-muted">{[when, by].filter(Boolean).join(' · ')}</p>
                {batch.some((c) => c.state === 'applied') && (
                  <Button className="h-11" icon={<Undo2 />} disabled={busy !== null} aria-label={tr('cln.undoAllLabel', { when })} onClick={() => setConfirm(batchId)}>
                    {tr('cln.undoAll')}
                  </Button>
                )}
              </div>
              <ul className="mt-1 divide-y divide-line">
                {batch.map((c) => (
                  <li key={c.id} className="flex items-center gap-3 py-2">
                    <div className={cx('min-w-0 flex-1', c.state === 'undone' && 'opacity-50')}>
                      <p className="text-xs text-fg-subtle">
                        {tr(KIND_LABEL[c.kind] ?? 'cln.kindData')}
                        {c.state === 'undone' && ` · ${tr('cln.undone')}`}
                      </p>
                      <ChangeSummary change={c} />
                    </div>
                    {c.state === 'applied' && (
                      <Button
                        className="h-11"
                        busy={busy === c.id}
                        disabled={busy !== null}
                        aria-label={tr('cln.undoLabel', { title: changeTitle(c) })}
                        onClick={() => {
                          setBusy(c.id)
                          void tryUndo([{ ids: [c.id] }]).finally(() => setBusy(null))
                        }}
                      >
                        {tr('cln.undo')}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </li>
          )
        })}
      </ul>
      <div ref={paged.sentinel} className="flex h-12 items-center justify-center" aria-hidden={!paged.loading}>
        {paged.loading && <Loader2 className="h-4 w-4 animate-spin text-fg-muted" />}
      </div>
      {paged.error && <ErrorState message={paged.error} onRetry={paged.loadMore} />}
      {confirm && (
        <ConfirmDialog
          title={tr('cln.undoAllQ')}
          message={tr('cln.undoAllMsg')}
          confirmLabel={tr('cln.undoAll')}
          onConfirm={() => undo([{ batchId: confirm }])}
          onClose={() => setConfirm(null)}
        />
      )}
    </>
  )
}

export function CleanupTab(): ReactNode {
  const tr = useT()
  const state = useResource<Cleanup>(KEY, (signal) => api.adminCleanup(signal))
  const history = usePaged<CleanupChange>('admin:cleanup-history', (offset, limit, signal) => api.adminCleanupHistory({ offset, limit, signal }), 50)
  const [section, setSection] = useState<Section>('data')
  const [marked, setMarked] = useState<ReadonlySet<string>>(() => new Set())
  const [edits, setEdits] = useState<Readonly<Record<string, TrackFields>>>({})
  const [keeps, setKeeps] = useState<Readonly<Record<string, string>>>({})
  const [failures, setFailures] = useState<Readonly<Record<string, string>>>({})
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [ignoring, setIgnoring] = useState(false)
  const [starting, setStarting] = useState(false)
  const [stale, setStale] = useState(0)
  const now = useTick()

  const running = state.data?.scan.running === true
  useEffect(() => {
    if (!running) return
    // A failed check is tried again at the next tick.
    const id = setInterval(() => void loadCleanup().catch(() => undefined), POLL_MS)
    return () => clearInterval(id)
  }, [running])

  if (state.error && !state.data) return <ErrorState message={state.error} onRetry={state.reload} />
  if (!state.data) return <div className="flex justify-center py-20"><Spinner /></div>

  const { scan, items } = state.data
  const shown = items.filter((p) => p.kind === section)
  const selected = shown.filter((p) => marked.has(p.id))
  const safe = shown.filter((p) => p.confidence >= SAFE_CONFIDENCE)
  const busy = progress !== null || ignoring

  const fieldsOf = (p: DataProposal): TrackFields => edits[p.id] ?? { title: p.after.title, artist: p.after.artist, album: p.after.album }
  const invalid = selected.some((p) => p.kind === 'data' && !fieldsOf(p).title.trim())

  const mark = (ids: string[], on: boolean): void =>
    setMarked((current) => {
      const next = new Set(current)
      for (const id of ids) {
        if (on) next.add(id)
        else next.delete(id)
      }
      return next
    })

  const startScan = async (): Promise<void> => {
    const begin = (): void => resources.mutate<Cleanup>(KEY, (c) => ({ ...c, scan: { ...c.scan, running: true, done: 0, total: 0 } }))
    setStarting(true)
    setStale(0)
    try {
      await api.adminCleanupScan()
      begin()
      void jobsStore.refresh()
    } catch (err) {
      // Someone else started it: follow that one.
      if (err instanceof ApiError && err.status === 409) begin()
      else useUi.getState().toast(describeError(err), 'error')
    } finally {
      setStarting(false)
    }
  }

  const toApply = (p: CleanupProposal): CleanupApplyItem => {
    if (p.kind === 'duplicate') return { id: p.id, keep: keeps[p.id] ?? p.keep }
    const after = p.kind === 'data' ? edits[p.id] : undefined
    return after ? { id: p.id, after } : { id: p.id }
  }

  const apply = async (): Promise<void> => {
    const list = selected.map(toApply)
    let batchId: string | undefined
    let applied = 0
    let outdated = 0
    setStale(0)
    setFailures({})
    setProgress({ done: 0, total: list.length })
    try {
      for (const part of chunks(list, APPLY_CHUNK)) {
        // Every chunk joins the batch of the first one: one entry in the history, one undo.
        const result = await api.adminCleanupApply(part, batchId)
        if (!batchId) batchId = result.batchId
        applied += result.applied.length
        outdated += result.stale.length
        const gone = [...result.applied, ...result.stale]
        dropProposals(gone)
        mark(gone, false)
        setFailures((f) => ({ ...f, ...Object.fromEntries(result.failed.map((x) => [x.id, x.message])) }))
        setProgress((p) => p && { ...p, done: p.done + part.length })
      }
    } catch (err) {
      useUi.getState().toast(describeError(err), 'error')
    }
    setProgress(null)
    setStale(outdated)
    resources.invalidate('')
    if (applied && batchId) {
      const target: UndoTarget = { batchId }
      useUi.getState().toast(tr('cln.done', { count: applied }), 'info', { action: { label: tr('cln.undo'), run: () => void tryUndo([target]) } })
    }
  }

  const ignore = async (): Promise<void> => {
    setIgnoring(true)
    try {
      for (const ids of chunks(selected.map((p) => p.id), IGNORE_CHUNK)) {
        await api.adminCleanupIgnore(ids)
        dropProposals(ids)
        mark(ids, false)
      }
    } catch (err) {
      useUi.getState().toast(describeError(err), 'error')
    }
    setIgnoring(false)
  }

  const selectable = (p: CleanupProposal): Selectable => ({
    marked: marked.has(p.id),
    disabled: busy,
    failure: failures[p.id],
    onMark: (on) => mark([p.id], on)
  })

  const counts: Record<Section, number | undefined> = {
    data: items.filter((p) => p.kind === 'data').length,
    duplicate: items.filter((p) => p.kind === 'duplicate').length,
    cover: items.filter((p) => p.kind === 'cover').length,
    history: history.loading && history.items.length === 0 ? undefined : history.total
  }

  const list = (): ReactNode => {
    if (section === 'history') return <HistoryList paged={history} />
    if (shown.length === 0) {
      if (running) return <div className="flex justify-center py-16"><Spinner /></div>
      return scan.finishedAt || items.length ? (
        <EmptyState icon={<CheckCircle2 className="h-8 w-8" strokeWidth={1.5} />} title={tr('cln.allGood')} hint={tr('cln.allGoodHint')} />
      ) : (
        <EmptyState icon={<Search className="h-8 w-8" strokeWidth={1.5} />} title={tr('cln.neverScanned')} hint={tr('cln.neverScannedHint')} />
      )
    }
    return (
      <>
        {section === 'duplicate' && <p className="mb-2 text-[13px] text-fg-muted">{tr('cln.mergeHint')}</p>}
        {safe.length > 0 && (
          <Button
            className="mb-2 h-11"
            disabled={busy}
            onClick={() => {
              mark(shown.map((p) => p.id), false)
              mark(safe.map((p) => p.id), true)
            }}
          >
            {tr('cln.markSafe')}
          </Button>
        )}
        <ul className={section === 'cover' ? 'grid gap-3 sm:grid-cols-2 lg:grid-cols-3' : 'space-y-2'}>
          {shown.map((p) => {
            if (p.kind === 'data') return <DataRow key={p.id} p={p} value={fieldsOf(p)} onEdit={(v) => setEdits((e) => ({ ...e, [p.id]: v }))} {...selectable(p)} />
            if (p.kind === 'cover') return <CoverCard key={p.id} p={p} {...selectable(p)} />
            return <DuplicateCard key={p.id} p={p} keep={keeps[p.id] ?? p.keep} onKeep={(id) => setKeeps((k) => ({ ...k, [p.id]: id }))} {...selectable(p)} />
          })}
        </ul>
      </>
    )
  }

  return (
    <Card
      id="cleanup-title"
      title={tr('cln.title')}
      action={
        <Button variant="primary" className="h-11" icon={<Search />} busy={running || starting} onClick={() => void startScan()}>
          {tr('cln.scan')}
        </Button>
      }
    >
      {running && (
        <div className="mb-3">
          <ProgressBar value={scan.total ? scan.done / scan.total : undefined} label={tr('cln.progressLabel')} />
          {scan.total > 0 && <p className="mt-1 text-[13px] text-fg-muted tabular-nums">{tr('cln.progress', { done: scan.done, total: scan.total })}</p>}
        </div>
      )}
      <p className="text-[13px] text-fg-muted">
        {scan.finishedAt && <span className="block">{tr('cln.lastScan', { when: relativeTime(scan.finishedAt, now) })}</span>}
        {tr('cln.safety')}
      </p>

      <div className="my-3">
        <Segmented
          className="grid! w-full grid-cols-2 rounded-3xl! lg:inline-flex! lg:w-auto [&>button]:min-h-11 [&>button]:justify-center [&>button]:whitespace-nowrap"
          label={tr('cln.sections')}
          value={section}
          onChange={setSection}
          options={SECTIONS.map((s) => {
            const count = counts[s.id]
            return { id: s.id, label: count === undefined ? tr(s.label) : tr('cln.sectionCount', { name: tr(s.label), count: String(count) }) }
          })}
        />
      </div>

      {stale > 0 && (
        <p role="status" className="mb-2 text-sm text-[#ffc15e]">
          {tr('cln.stale', { count: stale })}
        </p>
      )}

      {list()}

      {(progress || (section !== 'history' && selected.length > 0)) && (
        <div className="sticky bottom-0 z-10 -mx-4 mt-3 -mb-4 rounded-b-2xl border-t border-line bg-ink-850/95 p-3 backdrop-blur-xl sm:-mx-5 sm:-mb-5">
          {progress ? (
            <>
              <ProgressBar value={progress.done / progress.total} label={tr('cln.applying')} />
              <p className="mt-1 text-[13px] text-fg-muted tabular-nums">{tr('cln.progress', { done: progress.done, total: progress.total })}</p>
            </>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <p className="mr-auto text-[13px] text-fg-muted tabular-nums">{tr('cln.selected', { count: selected.length })}</p>
              <Button className="h-11" busy={ignoring} onClick={() => void ignore()}>
                {tr('cln.ignore')}
              </Button>
              <Button variant="primary" className="h-11" disabled={invalid || ignoring} onClick={() => void apply()}>
                {tr('cln.apply', { count: selected.length })}
              </Button>
            </div>
          )}
        </div>
      )}
    </Card>
  )
}
