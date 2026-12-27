import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'
import { NativeBars } from '@/components/NativeBars'
import { pushOverlay } from '@/lib/overlays'
import { resources } from '@/lib/resource'
import { createQueue, emptyQueue } from '@/player/queue'
import { useConnect, usePlayer, useSession } from '@/services'
import { useNav } from '@/store/nav'
import { useUi } from '@/store/ui'
import type { GlassEvents, GlassState } from '@/platform/nativeGlass'
import { track } from '../helpers/fixtures'

const h = vi.hoisted(() => ({
  connect: vi.fn(),
  toggle: vi.fn(),
  next: vi.fn(),
  friends: vi.fn(async () => ({ received: [{}, {}], unreadSongs: 1, friends: [], sent: [] }))
}))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const { offlineMocks } = await import('../helpers/services-mock')
  return {
    api: { friends: h.friends },
    platform: { nativeGlass: { connect: h.connect } },
    playback: { toggle: h.toggle, next: h.next },
    useSession: create(() => ({ status: 'signedIn', session: { user: { id: 'u1' } }, server: { capabilities: {} } })),
    usePlayer: create(() => ({ queue: { items: [], index: -1, context: null }, status: 'idle' })),
    useConnect: create(() => ({ remote: null })),
    ...offlineMocks()
  }
})

const song = track('1', {
  title: 'Tide',
  artists: [{ id: 'a1', name: 'North' }, { id: 'a2', name: 'South' }],
  artwork: [{ url: '/art/64', width: 64 }, { url: '/art/128', width: 128 }]
})
const play = (status: string): void => void usePlayer.setState({ queue: createQueue([song]), status } as never)

/** A screen whose width can change. */
let narrow = true
const media = new Set<() => void>()
const resize = (to: boolean): void =>
  act(() => {
    narrow = to
    media.forEach((fn) => fn())
  })

const send = vi.fn<(state: GlassState) => void>()
const sent = (): GlassState => send.mock.lastCall![0]
const root = document.documentElement
let events: GlassEvents

async function mount() {
  const view = render(<NativeBars />)
  await act(async () => undefined)
  return view
}

beforeEach(() => {
  narrow = true
  media.clear()
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() {
      return query === '(max-width: 767px)' && narrow
    },
    addEventListener: (_: string, fn: () => void) => media.add(fn),
    removeEventListener: (_: string, fn: () => void) => media.delete(fn)
  }))
  send.mockClear()
  h.toggle.mockClear()
  h.next.mockClear()
  h.connect.mockReset().mockImplementation(async (e: GlassEvents) => {
    events = e
    return send
  })
  resources.clear()
  useNav.getState().reset()
  useUi.setState({ fullscreen: false, videoFull: false })
  useSession.setState({ server: { capabilities: {} } } as never)
  usePlayer.setState({ queue: emptyQueue, status: 'idle' } as never)
  useConnect.setState({ remote: null })
})
afterEach(() => {
  vi.unstubAllGlobals()
  delete root.dataset['bars']
  root.style.removeProperty('--bars')
})

describe('NativeBars: the mark on the page', () => {
  it('marks <html> while the system draws the bars, and unmarks it on unmount', async () => {
    const { unmount } = await mount()
    expect(root.dataset['bars']).toBe('native')
    unmount()
    expect(root.dataset['bars']).toBeUndefined()
  })

  it('leaves the page its own bars where the system has none', async () => {
    h.connect.mockResolvedValue(null)
    await mount()
    expect(root.dataset['bars']).toBeUndefined()
    expect(send).not.toHaveBeenCalled()
  })

  it('has none on a wide screen, also after the width changes', async () => {
    narrow = false
    await mount()
    expect(root.dataset['bars']).toBeUndefined()
    expect(sent().visible).toBe(false)
    resize(true)
    expect(root.dataset['bars']).toBe('native')
    expect(sent().visible).toBe(true)
    resize(false)
    expect(root.dataset['bars']).toBeUndefined()
    expect(sent().visible).toBe(false)
  })

  it('does nothing when the answer arrives after it is gone', async () => {
    const { unmount } = render(<NativeBars />)
    unmount()
    await act(async () => undefined)
    expect(root.dataset['bars']).toBeUndefined()
    expect(send).not.toHaveBeenCalled()
  })
})

