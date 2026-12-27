import { afterEach, describe, expect, it, vi } from 'vitest'
import { overlayOpen, pushOverlay, watchOverlays } from '@/lib/overlays'

// The stack and the watchers are module-level state: undo what each test registered.
const undo: Array<() => void> = []
const open = (): (() => void) => {
  const remove = pushOverlay(() => undefined)
  undo.push(remove)
  return remove
}
const watch = (fn: () => void): (() => void) => {
  const stop = watchOverlays(fn)
  undo.push(stop)
  return stop
}
afterEach(() => void undo.splice(0).forEach((f) => f()))

describe('watching the overlays', () => {
  it('is open while at least one overlay is', () => {
    expect(overlayOpen()).toBe(false)
    const first = open()
    const second = open()
    expect(overlayOpen()).toBe(true)
    first()
    expect(overlayOpen()).toBe(true)
    second()
    expect(overlayOpen()).toBe(false)
  })

  it('tells on opening and on closing, with the new answer already there', () => {
    const seen: boolean[] = []
    watch(() => seen.push(overlayOpen()))
    const close = open()
    close()
    expect(seen).toEqual([true, false])
  })

  it('tells every watcher, and no longer the one that stopped', () => {
    const stays = vi.fn()
    const stops = vi.fn()
    watch(stays)
    const stop = watch(stops)
    const close = open()
    stop()
    close()
    expect(stays).toHaveBeenCalledTimes(2)
    expect(stops).toHaveBeenCalledTimes(1)
  })

  it('removing an overlay twice tells once', () => {
    const close = open()
    const fn = vi.fn()
    watch(fn)
    close()
    close()
    expect(fn).toHaveBeenCalledOnce()
  })
})
