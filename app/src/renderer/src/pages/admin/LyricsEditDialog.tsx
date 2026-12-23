import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { FileUp, Loader2, Search, Timer, Trash2 } from 'lucide-react'
import type { AdminTrack, LyricsSearchResult, Track } from '../../api/types'
import { ApiError, describeError, isAbort } from '../../api/errors'
import { Modal } from '../../components/Modal'
import { api } from '../../services'
import { useUi } from '../../store/ui'
import { artistNames } from '../../lib/format'
import { Button, inputClass } from './ui'
import { removeLyrics, removeUserLyrics, saveLyrics, saveUserLyrics } from './lyrics/files'
import { SOURCE_NAMES, countLines, isTimed, previewLines, resultLrc, resultText } from '../../lyrics/online'
import { EDIT_FILE_ACCEPT, EDIT_MAX_BYTES, checkEditLyrics, detectEditFormat, type EditFormat } from './lyrics/edit'
import { linesFromLrc, linesFromText } from '../../lyrics/tapSync'
import { useTapSync, useTapSyncEnabled } from '../../store/tapSync'
import { useT } from '../../i18n'
import { formatNumber } from '../../i18n/format'

export type LyricsEditTrack = Pick<Track, 'id' | 'title' | 'artists'> & { lyrics?: AdminTrack['lyrics'] }

type EditTab = 'text' | 'file' | 'online'
const TABS: EditTab[] = ['text', 'file', 'online']

/**
 * "Edit lyrics" dialog with three tabs: Text (editable, one line per phrase), File (.lrc / .txt picker parsed
 * into the text) and Search online (LRCLIB, Genius, LyricsMania through the server). Stored lyrics (LRC or plain)
 * have top priority over everything automatic.
 *
 * Admin mode (default) saves through /v1/admin/...; `userMode` (every signed-in user) uses PUT/DELETE
 * /v1/tracks/{id}/lyrics and prefills with whatever lyrics the track currently shows.
 */
