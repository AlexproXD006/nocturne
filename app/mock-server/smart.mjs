// Smart playlists (capabilities.smartPlaylists): validating the rules and filling a list from them.
// The demo catalog has no dates of arrival, so rules on `added` let every song through.

import { HttpError } from './auth.mjs'
import { fold, rngFor, shuffled } from './util.mjs'

export const SMART_MAX_PLAYLISTS = 50
const DAY_MS = 86_400_000

const OPS = {
  genre: ['is', 'isNot'],
  artist: ['is', 'isNot'],
  title: ['contains', 'notContains'],
  album: ['contains', 'notContains'],
  year: ['between'],
  duration: ['between'],
  plays: ['between'],
  added: ['inLast', 'notInLast'],
  lastPlayed: ['inLast', 'notInLast'],
  liked: ['is'],
  explicit: ['is'],
  lyrics: ['is']
}
const SORTS = ['random', 'added', 'title', 'artist', 'year', 'plays', 'lastPlayed']

export function smartError(status, code, message) {
  return Object.assign(new HttpError(status, message), { code })
}
const bad = (message) => smartError(400, 'bad_rules', message)

function validValue(field, v) {
  if (field === 'genre' || field === 'artist') return Array.isArray(v) && v.length >= 1 && v.length <= 20 && v.every((x) => typeof x === 'string' && x)
  if (field === 'title' || field === 'album') return typeof v === 'string' && v.length >= 1 && v.length <= 100
  if (field === 'year' || field === 'duration' || field === 'plays') {
    return Array.isArray(v) && v.length === 2 && v.every((x) => x === null || (Number.isInteger(x) && x >= 0)) && v.some((x) => x !== null)
  }
  if (field === 'added' || field === 'lastPlayed') return Number.isInteger(v) && v >= 1 && v <= 3650
  if (field === 'lyrics') return v === 'synced' || v === 'any' || v === 'none'
  return typeof v === 'boolean'
}

/** The rules of a request, or 400 `bad_rules` saying which one is wrong. */
export function readRules(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad('"rules" must be an object.')
  const { match, rules, sort, order, limit } = v
  if (match !== 'all' && match !== 'any') throw bad('"match" must be all or any.')
  if (!Array.isArray(rules) || rules.length > 20) throw bad('"rules" takes 20 rules at most.')
  rules.forEach((r, i) => {
    if (!r || !Object.hasOwn(OPS, r.field) || !OPS[r.field].includes(r.op) || !validValue(r.field, r.value)) throw bad(`Rule ${i + 1} is not valid.`)
  })
  if (!SORTS.includes(sort)) throw bad('"sort" is not valid.')
  if (order !== 'asc' && order !== 'desc') throw bad('"order" must be asc or desc.')
  if (limit !== null && !(Number.isInteger(limit) && limit >= 1 && limit <= 1000)) throw bad('"limit" must be from 1 to 1000, or null.')
  return { match, rules, sort, order, limit }
}

/**
 * The songs a set of rules gives: {matching, ids}. `data`: the catalog, the account's likes and plays
 * (Map id → {count, at}), a function giving a song's genres, the current time and the seed of the random order.
 */
export function evaluate(rules, { catalog, liked, plays, genresOf, now, seed }) {
  const artistsOf = (t) => t.artistIds.map((id) => catalog.artistById.get(id).name)
  const albumOf = (t) => catalog.albumById.get(t.albumId)
  const between = (x, [min, max]) => x !== undefined && (min === null || x >= min) && (max === null || x <= max)
  const meets = (t, { field, op, value }) => {
    switch (field) {
      case 'genre':
        return genresOf(t).some((g) => value.includes(g)) === (op === 'is')
      case 'artist':
        return artistsOf(t).some((a) => value.includes(a)) === (op === 'is')
      case 'title':
        return fold(t.title).includes(fold(value)) === (op === 'contains')
      case 'album':
        return fold(albumOf(t).title).includes(fold(value)) === (op === 'contains')
      case 'year':
        return between(albumOf(t).year, value)
      case 'duration':
        return between(t.duration, value)
      case 'plays':
        return between(plays.get(t.id)?.count ?? 0, value)
      case 'lastPlayed': {
        const at = plays.get(t.id)?.at
        return (at !== undefined && now - at <= value * DAY_MS) === (op === 'inLast')
      }
      case 'liked':
        return liked.has(t.id) === value
      case 'explicit':
        return Boolean(t.explicit) === value
      case 'lyrics':
        if (value === 'synced') return t.lyricsMode === 'synced'
        return (t.lyricsMode !== 'none') === (value === 'any')
      default:
        return true
    }
  }
  const matched = catalog.tracks.filter((t) => rules.rules.length === 0 || (rules.match === 'all' ? rules.rules.every((r) => meets(t, r)) : rules.rules.some((r) => meets(t, r))))

  let list
  if (rules.sort === 'random') list = shuffled(rngFor(`${seed}:${Math.floor(now / DAY_MS)}`), matched)
  else {
    const position = new Map(catalog.tracks.map((t, i) => [t.id, i]))
    const by = {
      added: (a, b) => position.get(a.id) - position.get(b.id),
      title: (a, b) => a.title.localeCompare(b.title),
      artist: (a, b) => artistsOf(a)[0].localeCompare(artistsOf(b)[0]) || a.title.localeCompare(b.title),
      year: (a, b) => albumOf(a).year - albumOf(b).year,
      plays: (a, b) => (plays.get(a.id)?.count ?? 0) - (plays.get(b.id)?.count ?? 0),
      lastPlayed: (a, b) => (plays.get(a.id)?.at ?? 0) - (plays.get(b.id)?.at ?? 0)
    }[rules.sort]
    list = [...matched].sort((a, b) => (rules.order === 'asc' ? by(a, b) : by(b, a)))
  }
  const ids = list.map((t) => t.id)
  return { matching: ids.length, ids: rules.limit === null ? ids : ids.slice(0, rules.limit) }
}
