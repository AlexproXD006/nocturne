import { describe, expect, it, vi } from 'vitest'
import { ApiClient, type StoredSession } from '@/api/client'
import { storedSession } from '../helpers/fixtures'
import { fakeFetch, jsonResponse, type FakeFetch } from '../helpers/http'

const NOW = 1_000_000
function client(f: FakeFetch): ApiClient {
  const session: { current: StoredSession | null } = { current: storedSession({ expiresAt: NOW + 3_600_000 }) }
  return new ApiClient({ getSession: () => session.current, setSession: vi.fn(), fetch: f, now: () => NOW })
}

describe('trackShareLink', () => {
  it('GETs the authenticated share-link endpoint with an encoded id', async () => {
    const f = fakeFetch(() => jsonResponse({ found: true, url: 'https://song.link/s/x' }))
    const r = await client(f).trackShareLink('a b')
    expect(r).toEqual({ found: true, url: 'https://song.link/s/x' })
    expect(f.calls[0]).toMatchObject({ method: 'GET', url: 'https://music.example.com/v1/tracks/a%20b/share-link' })
    expect(f.calls[0]!.headers.Authorization).toBe('Bearer access-1')
  })
})
