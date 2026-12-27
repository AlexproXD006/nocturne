import type { Track } from '../api/types'

/** Links with less than this left are renewed, so they don't run out while the app stays open. */
const MARGIN_S = 24 * 3600
/** After a failed attempt, or for songs the server no longer has, wait before asking again. */
const RETRY_MS = 10 * 60_000
const BATCH = 500

/** Seconds since 1970 when a signed media link stops working, or null when it doesn't say. */
export function linkExpiry(url: string): number | null {
  const exp = Number(/[?&]exp=(\d+)/.exec(url)?.[1])
  return Number.isFinite(exp) && exp > 0 ? exp : null
}

/** Ids of the library songs whose cover link has run out or is about to. */
export function staleTrackIds(tracks: readonly Track[], nowMs: number): string[] {
  const limit = nowMs / 1000 + MARGIN_S
  const ids = new Set<string>()
  for (const track of tracks) {
    if (track.id.startsWith('yt:')) continue
    const exp = track.artwork?.[0] ? linkExpiry(track.artwork[0].url) : null
    if (exp !== null && exp < limit) ids.add(track.id)
  }
  return [...ids]
}

export interface QueueRefresherDeps {
  tracks(): readonly Track[]
  lookup(ids: string[]): Promise<Track[]>
  apply(fresh: Track[]): void
  now?(): number
}

export function createQueueRefresher(deps: QueueRefresherDeps): { run(): Promise<void> } {
  const now = deps.now ?? Date.now
  let running = false
  let lastTry = -Infinity
  return {
    async run() {
      if (running || now() - lastTry < RETRY_MS) return
      const ids = staleTrackIds(deps.tracks(), now())
      if (ids.length === 0) return
      running = true
      lastTry = now()
      try {
        for (let i = 0; i < ids.length; i += BATCH) deps.apply(await deps.lookup(ids.slice(i, i + BATCH)))
      } catch {
        /* best effort: tried again later */
      } finally {
        running = false
      }
    }
  }
}
