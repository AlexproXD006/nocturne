import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { TrackList } from '@/components/TrackList'
import { useNav } from '@/store/nav'
import { track } from '../helpers/fixtures'

const h = vi.hoisted(() => ({ played: vi.fn() }))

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
    playback: { toggle: vi.fn(), playTracks: h.played, addToQueue: vi.fn(), addNext: vi.fn(), warm: vi.fn() },
    ...(await import('../helpers/services-mock')).offlineMocks()
  }
})
vi.mock('@/hooks/useNowPlaying', () => ({ useNowTrack: () => null, useNowContext: () => null, useNowPlaying: () => false }))

const list = [
  track('1', { title: 'Árbol', artists: [{ id: 'a1', name: 'Zeta' }] }),
  track('2', { title: 'Bruma', artists: [{ id: 'a2', name: 'Yota' }] })
]
const ctx = { type: 'playlist', id: 'p', name: 'P' } as const

beforeEach(() => {
  h.played.mockClear()
  useNav.getState().reset()
})

describe('TrackList: the name of the artist in a row', () => {
  /** A tap or a click on the name, as the browser reports it. */
  const press = (pointerType: string, clickType = pointerType): void => {
    const name = screen.getByRole('button', { name: 'Yota' })
    fireEvent.pointerDown(name, { pointerType })
    fireEvent.pointerUp(name, { pointerType })
    fireEvent(name, Object.assign(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }), { pointerType: clickType }))
  }

  it.each(['touch', 'mouse', undefined])('under a finger plays the song, also where its click says %s (WebKit)', (clickType) => {
    render(<TrackList tracks={list} context={ctx} />)
    press('touch', clickType as string)
    expect(h.played).toHaveBeenCalledOnce()
    expect(h.played.mock.lastCall![1]).toBe(1)
    expect(useNav.getState().route).toEqual({ name: 'home' })
  })

  it('with a mouse goes to the artist, and plays nothing', () => {
    render(<TrackList tracks={list} context={ctx} />)
    press('mouse')
    expect(useNav.getState().route).toEqual({ name: 'artist', id: 'a2' })
    expect(h.played).not.toHaveBeenCalled()
  })

  it('goes by the latest press where there are both', () => {
    render(<TrackList tracks={list} context={ctx} />)
    press('touch')
    press('mouse')
    expect(h.played).toHaveBeenCalledOnce()
    expect(useNav.getState().route).toEqual({ name: 'artist', id: 'a2' })
  })
})
