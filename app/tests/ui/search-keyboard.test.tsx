// The search box, the real song table and the app-wide shortcuts sharing the arrow keys.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SearchPage } from '@/pages/Search'
import { TrackList } from '@/components/TrackList'
import { useShortcuts } from '@/hooks/useShortcuts'
import { tracks } from '../helpers/fixtures'

const h = vi.hoisted(() => ({ search: vi.fn(), setVolume: vi.fn() }))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const usePlayer = create(() => ({ queue: { items: [], index: -1, context: null }, status: 'idle' }))
  const useSession = create(() => ({ status: 'signedIn', session: { user: { id: 'u1' } }, server: { capabilities: {} } as unknown }))
  return {
    api: { search: h.search, setLiked: vi.fn(async () => undefined) },
    platform: {},
    getEngine: () => null,
    useSession,
    usePlayer,
    ...(await import('../helpers/services-mock')).connectMocks(usePlayer),
    playback: { isRemote: () => false, volume: () => 0.5, setVolume: h.setVolume, warm: vi.fn() }
  }
})
vi.mock('@/components/cards', () => ({ CardGrid: () => null, Shelf: () => null, playCollection: vi.fn() }))

const list = tracks(3)
const row = (i: number): HTMLElement => document.querySelector<HTMLElement>(`[data-index="${i}"]`)!

function Shortcuts(): null {
  useShortcuts()
  return null
}

beforeEach(() => {
  localStorage.clear()
  Element.prototype.scrollTo = vi.fn() as never
  h.setVolume.mockReset()
  h.search.mockReset().mockResolvedValue({ tracks: list, albums: [], artists: [], playlists: [] })
})

describe('arrow keys', () => {
  it('go from the search box into the songs and back, never touching the volume', async () => {
    render(
      <>
        <Shortcuts />
        <SearchPage initial="title" />
      </>
    )
    await screen.findByTestId('top-result')
    const box = screen.getByRole('searchbox')
    box.focus()
    await userEvent.keyboard('{ArrowDown}')
    expect(row(0)).toHaveFocus()
    await userEvent.keyboard('{ArrowUp}')
    expect(box).toHaveFocus()
    await userEvent.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}')
    expect(row(2)).toHaveFocus()
    await userEvent.keyboard('{ArrowDown}') // past the last song
    expect(row(2)).toHaveFocus()
    await userEvent.keyboard('{ArrowUp}')
    expect(row(1)).toHaveFocus()
    expect(h.setVolume).not.toHaveBeenCalled()
  })

  it('at the edges of an ordinary list leave the volume alone', async () => {
    render(
      <>
        <Shortcuts />
        <TrackList tracks={list} context={{ type: 'library', id: 'all' }} />
      </>
    )
    row(0).focus()
    await userEvent.keyboard('{ArrowUp}')
    expect(row(0)).toHaveFocus()
    row(2).focus()
    await userEvent.keyboard('{ArrowDown}')
    expect(row(2)).toHaveFocus()
    expect(h.setVolume).not.toHaveBeenCalled()
    // Outside a list the shortcut still works.
    row(2).blur()
    await userEvent.keyboard('{ArrowDown}')
    expect(h.setVolume).toHaveBeenCalledTimes(1)
  })
})
