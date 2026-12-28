import { useEffect } from 'react'
import type { MyUploads, UploadReviews } from '../api/types'
import { api, useSession } from '../services'
import { resources } from '../lib/resource'
import { isAdmin } from '../store/session'
import { useResource, type ResourceState } from './useResource'

const MINE = 'uploads:mine'
const REVIEWS = 'uploads:reviews'
/** Somebody may ask for a song to be public at any time; nobody is told. */
const REVIEWS_EVERY_MS = 5 * 60_000

/** True when the server lets each account upload its own music (capabilities.userUploads). */
export function useUploadsEnabled(): boolean {
  return useSession((s) => s.server?.capabilities?.userUploads === true)
}

/** True when the server knows about uploads, also with them turned off: what was uploaded before is still there. */
export function useUploadsKnown(): boolean {
  return useSession((s) => s.server?.capabilities?.userUploads !== undefined)
}

export function useMyUploads(): ResourceState<MyUploads> {
  return useResource<MyUploads>(MINE, (signal) => api.myUploads(signal))
}

/** What administrators have to look at. Nothing is asked for the rest. */
export function useUploadReviews(): ResourceState<UploadReviews> {
  const known = useUploadsKnown()
  const on = useSession(isAdmin) && known
  const reviews = useResource<UploadReviews>(on ? REVIEWS : null, (signal) => api.adminUploads(signal))
  const { reload } = reviews
  useEffect(() => {
    if (!on) return
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') reload()
    }, REVIEWS_EVERY_MS)
    return () => clearInterval(id)
  }, [on, reload])
  return reviews
}

export function useReviewCount(): number {
  return useUploadReviews().data?.items.length ?? 0
}

/** Who has a song, or what it is called, has changed: home, the library, the search and the lists show it. */
export function uploadsChanged(): void {
  resources.invalidate('')
}
