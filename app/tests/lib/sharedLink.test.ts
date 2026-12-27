import { describe, expect, it, vi } from 'vitest'
import { sharedTokenOf, takeSharedToken } from '@/lib/sharedLink'

const TOKEN = 'Ab3_-'.repeat(5)

describe('public playlist link', () => {
  it('accepts only well-formed tokens', () => {
    expect(sharedTokenOf(`?lista=${TOKEN}`)).toBe(TOKEN)
    expect(sharedTokenOf(`?amigo=${TOKEN}`, 'amigo')).toBe(TOKEN)
    expect(sharedTokenOf(`?amigo=${TOKEN}`)).toBeNull()
    for (const q of ['', '?lista=', '?lista=short', '?lista=../../admin/users/12345', `?other=${TOKEN}`]) expect(sharedTokenOf(q)).toBeNull()
  })

  it('takes the token out of the address bar and keeps the rest', () => {
    const replaceState = vi.fn()
    const loc = { search: `?a=1&lista=${TOKEN}`, pathname: '/app/', hash: '#x' } as Location
    expect(takeSharedToken('lista', loc, { state: null, replaceState } as unknown as History)).toBe(TOKEN)
    expect(replaceState).toHaveBeenCalledWith(null, '', '/app/?a=1#x')
    replaceState.mockClear()
    expect(takeSharedToken('lista', { search: '?a=1', pathname: '/app/', hash: '' } as Location, { state: null, replaceState } as unknown as History)).toBeNull()
    expect(replaceState).not.toHaveBeenCalled()
  })
})