describe('NativeBars: what it sends', () => {
  it('the tabs of the menu and the selected one', async () => {
    await mount()
    expect(sent().tabs).toEqual([
      { label: 'Home', symbol: 'house.fill', badge: 0 },
      { label: 'Search', symbol: 'magnifyingglass', badge: 0 },
      { label: 'Library', symbol: 'books.vertical.fill', badge: 0 }
    ])
    expect(sent().selected).toBe(0)
    act(() => useNav.getState().go({ name: 'liked' }))
    expect(sent().selected).toBe(2)
    act(() => useNav.getState().go({ name: 'settings' }))
    expect(sent().selected).toBe(-1)
  })

  it('the friends tab with what is waiting, where the server has friends', async () => {
    useSession.setState({ server: { capabilities: { social: true } } } as never)
    await mount()
    expect(sent().tabs).toHaveLength(4)
    expect(sent().tabs[3]).toEqual({ label: 'Friends', symbol: 'person.2.fill', badge: 3 })
  })

  it('no song, then the song and whether it plays', async () => {
    await mount()
    expect(sent().player).toBeNull()
    act(() => play('playing'))
    expect(sent().player).toEqual({
      title: 'Tide',
      subtitle: 'North, South',
      cover: '/art/128',
      playing: true,
      toggleLabel: 'Pause',
      nextLabel: 'Next'
    })
    act(() => play('paused'))
    expect(sent().player).toMatchObject({ playing: false, toggleLabel: 'Play' })
  })

  it('the device that plays it, while controlling another', async () => {
    await mount()
    act(() => useConnect.setState({ remote: { name: 'Kitchen', state: { track: song, status: 'playing' } } } as never))
    expect(sent().player).toMatchObject({ title: 'Tide', subtitle: 'Listening on Kitchen', playing: true })
  })

  it.each(['fullscreen', 'videoFull'] as const)('hides the bars under %s and brings them back', async (cover) => {
    await mount()
    expect(sent().visible).toBe(true)
    act(() => useUi.setState({ [cover]: true }))
    expect(sent().visible).toBe(false)
    act(() => useUi.setState({ [cover]: false }))
    expect(sent().visible).toBe(true)
  })

  it('hides the bars under an overlay and brings them back when it closes', async () => {
    await mount()
    let close = (): void => undefined
    act(() => void (close = pushOverlay(() => undefined)))
    expect(sent().visible).toBe(false)
    act(() => close())
    expect(sent().visible).toBe(true)
  })

  it('nothing again when nothing changed', async () => {
    play('playing')
    const { rerender } = await mount()
    expect(send).toHaveBeenCalledOnce()
    rerender(<NativeBars />)
    act(() => play('playing'))
    act(() => useNav.getState().go({ name: 'home' }))
    await act(async () => root.setAttribute('data-other', '1'))
    root.removeAttribute('data-other')
    expect(send).toHaveBeenCalledOnce()
  })

  it('hidden bars on unmount (signing out)', async () => {
    const { unmount } = await mount()
    expect(sent().visible).toBe(true)
    unmount()
    expect(sent().visible).toBe(false)
    expect(sent().tabs).toHaveLength(3)
  })
})

describe('NativeBars: what the system bars say', () => {
  it('their height leaves room at the end of the page', async () => {
    await mount()
    act(() => events.onHeight(134))
    expect(root.style.getPropertyValue('--bars')).toBe('134px')
  })

  it('a tab goes to its page; one that is not there does nothing', async () => {
    await mount()
    act(() => events.onTab(1))
    expect(useNav.getState().route).toEqual({ name: 'search' })
    act(() => events.onTab(7))
    expect(useNav.getState().route).toEqual({ name: 'search' })
  })

  it('the small player opens the big one, pauses and skips', async () => {
    await mount()
    act(() => events.onPlayer('toggle'))
    expect(h.toggle).toHaveBeenCalledOnce()
    expect(h.next).not.toHaveBeenCalled()
    act(() => events.onPlayer('next'))
    expect(h.next).toHaveBeenCalledOnce()
    expect(useUi.getState().fullscreen).toBe(false)
    act(() => events.onPlayer('open'))
    expect(useUi.getState().fullscreen).toBe(true)
    expect(h.toggle).toHaveBeenCalledOnce()
  })

  it('is not heard once the bars are gone', async () => {
    const { unmount } = await mount()
    unmount()
    act(() => {
      events.onTab(1)
      events.onPlayer('toggle')
      events.onHeight(99)
    })
    expect(useNav.getState().route).toEqual({ name: 'home' })
    expect(h.toggle).not.toHaveBeenCalled()
    expect(root.style.getPropertyValue('--bars')).toBe('')
  })
})
