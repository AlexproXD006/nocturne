import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const h = vi.hoisted(() => ({
  saveOrShareImage: vi.fn(),
  shareLink: vi.fn(),
  kind: { value: 'web' as string },
  clipboard: vi.fn(async () => undefined)
}))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const useSession = create(() => ({
    status: 'signedIn',
    session: { user: { id: 'u1' } },
    server: { capabilities: { shareLink: true }, integrations: { instagramStories: { appId: '1234567890123456' } } } as unknown
  }))
  const usePlayer = create(() => ({ queue: { items: [], index: -1, context: null }, status: 'idle' }))
  return {
    api: { trackShareLink: h.shareLink, setLiked: vi.fn() },
    platform: {
      get kind() {
        return h.kind.value
      },
      saveOrShareImage: h.saveOrShareImage,
      shareInstagramStory: vi.fn()
    },
    getEngine: () => null,
    useSession,
    usePlayer,
    playback: { toggle: vi.fn(), playTracks: vi.fn(), addToQueue: vi.fn(), addNext: vi.fn() },
    ...(await import('../helpers/services-mock')).offlineMocks()
  }
})
vi.mock('@/platform', async () => {
  const { platform } = await import('@/services')
  return { platform }
})
vi.mock('@/hooks/useNowPlaying', () => ({ useNowTrack: () => null, useNowContext: () => null, useNowPlaying: () => false }))
vi.mock('@/hooks/useAccent', () => ({ usePalette: () => null, useAccent: () => [1, 2, 3] }))
vi.mock('@/lib/songCard', async (orig) => ({ ...(await orig<typeof import('@/lib/songCard')>()), drawSongCard: vi.fn() }))
vi.mock('@/lib/lyricCard', async (orig) => ({
  ...(await orig<typeof import('@/lib/lyricCard')>()),
  canvasToPngBlob: vi.fn(async () => new Blob(['x'])),
  ensureCardFonts: vi.fn(async () => undefined),
  loadCardImage: vi.fn(async () => null)
}))

import { SongShare } from '@/components/SongShare'
import { TrackList } from '@/components/TrackList'
import { useSongShare } from '@/store/songShare'
import { useUi } from '@/store/ui'
import { setLanguagePref } from '@/i18n'
import { track } from '../helpers/fixtures'

const t1 = track('1', { title: 'Noche', artists: [{ id: 'a', name: 'Luna' }] })
const FOUND = { found: true, url: 'https://song.link/s/abc', spotifyUrl: 'https://open.spotify.com/track/abc', links: {} }

beforeEach(() => {
  setLanguagePref('en')
  h.saveOrShareImage.mockReset().mockResolvedValue('shared')
  h.shareLink.mockReset().mockResolvedValue(FOUND)
  h.kind.value = 'web'
  useUi.setState({ toasts: [] })
  useSongShare.setState({ track: null })
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: h.clipboard }, configurable: true })
  h.clipboard.mockClear()
})

describe('SongShare sheet', () => {
  it('web/desktop: image + link buttons, no Instagram button', async () => {
    render(<SongShare track={t1} onClose={() => undefined} />)
    expect(screen.getByRole('button', { name: 'Share image' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save image' })).toBeTruthy()
    expect(await screen.findByRole('button', { name: 'Copy link' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Share to Instagram story' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Share link' })).toBeNull()
  })

  it('mobile with an App ID: Instagram button + native link share', async () => {
    h.kind.value = 'android'
    render(<SongShare track={t1} onClose={() => undefined} />)
    expect(screen.getByRole('button', { name: 'Share to Instagram story' })).toBeTruthy()
    expect(await screen.findByRole('button', { name: 'Share link' })).toBeTruthy()
  })

  it('copies the "Listen to ... by ...: link" text and toasts', async () => {
    const user = userEvent.setup()
    vi.spyOn(navigator.clipboard, 'writeText').mockImplementation(h.clipboard)
    render(<SongShare track={t1} onClose={() => undefined} />)
    const copy = await screen.findByRole('button', { name: 'Copy link' })
    await waitFor(() => expect((copy as HTMLButtonElement).disabled).toBe(false))
    await user.click(copy)
    await waitFor(() => expect(h.clipboard).toHaveBeenCalledWith('Listen to “Noche” by Luna: https://song.link/s/abc'))
    expect(useUi.getState().toasts.some((x) => x.message === 'Link copied')).toBe(true)
    expect(h.shareLink).toHaveBeenCalledWith('1', expect.anything())
  })

  it('without a public link it offers only the "Title – Artist" text', async () => {
    const user = userEvent.setup()
    h.shareLink.mockResolvedValue({ found: false })
    vi.spyOn(navigator.clipboard, 'writeText').mockImplementation(h.clipboard)
    render(<SongShare track={t1} onClose={() => undefined} />)
    const copy = await screen.findByRole('button', { name: 'Copy text' })
    await user.click(copy)
    await waitFor(() => expect(h.clipboard).toHaveBeenCalledWith('Noche – Luna'))
  })

  it('a failing link request degrades to the text, never an error', async () => {
    h.shareLink.mockRejectedValue(new Error('boom'))
    render(<SongShare track={t1} onClose={() => undefined} />)
    expect(await screen.findByRole('button', { name: 'Copy text' })).toBeTruthy()
    expect(useUi.getState().toasts).toHaveLength(0)
  })

  it('shares the image with the song text; save uses the save intent', async () => {
    const user = userEvent.setup()
    render(<SongShare track={t1} onClose={() => undefined} />)
    await screen.findByRole('button', { name: 'Copy link' })
    await user.click(screen.getByRole('button', { name: 'Share image' }))
    await waitFor(() =>
      expect(h.saveOrShareImage).toHaveBeenCalledWith(expect.any(Blob), 'nocturne-song.png', expect.objectContaining({ intent: 'share', text: expect.stringContaining('https://song.link/s/abc') }))
    )
    await user.click(screen.getByRole('button', { name: 'Save image' }))
    await waitFor(() => expect(h.saveOrShareImage).toHaveBeenLastCalledWith(expect.any(Blob), expect.any(String), expect.objectContaining({ intent: 'save' })))
  })

  it('does not ask for a link when the server does not advertise it', async () => {
    const { useSession } = await import('@/services')
    useSession.setState({ server: { capabilities: {} } } as never)
    render(<SongShare track={t1} onClose={() => undefined} />)
    expect(await screen.findByRole('button', { name: 'Copy text' })).toBeTruthy()
    expect(h.shareLink).not.toHaveBeenCalled()
  })

  it('Spanish copy', async () => {
    setLanguagePref('es')
    render(<SongShare track={t1} onClose={() => undefined} />)
    expect(screen.getByRole('dialog', { name: 'Compartir canción' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Guardar imagen' })).toBeTruthy()
    setLanguagePref('en')
  })
})

describe('menu entries', () => {
  it('track row menu has "Share song" which opens the sheet for that track', async () => {
    const user = userEvent.setup()
    render(<TrackList tracks={[t1]} context={{ type: 'playlist', id: 'p', name: 'P' }} />)
    fireEvent.click(screen.getByRole('button', { name: /More options for Noche/i }))
    await user.click(await screen.findByRole('menuitem', { name: 'Share song' }))
    expect(useSongShare.getState().track?.id).toBe('1')
  })

  it('the fullscreen player has a Share song button wired to the same store', async () => {
    const src = (await import('@/components/FullscreenPlayer.tsx?raw')).default
    expect(src).toContain("label={tr('share.menu')}")
    expect(src).toContain('useSongShare.getState().open(track)')
  })
})
