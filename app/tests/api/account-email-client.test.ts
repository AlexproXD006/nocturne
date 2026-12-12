import { describe, expect, it } from 'vitest'
import { ApiClient, ServerApi } from '@/api/client'
import { storedSession } from '../helpers/fixtures'
import { fakeFetch, jsonResponse } from '../helpers/http'

function client(handler: Parameters<typeof fakeFetch>[0]) {
  const fetch = fakeFetch(handler)
  const session = storedSession({ expiresAt: Date.now() + 3_600_000 })
  return { fetch, api: new ApiClient({ fetch, getSession: () => session, setSession: () => undefined }) }
}

describe('account e-mail client calls', () => {
  it('updateMe PATCHes /v1/me with e-mail + current password', async () => {
    const { api, fetch } = client(() => jsonResponse({ ok: true, user: { id: 'u', username: 'a', displayName: 'A', email: 'a@x.es' } }))
    const r = await api.updateMe({ email: 'a@x.es', currentPassword: 'pw-123456', language: 'es' })
    expect(fetch.calls[0]!.method).toBe('PATCH')
    expect(new URL(fetch.calls[0]!.url).pathname).toBe('/v1/me')
    expect(fetch.calls[0]!.body).toEqual({ email: 'a@x.es', currentPassword: 'pw-123456', language: 'es' })
    expect(r.user.email).toBe('a@x.es')
  })

  it('maps email_taken / invalid_email server codes', async () => {
    for (const [code, status] of [['email_taken', 409], ['invalid_email', 400]] as const) {
      const { api } = client(() => jsonResponse({ code, message: 'm' }, { status }))
      await expect(api.updateMe({ email: 'x', currentPassword: 'p' })).rejects.toMatchObject({ code })
    }
  })

  it('forgotPassword POSTs the login unauthenticated and resolves on 202', async () => {
    const fetch = fakeFetch(() => jsonResponse({ ok: true }, { status: 202 }))
    await ServerApi.forgotPassword('https://music.example.com', '  ana  ', fetch)
    expect(fetch.calls[0]!.method).toBe('POST')
    expect(fetch.calls[0]!.url).toBe('https://music.example.com/v1/auth/forgot-password')
    expect(fetch.calls[0]!.body).toEqual({ login: 'ana' })
    expect(fetch.calls[0]!.headers.Authorization ?? fetch.calls[0]!.headers.authorization).toBeUndefined()
  })

  it('admin create/update pass e-mail options through and return the mail result', async () => {
    const { api, fetch } = client(() => jsonResponse({ id: 'u', username: 'ana', displayName: 'ana', role: 'user', createdAt: 'x', welcomeEmail: { sent: false, error: 'not_configured' } }, { status: 201 }))
    const r = await api.adminCreateUser({ username: 'ana', password: 'temporary-pass1', role: 'user', email: 'a@x.es', sendWelcomeEmail: true })
    expect(fetch.calls[0]!.body).toMatchObject({ email: 'a@x.es', sendWelcomeEmail: true })
    expect(r.welcomeEmail).toEqual({ sent: false, error: 'not_configured' })
  })
})
