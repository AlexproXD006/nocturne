type Close = () => void
const stack: Close[] = []

/** Registers something that is open on top of the page. Returns the function that removes it. */
export function pushOverlay(close: Close): () => void {
  stack.push(close)
  return () => {
    const i = stack.lastIndexOf(close)
    if (i >= 0) stack.splice(i, 1)
  }
}

/** Closes the topmost one. False when there is nothing open. */
export function closeTopOverlay(): boolean {
  const close = stack.at(-1)
  if (!close) return false
  close()
  return true
}
