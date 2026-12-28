import { describe, expect, it, vi } from 'vitest'
import { openingPage } from '@/lib/pageLink'

const open = (search: string): string => {
  const history = { state: null, replaceState: vi.fn() }
  openingPage.readAddress({ search, pathname: '/app/', hash: '' } as Location, history as unknown as History)
  return history.replaceState.mock.calls[0]?.[2] ?? 'untouched'
}

describe('the page the web player is opened at', () => {
  it('is taken once, and out of the address', () => {
    expect(open('?ir=tu-musica&juntos=abcdefgh')).toBe('/app/?juntos=abcdefgh')
    expect(openingPage.take()).toEqual({ name: 'uploads' })
    expect(openingPage.take()).toBeNull()
  })

  it('is the conversation of a notification, while somebody is still signed in', () => {
    expect(open('?chat=u_1-A&x=1')).toBe('/app/?x=1')
    openingPage.forgetChat()
    expect(openingPage.take()).toBeNull()
    open('?chat=u_1-A')
    expect(openingPage.take()).toEqual({ name: 'chat', id: 'u_1-A' })
    expect(open('?chat=../x')).toBe('/app/')
    expect(openingPage.take()).toBeNull()
    open('?ir=tu-musica')
    openingPage.forgetChat()
    expect(openingPage.take()).toEqual({ name: 'uploads' })
  })

  it('is nothing for an address that names none we know', () => {
    expect(open('')).toBe('untouched')
    expect(openingPage.take()).toBeNull()
    for (const name of ['admin', 'constructor', '__proto__', '']) {
      expect(open(`?ir=${name}`)).toBe('/app/')
      expect(openingPage.take()).toBeNull()
    }
  })
})
