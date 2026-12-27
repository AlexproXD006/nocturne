// What is inside a song's row (menu, artist, pause) answers for itself; the row, for the rest.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Modal } from '@/components/Modal'
import { TrackList } from '@/components/TrackList'
import { useShortcuts } from '@/hooks/useShortcuts'
import { useNav } from '@/store/nav'
import type { Track } from '@/api/types'
import { track } from '../helpers/fixtures'

const h = vi.hoisted(() => ({
  played: vi.fn(), next: vi.fn(), toggle: vi.fn(), restart: vi.fn(), pause: vi.fn(), now: null as unknown, playing: false
}))
vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const m = await import('../helpers/services-mock')
  const usePlayer = create(() => ({ queue: { items: [], index: -1, context: null }, status: 'idle' }))
  return {
    ...m.connectMocks(usePlayer),
    api: { setLiked: vi.fn(async () => undefined) },
    platform: {},
    getEngine: () => null,
    useSession: create(() => ({ status: 'signedIn', session: { user: { id: 'u1' } }, server: { capabilities: { playlists: true } } as unknown })),
    usePlayer,
    playback: { toggle: h.toggle, restart: h.restart, pause: h.pause, playTracks: h.played, addToQueue: vi.fn(() => null), addNext: h.next, warm: vi.fn() },
    ...m.offlineMocks()
  }
})
vi.mock('@/hooks/useNowPlaying', () => ({ useNowTrack: () => h.now, useNowContext: () => ({ type: 'playlist', id: 'p' }), useNowPlaying: () => h.playing }))

const list: Track[] = [track('1', { title: 'Uno' }), track('2', { title: 'Dos', artists: [{ id: 'a2', name: 'Yota' }] })]

function App() {
  useShortcuts()
  return <TrackList tracks={list} context={{ type: 'playlist', id: 'p', name: 'P' }} />
}
const row = (): HTMLElement => screen.getByText('Dos').closest<HTMLElement>('[role=row]')!
const more = (): HTMLElement => [...row().querySelectorAll('button')].at(-1)!
/** A finger; its click says 'mouse' in WebKit. */
const tap = (el: Element, clickType: string): void => {
  fireEvent.pointerDown(el, { pointerType: 'touch' })
  fireEvent.pointerUp(el, { pointerType: 'touch' })
  fireEvent(el, Object.assign(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }), { pointerType: clickType }))
}

beforeEach(() => {
  vi.clearAllMocks()
  h.now = null
  h.playing = false
  useNav.getState().reset()
})

describe('inside a row', () => {
  it.each(['mouse', 'touch'])('a tap on an entry of its menu does only that (click says %s)', (clickType) => {
    render(<App />)
    tap(more(), clickType)
    tap(screen.getAllByRole('menuitem')[0]!, clickType)
    expect(h.next).toHaveBeenCalledOnce()
    expect(h.played).not.toHaveBeenCalled()
  })

  it('Enter on its menu opens it without playing', async () => {
    const user = userEvent.setup()
    render(<App />)
    more().focus()
    await user.keyboard('{Enter}')
    screen.getAllByRole('menuitem')[0]!.focus()
    await user.keyboard('{Enter}')
    expect(h.next).toHaveBeenCalledOnce()
    expect(h.played).not.toHaveBeenCalled()
  })

  it('the keyboard opens the artist, also after a tap on the row', async () => {
    const user = userEvent.setup()
    render(<App />)
    tap(row(), 'mouse')
    screen.getByText('Yota').focus()
    await user.keyboard('{Enter}')
    expect(useNav.getState().route.name).toBe('artist')
    expect(h.played).toHaveBeenCalledOnce()
  })
})

describe('the song that is on', () => {
  beforeEach(() => {
    h.now = list[1]
  })

  it('starts again with a tap or a double click', async () => {
    h.playing = true
    render(<App />)
    tap(row(), 'mouse')
    expect(h.restart).toHaveBeenCalledOnce()
    fireEvent.pointerDown(row(), { pointerType: 'mouse' })
    fireEvent.doubleClick(row())
    expect(h.restart).toHaveBeenCalledTimes(2)
    expect(h.toggle).not.toHaveBeenCalled()
    expect(h.played).not.toHaveBeenCalled()
  })

  it('starts again with its play button; the pause one only pauses, even pressed twice', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<App />)
    await user.click(screen.getByLabelText(/Dos/, { selector: 'button.absolute' }))
    expect(h.restart).toHaveBeenCalledOnce()
    h.playing = true
    rerender(<App key="playing" />)
    await user.dblClick(screen.getByLabelText(/Dos/, { selector: 'button.absolute' }))
    expect(h.pause).toHaveBeenCalledOnce()
    expect(h.restart).toHaveBeenCalledOnce()
  })
})

it('a dialog keeps its keys: the space bar presses its buttons', async () => {
  const user = userEvent.setup()
  const pressed = vi.fn()
  render(
    <>
      <App />
      <Modal title="t" onClose={() => undefined}>
        <button data-autofocus onClick={pressed}>
          OK
        </button>
      </Modal>
    </>
  )
  await user.keyboard(' ')
  expect(pressed).toHaveBeenCalledOnce()
  expect(h.toggle).not.toHaveBeenCalled()
})
