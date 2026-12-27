import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TRACK_ROW_H, TrackList } from '@/components/TrackList'
import { tracks } from '../helpers/fixtures'

const h = vi.hoisted(() => ({
  played: vi.fn(async () => undefined),
  extend: vi.fn(),
  remote: vi.fn(() => false),
  rendered: [] as string[],
  current: null as null | { set: (id: string) => void }
}))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const useSession = create(() => ({ status: 'signedIn', session: { user: { id: 'u1' } }, server: { capabilities: { playlists: true } } as unknown }))
  const usePlayer = create(() => ({ queue: { items: [], index: -1, context: null }, status: 'idle', extendContext: h.extend }))
  return {
    api: { setLiked: vi.fn(async () => undefined) },
    platform: {},
    getEngine: () => null,
    useSession,
    usePlayer,
    playback: { toggle: vi.fn(), playTracks: h.played, addToQueue: vi.fn(), addNext: vi.fn(), warm: vi.fn(), isRemote: h.remote },
    ...(await import('../helpers/services-mock')).offlineMocks()
  }
})
vi.mock('@/hooks/useNowPlaying', async () => {
  const { create } = await import('zustand')
  const useNow = create(() => ({ id: 't1' }))
  h.current = { set: (id) => useNow.setState({ id }) }
  return {
    useNowTrack: () => ({ id: useNow((s) => s.id) }),
    useNowContext: () => ({ type: 'library', id: 'all' }),
    useNowPlaying: () => true
  }
})
// Called once per row render: counts repaints.
vi.mock('@/hooks/useAvailability', () => ({
  useAvailability: (id: string) => {
    h.rendered.push(id)
    return 'unknown'
  }
}))

const list = tracks(2000)
const ctx = { type: 'library', id: 'all' } as const

const rows = (): HTMLElement[] => screen.getAllByRole('row').filter((r) => r.hasAttribute('data-index'))
const row = (i: number): HTMLElement => document.querySelector<HTMLElement>(`[data-index="${i}"]`)!
const rect = (top: number): DOMRect => ({ top, left: 0, right: 400, bottom: top, width: 400, height: 0, x: 0, y: top, toJSON: () => ({}) })

/** A real scroller around the list, 560 px tall; returns a way to scroll it. */
function renderInScroller(ui: React.ReactElement): (top: number) => Promise<void> {
  render(
    <div data-testid="scroller" style={{ overflowY: 'auto' }}>
      {ui}
    </div>
  )
  const scroller = screen.getByTestId('scroller')
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 560 })
  scroller.getBoundingClientRect = () => rect(0)
  document.querySelector<HTMLElement>('[role=rowgroup]')!.getBoundingClientRect = () => rect(-scroller.scrollTop)
  return async (top) => {
    scroller.scrollTop = top
    fireEvent.scroll(scroller)
    const first = Math.max(0, Math.floor(top / TRACK_ROW_H) - 10)
    await waitFor(() => expect(row(first + 10)).not.toBeNull())
  }
}

beforeEach(() => {
  h.played.mockClear()
  h.extend.mockClear()
  h.remote.mockReturnValue(false)
  h.current!.set('t1')
  h.rendered.length = 0
})