export function LyricsEditDialog({
  track,
  onClose,
  onChanged,
  userMode = false,
  currentUserId,
  isAdmin = false
}: {
  track: LyricsEditTrack
  onClose: () => void
  /** Called after lyrics were saved or removed. */
  onChanged?: (stored: EditFormat | null) => void
  userMode?: boolean
  currentUserId?: string
  isAdmin?: boolean
}): ReactNode {
  const tr = useT()
  const syncEnabled = useTapSyncEnabled()
  const [serverOffset, setServerOffset] = useState(0)
  const [userStored, setUserStored] = useState<{ editedBy: string | null } | null>(null)
  const stored = userMode ? (userStored ? 'lrc' : null) : (track.lyrics ?? null)
  const [tab, setTab] = useState<EditTab>('text')
  const [notice, setNotice] = useState<string | null>(null)
  /** Timestamps of the chosen online result, kept aside: saved as LRC only while the text is untouched. */
  const [aside, setAside] = useState<{ lrc: string; plain: string } | null>(null)
  const [origin, setOrigin] = useState<string>('manual')
  const [text, setText] = useState('')
  const [format, setFormat] = useState<EditFormat>('plain')
  const [auto, setAuto] = useState(true)
  const [loading, setLoading] = useState(userMode || stored === 'lrc' || stored === 'plain')
  /** The current lyrics could not be fetched: saving would replace them with whatever is in the editor. */
  const [loadFailed, setLoadFailed] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [busy, setBusy] = useState<'save' | 'remove' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const areaId = useId()
  const tabRefs = useRef<Partial<Record<EditTab, HTMLButtonElement | null>>>({})
  const initialQuery = [artistNames(track.artists), track.title].filter(Boolean).join(' - ')

  const onTabKey = (e: KeyboardEvent): void => {
    const i = TABS.indexOf(tab)
    const next = e.key === 'ArrowRight' ? (i + 1) % TABS.length : e.key === 'ArrowLeft' ? (i + TABS.length - 1) % TABS.length : e.key === 'Home' ? 0 : e.key === 'End' ? TABS.length - 1 : -1
    if (next < 0) return
    e.preventDefault()
    const id = TABS[next]!
    setTab(id)
    tabRefs.current[id]?.focus()
  }

  // Prefill: admin mode with what is stored (TTML cannot be edited here: saving replaces it);
  // user mode with the lyrics the track currently shows.
  useEffect(() => {
    if (!userMode && stored !== 'lrc' && stored !== 'plain') return
    const ctrl = new AbortController()
    api.lyrics(track.id, ctrl.signal).then(
      (l) => {
        const lrc = Boolean(l.synced)
        const content = (userMode ? (l.synced ?? l.plain) : stored === 'lrc' ? l.synced : l.plain) ?? ''
        setText(content)
        setFormat(userMode ? (lrc ? 'lrc' : 'plain') : (stored as EditFormat))
        setAuto(false)
        setServerOffset(l.offsetMs ?? 0)
        if (userMode && (l.source === 'admin' || l.source === 'user')) setUserStored({ editedBy: l.editedBy ?? null })
        setLoading(false)
      },
      (err: unknown) => {
        if (ctrl.signal.aborted || isAbort(err)) return
        // No lyrics stored yet: the editor starts empty.
        if (err instanceof ApiError && err.code === 'not_found') {
          setLoading(false)
          return
        }
        setLoadFailed(true)
        setLoading(false)
      }
    )
    return () => ctrl.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [track.id, userMode, loadAttempt])

  const retryLoad = (): void => {
    setLoadFailed(false)
    setLoading(true)
    setLoadAttempt((n) => n + 1)
  }

  const keepTimed = aside !== null && text === aside.plain
  const effective: EditFormat = keepTimed ? 'lrc' : auto ? detectEditFormat(text) : format
  const payload = keepTimed ? aside.lrc : text
  const check = useMemo(() => checkEditLyrics(effective, payload), [effective, payload])
  const canRemove = userMode ? userStored !== null && (isAdmin || (currentUserId !== undefined && userStored.editedBy === currentUserId)) : Boolean(stored)

  const startSync = (mode: 'sync' | 'tune'): void => {
    if (mode === 'sync') {
      const texts = linesFromText(payload)
      if (texts.length === 0) return
      useTapSync.getState().open({ track, mode, texts, offsetMs: serverOffset })
    } else {
      const lines = linesFromLrc(payload)
      if (lines.length === 0) return
      useTapSync.getState().open({ track, mode, lines, offsetMs: serverOffset })
    }
    onClose()
  }

  const setTextManually = (v: string): void => {
    setText(v)
    setNotice(null)
    if (origin !== 'manual' && origin !== 'file') setOrigin('manual')
  }

  const onFile = async (file: File): Promise<void> => {
    setError(null)
    if (file.size > EDIT_MAX_BYTES) {
      setError(tr('led.fileTooBig'))
      return
    }
    try {
      const content = await file.text()
      setText(content)
      setAside(null)
      setAuto(true)
      setOrigin('file')
      setNotice(tr('led.fileLoaded', { name: file.name }))
      setTab('text')
    } catch {
      setError(tr('lfile.unreadable'))
    }
  }

  const save = async (): Promise<void> => {
    if (!check.ok || busy) return
    setBusy('save')
    setError(null)
    try {
      if (userMode) await saveUserLyrics(track.id, effective, payload, origin)
      else await saveLyrics(track.id, effective, payload)
      useUi.getState().toast(tr('led.saved', { title: track.title }))
      onChanged?.(effective)
      onClose()
    } catch (err) {
      setError(describeError(err))
      setBusy(null)
    }
  }

  const remove = async (): Promise<void> => {
    if (busy) return
    setBusy('remove')
    setError(null)
    try {
      if (userMode) await removeUserLyrics(track.id)
      else await removeLyrics(track.id)
      useUi.getState().toast(tr('ly.removed', { title: track.title }))
      onChanged?.(null)
      onClose()
    } catch (err) {
      setError(describeError(err))
      setBusy(null)
    }
  }

  return (
    <Modal
      title={tr('led.title')}
      size="md"
      dismissible={!busy}
      onClose={onClose}
      description={
        <>
          {track.title} &middot; {artistNames(track.artists) || tr('ly.unknownArtist')}
        </>
      }
      footer={
        <>
          {canRemove && (
            <Button variant="danger" icon={<Trash2 />} busy={busy === 'remove'} disabled={busy === 'save' || loadFailed} onClick={() => void remove()} className="mr-auto">
              {tr('led.remove')}
            </Button>
          )}
          <Button onClick={onClose} disabled={busy !== null}>
            {tr('common.cancel')}
          </Button>
          <Button variant="primary" busy={busy === 'save'} disabled={!check.ok || busy === 'remove' || loading || loadFailed} onClick={() => void save()}>
            {tr('led.save')}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {stored === 'ttml' && <p className="text-[13px] text-fg-muted">{tr('led.hasTtml')}</p>}
        <input
          ref={fileRef}
          type="file"
          accept={EDIT_FILE_ACCEPT}
          aria-label={tr('ly.chooseFile')}
          className="sr-only"
          tabIndex={-1}
          data-testid="lyrics-edit-file"
          onChange={(e) => {
            const f = e.currentTarget.files?.[0]
            e.currentTarget.value = ''
            if (f) void onFile(f)
          }}
        />
        <div role="tablist" aria-label={tr('led.tabs')} onKeyDown={onTabKey} className="flex gap-1 rounded-full bg-white/[0.06] p-0.5 text-[13px] font-semibold">
          {TABS.map((id) => (
            <button
              key={id}
              ref={(el) => {
                tabRefs.current[id] = el
              }}
              type="button"
              role="tab"
              id={`${areaId}-tab-${id}`}
              aria-selected={tab === id}
              aria-controls={`${areaId}-panel-${id}`}
              tabIndex={tab === id ? 0 : -1}
              onClick={() => setTab(id)}
              className={`flex-1 rounded-full px-3 py-1.5 transition-colors ${tab === id ? 'bg-accent text-ink-950' : 'text-fg-muted hover:text-fg'}`}
            >
              {tr(id === 'text' ? 'led.tabText' : id === 'file' ? 'led.tabFile' : 'led.tabOnline')}
            </button>
          ))}
        </div>

        {tab === 'text' && (
          <div role="tabpanel" id={`${areaId}-panel-text`} aria-labelledby={`${areaId}-tab-text`} className="space-y-3">
            {notice && (
              <p role="status" data-testid="lyrics-edit-notice" className="rounded-xl bg-accent/10 px-3 py-2 text-[13px] text-fg">
                {notice}
              </p>
            )}
            {keepTimed ? (
              <p className="text-[13px] text-fg-muted">{tr('led.timedKept')}</p>
            ) : (
              <div role="radiogroup" aria-label={tr('led.format')} className="inline-flex rounded-full bg-white/[0.08] p-0.5 text-[13px] font-semibold">
                {(['lrc', 'plain'] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    role="radio"
                    aria-checked={effective === f}
                    onClick={() => {
                      setFormat(f)
                      setAuto(false)
                    }}
                    className={`rounded-full px-3 py-1 ${effective === f ? 'bg-accent text-ink-950' : 'text-fg-muted hover:text-fg'}`}
                  >
                    {f === 'lrc' ? tr('led.synced') : tr('led.plain')}
                  </button>
                ))}
              </div>
            )}
            {loadFailed && (
              <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl bg-ink-900 p-3 text-[13px]">
                <p className="min-w-0 flex-1 text-fg">{tr('led.loadFailed')}</p>
                <Button size="sm" onClick={retryLoad}>
                  {tr('common.retry')}
                </Button>
              </div>
            )}
            <label htmlFor={areaId} className="sr-only">
              {tr('led.text')}
            </label>
            <textarea
              id={areaId}
              data-autofocus
              value={text}
              disabled={loading || loadFailed}
              onChange={(e) => setTextManually(e.target.value)}
              rows={9}
              spellCheck={false}
              placeholder={tr('led.placeholder')}
              className={`${inputClass} resize-y font-mono text-[13px] leading-relaxed`}
            />
            <div aria-label={tr('led.preview')} data-testid="lyrics-edit-preview" className="rounded-xl bg-ink-900 p-3 text-[13px]">
              {loading ? (
                <Loader2 className="h-4 w-4 animate-spin text-fg-muted" aria-label={tr('ui.loading')} />
              ) : check.preview.length ? (
                <>
                  <p className="mb-1.5 text-xs text-fg-subtle tabular-nums">
                    {tr('led.stats', { lines: check.lines, count: check.lines, kb: formatNumber(check.bytes / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 }), kind: effective === 'lrc' ? tr('led.timeSynced') : tr('led.plainKind') })}
                  </p>
                  <ul className="space-y-0.5 text-fg-muted">
                    {check.preview.map((l, i) => (
                      <li key={i} className="truncate">
                        {l}
                      </li>
                    ))}
                  </ul>
                </>
              ) : (
                <p className="text-fg-subtle">{tr('led.nothing')}</p>
              )}
            </div>
            {syncEnabled && !loading && check.ok && payload.trim() && (
              <div className="flex flex-wrap items-center gap-2" data-testid="lyrics-edit-sync">
                <Button size="sm" icon={<Timer />} onClick={() => startSync('sync')} title={tr('sync.entryHelp')}>
                  {tr('sync.entry')}
                </Button>
                {effective === 'lrc' && (
                  <Button size="sm" onClick={() => startSync('tune')}>
                    {tr('sync.entryTune')}
                  </Button>
                )}
              </div>
            )}
          </div>
        )}

        {tab === 'file' && (
          <div role="tabpanel" id={`${areaId}-panel-file`} aria-labelledby={`${areaId}-tab-file`} className="space-y-3 rounded-xl bg-ink-900 p-4">
            <p className="text-[13px] text-fg-muted">{tr('led.fileHelp')}</p>
            <Button size="sm" icon={<FileUp />} onClick={() => fileRef.current?.click()}>
              {tr('led.chooseLrc')}
            </Button>
          </div>
        )}

        {tab === 'online' && (
          <OnlinePanel
            panelId={`${areaId}-panel-online`}
            labelId={`${areaId}-tab-online`}
            initialQuery={initialQuery}
            onUse={(r) => {
              const plain = resultText(r)
              setText(plain)
              setAside(isTimed(r) ? { lrc: resultLrc(r), plain } : null)
              setAuto(true)
              setOrigin(r.source)
              setNotice(tr('led.reviewNotice'))
              setTab('text')
            }}
          />
        )}

        <p role="alert" className={`min-h-5 text-sm text-[#ff9b9b] ${error || (text && check.error) ? '' : 'sr-only'}`}>
          {error ?? (text ? check.error : '') ?? ''}
        </p>
      </div>
    </Modal>
  )
}

