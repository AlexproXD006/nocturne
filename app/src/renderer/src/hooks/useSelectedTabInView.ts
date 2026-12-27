import { useLayoutEffect, useRef, type RefObject } from 'react'

/** Room left beside it: the margin of a page on a phone. */
const MARGIN = 20

/** For a row of tabs that scrolls sideways: the selected one is kept in view, also when the page opens on it. */
export function useSelectedTabInView(selected: string): RefObject<HTMLDivElement | null> {
  const row = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = row.current
    const tab = el?.querySelector('[aria-selected="true"]')
    if (!el || !tab) return
    const edge = el.getBoundingClientRect()
    const box = tab.getBoundingClientRect()
    if (box.right > edge.right) el.scrollLeft += box.right - edge.right + MARGIN
    else if (box.left < edge.left) el.scrollLeft -= edge.left - box.left + MARGIN
  }, [selected])
  return row
}
