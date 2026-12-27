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

  it('keeps the page still while typing in a dialog, which goes above the keyboard', () => {
    stop()
    const view = Object.assign(new EventTarget(), { height: 800, scale: 1 })
    vi.stubGlobal('visualViewport', view)
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(800)
    document.body.innerHTML = '<div class="g-scrim"><input id="a"></div>'
    stop = keepPageInPlace()
    field('a').focus()
    view.height = 464
    view.dispatchEvent(new Event('resize'))
    expect(document.documentElement.style.getPropertyValue('--keyboard')).toBe('336px')
    vi.advanceTimersByTime(500)
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith(0, 0)
    view.height = 800
    view.dispatchEvent(new Event('resize'))
    expect(document.documentElement.style.getPropertyValue('--keyboard')).toBe('0px')
  })
})
