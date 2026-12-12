import { describe, expect, it, vi } from 'vitest'
import { ApiClient } from '@/api/client'
import { ApiError } from '@/api/errors'
import { storedSession } from '../helpers/fixtures'
import { fakeFetch, jsonResponse } from '../helpers/http'

function client(handler: Parameters<typeof fakeFetch>[0], extra: { onPasswordChangeRequired?: () => void } = {}) {
  const fetch = fakeFetch(handler)
  const session = storedSession({ expiresAt: Date.now() + 3_600_000 })
  return { fetch, api: new ApiClient({ fetch, getSession: () => session, setSession: () => undefined, ...extra }) }
}

describe('ApiClient.changePassword', () => {
  it('POSTs both passwords to /v1/me/password', async () => {
    const { api, fetch } = client(() => jsonResponse({ ok: true }))
    await api.changePassword('old-temp', 'Brand-new-77')
    expect(fetch.calls[0]!.method).toBe('POST')
    expect(new URL(fetch.calls[0]!.url).pathname).toBe('/v1/me/password')
    expect(fetch.calls[0]!.body).toEqual({ currentPassword: 'old-temp', newPassword: 'Brand-new-77' })
  })

  it('maps 401 invalid_current_password without triggering a token refresh', async () => {
    const { api, fetch } = client(() => jsonResponse({ code: 'invalid_current_password', message: 'bad' }, { status: 401 }))
    await expect(api.changePassword('x', 'Brand-new-77')).rejects.toMatchObject({ code: 'invalid_current_password' })
    expect(fetch.calls).toHaveLength(1)
  })

  it('maps 400 weak_password and same_password', async () => {
    for (const code of ['weak_password', 'same_password']) {
      const { api } = client(() => jsonResponse({ code, message: 'm' }, { status: 400 }))
      const err = await api.changePassword('a', 'b').catch((e: unknown) => e)
      expect(err).toBeInstanceOf(ApiError)
      expect((err as ApiError).code).toBe(code)
    }
  })

  it('notifies on 403 password_change_required', async () => {
    const cb = vi.fn()
    const { api } = client(() => jsonResponse({ code: 'password_change_required', message: 'm' }, { status: 403 }), { onPasswordChangeRequired: cb })
    await expect(api.request('GET', '/v1/library/tracks')).rejects.toMatchObject({ code: 'password_change_required', status: 403 })
    expect(cb).toHaveBeenCalledTimes(1)
  })

  it('a plain 403 stays "forbidden" and does not notify', async () => {
    const cb = vi.fn()
    const { api } = client(() => jsonResponse({ code: 'forbidden', message: 'no' }, { status: 403 }), { onPasswordChangeRequired: cb })
    await expect(api.request('GET', '/v1/x')).rejects.toMatchObject({ code: 'forbidden' })
    expect(cb).not.toHaveBeenCalled()
  })

  it('admin create/update send mustChangePassword', async () => {
    const { api, fetch } = client(() => jsonResponse({}))
    await api.adminCreateUser({ username: 'a', password: 'x'.repeat(10), role: 'user', mustChangePassword: false })
    await api.adminUpdateUser('u1', { password: 'y'.repeat(10), mustChangePassword: true })
    expect(fetch.calls[0]!.body).toMatchObject({ mustChangePassword: false })
    expect(fetch.calls[1]!.body).toMatchObject({ password: 'y'.repeat(10), mustChangePassword: true })
  })
})
