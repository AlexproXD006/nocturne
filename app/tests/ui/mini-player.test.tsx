import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useUi } from '@/store/ui'
import { MiniPlayer } from '@/components/PlayerBar'
import { track } from '../helpers/fixtures'

const h = vi.hoisted(() => ({ playback: { toggle: vi.fn(), next: vi.fn(), previous: vi.fn() } }))
vi.mock('@/services', async () => ({
  ...(await import('../helpers/services-mock')).offlineMocks(),
  playback: h.playback,
  useConnect: (sel: (s: unknown) => unknown) => sel({ active: false, remote: null }),
  usePlayer: Object.assign((sel: (s: unknown) => unknown) => sel({ queue: { items: [] } }), { subscribe: () => () => undefined }),
  useSession: Object.assign((sel: (s: unknown) => unknown) => sel({ server: null }), { subscribe: () => () => undefined }),
  platform: { kind: 'web' },
  useLikes: (sel: (s: unknown) => unknown) => sel({ overrides: {}, pending: {}, toggle: vi.fn() }),
  api: {}
}))
vi.mock('@/hooks/useNowPlaying', () => ({
  useNowTrack: () => track('t1', { title: 'Paper Lanterns' }),
  useNowStatus: () => 'playing',
  useNowDuration: () => 0,
  useIsRemote: () => false,
  useHasNowPlaying: () => true
}))
vi.mock('@/hooks/useClock', () => ({ readPosition: () => 0, useFrame: () => undefined }))

beforeEach(() => {
  h.playback.toggle.mockReset()
  h.playback.next.mockReset()
  useUi.setState({ fullscreen: false })
})

describe('MiniPlayer', () => {
  it('Next calls playback.next and does not open the fullscreen player', async () => {
    render(<MiniPlayer />)
    await userEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(h.playback.next).toHaveBeenCalledTimes(1)
    expect(h.playback.toggle).not.toHaveBeenCalled()
    expect(useUi.getState().fullscreen).toBe(false)
  })

  it('play/pause still toggles and does not open the fullscreen player', async () => {
    render(<MiniPlayer />)
    await userEvent.click(screen.getByRole('button', { name: 'Pause' }))
    expect(h.playback.toggle).toHaveBeenCalledTimes(1)
    expect(useUi.getState().fullscreen).toBe(false)
  })
})
