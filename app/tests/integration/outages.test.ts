// The app never locks you out: whatever stands between it and the server, the account stays.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSessionStore, type SessionDeps } from '@/store/session'
import type { NativeAuth, NativeRefresh, NativeTokens } from '@/platform/nativePlayerTypes'
import { createConnectivityStore } from '@/store/connectivity'
import type { StoredSession } from '@/api/client'
import { ApiError } from '@/api/errors'
import type { SecureStorage } from '@/platform'
import { storedSession, wireSession } from '../helpers/fixtures'
import { emptyResponse, fakeFetch, hangUntilAbort, jsonResponse, textResponse, type Call, type FakeFetch } from '../helpers/http'

const SERVER = 'https://music.example.com'
const NOW = 5_000_000
const INFO = { name: 'Nocturne', version: '1.0.0', apiVersion: 1 as const, capabilities: { lyrics: true } }
const USER = { id: 'u1', username: 'demo', displayName: 'Demo', email: 'demo@example.invalid' }

class MemorySecure implements SecureStorage {
  data = new Map<string, string>()
  async get(key: string): Promise<string | null> {
    return this.data.get(key) ?? null
  }
  async set(key: string, value: string): Promise<void> {
    this.data.set(key, value)
  }
  async delete(key: string): Promise<void> {
    this.data.delete(key)
  }
}

/** What answers instead of the server. */
type Fault = (c: Call) => Response | Promise<Response>
const html = (status: number): Fault => () => textResponse('<html>blocked</html>', { status })
const FAULTS: [string, Fault][] = [
  ['no network', () => { throw new TypeError('Failed to fetch') }],
  ['timeout', (c) => hangUntilAbort(c.signal)],
  ['502 HTML', html(502)],
  ['200 HTML', html(200)],
  ['403 HTML', html(403)],
  ['401 HTML', html(401)],
  ['400 HTML', html(400)]
]

interface Net {
  fault: Fault | null
  refresh: Fault | null
  me: Fault | null
  user: typeof USER
  fetch: FakeFetch
}

/** A healthy server; `net.fault` replaces every answer, `net.refresh` only the refresh one. */
function makeNet(): Net {
  const net: Net = {
    fault: null,
    refresh: null,
    me: null,
    user: USER,
    fetch: fakeFetch((c) => {
      if (net.fault) return net.fault(c)
      const path = new URL(c.url).pathname
      if (path === '/v1/info') return jsonResponse(INFO)
      if (path === '/v1/me') return net.me ? net.me(c) : jsonResponse(net.user)
      if (path === '/v1/auth/refresh') {
        return net.refresh ? net.refresh(c) : jsonResponse(wireSession({ accessToken: 'refreshed', refreshToken: 'refresh-2', user: net.user }))
      }
      if (path === '/v1/auth/login') return jsonResponse(wireSession({ accessToken: 'login-access', refreshToken: 'login-refresh', user: net.user }))
      if (path === '/v1/auth/logout') return emptyResponse()
      return jsonResponse({ ok: true })
    })
  }
  return net
}

const refused = (reason?: string, code = 'token_expired'): Fault => () =>
  jsonResponse({ code, message: 'Session expired or revoked.', ...(reason ? { reason } : {}) }, { status: 401 })

function app(net: ReturnType<typeof makeNet>, secure: MemorySecure, extra: Partial<SessionDeps> = {}) {
  const connectivity = createConnectivityStore({ browserOnline: () => true, ping: () => api.ping() })
  const { useSession, api } = createSessionStore({
    secure,
    fetch: net.fetch,
    now: () => NOW,
    onResult: (err) => connectivity.getState().report(err),
    ...extra
  })
  useSession.subscribe((s) => connectivity.getState().setSessionUsable(s.ended === null))
  return { s: () => useSession.getState(), api, online: () => connectivity.getState().online, useSession }
}

const HOSTED: Partial<SessionDeps> = { cookieSession: true, hostedOrigin: SERVER }