describe('TrackList with 2,000 songs', () => {
  it('draws only a window of rows and says how many there are', () => {
    render(<TrackList tracks={list} context={ctx} />)
    expect(rows().length).toBeLessThan(60)
    expect(screen.getByRole('table').getAttribute('aria-rowcount')).toBe('2001')
    expect(row(0).getAttribute('aria-rowindex')).toBe('2')
    expect(rows().filter((r) => r.tabIndex === 0)).toEqual([row(0)])
  })

  it('moves the window when scrolled', async () => {
    const scroll = renderInScroller(<TrackList tracks={list} context={ctx} />)
    await scroll(1000 * TRACK_ROW_H)
    expect(rows().length).toBeLessThan(60)
    expect(row(0)).toBeNull()
    expect(row(1000).getAttribute('aria-rowindex')).toBe('1002')
    expect(rows().filter((r) => r.tabIndex === 0)).toEqual([row(1000)])
  })

  it('a song change repaints only the old and the new current rows', () => {
    render(<TrackList tracks={list} context={ctx} loadAll={async () => list} />)
    h.rendered.length = 0
    act(() => h.current!.set('t5'))
    expect([...h.rendered].sort()).toEqual(['t1', 't5'])
  })

  it('arrows, Home, End and Enter move through rows that were not drawn', () => {
    const volume = vi.fn()
    window.addEventListener('keydown', volume)
    render(<TrackList tracks={list} context={ctx} />)
    row(0).focus()
    fireEvent.keyDown(row(0), { key: 'ArrowDown' })
    expect(document.activeElement).toBe(row(1))
    fireEvent.keyDown(row(1), { key: 'ArrowUp' })
    expect(document.activeElement).toBe(row(0))
    fireEvent.keyDown(row(0), { key: 'End' })
    expect(document.activeElement).toBe(row(1999))
    expect(rows().filter((r) => r.tabIndex === 0)).toEqual([row(1999)])
    fireEvent.keyDown(row(1999), { key: 'Home' })
    expect(document.activeElement).toBe(row(0))
    expect(volume).not.toHaveBeenCalled()
    fireEvent.keyDown(row(0), { key: 'End' })
    fireEvent.keyDown(row(1999), { key: 'Enter' })
    expect(h.played).toHaveBeenCalledWith(list, 1999, ctx)
    window.removeEventListener('keydown', volume)
  })

  it('keeps the focused row, and its focus, when scrolled out of view', async () => {
    const scroll = renderInScroller(<TrackList tracks={list} context={ctx} />)
    const first = row(2)
    act(() => first.focus())
    await scroll(1000 * TRACK_ROW_H)
    expect(row(2)).toBe(first)
    expect(document.activeElement).toBe(first)
    expect(first.style.position).toBe('absolute')
    expect(first.style.top).toBe(`${2 * TRACK_ROW_H}px`)
    await scroll(0)
    expect(row(2)).toBe(first)
    expect(first.style.position).toBe('')
    expect(document.activeElement).toBe(first)
  })

  it('"Select all" means every song, and they can all be removed', async () => {
    const user = userEvent.setup()
    const onRemoveMany = vi.fn(async () => undefined)
    render(<TrackList tracks={list} context={ctx} onRemoveMany={onRemoveMany} />)
    await user.click(screen.getByRole('button', { name: 'Select' }))
    await user.click(screen.getByRole('button', { name: 'Select all' }))
    await user.click(within(screen.getByRole('toolbar')).getByRole('button', { name: 'More actions' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Remove from this playlist' }))
    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    const [items] = onRemoveMany.mock.calls[0] as unknown as [{ index: number }[]]
    expect(items).toHaveLength(2000)
    expect(items.at(-1)!.index).toBe(1999)
  })

  it('keeps the dragged row while scrolling and reorders onto a far one', async () => {
    const onMove = vi.fn()
    const scroll = renderInScroller(<TrackList tracks={list} context={ctx} onMove={onMove} />)
    const dataTransfer = { setData: vi.fn(), effectAllowed: '', dropEffect: '' }
    const source = row(2)
    fireEvent.dragStart(source, { dataTransfer })
    await scroll(1000 * TRACK_ROW_H)
    expect(row(2)).toBe(source)
    fireEvent.drop(row(1001), { dataTransfer })
    expect(onMove).toHaveBeenCalledWith(2, 1001)
    await waitFor(() => expect(row(2)).toBeNull())
  })
})

describe('TrackList over a paged list', () => {
  const part = list.slice(0, 100)

  it('plays at once and completes the queue with the whole list', async () => {
    const loadAll = vi.fn(async () => list)
    render(<TrackList tracks={part} context={ctx} loadAll={loadAll} />)
    fireEvent.doubleClick(row(3))
    expect(h.played).toHaveBeenCalledWith(part, 3, ctx)
    await waitFor(() => expect(h.extend).toHaveBeenCalledWith(list, ctx))
  })

  it('sends another device the whole list, starting at the picked song', async () => {
    h.remote.mockReturnValue(true)
    const all = list.slice(0, 120)
    render(<TrackList tracks={all.slice(0, 50)} context={ctx} loadAll={async () => all} />)
    fireEvent.doubleClick(row(3))
    await waitFor(() => expect(h.played).toHaveBeenCalledWith(all, 3, ctx))
    expect(h.played).toHaveBeenCalledTimes(1)
    expect(h.extend).not.toHaveBeenCalled()
  })

  it('with a filter, finds the picked song in the whole filtered list', async () => {
    h.remote.mockReturnValue(true)
    // Loaded: Kept 1, Other, Kept 2. The rest of the list brings one more match.
    const all = tracks(4).map((t, i) => ({ ...t, title: i === 1 ? 'Other' : `Kept ${i}` }))
    const user = userEvent.setup()
    let arrive: (v: typeof all) => void = () => undefined
    const whole = new Promise<typeof all>((r) => (arrive = r))
    render(<TrackList tracks={all.slice(0, 3)} context={ctx} searchable loadAll={() => whole} />)
    await user.click(screen.getByRole('button', { name: 'Search in list' }))
    await user.type(screen.getByRole('searchbox'), 'kept')
    fireEvent.doubleClick(row(1)) // the second match: third song loaded
    await act(async () => arrive(all))
    expect(h.played).toHaveBeenCalledWith([all[0], all[2], all[3]], 1, ctx)
  })

  it('sends another device what is loaded when the rest cannot be fetched', async () => {
    h.remote.mockReturnValue(true)
    render(<TrackList tracks={part} context={ctx} loadAll={async () => Promise.reject(new Error('down'))} />)
    fireEvent.doubleClick(row(3))
    await waitFor(() => expect(h.played).toHaveBeenCalledWith(part, 3, ctx))
  })

  it('typing in the filter loads everything once', async () => {
    const user = userEvent.setup()
    const loadAll = vi.fn(async () => list)
    render(<TrackList tracks={part} context={ctx} searchable loadAll={loadAll} />)
    await user.click(screen.getByRole('button', { name: 'Search in list' }))
    await user.type(screen.getByRole('searchbox'), 'title')
    expect(loadAll).toHaveBeenCalledTimes(1)
  })
})

describe('columns', () => {
  it.each([true, false])('the header and the rows share one template (album column: %s)', (showAlbum) => {
    render(<TrackList tracks={tracks(3)} context={ctx} showAlbum={showAlbum} />)
    const [head] = screen.getAllByRole('row')
    // The template belongs to `.tl-row`, so neither may bring its own.
    for (const el of [head!, row(0)]) {
      expect(el).toHaveClass('tl-row')
      expect(el.className).not.toContain('grid-cols-')
      expect(el.querySelectorAll('.tl-album')).toHaveLength(showAlbum ? 1 : 0)
    }
  })
})
