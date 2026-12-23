import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { Page } from '../api/types'
import { resources } from '../lib/resource'
import { describeError } from '../api/errors'
import { LruCache } from '../lib/lru'
import { useSession } from '../services'
import { useUi } from '../store/ui'

export interface PagedState<T> {
  items: T[]
  total: number
  loading: boolean
  error: string | null
  done: boolean
  loadMore(): void
  reload(): void
  /** Fetches what is missing and resolves with the whole list. A failure is reported and keeps what was loaded. */
  loadAll(): Promise<T[]>
  /** Attach to an element at the end of the list for infinite scroll. */
  sentinel: (el: HTMLElement | null) => void
}

type FetchPage<T> = (offset: number, limit: number, signal: AbortSignal) => Promise<Page<T>>

/** A list older than this is checked again, behind what is shown, when its page comes back. */
const STALE_MS = 60_000
const PAGE_MAX = 200
const BULK_MAX = 5000

const maxChunk = (): number => (useSession.getState().server?.capabilities?.libraryBulk === true ? BULK_MAX : PAGE_MAX)

interface Snapshot<T> {
  items: T[]
  total: number
  loading: boolean
  error: string | null
  done: boolean
}

/** What has been loaded of one list. It outlives the component, so coming back shows it at once. */
class Pager<T> {
  state: Snapshot<T> = { items: [], total: 0, loading: true, error: null, done: false }
  fetch!: FetchPage<T>
  private readonly signal = new AbortController().signal
  private readonly listeners = new Set<() => void>()
  private offset = 0
  private loadedAt = 0
  private busy: Promise<void> | null = null
  private all: Promise<T[]> | null = null
  private revalidating = false
  private moreWanted = false

  constructor(private readonly limit: number) {}

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  snapshot = (): Snapshot<T> => this.state

  /** On mount: the first page, or a check of what is already there if it is old. */
  open(): void {
    if (this.state.items.length === 0 && !this.state.done) this.loadMore()
    else if (Date.now() - this.loadedAt >= STALE_MS) this.revalidate()
  }

  loadMore = (): void => {
    // The end of the list came into view during a check: it will not be reported again.
    if (this.revalidating) this.moreWanted = true
    if (this.busy || this.all || this.state.done) return
    void this.next(this.limit).catch(() => undefined)
  }

  loadAll = (): Promise<T[]> => {
    this.all ??= this.rest()
      .catch((err: unknown) => {
        useUi.getState().toast(describeError(err), 'error')
        throw err
      })
      .finally(() => {
        this.all = null
      })
    return this.all
  }

  private async rest(): Promise<T[]> {
    while (this.busy) await this.busy.catch(() => undefined)
    const chunk = maxChunk()
    while (!this.state.done) await this.next(chunk)
    return this.state.items
  }

  private next(limit: number): Promise<void> {
    this.set({ loading: true })
    return this.lock(
      this.fetch(this.offset, limit, this.signal).then(
        (page) => {
          this.offset += page.items.length
          this.loadedAt ||= Date.now()
          const done = page.items.length < limit || this.offset >= page.total
          this.set({ items: [...this.state.items, ...page.items], total: page.total, done, loading: false, error: null })
        },
        (err: unknown) => {
          this.set({ loading: false, error: describeError(err) })
          throw err
        }
      )
    )
  }

  private revalidate(): void {
    if (this.busy || this.all) return
    this.revalidating = true
    // A failed check keeps what is shown; the next visit tries again.
    void this.lock(this.reread())
      .catch(() => undefined)
      .finally(() => {
        this.revalidating = false
        if (this.moreWanted) this.loadMore()
        this.moreWanted = false
      })
  }

  /** Reads again the stretch already loaded and replaces it only if something changed. */
  private async reread(): Promise<void> {
    const want = Math.max(this.state.items.length, this.limit)
    const chunk = maxChunk()
    const items: T[] = []
    let total = 0
    let short = false
    while (!short && items.length < want) {
      const limit = Math.min(chunk, want - items.length)
      const page = await this.fetch(items.length, limit, this.signal)
      items.push(...page.items)
      total = page.total
      short = page.items.length < limit || items.length >= total
    }
    this.loadedAt = Date.now()
    const done = short || items.length >= total
    if (total === this.state.total && done === this.state.done && JSON.stringify(items) === JSON.stringify(this.state.items)) return
    this.offset = items.length
    this.set({ items, total, done, error: null })
  }

  private lock(work: Promise<void>): Promise<void> {
    const busy = work.finally(() => {
      this.busy = null
    })
    this.busy = busy
    return busy
  }

  private set(patch: Partial<Snapshot<T>>): void {
    this.state = { ...this.state, ...patch }
    this.listeners.forEach((fn) => fn())
  }
}

const memory = new LruCache<string, Pager<unknown>>(12)
resources.onInvalidate((prefix) => {
  for (const key of memory.keys()) if (key.startsWith(prefix)) memory.delete(key)
})

function pagerFor<T>(key: string, limit: number): Pager<T> {
  let pager = memory.get(key) as Pager<T> | undefined
  if (!pager) memory.set(key, (pager = new Pager<T>(limit)) as unknown as Pager<unknown>)
  return pager
}

/** `loadAll` for a page that does not show the list: same memory, nothing is fetched until asked. */
export function loadAllPaged<T>(key: string, fetchPage: FetchPage<T>, limit = 50): Promise<T[]> {
  const pager = pagerFor<T>(key, limit)
  pager.fetch = fetchPage
  pager.open()
  return pager.loadAll()
}

export function usePaged<T>(key: string, fetchPage: FetchPage<T>, limit = 50): PagedState<T> {
  const [nonce, setNonce] = useState(0)
  // `nonce`: after an invalidation the key maps to a new, empty pager.
  const pager = useMemo(() => pagerFor<T>(key, limit), [key, limit, nonce])
  pager.fetch = fetchPage
  const state = useSyncExternalStore(pager.subscribe, pager.snapshot)

  useEffect(() => pager.open(), [pager])

  // Paged lists are not stored in the resource cache, but share its key space so that
  // `resources.invalidate('library:playlists')` (after creating / deleting a playlist…) reloads them.
  useEffect(() => resources.subscribe(key, () => setNonce((n) => n + 1)), [key])

  const observer = useRef<IntersectionObserver | null>(null)
  const sentinel = useCallback(
    (el: HTMLElement | null) => {
      observer.current?.disconnect()
      if (!el) return
      observer.current = new IntersectionObserver((entries) => {
        if (entries.some((e) => e.isIntersecting)) pager.loadMore()
      }, { rootMargin: '600px' })
      observer.current.observe(el)
    },
    [pager]
  )

  return {
    ...state,
    loadMore: pager.loadMore,
    loadAll: pager.loadAll,
    reload: () => {
      memory.delete(key)
      setNonce((n) => n + 1)
    },
    sentinel
  }
}
