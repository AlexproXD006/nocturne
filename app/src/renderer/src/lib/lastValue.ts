/** Saves only the last of a burst of values (a dragged slider), `ms` after it stops; `flush` saves it now. */
export function createLastValueSaver<T>(save: (value: T) => void, ms = 300): { push(value: T): void; flush(): void } {
  let pending: { value: T } | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  const flush = (): void => {
    clearTimeout(timer)
    const p = pending
    pending = null
    if (p) save(p.value)
  }
  return {
    push(value) {
      pending = { value }
      clearTimeout(timer)
      timer = setTimeout(flush, ms)
    },
    flush
  }
}
