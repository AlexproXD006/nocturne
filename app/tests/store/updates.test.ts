import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const svc = vi.hoisted(() => ({
  platform: {
    kind: 'desktop' as 'desktop' | 'android' | 'ios' | 'web',
    hostedOrigin: null as string | null,
    openExternal: vi.fn(async (_url: string) => undefined),
    selfUpdate: null as null | {
      supported: () => Promise<boolean>
      download: (req: unknown, onProgress: (f: number | null) => void) => Promise<void>
      install: (opts?: { ask?: boolean }) => Promise<'started' | 'needsPermission'>
    }
  },
  checkUpdate: vi.fn(),
  session: { session: { serverUrl: 'https://music.example.com' } as { serverUrl: string } | null, lastServerUrl: '' }
}))
vi.mock('@/services', () => ({
  platform: svc.platform,
  api: { checkUpdate: svc.checkUpdate },
  useSession: { getState: () => svc.session }
}))

import { targetPlatform, useUpdates } from '@/store/updates'

let clock = 1_900_000_000_000

beforeEach(() => {
  svc.platform.kind = 'desktop'
  svc.platform.hostedOrigin = null
  svc.session = { session: { serverUrl: 'https://music.example.com' }, lastServerUrl: '' }
  svc.checkUpdate.mockReset()
  svc.platform.openExternal.mockClear()
  svc.platform.selfUpdate = null
  useUpdates.setState({ available: false, latest: null, downloadUrl: null, checking: false, checked: false, phase: 'idle', progress: null })
  // Far from the last answer of the test before.
  clock += 24 * 3_600_000
  vi.spyOn(Date, 'now').mockImplementation(() => clock)
})
afterEach(() => vi.restoreAllMocks())

describe('targetPlatform', () => {
  it('maps the build to its feed', () => {
    expect(targetPlatform('1.0.0')).toBe('desktop')
    expect(targetPlatform('1.1.6-beta.1')).toBe('desktop-beta')
    svc.platform.kind = 'android'
    expect(targetPlatform('1.0.0')).toBe('android')
    expect(targetPlatform('1.0.1-beta.2')).toBe('android-beta')
    svc.platform.kind = 'ios'
    expect(targetPlatform('1.0.0')).toBe('ios')
    expect(targetPlatform('1.1.0-beta.1')).toBe('ios-beta')
    svc.platform.kind = 'web'
    expect(targetPlatform('1.0.0')).toBeNull()
    svc.platform.kind = 'desktop'
    svc.platform.hostedOrigin = 'https://x'
    expect(targetPlatform('1.0.0')).toBeNull()
  })
})

