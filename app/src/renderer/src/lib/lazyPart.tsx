import { useEffect, useState, type ComponentType, type ReactNode } from 'react'

const RETRY_MS = 1000

export interface LazyPart<P> {
  (props: P): ReactNode
  /** Fetches the part ahead of time, so that opening it is instant. */
  preload(): Promise<void>
}

/**
 * A page or dialog whose code is fetched when it is first shown. Unlike React.lazy, a failed fetch is not
 * remembered: it is tried once more straight away and again the next time it is opened, and the error reaches the
 * nearest error boundary meanwhile. Once loaded it renders at once, with no placeholder in between.
 */
export function lazyPart<P extends object>(load: () => Promise<ComponentType<P>>, fallback: ReactNode = null): LazyPart<P> {
  let Loaded: ComponentType<P> | null = null
  let pending: Promise<void> | null = null

  const fetchPart = (): Promise<void> => {
    pending ??= load()
      .catch(() => new Promise((resolve) => setTimeout(resolve, RETRY_MS)).then(load))
      .then((part) => {
        Loaded = part
      })
      .finally(() => {
        pending = null
      })
    return pending
  }

  function Part(props: P): ReactNode {
    const [, setReady] = useState(Loaded !== null)
    const [error, setError] = useState<unknown>(null)
    useEffect(() => {
      if (Loaded) return
      let alive = true
      fetchPart().then(
        () => alive && setReady(true),
        (err: unknown) => alive && setError(err ?? new Error('Part not loaded'))
      )
      return () => {
        alive = false
      }
    }, [])
    if (error) throw error
    return Loaded ? <Loaded {...props} /> : fallback
  }
  Part.preload = async (): Promise<void> => {
    if (!Loaded) await fetchPart().catch(() => undefined)
  }
  return Part
}
