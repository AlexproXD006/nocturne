import { describe, expect, it } from 'vitest'
import type { SmartRule, SmartRules } from '@/api/types'
import { setLanguagePref, t } from '@/i18n'
import { TEMPLATE_IDS, describeRules, fromDraft, newDraft, templateRules, toDraft } from '@/lib/smartRules'

const rules = (list: SmartRule[], over: Partial<SmartRules> = {}): SmartRules => ({ match: 'all', rules: list, sort: 'random', order: 'desc', limit: 50, ...over })
/** Only the part of the sentence about the rules. */
const said = (r: SmartRule, lang: 'en' | 'es'): string => {
  setLanguagePref(lang)
  return describeRules(rules([r], { sort: 'title', order: 'asc', limit: null }), t).split(' · ')[0]!
}

const CASES: [SmartRule, string, string][] = [
  [{ field: 'genre', op: 'is', value: ['Pop', 'Rock'] }, 'Pop or Rock', 'Pop o Rock'],
  [{ field: 'genre', op: 'isNot', value: ['Electro'] }, 'No Electronic', 'Nada de Electrónica'],
  [{ field: 'artist', op: 'is', value: ['Ana Vela', 'Los Faros'] }, 'By Ana Vela or Los Faros', 'De Ana Vela o Los Faros'],
  [{ field: 'artist', op: 'isNot', value: ['Ana Vela'] }, 'Not by Ana Vela', 'Sin Ana Vela'],
  [{ field: 'title', op: 'contains', value: 'sol' }, 'Title with “sol”', 'Título con «sol»'],
  [{ field: 'title', op: 'notContains', value: 'sol' }, 'Title without “sol”', 'Título sin «sol»'],
  [{ field: 'album', op: 'contains', value: 'mar' }, 'Album with “mar”', 'Álbum con «mar»'],
  [{ field: 'album', op: 'notContains', value: 'mar' }, 'Album without “mar”', 'Álbum sin «mar»'],
  [{ field: 'year', op: 'between', value: [2000, 2009] }, 'From 2000 to 2009', 'De 2000 a 2009'],
  [{ field: 'year', op: 'between', value: [2000, null] }, 'From 2000 on', 'Desde 2000'],
  [{ field: 'year', op: 'between', value: [null, 1999] }, 'Up to 1999', 'Hasta 1999'],
  [{ field: 'year', op: 'between', value: [1999, 1999] }, 'From 1999', 'De 1999'],
  [{ field: 'duration', op: 'between', value: [120, 300] }, '2 to 5 min long', 'De 2 a 5 min'],
  [{ field: 'duration', op: 'between', value: [90, null] }, '1.5 min or longer', 'De 1,5 min o más'],
  [{ field: 'duration', op: 'between', value: [null, 60] }, 'Up to 1 min long', 'De hasta 1 min'],
  [{ field: 'duration', op: 'between', value: [60, 60] }, '1 min long', 'De 1 min'],
  [{ field: 'plays', op: 'between', value: [null, 0] }, 'Never played', 'Nunca escuchadas'],
  [{ field: 'plays', op: 'between', value: [1, null] }, 'Played 1 time or more', 'Escuchadas 1 vez o más'],
  [{ field: 'plays', op: 'between', value: [3, null] }, 'Played 3 times or more', 'Escuchadas 3 veces o más'],
  [{ field: 'plays', op: 'between', value: [null, 1] }, 'Played 1 time at most', 'Escuchadas como mucho 1 vez'],
  [{ field: 'plays', op: 'between', value: [2, 2] }, 'Played 2 times', 'Escuchadas 2 veces'],
  [{ field: 'plays', op: 'between', value: [2, 5] }, 'Played 2 to 5 times', 'Escuchadas de 2 a 5 veces'],
  [{ field: 'added', op: 'inLast', value: 30 }, 'Added less than 1 month ago', 'Añadidas hace menos de 1 mes'],
  [{ field: 'added', op: 'notInLast', value: 730 }, 'Added more than 2 years ago', 'Añadidas hace más de 2 años'],
  [{ field: 'lastPlayed', op: 'inLast', value: 1 }, 'Played less than 1 day ago', 'Escuchadas hace menos de 1 día'],
  [{ field: 'lastPlayed', op: 'notInLast', value: 90 }, 'Not played for 3 months', 'Sin sonar desde hace 3 meses'],
  [{ field: 'lastPlayed', op: 'notInLast', value: 365 }, 'Not played for 1 year', 'Sin sonar desde hace 1 año'],
  [{ field: 'lastPlayed', op: 'notInLast', value: 7 }, 'Not played for 7 days', 'Sin sonar desde hace 7 días'],
  [{ field: 'liked', op: 'is', value: true }, 'Liked', 'Con me gusta'],
  [{ field: 'liked', op: 'is', value: false }, 'Not liked', 'Sin me gusta'],
  [{ field: 'explicit', op: 'is', value: true }, 'Explicit', 'Explícitas'],
  [{ field: 'explicit', op: 'is', value: false }, 'Not explicit', 'No explícitas'],
  [{ field: 'lyrics', op: 'is', value: 'synced' }, 'With synced lyrics', 'Con letra sincronizada'],
  [{ field: 'lyrics', op: 'is', value: 'any' }, 'With lyrics', 'Con letra'],
  [{ field: 'lyrics', op: 'is', value: 'none' }, 'Without lyrics', 'Sin letra']
]

