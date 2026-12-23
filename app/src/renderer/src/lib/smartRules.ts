import type { SmartRule, SmartRules, SmartSort } from '../api/types'
import { getLocale, type MessageKey, type TFn } from '../i18n'
import { formatNumber } from '../i18n/format'
import { genreLabel } from './genres'

export type SmartField = SmartRule['field']
export type SmartOp = SmartRule['op']
type LyricsKind = Extract<SmartRule, { field: 'lyrics' }>['value']

export const SMART_FIELDS: readonly SmartField[] = ['genre', 'artist', 'title', 'album', 'year', 'added', 'plays', 'lastPlayed', 'liked', 'duration', 'explicit', 'lyrics']
export const SMART_SORTS: readonly SmartSort[] = ['random', 'added', 'title', 'artist', 'year', 'plays', 'lastPlayed']
export const SMART_LIMITS: readonly number[] = [25, 50, 100, 200, 500]
export const SMART_DAYS: readonly number[] = [7, 30, 90, 180, 365]
export const SMART_MAX_RULES = 20
export const SMART_MAX_VALUES = 20
export const SMART_MAX_TEXT = 100
export const SMART_MAX_DAYS = 3650

/** The first one is what a rule starts with. */
export function opsOf(field: SmartField): readonly SmartOp[] {
  switch (field) {
    case 'genre':
    case 'artist':
      return ['is', 'isNot']
    case 'title':
    case 'album':
      return ['contains', 'notContains']
    case 'year':
    case 'duration':
    case 'plays':
      return ['between']
    case 'added':
    case 'lastPlayed':
      return ['inLast', 'notInLast']
    default:
      return ['is']
  }
}

// ---- Editor drafts ------------------------------------------------------------

/** A rule while it is being edited: what is typed, which may not be a rule yet. */
export interface DraftRule {
  field: SmartField
  op: SmartOp
  /** Genres or artists. */
  list: string[]
  text: string
  /** Ranges as typed; durations in minutes. */
  min: string
  max: string
  days: string
  /** Days typed by hand instead of picked from the list. */
  customDays: boolean
  flag: boolean
  lyrics: LyricsKind
}

export function newDraft(field: SmartField): DraftRule {
  return { field, op: opsOf(field)[0]!, list: [], text: '', min: '', max: '', days: String(SMART_DAYS[0]), customDays: false, flag: true, lyrics: 'synced' }
}

export function toDraft(rule: SmartRule): DraftRule {
  const d: DraftRule = { ...newDraft(rule.field), op: rule.op }
  switch (rule.field) {
    case 'genre':
    case 'artist':
      return { ...d, list: [...rule.value] }
    case 'title':
    case 'album':
      return { ...d, text: rule.value }
    case 'year':
    case 'duration':
    case 'plays': {
      const show = (v: number | null): string => (v === null ? '' : String(rule.field === 'duration' ? Math.round((v / 60) * 100) / 100 : v))
      return { ...d, min: show(rule.value[0]), max: show(rule.value[1]) }
    }
    case 'added':
    case 'lastPlayed':
      return { ...d, days: String(rule.value), customDays: !SMART_DAYS.includes(rule.value) }
    case 'liked':
    case 'explicit':
      return { ...d, flag: rule.value }
    case 'lyrics':
      return { ...d, lyrics: rule.value }
  }
}

export type DraftResult = { rule: SmartRule } | { problem: MessageKey }

/** The rule a draft stands for, or what is still missing. */
export function fromDraft(d: DraftRule): DraftResult {
  switch (d.field) {
    case 'genre':
    case 'artist':
      if (d.list.length === 0) return { problem: d.field === 'genre' ? 'smart.need.genre' : 'smart.need.artist' }
      return { rule: { field: d.field, op: d.op as 'is' | 'isNot', value: d.list } }
    case 'title':
    case 'album': {
      const value = d.text.trim()
      if (!value) return { problem: 'smart.need.text' }
      return { rule: { field: d.field, op: d.op as 'contains' | 'notContains', value } }
    }
    case 'year':
    case 'duration':
    case 'plays': {
      const read = (s: string): number | null => (s.trim() === '' ? null : d.field === 'duration' ? Math.round(Number(s) * 60) : Number(s))
      const min = read(d.min)
      const max = read(d.max)
      if (min === null && max === null) return { problem: 'smart.need.range' }
      if ([min, max].some((v) => v !== null && (!Number.isInteger(v) || v < 0))) return { problem: 'smart.need.whole' }
      if (min !== null && max !== null && min > max) return { problem: 'smart.need.rangeOrder' }
      return { rule: { field: d.field, op: 'between', value: [min, max] } }
    }
    case 'added':
    case 'lastPlayed': {
      const value = Number(d.days)
      if (!Number.isInteger(value) || value < 1 || value > SMART_MAX_DAYS) return { problem: 'smart.need.days' }
      return { rule: { field: d.field, op: d.op as 'inLast' | 'notInLast', value } }
    }
    case 'liked':
    case 'explicit':
      return { rule: { field: d.field, op: 'is', value: d.flag } }
    case 'lyrics':
      return { rule: { field: 'lyrics', op: 'is', value: d.lyrics } }
  }
}

/** Titles and artists read best from A to Z; everything else from the top. */
export function defaultOrder(sort: SmartSort): SmartRules['order'] {
  return sort === 'title' || sort === 'artist' ? 'asc' : 'desc'
}

// ---- Templates ----------------------------------------------------------------

export type TemplateId = 'never' | 'stale' | 'forgotten' | 'genre' | 'recent' | 'top' | 'y2000' | 'sing' | 'blank'
export const TEMPLATE_IDS: readonly TemplateId[] = ['never', 'stale', 'forgotten', 'genre', 'recent', 'top', 'y2000', 'sing', 'blank']

