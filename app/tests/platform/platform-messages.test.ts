import { afterEach, describe, expect, it, vi } from 'vitest'

async function load(app: Record<string, unknown>): Promise<import('@/platform').Platform> {
  vi.resetModules()
  ;(window as { nocturne?: unknown }).nocturne = { secure: {}, window: {}, app: { info: vi.fn(), openExternal: vi.fn(), ...app } }
  return (await import('@/platform')).detectPlatform()
}

const message = { title: 'Ana', body: 'Hi', from: 'a1_B-2' }

afterEach(() => {
  delete (window as { nocturne?: unknown }).nocturne
})

describe('platform: notifications of messages on the desktop', () => {
  it('has nothing with the app closed', async () => {
    const p = await load({})
    expect(p.push).toBeNull()
    expect(p.pushReason).toBe('desktopApp')
  })

  it('forwards to the bridge and tolerates its failures', async () => {
    const notifyMessage = vi.fn(async () => true)
    const clearMessage = vi.fn(async () => undefined)
    const p = await load({ notifyMessage, clearMessage })
    await expect(p.notifyMessage!(message)).resolves.toBe(true)
    expect(notifyMessage).toHaveBeenCalledWith(message)
    p.clearMessage!('a1_B-2')
    expect(clearMessage).toHaveBeenCalledWith('a1_B-2')

    notifyMessage.mockRejectedValueOnce(new Error('ipc'))
    await expect(p.notifyMessage!(message)).resolves.toBe(false)
    clearMessage.mockRejectedValueOnce(new Error('ipc'))
    expect(() => p.clearMessage!('a1_B-2')).not.toThrow()
  })

  it('tolerates an old preload', async () => {
    const p = await load({})
    await expect(p.notifyMessage!(message)).resolves.toBe(false)
    expect(() => p.clearMessage!('a1_B-2')).not.toThrow()
    expect(() => p.onMessageTapped!(vi.fn())()).not.toThrow()
  })

  it('passes on whose notification was clicked, if it is an account id', async () => {
    let tell: (from: unknown) => void = () => undefined
    const off = vi.fn()
    const p = await load({
      onMessageTapped: (listener: (from: unknown) => void) => {
        tell = listener
        return off
      }
    })
    const tapped = vi.fn()
    const stop = p.onMessageTapped!(tapped)
    for (const bad of [undefined, 7, '', 'a b', 'a'.repeat(65)]) tell(bad)
    expect(tapped).not.toHaveBeenCalled()
    tell('a1_B-2')
    expect(tapped).toHaveBeenCalledExactlyOnceWith('a1_B-2')
    stop()
    expect(off).toHaveBeenCalled()
  })
})
