import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/errors'
import { PushError, type PushAdapter, type PushStatus, type PushTarget } from '@/platform/push'
import { createPushStore } from '@/store/push'

const target = (n = 1): PushTarget => ({ endpoint: `https://push.example/${n}`, keys: { p256dh: 'k', auth: 'a' } })
function later<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((yes, no) => ((resolve = yes), (reject = no)))
  return { promise, resolve, reject }
}
const tick = (): Promise<void> => new Promise((r) => setTimeout(r))

function setup({ asks = true, status = 'off' as PushStatus } = {}) {
  const log: string[] = []
  const device = { status, changed: (_: PushTarget): void => undefined }
  const push = {
    asks,
    status: vi.fn(async () => device.status),
    enable: vi.fn(async (key: () => Promise<string>) => {
      const k = await key()
      log.push(`enable ${k}`)
      device.status = 'on'
      return target()
    }),
    disable: vi.fn(async () => {
      log.push('disable')
      const had = device.status === 'on'
      if (device.status !== 'denied') device.status = 'off'
      return had ? target().endpoint : null
    }),
    clear: vi.fn(),
    onTapped: () => () => undefined,
    onChanged: (fn: (t: PushTarget) => void) => ((device.changed = fn), () => undefined)
  } satisfies PushAdapter
  const api = {
    pushKey: vi.fn(async () => ({ key: 'K' })),
    subscribePush: vi.fn(async (t: PushTarget) => void log.push(`subscribe ${t.endpoint}`)),
    unsubscribePush: vi.fn(async (e: string) => void log.push(`unsubscribe ${e}`))
  }
  const store = createPushStore({ api, push, reason: 'here' })
  return { store, push, api, device, log, s: () => store.getState() }
}

beforeEach(() => localStorage.clear())

describe('in a browser', () => {
  it('is offered once, and nobody is asked before saying yes', async () => {
    const t = setup()
    await t.s().start('ana')
    expect(t.s()).toMatchObject({ status: 'off', offer: true })
    expect(t.push.enable).not.toHaveBeenCalled()
    t.s().notNow()
    expect(t.s().offer).toBe(false)
    await t.s().start('ana')
    expect(t.s().offer).toBe(false)
    await t.s().start('bruno')
    expect(t.s().offer).toBe(true)
  })

  it('turns on: the browser first, then the server', async () => {
    const t = setup()
    await t.s().start('ana')
    await t.s().turnOn()
    expect(t.log).toEqual(['enable K', 'subscribe https://push.example/1'])
    expect(t.s()).toMatchObject({ status: 'on', busy: false, error: null, offer: false })
  })

  it('asks the browser within the touch, before anything of the network', async () => {
    const t = setup()
    await t.s().start('ana')
    void t.s().turnOn()
    await Promise.resolve()
    await Promise.resolve()
    expect(t.push.enable).toHaveBeenCalledTimes(1)
  })

  it('is renewed each time the app opens while it is on, with whatever address there is', async () => {
    const t = setup({ status: 'on' })
    await t.s().start('ana')
    expect(t.log).toEqual(['enable K', 'subscribe https://push.example/1'])
    t.device.changed(target(2))
    await vi.waitFor(() => expect(t.log.at(-1)).toBe('subscribe https://push.example/2'))
  })

  it('comes back by itself for who had it on, and not for somebody else', async () => {
    const t = setup()
    await t.s().start('ana')
    await t.s().turnOn()
    await t.s().leave()
    await t.s().start('bruno')
    expect(t.s()).toMatchObject({ status: 'off', offer: true })
    await t.s().leave()
    await t.s().start('ana')
    expect(t.s().status).toBe('on')
  })
})

describe('on a phone', () => {
  it('is on from the first day when the phone lets it, and never offered', async () => {
    const t = setup({ asks: false })
    await t.s().start('ana')
    expect(t.s()).toMatchObject({ status: 'on', offer: false })
  })

  it('stays off for who turned it off', async () => {
    const t = setup({ asks: false })
    await t.s().start('ana')
    await t.s().turnOff()
    expect(t.s().status).toBe('off')
    await t.s().start('ana')
    await t.s().refresh()
    expect(t.s().status).toBe('off')
    expect(t.push.enable).toHaveBeenCalledTimes(1)
  })

  it('turns on when it is allowed later, in the settings', async () => {
    const t = setup({ asks: false, status: 'denied' })
    await t.s().start('ana')
    expect(t.s().status).toBe('denied')
    t.device.status = 'off'
    await t.s().refresh()
    expect(t.s().status).toBe('on')
  })
})

