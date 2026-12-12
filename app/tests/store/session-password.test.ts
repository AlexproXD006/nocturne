import { describe, expect, it, vi } from 'vitest'
import { createSessionStore, mustChangePassword } from '@/store/session'
import type { SecureStorage } from '@/platform'
import { storedSession, wireSession } from '../helpers/fixtures'
import { emptyResponse, fakeFetch, jsonResponse } from '../helpers/http'

const SERVER = 'https://music.example.com'
const INFO = { name: 'Nocturne', version: '1.1.2', apiVersion: 1 as const }
const USER = { id: 'u1', username: 'demo', displayName: 'Demo' }

function secureWith(initial?: unknown): SecureStorage {
  const data = new Map<string, string>()
  if (initial) data.set('session', JSON.stringify(initial))
  return {
    get: async (k) => data.get(k) ?? null,
    set: async (k, v) => void data.set(k, v),
    delete: async (k) => void data.delete(k)
  }
}

function setup(opts: { meFlag?: boolean; stored?: boolean; flaggedLogin?: boolean } = {}) {
  const fetch = fakeFetch((c) => {
    const path = new URL(c.url).pathname
    if (path === '/v1/info') return jsonResponse(INFO)
    if (path === '/v1/me') return jsonResponse({ ...USER, mustChangePassword: opts.meFlag === true })
    if (path === '/v1/auth/login') return jsonResponse(wireSession({ user: { ...USER, mustChangePassword: opts.flaggedLogin === true } }))
    if (path === '/v1/me/password') return jsonResponse({ ok: true, user: { ...USER, mustChangePassword: false } })
    if (path === '/v1/library/tracks') return jsonResponse({ code: 'password_change_required', message: 'change it' }, { status: 403 })
    if (path === '/v1/auth/logout') return emptyResponse()
    throw new Error(`unrouted ${path}`)
  })
  const secure = secureWith(opts.stored ? storedSession({ serverUrl: SERVER, expiresAt: Date.now() + 3_600_000 }) : undefined)
  const { useSession, api } = createSessionStore({ secure, fetch, now: () => Date.now() })
  return { fetch, useSession, api, s: () => useSession.getState() }
}

describe('mandatory password change gate', () => {
  it('flags the session after a login that reports mustChangePassword', async () => {
    const { s } = setup({ flaggedLogin: true })
    await s().login(SERVER, 'demo', 'temp')
    expect(s().status).toBe('signedIn')
    expect(mustChangePassword(s())).toBe(true)
  })

  it('does not flag a normal login', async () => {
    const { s } = setup()
    await s().login(SERVER, 'demo', 'pw')
    expect(mustChangePassword(s())).toBe(false)
  })

  it('picks the flag up from /v1/me when restoring a stored session', async () => {
    const { s } = setup({ stored: true, meFlag: true })
    await s().restore()
    expect(mustChangePassword(s())).toBe(true)
  })

  it('any 403 password_change_required routes to the gate', async () => {
    const { s, api } = setup({ stored: true })
    await s().restore()
    expect(mustChangePassword(s())).toBe(false)
    await expect(api.request('GET', '/v1/library/tracks')).rejects.toMatchObject({ code: 'password_change_required' })
    expect(mustChangePassword(s())).toBe(true)
  })

  it('changePassword posts the passwords, keeps the session and clears the flag', async () => {
    const { s, fetch } = setup({ flaggedLogin: true })
    await s().login(SERVER, 'demo', 'temp')
    await s().changePassword('temp', 'Brand-new-77')
    const call = fetch.calls.find((c) => c.url.endsWith('/v1/me/password'))!
    expect(call.method).toBe('POST')
    expect(call.body).toEqual({ currentPassword: 'temp', newPassword: 'Brand-new-77' })
    expect(s().status).toBe('signedIn')
    expect(mustChangePassword(s())).toBe(false)
  })

  it('keeps the flag when the change fails', async () => {
    const { s, api } = setup({ flaggedLogin: true })
    await s().login(SERVER, 'demo', 'temp')
    vi.spyOn(api, 'changePassword').mockRejectedValue(new Error('nope'))
    await expect(s().changePassword('x', 'y')).rejects.toThrow('nope')
    expect(mustChangePassword(s())).toBe(true)
  })
})
