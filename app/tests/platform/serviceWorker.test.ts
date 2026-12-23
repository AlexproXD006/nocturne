import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerServiceWorker, type DownloadsSource } from '@/platform/serviceWorker'

const SCOPE = `${location.origin}/`

const register = vi.fn(async () => undefined)
const unregister = vi.fn(async () => true)
const postMessage = vi.fn()
const otherUnregister = vi.fn(async () => true)
const persist = vi.fn(async () => true)
const deleteCache = vi.fn(async () => true)

function downloads(initial: Record<string, 'pinned' | 'auto'> = {}) {
  let state = { available: initial }
  const listeners = new Set<(s: typeof state) => void>()
  const source: DownloadsSource = {
    getState: () => state,
    subscribe: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    }
  }
  const set = (available: typeof initial): void => {
    state = { available }
    listeners.forEach((fn) => fn(state))
  }
  return { source, set }
}

function stubNavigator(withWorker = true): void {
  const serviceWorker = {
    register,
    getRegistrations: async () => [
      { scope: SCOPE, active: { postMessage }, unregister },
      { scope: `${SCOPE}other/`, active: null, unregister: otherUnregister }
    ]
  }
  vi.stubGlobal('navigator', { storage: { persist }, ...(withWorker ? { serviceWorker } : {}) })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('VITE_HOSTED', 'true')
  vi.stubGlobal('isSecureContext', true)
  vi.stubGlobal('caches', { keys: async () => ['nocturne-offline', 'nocturne-app-a'], delete: deleteCache })
  stubNavigator()
})

afterEach(() => {
  window.history.replaceState(null, '', '/')
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('registerServiceWorker', () => {
  it('registers without the HTTP cache for updates', () => {
    registerServiceWorker(downloads().source)
    expect(register).toHaveBeenCalledWith('/sw.js', { scope: '/', updateViaCache: 'none' })
  })

  it('waits for the page to load', () => {
    const state = vi.spyOn(document, 'readyState', 'get').mockReturnValue('interactive')
    registerServiceWorker(downloads().source)
    expect(register).not.toHaveBeenCalled()
    window.dispatchEvent(new Event('load'))
    expect(register).toHaveBeenCalledTimes(1)
    state.mockRestore()
  })

  it.each([
    ['outside the hosted build', () => vi.stubEnv('VITE_HOSTED', '')],
    ['in an insecure context', () => vi.stubGlobal('isSecureContext', false)],
    ['without service workers', () => stubNavigator(false)]
  ])('does nothing %s', (_name, arrange) => {
    arrange()
    registerServiceWorker(downloads().source)
    expect(register).not.toHaveBeenCalled()
  })

  it('logs a failed registration and goes on', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    register.mockRejectedValueOnce(new Error('nope'))
    registerServiceWorker(downloads().source)
    await vi.waitFor(() => expect(warn).toHaveBeenCalled())
  })

  it('with ?sw=off removes its worker and caches, not the downloads', async () => {
    window.history.replaceState(null, '', '/?sw=off')
    registerServiceWorker(downloads().source)
    await vi.waitFor(() => expect(deleteCache).toHaveBeenCalled())
    expect(register).not.toHaveBeenCalled()
    expect(postMessage).toHaveBeenCalledWith({ type: 'nocturne:unregister' })
    expect(unregister).toHaveBeenCalled()
    expect(otherUnregister).not.toHaveBeenCalled()
    expect(deleteCache.mock.calls).toEqual([['nocturne-app-a']])
  })

  it('asks to keep the storage once, when there are downloads', () => {
    const d = downloads({ a: 'auto' })
    registerServiceWorker(d.source)
    expect(persist).not.toHaveBeenCalled()
    d.set({ a: 'auto', b: 'pinned' })
    d.set({ b: 'pinned', c: 'pinned' })
    expect(persist).toHaveBeenCalledTimes(1)
  })

  it('asks right away if the downloads are already known', () => {
    registerServiceWorker(downloads({ a: 'pinned' }).source)
    expect(persist).toHaveBeenCalledTimes(1)
  })
})
