import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { create } from 'zustand'
import { SearchPage } from '@/pages/Search'
import { useNav } from '@/store/nav'
import type { SearchResults, Track } from '@/api/types'
import { track } from '../helpers/fixtures'

const h = vi.hoisted(() => ({
  api: { search: vi.fn(), searchLyricsText: vi.fn(), me: vi.fn() },
  playTracks: vi.fn(),
  playCollection: vi.fn(),
  playTrackFrom: vi.fn(),
  caps: {} as Record<string, boolean>
}))

vi.mock('@/player/playFrom', () => ({ playTrackFrom: h.playTrackFrom }))

vi.mock('@/components/TrackList', () => ({
  TrackList: ({ tracks }: { tracks: Array<{ id: string; title: string }> }) => (
    <div>
      {tracks.map((t, i) => (
        <div key={t.id} role="row" tabIndex={i === 0 ? 0 : -1} data-index={i}>
          {t.title}
        </div>
      ))}
    </div>
  )
}))
vi.mock('@/components/cards', () => ({ CardGrid: () => null, Shelf: () => null, playCollection: h.playCollection }))
vi.mock('@/components/common', async (orig) => ({ ...(await orig<typeof import('@/components/common')>()), Artwork: () => null }))
vi.mock('@/services', () => {
  const useConnectivity = create(() => ({ online: true }))
  const useOffline = create(() => ({ tracks: {}, available: {} }))
  return {
    api: h.api,
    playback: { playTracks: h.playTracks },
    useConnectivity,
    useOffline,
    useSession: (sel: (s: unknown) => unknown) => sel({ server: { capabilities: h.caps } })
  }
})

const results = (tracks: Track[], over: Partial<SearchResults> = {}): SearchResults => ({ tracks, albums: [], artists: [], playlists: [], ...over })
const one = track('t1', { title: 'Marejada' })
const two = track('t2', { title: 'Faro Viejo' })
const artist = { id: 'ar1', name: 'Ola Brava', artwork: [] }
const RECENT = 'nocturne.recentSearches'
const recent = (): string[] => JSON.parse(localStorage.getItem(RECENT) ?? '[]') as string[]
const box = (): HTMLInputElement => screen.getByRole<HTMLInputElement>('searchbox')
const rows = (): HTMLElement[] => screen.getAllByRole('row')

beforeEach(() => {
  localStorage.clear()
  Element.prototype.scrollTo = vi.fn() as never
  Object.values(h.api).forEach((f) => f.mockReset())
  h.playTracks.mockReset().mockResolvedValue(undefined)
  h.playCollection.mockReset().mockResolvedValue(undefined)
  h.playTrackFrom.mockReset().mockResolvedValue(undefined)
  h.caps = {}
  h.api.search.mockResolvedValue(results([one, two], { top: { kind: 'track', id: 't2' } }))
})

