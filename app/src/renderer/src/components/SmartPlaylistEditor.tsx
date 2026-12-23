import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowLeft, Clock, EyeOff, Flame, Heart, History, Mic, Plus, Shapes, Sparkles, Wand2, X, type LucideIcon } from 'lucide-react'
import { api } from '../services'
import { describeError, isAbort } from '../api/errors'
import { PLAYLIST_DESCRIPTION_MAX, PLAYLIST_NAME_MAX, type LibraryGenre, type SmartPreview, type SmartRule, type SmartRules, type SmartSort } from '../api/types'
import { useResource } from '../hooks/useResource'
import { useNav } from '../store/nav'
import { useUi } from '../store/ui'
import { createPlaylist } from '../store/playlists'
import { artistNames, plural } from '../lib/format'
import { genreLabel } from '../lib/genres'
import {
  SMART_DAYS,
  SMART_FIELDS,
  SMART_LIMITS,
  SMART_MAX_DAYS,
  SMART_MAX_RULES,
  SMART_MAX_TEXT,
  SMART_MAX_VALUES,
  SMART_SORTS,
  TEMPLATE_IDS,
  capitalized,
  defaultOrder,
  fromDraft,
  newDraft,
  opsOf,
  sortPhraseKey,
  templateRules,
  toDraft,
  type DraftRule,
  type SmartField,
  type SmartOp,
  type TemplateId
} from '../lib/smartRules'
import { Button, InlineError, inputClass } from '../pages/admin/ui'
import { Artwork, Spinner, cx } from './common'
import { Modal } from './Modal'
import { useT, type MessageKey } from '../i18n'

const PREVIEW_DELAY_MS = 400
const SEARCH_DELAY_MS = 250
const PREVIEW_ROWS = 8
const TOP_GENRES = 10

const TEMPLATE_ICONS: Record<TemplateId, LucideIcon> = {
  never: EyeOff,
  stale: History,
  forgotten: Heart,
  genre: Shapes,
  recent: Clock,
  top: Flame,
  y2000: Sparkles,
  sing: Mic,
  blank: Wand2
}

const control = cx(inputClass, 'min-h-11')
// Narrow side padding, so the longest field and operator fit in one row.
const select = cx(control, '!pr-2 !pl-3')

export interface SmartValues {
  name: string
  description: string
  rules: SmartRules
}

/** A rule row. The key keeps inputs in place when a row above is removed. */
type Row = DraftRule & { key: number }

interface Form {
  name: string
  /** Until the name is typed by hand it follows the chosen template. */
  named: boolean
  description: string
  match: SmartRules['match']
  rows: Row[]
  sort: SmartSort
  order: SmartRules['order']
  limit: number | null
}

let rowKey = 0
const row = (draft: DraftRule): Row => ({ ...draft, key: ++rowKey })

function formOf(rules: SmartRules, name: string, description = '', named = false): Form {
  return { name, named, description, match: rules.match, rows: rules.rules.map((r) => row(toDraft(r))), sort: rules.sort, order: rules.order, limit: rules.limit }
}

type Built = { rules: SmartRules } | { at: number; problem: MessageKey }

function build(form: Form): Built {
  const rules: SmartRule[] = []
  for (const [at, r] of form.rows.entries()) {
    const out = fromDraft(r)
    if ('problem' in out) return { at, problem: out.problem }
    rules.push(out.rule)
  }
  return { rules: { match: form.match, rules, sort: form.sort, order: form.order, limit: form.limit } }
}

/**
 * The smart playlist editor. Without `playlist` it starts with the templates; with it, its rules are edited.
 * Closes itself after `onSubmit` resolves.
 */
