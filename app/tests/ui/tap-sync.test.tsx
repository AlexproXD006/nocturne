import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TapSyncHost } from '@/components/TapSync'
import { useTapSync } from '@/store/tapSync'
import { useUi } from '@/store/ui'
import { loadDraft, saveDraft } from '@/lyrics/syncDraft'
import { track } from '../helpers/fixtures'

const h = vi.hoisted(() => ({
  pos: 0,
  status: 'paused',
  nowId: 't1' as string | null,
  caps: { lyricsEditor: true, lyricsPublish: true } as Record<string, boolean>,
  api: { saveUserLyrics: vi.fn(), setLyricsOffset: vi.fn(), publishLyricsToLrclib: vi.fn(), track: vi.fn() },
  pb: { seek: vi.fn(), pause: vi.fn(), play: vi.fn(), playTracks: vi.fn() }
}))

vi.mock('@/hooks/useClock', () => ({ readPosition: () => h.pos, useFrame: vi.fn() }))
vi.mock('@/hooks/useNowPlaying', () => ({
  useNowStatus: () => h.status,
  useNowTrack: () => (h.nowId ? { id: h.nowId } : null),
  useNowPositionTick: () => h.pos
}))
vi.mock('@/hooks/useLyrics', () => ({ patchCachedOffset: vi.fn(), invalidateLyrics: vi.fn() }))
vi.mock('@/lib/resource', () => ({ resources: { invalidate: vi.fn() } }))
vi.mock('@/services', () => ({
  api: h.api,
  playback: h.pb,
  usePlayer: Object.assign(() => undefined, { getState: () => ({ status: h.status, duration: 100 }) }),
  useSession: (sel: (s: unknown) => unknown) => sel({ server: { capabilities: h.caps } })
}))

const T = track('t1', { title: 'Paper Lanterns' })
const LINES = ['first line', 'second line', 'third line']

