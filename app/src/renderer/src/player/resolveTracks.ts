import { ApiError } from '../api/errors'
import type { AlbumDetail, ArtistDetail, ConnectContext, Page, PlaylistDetail, Track } from '../api/types'

/** API calls used to turn track ids back into Track objects (Connect receivers). */
export interface TrackSource {
  track(id: string): Promise<Track>
  /** Many songs at once (capabilities.trackLookup). */
  lookupTracks?(ids: string[]): Promise<{ items: Track[] }>
  album(id: string): Promise<AlbumDetail>
  playlist(id: string): Promise<PlaylistDetail>
  artist(id: string): Promise<ArtistDetail>
  libraryTracks(offset: number, limit: number): Promise<Page<Track>>
  librarySongs(offset: number, limit: number, signal?: AbortSignal, genre?: string): Promise<Page<Track>>
  artistTracks(id: string, offset: number, limit: number): Promise<Page<Track>>
}

export interface ResolveOptions {
  context?: ConnectContext | null
  /** Tracks already in memory (e.g. the current queue), checked first. */
  known?: readonly Track[]
  /** Parallel single-track lookups. */
  concurrency?: number
  /** Most single-track lookups (anything beyond is dropped). */
  maxLookups?: number
  /** Most pages (200 tracks each) scanned for a paged context. */
  maxPages?: number
  /** capabilities.catalog: the server has every song of an artist and of a genre. */
  catalog?: boolean
  /** capabilities.trackLookup */
  lookup?: boolean
}

const PAGE = 200
const LOOKUP_BATCH = 500
/** Waits before asking again when the network fails: a song asked for from another device must not get lost in a cut. */
const RETRY_MS = [1000, 3000, 8000, 15_000]

async function patiently<T>(ask: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await ask()
    } catch (e) {
      if (!(e instanceof ApiError && e.code === 'network') || i >= RETRY_MS.length) throw e
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS[i]))
    }
  }
}

/**
 * Resolves `ids` to tracks, aligned with the input (null where a track could not be found).
 * Cheapest sources first: known tracks, then the context's collection (one request for an
 * album / playlist, paged for the library, an artist or a genre), then individual lookups.
 */
export async function resolveTracks(ids: readonly string[], api: TrackSource, opts: ResolveOptions = {}): Promise<(Track | null)[]> {
  const found = new Map<string, Track>()
  for (const t of opts.known ?? []) found.set(t.id, t)
  const missing = (): string[] => [...new Set(ids)].filter((id) => !found.has(id))
  const add = (list: readonly Track[]): void => {
    for (const t of list) if (!found.has(t.id)) found.set(t.id, t)
  }

  const scan = async (fetchPage: (offset: number) => Promise<Page<Track>>): Promise<void> => {
    const maxPages = opts.maxPages ?? 50
    for (let i = 0, offset = 0; i < maxPages && missing().length > 0; i++, offset += PAGE) {
      const page = await fetchPage(offset)
      add(page.items)
      if (page.items.length === 0 || offset + page.items.length >= page.total) break
    }
  }

  const ctx = opts.context
  if (missing().length > 0 && ctx?.id) {
    try {
      if (ctx.type === 'album') add((await api.album(ctx.id)).tracks)
      else if (ctx.type === 'playlist') add((await api.playlist(ctx.id)).tracks)
      else if (ctx.type === 'artist') {
        const id = ctx.id
        if (opts.catalog) await scan((offset) => api.artistTracks(id, offset, PAGE))
        else add((await api.artist(id)).topTracks)
      } else if (ctx.type === 'library') {
        if (ctx.id === 'liked') await scan((offset) => api.libraryTracks(offset, PAGE))
        else if (ctx.id === 'all') await scan((offset) => api.librarySongs(offset, PAGE))
        else if (opts.catalog && ctx.id.startsWith('genre:')) {
          const genre = ctx.id.slice('genre:'.length)
          await scan((offset) => api.librarySongs(offset, PAGE, undefined, genre))
        }
      }
    } catch {
      /* fall back to single lookups */
    }
  }

  if (opts.lookup && api.lookupTracks) {
    // Streamed songs are not in the library.
    const ids = missing().filter((id) => !id.startsWith('yt:'))
    try {
      for (let i = 0; i < ids.length; i += LOOKUP_BATCH) {
        const batch = ids.slice(i, i + LOOKUP_BATCH)
        add((await patiently(() => api.lookupTracks!(batch))).items)
      }
    } catch {
      /* fall back to single lookups */
    }
  }

  const rest = missing().slice(0, opts.maxLookups ?? 300)
  const concurrency = Math.max(1, opts.concurrency ?? 6)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < rest.length) {
      const id = rest[next++]!
      try {
        found.set(id, await patiently(() => api.track(id)))
      } catch {
        /* unknown or deleted track: skipped */
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, rest.length) }, worker))
  return ids.map((id) => found.get(id) ?? null)
}

/** Drops unresolved entries and maps `startIndex` onto the compacted list. */
export function compactResolved(resolved: readonly (Track | null)[], startIndex: number): { tracks: Track[]; startIndex: number } {
  const tracks: Track[] = []
  let start = -1
  resolved.forEach((t, i) => {
    if (!t) return
    if (i >= startIndex && start < 0) start = tracks.length
    tracks.push(t)
  })
  if (start < 0) start = Math.max(0, tracks.length - 1)
  return { tracks, startIndex: start }
}
