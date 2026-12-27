import { useSyncExternalStore } from 'react'

/** Follows a media query (false where there is no matchMedia). */
export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (fn) => {
      if (typeof matchMedia !== 'function') return () => undefined
      const list = matchMedia(query)
      list.addEventListener?.('change', fn)
      return () => list.removeEventListener?.('change', fn)
    },
    () => typeof matchMedia === 'function' && matchMedia(query).matches,
    () => false
  )
}