describe('signing out', () => {
  it('stops here and at the server, before the session is lost', async () => {
    const t = setup({ status: 'on' })
    await t.s().start('ana')
    t.log.length = 0
    await t.s().leave()
    expect(t.log).toEqual(['disable', 'unsubscribe https://push.example/1'])
    expect(t.s().status).toBeNull()
  })

  it('does not wait for a server that does not answer', async () => {
    vi.useFakeTimers()
    const t = setup({ status: 'on' })
    await t.s().start('ana')
    t.api.unsubscribePush.mockReturnValue(new Promise(() => undefined))
    let left = false
    void t.s().leave().then(() => (left = true))
    await vi.advanceTimersByTimeAsync(3000)
    expect(left).toBe(true)
    vi.useRealTimers()
  })

  it('undoes what was on its way for that account', async () => {
    const t = setup()
    await t.s().start('ana')
    const key = later<{ key: string }>()
    t.api.pushKey.mockReturnValueOnce(key.promise)
    const turning = t.s().turnOn()
    await tick()
    const leaving = t.s().leave()
    key.resolve({ key: 'K' })
    await Promise.all([turning, leaving])
    expect(t.api.subscribePush).not.toHaveBeenCalled()
    expect(t.log.at(-1)).toBe('unsubscribe https://push.example/1')
    expect(t.device.status).toBe('off')
    expect(t.s().status).toBeNull()
  })

  it('a new address after that is of nobody', async () => {
    const t = setup({ status: 'on' })
    await t.s().start('ana')
    await t.s().leave()
    t.api.subscribePush.mockClear()
    t.device.changed(target(3))
    await tick()
    expect(t.api.subscribePush).not.toHaveBeenCalled()
  })
})

describe('when it cannot be', () => {
  it('says why, and can be tried again', async () => {
    const t = setup()
    await t.s().start('ana')
    t.push.enable.mockRejectedValueOnce(new PushError('unavailable'))
    await t.s().turnOn()
    expect(t.s()).toMatchObject({ status: 'off', busy: false, error: 'Notifications could not be turned on on this device.' })
    t.api.subscribePush.mockRejectedValueOnce(new ApiError('network', 'No connection'))
    await t.s().turnOn()
    expect(t.s().error).toBe('No connection')
    await t.s().turnOn()
    expect(t.s()).toMatchObject({ status: 'on', error: null })
  })

  it('blocked by the browser is a state, not an error', async () => {
    const t = setup()
    await t.s().start('ana')
    t.push.enable.mockImplementationOnce(async () => {
      t.device.status = 'denied'
      throw new PushError('denied')
    })
    await t.s().turnOn()
    expect(t.s()).toMatchObject({ status: 'denied', error: null, offer: false })
  })

  it('without a connection at the start it goes on as it was', async () => {
    const t = setup({ status: 'on' })
    t.api.pushKey.mockRejectedValueOnce(new ApiError('network', 'x'))
    await t.s().start('ana')
    expect(t.s()).toMatchObject({ status: 'on', error: null })
  })

  it('turning it off works without the server', async () => {
    const t = setup({ status: 'on' })
    await t.s().start('ana')
    t.api.unsubscribePush.mockRejectedValueOnce(new ApiError('network', 'x'))
    await t.s().turnOff()
    expect(t.s()).toMatchObject({ status: 'off', busy: false })
  })

  it('where there is none it only says so', async () => {
    const api = { pushKey: vi.fn(), subscribePush: vi.fn(), unsubscribePush: vi.fn() }
    const store = createPushStore({ api, push: null, reason: 'desktopApp' })
    await store.getState().start('ana')
    await store.getState().turnOn()
    await store.getState().leave()
    await store.getState().start('ana')
    expect(store.getState()).toMatchObject({ status: 'unsupported', reason: 'desktopApp', offer: false })
    expect(api.pushKey).not.toHaveBeenCalled()
  })
})
