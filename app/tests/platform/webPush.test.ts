import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PushError } from '@/platform/push'
import { createWebPush, webPushReason } from '@/platform/webPush'

const KEY = 'BAEC' // 4, 1, 2
const other = Uint8Array.from([9, 9, 9]).buffer

class FakeSubscription {
  constructor(readonly endpoint: string, readonly options: { applicationServerKey: ArrayBuffer | null }) {}
  toJSON = () => ({ endpoint: this.endpoint, keys: { p256dh: 'p', auth: 'a' } })
  unsubscribe = vi.fn(async () => {
    page.sub = null
    return true
  })
}
const page = { sub: null as FakeSubscription | null, permission: 'default' as NotificationPermission, answer: 'granted' as NotificationPermission, shown: [] as { tag: string; close: () => void }[], order: [] as string[] }
const subscribe = vi.fn(async ({ applicationServerKey }: { applicationServerKey: Uint8Array<ArrayBuffer> }) => (page.sub = new FakeSubscription('https://push.example/new', { applicationServerKey: applicationServerKey.slice().buffer })))
const registration = {
  pushManager: { getSubscription: async () => page.sub, subscribe },
  getNotifications: async (o?: { tag: string }) => page.shown.filter((n) => !o || n.tag === o.tag)
}
let container: EventTarget & { ready: Promise<unknown>; getRegistration: () => Promise<unknown>; startMessages: () => void }

beforeEach(() => {
  Object.assign(page, { sub: null, permission: 'default', answer: 'granted', shown: [], order: [] })
  subscribe.mockClear()
  container = Object.assign(new EventTarget(), { ready: Promise.resolve(registration), getRegistration: async () => registration, startMessages: vi.fn() })
  vi.stubGlobal('isSecureContext', true)
  vi.stubGlobal('PushManager', class {})
  vi.stubGlobal('Notification', {
    get permission() {
      return page.permission
    },
    requestPermission: vi.fn(async () => {
      page.order.push('ask')
      return (page.permission = page.answer)
    })
  })
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container })
})
afterEach(() => {
  vi.unstubAllGlobals()
  delete (navigator as { serviceWorker?: unknown }).serviceWorker
})
const key = async (): Promise<string> => (page.order.push('key'), KEY)
const say = (data: unknown): boolean => container.dispatchEvent(new MessageEvent('message', { data }))

describe('web push', () => {
  it('is not there without what it needs', () => {
    vi.stubGlobal('isSecureContext', false)
    expect(createWebPush()).toBeNull()
    vi.stubGlobal('isSecureContext', true)
    delete (globalThis as { PushManager?: unknown }).PushManager
    expect(createWebPush()).toBeNull()
  })

  it('says that an iPhone needs the page on its Home Screen', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    expect(webPushReason()).toBe('here')
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)')
    expect(webPushReason()).toBe('homeScreen')
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    expect(webPushReason()).toBe('here')
    vi.restoreAllMocks()
  })

  it('asks first, then for the key, and subscribes with it', async () => {
    const push = createWebPush()!
    expect(await push.status()).toBe('off')
    expect(await push.enable(key)).toEqual({ endpoint: 'https://push.example/new', keys: { p256dh: 'p', auth: 'a' } })
    expect(page.order).toEqual(['ask', 'key'])
    expect([...subscribe.mock.calls[0]![0].applicationServerKey]).toEqual([4, 1, 2])
    expect(subscribe.mock.calls[0]![0]).toMatchObject({ userVisibleOnly: true })
    expect(await push.status()).toBe('on')
    await push.enable(key)
    expect(subscribe).toHaveBeenCalledTimes(1)
  })

  it('subscribes again when the server has another key', async () => {
    page.permission = 'granted'
    const old = (page.sub = new FakeSubscription('https://push.example/old', { applicationServerKey: other }))
    expect((await createWebPush()!.enable(key)).endpoint).toBe('https://push.example/new')
    expect(old.unsubscribe).toHaveBeenCalled()
  })

  it.each([['denied', 'denied'], ['default', 'off']] as const)('an answer of “%s” leaves it %s', async (answer, status) => {
    page.answer = answer
    const push = createWebPush()!
    await expect(push.enable(key)).rejects.toEqual(new PushError('denied'))
    expect(page.order).toEqual(['ask'])
    expect(await push.status()).toBe(status)
  })

  it('a browser whose service does not answer', async () => {
    subscribe.mockRejectedValueOnce(new DOMException('x', 'AbortError'))
    await expect(createWebPush()!.enable(key)).rejects.toMatchObject({ code: 'unavailable' })
    vi.useFakeTimers()
    container.ready = new Promise(() => undefined)
    const status = createWebPush()!.status()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await status).toBe('unsupported')
    vi.useRealTimers()
  })

  it('turns off, and takes away what is shown', async () => {
    const push = createWebPush()!
    await push.enable(key)
    const [a, b] = ['chat:a', 'chat:b'].map((tag) => ({ tag, close: vi.fn() }))
    page.shown = [a!, b!]
    push.clear('a')
    await vi.waitFor(() => expect(a!.close).toHaveBeenCalledTimes(1))
    expect(b!.close).not.toHaveBeenCalled()
    expect(await push.disable()).toBe('https://push.example/new')
    expect(b!.close).toHaveBeenCalled()
    expect(await push.disable()).toBeNull()
    container.getRegistration = () => Promise.reject(new Error('x'))
    expect(await push.disable()).toBeNull()
  })

  it('hears the worker: one was touched, or the address is another', async () => {
    const push = createWebPush()!
    const [tapped, changed] = [vi.fn(), vi.fn()]
    const stop = push.onTapped(tapped)
    push.onChanged(changed)
    say({ type: 'nocturne:chat', from: 'u_1' })
    say({ type: 'nocturne:chat', from: '../x' })
    say({ type: 'other', from: 'u_1' })
    say(null)
    expect(tapped.mock.calls).toEqual([['u_1']])
    stop()
    say({ type: 'nocturne:chat', from: 'u_2' })
    expect(tapped).toHaveBeenCalledTimes(1)
    say({ type: 'nocturne:push-changed' })
    await push.enable(key)
    say({ type: 'nocturne:push-changed' })
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1))
  })
})
