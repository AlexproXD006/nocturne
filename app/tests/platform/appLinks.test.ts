import { afterEach, describe, expect, it, vi } from 'vitest'
import { inBrowserTab, listenForDesktopLinks } from '@/platform/appLinks'

afterEach(() => vi.unstubAllGlobals())

describe('links of the desktop app', () => {
  it('takes the one it was opened with and those that arrive later', async () => {
    const waiting: (string | null)[] = ['first', null, 'second']
    let arrive = (): void => undefined
    const receive = vi.fn()
    listenForDesktopLinks({ take: async () => waiting.shift() ?? null, onArrival: (l) => ((arrive = l), () => undefined) }, receive)
    await vi.waitFor(() => expect(receive).toHaveBeenCalledWith('first'))
    arrive() // Already taken: there is nothing.
    arrive()
    await vi.waitFor(() => expect(receive).toHaveBeenCalledWith('second'))
    expect(receive).toHaveBeenCalledTimes(2)
  })
})

describe('the web player', () => {
  it('knows whether it is in a tab or installed', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    expect(inBrowserTab()).toBe(true)
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    expect(inBrowserTab()).toBe(false)
  })
})