/**
 * "Search online" tab: query field (prefilled "Artist - Title"), results per source as toggle buttons,
 * a preview of the chosen one and "Use these lyrics". Stale responses are ignored; lyrics are always
 * rendered as text.
 */
function OnlinePanel({
  panelId,
  labelId,
  initialQuery,
  onUse
}: {
  panelId: string
  labelId: string
  initialQuery: string
  onUse: (r: LyricsSearchResult) => void
}): ReactNode {
  const tr = useT()
  const [query, setQuery] = useState(initialQuery)
  const [searching, setSearching] = useState(false)
  const [warn, setWarn] = useState(false)
  const [results, setResults] = useState<LyricsSearchResult[] | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [picked, setPicked] = useState(0)
  const queryRef = useRef<HTMLInputElement>(null)
  const seq = useRef(0)
  const ctl = useRef<AbortController | null>(null)
  const queryId = useId()

  useEffect(() => () => ctl.current?.abort(), [])

  const search = async (): Promise<void> => {
    if (searching) return
    const q = query.trim()
    if (!q) {
      setWarn(true)
      queryRef.current?.focus()
      return
    }
    setWarn(false)
    const mine = ++seq.current
    ctl.current?.abort()
    const c = new AbortController()
    ctl.current = c
    setSearching(true)
    setErr(null)
    setResults(null)
    try {
      const res = await api.searchLyrics(q, c.signal)
      if (mine !== seq.current) return // a newer search superseded this one
      setResults(res.results)
      setPicked(0)
    } catch (e) {
      if (mine !== seq.current) return
      setErr(describeError(e))
    } finally {
      if (mine === seq.current) setSearching(false)
    }
  }

  const sel = results?.[picked]
  const prev = sel ? previewLines(sel) : null

  return (
    <div role="tabpanel" id={panelId} aria-labelledby={labelId} className="space-y-3">
      <div>
        <label htmlFor={queryId} className="mb-1 block text-[13px] font-medium text-fg-muted">
          {tr('led.onlineQuery')}
        </label>
        <div className="flex gap-2">
          <input
            id={queryId}
            ref={queryRef}
            type="text"
            value={query}
            aria-invalid={warn || undefined}
            aria-describedby={warn ? `${queryId}-warn` : undefined}
            onChange={(e) => {
              setQuery(e.target.value)
              if (warn) setWarn(false)
              if (searching) {
                // The query changed under a running search: its answer is stale, drop it.
                seq.current++
                ctl.current?.abort()
                setSearching(false)
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void search()
              }
            }}
            className={inputClass}
          />
          <Button variant="primary" icon={<Search />} disabled={searching} onClick={() => void search()}>
            {searching ? tr('led.searching') : tr('led.searchBtn')}
          </Button>
        </div>
        {warn && (
          <p id={`${queryId}-warn`} role="alert" className="mt-1.5 text-[13px] text-[#ffcf8f]">
            {tr('led.queryEmpty')}
          </p>
        )}
      </div>

      <div aria-live="polite" data-testid="lyrics-online-results" className="min-h-6 space-y-3">
        {err && <p className="text-sm text-[#ff9b9b]">{err}</p>}
        {results && results.length === 0 && <p className="text-sm text-fg-muted">{tr('led.noResults')}</p>}
        {results && results.length > 0 && sel && prev && (
          <>
            <div className="flex flex-wrap gap-2">
              {results.map((r, i) => (
                <button
                  key={r.source}
                  type="button"
                  aria-pressed={i === picked}
                  onClick={() => setPicked(i)}
                  className={`rounded-full px-3.5 py-1.5 text-[13px] font-semibold transition-colors ${i === picked ? 'bg-accent text-ink-950' : 'bg-white/[0.08] text-fg hover:bg-white/[0.14]'}`}
                >
                  {SOURCE_NAMES[r.source] ?? r.source} · {countLines(r)}
                </button>
              ))}
            </div>
            <div className="rounded-xl bg-ink-900 p-3 text-[13px]" data-testid="lyrics-online-preview">
              <p className="mb-1.5 font-semibold text-fg">
                {sel.title}
                {sel.artist ? <span className="font-normal text-fg-muted"> · {sel.artist}</span> : null}
              </p>
              <ul className="space-y-0.5 text-fg-muted">
                {prev.shown.map((l, i) => (
                  <li key={i}>{l}</li>
                ))}
              </ul>
              {prev.more > 0 && <p className="mt-1.5 text-fg-subtle">{tr('led.moreLines', { count: prev.more })}</p>}
            </div>
            <Button variant="primary" onClick={() => onUse(sel)}>
              {tr('led.useThese')}
            </Button>
          </>
        )}
      </div>
    </div>
  )
}
