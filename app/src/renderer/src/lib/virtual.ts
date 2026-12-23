/** Rows drawn while there are no measurements yet (first paint). */
export const FALLBACK_ROWS = 40

export interface VirtualRows {
  /** Rows [start, end) are drawn. */
  start: number
  end: number
  /** Height (px) of the rows left out before and after them. */
  before: number
  after: number
}

export function rowRange(count: number, rowHeight: number, start: number, end: number): VirtualRows {
  return { start, end, before: start * rowHeight, after: (count - end) * rowHeight }
}

/**
 * Which rows of a fixed-height list are on screen. `top` is where row 0 starts relative to the top of the
 * scroller (negative once scrolled past it) and `viewport` the scroller's height (0 = not measured).
 * Lists shorter than `minCount` are drawn whole.
 */
export function visibleRange({
  count,
  rowHeight,
  top,
  viewport,
  overscan = 10,
  minCount = 80
}: {
  count: number
  rowHeight: number
  top: number
  viewport: number
  overscan?: number
  minCount?: number
}): VirtualRows {
  if (count < minCount || count === 0) return rowRange(count, rowHeight, 0, count)
  if (viewport <= 0) return rowRange(count, rowHeight, 0, Math.min(FALLBACK_ROWS, count))
  const first = Math.min(Math.max(0, Math.floor(-top / rowHeight)), count - 1)
  const last = Math.min(Math.max(first + 1, Math.ceil((viewport - top) / rowHeight)), count)
  return rowRange(count, rowHeight, Math.max(0, first - overscan), Math.min(count, last + overscan))
}