export function SmartPlaylistDialog({
  playlist,
  onSubmit,
  onClose
}: {
  playlist?: { id: string; name: string; description?: string; rules: SmartRules }
  onSubmit: (v: SmartValues) => Promise<void>
  onClose: () => void
}): ReactNode {
  const tr = useT()
  const formId = useId()
  const [form, setForm] = useState<Form | null>(() => (playlist ? formOf(playlist.rules, playlist.name, playlist.description ?? '', true) : null))
  const [step, setStep] = useState<'templates' | 'editor'>(playlist ? 'editor' : 'templates')
  const [template, setTemplate] = useState<TemplateId | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const genres = useResource<{ items: LibraryGenre[] }>('library:genres', (signal) => api.libraryGenres(signal))
  const built = useMemo(() => (form ? build(form) : null), [form])
  const rules = step === 'editor' && built && 'rules' in built ? built.rules : null
  const preview = usePreview(rules, playlist?.id)

  // Changing step removes the focused control: focus has to stay inside the dialog.
  const body = useRef<HTMLDivElement>(null)
  const shownStep = useRef(step)
  useEffect(() => {
    if (shownStep.current === step) return
    shownStep.current = step
    const target = step === 'editor' ? '[data-name]' : `[data-template="${template}"]`
    body.current?.querySelector<HTMLElement>(target)?.focus()
  }, [step, template])

  const choose = (id: TemplateId): void => {
    const top = [...(genres.data?.items ?? [])].sort((a, b) => b.trackCount - a.trackCount)[0]?.name
    const name = form?.named ? form.name : tr(`smart.tpl.${id}.name`)
    setForm(formOf(templateRules(id, top), name, form?.description, form?.named))
    setTemplate(id)
    setError(null)
    setStep('editor')
  }

  const ready = form !== null && rules !== null && form.name.trim().length > 0

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    if (!ready || busy) return
    setBusy(true)
    setError(null)
    try {
      await onSubmit({ name: form.name.trim(), description: form.description.trim(), rules })
      onClose()
    } catch (err) {
      setError(describeError(err))
      setBusy(false)
    }
  }

  return (
    <Modal
      title={playlist ? tr('smart.editRules') : tr('smart.new')}
      description={step === 'templates' ? tr('smart.pick') : undefined}
      size="lg"
      dismissible={!busy}
      onClose={onClose}
      footer={
        step === 'editor' ? (
          <>
            {playlist ? (
              <Button className="!h-11" disabled={busy} onClick={onClose}>
                {tr('common.cancel')}
              </Button>
            ) : (
              <Button className="!h-11" disabled={busy} onClick={() => setStep('templates')} icon={<ArrowLeft />}>
                {tr('plui.back')}
              </Button>
            )}
            <Button className="!h-11" type="submit" form={formId} variant="primary" busy={busy} disabled={!ready}>
              {playlist ? tr('common.save') : tr('smart.create')}
            </Button>
          </>
        ) : undefined
      }
    >
      <div ref={body}>
        {step === 'templates' || !form ? (
          <ul className="grid gap-2 sm:grid-cols-2">
            {TEMPLATE_IDS.map((id) => {
              const Icon = TEMPLATE_ICONS[id]
              return (
                <li key={id}>
                  <button
                    type="button"
                    data-template={id}
                    data-autofocus={id === TEMPLATE_IDS[0] || undefined}
                    // The genre template needs the genres to pick the biggest one.
                    disabled={id === 'genre' && !genres.data && !genres.error}
                    onClick={() => choose(id)}
                    className="flex h-full min-h-16 w-full items-center gap-3 rounded-xl border border-line bg-white/[0.03] px-3 py-2.5 text-left transition hover:bg-white/[0.07] disabled:opacity-50"
                  >
                    <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
                      <Icon className="h-5 w-5" aria-hidden />
                    </span>
                    <span className="min-w-0">
                      <span className="block text-sm font-semibold">{tr(`smart.tpl.${id}.name`)}</span>
                      <span className="block text-[13px] text-fg-muted">{tr(`smart.tpl.${id}.hint`)}</span>
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        ) : (
          <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_16rem]">
            <form id={formId} noValidate className="min-w-0 space-y-4" onSubmit={(e) => void submit(e)}>
              <Fields form={form} genres={genres.data?.items ?? []} busy={busy} onChange={setForm} />
              <InlineError message={error} />
            </form>
            <Preview
              problem={built && 'problem' in built ? tr('smart.ruleProblem', { n: built.at + 1, problem: tr(built.problem) }) : null}
              state={preview}
            />
          </div>
        )}
      </div>
    </Modal>
  )
}

function Fields({ form, genres, busy, onChange }: { form: Form; genres: LibraryGenre[]; busy: boolean; onChange: (f: Form) => void }): ReactNode {
  const tr = useT()
  const ids = useId()
  const list = useRef<HTMLUListElement>(null)
  const addRef = useRef<HTMLButtonElement>(null)
  const focus = useRef<'last' | 'add' | null>(null)
  const set = (part: Partial<Form>): void => onChange({ ...form, ...part })
  const setRow = (key: number, next: Row): void => set({ rows: form.rows.map((r) => (r.key === key ? next : r)) })

  useEffect(() => {
    const want = focus.current
    focus.current = null
    if (want === 'add') addRef.current?.focus()
    else if (want === 'last') list.current?.querySelector<HTMLElement>(':scope > li:last-child select')?.focus()
  }, [form.rows.length])

  const limits = form.limit === null || SMART_LIMITS.includes(form.limit) ? SMART_LIMITS : [...SMART_LIMITS, form.limit].sort((a, b) => a - b)

  return (
    <>
      <div>
        <label htmlFor={`${ids}-name`} className="mb-1.5 block text-xs font-semibold text-fg-muted">
          {tr('plui.name')}
        </label>
        <input
          id={`${ids}-name`}
          data-name
          data-autofocus
          className={control}
          value={form.name}
          maxLength={PLAYLIST_NAME_MAX}
          required
          aria-required="true"
          disabled={busy}
          autoComplete="off"
          onChange={(e) => set({ name: e.target.value, named: true })}
        />
      </div>
      <div>
        <label htmlFor={`${ids}-desc`} className="mb-1.5 block text-xs font-semibold text-fg-muted">
          {tr('plui.desc')}
        </label>
        <textarea
          id={`${ids}-desc`}
          className={cx(inputClass, 'min-h-11 resize-none')}
          rows={2}
          value={form.description}
          maxLength={PLAYLIST_DESCRIPTION_MAX}
          disabled={busy}
          onChange={(e) => set({ description: e.target.value })}
        />
      </div>

      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span>{tr('smart.match.before')}</span>
        <select aria-label={tr('smart.match.label')} className={cx(control, '!w-auto')} value={form.match} disabled={busy} onChange={(e) => set({ match: e.target.value as SmartRules['match'] })}>
          <option value="all">{tr('smart.match.all')}</option>
          <option value="any">{tr('smart.match.any')}</option>
        </select>
        <span>{tr('smart.match.after')}</span>
      </div>

      <ul ref={list} className="space-y-3 md:space-y-2" aria-label={tr('smart.rules')}>
        {form.rows.map((r, i) => (
          <li key={r.key}>
            <RuleRow
              n={i + 1}
              rule={r}
              genres={genres}
              busy={busy}
              onChange={(next) => setRow(r.key, { ...next, key: r.key })}
              onRemove={() => {
                focus.current = 'add'
                set({ rows: form.rows.filter((x) => x.key !== r.key) })
              }}
            />
          </li>
        ))}
      </ul>
      <button
        ref={addRef}
        type="button"
        disabled={busy || form.rows.length >= SMART_MAX_RULES}
        onClick={() => {
          focus.current = 'last'
          set({ rows: [...form.rows, row(newDraft('genre'))] })
        }}
        className="inline-flex min-h-11 items-center gap-2 rounded-full bg-white/[0.08] px-4 text-sm font-semibold hover:bg-white/[0.14] disabled:opacity-40"
      >
        <Plus className="h-4 w-4" aria-hidden /> {tr('smart.addRule')}
      </button>

      <div className="grid gap-3 border-t border-line pt-4 sm:grid-cols-3">
        <label className="block text-xs font-semibold text-fg-muted">
          {tr('smart.sortBy')}
          <select
            className={cx(control, 'mt-1.5 text-fg')}
            value={form.sort}
            disabled={busy}
            onChange={(e) => {
              const sort = e.target.value as SmartSort
              set({ sort, order: defaultOrder(sort) })
            }}
          >
            {SMART_SORTS.map((s) => (
              <option key={s} value={s}>
                {tr(`smart.sort.${s}`)}
              </option>
            ))}
          </select>
        </label>
        {form.sort !== 'random' && (
          <label className="block text-xs font-semibold text-fg-muted">
            {tr('smart.direction')}
            <select className={cx(control, 'mt-1.5 text-fg')} value={form.order} disabled={busy} onChange={(e) => set({ order: e.target.value as SmartRules['order'] })}>
              {(['desc', 'asc'] as const).map((o) => (
                <option key={o} value={o}>
                  {capitalized(tr(sortPhraseKey(form.sort as Exclude<SmartSort, 'random'>, o)))}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="block text-xs font-semibold text-fg-muted">
          {tr('smart.limit')}
          <select className={cx(control, 'mt-1.5 text-fg')} value={form.limit ?? ''} disabled={busy} onChange={(e) => set({ limit: e.target.value ? Number(e.target.value) : null })}>
            {limits.map((n) => (
              <option key={n} value={n}>
                {plural(n)}
              </option>
            ))}
            <option value="">{tr('smart.noLimit')}</option>
          </select>
        </label>
      </div>
    </>
  )
}

function RuleRow({
  n,
  rule,
  genres,
  busy,
  onChange,
  onRemove
}: {
  n: number
  rule: DraftRule
  genres: LibraryGenre[]
  busy: boolean
  onChange: (next: DraftRule) => void
  onRemove: () => void
}): ReactNode {
  const tr = useT()
  // Genres and artists need the whole width: their value goes on a line of its own on every screen.
  const wide = rule.field === 'genre' || rule.field === 'artist'
  const value = (
    <div key="value" className={cx('col-span-2 min-w-0', wide ? 'md:col-span-4' : 'md:col-span-1')}>
      <RuleValue rule={rule} genres={genres} busy={busy} onChange={onChange} />
    </div>
  )
  // On a phone it shares the first row with the field; from `md` it ends that row.
  const remove = (
    <button
      key="remove"
      type="button"
      aria-label={tr('smart.removeRule', { n })}
      disabled={busy}
      onClick={onRemove}
      className="col-start-2 row-start-1 flex h-11 w-11 items-center justify-center rounded-full text-fg-muted hover:bg-white/8 hover:text-[#ff8f93] md:col-start-4"
    >
      <X className="h-5 w-5" aria-hidden />
    </button>
  )
  return (
    <div
      role="group"
      aria-label={tr('smart.rule', { n })}
      className="grid grid-cols-[minmax(0,1fr)_2.75rem] items-start gap-2 rounded-xl border border-line bg-white/[0.02] p-3 md:grid-cols-[11rem_12rem_minmax(0,1fr)_2.75rem] md:p-2"
    >
      <select aria-label={tr('smart.field')} className={select} value={rule.field} disabled={busy} onChange={(e) => onChange(newDraft(e.target.value as SmartField))}>
        {SMART_FIELDS.map((f) => (
          <option key={f} value={f}>
            {tr(`smart.f.${f}`)}
          </option>
        ))}
      </select>
      <select aria-label={tr('smart.op')} className={cx(select, 'col-span-2 md:col-span-1')} value={rule.op} disabled={busy} onChange={(e) => onChange({ ...rule, op: e.target.value as SmartOp })}>
        {opsOf(rule.field).map((op) => (
          <option key={op} value={op}>
            {tr(`smart.op.${op}`)}
          </option>
        ))}
      </select>
      {/* Keyboard order follows what is seen from `md`. */}
      {wide ? [remove, value] : [value, remove]}
    </div>
  )
}

const chip = 'inline-flex min-h-11 items-center gap-1.5 rounded-full px-3.5 text-sm font-medium transition disabled:opacity-40'

function RuleValue({ rule, genres, busy, onChange }: { rule: DraftRule; genres: LibraryGenre[]; busy: boolean; onChange: (next: DraftRule) => void }): ReactNode {
  const tr = useT()
  switch (rule.field) {
    case 'genre':
      return <GenrePicker genres={genres} picked={rule.list} busy={busy} onChange={(list) => onChange({ ...rule, list })} />
    case 'artist':
      return <ArtistPicker picked={rule.list} busy={busy} onChange={(list) => onChange({ ...rule, list })} />
    case 'title':
    case 'album':
      return (
        <input
          aria-label={tr('smart.text')}
          placeholder={tr('smart.text')}
          className={control}
          value={rule.text}
          maxLength={SMART_MAX_TEXT}
          disabled={busy}
          autoComplete="off"
          onChange={(e) => onChange({ ...rule, text: e.target.value })}
        />
      )
    case 'year':
    case 'duration':
    case 'plays':
      return (
        <div className="flex items-center gap-2">
          {(['min', 'max'] as const).map((end) => (
            <input
              key={end}
              type="number"
              inputMode={rule.field === 'duration' ? 'decimal' : 'numeric'}
              min={0}
              step={rule.field === 'duration' ? 'any' : 1}
              aria-label={tr(end === 'min' ? 'smart.from' : 'smart.to')}
              placeholder={tr(end === 'min' ? 'smart.from' : 'smart.to')}
              className={cx(control, 'min-w-0 flex-1')}
              value={rule[end]}
              disabled={busy}
              onChange={(e) => onChange({ ...rule, [end]: e.target.value })}
            />
          ))}
          {rule.field === 'duration' && <span className="shrink-0 text-sm text-fg-muted">{tr('smart.minutes')}</span>}
        </div>
      )
    case 'added':
    case 'lastPlayed':
      return (
        <div className="flex flex-wrap gap-2">
          <select
            aria-label={tr('smart.value')}
            className={cx(control, 'min-w-0 flex-1')}
            value={rule.customDays ? '' : rule.days}
            disabled={busy}
            onChange={(e) => onChange(e.target.value ? { ...rule, days: e.target.value, customDays: false } : { ...rule, customDays: true })}
          >
            {SMART_DAYS.map((d) => (
              <option key={d} value={d}>
                {tr('smart.span.days', { count: d })}
              </option>
            ))}
            <option value="">{tr('smart.otherDays')}</option>
          </select>
          {rule.customDays && (
            <input
              type="number"
              inputMode="numeric"
              min={1}
              max={SMART_MAX_DAYS}
              aria-label={tr('smart.days')}
              placeholder={tr('smart.days')}
              className={cx(control, 'min-w-0 flex-1')}
              value={rule.days}
              disabled={busy}
              onChange={(e) => onChange({ ...rule, days: e.target.value })}
            />
          )}
        </div>
      )
    case 'liked':
    case 'explicit':
      return (
        <select aria-label={tr('smart.value')} className={control} value={rule.flag ? 'yes' : 'no'} disabled={busy} onChange={(e) => onChange({ ...rule, flag: e.target.value === 'yes' })}>
          <option value="yes">{tr('smart.yes')}</option>
          <option value="no">{tr('smart.no')}</option>
        </select>
      )
    case 'lyrics':
      return (
        <select aria-label={tr('smart.value')} className={control} value={rule.lyrics} disabled={busy} onChange={(e) => onChange({ ...rule, lyrics: e.target.value as DraftRule['lyrics'] })}>
          {(['synced', 'any', 'none'] as const).map((k) => (
            <option key={k} value={k}>
              {tr(`smart.lyrics.${k}`)}
            </option>
          ))}
        </select>
      )
  }
}

/** The biggest genres and the picked ones; the rest are one tap away. */
function GenrePicker({ genres, picked, busy, onChange }: { genres: LibraryGenre[]; picked: string[]; busy: boolean; onChange: (list: string[]) => void }): ReactNode {
  const tr = useT()
  const [all, setAll] = useState(false)
  const toggle = useRef<HTMLButtonElement>(null)
  // A saved genre the library no longer has stays visible, so it can be unpicked.
  const names = [...new Set([...genres.map((g) => g.name), ...picked])]
  const top = new Set(
    [...genres]
      .sort((a, b) => b.trackCount - a.trackCount)
      .slice(0, TOP_GENRES)
      .map((g) => g.name)
  )
  const few = names.filter((name) => top.has(name) || picked.includes(name))

  return (
    <div role="group" aria-label={tr('smart.f.genre')} className="flex flex-wrap gap-1.5">
      {(all ? names : few).map((name) => {
        const on = picked.includes(name)
        return (
          <button
            key={name}
            type="button"
            aria-pressed={on}
            disabled={busy || (!on && picked.length >= SMART_MAX_VALUES)}
            onClick={() => {
              // Unpicking a small genre in the short list removes its button: the focus must not go with it.
              if (on && !all && !top.has(name)) toggle.current?.focus()
              onChange(on ? picked.filter((x) => x !== name) : [...picked, name])
            }}
            className={cx(chip, on ? 'bg-fg text-ink-950' : 'bg-white/[0.07] hover:bg-white/[0.12]')}
          >
            {genreLabel(name, tr)}
          </button>
        )
      })}
      {names.length > few.length && (
        <button ref={toggle} type="button" aria-expanded={all} onClick={() => setAll(!all)} className={cx(chip, 'text-accent hover:bg-white/[0.07]')}>
          {all ? tr('smart.genresLess') : tr('smart.genresAll', { count: names.length })}
        </button>
      )}
    </div>
  )
}

function ArtistPicker({ picked, busy, onChange }: { picked: string[]; busy: boolean; onChange: (list: string[]) => void }): ReactNode {
  const tr = useT()
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<{ query: string; names: string[] } | null>(null)
  const q = query.trim()
  const full = picked.length >= SMART_MAX_VALUES

  useEffect(() => {
    if (!q) return
    const ctrl = new AbortController()
    const timer = setTimeout(() => {
      api.search(q, { types: ['artist'], limit: 8, signal: ctrl.signal }).then(
        (r) => {
          if (!ctrl.signal.aborted) setFound({ query: q, names: [...new Set(r.artists.map((a) => a.name))] })
        },
        (err: unknown) => {
          if (!ctrl.signal.aborted && !isAbort(err)) useUi.getState().toast(describeError(err), 'error')
        }
      )
    }, SEARCH_DELAY_MS)
    return () => {
      clearTimeout(timer)
      ctrl.abort()
    }
  }, [q])

  const suggestions = q && found?.query === q ? found.names.filter((name) => !picked.includes(name)) : null
  const add = (name: string): void => {
    onChange([...picked, name])
    setQuery('')
  }
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    // Enter picks the first suggestion instead of saving the playlist; Escape empties the box before closing.
    if (e.key === 'Enter') {
      e.preventDefault()
      if (suggestions?.[0]) add(suggestions[0])
    } else if (e.key === 'Escape' && query) {
      e.preventDefault()
      e.stopPropagation()
      setQuery('')
    }
  }

  return (
    <div className="space-y-1.5">
      {picked.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {picked.map((name) => (
            <button
              key={name}
              type="button"
              aria-label={tr('smart.removeValue', { name })}
              disabled={busy}
              onClick={() => onChange(picked.filter((x) => x !== name))}
              className={cx(chip, 'max-w-full bg-fg text-ink-950')}
            >
              <span className="truncate">{name}</span>
              <X className="h-4 w-4 shrink-0" aria-hidden />
            </button>
          ))}
        </div>
      )}
      {!full && (
        <input
          type="search"
          aria-label={tr('smart.searchArtist')}
          placeholder={tr('smart.searchArtist')}
          className={control}
          value={query}
          disabled={busy}
          autoComplete="off"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
        />
      )}
      {suggestions &&
        (suggestions.length === 0 ? (
          <p className="px-1 py-2 text-sm text-fg-muted">{tr('smart.noArtists')}</p>
        ) : (
          <ul className="rounded-xl border border-line bg-ink-900 p-1">
            {suggestions.map((name) => (
              <li key={name}>
                <button type="button" disabled={busy} onClick={() => add(name)} className="flex min-h-11 w-full items-center rounded-lg px-3 text-left text-sm hover:bg-white/[0.06]">
                  <span className="truncate">{name}</span>
                </button>
              </li>
            ))}
          </ul>
        ))}
    </div>
  )
}

interface PreviewState {
  data: SmartPreview | undefined
  /** The data shown belongs to earlier rules. */
  stale: boolean
  error: string | null
  retry: () => void
}

/** Asks for the preview a moment after the last change; `null` rules (unfinished) ask nothing. */
function usePreview(rules: SmartRules | null, id: string | undefined): PreviewState {
  const key = rules ? JSON.stringify(rules) : null
  const [shown, setShown] = useState<{ key: string; data: SmartPreview } | null>(null)
  const [failed, setFailed] = useState<{ key: string; message: string } | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!key) return
    setFailed(null)
    const ctrl = new AbortController()
    const timer = setTimeout(() => {
      api.previewSmartPlaylist({ rules: JSON.parse(key) as SmartRules, ...(id ? { id } : {}) }, ctrl.signal).then(
        (data) => {
          if (!ctrl.signal.aborted) setShown({ key, data })
        },
        (err: unknown) => {
          if (!ctrl.signal.aborted && !isAbort(err)) setFailed({ key, message: describeError(err) })
        }
      )
    }, PREVIEW_DELAY_MS)
    return () => {
      clearTimeout(timer)
      ctrl.abort()
    }
  }, [key, id, attempt])

  return {
    data: shown?.data,
    stale: shown?.key !== key,
    error: failed && failed.key === key ? failed.message : null,
    retry: () => setAttempt((n) => n + 1)
  }
}

function Preview({ problem, state }: { problem: string | null; state: PreviewState }): ReactNode {
  const tr = useT()
  const { data, stale, error } = state
  let content: ReactNode
  if (problem) content = <p className="text-sm text-fg-muted">{problem}</p>
  else if (error) {
    content = (
      <div className="text-sm">
        <p className="text-[#ff9b9b]">{error}</p>
        <Button className="mt-2 !h-11" onClick={state.retry}>
          {tr('common.retry')}
        </Button>
      </div>
    )
  } else if (!data) content = <Spinner />
  else {
    content = (
      <div className={cx('transition-opacity', stale && 'opacity-40')} aria-busy={stale || undefined}>
        {data.matching === 0 ? (
          <p className="text-sm text-fg-muted">{tr('smart.noMatch')}</p>
        ) : (
          <>
            <p className="mb-2 text-sm font-semibold">
              {tr('smart.matching', { count: data.matching })} · {tr('smart.kept', { count: data.total })}
            </p>
            <ol className="space-y-1.5">
              {data.items.slice(0, PREVIEW_ROWS).map((t) => (
                <li key={t.id} className="flex items-center gap-2.5">
                  <Artwork images={t.artwork} size={40} className="h-10 w-10 shrink-0" rounded="rounded-md" />
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium">{t.title}</span>
                    <span className="block truncate text-xs text-fg-muted">{artistNames(t.artists)}</span>
                  </span>
                </li>
              ))}
            </ol>
          </>
        )}
      </div>
    )
  }
  return (
    <section aria-label={tr('smart.preview')} aria-live="polite" className="min-w-0 rounded-xl bg-white/[0.04] p-3 lg:sticky lg:top-0">
      <h3 className="mb-2 text-xs font-semibold tracking-wide text-fg-subtle uppercase">{tr('smart.preview')}</h3>
      {content}
    </section>
  )
}

/** "Smart playlist" dialog used by the Library: creates the playlist and opens it. */
export function CreateSmartPlaylistDialog({ onClose }: { onClose: () => void }): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  return (
    <SmartPlaylistDialog
      onClose={onClose}
      onSubmit={async (v) => {
        const created = await createPlaylist(api, v)
        useUi.getState().toast(tr('plui.created', { name: created.name || v.name }))
        if (created?.id) go({ name: 'playlist', id: created.id })
      }}
    />
  )
}

/** Library grid tile next to "New playlist". */
export function SmartPlaylistTile({ onClick }: { onClick: () => void }): ReactNode {
  const tr = useT()
  return (
    <button
      type="button"
      onClick={onClick}
      className="group w-full rounded-[var(--radius-card)] p-2.5 text-left transition-colors duration-200 hover:bg-white/[0.045] focus-visible:bg-white/[0.045]"
    >
      <span className="mb-3 flex aspect-square w-full items-center justify-center rounded-lg border-2 border-dashed border-line bg-white/[0.03] text-fg-muted transition-colors group-hover:border-accent/60 group-hover:text-accent">
        <Sparkles className="h-10 w-10" strokeWidth={1.6} aria-hidden />
      </span>
      <span className="block truncate text-[15px] font-semibold">{tr('smart.kind')}</span>
      <span className="mt-0.5 block truncate text-[13px] text-fg-muted">{tr('smart.tileHint')}</span>
    </button>
  )
}
