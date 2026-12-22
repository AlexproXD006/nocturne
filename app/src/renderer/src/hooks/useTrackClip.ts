import { useEffect, useState } from 'react'
import type { Track } from '../api/types'
import { ApiError } from '../api/errors'
import { api, useSession } from '../services'
import { isStreamed, useYoutubeAllowed } from '../lib/youtube'

/** Skipping through songs should not make the server look for the video of each one. */
const SETTLE_MS = 1200
const RETRY_MS = 6000
const MAX_TRIES = 5
const KEEP = 60

/** track id -> does it have a music video. Failed lookups are left out, so they are tried again. */
const known = new Map<string, boolean>()

/** Whether the server found the official video of a library song (it compares the sound, so it is the same recording). */
export function useTrackClip(track: Track | null): boolean {
  const supported = useSession((s) => s.server?.capabilities?.trackClips === true && s.server?.capabilities?.youtubeVideo === true)
  const allowed = useYoutubeAllowed()
  const id = supported && allowed && track && !isStreamed(track) ? track.id : null
  const [, update] = useState(0)
  useEffect(() => {
    if (!id || known.has(id)) return
    const ctl = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const learn = (has: boolean): void => {
      known.set(id, has)
      if (known.size > KEEP) known.delete(known.keys().next().value!)
      if (!ctl.signal.aborted) update((n) => n + 1)
    }
    const ask = (attempt: number): void => {
      api
        .trackClip(id, ctl.signal)
        .then((r) => {
          if ('videoId' in r) learn(true)
          else if (attempt < MAX_TRIES && !ctl.signal.aborted) timer = setTimeout(() => ask(attempt + 1), RETRY_MS)
        })
        .catch((e: unknown) => {
          if (e instanceof ApiError && e.status === 404) learn(false)
        })
    }
    timer = setTimeout(() => ask(1), SETTLE_MS)
    return () => {
      clearTimeout(timer)
      ctl.abort()
    }
  }, [id])
  return id !== null && known.get(id) === true
}

/** Test hook. */
export function forgetClips(): void {
  known.clear()
}