describe('Enter', () => {
  it('plays the best song with the others behind it and remembers the query', async () => {
    render(<SearchPage initial="faro" />)
    await screen.findByTestId('top-result')
    await userEvent.type(box(), '{Enter}')
    expect(h.playTracks).toHaveBeenCalledWith([two, one], 0, expect.objectContaining({ type: 'search', id: 'faro' }))
    expect(recent()).toEqual(['faro'])
  })

  it('searches without waiting and plays when the results arrive', async () => {
    render(<SearchPage />)
    fireEvent.change(box(), { target: { value: 'faro' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(h.api.search).toHaveBeenCalledWith('faro', expect.anything())
    await waitFor(() => expect(h.playTracks).toHaveBeenCalledTimes(1))
  })

  it('does not play if the text changed before the results arrived', async () => {
    let arrive: (r: SearchResults) => void = () => undefined
    h.api.search.mockImplementationOnce(() => new Promise<SearchResults>((r) => (arrive = r)))
    render(<SearchPage />)
    fireEvent.change(box(), { target: { value: 'fa' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    fireEvent.change(box(), { target: { value: 'far' } })
    await act(async () => arrive(results([one])))
    await waitFor(() => expect(h.api.search).toHaveBeenCalledTimes(2))
    expect(h.playTracks).not.toHaveBeenCalled()
  })

  it.each(['artist', 'album', 'playlist'] as const)('plays the %s that is on top', async (kind) => {
    const found = {
      artist: { artists: [artist] },
      album: { albums: [{ id: 'al1', title: 'Costa', artists: [], artwork: [] }] },
      playlist: { playlists: [{ id: 'pl1', name: 'Verbena', artwork: [] }] }
    }[kind]
    const id = { artist: 'ar1', album: 'al1', playlist: 'pl1' }[kind]
    h.api.search.mockResolvedValue(results([one], { ...found, top: { kind, id } }))
    render(<SearchPage initial="ola" />)
    await screen.findByTestId('top-result')
    await userEvent.type(box(), '{Enter}')
    expect(h.playCollection).toHaveBeenCalledWith({ kind, item: expect.objectContaining({ id }) })
  })

  const album = { id: 'al1', title: 'Costa', artists: [], artwork: [] }
  const playlist = { id: 'pl1', name: 'Verbena', artwork: [] }
  const hit = { track: two, snippet: 'el faro', lineStart: 12 }
  const everything = results([one, two], { top: { kind: 'track', id: 't2' }, albums: [album], artists: [artist], playlists: [playlist], lyrics: [hit] })
  const pickFilter = (name: string): void => void fireEvent.click(screen.getByRole('tab', { name }))

  it.each([
    ['All', () => expect(h.playTracks).toHaveBeenCalledWith([two, one], 0, expect.anything())],
    ['Songs', () => expect(h.playTracks).toHaveBeenCalledWith([one, two], 0, expect.objectContaining({ id: 'faro' }))],
    ['Albums', () => expect(h.playCollection).toHaveBeenCalledWith({ kind: 'album', item: album })],
    ['Artists', () => expect(h.playCollection).toHaveBeenCalledWith({ kind: 'artist', item: artist })],
    ['Playlists', () => expect(h.playCollection).toHaveBeenCalledWith({ kind: 'playlist', item: playlist })],
    ['In the lyrics', () => expect(h.playTrackFrom).toHaveBeenCalledWith(two, 12, expect.objectContaining({ id: 'faro' }))]
  ])('with the %s filter plays what it shows', async (name, played) => {
    h.caps = { lyricsSearchByText: true }
    h.api.search.mockResolvedValue(everything)
    render(<SearchPage initial="faro" />)
    await screen.findByTestId('top-result')
    pickFilter(name)
    fireEvent.keyDown(box(), { key: 'Enter' })
    played()
    expect(h.playTracks.mock.calls.length + h.playCollection.mock.calls.length + h.playTrackFrom.mock.calls.length).toBe(1)
  })

  it('uses the filter that is on when the results arrive', async () => {
    let arrive: (r: SearchResults) => void = () => undefined
    h.api.search.mockImplementation(() => new Promise<SearchResults>((r) => (arrive = r)))
    render(<SearchPage />)
    fireEvent.change(box(), { target: { value: 'faro' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    pickFilter('Albums')
    await act(async () => arrive(everything))
    expect(h.playCollection).toHaveBeenCalledWith({ kind: 'album', item: album })
    expect(h.playTracks).not.toHaveBeenCalled()
  })

  it('waits for lyrics that come after the rest, not playing those of the previous query', async () => {
    h.caps = { lyricsSearchByText: true }
    h.api.searchLyricsText.mockResolvedValueOnce([{ ...hit, track: one }])
    render(<SearchPage initial="ola" />)
    await screen.findAllByTestId('lyrics-hit')
    pickFilter('In the lyrics')
    let arrive: (hits: unknown[]) => void = () => undefined
    h.api.searchLyricsText.mockImplementationOnce(() => new Promise((r) => (arrive = r)))
    fireEvent.change(box(), { target: { value: 'faro' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(h.api.searchLyricsText).toHaveBeenCalledTimes(2))
    expect(h.playTrackFrom).not.toHaveBeenCalled()
    await act(async () => arrive([hit]))
    expect(h.playTrackFrom).toHaveBeenCalledTimes(1)
    expect(h.playTrackFrom).toHaveBeenCalledWith(two, 12, expect.objectContaining({ id: 'faro' }))
  })

  it('plays nothing when the filter has nothing', async () => {
    render(<SearchPage initial="faro" />)
    await screen.findByTestId('top-result')
    pickFilter('Albums')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(h.playTracks).not.toHaveBeenCalled()
    expect(h.playCollection).not.toHaveBeenCalled()
  })

  it('does nothing with an empty box', async () => {
    render(<SearchPage />)
    await userEvent.type(box(), '   {Enter}')
    expect(h.playTracks).not.toHaveBeenCalled()
    expect(recent()).toEqual([])
  })
})

describe('keyboard', () => {
  it('arrow down goes to the first song and arrow up comes back', async () => {
    render(<SearchPage initial="faro" />)
    await screen.findByTestId('top-result')
    box().focus()
    await userEvent.keyboard('{ArrowDown}')
    expect(rows()[0]).toHaveFocus()
    await userEvent.keyboard('{ArrowUp}')
    expect(box()).toHaveFocus()
  })

  it('arrow up from a later song stays in the results', async () => {
    render(<SearchPage initial="faro" />)
    await screen.findByTestId('top-result')
    rows()[1]!.focus()
    fireEvent.keyDown(rows()[1]!, { key: 'ArrowUp' })
    expect(box()).not.toHaveFocus()
  })

  it('escape clears the box, and does nothing when it is already empty', async () => {
    render(<SearchPage initial="faro" />)
    box().focus()
    await userEvent.keyboard('{Escape}')
    expect(box()).toHaveValue('')
    await userEvent.keyboard('{Escape}')
    expect(box()).toHaveValue('')
    expect(box()).toHaveFocus()
  })
})

describe('top result', () => {
  it('has buttons to open and to play it', async () => {
    h.api.search.mockResolvedValue(results([one], { artists: [artist], top: { kind: 'artist', id: 'ar1' } }))
    render(<SearchPage initial="ola" />)
    await userEvent.click(await screen.findByRole('button', { name: /Ola Brava.*Artist/ }))
    expect(useNav.getState().route).toMatchObject({ name: 'artist', id: 'ar1' })
    expect(recent()).toEqual(['ola'])
    await userEvent.click(screen.getByRole('button', { name: 'Play Ola Brava' }))
    expect(h.playCollection).toHaveBeenCalledTimes(1)
  })

  it('without `top` shows the first artist, as before', async () => {
    h.api.search.mockResolvedValue(results([one], { artists: [artist] }))
    render(<SearchPage initial="ola" />)
    expect(await screen.findByTestId('top-result')).toHaveTextContent('Ola Brava')
  })
})

describe('recent searches', () => {
  it('are not saved just by typing', async () => {
    render(<SearchPage />)
    await userEvent.type(box(), 'faro')
    await screen.findByTestId('top-result')
    expect(recent()).toEqual([])
  })

  it('are saved when a row is played', async () => {
    render(<SearchPage initial="faro" />)
    await screen.findByTestId('top-result')
    await userEvent.click(rows()[0]!) // selecting with the mouse is not using it
    expect(recent()).toEqual([])
    await userEvent.dblClick(rows()[0]!)
    expect(recent()).toEqual(['faro'])
  })

  it('can be removed one by one', async () => {
    localStorage.setItem(RECENT, JSON.stringify(['faro', 'ola']))
    render(<SearchPage />)
    await userEvent.click(screen.getByRole('button', { name: 'Remove “faro” from recent searches' }))
    expect(recent()).toEqual(['ola'])
    expect(screen.queryByText('faro')).toBeNull()
  })
})

describe('typing', () => {
  it('waits 120 ms, keeps the previous answer on screen and ignores a slow older one', async () => {
    vi.useFakeTimers()
    try {
      const waiting: Record<string, (r: SearchResults) => void> = {}
      h.api.search.mockImplementation((q: string) => new Promise<SearchResults>((r) => (waiting[q] = r)))
      render(<SearchPage />)
      const type = async (value: string): Promise<void> => {
        fireEvent.change(box(), { target: { value } })
        await act(() => vi.advanceTimersByTimeAsync(120))
      }
      fireEvent.change(box(), { target: { value: 'a' } })
      await act(() => vi.advanceTimersByTimeAsync(119))
      expect(h.api.search).not.toHaveBeenCalled()
      await act(() => vi.advanceTimersByTimeAsync(1))
      await act(async () => waiting.a!(results([track('x', { title: 'First answer' })])))
      await type('ab')
      expect(screen.getAllByText('First answer').length).toBeGreaterThan(0)
      await type('abc')
      await act(async () => waiting.abc!(results([track('y', { title: 'Newest answer' })])))
      await act(async () => waiting.ab!(results([track('z', { title: 'Stale answer' })])))
      expect(screen.getAllByText('Newest answer').length).toBeGreaterThan(0)
      expect(screen.queryByText('Stale answer')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
