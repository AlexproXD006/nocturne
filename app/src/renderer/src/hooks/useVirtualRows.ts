import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { scrollParent } from '../lib/scrollParent'
import { FALLBACK_ROWS, rowRange, visibleRange, type VirtualRows } from '../lib/virtual'

export type { VirtualRows }

/** Windowing for a list of fixed-height rows inside whatever scrolls above it. */
export function useVirtualRows({
  count,
  rowHeight,
  anchorRef,
  overscan = 10,
  minCount = 80
}: {
  count: number
  rowHeight: number
  /** Element whose top is where row 0 starts. */
  anchorRef: RefObject<HTMLElement | null>
  overscan?: number
  /** Shorter lists render whole. */
  minCount?: number
}): VirtualRows {
  const [measured, setMeasured] = useState<{ start: number; end: number } | null>(null)
  const last = useRef(measured)
  const long = count >= minCount

  useLayoutEffect(() => {
    const anchor = anchorRef.current
    const scroller = long ? scrollParent(anchor) : null
    if (!anchor || !scroller) return
    let frame = 0
    const measure = (): void => {
      frame = 0
      const viewport = scroller.clientHeight
      const top = anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top
      const { start, end } = visibleRange({ count, rowHeight, top, viewport, overscan, minCount })
      // Only a different window is worth a repaint.
      if (last.current?.start === start && last.current.end === end) return
      last.current = { start, end }
      setMeasured(last.current)
    }
    const schedule = (): void => {
      if (!frame) frame = requestAnimationFrame(measure)
    }
    measure()
    scroller.addEventListener('scroll', schedule, { passive: true })
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
    // The content too: headers above the list change height without the scroller resizing.
    for (const el of [scroller, ...scroller.children]) ro?.observe(el)
    return () => {
      scroller.removeEventListener('scroll', schedule)
      ro?.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [anchorRef, count, rowHeight, overscan, minCount, long])

  if (!long) return rowRange(count, rowHeight, 0, count)
  const { start, end } = measured ?? { start: 0, end: FALLBACK_ROWS }
  return rowRange(count, rowHeight, Math.min(start, count), Math.min(end, count))
}
