// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chatAddress, readNote } from '../../src/sw/push'

const SCOPE = 'https://music.test/app/'
const NOTE = { type: 'message', from: 'u_ana', title: 'Ana', body: '¿Vienes? 🚗', tag: 'something else' }

function page(path: string, over: object = {}) {
  return { url: new URL(path, SCOPE).href, visibilityState: 'hidden', focused: false, focus: vi.fn(async () => undefined), postMessage: vi.fn(), ...over }
}
let listeners: Record<string, (event: unknown) => void>
let open: ReturnType<typeof page>[]
const shown: { tag: string; close: ReturnType<typeof vi.fn> }[] = []
const showNotification = vi.fn(async (_title: string, options: { tag: string }) => void shown.push({ tag: options.tag, close: vi.fn() }))
const openWindow = vi.fn(async () => null)
const subscribe = vi.fn(async () => ({}))

async function fire(type: string, extra: object = {}): Promise<void> {
  const pending: Promise<unknown>[] = []
  listeners[type]!({ ...extra, waitUntil: (p: Promise<unknown>) => pending.push(p) })
  await Promise.all(pending)
}
const push = (data: unknown): Promise<void> => fire('push', { data: data === undefined ? null : { text: () => (typeof data === 'string' ? data : JSON.stringify(data)) } })

async function worker(userAgent = 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36'): Promise<void> {
  vi.resetModules()
  listeners = {}
  vi.stubGlobal('__APP_FILES__', [])
  vi.stubGlobal('__APP_CACHE_ID__', 'new')
  vi.stubGlobal('navigator', { userAgent })
  vi.stubGlobal('self', {
    registration: { scope: SCOPE, showNotification, getNotifications: async ({ tag }: { tag: string }) => shown.filter((n) => n.tag === tag), pushManager: { subscribe } },
    clients: { matchAll: vi.fn(async () => open), openWindow },
    addEventListener: (type: string, fn: (event: unknown) => void) => (listeners[type] = fn)
  })
  await import('../../src/sw/sw')
}

beforeEach(async () => {
  vi.clearAllMocks()
  open = []
  shown.length = 0
  await worker()
})
afterEach(() => vi.unstubAllGlobals())

describe('what a message says', () => {
  it('is read, and its tag is ours', () => {
    expect(readNote(JSON.stringify(NOTE))).toEqual({ from: 'u_ana', title: 'Ana', body: '¿Vienes? 🚗', tag: 'chat:u_ana' })
  })
  it.each([undefined, '', 'x', 'null', '[]', '{}', JSON.stringify({ ...NOTE, type: 'other' }), JSON.stringify({ ...NOTE, from: '../x' }), JSON.stringify({ ...NOTE, body: 1 }), JSON.stringify({ ...NOTE, title: undefined })])('is nothing: %s', (text) => {
    expect(readNote(text)).toBeNull()
  })
  it('has an address of its own', () => {
    expect(chatAddress('u_ana', SCOPE)).toBe('https://music.test/app/?chat=u_ana')
  })
})

describe('a message arrives', () => {
  it('is shown with the player closed or out of sight, and with another page of the server open', async () => {
    for (const pages of [[], [page('')], [page('/admin', { visibilityState: 'visible' })]]) {
      open = pages
      showNotification.mockClear()
      await push(NOTE)
      expect(showNotification).toHaveBeenCalledWith('Ana', expect.objectContaining({ body: '¿Vienes? 🚗', tag: 'chat:u_ana', renotify: true, silent: false, data: { from: 'u_ana' } }))
    }
  })

  it('is left to the player when it is in sight', async () => {
    open = [page('', { visibilityState: 'visible' })]
    await push(NOTE)
    expect(showNotification).not.toHaveBeenCalled()
  })

  it('is shown and taken away in Safari, which wants to see one each time', async () => {
    await worker('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)')
    open = [page('', { visibilityState: 'visible' })]
    await push(NOTE)
    expect(showNotification).toHaveBeenCalledWith('Ana', expect.objectContaining({ silent: true, renotify: false }))
    expect(shown[0]!.close).toHaveBeenCalled()
    open = []
    await push(NOTE)
    expect(showNotification).toHaveBeenLastCalledWith('Ana', expect.objectContaining({ silent: false }))
    expect(shown[1]!.close).not.toHaveBeenCalled()
  })

  it('that is not understood shows nothing', async () => {
    for (const data of [undefined, 'x', { ...NOTE, type: 'new' }]) await push(data)
    expect(showNotification).not.toHaveBeenCalled()
  })
})

describe('one is touched', () => {
  const touch = (data: unknown): { close: ReturnType<typeof vi.fn>; done: Promise<void> } => {
    const close = vi.fn()
    return { close, done: fire('notificationclick', { notification: { close, data } }) }
  }
  it('opens the conversation in a new window when there is none', async () => {
    open = [page('/admin')]
    const { close, done } = touch({ from: 'u_ana' })
    await done
    expect(close).toHaveBeenCalled()
    expect(openWindow).toHaveBeenCalledWith('https://music.test/app/?chat=u_ana')
  })

  it('goes to the window there is, the one in sight first', async () => {
    const [hidden, seen] = [page(''), page('?x=1', { visibilityState: 'visible' })]
    open = [hidden, seen]
    seen.focus.mockRejectedValueOnce(new Error('not allowed'))
    await touch({ from: 'u_ana' }).done.catch(() => undefined)
    expect(seen.postMessage).toHaveBeenCalledWith({ type: 'nocturne:chat', from: 'u_ana' })
    expect(hidden.postMessage).not.toHaveBeenCalled()
    expect(openWindow).not.toHaveBeenCalled()
  })

  it('goes nowhere without a name it knows', async () => {
    await touch(null).done
    await touch({ from: 'https://evil.example' }).done
    expect(openWindow).not.toHaveBeenCalled()
  })
})

describe('the browser changes the address', () => {
  it('subscribes again with the same key and tells the open windows', async () => {
    const tab = page('')
    open = [tab]
    const applicationServerKey = new ArrayBuffer(3)
    await fire('pushsubscriptionchange', { oldSubscription: { options: { applicationServerKey } } })
    expect(subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey })
    expect(tab.postMessage).toHaveBeenCalledWith({ type: 'nocturne:push-changed' })
    await fire('pushsubscriptionchange', { newSubscription: {} })
    expect(subscribe).toHaveBeenCalledTimes(1)
  })
})
