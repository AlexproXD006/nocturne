import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { create } from 'zustand'
import { SearchPage } from '@/pages/Search'
import { useUi } from '@/store/ui'
import { track } from '../helpers/fixtures'

const h = vi.hoisted(() => ({
  caps: {} as Record<string, boolean>,
  api: { search: vi.fn(), searchLyricsText: vi.fn() },
  playTracks: vi.fn(),
  seek: vi.fn(),
  status: 'playing'
}))

vi.mock('@/components/TrackList', () => ({ TrackList: ({ tracks }: { tracks: Array<{ title: string }> }) => <ul>{tracks.map((t) => <li key={t.title}>{t.title}</li>)}</ul> }))
vi.mock('@/components/cards', () => ({ CardGrid: () => null, Shelf: () => null }))
vi.mock('@/components/common', async (orig) => ({ ...(await orig<typeof import('@/components/common')>()), Artwork: () => null }))
vi.mock('@/services', () => {
  const useConnectivity = create(() => ({ online: true }))
  const useOffline = create(() => ({ tracks: {}, available: {} }))
  return {
    api: h.api,
    playback: { playTracks: h.playTracks, seek: h.seek },
    usePlayer: { getState: () => ({ status: h.status }) },
    useConnectivity,
    useOffline,
    useSession: (sel: (s: unknown) => unknown) => sel({ server: { capabilities: h.caps } })
  }
})

const base = { tracks: [track('t0', { title: 'Plain match' })], albums: [], artists: [], playlists: [] }
const hit = (id: string, snippet: string, lineStart?: number | null) => ({ track: track(id, { title: `Song ${id}` }), snippet, lineStart })

beforeEach(() => {
  Element.prototype.scrollTo = vi.fn() as never
  h.caps = { lyricsSearchByText: true }
  h.status = 'playing'
  Object.values(h.api).forEach((f) => f.mockReset())
  h.playTracks.mockReset().mockResolvedValue(undefined)
  h.seek.mockReset()
  h.api.search.mockResolvedValue(base)
  useUi.setState({ panel: null })
})

describe('search in the lyrics', () => {
  it('shows an "In the lyrics" section with highlighted snippets rendered as text', async () => {
    h.api.searchLyricsText.mockResolvedValue([hit('a', 'oh «take me» back <img src=x onerror=alert(1)>', 12.5), hit('b', 'another «take» line')])
    const { container } = render(<SearchPage initial="take me" />)
    const section = await screen.findByTestId('lyrics-hits')
    expect(h.api.searchLyricsText).toHaveBeenCalledWith('take me', expect.objectContaining({ limit: 20 }))
    const marks = [...section.querySelectorAll('mark')].map((m) => m.textContent)
    expect(marks).toEqual(['take me', 'take'])
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getAllByTestId('lyrics-hit-snippet')[0]).toHaveTextContent('oh take me back <img src=x onerror=alert(1)>')
  })

  it('tapping a hit plays the track, seeks to the line and opens the lyrics view', async () => {
    h.api.searchLyricsText.mockResolvedValue([hit('a', 'a «b» c', 12.5)])
    render(<SearchPage initial="b" />)
    await userEvent.click(await screen.findByRole('button', { name: 'Play “Song a” from this line' }))
    expect(h.playTracks).toHaveBeenCalledWith([expect.objectContaining({ id: 'a' })], 0, expect.objectContaining({ type: 'search' }))
    await waitFor(() => expect(h.seek).toHaveBeenCalledWith(12.5))
    expect(useUi.getState().panel).toBe('lyrics')
  })

  it('without lineStart it just plays and opens the lyrics', async () => {
    h.api.searchLyricsText.mockResolvedValue([hit('a', 'a «b» c', null)])
    render(<SearchPage initial="b" />)
    await userEvent.click(await screen.findByTestId('lyrics-hit'))
    await waitFor(() => expect(useUi.getState().panel).toBe('lyrics'))
    expect(h.seek).not.toHaveBeenCalled()
  })

  it('uses the lyrics key of /v1/search when the server sends it (no extra request)', async () => {
    h.api.search.mockResolvedValue({ ...base, lyrics: [hit('z', 'x «y»')] })
    render(<SearchPage initial="y" />)
    expect(await screen.findByTestId('lyrics-hits')).toHaveTextContent('Song z')
    expect(h.api.searchLyricsText).not.toHaveBeenCalled()
  })

  it('has its own filter tab listing every hit', async () => {
    h.api.searchLyricsText.mockResolvedValue(Array.from({ length: 6 }, (_, i) => hit(`s${i}`, `l «${i}»`)))
    render(<SearchPage initial="l" />)
    await screen.findByTestId('lyrics-hits')
    expect(screen.getAllByTestId('lyrics-hit')).toHaveLength(4)
    await userEvent.click(screen.getByRole('button', { name: 'See all' }))
    expect(screen.getAllByTestId('lyrics-hit')).toHaveLength(6)
    expect(screen.getByRole('tab', { name: 'In the lyrics', selected: true })).toBeInTheDocument()
  })

  it('is hidden on servers without lyricsSearchByText', async () => {
    h.caps = {}
    render(<SearchPage initial="b" />)
    await screen.findAllByText('Plain match')
    expect(screen.queryByRole('tab', { name: 'In the lyrics' })).toBeNull()
    expect(screen.queryByTestId('lyrics-hits')).toBeNull()
    expect(h.api.searchLyricsText).not.toHaveBeenCalled()
  })

  it('a failing lyrics request only affects that tab', async () => {
    h.api.searchLyricsText.mockRejectedValue(new Error('x'))
    render(<SearchPage initial="b" />)
    await screen.findAllByText('Plain match')
    await userEvent.click(screen.getByRole('tab', { name: 'In the lyrics' }))
    expect(await screen.findByText('Couldn’t search the lyrics.')).toBeInTheDocument()
  })
})