describe('smart rules in words', () => {
  it.each(CASES)('%j', (rule, en, es) => {
    expect(said(rule, 'en')).toBe(en)
    expect(said(rule, 'es')).toBe(es)
  })

  it('writes the whole line with the order and the limit', () => {
    setLanguagePref('es')
    const list: SmartRule[] = [{ field: 'genre', op: 'is', value: ['Pop', 'Rock'] }, { field: 'lastPlayed', op: 'notInLast', value: 90 }]
    expect(describeRules(rules(list), t)).toBe('Pop o Rock · sin sonar desde hace 3 meses · 50 al azar, distintas cada día')
    expect(describeRules(rules(list, { match: 'any', limit: null }), t)).toBe('Pop o Rock o sin sonar desde hace 3 meses · al azar, en otro orden cada día')
    expect(describeRules(rules([], { limit: 1 }), t)).toBe('Toda la biblioteca · 1 al azar, distinta cada día')
    expect(describeRules(rules([], { sort: 'plays', limit: 100 }), t)).toBe('Toda la biblioteca · máximo 100, más escuchadas primero')
    setLanguagePref('en')
    expect(describeRules(rules([], { sort: 'title', order: 'asc', limit: null }), t)).toBe('Whole library · by title, A to Z')
    expect(describeRules(rules([]), t)).toBe('Whole library · 50 at random, different every day')
  })
})

describe('templates', () => {
  const unplayed: SmartRule = { field: 'lastPlayed', op: 'notInLast', value: 90 }

  it('are exactly the nine of the plan', () => {
    const all = Object.fromEntries(TEMPLATE_IDS.map((id) => [id, templateRules(id, 'Pop')]))
    expect(all).toEqual({
      never: rules([{ field: 'plays', op: 'between', value: [null, 0] }]),
      stale: rules([{ field: 'plays', op: 'between', value: [3, null] }, unplayed], { sort: 'plays' }),
      forgotten: rules([{ field: 'liked', op: 'is', value: true }, unplayed]),
      genre: rules([{ field: 'genre', op: 'is', value: ['Pop'] }, unplayed]),
      recent: rules([{ field: 'added', op: 'inLast', value: 30 }], { sort: 'added', limit: 100 }),
      top: rules([{ field: 'plays', op: 'between', value: [5, null] }], { sort: 'plays', limit: 100 }),
      y2000: rules([{ field: 'year', op: 'between', value: [2000, 2009] }], { limit: 100 }),
      sing: rules([{ field: 'lyrics', op: 'is', value: 'synced' }, { field: 'plays', op: 'between', value: [1, null] }]),
      blank: rules([])
    })
  })

  it('leave the genre to be picked when the library has none', () => {
    expect(templateRules('genre', undefined).rules[0]).toEqual({ field: 'genre', op: 'is', value: [] })
  })
})

describe('drafts', () => {
  it('give back the rule they came from', () => {
    for (const [rule] of CASES) expect(fromDraft(toDraft(rule))).toEqual({ rule })
  })

  it('show durations in minutes and days outside the list by hand', () => {
    expect(toDraft({ field: 'duration', op: 'between', value: [90, null] })).toMatchObject({ min: '1.5', max: '' })
    expect(toDraft({ field: 'added', op: 'inLast', value: 45 })).toMatchObject({ days: '45', customDays: true })
  })

  it('say what is missing', () => {
    expect(fromDraft(newDraft('genre'))).toEqual({ problem: 'smart.need.genre' })
    expect(fromDraft(newDraft('artist'))).toEqual({ problem: 'smart.need.artist' })
    expect(fromDraft({ ...newDraft('title'), text: '   ' })).toEqual({ problem: 'smart.need.text' })
    expect(fromDraft(newDraft('year'))).toEqual({ problem: 'smart.need.range' })
    expect(fromDraft({ ...newDraft('plays'), min: '1.5' })).toEqual({ problem: 'smart.need.whole' })
    expect(fromDraft({ ...newDraft('year'), min: '-1' })).toEqual({ problem: 'smart.need.whole' })
    expect(fromDraft({ ...newDraft('year'), min: '2010', max: '2000' })).toEqual({ problem: 'smart.need.rangeOrder' })
    for (const days of ['', '0', '3651', '2.5']) expect(fromDraft({ ...newDraft('added'), days })).toEqual({ problem: 'smart.need.days' })
  })
})
