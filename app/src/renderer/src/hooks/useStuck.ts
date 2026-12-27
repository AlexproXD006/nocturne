import { useEffect, useRef, useState, type RefObject } from 'react'
import { scrollParent } from '../lib/scrollParent'

/**
 * Whether a sticky element is at its sticking point, with things passing under it. `mark` goes on an empty
 * element right before it. Where it cannot be known it says yes, so that nothing is ever read through it.
 */
export function useStuck<M extends HTMLElement, S extends HTMLElement>(): { mark: RefObject<M | null>; sticky: RefObject<S | null>; stuck: boolean } {
  const mark = useRef<M>(null)
  const sticky = useRef<S>(null)
  const known = typeof IntersectionObserver !== 'undefined'
  const [stuck, setStuck] = useState(!known)
  useEffect(() => {
    if (!known || !mark.current || !sticky.current) return
    const top = parseFloat(getComputedStyle(sticky.current).top) || 0
    const watch = new IntersectionObserver(
      (seen) => {
        const last = seen.at(-1)
        if (last) setStuck(!last.isIntersecting && last.boundingClientRect.top < (last.rootBounds?.top ?? top))
      },
      { root: scrollParent(mark.current), rootMargin: `${-top}px 0px 0px` }
    )
    watch.observe(mark.current)
    return () => watch.disconnect()
  }, [known])
  return { mark, sticky, stuck }
}
