import type { AlbumSort } from '../api/types'
import { readJson, writeJson } from './storage'

export type AlbumFilter = 'all' | 'album' | 'single' | 'compilation'

export interface AlbumView {
  sort: AlbumSort
  filter: AlbumFilter
}

export const ALBUM_SORTS: readonly AlbumSort[] = ['added', 'title', 'artist', 'year']
export const ALBUM_FILTERS: readonly AlbumFilter[] = ['all', 'album', 'single', 'compilation']

/** What each filter asks the server for. */
export const FILTER_TYPES: Record<AlbumFilter, string | undefined> = {
  all: undefined,
  album: 'album',
  single: 'ep,single',
  compilation: 'compilation'
}

const KEY = 'nocturne.library-albums.v1'

/** The choice of this device. */
export function savedAlbumView(): AlbumView {
  const v = readJson<Partial<AlbumView> | null>(KEY, null)
  return {
    sort: v && ALBUM_SORTS.includes(v.sort!) ? v.sort! : 'added',
    filter: v && ALBUM_FILTERS.includes(v.filter!) ? v.filter! : 'all'
  }
}

export function saveAlbumView(view: AlbumView): void {
  writeJson(KEY, view)
}
