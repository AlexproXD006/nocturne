import type { PlaylistTrack } from '../api/types'
import { readJson, writeJson } from './storage'

/** How a playlist is shown. `custom` is its own order; the others never change what is stored. */
export type PlaylistSort = 'custom' | 'title' | 'added' | 'album'
export const PLAYLIST_SORTS: readonly PlaylistSort[] = ['custom', 'title', 'added', 'album']

const KEY = 'nocturne.playlist-sort.v1'
const MAX_REMEMBERED = 200

/** Positions of the original list in the order they are shown. */
export function sortedOrder(tracks: readonly PlaylistTrack[], sort: PlaylistSort, locale?: string): number[] {
  const order = tracks.map((_, i) => i)
  if (sort === 'custom') return order
  if (sort === 'added') {
    // Songs just added in the app have no date yet, and older servers send none: later in the list = newer.
    const at = (i: number): number => {
      const t = Date.parse(tracks[i]!.addedAt ?? '')
      return Number.isFinite(t) ? t : Infinity
    }
    return order.sort((a, b) => {
      const x = at(a)
      const y = at(b)
      return x === y ? b - a : y > x ? 1 : -1
    })
  }
  const { compare } = new Intl.Collator(locale, { sensitivity: 'base', numeric: true, ignorePunctuation: true })
  const byTitle = (a: number, b: number): number => compare(tracks[a]!.title, tracks[b]!.title) || a - b
  if (sort === 'title') return order.sort(byTitle)
  return order.sort((a, b) => {
    const x = tracks[a]!.album?.title ?? ''
    const y = tracks[b]!.album?.title ?? ''
    if (!x || !y) return x ? -1 : y ? 1 : a - b // songs without an album go last
    return compare(x, y) || a - b
  })
}

type Saved = Record<string, PlaylistSort>
const load = (): Saved => {
  const v = readJson<unknown>(KEY, {})
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Saved) : {}
}

/** Each playlist remembers its own choice on this device. */
export function savedSort(id: string): PlaylistSort {
  const v = load()[id]
  return v && PLAYLIST_SORTS.includes(v) ? v : 'custom'
}

export function saveSort(id: string, sort: PlaylistSort): void {
  const { [id]: _old, ...rest } = load()
  const kept = Object.entries(rest).slice(-MAX_REMEMBERED)
  writeJson(KEY, Object.fromEntries(sort === 'custom' ? kept : [...kept, [id, sort]]))
}