function openSync(texts = LINES, extra: Record<string, unknown> = {}): void {
  act(() => useTapSync.getState().open({ track: T, mode: 'sync', texts, ...extra }))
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

describe('TapSync screen', () => {
  it('starts playback of the track at the chosen point and shows progress with the current line large', async () => {
    render(<TapSyncHost />)
    openSync()
    expect(screen.getByRole('dialog', { name: 'Sync lyrics' })).toBeInTheDocument()
    await userEvent.clear(screen.getByLabelText(/Start at/))
    await userEvent.type(screen.getByLabelText(/Start at/), '1:05')
    await start()
    expect(h.pb.seek).toHaveBeenCalledWith(65)
    expect(screen.getByTestId('sync-progress')).toHaveTextContent('Line 1 of 3')
    expect(screen.getByTestId('sync-current')).toHaveTextContent('first line')
    expect(screen.getByTestId('sync-next')).toHaveTextContent('second line')
    expect(screen.getByTestId('sync-next')).toHaveTextContent('third line')
  })

  it('loads and plays the track when something else is playing', async () => {
    h.nowId = 'other'
    h.api.track.mockResolvedValue(T)
    render(<TapSyncHost />)
    openSync([...LINES], { track: { id: 't1', title: 'Paper Lanterns', artists: [] } })
    await start()
    await waitFor(() => expect(h.api.track).toHaveBeenCalledWith('t1'))
    expect(h.pb.playTracks).toHaveBeenCalledWith([T], 0, null)
  })

  it('rejects a bad start time', async () => {
    render(<TapSyncHost />)
    openSync()
    await userEvent.clear(screen.getByLabelText(/Start at/))
    await userEvent.type(screen.getByLabelText(/Start at/), 'nope')
    await start()
    expect(screen.getByRole('alert')).toHaveTextContent(/1:05/)
    expect(screen.queryByTestId('sync-tap')).toBeNull()
  })

  it('stamps lines on tap, Space and Enter; undo seeks back; skip advances', async () => {
    render(<TapSyncHost />)
    openSync()
    await start()
    tapAt(2)
    expect(screen.getByTestId('sync-progress')).toHaveTextContent('Line 2 of 3')
    h.pos = 6
    fireEvent.keyDown(window, { key: ' ', code: 'Space' })
    expect(screen.getByTestId('sync-progress')).toHaveTextContent('Line 3 of 3')
    // holding the key down does not stamp again
    fireEvent.keyDown(window, { key: ' ', code: 'Space', repeat: true })
    expect(screen.getByTestId('sync-progress')).toHaveTextContent('Line 3 of 3')

    h.pos = 7
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.getByTestId('sync-progress')).toHaveTextContent('Line 2 of 3')
    expect(h.pb.seek.mock.lastCall?.[0]).toBeCloseTo(6 - 0.15 - 3, 5)

    await userEvent.click(screen.getByRole('button', { name: 'Skip line' }))
    expect(screen.getByTestId('sync-progress')).toHaveTextContent('Line 3 of 3')
    expect(screen.getByTestId('sync-prev')).toHaveTextContent('second line')

    await userEvent.click(screen.getByRole('button', { name: 'Back 5 s' }))
    expect(h.pb.seek).toHaveBeenLastCalledWith(2)
  })

  it('Enter on another button does not count as a tap', async () => {
    render(<TapSyncHost />)
    openSync()
    await start()
    const undo = screen.getByRole('button', { name: 'Undo' })
    undo.focus()
    fireEvent.keyDown(undo, { key: 'Enter' })
    expect(screen.getByTestId('sync-progress')).toHaveTextContent('Line 1 of 3')
  })

  it('pause / resume use the app player', async () => {
    render(<TapSyncHost />)
    openSync()
    await start()
    await userEvent.click(screen.getByRole('button', { name: 'Pause' }))
    expect(h.pb.pause).toHaveBeenCalled()
  })

  it('persists progress so a crash can be resumed, and discards it on "Start over"', async () => {
    const first = render(<TapSyncHost />)
    openSync()
    await start()
    tapAt(2)
    tapAt(5)
    expect(loadDraft('t1')).toMatchObject({ phase: 'sync', cursor: 2 })
    first.unmount()
    useTapSync.setState({ req: null })

    const second = render(<TapSyncHost />)
    openSync()
    expect(screen.getByText('Continue where you left off?')).toBeInTheDocument()
    expect(screen.getByText('2 of 3 lines were already synced.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(screen.getByTestId('sync-progress')).toHaveTextContent('Line 3 of 3')
    expect(h.pb.seek).toHaveBeenCalledWith((5000 - 150 - 3000) / 1000)
    second.unmount()
    useTapSync.setState({ req: null })

    render(<TapSyncHost />)
    openSync()
    await userEvent.click(screen.getByRole('button', { name: 'Start over' }))
    expect(loadDraft('t1')).toBeNull()
    expect(screen.getByText('Tap along to the song')).toBeInTheDocument()
  })

  it('restart asks for confirmation and clears the stamps', async () => {
    render(<TapSyncHost />)
    openSync()
    await start()
    tapAt(2)
    await userEvent.click(screen.getByRole('button', { name: 'Restart' }))
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Restart from the beginning?' })).getByRole('button', { name: 'Restart' }))
    await waitFor(() => expect(screen.getByTestId('sync-progress')).toHaveTextContent('Line 1 of 3'))
    expect(h.pb.seek).toHaveBeenLastCalledWith(0)
  })

  it('after the last tap the fine-tune view appears; ±0.1 s buttons, global offset and save as tap-sync LRC', async () => {
    render(<TapSyncHost />)
    openSync()
    await start()
    tapAt(1.15)
    tapAt(4.15)
    tapAt(8.15)
    expect(h.pb.pause).toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Fine-tune timing' })).toBeInTheDocument()
    const times = (): string[] => screen.getAllByTestId('sync-time').map((b) => b.textContent ?? '')
    expect(times()).toEqual(['0:01.0', '0:04.0', '0:08.0'])

    await userEvent.click(screen.getByRole('button', { name: 'Line 2: 0.1 s later' }))
    await userEvent.click(screen.getByRole('button', { name: 'Line 2: 0.1 s later' }))
    await userEvent.click(screen.getByRole('button', { name: 'Line 3: 0.1 s earlier' }))
    expect(times()).toEqual(['0:01.0', '0:04.2', '0:07.9'])
    await userEvent.click(screen.getByRole('button', { name: 'All lines 0.1 s later' }))
    expect(screen.getByTestId('sync-global')).toHaveTextContent('+0.1 s')
    expect(times()).toEqual(['0:01.1', '0:04.3', '0:08.0'])

    // keyboard on the time chip
    fireEvent.keyDown(screen.getAllByTestId('sync-time')[0]!, { key: 'ArrowRight' })
    expect(times()[0]).toBe('0:01.2')

    // preview from 1 s before
    await userEvent.click(screen.getByRole('button', { name: 'Preview line 2' }))
    expect(h.pb.seek).toHaveBeenLastCalledWith(4.3 - 1)

    await userEvent.click(screen.getByRole('button', { name: 'Save lyrics' }))
    await waitFor(() => expect(h.api.saveUserLyrics).toHaveBeenCalledTimes(1))
    expect(h.api.saveUserLyrics).toHaveBeenCalledWith('t1', { format: 'lrc', content: '[00:01.20]first line\n[00:04.30]second line\n[00:08.00]third line', source: 'tap-sync' })
    expect(h.api.publishLyricsToLrclib).not.toHaveBeenCalled()
    expect(useTapSync.getState().req).toBeNull()
    expect(loadDraft('t1')).toBeNull()
  })

  it('"Share with LRCLIB" is opt-in, explained as public, and only runs after a successful save', async () => {
    render(<TapSyncHost />)
    openSync(['only'])
    await start()
    tapAt(3)
    const box = screen.getByRole('checkbox', { name: /Share with LRCLIB/ })
    expect(box).not.toBeChecked()
    expect(screen.getByText(/This is public/)).toBeInTheDocument()
    await userEvent.click(box)
    h.api.saveUserLyrics.mockRejectedValueOnce(new Error('boom'))
    await userEvent.click(screen.getByRole('button', { name: 'Save lyrics' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/boom/))
    expect(h.api.publishLyricsToLrclib).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Save lyrics' }))
    await waitFor(() => expect(h.api.publishLyricsToLrclib).toHaveBeenCalledWith('t1'))
  })

  it('hides the LRCLIB option on servers without lyricsPublish', async () => {
    h.caps = { lyricsEditor: true }
    render(<TapSyncHost />)
    openSync(['only'])
    await start()
    tapAt(3)
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('a failed publish keeps the saved lyrics and reports it', async () => {
    h.api.publishLyricsToLrclib.mockRejectedValue(new Error('nope'))
    render(<TapSyncHost />)
    openSync(['only'])
    await start()
    tapAt(3)
    await userEvent.click(screen.getByRole('checkbox'))
    await userEvent.click(screen.getByRole('button', { name: 'Save lyrics' }))
    await waitFor(() => expect(useUi.getState().toasts.some((t) => t.tone === 'error' && /LRCLIB/.test(t.message))).toBe(true))
    expect(useTapSync.getState().req).toBeNull()
  })

  it('fine-tune of existing lyrics bakes the server offset into the lines and resets it on save', async () => {
    render(<TapSyncHost />)
    act(() =>
      useTapSync.getState().open({
        track: T,
        mode: 'tune',
        lines: [
          { text: 'a', time: 1000 },
          { text: 'b', time: 2000 }
        ],
        offsetMs: 500
      })
    )
    expect(screen.getAllByTestId('sync-time').map((b) => b.textContent)).toEqual(['0:01.5', '0:02.5'])
    await userEvent.click(screen.getByRole('button', { name: 'Save lyrics' }))
    await waitFor(() => expect(h.api.saveUserLyrics).toHaveBeenCalled())
    expect(h.api.setLyricsOffset).toHaveBeenCalledWith('t1', 0)
    expect(h.api.saveUserLyrics).toHaveBeenCalledWith('t1', { format: 'lrc', content: '[00:01.50]a\n[00:02.50]b', source: 'tap-sync' })
  })

  it('closing a modified fine-tune asks first; closing a sync keeps the draft', async () => {
    render(<TapSyncHost />)
    act(() => useTapSync.getState().open({ track: T, mode: 'tune', lines: [{ text: 'a', time: 1000 }] }))
    await userEvent.click(screen.getByRole('button', { name: 'Line 1: 0.1 s later' }))
    await userEvent.click(screen.getByRole('button', { name: /Close sync/ }))
    expect(screen.getByText('Discard your changes?')).toBeInTheDocument()
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Discard your changes?' })).getByRole('button', { name: 'Cancel' }))
    expect(useTapSync.getState().req).not.toBeNull()
  })

  it('Escape closes while syncing and the progress stays saved', async () => {
    render(<TapSyncHost />)
    openSync()
    await start()
    tapAt(2)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(useTapSync.getState().req).toBeNull()
    expect(loadDraft('t1')?.cursor).toBe(1)
  })

  it('Finish early estimates the lines that were not reached', async () => {
    saveDraft({ trackId: 'zz', phase: 'sync', lines: [], cursor: 0, offsetMs: 0 })
    render(<TapSyncHost />)
    openSync()
    await start()
    expect(screen.getByRole('button', { name: 'Finish' })).toBeDisabled()
    tapAt(2)
    await userEvent.click(screen.getByRole('button', { name: 'Finish' }))
    expect(screen.getAllByTestId('sync-time').map((b) => b.textContent)).toEqual(['0:01.9', '≈ 0:04.9', '≈ 0:07.9'])
  })
})
