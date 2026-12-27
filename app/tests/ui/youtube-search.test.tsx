import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { create } from 'zustand'
import { SearchPage } from '@/pages/Search'
import { resetYoutubeAccess, useYoutubeSaves } from '@/lib/youtube'
import { useUi } from '@/store/ui'
import { track } from '../helpers/fixtures'

const h = vi.hoisted(() => ({
  caps: {} as Record<string, boolean>,
  me: { canStreamYoutube: true },
  api: { search: vi.fn(), searchLyricsText: vi.fn(), youtubeSearch: vi.fn(), youtubeSave: vi.fn(), youtubeJob: vi.fn(), track: vi.fn(), me: vi.fn() },
  playTracks: vi.fn(),
  addToQueue: vi.fn(),
  warm: vi.fn()
}))

vi.mock('@/components/TrackList', () => ({ TrackList: ({ tracks }: { tracks: Array<{ title: string }> }) => <ul>{tracks.map((t) => <li key={t.title}>{t.title}</li>)}</ul> }))
vi.mock('@/components/cards', () => ({ CardGrid: () => null, Shelf: () => null }))
vi.mock('@/components/Playlists', () => ({ usePlaylistsEnabled: () => true }))
vi.mock('@/components/common', async (orig) => ({ ...(await orig<typeof import('@/components/common')>()), Artwork: () => null }))
vi.mock('@/services', () => {
  const useConnectivity = create(() => ({ online: true }))
  const useOffline = create(() => ({ tracks: {}, available: {} }))
  return {
    api: h.api,
    playback: { playTracks: h.playTracks, addToQueue: h.addToQueue, warm: h.warm },
    usePlayer: { getState: () => ({ status: 'idle' }) },
    useConnectivity,
    useOffline,
    useSession: (sel: (s: unknown) => unknown) => sel({ server: { capabilities: h.caps }, session: { user: { id: 'u1' } } })
  }
})

const base = { tracks: [track('t0', { title: 'Plain match' })], albums: [], artists: [], playlists: [] }
const yt = (id: string, over = {}) => ({ id, title: `Song ${id}`, artist: 'Rauw Alejandro', durationMs: 184000, thumbnail: 'https://i.ytimg.com/x.jpg', isOfficial: false, inLibrary: null, ...over })

beforeEach(() => {
  Element.prototype.scrollTo = vi.fn() as never
  h.caps = { youtubeStreaming: true }
  Object.values(h.api).forEach((f) => f.mockReset())
  h.api.search.mockResolvedValue(base)
  h.api.searchLyricsText.mockResolvedValue([])
  h.api.me.mockResolvedValue({ canStreamYoutube: true })
  h.playTracks.mockReset().mockResolvedValue(undefined)
  h.addToQueue.mockReset()
  useYoutubeSaves.setState({ busy: {}, saved: {} })
  useUi.setState({ toasts: [] })
  resetYoutubeAccess()
})