const unplayed: SmartRule = { field: 'lastPlayed', op: 'notInLast', value: 90 }

/** A fresh copy of a template's rules. `genre`: the one with most songs, empty when unknown. */
export function templateRules(id: TemplateId, genre: string | undefined): SmartRules {
  const make = (rules: SmartRule[], sort: SmartSort, limit: number): SmartRules => ({ match: 'all', rules, sort, order: 'desc', limit })
  switch (id) {
    case 'never':
      return make([{ field: 'plays', op: 'between', value: [null, 0] }], 'random', 50)
    case 'stale':
      return make([{ field: 'plays', op: 'between', value: [3, null] }, unplayed], 'plays', 50)
    case 'forgotten':
      return make([{ field: 'liked', op: 'is', value: true }, unplayed], 'random', 50)
    case 'genre':
      return make([{ field: 'genre', op: 'is', value: genre ? [genre] : [] }, unplayed], 'random', 50)
    case 'recent':
      return make([{ field: 'added', op: 'inLast', value: 30 }], 'added', 100)
    case 'top':
      return make([{ field: 'plays', op: 'between', value: [5, null] }], 'plays', 100)
    case 'y2000':
      return make([{ field: 'year', op: 'between', value: [2000, 2009] }], 'random', 100)
    case 'sing':
      return make([{ field: 'lyrics', op: 'is', value: 'synced' }, { field: 'plays', op: 'between', value: [1, null] }], 'random', 50)
    case 'blank':
      return make([], 'random', 50)
  }
}

// ---- Rules in words -----------------------------------------------------------

const oneOf = (items: string[]): string => new Intl.ListFormat(getLocale(), { style: 'long', type: 'disjunction' }).format(items)

/** 90 → "3 months": whole years and months when the days add up to them. */
function span(days: number, tr: TFn): string {
  if (days % 365 === 0) return tr('smart.span.years', { count: days / 365 })
  if (days % 30 === 0) return tr('smart.span.months', { count: days / 30 })
  return tr('smart.span.days', { count: days })
}

function describeRule(r: SmartRule, tr: TFn): string {
  switch (r.field) {
    case 'genre': {
      const list = oneOf(r.value.map((g) => genreLabel(g, tr)))
      return r.op === 'is' ? list : tr('smart.say.genreNot', { list })
    }
    case 'artist':
      return tr(r.op === 'is' ? 'smart.say.artist' : 'smart.say.artistNot', { list: oneOf(r.value) })
    case 'title':
      return tr(r.op === 'contains' ? 'smart.say.title' : 'smart.say.titleNot', { text: r.value })
    case 'album':
      return tr(r.op === 'contains' ? 'smart.say.album' : 'smart.say.albumNot', { text: r.value })
    case 'year': {
      const [a, b] = r.value
      // As text: a year takes no thousands separator.
      const from = String(a)
      const to = String(b)
      if (a === null) return tr('smart.say.yearTo', { to })
      if (b === null) return tr('smart.say.yearFrom', { from })
      return a === b ? tr('smart.say.yearOnly', { from }) : tr('smart.say.yearRange', { from, to })
    }
    case 'duration': {
      const [a, b] = r.value
      const min = (v: number | null): string => formatNumber((v ?? 0) / 60, { maximumFractionDigits: 2 })
      const from = min(a)
      const to = min(b)
      if (a === null) return tr('smart.say.durationTo', { to })
      if (b === null) return tr('smart.say.durationFrom', { from })
      return a === b ? tr('smart.say.durationOnly', { from }) : tr('smart.say.durationRange', { from, to })
    }
    case 'plays': {
      const [a, b] = r.value
      if (b === 0) return tr('smart.say.neverPlayed')
      if (a === null) return tr('smart.say.playsTo', { count: b ?? 0 })
      if (b === null) return tr('smart.say.playsFrom', { count: a })
      return a === b ? tr('smart.say.playsOnly', { count: a }) : tr('smart.say.playsRange', { from: a, to: b })
    }
    case 'added':
      return tr(r.op === 'inLast' ? 'smart.say.addedIn' : 'smart.say.addedOut', { span: span(r.value, tr) })
    case 'lastPlayed':
      return tr(r.op === 'inLast' ? 'smart.say.playedIn' : 'smart.say.playedOut', { span: span(r.value, tr) })
    case 'liked':
      return tr(r.value ? 'smart.say.liked' : 'smart.say.notLiked')
    case 'explicit':
      return tr(r.value ? 'smart.say.explicit' : 'smart.say.notExplicit')
    case 'lyrics':
      return tr(`smart.say.lyrics.${r.value}`)
  }
}

export const sortPhraseKey = (sort: Exclude<SmartSort, 'random'>, order: SmartRules['order']): MessageKey => `smart.order.${sort}.${order}`

function describeSelection({ sort, order, limit }: SmartRules, tr: TFn): string {
  if (sort === 'random') return limit === null ? tr('smart.say.randomAll') : tr('smart.say.random', { count: limit })
  const phrase = tr(sortPhraseKey(sort, order))
  return limit === null ? phrase : tr('smart.say.limited', { limit, order: phrase })
}

export const capitalized = (s: string): string => s.charAt(0).toLocaleUpperCase(getLocale()) + s.slice(1)

/** The whole set of rules as one short line: "Pop or Rock · not played for 3 months · 50 at random, …". */
export function describeRules(rules: SmartRules, tr: TFn): string {
  const parts = rules.rules.map((r) => describeRule(r, tr))
  const matched = parts.length === 0 ? tr('smart.say.everything') : parts.join(rules.match === 'any' ? ` ${tr('smart.say.or')} ` : ' · ')
  return capitalized(`${matched} · ${describeSelection(rules, tr)}`)
}