/** A device where the account has been used before. */
function device(hosted: boolean, over: Partial<StoredSession> = {}): MemorySecure {
  const secure = new MemorySecure()
  if (hosted) {
    localStorage.setItem('nocturne.profile', JSON.stringify({ serverUrl: SERVER, user: { id: 'u1', username: 'demo', displayName: 'Demo' } }))
  } else {
    secure.data.set('session', JSON.stringify(storedSession({ serverUrl: SERVER, expiresAt: NOW + 3_600_000, user: USER, ...over })))
  }
  return secure
}

const savedProfile = (hosted: boolean, secure: MemorySecure): { user: { id: string }; ended?: string } =>
  JSON.parse((hosted ? localStorage.getItem('nocturne.profile') : secure.data.get('session'))!)

async function run<T>(p: Promise<T>, ms = 60_000): Promise<T> {
  const settled = p.then((v) => () => v, (e: unknown) => () => { throw e })
  await vi.advanceTimersByTimeAsync(ms)
  return (await settled)()
}

beforeEach(() => {
  localStorage.clear()
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe.each([
  ['app', false],
  ['hosted web', true]
])('outage table (%s)', (_mode, hosted) => {
  const extra = hosted ? HOSTED : {}

  it.each(FAULTS)('%s: stays signed in, keeps the profile, goes offline and comes back', async (_name, fault) => {
    const net = makeNet()
    const secure = device(hosted)
    net.fault = fault
    const a = app(net, secure, extra)
    await run(a.s().restore())
    expect(a.s().status).toBe('signedIn')
    expect(a.s().ended).toBeNull()
    expect(a.s().session!.user.id).toBe('u1')
    expect(savedProfile(hosted, secure).user.id).toBe('u1')
    expect(a.online()).toBe(false)

    net.fault = null
    await vi.advanceTimersByTimeAsync(40_000)
    expect(a.online()).toBe(true)
    await expect(run(a.api.me(), 100)).resolves.toMatchObject({ id: 'u1' })
    expect(a.s().status).toBe('signedIn')
  })

  it.each(FAULTS)('%s while the access token is expired: the session is not touched', async (_name, fault) => {
    const net = makeNet()
    const secure = device(hosted, { expiresAt: NOW - 1 })
    net.fault = fault
    const a = app(net, secure, extra)
    await run(a.s().restore())
    expect(a.s()).toMatchObject({ status: 'signedIn', ended: null })
    expect(a.online()).toBe(false)
  })
})

describe('the server ends the session', () => {
  it.each([
    ['reuse', 'security'],
    ['superseded', 'security'],
    ['password_change', 'password'],
    ['password_reset', 'password'],
    ['logout', 'signedOutElsewhere'],
    ['disabled', 'disabled'],
    [undefined, 'expired'],
    ['something new', 'expired']
  ])('reason %s: ended as %s, profile kept, no more requests, same after reopening', async (reason, end) => {
    const net = makeNet()
    const secure = device(false, { expiresAt: NOW - 1 })
    net.refresh = refused(reason)
    const a = app(net, secure)
    await run(a.s().restore())
    expect(a.s()).toMatchObject({ status: 'signedIn', ended: end })
    expect(a.s().session).toMatchObject({ accessToken: '', refreshToken: '', expiresAt: 0, serverUrl: SERVER, user: USER })
    expect(a.online()).toBe(false)
    expect(savedProfile(false, secure)).toMatchObject({ ended: end, user: { id: 'u1' } })

    const before = net.fetch.calls.length
    await expect(a.api.me()).rejects.toMatchObject({ code: 'unauthorized', message: 'Your session has ended. Sign in again.' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(net.fetch.calls).toHaveLength(before)

    const reopened = app(net, secure)
    await run(reopened.s().restore())
    expect(reopened.s()).toMatchObject({ status: 'signedIn', ended: end })
    expect(reopened.s().server).toEqual(a.s().server)
    expect(net.fetch.calls).toHaveLength(before)
    expect(reopened.online()).toBe(false)
  })

  it.each(['token_expired', 'session_revoked', 'account_disabled', 'unauthorized'])('code %s from the refresh ends it', async (code) => {
    const net = makeNet()
    net.refresh = refused(undefined, code)
    const a = app(net, device(false, { expiresAt: NOW - 1 }))
    await run(a.s().restore())
    expect(a.s().ended).toBe(code === 'account_disabled' ? 'disabled' : 'expired')
  })

  it('an unexplained refusal from Nocturne (403) does not end it', async () => {
    const net = makeNet()
    net.refresh = () => jsonResponse({ code: 'forbidden', message: 'no' }, { status: 403 })
    const a = app(net, device(false, { expiresAt: NOW - 1 }))
    await run(a.s().restore())
    expect(a.s()).toMatchObject({ status: 'signedIn', ended: null })
  })

  it('hosted web without a cookie: ended with a profile, the sign-in screen without one', async () => {
    const net = makeNet()
    net.refresh = () => jsonResponse({ code: 'bad_request', message: 'refreshToken is required.' }, { status: 400 })
    const withProfile = app(net, device(true), HOSTED)
    await run(withProfile.s().restore())
    expect(withProfile.s()).toMatchObject({ status: 'signedIn', ended: 'expired' })
    expect(savedProfile(true, new MemorySecure()).ended).toBe('expired')

    localStorage.clear()
    const fresh = app(net, new MemorySecure(), HOSTED)
    await run(fresh.s().restore())
    expect(fresh.s()).toMatchObject({ status: 'signedOut', restoreError: null })
  })

  it('hosted web without a profile and something else answering: sign-in screen with the reason', async () => {
    const net = makeNet()
    net.fault = html(401)
    const a = app(net, new MemorySecure(), HOSTED)
    await run(a.s().restore())
    expect(a.s().status).toBe('signedOut')
    expect(a.s().restoreError).toBe('That answer did not come from your server. The network may be blocking it.')
  })

  it('hosted web keeps the profile without the e-mail, and logging out forgets it', async () => {
    const net = makeNet()
    const a = app(net, new MemorySecure(), HOSTED)
    await run(a.s().login('', 'demo', 'pw'))
    const saved = localStorage.getItem('nocturne.profile')!
    expect(saved).toContain('"u1"')
    expect(saved).not.toContain('example.invalid')
    await run(a.s().logout())
    expect(a.s().status).toBe('signedOut')
    expect(localStorage.getItem('nocturne.profile')).toBeNull()
    expect(localStorage.getItem('nocturne.serverInfo')).toBeNull()
  })

  it('signing in again clears it and brings the app back online', async () => {
    const net = makeNet()
    net.refresh = refused('password_reset')
    const a = app(net, device(false, { expiresAt: NOW - 1 }))
    await run(a.s().restore())
    a.s().openLogin()
    expect(a.s().loginOpen).toBe(true)
    await run(a.s().login(SERVER, 'demo', 'new'), 100)
    expect(a.s()).toMatchObject({ status: 'signedIn', ended: null, loginOpen: false })
    expect(a.online()).toBe(true)
  })

  it('signing in again is a single step: never signed in with empty keys and nothing ended', async () => {
    const net = makeNet()
    net.refresh = refused()
    const a = app(net, device(false, { expiresAt: NOW - 1 }))
    await run(a.s().restore())
    const bad: unknown[] = []
    a.useSession.subscribe((s) => {
      if (s.status === 'signedIn' && s.ended === null && s.session?.accessToken === '') bad.push(s)
    })
    await run(a.s().login(SERVER, 'demo', 'pw'), 100)
    expect(a.s().session!.accessToken).toBe('login-access')
    expect(bad).toEqual([])
  })

  it('signing out of an ended session needs no network and reaches the sign-in screen', async () => {
    const net = makeNet()
    net.refresh = refused()
    const secure = device(false, { expiresAt: NOW - 1 })
    const a = app(net, secure)
    await run(a.s().restore())
    const before = net.fetch.calls.length
    await run(a.s().logout(), 100)
    expect(a.s()).toMatchObject({ status: 'signedOut', session: null, ended: null })
    expect(secure.data.has('session')).toBe(false)
    expect(net.fetch.calls).toHaveLength(before)
  })

  it('a refresh that answers after signing out does not bring the session back', async () => {
    const net = makeNet()
    let answer = (_r: Response): void => undefined
    net.refresh = () => new Promise<Response>((resolve) => (answer = resolve))
    const a = app(net, device(false))
    await a.s().setSession(storedSession({ serverUrl: SERVER }))
    const late = a.api.refresh().catch((e: unknown) => e)
    await a.s().setSession(null)
    answer(jsonResponse(wireSession({ accessToken: 'late' })))
    await run(late, 100)
    expect(a.s()).toMatchObject({ status: 'signedOut', session: null })
  })

  it('the server description survives an offline start', async () => {
    const net = makeNet()
    const secure = device(false)
    const first = app(net, secure)
    await run(first.s().restore())
    net.fault = () => { throw new TypeError('offline') }
    const second = app(net, secure)
    await run(second.s().restore())
    expect(second.s().server).toEqual(INFO)
  })
})

describe('the secure store cannot be read', () => {
  it.each([
    ['throws', async (): Promise<string | null> => { throw new Error('keychain locked') }],
    ['gives nothing', async (): Promise<string | null> => null]
  ])('when it %s: opens on the profile, writes nothing, and recovers at the next start', async (_name, broken) => {
    const net = makeNet()
    const secure = device(false)
    // A first start on this version keeps the profile.
    await run(app(net, secure).s().restore())
    const profile = localStorage.getItem('nocturne.profile')!
    expect(profile).toContain('"u1"')
    expect(profile).not.toContain('example.invalid')
    expect(profile).not.toContain('access')
    localStorage.setItem('nocturne.server', JSON.stringify(SERVER))
    const stored = secure.data.get('session')

    const get = secure.get.bind(secure)
    secure.get = broken
    const set = vi.spyOn(secure, 'set')
    const remove = vi.spyOn(secure, 'delete')
    const locked = app(net, secure)
    await run(locked.s().restore())
    expect(locked.s()).toMatchObject({ status: 'signedIn', ended: 'expired', session: { accessToken: '', refreshToken: '', user: { id: 'u1' } } })
    expect(set).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    expect(secure.data.get('session')).toBe(stored)

    secure.get = get
    const back = app(net, secure)
    await run(back.s().restore())
    expect(back.s()).toMatchObject({ status: 'signedIn', ended: null, session: { accessToken: 'access-1' } })
  })

  it('a new session keeps the profile, and signing out forgets it', async () => {
    const a = app(makeNet(), new MemorySecure())
    await run(a.s().login(SERVER, 'demo', 'pw'), 100)
    expect(localStorage.getItem('nocturne.profile')).toContain('"u1"')
    await run(a.s().logout(), 100)
    expect(localStorage.getItem('nocturne.profile')).toBeNull()

    localStorage.setItem('nocturne.server', JSON.stringify(SERVER))
    const reopened = app(makeNet(), new MemorySecure())
    await run(reopened.s().restore())
    expect(reopened.s().status).toBe('signedOut')
  })

  it('a native side that fails to answer is not handed the stored keys', async () => {
    const secure = device(false)
    const auth = { get: async (): Promise<NativeTokens | null> => { throw new Error('plugin') }, set: vi.fn(async () => undefined), refresh: vi.fn(), on: () => () => undefined }
    const a = app(makeNet(), secure, { nativeAuth: auth })
    await run(a.s().restore())
    expect(a.s()).toMatchObject({ status: 'signedIn', ended: null })
    expect(auth.set).not.toHaveBeenCalled()
  })
})

describe('what the server says about itself', () => {
  const full = (): void => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })
  }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('is used even when it cannot be stored, after a check', async () => {
    const secure = device(false)
    full()
    const a = app(makeNet(), secure)
    await run(a.s().restore())
    expect(a.s().server).toEqual(INFO)
  })

  it('is used even when it cannot be stored, after signing in with the cookie', async () => {
    full()
    const a = app(makeNet(), new MemorySecure(), HOSTED)
    await run(a.s().restore())
    expect(a.s()).toMatchObject({ status: 'signedIn', server: INFO })
  })

  it('is asked again once after a failed check, and later only when it is old', async () => {
    let clock = NOW
    const net = makeNet()
    const secure = device(false, { expiresAt: NOW + 24 * 3_600_000 })
    net.fault = () => { throw new TypeError('offline') }
    const a = app(net, secure, { now: () => clock })
    await run(a.s().restore())
    expect(a.s().server).toBeNull()

    net.fault = null
    await vi.advanceTimersByTimeAsync(40_000)
    const asked = (): number => net.fetch.calls.filter((c) => c.url.endsWith('/v1/me')).length
    const before = asked()
    await run(Promise.all([a.s().revalidate(), a.s().revalidate()]), 100)
    expect(asked()).toBe(before + 1)
    expect(a.s().server).toEqual(INFO)
    await run(a.s().revalidate(), 100)
    expect(asked()).toBe(before + 1)
    clock += 31 * 60_000
    await run(a.s().revalidate(), 100)
    expect(asked()).toBe(before + 2)
  })

  it('is not asked with the session ended or signed out', async () => {
    const net = makeNet()
    net.refresh = refused()
    const a = app(net, device(false, { expiresAt: NOW - 1 }))
    await run(a.s().restore())
    const before = net.fetch.calls.length
    await run(a.s().revalidate(), 100)
    await run(a.s().logout(), 100)
    await run(a.s().revalidate(), 100)
    expect(net.fetch.calls).toHaveLength(before)
  })
})

describe('saving the new key', () => {
  it('does not use it until it is stored', async () => {
    const net = makeNet()
    const secure = device(false, { expiresAt: NOW - 1 })
    let release = (): void => undefined
    const gate = new Promise<void>((r) => (release = r))
    const write = secure.set.bind(secure)
    secure.set = async (k, v) => {
      await gate
      return write(k, v)
    }
    const a = app(net, secure)
    await a.s().setSession(null).catch(() => undefined)
    void a.s().setSession(storedSession({ serverUrl: SERVER, expiresAt: NOW - 1 }))
    const me = a.api.me()
    await vi.advanceTimersByTimeAsync(100)
    expect(net.fetch.calls.map((c) => new URL(c.url).pathname)).toEqual(['/v1/auth/refresh'])
    release()
    await run(me, 100)
    expect(net.fetch.calls.map((c) => new URL(c.url).pathname)).toEqual(['/v1/auth/refresh', '/v1/me'])
    expect(savedProfile(false, secure)).toMatchObject({ refreshToken: 'refresh-2' })
  })

  it('gives up waiting after 3 s', async () => {
    const net = makeNet()
    const secure = device(false)
    secure.set = () => new Promise<void>(() => undefined)
    const a = app(net, secure)
    void a.s().setSession(storedSession({ serverUrl: SERVER, expiresAt: NOW - 1 }))
    const me = a.api.me()
    await vi.advanceTimersByTimeAsync(2900)
    expect(net.fetch.calls).toHaveLength(1)
    await run(me, 200)
    expect(net.fetch.calls).toHaveLength(2)
  })

  it('retries a failed write at 200 ms and at 1 s', async () => {
    const secure = new MemorySecure()
    const write = secure.set.bind(secure)
    let failures = 2
    let attempts = 0
    secure.set = async (k, v) => {
      attempts++
      if (failures-- > 0) throw new Error('disk full')
      return write(k, v)
    }
    const a = app(makeNet(), secure)
    let done = false
    void a.s().setSession(storedSession({ serverUrl: SERVER })).then(() => (done = true))
    await vi.advanceTimersByTimeAsync(200)
    expect(attempts).toBe(2)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(attempts).toBe(3)
    expect(done).toBe(true)
    expect(secure.data.has('session')).toBe(true)
  })

  it('survives storage that always fails', async () => {
    const secure = new MemorySecure()
    secure.set = async () => {
      throw new Error('disk full')
    }
    const a = app(makeNet(), secure)
    await expect(run(a.s().setSession(storedSession({ serverUrl: SERVER })), 2000)).resolves.toBeUndefined()
    expect(a.s().status).toBe('signedIn')
  })
})

describe('Android: the native side owns the key', () => {
  const tokens = (over: Partial<NativeTokens> = {}): NativeTokens => ({
    serverUrl: SERVER, accessToken: 'native-access', refreshToken: 'native-refresh', expiresAt: NOW + 3_600_000, userId: 'u1', ...over
  })

  function native(held: NativeTokens | null, result: () => Promise<NativeRefresh> = async () => ({ tokens: tokens({ accessToken: 'native-2' }) })) {
    let listener: Parameters<NativeAuth['on']>[0] = () => undefined
    const auth = {
      held,
      sets: [] as (NativeTokens | null)[],
      get: async () => auth.held,
      set: async (t: NativeTokens | null) => {
        auth.sets.push(t)
        auth.held = t
      },
      refresh: vi.fn(result),
      on: (l: Parameters<NativeAuth['on']>[0]) => {
        listener = l
        return () => undefined
      },
      emit: (e: Parameters<Parameters<NativeAuth['on']>[0]>[0]) => listener(e)
    }
    return auth
  }

  const refreshCalls = (net: ReturnType<typeof makeNet>): number => net.fetch.calls.filter((c) => c.url.endsWith('/v1/auth/refresh')).length

  it('its keys win at start, nothing is cleared and JS never calls refresh', async () => {
    const net = makeNet()
    const auth = native(tokens())
    let calls = 0
    net.me = () => (calls++ === 0 ? refused()({} as Call) : jsonResponse(USER))
    const a = app(net, device(false), { nativeAuth: auth })
    await run(a.s().restore())
    expect(auth.refresh).toHaveBeenCalledTimes(1)
    expect(refreshCalls(net)).toBe(0)
    expect(auth.sets).toEqual([])
    expect(a.s().session!.accessToken).toBe('native-2')
  })

  it('receives the stored keys when it has none', async () => {
    const auth = native(null)
    const a = app(makeNet(), device(false), { nativeAuth: auth })
    await run(a.s().restore())
    expect(auth.sets).toHaveLength(1)
    expect(auth.sets[0]).toMatchObject({ accessToken: 'access-1', refreshToken: 'refresh-1', userId: 'u1' })
  })

  it('brings back a lost profile', async () => {
    const secure = new MemorySecure()
    const auth = native(tokens({ profile: JSON.stringify(USER) }))
    const a = app(makeNet(), secure, { nativeAuth: auth })
    await run(a.s().restore())
    expect(a.s()).toMatchObject({ status: 'signedIn', session: { accessToken: 'native-access', user: { id: 'u1' } } })
    expect(savedProfile(false, secure).user.id).toBe('u1')
  })

  it('does not wait more than 1.5 s for it, and hands nothing over', async () => {
    const auth = native(null)
    auth.get = () => new Promise<NativeTokens | null>(() => undefined)
    const a = app(makeNet(), device(false), { nativeAuth: auth })
    const p = a.s().restore()
    await vi.advanceTimersByTimeAsync(1500)
    expect(a.s().status).toBe('signedIn')
    await run(p, 100)
    expect(auth.sets).toEqual([])
  })

  it('unreachable server during its refresh changes nothing', async () => {
    const auth = native(tokens({ expiresAt: NOW - 1 }), async () => {
      throw new ApiError('network', 'down')
    })
    const net = makeNet()
    net.fault = () => { throw new TypeError('offline') }
    const a = app(net, device(false), { nativeAuth: auth })
    await run(a.s().restore())
    expect(a.s()).toMatchObject({ status: 'signedIn', ended: null })
    expect(a.online()).toBe(false)
  })

  it('an ended answer or event ends the session', async () => {
    const auth = native(tokens({ expiresAt: NOW - 1 }), async () => ({ ended: 'reuse' }))
    const a = app(makeNet(), device(false), { nativeAuth: auth })
    await run(a.s().restore())
    expect(a.s().ended).toBe('security')

    const other = native(tokens())
    const b = app(makeNet(), device(false), { nativeAuth: other })
    await run(b.s().restore())
    other.emit({ type: 'ended', reason: 'logout' })
    expect(b.s().ended).toBe('signedOutElsewhere')
  })

  it('is told at sign-in and at sign-out only, and its new keys are adopted', async () => {
    const auth = native(null)
    const a = app(makeNet(), new MemorySecure(), { nativeAuth: auth })
    await run(a.s().restore())
    expect(auth.sets).toEqual([])
    await run(a.s().login(SERVER, 'demo', 'pw'), 100)
    expect(auth.sets).toHaveLength(1)
    expect(JSON.parse(auth.sets[0]!.profile!)).toMatchObject({ id: 'u1' })
    auth.emit({ type: 'tokens', tokens: tokens({ accessToken: 'rotated' }) })
    expect(a.s().session!.accessToken).toBe('rotated')
    await run(a.s().logout(), 100)
    expect(auth.sets.at(-1)).toBeNull()
  })
})