describe('Search: En YouTube', () => {
  it('searches once for six letters typed in a row, and Enter skips the wait', async () => {
    vi.useFakeTimers()
    try {
      h.api.youtubeSearch.mockResolvedValue({ results: [] })
      render(<SearchPage />)
      const box = screen.getByRole('searchbox')
      const type = async (value: string, then: number): Promise<void> => {
        fireEvent.change(box, { target: { value } })
        await act(() => vi.advanceTimersByTimeAsync(then))
      }
      for (const value of ['e', 'en', 'enc', 'ench', 'enchu', 'enchul']) await type(value, 200)
      expect(h.api.youtubeSearch).not.toHaveBeenCalled()
      await act(() => vi.advanceTimersByTimeAsync(250))
      expect(h.api.youtubeSearch).toHaveBeenCalledTimes(1)
      expect(h.api.youtubeSearch).toHaveBeenLastCalledWith('enchul', expect.anything())

      await type('enchule', 0)
      fireEvent.keyDown(box, { key: 'Enter' })
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(h.api.youtubeSearch).toHaveBeenCalledTimes(2)
      expect(h.api.youtubeSearch).toHaveBeenLastCalledWith('enchule', expect.anything())
      await act(() => vi.advanceTimersByTimeAsync(1000))
      expect(h.api.youtubeSearch).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not search for a single letter', async () => {
    render(<SearchPage initial="e" />)
    await screen.findAllByText('Plain match')
    expect(screen.queryByTestId('yt-section')).toBeNull()
    expect(h.api.youtubeSearch).not.toHaveBeenCalled()
  })

  it('Enter on the YouTube filter only searches', async () => {
    h.api.youtubeSearch.mockResolvedValue({ results: [yt('aaaaaaaaaaa')] })
    render(<SearchPage initial="enchule" />)
    fireEvent.click(await screen.findByRole('tab', { name: 'STREAM' }))
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' })
    expect(await screen.findAllByTestId('yt-row')).toHaveLength(1)
    expect(h.playTracks).not.toHaveBeenCalled()
  })

  it('shows nothing when the server does not offer YouTube streaming', async () => {
    h.caps = {}
    render(<SearchPage initial="enchule" />)
    expect((await screen.findAllByText('Plain match')).length).toBeGreaterThan(0)
    expect(screen.queryByTestId('yt-section')).toBeNull()
    expect(screen.queryByRole('tab', { name: 'STREAM' })).toBeNull()
    expect(h.api.youtubeSearch).not.toHaveBeenCalled()
  })

  it('shows results with Oficial / En tu biblioteca badges and plays on tap, mixed with the list', async () => {
    h.api.youtubeSearch.mockResolvedValue({ results: [yt('aaaaaaaaaaa', { isOfficial: true }), yt('bbbbbbbbbbb', { inLibrary: 'lib9' }), yt('ccccccccccc')] })
    h.api.track.mockResolvedValue(track('lib9', { title: 'Library copy' }))
    render(<SearchPage initial="enchule" />)
    const rows = await screen.findAllByTestId('yt-row')
    expect(rows).toHaveLength(3)
    expect(screen.getByTestId('yt-official')).toHaveTextContent('Official')
    expect(screen.getByTestId('yt-in-library')).toHaveTextContent('In your library')
    await userEvent.click(screen.getByRole('button', { name: /Play "Song aaaaaaaaaaa" from STREAM/ }))
    expect(h.playTracks).toHaveBeenCalledTimes(1)
    const [list, index, ctx] = h.playTracks.mock.calls[0]!
    expect(index).toBe(0)
    expect(ctx).toMatchObject({ type: 'search', id: 'enchule' })
    expect(list.map((t: { id: string }) => t.id)).toEqual(['yt:aaaaaaaaaaa', 'yt:bbbbbbbbbbb', 'yt:ccccccccccc'])
    expect(list[0]).toMatchObject({ source: 'youtube' })
    // a song that is already in the library plays the library copy
    h.playTracks.mockClear()
    await userEvent.click(screen.getByRole("button", { name: /Play "Song bbbbbbbbbbb"/ }))
    await waitFor(() => expect(h.playTracks).toHaveBeenCalled())
    expect(h.playTracks.mock.calls[0]![0][1]).toMatchObject({ id: 'lib9' })
  })

  it('warms a result on mouse rest or finger press (the server resolves it meanwhile)', async () => {
    h.warm.mockClear()
    h.api.youtubeSearch.mockResolvedValue({ results: [yt('aaaaaaaaaaa'), yt('ccccccccccc')] })
    render(<SearchPage initial="enchule" />)
    const a = await screen.findByRole('button', { name: /Play "Song aaaaaaaaaaa" from STREAM/ })
    fireEvent.pointerEnter(a, { pointerType: 'mouse' })
    await waitFor(() => expect(h.warm).toHaveBeenCalledWith('yt:aaaaaaaaaaa'))
    const c = screen.getByRole('button', { name: /Play "Song ccccccccccc" from STREAM/ })
    fireEvent.pointerDown(c, { pointerType: 'touch' })
    await waitFor(() => expect(h.warm).toHaveBeenCalledWith('yt:ccccccccccc'))
  })

  it('menu: add to library saves (no entry for songs already in the library), add to queue, share', async () => {
    h.api.youtubeSearch.mockResolvedValue({ results: [yt('aaaaaaaaaaa'), yt('bbbbbbbbbbb', { inLibrary: 'lib9' })] })
    h.api.youtubeSave.mockResolvedValue({ job: { id: 'j', status: 'done', trackIds: ['lib1'] }, inLibrary: 'lib1' })
    render(<SearchPage initial="enchule" />)
    await screen.findAllByTestId('yt-row')
    await userEvent.click(screen.getByRole('button', { name: /More options for "Song aaaaaaaaaaa"/ }))
    expect(screen.getByRole('menuitem', { name: 'Add to my library' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Add to playlist…' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Share song' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Add to my library' }))
    await waitFor(() => expect(h.api.youtubeSave).toHaveBeenCalledWith('aaaaaaaaaaa', undefined))
    await waitFor(() => expect(useUi.getState().toasts.some((x) => x.message.includes('added to your library'))).toBe(true))

    await userEvent.click(screen.getByRole('button', { name: /More options for "Song bbbbbbbbbbb"/ }))
    expect(screen.queryByRole('menuitem', { name: 'Add to my library' })).toBeNull()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Add to queue' }))
    expect(h.addToQueue).toHaveBeenCalledWith([expect.objectContaining({ id: 'yt:bbbbbbbbbbb' })])
  })

  it('shows a loading state, an empty state and an error with retry', async () => {
    let resolve!: (v: unknown) => void
    h.api.youtubeSearch.mockReturnValueOnce(new Promise((r) => (resolve = r)))
    render(<SearchPage initial="enchule" />)
    expect(await screen.findByRole('status')).toHaveTextContent('Searching STREAM')
    resolve({ results: [] })
    expect(await screen.findByTestId('yt-empty')).toHaveTextContent('No results on STREAM')
  })

  it('shows the error and retries', async () => {
    h.api.youtubeSearch.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ results: [yt('aaaaaaaaaaa')] })
    render(<SearchPage initial="enchule" />)
    await userEvent.click(await screen.findByRole('button', { name: /try again/i }))
    expect(await screen.findByTestId('yt-row')).toBeInTheDocument()
  })

  it('the YouTube tab shows only YouTube results', async () => {
    h.api.youtubeSearch.mockResolvedValue({ results: [yt('aaaaaaaaaaa')] })
    render(<SearchPage initial="enchule" />)
    await userEvent.click(await screen.findByRole('tab', { name: 'STREAM' }))
    expect(h.api.youtubeSearch).toHaveBeenLastCalledWith('enchule', expect.objectContaining({ limit: 25 }))
    await waitFor(() => expect(screen.queryByText('Plain match')).toBeNull())
    expect(screen.getByTestId('yt-row')).toBeInTheDocument()
  })
})

describe('Search: per-user gating', () => {
  it('a user without permission sees no YouTube section even if the server offers it', async () => {
    h.api.me.mockResolvedValue({ canStreamYoutube: false })
    h.caps = { youtubeStreaming: true }
    render(<SearchPage initial="enchule2" />)
    expect((await screen.findAllByText('Plain match')).length).toBeGreaterThan(0)
    await waitFor(() => expect(h.api.me).toHaveBeenCalled())
    expect(screen.queryByTestId('yt-section')).toBeNull()
  })
})
