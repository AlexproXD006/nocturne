type Close = () => void
const stack: Close[] = []
const watchers = new Set<() => void>()
const changed = (): void => watchers.forEach((w) => w())

/** Registers something that is open on top of the page. Returns the function that removes it. */
export function pushOverlay(close: Close): () => void {
  stack.push(close)
  changed()
  return () => {
    const i = stack.lastIndexOf(close)
    if (i < 0) return
    stack.splice(i, 1)
    changed()
  }
}

/** Closes the topmost one. False when there is nothing open. */
export function closeTopOverlay(): boolean {
  const close = stack.at(-1)
  if (!close) return false
  close()
  return true
}

export const overlayOpen = (): boolean => stack.length > 0

/** Tells when something opens or closes. Returns the function that stops it. */
export function watchOverlays(fn: () => void): () => void {
  watchers.add(fn)
  return () => void watchers.delete(fn)
}
