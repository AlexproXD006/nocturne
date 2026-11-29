import { describe, expect, it } from 'vitest'
import { canFetchShareLink, canNativeShareText, shareUrlOf, songShareText } from '@/lib/shareText'
import { setLanguagePref } from '@/i18n'

describe('songShareText', () => {
  it('es: "Escucha «Título» de Artista: <link>"', () => {
    setLanguagePref('es')
    expect(songShareText('Noche', 'Luna', 'https://song.link/s/x')).toBe('Escucha «Noche» de Luna: https://song.link/s/x')
    expect(songShareText('Noche', '', 'https://song.link/s/x')).toBe('Escucha «Noche»: https://song.link/s/x')
  })
  it('en phrasing', () => {
    setLanguagePref('en')
    expect(songShareText('Night', 'Moon', 'https://x.test/a')).toBe('Listen to “Night” by Moon: https://x.test/a')
    setLanguagePref('es')
  })
  it('without a link shares only "Título – Artista"', () => {
    expect(songShareText('Noche', 'Luna', null)).toBe('Noche – Luna')
    expect(songShareText('Noche', '', undefined)).toBe('Noche')
  })
})

describe('shareUrlOf', () => {
  it('accepts only https links of found results', () => {
    expect(shareUrlOf({ found: true, url: 'https://song.link/s/x' })).toBe('https://song.link/s/x')
    expect(shareUrlOf({ found: true, spotifyUrl: 'https://open.spotify.com/track/a' })).toBe('https://open.spotify.com/track/a')
    expect(shareUrlOf({ found: false })).toBeNull()
    expect(shareUrlOf({ found: true, url: 'http://insecure' })).toBeNull()
    expect(shareUrlOf({ found: true, url: 'javascript:alert(1)' })).toBeNull()
    expect(shareUrlOf(null)).toBeNull()
  })
})

describe('capability rules', () => {
  it('fetches the link only when the server advertises it', () => {
    expect(canFetchShareLink({ shareLink: true })).toBe(true)
    expect(canFetchShareLink({})).toBe(false)
    expect(canFetchShareLink(undefined)).toBe(false)
  })
  it('native text share: mobile always, desktop never, web when navigator.share exists', () => {
    expect(canNativeShareText('android', {})).toBe(true)
    expect(canNativeShareText('ios', {})).toBe(true)
    expect(canNativeShareText('desktop', { share: () => undefined })).toBe(false)
    expect(canNativeShareText('web', { share: () => undefined })).toBe(true)
    expect(canNativeShareText('web', {})).toBe(false)
  })
})
