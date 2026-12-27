// The keys of the whole app while lyrics are being timed: none of them may touch the song.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TapSyncHost } from '@/components/TapSync'
import { useShortcuts } from '@/hooks/useShortcuts'
import { useTapSync } from '@/store/tapSync'
import { useUi } from '@/store/ui'
import { track } from '../helpers/fixtures'

const h = vi.hoisted(() => ({
  pos: 0,
  status: 'paused',
  nowId: 't1' as string | null,
  caps: { lyricsEditor: true, lyricsPublish: true } as Record<string, boolean>,
  api: { saveUserLyrics: vi.fn(), setLyricsOffset: vi.fn(), publishLyricsToLrclib: vi.fn(), track: vi.fn() },
  pb: { seek: vi.fn(), pause: vi.fn(), play: vi.fn(), playTracks: vi.fn(), toggle: vi.fn(), hasItem: vi.fn(), duration: vi.fn() }
}))

vi.mock('@/hooks/useClock', () => ({ readPosition: () => h.pos, useFrame: vi.fn() }))
vi.mock('@/hooks/useNowPlaying', () => ({
  useNowStatus: () => h.status,
  useNowTrack: () => (h.nowId ? { id: h.nowId } : null),
  useNowPositionTick: () => h.pos
}))
vi.mock('@/hooks/useLyrics', () => ({ patchCachedOffset: vi.fn(), invalidateLyrics: vi.fn() }))
vi.mock('@/lib/resource', () => ({ resources: { invalidate: vi.fn(), onInvalidate: vi.fn() } }))
vi.mock('@/services', async () => ({
  useConnect: Object.assign(() => undefined, { getState: () => ({ remote: null }) }),
  sendLike: vi.fn(),
  platform: {},
  api: h.api,
  playback: h.pb,
  usePlayer: Object.assign(() => undefined, { getState: () => ({ status: h.status, duration: 100 }), subscribe: vi.fn() }),
  useSession: Object.assign((sel: (s: unknown) => unknown) => sel({ server: { capabilities: h.caps } }), { subscribe: vi.fn() })
}))

const T = track('t1', { title: 'Paper Lanterns' })
const LINES = ['first line', 'second line', 'third line']

function openSync(): void {
  act(() => useTapSync.getState().open({ track: T, mode: 'sync', texts: LINES }))
}
async function start(): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: 'Start' }))
}
const tapBtn = (): HTMLElement => screen.getByTestId('sync-tap')
function tapAt(sec: number): void {
  h.pos = sec
  fireEvent.pointerDown(tapBtn())
}

beforeEach(() => {
  h.pos = 0
  h.status = 'playing'
  h.nowId = 't1'
  h.caps = { lyricsEditor: true, lyricsPublish: true }
  Object.values(h.api).forEach((f) => f.mockReset())
  Object.values(h.pb).forEach((f) => f.mockReset())
  h.api.saveUserLyrics.mockResolvedValue(undefined)
  h.api.publishLyricsToLrclib.mockResolvedValue({ ok: true })
  h.api.setLyricsOffset.mockResolvedValue({ offsetMs: 0 })
  useTapSync.setState({ req: null })
  useUi.setState({ toasts: [] })
})

function Host() {
  useShortcuts()
  return <TapSyncHost />
}

describe('keys while timing lyrics', () => {
  it('space presses the button that has the focus', async () => {
    const user = userEvent.setup()
    render(<Host />)
    openSync()
    screen.getByRole('button', { name: 'Start' }).focus()
    await user.keyboard(' ')
    tapAt(5)
    expect(screen.getByTestId('sync-progress').textContent).toMatch(/2/)
    screen.getByRole('button', { name: /undo/i }).focus()
    await user.keyboard(' ')
    expect(screen.getByTestId('sync-progress').textContent).toMatch(/1/)
    expect(h.pb.toggle).not.toHaveBeenCalled()
  })

  it('a digit does not jump in the song', async () => {
    const user = userEvent.setup()
    h.pb.hasItem.mockReturnValue(true)
    h.pb.duration.mockReturnValue(100)
    render(<Host />)
    openSync()
    await start()
    h.pb.seek.mockClear()
    await user.keyboard('5')
    expect(h.pb.seek).not.toHaveBeenCalled()
  })
})