describe('useUpdates.check', () => {
  it('desktop betas ask the beta feed and fall back to the stable one on older servers', async () => {
    vi.stubGlobal('__APP_VERSION__', '1.1.6-beta.3')
    try {
      svc.checkUpdate.mockImplementation(async (p: string) => {
        if (p === 'desktop-beta') throw new Error('404')
        return { version: '1.1.6', url: '/descargar/windows' }
      })
      await useUpdates.getState().check()
      expect(svc.checkUpdate.mock.calls.map((c) => c[0])).toEqual(['desktop-beta', 'desktop'])
      expect(useUpdates.getState().available).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('flags a newer version and builds the absolute download URL', async () => {
    svc.checkUpdate.mockResolvedValue({ version: '99.0.0', url: '/dl/app.exe' })
    await useUpdates.getState().check()
    const s = useUpdates.getState()
    expect(svc.checkUpdate).toHaveBeenCalledWith('desktop')
    expect(s.available).toBe(true)
    expect(s.downloadUrl).toBe('https://music.example.com/dl/app.exe')
    expect(s.checked).toBe(true)
    expect(s.checking).toBe(false)
  })

  it('falls back to the last server; no server means no download URL', async () => {
    svc.checkUpdate.mockResolvedValue({ version: '99.0.0', url: '/dl/app.exe' })
    svc.session = { session: null, lastServerUrl: 'https://last.example.com' }
    await useUpdates.getState().check()
    expect(useUpdates.getState().downloadUrl).toBe('https://last.example.com/dl/app.exe')
    svc.session = { session: null, lastServerUrl: '' }
    await useUpdates.getState().check()
    expect(useUpdates.getState().downloadUrl).toBeNull()
  })

  it('stays quiet on errors and does nothing on web', async () => {
    svc.checkUpdate.mockRejectedValue(new Error('offline'))
    await useUpdates.getState().check()
    expect(useUpdates.getState()).toMatchObject({ available: false, checked: true, checking: false })
    svc.platform.kind = 'web'
    svc.checkUpdate.mockClear()
    await useUpdates.getState().check()
    expect(svc.checkUpdate).not.toHaveBeenCalled()
  })

  it('autoCheck asks again after some hours, but not during an update; a failed check does not count', async () => {
    const check = async (): Promise<void> => {
      useUpdates.getState().autoCheck()
      await vi.waitFor(() => expect(useUpdates.getState().checking).toBe(false))
    }
    svc.checkUpdate.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ version: '99.0.0', url: '/dl' })
    await check()
    expect(useUpdates.getState().available).toBe(false)
    await check()
    expect(useUpdates.getState().available).toBe(true)
    clock += 3 * 3_600_000
    await check()
    expect(svc.checkUpdate).toHaveBeenCalledTimes(2)
    clock += 2 * 3_600_000
    useUpdates.setState({ phase: 'ready' })
    await check()
    expect(svc.checkUpdate).toHaveBeenCalledTimes(2)
    useUpdates.setState({ phase: 'idle' })
    await check()
    expect(svc.checkUpdate).toHaveBeenCalledTimes(3)
  })

  it('autoCheck runs once', async () => {
    svc.checkUpdate.mockResolvedValue({ version: '0.0.0', url: '/dl' })
    useUpdates.getState().autoCheck()
    useUpdates.getState().autoCheck()
    await vi.waitFor(() => expect(useUpdates.getState().checked).toBe(true))
    useUpdates.getState().autoCheck()
    expect(svc.checkUpdate).toHaveBeenCalledTimes(1)
    expect(useUpdates.getState().available).toBe(false)
  })
})

describe('in-app update', () => {
  const SHA = 'a'.repeat(64)
  function fakeUpdater(opts: { supported?: boolean; fail?: boolean; install?: 'started' | 'needsPermission' } = {}) {
    const calls = { download: [] as unknown[], install: [] as unknown[] }
    svc.platform.selfUpdate = {
      supported: async () => opts.supported !== false,
      download: async (req, onProgress) => {
        calls.download.push(req)
        onProgress(0.5)
        expect(useUpdates.getState().progress).toBe(0.5)
        if (opts.fail) throw new Error('net')
      },
      install: async (o) => {
        calls.install.push(o ?? {})
        return opts.install ?? 'started'
      }
    }
    return calls
  }
  const ready = (sha: string | null = SHA): void =>
    useUpdates.setState({ available: true, latest: { version: '9.0.0', url: '/descargar/android', sha256: sha ?? undefined }, downloadUrl: 'https://music.example.com/descargar/android' })

  it('Android downloads in the app and opens the system installer right away', async () => {
    svc.platform.kind = 'android'
    const calls = fakeUpdater()
    ready()
    await useUpdates.getState().start()
    expect(calls.download).toEqual([{ url: 'https://music.example.com/descargar/android', sha256: SHA, version: '9.0.0' }])
    expect(calls.install).toHaveLength(1)
    expect(useUpdates.getState().phase).toBe('ready')
    expect(svc.platform.openExternal).not.toHaveBeenCalled()
  })

  it('Windows waits for the user to tap Install', async () => {
    const calls = fakeUpdater()
    ready()
    await useUpdates.getState().start()
    expect(useUpdates.getState().phase).toBe('ready')
    expect(calls.install).toHaveLength(0)
    await useUpdates.getState().start() // the button now says "Install and restart"
    expect(calls.install).toHaveLength(1)
  })

  it('falls back to opening the link without a checksum, without support or without an updater', async () => {
    ready(null)
    fakeUpdater()
    await useUpdates.getState().start()
    ready()
    fakeUpdater({ supported: false })
    await useUpdates.getState().start()
    svc.platform.selfUpdate = null
    await useUpdates.getState().start()
    expect(svc.platform.openExternal).toHaveBeenCalledTimes(3)
    expect(useUpdates.getState().phase).toBe('idle')
  })

  it('a failed download shows the error and can be retried', async () => {
    fakeUpdater({ fail: true })
    ready()
    await useUpdates.getState().start()
    expect(useUpdates.getState().phase).toBe('error')
    const calls = fakeUpdater()
    await useUpdates.getState().start()
    expect(calls.download).toHaveLength(1)
    expect(useUpdates.getState().phase).toBe('ready')
  })

  it('Android without the install permission waits, and only re-checks quietly when the app comes back', async () => {
    svc.platform.kind = 'android'
    const calls = fakeUpdater({ install: 'needsPermission' })
    ready()
    await useUpdates.getState().start()
    expect(useUpdates.getState().phase).toBe('permission')
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.waitFor(() => expect(calls.install).toHaveLength(2))
    expect(calls.install[1]).toEqual({ ask: false })
  })
})
