import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useShortcuts } from '@/hooks/useShortcuts'
import { ShortcutsHost } from '@/components/Shortcuts'
import { useNav } from '@/store/nav'
import { usePlaylistUi } from '@/store/playlists'
import { useUi } from '@/store/ui'
import { track } from '../helpers/fixtures'

const h = vi.hoisted(() => ({ toggle: vi.fn(), seek: vi.fn(), like: vi.fn(async () => undefined), clicked: vi.fn() }))
vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const usePlayer = create(() => ({ queue: { items: [{ uid: 'u', track: { id: '1', title: 'Uno', artists: [] } }], index: 0, context: null }, status: 'playing' }))
  return {
    api: {}, platform: {}, usePlayer,
    useSession: create(() => ({ server: { capabilities: { playlists: true } } })),
    ...(await import('../helpers/services-mock')).connectMocks(usePlayer),
    sendLike: h.like,
    playback: { toggle: h.toggle, seek: h.seek, hasItem: () => true, duration: () => 200, position: () => 0 }
  }
})

function Page() {
  useShortcuts()
  return (
    <>
      <button onClick={h.clicked}>Me gusta</button>
      <input type="range" aria-label="Volumen" />
      <input aria-label="Nombre" />
      <ShortcutsHost />
    </>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  useUi.setState({ shortcuts: false })
  useNav.getState().reset()
  render(<Page />)
})

describe('space bar', () => {
  it('controls the song, not the last button pressed', async () => {
    const user = userEvent.setup()
    await user.click(screen.getByText('Me gusta'))
    expect(h.clicked).toHaveBeenCalledOnce()
    await user.keyboard(' ')
    expect(h.toggle).toHaveBeenCalledOnce()
    expect(h.clicked).toHaveBeenCalledOnce()
    await user.keyboard('{Enter}')
    expect(h.clicked).toHaveBeenCalledTimes(2)
  })

  it('also after moving a slider, and once however long it is held', async () => {
    const user = userEvent.setup()
    await user.click(screen.getByLabelText('Volumen'))
    await user.keyboard('{ >4/}')
    expect(h.toggle).toHaveBeenCalledOnce()
  })

  it('writes a space in a text', async () => {
    const user = userEvent.setup()
    await user.type(screen.getByLabelText('Nombre'), 'a b')
    expect(screen.getByLabelText('Nombre')).toHaveValue('a b')
    expect(h.toggle).not.toHaveBeenCalled()
  })
})

describe('the other keys', () => {
  it('jump, like, add to a playlist, change page and open the list', async () => {
    const user = userEvent.setup()
    await user.keyboard('5')
    expect(h.seek).toHaveBeenLastCalledWith(100)
    await user.keyboard('g')
    expect(h.like).toHaveBeenCalledWith('1', true)
    await user.keyboard('{Control>},{/Control}')
    expect(useNav.getState().route.name).toBe('settings')
    await user.keyboard('{Alt>}{ArrowLeft}{/Alt}')
    expect(useNav.getState().route.name).toBe('home')
    await user.keyboard('{Alt>}{ArrowRight}{/Alt}')
    expect(useNav.getState().route.name).toBe('settings')
    const openPicker = vi.spyOn(usePlaylistUi.getState(), 'openPicker').mockImplementation(() => undefined)
    await user.keyboard('a')
    expect(openPicker).toHaveBeenCalledWith([expect.objectContaining({ id: track('1').id })])
    await user.keyboard('?')
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
  })
})
