import { afterEach, describe, expect, it, vi } from 'vitest'
import { closeTopOverlay, pushOverlay as register } from '@/lib/overlays'

// The stack is module-level state: remove what each test registered.
const removers: Array<() => void> = []
const pushOverlay = (close: () => void): void => void removers.push(register(close))
afterEach(() => {
  removers.splice(0).forEach((remove) => remove())
})

describe('overlay stack', () => {
  it('closes the topmost overlay first', () => {
    const bottom = vi.fn()
    let removeTop = (): void => undefined
    const top = vi.fn(() => removeTop()) // like a component: closing it unregisters it
    pushOverlay(bottom)
    removeTop = register(top)
    expect(closeTopOverlay()).toBe(true)
    expect(top).toHaveBeenCalledTimes(1)
    expect(bottom).not.toHaveBeenCalled()
    expect(closeTopOverlay()).toBe(true)
    expect(bottom).toHaveBeenCalledTimes(1)
  })

  it('returns false when nothing is open', () => {
    expect(closeTopOverlay()).toBe(false)
  })

  it('removing an overlay takes it out of the stack without closing it', () => {
    const a = vi.fn()
    const b = vi.fn()
    pushOverlay(a)
    const removeB = register(b)
    removeB()
    expect(closeTopOverlay()).toBe(true)
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).not.toHaveBeenCalled()
  })
})
