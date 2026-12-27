import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { TrackList } from '@/components/TrackList'
import { useUi } from '@/store/ui'
import { track } from '../helpers/fixtures'

const h = vi.hoisted(() => ({ played: vi.fn(), queued: vi.fn(() => null), next: vi.fn(), warm: vi.fn() }))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const useSession = create(() => ({ status: 'signedIn', session: { user: { id: 'u1' } }, server: { capabilities: { playlists: true } } as unknown }))
  const usePlayer = create(() => ({ queue: { items: [], index: -1, context: null }, status: 'idle' }))
  return {
    api: { setLiked: vi.fn(async () => undefined) },
    platform: {},
    getEngine: () => null,
    useSession,
    usePlayer,
    playback: { toggle: vi.fn(), playTracks: h.played, addToQueue: h.queued, addNext: h.next, warm: h.warm },
    ...(await import('../helpers/services-mock')).offlineMocks()
  }
})
vi.mock('@/hooks/useNowPlaying', () => ({ useNowTrack: () => null, useNowContext: () => null, useNowPlaying: () => false }))

const list = [
  track('1', { title: 'Árbol', artists: [{ id: 'a1', name: 'Zeta' }] }),
  track('2', { title: 'Bruma', artists: [{ id: 'a2', name: 'Yota' }] }),
  track('3', { title: 'Arena', artists: [{ id: 'a3', name: 'Xi' }] })
]
const ctx = { type: 'playlist', id: 'p', name: 'P' } as const

beforeEach(() => {
  h.played.mockClear()
  h.queued.mockClear()
  useUi.setState({ toasts: [] })
})

describe('TrackList intent pre-buffering', () => {
  beforeEach(() => {
    h.warm.mockClear()
    vi.useFakeTimers()
  })

  it('a mouse resting on a row warms it after ~150 ms; leaving earlier does not', () => {
    render(<TrackList tracks={list} context={ctx} />)
    const row = screen.getByText('Bruma').closest('[role=row]')!
    fireEvent.pointerEnter(row, { pointerType: 'mouse' })
    vi.advanceTimersByTime(100)
    fireEvent.pointerLeave(row, { pointerType: 'mouse' })
    vi.advanceTimersByTime(300)
    expect(h.warm).not.toHaveBeenCalled()
    fireEvent.pointerEnter(row, { pointerType: 'mouse' })
    vi.advanceTimersByTime(160)
    expect(h.warm).toHaveBeenCalledWith('2')
    vi.useRealTimers()
  })

  it('a finger press warms it; a scroll (pointercancel) cancels it', () => {
    render(<TrackList tracks={list} context={ctx} />)
    const row = screen.getByText('Arena').closest('[role=row]')!
    fireEvent.pointerDown(row, { pointerType: 'touch' })
    fireEvent.pointerCancel(row, { pointerType: 'touch' })
    vi.advanceTimersByTime(200)
    expect(h.warm).not.toHaveBeenCalled()
    fireEvent.pointerDown(row, { pointerType: 'touch' })
    vi.advanceTimersByTime(100)
    expect(h.warm).toHaveBeenCalledWith('3')
    vi.useRealTimers()
  })
})

describe('TrackList: what plays a song', () => {
  const row = (): Element => screen.getByText('Bruma').closest('[role=row]')!
  const press = (pointerType: string, clickType = pointerType, detail = 1): void => {
    fireEvent.pointerDown(row(), { pointerType })
    fireEvent.pointerUp(row(), { pointerType })
    fireEvent(row(), Object.assign(new MouseEvent('click', { bubbles: true, cancelable: true, detail }), { pointerType: clickType }))
  }

  it.each(['touch', 'mouse', undefined])('one tap, also where its click says %s (WebKit)', (clickType) => {
    render(<TrackList tracks={list} context={ctx} />)
    press('touch', clickType as string)
    expect(h.played).toHaveBeenCalledOnce()
  })

  it('two clicks of a mouse, not one', () => {
    render(<TrackList tracks={list} context={ctx} />)
    press('mouse')
    expect(h.played).not.toHaveBeenCalled()
    fireEvent.doubleClick(row())
    expect(h.played).toHaveBeenCalledOnce()
  })

  it('a double tap plays it once', () => {
    render(<TrackList tracks={list} context={ctx} />)
    press('touch', 'mouse')
    press('touch', 'mouse', 2)
    fireEvent.doubleClick(row())
    expect(h.played).toHaveBeenCalledOnce()
  })
})
