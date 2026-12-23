import type { Track } from '../api/types'

/**
 * Offline search ranking: words in any order, without accents and with typos.
 * Same scoring as the server (nocturne_api/search_index.py); both are held
 * together by tests/data/search_cases.json.
 */

const TITLE = 0
const ARTIST = 1
const ALBUM = 2
const WEIGHTS = [1, 0.9, 0.5] as const
const EQUAL = 1
const PREFIX = 0.85
const TYPO = 0.65
const CONTAINS = 0.55
const MAX_WORDS = 16
const VARIANT_MARKERS = ['remix', 'live', 'en vivo', 'cover', 'karaoke', 'sped up', 'slowed']
const SYMBOL_LETTERS: Record<string, string> = { $: 's', '€': 'e', '@': 'a' }

/** Comparable form: no accents, case or punctuation. */
export function fold(text: string): string {
  return text
    .replace(/['’‘´`]/g, '')
    .replace(/[$€@]/g, (c) => SYMBOL_LETTERS[c]!)
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .replace(/ς/g, 'σ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

const maxTypos = (word: string): number => (word.length >= 8 ? 2 : word.length >= 4 ? 1 : 0)

/**
 * OSA distance (a swap of two letters counts once) from `q` to `word`, and, with `prefix`,
 * to the closest beginning of `word`. Anything over `max` comes back as `max + 1`.
 */
export function osaDistance(q: string, word: string, max: number, prefix = false): number {
  const n = q.length
  const over = max + 1
  if (n - word.length > max || (!prefix && word.length - n > max)) return over
  const m = Math.min(word.length, n + max)
  let before: number[] = []
  let prev = Array.from({ length: m + 1 }, (_, j) => j)
  for (let i = 1; i <= n; i++) {
    const row = [i]
    let lowest = i
    for (let j = 1; j <= m; j++) {
      let d = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (q[i - 1] === word[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && q[i - 1] === word[j - 2] && q[i - 2] === word[j - 1]) d = Math.min(d, before[j - 2]! + 1)
      row.push(d)
      if (d < lowest) lowest = d
    }
    if (lowest > max) return over
    before = prev
    prev = row
  }
  let best = m === word.length ? prev[m]! : over
  if (prefix) for (let j = Math.max(0, n - max); j <= m; j++) best = Math.min(best, prev[j]!)
  return Math.min(best, over)
}

interface Doc {
  track: Track
  title: string
  squashed: string
  fields: { field: number; words: string[] }[]
}

interface Index {
  docs: Doc[]
  /** word -> where it appears */
  words: Map<string, { doc: number; field: number }[]>
}

const split = (text: string): string[] => text.split(' ').filter(Boolean)

/** Names with loose letters as people type them: "C.R.O" is also "cro", "3 Am" "3am", "J. Cole" "jcole". */
function joinLoose(words: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < words.length; ) {
    let end = i
    while (words[end]?.length === 1) end++
    if (end - i > 1) out.push(words.slice(i, end).join(''))
    else if (end > i) {
      if (i > 0) out.push(words[i - 1]! + words[i]!)
      if (end < words.length) out.push(words[i]! + words[end]!)
    }
    i = Math.max(end, i + 1)
  }
  return out
}

const indexes = new WeakMap<readonly Track[], Index>()

function indexOf(tracks: readonly Track[]): Index {
  const cached = indexes.get(tracks)
  if (cached) return cached
  const index: Index = { docs: [], words: new Map() }
  for (const track of tracks) {
    const title = fold(track.title)
    const fields = [
      { field: TITLE, words: split(title) },
      ...track.artists.map((a) => ({ field: ARTIST, words: split(fold(a.name)) })),
      { field: ALBUM, words: split(fold(track.album?.title ?? '')) }
    ]
    const doc = index.docs.length
    for (const { field, words } of fields) {
      for (const word of [...words, ...joinLoose(words)]) {
        const at = index.words.get(word)
        if (at) at.push({ doc, field })
        else index.words.set(word, [{ doc, field }])
      }
    }
    index.docs.push({ track, title, squashed: title.replace(/ /g, ''), fields })
  }
  indexes.set(tracks, index)
  return index
}

/** Quality of `q` against one word, 0 when it does not match. */
function quality(q: string, word: string, alone: boolean): number {
  if (word === q) return EQUAL
  if ((q.length >= 2 || alone) && word.startsWith(q)) return PREFIX
  const typos = maxTypos(q)
  // A typo at the beginning of a longer word counts too, for whoever is still typing.
  if (typos && osaDistance(q, word, typos, true) <= typos) return TYPO
  return q.length >= 3 && word.includes(q) ? CONTAINS : 0
}

interface Hit {
  doc: Doc
  score: number
  plays: number
}

function rank(index: Index, folded: string, plays: Readonly<Record<string, number>>, allowMiss: boolean): Hit[] {
  const words = split(folded).slice(0, MAX_WORDS)
  if (words.length === 0 || (allowMiss && words.length < 3)) return []
  const matches = words.map((q) => {
    const found = new Map<string, number>()
    for (const word of index.words.keys()) {
      const value = quality(q, word, words.length === 1)
      if (value) found.set(word, value)
    }
    return found
  })
  // doc -> query word -> best quality * field weight
  const scores = new Map<number, number[]>()
  const note = (doc: number, n: number, value: number): void => {
    let best = scores.get(doc)
    if (!best) scores.set(doc, (best = []))
    if (value > (best[n] ?? 0)) best[n] = value
  }
  matches.forEach((found, n) => {
    for (const [word, value] of found) for (const at of index.words.get(word)!) note(at.doc, n, value * WEIGHTS[at.field]!)
  })
  // "titimepregunto": the query against titles without their spaces.
  const squashed = words.length === 1 && words[0]!.length >= 5
  if (squashed) {
    index.docs.forEach((doc, i) => {
      const value = quality(words[0]!, doc.squashed, false)
      if (value) note(i, 0, value * WEIGHTS[TITLE])
    })
  }

  const need = allowMiss ? words.length - 1 : words.length
  const asked = ` ${folded} `
  const inOrder = (doc: Doc): boolean =>
    doc.fields.some(({ words: tokens }) => tokens.some((_, start) => matches.every((found, n) => found.has(tokens[start + n] ?? ''))))
  const hits: Hit[] = []
  for (const [i, perWord] of scores) {
    let matched = 0
    let sum = 0
    perWord.forEach((v) => {
      matched++
      sum += v
    })
    if (matched < need) continue
    const doc = index.docs[i]!
    let score = sum / words.length
    if (allowMiss) score *= 0.6
    if (folded === doc.title || folded === doc.squashed) score += 0.6
    else if ((squashed ? doc.squashed : doc.title).startsWith(folded)) score += 0.3
    if (words.length > 1 && inOrder(doc)) score += 0.15
    const count = plays[doc.track.id] ?? 0
    score += Math.min(0.2, (0.2 * Math.log2(1 + count)) / 10)
    const padded = ` ${doc.title} `
    if (VARIANT_MARKERS.some((m) => padded.includes(` ${m} `) && !asked.includes(` ${m} `))) score -= 0.1
    hits.push({ doc, score, plays: count })
  }
  const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
  return hits.sort((a, b) => b.score - a.score || b.plays - a.plays || byText(a.doc.title, b.doc.title) || byText(a.doc.track.id, b.doc.track.id))
}

/**
 * Tracks matching `query`, best first. The index is kept for as long as the same
 * `tracks` array is passed.
 */
export function searchTracks(tracks: readonly Track[], query: string, opts: { plays?: Readonly<Record<string, number>>; limit?: number } = {}): Track[] {
  const index = indexOf(tracks)
  const folded = fold(query)
  let hits = rank(index, folded, opts.plays ?? {}, false)
  if (hits.length === 0) hits = rank(index, folded, opts.plays ?? {}, true)
  return hits.slice(0, opts.limit ?? 50).map((h) => h.doc.track)
}
