// Decisions of the hosted web player's service worker, kept pure so they can be tested.

export const CACHE_PREFIX = 'nocturne-app-'

/** 'pass': the worker stays out of it. 'fresh': network first, cache as a fallback. */
export type Strategy = 'pass' | 'page' | 'asset' | 'fresh'

export function decide(request: Pick<Request, 'method' | 'url' | 'mode' | 'headers'>, scope: string): Strategy {
  if (request.method !== 'GET' || request.headers.has('range')) return 'pass'
  // URL resolves '..', so '/app/../v1/x' is judged by where it really goes.
  const url = new URL(request.url)
  const base = new URL(scope)
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) return 'pass'
  if (request.mode === 'navigate') return 'page'
  const path = url.pathname.slice(base.pathname.length)
  if (path.startsWith('assets/')) return 'asset'
  return path === 'manifest.json' || /^[^/]+\.(png|svg|ico)$/.test(path) ? 'fresh' : 'pass'
}

/**
 * Old app caches to drop. The newest one besides the current stays: an open tab may still ask for its files.
 * `keys` comes in creation order, as CacheStorage.keys() returns it. Other caches are never touched.
 */
export function cachesToDelete(keys: readonly string[], current: string): string[] {
  return keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== current).slice(0, -1)
}
