import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { keepPageInPlace } from '@/lib/ios'

describe('keepPageInPlace', () => {
  const scrollTo = vi.fn()
  let stop: () => void
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('scrollTo', scrollTo.mockReset())
    document.body.innerHTML = '<input id="a"><input id="b"><button>x</button>'
    stop = keepPageInPlace()
  })
  afterEach(() => {
    stop()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    delete document.documentElement.dataset['app']
  })
  const field = (id: string): HTMLElement => document.getElementById(id)!

  it('puts the page back once the keyboard is gone', () => {
    expect(document.documentElement.dataset['app']).toBe('ios')
    field('a').focus()
    field('a').blur()
    expect(scrollTo).not.toHaveBeenCalled()
    vi.advanceTimersByTime(500)
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith(0, 0)
  })

  it('leaves it alone while going from one field to another', () => {
    field('a').focus()
    field('b').focus()
    vi.advanceTimersByTime(500)
    expect(scrollTo).not.toHaveBeenCalled()
  })
})
