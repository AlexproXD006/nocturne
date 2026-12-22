import { describe, expect, it, vi } from 'vitest'
import { createSessionStore, serverFor } from '@/store/session'
import type { ServerInfo } from '@/api/types'

const INFO = { name: 'N', version: '1', apiVersion: 1, registration: 'open', capabilities: { stems: true, lyricsEditor: true, playlists: true, playlistSharing: true } } as ServerInfo
const user = (limited: boolean) => ({ id: 'u1', username: 'ana', displayName: 'ana', role: 'user', limited })
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function setup(info: ServerInfo, register: () => Response) {
  const saved: unknown[] = []
  const f = vi.fn(async (url: string | URL | Request) => (String(url).endsWith('/v1/info') ? json(info) : register()))
  const secure = { get: async () => null, set: async (_k: string, v: string) => void saved.push(v), remove: async () => undefined }
  const { useSession } = createSessionStore({ fetch: f as unknown as typeof fetch, secureStorage: secure } as never)
  return { useSession, f }
}

describe('sign-up', () => {
  it('signs in and hides what a limited account may not use', async () => {
    const { useSession } = setup(INFO, () => json({ accessToken: 'a', refreshToken: 'r', expiresIn: 60, user: user(true) }, 201))
    expect(await useSession.getState().register('https://m.example', { username: 'ana', password: 'x' })).toBe(true)
    const s = useSession.getState()
    expect(s.status).toBe('signedIn')
    expect(s.server?.capabilities).toMatchObject({ stems: false, lyricsEditor: false, playlistSharing: false, playlists: true })
  })

  it('returns false while waiting for approval and stays signed out', async () => {
    const { useSession } = setup({ ...INFO, registration: 'approval' }, () => json({ status: 'pending' }, 202))
    expect(await useSession.getState().register('https://m.example', { username: 'ana', password: 'x' })).toBe(false)
    expect(useSession.getState().session).toBeNull()
  })

  it('does not even try when sign-up is closed or the server is older', async () => {
    for (const registration of ['closed', undefined] as const) {
      const { useSession, f } = setup({ ...INFO, registration }, () => json({}))
      await expect(useSession.getState().register('https://m.example', { username: 'ana', password: 'x' })).rejects.toThrow()
      expect(f).toHaveBeenCalledTimes(1)
    }
  })

  it('leaves the server as it is for trusted accounts', () => {
    expect(serverFor(INFO, false)).toBe(INFO)
    expect(serverFor(null, true)).toBeNull()
  })
})
